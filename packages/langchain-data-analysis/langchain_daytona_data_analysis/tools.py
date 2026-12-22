import ast
import asyncio
import contextvars
import functools
import os
import posixpath
import re
import shlex
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import (
    IO,
    Any,
    Callable,
    Dict,
    List,
    Literal,
    Optional,
    Tuple,
    Type,
    TypeVar,
    Union,
)

from daytona import (  # type: ignore
    Daytona,
    DaytonaConfig,
    DaytonaConnectionError,
    DaytonaError,
    DaytonaInternalServerError,
    DaytonaNotFoundError,
    DaytonaServiceUnavailableError,
)
from daytona.v2 import (  # type: ignore
    ImageBuilder,
    InterpreterResult,
    Sandbox,
)
from daytona.v2.errors import (  # type: ignore
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)
from langchain_core.callbacks import (  # type: ignore
    CallbackManagerForToolRun,
)
from langchain_core.tools import BaseTool  # type: ignore
from pydantic import BaseModel, Field, PrivateAttr  # type: ignore

# Python packages preinstalled in the default sandbox image. ipykernel lets the sandbox start
# the code interpreter without installing it from PyPI on the first run.
DEFAULT_PYTHON_PACKAGES = (
    "ipykernel",
    "matplotlib",
    "numpy",
    "pandas",
    "requests",
    "scikit-learn",
    "scipy",
    "seaborn",
)

# Daytona deletes the sandbox this many seconds after it is created, whether or not the tool
# is still in use. One hour covers a long interactive analysis session while bounding the cost
# of a tool that is never closed.
DEFAULT_MAX_LIFETIME_SECONDS = 3600

# Seconds to wait before each retry of a sandbox create that failed with a transient error.
_CREATE_RETRY_DELAYS = (1.0, 3.0)

_T = TypeVar("_T")


def _new_idempotency_key() -> str:
    return f"langchain-daytona-data-analysis-{uuid.uuid4()}"


def _in_running_loop() -> bool:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return False
    return True


def _is_transient(error: DaytonaError) -> bool:
    """Whether a failed sandbox create may succeed when sent again.

    A request that got no answer (a dropped connection, or a create the client gave up
    waiting for, which the SDK says to retry with the same idempotency key) or a 5xx
    answer other than 501 (502 and 504 arrive as InternalServerError); never a 4xx."""
    if isinstance(error, (DaytonaConnectionError, SandboxCreateRequestTimeoutError)):
        return True
    if isinstance(error, (DaytonaInternalServerError, DaytonaServiceUnavailableError)):
        return getattr(error, "status_code", None) != 501
    return False


def _off_event_loop(method: Callable[..., _T]) -> Callable[..., _T]:
    """Make a method that uses the synchronous Daytona client callable from an event loop.

    The client refuses calls from a thread running an event loop (a Jupyter notebook, or
    async code calling `invoke`), so there the call runs on a worker thread while the
    caller waits, as a blocking client would.
    """

    @functools.wraps(method)
    def wrapper(*args: Any, **kwargs: Any) -> _T:
        if not _in_running_loop():
            return method(*args, **kwargs)
        context = contextvars.copy_context()
        with ThreadPoolExecutor(max_workers=1) as executor:
            return executor.submit(context.run, method, *args, **kwargs).result()

    return wrapper


def default_image() -> ImageBuilder:
    """The image the tool's sandbox runs when no `image` is given.

    Daytona builds it once per project and reuses the build for identical declarations.
    """
    return ImageBuilder.debian_slim("3.12").pip_install(*DEFAULT_PYTHON_PACKAGES)


class DaytonaDataAnalysisToolInput(BaseModel):
    """Input schema for DaytonaDataAnalysisTool."""

    data_analysis_python_code: str = Field(...,         
        examples=["print('Hello World')"],
        description=(
            "The python script to be evaluated. "
            "The contents will be in main.py. "
            "It should not be in markdown format."
        ),)

