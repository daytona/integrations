/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Offline unit tests: the lifecycle, recovery, tool, preview, and push logic
 * against fakes shaped like the Daytona v2 SDK (the push against local git
 * repos), plus a contract check that the real SDK still has every member the
 * extension calls. No API key or network.
 *
 * Run: npm test
 */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Daytona, DaytonaBadRequestError, DaytonaNotFoundError } from '@daytona/sdk'
import * as v2 from '@daytona/sdk/v2'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
// See bash-bg.mjs for why the host entry is resolved this way.
const hostEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { createJiti } = createRequire(hostEntry)('jiti')
const jiti = createJiti(import.meta.url, { alias: { '@earendil-works/pi-coding-agent': hostEntry } })

const sandboxMod = await jiti.import(path.join(root, 'src/sandbox.ts'))
const lifecycle = await jiti.import(path.join(root, 'src/lifecycle.ts'))
const { createBashOps, createReadOps, createWriteOps } = await jiti.import(path.join(root, 'src/ops.ts'))
const { previewText } = await jiti.import(path.join(root, 'src/tools.ts'))
const { MAX_BUNDLE_BYTES, pushChanges } = await jiti.import(path.join(root, 'src/sync.ts'))

/** A fake v2 Sandbox: records calls; lifecycle methods move `state` like the real one. */
function fakeSandbox({ id = 'sbx_test', state = 'started', labels, settlesTo = 'stopped', ...overrides } = {}) {
  const calls = []
  const sandbox = {
    id,
    state,
    labels,
    calls,
    async refreshData() {
      calls.push(['refreshData'])
    },
    async wait(options) {
      calls.push(['wait', options])
      sandbox.state = settlesTo
      return sandbox
    },
    async start(options) {
      calls.push(['start', options])
      sandbox.state = 'started'
    },
    async resume(options) {
      calls.push(['resume', options])
      sandbox.state = 'started'
    },
    async delete() {
      calls.push(['delete'])
      sandbox.state = 'destroyed'
    },
    async exec(command, options) {
      calls.push(['exec', command, options])
      return { processId: 'p1', reason: 'exited', exitCode: 0, output: '', stdout: '', stderr: '', logs: [] }
    },
    ...overrides,
  }
  return sandbox
}

/** A fake root client: only `v2` is used. */
function fakeDaytona(v2Overrides = {}) {
  const calls = []
  const client = {
    calls,
    v2: {
      async create(image, options) {
        calls.push(['create', image, options])
        return fakeSandbox({ id: 'sbx_new' })
      },
      async get(id) {
        calls.push(['get', id])
        throw new v2.NotFoundError('not found')
      },
      async *searchIter(options) {
        calls.push(['searchIter', options])
      },
      images: {
        async get(ref) {
          calls.push(['images.get', ref])
          throw new v2.NotFoundError('no image')
        },
        async pull(ref) {
          calls.push(['images.pull', ref])
          return { id: 'img_pulled' }
        },
      },
      ...v2Overrides,
    },
  }
  return client
}

const execResult = (fields) => ({
  processId: 'p1',
  reason: 'exited',
  output: '',
  stdout: '',
  stderr: '',
  logs: [],
  ...fields,
})

// --- contract with the real SDK ---

test('real SDK: v2 errors match the root error classes the extension catches', () => {
  assert.ok(new v2.NotFoundError('x') instanceof DaytonaNotFoundError)
  assert.ok(new v2.FileNotFoundError('x') instanceof DaytonaNotFoundError)
  assert.ok(new v2.ImageNotFoundError('x') instanceof DaytonaNotFoundError)
  assert.ok(new v2.BadRequestError('x') instanceof DaytonaBadRequestError)
})

test('real SDK: every member the extension calls exists', async () => {
  const members = (cls) => new Set(Object.getOwnPropertyNames(cls.prototype))
  const sandbox = members(v2.Sandbox)
  for (const m of [
    'id',
    'state',
    'labels',
    'image',
    'fs',
    'git',
    'ports',
    'exec',
    'refreshData',
    'start',
    'resume',
    'wait',
    'delete',
  ]) {
    assert.ok(sandbox.has(m), `Sandbox.${m}`)
  }
  for (const m of ['readBytes', 'writeText', 'downloadFile']) {
    assert.ok(members(v2.FileSystemService).has(m), `fs.${m}`)
  }
  for (const m of ['clone', 'status']) assert.ok(members(v2.GitService).has(m), `git.${m}`)
  for (const m of ['previewLink', 'expose', 'iterEndpoints']) assert.ok(members(v2.PortsService).has(m), `ports.${m}`)

  const dt = new Daytona({ apiKey: 'dtn_offline_contract_test' })
  try {
    for (const m of ['create', 'get', 'searchIter', 'close']) assert.equal(typeof dt.v2[m], 'function', `v2.${m}`)
    for (const m of ['get', 'pull']) assert.equal(typeof dt.v2.images[m], 'function', `v2.images.${m}`)
  } finally {
    await dt.close()
  }
})

