const assert = require('node:assert/strict')
const test = require('node:test')

process.env.DAYTONA_API_KEY = ''
process.env.DAYTONA_SSH_AUTO_PIN = 'false'

const plugin = require('../.opencode/plugin/index.js').default
const {
  eventHandlers,
} = require('../.opencode/plugin/daytona/plugins/session-events.js')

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
      async *subscribe() {},
    },
  })

  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['bash', 'read', 'write', 'edit', 'multiedit', 'ls', 'glob', 'grep', 'getPreviewURL', 'gitSync'],
  )
  assert.deepEqual(
    hooks.map((hook) => hook.name),
    ['context'],
  )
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
    type: 'session.idle',
    location: { directory: '/worktrees/b' },
    data: { sessionID: 'session-b' },
  })

  assert.deepEqual(calls, [])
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
