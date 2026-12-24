"""Creating the driver's own sandbox: idempotent replays, failed sandboxes, the create options."""

from __future__ import annotations

import logging
from typing import Any
from unittest.mock import call as mock_call, patch

import pytest
from daytona.v2 import (
    BadRequestError,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

from daytona_claude_toolsets._sandbox import SandboxLease, create_options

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


@pytest.mark.parametrize(
    "policy",
    [{"allow_cidrs": ["10.0.0.0/8"]}, {"allow_cidrs": ["10.0.0.0/8"], "block_all": False}],
)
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
    params = {"idempotency_key": "k", "labels": {"a": "b"}}
    client = fake_client(fake_sandbox())
    SandboxLease.acquire(
        None,
        daytona=client,
        create_params=params,
        default_env={},
        on_close="delete",
        create_timeout=60,
    )
    assert params == {"idempotency_key": "k", "labels": {"a": "b"}}
    assert client.v2.create.call_args == mock_call(
        None,
        wait_seconds=60,
        idempotency_key="k",
        labels={"a": "b", "created-by": "daytona-claude-toolsets"},
        env={},
        lifecycle_policy={
            "timeout_seconds": 86400,
            "on_timeout": "delete",
            "idle_expiry_seconds": 900,
            "on_idle_timeout": "delete",
        },
    )
