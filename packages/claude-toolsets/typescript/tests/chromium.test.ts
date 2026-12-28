import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RELAY,
  boundPort,
  createChromiumPaths,
  desktopDisplay,
  launch,
  shellQuote,
  type ChromiumSandbox,
} from "../src/chromium.js";
import { processResult } from "./helpers.js";

type FakeSandbox = {
  readonly exec: ReturnType<typeof vi.fn<ChromiumSandbox["exec"]>>;
  readonly process: {
    readonly start: ReturnType<typeof vi.fn<ChromiumSandbox["process"]["start"]>>;
  };
};

/** A sandbox whose Chromium writes `activePort` and whose relay writes `relayPort`. */
const fakeSandbox = (activePort = "9222\n", relayPort = "41234\n", sockets = "X99\n"): FakeSandbox => {
  const exec = vi.fn<ChromiumSandbox["exec"]>();
  exec.mockImplementation(async (command) => {
    const text = String(command);
    if (text.startsWith("head -n 1 --") && text.includes("DevToolsActivePort")) return processResult(activePort);
    if (text.startsWith("head -n 1 --") && text.includes("cdp-relay-port")) return processResult(relayPort);
    if (text.startsWith("ls /tmp/.X11-unix")) return processResult(sockets);
    return processResult();
  });
  return {
    exec,
    process: { start: vi.fn<ChromiumSandbox["process"]["start"]>(async () => ({}) as never) },
  };
};

const launchOptions = {
  chromium: "/opt/Chromium's/chromium",
  headless: true,
  tag: "daytona-claude-toolsets-ts-session",
  profile: "/tmp/daytona-claude-toolsets-ts-profile's",
  downloadDir: "/tmp/daytona-claude-toolsets-ts-downloads",
  viewport: [1280, 800] as const,
};

