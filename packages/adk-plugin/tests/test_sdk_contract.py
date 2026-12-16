"""Contract checks against the installed Daytona SDK: every v2 call this package makes exists."""

import inspect
import typing

import daytona
from daytona.v2 import (
    DISABLED,
    FileSystemService,
    InterpreterResult,
    LifecyclePolicyOptions,
    ProcessHandle,
    ProcessResult,
    ProcessService,
    Sandbox,
)


def _params(func: typing.Any) -> typing.Set[str]:
    return set(inspect.signature(func).parameters)


def test_root_client_exposes_the_v2_client() -> None:
    v2_client = typing.get_type_hints(daytona.Daytona.v2.fget)["return"]

    assert {"name", "env", "labels", "lifecycle_policy"} <= _params(v2_client.create)
    assert callable(v2_client.delete)
    assert callable(daytona.Daytona.close)


def test_lifecycle_policy_fields() -> None:
    assert {"timeout_seconds", "on_timeout", "idle_expiry_seconds", "on_idle_timeout"} <= set(
        LifecyclePolicyOptions.__annotations__
    )
    assert DISABLED == -1


def test_sandbox_calls() -> None:
    assert {"language", "isolated", "env", "timeout"} <= _params(Sandbox.run_code)
    assert {"cwd", "env", "execution_timeout"} <= _params(Sandbox.exec)
    assert {"execution_timeout"} <= _params(ProcessService.start)
    assert callable(ProcessHandle.get)
    assert callable(ProcessHandle.logs)
    assert callable(FileSystemService.write_bytes)
    assert callable(FileSystemService.read_bytes)


def test_result_fields() -> None:
    assert {"reason", "exit_code", "output"} <= set(ProcessResult.__dataclass_fields__)
    assert {"process", "results", "logs", "error"} <= set(InterpreterResult.__dataclass_fields__)
