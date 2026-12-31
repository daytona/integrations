from __future__ import annotations

import base64
import io
import json
from typing import Any
from unittest.mock import MagicMock, create_autospec

import pytest
from anthropic.types.beta import BetaToolResultBlockParam, BetaToolUseBlock
from daytona.v2 import (
    ComputerUseService,
    DisplayService,
    FileSystemService,
    KeyboardService,
    ListResult,
    MouseService,
    PortsService,
    ProcessResult,
    ProcessService,
    Sandbox,
    ScreenService,
)
from daytona.v2.computer_use_types import (
    ComputerUseDisplay,
    ComputerUseDisplayInfo,
    ComputerUsePoint,
    ComputerUseReadyStatus,
    ComputerUseScreenshot,
)
from PIL import Image


def png(width: int, height: int) -> str:
    out = io.BytesIO()
    Image.new("RGB", (width, height), "white").save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


def screenshot(data: str) -> ComputerUseScreenshot:
    return ComputerUseScreenshot(screenshot=data, size_bytes=len(data))


def result(stdout: str = "", exit_code: int = 0) -> ProcessResult:
    return ProcessResult(process_id="proc", reason="exited", exit_code=exit_code, stdout=stdout)


def fake_sandbox(width: int = 1280, height: int = 800) -> Any:
    """A Daytona v2 `Sandbox` double with a running desktop of the given size.

    Every service is autospecced from the real SDK classes, so a call with the wrong arguments
    (a positional argument to a keyword-only parameter, a name the SDK does not have) fails here
    as it would against Daytona."""
    sandbox = create_autospec(Sandbox, instance=True, name="sandbox")
    sandbox.id = "sbx-test"
    sandbox.state = "started"
    sandbox.start_pending = False
    sandbox.last_error = None
    sandbox.computer_use = cu = create_autospec(ComputerUseService, instance=True)
    cu.mouse = create_autospec(MouseService, instance=True)
    cu.keyboard = create_autospec(KeyboardService, instance=True)
    cu.screen = create_autospec(ScreenService, instance=True)
    cu.display = create_autospec(DisplayService, instance=True)
    sandbox.ports = create_autospec(PortsService, instance=True)
    sandbox.process = create_autospec(ProcessService, instance=True)
    sandbox.fs = create_autospec(FileSystemService, instance=True)
    cu.status.return_value = ComputerUseReadyStatus()
    cu.display.info.return_value = ComputerUseDisplayInfo(
        displays=(ComputerUseDisplay(id=0, x=0, y=0, width=width, height=height, is_active=True),)
    )
    cu.screen.screenshot.return_value = screenshot(png(width, height))
    cu.mouse.position.return_value = ComputerUsePoint(x=5, y=6)
    sandbox.ports.list_endpoints.return_value = ListResult(items=())
    sandbox.exec.return_value = result()
    return sandbox


def fake_client(sandbox: Any = None) -> Any:
    """A root `Daytona` client double whose `v2` namespace (and its `images`) is autospecced from
    the real SDK, returning `sandbox` from `create`."""
    from daytona.v2 import ImagesService
    from daytona.v2._sync import Daytona as V2Client

    client = MagicMock(name="daytona")
    client.v2 = create_autospec(V2Client, instance=True)
    client.v2.images = create_autospec(ImagesService, instance=True)
    if sandbox is not None:
        client.v2.create.return_value = sandbox
    return client


def xtest_actions(sandbox: MagicMock) -> list[list[Any]]:
    """The XTest event list of the last helper run."""
    command = sandbox.exec.call_args.args[0]
    actions: list[list[Any]] = json.loads(base64.b64decode(command.split()[-1]))
    return actions


def call(toolset: Any, name: str, input: dict[str, object]) -> BetaToolResultBlockParam:
    tool_use = BetaToolUseBlock(
        type="tool_use",
        id=f"toolu_{name}",
        name=name,
        input=input,
        toolset_name=toolset.toolset_name,
    )
    result: BetaToolResultBlockParam = toolset.tool_result(tool_use)
    return result


def blocks_of(result: BetaToolResultBlockParam) -> list[dict[str, Any]]:
    content = result.get("content", "")
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    return [dict(block) for block in content]


def text_of(result: BetaToolResultBlockParam) -> str:
    content = result.get("content", "")
    if isinstance(content, str):
        return content
    return "\n".join(str(dict(block).get("text", "")) for block in content)


class Clock:
    """`time` for `_sandbox`: frozen until something sleeps, so create budgets are exact."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


@pytest.fixture(autouse=True)
def clock(monkeypatch: pytest.MonkeyPatch) -> Clock:
    clock = Clock()
    monkeypatch.setattr("daytona_claude_toolsets._sandbox.time", clock)
    return clock


@pytest.fixture
def sandbox() -> Any:
    return fake_sandbox()
