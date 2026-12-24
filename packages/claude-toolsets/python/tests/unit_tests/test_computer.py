from __future__ import annotations

import base64
import inspect
import io
import logging
import struct
from typing import Any
from unittest.mock import MagicMock, call as mock_call, patch

import pytest
from anthropic.tools import ToolsetClosedError, ToolsetConfigError
from daytona import DaytonaConflictError
from daytona.v2 import (
    BadRequestError,
    ComputerUseResolution,
    ConflictError,
    InternalServerError,
    ListResult,
    PreviewEndpoint,
    SandboxTerminalStateError,
)
from daytona.v2.computer_use_types import (
    ComputerUseNotStartedStatus,
    ComputerUsePoint,
    ComputerUseReadyStatus,
    ComputerUseStartingStatus,
)
from PIL import Image

from daytona_claude_toolsets import DaytonaComputer
from daytona_claude_toolsets.computer import INVALID_SCREENSHOT_ERROR, SCREENSHOT_BOUNDS

from .conftest import (
    blocks_of,
    call,
    fake_client,
    fake_sandbox,
    png,
    screenshot,
    text_of,
    xtest_actions,
)


def approve(_context: object) -> bool:
    return True


def computer(sandbox: MagicMock, **kwargs: Any) -> DaytonaComputer:
    return DaytonaComputer(sandbox, confirm=approve, settle_delay=0, **kwargs)


def png_header(
    width: int,
    height: int,
    *,
    compression: int = 0,
    filter_method: int = 0,
    interlace: int = 0,
) -> str:
    """Enough of a PNG for the driver to reject its IHDR without asking Pillow to decode it."""
    data = bytearray(b"\x89PNG\r\n\x1a\n" + struct.pack(">I4sII", 13, b"IHDR", width, height))
    data.extend((8, 6, compression, filter_method, interlace))
    return base64.b64encode(data).decode()


def test_keyboard_members_require_confirm(sandbox: MagicMock) -> None:
    with pytest.raises(ToolsetConfigError):
        DaytonaComputer(sandbox)
    # turning the keyboard members off lifts the requirement, and the configs pass through
    off = {"enabled": False}
    toolset = DaytonaComputer(sandbox, configs={"type": off, "key": off, "hold_key": off})
    assert toolset.configs is not None and toolset.configs["type"] == off


def test_every_member_is_offered(sandbox: MagicMock) -> None:
    configs: dict[str, Any] = dict(computer(sandbox).configs or {})
    assert not [name for name, config in configs.items() if config.get("enabled") is False]


