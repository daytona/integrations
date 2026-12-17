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

// DaytonaNotFoundError comes from the root on purpose: it matches the v2 errors
// too, including ones from a second loaded copy of the SDK (jiti can load one).
import { DaytonaNotFoundError } from '@daytona/sdk'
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
 * Bring a sandbox to `started`: wait out an in-flight transition, then start a
 * stopped sandbox (disk kept) or resume a paused one (memory and processes
 * kept). Uses the state already on the handle — refresh it first when it may
 * be stale. Throws SandboxUnavailableError for a deleted or failed sandbox.
 */
export async function ensureRunning(sandbox: Sandbox): Promise<void> {
  if (TRANSITIONAL_STATES.has(sandbox.state)) {
    await sandbox.wait({ until: ['started', 'stopped', 'paused'], timeoutSeconds: LIFECYCLE_TIMEOUT_SECONDS })
  }
  switch (sandbox.state) {
    case 'started':
      return
    case 'stopped':
      await sandbox.start({ timeoutSeconds: LIFECYCLE_TIMEOUT_SECONDS })
      return
    case 'paused':
      await sandbox.resume({ timeoutSeconds: LIFECYCLE_TIMEOUT_SECONDS })
      return
    default:
      throw new SandboxUnavailableError(sandbox.id)
  }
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
