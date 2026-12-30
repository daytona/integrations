"""Fakes of the Daytona v2 async client, specced from the real SDK classes.

`create_autospec` checks every call against the real method signatures, so a call with
an argument the SDK does not take fails the test.
"""

from datetime import UTC, datetime
from typing import Any
from unittest.mock import AsyncMock, MagicMock, create_autospec

from daytona.v2 import (
    AsyncFileSystemService,
    AsyncGitService,
    AsyncImagesService,
    AsyncInterpreterService,
    AsyncPortsService,
    AsyncProcessHandle,
    AsyncProcessService,
    AsyncSandbox,
    AsyncSession,
    FileInfo,
    LogFrame,
    LogPage,
    ProcessInfo,
    ProcessResult,
)
from daytona.v2.daytona import AsyncDaytona as AsyncDaytonaV2

NOW = datetime(2026, 12, 17, tzinfo=UTC)


def process_result(stdout: str = "", stderr: str = "", exit_code: int | None = 0, reason: str = "exited") -> ProcessResult:
    return ProcessResult(
        reason=reason,
        exit_code=exit_code,
        process_id="p_exec",
        stdout=stdout,
        stderr=stderr,
        output=stdout + stderr,
    )


def file_info(name: str, size: int = 0, is_dir: bool = False) -> FileInfo:
    return FileInfo(
        name=name,
        path=f"/root/{name}",
        size=size,
        is_dir=is_dir,
        mode="drwxr-xr-x" if is_dir else "-rw-r--r--",
        permissions="0755" if is_dir else "0644",
        owner="0",
        group="0",
        modified_at=NOW,
        mod_time=str(NOW),
    )


def process_info(process_id: str, *, state: str = "running", created_at: datetime = NOW, exit_code: int | None = None, kind: str = "exec") -> ProcessInfo:
    return ProcessInfo(
        id=process_id,
        kind=kind,
        raw_kind=kind,
        state=state,
        raw_state=state,
        cwd="/root",
        stdin="closed",
        raw_stdin="closed",
        keep_logs="until_cleanup",
        raw_keep_logs="until_cleanup",
        created_at=created_at,
        exit_code=exit_code,
    )


def log_page(*frames: tuple[str, str], eof: bool = True) -> LogPage:
    items = tuple(
        LogFrame(cursor=str(i), channel=channel, data=data, timestamp_ms=i)
        for i, (channel, data) in enumerate(frames)
    )
    return LogPage(items=items, next_cursor=str(len(items)), truncated_head=False, eof=eof)


def make_handle(process_id: str = "p_cmd") -> Any:
    handle = create_autospec(AsyncProcessHandle, instance=True)
    handle.id = process_id
    return handle


def make_sandbox(
    sandbox_id: str = "sbx_test",
    *,
    state: str = "started",
    persistent: bool | None = True,
    home: str = "/root",
) -> Any:
    sandbox = create_autospec(AsyncSandbox, instance=True)
    sandbox.id = sandbox_id
    sandbox.name = sandbox_id
    sandbox.state = state
    sandbox.start_pending = False
    sandbox.last_error = None
    sandbox.persistent = persistent
    sandbox.fs = create_autospec(AsyncFileSystemService, instance=True)
    sandbox.process = create_autospec(AsyncProcessService, instance=True)
    sandbox.interpreter = create_autospec(AsyncInterpreterService, instance=True)
    sandbox.ports = create_autospec(AsyncPortsService, instance=True)
    sandbox.git = create_autospec(AsyncGitService, instance=True)

    async def exec_(command: str | None = None, **_: Any) -> ProcessResult:
        if command == 'printf %s "$HOME"':
            return process_result(stdout=home)
        return process_result(stdout="ok\n")

    sandbox.exec.side_effect = exec_

    def transition(target: str) -> Any:
        async def apply(**_: Any) -> None:
            sandbox.state = target

        return apply

    sandbox.start.side_effect = transition("started")
    sandbox.stop.side_effect = transition("stopped")
    sandbox.pause.side_effect = transition("paused")
    sandbox.resume.side_effect = transition("started")
    return sandbox


def make_client(*sandboxes: Any) -> Any:
    client = create_autospec(AsyncDaytonaV2, instance=True)
    client.images = create_autospec(AsyncImagesService, instance=True)
    by_id = {sandbox.id: sandbox for sandbox in sandboxes}

    async def get(sandbox_id: str, **_: Any) -> Any:
        from daytona.v2 import NotFoundError

        if sandbox_id not in by_id:
            raise NotFoundError("not found", status_code=404, code="NOT_FOUND")
        return by_id[sandbox_id]

    client.get.side_effect = get
    client.sandboxes = by_id
    return client


def make_session(session_id: str = "p_session") -> Any:
    session = create_autospec(AsyncSession, instance=True)
    session.id = session_id
    return session


__all__ = [
    "AsyncMock",
    "MagicMock",
    "file_info",
    "log_page",
    "make_client",
    "make_handle",
    "make_sandbox",
    "make_session",
    "process_info",
    "process_result",
]
