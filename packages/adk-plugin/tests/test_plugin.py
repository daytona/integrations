"""Offline checks that DaytonaPlugin manages its sandbox through the Daytona v2 API."""

import asyncio
import typing
import warnings
from unittest.mock import DEFAULT, MagicMock, create_autospec, patch

import daytona
import pytest
from daytona.v2 import DISABLED, Sandbox

from daytona_adk import DaytonaPlugin

# The v2 client class is only reachable through the root client's `v2` property.
DaytonaV2 = typing.get_type_hints(daytona.Daytona.v2.fget)["return"]


def _refuse_in_event_loop(*args: typing.Any, **kwargs: typing.Any) -> typing.Any:
    # Like the real synchronous v2 client, which raises BridgeError when called
    # from a thread that runs an event loop.
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return DEFAULT
    raise AssertionError("synchronous Daytona client called from a running event loop")


def _client() -> MagicMock:
    # Spec'd on the real SDK classes: a call with a parameter the SDK does not
    # take, or a method it does not have, fails instead of passing.
    client = create_autospec(daytona.Daytona, instance=True)
    client.v2 = create_autospec(DaytonaV2, instance=True)
    client.v2.create.return_value = create_autospec(Sandbox, instance=True)
    for method in (client.v2.create, client.v2.delete, client.close):
        method.side_effect = _refuse_in_event_loop
    return client


def _make_plugin(client: MagicMock, **kwargs: typing.Any) -> DaytonaPlugin:
    with patch("daytona_adk.plugin.Daytona", return_value=client):
        return DaytonaPlugin(api_key="test-key", **kwargs)


def test_plugin_creates_and_deletes_its_sandbox_through_v2() -> None:
    client = _client()
    plugin = _make_plugin(client)

    client.v2.create.assert_called_once()
    plugin.destroy_sandbox()
    client.v2.delete.assert_called_once_with(client.v2.create.return_value)


def test_create_maps_options_and_default_lifecycle() -> None:
    client = _client()
    _make_plugin(
        client,
        sandbox_name="my-sandbox",
        env_vars={"A": "1"},
        labels={"team": "x"},
    )

    client.v2.create.assert_called_once_with(
        name="my-sandbox",
        env={"A": "1"},
        labels={"team": "x"},
        lifecycle_policy={
            "timeout_seconds": 86400,
            "on_timeout": "delete",
            "idle_expiry_seconds": 15 * 60,
            "on_idle_timeout": "delete",
        },
    )


def test_auto_stop_interval_and_max_lifetime() -> None:
    client = _client()
    _make_plugin(client, auto_stop_interval=30, max_lifetime_seconds=3600)

    assert client.v2.create.call_args.kwargs["lifecycle_policy"] == {
        "timeout_seconds": 3600,
        "on_timeout": "delete",
        "idle_expiry_seconds": 30 * 60,
        "on_idle_timeout": "delete",
    }


def test_auto_stop_interval_zero_disables_idle_timeout() -> None:
    client = _client()
    _make_plugin(client, auto_stop_interval=0)

    assert client.v2.create.call_args.kwargs["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "delete",
        "idle_expiry_seconds": DISABLED,
    }


def test_auto_delete_interval_is_deprecated_and_ignored() -> None:
    client = _client()
    with pytest.warns(DeprecationWarning, match="auto_delete_interval"):
        _make_plugin(client, auto_delete_interval=60)

    assert "auto_delete_interval" not in str(client.v2.create.call_args)


def test_no_warning_without_auto_delete_interval() -> None:
    client = _client()
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        _make_plugin(client)


@pytest.mark.parametrize(
    "kwargs",
    [{"auto_stop_interval": -1}, {"max_lifetime_seconds": 0}],
)
def test_invalid_lifecycle_options_are_refused_before_create(
    kwargs: typing.Dict[str, int],
) -> None:
    client = _client()
    with pytest.raises(ValueError):
        _make_plugin(client, **kwargs)
    client.v2.create.assert_not_called()


def test_close_deletes_the_sandbox_and_closes_the_client() -> None:
    client = _client()
    plugin = _make_plugin(client)

    asyncio.run(plugin.close())

    client.v2.delete.assert_called_once_with(client.v2.create.return_value)
    client.close.assert_called_once_with()
    assert plugin._sandbox is None


def test_plugin_works_inside_a_running_event_loop() -> None:
    client = _client()

    async def lifecycle() -> None:
        plugin = _make_plugin(client)
        await plugin.close()

    asyncio.run(lifecycle())

    client.v2.create.assert_called_once()
    client.v2.delete.assert_called_once_with(client.v2.create.return_value)
    client.close.assert_called_once_with()


def test_get_tools_share_the_sandbox_and_refuse_after_delete() -> None:
    client = _client()
    plugin = _make_plugin(client)

    tools = plugin.get_tools()
    assert len(tools) == 5
    assert all(getattr(tool, "sandbox") is client.v2.create.return_value for tool in tools)

    plugin.destroy_sandbox()
    with pytest.raises(RuntimeError, match="deleted"):
        plugin.get_tools()
