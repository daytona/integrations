const assert = require('node:assert/strict')
const test = require('node:test')
const { existsSync, mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

process.env.DAYTONA_API_KEY = ''

const { setLogFilePath, redactCredentials } = require('../.opencode/plugin/daytona/core/logger.js')
const { createDaytonaTools } = require('../.opencode/plugin/daytona/tools.js')
const { globToRegExp } = require('../.opencode/plugin/daytona/tools/glob.js')
const { resolveSandboxPath } = require('../.opencode/plugin/daytona/tools/paths.js')
const { systemPromptTransform } = require('../.opencode/plugin/daytona/plugins/system-transform.js')
const { SessionGitManager, SSH_TOKEN_TTL_SECONDS } = require('../.opencode/plugin/daytona/git/session-git-manager.js')
const { HostGitManager } = require('../.opencode/plugin/daytona/git/host-git-manager.js')
const { DaytonaSandboxGitManager } = require('../.opencode/plugin/daytona/git/sandbox-git-manager.js')
const { GatewayHostKeyPin, gatewayEndpoint } = require('../.opencode/plugin/daytona/git/gateway-host-key.js')
const { fakeSandbox } = require('./fakes.cjs')

const REPO = '/root/project'
const WORKSPACE = { home: '/root', repoPath: REPO }

setLogFilePath(join(mkdtempSync(join(tmpdir(), 'daytona-tools-')), 'plugin.log'))

/** The registered tools, bound to one fake sandbox. */
function toolsFor(sandbox) {
  const manager = {
    async getWorkspace() {
      return { sandbox, ...WORKSPACE }
    },
    async getSandbox() {
      return sandbox
    },
  }
  const tools = createDaytonaTools(manager, 'project-a', '/worktrees/a')
  return (name, args) => tools.find((tool) => tool.name === name).execute(args, { sessionID: 's-1' })
}

test('tool paths resolve against the project directory and the sandbox home', () => {
  assert.equal(resolveSandboxPath(WORKSPACE, 'src/app.py'), '/root/project/src/app.py')
  assert.equal(resolveSandboxPath(WORKSPACE, './app.py'), '/root/project/app.py')
  assert.equal(resolveSandboxPath(WORKSPACE, '../notes.txt'), '/root/notes.txt')
  assert.equal(resolveSandboxPath(WORKSPACE, '~'), '/root')
  assert.equal(resolveSandboxPath(WORKSPACE, '~/.bashrc'), '/root/.bashrc')
  assert.equal(resolveSandboxPath(WORKSPACE, '/etc//hosts'), '/etc/hosts')
})

test('read, write, edit and multiedit use absolute sandbox paths', async () => {
  const fake = fakeSandbox({ files: { '/root/project/app.py': 'print("a")\nprint("b")\n' } })
  const run = toolsFor(fake.sandbox)

  assert.deepEqual(await run('read', { filePath: 'app.py' }), { content: 'print("a")\nprint("b")\n' })
  assert.deepEqual(await run('write', { filePath: 'src/new.py', content: 'x = 1\n' }), {
    content: 'Written 6 bytes to src/new.py',
  })
  await run('edit', { filePath: '/root/project/app.py', oldString: '"a"', newString: '"A"' })
  await run('multiedit', {
    filePath: 'app.py',
    edits: [
      { oldString: '"A"', newString: '"1"' },
      { oldString: '"b"', newString: '"2"' },
    ],
  })

  assert.equal(fake.files.get('/root/project/src/new.py'), 'x = 1\n')
  assert.equal(fake.files.get('/root/project/app.py'), 'print("1")\nprint("2")\n')
})

test('ls lists the project directory by default', async () => {
  const fake = fakeSandbox({ files: { '/root/project/a.txt': '', '/root/project/src/b.txt': '', '/root/c.txt': '' } })
  const run = toolsFor(fake.sandbox)
  assert.deepEqual(await run('ls', {}), { content: 'a.txt\nsrc' })
  assert.deepEqual(await run('ls', { dirPath: '~' }), { content: 'project\nc.txt' })
})

test('glob patterns translate to path regular expressions', () => {
  const cases = [
    ['*.ts', ['a.ts'], ['a.tsx', 'src/a.ts']],
    ['src/*.ts', ['src/a.ts'], ['src/x/a.ts', 'a.ts']],
    ['src/**/*.ts', ['src/a.ts', 'src/x/y/a.ts'], ['lib/a.ts']],
    ['**/*.{js,ts}', ['a.js', 'x/b.ts'], ['c.py']],
    ['file?.[ch]', ['file1.c', 'fileA.h'], ['file10.c', 'file1.o']],
    ['[!a]*.md', ['b.md'], ['a.md']],
    ['a.b+c(1).txt', ['a.b+c(1).txt'], ['aXb+c(1).txt']],
  ]
  for (const [pattern, matching, notMatching] of cases) {
    const re = globToRegExp(pattern)
    for (const path of matching) assert.ok(re.test(path), `${pattern} should match ${path}`)
    for (const path of notMatching) assert.ok(!re.test(path), `${pattern} should not match ${path}`)
  }
  assert.throws(() => globToRegExp('{a,b'), /unclosed/)
})

test('glob narrows the walk to literal directories and filters path patterns', async () => {
  const fake = fakeSandbox({
    files: {
      '/root/project/app.ts': '',
      '/root/project/src/a.ts': '',
      '/root/project/src/deep/b.ts': '',
      '/root/project/src/c.js': '',
      '/root/project/.git/hooks/x.ts': '',
      '/root/project/.git/x.gitignore': '',
      '/root/project/sub/.gitignore': '',
    },
  })
  const run = toolsFor(fake.sandbox)

  // Without a slash, names match at any depth (and .git internals are skipped).
  assert.deepEqual(await run('glob', { pattern: '*.ts' }), {
    content: '/root/project/app.ts\n/root/project/src/a.ts\n/root/project/src/deep/b.ts',
  })
  // With a slash, the pattern is anchored: src/*.ts does not reach src/deep.
  assert.deepEqual(await run('glob', { pattern: 'src/*.ts' }), { content: '/root/project/src/a.ts' })
  assert.deepEqual(await run('glob', { pattern: 'src/**/*.{ts,js}' }), {
    content: '/root/project/src/a.ts\n/root/project/src/deep/b.ts\n/root/project/src/c.js',
  })
  assert.deepEqual(await run('glob', { pattern: '*.py' }), { content: 'No files found.' })
  // Without a slash, patterns Daytona cannot evaluate still match names at any depth.
  assert.deepEqual(await run('glob', { pattern: '*.{ts,js}' }), {
    content: '/root/project/app.ts\n/root/project/src/a.ts\n/root/project/src/deep/b.ts\n/root/project/src/c.js',
  })
  // `.git` in a name is not a request for git internals.
  assert.deepEqual(await run('glob', { pattern: '*.gitignore' }), { content: '/root/project/sub/.gitignore' })

  const globCalls = fake.calls.filter((call) => call.method === 'fs.glob').map((call) => call.args)
  assert.deepEqual(globCalls, [
    ['/root/project', '*.ts'],
    ['/root/project/src', '*.ts'],
    ['/root/project/src', '*'],
    ['/root/project', '*.py'],
    ['/root/project', '*'],
    ['/root/project', '*.gitignore'],
  ])
})

test('grep returns file:line matches outside .git and truncates long results', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `needle ${i}`).join('\n')
  const fake = fakeSandbox({
    files: {
      '/root/project/a.txt': 'x\nneedle here\n',
      '/root/project/.git/config': 'needle',
      // A linked worktree's `.git` is a file.
      '/root/project/wt/.git': 'gitdir: /needle/repo/.git/worktrees/wt',
      '/root/project/big.txt': many,
    },
  })
  const run = toolsFor(fake.sandbox)

  const { content } = await run('grep', { pattern: 'needle' })
  const lines = content.split('\n')
  assert.equal(lines[0], '/root/project/a.txt:2: needle here')
  assert.equal(lines.length, 101)
  assert.match(lines[100], /21 more matches truncated/)
  assert.deepEqual(await run('grep', { pattern: 'absent', path: 'src' }), { content: 'No matches found.' })
  assert.deepEqual(fake.calls.filter((call) => call.method === 'fs.grep').at(-1).args, ['/root/project/src', 'absent'])
  await assert.rejects(run('grep', { pattern: '' }), /pattern must be non-empty/)
})

