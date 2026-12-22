const assert = require('node:assert/strict')
const test = require('node:test')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

process.env.DAYTONA_API_KEY = ''
process.env.DAYTONA_SSH_AUTO_PIN = 'false'

const plugin = require('../.opencode/plugin/index.js').default
const {
  eventHandlers,
} = require('../.opencode/plugin/daytona/plugins/session-events.js')
const {
  SessionGitManager,
} = require('../.opencode/plugin/daytona/git/session-git-manager.js')
const {
  DaytonaSessionManager,
} = require('../.opencode/plugin/daytona/core/session-manager.js')
const {
  ProjectDataStorage,
} = require('../.opencode/plugin/daytona/core/project-data-storage.js')
const {
  DaytonaSandboxGitManager,
} = require('../.opencode/plugin/daytona/git/sandbox-git-manager.js')
const { ProcessStartFailedError } = require('@daytona/sdk/v2')
const { fakeSandbox, fakeClient, useFakeClient } = require('./fakes.cjs')

const REPO_PATH = '/root/project'
const WORKSPACE = { home: '/root', repoPath: REPO_PATH }

/**
 * A setup context whose event stream stays open until the plugin aborts it, so
 * cleanup() can be observed waiting on an in-flight handler.
 */
function setupCtx({ events = [] } = {}) {
  const tools = []
  const hooks = []
  const subscriptions = []
  const ctx = {
    location: {
      directory: process.cwd(),
      project: { id: 'test-project' },
    },
    tool: {
      async transform(callback) {
        callback({ add: (tool) => tools.push(tool) })
      },
    },
    session: {
      async hook(name, callback) {
        hooks.push({ name, callback })
      },
    },
    event: {
      async *subscribe(options) {
        subscriptions.push(options)
        for (const event of events) yield event
        await new Promise((resolve) => {
          if (options.signal.aborted) return resolve()
          options.signal.addEventListener('abort', resolve, { once: true })
        })
      },
    },
  }
  return { ctx, tools, hooks, subscriptions }
}

/**
 * Run plugin.setup with globalThis.fetch stubbed to reject, so no test can reach the
 * network. Restores fetch when the test finishes.
 */
async function setupPlugin(t, options = {}) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('network access is disabled in tests')
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })
  const parts = setupCtx(options)
  const cleanup = await plugin.setup(parts.ctx)
  return { ...parts, cleanup }
}

/** All methods used by the event handler, so a mock cannot pass by crashing. */
function makeManager(overrides = {}) {
  return {
    repoPath: REPO_PATH,
    isSessionDeleting: () => false,
    hasSandbox: () => false,
    hasSandboxForWorktree: () => false,
    async deleteSandbox() {
      return true
    },
    async getSandbox() {
      return { id: 'sandbox-1' }
    },
    async workspaceFor() {
      return WORKSPACE
    },
    getBranchNumberForSandbox: () => 1,
    recordGitReturn() {},
    ...overrides,
  }
}

/** Route every tool's sandbox lookup to `sandbox` for the duration of the test. */
function useWorkspace(t, sandbox, calls = []) {
  const original = DaytonaSessionManager.prototype.getWorkspace
  DaytonaSessionManager.prototype.getWorkspace = async (sessionId, projectId, worktree) => {
    calls.push({ sessionId, projectId, worktree })
    return { sandbox, ...WORKSPACE }
  }
  t.after(() => {
    DaytonaSessionManager.prototype.getWorkspace = original
  })
  return calls
}

test('exports an OpenCode V2 plugin definition', () => {
  assert.equal(plugin.id, 'daytona')
  assert.equal(typeof plugin.setup, 'function')
  assert.equal(plugin.setup.length, 1)
  assert.equal(plugin.effect, undefined)
})

