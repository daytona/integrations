import type { BetaBrowserStateBlockParam, BetaToolResultBlockParam, BetaToolUseBlock } from "@anthropic-ai/sdk/resources/beta";
import { Daytona } from "@daytona/sdk";
import { SandboxTerminalStateError, type CreateSandboxOptions, type PreviewEndpoint, type ProcessHandle, type ProcessResult, type Sandbox, type SandboxState, type WaitOptions } from "@daytona/sdk/v2";
import { vi } from "vitest";

import { encodePng } from "../src/png.js";
import type { Action } from "../src/xtest.js";

/**
 * A coordinate-coded fixture: pixel (x, y) is `rgb(x & 0xff, y & 0xff, ((x >> 8) << 4) | (y >> 8))`.
 *
 * A flat fill cannot tell a correct crop from a wrong one — every region of it looks the same —
 * so a zoom that copied the wrong rectangle still passed. Encoding the coordinates into the
 * pixels lets a test read a decoded pixel back and prove which part of the screen it came from.
 */
const png = (width: number, height: number): string => {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      data[at] = x & 0xff;
      data[at + 1] = y & 0xff;
      data[at + 2] = ((x >> 8) << 4) | (y >> 8);
      data[at + 3] = 255;
    }
  }
  return encodePng({ width, height, data }).toString("base64");
};

export const daytonaMethod = <TArgs extends readonly unknown[], TResult>(result: TResult) =>
  vi.fn<(...args: TArgs) => Promise<TResult>>(async (..._args) => result);

type ComputerUse = Sandbox["computerUse"];

const TERMINAL_STATES: ReadonlySet<string> = new Set(["error", "destroying", "destroyed"]);

/** What `sandbox.exec()` answers, with the fields the SDK always fills. */
export const processResult = (stdout = "", exitCode = 0): ProcessResult => ({
  processId: "proc_test",
  reason: "exited",
  exitCode,
  output: stdout,
  stdout,
  stderr: "",
  logs: [],
});

/**
 * An in-memory v2 sandbox. Every fake is a `vi.fn` typed with the real SDK member it stands in for,
 * so a renamed member or a changed signature in `@daytona/sdk/v2` breaks the typecheck instead of
 * leaving a stale fake behind.
 */
export const mockSandbox = (width = 1280, height = 800) => {
  /** The sandbox's preview endpoints, as `ports.iterEndpoints()` lists them. */
  const endpoints: PreviewEndpoint[] = [];
  const raw = {
    id: "sbx-test",
    state: "started" as string,
    startPending: false,
    lastError: undefined as string | undefined,
    endpoints,
    refreshData: vi.fn<Sandbox["refreshData"]>(async () => undefined),
    start: vi.fn<Sandbox["start"]>(async () => undefined),
    stop: vi.fn<Sandbox["stop"]>(async () => undefined),
    resume: vi.fn<Sandbox["resume"]>(async () => undefined),
    delete: vi.fn<Sandbox["delete"]>(async () => undefined),
    /** Like the SDK's: a sandbox in a terminal state ends the wait with `SandboxTerminalStateError`. */
    wait: vi.fn<(options?: WaitOptions) => Promise<unknown>>(async () => {
      if (TERMINAL_STATES.has(raw.state)) throw new SandboxTerminalStateError(raw.id, raw.state as SandboxState, { operation: "wait" });
      return undefined;
    }),
    resetIdleTimer: vi.fn<Sandbox["resetIdleTimer"]>(async () => ({ wakeOnRequest: false })),
    exec: vi.fn<Sandbox["exec"]>(async () => processResult()),
    fs: {
      writeBytes: vi.fn<Sandbox["fs"]["writeBytes"]>(async () => undefined),
      remove: vi.fn<Sandbox["fs"]["remove"]>(async () => undefined),
    },
    process: {
      start: vi.fn<Sandbox["process"]["start"]>(async () => ({}) as ProcessHandle),
      killAll: vi.fn<Sandbox["process"]["killAll"]>(async () => []),
    },
    ports: {
      signedPreviewLink: vi.fn<Sandbox["ports"]["signedPreviewLink"]>(async () => ({
        url: "https://signed.test/token",
        token: "signed-token",
        expiresAt: "2026-12-24T00:02:00Z",
      })),
      expireSignedPreviewLinks: vi.fn<Sandbox["ports"]["expireSignedPreviewLinks"]>(async () => undefined),
      iterEndpoints: vi.fn<Sandbox["ports"]["iterEndpoints"]>(() => (async function* (): AsyncGenerator<PreviewEndpoint> {
        yield* endpoints;
      })()),
    },
    computerUse: {
      status: vi.fn<ComputerUse["status"]>(async () => ({ status: "active", desktop: "ready" })),
      start: vi.fn<ComputerUse["start"]>(async () => ({ message: "started", status: {} })),
      display: {
        info: vi.fn<ComputerUse["display"]["info"]>(async () => ({ displays: [{ id: 0, x: 0, y: 0, width, height, isActive: true }] })),
      },
      screen: {
        screenshot: vi.fn<ComputerUse["screen"]["screenshot"]>(async () => ({ screenshot: png(width, height), sizeBytes: 0 })),
      },
      mouse: {
        position: vi.fn<ComputerUse["mouse"]["position"]>(async () => ({ x: 5, y: 6 })),
        move: vi.fn<ComputerUse["mouse"]["move"]>(async () => ({ x: 5, y: 6 })),
        click: vi.fn<ComputerUse["mouse"]["click"]>(async () => ({ x: 5, y: 6 })),
        down: vi.fn<ComputerUse["mouse"]["down"]>(async () => ({ x: 5, y: 6 })),
        up: vi.fn<ComputerUse["mouse"]["up"]>(async () => ({ x: 5, y: 6 })),
        drag: vi.fn<ComputerUse["mouse"]["drag"]>(async () => ({ x: 5, y: 6 })),
        scroll: vi.fn<ComputerUse["mouse"]["scroll"]>(async () => ({ success: true })),
      },
      keyboard: {
        key: vi.fn<ComputerUse["keyboard"]["key"]>(async () => undefined),
        type: vi.fn<ComputerUse["keyboard"]["type"]>(async () => undefined),
        down: vi.fn<ComputerUse["keyboard"]["down"]>(async () => undefined),
        up: vi.fn<ComputerUse["keyboard"]["up"]>(async () => undefined),
      },
    },
  };
  return { raw, sandbox: raw as unknown as Sandbox };
};

