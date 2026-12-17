/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daytona-backed implementations of Pi's pluggable tool operations.
 *
 * The `bash`, `read`, `write`, `edit`, and `ls` tools accept an `*Operations`
 * object. We provide versions that run against a remote Daytona sandbox instead
 * of the local machine. The tool factories are given the sandbox working
 * directory as their `cwd`, so the absolute paths Pi resolves and hands to these
 * ops are already sandbox-rooted.
 *
 * `grep` and `find` are NOT here: Pi runs ripgrep/fd locally and their
 * operations don't delegate the actual search (grep's ops only read context
 * lines; find's glob can't be expressed via Daytona's basename-only
 * fs.glob). Those run inside the sandbox via `grep-tool.ts` / `find-tool.ts`.
 */

import { randomUUID } from 'node:crypto'
import type { ProcessResult, Sandbox } from '@daytona/sdk/v2'
import type {
  BashOperations,
  EditOperations,
  LsOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import { execCommand, withRecovery } from './sandbox.ts'
import { shellQuote } from './util.ts'

const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

/** Run a command in the sandbox and return its combined output and exit code. */
async function run(sandbox: Sandbox, command: string): Promise<{ stdout: string; exitCode: number }> {
  const res = await execCommand(sandbox, command)
  return { stdout: res.output, exitCode: exitCodeOf(res) ?? 1 }
}

/**
 * Linux signal numbers (x86-64 and arm64). The sandbox is Linux, so the host's
 * own table (`os.constants.signals`) would be wrong on macOS and incomplete on
 * Windows.
 */
const LINUX_SIGNALS: Readonly<Record<string, number>> = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11,
  USR2: 12, PIPE: 13, ALRM: 14, TERM: 15, STKFLT: 16, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20,
  TTIN: 21, TTOU: 22, URG: 23, XCPU: 24, XFSZ: 25, VTALRM: 26, PROF: 27, WINCH: 28, IO: 29,
  PWR: 30, SYS: 31,
}

/**
 * Exit code in Pi's convention: the command's own code, or 128 + the signal
 * number for a killed command. Undefined when the sandbox reported neither.
 */
function exitCodeOf(res: ProcessResult): number | undefined {
  if (res.exitCode !== undefined) return res.exitCode
  const signal = res.signal ? LINUX_SIGNALS[res.signal.replace(/^SIG/, '')] : undefined
  return signal === undefined ? undefined : 128 + signal
}

/**
 * Wrap a command so backgrounded processes don't delay the call.
 *
 * Daytona's `exec` waits for the command's stdout/stderr to drain. A
 * backgrounded process (`server &`) inherits those pipes and holds them open,
 * so every such call would stall (about 2 seconds) and lose the order of the
 * output. We run the command in a subshell whose combined output is redirected
 * to a temp file, then replay the file and re-raise the real exit code.
 * Background descendants then write to the file (not the result pipe), so the
 * call returns as soon as the FOREGROUND finishes — matching Pi's local
 * "background and return" behavior. A subshell (not a brace group) keeps any
 * `exit` inside the user command from skipping the replay. The newline before
 * `)` correctly terminates a trailing `&`. The file has a name we choose, so a
 * command killed on timeout (which takes the replay with it) can still have
 * its partial output read back.
 */
function backgroundSafe(command: string, outFile: string): string {
  return [
    `( ${command}`,
    `) >${shellQuote(outFile)} 2>&1`,
    '__pi_rc=$?',
    `cat ${shellQuote(outFile)}`,
    `rm -f ${shellQuote(outFile)}`,
    'exit $__pi_rc',
  ].join('\n')
}

/**
 * Build bash operations backed by the sandbox.
 *
 * `cwdOverride` forces the working directory regardless of what the caller
 * passes. The agent's bash tool resolves sandbox-rooted paths and omits it;
 * the user `!` handler passes the sandbox cwd (see the user_bash handler in
 * tools.ts for why).
 */
