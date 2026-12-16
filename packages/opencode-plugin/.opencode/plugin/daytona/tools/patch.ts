/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'path'
import { z } from 'zod'
import { DaytonaNotFoundError } from '@daytona/sdk'
import type { ToolContext } from './context'
import type { DaytonaSessionManager } from '../core/session-manager'

/**
 * Registered as `patch` to replace OpenCode's built-in patch tool, which edits
 * files on the user's machine. OpenCode's patch plugin keeps `patch` for GPT
 * models and removes `edit`/`write` from the request, so replacing this name is
 * what keeps GPT-model edits inside the sandbox too.
 */
const DESCRIPTION = `Edits files in the Daytona sandbox.

Use the \`patch\` tool to edit files. Your patch language is a stripped-down, file-oriented diff format designed to be easy to parse and safe to apply. You can think of it as a high-level envelope:

*** Begin Patch
[ one or more file sections ]
*** End Patch

Within that envelope, you get a sequence of file operations.
You MUST include a header to specify the action you are taking.
Each operation starts with one of three headers:

*** Add File: <path> - create a new file. Every following line is a + line (the initial contents).
*** Delete File: <path> - remove an existing file. Nothing follows.
*** Update File: <path> - patch an existing file in place (optionally with a rename).

Example patch:

\`\`\`
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-print("Hi")
+print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch
\`\`\`

It is important to remember:

- You must include a header with your intended action (Add/Delete/Update)
- You must prefix new lines with \`+\` even when creating a new file`

type PatchModule = typeof import('@opencode/util/patch')
let patchModule: Promise<PatchModule> | undefined

/** @opencode/util is ESM-only while this plugin compiles to CommonJS. */
function loadPatch() {
  return (patchModule ??= import('@opencode/util/patch'))
}

type Prepared =
  | { type: 'add'; path: string; absolute: string; content: string }
  | { type: 'delete'; path: string; absolute: string }
  | {
      type: 'update'
      path: string
      absolute: string
      content: string
      movePath?: string
      moveAbsolute?: string
    }

function resolvePath(repoPath: string, value: string) {
  return posix.isAbsolute(value) ? posix.normalize(value) : posix.join(repoPath, value)
}

function errorMessage(error: unknown) {
  if (error instanceof DaytonaNotFoundError) return 'file does not exist'
  return error instanceof Error ? error.message : String(error)
}

export const patchTool = (
  sessionManager: DaytonaSessionManager,
  projectId: string,
  worktree: string,
  repoPath: string,
) => ({
  description: DESCRIPTION,
  options: { codemode: false, permission: 'edit' },
  args: {
    patchText: z.string(),
  },
  async execute(args: { patchText: string }, ctx: ToolContext) {
    if (!args.patchText) {
      throw new Error('patchText is required')
    }

    const { Patch } = await loadPatch()
    const parsed = Patch.parse(args.patchText)
    if (parsed._tag === 'Failure') {
      throw new Error(`patch verification failed: ${parsed.failure.message}`)
    }
    const hunks = parsed.success
    if (hunks.length === 0) {
      throw new Error('patch rejected: empty patch')
    }

    const sandbox = await sessionManager.getSandbox(ctx.sessionID, projectId, worktree)

    // Paths are resolved against the project root, like the built-in patch tool,
    // so relative patch paths work even though the sandbox's cwd is the home dir.
    const updates = new Map<string, string | null>()
    const prepared: Prepared[] = []
    for (const hunk of hunks) {
      const absolute = resolvePath(repoPath, hunk.path)

      if (hunk.type === 'add') {
        const content =
          hunk.contents.endsWith('\n') || hunk.contents === '' ? hunk.contents : `${hunk.contents}\n`
        prepared.push({ type: 'add', path: hunk.path, absolute, content })
        updates.set(absolute, content)
        continue
      }

      if (hunk.type === 'delete') {
        const previous = updates.get(absolute)
        if (previous === null) {
          throw new Error(`patch verification failed: Failed to delete ${hunk.path}: file does not exist`)
        }
        if (previous === undefined) {
          try {
            await sandbox.fs.downloadFile(absolute)
          } catch (error) {
            throw new Error(
              `patch verification failed: Failed to delete ${hunk.path}: ${errorMessage(error)}`,
            )
          }
        }
        prepared.push({ type: 'delete', path: hunk.path, absolute })
        updates.set(absolute, null)
        continue
      }

      const previous = updates.get(absolute)
      if (previous === null) {
        throw new Error(
          `patch verification failed: Failed to read file to update ${absolute}: file does not exist`,
        )
      }
      let original: string
      if (previous !== undefined) {
        original = previous
      } else {
        try {
          original = (await sandbox.fs.downloadFile(absolute)).toString('utf8')
        } catch (error) {
          throw new Error(
            `patch verification failed: Failed to read file to update ${absolute}: ${errorMessage(error)}`,
          )
        }
      }

      let update: ReturnType<PatchModule['Patch']['derive']>
      try {
        update = Patch.derive(hunk.path, hunk.chunks, original)
      } catch (error) {
        throw new Error(`patch verification failed: ${errorMessage(error)}`)
      }
      const next = Patch.joinBom(update.content, update.bom)
      const moveAbsolute = hunk.movePath ? resolvePath(repoPath, hunk.movePath) : undefined
      const move = moveAbsolute && moveAbsolute !== absolute ? moveAbsolute : undefined
      prepared.push({
        type: 'update',
        path: hunk.path,
        absolute,
        content: next,
        movePath: move ? hunk.movePath : undefined,
        moveAbsolute: move,
      })
      if (move) {
        updates.set(absolute, null)
        updates.set(move, next)
      } else {
        updates.set(absolute, next)
      }
    }

    const applied: Array<{ type: 'add' | 'update' | 'delete'; resource: string }> = []
    const completed = () =>
      applied.length > 0
        ? `. Completed before failure: ${applied.map((item) => item.resource).join(', ')}`
        : ''

    for (const change of prepared) {
      if (change.type === 'delete') {
        try {
          await sandbox.fs.deleteFile(change.absolute)
        } catch (error) {
          throw new Error(`Failed to delete ${change.path}: ${errorMessage(error)}${completed()}`)
        }
        applied.push({ type: 'delete', resource: change.path })
        continue
      }

      if (change.type === 'update' && change.moveAbsolute) {
        try {
          await sandbox.fs.uploadFile(Buffer.from(change.content), change.moveAbsolute)
        } catch (error) {
          throw new Error(`Failed to write ${change.movePath}: ${errorMessage(error)}${completed()}`)
        }
        try {
          await sandbox.fs.deleteFile(change.absolute)
        } catch (error) {
          throw new Error(
            `Wrote ${change.movePath} but failed to remove ${change.path}: ${errorMessage(error)}${completed()}`,
          )
        }
        applied.push({ type: 'update', resource: change.movePath! })
        continue
      }

      try {
        await sandbox.fs.uploadFile(Buffer.from(change.content), change.absolute)
      } catch (error) {
        throw new Error(`Failed to write ${change.path}: ${errorMessage(error)}${completed()}`)
      }
      applied.push({ type: change.type, resource: change.path })
    }

    return [
      'Success. Updated the following files:',
      ...applied.map(
        (item) => `${item.type === 'add' ? 'A' : item.type === 'delete' ? 'D' : 'M'} ${item.resource}`,
      ),
    ].join('\n')
  },
})
