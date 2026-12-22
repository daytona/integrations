"""The fakes against the installed Daytona SDK: every fake method exists on the real class with the same
parameters, and what the provider sends a create binds to the real signature and the SDK's own types.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable
from importlib.metadata import entry_points
from typing import Any, get_type_hints

import pytest
from daytona.v2 import LifecyclePolicyOptions, NetworkPolicyInput, Resources
from daytona.v2.daytona import AsyncDaytona as V2Client
from daytona.v2.docker import AsyncDockerService
from daytona.v2.filesystem import AsyncFileSystemService
from daytona.v2.ports import AsyncPortsService
from daytona.v2.process import AsyncProcessHandle, AsyncProcessService
from daytona.v2.sandbox import AsyncSandbox
from daytona.v2.services import AsyncImagesService

from agentenv_daytona.provider import DaytonaSandboxProvider
from agentenv_daytona.config import parse_settings
from tests.unit_tests.fakes import (
    FakeDaytona,
    FakeDocker,
    FakeFs,
    FakeImages,
    FakePorts,
    FakeProcess,
    FakeProcessHandle,
    FakeRaw,
    FakeV2,
)

PAIRS = [
    (FakeV2, V2Client, ["create", "get"]),
    (FakeImages, AsyncImagesService, ["get", "build", "delete"]),
    (
        FakeRaw,
        AsyncSandbox,
        ["delete", "refresh_data", "wait", "get_network_policy", "update_network_policy"],
    ),
    (FakeProcess, AsyncProcessService, ["run", "connect"]),
    (FakeProcessHandle, AsyncProcessHandle, ["logs"]),
    (FakeFs, AsyncFileSystemService, ["write_bytes"]),
    (FakePorts, AsyncPortsService, ["expose", "unexpose"]),
    (FakeDocker, AsyncDockerService, ["wait_until_ready"]),
]


def _params(method: Callable[..., Any]) -> dict[str, inspect.Parameter]:
    return {
        name: param
        for name, param in inspect.signature(method).parameters.items()
        if name != "self"
    }


@pytest.mark.parametrize(
    ("fake", "real", "method"),
    [(fake, real, method) for fake, real, methods in PAIRS for method in methods],
)
def test_each_fake_method_has_the_real_ones_parameters(fake: type, real: type, method: str) -> None:
    fake_params, real_params = _params(getattr(fake, method)), _params(getattr(real, method))

    assert inspect.iscoroutinefunction(getattr(fake, method)) == inspect.iscoroutinefunction(
        getattr(real, method)
    )
    for name, param in fake_params.items():
        assert name in real_params, f"{real.__name__}.{method} has no parameter {name!r}"
        assert param.kind == real_params[name].kind, f"{real.__name__}.{method}({name}) kind"
    required = [
        name
        for name, param in real_params.items()
        if param.default is inspect.Parameter.empty
        and param.kind not in (param.VAR_POSITIONAL, param.VAR_KEYWORD)
    ]
    assert set(required) <= set(fake_params), f"{real.__name__}.{method} requires {required}"


def test_the_sandbox_attributes_the_provider_reads_exist() -> None:
    for name in ("id", "name", "state", "labels", "process", "fs", "ports", "docker"):
        assert hasattr(AsyncSandbox, name), name


async def test_the_create_the_provider_sends_binds_to_the_real_signature_and_types() -> None:
    from agent_env.providers.sandbox_providers.sandbox import NetworkMode, NetworkPolicy

    fake = FakeDaytona()
    provider = DaytonaSandboxProvider(
        parse_settings({"api_key": "k"}), client_factory=lambda s: fake
    )
    policy = NetworkPolicy(
        mode=NetworkMode.ALLOWLIST, allow_hosts=("pypi.org",), allow_cidrs=("10.0.0.0/8",)
    )

    await provider.create_vm(setup_for_gateway=False, network_policy=policy, exposed_ports=[8080])

    call = dict(fake.creates[0])
    image = call.pop("image")
    inspect.signature(V2Client.create).bind(None, image, **call)
    assert isinstance(call["resources"], Resources)
    assert set(call["lifecycle_policy"]) <= set(get_type_hints(LifecyclePolicyOptions))
    assert set(call["network_policy"]) <= set(get_type_hints(NetworkPolicyInput))


def test_the_package_registers_only_the_daytona_v2_provider_name() -> None:
    names = [
        ep.name
        for ep in entry_points(group="agent_env.sandbox_providers")
        if ep.value.startswith("agentenv_daytona.")
    ]

    assert names == ["daytona-v2"]
