/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

export const lsTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description:
    'Lists files in a directory in the Daytona sandbox (default: the project directory). Relative paths resolve against the project directory.',
  args: {
    dirPath: z.string().optional(),
  },
  async execute(args: { dirPath?: string }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    const path = args.dirPath ? resolveSandboxPath(workspace, args.dirPath) : workspace.repoPath
    const files = await sandbox.fs.list(path)
    return files.items.map((f) => f.name).join('\n')
  },
})