test('registers sandbox tools and session hooks during setup', async (t) => {
  const { tools, hooks, subscriptions, cleanup } = await setupPlugin(t)

  assert.deepEqual(tools.map((tool) => tool.name), [
    'shell', 'read', 'write', 'edit', 'multiedit', 'patch', 'ls', 'glob', 'grep', 'getPreviewURL', 'gitSync',
  ])
  // Code Mode is on by default and only exposes tools with codemode: false.
  assert.deepEqual(
    tools.map((tool) => [tool.name, tool.options]),
    [
      ['shell', { codemode: false }],
      ['read', { codemode: false }],
      ['write', { codemode: false, permission: 'edit' }],
      ['edit', { codemode: false, permission: 'edit' }],
      ['multiedit', { codemode: false, permission: 'edit' }],
      ['patch', { codemode: false, permission: 'edit' }],
      ['ls', { codemode: false }],
      ['glob', { codemode: false }],
      ['grep', { codemode: false }],
      ['getPreviewURL', { codemode: false }],
      ['gitSync', { codemode: false, permission: 'edit' }],
    ],
  )
  assert.deepEqual(
    hooks.map((hook) => hook.name),
    ['context'],
  )

  const context = { sessionID: 'unknown-session', system: [] }
  hooks[0].callback(context)
  assert.equal(context.system.length, 1)
  assert.equal(context.system[0].type, 'text')
  assert.match(context.system[0].text, /## Daytona Sandbox Integration/)
  // Before the session's sandbox is known, the prompt names the path relative to home.
  assert.match(context.system[0].text, /~\/project, in the sandbox user's home directory \(\/root\/project/)
  assert.match(context.system[0].text, /listen on 0\.0\.0\.0/)

  assert.deepEqual(subscriptions[0].types, [
    'session.deleted',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
  ])
  assert.equal(typeof cleanup, 'function')

  await cleanup()
})

test('wraps tool execution with the session ID and structured content', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox({ onExec: () => ({ output: 'daytona-ok\n', stdout: 'daytona-ok\n' }) })
  const calls = useWorkspace(t, fake.sandbox)

  const result = await tools.find((tool) => tool.name === 'shell').execute(
    { command: 'echo daytona-ok' },
    { sessionID: 'session-1' },
  )

  assert.deepEqual(result, { content: 'Exit code: 0\ndaytona-ok\n' })
  assert.deepEqual(calls, [{ sessionId: 'session-1', projectId: 'test-project', worktree: process.cwd() }])
  assert.deepEqual(fake.calls, [
    { method: 'exec', args: ['echo daytona-ok', { cwd: REPO_PATH, executionTimeoutSeconds: 120 }] },
  ])
  await cleanup()
})

test('shell tool forwards workdir and timeout to the sandbox', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox()
  useWorkspace(t, fake.sandbox)
  const shell = tools.find((tool) => tool.name === 'shell')

  await shell.execute({ command: 'pwd', workdir: 'src', timeout: 5000 }, { sessionID: 's-1' })
  // timeout 0 means no deadline, as in the built-in shell.
  await shell.execute({ command: 'pwd', workdir: '/tmp', timeout: 0 }, { sessionID: 's-1' })
  await shell.execute({ command: 'pwd', workdir: "~/w'o rk" }, { sessionID: 's-1' })

  assert.deepEqual(fake.calls, [
    { method: 'exec', args: ['pwd', { cwd: `${REPO_PATH}/src`, executionTimeoutSeconds: 5 }] },
    { method: 'exec', args: ['pwd', { cwd: '/tmp' }] },
    // The workdir is an API field, not shell text, so quotes and spaces need no escaping.
    { method: 'exec', args: ['pwd', { cwd: "/root/w'o rk", executionTimeoutSeconds: 120 }] },
  ])
  await cleanup()
})

test('shell tool reports a command killed at its timeout', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox({
    onExec: () => ({ reason: 'timed_out', exitCode: undefined, signal: 'KILL', output: 'before\n' }),
  })
  useWorkspace(t, fake.sandbox)

  const result = await tools.find((tool) => tool.name === 'shell').execute(
    { command: 'echo before; sleep 10', timeout: 2000 },
    { sessionID: 's-1' },
  )

  assert.deepEqual(result, { content: 'Command timed out after 2s and was killed.\nbefore\n' })
  await cleanup()
})