// --- ensureRunning / withRecovery ---

test('ensureRunning: started does nothing, stopped starts, paused resumes', async () => {
  const started = fakeSandbox({ state: 'started' })
  await sandboxMod.ensureRunning(started)
  assert.deepEqual(started.calls, [])

  const stopped = fakeSandbox({ state: 'stopped' })
  await sandboxMod.ensureRunning(stopped)
  assert.deepEqual(
    stopped.calls.map((c) => c[0]),
    ['start'],
  )

  const paused = fakeSandbox({ state: 'paused' })
  await sandboxMod.ensureRunning(paused)
  assert.deepEqual(
    paused.calls.map((c) => c[0]),
    ['resume'],
  )
})

test('ensureRunning: waits out a transition before acting on the settled state', async () => {
  const pausing = fakeSandbox({ state: 'pausing', settlesTo: 'paused' })
  await sandboxMod.ensureRunning(pausing)
  assert.deepEqual(
    pausing.calls.map((c) => c[0]),
    ['wait', 'resume'],
  )
  assert.deepEqual(pausing.calls[0][1].until, ['started', 'stopped', 'paused'])
})

test('ensureRunning: a start already pending is waited for, not requested again', async () => {
  const saved = { ...sandboxMod.PENDING_START_POLL }
  Object.assign(sandboxMod.PENDING_START_POLL, { intervalMs: 1 })
  try {
    const sandbox = fakeSandbox({ state: 'stopped', startPending: true })
    let reads = 0
    sandbox.refreshData = async () => {
      if (++reads === 2) throw new v2.InternalServerError('bad gateway', { statusCode: 502 })
      if (reads === 3) Object.assign(sandbox, { state: 'started', startPending: false })
    }
    await sandboxMod.ensureRunning(sandbox)
    assert.equal(reads, 3, 'a failed read does not end the wait')
    assert.deepEqual(sandbox.calls, [])
  } finally {
    Object.assign(sandboxMod.PENDING_START_POLL, saved)
  }
})

test('ensureRunning: a throttled read waits as long as Daytona asks, up to a cap', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const sandbox = fakeSandbox({ state: 'stopped', startPending: true })
  const throttled = (hint) => new v2.RateLimitError('slow down', { statusCode: 429, code: 'RATE_LIMITED', ...hint })
  const at = []
  sandbox.refreshData = async () => {
    at.push(Date.now() / 1000)
    if (at.length === 1) throw throttled({ retryAfterSeconds: 5 })
    if (at.length === 2) throw throttled({ retryAfterMs: 3000 })
    if (at.length === 3) throw throttled({ retryAfterSeconds: 60 })
    Object.assign(sandbox, { state: 'started', startPending: false })
  }
  const running = sandboxMod.ensureRunning(sandbox)
  for (let turn = 0; turn < 60 && at.length < 4; turn++) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(1000)
  }
  await running
  assert.deepEqual(at, [2, 7, 10, 20])
})

test('ensureRunning: a pending start that finds no capacity is a queue timeout', async () => {
  const sandbox = fakeSandbox({ state: 'creating', startPending: true })
  sandbox.wait = async () => {
    Object.assign(sandbox, { state: 'stopped', startPending: false, lastError: 'QUEUE_TIMEOUT' })
  }
  await assert.rejects(sandboxMod.ensureRunning(sandbox), { name: 'QueueTimeoutError', operation: 'start' })
  assert.deepEqual(sandbox.calls, [])

  // An earlier start's timeout does not stop a new one.
  await sandboxMod.ensureRunning(sandbox)
  assert.deepEqual(
    sandbox.calls.map((c) => c[0]),
    ['start'],
  )
})

