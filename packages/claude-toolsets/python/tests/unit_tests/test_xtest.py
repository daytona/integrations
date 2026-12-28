"""The XTest helper script itself, run here against a fake libX11/libXtst.

The script runs inside the sandbox, on the desktop's X server; a failed run must leave that desktop
as it found it, so every exit after the display opens is checked: keys and buttons still down are
released, keycodes borrowed for the run are unmapped again, and the display is closed.
"""

from __future__ import annotations

import base64
import ctypes
import json
from typing import Any, Optional

import pytest

from daytona_claude_toolsets._xtest import SCRIPT

KEYSYMS = {b"a": 0x61, b"KP_4": 0xFFB4, b"Control_L": 0xFFE3, b"F13": 0xFFCA, b"F14": 0xFFCB}
LEVEL0 = {8: 0x61, 9: 0xFF96, 10: 0, 11: 0, 12: 0xFFE3}
"""Keycode → its base keysym: `a`, the numpad 4 key (KP_Left without Num Lock), two spare
keycodes, Control_L."""


class Function:
    def __init__(self, name: str, calls: list[tuple[str, tuple[Any, ...]]], run: Any) -> None:
        self.name, self.calls, self.run = name, calls, run
        self.argtypes: Any = None
        self.restype: Any = None

    def __call__(self, *args: Any) -> Any:
        self.calls.append((self.name, args))
        return self.run(*args) if self.run else 0


class Library:
    def __init__(self, calls: list[tuple[str, tuple[Any, ...]]], fail_on: Optional[str]) -> None:
        self._calls, self._fail_on = calls, fail_on

    def __getattr__(self, name: str) -> Function:
        function = Function(name, self._calls, self._behaviour(name))
        setattr(self, name, function)
        return function

    def _behaviour(self, name: str) -> Any:
        def keycodes(display: Any, low: Any, high: Any) -> int:
            low._obj.value, high._obj.value = 8, 12
            return 1

        def mapping(display: Any, first: int, count: int, per: Any) -> list[int]:
            per._obj.value = 2
            table = []
            for code in range(first, first + count):
                table += [LEVEL0[code], 0 if not LEVEL0[code] else LEVEL0[code] + 1]
            return table

        def fail(*args: Any) -> None:
            raise RuntimeError("the X server went away")

        def key_event(display: Any, code: int, down: int, delay: int) -> int:
            if self._fail_on == "key" and down and code == 8:
                raise RuntimeError("the X server went away")
            return 1

        return {
            "XOpenDisplay": lambda name: 1,
            "XDisplayKeycodes": keycodes,
            "XGetKeyboardMapping": mapping,
            "XStringToKeysym": lambda name: KEYSYMS.get(name, 0),
            "XKeysymToKeycode": lambda display, keysym: {0x61: 8, 0xFFB4: 9, 0xFFE3: 12}.get(
                keysym, 0
            ),
            "XkbKeycodeToKeysym": lambda display, code, group, level: LEVEL0[code],
            "XTestFakeKeyEvent": key_event,
            "XTestFakeButtonEvent": fail if self._fail_on == "button" else None,
        }.get(name)


def run(
    monkeypatch: pytest.MonkeyPatch, actions: list[list[Any]], fail_on: Optional[str] = None
) -> tuple[list[tuple[str, tuple[Any, ...]]], Optional[int], str]:
    calls: list[tuple[str, tuple[Any, ...]]] = []
    library = Library(calls, fail_on)
    monkeypatch.setattr(ctypes, "CDLL", lambda name, mode=0: library)
    monkeypatch.setattr("time.sleep", lambda seconds: None)
    monkeypatch.setenv("DISPLAY", ":99")
    encoded = base64.b64encode(json.dumps(actions).encode()).decode()
    monkeypatch.setattr("sys.argv", ["xtest", encoded])
    printed: list[str] = []
    code: Optional[int] = None
    try:
        exec(compile(SCRIPT, "xtest-helper", "exec"), {"print": printed.append})
    except SystemExit as exit:
        code = int(exit.code or 0)
    except RuntimeError:
        code = -1
    return calls, code, "\n".join(printed)


def remaps(calls: list[tuple[str, tuple[Any, ...]]]) -> list[tuple[int, list[int]]]:
    return [(args[1], list(args[3])) for name, args in calls if name == "XChangeKeyboardMapping"]


