"""Offline tests for the Daytona ADK tools against fakes built on the real v2 SDK classes."""

import asyncio
import datetime
import sys
from typing import Any, Dict, Tuple
from unittest.mock import MagicMock, create_autospec

import pytest
from daytona.v2 import (
    AsyncFileSystemService,
    AsyncProcessHandle,
    AsyncProcessService,
    AsyncSandbox,
    InterpreterError,
    InterpreterLogs,
    InterpreterOutput,
    InterpreterProcess,
    InterpreterResult,
    LogFrame,
    LogPage,
    ProcessInfo,
    ProcessResult,
)

from daytona_adk.tools import (
    ExecuteCodeTool,
    ExecuteCommandTool,
    ReadFileTool,
    StartLongRunningCommandTool,
    UploadFileTool,
)


@pytest.fixture
def sandbox() -> MagicMock:
    # Autospec'd on the real async classes, so calls must match the SDK's
    # signatures and coroutine methods must be awaited.
    sb = create_autospec(AsyncSandbox, instance=True)
    sb.id = "sbx_test"
    sb.fs = create_autospec(AsyncFileSystemService, instance=True)
    sb.process = create_autospec(AsyncProcessService, instance=True)
    sb.exec.return_value = ProcessResult(
        reason="exited", exit_code=0, process_id="p_home", stdout="/root", output="/root"
    )
    return sb


def _run(tool: Any, args: Dict[str, Any]) -> Dict[str, Any]:
    return asyncio.run(tool.run_async(args=args, tool_context=MagicMock()))


def _interpreter_result(
    stdout: str = "",
    stderr: str = "",
    exit_code: Any = 0,
    reason: str = "exited",
    results: Any = (),
    error: Any = None,
) -> InterpreterResult:
    return InterpreterResult(
        process=InterpreterProcess(reason=reason, exit_code=exit_code),
        results=results,
        logs=InterpreterLogs(stdout=stdout, stderr=stderr),
        error=error,
    )


def _log_page(*frames: Tuple[str, str], next_cursor: str, eof: bool = False) -> LogPage:
    return LogPage(
        items=tuple(
            LogFrame(cursor=cursor, channel="stdout", data=data, timestamp_ms=0)
            for cursor, data in frames
        ),
        next_cursor=next_cursor,
        truncated_head=False,
        eof=eof,
    )


