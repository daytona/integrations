/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Offline tests of the workspace adapter against a fake Daytona v2 client: no
 * API key, no sandbox. The fake follows the real `@daytona/sdk/v2` signatures
 * and throws the SDK's own error classes, and is swapped in by overriding the
 * root client's `v2` getter (restored after the suite), so the live suites in
 * the same bun process keep the real client.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Daytona } from '@daytona/sdk'
import { ConflictError, ImageNotFoundError, NameConflictError, NotFoundError, ProcessNotFoundError, SandboxTerminalStateError } from '@daytona/sdk/v2'
import type {
  CreateSandboxOptions,
  FindByNameOptions,
  LifecycleWaitOptions,
  LogPage,
  LogsOptions,
  PreviewLink,
  ProcessCommand,
  ProcessInfo,
  ProcessResult,
  ProcessStartOptions,
  RunOptions,
  SandboxState,
  WaitOptions,
} from '@daytona/sdk/v2'
import type { WorkspaceAdapter, WorkspaceInfo } from '@opencode-ai/plugin'

const HOME = '/root'
const REPO = `${HOME}/workspace/repo`

type Call = { method: string; args: unknown[] }

// One fake sandbox: state, files written, commands run, and the opencode
// server process (started by process.start, healthy once its log says so).
class FakeSandbox {
  state: SandboxState
  startPending = false
  lastError: string | undefined
  startError: Error | undefined
  // What each successive refreshData() or wait() reports.
  reports: Partial<Pick<FakeSandbox, 'state' | 'startPending' | 'lastError'>>[] = []
  serverRunning = false
  serverProcessId: string | undefined
  readonly files = new Map<string, string>()

  constructor(
    readonly client: FakeDaytona,
    readonly id: string,
    readonly name: string,
    readonly labels: Readonly<Record<string, string>>,
    state: SandboxState = 'started',
  ) {
    this.state = state
  }

  private record(method: string, ...args: unknown[]) {
    this.client.calls.push({ method: `sandbox.${method}`, args: [this.id, ...args] })
  }

  private assertRunning() {
    if (this.state !== 'started') throw new Error(`sandbox ${this.id} is ${this.state}`)
  }

  async exec(command: ProcessCommand, options?: RunOptions): Promise<ProcessResult> {
    this.record('exec', command, options)
    this.assertRunning()
    const cmd = typeof command === 'string' ? command : (command.cmd ?? command.argv.join(' '))
    const result = (exitCode: number, stdout = '', stderr = ''): ProcessResult => ({
      processId: `p_exec_${this.client.calls.length}`,
      reason: 'exited',
      exitCode,
      output: stdout + stderr,
      stdout,
      stderr,
      logs: [],
    })
    if (cmd === 'printf %s "$HOME"') return result(0, HOME)
    if (cmd.includes('/global/health')) return this.serverRunning ? result(0, '{"healthy":true}') : result(7, '', 'refused')
    return result(0)
  }

  readonly fs = {
    uploadFile: async (localPath: string, remotePath: string): Promise<void> => {
      this.record('fs.uploadFile', localPath, remotePath)
      this.files.set(remotePath, `<upload ${localPath}>`)
    },
    writeText: async (path: string, text: string): Promise<void> => {
      this.record('fs.writeText', path, text)
      this.files.set(path, text)
    },
  }

  readonly ports = {
    previewLink: async (port: number): Promise<PreviewLink> => {
      this.record('ports.previewLink', port)
      return {
        url: `https://${port}-${this.id}.proxy.example`,
        token: `token-${this.id}-${port}`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      }
    },
  }

  readonly process = {
    get: async (id: string): Promise<ProcessInfo> => {
      this.record('process.get', id)
      if (id !== 'opencode-serve' || !this.serverProcessId) throw new ProcessNotFoundError(`process ${id} not found`)
      return { id: this.serverProcessId, state: 'running', name: id } as ProcessInfo
    },
    start: async (command: ProcessCommand, options?: ProcessStartOptions) => {
      this.record('process.start', command, options)
      this.assertRunning()
      if (options?.name === 'opencode-serve' && this.serverProcessId) {
        throw new NameConflictError('a running process already has this name')
      }
      this.serverProcessId = `p_${this.id}_${this.client.calls.length}`
      return this.handle(this.serverProcessId)
    },
    connect: (id: string) => {
      this.record('process.connect', id)
      return this.handle(id)
    },
  }

