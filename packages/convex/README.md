# Daytona Component for Convex

[![npm version](https://img.shields.io/npm/v/@daytona/convex)](https://www.npmjs.com/package/@daytona/convex)

<!-- START: Include on https://convex.dev/components -->

Run [Daytona](https://www.daytona.com) sandboxes from your Convex backend: create isolated sandboxes, execute shell commands and code, read/write files, and get live preview URLs — with sandbox and execution state tracked in reactive Convex tables your UI can subscribe to.

This is `@daytona/convex` 3.x, which uses the **Daytona v2 API** (`https://api.daytona.com`). For Daytona v0 (`app.daytona.io`) or a self-hosted Daytona, stay on `@daytona/convex@2` — see [Migrating from 2.x](#migrating-from-2x).

```ts
// convex/agent.ts
import { Daytona } from "@daytona/convex";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { action } from "./_generated/server";

const daytona = new Daytona(components.daytona);

export const codeInterpreter = action({
  args: { code: v.string() },
  handler: async (ctx, args) => {
    const { sandboxId } = await daytona.createSandbox(ctx, {
      persistent: false, // deleted after an hour, or 15 idle minutes
    });
    const { result, exitCode } = await daytona.runCode(ctx, {
      sandboxId,
      code: args.code,
      language: "python",
    });
    return { result, exitCode };
  },
});
```

Why a component instead of calling the Daytona API directly?

- **Reactive state** — every sandbox and execution is recorded in component tables. Drive agent UIs ("running…", exit codes, output history) from live Convex queries instead of polling.
- **Isolated bookkeeping** — the component keeps its tables in its own namespace; it can't touch your app's data, and your app manages it through one typed client.
- **No SDK bundle** — the component talks to the Daytona REST API with plain `fetch` in Convex's default runtime: no `"use node"`, no heavy dependencies, fast cold starts.

## Installation

```bash
npm install @daytona/convex
```

Set your Daytona API key on your deployment (create one at [app.daytona.com/dashboard/keys](https://app.daytona.com/dashboard/keys)):

```bash
npx convex env set DAYTONA_API_KEY dtn_...
```

Then create or update `convex/convex.config.ts` in your app. Components can't read your app's env vars, so pass the key down to the component:

```ts
// convex/convex.config.ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import daytona from "@daytona/convex/convex.config.js";

const app = defineApp({
  env: { DAYTONA_API_KEY: v.string() },
});
app.use(daytona, {
  env: { DAYTONA_API_KEY: app.env.DAYTONA_API_KEY },
});

export default app;
```

Passing it by reference means the component always sees the current value, so rotating the key doesn't need a redeploy.

Optional: `DAYTONA_API_URL` overrides the API URL (default `https://api.daytona.com`). Set it the same way; it isn't a secret, so it doesn't need passing down: the client forwards it with each call. The Daytona v0 URL that 2.x used, `https://app.daytona.io/api`, counts as unset, so a value left over from 2.x does no harm.

## Usage

Instantiate the client with the installed component. Credentials resolve from your deployment's environment variables, or pass them explicitly:

```ts
import { Daytona } from "@daytona/convex";
import { components } from "./_generated/api";

const daytona = new Daytona(components.daytona);
// or: new Daytona(components.daytona, { apiKey: "dtn_..." })
```

`runBackground` is the exception: it always uses the key passed down to the component in `convex.config.ts`.

### Sandbox lifecycle

```ts
export const create = action({
  args: {},
  handler: async (ctx) => {
    return await daytona.createSandbox(ctx, {
      autoStopInterval: 15,     // stop after 15 idle minutes (the default; 0 disables)
      userKey: "user_123",      // scope sandboxes to a user/agent (see below)
    });
    // → { sandboxId: "sbx_…", state: "started" }
  },
});
```

Sandboxes are **persistent** by default: they keep their disk across stop/start and their memory across pause/resume, and Daytona never deletes them on its own. Every sandbox has a lifetime: a persistent one is stopped after 24 hours (`lifetimeSeconds`, default 86400 — the plan maximum on most organizations), and the clock restarts every time it starts. Pass `persistent: false` for a throwaway sandbox: it is deleted when its lifetime ends (default 1 hour) or it goes idle, and it can't be stopped or paused.

```ts
await daytona.createSandbox(ctx, { persistent: false, lifetimeSeconds: 600 });
```

Sandboxes boot Daytona's base image (Debian, Python 3.12, git, curl; root user, home `/root`) unless you pass an image:

```ts
await daytona.createSandbox(ctx, { image: "my-image" });                 // a registered image name or img_… ID
await daytona.createSandbox(ctx, { imageRef: "python:3.12-slim" });      // a registry reference, pulled first
await daytona.createSandbox(ctx, { cpu: 2, memory: 4, disk: 20 });        // cores (1 core = 2 vCPUs), GiB, GiB
```

`imageRef` registers the reference as an image in your project and waits until it's ready (`imageTimeoutMs`, default 10 minutes) before creating the sandbox; pulling the same reference again reuses that image. Build images from Dockerfiles with the Daytona SDK, CLI, or dashboard, and pass their name as `image`.

Creates are retried on transient failures with an idempotency key, so a retry never creates a second sandbox. If your own code retries `createSandbox` (say, after an action timeout), pass the same `idempotencyKey` each time to get the same sandbox back. That includes a create Daytona gave up on: for an hour, the same key returns the failed sandbox, so use a new key (or delete the sandbox) to try again.

When Daytona has no free capacity, a create or start is accepted and waits for capacity, for up to 24 hours. `waitTimeoutMs` (default 60 seconds) only bounds how long your action waits: the request goes on after it, `deleteSandbox` cancels a create, and `stopSandbox` cancels a start. Pass `queueTimeoutSeconds` to `createSandbox` or `startSandbox` to have Daytona give up sooner: the create then fails with `queue_timed_out` (or `boot_timed_out`, when it was placed but did not finish booting, or `image_build_timed_out`, when the image build it waited for timed out), and a started sandbox is `stopped` (or `paused`) again with its data kept, with `QUEUE_TIMEOUT` in the error. A sandbox whose start is already pending is waited for as it is: `queueTimeoutSeconds` does not change it.

To share or persist files across sandboxes, mount [Daytona volumes](https://www.daytona.com/docs/volumes.md). Volumes can only be mounted when a sandbox is created; create the volume itself with the Daytona SDK, CLI, or dashboard:

```ts
await daytona.createSandbox(ctx, {
  volumes: [
    { volume: "shared-models", mountPath: "/mnt/models", readOnly: true }, // volume name or vol_… ID
    { volume: "tenants", mountPath: "/mnt/data", subpath: "users/alice" }, // only this prefix
  ],
});
```

Daytona currently refuses to pause a sandbox that has a volume attached (409 `CONFLICT`); stop it instead.

Also available: `startSandbox` (starts a stopped sandbox, resumes a paused one), `stopSandbox`, `pauseSandbox`, `deleteSandbox`, and `refreshSandbox` (re-syncs remote state into the component's tables; returns `null` if the sandbox no longer exists). Stopping and pausing need a persistent sandbox.

Sandbox records store the state under the Daytona SDKs' names — `started`, `stopped`, `paused`, `destroyed`, `error`, and the transitions `creating`, `starting`, `stopping`, `pausing`, `destroying` — plus Daytona's raw `status` (`running`, `deleted`, …), the `image`, `region`, and whether the sandbox is `persistent`.

### Run commands and code

```ts
const { executionId, exitCode, result, stdout, stderr } = await daytona.run(ctx, {
  sandboxId,
  command: "python train.py",
  cwd: "/root/project",
  envs: { EPOCHS: "3" },
  timeoutSeconds: 300,
});

const py = await daytona.runCode(ctx, {
  sandboxId,
  code: "import math\nprint(sum(range(10)))\nmath.pi",
  language: "python", // or "javascript" / "typescript" (run on Deno)
});
// py.result → "45\n"; py.outputs → [{ "text/plain": "3.141592653589793" }]
```

`result` holds stdout and stderr in the order they were written; `stdout` and `stderr` are also returned separately. `runCode` also returns `outputs` — displayed values and the last expression's value as MIME bundles (charts arrive as `image/png`, base64) — and `error` (`{ name, value, traceback }`) when the code raised.

Code runs share one interpreter per sandbox, so variables and imports persist between `runCode` calls. Pass `isolated: true` (or `envs`) to run in a fresh interpreter instead; it's slower, as a new kernel starts for the run.

A stopped sandbox is started (and a paused one resumed) transparently first — disable with `autoStart: false`. Every call records an execution row (`running` → `completed`/`failed`) with truncated output, so history and status are queryable.

For long-running commands, `runBackground` starts the command as a sandbox process and returns immediately. The launch action isn't held open for the command's duration, and the command isn't bound to the 10-minute action ceiling: a chain of short scheduled actions long-polls the process instead, appending new output to the execution row and recording the exit code the moment the command exits.

```ts
const { executionId } = await daytona.runBackground(ctx, {
  sandboxId,
  command: "python train.py",
  cwd: "/root/project",
  envs: { EPOCHS: "30" },
});
// Watch it reactively: the poller streams output into the row while it runs
// and records the exit code when it finishes.
export const training = query({
  // Component table IDs cross the boundary as plain strings.
  args: { executionId: v.string() },
  handler: async (ctx, args) => daytona.getExecution(ctx, args),
});
```

To let your backend react when the command finishes (instead of polling the row), pass an `onComplete` mutation — the component invokes it on every terminal state (`completed`, `failed`, or `cancelled`) with the outcome and an optional `context` you supply:

```ts
const { executionId } = await daytona.runBackground(ctx, {
  sandboxId,
  command: "cargo build",
  onComplete: internal.build.buildFinished, // (ctx, { executionId, status, exitCode, result, error, context })
  onCompleteContext: { appId },
  minPollMs: 500,    // first long-poll window, doubled each poll (default 1000, min 250)
  maxPollMs: 30_000, // longest long-poll window (default 60000, max 300000)
});
```

Each poll waits up to its window for the command to exit and returns as soon as it does, so a longer window means fewer, longer-held actions, not a later finish; new output reaches the row once per window.

Cancel a running background execution with `daytona.cancelExecution(ctx, { executionId })` — it kills the command (and every process it started), marks the row `cancelled`, and fires the `onComplete` handler.

While a background command runs, the sandbox counts as active (Daytona counts both a running command and the poller's long-polls as activity), so it isn't stopped for being idle. If the sandbox stops or pauses while the command runs (at the end of its lifetime, or on a `stopSandbox`/`pauseSandbox` call), the command's process can no longer be followed, and its execution is marked `failed`.

`runBackground` needs the key passed down as shown in [Installation](#installation). Its poller runs from the scheduler, outside any of your calls, so it reads `DAYTONA_API_KEY` from the component's env on every poll instead of carrying it in scheduled function args.

### Reactive state

These read the component's tables — no Daytona API call, and they update live:

```ts
export const sandboxes = query({
  args: {},
  handler: async (ctx) => daytona.listSandboxes(ctx, { userKey: "user_123" }),
});

export const executions = query({
  args: { sandboxId: v.string() },
  handler: async (ctx, args) => daytona.listExecutions(ctx, args),
});
```

Also: `getSandbox`, `getExecution`.

### Files

Paths must be absolute. The default user is `root`, with home `/root`.

```ts
await daytona.writeFile(ctx, { sandboxId, path: "/root/app.py", content });
const text = await daytona.readFile(ctx, { sandboxId, path: "/root/app.py" });
const entries = await daytona.listFiles(ctx, { sandboxId, path: "/root" });
await daytona.deleteFile(ctx, { sandboxId, path: "/root/tmp", recursive: true });
```

`readFile`/`writeFile` move content as UTF-8 strings — the right default for code, configs, and logs. For binary files (images, PDFs, archives), use the byte variants, which pass raw `ArrayBuffer`s through untouched:

```ts
const png = await daytona.readFileBytes(ctx, { sandboxId, path: "/root/chart.png" });
await ctx.storage.store(new Blob([png], { type: "image/png" })); // e.g. into Convex file storage

await daytona.writeFileBytes(ctx, { sandboxId, path: "/root/data.zip", content: zipBuffer });
```

Either way, file content crosses the Convex function boundary, so keep individual files under Convex's 16 MiB argument/return limits.

### Preview URLs

Servers in the sandbox must listen on `0.0.0.0` to be reachable.

```ts
// Signed (default): the token is part of the URL. Daytona's default lifetime is 60 s.
const { url, expiresAt } = await daytona.getPreviewUrl(ctx, { sandboxId, port: 3000, expiresInSeconds: 3600 });

// Private: send the token in the `x-daytona-preview-token` header with each request
// (a browser that opens the URL is asked to sign in to Daytona instead).
const { url, token } = await daytona.getPreviewUrl(ctx, { sandboxId, port: 3000, signed: false });

// Public: anyone with the URL can open it, until you make it private again.
const { url } = await daytona.exposePort(ctx, { sandboxId, port: 3000, public: true });
```

### Authorization

Components can't see your app's `ctx.auth` — authenticate callers in your own functions and scope sandboxes with `userKey`:

```ts
export const mySandboxes = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    return await daytona.listSandboxes(ctx, { userKey: identity.subject });
  },
});
```

### Keeping sandbox state in sync (webhooks)

Sandbox records reflect what the component last observed. When Daytona changes a sandbox on its own (idle stop, end of its lifetime), the record lags until you call `refreshSandbox`. To keep the `sandboxes` table in sync in real time, connect a Daytona webhook. It's opt-in, and it takes three steps:

**1. Mount the component's webhook route and pass the secret down** in `convex/convex.config.ts`:

```ts
const app = defineApp({
  env: {
    DAYTONA_API_KEY: v.string(),
    DAYTONA_WEBHOOK_SECRET: v.optional(v.string()),
  },
});
app.use(daytona, {
  httpPrefix: "/daytona/",
  env: {
    DAYTONA_API_KEY: app.env.DAYTONA_API_KEY,
    DAYTONA_WEBHOOK_SECRET: app.env.DAYTONA_WEBHOOK_SECRET,
  },
});
```

**2. Create a webhook endpoint in the [Daytona Dashboard](https://app.daytona.com/dashboard/webhooks)** ([webhook docs](https://www.daytona.com/docs/webhooks.md)): click **Enable webhooks** if they aren't on yet, then **Create Endpoint** with:

- **URL**: `https://<your-deployment>.convex.site/daytona/webhook` (your deployment's HTTP actions URL, plus the prefix above)
- **Events**: `v2.sandbox.status_changed` and `v2.sandbox.created`. The component ignores every other event, so subscribing to anything else only creates extra deliveries.

Create the endpoint in the **same Daytona organization as your `DAYTONA_API_KEY`**: webhooks are per organization, so an endpoint in another org never receives your sandboxes' events. Managing webhooks needs a signed-in user with `write:organization`; API keys can't.

**3. Copy the endpoint's signing secret into your deployment.** Daytona generates a signing secret (starting with `whsec_`) for each endpoint and signs every delivery with it. Open your endpoint in the dashboard's **Webhooks** page to copy it, then set it on your Convex deployment:

```bash
npx convex env set DAYTONA_WEBHOOK_SECRET whsec_...
```

From then on, every state change Daytona makes shows up in `getSandbox`/`listSandboxes` as it happens. For example, `listSandboxes(ctx, { state: "started" })` becomes an accurate live count. Every delivery's signature is verified (deliveries older than 5 minutes are rejected as possible replays). Duplicate and out-of-order deliveries are handled automatically: events are ordered by the time they occurred (`occurred_at`, to the microsecond). Events for sandboxes this deployment doesn't track are acknowledged and ignored, since an endpoint receives every sandbox in your organization. If the secret isn't set, the route refuses all deliveries.

### Limits & long-running work

- Convex actions time out after 10 minutes, so synchronous `run`/`runCode` commands are always bounded below that ceiling: `timeoutSeconds` defaults to 540 and is capped at 570. For longer jobs, use `runBackground` — it has no duration bound and holds no action open between polls.
- Sandbox and execution rows are kept as audit history. They never clean themselves up — prune them in batches with `daytona.purgeSandboxes(ctx, { olderThanMs })` and `daytona.purgeExecutions(ctx, { olderThanMs })` (each call returns `hasMore`; terminal rows only, remote sandboxes untouched). `listSandboxes` accepts a `state` filter (e.g. `"started"` for a live count) and `listSandboxesPaginated` provides cursor pagination.
- Stored execution output is truncated (64 KB); the action's return value carries up to 4 MB.
- Sandboxes cost money while they run, and persistent sandboxes keep their disk until you delete them: keep `autoStopInterval` on, and delete sandboxes you're done with. `refreshSandbox` reconciles a record on demand; [webhooks](#keeping-sandbox-state-in-sync-webhooks) keep all records in sync automatically.

See [example/convex/example.ts](./example/convex/example.ts) for a complete example app.

## Migrating from 2.x

3.0 moves the component from the Daytona v0 API (`app.daytona.io`) to the **Daytona v2 API** (`api.daytona.com`). Your existing API key keeps working. If you need Daytona v0 or a self-hosted Daytona, stay on `@daytona/convex@2`:

```bash
npm install @daytona/convex@2
```

What changes:

| 2.x | 3.x |
|---|---|
| `snapshot: "name"` | `image: "name"` (a registered image; Daytona v0 snapshots were imported into v2 as images) |
| `image: "python:3.12"` (built from a Dockerfile) | `imageRef: "python:3.12"` (pulled as a project image first) |
| `cpu`/`memory`/`disk` only with `image` | allowed with any image; `cpu` is in cores (1 core = 2 vCPUs) |
| `target: "us"` | `region: "us"` |
| `public: true` | `exposePort({ sandboxId, port, public: true })`, per port |
| `autoStopInterval` (minutes) | unchanged (default 15; 0 disables) |
| `autoDeleteInterval` | `persistent: false` + `lifetimeSeconds` |
| `autoArchiveInterval` | removed (no archiving on v2) |
| sandboxes live until deleted | persistent sandboxes stop after `lifetimeSeconds` (default 24 h; restarts on start) |
| `volumes: [{ volumeId, mountPath, subpath }]` | `volumes: [{ volume, mountPath, subpath, readOnly }]` |
| default user `daytona`, home `/home/daytona` | default user `root`, home `/root`; relative paths are refused |
| `runCode({ argv })` | removed: pass inputs through `envs` or the code |
| `runCode` result `{ exitCode, result }` | also `stdout`, `stderr`, `outputs` (MIME bundles), `error`; code runs share an interpreter unless `isolated` |
| `run` result `{ exitCode, result }` | also `stdout`, `stderr` |
| `runBackground` polls on a backoff (`maxPollMs` default 10 s) | long-polls the command (`maxPollMs` is the longest wait, default 60 s, max 300 s) |
| `getPreviewUrl` default lifetime from the API | Daytona v2's default is 60 s: pass `expiresInSeconds` |
| — | `pauseSandbox`, `exposePort` |
| webhook event `sandbox.state.updated` | `v2.sandbox.status_changed` and `v2.sandbox.created`: update your endpoint's event subscription |
| `DAYTONA_API_URL` default `https://app.daytona.io/api` | default `https://api.daytona.com` (the old value counts as unset) |

The removed create arguments (`snapshot`, `target`, `public`, `autoArchiveInterval`, `autoDeleteInterval`) throw an error that names the replacement.

Records 2.x wrote stay readable, but they refer to Daytona v0 sandboxes that the v2 API doesn't know: `refreshSandbox` marks them `destroyed`, and background executions 2.x started are marked `failed` on their next poll. Clear them with `purgeSandboxes`/`purgeExecutions` once you've moved over.

Found a bug? Feature request? [File it here](https://github.com/daytona/integrations/issues).

<!-- END: Include on https://convex.dev/components -->

## Development

This package lives in the [`daytona/integrations`](https://github.com/daytona/integrations) monorepo under `packages/convex` and is self-contained (own `package.json`, lockfile, no workspace tooling).

```bash
git clone https://github.com/daytona/integrations
cd integrations/packages/convex
npm install
```

The component's `src/component/_generated` code is committed; regenerate it after changing component functions:

```bash
npx convex init           # one-time: bootstrap a local anonymous deployment
npm run codegen           # component codegen (src/component/_generated)
npx convex codegen        # example app codegen (example/convex/_generated)
```

Checks:

```bash
npm run build             # compile to dist/
npm run typecheck         # package sources
npm run typecheck:example # example app (needs codegen above)
npm test                  # offline unit tests (mocked Daytona API)
npm run test:live         # live E2E: local Convex deployment + real Daytona v2 (needs DAYTONA_API_KEY)
```

`npm run dev` starts a Convex dev deployment serving the example app — set `DAYTONA_API_KEY` on it to exercise the component against real sandboxes.

### Publishing

Releases are automated with [release-please](https://github.com/googleapis/release-please): merging this package's Release PR tags it and publishes to npm (public, with provenance) from the repo's release workflow.

## License

Apache-2.0
