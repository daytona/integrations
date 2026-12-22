"""A Daytona sandbox presented through AgentEnv's ``VmSandbox`` contract.

Each command runs as a process of its own, its argv passed as is (no shell in between), with stdout and stderr
kept apart, which AgentEnv relies on when it reads base64 and checksums off stdout. Daytona starts the image's
Docker daemon and reports when it answers. Exposed ports are public preview URLs, so the sandbox opens no
firewall ports.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from typing import TYPE_CHECKING, Any

from agent_env.config import get_config
from agent_env.providers.sandbox_providers.sandbox import NetworkPolicy, VmSandbox
from agent_env.providers.sandbox_providers.sandbox_provider import SANDBOX_MODE_VM
from daytona import (
    DaytonaConflictError,
    DaytonaConnectionError,
    DaytonaInternalServerError,
    DaytonaNotFoundError,
    DaytonaServiceUnavailableError,
    DaytonaTimeoutError,
)
from daytona.v2 import DockerNotReadyError, DockerWaitTimeoutError, PreconditionFailedError

from agentenv_daytona import lifecycle, transfer
from agentenv_daytona.config import PROVIDER_NAME
from agentenv_daytona.network import policy_from_info, policy_input, settled_policy, wait_for_policy

if TYPE_CHECKING:
    from agent_env.store.object_store import ObjectStore

logger = logging.getLogger(__name__)

# What exec reports when a command has no exit status (the transport dropped, or it was stopped at its
# deadline); exec_script retries only this.
UNKNOWN_EXIT_CODE = -1
# Failures of the transport, not of the command: they read as UNKNOWN_EXIT_CODE.
_TRANSPORT_ERRORS = (
    DaytonaConnectionError,
    DaytonaTimeoutError,
    DaytonaServiceUnavailableError,
    DaytonaInternalServerError,
)


class _BytesReader:
    """The ``StreamReader`` subset ``Sandbox.exec_with_output`` reads."""

    def __init__(self, value: str):
        self._value = value.encode()

    async def read(self) -> bytes:
        return self._value


class _CompletedProcess:
    """A finished command as the process ``Sandbox.exec`` returns."""

    def __init__(self, exit_code: int | None, stdout: str, stderr: str):
        self.stdout = _BytesReader(stdout)
        self.stderr = _BytesReader(stderr)
        self._exit_code = UNKNOWN_EXIT_CODE if exit_code is None else int(exit_code)

    async def wait(self) -> int:
        return self._exit_code


class DaytonaSandbox(VmSandbox):
    """A Daytona sandbox with a Docker daemon. ``raw`` is the SDK's v2 ``AsyncSandbox``; the provider owns
    creation, ports and reconnect. ``read_raw`` re-reads the sandbox from the API, not the handle.
    """

    type = PROVIDER_NAME
    _COMMAND_TIMEOUT = 10
    # A policy update that raced another one (412) is read again and retried.
    _NETWORK_UPDATE_ATTEMPTS = 10
    _NETWORK_UPDATE_RETRY_DELAY = 0.5
    _DELETE_ATTEMPTS = 5
    _DELETE_RETRY_DELAY = 1.0

    def __init__(
        self,
        raw: Any,
        *,
        tunnel_urls: Mapping[int, str],
        network_policy: NetworkPolicy | None,
        read_raw: Callable[[], Awaitable[Any]],
    ):
        self._raw = raw
        self._read_raw = read_raw
        self.sandbox_id = raw.id
        self.mode = SANDBOX_MODE_VM
        self.vnc_url = None
        self.tunnel_urls = dict(tunnel_urls)
        self.network_policy = network_policy

    @property
    def raw(self) -> Any:
        """The SDK's ``AsyncSandbox`` handle."""
        return self._raw

    async def read_raw(self) -> Any:
        """The sandbox as the API reports it now."""
        return await self._read_raw()

    async def terminate(self) -> None:
        """Delete the sandbox; one already gone, or already being deleted, is not an error. A 409 for any
        other state change in progress is retried."""
        for attempt in range(1, self._DELETE_ATTEMPTS + 1):
            try:
                await self._raw.delete()
                return
            except DaytonaNotFoundError:
                logger.info("Daytona sandbox %s was already gone", self.sandbox_id)
                return
            except DaytonaConflictError:
                if await lifecycle.being_destroyed(self._raw):
                    logger.info("Daytona sandbox %s is already being deleted", self.sandbox_id)
                    return
                if attempt == self._DELETE_ATTEMPTS:
                    raise
                await asyncio.sleep(self._DELETE_RETRY_DELAY)

    async def exec(self, *command: str) -> _CompletedProcess:
        """Run argv as a process of its own, as root (the ``sudo`` AgentEnv prefixes is a no-op)."""
        return await self._run(command, timeout=None)

    async def _run(self, command: tuple[str, ...], *, timeout: float | None) -> _CompletedProcess:
        try:
            result = await self._raw.process.run(
                argv=list(command), timeout=timeout, execution_timeout=timeout
            )
        except _TRANSPORT_ERRORS as exc:
            return _CompletedProcess(UNKNOWN_EXIT_CODE, "", f"{type(exc).__name__}: {exc}")
        stderr = result.stderr or ""
        if result.exit_code is None:
            stderr += (
                f"\n[agentenv-daytona] the command ended without an exit status ({result.reason})"
            )
        return _CompletedProcess(result.exit_code, result.stdout or "", stderr)

    async def _bounded(self, *command: str, timeout: float) -> tuple[int, str, str]:
        process = await self._run(command, timeout=timeout)
        out, err = await asyncio.gather(process.stdout.read(), process.stderr.read())
        return await process.wait(), out.decode(), err.decode()

    async def wait_for_vm(self) -> None:
        """Wait, within ``_VM_READY_TIMEOUT``, until the Docker daemon Daytona starts at boot answers."""
        docker = self._raw.docker
        try:
            status = await docker.wait_until_ready(timeout=self._VM_READY_TIMEOUT)
        except (DockerNotReadyError, DockerWaitTimeoutError) as exc:
            raise RuntimeError(
                f"Docker not ready in Daytona sandbox {self.sandbox_id}: {exc}"
                f"{await self._docker_log_tail(getattr(exc, 'status', None))}"
            ) from exc
        logger.info("Docker ready in Daytona sandbox %s (%s)", self.sandbox_id, status.owner)

    async def _docker_log_tail(self, status: Any) -> str:
        process_id = getattr(status, "process_id", None)
        if not process_id:
            return ""
        try:
            page = await self._raw.process.connect(process_id).logs()
            lines = "".join(frame.data for frame in page.items).splitlines()[-40:]
        except Exception as exc:  # noqa: BLE001 - the log is a hint; the failure itself is reported
            return f" (its log could not be read: {exc})"
        return "; Docker's log ends:\n" + "\n".join(lines)

    async def setup_vm_for_gateway(self, exposed_ports: list[int] | None = None) -> None:
        """Wait for Docker and require Compose v2, which ``deploy_env`` uses; ports need no firewall."""
        await self.wait_for_vm()
        compose = ("sudo", "docker", "compose", "version")
        code, version, err = await self._bounded(*compose, timeout=self._COMMAND_TIMEOUT)
        if code != 0:
            raise RuntimeError(
                f"Daytona sandbox {self.sandbox_id} has no Docker Compose v2 plugin, which deploy-env "
                f"needs: {(err or version).strip()}"
            )
        logger.info(
            "Docker Compose ready in Daytona sandbox %s: %s", self.sandbox_id, version.strip()
        )

    async def _write_bytes_to_vm_path(self, data: bytes, vm_path: str) -> None:
        async def parts() -> AsyncIterator[bytes]:
            for offset in range(0, max(len(data), 1), transfer.UPLOAD_CHUNK_BYTES):
                yield data[offset : offset + transfer.UPLOAD_CHUNK_BYTES]

        await transfer.upload(self, parts(), vm_path)

    async def _write_unsigned_object(
        self, object_store: ObjectStore, object_url: str, vm_path: str
    ) -> None:
        """Stream an object the store can't sign through the file API, not as base64 over exec."""
        source = await asyncio.to_thread(object_store.open, object_url)
        try:
            await transfer.upload(self, transfer.read_parts(source), vm_path)
        finally:
            source.close()

    async def apply_network_policy(self, policy: NetworkPolicy) -> None:
        """Replace the sandbox's egress policy and wait until Daytona applies it. The update names the
        policy revision it replaces, so one that raced another update is read again and retried."""
        for attempt in range(1, self._NETWORK_UPDATE_ATTEMPTS + 1):
            current = await self._raw.get_network_policy()
            try:
                await self._raw.update_network_policy(
                    network_policy=policy_input(policy), if_match=current.etag
                )
                break
            except PreconditionFailedError:
                if attempt == self._NETWORK_UPDATE_ATTEMPTS:
                    raise
                await asyncio.sleep(self._NETWORK_UPDATE_RETRY_DELAY)
        await wait_for_policy(self._raw)
        self.network_policy = policy

    async def _allow_download_hosts(self, signed_urls: list[str | None]) -> None:
        await transfer.allow_hosts(self, transfer.url_hosts(signed_urls))
        self.network_policy = policy_from_info(await settled_policy(self._raw))

    async def _load_tarballs(self, artifacts: list[Any]) -> None:
        """Load image tarballs, first letting a restricted sandbox reach their signed download hosts.
        A sandbox whose applied policy is unknown fails closed."""
        policy = self.network_policy
        if policy is None:
            raise RuntimeError(
                f"Cannot load Docker images in Daytona sandbox {self.sandbox_id}: its applied network "
                "policy is unknown, so signed download hosts cannot be added safely"
            )
        if not policy.restricts_egress:
            await super()._load_tarballs(artifacts)
            return
        signed_urls = await self._signed_image_urls(artifacts)
        await self._allow_download_hosts(signed_urls)
        await self._load_docker_images(artifacts, signed_urls)

    async def _download_object_to_vm(self, object_url: str, vm_path: str) -> None:
        """Download an object, first letting a restricted sandbox reach its signed download host."""
        policy = self.network_policy
        if policy is not None and policy.restricts_egress:
            store = get_config().get_object_store_at(object_url)
            signed = await asyncio.to_thread(store.signed_get_url, object_url)
            await self._allow_download_hosts([signed])
        await super()._download_object_to_vm(object_url, vm_path)
