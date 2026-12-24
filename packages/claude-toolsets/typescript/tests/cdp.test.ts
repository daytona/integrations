import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DaytonaBrowser } from "../src/browser.js";
import { CdpRefusedError, CdpRelay, MAX_VERSION, debuggerPath, readVersion, signedOrigin } from "../src/cdp.js";
import { mockSandbox } from "./helpers.js";

vi.mock("../src/chromium.js", async (original) => {
  const actual = await original<typeof import("../src/chromium.js")>();
  return { ...actual, launch: vi.fn(async () => 9222) };
});

const BROWSER_PATH = "/devtools/browser/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";

type Upgrade = { readonly url: string | undefined; readonly host: string | undefined };
type Peer = {
  readonly server: Server;
  readonly port: number;
  /** Every request that reached this server, plain and upgrade alike. */
  readonly requests: string[];
  readonly upgrades: Upgrade[];
};

const servers: Server[] = [];
/** Upgraded sockets are detached from their server, so they are closed on their own. */
const upgraded: Socket[] = [];
afterEach(async () => {
  for (const socket of upgraded.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); })));
});

/**
 * A stand-in for the signed preview host: `/json/version` answers with `version`, and an upgrade is
 * answered by `upgrade`. A server that only counts what reaches it is the same thing with neither.
 */
