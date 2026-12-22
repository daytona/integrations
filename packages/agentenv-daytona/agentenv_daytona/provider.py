"""The ``daytona-v2`` AgentEnv sandbox provider.

Every sandbox is a Daytona sandbox booted from the Docker host image (built once per project and region) or a
configured image, deleted when AgentEnv's ``timeout`` runs out. Exposed ports are public preview URLs. The
preview domain is learned from those URLs, never written down, and allowed in restricted sandboxes.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from typing import Any, ClassVar, Self

from agent_env.attribution import PIPELINE_STEP_KEY, RUN_ID_KEY, Attribution
from agent_env.providers.sandbox_providers.sandbox import (
    NetworkPolicy,
    NetworkPolicyUnsupportedError,
)
from agent_env.providers.sandbox_providers.sandbox_provider import (
    SandboxNotFoundError,
    SandboxProvider,
    apply_default_attribution,
)
from daytona import (
    AsyncDaytona,
    DaytonaBadRequestError,
    DaytonaConfig,
    DaytonaForbiddenError,
    DaytonaNotFoundError,
)
from daytona.v2 import NotFoundError

from agentenv_daytona import lifecycle, preview_domain
from agentenv_daytona.config import (
    PORTS_LABEL,
    Settings,
    lifecycle_policy,
    parse_settings,
    sandbox_labels,
    sandbox_name,
    sandbox_resources,
)
from agentenv_daytona.image import ensure_host_image
from agentenv_daytona.network import (
    intercepts_https,
    policy_from_info,
    policy_input,
    refusal,
    settled_policy,
    wait_for_policy,
)
from agentenv_daytona.sandbox import DaytonaSandbox

logger = logging.getLogger(__name__)

SANDBOX_STARTED_EVENT = "agent_env.daytona_sandbox_started"
# How long a create waits for its sandbox to start: an image's first boot in a region takes longest.
CREATE_WAIT_SECONDS = 300
# Phrases of Daytona's refusals of a sandbox's egress policy, as opposed to other refusals of a create.
_POLICY_REFUSALS = ("network policy", "allow_domains", "allow_cidrs", "allowlist", "invalid domain")
_PLAN_MAXIMUM = re.compile(r"plan maximum \((\d+)\)")
# A port a sandbox with no exposed ports is asked about, privately and briefly, to learn its preview domain.
_PROBE_PORT = 9999


class SandboxGoneError(NotFoundError, SandboxNotFoundError):
    """A sandbox Daytona has deleted, or is deleting: not found, both to AgentEnv's teardown and to code that
    catches Daytona's own not-found error."""


def forget_preview_hosts() -> None:
    """Drop every learned preview domain (for tests)."""
    preview_domain.forget()
    DaytonaSandboxProvider.EGRESS_HOSTS = ()


def _learn(pattern: str) -> None:
    if preview_domain.learn(pattern):
        # Published so allowlists built for other providers' workloads reach Daytona URLs too.
        DaytonaSandboxProvider.EGRESS_HOSTS = tuple(preview_domain.learned())


def _client(settings: Settings) -> Any:
    return AsyncDaytona(DaytonaConfig(api_key=settings.api_key))


def _lifetime_refusal(exc: Exception, timeout: int) -> ValueError | None:
    """A clear error for Daytona refusing a lifetime above the organization's plan maximum."""
    if "plan maximum" not in str(exc):
        return None
    found = _PLAN_MAXIMUM.search(str(exc))
    maximum = f"{found.group(1)} seconds" if found else "its plan maximum"
    return ValueError(
        f"The sandbox timeout of {timeout} seconds is longer than your Daytona organization's plan maximum "
        f"sandbox lifetime ({maximum}); ask for at most that, or move the organization to a plan with longer "
        f"sessions. Daytona said: {exc}"
    )


