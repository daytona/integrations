/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenCode V2 plugin: Daytona Sandbox Integration
 *
 * Each OpenCode session runs in an isolated Daytona sandbox. The plugin
 * registers sandbox-backed tools, syncs session changes back to local git
 * branches, and cleans up sandboxes when sessions are deleted.
 *
 * Requires:
 * - Environment: DAYTONA_API_KEY
 * - Environment (optional): DAYTONA_SNAPSHOT - snapshot to create sandboxes from
 */

import { join } from 'path'
import { homedir } from 'os'
import { xdgData } from 'xdg-basedir'
import type { Plugin } from '@opencode/plugin'
import { logger, setLogFilePath } from './core/logger'
import { DaytonaSessionManager } from './core/session-manager'
import { SessionGitManager } from './git/session-git-manager'
import { GatewayHostKeyPin } from './git/gateway-host-key'
import { EVENT_TYPE_SESSION_DELETED, EVENT_TYPE_SESSION_IDLE } from './core/types'
import { customTools } from './plugins/custom-tools'
import { eventHandlers } from './plugins/session-events'
import { systemPromptTransform } from './plugins/system-transform'

export type { EventSessionDeleted, LogLevel, SandboxInfo, SessionInfo, ProjectSessionData } from './core/types'

const xdgDataDir = xdgData ?? join(homedir(), '.local', 'share')
const LOG_FILE = join(xdgDataDir, 'opencode', 'log', 'daytona.log')
const STORAGE_DIR = join(xdgDataDir, 'opencode', 'storage', 'daytona')
const REPO_PATH = '/home/daytona/project'

setLogFilePath(LOG_FILE)
const sessionManager = new DaytonaSessionManager(
  process.env.DAYTONA_API_KEY || '',
  STORAGE_DIR,
  REPO_PATH,
  process.env.DAYTONA_SNAPSHOT,
)

const daytonaPlugin = {
  id: 'daytona',
  async setup(ctx: Plugin.Context) {
    const projectId = ctx.location.project.id
    const worktree = ctx.location.directory

    SessionGitManager.useHostKeyPin(new GatewayHostKeyPin(STORAGE_DIR))
    // Resolve eagerly so the outcome (pinned / manual / inherited / key mismatch) is logged
    // at startup rather than surfacing only on the first sync; failures here are logged,
    // and the first transfer re-raises them where they can be reported to the user.
    SessionGitManager.hostKeyVerification().catch((err) => logger.error(`[host-key] ${err}`))

    await ctx.tool.transform((editor) => {
      for (const tool of customTools(sessionManager, projectId, worktree)) {
        editor.add(tool)
      }
    })
    await ctx.session.hook('context', systemPromptTransform(REPO_PATH))

    const abort = new AbortController()
    const handleEvent = eventHandlers(sessionManager, projectId, worktree)
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [EVENT_TYPE_SESSION_DELETED, EVENT_TYPE_SESSION_IDLE],
          signal: abort.signal,
        })) {
          await handleEvent(event)
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          logger.error(`[event] subscription failed: ${err}`)
        }
      }
    })()

    // Awaited by OpenCode when the plugin scope closes. Stop the event stream first,
    // then drain in-flight syncs so graceful shutdown cannot abandon a git transfer.
    // Bounded so a sync stalled on an unreachable sandbox cannot wedge process exit.
    return async () => {
      abort.abort()
      const drained = await SessionGitManager.waitForAllPendingSyncs(60_000)
      if (!drained) {
        for (const sessionId of SessionGitManager.pendingSessionIds()) {
          sessionManager.recordGitReturn(sessionId, 'failed', 'shutdown proceeded before the sync completed')
        }
        logger.warn('[dispose] exiting with git syncs still pending after 60s; a sync may be stalled')
      }
    }
  },
} satisfies Plugin.Plugin

/**
 * Plugin.define is a typed identity helper. This package is CommonJS and the
 * V2 SDK is ESM-only, so export the equivalent definition object directly
 * instead of importing the SDK at runtime.
 */
export default daytonaPlugin
