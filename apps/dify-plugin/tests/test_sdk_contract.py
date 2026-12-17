"""The plugin's requests through the real Daytona SDK, against an endpoint that refuses
connections: the SDK validates them before sending (a rejected option raises
BadRequestError), so reaching the network proves the SDK accepts them."""

import uuid
from typing import Any

import pytest
from daytona import DaytonaBadRequestError, DaytonaConnectionError, DaytonaError

import _client
from tools.create_sandbox import CreateSandboxTool

UNREACHABLE = "http://127.0.0.1:9"


@pytest.fixture
def credentials(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("DAYTONA_V2_API_URL", UNREACHABLE)
    # A fresh key per test builds a fresh client that reads the endpoint above.
    return {"api_key": f"dtn_contract_{uuid.uuid4().hex}"}


def unreachable(credentials: dict[str, Any], operation: Any) -> None:
    with pytest.raises(DaytonaError) as raised:
        _client.run(credentials, operation)
    assert isinstance(raised.value, DaytonaConnectionError), repr(raised.value)


@pytest.mark.parametrize("idle_minutes", [15, 0])
def test_persistent_create_is_accepted(credentials: dict[str, Any], idle_minutes: int) -> None:
    policy = _client.lifecycle_policy(persistent=True, idle_minutes=idle_minutes)
    resources = CreateSandboxTool._build_resources({"cpu": 1, "memory": 2, "disk": 10})
    unreachable(
        credentials,
        lambda daytona: daytona.create(
            "daytona-base",
            persistent=True,
            lifecycle_policy=policy,
            resources=resources,
            env={"A": "1"},
            name="contract",
            wait_seconds=1,
        ),
    )


def test_ephemeral_create_is_accepted(credentials: dict[str, Any]) -> None:
    policy = _client.lifecycle_policy(persistent=False)
    unreachable(credentials, lambda daytona: daytona.create("daytona-base", lifecycle_policy=policy, wait_seconds=1))


def test_default_image_build_is_accepted(credentials: dict[str, Any]) -> None:
    unreachable(
        credentials,
        lambda daytona: _client.create_sandbox(
            daytona, {}, lifecycle_policy=_client.lifecycle_policy(persistent=False)
        ),
    )


def test_sdk_validation_is_active(credentials: dict[str, Any]) -> None:
    # The check above is meaningful: an option the SDK refuses never reaches the network.
    with pytest.raises(DaytonaBadRequestError):
        _client.run(
            credentials,
            lambda daytona: daytona.create(
                "daytona-base", lifecycle_policy={"timeout_seconds": 60, "on_timeout": "stop"}
            ),
        )


def test_tool_calls_reach_the_api(credentials: dict[str, Any]) -> None:
    unreachable(credentials, lambda daytona: daytona.list(limit=1))
    with pytest.raises(ValueError, match="Failed to retrieve") as raised:
        _client.run(credentials, lambda daytona: _client.get_sandbox(daytona, "sbx_contract"))
    assert isinstance(raised.value.__cause__, DaytonaConnectionError)
    with pytest.raises(DaytonaConnectionError):
        CreateSandboxTool.from_credentials(credentials)._invoke({"snapshot": "daytona-base"}).__next__()