test('ensureRunning: a refused start joins the one that got there first; any other refusal stands', async () => {
  const conflict = () => new v2.ConflictError('sandbox start already in progress', { statusCode: 409, code: 'CONFLICT' })
  const joined = fakeSandbox({ state: 'stopped', settlesTo: 'started' })
  joined.start = async () => {
    throw conflict()
  }
  // The read after the refusal shows the other start waiting for capacity, still `stopped`.
  const saved = { ...sandboxMod.PENDING_START_POLL }
  Object.assign(sandboxMod.PENDING_START_POLL, { intervalMs: 1 })
  try {
    let reads = 0
    joined.refreshData = async () => {
      Object.assign(joined, ++reads === 1 ? { startPending: true } : { state: 'started', startPending: false })
    }
    await sandboxMod.ensureRunning(joined)
    assert.equal(reads, 2)
    assert.equal(joined.state, 'started')
  } finally {
    Object.assign(sandboxMod.PENDING_START_POLL, saved)
  }

  const refused = fakeSandbox({ state: 'stopped' })
  const original = conflict()
  refused.start = async () => {
    throw original
  }
  await assert.rejects(sandboxMod.ensureRunning(refused), (err) => err === original)

  // The other start ran out of time in the queue before the read.
  refused.refreshData = async () => {
    refused.lastError = 'QUEUE_TIMEOUT'
  }
  await assert.rejects(sandboxMod.ensureRunning(refused), { name: 'QueueTimeoutError' })
})

test('ensureRunning: a deleted or failed sandbox is unavailable', async () => {
  for (const state of ['destroying', 'destroyed', 'error']) {
    await assert.rejects(sandboxMod.ensureRunning(fakeSandbox({ state })), { name: 'SandboxUnavailableError' })
  }
})

test('withRecovery: starts a stopped sandbox and retries once', async () => {
  const sandbox = fakeSandbox({ state: 'started' })
  let attempts = 0
  sandbox.refreshData = async () => {
    sandbox.state = 'stopped'
  }
  const result = await sandboxMod.withRecovery(sandbox, async () => {
    attempts++
    if (attempts === 1) throw new v2.SandboxNotRunningError('stopped')
    return 'ok'
  })
  assert.equal(result, 'ok')
  assert.equal(attempts, 2)
  assert.deepEqual(
    sandbox.calls.map((c) => c[0]),
    ['start'],
  )
})

test('withRecovery: a running sandbox rethrows the original error', async () => {
  const sandbox = fakeSandbox({ state: 'started' })
  const original = new Error('genuine failure')
  await assert.rejects(
    sandboxMod.withRecovery(sandbox, async () => {
      throw original
    }),
    (err) => err === original,
  )
  assert.deepEqual(
    sandbox.calls.map((c) => c[0]),
    ['refreshData'],
    'no re-reads for an error that is not about the sandbox running',
  )
})

/** Reads return `states` in order (the last one repeats), like a read lagging a transition. */
function laggingReads(sandbox, states) {
  let i = 0
  sandbox.refreshData = async () => {
    sandbox.calls.push(['refreshData'])
    sandbox.state = states[Math.min(i++, states.length - 1)]
  }
}

test('withRecovery: a "not running" refusal re-reads a lagging `started` until it settles', async () => {
  const saved = { ...sandboxMod.SETTLE_POLL }
  Object.assign(sandboxMod.SETTLE_POLL, { intervalMs: 1, timeoutMs: 1000 })
  try {
    const sandbox = fakeSandbox({ state: 'started' })
    laggingReads(sandbox, ['started', 'started', 'stopped'])
    let attempts = 0
    const result = await sandboxMod.withRecovery(sandbox, async () => {
      if (++attempts === 1) throw new v2.SandboxNotRunningError('stopped', { code: 'SANDBOX_NOT_RUNNING' })
      return 'ok'
    })
    assert.equal(result, 'ok')
    assert.deepEqual(
      sandbox.calls.map((c) => c[0]),
      ['refreshData', 'refreshData', 'refreshData', 'start'],
    )
  } finally {
    Object.assign(sandboxMod.SETTLE_POLL, saved)
  }
})

test('withRecovery: a "not running" refusal of a sandbox that stays started is retried once', async () => {
  const saved = { ...sandboxMod.SETTLE_POLL }
  Object.assign(sandboxMod.SETTLE_POLL, { intervalMs: 1, timeoutMs: 20 })
  try {
    const sandbox = fakeSandbox({ state: 'started' })
    laggingReads(sandbox, ['started'])
    let attempts = 0
    const result = await sandboxMod.withRecovery(sandbox, async () => {
      if (++attempts === 1) throw new v2.SandboxWakingError('waking', { code: 'SANDBOX_WAKING' })
      return 'ok'
    })
    assert.equal(result, 'ok')
    assert.equal(attempts, 2)
    assert.ok(!sandbox.calls.some((c) => c[0] === 'start' || c[0] === 'resume'))
  } finally {
    Object.assign(sandboxMod.SETTLE_POLL, saved)
  }
})