describe("Chromium launcher", () => {
  // A failed fake-timer test must not leave fake timers on for the relay tests below.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("allocates fresh profile and download paths in the TS namespace", () => {
    // Given: two independent Chromium launches.
    const first = createChromiumPaths();
    const second = createChromiumPaths();

    // When: their sandbox paths are inspected.
    // Then: every path is fresh and uses the package-owned temporary namespace.
    expect(first.tag).toMatch(/^daytona-claude-toolsets-ts-[0-9a-f]{8}$/u);
    expect(first.profile).toMatch(/^\/tmp\/daytona-claude-toolsets-ts-[0-9a-f]{8}-profile$/u);
    expect(first.downloadDir).toMatch(
      /^\/tmp\/daytona-claude-toolsets-ts-[0-9a-f]{8}-downloads$/u,
    );
    expect(second.tag).not.toBe(first.tag);
  });

  it("quotes shell arguments and assembles the scrubbed headless command", async () => {
    // Given: paths containing a shell metacharacter.
    const sandbox = fakeSandbox();

    // When: Chromium is launched.
    const port = await launch(sandbox, launchOptions);

    // Then: the browser runs as a background process under the tag, with the exact isolated
    // flag/env contract, and the port handed back is the relay's.
    expect(port).toBe(41234);
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(sandbox.process.start).toHaveBeenCalledTimes(2);
    const [command, options] = sandbox.process.start.mock.calls[0] ?? [];
    const request = { command: String(command) };
    expect(options).toEqual({ tag: launchOptions.tag });
    expect(request?.command).toContain(
      `env -i ${shellQuote(`HOME=${launchOptions.profile}`)} ${shellQuote("PATH=/usr/local/bin:/usr/bin:/bin")} ${shellQuote("LANG=C.UTF-8")}`,
    );
    expect(request?.command).not.toContain("DISPLAY=");
    for (const flag of [
      "--remote-debugging-port=0",
      `--user-data-dir=${launchOptions.profile}`,
      "--window-size=1280,800",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-extensions",
      "--disable-sync",
      "--password-store=basic",
      "--enable-features=LocalNetworkAccessChecks",
      "--disable-features=BackForwardCache",
      "--no-sandbox",
      "about:blank",
    ]) {
      expect(request?.command).toContain(shellQuote(flag));
    }
    expect(request?.command).toContain(shellQuote(launchOptions.chromium));
    expect(request?.command).toContain(
      `>${shellQuote(`${launchOptions.profile}/chromium.log`)} 2>&1`,
    );
    expect(sandbox.exec.mock.calls[0]?.[0]).toBe(
      `mkdir -p -m 700 ${shellQuote(launchOptions.profile)} ${shellQuote(launchOptions.downloadDir)} && rm -f -- ${shellQuote(`${launchOptions.profile}/DevToolsActivePort`)}`,
    );
    // `toContain` never unwraps an asymmetric matcher, so the matcher form of this
    // assertion could never fail. `toEqual(arrayContaining(...))` does unwrap it.
    expect(sandbox.exec.mock.calls.map(([command]) => command)).not.toEqual(
      expect.arrayContaining([expect.stringContaining(launchOptions.chromium)]),
    );
  });

  it("keeps the no-sandbox flag and adds the desktop's DISPLAY for headed mode", async () => {
    // Given: a headed browser on a desktop whose X server is :99.
    const sandbox = fakeSandbox();

    // When: Chromium is launched without headless mode.
    await launch(sandbox, { ...launchOptions, headless: false });

    // Then: Chromium's own sandbox stays off and the display environment is explicit.
    const command = String(sandbox.process.start.mock.calls[0]?.[0]);
    expect(command).toContain(shellQuote("--no-sandbox"));
    expect(command).toContain(shellQuote("DISPLAY=:99"));
  });

  it("puts the relay in front of Chromium's port, under the same tag, and waits for it", async () => {
    // Given: Chromium on 9222 and a relay that comes up on 41234.
    const sandbox = fakeSandbox();

    // When: Chromium is launched.
    await launch(sandbox, launchOptions);

    // Then: the relay is started for Chromium's port with its port file in the profile, and the
    // relay's port is probed the way Chromium's is.
    const [relay, options] = sandbox.process.start.mock.calls[1] ?? [];
    expect(relay).toBe(
      `python3 -c ${shellQuote(RELAY)} 9222 ${shellQuote(`${launchOptions.profile}/cdp-relay-port`)} >${shellQuote(`${launchOptions.profile}/cdp-relay.log`)} 2>&1`,
    );
    expect(options).toEqual({ tag: launchOptions.tag });
    expect(sandbox.exec.mock.calls.map(([command]) => command)).toContain(
      "command -v curl >/dev/null 2>&1 || exit 0; curl -sf -o /dev/null http://127.0.0.1:41234/json/version",
    );
  });

  it("gives the relay a startup wait of its own after Chromium's", async () => {
    // Given: a Chromium that comes up only after almost all of its 30-second wait.
    vi.useFakeTimers();
    const sandbox = fakeSandbox();
    let chromiumReads = 0;
    let relayReads = 0;
    sandbox.exec.mockImplementation(async (command) => {
      const text = String(command);
      if (text.startsWith("head -n 1 --") && text.includes("DevToolsActivePort")) {
        chromiumReads += 1;
        return processResult(chromiumReads < 58 ? "" : "9222\n");
      }
      if (text.startsWith("head -n 1 --") && text.includes("cdp-relay-port")) {
        relayReads += 1;
        return processResult(relayReads < 7 ? "" : "41234\n");
      }
      return processResult();
    });

    // When: Chromium is launched.
    const port = launch(sandbox, launchOptions);
    await vi.runAllTimersAsync();

    // Then: the relay, which needs three seconds more, is not failed by Chromium's spent wait.
    await expect(port).resolves.toBe(41234);
  });

  it.each([["X99\n", ":99"], ["X1\nX0\n", ":0"], ["", ":0"], ["X12 junk Xa\n", ":12"]])("reads the desktop display from the X sockets %j", async (sockets, display) => {
    expect(await desktopDisplay(fakeSandbox(undefined, undefined, sockets))).toBe(display);
  });

  it("returns the port only after the optional curl probe succeeds", async () => {
    // Given: a DevToolsActivePort file and a successful curl-optional shell probe.
    const sandbox = fakeSandbox();

    // When: readiness is checked.
    const port = await boundPort(sandbox, "/tmp/daytona-claude-toolsets-ts-profile/DevToolsActivePort");

    // Then: the parsed port is returned and the exact optional probe is used.
    expect(port).toBe(9222);
    expect(sandbox.exec.mock.calls.at(-1)?.[0]).toBe(
      "command -v curl >/dev/null 2>&1 || exit 0; curl -sf -o /dev/null http://127.0.0.1:9222/json/version",
    );
  });

  it("treats a missing DevToolsActivePort file as not ready", async () => {
    // Given: the sandbox cannot read the active-port file yet.
    const sandbox = fakeSandbox();
    sandbox.exec.mockResolvedValueOnce(processResult("", 1));

    // When: readiness is checked.
    const port = await boundPort(sandbox, "/tmp/daytona-claude-toolsets-ts-profile/DevToolsActivePort");

    // Then: the caller can poll again without a probe or exception.
    expect(port).toBeUndefined();
    expect(sandbox.exec).toHaveBeenCalledOnce();
  });

  it("rejects malformed DevToolsActivePort content without probing a false port", async () => {
    // Given: Chromium wrote non-numeric content while the file is incomplete.
    const sandbox = fakeSandbox("not-a-port\n");

    // When: readiness is checked.
    const port = await boundPort(sandbox, "/tmp/daytona-claude-toolsets-ts-profile/DevToolsActivePort");

    // Then: malformed content remains not ready and curl is not invoked.
    expect(port).toBeUndefined();
    expect(sandbox.exec).toHaveBeenCalledOnce();
  });
});

