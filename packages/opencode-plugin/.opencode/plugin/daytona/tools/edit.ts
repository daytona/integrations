/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

export const editTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: 'Replaces text in a file in the Daytona sandbox. Relative paths resolve against the project directory.',
  args: {
    filePath: z.string(),
    oldString: z.string(),
    newString: z.string(),
  },
  async execute(args: { filePath: string; oldString: string; newString: string }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    const path = resolveSandboxPath(workspace, args.filePath)
    const buffer = await sandbox.fs.readBytes(path)
    const decoder = new TextDecoder()
    const content = decoder.decode(buffer)
    if (args.oldString === '') {
      throw new Error(`oldString must be non-empty; refusing to prepend to ${args.filePath}.`)
    }
    const occurrences = content.split(args.oldString).length - 1
    if (occurrences === 0) {
      throw new Error(`oldString not found in ${args.filePath}; no changes were made.`)
    }
    if (occurrences > 1) {
      throw new Error(
        `oldString is ambiguous (${occurrences} matches) in ${args.filePath}; no changes were made.`,
      )
    }
    const newContent = content.replace(args.oldString, args.newString)
    await sandbox.fs.writeBytes(path, Buffer.from(newContent))
    return `Edited ${args.filePath}`
  },
})
