"""Sandbox creation retries transient failures with the same idempotency key, nothing else."""

from typing import Iterator, List
from unittest.mock import MagicMock, patch

import pytest  # type: ignore
from daytona import DaytonaError  # type: ignore
from daytona.v2.errors import (  # type: ignore
    ClientTimeoutError,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
    create_error,
)
from daytona.v2.errors import ConnectionError as SdkConnectionError  # type: ignore

from langchain_daytona_data_analysis.tools import DaytonaDataAnalysisTool


def _http_error(status: int, code: str) -> DaytonaError:
    return create_error(f"HTTP {status}", status, code, "API")


TRANSIENT = {
    "connection": lambda: SdkConnectionError("peer closed connection without a complete body"),
    "create-connection": lambda: SandboxCreateConnectionError("key", "connection reset"),
    "create-request-timeout": lambda: SandboxCreateRequestTimeoutError("key"),
    "500": lambda: _http_error(500, "INTERNAL_ERROR"),
    # What the router answers when it cannot deliver a request (daytona/rlp#8209).
    "502": lambda: create_error(
        "the request could not be delivered", 502, "BAD_GATEWAY", "DAYTONA_ROUTER"
    ),
    "503": lambda: _http_error(503, "SERVICE_UNAVAILABLE"),
    "504": lambda: _http_error(504, "GATEWAY_TIMEOUT"),
}

PERMANENT = {
    "400": lambda: _http_error(400, "BAD_REQUEST"),
    "401": lambda: _http_error(401, "UNAUTHORIZED"),
    "403": lambda: _http_error(403, "FORBIDDEN"),
    "404": lambda: _http_error(404, "NOT_FOUND"),
    "408": lambda: _http_error(408, "REQUEST_TIMEOUT"),
    "409": lambda: _http_error(409, "CONFLICT"),
    "422": lambda: _http_error(422, "UNPROCESSABLE_ENTITY"),
    "429": lambda: _http_error(429, "LIMIT_EXCEEDED"),
    "501": lambda: _http_error(501, "NOT_IMPLEMENTED"),
    "client-timeout": lambda: ClientTimeoutError("no response in time"),
    "no-status": lambda: DaytonaError("unexpected"),
}


@pytest.fixture
def sleeps() -> Iterator[List[float]]:
    calls: List[float] = []
    with patch("langchain_daytona_data_analysis.tools.time.sleep", side_effect=calls.append):
        yield calls


@pytest.mark.parametrize("make_error", TRANSIENT.values(), ids=TRANSIENT.keys())
def test_transient_failure_is_retried_with_the_same_key(
    client: MagicMock, sleeps: List[float], make_error
) -> None:
    sandbox = client.create_from_build.return_value
    client.create_from_build.side_effect = [make_error(), make_error(), sandbox]

    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool._sandbox is sandbox
    first, second, third = client.create_from_build.call_args_list
    assert first == second == third
    assert first.kwargs["idempotency_key"].startswith("langchain-daytona-data-analysis-")
    assert sleeps == [1.0, 3.0]


@pytest.mark.parametrize("make_error", TRANSIENT.values(), ids=TRANSIENT.keys())
def test_create_gives_up_after_three_attempts(
    client: MagicMock, sleeps: List[float], make_error
) -> None:
    errors = [make_error(), make_error(), make_error()]
    client.create_from_build.side_effect = errors

    with pytest.raises(DaytonaError) as raised:
        DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert raised.value is errors[-1]
    assert raised.value.__context__ is None
    assert client.create_from_build.call_count == 3
    assert sleeps == [1.0, 3.0]


@pytest.mark.parametrize("make_error", PERMANENT.values(), ids=PERMANENT.keys())
def test_other_failures_are_not_retried(
    client: MagicMock, sleeps: List[float], make_error
) -> None:
    error = make_error()
    client.create_from_build.side_effect = error

    with pytest.raises(DaytonaError) as raised:
        DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert raised.value is error
    assert raised.value.__context__ is None
    assert client.create_from_build.call_count == 1
    assert sleeps == []


def test_registered_image_create_is_retried_too(client: MagicMock, sleeps: List[float]) -> None:
    client.create.side_effect = [_http_error(500, "INTERNAL_ERROR"), client.create.return_value]

    DaytonaDataAnalysisTool(daytona_api_key="test-key", image="my-data-image")

    first, second = client.create.call_args_list
    assert first == second
    assert sleeps == [1.0]


def test_unexpected_exceptions_are_not_retried(client: MagicMock, sleeps: List[float]) -> None:
    client.create_from_build.side_effect = ValueError("bad builder")

    with pytest.raises(ValueError):
        DaytonaDataAnalysisTool(daytona_api_key="test-key")
    assert client.create_from_build.call_count == 1


def _failed_create(sandbox_id: str, state: str = "error") -> SandboxTerminalStateError:
    return SandboxTerminalStateError(sandbox_id, state, operation="create")


def test_failed_sandbox_is_deleted_and_create_retried_with_a_new_key(
    client: MagicMock, sleeps: List[float]
) -> None:
    sandbox = client.create_from_build.return_value
    client.create_from_build.side_effect = [_failed_create("sbx_failed"), sandbox]

    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool._sandbox is sandbox
    client.delete.assert_called_once_with("sbx_failed")
    first, second = client.create_from_build.call_args_list
    assert first.kwargs["idempotency_key"] != second.kwargs["idempotency_key"]
    assert second.kwargs["idempotency_key"].startswith("langchain-daytona-data-analysis-")
    assert {**first.kwargs, "idempotency_key": None} == {**second.kwargs, "idempotency_key": None}
    assert first.args == second.args
    assert sleeps == [1.0]


def test_every_failed_sandbox_is_deleted_when_create_gives_up(
    client: MagicMock, sleeps: List[float]
) -> None:
    errors = [_failed_create(f"sbx_failed_{i}") for i in range(3)]
    client.create_from_build.side_effect = errors

    with pytest.raises(SandboxTerminalStateError) as raised:
        DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert raised.value is errors[-1]
    assert raised.value.__context__ is None
    assert [c.args for c in client.delete.call_args_list] == [
        ("sbx_failed_0",),
        ("sbx_failed_1",),
        ("sbx_failed_2",),
    ]
    keys = {c.kwargs["idempotency_key"] for c in client.create_from_build.call_args_list}
    assert len(keys) == 3
    assert sleeps == [1.0, 3.0]


@pytest.mark.parametrize(
    "delete_error",
    [
        _http_error(404, "NOT_FOUND"),
        _http_error(500, "INTERNAL_ERROR"),
        SdkConnectionError("peer closed connection"),
    ],
    ids=["already-gone", "delete-500", "delete-connection"],
)
def test_create_is_retried_when_deleting_the_failed_sandbox_fails(
    client: MagicMock, sleeps: List[float], delete_error: DaytonaError
) -> None:
    sandbox = client.create_from_build.return_value
    client.create_from_build.side_effect = [_failed_create("sbx_gone", "destroyed"), sandbox]
    client.delete.side_effect = delete_error

    tool = DaytonaDataAnalysisTool(daytona_api_key="test-key")

    assert tool._sandbox is sandbox
    client.delete.assert_called_once_with("sbx_gone")
