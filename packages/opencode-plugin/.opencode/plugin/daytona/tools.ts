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
import { patchTool } from './tools/patch'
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

type ToolOptions = {
  codemode: false
  permission?: 'edit'
}

/**
 * Convert the plugin's internal tool definitions into OpenCode V2 tools.
 * V2 tools expose a single input schema and return structured content.
 *
 * `codemode: false` keeps every sandbox tool directly available to the model:
 * Code Mode is on by default and only exposes tools with that option, so without
 * it the model would reach shell/read/edit only through `execute`. The built-in
 * tools this plugin replaces all set it.
 */
function defineTool(name: string, tool: ToolDefinition, options: ToolOptions = { codemode: false }) {
  return {
    name,
    description: tool.description,
    input: z.object(tool.args),
    options,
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
  // Mutation tools carry the same `edit` permission as the built-ins they replace.
  const editOptions: ToolOptions = { codemode: false, permission: 'edit' }
  return [
    // Registered as `shell` to replace OpenCode's built-in command tool, which would
    // otherwise run on the user's machine instead of in the Daytona sandbox.
    defineTool('shell', shellTool(sessionManager, projectId, worktree, repoPath)),
    defineTool('read', readTool(sessionManager, projectId, worktree)),
    defineTool('write', writeTool(sessionManager, projectId, worktree), editOptions),
    defineTool('edit', editTool(sessionManager, projectId, worktree), editOptions),
    defineTool('multiedit', multieditTool(sessionManager, projectId, worktree), editOptions),
    // The built-in patch tool is local too, and the patch plugin removes
    // edit/write for some GPT models, leaving patch as their editing path.
    defineTool('patch', patchTool(sessionManager, projectId, worktree, repoPath), editOptions),
    defineTool('ls', lsTool(sessionManager, projectId, worktree)),
    defineTool('glob', globTool(sessionManager, projectId, worktree)),
    defineTool('grep', grepTool(sessionManager, projectId, worktree)),
    defineTool('getPreviewURL', getPreviewURLTool(sessionManager, projectId, worktree)),
    // gitSync pulls commits into the host repository, so it sits behind the same
    // edit permission gate as the file-mutation tools.
    defineTool('gitSync', gitSyncTool(sessionManager, projectId, worktree), editOptions),
  ]
}
