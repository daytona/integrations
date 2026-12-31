/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenCode plugin that registers Daytona sandboxes as a workspace adapter.
 * Each session spawns a remote sandbox running `opencode serve`; tool calls
 * are proxied over the preview URL rather than invoked locally.
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Daytona, DaytonaConnectionError, DaytonaError, DaytonaTimeoutError } from '@daytona/sdk'
import {
  ConflictError,
  ImageNotFoundError,
  NameConflictError,
  NotFoundError,
  PREVIEW_WARNING_SKIP_HEADER,
  PREVIEW_WARNING_SKIP_HEADER_VALUE,
  QueueTimeoutError,
  SandboxTerminalStateError,
} from '@daytona/sdk/v2'
import type { ProcessHandle, Sandbox } from '@daytona/sdk/v2'
import type { PluginInput, WorkspaceAdapter, WorkspaceInfo } from '@opencode-ai/plugin'

import { buildSandboxInstructions } from './instructions'

type DaytonaClient = Daytona['v2']

// Lazy so DAYTONA_API_KEY is read at use-time, not module-load time.
let daytonaClient: DaytonaClient | undefined

// Accessor for the shared Daytona v2 client; instantiates it on first call.
function getDaytona(): DaytonaClient {
  if (daytonaClient == null) {
    daytonaClient = new Daytona({
      apiKey: process.env.DAYTONA_API_KEY,
    }).v2
  }
  return daytonaClient
}

// Cache preview links (by workspace id) so we don't re-check the sandbox on every target() call
// (opencode calls target() in bursts). verifiedAt bounds how long we trust the
// entry before re-confirming the sandbox is up; expiresAt is when the preview
// token stops working (v2 mints short-lived, port-scoped tokens).
type PreviewEntry = { url: string; token: string; directory: string; verifiedAt: number; expiresAt?: number }
const previewCache = new Map<string, PreviewEntry>()
const PREVIEW_TTL_MS = 15_000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

// Workspace id -> sandbox id, so lookups after create() go straight to the
// sandbox by id instead of through the eventually consistent name search.
// Keyed by workspace id: names can repeat across projects in one process.
const sandboxIds = new Map<string, string>()
// Sandbox id -> the sandbox user's $HOME, resolved once per sandbox.
const homeDirs = new Map<string, string>()

// Namespace sandboxes to distinguish them from non-opencode sandboxes
// in the same Daytona project.
function sandboxName(name: string): string {
  return `opencode-${name}`
}

// Sandbox names are not unique on v2, so each sandbox is also labelled with the
// id of the OpenCode workspace it belongs to.
const WORKSPACE_LABEL = 'opencode-workspace'

// Image new sandboxes are created from: a registered image name or `img_` id.
// Read at use-time (like the API key) so the env doesn't have to be set before
// module load. Unset means Daytona boots its default image (`daytona-base`),
// which already has everything the plugin needs (bash, curl, git, tar).
// DAYTONA_SNAPSHOT is the v0 name of the setting: Daytona brings v0 snapshots
// over to v2 as images, so its value is still honored when DAYTONA_IMAGE is unset.
function configuredImage(): string | undefined {
  return process.env.DAYTONA_IMAGE?.trim() || process.env.DAYTONA_SNAPSHOT?.trim() || undefined
}

// Workspace sandboxes are persistent so they survive idle periods: a deleted
// sandbox orphans its OpenCode workspace entry, which then floods the host with
// "failed to connect to global sync". An idle sandbox stops (keeping its disk)
// and target() starts it again on demand. v2 has no "never" lifetime, and an
// organization's plan caps it (one day on current plans; a longer one is refused
// at create), so the lifetime is one day and it also only stops the sandbox.
// The countdown restarts on every start: only a sandbox that runs for a whole
// day without stopping is stopped by it, and target() starts it again like
// after an idle stop. Sandboxes are deleted only when the workspace is removed.
const LIFETIME_SECONDS = 24 * 60 * 60
const IDLE_STOP_SECONDS = 15 * 60

