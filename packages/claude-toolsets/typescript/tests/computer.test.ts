import { createRequire } from "node:module";

import { ToolsetClosedError, ToolsetConfigError } from "@anthropic-ai/sdk/helpers/beta/toolsets";
import { InternalServerError } from "@daytona/sdk/v2";
import pngjs from "pngjs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DaytonaComputer, INVALID_SCREENSHOT_ERROR } from "../src/computer.js";
import { SCREENSHOT_BOUNDS, decodePng, encodePng } from "../src/png.js";
import { IDLE_SECONDS, LABELS, LIFETIME_SECONDS } from "../src/sandbox.js";
import { callMember, fakeDaytona, imageData, mockSandbox, resultText, xtestActions } from "./helpers.js";

const { PNG } = pngjs;

/** The 33 bytes of signature + IHDR that are enough to claim any dimensions at all. */
const pngHeader = (width: number, height: number): string => {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "latin1");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  buffer.writeUInt8(8, 24);
  buffer.writeUInt8(6, 25);
  return buffer.toString("base64");
};

const approve = async (): Promise<boolean> => true;

const screenshot = (data: string) => ({ screenshot: data, sizeBytes: 0 });

const computer = async (mock = mockSandbox(), options: { readonly maxScreenshotSize?: readonly [number, number]; readonly settleDelay?: number } = {}) => ({
  mock,
  toolset: await DaytonaComputer.create({ sandbox: mock.sandbox, confirm: approve, settleDelay: 0, ...options }),
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DaytonaComputer setup and members", () => {
  it("requires confirmation while keyboard members are enabled", async () => {
    const mock = mockSandbox();
    await expect(DaytonaComputer.create({ sandbox: mock.sandbox })).rejects.toBeInstanceOf(ToolsetConfigError);
    expect(mock.raw.computerUse.status).not.toHaveBeenCalled();
  });

  it("passes disabled keyboard configs through without requiring confirmation", async () => {
    const off = { enabled: false } as const;
    const mock = mockSandbox();
    const toolset = await DaytonaComputer.create({ sandbox: mock.sandbox, configs: { type: off, key: off, hold_key: off }, settleDelay: 0 });
    expect(toolset.configs?.type).toEqual(off);
    await toolset.close();
  });

  it("offers every SDK computer member", async () => {
    const { toolset } = await computer();
    expect(Object.values(toolset.toJSON().configs ?? {}).filter((config) => config?.enabled === false)).toEqual([]);
    await toolset.close();
  });

  it("starts a stopped sandbox and its inactive desktop at the size the owner last chose", async () => {
    const mock = mockSandbox();
    mock.raw.state = "stopped";
    mock.raw.computerUse.status.mockResolvedValueOnce({ status: "inactive", desktop: "not_started" }).mockResolvedValue({ status: "active", desktop: "ready" });
    const toolset = await DaytonaComputer.create({ sandbox: mock.sandbox, confirm: approve, settleDelay: 0 });
    expect(mock.raw.start).toHaveBeenCalledOnce();
    expect(mock.raw.computerUse.start).toHaveBeenCalledWith({});
    await toolset.close();
  });

  it("resumes a paused sandbox and starts its desktop at the size the caller chose", async () => {
    const mock = mockSandbox();
    mock.raw.state = "paused";
    mock.raw.computerUse.status.mockResolvedValueOnce({ status: "inactive", desktop: "not_started" }).mockResolvedValue({ status: "active", desktop: "ready" });
    const toolset = await DaytonaComputer.create({ sandbox: mock.sandbox, resolution: [1920, 1080], confirm: approve, settleDelay: 0 });
    expect(mock.raw.resume).toHaveBeenCalledOnce();
    expect(mock.raw.start).not.toHaveBeenCalled();
    expect(mock.raw.computerUse.start).toHaveBeenCalledWith({ resolution: { width: 1920, height: 1080 } });
    await toolset.close();
  });

  it("waits for a sandbox that is still starting, and leaves a running desktop alone", async () => {
    const mock = mockSandbox();
    mock.raw.state = "creating";
    const toolset = await DaytonaComputer.create({ sandbox: mock.sandbox, resolution: [1024, 768], confirm: approve, settleDelay: 0 });
    expect(mock.raw.wait).toHaveBeenCalledWith({ until: "started", timeoutSeconds: expect.any(Number) });
    expect(mock.raw.computerUse.start).not.toHaveBeenCalled();
    await toolset.close();
  });

  it.each([[1280, 800], [2560, 1440], [800, 600]] as const)("refuses the resolution %sx%s before touching a sandbox", async (width, height) => {
    const { daytona, create } = fakeDaytona(mockSandbox().sandbox);
    await expect(DaytonaComputer.create({ daytona, resolution: [width, height], confirm: approve })).rejects.toThrow("resolution must be one of 1024x768, 1280x720, 1920x1080");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("DaytonaComputer coordinates and screenshots", () => {
  it.each([[1280, 10], [10, 800], [-1, 0]])("refuses off-screen coordinate (%s, %s) instead of clamping", async (x, y) => {
    const { mock, toolset } = await computer();
    const result = await callMember(toolset, "left_click", { coordinate: [x, y] });
    expect(result.is_error).toBe(true);
    expect(resultText(result)).toContain("outside the 1280x800 screen");
    expect(mock.raw.computerUse.mouse.click).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("scales model coordinates and cursor position against a larger display", async () => {
    const { mock, toolset } = await computer(mockSandbox(2560, 1440));
    expect([toolset.width, toolset.height]).toEqual([1920, 1080]);
    await callMember(toolset, "mouse_move", { coordinate: [960, 540] });
    expect(mock.raw.computerUse.mouse.move).toHaveBeenCalledWith({ x: 1280, y: 720 });
    mock.raw.computerUse.mouse.position.mockResolvedValue({ x: 2559, y: 1439 });
    expect(resultText(await callMember(toolset, "cursor_position", {}))).toBe("X=1919,Y=1079");
    const image = decodePng(Buffer.from(imageData(await callMember(toolset, "screenshot", {})), "base64"), SCREENSHOT_BOUNDS);
    expect([image.width, image.height]).toEqual([1920, 1080]);
    await toolset.close();
  });

  // The bounds are a ceiling, not an equality check against the known screen, precisely because
  // the desktop may be resized under the driver — in either direction.
  it.each([[640, 480], [1920, 1080]])("always decodes screenshots and updates dimensions after a resize to %sx%s", async (width, height) => {
    const { mock, toolset } = await computer();
    mock.raw.computerUse.screen.screenshot.mockResolvedValue(screenshot(encodePng({ width, height, data: Buffer.alloc(width * height * 4, 255) }).toString("base64")));
    await callMember(toolset, "screenshot", {});
    expect([toolset.width, toolset.height]).toEqual([width, height]);
    await toolset.close();
  });

  it("crops zoom regions in display pixels and scales the crop up", async () => {
    const { mock, toolset } = await computer();
    const result = await callMember(toolset, "zoom", { region: [10, 20, 210, 120] });
    expect(mock.raw.computerUse.screen.screenshot).toHaveBeenCalledOnce();
    expect(mock.raw.computerUse.screen.screenshot).toHaveBeenCalledWith();
    const image = decodePng(Buffer.from(imageData(result), "base64"), SCREENSHOT_BOUNDS);
    expect([image.width, image.height]).toEqual([1280, 640]);

    // The fixture encodes each source coordinate into its pixel, so the corners prove WHICH
    // rectangle was copied — not just that something 1280x640 came back. The region is
    // [10, 20, 210, 120] in model space on a 1280x800 display (scale 1), so the crop's
    // top-left is source (10, 20) and its bottom-right is source (209, 119).
    const pixelAt = (x: number, y: number): ReadonlyArray<number | undefined> => {
      const at = (y * image.width + x) * 4;
      return [image.data[at], image.data[at + 1], image.data[at + 2]];
    };
    expect(pixelAt(0, 0)).toEqual([10, 20, 0]);
    expect(pixelAt(image.width - 1, image.height - 1)).toEqual([209, 119, 0]);
    await toolset.close();
  });

  it("refuses an invalid zoom region", async () => {
    const { toolset } = await computer();
    const result = await callMember(toolset, "zoom", { region: [0, 0, 1281, 10] });
    expect(result.is_error).toBe(true);
    expect(resultText(result)).toContain("region must satisfy 0 <= x0 < x1 <= 1280");
    await toolset.close();
  });

  it.each(["screenshot", "zoom"])("waits for the settle delay before %s", async (member) => {
    vi.useFakeTimers();
    const { toolset } = await computer(mockSandbox(), { settleDelay: 0.3 });
    await callMember(toolset, "left_click", { coordinate: [10, 10] });
    const result = callMember(toolset, member, member === "zoom" ? { region: [10, 20, 210, 120] } : {});
    await vi.advanceTimersByTimeAsync(299);
    expect(await Promise.race([result.then(() => "done"), Promise.resolve("waiting")])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeDefined();
    await toolset.close();
  });
});

describe("DaytonaComputer screenshot decoding bounds", () => {
  it.each(["screenshot", "zoom"])("refuses an oversized IHDR from the sandbox before inflating, during %s", async (member) => {
    // Given: a sandbox that answers with 33 header bytes claiming a 100000x100000 screen
    const { mock, toolset } = await computer();
    mock.raw.computerUse.screen.screenshot.mockResolvedValue(screenshot(pngHeader(100_000, 100_000)));
    const inflate = vi.spyOn(PNG.sync, "read");

    // When: the member that decodes a screenshot runs
    const result = await callMember(toolset, member, member === "zoom" ? { region: [10, 20, 210, 120] } : {});

    // Then: it fails with the fixed phrase and pngjs never allocated 40 GB from that header
    expect(result.is_error).toBe(true);
    expect(resultText(result)).toBe(INVALID_SCREENSHOT_ERROR);
    expect(inflate).not.toHaveBeenCalled();
    await toolset.close();
  });

  it.each([
    ["truncated PNG bytes", encodePng({ width: 8, height: 8, data: Buffer.alloc(8 * 8 * 4, 255) }).subarray(0, 40).toString("base64")],
    ["bytes that are not a PNG at all", Buffer.alloc(64, 0x42).toString("base64")],
    ["an empty screenshot", ""],
  ])("refuses %s with the fixed phrase", async (_name, screenshot) => {
    // Given: a sandbox answering with undecodable bytes
    const { mock, toolset } = await computer();
    mock.raw.computerUse.screen.screenshot.mockResolvedValue({ screenshot, sizeBytes: 0 });

    // When: a screenshot is taken
    const result = await callMember(toolset, "screenshot", {});

    // Then: the model is told nothing the sandbox chose
    expect(resultText(result)).toBe(INVALID_SCREENSHOT_ERROR);
    await toolset.close();
  });

  it("refuses an over-cap screenshot before decoding the base64 into a Buffer", async () => {
    // Given: a payload one character past ceil(64 MiB * 4 / 3), the longest base64 the cap admits
    const { mock, toolset } = await computer();
    mock.raw.computerUse.screen.screenshot.mockResolvedValue(screenshot("A".repeat(Math.ceil((SCREENSHOT_BOUNDS.maxBytes * 4) / 3) + 1)));
    const allocate = vi.spyOn(Buffer, "from");

    // When: a screenshot is taken
    const result = await callMember(toolset, "screenshot", {});

    // Then: the cap applied to the length, so the oversized payload never reached an allocation
    expect(resultText(result)).toBe(INVALID_SCREENSHOT_ERROR);
    expect(allocate.mock.calls.some((call) => typeof call[0] === "string" && call[0].length > 1_000)).toBe(false);
    await toolset.close();
  });

  it("tells the model the desktop changed size when the zoom region no longer fits the new frame", async () => {
    // Given: a 1280x800 screen, and a sandbox that answers the zoom's screenshot with 100x100
    const { mock, toolset } = await computer();
    mock.raw.computerUse.screen.screenshot.mockResolvedValue(screenshot(encodePng({ width: 100, height: 100, data: Buffer.alloc(100 * 100 * 4, 255) }).toString("base64")));

    // When: a region valid for 1280x800 is zoomed
    const result = await callMember(toolset, "zoom", { region: [10, 20, 210, 120] });

    // Then: the crop is refused rather than copied from outside the decoded image — but the frame
    // itself was perfectly valid, so the model is told what actually happened and what the screen
    // is now, not that the sandbox returned an invalid screenshot.
    expect(result.is_error).toBe(true);
    expect(resultText(result)).toBe("The desktop changed size; region must satisfy 0 <= x0 < x1 <= 100 and 0 <= y0 < y1 <= 100 (the screen in screenshot pixels).");
    expect(resultText(result)).not.toContain(INVALID_SCREENSHOT_ERROR);
    expect([toolset.width, toolset.height]).toEqual([100, 100]);
    await toolset.close();
  });

  it("zooms a region that still fits after the desktop shrinks, recomputing the crop from the new scale", async () => {
    // Given: a first zoom on the 1280x800 display the driver started with, then a desktop that
    // shrinks to 640x400 before the second zoom's screenshot
    const { mock, toolset } = await computer();
    expect((await callMember(toolset, "zoom", { region: [0, 0, 200, 100] })).is_error).toBeFalsy();
    const shrunk = 4;
    mock.raw.computerUse.screen.screenshot.mockResolvedValue({
      sizeBytes: 0,
      screenshot: encodePng({
        width: 640, height: 400,
        // Each pixel carries its own source coordinate, so the crop's corners prove which
        // rectangle of the SHRUNKEN frame was copied.
        data: Buffer.from(Uint8Array.from({ length: 640 * 400 * shrunk }, (_unused, index) =>
          index % shrunk === 0 ? Math.floor(index / shrunk) % 640 : index % shrunk === 1 ? Math.floor(index / shrunk / 640) : index % shrunk === 2 ? 0 : 255)),
      }).toString("base64"),
    });

    // When: the same region, still inside 640x400, is zoomed again
    const result = await callMember(toolset, "zoom", { region: [0, 0, 200, 100] });

    // Then: it succeeds against the fresh frame instead of failing on the stale screen size
    expect(result.is_error).toBeFalsy();
    const image = decodePng(Buffer.from(imageData(result), "base64"), SCREENSHOT_BOUNDS);
    expect([toolset.width, toolset.height]).toEqual([640, 400]);
    const pixelAt = (x: number, y: number): ReadonlyArray<number | undefined> => {
      const at = (y * image.width + x) * 4;
      return [image.data[at], image.data[at + 1]];
    };
    expect(pixelAt(0, 0)).toEqual([0, 0]);
    expect(pixelAt(image.width - 1, image.height - 1)).toEqual([199, 99]);
    await toolset.close();
  });
});

describe("DaytonaComputer native and XTest routing", () => {
  it.each([
    ["Return", { key: "enter" }],
    ["ctrl+s", { key: "s", modifiers: ["ctrl"] }],
    ["Page_Up", { key: "pageup" }],
    ["F12", { key: "f12" }],
    ["!", { key: "1", modifiers: ["shift"] }],
    ["ctrl+shift+Escape", { key: "escape", modifiers: ["ctrl", "shift"] }],
    ["super+e", { key: "e", modifiers: ["cmd"] }],
  ])("maps key %s to the Computer Use key %j", async (text, request) => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text });
    expect(mock.raw.computerUse.keyboard.key).toHaveBeenCalledWith(request);
    await toolset.close();
  });

  it("runs key sequences in repeat order", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text: "ctrl+a BackSpace", repeat: 2 });
    expect(mock.raw.computerUse.keyboard.key.mock.calls).toEqual([[{ key: "a", modifiers: ["ctrl"] }], [{ key: "backspace" }], [{ key: "a", modifiers: ["ctrl"] }], [{ key: "backspace" }]]);
    await toolset.close();
  });

  it.each([["super", ["cmd"]], ["ctrl+alt", ["ctrl", "alt"]]])("presses the modifier-only chord %s through the API", async (text, held) => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text });
    expect(mock.raw.computerUse.keyboard.down.mock.calls).toEqual(held.map((key) => [{ key }]));
    expect(mock.raw.computerUse.keyboard.up.mock.calls).toEqual([...held].reverse().map((key) => [{ key }]));
    expect(mock.raw.exec).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("types a character the API has no key name for", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text: "é" });
    expect(mock.raw.computerUse.keyboard.type).toHaveBeenCalledWith({ text: "é" });
    expect(mock.raw.computerUse.keyboard.key).not.toHaveBeenCalled();
    await toolset.close();
  });

  it.each([
    ["KP_Enter", "KP_Enter"], ["kp_enter", "KP_Enter"], ["KP_Add", "KP_Add"], ["KP_Subtract", "KP_Subtract"],
    ["KP_Multiply", "KP_Multiply"], ["KP_Divide", "KP_Divide"], ["KP_1", "KP_1"], ["KP_Decimal", "KP_Decimal"],
    ["F13", "F13"], ["f24", "F24"], ["Caps_Lock", "Caps_Lock"], ["capslock", "Caps_Lock"], ["Num_Lock", "Num_Lock"],
    ["Menu", "Menu"], ["XF86AudioPlay", "XF86AudioPlay"],
  ])("routes %s, which has no API name, through XTest as %s", async (text, keysym) => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text });
    expect(xtestActions(mock)).toEqual([["keydown", keysym], ["keyup", keysym]]);
    expect(mock.raw.computerUse.keyboard.key).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("uploads the XTest helper once to an absolute path and runs it with a deadline", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text: "KP_Add" });
    await callMember(toolset, "key", { text: "KP_Enter" });
    expect(mock.raw.fs.writeBytes).toHaveBeenCalledOnce();
    const helper = mock.raw.fs.writeBytes.mock.calls[0]?.[0];
    expect(helper).toMatch(/^\/tmp\/daytona-claude-toolsets-ts-xtest-[0-9a-f]{8}\.py$/u);
    expect(mock.raw.exec.mock.calls.map((call) => [String(call[0]).split(" ").slice(0, 2), call[1]])).toEqual([
      [["python3", helper], { executionTimeoutSeconds: 30, timeoutSeconds: 60 }],
      [["python3", helper], { executionTimeoutSeconds: 30, timeoutSeconds: 60 }],
    ]);
    await toolset.close();
  });

  it("orders XTest modifiers around unsupported keys", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "key", { text: "ctrl+XF86AudioPlay" });
    expect(xtestActions(mock)).toEqual([["keydown", "Control_L"], ["keydown", "XF86AudioPlay"], ["keyup", "XF86AudioPlay"], ["keyup", "Control_L"]]);
    await toolset.close();
  });

  it("uses native click arguments for plain clicks", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "right_click", { coordinate: [1, 2] });
    await callMember(toolset, "double_click", {});
    expect(mock.raw.computerUse.mouse.click.mock.calls).toEqual([[{ x: 1, y: 2, button: "right", clicks: 1 }], [{ x: 5, y: 6, button: "left", clicks: 2 }]]);
    expect(mock.raw.computerUse.mouse.down).not.toHaveBeenCalled();
    await toolset.close();
  });

  // `middle_click` is the one computer member the rest of the suite never dispatched through
  // `toolResult()`. README: it is a plain click, so it takes the native mouse API.
  it("dispatches a plain middle click natively", async () => {
    const { mock, toolset } = await computer();

    const result = await callMember(toolset, "middle_click", { coordinate: [7, 9] });

    expect(result.is_error).not.toBe(true);
    expect(mock.raw.computerUse.mouse.click).toHaveBeenCalledWith({ x: 7, y: 9, button: "middle", clicks: 1 });
    expect(mock.raw.computerUse.mouse.down).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("sends a middle click's modifier with the click", async () => {
    const { mock, toolset } = await computer();

    await callMember(toolset, "middle_click", { coordinate: [7, 9], text: "shift" });

    expect(mock.raw.computerUse.mouse.click).toHaveBeenCalledWith({ x: 7, y: 9, button: "middle", clicks: 1, modifiers: ["shift"] });
    expect(mock.raw.computerUse.keyboard.down).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("holds a non-modifier middle-click chord through the API around the click", async () => {
    const { mock, toolset } = await computer();
    const order: string[] = [];
    mock.raw.computerUse.keyboard.down.mockImplementation(async ({ key }) => { order.push(`down ${key}`); });
    mock.raw.computerUse.keyboard.up.mockImplementation(async ({ key }) => { order.push(`up ${key}`); });
    mock.raw.computerUse.mouse.click.mockImplementation(async (request) => { order.push(`click ${JSON.stringify(request)}`); return { x: 7, y: 9 }; });

    await callMember(toolset, "middle_click", { coordinate: [7, 9], text: "ctrl+a" });

    expect(order).toEqual(["down ctrl", "down a", 'click {"x":7,"y":9,"button":"middle","clicks":1}', "up a", "up ctrl"]);
    expect(mock.raw.exec).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("orders a click chord whose key has no API name through XTest on its button", async () => {
    const { mock, toolset } = await computer();

    await callMember(toolset, "middle_click", { coordinate: [7, 9], text: "ctrl+KP_Add" });

    expect(xtestActions(mock)).toEqual([["move", 7, 9], ["keydown", "Control_L"], ["keydown", "KP_Add"], ["down", 2], ["up", 2], ["keyup", "KP_Add"], ["keyup", "Control_L"]]);
    expect(mock.raw.computerUse.mouse.click).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("refuses an off-screen middle click instead of clamping it", async () => {
    const { mock, toolset } = await computer();

    const result = await callMember(toolset, "middle_click", { coordinate: [0, 800] });

    expect(result.is_error).toBe(true);
    expect(resultText(result)).toContain("outside the 1280x800 screen");
    expect(mock.raw.computerUse.mouse.click).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("uses native arguments for triple click, horizontal scroll and modifier drag and scroll", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "triple_click", { coordinate: [3, 4] });
    await callMember(toolset, "scroll", { coordinate: [3, 4], scroll_direction: "left", scroll_amount: 2 });
    await callMember(toolset, "scroll", { coordinate: [3, 4], scroll_direction: "down", scroll_amount: 1, text: "ctrl" });
    await callMember(toolset, "left_click_drag", { start_coordinate: [1, 2], coordinate: [3, 4], text: "shift" });
    expect(mock.raw.computerUse.mouse.click).toHaveBeenCalledWith({ x: 3, y: 4, button: "left", clicks: 3 });
    expect(mock.raw.computerUse.mouse.scroll.mock.calls).toEqual([
      [{ x: 3, y: 4, direction: "left", amount: 2 }],
      [{ x: 3, y: 4, direction: "down", amount: 1, modifiers: ["ctrl"] }],
    ]);
    expect(mock.raw.computerUse.mouse.drag).toHaveBeenCalledWith({ startX: 1, startY: 2, endX: 3, endY: 4, button: "left", modifiers: ["shift"] });
    expect(mock.raw.exec).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("holds a key through the API around a drag and a scroll", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "left_click_drag", { start_coordinate: [1, 2], coordinate: [3, 4], text: "space" });
    await callMember(toolset, "scroll", { coordinate: [3, 4], scroll_direction: "up", scroll_amount: 1, text: "shift+A" });
    expect(mock.raw.computerUse.keyboard.down.mock.calls).toEqual([[{ key: "space" }], [{ key: "shift" }], [{ key: "a" }]]);
    expect(mock.raw.computerUse.keyboard.up.mock.calls).toEqual([[{ key: "space" }], [{ key: "a" }], [{ key: "shift" }]]);
    expect(mock.raw.computerUse.mouse.drag).toHaveBeenCalledWith({ startX: 1, startY: 2, endX: 3, endY: 4, button: "left" });
    expect(mock.raw.computerUse.mouse.scroll).toHaveBeenCalledWith({ x: 3, y: 4, direction: "up", amount: 1 });
    await toolset.close();
  });

  it("orders drag and scroll chords whose key has no API name through XTest", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "left_click_drag", { start_coordinate: [1, 2], coordinate: [3, 4], text: "XF86AudioPlay" });
    expect(xtestActions(mock)).toEqual([["move", 1, 2], ["keydown", "XF86AudioPlay"], ["down", 1], ["move", 3, 4], ["up", 1], ["keyup", "XF86AudioPlay"]]);
    await callMember(toolset, "scroll", { coordinate: [3, 4], scroll_direction: "right", scroll_amount: 2, text: "Menu" });
    expect(xtestActions(mock)).toEqual([["move", 3, 4], ["keydown", "Menu"], ["down", 7], ["up", 7], ["down", 7], ["up", 7], ["keyup", "Menu"]]);
    await toolset.close();
  });

  it("releases a key held around a click when the click fails", async () => {
    const { mock, toolset } = await computer();
    mock.raw.computerUse.mouse.click.mockRejectedValueOnce(new InternalServerError("click failed", { statusCode: 500 }));
    const result = await callMember(toolset, "left_click", { coordinate: [3, 4], text: "a" });
    expect(resultText(result)).toBe("The sandbox desktop could not click.");
    expect(mock.raw.computerUse.keyboard.up).toHaveBeenCalledWith({ key: "a" });
    await toolset.close();
  });

  it("routes mouse down and up natively", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "left_mouse_down", {});
    await callMember(toolset, "left_mouse_up", {});
    expect(mock.raw.computerUse.mouse.down.mock.calls).toEqual([[{ button: "left" }]]);
    expect(mock.raw.computerUse.mouse.up.mock.calls).toEqual([[{ button: "left" }]]);
    await toolset.close();
  });

  it("converts a Daytona error from a second loaded copy of the SDK to the fixed desktop phrase", async () => {
    const { mock, toolset } = await computer();
    // The SDK's CommonJS build: a different class from the ESM build this package imports.
    const secondCopy = createRequire(import.meta.url)("@daytona/sdk/v2") as typeof import("@daytona/sdk/v2");
    expect(secondCopy.InternalServerError).not.toBe(InternalServerError);
    mock.raw.computerUse.mouse.click.mockRejectedValueOnce(new secondCopy.InternalServerError("boom", { statusCode: 500 }));
    expect(resultText(await callMember(toolset, "triple_click", { coordinate: [3, 4] }))).toBe("The sandbox desktop could not click.");
    await toolset.close();
  });
});

describe("DaytonaComputer keyboard, bounds and errors", () => {
  it.each([
    ["wait", { duration: 31 }, "duration must be between 0 and 30 seconds."],
    ["wait", { duration: -1 }, "duration must be between 0 and 30 seconds."],
    ["hold_key", { text: "shift", duration: 31 }, "duration must be between 0 and 30 seconds."],
    ["key", { text: "a", repeat: 101 }, "repeat must be between 1 and 100."],
    ["scroll", { scroll_direction: "down", scroll_amount: 51 }, "scroll_amount must be between 1 and 50."],
  ])("bounds %s inputs with fixed messages", async (name, input, message) => {
    const { toolset } = await computer();
    expect(resultText(await callMember(toolset, name, input))).toBe(message);
    await toolset.close();
  });

  it("holds native keys in order and releases them in reverse order", async () => {
    vi.useFakeTimers();
    const { mock, toolset } = await computer();
    const result = callMember(toolset, "hold_key", { text: "ctrl+shift", duration: 2 });
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(mock.raw.computerUse.keyboard.down.mock.calls).toEqual([[{ key: "ctrl" }], [{ key: "shift" }]]);
    expect(mock.raw.computerUse.keyboard.up.mock.calls).toEqual([[{ key: "shift" }], [{ key: "ctrl" }]]);
    await toolset.close();
  });

  it("holds a shifted character as shift and its key", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "hold_key", { text: "ctrl+A", duration: 0 });
    expect(mock.raw.computerUse.keyboard.down.mock.calls).toEqual([[{ key: "ctrl" }], [{ key: "shift" }], [{ key: "a" }]]);
    await toolset.close();
  });

  it("holds a key with no API name through XTest", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "hold_key", { text: "ctrl+KP_Add", duration: 0.5 });
    expect(xtestActions(mock)).toEqual([["keydown", "Control_L"], ["keydown", "KP_Add"], ["sleep", 0.5], ["keyup", "KP_Add"], ["keyup", "Control_L"]]);
    expect(mock.raw.computerUse.keyboard.down).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("releases already-held keys after a native hold failure", async () => {
    const { mock, toolset } = await computer();
    mock.raw.computerUse.keyboard.down.mockResolvedValueOnce().mockRejectedValueOnce(new InternalServerError("down failed", { statusCode: 500 }));
    const result = await callMember(toolset, "hold_key", { text: "ctrl+a", duration: 1 });
    expect(resultText(result)).toBe("The sandbox desktop could not hold the key.");
    expect(mock.raw.computerUse.keyboard.up).toHaveBeenCalledWith({ key: "ctrl" });
    await toolset.close();
  });

  it("releases every held key when one release throws a non-Daytona error", async () => {
    // A non-DaytonaError used to propagate out of the cleanup loop immediately, leaving the
    // rest of the chord held down on the desktop.
    const { mock, toolset } = await computer();
    mock.raw.computerUse.keyboard.up.mockRejectedValueOnce(new TypeError("transport exploded"));
    const result = await callMember(toolset, "hold_key", { text: "ctrl+shift", duration: 0 });
    expect(result.is_error).toBe(true);
    expect(mock.raw.computerUse.keyboard.up.mock.calls).toEqual([[{ key: "shift" }], [{ key: "ctrl" }]]);
    await toolset.close();
  });

  it("types tabs and newlines in one native call without inventing a delay", async () => {
    const { mock, toolset } = await computer();
    await callMember(toolset, "type", { text: "a\tb\n" });
    expect(mock.raw.computerUse.keyboard.type).toHaveBeenCalledWith({ text: "a\tb\n" });
    await toolset.close();
  });

  it("refuses control characters before typing", async () => {
    const { mock, toolset } = await computer();
    const result = await callMember(toolset, "type", { text: "\u001b[A" });
    expect(result.is_error).toBe(true);
    expect(mock.raw.computerUse.keyboard.type).not.toHaveBeenCalled();
    await toolset.close();
  });

  it("converts Daytona failures to the fixed desktop phrase", async () => {
    const { mock, toolset } = await computer();
    mock.raw.computerUse.mouse.move.mockRejectedValue(new InternalServerError("boom https://secret.example/x", { statusCode: 500 }));
    expect(resultText(await callMember(toolset, "mouse_move", { coordinate: [1, 1] }))).toBe("The sandbox desktop could not move the pointer.");
    await toolset.close();
  });
});

