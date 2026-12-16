"""Daytona Plugin for Google ADK.

This plugin provides tools for code execution in Daytona sandboxed environments,
with lifecycle hooks for monitoring and customization.
"""

import asyncio
import logging
import warnings
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, Optional, TypeVar

from google.adk.agents.base_agent import BaseAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.plugins import BasePlugin
from google.adk.tools import BaseTool, ToolContext
from google.genai import types

from daytona import Daytona, DaytonaConfig
from daytona.v2 import DISABLED, LifecyclePolicyOptions, Sandbox

from daytona_adk.tools import (
    ExecuteCodeTool,
    ExecuteCommandTool,
    UploadFileTool,
    ReadFileTool,
    StartLongRunningCommandTool,
)

logger = logging.getLogger(__name__)

T = TypeVar("T")

DEFAULT_AUTO_STOP_INTERVAL = 15
DEFAULT_MAX_LIFETIME_SECONDS = 86400


def _call_blocking(fn: Callable[[], T]) -> T:
    """Run a synchronous Daytona call, in a worker thread if this thread runs an event loop.

    The synchronous v2 client refuses calls from a thread that runs an event loop.
    """
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return fn()
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(fn).result()


class DaytonaPlugin(BasePlugin):
    """Plugin for code execution in Daytona development environments.

    Provides tools and lifecycle hooks for ADK agents:
    - Execute Python, TypeScript, and JavaScript code
    - Run shell commands and scripts
    - Upload and read files
    - Start and manage long-running processes

    The sandbox is created once during plugin initialization (on the Daytona v2
    API) and shared across all tools for efficiency and state persistence. It is
    deleted by ``close()`` / ``destroy_sandbox()``, after ``auto_stop_interval``
    minutes without activity, or ``max_lifetime_seconds`` after creation,
    whichever comes first.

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
                DeprecationWarning,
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

        self._daytona = Daytona(DaytonaConfig(api_key=api_key))
        sandbox = _call_blocking(
            lambda: self._daytona.v2.create(
                name=sandbox_name,
                env=env_vars,
                labels=labels,
                lifecycle_policy=lifecycle_policy,
            )
        )
        self._sandbox: Optional[Sandbox] = sandbox
        logger.debug(f"Daytona sandbox created: {sandbox.id}")

    def get_tools(self) -> list[BaseTool]:
        """Get all Daytona tools with shared sandbox instance."""
        sandbox = self._sandbox
        if sandbox is None:
            raise RuntimeError("The Daytona sandbox has been deleted; create a new DaytonaPlugin.")
        return [
            ExecuteCodeTool(sandbox),
            ExecuteCommandTool(sandbox),
            UploadFileTool(sandbox),
            ReadFileTool(sandbox),
            StartLongRunningCommandTool(sandbox),
        ]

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
        """Destroy the Daytona sandbox."""
        if self._sandbox:
            try:
                logger.info("Deleting Daytona sandbox...")
                sandbox = self._sandbox
                _call_blocking(lambda: self._daytona.v2.delete(sandbox))
                self._sandbox = None
                logger.info("Daytona sandbox deleted.")
            except Exception as e:
                logger.error(f"Error deleting Daytona sandbox: {e}")

    async def close(self) -> None:
        """Delete the Daytona sandbox and close the Daytona client."""
        await asyncio.to_thread(self.destroy_sandbox)
        try:
            await asyncio.to_thread(self._daytona.close)
        except Exception as e:
            logger.error(f"Error closing Daytona client: {e}")