export function createBashOps(sandbox: Sandbox, cwdOverride?: string): BashOperations {
  return {
    // Daytona's exec is non-streaming, so we emit the whole output once when
    // it resolves. We wrap the command (see backgroundSafe) so a
    // backgrounded process like `python3 -m http.server 8080 &` returns
    // immediately instead of waiting on the inherited output pipe.
    exec: async (command, cwd, { onData, signal, timeout }) => {
      // We can only honor a pre-aborted signal: aborting Daytona's exec only
      // stops waiting while the sandbox command keeps running. `timeout` bounds
      // the worst case: the sandbox kills the command when it expires.
      if (signal?.aborted) throw new Error('aborted')
      // We deliberately do not forward the host `env` into the sandbox: the
      // container has its own environment, and leaking host vars is unsafe.
      const outFile = `/tmp/pi-daytona-${randomUUID()}.out`
      const res = await execCommand(sandbox, backgroundSafe(command, outFile), cwdOverride ?? cwd, timeout)
      if (res.output) onData(Buffer.from(res.output))
      if (res.reason === 'timed_out') {
        // The kill also stopped the replay: read what the command wrote before it.
        const partial = await sandbox
          .exec(`cat ${shellQuote(outFile)} 2>/dev/null; rm -f ${shellQuote(outFile)}`)
          .catch(() => undefined)
        if (partial?.output) onData(Buffer.from(partial.output))
        // Pi reports `timeout:<seconds>` as "Command timed out after N seconds".
        throw new Error(`timeout:${timeout}`)
      }
      return { exitCode: exitCodeOf(res) ?? null }
    },
  }
}

/** Read a sandbox file into a Buffer (Pi's read/edit tools expect one). */
async function readFile(sandbox: Sandbox, path: string): Promise<Buffer> {
  const bytes = await withRecovery(sandbox, () => sandbox.fs.readBytes(path))
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

export function createReadOps(sandbox: Sandbox): ReadOperations {
  return {
    readFile: (path) => readFile(sandbox, path),
    access: async (path) => {
      const { exitCode } = await run(sandbox, `test -r ${shellQuote(path)}`)
      if (exitCode !== 0) throw new Error(`File not readable: ${path}`)
    },
    detectImageMimeType: async (path) => {
      try {
        const { stdout } = await run(sandbox, `file --mime-type -b ${shellQuote(path)}`)
        const mime = stdout.trim()
        return IMAGE_MIME_TYPES.has(mime) ? mime : null
      } catch {
        return null
      }
    },
  }
}

export function createWriteOps(sandbox: Sandbox): WriteOperations {
  return {
    writeFile: (path, content) => withRecovery(sandbox, () => sandbox.fs.writeText(path, content)),
    // `mkdir -p` is idempotent and creates parents as the agent's shell would.
    mkdir: async (dir) => {
      const { exitCode } = await run(sandbox, `mkdir -p ${shellQuote(dir)}`)
      if (exitCode !== 0) throw new Error(`Failed to create directory: ${dir}`)
    },
  }
}

export function createEditOps(sandbox: Sandbox): EditOperations {
  // Pi's edit tool reads the file, applies exact oldText->newText edits
  // in-process, then writes it back — preserving its uniqueness checks.
  // This is the download -> modify -> upload strategy.
  return {
    readFile: (path) => readFile(sandbox, path),
    writeFile: (path, content) => withRecovery(sandbox, () => sandbox.fs.writeText(path, content)),
    access: async (path) => {
      const { exitCode } = await run(sandbox, `test -r ${shellQuote(path)} && test -w ${shellQuote(path)}`)
      if (exitCode !== 0) throw new Error(`File not readable/writable: ${path}`)
    },
  }
}

export function createLsOps(sandbox: Sandbox): LsOperations {
  return {
    exists: async (path) => {
      const { exitCode } = await run(sandbox, `test -e ${shellQuote(path)}`)
      return exitCode === 0
    },
    stat: async (path) => {
      const q = shellQuote(path)
      // `test -e || exit 1` makes a missing path a real non-zero exit; the
      // `|| echo other` only masks the `test -d` result, which is fine since
      // existence is already decided.
      const { stdout, exitCode } = await run(sandbox, `test -e ${q} || exit 1; test -d ${q} && echo dir || echo other`)
      if (exitCode !== 0) throw new Error(`Path not found: ${path}`)
      const isDir = stdout.trim() === 'dir'
      return { isDirectory: () => isDir }
    },
    readdir: async (path) => {
      const { stdout, exitCode } = await run(sandbox, `ls -1A ${shellQuote(path)}`)
      if (exitCode !== 0) throw new Error(`Failed to read directory: ${path}`)
      return stdout.split('\n').filter((line) => line.length > 0)
    },
  }
}
