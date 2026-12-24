"""The sandbox a driver works in: one it was handed (borrowed) or one it created (owned)."""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from typing import Any, Literal, Optional

from daytona import Daytona, DaytonaError
from daytona.v2 import Sandbox, SandboxTerminalStateError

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


class SandboxLease:
    """Holds the driver's sandbox. A borrowed sandbox is never stopped or deleted; an owned one is
    deleted (or stopped) by `release`, once."""

    def __init__(self, sandbox: Sandbox, *, owned: bool, on_close: OnClose) -> None:
        self.sandbox = sandbox
        self.owned = owned
        self.on_close = on_close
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
        if sandbox is not None:
            if create_params is not None:
                raise ValueError("pass either sandbox or create_params, not both")
            return cls(sandbox, owned=False, on_close=on_close)

        image, options = create_options(create_params, default_env, on_close)
        client = daytona if daytona is not None else Daytona()
        if image is None and default_image is not None:
            image = default_image(client, options.get("region"))
        try:
            created = client.v2.create(image, wait_seconds=max(0, int(create_timeout)), **options)
        except SandboxTerminalStateError as exc:
            # The create was accepted and the sandbox failed: it exists, and nothing else will
            # delete it before its lifetime runs out.
            _delete_quietly(client, exc.sandbox_id)
            raise
        lease = cls(created, owned=True, on_close=on_close)
        try:
            if created.state != "started":
                created.wait(until="started", timeout=max(1.0, float(create_timeout)))
        except BaseException:
            lease.release()
            raise
        return lease

    def release(self) -> None:
        """Delete or stop an owned sandbox. Safe to call more than once; a failure is logged, not
        raised, so it cannot mask the error that led to the close."""
        if self._released:
            return
        self._released = True
        if not self.owned:
            return
        try:
            if self.on_close == "delete":
                self.sandbox.delete()
            else:
                self.sandbox.stop()
        except Exception as exc:
            log.warning(
                "could not %s sandbox %s (%s); remove it by its label "
                "created-by=daytona-claude-toolsets",
                self.on_close,
                self.sandbox.id,
                type(exc).__name__,
            )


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


def is_running(sandbox: Sandbox) -> bool:
    return str(sandbox.state) == "started"


def ensure_running(sandbox: Sandbox, timeout: float = 120) -> None:
    """Bring a borrowed sandbox up: start a stopped one, resume a paused one (keeping its memory),
    and wait for one that is on its way."""
    if is_running(sandbox):
        return
    try:
        sandbox.refresh_data()
    except DaytonaError as exc:
        log.debug("could not read the sandbox state: %s", type(exc).__name__)
    state = str(sandbox.state)
    if state == "started":
        return
    if state == "stopped":
        sandbox.start(timeout=timeout)
    elif state == "paused":
        sandbox.resume(timeout=timeout)
    else:
        if state in ("stopping", "pausing"):
            sandbox.wait(until=["stopped", "paused"], timeout=timeout)
            ensure_running(sandbox, timeout)
            return
        sandbox.wait(until="started", timeout=timeout)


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
