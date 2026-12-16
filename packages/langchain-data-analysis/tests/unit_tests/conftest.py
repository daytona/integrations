from typing import Iterator
from unittest.mock import MagicMock, create_autospec, patch

import pytest  # type: ignore
from daytona.v2 import (  # type: ignore
    FileSystemService,
    InterpreterContext,
    InterpreterService,
    LogFrame,
    LogPage,
    ProcessHandle,
    ProcessResult,
    ProcessService,
    Sandbox,
)

# The class `Daytona().v2` returns; the package root only exports an annotation-only alias.
from daytona.v2._sync import Daytona as DaytonaV2Client  # type: ignore

HOME = "/root"


def process_result(exit_code: int = 0, stdout: str = "", stderr: str = "") -> ProcessResult:
    return ProcessResult(
        reason="exited", exit_code=exit_code, process_id="proc_unit", stdout=stdout, stderr=stderr
    )


def log_page(*frames: LogFrame, next_cursor: str = "c_end", eof: bool = True) -> LogPage:
    return LogPage(items=tuple(frames), next_cursor=next_cursor, truncated_head=False, eof=eof)


def fake_sandbox() -> MagicMock:
    """A v2 Sandbox fake whose methods keep the real SDK signatures."""
    sandbox = create_autospec(Sandbox, instance=True)
    sandbox.id = "sbx_unit"
    sandbox.fs = create_autospec(FileSystemService, instance=True)
    sandbox.exec.return_value = process_result(stdout=HOME)
    sandbox.interpreter = create_autospec(InterpreterService, instance=True)
    sandbox.interpreter.create_context.return_value = create_autospec(
        InterpreterContext, instance=True
    )
    sandbox.process = create_autospec(ProcessService, instance=True)
    handle = create_autospec(ProcessHandle, instance=True)
    handle.logs.return_value = log_page()
    sandbox.process.connect.return_value = handle
    return sandbox


@pytest.fixture
def daytona() -> Iterator[MagicMock]:
    """Patch the root Daytona client; `daytona.return_value.v2` is the v2 client fake."""
    with patch("langchain_daytona_data_analysis.tools.Daytona", autospec=True) as root:
        client = create_autospec(DaytonaV2Client, instance=True)
        sandbox = fake_sandbox()
        client.create.return_value = sandbox
        client.create_from_build.return_value = sandbox
        root.return_value.v2 = client
        yield root


@pytest.fixture
def client(daytona: MagicMock) -> MagicMock:
    return daytona.return_value.v2


@pytest.fixture
def sandbox(client: MagicMock) -> MagicMock:
    return client.create_from_build.return_value
