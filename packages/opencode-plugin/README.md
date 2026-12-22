# Daytona Sandbox Plugin for OpenCode

This is an OpenCode V2 plugin that automatically runs OpenCode sessions in Daytona sandboxes. Each session has its own remote sandbox which is automatically synced to a local git branch.

## Features

- Securely isolate each OpenCode session in a sandbox environment
- Keeps each session's sandbox until the OpenCode session is deleted, pausing it while idle
- Generates live preview links when a server starts in the sandbox
- Synchronizes each OpenCode session to a local git branch

## Usage

### Installation

To add the plugin to a project, edit `opencode.json` in the project directory:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@daytona/opencode"]
}
```

Now that the Daytona plugin is in the plugins list, it will automatically be downloaded when OpenCode starts.

To install the plugin globally, edit `~/.config/opencode/opencode.json`.

#### Requirements

- OpenCode 2.x with V2 plugin support.
- Node.js 22.15 or newer.
- The plugin uses the Daytona v2 API through the Daytona SDK (`@daytona/sdk` `^2.13.0`, its `v2` namespace). Version 2.x of this plugin used the older v0 API; see [Migrating from 2.x](#migrating-from-2x).
- Self-hosted / custom API URL: the Daytona v2 API is Daytona Cloud only. If you need a custom API URL (self-hosted Daytona), stay on the last release built on Daytona SDK 0.x: list `@daytona/opencode@0.193.0` in `opencode.json`.

### Environment Configuration

This plugin requires a [Daytona account](https://www.daytona.com/) and [Daytona API key](https://app.daytona.com/dashboard/keys) to create sandboxes.

Set your Daytona API key as an environment variable:

```bash
export DAYTONA_API_KEY="your-api-key"
```

Or create a `.env` file in your project root:

```env
DAYTONA_API_KEY=your-api-key
```

The API key needs the `write:sandboxes` and `delete:sandboxes` permissions (deleting a session deletes its sandbox). Existing Daytona API keys work with the v2 API.

#### Sandbox image

By default, sandboxes boot from Daytona's default image: Debian with git, curl and Python 3.12, running as `root` (home `/root`). It has no Node.js; the agent installs other tools with `apt-get` when it needs them. To boot sandboxes from a [registered image](https://www.daytona.com/docs/images.md) instead, for example one that pre-installs your project's toolchain and dependencies, set `DAYTONA_IMAGE` to its name or `img_` ID:

```bash
export DAYTONA_IMAGE="my-image"
```

```env
DAYTONA_IMAGE=my-image
```

The image must already exist and be ready in your Daytona project, and it needs `git` for [file synchronization](#file-synchronization) (without a local git repository, syncing is off and the image needs no git). If the name doesn't resolve, sandbox creation fails with an error naming the missing image rather than silently falling back to the default. The plugin creates `~/project` (in the home directory of the image's user) and, when syncing is on, syncs your git branch into it.

#### Creating sandboxes from a snapshot

To restore sandboxes from a Daytona [snapshot](https://www.daytona.com/docs/snapshots.md) (memory and disk of a running sandbox, saved with `sandbox.createSnapshot()`) instead, set `DAYTONA_SNAPSHOT` to its name or ID:

```bash
export DAYTONA_SNAPSHOT="my-snapshot"
```

The snapshot must be taken from a persistent sandbox, since session sandboxes stop and pause. Set at most one of `DAYTONA_IMAGE` and `DAYTONA_SNAPSHOT`. Snapshots from version 2.x of this plugin (the v0 API) are images in v2 terms: use `DAYTONA_IMAGE` with an image built or pulled on the v2 API instead.

#### Idle pause

A sandbox pauses after 30 minutes without activity: its memory and running processes, background servers included, are kept, and the next tool call (or a signed-in request to one of its private preview URLs) resumes it where it left off. Activity is tool calls, preview and SSH requests, and commands while they run; a background process alone does not count. To change the delay, set `DAYTONA_IDLE_TIMEOUT_MINUTES` (whole minutes, at least 1); `0` turns the idle pause off. The setting applies to sandboxes created afterwards; existing session sandboxes keep the delay they were created with.

```env
DAYTONA_IDLE_TIMEOUT_MINUTES=120
```

#### Verifying the sandbox SSH gateway host key

Git syncing transfers commits between your machine and the sandbox over SSH through the Daytona SSH gateway of the sandbox's region (for example `ssh.ash-1.us-east.daytona.com`, port 2222). Like any SSH server, a gateway identifies itself with a host key, and the plugin verifies it before any transfer. Verification works in one of three modes, checked in this order:

| Mode | When | What is trusted |
| --- | --- | --- |
| **Manual pin** | `DAYTONA_SSH_KNOWN_HOSTS` is set | Only the keys in that file |
| **Auto-pin** (default) | Otherwise, unless `DAYTONA_SSH_AUTO_PIN=false` | Only the key each gateway presented on its first use, recorded in a plugin-managed file (`storage/daytona/gateway_known_hosts`) |
| **Inherited** | `DAYTONA_SSH_AUTO_PIN=false` | Your SSH client's normal host verification (`~/.ssh/known_hosts`, trust-on-first-use prompts) |

In the two pinned modes the pin file is the *only* trust root for sandbox transfers: system-wide known hosts are ignored. SSH behavior for every other remote is unaffected.

**Auto-pin trusts each gateway on first use and is fail-closed against change.** Each gateway presents one stable host key for every sandbox it serves, and Daytona does not publish the keys of its v2 regional gateways, so the plugin records a gateway's key the first time it connects to it (OpenSSH `StrictHostKeyChecking=accept-new`). Every later transfer through that gateway must present the same key; a different key is refused with a message pointing here. That means either the gateway's key changed or something between you and Daytona is intercepting the connection. Check the key the gateway presents (`ssh-keyscan -p 2222 <gateway> | ssh-keygen -lf -`), and if you trust it, remove the old entry with the `ssh-keygen -R` command from the error message and sync again.

**Manual pin** is for environments that want a human-verified trust root, such as supervised agent runs, CI, or compliance-driven setups. Put the gateway entries in a file and point the plugin at it; the gateways use port 2222, so the `known_hosts` host field must use OpenSSH's `[host]:port` form, or the entry will never match:

```text
[ssh.ash-1.us-east.daytona.com]:2222 ssh-ed25519 AAAA...
```

```bash
export DAYTONA_SSH_KNOWN_HOSTS=~/.config/daytona/known_hosts
```

A transfer through a gateway the file does not list is refused. Paths containing spaces are supported; a literal `"` in the path is rejected.

