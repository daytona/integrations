/*
 * Copyright Daytona Platforms Inc.
 * SPDX-License-Identifier: Apache-2.0
 */

import { CopilotRuntime, copilotRuntimeNextJSAppRouterEndpoint } from '@copilotkit/runtime'
import { BuiltInAgent, defineTool } from '@copilotkit/runtime/v2'
import { createOpenAI } from '@ai-sdk/openai'
import { Daytona } from '@daytona/sdk'
import { DISABLED } from '@daytona/sdk/v2'
import type { NextRequest } from 'next/server'
import { z } from 'zod'

/*
 * ── Daytona: code execution ────────────────────────────────────────────────
 * The Stripe Projects Daytona provider exports prefixed vars after
 * `stripe projects add daytona/sandbox` + `stripe projects env --pull`:
 *   DAYTONA_SANDBOX_API_KEY, DAYTONA_SANDBOX_API_URL, DAYTONA_SANDBOX_ORGANIZATION_ID
 * The Daytona SDK reads the unprefixed DAYTONA_API_KEY. We bridge both forms
 * here, so the template runs whether you provisioned through Stripe Projects or
 * set a raw DAYTONA_API_KEY.
 *
 * DAYTONA_SANDBOX_API_URL and DAYTONA_SANDBOX_ORGANIZATION_ID are intentionally
 * not bridged: the Daytona v2 API used here targets Daytona Cloud only and has
 * no organization id (the API key selects the project).
 */
if (!process.env.DAYTONA_API_KEY && process.env.DAYTONA_SANDBOX_API_KEY) {
  process.env.DAYTONA_API_KEY = process.env.DAYTONA_SANDBOX_API_KEY
}

const daytona = new Daytona({
  apiKey: process.env.DAYTONA_API_KEY || process.env.DAYTONA_SANDBOX_API_KEY,
})

/*
 * The default Daytona image has no Node.js, so sandboxes boot from a Node image
 * (node, npm, git, python3). Override with DAYTONA_IMAGE (any registry image).
 * Pulling the same ref again returns the same image, so it is pulled once per
 * server process and reused.
 */
const SANDBOX_IMAGE = process.env.DAYTONA_IMAGE || 'node:22-bookworm'

// Hard lifetime of a sandbox: it is deleted this long after creation, even if
// it is in use. The agent creates a new one when a tool reports it is gone.
const SANDBOX_TIMEOUT_SECONDS = 60 * 60

let sandboxImageId: Promise<string> | undefined
function resolveSandboxImage(): Promise<string> {
  sandboxImageId ??= daytona.v2.images.pull(SANDBOX_IMAGE).then(
    (image) => image.id,
    (error) => {
      sandboxImageId = undefined
      throw error
    },
  )
  return sandboxImageId
}

/*
 * ── OpenRouter: the LLM brain ──────────────────────────────────────────────
 * OpenRouter exposes an OpenAI-compatible Chat Completions API, so we point the
 * AI SDK's OpenAI client at it. Two things matter:
 *  1. We call `.chat(model)` (NOT the default `openrouter(model)`). The default
 *     resolves to the OpenAI *Responses* API (POST /responses), which OpenRouter
 *     does not implement. `.chat()` targets POST /chat/completions, which it does.
 *  2. The key is read from OPENROUTER_API_KEY (manual setup). When provisioned
 *     via `stripe projects add openrouter/api`, it's exported as
 *     OPENROUTER_API_API_KEY (the `api` service key, not OPENROUTER_PLAN_API_KEY).
 */
function resolveOpenRouterKey(): string | undefined {
  // `||` (not `??`) so a blank OPENROUTER_API_KEY placeholder from .env.example
  // falls through to the Stripe-provisioned OPENROUTER_API_API_KEY.
  return process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_API_API_KEY
}

const openrouterHeaders: Record<string, string> = {
  // Optional attribution shown on your OpenRouter activity dashboard.
  'X-Title': process.env.OPENROUTER_SITE_NAME || 'Daytona Coding Agent',
}
if (process.env.OPENROUTER_SITE_URL) {
  openrouterHeaders['HTTP-Referer'] = process.env.OPENROUTER_SITE_URL
}

const openrouter = createOpenAI({
  apiKey: resolveOpenRouterKey(),
  baseURL: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
  headers: openrouterHeaders,
})

// Any model id from https://openrouter.ai/models. Override with OPENROUTER_MODEL.
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-4.5'

