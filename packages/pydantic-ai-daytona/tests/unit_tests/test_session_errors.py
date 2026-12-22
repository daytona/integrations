from __future__ import annotations

from typing import TYPE_CHECKING, Literal

import pytest
from daytona import DaytonaError
from daytona.v2 import (
    AuthenticationError,
    ClientTimeoutError,
    FileAccessDeniedError,
    FileInfo,
    ForbiddenError,
    GoneError,
    ImageNotFoundError,
    ListResult,
    NotFoundError,
    ProcessNotFoundError,
    SandboxNotRunningError,
    SessionEndedError,
)
from daytona.v2 import FileNotFoundError as DaytonaFileNotFoundError

from pydantic_ai_daytona import (
    DaytonaSandboxAuthError,
    DaytonaSandboxError,
    DaytonaSandboxSession,
    DaytonaSandboxTerminalError,
)
from typing_extensions import assert_never

if TYPE_CHECKING:
    from tests.unit_tests.conftest import FakeDaytona


class FailingFilesystem:
    async def stat(self, path: str) -> FileInfo:
        raise DaytonaError("toolbox unreachable")

    async def read_bytes(self, path: str) -> bytes:
        raise DaytonaError("toolbox unreachable")

    async def write_bytes(self, path: str, content: bytes) -> None:
        raise DaytonaError("toolbox unreachable")

    async def list(self, path: str) -> ListResult[FileInfo]:
        raise DaytonaError("toolbox unreachable")


@pytest.mark.parametrize("operation", ["size", "read", "write", "list"])
async def test_filesystem_errors_probe_deleted_sandbox(
    sdk: FakeDaytona,
    monkeypatch: pytest.MonkeyPatch,
    operation: Literal["size", "read", "write", "list"],
) -> None:
    monkeypatch.setattr(sdk.sandbox, "fs", FailingFilesystem())
    async with DaytonaSandboxSession() as session:
        sdk.sandbox.state = "destroyed"
        with pytest.raises(DaytonaSandboxTerminalError):
            match operation:
                case "size":
                    await session.file_size("file")
                case "read":
                    await session.read_bytes("file")
                case "write":
                    await session.write_bytes("file", b"value")
                case "list":
                    await session.list_entries(".")
                case unreachable:
                    assert_never(unreachable)


@pytest.mark.parametrize(
    "state,message",
    [
        ("destroying", "gone"),
        ("destroyed", "gone"),
        ("stopped", "stopped"),
        ("paused", "stopped"),
        ("pausing", "stopped"),
        ("error", "failed"),
    ],
)
async def test_generic_error_probes_unusable_states(
    sdk: FakeDaytona, state: str, message: str
) -> None:
    async with DaytonaSandboxSession() as session:
        sdk.sandbox.state = state
        # A stopped sandbox answers toolbox calls with SANDBOX_NOT_RUNNING (409).
        sdk.sandbox.execute_error = SandboxNotRunningError("sandbox is not running")
        with pytest.raises(DaytonaSandboxTerminalError, match=message):
            await session.exec("true", timeout=5)
    # Final states decide at once; a stopped verdict needs a second read to agree.
    assert sdk.sandbox.refreshes == (2 if message == "stopped" else 1)


@pytest.mark.parametrize("lagging", ["paused", "stopped", "pausing", "stopping"])
async def test_a_lagging_stopped_read_is_not_terminal(sdk: FakeDaytona, lagging: str) -> None:
    # The sandbox is running, but the first read after a transition still reports it stopped.
    async with DaytonaSandboxSession() as session:
        sdk.sandbox.refresh_states = [lagging, "started"]
        sdk.sandbox.execute_error = ClientTimeoutError("connection stalled")
        with pytest.raises(DaytonaSandboxError, match="connection stalled") as caught:
            await session.exec("true", timeout=5)
    assert type(caught.value) is DaytonaSandboxError
    assert sdk.sandbox.refreshes == 2


async def test_a_failed_confirming_read_keeps_the_original_error(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        sdk.sandbox.state = "stopped"
        sdk.sandbox.execute_error = ClientTimeoutError("connection stalled")
        original_refresh = sdk.sandbox.refresh_data

        async def refresh_then_fail() -> None:
            await original_refresh()
            sdk.sandbox.refresh_error = DaytonaError("probe offline")

        sdk.sandbox.refresh_data = refresh_then_fail  # type: ignore[method-assign]
        with pytest.raises(DaytonaSandboxError, match="connection stalled") as caught:
            await session.exec("true", timeout=5)
    assert type(caught.value) is DaytonaSandboxError


@pytest.mark.parametrize(
    "probe_error",
    [
        NotFoundError("gone"),
        DaytonaFileNotFoundError("path"),
        GoneError("unavailable"),
        SessionEndedError("session"),
        DaytonaError("offline"),
        None,
    ],
)
async def test_probe_preserves_inconclusive_errors(
    sdk: FakeDaytona, probe_error: DaytonaError | None
) -> None:
    sdk.sandbox.refresh_error = probe_error
    sdk.sandbox.execute_error = ClientTimeoutError("original")
    async with DaytonaSandboxSession() as session:
        with pytest.raises(DaytonaSandboxError, match="original") as caught:
            await session.exec("true", timeout=5)
    # Root `DaytonaNotFoundError` catches every v2 not-found, including the file one.
    assert isinstance(caught.value, DaytonaSandboxTerminalError) is isinstance(
        probe_error, NotFoundError
    )


@pytest.mark.parametrize(
    "error,expected",
    [
        (DaytonaFileNotFoundError("path"), DaytonaSandboxError),
        (FileAccessDeniedError("permission denied"), DaytonaSandboxError),
        (ProcessNotFoundError("process"), DaytonaSandboxError),
        (SessionEndedError("session"), DaytonaSandboxError),
        (ImageNotFoundError("image"), DaytonaSandboxError),
        (NotFoundError("unknown sandbox"), DaytonaSandboxTerminalError),
        (GoneError("sandbox"), DaytonaSandboxTerminalError),
        (AuthenticationError("auth"), DaytonaSandboxAuthError),
        (ForbiddenError("auth"), DaytonaSandboxAuthError),
    ],
)
async def test_known_errors_keep_mapping_without_probe(
    sdk: FakeDaytona, error: DaytonaError, expected: type[DaytonaSandboxError]
) -> None:
    sdk.sandbox.execute_error = error
    async with DaytonaSandboxSession() as session:
        with pytest.raises(expected) as caught:
            await session.exec("true", timeout=5)
    assert type(caught.value) is expected
    assert sdk.sandbox.refreshes == 0


async def test_attach_to_a_missing_sandbox_is_terminal(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def missing(sandbox_id: str) -> None:
        raise NotFoundError("not found", status_code=404, code="NOT_FOUND")

    monkeypatch.setattr(sdk.v2, "get", missing)
    with pytest.raises(DaytonaSandboxTerminalError, match="opening the sandbox session"):
        await DaytonaSandboxSession(sandbox_id="sbx_missing-us").__aenter__()
    assert sdk.closed