test('preview URLs are private by default, with signed and public opt-ins', async () => {
  const fake = fakeSandbox()
  const run = toolsFor(fake.sandbox)

  const privateLink = await run('getPreviewURL', { port: 3000 })
  assert.match(privateLink.content, /^Sandbox Preview URL: https:\/\/3000-fake\.preview\.invalid\/\nThis URL is private/)
  const signed = await run('getPreviewURL', { port: 3000, access: 'signed' })
  assert.match(signed.content, /^Sandbox Preview URL \(signed, expires .+\): https:\/\/3000-signed-fake/)
  await run('getPreviewURL', { port: 3000, access: 'signed', expiresInSeconds: 120 })
  const publicLink = await run('getPreviewURL', { port: 3000, access: 'public' })
  assert.match(publicLink.content, /This port is public/)

  assert.deepEqual(
    fake.calls.filter((call) => call.method.startsWith('ports.') && call.method !== 'ports.isInUse'),
    [
      // expose() also withdraws an earlier public setting.
      { method: 'ports.expose', args: [3000, { public: false }] },
      { method: 'ports.signedPreviewLink', args: [3000, { expiresInSeconds: 3600 }] },
      { method: 'ports.signedPreviewLink', args: [3000, { expiresInSeconds: 120 }] },
      { method: 'ports.expose', args: [3000, { public: true }] },
    ],
  )

  const idle = toolsFor(fakeSandbox({ portInUse: false }).sandbox)
  assert.match((await idle('getPreviewURL', { port: 5173 })).content, /nothing is listening on port 5173/)
})

