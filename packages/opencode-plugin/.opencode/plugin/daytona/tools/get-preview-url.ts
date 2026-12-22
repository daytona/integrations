/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

/** Daytona's ceiling for a signed preview link (7 days). */
const MAX_SIGNED_SECONDS = 604_800
const DEFAULT_SIGNED_SECONDS = 3_600

type Access = 'private' | 'signed' | 'public'

export const getPreviewURLTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
) => ({
  description: [
    'Gets a preview URL for a port of a server running in the Daytona sandbox.',
    "access 'private' (default): opens in a browser after Daytona sign-in; makes the port private again if it was public.",
    "access 'signed': a link with a built-in token that anyone holding it can open until it expires (expiresInSeconds, default 3600, at most 604800).",
    "access 'public': makes the port reachable by anyone with the URL, with no Daytona sign-in or preview token, until it is made private again. Only use 'signed' or 'public' when the user asks for a shareable link.",
  ].join(' '),
  args: {
    port: z.number().int().min(1).max(65535),
    access: z.enum(['private', 'signed', 'public']).optional(),
    expiresInSeconds: z.number().int().min(1).max(MAX_SIGNED_SECONDS).optional(),
  },
  async execute(args: { port: number; access?: Access; expiresInSeconds?: number }, ctx: ToolContext) {
    const sandbox = await sessionManager.getSandbox(ctx.sessionID, projectId, worktree)
    const access = args.access ?? 'private'
    const lines: string[] = []
    if (access === 'signed') {
      const link = await sandbox.ports.signedPreviewLink(args.port, {
        expiresInSeconds: args.expiresInSeconds ?? DEFAULT_SIGNED_SECONDS,
      })
      lines.push(`Sandbox Preview URL (signed, expires ${link.expiresAt}): ${link.url}`)
      lines.push('Anyone with this URL can open the port until it expires.')
    } else {
      // expose() registers the endpoint and sets its visibility, so a private request
      // also withdraws an earlier public one.
      const endpoint = await sandbox.ports.expose(args.port, { public: access === 'public' })
      lines.push(`Sandbox Preview URL: ${endpoint.url}`)
      lines.push(
        endpoint.public
          ? 'This port is public: anyone with the URL can open it, with no sign-in or token, until it is made private again.'
          : 'This URL is private: it opens in a browser after Daytona sign-in.',
      )
    }
    if (!(await sandbox.ports.isInUse(args.port).catch(() => true))) {
      lines.push(`Warning: nothing is listening on port ${args.port} in the sandbox yet; start the server (bound to 0.0.0.0) first.`)
    }
    return lines.join('\n')
  },
})
