"""XTest fallback for keys the Daytona Computer Use API has no name for: numpad keys (``KP_Enter``,
``KP_Add``, ``KP_0`` ...), F13-F24, ``Caps_Lock``, ``Num_Lock``, ``Menu``, ``XF86…`` media keys and
other X keysym names, and characters outside the desktop's keymap pressed with a modifier.
Everything else (modifier-only chords, keys held during a mouse action, held keys and buttons) goes
through the API itself.

A small Python script is uploaded into the sandbox once and replays a list of XTest events on the
sandbox's X display (libX11 and libXtst through ctypes: nothing to install). It uses the same
X server the Computer Use API drives, so the two can be mixed freely. The desktop runs as a
platform add-on, so the display is found from ``DISPLAY`` or its socket in ``/tmp/.X11-unix``, and
the X libraries are loaded from the system or, when the image has none, from the add-on.

A keysym that is off the keymap (``F13`` on the default desktop), or only on a level a modifier
or a lock reaches (the numpad digits need Num Lock), is mapped onto a spare keycode for the run and
the mapping is restored afterwards, as the desktop's own keyboard does for characters off its
keymap. It then types the same whatever the lock state.
"""

from __future__ import annotations

import base64
import logging
import json
import secrets
import shlex
from typing import Union

from anthropic.tools import ToolError
from daytona.v2 import Sandbox

log = logging.getLogger("daytona_claude_toolsets")

Action = list[Union[str, int, float]]

SCRIPT = r"""
import ctypes, glob, json, os, sys, time, base64
DEPENDENCIES = ("libXau.so.6", "libmd.so.0", "libbsd.so.0", "libXdmcp.so.6", "libxcb.so.1",
                "libX11.so.6", "libXext.so.6", "libXi.so.6", "libXtst.so.6")
def load(name):
    try:
        return ctypes.CDLL(name, mode=ctypes.RTLD_GLOBAL)
    except OSError:
        pass
    # The desktop add-on ships its own X libraries. Loaded by path, their dependencies first, so
    # each one finds the ones it needs already loaded under their sonames.
    for folder in sorted(glob.glob("/opt/rlp/addons/*/lib")):
        path = os.path.join(folder, name)
        if not os.path.exists(path):
            continue
        for dependency in DEPENDENCIES:
            candidate = os.path.join(folder, dependency)
            if os.path.exists(candidate):
                try:
                    ctypes.CDLL(candidate, mode=ctypes.RTLD_GLOBAL)
                except OSError:
                    pass
        return ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
    print("no-xlib"); sys.exit(5)
def display_name():
    if os.environ.get("DISPLAY"):
        return os.environ["DISPLAY"]
    sockets = sorted(glob.glob("/tmp/.X11-unix/X[0-9]*"), key=lambda p: int(p.rsplit("X", 1)[1]))
    return ":" + sockets[0].rsplit("X", 1)[1] if sockets else ":0"
x11 = load("libX11.so.6")
xtst = load("libXtst.so.6")
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
x11.XDefaultScreen.argtypes = [ctypes.c_void_p]
x11.XkbKeycodeToKeysym.restype = ctypes.c_ulong
x11.XkbKeycodeToKeysym.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.c_int]
x11.XDisplayKeycodes.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
x11.XGetKeyboardMapping.restype = ctypes.POINTER(ctypes.c_ulong)
x11.XGetKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
x11.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
x11.XFree.argtypes = [ctypes.c_void_p]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
display = x11.XOpenDisplay(display_name().encode())
if not display:
    print("no-display"); sys.exit(3)
actions = json.loads(base64.b64decode(sys.argv[1]))
codes, borrowed, held, per = {}, [], {}, ctypes.c_int()
# One cleanup scope for every exit once the display is open (an unknown key, no spare keycode, an
# error mid-run): keys and buttons still down are released, borrowed keycodes are unmapped again,
# and the display is closed, so a failed run leaves the desktop as it found it.
try:
    low, high = ctypes.c_int(), ctypes.c_int()
    x11.XDisplayKeycodes(display, ctypes.byref(low), ctypes.byref(high))
    table = x11.XGetKeyboardMapping(display, low.value, high.value - low.value + 1, ctypes.byref(per))
    spare = [low.value + i for i in range(high.value - low.value + 1)
             if all(table[i * per.value + j] == 0 for j in range(per.value))]
    x11.XFree(table)
    for action in actions:
        if action[0] in ("keydown", "keyup") and action[1] not in codes:
            keysym = x11.XStringToKeysym(action[1].encode())
            if not keysym:  # NoSymbol: not a key name X knows
                print("unknown-key:" + action[1]); sys.exit(4)
            code = x11.XKeysymToKeycode(display, keysym)
            if not code or x11.XkbKeycodeToKeysym(display, code, 0, 0) != keysym:
                # Not on the keymap, or only on a level a modifier or a lock selects (KP_4 needs
                # Num Lock): a spare keycode is mapped to the keysym on every level for this run,
                # as the desktop's own keyboard does for characters off its keymap, so no lock
                # state matters.
                if not spare:
                    print("unknown-key:" + action[1]); sys.exit(4)
                code = spare.pop(0)
                syms = (ctypes.c_ulong * per.value)(*([keysym] * per.value))
                x11.XChangeKeyboardMapping(display, code, per.value, syms, 1)
                borrowed.append(code)
            codes[action[1]] = code
    if borrowed:
        x11.XSync(display, 0); time.sleep(0.05)
    for action in actions:
        kind = action[0]
        if kind == "move":
            xtst.XTestFakeMotionEvent(display, x11.XDefaultScreen(display), int(action[1]), int(action[2]), 0)
        elif kind in ("down", "up"):
            xtst.XTestFakeButtonEvent(display, int(action[1]), kind == "down", 0)
            held[("button", int(action[1]))] = kind == "down"
        elif kind in ("keydown", "keyup"):
            xtst.XTestFakeKeyEvent(display, codes[action[1]], kind == "keydown", 0)
            held[("key", codes[action[1]])] = kind == "keydown"
        elif kind == "sleep":
            x11.XFlush(display); time.sleep(float(action[1])); continue
        x11.XFlush(display)
        time.sleep(0.012)
finally:
    for (kind, number), down in reversed(list(held.items())):
        if not down:
            continue
        if kind == "key":
            xtst.XTestFakeKeyEvent(display, number, 0, 0)
        else:
            xtst.XTestFakeButtonEvent(display, number, 0, 0)
    if borrowed:
        x11.XSync(display, 0); time.sleep(0.05)
        empty = (ctypes.c_ulong * per.value)()
        for code in borrowed:
            x11.XChangeKeyboardMapping(display, code, per.value, empty, 1)
    x11.XSync(display, 0)
    x11.XCloseDisplay(display)
"""

