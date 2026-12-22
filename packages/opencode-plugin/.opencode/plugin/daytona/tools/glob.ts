/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'path'
import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'
import { resolveSandboxPath } from './paths'

const MAX_RESULTS = 1000
const GLOB_CHARS = /[*?[{]/

/**
 * Translate a glob into a regular expression over `/`-separated relative paths:
 * `*` and `?` stay within one path segment, `**` crosses segments (and `**` followed by
 * a slash also matches no directory at all), and `[...]` / `{a,b}` work as in shells.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = ''
  let braces = 0
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (c === '?') {
      source += '[^/]'
    } else if (c === '[' && pattern.indexOf(']', i + 2) > i) {
      const close = pattern.indexOf(']', i + 2)
      const body = pattern.slice(i + 1, close).replace(/\\/g, '\\\\')
      source += body.startsWith('!') ? `[^${body.slice(1)}]` : `[${body}]`
      i = close
    } else if (c === '{') {
      braces++
      source += '(?:'
    } else if (c === '}' && braces > 0) {
      braces--
      source += ')'
    } else if (c === ',' && braces > 0) {
      source += '|'
    } else {
      source += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&')
    }
  }
  if (braces > 0) throw new Error(`Invalid glob pattern (unclosed '{'): ${pattern}`)
  return new RegExp(`^${source}$`)
}

export const globTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description:
    'Finds files and directories in the Daytona sandbox whose path matches a glob pattern, searching recursively under `path` (default: the project directory). A pattern without `/` matches names at any depth (`*.ts`); a pattern with `/` matches paths relative to `path` (`src/**/*.ts`). Supports `*`, `?`, `**`, `[...]` and `{a,b}`. Returns absolute paths.',
  args: {
    pattern: z.string(),
    path: z.string().optional(),
  },
  async execute(args: { pattern: string; path?: string }, ctx: ToolContext) {
    const { sandbox, ...workspace } = await sessionManager.getWorkspace(ctx.sessionID, projectId, worktree)
    let base = args.path ? resolveSandboxPath(workspace, args.path) : workspace.repoPath
    const pattern = args.pattern.replace(/^\.\//, '')
    const anchored = pattern.includes('/')
    // Leading literal segments narrow the directory Daytona walks.
    const segments = pattern.split('/').filter((s, i) => s !== '' || i === 0)
    if (segments[0] === '') {
      base = '/'
      segments.shift()
    }
    while (segments.length > 1 && !GLOB_CHARS.test(segments[0])) {
      base = posix.join(base, segments.shift()!)
    }
    if (segments.length === 0) throw new Error('The glob pattern has no file name part.')
    const relativePattern = segments.join('/')
    const name = segments[segments.length - 1]
    // Daytona's glob matches base names with `*` and `?` only; anything richer is
    // fetched with `*` and filtered here.
    const serverPattern = name.includes('**') || /[[{]/.test(name) ? '*' : name
    const filter = anchored || serverPattern !== name ? globToRegExp(relativePattern) : undefined
    const includeGit = pattern.split('/').includes('.git')

    const result = await sandbox.fs.glob(base, serverPattern)
    const matches = result.items.filter((file) => {
      const relative = posix.relative(base, file)
      if (relative === '') return false
      if (!includeGit && /(^|\/)\.git(\/|$)/.test(relative)) return false
      // An unanchored pattern matches names, as Daytona's own glob does.
      return filter ? filter.test(anchored ? relative : posix.basename(relative)) : true
    })
    if (matches.length === 0) return 'No files found.'
    const shown = matches.slice(0, MAX_RESULTS).join('\n')
    return matches.length > MAX_RESULTS
      ? `${shown}\n... (${matches.length - MAX_RESULTS} more results truncated; refine your pattern)`
      : shown
  },
})