const SYSTEM_PROMPT = `You are a coding agent with shell access to a fresh Daytona sandbox.

The user can ask you anything a developer might do at a terminal: build apps, debug or analyze code, run scripts, work with data, install packages, write tests, whatever fits the request.

Work under the sandbox home directory that createSandbox returns as \`home\` (usually /root) by default, and always pass absolute paths to the file tools. Reuse the same sandboxId across every tool call. The sandbox is ephemeral: it auto-deletes after a period of inactivity and at the latest one hour after it was created; if a tool call fails because the sandbox no longer exists, call createSandbox again and continue with the new sandboxId.

When the user wants to see a running web app:

1. Prefer a modern, maintained scaffolder. Vite is the safest default for React/TS/SPA work; use \`npm create vite@latest <name> -- --template react-ts --yes\` or similar. Avoid \`create-react-app\`; it is deprecated and has very slow first-compile times.

2. ALWAYS bind the dev server to 0.0.0.0 or the Daytona proxy will not reach it. Cheat sheet:
   - Vite: \`vite --host 0.0.0.0 --port 5173\` (CLI flag) AND write a \`vite.config.ts\` with \`server: { host: '0.0.0.0', port: 5173, strictPort: true, allowedHosts: true, hmr: { clientPort: 443, protocol: 'wss' } }\`. \`allowedHosts: true\` is required: the proxy forwards an internal host name that Vite otherwise blocks with a 403. The \`hmr\` settings keep HMR working through the HTTPS proxy.
   - Next.js: \`next dev -H 0.0.0.0 -p 3000\`.
   - Express / Node: \`app.listen(PORT, '0.0.0.0')\`.
   - Flask: \`flask run --host 0.0.0.0 --port 5000\`.
   - FastAPI / Uvicorn: \`uvicorn main:app --host 0.0.0.0 --port 8000\`.

3. Use startWebServer with the dev-server command and its port. It starts the server in the background, waits for the port to be reachable, and returns the preview URL in one shot.

Reply to the user with one short sentence per turn. The tool cards in the chat carry the visual feedback.`

const createSandbox = defineTool({
  name: 'createSandbox',
  description:
    'Create a fresh Daytona sandbox (Node.js, npm, git and Python preinstalled). Call ONCE at session start; reuse the returned sandboxId for every subsequent tool call, and work under the returned home directory. Optionally inject environment variables, labels, or change the auto-stop interval.',
  parameters: z.object({
    envVars: z
      .record(z.string())
      .optional()
      .describe(
        'Environment variables to set inside the sandbox. Use this when the user provides API keys or other secrets the project needs.',
      ),
    labels: z.record(z.string()).optional().describe('Optional labels for organization-level sandbox tracking.'),
    autoStopInterval: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Minutes of inactivity before the sandbox auto-stops (and is deleted). 0 disables, default 15. The sandbox is deleted one hour after creation regardless.',
      ),
  }),
  execute: async ({ envVars, labels, autoStopInterval = 15 }) => {
    const sandbox = await daytona.v2.create(await resolveSandboxImage(), {
      env: envVars,
      labels,
      lifecyclePolicy: {
        timeoutSeconds: SANDBOX_TIMEOUT_SECONDS,
        onTimeout: 'delete',
        ...(autoStopInterval > 0
          ? { idleExpirySeconds: autoStopInterval * 60, onIdleTimeout: 'delete' }
          : { idleExpirySeconds: DISABLED }),
      },
    })
    const home = await sandbox.exec('printf %s "$HOME"')
    return { sandboxId: sandbox.id, home: home.stdout || '/root' }
  },
})

const runCommand = defineTool({
  name: 'runCommand',
  description:
    'Execute a shell command in the sandbox. Set background:true for long-lived fire-and-forget processes (test watchers, build watchers, log followers) the agent will not need to interact with again. Use plain commands (rm, mv, mkdir, chmod, ...) for filesystem ops that do not need structured output. For dev servers the user should see in a browser, use startWebServer instead — it returns the preview URL atomically.',
  parameters: z.object({
    sandboxId: z.string(),
    command: z.string().describe('Shell command. Use && to chain. Absolute paths or `cd /root/app && ...`.'),
    background: z
      .boolean()
      .optional()
      .describe(
        'Run asynchronously and return immediately. Use for long-lived non-preview processes such as watchers or log tails; for user-visible dev servers, use startWebServer.',
      ),
  }),
  execute: async ({ sandboxId, command, background }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    if (background) {
      const handle = await sandbox.process.start(command)
      return { background: true, processId: handle.id, command }
    }
    const result = await sandbox.exec(command)
    // A process killed by a signal or a timeout has no exit code.
    return { exitCode: result.exitCode ?? -1, stdout: result.output, command }
  },
})

