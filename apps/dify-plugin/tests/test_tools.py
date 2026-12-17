import base64
import json
from typing import Any

import pytest
from daytona.v2 import (
    DISABLED,
    InterpreterError,
    InterpreterLogs,
    InterpreterOutput,
    InterpreterProcess,
    InterpreterResult,
    PreviewLink,
)
from dify_plugin.errors.tool import ToolProviderCredentialValidationError
from dify_plugin.file.entities import FileType
from dify_plugin.file.file import File
from fakes import (
    MagicMock,
    file_info,
    log_page,
    make_client,
    make_handle,
    make_sandbox,
    make_session,
    process_info,
    process_result,
)

import _client
from provider.daytona import DaytonaProvider
from tools.create_sandbox import CreateSandboxTool
from tools.destroy_sandbox import DestroySandboxTool
from tools.download_file import DownloadFileTool
from tools.find_in_files import FindInFilesTool
from tools.get_preview_url import GetPreviewUrlTool
from tools.get_service_logs import GetServiceLogsTool
from tools.git_clone import GitCloneTool
from tools.list_files import ListFilesTool
from tools.list_sandboxes import ListSandboxesTool
from tools.manage_sandbox import ManageSandboxTool
from tools.read_file import ReadFileTool
from tools.run_code import RunCodeTool
from tools.run_command import RunCommandTool
from tools.search_files import SearchFilesTool
from tools.start_service import StartServiceTool
from tools.upload_file import UploadFileTool
from tools.write_file import WriteFileTool

CREDENTIALS = {"api_key": "dtn_test"}


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Any:
    """A fake v2 client that `_client.run` hands to the tools, with one sandbox."""
    fake = make_client(make_sandbox())
    monkeypatch.setattr(_client, "_client_for", lambda api_key: fake)
    return fake


def sandbox_of(client: Any, sandbox_id: str = "sbx_test") -> Any:
    return client.sandboxes[sandbox_id]


def invoke(tool_cls: Any, params: dict[str, Any], credentials: dict[str, Any] = CREDENTIALS) -> dict[str, Any]:
    out: dict[str, Any] = {"json": None, "text": [], "blobs": []}
    for message in tool_cls.from_credentials(credentials)._invoke(params):
        kind = message.type.value
        if kind == "json":
            out["json"] = message.message.json_object
        elif kind == "text":
            out["text"].append(message.message.text)
        elif kind == "blob":
            out["blobs"].append((message.meta, message.message.blob))
    return out


# provider


def test_credentials_validated_with_one_page_list(client: Any) -> None:
    DaytonaProvider()._validate_credentials(CREDENTIALS)
    client.list.assert_awaited_once_with(limit=1)


def test_invalid_credentials_are_reported(client: Any) -> None:
    from daytona.v2 import AuthenticationError

    client.list.side_effect = AuthenticationError("unauthorized", status_code=401)
    with pytest.raises(ToolProviderCredentialValidationError, match="unauthorized"):
        DaytonaProvider()._validate_credentials(CREDENTIALS)


def test_legacy_custom_api_url_is_refused(client: Any) -> None:
    with pytest.raises(ToolProviderCredentialValidationError, match="no longer supported"):
        DaytonaProvider()._validate_credentials({**CREDENTIALS, "api_url": "https://dt.example.com/api"})
    client.list.assert_not_called()


def test_cloud_api_url_from_old_credentials_is_accepted(client: Any) -> None:
    DaytonaProvider()._validate_credentials({**CREDENTIALS, "api_url": "https://app.daytona.io/api/"})


# create_sandbox


def test_create_sandbox_default_image_is_persistent_with_auto_stop(client: Any) -> None:
    client.create_from_build.return_value = make_sandbox("sbx_new")
    out = invoke(CreateSandboxTool, {"name": "", "auto_stop_interval": 15.0})
    assert out["json"] == {"sandbox_id": "sbx_new"}
    builder = client.create_from_build.await_args.args[0]
    dockerfile = builder.to_dockerfile()
    for package in ("ipykernel", "pandas", "numpy", "scipy", "matplotlib", "seaborn"):
        assert package in dockerfile
    assert "git curl" in dockerfile
    kwargs = client.create_from_build.await_args.kwargs
    assert kwargs["persistent"] is True
    assert kwargs["lifecycle_policy"] == {
        "timeout_seconds": 365 * 24 * 60 * 60,
        "on_timeout": "stop",
        "wake_on_request": True,
        "idle_expiry_seconds": 900,
        "on_idle_timeout": "stop",
    }
    assert kwargs["build_timeout"] == _client.DEFAULT_IMAGE_BUILD_TIMEOUT_SECONDS
    assert "name" not in kwargs and "resources" not in kwargs and "env" not in kwargs


