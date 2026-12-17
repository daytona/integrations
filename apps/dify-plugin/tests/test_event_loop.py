"""`_client.run` must work where the synchronous v2 client cannot.

Under the plugin runtime (gevent-patched threads, as in this test process) the
synchronous client raises BridgeError from its second call on. Without gevent it raises
BridgeError when called from a thread running an asyncio event loop.
"""

import asyncio
import os
import subprocess
import sys
import threading
from typing import Any

import pytest
from gevent import monkey

import _client

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class FakeClient:
    def __init__(self) -> None:
        self.calls = 0

    async def list(self, *, limit: int) -> int:
        self.calls += 1
        await asyncio.sleep(0.01)
        return limit


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeClient:
    client = FakeClient()
    monkeypatch.setattr(_client, "_client_for", lambda api_key: client)
    return client


def test_runs_under_gevent(fake: FakeClient) -> None:
    assert monkey.is_module_patched("threading")
    for i in range(3):
        assert _client.run({"api_key": "k"}, lambda daytona, i=i: daytona.list(limit=i)) == i


def test_concurrent_calls_under_gevent(fake: FakeClient) -> None:
    results: list[Any] = []

    def call(i: int) -> None:
        results.append(_client.run({"api_key": "k"}, lambda daytona: daytona.list(limit=i)))

    threads = [threading.Thread(target=call, args=(i,)) for i in range(20)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(results) == list(range(20))
    assert fake.calls == 20


def test_errors_propagate(fake: FakeClient) -> None:
    async def fail(daytona: Any) -> None:
        raise ValueError("boom")

    with pytest.raises(ValueError, match="boom"):
        _client.run({"api_key": "k"}, fail)


def test_runs_inside_a_running_event_loop_without_gevent() -> None:
    script = """
import asyncio, _client

class Fake:
    async def list(self, *, limit):
        await asyncio.sleep(0.01)
        return limit

_client._client_for = lambda api_key: Fake()

async def main():
    return [_client.run({"api_key": "k"}, lambda d: d.list(limit=i)) for i in range(3)]

assert asyncio.run(main()) == [0, 1, 2]
print("ok")
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=APP_DIR,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "ok"
