"""Daytona sandbox lifecycle and file access; commands run as independent file-backed processes."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import posixpath
from collections.abc import Mapping
from types import TracebackType
from typing import Any

from daytona import (
    AsyncDaytona,
    DaytonaConfig,
    DaytonaConflictError,
    DaytonaError,
    DaytonaTimeoutError,
)
from daytona.v2 import (
    DISABLED,
    AsyncSandbox,
    LifecycleAction,
    LifecyclePolicyOptions,
    NetworkPolicyInput,
    QueueTimeoutError,
    SandboxTerminalStateError,
)
from typing_extensions import Self

from ._asyncio import run_to_completion
from ._errors import GONE_STATES
from ._errors import DaytonaSandboxAuthError as DaytonaSandboxAuthError
from ._errors import (
    DaytonaSandboxError,
    DaytonaSandboxTerminalError,
    is_transient,
    map_error,
    operation_error,
    retry_after,
)
from ._execution import CapturedCommand
from ._execution import DaytonaSandboxExecResult as DaytonaSandboxExecResult
from ._tool_output import DEFAULT_MAX_BYTES

logger = logging.getLogger(__name__)

DEFAULT_SANDBOX_CREATE_TIMEOUT = 120.0
DEFAULT_LIFETIME_SECONDS = 24 * 60 * 60
"""Server-side lifetime of an owned sandbox. Owned sandboxes are deleted when their session
ends, so this only bounds one that outlives a crashed process while still in use; v2 would
otherwise delete a non-persistent sandbox 300 seconds after creation, mid-run."""
DEFAULT_AUTO_STOP_INTERVAL = 15
"""Idle minutes before an owned sandbox is deleted (or stopped, when persistent): the v0
platform's auto-stop default, kept as the server-side backstop for orphaned sandboxes."""
_HOUSEKEEPING_TIMEOUT = 30
_CONFLICT_SETTLE_SECONDS = 15
_PENDING_START_POLL_SECONDS = 2.0
_MAX_RETRY_AFTER_SECONDS = 10.0
_LAST_READ_SECONDS = 1.0


def network_policy(
    block_all: bool | None, cidr_list: str | None, domain_list: str | None
) -> NetworkPolicyInput | None:
    """The v2 egress policy for the v0-style options, or None to leave egress open."""
    cidrs = _split_list(cidr_list)
    domains = _split_list(domain_list)
    if not cidrs and not domains:
        return {"block_all": True} if block_all else None
    if block_all is False:
        raise ValueError(
            "network_allow_list and domain_allow_list restrict egress to the listed "
            "destinations, so they cannot be combined with network_block_all=False."
        )
    policy: NetworkPolicyInput = {"block_all": True}
    if cidrs:
        policy["allow_cidrs"] = cidrs
    if domains:
        policy["allow_domains"] = domains
    return policy


def _split_list(value: str | None) -> list[str]:
    return [item.strip() for item in (value or "").split(",") if item.strip()]


