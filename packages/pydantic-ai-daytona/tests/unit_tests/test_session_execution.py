from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import shutil
from typing import TYPE_CHECKING

import pytest
from daytona import DaytonaError
from daytona.v2 import ClientTimeoutError

from pydantic_ai_daytona import DaytonaSandboxError, DaytonaSandboxSession

if TYPE_CHECKING:
    from tests.unit_tests.conftest import FakeDaytona


@pytest.mark.parametrize("timed_out", [False, True])
async def test_bounded_stream_tails_survive_timeout(sdk: FakeDaytona, timed_out: bool) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec(
            "printf 'discarded-stdout'; printf 'discarded-stderr' >&2; "
            + ("sleep 30" if timed_out else "exit 7"),
            timeout=1,
            max_output_bytes=6,
        )
    assert (result.stdout, result.stderr) == ("stdout", "stderr")
    assert result.stdout_truncated and result.stderr_truncated
    assert result.timed_out is timed_out
    assert result.exit_code == (-1 if timed_out else 7)
    # The sandbox enforced the deadline itself, so no client-side kill was needed.
    assert sdk.sandbox.process.killed == []
    assert not list(sdk.sandbox.root.glob("pydantic-ai-*"))
    assert len(sdk.sandbox.transferred) == 1
    assert sdk.sandbox.transferred[0] < 64