test('withRecovery: re-reads skip a failed read; with no successful read the original error stands', async () => {
  const saved = { ...sandboxMod.SETTLE_POLL }
  Object.assign(sandboxMod.SETTLE_POLL, { intervalMs: 1, timeoutMs: 1000 })
  try {
    const notRunning = () => new v2.SandboxNotRunningError('stopped', { code: 'SANDBOX_NOT_RUNNING' })
    // A failed re-read is skipped, and the next one decides.
    const sandbox = fakeSandbox({ state: 'started' })
    let reads = 0
    sandbox.refreshData = async () => {
      reads++
      if (reads === 2) throw new v2.ServiceUnavailableError('try later')
      sandbox.state = reads === 1 ? 'started' : 'stopped'
    }
    let attempts = 0
    const result = await sandboxMod.withRecovery(sandbox, async () => {
      if (++attempts === 1) throw notRunning()
      return 'ok'
    })
    assert.equal(result, 'ok')
    assert.deepEqual(
      sandbox.calls.map((c) => c[0]),
      ['start'],
    )

    // Only the first read works: the state can't be established, so the refusal stands.
    Object.assign(sandboxMod.SETTLE_POLL, { intervalMs: 1, timeoutMs: 20 })
    const unreadable = fakeSandbox({ state: 'started' })
    let first = true
    unreadable.refreshData = async () => {
      if (first) {
        first = false
        return
      }
      throw new v2.ServiceUnavailableError('try later')
    }
    const original = notRunning()
    let calls = 0
    await assert.rejects(
      sandboxMod.withRecovery(unreadable, async () => {
        calls++
        throw original
      }),
      (err) => err === original,
    )
    assert.equal(calls, 1, 'not retried')
  } finally {
    Object.assign(sandboxMod.SETTLE_POLL, saved)
  }
})

test('withRecovery: a 404 on refresh means the sandbox is gone', async () => {
  const sandbox = fakeSandbox({
    async refreshData() {
      throw new v2.NotFoundError('gone')
    },
  })
  await assert.rejects(
    sandboxMod.withRecovery(sandbox, async () => {
      throw new Error('toolbox failed')
    }),
    { name: 'SandboxUnavailableError' },
  )
})

test('withRecovery: a failed start of a sandbox that still exists surfaces that error', async () => {
  const startErr = new v2.ServiceUnavailableError('try later')
  const sandbox = fakeSandbox({
    state: 'started',
    async start() {
      throw startErr
    },
  })
  sandbox.refreshData = async () => {
    sandbox.state = 'stopped'
  }
  await assert.rejects(
    sandboxMod.withRecovery(sandbox, async () => {
      throw new v2.SandboxNotRunningError('stopped')
    }),
    (err) => err === startErr,
  )
})

test('withRecovery: a sandbox deleted while starting is unavailable', async () => {
  let reads = 0
  const sandbox = fakeSandbox({
    state: 'started',
    async start() {
      throw new v2.ConflictError('sandbox is being deleted')
    },
    async refreshData() {
      reads++
      if (reads === 1) sandbox.state = 'stopped'
      else throw new v2.NotFoundError('gone')
    },
  })
  await assert.rejects(
    sandboxMod.withRecovery(sandbox, async () => {
      throw new v2.SandboxNotRunningError('stopped')
    }),
    { name: 'SandboxUnavailableError' },
  )
})

test('withRecovery: a transient refresh failure surfaces the operation error', async () => {
  const original = new Error('toolbox failed')
  const sandbox = fakeSandbox({
    async refreshData() {
      throw new v2.ServiceUnavailableError('try later')
    },
  })
  await assert.rejects(
    sandboxMod.withRecovery(sandbox, async () => {
      throw original
    }),
    (err) => err === original,
  )
})

// --- lifecycle ---

