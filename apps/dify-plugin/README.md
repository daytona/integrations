## Daytona

### Description

Dify plugin for [Daytona](https://www.daytona.io/), secure sandbox infrastructure for AI agents. Create isolated sandboxes, run code and shell commands, manage files, clone Git repositories, run background services, and manage the full sandbox lifecycle directly from Dify workflows and agents.

### Features

- **Create Sandbox**. Provision an isolated, persistent sandbox from the plugin's default image, an image registered in your Daytona project, or a container registry image, with optional resources, environment variables, and an auto-stop interval.
- **List Sandboxes**. List existing sandboxes with their IDs, states, and whether they are persistent.
- **Manage Sandbox**. Start, stop, pause, or resume an existing sandbox.
- **Destroy Sandbox**. Stop and delete a sandbox when it is no longer needed.
- **Run Code**. Execute a Python, TypeScript, or JavaScript snippet with Daytona's code interpreter; any charts it generates (e.g. matplotlib) are returned as images.
- **Run Command**. Run a shell command in a sandbox and get back its output (combined, and stdout and stderr separately) and exit code, with optional working directory, environment variables, and timeout.
- **Git Clone**. Clone a Git repository into a sandbox, with an optional branch or commit and credentials for private repositories.
- **Upload File**. Upload a file from Dify into a sandbox (e.g. a CSV to analyze, a script to run).
- **Download File**. Download a file from a sandbox back into Dify (e.g. a generated chart, processed data).
- **Read File**. Read a text file's contents from a sandbox.
- **Write File**. Write text content to a file in a sandbox.
- **List Files**. List the contents of a directory in a sandbox.
- **Search Files**. Find files by name pattern in a sandbox.
- **Find in Files**. Search file contents for a text pattern across a sandbox (like grep).
- **Start Service**. Start a long-running background process (web server, daemon) in a sandbox.
- **Get Service Logs**. Retrieve output from a background service started with **Start Service**.
- **Get Preview URL**. Get the URL that exposes a port from inside a sandbox so users can open a running web app, dashboard, or API in their browser.

### Setup

1. Create a [Daytona account](https://app.daytona.io/) if you don't have one.
2. Generate an API key from the [Daytona Dashboard](https://app.daytona.io/dashboard/keys).
3. Install this plugin in Dify and authorize it with your API key.

4. Optional: set **Default Image** to the name or `img_` ID of an image registered in your Daytona project (for example `daytona-base`, Daytona's minimal default image, which starts fastest). The plugin then creates sandboxes from it whenever a tool call names no image of its own.

The plugin uses the Daytona v2 API (`daytona>=2.20,<3`). Sandboxes run as `root` with the home directory `/root` on the default image; relative paths in the file tools resolve against the home directory.

**Daytona v0 and self-hosted Daytona.** Version 0.2.0 and later only work with Daytona Cloud through the v2 API. Sandboxes created with an earlier version of the plugin (Daytona v0) are not reachable by those versions, and upgrading does not delete them: a v0 sandbox from this plugin auto-stops but keeps its disk. Delete the ones you no longer need with **Destroy Sandbox** before upgrading, or afterwards in the [Daytona Dashboard](https://app.daytona.io/dashboard). To keep using the Daytona v0 API, stay on plugin version 0.1.0: install [`daytona-0.1.0.difypkg`](https://github.com/langgenius/dify-plugins/raw/c084466a2212389d32c7c4390e27b21c6bc7af34/daytonaio/daytona/daytona-0.1.0.difypkg) as a local package. For a custom API URL (self-hosted Daytona), stay on plugin version 0.0.2, the last one built on Daytona SDK 0.x: install [`daytona-0.0.2.difypkg`](https://github.com/langgenius/dify-plugins/raw/20e73d44d55b28f288462a8518b6811210fc1215/daytonaio/daytona/daytona-0.0.2.difypkg).

### Usage

#### Create and use a sandbox

Use **Create Sandbox** to provision a new environment. The contents of the sandbox depend on the image you choose: `snapshot` names an image registered in your Daytona project, `image` a container registry image (such as `python:3.12-slim`) that Daytona imports into the project on first use. If you provide neither, the plugin uses the **Default Image** from its authorization, else its own default image: Debian with Python 3.12, git, curl, pandas, numpy, scipy, matplotlib, seaborn, scikit-learn, and requests. Daytona builds that image once per project, so the first sandbox can take a minute or two (if the build outlasts the tool call, the tool asks you to try again shortly). The tool returns a `sandbox_id` you can pass to subsequent **Run Code** and **Run Command** calls to reuse the same environment. Sandboxes created with a `name` are reused: creating one with the same name and settings again returns the existing sandbox.

#### Quick one-off execution

If you don't pass a `sandbox_id` to **Run Code** or **Run Command**, a temporary ephemeral sandbox is created automatically from the default image, used for the execution, and destroyed afterward (Daytona deletes it after 30 minutes at the latest if the plugin could not).

Each **Run Code** call starts with fresh interpreter state; files the code writes stay in the sandbox, so later calls with the same `sandbox_id` see them (a sandbox created without `sandbox_id` is deleted at the end of the call). TypeScript and JavaScript run on Deno, which the sandbox downloads on its first TypeScript or JavaScript run.

#### Work with a Git repository

Use **Git Clone** to pull a repository into a sandbox, then **Run Command** for finite build and test steps (install dependencies, compile, run tests), using `cwd` to target the checkout. To launch a long-running server from the repo, use **Start Service** (see below) rather than **Run Command**, which waits for the command to finish and would time out. **Run Code** is best for running snippets that operate on the cloned files. Private repositories can be cloned by supplying a username and a password/token.

#### Run and preview a web service

Use **Start Service** to launch a long-running server (bind it to `0.0.0.0` so it is reachable), **Get Preview URL** to obtain an HTTPS URL for its port, and **Get Service Logs** to inspect its output. Each service runs in its own shell session, named by the returned `session_id`. Preview ports are private: open the URL in a browser after signing in to Daytona, or send the returned `token` in the `X-Daytona-Preview-Token` header from a program (the token expires at `token_expires_at`; call **Get Preview URL** again for a new one). A port made public in Daytona needs neither: anyone with the URL can open it, and the returned `token` is empty.

#### Inspect and edit files

Use **List Files**, **Read File**, **Write File**, **Search Files**, and **Find in Files** to explore and modify a sandbox's filesystem, or **Upload File** / **Download File** to move files between Dify and the sandbox.

#### Manage sandboxes

Use **List Sandboxes** to see what exists, and **Manage Sandbox** to change a sandbox's state:

- `stop` keeps the sandbox's disk; its processes end. It also cancels a start that is still waiting for capacity.
- `start` starts a stopped (or paused) sandbox.
- `pause` keeps the disk, memory, and running processes.
- `resume` continues a paused sandbox where it left off.

Sandboxes made by **Create Sandbox** are persistent, which these actions require. After `auto_stop_interval` minutes without activity (default 15) Daytona stops them, and after a day of continuous running it stops them regardless (Daytona plans cap a sandbox's lifetime at one day; the countdown restarts every time the sandbox starts). A stopped sandbox keeps its disk: start it again with `start`. They are deleted only by **Destroy Sandbox**. The Daytona v2 API has no archived state, so the `archive` action of earlier plugin versions is gone: use `stop` instead.

#### Cleanup

Use **Destroy Sandbox** to permanently delete a sandbox you provisioned with **Create Sandbox**. Ephemeral sandboxes created by **Run Code** and **Run Command** are cleaned up automatically.

### Tool Reference

| Tool | Inputs | Returns |
|------|--------|---------|
| `create_sandbox` | `name`, `snapshot` (registered image name or `img_` ID), `image` (registry image), `env_vars` (JSON string), `cpu` (vCPUs), `memory` (GiB), `disk` (GiB), `auto_stop_interval` (minutes, default 15, `0` = never) (all optional) | `sandbox_id` |
| `list_sandboxes` | `limit` (optional, default 50) | `sandboxes` (list of `{id, name, state, persistent}`), `count` |
| `manage_sandbox` | `sandbox_id`, `action` (`start`/`stop`/`pause`/`resume`) (both required) | `success`, `sandbox_id`, `action`, `state` |
| `destroy_sandbox` | `sandbox_id` (required) | `success`, `sandbox_id` |
| `run_code` | `code` (required), `language` (optional: `python`/`typescript`/`javascript`, default `python`), `sandbox_id` (optional, ephemeral if omitted) | `exit_code`, `output` (stdout, stderr, the value of a trailing expression, and the traceback of an error), `sandbox_id`, `charts_count`, `charts` (list of `{mime_types, description}`); any generated charts (e.g. matplotlib) are also emitted as image blobs (PNG, or the chart's own format such as SVG or JPEG) |
| `run_command` | `command` (required), `cwd` (optional), `env_vars` (JSON string, optional), `timeout` (optional, seconds; empty or `0` = no time limit), `sandbox_id` (optional, ephemeral if omitted) | `exit_code` (`-1` if the command was stopped), `output` (combined stdout+stderr), `stdout`, `stderr`, `sandbox_id` |
| `git_clone` | `sandbox_id`, `url`, `path` (all required), `branch`, `commit_id`, `username`, `password` (all optional) | `success`, `sandbox_id`, `url` (credentials redacted), `path`, `branch`, `commit_id` |
| `upload_file` | `sandbox_id`, `file` (Dify file picker), `remote_path` (all required) | `success`, `sandbox_id`, `remote_path`, `size_bytes` |
| `download_file` | `sandbox_id`, `remote_path` (both required) | File as Dify blob plus `success`, `sandbox_id`, `remote_path`, `size_bytes`, `mime_type`, `filename` |
| `read_file` | `sandbox_id`, `remote_path` (both required) | File contents as text plus `success`, `sandbox_id`, `remote_path`, `size_bytes` (max 100 MB) |
| `write_file` | `sandbox_id`, `remote_path`, `content` (all required) | `success`, `sandbox_id`, `remote_path`, `size_bytes` (max 100 MB) |
| `list_files` | `sandbox_id`, `path` (both required) | `entries` (list of `{name, size, is_dir, mode, owner}`), `count` |
| `search_files` | `sandbox_id`, `path`, `pattern` (all required) | `files` (matching file paths), `count` |
| `find_in_files` | `sandbox_id`, `path`, `pattern` (all required) | `matches` (list of `{file, line_number, line_content}`), `count` |
| `start_service` | `sandbox_id`, `command` (both required) | `session_id`, `cmd_id`, `sandbox_id`, `command` |
| `get_service_logs` | `sandbox_id`, `session_id` (required), `cmd_id` (optional) | Logs as text plus `session_id`, `cmd_id`, `sandbox_id`, `stdout`, `stderr`, `running`, `exit_code` |
| `get_preview_url` | `sandbox_id`, `port` (1–65535) (both required) | `url`, `token`, `token_expires_at`, `port`, `sandbox_id`. The URL lasts as long as the sandbox. The port is private: sign in to Daytona to open it in a browser, or send the token in the `X-Daytona-Preview-Token` header. |

### Support

For questions, issues, or feedback about this plugin, contact [support@daytona.io](mailto:support@daytona.io).

### Links

- [Plugin Source Code](https://github.com/daytona/integrations/tree/main/apps/dify-plugin)
- [Daytona Documentation](https://www.daytona.io/docs)
- [Daytona Dashboard](https://app.daytona.io/)