test('background shell commands start a process and report its first output', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox({
    background: { reason: 'timed_out', logs: 'starting\nloading config\nServing HTTP on 0.0.0.0 port 8000\n' },
  })
  useWorkspace(t, fake.sandbox)

  const result = await tools.find((tool) => tool.name === 'shell').execute(
    { command: 'python3 -m http.server 8000', workdir: '/work dir', timeout: 5000, background: true },
    { sessionID: 's-1' },
  )

  // Output spanning several log pages is collected in full.
  assert.deepEqual(result, {
    content:
      'Command started in background (process id: p_background).\nOutput so far:\nstarting\nloading config\nServing HTTP on 0.0.0.0 port 8000',
  })
  // An explicit timeout must not become a deadline for a background command.
  assert.deepEqual(fake.calls, [
    { method: 'process.start', args: ['python3 -m http.server 8000', { cwd: '/work dir', tag: 'opencode' }] },
    { method: 'handle.wait', args: [{ timeoutSeconds: 2 }] },
  ])
  await cleanup()
})

test('a background command that exits at once reports its exit code and output', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox({ background: { reason: 'exited', exitCode: 127, logs: 'nope: command not found\n' } })
  useWorkspace(t, fake.sandbox)

  const result = await tools.find((tool) => tool.name === 'shell').execute(
    { command: 'nope', background: true },
    { sessionID: 's-1' },
  )

  assert.deepEqual(result, { content: 'Background command ended within 2s (exit code 127).\nnope: command not found' })
  await cleanup()
})

test('shell commands fail when the workdir does not exist', async (t) => {
  const { tools, cleanup } = await setupPlugin(t)
  const fake = fakeSandbox()
  fake.sandbox.process.start = async () => {
    throw new ProcessStartFailedError('cwd "/missing" does not exist')
  }
  useWorkspace(t, fake.sandbox)

  await assert.rejects(
    tools.find((tool) => tool.name === 'shell').execute(
      { command: 'pwd', workdir: '/missing', background: true },
      { sessionID: 's-1' },
    ),
    /cwd "\/missing" does not exist/,
  )
  await cleanup()
})

