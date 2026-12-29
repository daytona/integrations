"""Live tests of the daytona-v2 provider against real Daytona sandboxes."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import os
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from agent_env.providers.sandbox_providers.sandbox import NetworkMode, NetworkPolicy
from agent_env.providers.sandbox_providers.sandbox_provider import (
    SandboxNotFoundError,
    build_sandbox_provider,
)
from daytona import DaytonaNotFoundError

from agentenv_daytona import DaytonaSandbox
from agentenv_daytona.network import policy_from_info
from tests.integration_tests.conftest import LIVE, PROVIDER, SESSION, SESSION_LABEL

PORT = 8080
pytestmark = [LIVE, pytest.mark.asyncio(loop_scope="module")]
# Docker Hub, which the restricted sandboxes pull their test images from.
# registry-1.docker.io redirects layer blobs; the target depends on the
# client's network. From this environment, python:3.12-slim redirected every
# blob to the S3 host below. Other clients are sent to the CDN or R2 hosts.
DOCKER_HUB = (
    "registry-1.docker.io",
    "auth.docker.io",
    "index.docker.io",
    "production.cloudflare.docker.com",
    "production.cloudfront.docker.com",
    "docker-images-prod.s3.dualstack.us-east-1.amazonaws.com",
    "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
)
PYTHON_IMAGE = "python:3.12-slim"
FETCH = (
    'python -c "import urllib.request as u; '
    "print(u.urlopen('https://pypi.org/simple/', timeout=20).status)\""
)


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def vm(live_config: Path) -> AsyncIterator[DaytonaSandbox]:
    sandbox = await build_sandbox_provider(PROVIDER).create_vm(
        cpu=2, memory=4096, exposed_ports=[PORT], timeout=1800
    )
    assert isinstance(sandbox, DaytonaSandbox)
    try:
        yield sandbox
    finally:
        await sandbox.terminate()


async def test_vm_runs_docker_serves_a_public_port_takes_uploads_and_reconnects(
    vm: DaytonaSandbox,
) -> None:
    assert (vm.type, vm.mode, vm.network_policy) == (PROVIDER, "vm", NetworkPolicy())
    assert (await vm.read_raw()).labels[SESSION_LABEL] == SESSION
    assert (await vm.exec_script("id -u; nproc")).split() == ["0", "2"]
    code, version, err = await vm.exec_with_output(
        "sudo", "docker", "info", "--format", "{{.ServerVersion}}"
    )
    assert code == 0 and version.strip(), err
    assert (await vm.exec_with_output("sudo", "docker", "compose", "version"))[0] == 0

    await vm.exec_script(
        f"docker run -d --name smoke -p {PORT}:{PORT} public.ecr.aws/docker/library/python:3.12-slim "
        f"python -m http.server {PORT}"
    )
    url = vm.tunnel_urls[PORT]
    assert url.startswith("https://")
    async with httpx.AsyncClient(timeout=10) as client:
        for _ in range(30):
            try:
                if (await client.get(url)).status_code == 200:
                    break
            except httpx.HTTPError:
                pass
            await asyncio.sleep(2)
        else:
            pytest.fail(f"{url} never answered 200 without credentials")

    payload = os.urandom(9 * 1024 * 1024 + 17)
    await vm.write_host_file(payload, "/opt/smoke/payload.bin")
    digest = await vm.exec_script("sha256sum /opt/smoke/payload.bin")
    assert digest.split()[0] == hashlib.sha256(payload).hexdigest()

    again = await build_sandbox_provider(PROVIDER).get_sandbox(vm.sandbox_id)
    assert (again.sandbox_id, again.tunnel_urls, again.network_policy) == (
        vm.sandbox_id,
        vm.tunnel_urls,
        vm.network_policy,
    )


async def test_a_large_file_reads_back_over_exec(vm: DaytonaSandbox) -> None:
    # AgentEnv reads VM files in 4 MiB ranges, as base64 on stdout.
    await vm.exec_script("head -c 4194304 /dev/urandom > /tmp/r.bin")
    expected = (await vm.exec_script("sha256sum /tmp/r.bin")).split()[0]

    encoded = await vm.exec_script("base64 -w0 /tmp/r.bin")

    assert hashlib.sha256(base64.b64decode(encoded)).hexdigest() == expected


async def test_terminate_twice_is_fine_and_the_sandbox_is_gone(live_config: Path) -> None:
    provider = build_sandbox_provider(PROVIDER)
    sandbox = await provider.create_vm(timeout=600, setup_for_gateway=False)

    await sandbox.terminate()
    await sandbox.terminate()

    for _ in range(30):
        try:
            await provider.get_sandbox(sandbox.sandbox_id)
        except SandboxNotFoundError as gone:
            assert isinstance(gone, DaytonaNotFoundError)
            return
        await asyncio.sleep(2)
    pytest.fail(f"{sandbox.sandbox_id} still reachable after terminate")


async def test_a_lifetime_beyond_the_plan_maximum_is_refused_before_any_sandbox(
    live_config: Path,
) -> None:
    with pytest.raises(ValueError, match="plan maximum"):
        await build_sandbox_provider(PROVIDER).create_vm(
            timeout=10_000_000, setup_for_gateway=False
        )


async def test_an_allowlist_is_enforced_containers_see_upstream_tls_and_it_survives_reconnect(
    live_config: Path,
) -> None:
    policy = NetworkPolicy(
        mode=NetworkMode.ALLOWLIST, allow_hosts=("pypi.org", "files.pythonhosted.org", *DOCKER_HUB)
    )
    provider = build_sandbox_provider(PROVIDER)
    sandbox = await provider.create_vm(timeout=900, network_policy=policy)
    assert isinstance(sandbox, DaytonaSandbox)
    try:
        assert sandbox.network_policy is not None
        assert {"pypi.org"} <= set(sandbox.network_policy.allow_hosts)
        curl = "curl -s -o /dev/null -w '%{http_code}' --max-time 8 "

        async def status(url: str) -> str:
            return (await sandbox.exec_with_output("sh", "-c", curl + url))[1].strip()

        # The policy is applied before the sandbox is handed over; a few tries absorb a slow first lookup.
        allowed = "000"
        for _ in range(10):
            if (allowed := await status("https://pypi.org/")) != "000":
                break
            await asyncio.sleep(2)
        assert allowed != "000"
        assert await status("https://example.com") == "000"

        # HTTPS from a container, a docker exec and a build step sees the upstream certificate.
        await sandbox.exec_script(f"docker pull -q {PYTHON_IMAGE}")
        assert (
            await sandbox.exec_script(f"docker run --rm {PYTHON_IMAGE} {FETCH}")
        ).strip() == "200"
        await sandbox.exec_script(f"docker run -d --name keep {PYTHON_IMAGE} sleep 600")
        assert (await sandbox.exec_script(f"docker exec keep {FETCH}")).strip() == "200"
        await sandbox.exec_script(
            "mkdir -p /tmp/ctx && printf 'FROM %s\\nRUN pip download --no-deps -q -d /tmp/x six\\n' "
            f"{PYTHON_IMAGE} > /tmp/ctx/Dockerfile && docker build -q /tmp/ctx"
        )

        # A signed download URL's host is let through before AgentEnv downloads from it.
        await sandbox._allow_download_hosts(["https://example.com/image.tar.gz?signature=x"])
        assert await status("https://example.com") != "000"
        assert sandbox.network_policy is not None
        assert {"example.com"} <= set(sandbox.network_policy.allow_hosts)

        again = await build_sandbox_provider(PROVIDER).get_sandbox(sandbox.sandbox_id)
        assert again.network_policy == sandbox.network_policy
    finally:
        await sandbox.terminate()


async def test_back_to_back_and_racing_allowlist_updates_all_apply(live_config: Path) -> None:
    policy = NetworkPolicy(mode=NetworkMode.ALLOWLIST, allow_hosts=("pypi.org",))
    sandbox = await build_sandbox_provider(PROVIDER).create_vm(
        timeout=600, setup_for_gateway=False, network_policy=policy
    )
    assert isinstance(sandbox, DaytonaSandbox) and sandbox.network_policy is not None
    try:
        first = sandbox.network_policy.with_hosts(["a.example.com"])
        second = first.with_hosts(["b.example.com"])

        await sandbox.apply_network_policy(first)
        await sandbox.apply_network_policy(second)

        applied = policy_from_info(await sandbox.raw.get_network_policy())
        assert applied is not None and {"a.example.com", "b.example.com"} <= set(
            applied.allow_hosts
        )

        # Two replacements racing: the one that loses the revision race reads it again and goes after.
        third, fourth = second.with_hosts(["c.example.com"]), second.with_hosts(["d.example.com"])
        await asyncio.gather(
            sandbox.apply_network_policy(third), sandbox.apply_network_policy(fourth)
        )

        applied = policy_from_info(await sandbox.raw.get_network_policy())
        assert applied in (third, fourth)
    finally:
        await sandbox.terminate()
