// @ts-check
'use strict'

/**
 * In-memory fakes of the Daytona v2 SDK surface the plugin uses. They are typed against
 * the real `@daytona/sdk/v2` declarations and checked by `npm run typecheck`
 * (tsconfig.test.json), so a renamed or re-shaped SDK member fails the build instead of
 * leaving a stale fake that keeps the unit tests green.
 */

/** @typedef {import('@daytona/sdk/v2').Sandbox} Sandbox */
/** @typedef {import('@daytona/sdk/v2').SandboxState} SandboxState */
/** @typedef {import('@daytona/sdk/v2').ProcessResult} ProcessResult */
/** @typedef {import('@daytona/sdk/v2').ProcessHandle} ProcessHandle */
/** @typedef {import('@daytona/sdk/v2').WaitResult} WaitResult */
/** @typedef {import('@daytona/sdk/v2').FileInfo} FileInfo */
/** @typedef {import('@daytona/sdk').DaytonaV2Client} DaytonaV2Client */

/**
 * @typedef {Pick<Sandbox, 'id' | 'state' | 'startPending' | 'error' | 'lifecyclePolicy' | 'sshGatewayHost' | 'sshGatewayPort'
 *   | 'exec' | 'refreshData' | 'resume' | 'start' | 'wait' | 'delete' | 'updateLifecyclePolicy' | 'createAccessToken'>
 *   & {
 *     fs: Pick<Sandbox['fs'], 'readBytes' | 'writeBytes' | 'list' | 'mkdir' | 'remove' | 'glob' | 'grep'>,
 *     process: Pick<Sandbox['process'], 'start'>,
 *     ports: Pick<Sandbox['ports'], 'expose' | 'signedPreviewLink' | 'isInUse'>,
 *   }} FakeSandboxSurface
 */

/**
 * @typedef {object} FakeSandboxOptions
 * @property {string} [id]
 * @property {SandboxState} [state]
 * @property {boolean} [startPending]
 * @property {string} [home]
 * @property {Record<string, string>} [files]
 * @property {string} [timeoutAt]
 * @property {string} [gatewayHost]
 * @property {(command: string, options: any) => Partial<ProcessResult> | undefined} [onExec]
 * @property {(method: string) => SandboxState | Error | undefined} [onTransition]
 * @property {{ reason: WaitResult['reason'], exitCode?: number, logs?: string }} [background]
 * @property {boolean} [portInUse]
 */

/**
 * @param {FakeSandboxOptions} [options]
 */
