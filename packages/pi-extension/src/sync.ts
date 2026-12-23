/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-side git push of the sandbox's commits.
 *
 * The agent commits its own work inside the sandbox (it's prompted to commit but
 * not push). The extension pushes those commits to the session's GitHub branch
 * FROM THE HOST: the sandbox only packs the new commits into a git bundle, the
 * host downloads it, and pushes it to the GitHub URL recorded for the session
 * with the host's `gh` credentials.
 *
 * The sandbox is fully controlled by the agent (it runs as root), so nothing it
 * holds is trusted: neither its remotes (a push through the sandbox follows its
 * `origin`, which the agent can point anywhere) nor its git tooling. No
 * credential is sent to the sandbox for a push, and the destination is fixed on
 * the host. The sandbox's commits can only fast-forward the session branch.
 *
 * Pushes are serialized so overlapping triggers can't race, and a branch with
 * nothing new is skipped.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Sandbox } from '@daytona/sdk/v2'
import { execCommand, withRecovery } from './sandbox.ts'
import { shellQuote } from './util.ts'

export interface PushTarget {
  sandbox: Sandbox
  /** Repository directory inside the sandbox. */
  cwd: string
  /** The session branch, pushed to the branch of the same name at `url`. */
  branch: string
  /**
   * Where to push, decided on the host (the session's GitHub repo URL) — never
   * read from the sandbox.
   */
  url: string
}

export interface PushResult {
  pushed: boolean
}

/**
 * Largest bundle the host downloads: GitHub refuses a push over 2 GiB, so a
 * larger one can't be pushed anyway. It bounds the host disk a sandbox can fill.
 */
export const MAX_BUNDLE_BYTES = 2 * 1024 ** 3
const TOO_LARGE = "The sandbox's new commits are over GitHub's 2 GiB push limit; push smaller commits."

/** Budget for each host git network call (fetch/push). */
const HOST_GIT_TIMEOUT_MS = 30 * 60_000

/**
 * Authenticate host git calls through the `gh` login, replacing any configured
 * credential helper: no token is put in arguments or the environment, and a
 * stale credential from another helper can't be used instead.
 */
const GH_CREDENTIALS = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']

// Serialize pushes across the whole extension so concurrent triggers don't race.
let queue: Promise<unknown> = Promise.resolve()

export function pushChanges(target: PushTarget): Promise<PushResult> {
  const next = queue.then(() => doPush(target))
  queue = next.catch(() => {
    /* keep the chain alive even if one push throws */
  })
  return next
}

