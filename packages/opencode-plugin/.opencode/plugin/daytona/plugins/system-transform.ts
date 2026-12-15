/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

export type SessionContext = {
  system: Array<{ type: 'text'; text: string }>
}

/**
 * Adds Daytona-specific instructions to the system prompt.
 */
export function systemPromptTransform(repoPath: string) {
  return (event: SessionContext) => {
    event.system.push({
      type: 'text',
      text: [
        '## Daytona Sandbox Integration',
        'This session is integrated with a Daytona sandbox.',
        `The main project repository is located at: ${repoPath}.`,
        'Bash commands will run in this directory.',
        'Put all projects in the project directory. Do NOT try to use the current working directory of the host system.',
        "When executing long-running commands, use the 'background' option to run them asynchronously.",
        'Before showing a preview URL, ensure the server is running in the sandbox on that port.',
        'When the user asks to sync, hand off, or finalize changes, run the gitSync tool and report its result.',
      ].join('\n'),
    })
  }
}
