/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live test for the sandbox-cwd fix (issue #66).
 * Newer Pi resolves each tool's cwd as `ctx?.cwd || cwd`, where ctx.cwd is the
 * HOST session cwd. Sent to the sandbox, every bash call failed with
 * "fork/exec /usr/bin/zsh: no such file or directory". Drives the registered
 * tools (through registerTools' sandbox wrapper) with a host ctx.cwd and checks
 * they run in the sandbox cwd instead. Also covers find/grep and the
 * preview_url tool (private by default, public with --public).
 *
 * Requires DAYTONA_API_KEY.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
// See bash-bg.mjs for why the host entry is resolved this way.
const hostEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { createJiti } = createRequire(hostEntry)('jiti')
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: { '@earendil-works/pi-coding-agent': hostEntry },
})
const { Daytona } = await import('@daytona/sdk')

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

const { registerTools } = await jiti.import(path.join(root, 'src/tools.ts'))
const { WORKSPACE_ROOT } = await jiti.import(path.join(root, 'src/lifecycle.ts'))

// Extra labels for the test sandbox, e.g. PI_DAYTONA_TEST_LABELS='{"purpose":"ci"}'.
const labels = { 'created-by': 'pi-daytona-test', ...JSON.parse(process.env.PI_DAYTONA_TEST_LABELS || '{}') }

/** Poll a URL until it answers `want` (a public port can take a few seconds to apply). */
async function fetchStatus(url, headers, want) {
  let status
  for (let i = 0; i < 20; i++) {
    status = (await fetch(url, { headers, redirect: 'manual' }).catch(() => undefined))?.status
    if (status === want) return status
    await new Promise((r) => setTimeout(r, 2000))
  }
  return status
}

const daytona = new Daytona()
let sandbox
try {
  // Ephemeral: Daytona deletes it after 15 minutes even if this run crashes.
  sandbox = await daytona.v2.create({ labels, lifecyclePolicy: { timeoutSeconds: 900, onTimeout: 'delete' } })
  // The extension's workspace location (not under /root: see WORKSPACE_ROOT).
  const cwd = `${WORKSPACE_ROOT}/proj`
  await sandbox.fs.mkdir(WORKSPACE_ROOT)
  await sandbox.fs.mkdir(cwd)

  const tools = {}
  let publicPreviews = false
  const stubPi = {
    registerTool: (tool) => (tools[tool.name] = tool),
    on: () => {},
    getFlag: (name) => (name === 'daytona' ? true : name === 'public' ? publicPreviews : undefined),
  }
  registerTools(stubPi, () => ({ sandbox, cwd }))

  // Mimic Pi's tool ctx: a HOST cwd plus lazy getters that must survive the
  // wrapper's cwd override (Pi's bash tool reads ctx.sessionManager).
  const hostCwd = process.cwd()
  const ctx = {
    get cwd() {
      return hostCwd
    },
    get sessionManager() {
      return { getSessionId: () => 'test-session', getSessionFile: () => undefined }
    },
    get model() {
      return undefined
    },
  }
  const run = (name, params) => tools[name].execute(`t-${name}`, params, undefined, undefined, ctx)
  const text = (r) => r?.content?.map((c) => c.text ?? '').join('') ?? ''

  console.log(`host ctx.cwd=${hostCwd}, sandbox cwd=${cwd}`)
  const pwd = text(await run('bash', { command: 'pwd' })).trim()
  check(pwd === cwd, 'bash runs in the sandbox cwd, not the host cwd', JSON.stringify(pwd))
  check(!/fork\/exec/.test(pwd), 'no "fork/exec <shell>" error (issue #66)', JSON.stringify(pwd))

  await run('write', { path: 'note.txt', content: 'hi from pi\n' })
  const cat = text(await run('bash', { command: 'cat note.txt' })).trim()
  check(cat === 'hi from pi', 'write resolves relative paths against the sandbox cwd', JSON.stringify(cat))

  const read = text(await run('read', { path: 'note.txt' }))
  check(/hi from pi/.test(read), 'read resolves relative paths against the sandbox cwd', JSON.stringify(read))

  await run('edit', { path: 'note.txt', edits: [{ oldText: 'hi', newText: 'bye' }] })
  const edited = text(await run('bash', { command: 'cat note.txt' })).trim()
  check(edited === 'bye from pi', 'edit resolves relative paths against the sandbox cwd', JSON.stringify(edited))

  const ls = text(await run('ls', {}))
  check(/note\.txt/.test(ls), 'ls defaults to the sandbox cwd', JSON.stringify(ls))

  const found = text(await run('find', { pattern: '*.txt' }))
  check(found.trim() === 'note.txt', 'find globs inside the sandbox cwd', JSON.stringify(found))
  const grep = text(await run('grep', { pattern: 'bye' }))
  check(/note\.txt:1:.*bye from pi/.test(grep), 'grep searches inside the sandbox cwd', JSON.stringify(grep))

  console.log('preview_url')
  await run('bash', { command: 'python3 -m http.server 3000 >/dev/null 2>&1 &' })
  const priv = text(await run('preview_url', { port: 3000 }))
  const url = priv.match(/https?:\/\/\S+/)?.[0]
  const token = priv.match(/X-Daytona-Preview-Token: ([^\s"]+)/)?.[1]
  check(url && token, 'private by default: URL plus token header', priv.replace(token ?? '', '<token>'))
  if (url && token) {
    const withToken = await fetchStatus(url, { 'X-Daytona-Preview-Token': token }, 200)
    check(withToken === 200, 'private URL answers 200 with the token header', withToken)
    const without = (await fetch(url, { redirect: 'manual' })).status
    check(without === 401, 'private URL refuses a request without credentials', without)
  }
  publicPreviews = true
  const pub = text(await run('preview_url', { port: 3000 }))
  const pubUrl = pub.match(/https?:\/\/\S+/)?.[0]
  check(pubUrl && /public/.test(pub) && !/Token/.test(pub), '--public: exposes the port publicly', pub)
  if (pubUrl) {
    const status = await fetchStatus(pubUrl, {}, 200)
    check(status === 200, 'public URL answers 200 without credentials', status)
  }
  // A later launch without --public makes the port private again.
  publicPreviews = false
  const again = text(await run('preview_url', { port: 3000 }))
  const againToken = again.match(/X-Daytona-Preview-Token: ([^\s"]+)/)?.[1]
  check(
    againToken && /private/.test(again),
    'without --public: the port is private again',
    again.replace(againToken ?? '', '<token>'),
  )
  if (pubUrl && againToken) {
    const status = await fetchStatus(pubUrl, {}, 401)
    check(status === 401, 'the formerly public URL refuses a request without credentials', status)
  }
} catch (e) {
  check(false, 'aborted early', e?.message)
} finally {
  if (sandbox) {
    await sandbox.delete().then(
      () => console.log(`  (sandbox ${sandbox.id} deleted)`),
      // A leaked sandbox fails the run.
      (e) => check(false, `sandbox ${sandbox.id} deleted`, e?.message ?? e),
    )
  }
  await daytona.close()
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`)
if (fail) {
  console.log('Failures:\n' + failures.map((f) => `  - ${f}`).join('\n'))
  process.exitCode = 1
}