def test_create_sandbox_retries_a_dropped_connection_with_the_same_key(client: Any) -> None:
    from daytona.v2 import ConnectionError as DaytonaConnectionError

    client.create_from_build.side_effect = [DaytonaConnectionError("peer closed"), make_sandbox("sbx_new")]
    out = invoke(CreateSandboxTool, {})
    assert out["json"] == {"sandbox_id": "sbx_new"}
    first, second = client.create_from_build.await_args_list
    assert first.kwargs["idempotency_key"].startswith("dify-plugin-")
    assert first.kwargs["idempotency_key"] == second.kwargs["idempotency_key"]


def test_create_sandbox_named_create_keeps_the_name_derived_key(client: Any) -> None:
    client.create_from_build.return_value = make_sandbox("sbx_new")
    invoke(CreateSandboxTool, {"name": "analysis"})
    kwargs = client.create_from_build.await_args.kwargs
    assert kwargs["name"] == "analysis" and "idempotency_key" not in kwargs


def test_create_sandbox_auto_stop_zero_disables_idle_timeout(client: Any) -> None:
    client.create_from_build.return_value = make_sandbox("sbx_new")
    invoke(CreateSandboxTool, {"auto_stop_interval": 0})
    policy = client.create_from_build.await_args.kwargs["lifecycle_policy"]
    assert policy["idle_expiry_seconds"] is DISABLED
    assert "on_idle_timeout" not in policy


def test_create_sandbox_snapshot_is_a_registered_image(client: Any) -> None:
    client.create.return_value = make_sandbox("sbx_new")
    invoke(
        CreateSandboxTool,
        {
            "name": "analysis",
            "snapshot": "my-image",
            "image": "python:3.12-slim",
            "env_vars": '{"A": 1}',
            "cpu": 4.0,
            "memory": 8.0,
            "disk": 20.0,
        },
    )
    client.images.pull.assert_not_called()
    assert client.create.await_args.args == ("my-image",)
    kwargs = client.create.await_args.kwargs
    assert kwargs["name"] == "analysis"
    assert kwargs["env"] == {"A": "1"}
    resources = kwargs["resources"]
    assert (resources.cpu, resources.cpu_max) == (2.0, 2.0)
    if hasattr(resources, "memory_mib"):
        assert (resources.memory_mib, resources.memory_max_mib) == (8192, 8192)
        assert (resources.disk_mib, resources.disk_max_mib) == (20480, 20480)
        assert resources.memory is None and resources.disk is None
    else:  # daytona 2.13
        assert (resources.memory, resources.memory_max) == (8.0, 8.0)
        assert (resources.disk, resources.disk_max) == (20.0, 20.0)


def test_create_sandbox_registry_image_is_imported_first(client: Any) -> None:
    pulled = MagicMock()
    pulled.id = "img_pulled"
    client.images.pull.return_value = pulled
    client.create.return_value = make_sandbox("sbx_new")
    invoke(CreateSandboxTool, {"image": "python:3.12-slim"})
    assert client.images.pull.await_args.args == ("python:3.12-slim",)
    assert client.create.await_args.args == ("img_pulled",)


def test_create_sandbox_uses_the_configured_default_image(client: Any) -> None:
    client.create.return_value = make_sandbox("sbx_new")
    invoke(CreateSandboxTool, {}, {**CREDENTIALS, "default_image": " daytona-base "})
    assert client.create.await_args.args == ("daytona-base",)
    client.create_from_build.assert_not_called()