class TestExecuteCodeTool:
    def test_python_runs_isolated_with_env_and_timeout(self, sandbox: MagicMock) -> None:
        sandbox.run_code.return_value = _interpreter_result(stdout="hello\n")

        result = _run(
            ExecuteCodeTool(sandbox),
            {"code": "print('hello')", "env": {"A": "1"}, "timeout": 5},
        )

        assert result == {"result": "hello\n", "exit_code": 0}
        sandbox.run_code.assert_awaited_once_with(
            "print('hello')", language="python", isolated=True, env={"A": "1"}, timeout=5
        )

    @pytest.mark.parametrize("language", ["javascript", "typescript"])
    def test_javascript_and_typescript_use_the_interpreter(
        self, sandbox: MagicMock, language: str
    ) -> None:
        sandbox.run_code.return_value = _interpreter_result(stdout="hi\n")

        result = _run(ExecuteCodeTool(sandbox), {"code": "console.log('hi')", "language": language})

        assert result == {"result": "hi\n", "exit_code": 0}
        assert sandbox.run_code.call_args.kwargs["language"] == language
        sandbox.exec.assert_not_called()

    def test_python_argv_is_set_through_a_preamble(self, sandbox: MagicMock) -> None:
        sandbox.run_code.return_value = _interpreter_result()

        _run(
            ExecuteCodeTool(sandbox),
            {"code": "import sys\nARGS = sys.argv", "argv": ["a b", "it's", 3]},
        )

        code = sandbox.run_code.call_args.args[0]
        namespace: Dict[str, Any] = {}
        saved = sys.argv
        try:
            exec(code, namespace)
        finally:
            sys.argv = saved
        assert namespace["ARGS"] == ["-c", "a b", "it's", "3"]

    def test_javascript_argv_is_set_through_a_preamble(self, sandbox: MagicMock) -> None:
        sandbox.run_code.return_value = _interpreter_result()

        _run(
            ExecuteCodeTool(sandbox),
            {"code": "console.log(process.argv)", "language": "javascript", "argv": ['x"y']},
        )

        code = sandbox.run_code.call_args.args[0]
        assert code.startswith('process.argv = [process.argv[0], "script.js", ...["x\\"y"]];\n')
        assert code.endswith("console.log(process.argv)")

    def test_output_combines_logs_main_result_and_traceback(self, sandbox: MagicMock) -> None:
        sandbox.run_code.return_value = _interpreter_result(
            stdout="before\n",
            stderr="warn\n",
            exit_code=1,
            results=(
                InterpreterOutput(data={"text/plain": "2"}, is_main_result=True, text="2"),
                InterpreterOutput(data={"image/png": "..."}, is_main_result=False, text="<Fig>"),
            ),
            error=InterpreterError(
                name="ZeroDivisionError",
                value="division by zero",
                traceback=("\x1b[31mZeroDivisionError\x1b[39m: division by zero",),
            ),
        )

        result = _run(ExecuteCodeTool(sandbox), {"code": "1/0"})

        assert result == {
            "result": "before\nwarn\n2\nZeroDivisionError: division by zero\n",
            "exit_code": 1,
        }

    @pytest.mark.parametrize(
        ("value", "output", "code"),
        [("3", "", 3), ("", "", 0), ("None", "", 0), ("bad input", "bad input\n", 1)],
    )
    def test_sys_exit_reports_its_status(
        self, sandbox: MagicMock, value: str, output: str, code: int
    ) -> None:
        sandbox.run_code.return_value = _interpreter_result(
            exit_code=1, error=InterpreterError(name="SystemExit", value=value)
        )

        result = _run(ExecuteCodeTool(sandbox), {"code": "import sys; sys.exit()"})

        assert result == {"result": output, "exit_code": code}

    # Timed-out runs as the SDK has returned them (`timeout=2`, isolated context;
    # evidence in the PR): the shape depends on the SDK version, sandbox and language.
    @pytest.mark.parametrize(
        ("result", "exit_code", "output"),
        [
            pytest.param(
                # daytona 2.15-2.18, Python: KeyboardInterrupt error, exit 1.
                _interpreter_result(
                    stdout="before\n",
                    exit_code=1,
                    error=InterpreterError(
                        name="KeyboardInterrupt",
                        value="",
                        traceback=(
                            "\x1b[31mKeyboardInterrupt\x1b[39m  Traceback (most recent call last)",
                            "\x1b[31mKeyboardInterrupt\x1b[39m: ",
                        ),
                    ),
                ),
                1,
                "before\nKeyboardInterrupt  Traceback (most recent call last)\nKeyboardInterrupt: \n",
                id="python-keyboardinterrupt-error",
            ),
            pytest.param(
                # daytona 2.13, Python: no error, only the interrupt on stderr.
                _interpreter_result(stderr="\nKeyboardInterrupt\n\n", exit_code=1),
                1,
                "\nKeyboardInterrupt\n\n",
                id="python-keyboardinterrupt-stderr-only",
            ),
            pytest.param(
                # The interrupt traceback in stdout (rich output frames), colored.
                _interpreter_result(
                    stdout="\x1b[31mKeyboardInterrupt\x1b[39m: \n", exit_code=1
                ),
                1,
                "\x1b[31mKeyboardInterrupt\x1b[39m: \n",
                id="python-keyboardinterrupt-stdout-only",
            ),
            pytest.param(
                # daytona 2.15-2.18, JavaScript/TypeScript: the kernel got SIGINT.
                InterpreterResult(
                    process=InterpreterProcess(
                        reason="signaled", exit_code=None, signal="INT", raw_reason="signaled"
                    ),
                ),
                -1,
                "",
                id="javascript-signaled-int",
            ),
            pytest.param(
                # daytona 2.13, JavaScript: reason timed_out.
                _interpreter_result(exit_code=None, reason="timed_out"),
                -1,
                "",
                id="javascript-timed-out",
            ),
            pytest.param(
                # Budget spent while queued: never submitted.
                InterpreterResult(process=InterpreterProcess(reason="timed_out", process_id=None)),
                -1,
                "",
                id="queued-never-submitted",
            ),
        ],
    )
    def test_timed_out_runs_report_a_timeout(
        self, sandbox: MagicMock, result: InterpreterResult, exit_code: int, output: str
    ) -> None:
        sandbox.run_code.return_value = result

        out = _run(ExecuteCodeTool(sandbox), {"code": "import time; time.sleep(10)", "timeout": 2})

        assert out == {
            "error": "Code execution timed out after 2 seconds",
            "result": output,
            "exit_code": exit_code,
        }

    @pytest.mark.parametrize(
        "result",
        [
            pytest.param(
                _interpreter_result(
                    exit_code=1,
                    error=InterpreterError(name="ZeroDivisionError", value="division by zero"),
                ),
                id="other-error",
            ),
            pytest.param(_interpreter_result(stdout="done\n"), id="success"),
            pytest.param(
                _interpreter_result(stderr="boom\n", exit_code=1), id="nonzero-exit-no-interrupt"
            ),
            pytest.param(
                # The code killed its own kernel: not the SDK's interrupt.
                InterpreterResult(
                    process=InterpreterProcess(reason="signaled", exit_code=None, signal="KILL")
                ),
                id="signaled-by-the-code",
            ),
        ],
    )
    def test_other_runs_with_a_timeout_are_not_timeouts(
        self, sandbox: MagicMock, result: InterpreterResult
    ) -> None:
        sandbox.run_code.return_value = result

        out = _run(ExecuteCodeTool(sandbox), {"code": "...", "timeout": 2})

        assert "error" not in out

    def test_keyboardinterrupt_without_a_timeout_is_an_ordinary_error(
        self, sandbox: MagicMock
    ) -> None:
        sandbox.run_code.return_value = _interpreter_result(
            exit_code=1, error=InterpreterError(name="KeyboardInterrupt", value="")
        )

        out = _run(ExecuteCodeTool(sandbox), {"code": "raise KeyboardInterrupt"})

        assert out == {"result": "KeyboardInterrupt: \n", "exit_code": 1}

    def test_unsupported_language(self, sandbox: MagicMock) -> None:
        result = _run(ExecuteCodeTool(sandbox), {"code": "puts 1", "language": "ruby"})

        assert result == {"error": "Unsupported language: ruby", "exit_code": -1}
        sandbox.run_code.assert_not_called()

    def test_sdk_error_is_returned(self, sandbox: MagicMock) -> None:
        sandbox.run_code.side_effect = RuntimeError("kernel unavailable")

        result = _run(ExecuteCodeTool(sandbox), {"code": "print(1)"})

        assert result == {"error": "kernel unavailable", "exit_code": -1}