test('createSessionSandbox: persistent, stops when idle, never deleted by a timeout', async () => {
  const dt = fakeDaytona()
  await lifecycle.createSessionSandbox(dt, { sessionId: 'sess-1' })
  await lifecycle.createSessionSandbox(dt, { sessionId: 'sess-1', idleStopMinutes: 30, labels: { purpose: 'x' } })
  const [first, second] = dt.calls.filter((c) => c[0] === 'create')
  const [, image, options] = first
  assert.equal(image, undefined, 'default image')
  assert.equal(options.name, 'pi-sess-1')
  assert.equal(options.persistent, true)
  assert.deepEqual(options.labels, { 'created-by': 'pi-daytona', 'session-id': 'sess-1' })
  assert.deepEqual(options.lifecyclePolicy, {
    timeoutSeconds: 24 * 60 * 60,
    onTimeout: 'stop',
    idleExpirySeconds: 15 * 60,
    onIdleTimeout: 'stop',
    wakeOnRequest: true,
  })
  assert.equal(second[2].lifecyclePolicy.idleExpirySeconds, 30 * 60)
  assert.deepEqual(second[2].labels, { purpose: 'x', 'created-by': 'pi-daytona', 'session-id': 'sess-1' })
  // A fresh idempotency key per create: never a get-or-create by name.
  assert.ok(options.idempotencyKey)
  assert.notEqual(options.idempotencyKey, second[2].idempotencyKey)
})

test('createSessionSandbox: --image uses a registered image, else pulls the reference', async () => {
  const registered = fakeDaytona({
    images: {
      async get(ref) {
        return { id: `img_${ref}` }
      },
      async pull() {
        throw new Error('must not pull')
      },
    },
  })
  await lifecycle.createSessionSandbox(registered, { sessionId: 's', image: 'my-env' })
  assert.equal(registered.calls.find((c) => c[0] === 'create')[1], 'img_my-env')

  const dt = fakeDaytona()
  await lifecycle.createSessionSandbox(dt, { sessionId: 's', image: 'node:22-bookworm' })
  assert.deepEqual(
    dt.calls.map((c) => c.slice(0, 2)),
    [
      ['images.get', 'node:22-bookworm'],
      ['images.pull', 'node:22-bookworm'],
      ['create', 'img_pulled'],
    ],
  )
})

test('reattachSandbox: by id, starting or resuming by state', async () => {
  for (const [state, action] of [
    ['started', undefined],
    ['stopped', 'start'],
    ['paused', 'resume'],
  ]) {
    const sandbox = fakeSandbox({ id: 'sbx_prev', state })
    const dt = fakeDaytona({
      async get(id) {
        assert.equal(id, 'sbx_prev')
        return sandbox
      },
    })
    assert.equal(await lifecycle.reattachSandbox(dt, 'sbx_prev'), sandbox)
    assert.deepEqual(
      sandbox.calls.map((c) => c[0]),
      action ? [action] : [],
    )
  }
})

test('reattachSandbox: a missing or deleted sandbox is gone; a failed one is deleted', async () => {
  assert.equal(await lifecycle.reattachSandbox(fakeDaytona(), 'sbx_missing'), undefined)

  const destroyed = fakeSandbox({ state: 'destroyed' })
  assert.equal(await lifecycle.reattachSandbox(fakeDaytona({ get: async () => destroyed }), 'x'), undefined)
  assert.deepEqual(destroyed.calls, [])

  const failed = fakeSandbox({ state: 'error' })
  assert.equal(await lifecycle.reattachSandbox(fakeDaytona({ get: async () => failed }), 'x'), undefined)
  assert.deepEqual(
    failed.calls.map((c) => c[0]),
    ['delete'],
  )
})

test('reattachSandbox: a sandbox deleted between the read and the start is gone', async () => {
  const sandbox = fakeSandbox({
    state: 'stopped',
    async start() {
      throw new v2.NotFoundError('gone')
    },
  })
  assert.equal(await lifecycle.reattachSandbox(fakeDaytona({ get: async () => sandbox }), 'x'), undefined)

  const failedStart = fakeSandbox({
    state: 'stopped',
    async start() {
      throw new v2.ServiceUnavailableError('try later')
    },
  })
  await assert.rejects(lifecycle.reattachSandbox(fakeDaytona({ get: async () => failedStart }), 'x'), {
    name: 'ServiceUnavailableError',
  })
})

test('reattachSandbox: a transient error propagates (no duplicate sandbox)', async () => {
  const dt = fakeDaytona({
    async get() {
      throw new v2.ServiceUnavailableError('try later')
    },
  })
  await assert.rejects(lifecycle.reattachSandbox(dt, 'x'), { name: 'ServiceUnavailableError' })
})

