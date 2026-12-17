/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Live test for the session lifecycle, driven through the extension's own
 * event handlers (session_start / session_shutdown) with a real Pi
 * SessionManager in a temporary agent dir. No LLM is involved.
 *   A. New saved session -> a persistent sandbox is created and recorded;
 *      tools, user `!` commands and /sandbox run in it.
 *   B. Quit -> the sandbox is kept. Once it has stopped, resuming the session
 *      reattaches it by id and starts it, with its files intact.
 *   C. The recorded sandbox is gone and a sandbox from an unfinished setup is
 *      still tagged with the session -> the label-search fallback deletes it
 *      and a fresh sandbox is created and recorded.
 *   D. The session is deleted -> quitting another session reaps its sandbox.
 *   E. In-memory session -> its sandbox is deleted on quit.
 *
 * Reaping deletes every `created-by=pi-daytona` sandbox whose session is not
 * in the temporary agent dir, so the test refuses to run when the project has
 * pi-daytona sandboxes without the `pi-daytona-test` label this test adds.
 *
 * Requires DAYTONA_API_KEY.
 */
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
// Pi keeps sessions under its agent dir; use a throwaway one.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'pi-daytona-session-'))
process.env.PI_CODING_AGENT_DIR = path.join(tmp, 'agent')
const workDir = path.join(tmp, 'work')

// See bash-bg.mjs for why the host entry is resolved this way.
const hostEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { createJiti } = createRequire(hostEntry)('jiti')
const jiti = createJiti(import.meta.url, { alias: { '@earendil-works/pi-coding-agent': hostEntry } })
const { SessionManager } = await jiti.import(hostEntry)
const { Daytona, DaytonaNotFoundError } = await import('@daytona/sdk')
const { LIFETIME_SECONDS, createSessionSandbox, findSandboxes } = await jiti.import(path.join(root, 'src/lifecycle.ts'))
const extension = (await jiti.import(path.join(root, 'index.ts'))).default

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

// Extra labels for the test sandboxes, e.g. PI_DAYTONA_TEST_LABELS='{"purpose":"ci"}'.
// `pi-daytona-test` marks them so a rerun after an interrupted run recognizes them.
const extraLabels = { ...JSON.parse(process.env.PI_DAYTONA_TEST_LABELS || '{}'), 'pi-daytona-test': 'session' }
const daytona = new Daytona()
const sessionIds = new Set()
const sandboxIds = new Set()

/** Load a fresh copy of the extension, as Pi does on launch, bound to a session. */
function launch(sessionManager, flags = {}) {
  const handlers = {}
  const tools = {}
  const commands = {}
  const notes = []
  const pi = {
    registerFlag: () => {},
    registerTool: (tool) => (tools[tool.name] = tool),
    registerCommand: (name, command) => (commands[name] = command),
    on: (event, handler) => (handlers[event] = handler),
    getFlag: (name) => ({ daytona: true, ...flags })[name],
    appendEntry: (customType, data) => sessionManager.appendCustomEntry(customType, data),
    // No local git repo and no gh: the extension falls back to a blank workspace.
    exec: async () => ({ code: 1, stdout: '', stderr: 'unavailable', killed: false }),
  }
  const ctx = {
    hasUI: false,
    cwd: workDir,
    sessionManager,
    ui: {
      notify: (message, level) => notes.push({ message, level }),
      setStatus: () => {},
      theme: { fg: (_color, text) => text },
      confirm: async () => false,
      input: async () => undefined,
    },
  }
  extension(pi)
  const toolCtx = {
    get cwd() {
      return workDir
    },
    get sessionManager() {
      return sessionManager
    },
    get model() {
      return undefined
    },
  }
  return {
    notes,
    start: (reason = 'startup') => handlers.session_start({ type: 'session_start', reason }, ctx),
    quit: () => handlers.session_shutdown({ type: 'session_shutdown', reason: 'quit' }, ctx),
    tool: async (name, params) => {
      const res = await tools[name].execute(`t-${name}`, params, undefined, undefined, toolCtx)
      return res?.content?.map((c) => c.text ?? '').join('') ?? ''
    },
    userBash: async (command) => {
      const { operations } = handlers.user_bash({ type: 'user_bash', command }, ctx)
      let out = ''
      const { exitCode } = await operations.exec(command, workDir, { onData: (b) => (out += b.toString()) })
      return { out: out.trim(), exitCode }
    },
    command: (name) => commands[name].handler('', ctx),
    lastNote: () => notes.at(-1)?.message ?? '',
  }
}

