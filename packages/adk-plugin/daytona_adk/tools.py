"""Daytona tools for ADK agents.

Provides ADK tool implementations for code execution in Daytona sandbox.
"""

import json
import logging
import posixpath
import re
from typing import Any, Dict, List, Optional, Protocol, Tuple, Union

from daytona.v2 import AsyncProcessHandle, AsyncSandbox, InterpreterResult, ProcessResult
from google.adk.tools import BaseTool, ToolContext
from google.genai import types

logger = logging.getLogger(__name__)

_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class SandboxProvider(Protocol):
    """Hands out a ready sandbox, creating it on first use (``DaytonaPlugin`` is one)."""

    async def ensure_sandbox(self) -> AsyncSandbox: ...


SandboxSource = Union[AsyncSandbox, SandboxProvider]


class _SandboxTool(BaseTool):
    """Base for tools that run Daytona calls for an ADK agent."""

    sandbox: SandboxSource
    _home: Optional[Tuple[str, str]] = None

    async def _get_sandbox(self) -> AsyncSandbox:
        if isinstance(self.sandbox, AsyncSandbox):
            return self.sandbox
        return await self.sandbox.ensure_sandbox()

    async def _resolve_path(self, sandbox: AsyncSandbox, path: str) -> str:
        """Return ``path`` as an absolute sandbox path (the v2 API refuses relative ones)."""
        if path.startswith("/"):
            return path
        if self._home is None or self._home[0] != sandbox.id:
            home = (await sandbox.exec('printf %s "$HOME"')).stdout.strip() or "/"
            self._home = (sandbox.id, home)
        if path == "~" or path.startswith("~/"):
            path = path[2:]
        return posixpath.normpath(posixpath.join(self._home[1], path))


def _argv_preamble(language: str, argv: List[Any]) -> str:
    """Code that sets the script arguments: v2 code execution has no argv."""
    args = [str(arg) for arg in argv]
    if language == "python":
        # Matches `python -c <code> <args>`, which is how code ran before.
        argv_literal = repr(["-c", *args])
        return f"import sys as _daytona_sys; _daytona_sys.argv = {argv_literal}; del _daytona_sys\n"
    # Matches `node <script> <args>`; Deno exposes Node's process global.
    script = "script.js" if language == "javascript" else "script.ts"
    return f"process.argv = [process.argv[0], {json.dumps(script)}, ...{json.dumps(args)}];\n"


def _code_output(result: InterpreterResult) -> str:
    """Combine an interpreter result into one text block, like a script's console output."""
    parts = [result.logs.stdout, result.logs.stderr]
    for output in result.results:
        if output.is_main_result and output.text:
            parts.append(output.text if output.text.endswith("\n") else output.text + "\n")
    error = result.error
    if error is not None and error.name == "SystemExit":
        # sys.exit("message") prints the message, as a script would.
        if _system_exit_status(error.value) is None:
            parts.append(error.value.strip() + "\n")
    elif error is not None:
        traceback = "\n".join(error.traceback) or f"{error.name}: {error.value}"
        parts.append(_ANSI_ESCAPE.sub("", traceback).rstrip("\n") + "\n")
    return "".join(parts)


def _system_exit_status(value: str) -> Optional[int]:
    """The status of ``sys.exit(value)``, or ``None`` for a message (status 1)."""
    value = value.strip()
    if value in ("", "None"):
        return 0
    try:
        return int(value)
    except ValueError:
        return None


def _code_exit_code(result: InterpreterResult) -> int:
    """Exit code of a code run; ``sys.exit(n)`` reports ``n`` as a script would."""
    error = result.error
    if error is not None and error.name == "SystemExit":
        status = _system_exit_status(error.value)
        return 1 if status is None else status
    if result.process.exit_code is None:
        return -1
    return result.process.exit_code


def _timed_out(result: InterpreterResult) -> bool:
    """Whether a run given a ``timeout`` ended because the SDK interrupted it.

    The SDK interrupts the kernel when the timeout expires, and the result shape
    depends on the SDK version, the sandbox and the language, so every known form
    counts (most authoritative first):

    - ``process.reason`` is ``"timed_out"`` (the run never finished, or was still
      queued), or ``"signaled"`` with ``SIGINT``, the interrupt the SDK sends (as
      the JavaScript/TypeScript kernel reports it; other signals are the code's own);
    - Python reports the interrupt as a ``KeyboardInterrupt`` error;
    - or only as a ``KeyboardInterrupt`` traceback in the output, with no error.
    """
    if result.process.reason == "timed_out":
        return True
    if result.process.reason == "signaled":
        return result.process.signal == "INT"
    if result.error is not None:
        return result.error.name == "KeyboardInterrupt"
    if result.process.exit_code == 0:
        return False
    output = result.logs.stderr + result.logs.stdout
    return "KeyboardInterrupt" in _ANSI_ESCAPE.sub("", output)


