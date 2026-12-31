from __future__ import annotations

import asyncio
import logging
from typing import TYPE_CHECKING

import pytest
from daytona import DaytonaError
from daytona.v2 import (
    DISABLED,
    ConflictError,
    InternalServerError,
    NotFoundError,
    QueueTimeoutError,
    RateLimitError,
    RequestTimeoutError,
    SandboxTerminalStateError,
)

from pydantic_ai_daytona import (
    DaytonaSandboxError,
    DaytonaSandboxSession,
    DaytonaSandboxTerminalError,
)

if TYPE_CHECKING:
    from tests.unit_tests.conftest import FakeDaytona


async def test_attach_starts_a_stopped_sandbox(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "stopped"
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert (sdk.sandbox.starts, sdk.sandbox.resumes) == (1, 0)
    assert not sdk.sandbox.deleted


async def test_attach_resumes_a_paused_sandbox(sdk: FakeDaytona) -> None:
    # Resume, not start: a cold start would discard the paused memory and processes.
    sdk.sandbox.state = "paused"
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert (sdk.sandbox.starts, sdk.sandbox.resumes) == (0, 1)
    assert not sdk.sandbox.deleted


@pytest.mark.parametrize("state", ["stopped", "paused"])
async def test_attach_accepts_a_sandbox_a_lagging_read_showed_stopped(
    sdk: FakeDaytona, state: str
) -> None:
    # The read lags behind a start someone just made: the API refuses the restart, and the
    # session accepts the sandbox once it is seen started.
    sdk.sandbox.state = state
    sdk.sandbox.restart_error = ConflictError("sandbox is not stopped", status_code=409)
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert sdk.sandbox.state == "started"
    assert sdk.sandbox.starts + sdk.sandbox.resumes == 1
    assert sdk.sandbox.waits == ["started"]
    assert not sdk.sandbox.deleted


async def test_attach_keeps_a_restart_refusal_when_the_sandbox_never_starts(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    sdk.sandbox.state = "paused"
    sdk.sandbox.restart_error = ConflictError("saved state is unavailable", status_code=409)

    async def never(**kwargs: object) -> None:
        raise RequestTimeoutError("sandbox failed to reach the requested state before timeout")

    monkeypatch.setattr(sdk.sandbox, "wait", never)
    with pytest.raises(DaytonaSandboxError, match="saved state is unavailable") as caught:
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert type(caught.value) is DaytonaSandboxError
    assert sdk.closed


@pytest.mark.parametrize(
    "settle_error",
    [
        SandboxTerminalStateError("sbx_fake-us-east-iad-2", "destroyed", operation="wait"),
        NotFoundError("unknown sandbox", status_code=404, code="NOT_FOUND"),
    ],
)
async def test_attach_reports_a_sandbox_lost_while_settling_a_refused_restart(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch, settle_error: DaytonaError
) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.restart_error = ConflictError("sandbox is not stopped", status_code=409)

    async def lost(**kwargs: object) -> None:
        raise settle_error

    monkeypatch.setattr(sdk.sandbox, "wait", lost)
    with pytest.raises(DaytonaSandboxTerminalError):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert sdk.closed


@pytest.fixture
def quick_polls(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("pydantic_ai_daytona._session._PENDING_START_POLL_SECONDS", 0.001)


@pytest.mark.usefixtures("quick_polls")
@pytest.mark.parametrize("state", ["stopped", "paused", "creating"])
async def test_attach_waits_for_a_pending_start_instead_of_requesting_another(
    sdk: FakeDaytona, state: str
) -> None:
    sdk.sandbox.state = state
    sdk.sandbox.start_pending = True
    sdk.sandbox.pending_ends = (3, "started", None)
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert sdk.sandbox.state == "started"
    assert (sdk.sandbox.starts, sdk.sandbox.resumes) == (0, 0)


@pytest.mark.usefixtures("quick_polls")
@pytest.mark.parametrize("state", ["stopped", "creating"])
async def test_attach_reports_a_pending_start_that_found_no_capacity(
    sdk: FakeDaytona, state: str
) -> None:
    sdk.sandbox.state = state
    sdk.sandbox.start_pending = True
    sdk.sandbox.pending_ends = (1, "stopped", "QUEUE_TIMEOUT")
    with pytest.raises(DaytonaSandboxTerminalError, match="no capacity in time") as caught:
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert isinstance(caught.value.__cause__, QueueTimeoutError)
    assert sdk.sandbox.starts == 0
    assert sdk.closed


@pytest.mark.usefixtures("quick_polls")
async def test_attach_follows_a_pending_start_through_a_failed_read(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.start_pending = True
    refresh, reads = sdk.sandbox.refresh_data, 0

    async def flaky() -> None:
        nonlocal reads
        reads += 1
        if reads == 1:
            raise InternalServerError("bad gateway", status_code=502)
        await refresh()

    monkeypatch.setattr(sdk.sandbox, "refresh_data", flaky)
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert reads == 2
    assert sdk.sandbox.starts == 0


async def test_attach_waits_as_long_as_daytona_asks_after_a_throttled_read(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.start_pending = True
    pauses: list[float] = []

    async def sleep(seconds: float) -> None:
        pauses.append(seconds)

    monkeypatch.setattr("pydantic_ai_daytona._session.asyncio.sleep", sleep)
    refresh = sdk.sandbox.refresh_data
    hints = [{"retry_after_seconds": 5}, {"retry_after_ms": 3500}, {"retry_after_seconds": 60}]

    async def throttled() -> None:
        if hints:
            raise RateLimitError("slow down", status_code=429, code="RATE_LIMITED", **hints.pop(0))
        await refresh()

    monkeypatch.setattr(sdk.sandbox, "refresh_data", throttled)
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        pass
    assert pauses[:4] == [2.0, 5, 3.5, 10.0]


@pytest.mark.usefixtures("quick_polls")
async def test_attach_gives_up_on_a_read_that_never_answers_at_the_create_timeout(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.start_pending = True

    async def stall() -> None:
        await asyncio.sleep(30)

    monkeypatch.setattr(sdk.sandbox, "refresh_data", stall)
    with pytest.raises(DaytonaSandboxError, match="still waiting for capacity"):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id, create_timeout=0.05).__aenter__()


async def test_attach_starts_a_sandbox_whose_earlier_start_timed_out(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.last_error = "QUEUE_TIMEOUT"
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert sdk.sandbox.starts == 1


@pytest.mark.usefixtures("quick_polls")
async def test_attach_gives_up_on_a_pending_start_at_the_create_timeout(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.start_pending = True
    sdk.sandbox.pending_ends = (10**9, "started", None)
    with pytest.raises(DaytonaSandboxError, match="still waiting for capacity"):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id, create_timeout=0.02).__aenter__()
    assert sdk.sandbox.starts == 0


@pytest.mark.usefixtures("quick_polls")
async def test_attach_joins_a_pending_start_after_its_own_is_refused(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.pending_ends = (3, "started", None)

    async def refuse(**kwargs: object) -> None:
        sdk.sandbox.start_pending = True
        raise ConflictError("sandbox start already in progress", status_code=409)

    sdk.sandbox.start = refuse  # type: ignore[method-assign]
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert sdk.sandbox.state == "started"
    assert sdk.sandbox.refreshes == 3


async def test_attach_does_not_wait_out_a_failed_restart(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.restart_error = SandboxTerminalStateError(
        sdk.sandbox.id, "error", operation="start"
    )
    with pytest.raises(DaytonaSandboxTerminalError):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert sdk.sandbox.waits == []


@pytest.mark.parametrize("state,starts,resumes", [("stopping", 1, 0), ("pausing", 0, 1)])
async def test_attach_settles_a_transition_before_restarting(
    sdk: FakeDaytona, state: str, starts: int, resumes: int
) -> None:
    sdk.sandbox.state = state
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert (sdk.sandbox.starts, sdk.sandbox.resumes) == (starts, resumes)
    assert sdk.sandbox.waits == [["stopped", "paused", "started"]]


@pytest.mark.parametrize("state", ["queued", "creating", "starting", "unknown"])
async def test_attach_waits_for_startup(sdk: FakeDaytona, state: str) -> None:
    sdk.sandbox.state = state
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        assert sdk.sandbox.waits == ["started"]
        assert sdk.sandbox.starts == 0


async def test_attach_to_a_running_sandbox_makes_no_lifecycle_call(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession(sandbox_id=sdk.sandbox.id):
        pass
    assert (sdk.sandbox.starts, sdk.sandbox.resumes, sdk.sandbox.waits) == (0, 0, [])


@pytest.mark.parametrize("state", ["destroying", "destroyed", "error"])
async def test_attach_rejects_unusable_states(sdk: FakeDaytona, state: str) -> None:
    sdk.sandbox.state = state
    sdk.sandbox.error = "boot failed"
    with pytest.raises(DaytonaSandboxTerminalError):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert sdk.closed
    assert sdk.sandbox.starts == 0
    assert not sdk.sandbox.deleted


async def test_attach_maps_a_failed_start_to_a_terminal_error(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "starting"

    async def fail(**kwargs: object) -> None:
        raise SandboxTerminalStateError(sdk.sandbox.id, "error", operation="wait")

    sdk.sandbox.wait = fail  # type: ignore[method-assign,assignment]
    with pytest.raises(DaytonaSandboxTerminalError, match="unusable"):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id).__aenter__()
    assert sdk.closed


async def test_cancellation_waits_for_creation_and_shielded_delete(sdk: FakeDaytona) -> None:
    sdk.create_release.clear()
    sdk.sandbox.delete_release.clear()
    session = DaytonaSandboxSession()
    entering = asyncio.create_task(session.__aenter__())
    await sdk.create_started.wait()
    entering.cancel()
    await asyncio.sleep(0)
    sdk.create_release.set()
    await sdk.sandbox.delete_started.wait()
    entering.cancel()
    await asyncio.sleep(0)
    assert not entering.done()
    sdk.sandbox.delete_release.set()
    with pytest.raises(asyncio.CancelledError):
        await entering
    assert sdk.sandbox.deleted
    assert sdk.closed
    assert session.sandbox_id is None


async def test_cancelled_failed_creation_closes_client(sdk: FakeDaytona) -> None:
    sdk.create_release.clear()
    sdk.create_error = DaytonaError("creation refused")
    entering = asyncio.create_task(DaytonaSandboxSession().__aenter__())
    await sdk.create_started.wait()
    entering.cancel()
    await asyncio.sleep(0)
    sdk.create_release.set()
    with pytest.raises(asyncio.CancelledError):
        await entering
    assert sdk.closed
    assert not sdk.sandbox.deleted


async def test_failed_sandbox_from_an_accepted_create_is_deleted(sdk: FakeDaytona) -> None:
    error = SandboxTerminalStateError("sbx_failed-us", "error", operation="create")
    sdk.create_error = error
    with pytest.raises(DaytonaSandboxTerminalError):
        await DaytonaSandboxSession().__aenter__()
    # SDK releases before 2.14 do not carry the id on the error, so there is nothing to delete.
    expected = ["sbx_failed-us"] if hasattr(error, "sandbox_id") else []
    assert sdk.v2.deleted_ids == expected
    assert sdk.closed


async def test_create_waits_when_the_create_budget_returns_early(sdk: FakeDaytona) -> None:
    sdk.sandbox.state = "starting"
    async with DaytonaSandboxSession(create_timeout=45):
        assert sdk.sandbox.waits == ["started"]
    assert sdk.sandbox.deleted


async def test_owned_delete_failure_is_reported_not_raised(
    sdk: FakeDaytona, caplog: pytest.LogCaptureFixture
) -> None:
    sdk.sandbox.delete_error = DaytonaError("destroy failed")
    with caplog.at_level(logging.WARNING, logger="pydantic_ai_daytona._session"):
        async with DaytonaSandboxSession():
            pass
    assert not sdk.sandbox.deleted
    assert sdk.closed
    assert [r.getMessage() for r in caplog.records] == [
        f"Could not delete Daytona sandbox {sdk.sandbox.id}: destroy failed"
    ]


async def test_owned_deletion_completes_when_teardown_is_cancelled(sdk: FakeDaytona) -> None:
    # Given an owned session whose deletion is in flight.
    session = await DaytonaSandboxSession().__aenter__()
    sdk.sandbox.delete_release.clear()
    exiting = asyncio.create_task(session.__aexit__(None, None, None))
    await sdk.sandbox.delete_started.wait()

    # When cancellation arrives before the deletion completes.
    exiting.cancel()
    asyncio.get_running_loop().call_soon(sdk.sandbox.delete_release.set)

    # Then deletion completes before cancellation reaches the caller.
    with pytest.raises(asyncio.CancelledError):
        await exiting
    assert sdk.sandbox.deleted
    assert sdk.closed


async def test_default_create_is_ephemeral_with_explicit_lifetime(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession():
        pass
    [(image, kwargs)] = sdk.v2.create_calls
    assert image is None
    assert kwargs["persistent"] is False
    assert kwargs["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "delete",
        "idle_expiry_seconds": 900,
        "on_idle_timeout": "delete",
    }
    assert "network_policy" not in kwargs
    assert kwargs["wait_seconds"] == 120


async def test_create_maps_v0_style_options(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession(
        snapshot="my-image",
        env={"A": "1"},
        labels={"team": "ai"},
        os_user="daytona",
        region="us-east-iad-2",
        network_allow_list="1.1.1.1/32, 8.8.8.8/32",
        domain_allow_list="pypi.org,files.pythonhosted.org",
        auto_stop_interval=30,
        lifetime_seconds=3600,
    ):
        pass
    [(image, kwargs)] = sdk.v2.create_calls
    assert image == "my-image"
    assert sdk.v2.images.pulled == []
    assert kwargs["env"] == {"A": "1"}
    assert kwargs["labels"] == {"team": "ai"}
    assert kwargs["user"] == "daytona"
    assert kwargs["region"] == "us-east-iad-2"
    assert kwargs["network_policy"] == {
        "block_all": True,
        "allow_cidrs": ["1.1.1.1/32", "8.8.8.8/32"],
        "allow_domains": ["pypi.org", "files.pythonhosted.org"],
    }
    assert kwargs["lifecycle_policy"] == {
        "timeout_seconds": 3600,
        "on_timeout": "delete",
        "idle_expiry_seconds": 1800,
        "on_idle_timeout": "delete",
    }


async def test_registry_image_is_pulled_before_create(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession(image="python:3.12-slim"):
        pass
    assert sdk.v2.images.pulled == ["python:3.12-slim"]
    assert [image for image, _ in sdk.v2.create_calls] == ["img_pulled"]


async def test_persistent_create_stops_instead_of_deleting(sdk: FakeDaytona) -> None:
    async with DaytonaSandboxSession(ephemeral=False, auto_stop_interval=0):
        pass
    [(_, kwargs)] = sdk.v2.create_calls
    assert kwargs["persistent"] is True
    assert kwargs["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "stop",
        "idle_expiry_seconds": DISABLED,
    }


def test_block_all_without_allow_lists() -> None:
    session = DaytonaSandboxSession(network_block_all=True)
    assert session._create_kwargs()["network_policy"] == {"block_all": True}
    assert "network_policy" not in DaytonaSandboxSession(network_block_all=False)._create_kwargs()


def test_allow_list_cannot_be_combined_with_open_egress() -> None:
    with pytest.raises(ValueError, match="network_block_all=False"):
        DaytonaSandboxSession(network_block_all=False, domain_allow_list="pypi.org")


async def test_unopened_session_refuses_relative_paths() -> None:
    with pytest.raises(DaytonaSandboxError, match="not open"):
        DaytonaSandboxSession()._resolve("notes.txt")


@pytest.mark.parametrize("create_timeout", [-1, float("nan"), float("inf")])
def test_a_create_timeout_that_is_no_budget_is_refused(create_timeout: float) -> None:
    with pytest.raises(ValueError, match="create_timeout"):
        DaytonaSandboxSession(create_timeout=create_timeout)


async def test_attach_reads_the_outcome_once_more_at_the_create_timeout(
    sdk: FakeDaytona, monkeypatch: pytest.MonkeyPatch
) -> None:
    sdk.sandbox.state = "stopped"
    sdk.sandbox.start_pending = True
    begin = asyncio.get_running_loop().time()

    async def refresh() -> None:
        if asyncio.get_running_loop().time() - begin >= 0.05:
            sdk.sandbox.start_pending = False
            sdk.sandbox.last_error = "QUEUE_TIMEOUT"

    monkeypatch.setattr(sdk.sandbox, "refresh_data", refresh)
    with pytest.raises(DaytonaSandboxTerminalError, match="no capacity in time"):
        await DaytonaSandboxSession(sandbox_id=sdk.sandbox.id, create_timeout=0.05).__aenter__()
