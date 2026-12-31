"""The sandbox a driver works in: one it was handed (borrowed) or one it created (owned)."""

from __future__ import annotations

import logging
import math
import threading
import time
import uuid
from collections.abc import Callable, Mapping
from typing import Any, Literal, Optional

from daytona import Daytona, DaytonaConnectionError, DaytonaError, DaytonaTimeoutError
from daytona.v2 import (
    ConflictError,
    QueueTimeoutError,
    RequestTimeoutError,
    Sandbox,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
)

log = logging.getLogger("daytona_claude_toolsets")

CreateParams = Mapping[str, Any]
"""Keyword arguments for `Daytona().v2.create()`, plus `image` (an image name or `img_…` id)."""
OnClose = Literal["delete", "stop"]

LABELS = {"created-by": "daytona-claude-toolsets"}
"""Labels put on every sandbox this package creates, so a leftover one can be found and removed.

Reserved: a caller's `create_params["labels"]` cannot change them. Taking a sandbox off this list
would hide it from the cleanup the README documents, which is the one thing the label is for."""

LIFETIME_SECONDS = 86400
"""The wall-clock lifetime of a sandbox the driver creates. v2 cannot turn it off, and without one a
sandbox is deleted (or paused) 300 seconds after it starts."""
IDLE_SECONDS = 900
"""How long a sandbox the driver creates may go without activity before it is deleted (or stopped)."""

DRIVER_OPTIONS = frozenset({"wait_seconds"})
"""`create()` arguments the driver sets itself; `create_timeout` is the way to set the wait."""
CREATE_ATTEMPTS = 3
"""Requests one create may send with the same idempotency key while its outcome is unknown."""
PENDING_START_POLL_SECONDS = 2.0
"""Pause between reads of a sandbox that rests while its accepted start waits for capacity."""
MAX_RETRY_AFTER_SECONDS = 10.0
"""The longest pause a throttled read's Retry-After is honored for."""
COMING_UP = frozenset({"queued", "creating", "starting", "started"})
"""States of a sandbox that is coming up."""


class SandboxLease:
    """Holds the driver's sandbox. A borrowed sandbox is never stopped or deleted; an owned one is
    deleted (or stopped) by `release`, once."""

    def __init__(self, sandbox: Sandbox, *, owned: bool, on_close: OnClose) -> None:
        self.sandbox = sandbox
        self.owned = owned
        self.on_close = on_close
        self.discard = False
        """Delete an owned sandbox on release whatever `on_close` says; set when the driver that
        holds it failed to construct."""
        self._released = False

    @classmethod
    def acquire(
        cls,
        sandbox: Optional[Sandbox],
        *,
        daytona: Optional[Daytona],
        create_params: Optional[CreateParams],
        default_env: Mapping[str, str],
        on_close: OnClose,
        create_timeout: float,
        default_image: Optional[Callable[[Daytona, Optional[str]], str]] = None,
    ) -> SandboxLease:
        """Lease `sandbox`, or create one from `create_params`.

        `default_image` is called with the client and the region when `create_params` names no
        image, and returns the image to create from; without it the platform default image boots.
        """
        if on_close not in ("delete", "stop"):
            raise ValueError("on_close must be 'delete' or 'stop'")
        create_timeout = check_create_timeout(create_timeout)
        if sandbox is not None:
            if create_params is not None:
                raise ValueError("pass either sandbox or create_params, not both")
            return cls(sandbox, owned=False, on_close=on_close)

        image, options = create_options(create_params, default_env, on_close)
        client = daytona if daytona is not None else Daytona()
        if image is None and default_image is not None:
            image = default_image(client, options.get("region"))
        # One budget for the whole create: every request, the pauses between replays, and the
        # wait for the sandbox to start. (Building the browser's image above has its own.)
        deadline = time.monotonic() + create_timeout
        created = _create_by(client, image, deadline, options, create_timeout)
        lease = cls(created, owned=True, on_close=on_close)
        try:
            if created.state != "started":
                # At least a second: a wait timeout of 0 means no deadline at all.
                remaining = max(1.0, deadline - time.monotonic())
                created.wait(until="started", timeout=remaining)
        except BaseException:
            lease.discard = True
            lease.release()
            raise
        return lease

    def release(self) -> None:
        """Delete or stop an owned sandbox. Safe to call more than once; a failure is logged, not
        raised, so it cannot mask the error that led to the close.

        With `discard` set it is deleted whatever `on_close` says: a sandbox that never became a
        working toolset is not worth keeping, and v2 never deletes a stopped sandbox by itself."""
        if self._released:
            return
        self._released = True
        if not self.owned:
            return
        action = "delete" if self.discard else self.on_close
        try:
            if action == "delete":
                self.sandbox.delete()
            else:
                self.sandbox.stop()
        except Exception as exc:
            log.warning(
                "could not %s sandbox %s (%s); remove it by its label "
                "created-by=daytona-claude-toolsets",
                action,
                self.sandbox.id,
                type(exc).__name__,
            )


