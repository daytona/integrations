/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionGitManager } from '../git/session-git-manager'
import { EVENT_TYPE_SESSION_DELETED, EVENT_TYPE_SESSION_IDLE } from '../core/types'
import { toast } from '../core/toast'
import { logger } from '../core/logger'
import type { DaytonaSessionManager } from '../core/session-manager'

type DaytonaSessionEvent = {
  type: typeof EVENT_TYPE_SESSION_DELETED | typeof EVENT_TYPE_SESSION_IDLE
  location?: {
    directory: string
  }
  data: {
    sessionID: string
  }
}

/**
 * Handles OpenCode session events.
 */
export function eventHandlers(
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) {
  return async (event: DaytonaSessionEvent) => {
    // V2's event stream is server-wide, so one plugin instance can observe events for
    // every location. Acting on another worktree's event would use this project's
    // storage and git checkout and could migrate or create a sandbox for the wrong
    // session. Each location's own plugin instance handles its own events.
    if (event.location?.directory !== worktree) return

    if (event.type === EVENT_TYPE_SESSION_DELETED) {
      const sessionId = event.data.sessionID
      try {
        const deleted = await sessionManager.deleteSandbox(sessionId, projectId)
        if (deleted) {
          toast.show({ title: 'Session deleted', message: 'Sandbox deleted successfully.', variant: 'success' })
        }
      } catch (err: any) {
        toast.show({ title: 'Delete failed', message: err?.message || 'Failed to delete sandbox.', variant: 'error' })
        throw err
      }
    } else if (event.type === EVENT_TYPE_SESSION_IDLE) {
      const sessionId = event.data.sessionID
      const start = Date.now()
      try {
        // The WHOLE pipeline is enqueued (synchronously, before any await) so that a
        // dispose() or delete arriving while the sandbox is still being resolved cannot
        // observe an empty queue and proceed mid-operation.
        const didSync = await SessionGitManager.enqueueSessionSync(sessionId, async () => {
          // Re-checked inside the queue entry: a deletion may have completed while this
          // callback waited its turn, and syncing must not resurrect the sandbox.
          if (sessionManager.isSessionDeleting(sessionId)) return false
          const sandbox = await sessionManager.getSandbox(sessionId, projectId, worktree)
          const branchNumber = sessionManager.getBranchNumberForSandbox(projectId, sandbox.id)
          if (!branchNumber) return false
          const sessionGit = new SessionGitManager(sandbox, sessionManager.repoPath, worktree, branchNumber)
          const synced = await sessionGit.autoCommitAndPull()
          sessionManager.recordGitReturn(
            sessionId,
            'synced',
            synced ? 'changes pulled into the local repository' : 'no changes to sync',
            projectId,
          )
          return synced
        })
        logger.info(`[idle] done sessionId=${sessionId} synced=${didSync} in ${Date.now() - start}ms`)
      } catch (err: any) {
        // autoCommitAndPull already reports the failure; only log here to avoid a duplicate
        // notification and noisy propagation out of the idle event handler. The persisted
        // git-return record is what makes this failure observable to hosts.
        sessionManager.recordGitReturn(sessionId, 'failed', String(err?.message ?? err), projectId)
        logger.error(`[idle] error sessionId=${sessionId} in ${Date.now() - start}ms: ${err}`)
      }
    }
  }
}
