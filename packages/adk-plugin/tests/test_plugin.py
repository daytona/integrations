"""Offline checks of how DaytonaPlugin creates, shares and deletes its Daytona v2 sandbox."""

import asyncio
import typing
import warnings
from typing import Any, Dict, List, Optional
from unittest.mock import ANY, MagicMock, create_autospec, patch

import daytona
import pytest
from daytona.v2 import (
    DISABLED,
    AsyncSandbox,
    NotFoundError,
    ProcessResult,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

from daytona_adk import DaytonaPlugin
from daytona_adk.plugin import _terminal_sandbox_id

# The v2 client class is only reachable through the root client's `v2` property.
AsyncDaytonaV2 = typing.get_type_hints(daytona.AsyncDaytona.v2.fget)["return"]


class FakeDaytona:
    """Stands in for ``daytona.AsyncDaytona``; every client and handle is autospec'd
    on the real SDK classes, so a call the SDK would refuse fails the test."""

    def __init__(self) -> None:
        self.roots: List[MagicMock] = []
        self.sandboxes: Dict[str, MagicMock] = {}
        self.create_calls: List[Dict[str, Any]] = []
        self.get_calls: List[str] = []
        self.deleted: List[str] = []
        self.create_errors: List[BaseException] = []
        # Creates whose sandbox the server makes but whose response is lost.
        self.lost_create_responses = 0
        # Creates whose sandbox the server makes but that fails to start.
        self.failed_starts = 0
        self.create_gate: Optional[asyncio.Event] = None
        self.gone: Dict[str, str] = {}  # id -> "not_found" or the state get() reports
        self.close_error: Optional[BaseException] = None

    def __call__(self, config: Any = None) -> MagicMock:
        root = create_autospec(daytona.AsyncDaytona, instance=True)
        root.v2 = create_autospec(AsyncDaytonaV2, instance=True)
        root.v2.create.side_effect = self._create
        root.v2.get.side_effect = self._get
        root.v2.delete.side_effect = self._delete
        if self.close_error is not None:
            root.close.side_effect = self.close_error
        self.roots.append(root)
        return root

    def _handle(self, sandbox_id: str) -> MagicMock:
        sandbox = create_autospec(AsyncSandbox, instance=True)
        sandbox.id = sandbox_id
        sandbox.state = "started"
        sandbox.exec.return_value = ProcessResult(
            reason="exited", exit_code=0, process_id="p", stdout="ok\n", output="ok\n"
        )
        return sandbox

    async def _create(self, *args: Any, **kwargs: Any) -> MagicMock:
        self.create_calls.append(kwargs)
        key = kwargs.get("idempotency_key")
        for sandbox_id, sandbox in self.sandboxes.items():
            if sandbox_id.endswith(f"-{key}"):
                return sandbox  # replayed idempotency key
        if self.create_errors:
            raise self.create_errors.pop(0)
        # The server has the sandbox before the (slow) create call returns.
        sandbox = self._handle(f"sbx_{len(self.sandboxes)}-{key}")
        self.sandboxes[sandbox.id] = sandbox
        if self.lost_create_responses:
            self.lost_create_responses -= 1
            raise SandboxCreateRequestTimeoutError(str(key))
        if self.failed_starts:
            self.failed_starts -= 1
            raise SandboxTerminalStateError(sandbox.id, "error", operation="create")
        if self.create_gate is not None:
            await self.create_gate.wait()
        return sandbox

    async def _get(self, sandbox_id: str, **kwargs: Any) -> MagicMock:
        self.get_calls.append(sandbox_id)
        if self.gone.get(sandbox_id) == "not_found":
            raise NotFoundError("sandbox not found", status_code=404)
        sandbox = self._handle(sandbox_id)
        if sandbox_id in self.gone:
            sandbox.state = self.gone[sandbox_id]
        return sandbox

    async def _delete(self, sandbox: Any, **kwargs: Any) -> None:
        self.deleted.append(sandbox if isinstance(sandbox, str) else sandbox.id)

    @property
    def live(self) -> List[str]:
        return [sandbox_id for sandbox_id in self.sandboxes if sandbox_id not in self.deleted]


@pytest.fixture
def fake() -> typing.Iterator[FakeDaytona]:
    fake = FakeDaytona()
    with patch("daytona_adk.plugin.AsyncDaytona", fake):
        yield fake


def _run_tool(plugin: DaytonaPlugin, command: str = "echo ok") -> Dict[str, Any]:
    tool = plugin.get_tools()[1]  # execute_command_in_daytona
    return asyncio.run(tool.run_async(args={"command": command}, tool_context=MagicMock()))


def test_constructor_makes_no_client_and_no_request(fake: FakeDaytona) -> None:
    DaytonaPlugin(api_key="test-key")

    assert fake.roots == []


def test_create_maps_options_and_default_lifecycle(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(
        api_key="test-key", sandbox_name="my-sandbox", env_vars={"A": "1"}, labels={"t": "x"}
    )

    asyncio.run(plugin.ensure_sandbox())

    assert fake.create_calls == [
        {
            "name": "my-sandbox",
            "env": {"A": "1"},
            "labels": {"t": "x"},
            "lifecycle_policy": {
                "timeout_seconds": 86400,
                "on_timeout": "delete",
                "idle_expiry_seconds": 15 * 60,
                "on_idle_timeout": "delete",
            },
            "idempotency_key": ANY,
        }
    ]


def test_auto_stop_interval_and_max_lifetime(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k", auto_stop_interval=30, max_lifetime_seconds=3600)

    asyncio.run(plugin.ensure_sandbox())

    assert fake.create_calls[0]["lifecycle_policy"] == {
        "timeout_seconds": 3600,
        "on_timeout": "delete",
        "idle_expiry_seconds": 30 * 60,
        "on_idle_timeout": "delete",
    }


def test_auto_stop_interval_zero_disables_idle_timeout(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k", auto_stop_interval=0)

    asyncio.run(plugin.ensure_sandbox())

    assert fake.create_calls[0]["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "delete",
        "idle_expiry_seconds": DISABLED,
    }


def test_auto_delete_interval_is_deprecated_and_ignored(fake: FakeDaytona) -> None:
    # FutureWarning: shown by default, unlike DeprecationWarning outside __main__.
    with pytest.warns(FutureWarning, match="auto_delete_interval"):
        plugin = DaytonaPlugin(api_key="k", auto_delete_interval=60)

    asyncio.run(plugin.ensure_sandbox())

    assert fake.create_calls[0]["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "delete",
        "idle_expiry_seconds": 15 * 60,
        "on_idle_timeout": "delete",
    }


def test_no_warning_without_auto_delete_interval(fake: FakeDaytona) -> None:
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        DaytonaPlugin(api_key="k")


@pytest.mark.parametrize("kwargs", [{"auto_stop_interval": -1}, {"max_lifetime_seconds": 0}])
def test_invalid_lifecycle_options_are_refused(fake: FakeDaytona, kwargs: Dict[str, int]) -> None:
    with pytest.raises(ValueError):
        DaytonaPlugin(api_key="k", **kwargs)


def test_get_tools_are_bound_to_the_plugin(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    tools = plugin.get_tools()

    assert [tool.name for tool in tools] == [
        "execute_code_in_daytona",
        "execute_command_in_daytona",
        "upload_file_to_daytona",
        "read_file_from_daytona",
        "start_long_running_command_daytona",
    ]
    assert all(getattr(tool, "sandbox") is plugin for tool in tools)
    assert fake.roots == []


def test_before_run_callback_prewarms_the_sandbox(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        assert await plugin.before_run_callback(invocation_context=MagicMock()) is None
        await asyncio.sleep(0)
        # Creation started in the background; the hook did not wait for it.
        assert len(fake.create_calls) == 1
        fake.create_gate.set()
        tool = plugin.get_tools()[1]
        result = await tool.run_async(args={"command": "echo ok"}, tool_context=MagicMock())
        assert result == {"result": "ok\n", "exit_code": 0}
        # A second run reuses the sandbox.
        await plugin.before_run_callback(invocation_context=MagicMock())
        await plugin.ensure_sandbox()

    asyncio.run(run())

    assert len(fake.create_calls) == 1


def test_first_tool_call_creates_the_sandbox_without_the_hook(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    result = _run_tool(plugin)

    assert result == {"result": "ok\n", "exit_code": 0}
    assert len(fake.create_calls) == 1
    (sandbox,) = fake.sandboxes.values()
    sandbox.exec.assert_awaited_once_with("echo ok", cwd=None, env=None, execution_timeout=None)


def test_concurrent_first_calls_share_one_creation(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]

    async def run() -> List[Dict[str, Any]]:
        fake.create_gate = asyncio.Event()
        calls = [
            asyncio.ensure_future(
                tool.run_async(args={"command": f"echo {i}"}, tool_context=MagicMock())
            )
            for i in range(5)
        ]
        await asyncio.sleep(0.01)
        fake.create_gate.set()
        return await asyncio.gather(*calls)

    results = asyncio.run(run())

    assert all(result["exit_code"] == 0 for result in results)
    assert len(fake.create_calls) == 1
    assert len(fake.roots) == 1


def test_failed_create_surfaces_on_the_tool_call_and_is_retried(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]
    fake.create_errors.append(RuntimeError("quota exceeded"))

    async def run() -> List[Dict[str, Any]]:
        await plugin.before_run_callback(invocation_context=MagicMock())
        first = await tool.run_async(args={"command": "echo 1"}, tool_context=MagicMock())
        second = await tool.run_async(args={"command": "echo 2"}, tool_context=MagicMock())
        return [first, second]

    first, second = asyncio.run(run())

    assert first == {"error": "quota exceeded", "exit_code": -1}
    assert second == {"result": "ok\n", "exit_code": 0}
    assert len(fake.create_calls) == 2
    assert len(fake.live) == 1


def test_create_with_a_lost_response_is_replayed_not_duplicated(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]
    fake.lost_create_responses = 1

    async def run() -> List[Dict[str, Any]]:
        first = await tool.run_async(args={"command": "echo 1"}, tool_context=MagicMock())
        second = await tool.run_async(args={"command": "echo 2"}, tool_context=MagicMock())
        return [first, second]

    first, second = asyncio.run(run())

    assert first["exit_code"] == -1 and "timed out" in first["error"]
    assert second == {"result": "ok\n", "exit_code": 0}
    first_call, retry = fake.create_calls
    assert retry["idempotency_key"] == first_call["idempotency_key"]
    assert len(fake.sandboxes) == 1


def test_close_deletes_the_sandbox_of_a_create_with_a_lost_response(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    fake.lost_create_responses = 1

    async def run() -> None:
        with pytest.raises(SandboxCreateRequestTimeoutError):
            await plugin.ensure_sandbox()
        await plugin.close()

    asyncio.run(run())

    first_call, replay = fake.create_calls
    assert replay["idempotency_key"] == first_call["idempotency_key"]
    assert replay["wait_seconds"] == 0
    assert len(fake.sandboxes) == 1
    assert fake.live == []


def test_sandbox_that_fails_to_start_is_deleted_and_retried_with_a_new_key(
    fake: FakeDaytona,
) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]
    fake.failed_starts = 1

    async def run() -> List[Dict[str, Any]]:
        first = await tool.run_async(args={"command": "echo 1"}, tool_context=MagicMock())
        second = await tool.run_async(args={"command": "echo 2"}, tool_context=MagicMock())
        return [first, second]

    first, second = asyncio.run(run())

    assert first["exit_code"] == -1 and "is error" in first["error"]
    assert second == {"result": "ok\n", "exit_code": 0}
    failed_id = next(iter(fake.sandboxes))
    assert fake.deleted == [failed_id]
    first_call, retry = fake.create_calls
    assert retry["idempotency_key"] != first_call["idempotency_key"]
    assert len(fake.live) == 1


@pytest.mark.parametrize("gone", ["not_found", "destroyed"])
def test_sandbox_deleted_by_its_lifecycle_is_replaced(fake: FakeDaytona, gone: str) -> None:
    plugin = DaytonaPlugin(api_key="k")
    _run_tool(plugin)
    first_id = next(iter(fake.sandboxes))
    fake.gone[first_id] = gone

    # A new event loop reattaches by id, finds the sandbox gone and creates another.
    assert _run_tool(plugin) == {"result": "ok\n", "exit_code": 0}

    assert fake.get_calls == [first_id]
    assert len(fake.create_calls) == 2
    # The replacement is reattached on the next loop.
    _run_tool(plugin)
    assert fake.get_calls[-1] != first_id


def test_lookup_errors_other_than_not_found_propagate(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    _run_tool(plugin)

    async def failing_get(sandbox_id: str, **kwargs: Any) -> MagicMock:
        raise RuntimeError("service unavailable")

    with patch.object(fake, "_get", failing_get):
        result = _run_tool(plugin)

    assert result == {"error": "service unavailable", "exit_code": -1}
    assert len(fake.create_calls) == 1


def test_cancelled_tool_call_does_not_cancel_creation_and_close_deletes(
    fake: FakeDaytona,
) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        call = asyncio.ensure_future(
            tool.run_async(args={"command": "echo"}, tool_context=MagicMock())
        )
        await asyncio.sleep(0.01)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        fake.create_gate.set()
        await plugin.close()

    asyncio.run(run())

    assert len(fake.sandboxes) == 1
    assert fake.live == []


def test_cancelling_one_call_does_not_fail_the_others(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    tool = plugin.get_tools()[1]

    async def run() -> Dict[str, Any]:
        fake.create_gate = asyncio.Event()
        calls = [
            asyncio.ensure_future(
                tool.run_async(args={"command": "echo"}, tool_context=MagicMock())
            )
            for _ in range(2)
        ]
        await asyncio.sleep(0.01)
        calls[0].cancel()
        fake.create_gate.set()
        return await calls[1]

    assert asyncio.run(run()) == {"result": "ok\n", "exit_code": 0}
    assert len(fake.create_calls) == 1


def test_close_during_creation_waits_and_deletes(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        await plugin.before_run_callback(invocation_context=MagicMock())
        await asyncio.sleep(0)
        closing = asyncio.ensure_future(plugin.close())
        await asyncio.sleep(0.01)
        fake.create_gate.set()
        await closing

    asyncio.run(run())

    assert len(fake.sandboxes) == 1
    assert fake.live == []
    fake.roots[0].close.assert_awaited_once_with()


def test_creation_finishing_after_a_timed_out_close_deletes_itself(fake: FakeDaytona) -> None:
    # ADK gives plugin.close() 5 seconds; a slower creation outlives it.
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        await plugin.before_run_callback(invocation_context=MagicMock())
        await asyncio.sleep(0)
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(plugin.close(), timeout=0.01)
        fake.create_gate.set()
        for _ in range(5):
            await asyncio.sleep(0)

    asyncio.run(run())

    assert len(fake.sandboxes) == 1
    assert fake.live == []


def test_creation_cancelled_by_loop_shutdown_deletes_what_it_created(
    fake: FakeDaytona,
) -> None:
    # asyncio.run() cancels a still-pending pre-warm when the program ends.
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        await plugin.before_run_callback(invocation_context=MagicMock())
        await asyncio.sleep(0)
        assert len(fake.sandboxes) == 1  # created, but the create call has not returned

    asyncio.run(run())

    first, replay = fake.create_calls
    assert replay["idempotency_key"] == first["idempotency_key"]
    assert replay["wait_seconds"] == 0
    assert len(fake.sandboxes) == 1
    assert fake.live == []
    fake.roots[0].close.assert_awaited_once_with()


def test_close_deletes_the_sandbox_and_closes_the_client(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        await plugin.ensure_sandbox()
        await plugin.close()
        with pytest.raises(RuntimeError, match="closed"):
            await plugin.ensure_sandbox()

    asyncio.run(run())

    assert fake.live == []
    assert len(fake.deleted) == 1
    fake.roots[0].close.assert_awaited_once_with()


def test_close_without_a_sandbox_makes_no_request(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    asyncio.run(plugin.close())

    assert fake.roots == []


def test_each_event_loop_gets_its_own_client_and_reattaches(fake: FakeDaytona) -> None:
    # ADK's synchronous Runner.run() runs each turn in a new event loop.
    plugin = DaytonaPlugin(api_key="k")

    _run_tool(plugin)
    _run_tool(plugin)

    assert len(fake.create_calls) == 1
    assert len(fake.roots) == 2
    assert fake.get_calls == [next(iter(fake.sandboxes))]


def test_destroy_sandbox_from_sync_code(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    _run_tool(plugin)

    plugin.destroy_sandbox()

    assert fake.live == []
    # A later tool call creates a new sandbox.
    _run_tool(plugin)
    assert len(fake.create_calls) == 2
    assert len(fake.live) == 1


def test_destroy_sandbox_logs_a_client_close_failure(
    fake: FakeDaytona, caplog: pytest.LogCaptureFixture
) -> None:
    plugin = DaytonaPlugin(api_key="k")
    _run_tool(plugin)
    # destroy_sandbox() runs on a new event loop, so it builds (and closes) a new client.
    fake.close_error = RuntimeError("close failed")

    plugin.destroy_sandbox()  # does not raise

    assert fake.live == []
    assert len(fake.roots) == 2
    fake.roots[-1].close.assert_awaited_once_with()
    assert "Error closing Daytona client: close failed" in caplog.text


def test_failed_delete_after_close_is_retried_by_the_waiting_close(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")
    delete = fake._delete
    attempts: List[str] = []

    async def flaky_delete(sandbox: Any, **kwargs: Any) -> None:
        attempts.append(sandbox if isinstance(sandbox, str) else sandbox.id)
        if len(attempts) == 1:
            raise RuntimeError("delete failed")
        await delete(sandbox, **kwargs)

    async def run() -> None:
        fake.create_gate = asyncio.Event()
        await plugin.before_run_callback(invocation_context=MagicMock())
        await asyncio.sleep(0)
        fake.roots[0].v2.delete.side_effect = flaky_delete
        closing = asyncio.ensure_future(plugin.close())
        await asyncio.sleep(0.01)
        fake.create_gate.set()
        await closing

    asyncio.run(run())

    assert len(attempts) == 2
    assert fake.live == []


def test_destroy_sandbox_refuses_a_running_event_loop(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        with pytest.raises(RuntimeError, match="await plugin.close"):
            plugin.destroy_sandbox()

    asyncio.run(run())


@pytest.mark.parametrize("operation", ["create", None])
def test_failed_sandbox_id_is_read_without_the_attribute(operation: Optional[str]) -> None:
    # daytona 2.13 and 2.14 have no `sandbox_id` attribute; the id is in the message.
    error = SandboxTerminalStateError("sbx_7-us-east-ash-1", "error", operation=operation)
    if hasattr(error, "sandbox_id"):
        del error.sandbox_id

    assert _terminal_sandbox_id(error) == "sbx_7-us-east-ash-1"


def test_failed_sandbox_without_an_id_is_not_deleted(fake: FakeDaytona) -> None:
    plugin = DaytonaPlugin(api_key="k")

    async def run() -> None:
        client = plugin._client_v2()
        await plugin._delete_failed(client, None)

    asyncio.run(run())

    assert fake.deleted == []
