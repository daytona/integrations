const assert = require('node:assert/strict')
const test = require('node:test')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const { setLogFilePath } = require('../.opencode/plugin/daytona/core/logger.js')
const { HostGitManager } = require('../.opencode/plugin/daytona/git/host-git-manager.js')

const GATEWAY = { host: 'ssh.example.invalid', port: 22 }
const INHERITED = { mode: 'inherited', endpoint: GATEWAY, reason: 'test' }
const HAS_OPENSSH = spawnSync('ssh', ['-V']).status === 0

// Stands in for OpenSSH (via DAYTONA_SSH_BINARY). While git is mid-transfer it records
// every process's arguments, what ssh itself would resolve as the user, and the config
// file it was handed; then it serves the transfer locally so push, fetch and pull finish.
const FAKE_SSH = `
const { spawnSync } = require('node:child_process')
const { appendFileSync, readFileSync, statSync } = require('node:fs')
const { dirname } = require('node:path')

const argv = process.argv.slice(2)
const configIndex = argv.indexOf('-F')
const configFile = configIndex >= 0 ? argv[configIndex + 1] : undefined
const processList = spawnSync('ps', ['-A', '-ww', '-o', 'args='], { encoding: 'utf8' }).stdout
let resolvedUser = null
if (process.env.FAKE_SSH_RESOLVE === '1') {
  const res = spawnSync('ssh', ['-G', ...argv], { encoding: 'utf8' })
  const line = res.stdout.split('\\n').find((l) => l.startsWith('user '))
  resolvedUser = line ? line.slice('user '.length) : 'ssh -G failed: ' + res.stderr
}
appendFileSync(
  process.env.FAKE_SSH_REPORT,
  JSON.stringify({
    argv,
    processList,
    envValues: Object.values(process.env),
    configFile,
    config: configFile ? readFileSync(configFile, 'utf8') : null,
    configMode: configFile ? statSync(configFile).mode & 0o777 : null,
    configDirMode: configFile ? statSync(dirname(configFile)).mode & 0o777 : null,
    resolvedUser,
  }) + '\\n',
)
const res = spawnSync('sh', ['-c', argv[argv.length - 1]], { stdio: 'inherit' })
process.exit(res.status ?? 1)
`

function git(cwd, ...args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout.trim()
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'daytona-transfer-test-'))
  const fakeSsh = join(root, 'fake-ssh')
  writeFileSync(fakeSsh, `#!${process.execPath}\n${FAKE_SSH}`)
  chmodSync(fakeSsh, 0o755)

  const saved = { ...process.env }
  Object.assign(process.env, {
    DAYTONA_SSH_BINARY: fakeSsh,
    FAKE_SSH_REPORT: join(root, 'report.jsonl'),
    FAKE_SSH_RESOLVE: HAS_OPENSSH ? '1' : '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  })
  setLogFilePath(join(root, 'plugin.log'))
  t.after(() => {
    process.env = saved
    rmSync(root, { recursive: true, force: true })
  })

  const local = join(root, 'local')
  const sandbox = join(root, 'sandbox.git')
  git(root, 'init', '-q', '-b', 'main', local)
  git(root, 'init', '-q', '--bare', sandbox)
  git(local, 'config', 'pull.ff', 'only')
  git(local, 'commit', '-q', '--allow-empty', '-m', 'local')

  const reports = () =>
    existsSync(process.env.FAKE_SSH_REPORT)
      ? readFileSync(process.env.FAKE_SSH_REPORT, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      : []
  return { root, local, sandbox, url: `ssh://${GATEWAY.host}${sandbox}`, reports }
}

/** Adds a commit to the sandbox repository's `opencode` branch without going through the plugin. */
function commitInSandbox(root, sandbox, message) {
  const clone = join(root, `clone-${randomUUID()}`)
  git(root, 'clone', '-q', '--branch', 'opencode', sandbox, clone)
  git(clone, 'commit', '-q', '--allow-empty', '-m', message)
  git(clone, 'push', '-q', 'origin', 'opencode')
  return git(clone, 'rev-parse', 'HEAD')
}

function assertTokenOnlyInPrivateConfig(report, token) {
  // The scan must actually see this ssh process, or "not found" would prove nothing.
  assert.ok(report.processList.includes(process.env.DAYTONA_SSH_BINARY), 'process scan did not see the running ssh')
  const leaked = report.processList.split('\n').filter((line) => line.includes(token))
  assert.deepEqual(leaked, [], 'token found in process arguments')
  assert.ok(!report.envValues.some((value) => value.includes(token)), 'token found in the ssh environment')
  assert.ok(report.configFile, 'ssh was not given a config file')
  assert.ok(report.config.split('\n').includes(`User=${token}`))
  assert.equal(report.configMode, 0o600)
  assert.equal(report.configDirMode, 0o700)
  if (HAS_OPENSSH) assert.equal(report.resolvedUser, token)
  assert.ok(!existsSync(report.configFile), 'ssh config file was left behind after the transfer')
}

test('push, fetch and pull never put the access token in a process argument', async (t) => {
  const { root, local, sandbox, url, reports } = setup(t)
  const hostGit = new HostGitManager()
  const token = `synthetic-token-${randomUUID()}`

  assert.equal(await hostGit.pushLocalToSandboxRemote('sandbox-1', url, token, INHERITED, 'opencode', local), true)
  assert.equal(git(sandbox, 'rev-parse', 'opencode'), git(local, 'rev-parse', 'HEAD'))

  const fetched = commitInSandbox(root, sandbox, 'fetched')
  await hostGit.pull('sandbox-1', url, token, INHERITED, 'opencode', local, 'opencode/1')
  assert.equal(git(local, 'rev-parse', 'opencode/1'), fetched)

  const pulled = commitInSandbox(root, sandbox, 'pulled')
  await hostGit.pull('sandbox-1', url, token, INHERITED, 'opencode', local)
  assert.equal(git(local, 'rev-parse', 'HEAD'), pulled)

  const all = reports()
  assert.ok(all.length >= 3, `expected an ssh run for push, fetch and pull, got ${all.length}`)
  for (const report of all) assertTokenOnlyInPrivateConfig(report, token)
  assert.ok(!readFileSync(join(root, 'plugin.log'), 'utf8').includes(token))
})

test('pinned host-key options stay on the command line next to the private config', async (t) => {
  const { root, local, url, reports } = setup(t)
  const knownHosts = join(root, 'known hosts')
  writeFileSync(knownHosts, '')
  const pinned = { mode: 'pinned', knownHostsFile: knownHosts, endpoint: GATEWAY, fingerprints: [] }
  const token = `synthetic-token-${randomUUID()}`

  await new HostGitManager().pushLocalToSandboxRemote('sandbox-1', url, token, pinned, 'opencode', local)

  const [report] = reports()
  assertTokenOnlyInPrivateConfig(report, token)
  for (const option of ['StrictHostKeyChecking=yes', 'GlobalKnownHostsFile=/dev/null', `UserKnownHostsFile="${knownHosts}"`]) {
    assert.ok(report.argv.includes(option), `missing -o ${option}`)
  }
})

test('a token that could break out of the config line is refused before any transfer', async (t) => {
  const { local, url, reports } = setup(t)
  for (const invalidToken of ['token\nProxyCommand evil', 'token\rProxyCommand evil', 'token\0ProxyCommand evil', '']) {
    await assert.rejects(
      new HostGitManager().pushLocalToSandboxRemote('sandbox-1', url, invalidToken, INHERITED, 'opencode', local),
      /SSH access token/,
    )
  }
  assert.deepEqual(reports(), [])
})
