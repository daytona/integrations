const assert = require('node:assert/strict')
const test = require('node:test')

process.env.DAYTONA_API_KEY = ''
process.env.DAYTONA_SSH_AUTO_PIN = 'false'

const plugin = require('../.opencode/plugin/index.js').default
const {
  eventHandlers,
} = require('../.opencode/plugin/daytona/plugins/session-events.js')
const {
  SessionGitManager,
} = require('../.opencode/plugin/daytona/git/session-git-manager.js')

test('exports an OpenCode V2 plugin definition', () => {
  assert.equal(plugin.id, 'daytona')
  assert.equal(typeof plugin.setup, 'function')
  assert.equal(plugin.setup.length, 1)
  assert.equal(plugin.effect, undefined)
})

test('registers sandbox tools and session hooks during setup', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    throw new Error('network access is disabled in tests')
  }
  t.after(() => {
    globalThis.fetch = originalFetch
  })

  const tools = []
  const hooks = []
  const subscriptions = []

  const cleanup = await plugin.setup({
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
      },
    },
  })

  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['shell', 'read', 'write', 'edit', 'multiedit', 'ls', 'glob', 'grep', 'getPreviewURL', 'gitSync'],
  )
  assert.deepEqual(
    hooks.map((hook) => hook.name),
    ['context'],
  )
  assert.deepEqual(subscriptions[0].types, [
    'session.deleted',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
  ])
  assert.equal(typeof cleanup, 'function')

  await cleanup()
})

test('ignores session events from other locations', async () => {
  const calls = []
  const manager = {
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
    async getSandbox(sessionId, projectId, worktree) {
      calls.push({ method: 'getSandbox', sessionId, projectId, worktree })
      throw new Error('unexpected getSandbox call')
    },
  }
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
})

test('ignores session events without a location', async () => {
  const calls = []
  const manager = {
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
  }
  const handler = eventHandlers(manager, 'project-a', '/worktrees/a')

  await handler({
    type: 'session.deleted',
    data: { sessionID: 'session-a' },
  })

  assert.deepEqual(calls, [])
})

test('handles session events for its own location', async () => {
  const calls = []
  const manager = {
    async deleteSandbox(sessionId, projectId) {
      calls.push({ method: 'deleteSandbox', sessionId, projectId })
      return true
    },
  }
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

test('handles every terminal execution event as an idle sync', async (t) => {
  const calls = []
  const manager = {
    repoPath: '/home/daytona/project',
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
  }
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