class TestExecuteCommandTool:
    def test_maps_arguments_and_output(self, sandbox: MagicMock) -> None:
        sandbox.exec.return_value = ProcessResult(
            reason="exited", exit_code=3, process_id="p", stdout="out\n", stderr="err\n",
            output="out\nerr\n",
        )

        result = _run(
            ExecuteCommandTool(sandbox),
            {"command": "make", "cwd": "/tmp", "env": {"A": "1"}, "timeout": 9},
        )

        assert result == {"result": "out\nerr\n", "exit_code": 3}
        sandbox.exec.assert_awaited_once_with("make", cwd="/tmp", env={"A": "1"}, execution_timeout=9)

    def test_relative_cwd_resolves_against_home(self, sandbox: MagicMock) -> None:
        _run(ExecuteCommandTool(sandbox), {"command": "ls", "cwd": "project"})

        assert sandbox.exec.call_args.kwargs["cwd"] == "/root/project"

    def test_timeout_is_reported_as_an_error(self, sandbox: MagicMock) -> None:
        sandbox.exec.return_value = ProcessResult(
            reason="timed_out", exit_code=None, signal="KILL", process_id="p"
        )

        result = _run(ExecuteCommandTool(sandbox), {"command": "sleep 10", "timeout": 2})

        assert result == {
            "error": "Command timed out after 2 seconds",
            "result": "",
            "exit_code": -1,
        }


