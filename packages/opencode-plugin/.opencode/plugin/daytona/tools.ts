/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool implementations for Daytona sandbox integration
 */

import { z } from 'zod'
import { shellTool } from './tools/shell'
import { readTool } from './tools/read'
import { writeTool } from './tools/write'
import { editTool } from './tools/edit'
import { multieditTool } from './tools/multiedit'
import { lsTool } from './tools/ls'
import { globTool } from './tools/glob'
import { grepTool } from './tools/grep'
import { getPreviewURLTool } from './tools/get-preview-url'
import { gitSyncTool } from './tools/git-sync'
import type { ToolContext } from './tools/context'

import type { DaytonaSessionManager } from './core/session-manager'

type ToolDefinition = {
  description: string
  args: Record<string, z.ZodType>
  execute(args: any, ctx: ToolContext): Promise<string>
}

/**
 * Convert the plugin's internal tool definitions into OpenCode V2 tools.
 * V2 tools expose a single input schema and return structured content.
 */
function defineTool(name: string, tool: ToolDefinition) {
  return {
    name,
    description: tool.description,
    input: z.object(tool.args),
    async execute(args: unknown, ctx: ToolContext) {
      return { content: await tool.execute(args, ctx) }
    },
  }
}

export function createDaytonaTools(
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) {
  const repoPath = sessionManager.repoPath
  return [
    // Registered as `shell` to replace OpenCode's built-in command tool, which would
    // otherwise run on the user's machine instead of in the Daytona sandbox.
    defineTool('shell', shellTool(sessionManager, projectId, worktree, repoPath)),
    defineTool('read', readTool(sessionManager, projectId, worktree)),
    defineTool('write', writeTool(sessionManager, projectId, worktree)),
    defineTool('edit', editTool(sessionManager, projectId, worktree)),
    defineTool('multiedit', multieditTool(sessionManager, projectId, worktree)),
    defineTool('ls', lsTool(sessionManager, projectId, worktree)),
    defineTool('glob', globTool(sessionManager, projectId, worktree)),
    defineTool('grep', grepTool(sessionManager, projectId, worktree)),
    defineTool('getPreviewURL', getPreviewURLTool(sessionManager, projectId, worktree)),
    defineTool('gitSync', gitSyncTool(sessionManager, projectId, worktree)),
  ]
}
