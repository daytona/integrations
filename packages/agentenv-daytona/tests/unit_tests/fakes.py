"""In-memory stand-ins for the parts of the Daytona v2 async SDK the provider uses.

They answer with the SDK's own result types (``ProcessResult``, ``NetworkPolicyInfo``, ``DockerStatus``,
``PreviewEndpoint``, ``Image``), and ``test_contract.py`` checks that every fake method has the real
method's name and parameters, so tests assert on what the provider sent and what it did with real answers,
without a network.
"""

from __future__ import annotations

import asyncio
import itertools
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from typing import Any

from daytona.v2 import (
    DockerNotReadyError,
    ImageNameTakenError,
    NotFoundError,
    PreconditionFailedError,
    SandboxTerminalStateError,
)
from daytona.v2.types import (
    DockerStatus,
    Image,
    LogFrame,
    LogPage,
    NetworkPolicy,
    NetworkPolicyInfo,
    PreviewEndpoint,
    ProcessResult,
)

# (exit_code, stdout, stderr), or an exception to raise, for one command.
Outcome = tuple[int | None, str, str] | BaseException
Handler = Callable[[list[str]], Outcome]
_ids = itertools.count(1)
_NOW = datetime(2026, 12, 22, tzinfo=timezone.utc)


def not_found(what: str) -> NotFoundError:
    return NotFoundError(f"{what} not found", status_code=404, code="NOT_FOUND")


@dataclass
class FakeProcessHandle:
    lines: list[str]

    async def logs(
        self, *, cursor: str | None = None, limit: int | None = None, encoding: str = "text"
    ) -> Any:
        frames = [
            LogFrame(cursor=str(i), channel="stderr", data=line + "\n", timestamp_ms=i)
            for i, line in enumerate(self.lines)
        ]
        return LogPage(items=tuple(frames), next_cursor=None, truncated_head=False, eof=True)


@dataclass
class FakeProcess:
    """``process.run`` runs ``handler`` on each argv; default: exit 0, no output."""

    handler: Handler = lambda argv: (0, "", "")
    commands: list[list[str]] = field(default_factory=list)
    runs: list[dict[str, Any]] = field(default_factory=list)
    logs: dict[str, list[str]] = field(default_factory=dict)
    reason_without_exit: str = "timed_out"

    async def run(
        self,
        command: str | None = None,
        *,
        argv: Sequence[str] | None = None,
        timeout: float | None = None,
        execution_timeout: float | None = None,
    ) -> ProcessResult:
        assert (
            command is None and argv is not None
        ), "the provider passes argv, never a shell string"
        self.commands.append(list(argv))
        self.runs.append({"timeout": timeout, "execution_timeout": execution_timeout})
        outcome = self.handler(list(argv))
        if isinstance(outcome, BaseException):
            raise outcome
        code, out, err = outcome
        reason = "exited" if code is not None else self.reason_without_exit
        return ProcessResult(
            reason=reason, process_id="p_1", exit_code=code, stdout=out, stderr=err
        )

    def connect(self, process: str, /) -> FakeProcessHandle:
        return FakeProcessHandle(self.logs.get(process, []))


@dataclass
class FakeFs:
    files: dict[str, bytes] = field(default_factory=dict)
    fail_on: Callable[[str], BaseException | None] = lambda path: None

    async def write_bytes(self, path: str, content: bytes, /, *, atomic: bool = False) -> None:
        if (error := self.fail_on(path)) is not None:
            raise error
        self.files[path] = bytes(content)


@dataclass
class FakePorts:
    sandbox: FakeRaw
    endpoints: dict[int, bool] = field(default_factory=dict)
    unexposed: list[int] = field(default_factory=list)

    def _url(self, port: int) -> str:
        return f"https://{port}-{self.sandbox.uuid}.{self.sandbox.preview_domain}"

    async def expose(self, port: int, /, *, public: bool = False) -> PreviewEndpoint:
        self.endpoints[port] = public
        return PreviewEndpoint(port=port, public=public, url=self._url(port))

    async def unexpose(self, port: int, /) -> None:
        self.endpoints.pop(port, None)
        self.unexposed.append(port)


@dataclass
class FakeDocker:
    """Docker's status for this boot: ready unless ``failure`` is set."""

    failure: BaseException | None = None
    waits: list[float] = field(default_factory=list)

    async def wait_until_ready(self, *, timeout: float = 60.0) -> DockerStatus:
        self.waits.append(timeout)
        if self.failure is not None:
            raise self.failure
        return DockerStatus(owner="daemon", raw_owner="daemon", state="ready", raw_state="ready")


def docker_not_ready(
    state: str = "failed", process_id: str | None = "p_dockerd"
) -> DockerNotReadyError:
    status = DockerStatus(
        owner="daemon", raw_owner="daemon", state=state, raw_state=state, process_id=process_id
    )
    return DockerNotReadyError(status)


