"""Daytona tools for ADK agents.

Provides ADK tool implementations for code execution in Daytona sandbox.
"""

import asyncio
import json
import logging
import posixpath
import re
import time
from typing import Any, Dict, List, Optional

from daytona.v2 import InterpreterResult, ProcessResult, Sandbox
from google.adk.tools import BaseTool, ToolContext
from google.genai import types

logger = logging.getLogger(__name__)

_ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class _SandboxTool(BaseTool):
    """Base for tools that run Daytona calls for an ADK agent."""

    sandbox: Sandbox
    _home: Optional[str] = None

    async def run_async(
        self,
        *,
        args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Dict[str, Any]:
        # The synchronous v2 client refuses calls from a thread that runs an event
        # loop, so the Daytona calls run in a worker thread.
        return await asyncio.to_thread(self._run, args)

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        raise NotImplementedError

    def _resolve_path(self, path: str) -> str:
        """Return ``path`` as an absolute sandbox path (the v2 API refuses relative ones)."""
        if path.startswith("/"):
            return path
        if self._home is None:
            self._home = self.sandbox.exec('printf %s "$HOME"').stdout.strip() or "/"
        if path == "~" or path.startswith("~/"):
            path = path[2:]
        return posixpath.normpath(posixpath.join(self._home, path))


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
    if result.error is not None and result.error.name != "SystemExit":
        traceback = "\n".join(result.error.traceback) or f"{result.error.name}: {result.error.value}"
        parts.append(_ANSI_ESCAPE.sub("", traceback).rstrip("\n") + "\n")
    return "".join(parts)


def _code_exit_code(result: InterpreterResult) -> int:
    """Exit code of a code run; ``sys.exit(n)`` reports ``n`` as a script would."""
    error = result.error
    if error is not None and error.name == "SystemExit":
        value = error.value.strip()
        if value in ("", "None"):
            return 0
        try:
            return int(value)
        except ValueError:
            return 1
    if result.process.exit_code is None:
        return -1
    return result.process.exit_code


def _process_exit_code(result: ProcessResult) -> int:
    return -1 if result.exit_code is None else result.exit_code


class ExecuteCodeTool(_SandboxTool):
    """Tool for executing code snippets inside the Daytona sandbox."""

    def __init__(self, sandbox: Sandbox):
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

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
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
            started = time.monotonic()
            # isolated=True: each call runs in a fresh kernel, like a separate script.
            response = self.sandbox.run_code(
                code,
                language=language,
                isolated=True,
                env=env,
                timeout=timeout,
            )
            elapsed = time.monotonic() - started
            output = _code_output(response)
            exit_code = _code_exit_code(response)
            logger.debug(f"Code execution completed with exit_code: {exit_code}")
            # A timed-out Python run is interrupted and ends as a plain non-zero exit.
            interrupted = (
                timeout is not None
                and 0 < timeout <= elapsed
                and exit_code != 0
                and response.error is None
            )
            if response.process.reason == "timed_out" or interrupted:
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

    def __init__(self, sandbox: Sandbox):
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

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Execute a command inside the Daytona sandbox."""
        command = args.get("command", "")
        cwd = args.get("cwd")
        env = args.get("env")
        timeout = args.get("timeout")

        logger.debug(f"Executing command: {command[:100]}{'...' if len(command) > 100 else ''}")

        try:
            response = self.sandbox.exec(
                command,
                cwd=self._resolve_path(cwd) if cwd else None,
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

    def __init__(self, sandbox: Sandbox):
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

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Upload a file to the Daytona sandbox."""
        file_path = args.get("file_path", "")
        content = args.get("content", "")

        logger.debug(f"Uploading file to: {file_path} (size: {len(content)} bytes)")

        try:
            path = self._resolve_path(file_path)
            self.sandbox.fs.write_bytes(path, content.encode("utf-8"))
            logger.debug(f"File uploaded successfully: {path}")
            return {"success": True, "path": path}
        except Exception as e:
            logger.error(f"File upload failed for {file_path}: {e}")
            return {"error": str(e), "success": False}


class ReadFileTool(_SandboxTool):
    """Tool for reading files from the Daytona sandbox."""

    def __init__(self, sandbox: Sandbox):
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

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Read a file from the Daytona sandbox."""
        file_path = args.get("file_path", "")

        logger.debug(f"Reading file: {file_path}")

        try:
            path = self._resolve_path(file_path)
            content = self.sandbox.fs.read_bytes(path).decode("utf-8")
            logger.debug(f"File read successfully: {path} (size: {len(content)} bytes)")
            return {"content": content, "path": path}
        except Exception as e:
            logger.error(f"File read failed for {file_path}: {e}")
            return {"error": str(e), "content": None}


class StartLongRunningCommandTool(_SandboxTool):
    """Tool for starting long-running commands (e.g., dev servers)."""

    def __init__(self, sandbox: Sandbox):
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
                            "when it expires. Omit to keep it running."
                        ),
                    ),
                },
                required=["command"],
            ),
        )

    def _run(self, args: Dict[str, Any]) -> Dict[str, Any]:
        """Start a long-running command."""
        command = args.get("command", "")
        timeout = args.get("timeout")

        logger.debug(f"Starting long-running command: {command[:100]}{'...' if len(command) > 100 else ''}")

        try:
            handle = self.sandbox.process.start(command, execution_timeout=timeout)
            info = handle.get()
            output = "".join(frame.data for frame in handle.logs().items)
            logger.debug(f"Long-running command started with process_id: {handle.id}")
            return {
                "process_id": handle.id,
                "pid": info.pid,
                "state": info.state,
                "output": output,
                "exit_code": info.exit_code,
            }
        except Exception as e:
            logger.error(f"Failed to start long-running command: {e}")
            return {"error": str(e), "exit_code": -1}
