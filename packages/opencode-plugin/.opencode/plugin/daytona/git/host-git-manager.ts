/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger, redactCredentials } from '../core/logger'
import type { GatewayEndpoint, HostKeyVerification } from './gateway-host-key'
import { knownHostsHost } from './gateway-host-key'
import { spawnSync } from 'child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { isAbsolute, join, resolve as pathResolve } from 'path'

type ExecResult = {
  ok: boolean
  stdout: string
  stderr: string
  status: number | null
}

type ExecOptions = {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

// Runs git with an explicit argument vector and no shell, so interpolated values
// (SSH URLs, refs, remote names) can never be interpreted as shell syntax.
function execGit(args: string[], options: ExecOptions = {}): ExecResult {
  const res = spawnSync('git', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    ...options,
  })
  if (res.error) {
    return { ok: false, stdout: '', stderr: res.error.message, status: null }
  }
  const status = typeof res.status === 'number' ? res.status : null
  return { ok: status === 0, stdout: res.stdout ?? '', stderr: res.stderr ?? '', status }
}

// POSIX sh single-quoting (close, escape, reopen): GIT_SSH_COMMAND is parsed by the
// shell, so an unquoted known_hosts path containing spaces would split into ssh args.
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Credentials and trust settings for one sandbox transfer. `user` is what the Daytona SSH
 * gateway authenticates: `<sandbox id>#<short-lived access token>`.
 */
export type SandboxSshAccess = {
  user: string
  endpoint: GatewayEndpoint
  verification: HostKeyVerification
}

// The remote side runs `git receive-pack` / `git upload-pack` instead of the dashed
// programs: Daytona's default image installs git outside the SSH session's PATH except
// for the `git` binary itself, so `git-receive-pack` is not found there.
const RECEIVE_PACK = '--receive-pack=git receive-pack'
const UPLOAD_PACK = '--upload-pack=git upload-pack'

const HOST_KEY_FAILURE = /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/

// A refused host key will not change on retry, so it fails the transfer at once, with
// the steps to check and re-pin the gateway.
function hostKeyFailure(stderr: string, access: SandboxSshAccess): Error | undefined {
  if (!HOST_KEY_FAILURE.test(stderr)) return undefined
  const host = knownHostsHost(access.endpoint)
  const { verification } = access
  const scan = `ssh-keyscan -p ${access.endpoint.port} ${access.endpoint.host} | ssh-keygen -lf -`
  const detail =
    verification.mode === 'pinned'
      ? `The SSH gateway ${host} presented a host key that differs from the one pinned on first use in ${verification.knownHostsFile}. ` +
        `Either the gateway's key changed or something between this machine and Daytona is intercepting the connection. ` +
        `Check the key the gateway presents (\`${scan}\`), and if you trust it, remove the old entry with \`ssh-keygen -R ${shellQuote(host)} -f ${shellQuote(verification.knownHostsFile)}\` and sync again.`
      : verification.mode === 'manual'
        ? `The SSH gateway ${host} presented a host key that DAYTONA_SSH_KNOWN_HOSTS (${verification.knownHostsFile}) does not list. ` +
          `Add the gateway's key to that file after checking it (\`${scan}\`).`
        : `Your SSH client refused the host key of the SSH gateway ${host}.`
  return new Error(`${detail}\n${stderr.trim()}`)
}

class HostKeyError extends Error {}

function transferError(rawStderr: string, access: SandboxSshAccess): Error {
  const stderr = redactCredentials(rawStderr)
  const refused = hostKeyFailure(stderr, access)
  return refused ? new HostKeyError(refused.message) : new Error(stderr)
}