test('ignores session events from other locations', async () => {
  const calls = []
  const manager = makeManager({
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
    async getSandbox(sessionId, projectId, worktree) {
      calls.push({ method: 'getSandbox', sessionId, projectId, worktree })
      throw new Error('unexpected getSandbox call')
    },
    hasSandboxForWorktree() {
      throw new Error('unexpected hasSandboxForWorktree call')
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.deleted',
    location: { directory: '/worktrees/b' },
    data: { sessionID: 'session-b' },
  })
  await handler({
    type: 'session.execution.succeeded',
    location: { directory: '/worktrees/b' },
    data: { sessionID: 'session-b' },
  })

  assert.deepEqual(calls, [])
})

test('ignores locationless events for sessions unknown to this project', async () => {
  const calls = []
  const manager = makeManager({
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
    hasSandbox(sessionId, projectId) {
      calls.push({ method: 'hasSandbox', sessionId, projectId })
      return false
    },
    hasSandboxForWorktree(sessionId, projectId, worktree) {
      calls.push({ method: 'hasSandboxForWorktree', sessionId, projectId, worktree })
      return false
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.deleted',
    data: { sessionID: 'session-elsewhere' },
  })
  await handler({
    type: 'session.execution.succeeded',
    data: { sessionID: 'session-elsewhere' },
  })

  // Deletes route on any known mapping; execution syncs require the worktree match.
  assert.deepEqual(calls, [
    { method: 'hasSandbox', sessionId: 'session-elsewhere', projectId: 'project-a' },
    { method: 'hasSandboxForWorktree', sessionId: 'session-elsewhere', projectId: 'project-a', worktree: '/worktrees/a' },
  ])
})

test('handles a locationless delete for a legacy session without a per-session worktree', async () => {
  const calls = []
  const manager = makeManager({
    hasSandbox(sessionId, projectId) {
      calls.push({ method: 'hasSandbox', sessionId, projectId })
      return true
    },
    hasSandboxForWorktree() {
      throw new Error('legacy delete must not require a per-session worktree')
    },
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.deleted',
    data: { sessionID: 'legacy-session' },
  })

  assert.deepEqual(calls, [
    { method: 'hasSandbox', sessionId: 'legacy-session', projectId: 'project-a' },
    { method: 'deleteSandbox', sessionId: 'legacy-session', projectId: 'project-a' },
  ])
})

test('syncs a locationless execution event for a session in this worktree', async (t) => {
  const calls = []
  const manager = makeManager({
    isSessionDeleting: () => false,
    hasSandbox() {
      throw new Error('execution syncs must not route on the broad mapping check')
    },
    hasSandboxForWorktree(sessionId, projectId, worktree) {
      calls.push({ method: 'hasSandboxForWorktree', sessionId, projectId, worktree })
      return true
    },
    async getSandbox(sessionId, projectId, worktree) {
      calls.push({ method: 'getSandbox', sessionId, projectId, worktree })
      return { id: 'sandbox-1' }
    },
    getBranchNumberForSandbox: () => 1,
    recordGitReturn(sessionId, state, message, projectId) {
      calls.push({ method: 'recordGitReturn', sessionId, state, message, projectId })
    },
  })
  const original = SessionGitManager.prototype.autoCommitAndPull
  SessionGitManager.prototype.autoCommitAndPull = async () => {
    calls.push({ method: 'autoCommitAndPull' })
    return true
  }
  t.after(() => {
    SessionGitManager.prototype.autoCommitAndPull = original
  })

  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')
  await handler({
    type: 'session.execution.succeeded',
    data: { sessionID: 'session-a' },
  })

  assert.deepEqual(calls, [
    { method: 'hasSandboxForWorktree', sessionId: 'session-a', projectId: 'project-a', worktree: '/worktrees/a' },
    { method: 'getSandbox', sessionId: 'session-a', projectId: 'project-a', worktree: '/worktrees/a' },
    { method: 'autoCommitAndPull' },
    {
      method: 'recordGitReturn',
      sessionId: 'session-a',
      state: 'synced',
      message: 'changes pulled into the local repository',
      projectId: 'project-a',
    },
  ])
})

test('handles session events for its own location', async () => {
  const calls = []
  const manager = makeManager({
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
    hasSandbox() {
      throw new Error('unexpected hasSandbox call')
    },
    hasSandboxForWorktree() {
      throw new Error('unexpected hasSandboxForWorktree call')
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.deleted',
    location: { directory: '/worktrees/a' },
    data: { sessionID: 'session-a' },
  })

  assert.deepEqual(calls, [
    { method: 'deleteSandbox', sessionId: 'session-a', projectId: 'project-a' },
  ])
})

test('rethrows a failed sandbox delete', async () => {
  const calls = []
  const manager = makeManager({
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      throw new Error('delete refused')
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await assert.rejects(
    handler({
      type: 'session.deleted',
      location: { directory: '/worktrees/a' },
      data: { sessionID: 'session-a' },
    }),
    /delete refused/,
  )
  assert.equal(calls.length, 1)
})

test('handles every terminal execution event as an idle sync', async (t) => {
  const calls = []
  const manager = makeManager({
    repoPath: REPO_PATH,
    isSessionDeleting() {
      return false
    },
    async getSandbox(sessionId, projectId, worktree) {
      calls.push({ method: 'getSandbox', sessionId, projectId, worktree })
      return { id: 'sandbox-1' }
    },
    getBranchNumberForSandbox(projectId, sandboxId) {
      calls.push({ method: 'getBranchNumberForSandbox', projectId, sandboxId })
      return 1
    },
    recordGitReturn(sessionId, state, message, projectId) {
      calls.push({ method: 'recordGitReturn', sessionId, state, message, projectId })
    },
  })
  const original = SessionGitManager.prototype.autoCommitAndPull
  SessionGitManager.prototype.autoCommitAndPull = async () => {
    calls.push({ method: 'autoCommitAndPull' })
    return true
  }
  t.after(() => {
    SessionGitManager.prototype.autoCommitAndPull = original
  })

  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')
  for (const type of [
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
  ]) {
    await handler({
      type,
      location: { directory: '/worktrees/a' },
      data: { sessionID: 'session-a' },
    })
  }

  assert.deepEqual(
    calls.filter((call) => call.method === 'getSandbox'),
    [
      { method: 'getSandbox', sessionId: 'session-a', projectId: 'project-a', worktree: '/worktrees/a' },
      { method: 'getSandbox', sessionId: 'session-a', projectId: 'project-a', worktree: '/worktrees/a' },
      { method: 'getSandbox', sessionId: 'session-a', projectId: 'project-a', worktree: '/worktrees/a' },
    ],
  )
  assert.deepEqual(
    calls.filter((call) => call.method === 'autoCommitAndPull'),
    [
      { method: 'autoCommitAndPull' },
      { method: 'autoCommitAndPull' },
      { method: 'autoCommitAndPull' },
    ],
  )
  assert.deepEqual(
    calls.filter((call) => call.method === 'recordGitReturn'),
    [
      {
        method: 'recordGitReturn',
        sessionId: 'session-a',
        state: 'synced',
        message: 'changes pulled into the local repository',
        projectId: 'project-a',
      },
      {
        method: 'recordGitReturn',
        sessionId: 'session-a',
        state: 'synced',
        message: 'changes pulled into the local repository',
        projectId: 'project-a',
      },
      {
        method: 'recordGitReturn',
        sessionId: 'session-a',
        state: 'synced',
        message: 'changes pulled into the local repository',
        projectId: 'project-a',
      },
    ],
  )
})

test('records a failed git sync', async (t) => {
  const calls = []
  const manager = makeManager({
    isSessionDeleting: () => false,
    async getSandbox() {
      return { id: 'sandbox-1' }
    },
    getBranchNumberForSandbox: () => 1,
    recordGitReturn(sessionId, state, message, projectId) {
      calls.push({ sessionId, state, message, projectId })
    },
  })
  const original = SessionGitManager.prototype.autoCommitAndPull
  SessionGitManager.prototype.autoCommitAndPull = async () => {
    throw new Error('pull refused')
  }
  t.after(() => {
    SessionGitManager.prototype.autoCommitAndPull = original
  })

  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')
  await handler({
    type: 'session.execution.succeeded',
    location: { directory: '/worktrees/a' },
    data: { sessionID: 'session-a' },
  })

  assert.deepEqual(calls, [
    { sessionId: 'session-a', state: 'failed', message: 'pull refused', projectId: 'project-a' },
  ])
})

test('skips the sync while the session is being deleted', async () => {
  const calls = []
  const manager = makeManager({
    isSessionDeleting() {
      return true
    },
    async getSandbox() {
      calls.push({ method: 'getSandbox' })
      throw new Error('unexpected getSandbox call')
    },
    recordGitReturn(sessionId, state, message, projectId) {
      calls.push({ method: 'recordGitReturn', sessionId, state, message, projectId })
    },
  })
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.execution.succeeded',
    location: { directory: '/worktrees/a' },
    data: { sessionID: 'session-a' },
  })

  // The deletion tombstone short-circuits before getSandbox, so no sandbox is
  // resurrected and no git-return record is written for a session that is going away.
  assert.deepEqual(calls, [])
})

test('a failing event handler does not stop later events', async (t) => {
  const seen = []
  const original = DaytonaSessionManager.prototype.deleteSandbox
  DaytonaSessionManager.prototype.deleteSandbox = async (sessionId) => {
    seen.push(sessionId)
    if (sessionId === 'bad') throw new Error('handler failed')
    return true
  }
  t.after(() => {
    DaytonaSessionManager.prototype.deleteSandbox = original
  })

  const events = ['bad', 'good'].map((id) => ({
    type: 'session.deleted',
    location: { directory: process.cwd() },
    data: { sessionID: id },
  }))
  const { cleanup } = await setupPlugin(t, { events })
  await cleanup()

  assert.deepEqual(seen, ['bad', 'good'])
})

test('shutdown aborts the stream and waits for in-flight handlers', async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const seen = []
  const original = DaytonaSessionManager.prototype.deleteSandbox
  DaytonaSessionManager.prototype.deleteSandbox = async (sessionId) => {
    seen.push(sessionId)
    await gate
    return true
  }
  t.after(() => {
    DaytonaSessionManager.prototype.deleteSandbox = original
  })

  const events = [{
    type: 'session.deleted',
    location: { directory: process.cwd() },
    data: { sessionID: 'in-flight' },
  }]
  const { subscriptions, cleanup } = await setupPlugin(t, { events })

  let finished = false
  const cleanupPromise = Promise.resolve(cleanup()).then(() => {
    finished = true
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(subscriptions[0].signal.aborted, true)
  assert.equal(finished, false, 'cleanup must wait for the in-flight handler')
  assert.deepEqual(seen, ['in-flight'])

  release()
  await cleanupPromise
  assert.equal(finished, true)
})

test('shutdown records pending syncs as failed when the drain deadline expires', async (t) => {
  const recorded = []
  const originalWait = SessionGitManager.waitForAllPendingSyncs
  const originalPending = SessionGitManager.pendingSessionIds
  const originalRecord = DaytonaSessionManager.prototype.recordGitReturn
  SessionGitManager.waitForAllPendingSyncs = async () => false
  SessionGitManager.pendingSessionIds = () => ['stalled-session']
  DaytonaSessionManager.prototype.recordGitReturn = (sessionId, state, message, projectId) => {
    recorded.push({ sessionId, state, message, projectId })
  }
  t.after(() => {
    SessionGitManager.waitForAllPendingSyncs = originalWait
    SessionGitManager.pendingSessionIds = originalPending
    DaytonaSessionManager.prototype.recordGitReturn = originalRecord
  })

  const { cleanup } = await setupPlugin(t)
  await cleanup()

  assert.deepEqual(recorded, [
    {
      sessionId: 'stalled-session',
      state: 'failed',
      message: 'shutdown proceeded before the sync completed',
      projectId: undefined,
    },
  ])
})

test('the locationless fallback is scoped to the stored worktree', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-opencode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const storage = new ProjectDataStorage(dir)
  storage.save('project-a', {
    projectId: 'project-a',
    worktree: '/worktrees/a',
    sessions: {
      'session-a': {
        sandboxId: 'sandbox-1',
        worktree: '/worktrees/b',
        created: 0,
        lastAccessed: 0,
      },
      'legacy-session': {
        sandboxId: 'sandbox-2',
        created: 0,
        lastAccessed: 0,
      },
    },
  })
  const manager = new DaytonaSessionManager('', dir)

  // A session can be stored under one project but belong to a different worktree.
  assert.equal(manager.hasSandboxForWorktree('session-a', 'project-a', '/worktrees/b'), true)
  assert.equal(manager.hasSandboxForWorktree('session-a', 'project-a', '/worktrees/a'), false)
  assert.equal(manager.hasSandboxForWorktree('session-a', 'other-project', '/worktrees/b'), true)
  // Legacy records only have the unreliable project-level worktree; never route on them.
  assert.equal(manager.hasSandboxForWorktree('legacy-session', 'project-a', '/worktrees/a'), false)
  assert.equal(manager.hasSandboxForWorktree('unknown', 'project-a', '/worktrees/b'), false)
  // The pre-existing global check is deliberately broader.
  assert.equal(manager.hasSandbox('session-a', 'project-a'), true)
})

test('a locationless delete routes while the initial sandbox creation is in flight', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-opencode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const manager = new DaytonaSessionManager('', dir)
  // TS-private, but a plain property at runtime: simulate getSandbox mid-create(),
  // before updateSession has persisted the mapping.
  manager.pendingCreations.set('creating-session', { worktree: '/worktrees/a', promise: new Promise(() => {}) })

  assert.equal(manager.hasSandboxForWorktree('creating-session', 'project-a', '/worktrees/a'), true)
  assert.equal(manager.hasSandboxForWorktree('creating-session', 'project-a', '/worktrees/b'), false)
  // The broad delete check also sees the in-flight creation, so a concurrent
  // locationless session.deleted is not skipped.
  assert.equal(manager.hasSandbox('creating-session', 'project-a'), true)

  manager.pendingCreations.delete('creating-session')
  assert.equal(manager.hasSandboxForWorktree('creating-session', 'project-a', '/worktrees/a'), false)
})

test('sandbox creation makes a persistent sandbox with a lifetime and an idle pause', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-opencode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fake = fakeSandbox({ id: 'sbx_new' })
  const { client, calls } = fakeClient({ created: fake.sandbox })
  useFakeClient(t, client)
  const originalAllocate = SessionGitManager.allocateAndReserveBranchNumber
  SessionGitManager.allocateAndReserveBranchNumber = () => {
    throw new Error('no git repo in the test worktree')
  }
  t.after(() => {
    SessionGitManager.allocateAndReserveBranchNumber = originalAllocate
  })

  const manager = new DaytonaSessionManager('test-key', dir)
  const sandbox = await manager.getSandbox('session-new', 'project-a', join(dir, 'worktree'))

  assert.equal(sandbox.id, 'sbx_new')
  // The stored ID is the primary lookup; the session label is checked before creating.
  assert.deepEqual(calls[0], {
    method: 'search',
    args: [{ labels: { 'opencode-session': 'session-new' }, states: ['queued', 'creating', 'starting', 'started', 'pausing', 'paused', 'stopping', 'stopped'] }],
  })
  const creates = calls.filter((call) => call.method === 'create')
  assert.equal(creates.length, 1)
  const [image, options] = creates[0].args
  assert.equal(image, undefined, 'no image: Daytona default image')
  assert.match(options.idempotencyKey, /^opencode-[0-9a-f-]{36}$/)
  assert.deepEqual({ ...options, idempotencyKey: undefined }, {
    persistent: true,
    labels: { 'created-by': 'daytona-opencode', 'opencode-session': 'session-new' },
    lifecyclePolicy: {
      timeoutSeconds: 86400,
      onTimeout: 'stop',
      wakeOnRequest: true,
      idleExpirySeconds: 1800,
      onIdleTimeout: 'pause',
    },
    waitSeconds: 300,
    idempotencyKey: undefined,
  })
  // The project directory lives in the sandbox user's home, resolved once.
  assert.deepEqual(fake.calls.filter((call) => call.method === 'exec'), [
    { method: 'exec', args: ['printf %s "$HOME"', undefined] },
  ])
  assert.deepEqual(fake.calls.find((call) => call.method === 'fs.mkdir'), {
    method: 'fs.mkdir',
    args: [REPO_PATH, { mode: '755' }],
  })
  assert.equal(manager.knownRepoPath('session-new'), REPO_PATH)
  // The pending-creation marker is cleared once the mapping is persisted.
  assert.equal(manager.hasSandboxForWorktree('session-new', 'project-a', join(dir, 'worktree')), true)
})

test('concurrent getSandbox calls coalesce onto one sandbox creation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-opencode-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let releaseCreate
  const createGate = new Promise((resolve) => {
    releaseCreate = resolve
  })
  const fake = fakeSandbox({ id: 'sbx_coalesced' })
  const { client, calls } = fakeClient({ created: fake.sandbox, createGate })
  useFakeClient(t, client)
  const originalAllocate = SessionGitManager.allocateAndReserveBranchNumber
  SessionGitManager.allocateAndReserveBranchNumber = () => {
    throw new Error('no git repo in the test worktree')
  }
  const originalEnsure = DaytonaSandboxGitManager.prototype.ensureDirectory
  DaytonaSandboxGitManager.prototype.ensureDirectory = async () => {}
  t.after(() => {
    SessionGitManager.allocateAndReserveBranchNumber = originalAllocate
    DaytonaSandboxGitManager.prototype.ensureDirectory = originalEnsure
  })

  const manager = new DaytonaSessionManager('test-key', dir)
  const worktree = join(dir, 'worktree')
  // Concurrent calls while create() is in flight (e.g. a tool call racing a
  // locationless execution event): same worktree coalesces, another worktree rejects.
  const first = manager.getSandbox('session-race', 'project-a', worktree)
  const second = manager.getSandbox('session-race', 'project-a', worktree)
  const mismatched = manager.getSandbox('session-race', 'project-a', join(dir, 'other-worktree'))

  // While the first create() is in flight, the routing guards see the session.
  assert.equal(manager.hasSandbox('session-race', 'project-a'), true)
  assert.equal(manager.hasSandboxForWorktree('session-race', 'project-a', worktree), true)
  assert.equal(manager.hasSandboxForWorktree('session-race', 'project-a', join(dir, 'other-worktree')), false)

  await assert.rejects(mismatched, /in-flight sandbox creation for worktree/)

  releaseCreate()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b, 'both callers get the same sandbox')
  assert.equal(calls.filter((call) => call.method === 'create').length, 1, 'only one sandbox is created')
  assert.equal(manager.pendingCreations.has('session-race'), false, 'marker cleared after creation')
})
