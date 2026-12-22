/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Sandbox } from '@daytona/sdk/v2'
import { logger } from '../core/logger'
import { toast } from '../core/toast'
import { DaytonaSandboxGitManager } from './sandbox-git-manager'
import { HostGitManager, type SandboxSshAccess } from './host-git-manager'
import type { GatewayHostKeyPin, HostKeyVerification } from './gateway-host-key'
import { gatewayEndpoint } from './gateway-host-key'

/**
 * Lifetime of the SSH access token minted for one transfer. Daytona cannot revoke a
 * sandbox access token, so it is kept short; the gateway checks it only when a
 * connection opens, and every git command in a transfer connects within seconds.
 */
export const SSH_TOKEN_TTL_SECONDS = 60

/**
 * SessionGitManager: Combines DaytonaSandboxGitManager and HostGitManager for session lifecycle git operations.
 */
export class SessionGitManager {
  private readonly sandboxGit: DaytonaSandboxGitManager
  private readonly hostGit: HostGitManager
  private readonly sandbox: Sandbox
  private readonly repoPath: string
  private readonly worktree: string
  private readonly branch: string
  private readonly localBranch: string
  /** Numbered remote (sandbox-2) matches localBranch (opencode/2) */
  private readonly remoteName: string

  constructor(sandbox: Sandbox, repoPath: string, worktree: string, branchNumber: number) {
    this.sandbox = sandbox
    this.repoPath = repoPath
    this.worktree = worktree
    this.branch = 'opencode'
    this.localBranch = `opencode/${branchNumber}`
    this.remoteName = `sandbox-${branchNumber}`
    this.sandboxGit = new DaytonaSandboxGitManager(sandbox, repoPath)
    this.hostGit = new HostGitManager()
  }

  /**
   * Allocate and reserve the next opencode/N number in the local repo at `worktree`.
   * This keeps all host-git concerns inside the git manager layer.
   */
  static allocateAndReserveBranchNumber(worktree: string, prefix = 'opencode'): number {
    return new HostGitManager().allocateAndReserveBranchNumber(worktree, prefix)
  }

  // In-flight syncs per session. OpenCode dispatches execution events without awaiting them,
  // so syncs started when a session finishes are invisible to callers; tracking them here lets the
  // delete path and plugin shutdown wait instead of destroying a sandbox mid-sync.
  private static pendingSyncs = new Map<string, Promise<void>>()

