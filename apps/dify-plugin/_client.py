import asyncio
import contextlib
import posixpath
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

from daytona import (
    AsyncDaytona,
    DaytonaBadRequestError,
    DaytonaConfig,
    DaytonaConnectionError,
    DaytonaError,
    DaytonaNotFoundError,
)
from daytona.v2 import (
    DISABLED,
    AsyncSandbox,
    ImageBuilder,
    ImageBuildTimeoutError,
    LifecyclePolicyOptions,
    QueueTimeoutError,
    SandboxNotRunningError,
    SandboxTerminalStateError,
)

MAX_FILE_SIZE = 100 * 1024 * 1024  # 100 MB
DAYTONA_CLOUD_API_URL = "https://app.daytona.io/api"

# Python packages in the plugin's default sandbox image. ipykernel lets run_code start the
# Python interpreter without installing it from PyPI on the first run.
DEFAULT_PYTHON_PACKAGES = (
    "ipykernel",
    "matplotlib",
    "numpy",
    "pandas",
    "requests",
    "scikit-learn",
    "scipy",
    "seaborn",
)

# A sandbox made by create_sandbox is persistent so it can be stopped, started, paused and
# resumed. Daytona requires a lifetime for every sandbox: after this long it is stopped
# (not deleted), keeping its disk. The countdown restarts on every start, so this stops
# only a sandbox that runs this long without a break. An organization's plan caps the
# lifetime (one day on current plans) and a create asking for more is refused.
PERSISTENT_LIFETIME_SECONDS = 24 * 60 * 60

# Safety net for the temporary sandboxes run_code and run_command create (and delete when
# they finish): Daytona deletes one this long after creation even if the plugin could not.
EPHEMERAL_LIFETIME_SECONDS = 30 * 60

# Dify gives a tool call 180 seconds (main.py). Creating a sandbox, including the build
# of the default image that the first sandbox of a Daytona project triggers, stops
# waiting within one budget below that, so no sandbox is created after the caller has gone.
CREATE_DEADLINE_SECONDS = 165
# The part of that budget an image build or import leaves for creating the sandbox.
CREATE_WAIT_SECONDS = 30

DELETED_STATES = ("destroying", "destroyed")


class Deadline:
    """One time budget shared by the steps of a tool call."""

    def __init__(self, seconds: float) -> None:
        self._end = time.monotonic() + seconds

    def left(self, reserve: float = 0) -> float:
        """Seconds left after keeping `reserve` for later steps (at least one)."""
        return max(1.0, self._end - time.monotonic() - reserve)

    def whole_seconds(self) -> int:
        return int(self.left())


def default_image() -> ImageBuilder:
    """The image of sandboxes the plugin creates when no image is configured or given.

    Daytona builds it once per project (and region) and reuses the build for identical
    declarations.
    """
    return (
        ImageBuilder.debian_slim("3.12")
        .run_commands("apt-get install -y --no-install-recommends git curl")
        .pip_install(*DEFAULT_PYTHON_PACKAGES)
    )


def to_int(value: Any, name: str) -> int:
    # Dify sends "number" params as float; silent int() truncation (0.5 -> 0)
    # disables auto-stop and under-provisions resources, so reject fractions.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{name} must be a whole number, got {value!r}")
    if isinstance(value, float) and not value.is_integer():
        raise ValueError(f"{name} must be a whole number, got {value}")
    return int(value)


# The Daytona v2 SDK is async-first, and its synchronous client cannot run under the
# plugin runtime: dify_plugin patches threading with gevent, so the synchronous client's
# event loop thread becomes a greenlet on the caller's thread and every call after the
# first raises BridgeError ("cannot be called from a running event loop"). The plugin
# runs the async client on one event loop of its own instead. Under gevent that loop is
# a greenlet the tool calls hand their work to; without gevent it is a daemon thread.
# (Under gevent, asyncio then counts that loop as running on the plugin's thread, so
# nothing else in the plugin may start an event loop; dify_plugin itself does not.)
_loop: asyncio.AbstractEventLoop | None = None
_loop_lock = threading.Lock()

# The plugin daemon is long-lived, so keep one Daytona client per API key (on the
# plugin's event loop) rather than opening new connections on every tool call.
_clients: dict[str, AsyncDaytona] = {}


