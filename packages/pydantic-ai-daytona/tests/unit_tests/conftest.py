"""Offline fakes of the Daytona v2 SDK, held to the real 2.x signatures.

Every fake method binds its arguments against the real SDK method it stands in for, so
a call the real SDK would reject (a renamed or removed parameter) fails here too.
"""

import asyncio
import inspect
import os
import signal
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from daytona import DaytonaError
from daytona.v2 import (
    AsyncFileSystemService,
    AsyncImagesService,
    AsyncProcessService,
    AsyncSandbox,
    FileInfo,
    ListResult,
    ProcessResult,
    SandboxTerminalStateError,
)
from daytona.v2.daytona import AsyncDaytona as RealV2Client


def conform(real: Callable[..., Any], *args: Any, **kwargs: Any) -> None:
    """Fail like the real SDK would on arguments its signature does not accept."""
    inspect.signature(real).bind(None, *args, **kwargs)


def result(
    *, exit_code: int | None = 0, stdout: str = "", reason: str = "exited", sig: str | None = None
) -> ProcessResult:
    return ProcessResult(
        process_id="p_fake",
        reason=reason,  # type: ignore[arg-type]
        exit_code=exit_code,
        signal=sig,
        stdout=stdout,
    )


class FakeProcess:
    """`sandbox.process`: only the tagged-process kill the package uses."""

    def __init__(self) -> None:
        self.running: dict[str, asyncio.subprocess.Process] = {}
        self.killed: list[str] = []
        self.kill_error: DaytonaError | None = None

    async def kill_all(self, **kwargs: Any) -> list[str]:
        conform(AsyncProcessService.kill_all, **kwargs)
        tag = kwargs["tag"]
        if self.kill_error:
            raise self.kill_error
        process = self.running.pop(tag, None)
        if process is None:
            return []
        if process.returncode is None:
            assert process.pid is not None
            os.killpg(process.pid, signal.SIGKILL)
            self.killed.append(tag)
        await process.wait()
        return ["p_fake"]


class FakeFileSystem:
    """`sandbox.fs` backed by the host file system (tests keep paths under tmp_path)."""

    def __init__(self) -> None:
        self.paths: list[str] = []

    def _path(self, path: str) -> Path:
        assert path.startswith("/"), "v2 file-system calls refuse relative paths"
        self.paths.append(path)
        return Path(path)

    @staticmethod
    def _info(path: Path) -> FileInfo:
        stat = path.stat()
        return FileInfo(
            name=path.name,
            path=str(path),
            size=stat.st_size,
            is_dir=path.is_dir(),
            mode="-rw-r--r--",
            permissions="0644",
            owner="0",
            group="0",
            modified_at=datetime.fromtimestamp(stat.st_mtime, timezone.utc),
            mod_time="",
        )

    async def stat(self, path: str) -> FileInfo:
        conform(AsyncFileSystemService.stat, path)
        return self._info(self._path(path))

    async def read_bytes(self, path: str) -> bytes:
        conform(AsyncFileSystemService.read_bytes, path)
        return self._path(path).read_bytes()

    async def write_bytes(self, path: str, content: bytes) -> None:
        conform(AsyncFileSystemService.write_bytes, path, content)
        target = self._path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)

    async def list(self, path: str) -> ListResult[FileInfo]:
        conform(AsyncFileSystemService.list, path)
        return ListResult(items=[self._info(child) for child in self._path(path).iterdir()])