class SandboxUploadedFile(BaseModel):
    """Description of the uploaded file with its remote path."""
    name: str
    remote_path: str
    description: str

tool_base_description = """\
Tool for running python code in a sandboxed environment for data analysis. \
The environment is long running and exists across multiple executions. \
You must send the whole script every time and print your outputs. \
Script should be pure python code that can be evaluated. \
It should be in python format NOT markdown. \
The code should NOT be wrapped in backticks. \
Python packages including requests, matplotlib, scipy, numpy, pandas, seaborn \
and scikit-learn are available. Create and display chart using `plt.show()`."""


_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")


def _truncation_marker(omitted: int) -> str:
    return f"\n... [{omitted} characters truncated] ...\n"


def _join_output(*parts: str) -> str:
    """Concatenate output streams, each ending on its own line."""
    return "".join(part if part.endswith("\n") else part + "\n" for part in parts if part)


def _is_chart(output: Any) -> bool:
    return any(str(mime).startswith("image/") for mime in output.data)


def _error_text(result: InterpreterResult) -> str:
    """The traceback of a failed run as plain text (the kernel colors it with ANSI codes)."""
    error = result.error
    if error is None:
        return ""
    lines = [_ANSI_ESCAPE.sub("", line).rstrip("\n") for line in error.traceback]
    text = "\n".join(line for line in lines if line)
    return text or f"{error.name}: {error.value}"


