"""Creating the driver's own sandbox: idempotent replays, failed sandboxes, the create options."""

from __future__ import annotations

import logging
from typing import Any
from unittest.mock import call as mock_call, patch

import pytest
from daytona.v2 import (
    BadRequestError,
    ClientTimeoutError,
    ConflictError,
    InternalServerError,
    LimitExceededError,
    QueueTimeoutError,
    RateLimitError,
    RequestTimeoutError,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

from daytona_claude_toolsets._sandbox import SandboxLease, create_options, ensure_running

from .conftest import fake_client, fake_sandbox


def acquire(client: Any, **params: Any) -> SandboxLease:
    with patch("daytona_claude_toolsets._sandbox.time.sleep") as sleep:
        lease = SandboxLease.acquire(
            None,
            daytona=client,
            create_params=params or None,
            default_env={},
            on_close="delete",
            create_timeout=60,
        )
    acquire.sleeps = [c.args[0] for c in sleep.call_args_list]  # type: ignore[attr-defined]
    return lease


def keys(client: Any) -> list[str]:
    return [c.kwargs["idempotency_key"] for c in client.v2.create.call_args_list]


def test_every_create_carries_an_idempotency_key() -> None:
    client = fake_client(fake_sandbox())
    acquire(client)
    (key,) = keys(client)
    assert len(key) == 36  # a fresh uuid4


def test_a_create_whose_answer_was_lost_is_replayed_with_the_same_key() -> None:
    """A timed-out or dropped create may have made the sandbox: the same key returns that one
    instead of a second, so nothing leaks and nothing is created twice."""
    sandbox = fake_sandbox()
    client = fake_client()
    client.v2.create.side_effect = [
        SandboxCreateRequestTimeoutError("key-1"),
        SandboxCreateConnectionError("key-1", "connection reset"),
        sandbox,
    ]
    lease = acquire(client, idempotency_key="key-1", region="eu")
    assert lease.sandbox is sandbox and lease.owned
    assert keys(client) == ["key-1"] * 3
    # identical arguments on every replay
    first = client.v2.create.call_args_list[0]
    assert all(c == first for c in client.v2.create.call_args_list)
    assert acquire.sleeps == [1, 2]  # type: ignore[attr-defined]
    client.v2.delete.assert_not_called()


def test_a_create_that_never_gets_an_answer_gives_up_after_three_requests() -> None:
    client = fake_client()
    client.v2.create.side_effect = SandboxCreateRequestTimeoutError("k")
    with pytest.raises(SandboxCreateRequestTimeoutError):
        acquire(client, idempotency_key="k")
    assert keys(client) == ["k"] * 3


def test_a_failed_sandbox_is_deleted_and_replaced_under_a_fresh_key(
    caplog: pytest.LogCaptureFixture,
) -> None:
    sandbox = fake_sandbox()
    client = fake_client()
    client.v2.create.side_effect = [
        SandboxTerminalStateError(sandbox_id="sbx-failed", state="error", operation="create"),
        sandbox,
    ]
    caplog.set_level(logging.WARNING, logger="daytona_claude_toolsets")
    lease = acquire(client, idempotency_key="caller-key")
    assert lease.sandbox is sandbox
    client.v2.delete.assert_called_once_with("sbx-failed")
    first, second = keys(client)
    # The caller's key would only return the failed sandbox again.
    assert first == "caller-key" and second != "caller-key"


def test_a_create_that_found_no_capacity_in_time_is_deleted_and_not_queued_again() -> None:
    client = fake_client()
    client.v2.create.side_effect = QueueTimeoutError(
        "sbx-queued", "error", raw_state="failed", reason="queue_timed_out", operation="create"
    )
    with pytest.raises(QueueTimeoutError):
        acquire(client, create_timeout_seconds=10)
    client.v2.delete.assert_called_once_with("sbx-queued")
    assert client.v2.create.call_count == 1


def test_other_create_errors_are_raised_at_once() -> None:
    client = fake_client()
    client.v2.create.side_effect = BadRequestError("bad image", status_code=400)
    with pytest.raises(BadRequestError):
        acquire(client)
    assert client.v2.create.call_count == 1
    client.v2.delete.assert_not_called()


def test_a_failed_wait_after_create_deletes_the_sandbox() -> None:
    sandbox = fake_sandbox()
    sandbox.state = "starting"
    sandbox.wait.side_effect = SandboxTerminalStateError(sandbox_id="sbx-test", state="error")
    client = fake_client(sandbox)
    with pytest.raises(SandboxTerminalStateError):
        SandboxLease.acquire(
            None,
            daytona=client,
            create_params=None,
            default_env={},
            on_close="stop",
            create_timeout=60,
        )
    sandbox.delete.assert_called_once_with()
    sandbox.stop.assert_not_called()


@pytest.mark.parametrize("policy", [{"allow_cidrs": ["10.0.0.0/8"]}])
def test_an_allow_cidrs_list_that_restricts_nothing_is_refused_before_any_create(
    policy: dict[str, Any],
) -> None:
    client = fake_client(fake_sandbox())
    with pytest.raises(ValueError, match="block_all"):
        acquire(client, network_policy=policy)
    client.v2.create.assert_not_called()


@pytest.mark.parametrize(
    "policy",
    [
        {"block_all": True, "allow_cidrs": ["10.0.0.0/8"]},
        {"allow_cidrs": ["10.0.0.0/8"], "allow_domains": ["example.com"]},
        {"allow_domains": ["example.com"]},
        {"block_all": True},
    ],
)
def test_a_restrictive_network_policy_is_passed_on_unchanged(policy: dict[str, Any]) -> None:
    _, options = create_options({"network_policy": policy}, {}, "delete")
    assert options["network_policy"] == policy


def test_the_region_is_trimmed_once_for_every_use() -> None:
    _, options = create_options({"region": "  eu-central-fra-1 "}, {}, "delete")
    assert options["region"] == "eu-central-fra-1"
    _, options = create_options({"region": "   "}, {}, "delete")
    assert "region" not in options


def test_replays_do_not_touch_the_callers_params() -> None:
    """The replay path pops the key from its own copy; the caller's dict stays as it was, and the
    replay sends exactly what the first request sent."""
    params = {"idempotency_key": "k", "labels": {"a": "b"}}
    client = fake_client()
    client.v2.create.side_effect = [SandboxCreateRequestTimeoutError("k"), fake_sandbox()]
    SandboxLease.acquire(
        None,
        daytona=client,
        create_params=params,
        default_env={},
        on_close="delete",
        create_timeout=60,
    )
    assert params == {"idempotency_key": "k", "labels": {"a": "b"}}
    expected = {
        "idempotency_key": "k",
        "labels": {"a": "b", "created-by": "daytona-claude-toolsets"},
        "env": {},
        "lifecycle_policy": {
            "timeout_seconds": 86400,
            "on_timeout": "delete",
            "idle_expiry_seconds": 900,
            "on_idle_timeout": "delete",
        },
    }
    first, replay = client.v2.create.call_args_list
    assert first == mock_call(None, wait_seconds=60, **expected)
    assert replay == mock_call(None, wait_seconds=59, **expected)  # 1 s spent on the pause


# --- one budget for the whole create -----------------------------------------------------------


def lease(client: Any, timeout: float = 60) -> SandboxLease:
    return SandboxLease.acquire(
        None,
        daytona=client,
        create_params=None,
        default_env={},
        on_close="delete",
        create_timeout=timeout,
    )


def taking(clock: Any, seconds: float, outcome: Any) -> Any:
    """A create that takes `seconds` of the clock, then raises or returns `outcome`."""

    def create(*args: Any, **kwargs: Any) -> Any:
        clock.now += seconds
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    return create


def test_replays_wait_only_for_what_is_left_of_create_timeout(clock: Any) -> None:
    """`create_timeout` bounds the whole create: a replay waits for the remaining time, not for
    a fresh `create_timeout` of its own."""
    sandbox = fake_sandbox()
    client = fake_client()
    steps = iter(
        [
            taking(clock, 30, SandboxCreateRequestTimeoutError("k")),
            taking(clock, 20, SandboxCreateConnectionError("k", "reset")),
            taking(clock, 1, sandbox),
        ]
    )
    client.v2.create.side_effect = lambda *a, **k: next(steps)(*a, **k)
    assert lease(client).sandbox is sandbox
    waits = [c.kwargs["wait_seconds"] for c in client.v2.create.call_args_list]
    assert waits == [60, 29, 7]  # 60; 60-30-1 (pause); 60-30-1-20-2 (pause)
    assert clock.sleeps == [1.0, 2.0]


def test_nothing_is_sent_again_once_the_budget_is_spent(clock: Any) -> None:
    client = fake_client()
    client.v2.create.side_effect = taking(clock, 60, SandboxCreateRequestTimeoutError("k"))
    with pytest.raises(SandboxCreateRequestTimeoutError):
        lease(client)
    assert client.v2.create.call_count == 1
    assert clock.sleeps == []


def test_no_replay_when_the_pause_before_it_does_not_fit(clock: Any) -> None:
    client = fake_client()
    client.v2.create.side_effect = taking(clock, 59.5, SandboxCreateRequestTimeoutError("k"))
    with pytest.raises(SandboxCreateRequestTimeoutError):
        lease(client)
    assert client.v2.create.call_count == 1 and clock.sleeps == []


def test_no_replay_is_sent_once_the_pause_before_it_ran_past_the_deadline(clock: Any) -> None:
    """The pause fits when it starts, but the process stalls during it (a busy machine), so it
    ends past the deadline: nothing more is sent."""
    client = fake_client()
    client.v2.create.side_effect = taking(clock, 58.5, SandboxCreateRequestTimeoutError("k"))
    clock.sleep = lambda seconds: (
        clock.sleeps.append(seconds),
        setattr(clock, "now", clock.now + 5),
    )
    with pytest.raises(SandboxCreateRequestTimeoutError):
        lease(client)
    assert client.v2.create.call_count == 1 and clock.sleeps == [1.0]


def test_a_fraction_of_a_second_left_is_waited_as_a_whole_one(clock: Any) -> None:
    """`wait_seconds` is whole seconds, rounded up: 0 would make the SDK skip its wait and its
    retries altogether."""
    sandbox = fake_sandbox()
    client = fake_client()
    steps = iter(
        [taking(clock, 57.5, SandboxCreateRequestTimeoutError("k")), taking(clock, 0, sandbox)]
    )
    client.v2.create.side_effect = lambda *a, **k: next(steps)(*a, **k)
    lease(client)
    assert [c.kwargs["wait_seconds"] for c in client.v2.create.call_args_list] == [60, 2]


def test_a_failed_sandbox_is_not_replaced_once_the_budget_is_spent(clock: Any) -> None:
    client = fake_client()
    client.v2.create.side_effect = taking(
        clock, 60, SandboxTerminalStateError(sandbox_id="sbx-failed", state="error")
    )
    with pytest.raises(SandboxTerminalStateError):
        lease(client)
    assert client.v2.create.call_count == 1
    client.v2.delete.assert_called_once_with("sbx-failed")


def test_the_wait_for_start_gets_what_is_left_of_the_budget(clock: Any) -> None:
    sandbox = fake_sandbox()
    sandbox.state = "starting"
    client = fake_client()
    client.v2.create.side_effect = taking(clock, 45, sandbox)
    lease(client)
    sandbox.wait.assert_called_once_with(until="started", timeout=15.0)

    # Never 0, which the SDK reads as "no deadline".
    sandbox = fake_sandbox()
    sandbox.state = "starting"
    client = fake_client()
    client.v2.create.side_effect = taking(clock, 60, sandbox)
    lease(client)
    sandbox.wait.assert_called_once_with(until="started", timeout=1.0)


@pytest.mark.parametrize(
    "policy",
    [
        {"block_all": False, "allow_cidrs": ["10.0.0.0/8"]},
        {"block_all": False, "allow_domains": ["example.com"]},
        {"block_all": False, "allow_cidrs": ["10.0.0.0/8"], "allow_domains": ["example.com"]},
        # Any domain list counts, an empty one too (NETWORK_POLICY_DOMAINS_REQUIRE_BLOCK_ALL).
        {"block_all": False, "allow_domains": []},
        {"block_all": False, "allow_cidrs": [], "allow_domains": []},
    ],
)
def test_an_allow_list_with_block_all_false_is_refused_before_any_create(
    policy: dict[str, Any],
) -> None:
    client = fake_client(fake_sandbox())
    with pytest.raises(
        ValueError, match="block_all=False cannot go with allow_cidrs or allow_domains"
    ):
        acquire(client, network_policy=policy)
    client.v2.create.assert_not_called()


@pytest.mark.parametrize(
    "policy",
    [
        {"block_all": False},
        # Checked live: Daytona accepts an empty CIDR list with block_all=False.
        {"block_all": False, "allow_cidrs": []},
        {"block_all": False, "allow_domains": None},
    ],
)
def test_block_all_false_without_an_allow_list_is_passed_on(policy: dict[str, Any]) -> None:
    _, options = create_options({"network_policy": policy}, {}, "delete")
    assert options["network_policy"] == policy


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf"), -1, -0.5, 0, 0.0])
def test_an_invalid_create_timeout_is_refused_before_anything_is_created(value: float) -> None:
    client = fake_client(fake_sandbox())
    with pytest.raises(
        ValueError, match="create_timeout must be a finite number of seconds greater"
    ):
        lease(client, timeout=value)
    client.v2.create.assert_not_called()


@pytest.mark.parametrize("value", ["60", None, True])
def test_a_create_timeout_that_is_not_a_number_is_refused(value: Any) -> None:
    client = fake_client(fake_sandbox())
    with pytest.raises(TypeError, match="create_timeout must be a number"):
        lease(client, timeout=value)
    client.v2.create.assert_not_called()


def test_a_create_that_outlasts_create_timeout_is_given_up_and_cleaned_up_after(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """`wait_seconds` does not bound the create request, and nothing stops an admitted create:
    the driver stops waiting at the deadline, and deletes the sandbox when the abandoned create
    returns it."""
    import threading

    sandbox = fake_sandbox()
    client = fake_client()
    release = threading.Event()

    def slow_create(*args: Any, **kwargs: Any) -> Any:
        release.wait(5)
        return sandbox

    client.v2.create.side_effect = slow_create
    caplog.set_level(logging.WARNING, logger="daytona_claude_toolsets")
    with pytest.raises(TimeoutError, match="not created within 0.2 seconds"):
        lease(client, timeout=0.2)
    client.v2.delete.assert_not_called()  # still being created
    release.set()
    for thread in threading.enumerate():
        if thread.name == "daytona-claude-toolsets-create":
            thread.join(5)
    client.v2.delete.assert_called_once_with("sbx-test")
    assert "created after create_timeout" in caplog.text


def test_an_abandoned_create_that_fails_leaves_nothing_more_to_do() -> None:
    import threading

    client = fake_client()
    release = threading.Event()

    def slow_failure(*args: Any, **kwargs: Any) -> Any:
        release.wait(5)
        raise BadRequestError("refused", status_code=400)

    client.v2.create.side_effect = slow_failure
    with pytest.raises(TimeoutError):
        lease(client, timeout=0.2)
    release.set()
    for thread in threading.enumerate():
        if thread.name == "daytona-claude-toolsets-create":
            thread.join(5)
    client.v2.delete.assert_not_called()


def test_a_create_in_time_returns_its_sandbox_from_the_create_thread() -> None:
    import threading

    seen: list[str] = []
    sandbox = fake_sandbox()
    client = fake_client()

    def create(*args: Any, **kwargs: Any) -> Any:
        seen.append(threading.current_thread().name)
        return sandbox

    client.v2.create.side_effect = create
    assert lease(client).sandbox is sandbox
    assert seen == ["daytona-claude-toolsets-create"]
    sandbox.delete.assert_not_called()


def test_the_create_thread_is_not_a_daemon_even_when_its_caller_is() -> None:
    """An abandoned create must get to delete what it made before the process exits, so its
    thread does not inherit a daemon caller's flag."""
    import threading

    daemon_flags: list[bool] = []
    sandbox = fake_sandbox()
    client = fake_client()

    def create(*args: Any, **kwargs: Any) -> Any:
        daemon_flags.append(threading.current_thread().daemon)
        return sandbox

    client.v2.create.side_effect = create
    caller = threading.Thread(target=lambda: lease(client), daemon=True)
    caller.start()
    caller.join(5)
    assert daemon_flags == [False]


def test_an_invalid_create_timeout_builds_no_browser_image() -> None:
    from daytona_claude_toolsets import DaytonaBrowser

    client = fake_client(fake_sandbox())
    with pytest.raises(ValueError, match="create_timeout"):
        DaytonaBrowser(daytona=client, url_policy=None, create_timeout=float("nan"))
    client.v2.images.get.assert_not_called()
    client.v2.images.build.assert_not_called()
    client.v2.create.assert_not_called()


def resting(state: str = "stopped", **fields: Any) -> Any:
    sandbox = fake_sandbox()
    sandbox.state = state
    for name, value in fields.items():
        setattr(sandbox, name, value)
    return sandbox


@pytest.mark.parametrize("state", ["stopped", "paused"])
def test_a_start_already_pending_is_waited_for_not_requested_again(state: str) -> None:
    sandbox = resting(state)
    # The caller's handle predates the start: only a read shows it.
    reads = iter([(state, True), (state, True), ("started", False)])

    def refresh() -> None:
        sandbox.state, sandbox.start_pending = next(reads)

    sandbox.refresh_data.side_effect = refresh
    ensure_running(sandbox)
    assert sandbox.refresh_data.call_count == 3
    sandbox.start.assert_not_called()
    sandbox.resume.assert_not_called()


def test_a_pending_start_that_finds_no_capacity_is_a_queue_timeout() -> None:
    sandbox = resting("creating", start_pending=True)

    def give_up(**_: Any) -> None:
        sandbox.state, sandbox.start_pending, sandbox.last_error = "stopped", False, "QUEUE_TIMEOUT"

    sandbox.wait.side_effect = give_up
    with pytest.raises(QueueTimeoutError, match="start of sandbox sbx-test timed out in the queue"):
        ensure_running(sandbox)
    sandbox.start.assert_not_called()


def test_a_sandbox_whose_earlier_start_timed_out_is_started() -> None:
    sandbox = resting(last_error="QUEUE_TIMEOUT")
    ensure_running(sandbox)
    sandbox.start.assert_called_once_with(timeout=120)


def test_a_pending_start_is_given_up_on_at_the_timeout(clock: Any) -> None:
    sandbox = resting(start_pending=True)
    with pytest.raises(RequestTimeoutError, match="still waiting to start"):
        ensure_running(sandbox, timeout=5)
    assert clock.sleeps == [2.0, 2.0, 1.0]
    sandbox.start.assert_not_called()


def test_a_refused_start_joins_the_one_that_got_there_first() -> None:
    sandbox = resting()

    # The first read lags; the one after the refusal shows the other caller's start.
    states = iter(["stopped", "creating"])

    def refresh() -> None:
        sandbox.state = next(states)

    sandbox.refresh_data.side_effect = refresh
    sandbox.start.side_effect = ConflictError(
        "sandbox start already in progress", status_code=409, code="CONFLICT"
    )
    ensure_running(sandbox)
    sandbox.wait.assert_called_once_with(until="started", timeout=120)


@pytest.mark.parametrize(
    "failure",
    [
        InternalServerError("bad gateway", status_code=502),
        RateLimitError("slow down", status_code=429, code="RATE_LIMITED"),
        ClientTimeoutError("no answer"),
    ],
)
def test_a_failed_read_does_not_end_the_wait_for_a_pending_start(failure: Exception) -> None:
    sandbox = resting(start_pending=True)
    reads = iter([None, failure, None])

    def refresh() -> None:
        outcome = next(reads)
        if outcome is not None:
            raise outcome
        if sandbox.refresh_data.call_count == 3:
            sandbox.state, sandbox.start_pending = "started", False

    sandbox.refresh_data.side_effect = refresh
    ensure_running(sandbox)
    assert sandbox.refresh_data.call_count == 3


def test_a_read_refused_for_good_ends_the_wait_for_a_pending_start() -> None:
    sandbox = resting(start_pending=True)
    refusal = LimitExceededError("quota", status_code=429, code="LIMIT_EXCEEDED")
    sandbox.refresh_data.side_effect = [None, refusal]
    with pytest.raises(LimitExceededError):
        ensure_running(sandbox)


def test_any_other_refused_start_is_raised() -> None:
    sandbox = resting()
    sandbox.start.side_effect = ConflictError("not persistent", status_code=409, code="CONFLICT")
    with pytest.raises(ConflictError, match="not persistent"):
        ensure_running(sandbox)
    assert sandbox.start.call_count == 1


def test_a_throttled_read_waits_as_long_as_daytona_asks_up_to_a_cap(clock: Any) -> None:
    sandbox = resting(start_pending=True)

    def throttled(**hint: int) -> RateLimitError:
        return RateLimitError("slow down", status_code=429, code="RATE_LIMITED", **hint)

    reads = iter(
        [
            None,
            throttled(retry_after_seconds=5),
            throttled(retry_after_ms=3500),
            throttled(retry_after_seconds=60),
            "started",
        ]
    )

    def refresh() -> None:
        outcome = next(reads)
        if isinstance(outcome, Exception):
            raise outcome
        if outcome == "started":
            sandbox.state, sandbox.start_pending = "started", False

    sandbox.refresh_data.side_effect = refresh
    ensure_running(sandbox)
    assert clock.sleeps == [2.0, 5, 3.5, 10.0]


def test_a_timeout_of_zero_follows_a_pending_start_without_a_deadline(clock: Any) -> None:
    sandbox = resting("creating", start_pending=True)

    def come_up(**_: Any) -> None:
        clock.now += 10_000
        sandbox.state, sandbox.start_pending = "started", False

    sandbox.wait.side_effect = come_up
    ensure_running(sandbox, timeout=0)
    sandbox.wait.assert_called_once_with(until=["started", "stopped", "paused"], timeout=0)


def test_the_start_gets_only_what_is_left_of_the_timeout(clock: Any) -> None:
    sandbox = resting("stopping")

    def settle(**_: Any) -> None:
        clock.now += 9.5
        sandbox.state = "stopped"

    sandbox.wait.side_effect = settle
    sandbox.start.side_effect = lambda **_: setattr(sandbox, "state", "started")
    ensure_running(sandbox, timeout=10)
    sandbox.start.assert_called_once_with(timeout=0.5)

    late = resting("stopping")

    def settle_late(**_: Any) -> None:
        clock.now += 10
        late.state = "stopped"

    late.wait.side_effect = settle_late
    with pytest.raises(RequestTimeoutError, match="did not start in time"):
        ensure_running(late, timeout=10)
    late.start.assert_not_called()


@pytest.mark.parametrize(
    ("earlier", "raised"), [(None, QueueTimeoutError), ("QUEUE_TIMEOUT", ConflictError)]
)
def test_a_refused_start_reports_the_other_start_that_timed_out(
    earlier: Any, raised: type[Exception]
) -> None:
    """Only a queue timeout that was not there before the refusal is the other start's."""
    sandbox = resting(last_error=earlier)
    sandbox.start.side_effect = ConflictError("in progress", status_code=409, code="CONFLICT")

    def refresh() -> None:
        if sandbox.start.call_count:
            sandbox.last_error = "QUEUE_TIMEOUT"

    sandbox.refresh_data.side_effect = refresh
    with pytest.raises(raised) as caught:
        ensure_running(sandbox)
    assert type(caught.value) is raised


@pytest.mark.parametrize("timeout", [-1, float("nan")])
def test_a_timeout_that_is_no_budget_is_refused(timeout: float) -> None:
    sandbox = resting()
    with pytest.raises(ValueError, match="timeout"):
        ensure_running(sandbox, timeout=timeout)
    sandbox.start.assert_not_called()


def test_nothing_is_read_once_a_refused_start_used_up_the_timeout(clock: Any) -> None:
    sandbox = resting()

    def refuse_late(**_: Any) -> None:
        clock.now += 10
        raise ConflictError("in progress", status_code=409, code="CONFLICT")

    sandbox.start.side_effect = refuse_late
    with pytest.raises(ConflictError):
        ensure_running(sandbox, timeout=10)
    assert sandbox.refresh_data.call_count == 1  # the read before the start


def test_the_outcome_is_read_once_more_at_the_deadline(clock: Any) -> None:
    sandbox = resting(start_pending=True)

    def refresh() -> None:
        if clock.now >= 1005:
            sandbox.start_pending, sandbox.last_error = False, "QUEUE_TIMEOUT"

    sandbox.refresh_data.side_effect = refresh
    with pytest.raises(QueueTimeoutError):
        ensure_running(sandbox, timeout=5)
    assert clock.now == 1005
