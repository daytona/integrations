/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

export const getPreviewURLTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: 'Gets a preview URL for the Daytona sandbox',
  args: {
    port: z.number().int().min(1).max(65535),
  },
  async execute(args: { port: number }, ctx: ToolContext) {
    const sandbox = await sessionManager.getSandbox(ctx.sessionID, projectId, worktree)
    const previewLink = await sandbox.getPreviewLink(args.port)
    return `Sandbox Preview URL: ${previewLink.url}`
  },
})