  /**
   * Run `fn` after any in-flight sync for this session and track it until it settles.
   * The caller of this invocation sees failures; waiters only observe completion.
   */
  static enqueueSessionSync<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = SessionGitManager.pendingSyncs.get(sessionId) ?? Promise.resolve()
    const operation = prev.then(fn)
    const stored: Promise<void> = operation.then(
      () => undefined,
      () => undefined,
    )
    SessionGitManager.pendingSyncs.set(sessionId, stored)
    stored.then(() => {
      if (SessionGitManager.pendingSyncs.get(sessionId) === stored) {
        SessionGitManager.pendingSyncs.delete(sessionId)
      }
    })
    return operation
  }

  /** Sessions that currently have an in-flight or queued sync. */
  static pendingSessionIds(): string[] {
    return [...SessionGitManager.pendingSyncs.keys()]
  }

  /** Resolves when the session has no in-flight sync. Never rejects. */
  static async waitForPendingSync(sessionId: string): Promise<void> {
    let pending = SessionGitManager.pendingSyncs.get(sessionId)
    while (pending) {
      await pending
      const next = SessionGitManager.pendingSyncs.get(sessionId)
      pending = next === pending ? undefined : next
    }
  }

  /**
   * Resolves when no session has an in-flight sync, or when `timeoutMs` elapses first
   * (returns false in that case). Never rejects. The bound exists for shutdown, where a
   * sync stalled on an unreachable sandbox must not wedge process exit; the delete path
   * intentionally waits unbounded instead, because deleting mid-sync loses data.
   */
  static async waitForAllPendingSyncs(timeoutMs?: number): Promise<boolean> {
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
    while (SessionGitManager.pendingSyncs.size > 0) {
      const waits: Promise<unknown>[] = [Promise.all([...SessionGitManager.pendingSyncs.values()])]
      if (deadline !== undefined) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return false
        waits.push(
          new Promise<void>((resolve) => {
            setTimeout(resolve, remaining).unref()
          }),
        )
      }
      await Promise.race(waits)
      if (deadline !== undefined && Date.now() >= deadline && SessionGitManager.pendingSyncs.size > 0) return false
    }
    return true
  }

  /**
   * The credential-free URL of the sandbox repository and a provider of gateway access
   * for one git attempt. Each call mints an SSH access token for that attempt alone:
   * scoped to SSH on this sandbox (no preview ports) and valid for SSH_TOKEN_TTL_SECONDS.
   * Daytona has no revocation for these tokens, so the short lifetime bounds the
   * exposure; HostGitManager calls the provider once its repository queue is reached,
   * so waiting behind other transfers never hands git an expired token. The gateway user
   * (`<sandbox id>#<token>`) stays separate from the URL so it is never embedded in
   * anything git persists.
   */
  private async sshTransfer(): Promise<{ url: string; access: () => Promise<SandboxSshAccess> }> {
    const verification = await SessionGitManager.hostKeyVerification()
    // The gateway belongs to the sandbox's region and is reported by a detail read only.
    if (!this.sandbox.sshGatewayHost || !this.sandbox.sshGatewayPort) await this.sandbox.refreshData()
    const endpoint = gatewayEndpoint(this.sandbox.id, this.sandbox.sshGatewayHost, this.sandbox.sshGatewayPort)
    const url = `ssh://${endpoint.host}${endpoint.port === 22 ? '' : `:${endpoint.port}`}${this.repoPath}`
    const access = async (): Promise<SandboxSshAccess> => {
      const token = await this.sandbox.createAccessToken({
        operations: ['ssh'],
        ports: [],
        ttlSeconds: SSH_TOKEN_TTL_SECONDS,
      })
      return { user: `${this.sandbox.id}#${token.accessToken}`, endpoint, verification }
    }
    return { url, access }
  }

  private static pin?: GatewayHostKeyPin

  /** Installed once at plugin load; every transfer resolves host-key verification through it. */
  static useHostKeyPin(pin: GatewayHostKeyPin): void {
    SessionGitManager.pin = pin
  }

  static hostKeyVerification(): Promise<HostKeyVerification> {
    if (!SessionGitManager.pin) {
      throw new Error('Gateway host key pin is not configured; SessionGitManager.useHostKeyPin was not called at plugin load')
    }
    return SessionGitManager.pin.resolve()
  }

  hasLocalRepo(): boolean {
    return this.hostGit.hasRepo(this.worktree)
  }

  static hasRepo(worktree: string): boolean {
    return new HostGitManager().hasRepo(worktree)
  }

  /**
   * Initialize git in the sandbox and sync with host
   * Used when a new sandbox is created for a session
   */
  async initializeAndSync() {
    try {
      // Check if local git repo exists before initializing sandbox repo
      if (!this.hostGit.hasRepo(this.worktree)) {
        // Always ensure the directory exists, even if git syncing is disabled
        await this.sandboxGit.ensureDirectory()
        logger.warn('No local git repository found. Git syncing is disabled.')
        toast.show({
          title: 'Git syncing disabled',
          message: 'No local git repository found. Git syncing is disabled for this session.',
          variant: 'warning',
        })
        return
      }

      await this.sandboxGit.ensureRepo()
      const { url, access } = await this.sshTransfer()
      const pushed = await this.hostGit.pushLocalToSandboxRemote(this.remoteName, url, access, this.branch, this.worktree)
      if (pushed) {
        await this.sandboxGit.resetToRemote(this.branch)
      }
    } catch (err: any) {
      toast.show({
        title: 'Git sync error',
        message: err?.message || 'Failed to sync git repo.',
        variant: 'error',
      })
      throw err
    }
  }

  /**
   * Commit pending sandbox changes and pull them into the local opencode/N branch
   * whenever the sandbox tip differs from the local ref. Used by idle syncs, the
   * gitSync tool, and the pre-deletion sync.
   * Returns true when commits were pulled, false when both sides already match.
   * Throws when the local repository is inaccessible or any git step fails.
   */
  async autoCommitAndPull(): Promise<boolean> {
    try {
      // Sessions without a local repo never get a branch number, so no caller reaches
      // this with syncing legitimately disabled. A missing repo here means the worktree
      // vanished after setup - report it as the failure it is rather than as "no
      // changes", which callers would record as a healthy sync.
      if (!this.hostGit.hasRepo(this.worktree)) {
        throw new Error(`Local repository at ${this.worktree} is not accessible; sandbox changes cannot be pulled.`)
      }

      await this.sandboxGit.ensureRepo()
      await this.sandboxGit.autoCommit()

      // Pull whenever the sandbox tip differs from the local opencode/N ref, not only
      // when this call created a commit: a previous sync may have committed in the
      // sandbox and then failed to pull, and a status-only check would skip those
      // stranded commits forever (and let the delete path destroy them).
      const sandboxHead = await this.sandboxGit.getHeadOid()
      if (!sandboxHead || sandboxHead === this.hostGit.getRefOid(this.worktree, `refs/heads/${this.localBranch}`)) {
        return false
      }

      // Pull the branch the sandbox actually committed to, which may differ from the
      // initial 'opencode' branch, so commits are never left unsynced.
      const sandboxBranch = await this.sandboxGit.getCurrentBranch()
      const { url, access } = await this.sshTransfer()
      await this.hostGit.pull(this.remoteName, url, access, sandboxBranch, this.worktree, this.localBranch)
      toast.show({
        title: 'Changes synced',
        message: `Changes have been synced to ${this.localBranch} in your local repository`,
        variant: 'success',
      })
      return true
    } catch (err: any) {
      toast.show({
        title: 'Sync failed',
        message: err?.message || 'Failed to auto-commit and pull.',
        variant: 'error',
      })
      logger.error(`[idle/git] error sandboxId=${this.sandbox.id}: ${err}`)
      throw err
    }
  }
}
