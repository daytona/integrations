"""The Docker host image: its recipe, its name, and getting it built once."""

from __future__ import annotations

import asyncio
import base64
import re
from importlib import resources
from typing import Any

import pytest
from daytona.v2 import InternalServerError, RequestTimeoutError

from agentenv_daytona import image as image_module
from agentenv_daytona.image import (
    DEFAULT_BASE_IMAGE,
    HOST_IMAGE_VERSION,
    ensure_host_image,
    host_image,
    host_image_name,
)
from tests.unit_tests.fakes import FakeImages, make_image


@pytest.fixture(autouse=True)
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    async def instant(_: float) -> None:
        return None

    monkeypatch.setattr(image_module.asyncio, "sleep", instant)


class _V2:
    def __init__(self, images: FakeImages | None = None):
        self.images = images or FakeImages()


def test_the_image_builds_on_daytonas_base_and_installs_docker_engine_compose_and_the_tools() -> (
    None
):
    dockerfile = host_image().to_dockerfile()

    assert dockerfile.splitlines()[0] == f"FROM {DEFAULT_BASE_IMAGE}"
    for package in (
        "docker-ce",
        "docker-ce-cli",
        "containerd.io",
        "docker-compose-plugin",
        "sudo",
        "curl",
        "jq",
    ):
        assert package in dockerfile


def test_the_recipe_and_the_sandboxes_run_as_root_whatever_user_the_base_ends_on() -> None:
    lines = host_image("some/base:with-a-user").to_dockerfile().splitlines()

    assert lines[1] == "USER root"
    assert [line for line in lines if line.startswith("USER")] == ["USER root"]


def test_docker_storage_is_left_empty_so_daytona_prepares_it() -> None:
    assert (
        "rm -rf /var/lib/apt/lists/* /var/lib/docker /var/lib/containerd"
        in host_image().to_dockerfile()
    )


def test_the_runc_shim_and_its_container_ca_script_are_installed_from_the_package() -> None:
    dockerfile = host_image().to_dockerfile()
    for name, target in (
        ("runc", "/usr/local/bin/runc"),
        ("container-ca", "/usr/local/lib/agentenv-daytona/container-ca"),
    ):
        shipped = resources.files("agentenv_daytona").joinpath("host", name).read_bytes()
        encoded = re.search(rf"echo (\S+) \| base64 -d > {re.escape(target)}", dockerfile)
        assert encoded is not None and base64.b64decode(encoded.group(1)) == shipped
    assert "chmod 0755 /usr/local/bin/runc" in dockerfile


def test_the_recipe_is_one_layer_and_versioned() -> None:
    dockerfile = host_image().to_dockerfile()

    assert sum(line.startswith("RUN ") for line in dockerfile.splitlines()) == 1
    assert f"agentenv-host-image={HOST_IMAGE_VERSION}" in dockerfile


def test_another_base_image_changes_only_the_from_line_and_the_name() -> None:
    default = host_image().to_dockerfile().splitlines()
    other = host_image("ubuntu:24.04").to_dockerfile().splitlines()

    assert other[0] == "FROM ubuntu:24.04" and other[1:] == default[1:]
    assert host_image_name("ubuntu:24.04") != host_image_name()


def test_the_name_is_a_stable_recipe_hash_with_the_region() -> None:
    name = host_image_name()

    assert re.fullmatch(r"agentenv-host-[0-9a-f]{12}", name)
    assert host_image_name() == name
    assert host_image_name(region="us") == f"{name}-us"
    assert host_image_name(region="eu central/1") == f"{name}-eu-central-1"


async def test_a_ready_image_is_used_without_a_build() -> None:
    client = _V2()
    ready = make_image(host_image_name())
    client.images.images[ready.name or ""] = ready

    assert await ensure_host_image(client) == ready.id
    assert client.images.builds == []


