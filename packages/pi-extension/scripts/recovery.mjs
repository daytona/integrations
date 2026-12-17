/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live test for the persistent session sandbox and its recovery.
 *   A. Created as the extension creates it: persistent, idle stop, wake on request.
 *   B. Stopped sandbox -> next tool call auto-starts it and succeeds.
 *   C. Paused sandbox  -> next tool call auto-resumes it and succeeds.
 *   D. Reattach by id from a fresh client: stopped -> started, disk kept.
 *   E. Reattach by id from a fresh client: paused -> resumed, processes kept.
 *   F. Label-search fallback finds the session's sandbox.
 *   G. Deleted sandbox -> tool call throws a clear SandboxUnavailableError
 *      (NOT a raw error, and NOT run on the host); reattach reports it gone.
 *
 * Requires DAYTONA_API_KEY.
 */
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
// Resolve the host package's exported entry with the ESM-aware resolver (the
// package ships an import-only `exports` map, so CJS require.resolve throws
// ERR_PACKAGE_PATH_NOT_EXPORTED); it walks hoisting too. Then anchor a CJS
// require there for jiti (which is CJS-compatible).
const hostEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { createJiti } = createRequire(hostEntry)('jiti')
const jiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: { '@earendil-works/pi-coding-agent': hostEntry },
})
const { Daytona, DaytonaNotFoundError } = await import('@daytona/sdk')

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

const { createBashOps } = await jiti.import(path.join(root, 'src/ops.ts'))
const { createSessionSandbox, findSandboxes, reattachSandbox } = await jiti.import(path.join(root, 'src/lifecycle.ts'))

// Extra labels for the test sandbox, e.g. PI_DAYTONA_TEST_LABELS='{"purpose":"ci"}'. The
// extension always sets `created-by` itself, so the test marker is a key of its own.
const labels = { 'pi-daytona-test': 'recovery', ...JSON.parse(process.env.PI_DAYTONA_TEST_LABELS || '{}') }
const sessionId = `test-${randomUUID()}`

const daytona = new Daytona()
let sandbox
/**
 * Poll until a fresh read reports `want` (up to `seconds`, every 0.5 s): right
 * after a transition, reads can still report an earlier state for a second or
 * two (`creating`/`starting` after a start, `stopping` after a stop).
 */
async function settlesTo(sb, want, seconds = 30) {
  const deadline = Date.now() + seconds * 1000
  let lastError
  for (;;) {
    try {
      await sb.refreshData()
      lastError = undefined
      // Compared only after a read succeeded: a failed one leaves the old state on the handle.
      if (sb.state === want) return true
    } catch (e) {
      if (e instanceof DaytonaNotFoundError) {
        console.log(`  (sandbox ${sb.id} not found while waiting for ${want})`)
        return false
      }
      lastError = e
    }
    if (Date.now() >= deadline) {
      if (lastError) console.log(`  (last read failed while waiting for ${want}: ${lastError.message})`)
      return false
    }
    await new Promise((r) => setTimeout(r, 500))
  }
}

const output = async (sb, command) => {
  let out = ''
  const { exitCode } = await createBashOps(sb).exec(command, '/', { onData: (b) => (out += b.toString()) })
  return { out: out.trim(), exitCode }
}

