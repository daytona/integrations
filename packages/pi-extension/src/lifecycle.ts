/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sandbox lifecycle: create, reattach, find, and reap the per-session sandboxes.
 *
 * Each Pi session owns one persistent sandbox. Its idle timeout stops it (disk
 * kept), the next tool call or reattach starts it again, and it is deleted only
 * when its session is deleted (see reapOrphans) — or on exit, for an in-memory
 * session that can't be resumed.
 */

import { randomUUID } from 'node:crypto'
// Root error classes on purpose: they match the v2 errors too (see sandbox.ts).
import { type Daytona, DaytonaBadRequestError, DaytonaNotFoundError } from '@daytona/sdk'
import type { LifecyclePolicyOptions, Sandbox } from '@daytona/sdk/v2'
import { GONE_STATES, SandboxUnavailableError, ensureRunning } from './sandbox.ts'

/** Labels on every sandbox the extension creates; reapOrphans only considers these. */
export const SANDBOX_LABELS: Readonly<Record<string, string>> = { 'created-by': 'pi-daytona' }

/**
 * Where the session's work lives in the sandbox: the clone of the repo, or a
 * blank git workspace. Not under the user's home on purpose: the default user
 * is root, and Pi's write/edit tools resolve every target path with a
 * realpath() on YOUR machine first (to serialize writes per file). On a Linux
 * host /root isn't readable by a normal user, so a workspace under /root would
 * make every write and edit fail with EACCES. A path that doesn't exist on the
 * host is fine.
 */
export const WORKSPACE_ROOT = '/workspace'

/** Minutes idle before a sandbox stops, unless overridden with --idle-stop. */
export const DEFAULT_IDLE_STOP_MINUTES = 15

/**
 * Lifetime budget of a sandbox, in seconds: 24 hours, the most Daytona plans
 * accept (a longer one is refused with a 400). Daytona requires one; when it
 * runs out the sandbox is stopped (never deleted), every start re-arms it, and
 * the next tool call starts a stopped sandbox again. The idle timeout usually
 * stops a sandbox long before this.
 */
export const LIFETIME_SECONDS = 24 * 60 * 60

export interface CreateSessionSandboxOptions {
  sessionId: string
  /** A registered image name or id, or a registry reference (pulled first). Default: Daytona's default image. */
  image?: string
  idleStopMinutes?: number
  /** Extra labels (the session labels always win). */
  labels?: Readonly<Record<string, string>>
  /** Overrides for the lifecycle policy (tests use a short, deleting lifetime). */
  lifecyclePolicy?: LifecyclePolicyOptions
}

/** Create the persistent sandbox for a session. */
export async function createSessionSandbox(daytona: Daytona, options: CreateSessionSandboxOptions): Promise<Sandbox> {
  const image = options.image ? await resolveImage(daytona, options.image) : undefined
  const idleStopMinutes = options.idleStopMinutes ?? DEFAULT_IDLE_STOP_MINUTES
  return daytona.v2.create(image, {
    // Full session id for a recognizable sandbox name (branches stay short).
    name: `pi-${options.sessionId}`,
    labels: { ...options.labels, ...SANDBOX_LABELS, 'session-id': options.sessionId },
    // Persistent: stop/start keeps the disk, so a session can come back to it.
    persistent: true,
    lifecyclePolicy: {
      timeoutSeconds: LIFETIME_SECONDS,
      onTimeout: 'stop',
      // Idle STOPS the sandbox (filesystem preserved); the next tool call
      // transparently restarts it (see withRecovery).
      idleExpirySeconds: idleStopMinutes * 60,
      onIdleTimeout: 'stop',
      // Requests to a stopped sandbox (tools, private previews) start it.
      wakeOnRequest: true,
      ...options.lifecyclePolicy,
    },
    // A create with a name is otherwise a get-or-create by that name, which
    // would hand back a sandbox left over by an earlier, unfinished setup.
    idempotencyKey: randomUUID(),
  })
}

/**
 * Resolve an `--image` value to a registered image id: a registered image name
 * or id is used as is; anything else is imported as a registry reference
 * (importing the same reference again returns the same image).
 */
export async function resolveImage(daytona: Daytona, ref: string): Promise<string> {
  try {
    return (await daytona.v2.images.get(ref)).id
  } catch (err) {
    if (!(err instanceof DaytonaNotFoundError) && !(err instanceof DaytonaBadRequestError)) throw err
  }
  return (await daytona.v2.images.pull(ref)).id
}

/**
 * Reattach a session's sandbox by id and bring it to `started` (start when
 * stopped, resume when paused). Returns undefined when it no longer exists.
 * A failed sandbox can never run again, so it is deleted and also reported as
 * gone. Other errors (network, auth) propagate.
 */
export async function reattachSandbox(daytona: Daytona, sandboxId: string): Promise<Sandbox | undefined> {
  let sandbox: Sandbox
  try {
    sandbox = await daytona.v2.get(sandboxId)
  } catch (err) {
    if (err instanceof DaytonaNotFoundError) return undefined
    throw err
  }
  if (GONE_STATES.has(sandbox.state)) {
    if (sandbox.state === 'error') await sandbox.delete().catch(() => undefined)
    return undefined
  }
  try {
    await ensureRunning(sandbox)
  } catch (err) {
    // Deleted between the read and the start/resume: gone, like a 404 above.
    if (err instanceof DaytonaNotFoundError || err instanceof SandboxUnavailableError) return undefined
    throw err
  }
  return sandbox
}

/**
 * Sandboxes carrying all of `labels` that are not deleted or being deleted
 * (failed ones included: they still have to be deleted). Search is eventually
 * consistent: a sandbox created or deleted moments ago may be missing or still
 * listed, so use `reattachSandbox` (by id) whenever the id is known.
 */
export async function findSandboxes(daytona: Daytona, labels: Readonly<Record<string, string>>): Promise<Sandbox[]> {
  const found: Sandbox[] = []
  for await (const sandbox of daytona.v2.searchIter({ labels })) {
    if (sandbox.state !== 'destroying' && sandbox.state !== 'destroyed') found.push(sandbox)
  }
  return found
}

/**
 * Delete the sandboxes of sessions that no longer exist. This is how a sandbox
 * gets cleaned up when its session is deleted from the resume menu — Pi has no
 * session-deleted hook, so we reconcile against the live session ids.
 * Best-effort: never throws.
 */
export async function reapOrphans(
  daytona: Daytona,
  liveSessionIds: ReadonlySet<string>,
  labels: Readonly<Record<string, string>> = SANDBOX_LABELS,
): Promise<void> {
  try {
    const orphans: Sandbox[] = []
    for (const sandbox of await findSandboxes(daytona, labels)) {
      let current = sandbox.labels
      if (!current || Object.keys(current).length === 0) {
        try {
          await sandbox.refreshData()
          current = sandbox.labels
        } catch {
          continue
        }
      }
      const sid = current?.['session-id']
      // Only reap sandboxes we can attribute to a session that no longer exists.
      if (sid && !liveSessionIds.has(sid)) orphans.push(sandbox)
    }
    await Promise.allSettled(orphans.map((s) => s.delete()))
  } catch {
    // best-effort reconciliation
  }
}