// Runs `fn` with the environment for the git invocations that talk to the sandbox
// gateway. The SSH username carries the short-lived access token. It never becomes part of the
// remote URL, so it is not written to .git/config, to FETCH_HEAD, or to logs that print
// the URL. It is not passed as an ssh option either: GIT_SSH_COMMAND runs through sh, so
// `-o User=...` would sit in the arguments of the sh and ssh processes, which other
// local users can read from the process list. Instead it goes into an owner-only
// ssh_config file in a fresh private directory, handed to ssh with -F; only the path is
// in the arguments, and the directory is removed as soon as `fn` returns.
//
// -F replaces the default config files, so the private file includes them again after
// the User line (first value wins, so the token stays the user): the user's config
// first, then the system config, the order ssh reads them in without -F.
function withTransferEnv<T>(access: SandboxSshAccess, fn: (env: NodeJS.ProcessEnv) => T): T {
  // The user is written as a quoted value: a line break would end the User line and let
  // the rest be read as further directives, and a quote would end the value.
  if (!access.user || /[\0\r\n"\s]/.test(access.user)) {
    throw new Error('The SSH access token for sandbox transfers is empty or contains a line break, quote or space')
  }
  const dir = mkdtempSync(join(tmpdir(), 'daytona-ssh-'))
  try {
    const configFile = join(dir, 'config')
    const config = [`User "${access.user}"`, 'Include ~/.ssh/config', 'Include /etc/ssh/ssh_config', '']
    writeFileSync(configFile, config.join('\n'), { mode: 0o600, flag: 'wx' })
    return fn(transferEnv(configFile, access))
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      logger.warn(`Failed to remove the temporary SSH config directory ${dir}: ${err}`)
    }
  }
}

// The plugin owns this command completely. OpenSSH honors the FIRST value it sees for an
// option, so appending `User`/pinning options to a user-supplied GIT_SSH_COMMAND would
// silently lose to whatever that command already sets (a `-l git` there would make the
// transfer authenticate as `git`, not as the token). GIT_SSH, core.sshCommand and
// ssh.variant are likewise not consulted: they exist for the user's other remotes and
// stay in effect for them. The one legitimate need - a non-default OpenSSH binary - is
// DAYTONA_SSH_BINARY, an absolute path with no arguments, which keeps the option set
// under plugin control.
//
// Host verification follows the resolved HostKeyVerification: a manual or auto-pinned
// known_hosts file becomes the ONLY verification root (GlobalKnownHostsFile=/dev/null, so a
// matching entry in /etc/ssh/ssh_known_hosts cannot satisfy verification either). The
// auto-pinned file accepts a gateway it has no entry for yet and records its key
// (accept-new); a manual file must already list it. "inherited" leaves the SSH client's
// normal verification in place.
//
// Values cross two parsers. sh splits GIT_SSH_COMMAND into ssh's argv (outer single
// quotes), then OpenSSH splits the UserKnownHostsFile VALUE on whitespace as a file
// list (inner double quotes keep a spaced path as one file). OpenSSH's config grammar
// has no escape for a literal double quote inside a quoted value, so such paths are
// rejected instead of being silently mis-pinned.
function transferEnv(configFile: string, access: SandboxSshAccess): NodeJS.ProcessEnv {
  const { verification } = access
  const binary = process.env.DAYTONA_SSH_BINARY?.trim() || 'ssh'
  if (binary !== 'ssh' && !isAbsolute(binary)) {
    throw new Error('DAYTONA_SSH_BINARY must be an absolute path to an OpenSSH client binary')
  }
  const parts = [binary === 'ssh' ? 'ssh' : shellQuote(binary), '-F', shellQuote(configFile)]
  if (verification.mode !== 'inherited') {
    if (verification.knownHostsFile.includes('"')) {
      throw new Error('The known_hosts path for sandbox transfers must not contain a double quote (") character')
    }
    // The pin file must be the ONLY trust root, so every ssh_config directive that can
    // add or redirect host-key trust is neutralized here (first value wins, and we own
    // the command): KnownHostsCommand can supply extra accepted keys from a program;
    // UpdateHostKeys lets a connected server append further keys to the pin file;
    // VerifyHostKeyDNS admits SSHFP records as a trust source; HostKeyAlias changes
    // which name is looked up, so it is fixed to the pinned host.
    parts.push(
      '-o',
      shellQuote(`UserKnownHostsFile="${verification.knownHostsFile}"`),
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      verification.mode === 'pinned' ? 'StrictHostKeyChecking=accept-new' : 'StrictHostKeyChecking=yes',
      '-o',
      'KnownHostsCommand=none',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'VerifyHostKeyDNS=no',
      '-o',
      shellQuote(`HostKeyAlias=${knownHostsHost(access.endpoint)}`),
    )
  }
  // GIT_SSH_VARIANT=ssh: git otherwise applies the user's ssh.variant to OUR command -
  // `tortoiseplink` appends -batch and `simple` drops every -o option (and -p, the
  // gateway port), so the transfer would not reach the gateway as configured. The env var outranks the config setting for this invocation only.
  return { ...process.env, GIT_SSH_COMMAND: parts.join(' '), GIT_SSH_VARIANT: 'ssh' }
}