class DaytonaSandboxSession:
    """Lifecycle, command, and file access for one Daytona sandbox.

    As an async context manager, attach with `sandbox_id` to resume an existing sandbox
    and leave it running on exit, or create an owned sandbox and delete it on exit.
    Pass an entered session to `DaytonaSandbox(session=...)` to control its lifetime
    across agent runs.
    """

    def __init__(
        self,
        *,
        snapshot: str | None = None,
        image: str | None = None,
        sandbox_id: str | None = None,
        env: Mapping[str, str] | None = None,
        workdir: str | None = None,
        labels: Mapping[str, str] | None = None,
        os_user: str | None = None,
        ephemeral: bool | None = None,
        network_block_all: bool | None = None,
        network_allow_list: str | None = None,
        domain_allow_list: str | None = None,
        auto_stop_interval: int | None = None,
        lifetime_seconds: int | None = None,
        api_key: str | None = None,
        region: str | None = None,
        create_timeout: float = DEFAULT_SANDBOX_CREATE_TIMEOUT,
    ) -> None:
        if snapshot is not None and image is not None:
            raise ValueError("snapshot and image are mutually exclusive; pass at most one.")
        if not (math.isfinite(create_timeout) and create_timeout >= 0):
            raise ValueError("create_timeout must be a finite number of seconds, 0 or more.")
        self._snapshot = snapshot
        self._image = image
        self._attach_id = sandbox_id
        self._env = dict(env) if env is not None else None
        self._workdir = workdir
        self._labels = dict(labels) if labels is not None else None
        self._os_user = os_user
        self._ephemeral = ephemeral
        self._network_policy = network_policy(
            network_block_all, network_allow_list, domain_allow_list
        )
        self._auto_stop_interval = auto_stop_interval
        self._lifetime_seconds = lifetime_seconds
        self._api_key = api_key
        self._region = region
        self._create_timeout = create_timeout
        self._daytona: AsyncDaytona | None = None
        self._sandbox: AsyncSandbox | None = None
        self._owned = False
        self._exec_base: str | None = None
        self._shell = "/bin/sh"

    @property
    def sandbox_id(self) -> str | None:
        """Id of the connected sandbox, or None while the session is not open."""
        return self._sandbox.id if self._sandbox is not None else None

    @property
    def workdir(self) -> str | None:
        return self._workdir

    async def __aenter__(self) -> Self:
        if self._sandbox is not None:
            raise DaytonaSandboxError("The session is already open.")
        daytona = AsyncDaytona(DaytonaConfig(api_key=self._api_key) if self._api_key else None)
        sandbox: AsyncSandbox | None = None
        try:
            if self._attach_id is not None:
                sandbox = await daytona.v2.get(self._attach_id)
                await self._resume(sandbox)
                self._owned = False
            else:

                async def create() -> None:
                    nonlocal sandbox
                    sandbox = await self._create(daytona)
                    self._owned = True
                    if sandbox.state != "started":
                        await sandbox.wait(until="started", timeout=self._create_timeout)

                await run_to_completion(create())
            assert sandbox is not None
            self._shell = await self._detect_shell(sandbox)
            self._exec_base = await self._resolve_workdir(sandbox)
        except DaytonaError as e:
            await run_to_completion(self._close(daytona, sandbox))
            raise self._map_error(e, "opening the sandbox session") from e
        except BaseException:
            await run_to_completion(self._close(daytona, sandbox))
            raise
        self._daytona = daytona
        self._sandbox = sandbox
        return self

    async def _resume(self, sandbox: AsyncSandbox) -> None:
        """Bring an attached sandbox to `started`, keeping a paused sandbox's memory."""
        # One deadline for all of it. The SDK reads a timeout of 0 as no deadline; so does this.
        deadline = math.inf
        if self._create_timeout > 0:
            deadline = asyncio.get_running_loop().time() + self._create_timeout
        await self._follow_pending_start(sandbox, deadline)
        if sandbox.state in ("stopping", "pausing"):
            # The wait leaves the state it observed on the handle; a fresh read can still lag
            # behind it (a just-paused sandbox reads `pausing` for a moment, verified live).
            await sandbox.wait(
                until=["stopped", "paused", "started"], timeout=self._left(sandbox, deadline)
            )
        state = sandbox.state
        if state in GONE_STATES:
            raise DaytonaSandboxTerminalError("The sandbox is gone (it was deleted).")
        if state == "error":
            raise DaytonaSandboxTerminalError(
                f"The sandbox failed and cannot be started: {sandbox.error or 'no reason given'}"
            )
        if state in ("stopped", "paused"):
            restart = sandbox.start if state == "stopped" else sandbox.resume
            try:
                await restart(timeout=self._left(sandbox, deadline))
            except DaytonaConflictError as conflict:
                if isinstance(conflict, SandboxTerminalStateError):
                    raise
                with contextlib.suppress(DaytonaError):  # the wait below reports a lost sandbox
                    await self._reread(sandbox, deadline)
                if sandbox.start_pending:
                    await self._follow_pending_start(sandbox, deadline)
                    if sandbox.state == "started":
                        return
                # The read can lag behind a start or resume someone else just made, and the
                # API refuses to start a sandbox that is no longer stopped (or resume one no
                # longer paused). Accept the sandbox if it comes up; if it does not come up in
                # time the refusal stands, and a sandbox found gone or failed meanwhile is
                # reported as such.
                try:
                    await sandbox.wait(until="started", timeout=_CONFLICT_SETTLE_SECONDS)
                except DaytonaTimeoutError:
                    raise conflict from None
        elif state != "started":
            await sandbox.wait(until="started", timeout=self._left(sandbox, deadline))

    @staticmethod
    def _left(sandbox: AsyncSandbox, deadline: float) -> float:
        """What is left until `deadline`, as an SDK timeout (0 is no deadline)."""
        if deadline == math.inf:
            return 0
        left = deadline - asyncio.get_running_loop().time()
        if left <= 0:
            raise DaytonaSandboxError(
                f"Sandbox {sandbox.id} is {sandbox.state} and did not start in time."
            )
        return left

    @staticmethod
    async def _reread(sandbox: AsyncSandbox, deadline: float) -> None:
        """Read the sandbox again, at least once, repeating a transient failure until `deadline`
        (past it, the handle keeps what it had). A throttled read waits as long as Daytona asks,
        up to a cap."""
        loop = asyncio.get_running_loop()
        while True:
            left = deadline - loop.time()
            try:
                await asyncio.wait_for(
                    sandbox.refresh_data(),
                    # The read at the deadline shows how the start ended: it gets a moment too.
                    timeout=None if left == math.inf else max(left, _LAST_READ_SECONDS),
                )
                return
            except asyncio.TimeoutError:
                return
            except DaytonaError as error:
                if not is_transient(error):
                    raise
                pause = retry_after(error)
            left = deadline - loop.time()
            if left <= 0:
                return
            pause = max(_PENDING_START_POLL_SECONDS, pause)
            await asyncio.sleep(min(pause, _MAX_RETRY_AFTER_SECONDS, left))

    async def _follow_pending_start(self, sandbox: AsyncSandbox, deadline: float) -> None:
        """Wait for a start or resume Daytona has already accepted, instead of requesting another.

        Without capacity it waits on the server, and `start_pending` says so whatever `state`
        reads (`stopped` included). A second start is refused, and `wait(until="started")` alone
        does not notice the queue giving up, which puts the sandbox back to rest.
        """
        if not sandbox.start_pending:
            # `last_error` is then an earlier start's: it says nothing against a new one.
            return
        loop = asyncio.get_running_loop()
        while sandbox.start_pending:
            left = deadline - loop.time()
            if left <= 0:
                raise DaytonaSandboxError(
                    f"Sandbox {sandbox.id} is still waiting for capacity to start. It starts "
                    "when capacity frees up; attach again later, or stop it to cancel the start."
                )
            if sandbox.state in ("stopped", "paused"):
                await asyncio.sleep(min(_PENDING_START_POLL_SECONDS, left))
                await self._reread(sandbox, deadline)
                continue
            try:
                await sandbox.wait(
                    until=["started", "stopped", "paused"], timeout=0 if left == math.inf else left
                )
            except DaytonaTimeoutError:
                if loop.time() < deadline:
                    raise
        if sandbox.state in ("stopped", "paused") and sandbox.last_error == "QUEUE_TIMEOUT":
            raise QueueTimeoutError(
                sandbox.id,
                sandbox.state,
                operation="resume" if sandbox.state == "paused" else "start",
            )

    async def _create(self, daytona: AsyncDaytona) -> AsyncSandbox:
        source = self._snapshot
        if self._image is not None:
            # v2 creates only from registered images; importing a registry reference is
            # idempotent (the same reference resolves to the same image id).
            pulled = await daytona.v2.images.pull(self._image, timeout=self._create_timeout)
            source = pulled.id
        try:
            return await daytona.v2.create(source, **self._create_kwargs())
        except SandboxTerminalStateError as error:
            # The create was accepted but the sandbox failed; remove it rather than leak it.
            # (SDK releases before 2.14 do not carry the id on the error.)
            sandbox_id = getattr(error, "sandbox_id", None)
            if sandbox_id:
                await self._delete_by_id_quietly(daytona, sandbox_id)
            raise

    def _create_kwargs(self) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "env": self._env,
            "labels": self._labels,
            "user": self._os_user,
            "persistent": self._persistent,
            "lifecycle_policy": self._lifecycle_policy(),
            "region": self._region,
            "wait_seconds": max(1, math.ceil(self._create_timeout)),
        }
        if self._network_policy is not None:
            kwargs["network_policy"] = self._network_policy
        return kwargs

    @property
    def _persistent(self) -> bool:
        return self._ephemeral is False

    def _lifecycle_policy(self) -> LifecyclePolicyOptions:
        # A non-persistent sandbox can only be deleted; a persistent one is stopped instead,
        # keeping its disk until it is deleted explicitly.
        action: LifecycleAction = "stop" if self._persistent else "delete"
        lifetime = self._lifetime_seconds or DEFAULT_LIFETIME_SECONDS
        policy: LifecyclePolicyOptions = {"timeout_seconds": lifetime, "on_timeout": action}
        minutes = (
            DEFAULT_AUTO_STOP_INTERVAL
            if self._auto_stop_interval is None
            else self._auto_stop_interval
        )
        if minutes > 0:
            policy["idle_expiry_seconds"] = minutes * 60
            policy["on_idle_timeout"] = action
        else:
            # Also opts out of an idle timeout inherited from the project's defaults.
            policy["idle_expiry_seconds"] = DISABLED
        return policy

    async def _detect_shell(self, sandbox: AsyncSandbox) -> str:
        try:
            probe = await sandbox.exec(
                "command -v bash",
                timeout=_HOUSEKEEPING_TIMEOUT,
                execution_timeout=_HOUSEKEEPING_TIMEOUT,
            )
        except DaytonaError:
            # Discovery is optional: a failed probe keeps the portable shell default.
            return "/bin/sh"
        if probe.exit_code != 0:
            return "/bin/sh"
        return probe.stdout.strip() or "/bin/sh"

    async def _resolve_workdir(self, sandbox: AsyncSandbox) -> str:
        # v2 file-system calls take absolute paths only, so a relative `workdir` is anchored
        # at the sandbox default directory, where a plain command starts.
        if self._workdir is not None and posixpath.isabs(self._workdir):
            return self._workdir
        default = await self._default_workdir(sandbox)
        if self._workdir is None:
            return default
        return posixpath.normpath(posixpath.join(default, self._workdir))

    @staticmethod
    async def _default_workdir(sandbox: AsyncSandbox) -> str:
        # v2 has no work-dir lookup: the directory a plain command starts in is the default.
        result = await sandbox.exec(
            "pwd", timeout=_HOUSEKEEPING_TIMEOUT, execution_timeout=_HOUSEKEEPING_TIMEOUT
        )
        workdir = result.stdout.strip()
        if result.exit_code != 0 or not posixpath.isabs(workdir):
            raise DaytonaSandboxError("Could not resolve the sandbox working directory.")
        return workdir

    async def _close(self, daytona: AsyncDaytona, sandbox: AsyncSandbox | None) -> None:
        try:
            if self._owned and sandbox is not None:
                await self._delete_quietly(sandbox)
        finally:
            self._owned = False
            await asyncio.wait_for(daytona.close(), timeout=30)

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        daytona, sandbox, owned = self._daytona, self._sandbox, self._owned
        self._daytona = None
        self._sandbox = None
        self._owned = False
        self._exec_base = None
        if daytona is None:
            return
        try:
            if owned and sandbox is not None:
                await run_to_completion(self._delete_quietly(sandbox))
        finally:
            await asyncio.wait_for(daytona.close(), timeout=30)

    @staticmethod
    async def _delete_quietly(sandbox: AsyncSandbox) -> None:
        try:
            await sandbox.delete(timeout=60)
        except DaytonaError as error:
            # Reported, not raised: teardown runs after the agent's work is done, and failing
            # the run here would discard its result. The id lets the user delete it manually.
            logger.warning("Could not delete Daytona sandbox %s: %s", sandbox.id, error)

    @staticmethod
    async def _delete_by_id_quietly(daytona: AsyncDaytona, sandbox_id: str) -> None:
        try:
            await daytona.v2.delete(sandbox_id, timeout=60)
        except DaytonaError as error:
            logger.warning("Could not delete Daytona sandbox %s: %s", sandbox_id, error)

    def _require_sandbox(self) -> AsyncSandbox:
        if self._sandbox is None:
            raise DaytonaSandboxError(
                "The session is not open. Enter it with `async with session:` first."
            )
        return self._sandbox

    def _resolve(self, path: str) -> str:
        # v2 file-system calls take absolute paths only; anchor relative ones where
        # `run_command` starts, so file tools and commands agree on what `.` means.
        if posixpath.isabs(path):
            return path
        base = self._exec_base
        if base is None and self._workdir is not None and posixpath.isabs(self._workdir):
            base = self._workdir
        if base is None:
            raise DaytonaSandboxError(
                "The session is not open. Enter it with `async with session:` first."
            )
        return posixpath.normpath(posixpath.join(base, path))

    _map_error = staticmethod(map_error)

    async def exec(
        self, command: str, *, timeout: int, max_output_bytes: int = DEFAULT_MAX_BYTES
    ) -> DaytonaSandboxExecResult:
        """Return bounded output tails and exact exit status, including partial output on timeout."""
        if max_output_bytes <= 0:
            raise ValueError("max_output_bytes must be positive.")
        sandbox = self._require_sandbox()
        captured = CapturedCommand(sandbox, max_bytes=max_output_bytes, shell=self._shell)
        return await captured.run(
            captured.wrap(command, cwd=self._exec_base, env=self._env), timeout=timeout
        )

    async def file_size(self, path: str) -> int:
        """Size in bytes of a file; raises if `path` is a directory."""
        sandbox = self._require_sandbox()
        resolved = self._resolve(path)
        try:
            info = await sandbox.fs.stat(resolved)
        except DaytonaError as e:
            raise await operation_error(sandbox, e, f"inspecting {path!r}") from e
        if info.is_dir:
            raise DaytonaSandboxError(f"{path!r} is a directory, not a file.")
        return info.size

    async def read_bytes(self, path: str) -> bytes:
        sandbox = self._require_sandbox()
        resolved = self._resolve(path)
        try:
            return await sandbox.fs.read_bytes(resolved)
        except DaytonaError as e:
            raise await operation_error(sandbox, e, f"reading {path!r}") from e

    async def write_bytes(self, path: str, data: bytes) -> None:
        """Write bytes to a file (parent directories are created by Daytona)."""
        sandbox = self._require_sandbox()
        resolved = self._resolve(path)
        try:
            await sandbox.fs.write_bytes(resolved, data)
        except DaytonaError as e:
            raise await operation_error(sandbox, e, f"writing {path!r}") from e

    async def list_entries(self, path: str) -> list[tuple[str, bool]]:
        """`(name, is_dir)` for each entry in a directory, sorted by name."""
        sandbox = self._require_sandbox()
        resolved = self._resolve(path)
        try:
            listing = await sandbox.fs.list(resolved)
        except DaytonaError as e:
            raise await operation_error(sandbox, e, f"listing {path!r}") from e
        return sorted((info.name, info.is_dir) for info in listing.items)
