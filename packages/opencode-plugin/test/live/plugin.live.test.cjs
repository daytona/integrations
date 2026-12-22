// Live test against Daytona v2: `npm run test:live` with DAYTONA_API_KEY set. Creates one
// sandbox through the plugin's own session manager and tools, and deletes it at the end.
const assert = require('node:assert/strict')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const { Daytona, DaytonaNotFoundError } = require('@daytona/sdk')
const { setLogFilePath } = require('../../.opencode/plugin/daytona/core/logger.js')
const { DaytonaSessionManager, SESSION_LABEL } = require('../../.opencode/plugin/daytona/core/session-manager.js')
const { createDaytonaTools } = require('../../.opencode/plugin/daytona/tools.js')
const { eventHandlers } = require('../../.opencode/plugin/daytona/plugins/session-events.js')
const { SessionGitManager } = require('../../.opencode/plugin/daytona/git/session-git-manager.js')
const { GatewayHostKeyPin } = require('../../.opencode/plugin/daytona/git/gateway-host-key.js')

const apiKey = process.env.DAYTONA_API_KEY

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(res.status, 0, `git ${args.join(' ')}: ${res.stderr}`)
  return res.stdout.trim()
}

async function eventually(label, fn, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  assert.fail(`${label}: condition not met within ${timeoutMs}ms`)
}

