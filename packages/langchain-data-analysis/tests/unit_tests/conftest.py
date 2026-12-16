from typing import Iterator
from unittest.mock import MagicMock, create_autospec, patch

import pytest  # type: ignore
from daytona.v2 import FileSystemService, ProcessResult, Sandbox  # type: ignore

# The class `Daytona().v2` returns; the package root only exports an annotation-only alias.
from daytona.v2._sync import Daytona as DaytonaV2Client  # type: ignore

HOME = "/root"


def process_result(exit_code: int = 0, stdout: str = "", stderr: str = "") -> ProcessResult:
    return ProcessResult(
        reason="exited", exit_code=exit_code, process_id="proc_unit", stdout=stdout, stderr=stderr
    )


def fake_sandbox() -> MagicMock:
    """A v2 Sandbox fake whose methods keep the real SDK signatures."""
    sandbox = create_autospec(Sandbox, instance=True)
    sandbox.id = "sbx_unit"
    sandbox.fs = create_autospec(FileSystemService, instance=True)
    sandbox.exec.return_value = process_result(stdout=HOME)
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
