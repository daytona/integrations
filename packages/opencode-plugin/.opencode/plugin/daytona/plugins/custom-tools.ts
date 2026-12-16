/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDaytonaTools } from '../tools'
import { logger } from '../core/logger'
import type { DaytonaSessionManager } from '../core/session-manager'

/**
 * Custom tools for Daytona sandbox: file ops, command execution, search.
 */
export function customTools(
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) {
  logger.info('OpenCode started with Daytona plugin')
  return createDaytonaTools(sessionManager, projectId, worktree)
}
