/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

const MAX_MATCHES = 100

export const grepTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description:
    'Searches file contents in the Daytona sandbox for a literal text (not a regular expression), recursively under `path` (default: the project directory). Returns `file:line: content` for each matching line.',
  args: {
    pattern: z.string(),
    path: z.string().optional(),
  },
  async execute(args: { pattern: string; path?: string }, ctx: ToolContext) {
    if (!args.pattern) throw new Error('pattern must be non-empty')
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    const base = args.path ? resolveSandboxPath(workspace, args.path) : workspace.repoPath
    const result = await sandbox.fs.grep(base, args.pattern)
    const matches = result.items.filter((m) => !/(^|\/)\.git(\/|$)/.test(m.file))
    if (matches.length === 0) return 'No matches found.'
    const formatted = matches
      .slice(0, MAX_MATCHES)
      .map((m) => `${m.file}:${m.line}: ${m.content}`)
      .join('\n')
    if (matches.length > MAX_MATCHES) {
      return `${formatted}\n... (${matches.length - MAX_MATCHES} more matches truncated; refine your pattern)`
    }
    return formatted
  },
})
