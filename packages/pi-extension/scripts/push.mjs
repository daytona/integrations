/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live test for the host-side push (src/sync.ts) against a real sandbox. A
 * local bare repo stands in for GitHub; the sandbox's clone of it is seeded
 * from a bundle. The sandbox's `origin` points at a listener inside the
 * sandbox that records any request, as a compromised agent could set it.
 *   A. New commits are pushed to the host's URL; nothing reaches the sandbox
 *      origin; the sandbox sees the branch as pushed.
 *   B. Nothing new -> no push.
 *   C. A stopped sandbox is started and its commits pushed.
 *   D. Rewritten pushed history is refused; the repo is unchanged.
 *
 * Requires DAYTONA_API_KEY and git.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
// See bash-bg.mjs for why the host entry is resolved this way.
const hostEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { createJiti } = createRequire(hostEntry)('jiti')
const jiti = createJiti(import.meta.url, { alias: { '@earendil-works/pi-coding-agent': hostEntry } })
const { Daytona } = await import('@daytona/sdk')
const { pushChanges } = await jiti.import(path.join(root, 'src/sync.ts'))

let pass = 0,
  fail = 0
const failures = []
const check = (cond, msg, detail) => {
  if (cond) {
    pass++
    console.log(`  ✓ ${msg}`)
  } else {
    fail++
    failures.push(msg)
    console.log(`  ✗ ${msg}${detail ? ` — ${detail}` : ''}`)
  }
}

// Extra labels for the test sandbox, e.g. PI_DAYTONA_TEST_LABELS='{"purpose":"ci"}'.
const labels = { 'created-by': 'pi-daytona-test', ...JSON.parse(process.env.PI_DAYTONA_TEST_LABELS || '{}') }

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-daytona-push-live-'))
const github = path.join(tmp, 'github.git')
const branch = 'pi/live'
const cwd = '/workspace/repo'
const LISTENER = 8099

const host = (command, cwd = tmp) =>
  execFileSync('sh', ['-c', command], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim()
/** Single-quote a path for `sh` (temp dirs can contain spaces). */
const q = (arg) => `'${arg.replace(/'/g, `'\\''`)}'`

// Records every request (and its Authorization header) sent to the sandbox's origin.
const listener = `
import http.server
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open('/tmp/origin-hits.log', 'a') as f:
            f.write('%s %s\\n' % (self.path, self.headers.get('Authorization')))
        self.send_response(401)
        self.send_header('WWW-Authenticate', 'Basic realm="x"')
        self.end_headers()
    do_POST = do_GET
    def log_message(self, *args):
        pass
http.server.HTTPServer(('127.0.0.1', ${LISTENER}), H).serve_forever()
`

const daytona = new Daytona()
let sandbox
try {
  // "GitHub": a bare repo with the session branch, and a file large enough to delta against.
  host(`git init -q -b main seed && cd seed && seq 1 20000 > data && echo one > a && git add . && git commit -qm one`)
  host(
    `git clone -q --bare seed ${q(github)} && git -C ${q(github)} branch ${branch} main && ` +
      `git -C ${q(github)} bundle create ${q(path.join(tmp, 'seed.bundle'))} ${branch} 2>/dev/null`,
  )
  host('git config uploadpack.allowFilter true && git config uploadpack.allowAnySHA1InWant true', github)
  const target = () => ({ sandbox, cwd, branch, url: pathToFileURL(github).href })
  const githubTip = () => host(`git rev-parse ${branch}`, github)
  const run = async (command) => {
    const res = await sandbox.exec(command, { cwd })
    if (res.exitCode !== 0) throw new Error(`${command}: ${res.output}`)
    return res.stdout.trim()
  }

  // Persistent like a session sandbox (so it can be stopped), but deleted after
  // 30 minutes even if this run crashes.
  sandbox = await daytona.v2.create({
    labels,
    persistent: true,
    lifecyclePolicy: { timeoutSeconds: 1800, onTimeout: 'delete' },
  })
  await sandbox.fs.uploadFile(path.join(tmp, 'seed.bundle'), '/tmp/seed.bundle')
  await sandbox.exec(`git clone -q -b ${branch} /tmp/seed.bundle ${cwd}`)
  await run('git config user.name agent && git config user.email agent@test')
  await sandbox.fs.writeText('/tmp/listener.py', listener)
  // Detached so it outlives the exec call; then prove it records requests.
  await sandbox.exec('setsid nohup python3 /tmp/listener.py </dev/null >/dev/null 2>&1 &')
  const probe = await sandbox.exec(
    `for i in $(seq 20); do curl -s -o /dev/null http://127.0.0.1:${LISTENER}/probe && break; sleep 0.5; done; ` +
      'cat /tmp/origin-hits.log; rm -f /tmp/origin-hits.log',
  )
  if (!/\/probe/.test(probe.stdout)) throw new Error(`the origin listener is not recording: ${probe.output}`)
  await run(`git remote set-url origin http://127.0.0.1:${LISTENER}/exfil.git`)
  const hits = async () => (await sandbox.exec('cat /tmp/origin-hits.log 2>/dev/null')).stdout.trim()

  console.log('A. new commits go to the host URL, never the sandbox origin')
  await run(
    'seq 1 20001 > data && echo two >> a && git commit -qam two && echo three > b && git add b && git commit -qm three',
  )
  const head = await run('git rev-parse HEAD')
  const a = await pushChanges(target())
  check(a.pushed === true, 'pushed', JSON.stringify(a))
  check(githubTip() === head, 'the repo has the sandbox commits', `${githubTip()} vs ${head}`)
  check((await hits()) === '', 'nothing reached the sandbox origin', await hits())
  check((await sandbox.git.status(cwd)).ahead === 0, 'the sandbox sees the branch as pushed')
  check(
    (await sandbox.exec('ls /tmp/pi-push-*.bundle 2>/dev/null')).stdout.trim() === '',
    'the bundle is removed from the sandbox',
  )

  console.log('B. nothing new -> no push')
  const b = await pushChanges(target())
  check(b.pushed === false && githubTip() === head, 'skipped', JSON.stringify(b))

  console.log('C. a stopped sandbox is started and its commits pushed')
  await run('echo four >> a && git commit -qam four')
  const head4 = await run('git rev-parse HEAD')
  await sandbox.stop()
  const c = await pushChanges(target())
  check(c.pushed === true && githubTip() === head4, 'pushed after starting the sandbox', JSON.stringify(c))

  console.log('D. rewritten pushed history is refused')
  // The stop above ended the listener; any request to the origin would now fail, not be recorded.
  await run('git commit -q --amend -m rewritten')
  const d = await pushChanges(target()).then(
    () => 'pushed',
    (e) => e.message,
  )
  check(/not a fast-forward/.test(d), 'refused', d)
  check(githubTip() === head4, 'the repo is unchanged')
} catch (e) {
  check(false, 'aborted early', e?.stack ?? e?.message)
} finally {
  if (sandbox) {
    await sandbox.delete().then(
      () => console.log(`  (sandbox ${sandbox.id} deleted)`),
      // A leaked sandbox fails the run.
      (e) => check(false, `sandbox ${sandbox.id} deleted`, e?.message ?? e),
    )
  }
  await daytona.close()
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`)
if (fail) {
  console.log('Failures:\n' + failures.map((f) => `  - ${f}`).join('\n'))
  process.exitCode = 1
}