def _serve(loop: asyncio.AbstractEventLoop) -> None:
    asyncio.set_event_loop(loop)
    loop.run_forever()


def _event_loop() -> asyncio.AbstractEventLoop:
    global _loop
    with _loop_lock:
        if _loop is None:
            _loop = asyncio.new_event_loop()
            threading.Thread(target=_serve, args=(_loop,), name="daytona", daemon=True).start()
        return _loop


def _api_key(credentials: dict[str, Any]) -> str:
    # Credentials saved by plugin 0.0.2 or earlier can still carry a custom API URL.
    # The Daytona v2 API is Daytona Cloud only, so refuse them rather than send a
    # self-hosted key there.
    api_url = str(credentials.get("api_url") or "").rstrip("/")
    if api_url not in ("", DAYTONA_CLOUD_API_URL):
        raise ValueError(
            f"Custom API URL {api_url} is no longer supported: this plugin "
            "version only targets Daytona Cloud. Re-authorize it with a Daytona "
            "Cloud API key, or stay on plugin version 0.0.2 for a self-hosted Daytona."
        )
    api_key = credentials.get("api_key")
    if not api_key:
        raise ValueError("api_key is required")
    return str(api_key)


def _client_for(api_key: str) -> Any:
    """The v2 client for an API key. Only call this on the plugin's event loop."""
    # Keyed by the key itself: the cached client holds it in memory anyway.
    if api_key not in _clients:
        _clients[api_key] = AsyncDaytona(DaytonaConfig(api_key=api_key))
    return _clients[api_key].v2


def run[T](credentials: dict[str, Any], operation: Callable[[Any], Awaitable[T]]) -> T:
    """Run `operation(daytona)` with the Daytona v2 client and return its result.

    `operation` is an async function that receives the client (`AsyncDaytona().v2`).
    Blocks until it completes; safe to call from the plugin's (gevent) threads and from
    code that runs an asyncio event loop.
    """
    api_key = _api_key(credentials)

    async def call() -> T:
        try:
            return await operation(_client_for(api_key))
        except SandboxNotRunningError as e:
            raise ValueError(
                "The sandbox is not running. Start it with manage_sandbox: action 'start' "
                "for a stopped sandbox, 'resume' for a paused one."
            ) from e

    return asyncio.run_coroutine_threadsafe(call(), _event_loop()).result()


async def get_sandbox(daytona: Any, sandbox_id: str, *, deleted_ok: bool = False) -> AsyncSandbox:
    """The sandbox with this id; raises ValueError for an unknown or deleted sandbox.

    With `deleted_ok`, a deleted sandbox (still readable for a while) is returned.
    """
    if not sandbox_id:
        raise ValueError("sandbox_id is required")
    try:
        sandbox = await daytona.get(sandbox_id)
    except (DaytonaNotFoundError, DaytonaBadRequestError) as e:
        # A malformed id (for example a Daytona v0 sandbox id) is a bad request on v2.
        raise ValueError(
            f"Sandbox '{sandbox_id}' not found. Sandboxes created with Daytona v0 "
            "(plugin 0.1.0 and earlier) are not reachable from this plugin version."
        ) from e
    except DaytonaError as e:
        raise ValueError(f"Failed to retrieve sandbox '{sandbox_id}': {e}") from e
    if sandbox.state in DELETED_STATES and not deleted_ok:
        raise ValueError(f"Sandbox '{sandbox_id}' has been deleted.")
    return sandbox


def lifecycle_policy(*, persistent: bool, idle_minutes: int = 0) -> LifecyclePolicyOptions:
    """The lifecycle policy of a sandbox the plugin creates.

    Daytona deletes a sandbox 300 seconds after creation unless its policy says
    otherwise, so every create sets one.
    """
    if not persistent:
        return {"timeout_seconds": EPHEMERAL_LIFETIME_SECONDS, "on_timeout": "delete"}
    policy: LifecyclePolicyOptions = {
        "timeout_seconds": PERSISTENT_LIFETIME_SECONDS,
        "on_timeout": "stop",
        # Daytona starts a stopped (or resumes a paused) sandbox on an authenticated
        # request to it, such as a private preview URL.
        "wake_on_request": True,
    }
    if idle_minutes > 0:
        policy["idle_expiry_seconds"] = idle_minutes * 60
        policy["on_idle_timeout"] = "stop"
    else:
        # Also opts out of an idle timeout inherited from the project's defaults.
        policy["idle_expiry_seconds"] = DISABLED
    return policy