async function doPush(target: PushTarget): Promise<PushResult> {
  const { sandbox, cwd, branch, url } = target
  const ref = `refs/heads/${branch}`
  const tracking = `refs/remotes/origin/${branch}`

  // Nothing new when the sandbox's branch is where GitHub has it. The GitHub tip
  // is read on the host, so the sandbox can't make unpushed commits look pushed.
  const listed = await hostGit(tmpdir(), ['ls-remote', url, ref])
  const remoteTip = listed
    .split('\n')
    .map((line) => line.split('\t'))
    .find(([, name]) => name === ref)?.[0]
  if (!remoteTip) throw new Error(`Branch ${branch} no longer exists on GitHub.`)
  if (!(await sandboxStep(sandbox, cwd, branch, compareTip(ref, tracking, remoteTip)))) return { pushed: false }

  const dir = await mkdtemp(join(tmpdir(), 'pi-daytona-push-'))
  const remoteBundle = `/tmp/pi-push-${randomUUID()}.bundle`
  try {
    // A blob-less, depth-1 fetch gives the host the branch tip (the base the
    // sandbox's commits must build on) without downloading file contents. Any
    // object a later step needs is fetched on demand from the same URL.
    await hostGit(dir, ['init', '--quiet', '--bare'])
    await hostGit(dir, ['remote', 'add', 'origin', url])
    await hostGit(dir, ['config', 'remote.origin.promisor', 'true'])
    await hostGit(dir, ['config', 'remote.origin.partialclonefilter', 'blob:none'])
    await hostGit(dir, ['fetch', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', `+${ref}:${ref}`])
    const base = (await hostGit(dir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()

    // Bundle only the commits the sandbox has on top of the GitHub tip.
    const bundled = await sandboxStep(sandbox, cwd, branch, [
      ...compareTip(ref, tracking, base),
      `git cat-file -e ${shellQuote(`${base}^{commit}`)} 2>/dev/null || exit 4`,
      `git merge-base --is-ancestor ${shellQuote(base)} "$tip" || exit 5`,
      `git bundle create ${shellQuote(remoteBundle)} ${shellQuote(ref)} ${shellQuote(`^${base}`)} 2>&1 || exit 6`,
      `[ $(wc -c < ${shellQuote(remoteBundle)}) -le ${MAX_BUNDLE_BYTES} ] || exit 7`,
    ])
    if (!bundled) return { pushed: false }

    // The size check above is the sandbox's word: enforce the limit while downloading too.
    const bundle = join(dir, 'push.bundle')
    const abort = new AbortController()
    const limit = (bytes: number, total?: number) => {
      if (bytes > MAX_BUNDLE_BYTES || (total ?? 0) > MAX_BUNDLE_BYTES) abort.abort()
    }
    try {
      await withRecovery(sandbox, () =>
        sandbox.fs.downloadFile(remoteBundle, bundle, { onProgress: limit, signal: abort.signal }),
      )
    } catch (err) {
      throw abort.signal.aborted ? new Error(TOO_LARGE) : err
    }
    // The bundle comes from the sandbox: check its objects, and take only the
    // session branch, as a fast-forward of the GitHub tip (no `+`).
    await hostGit(dir, ['fetch', '--no-tags', bundle, `${ref}:${ref}`], ['fetch.fsckObjects=true'])
    const newTip = (await hostGit(dir, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()
    if (newTip === base) return { pushed: false }

    // Only if GitHub still has the branch at `base` (which `newTip` fast-forwards):
    // a branch deleted or moved meanwhile fails instead of being recreated or replaced.
    await hostGit(dir, ['push', '--no-verify', `--force-with-lease=${ref}:${base}`, 'origin', `${newTip}:${ref}`])

    // Record the push in the sandbox's tracking ref, so /sandbox's unpushed
    // count sees the branch as pushed. Best-effort.
    await execCommand(sandbox, `git update-ref ${shellQuote(tracking)} ${shellQuote(newTip)}`, cwd).catch(
      () => undefined,
    )
    return { pushed: true }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    await execCommand(sandbox, `rm -f ${shellQuote(remoteBundle)}`).catch(() => undefined)
  }
}

/**
 * Sandbox script lines: read the branch tip into `$tip`; when it equals
 * `expected` (the GitHub tip), record that in the tracking ref (for /sandbox's
 * unpushed count) and stop with nothing to push.
 */
function compareTip(ref: string, tracking: string, expected: string): string[] {
  return [
    `tip=$(git rev-parse --verify --quiet ${shellQuote(`${ref}^{commit}`)}) || exit 3`,
    `if [ "$tip" = ${shellQuote(expected)} ]; then git update-ref ${shellQuote(tracking)} "$tip"; exit 10; fi`,
  ]
}

/** Run a script built from {@link compareTip}: true to go on, false when there is nothing to push. */
async function sandboxStep(sandbox: Sandbox, cwd: string, branch: string, lines: string[]): Promise<boolean> {
  const res = await execCommand(sandbox, lines.join('\n'), cwd)
  switch (res.exitCode) {
    case 0:
      return true
    case 10:
      return false
    case 3:
      throw new Error(`Branch ${branch} no longer exists in the sandbox.`)
    case 4:
    case 5:
      throw new Error(`${branch} on GitHub has commits the sandbox's branch doesn't include (not a fast-forward).`)
    case 7:
      throw new Error(TOO_LARGE)
    default:
      throw new Error(`Could not bundle the sandbox's commits: ${res.output.trim() || `exit ${res.exitCode}`}`)
  }
}

/** Run git on the host in `dir`, authenticated with the `gh` login. Resolves with stdout. */
function hostGit(dir: string, args: string[], config: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GH_CREDENTIALS, ...config.flatMap((c) => ['-c', c]), '-C', dir, ...args],
      {
        // Never prompt: a prompt would hang (stdin is not a terminal) or draw over Pi's UI.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        timeout: HOST_GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        const detail = stderr.trim() || err.message
        const hint = /terminal prompts disabled|could not read username|authentication failed/i.test(detail)
          ? ' — run `gh auth login` and retry.'
          : ''
        reject(new Error(`git ${args[0]} failed: ${detail}${hint}`))
      },
    )
  })
}
