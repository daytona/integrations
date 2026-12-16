"""Contract checks against the installed Daytona SDK: every v2 call this package makes exists."""

import inspect
import typing

import daytona
from daytona.v2 import (
    DISABLED,
    AsyncFileSystemService,
    InterpreterError,
    InterpreterLogs,
    InterpreterOutput,
    InterpreterProcess,
    LogFrame,
    LogPage,
    ProcessInfo,
    AsyncProcessHandle,
    AsyncProcessService,
    AsyncSandbox,
    InterpreterResult,
    LifecyclePolicyOptions,
    NotFoundError,
    ProcessResult,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)


def _params(func: typing.Any) -> typing.Set[str]:
    return set(inspect.signature(func).parameters)


def _is_async(*funcs: typing.Any) -> bool:
    return all(inspect.iscoroutinefunction(func) for func in funcs)


def test_root_client_exposes_the_async_v2_client() -> None:
    v2_client = typing.get_type_hints(daytona.AsyncDaytona.v2.fget)["return"]

    assert {"name", "env", "labels", "lifecycle_policy", "idempotency_key", "wait_seconds"} <= (
        _params(v2_client.create)
    )
    assert _is_async(v2_client.create, v2_client.get, v2_client.delete, daytona.AsyncDaytona.close)


def test_lifecycle_policy_fields() -> None:
    assert {"timeout_seconds", "on_timeout", "idle_expiry_seconds", "on_idle_timeout"} <= set(
        LifecyclePolicyOptions.__annotations__
    )
    assert DISABLED == -1


def test_create_errors() -> None:
    # Root error classes catch the v2 ones; a failed start reports its sandbox id.
    assert issubclass(NotFoundError, daytona.DaytonaNotFoundError)
    # sandbox_id is an attribute from daytona 2.15; earlier releases only put it
    # in the message, which the plugin reads as a fallback.
    error = SandboxTerminalStateError("sbx_1-us-east-ash-1", "error", operation="create")
    assert getattr(error, "sandbox_id", "sbx_1-us-east-ash-1") == "sbx_1-us-east-ash-1"
    assert "sandbox sbx_1-us-east-ash-1 is error" in str(error)
    assert issubclass(SandboxCreateRequestTimeoutError, daytona.DaytonaError)
    assert issubclass(SandboxCreateConnectionError, daytona.DaytonaError)


def test_sandbox_calls() -> None:
    assert {"language", "isolated", "env", "timeout"} <= _params(AsyncSandbox.run_code)
    assert {"cwd", "env", "execution_timeout"} <= _params(AsyncSandbox.exec)
    assert {"execution_timeout"} <= _params(AsyncProcessService.start)
    assert {"cursor"} <= _params(AsyncProcessHandle.logs)
    assert _is_async(
        AsyncSandbox.run_code,
        AsyncSandbox.exec,
        AsyncProcessService.start,
        AsyncProcessHandle.get,
        AsyncProcessHandle.logs,
        AsyncFileSystemService.write_bytes,
        AsyncFileSystemService.read_bytes,
    )


def test_result_fields() -> None:
    def fields(cls: typing.Any) -> typing.Set[str]:
        return set(cls.__dataclass_fields__)

    assert {"reason", "exit_code", "stdout", "output"} <= fields(ProcessResult)
    assert {"process", "results", "logs", "error"} <= fields(InterpreterResult)
    assert {"reason", "exit_code"} <= fields(InterpreterProcess)
    assert {"stdout", "stderr"} <= fields(InterpreterLogs)
    assert {"is_main_result", "text"} <= fields(InterpreterOutput)
    assert {"name", "value", "traceback"} <= fields(InterpreterError)
    assert {"items", "next_cursor", "eof"} <= fields(LogPage)
    assert {"data"} <= fields(LogFrame)
    assert {"pid", "state", "exit_code"} <= fields(ProcessInfo)