### Running OpenCode

Before starting OpenCode, ensure that your project is a git repository:

```bash
git init
```

Now start OpenCode in your project using the OpenCode command:

```bash
opencode
```

To check that the plugin is working, type `pwd` in the chat. You should see a response like `/root/project` (the `project` directory in the sandbox user's home). Sandbox lifecycle notifications are written to the plugin log described below.

OpenCode will create new branches using the format `opencode/1`, `opencode/2`, etc. To work with these changes, use normal git commands in a separate terminal window. List branches:

```
git branch
```

Check out OpenCode's latest changes on your local system:

```
git checkout [branch]
```

To view live logs from the plugin for debugging, run this command in a separate terminal:

```bash
tail -f ~/.local/share/opencode/log/daytona.log
```

## How It Works

### Sandbox Lifecycle

Each session gets one persistent sandbox (its disk survives stops, its memory and processes survive pauses), labelled `opencode-session=<session ID>`. The plugin keeps the sandbox until the OpenCode session is successfully deleted; if a final sync fails, the sandbox is preserved, so clean up any leftovers in the [Daytona dashboard](https://app.daytona.com/dashboard).

- **Idle:** the sandbox pauses after the [idle timeout](#idle-pause) and resumes on the next tool call, with its processes still running.
- **Lifetime:** Daytona requires every sandbox to have a lifetime, at most one day on current plans. The plugin sets one day, which restarts whenever the sandbox starts or resumes, and the plugin extends it while the session is in use. A sandbox left alone for a day stops (keeping its disk, ending its processes); the next tool call starts it again.
- **Reattaching:** the plugin finds a session's sandbox by the ID it stored when it created it. A session with no stored ID (for example after the state file was lost) first looks for a sandbox carrying its label before creating a new one.
- **Creation:** creates are retried on transient errors with the same idempotency key, so a retry never makes a second sandbox.

### Shell Commands

Foreground shell commands time out after two minutes by default, matching OpenCode's built-in `shell`; a command that reaches its timeout is killed. The model can pass a longer `timeout` (`0` for none). Background commands run as their own processes with no timeout; the tool returns their first output (or their exit code, if they end within two seconds). Each command starts in a fresh shell in the project directory (or its `workdir`), so `cd` and `export` do not carry over between commands.

### Preview URLs

The `getPreviewURL` tool returns a private URL by default: it opens in a browser after Daytona sign-in, and other clients need the `X-Daytona-Preview-Token` header. When you ask for a shareable link, the agent can return a signed URL (anyone with it can open it until it expires, one hour by default) or make the port public (anyone with the URL, with no sign-in or preview token, until the port is made private again). Servers must listen on `0.0.0.0`; the plugin tells the agent so.

### File Synchronization

The plugin uses git to synchronize files between the sandbox and your local system. This happens automatically and in the background, keeping your copy of the code up-to-date without exposing your system to the agent.

#### Sandbox Setup

When a new Daytona sandbox is created:

1. The plugin looks for a git repository in the local directory. If none is found, file synchronization will be disabled.
2. A parallel repository is created in the sandbox with a single `opencode` branch, mirroring the checked out local branch.
3. A new `sandbox-N` remote is added to the local repository, pointing at the sandbox repository through the SSH gateway of the sandbox's region. The remote URL contains no credentials: each transfer creates a sandbox access token limited to SSH on that sandbox and valid for 60 seconds (Daytona cannot revoke these tokens, so they are kept short-lived), and supplies it only to that git invocation as part of the SSH user (`<sandbox ID>#<token>`). The user is handed to ssh in a temporary config file that only your user can read and that is deleted when the git command exits, so the token never appears in process arguments; that file includes your `~/.ssh/config` and the system `ssh_config`, so your other SSH settings (proxies, identities) still apply. Remotes created by earlier plugin versions are rewritten to the credential-free form automatically. Sandbox transfers always run with a plugin-controlled OpenSSH command (your `GIT_SSH_COMMAND`, `GIT_SSH`, `core.sshCommand` and `ssh.variant` settings keep applying to all other remotes but are not used for sandbox transfers); to use a non-default OpenSSH client for them, set `DAYTONA_SSH_BINARY` to its absolute path.
4. The `HEAD` of the local repository is pushed to `opencode`, and the sandbox repository is reset to match this initial state.
5. Each sandbox is assigned a unique incrementing branch number (1, 2, 3, etc.) that persists across sessions.

#### Synchronization

Each time the agent makes changes:

1. A new commit is created in the sandbox repository on the `opencode` branch.
2. The plugin pulls the latest commits from the sandbox remote into a unique local branch named `opencode/1`, `opencode/2`, etc. This keeps both environments in sync while isolating changes from different sandboxes in separate local branches.

The plugin only synchronizes changes from the sandbox to your system. To pass local changes to the agent, commit them to a local branch, and start a new OpenCode session with that branch checked out.

> [!CAUTION]
> When changes are synchronized to local `opencode` branches, any locally made changes will be overwritten.

#### Sync guarantees

The per-turn sync runs in the background: OpenCode dispatches terminal `session.execution.*` events without waiting for plugin work, so observing one of those events does not mean the changes have reached your local repository yet. The plugin provides three stronger boundaries:

- **`gitSync` tool** — commits pending sandbox changes and pulls them into the local `opencode/N` branch, returning only after they are in the local repository. Failures are returned as tool errors, and its result also reports when a previous automatic sync or the initial git setup had failed. Automation that needs a reliable handoff (for example, a supervisor driving OpenCode through the SDK) should ask the agent to run `gitSync` as its final step and check the tool result instead of treating an execution-completion event as proof that changes have landed.
- **Persistent git-return state** — every transition of a session's return path is recorded in the session's entry in the [per-project state file](#session-to-sandbox-mapping) under `gitReturn`: `pending` (established, no sync yet), `synced`, `failed` (with the git error), `setup-failed` (the initial push at sandbox creation failed), or `disabled` (no local git repository). Failures on the automatic paths — initial setup, idle syncs, and a shutdown that exceeded the drain window — are all recorded there, so a host can verify a session's return completed by reading that field instead of parsing logs or trusting silence.
- **Session deletion** — before deleting a sandbox, the plugin waits for any in-flight sync and pulls remaining changes from a running or paused sandbox (a paused one is resumed for the pull). If unsynced changes cannot be pulled — including when the local repository is no longer accessible — deletion is aborted and the sandbox is preserved. A stopped sandbox is deleted without being started: anything in it was either synced while it ran or is abandoned by the explicit delete.
- **Shutdown** — when OpenCode shuts down gracefully, it waits (up to 60 seconds) for the plugin to finish in-flight syncs before exiting.

### Session to sandbox mapping

The plugin keeps track of which sandbox belongs to each OpenCode project using local state files. This data is stored in a separate JSON file for each project:

- Default (when `XDG_DATA_HOME` is unset): `~/.local/share/opencode/storage/daytona/[projectid].json`.
- When `XDG_DATA_HOME` is set: `$XDG_DATA_HOME/opencode/storage/daytona/[projectid].json`.

Each JSON file contains the sandbox metadata for each session in the project, including when the sandbox was created, when it was last used, the worktree the session runs in, and the session's current `gitReturn` state (see [Sync guarantees](#sync-guarantees)).

The plugin uses [XDG Base Directory](https://specifications.freedesktop.org/basedir/latest/) specifically to resolve the path to this directory, using the convention [set by OpenCode](https://github.com/anomalyco/opencode/blob/052f887a9a7aaf79d9f1a560f9b686d59faa8348/packages/opencode/src/global/index.ts#L8).

## Migrating from 2.x

Version 3 moves the plugin from the Daytona v0 API to the v2 API. Sandboxes created by 2.x are v0 sandboxes: version 3 does not see them and creates a new v2 sandbox the next time an existing session runs a tool (its unsynced changes stay in the old sandbox, so run `gitSync` with 2.x first). Delete leftover v0 sandboxes in the [Daytona dashboard](https://app.daytona.io/dashboard). To stay on the v0 API, pin the previous major in `opencode.json`: `"plugins": ["@daytona/opencode@2"]`.

Breaking changes:

- **Project path:** the sandbox project is `~/project`, which is `/root/project` on the default image (2.x: `/home/daytona/project`). Relative paths in the file tools now resolve against it.
- **Default image:** Debian with git, curl and Python 3.12, running as root, with no Node.js (the v0 default snapshot had more toolchains). Use `DAYTONA_IMAGE` for a custom image.
- **`DAYTONA_SNAPSHOT`** now names a v2 snapshot (a saved running sandbox). A v0 snapshot corresponds to a v2 image: set `DAYTONA_IMAGE` instead.
- **Lifecycle:** sandboxes pause after 30 idle minutes (`DAYTONA_IDLE_TIMEOUT_MINUTES`) and stop after a day without use, instead of running until the session is deleted. Paused and stopped sandboxes are resumed or started on the next tool call.
- **SSH gateway host keys:** auto-pin now records each regional gateway's key on first use, because the v2 API publishes no gateway keys (2.x pinned the key published at `/api/config`). Existing `DAYTONA_SSH_KNOWN_HOSTS` files need entries for the v2 gateways (`[host]:2222`).
- **SSH access tokens** last 60 seconds and are not revoked (2.x: revoked right after each transfer); v2 has no revocation.
- **Shell:** background commands are separate processes instead of commands in a shared shell session, so `cd` and exported variables do not carry over between them; a foreground command that times out is killed.
- **Preview URLs** are private, with `signed` and `public` options; the tool no longer returns a URL that works without sign-in by default.
- **`grep`** matches literal text; **`glob`** and **`grep`** search the project directory (2.x: the home directory) unless given a `path`.
- **Custom API URLs** (self-hosted Daytona) are not supported by the v2 API; stay on `@daytona/opencode@0.193.0`.

## Development

This package lives in the [`daytona/integrations`](https://github.com/daytona/integrations) monorepo under `packages/opencode-plugin`, and is self-contained — its own `package.json`, lockfile, and dependencies (no workspace tooling).

### Setup

```bash
git clone https://github.com/daytona/integrations
cd integrations/packages/opencode-plugin
npm install
```

### Development and Testing

To modify the plugin, edit the source code files in `.opencode/plugin`.

To test the OpenCode plugin, create a test project to run OpenCode in:

```bash
mkdir ~/myproject
cd myproject
```

Add a symlink from the project directory to the plugin source code:

```
ln -s [ABSOLUTE_PATH_TO_REPO]/packages/opencode-plugin/.opencode .opencode
```

Initialize git to enable file syncing:

```
git init
```

Start OpenCode in the test project:

```bash
opencode
```

Use the instructions from [Running OpenCode](#running-opencode) above to check that the plugin is running and view live logs for debugging.

### Tests

`npm test` builds the plugin and runs the unit tests, which use in-memory fakes of the Daytona SDK that `npm run typecheck` checks against the SDK's type declarations. `npm run test:live` runs one session end to end against Daytona (it creates one sandbox and deletes it at the end); it needs `DAYTONA_API_KEY` and is skipped without it.

> [!NOTE]
> When developing locally with a symlink, OpenCode loads the TypeScript source directly, so no build step is required.

### Building

Build the plugin — `tsc` compiles `.opencode/plugin/**/*.ts` to `.js` + `.d.ts` in place:

```bash
npm run build
```

The published package contains the compiled `.js`/`.d.ts`; the `.ts` sources are stripped by `.npmignore`.

#### Test the built package

After building, create a test project and add a plugin file to load the built plugin (replace `[ABSOLUTE_PATH_TO_REPO]` with your clone path, e.g. `/Users/you/integrations`):

```bash
mkdir -p ~/myproject && cd ~/myproject
mkdir -p .opencode/plugins
cat > .opencode/plugins/daytona-local.js << 'EOF'
module.exports = require('[ABSOLUTE_PATH_TO_REPO]/packages/opencode-plugin/.opencode/plugin')
EOF
```

Initialize git to enable file syncing, and start OpenCode:

```bash
git init
opencode
```

### Publishing

Releases are automated: merging this package's [release-please](https://github.com/googleapis/release-please) Release PR builds it and publishes the compiled package to npm (public, with provenance) from the repo's release workflow — there is no manual publish step.

## Project Structure

```
packages/opencode-plugin/
├── .opencode/plugin/              # Plugin source (TypeScript)
│   ├── daytona/                   # Main Daytona integration
│   └── index.ts                   # Plugin entry point (compiled to .js in place)
├── .gitignore
├── .npmignore
├── package.json                   # Package metadata (main/types + build script)
├── tsconfig.json                  # TypeScript config
└── README.md
```

## License

Apache-2.0