class FakeSandbox:
    def __init__(self, root: Path) -> None:
        self.id = "sbx_fake-us-east-iad-2"
        self.root = root
        self.state = "started"
        self.error: str | None = None
        self.start_pending = False
        self.last_error: str | None = None
        # How a pending start ends, and after how many reads: (reads, state, last error).
        self.pending_ends: tuple[int, str, str | None] = (1, "started", None)
        self.process = FakeProcess()
        self.fs = FakeFileSystem()
        self.commands: list[str] = []
        self.exec_kwargs: list[dict[str, Any]] = []
        self.transferred: list[int] = []
        self.execute_error: DaytonaError | None = None
        self.client_timeout = False
        self.lost = False
        self.shell_probe = result(stdout="/bin/bash\n")
        self.shell_probe_error: DaytonaError | None = None
        self.shell_probes = 0
        self.workdir_probe: ProcessResult | None = None
        self.starts = 0
        self.resumes = 0
        self.waits: list[object] = []
        self.refreshes = 0
        self.refresh_error: DaytonaError | None = None
        # States successive reads report (a lagging read first), then `state` again.
        self.refresh_states: list[str] = []
        self.restart_error: DaytonaError | None = None
        self.deleted = False
        self.delete_error: DaytonaError | None = None
        self.delete_started = asyncio.Event()
        self.delete_release = asyncio.Event()
        self.delete_release.set()

    async def exec(self, command: str, **kwargs: Any) -> ProcessResult:
        conform(AsyncSandbox.exec, command, **kwargs)
        self.exec_kwargs.append(kwargs)
        if command == "command -v bash":
            self.shell_probes += 1
            if self.shell_probe_error:
                raise self.shell_probe_error
            return self.shell_probe
        if command == "pwd":
            return self.workdir_probe or result(stdout=f"{self.root}\n")
        tag = kwargs.get("tag")
        if tag is None:
            # Housekeeping: output collection and scratch-file removal.
            process = await self._spawn(command)
            out, _ = await asyncio.wait_for(process.communicate(), kwargs["timeout"])
            self.transferred.append(len(out))
            return result(exit_code=process.returncode, stdout=out.decode())
        self.commands.append(command)
        if self.execute_error:
            raise self.execute_error
        process = await self._spawn(command)
        self.process.running[tag] = process
        if self.lost:
            await process.wait()
            return result(exit_code=None, reason="lost")
        if self.client_timeout:
            # The wait expired while the command keeps running in the sandbox.
            await asyncio.sleep(0.3)
            return result(exit_code=None, reason="timed_out")
        try:
            await asyncio.wait_for(process.wait(), kwargs["execution_timeout"])
        except asyncio.TimeoutError:
            assert process.pid is not None
            os.killpg(process.pid, signal.SIGKILL)
            await process.wait()
            return result(exit_code=None, reason="timed_out", sig="KILL")
        return result(exit_code=process.returncode)

    async def _spawn(self, command: str) -> asyncio.subprocess.Process:
        command = command.replace("/tmp/pydantic-ai-", f"{self.root}/pydantic-ai-")
        return await asyncio.create_subprocess_shell(
            command,
            cwd=self.root,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )

    async def start(self, **kwargs: Any) -> None:
        conform(AsyncSandbox.start, **kwargs)
        self.starts += 1
        if self.restart_error:
            raise self.restart_error
        self.state = "started"

    async def resume(self, **kwargs: Any) -> None:
        conform(AsyncSandbox.resume, **kwargs)
        self.resumes += 1
        if self.restart_error:
            raise self.restart_error
        self.state = "started"

    async def wait(self, **kwargs: Any) -> "FakeSandbox":
        conform(AsyncSandbox.wait, **kwargs)
        until = kwargs.get("until", "started")
        self.waits.append(until)
        if self.state in ("error", "destroying", "destroyed"):
            raise SandboxTerminalStateError(self.id, self.state, operation="wait")
        targets = [until] if isinstance(until, str) else list(until)
        if self.start_pending:
            self._end_pending()
            assert self.state in targets
            return self
        settled = {"stopping": "stopped", "pausing": "paused"}.get(self.state, "started")
        assert settled in targets
        self.state = settled
        return self

    async def refresh_data(self) -> None:
        conform(AsyncSandbox.refresh_data)
        self.refreshes += 1
        if self.refresh_error:
            raise self.refresh_error
        if self.refresh_states:
            self.state = self.refresh_states.pop(0)
        if self.start_pending and self.refreshes >= self.pending_ends[0]:
            self._end_pending()

    def _end_pending(self) -> None:
        self.start_pending = False
        _, self.state, self.last_error = self.pending_ends

    async def delete(self, **kwargs: Any) -> None:
        conform(AsyncSandbox.delete, **kwargs)
        assert kwargs == {"timeout": 60}
        self.delete_started.set()
        await self.delete_release.wait()
        if self.delete_error:
            raise self.delete_error
        self.deleted = True


class FakeImages:
    def __init__(self) -> None:
        self.pulled: list[str] = []

    async def pull(self, image: str, **kwargs: Any) -> SimpleNamespace:
        conform(AsyncImagesService.pull, image, **kwargs)
        self.pulled.append(image)
        return SimpleNamespace(id="img_pulled", name=None, status="ready")


class FakeV2:
    """The SDK 2.x `.v2` namespace client."""

    def __init__(self, root: "FakeDaytona") -> None:
        self._root = root
        self.images = FakeImages()
        self.create_calls: list[tuple[str | None, dict[str, Any]]] = []
        self.deleted_ids: list[str] = []

    async def create(self, image: str | None = None, /, **kwargs: Any) -> FakeSandbox:
        conform(RealV2Client.create, image, **kwargs)
        root = self._root
        self.create_calls.append((image, kwargs))
        root.create_started.set()
        await root.create_release.wait()
        if root.create_error:
            raise root.create_error
        return root.sandbox

    async def get(self, sandbox_id: str) -> FakeSandbox:
        conform(RealV2Client.get, sandbox_id)
        return self._root.sandbox

    async def delete(self, sandbox: str, **kwargs: Any) -> None:
        conform(RealV2Client.delete, sandbox, **kwargs)
        self.deleted_ids.append(sandbox)


class FakeDaytona:
    def __init__(self, sandbox: FakeSandbox) -> None:
        self.sandbox = sandbox
        self.create_started = asyncio.Event()
        self.create_release = asyncio.Event()
        self.create_release.set()
        self.create_error: DaytonaError | None = None
        self.closed = False
        self.v2 = FakeV2(self)

    async def close(self) -> None:
        self.closed = True


@pytest.fixture(autouse=True)
def no_confirm_delay(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("pydantic_ai_daytona._errors.CONFIRM_DELAY_SECONDS", 0)


@pytest.fixture
def sdk(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> FakeDaytona:
    client = FakeDaytona(FakeSandbox(tmp_path))
    monkeypatch.setattr("pydantic_ai_daytona._session.AsyncDaytona", lambda config: client)
    return client