test('the plugin runs a session end to end on Daytona v2', { skip: !apiKey && 'DAYTONA_API_KEY is not set', timeout: 900_000 }, async (t) => {
  // The pin assertions below need the default (auto-pin) host-key mode.
  const savedEnv = { known: process.env.DAYTONA_SSH_KNOWN_HOSTS, autoPin: process.env.DAYTONA_SSH_AUTO_PIN }
  delete process.env.DAYTONA_SSH_KNOWN_HOSTS
  delete process.env.DAYTONA_SSH_AUTO_PIN
  t.after(() => {
    if (savedEnv.known !== undefined) process.env.DAYTONA_SSH_KNOWN_HOSTS = savedEnv.known
    if (savedEnv.autoPin !== undefined) process.env.DAYTONA_SSH_AUTO_PIN = savedEnv.autoPin
  })
  const root = mkdtempSync(join(tmpdir(), 'daytona-opencode-live-'))
  const storage = join(root, 'storage')
  const worktree = join(root, 'repo')
  setLogFilePath(join(root, 'daytona.log'))
  SessionGitManager.useHostKeyPin(new GatewayHostKeyPin(storage))
  const sessionId = `live-${randomUUID()}`
  const projectId = 'live-project'
  const daytona = new Daytona({ apiKey })
  const created = new Set()

  t.after(async () => {
    // Clean up exactly the sandboxes this test made (recorded IDs, plus its unique label).
    const labelled = await daytona.v2.search({ labels: { [SESSION_LABEL]: sessionId } }).catch(() => ({ items: [] }))
    for (const sandbox of labelled.items) created.add(sandbox.id)
    for (const id of created) {
      await daytona.v2.delete(id).catch((err) => {
        if (!(err instanceof DaytonaNotFoundError)) console.error(`cleanup of ${id} failed: ${err}`)
      })
    }
    await daytona.close()
    // DAYTONA_LIVE_LOG keeps the plugin log (it redacts credentials) for diagnosis.
    if (process.env.DAYTONA_LIVE_LOG) copyFileSync(join(root, 'daytona.log'), process.env.DAYTONA_LIVE_LOG)
    rmSync(root, { recursive: true, force: true })
  })

  git(root, 'init', '-q', '-b', 'main', worktree)
  writeFileSync(join(worktree, 'README.md'), '# live\n')
  git(worktree, 'add', '.')
  git(worktree, '-c', 'user.email=live@example.invalid', '-c', 'user.name=Live', 'commit', '-q', '-m', 'initial')

  const manager = new DaytonaSessionManager(apiKey, storage, { idleTimeoutMinutes: 5 })
  const ctx = { sessionID: sessionId }
  const tools = Object.fromEntries(createDaytonaTools(manager, projectId, worktree).map((tool) => [tool.name, tool]))
  const run = async (name, args) => (await tools[name].execute(args, ctx)).content

  await t.test('first tool call creates a persistent sandbox and pushes the local branch', async () => {
    const out = await run('shell', { command: 'pwd && git log --oneline -1 && cat README.md' })
    const { sandbox } = await manager.getWorkspace(sessionId, projectId, worktree)
    created.add(sandbox.id)
    assert.match(out, /^Exit code: 0\n\/root\/project\n[0-9a-f]+ initial\n# live\n$/)
    await sandbox.refreshData()
    assert.equal(sandbox.persistent, true)
    assert.equal(sandbox.lifecyclePolicy.timeoutSeconds, 86400)
    assert.equal(sandbox.lifecyclePolicy.onTimeout, 'stop')
    assert.equal(sandbox.lifecyclePolicy.onIdleTimeout, 'pause')
    assert.equal(sandbox.lifecyclePolicy.idleExpirySeconds, 300)
    assert.equal(sandbox.lifecyclePolicy.wakeOnRequest, true)
    assert.equal(sandbox.labels[SESSION_LABEL], sessionId)
    assert.equal(manager.getGitReturn(sessionId).state, 'pending')
  })

  await t.test('file tools work on relative and absolute paths', async () => {
    await run('write', { filePath: 'app/server.py', content: 'print("hello")\n' })
    await run('edit', { filePath: '/root/project/app/server.py', oldString: 'hello', newString: 'hello v2' })
    await run('multiedit', { filePath: 'app/server.py', edits: [{ oldString: 'print', newString: 'print' }] })
    const patch = await run('patch', {
      patchText: ['*** Begin Patch', '*** Add File: app/util.py', '+def helper():', '+    return "hello v2"', '*** End Patch'].join('\n'),
    })
    assert.match(patch, /A app\/util\.py/)
    assert.equal(await run('read', { filePath: 'app/server.py' }), 'print("hello v2")\n')
    assert.deepEqual((await run('ls', { dirPath: 'app' })).split('\n').sort(), ['server.py', 'util.py'])
    assert.deepEqual((await run('glob', { pattern: 'app/*.py' })).split('\n').sort(), [
      '/root/project/app/server.py',
      '/root/project/app/util.py',
    ])
    assert.match(await run('grep', { pattern: 'hello v2' }), /\/root\/project\/app\/server\.py:1: print\("hello v2"\)/)
  })

  await t.test('shell handles timeouts and background servers, previews need a token', async () => {
    assert.match(await run('shell', { command: 'sleep 5', timeout: 1000 }), /^Command timed out after 1s/)
    const started = await run('shell', { command: 'python3 -m http.server 8000 --bind 0.0.0.0', background: true })
    assert.match(started, /^Command started in background \(process id: /)
    const preview = await run('getPreviewURL', { port: 8000 })
    const url = /Sandbox Preview URL: (\S+)/.exec(preview)[1]
    assert.match(preview, /This URL is private/)
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 401)
    const { sandbox } = await manager.getWorkspace(sessionId, projectId, worktree)
    const link = await sandbox.ports.previewLink(8000)
    assert.equal(link.url, url)
    await eventually('preview 200 with token', async () => {
      const res = await fetch(url, { headers: { 'X-Daytona-Preview-Token': link.token } })
      return res.status === 200
    })
    const signed = await run('getPreviewURL', { port: 8000, access: 'signed', expiresInSeconds: 120 })
    const signedUrl = /: (https:\/\/\S+)$/m.exec(signed)[1]
    assert.equal((await fetch(signedUrl)).status, 200)
  })

  await t.test('gitSync pulls the sandbox changes into opencode/N over the SSH gateway', async () => {
    const out = await run('gitSync', {})
    assert.match(out, /Synced sandbox changes to local branch opencode\/1\./)
    assert.equal(git(worktree, 'show', 'opencode/1:app/server.py'), 'print("hello v2")')
    assert.equal(manager.getGitReturn(sessionId).state, 'synced')
    // One entry (hashed when the user's ssh config sets HashKnownHosts) for the gateway.
    const pinned = readFileSync(join(storage, 'gateway_known_hosts'), 'utf8').trim().split('\n')
    assert.equal(pinned.length, 1)
    assert.match(pinned[0], /^(\[ssh\.[a-z0-9.-]+\]:2222|\|1\|\S+) ssh-ed25519 /, 'the gateway key was pinned on first use')
    assert.match(await run('gitSync', {}), /No changes to sync/)
  })

  await t.test('after a restart the session reattaches by stored ID and resumes a paused sandbox', async () => {
    const { sandbox } = await manager.getWorkspace(sessionId, projectId, worktree)
    await sandbox.pause()
    // A fresh manager is what a new OpenCode process sees: only the stored mapping.
    const restarted = new DaytonaSessionManager(apiKey, storage, { idleTimeoutMinutes: 5 })
    const restartedTools = Object.fromEntries(createDaytonaTools(restarted, projectId, worktree).map((tool) => [tool.name, tool]))
    const out = (await restartedTools.shell.execute({ command: 'curl -s -o /dev/null -w "%{http_code}" localhost:8000' }, ctx)).content
    // Resume keeps memory and processes, so the background server survived the pause.
    assert.equal(out, 'Exit code: 0\n200')
    const reattached = await restarted.getSandbox(sessionId, projectId, worktree)
    assert.equal(reattached.id, sandbox.id)

    await restartedTools.write.execute({ filePath: 'second-turn.txt', content: 'turn 2\n' }, ctx)
    await eventHandlers(restarted, projectId, worktree)({
      type: 'session.execution.succeeded',
      location: { directory: worktree },
      data: { sessionID: sessionId },
    })
    assert.equal(restarted.getGitReturn(sessionId).state, 'synced', JSON.stringify(restarted.getGitReturn(sessionId)))
    assert.equal(git(worktree, 'show', 'opencode/1:second-turn.txt'), 'turn 2')
  })

  await t.test('a stopped sandbox is started on the next tool call', async () => {
    const { sandbox } = await manager.getWorkspace(sessionId, projectId, worktree)
    await sandbox.stop()
    assert.match(await run('read', { filePath: 'second-turn.txt' }), /turn 2/)
    // API reads lag behind the start the tool call made, so poll.
    await eventually('state reads started', async () => (await daytona.v2.get(sandbox.id)).state === 'started')
  })

  await t.test('deleting the session syncs and deletes its sandbox', async () => {
    await run('write', { filePath: 'final.txt', content: 'last change\n' })
    const { sandbox } = await manager.getWorkspace(sessionId, projectId, worktree)
    assert.equal(await manager.deleteSandbox(sessionId, projectId), true)
    assert.equal(git(worktree, 'show', 'opencode/1:final.txt'), 'last change')
    await eventually('sandbox deleted', async () => {
      try {
        const state = (await daytona.v2.get(sandbox.id)).state
        return state === 'destroyed'
      } catch (err) {
        return err instanceof DaytonaNotFoundError
      }
    }, 120_000)
  })
})