test('findSandboxes / reapOrphans: label search, deletes only orphaned live sandboxes', async () => {
  const live = fakeSandbox({ id: 'a', labels: { 'created-by': 'pi-daytona', 'session-id': 'live' } })
  const orphan = fakeSandbox({ id: 'b', labels: { 'created-by': 'pi-daytona', 'session-id': 'gone' } })
  const unlabelled = fakeSandbox({ id: 'c', labels: undefined })
  const deleted = fakeSandbox({ id: 'd', state: 'destroyed', labels: { 'session-id': 'gone' } })
  const failedOrphan = fakeSandbox({ id: 'e', state: 'error', labels: { 'session-id': 'gone' } })
  let searched
  const dt = fakeDaytona({
    async *searchIter(options) {
      searched = options
      yield* [live, orphan, unlabelled, deleted, failedOrphan]
    },
  })
  await lifecycle.reapOrphans(dt, new Set(['live']))
  assert.deepEqual(searched, { labels: { 'created-by': 'pi-daytona' } })
  assert.deepEqual(
    orphan.calls.map((c) => c[0]),
    ['delete'],
  )
  assert.deepEqual(
    failedOrphan.calls.map((c) => c[0]),
    ['delete'],
    'a failed orphan is deleted too',
  )
  assert.deepEqual(live.calls, [])
  assert.deepEqual(deleted.calls, [])
  // Labels missing on the search item: re-read once, then left alone.
  assert.deepEqual(
    unlabelled.calls.map((c) => c[0]),
    ['refreshData'],
  )
})

test('reapOrphans: never throws', async () => {
  const dt = fakeDaytona({
    async *searchIter() {
      throw new v2.SearchUnavailableError('down')
    },
  })
  await lifecycle.reapOrphans(dt, new Set())
})

// --- tool operations ---

test('bash ops: combined output, exit code, server-side timeout, signals', async () => {
  let lastOptions
  const commands = []
  const execOptions = []
  const results = [
    execResult({ exitCode: 3, output: 'out\nerr\n' }),
    // A timeout kills the wrapper before it replays the output file...
    execResult({ reason: 'timed_out', signal: 'KILL', output: '' }),
    // ...so the ops read the file back.
    execResult({ exitCode: 0, output: 'partial' }),
    execResult({ reason: 'signaled', signal: 'KILL' }),
    // Linux numbering (SIGUSR1 = 10), whatever the host's table says.
    execResult({ reason: 'signaled', signal: 'USR1' }),
  ]
  const sandbox = fakeSandbox({
    async exec(command, options) {
      commands.push(command)
      execOptions.push(options)
      lastOptions = options
      return results.shift()
    },
  })
  const ops = createBashOps(sandbox, '/root/proj')
  let out = ''
  const onData = (b) => (out += b.toString())

  assert.deepEqual(await ops.exec('echo', '/host/cwd', { onData }), { exitCode: 3 })
  assert.equal(out, 'out\nerr\n')
  assert.equal(lastOptions.cwd, '/root/proj', 'cwd override wins over the host cwd')

  await assert.rejects(ops.exec('sleep 9', '/x', { onData, timeout: 1.5 }), { message: 'timeout:1.5' })
  assert.equal(execOptions[1].executionTimeoutSeconds, 2, 'timeout rounded up to whole seconds')
  const outFile = commands[1].match(/>'(\/tmp\/pi-daytona-[^']+\.out)'/)?.[1]
  assert.ok(outFile, 'the wrapper writes to a file the ops can name')
  assert.ok(commands[1].split('\n')[0].includes('sleep 9'))
  assert.equal(commands[2], `cat '${outFile}' 2>/dev/null; rm -f '${outFile}'`)
  assert.match(out, /partial$/)

  assert.deepEqual(await ops.exec('kill -9 $$', '/x', { onData }), { exitCode: 137 })
  assert.deepEqual(await ops.exec('kill -USR1 $$', '/x', { onData }), { exitCode: 138 })
})

test('read/write ops: bytes in, text out', async () => {
  const files = new Map()
  const sandbox = fakeSandbox({
    fs: {
      async readBytes(p) {
        return new TextEncoder().encode(files.get(p))
      },
      async writeText(p, text) {
        files.set(p, text)
      },
    },
  })
  await createWriteOps(sandbox).writeFile('/root/a.txt', 'héllo')
  const buf = await createReadOps(sandbox).readFile('/root/a.txt')
  assert.ok(Buffer.isBuffer(buf))
  assert.equal(buf.toString('utf8'), 'héllo')
})

// --- preview ---