def _process_exit_code(result: ProcessResult) -> int:
    return -1 if result.exit_code is None else result.exit_code


_MAX_LOG_PAGES = 20


async def _read_logs(handle: AsyncProcessHandle) -> str:
    """The output a process has written so far, following the log pages to the current tail."""
    parts: List[str] = []
    cursor: Optional[str] = None
    # Bounded: a process that writes faster than the pages are read never reaches a tail.
    for _ in range(_MAX_LOG_PAGES):
        page = await handle.logs(cursor=cursor)
        parts.extend(frame.data for frame in page.items)
        if page.eof or not page.items or page.next_cursor == cursor:
            break
        cursor = page.next_cursor
    return "".join(parts)


class ExecuteCodeTool(_SandboxTool):
    """Tool for executing code snippets inside the Daytona sandbox."""

    def __init__(self, sandbox: SandboxSource):
        super().__init__(
            name="execute_code_in_daytona",
            description=(
                "Execute Python, JavaScript, or TypeScript code inside the Daytona sandbox. "
                "Provide the code snippet and language. "
                "Supported languages: 'python' (default), 'javascript', 'typescript'."
            ),
        )
        self.sandbox = sandbox

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "code": types.Schema(
                        type=types.Type.STRING,
                        description="The code snippet to execute.",
                    ),
                    "language": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "Programming language. Optional; defaults to 'python' when omitted. "
                            "MUST be set to 'javascript' or 'typescript' to execute those languages — "
                            "omitting this field will run the code through the Python interpreter. "
                            "JavaScript and TypeScript run on Deno: use `import` (e.g. "
                            "`import fs from 'node:fs'`), not `require`."
                        ),
                        enum=["python", "javascript", "typescript"],
                    ),
                    "env": types.Schema(
                        type=types.Type.OBJECT,
                        description="Optional environment variables as key-value pairs.",
                    ),
                    "argv": types.Schema(
                        type=types.Type.ARRAY,
                        items=types.Schema(type=types.Type.STRING),
                        description="Optional command line arguments.",
                    ),
                    "timeout": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional timeout in seconds.",
                    ),
                },
                required=["code"],
            ),
        )

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        """Execute code inside the Daytona sandbox."""
        code = args.get("code", "")
        language = (args.get("language") or "python").lower()
        env = args.get("env")
        argv = args.get("argv")
        timeout = args.get("timeout")

        logger.debug(f"Executing {language} code (length: {len(code)} chars)")

        if language not in ("python", "javascript", "typescript"):
            logger.warning(f"Unsupported language requested: {language}")
            return {"error": f"Unsupported language: {language}", "exit_code": -1}

        try:
            if argv:
                code = _argv_preamble(language, argv) + code
            sandbox = await self._get_sandbox()
            # isolated=True: each call runs in a fresh kernel, like a separate script.
            response = await sandbox.run_code(
                code,
                language=language,
                isolated=True,
                env=env,
                timeout=timeout,
            )
            output = _code_output(response)
            exit_code = _code_exit_code(response)
            logger.debug(f"Code execution completed with exit_code: {exit_code}")
            if timeout and _timed_out(response):
                return {
                    "error": f"Code execution timed out after {timeout} seconds",
                    "result": output,
                    "exit_code": exit_code,
                }
            return {"result": output, "exit_code": exit_code}

        except Exception as e:
            logger.error(f"Code execution failed: {e}")
            return {"error": str(e), "exit_code": -1}


class ExecuteCommandTool(_SandboxTool):
    """Tool for executing shell commands inside the Daytona sandbox."""

    def __init__(self, sandbox: SandboxSource):
        super().__init__(
            name="execute_command_in_daytona",
            description=(
                "Execute a shell command inside the Daytona sandbox. Provide the command to run."
            ),
        )
        self.sandbox = sandbox

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "command": types.Schema(
                        type=types.Type.STRING,
                        description="The shell command to execute.",
                    ),
                    "cwd": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "Optional working directory for the command. "
                            "Relative paths resolve against the sandbox user's home directory."
                        ),
                    ),
                    "env": types.Schema(
                        type=types.Type.OBJECT,
                        description="Optional environment variables as key-value pairs.",
                    ),
                    "timeout": types.Schema(
                        type=types.Type.INTEGER,
                        description="Optional timeout in seconds.",
                    ),
                },
                required=["command"],
            ),
        )

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        """Execute a command inside the Daytona sandbox."""
        command = args.get("command", "")
        cwd = args.get("cwd")
        env = args.get("env")
        timeout = args.get("timeout")

        logger.debug(f"Executing command: {command[:100]}{'...' if len(command) > 100 else ''}")

        try:
            sandbox = await self._get_sandbox()
            response = await sandbox.exec(
                command,
                cwd=await self._resolve_path(sandbox, cwd) if cwd else None,
                env=env,
                execution_timeout=timeout,
            )
            exit_code = _process_exit_code(response)
            logger.debug(f"Command completed with exit_code: {exit_code}")
            if response.reason == "timed_out":
                return {
                    "error": f"Command timed out after {timeout} seconds",
                    "result": response.output,
                    "exit_code": exit_code,
                }
            return {"result": response.output, "exit_code": exit_code}
        except Exception as e:
            logger.error(f"Command execution failed: {e}")
            return {"error": str(e), "exit_code": -1}