async def test_a_missing_image_is_built_in_the_region_and_waited_for() -> None:
    client = _V2(FakeImages(reads_to_ready=3))

    image_id = await ensure_host_image(client, region="eu")

    [build] = client.images.builds
    assert build["name"] == host_image_name(region="eu") and build["region"] == "eu"
    assert build["dockerfile"] == host_image().to_dockerfile()
    assert client.images.images[build["name"]].status == "ready"
    assert image_id == client.images.images[build["name"]].id


async def test_concurrent_creates_build_the_image_once() -> None:
    client = _V2(FakeImages(reads_to_ready=2))

    ids = await asyncio.gather(*(ensure_host_image(client) for _ in range(5)))

    assert len(client.images.builds) == 1 and len(set(ids)) == 1


async def test_a_name_another_process_took_first_is_read_back() -> None:
    images = FakeImages()
    name = host_image_name()
    calls = {"get": 0}
    real_get = images.get

    async def get(
        image_id: str, /, *, wait: str | None = None, timeout: float | None = None
    ) -> Any:
        calls["get"] += 1
        if calls["get"] == 1:
            # Not there yet when first read; another process names it before this build.
            images.images[name] = make_image(name)
            from tests.unit_tests.fakes import not_found

            raise not_found(name)
        return await real_get(image_id, wait=wait, timeout=timeout)

    images.get = get  # type: ignore[method-assign]
    client = _V2(images)

    assert await ensure_host_image(client) == images.images[name].id
    assert images.builds == []


async def test_a_failed_build_is_deleted_and_built_once_more() -> None:
    client = _V2(FakeImages(build_results=["failed", "ready"]))

    image_id = await ensure_host_image(client)

    assert len(client.images.builds) == 2 and len(client.images.deleted) == 1
    assert client.images.images[host_image_name()].id == image_id


async def test_a_build_that_fails_twice_is_an_error_naming_the_image() -> None:
    client = _V2(FakeImages(build_results=["failed", "failed"]))

    with pytest.raises(RuntimeError, match=f"{host_image_name()} failed to build: apt failed"):
        await ensure_host_image(client)


async def test_transient_api_errors_are_retried() -> None:
    flaky = InternalServerError("bad gateway", status_code=502, code="BAD_GATEWAY")
    client = _V2(FakeImages(get_failures=[flaky, flaky], build_failures=[flaky]))

    await ensure_host_image(client)

    assert len(client.images.builds) == 1


async def test_an_image_that_never_gets_ready_times_out() -> None:
    client = _V2(FakeImages(reads_to_ready=10**9))

    with pytest.raises(TimeoutError, match="was not ready"):
        await ensure_host_image(client, timeout=0)


async def test_the_wait_for_a_build_is_bounded_by_the_timeout() -> None:
    images = FakeImages(reads_to_ready=10**9)
    budgets: list[float | None] = []
    real_get = images.get

    async def get(
        image_id: str, /, *, wait: str | None = None, timeout: float | None = None
    ) -> Any:
        if wait == "ready":
            budgets.append(timeout)
            raise RequestTimeoutError("not ready", status_code=408, code="REQUEST_TIMEOUT")
        return await real_get(image_id, wait=wait, timeout=timeout)

    images.get = get  # type: ignore[method-assign]

    with pytest.raises(TimeoutError, match="was not ready after 30s"):
        await ensure_host_image(_V2(images), timeout=30)

    assert len(budgets) == 1 and budgets[0] is not None and 0 < budgets[0] <= 30


async def test_a_failed_image_another_process_deleted_first_is_built_again() -> None:
    images = FakeImages(build_results=["failed", "ready"])
    real_delete = images.delete

    async def delete(image_id: str, /) -> None:
        await real_delete(image_id)
        from tests.unit_tests.fakes import not_found

        raise not_found(image_id)

    images.delete = delete  # type: ignore[method-assign]

    await ensure_host_image(_V2(images))

    assert len(images.builds) == 2