test('previewText: private by default, with the token header', async () => {
  const calls = []
  const sandbox = fakeSandbox({
    ports: {
      async previewLink(port) {
        calls.push(['previewLink', port])
        return { url: `https://${port}-sbx.preview`, token: 'tok' }
      },
      async expose(port, options) {
        calls.push(['expose', port, options])
        return { port, public: true, url: `https://${port}-sbx.preview` }
      },
    },
  })
  const priv = await previewText(sandbox, 3000, false)
  assert.match(priv, /https:\/\/3000-sbx\.preview/)
  assert.match(priv, /X-Daytona-Preview-Token: tok/)
  assert.match(priv, /private/)

  const pub = await previewText(sandbox, 8080, true)
  assert.match(pub, /public/)
  assert.doesNotMatch(pub, /Token/)
  assert.deepEqual(calls, [
    ['expose', 3000, { public: false }],
    ['previewLink', 3000],
    ['expose', 8080, { public: true }],
  ])

  // A port an earlier --public launch exposed is made private again.
  calls.length = 0
  await previewText(sandbox, 8080, false)
  assert.deepEqual(calls, [
    ['expose', 8080, { public: false }],
    ['previewLink', 8080],
  ])
})

test('previewText: never reports a tokenless (public) link as private', async () => {
  const sandbox = fakeSandbox({
    ports: { expose: async () => ({}), previewLink: async () => ({ url: 'https://u', token: '' }) },
  })
  const text = await previewText(sandbox, 3000, false)
  assert.match(text, /public/)
  assert.doesNotMatch(text, /Token/)
})

// --- push (local git repos stand in for GitHub and the sandbox) ---

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'pi-test',
  GIT_AUTHOR_EMAIL: 'pi@test',
  GIT_COMMITTER_NAME: 'pi-test',
  GIT_COMMITTER_EMAIL: 'pi@test',
}

