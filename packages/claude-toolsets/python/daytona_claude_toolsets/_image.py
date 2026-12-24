"""The image `DaytonaBrowser` creates its sandboxes from: Daytona's default image plus Chromium.

Daytona's default v2 image has no browser, so the driver builds one the first time a project needs
it, and every later sandbox boots from it. The image is named after a hash of its recipe (and the
region it is built in), so a changed recipe gets an image of its own and nothing is rebuilt
otherwise. Building it takes well under a minute.
"""

from __future__ import annotations

import hashlib
import logging
import re
import threading
import time
from typing import Any, Optional

from daytona import (
    Daytona,
    DaytonaConnectionError,
    DaytonaInternalServerError,
    DaytonaNotFoundError,
    DaytonaServiceUnavailableError,
    DaytonaTimeoutError,
)
from daytona.v2 import ImageBuilder, ImageNameTakenError

log = logging.getLogger("daytona_claude_toolsets")

BASE_IMAGE = (
    "docker.io/daytonaio/sandbox@sha256:"
    "e468231b6d2dff3375910e1d8f0b62f88a8af94ab7079fe230c85eff79852621"
)
"""Daytona's default Linux image (`daytona-base`: Debian 13, root), pinned so the name stays stable."""
IMAGE_NAME_PREFIX = "daytona-claude-toolsets-chromium-"
BUILD_TIMEOUT = 1200.0
PACKAGES = (
    "chromium",
    "fonts-liberation",
    "fonts-noto-color-emoji",
    "ca-certificates",
    "curl",
    "procps",
)
_TRANSIENT = (
    DaytonaConnectionError,
    DaytonaTimeoutError,
    DaytonaServiceUnavailableError,
    DaytonaInternalServerError,
)
_ATTEMPTS = 4
_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def chromium_image() -> ImageBuilder:
    """The recipe: the default image with Chromium, fonts for the pages it renders, and the tools
    the driver uses in the sandbox."""
    return (
        ImageBuilder.from_registry(BASE_IMAGE)
        .user("root")
        .run_commands(
            "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y "
            f"--no-install-recommends {' '.join(PACKAGES)} && rm -rf /var/lib/apt/lists/*"
        )
    )


def chromium_image_name(region: Optional[str] = None) -> str:
    """`daytona-claude-toolsets-chromium-<recipe hash>[-<region>]`."""
    digest = hashlib.sha256(chromium_image().to_dockerfile().encode()).hexdigest()[:12]
    suffix = f"-{_UNSAFE.sub('-', region).strip('-')}" if region and region.strip() else ""
    return f"{IMAGE_NAME_PREFIX}{digest}{suffix}"


def ensure_chromium_image(
    client: Daytona, region: Optional[str], timeout: float = BUILD_TIMEOUT
) -> str:
    """The id of the ready Chromium image in `region`, built first when the project has none.

    One build per name runs at a time in this process; a build another process started first is
    waited for. A failed build is deleted and built once more.
    """
    name = chromium_image_name(region)
    with _locks_guard:
        lock = _locks.setdefault(name, threading.Lock())
    with lock:
        image: Any = None
        for rebuild in (False, True):
            image = _wait_ready(client, _get_or_build(client, name, region), name, timeout)
            if image.status == "ready":
                return str(image.id)
            if rebuild:
                break
            log.warning(
                "the Daytona image %s failed to build; deleting it and building it again", name
            )
            try:
                _retry(lambda: client.v2.images.delete(image.id))
            except DaytonaNotFoundError:
                pass  # another process deleted it first
        raise RuntimeError(
            f"the Daytona image {name} failed to build; pass create_params={{'image': ...}} with "
            "an image that has Chromium"
        )


def _retry(call: Any) -> Any:
    for attempt in range(_ATTEMPTS):
        try:
            return call()
        except _TRANSIENT:
            if attempt + 1 == _ATTEMPTS:
                raise
            time.sleep(2**attempt)
    raise AssertionError("unreachable")


def _get_or_build(client: Daytona, name: str, region: Optional[str]) -> Any:
    for _ in range(_ATTEMPTS):
        try:
            return _retry(lambda: client.v2.images.get(name))
        except DaytonaNotFoundError:
            pass
        log.info("building the Daytona image %s (Chromium); this happens once", name)
        try:
            return _retry(
                lambda: client.v2.images.build(chromium_image(), name=name, region=region)
            )
        except ImageNameTakenError:
            continue  # another process named it first: read theirs
    raise RuntimeError(f"the Daytona image {name} could neither be read nor built")


def _wait_ready(client: Daytona, image: Any, name: str, timeout: float) -> Any:
    deadline = time.monotonic() + timeout
    while image.status not in ("ready", "failed", "error"):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"the Daytona image {name} was not ready after {timeout:.0f}s")
        try:
            image = client.v2.images.get(image.id, wait="ready", timeout=remaining)
        except DaytonaTimeoutError as exc:
            raise TimeoutError(
                f"the Daytona image {name} was not ready after {timeout:.0f}s"
            ) from exc
    return image