const peer = async (
  version?: (response: ServerResponse) => void,
  upgrade?: (request: IncomingMessage, socket: Socket) => void,
  tls?: { readonly key: Buffer; readonly cert: Buffer },
): Promise<Peer> => {
  const requests: string[] = []; const upgrades: Upgrade[] = [];
  const serve = (request: IncomingMessage, response: ServerResponse): void => {
    requests.push(request.url ?? "");
    if (version !== undefined && request.url === "/json/version") { version(response); return; }
    response.writeHead(404).end();
  };
  const server = tls === undefined ? createServer(serve) : createSecureServer(tls, serve);
  server.on("upgrade", (request: IncomingMessage, socket: Socket) => {
    upgraded.push(socket);
    requests.push(request.url ?? ""); upgrades.push({ url: request.url, host: request.headers.host });
    if (upgrade === undefined) { socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"); return; }
    upgrade(request, socket);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  servers.push(server);
  return { server, port: (server.address() as AddressInfo).port, requests, upgrades };
};

const answer = (webSocketDebuggerUrl: unknown) => (response: ServerResponse): void => {
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ webSocketDebuggerUrl }));
};
const redirect = (status: number, location: string) => (_request: IncomingMessage, socket: Socket): void => {
  socket.end(`HTTP/1.1 ${status} Moved\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`);
};
/** Completes the handshake and sends one text frame, which is all a client needs to prove the pipe. */
const accept = (request: IncomingMessage, socket: Socket): void => {
  const key = String(request.headers["sec-websocket-key"]);
  const digest = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${digest}\r\n\r\n`);
  socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from("hello")]));
};

const origin = (port: number) => signedOrigin(`http://127.0.0.1:${port}`);

type Certificate = { readonly key: Buffer; readonly cert: Buffer };
/** A throwaway self-signed certificate for `localhost`, made for this run and never committed; the TLS tests skip without `openssl`. */
const certificate = ((): Certificate | undefined => {
  const folder = mkdtempSync(join(tmpdir(), "cdp-tls-"));
  try {
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", join(folder, "key.pem"),
      "-out", join(folder, "cert.pem"), "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    ], { stdio: "ignore" });
    return { key: readFileSync(join(folder, "key.pem")), cert: readFileSync(join(folder, "cert.pem")) };
  } catch { return undefined; }
})();
const withTls = (): Certificate => {
  if (certificate === undefined) throw new Error("openssl is needed to make a test certificate");
  return certificate;
};

/** Opens a raw WebSocket through `url`; resolves with the first message, or `undefined` if it failed. */
const firstMessage = (url: string) => new Promise<string | undefined>((resolve) => {
  const socket = new WebSocket(url);
  socket.addEventListener("message", (event) => { socket.close(); resolve(String(event.data)); });
  socket.addEventListener("error", () => { resolve(undefined); });
});
const elsewhere = (port: number): string => `ws://127.0.0.1:${port}${BROWSER_PATH}`;

describe("debuggerPath", () => {
  it.each([
    `ws://localhost:9222${BROWSER_PATH}`,
    `ws://127.0.0.1:41234${BROWSER_PATH}`,
    `ws://[::1]:9222${BROWSER_PATH}`,
    `ws://localhost${BROWSER_PATH}`,
    `wss://localhost:9222${BROWSER_PATH}`,
  ])("keeps only the path of what Chromium writes: %s", (url) => { expect(debuggerPath(url)).toBe(BROWSER_PATH); });

  it.each([
    ["an opaque path", `ws:${BROWSER_PATH.slice(1)}`],
    ["an opaque path under another scheme", `devtools:${BROWSER_PATH}`],
    ["a scheme-relative URL", `//localhost:9222${BROWSER_PATH}`],
    ["a bare path", BROWSER_PATH],
    ["userinfo", `ws://user@localhost:9222${BROWSER_PATH}`],
    ["empty userinfo", `ws://@localhost:9222${BROWSER_PATH}`],
    ["userinfo with a password", `ws://user:secret@127.0.0.1:9222${BROWSER_PATH}`],
    ["another host by name", `ws://browser.test:9222${BROWSER_PATH}`],
    ["another host by address", `ws://192.0.2.10:9222${BROWSER_PATH}`],
    ["a loopback name with a suffix", `ws://localhost.test:9222${BROWSER_PATH}`],
    ["another scheme", `http://localhost:9222${BROWSER_PATH}`],
    ["a port that is not a number", `ws://localhost:x${BROWSER_PATH}`],
    ["another path", "ws://localhost:9222/json/version"],
    ["a path that climbs out", "ws://localhost:9222/devtools/browser/../../json"],
    ["a query", `ws://localhost:9222${BROWSER_PATH}?next=1`],
    ["a fragment", `ws://localhost:9222${BROWSER_PATH}#top`],
    ["a backslash", `ws://localhost:9222\\devtools\\browser\\id`],
    ["trailing whitespace", `ws://localhost:9222${BROWSER_PATH}\n`],
    ["a non-string", 42],
    ["nothing", undefined],
  ])("refuses %s", (_case, url) => { expect(() => debuggerPath(url)).toThrow(CdpRefusedError); });
});

describe("signedOrigin", () => {
  it("is the scheme, host and port of the signed URL", () => {
    expect(signedOrigin("https://9222-token.proxy.test")).toEqual({ secure: true, host: "9222-token.proxy.test", port: 443, hostHeader: "9222-token.proxy.test" });
    expect(signedOrigin("https://9222-token.proxy.test:8443/path")).toEqual({ secure: true, host: "9222-token.proxy.test", port: 8443, hostHeader: "9222-token.proxy.test:8443" });
    expect(signedOrigin("http://[::1]:4000")).toEqual({ secure: false, host: "::1", port: 4000, hostHeader: "[::1]:4000" });
  });
  it.each(["ftp://proxy.test", "https://user@proxy.test", "https://user:pass@proxy.test"])("refuses %s", (url) => {
    expect(() => signedOrigin(url)).toThrow(CdpRefusedError);
  });
});

describe("Playwright on its own", () => {
  // Why the relay exists: if this ever stops holding, the relay is still correct, merely redundant.
  it("follows one redirect on the WebSocket upgrade to another host", async () => {
    const target = await peer();
    const sandbox = await peer(undefined, redirect(302, elsewhere(target.port)));
    await expect(chromium.connectOverCDP(`ws://127.0.0.1:${sandbox.port}${BROWSER_PATH}`, { timeout: 5_000 })).rejects.toThrow();
    expect(target.upgrades).toHaveLength(1);
  });
});

describe("readVersion", () => {
  it.each([["trickling", true], ["stalled", false]])("requires the whole answer within the timeout when it is %s", async (_case, trickle) => {
    const sandbox = await peer((response) => {
      response.writeHead(200, { "content-length": "1000" });
      response.flushHeaders();
      const timer = setInterval(() => { if (trickle) response.write(" "); }, 100);
      response.on("close", () => { clearInterval(timer); });
    });
    const started = performance.now();
    await expect(readVersion(`http://127.0.0.1:${sandbox.port}`, 1_000)).rejects.toThrow("Chromium's version endpoint did not answer within 1 seconds");
    expect(performance.now() - started).toBeLessThan(2_500);
  });
});

describe("CdpRelay", () => {
  it("re-sends the upgrade to the signed origin with its Host and the validated path, then pipes", async () => {
    const sandbox = await peer(undefined, accept);
    const relay = await CdpRelay.open(origin(sandbox.port), BROWSER_PATH, 5_000);
    const socket = new WebSocket(relay.endpoint);
    const message = await new Promise<string>((resolve, reject) => {
      socket.addEventListener("message", (event) => { resolve(String(event.data)); });
      socket.addEventListener("error", () => { reject(new Error("the relayed socket failed")); });
    });
    expect(message).toBe("hello");
    expect(sandbox.upgrades).toEqual([{ url: BROWSER_PATH, host: `127.0.0.1:${sandbox.port}` }]);
    expect(relay.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/u);
    socket.close(); relay.close();
  });

  it.each([301, 302, 307, 308])("fails Playwright's connect on a %i at the upgrade, and nothing reaches the Location", async (status) => {
    const target = await peer();
    const sandbox = await peer(undefined, redirect(status, elsewhere(target.port)));
    const relay = await CdpRelay.open(origin(sandbox.port), BROWSER_PATH, 5_000);
    await expect(chromium.connectOverCDP(relay.endpoint, { timeout: 5_000 })).rejects.toThrow(/502/u);
    expect(sandbox.upgrades).toHaveLength(1);
    expect(target.requests).toEqual([]);
    expect(relay.refused).toBe(`the debugging port answered the WebSocket upgrade with HTTP ${status}, not 101`);
    relay.close();
  });

  it.skipIf(certificate === undefined)("speaks TLS to a secure origin and pipes the upgrade", async () => {
    const tls = withTls();
    const sandbox = await peer(undefined, accept, tls);
    const relay = await CdpRelay.open(signedOrigin(`https://localhost:${sandbox.port}`), BROWSER_PATH, 5_000, tls.cert);
    expect(await firstMessage(relay.endpoint)).toBe("hello");
    expect(sandbox.upgrades).toEqual([{ url: BROWSER_PATH, host: `localhost:${sandbox.port}` }]);
    relay.close();
  });

  it.skipIf(certificate === undefined)("fails the connect on a certificate it does not trust, and says so", async () => {
    const sandbox = await peer(undefined, accept, withTls());
    const relay = await CdpRelay.open(signedOrigin(`https://localhost:${sandbox.port}`), BROWSER_PATH, 5_000);
    await expect(chromium.connectOverCDP(relay.endpoint, { timeout: 5_000 })).rejects.toThrow(/502/u);
    expect(sandbox.upgrades).toEqual([]);
    expect(relay.refused).toBe("the TLS handshake with the signed preview host failed");
    relay.close();
  });

  it("names a refused dial without the host", async () => {
    const closed = await peer();
    const { port } = closed;
    await new Promise<void>((resolve) => { closed.server.close(() => { resolve(); }); });
    const relay = await CdpRelay.open(origin(port), BROWSER_PATH, 5_000);
    expect(await firstMessage(relay.endpoint)).toBeUndefined();
    expect(relay.refused).toBe("the signed preview host refused the connection");
    relay.close();
  });

  it("serves only its own path, and only once", async () => {
    const sandbox = await peer(undefined, accept);
    const relay = await CdpRelay.open(origin(sandbox.port), BROWSER_PATH, 5_000);
    const opened = (url: string) => new Promise<boolean>((resolve) => {
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => { socket.close(); resolve(true); });
      socket.addEventListener("error", () => { resolve(false); });
    });
    const { port } = new URL(relay.endpoint);
    expect(await opened(`ws://127.0.0.1:${port}/another-path`)).toBe(false);
    expect(sandbox.upgrades).toEqual([]);
    expect(await opened(relay.endpoint)).toBe(true);
    expect(await opened(relay.endpoint)).toBe(false);
    expect(sandbox.upgrades).toHaveLength(1);
    relay.close();
  });
});

