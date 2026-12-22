/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

export const writeTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description:
    'Writes content to a file in the Daytona sandbox, creating missing parent directories. Relative paths resolve against the project directory.',
  args: {
    filePath: z.string(),
    content: z.string(),
  },
  async execute(args: { filePath: string; content: string }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    await sandbox.fs.writeBytes(resolveSandboxPath(workspace, args.filePath), Buffer.from(args.content))
    return `Written ${Buffer.byteLength(args.content, 'utf8')} bytes to ${args.filePath}`
  },
})
