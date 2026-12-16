"""Checks against the installed Daytona SDK (no network): the v2 API the tool relies on."""

import dataclasses
import inspect
from importlib import metadata
from typing import Callable

import daytona  # type: ignore
from daytona.v2 import (  # type: ignore
    FileSystemService,
    InterpreterOutput,
    InterpreterResult,
    LifecyclePolicyOptions,
    ProcessResult,
    Sandbox,
    errors,  # type: ignore
)
from daytona.v2._sync import Daytona as DaytonaV2Client  # type: ignore
from daytona.v2.errors import NotFoundError, create_error  # type: ignore

from langchain_daytona_data_analysis.tools import DEFAULT_PYTHON_PACKAGES, default_image


def _params(method: Callable) -> set:
    return set(inspect.signature(method).parameters)


def test_sdk_is_at_least_2_16_for_untruncated_rich_outputs() -> None:
    # SDK 2.16.0 (daytona/clients#986) stopped dropping charts larger than 64 KiB.
    major, minor = (int(part) for part in metadata.version("daytona").split(".")[:2])
    assert (major, minor) >= (2, 16)


def test_root_client_exposes_v2_and_close() -> None:
    assert isinstance(inspect.getattr_static(daytona.Daytona, "v2"), property)
    assert callable(daytona.Daytona.close)
    assert "api_key" in {f.name for f in dataclasses.fields(daytona.DaytonaConfig)}


def test_sandbox_creation_accepts_labels_and_lifecycle_policy() -> None:
    for create in (DaytonaV2Client.create, DaytonaV2Client.create_from_build):
        assert {"labels", "lifecycle_policy", "idempotency_key"} <= _params(create)
    assert {"timeout_seconds", "on_timeout"} <= set(LifecyclePolicyOptions.__annotations__)
    assert {"get", "delete"} <= set(dir(DaytonaV2Client))


def test_isolated_run_code_and_its_result() -> None:
    assert {"language", "isolated", "cwd", "timeout"} <= _params(Sandbox.run_code)
    assert {"process", "results", "logs", "error"} <= {
        f.name for f in dataclasses.fields(InterpreterResult)
    }
    assert {"data", "text", "png"} <= {f.name for f in dataclasses.fields(InterpreterOutput)}


def test_exec_and_file_system() -> None:
    assert "command" in _params(Sandbox.exec)
    assert {"exit_code", "stdout", "stderr"} <= {f.name for f in dataclasses.fields(ProcessResult)}
    for name in ("write_bytes", "read_bytes", "remove"):
        assert callable(getattr(FileSystemService, name))


def test_v2_not_found_is_caught_by_the_root_error() -> None:
    assert issubclass(NotFoundError, daytona.DaytonaNotFoundError)


def test_transient_create_errors_map_to_the_classes_the_tool_retries() -> None:
    router_502 = create_error("the request could not be delivered", 502, "BAD_GATEWAY", "API")
    assert isinstance(router_502, daytona.DaytonaInternalServerError)
    assert router_502.status_code == 502
    assert isinstance(create_error("x", 503), daytona.DaytonaServiceUnavailableError)
    assert issubclass(errors.ConnectionError, daytona.DaytonaConnectionError)
    assert issubclass(errors.SandboxCreateConnectionError, daytona.DaytonaConnectionError)
    assert create_error("x", 501).status_code == 501
    assert errors.SandboxCreateRequestTimeoutError("key").idempotency_key == "key"
    failed = errors.SandboxTerminalStateError("sbx_1", "error", operation="create")
    assert failed.sandbox_id == "sbx_1"
    assert "sandbox" in _params(DaytonaV2Client.delete)


def test_default_image_is_a_valid_declaration() -> None:
    dockerfile = default_image().to_dockerfile()

    assert dockerfile.startswith("FROM python:3.12-")
    install = dockerfile.splitlines()[-1]
    assert install.startswith("RUN python -m pip install ")
    assert set(DEFAULT_PYTHON_PACKAGES) <= set(install.split())