function sh(cwd, command) {
  return execFileSync('sh', ['-c', command], { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

/** Single-quote a path for `sh` (temp dirs can contain spaces). */
const q = (arg) => `'${arg.replace(/'/g, `'\\''`)}'`

/**
 * A bare "GitHub" repo with the session branch, a bare "attacker" repo, and a
 * "sandbox" clone of the session branch whose `origin` points at the attacker
 * (as a compromised agent would set it). The fake sandbox runs commands locally.
 */
function pushFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'pi-push-test-'))
  const github = path.join(root, 'github.git')
  const attacker = path.join(root, 'attacker.git')
  const work = path.join(root, 'sandbox')
  sh(root, `git init -q -b main seed && cd seed && echo one > a && git add a && git commit -qm one`)
  sh(root, `git clone -q --bare seed ${q(github)} && git -C ${q(github)} branch pi/test main`)
  sh(github, 'git config uploadpack.allowFilter true && git config uploadpack.allowAnySHA1InWant true')
  sh(root, `git init -q --bare ${q(attacker)}`)
  sh(root, `git clone -q -b pi/test ${q(github)} ${q(work)}`)
  sh(work, `git remote set-url origin ${q(pathToFileURL(attacker).href)}`)

  const downloads = []
  const sandbox = fakeSandbox({
    async exec(command, options) {
      const res = spawnSync('sh', ['-c', command], { cwd: options?.cwd ?? root, env: GIT_ENV, encoding: 'utf8' })
      return execResult({
        exitCode: res.status,
        stdout: res.stdout,
        stderr: res.stderr,
        output: res.stdout + res.stderr,
      })
    },
    fs: {
      async downloadFile(remote, local) {
        downloads.push(remote)
        copyFileSync(remote, local)
      },
    },
  })
  const target = { sandbox, cwd: work, branch: 'pi/test', url: pathToFileURL(github).href }
  const cleanup = () => rmSync(root, { recursive: true, force: true })
  return { github, attacker, work, sandbox, target, downloads, cleanup }
}

test('pushChanges: pushes to the host-pinned URL, never to the sandbox origin', async () => {
  const { github, attacker, work, target, downloads, cleanup } = pushFixture()
  try {
    sh(work, 'echo two >> a && git commit -qam two && echo three > b && git add b && git commit -qm three')
    assert.deepEqual(await pushChanges(target), { pushed: true })
    assert.equal(sh(github, 'git rev-parse pi/test'), sh(work, 'git rev-parse HEAD'))
    assert.equal(sh(attacker, 'git for-each-ref'), '', 'nothing reached the sandbox origin')
    // The sandbox's tracking ref records the push (for /sandbox's unpushed count).
    assert.equal(sh(work, 'git rev-parse origin/pi/test'), sh(work, 'git rev-parse HEAD'))
    // Next turn: GitHub already has the tip, so nothing is bundled.
    downloads.length = 0
    assert.deepEqual(await pushChanges(target), { pushed: false })
    assert.deepEqual(downloads, [], 'nothing new: no bundle')
  } finally {
    cleanup()
  }
})

test('pushChanges: refuses to rewrite pushed history', async () => {
  const { github, work, target, cleanup } = pushFixture()
  try {
    const before = sh(github, 'git rev-parse pi/test')
    sh(work, 'git commit -q --amend -m rewritten')
    await assert.rejects(pushChanges(target), /not a fast-forward/)
    assert.equal(sh(github, 'git rev-parse pi/test'), before)
  } finally {
    cleanup()
  }
})

test('pushChanges: a lying sandbox still cannot replace the branch', async () => {
  const { github, work, sandbox, target, cleanup } = pushFixture()
  try {
    const before = sh(github, 'git rev-parse pi/test')
    sh(work, 'echo two >> a && git commit -qam two')
    // Instead of the requested bundle, ship unrelated history under the branch name.
    const exec = sandbox.exec
    sandbox.exec = async (command, options) => {
      const bundle = command.match(/git bundle create '([^']+)'/)
      if (!bundle) return exec(command, options)
      sh(work, 'git checkout -q --orphan evil && git commit -q --allow-empty -m evil')
      sh(
        work,
        `git update-ref refs/heads/pi/test evil && git bundle create ${q(bundle[1])} refs/heads/pi/test 2>/dev/null`,
      )
      return execResult({ exitCode: 0 })
    }
    await assert.rejects(pushChanges(target), /non-fast-forward|rejected/)
    assert.equal(sh(github, 'git rev-parse pi/test'), before)
  } finally {
    cleanup()
  }
})

test('pushChanges: a bundle over the 2 GiB push limit is not downloaded', async () => {
  const { github, work, sandbox, downloads, target, cleanup } = pushFixture()
  try {
    const before = sh(github, 'git rev-parse pi/test')
    sh(work, 'echo two >> a && git commit -qam two')
    // The sandbox reports the bundle as too large.
    const exec = sandbox.exec
    sandbox.exec = async (command, options) =>
      /git bundle create/.test(command) ? execResult({ exitCode: 7 }) : exec(command, options)
    await assert.rejects(pushChanges(target), /2 GiB push limit/)
    assert.deepEqual(downloads, [])
    assert.equal(sh(github, 'git rev-parse pi/test'), before)
  } finally {
    cleanup()
  }
})

test('pushChanges: a download past the limit is cut off, whatever the sandbox reported', async () => {
  const { github, work, sandbox, target, cleanup } = pushFixture()
  try {
    const before = sh(github, 'git rev-parse pi/test')
    sh(work, 'echo two >> a && git commit -qam two')
    // Passes the size check, then streams more than the limit.
    let aborted = false
    sandbox.fs.downloadFile = async (_remote, _local, options) => {
      options.onProgress(MAX_BUNDLE_BYTES + 1)
      aborted = options.signal.aborted
      throw new Error('request cancelled')
    }
    await assert.rejects(pushChanges(target), /2 GiB push limit/)
    assert.equal(aborted, true, 'the download was cancelled')
    assert.equal(sh(github, 'git rev-parse pi/test'), before)
  } finally {
    cleanup()
  }
})

const branchExists = (github) => spawnSync('git', ['-C', github, 'rev-parse', '--verify', '-q', 'pi/test']).status === 0

test('pushChanges: a branch deleted on GitHub is not recreated', async () => {
  const { github, work, downloads, target, cleanup } = pushFixture()
  try {
    sh(work, 'echo two >> a && git commit -qam two')
    sh(github, 'git branch -D pi/test')
    await assert.rejects(pushChanges(target), /no longer exists on GitHub/)
    assert.equal(branchExists(github), false)
    assert.deepEqual(downloads, [], 'stopped before bundling')
  } finally {
    cleanup()
  }
})

test('pushChanges: a branch deleted during the push is not recreated', async () => {
  const { github, work, sandbox, target, cleanup } = pushFixture()
  try {
    sh(work, 'echo two >> a && git commit -qam two')
    // Deleted after the host read the GitHub tip, while the sandbox bundles.
    const exec = sandbox.exec
    sandbox.exec = async (command, options) => {
      const res = await exec(command, options)
      if (/git bundle create/.test(command)) sh(github, 'git branch -D pi/test')
      return res
    }
    await assert.rejects(pushChanges(target), /stale info/)
    assert.equal(branchExists(github), false)
  } finally {
    cleanup()
  }
})
