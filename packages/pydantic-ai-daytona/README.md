# pydantic-ai-daytona

[Daytona](https://www.daytona.io) sandbox capability for [Pydantic AI](https://ai.pydantic.dev) agents. `DaytonaSandbox` gives an agent an isolated cloud sandbox for running commands and working with files — a place to execute untrusted or model-generated code without touching the application host.

## Installation

```bash
pip install pydantic-ai-daytona
```

Version 2 runs on the [Daytona v2 API](https://www.daytona.com/docs/migrate-from-v0.md) through the `daytona.v2` namespace of the Daytona SDK (`daytona>=2.20,<3`, no extras needed). Existing Daytona API keys work on v2.

Staying on Daytona v0: if you need the v0 API on Daytona Cloud, pin the previous major, which uses the SDK's `daytona.v0` namespace: `pip install "pydantic-ai-daytona<2"`. For a self-hosted Daytona, a custom API URL, or Daytona SDK 0.x, pin `"pydantic-ai-daytona<1"` (1.x already removed `api_url`). See [Migrating from 1.x](#migrating-from-1x) for the option changes.

## Configuration

Get your API key from the [Daytona Dashboard](https://app.daytona.io/dashboard/keys) and set it in the environment (or a `.env` file):

```bash
export DAYTONA_API_KEY="your-daytona-api-key"
```

You can also pass `api_key` (plus an optional `region`) directly to `DaytonaSandbox`.

## Quickstart

```python
from pydantic_ai import Agent
from pydantic_ai_daytona import DaytonaSandbox

agent = Agent(
    'anthropic:claude-sonnet-4-6',
    capabilities=[DaytonaSandbox()],
)

result = agent.run_sync('Write a Python script that prints the first 10 primes and run it.')
print(result.output)
```

By default every agent run gets a fresh sandbox, created from the Daytona default image (`daytona-base`: Debian 13, user `root` with home `/root`, Python 3.12, git, curl, pip) and deleted when the run ends.

The capability contributes four tools:

| Tool | Purpose |
|---|---|
| `run_command` | Run a shell command (pipes, redirection, and `&&` work). |
| `read_file` | Read a UTF-8 text file (up to `max_read_bytes`); pageable with explicit `offset`/`limit`. |
| `write_file` | Write a UTF-8 text file, creating the parent directory. |
| `list_directory` | List directory entries, marking directories with `/`. |

Command output labels stdout and stderr separately, reports non-zero exit codes, and is truncated tail-first per stream, so errors and exit status remain visible. When a file read is cut short by the safety caps (or by `limit`), the result ends with the next `offset` to pass to continue reading — the model pages through large files the way `grep -n` numbers them.

Commands receive stdin from `/dev/null` (`cat` without arguments exits rather than waiting for input). Each command runs as its own sandbox process, so concurrent tool calls can run in parallel, and commands share no shell state (`cd` and `export` do not carry over). Commands start in `workdir`, or else in the directory a plain sandbox command starts in (the user's home, `/root` on the default image), resolved once per opened session; relative file-tool paths resolve against the same directory. Bash is used when available; images without bash fall back to `/bin/sh`. The shell is detected once per opened session (owned or attached), with `/bin/sh` also used if the probe fails. Pipes, redirection, and bare `exit N` preserve their usual behavior.

Stdout and stderr are captured separately in unique sandbox temporary files. After completion or timeout, each stream is cut to its last `max_output_bytes` **inside the sandbox before transfer**; line limits are applied afterwards. Truncated streams retain a `[... output truncated to the last <limit> ...]` marker, where `<limit>` is a byte size (e.g. `50.0KB`) or line count (e.g. `2000 lines`). Output collection combines sizes, both bounded tails, and file removal in one API call (base64 framing adds bounded transfer overhead). Temporary files are removed best-effort, including on errors/cancellation.

A timeout now retains partial output rather than discarding it, followed by the applied deadline:

```text
[stdout]
before
[timed out after 1s]
```

If neither stream has output, the first line is `(no output)`. The sandbox kills a timed-out command's process tree at its deadline, without blocking the next command; a command whose tool call is cancelled is killed too. Low-level `DaytonaSandboxSession.exec()` also returns bounded tails (50 KiB per stream by default; override with `max_output_bytes=`), with `stdout_truncated` / `stderr_truncated` flags and `exit_code=-1` on timeout.

## Sandbox lifecycle

**Owned (default)** — each run creates a sandbox and deletes it when the run ends:

```python
DaytonaSandbox(snapshot='my-image')          # a Daytona image name or id; or image='python:3.12-slim'
```

`snapshot` names an image registered in your Daytona project (Daytona v2 turned v0 snapshots into images). `image` takes a registry reference, which Daytona imports as a project image before the create (importing the same reference again reuses that image).

Cancellation during creation is deferred until the SDK create call finishes and the newly owned sandbox is deleted; only then is cancellation re-raised. Owned cleanup waits for deletion to finish. If deletion fails, the run's result is kept and a warning naming the sandbox id is logged (logger `pydantic_ai_daytona._session`), so you can delete it yourself. This can delay cancellation while creation/deletion completes.

Server-side timeouts are the backstop for failures or a process crash. Every owned sandbox is created with an explicit lifecycle policy: Daytona deletes it after `auto_stop_interval` minutes without activity (default 15; `0` disables the idle timeout) or `lifetime_seconds` after creation (default 86400, one day), whichever comes first. The lifetime counts whether or not the sandbox is busy, so raise it above your longest run, or above the lifetime of a `session` you keep open across runs (set `lifetime_seconds` on that `DaytonaSandboxSession`). (Without an explicit policy, Daytona v2 deletes a sandbox 300 seconds after creation.)

`ephemeral=False` creates a persistent sandbox instead: the same timeouts then stop it, keeping its disk until it is deleted, rather than deleting it. Daytona v2 has no auto-delete after a stop, so a persistent sandbox that outlives its run stays until you delete it.

For fully untrusted code, block outbound network access at creation, or allow only what the agent needs (all other egress is blocked):

```python
DaytonaSandbox(network_block_all=True, labels={'app': 'support-agent'})
DaytonaSandbox(domain_allow_list='pypi.org,files.pythonhosted.org')
```

**Attached** — reuse a sandbox you manage elsewhere; a stopped sandbox is started, a paused one is resumed with its memory and processes, and none is ever deleted by this capability (their owner or Daytona may still delete them). Stopping, pausing, and startup transitions are awaited with a deadline; a start already waiting for capacity is awaited too, not requested again, and opening the session raises `DaytonaSandboxTerminalError` when Daytona finds no capacity in time; deleted and failed (`error`) sandboxes are rejected rather than restarted. Only persistent sandboxes can be stopped or paused, so attach is most useful with one created with `persistent=True`:

```python
DaytonaSandbox(sandbox_id='my-sandbox-id', env={'APP_MODE': 'agent'})
```

`env` is applied per command in both owned and attached sessions, and also at creation for owned sandboxes. Values are shell-quoted literally (including spaces, quotes, `$HOME`, and newlines). Bash preserves dashed variable names; on the `sh` fallback, environment variable names that aren't valid shell identifiers are dropped. Per-command values do not permanently change an attached sandbox's environment. An injected session supplies its own `env`; do not also pass `env` to `DaytonaSandbox(session=...)`.

Unclassified Daytona errors from command and file operations trigger a control-plane probe. Session-opening paths (attached lookup, startup, and transition waits) map errors directly without probing. If the sandbox is deleted/destroying, failed, or was stopped or paused (for example by an idle timeout), the operation raises `DaytonaSandboxTerminalError` instead of asking the model to retry. A stopped or paused reading is confirmed by a second read two seconds later, because a state read can lag behind a transition that just happened. An inconclusive probe keeps the original retryable error; known missing-file and permission errors remain retryable and authentication errors remain terminal. Reattach to resume a stopped or paused sandbox.

**Injected session** — share one sandbox across several runs while controlling its lifetime yourself:

```python
from pydantic_ai_daytona import DaytonaSandbox, DaytonaSandboxSession

async def main():
    async with DaytonaSandboxSession(snapshot='my-image') as session:
        agent = Agent('anthropic:claude-sonnet-4-6', capabilities=[DaytonaSandbox(session=session)])
        await agent.run('Create /workspace/app.py with a hello-world FastAPI app.')
        await agent.run('Now add a /health endpoint to the app you created.')
```

## Configuration reference

| Parameter | Default | Description |
|---|---|---|
| `snapshot` | `None` | Daytona image name or id for owned sandboxes (`None` = the default image, `daytona-base`). |
| `image` | `None` | Registry image reference for owned sandboxes, imported before the create (mutually exclusive with `snapshot`). |
| `sandbox_id` | `None` | Attach to an existing sandbox instead of creating one. |
| `session` | `None` | An entered `DaytonaSandboxSession` you own. |
| `env` | `None` | Variables applied to every command (owned or attached), also at creation when owned. For injected sessions, configure the session's own `env`. |
| `workdir` | `None` | Working directory for commands and relative file paths (a relative value resolves against the sandbox default directory). |
| `labels` | `None` | Labels attached to owned sandboxes (cost attribution, filtering). |
| `os_user` | `None` | OS user commands run as in owned sandboxes. |
| `ephemeral` | `None` | `False` creates a persistent owned sandbox that timeouts stop instead of delete. |
| `network_block_all` | `None` | Block all outbound network access from owned sandboxes. |
| `network_allow_list` | `None` | Comma-separated public IPv4 CIDRs owned sandboxes may reach; all other egress is blocked. |
| `domain_allow_list` | `None` | Comma-separated domains owned sandboxes may reach; all other egress is blocked. |
| `auto_stop_interval` | `None` | Idle minutes before Daytona deletes (or, persistent, stops) an owned sandbox (`None` = 15, `0` = never). |
| `lifetime_seconds` | `None` | Seconds after creation before Daytona deletes (or, persistent, stops) an owned sandbox (`None` = 86400). |
| `api_key` | `None` | Daytona API key (falls back to `DAYTONA_API_KEY`). |
| `region` | `None` | Daytona region for owned sandboxes, e.g. `us-east-iad-2` (`None` = Daytona chooses). |
| `default_command_timeout` | `60.0` | Seconds a command may run when the model omits `timeout_seconds`. |
| `max_command_timeout` | `300` | Hard ceiling in seconds for any single command. |
| `max_output_bytes` | `51200` | Byte cap per command stream (cut before transfer, even on timeout) or file read. Labels/truncation markers are additional. |
| `max_output_lines` | `2000` | Line cap per command output or file read. |
| `max_read_bytes` | `5242880` | Largest file `read_file` will read whole. |
| `instructions` | `None` | Override the system-prompt instructions (`''` disables them). |

## Migrating from 1.x

Version 2 moves from the Daytona v0 API to v2. Agent-facing tools and outputs are unchanged; these settings changed:

| 1.x (Daytona v0) | 2.x (Daytona v2) |
|---|---|
| `daytona[v0-sdk]>=2,<3` | `daytona>=2.20,<3` (v2 namespace, no extras) |
| `snapshot='name'` | `snapshot='image-name'`: v0 snapshots are v2 images; pass an image name or `img_` id |
| `image='python:3.12-slim'` (built per create) | Same value; imported as a project image once, then reused |
| Default snapshot, user `daytona`, home `/home/daytona` | Default image `daytona-base`, user `root`, home `/root` (`os_user` still selects another user) |
| `ephemeral=True` (delete on stop) | Default behaviour; `ephemeral=False` now creates a persistent sandbox |
| `auto_stop_interval` (stop when idle) | Idle timeout that deletes (stops when `ephemeral=False`); default 15 minutes |
| `auto_delete_interval` | Removed: v2 has no delete-after-stop. Use the idle timeout and `lifetime_seconds` |
| — | New `lifetime_seconds` (default one day) |
| `target` / `DAYTONA_TARGET` | Removed: use `region` (v2 region names, e.g. `us-east-iad-2`) |
| `network_allow_list` without `network_block_all` | An allow list now always blocks all other egress; private CIDRs are refused by Daytona |
| Attach restarts stopped, archived, paused | Stopped is started; paused is resumed with its memory; v2 has no archive |

## Development

```bash
pip install -e ".[dev]"
pytest                          # unit tests (offline)
pytest tests/integration_tests  # live tests (needs DAYTONA_API_KEY)
ruff check .
mypy pydantic_ai_daytona
```

## License

[Apache-2.0](LICENSE)
