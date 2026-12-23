# Daytona Sandbox Extension for Pi

This is a Pi extension that runs every Pi tool call inside a Daytona sandbox. The agent runs on your machine, while `bash`, file I/O, and search execute in a remote sandbox that is created when you launch Pi with `--daytona`, kept with your session (and reattached when you resume it), and deleted when you delete that session.

## Features

- Runs Pi's tool calls in an isolated Daytona sandbox while the agent stays on your machine
- Clones the repo you're in (or a `--repo` you pass) into the sandbox automatically
- Syncs each session to its own GitHub branch — the agent commits, the extension pushes
- Keeps one sandbox per session and reattaches it when you resume
- Generates live preview links when a server starts in the sandbox

## Usage

### Installation

First, install Pi:

```bash
npm install -g @earendil-works/pi-coding-agent
```

See [pi.dev](https://pi.dev) for other install options.

Then add the Daytona extension to Pi:

```bash
pi install npm:@daytona/pi
```

> [!NOTE]
> To update the extension later, run `pi update` — `pi install` won't refresh an existing install.

Requires Node.js 22.15 or newer. The extension uses the Daytona v2 API (`@daytona/sdk` `^2.13.0`).

### Environment Configuration

This extension requires a [Daytona account](https://www.daytona.io/) and [Daytona API key](https://app.daytona.io/dashboard/keys) to create sandboxes.

Set your Daytona API key as an environment variable (e.g. in your shell profile):

```bash
export DAYTONA_API_KEY="your-api-key"
```

Daytona v0 / self-hosted: this release runs on the Daytona v2 API, which targets Daytona Cloud only. To keep using the Daytona v0 API or a self-hosted Daytona, stay on version 1: `pi install npm:@daytona/pi@1`. Sessions started with version 1 don't carry their sandbox over: resuming one creates a new, empty v2 sandbox, and the old v0 sandbox is not deleted automatically (delete it in the Daytona dashboard).

If no key is set and a UI is available, Pi prompts you for one once per session.

### Running Pi

Run Pi from inside a git repository:

```bash
cd my-project
pi --daytona
```

The extension clones the repo you're in into the sandbox and syncs your work to a GitHub branch (see [GitHub branch sync](#github-branch-sync)).

Or point at a different repository:

```bash
pi --daytona --repo github.com/acme/api --branch dev
```

Or run outside a git repo to get a blank workspace.

#### Flags

| Flag                    | Description                                                              |
| ----------------------- | ------------------------------------------------------------------------ |
| `--daytona`             | Run tools inside a Daytona sandbox                                       |
| `--repo <url>`          | Git repo to clone into the sandbox (defaults to the repo you're in)      |
| `--branch <name>`       | Branch to clone (defaults to your current branch)                        |
| `--image <ref>`         | Image for a new sandbox: a Daytona image name or id, or a registry image |
| `--public`              | Make preview URLs public (no Daytona sign-in or token needed)            |
| `--idle-stop <minutes>` | Minutes without activity before the sandbox stops (default 15)           |

New sandboxes use Daytona's default image (Debian with git, Python 3, curl and ripgrep; no Node.js). For a Node.js project, pass a registry image such as `--image node:22-bookworm`; Daytona imports it on first use. The flag applies when a sandbox is created, not when a session reattaches its existing one.

#### Slash commands

While Pi is running with `--daytona`, you can manage the active sandbox:

- `/sandbox` — show the active sandbox's status: state, working directory, branch, sync status, and its GitHub branch link
- `/github` — open this session's branch on GitHub
- `/compare` — open this session's branch compare view on GitHub
- `/merge` — merge this session's branch into its base on GitHub
- `/pr` — open a GitHub pull request for this session's branch

## How It Works

The agent runs on your machine. Pi's tool layer is pluggable, so this extension substitutes Daytona-backed implementations of `bash`, `read`, `write`, `edit`, and `ls`, plus dedicated in-sandbox tools for `find` and `grep`. A footer badge is the always-visible signal that work is remote.

### Lifecycle

- **One persistent sandbox per session, kept across runs.** A session records its sandbox's id and **reattaches** it by that id when you resume the session — your work and environment persist.
- **Idle stops** the sandbox after 15 minutes without activity (overridable with `--idle-stop <minutes>`). Its filesystem is preserved, running processes are not; the next tool call, a resume, or a private preview request starts it again. A command backgrounded with `&` (a dev server, say) stops counting as activity once the command that started it returns, so the sandbox stops after the idle interval even while the server runs; launch with a larger `--idle-stop` to keep a preview up longer.
- **Deleted when the session is.** When you delete a session from Pi's resume menu, its sandbox is reaped on the next Pi launch/exit (Pi has no session-deleted hook, so the extension reconciles live sessions against its sandboxes). There is no auto-delete timer — a sandbox lives until its session is gone. (Daytona requires a lifetime limit, so the extension sets 24 hours of continuous running, after which the sandbox is stopped, never deleted; the next tool call starts it again.) Reaping only knows the sessions on this machine: if you use the same Daytona project from several machines, one machine's Pi deletes the other's sandboxes, so give each machine its own Daytona project.
- **In-memory sessions** (`--blank` / no session) can't be resumed, so their sandbox is deleted on exit.
- **Workspace.** The repo is cloned into `/workspace/<repo>` (a blank workspace is `/workspace`). The sandbox user is `root`.

### Preview URLs

Preview URLs are **private** by default: they open in a browser where you're signed in to Daytona, and other clients send the `X-Daytona-Preview-Token` header that `preview_url` prints. Launch Pi with `--public` to make the ports `preview_url` returns public, so anyone with the URL can open them. A port stays public until `preview_url` is asked for it in a launch without `--public`, which makes it private again; `/sandbox` lists the ports that are public.

### GitHub branch sync

If you're in a **github.com** repo and logged in via the GitHub CLI (`gh auth login`), each session gets its own branch and the agent's commits are pushed there automatically. The repo comes from `--repo`, or — when you omit it — is **detected from the git project you launched Pi in** (its `origin` and current branch).

- On start, the extension creates `pi/<short-session-id>` on GitHub (off your current branch, or `--branch`) and clones it into the sandbox over HTTPS.
- The agent **commits its own work** — it's prompted to commit after making changes, and not to push. After each turn the extension pushes those commits to the branch from your machine (see below). A branch with nothing new is skipped.
- `/merge` merges the branch into its base, and `/pr` opens a pull request.
- **Forks** start a fresh sandbox and branch off the parent session's branch.

The clone runs **inside the sandbox** through Daytona, once, right after the sandbox is created. Pushes run **on your machine**: the sandbox packs its new commits into a git bundle, and the extension pushes them with `git` and your `gh` login to the session's branch. Your GitHub token is sent to the sandbox only for that initial clone, before any agent or repository code runs; it is never sent for a push, and the sandbox can't change where a push goes. The push only fast-forwards the session branch: a branch whose pushed history was rewritten, or that was deleted on GitHub, is not pushed. Pushing needs `git` on your machine. A temporary git identity is configured in the sandbox so commits work out of the box.

> [!NOTE]
> When you're not in a github.com repo (or `gh` isn't authenticated), push is disabled. The sandbox still gets a local git repo so the agent can commit, but nothing is pushed.

### Tools

| Tool                | What it does                                                                    |
| ------------------- | ------------------------------------------------------------------------------- |
| `bash` (+ user `!`) | Run a command in the sandbox; backgrounded processes (`&`) don't hang the agent |
| `read`              | Read a file from the sandbox                                                    |
| `write`             | Write a file to the sandbox                                                     |
| `edit`              | Edit a file (download → modify → upload; preserves Pi's exact-match semantics)  |
| `ls`                | List a sandbox directory                                                        |
| `find`              | Find files by glob inside the sandbox (gitignore-aware, supports path globs)    |
| `grep`              | Search file contents inside the sandbox                                         |
| `preview_url(port)` | Get a preview URL for a port — the agent calls this after starting a server     |

## Development

This package lives in the [`daytona/integrations`](https://github.com/daytona/integrations) monorepo under `packages/pi-extension`, and is self-contained — it has its own `package.json`, lockfile, and dependencies (no workspace tooling).

### Setup

```bash
git clone https://github.com/daytona/integrations
cd integrations/packages/pi-extension
npm install
```

### Development and Testing

To modify the extension, edit the source files in this package.

> [!NOTE]
> Because Pi loads extensions as TypeScript via [jiti](https://github.com/unjs/jiti), there is no build step — Pi runs the source directly.

#### Run from source

Remove any previously installed copy (loading two copies makes every tool and flag conflict):

```bash
pi list                        # shows installed packages and their exact source
pi uninstall <source>          # e.g. npm:@daytona/pi — use the source shown by `pi list`
```

Install the local directory:

```bash
pi install .    # add --local to scope it to the current project instead of globally
```

Run Pi:

```bash
DAYTONA_API_KEY=dtn_... pi --daytona
```

Edits to the source take effect on the next run — no reinstall needed.

Alternatively, load the source for a single run without installing:

```bash
DAYTONA_API_KEY=dtn_... pi -e ./index.ts --daytona
```

#### Tests

```bash
npm run typecheck                 # type-check (tsc --noEmit)
npm run smoke                     # offline: load the extension and check it registers (no API key/network)
npm test                          # offline unit tests (fakes plus a contract check against the real SDK)
npm run test:live                 # end-to-end against real Daytona (needs DAYTONA_API_KEY)
```

### Publishing

Releases are automated: merging this package's [release-please](https://github.com/googleapis/release-please) Release PR tags it and publishes the TypeScript source to npm (public, with provenance) from the repo's release workflow — there is no manual publish step.

## Project Structure

```
packages/pi-extension/
├── index.ts            # Extension entry point: flags, lifecycle, commands
├── src/                # Daytona-backed tool implementations
│   ├── tools.ts        # Tool registration (sandbox-backed tools + preview_url)
│   ├── auth.ts         # Daytona API key resolution
│   ├── lifecycle.ts    # Per-session sandbox: create, reattach, label search, reaping
│   ├── sandbox.ts      # Sandbox resilience layer (auto-restart, exec)
│   ├── ops.ts          # Daytona-backed bash/read/write/edit/ls operations
│   ├── find-tool.ts    # In-sandbox find (ripgrep/find)
│   ├── grep-tool.ts    # In-sandbox grep (ripgrep/grep)
│   ├── github.ts       # Host gh control-plane (token + GitHub API)
│   ├── sync.ts         # Host-side git push of the sandbox's commits
│   └── util.ts         # Small shared helpers
├── scripts/            # Offline smoke + live integration tests
├── package.json        # Package metadata (includes the "pi" extensions field)
├── tsconfig.json       # TypeScript config
└── README.md
```

## License

Apache-2.0
