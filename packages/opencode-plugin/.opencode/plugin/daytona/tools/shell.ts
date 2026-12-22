/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'
import type { ProcessHandle } from '@daytona/sdk/v2'

// Matches OpenCode's built-in shell default: 2 minutes for foreground commands,
// no timeout for background ones. The model-facing input is milliseconds while
// the Daytona SDK takes seconds, so convert at the call site.
const DEFAULT_FOREGROUND_TIMEOUT_MS = 2 * 60 * 1_000
// How long a background command is watched before the tool returns, so a command that
// fails at once (not found, port in use) reports its error instead of "started".
const BACKGROUND_STARTUP_SECONDS = 2
const BACKGROUND_OUTPUT_CHARS = 4_000
const BACKGROUND_LOG_PAGES = 20

/** Tag of every background process the plugin starts (`process.list({ tag })`). */
export const BACKGROUND_TAG = 'opencode'

function tail(text: string, max: number): string {
  return text.length > max ? `...${text.slice(-max)}` : text
}

/** stdout and stderr written so far, following log pages up to a bound. */
async function startupOutput(handle: ProcessHandle): Promise<string> {
  const chunks: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < BACKGROUND_LOG_PAGES; page++) {
    const logs = await handle.logs(cursor ? { cursor } : {})
    for (const frame of logs.items) {
      if (frame.channel === 'stdout' || frame.channel === 'stderr') chunks.push(frame.data)
    }
    if (logs.eof || logs.items.length === 0 || !logs.nextCursor || logs.nextCursor === cursor) break
    cursor = logs.nextCursor
  }
  return chunks.join('')
}

export const shellTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description:
    'Executes shell commands in the Daytona sandbox. Commands run in the project directory unless `workdir` is set; `timeout` is in milliseconds (default 2 minutes, 0 for none). Use `background` for servers and other long-running commands: they keep running after the tool returns.',
  args: {
    command: z.string(),
    workdir: z.string().optional(),
    timeout: z.number().int().nonnegative().optional(),
    background: z.boolean().optional(),
  },
  async execute(args: { command: string; workdir?: string; timeout?: number; background?: boolean }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    // Relative workdirs resolve from the sandbox project directory, the implicit cwd
    // of every sandbox tool. Absolute paths are used as given.
    const cwd = args.workdir ? resolveSandboxPath(workspace, args.workdir) : workspace.repoPath

    if (args.background) {
      // Background commands have no timeout in the built-in, even when the model passes
      // one. Each runs as its own process; shell state (cd, exports) does not carry
      // over between commands.
      const handle = await sandbox.process.start(args.command, { cwd, tag: BACKGROUND_TAG })
      const early = await handle.wait({ timeoutSeconds: BACKGROUND_STARTUP_SECONDS })
      const logs = await startupOutput(handle).catch(() => '')
      const output = tail(logs.trim(), BACKGROUND_OUTPUT_CHARS)
      if (early.reason === 'timed_out') {
        return [
          `Command started in background (process id: ${handle.id}).`,
          output ? `Output so far:\n${output}` : 'No output yet.',
        ].join('\n')
      }
      const status = early.exitCode !== undefined ? `exit code ${early.exitCode}` : early.reason
      return `Background command ended within ${BACKGROUND_STARTUP_SECONDS}s (${status}).\n${output}`
    }

    const timeoutSeconds = Math.ceil((args.timeout ?? DEFAULT_FOREGROUND_TIMEOUT_MS) / 1000)
    const result = await sandbox.exec(args.command, {
      cwd,
      ...(timeoutSeconds > 0 ? { executionTimeoutSeconds: timeoutSeconds } : {}),
    })
    if (result.reason === 'timed_out') {
      return `Command timed out after ${timeoutSeconds}s and was killed.\n${result.output}`
    }
    if (result.exitCode === undefined) {
      return `Command ended without an exit code (${result.reason}${result.signal ? `, signal ${result.signal}` : ''}).\n${result.output}`
    }
    return `Exit code: ${result.exitCode}\n${result.output}`
  },
})