def _create_by(
    client: Daytona,
    image: Optional[str],
    deadline: float,
    options: dict[str, Any],
    create_timeout: float,
) -> Sandbox:
    """`_create`, given up on at `deadline`.

    `wait_seconds` bounds only the SDK's wait for the sandbox, not the create request itself, and
    neither the SDK nor the server stops an admitted create when the caller stops waiting: only
    deleting the sandbox does. So the create runs on a thread of its own, and when the deadline
    comes first this raises `TimeoutError` at once and leaves the thread to clean up after it: a
    sandbox the abandoned create returns is deleted (one it reports as failed already is, in
    `_create`). A create whose answers were all lost leaves no id to delete by; that sandbox still
    carries the cleanup label and its idle timeout.
    """
    lock = threading.Lock()
    settled = threading.Event()
    abandoned = False
    outcome: list[Any] = []

    def run() -> None:
        try:
            result: Any = _create(client, image, deadline, options)
        except BaseException as exc:
            result = exc
        with lock:
            if not abandoned:
                outcome.append(result)
                settled.set()
                return
        if isinstance(result, BaseException):
            log.debug("an abandoned sandbox create failed: %s", type(result).__name__)
        else:
            log.warning("deleting sandbox %s: it was created after create_timeout", result.id)
            _delete_quietly(client, result.id)

    # Not a daemon: an abandoned create still finishes, and deletes what it made, before exit.
    threading.Thread(target=run, name="daytona-claude-toolsets-create", daemon=False).start()
    settled.wait(timeout=max(0.0, deadline - time.monotonic()))
    with lock:
        if not settled.is_set():
            abandoned = True
            raise TimeoutError(f"the sandbox was not created within {create_timeout:g} seconds")
    result = outcome[0]
    if isinstance(result, BaseException):
        raise result
    return result  # type: ignore[no-any-return]


def _create(
    client: Daytona, image: Optional[str], deadline: float, options: dict[str, Any]
) -> Sandbox:
    """`v2.create()` that neither leaks nor duplicates a sandbox when a request goes wrong.

    Every create carries an idempotency key (the caller's `idempotency_key`, else a fresh one).
    When the answer is lost — the request timed out or the connection failed after it was sent —
    the sandbox may or may not exist, so the same request is sent again with the same key, which
    returns the sandbox the first one made instead of a second one. When the create was answered
    but the sandbox failed, it is deleted and the create is tried once more with a fresh key (the
    old key would only return the failed sandbox), unless no capacity was found for it within the
    caller's `create_timeout_seconds` (`QueueTimeoutError`). A sandbox orphaned by answers lost on every
    attempt still carries the lifecycle policy, so its idle timeout deletes it.

    All of it shares one `deadline` (`create_timeout`): each request waits only for what is left
    of it (`wait_seconds`, in whole seconds rounded up), a replay is sent only while the time left
    is longer than the pause before it, and a failed sandbox is replaced only while time is left.
    """
    options = dict(options)
    key = options.pop("idempotency_key", None) or str(uuid.uuid4())
    for fresh_try in (True, False):
        try:
            return _create_with_key(client, image, deadline, options, key)
        except SandboxTerminalStateError as exc:
            # Accepted, then failed: it exists, and nothing else deletes it before its lifetime.
            _delete_quietly(client, exc.sandbox_id)
            if not fresh_try or time.monotonic() >= deadline:
                raise
            if isinstance(exc, QueueTimeoutError):
                raise  # no capacity in the caller's create_timeout_seconds: it would only queue again
            log.warning("a new sandbox failed to start (%s); creating another", exc.state)
            key = str(uuid.uuid4())
    raise AssertionError("unreachable")


