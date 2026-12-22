# daytona-adk

Google ADK plugin for secure code execution in [Daytona](https://www.daytona.io) sandboxed environments. This plugin enables ADK agents to execute Python, JavaScript, and TypeScript code, run shell commands, upload scripts and datasets, and read outputs from files in isolated sandboxes.

## Installation

```bash
pip install daytona-adk
```

This release runs on the [Daytona v2 API](https://www.daytona.io/docs) (`daytona>=2.13,<3`, the `daytona.v2` namespace). If your code also uses the `daytona` SDK directly, it shares that `daytona` version: one Python environment can only hold one.

Staying on the previous API: to keep using the previous Daytona API (the SDK's `daytona.v0` namespace), pin the previous major release: `pip install "daytona-adk<2"`. Daytona v2 and the 1.x releases target Daytona Cloud only; for a custom API URL (self-hosted Daytona), use the last release built on Daytona SDK 0.x: `pip install "daytona-adk<1"`.

## Configuration

You must configure credentials for both Daytona (sandbox infrastructure) and Google Gemini (the LLM model used by ADK agents).

### Daytona API Key

Get your API key from [Daytona Dashboard](https://app.daytona.io/dashboard/keys).

You can configure it in one of three ways:

1. Set the `DAYTONA_API_KEY` environment variable:
    ```bash
    export DAYTONA_API_KEY="your-daytona-api-key"
    ```

2. Add it to a `.env` file in your project root:
    ```env
    DAYTONA_API_KEY=your-daytona-api-key
    ```

3. Pass the API key directly when instantiating `DaytonaPlugin`:
    ```python
    from daytona_adk import DaytonaPlugin

    plugin = DaytonaPlugin(api_key="your-daytona-api-key")
    ```

### Google API Key (for Gemini LLM)

Get your API key from [Google AI Studio](https://aistudio.google.com/apikey).

This key is required to access Google's Gemini models (e.g., `gemini-2.5-flash`, `gemini-2.5-pro`).

You need to set it as an environment variable:
```bash
export GOOGLE_API_KEY="your-google-api-key"
```

Or add it to your `.env` file:
```env
GOOGLE_API_KEY=your-google-api-key
```

## Quick Start

```python
import asyncio
from google.adk.agents import Agent
from google.adk.runners import InMemoryRunner
from daytona_adk import DaytonaPlugin


async def main():
    # Create the Daytona plugin
    plugin = DaytonaPlugin()

    # Create an agent with Daytona tools
    agent = Agent(
        model="gemini-2.5-flash",
        name="agent_with_sandbox",
        tools=plugin.get_tools(),
    )

    # Run with InMemoryRunner
    async with InMemoryRunner(
        app_name="my_app",
        agent=agent,
        plugins=[plugin],
    ) as runner:
        response = await runner.run_debug(
            "Execute this Python code: print('Hello from Daytona!')"
        )
        print(response)


if __name__ == "__main__":
    asyncio.run(main())
```

## Usage Patterns

### Using with App (Recommended)

```python
from google.adk.agents import Agent
from google.adk.apps import App
from google.adk.runners import InMemoryRunner
from daytona_adk import DaytonaPlugin

plugin = DaytonaPlugin()

agent = Agent(
    model="gemini-2.5-flash",
    name="agent_with_sandbox",
    tools=plugin.get_tools(),
)

app = App(
    name="my_app",
    root_agent=agent,
    plugins=[plugin],
)

async with InMemoryRunner(app=app) as runner:
    response = await runner.run_debug("Execute Python: print('Hello!')")
```

### Using with Runner Directly

```python
from google.adk.agents import Agent
from google.adk.runners import InMemoryRunner
from daytona_adk import DaytonaPlugin

plugin = DaytonaPlugin()

agent = Agent(
    model="gemini-2.5-flash",
    name="agent_with_sandbox",
    tools=plugin.get_tools(),
)

async with InMemoryRunner(
    app_name="my_app",
    agent=agent,
    plugins=[plugin],
) as runner:
    response = await runner.run_debug("Run command: echo 'Hello!'")
```

## Available Tools

The plugin provides the following tools to ADK agents:

| Tool | Description |
|------|-------------|
| `execute_code_in_daytona` | Execute Python, JavaScript, or TypeScript code |
| `execute_command_in_daytona` | Run shell commands |
| `upload_file_to_daytona` | Upload scripts or data files to the sandbox |
| `read_file_from_daytona` | Read script outputs or generated files |
| `start_long_running_command_daytona` | Start background processes (servers, watchers) |

### Tool Parameters

#### execute_code_in_daytona
- `code` (required): The code snippet to execute
- `language`: Programming language - `python` (default), `javascript`, or `typescript`
- `env`: Environment variables as key-value pairs
- `argv`: Command line arguments
- `timeout`: Timeout in seconds

Returns `result` (stdout, stderr, the value of a trailing expression, and the traceback of an uncaught error) and `exit_code`. A timeout also returns `error`.

Each call runs in a fresh interpreter, so no state carries over between calls. Python runs in an IPython kernel. JavaScript and TypeScript run on [Deno](https://deno.com) (downloaded from `dl.deno.land` on the first JavaScript/TypeScript run in a sandbox): use `import` (for example `import fs from "node:fs"`) instead of `require`, and TypeScript is not type-checked. `argv` is passed through `sys.argv` (Python, `sys.argv[0]` is `-c`) and `process.argv` (JavaScript/TypeScript), with one line of setup code added before yours (so with `argv`, Python tracebacks count that line, and a leading `from __future__` import fails).

#### execute_command_in_daytona
- `command` (required): The shell command to execute
- `cwd`: Working directory (relative paths resolve against the sandbox user's home directory)
- `env`: Environment variables
- `timeout`: Timeout in seconds; the command is killed when it expires

Returns `result` (stdout and stderr) and `exit_code`. A timeout also returns `error`.

#### upload_file_to_daytona
- `file_path` (required): Destination path for the file (relative paths resolve against the sandbox user's home directory; missing parent directories are created)
- `content` (required): File content to upload

#### read_file_from_daytona
- `file_path` (required): Path of the file to read (relative paths resolve against the sandbox user's home directory)

#### start_long_running_command_daytona
- `command` (required): The command to start
- `timeout`: Maximum run time in seconds; the process is killed when it expires. Without it the process runs until the sandbox is deleted. A running process does not count as sandbox activity, so with the default `auto_stop_interval` the sandbox (and the process) is deleted 15 minutes after the agent's last tool call: set `auto_stop_interval=0` for a process that must outlive that.

Returns `process_id`, `pid` (stop the process with `kill <pid>`), `state`, the `output` written so far and `exit_code` (`None` while it runs).

## Plugin Configuration

```python
DaytonaPlugin(
    api_key="your-api-key",           # Daytona API key (or use DAYTONA_API_KEY env var)
    plugin_name="daytona_plugin",     # Plugin identifier
    sandbox_name="my-sandbox",        # Optional sandbox name
    env_vars={"KEY": "value"},        # Environment variables for the sandbox
    labels={"env": "dev"},            # Custom labels
    auto_stop_interval=15,            # Delete after N idle minutes (default 15, 0 to disable)
    max_lifetime_seconds=86400,       # Delete N seconds after creation (default and usual maximum: 86400 = 24 h)
)
```

Constructing the plugin makes no request. The sandbox is created in the background when a run starts (the plugin's `before_run_callback`), so it boots while the model works on its first answer; if the plugin is not registered with the runner, the first tool call creates it. Concurrent tool calls share one creation, and a failed creation is reported by the tool call and retried on the next one. ADK's synchronous `Runner.run()` works too: it runs each turn in a new event loop, and the plugin reconnects to the same sandbox from it. If Daytona has deleted the sandbox by then (idle timeout or lifetime), the plugin creates a new, empty one.

The sandbox is deleted when the plugin closes (the runner calls `close()` on exit, waiting for a creation still in progress), after `auto_stop_interval` minutes without activity, or `max_lifetime_seconds` after creation, whichever comes first. Daytona v2 always applies a lifetime to a sandbox (300 seconds when none is set), and 86400 seconds is the maximum unless your plan allows more.

The idle timeout counts tool calls as activity, including a command while it runs, but not a process started with `start_long_running_command_daytona` (see Daytona's [lifecycle docs](https://www.daytona.com/docs/lifecycle#idle-timeout)). To keep the sandbox for a server the agent started and no longer calls, set `auto_stop_interval=0`; the lifetime still applies. To delete the sandbox from synchronous code, call `plugin.destroy_sandbox()` (it raises inside a running event loop; use `await plugin.close()` there); a later tool call creates a new sandbox.

The sandbox runs Daytona's default image (Debian with Python 3.12, git and curl) as `root`, with home directory `/root`.

### Changes from 1.x (Daytona v2)

- `auto_stop_interval` now deletes the idle sandbox instead of stopping it; a deleted sandbox and its files are gone.
- `auto_delete_interval` is deprecated and ignored (it emits a `FutureWarning`): v2 has no retention period after a stop. Use `max_lifetime_seconds` to bound the sandbox's lifetime.
- New `max_lifetime_seconds` option (default 24 hours).
- JavaScript and TypeScript run on Deno instead of Node.js and ts-node (see [execute_code_in_daytona](#execute_code_in_daytona)).
- `start_long_running_command_daytona` returns `process_id`, `pid` and `state` instead of `session_id`, and `timeout` now limits how long the process runs.
- Relative paths resolve against the sandbox user's home directory, which is `/root` (it was `/home/daytona`).
- The sandbox is created when a run starts or on the first tool call, not in the constructor, so `DaytonaPlugin()` no longer fails on a missing or invalid API key: the error is reported by the first tool call. The plugin uses the async v2 client (`daytona.AsyncDaytona`).
- The tool classes take the plugin (or an `AsyncSandbox` from `daytona.AsyncDaytona().v2`) instead of a sandbox: `ExecuteCodeTool(plugin)`. `plugin.get_tools()` is unchanged. An `AsyncSandbox` only works on the event loop its client was created on, so use it with `Runner.run_async()`; ADK's synchronous `Runner.run()` runs each turn in a new event loop, which the plugin handles and a bare `AsyncSandbox` does not.
- `destroy_sandbox()` raises `RuntimeError` inside a running event loop; use `await plugin.close()` there.

## Examples

See the [examples/](examples/) directory for complete working examples:

**Usage Patterns:**
- [`patterns/with_app.py`](examples/patterns/with_app.py) - Using DaytonaPlugin with the App pattern (recommended)
- [`patterns/with_runner.py`](examples/patterns/with_runner.py) - Using DaytonaPlugin with Runner directly

**Specific Use Cases:**
- [`multi_language_execution.py`](examples/multi_language_execution.py) - Execute Python, JavaScript, and TypeScript code
- [`file_operations.py`](examples/file_operations.py) - Upload scripts, execute them, and read output files
- [`long_running_process.py`](examples/long_running_process.py) - Start and manage background processes

## Architecture

```
packages/adk-plugin/
├── daytona_adk/
│   ├── __init__.py           # Package exports
│   ├── plugin.py             # DaytonaPlugin (extends BasePlugin)
│   └── tools.py              # ADK tool implementations
├── examples/
│   ├── patterns/
│   │   ├── with_app.py       # App pattern example
│   │   └── with_runner.py    # Runner pattern example
│   ├── multi_language_execution.py  # Multi-language code execution
│   ├── file_operations.py           # Script upload and file reading
│   └── long_running_process.py      # Background process management
├── tests/
│   ├── test_plugin.py        # Plugin unit tests (offline, mocked SDK)
│   ├── test_sdk_contract.py  # Checks the installed SDK has the v2 calls used
│   ├── test_tools_offline.py # Tool unit tests (offline, mocked SDK)
│   └── test_tools.py         # Live tool tests (need DAYTONA_API_KEY)
└── pyproject.toml
```

### Key Components

1. **DaytonaPlugin**: Extends `BasePlugin`
   - Creates the sandbox in the background when a run starts (or on the first
     tool call) and deletes it on close
   - Provides tools via `get_tools()`
   - Implements lifecycle callbacks

2. **Tools**: ADK tool implementations using `BaseTool`
   - Each tool wraps async Daytona v2 SDK operations
   - Shared sandbox instance for state persistence

## License

Apache 2.0 - See [LICENSE](LICENSE) file for details.

## References

- [Daytona Documentation](https://www.daytona.io/docs)
- [Google ADK Documentation](https://google.github.io/adk-docs/)