class UploadFileTool(_SandboxTool):
    """Tool for uploading files to the Daytona sandbox."""

    def __init__(self, sandbox: SandboxSource):
        super().__init__(
            name="upload_file_to_daytona",
            description=(
                "Upload a file to the Daytona sandbox. Provide the file path and content."
            ),
        )
        self.sandbox = sandbox

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "file_path": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "The destination path in the sandbox. Relative paths resolve "
                            "against the sandbox user's home directory."
                        ),
                    ),
                    "content": types.Schema(
                        type=types.Type.STRING,
                        description="The file content to upload.",
                    ),
                },
                required=["file_path", "content"],
            ),
        )

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        """Upload a file to the Daytona sandbox."""
        file_path = args.get("file_path", "")
        content = args.get("content", "")

        logger.debug(f"Uploading file to: {file_path} (size: {len(content)} bytes)")

        try:
            sandbox = await self._get_sandbox()
            path = await self._resolve_path(sandbox, file_path)
            await sandbox.fs.write_bytes(path, content.encode("utf-8"))
            logger.debug(f"File uploaded successfully: {path}")
            return {"success": True, "path": path}
        except Exception as e:
            logger.error(f"File upload failed for {file_path}: {e}")
            return {"error": str(e), "success": False}


class ReadFileTool(_SandboxTool):
    """Tool for reading files from the Daytona sandbox."""

    def __init__(self, sandbox: SandboxSource):
        super().__init__(
            name="read_file_from_daytona",
            description="Read a file from the Daytona sandbox. Provide the file path.",
        )
        self.sandbox = sandbox

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "file_path": types.Schema(
                        type=types.Type.STRING,
                        description=(
                            "The path of the file to read. Relative paths resolve against "
                            "the sandbox user's home directory."
                        ),
                    ),
                },
                required=["file_path"],
            ),
        )

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        """Read a file from the Daytona sandbox."""
        file_path = args.get("file_path", "")

        logger.debug(f"Reading file: {file_path}")

        try:
            sandbox = await self._get_sandbox()
            path = await self._resolve_path(sandbox, file_path)
            content = (await sandbox.fs.read_bytes(path)).decode("utf-8")
            logger.debug(f"File read successfully: {path} (size: {len(content)} bytes)")
            return {"content": content, "path": path}
        except Exception as e:
            logger.error(f"File read failed for {file_path}: {e}")
            return {"error": str(e), "content": None}


class StartLongRunningCommandTool(_SandboxTool):
    """Tool for starting long-running commands (e.g., dev servers)."""

    def __init__(self, sandbox: SandboxSource):
        super().__init__(
            name="start_long_running_command_daytona",
            description=(
                "Start a long-running command in the Daytona sandbox in the background "
                "(e.g., npm run dev, python server.py). Returns immediately with the "
                "process ID, its state, its PID (stop it with `kill <pid>`), and any output "
                "it has written so far."
            ),
            is_long_running=True,
        )
        self.sandbox = sandbox

    def _get_declaration(self) -> types.FunctionDeclaration:
        return types.FunctionDeclaration(
            name=self.name,
            description=self.description,
            parameters=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "command": types.Schema(
                        type=types.Type.STRING,
                        description="The long-running command to start.",
                    ),
                    "timeout": types.Schema(
                        type=types.Type.INTEGER,
                        description=(
                            "Optional maximum run time in seconds; the process is killed "
                            "when it expires. Omit to run it until the sandbox is deleted."
                        ),
                    ),
                },
                required=["command"],
            ),
        )

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        """Start a long-running command."""
        command = args.get("command", "")
        timeout = args.get("timeout")

        logger.debug(f"Starting long-running command: {command[:100]}{'...' if len(command) > 100 else ''}")

        try:
            sandbox = await self._get_sandbox()
            handle = await sandbox.process.start(command, execution_timeout=timeout)
        except Exception as e:
            logger.error(f"Failed to start long-running command: {e}")
            return {"error": str(e), "exit_code": -1}

        logger.debug(f"Long-running command started with process_id: {handle.id}")
        try:
            info = await handle.get()
            output = await _read_logs(handle)
        except Exception as e:
            # The process is running: report its ID even if its status can't be read.
            logger.warning(f"Started process {handle.id}, but could not read its status: {e}")
            return {
                "process_id": handle.id,
                "pid": None,
                "state": "unknown",
                "output": "",
                "exit_code": None,
            }
        return {
            "process_id": handle.id,
            "pid": info.pid,
            "state": info.state,
            "output": output,
            "exit_code": info.exit_code,
        }