class TestFileTools:
    def test_upload_writes_bytes(self, sandbox: MagicMock) -> None:
        result = _run(UploadFileTool(sandbox), {"file_path": "/tmp/a.txt", "content": "hé"})

        assert result == {"success": True, "path": "/tmp/a.txt"}
        sandbox.fs.write_bytes.assert_awaited_once_with("/tmp/a.txt", "hé".encode("utf-8"))
        sandbox.exec.assert_not_called()

    def test_relative_paths_resolve_against_home_once(self, sandbox: MagicMock) -> None:
        tool = UploadFileTool(sandbox)

        first = _run(tool, {"file_path": "data/a.txt", "content": "x"})
        second = _run(tool, {"file_path": "~/b.txt", "content": "y"})

        assert first["path"] == "/root/data/a.txt"
        assert second["path"] == "/root/b.txt"
        sandbox.exec.assert_awaited_once_with('printf %s "$HOME"')

    def test_read_returns_text(self, sandbox: MagicMock) -> None:
        sandbox.fs.read_bytes.return_value = b"content"

        result = _run(ReadFileTool(sandbox), {"file_path": "notes.txt"})

        assert result == {"content": "content", "path": "/root/notes.txt"}
        sandbox.fs.read_bytes.assert_awaited_once_with("/root/notes.txt")

    def test_read_error_is_returned(self, sandbox: MagicMock) -> None:
        sandbox.fs.read_bytes.side_effect = FileNotFoundError("no such file")

        result = _run(ReadFileTool(sandbox), {"file_path": "/tmp/missing"})

        assert result == {"error": "no such file", "content": None}


class TestStartLongRunningCommandTool:
    def test_starts_a_background_process(self, sandbox: MagicMock) -> None:
        handle = create_autospec(AsyncProcessHandle, instance=True)
        handle.id = "p_server"
        handle.get.return_value = ProcessInfo(
            id="p_server",
            kind="exec",
            raw_kind="exec",
            state="running",
            raw_state="running",
            cwd="/root",
            stdin="closed",
            raw_stdin="closed",
            keep_logs="on_exit_ttl",
            raw_keep_logs="on_exit_ttl",
            created_at=datetime.datetime.now(datetime.timezone.utc),
            pid=42,
        )
        handle.logs.side_effect = [
            _log_page(("c1", "serving\n"), next_cursor="c1"),
            _log_page(next_cursor="c1"),
        ]
        sandbox.process.start.return_value = handle

        result = _run(
            StartLongRunningCommandTool(sandbox),
            {"command": "python -m http.server", "timeout": 600},
        )

        assert result == {
            "process_id": "p_server",
            "pid": 42,
            "state": "running",
            "output": "serving\n",
            "exit_code": None,
        }
        sandbox.process.start.assert_awaited_once_with(
            "python -m http.server", execution_timeout=600
        )

    def test_output_follows_the_log_pages_to_the_tail(self, sandbox: MagicMock) -> None:
        handle = create_autospec(AsyncProcessHandle, instance=True)
        handle.id = "p_server"
        handle.get.return_value = ProcessInfo(
            id="p_server",
            kind="exec",
            raw_kind="exec",
            state="exited",
            raw_state="exited",
            cwd="/root",
            stdin="closed",
            raw_stdin="closed",
            keep_logs="on_exit_ttl",
            raw_keep_logs="on_exit_ttl",
            created_at=datetime.datetime.now(datetime.timezone.utc),
            pid=42,
            exit_code=0,
        )
        handle.logs.side_effect = [
            _log_page(("c1", "a\n"), ("c2", "b\n"), next_cursor="c2"),
            _log_page(("c3", "c\n"), next_cursor="c3", eof=True),
        ]
        sandbox.process.start.return_value = handle

        result = _run(StartLongRunningCommandTool(sandbox), {"command": "printf 'a\\nb\\nc\\n'"})

        assert result["output"] == "a\nb\nc\n"
        assert [call.kwargs for call in handle.logs.await_args_list] == [
            {"cursor": None},
            {"cursor": "c2"},
        ]

    def test_reports_the_process_id_when_its_status_cannot_be_read(
        self, sandbox: MagicMock
    ) -> None:
        handle = create_autospec(AsyncProcessHandle, instance=True)
        handle.id = "p_server"
        handle.get.side_effect = RuntimeError("toolbox unavailable")
        sandbox.process.start.return_value = handle

        result = _run(StartLongRunningCommandTool(sandbox), {"command": "python -m http.server"})

        assert result == {
            "process_id": "p_server",
            "pid": None,
            "state": "unknown",
            "output": "",
            "exit_code": None,
        }
