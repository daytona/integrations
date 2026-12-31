# @daytona/n8n-nodes-daytona

The official [Daytona](https://www.daytona.io) community node for [n8n](https://n8n.io).

## Overview

[Daytona](https://www.daytona.io) provides secure, elastic sandbox infrastructure for AI agents. Each sandbox is a complete, isolated environment that is fully programmable, spun up on demand, and built for autonomous use without human intervention.

Using n8n, you can integrate Daytona into any automated workflow: create sandboxes from images, manage the full sandbox lifecycle (stop/start, pause/resume), execute code and shell commands, expose running services via preview URLs, drive a complete Git pipeline (clone, status, add, commit, push, pull, checkout), and manage the sandbox filesystem (upload, download, list, move, delete, folder creation), all as composable steps alongside thousands of other n8n nodes.

Since 1.0.0 the node uses the **Daytona v2 API** (`https://api.daytona.com`). Workflows built with 0.1.x keep running on node version 1, which uses the deprecated v0 API; see [Node versions](#node-versions) and [Migrating from 0.1.x](#migrating-from-01x).

## Contents

- [@daytona/n8n-nodes-daytona](#daytonan8n-nodes-daytona)
  - [Overview](#overview)
  - [Contents](#contents)
  - [Installation](#installation)
  - [Credentials](#credentials)
  - [Node versions](#node-versions)
  - [Operations](#operations)
    - [Sandbox lifetime and persistence](#sandbox-lifetime-and-persistence)
    - [Operation behavior notes](#operation-behavior-notes)
    - [AI Agent integration](#ai-agent-integration)
  - [Migrating from 0.1.x](#migrating-from-01x)
  - [Examples](#examples)
  - [Compatibility](#compatibility)
  - [Development](#development)
    - [Tests](#tests)
    - [Lint + build](#lint--build)
  - [Resources](#resources)
  - [License](#license)

## Installation

Install from inside n8n:

1. Go to **Settings → Community Nodes**.
2. Click **Install a community node**.
3. Enter `@daytona/n8n-nodes-daytona` and click **Install**.
4. The Daytona node appears in the node search panel after refresh.

For local development against an unpublished version, see [Development](#development).

## Credentials

Create an API key at [app.daytona.io/dashboard/keys](https://app.daytona.io/dashboard/keys), then add a **Daytona API** credential in n8n.

| Field | Required | Description |
|---|---|---|
| **API Key** | Yes | Bearer token from the Daytona dashboard. Stored encrypted by n8n. Existing keys work on the v2 API. |
| **Base URL** | No (default `https://api.daytona.com`) | Leave the default for Daytona Cloud. A credential saved with the old default `https://app.daytona.io/api` keeps working: node version 2 reads it as the default. |
| **Organization ID (Node Version 1 Only)** | No | Only used by the deprecated node version 1 with a JWT token (sent as `X-Daytona-Organization-ID`). API keys and node version 2 do not need it. |

The credential is verified against `GET /sandboxes/search?limit=1` when you save. That route exists only on the v2 API, so a Base URL that points to a v0 server fails the test.

## Node versions

The package contains one **Daytona** node with two versions:

| Version | API | Used by | Status |
|---|---|---|---|
| **2** | Daytona v2 (`https://api.daytona.com`) | Every Daytona node you add from 1.0.0 on | Current |
| **1** | Daytona v0 (`https://app.daytona.io/api`) | Daytona nodes saved with 0.1.x | Deprecated, unchanged |

n8n keeps the version a node was saved with, so existing workflows keep running on version 1 after the upgrade. Version 1 shows a deprecation notice and still calls the v0 API (the v2 default Base URL is mapped back to `https://app.daytona.io/api` for it). To move a node to version 2, add a new Daytona node and set it up again (see [Migrating from 0.1.x](#migrating-from-01x)).

## Operations

Node version 2:

| Resource | Operation | Description |
|---|---|---|
| **Sandbox** | Create | Create a sandbox from a registered **Image** (picker, or the platform default `daytona-base`) or a **Registry Image** such as `python:3.12-slim`, which is registered as an image first. **Persistent**, **Lifetime (Seconds)** (at most 86400), optional **Idle Timeout**, **Public Ports**, CPU (cores), memory/disk (GiB), region, env vars, labels, network policy (block all, allowed CIDRs and domains) and volume mounts. Waits until `running` by default. |
| | Get | Fetch a single sandbox by ID. |
| | Get Many | Search sandboxes, optionally filtered by labels, status and name prefix. |
| | Delete | Delete a sandbox; waits until it is `deleted` by default. |
| | Start | Boot a stopped or paused persistent sandbox from its disk. |
| | Stop | Stop a persistent sandbox (its disk is kept). |
| | Pause | Pause a persistent sandbox (its memory and disk are kept). |
| | Resume | Resume a paused sandbox with its memory restored. |
| | Get Preview URL | **Signed** (default: the token is part of the URL, expires after **Expires In**) or **Standard** (returns `url` and `token`; for a private port, send the token in the `x-daytona-preview-token` header; a public port needs no token). |
| **Code** | Run | Run Python, JavaScript or TypeScript in an interpreter. With **Use Ephemeral Sandbox** (default) a non-persistent sandbox is created for the run and deleted afterwards. |
| | Run Command | Run a shell command, with optional working directory, environment variables and timeout. Same ephemeral-or-existing modes as Run. |
| **File** | Upload / Download / List / Create Folder / Move / Delete | Manage the sandbox filesystem. Paths must be absolute (`/root/...`). |
| **Git** | Clone / Status / Add / Commit / Push / Pull / Checkout | Drive a Git pipeline inside the sandbox. Pull is fast-forward only. |
| **Image** | Create | Import a registry image or build a self-contained Dockerfile, optionally with a name, region, CPU architecture and entrypoint. Waits until `ready` by default. |
| | Get / Get Many / Delete | Read, search (project, platform or both) and delete images. An image a sandbox depends on cannot be deleted. |
| **Volume** | Create | Create a **bucket** (default) or **disk** volume (disk volumes must be enabled for the organization). |
| | Get / Get Many / Delete | Read, search and delete volumes. |

### Sandbox lifetime and persistence

- Every sandbox has an explicit lifetime (`lifecycle_policy.timeout_seconds`, default 3600 s, at most 86400 s, the plan maximum). Without one, the platform deletes a non-persistent sandbox after 300 s, so the node always sends it.
- A **non-persistent** sandbox (the default) is deleted at the end of its lifetime or idle timeout. It cannot be stopped, started, paused or resumed: Stop answers "not persistent, delete it instead".
- A **persistent** sandbox is stopped at the end of its lifetime or idle timeout and keeps its disk until you delete it. The lifetime timer restarts on every start, so a persistent sandbox runs at most 24 hours per start.
- Start on a paused sandbox cold-boots it from disk (memory and processes are discarded); use Resume to keep them. Processes started in a sandbox do not survive pause/resume or stop/start.

### Operation behavior notes

- **Outputs are Daytona v2 objects.** Sandbox, image and volume outputs are the API's snake_case objects (for example `status`, `toolbox_proxy_url`, `lifecycle_policy`, `region_id`); fields the node adds are snake_case too (`sandbox_id`, `exit_code`, `process_id`, ...). The one-time sandbox `access_token` from the create response is never output.
- **Code > Run Command output:** `exit_code`, `stdout`, `stderr`, `result` (stdout and stderr interleaved as written), `reason` (`exited`, `signaled`) and `process_id`. A non-zero exit code is returned as data, not thrown. A command that passes its **Timeout** is killed and the node fails with the output so far.
- **Code > Run output:** the same text fields plus `outputs` (rich results as MIME bundles: the last expression as `execute_result`, charts and other `display` data, for example `image/png` as base64) and `error` (`{name, value, traceback}` for an uncaught exception, with `exit_code` 1). Code runs in a shared interpreter per language, so state carries over between runs in the same sandbox; with **Environment Variables** set, the run gets its own interpreter session instead. There is no `argv` in v2. Python needs `python3` in the image; JavaScript and TypeScript run on the built-in Deno kernel.
- **Waiting:** create, start, stop, pause, resume and delete wait with the API's long-poll (`?wait_exact=<status>`) instead of a single read, and image builds with `?wait=ready`; long commands are followed with `GET /processes/{id}/wait` and the log cursor. A single Get right after a transition can briefly report the previous status, so rely on the wait options (or the output of the operation) rather than on an immediate Get.
- **Waiting for capacity:** when Daytona has no free capacity, a create, start or resume is accepted and waits for capacity, up to 24 hours. **Wait Timeout** only limits how long the node waits: the request goes on after it (Delete cancels a create, Stop cancels a start or resume). **Queue Timeout** (on Start and Resume, and under Create's Additional Fields) makes Daytona give up instead: the create then fails with `queue_timed_out`, and a started or resumed sandbox is `stopped` or `paused` again with its data kept (`QUEUE_TIMEOUT`). Start or Resume on a sandbox whose start is already pending follows that one with the queue timeout it already has, so a node retry does not fail.
- **Retries:** a sandbox create that fails with a 5xx or a dropped connection is retried with the same idempotency key, so it never creates a second sandbox. Every run of the node uses a new key, so running it again after a create that timed out makes a new sandbox. Reads are retried the same way. Reaching your organization's sandbox limit (`429 LIMIT_EXCEEDED`) is never retried.
- **Default user and paths:** sandboxes from the default image run as `root` with home `/root`. File, Git and working-directory paths must be absolute; the node rejects relative paths before calling the API.
- **Preview URLs:** the server inside the sandbox must listen on `0.0.0.0`. A standard URL of a private port opens in a browser after a Daytona sign-in; scripts send the token header. Signed URLs need no header. Ports listed in **Public Ports** are public: their URLs open without a token or sign-in.
- **Search is eventually consistent:** a sandbox, image or volume can take a moment to appear in Get Many after it is created; use Get for the current state of one resource.
- **Volumes:** a volume can stay attached for a while after its sandbox is deleted; Delete then fails with a clear "still attached, retry later" error.

### AI Agent integration

This node is marked `usableAsTool: true` and appears in n8n's AI Agent tool picker. Each operation's `description` and `action` strings are exposed to the agent's LLM as tool metadata.

## Migrating from 0.1.x

Saved workflows keep running unchanged on node version 1 (Daytona v0 API). To use the v2 API, add a new Daytona node (version 2) and configure it again; expressions that read Daytona output need updating too.

A version 2 node works with v2 sandboxes: it creates new ones and does not move the sandboxes your version 1 nodes created on the v0 API. Those keep their state on v0; delete them from the Daytona dashboard (or with a version 1 node) once your workflows no longer use them.

| 0.1.x (node version 1) | 1.0.0 (node version 2) |
|---|---|
| Credential Base URL `https://app.daytona.io/api` | `https://api.daytona.com` (the old default is read as the new one); Organization ID is no longer needed |
| Sandbox Create **Snapshot** | **Image** (a registered image name or `img_` ID; v0 snapshots were imported as images) |
| Sandbox Create **Image** (Docker reference) | **Registry Image** (registered as an image first) |
| **Ephemeral** / Auto-Delete Interval | **Persistent** off (default) plus **Lifetime (Seconds)** |
| Auto-Stop Interval (minutes) | **Idle Timeout (Minutes)** |
| Auto-Archive Interval | Removed (no archive in v2) |
| **Public** (whole sandbox) | **Public Ports** (per port) |
| Target Region | **Region** |
| CPU / Memory / Disk (GB, image creates only) | CPU in cores (1 core = 2 vCPUs), Memory/Disk in GiB, for any image |
| Wait Until Started / state `started` | **Wait Until Running** / status `running` |
| — | Sandbox **Pause** and **Resume** |
| Snapshot resource (Create/Get/Get Many/Delete/Activate/Deactivate) | **Image** resource (Create/Get/Get Many/Delete); Activate and Deactivate are gone |
| Volume Get Many **Include Deleted** | Removed; Volume Create gains Type (bucket/disk) and Size |
| Run Code **Argv** | Removed |
| Run Code/Command `exitCode`, `result`, `artifacts` | `exit_code`, `result`, `stdout`, `stderr`, `outputs`, `error` |
| Output `$json.state`, `$json.toolboxProxyUrl`, `$json.target` | `$json.status`, `$json.toolbox_proxy_url`, `$json.region_id` |
| Node-added fields `sandboxId`, `remotePath`, `fileName`, ... | `sandbox_id`, `remote_path`, `file_name`, ... |
| Paths under `/home/daytona` (user `daytona`) | `/root` (user `root`) on the default image |

## Examples

Three importable example workflows (node version 2) live in [`docs/examples/`](./docs/examples):

1. [**`run-python-ephemeral.json`**](./docs/examples/run-python-ephemeral.json): run ad-hoc Python in a one-shot ephemeral sandbox. The simplest possible code-execution workflow.
2. [**`clone-build-download.json`**](./docs/examples/clone-build-download.json): create a sandbox, clone a Git repo, run a build command, download the artifact back to n8n as binary, delete the sandbox. A template for CI-style flows.
3. [**`web-app-with-preview.json`**](./docs/examples/web-app-with-preview.json): start a web server on port 3000 in a sandbox and return a signed preview URL.

To use them: in n8n, click **Workflows → Import from File** and select the JSON. You'll need to pick your Daytona credential on each Daytona node after import.

## Compatibility

- **n8n version:** 1.x and later (node version 2 tested with n8n 2.49).
- **Node.js:** the version your n8n release requires.
- **Daytona API:** v2 (`https://api.daytona.com`) for node version 2; v0 for the deprecated node version 1.

## Development

```bash
git clone https://github.com/daytona/integrations.git
cd integrations/packages/n8n-nodes-daytona
npm install
npm run dev          # boots n8n on http://localhost:5678 with hot reload
```

The dev server symlinks the node into `~/.n8n-node-cli/.n8n/custom/`. First run downloads n8n and takes 1–2 minutes; subsequent runs are fast.

### Tests

```bash
npm test                      # unit tests (offline, recorded v2 responses)
DAYTONA_API_KEY=… npm test    # plus the live node version 2 suite
```

Or set values in `.env.local` (gitignored). The live suite creates up to three sandboxes against the v2 API (`DAYTONA_V2_API_URL` overrides the URL) and deletes them afterwards. The node version 1 suites (v0 API) are opt-in with `DAYTONA_TEST_INCLUDE_V1=1` (plus `DAYTONA_TEST_INCLUDE_EPHEMERAL=1` / `DAYTONA_TEST_INCLUDE_CREATE_MATRIX=1`).

### Lint + build

```bash
npm run lint
npm run build
```

The lint config is locked by `n8n.strict: true` for n8n Cloud compatibility, so don't modify `eslint.config.mjs`.

## Resources

- [Daytona documentation](https://www.daytona.com/docs)
- [Daytona API reference](https://www.daytona.com/docs/api)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)
- [n8n verified community node submission](https://creators.n8n.io/nodes)
- [Source code](https://github.com/daytona/integrations/tree/main/packages/n8n-nodes-daytona)
- [Issues](https://github.com/daytona/integrations/issues)

## License

[MIT](./LICENSE) © Daytona Platforms Inc.
