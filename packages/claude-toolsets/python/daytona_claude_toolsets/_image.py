"""An image with Chromium: Daytona's default image plus Chromium, built once per project and region.

Daytona's default v2 image has no browser. `chromium_image()` builds one the first time a project
needs it, and returns the same image after that; `DaytonaBrowser` boots its sandboxes from it, and
a `DaytonaComputer` can too (`create_params={"image": chromium_image(daytona)}`).

The recipe starts from Daytona's current default image, read at run time, and the image is named
after a hash of the recipe (and the region it is built in). A new Daytona default therefore gets an
image of its own, and an unchanged one reuses the image already built. Building it takes well under
a minute.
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
    DaytonaError,
    DaytonaInternalServerError,
    DaytonaNotFoundError,
    DaytonaServiceUnavailableError,
    DaytonaTimeoutError,
)
from daytona.v2 import (
    ImageBuilder,
    ImageNameTakenError,
    LimitExceededError,
    RateLimitError,
    RequestTimeoutError,
)

log = logging.getLogger("daytona_claude_toolsets")

BASE_IMAGE = (
    "docker.io/daytonaio/sandbox@sha256:"
    "e468231b6d2dff3375910e1d8f0b62f88a8af94ab7079fe230c85eff79852621"
)
"""The fallback base: Daytona's default Linux image (`daytona-base`, Debian 13, root) when this was
written, used when the platform reports no default image with a registry source."""
IMAGE_NAME_PREFIX = "daytona-claude-toolsets-chromium-"
BUILD_TIMEOUT = 900.0
"""Seconds to wait for the image to be ready (the same 15 minutes as the TypeScript package)."""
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
    RateLimitError,
)
"""Failures of the API rather than of the request, tried again. `LimitExceededError` (an
organization limit, `LIMIT_EXCEEDED`) is a `RateLimitError` too, but waiting does not lift it."""
_ATTEMPTS = 4
MAX_DELAY = 10.0
"""The longest pause before trying again, whatever the server's retry hint says."""
_UNSAFE = re.compile(r"[^A-Za-z0-9._-]+")
_NOT_IN_A_REF = re.compile(r"[\s\x00-\x1f\x7f]")
"""Whitespace or a control character: no registry reference has one, and in the `FROM` line it
could add lines to the Dockerfile."""
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def chromium_recipe(base: str = BASE_IMAGE) -> ImageBuilder:
    """The recipe: `base` (a registry reference) with Chromium, fonts for the pages it renders, and
    the tools the browser driver uses in the sandbox. The TypeScript package builds the same
    Dockerfile, byte for byte, so both name the image alike and share it."""
    return (
        ImageBuilder.from_registry(base)
        .user("root")
        .run_commands(
            "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y "
            f"--no-install-recommends {' '.join(PACKAGES)} && rm -rf /var/lib/apt/lists/*"
        )
    )


def chromium_image_name(base: str = BASE_IMAGE, region: Optional[str] = None) -> str:
    """`daytona-claude-toolsets-chromium-<recipe hash>[-<region>]`."""
    digest = hashlib.sha256(chromium_recipe(base).to_dockerfile().encode()).hexdigest()[:12]
    suffix = f"-{_UNSAFE.sub('-', region).strip('-')}" if region and region.strip() else ""
    return f"{IMAGE_NAME_PREFIX}{digest}{suffix}"


def default_base(client: Daytona, region: Optional[str] = None) -> str:
    """The registry reference of Daytona's current default image, to build on.

    Each region publishes its own default (`images.list(platform="true")`, `default=True`), and
    they may differ. With a `region`, its default is used. Without one, the default every region
    shares, or, when they differ, the newest one (any of them builds in any region). When no
    default with a registry source is found (a reference with whitespace or a control character
    does not count), or the platform cannot be asked, `BASE_IMAGE` is.
    """
    region = region.strip() if region and region.strip() else None
    try:
        images = _retry(lambda: list(client.v2.images.iter(platform="true")))
    except DaytonaError as exc:
        log.warning(
            "could not read Daytona's default image (%s); building on %s",
            type(exc).__name__,
            BASE_IMAGE,
        )
        return BASE_IMAGE
    defaults = []
    for image in images:
        source = getattr(image, "source", None)
        ref = getattr(source, "ref", None) if getattr(source, "type", None) == "registry" else None
        if not getattr(image, "default", False) or not isinstance(ref, str):
            continue
        if not ref or _NOT_IN_A_REF.search(ref):
            continue
        if region is not None and image.region != region and region not in image.available_in:
            continue
        defaults.append((image, ref))
    if not defaults:
        log.info("no default Daytona image with a registry source; building on %s", BASE_IMAGE)
        return BASE_IMAGE
    # Newest first; between equals, the smallest region name, so the choice never depends on
    # the order the platform lists them in.
    defaults.sort(key=lambda pair: (-pair[0].created_at.timestamp(), pair[0].region))
    return defaults[0][1]


