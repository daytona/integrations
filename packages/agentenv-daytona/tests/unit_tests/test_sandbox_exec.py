"""DaytonaSandbox exec, Docker readiness and terminate over the v2 process and docker services."""

from __future__ import annotations

import pytest
from agent_env.providers.sandbox_providers.sandbox import NetworkPolicy
from daytona import (
    DaytonaConflictError,
    DaytonaConnectionError,
    DaytonaError,
    DaytonaNotFoundError,
)
from daytona.v2 import DockerWaitTimeoutError, InternalServerError

from agentenv_daytona.sandbox import DaytonaSandbox
from tests.unit_tests.fakes import (
    FakeDocker,
    FakeProcess,
    FakeRaw,
    Handler,
    Outcome,
    docker_not_ready,
)


def sandbox_with(handler: Handler, **raw_kwargs: object) -> tuple[DaytonaSandbox, FakeRaw]:
    raw = FakeRaw(process=FakeProcess(handler=handler), **raw_kwargs)  # type: ignore[arg-type]

    async def read_raw() -> FakeRaw:
        return raw

    return (
        DaytonaSandbox(
            raw, tunnel_urls={8080: "https://u"}, network_policy=NetworkPolicy(), read_raw=read_raw
        ),
        raw,
    )


def test_sandbox_presents_as_a_daytona_v2_vm() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))

    assert (sandbox.type, sandbox.mode, sandbox.sandbox_id, sandbox.vnc_url) == (
        "daytona-v2",
        "vm",
        raw.id,
        None,
    )
    assert sandbox.tunnel_urls == {8080: "https://u"}


async def test_exec_runs_the_exact_argv_without_a_shell_and_keeps_stdout_and_stderr_apart() -> None:
    sandbox, raw = sandbox_with(lambda argv: (3, "out\n", "err\n"))

    result = await sandbox.exec_with_output("sudo", "bash", "-c", "echo 'a b'; exit 3")

    assert result == (3, "out\n", "err\n")
    assert raw.process.commands == [["sudo", "bash", "-c", "echo 'a b'; exit 3"]]
    assert raw.process.runs == [{"timeout": None, "execution_timeout": None}]


async def test_an_error_of_the_api_itself_propagates() -> None:
    sandbox, _ = sandbox_with(lambda argv: DaytonaError("boom"))

    with pytest.raises(DaytonaError, match="boom"):
        await sandbox.exec_with_output("true")


@pytest.mark.parametrize(
    "error",
    [
        DaytonaConnectionError("reset"),
        InternalServerError("bad gateway", status_code=502, code="BAD_GATEWAY"),
    ],
)
async def test_a_dropped_transport_reads_as_exit_minus_one_which_exec_script_retries(
    error: Exception,
) -> None:
    outcomes: list[Outcome] = [error, (0, "ok\n", "")]
    sandbox, raw = sandbox_with(lambda argv: outcomes.pop(0))

    assert await sandbox.exec_script("echo ok", max_retries=1) == "ok\n"
    assert len(raw.process.commands) == 2


async def test_a_dropped_transport_without_retries_fails_the_script_with_exit_minus_one() -> None:
    sandbox, _ = sandbox_with(lambda argv: DaytonaConnectionError("reset"))

    with pytest.raises(RuntimeError, match=r"exit -1"):
        await sandbox.exec_script("echo ok")


async def test_a_command_with_no_exit_status_reads_as_minus_one_and_says_why() -> None:
    sandbox, _ = sandbox_with(lambda argv: (None, "partial", ""))

    code, out, err = await sandbox.exec_with_output("sleep", "100")

    assert (code, out) == (-1, "partial") and "timed_out" in err


async def test_terminate_of_a_gone_sandbox_is_not_an_error() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    raw.delete_error = DaytonaNotFoundError("gone")

    await sandbox.terminate()

    assert raw.deletes == 1


async def test_terminate_of_a_sandbox_daytona_is_already_deleting_is_not_an_error() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    raw.delete_error, raw.state = DaytonaConflictError("state change in progress"), "destroying"

    await sandbox.terminate()

    assert raw.deletes == 1


async def test_a_second_terminate_after_a_completed_delete_is_not_an_error() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    sandbox._DELETE_RETRY_DELAY = 0
    await sandbox.terminate()
    raw.delete_failures = [DaytonaConflictError("Sandbox state change in progress")]

    await sandbox.terminate()

    assert raw.deletes == 2


async def test_terminate_retries_a_409_for_another_state_change_in_progress() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    raw.delete_failures = [DaytonaConflictError("state change in progress")]
    sandbox._DELETE_RETRY_DELAY = 0

    await sandbox.terminate()

    assert (raw.deletes, raw.state) == (2, "destroyed")


async def test_terminate_gives_up_on_a_409_that_never_clears() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    raw.delete_error = DaytonaConflictError("state change in progress")
    sandbox._DELETE_RETRY_DELAY = 0

    with pytest.raises(DaytonaConflictError):
        await sandbox.terminate()

    assert raw.deletes == sandbox._DELETE_ATTEMPTS


async def test_terminate_surfaces_other_failures() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))
    raw.delete_error = DaytonaError("server error")

    with pytest.raises(DaytonaError):
        await sandbox.terminate()


async def test_wait_for_vm_waits_for_the_docker_daemon_daytona_starts() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "", ""))

    await sandbox.wait_for_vm()

    assert raw.docker.waits == [sandbox._VM_READY_TIMEOUT]
    assert raw.process.commands == []  # nothing is started or polled by hand


async def test_docker_that_cannot_start_fails_with_the_end_of_its_log() -> None:
    sandbox, raw = sandbox_with(
        lambda argv: (0, "", ""), docker=FakeDocker(failure=docker_not_ready())
    )
    raw.process.logs["p_dockerd"] = ["starting", "level=fatal msg=boom"]

    with pytest.raises(RuntimeError, match="(?s)Docker not ready.*failed.*level=fatal msg=boom"):
        await sandbox.wait_for_vm()


async def test_docker_still_starting_at_the_deadline_fails_too() -> None:
    sandbox, _ = sandbox_with(
        lambda argv: (0, "", ""), docker=FakeDocker(failure=DockerWaitTimeoutError(None))
    )

    with pytest.raises(RuntimeError, match="Docker not ready"):
        await sandbox.wait_for_vm()


async def test_setup_for_gateway_requires_the_compose_v2_plugin() -> None:
    def handler(argv: list[str]) -> Outcome:
        return (
            (1, "", "'compose' is not a docker command")
            if argv[2:4] == ["compose", "version"]
            else (0, "", "")
        )

    sandbox, raw = sandbox_with(handler)

    with pytest.raises(RuntimeError, match="Compose v2"):
        await sandbox.setup_vm_for_gateway([8080])
    assert raw.process.runs[-1] == {"timeout": 10, "execution_timeout": 10}


async def test_setup_for_gateway_opens_no_firewall_ports() -> None:
    sandbox, raw = sandbox_with(lambda argv: (0, "Docker Compose version v5\n", ""))

    await sandbox.setup_vm_for_gateway([8080])

    assert raw.process.commands == [["sudo", "docker", "compose", "version"]]