const writeFile = defineTool({
  name: 'writeFile',
  description: 'Write a file with the FULL new content. Overwrites if it exists.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string().describe('Absolute path, e.g. "/root/app/src/App.tsx".'),
    content: z.string().describe('Complete new file content.'),
  }),
  execute: async ({ sandboxId, path, content }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    await sandbox.fs.writeText(path, content)
    return { path, bytesWritten: Buffer.byteLength(content) }
  },
})

const readFile = defineTool({
  name: 'readFile',
  description: 'Read a file from the sandbox and return its text content.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string().describe('Absolute path to the file in the sandbox.'),
  }),
  execute: async ({ sandboxId, path }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const buf = Buffer.from(await sandbox.fs.readBytes(path))
    return { path, content: buf.toString('utf-8'), bytes: buf.length }
  },
})

const listFiles = defineTool({
  name: 'listFiles',
  description: 'List the contents of a directory in the sandbox.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string().describe('Absolute directory path, e.g. "/root/app".'),
  }),
  execute: async ({ sandboxId, path }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const files = await sandbox.fs.list(path)
    return {
      path,
      entries: files.items.map((f) => ({
        name: f.name,
        isDir: f.isDir,
        size: f.size,
        permissions: f.permissions,
      })),
    }
  },
})

const findFiles = defineTool({
  name: 'findFiles',
  description: 'Search file CONTENTS for a literal text (grep-like). Returns file:line:content matches.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string().describe('Absolute directory to search under.'),
    pattern: z.string().describe('Literal text to match against file contents (not a regex).'),
  }),
  execute: async ({ sandboxId, path, pattern }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const result = await sandbox.fs.grep(path, pattern)
    return { pattern, matches: result.items }
  },
})

const searchFiles = defineTool({
  name: 'searchFiles',
  description:
    'Search file NAMES with a glob pattern (find-like), recursively under a directory. Returns matching paths.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string().describe('Absolute directory to search under (searched recursively).'),
    pattern: z
      .string()
      .describe(
        'Glob matched against each base name, e.g. "*.tsx". Only * and ? are supported; do not include directories.',
      ),
  }),
  execute: async ({ sandboxId, path, pattern }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    // The search is already recursive and matches base names, so a leading
    // `**/` (as in "**/*.tsx") would otherwise match nothing.
    const result = await sandbox.fs.glob(path, pattern.replace(/^(\*\*\/)+/, ''))
    return { pattern, files: result.items }
  },
})

const replaceInFiles = defineTool({
  name: 'replaceInFiles',
  description:
    'Codemod-style find-and-replace across multiple files in one call. Use instead of readFile + writeFile for bulk renames.',
  parameters: z.object({
    sandboxId: z.string(),
    files: z.array(z.string()).min(1).describe('Absolute file paths to apply the replacement in.'),
    pattern: z.string().describe('Literal text to find (not a regex).'),
    newValue: z.string().describe('Replacement text.'),
  }),
  execute: async ({ sandboxId, files, pattern, newValue }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const results = await sandbox.fs.replace(files, pattern, newValue)
    return {
      pattern,
      newValue,
      results: results.items.map((r) => ({
        file: r.file,
        success: r.success,
        error: r.error,
      })),
    }
  },
})

const getFileDetails = defineTool({
  name: 'getFileDetails',
  description: 'Get metadata (size, mode, owner, modifiedAt) for a file or directory.',
  parameters: z.object({
    sandboxId: z.string(),
    path: z.string(),
  }),
  execute: async ({ sandboxId, path }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const info = await sandbox.fs.stat(path)
    return {
      path,
      name: info.name,
      isDir: info.isDir,
      size: info.size,
      mode: info.mode,
      permissions: info.permissions,
      owner: info.owner,
      group: info.group,
      modifiedAt: info.modifiedAt,
    }
  },
})