const hasPython = spawnSync("python3", ["--version"]).status === 0;

/**
 * The relay script itself, run with the local `python3` between a client socket and a stand-in for
 * Chromium that records the bytes it receives and answers each request head.
 */
describe.skipIf(!hasPython)("CDP relay", () => {
  let relay: ChildProcess | undefined;
  let upstream: Server | undefined;
  let folder: string | undefined;
  afterEach(() => {
    relay?.kill();
    upstream?.close();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
    relay = undefined; upstream = undefined; folder = undefined;
  });

  /** Starts the stand-in and the relay; resolves with the relay's port and what the stand-in got. */
  const start = async (): Promise<{ readonly port: number; readonly target: number; readonly received: () => string }> => {
    let received = "";
    upstream = createServer((socket) => {
      socket.on("data", (chunk) => {
        received += chunk.toString("latin1");
        if (chunk.includes("Upgrade: websocket")) socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        else if (chunk.includes(" HTTP/1.1\r\n")) socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        else socket.write(chunk);
      });
    });
    await new Promise<void>((resolve) => upstream?.listen(0, "127.0.0.1", resolve));
    const target = (upstream.address() as AddressInfo).port;
    folder = mkdtempSync(join(tmpdir(), "relay-"));
    const portFile = join(folder, "port");
    relay = spawn("python3", ["-c", RELAY, String(target), portFile], { stdio: "ignore" });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const port = Number(readFileSync(portFile, "utf8").trim());
        if (port > 0) return { port, target, received: () => received };
      } catch {
        // not written yet
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the relay did not write its port");
  };

  /** Sends each chunk once the answer so far satisfies the check that goes with it. */
  const exchange = async (port: number, steps: readonly (readonly [string, (answer: string) => boolean])[]): Promise<string> => {
    const socket: Socket = connect(port, "127.0.0.1");
    let answer = "";
    socket.on("data", (chunk) => { answer += chunk.toString("latin1"); });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    for (const [chunk, until] of steps) {
      socket.write(chunk);
      for (let wait = 0; wait < 250 && !until(answer); wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    socket.destroy();
    return answer;
  };

  it("gives every request head Chromium's own address as its Host and forwards bodies", async () => {
    const { port, target, received } = await start();

    const answer = await exchange(port, [
      ["GET /json/version HTTP/1.1\r\nHost: abc-9222.proxy.example\r\nAccept: */*\r\n\r\n", (text) => text.split("OK").length > 1],
      ["POST /json/new HTTP/1.1\r\nhost: other.example\r\nContent-Length: 5\r\n\r\nhello", (text) => text.split("OK").length > 2],
    ]);

    expect(answer.split("HTTP/1.1 200 OK")).toHaveLength(3);
    expect(received()).toBe(
      `GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\nAccept: */*\r\n\r\n` +
      `POST /json/new HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\nContent-Length: 5\r\n\r\nhello`,
    );
  });

  it("only copies bytes after a WebSocket upgrade", async () => {
    const { port, target, received } = await start();

    const answer = await exchange(port, [
      ["GET /devtools/browser/id HTTP/1.1\r\nHost: abc-9222.proxy.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n", (text) => text.includes("101")],
      ["frame with Host: evil.example\r\n\r\n", (text) => text.includes("evil.example")],
    ]);

    expect(answer).toContain("HTTP/1.1 101 Switching Protocols");
    expect(answer).toContain("frame with Host: evil.example\r\n\r\n");
    expect(received()).toBe(
      `GET /devtools/browser/id HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n` +
      "frame with Host: evil.example\r\n\r\n",
    );
  });
});
