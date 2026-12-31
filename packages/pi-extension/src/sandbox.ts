/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resilience layer for sandbox operations.
 *
 * A sandbox can become unavailable mid-session: its idle timeout stops it, or
 * it gets reaped/removed. A stopped (or paused) sandbox is recoverable — its
 * filesystem is preserved — we just need to start (or resume) it again. A
 * deleted one is gone for good.
 *
 * `withRecovery` runs an operation and, on failure, inspects the real sandbox
 * state (rather than matching error strings): if it's merely stopped or paused,
 * it brings it back and retries once; if it's gone, it throws a clear,
 * actionable error instead of a cryptic one. Tool execution then fails loudly —
 * it never silently falls back to the host.
 */

// These error classes come from the root on purpose: they match the v2 errors
// too, including ones from a second loaded copy of the SDK (jiti can load one).
import {
  DaytonaConflictError,
  DaytonaConnectionError,
  DaytonaError,
  DaytonaNotFoundError,
  DaytonaTimeoutError,
} from '@daytona/sdk'
import { QueueTimeoutError, SandboxTerminalStateError } from '@daytona/sdk/v2'
import type { ProcessResult, Sandbox, SandboxState } from '@daytona/sdk/v2'

/** Wait budget (seconds) for a start, resume, or in-flight transition. */
const LIFECYCLE_TIMEOUT_SECONDS = 120

/** States a sandbox never comes back from. */
export const GONE_STATES: ReadonlySet<SandboxState> = new Set(['destroying', 'destroyed', 'error'])

/** States that settle on their own into started, stopped, or paused. */
const TRANSITIONAL_STATES: ReadonlySet<SandboxState> = new Set([
  'queued',
  'creating',
  'starting',
  'stopping',
  'pausing',
  'unknown',
])

export class SandboxUnavailableError extends Error {
  constructor(public readonly sandboxId: string) {
    super(
      `Daytona sandbox ${sandboxId.slice(0, 8)} is no longer available — it was likely ` +
        `reaped after inactivity or removed. Tool execution is paused (it was NOT run ` +
        `locally). Restart Pi with --daytona to get a fresh sandbox.`,
    )
    this.name = 'SandboxUnavailableError'
  }
}

/**
 * Pause between reads of a sandbox that rests while its accepted start waits
 * for capacity. Mutable for tests.
 */
export const PENDING_START_POLL = { intervalMs: 2000 }

/** The longest pause a throttled read's Retry-After is honored for. */
const MAX_RETRY_AFTER_MS = 10_000

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

function isResting(sandbox: Sandbox): boolean {
  return sandbox.state === 'stopped' || sandbox.state === 'paused'
}

/**
 * A failed read worth repeating, by the rule the SDK's own waits follow: no answer, a 429
 * other than an exhausted quota, or a 5xx other than 501.
 */
function isPassing(err: unknown): boolean {
  if (err instanceof DaytonaConnectionError || err instanceof DaytonaTimeoutError) return true
  const status = err instanceof DaytonaError ? (err.statusCode ?? 0) : 0
  if (status === 429) return (err as DaytonaError).code !== 'LIMIT_EXCEEDED'
  return status >= 500 && status !== 501
}

/** The milliseconds Daytona asked to wait before the next request, or 0. */
function retryAfterMs(err: unknown): number {
  const hint = err as { retryAfterMs?: number; retryAfterSeconds?: number }
  return hint.retryAfterMs ?? (hint.retryAfterSeconds ?? 0) * 1000
}

/**
 * Read the sandbox again, at least once, repeating a passing failure until `deadline` (past it,
 * the handle keeps what it had). A throttled read waits as long as Daytona asks, up to a cap.
 */
async function reread(sandbox: Sandbox, deadline: number): Promise<void> {
  for (;;) {
    let pause = PENDING_START_POLL.intervalMs
    try {
      return await sandbox.refreshData()
    } catch (err) {
      if (!isPassing(err)) throw err
      pause = Math.max(pause, retryAfterMs(err))
    }
    const left = deadline - Date.now()
    if (left <= 0) return
    await sleep(Math.min(pause, MAX_RETRY_AFTER_MS, left))
  }
}