def test_create_sandbox_reports_a_default_image_still_building(client: Any) -> None:
    from daytona.v2 import ImageBuildTimeoutError

    client.create_from_build.side_effect = ImageBuildTimeoutError("timed out", status_code=408)
    with pytest.raises(ValueError, match="still being built"):
        invoke(CreateSandboxTool, {})


def test_create_sandbox_waits_for_a_sandbox_not_started_yet(client: Any) -> None:
    sandbox = make_sandbox("sbx_new", state="starting")
    client.create_from_build.return_value = sandbox
    invoke(CreateSandboxTool, {})
    sandbox.wait.assert_awaited_once_with(until="started", timeout=_client.STARTED_WAIT_SECONDS)


@pytest.mark.parametrize(
    "params, message",
    [
        ({"auto_stop_interval": 1.5}, "whole number"),
        ({"auto_stop_interval": -1}, "0 or more"),
        ({"env_vars": "[1]"}, "JSON object"),
        ({"cpu": "two"}, "whole number"),
    ],
)
def test_create_sandbox_rejects_bad_parameters(client: Any, params: dict, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        invoke(CreateSandboxTool, params)
    client.create.assert_not_called()


# list / destroy / manage


def test_list_sandboxes_stops_at_the_limit(client: Any) -> None:
    async def walk(**kwargs: Any) -> Any:
        assert kwargs == {"limit": 2}
        for i in range(5):
            yield make_sandbox(f"sbx_{i}", state="stopped" if i else "started")

    client.iter.side_effect = walk
    out = invoke(ListSandboxesTool, {"limit": 2})
    assert out["json"]["count"] == 2
    assert out["json"]["sandboxes"][0] == {"id": "sbx_0", "name": "sbx_0", "state": "started", "persistent": True}


def test_destroy_sandbox(client: Any) -> None:
    out = invoke(DestroySandboxTool, {"sandbox_id": "sbx_test"})
    assert out["json"] == {"success": True, "sandbox_id": "sbx_test"}
    sandbox_of(client).delete.assert_awaited_once()


def test_unknown_sandbox_is_reported(client: Any) -> None:
    with pytest.raises(ValueError, match="not found"):
        invoke(DestroySandboxTool, {"sandbox_id": "5756f59e-257f-426d-9c44-2378a46bf2be"})


@pytest.mark.parametrize(
    "action, start_state, method, end_state",
    [
        ("stop", "started", "stop", "stopped"),
        ("start", "stopped", "start", "started"),
        ("pause", "started", "pause", "paused"),
        ("resume", "paused", "resume", "started"),
    ],
)
def test_manage_sandbox_actions(client: Any, action: str, start_state: str, method: str, end_state: str) -> None:
    sandbox = sandbox_of(client)
    sandbox.state = start_state
    out = invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": action})
    getattr(sandbox, method).assert_awaited_once()
    assert out["json"]["state"] == end_state


def test_manage_sandbox_waits_for_a_transition_to_settle(client: Any) -> None:
    sandbox = sandbox_of(client)
    sandbox.state = "stopping"

    async def settle(**kwargs: Any) -> Any:
        sandbox.state = "stopped"
        return sandbox

    sandbox.wait.side_effect = settle
    out = invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "start"})
    sandbox.wait.assert_awaited_once_with(until=["stopped", "paused", "started"], timeout=150)
    sandbox.start.assert_awaited_once()
    assert out["json"]["state"] == "started"


def test_manage_sandbox_action_already_done_is_a_no_op(client: Any) -> None:
    sandbox = sandbox_of(client)
    out = invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "start"})
    sandbox.start.assert_not_called()
    assert out["json"]["state"] == "started"


def test_manage_sandbox_archive_was_removed(client: Any) -> None:
    with pytest.raises(ValueError, match="archive action is no longer available"):
        invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "archive"})
    client.get.assert_not_called()


def test_manage_sandbox_needs_a_persistent_sandbox(client: Any) -> None:
    sandbox_of(client).persistent = False
    with pytest.raises(ValueError, match="not persistent"):
        invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "stop"})


def test_manage_sandbox_resume_needs_a_paused_sandbox(client: Any) -> None:
    sandbox_of(client).state = "stopped"
    with pytest.raises(ValueError, match="use 'start'"):
        invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "resume"})


