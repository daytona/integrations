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
    // Sandbox is running fine — this was a genuine operation error.
    if (sandbox.state === 'started') throw err
    if (GONE_STATES.has(sandbox.state)) throw new SandboxUnavailableError(sandbox.id)
    // Stopped/paused (or on its way there) but still present: bring it back and retry once.
    try {
      await ensureRunning(sandbox)
    } catch {
      throw new SandboxUnavailableError(sandbox.id)
    }
    return await fn()
  }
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
