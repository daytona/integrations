/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

export const multieditTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: 'Applies multiple edits to a file in the Daytona sandbox atomically. Relative paths resolve against the project directory.',
  args: {
    filePath: z.string(),
    edits: z.array(
      z.object({
        oldString: z.string(),
        newString: z.string(),
      }),
    ),
  },
  async execute(args: { filePath: string; edits: Array<{ oldString: string; newString: string }> }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    const path = resolveSandboxPath(workspace, args.filePath)
    const buffer = await sandbox.fs.readBytes(path)
    const decoder = new TextDecoder()
    let content = decoder.decode(buffer)

    for (const [i, edit] of args.edits.entries()) {
      if (edit.oldString === '') {
        throw new Error(`edits[${i}].oldString is empty; refusing to prepend to ${args.filePath}.`)
      }
      const occurrences = content.split(edit.oldString).length - 1
      if (occurrences === 0) {
        throw new Error(
          `edits[${i}].oldString not found in ${args.filePath}: ${JSON.stringify(edit.oldString)}`,
        )
      }
      if (occurrences > 1) {
        throw new Error(
          `edits[${i}].oldString is ambiguous (${occurrences} matches) in ${args.filePath}: ${JSON.stringify(edit.oldString)}`,
        )
      }
      content = content.replace(edit.oldString, edit.newString)
    }

    await sandbox.fs.writeBytes(path, Buffer.from(content))
    return `Applied ${args.edits.length} edits to ${args.filePath}`
  },
})
