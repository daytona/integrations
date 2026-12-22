# Daytona Workspace Plugin for OpenCode

OpenCode plugin that provisions Daytona sandboxes as remote workspaces.

> **Not published to npm.** This plugin is installed from a local checkout — see [Installation](#installation). If you want the published, npm-installable Daytona plugin instead, see [`packages/opencode-plugin`](../../packages/opencode-plugin) ([`@daytona/opencode`](https://www.npmjs.com/package/@daytona/opencode)) and the comparison in [Relationship to `@daytona/opencode`](#relationship-to-daytonaopencode).

## Features

- Create Daytona sandboxes as remote OpenCode workspaces
- Automatic repository upload to sandbox
- Idle workspaces stop and come back on next use, with their files intact
- Preview URLs for web servers running in sandboxes
- Sandbox cleanup when workspaces are removed

## Requirements

- OpenCode V1, 1.14.x or a later 1.x release. OpenCode V2 removed the experimental workspace API this plugin is built on, so it does not work with OpenCode V2; there, use [`@daytona/opencode`](../../packages/opencode-plugin) instead.
- Node.js 22.15.0 or later
- Daytona account and API key
- `OPENCODE_EXPERIMENTAL_WORKSPACES=true` environment flag

## Usage

### Installation

Clone this repository, then point OpenCode at the plugin source by absolute path.

```bash
git clone https://github.com/daytona/integrations
cd integrations/apps/opencode-workspaces-plugin
npm ci
pwd   # note this path; it is used below
```

`npm ci` installs the Daytona SDK (`@daytona/sdk` `^2.13.0`); sandboxes are managed through the Daytona v2 API (`daytona.v2`).

Daytona v0 API / self-hosted Daytona: this plugin uses only the Daytona v2 API, which targets Daytona Cloud (there is no custom API URL). The last version on the Daytona v0 API is the plugin at [`513ae4b`](https://github.com/daytona/integrations/tree/513ae4bad859ab00c9bd78c5d9b8ccb0e46ff651/apps/opencode-workspaces-plugin). For a self-hosted Daytona, use the last version built on Daytona SDK 0.x, at [`8b6d46e`](https://github.com/daytona/integrations/tree/8b6d46e907b22f4cd3471dfb58a81236ff8e5d3f/apps/opencode-workspaces-plugin).

Upgrading from the Daytona v0 version: workspaces created with it are not carried over. Their sandboxes live on Daytona v0, which this version can't reach, so OpenCode reports such a workspace's sandbox as not found, and removing the workspace does not delete its v0 sandbox (those were created without auto-delete and stay stopped, keeping their disk). Before upgrading, remove the workspaces you no longer need with the v0 version, which deletes their sandboxes; otherwise delete their `opencode-<workspace name>` sandboxes in the [Daytona Dashboard](https://app.daytona.io/dashboard) and remove the workspaces in OpenCode. Then create new workspaces.

Add a `file://` plugin spec to your project's `.opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["file:///ABSOLUTE/PATH/TO/integrations/apps/opencode-workspaces-plugin/.opencode/plugin/index.ts"],
}
```

To install for every project, edit `~/.config/opencode/opencode.jsonc` instead.

Alternatively, symlink the whole `.opencode` directory into your project — see [Local Development](#local-development). Either way OpenCode loads the TypeScript source directly, so no build step is required.

### Environment Configuration

This plugin requires a [Daytona account](https://www.daytona.io/) and [Daytona API key](https://app.daytona.io/dashboard/keys).

Set your Daytona API key as an environment variable:

```bash
export DAYTONA_API_KEY="your-api-key"
```

Or create a `.env` file in your project root:

```env
DAYTONA_API_KEY=your-api-key
```

#### Creating sandboxes from an image

By default, workspaces are created from the Daytona default image (`daytona-base`: Debian with bash, curl and git, running as `root`), which has everything the plugin needs. To create them from a specific [image](https://www.daytona.com/docs/images) instead, set `DAYTONA_IMAGE` to a registered image name or `img_…` id:

```bash
export DAYTONA_IMAGE="my-image"
```

```env
DAYTONA_IMAGE=my-image
```

The image must already be registered in your Daytona project (pulled from a registry or built); a bare registry reference such as `node:22` is not accepted. The image needs `bash`, `curl` and `tar`. If the image doesn't resolve, workspace creation fails with an error naming the missing image rather than silently falling back to the default.

`DAYTONA_SNAPSHOT`, the setting's name on the Daytona v0 API, is still read when `DAYTONA_IMAGE` is unset: Daytona brings v0 snapshots over to v2 as images. Leave both unset to keep the default behavior.

Images are also the way to skip the per-workspace OpenCode install. Workspace creation normally downloads OpenCode into each new sandbox; if your image ships an executable at `$HOME/opencode` (the sandbox user's home, `/root/opencode` for `root`), the plugin detects it, skips the download, and serves from that binary instead. Pinning the binary in the image is the single biggest win for workspace startup time.

### Running OpenCode

Start OpenCode with the experimental workspaces flag:

```bash
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode
```

### Creating a Daytona Workspace

1. Type `/warp` in the prompt
2. Select "Daytona" as the workspace type
3. The plugin will create a sandbox, upload your repository, and start the OpenCode server

Once created, all commands run inside the remote sandbox.

### Sandbox lifecycle

Workspace sandboxes are persistent, and the plugin sets their lifecycle explicitly:

- **Idle → stopped.** After 15 minutes without activity the sandbox stops. Its disk (the repository, installed tools, OpenCode's data) is kept; running processes end. An open OpenCode connection to the workspace counts as activity: it is a request to the sandbox's private, token-authenticated preview, which keeps the sandbox active while it is open.
- **Back on next use.** When OpenCode reconnects to a stopped workspace, the plugin starts the sandbox and relaunches the OpenCode server.
- **Stopped after a day of continuous running.** Daytona requires a lifetime limit and your plan caps it (one day on current plans), so the plugin sets one day. The countdown restarts every time the sandbox starts, and reaching it only stops the sandbox, keeping its disk: the next time OpenCode uses the workspace, the plugin starts it again, as after an idle stop.
- **Never deleted by a timeout.** A workspace sandbox is deleted when you remove its workspace (or delete it in Daytona yourself). If creating a workspace fails partway (upload, install or server start), the plugin deletes the sandbox it had created.

The OpenCode server in the sandbox listens on port 3096 behind a **private** preview URL: every request from OpenCode carries a short-lived, port-scoped token in the `X-Daytona-Preview-Token` header, which the plugin refreshes before it expires.

### Limitations

The workspace is a snapshot of your repo, not a live mirror:

- **Only the last commit is uploaded.** The plugin clones your repo at `--depth 1`, so uncommitted or unstaged changes don't travel to the sandbox — commit before `/warp`.
- **A repo's own OpenCode config is not carried over.** Any committed `.opencode/` is excluded from the upload and `opencode.json` is overwritten with the plugin's own config, so per-repo OpenCode settings don't apply remotely (yet).
- **Preview URLs of other ports must be exposed first.** The agent in the sandbox is told the preview URL format, but a port's URL answers 404 until the port is exposed, which you do in the [Daytona Dashboard](https://app.daytona.com/dashboard/sandboxes) (the sandbox → **Previews** → **Expose port**). Preview URLs are private: a browser opens them after you sign in to Daytona.
- **Provider credentials are forwarded to the sandbox.** Model keys are passed in as sandbox environment variables (so the remote can call models) and are therefore visible in the Daytona dashboard.

### Removing a Workspace

When you delete a Daytona workspace from OpenCode, the associated sandbox is automatically cleaned up.

## Troubleshooting

### Source parse

Verify the plugin source parses and ESM-links through bun's CLI:

```bash
cd apps/opencode-workspaces-plugin
bun -e 'import("./.opencode/plugin/index.ts").catch(e => { console.error(e); process.exit(1) })'
```

Bun's CLI honors the project's `tsconfig.json` while OpenCode's embedded runtime does not, so a pass here is necessary but not sufficient.

### Adapter registration

Confirm OpenCode itself registers the Daytona adapter:

```bash
cd /tmp/myproject
OPENCODE_EXPERIMENTAL_WORKSPACES=true DAYTONA_API_KEY=x opencode serve --port 4096 >/dev/null 2>&1 &
sleep 4
curl -s http://127.0.0.1:4096/experimental/workspace/adapter | grep -q daytona && echo OK || echo FAIL
kill %1 2>/dev/null
```

Starts a headless OpenCode server, queries `/experimental/workspace/adapter`, and prints `OK` if the `daytona` type appears in the response.

### Plugin log

The plugin logs workspace lifecycle events to a fixed file (stdout is kept clean for the UI):

```bash
tail -f /tmp/daytona-plugin.log
```

### Latest log

Grep the most recent OpenCode log for plugin-loading errors:

```bash
ls -t ~/.local/share/opencode/log/*.log | head -1 | xargs grep -E "ERROR|daytona|opencode/plugin/index"
```

## Development

### Running Tests

The suites test the plugin at increasing depth: offline adapter tests against a fake Daytona client, an in-process registration/cleanup check, API-level workspace create/delete (including from a custom image), and a full terminal-UI round-trip.

Before running, install the following prerequisites:

- `bun` on your PATH (the test runner).
- `npm ci` — installs everything else, including the `opencode` binary (from the `opencode-ai` devDependency); resolved from `node_modules`, no global install needed.
- `DAYTONA_API_KEY` — required by the sandbox tests.
- `tmux` — required only by the e2e TUI test.

Missing `DAYTONA_API_KEY`/`tmux` causes **skips, not failures** — read the skip count rather than trusting a green run.

Then run the tests:

| Command | Covers |
|---|---|
| `npm test` | Runs all five files. |
| `npm test -- test/adapter.test.ts` | Offline (no key needed): drives the adapter against a fake Daytona v2 client — create options and lifecycle, `$HOME` paths, reattach by id or name, stopped/paused sandboxes, the server process, cleanup on failure, `DAYTONA_IMAGE`. |
| `npm test -- test/plugin.test.ts` | Checks the plugin registers with OpenCode, and that a workspace whose creation fails partway deletes its sandbox instead of leaving it running (and billing). |
| `npm test -- test/integration.test.ts` | Creates a workspace through the OpenCode API, confirms the sandbox exists, then deletes it. |
| `npm test -- test/image.test.ts` | Creates a workspace with `DAYTONA_IMAGE` set to a non-default image (`node:22-bookworm`, imported into your project on first run; set `DAYTONA_TEST_IMAGE` to use another), and checks that an unknown image fails instead of falling back to the default. |
| `npm test -- test/e2e-tui.test.ts` | Drives the real OpenCode terminal UI end to end: runs `/warp`, creates a Daytona workspace, and sends a chat message to confirm the sandbox replies. |

### Local Development

To test the plugin locally, create a symlink in your test project:

```bash
mkdir /tmp/myproject && cd /tmp/myproject
ln -s [ABSOLUTE_PATH_TO_INTEGRATIONS]/apps/opencode-workspaces-plugin/.opencode .opencode
git init
OPENCODE_EXPERIMENTAL_WORKSPACES=true opencode
```

### Running against a local OpenCode build

To test against a from-source OpenCode checkout (e.g. `~/opencode`) instead of the installed binary, run its `dev` script with the test project (`/tmp/myproject` from above) as a trailing argument:

```bash
cd ~/opencode
OPENCODE_EXPERIMENTAL_WORKSPACES=true bun dev /tmp/myproject
```

### Type-checking

OpenCode loads the `.ts` directly, so there's no build to run. Run the typecheck after changes — it catches drift in `@opencode-ai/plugin`'s experimental workspace-adapter API:

```bash
npm run typecheck
```

## Relationship to `@daytona/opencode`

This plugin and [`packages/opencode-plugin`](../../packages/opencode-plugin) both run OpenCode against Daytona sandboxes, but they take opposite approaches:

| | This plugin | `@daytona/opencode` |
|---|---|---|
| Mechanism | Registers a **workspace adapter**; the sandbox runs its own `opencode serve` and tool calls are proxied to it | Reimplements each **tool** (bash, edit, grep, …) to execute against the sandbox |
| Activation | Opt-in per workspace via `/warp` | Every session |
| Requires | `OPENCODE_EXPERIMENTAL_WORKSPACES=true` | — |
| Distribution | This repo, `file://` spec | npm |

Features present in `@daytona/opencode` that this plugin deliberately does **not** carry over:

- Bidirectional git sync between local and sandbox
- Auto-commit on session idle
- Custom tool implementations (bash, edit, grep, etc.)

The sandbox runs a real OpenCode server, so tools work there natively rather than being reimplemented.

## Project Structure

```
apps/opencode-workspaces-plugin/
├── .opencode/
│   └── plugin/
│       ├── daytona/
│       │   ├── index.ts
│       │   └── instructions.ts
│       └── index.ts
├── test/
│   ├── adapter.test.ts
│   ├── e2e-tui.test.ts
│   ├── image.test.ts
│   ├── integration.test.ts
│   └── plugin.test.ts
├── package.json
├── tsconfig.json
└── README.md
```

## License

Apache-2.0