# run_command


def test_run_command_in_existing_sandbox(client: Any) -> None:
    sandbox = sandbox_of(client)
    calls = []

    async def exec_(command: str | None = None, **kwargs: Any) -> Any:
        calls.append((command, kwargs))
        if command == 'printf %s "$HOME"':
            return process_result(stdout="/root")
        return process_result(stdout="out\n", stderr="err\n", exit_code=3)

    sandbox.exec.side_effect = exec_
    out = invoke(
        RunCommandTool,
        {"sandbox_id": "sbx_test", "command": "make", "cwd": "project", "env_vars": '{"X": "1"}', "timeout": 30},
    )
    assert calls[-1] == ("make", {"cwd": "/root/project", "env": {"X": "1"}, "execution_timeout": 30})
    assert out["json"] == {
        "exit_code": 3,
        "output": "out\nerr\n",
        "stdout": "out\n",
        "stderr": "err\n",
        "sandbox_id": "sbx_test",
    }
    sandbox.delete.assert_not_called()


def test_run_command_timeout(client: Any) -> None:
    async def exec_(command: str | None = None, **kwargs: Any) -> Any:
        return process_result(stdout="start\n", exit_code=None, reason="timed_out")

    sandbox_of(client).exec.side_effect = exec_
    out = invoke(RunCommandTool, {"sandbox_id": "sbx_test", "command": "sleep 99", "timeout": 0})
    assert sandbox_of(client).exec.await_args.kwargs["execution_timeout"] is None
    assert out["json"]["exit_code"] == -1
    assert "timed out" in out["json"]["output"]


def test_run_command_ephemeral_sandbox_is_deleted(client: Any) -> None:
    ephemeral = make_sandbox("sbx_tmp")
    client.create_from_build.return_value = ephemeral
    out = invoke(RunCommandTool, {"command": "echo hi"})
    assert out["json"]["sandbox_id"] == "sbx_tmp"
    kwargs = client.create_from_build.await_args.kwargs
    assert kwargs["lifecycle_policy"] == {"timeout_seconds": 1800, "on_timeout": "delete"}
    assert "persistent" not in kwargs
    ephemeral.delete.assert_awaited_once()


def test_run_command_ephemeral_sandbox_is_deleted_on_error(client: Any) -> None:
    from daytona.v2 import ConnectionError as DaytonaConnectionError

    ephemeral = make_sandbox("sbx_tmp")
    ephemeral.exec.side_effect = DaytonaConnectionError("connection reset")
    client.create_from_build.return_value = ephemeral
    with pytest.raises(DaytonaConnectionError):
        invoke(RunCommandTool, {"command": "echo hi"})
    ephemeral.delete.assert_awaited_once()


# run_code


def interpreter_result(*, stdout: str = "", results: tuple = (), error: Any = None, exit_code: int | None = 0) -> InterpreterResult:
    return InterpreterResult(
        process=InterpreterProcess(reason="exited", exit_code=exit_code, process_id="p_code"),
        results=results,
        logs=InterpreterLogs(stdout=stdout, stderr=""),
        error=error,
    )


def test_run_code_uses_a_throwaway_context_and_returns_charts(client: Any) -> None:
    sandbox = sandbox_of(client)
    context = MagicMock()
    sandbox.interpreter.create_context.return_value = context
    png = base64.b64encode(b"\x89PNG\r\n\x1a\nsmall").decode()
    chart = InterpreterOutput(data={"image/png": png, "text/plain": "<Figure>"}, is_main_result=False, text="<Figure>", png=png)
    value = InterpreterOutput(data={"text/plain": "42"}, is_main_result=True, text="42")
    sandbox.run_code.return_value = interpreter_result(stdout="done\n", results=(chart, value))
    sandbox.process.connect.return_value = handle = make_handle("p_code")
    handle.logs.return_value = log_page(("stdout", "done\n"))

    out = invoke(RunCodeTool, {"sandbox_id": "sbx_test", "code": "plt.show()", "language": "python"})

    sandbox.interpreter.create_context.assert_awaited_once_with(language="python")
    assert sandbox.run_code.await_args.kwargs == {"context": context}
    sandbox.interpreter.delete_context.assert_awaited_once_with(context)
    assert out["blobs"] == [({"mime_type": "image/png"}, b"\x89PNG\r\n\x1a\nsmall")]
    assert out["json"] == {
        "exit_code": 0,
        "output": "done\n42\n",
        "sandbox_id": "sbx_test",
        "charts_count": 1,
        "charts": [{"mime_types": ["image/png"], "description": "<Figure>"}],
    }