def names(calls: list[tuple[str, tuple[Any, ...]]]) -> list[str]:
    return [name for name, _ in calls]


def test_a_key_off_its_base_level_is_typed_on_a_spare_keycode_and_unmapped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls, code, _ = run(monkeypatch, [["keydown", "KP_4"], ["keyup", "KP_4"]])
    assert code is None
    assert remaps(calls) == [(10, [0xFFB4, 0xFFB4]), (10, [0, 0])]
    keys = [args[1:3] for name, args in calls if name == "XTestFakeKeyEvent"]
    assert keys == [(10, True), (10, False)]
    assert names(calls)[-1] == "XCloseDisplay"


def test_an_unknown_key_after_a_borrowed_keycode_restores_the_keymap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The cubic finding: the exit for an unknown name used to skip the cleanup."""
    calls, code, printed = run(
        monkeypatch, [["keydown", "F13"], ["keyup", "F13"], ["keydown", "Nope"]]
    )
    assert code == 4 and printed == "unknown-key:Nope"
    assert remaps(calls) == [(10, [0xFFCA, 0xFFCA]), (10, [0, 0])]
    assert "XTestFakeKeyEvent" not in names(calls)  # nothing was typed
    assert names(calls)[-1] == "XCloseDisplay"


def test_running_out_of_spare_keycodes_restores_the_ones_borrowed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls, code, printed = run(
        monkeypatch, [["keydown", "F13"], ["keydown", "F14"], ["keydown", "KP_4"]]
    )
    assert code == 4 and printed == "unknown-key:KP_4"
    assert sorted(remaps(calls)) == [
        (10, [0, 0]),
        (10, [0xFFCA, 0xFFCA]),
        (11, [0, 0]),
        (11, [0xFFCB, 0xFFCB]),
    ]
    assert names(calls)[-1] == "XCloseDisplay"


def test_a_failure_mid_run_releases_what_is_held_and_restores_the_keymap(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keys and a button go down, then a later key event fails: everything still down comes up
    again, last pressed first, before the keymap is restored and the display closed."""
    calls, code, _ = run(
        monkeypatch,
        [["keydown", "Control_L"], ["keydown", "F13"], ["down", 1], ["keydown", "a"]],
        fail_on="key",
    )
    assert code == -1
    events = [
        (name, args[1:3])
        for name, args in calls
        if name in ("XTestFakeKeyEvent", "XTestFakeButtonEvent")
    ]
    assert events == [
        ("XTestFakeKeyEvent", (12, True)),  # Control_L
        ("XTestFakeKeyEvent", (10, True)),  # F13, on a borrowed keycode
        ("XTestFakeButtonEvent", (1, True)),
        ("XTestFakeKeyEvent", (8, True)),  # `a`: this one fails, so it never went down
        ("XTestFakeButtonEvent", (1, 0)),
        ("XTestFakeKeyEvent", (10, 0)),
        ("XTestFakeKeyEvent", (12, 0)),
    ]
    assert remaps(calls)[-1] == (10, [0, 0])
    assert names(calls)[-1] == "XCloseDisplay"


def test_a_failed_button_event_still_releases_the_keys_held(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls, code, _ = run(
        monkeypatch,
        [["keydown", "Control_L"], ["keydown", "F13"], ["down", 1], ["up", 1]],
        fail_on="button",
    )
    assert code == -1
    keys = [args[1:3] for name, args in calls if name == "XTestFakeKeyEvent"]
    assert keys == [(12, True), (10, True), (10, 0), (12, 0)]
    assert remaps(calls)[-1] == (10, [0, 0])
    assert names(calls)[-1] == "XCloseDisplay"


def test_a_clean_run_releases_nothing_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    calls, code, _ = run(
        monkeypatch,
        [["move", 3, 4], ["keydown", "a"], ["down", 1], ["up", 1], ["keyup", "a"]],
    )
    assert code is None
    keys = [args[1:3] for name, args in calls if name == "XTestFakeKeyEvent"]
    buttons = [args[1:3] for name, args in calls if name == "XTestFakeButtonEvent"]
    assert keys == [(8, True), (8, False)] and buttons == [(1, True), (1, False)]
    assert remaps(calls) == []