export type MockSandbox = ReturnType<typeof mockSandbox>;

/**
 * A real `Daytona` client whose `v2.create` hands back `sandbox` instead of calling the API, so the
 * driver's create path runs against the SDK's own client and types.
 */
export const fakeDaytona = (sandbox: Sandbox) => {
  const daytona = new Daytona({ apiKey: "dtn_test" });
  const create = vi.fn<(image?: string, options?: CreateSandboxOptions) => Promise<Sandbox>>(async () => sandbox);
  daytona.v2.create = create as unknown as Daytona["v2"]["create"];
  return { daytona, create };
};

/** The actions of the last XTest helper run. */
export const xtestActions = (sandbox: MockSandbox): readonly Action[] => {
  const command = sandbox.raw.exec.mock.calls.map((call) => call[0]).filter((value) => typeof value === "string" && value.startsWith("python3 ")).at(-1);
  if (typeof command !== "string") throw new Error("XTest was not run");
  const encoded = command.split(" ").at(-1);
  if (encoded === undefined) throw new Error("XTest command has no action payload");
  return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as readonly Action[];
};

export const callMember = async (
  toolset: { readonly toolsetName: string; toolResult(toolUse: BetaToolUseBlock): Promise<BetaToolResultBlockParam> },
  name: string,
  input: object,
): Promise<BetaToolResultBlockParam> => toolset.toolResult({
  type: "tool_use",
  id: `toolu_${name}`,
  name,
  input,
  toolset_name: toolset.toolsetName,
});

export const resultText = (result: BetaToolResultBlockParam): string => {
  if (typeof result.content === "string") return result.content;
  return (result.content ?? []).map((block) => "text" in block ? block.text : "").join("\n");
};

/**
 * The `browser_state` block of a browser member's result — the tab inventory and the
 * `state_changes` delta.
 *
 * That block carries no `text`, so {@link resultText} cannot see any of it: a tab list, an active
 * tab or a `tab_opened` change asserted through `resultText` is asserted against the empty string
 * and passes whatever the driver did. Everything the browser state reports is read from here.
 */
export const browserState = (result: BetaToolResultBlockParam): BetaBrowserStateBlockParam => {
  if (!Array.isArray(result.content)) throw new Error("tool result did not contain blocks");
  const state = result.content.find((block) => block.type === "browser_state");
  if (state === undefined) throw new Error("tool result did not contain a browser_state block");
  return state;
};

export const imageData = (result: BetaToolResultBlockParam): string => {
  if (!Array.isArray(result.content)) throw new Error("tool result did not contain blocks");
  const image = result.content.find((block) => block.type === "image");
  if (image === undefined || image.source.type !== "base64") throw new Error("tool result did not contain a base64 image");
  return image.source.data;
};
