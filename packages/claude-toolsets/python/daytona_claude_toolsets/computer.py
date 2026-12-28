"""`DaytonaComputer`: the computer toolset (`computer_toolset_20260801`) on a Daytona sandbox desktop."""

from __future__ import annotations

import base64
import io
import logging
import struct
import sys
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Optional, cast

from anthropic.tools import ToolError
from anthropic.tools.computer import (
    BetaAbstractComputerToolset20260801,
    BetaComputerCursorPositionResult,
    BetaScreenshotResult,
    BetaToolsetCallContext,
)
from anthropic.types.beta import (
    BetaComputerCursorPositionInput,
    BetaComputerDoubleClickInput,
    BetaComputerHoldKeyInput,
    BetaComputerKeyInput,
    BetaComputerLeftClickDragInput,
    BetaComputerLeftClickInput,
    BetaComputerLeftMouseDownInput,
    BetaComputerLeftMouseUpInput,
    BetaComputerMiddleClickInput,
    BetaComputerMouseMoveInput,
    BetaComputerRightClickInput,
    BetaComputerScreenshotInput,
    BetaComputerScrollInput,
    BetaComputerTripleClickInput,
    BetaComputerTypeInput,
    BetaComputerWaitInput,
    BetaComputerZoomInput,
)
from daytona import Daytona, DaytonaConflictError, DaytonaError
from daytona.v2 import (
    ComputerUseKeyboardModifier,
    ComputerUseMouseButton,
    ComputerUseResolution,
    Sandbox,
)
from PIL import Image
from typing_extensions import override

from ._keys import XKEYSYMS, DesktopKey, desktop_key, parse_chord, split_sequence
from ._sandbox import CreateParams, OnClose, SandboxLease, ensure_running, warn_if_public
from ._xtest import BUTTONS, Action, XTest

log = logging.getLogger("daytona_claude_toolsets")

MAX_DURATION = 30
"""Longest `wait` or `hold_key` the driver runs, in seconds. The SDK does not bound either."""
MAX_REPEAT = 100
MAX_SCROLL = 50
WHEEL = {"up": "up", "down": "down", "left": "wheel_left", "right": "wheel_right"}
MAX_TYPE_CHUNK = 4000
"""Characters sent in one keyboard `type` call; the desktop refuses more than 4,096 at once."""
DESKTOP_START_TIMEOUT = 60
RESOLUTIONS = ((1024, 768), (1280, 720), (1920, 1080))
"""The desktop sizes Daytona's Computer Use API can start."""
DEFAULT_RESOLUTION = (1280, 720)
INVALID_SCREENSHOT_ERROR = "The sandbox desktop returned an invalid screenshot."
PUBLIC_SANDBOX = (
    "a preview port of the sandbox is public, so it needs no authentication: anyone who has its "
    "URL reaches it. Keep the desktop's ports (VNC on 5900) private."
)


@dataclass(frozen=True)
class ScreenshotBounds:
    max_bytes: int
    max_width: int
    max_height: int
    max_pixels: int


