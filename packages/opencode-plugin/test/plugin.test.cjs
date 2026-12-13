const assert = require('node:assert/strict')
const test = require('node:test')

process.env.DAYTONA_API_KEY = ''
process.env.DAYTONA_SSH_AUTO_PIN = 'false'

const plugin = require('../.opencode/plugin/index.js').default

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
