/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The subset of the OpenCode V2 tool context used by Daytona tools.
 * Keeping it local avoids coupling the tool implementations to the
 * version-specific plugin package at runtime.
 */
export type ToolContext = {
  readonly sessionID: string
}