test('git transfers use a short-lived SSH token as the gateway user', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daytona-ssh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  SessionGitManager.useHostKeyPin(new GatewayHostKeyPin(dir))
  const fake = fakeSandbox({ id: 'sbx_git-us-east-1', gatewayHost: 'ssh.ash-1.us-east.example' })
  const pulls = []
  const stubs = [
    [HostGitManager.prototype, 'hasRepo', () => true],
    [HostGitManager.prototype, 'getRefOid', () => 'old'],
    [HostGitManager.prototype, 'pull', async (...args) => pulls.push(args)],
    [DaytonaSandboxGitManager.prototype, 'ensureRepo', async () => {}],
    [DaytonaSandboxGitManager.prototype, 'autoCommit', async () => true],
    [DaytonaSandboxGitManager.prototype, 'getHeadOid', async () => 'new'],
    [DaytonaSandboxGitManager.prototype, 'getCurrentBranch', async () => 'opencode'],
  ]
  for (const [target, name, stub] of stubs) {
    const original = target[name]
    target[name] = stub
    t.after(() => {
      target[name] = original
    })
  }

  const git = new SessionGitManager(fake.sandbox, REPO, '/worktrees/a', 4)
  assert.equal(await git.autoCommitAndPull(), true)

  const [remote, url, provider, branch, worktree, localBranch] = pulls[0]
  // Tokens are minted by HostGitManager, per attempt, once its queue is reached.
  assert.equal(fake.calls.some((call) => call.method === 'createAccessToken'), false)
  const access = await provider()
  assert.deepEqual(fake.calls.find((call) => call.method === 'createAccessToken').args, [
    { operations: ['ssh'], ports: [], ttlSeconds: SSH_TOKEN_TTL_SECONDS },
  ])
  assert.equal(SSH_TOKEN_TTL_SECONDS, 60)
  assert.deepEqual([remote, url, branch, worktree, localBranch], [
    'sandbox-4',
    'ssh://ssh.ash-1.us-east.example:2222/root/project',
    'opencode',
    '/worktrees/a',
    'opencode/4',
  ])
  assert.equal(access.user, 'sbx_git-us-east-1#synthetic.access.token')
  assert.deepEqual(access.endpoint, { host: 'ssh.ash-1.us-east.example', port: 2222 })
  assert.deepEqual(access.verification, { mode: 'pinned', knownHostsFile: join(dir, 'gateway_known_hosts') })
})