const SERVER_PORT = 3096
const SERVER_PROCESS_NAME = 'opencode-serve'
const HEALTH_URL = `http://127.0.0.1:${SERVER_PORT}/global/health`
const SERVER_READY_TIMEOUT_MS = 90_000

// Pin the opencode version installed in the sandbox. Passing VERSION to the
// installer skips its "latest release" lookup against api.github.com, which is
// rate-limited (HTTP 429) and fails with "Failed to fetch version information"
// when many sandboxes install in a short window. Keep this in step with recent
// host builds and bump as needed.
const OPENCODE_VERSION = '1.18.15'

// Everything the plugin puts in the sandbox lives under the sandbox user's home
// (root on the default image: /root). v2 file APIs need absolute paths, so the
// home is resolved once per sandbox and every path is built from it.
type SandboxPaths = {
  repo: string
  root: string
  tarball: string
  installDir: string
  localBin: string
  installBin: string
}

function sandboxPaths(home: string): SandboxPaths {
  return {
    repo: `${home}/workspace/repo`,
    root: `${home}/workspace`,
    tarball: `${home}/repo.tgz`,
    installDir: `${home}/.opencode/bin`,
    // A custom image may ship a pre-baked binary here; it wins over the installer.
    localBin: `${home}/opencode`,
    installBin: `${home}/.opencode/bin/opencode`,
  }
}

