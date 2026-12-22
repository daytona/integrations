# langchain-daytona-data-analysis

This package provides the `DaytonaDataAnalysisTool` - LangChain tool integration that enables agents to perform secure Python data analysis in a sandboxed environment. It supports multi-step workflows, file uploads/downloads, and custom result handling, making it ideal for automating data analysis tasks with LangChain agents.

## Installation

```bash
pip install -U langchain-daytona-data-analysis
```

Requires Python 3.10+. This release uses the Daytona v2 API through the Daytona SDK (`daytona>=2.16,<3`).

Staying on the Daytona v0 API: the v2 API runs on Daytona Cloud only and has no custom API URL. If you need the v0 API (`daytona.v0`), stay on the previous major release: `pip install "langchain-daytona-data-analysis<2"`. For a custom API URL (self-hosted Daytona), use the last release built on Daytona SDK 0.x: `pip install "langchain-daytona-data-analysis<1"`. See [Migrating from 1.x](#migrating-from-1x) for what changed.

You must configure credentials for Daytona. You can do this in one of three ways:

1. Set the `DAYTONA_API_KEY` environment variable:
	```bash
	export DAYTONA_API_KEY="your-daytona-api-key"
	```

2. Add it to a `.env` file in your project root:
	```env
	DAYTONA_API_KEY=your-daytona-api-key
	```

3. Pass the API key directly when instantiating `DaytonaDataAnalysisTool`:
	```python
	from langchain_daytona_data_analysis import DaytonaDataAnalysisTool

	tool = DaytonaDataAnalysisTool(daytona_api_key="your-daytona-api-key")
	```

## Instantiation

Import and instantiate the tool:

```python
from langchain_daytona_data_analysis import DaytonaDataAnalysisTool
from daytona.v2 import InterpreterResult

 # Optionally, you can pass an on_result callback.
 # This callback lets you apply custom logic to the data analysis result.
 # For example, you can save outputs, display charts, or trigger other actions.
def process_data_analysis_result(result: InterpreterResult):
	print(result.logs.stdout)

tool = DaytonaDataAnalysisTool(
	# daytona_api_key="your-daytona-api-key",  # Only needed if DAYTONA_API_KEY is not set as an environment variable
	# image="my-data-image",  # Sandbox image; see "Sandbox image" below
	# max_lifetime_seconds=3600,  # Daytona deletes the sandbox this long after it is created
	# labels={"team": "data"},  # Labels added to the sandbox
	# code_timeout_seconds=300,  # Time limit for each code execution (default: none)
	# max_output_chars=20_000,  # Cap on printed output returned to the model (beginning and end are kept)
	on_result=process_data_analysis_result
)
```

Creating the tool creates its Daytona sandbox. Call [`close()`](#close) when you are done to delete it.

### Sandbox image

By default the sandbox runs a Python 3.12 image with `pandas`, `numpy`, `scipy`, `matplotlib`, `seaborn`, `scikit-learn`, `requests` and `ipykernel` preinstalled (`default_image()`). Daytona builds it the first time a project uses it, which takes up to a minute, and reuses that build afterwards, so later sandboxes start in about a second.

To use another image, pass `image`:

- the name or `img_` id of an image registered in your Daytona project, or
- a `daytona.v2.ImageBuilder` declaration, which Daytona builds (and reuses) for you:

```python
from daytona.v2 import ImageBuilder
from langchain_daytona_data_analysis import DaytonaDataAnalysisTool, default_image

# The default image plus polars
tool = DaytonaDataAnalysisTool(image=default_image().pip_install("polars"))

# Any registry image; include ipykernel, or the first run installs it from PyPI
tool = DaytonaDataAnalysisTool(
    image=ImageBuilder.from_registry("python:3.12-slim").pip_install("ipykernel", "pandas")
)
```

The tool description tells the model which packages are available; if your image lacks them, say so in your prompt.

### Sandbox lifetime

Daytona deletes the sandbox `max_lifetime_seconds` after it is created (default 3600, one hour), whether or not the tool is still in use, so a tool that is never closed does not keep a sandbox running. Raise it for longer sessions, or call `close()` to delete the sandbox earlier.

## Usage

The model only ever receives text: the code's printed output, plus a one-line summary of each generated chart (for example `- Figure size 640x480 with 1 Axes`). Chart image data stays out of the model's context; the full [`InterpreterResult`](#interpreterresult), PNG data included, is passed to `on_result` and attached to the returned `ToolMessage` as its `artifact`. Printed output longer than `max_output_chars` keeps its beginning and end.

Each invocation runs the script in a fresh Python process, so variables do not carry over between calls; files do. Scripts run in the sandbox user's home directory (`/root` on the default image), where uploaded files are placed.

For example, to save every chart as a PNG file:

```python
import base64

def save_charts(result: InterpreterResult):
	for i, output in enumerate(result.results):
		if "image/png" in output.data:
			with open(f"chart-{i}.png", "wb") as f:
				f.write(base64.b64decode(output.data["image/png"]))

tool = DaytonaDataAnalysisTool(on_result=save_charts)
```

`DaytonaDataAnalysisTool` can be used in three ways:


### Direct Invocation with Args

```python
tool.invoke({'data_analysis_python_code': "print('Hello World')"})
# 'Hello World'
```

### Invocation with ToolCall

```python
model_generated_tool_call = {
    "args": {'data_analysis_python_code': "print('Hello World')"},
    "id": "1",
    "name": tool.name,
    "type": "tool_call",
}

message = tool.invoke(model_generated_tool_call)
message.content   # 'Hello World'
message.artifact  # InterpreterResult(process=InterpreterProcess(reason='exited', exit_code=0, ...), results=(), logs=InterpreterLogs(stdout='Hello World\n', stderr=''), error=None)
```

### Usage Inside an Agent

```python
from langchain.agents import create_agent
from langchain_anthropic import ChatAnthropic

model = ChatAnthropic(
    model_name="claude-haiku-4-5-20251001",
    temperature=0,
    max_tokens_to_sample=1024,
    timeout=None,
    max_retries=2,
    stop=None
)

agent = create_agent(model, tools=[tool])
```

The tool works from synchronous and asynchronous code (`ainvoke`), including Jupyter notebooks.

## API Reference

The following public methods are available on `DaytonaDataAnalysisTool`:

### `download_file(remote_path)`
Downloads a file from the sandbox by its remote path.
- `remote_path`: `str` — Path to the file in the sandbox. A relative path is resolved against the sandbox user's home directory.
- **Returns:** `bytes` — File contents.

**Example:**
```python
# Download a file the code wrote to its working directory
file_bytes = tool.download_file("results.csv")
```

---

### `upload_file(file, description)`
Uploads a file to the sandbox. The file is placed in the sandbox user's home directory (`/root` on the default image), and its path is added to the tool description so the model can find it.
- `file`: `IO` — File-like object to upload.
- `description`: `str` — Description of the file, explaining its purpose and the type of data it contains.
- **Returns:** [`SandboxUploadedFile`](#sandboxuploadedfile) — Metadata about the uploaded file.

**Example:**
Suppose you want to analyze sales data for a retail business. You have a CSV file named `sales_q3_2025.csv` containing columns like `transaction_id`, `date`, `product`, `quantity`, and `revenue`. You want to upload this file and provide a description that gives context for the analysis.

```python
with open("sales_q3_2025.csv", "rb") as f:
    uploaded = tool.upload_file(
        f,
        "CSV file containing Q3 2025 retail sales transactions. Columns: transaction_id, date, product, quantity, revenue."
    )
uploaded.remote_path  # '/root/sales_q3_2025.csv'
```

---

### `remove_uploaded_file(uploaded_file)`
Removes a previously uploaded file from the sandbox.
- `uploaded_file`: [`SandboxUploadedFile`](#sandboxuploadedfile) — The file to remove.

**Example:**
```python
# Remove an uploaded file
tool.remove_uploaded_file(uploaded)
```

---

### `get_sandbox()`
Gets the current sandbox instance.
- **Returns:** [`Sandbox`](#sandbox) — Sandbox instance (`daytona.v2.Sandbox`).

This method provides access to the Daytona sandbox instance, allowing you to inspect sandbox properties and metadata, as well as perform any sandbox-related operations. For details on available attributes and methods, see the [Sandbox](#sandbox) data structure section below.

**Example:**
```python
sandbox = tool.get_sandbox()
sandbox.lifecycle_policy.timeout_at  # When Daytona deletes the sandbox
```

> **Note:** The returned `Sandbox` belongs to Daytona's synchronous client, which cannot be called from a thread running an event loop (for example a Jupyter cell). There, call it through a worker thread, e.g. `await asyncio.to_thread(sandbox.exec, "ls")`.

---

### `install_python_packages(package_names)`
Installs one or more Python packages in the sandbox using pip.
- `package_names`: `str` or `List[str]` — Name(s) of the package(s) to install. A string is passed to `pip install` as is; list items are quoted.
- **Raises:** `RuntimeError` when pip fails.

> **Note:** The packages preinstalled in the default image are listed in [Sandbox image](#sandbox-image). To have extra packages in every sandbox, add them to the image instead.

**Example:**
```python
# Install a single package
tool.install_python_packages("polars")

# Install multiple packages
tool.install_python_packages(["pyarrow", "statsmodels"])
```

---

### `close()`
Closes and deletes the sandbox environment. Once it succeeds, calling it again does nothing; if the delete fails, the error is raised and you can call `close()` again.

> **Note:** Call this method when you are finished with all data analysis tasks to properly clean up resources and avoid unnecessary usage.

**Example:**
```python
# Close the sandbox and clean up
tool.close()
```

---

## Data Structures

### SandboxUploadedFile
Represents metadata about a file uploaded to the sandbox.

- `name`: `str` — Name of the uploaded file in the sandbox
- `remote_path`: `str` — Full path to the file in the sandbox
- `description`: `str` — Description provided during upload

### InterpreterResult
The result of one code execution (`daytona.v2.InterpreterResult`), passed to `on_result` and returned as the `ToolMessage` artifact.

- `logs.stdout`, `logs.stderr`: `str` — Output printed by the code
- `results`: `tuple[InterpreterOutput, ...]` — Rich outputs. A chart has its base64-encoded PNG in `data["image/png"]` (also `png`) and a description in `text`
- `error`: `Optional[InterpreterError]` — The exception the code raised (`name`, `value`, `traceback`), if any
- `process`: `InterpreterProcess` — How the run ended (`reason`, `exit_code`)

`on_result` is called only for runs that succeed.

### Sandbox
Represents a Daytona sandbox instance.

See the full structure and API in the [Daytona Python SDK documentation](https://www.daytona.io/docs/en/sandboxes.md).

## Migrating from 1.x

2.0 moves the tool from the Daytona v0 API to the v2 API:

- `on_result` and the `ToolMessage` artifact receive a `daytona.v2.InterpreterResult` instead of `daytona.v0.ExecutionArtifacts`. Printed output is in `result.logs.stdout`; charts are the `result.results` entries with `data["image/png"]` (base64) instead of `artifacts.charts`.
- The chart summary the model sees no longer includes the chart type and title (`- Figure size 640x480 with 1 Axes` instead of `- scatter: 50k points`).
- Files are uploaded to the sandbox user's home directory, `/root` on the default image, instead of `/home/daytona`. `download_file` resolves relative paths against it.
- The sandbox runs the image described in [Sandbox image](#sandbox-image) instead of the v0 default snapshot. Pass `image` to use another one.
- Daytona deletes the sandbox `max_lifetime_seconds` (default one hour) after it is created. Under v0, an idle sandbox was stopped after 15 minutes by default.
- `install_python_packages` raises `RuntimeError` when pip fails.
- `get_sandbox()` returns a `daytona.v2.Sandbox`.
