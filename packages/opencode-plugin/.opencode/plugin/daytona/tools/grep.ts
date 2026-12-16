/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { Match } from '@daytona/sdk/v0'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

export const grepTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: 'Searches for text pattern in files in Daytona sandbox',
  args: {
    pattern: z.string(),
  },
  async execute(args: { pattern: string }, ctx: ToolContext) {
    const sandbox = await sessionManager.getSandbox(ctx.sessionID, projectId, worktree)
    const workDir = await sandbox.getWorkDir()
    if (!workDir) {
      throw new Error('Work directory not available')
    }
    const matches = await sandbox.fs.findFiles(workDir, args.pattern)
    const maxMatches = 100
    const formatted = matches
      .slice(0, maxMatches)
      .map((m: Match) => `${m.file}:${m.line}: ${m.content}`)
      .join('\n')
    if (matches.length > maxMatches) {
      return `${formatted}\n... (${matches.length - maxMatches} more matches truncated; refine your pattern)`
    }
    return formatted
  },
})