test('host-key verification modes', async (t) => {
  const saved = { ...process.env }
  t.after(() => {
    process.env = saved
  })
  const dir = join(mkdtempSync(join(tmpdir(), 'daytona-pin-')), 'storage')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  delete process.env.DAYTONA_SSH_KNOWN_HOSTS
  delete process.env.DAYTONA_SSH_AUTO_PIN
  assert.deepEqual(await new GatewayHostKeyPin(dir).resolve(), { mode: 'pinned', knownHostsFile: join(dir, 'gateway_known_hosts') })
  assert.ok(existsSync(dir), 'the pin directory exists so ssh can record first-use keys')

  process.env.DAYTONA_SSH_AUTO_PIN = 'FALSE'
  assert.equal((await new GatewayHostKeyPin(dir).resolve()).mode, 'inherited')

  process.env.DAYTONA_SSH_KNOWN_HOSTS = ' /etc/daytona/known_hosts '
  assert.deepEqual(await new GatewayHostKeyPin(dir).resolve(), { mode: 'manual', knownHostsFile: '/etc/daytona/known_hosts' })
})

test('gateway endpoints are validated before they reach ssh', () => {
  assert.deepEqual(gatewayEndpoint('sbx_1', 'ssh.ric-1.us-east.daytona.com', 2222), { host: 'ssh.ric-1.us-east.daytona.com', port: 2222 })
  assert.throws(() => gatewayEndpoint('sbx_1', 'ssh.example', undefined), /no usable SSH gateway port/)
  assert.throws(() => gatewayEndpoint('sbx_1', undefined, 2222), /no usable SSH gateway host/)
  assert.throws(() => gatewayEndpoint('sbx_1', '-oProxyCommand=x y', 22), /no usable SSH gateway host/)
  assert.throws(() => gatewayEndpoint('sbx_1', 'ssh.example', 70000), /no usable SSH gateway port/)
})

test('credentials are redacted from logged git and ssh output', () => {
  assert.equal(
    redactCredentials('sbx_abc-us-east-1#eyJ.pay@load.sig@ssh.example: Permission denied'),
    'sbx_abc-us-east-1#*** Permission denied',
  )
  assert.equal(redactCredentials('User "sbx_a#tok"'), 'User "***"')
  assert.equal(redactCredentials('ssh://sbx_a#tok@host/path'), 'ssh://***@host/path')
})

test('the system prompt names the resolved project path once it is known', () => {
  const known = { sessionID: 's-1', system: [] }
  systemPromptTransform({ knownRepoPath: (id) => (id === 's-1' ? '/home/dev/project' : undefined) })(known)
  assert.match(known.system[0].text, /located at: \/home\/dev\/project\./)
  // Image-neutral: the session's sandbox may come from another image than today's settings.
  assert.match(known.system[0].text, /install it with the system package manager/)

  const unknown = { sessionID: 's-2', system: [] }
  systemPromptTransform({ knownRepoPath: () => undefined })(unknown)
  assert.match(unknown.system[0].text, /~\/project/)
})