const LEGACY_REMOTE_URL_PATTERN = /^remote\.(sandbox-\d+)\.url (ssh:\/\/)[^@/\s]+@(\S+)$/

export class HostGitManager {
  // Per-repo serialization: one queue per git-common-dir. Linked worktrees (git worktree
  // add) of the same repo share `.git/config` and refs, so they must share a queue to
  // avoid racing on `remote add/remove` and `.git/config.lock`. Different repos still
  // proceed in parallel.
  private static operationQueues = new Map<string, Promise<void>>()

  // cwd → queue-key cache. `git rev-parse --git-common-dir` shells out; caching avoids
  // running it on every enqueue. Repo layout doesn't move at runtime, so this is stable.
  private static queueKeyCache = new Map<string, string>()

  /**
   * Resolve the serialization key for a worktree: the CANONICAL absolute path of its
   * shared git dir (common across linked worktrees of the same repo). Canonicalizing
   * with realpath collapses symlinked aliases onto the same key, so two callers
   * reaching the same repo via different symlink paths still share a queue and can't
   * race on `.git/config`. Falls back to (canonical) cwd if git can't identify a repo.
   */
  private static queueKeyFor(cwd: string): string {
    const cached = HostGitManager.queueKeyCache.get(cwd)
    if (cached) return cached
    const res = execGit(['rev-parse', '--git-common-dir'], { cwd })
    const rawPath = !res.ok
      ? cwd
      : (() => {
          const out = res.stdout.trim()
          return isAbsolute(out) ? out : pathResolve(cwd, out)
        })()
    let key: string
    try {
      key = realpathSync(rawPath)
    } catch {
      // Path may have been deleted between git resolution and our stat; use as-is
      key = rawPath
    }
    HostGitManager.queueKeyCache.set(cwd, key)
    return key
  }

  /**
   * Chain `fn` onto the queue for the repo containing `cwd`. The stored promise is
   * always-resolves so a failure doesn't poison the chain; callers still see errors via
   * `await` on the returned promise. Cleared from the map when the tail settles to avoid
   * leaking entries for repos that are no longer active.
   */
  private static enqueue<T>(cwd: string, fn: () => Promise<T>): Promise<T> {
    const queueKey = HostGitManager.queueKeyFor(cwd)
    const prev = HostGitManager.operationQueues.get(queueKey) ?? Promise.resolve()
    const operation = prev.then(fn)
    const stored: Promise<void> = operation.then(
      () => undefined,
      () => undefined,
    )
    HostGitManager.operationQueues.set(queueKey, stored)
    stored.then(() => {
      if (HostGitManager.operationQueues.get(queueKey) === stored) {
        HostGitManager.operationQueues.delete(queueKey)
      }
    })
    return operation
  }

  /** Cached OID of an empty commit used to reserve branch refs (branches must point at commits, not blobs). */
  private emptyCommitOidCache = new Map<string, string>()

