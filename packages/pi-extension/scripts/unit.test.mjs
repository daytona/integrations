/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Offline unit tests: the lifecycle, recovery, tool, and preview logic against
 * fakes shaped like the Daytona v2 SDK, plus a contract check that the real
 * SDK still has every member the extension calls. No API key or network.
 *
 * Run: npm test
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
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
  for (const m of ['readBytes', 'writeText']) assert.ok(members(v2.FileSystemService).has(m), `fs.${m}`)
  for (const m of ['clone', 'status', 'push']) assert.ok(members(v2.GitService).has(m), `git.${m}`)
  for (const m of ['previewLink', 'expose']) assert.ok(members(v2.PortsService).has(m), `ports.${m}`)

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
    timeoutSeconds: 365 * 24 * 60 * 60,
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
  let searched
  const dt = fakeDaytona({
    async *searchIter(options) {
      searched = options
      yield* [live, orphan, unlabelled, deleted]
    },
  })
  await lifecycle.reapOrphans(dt, new Set(['live']))
  assert.deepEqual(searched, { labels: { 'created-by': 'pi-daytona' } })
  assert.deepEqual(
    orphan.calls.map((c) => c[0]),
    ['delete'],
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
  const results = [
    execResult({ exitCode: 3, output: 'out\nerr\n' }),
    execResult({ reason: 'timed_out', signal: 'KILL', output: 'partial' }),
    execResult({ reason: 'signaled', signal: 'KILL' }),
  ]
  const sandbox = fakeSandbox({
    async exec(_command, options) {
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
  assert.equal(lastOptions.executionTimeoutSeconds, 2, 'timeout rounded up to whole seconds')
  assert.match(out, /partial$/)

  assert.deepEqual(await ops.exec('kill -9 $$', '/x', { onData }), { exitCode: 137 })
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
    ['previewLink', 3000],
    ['expose', 8080, { public: true }],
  ])
})

test('previewText: a port already public has no token', async () => {
  const sandbox = fakeSandbox({ ports: { previewLink: async () => ({ url: 'https://u', token: '' }) } })
  const text = await previewText(sandbox, 3000, false)
  assert.match(text, /public/)
  assert.doesNotMatch(text, /Token/)
})
