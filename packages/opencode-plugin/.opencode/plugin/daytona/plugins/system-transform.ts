/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

export type SessionContext = {
  readonly sessionID?: string
  system: Array<{ type: 'text'; text: string }>
}

type PromptOptions = {
  /** The session's project path when its sandbox is already known; never connects. */
  knownRepoPath(sessionId: string): string | undefined
}

/**
 * Adds Daytona-specific instructions to the system prompt.
 */
export function systemPromptTransform(options: PromptOptions) {
  return (event: SessionContext) => {
    const repoPath = event.sessionID ? options.knownRepoPath(event.sessionID) : undefined
    const location = repoPath ?? "~/project, in the sandbox user's home directory (/root/project on Daytona's default image)"
    event.system.push({
      type: 'text',
      text: [
        '## Daytona Sandbox Integration',
        'This session is integrated with a Daytona sandbox.',
        `The main project repository is located at: ${location}.`,
        'Shell commands run in this directory, and relative file paths resolve against it.',
        'Put all projects in the project directory. Do NOT try to use the current working directory of the host system.',
        'If a tool the task needs is missing in the sandbox (for example Node.js), install it with the system package manager.',
        "When executing long-running commands, use the 'background' option to run them asynchronously.",
        'Servers must listen on 0.0.0.0, not localhost, to be reachable through a preview URL. For Vite, edit the existing vite.config to set server.host to "0.0.0.0" and server.allowedHosts to true.',
        'Before showing a preview URL, ensure the server is running in the sandbox on that port.',
        'When the user asks to sync, hand off, or finalize changes, run the gitSync tool and report its result.',
      ].join('\n'),
    })
  }
}