async def create_sandbox(
    daytona: Any,
    credentials: dict[str, Any],
    *,
    image: str | None = None,
    registry_image: str | None = None,
    **options: Any,
) -> AsyncSandbox:
    """Create a sandbox and wait until it has started.

    `image` is an image registered in the Daytona project (name or `img_` id),
    `registry_image` a container registry reference (imported into the project first).
    Without either, the plugin's configured default image is used, else
    `default_image()`.
    """
    deadline = Deadline(CREATE_DEADLINE_SECONDS)
    if not options.get("name"):
        # A named create derives its idempotency key from the name; give an unnamed one
        # a key too, so that a retried create returns the sandbox the first attempt made.
        options["idempotency_key"] = f"dify-plugin-{uuid.uuid4()}"

    async def create() -> AsyncSandbox:
        if image:
            return await daytona.create(image, wait_seconds=deadline.whole_seconds(), **options)
        if registry_image:
            # Daytona v2 creates sandboxes only from images registered in the project.
            # Importing a registry reference is idempotent: the same reference resolves
            # to the same image.
            imported = await daytona.images.pull(
                registry_image, timeout=deadline.left(CREATE_WAIT_SECONDS)
            )
            return await daytona.create(
                imported.id, wait_seconds=deadline.whole_seconds(), **options
            )
        if credentials.get("default_image"):
            return await daytona.create(
                str(credentials["default_image"]).strip(),
                wait_seconds=deadline.whole_seconds(),
                **options,
            )
        return await daytona.create_from_build(
            default_image(),
            build_timeout=deadline.left(CREATE_WAIT_SECONDS),
            wait_seconds=CREATE_WAIT_SECONDS,
            **options,
        )

    try:
        try:
            sandbox = await create()
        except DaytonaConnectionError:
            # The SDK does not retry a dropped connection; retry once.
            sandbox = await create()
    except ImageBuildTimeoutError as e:
        raise ValueError(
            "The sandbox image is still being built: the first sandbox of a Daytona project "
            "builds the plugin's default image, which takes a few minutes. Try again "
            "shortly; later sandboxes reuse the build."
        ) from e
    except SandboxTerminalStateError as e:
        # The create was accepted but the sandbox failed; remove it rather than leak it.
        if e.sandbox_id:
            with contextlib.suppress(DaytonaError):
                await daytona.delete(e.sandbox_id)
        if isinstance(e, QueueTimeoutError):
            raise ValueError(
                "Daytona found no capacity for the sandbox in time. Try again later."
            ) from e
        raise
    if sandbox.state != "started":
        try:
            await sandbox.wait(until="started", timeout=deadline.left())
        except DaytonaError as e:
            # Nobody gets its id, so delete it rather than leave it running (or, when
            # persistent, stopped with its disk kept until someone deletes it).
            state = sandbox.state
            with contextlib.suppress(DaytonaError):
                await daytona.delete(sandbox.id)
            raise ValueError(
                f"The sandbox did not start in time (state: {state}), so it was deleted. "
                "Try again."
            ) from e
    return sandbox


async def delete_quietly(sandbox: AsyncSandbox) -> None:
    # Its lifecycle policy deletes it later; a failed cleanup must not hide the tool's
    # result or error.
    with contextlib.suppress(DaytonaError):
        await sandbox.delete()


async def resolve_path(sandbox: AsyncSandbox, path: str) -> str:
    """An absolute sandbox path: a relative one is resolved against the user's home."""
    if posixpath.isabs(path):
        return path
    result = await sandbox.exec('printf %s "$HOME"')
    home = result.stdout.strip()
    if result.exit_code != 0 or not posixpath.isabs(home):
        raise ValueError(
            f"Could not resolve the relative path '{path}': pass an absolute path "
            "(for example /root/file.txt)."
        )
    return posixpath.join(home, path)
