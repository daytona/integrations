/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Manages Daytona sandbox sessions and persists session-sandbox mappings
 * Stores data per-project in ~/.local/share/opencode/storage/daytona/{projectId}.json
 */

import { randomUUID } from 'crypto'
import { posix } from 'path'
// The error classes come from the root on purpose: they also match the v2 namespace's
// errors and errors from a second loaded copy of the SDK.
import {
  Daytona,
  DaytonaBadRequestError,
  DaytonaConflictError,
  DaytonaConnectionError,
  DaytonaError,
  DaytonaInternalServerError,
  DaytonaNotFoundError,
  DaytonaServiceUnavailableError,
  DaytonaTimeoutError,
} from '@daytona/sdk'
import type { CreateSandboxOptions, LifecyclePolicyOptions, Sandbox, SandboxState } from '@daytona/sdk/v2'
import { logger } from './logger'
import type { GitReturnState, GitReturnStatus, SessionSandboxMap, SandboxInfo, SessionInfo } from './types'
import { SessionGitManager } from '../git/session-git-manager'
import { DaytonaSandboxGitManager } from '../git/sandbox-git-manager'
import { ProjectDataStorage } from './project-data-storage'
import { toast } from './toast'

/**
 * Lifetime of a session sandbox. Daytona requires one and caps it at the plan maximum
 * (one day); it re-arms on every start and resume, and the plugin re-anchors it while
 * the session is in use, so only a sandbox left alone for a day reaches it. It then
 * stops, keeping its disk, and the next tool call starts it again.
 */
export const SANDBOX_LIFETIME_SECONDS = 86_400
/** Minutes without activity before an idle sandbox pauses (memory and processes kept). */
export const DEFAULT_IDLE_TIMEOUT_MINUTES = 30
/** Label every plugin sandbox carries with its OpenCode session ID. */
export const SESSION_LABEL = 'opencode-session'
const CREATED_BY_LABEL = { 'created-by': 'daytona-opencode' }
const CREATE_ATTEMPTS = 3
const CREATE_WAIT_SECONDS = 300
const LIFECYCLE_WAIT_SECONDS = 300
const REANCHOR_INTERVAL_MS = 60 * 60 * 1000
const PENDING_START_POLL_MS = 2_000
/** The longest pause a throttled read's Retry-After is honored for. */
const MAX_RETRY_AFTER_MS = 10_000
/** How long the first read of a sandbox is repeated through passing failures. */
const FIRST_READ_BUDGET_MS = 15_000
const TRANSITIONAL_STATES = new Set<SandboxState>(['queued', 'creating', 'starting', 'pausing', 'stopping', 'unknown'])
const LIVE_STATES: Exclude<SandboxState, 'unknown'>[] = [
  'queued',
  'creating',
  'starting',
  'started',
  'pausing',
  'paused',
  'stopping',
  'stopped',
]

export type SessionManagerOptions = {
  /** Registered image name or `img_` ID new sandboxes boot from; unset uses Daytona's default image. */
  image?: string
  /** Snapshot name or ID new sandboxes restore from (mutually exclusive with `image`). */
  snapshot?: string
  /** Minutes without activity before a sandbox pauses; 0 disables the idle pause. */
  idleTimeoutMinutes?: number
}

/** Where a session's files live inside its sandbox. */
export type SandboxWorkspace = {
  /** Home directory of the sandbox user (`/root` on Daytona's default image). */
  home: string
  /** The project repository, `<home>/project`. */
  repoPath: string
}

/** A sandbox that no longer exists or is being deleted. */
class SandboxGoneError extends Error {
  constructor(sandboxId: string, state: string) {
    super(`Sandbox ${sandboxId} is ${state}.`)
  }
}

function isGone(err: unknown): boolean {
  return err instanceof DaytonaNotFoundError || err instanceof SandboxGoneError
}

/**
 * The sandbox ID and state carried by the SDK's SandboxTerminalStateError (a create or
 * lifecycle wait that saw the sandbox reach a terminal state). Read structurally from
 * the root conflict class, which also matches errors from a second copy of the SDK.
 */
function terminalState(err: unknown): { sandboxId: string; state: string } | undefined {
  if (!(err instanceof DaytonaConflictError)) return undefined
  const { sandboxId, state } = err as { sandboxId?: unknown; state?: unknown }
  return typeof sandboxId === 'string' && typeof state === 'string' ? { sandboxId, state } : undefined
}

/**
 * Errors after which repeating a read, or a create with the same idempotency key, is safe and
 * useful: the request may not have reached Daytona, or Daytona failed transiently. The
 * key makes the retry return the sandbox the first attempt made, if it made one.
 */
function isTransientError(err: unknown): boolean {
  if (
    err instanceof DaytonaConnectionError ||
    err instanceof DaytonaTimeoutError ||
    err instanceof DaytonaServiceUnavailableError ||
    err instanceof DaytonaInternalServerError
  ) {
    return true
  }
  const status = err instanceof DaytonaError ? err.statusCode : undefined
  return typeof status === 'number' && status >= 500 && status !== 501
}

/** A 429 that clears by waiting: any but an exhausted quota. */
function isThrottled(err: unknown): boolean {
  return err instanceof DaytonaError && err.statusCode === 429 && err.code !== 'LIMIT_EXCEEDED'
}