BUTTONS = {
    "left": 1,
    "middle": 2,
    "right": 3,
    "up": 4,
    "down": 5,
    "wheel_left": 6,
    "wheel_right": 7,
}
"""X pointer button numbers; the wheel is buttons 4-7."""


class XTest:
    """Runs XTest event lists in one sandbox."""

    def __init__(self, sandbox: Sandbox) -> None:
        self._sandbox = sandbox
        self._path: str | None = None

    def run(self, actions: list[Action]) -> None:
        if not actions:
            return
        seconds = sum(float(a[1]) for a in actions if a[0] == "sleep") + 0.02 * len(actions)
        encoded = base64.b64encode(json.dumps(actions).encode()).decode()
        command = f"python3 {shlex.quote(self._script())} {encoded}"
        response = self._sandbox.exec(
            command, execution_timeout=int(seconds) + 30, timeout=int(seconds) + 60
        )
        if response.exit_code == 0:
            return
        output = response.stdout or ""
        for line in output.splitlines():
            if line.startswith("unknown-key:"):
                name = line.split(":", 1)[1]
                raise ToolError(
                    f"Unknown key {name!r}; use a key name such as Return, Page_Up or F5, or a "
                    "single character."
                )
        if "no-xlib" in output:
            raise ToolError("The desktop's X libraries could not be found in the sandbox.")
        if "no-display" in output:
            raise ToolError("The desktop is not running; the X display could not be opened.")
        raise ToolError("The desktop did not accept the input.")

    def cleanup(self) -> None:
        """Remove the uploaded script (from a sandbox the driver does not own)."""
        path, self._path = self._path, None
        if path is None:
            return
        try:
            self._sandbox.fs.remove(path)
        except Exception as exc:  # best effort: a leftover file in /tmp is harmless
            log.debug("could not remove the XTest helper: %s", type(exc).__name__)

    def _script(self) -> str:
        if self._path is None:
            path = f"/tmp/daytona-claude-toolsets-xtest-{secrets.token_hex(4)}.py"
            self._sandbox.fs.write_bytes(path, SCRIPT.encode())
            self._path = path
        return self._path
