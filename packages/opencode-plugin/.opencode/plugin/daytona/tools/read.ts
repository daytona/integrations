/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

export const readTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: 'Reads file from Daytona sandbox',
  args: {
    filePath: z.string(),
  },
  async execute(args: { filePath: string }, ctx: ToolContext) {
    const sandbox = await sessionManager.getSandbox(ctx.sessionID, projectId, worktree)
    const buffer = await sandbox.fs.downloadFile(args.filePath)
    const decoder = new TextDecoder()
    return decoder.decode(buffer)
  },
})