def policy_info(
    *,
    block_all: bool = False,
    domains: Sequence[str] | None = None,
    cidrs: Sequence[str] = (),
    passthrough: Sequence[str] = (),
    revision: int = 1,
    status: str = "applied",
    proxy: bool = False,
) -> NetworkPolicyInfo:
    from daytona.v2.types import OutboundProxy

    desired = NetworkPolicy(
        version=2,
        block_all=block_all,
        allow_cidrs=tuple(cidrs),
        allow_domains=None if domains is None else tuple(domains),
        outbound_proxy=OutboundProxy(url="https://proxy.example:443") if proxy else None,
        passthrough_domains=tuple(passthrough),
    )
    return NetworkPolicyInfo(
        desired=desired,
        desired_revision=revision,
        etag=f"rev-{revision}",
        applied=desired,
        status=status,
    )


@dataclass
class FakeRaw:
    """A Daytona v2 ``AsyncSandbox``."""

    id: str = field(default_factory=lambda: f"sbx_{next(_ids)}")
    uuid: str = field(default_factory=lambda: f"5b1c0d{next(_ids):02d}-0000-4000-8000-000000000000")
    name: str | None = None
    labels: dict[str, str] = field(default_factory=dict)
    state: str = "started"
    preview_domain: str = "ash-1.proxy-x.example"
    process: FakeProcess = field(default_factory=FakeProcess)
    fs: FakeFs = field(default_factory=FakeFs)
    docker: FakeDocker = field(default_factory=FakeDocker)
    ports: FakePorts = field(init=False)
    policy: NetworkPolicyInfo = field(default_factory=policy_info)
    # Status the next policy reads report after an update, before it reads "applied".
    pending_reads: int = 0
    policy_updates: list[dict[str, Any]] = field(default_factory=list)
    # Raised by the next policy updates, one each, before they succeed.
    policy_update_failures: list[BaseException] = field(default_factory=list)
    deletes: int = 0
    delete_error: BaseException | None = None
    # Raised by the next deletes, one each, before they succeed.
    delete_failures: list[BaseException] = field(default_factory=list)
    # When set, a delete waits for it before doing anything.
    delete_gate: asyncio.Event | None = None
    waits: list[tuple[Any, float]] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.ports = FakePorts(self)

    async def delete(self, *, timeout: float = 60) -> None:
        if self.delete_gate is not None:
            await self.delete_gate.wait()
        self.deletes += 1
        if self.delete_failures:
            raise self.delete_failures.pop(0)
        if self.delete_error is not None:
            raise self.delete_error
        self.state = "destroyed"

    async def refresh_data(self) -> None:
        return None

    async def wait(self, *, until: Any = "started", timeout: float = 60) -> FakeRaw:
        self.waits.append((until, timeout))
        if self.state in ("error", "destroying", "destroyed"):
            raise SandboxTerminalStateError(self.id, self.state, operation="wait")  # type: ignore[arg-type]
        self.state = "started"
        return self

    async def get_network_policy(self) -> NetworkPolicyInfo:
        if self.pending_reads:
            self.pending_reads -= 1
            return NetworkPolicyInfo(
                desired=self.policy.desired,
                desired_revision=self.policy.desired_revision,
                etag=self.policy.etag,
                status="pending",
            )
        return self.policy

    async def update_network_policy(
        self, *, network_policy: Mapping[str, Any], if_match: str
    ) -> NetworkPolicyInfo:
        if self.policy_update_failures:
            raise self.policy_update_failures.pop(0)
        if if_match != self.policy.etag:
            raise PreconditionFailedError(
                "stale", status_code=412, code="STALE_NETWORK_POLICY_REVISION"
            )
        self.policy_updates.append(dict(network_policy))
        self.policy = policy_info(
            block_all=bool(network_policy.get("block_all")),
            domains=network_policy.get("allow_domains"),
            cidrs=network_policy.get("allow_cidrs", ()),
            passthrough=network_policy.get("passthrough_domains", ()),
            revision=self.policy.desired_revision + 1,
        )
        return self.policy


def make_image(name: str, status: str = "ready", *, error: str | None = None) -> Image:
    return Image(
        id=f"img_{next(_ids)}",
        name=name,
        status=status,
        region="us",
        anonymous=False,
        retention="permanent",
        raw_retention="permanent",
        sandbox_class="linux",
        available_in=("us",),
        origin="dockerfile",
        created_at=_NOW,
        updated_at=_NOW,
        error=error,
    )