// POSIX-safe single-quote escape: close quote, emit literal ', reopen quote.
function sh(value: string): string {
  return `'${value.replace(/'/g, "'\"'\"'")}'`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Reject if `promise` doesn't settle within `ms`, so a single stuck sandbox
// call can't wedge the readiness loop — and thus the whole workspace
// creation — forever.
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

// Debug log to a fixed file (stdout is kept clean for the UI). Synchronous append
// so entries flush even if the very next step hangs. Tail with:
//   tail -f /tmp/daytona-plugin.log
const LOG_FILE = '/tmp/daytona-plugin.log'
function debug(msg: string): void {
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [daytona] ${msg}\n`)
  } catch {
    // never let logging break the plugin
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// Build the workspace target opencode connects to (tool calls + the global-sync
// /global/event stream both go here). The server port stays private: every
// request carries the preview token.
function toTarget(entry: PreviewEntry) {
  return {
    type: 'remote' as const,
    url: entry.url,
    headers: {
      'X-Daytona-Preview-Token': entry.token,
      [PREVIEW_WARNING_SKIP_HEADER]: PREVIEW_WARNING_SKIP_HEADER_VALUE,
      'x-opencode-directory': entry.directory,
    },
  }
}

function isFresh(entry: PreviewEntry, now: number): boolean {
  if (now - entry.verifiedAt >= PREVIEW_TTL_MS) return false
  return entry.expiresAt === undefined || entry.expiresAt - now > TOKEN_REFRESH_MARGIN_MS
}

async function resolveHome(sandbox: Sandbox): Promise<string> {
  const cached = homeDirs.get(sandbox.id)
  if (cached) return cached
  const result = await sandbox.exec('printf %s "$HOME"', { executionTimeoutSeconds: 30 })
  const home = result.stdout.trim()
  if (result.exitCode !== 0 || !home.startsWith('/')) {
    throw new Error(`Could not resolve $HOME in sandbox ${sandbox.id}: ${result.stderr || result.stdout}`)
  }
  homeDirs.set(sandbox.id, home)
  return home
}

// Command that (re)starts `opencode serve` in the sandbox. Prefers a pre-baked
// binary if the image ships one; otherwise the version installed at create.
function serverCommand(paths: SandboxPaths): string {
  return `exe=${sh(paths.localBin)}; if [ ! -x "$exe" ]; then exe=${sh(paths.installBin)}; fi; exec "$exe" serve --hostname 0.0.0.0 --port ${SERVER_PORT}`
}

// True if the in-sandbox opencode server answers /global/health. Bounded by
// withTimeout so a slow command can't hang the caller.
async function isServerHealthy(sandbox: Sandbox): Promise<boolean> {
  try {
    const r = await withTimeout(
      sandbox.exec(`curl -fsS --max-time 4 ${sh(HEALTH_URL)}`, { executionTimeoutSeconds: 5 }),
      10_000,
    )
    return r.exitCode === 0
  } catch {
    return false
  }
}

// Start `opencode serve` as a named background process, or attach to the one
// already running. A process name is unique while the process runs, so a
// concurrent start (target() bursts) gets NameConflictError and joins it.
async function serverProcess(sandbox: Sandbox, paths: SandboxPaths): Promise<ProcessHandle> {
  try {
    const info = await sandbox.process.get(SERVER_PROCESS_NAME)
    if (info.state !== 'terminal') {
      debug(`ensureServer: attaching to running ${SERVER_PROCESS_NAME} (${info.id}) on ${sandbox.id}`)
      return sandbox.process.connect(info.id)
    }
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err
  }
  debug(`ensureServer: starting ${SERVER_PROCESS_NAME} on ${sandbox.id}`)
  try {
    return await sandbox.process.start(serverCommand(paths), { name: SERVER_PROCESS_NAME, cwd: paths.repo })
  } catch (err) {
    if (!(err instanceof NameConflictError)) throw err
    const info = await sandbox.process.get(SERVER_PROCESS_NAME)
    return sandbox.process.connect(info.id)
  }
}

// Ensure `opencode serve` is up, launching it and waiting if not. Used by
// create() and by target() after starting a stopped sandbox — the server
// process does not survive a sandbox stop/start. Readiness comes from the
// server's own log ("opencode server listening on ...") confirmed by a health
// check; a server that exits fails fast with its log.
async function ensureServerRunning(sandbox: Sandbox, paths: SandboxPaths): Promise<void> {
  if (await isServerHealthy(sandbox)) return
  const handle = await serverProcess(sandbox, paths)

  let cursor: string | undefined
  let output = ''
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    const page = await withTimeout(handle.logs(cursor ? { cursor } : {}), 10_000).catch(() => undefined)
    if (page) {
      cursor = page.nextCursor
      for (const frame of page.items) output += frame.data
    }
    const listening = /server listening on/.test(output)
    if ((listening || attempt % 5 === 4) && (await isServerHealthy(sandbox))) {
      debug('ensureServer: healthy')
      return
    }
    if (page?.eof) {
      throw new Error(`opencode serve exited in the Daytona sandbox:\n${output.slice(-4000)}`)
    }
    await sleep(1000)
  }
  throw new Error(output.trim() ? output.slice(-4000) : 'Daytona workspace server did not become ready in time')
}

// Find the workspace's sandbox: by the id recorded at create (fresh read), or
// else by name (sandbox search; eventually consistent, but by the time a
// workspace is reattached after a host restart the index has caught up).
async function findSandbox(config: WorkspaceInfo): Promise<Sandbox | undefined> {
  const d = getDaytona()
  const knownId = sandboxIds.get(config.id)
  if (knownId) {
    try {
      const sandbox = await d.get(knownId)
      if (
        sandbox.state !== 'destroyed' &&
        sandbox.state !== 'destroying' &&
        sandbox.labels?.[WORKSPACE_LABEL] === config.id
      )
        return sandbox
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err
    }
    sandboxIds.delete(config.id)
  }

  // Only a sandbox labelled with this workspace's id is ours: another workspace
  // (e.g. in another project) can have a sandbox with the same name.
  const matches = await d.findByName(sandboxName(config.name))
  const match = matches.find((s) => s.labels?.[WORKSPACE_LABEL] === config.id)
  if (!match) {
    if (matches.length > 0) {
      debug(`findSandbox: ${matches.length} sandboxes named ${sandboxName(config.name)}, none labelled ${config.id}`)
    }
    return undefined
  }
  sandboxIds.set(config.id, match.id)
  // Re-read by id: search results can lag behind the sandbox's real state.
  return await d.get(match.id)
}

// How long target() waits for its sandbox to come up.
const START_TIMEOUT_SECONDS = 180
const PENDING_START_POLL_MS = 2_000
// The longest pause a throttled read's Retry-After is honored for.
const MAX_RETRY_AFTER_MS = 10_000

function isStarted(sandbox: Sandbox): boolean {
  return sandbox.state === 'started'
}

function isResting(sandbox: Sandbox): boolean {
  return sandbox.state === 'stopped' || sandbox.state === 'paused'
}

// Whether a start or resume is under way. One Daytona accepted without having
// capacity waits on the server: startPending says so, whatever the state reads.
function isComingUp(sandbox: Sandbox): boolean {
  return sandbox.startPending || ['queued', 'creating', 'starting'].includes(sandbox.state)
}

function isSettling(sandbox: Sandbox): boolean {
  return isComingUp(sandbox) || sandbox.state === 'stopping' || sandbox.state === 'pausing'
}

// A failed read worth repeating, by the rule the SDK's own waits follow: no
// answer, a 429 other than an exhausted quota, or a 5xx other than 501.
function isPassing(err: unknown): boolean {
  if (err instanceof DaytonaConnectionError || err instanceof DaytonaTimeoutError) return true
  const status = err instanceof DaytonaError ? (err.statusCode ?? 0) : 0
  if (status === 429) return (err as DaytonaError).code !== 'LIMIT_EXCEEDED'
  return status >= 500 && status !== 501
}

// Reads the sandbox again, at least once, repeating a passing failure until the
// deadline (past it, the handle keeps what it had). A throttled read waits as long as Daytona
// asks, up to a cap.
async function reread(sandbox: Sandbox, deadline: number): Promise<void> {
  for (;;) {
    let pause = PENDING_START_POLL_MS
    try {
      return await sandbox.refreshData()
    } catch (err) {
      if (!isPassing(err)) throw err
      const hint = err as { retryAfterMs?: number; retryAfterSeconds?: number }
      pause = Math.max(pause, hint.retryAfterMs ?? (hint.retryAfterSeconds ?? 0) * 1000)
    }
    const left = deadline - Date.now()
    if (left <= 0) return
    await sleep(Math.min(pause, MAX_RETRY_AFTER_MS, left))
  }
}

function queueTimeout(sandbox: Sandbox): QueueTimeoutError {
  return new QueueTimeoutError(sandbox.id, sandbox.state, {
    operation: sandbox.state === 'paused' ? 'resume' : 'start',
  })
}

// Waits out a transition. A start that is under way is followed instead of
// requesting another, which Daytona refuses.
async function settle(sandbox: Sandbox, deadline: number): Promise<void> {
  // lastError can also be an earlier start's: it only counts once a start was seen
  // under way here (Daytona clears it when it accepts one).
  let followed = false
  while (isSettling(sandbox)) {
    followed ||= isComingUp(sandbox)
    const left = deadline - Date.now()
    if (left <= 0) {
      throw new Error(
        sandbox.startPending
          ? `Daytona sandbox ${sandbox.id} is still waiting to start. It starts when capacity frees up; try again shortly.`
          : `Daytona sandbox ${sandbox.id} is still ${sandbox.state}; try again shortly.`,
      )
    }
    if (isResting(sandbox)) {
      await sleep(Math.min(PENDING_START_POLL_MS, left))
      await reread(sandbox, deadline)
    } else {
      await sandbox.wait({ until: ['started', 'stopped', 'paused'], timeoutSeconds: left / 1000 })
    }
  }
  if (followed && isResting(sandbox) && sandbox.lastError === 'QUEUE_TIMEOUT') throw queueTimeout(sandbox)
}

// Bring a stopped (or paused) workspace sandbox back.
async function ensureSandboxRunning(sandbox: Sandbox): Promise<void> {
  if (isStarted(sandbox)) return
  const deadline = Date.now() + START_TIMEOUT_SECONDS * 1000
  if (isSettling(sandbox)) {
    debug(`target: waiting for ${sandbox.id} (state=${sandbox.state} startPending=${sandbox.startPending})`)
    await settle(sandbox, deadline)
    if (!isResting(sandbox)) return
  }
  debug(`target: resuming ${sandbox.id} (state=${sandbox.state})`)
  const earlierError = sandbox.lastError
  try {
    // What settling left of the budget; at least a second, because 0 means no deadline to the SDK.
    const timeoutSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000))
    if (sandbox.state === 'paused') {
      await sandbox.resume({ timeoutSeconds })
    } else {
      await sandbox.start({ timeoutSeconds })
    }
  } catch (err) {
    // opencode calls target() in bursts: a 409 can mean another call's start got
    // there first. Join that one.
    if (!(err instanceof ConflictError) || err instanceof SandboxTerminalStateError) throw err
    if (Date.now() >= deadline) throw err
    await reread(sandbox, deadline)
    if (!isStarted(sandbox) && !isComingUp(sandbox)) {
      // That start may already have run out of time in the queue.
      if (sandbox.lastError === 'QUEUE_TIMEOUT' && earlierError !== 'QUEUE_TIMEOUT') throw queueTimeout(sandbox)
      throw err
    }
    await settle(sandbox, deadline)
    if (isResting(sandbox)) throw err
  }
}

// Runs a host-side command (not in the sandbox); rejects with aggregated stderr on non-zero exit.
async function spawnAsync(cmd: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = nodeSpawn(cmd[0], cmd.slice(1), {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stderr = ''
    proc.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString()
    })

    proc.on('close', (code: number | null) => {
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(stderr || `Command failed with exit code ${code}: ${cmd.join(' ')}`))
      }
    })

    proc.on('error', reject)
  })
}

// Drop undefined values so Daytona (whose env wants Record<string, string>) accepts the map.
function toEnvVars(env: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

export const DaytonaWorkspacePlugin = async (input: PluginInput) => {
  const { experimental_workspace, worktree, project } = input

  if (!process.env.DAYTONA_API_KEY) {
    console.warn('[daytona] DAYTONA_API_KEY is not set - Daytona workspaces will not work')
  }

  const adapter: WorkspaceAdapter = {
    name: 'Daytona',
    description: 'Create a remote Daytona sandbox workspace',

    // No-op: opencode's default config is fine as-is.
    configure(config) {
      return config
    },

    // Provision a fresh sandbox: upload the repo, install opencode, start `opencode serve`.
    async create(config, env) {
      debug(`create: start name=${config.name} branch=${config.branch ?? '(default)'} worktree=${worktree}`)
      if (!process.env.DAYTONA_API_KEY) {
        throw new Error('DAYTONA_API_KEY environment variable is not set')
      }

      // Assigned a unique mkdtemp dir once the sandbox exists (below), so
      // concurrent creates never share a scratch dir and race on clone/tar.
      let temp = ''
      const d = getDaytona()
      const image = configuredImage()
      debug(
        `create: calling v2.create() sandbox=${sandboxName(config.name)} image=${image ?? '(default)'} envKeys=${Object.keys(toEnvVars(env)).join(',')}`,
      )
      let sandbox: Sandbox
      try {
        sandbox = await d.create(image, {
          name: sandboxName(config.name),
          labels: { [WORKSPACE_LABEL]: config.id },
          env: toEnvVars(env),
          persistent: true,
          lifecyclePolicy: {
            timeoutSeconds: LIFETIME_SECONDS,
            onTimeout: 'stop',
            idleExpirySeconds: IDLE_STOP_SECONDS,
            onIdleTimeout: 'stop',
            // target() starts a stopped sandbox and relaunches the server itself;
            // a request-triggered wake would boot it without the server.
            wakeOnRequest: false,
          },
          waitSeconds: 180,
        })
      } catch (err) {
        debug(`create: ERROR ${errorMessage(err)}`)
        // A sandbox that failed while starting still exists until deleted.
        if (err instanceof SandboxTerminalStateError) {
          await d.delete(err.sandboxId).catch(() => undefined)
        }
        if (err instanceof ImageNotFoundError && image) {
          throw new Error(`Daytona image "${image}" was not found: ${err.message}`)
        }
        throw err
      }
      sandboxIds.set(config.id, sandbox.id)
      debug(`create: v2.create() returned sandbox id=${sandbox.id} state=${sandbox.state} workspace=${config.id}`)

      try {
        // Run a sandbox command, throwing its output on non-zero exit. Output is
        // surfaced only on failure: streaming every command's stdout (the opencode
        // installer's progress bar and banner, tar, etc.) floods the host terminal
        // with noise during workspace creation.
        const run = async (command: string): Promise<void> => {
          const label = command.length > 70 ? command.slice(0, 70) + '…' : command
          debug(`run: ⟶ ${label}`)
          const result = await sandbox.exec(command, { executionTimeoutSeconds: 600 })
          debug(`run: ⟵ exit=${result.exitCode} (${label})`)
          if (result.exitCode !== 0) {
            throw new Error(result.stderr || result.stdout || `Sandbox command failed: ${command}`)
          }
        }

        if (sandbox.state !== 'started') await sandbox.wait({ until: 'started', timeoutSeconds: 180 })
        const paths = sandboxPaths(await resolveHome(sandbox))
        debug(`create: sandbox home resolved; repo=${paths.repo}`)

        temp = await mkdtemp(join(tmpdir(), 'opencode-daytona-'))
        const dir = join(temp, 'repo')
        const tar = join(temp, 'repo.tgz')
        const source = `file://${worktree}`

        const cloneArgs = ['git', 'clone', '--depth', '1', '--no-local']
        if (config.branch) {
          cloneArgs.push('--branch', config.branch)
        }
        cloneArgs.push(source, dir)

        debug(`create: git clone ${source} -> ${dir}`)
        await spawnAsync(cloneArgs, { cwd: tmpdir() })
        debug('create: git clone done; building tarball')
        // Strip the host's .opencode/: it's host-side opencode config (agents,
        // plugins, instructions). The sandbox runs its own opencode and copying
        // the host's would clobber the plugin's own .opencode/ writes — and
        // breaks outright if .opencode is a symlink (the local-dev recipe).
        //
        // --no-xattrs and COPYFILE_DISABLE=1 keep macOS bsdtar from embedding
        // Apple extended attributes (e.g. com.apple.provenance) as LIBARCHIVE.xattr.*
        // pax headers and AppleDouble ._* entries. Without them the sandbox's GNU
        // tar floods stdout with "Ignoring unknown extended header keyword" warnings
        // and litters the repo with ._* files. Both are no-ops on Linux hosts.
        await spawnAsync(['tar', '--no-xattrs', '--exclude=repo/.opencode', '-czf', tar, '-C', temp, 'repo'], {
          env: { ...process.env, COPYFILE_DISABLE: '1' },
        })
        debug('create: tarball built; uploading repo.tgz')

        await sandbox.fs.uploadFile(tar, paths.tarball)
        debug('create: repo.tgz uploaded; extracting in sandbox')
        // --no-same-owner: extracting as root would otherwise keep the host's uid/gid,
        // and git then refuses the repo ("dubious ownership"), so the remote opencode
        // treats it as a non-git project.
        await run(
          `rm -rf ${sh(paths.repo)} && mkdir -p ${sh(paths.root)} && tar --no-same-owner -xzf ${sh(paths.tarball)} -C ${sh(paths.root)} && rm ${sh(paths.tarball)} && mkdir -p ${sh(`${paths.repo}/.opencode/instructions`)}`,
        )

        // A custom image may already ship an opencode binary at localBin, which
        // serverCommand() prefers anyway; skip the installer download in that case.
        debug(`create: installing opencode ${OPENCODE_VERSION} in sandbox (unless pre-baked)`)
        await run(
          `if [ -x ${sh(paths.localBin)} ]; then echo 'using pre-baked opencode'; else mkdir -p ${sh(paths.installDir)} && curl -fsSL https://opencode.ai/install | VERSION=${OPENCODE_VERSION} OPENCODE_INSTALL_DIR=${sh(paths.installDir)} bash; fi`,
        )
        debug('create: opencode install done; uploading project id')

        await sandbox.fs.writeText(`${paths.repo}/.git/opencode`, `${project.id}\n`)

        // Derive the preview URL template from the server port's link instead of
        // hardcoding the proxy domain. This also registers the server port as a
        // private preview endpoint.
        debug(`create: fetching preview link (port ${SERVER_PORT})`)
        const serverPreview = await sandbox.ports.previewLink(SERVER_PORT)
        const previewUrlTemplate = serverPreview.url.replace(/^(https?:\/\/)\d+-/, '$1<port>-')
        debug(`create: preview template=${previewUrlTemplate}`)

        const instructions = buildSandboxInstructions({ repoPath: paths.repo, previewUrlTemplate })
        await sandbox.fs.writeText(`${paths.repo}/.opencode/instructions/daytona.md`, instructions)
        debug('create: instructions uploaded')

        const opencodeConfig = JSON.stringify(
          {
            $schema: 'https://opencode.ai/config.json',
            instructions: ['.opencode/instructions/daytona.md'],
          },
          null,
          2,
        )
        await sandbox.fs.writeText(`${paths.repo}/opencode.json`, opencodeConfig)
        debug('create: opencode.json uploaded; starting server')

        debug('create: starting opencode server')
        await ensureServerRunning(sandbox, paths)
        debug('create: server healthy; done ✅')
        return
      } catch (err) {
        debug(`create: ERROR ${errorMessage(err)}`)
        // Don't leak the sandbox if anything after create() throws.
        await d.delete(sandbox.id).catch(() => undefined)
        sandboxIds.delete(config.id)
        homeDirs.delete(sandbox.id)
        throw err
      } finally {
        if (temp) await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      }
    },

    // Tear down the sandbox and drop its cached state.
    async remove(config) {
      debug(`remove: start name=${config.name}`)
      // Only a confirmed "not found" means there is nothing to delete; any other
      // lookup error is raised, so a persistent sandbox isn't silently left behind.
      const sandbox = await findSandbox(config).catch((err) => {
        debug(`remove: lookup failed for ${sandboxName(config.name)}: ${errorMessage(err)}`)
        if (err instanceof NotFoundError) return undefined
        throw err
      })
      previewCache.delete(config.id)
      sandboxIds.delete(config.id)
      if (!sandbox) {
        debug(`remove: no sandbox found for ${sandboxName(config.name)}; nothing to do`)
        return
      }
      await getDaytona().delete(sandbox.id, { timeoutSeconds: 180 })
      homeDirs.delete(sandbox.id)
      debug(`remove: deleted sandbox id=${sandbox.id}`)
    },

    // Remote endpoint opencode proxies tool calls to — and where the workspace
    // global-sync connects (it dials <url>/global/event). A stopped sandbox here
    // surfaces on the host as "failed to connect to global sync". So start the
    // sandbox on access: an idle (auto-stopped) workspace isn't dead, just
    // stopped, and we bring it back rather than letting opencode treat it as gone.
    async target(config) {
      // Fast path: recently-verified link (target() is called in bursts).
      const cached = previewCache.get(config.id)
      if (cached && isFresh(cached, Date.now())) {
        return toTarget(cached)
      }

      const sandbox = await findSandbox(config)
      if (!sandbox) {
        throw new Error(`Daytona sandbox ${sandboxName(config.name)} was not found`)
      }
      debug(`target: name=${config.name} id=${sandbox.id} state=${sandbox.state}`)
      await ensureSandboxRunning(sandbox)
      const paths = sandboxPaths(await resolveHome(sandbox))
      // The serve process doesn't survive a stop/start, so (re)launch if needed.
      await ensureServerRunning(sandbox, paths)

      const link = await sandbox.ports.previewLink(SERVER_PORT)
      const expiresAt = link.expiresAt ? Date.parse(link.expiresAt) : Number.NaN
      const entry: PreviewEntry = {
        url: link.url,
        token: link.token,
        directory: paths.repo,
        verifiedAt: Date.now(),
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
      }
      previewCache.set(config.id, entry)
      debug(`target: returning url=${entry.url}`)
      return toTarget(entry)
    },
  }

  experimental_workspace.register('daytona', adapter)
  debug(`plugin loaded; registered 'daytona' adapter (log file: ${LOG_FILE})`)

  return {}
}

export default DaytonaWorkspacePlugin
