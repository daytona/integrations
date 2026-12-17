/**
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tool registration.
 *
 * Each of Pi's built-in tools is replaced with a sandbox-backed variant:
 * - a sandbox is active        -> the tool runs inside it
 * - `--daytona` set, no sandbox -> the call FAILS (never run on your host)
 * - `--daytona` off            -> the extension is dormant, Pi's local tool runs
 *
 * The operation-backed tools (bash/read/write/edit/ls) share one wrapper;
 * find/grep run a dedicated in-sandbox search; preview_url is a custom tool.
 */

import type { Sandbox } from '@daytona/sdk/v2'
import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { type TSchema, Type } from 'typebox'
import { type FindParams, runRemoteFind } from './find-tool.ts'
import { type GrepParams, runRemoteGrep } from './grep-tool.ts'
import { createBashOps, createEditOps, createLsOps, createReadOps, createWriteOps } from './ops.ts'
import { withRecovery } from './sandbox.ts'

/** The bits of the active sandbox the tools need. */
export interface ToolSandbox {
  sandbox: Sandbox
  cwd: string
}

/**
 * Register all tools. `getActive` returns the sandbox bound to the current
 * session, or null when running locally.
 */
export function registerTools(pi: ExtensionAPI, getActive: () => ToolSandbox | null): void {
  const localCwd = process.cwd()
  const localBash = createBashToolDefinition(localCwd)
  const localRead = createReadToolDefinition(localCwd)
  const localWrite = createWriteToolDefinition(localCwd)
  const localEdit = createEditToolDefinition(localCwd)
  const localLs = createLsToolDefinition(localCwd)
  const localFind = createFindToolDefinition(localCwd)
  const localGrep = createGrepToolDefinition(localCwd)

  /**
   * Resolve the sandbox for a tool call. With `--daytona` on but no sandbox, we
   * throw rather than run on the host. With `--daytona` off, return null so the
   * local tool runs (the extension is dormant — it never broke normal Pi usage).
   */
  function requireSandbox(): ToolSandbox | null {
    const active = getActive()
    if (active) return active
    if (pi.getFlag('daytona') === true) {
      throw new Error('Daytona sandbox is unavailable — the tool was NOT run on your host. Restart Pi.')
    }
    return null
  }

  /** Wrap a tool so it runs against the sandbox (built per call) when one is active. */
  function sandboxTool<TParams extends TSchema, TDetails, TState>(
    local: ToolDefinition<TParams, TDetails, TState>,
    makeRemote: (cwd: string, sandbox: Sandbox) => ToolDefinition<TParams, TDetails, TState>,
  ): ToolDefinition<TParams, TDetails, TState> {
    return {
      ...local,
      execute(toolCallId, params, signal, onUpdate, ctx) {
        const active = requireSandbox()
        if (!active) return local.execute(toolCallId, params, signal, onUpdate, ctx)
        // Pi resolves a tool's cwd as `ctx.cwd || cwd`, and ctx.cwd is the HOST
        // session cwd. Sent to the sandbox, that path doesn't exist, and Daytona's
        // exec fails with a misleading "fork/exec <shell>: no such file" (issue
        // #66). So hand the tool a ctx whose cwd is the sandbox cwd. Object.create
        // (not a spread) keeps ctx's other lazy getters live and leaves Pi's
        // object untouched.
        const sandboxCtx: typeof ctx = Object.create(ctx, { cwd: { value: active.cwd } })
        return makeRemote(active.cwd, active.sandbox).execute(toolCallId, params, signal, onUpdate, sandboxCtx)
      },
    }
  }

  pi.registerTool(sandboxTool(localBash, (cwd, sb) => createBashToolDefinition(cwd, { operations: createBashOps(sb) })))
  pi.registerTool(sandboxTool(localRead, (cwd, sb) => createReadToolDefinition(cwd, { operations: createReadOps(sb) })))
  pi.registerTool(
    sandboxTool(localWrite, (cwd, sb) => createWriteToolDefinition(cwd, { operations: createWriteOps(sb) })),
  )
  pi.registerTool(sandboxTool(localEdit, (cwd, sb) => createEditToolDefinition(cwd, { operations: createEditOps(sb) })))
  pi.registerTool(sandboxTool(localLs, (cwd, sb) => createLsToolDefinition(cwd, { operations: createLsOps(sb) })))

  // find and grep can't be redirected via operations: Pi runs fd/ripgrep
  // locally, and Daytona's fs.glob only does basename matching. So we run
  // the search inside the sandbox via dedicated tools.
  pi.registerTool({
    ...localFind,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = requireSandbox()
      if (active) {
        // We can only honor a pre-aborted signal here: Daytona's exec is a
        // single blocking, non-streaming call, so there's no mid-flight cancel
        // and no incremental output for onUpdate to stream.
        if (signal?.aborted) throw new Error('aborted')
        return runRemoteFind(active.sandbox, active.cwd, params as FindParams)
      }
      return localFind.execute(id, params, signal, onUpdate, ctx)
    },
  })

  pi.registerTool({
    ...localGrep,
    async execute(id, params, signal, onUpdate, ctx) {
      const active = requireSandbox()
      if (active) {
        // See find above: only a pre-aborted signal is honorable; Daytona's
        // exec is blocking and non-streaming, so no mid-flight cancel / onUpdate.
        if (signal?.aborted) throw new Error('aborted')
        return runRemoteGrep(active.sandbox, active.cwd, params as GrepParams)
      }
      return localGrep.execute(id, params, signal, onUpdate, ctx)
    },
  })

  // Custom tool: let the agent fetch a port's preview URL itself, so after it
  // starts a server (e.g. `npm run dev &`) it can hand the user a clickable
  // link without them running /sandbox url.
  pi.registerTool({
    name: 'preview_url',
    label: 'Preview URL',
    description:
      'Get the preview URL for a port served inside the Daytona sandbox. ' +
      'Use this after starting a server (e.g. a dev server on port 3000) to give the user a link.',
    promptSnippet: 'Get a browser-openable preview URL for a port served in the sandbox',
    parameters: Type.Object({
      port: Type.Integer({
        minimum: 1,
        maximum: 65535,
        description: 'The port the server listens on inside the sandbox',
      }),
    }),
    async execute(_id, { port }) {
      const active = requireSandbox()
      if (!active) {
        return { content: [{ type: 'text', text: 'No active Daytona sandbox.' }], details: undefined }
      }
      const text = await previewText(active.sandbox, port, pi.getFlag('public') === true)
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })

  // Route user `!` bash commands to the sandbox. When --daytona is set but no
  // sandbox is available, return an error result so the command is NOT run on the
  // host. With --daytona off, return undefined to let Pi run it locally.
  pi.on('user_bash', () => {
    const active = getActive()
    // Route user `!` commands through sandbox operations. Pi runs these with the
    // HOST working directory (sessionManager.getCwd()), which doesn't exist in the
    // sandbox — passing it to Daytona's exec fails its chdir and surfaces as a
    // misleading "fork/exec <shell>: no such file" error. So pin the cwd to the
    // sandbox working dir (active.cwd), where the user expects `!` to run.
    if (active) return { operations: createBashOps(active.sandbox, active.cwd) }
    if (pi.getFlag('daytona') === true) {
      return {
        result: {
          output: 'Daytona sandbox is unavailable — the command was NOT run on your host. Restart Pi.',
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      }
    }
    return
  })
}

/**
 * Expose a sandbox port and describe how to open it. Ports are private by
 * default: the URL opens in a browser signed in to Daytona, and programmatic
 * clients send the token header. `--public` exposes the port publicly instead.
 * The launch's setting wins: a port made public by an earlier `--public` run
 * is made private again.
 */
export async function previewText(sandbox: Sandbox, port: number, isPublic: boolean): Promise<string> {
  if (isPublic) {
    const endpoint = await withRecovery(sandbox, () => sandbox.ports.expose(port, { public: true }))
    return `Preview URL for port ${port}: ${endpoint.url}\nThe port is public: anyone with the URL can open it.`
  }
  const link = await withRecovery(sandbox, async () => {
    await sandbox.ports.expose(port, { public: false })
    return sandbox.ports.previewLink(port)
  })
  // Not expected after the expose above; never print a public URL as private.
  if (!link.token)
    return `Preview URL for port ${port}: ${link.url}\nThe port is public: anyone with the URL can open it.`
  return (
    `Preview URL for port ${port}: ${link.url}\n` +
    `The port is private: it opens in a browser signed in to Daytona. Other clients need the token header:\n` +
    `  curl -H "X-Daytona-Preview-Token: ${link.token}" ${link.url}`
  )
}