const startWebServer = defineTool({
  name: 'startWebServer',
  description:
    'Start a dev server in the background AND return its public preview URL in ONE call. Blocks for up to 90 seconds while polling the dev server logs and port for a ready signal, so the iframe in the chat works as soon as this tool returns. Use for ANY hosted process the user should see in a browser (Vite, Next.js, Express, Flask, FastAPI, ...). Do NOT use runCommand({background: true}) for this; that will not return the URL and may end the turn before the server is ready.',
  parameters: z.object({
    sandboxId: z.string(),
    command: z
      .string()
      .describe(
        "Shell command that starts the dev server, e.g. 'cd /root/app && npm run dev'. Bind to 0.0.0.0 so the Daytona proxy can reach it.",
      ),
    port: z
      .number()
      .describe(
        'Port the dev server will listen on. The command you pass should pin the port explicitly (CLI flag like `--port 5173`, env var like `PORT=3000`, or an `app.listen(N)` call) so this value is deterministic. Defaults if you do not pin: Vite 5173, Next.js 3000, Flask 5000, FastAPI/Uvicorn 8000, CRA 3000.',
      ),
  }),
  execute: async ({ sandboxId, command, port }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const bg = await sandbox.process.start(command)

    const urlPattern = new RegExp(`https?:\\/\\/[\\w\\.\\-\\[\\]:]+:${port}\\b`, 'i')
    const phrasePattern = new RegExp(
      `\\b(?:ready|listening|listen|started|running|serving)\\b[^\\n]{0,80}\\b${port}\\b|\\b${port}\\b[^\\n]{0,80}\\b(?:ready|listening|listen|started|running|serving)\\b`,
      'i',
    )
    // The sandbox can report a listener only for ports 3000-9999; that also
    // catches servers whose output is buffered (e.g. `python3 -m http.server`).
    const canProbePort = port >= 3000 && port <= 9999
    const deadline = Date.now() + 90_000
    let output = ''
    let cursor: string | undefined
    while (Date.now() < deadline) {
      const page = await bg.logs({ cursor })
      cursor = page.nextCursor ?? cursor
      output += page.items.map((frame) => frame.data).join('')
      if (urlPattern.test(output) || phrasePattern.test(output)) break
      if (page.eof) {
        // The command ended without a ready signal. A command that backgrounds the
        // server (`... &`) exits 0 while the server is still starting, so only a
        // failed exit is final.
        const info = await bg.get()
        if (info.reason !== 'exited' || info.exitCode !== 0) {
          throw new Error(
            `The dev server command ended (${info.reason}${info.exitCode !== undefined ? `, exit code ${info.exitCode}` : ''}) before port ${port} was ready. Output:\n${output.slice(-4000)}`,
          )
        }
        if (!canProbePort) break
      }
      if (canProbePort && (await sandbox.ports.isInUse(port))) break
      await new Promise((r) => setTimeout(r, 750))
    }

    // Previews are private by default; make this port public so the chat iframe
    // loads it without a token.
    const preview = await sandbox.ports.expose(port, { public: true })
    return {
      sandboxId,
      port,
      url: preview.url,
      processId: bg.id,
      command,
    }
  },
})

const getPreviewUrl = defineTool({
  name: 'getPreviewUrl',
  description:
    'Get the public preview URL for a port on the sandbox. The port is opened automatically if it was closed. Call after starting a hosted process the user should see in a browser.',
  parameters: z.object({
    sandboxId: z.string(),
    port: z.number().describe('Port the hosted process is listening on.'),
  }),
  execute: async ({ sandboxId, port }) => {
    const sandbox = await daytona.v2.get(sandboxId)
    const preview = await sandbox.ports.expose(port, { public: true })
    return { url: preview.url, port }
  },
})

const agent = new BuiltInAgent({
  // `.chat()` → OpenRouter's OpenAI-compatible /chat/completions endpoint.
  model: openrouter.chat(OPENROUTER_MODEL),
  prompt: SYSTEM_PROMPT,
  tools: [
    createSandbox,
    runCommand,
    writeFile,
    readFile,
    listFiles,
    findFiles,
    searchFiles,
    replaceInFiles,
    getFileDetails,
    startWebServer,
    getPreviewUrl,
  ],
  maxSteps: 30,
})

const copilotRuntime = new CopilotRuntime({
  agents: { default: agent },
})

// The Daytona SDK needs Node APIs — pin this route to the Node.js runtime (not Edge).
export const runtime = 'nodejs'

// The agent loop (up to maxSteps tool calls) runs server-side inside this request.
// 300s is allowed on Hobby and Pro with Fluid Compute (Vercel's default); Pro/
// Enterprise can extend further. Responses stream, so most builds finish sooner.
export const maxDuration = 300

export const POST = async (req: NextRequest) => {
  const { handleRequest } = copilotRuntimeNextJSAppRouterEndpoint({
    runtime: copilotRuntime,
    endpoint: '/api/copilotkit',
  })
  return handleRequest(req)
}