@dataclass
class FakeImages:
    """``client.v2.images``: named images; a build is ``building`` until read ``reads_to_ready`` times."""

    images: dict[str, Image] = field(default_factory=dict)
    builds: list[dict[str, Any]] = field(default_factory=list)
    deleted: list[str] = field(default_factory=list)
    reads_to_ready: int = 1
    build_results: list[str] = field(default_factory=list)  # statuses the next builds end in
    # Raised by the next reads / builds, one each.
    get_failures: list[BaseException] = field(default_factory=list)
    build_failures: list[BaseException] = field(default_factory=list)
    _reads: dict[str, int] = field(default_factory=dict)
    _final: dict[str, str] = field(default_factory=dict)

    async def get(
        self, image_id: str, /, *, wait: str | None = None, timeout: float | None = None
    ) -> Image:
        if self.get_failures:
            raise self.get_failures.pop(0)
        for image in self.images.values():
            if image_id in (image.id, image.name):
                if image.status == "building":
                    self._reads[image.id] = self._reads.get(image.id, 0) + 1
                    if self._reads[image.id] >= self.reads_to_ready:
                        final = self._final.get(image.id, "ready")
                        error = "apt failed" if final == "failed" else None
                        image = replace(image, status=final, error=error)
                        self.images[str(image.name)] = image
                return image
        raise not_found(f"image {image_id}")

    async def build(
        self,
        builder: Any,
        /,
        *,
        name: str | None = None,
        idle_expiry_seconds: int | None = None,
        region: str | None = None,
        cpu_arch: str | None = None,
    ) -> Image:
        if self.build_failures:
            raise self.build_failures.pop(0)
        assert name is not None
        if name in self.images:
            raise ImageNameTakenError("taken", status_code=409, code="IMAGE_NAME_TAKEN")
        self.builds.append({"dockerfile": builder.to_dockerfile(), "name": name, "region": region})
        image = make_image(name, "building")
        if self.build_results:
            self._final[image.id] = self.build_results.pop(0)
        self.images[name] = image
        return image

    async def delete(self, image_id: str, /) -> None:
        self.deleted.append(image_id)
        for key, image in list(self.images.items()):
            if image.id == image_id:
                del self.images[key]


@dataclass
class FakeV2:
    """The ``.v2`` client of a ``FakeDaytona``. A create with a name it has seen returns that sandbox, as
    Daytona's name-derived idempotency key does; ``create_hook`` may raise, sleep or mutate first.
    """

    root: FakeDaytona
    images: FakeImages = field(default_factory=FakeImages)

    async def create(
        self,
        image: str | None = None,
        /,
        *,
        name: str | None = None,
        labels: Mapping[str, str] | None = None,
        resources: Any = None,
        lifecycle_policy: Any = None,
        network_policy: Any = None,
        region: str | None = None,
        wait_seconds: int = 60,
    ) -> FakeRaw:
        root = self.root
        call = {
            "image": image,
            "name": name,
            "labels": dict(labels or {}),
            "resources": resources,
            "lifecycle_policy": lifecycle_policy,
            "network_policy": network_policy,
            "region": region,
            "wait_seconds": wait_seconds,
        }
        root.creates.append(call)
        existing = next(
            (
                raw
                for raw in root.sandboxes.values()
                if raw.name == name and raw.state != "destroyed"
            ),
            None,
        )
        raw = existing or root.make_raw()
        if existing is None:
            raw.name = name
            raw.labels = {**dict(labels or {}), "name": name or ""}
            if network_policy is not None:
                raw.policy = policy_info(
                    block_all=bool(network_policy.get("block_all")),
                    domains=network_policy.get("allow_domains"),
                    cidrs=network_policy.get("allow_cidrs", ()),
                    passthrough=network_policy.get("passthrough_domains", ()),
                )
        if root.create_hook is not None:
            result = root.create_hook(call, raw)
            if asyncio.iscoroutine(result):
                await result
        root.sandboxes[raw.id] = raw
        return raw

    async def get(self, sandbox_id: str, /) -> FakeRaw:
        self.root.lookups.append(sandbox_id)
        if sandbox_id in self.root.sandboxes:
            return self.root.sandboxes[sandbox_id]
        raise not_found(f"sandbox {sandbox_id}")


@dataclass
class FakeDaytona:
    """A root ``AsyncDaytona``: resource calls go through ``.v2``, ``close`` stays on the root."""

    sandboxes: dict[str, FakeRaw] = field(default_factory=dict)
    creates: list[dict[str, Any]] = field(default_factory=list)
    create_hook: Callable[[dict[str, Any], FakeRaw], Any] | None = None
    closed: bool = False
    lookups: list[str] = field(default_factory=list)
    make_raw: Callable[[], FakeRaw] = FakeRaw
    v2: FakeV2 = field(init=False, repr=False)

    def __post_init__(self) -> None:
        self.v2 = FakeV2(self)

    async def close(self) -> None:
        self.closed = True
