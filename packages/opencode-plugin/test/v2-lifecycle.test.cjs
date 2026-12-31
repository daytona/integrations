const assert = require('node:assert/strict')
const test = require('node:test')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

process.env.DAYTONA_API_KEY = ''

const { setLogFilePath } = require('../.opencode/plugin/daytona/core/logger.js')
const {
  DaytonaSessionManager,
  parseIdleTimeoutMinutes,
} = require('../.opencode/plugin/daytona/core/session-manager.js')
const { ProjectDataStorage } = require('../.opencode/plugin/daytona/core/project-data-storage.js')
const { SessionGitManager } = require('../.opencode/plugin/daytona/git/session-git-manager.js')
const {
  ConflictError,
  InternalServerError,
  BadRequestError,
  ImageNotFoundError,
  QueueTimeoutError,
  RateLimitError,
  SandboxCreateConnectionError,
  SandboxCreateRequestTimeoutError,
  SandboxTerminalStateError,
} = require('@daytona/sdk/v2')
const { fakeSandbox, fakeClient, useFakeClient } = require('./fakes.cjs')

const WORKTREE = '/worktrees/a'

function setup(t, clientOptions, managerOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-v2-'))
  setLogFilePath(join(dir, 'plugin.log'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = fakeClient(clientOptions)
  useFakeClient(t, fake.client)
  const originalAllocate = SessionGitManager.allocateAndReserveBranchNumber
  SessionGitManager.allocateAndReserveBranchNumber = () => {
    throw new Error('no git repo in the test worktree')
  }
  t.after(() => {
    SessionGitManager.allocateAndReserveBranchNumber = originalAllocate
  })
  const manager = new DaytonaSessionManager('test-key', dir, managerOptions)
  return { dir, manager, calls: fake.calls, client: fake.client }
}

/** A session already mapped to `sandboxId` in storage, as after an OpenCode restart. */
function storeSession(dir, sessionId, sandboxId) {
  new ProjectDataStorage(dir).updateSession('project-a', WORKTREE, sessionId, sandboxId)
}

test('the idle timeout setting defaults to 30 minutes and accepts 0', () => {
  assert.equal(parseIdleTimeoutMinutes(undefined), 30)
  assert.equal(parseIdleTimeoutMinutes(' '), 30)
  assert.equal(parseIdleTimeoutMinutes('0'), 0)
  assert.equal(parseIdleTimeoutMinutes('90'), 90)
  assert.equal(parseIdleTimeoutMinutes('-1'), 30)
  assert.equal(parseIdleTimeoutMinutes('1.5'), 30)
  assert.equal(parseIdleTimeoutMinutes('soon'), 30)
})

test('an idle timeout of 0 creates a sandbox without the idle pause', async (t) => {
  const fake = fakeSandbox()
  const { manager, calls } = setup(t, { created: fake.sandbox }, { idleTimeoutMinutes: 0 })
  await manager.getSandbox('s-1', 'project-a', WORKTREE)
  const [, options] = calls.find((call) => call.method === 'create').args
  assert.deepEqual(options.lifecyclePolicy, { timeoutSeconds: 86400, onTimeout: 'stop', wakeOnRequest: true })
})

test('DAYTONA_IMAGE boots the named image and DAYTONA_SNAPSHOT restores a snapshot', async (t) => {
  const fromImage = setup(t, { created: fakeSandbox().sandbox }, { image: ' my-image ' })
  await fromImage.manager.getSandbox('s-1', 'project-a', WORKTREE)
  const create = fromImage.calls.find((call) => call.method === 'create')
  assert.equal(create.args[0], 'my-image')
  assert.equal(create.args[1].persistent, true)

  const fromSnapshot = setup(t, { created: fakeSandbox().sandbox }, { snapshot: 'my-snapshot' })
  await fromSnapshot.manager.getSandbox('s-2', 'project-a', WORKTREE)
  const restore = fromSnapshot.calls.find((call) => call.method === 'createFromSnapshot')
  assert.equal(restore.args[0], 'my-snapshot')
  // A snapshot carries its source's persistence; the create request must not set it.
  assert.equal('persistent' in restore.args[1], false)
  assert.equal(fromSnapshot.calls.some((call) => call.method === 'create'), false)

  const both = setup(t, { created: fakeSandbox().sandbox }, { image: 'a', snapshot: 'b' })
  await assert.rejects(both.manager.getSandbox('s-3', 'project-a', WORKTREE), /Set only one of DAYTONA_IMAGE and DAYTONA_SNAPSHOT/)
})

test('a transient create failure is retried with the same idempotency key', async (t) => {
  // A dropped connection or a timed-out request may have created the sandbox: replaying
  // the key returns it instead of making a second one.
  const failures = [
    new InternalServerError('bad gateway'),
    new SandboxCreateConnectionError('opencode-key', 'connection reset'),
    new SandboxCreateRequestTimeoutError('opencode-key'),
  ]
  for (const failure of failures) {
    const { manager, calls } = setup(t, {
      created: fakeSandbox().sandbox,
      failCreate: (attempt) => (attempt === 1 ? failure : undefined),
    })
    await manager.getSandbox('s-1', 'project-a', WORKTREE)
    const creates = calls.filter((call) => call.method === 'create')
    assert.equal(creates.length, 2, failure.constructor.name)
    assert.equal(creates[0].args[1].idempotencyKey, creates[1].args[1].idempotencyKey)
    assert.equal(calls.some((call) => call.method === 'delete'), false)
  }
})

test('a sandbox that fails during creation is deleted and creation retried with a new key', async (t) => {
  const { manager, calls } = setup(t, {
    created: fakeSandbox({ id: 'sbx_good' }).sandbox,
    failCreate: (attempt) =>
      attempt === 1 ? new SandboxTerminalStateError('sbx_failed', 'error', { operation: 'create' }) : undefined,
  })
  assert.equal((await manager.getSandbox('s-1', 'project-a', WORKTREE)).id, 'sbx_good')
  assert.deepEqual(calls.filter((call) => call.method === 'delete').map((call) => call.args[0]), ['sbx_failed'])
  const creates = calls.filter((call) => call.method === 'create')
  assert.equal(creates.length, 2)
  assert.notEqual(creates[0].args[1].idempotencyKey, creates[1].args[1].idempotencyKey)

  // Every attempt failing that way gives up after three, deleting each failed sandbox.
  const always = setup(t, {
    failCreate: (attempt) => new SandboxTerminalStateError(`sbx_failed_${attempt}`, 'error', { operation: 'create' }),
  })
  await assert.rejects(always.manager.getSandbox('s-2', 'project-a', WORKTREE), SandboxTerminalStateError)
  assert.deepEqual(always.calls.filter((call) => call.method === 'delete').map((call) => call.args[0]), [
    'sbx_failed_1',
    'sbx_failed_2',
    'sbx_failed_3',
  ])
})

test('a refused create is not retried and names the configured image', async (t) => {
  const { manager, calls } = setup(
    t,
    { failCreate: () => new ImageNotFoundError('image not found') },
    { image: 'missing-image' },
  )
  await assert.rejects(manager.getSandbox('s-1', 'project-a', WORKTREE), /image not found/)
  assert.equal(calls.filter((call) => call.method === 'create').length, 1)

  const badRequest = setup(t, { failCreate: () => new BadRequestError('nope') })
  await assert.rejects(badRequest.manager.getSandbox('s-2', 'project-a', WORKTREE), /nope/)
  assert.equal(badRequest.calls.filter((call) => call.method === 'create').length, 1)
})

test('a session without a stored mapping adopts the sandbox carrying its label', async (t) => {
  const labelled = fakeSandbox({ id: 'sbx_labelled' })
  const { manager, calls } = setup(t, {
    sandboxes: { sbx_labelled: labelled.sandbox },
    searchResults: [labelled.sandbox],
  })
  const sandbox = await manager.getSandbox('s-1', 'project-a', WORKTREE)
  assert.equal(sandbox.id, 'sbx_labelled')
  // The search hit is re-read by ID (search is eventually consistent) and never recreated.
  assert.deepEqual(calls.map((call) => call.method), ['search', 'get'])
})

test('reconnecting by stored ID resumes a paused sandbox and starts a stopped one', async (t) => {
  const paused = fakeSandbox({ id: 'sbx_paused', state: 'paused' })
  const stopped = fakeSandbox({ id: 'sbx_stopped', state: 'stopped' })
  const { dir, manager, calls } = setup(t, {
    sandboxes: { sbx_paused: paused.sandbox, sbx_stopped: stopped.sandbox },
  })
  storeSession(dir, 's-paused', 'sbx_paused')
  storeSession(dir, 's-stopped', 'sbx_stopped')

  assert.equal((await manager.getSandbox('s-paused', 'project-a', WORKTREE)).id, 'sbx_paused')
  assert.equal((await manager.getSandbox('s-stopped', 'project-a', WORKTREE)).id, 'sbx_stopped')

  assert.deepEqual(calls.map((call) => call.method), ['get', 'get'], 'stored IDs need no search or create')
  // resume (not start) keeps a paused sandbox's memory and background processes.
  assert.deepEqual(paused.calls.map((call) => call.method).filter((m) => m !== 'exec'), ['refreshData', 'resume', 'fs.mkdir'])
  assert.deepEqual(stopped.calls.map((call) => call.method).filter((m) => m !== 'exec'), ['refreshData', 'start', 'fs.mkdir'])
})

test('a lagging state read that makes resume conflict is read again', async (t) => {
  let reads = 0
  const sandbox = fakeSandbox({
    id: 'sbx_lag',
    state: 'paused',
    onTransition(method) {
      if (method === 'refreshData') return ++reads === 1 ? 'paused' : 'started'
      if (method === 'resume') return new ConflictError('sandbox is already running')
      return undefined
    },
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_lag: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_lag')

  assert.equal((await manager.getSandbox('s-1', 'project-a', WORKTREE)).id, 'sbx_lag')
  assert.deepEqual(
    sandbox.calls.map((call) => call.method).filter((m) => m === 'refreshData' || m === 'resume'),
    ['refreshData', 'resume', 'refreshData'],
  )
})

test('a start already waiting for capacity is waited for, not requested again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  const sandbox = fakeSandbox({
    id: 'sbx_queued',
    state: 'stopped',
    startPending: true,
    onTransition(method) {
      if (method !== 'refreshData' || ++reads < 3) {
        return reads === 2 ? new InternalServerError('try later') : undefined
      }
      sandbox.setStartPending(false)
      return 'started'
    },
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_queued: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_queued')

  const pending = manager.getSandbox('s-1', 'project-a', WORKTREE)
  for (let turn = 0; reads < 3 && turn < 100; turn++) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(2_000)
  }
  assert.equal(reads, 3)
  assert.equal((await pending).id, 'sbx_queued')
  assert.ok(!sandbox.calls.some((call) => call.method === 'start' || call.method === 'resume'))
})

test('a throttled or failed read is repeated, waiting as long as Daytona asks up to a cap', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const begin = Date.now()
  const at = []
  const sandbox = fakeSandbox({
    id: 'sbx_throttled',
    state: 'started',
    timeoutAt: new Date(begin + 86_400_000).toISOString(),
    onTransition(method) {
      if (method !== 'refreshData') return undefined
      at.push((Date.now() - begin) / 1000)
      if (at.length === 1) return new InternalServerError('bad gateway')
      if (at.length === 2) {
        return new RateLimitError('slow down', { statusCode: 429, code: 'RATE_LIMITED', retryAfterSeconds: 60 })
      }
      return undefined
    },
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_throttled: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_throttled')

  const pending = manager.getSandbox('s-1', 'project-a', WORKTREE)
  for (let turn = 0; at.length < 3 && turn < 100; turn++) {
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(1_000)
  }
  assert.equal((await pending).id, 'sbx_throttled')
  assert.deepEqual(at, [0, 2, 12])
})

test('a start that finds no capacity in time is reported, not requested again', async (t) => {
  const sandbox = fakeSandbox({
    id: 'sbx_full',
    state: 'stopped',
    onTransition: (method) =>
      method === 'start' ? new QueueTimeoutError('sbx_full', 'stopped', { operation: 'start' }) : undefined,
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_full: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_full')

  await assert.rejects(manager.getSandbox('s-1', 'project-a', WORKTREE), /timed out in the queue/)
  assert.equal(sandbox.calls.filter((call) => call.method === 'start').length, 1)
})

test('a transitioning sandbox is waited on before it is used', async (t) => {
  const sandbox = fakeSandbox({
    id: 'sbx_starting',
    state: 'pausing',
    onTransition: (method) => (method === 'wait' ? 'paused' : undefined),
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_starting: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_starting')

  await manager.getSandbox('s-1', 'project-a', WORKTREE)
  const methods = sandbox.calls.map((call) => call.method).filter((m) => ['refreshData', 'wait', 'resume'].includes(m))
  assert.deepEqual(methods, ['refreshData', 'wait', 'resume'])
  assert.deepEqual(sandbox.calls.find((call) => call.method === 'wait').args, [
    { until: ['started', 'paused', 'stopped'], timeoutSeconds: 300 },
  ])
})

test('the state the event stream reports wins over a lagging API read', async (t) => {
  // Right after a resume, API reads can still say `creating` while the events stream
  // (which wait() follows) already reports `started`.
  const sandbox = fakeSandbox({
    id: 'sbx_lagging',
    state: 'creating',
    onTransition: (method) => (method === 'refreshData' ? 'creating' : method === 'wait' ? 'started' : undefined),
  })
  const { dir, manager } = setup(t, { sandboxes: { sbx_lagging: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_lagging')

  assert.equal((await manager.getSandbox('s-1', 'project-a', WORKTREE)).id, 'sbx_lagging')
  const methods = sandbox.calls.map((call) => call.method).filter((m) => ['refreshData', 'wait', 'resume', 'start'].includes(m))
  assert.deepEqual(methods, ['refreshData', 'wait'])
})

test('a sandbox destroyed while the plugin waits for it is replaced', async (t) => {
  const destroyed = fakeSandbox({
    id: 'sbx_vanishing',
    state: 'stopping',
    onTransition: (method) => (method === 'wait' ? 'destroyed' : undefined),
  })
  const replacement = fakeSandbox({ id: 'sbx_replacement' })
  const { dir, manager } = setup(t, { sandboxes: { sbx_vanishing: destroyed.sandbox }, created: replacement.sandbox })
  storeSession(dir, 's-1', 'sbx_vanishing')

  assert.equal((await manager.getSandbox('s-1', 'project-a', WORKTREE)).id, 'sbx_replacement')
})

test('a stored sandbox that is gone is replaced', async (t) => {
  const destroyed = fakeSandbox({ id: 'sbx_destroyed', state: 'destroyed' })
  const replacement = fakeSandbox({ id: 'sbx_replacement' })
  const { dir, manager, calls } = setup(t, {
    sandboxes: { sbx_destroyed: destroyed.sandbox },
    created: replacement.sandbox,
  })
  storeSession(dir, 's-destroyed', 'sbx_destroyed')
  storeSession(dir, 's-missing', 'sbx_missing')

  assert.equal((await manager.getSandbox('s-destroyed', 'project-a', WORKTREE)).id, 'sbx_replacement')
  assert.equal((await manager.getSandbox('s-missing', 'project-a', WORKTREE)).id, 'sbx_replacement')
  assert.equal(calls.filter((call) => call.method === 'create').length, 2)
})

test('a transient reconnect error keeps the mapping', async (t) => {
  const { dir, manager, client } = setup(t, {})
  storeSession(dir, 's-1', 'sbx_flaky')
  client.get = async () => {
    throw new InternalServerError('try again')
  }

  await assert.rejects(manager.getSandbox('s-1', 'project-a', WORKTREE), /try again/)
  assert.equal(new ProjectDataStorage(dir).findSession('s-1', 'project-a').session.sandboxId, 'sbx_flaky')
})

test('a sandbox in use gets its lifetime re-anchored when half of it is spent', async (t) => {
  const sandbox = fakeSandbox({ id: 'sbx_old', timeoutAt: new Date(Date.now() + 3_600_000).toISOString() })
  const { dir, manager } = setup(t, { sandboxes: { sbx_old: sandbox.sandbox } })
  storeSession(dir, 's-1', 'sbx_old')

  await manager.getSandbox('s-1', 'project-a', WORKTREE)
  await manager.getSandbox('s-1', 'project-a', WORKTREE)
  const updates = sandbox.calls.filter((call) => call.method === 'updateLifecyclePolicy')
  assert.deepEqual(updates, [{ method: 'updateLifecyclePolicy', args: [{ timeoutSeconds: 86400 }] }])

  // A fresh deadline needs no update.
  const fresh = fakeSandbox({ id: 'sbx_fresh' })
  const second = setup(t, { sandboxes: { sbx_fresh: fresh.sandbox } })
  storeSession(second.dir, 's-2', 'sbx_fresh')
  await second.manager.getSandbox('s-2', 'project-a', WORKTREE)
  assert.equal(fresh.calls.some((call) => call.method === 'updateLifecyclePolicy'), false)
})

test('the workspace is resolved from $HOME once per sandbox', async (t) => {
  const sandbox = fakeSandbox({ id: 'sbx_home', home: '/home/dev' })
  const { manager } = setup(t, { created: sandbox.sandbox })

  const first = await manager.getWorkspace('s-1', 'project-a', WORKTREE)
  const second = await manager.getWorkspace('s-1', 'project-a', WORKTREE)
  assert.deepEqual({ home: first.home, repoPath: first.repoPath }, { home: '/home/dev', repoPath: '/home/dev/project' })
  assert.equal(second.repoPath, '/home/dev/project')
  assert.equal(sandbox.calls.filter((call) => call.method === 'exec').length, 1)
  assert.equal(manager.knownRepoPath('s-1'), '/home/dev/project')
  assert.equal(manager.knownRepoPath('other'), undefined)
})

test('deleting a session resumes a paused sandbox for the final sync, then deletes it', async (t) => {
  const sandbox = fakeSandbox({ id: 'sbx_del', state: 'paused' })
  const { dir, manager } = setup(t, { sandboxes: { sbx_del: sandbox.sandbox } })
  new ProjectDataStorage(dir).updateSession('project-a', WORKTREE, 's-1', 'sbx_del', 3)
  const original = SessionGitManager.prototype.autoCommitAndPull
  const originalHasRepo = SessionGitManager.prototype.hasLocalRepo
  const synced = []
  SessionGitManager.prototype.autoCommitAndPull = async function () {
    synced.push(this.repoPath)
    return true
  }
  SessionGitManager.prototype.hasLocalRepo = () => true
  t.after(() => {
    SessionGitManager.prototype.autoCommitAndPull = original
    SessionGitManager.prototype.hasLocalRepo = originalHasRepo
  })

  assert.equal(await manager.deleteSandbox('s-1', 'project-a'), true)
  assert.deepEqual(synced, ['/root/project'])
  const methods = sandbox.calls.map((call) => call.method)
  assert.ok(methods.indexOf('resume') < methods.indexOf('delete'))
  assert.equal(new ProjectDataStorage(dir).findSession('s-1', 'project-a'), undefined)
})

test('deleting a session with a stopped sandbox deletes it without starting it', async (t) => {
  const sandbox = fakeSandbox({ id: 'sbx_stopped', state: 'stopped' })
  const { dir, manager } = setup(t, { sandboxes: { sbx_stopped: sandbox.sandbox } })
  new ProjectDataStorage(dir).updateSession('project-a', WORKTREE, 's-1', 'sbx_stopped', 3)

  assert.equal(await manager.deleteSandbox('s-1', 'project-a'), true)
  assert.deepEqual(sandbox.calls.map((call) => call.method), ['refreshData', 'delete'])
})
