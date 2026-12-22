"""Creating Daytona sandboxes without leaking any: retries, and cleanup when a create is cancelled or
fails after Daytona may already have made the sandbox.

Every create names its sandbox, and a named create is idempotent: Daytona derives its idempotency key
from the name, so the same create sent again returns the sandbox the first one made (or makes it, if
the first never arrived). A create whose answer was lost is therefore sent again, and a create that
failed or was cancelled is reclaimed by sending it once more without waiting and deleting what comes
back. A cancelled caller gets its ``CancelledError`` at once, while the create it started finishes and
its sandbox is deleted.
"""

from __future__ import annotations

import asyncio
import logging
import weakref
from collections.abc import Callable, Coroutine, Hashable, Mapping
from dataclasses import dataclass
from typing import Any

from daytona import (
    DaytonaAuthenticationError,
    DaytonaBadRequestError,
    DaytonaConflictError,
    DaytonaForbiddenError,
    DaytonaNotFoundError,
    DaytonaUnprocessableEntityError,
)
from daytona.v2 import (
    LimitExceededError,
    RateLimitError,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

logger = logging.getLogger(__name__)

_reapers: set[asyncio.Future[Any]] = set()
# The API refused the request itself, so no sandbox exists to clean up. A full organization
# (LIMIT_EXCEEDED) frees up only when other sandboxes end, so it is not retried here either.
_REJECTED = (
    DaytonaAuthenticationError,
    DaytonaForbiddenError,
    DaytonaBadRequestError,
    DaytonaUnprocessableEntityError,
    LimitExceededError,
)
# The create may have arrived and made the sandbox; sending it again returns that sandbox.
_ANSWER_LOST = (SandboxCreateRequestTimeoutError, SandboxCreateConnectionError)
_GONE_STATES = ("destroying", "destroyed")


@dataclass
class _Client:
    sdk: Any
    closed: bool = False
    keeper: asyncio.Task[None] | None = None

    async def close(self) -> None:
        if not self.closed:
            self.closed = True
            await self.sdk.close()


# Clients live as long as their event loop, not as long as the provider that asked for one: AgentEnv
# builds a throwaway provider per step. Keeper tasks are held here so none is collected while pending.
_shared: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[Hashable, _Client]] = (
    weakref.WeakKeyDictionary()
)
_keepers: set[asyncio.Task[None]] = set()


class Clients:
    """One SDK client per event loop and ``key`` (the provider's settings), shared by every provider
    instance, as an ``AsyncDaytona`` holds an HTTP session bound to its loop.

    AgentEnv seldom closes a sandbox provider, so each client is also closed when its loop shuts down:
    a keeper task waits forever and closes the client in its ``finally``, which runs when
    ``asyncio.run`` cancels the tasks still pending at its end.
    """

    def __init__(self, factory: Callable[[], Any], *, key: Hashable = None):
        self._factory = factory
        self._key = key

    def current(self) -> Any:
        loop = asyncio.get_running_loop()
        clients = _shared.setdefault(loop, {})
        if self._key not in clients:
            client = clients[self._key] = _Client(self._factory())
            client.keeper = loop.create_task(_close_at_shutdown(client, self._key))
            _keepers.add(client.keeper)
            client.keeper.add_done_callback(_keepers.discard)
        return clients[self._key].sdk

    async def close(self) -> None:
        loop = asyncio.get_running_loop()
        client = _shared.get(loop, {}).get(self._key)
        if client is not None:
            _forget(loop, self._key, client)
            if client.keeper is not None:
                client.keeper.cancel()
                await asyncio.gather(client.keeper, return_exceptions=True)
            await client.close()


def _forget(loop: asyncio.AbstractEventLoop, key: Hashable, client: _Client) -> None:
    """Drop ``client`` from the registry. The loop's entry goes with its last client: the client's keeper task
    refers to the loop, so an entry left behind would keep a finished loop alive."""
    clients = _shared.get(loop)
    if clients is not None and clients.get(key) is client:
        del clients[key]
        if not clients:
            del _shared[loop]


async def _close_at_shutdown(client: _Client, key: Hashable) -> None:
    try:
        await asyncio.Event().wait()
    finally:
        _forget(asyncio.get_running_loop(), key, client)
        await client.close()


@dataclass(frozen=True)
class Retry:
    """How creates are retried and how hard cleanup tries."""

    attempts: int
    base_delay: float
    reclaim_attempts: int
    reclaim_delay: float


async def being_destroyed(raw: Any) -> bool:
    """Whether Daytona is already deleting ``raw``, or has. A delete answered 409 means "done" only then: any
    state change in progress answers 409."""
    try:
        await raw.refresh_data()
    except DaytonaNotFoundError:
        return True
    except (
        Exception
    ):  # noqa: BLE001 - unknown counts as "not yet", which only costs another attempt
        return False
    return str(raw.state) in _GONE_STATES


async def delete_sandbox(raw: Any, name: str, retry: Retry) -> bool:
    """Delete ``raw``, retrying through brief API failures and other state changes in progress; whether it is
    gone or being deleted."""
    for attempt in range(retry.reclaim_attempts):
        try:
            await raw.delete()
            return True
        except DaytonaNotFoundError:
            return True
        except DaytonaConflictError as exc:
            if await being_destroyed(raw):
                return True
            logger.warning(
                "Deleting Daytona sandbox %s waits out another change (attempt %s): %s",
                name,
                attempt + 1,
                exc,
            )
        except (
            Exception
        ) as exc:  # noqa: BLE001 - retried, then reported; its lifetime is the backstop
            logger.warning(
                "Deleting Daytona sandbox %s failed (attempt %s): %s", name, attempt + 1, exc
            )
        if attempt + 1 < retry.reclaim_attempts:
            await asyncio.sleep(retry.reclaim_delay * 2**attempt)
    logger.error(
        "Daytona sandbox %s could not be deleted and runs until its lifetime ends; delete it by name",
        name,
    )
    return False