def chromium_image(daytona: Daytona, *, region: Optional[str] = None) -> str:
    """The id of a ready image with Chromium in your Daytona project, built the first time.

    The image is Daytona's current default image (read at run time) plus Chromium and fonts, the
    one `DaytonaBrowser` boots by default. It is built once per project and region and reused
    after that; a new Daytona default image gets a new one. Pass the id as the image of a sandbox
    that needs a browser, for example `DaytonaComputer(create_params={"image": chromium_image(
    daytona)})`.

    Building needs an API key that may create images, and the build reaches Debian's package
    mirrors. One build per image runs at a time in this process; a build another process started
    first is waited for, a failed build is deleted and built once more, and a build that is not
    ready within 15 minutes raises `TimeoutError`.

    Args:
        daytona: The Daytona client (`Daytona()`); the image is built in its project.
        region: The region of the sandboxes that will boot it; the project's default when omitted.
    """
    return ensure_chromium_image(daytona, region)


def ensure_chromium_image(
    client: Daytona, region: Optional[str], timeout: float = BUILD_TIMEOUT
) -> str:
    """`chromium_image()` with the wait for the build as a parameter; `DaytonaBrowser` calls it
    as `default_image(client, region)`.

    One build per name runs at a time in this process; a build another process started first is
    waited for. A failed build is deleted and built once more.
    """
    region = region.strip() if region and region.strip() else None
    base = default_base(client, region)
    name = chromium_image_name(base, region)
    with _locks_guard:
        lock = _locks.setdefault(name, threading.Lock())
    with lock:
        image: Any = None
        for rebuild in (False, True):
            image = _wait_ready(client, _get_or_build(client, name, base, region), name, timeout)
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


def _transient(exc: BaseException) -> bool:
    return isinstance(exc, _TRANSIENT) and not isinstance(exc, LimitExceededError)


def _delay(exc: BaseException, attempt: int) -> float:
    """How long to wait before trying again: the server's retry hint when a throttling answer
    carries one, else a doubling backoff; never more than `MAX_DELAY`."""
    hint: Optional[float] = None
    if isinstance(exc, RateLimitError):
        seconds = getattr(exc, "retry_after_seconds", None)
        millis = getattr(exc, "retry_after_ms", None)
        if seconds is not None:
            hint = float(seconds)
        elif millis is not None:
            hint = millis / 1000
    return min(MAX_DELAY, hint if hint is not None else float(2**attempt))


def _retry(call: Any) -> Any:
    for attempt in range(_ATTEMPTS):
        try:
            return call()
        except _TRANSIENT as exc:
            if not _transient(exc) or attempt + 1 == _ATTEMPTS:
                raise
            time.sleep(_delay(exc, attempt))
    raise AssertionError("unreachable")


def _get_or_build(client: Daytona, name: str, base: str, region: Optional[str]) -> Any:
    for _ in range(_ATTEMPTS):
        try:
            return _retry(lambda: client.v2.images.get(name))
        except DaytonaNotFoundError:
            pass
        log.info("building the Daytona image %s (Chromium on %s); this happens once", name, base)
        try:
            return _retry(
                lambda: client.v2.images.build(chromium_recipe(base), name=name, region=region)
            )
        except ImageNameTakenError:
            continue  # another process named it first: read theirs
    raise RuntimeError(f"the Daytona image {name} could neither be read nor built")


def _wait_ready(client: Daytona, image: Any, name: str, timeout: float) -> Any:
    """`image` once it settles (`ready`, `failed` or `error`), waiting no longer than `timeout`.

    The wait's own `RequestTimeoutError` (its budget ran out) is the timeout; a transient failure
    of one poll (connection, a request timeout, 5xx, throttling) is tried again until then."""
    deadline = time.monotonic() + timeout
    attempt = 0
    while image.status not in ("ready", "failed", "error"):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"the Daytona image {name} was not ready after {timeout:.0f}s")
        try:
            image = client.v2.images.get(image.id, wait="ready", timeout=remaining)
        except RequestTimeoutError as exc:
            raise TimeoutError(
                f"the Daytona image {name} was not ready after {timeout:.0f}s"
            ) from exc
        except _TRANSIENT as exc:
            if not _transient(exc):
                raise
            time.sleep(max(0.0, min(_delay(exc, attempt), deadline - time.monotonic())))
            attempt += 1
    return image
