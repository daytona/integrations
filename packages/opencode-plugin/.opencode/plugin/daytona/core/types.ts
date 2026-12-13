/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Type definitions and constants for the Daytona OpenCode plugin
 */

import type { Sandbox } from '@daytona/sdk/v0'

// OpenCode Types

export type EventSessionDeleted = {
  type: 'session.deleted'
  location?: {
    directory: string
  }
  data: {
    sessionID: string
  }
}

/** @deprecated OpenCode V2 no longer publishes `session.idle`; subscribe to the terminal execution events below. */
export type EventSessionIdle = {
  type: 'session.idle'
  location?: {
    directory: string
  }
  data: {
    sessionID: string
  }
}

export type EventSessionExecution = {
  type:
    | 'session.execution.succeeded'
    | 'session.execution.failed'
    | 'session.execution.interrupted'
  location?: {
    directory: string
  }
  data: {
    sessionID: string
  }
}

// OpenCode constants

export const EVENT_TYPE_SESSION_DELETED = 'session.deleted'
/** @deprecated OpenCode V2 no longer publishes `session.idle`. */
export const EVENT_TYPE_SESSION_IDLE = 'session.idle'
export const EVENT_TYPE_SESSION_EXECUTION_SUCCEEDED = 'session.execution.succeeded'
export const EVENT_TYPE_SESSION_EXECUTION_FAILED = 'session.execution.failed'
export const EVENT_TYPE_SESSION_EXECUTION_INTERRUPTED = 'session.execution.interrupted'

// Daytona plugin types

export type LogLevel = 'INFO' | 'ERROR' | 'WARN'

export type SandboxInfo = {
  id: string
}

/**
 * Last known state of a session's git return path (sandbox → local repository).
 * Persisted so hosts and supervisors can distinguish "agent finished and the
 * changes are back" from "the model finished but the return is pending/broken"
 * without parsing logs:
 * - pending:      return path established, no sync has completed yet
 * - synced:       last sync completed; local opencode/N matches the sandbox
 * - failed:       last sync attempt errored (message carries the git error)
 * - setup-failed: the initial local→sandbox push failed at sandbox creation
 * - disabled:     no local git repository; syncing is off for this session
 */
export type GitReturnState = 'pending' | 'synced' | 'failed' | 'setup-failed' | 'disabled'

export type GitReturnStatus = {
  state: GitReturnState
  message?: string
  updatedAt: number
}

export type SessionInfo = {
  sandboxId: string
  /**
   * Only set when the local worktree is a git repo (used to create opencode/N branches/remotes).
   */
  branchNumber?: number
  /**
   * Worktree this session last ran in. Sessions of one project can live in different
   * linked worktrees, while the project-level field only remembers the last one any
   * session touched. Absent in storage files written by older plugin versions.
   */
  worktree?: string
  gitReturn?: GitReturnStatus
  created: number
  lastAccessed: number
}

export type ProjectSessionData = {
  projectId: string
  worktree: string
  sessions: Record<string, SessionInfo>
}

export type SessionSandboxMap = Map<string, Sandbox | SandboxInfo>

// Daytona plugin constants

export const LOG_LEVEL_INFO: LogLevel = 'INFO'
export const LOG_LEVEL_ERROR: LogLevel = 'ERROR'
export const LOG_LEVEL_WARN: LogLevel = 'WARN'
