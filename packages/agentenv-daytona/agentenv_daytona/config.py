"""Provider settings, and how an AgentEnv request becomes a sandbox's size, lifetime, name and labels."""

from __future__ import annotations

import math
import re
import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

from agent_env.config.errors import ConfigError
from daytona.v2 import DISABLED, LifecyclePolicyOptions, Resources

from agentenv_daytona.image import DEFAULT_BASE_IMAGE, HOST_IMAGE_VERSION

# The name AgentEnv knows this provider by. AgentEnv 0.9.1353 and later ship a built-in provider called
# ``daytona`` (on Daytona's v0 API), which a plugin cannot replace.
PROVIDER_NAME = "daytona-v2"
SECTION = f"[sandbox.providers.{PROVIDER_NAME}.config]"
CONFIG_KEYS = ("api_key", "region", "image", "base_image", "egress_hosts")
# Keys of the 1.x (Daytona v0) releases, and what replaced them.
REMOVED_KEYS = {
    "target": "it is now 'region' (a Daytona region, e.g. \"us\")",
    "snapshot": "boot your own Docker-capable image with 'image' (a Daytona image name or id)",
}

# Docker-in-Docker floor: 1 core (2 vCPUs) and 4 GiB; 10 GiB is Daytona's smallest disk guarantee.
MIN_CORES = 1.0
MIN_MEMORY_MIB = 4096
MIN_DISK_MIB = 10240

MANAGED_LABEL = "agentenv.managed"
PORTS_LABEL = "agentenv.ports"
HOST_IMAGE_LABEL = "agentenv.host-image"
ATTRIBUTION_LABEL_PREFIX = "agentenv.attr."
LABEL_VALUE_MAX = 255
_NAME_MAX = 63
_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")


@dataclass(frozen=True)
class Settings:
    """``[sandbox.providers.daytona-v2.config]``, parsed. The key never appears in ``repr``."""

    api_key: str = field(repr=False)
    region: str | None = None
    image: str | None = None
    base_image: str = DEFAULT_BASE_IMAGE
    egress_hosts: tuple[str, ...] = ()


def _optional_string(config: Mapping[str, Any], key: str) -> str | None:
    value = config.get(key)
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{SECTION} '{key}' must be a non-empty string")
    return value.strip()


def parse_settings(config: Mapping[str, Any]) -> Settings:
    """Parse the provider's config table, refusing anything it does not understand."""
    if removed := sorted(set(config) & set(REMOVED_KEYS)):
        raise ConfigError(
            f"{SECTION} no longer takes {removed} (agentenv-daytona 2.0 moved to Daytona's v2 API): "
            + "; ".join(f"'{key}': {REMOVED_KEYS[key]}" for key in removed)
        )
    if unknown := sorted(set(config) - set(CONFIG_KEYS)):
        raise ConfigError(f"{SECTION} has unknown key(s): {unknown}")
    api_key = config.get("api_key")
    if not isinstance(api_key, str) or not api_key.strip():
        raise ConfigError(
            f"{SECTION} requires a non-empty 'api_key' (e.g. \"env:DAYTONA_API_KEY\")"
        )
    region, image, base_image = (
        _optional_string(config, "region"),
        _optional_string(config, "image"),
        _optional_string(config, "base_image"),
    )
    if image and base_image:
        raise ConfigError(f"{SECTION} takes either 'image' or 'base_image', not both")
    hosts = config.get("egress_hosts", [])
    if not isinstance(hosts, list) or not all(
        isinstance(h, str) and h.strip() and h.strip() != "*" for h in hosts
    ):
        raise ConfigError(f"{SECTION} 'egress_hosts' must be a list of hostnames (no bare '*')")
    return Settings(
        api_key=api_key.strip(),
        region=region,
        image=image,
        base_image=base_image or DEFAULT_BASE_IMAGE,
        egress_hosts=tuple(h.strip() for h in hosts),
    )


def sandbox_resources(*, cpu: float, memory_mb: int, disk_gb: float) -> Resources:
    """A fixed shape for the request, raised to the Docker floor. AgentEnv counts vCPUs and Daytona cores
    (2 vCPUs each, in steps of half a core), so 3 vCPUs become 1.5 cores."""
    cores = max(MIN_CORES, math.ceil(cpu) / 2)
    memory = max(MIN_MEMORY_MIB, math.ceil(memory_mb))
    disk = max(MIN_DISK_MIB, math.ceil(disk_gb * 1024))
    return Resources(
        cpu=cores,
        cpu_max=cores,
        memory_mib=memory,
        memory_max_mib=memory,
        disk_mib=disk,
        disk_max_mib=disk,
    )


def lifecycle_policy(timeout_seconds: int) -> LifecyclePolicyOptions:
    """AgentEnv's sandbox ``timeout`` as the sandbox's hard lifetime, deleted when it ends. An idle
    timeout the project sets by default is turned off: a sandbox waiting on an agent is idle, not done.
    """
    if timeout_seconds < 1:
        raise ValueError(f"a Daytona sandbox needs a positive timeout, got {timeout_seconds}")
    return {
        "timeout_seconds": int(timeout_seconds),
        "on_timeout": "delete",
        "idle_expiry_seconds": DISABLED,
    }


def _slug(value: object) -> str:
    return _UNSAFE.sub("-", str(value)).strip("-")


def sandbox_labels(
    attribution: Mapping[str, Any], ports: Iterable[int], *, host_image: bool
) -> dict[str, str]:
    """Labels for attribution, reconnect (ports), sweeping (the managed marker) and, on a sandbox booted from
    the host image rather than a configured ``image``, the recipe version that built it."""
    labels = {MANAGED_LABEL: "true", PORTS_LABEL: ",".join(str(port) for port in ports)}
    if host_image:
        labels[HOST_IMAGE_LABEL] = HOST_IMAGE_VERSION
    for key, value in attribution.items():
        if (
            value is not None
            and (key_slug := _slug(key))
            and (slug := _slug(value)[:LABEL_VALUE_MAX])
        ):
            labels[f"{ATTRIBUTION_LABEL_PREFIX}{key_slug}"] = slug
    return labels


def sandbox_name(attribution: Mapping[str, Any]) -> str:
    """``ae-<random>`` plus the attribution values in key order: unique, findable by people. A create is
    idempotent per name, so a repeated create returns the sandbox the first one made."""
    slugs = [
        re.sub(r"[^A-Za-z0-9-]+", "-", str(attribution[key])).strip("-")
        for key in sorted(attribution)
        if attribution[key] is not None
    ]
    return "-".join(["ae", uuid.uuid4().hex[:8], *filter(None, slugs)])[:_NAME_MAX].rstrip("-")