class DaytonaDataAnalysisTool(BaseTool):  # type: ignore[override]
    """Tool for running python code in a sandboxed environment for data analysis.


     Setup:
          Install ``langchain-daytona-data-analysis`` and set credentials for Daytona:


          1. Set the environment variable:
              .. code-block:: bash

                  export DAYTONA_API_KEY="your-api-key"

          2. Or, add it to a `.env` file in your project root:
              .. code-block:: bash

                  DAYTONA_API_KEY=your-api-key

          3. Or, pass it directly as a parameter:
              .. code-block:: python

                  tool = DaytonaDataAnalysisTool(daytona_api_key="your-api-key")

          Then install the package:
              .. code-block:: bash

                  pip install -U langchain-daytona-data-analysis


    Key init args:
        daytona_api_key: Optional[str]
            Daytona API key. Not required if API key is set via env variable.
        on_result: Optional[Callable[[InterpreterResult], Any]]
            Method which specifies actions to do with a result of data analysis.
            Receives one argument of type ``daytona.v2.InterpreterResult``:
                logs.stdout / logs.stderr (str): Output printed by the code
                results (tuple[InterpreterOutput, ...]): Rich outputs; a chart has its
                    base64 PNG in ``data['image/png']`` (also ``png``)
                error (Optional[InterpreterError]): The exception the code raised, if any
                process (InterpreterProcess): ``reason`` and ``exit_code`` of the run
        image: Optional[Union[str, ImageBuilder]]
            Sandbox image: the name or ``img_`` id of an image registered in your Daytona
            project, or a ``daytona.v2.ImageBuilder`` declaration. Defaults to a Python 3.12
            image with pandas, numpy, scipy, matplotlib, seaborn, scikit-learn, requests
            and ipykernel (see ``default_image()``).
        max_lifetime_seconds: int
            Seconds after which Daytona deletes the sandbox, whether or not it is still in
            use (default 3600). Call ``close()`` to delete it earlier.
        labels: Optional[Dict[str, str]]
            Labels added to the sandbox.
        code_timeout_seconds: Optional[float]
            Time limit for each code execution; the run is interrupted when it is reached.
            ``None`` (default) means no limit.
        max_output_chars: int
            Maximum characters of printed output returned to the model (default 20000).
            Longer output keeps its beginning and end.

    The model receives the printed output plus a one-line summary of each chart. Chart
    image data never enters the model's context: the full InterpreterResult goes to
    ``on_result`` and to the ``artifact`` of the returned ToolMessage.


    Instantiation:
        .. code-block:: python

            from langchain_daytona_data_analysis import DaytonaDataAnalysisTool
            tool = DaytonaDataAnalysisTool(
                # daytona_api_key="...",
                # on_result="..."
            )

    Invocation with args:
        .. code-block:: python

            tool.invoke({'data_analysis_python_code': "print('Hello World')"})

        .. code-block:: python

            'Hello World'

    Invocation with ToolCall:

        .. code-block:: python

            tool.invoke({"args": {'data_analysis_python_code': "print('Hello World')"}, "id": "1", "name": "daytona_data_analysis", "type": "tool_call"})

        .. code-block:: python

            ToolMessage(content='Hello World', name='daytona_data_analysis', tool_call_id='1', artifact=InterpreterResult(process=InterpreterProcess(reason='exited', exit_code=0, ...), results=(), logs=InterpreterLogs(stdout='Hello World\n', stderr=''), error=None))

    """  # noqa: E501

    name: str = "daytona_data_analysis"
    description: str = tool_base_description
    args_schema: Type[BaseModel] = DaytonaDataAnalysisToolInput
    response_format: Literal["content_and_artifact"] = "content_and_artifact"
    max_output_chars: int = Field(default=20_000, gt=0)
    code_timeout_seconds: Optional[float] = Field(default=None, gt=0)

    _daytonaClient: Daytona = PrivateAttr()
    _sandbox: Sandbox = PrivateAttr()
    _home: Optional[str] = PrivateAttr(default=None)
    _closed: bool = PrivateAttr(default=False)
    _sandbox_uploaded_files: List[SandboxUploadedFile] = PrivateAttr(default_factory=list)
    _on_result = PrivateAttr()

    @property
    def _uploaded_files_description(self) -> str:
        if len(self._sandbox_uploaded_files) == 0:
            return ""
        lines = ["The following files available in the sandbox:"]

        for f in self._sandbox_uploaded_files:
            if f.description == "":
                lines.append(f"- path: `{f.remote_path}`")
            else:
                lines.append(
                    f"- path: `{f.remote_path}` \n description: `{f.description}`"
                )
        return "\n".join(lines)
    
    def __init__(
        self,
        daytona_api_key: Optional[str] = None,
        on_result: Optional[Callable[[InterpreterResult], Any]] = None,
        image: Optional[Union[str, ImageBuilder]] = None,
        max_lifetime_seconds: int = DEFAULT_MAX_LIFETIME_SECONDS,
        labels: Optional[Dict[str, str]] = None,
        **kwargs: Any,
    ):
        super().__init__(description=tool_base_description, **kwargs)
        if isinstance(max_lifetime_seconds, bool) or not isinstance(max_lifetime_seconds, int):
            raise ValueError("max_lifetime_seconds must be an integer")
        if max_lifetime_seconds < 1:
            raise ValueError("max_lifetime_seconds must be at least 1")
        daytona_api_key = daytona_api_key or os.environ.get("DAYTONA_API_KEY")
        self._daytonaClient = Daytona(DaytonaConfig(api_key=daytona_api_key))
        self._sandbox = self._create_sandbox(
            image if image is not None else default_image(),
            labels=labels,
            # A sandbox without an explicit lifetime is deleted after 300 seconds.
            lifecycle_policy={"timeout_seconds": max_lifetime_seconds, "on_timeout": "delete"},
            # The same key makes a retried create return the sandbox the first attempt made.
            idempotency_key=_new_idempotency_key(),
        )
        self._on_result = on_result

    @_off_event_loop
    def _create_sandbox(self, image: Union[str, ImageBuilder], **options: Any) -> Sandbox:
        # The SDK retries only a 503 or 429 answer to the create request itself, not a dropped
        # connection or a 5xx while it builds and waits for the image. A retry after such an
        # error sends the same idempotency key, so it returns the sandbox an earlier attempt
        # created instead of making a second one.
        delays = iter(_CREATE_RETRY_DELAYS)
        while True:
            try:
                if isinstance(image, str):
                    return self._daytonaClient.v2.create(image, **options)
                return self._daytonaClient.v2.create_from_build(image, **options)
            except SandboxTerminalStateError as error:
                # The sandbox this create made failed (or vanished) before it started. It
                # keeps the idempotency key until it is deleted, so delete it and retry
                # with a new key.
                self._delete_failed_sandbox(error.sandbox_id)
                options = {**options, "idempotency_key": _new_idempotency_key()}
                delay = next(delays, None)
                if delay is None:
                    raise
            except DaytonaError as error:
                delay = next(delays, None) if _is_transient(error) else None
                if delay is None:
                    raise
            time.sleep(delay)

    def _delete_failed_sandbox(self, sandbox_id: str) -> None:
        try:
            self._daytonaClient.v2.delete(sandbox_id)
        except DaytonaError:
            # Already gone, or the delete failed; the create's error is what matters.
            pass

    @property
    @_off_event_loop
    def home_dir(self) -> str:
        """Home directory of the sandbox user, where uploaded files are placed."""
        if self._home is None:
            result = self._sandbox.exec('printf %s "$HOME"')
            home = result.stdout.strip()
            if result.exit_code != 0 or not home.startswith("/"):
                raise RuntimeError(
                    "Could not resolve the sandbox user's home directory "
                    f"(exit code {result.exit_code}): {result.stderr.strip()}"
                )
            self._home = home
        return self._home

    def _resolve_path(self, remote_path: str) -> str:
        if posixpath.isabs(remote_path):
            return remote_path
        return posixpath.join(self.home_dir, remote_path)

    @_off_event_loop
    def _run(
        self,
        data_analysis_python_code: str,
        run_manager: Optional[CallbackManagerForToolRun] = None,
    ) -> Tuple[str, InterpreterResult]:
        python_code_to_exec = self._add_last_line_print(data_analysis_python_code)

        # A throwaway kernel per run, like a fresh `python main.py`: the tool description
        # asks for the whole script on every call, and only files persist between runs.
        result = self._sandbox.run_code(
            python_code_to_exec,
            language="python",
            isolated=True,
            cwd=self.home_dir,
            timeout=self.code_timeout_seconds,
        )
        exit_code = result.process.exit_code
        if result.error is not None or exit_code != 0:
            if exit_code is not None:
                status = f"Python code execution exited with code {exit_code}"
            else:
                status = f"Python code execution did not finish ({result.process.reason})"
            output = _join_output(result.logs.stdout, result.logs.stderr, _error_text(result))
            return f"{status}\nResult: {self._truncate(output)}", result

        if self._on_result is not None:
            self._on_result(result)
        return self._describe(result), result

    def _describe(self, result: InterpreterResult) -> str:
        """Build the text the model sees: printed output and chart summaries, no image data."""
        sections = []
        charts = [output for output in result.results if _is_chart(output)]
        displayed = [
            output.text for output in result.results if not _is_chart(output) and output.text
        ]
        printed = _join_output(result.logs.stdout, result.logs.stderr, *displayed)
        if printed.strip():
            sections.append(self._truncate(printed).rstrip("\n"))
        if charts:
            lines = [
                f"Generated {len(charts)} chart(s). The image data was passed to "
                "the application and is not included here:"
            ]
            for chart in charts:
                summary = " ".join((chart.text or "").strip("<>").split()) or "chart"
                lines.append(f"- {summary}")
            sections.append("\n".join(lines))
        if not sections:
            return "Python code executed successfully with no output."
        return "\n\n".join(sections)

    def _truncate(self, text: str) -> str:
        """Cap text at `max_output_chars`, keeping its beginning and end around a marker."""
        limit = self.max_output_chars
        if len(text) <= limit:
            return text
        # Size the marker for the largest possible count so the result stays within the limit.
        kept = limit - len(_truncation_marker(len(text)))
        if kept <= 0:
            return text[:limit]
        head = kept // 2
        tail = kept - head
        return text[:head] + _truncation_marker(len(text) - kept) + text[-tail:]
    
    @_off_event_loop
    def close(self) -> None:
        """Close and delete sandbox."""
        self._sandbox_uploaded_files = []
        if self._closed:
            return
        try:
            self._daytonaClient.v2.delete(self._sandbox)
        except DaytonaNotFoundError:
            # Already deleted, e.g. when its max lifetime ran out.
            pass
        # Only after the delete went through, so a failed close can be retried.
        self._closed = True
        self._daytonaClient.close()

    @_off_event_loop
    def install_python_packages(self, package_names: Union[str, List[str]]) -> None:
        """Install python packages in the sandbox.

        Raises RuntimeError when pip fails."""
        if isinstance(package_names, str):
            packages_str = package_names
        else:
            packages_str = " ".join(shlex.quote(name) for name in package_names)
        command = f"pip install {packages_str}"
        result = self._sandbox.exec(command)
        if result.exit_code != 0:
            raise RuntimeError(
                f"`{command}` exited with code {result.exit_code}: "
                f"{self._truncate(result.stderr or result.stdout).strip()}"
            )

    @_off_event_loop
    def download_file(self, remote_path: str) -> bytes:
        """Download file from the sandbox.

        A relative path is resolved against the sandbox user's home directory."""
        return self._sandbox.fs.read_bytes(self._resolve_path(remote_path))

    @_off_event_loop
    def upload_file(self, file: IO, description: str) -> SandboxUploadedFile:
        """Upload file to the sandbox.

        The file is uploaded to the sandbox user's home directory (`/root` on the
        default image)."""

        fileName = os.path.basename(file.name)
        fileRemotePath = posixpath.join(self.home_dir, fileName)
        file_bytes = file.read()
        if isinstance(file_bytes, str):
            file_bytes = file_bytes.encode("utf-8")
        self._sandbox.fs.write_bytes(fileRemotePath, file_bytes)

        sandboxFile = SandboxUploadedFile(
            name=os.path.basename(file.name),
            remote_path=fileRemotePath,
            description=description,
        )
        self._sandbox_uploaded_files.append(sandboxFile)
        self.description = tool_base_description + "\n" + self._uploaded_files_description
        return sandboxFile

    @_off_event_loop
    def remove_uploaded_file(self, uploaded_file: SandboxUploadedFile) -> None:
        """Remove uploaded file from the sandbox."""
        self._sandbox.fs.remove(uploaded_file.remote_path)
        self._sandbox_uploaded_files = [
            f
            for f in self._sandbox_uploaded_files
            if f.remote_path != uploaded_file.remote_path
        ]
        self.description = tool_base_description + "\n" + self._uploaded_files_description

    @_off_event_loop
    def get_sandbox(self) -> Sandbox:
        """Get the current sandbox instance."""
        return self._daytonaClient.v2.get(self._sandbox.id)
    
    def _unparse(self, tree: ast.AST) -> str:
        """Unparse the AST back into source code."""
        return ast.unparse(tree)
    
    def _add_last_line_print(self, code: str) -> str:
        """Add print statement to the last line if it's missing.

        Sometimes, the LLM-generated code doesn't have `print(variable_name)`, instead the
            LLM tries to print the variable only by writing `variable_name` (as you would in
            REPL, for example).

        This methods checks the AST of the generated Python code and, like a REPL, prints
            the value of a trailing expression unless that value is None. Calls such as
            `plt.show()` return None, so they don't add a stray "None" line to the output.
        """
        tree = ast.parse(code)
        if not tree.body:
            return code
        node = tree.body[-1]
        if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            if isinstance(node.value.func, ast.Name) and node.value.func.id == "print":
                return self._unparse(tree)

        if isinstance(node, ast.Expr):
            # Passing the value into a lambda evaluates the expression exactly once
            # without adding a helper name to the script's globals.
            print_unless_none = ast.parse(
                "lambda value: print(value) if value is not None else None", mode="eval"
            ).body
            tree.body[-1] = ast.Expr(
                value=ast.Call(func=print_unless_none, args=[node.value], keywords=[])
            )

        return self._unparse(tree)
