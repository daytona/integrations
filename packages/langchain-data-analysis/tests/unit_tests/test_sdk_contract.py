"""Checks against the installed Daytona SDK (no network): the v2 API the tool relies on."""

import dataclasses
import inspect
from typing import Callable

import daytona  # type: ignore
from daytona.v2 import (  # type: ignore
    FileSystemService,
    InterpreterOutput,
    InterpreterResult,
    InterpreterService,
    LifecyclePolicyOptions,
    LogFrame,
    LogPage,
    ProcessHandle,
    ProcessResult,
    ProcessService,
    Sandbox,
)
from daytona.v2._sync import Daytona as DaytonaV2Client  # type: ignore
from daytona.v2.errors import NotFoundError  # type: ignore

from langchain_daytona_data_analysis.tools import default_image


def _params(method: Callable) -> set:
    return set(inspect.signature(method).parameters)


def test_root_client_exposes_v2_and_close() -> None:
    assert isinstance(inspect.getattr_static(daytona.Daytona, "v2"), property)
    assert callable(daytona.Daytona.close)
    assert "api_key" in {f.name for f in dataclasses.fields(daytona.DaytonaConfig)}


def test_sandbox_creation_accepts_labels_and_lifecycle_policy() -> None:
    for create in (DaytonaV2Client.create, DaytonaV2Client.create_from_build):
        assert {"labels", "lifecycle_policy"} <= _params(create)
    assert {"timeout_seconds", "on_timeout"} <= set(LifecyclePolicyOptions.__annotations__)
    assert {"get", "delete"} <= set(dir(DaytonaV2Client))


def test_run_code_in_a_context_and_its_result() -> None:
    assert {"context", "timeout"} <= _params(Sandbox.run_code)
    assert {"language", "cwd"} <= _params(InterpreterService.create_context)
    assert callable(InterpreterService.delete_context)
    assert {"process", "results", "logs", "error"} <= {
        f.name for f in dataclasses.fields(InterpreterResult)
    }
    assert {"data", "text", "png"} <= {f.name for f in dataclasses.fields(InterpreterOutput)}


def test_process_log_reread() -> None:
    assert callable(ProcessService.connect)
    assert "cursor" in _params(ProcessHandle.logs)
    assert {"items", "next_cursor", "eof"} <= {f.name for f in dataclasses.fields(LogPage)}
    assert {"channel", "data"} <= {f.name for f in dataclasses.fields(LogFrame)}


def test_exec_and_file_system() -> None:
    assert "command" in _params(Sandbox.exec)
    assert {"exit_code", "stdout", "stderr"} <= {f.name for f in dataclasses.fields(ProcessResult)}
    for name in ("write_bytes", "read_bytes", "remove"):
        assert callable(getattr(FileSystemService, name))


def test_v2_not_found_is_caught_by_the_root_error() -> None:
    assert issubclass(NotFoundError, daytona.DaytonaNotFoundError)


def test_default_image_is_a_valid_declaration() -> None:
    dockerfile = default_image().to_dockerfile()

    assert dockerfile.startswith("FROM python:3.12-")
    assert "pip install ipykernel matplotlib numpy pandas" in dockerfile
