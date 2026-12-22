"""The Docker host image AgentEnv sandboxes boot from, built once per project and region.

The recipe adds Docker Engine, the Compose v2 plugin, sudo (AgentEnv prefixes its commands with it),
curl and jq to a Debian or Ubuntu base, plus a ``runc`` shim that gives containers the CA of Daytona's
egress proxy while a hostname allowlist is in force. Daytona starts the image's ``dockerd`` at boot and
reports when it answers; Docker's storage is left empty, as Daytona prepares it. The image is named
after a hash of its recipe and the region it is built in, so a changed recipe or base gets an image of
its own and nothing is rebuilt otherwise.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import re
import time
import weakref
from importlib import resources
from typing import Any

from daytona import (
    DaytonaConnectionError,
    DaytonaInternalServerError,
    DaytonaNotFoundError,
    DaytonaServiceUnavailableError,
    DaytonaTimeoutError,
)
from daytona.v2 import ImageBuilder, ImageNameTakenError, RequestTimeoutError

logger = logging.getLogger(__name__)

# Bump when the recipe changes meaning; it is written into the image and its label on each sandbox.
HOST_IMAGE_VERSION = "v3"
# Daytona's default Linux image (Debian 13, root), pinned so the image name stays stable.
DEFAULT_BASE_IMAGE = (
    "docker.io/daytonaio/sandbox@sha256:"
    "e468231b6d2dff3375910e1d8f0b62f88a8af94ab7079fe230c85eff79852621"
)
IMAGE_NAME_PREFIX = "agentenv-host-"
IMAGE_BUILD_TIMEOUT = 1800
_HOST_DIR = "/usr/local/lib/agentenv-daytona"
# Failures of the API, not of the request, which an image lookup or build submission is tried again after.
_TRANSIENT = (
    DaytonaConnectionError,
    DaytonaTimeoutError,
    DaytonaServiceUnavailableError,
    DaytonaInternalServerError,
)
_ATTEMPTS = 5
_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")


def _host_file(name: str) -> str:
    """A file the image installs, base64-encoded for a ``RUN`` line."""
    data = resources.files("agentenv_daytona").joinpath("host", name).read_bytes()
    return base64.b64encode(data).decode()


def _recipe() -> tuple[str, ...]:
    return (
        "apt-get update",
        "DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends"
        " ca-certificates curl jq procps sudo iptables",
        "install -m 0755 -d /etc/apt/keyrings",
        ". /etc/os-release && curl -fsSL https://download.docker.com/linux/$ID/gpg"
        " -o /etc/apt/keyrings/docker.asc && chmod a+r /etc/apt/keyrings/docker.asc",
        '. /etc/os-release && echo "deb [arch=$(dpkg --print-architecture)'
        " signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID"
        ' $VERSION_CODENAME stable" > /etc/apt/sources.list.d/docker.list',
        "apt-get update",
        "DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends"
        " docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin",
        f"install -d {_HOST_DIR}",
        f"echo {_host_file('runc')} | base64 -d > /usr/local/bin/runc",
        f"echo {_host_file('container-ca')} | base64 -d > {_HOST_DIR}/container-ca",
        f"chmod 0755 /usr/local/bin/runc {_HOST_DIR}/container-ca",
        f"echo 'agentenv-host-image={HOST_IMAGE_VERSION}' > /etc/agentenv-host-image",
        # Daytona prepares Docker's storage only where the image leaves it empty.
        "rm -rf /var/lib/apt/lists/* /var/lib/docker /var/lib/containerd",
    )


def host_image(base_image: str = DEFAULT_BASE_IMAGE) -> ImageBuilder:
    """The host image on ``base_image``, which must be Debian or Ubuntu based. The recipe runs as root
    whatever user the base ends on, and so do the sandboxes."""
    return ImageBuilder.from_registry(base_image).user("root").run_commands(" && ".join(_recipe()))


def host_image_name(base_image: str = DEFAULT_BASE_IMAGE, region: str | None = None) -> str:
    """``agentenv-host-<recipe hash>[-<region>]``: one name per recipe, base and region."""
    digest = hashlib.sha256(host_image(base_image).to_dockerfile().encode()).hexdigest()[:12]
    suffix = f"-{_UNSAFE.sub('-', region).strip('-')}" if region and region.strip() else ""
    return f"{IMAGE_NAME_PREFIX}{digest}{suffix}"


_locks: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]] = (
    weakref.WeakKeyDictionary()
)


async def _transient_retry(what: str, call: Any) -> Any:
    for attempt in range(_ATTEMPTS):
        try:
            return await call()
        except _TRANSIENT as exc:
            if attempt + 1 == _ATTEMPTS:
                raise
            logger.warning("%s failed (attempt %s), trying again: %s", what, attempt + 1, exc)
            await asyncio.sleep(2**attempt)
    raise AssertionError("unreachable")


async def ensure_host_image(
    client: Any,
    *,
    base_image: str = DEFAULT_BASE_IMAGE,
    region: str | None = None,
    timeout: float = IMAGE_BUILD_TIMEOUT,
) -> str:
    """The id of the ready host image for ``base_image`` in ``region``, built first if the project lacks it.

    ``client`` is the SDK's v2 client. One build per name runs at a time in this process; a build another
    process started first is waited for. A failed build is deleted and built once more.
    """
    name = host_image_name(base_image, region)
    locks = _locks.setdefault(asyncio.get_running_loop(), {})
    async with locks.setdefault(name, asyncio.Lock()):
        for rebuild in (False, True):
            image = await _get_or_build(client, name, base_image, region)
            image = await _wait_ready(client, image, name, timeout)
            if image.status == "ready":
                return str(image.id)
            if rebuild:
                break
            logger.warning(
                "Daytona image %s failed to build (%s); deleting it and building it again",
                name,
                image.error,
            )
            try:
                await _transient_retry(
                    f"Deleting Daytona image {name}", lambda: client.images.delete(image.id)
                )
            except DaytonaNotFoundError:
                pass  # another process deleted it first
        raise RuntimeError(f"Daytona image {name} failed to build: {image.error}")


async def _get_or_build(client: Any, name: str, base_image: str, region: str | None) -> Any:
    for _ in range(_ATTEMPTS):
        try:
            return await _transient_retry(
                f"Reading Daytona image {name}", lambda: client.images.get(name)
            )
        except DaytonaNotFoundError:
            pass
        logger.info(
            "Building the Daytona host image %s on %s; it takes about a minute", name, base_image
        )
        try:
            return await _transient_retry(
                f"Building Daytona image {name}",
                lambda: client.images.build(host_image(base_image), name=name, region=region),
            )
        except ImageNameTakenError:
            continue  # another process named it first: read theirs
    raise RuntimeError(f"Daytona image {name} could neither be read nor built")


async def _wait_ready(client: Any, image: Any, name: str, timeout: float) -> Any:
    """``image`` once it settles (``ready``, ``failed`` or ``error``), waiting no longer than ``timeout``."""
    deadline = time.monotonic() + timeout
    attempt = 0
    while image.status not in ("ready", "failed", "error"):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(
                f"Daytona image {name} was not ready after {timeout:.0f}s ({image.status})"
            )
        try:
            image = await client.images.get(image.id, wait="ready", timeout=remaining)
        except RequestTimeoutError as exc:
            raise TimeoutError(f"Daytona image {name} was not ready after {timeout:.0f}s") from exc
        except _TRANSIENT as exc:
            attempt += 1
            if attempt == _ATTEMPTS:
                raise
            logger.warning("Waiting for Daytona image %s failed, trying again: %s", name, exc)
            await asyncio.sleep(min(2**attempt, max(0.0, deadline - time.monotonic())))
    return image
