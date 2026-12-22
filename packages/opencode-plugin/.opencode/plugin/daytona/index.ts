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
 * - Environment (optional): DAYTONA_IMAGE - registered image to create sandboxes from
 * - Environment (optional): DAYTONA_SNAPSHOT - snapshot to create sandboxes from
 * - Environment (optional): DAYTONA_IDLE_TIMEOUT_MINUTES - idle minutes before a sandbox pauses (0: never)
 */

import { join } from 'path'
import { homedir } from 'os'
import { xdgData } from 'xdg-basedir'
import { logger, setLogFilePath } from './core/logger'
import { DaytonaSessionManager, parseIdleTimeoutMinutes } from './core/session-manager'
import { SessionGitManager } from './git/session-git-manager'
import { GatewayHostKeyPin } from './git/gateway-host-key'
import {
  EVENT_TYPE_SESSION_DELETED,
  EVENT_TYPE_SESSION_EXECUTION_FAILED,
  EVENT_TYPE_SESSION_EXECUTION_INTERRUPTED,
  EVENT_TYPE_SESSION_EXECUTION_SUCCEEDED,
} from './core/types'
import { customTools } from './plugins/custom-tools'
import { eventHandlers, type DaytonaSessionEvent } from './plugins/session-events'
import { systemPromptTransform, type SessionContext } from './plugins/system-transform'

export type { EventSessionDeleted, LogLevel, SandboxInfo, SessionInfo, ProjectSessionData } from './core/types'

const xdgDataDir = xdgData ?? join(homedir(), '.local', 'share')
const LOG_FILE = join(xdgDataDir, 'opencode', 'log', 'daytona.log')
const STORAGE_DIR = join(xdgDataDir, 'opencode', 'storage', 'daytona')

setLogFilePath(LOG_FILE)
const sessionManager = new DaytonaSessionManager(process.env.DAYTONA_API_KEY || '', STORAGE_DIR, {
  image: process.env.DAYTONA_IMAGE,
  snapshot: process.env.DAYTONA_SNAPSHOT,
  idleTimeoutMinutes: parseIdleTimeoutMinutes(process.env.DAYTONA_IDLE_TIMEOUT_MINUTES),
})

function waitFor(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref()
    }),
  ])
}

/**
 * The subset of the OpenCode V2 plugin context this plugin uses. Keeping it local
 * means the published .d.ts does not import the optional `@opencode/plugin` peer,
 * which a consumer who only installs @daytona/opencode does not have.
 */
type DaytonaTool = {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly options?: unknown
  readonly execute: (args: any, ctx: any) => Promise<unknown>
}

type DaytonaPluginContext = {
  readonly location: {
    readonly project: { readonly id: string }
    readonly directory: string
  }
  readonly tool: {
    transform(callback: (editor: { add(tool: DaytonaTool): void }) => void): Promise<unknown>
  }
  readonly session: {
    hook(name: 'context', callback: (event: SessionContext) => void): Promise<unknown>
  }
  readonly event: {
    subscribe(options: {
      types: readonly DaytonaSessionEvent['type'][]
      signal: AbortSignal
    }): AsyncIterable<DaytonaSessionEvent>
  }
}

type DaytonaPluginDefinition = {
  readonly id: string
  readonly setup: (ctx: DaytonaPluginContext) => Promise<() => Promise<void>>
}

const daytonaPlugin = {
  id: 'daytona',
  async setup(ctx: DaytonaPluginContext) {
    const projectId = ctx.location.project.id
    const worktree = ctx.location.directory

    SessionGitManager.useHostKeyPin(new GatewayHostKeyPin(STORAGE_DIR))
    // Resolve eagerly so the verification mode (pinned / manual / inherited) is logged at
    // startup rather than surfacing only on the first sync; failures here are logged,
    // and the first transfer re-raises them where they can be reported to the user.
    SessionGitManager.hostKeyVerification().catch((err) => logger.error(`[host-key] ${err}`))

    await ctx.tool.transform((editor) => {
      for (const tool of customTools(sessionManager, projectId, worktree)) {
        editor.add(tool)
      }
    })
    await ctx.session.hook(
      'context',
      systemPromptTransform({ knownRepoPath: (sessionId) => sessionManager.knownRepoPath(sessionId) }),
    )

    const abort = new AbortController()
    const handleEvent = eventHandlers(sessionManager, projectId, worktree)
    const eventLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            EVENT_TYPE_SESSION_DELETED,
            EVENT_TYPE_SESSION_EXECUTION_SUCCEEDED,
            EVENT_TYPE_SESSION_EXECUTION_FAILED,
            EVENT_TYPE_SESSION_EXECUTION_INTERRUPTED,
          ],
          signal: abort.signal,
        })) {
          try {
            await handleEvent(event)
          } catch (err) {
            // A failed handler must not tear down the stream for every later session.
            logger.error(`[event] handler failed: ${err}`)
          }
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          logger.error(`[event] subscription failed: ${err}`)
        }
      }
    })()

    // Awaited by OpenCode when the plugin scope closes. Stop the event stream first,
    // then wait for an in-flight handler and drain pending syncs so graceful shutdown
    // cannot abandon a git transfer or sandbox deletion. The shared deadline bounds
    // shutdown when a handler or sync is stalled on an unreachable sandbox.
    return async () => {
      abort.abort()
      const deadline = Date.now() + 60_000
      const eventsStopped = await waitFor(eventLoop, Math.max(0, deadline - Date.now()))
      if (!eventsStopped) {
        logger.warn('[dispose] event handler still running after 60s; shutdown will proceed')
      }
      const drained = await SessionGitManager.waitForAllPendingSyncs(Math.max(0, deadline - Date.now()))
      if (!drained) {
        for (const sessionId of SessionGitManager.pendingSessionIds()) {
          sessionManager.recordGitReturn(sessionId, 'failed', 'shutdown proceeded before the sync completed')
        }
        logger.warn('[dispose] exiting with git syncs still pending after 60s; a sync may be stalled')
      }
    }
  },
} satisfies DaytonaPluginDefinition

/**
 * Plugin.define is a typed identity helper. This package is CommonJS and the
 * V2 SDK is an optional ESM-only peer, so export the equivalent definition
 * object directly rather than importing or re-exporting the SDK type.
 */
export default daytonaPlugin
