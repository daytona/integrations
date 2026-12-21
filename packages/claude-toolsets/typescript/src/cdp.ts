/**
 * Where the CDP connection goes, decided by the signed preview URL alone.
 *
 * Chromium's `/json/version` answer is the sandbox's to write, so nothing in it may choose where the
 * driver connects. Its `webSocketDebuggerUrl` is accepted only in the exact shape Chromium writes
 * behind the Daytona preview proxy — a loopback host and a `/devtools/browser/<id>` path — and only
 * that path is kept. The scheme, host and port always come from the signed preview URL.
 *
 * Playwright's `connectOverCDP` follows one redirect on the WebSocket upgrade to wherever the
 * `Location` header points, and has no option to stop it. So Playwright is never pointed at the
 * sandbox: it connects to a single-use relay on loopback in this process, and the relay dials the
 * signed origin itself. Any answer to the upgrade other than `101 Switching Protocols` fails the
 * connection there, before Playwright could see a `Location`; after a `101` the relay only copies
 * bytes in both directions.
 */
import { randomBytes } from "node:crypto";
import { createServer, isIP, connect as tcpConnect, type AddressInfo, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

import { debug, errorName } from "./logging.js";

/** The connection was refused before or during the upgrade; the message names why, and carries no URL. */
export class CdpRefusedError extends Error { override readonly name = "CdpRefusedError"; }

export type CdpOrigin = {
  readonly secure: boolean;
  /** The host to dial, without IPv6 brackets. */
  readonly host: string;
  readonly port: number;
  /** The `Host` header for the upgrade: host and port as the signed URL spells them. */
  readonly hostHeader: string;
};

const DEBUGGER_URL = /^wss?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(\/devtools\/browser\/[A-Za-z0-9-]{1,128})$/u;
const MAX_HEAD = 64 * 1024;
const HEAD_END = "\r\n\r\n";
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})(?: |$)/u;
const BAD_GATEWAY = "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const NOT_FOUND = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

/** The scheme, host and port of the signed preview URL: the only place the CDP connection may go. */
export const signedOrigin = (signedUrl: string): CdpOrigin => {
  const url = new URL(signedUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new CdpRefusedError("the signed preview URL is not an http(s) URL");
  if (url.username !== "" || url.password !== "") throw new CdpRefusedError("the signed preview URL carries credentials");
  const secure = url.protocol === "https:";
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  return { secure, host, port: url.port === "" ? (secure ? 443 : 80) : Number(url.port), hostHeader: url.host };
};

/**
 * The browser-target path out of Chromium's `webSocketDebuggerUrl`, refusing anything Chromium
 * would not have written: another scheme, credentials, a host other than loopback, a port that is
 * not a number, or a path other than `/devtools/browser/<id>` (an opaque one included), a query or
 * a fragment. Matched on the whole string, so no URL parser gets to interpret it first.
 */
export const debuggerPath = (answer: unknown): string => {
  const path = typeof answer === "string" ? DEBUGGER_URL.exec(answer)?.[1] : undefined;
  if (path === undefined) throw new CdpRefusedError("Chromium's version endpoint named a debugger URL the driver does not connect to");
  return path;
};

type Head = { readonly head: string; readonly rest: Buffer };

/** One HTTP message head off `socket`, and whatever arrived after it, without consuming more. */
const readHead = (socket: Socket, timeoutMs: number): Promise<Head> => new Promise((resolve, reject) => {
  let buffered = Buffer.alloc(0);
  const finish = (error: Error | undefined, head?: Head): void => {
    clearTimeout(timer);
    socket.off("data", onData); socket.off("end", onEnd); socket.off("error", finish);
    socket.pause();
    if (error !== undefined) reject(error); else if (head !== undefined) resolve(head);
  };
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf(HEAD_END, 0, "latin1");
    if (end >= 0) finish(undefined, { head: buffered.subarray(0, end).toString("latin1"), rest: buffered.subarray(end + HEAD_END.length) });
    else if (buffered.length > MAX_HEAD) finish(new CdpRefusedError("an HTTP head was too large"));
  };
  const onEnd = (): void => { finish(new CdpRefusedError("the connection closed during the upgrade")); };
  const timer = setTimeout(() => { finish(new CdpRefusedError("the upgrade timed out")); }, timeoutMs);
  socket.on("data", onData); socket.once("end", onEnd); socket.once("error", finish);
});