try {
  console.log('A. persistent session sandbox')
  sandbox = await createSessionSandbox(daytona, {
    sessionId,
    labels,
    // The extension's own policy, except the lifetime: delete (not stop) after
    // 30 minutes, so a crashed run can't leave a stopped sandbox behind.
    lifecyclePolicy: { timeoutSeconds: 1800, onTimeout: 'delete' },
  })
  console.log(`  sandbox ${sandbox.id}`)
  await sandbox.refreshData()
  const policy = sandbox.lifecyclePolicy
  check(sandbox.persistent === true, 'persistent', sandbox.persistent)
  check(
    policy?.onIdleTimeout === 'stop' && policy?.idleExpirySeconds === 900 && policy?.wakeOnRequest === true,
    'idle stop after 15 min, wake on request',
    JSON.stringify(policy),
  )
  check(
    sandbox.labels?.['session-id'] === sessionId && sandbox.labels?.['created-by'] === 'pi-daytona',
    'session labels',
  )
  const home = (await output(sandbox, 'printf %s "$HOME"')).out
  check(home.startsWith('/'), `home resolved via $HOME (${home})`)
  check((await output(sandbox, 'echo before')).out === 'before', 'works while running')

  console.log('B. stopped sandbox auto-recovers on the next tool call')
  await output(sandbox, `echo kept > ${home}/marker`)
  await sandbox.stop()
  check(await settlesTo(sandbox, 'stopped'), `sandbox stopped (state=${sandbox.state})`)
  const recovered = await output(sandbox, 'echo recovered')
  check(recovered.out === 'recovered', 'tool call started the sandbox and succeeded', JSON.stringify(recovered))
  check(await settlesTo(sandbox, 'started'), `running again (state=${sandbox.state})`)
  check((await output(sandbox, `cat ${home}/marker`)).out === 'kept', 'disk survived stop/start')

  console.log('C. paused sandbox auto-recovers on the next tool call')
  await sandbox.pause()
  check(await settlesTo(sandbox, 'paused'), `sandbox paused (state=${sandbox.state})`)
  const resumed = await output(sandbox, 'echo resumed')
  check(resumed.out === 'resumed', 'tool call resumed the sandbox and succeeded', JSON.stringify(resumed))

  console.log('D. reattach by id (fresh client): stopped -> started')
  await sandbox.stop()
  const client2 = new Daytona()
  try {
    const re = await reattachSandbox(client2, sandbox.id)
    check(re && (await settlesTo(re, 'started')), `reattached and started (state=${re?.state})`)
    check(re && (await output(re, `cat ${home}/marker`)).out === 'kept', 'disk kept across reattach')

    console.log('E. reattach by id (fresh client): paused -> resumed')
    const pid = (await output(re, 'nohup sleep 900 >/dev/null 2>&1 & echo $!')).out
    await re.pause()
    const client3 = new Daytona()
    try {
      const re2 = await reattachSandbox(client3, sandbox.id)
      check(re2 && (await settlesTo(re2, 'started')), `reattached and resumed (state=${re2?.state})`)
      const alive = re2 && (await output(re2, `kill -0 ${pid} && echo alive`)).out
      check(alive === 'alive', 'background process survived pause/resume', JSON.stringify({ pid, alive }))
    } finally {
      await client3.close()
    }
  } finally {
    await client2.close()
  }

  console.log('F. label-search fallback')
  // Search is eventually consistent: poll until the new sandbox is indexed.
  let found = []
  const started = Date.now()
  for (let i = 0; i < 30; i++) {
    found = await findSandboxes(daytona, { ...labels, 'created-by': 'pi-daytona', 'session-id': sessionId })
    if (found.some((s) => s.id === sandbox.id)) break
    await new Promise((r) => setTimeout(r, 2000))
  }
  check(
    found.length === 1 && found[0].id === sandbox.id,
    `search by session labels finds it (${((Date.now() - started) / 1000).toFixed(1)}s)`,
    JSON.stringify(found.map((s) => s.id)),
  )

  console.log('G. deleted sandbox -> clear error, no host fallback')
  await sandbox.delete()
  // Poll until the deletion is visible (refreshData throws NotFound or reads a
  // gone state) instead of a fixed sleep — propagation time varies.
  for (let i = 0; i < 60; i++) {
    try {
      await sandbox.refreshData()
      if (sandbox.state === 'destroyed') break
    } catch (e) {
      if (e instanceof DaytonaNotFoundError) break
      // transient: keep polling
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  let err
  try {
    await output(sandbox, 'pwd')
  } catch (e) {
    err = e
  }
  // Check by name, not instanceof: jiti may load src/sandbox.ts as a distinct
  // module instance here vs. inside ops.ts, so the class objects differ.
  check(
    err && err.name === 'SandboxUnavailableError',
    'throws SandboxUnavailableError (not a raw error)',
    err && `${err.name}: ${err.message}`,
  )
  check(err && /restart pi/i.test(err.message), 'error tells the user how to recover')
  check((await reattachSandbox(daytona, sandbox.id)) === undefined, 'reattach reports the deleted sandbox as gone')
} catch (e) {
  check(false, 'aborted early', e?.stack ?? e?.message)
} finally {
  // Only this run's sandbox — no sweep of all test sandboxes (would hit
  // concurrent runs); the 30-minute deleting lifetime is the backstop.
  if (sandbox) {
    await sandbox.delete().then(
      () => console.log(`  (sandbox ${sandbox.id} deleted)`),
      // A leaked sandbox fails the run.
      (e) =>
        e instanceof DaytonaNotFoundError
          ? console.log(`  (sandbox ${sandbox.id} already gone)`)
          : check(false, `sandbox ${sandbox.id} deleted`, e?.message ?? e),
    )
  }
  await daytona.close()
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`)
if (fail) {
  console.log('Failures:\n' + failures.map((f) => `  - ${f}`).join('\n'))
  process.exitCode = 1
}