  /**
   * Checks if a git repository exists in the current directory
   * @returns true if a git repo exists, false otherwise
   */
  hasRepo(cwd?: string): boolean {
    return execGit(['rev-parse', '--is-inside-work-tree'], cwd ? { cwd } : {}).ok
  }

  /**
   * Allocates the next available opencode/N branch number by scanning local refs and
   * reserving the chosen number by creating the ref immediately.
   *
   * This avoids relying on OpenCode's project ID and works even in repos with no commits.
   */
  allocateAndReserveBranchNumber(cwd: string, prefix = 'opencode'): number {
    const start = Date.now()
    if (!this.hasRepo(cwd)) {
      throw new Error('No local git repository found.')
    }

    const base = `refs/heads/${prefix}/`
    const listRes = execGit(['for-each-ref', '--format=%(refname:strip=3)', base], { cwd })
    if (!listRes.ok) throw new Error(listRes.stderr)
    const list = listRes.stdout.trim()
    const nums =
      list.length === 0
        ? []
        : list
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => Number.parseInt(s, 10))
            .filter((n) => Number.isFinite(n) && n > 0)

    let n = (nums.length ? Math.max(...nums) : 0) + 1
    const maxAttempts = 50 // Circuit-breaker
    let attempts = 0
    while (n < 1_000_000 && attempts < maxAttempts) {
      attempts++
      const ref = `${base}${n}`
      if (this.refExists(cwd, ref)) {
        n++
        continue
      }
      const oid = this.getOrCreateEmptyCommitOid(cwd)
      const result = execGit(['update-ref', ref, oid], { cwd })
      if (result.ok) {
        logger.info(`[branch-alloc] reserved ${prefix}/${n} in ${Date.now() - start}ms`)
        return n
      } else {
        // If we raced or hit an edge case, try the next number.
        n++
      }
    }
    const oid = this.getOrCreateEmptyCommitOid(cwd)
    const last = execGit(['update-ref', `${base}${n}`, oid], { cwd })
    if (last.ok) {
      logger.info(`[branch-alloc] reserved ${prefix}/${n} in ${Date.now() - start}ms`)
      return n
    }
    throw new Error(`Failed to allocate branch number after ${attempts} attempts. Last error: ${last.stderr}`)
  }

  private refExists(cwd: string, ref: string): boolean {
    return execGit(['show-ref', '--verify', '--quiet', ref], { cwd }).ok
  }

  /** Commit OID a local ref points at, or '' if the ref does not exist. */
  getRefOid(cwd: string, ref: string): string {
    const res = execGit(['rev-parse', '--verify', '--quiet', ref], { cwd })
    return res.ok ? res.stdout.trim() : ''
  }

  /**
   * Returns a commit OID that branch refs can point at. Uses HEAD if the repo has commits,
   * otherwise creates and caches an empty commit (empty tree + commit). Branch refs must
   * point at commits, not blobs.
   */
  private getOrCreateEmptyCommitOid(cwd: string): string {
    const cached = this.emptyCommitOidCache.get(cwd)
    if (cached) return cached
    const headRes = execGit(['rev-parse', 'HEAD'], { cwd })
    const head = headRes.ok ? headRes.stdout.trim() : ''
    if (head) {
      this.emptyCommitOidCache.set(cwd, head)
      return head
    }

    // Create an empty tree (idempotent) then a commit pointing at it.
    const treeResult = spawnSync('git', ['hash-object', '-t', 'tree', '-w', '--stdin'], {
      input: '',
      cwd,
      encoding: 'utf8',
    })
    const treeOid = treeResult.stdout?.trim()
    if (treeResult.status !== 0 || !treeOid) {
      const errorMsg =
        treeResult.stderr?.toString() || treeResult.error?.message || String(treeResult.error || 'unknown')
      throw new Error(`Failed to create empty tree: ${errorMsg}`)
    }

    // Provide a default identity for reservation commits when repo has no user.name/user.email (e.g. CI).
    const reservationCommitName = 'OpenCode Plugin'
    const reservationCommitEmail = 'opencode@daytona.io'
    const reservationCommitMessage = 'OpenCode reservation'
    const commitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: reservationCommitName,
      GIT_AUTHOR_EMAIL: reservationCommitEmail,
      GIT_COMMITTER_NAME: reservationCommitName,
      GIT_COMMITTER_EMAIL: reservationCommitEmail,
    }

    const commitRes = execGit(['commit-tree', treeOid, '-m', reservationCommitMessage], { cwd, env: commitEnv })
    if (!commitRes.ok) throw new Error(`Failed to create empty commit: ${commitRes.stderr}`)
    const commitOid = commitRes.stdout.trim()
    this.emptyCommitOidCache.set(cwd, commitOid)
    return commitOid
  }

  /**
   * Pushes local changes to the sandbox remote.
   * @param remoteName Numbered remote (e.g. sandbox-2) matching opencode/N.
   * @param remoteUrl Credential-free SSH URL of the sandbox repository.
   * @param access Provides the gateway user (with a short-lived token), endpoint and host-key verification for one attempt; called inside the repository queue, before each attempt. The user is supplied to the git invocation only, through a private ssh config file.
   * @param branch The branch to push to.
   * @param cwd Worktree path to run git in.
   * @returns true if push succeeded, false if no repo exists. Throws if the push fails.
   */
  async pushLocalToSandboxRemote(
    remoteName: string,
    remoteUrl: string,
    access: () => Promise<SandboxSshAccess>,
    branch: string,
    cwd: string,
  ): Promise<boolean> {
    if (!this.hasRepo(cwd)) {
      logger.warn('No local git repository found. Skipping push to sandbox.')
      return false
    }
    logger.info(`Pushing to ${remoteName} (${remoteUrl}) on branch ${branch}`)
    await HostGitManager.enqueue(cwd, async () => {
      const statusRes = execGit(['status', '--porcelain'], { cwd })
      if (!statusRes.ok) {
        throw new Error(statusRes.stderr)
      }
      if (statusRes.stdout.trim().length > 0) {
        logger.warn('Local repository has uncommitted changes; pushing HEAD only (no auto-commit).')
      }

      this.setRemote(remoteName, remoteUrl, cwd)
      let attempts = 0
      while (attempts < 3) {
        let failure: Error
        try {
          // Minting the token calls Daytona, so its failures are retried like the push's.
          const attemptAccess = await access()
          const pushRes = withTransferEnv(attemptAccess, (env) =>
            execGit(['push', RECEIVE_PACK, remoteName, `HEAD:${branch}`], { cwd, env }),
          )
          if (pushRes.ok) {
            logger.info(`✓ Pushed local changes to ${remoteName}`)
            return
          }
          failure = transferError(pushRes.stderr, attemptAccess)
        } catch (err) {
          failure = err instanceof Error ? err : new Error(String(err))
        }
        if (failure instanceof HostKeyError) throw failure
        attempts++
        if (attempts >= 3) {
          logger.error(`Error pushing to ${remoteName} after 3 attempts: ${failure.message}`)
          throw failure
        }
        logger.warn(`Push attempt ${attempts} failed, retrying...`)
      }
    })
    return true
  }

  private setRemote(remoteName: string, remoteUrl: string, cwd: string): void {
    this.scrubLegacyRemotes(cwd)
    // Remote may not exist yet — ignore this result. `remote add` below is the check that matters.
    execGit(['remote', 'remove', remoteName], { cwd })
    const addRes = execGit(['remote', 'add', remoteName, remoteUrl], { cwd })
    if (!addRes.ok) {
      throw new Error(`Failed to configure sandbox remote '${remoteName}': ${addRes.stderr}`)
    }
  }

  private static scrubbedRepos = new Set<string>()

  /**
   * Earlier plugin versions stored the access token as the username of every sandbox-N
   * remote URL. Rewrite any such remote in this repo to the credential-free form. A repo
   * is marked done only after a successful scan and every rewrite succeeded, so a
   * transient failure is retried on the next transfer instead of being suppressed.
   */
  private scrubLegacyRemotes(cwd: string): void {
    const key = HostGitManager.queueKeyFor(cwd)
    if (HostGitManager.scrubbedRepos.has(key)) return
    const res = execGit(['config', '--get-regexp', '^remote\\.sandbox-[0-9]+\\.url$'], { cwd })
    // `git config --get-regexp` exits 1 when nothing matches: a successful, empty scan.
    // Any other failure leaves the repo unmarked so the scan is retried next transfer.
    if (!res.ok && res.status !== 1) return
    let allRewritten = true
    for (const line of res.stdout.split('\n')) {
      const match = LEGACY_REMOTE_URL_PATTERN.exec(line.trim())
      if (!match) continue
      const [, name, scheme, rest] = match
      const setRes = execGit(['remote', 'set-url', name, `${scheme}${rest}`], { cwd })
      if (setRes.ok) {
        logger.info(`Rewrote remote '${name}' to a credential-free URL`)
      } else {
        allRewritten = false
        logger.warn(`Failed to rewrite remote '${name}': ${setRes.stderr}`)
      }
    }
    if (allRewritten) HostGitManager.scrubbedRepos.add(key)
  }

  async pull(
    remoteName: string,
    remoteUrl: string,
    access: () => Promise<SandboxSshAccess>,
    branch: string,
    cwd: string,
    localBranch?: string,
  ): Promise<void> {
    await HostGitManager.enqueue(cwd, async () => {
      this.setRemote(remoteName, remoteUrl, cwd)
      let attempts = 0
      let lastError: unknown = undefined
      // The first pull attempt sometimes fails. I'm not sure what the cause is.
      while (attempts < 3) {
        try {
          const attemptAccess = await access()
          if (localBranch) {
            // Fetch into FETCH_HEAD only (never into refs/heads) so we don't hit
            // "refusing to fetch into branch checked out" when this branch is checked out.
            const fetchRes = withTransferEnv(attemptAccess, (env) =>
              execGit(['fetch', UPLOAD_PACK, remoteName, branch], { cwd, env }),
            )
            if (!fetchRes.ok) throw transferError(fetchRes.stderr, attemptAccess)

            const updateRefRes = execGit(['update-ref', `refs/heads/${localBranch}`, 'FETCH_HEAD'], { cwd })
            if (!updateRefRes.ok) throw new Error(updateRefRes.stderr)

            // Only reset working directory if we're currently on this branch
            const currentBranchRes = execGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd })
            const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout.trim() : ''
            if (currentBranch === localBranch) {
              const resetRes = execGit(['reset', '--hard', `refs/heads/${localBranch}`], { cwd })
              if (!resetRes.ok) throw new Error(resetRes.stderr)
            }

            logger.info(`✓ Force pulled latest changes from sandbox into ${localBranch}`)
          } else {
            const pullRes = withTransferEnv(attemptAccess, (env) =>
              execGit(['pull', UPLOAD_PACK, remoteName, branch], { cwd, env }),
            )
            if (!pullRes.ok) throw transferError(pullRes.stderr, attemptAccess)
            logger.info('✓ Pulled latest changes from sandbox')
          }
          return
        } catch (e) {
          if (e instanceof HostKeyError) throw e
          lastError = e
          attempts++
          if (attempts >= 3) {
            logger.error(`Error pulling from sandbox after 3 attempts: ${e}`)
          } else {
            logger.warn(`Pull attempt ${attempts} failed, retrying...`)
          }
        }
      }

      // If we got here, all attempts failed.
      throw lastError ?? new Error('Pull failed after 3 attempts')
    })
  }
}