/**
 * A single-use WebSocket relay on loopback to the CDP endpoint at the signed origin.
 *
 * It serves one upgrade, on a random path, and stops listening as soon as that arrives, so no other
 * local process gets a second connection through it. The upgrade is re-sent to the signed origin
 * with the `Host` header of the signed URL and the validated path; the rest of Playwright's handshake
 * headers go through unchanged, so the WebSocket key, version and extensions are negotiated end to
 * end. Bytes after the `101` are never parsed.
 */
export class CdpRelay {
  /** Why the upgrade was refused, when it was; carries a status code at most, never a URL. */
  refused: string | undefined;
  private readonly sockets = new Set<Socket>();
  private used = false;
  private port = 0;

  private constructor(
    private readonly server: Server,
    private readonly secret: string,
    private readonly origin: CdpOrigin,
    private readonly path: string,
    private readonly timeoutMs: number,
  ) {}

  /** Where Playwright connects: loopback, a port the kernel picked, and the relay's random path. */
  get endpoint(): string { return `ws://127.0.0.1:${this.port}/${this.secret}`; }

  static async open(origin: CdpOrigin, path: string, timeoutMs: number): Promise<CdpRelay> {
    const server = createServer();
    const relay = new CdpRelay(server, randomBytes(16).toString("hex"), origin, path, timeoutMs);
    server.on("connection", (socket) => { void relay.serve(socket); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    relay.port = (server.address() as AddressInfo).port;
    return relay;
  }

  close(): void {
    this.server.close();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket);
    socket.once("close", () => { this.sockets.delete(socket); });
    socket.on("error", (error) => { debug(`CDP relay socket failed: ${errorName(error)}`); });
    return socket;
  }

  private async serve(client: Socket): Promise<void> {
    this.track(client);
    let upstream: Socket | undefined;
    try {
      const request = await readHead(client, this.timeoutMs);
      const [requestLine, ...headers] = request.head.split("\r\n");
      if (this.used || requestLine !== `GET /${this.secret} HTTP/1.1`) { client.end(NOT_FOUND); return; }
      this.used = true;
      this.server.close();
      upstream = this.track(await this.dial());
      upstream.write([
        `GET ${this.path} HTTP/1.1`,
        `Host: ${this.origin.hostHeader}`,
        ...headers.filter((line) => !/^host\s*:/iu.test(line)),
        "", "",
      ].join("\r\n"), "latin1");
      if (request.rest.length > 0) upstream.write(request.rest);
      const answer = await readHead(upstream, this.timeoutMs);
      const status = STATUS_LINE.exec(answer.head)?.[1];
      if (status !== "101") {
        this.refused = `the debugging port answered the WebSocket upgrade with HTTP ${status ?? "(no status)"}, not 101`;
        debug(`CDP relay refused the upgrade: ${this.refused}`);
        upstream.destroy();
        client.end(BAD_GATEWAY);
        return;
      }
      client.write(`${answer.head}${HEAD_END}`, "latin1");
      if (answer.rest.length > 0) client.write(answer.rest);
      const peer = upstream;
      client.once("close", () => { peer.destroy(); });
      peer.once("close", () => { client.destroy(); });
      peer.pipe(client);
      client.pipe(peer);
    } catch (error: unknown) {
      if (error instanceof CdpRefusedError) this.refused ??= error.message;
      debug(`CDP relay failed: ${errorName(error)}`);
      upstream?.destroy();
      if (!client.destroyed) client.end(BAD_GATEWAY);
    }
  }

  private dial(): Promise<Socket> {
    const { secure, host, port } = this.origin;
    return new Promise((resolve, reject) => {
      const socket = secure
        ? tlsConnect({ host, port, ...(isIP(host) === 0 ? { servername: host } : {}), ALPNProtocols: ["http/1.1"] }, () => { settle(); })
        : tcpConnect({ host, port }, () => { settle(); });
      const timer = setTimeout(() => { socket.destroy(new CdpRefusedError("the signed preview host did not answer in time")); }, this.timeoutMs);
      const settle = (): void => { clearTimeout(timer); socket.off("error", fail); resolve(socket); };
      const fail = (error: Error): void => { clearTimeout(timer); reject(error); };
      socket.once("error", fail);
    });
  }
}