def test_run_code_recovers_a_chart_split_across_log_frames(client: Any) -> None:
    # Over 64 KiB the sandbox splits an output across frames and SDK 2.15 drops it
    # (daytona/clients#975); the tool reads the log and joins the frames.
    sandbox = sandbox_of(client)
    sandbox.interpreter.create_context.return_value = MagicMock()
    sandbox.run_code.return_value = interpreter_result(stdout="done\n")
    png_bytes = b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 400
    payload = json.dumps({"data": {"image/png": base64.b64encode(png_bytes).decode(), "text/plain": "<Figure>"}})
    sandbox.process.connect.return_value = handle = make_handle("p_code")
    handle.logs.side_effect = [
        log_page(("stdout", "done\n"), ("display", payload[:65536]), eof=False),
        log_page(("display", payload[65536:])),
    ]
    out = invoke(RunCodeTool, {"sandbox_id": "sbx_test", "code": "plt.show()"})
    sandbox.process.connect.assert_called_once_with("p_code")
    assert handle.logs.await_args_list[1].kwargs == {"cursor": "2"}
    assert out["blobs"] == [({"mime_type": "image/png"}, png_bytes)]
    assert out["json"]["charts_count"] == 1


def test_run_code_error_output_and_exit_code(client: Any) -> None:
    sandbox = sandbox_of(client)
    sandbox.interpreter.create_context.return_value = MagicMock()
    error = InterpreterError(name="ZeroDivisionError", value="division by zero", traceback=("\x1b[31mZeroDivisionError\x1b[0m: division by zero",))
    sandbox.run_code.return_value = interpreter_result(stdout="before\n", error=error, exit_code=0)
    sandbox.process.connect.return_value = handle = make_handle("p_code")
    handle.logs.return_value = log_page()
    out = invoke(RunCodeTool, {"sandbox_id": "sbx_test", "code": "1/0"})
    assert out["json"]["exit_code"] == 1
    assert out["json"]["output"] == "before\nZeroDivisionError: division by zero\n"


def test_run_code_ephemeral_sandbox_and_language(client: Any) -> None:
    ephemeral = make_sandbox("sbx_tmp")
    client.create_from_build.return_value = ephemeral
    ephemeral.interpreter.create_context.return_value = MagicMock()
    ephemeral.run_code.return_value = interpreter_result(stdout="2\n")
    ephemeral.process.connect.return_value = handle = make_handle("p_code")
    handle.logs.return_value = log_page()
    out = invoke(RunCodeTool, {"code": "console.log(1 + 1)", "language": "javascript"})
    ephemeral.interpreter.create_context.assert_awaited_once_with(language="javascript")
    assert out["json"]["sandbox_id"] == "sbx_tmp"
    ephemeral.delete.assert_awaited_once()


def test_run_code_rejects_unknown_language(client: Any) -> None:
    with pytest.raises(ValueError, match="Invalid language"):
        invoke(RunCodeTool, {"code": "x", "language": "ruby"})


# services


def test_start_service_uses_a_named_session(client: Any) -> None:
    sandbox = sandbox_of(client)
    session = make_session()
    sandbox.process.create_session.return_value = session
    session.start.return_value = make_handle("p_cmd")
    out = invoke(StartServiceTool, {"sandbox_id": "sbx_test", "command": "python -m http.server"})
    name = sandbox.process.create_session.await_args.kwargs["name"]
    assert name.startswith("svc-") and out["json"]["session_id"] == name
    assert out["json"]["cmd_id"] == "p_cmd"
    session.start.assert_awaited_once_with("python -m http.server", keep_logs="until_cleanup")


