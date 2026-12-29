"""AgentEnv NetworkPolicy <-> a Daytona v2 network policy."""

from dataclasses import replace

import pytest
from agent_env.providers.sandbox_providers.sandbox import NetworkMode, NetworkPolicy
from daytona.v2.types import NetworkPolicyInfo

from agentenv_daytona.network import (
    MAX_ENTRIES,
    policy_from_info,
    policy_input,
    refusal,
    settled_policy,
    wait_for_policy,
)
from tests.unit_tests.fakes import FakeRaw, policy_info


def allow(*hosts: str, cidrs: tuple[str, ...] = ()) -> NetworkPolicy:
    return NetworkPolicy(mode=NetworkMode.ALLOWLIST, allow_hosts=hosts, allow_cidrs=cidrs)


@pytest.mark.parametrize(
    "policy",
    [
        NetworkPolicy(),
        allow(),
        allow("pypi.org", "*.github.com"),
        allow(cidrs=("10.0.0.0/8", "1.1.1.1/32")),
        # v2 takes hostnames and CIDRs together.
        allow("pypi.org", cidrs=("10.0.0.0/8",)),
        allow(*(f"h{i}.example.com" for i in range(MAX_ENTRIES))),
    ],
)
def test_enforceable_policies_are_not_refused(policy: NetworkPolicy) -> None:
    assert refusal(policy) is None


@pytest.mark.parametrize(
    ("policy", "reason"),
    [
        (allow("1.2.3.4"), "IP address"),
        (allow(cidrs=("2001:db8::/32",)), "IPv6"),
        (allow(cidrs=("not-a-cidr",)), "is not a CIDR"),
        (
            allow(*(f"h{i}.example.com" for i in range(MAX_ENTRIES)), cidrs=("10.0.0.0/8",)),
            str(MAX_ENTRIES),
        ),
    ],
)
def test_unenforceable_policies_name_why(policy: NetworkPolicy, reason: str) -> None:
    problem = refusal(policy)

    assert problem is not None and reason in problem


def test_allow_all_is_an_open_policy() -> None:
    assert policy_input(NetworkPolicy()) == {"block_all": False}


def test_an_empty_allowlist_blocks_everything() -> None:
    assert policy_input(allow()) == {"block_all": True}


def test_hosts_and_cidrs_go_into_one_blocking_policy() -> None:
    assert policy_input(allow("pypi.org", "*.github.com", cidrs=("10.0.0.0/8",))) == {
        "block_all": True,
        "allow_domains": ["pypi.org", "*.github.com"],
        "passthrough_domains": ["pypi.org", "*.github.com"],
        "allow_cidrs": ["10.0.0.0/8"],
    }


def test_every_allowlisted_host_is_also_a_tls_passthrough_domain() -> None:
    sent = policy_input(allow("pypi.org", "*.github.com"))

    assert sent["allow_domains"] == ["pypi.org", "*.github.com"]
    assert sent["passthrough_domains"] == sent["allow_domains"]


def test_a_cidr_only_allowlist_has_no_passthrough_domains() -> None:
    sent = policy_input(allow(cidrs=("10.0.0.0/8",)))

    assert sent == {"block_all": True, "allow_cidrs": ["10.0.0.0/8"]}
    assert "passthrough_domains" not in sent


@pytest.mark.parametrize(
    "policy",
    [
        NetworkPolicy(),
        allow(),
        allow("pypi.org", "*.github.com"),
        allow(cidrs=("10.0.0.0/8",)),
        allow("pypi.org", cidrs=("10.0.0.0/8",)),
    ],
)
def test_a_policy_reads_back_as_itself(policy: NetworkPolicy) -> None:
    sent = policy_input(policy)
    info = policy_info(
        block_all=bool(sent["block_all"]),
        domains=sent.get("allow_domains"),
        cidrs=sent.get("allow_cidrs", ()),
    )

    assert policy_from_info(info) == policy


def test_no_policy_reads_back_as_allow_all() -> None:
    assert policy_from_info(policy_info()) == NetworkPolicy()
    assert (
        policy_from_info(NetworkPolicyInfo(desired=None, desired_revision=0, etag="e"))
        == NetworkPolicy()
    )


def test_the_enforced_policy_is_read_not_the_one_asked_for() -> None:
    asked = policy_info(block_all=True, domains=["a.example", "b.example"])
    enforced = policy_info(block_all=True, domains=["a.example"])

    assert policy_from_info(replace(asked, applied=enforced.applied)) == allow("a.example")


@pytest.mark.parametrize("status", ["pending", "failed"])
def test_a_policy_not_applied_yet_or_failed_is_unknown(status: str) -> None:
    assert (
        policy_from_info(policy_info(block_all=True, domains=["a.example"], status=status)) is None
    )
    assert policy_from_info(replace(policy_info(block_all=True), applied=None)) is None


async def test_waiting_for_a_policy_that_stays_pending_fails_closed() -> None:
    raw = FakeRaw(pending_reads=10**6)

    with pytest.raises(RuntimeError, match="still applies the network policy"):
        await wait_for_policy(raw, timeout=0.01, interval=0.001)

    raw.pending_reads = 0
    assert (await settled_policy(raw, timeout=0.01)).status == "applied"


async def test_waiting_for_a_settled_policy_never_sleeps_past_its_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import agentenv_daytona.network as network

    clock = {"now": 0.0}
    pauses: list[float] = []

    async def pause(seconds: float) -> None:
        pauses.append(seconds)
        clock["now"] += seconds

    monkeypatch.setattr(network.time, "monotonic", lambda: clock["now"])
    monkeypatch.setattr(network.asyncio, "sleep", pause)

    info = await settled_policy(FakeRaw(pending_reads=10**6), timeout=1.0, interval=0.4)

    assert info.status == "pending" and pauses == [0.4, 0.4, pytest.approx(0.2)]


def test_a_policy_with_an_outbound_proxy_is_one_agentenv_cannot_express() -> None:
    assert policy_from_info(policy_info(block_all=True, domains=["a.example"], proxy=True)) is None