def _create_with_key(
    client: Daytona, image: Optional[str], deadline: float, options: dict[str, Any], key: str
) -> Sandbox:
    for attempt in range(CREATE_ATTEMPTS):
        wait_seconds = max(0, math.ceil(deadline - time.monotonic()))
        try:
            return client.v2.create(
                image, wait_seconds=wait_seconds, idempotency_key=key, **options
            )
        except (SandboxCreateRequestTimeoutError, SandboxCreateConnectionError):
            pause = float(2**attempt)
            if attempt + 1 == CREATE_ATTEMPTS or deadline - time.monotonic() <= pause:
                raise
            log.warning("a sandbox create got no answer; sending it again with the same key")
            time.sleep(pause)
            if time.monotonic() >= deadline:
                raise  # the pause ran past the deadline: send nothing more
    raise AssertionError("unreachable")


def check_create_timeout(value: Any) -> float:
    """`create_timeout` as seconds: a finite number greater than 0. NaN, infinity, 0, a negative
    number or a non-number is refused before anything is created, rather than quietly read as
    some other budget (a strict deadline has nothing to give a create of 0 seconds)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError("create_timeout must be a number of seconds")
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError("create_timeout must be a finite number of seconds greater than 0")
    return seconds


def _delete_quietly(client: Daytona, sandbox_id: Optional[str]) -> None:
    if not sandbox_id:
        return
    try:
        client.v2.delete(sandbox_id)
    except Exception as exc:
        log.warning(
            "could not delete the failed sandbox %s (%s); remove it by its label "
            "created-by=daytona-claude-toolsets",
            sandbox_id,
            type(exc).__name__,
        )


def create_options(
    params: Optional[CreateParams], default_env: Mapping[str, str], on_close: OnClose
) -> tuple[Optional[str], dict[str, Any]]:
    """The image and the `create()` keyword arguments for an owned sandbox: the caller's
    `create_params` with this package's label, the driver's default environment and a lifecycle
    policy added. The caller's mapping is not modified.

    The environment the driver sets is a default: the caller's value for the same name wins.
    `LABELS` is not — it is applied last, so a sandbox this package created always answers to
    the label the README says to clean up by. Every other label the caller sets is kept.

    v2 cannot turn a sandbox's lifetime off, so the lifecycle policy is always explicit: a day's
    lifetime and fifteen idle minutes, each ending in `on_close`'s action. A `lifecycle_policy` the
    caller passes is laid over those defaults key by key. `on_close="stop"` needs a persistent
    sandbox, so it asks for one.
    """
    options: dict[str, Any] = dict(params or {})
    reserved = DRIVER_OPTIONS & options.keys()
    if reserved:
        raise ValueError(
            f"create_params cannot set {', '.join(sorted(reserved))}; use create_timeout instead"
        )
    check_network_policy(options.get("network_policy"))
    region = options.get("region")
    if isinstance(region, str):
        if region.strip():
            options["region"] = region.strip()
        else:
            options.pop("region")
    image = options.pop("image", None)
    if image is not None and not isinstance(image, str):
        raise TypeError("create_params['image'] is an image name or img_ id")
    options["env"] = {**default_env, **(options.get("env") or {})}
    options["labels"] = {**(options.get("labels") or {}), **LABELS}
    if on_close == "stop":
        if options.get("persistent") is False:
            raise ValueError("on_close='stop' needs a persistent sandbox; drop persistent=False")
        options["persistent"] = True
    action = "stop" if on_close == "stop" else "delete"
    options["lifecycle_policy"] = {
        "timeout_seconds": LIFETIME_SECONDS,
        "on_timeout": action,
        "idle_expiry_seconds": IDLE_SECONDS,
        "on_idle_timeout": action,
        **(options.get("lifecycle_policy") or {}),
    }
    return image, options


def check_network_policy(policy: Any) -> None:
    """Refuse, before any image is built or sandbox created, a policy Daytona would refuse:

    - `block_all` explicitly false with `allow_domains` present (an empty list too: Daytona reads
      any domain list as one, `NETWORK_POLICY_DOMAINS_REQUIRE_BLOCK_ALL`) or with a non-empty
      `allow_cidrs` (an allow list only means something on top of blocking everything else; an
      empty `allow_cidrs` is no list, and Daytona accepts it);
    - an `allow_cidrs` list with neither `block_all: True` nor `allow_domains`: Daytona leaves such
      a policy open, and an open policy ignores `allow_cidrs`.

    The SDK and the API refuse both too, but only once the create is sent. The policy is not
    rewritten: it is a security setting, stated by the caller."""
    if not isinstance(policy, Mapping):
        return
    if policy.get("block_all") is False and (
        policy.get("allow_domains") is not None or policy.get("allow_cidrs")
    ):
        raise ValueError(
            "network_policy block_all=False cannot go with allow_cidrs or allow_domains; an allow "
            "list needs block_all true or omitted"
        )
    if not policy.get("allow_cidrs"):
        return
    if policy.get("block_all") is not True and policy.get("allow_domains") is None:
        raise ValueError(
            "network_policy allow_cidrs restricts egress only with block_all set to true or with "
            "allow_domains: pass {'block_all': True, 'allow_cidrs': [...]}"
        )


def is_running(sandbox: Sandbox) -> bool:
    return str(sandbox.state) == "started"


def ensure_running(sandbox: Sandbox, timeout: float = 120) -> None:
    """Bring a borrowed sandbox up: start a stopped one, resume a paused one (keeping its memory),
    and wait for one that is on its way. `timeout` bounds all of it; 0 means no deadline.

    A start someone already requested may still wait for capacity; it is waited for rather than
    requested again. When Daytona finds no capacity in time this raises `QueueTimeoutError`."""
    if is_running(sandbox):
        return
    if not timeout >= 0:  # NaN too
        raise ValueError("timeout must be a number of seconds, 0 or more (0 is no deadline)")
    deadline = time.monotonic() + timeout if timeout else math.inf
    try:
        sandbox.refresh_data()
    except DaytonaError as exc:
        log.debug("could not read the sandbox state: %s", type(exc).__name__)
    _follow_pending_start(sandbox, deadline)
    if str(sandbox.state) in ("stopping", "pausing"):
        sandbox.wait(until=["stopped", "paused"], timeout=_seconds_left(sandbox, deadline))
    if str(sandbox.state) in ("stopped", "paused"):
        _wake(sandbox, deadline)
    if not is_running(sandbox):
        sandbox.wait(until="started", timeout=_seconds_left(sandbox, deadline))


def _wake(sandbox: Sandbox, deadline: float) -> None:
    """Start or resume a resting sandbox, or join the start that got there first."""
    wake = sandbox.start if str(sandbox.state) == "stopped" else sandbox.resume
    earlier_error = sandbox.last_error
    try:
        wake(timeout=_seconds_left(sandbox, deadline))
    except ConflictError as refused:
        # A 409 is also the answer when another caller's start got there first: join that one.
        if isinstance(refused, SandboxTerminalStateError) or time.monotonic() >= deadline:
            raise
        _reread(sandbox, deadline)
        if sandbox.start_pending or str(sandbox.state) in COMING_UP:
            _follow_pending_start(sandbox, deadline)
            return
        if sandbox.last_error == "QUEUE_TIMEOUT" != earlier_error:
            # That start has already run out of time in the queue.
            raise _queue_timeout(sandbox) from refused
        raise


def _seconds_left(sandbox: Sandbox, deadline: float) -> float:
    """What is left until `deadline`, as an SDK timeout (0 is no deadline)."""
    if deadline == math.inf:
        return 0
    left = deadline - time.monotonic()
    if left <= 0:
        raise _timed_out(f"sandbox {sandbox.id} is {sandbox.state} and did not start in time")
    return left


def _timed_out(message: str) -> RequestTimeoutError:
    return RequestTimeoutError(message, status_code=408, code="REQUEST_TIMEOUT", source="SDK")


def _queue_timeout(sandbox: Sandbox) -> QueueTimeoutError:
    operation = "resume" if str(sandbox.state) == "paused" else "start"
    return QueueTimeoutError(sandbox.id, sandbox.state, operation=operation)


def _is_transient(error: DaytonaError) -> bool:
    """A failed read worth repeating, by the rule the SDK's own waits follow: no answer, a 429
    other than an exhausted quota, or a 5xx other than 501."""
    if isinstance(error, (DaytonaConnectionError, DaytonaTimeoutError)):
        return True
    status = error.status_code or 0
    if status == 429:
        return error.code != "LIMIT_EXCEEDED"
    return status >= 500 and status != 501


def _retry_after(error: DaytonaError) -> float:
    """The seconds Daytona asked to wait before the next request, or 0."""
    milliseconds = getattr(error, "retry_after_ms", None)
    if milliseconds is not None:
        return float(milliseconds) / 1000
    return float(getattr(error, "retry_after_seconds", None) or 0)


def _reread(sandbox: Sandbox, deadline: float) -> None:
    """Read the sandbox again, at least once, repeating a transient failure until `deadline` (past
    it, the handle keeps what it had). A throttled read waits as long as Daytona asks, up to a cap.
    """
    while True:
        try:
            sandbox.refresh_data()
            return
        except DaytonaError as exc:
            if not _is_transient(exc):
                raise
            log.debug("could not read the sandbox state: %s", type(exc).__name__)
            pause = max(PENDING_START_POLL_SECONDS, _retry_after(exc))
        left = deadline - time.monotonic()
        if left <= 0:
            return
        time.sleep(min(pause, MAX_RETRY_AFTER_SECONDS, left))


def _follow_pending_start(sandbox: Sandbox, deadline: float) -> None:
    """Follow a start or resume Daytona has already accepted until it ends.

    While no runner has room it waits on the server, and `start_pending` says so whatever `state`
    reads (`stopped` included). A second start would be refused, and `wait(until="started")` alone
    would not notice the queue giving up, which puts the sandbox back to rest."""
    if not sandbox.start_pending:
        # `last_error` is then an earlier start's: it says nothing against a new one.
        return
    while sandbox.start_pending:
        left = deadline - time.monotonic()
        if left <= 0:
            raise _timed_out(
                f"sandbox {sandbox.id} is still waiting to start; it will start when capacity "
                "frees up, or call stop() to cancel"
            )
        if str(sandbox.state) in ("stopped", "paused"):
            time.sleep(min(PENDING_START_POLL_SECONDS, left))
            _reread(sandbox, deadline)
            continue
        try:
            timeout = 0 if left == math.inf else left
            sandbox.wait(until=["started", "stopped", "paused"], timeout=timeout)
        except RequestTimeoutError:
            if time.monotonic() < deadline:
                raise
    if str(sandbox.state) in ("stopped", "paused") and sandbox.last_error == "QUEUE_TIMEOUT":
        raise _queue_timeout(sandbox)


def warn_if_public(sandbox: Sandbox, warning: str) -> None:
    """Log `warning` when any preview port of the sandbox is public. v2 has no sandbox-wide public
    flag: visibility is per exposed port. Best effort."""
    try:
        endpoints = sandbox.ports.list_endpoints().items
    except Exception as exc:
        log.debug("could not list the sandbox's preview endpoints: %s", type(exc).__name__)
        return
    if any(endpoint.public for endpoint in endpoints):
        log.warning(warning)
