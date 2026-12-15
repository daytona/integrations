/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAbsolute, posix } from 'path'
import { z } from 'zod'
// DaytonaNotFoundError comes from the root on purpose: it also matches errors from a
// second loaded copy of the SDK, which the `/v0` class doesn't.
import { DaytonaNotFoundError } from '@daytona/sdk'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

// Matches OpenCode's built-in shell default: 2 minutes for foreground commands,
// no timeout for background ones. The model-facing input is milliseconds while
// the Daytona SDK takes seconds, so convert at the call site.
const DEFAULT_FOREGROUND_TIMEOUT_MS = 2 * 60 * 1_000

/** Single-quote a path for the shell so spaces and quotes cannot change the command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export const shellTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
  repoPath: string,
) => ({
  description: 'Executes shell commands in a Daytona sandbox',
  args: {
    command: z.string(),
    workdir: z.string().optional(),
    timeout: z.number().int().nonnegative().optional(),
    background: z.boolean().optional(),
  },
  async execute(args: { command: string; workdir?: string; timeout?: number; background?: boolean }, ctx: ToolContext) {
    const sessionId = ctx.sessionID
    const sandbox = await sessionManager.getSandbox(sessionId, projectId, worktree)
    // Relative workdirs resolve from the sandbox project directory, the implicit cwd
    // of every sandbox tool. Absolute paths are used as given.
    const cwd = args.workdir
      ? isAbsolute(args.workdir) ? args.workdir : posix.join(repoPath, args.workdir)
      : repoPath
    // Background commands have no timeout in the built-in, even when the model passes
    // one; a finite value would only bound the request that starts the async command.
    const timeoutSeconds = args.background
      ? 0
      : Math.ceil((args.timeout ?? DEFAULT_FOREGROUND_TIMEOUT_MS) / 1000)

    if (args.background) {
      const execSessionId = `exec-session-${sessionId}`
      try {
        await sandbox.process.getSession(execSessionId)
      } catch (err) {
        if (!(err instanceof DaytonaNotFoundError)) {
          throw err
        }
        await sandbox.process.createSession(execSessionId)
      }
      await sandbox.process.executeSessionCommand(execSessionId, {
        command: `cd ${shellQuote(cwd)}`,
      })
      const result = await sandbox.process.executeSessionCommand(execSessionId, {
        command: args.command,
        runAsync: true,
      }, timeoutSeconds)
      return `Command started in background (cmdId: ${result.cmdId})`
    } else {
      const result = await sandbox.process.executeCommand(args.command, cwd, undefined, timeoutSeconds)
      return `Exit code: ${result.exitCode}\n${result.result}`
    }
  },
})