/**
 * Read the sandbox again, repeating a passing failure until `deadline`, then throwing it. A
 * throttled read waits as long as Daytona asks, up to a cap.
 */
async function reread(sandbox: Sandbox, deadline: number): Promise<void> {
  for (;;) {
    try {
      return await sandbox.refreshData()
    } catch (err) {
      if (!isTransientError(err) && !isThrottled(err)) throw err
      const hint = err as { retryAfterMs?: number; retryAfterSeconds?: number }
      const asked = hint.retryAfterMs ?? (hint.retryAfterSeconds ?? 0) * 1000
      const pause = Math.min(Math.max(PENDING_START_POLL_MS, asked), MAX_RETRY_AFTER_MS)
      if (Date.now() + pause >= deadline) throw err
      logger.warn(`Could not read sandbox ${sandbox.id} (${err}); reading it again`)
      await sleep(pause)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function parseIdleTimeoutMinutes(value: string | undefined): number {
  const raw = value?.trim()
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MINUTES
  const minutes = Number(raw)
  if (!Number.isInteger(minutes) || minutes < 0) {
    logger.warn(
      `DAYTONA_IDLE_TIMEOUT_MINUTES must be a whole number of minutes (0 disables the idle pause); got '${raw}', using ${DEFAULT_IDLE_TIMEOUT_MINUTES}`,
    )
    return DEFAULT_IDLE_TIMEOUT_MINUTES
  }
  return minutes
}

export class DaytonaSessionManager {
  private readonly apiKey: string
  private readonly dataStorage: ProjectDataStorage
  private sessionSandboxes: SessionSandboxMap
  private client?: Daytona
  // Sessions whose sandbox teardown has begun. getSandbox creates sandboxes on demand,
  // so without this tombstone a sync queued behind a deletion would resurrect a fresh
  // sandbox for a session that no longer exists (invisible, billed, never cleaned up).
  private readonly deletingSessions = new Set<string>()
  private readonly deletionPromises = new Map<string, Promise<boolean>>()
  // Sandbox creations still in flight, keyed by session. Until updateSession persists
  // the mapping, a locationless event guard cannot see the session, so a concurrent
  // session.deleted could be skipped and the completed creation would persist a sandbox
  // for a session that no longer exists. Callers also await the stored promise, so a
  // second getSandbox for the same session coalesces onto the first create instead of
  // provisioning a second sandbox.
  private readonly pendingCreations = new Map<string, { worktree: string; promise: Promise<Sandbox> }>()
  // Per sandbox: the workspace lookup (one exec), and its settled value for sync readers.
  private readonly workspaces = new Map<string, Promise<SandboxWorkspace>>()
  private readonly resolvedWorkspaces = new Map<string, SandboxWorkspace>()
  // When each sandbox's lifetime was last known to be fresh (started, resumed or re-anchored).
  private readonly lifetimeFreshAt = new Map<string, number>()
  private currentProjectId?: string
  /** Registered image new sandboxes boot from; undefined uses Daytona's default image. */
  public readonly image?: string
  /** Snapshot new sandboxes restore from; undefined creates from an image. */
  public readonly snapshot?: string
  public readonly idleTimeoutMinutes: number

  constructor(apiKey: string, storageDir: string, options: SessionManagerOptions = {}) {
    this.apiKey = apiKey
    this.dataStorage = new ProjectDataStorage(storageDir)
    this.image = options.image?.trim() || undefined
    this.snapshot = options.snapshot?.trim() || undefined
    this.idleTimeoutMinutes = options.idleTimeoutMinutes ?? DEFAULT_IDLE_TIMEOUT_MINUTES
    this.sessionSandboxes = new Map()
  }

  private daytona(): Daytona {
    this.client ??= new Daytona({ apiKey: this.apiKey })
    return this.client
  }

  /**
   * Check if a sandbox is fully initialized (has process property)
   */
  private isFullyInitialized(sandbox: Sandbox | SandboxInfo | undefined): sandbox is Sandbox {
    return sandbox !== undefined && 'process' in sandbox
  }

  /**
   * Check if a sandbox is partially initialized (has id but not process)
   */
  private isPartiallyInitialized(sandbox: Sandbox | SandboxInfo | undefined): sandbox is SandboxInfo {
    return sandbox !== undefined && 'id' in sandbox && !('process' in sandbox)
  }

  /**
   * Load sessions for a specific project into memory
   */
  private loadProjectSessions(projectId: string): void {
    const projectData = this.dataStorage.load(projectId)
    if (projectData) {
      for (const [sessionId, sessionInfo] of Object.entries(projectData.sessions)) {
        this.sessionSandboxes.set(sessionId, { id: sessionInfo.sandboxId })
      }
      logger.info(`Loaded ${Object.keys(projectData.sessions).length} sessions for project ${projectId}`)
    }
  }

  /**
   * Set the current project context
   */
  setProjectContext(projectId: string): void {
    if (this.currentProjectId !== projectId) {
      this.currentProjectId = projectId
      this.sessionSandboxes.clear()
      this.loadProjectSessions(projectId)
    }
  }

  /**
   * Get branch number for a sandbox
   */
  getBranchNumberForSandbox(projectId: string, sandboxId: string): number | undefined {
    return this.dataStorage.getBranchNumberForSandbox(projectId, sandboxId)
  }

  /**
   * The sandbox user's home and the project repository inside it. Resolved once per
   * sandbox with one command: the path depends on the image's user (`/root` on
   * Daytona's default image), and Daytona's file APIs need absolute paths.
   */
  workspaceFor(sandbox: Sandbox): Promise<SandboxWorkspace> {
    let pending = this.workspaces.get(sandbox.id)
    if (!pending) {
      pending = (async () => {
        const result = await sandbox.exec('printf %s "$HOME"')
        const home = result.stdout.trim()
        if (result.exitCode !== 0 || !posix.isAbsolute(home)) {
          throw new Error(
            `Could not determine the home directory of sandbox ${sandbox.id} (exit code ${result.exitCode ?? result.reason}): ${result.output.trim() || '(no output)'}`,
          )
        }
        const workspace = { home, repoPath: posix.join(home, 'project') }
        this.resolvedWorkspaces.set(sandbox.id, workspace)
        return workspace
      })()
      this.workspaces.set(sandbox.id, pending)
      pending.catch(() => this.workspaces.delete(sandbox.id))
    }
    return pending
  }

  /** The session's sandbox plus its workspace paths, creating or waking the sandbox as needed. */
  async getWorkspace(
    sessionId: string,
    projectId: string,
    worktree: string,
  ): Promise<SandboxWorkspace & { sandbox: Sandbox }> {
    const sandbox = await this.getSandbox(sessionId, projectId, worktree)
    return { sandbox, ...(await this.workspaceFor(sandbox)) }
  }

  /** The project path of a session whose sandbox this process already resolved; never connects. */
  knownRepoPath(sessionId: string): string | undefined {
    const sandbox = this.sessionSandboxes.get(sessionId)
    return sandbox ? this.resolvedWorkspaces.get(sandbox.id)?.repoPath : undefined
  }

  /**
   * Get or create a sandbox for the given session ID
   */
  async getSandbox(sessionId: string, projectId: string, worktree: string): Promise<Sandbox> {
    if (this.deletingSessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} is deleted; not creating a new sandbox for it.`)
    }
    if (!this.apiKey) {
      logger.error('DAYTONA_API_KEY is not set. Cannot create or retrieve sandbox.')
      toast.show({
        title: 'Sandbox error',
        message: 'DAYTONA_API_KEY is not set. Please set the environment variable to use Daytona sandboxes.',
        variant: 'error',
      })
      throw new Error('DAYTONA_API_KEY is not set. Please set the environment variable to use Daytona sandboxes.')
    }

    // Load project sessions if needed
    this.setProjectContext(projectId)

    const existing = this.sessionSandboxes.get(sessionId)

    // If we have a fully initialized sandbox, reuse it once it runs again
    if (this.isFullyInitialized(existing)) {
      try {
        await this.ensureRunning(existing)
      } catch (err) {
        if (!isGone(err)) throw err
        // Deleted outside the plugin: the reconnect path confirms it and creates a replacement.
        logger.warn(`Sandbox ${existing.id} is gone (${err}); reconnecting`)
        this.sessionSandboxes.set(sessionId, { id: existing.id })
        return this.getSandbox(sessionId, projectId, worktree)
      }
      this.ensureNotDeleted(sessionId)
      this.dataStorage.updateSession(projectId, worktree, sessionId, existing.id)
      return existing
    }

    // If we have a sandboxId but not a full sandbox object, reconnect to it
    if (this.isPartiallyInitialized(existing)) {
      const reconnected = await this.reconnectSandbox(sessionId, projectId, worktree, existing.id)
      if (reconnected) return reconnected
    }

    // If not in cache/storage for this project, try to recover from other projects and migrate.
    if (!existing) {
      const migrated = this.dataStorage.getSession(projectId, worktree, sessionId)
      if (migrated?.sandboxId) {
        logger.info(`Recovered session ${sessionId} for project ${projectId} (migrated from another project)`)
        this.sessionSandboxes.set(sessionId, { id: migrated.sandboxId })
        // Re-run getSandbox to go through the normal reconnect path.
        return this.getSandbox(sessionId, projectId, worktree)
      }
    }

    // Otherwise, coalesce with or start a new sandbox creation. A locationless event
    // routed while create() is in flight awaits the same creation promise rather than
    // starting a second sandbox for the session. The worktree must match: a session can
    // move between linked worktrees, and a sandbox initialized against one checkout
    // must not be handed to another.
    const pending = this.pendingCreations.get(sessionId)
    if (pending) {
      if (pending.worktree !== worktree) {
        throw new Error(
          `Session ${sessionId} has an in-flight sandbox creation for worktree ${pending.worktree}, not ${worktree}.`,
        )
      }
      return pending.promise
    }
    const creation = this.adoptOrCreateSandbox(sessionId, projectId, worktree)
    this.pendingCreations.set(sessionId, { worktree, promise: creation })
    try {
      return await creation
    } finally {
      this.pendingCreations.delete(sessionId)
    }
  }

  /**
   * Reconnect a session to a known sandbox ID, waking the sandbox and persisting the
   * mapping. Returns undefined when the sandbox is confirmed gone (404, or deleted / being
   * deleted): the mapping is cleared so the caller creates a replacement. For transient
   * errors (network, auth, timeout, provisioning) the mapping is preserved and the error
   * propagates, so a later call can retry without losing the session→sandbox binding and
   * its branchNumber.
   */
  private async reconnectSandbox(
    sessionId: string,
    projectId: string,
    worktree: string,
    sandboxId: string,
  ): Promise<Sandbox | undefined> {
    try {
      logger.info(`Reconnecting to existing sandbox: ${sandboxId}`)
      const reconnectStart = Date.now()
      const sandbox = await this.daytona().v2.get(sandboxId)
      logger.info(`Daytona get done sandboxId=${sandboxId} in ${Date.now() - reconnectStart}ms`)
      await this.ensureRunning(sandbox)
      logger.info(`Sandbox running sandboxId=${sandbox.id} in ${Date.now() - reconnectStart}ms`)
      this.ensureNotDeleted(sessionId)
      this.sessionSandboxes.set(sessionId, sandbox)
      // Preserve branch number if it exists for this sandbox
      let branchNumber = this.dataStorage.getBranchNumberForSandbox(projectId, sandbox.id)
      if (!branchNumber) {
        try {
          branchNumber = SessionGitManager.allocateAndReserveBranchNumber(worktree)
        } catch {
          // No local git repo (or git unavailable) shouldn't block sandbox usage.
          branchNumber = undefined
        }
      }
      this.dataStorage.updateSession(projectId, worktree, sessionId, sandbox.id, branchNumber)
      toast.show({
        title: 'Sandbox connected',
        message: `Connected to existing sandbox.`,
        variant: 'info',
      })

      // Even if git syncing is disabled, ensure the project directory exists in the sandbox.
      if (!branchNumber) {
        try {
          const { repoPath } = await this.workspaceFor(sandbox)
          await new DaytonaSandboxGitManager(sandbox, repoPath).ensureDirectory()
        } catch (err) {
          logger.warn(`Failed to ensure sandbox project directory exists: ${err}`)
        }
      }

      return sandbox
    } catch (err) {
      if (!isGone(err)) {
        logger.error(`Failed to reconnect to sandbox ${sandboxId}: ${err}`)
        throw err
      }
      logger.error(`Sandbox ${sandboxId} no longer exists; creating a replacement.`)
      this.sessionSandboxes.delete(sessionId)
      this.dataStorage.removeSession(sessionId)
      return undefined
    }
  }

  /**
   * Read the sandbox and wait out any transition, returning a state the plugin can act
   * on (started, paused, stopped, or a final one). API reads lag behind transitions (a
   * sandbox that just resumed can still read as `creating`), while `wait()` follows the
   * events stream and sets the handle's state from it, so the state after a wait is
   * trusted over a fresh read.
   *
   * A start or resume Daytona accepted while it has no capacity waits on the server.
   * `startPending` says so whatever the state reads (`stopped` included), so it counts as
   * a transition too: requesting another start would be refused.
   */
  private async settledState(sandbox: Sandbox, deadline: number): Promise<SandboxState> {
    await reread(sandbox, Math.min(deadline, Date.now() + FIRST_READ_BUDGET_MS))
    for (let round = 1; sandbox.startPending || TRANSITIONAL_STATES.has(sandbox.state); round++) {
      const remaining = Math.ceil((deadline - Date.now()) / 1000)
      if (remaining <= 0) {
        throw new Error(
          sandbox.startPending
            ? `Sandbox ${sandbox.id} is still waiting for capacity to start. It starts when capacity frees up; try again shortly.`
            : `Sandbox ${sandbox.id} is still ${sandbox.state}; try again shortly.`,
        )
      }
      const before = sandbox.state
      if (before === 'stopped' || before === 'paused') {
        await sleep(PENDING_START_POLL_MS)
        await reread(sandbox, deadline)
        continue
      }
      logger.info(`Waiting for sandbox ${sandbox.id} (state: ${before})`)
      try {
        await sandbox.wait({ until: ['started', 'paused', 'stopped'], timeoutSeconds: remaining })
      } catch (err) {
        const terminal = terminalState(err)
        if (!terminal) throw err
        if (terminal.state === 'destroyed' || terminal.state === 'destroying') {
          throw new SandboxGoneError(sandbox.id, terminal.state)
        }
        return terminal.state as SandboxState
      }
      // Guard against a wait that ends without a new report: back off before asking again.
      if (sandbox.state === before) await sleep(Math.min(1_000 * round, 5_000))
    }
    return sandbox.state
  }

  /**
   * Bring a sandbox to `started`: resume a paused one (its processes continue), start a
   * stopped one, and wait out transitions. A start or resume refused as a conflict means
   * a transition the last read did not show yet; the state is settled again and acted on.
   * Daytona finding no capacity in time (QueueTimeoutError) is reported, not retried.
   * Throws SandboxGoneError for a sandbox that is deleted or being deleted.
   */
  private async ensureRunning(sandbox: Sandbox): Promise<void> {
    const deadline = Date.now() + LIFECYCLE_WAIT_SECONDS * 1000
    for (let attempt = 1; ; attempt++) {
      const state = await this.settledState(sandbox, deadline)
      if (state === 'started') {
        await this.keepLifetimeFresh(sandbox)
        return
      }
      if (state === 'destroyed' || state === 'destroying') {
        throw new SandboxGoneError(sandbox.id, state)
      }
      if (state !== 'paused' && state !== 'stopped') {
        throw new Error(
          `Sandbox ${sandbox.id} is in the ${state} state${sandbox.error ? ` (${sandbox.error})` : ''}. Delete it from the Daytona dashboard and start a new session.`,
        )
      }
      try {
        logger.info(`${state === 'paused' ? 'Resuming paused' : 'Starting stopped'} sandbox ${sandbox.id}`)
        const timeoutSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
        if (state === 'paused') {
          await sandbox.resume({ timeoutSeconds })
        } else {
          await sandbox.start({ timeoutSeconds })
        }
        // Starting and resuming re-arm the lifetime.
        this.lifetimeFreshAt.set(sandbox.id, Date.now())
        return
      } catch (err) {
        // QueueTimeoutError is both a conflict and a timeout.
        if (!(err instanceof DaytonaConflictError) || err instanceof DaytonaTimeoutError || Date.now() >= deadline) throw err
        logger.warn(`Sandbox ${sandbox.id} changed state while waking (${err}); reading it again`)
        await sleep(Math.min(1_000 * attempt, 5_000))
      }
    }
  }

  /**
   * Re-anchor the lifetime of a sandbox in use, so an active session never reaches it.
   * Best effort: a failure only means the sandbox may stop at its current deadline.
   */
  private async keepLifetimeFresh(sandbox: Sandbox): Promise<void> {
    const freshAt = this.lifetimeFreshAt.get(sandbox.id)
    if (freshAt !== undefined && Date.now() - freshAt < REANCHOR_INTERVAL_MS) return
    const deadline = Date.parse(sandbox.lifecyclePolicy?.timeoutAt ?? '')
    if (Number.isFinite(deadline) && deadline - Date.now() > (SANDBOX_LIFETIME_SECONDS * 1000) / 2) {
      this.lifetimeFreshAt.set(sandbox.id, Date.now())
      return
    }
    try {
      await sandbox.updateLifecyclePolicy({ timeoutSeconds: SANDBOX_LIFETIME_SECONDS })
      this.lifetimeFreshAt.set(sandbox.id, Date.now())
      logger.info(`Extended the lifetime of sandbox ${sandbox.id} to ${SANDBOX_LIFETIME_SECONDS}s from now`)
    } catch (err) {
      logger.warn(`Failed to extend the lifetime of sandbox ${sandbox.id}: ${err}`)
    }
  }

  /**
   * A session without a stored mapping may still own a sandbox: the process may have
   * died between create() and persisting the mapping, or the state file may be gone.
   * Every plugin sandbox carries its session ID as a label, so look for one before
   * creating another. Label search is eventually consistent and only a fallback; the
   * stored ID stays the primary lookup.
   */
  private async adoptOrCreateSandbox(sessionId: string, projectId: string, worktree: string): Promise<Sandbox> {
    let found: string | undefined
    try {
      const result = await this.daytona().v2.search({ labels: { [SESSION_LABEL]: sessionId }, states: LIVE_STATES })
      if (result.items.length > 1) {
        logger.warn(
          `Found ${result.items.length} sandboxes labelled for session ${sessionId}: ${result.items.map((s) => s.id).join(', ')}; using the newest`,
        )
      }
      found = result.items[0]?.id
    } catch (err) {
      logger.warn(`Label lookup for session ${sessionId} failed; creating a new sandbox: ${err}`)
    }
    if (found) {
      logger.info(`Found sandbox ${found} for session ${sessionId} by its label; reconnecting`)
      const reconnected = await this.reconnectSandbox(sessionId, projectId, worktree, found)
      if (reconnected) return reconnected
    }
    return this.createSandbox(sessionId, projectId, worktree)
  }

  private newIdempotencyKey(): string {
    return `opencode-${randomUUID()}`
  }

  private createParams(sessionId: string): { image?: string; snapshot?: string; options: CreateSandboxOptions } {
    if (this.image && this.snapshot) {
      throw new Error('Set only one of DAYTONA_IMAGE and DAYTONA_SNAPSHOT.')
    }
    // persistent keeps the disk across stop/start and memory and processes across
    // pause/resume. The idle pause keeps background servers alive (frozen) instead of
    // stopping them, and wakeOnRequest lets a preview, SSH or toolbox request wake the
    // sandbox on its own; the plugin also wakes it explicitly before every tool call.
    const lifecyclePolicy: LifecyclePolicyOptions = {
      timeoutSeconds: SANDBOX_LIFETIME_SECONDS,
      onTimeout: 'stop',
      wakeOnRequest: true,
      ...(this.idleTimeoutMinutes > 0
        ? { idleExpirySeconds: this.idleTimeoutMinutes * 60, onIdleTimeout: 'pause' as const }
        : {}),
    }
    const options: CreateSandboxOptions = {
      // A snapshot carries its source sandbox's persistence, so only image creates set it.
      ...(this.snapshot ? {} : { persistent: true }),
      labels: { ...CREATED_BY_LABEL, [SESSION_LABEL]: sessionId },
      lifecyclePolicy,
      waitSeconds: CREATE_WAIT_SECONDS,
      // One key per creation, reused by every retry: a create whose response was lost
      // returns the sandbox it made instead of making a second one.
      idempotencyKey: this.newIdempotencyKey(),
    }
    return { image: this.image, snapshot: this.snapshot, options }
  }

  private async createWithRetry(sessionId: string): Promise<Sandbox> {
    const { image, snapshot, options } = this.createParams(sessionId)
    const v2 = this.daytona().v2
    let request = options
    for (let attempt = 1; ; attempt++) {
      try {
        return snapshot ? await v2.createFromSnapshot(snapshot, request) : await v2.create(image, request)
      } catch (err) {
        const terminal = terminalState(err)
        if (terminal) {
          // Created, but failed or was lost before it ran. Delete it so it is not left
          // behind, and retry with a new key: the old one would return the failed sandbox.
          logger.warn(`Sandbox ${terminal.sandboxId} ended ${terminal.state} during creation; deleting it`)
          await v2.delete(terminal.sandboxId).catch((deleteErr: unknown) => {
            if (!(deleteErr instanceof DaytonaNotFoundError)) {
              logger.error(`Failed to delete failed sandbox ${terminal.sandboxId}; delete it from the Daytona dashboard: ${deleteErr}`)
            }
          })
          if (attempt >= CREATE_ATTEMPTS) throw err
          request = { ...request, idempotencyKey: this.newIdempotencyKey() }
        } else {
          if (attempt >= CREATE_ATTEMPTS || !isTransientError(err)) throw err
          logger.warn(`Daytona create attempt ${attempt} failed (${err}); retrying with the same idempotency key`)
        }
        await sleep(1_000 * attempt)
      }
    }
  }

  /**
   * Create and register a new sandbox for the session, including the initial git sync.
   * The caller tracks this promise in pendingCreations so concurrent getSandbox calls
   * coalesce and locationless delete events can route while it is in flight.
   */
  private async createSandbox(sessionId: string, projectId: string, worktree: string): Promise<Sandbox> {
    logger.info(`Creating new sandbox for session: ${sessionId} in project: ${projectId}`)
    const source = this.snapshot
      ? `snapshot=${this.snapshot}`
      : `image=${this.image ?? '(default)'}`
    const createStart = Date.now()
    logger.info(`Daytona create begin sessionId=${sessionId} ${source}`)
    const waitingLog = setTimeout(() => {
      logger.warn(`Daytona create still waiting after ${Date.now() - createStart}ms (sessionId=${sessionId})`)
    }, 15_000)
    const sandbox = await this.createWithRetry(sessionId)
      .catch((err: unknown) => {
        // Only blame the configured image or snapshot when Daytona refused it: an
        // unknown name is a not-found error, an unusable one a bad request. Auth,
        // network, quota, and timeout failures are unrelated and propagate unattributed.
        const setting = this.snapshot ? 'DAYTONA_SNAPSHOT' : 'DAYTONA_IMAGE'
        if (
          (this.image || this.snapshot) &&
          (err instanceof DaytonaNotFoundError || err instanceof DaytonaBadRequestError)
        ) {
          logger.error(`Failed to create sandbox from ${source}: ${err}`)
          toast.show({
            title: 'Sandbox error',
            message: `Verify ${setting} names an available ${this.snapshot ? 'snapshot' : 'image'}: ${(err as Error).message}`,
            variant: 'error',
          })
        }
        throw err
      })
      .finally(() => clearTimeout(waitingLog))
    logger.info(`Daytona create done sessionId=${sessionId} sandboxId=${sandbox.id} in ${Date.now() - createStart}ms`)
    this.lifetimeFreshAt.set(sandbox.id, Date.now())
    if (this.deletingSessions.has(sessionId)) {
      // The session was deleted while creation was in flight. The fresh sandbox is not
      // registered anywhere, so nothing else will ever clean it up - discard it here.
      logger.warn(`Session ${sessionId} was deleted during sandbox creation; discarding sandbox ${sandbox.id}`)
      try {
        await sandbox.delete()
      } catch (err) {
        logger.error(`Failed to discard sandbox ${sandbox.id} for deleted session ${sessionId}: ${err}`)
        throw new Error(
          `Session ${sessionId} is deleted and discarding newly created sandbox ${sandbox.id} failed; if it still exists, delete it from the Daytona dashboard.`,
        )
      }
      throw new Error(`Session ${sessionId} is deleted; the newly created sandbox was discarded.`)
    }
    this.sessionSandboxes.set(sessionId, sandbox)

    // Get or assign branch number for this sandbox
    let branchNumber = this.dataStorage.getBranchNumberForSandbox(projectId, sandbox.id)

    if (!branchNumber) {
      try {
        branchNumber = SessionGitManager.allocateAndReserveBranchNumber(worktree)
      } catch (err: any) {
        logger.warn(`allocateAndReserveBranchNumber failed sessionId=${sessionId}: ${err}`)
        // No local git repo (or git unavailable) shouldn't block sandbox usage.
        branchNumber = undefined
      }
    }

    this.dataStorage.updateSession(projectId, worktree, sessionId, sandbox.id, branchNumber)
    logger.info(
      `Sandbox created successfully: ${sandbox.id}${branchNumber ? ` with branch number ${branchNumber}` : ''}`,
    )

    // A create whose wait budget ran out returns before the sandbox runs.
    if (sandbox.state !== 'started') {
      await this.ensureRunning(sandbox)
    }

    // Initialize git repo in the sandbox and sync with host
    try {
      const { repoPath } = await this.workspaceFor(sandbox)
      if (branchNumber) {
        // Recorded BEFORE the await so a process dying mid-setup leaves a trace instead
        // of an absent record that hosts cannot tell apart from an unobserved session.
        this.recordGitReturn(sessionId, 'pending', 'establishing the return path', projectId)
        const sessionGit = new SessionGitManager(sandbox, repoPath, worktree, branchNumber)
        await sessionGit.initializeAndSync()
        this.recordGitReturn(sessionId, 'pending', 'return path established; no sync has run yet', projectId)
      } else {
        // Git disabled; still ensure the directory exists so tools can operate.
        await new DaytonaSandboxGitManager(sandbox, repoPath).ensureDirectory()
        this.recordGitReturn(sessionId, 'disabled', 'no local git repository; syncing is disabled', projectId)
      }
    } catch (err: any) {
      logger.error(`Failed to initialize git repo or push local changes in sandbox: ${err}`)
      this.recordGitReturn(sessionId, 'setup-failed', String(err?.message ?? err), projectId)
      toast.show({
        title: 'Git error',
        message: err?.message || 'Failed to initialize git repo in sandbox.',
        variant: 'error',
      })
    }
    // Deletion may have raced the initialization awaits above; the mapping was already
    // registered, so the delete flow owns (and removes) the sandbox itself - returning
    // it would hand callers a destroyed sandbox that fails confusingly on first use.
    this.ensureNotDeleted(sessionId)
    toast.show({
      title: 'Sandbox created',
      message: `Created new sandbox for session.`,
      variant: 'success',
    })
    return sandbox
  }

  /**
   * Delete the sandbox associated with the given session ID
   */
  async deleteSandbox(sessionId: string, projectId: string): Promise<boolean> {
    // Concurrent deletes share one promise: a second teardown racing the first would
    // observe the already-deleted sandbox, throw, and wrongly clear the tombstone.
    const inFlight = this.deletionPromises.get(sessionId)
    if (inFlight) return inFlight

    // Tombstone first, removed again on failure: while set, no code path may create or
    // reconnect a sandbox for this session. Kept after success on purpose - the session
    // is gone, and any late event for it must no-op instead of resurrecting a sandbox.
    this.deletingSessions.add(sessionId)
    const run = (async () => {
      try {
        return await this.deleteSandboxInner(sessionId, projectId)
      } catch (err) {
        this.deletingSessions.delete(sessionId)
        throw err
      } finally {
        this.deletionPromises.delete(sessionId)
      }
    })()
    this.deletionPromises.set(sessionId, run)
    return run
  }

  private async deleteSandboxInner(sessionId: string, projectId: string): Promise<boolean> {
    await SessionGitManager.waitForPendingSync(sessionId)

    let sandbox = this.sessionSandboxes.get(sessionId)

    // Read-only lookup so deleting never migrates sessions or rewrites project metadata.
    const stored = this.dataStorage.findSession(sessionId, projectId)

    let sandboxGone = false

    // If not in cache, try to load from storage and reconnect
    if (!sandbox || this.isPartiallyInitialized(sandbox)) {
      if (stored?.session.sandboxId) {
        try {
          sandbox = await this.daytona().v2.get(stored.session.sandboxId)
          this.sessionSandboxes.set(sessionId, sandbox)
        } catch (err) {
          if (err instanceof DaytonaNotFoundError) {
            sandboxGone = true
            logger.warn(`Sandbox ${stored.session.sandboxId} no longer exists; clearing stale mapping.`)
          } else {
            // Non-404: we cannot confirm the sandbox is gone. Surface the error so the
            // event handler reports a "Delete failed" notification instead of silently reporting
            // success while leaving a running sandbox on the Daytona account.
            logger.error(`Failed to reconnect to sandbox ${stored.session.sandboxId}: ${err}`)
            throw err
          }
        }
      } else {
        sandboxGone = true
      }
    }

    // Delete the sandbox if we have a fully initialized one
    let deleted = false
    if (this.isFullyInitialized(sandbox)) {
      // Final sync and deletion run as ONE queue entry, so a sync enqueued between the
      // wait above and this point is drained first, and nothing can slot in between
      // pulling the last changes and destroying the sandbox.
      const target = sandbox
      await SessionGitManager.enqueueSessionSync(sessionId, async () => {
        await this.syncBeforeDelete(sessionId, projectId, target, stored)
        logger.info(`Removing sandbox for session: ${sessionId}`)
        try {
          await target.delete()
        } catch (err) {
          if (!(err instanceof DaytonaNotFoundError)) throw err
        }
      })
      deleted = true
      sandboxGone = true
      logger.info(`Sandbox deleted successfully.`)
    } else {
      logger.warn(`No sandbox found for session: ${sessionId}`)
    }

    // Clear the local mapping when the sandbox is gone (deleted or already absent) so a
    // stale entry can't cause repeated reconnect failures. Preserve it on transient errors.
    if (sandboxGone) {
      this.sessionSandboxes.delete(sessionId)
      this.dataStorage.removeSession(sessionId)
    }

    return deleted
  }

  /**
   * Pull not-yet-synced sandbox changes into the local repo before the sandbox is
   * destroyed. Throws — aborting deletion so the sandbox is preserved — when unsynced
   * changes cannot be pulled, including when the local repository itself is no longer
   * accessible (a silent skip there would destroy the only copy of the work). A paused
   * sandbox is resumed for the pull (it pauses on its own when idle, which says nothing
   * about its changes); a stopped one is deleted without being started: anything in it
   * was either synced while it ran or is abandoned by the explicit delete.
   *
   * Runs inside the session's sync queue; it must NOT enqueue (that would deadlock).
   */
  private async syncBeforeDelete(
    sessionId: string,
    projectId: string,
    sandbox: Sandbox,
    stored: { worktree: string; session: SessionInfo } | undefined,
  ) {
    const branchNumber = stored?.session.branchNumber
    if (!branchNumber || !stored?.worktree) return
    try {
      const state = await this.settledState(sandbox, Date.now() + LIFECYCLE_WAIT_SECONDS * 1000)
      if (state === 'paused') {
        await sandbox.resume({ timeoutSeconds: LIFECYCLE_WAIT_SECONDS })
      } else if (state !== 'started') {
        return
      }
      const { repoPath } = await this.workspaceFor(sandbox)
      const sessionGit = new SessionGitManager(sandbox, repoPath, stored.worktree, branchNumber)
      if (!sessionGit.hasLocalRepo()) {
        throw new Error(
          `Local repository at ${stored.worktree} is not accessible, so unsynced sandbox changes cannot be pulled; the sandbox was not deleted. Restore the repository or delete the sandbox from the Daytona dashboard.`,
        )
      }
      try {
        await sessionGit.autoCommitAndPull()
      } catch (err: any) {
        throw new Error(
          `Sandbox has changes that could not be synced to the local repository; the sandbox was not deleted. ${err?.message ?? err}`,
        )
      }
    } catch (err: any) {
      // Single recording point so EVERY delete-time failure (refresh, repo check, sync)
      // is visible to hosts, not just the sync itself.
      this.recordGitReturn(sessionId, 'failed', String(err?.message ?? err), projectId)
      throw err
    }
  }

  /**
   * Read-only check for a session→sandbox mapping (memory or storage); never creates,
   * migrates, or connects.
   */
  hasSandbox(sessionId: string, projectId: string): boolean {
    if (this.deletingSessions.has(sessionId)) return false
    // A sandbox whose initial create() is still in flight has no persisted mapping yet,
    // so the in-memory marker stands in for it (deletion routing needs to see it).
    if (this.pendingCreations.has(sessionId)) return true
    this.setProjectContext(projectId)
    if (this.sessionSandboxes.has(sessionId)) return true
    return this.dataStorage.findSession(sessionId, projectId) !== undefined
  }

  /**
   * Read-only check that a session→sandbox mapping belongs to this worktree.
   * Unlike hasSandbox (which searches every project), this is safe to use for
   * locationless V2 events: another worktree's plugin instance must not act on
   * them, or getSandbox would rewrite the session's worktree and sync its changes
   * into the wrong local checkout.
   */
  hasSandboxForWorktree(sessionId: string, projectId: string, worktree: string): boolean {
    if (this.deletingSessions.has(sessionId)) return false
    // A sandbox whose initial create() is still in flight has no persisted mapping yet;
    // its worktree is tracked in memory so a concurrent locationless event still routes
    // (getSandbox coalesces onto the in-flight creation, so this cannot double-create).
    if (this.pendingCreations.get(sessionId)?.worktree === worktree) return true
    const stored = this.dataStorage.findSession(sessionId, projectId)
    // findSession falls back to the project-level worktree for legacy records, which
    // can name a different checkout in linked-worktree setups. Without an explicit
    // per-session worktree there is no safe way to route a locationless event.
    return stored?.session.worktree !== undefined && stored.session.worktree === worktree
  }

  isSessionDeleting(sessionId: string): boolean {
    return this.deletingSessions.has(sessionId)
  }

  /**
   * `projectId` targets the record explicitly; callers that know which project they act
   * for must pass it, since the ambient project context can point at another project
   * (deletion, for instance, never selects a context) and a session can briefly exist
   * in two project files.
   */
  recordGitReturn(sessionId: string, state: GitReturnState, message?: string, projectId?: string): void {
    this.dataStorage.recordGitReturn(sessionId, state, message, projectId ?? this.currentProjectId)
  }

  getGitReturn(sessionId: string): GitReturnStatus | undefined {
    return this.dataStorage.findSession(sessionId, this.currentProjectId)?.session.gitReturn
  }

  /**
   * Guard for registration points that follow an await: deletion may have started (and
   * finished) while a sandbox was being refreshed or reconnected, and persisting the
   * mapping afterwards would resurrect state for a session that no longer exists.
   */
  private ensureNotDeleted(sessionId: string): void {
    if (this.deletingSessions.has(sessionId)) {
      throw new Error(`Session ${sessionId} was deleted while its sandbox was being prepared.`)
    }
  }
}