describe("DaytonaComputer lease lifecycle", () => {
  it("leaves a borrowed sandbox running and closes idempotently", async () => {
    const { mock, toolset } = await computer();
    await toolset.close();
    await toolset.close();
    expect(mock.raw.delete).not.toHaveBeenCalled();
    expect(mock.raw.stop).not.toHaveBeenCalled();
    await expect(callMember(toolset, "screenshot", {})).rejects.toBeInstanceOf(ToolsetClosedError);
  });

  it("creates an owned sandbox with the package label and lifecycle, starts its desktop at 1280x720, and deletes it once", async () => {
    const mock = mockSandbox(1280, 720);
    mock.raw.computerUse.status.mockResolvedValueOnce({ status: "inactive", desktop: "not_started" }).mockResolvedValue({ status: "active", desktop: "ready" });
    const { daytona, create } = fakeDaytona(mock.sandbox);
    const toolset = await DaytonaComputer.create({ daytona, confirm: approve, settleDelay: 0 });
    expect(create).toHaveBeenCalledWith(undefined, {
      labels: LABELS,
      lifecyclePolicy: { timeoutSeconds: LIFETIME_SECONDS, onTimeout: "delete", idleExpirySeconds: IDLE_SECONDS, onIdleTimeout: "delete" },
      idempotencyKey: expect.any(String),
      waitSeconds: 120,
    });
    expect(mock.raw.computerUse.start).toHaveBeenCalledWith({ resolution: { width: 1280, height: 720 } });
    await toolset.close();
    await toolset.close();
    expect(mock.raw.delete).toHaveBeenCalledOnce();
  });

  it("creates an owned sandbox from the caller's image and starts its desktop at the chosen size", async () => {
    const mock = mockSandbox(1024, 768);
    mock.raw.computerUse.status.mockResolvedValueOnce({ status: "inactive", desktop: "not_started" }).mockResolvedValue({ status: "active", desktop: "ready" });
    const { daytona, create } = fakeDaytona(mock.sandbox);
    const toolset = await DaytonaComputer.create({ daytona, createParams: { image: "my-desktop", env: { A: "1" } }, resolution: [1024, 768], createTimeout: 30, confirm: approve, settleDelay: 0 });
    expect(create.mock.calls[0]?.[0]).toBe("my-desktop");
    expect(create.mock.calls[0]?.[1]).toMatchObject({ env: { A: "1" }, labels: LABELS, waitSeconds: 30 });
    expect(mock.raw.computerUse.start).toHaveBeenCalledWith({ resolution: { width: 1024, height: 768 } });
    await toolset.close();
  });

  it("stops an owned persistent sandbox when configured", async () => {
    const mock = mockSandbox();
    const { daytona, create } = fakeDaytona(mock.sandbox);
    const toolset = await DaytonaComputer.create({ daytona, confirm: approve, onClose: "stop", settleDelay: 0 });
    expect(create.mock.calls[0]?.[1]).toMatchObject({
      persistent: true,
      lifecyclePolicy: { onTimeout: "stop", onIdleTimeout: "stop" },
    });
    await toolset.close();
    expect(mock.raw.stop).toHaveBeenCalledOnce();
    expect(mock.raw.delete).not.toHaveBeenCalled();
  });

  it("deletes an owned sandbox that should stop on close when desktop startup fails", async () => {
    const mock = mockSandbox();
    mock.raw.computerUse.status.mockResolvedValue({ status: "inactive", desktop: "not_started" });
    mock.raw.computerUse.start.mockRejectedValue(new Error("desktop failed"));
    await expect(DaytonaComputer.create({ daytona: fakeDaytona(mock.sandbox).daytona, onClose: "stop", confirm: approve })).rejects.toThrow("desktop failed");
    expect(mock.raw.delete).toHaveBeenCalledOnce();
    expect(mock.raw.stop).not.toHaveBeenCalled();
  });

  it("cleans up an owned sandbox after desktop startup fails", async () => {
    const mock = mockSandbox();
    mock.raw.computerUse.status.mockResolvedValue({ status: "inactive", desktop: "not_started" });
    mock.raw.computerUse.start.mockRejectedValue(new Error("desktop failed"));
    await expect(DaytonaComputer.create({ daytona: fakeDaytona(mock.sandbox).daytona, confirm: approve })).rejects.toThrow("desktop failed");
    expect(mock.raw.delete).toHaveBeenCalledOnce();
  });

  it("rejects sandbox and createParams together", async () => {
    const mock = mockSandbox();
    await expect(DaytonaComputer.create({ sandbox: mock.sandbox, createParams: {}, confirm: approve })).rejects.toThrow("pass either sandbox or createParams, not both");
  });
});
