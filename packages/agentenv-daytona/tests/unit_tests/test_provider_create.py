"""DaytonaSandboxProvider: create, reconnect, cleanup and preview-domain learning."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from agent_env.providers.sandbox_providers.sandbox import (
    NetworkMode,
    NetworkPolicy,
    NetworkPolicyUnsupportedError,
)
from agent_env.providers.sandbox_providers.sandbox_provider import SandboxNotFoundError
from daytona import (
    DaytonaAuthenticationError,
    DaytonaConflictError,
    DaytonaError,
    DaytonaNotFoundError,
)
from daytona.v2 import (
    BadRequestError,
    DISABLED,
    LimitExceededError,
    QueueTimeoutError,
    RateLimitError,
    SandboxCreateConnectionError,
    SandboxCreateRequestTimeoutError,
    SandboxTerminalStateError,
    ServiceUnavailableError,
)

from agentenv_daytona import provider as provider_module
from agentenv_daytona.config import MANAGED_LABEL, PORTS_LABEL, parse_settings
from agentenv_daytona.image import host_image_name
from agentenv_daytona.provider import CREATE_WAIT_SECONDS, DaytonaSandboxProvider
from agentenv_daytona.sandbox import DaytonaSandbox
from tests.unit_tests.fakes import FakeDaytona, FakeProcess, FakeRaw, policy_info

PROXY = "*.ash-1.proxy-x.example"


@pytest.fixture(autouse=True)
def fresh_preview_hosts() -> Iterator[None]:
    provider_module.forget_preview_hosts()
    yield
    provider_module.forget_preview_hosts()


def allow(*hosts: str, cidrs: tuple[str, ...] = ()) -> NetworkPolicy:
    return NetworkPolicy(mode=NetworkMode.ALLOWLIST, allow_hosts=hosts, allow_cidrs=cidrs)


def make(
    client: FakeDaytona | None = None, **config: object
) -> tuple[DaytonaSandboxProvider, FakeDaytona]:
    fake = client or FakeDaytona()
    provider = DaytonaSandboxProvider(
        parse_settings({"api_key": "k", **config}), client_factory=lambda settings: fake
    )
    provider._RATE_LIMIT_BASE_DELAY = 0
    provider._RECLAIM_DELAY = 0
    return provider, fake


def first_create_only(hook: Callable[[dict[str, Any], FakeRaw], Any]) -> Callable[..., Any]:
    """``hook`` on the first create only, as a replay of the same create gets the sandbox back."""
    calls = {"n": 0}

    def once(call: dict[str, Any], raw: FakeRaw) -> Any:
        calls["n"] += 1
        return hook(call, raw) if calls["n"] == 1 else None

    return once


async def settle() -> None:
    for _ in range(100):
        await asyncio.sleep(0)


async def test_create_vm_boots_the_host_image_at_a_fixed_size_with_a_delete_on_timeout_lifetime() -> (
    None
):
    provider, fake = make()

    sandbox = await provider.create_vm(
        cpu=4,
        memory=8192,
        disk_size_gb=20,
        timeout=900,
        exposed_ports=[8080, 8080, 5432],
        setup_for_gateway=False,
        attribution={"run_id": "r1"},
    )

    [call] = fake.creates
    [build] = fake.v2.images.builds
    assert (
        build["name"] == host_image_name()
        and call["image"] == fake.v2.images.images[build["name"]].id
    )
    resources = call["resources"]
    assert (resources.cpu, resources.cpu_max, resources.memory_mib, resources.disk_mib) == (
        2,
        2,
        8192,
        20480,
    )
    assert call["lifecycle_policy"] == {
        "timeout_seconds": 900,
        "on_timeout": "delete",
        "idle_expiry_seconds": DISABLED,
    }
    assert call["network_policy"] is None and call["region"] is None
    assert call["wait_seconds"] == CREATE_WAIT_SECONDS
    assert call["labels"][MANAGED_LABEL] == "true" and call["labels"][PORTS_LABEL] == "8080,5432"
    assert call["labels"]["agentenv.attr.run_id"] == "r1" and call["name"].startswith("ae-")
    raw = fake.sandboxes[sandbox.sandbox_id]
    assert isinstance(sandbox, DaytonaSandbox) and (sandbox.type, sandbox.mode) == (
        "daytona-v2",
        "vm",
    )
    assert raw.ports.endpoints == {8080: True, 5432: True}
    assert sandbox.tunnel_urls == {
        8080: f"https://8080-{raw.uuid}.ash-1.proxy-x.example",
        5432: f"https://5432-{raw.uuid}.ash-1.proxy-x.example",
    }
    assert sandbox.network_policy == NetworkPolicy()


async def test_the_host_image_is_built_once_for_many_creates() -> None:
    provider, fake = make()

    await asyncio.gather(*(provider.create_vm(setup_for_gateway=False) for _ in range(3)))

    assert len(fake.v2.images.builds) == 1 and len({c["image"] for c in fake.creates}) == 1


async def test_a_configured_image_is_booted_as_is() -> None:
    provider, fake = make(image="my-dind")

    await provider.create_vm(setup_for_gateway=False)

    assert fake.creates[0]["image"] == "my-dind" and fake.v2.images.builds == []
    assert "agentenv.host-image" not in fake.creates[0]["labels"]


async def test_the_region_is_sent_with_the_create_and_the_image_build() -> None:
    provider, fake = make(region="eu", base_image="ubuntu:24.04")

    await provider.create_vm(setup_for_gateway=False)

    assert fake.creates[0]["region"] == "eu"
    assert fake.v2.images.builds[0]["region"] == "eu"
    assert fake.v2.images.builds[0]["name"] == host_image_name("ubuntu:24.04", "eu")


async def test_a_sandbox_not_started_when_the_create_returns_is_waited_for() -> None:
    provider, fake = make(FakeDaytona(make_raw=lambda: FakeRaw(state="creating")))

    sandbox = await provider.create_vm(setup_for_gateway=False)

    assert fake.sandboxes[sandbox.sandbox_id].waits == [("started", provider._START_TIMEOUT)]


async def test_create_sandbox_is_a_bare_vm_exposing_the_port() -> None:
    provider, fake = make()

    sandbox = await provider.create_sandbox(
        image_name="ignored:1", port=9000, env={"SECRET": "s"}, timeout=600
    )

    assert list(sandbox.tunnel_urls) == [9000]
    assert "SECRET" not in str(fake.creates[0])


async def test_setup_for_gateway_waits_for_docker_and_compose_after_create() -> None:
    provider, fake = make()

    sandbox = await provider.create_vm(exposed_ports=[8080])

    raw = fake.sandboxes[sandbox.sandbox_id]
    assert raw.docker.waits and ["sudo", "docker", "compose", "version"] in raw.process.commands


@pytest.mark.parametrize(
    ("image", "env"), [("ubuntu:24.04", None), (None, {"SEED": "1"})], ids=["image", "env-seed"]
)
async def test_an_image_override_or_its_env_seed_is_refused(
    image: str | None, env: dict[str, str] | None
) -> None:
    provider, fake = make()

    with pytest.raises(ValueError, match="image overrides"):
        await provider.create_vm(image=image, env=env)

    assert fake.creates == []


@pytest.mark.parametrize("policy", [allow("1.2.3.4"), allow(cidrs=("2001:db8::/32",))])
async def test_unenforceable_policies_are_refused_before_anything_is_created(
    policy: NetworkPolicy,
) -> None:
    provider, fake = make()

    assert not DaytonaSandboxProvider.supports_network_policy(policy)
    with pytest.raises(NetworkPolicyUnsupportedError):
        await provider.create_vm(network_policy=policy)

    assert fake.creates == [] and fake.v2.images.builds == []


async def test_hostnames_and_cidrs_are_enforced_together() -> None:
    provider, fake = make()

    sandbox = await provider.create_vm(
        network_policy=allow("pypi.org", cidrs=("10.0.0.0/8",)), setup_for_gateway=False
    )

    sent = fake.creates[0]["network_policy"]
    assert sent["block_all"] is True and sent["allow_cidrs"] == ["10.0.0.0/8"]
    assert {"pypi.org"} <= set(sent["allow_domains"])
    assert sent["passthrough_domains"] == sent["allow_domains"]
    assert sandbox.network_policy is not None and sandbox.network_policy.allow_cidrs == (
        "10.0.0.0/8",
    )


async def test_a_restricted_create_waits_for_its_policy_and_allows_configured_hosts() -> None:
    provider, fake = make(
        FakeDaytona(make_raw=lambda: FakeRaw(pending_reads=2)), egress_hosts=["*.internal.example"]
    )

    sandbox = await provider.create_vm(network_policy=allow("pypi.org"), setup_for_gateway=False)

    sent = fake.creates[0]["network_policy"]
    assert {"pypi.org", "*.internal.example"} <= set(sent["allow_domains"])
    assert sent["passthrough_domains"] == sent["allow_domains"]
    assert fake.sandboxes[sandbox.sandbox_id].pending_reads == 0


async def test_a_restricted_sandbox_learns_its_preview_domain_and_allows_it() -> None:
    provider, fake = make()

    sandbox = await provider.create_vm(
        network_policy=allow("pypi.org"), exposed_ports=[8080], setup_for_gateway=False
    )

    raw = fake.sandboxes[sandbox.sandbox_id]
    [update] = raw.policy_updates
    assert update["allow_domains"][0] == "pypi.org" and update["allow_domains"][-1] == PROXY
    assert update["passthrough_domains"] == update["allow_domains"]
    assert sandbox.network_policy is not None and PROXY in sandbox.network_policy.allow_hosts
    assert PROXY in DaytonaSandboxProvider.EGRESS_HOSTS
    assert PROXY in DaytonaSandboxProvider.effective_network_policy(allow("x.example")).allow_hosts


async def test_a_restricted_sandbox_with_no_ports_learns_the_domain_from_a_private_probe() -> None:
    provider, fake = make()

    sandbox = await provider.create_vm(network_policy=allow("pypi.org"), setup_for_gateway=False)

    raw = fake.sandboxes[sandbox.sandbox_id]
    assert raw.ports.endpoints == {} and raw.ports.unexposed == [provider_module._PROBE_PORT]
    assert sandbox.network_policy is not None and PROXY in sandbox.network_policy.allow_hosts


async def test_a_domain_learned_earlier_goes_into_the_create_itself() -> None:
    provider, fake = make()
    await provider.create_vm(exposed_ports=[8080], setup_for_gateway=False)

    sandbox = await provider.create_vm(network_policy=allow("pypi.org"), setup_for_gateway=False)

    created = fake.creates[1]["network_policy"]
    assert {PROXY} <= set(created["allow_domains"])
    assert created["passthrough_domains"] == created["allow_domains"]
    assert fake.sandboxes[sandbox.sandbox_id].policy_updates == []


async def test_an_open_sandbox_with_no_ports_exposes_nothing() -> None:
    provider, fake = make()

    sandbox = await provider.create_vm(setup_for_gateway=False)

    raw = fake.sandboxes[sandbox.sandbox_id]
    assert raw.ports.endpoints == {} and raw.ports.unexposed == []


async def test_a_lifetime_beyond_the_plan_maximum_is_a_clear_error() -> None:
    def refuse(call: dict[str, Any], raw: FakeRaw) -> None:
        raise BadRequestError(
            "bad request: timeout_seconds (90000) exceeds the organization's plan maximum (86400)",
            status_code=400,
            code="BAD_REQUEST",
        )

    provider, fake = make(FakeDaytona(create_hook=refuse))

    with pytest.raises(
        ValueError, match=r"90000 seconds.*plan maximum sandbox lifetime \(86400 seconds\)"
    ):
        await provider.create_vm(timeout=90000, setup_for_gateway=False)

    assert len(fake.creates) == 1  # refused outright: nothing to reclaim


@pytest.mark.parametrize(
    "message",
    [
        'bad request: invalid network policy: allow_domains entry "x_y.example" is not a hostname',
        "bad request: network policy has more than 128 allow_domains and allow_cidrs",
    ],
)
async def test_daytona_refusing_the_egress_policy_is_a_policy_error(message: str) -> None:
    def refuse(call: dict[str, Any], raw: FakeRaw) -> None:
        raise BadRequestError(message, status_code=400, code="BAD_REQUEST")

    provider, _ = make(FakeDaytona(create_hook=refuse))

    with pytest.raises(NetworkPolicyUnsupportedError):
        await provider.create_vm(network_policy=allow("pypi.org"), setup_for_gateway=False)


async def test_an_unrelated_refusal_of_a_restricted_create_keeps_its_own_error() -> None:
    def refuse(call: dict[str, Any], raw: FakeRaw) -> None:
        raise BadRequestError(
            "bad request: cpu_max exceeds 64", status_code=400, code="BAD_REQUEST"
        )

    provider, _ = make(FakeDaytona(create_hook=refuse))

    with pytest.raises(BadRequestError):
        await provider.create_vm(network_policy=allow("pypi.org"), setup_for_gateway=False)


async def test_a_create_whose_answer_was_lost_is_sent_again_and_returns_the_same_sandbox() -> None:
    made: list[FakeRaw] = []

    def lose_answer(call: dict[str, Any], raw: FakeRaw) -> None:
        # Daytona made the sandbox; only its answer was lost.
        fake.sandboxes[raw.id] = raw
        made.append(raw)
        raise SandboxCreateRequestTimeoutError("key-1")

    provider, fake = make(FakeDaytona(create_hook=first_create_only(lose_answer)))

    sandbox = await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == 2 and fake.creates[0]["name"] == fake.creates[1]["name"]
    assert sandbox.sandbox_id == made[0].id and list(fake.sandboxes) == [made[0].id]
    assert made[0].deletes == 0


async def test_a_caller_cancelled_while_a_lost_create_waits_to_be_sent_again_reclaims_it() -> None:
    def lose_answer(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        raise SandboxCreateRequestTimeoutError("key-1")

    provider, fake = make(FakeDaytona(create_hook=first_create_only(lose_answer)))
    provider._RATE_LIMIT_BASE_DELAY = 30  # the backoff the caller is cancelled in
    task = asyncio.ensure_future(provider.create_vm(setup_for_gateway=False))
    while not fake.sandboxes:
        await asyncio.sleep(0)
    await settle()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await settle()

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1 and fake.creates[-1]["wait_seconds"] == 0


async def test_a_create_that_never_gets_an_answer_is_reclaimed() -> None:
    def lose_answer(call: dict[str, Any], raw: FakeRaw) -> None:
        if call["wait_seconds"]:
            fake.sandboxes[raw.id] = raw
            raise SandboxCreateConnectionError("key-1", "connection reset")

    provider, fake = make(FakeDaytona(create_hook=lose_answer))

    with pytest.raises(SandboxCreateConnectionError):
        await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == provider._RATE_LIMIT_ATTEMPTS + 1  # the last one reclaims
    assert fake.creates[-1]["wait_seconds"] == 0
    assert [raw.state for raw in fake.sandboxes.values()] == ["destroyed"]


async def test_a_create_that_fails_after_making_a_sandbox_reclaims_and_deletes_it() -> None:
    def made_then_failed(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        raise ServiceUnavailableError("unavailable", status_code=503, code="UNAVAILABLE")

    provider, fake = make(FakeDaytona(create_hook=first_create_only(made_then_failed)))

    with pytest.raises(ServiceUnavailableError):
        await provider.create_vm(setup_for_gateway=False)

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1 and fake.creates[1]["wait_seconds"] == 0


async def test_a_sandbox_that_failed_to_start_is_deleted_by_its_id() -> None:
    def failed(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        raw.state = "error"
        raise SandboxTerminalStateError(raw.id, "error", operation="create")

    provider, fake = make(FakeDaytona(create_hook=failed))

    with pytest.raises(SandboxTerminalStateError):
        await provider.create_vm(setup_for_gateway=False)

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1 and len(fake.creates) == 1


async def test_a_create_that_times_out_in_the_capacity_queue_is_deleted_by_its_id() -> None:
    def queued_out(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        raw.state = "error"
        raise QueueTimeoutError(
            raw.id, "error", raw_state="failed", reason="queue_timed_out", operation="create"
        )

    provider, fake = make(FakeDaytona(create_hook=queued_out))

    with pytest.raises(QueueTimeoutError):
        await provider.create_vm(setup_for_gateway=False)

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1 and len(fake.creates) == 1


async def test_a_busy_api_is_tried_again_after_its_hint_even_a_zero_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pauses: list[float] = []

    async def pause(seconds: float) -> None:
        pauses.append(seconds)

    monkeypatch.setattr(provider_module.lifecycle.asyncio, "sleep", pause)
    failures = [
        RateLimitError("overloaded", status_code=429, code="OVERLOADED", retry_after_seconds=0)
    ]

    def throttle(call: dict[str, Any], raw: FakeRaw) -> None:
        if failures:
            raise failures.pop(0)

    provider, fake = make(FakeDaytona(create_hook=throttle))
    provider._RATE_LIMIT_BASE_DELAY = 5

    sandbox = await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == 2 and sandbox.sandbox_id in fake.sandboxes
    assert pauses == [0]


async def test_a_sandbox_that_fails_while_the_create_waits_for_it_is_deleted() -> None:
    provider, fake = make(FakeDaytona(make_raw=lambda: FakeRaw(state="error")))

    with pytest.raises(SandboxTerminalStateError):
        await provider.create_vm(setup_for_gateway=False)

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1


async def test_a_failed_sandbox_whose_lookup_fails_once_is_still_deleted() -> None:
    def failed(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        raw.state = "error"
        raise SandboxTerminalStateError(raw.id, "error", operation="create")

    provider, fake = make(FakeDaytona(create_hook=failed))
    real_get = fake.v2.get
    lookups = {"n": 0}

    async def flaky_get(sandbox_id: str, /) -> FakeRaw:
        lookups["n"] += 1
        if lookups["n"] == 1:
            raise ServiceUnavailableError("unavailable", status_code=503, code="UNAVAILABLE")
        return await real_get(sandbox_id)

    fake.v2.get = flaky_get  # type: ignore[method-assign]

    with pytest.raises(SandboxTerminalStateError):
        await provider.create_vm(setup_for_gateway=False)

    [raw] = fake.sandboxes.values()
    assert raw.deletes == 1 and lookups["n"] == 2


async def test_a_busy_api_that_never_clears_gives_up() -> None:
    def throttle(call: dict[str, Any], raw: FakeRaw) -> None:
        raise RateLimitError(
            "slow down", status_code=429, code="RATE_LIMITED", retry_after_seconds=0
        )

    provider, fake = make(FakeDaytona(create_hook=throttle))

    with pytest.raises(RateLimitError):
        await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == provider._RATE_LIMIT_ATTEMPTS


async def test_an_organization_at_its_limit_is_not_retried() -> None:
    def full(call: dict[str, Any], raw: FakeRaw) -> None:
        raise LimitExceededError("limit", status_code=429, limit="max_concurrent_sandboxes")

    provider, fake = make(FakeDaytona(create_hook=full))

    with pytest.raises(LimitExceededError):
        await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == 1


async def test_a_create_the_api_rejected_outright_reclaims_nothing() -> None:
    def reject(call: dict[str, Any], raw: FakeRaw) -> None:
        raise DaytonaAuthenticationError("Invalid credentials")

    provider, fake = make(FakeDaytona(create_hook=reject))

    with pytest.raises(DaytonaAuthenticationError):
        await provider.create_vm(setup_for_gateway=False)

    assert len(fake.creates) == 1 and fake.lookups == []


def _failing_process() -> FakeProcess:
    return FakeProcess(
        handler=lambda argv: (1, "", "compose missing") if "compose" in argv else (0, "", "")
    )


async def test_a_failed_setup_deletes_the_sandbox() -> None:
    provider, fake = make()
    fake.make_raw = lambda: FakeRaw(process=_failing_process())

    with pytest.raises(RuntimeError):
        await provider.create_vm(exposed_ports=[8080])

    assert [raw.deletes for raw in fake.sandboxes.values()] == [1]


async def test_a_failed_setup_retries_a_delete_that_fails_once() -> None:
    provider, fake = make()
    fake.make_raw = lambda: FakeRaw(
        process=_failing_process(), delete_failures=[DaytonaError("502")]
    )

    with pytest.raises(RuntimeError):
        await provider.create_vm(exposed_ports=[8080])

    (raw,) = fake.sandboxes.values()
    assert (raw.deletes, raw.state) == (2, "destroyed")


CONFLICT = DaytonaConflictError("Sandbox state change in progress")


async def test_cleanup_waits_out_a_409_from_another_state_change_and_still_deletes() -> None:
    provider, fake = make()
    fake.make_raw = lambda: FakeRaw(process=_failing_process(), delete_failures=[CONFLICT])

    with pytest.raises(RuntimeError):
        await provider.create_vm(exposed_ports=[8080])

    (raw,) = fake.sandboxes.values()
    assert (raw.deletes, raw.state) == (2, "destroyed")


async def test_cleanup_takes_a_409_for_a_sandbox_already_being_deleted_as_done() -> None:
    provider, fake = make()

    def destroying() -> FakeRaw:
        raw = FakeRaw(process=_failing_process(), delete_failures=[CONFLICT])
        raw.refresh_data = lambda: _set_state(raw, "destroying")  # type: ignore[method-assign]
        return raw

    fake.make_raw = destroying

    with pytest.raises(RuntimeError):
        await provider.create_vm(exposed_ports=[8080])

    (raw,) = fake.sandboxes.values()
    assert raw.deletes == 1


async def _set_state(raw: FakeRaw, state: str) -> None:
    raw.state = state


async def test_a_create_cancelled_in_flight_deletes_the_sandbox_once_it_exists() -> None:
    started, release = asyncio.Event(), asyncio.Event()

    async def slow(call: dict[str, Any], raw: FakeRaw) -> None:
        started.set()
        await release.wait()

    provider, fake = make(FakeDaytona(create_hook=first_create_only(slow)))
    task = asyncio.ensure_future(provider.create_vm(setup_for_gateway=False))
    await started.wait()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    release.set()
    await settle()

    assert [raw.deletes for raw in fake.sandboxes.values()] == [1]


async def test_a_cancelled_create_retries_a_delete_that_fails_once() -> None:
    started, release = asyncio.Event(), asyncio.Event()

    async def slow(call: dict[str, Any], raw: FakeRaw) -> None:
        raw.delete_failures.append(DaytonaError("502"))
        started.set()
        await release.wait()

    provider, fake = make(FakeDaytona(create_hook=first_create_only(slow)))
    task = asyncio.ensure_future(provider.create_vm(setup_for_gateway=False))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    release.set()
    await settle()

    (raw,) = fake.sandboxes.values()
    assert (raw.deletes, raw.state) == (2, "destroyed")


async def test_a_caller_cancelled_as_the_create_finishes_is_not_held_up_by_the_cleanup() -> None:
    gate = asyncio.Event()
    caller: list[asyncio.Task[DaytonaSandbox]] = []

    async def cancel_the_caller(call: dict[str, Any], raw: FakeRaw) -> None:
        raw.delete_gate = gate
        caller[0].cancel()

    provider, fake = make(FakeDaytona(create_hook=first_create_only(cancel_the_caller)))
    caller.append(asyncio.ensure_future(provider.create_vm(setup_for_gateway=False)))

    done, _ = await asyncio.wait(caller, timeout=1)

    assert done and caller[0].cancelled()
    gate.set()
    await settle()
    assert [raw.deletes for raw in fake.sandboxes.values()] == [1]


async def test_a_caller_cancelled_as_the_create_fails_still_gets_the_sandbox_reclaimed() -> None:
    caller: list[asyncio.Task[DaytonaSandbox]] = []

    async def cancel_then_fail(call: dict[str, Any], raw: FakeRaw) -> None:
        fake.sandboxes[raw.id] = raw
        caller[0].cancel()
        raise ServiceUnavailableError("unavailable", status_code=503, code="UNAVAILABLE")

    provider, fake = make(FakeDaytona(create_hook=first_create_only(cancel_then_fail)))
    caller.append(asyncio.ensure_future(provider.create_vm(setup_for_gateway=False)))

    with pytest.raises(asyncio.CancelledError):
        await caller[0]
    await settle()

    assert [raw.deletes for raw in fake.sandboxes.values()] == [1]


async def test_reconnect_restores_ports_urls_and_policy() -> None:
    provider, fake = make()
    created = await provider.create_vm(
        network_policy=allow("pypi.org"), exposed_ports=[8080], setup_for_gateway=False
    )

    other, _ = make(fake)
    again = await other.get_sandbox(created.sandbox_id)

    assert (again.sandbox_id, again.tunnel_urls, again.network_policy) == (
        created.sandbox_id,
        created.tunnel_urls,
        created.network_policy,
    )


async def test_reconnect_to_an_unexpressible_policy_leaves_it_unknown() -> None:
    provider, fake = make()
    created = await provider.create_vm(setup_for_gateway=False)
    fake.sandboxes[created.sandbox_id].policy = policy_info(
        block_all=True, domains=["a.example"], proxy=True
    )

    again = await provider.get_sandbox(created.sandbox_id)

    assert again.network_policy is None


async def test_reconnect_to_a_policy_daytona_failed_to_apply_leaves_it_unknown() -> None:
    provider, fake = make()
    created = await provider.create_vm(setup_for_gateway=False)
    fake.sandboxes[created.sandbox_id].policy = policy_info(
        block_all=True, domains=["a.example"], status="failed"
    )

    again = await provider.get_sandbox(created.sandbox_id)

    assert again.network_policy is None


async def test_reconnect_to_a_deleted_sandbox_is_not_found_for_teardown_and_daytona_alike() -> None:
    provider, fake = make()
    created = await provider.create_vm(setup_for_gateway=False)
    await created.terminate()

    for sandbox_id in (created.sandbox_id, "sbx_never_made"):
        with pytest.raises(SandboxNotFoundError) as raised:
            await provider.get_sandbox(sandbox_id)
        assert isinstance(raised.value, DaytonaNotFoundError)


async def test_teardown_by_id_of_a_deleted_sandbox_is_done() -> None:
    provider, fake = make()
    created = await provider.create_vm(setup_for_gateway=False)
    await created.terminate()

    await provider.terminate_sandbox(created.sandbox_id)

    assert fake.sandboxes[created.sandbox_id].deletes == 1


async def test_reconnect_widens_a_restricted_allowlist_to_a_new_preview_domain() -> None:
    provider, fake = make()
    created = await provider.create_vm(
        network_policy=allow("pypi.org"), exposed_ports=[8080], setup_for_gateway=False
    )
    raw = fake.sandboxes[created.sandbox_id]
    raw.preview_domain = "moved.proxy-z.example"

    again = await provider.get_sandbox(created.sandbox_id)

    assert again.network_policy is not None
    assert "*.moved.proxy-z.example" in again.network_policy.allow_hosts
    assert raw.policy.desired is not None
    assert "*.moved.proxy-z.example" in (raw.policy.desired.allow_domains or ())
    update = raw.policy_updates[-1]
    assert update["passthrough_domains"] == update["allow_domains"]
    assert raw.policy.desired.passthrough_domains == tuple(update["passthrough_domains"])


async def test_close_closes_the_client() -> None:
    provider, fake = make()
    await provider.create_vm(setup_for_gateway=False)

    await provider.close()

    assert fake.closed
