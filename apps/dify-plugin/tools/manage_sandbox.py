import asyncio
from collections.abc import Generator
from typing import Any

from daytona import (
    DaytonaConflictError,
    DaytonaConnectionError,
    DaytonaError,
    DaytonaTimeoutError,
)
from daytona.v2 import QueueTimeoutError, SandboxTerminalStateError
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

PENDING_START_POLL_SECONDS = 2
# The longest pause a throttled read's Retry-After is honored for.
MAX_RETRY_AFTER_SECONDS = 10


def is_transient(error: DaytonaError) -> bool:
    """A failed read worth repeating, by the rule the SDK's own waits follow: no answer, a
    429 other than an exhausted quota, or a 5xx other than 501."""
    if isinstance(error, (DaytonaConnectionError, DaytonaTimeoutError)):
        return True
    status = error.status_code or 0
    if status == 429:
        return error.code != "LIMIT_EXCEEDED"
    return status >= 500 and status != 501


def retry_after(error: DaytonaError) -> float:
    """The seconds Daytona asked to wait before the next request, or 0."""
    milliseconds = getattr(error, "retry_after_ms", None)
    if milliseconds is not None:
        return milliseconds / 1000
    return getattr(error, "retry_after_seconds", None) or 0


async def reread(sandbox: Any, deadline: Deadline) -> None:
    """Read the sandbox again, repeating a transient failure while the budget lasts.

    A throttled read waits as long as Daytona asks, up to a cap.
    """
    while True:
        pause = PENDING_START_POLL_SECONDS
        try:
            await asyncio.wait_for(sandbox.refresh_data(), deadline.left())
            return
        except TimeoutError as e:
            raise DaytonaTimeoutError("the sandbox could not be read in time") from e
        except DaytonaError as e:
            if not is_transient(e):
                raise
            pause = min(max(pause, retry_after(e)), MAX_RETRY_AFTER_SECONDS)
            if deadline.left() <= pause:
                raise DaytonaTimeoutError("the sandbox could not be read in time") from e
        await asyncio.sleep(pause)


async def settle(sandbox: Any, deadline: Deadline) -> None:
    """Let a start, stop or pause in progress (or one just made: reads can lag behind it)
    finish; Daytona refuses lifecycle actions in between.

    A start accepted without capacity waits on the server, and `start_pending` says so
    whatever `state` reads (`stopped` included).
    """
    followed = sandbox.start_pending
    try:
        while sandbox.start_pending or sandbox.state in TRANSITIONAL_STATES:
            if sandbox.state in ("stopped", "paused"):
                if deadline.left() <= PENDING_START_POLL_SECONDS:
                    raise DaytonaTimeoutError("the start is still pending")
                await asyncio.sleep(PENDING_START_POLL_SECONDS)
                await reread(sandbox, deadline)
            else:
                await sandbox.wait(until=["stopped", "paused", "started"], timeout=deadline.left())
    except QueueTimeoutError as e:
        raise queue_timeout(sandbox) from e
    except DaytonaTimeoutError as e:
        if not sandbox.start_pending:
            raise
        raise still_waiting(sandbox) from e
    if followed and sandbox.state != "started" and sandbox.last_error == "QUEUE_TIMEOUT":
        raise queue_timeout(sandbox)


def still_waiting(sandbox: Any) -> ValueError:
    return ValueError(
        f"Sandbox '{sandbox.id}' is still waiting for capacity to start. It starts when "
        "capacity frees up; action 'stop' cancels the start."
    )


def queue_timeout(sandbox: Any) -> ValueError:
    return ValueError(
        f"Daytona found no capacity for sandbox '{sandbox.id}' in time. It is "
        f"{sandbox.state} with its data kept; start or resume it again later."
    )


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
            # A stop cancels a start that waits for capacity, so it does not wait for it.
            cancels_start = action == "stop" and sandbox.start_pending
            if not cancels_start:
                await settle(sandbox, deadline)
            if sandbox.state == TARGET_STATES[action] and not cancels_start:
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
            try:
                await getattr(sandbox, action)(timeout=deadline.left())
            except QueueTimeoutError as e:
                raise queue_timeout(sandbox) from e
            except DaytonaTimeoutError as e:
                if not sandbox.start_pending:
                    raise
                raise still_waiting(sandbox) from e
            except DaytonaConflictError as e:
                # A refused start can mean that another one got there first: join it.
                if isinstance(e, SandboxTerminalStateError) or action not in ("start", "resume"):
                    raise
                try:
                    await reread(sandbox, deadline)
                except DaytonaTimeoutError:
                    raise e from None
                await settle(sandbox, deadline)
                if sandbox.state != "started":
                    raise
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
