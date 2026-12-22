"""Provider settings, sandbox sizing and lifetime, names and labels."""

from __future__ import annotations

import pytest
from agent_env.config.errors import ConfigError
from daytona.v2 import DISABLED

from agentenv_daytona.config import (
    LABEL_VALUE_MAX,
    MANAGED_LABEL,
    PORTS_LABEL,
    lifecycle_policy,
    parse_settings,
    sandbox_labels,
    sandbox_name,
    sandbox_resources,
)
from agentenv_daytona.image import DEFAULT_BASE_IMAGE, HOST_IMAGE_VERSION

SECTION = "[sandbox.providers.daytona-v2.config]"


def test_only_an_api_key_is_required() -> None:
    settings = parse_settings({"api_key": "k"})

    assert (settings.image, settings.region, settings.base_image) == (
        None,
        None,
        DEFAULT_BASE_IMAGE,
    )
    assert settings.egress_hosts == ()


def test_every_key_is_read() -> None:
    settings = parse_settings(
        {
            "api_key": "k",
            "region": "eu",
            "image": "my-dind",
            "egress_hosts": ["*.internal.example"],
        }
    )

    assert (settings.region, settings.image, settings.egress_hosts) == (
        "eu",
        "my-dind",
        ("*.internal.example",),
    )


@pytest.mark.parametrize(
    ("config", "message"),
    [
        ({}, "requires a non-empty 'api_key'"),
        ({"api_key": "  "}, "requires a non-empty 'api_key'"),
        ({"api_key": "k", "foo": 1}, "unknown key(s): ['foo']"),
        ({"api_key": "k", "image": 3}, "'image' must be a non-empty string"),
        ({"api_key": "k", "api_url": "https://d.example/api"}, "unknown key(s): ['api_url']"),
        ({"api_key": "k", "region": 3}, "'region' must be a non-empty string"),
        (
            {"api_key": "k", "image": "s", "base_image": "ubuntu:24.04"},
            "either 'image' or 'base_image'",
        ),
        ({"api_key": "k", "egress_hosts": "a.example"}, "'egress_hosts' must be a list"),
        ({"api_key": "k", "egress_hosts": ["*"]}, "'egress_hosts' must be a list"),
    ],
)
def test_bad_settings_name_the_section_and_the_problem(config: dict, message: str) -> None:
    with pytest.raises(ConfigError) as raised:
        parse_settings(config)

    assert SECTION in str(raised.value) and message in str(raised.value)


@pytest.mark.parametrize(("key", "replacement"), [("target", "'region'"), ("snapshot", "'image'")])
def test_the_removed_1x_keys_name_what_replaced_them(key: str, replacement: str) -> None:
    with pytest.raises(ConfigError) as raised:
        parse_settings({"api_key": "k", key: "x"})

    message = str(raised.value)
    assert SECTION in message and f"'{key}'" in message and replacement in message
    assert "v2 API" in message


def test_settings_repr_hides_the_api_key() -> None:
    assert "secret-key" not in repr(parse_settings({"api_key": "secret-key"}))


def test_resources_are_a_fixed_shape_in_cores_and_mib_raised_to_the_docker_floor() -> None:
    small = sandbox_resources(cpu=1.0, memory_mb=1024, disk_gb=3)
    large = sandbox_resources(cpu=5, memory_mb=8193, disk_gb=20.2)

    assert (small.cpu, small.cpu_max, small.memory_mib, small.memory_max_mib) == (
        1.0,
        1.0,
        4096,
        4096,
    )
    assert (small.disk_mib, small.disk_max_mib) == (10240, 10240)
    # 5 vCPUs are 2.5 cores; Daytona boots 2 vCPUs per core of the limit.
    assert (large.cpu, large.cpu_max, large.memory_mib, large.disk_mib) == (2.5, 2.5, 8193, 20685)
    assert (large.memory, large.disk) == (None, None)  # no deprecated GiB fields


def test_the_timeout_is_a_delete_on_timeout_lifetime_with_no_idle_timeout() -> None:
    assert lifecycle_policy(7200) == {
        "timeout_seconds": 7200,
        "on_timeout": "delete",
        "idle_expiry_seconds": DISABLED,
    }


def test_a_lifetime_is_never_clamped() -> None:
    assert lifecycle_policy(200_000)["timeout_seconds"] == 200_000
    with pytest.raises(ValueError, match="positive timeout"):
        lifecycle_policy(0)


def test_labels_carry_attribution_ports_and_the_managed_marker() -> None:
    attribution = {"run_id": "run 42/x", "team": "env-pod", "skip": None}

    labels = sandbox_labels(attribution, [8080, 5432], host_image=True)

    assert labels[MANAGED_LABEL] == "true"
    assert labels[PORTS_LABEL] == "8080,5432"
    assert labels["agentenv.host-image"] == HOST_IMAGE_VERSION
    assert labels["agentenv.attr.run_id"] == "run-42-x"
    assert labels["agentenv.attr.team"] == "env-pod"
    assert "agentenv.attr.skip" not in labels


def test_a_sandbox_booted_from_a_configured_image_carries_no_host_image_label() -> None:
    assert "agentenv.host-image" not in sandbox_labels({}, [], host_image=False)


def test_attribution_keys_with_nothing_label_safe_are_skipped() -> None:
    labels = sandbox_labels({"!!!": "x", "team": "env-pod"}, [], host_image=True)

    assert [key for key in labels if key.startswith("agentenv.attr.")] == ["agentenv.attr.team"]


def test_label_values_are_bounded() -> None:
    labels = sandbox_labels({"long": "v" * 1000}, [], host_image=True)

    assert len(labels["agentenv.attr.long"]) == LABEL_VALUE_MAX


def test_names_are_unique_prefixed_and_short() -> None:
    first = sandbox_name({"run_id": "r1", "pipeline_step": "task_box" * 20})
    second = sandbox_name({"run_id": "r1"})

    assert first.startswith("ae-") and second.startswith("ae-") and first != second
    assert len(first) <= 63 and first[-1] != "-"
