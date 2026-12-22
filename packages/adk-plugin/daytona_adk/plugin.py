"""Daytona Plugin for Google ADK.

This plugin provides tools for code execution in Daytona sandboxed environments,
with lifecycle hooks for monitoring and customization.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import uuid
import warnings
from typing import TYPE_CHECKING, Any, Dict, Optional

from google.adk.agents.base_agent import BaseAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.plugins import BasePlugin
from google.adk.tools import BaseTool, ToolContext
from google.genai import types

from daytona import AsyncDaytona, DaytonaConfig, DaytonaNotFoundError
from daytona.v2 import (
    DISABLED,
    AsyncSandbox,
    LifecyclePolicyOptions,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

from daytona_adk.tools import (
    ExecuteCodeTool,
    ExecuteCommandTool,
    UploadFileTool,
    ReadFileTool,
    StartLongRunningCommandTool,
)

if TYPE_CHECKING:
    from daytona.v2.daytona import AsyncDaytona as AsyncDaytonaV2
    from google.adk.agents.invocation_context import InvocationContext

logger = logging.getLogger(__name__)

DEFAULT_AUTO_STOP_INTERVAL = 15
DEFAULT_MAX_LIFETIME_SECONDS = 86400


def _terminal_sandbox_id(error: SandboxTerminalStateError) -> Optional[str]:
    """The id of the sandbox that failed to start.

    ``sandbox_id`` is an attribute from daytona 2.15; 2.13 and 2.14 only put the
    id in the message ("sandbox <id> is error", "sandbox <id> reached ...").
    """
    sandbox_id = getattr(error, "sandbox_id", None)
    if isinstance(sandbox_id, str) and sandbox_id:
        return sandbox_id
    match = re.search(r"\bsandbox (\S+) (?:is|reached) ", str(error))
    return match.group(1) if match else None


class DaytonaPlugin(BasePlugin):
    """Plugin for code execution in Daytona development environments.

    Provides tools and lifecycle hooks for ADK agents:
    - Execute Python, TypeScript, and JavaScript code
    - Run shell commands and scripts
    - Upload and read files
    - Start and manage long-running processes

    The constructor only stores the options. The sandbox (Daytona v2 API) is
    created in the background when a run starts (``before_run_callback``), so it
    boots while the model answers, or on the first tool call if the plugin is not
    registered with the runner. All tools share it. It is deleted by ``close()``
    (the runner calls it on exit), after ``auto_stop_interval`` minutes without
    activity, or ``max_lifetime_seconds`` after creation, whichever comes first.

    Args:
        api_key: Optional API key for Daytona authentication.
        plugin_name: Name identifier for this plugin instance.
        sandbox_name: Optional name for the sandbox.
        env_vars: Optional environment variables for the sandbox.
        labels: Optional custom labels for the sandbox.
        auto_stop_interval: Minutes without activity after which the sandbox is
            deleted. Defaults to 15. 0 disables the idle timeout.
        auto_delete_interval: Deprecated and ignored. Daytona v2 deletes the
            sandbox instead of stopping it, so there is no retention period after a
            stop. Use ``max_lifetime_seconds`` to bound the sandbox's lifetime.
        max_lifetime_seconds: Seconds after creation when the sandbox is deleted
            regardless of activity. Defaults to 86400 (24 hours). Daytona always
            applies a lifetime (300 seconds when none is set).
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        plugin_name: str = "daytona_plugin",
        sandbox_name: Optional[str] = None,
        env_vars: Optional[Dict[str, str]] = None,
        labels: Optional[Dict[str, str]] = None,
        auto_stop_interval: Optional[int] = None,
        auto_delete_interval: Optional[int] = None,
        max_lifetime_seconds: int = DEFAULT_MAX_LIFETIME_SECONDS,
    ):
        super().__init__(name=plugin_name)

        if auto_delete_interval is not None:
            warnings.warn(
                "auto_delete_interval is ignored: Daytona v2 deletes the sandbox "
                "instead of stopping it. Use max_lifetime_seconds to bound its "
                "lifetime. auto_delete_interval will be removed in a future release.",
                # Not DeprecationWarning: Python hides that outside __main__, and
                # the setting no longer has any effect.
                FutureWarning,
                stacklevel=2,
            )
        if auto_stop_interval is None:
            auto_stop_interval = DEFAULT_AUTO_STOP_INTERVAL
        if auto_stop_interval < 0:
            raise ValueError("auto_stop_interval must be >= 0 (0 disables the idle timeout)")
        if max_lifetime_seconds < 1:
            raise ValueError("max_lifetime_seconds must be >= 1")

        lifecycle_policy: LifecyclePolicyOptions = {
            "timeout_seconds": max_lifetime_seconds,
            "on_timeout": "delete",
        }
        if auto_stop_interval:
            lifecycle_policy["idle_expiry_seconds"] = auto_stop_interval * 60
            lifecycle_policy["on_idle_timeout"] = "delete"
        else:
            # DISABLED also drops an idle timeout inherited from the project defaults.
            lifecycle_policy["idle_expiry_seconds"] = DISABLED

        self._api_key = api_key
        self._create_options: Dict[str, Any] = {
            "name": sandbox_name,
            "env": env_vars,
            "labels": labels,
            "lifecycle_policy": lifecycle_policy,
        }
        self._client: Optional[AsyncDaytona] = None
        self._client_loop: Optional[asyncio.AbstractEventLoop] = None
        self._sandbox: Optional[AsyncSandbox] = None
        self._sandbox_id: Optional[str] = None
        # The key of a create whose outcome is unknown (request timeout, lost connection).
        self._pending_create_key: Optional[str] = None
        self._setup_task: Optional[asyncio.Task[AsyncSandbox]] = None
        self._setup_loop: Optional[asyncio.AbstractEventLoop] = None
        self._closed = False

    def get_tools(self) -> list[BaseTool]:
        """Get all Daytona tools, sharing this plugin's sandbox."""
        return [
            ExecuteCodeTool(self),
            ExecuteCommandTool(self),
            UploadFileTool(self),
            ReadFileTool(self),
            StartLongRunningCommandTool(self),
        ]

    async def ensure_sandbox(self) -> AsyncSandbox:
        """Return the plugin's sandbox, creating it (once) if needed."""
        if self._closed:
            raise RuntimeError("DaytonaPlugin is closed; create a new DaytonaPlugin.")
        if self._sandbox is not None and self._client_loop is asyncio.get_running_loop():
            return self._sandbox
        # Shielded: a cancelled tool call must not cancel the creation other
        # calls share; a creation that finishes after close() deletes itself.
        return await asyncio.shield(self._start_setup())

    def _start_setup(self) -> asyncio.Task[AsyncSandbox]:
        """The one task that creates (or reattaches) the sandbox on this event loop."""
        loop = asyncio.get_running_loop()
        task = self._setup_task
        if (
            task is None
            or self._setup_loop is not loop
            or (task.done() and (task.cancelled() or task.exception() is not None))
        ):
            task = loop.create_task(self._setup())
            task.add_done_callback(self._log_setup_failure)
            self._setup_task, self._setup_loop = task, loop
        return task

    def _log_setup_failure(self, task: asyncio.Task[AsyncSandbox]) -> None:
        # Retrieves the error so an unawaited pre-warm failure is logged, not
        # reported as "never retrieved". The next tool call retries and raises it.
        if not task.cancelled() and task.exception() is not None and not self._closed:
            logger.warning(f"Daytona sandbox creation failed: {task.exception()}")

    def _client_v2(self) -> AsyncDaytonaV2:
        """The v2 client for the running event loop.

        A client and its sandbox handles only work on the event loop that built
        them, and ADK's synchronous ``Runner.run()`` runs each turn in a new loop,
        so a new loop gets a new client (the old loop is gone and so are its
        connections).
        """
        loop = asyncio.get_running_loop()
        if self._client is None or self._client_loop is not loop:
            self._client = AsyncDaytona(DaytonaConfig(api_key=self._api_key))
            self._client_loop = loop
            self._sandbox = None
        return self._client.v2

    async def _setup(self) -> AsyncSandbox:
        client = self._client_v2()
        if self._sandbox is not None:
            return self._sandbox
        sandbox = await self._reattach(client) if self._sandbox_id is not None else None
        if sandbox is None:
            sandbox = await self._create(client)
        self._sandbox = sandbox
        return sandbox

    async def _reattach(self, client: AsyncDaytonaV2) -> Optional[AsyncSandbox]:
        """The sandbox by id, or ``None`` once its idle timeout or lifetime deleted it."""
        assert self._sandbox_id is not None
        try:
            sandbox = await client.get(self._sandbox_id)
        except DaytonaNotFoundError:
            sandbox = None
        if sandbox is not None and sandbox.state not in ("destroying", "destroyed"):
            return sandbox
        logger.warning(f"Daytona sandbox {self._sandbox_id} was deleted; creating a new one.")
        self._sandbox_id = None
        return None

    async def _create(self, client: AsyncDaytonaV2) -> AsyncSandbox:
        # A fresh key per attempt (a failed sandbox keeps its key and would block a
        # retry), except after a create whose outcome is unknown: replaying its key
        # returns the sandbox it may have created instead of a second one.
        key = self._pending_create_key or uuid.uuid4().hex
        self._pending_create_key = None
        try:
            sandbox = await client.create(**self._create_options, idempotency_key=key)
        except asyncio.CancelledError:
            # Only the event loop shutting down cancels this task (callers
            # await it shielded): clean up and release the client with it.
            await self._delete_abandoned(client, key)
            await self._close_client_logged()
            raise
        except (SandboxCreateRequestTimeoutError, SandboxCreateConnectionError):
            # The server may have created the sandbox: the next attempt replays the
            # key, and close() deletes what it finds.
            self._pending_create_key = key
            raise
        except SandboxTerminalStateError as e:
            await self._delete_failed(client, _terminal_sandbox_id(e))
            raise
        logger.debug(f"Daytona sandbox created: {sandbox.id}")
        # Recorded first: if the delete below fails, a close() still waiting retries it.
        self._sandbox_id = sandbox.id
        if self._closed:
            await client.delete(sandbox)
            self._sandbox_id = None
            raise RuntimeError("DaytonaPlugin was closed while its sandbox was being created.")
        return sandbox

    async def _delete_failed(self, client: AsyncDaytonaV2, sandbox_id: Optional[str]) -> None:
        """Delete a sandbox that failed to start (it is not deleted on its own)."""
        if sandbox_id is None:
            logger.warning("A sandbox failed to start, and its id is unknown; it was not deleted.")
            return
        try:
            await client.delete(sandbox_id)
            logger.info(f"Deleted a sandbox that failed to start: {sandbox_id}")
        except Exception as e:
            logger.warning(f"Could not delete the failed sandbox {sandbox_id}: {e}")

    async def _delete_abandoned(self, client: AsyncDaytonaV2, key: str) -> None:
        """Delete the sandbox an interrupted create may have left behind."""
        try:
            sandbox = await client.create(
                **self._create_options, idempotency_key=key, wait_seconds=0
            )
        except SandboxTerminalStateError as e:
            await self._delete_failed(client, _terminal_sandbox_id(e))
            return
        except Exception as e:
            logger.warning(f"Could not clean up after an interrupted sandbox creation: {e}")
            return
        try:
            await client.delete(sandbox)
            logger.info(f"Deleted the sandbox of an interrupted creation: {sandbox.id}")
        except Exception as e:
            logger.warning(f"Could not clean up after an interrupted sandbox creation: {e}")

    async def _delete_sandbox(self) -> None:
        task = self._setup_task
        if task is not None and not task.done() and self._setup_loop is asyncio.get_running_loop():
            with contextlib.suppress(Exception):
                await asyncio.shield(task)
        self._setup_task = None
        if self._sandbox_id is None:
            key, self._pending_create_key = self._pending_create_key, None
            if key is not None:
                await self._delete_abandoned(self._client_v2(), key)
            return
        logger.info("Deleting Daytona sandbox...")
        client = self._client_v2()
        await client.delete(self._sandbox if self._sandbox is not None else self._sandbox_id)
        self._sandbox = None
        self._sandbox_id = None
        logger.info("Daytona sandbox deleted.")

    async def _close_client(self) -> None:
        client, self._client = self._client, None
        if client is not None and self._client_loop is asyncio.get_running_loop():
            await client.close()

    async def _close_client_logged(self) -> None:
        try:
            await self._close_client()
        except Exception as e:
            logger.error(f"Error closing Daytona client: {e}")

    async def before_run_callback(
        self, *, invocation_context: InvocationContext
    ) -> Optional[types.Content]:
        """Start creating the sandbox in the background when a run starts."""
        if not self._closed:
            self._start_setup()
        return None

    async def before_agent_callback(
        self,
        *,
        agent: BaseAgent,
        callback_context: CallbackContext,
    ) -> Optional[types.Content]:
        """Called before the agent starts processing."""
        return None

    async def after_agent_callback(
        self,
        *,
        agent: BaseAgent,
        callback_context: CallbackContext,
    ) -> Optional[types.Content]:
        """Called after the agent finishes processing."""
        return None

    async def before_tool_callback(
        self,
        *,
        tool: BaseTool,
        tool_args: Dict[str, Any],
        tool_context: ToolContext,
    ) -> Optional[Dict[str, Any]]:
        """Called before a tool is executed."""
        logger.debug(f"Before tool: {tool.name}")
        return None

    async def after_tool_callback(
        self,
        *,
        tool: BaseTool,
        tool_args: Dict[str, Any],
        tool_context: ToolContext,
        result: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """Called after a tool is executed."""
        logger.debug(f"After tool: {tool.name}")
        if "error" in result:
            logger.warning(f"Tool {tool.name} returned error: {result['error']}")
        return None

    async def on_tool_error_callback(
        self,
        *,
        tool: BaseTool,
        tool_args: Dict[str, Any],
        tool_context: ToolContext,
        error: Exception,
    ) -> Optional[Dict[str, Any]]:
        """Called when a tool raises an uncaught exception."""
        logger.error(f"Tool {tool.name} raised uncaught exception: {error}")
        return None

    def destroy_sandbox(self) -> None:
        """Delete the sandbox from synchronous code; a later tool call creates a new one.

        Raises ``RuntimeError`` when called from a running event loop: use
        ``await plugin.close()`` there.
        """
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            pass
        else:
            raise RuntimeError(
                "destroy_sandbox() cannot run inside an event loop; use `await plugin.close()`."
            )

        async def destroy() -> None:
            try:
                await self._delete_sandbox()
            except Exception as e:
                logger.error(f"Error deleting Daytona sandbox: {e}")
            await self._close_client_logged()

        asyncio.run(destroy())

    async def close(self) -> None:
        """Delete the sandbox (waiting for a pending creation) and close the Daytona client."""
        self._closed = True
        try:
            await self._delete_sandbox()
        except Exception as e:
            logger.error(f"Error deleting Daytona sandbox: {e}")
        await self._close_client_logged()