function fakeSandbox(options = {}) {
  /** @type {Array<{ method: string, args: unknown[] }>} */
  const calls = []
  const files = new Map(Object.entries(options.files ?? {}))
  const home = options.home ?? '/root'
  let state = /** @type {SandboxState} */ (options.state ?? 'started')
  let startPending = options.startPending ?? false
  let timeoutAt = options.timeoutAt ?? new Date(Date.now() + 86_400_000).toISOString()
  /** @param {string} method */
  const transition = (method) => {
    const next = options.onTransition?.(method)
    if (next instanceof Error) throw next
    if (next) state = next
  }
  /** @type {(path: string) => void} */
  const requireAbsolute = (path) => {
    if (!path.startsWith('/')) throw new Error(`path must be an absolute path (starting with '/'): ${path}`)
  }

  /** @type {FakeSandboxSurface} */
  const sandbox = {
    id: options.id ?? 'sbx_fake-us-east-1',
    get state() {
      return state
    },
    get startPending() {
      return startPending
    },
    error: undefined,
    get lifecyclePolicy() {
      return { wakeOnRequest: true, timeoutSeconds: 86_400, onTimeout: 'stop', timeoutAt }
    },
    get sshGatewayHost() {
      return options.gatewayHost ?? 'ssh.example.invalid'
    },
    sshGatewayPort: 2222,
    async exec(command, runOptions) {
      calls.push({ method: 'exec', args: [command, runOptions] })
      const custom = options.onExec?.(String(command), runOptions)
      const stdout = command === 'printf %s "$HOME"' ? home : ''
      return {
        processId: 'p_exec',
        reason: 'exited',
        exitCode: 0,
        stdout,
        stderr: '',
        output: stdout,
        logs: [],
        ...custom,
      }
    },
    async refreshData() {
      calls.push({ method: 'refreshData', args: [] })
      transition('refreshData')
    },
    async resume(waitOptions) {
      calls.push({ method: 'resume', args: [waitOptions] })
      transition('resume')
      state = 'started'
    },
    async start(waitOptions) {
      calls.push({ method: 'start', args: [waitOptions] })
      transition('start')
      state = 'started'
    },
    async wait(waitOptions) {
      calls.push({ method: 'wait', args: [waitOptions] })
      transition('wait')
      // Like the SDK: a terminal state that is not the wait's target is an error.
      const until = [waitOptions?.until ?? []].flat()
      if (['destroying', 'destroyed', 'error'].includes(state) && !until.includes(/** @type {any} */ (state))) {
        const { SandboxTerminalStateError } = require('@daytona/sdk/v2')
        throw new SandboxTerminalStateError(sandbox.id, state, { operation: 'wait' })
      }
      return /** @type {Sandbox} */ (/** @type {unknown} */ (sandbox))
    },
    async delete(waitOptions) {
      calls.push({ method: 'delete', args: [waitOptions] })
      state = 'destroyed'
    },
    async updateLifecyclePolicy(policy) {
      calls.push({ method: 'updateLifecyclePolicy', args: [policy] })
      timeoutAt = new Date(Date.now() + (policy.timeoutSeconds ?? 0) * 1000).toISOString()
      return { wakeOnRequest: true, timeoutSeconds: policy.timeoutSeconds, timeoutAt }
    },
    async createAccessToken(tokenOptions) {
      calls.push({ method: 'createAccessToken', args: [tokenOptions] })
      return {
        accessToken: 'synthetic.access.token',
        tokenType: 'Bearer',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operations: tokenOptions?.operations ?? [],
        ports: tokenOptions?.ports,
      }
    },
    fs: {
      async readBytes(path) {
        calls.push({ method: 'fs.readBytes', args: [path] })
        requireAbsolute(path)
        const content = files.get(path)
        if (content === undefined) throw Object.assign(new Error(`not found: ${path}`), { code: 'FILE_NOT_FOUND' })
        return new Uint8Array(Buffer.from(content))
      },
      async writeBytes(path, data) {
        calls.push({ method: 'fs.writeBytes', args: [path] })
        requireAbsolute(path)
        files.set(path, Buffer.from(/** @type {Uint8Array} */ (data)).toString('utf8'))
      },
      async list(path) {
        calls.push({ method: 'fs.list', args: [path] })
        requireAbsolute(path)
        const prefix = path.endsWith('/') ? path : `${path}/`
        const names = new Set()
        for (const file of files.keys()) {
          if (file.startsWith(prefix)) names.add(file.slice(prefix.length).split('/')[0])
        }
        return { items: [...names].map((name) => fileInfo(`${prefix}${name}`)) }
      },
      async mkdir(path, mkdirOptions) {
        calls.push({ method: 'fs.mkdir', args: [path, mkdirOptions] })
        requireAbsolute(path)
      },
      async remove(path, removeOptions) {
        calls.push({ method: 'fs.remove', args: [path, removeOptions] })
        requireAbsolute(path)
        if (!files.delete(path)) throw Object.assign(new Error(`not found: ${path}`), { code: 'FILE_NOT_FOUND' })
      },
      async glob(path, pattern) {
        calls.push({ method: 'fs.glob', args: [path, pattern] })
        requireAbsolute(path)
        // Daytona's glob: base names, recursively, `*` and `?` only, over files and
        // directories (here: the directories the files imply).
        const re = new RegExp(`^${pattern.replace(/[.+^$()|[\]\\{}]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
        const prefix = path.endsWith('/') ? path : `${path}/`
        const entries = new Set()
        for (const file of files.keys()) {
          if (!file.startsWith(prefix)) continue
          const parts = file.slice(prefix.length).split('/')
          for (let i = 1; i <= parts.length; i++) entries.add(prefix + parts.slice(0, i).join('/'))
        }
        const items = [...entries].filter((entry) => re.test(entry.split('/').pop() ?? ''))
        return { items, skipped: [] }
      },
      async grep(path, pattern) {
        calls.push({ method: 'fs.grep', args: [path, pattern] })
        requireAbsolute(path)
        const prefix = path.endsWith('/') ? path : `${path}/`
        const items = []
        for (const [file, content] of files) {
          if (!file.startsWith(prefix)) continue
          content.split('\n').forEach((line, index) => {
            if (line.includes(pattern)) items.push({ file, line: index + 1, content: line })
          })
        }
        return { items, skipped: [] }
      },
    },
    process: {
      async start(command, startOptions) {
        calls.push({ method: 'process.start', args: [command, startOptions] })
        const background = options.background ?? { reason: 'timed_out', logs: 'Serving HTTP on 0.0.0.0 port 8000\n' }
        const handle = {
          id: 'p_background',
          /** @type {ProcessHandle['wait']} */
          async wait(waitOptions) {
            calls.push({ method: 'handle.wait', args: [waitOptions] })
            return background.exitCode === undefined
              ? { reason: background.reason }
              : { reason: background.reason, exitCode: background.exitCode }
          },
          /** @type {ProcessHandle['logs']} */
          async logs(logsOptions) {
            // Two frames per page, so callers must follow `nextCursor`.
            const frames = [
              { channel: 'setup', data: 'setup noise\n' },
              ...(background.logs ?? '').split(/(?<=\n)/).filter(Boolean).map((data) => ({ channel: 'stdout', data })),
            ].map((frame, index) => ({ ...frame, cursor: String(index + 1), timestampMs: 0 }))
            const start = Number(logsOptions?.cursor ?? 0)
            const items = frames.slice(start, start + 2)
            return {
              items,
              nextCursor: String(start + items.length),
              truncatedHead: false,
              eof: background.reason !== 'timed_out' && start + items.length >= frames.length,
            }
          },
        }
        return /** @type {ProcessHandle} */ (/** @type {unknown} */ (handle))
      },
    },
    ports: {
      async expose(port, exposeOptions) {
        calls.push({ method: 'ports.expose', args: [port, exposeOptions] })
        return { port, public: exposeOptions?.public === true, url: `https://${port}-fake.preview.invalid/` }
      },
      async signedPreviewLink(port, signedOptions) {
        calls.push({ method: 'ports.signedPreviewLink', args: [port, signedOptions] })
        return {
          url: `https://${port}-signed-fake.preview.invalid/`,
          token: 'signed-token',
          expiresAt: new Date(Date.now() + (signedOptions?.expiresInSeconds ?? 60) * 1000).toISOString(),
        }
      },
      async isInUse(port) {
        calls.push({ method: 'ports.isInUse', args: [port] })
        return options.portInUse ?? true
      },
    },
  }
  return {
    sandbox: /** @type {Sandbox} */ (/** @type {unknown} */ (sandbox)),
    calls,
    files,
    /** @param {SandboxState} next */
    setState(next) {
      state = next
    },
    /** @param {boolean} pending */
    setStartPending(pending) {
      startPending = pending
    },
    /** @param {string} at */
    setTimeoutAt(at) {
      timeoutAt = at
    },
  }
}

/**
 * @param {string} path
 * @returns {FileInfo}
 */
function fileInfo(path) {
  return {
    name: path.split('/').pop() ?? '',
    path,
    size: 0,
    isDir: false,
    mode: '-rw-r--r--',
    permissions: '0644',
    owner: 'root',
    group: 'root',
    modifiedAt: new Date(0).toISOString(),
    modTime: new Date(0).toISOString(),
  }
}

/**
 * A fake `daytona.v2` client. `sandboxes` maps IDs to fakes `get()` returns; `create`
 * and `createFromSnapshot` return `created` (or throw what `failCreate` yields).
 *
 * @param {{
 *   sandboxes?: Record<string, Sandbox>,
 *   created?: Sandbox,
 *   searchResults?: Sandbox[],
 *   failCreate?: (attempt: number) => Error | undefined,
 *   createGate?: Promise<unknown>,
 * }} [options]
 */
function fakeClient(options = {}) {
  /** @type {Array<{ method: string, args: unknown[] }>} */
  const calls = []
  let attempts = 0
  const notFound = () => {
    const { NotFoundError } = require('@daytona/sdk/v2')
    return new NotFoundError('sandbox not found')
  }
  /** @param {unknown[]} args */
  const create = async (method, args) => {
    calls.push({ method, args })
    attempts++
    if (options.createGate) await options.createGate
    const failure = options.failCreate?.(attempts)
    if (failure) throw failure
    if (!options.created) throw new Error('fake client has no sandbox to create')
    return options.created
  }
  /** @type {Pick<DaytonaV2Client, 'create' | 'createFromSnapshot' | 'get' | 'search' | 'delete'>} */
  const client = {
    async create(...args) {
      return create('create', args)
    },
    async createFromSnapshot(...args) {
      return create('createFromSnapshot', args)
    },
    async get(id) {
      calls.push({ method: 'get', args: [id] })
      const sandbox = options.sandboxes?.[id]
      if (!sandbox) throw notFound()
      return sandbox
    },
    async delete(sandbox, deleteOptions) {
      calls.push({ method: 'delete', args: [sandbox, deleteOptions] })
    },
    async search(searchOptions) {
      calls.push({ method: 'search', args: [searchOptions] })
      const items = options.searchResults ?? []
      return { items, total: items.length, totalRelation: 'eq', rawTotalRelation: 'eq' }
    },
  }
  return { client: /** @type {DaytonaV2Client} */ (/** @type {unknown} */ (client)), calls }
}

/**
 * Route `new Daytona(...).v2` to `client` for the duration of the test.
 *
 * @param {{ after(fn: () => void): void }} t
 * @param {DaytonaV2Client} client
 */
function useFakeClient(t, client) {
  const { Daytona } = require('@daytona/sdk')
  const descriptor = Object.getOwnPropertyDescriptor(Daytona.prototype, 'v2')
  Object.defineProperty(Daytona.prototype, 'v2', {
    configurable: true,
    get() {
      return client
    },
  })
  t.after(() => {
    if (descriptor) Object.defineProperty(Daytona.prototype, 'v2', descriptor)
  })
}

module.exports = { fakeSandbox, fakeClient, useFakeClient }