def test_start_service_deletes_the_session_when_the_command_fails(client: Any) -> None:
    from daytona.v2 import BadRequestError

    session = make_session()
    sandbox_of(client).process.create_session.return_value = session
    session.start.side_effect = BadRequestError("bad", status_code=400)
    with pytest.raises(BadRequestError):
        invoke(StartServiceTool, {"sandbox_id": "sbx_test", "command": "x"})
    session.delete.assert_awaited_once()


def test_get_service_logs_reads_the_latest_command_of_the_session(client: Any) -> None:
    from datetime import timedelta

    from fakes import NOW

    sandbox = sandbox_of(client)
    sandbox.process.get.return_value = process_info("p_session", kind="session")
    sandbox.process.list.return_value = MagicMock(
        items=(process_info("p_old", created_at=NOW), process_info("p_new", created_at=NOW + timedelta(seconds=1)))
    )
    sandbox.process.connect.return_value = handle = make_handle("p_new")
    handle.get.return_value = process_info("p_new")
    handle.logs.return_value = log_page(("stdout", "up\n"), ("stderr", "GET /\n"), ("stdout", "more\n"))
    out = invoke(GetServiceLogsTool, {"sandbox_id": "sbx_test", "session_id": "svc-1"})
    sandbox.process.get.assert_awaited_once_with("svc-1")
    sandbox.process.list.assert_awaited_once_with(session_id="p_session")
    sandbox.process.connect.assert_called_once_with("p_new")
    assert out["text"] == ["up\nGET /\nmore\n"]
    assert out["json"] == {
        "session_id": "svc-1",
        "cmd_id": "p_new",
        "sandbox_id": "sbx_test",
        "stdout": "up\nmore\n",
        "stderr": "GET /\n",
        "running": True,
        "exit_code": None,
    }


def test_get_service_logs_with_cmd_id_and_unknown_session(client: Any) -> None:
    from daytona.v2 import ProcessNotFoundError

    sandbox = sandbox_of(client)
    sandbox.process.connect.return_value = handle = make_handle("p_cmd")
    handle.get.return_value = process_info("p_cmd", state="terminal", exit_code=1)
    handle.logs.return_value = log_page(("stderr", "boom\n"))
    out = invoke(GetServiceLogsTool, {"sandbox_id": "sbx_test", "session_id": "svc-1", "cmd_id": "p_cmd"})
    sandbox.process.get.assert_not_called()
    assert out["json"]["running"] is False and out["json"]["exit_code"] == 1

    sandbox.process.get.side_effect = ProcessNotFoundError("gone", status_code=404)
    with pytest.raises(ValueError, match="Session 'svc-2' not found"):
        invoke(GetServiceLogsTool, {"sandbox_id": "sbx_test", "session_id": "svc-2"})


def test_get_preview_url(client: Any) -> None:
    from fakes import NOW

    sandbox_of(client).ports.preview_link.return_value = PreviewLink(url="https://8080-x.example", token="tok", expires_at=NOW)
    out = invoke(GetPreviewUrlTool, {"sandbox_id": "sbx_test", "port": 8080.0})
    sandbox_of(client).ports.preview_link.assert_awaited_once_with(8080)
    assert out["json"] == {
        "url": "https://8080-x.example",
        "token": "tok",
        "token_expires_at": NOW.isoformat(),
        "port": 8080,
        "sandbox_id": "sbx_test",
    }


# files


def test_file_tools_resolve_relative_paths_against_home(client: Any) -> None:
    sandbox = sandbox_of(client)
    sandbox.fs.stat.return_value = file_info("notes.txt", size=5)
    sandbox.fs.read_bytes.return_value = b"hello"

    out = invoke(ReadFileTool, {"sandbox_id": "sbx_test", "remote_path": "notes.txt"})
    assert out["text"] == ["hello"]
    assert out["json"]["remote_path"] == "/root/notes.txt"
    sandbox.fs.read_bytes.assert_awaited_with("/root/notes.txt", max_response_bytes=_client.MAX_FILE_SIZE)

    out = invoke(DownloadFileTool, {"sandbox_id": "sbx_test", "remote_path": "/tmp/out.csv"})
    assert out["blobs"] == [({"mime_type": "text/csv", "filename": "out.csv"}, b"hello")]

    out = invoke(WriteFileTool, {"sandbox_id": "sbx_test", "remote_path": "a/b.txt", "content": "hi"})
    sandbox.fs.write_bytes.assert_awaited_with("/root/a/b.txt", b"hi")
    assert out["json"]["remote_path"] == "/root/a/b.txt"

    upload = File(url="https://files.invalid/x", type=FileType.DOCUMENT, size=3)
    upload._blob = b"abc"
    invoke(UploadFileTool, {"sandbox_id": "sbx_test", "file": upload, "remote_path": "/tmp/x.bin"})
    sandbox.fs.write_bytes.assert_awaited_with("/tmp/x.bin", b"abc")


