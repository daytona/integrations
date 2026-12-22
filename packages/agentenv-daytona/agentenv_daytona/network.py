"""AgentEnv ``NetworkPolicy`` <-> a Daytona sandbox's network policy.

Daytona blocks all egress but an allowlist of hostnames (``*.`` wildcards) and IPv4 CIDRs, up to 128 entries
together. A policy is translated exactly or refused; nothing is resolved or dropped.
"""

from __future__ import annotations

import asyncio
import time
from ipaddress import ip_address, ip_network
from typing import Any

from agent_env.providers.sandbox_providers.sandbox import NetworkMode, NetworkPolicy
from daytona.v2 import NetworkPolicyInput

MAX_ENTRIES = 128


def _is_ip(entry: str) -> bool:
    try:
        ip_address(entry)
    except ValueError:
        return False
    return True


def refusal(policy: NetworkPolicy) -> str | None:
    """Why Daytona cannot enforce ``policy``, or None when it can."""
    if not policy.restricts_egress:
        return None
    hosts, cidrs = policy.allow_hosts, policy.allow_cidrs
    if ips := [host for host in hosts if _is_ip(host)]:
        return f"Daytona allows hostnames, not IP addresses, as hosts (allow 'x.x.x.x/32' instead): {ips}"
    if len(hosts) + len(cidrs) > MAX_ENTRIES:
        return (
            f"Daytona allows at most {MAX_ENTRIES} hostnames and CIDRs together, "
            f"got {len(hosts) + len(cidrs)}"
        )
    for cidr in cidrs:
        try:
            network = ip_network(cidr, strict=False)
        except ValueError:
            return f"{cidr!r} is not a CIDR"
        if network.version == 6:
            return f"Daytona filters IPv4 only; {cidr!r} is IPv6"
    return None


def policy_input(policy: NetworkPolicy) -> NetworkPolicyInput:
    """``policy`` as Daytona's policy, for a create or an update; ``refusal(policy)`` must be None."""
    if not policy.restricts_egress:
        return {"block_all": False}
    restricted: NetworkPolicyInput = {"block_all": True}
    if policy.allow_hosts:
        restricted["allow_domains"] = list(policy.allow_hosts)
    if policy.allow_cidrs:
        restricted["allow_cidrs"] = list(policy.allow_cidrs)
    return restricted


def intercepts_https(policy: NetworkPolicy | None) -> bool:
    """Whether Daytona's egress proxy re-signs the sandbox's HTTPS: it does under a hostname allowlist."""
    return policy is not None and policy.restricts_egress and bool(policy.allow_hosts)


def policy_from_info(info: Any) -> NetworkPolicy | None:
    """The policy Daytona enforces on a sandbox, or None when that is not known: a change still being
    applied, one that failed, or a policy AgentEnv cannot express (an outbound proxy, which this provider
    never sets). Callers fail closed on None."""
    desired, applied = getattr(info, "desired", None), getattr(info, "applied", None)
    if desired is None and applied is None:
        return NetworkPolicy()  # never given a policy
    if applied is None or getattr(info, "status", None) in ("pending", "failed"):
        return None
    if getattr(applied, "outbound_proxy", None) is not None:
        return None
    if not applied.block_all:
        return NetworkPolicy()
    return NetworkPolicy(
        mode=NetworkMode.ALLOWLIST,
        allow_hosts=tuple(applied.allow_domains or ()),
        allow_cidrs=tuple(applied.allow_cidrs or ()),
    )


POLICY_TIMEOUT = 60.0


async def settled_policy(
    raw: Any, *, timeout: float = POLICY_TIMEOUT, interval: float = 0.25
) -> Any:
    """The sandbox's network policy once Daytona is no longer applying a change (it applies changes
    asynchronously, in about a second), or as it stands when ``timeout`` runs out."""
    deadline = time.monotonic() + timeout
    while (info := await raw.get_network_policy()).status == "pending":
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        await asyncio.sleep(min(interval, remaining))
    return info


async def wait_for_policy(
    raw: Any, *, timeout: float = POLICY_TIMEOUT, interval: float = 0.25
) -> Any:
    """The sandbox's network policy once Daytona has applied the latest change. One it failed to apply, or
    still applies after ``timeout``, raises: the sandbox's egress would be unknown."""
    info = await settled_policy(raw, timeout=timeout, interval=interval)
    if info.status == "failed":
        raise RuntimeError(
            f"Daytona could not apply the network policy of sandbox {raw.id}: {info.error}"
        )
    if info.status == "pending":
        raise RuntimeError(
            f"Daytona still applies the network policy of sandbox {raw.id} after {timeout:.0f}s"
        )
    return info