class DaytonaSandboxProvider(SandboxProvider):
    """Docker-capable Daytona sandboxes as AgentEnv VMs. ``api_key`` comes from the resolved config
    (an ``env:`` or ``secret:`` reference), never from the process environment."""

    EGRESS_HOSTS: ClassVar[tuple[str, ...]] = ()
    _RATE_LIMIT_ATTEMPTS = 5
    _RATE_LIMIT_BASE_DELAY = 2.0
    _RECLAIM_ATTEMPTS = 3
    _RECLAIM_DELAY = 1.0
    _START_TIMEOUT = 300.0

    def __init__(
        self,
        settings: Settings,
        *,
        client_factory: Callable[[Settings], Any] = _client,
    ):
        self._settings = settings
        self._clients = lifecycle.Clients(
            lambda: client_factory(settings), key=(client_factory, settings)
        )

    def __repr__(self) -> str:
        return f"DaytonaSandboxProvider(region={self._settings.region!r}, image={self._settings.image!r})"

    @classmethod
    def from_config(cls, **config: Any) -> Self:
        return cls(parse_settings(config))

    @classmethod
    def supports_network_policy(cls, policy: NetworkPolicy) -> bool:
        """Allow-all, or an allowlist of up to 128 hostnames (``*.`` wildcards allowed) and IPv4 CIDRs."""
        return refusal(policy) is None

    @classmethod
    def effective_network_policy(cls, policy: NetworkPolicy | None) -> NetworkPolicy:
        """Every platform's hosts, as on the base, and the Daytona preview domains seen so far."""
        return super().effective_network_policy(policy).with_hosts(preview_domain.learned())

    async def close(self) -> None:
        await self._clients.close()

    def _retry(self) -> lifecycle.Retry:
        return lifecycle.Retry(
            self._RATE_LIMIT_ATTEMPTS,
            self._RATE_LIMIT_BASE_DELAY,
            self._RECLAIM_ATTEMPTS,
            self._RECLAIM_DELAY,
        )

    async def _wrap(
        self, raw: Any, ports: list[int], policy: NetworkPolicy | None
    ) -> DaytonaSandbox:
        """``raw`` as a DaytonaSandbox, each port a public preview URL, its preview domain learned."""
        urls = {port: (await raw.ports.expose(port, public=True)).url for port in ports}
        sample = next(iter(urls.values()), None)
        if sample is None and policy is not None and policy.restricts_egress:
            # Only a restricted sandbox needs the domain, to reach other sandboxes' ports.
            sample = (await raw.ports.expose(_PROBE_PORT)).url
            await raw.ports.unexpose(_PROBE_PORT)
        if sample is not None:
            _learn(preview_domain.preview_host_pattern(sample))
        client = self._clients.current()

        async def read_raw() -> Any:
            return await client.v2.get(raw.id)

        return DaytonaSandbox(raw, tunnel_urls=urls, network_policy=policy, read_raw=read_raw)

    async def _image(self) -> str:
        if self._settings.image:
            return self._settings.image
        return await ensure_host_image(
            self._clients.current().v2,
            base_image=self._settings.base_image,
            region=self._settings.region,
        )

    async def create_vm(
        self,
        *,
        image: str | None = None,
        boot_mode: str | None = None,
        cpu: float = 1.0,
        memory: int = 8192,
        disk_size_gb: float = 10,
        timeout: int = 3600 * 2,
        exposed_ports: list[int] | None = None,
        setup_for_gateway: bool = True,
        attribution: Attribution | None = None,
        network_policy: NetworkPolicy | None = None,
        env: dict[str, str] | None = None,
    ) -> DaytonaSandbox:
        """Create a sandbox; ``timeout`` is its hard lifetime, after which Daytona deletes it."""
        if image is not None or env:
            raise ValueError(
                "the Daytona provider boots its host image or the configured 'image'; image overrides and"
                " their env seed are unsupported"
            )
        if boot_mode is not None:
            logger.warning("Ignoring boot_mode=%s: Daytona sandboxes have no boot modes", boot_mode)
        if network_policy is not None and (reason := refusal(network_policy)):
            raise NetworkPolicyUnsupportedError(reason)
        policy = self.effective_network_policy(network_policy).with_hosts(
            self._settings.egress_hosts
        )
        if reason := refusal(policy):
            raise NetworkPolicyUnsupportedError(reason)
        ports = list(dict.fromkeys(exposed_ports or []))
        defaults = apply_default_attribution(dict(attribution or {}))
        resolved = {key: str(value) for key, value in defaults.items() if value is not None}
        resources = sandbox_resources(cpu=cpu, memory_mb=memory, disk_gb=disk_size_gb)
        kwargs: dict[str, Any] = {
            "name": sandbox_name(resolved),
            "labels": sandbox_labels(resolved, ports, host_image=self._settings.image is None),
            "resources": resources,
            "lifecycle_policy": lifecycle_policy(timeout),
            "region": self._settings.region,
            "wait_seconds": CREATE_WAIT_SECONDS,
        }
        if policy.restricts_egress:
            kwargs["network_policy"] = policy_input(policy)
            if intercepts_https(policy) and self._settings.image:
                logger.warning(
                    "Daytona re-signs HTTPS under a hostname allowlist: containers in image %s trust its"
                    " CA only if the image installs agentenv-daytona's runc shim (see the README)",
                    self._settings.image,
                )
        retry = self._retry()
        image_ref = await self._image()
        try:
            raw = await lifecycle.create(self._clients.current(), image_ref, kwargs, retry=retry)
        except (DaytonaForbiddenError, DaytonaBadRequestError) as exc:
            if (lifetime := _lifetime_refusal(exc, timeout)) is not None:
                raise lifetime from exc
            refusal_text = str(exc).lower()
            if policy.restricts_egress and any(
                phrase in refusal_text for phrase in _POLICY_REFUSALS
            ):
                raise NetworkPolicyUnsupportedError(
                    f"Daytona refused the egress policy: {exc}"
                ) from exc
            raise
        try:
            if str(raw.state) != "started":
                await raw.wait(until="started", timeout=self._START_TIMEOUT)
            if policy.restricts_egress:
                await wait_for_policy(raw)
            sandbox = await self._wrap(raw, ports, policy)
            await self._allow_own_preview_domain(sandbox)
            logger.info(
                "Daytona sandbox started: sandbox_id=%s cores=%s memory=%sMiB disk=%sMiB attribution=%s",
                raw.id,
                resources.cpu,
                resources.memory_mib,
                resources.disk_mib,
                resolved,
                extra={
                    "event": SANDBOX_STARTED_EVENT,
                    "daytona_sandbox_id": raw.id,
                    "daytona_attribution": resolved,
                    PIPELINE_STEP_KEY: resolved.get(PIPELINE_STEP_KEY),
                    RUN_ID_KEY: resolved.get(RUN_ID_KEY),
                },
            )
            if setup_for_gateway:
                await sandbox.setup_vm_for_gateway(ports)
            return sandbox
        except BaseException:
            await lifecycle.delete_sandbox(raw, kwargs["name"], retry)
            raise

    async def _allow_own_preview_domain(self, sandbox: DaytonaSandbox) -> None:
        """A restricted sandbox served on a preview domain its allowlist lacks gets it added."""
        policy = sandbox.network_policy
        if policy is None or not policy.restricts_egress:
            return
        if missing := [host for host in preview_domain.learned() if host not in policy.allow_hosts]:
            await sandbox.apply_network_policy(policy.with_hosts(missing))

    async def create_sandbox(
        self,
        *,
        image_name: str,
        port: int,
        env: dict[str, str],
        cpu: float = 1.0,
        memory: int = 8192,
        disk_size_gb: float = 10,
        timeout: int = 3600 * 2,
        attribution: Attribution | None = None,
        network_policy: NetworkPolicy | None = None,
    ) -> DaytonaSandbox:
        """A bare VM the caller loads and starts ``image_name`` in, as on the other VM providers."""
        del image_name, env
        return await self.create_vm(
            cpu=cpu,
            memory=memory,
            disk_size_gb=disk_size_gb,
            timeout=timeout,
            exposed_ports=[port],
            attribution=attribution,
            network_policy=network_policy,
        )

    async def get_sandbox(self, sandbox_id: str) -> DaytonaSandbox:
        """Reconnect, restoring ports, preview URLs and the applied egress policy. A deleted sandbox, which
        Daytona still reports for a while as ``destroyed``, raises ``SandboxGoneError``."""
        try:
            raw = await self._clients.current().v2.get(sandbox_id)
        except DaytonaNotFoundError as exc:
            raise SandboxGoneError(
                f"Daytona sandbox {sandbox_id} was not found", status_code=404, code="NOT_FOUND"
            ) from exc
        if str(raw.state) in ("destroying", "destroyed"):
            raise SandboxGoneError(
                f"Daytona sandbox {sandbox_id} is {raw.state}", status_code=404, code="NOT_FOUND"
            )
        labels = getattr(raw, "labels", None) or {}
        ports = [
            int(port)
            for port in str(labels.get(PORTS_LABEL, "")).split(",")
            if port.strip().isdigit()
        ]
        if (policy := policy_from_info(await settled_policy(raw))) is None:
            logger.warning(
                "Daytona sandbox %s applies an egress policy agent-env can't express or Daytona has"
                " not applied",
                sandbox_id,
            )
        sandbox = await self._wrap(raw, ports, policy)
        await self._allow_own_preview_domain(sandbox)
        return sandbox
