"""Daytona sandbox capability that gives agents a cloud sandbox to work in."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass

from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.tools import AgentDepsT
from pydantic_ai.toolsets import AgentToolset

from pydantic_ai_daytona._session import DaytonaSandboxSession, network_policy
from pydantic_ai_daytona._tool_output import DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES
from pydantic_ai_daytona._toolset import DaytonaSandboxToolset

_DEFAULT_MAX_COMMAND_TIMEOUT = 300
_DEFAULT_MAX_READ_BYTES = 5 * 1024 * 1024

_OWNED_INSTRUCTIONS = (
    "You have a Daytona sandbox: an isolated, ephemeral cloud environment. Use `run_command` "
    "to run shell commands in it, and `read_file` / `write_file` / `list_directory` to manage "
    "files. Commands run through a shell, so pipes and redirection work. A command times out "
    "after {default_timeout}s unless you pass `timeout_seconds` (up to {max_timeout}s). The "
    "sandbox is reset between runs, so persist anything important outside it."
)

_ATTACHED_INSTRUCTIONS = (
    "You have a Daytona sandbox: an isolated cloud environment. Use `run_command` to run "
    "shell commands in it, and `read_file` / `write_file` / `list_directory` to manage files. "
    "Commands run through a shell, so pipes and redirection work. A command times out after "
    "{default_timeout}s unless you pass `timeout_seconds` (up to {max_timeout}s). This sandbox "
    "persists across runs, so files from earlier runs can still be present."
)


@dataclass(kw_only=True)
class DaytonaSandbox(AbstractCapability[AgentDepsT]):
    """Access to an isolated cloud sandbox powered by [Daytona](https://www.daytona.io).

    Gives the agent tools to run commands and manage files inside a Daytona sandbox,
    a place to execute untrusted or model-generated code without touching the host.
    By default each run gets a fresh sandbox (created from `snapshot`, `image`, or the
    Daytona default image) that is deleted when the run ends. To keep one sandbox
    across runs, either set `sandbox_id` to attach to a sandbox you manage elsewhere,
    or pass a `session` you own (an entered `DaytonaSandboxSession`) so you control its
    lifetime. The capability never opens or terminates a `session` you pass.

    Requires Daytona credentials: set `DAYTONA_API_KEY` in the environment (see
    https://app.daytona.io/dashboard/keys) or pass `api_key`.

    ```python
    from pydantic_ai import Agent
    from pydantic_ai_daytona import DaytonaSandbox

    agent = Agent('anthropic:claude-sonnet-4-6', capabilities=[DaytonaSandbox()])
    result = agent.run_sync('Write a Python script that prints the first 10 primes and run it.')
    print(result.output)
    ```
    """

    snapshot: str | None = None
    """Name or id (`img_...`) of a Daytona image to create owned sandboxes from (None uses the
    Daytona default image, `daytona-base`).

    Daytona v2 replaced v0 snapshots with images: pass the name of an image registered in
    your Daytona project. Mutually exclusive with `image`.
    """

    image: str | None = None
    """Container image to create owned sandboxes from, as a registry reference (e.g.
    `python:3.12-slim`).

    Daytona imports the reference as a project image before creating the sandbox (repeated
    imports of the same reference reuse that image). Mutually exclusive with `snapshot`;
    prefer `snapshot` with an image you registered in advance for faster startup.
    """

    sandbox_id: str | None = None
    """Attach by id, starting stopped and resuming paused sandboxes.
    This capability never deletes attached sandboxes; creation-only settings are incompatible.
    """

    session: DaytonaSandboxSession | None = None
    """Use a sandbox session you own and keep open across runs, instead of a per-run one.

    Pass an already-entered `DaytonaSandboxSession` to reuse one sandbox across runs while
    controlling its lifetime yourself: the capability uses it but never opens or closes it.
    Cannot be combined with any of the sandbox selection or creation settings (the session
    already owns those). A shared session is not concurrency-safe across overlapping runs.
    """

    env: Mapping[str, str] | None = None
    """Environment variables applied to every command, including attached sandboxes.

    Also set at creation for owned sandboxes. An injected session supplies its own env.
    """

    workdir: str | None = None
    """Working directory for commands and relative file paths (the sandbox default when None;
    a relative value resolves against the sandbox default)."""

    labels: Mapping[str, str] | None = None
    """Labels to attach to an owned sandbox (e.g. for cost attribution or filtering)."""

    os_user: str | None = None
    """OS user commands run as in an owned sandbox (the Daytona default user when None)."""

    ephemeral: bool | None = None
    """Set False to create a persistent owned sandbox (None and True create an ephemeral one).

    When its lifetime or idle timeout fires, Daytona deletes an ephemeral sandbox but only
    stops a persistent one, keeping its disk until it is deleted. Owned sandboxes are
    deleted when the run ends either way; this only changes what happens to a sandbox that
    outlives its run (a crashed process, or a long-lived `session`).
    """

    network_block_all: bool | None = None
    """Block all outbound network access from an owned sandbox.

    Recommended when the agent runs fully untrusted code that does not need the network.
    """

    network_allow_list: str | None = None
    """Comma-separated public IPv4 CIDRs an owned sandbox may reach; all other egress is
    blocked (cannot be combined with `network_block_all=False`)."""

    domain_allow_list: str | None = None
    """Comma-separated domains an owned sandbox may reach; all other egress is blocked
    (cannot be combined with `network_block_all=False`)."""

    auto_stop_interval: int | None = None
    """Minutes of inactivity before Daytona deletes an owned sandbox, or stops it when
    `ephemeral=False` (None uses 15 minutes).

    Owned sandboxes are deleted when the run ends; this is the server-side backstop for
    sandboxes orphaned by a crash. Set `0` to disable the idle timeout.
    """

    lifetime_seconds: int | None = None
    """Seconds an owned sandbox may exist before Daytona deletes it, or stops it when
    `ephemeral=False` (None uses 86400, one day).

    The deadline counts from creation, whether or not the sandbox is in use, so set it above
    your longest run. For an injected `session`, set `lifetime_seconds` on the
    `DaytonaSandboxSession` itself.
    """

    api_key: str | None = None
    """Daytona API key (falls back to the `DAYTONA_API_KEY` environment variable)."""

    region: str | None = None
    """Daytona region to create owned sandboxes in (e.g. `us-east-iad-2`; None lets Daytona
    choose)."""

    default_command_timeout: float = 60.0
    """Default timeout in seconds for one `run_command`, used when the model omits one."""

    max_command_timeout: int = _DEFAULT_MAX_COMMAND_TIMEOUT
    """Hard ceiling in seconds for any single `run_command`, including a model-supplied
    `timeout_seconds`."""

    max_output_bytes: int = DEFAULT_MAX_BYTES
    """Maximum payload retained per command output or file read, measured in UTF-8 bytes.

    Whichever of `max_output_bytes` and `max_output_lines` is reached first wins.
    """

    max_output_lines: int = DEFAULT_MAX_LINES
    """Maximum payload lines retained per command output or file read, alongside `max_output_bytes`."""

    max_read_bytes: int = _DEFAULT_MAX_READ_BYTES
    """Largest file `read_file` will read whole; larger files are refused with a hint to
    use shell tools."""

    instructions: str | None = None
    """Instructions telling the model how to use the sandbox, added to the system prompt.

    Leave as `None` for a default that matches the mode (fresh sandbox per run, or a
    reused one that can carry files from earlier runs) and states the command timeout
    and its ceiling. Set `''` to add no instructions, or pass your own text.
    """

    def __post_init__(self) -> None:
        self._validate_limits()
        if self.env is not None:
            self.env = dict(self.env)
        if self.labels is not None:
            self.labels = dict(self.labels)
        if self.snapshot is not None and self.image is not None:
            raise ValueError("snapshot and image are mutually exclusive; pass at most one.")
        network_policy(self.network_block_all, self.network_allow_list, self.domain_allow_list)

        # There are three modes: owned (the default), attach (`sandbox_id`), and injected
        # (`session`). Attach and injected both reuse an existing sandbox, so any setting
        # that only affects sandbox creation is rejected in those modes rather than
        # silently dropped.
        if self.session is not None:
            conflicts = self._non_default_reused_settings()
            if conflicts:
                raise ValueError(
                    f'{", ".join(conflicts)} cannot be combined with `session`, which already '
                    "owns the sandbox and its configuration."
                )
            return
        if self.sandbox_id is not None:
            ignored = self._non_default_owned_settings()
            if ignored:
                raise ValueError(
                    f'{", ".join(ignored)} only apply when creating a sandbox, but `sandbox_id` '
                    "attaches to an existing one. Remove them, or drop `sandbox_id` to create "
                    "a sandbox."
                )

    def _validate_limits(self) -> None:
        for name, value in (
            ("max_command_timeout", self.max_command_timeout),
            ("max_output_bytes", self.max_output_bytes),
            ("max_output_lines", self.max_output_lines),
            ("max_read_bytes", self.max_read_bytes),
        ):
            if type(value) is not int or value <= 0:
                raise ValueError(f"{name} must be a positive integer, got {value!r}.")

        timeout = self.default_command_timeout
        if type(timeout) is bool or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError(
                f"default_command_timeout must be a positive finite number, got {timeout!r}."
            )

        interval = self.auto_stop_interval
        if interval is not None and (type(interval) is not int or interval < 0):
            raise ValueError(
                f"auto_stop_interval must be a non-negative integer or None, got {interval!r}."
            )
        lifetime = self.lifetime_seconds
        if lifetime is not None and (type(lifetime) is not int or lifetime <= 0):
            raise ValueError(
                f"lifetime_seconds must be a positive integer or None, got {lifetime!r}."
            )

        # Validated explicitly because the agent-spec path does not type-check
        # custom-capability dataclass fields; a bad value should fail here, not
        # deep in the agent build.
        if self.instructions is not None and type(self.instructions) is not str:
            raise ValueError(f"instructions must be a string or None, got {self.instructions!r}.")

    def _non_default_owned_settings(self) -> list[str]:
        # Any explicit value for these is a creation request a reused sandbox cannot
        # honor; None is the only no-op.
        flagged = [
            name
            for name, value in (
                ("snapshot", self.snapshot),
                ("image", self.image),
                ("labels", self.labels),
                ("os_user", self.os_user),
                ("network_allow_list", self.network_allow_list),
                ("domain_allow_list", self.domain_allow_list),
                ("auto_stop_interval", self.auto_stop_interval),
                ("lifetime_seconds", self.lifetime_seconds),
                ("region", self.region),
            )
            if value is not None
        ]
        # Boolean settings declare their creation default: explicitly requesting the
        # default is a no-op for a reused sandbox, anything else is flagged.
        for name, value, server_default in (
            ("ephemeral", self.ephemeral, True),
            ("network_block_all", self.network_block_all, False),
        ):
            if value is not None and value is not server_default:
                flagged.append(name)
        return flagged

    def _non_default_reused_settings(self) -> list[str]:
        conflicts = self._non_default_owned_settings()
        for name, value in (
            ("env", self.env),
            ("sandbox_id", self.sandbox_id),
            ("workdir", self.workdir),
            ("api_key", self.api_key),
        ):
            if value is not None:
                conflicts.append(name)
        return conflicts

    def get_instructions(self) -> str | None:
        """Explain the sandbox to the model, unless overridden or disabled via `instructions`."""
        if self.instructions is not None:
            return self.instructions or None
        reused = self.sandbox_id is not None or self.session is not None
        template = _ATTACHED_INSTRUCTIONS if reused else _OWNED_INSTRUCTIONS
        # Report the deadline the toolset will actually apply (rounded up and clamped,
        # see `DaytonaSandboxToolset._command_timeout`), so the numbers cannot
        # contradict behavior.
        default_timeout = min(
            max(1, math.ceil(self.default_command_timeout)), self.max_command_timeout
        )
        return template.format(
            default_timeout=default_timeout, max_timeout=self.max_command_timeout
        )

    def get_toolset(self) -> AgentToolset[AgentDepsT]:
        """Build and return the Daytona sandbox toolset."""
        return DaytonaSandboxToolset[AgentDepsT](
            snapshot=self.snapshot,
            image=self.image,
            sandbox_id=self.sandbox_id,
            env=self.env,
            workdir=self.workdir,
            labels=self.labels,
            os_user=self.os_user,
            ephemeral=self.ephemeral,
            network_block_all=self.network_block_all,
            network_allow_list=self.network_allow_list,
            domain_allow_list=self.domain_allow_list,
            auto_stop_interval=self.auto_stop_interval,
            lifetime_seconds=self.lifetime_seconds,
            api_key=self.api_key,
            region=self.region,
            default_command_timeout=self.default_command_timeout,
            max_command_timeout=self.max_command_timeout,
            max_output_bytes=self.max_output_bytes,
            max_output_lines=self.max_output_lines,
            max_read_bytes=self.max_read_bytes,
            session=self.session,
        )
