"""Daytona failure translation and control-plane probing."""

import asyncio

from daytona import (
    DaytonaAuthenticationError,
    DaytonaConnectionError,
    DaytonaError,
    DaytonaForbiddenError,
    DaytonaGoneError,
    DaytonaNotFoundError,
    DaytonaTimeoutError,
)
from daytona.v2 import (
    AsyncSandbox,
    FileAccessDeniedError,
    ImageNotFoundError,
    ProcessNotFoundError,
    ProtectedProcessError,
    QueueTimeoutError,
    SandboxTerminalStateError,
    SessionEndedError,
    SessionNotFoundError,
)
from daytona.v2 import FileNotFoundError as DaytonaFileNotFoundError

GONE_STATES = ("destroying", "destroyed")
RESTARTABLE_STATES = ("stopping", "stopped", "pausing", "paused")
# A state read can lag behind a transition that just happened (a sandbox resumed a moment
# ago can still read `paused` or `starting`, verified live), so a stopped verdict is only
# reached when a second read, this many seconds later, agrees.
CONFIRM_DELAY_SECONDS = 2.0

# These subclass not-found/gone/forbidden but say nothing about the sandbox or the credentials.
_RETRYABLE_SUBCLASSES = (
    DaytonaFileNotFoundError,
    FileAccessDeniedError,
    ImageNotFoundError,
    ProcessNotFoundError,
    ProtectedProcessError,
    SessionEndedError,
    SessionNotFoundError,
)


class DaytonaSandboxError(Exception):
    """A sandbox operation failed in a way the model may be able to react to."""


class DaytonaSandboxTerminalError(DaytonaSandboxError):
    """The sandbox is gone or unusable; retrying a tool call cannot fix it."""


class DaytonaSandboxAuthError(DaytonaSandboxTerminalError):
    """Daytona rejected the credentials."""


def is_transient(error: DaytonaError) -> bool:
    """A failed read worth repeating, by the rule the SDK's own waits follow: no answer, a 429
    other than an exhausted quota, or a 5xx other than 501."""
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
        return float(milliseconds) / 1000
    return float(getattr(error, "retry_after_seconds", None) or 0)


def map_error(error: DaytonaError, action: str) -> DaytonaSandboxError:
    if isinstance(error, _RETRYABLE_SUBCLASSES):
        return DaytonaSandboxError(f"Failed {action}: {error}")
    if isinstance(error, (DaytonaAuthenticationError, DaytonaForbiddenError)):
        return DaytonaSandboxAuthError(f"Daytona rejected the credentials while {action}: {error}")
    if isinstance(error, (DaytonaNotFoundError, DaytonaGoneError)):
        return DaytonaSandboxTerminalError(
            f"The sandbox is gone (it may have been deleted) while {action}: {error}"
        )
    if isinstance(error, QueueTimeoutError):
        return DaytonaSandboxTerminalError(
            f"Daytona found no capacity in time while {action}; try again later: {error}"
        )
    if isinstance(error, SandboxTerminalStateError):
        return DaytonaSandboxTerminalError(f"The sandbox is unusable while {action}: {error}")
    return DaytonaSandboxError(f"Failed {action}: {error}")


async def operation_error(
    sandbox: AsyncSandbox, error: DaytonaError, action: str
) -> DaytonaSandboxError:
    """Probe ambiguous SDK failures only; an inconclusive probe preserves the original error."""
    mapped = map_error(error, action)
    if type(mapped) is not DaytonaSandboxError or isinstance(error, _RETRYABLE_SUBCLASSES):
        return mapped
    for attempt in range(2):
        if attempt:
            await asyncio.sleep(CONFIRM_DELAY_SECONDS)
        try:
            await sandbox.refresh_data()
        except DaytonaNotFoundError:
            return DaytonaSandboxTerminalError(f"The sandbox is gone while {action}: {error}")
        except (DaytonaAuthenticationError, DaytonaForbiddenError) as probe_error:
            return map_error(probe_error, action)
        except DaytonaError:
            return mapped
        # Final states cannot be a lagging read; they decide at once.
        if sandbox.state in GONE_STATES:
            return DaytonaSandboxTerminalError(f"The sandbox is gone while {action}: {error}")
        if sandbox.state == "error":
            return DaytonaSandboxTerminalError(f"The sandbox failed while {action}: {error}")
        if sandbox.state not in RESTARTABLE_STATES:
            return mapped
    return DaytonaSandboxTerminalError(
        f"The sandbox stopped while {action}; attach again to restart it: {error}"
    )