function queueTimeout(sandbox: Sandbox): QueueTimeoutError {
  return new QueueTimeoutError(sandbox.id, sandbox.state, {
    operation: sandbox.state === 'paused' ? 'resume' : 'start',
  })
}

/**
 * Wait until the sandbox settles into started, stopped, or paused, following a
 * start or resume Daytona has already accepted until it ends. While there is no
 * capacity such a start waits on the server, and `startPending` says so whatever
 * `state` reads (`stopped` included). Throws QueueTimeoutError when Daytona gave
 * up on it.
 */
async function settle(sandbox: Sandbox, deadline: number): Promise<void> {
  // With none pending, `lastError` is an earlier start's: it says nothing against a new one.
  const followed = sandbox.startPending
  while (sandbox.startPending || TRANSITIONAL_STATES.has(sandbox.state)) {
    const left = deadline - Date.now()
    if (left <= 0) {
      throw new Error(
        sandbox.startPending
          ? `Daytona sandbox ${sandbox.id} is still waiting for capacity to start. It starts when capacity frees up; try again shortly.`
          : `Daytona sandbox ${sandbox.id} is still ${sandbox.state}; try again shortly.`,
      )
    }
    if (isResting(sandbox)) {
      await sleep(Math.min(PENDING_START_POLL.intervalMs, left))
      await reread(sandbox, deadline)
      continue
    }
    try {
      await sandbox.wait({ until: ['started', 'stopped', 'paused'], timeoutSeconds: left / 1000 })
    } catch (err) {
      // Out of time with the start still pending: the check above says so.
      if (!(err instanceof DaytonaTimeoutError && sandbox.startPending && Date.now() >= deadline)) throw err
    }
  }
  if (followed && isResting(sandbox) && sandbox.lastError === 'QUEUE_TIMEOUT') throw queueTimeout(sandbox)
}

/**
 * Bring a sandbox to `started`: wait out an in-flight transition, then start a
 * stopped sandbox (disk kept) or resume a paused one (memory and processes
 * kept). A start already waiting for capacity is waited for, not requested
 * again. Uses the state already on the handle — refresh it first when it may
 * be stale. Throws SandboxUnavailableError for a deleted or failed sandbox.
 */
export async function ensureRunning(sandbox: Sandbox): Promise<void> {
  const deadline = Date.now() + LIFECYCLE_TIMEOUT_SECONDS * 1000
  await settle(sandbox, deadline)
  if (isResting(sandbox)) {
    const earlierError = sandbox.lastError
    try {
      // What settling left of the budget; at least a second, because 0 means no deadline to the SDK.
      const timeoutSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
      if (sandbox.state === 'paused') await sandbox.resume({ timeoutSeconds })
      else await sandbox.start({ timeoutSeconds })
      return
    } catch (err) {
      // A 409 is also the answer when another start got there first (parallel tool
      // calls can each ask for one): join that one.
      if (!(err instanceof DaytonaConflictError) || err instanceof SandboxTerminalStateError) throw err
      if (Date.now() >= deadline) throw err
      await reread(sandbox, deadline)
      if (isResting(sandbox) && !sandbox.startPending) {
        // That start may already have run out of time in the queue.
        if (sandbox.lastError === 'QUEUE_TIMEOUT' && earlierError !== 'QUEUE_TIMEOUT') throw queueTimeout(sandbox)
        throw err
      }
      await settle(sandbox, deadline)
      if (isResting(sandbox)) throw err
    }
  }
  if (sandbox.state !== 'started') throw new SandboxUnavailableError(sandbox.id)
}

/**
 * Run a sandbox operation, transparently restarting a stopped or paused
 * sandbox and retrying once. Throws SandboxUnavailableError if the sandbox is gone.
 */