/** A saved session: Pi writes the file once it has a conversation. */
function savedSession() {
  const sm = SessionManager.create(workDir)
  sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: Date.now() })
  sessionIds.add(sm.getSessionId())
  return sm
}

/** The sandbox id the session last recorded. */
function recordedId(sm) {
  const entries = sm.getEntries().filter((e) => e.type === 'custom' && e.customType === 'daytona-session')
  return entries.at(-1)?.data?.sandboxId
}

/** Tag a sandbox the extension created with the test labels, and remember it for cleanup. */
async function adopt(id, sessionId) {
  sandboxIds.add(id)
  // The labels the extension set, spelled out (a read right after the create can
  // lag), last so the extra labels can't replace them.
  const sb = await daytona.v2.get(id)
  await sb.setLabels({ ...extraLabels, 'created-by': 'pi-daytona', 'session-id': sessionId })
}

/**
 * Current state, or 'gone' once the sandbox is deleted. Right after a
 * transition a read can still report an earlier state (`creating`/`starting`
 * after a start, `stopping` after a stop), so callers poll with waitFor.
 */
async function stateOf(id) {
  try {
    const sb = await daytona.v2.get(id)
    return ['destroying', 'destroyed'].includes(sb.state) ? 'gone' : sb.state
  } catch (e) {
    if (e instanceof DaytonaNotFoundError) return 'gone'
    throw e
  }
}

/** Poll `fn` every 0.5 s until it returns true, for up to `seconds`. */
async function waitFor(fn, seconds = 60) {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    if (await fn()) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 500))
  }
}