describe("DaytonaBrowser connects only to the signed origin", () => {
  const create = async (sandboxPeer: Peer) => {
    const sandbox = mockSandbox();
    sandbox.raw.ports.signedPreviewLink.mockResolvedValue({ token: "signed-token", expiresAt: "2026-12-24T00:02:00Z", url: `http://127.0.0.1:${sandboxPeer.port}` });
    return DaytonaBrowser.create({ sandbox: sandbox.sandbox, urlPolicy: null });
  };

  it.each([
    ["an opaque path", `ws:${BROWSER_PATH.slice(1)}`],
    ["userinfo", `ws://user@localhost:9222${BROWSER_PATH}`],
    ["another host", `ws://192.0.2.10:9222${BROWSER_PATH}`],
  ])("refuses a debugger URL with %s before any connection", async (_case, url) => {
    const sandbox = await peer(answer(url), accept);
    await expect(create(sandbox)).rejects.toThrow("could not connect to Chromium in the sandbox over CDP: Chromium's version endpoint named a debugger URL the driver does not connect to");
    expect(sandbox.requests).toEqual(["/json/version"]);
  });

  it("never dials the host or port the version answer names", async () => {
    const target = await peer();
    const sandbox = await peer(answer(elsewhere(target.port)), redirect(302, elsewhere(target.port)));
    await expect(create(sandbox)).rejects.toThrow(/HTTP 302, not 101/u);
    expect(sandbox.upgrades).toEqual([{ url: BROWSER_PATH, host: `127.0.0.1:${sandbox.port}` }]);
    expect(target.requests).toEqual([]);
  });

  it.each([301, 302, 307, 308])("fails the connect on a %i at the version fetch", async (status) => {
    const target = await peer(answer(`ws://localhost:9222${BROWSER_PATH}`), accept);
    const sandbox = await peer((response) => { response.writeHead(status, { location: `http://127.0.0.1:${target.port}/json/version` }).end(); });
    await expect(create(sandbox)).rejects.toThrow("could not connect to Chromium in the sandbox over CDP");
    expect(target.requests).toEqual([]);
  });

  it.each([301, 302, 307, 308])("fails the connect on a %i at the upgrade", async (status) => {
    const target = await peer();
    const sandbox = await peer(answer(`ws://localhost:9222${BROWSER_PATH}`), redirect(status, elsewhere(target.port)));
    await expect(create(sandbox)).rejects.toThrow(`could not connect to Chromium in the sandbox over CDP: the debugging port answered the WebSocket upgrade with HTTP ${status}, not 101`);
    expect(target.requests).toEqual([]);
  });

  it("fails the connect on a version answer larger than it reads", async () => {
    const sandbox = await peer((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.on("error", () => { /* the driver stopped reading */ });
      response.end(`{${" ".repeat(MAX_VERSION * 4)}}`);
    }, accept);
    await expect(create(sandbox)).rejects.toThrow("could not connect to Chromium in the sandbox over CDP: Chromium's version endpoint answered with more than 64 KiB");
    expect(sandbox.upgrades).toEqual([]);
  });

  it("fails the connect on any other answer from the version endpoint", async () => {
    const sandbox = await peer((response) => { response.writeHead(204).end(); });
    await expect(create(sandbox)).rejects.toThrow("Chromium's version endpoint answered HTTP 204");
  });
});