export async function withRecovery<T>(sandbox: Sandbox, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    // Figure out whether this is an availability problem or a real op error.
    try {
      await sandbox.refreshData()
    } catch (refreshErr) {
      // Only a 404 means the sandbox is truly gone. A transient/network refresh
      // failure must not be misreported as "removed" — surface the real op error.
      if (refreshErr instanceof DaytonaNotFoundError) throw new SandboxUnavailableError(sandbox.id)
      throw err
    }
    if (sandbox.state === 'started') {
      // Running: a genuine operation error — unless the operation was refused
      // because the sandbox is not running. A read right after a transition can
      // still report the earlier state, so give it a moment to settle.
      if (!isNotRunningError(err)) throw err
      const settled = await settleStarted(sandbox)
      if (settled === 'unknown') throw err // no read succeeded: nothing to go on
      if (settled === 'started') return await fn() // it was woken meanwhile
    }
    if (GONE_STATES.has(sandbox.state)) throw new SandboxUnavailableError(sandbox.id)
    // Stopped/paused (or on its way there) but still present: bring it back and retry once.
    try {
      await ensureRunning(sandbox)
    } catch (startErr) {
      // Gone meanwhile: say so. Anything else (a wait timeout, a transient
      // start/resume failure) is not a lost sandbox: surface it as is.
      if (startErr instanceof SandboxUnavailableError || (await isGone(sandbox))) {
        throw new SandboxUnavailableError(sandbox.id)
      }
      throw startErr
    }
    return await fn()
  }
}

/**
 * Re-read timing for a sandbox that reads `started` although an operation was
 * refused as not running (reads lag a transition by a second or two).
 * Mutable for tests.
 */
export const SETTLE_POLL = { intervalMs: 500, timeoutMs: 5000 }

/**
 * Refusals that mean the sandbox is not running (stopped, or still waking).
 * Matched by code, not class: a second loaded copy of the SDK has its own classes.
 */
function isNotRunningError(err: unknown): boolean {
  const { code, name } = (err ?? {}) as { code?: unknown; name?: unknown }
  return (
    code === 'SANDBOX_NOT_RUNNING' ||
    code === 'SANDBOX_WAKING' ||
    name === 'SandboxNotRunningError' ||
    name === 'SandboxWakingError'
  )
}

/**
 * Re-read the sandbox until it reports something other than `started`, within
 * SETTLE_POLL: `changed` (the new state is on the handle), `started` when every
 * successful read said so (it is running), or `unknown` when no read succeeded.
 * A failed read is skipped; a 404 means the sandbox is gone.
 */
async function settleStarted(sandbox: Sandbox): Promise<'changed' | 'started' | 'unknown'> {
  const deadline = Date.now() + SETTLE_POLL.timeoutMs
  let read = false
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL.intervalMs))
    try {
      await sandbox.refreshData()
    } catch (err) {
      if (err instanceof DaytonaNotFoundError) throw new SandboxUnavailableError(sandbox.id)
      continue
    }
    read = true
    if (sandbox.state !== 'started') return 'changed'
  }
  return read ? 'started' : 'unknown'
}

/** Whether a fresh read finds the sandbox deleted or failed. A failed read is not proof. */
async function isGone(sandbox: Sandbox): Promise<boolean> {
  try {
    await sandbox.refreshData()
  } catch (err) {
    return err instanceof DaytonaNotFoundError
  }
  return GONE_STATES.has(sandbox.state)
}

/**
 * Run a shell command with auto-recovery. `timeoutSeconds` is a server-side
 * deadline: the sandbox kills the command when it expires (`reason: 'timed_out'`).
 */
export async function execCommand(
  sandbox: Sandbox,
  command: string,
  cwd?: string,
  timeoutSeconds?: number,
): Promise<ProcessResult> {
  const executionTimeoutSeconds = timeoutSeconds === undefined ? undefined : Math.max(1, Math.ceil(timeoutSeconds))
  return withRecovery(sandbox, () => sandbox.exec(command, { cwd, executionTimeoutSeconds }))
}