  private handle(id: string) {
    return {
      id,
      logs: async (_options?: LogsOptions): Promise<LogPage> => {
        if (this.client.serverFails) {
          this.serverProcessId = undefined
          return { items: [frame('Error: boom\n')], nextCursor: '1', truncatedHead: false, eof: true }
        }
        this.serverRunning = true
        return {
          items: [frame('opencode server listening on http://0.0.0.0:3096\n')],
          nextCursor: '1',
          truncatedHead: false,
          eof: false,
        }
      },
    }
  }

  async wait(options?: WaitOptions): Promise<this> {
    this.record('wait', options)
    Object.assign(this, this.reports.shift())
    // Like the SDK: a terminal state that is not the wait's target is an error.
    if (['error', 'destroying', 'destroyed'].includes(this.state)) {
      throw new SandboxTerminalStateError(this.id, this.state, { operation: 'wait' })
    }
    return this
  }

  async refreshData(): Promise<void> {
    this.record('refreshData')
    Object.assign(this, this.reports.shift())
  }

  async start(options?: LifecycleWaitOptions): Promise<void> {
    this.record('start', options)
    if (this.startError) throw this.startError
    this.state = 'started'
  }

  async resume(options?: LifecycleWaitOptions): Promise<void> {
    this.record('resume', options)
    this.state = 'started'
  }

  // A stop ends every process in the sandbox; the disk stays.
  stopNow() {
    this.state = 'stopped'
    this.serverRunning = false
    this.serverProcessId = undefined
  }
}

function frame(data: string) {
  return { cursor: '1', channel: 'stdout', data, timestampMs: Date.now() }
}

// The subset of the v2 client (`daytona.v2`) the plugin uses.
class FakeDaytona {
  calls: Call[] = []
  readonly sandboxes = new Map<string, FakeSandbox>()
  missingImages = new Set<string>()
  serverFails = false
  findByNameError: Error | undefined
  private nextId = 1

  reset() {
    this.calls = []
    this.sandboxes.clear()
    this.missingImages.clear()
    this.serverFails = false
    this.findByNameError = undefined
  }

  seed(name: string, labels: Record<string, string>, state: SandboxState): FakeSandbox {
    const sandbox = new FakeSandbox(this, `sbx_seed${this.nextId++}`, name, { name, ...labels }, state)
    this.sandboxes.set(sandbox.id, sandbox)
    return sandbox
  }

  async create(image: string | undefined, options?: CreateSandboxOptions): Promise<FakeSandbox> {
    this.calls.push({ method: 'create', args: [image, options] })
    if (image && this.missingImages.has(image)) throw new ImageNotFoundError(`image ${image} not found`)
    const name = options?.name ?? 'unnamed'
    const sandbox = new FakeSandbox(this, `sbx_${this.nextId++}`, name, { name, ...options?.labels })
    this.sandboxes.set(sandbox.id, sandbox)
    return sandbox
  }

  async get(id: string): Promise<FakeSandbox> {
    this.calls.push({ method: 'get', args: [id] })
    const sandbox = this.sandboxes.get(id)
    if (!sandbox) throw new NotFoundError(`sandbox ${id} not found`)
    return sandbox
  }

  async findByName(name: string, options?: FindByNameOptions): Promise<readonly FakeSandbox[]> {
    this.calls.push({ method: 'findByName', args: [name, options] })
    if (this.findByNameError) throw this.findByNameError
    return [...this.sandboxes.values()].filter((s) => s.name === name)
  }

  async delete(sandbox: FakeSandbox | string, options?: LifecycleWaitOptions): Promise<void> {
    const id = typeof sandbox === 'string' ? sandbox : sandbox.id
    this.calls.push({ method: 'delete', args: [id, options] })
    this.sandboxes.delete(id)
  }

  methods(): string[] {
    return this.calls.map((c) => c.method)
  }

  callsTo(method: string): Call[] {
    return this.calls.filter((c) => c.method === method)
  }
}

function workspace(name: string, extra: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    id: `wrk_${name}`,
    type: 'daytona',
    name,
    branch: 'main',
    directory: null,
    extra: null,
    projectID: 'prj_test',
    ...extra,
  }
}

