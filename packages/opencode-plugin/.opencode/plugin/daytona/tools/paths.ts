/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'path'
import type { SandboxWorkspace } from '../core/session-manager'

/**
 * Daytona's file APIs take absolute paths only. Tool paths resolve like the shell's:
 * relative to the project directory (the shell's working directory), `~` to the
 * sandbox user's home, absolute paths as given.
 */
export function resolveSandboxPath(workspace: SandboxWorkspace, value: string): string {
  if (value === '~') return workspace.home
  if (value.startsWith('~/')) return posix.join(workspace.home, value.slice(2))
  return posix.isAbsolute(value) ? posix.normalize(value) : posix.join(workspace.repoPath, value)
}
