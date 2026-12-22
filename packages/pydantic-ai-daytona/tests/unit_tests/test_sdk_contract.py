"""Contract with the real Daytona v2 SDK, offline.

The session opens against an unreachable v2 endpoint: the real SDK checks and serializes
the create request (signature, lifecycle policy, network policy) before its connection
fails, so a request the SDK would refuse surfaces here as something other than a
connection error.
"""

from typing import Any

import pytest
from daytona.v2 import ConnectionError as DaytonaConnectionError

from pydantic_ai_daytona import DaytonaSandboxError, DaytonaSandboxSession


@pytest.fixture(autouse=True)
def unreachable_api(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DAYTONA_API_KEY", "offline-contract-test-key")
    # Port 9 (discard) on loopback refuses connections immediately.
    monkeypatch.setenv("DAYTONA_V2_API_URL", "http://127.0.0.1:9")


@pytest.mark.parametrize(
    "options",
    [
        {},
        {"snapshot": "daytona-base", "ephemeral": True, "auto_stop_interval": 30},
        {"ephemeral": False, "auto_stop_interval": 0, "lifetime_seconds": 31536000},
        {
            "env": {"A": "1"},
            "labels": {"purpose": "contract"},
            "os_user": "daytona",
            "region": "us-east-iad-2",
            "network_allow_list": "1.1.1.1/32",
            "domain_allow_list": "pypi.org",
        },
        {"network_block_all": True},
    ],
)
async def test_real_sdk_accepts_the_create_request(options: dict[str, Any]) -> None:
    with pytest.raises(DaytonaSandboxError, match="opening the sandbox session") as caught:
        await DaytonaSandboxSession(**options).__aenter__()
    assert isinstance(caught.value.__cause__, DaytonaConnectionError), caught.value.__cause__


async def test_real_sdk_accepts_the_attach_request() -> None:
    with pytest.raises(DaytonaSandboxError, match="opening the sandbox session") as caught:
        await DaytonaSandboxSession(sandbox_id="sbx_contract-us-east-iad-2").__aenter__()
    assert isinstance(caught.value.__cause__, DaytonaConnectionError), caught.value.__cause__


async def test_real_sdk_accepts_the_registry_image_pull() -> None:
    with pytest.raises(DaytonaSandboxError, match="opening the sandbox session") as caught:
        await DaytonaSandboxSession(image="python:3.12-slim").__aenter__()
    assert isinstance(caught.value.__cause__, DaytonaConnectionError), caught.value.__cause__