try {
  // Reaping is project-wide: refuse to run next to real pi-daytona sandboxes.
  const foreign = (await findSandboxes(daytona, { 'created-by': 'pi-daytona' })).filter(
    (s) => !s.labels?.['pi-daytona-test'],
  )
  if (foreign.length > 0) {
    throw new Error(`project has ${foreign.length} pi-daytona sandbox(es) this test could reap; use another project`)
  }

  console.log('A. new saved session creates a persistent sandbox')
  const smA = savedSession()
  let pi1 = launch(smA)
  await pi1.start()
  const x = recordedId(smA)
  check(x && /Sandbox ready/.test(pi1.lastNote()), 'sandbox created and recorded in the session', pi1.lastNote())
  if (!x) throw new Error('no sandbox was recorded')
  await adopt(x, smA.getSessionId())
  const sbX = await daytona.v2.get(x)
  check(
    sbX.persistent === true &&
      sbX.lifecyclePolicy?.onTimeout === 'stop' &&
      sbX.lifecyclePolicy?.timeoutSeconds === LIFETIME_SECONDS,
    'persistent, stopped (never deleted) after its 24 h lifetime',
    JSON.stringify(sbX.lifecyclePolicy),
  )
  check(sbX.labels?.['session-id'] === smA.getSessionId(), 'labelled with the session id')
  const pwd = (await pi1.tool('bash', { command: 'pwd' })).trim()
  check(pwd === '/workspace', `bash runs in the sandbox workspace (${pwd})`)
  await pi1.tool('write', { path: 'notes.md', content: 'kept across stop\n' })
  check(/kept across stop/.test(await pi1.tool('read', { path: 'notes.md' })), 'write/read in the sandbox')
  const log = await pi1.userBash('git log --oneline')
  check(
    log.exitCode === 0 && /pi: init/.test(log.out),
    'user ! commands run in the sandbox git workspace',
    JSON.stringify(log),
  )
  await pi1.command('sandbox')
  const status = pi1.lastNote().split('\n')[0]
  check(new RegExp(`${x.slice(0, 8)} · \\w+ · private previews`).test(status), `/sandbox shows the status (${status})`)

  console.log('B. quit keeps the sandbox; resume reattaches it by id')
  await pi1.quit()
  check(
    await waitFor(async () => (await stateOf(x)) === 'started', 30),
    'sandbox kept after quit',
    await stateOf(x),
  )
  // What the idle timeout does after 15 minutes:
  const sbStop = await daytona.v2.get(x)
  await sbStop.stop()
  check(
    sbStop.state === 'stopped' && (await waitFor(async () => (await stateOf(x)) === 'stopped', 30)),
    'sandbox stopped',
    `handle=${sbStop.state} get=${await stateOf(x)}`,
  )
  const pi2 = launch(smA)
  await pi2.start('resume')
  check(
    /Reattached sandbox/.test(pi2.lastNote()) && recordedId(smA) === x,
    'resume reattached the same sandbox',
    pi2.lastNote(),
  )
  check(await waitFor(async () => (await stateOf(x)) === 'started', 30), 'reattach started it', await stateOf(x))
  check(/kept across stop/.test(await pi2.tool('read', { path: 'notes.md' })), 'files survived stop/start')
  await pi2.quit()

  console.log('C. record gone + unfinished leftover -> label-search fallback')
  const leftover = await createSessionSandbox(daytona, {
    sessionId: smA.getSessionId(),
    labels: extraLabels,
    lifecyclePolicy: { timeoutSeconds: 1800, onTimeout: 'delete' },
  })
  sandboxIds.add(leftover.id)
  await (await daytona.v2.get(x)).delete()
  // The fallback only sees what search has indexed.
  const indexed = await waitFor(async () =>
    (await findSandboxes(daytona, { 'session-id': smA.getSessionId() })).some((s) => s.id === leftover.id),
  )
  check(indexed, 'leftover visible to label search')
  const pi3 = launch(smA)
  await pi3.start('resume')
  const y = recordedId(smA)
  if (y) await adopt(y, smA.getSessionId())
  check(
    y && y !== x && y !== leftover.id && /Sandbox ready/.test(pi3.lastNote()),
    'fresh sandbox created and recorded',
    pi3.lastNote(),
  )
  check(
    await waitFor(async () => (await stateOf(leftover.id)) === 'gone'),
    'leftover from the unfinished setup deleted',
  )

  console.log('D. deleted session -> its sandbox is reaped')
  // Delete session A from disk (as the resume menu does), then run and quit
  // another saved session: its startup and quit reap A's sandbox.
  unlinkSync(smA.getSessionFile())
  const smB = savedSession()
  const piB = launch(smB)
  await piB.start()
  const z = recordedId(smB)
  if (z) await adopt(z, smB.getSessionId())
  await piB.quit()
  check(y && (await waitFor(async () => (await stateOf(y)) === 'gone')), "deleted session's sandbox reaped")
  check(
    z && (await waitFor(async () => (await stateOf(z)) === 'started', 30)),
    'the live session keeps its sandbox',
    z && (await stateOf(z)),
  )
  if (z) await daytona.v2.delete(z)

  console.log('E. in-memory session -> sandbox deleted on quit')
  const smMem = SessionManager.inMemory(workDir)
  sessionIds.add(smMem.getSessionId())
  const piMem = launch(smMem)
  await piMem.start()
  check(
    /Sandbox ready/.test(piMem.lastNote()) && smMem.getSessionFile() === undefined,
    'sandbox created, nothing recorded',
  )
  // An in-memory session records no id: find its sandbox by label.
  let memSandboxes = []
  await waitFor(async () => {
    memSandboxes = await findSandboxes(daytona, { 'session-id': smMem.getSessionId() })
    return memSandboxes.length > 0
  })
  for (const s of memSandboxes) await adopt(s.id, smMem.getSessionId())
  await piMem.quit()
  const memStatesNow = async () => Promise.all(memSandboxes.map((s) => stateOf(s.id)))
  const memGone = await waitFor(async () => (await memStatesNow()).every((state) => state === 'gone'), 30)
  const memStates = await memStatesNow()
  check(
    memSandboxes.length === 1 && memGone,
    'in-memory sandbox deleted on quit',
    JSON.stringify(memStates),
  )
} catch (e) {
  check(false, 'aborted early', e?.stack ?? e?.message)
} finally {
  // Delete everything this run created: recorded ids plus anything still
  // tagged with one of its sessions.
  for (const sessionId of sessionIds) {
    for (const s of await findSandboxes(daytona, { 'session-id': sessionId }).catch(() => [])) sandboxIds.add(s.id)
  }
  for (const id of sandboxIds) {
    try {
      await daytona.v2.delete(id)
      console.log(`  (sandbox ${id} deleted)`)
    } catch (e) {
      if (e instanceof DaytonaNotFoundError) console.log(`  (sandbox ${id} already gone)`)
      // A leaked sandbox fails the run.
      else check(false, `sandbox ${id} deleted`, e?.message ?? e)
    }
  }
  if (sandboxIds.size === 0) console.log('  (no sandbox to clean up)')
  await daytona.close()
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`)
if (fail) {
  console.log('Failures:\n' + failures.map((f) => `  - ${f}`).join('\n'))
  process.exitCode = 1
}