async def delete_by_id(client: Any, sandbox_id: str, name: str, retry: Retry) -> None:
    """Delete the sandbox ``sandbox_id`` (a failed create's), unless it is gone already. A lookup that keeps
    failing is reported, not raised: the caller's own error matters more, and the lifetime ends it.
    """
    for attempt in range(retry.reclaim_attempts):
        try:
            raw = await client.v2.get(sandbox_id)
        except DaytonaNotFoundError:
            return
        except Exception as exc:  # noqa: BLE001 - retried, then reported
            logger.warning(
                "Looking up Daytona sandbox %s (%s) failed (attempt %s): %s",
                name,
                sandbox_id,
                attempt + 1,
                exc,
            )
            if attempt + 1 < retry.reclaim_attempts:
                await asyncio.sleep(retry.reclaim_delay * 2**attempt)
            continue
        if str(raw.state) not in _GONE_STATES:
            await delete_sandbox(raw, name, retry)
        return
    logger.error(
        "Daytona sandbox %s (%s) may be left running until its lifetime ends; delete it by id",
        name,
        sandbox_id,
    )


async def reclaim(client: Any, image: str, kwargs: Mapping[str, Any], retry: Retry) -> None:
    """Delete the sandbox a create that did not complete may have made: the same create, sent again without
    waiting, returns it (or makes it, if the first never arrived), and it is deleted. Logged by name if that
    can't be confirmed."""
    name = str(kwargs["name"])
    for attempt in range(retry.reclaim_attempts):
        try:
            raw = await client.v2.create(image, **{**kwargs, "wait_seconds": 0})
        except SandboxTerminalStateError as exc:
            await delete_by_id(client, exc.sandbox_id, name, retry)
            return
        except _REJECTED as exc:
            # Refused now, so the first create was refused too, or its sandbox is gone already.
            logger.info("Reclaiming Daytona sandbox %s: the create is refused (%s)", name, exc)
            return
        except (
            Exception
        ) as exc:  # noqa: BLE001 - retried, then reported; never masks the caller's error
            logger.warning(
                "Reclaiming Daytona sandbox %s failed (attempt %s): %s", name, attempt + 1, exc
            )
            if attempt + 1 < retry.reclaim_attempts:
                await asyncio.sleep(retry.reclaim_delay * 2**attempt)
            continue
        if await delete_sandbox(raw, name, retry):
            logger.info("Deleted Daytona sandbox %s, made by a create that did not complete", name)
        return
    logger.error(
        "A Daytona sandbox named %s may be left running until its lifetime ends; delete it by name",
        name,
    )


def _spawn(cleanup: Coroutine[Any, Any, object]) -> None:
    """Run ``cleanup`` on its own, held until it is done: its caller is being cancelled."""
    reaper = asyncio.ensure_future(cleanup)
    _reapers.add(reaper)
    reaper.add_done_callback(_reapers.discard)


def _reap_when_done(
    client: Any, task: asyncio.Future[Any], image: str, kwargs: Mapping[str, Any], retry: Retry
) -> None:
    """Once ``task``, a create nothing awaits anymore, settles, delete the sandbox it made."""

    def reap(done: asyncio.Future[Any]) -> None:
        cleanup: Coroutine[Any, Any, object]
        if done.cancelled() or done.exception() is not None:
            cleanup = reclaim(client, image, kwargs, retry)
        else:
            cleanup = delete_sandbox(done.result(), str(kwargs["name"]), retry)
        _spawn(cleanup)

    task.add_done_callback(reap)


async def create(client: Any, image: str, kwargs: Mapping[str, Any], *, retry: Retry) -> Any:
    """``client.v2.create(image, **kwargs)``: sent again when its answer was lost or Daytona is still busy
    after the SDK's own retries, and leaving no sandbox behind when it fails."""
    for attempt in range(retry.attempts):
        last = attempt + 1 == retry.attempts
        task = asyncio.ensure_future(client.v2.create(image, **kwargs))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            _reap_when_done(client, task, image, kwargs, retry)
            raise
        except _ANSWER_LOST as exc:
            if last:
                await reclaim(client, image, kwargs, retry)
                raise
            logger.warning("A Daytona sandbox create got no answer (%s); sending it again", exc)
            try:
                await asyncio.sleep(retry.base_delay * 2**attempt)
            except asyncio.CancelledError:
                # The unanswered create may have made the sandbox.
                _spawn(reclaim(client, image, kwargs, retry))
                raise
        except _REJECTED:
            raise
        except RateLimitError as exc:
            if last:
                raise
            hint = exc.retry_after_seconds
            delay = min(60.0, hint if hint is not None else retry.base_delay * 2**attempt)
            logger.warning(
                "Daytona is busy (%s); trying the sandbox create again in %ss", exc, delay
            )
            await asyncio.sleep(delay)
        except SandboxTerminalStateError as exc:
            await delete_by_id(client, exc.sandbox_id, str(kwargs["name"]), retry)
            raise
        except BaseException:
            await reclaim(client, image, kwargs, retry)
            raise
    raise AssertionError("unreachable")