async def test_command_runs_with_server_side_deadline_and_tag(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        await session.exec("true", timeout=7)
    [kwargs] = [kw for kw in sdk.sandbox.exec_kwargs if "tag" in kw]
    assert kwargs["execution_timeout"] == 7
    assert kwargs["timeout"] > 7
    assert kwargs["tag"].startswith("pydantic-ai-")


async def test_client_side_timeout_kills_the_command(sdk: FakeDaytona) -> None:
    sdk.sandbox.client_timeout = True
    async with DaytonaSandboxSession() as session:
        result = await session.exec("printf before; sleep 30", timeout=1)
    assert result.timed_out
    assert result.exit_code == -1
    assert result.stdout == "before"
    assert len(sdk.sandbox.process.killed) == 1


async def test_missing_exit_code_is_an_error(sdk: FakeDaytona) -> None:
    sdk.sandbox.lost = True
    async with DaytonaSandboxSession() as session:
        with pytest.raises(DaytonaSandboxError, match="exit code.*lost"):
            await session.exec("true", timeout=5)
    assert not list(sdk.sandbox.root.glob("pydantic-ai-*"))


async def test_cancelled_command_is_killed(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = asyncio.Event()
    original = sdk.sandbox.exec

    async def slow_exec(command: str, **kwargs: object) -> object:
        if "tag" in kwargs:
            started.set()
            await asyncio.Event().wait()
        return await original(command, **kwargs)

    monkeypatch.setattr(sdk.sandbox, "exec", slow_exec)
    kills: list[str] = []

    async def kill_all(**kwargs: str) -> list[str]:
        kills.append(kwargs["tag"])
        return []

    monkeypatch.setattr(sdk.sandbox.process, "kill_all", kill_all)
    async with DaytonaSandboxSession() as session:
        running = asyncio.create_task(session.exec("sleep 30", timeout=60))
        await started.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
    assert len(kills) == 1 and kills[0].startswith("pydantic-ai-")


@pytest.mark.parametrize("length,cut", [(7, False), (8, False), (9, True)])
async def test_output_cap_boundary(sdk: FakeDaytona, length: int, cut: bool) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec(f"printf {'x' * length}", timeout=5, max_output_bytes=8)
    assert result.stdout == "x" * min(length, 8)
    assert result.stdout_truncated is cut
    assert result.stderr == ""
    assert not result.stderr_truncated


async def test_binary_output_is_framed_without_stream_confusion(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec("printf '\\377\\000\\n'; printf 'err\\n' >&2", timeout=5)
    assert result.stdout == "\ufffd\x00\n"
    assert result.stderr == "err\n"


async def test_output_collection_works_when_base64_has_no_gnu_options(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    encoder = shutil.which("base64")
    assert encoder is not None
    portable_encoder = sdk.sandbox.root / "base64"
    portable_encoder.write_text(
        '#!/bin/sh\n[ "$#" -eq 0 ] || exit 64\n' + f"exec {shlex.quote(encoder)}\n"
    )
    portable_encoder.chmod(0o755)
    monkeypatch.setenv("PATH", str(sdk.sandbox.root), prepend=os.pathsep)
    output = "x" * 160

    async with DaytonaSandboxSession() as session:
        result = await session.exec(f"printf {output}; printf error >&2", timeout=5)

    assert (result.stdout, result.stderr, result.exit_code) == (output, "error", 0)


async def test_decoded_binary_output_still_respects_byte_cap(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec("printf '\\377\\377\\377'", timeout=5, max_output_bytes=3)
    assert result.stdout == "\ufffd"
    assert result.stdout_truncated


async def test_multibyte_tail_respects_byte_cap(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec("printf 'ééé'", timeout=5, max_output_bytes=3)
    assert len(result.stdout.encode()) <= 3
    assert result.stdout.endswith("é")
    assert result.stdout_truncated


async def test_transport_timeout_is_retryable_and_cleans_up(sdk: FakeDaytona) -> None:
    sdk.sandbox.execute_error = ClientTimeoutError("connection stalled")
    async with DaytonaSandboxSession() as session:
        with pytest.raises(DaytonaSandboxError, match="connection stalled") as caught:
            await session.exec("true", timeout=5)
    assert type(caught.value) is DaytonaSandboxError
    assert sdk.sandbox.refreshes == 1
    assert not list(sdk.sandbox.root.glob("pydantic-ai-*"))


async def test_kill_failure_is_logged_and_the_original_error_kept(
    sdk: FakeDaytona, caplog: pytest.LogCaptureFixture
) -> None:
    sdk.sandbox.execute_error = ClientTimeoutError("connection stalled")
    sdk.sandbox.process.kill_error = DaytonaError("kill refused")

    with caplog.at_level(logging.WARNING, logger="pydantic_ai_daytona._execution"):
        async with DaytonaSandboxSession() as session:
            with pytest.raises(DaytonaSandboxError, match="connection stalled"):
                await session.exec("true", timeout=5)

    [message] = [record.getMessage() for record in caplog.records]
    assert message.startswith("Could not stop Daytona command pydantic-ai-")
    assert message.endswith(": kill refused")


async def test_stdin_is_closed(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        result = await session.exec("cat", timeout=1)
    assert not result.timed_out
    assert result.exit_code == 0
    assert result.stdout == ""


async def test_attached_commands_get_exact_env(sdk: FakeDaytona) -> None:
    env = {"SPECIAL": "a b'\"$HOME\nlast", "-dashed-name": "literal value"}
    code = (
        "import os,json; print(json.dumps({k:os.environ[k] for k in ['SPECIAL','-dashed-name']}))"
    )
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id, env=env) as session:
        result = await session.exec(f"python3 -c {shlex.quote(code)}", timeout=5)
    assert json.loads(result.stdout) == env
    assert not sdk.sandbox.deleted


async def test_invalid_workdir_returns_shell_failure(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession(workdir=str(sdk.sandbox.root / "missing")) as session:
        result = await session.exec("echo must-not-run", timeout=5)
    assert result.exit_code != 0
    assert result.stdout == ""
    assert result.stderr


async def test_relative_paths_resolve_against_the_default_workdir(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession() as session:
        await session.write_bytes("notes/a.txt", b"hello")
        assert await session.read_bytes("notes/a.txt") == b"hello"
        assert await session.file_size("notes/a.txt") == 5
        assert await session.list_entries("notes") == [("a.txt", False)]
        with pytest.raises(DaytonaSandboxError, match="is a directory"):
            await session.file_size("notes")
    assert set(sdk.sandbox.fs.paths) == {
        f"{sdk.sandbox.root}/notes/a.txt",
        f"{sdk.sandbox.root}/notes",
    }


async def test_relative_workdir_resolves_against_the_default_workdir(sdk: FakeDaytona) -> None:
    (sdk.sandbox.root / "project").mkdir()
    async with DaytonaSandboxSession(workdir="project/./src/..") as session:
        result = await session.exec("pwd", timeout=5)
        await session.write_bytes("a.txt", b"hello")
    assert result.stdout.strip() == f"{sdk.sandbox.root}/project"
    assert set(sdk.sandbox.fs.paths) == {f"{sdk.sandbox.root}/project/a.txt"}


async def test_absolute_workdir_skips_the_default_workdir_probe(sdk: FakeDaytona) -> None:
    from tests.unit_tests.conftest import result

    sdk.sandbox.workdir_probe = result(exit_code=1)
    async with DaytonaSandboxSession(workdir=str(sdk.sandbox.root)) as session:
        assert session._resolve("a.txt") == f"{sdk.sandbox.root}/a.txt"


async def test_default_workdir_must_resolve(sdk: FakeDaytona) -> None:
    from tests.unit_tests.conftest import result

    sdk.sandbox.workdir_probe = result(exit_code=1)
    with pytest.raises(DaytonaSandboxError, match="working directory"):
        await DaytonaSandboxSession().__aenter__()
    assert sdk.sandbox.deleted
    assert sdk.closed


async def test_resolve_anchors_only_relative_paths(sdk: FakeDaytona) -> None:
    session = DaytonaSandboxSession(workdir="/workspace")
    assert session._resolve("a/../b") == "/workspace/b"
    assert session._resolve("/elsewhere/b") == "/elsewhere/b"
    with pytest.raises(DaytonaSandboxError, match="not open"):
        DaytonaSandboxSession(workdir="project")._resolve("a.txt")
