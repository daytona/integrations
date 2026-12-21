from collections.abc import Generator
from typing import Any

from dify_plugin import Tool
from dify_plugin.entities.tool import ToolInvokeMessage

from _client import Deadline, get_sandbox, run

ACTIONS = ("start", "stop", "pause", "resume")

# The state each action leaves the sandbox in; an action on a sandbox already there is a
# no-op.
TARGET_STATES = {"start": "started", "stop": "stopped", "pause": "paused", "resume": "started"}

# Daytona refuses lifecycle actions while a sandbox is in one of these states.
TRANSITIONAL_STATES = ("queued", "creating", "starting", "stopping", "pausing")

# One budget for the whole call (settling a transition, then the action): Dify gives a
# tool call 180 seconds.
LIFECYCLE_TIMEOUT_SECONDS = 150


class ManageSandboxTool(Tool):
    def _invoke(self, tool_parameters: dict[str, Any]) -> Generator[ToolInvokeMessage]:
        sandbox_id = tool_parameters.get("sandbox_id")
        if not sandbox_id:
            raise ValueError("sandbox_id is required")

        action = tool_parameters.get("action")
        if not action:
            raise ValueError("action is required")
        if action == "archive":
            # Workflows saved with plugin 0.1.0 or earlier can still send it.
            raise ValueError(
                "The archive action is no longer available: the Daytona v2 API has no "
                "archived state. Use 'stop' to keep the sandbox's disk while it is not "
                "running, or 'pause' to also keep its memory and processes."
            )
        if action not in ACTIONS:
            raise ValueError(
                f"Invalid action: '{action}'. Must be one of: {', '.join(ACTIONS)}."
            )

        async def manage(daytona: Any) -> str:
            deadline = Deadline(LIFECYCLE_TIMEOUT_SECONDS)
            sandbox = await get_sandbox(daytona, sandbox_id)
            if sandbox.state in TRANSITIONAL_STATES:
                # Let a start, stop or pause in progress (or one just made: reads can lag
                # behind it) settle first; Daytona refuses lifecycle actions in between.
                await sandbox.wait(
                    until=["stopped", "paused", "started"], timeout=deadline.left()
                )
            if sandbox.state == TARGET_STATES[action]:
                return sandbox.state
            if action != "start" and sandbox.persistent is False:
                raise ValueError(
                    f"Sandbox '{sandbox_id}' is not persistent, so it cannot be stopped, "
                    "paused or resumed. Sandboxes made by create_sandbox are persistent."
                )
            if action == "resume" and sandbox.state != "paused":
                raise ValueError(
                    f"Sandbox '{sandbox_id}' is {sandbox.state}, not paused: use 'start' to "
                    "start it."
                )
            # start discards the memory of a paused sandbox; resume keeps it.
            await getattr(sandbox, action)(timeout=deadline.left())
            return sandbox.state

        state = run(self.runtime.credentials, manage)

        yield self.create_json_message({
            "success": True,
            "sandbox_id": sandbox_id,
            "action": action,
            "state": state,
        })
        yield self.create_text_message(
            f"Sandbox '{sandbox_id}' {action} completed. Current state: {state}."
        )