SCREENSHOT_BOUNDS = ScreenshotBounds(
    max_bytes=64 * 1024 * 1024,
    max_width=8192,
    max_height=8192,
    max_pixels=40_000_000,
)
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_PNG_HEADER_LENGTH = 29
_MAX_SCREENSHOT_BASE64 = ((SCREENSHOT_BOUNDS.max_bytes + 2) // 3) * 4


class DaytonaComputer(BetaAbstractComputerToolset20260801):
    """The computer toolset, driving the desktop of a Daytona sandbox through its Computer Use API.

    Pass an existing `sandbox` to drive it (it is never stopped or deleted), or leave it out and
    the driver creates one from `create_params` (Daytona's default image when omitted) and
    deletes it on `close()`, or stops it with `on_close="stop"`.

    Keyword arguments not listed here are the SDK's toolset options (`confirm`, `configs`,
    `tool_configs`) and are passed on unchanged. The SDK requires a `confirm` callable while
    `type`, `key` or `hold_key` is enabled.

    Args:
        sandbox: A Daytona v2 sandbox (`Daytona().v2.create()` / `.get()`). Its desktop is started
            if it is not running, and a stopped or paused sandbox is started or resumed first.
        daytona: The client used to create a sandbox; `Daytona()` (configured from
            `DAYTONA_API_KEY` and the other `DAYTONA_*` variables) when omitted.
        create_params: How to create the sandbox when none is passed: keyword arguments for
            `Daytona().v2.create()` (`env`, `labels`, `resources`, `network_policy`,
            `lifecycle_policy`, `region`, ...) plus `image`, an image name or `img_` id.
        on_close: What `close()` does to a sandbox the driver created: `"delete"` or `"stop"`
            (`"stop"` creates it persistent, which v2 needs to stop a sandbox).
        resolution: The desktop size: 1024x768, 1280x720 or 1920x1080. A sandbox the driver
            creates starts at 1280x720 when it is not given. A borrowed sandbox's desktop that is
            not running is started at this size when it is given, else at the size its owner
            last chose; a running one is left as it is.
        max_screenshot_size: Screenshots larger than this are scaled down to fit, and the model's
            coordinates are scaled back up.
        settle_delay: Seconds a screenshot waits after the last input, so it shows its effect.
        create_timeout: Seconds the create of a new sandbox may take, replays and the wait for
            it to start included (a finite number, 0 or more). The start wait gets at least one
            second, so the whole can run up to a second longer.
    """

    def __init__(
        self,
        sandbox: Optional[Sandbox] = None,
        *,
        daytona: Optional[Daytona] = None,
        create_params: Optional[CreateParams] = None,
        on_close: OnClose = "delete",
        resolution: Optional[tuple[int, int]] = None,
        max_screenshot_size: tuple[int, int] = (1920, 1200),
        settle_delay: float = 0.3,
        create_timeout: float = 120,
        **options: Any,
    ) -> None:
        if resolution is not None and tuple(resolution) not in RESOLUTIONS:
            sizes = ", ".join(f"{w}x{h}" for w, h in RESOLUTIONS)
            raise ValueError(f"resolution must be one of {sizes}")
        super().__init__(**options)
        self._lease: Optional[SandboxLease] = None
        self._xtest: Optional[XTest] = None
        self._resolution = None if resolution is None else (int(resolution[0]), int(resolution[1]))
        self._max_size = max_screenshot_size
        self._settle_delay = settle_delay
        self._last_input = 0.0
        self._screen = (0, 0)
        self._scale = 1.0
        try:
            self._lease = SandboxLease.acquire(
                sandbox,
                daytona=daytona,
                create_params=create_params,
                default_env={},
                on_close=on_close,
                create_timeout=create_timeout,
            )
            if not self._lease.owned:
                ensure_running(self.sandbox)
                warn_if_public(self.sandbox, PUBLIC_SANDBOX)
            self._xtest = XTest(self._lease.sandbox)
            self._start_desktop()
        except BaseException:
            if self._lease is not None:
                self._lease.discard = True  # a sandbox it created is deleted, even on_close="stop"
            self.close()
            raise

    @property
    def sandbox(self) -> Sandbox:
        """The sandbox whose desktop this toolset drives."""
        if self._lease is None:
            raise RuntimeError("this DaytonaComputer is closed")
        return self._lease.sandbox

    @property
    def width(self) -> int:
        """The screen width the model sees, in screenshot pixels."""
        return round(self._screen[0] * self._scale)

    @property
    def height(self) -> int:
        """The screen height the model sees, in screenshot pixels."""
        return round(self._screen[1] * self._scale)

    @override
    def close(self) -> None:
        """Release the sandbox: delete (or stop) it if the driver created it, leave it running if
        it was passed in. Safe to call more than once."""
        super().close()
        lease, self._lease = self._lease, None
        xtest, self._xtest = self._xtest, None
        if lease is None:
            return
        if xtest is not None and not lease.owned:
            xtest.cleanup()
        lease.release()

    # --- setup -----------------------------------------------------------------------------------

    def _start_desktop(self) -> None:
        assert self._lease is not None
        computer_use = self.sandbox.computer_use
        if computer_use.status().status != "active":
            size = self._resolution
            if size is None and self._lease.owned:
                size = DEFAULT_RESOLUTION
            try:
                if size is None:
                    computer_use.start()  # a borrowed desktop keeps the size its owner chose
                else:
                    computer_use.start(
                        resolution=ComputerUseResolution(width=size[0], height=size[1])
                    )
            except DaytonaConflictError:
                pass  # a start is already under way; wait for it below
        deadline = time.monotonic() + DESKTOP_START_TIMEOUT
        while True:
            try:
                status = computer_use.status()
                if status.status == "active":
                    displays = computer_use.display.info().displays
                    if displays:
                        break
                elif status.desktop == "failed":
                    raise RuntimeError("the sandbox desktop failed to start")
            except DaytonaError:
                pass  # the desktop is still coming up
            if time.monotonic() > deadline:
                raise RuntimeError(
                    f"the sandbox desktop did not start within {DESKTOP_START_TIMEOUT} seconds"
                )
            time.sleep(1)
        primary = next((d for d in displays if d.is_active), displays[0])
        self._set_screen(int(primary.width or 0), int(primary.height or 0))

    def _set_screen(self, width: int, height: int) -> None:
        if width <= 0 or height <= 0:
            raise RuntimeError("the sandbox desktop reported no screen size")
        max_width, max_height = self._max_size
        self._screen = (width, height)
        self._scale = min(1.0, max_width / width, max_height / height)

    # --- helpers ---------------------------------------------------------------------------------

    @contextmanager
    def _desktop(self, action: str, *, is_input: bool = True) -> Iterator[None]:
        """Run Daytona calls for one action, turning a Daytona failure into a fixed phrase. An
        input restarts the settle delay the next screenshot waits out."""
        try:
            yield
        except DaytonaError as exc:
            log.debug("computer use call failed: %s", type(exc).__name__)
            raise ToolError(f"The sandbox desktop could not {action}.") from exc
        finally:
            if is_input:
                self._last_input = time.monotonic()

    def _to_screen(self, x: int, y: int) -> tuple[int, int]:
        """A point in screenshot pixels, checked against the screen, in screen pixels. A point off
        the screen is refused, not clamped, so the model sees its mistake."""
        if not (0 <= x < self.width and 0 <= y < self.height):
            raise ToolError(f"({x}, {y}) is outside the {self.width}x{self.height} screen.")
        if self._scale == 1.0:
            return x, y
        return (
            min(self._screen[0] - 1, int(x / self._scale)),
            min(self._screen[1] - 1, int(y / self._scale)),
        )

    def _point(self, coordinate: Optional[list[int]]) -> tuple[int, int]:
        """The coordinate in screen pixels, or where the pointer is when there is none."""
        if coordinate is not None:
            return self._to_screen(coordinate[0], coordinate[1])
        with self._desktop("read the pointer position", is_input=False):
            position = self.sandbox.computer_use.mouse.position()
        return int(position.x), int(position.y)

    def _run_xtest(self, actions: list[Action]) -> None:
        if self._xtest is None:
            raise RuntimeError("this DaytonaComputer is closed")
        with self._desktop("send the input"):
            self._xtest.run(actions)

    def _with_keys_held(self, keysyms: list[str], actions: list[Action]) -> list[Action]:
        downs: list[Action] = [["keydown", k] for k in keysyms]
        ups: list[Action] = [["keyup", k] for k in reversed(keysyms)]
        return downs + actions + ups

    @contextmanager
    def _holding(self, keys: list[str], action: str) -> Iterator[None]:
        """Hold `keys` (names Daytona's keyboard takes) down with the Computer Use API while the
        body runs, and release them in reverse order however it ends. A failed release is
        reported, unless the body already failed: a key left down would change every later input.
        """
        keyboard = self.sandbox.computer_use.keyboard
        pressed: list[str] = []
        try:
            with self._desktop(action):
                for name in keys:
                    keyboard.down(key=name)
                    pressed.append(name)
            yield
        finally:
            release_error: BaseException | None = None
            for name in reversed(pressed):
                try:
                    with self._desktop("release the key"):
                        keyboard.up(key=name)
                except BaseException as exc:
                    if release_error is None:
                        release_error = exc
            if release_error is not None and sys.exc_info()[0] is None:
                raise release_error

    def _mouse_chord(self, text: Optional[str]) -> tuple[list[str], Optional[DesktopKey]]:
        """The modifiers of a chord held during a mouse action (`ctrl`, `ctrl+shift`, `shift+a`),
        with shift added for a shifted key, and its non-modifier key, if any."""
        if not text:
            return [], None
        modifiers, token = parse_chord(text.strip())
        if token is None:
            return modifiers, None
        key = desktop_key(token)
        if key.shift and "shift" not in modifiers:
            modifiers = [*modifiers, "shift"]
        return modifiers, key

    def _xtest_mouse(
        self, modifiers: list[str], key: DesktopKey, at: tuple[int, int], actions: list[Action]
    ) -> None:
        """A mouse action with a key held that Daytona's keyboard has no name for, all in XTest."""
        keysyms = [XKEYSYMS[modifier] for modifier in modifiers] + [key.keysym]
        self._run_xtest([["move", at[0], at[1]], *self._with_keys_held(keysyms, actions)])

    def _click(
        self,
        coordinate: Optional[list[int]],
        text: Optional[str],
        button: ComputerUseMouseButton,
        count: int = 1,
    ) -> None:
        x, y = self._point(coordinate)
        modifiers, key = self._mouse_chord(text)
        if key is not None and key.daytona is None:
            number = BUTTONS[button]
            self._xtest_mouse(modifiers, key, (x, y), [["down", number], ["up", number]] * count)
            return
        with self._holding([key.daytona] if key and key.daytona else [], "hold the key"):
            with self._desktop("click"):
                self.sandbox.computer_use.mouse.click(
                    x=x, y=y, button=button, clicks=count, modifiers=api_modifiers(modifiers)
                )

    def _settle(self) -> None:
        """Wait out what is left of `settle_delay` since the last input, so the next frame shows
        what that input did rather than the screen just before it."""
        wait = self._last_input + self._settle_delay - time.monotonic()
        if wait > 0:
            time.sleep(wait)

    def _screenshot_png(self) -> tuple[bytes, Image.Image]:
        self._settle()
        with self._desktop("take a screenshot", is_input=False):
            response = self.sandbox.computer_use.screen.screenshot()
        encoded = response.screenshot or ""
        try:
            if len(encoded) > _MAX_SCREENSHOT_BASE64:
                raise ValueError("encoded screenshot is too large")
            png = base64.b64decode(encoded, validate=True)
            image = decode_screenshot(png)
        except Exception as exc:
            log.debug("screenshot decode refused: %s", type(exc).__name__)
            raise ToolError(INVALID_SCREENSHOT_ERROR) from exc
        if image.size != self._screen:
            self._set_screen(*image.size)  # the display changed size since the last look
        return png, image

    def _region_fits(self, x0: int, y0: int, x1: int, y1: int) -> bool:
        return 0 <= x0 < x1 <= self.width and 0 <= y0 < y1 <= self.height

    def _region_rule(self) -> str:
        return (
            f"region must satisfy 0 <= x0 < x1 <= {self.width} and 0 <= y0 < y1 <= "
            f"{self.height} (the screen in screenshot pixels)."
        )

    # --- members ---------------------------------------------------------------------------------

    @override
    def screenshot(
        self, context: BetaToolsetCallContext, input: BetaComputerScreenshotInput
    ) -> BetaScreenshotResult:
        png, image = self._screenshot_png()
        if self._scale < 1.0:
            png = encode_png(image.resize((self.width, self.height), Image.Resampling.LANCZOS))
        return BetaScreenshotResult(data=base64.b64encode(png).decode(), media_type="image/png")

    @override
    def zoom(
        self, context: BetaToolsetCallContext, input: BetaComputerZoomInput
    ) -> BetaScreenshotResult:
        x0, y0, x1, y1 = input.region
        if not self._region_fits(x0, y0, x1, y1):
            raise ToolError(self._region_rule())
        _, image = self._screenshot_png()
        if not self._region_fits(x0, y0, x1, y1):
            raise ToolError(f"The desktop changed size; {self._region_rule()}")
        left, top = (int(x0 / self._scale), int(y0 / self._scale))
        right = min(image.width, max(left + 1, round(x1 / self._scale)))
        bottom = min(image.height, max(top + 1, round(y1 / self._scale)))
        if left >= right or top >= bottom:
            raise ToolError(INVALID_SCREENSHOT_ERROR)
        crop = image.crop((left, top, right, bottom))
        # Scaled up to fill a full screenshot's size, so small detail becomes legible.
        factor = min(self.width / crop.width, self.height / crop.height)
        size = (max(1, round(crop.width * factor)), max(1, round(crop.height * factor)))
        png = encode_png(crop.resize(size, Image.Resampling.LANCZOS))
        return BetaScreenshotResult(data=base64.b64encode(png).decode(), media_type="image/png")

    @override
    def cursor_position(
        self, context: BetaToolsetCallContext, input: BetaComputerCursorPositionInput
    ) -> BetaComputerCursorPositionResult:
        x, y = self._point(None)
        return BetaComputerCursorPositionResult(
            x=min(self.width - 1, int(x * self._scale)),
            y=min(self.height - 1, int(y * self._scale)),
        )

    @override
    def mouse_move(
        self, context: BetaToolsetCallContext, input: BetaComputerMouseMoveInput
    ) -> None:
        x, y = self._point(input.coordinate)
        with self._desktop("move the pointer"):
            self.sandbox.computer_use.mouse.move(x=x, y=y)

    @override
    def left_click(
        self, context: BetaToolsetCallContext, input: BetaComputerLeftClickInput
    ) -> None:
        self._click(input.coordinate, input.text, "left")

    @override
    def right_click(
        self, context: BetaToolsetCallContext, input: BetaComputerRightClickInput
    ) -> None:
        self._click(input.coordinate, input.text, "right")

    @override
    def middle_click(
        self, context: BetaToolsetCallContext, input: BetaComputerMiddleClickInput
    ) -> None:
        self._click(input.coordinate, input.text, "middle")

    @override
    def double_click(
        self, context: BetaToolsetCallContext, input: BetaComputerDoubleClickInput
    ) -> None:
        self._click(input.coordinate, input.text, "left", count=2)

    @override
    def triple_click(
        self, context: BetaToolsetCallContext, input: BetaComputerTripleClickInput
    ) -> None:
        self._click(input.coordinate, input.text, "left", count=3)

    @override
    def left_click_drag(
        self, context: BetaToolsetCallContext, input: BetaComputerLeftClickDragInput
    ) -> None:
        start = self._point(input.start_coordinate)
        end = self._point(input.coordinate)
        modifiers, key = self._mouse_chord(input.text)
        if key is not None and key.daytona is None:
            drag: list[Action] = [["down", 1], ["move", end[0], end[1]], ["up", 1]]
            self._xtest_mouse(modifiers, key, start, drag)
            return
        with self._holding([key.daytona] if key and key.daytona else [], "hold the key"):
            with self._desktop("drag"):
                self.sandbox.computer_use.mouse.drag(
                    start_x=start[0],
                    start_y=start[1],
                    end_x=end[0],
                    end_y=end[1],
                    modifiers=api_modifiers(modifiers),
                )

    @override
    def left_mouse_down(
        self, context: BetaToolsetCallContext, input: BetaComputerLeftMouseDownInput
    ) -> None:
        with self._desktop("press the mouse button"):
            self.sandbox.computer_use.mouse.down()

    @override
    def left_mouse_up(
        self, context: BetaToolsetCallContext, input: BetaComputerLeftMouseUpInput
    ) -> None:
        with self._desktop("release the mouse button"):
            self.sandbox.computer_use.mouse.up()

    @override
    def scroll(self, context: BetaToolsetCallContext, input: BetaComputerScrollInput) -> None:
        if not 1 <= input.scroll_amount <= MAX_SCROLL:
            raise ToolError(f"scroll_amount must be between 1 and {MAX_SCROLL}.")
        x, y = self._point(input.coordinate)
        modifiers, key = self._mouse_chord(input.text)
        direction = input.scroll_direction
        if key is not None and key.daytona is None:
            number = BUTTONS[WHEEL[direction]]
            notches: list[Action] = [["down", number], ["up", number]] * input.scroll_amount
            self._xtest_mouse(modifiers, key, (x, y), notches)
            return
        with self._holding([key.daytona] if key and key.daytona else [], "hold the key"):
            with self._desktop("scroll"):
                self.sandbox.computer_use.mouse.scroll(
                    x=x,
                    y=y,
                    direction=direction,
                    amount=input.scroll_amount,
                    modifiers=api_modifiers(modifiers),
                )

    @override
    def key(self, context: BetaToolsetCallContext, input: BetaComputerKeyInput) -> None:
        repeat = 1 if input.repeat is None else input.repeat
        if not 1 <= repeat <= MAX_REPEAT:
            raise ToolError(f"repeat must be between 1 and {MAX_REPEAT}.")
        chords = [parse_chord(chord) for chord in split_sequence(input.text)]
        for _ in range(repeat):
            for modifiers, token in chords:
                self._press(modifiers, token)

    def _press(self, modifiers: list[str], token: Optional[str]) -> None:
        if token is None:  # modifiers alone, such as `super` or `ctrl+alt`: pressed and released
            with self._holding(modifiers, "press the key"):
                pass
            return
        key = desktop_key(token)
        held = modifiers + (["shift"] if key.shift and "shift" not in modifiers else [])
        if key.daytona is not None:
            with self._desktop("press the key"):
                self.sandbox.computer_use.keyboard.key(
                    key=key.daytona, modifiers=api_modifiers(held)
                )
        elif not modifiers and key.char is not None:
            with self._desktop("type the character"):
                self.sandbox.computer_use.keyboard.type(text=key.char)
        else:
            keysyms = [XKEYSYMS[modifier] for modifier in held]
            self._run_xtest(
                self._with_keys_held(keysyms, [["keydown", key.keysym], ["keyup", key.keysym]])
            )

    @override
    def hold_key(self, context: BetaToolsetCallContext, input: BetaComputerHoldKeyInput) -> None:
        if not 0 <= input.duration <= MAX_DURATION:
            raise ToolError(f"duration must be between 0 and {MAX_DURATION} seconds.")
        chords = split_sequence(input.text)
        if len(chords) != 1:
            raise ToolError("hold_key holds one key or chord, such as shift or ctrl+a.")
        modifiers, token = parse_chord(chords[0])
        key = desktop_key(token) if token is not None else None
        held = list(modifiers)
        if key is not None and key.shift and "shift" not in held:
            held.append("shift")
        if key is not None and key.daytona is None:
            keysyms = [XKEYSYMS[modifier] for modifier in held] + [key.keysym]
            self._run_xtest(self._with_keys_held(keysyms, [["sleep", input.duration]]))
            return
        if key is not None and key.daytona is not None:
            held.append(key.daytona)
        with self._holding(held, "hold the key"):
            time.sleep(input.duration)

    @override
    def type(self, context: BetaToolsetCallContext, input: BetaComputerTypeInput) -> None:
        text = input.text
        if any(ord(c) < 0x20 and c not in "\n\r\t" or c == "\x7f" for c in text):
            raise ToolError("type sends text; send control keys with key, as in ctrl+c.")
        keyboard = self.sandbox.computer_use.keyboard
        with self._desktop("type the text"):
            for start in range(0, len(text), MAX_TYPE_CHUNK):
                keyboard.type(text=text[start : start + MAX_TYPE_CHUNK])

    @override
    def wait(self, context: BetaToolsetCallContext, input: BetaComputerWaitInput) -> None:
        if not 0 <= input.duration <= MAX_DURATION:
            raise ToolError(f"duration must be between 0 and {MAX_DURATION} seconds.")
        time.sleep(input.duration)


def api_modifiers(modifiers: list[str]) -> list[ComputerUseKeyboardModifier]:
    """Canonical modifier names (`parse_chord` returns only ctrl, alt, shift and cmd) as the
    Computer Use API's modifier type."""
    return cast("list[ComputerUseKeyboardModifier]", modifiers)


def encode_png(image: Image.Image) -> bytes:
    out = io.BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def decode_screenshot(png: bytes) -> Image.Image:
    """Validate screenshot cost from the PNG header before Pillow enters its lazy decoder."""
    bounds = SCREENSHOT_BOUNDS
    if len(png) > bounds.max_bytes or len(png) < _PNG_HEADER_LENGTH:
        raise ValueError("PNG byte size is outside the screenshot bounds")
    if png[:8] != _PNG_SIGNATURE or png[8:16] != b"\x00\x00\x00\rIHDR":
        raise ValueError("PNG does not open with a valid IHDR")
    width, height = struct.unpack(">II", png[16:24])
    if not 0 < width <= bounds.max_width or not 0 < height <= bounds.max_height:
        raise ValueError("PNG dimensions are outside the screenshot bounds")
    if width * height > bounds.max_pixels:
        raise ValueError("PNG pixel count is outside the screenshot bounds")
    if png[26] != 0 or png[27] != 0 or png[28] != 0:
        raise ValueError("PNG compression, filter, or interlace method is unsupported")
    image = Image.open(io.BytesIO(png))
    if image.size != (width, height):
        raise ValueError("Pillow decoded different PNG dimensions")
    image.load()
    return image