def test_read_file_rejects_large_files_before_download(client: Any) -> None:
    sandbox = sandbox_of(client)
    sandbox.fs.stat.return_value = file_info("big", size=_client.MAX_FILE_SIZE + 1)
    with pytest.raises(ValueError, match="exceeds maximum"):
        invoke(ReadFileTool, {"sandbox_id": "sbx_test", "remote_path": "/root/big"})
    sandbox.fs.read_bytes.assert_not_called()


def test_list_search_find_and_clone(client: Any) -> None:
    from daytona.v2 import FileMatch, FileSearchResult, ListResult

    sandbox = sandbox_of(client)
    sandbox.fs.list.return_value = ListResult(items=[file_info("src", is_dir=True), file_info("a.py", size=10)])
    out = invoke(ListFilesTool, {"sandbox_id": "sbx_test", "path": "/root"})
    assert out["json"]["entries"][0] == {"name": "src", "size": 0, "is_dir": True, "mode": "drwxr-xr-x", "owner": "0"}

    sandbox.fs.glob.return_value = FileSearchResult(items=["/root/a.py"])
    out = invoke(SearchFilesTool, {"sandbox_id": "sbx_test", "path": "/root", "pattern": "*.py"})
    sandbox.fs.glob.assert_awaited_once_with("/root", "*.py")
    assert out["json"]["files"] == ["/root/a.py"]

    sandbox.fs.grep.return_value = FileSearchResult(items=[FileMatch(file="/root/a.py", line=3, content="TODO")])
    out = invoke(FindInFilesTool, {"sandbox_id": "sbx_test", "path": ".", "pattern": "TODO"})
    sandbox.fs.grep.assert_awaited_once_with("/root/.", "TODO")
    assert out["json"]["matches"] == [{"file": "/root/a.py", "line_number": 3, "line_content": "TODO"}]

    out = invoke(
        GitCloneTool,
        {"sandbox_id": "sbx_test", "url": "https://user:secret@github.com/o/r.git", "path": "r", "branch": "dev", "password": "p"},
    )
    sandbox.git.clone.assert_awaited_once_with(
        "https://user:secret@github.com/o/r.git", "/root/r", branch="dev", commit_id=None, username=None, password="p"
    )
    assert out["json"]["url"] == "https://github.com/o/r.git"
    assert out["json"]["path"] == "/root/r"


# sandbox state


def test_tool_on_a_stopped_sandbox_says_how_to_start_it(client: Any) -> None:
    from daytona.v2 import SandboxNotRunningError

    sandbox = sandbox_of(client)
    sandbox.fs.list.side_effect = SandboxNotRunningError("sandbox not running", status_code=409)
    with pytest.raises(ValueError, match="manage_sandbox: action 'start'"):
        invoke(ListFilesTool, {"sandbox_id": "sbx_test", "path": "/root"})


def test_deleted_sandbox_is_reported_and_destroy_is_idempotent(client: Any) -> None:
    sandbox = sandbox_of(client)
    sandbox.state = "destroyed"
    with pytest.raises(ValueError, match="has been deleted"):
        invoke(ListFilesTool, {"sandbox_id": "sbx_test", "path": "/root"})
    with pytest.raises(ValueError, match="has been deleted"):
        invoke(ManageSandboxTool, {"sandbox_id": "sbx_test", "action": "start"})
    out = invoke(DestroySandboxTool, {"sandbox_id": "sbx_test"})
    assert out["json"]["success"] is True
    sandbox.delete.assert_not_called()