describe('workspace adapter (fake Daytona v2 client)', () => {
  const fake = new FakeDaytona()
  const v2Descriptor = Object.getOwnPropertyDescriptor(Daytona.prototype, 'v2')
  let adapter: WorkspaceAdapter
  let worktree: string
  const savedEnv = {
    key: process.env.DAYTONA_API_KEY,
    image: process.env.DAYTONA_IMAGE,
    snapshot: process.env.DAYTONA_SNAPSHOT,
  }

  beforeAll(async () => {
    Object.defineProperty(Daytona.prototype, 'v2', { configurable: true, get: () => fake })
    process.env.DAYTONA_API_KEY = 'test-key'
    delete process.env.DAYTONA_IMAGE
    delete process.env.DAYTONA_SNAPSHOT

    worktree = await mkdtemp(join(tmpdir(), 'daytona-adapter-test-'))
    await writeFile(join(worktree, 'README.md'), '# adapter test\n')
    const git = (...args: string[]) =>
      spawnSync('git', ['-c', 'user.email=t@test.dev', '-c', 'user.name=t', ...args], { cwd: worktree })
    git('init', '-q')
    git('add', '-A')
    git('commit', '-qm', 'init')
    git('branch', '-M', 'main')

    const { DaytonaWorkspacePlugin } = await import('../.opencode/plugin/daytona/index.ts')
    await DaytonaWorkspacePlugin({
      worktree,
      project: { id: 'prj_test' },
      experimental_workspace: {
        register: (_type: string, registered: WorkspaceAdapter) => {
          adapter = registered
        },
      },
    } as unknown as Parameters<typeof DaytonaWorkspacePlugin>[0])
  })

  afterAll(async () => {
    if (v2Descriptor) Object.defineProperty(Daytona.prototype, 'v2', v2Descriptor)
    for (const [key, value] of [
      ['DAYTONA_API_KEY', savedEnv.key],
      ['DAYTONA_IMAGE', savedEnv.image],
      ['DAYTONA_SNAPSHOT', savedEnv.snapshot],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
  })

  beforeEach(() => {
    fake.reset()
    delete process.env.DAYTONA_IMAGE
  })

  test('create makes a persistent sandbox with an explicit lifecycle and serves from $HOME', async () => {
    await adapter.create(workspace('alpha'), { OPENAI_API_KEY: 'sk-test', UNSET: undefined })

    const [image, options] = fake.callsTo('create')[0].args as [string | undefined, CreateSandboxOptions]
    expect(image).toBeUndefined()
    expect(options).toMatchObject({
      name: 'opencode-alpha',
      labels: { 'opencode-workspace': 'wrk_alpha' },
      env: { OPENAI_API_KEY: 'sk-test' },
      persistent: true,
      lifecyclePolicy: {
        timeoutSeconds: 86_400,
        onTimeout: 'stop',
        idleExpirySeconds: 900,
        onIdleTimeout: 'stop',
        wakeOnRequest: false,
      },
    })
    expect(options.env).not.toHaveProperty('UNSET')

    const sandbox = [...fake.sandboxes.values()][0]
    expect(fake.callsTo('sandbox.fs.uploadFile')[0].args[2]).toBe(`${HOME}/repo.tgz`)
    const commands = fake.callsTo('sandbox.exec').map((c) => String(c.args[1]))
    // Files must belong to the sandbox user, or git rejects the repo as dubious ownership.
    expect(commands.find((c) => c.includes(`${HOME}/repo.tgz`))).toContain('tar --no-same-owner -xzf')
    expect(sandbox.files.get(`${REPO}/.git/opencode`)).toBe('prj_test\n')
    expect(sandbox.files.get(`${REPO}/opencode.json`)).toContain('.opencode/instructions/daytona.md')
    expect(sandbox.files.get(`${REPO}/.opencode/instructions/daytona.md`)).toContain(
      `https://<port>-${sandbox.id}.proxy.example`,
    )

    const [command, startOptions] = fake.callsTo('sandbox.process.start')[0].args.slice(1) as [
      string,
      ProcessStartOptions,
    ]
    expect(startOptions).toMatchObject({ name: 'opencode-serve', cwd: REPO })
    expect(command).toContain(`'${HOME}/opencode'`)
    expect(command).toContain(`'${HOME}/.opencode/bin/opencode'`)
    expect(command).toContain('serve --hostname 0.0.0.0 --port 3096')
    expect(sandbox.serverRunning).toBe(true)

    expect(JSON.stringify(fake.calls)).not.toContain('/home/daytona')
    expect(fake.methods()).not.toContain('delete')
  })

  test('target after create reattaches by id and sends the preview token header', async () => {
    await adapter.create(workspace('beta'), {})
    const sandbox = [...fake.sandboxes.values()][0]
    fake.calls = []

    const target = await adapter.target(workspace('beta'))
    expect(target).toEqual({
      type: 'remote',
      url: `https://3096-${sandbox.id}.proxy.example`,
      headers: {
        'X-Daytona-Preview-Token': `token-${sandbox.id}-3096`,
        'X-Daytona-Skip-Preview-Warning': 'true',
        'x-opencode-directory': REPO,
      },
    })
    expect(fake.callsTo('get')[0].args).toEqual([sandbox.id])
    expect(fake.methods()).not.toContain('findByName')
    // The server is already healthy: no second start.
    expect(fake.methods()).not.toContain('sandbox.process.start')

    // A burst of target() calls is served from the cache.
    fake.calls = []
    await adapter.target(workspace('beta'))
    expect(fake.calls).toEqual([])

    // Once the cache entry is stale, target() checks the sandbox again and brings
    // back one that stopped (e.g. idle) in the meantime.
    sandbox.stopNow()
    setSystemTime(new Date(Date.now() + 16_000))
    try {
      await adapter.target(workspace('beta'))
    } finally {
      setSystemTime()
    }
    expect(fake.callsTo('sandbox.start').map((c) => c.args[0])).toEqual([sandbox.id])
    expect(fake.callsTo('sandbox.process.start').map((c) => c.args[0])).toEqual([sandbox.id])
  })

  test('a same-named workspace never gets another workspace sandbox', async () => {
    await adapter.create(workspace('lambda'), {})
    const ours = [...fake.sandboxes.values()][0]
    const other = workspace('lambda', { id: 'wrk_lambda-other-project' })

    await expect(adapter.target(other)).rejects.toThrow('opencode-lambda was not found')
    await adapter.remove(other)
    expect(fake.methods()).not.toContain('delete')
    expect(fake.sandboxes.has(ours.id)).toBe(true)

    // The original workspace still resolves to its own sandbox.
    expect(await adapter.target(workspace('lambda'))).toMatchObject({ url: `https://3096-${ours.id}.proxy.example` })
  })

  test('target and remove ignore an unlabelled same-name sandbox', async () => {
    fake.seed('opencode-mu', { 'opencode-workspace': 'wrk_someone-else' }, 'started')
    await expect(adapter.target(workspace('mu'))).rejects.toThrow('opencode-mu was not found')
    await adapter.remove(workspace('mu'))
    expect(fake.methods()).not.toContain('delete')
    expect(fake.sandboxes.size).toBe(1)
  })

  test('target finds a stopped sandbox by name, starts it and relaunches the server', async () => {
    const config = workspace('gamma')
    fake.seed('opencode-gamma', { 'opencode-workspace': 'wrk_someone-else' }, 'started')
    const ours = fake.seed('opencode-gamma', { 'opencode-workspace': config.id }, 'stopped')

    const target = await adapter.target(config)

    expect(fake.callsTo('findByName')[0].args[0]).toBe('opencode-gamma')
    expect(fake.callsTo('sandbox.start').map((c) => c.args[0])).toEqual([ours.id])
    expect(fake.callsTo('sandbox.process.start').map((c) => c.args[0])).toEqual([ours.id])
    expect(target).toMatchObject({ url: `https://3096-${ours.id}.proxy.example` })
  })

  test('target resumes a paused sandbox', async () => {
    const paused = fake.seed('opencode-delta', { 'opencode-workspace': 'wrk_delta' }, 'paused')
    await adapter.target(workspace('delta'))
    expect(fake.callsTo('sandbox.resume').map((c) => c.args[0])).toEqual([paused.id])
    expect(fake.methods()).not.toContain('sandbox.start')
  })

  test('target waits for a start that is under way instead of requesting another', async () => {
    const info = workspace('queued')
    const sandbox = fake.seed('opencode-queued', { 'opencode-workspace': info.id }, 'creating')
    sandbox.startPending = true
    sandbox.reports = [{ state: 'started', startPending: false }]
    expect((await adapter.target(info)).type).toBe('remote')
    expect(fake.methods()).not.toContain('sandbox.start')
  })

  test('target reports a pending start that found no capacity', async () => {
    const info = workspace('full')
    const sandbox = fake.seed('opencode-full', { 'opencode-workspace': info.id }, 'creating')
    sandbox.startPending = true
    sandbox.reports = [{ state: 'stopped', startPending: false, lastError: 'QUEUE_TIMEOUT' }]
    await expect(adapter.target(info)).rejects.toThrow(/timed out in the queue/)
    expect(fake.methods()).not.toContain('sandbox.start')
  })

  test('target reports a start first seen as creating that found no capacity', async () => {
    const info = workspace('creating')
    const sandbox = fake.seed('opencode-creating', { 'opencode-workspace': info.id }, 'creating')
    sandbox.reports = [{ state: 'stopped', lastError: 'QUEUE_TIMEOUT' }]
    await expect(adapter.target(info)).rejects.toThrow(/timed out in the queue/)
    expect(fake.methods()).not.toContain('sandbox.start')
  })

  test('target lets a stop finish, then starts the sandbox', async () => {
    const info = workspace('stopping')
    const sandbox = fake.seed('opencode-stopping', { 'opencode-workspace': info.id }, 'stopping')
    // An earlier start's outcome says nothing against this one.
    sandbox.reports = [{ state: 'stopped', lastError: 'QUEUE_TIMEOUT' }]
    expect((await adapter.target(info)).type).toBe('remote')
    expect(fake.callsTo('sandbox.start')).toHaveLength(1)
  })

  test('target joins the start that made its own a conflict, and raises any other refusal', async () => {
    const info = workspace('raced')
    const sandbox = fake.seed('opencode-raced', { 'opencode-workspace': info.id }, 'stopped')
    const conflict = new ConflictError('sandbox start already in progress', { statusCode: 409, code: 'CONFLICT' })
    sandbox.startError = conflict
    sandbox.reports = [{ state: 'creating' }, { state: 'started' }]
    expect((await adapter.target(info)).type).toBe('remote')
    expect(fake.callsTo('sandbox.start')).toHaveLength(1)

    const refusedInfo = workspace('refused')
    const refused = fake.seed('opencode-refused', { 'opencode-workspace': refusedInfo.id }, 'stopped')
    refused.startError = conflict
    await expect(adapter.target(refusedInfo)).rejects.toBe(conflict)

    // The other start ran out of time in the queue before the read.
    refused.reports = [{ lastError: 'QUEUE_TIMEOUT' }]
    await expect(adapter.target(refusedInfo)).rejects.toThrow(/timed out in the queue/)
  })

  test('target joins a server process that is already running under its name', async () => {
    const sandbox = fake.seed('opencode-epsilon', { 'opencode-workspace': 'wrk_epsilon' }, 'started')
    sandbox.serverProcessId = 'p_existing'

    await adapter.target(workspace('epsilon'))

    expect(fake.methods()).not.toContain('sandbox.process.start')
    expect(fake.callsTo('sandbox.process.connect').map((c) => c.args[1])).toEqual(['p_existing'])
  })

  test('target fails clearly when the sandbox is gone', async () => {
    await expect(adapter.target(workspace('missing'))).rejects.toThrow('opencode-missing was not found')
  })

  test('remove deletes the sandbox and tolerates a missing one', async () => {
    await adapter.create(workspace('zeta'), {})
    const sandbox = [...fake.sandboxes.values()][0]
    await adapter.remove(workspace('zeta'))
    expect(fake.callsTo('delete').map((c) => c.args[0])).toEqual([sandbox.id])
    expect(fake.sandboxes.size).toBe(0)

    await adapter.remove(workspace('zeta'))
    expect(fake.callsTo('delete')).toHaveLength(1)
  })

  test('remove raises a lookup error other than not found', async () => {
    const sandbox = fake.seed('opencode-nu', { 'opencode-workspace': 'wrk_nu' }, 'stopped')
    fake.findByNameError = new Error('503 Service Unavailable')
    await expect(adapter.remove(workspace('nu'))).rejects.toThrow('503 Service Unavailable')
    expect(fake.sandboxes.has(sandbox.id)).toBe(true)

    fake.findByNameError = undefined
    await adapter.remove(workspace('nu'))
    expect(fake.callsTo('delete').map((c) => c.args[0])).toEqual([sandbox.id])
  })

  test('a create that fails partway deletes its sandbox', async () => {
    await expect(adapter.create(workspace('eta', { branch: 'does-not-exist' }), {})).rejects.toThrow()
    expect(fake.callsTo('create')).toHaveLength(1)
    expect(fake.callsTo('delete')).toHaveLength(1)
    expect(fake.sandboxes.size).toBe(0)
  })

  test('a server that exits fails create with its log and deletes the sandbox', async () => {
    fake.serverFails = true
    await expect(adapter.create(workspace('theta'), {})).rejects.toThrow('Error: boom')
    expect(fake.sandboxes.size).toBe(0)
  })

  test('DAYTONA_IMAGE selects the image and a missing image fails with its name', async () => {
    process.env.DAYTONA_IMAGE = 'my-opencode-image'
    await adapter.create(workspace('iota'), {})
    expect(fake.callsTo('create')[0].args[0]).toBe('my-opencode-image')

    fake.reset()
    process.env.DAYTONA_IMAGE = 'no-such-image'
    fake.missingImages.add('no-such-image')
    await expect(adapter.create(workspace('kappa'), {})).rejects.toThrow('no-such-image')
    expect(fake.sandboxes.size).toBe(0)
  })
})