def test_off_screen_coordinates_are_refused_not_clamped(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    for point in ([1280, 10], [10, 800], [-1, 0]):
        result = call(toolset, "left_click", {"coordinate": point})
        assert result.get("is_error") is True
        assert "outside the 1280x800 screen" in text_of(result)
    sandbox.computer_use.mouse.click.assert_not_called()


def test_coordinates_are_scaled_to_the_real_screen() -> None:
    sandbox = fake_sandbox(2560, 1440)
    toolset = computer(sandbox)
    assert (toolset.width, toolset.height) == (1920, 1080)
    call(toolset, "mouse_move", {"coordinate": [960, 540]})
    sandbox.computer_use.mouse.move.assert_called_once_with(x=1280, y=720)
    sandbox.computer_use.mouse.position.return_value = ComputerUsePoint(x=2559, y=1439)
    assert text_of(call(toolset, "cursor_position", {})) == "X=1919,Y=1079"
    shot = call(toolset, "screenshot", {})
    image = blocks_of(shot)[0]
    decoded = Image.open(io.BytesIO(base64.b64decode(image["source"]["data"])))
    assert decoded.size == (1920, 1080)


def test_zoom_crops_and_scales_up(sandbox: MagicMock) -> None:
    result = call(computer(sandbox), "zoom", {"region": [10, 20, 210, 120]})
    sandbox.computer_use.screen.screenshot.assert_called_once_with()
    data = blocks_of(result)[0]["source"]["data"]
    assert Image.open(io.BytesIO(base64.b64decode(data))).size == (1280, 640)
    refused = call(computer(sandbox), "zoom", {"region": [0, 0, 1281, 10]})
    assert refused.get("is_error") is True


@pytest.mark.parametrize(
    "data",
    [
        png_header(100_000, 100_000),
        png_header(8193, 10),
        png_header(10, 8193),
        png_header(8192, 8192),
        png_header(1280, 800, compression=1),
        png_header(1280, 800, filter_method=1),
        png_header(1280, 800, interlace=1),
    ],
)
@pytest.mark.parametrize("member", ["screenshot", "zoom"])
def test_screenshot_headers_are_bounded_before_pillow_decodes(
    sandbox: MagicMock, data: str, member: str
) -> None:
    sandbox.computer_use.screen.screenshot.return_value = screenshot(data)
    with patch("daytona_claude_toolsets.computer.Image.open") as image_open:
        result = call(
            computer(sandbox),
            member,
            {"region": [10, 20, 210, 120]} if member == "zoom" else {},
        )
    assert result.get("is_error") is True
    assert text_of(result) == INVALID_SCREENSHOT_ERROR
    image_open.assert_not_called()


def test_screenshot_base64_size_is_bounded_before_decoding(sandbox: MagicMock) -> None:
    sandbox.computer_use.screen.screenshot.return_value = screenshot(
        "A" * (((SCREENSHOT_BOUNDS.max_bytes + 2) // 3) * 4 + 1)
    )
    with patch("daytona_claude_toolsets.computer.base64.b64decode") as decode:
        result = call(computer(sandbox), "screenshot", {})
    assert text_of(result) == INVALID_SCREENSHOT_ERROR
    decode.assert_not_called()


@pytest.mark.parametrize("data", ["", "not base64!", base64.b64encode(b"not png").decode()])
def test_invalid_screenshot_bytes_use_the_fixed_phrase(sandbox: MagicMock, data: str) -> None:
    sandbox.computer_use.screen.screenshot.return_value = screenshot(data)
    result = call(computer(sandbox), "screenshot", {})
    assert text_of(result) == INVALID_SCREENSHOT_ERROR


def test_zoom_rechecks_a_region_after_the_desktop_shrinks(sandbox: MagicMock) -> None:
    sandbox.computer_use.screen.screenshot.return_value = screenshot(png(100, 100))
    result = call(computer(sandbox), "zoom", {"region": [10, 20, 210, 120]})
    assert result.get("is_error") is True
    assert text_of(result) == (
        "The desktop changed size; region must satisfy 0 <= x0 < x1 <= 100 and "
        "0 <= y0 < y1 <= 100 (the screen in screenshot pixels)."
    )


@pytest.mark.parametrize("member", ["screenshot", "zoom"])
def test_a_screenshot_waits_out_the_settle_delay_after_an_input(
    sandbox: MagicMock, member: str
) -> None:
    """Both members return a frame, and a frame taken straight after a click shows the screen
    before the click landed. `zoom` is a screenshot of a region, so it waits like the full one."""
    toolset = DaytonaComputer(sandbox, confirm=approve, settle_delay=0.3)
    call(toolset, "left_click", {"coordinate": [10, 10]})
    with patch("daytona_claude_toolsets.computer.time.sleep") as sleep:
        call(toolset, member, {"region": [10, 20, 210, 120]} if member == "zoom" else {})
    waited = [c.args[0] for c in sleep.call_args_list]
    assert waited and 0 < waited[0] <= 0.3, f"{member} did not wait for the screen to settle"


@pytest.mark.parametrize(
    ("text", "key", "modifiers"),
    [
        ("Return", "enter", []),
        ("ctrl+s", "s", ["ctrl"]),
        ("Page_Up", "pageup", []),
        ("!", "1", ["shift"]),
        ("ctrl+shift+Escape", "escape", ["ctrl", "shift"]),
        ("super+e", "e", ["cmd"]),
        ("F12", "f12", []),
        ("alt+Left", "left", ["alt"]),
    ],
)
def test_key_names_map_to_daytona(
    sandbox: MagicMock, text: str, key: str, modifiers: list[str]
) -> None:
    call(computer(sandbox), "key", {"text": text})
    sandbox.computer_use.keyboard.key.assert_called_once_with(key=key, modifiers=modifiers)
    sandbox.exec.assert_not_called()


def test_key_sequence_and_repeat(sandbox: MagicMock) -> None:
    call(computer(sandbox), "key", {"text": "ctrl+a BackSpace", "repeat": 2})
    presses = [c.kwargs for c in sandbox.computer_use.keyboard.key.call_args_list]
    assert presses == [
        {"key": "a", "modifiers": ["ctrl"]},
        {"key": "backspace", "modifiers": []},
        {"key": "a", "modifiers": ["ctrl"]},
        {"key": "backspace", "modifiers": []},
    ]


def test_a_character_outside_the_named_keys_is_typed(sandbox: MagicMock) -> None:
    call(computer(sandbox), "key", {"text": "é"})
    sandbox.computer_use.keyboard.type.assert_called_once_with(text="é")
    sandbox.computer_use.keyboard.key.assert_not_called()


@pytest.mark.parametrize(
    ("text", "keysym"),
    [
        ("KP_Enter", "KP_Enter"),
        ("KP_Add", "KP_Add"),
        ("KP_Subtract", "KP_Subtract"),
        ("KP_Multiply", "KP_Multiply"),
        ("KP_Divide", "KP_Divide"),
        ("KP_5", "KP_5"),
        ("KP_Decimal", "KP_Decimal"),
        ("F13", "F13"),
        ("Caps_Lock", "Caps_Lock"),
        ("Num_Lock", "Num_Lock"),
        ("Menu", "Menu"),
        ("Print", "Print"),
    ],
)
def test_keys_the_api_has_no_name_for_use_xtest(sandbox: MagicMock, text: str, keysym: str) -> None:
    """The v2 desktop names no numpad key, F13-F24, Caps Lock, Num Lock or Menu: asked for one,
    its keyboard answers 400 `unknown key` (checked live), so they go out as X keysyms."""
    call(computer(sandbox), "key", {"text": text})
    sandbox.computer_use.keyboard.key.assert_not_called()
    assert xtest_actions(sandbox) == [["keydown", keysym], ["keyup", keysym]]


def test_the_xtest_helper_is_valid_python() -> None:
    from daytona_claude_toolsets._xtest import SCRIPT

    compile(SCRIPT, "xtest-helper", "exec")


def test_unsupported_keysym_goes_through_xtest(sandbox: MagicMock) -> None:
    call(computer(sandbox), "key", {"text": "ctrl+XF86AudioPlay"})
    sandbox.computer_use.keyboard.key.assert_not_called()
    assert xtest_actions(sandbox) == [
        ["keydown", "Control_L"],
        ["keydown", "XF86AudioPlay"],
        ["keyup", "XF86AudioPlay"],
        ["keyup", "Control_L"],
    ]


def test_the_xtest_helper_is_uploaded_once_to_an_absolute_path(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    call(toolset, "key", {"text": "KP_Enter"})
    call(toolset, "key", {"text": "KP_Add"})
    sandbox.fs.write_bytes.assert_called_once()
    path = sandbox.fs.write_bytes.call_args.args[0]
    assert path.startswith("/tmp/daytona-claude-toolsets-xtest-") and path.endswith(".py")
    toolset.close()
    sandbox.fs.remove.assert_called_once_with(path)  # a borrowed sandbox is left as it was


@pytest.mark.parametrize(
    ("output", "message"),
    [
        ("unknown-key:XF86Nope", "Unknown key 'XF86Nope'"),
        ("no-display", "The desktop is not running"),
        ("no-xlib", "X libraries could not be found"),
        ("", "The desktop did not accept the input."),
    ],
)
def test_xtest_failures_read_as_fixed_phrases(
    sandbox: MagicMock, output: str, message: str
) -> None:
    from .conftest import result

    sandbox.exec.return_value = result(output, exit_code=4)
    response = call(computer(sandbox), "key", {"text": "XF86Nope"})
    assert response.get("is_error") is True
    assert message in text_of(response)


def test_modifier_only_chords_are_pressed_natively(sandbox: MagicMock) -> None:
    call(computer(sandbox), "key", {"text": "super ctrl+alt"})
    assert sandbox.computer_use.keyboard.mock_calls == [
        mock_call.down(key="cmd"),
        mock_call.up(key="cmd"),
        mock_call.down(key="ctrl"),
        mock_call.down(key="alt"),
        mock_call.up(key="alt"),
        mock_call.up(key="ctrl"),
    ]
    sandbox.exec.assert_not_called()


def test_hold_with_unsupported_keysym_uses_only_xtest(sandbox: MagicMock) -> None:
    call(computer(sandbox), "hold_key", {"text": "ctrl+XF86AudioPlay", "duration": 2})
    assert xtest_actions(sandbox) == [
        ["keydown", "Control_L"],
        ["keydown", "XF86AudioPlay"],
        ["sleep", 2],
        ["keyup", "XF86AudioPlay"],
        ["keyup", "Control_L"],
    ]
    sandbox.computer_use.keyboard.down.assert_not_called()


def test_modifiers_are_held_during_a_click(sandbox: MagicMock) -> None:
    call(computer(sandbox), "left_click", {"coordinate": [100, 200], "text": "ctrl+shift"})
    sandbox.computer_use.mouse.click.assert_called_once_with(
        x=100, y=200, button="left", clicks=1, modifiers=["ctrl", "shift"]
    )
    sandbox.computer_use.keyboard.down.assert_not_called()
    sandbox.exec.assert_not_called()


def test_plain_clicks_use_the_computer_use_api(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    call(toolset, "right_click", {"coordinate": [1, 2]})
    call(toolset, "middle_click", {"coordinate": [1, 2]})
    call(toolset, "double_click", {})
    assert sandbox.computer_use.mouse.click.call_args_list == [
        mock_call(x=1, y=2, button="right", clicks=1, modifiers=[]),
        mock_call(x=1, y=2, button="middle", clicks=1, modifiers=[]),
        mock_call(x=5, y=6, button="left", clicks=2, modifiers=[]),
    ]


def test_triple_click_and_horizontal_scroll_use_native_api(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    call(toolset, "triple_click", {"coordinate": [3, 4]})
    sandbox.computer_use.mouse.click.assert_called_once_with(
        x=3, y=4, button="left", clicks=3, modifiers=[]
    )
    call(toolset, "scroll", {"coordinate": [3, 4], "scroll_direction": "left", "scroll_amount": 2})
    sandbox.computer_use.mouse.scroll.assert_called_once_with(
        x=3, y=4, direction="left", amount=2, modifiers=[]
    )
    call(toolset, "scroll", {"scroll_direction": "down", "scroll_amount": 3, "text": "ctrl"})
    assert sandbox.computer_use.mouse.scroll.call_args_list[-1] == mock_call(
        x=5, y=6, direction="down", amount=3, modifiers=["ctrl"]
    )
    sandbox.exec.assert_not_called()


def test_scroll_amount_is_bounded(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    for amount in (0, 51):
        result = call(toolset, "scroll", {"scroll_direction": "up", "scroll_amount": amount})
        assert result.get("is_error") is True
    sandbox.computer_use.mouse.scroll.assert_not_called()


def test_a_key_held_during_a_click_is_held_natively(sandbox: MagicMock) -> None:
    """`ctrl+a` + click: the modifier rides on the click, the plain key is held around it with the
    keyboard's own down and up (checked live: down("a"), click, up("a") works on v2)."""
    events = MagicMock()
    events.attach_mock(sandbox.computer_use.keyboard, "keyboard")
    events.attach_mock(sandbox.computer_use.mouse, "mouse")
    call(computer(sandbox), "left_click", {"coordinate": [3, 4], "text": "ctrl+a"})
    assert events.mock_calls == [
        mock_call.keyboard.down(key="a"),
        mock_call.mouse.click(x=3, y=4, button="left", clicks=1, modifiers=["ctrl"]),
        mock_call.keyboard.up(key="a"),
    ]
    sandbox.exec.assert_not_called()


def test_a_shifted_key_held_during_a_drag_adds_shift(sandbox: MagicMock) -> None:
    events = MagicMock()
    events.attach_mock(sandbox.computer_use.keyboard, "keyboard")
    events.attach_mock(sandbox.computer_use.mouse, "mouse")
    call(
        computer(sandbox),
        "left_click_drag",
        {"start_coordinate": [1, 2], "coordinate": [3, 4], "text": "A"},
    )
    assert events.mock_calls == [
        mock_call.keyboard.down(key="a"),
        mock_call.mouse.drag(start_x=1, start_y=2, end_x=3, end_y=4, modifiers=["shift"]),
        mock_call.keyboard.up(key="a"),
    ]


def test_the_held_key_is_released_when_the_click_fails(sandbox: MagicMock) -> None:
    sandbox.computer_use.mouse.click.side_effect = InternalServerError("boom", status_code=500)
    result = call(computer(sandbox), "left_click", {"coordinate": [3, 4], "text": "a"})
    assert result.get("is_error") is True
    assert text_of(result) == "The sandbox desktop could not click."
    sandbox.computer_use.keyboard.up.assert_called_once_with(key="a")


def test_a_click_holding_a_key_with_no_api_name_uses_xtest(sandbox: MagicMock) -> None:
    call(computer(sandbox), "left_click", {"coordinate": [3, 4], "text": "ctrl+KP_Enter"})
    sandbox.computer_use.mouse.click.assert_not_called()
    assert xtest_actions(sandbox) == [
        ["move", 3, 4],
        ["keydown", "Control_L"],
        ["keydown", "KP_Enter"],
        ["down", 1],
        ["up", 1],
        ["keyup", "KP_Enter"],
        ["keyup", "Control_L"],
    ]


def test_scroll_and_drag_holding_a_key_with_no_api_name_use_xtest(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    call(toolset, "scroll", {"scroll_direction": "right", "scroll_amount": 2, "text": "F13"})
    assert xtest_actions(sandbox) == [
        ["move", 5, 6],
        ["keydown", "F13"],
        ["down", 7],
        ["up", 7],
        ["down", 7],
        ["up", 7],
        ["keyup", "F13"],
    ]
    call(
        toolset,
        "left_click_drag",
        {"start_coordinate": [1, 2], "coordinate": [3, 4], "text": "F13"},
    )
    assert xtest_actions(sandbox) == [
        ["move", 1, 2],
        ["keydown", "F13"],
        ["down", 1],
        ["move", 3, 4],
        ["up", 1],
        ["keyup", "F13"],
    ]
    sandbox.computer_use.mouse.scroll.assert_not_called()
    sandbox.computer_use.mouse.drag.assert_not_called()


def test_native_mouse_down_up_and_modifier_drag(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    call(toolset, "left_mouse_down", {})
    call(toolset, "left_mouse_up", {})
    call(
        toolset,
        "left_click_drag",
        {"start_coordinate": [1, 2], "coordinate": [3, 4], "text": "shift"},
    )
    sandbox.computer_use.mouse.down.assert_called_once_with()
    sandbox.computer_use.mouse.up.assert_called_once_with()
    sandbox.computer_use.mouse.drag.assert_called_once_with(
        start_x=1, start_y=2, end_x=3, end_y=4, modifiers=["shift"]
    )
    sandbox.exec.assert_not_called()


def test_durations_are_bounded(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    cases: list[tuple[str, dict[str, object]]] = [
        ("wait", {"duration": 31}),
        ("wait", {"duration": -1}),
        ("hold_key", {"text": "shift", "duration": 31}),
    ]
    for name, input in cases:
        result = call(toolset, name, input)
        assert result.get("is_error") is True and "between 0 and 30" in text_of(result)


def test_hold_modifier_chord_uses_native_down_and_reverse_up(sandbox: MagicMock) -> None:
    with patch("daytona_claude_toolsets.computer.time.sleep") as sleep:
        events = MagicMock()
        events.attach_mock(sandbox.computer_use.keyboard.down, "down")
        events.attach_mock(sleep, "sleep")
        events.attach_mock(sandbox.computer_use.keyboard.up, "up")
        call(computer(sandbox), "hold_key", {"text": "ctrl+shift", "duration": 2})
    assert events.mock_calls == [
        mock_call.down(key="ctrl"),
        mock_call.down(key="shift"),
        mock_call.sleep(2),
        mock_call.up(key="shift"),
        mock_call.up(key="ctrl"),
    ]
    sandbox.exec.assert_not_called()


def test_hold_numpad_key_uses_xtest(sandbox: MagicMock) -> None:
    with patch("daytona_claude_toolsets.computer.time.sleep"):
        call(computer(sandbox), "hold_key", {"text": "KP_Add", "duration": 0})
    assert xtest_actions(sandbox) == [
        ["keydown", "KP_Add"],
        ["sleep", 0],
        ["keyup", "KP_Add"],
    ]
    sandbox.computer_use.keyboard.down.assert_not_called()


@pytest.mark.parametrize("text", ["A", "exclam", "shift+exclam"])
def test_hold_shifted_key_uses_implicit_deduplicated_shift(sandbox: MagicMock, text: str) -> None:
    with patch("daytona_claude_toolsets.computer.time.sleep"):
        call(computer(sandbox), "hold_key", {"text": text, "duration": 0})
    assert sandbox.computer_use.keyboard.mock_calls == [
        mock_call.down(key="shift"),
        mock_call.down(key="a" if text == "A" else "1"),
        mock_call.up(key="a" if text == "A" else "1"),
        mock_call.up(key="shift"),
    ]
    sandbox.exec.assert_not_called()


def test_hold_runtime_failure_releases_held_keys_and_uses_desktop_error(
    sandbox: MagicMock,
) -> None:
    sandbox.computer_use.keyboard.down.side_effect = [None, BadRequestError("down failed")]
    result = call(computer(sandbox), "hold_key", {"text": "ctrl+a", "duration": 1})
    assert result.get("is_error") is True
    assert text_of(result) == "The sandbox desktop could not hold the key."
    sandbox.computer_use.keyboard.up.assert_called_once_with(key="ctrl")


def test_hold_release_attempts_every_key_after_a_non_daytona_failure(sandbox: MagicMock) -> None:
    sandbox.computer_use.keyboard.up.side_effect = [RuntimeError("first release failed"), None]
    result = call(computer(sandbox), "hold_key", {"text": "ctrl+a", "duration": 0})
    assert result.get("is_error") is True
    assert sandbox.computer_use.keyboard.up.call_args_list == [
        mock_call(key="a"),
        mock_call(key="ctrl"),
    ]


def test_hold_release_failure_is_reported(sandbox: MagicMock) -> None:
    """A key left down changes every later input, so a release that fails is not swallowed."""
    sandbox.computer_use.keyboard.up.side_effect = InternalServerError("gone", status_code=500)
    result = call(computer(sandbox), "hold_key", {"text": "shift", "duration": 0})
    assert result.get("is_error") is True
    assert text_of(result) == "The sandbox desktop could not release the key."


def test_public_preview_port_warning_uses_the_package_logger(
    sandbox: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.WARNING, logger="daytona_claude_toolsets")
    sandbox.ports.list_endpoints.return_value = ListResult(
        items=(PreviewEndpoint(port=5900, public=True, url="https://5900-x.example"),)
    )
    computer(sandbox)
    assert [record.message for record in caplog.records] == [
        "a preview port of the sandbox is public, so it needs no authentication: anyone who has "
        "its URL reaches it. Keep the desktop's ports (VNC on 5900) private."
    ]


def test_a_private_sandbox_draws_no_warning(
    sandbox: MagicMock, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.WARNING, logger="daytona_claude_toolsets")
    sandbox.ports.list_endpoints.return_value = ListResult(
        items=(PreviewEndpoint(port=3000, public=False, url="https://3000-x.example"),)
    )
    computer(sandbox)
    assert caplog.records == []


def test_type_sends_tab_in_one_native_call(sandbox: MagicMock) -> None:
    call(computer(sandbox), "type", {"text": "a\tb\n"})
    keyboard = sandbox.computer_use.keyboard
    keyboard.type.assert_called_once_with(text="a\tb\n")
    keyboard.key.assert_not_called()


def test_long_text_is_typed_in_chunks_the_desktop_accepts(sandbox: MagicMock) -> None:
    text = "x" * 9000
    call(computer(sandbox), "type", {"text": text})
    chunks = [c.kwargs["text"] for c in sandbox.computer_use.keyboard.type.call_args_list]
    assert "".join(chunks) == text
    assert max(len(chunk) for chunk in chunks) <= 4096


def test_type_refuses_control_characters_before_native_call(sandbox: MagicMock) -> None:
    refused = call(computer(sandbox), "type", {"text": "\x1b[A"})
    assert refused.get("is_error") is True
    sandbox.computer_use.keyboard.type.assert_not_called()


def test_daytona_errors_become_fixed_phrases(sandbox: MagicMock) -> None:
    sandbox.computer_use.mouse.move.side_effect = BadRequestError("boom https://secret.example/x")
    result = call(computer(sandbox), "mouse_move", {"coordinate": [1, 1]})
    assert result.get("is_error") is True
    assert text_of(result) == "The sandbox desktop could not move the pointer."


def test_borrowed_sandbox_is_never_deleted(sandbox: MagicMock) -> None:
    toolset = computer(sandbox)
    toolset.close()
    toolset.close()
    sandbox.delete.assert_not_called()
    sandbox.stop.assert_not_called()
    with pytest.raises(ToolsetClosedError):
        call(toolset, "screenshot", {})


def test_a_borrowed_desktop_is_started_at_the_size_its_owner_chose(sandbox: MagicMock) -> None:
    statuses = [ComputerUseNotStartedStatus(), ComputerUseStartingStatus()]
    sandbox.computer_use.status.side_effect = lambda: (
        statuses.pop(0) if statuses else ComputerUseReadyStatus()
    )
    with patch("daytona_claude_toolsets.computer.time.sleep"):
        computer(sandbox)
    sandbox.computer_use.start.assert_called_once_with()


def test_a_borrowed_desktop_is_started_at_a_size_the_caller_asked_for(sandbox: MagicMock) -> None:
    statuses = [ComputerUseNotStartedStatus()]
    sandbox.computer_use.status.side_effect = lambda: (
        statuses.pop(0) if statuses else ComputerUseReadyStatus()
    )
    computer(sandbox, resolution=(1920, 1080))
    sandbox.computer_use.start.assert_called_once_with(
        resolution=ComputerUseResolution(width=1920, height=1080)
    )


def test_an_owned_desktop_starts_at_1280x720_by_default() -> None:
    toolset, _, sandbox = owned()
    sandbox.computer_use.start.assert_called_once_with(
        resolution=ComputerUseResolution(width=1280, height=720)
    )
    toolset.close()


@pytest.mark.parametrize(
    ("state", "method"), [("stopped", "start"), ("paused", "resume"), ("starting", "wait")]
)
def test_a_borrowed_sandbox_that_is_not_running_is_brought_up(
    sandbox: MagicMock, state: str, method: str
) -> None:
    sandbox.state = state
    computer(sandbox)
    getattr(sandbox, method).assert_called_once()


def owned(sandbox: Any = None, **kwargs: Any) -> tuple[DaytonaComputer, MagicMock, Any]:
    sandbox = sandbox if sandbox is not None else fake_sandbox()
    sandbox.computer_use.status.side_effect = [ComputerUseNotStartedStatus()] + [
        ComputerUseReadyStatus()
    ] * 10
    client = fake_client(sandbox)
    toolset = DaytonaComputer(daytona=client, confirm=approve, **kwargs)
    return toolset, client, sandbox


def test_owned_sandbox_is_created_on_v2_and_deleted_once() -> None:
    toolset, client, sandbox = owned(resolution=(1024, 768))
    (image,), options = client.v2.create.call_args
    assert image is None  # Daytona's default image: the desktop is a platform add-on
    assert options["labels"] == {"created-by": "daytona-claude-toolsets"}
    assert options["lifecycle_policy"] == {
        "timeout_seconds": 86400,
        "on_timeout": "delete",
        "idle_expiry_seconds": 900,
        "on_idle_timeout": "delete",
    }
    assert options["wait_seconds"] == 120
    assert "persistent" not in options
    sandbox.computer_use.start.assert_called_once_with(
        resolution=ComputerUseResolution(width=1024, height=768)
    )
    sandbox.ports.list_endpoints.assert_not_called()  # a fresh sandbox has no public port
    with toolset:
        pass
    toolset.close()
    sandbox.delete.assert_called_once_with()


@pytest.mark.parametrize("resolution", [(1280, 800), (800, 600), (1920, 1200)])
def test_only_the_desktop_sizes_v2_can_start_are_accepted(resolution: tuple[int, int]) -> None:
    client = fake_client()
    with pytest.raises(ValueError, match="1024x768, 1280x720, 1920x1080"):
        DaytonaComputer(daytona=client, confirm=approve, resolution=resolution)
    client.v2.create.assert_not_called()


def test_the_packages_marker_label_cannot_be_overridden() -> None:
    """`created-by=daytona-claude-toolsets` is how a leftover sandbox is found and removed, as the
    README tells people to. A caller's own label must not take a sandbox off that list, while
    every other label the caller sets is kept."""
    params = {"labels": {"created-by": "someone-else", "purpose": "demo"}}
    toolset, client, _ = owned(create_params=params)
    toolset.close()
    assert client.v2.create.call_args.kwargs["labels"] == {
        "created-by": "daytona-claude-toolsets",
        "purpose": "demo",
    }
    assert params == {"labels": {"created-by": "someone-else", "purpose": "demo"}}


def test_create_params_pass_through_and_a_partial_lifecycle_is_merged() -> None:
    toolset, client, _ = owned(
        create_params={
            "image": "my-desktop",
            "region": "eu",
            "env": {"A": "1"},
            "lifecycle_policy": {"timeout_seconds": 3600},
        }
    )
    toolset.close()
    (image,), options = client.v2.create.call_args
    assert image == "my-desktop"
    assert options["region"] == "eu"
    assert options["env"] == {"A": "1"}
    assert options["lifecycle_policy"] == {
        "timeout_seconds": 3600,
        "on_timeout": "delete",
        "idle_expiry_seconds": 900,
        "on_idle_timeout": "delete",
    }


def test_create_params_cannot_set_the_wait() -> None:
    client = fake_client()
    with pytest.raises(ValueError, match="create_timeout"):
        DaytonaComputer(daytona=client, confirm=approve, create_params={"wait_seconds": 5})
    client.v2.create.assert_not_called()


def test_owned_sandbox_can_be_stopped_instead() -> None:
    toolset, client, sandbox = owned(on_close="stop")
    toolset.close()
    options = client.v2.create.call_args.kwargs
    assert options["persistent"] is True  # v2 stops only a persistent sandbox
    assert options["lifecycle_policy"]["on_timeout"] == "stop"
    assert options["lifecycle_policy"]["on_idle_timeout"] == "stop"
    sandbox.stop.assert_called_once_with()
    sandbox.delete.assert_not_called()


def test_stop_on_close_refuses_a_sandbox_that_cannot_stop() -> None:
    client = fake_client()
    with pytest.raises(ValueError, match="persistent"):
        DaytonaComputer(
            daytona=client, confirm=approve, on_close="stop", create_params={"persistent": False}
        )
    client.v2.create.assert_not_called()


def test_a_create_that_returns_before_the_sandbox_started_is_waited_for() -> None:
    sandbox = fake_sandbox()
    sandbox.state = "starting"
    toolset, _, _ = owned(sandbox, create_timeout=30)
    sandbox.wait.assert_called_once_with(until="started", timeout=30.0)
    toolset.close()


def test_a_sandbox_that_failed_to_start_twice_is_deleted_both_times() -> None:
    client = fake_client()
    client.v2.create.side_effect = [
        SandboxTerminalStateError(sandbox_id="sbx-failed-1", state="error", operation="create"),
        SandboxTerminalStateError(sandbox_id="sbx-failed-2", state="error", operation="create"),
    ]
    with pytest.raises(SandboxTerminalStateError):
        DaytonaComputer(daytona=client, confirm=approve)
    assert client.v2.delete.call_args_list == [mock_call("sbx-failed-1"), mock_call("sbx-failed-2")]


def test_a_construction_failure_deletes_even_a_sandbox_meant_to_be_stopped() -> None:
    """`on_close="stop"` keeps a working sandbox for later; one whose driver never came up is not
    worth keeping, and v2 never deletes a stopped sandbox by itself."""
    sandbox = fake_sandbox()
    sandbox.computer_use.status.return_value = ComputerUseNotStartedStatus()
    sandbox.computer_use.start.side_effect = RuntimeError("desktop failed")
    client = fake_client(sandbox)
    with pytest.raises(RuntimeError, match="desktop failed"):
        DaytonaComputer(daytona=client, confirm=approve, on_close="stop")
    sandbox.delete.assert_called_once_with()
    sandbox.stop.assert_not_called()


def test_partial_construction_failure_cleans_up() -> None:
    sandbox = fake_sandbox()
    sandbox.computer_use.status.return_value = ComputerUseNotStartedStatus()
    sandbox.computer_use.start.side_effect = RuntimeError("desktop failed")
    client = fake_client(sandbox)
    with pytest.raises(RuntimeError, match="desktop failed"):
        DaytonaComputer(daytona=client, confirm=approve)
    sandbox.delete.assert_called_once_with()


def test_a_desktop_start_already_under_way_is_waited_for(sandbox: MagicMock) -> None:
    statuses = [ComputerUseStartingStatus(), ComputerUseStartingStatus()]
    sandbox.computer_use.status.side_effect = lambda: (
        statuses.pop(0) if statuses else ComputerUseReadyStatus()
    )
    sandbox.computer_use.start.side_effect = ConflictError("starting", status_code=409)
    assert isinstance(sandbox.computer_use.start.side_effect, DaytonaConflictError)
    with patch("daytona_claude_toolsets.computer.time.sleep"):
        toolset = computer(sandbox)
    assert (toolset.width, toolset.height) == (1280, 800)


def test_a_release_failure_never_masks_a_failed_delete(caplog: pytest.LogCaptureFixture) -> None:
    toolset, _, sandbox = owned()
    sandbox.delete.side_effect = InternalServerError("down", status_code=500)
    caplog.set_level(logging.WARNING, logger="daytona_claude_toolsets")
    toolset.close()
    assert "created-by=daytona-claude-toolsets" in caplog.records[-1].message


def test_sandbox_and_create_params_are_exclusive(sandbox: MagicMock) -> None:
    with pytest.raises(ValueError):
        DaytonaComputer(sandbox, create_params={}, confirm=approve)


def test_the_async_toolset_mirrors_every_computer_member() -> None:
    """The async adapter must carry one `async def` per member: the SDK decides what a toolset
    serves by looking each member name up on the class itself, so anything it does not find there
    reaches the model as `enabled: False`. This pins both classes to the SDK's own member list, so
    a member added, renamed or dropped on one side cannot quietly skip the other."""
    from typing import get_args

    from anthropic.types.beta import BetaComputerMemberName

    from daytona_claude_toolsets import AsyncDaytonaComputer

    members = set(get_args(BetaComputerMemberName))
    assert members, "the SDK's member list must not be empty"
    assert {name for name in members if name in vars(DaytonaComputer)} == members
    assert {name for name in members if name in vars(AsyncDaytonaComputer)} == members
    # `check_flavour` rejects a plain `def` member on an async toolset at construction.
    assert all(inspect.iscoroutinefunction(vars(AsyncDaytonaComputer)[name]) for name in members)


async def test_async_computer_delegates_mouse_down_to_the_sync_driver(sandbox: MagicMock) -> None:
    from anthropic.types.beta import BetaToolUseBlock

    from daytona_claude_toolsets import AsyncDaytonaComputer

    with pytest.raises(ToolsetConfigError):  # options are checked before a sandbox is touched
        await AsyncDaytonaComputer.create(sandbox)
    sandbox.computer_use.status.assert_not_called()

    async def confirm(_context: object) -> bool:
        return True

    toolset = await AsyncDaytonaComputer.create(sandbox, confirm=confirm, settle_delay=0)
    async with toolset:
        tool_use = BetaToolUseBlock(
            type="tool_use",
            id="toolu_1",
            name="left_mouse_down",
            input={},
            toolset_name="computer",
        )
        result = await toolset.tool_result(tool_use)
        assert result.get("is_error") is not True
    sandbox.computer_use.mouse.down.assert_called_once_with()
    sandbox.delete.assert_not_called()


async def test_async_computer_delegates_native_hold_to_the_sync_driver(sandbox: MagicMock) -> None:
    from anthropic.types.beta import BetaToolUseBlock

    from daytona_claude_toolsets import AsyncDaytonaComputer

    async def confirm(_context: object) -> bool:
        return True

    toolset = await AsyncDaytonaComputer.create(sandbox, confirm=confirm, settle_delay=0)
    async with toolset:
        tool_use = BetaToolUseBlock(
            type="tool_use",
            id="toolu_1",
            name="hold_key",
            input={"text": "ctrl+a", "duration": 2},
            toolset_name="computer",
        )
        with patch("daytona_claude_toolsets.computer.time.sleep") as sleep:
            events = MagicMock()
            events.attach_mock(sandbox.computer_use.keyboard.down, "down")
            events.attach_mock(sleep, "sleep")
            events.attach_mock(sandbox.computer_use.keyboard.up, "up")
            result = await toolset.tool_result(tool_use)
        assert result.get("is_error") is not True
    assert events.mock_calls == [
        mock_call.down(key="ctrl"),
        mock_call.down(key="a"),
        mock_call.sleep(2),
        mock_call.up(key="a"),
        mock_call.up(key="ctrl"),
    ]
    sandbox.exec.assert_not_called()
