import { randomBytes } from "node:crypto";

import type { Sandbox } from "@daytona/sdk/v2";

export const ACTIVE_PORT_FILE = "DevToolsActivePort" as const;
export const RELAY_PORT_FILE = "cdp-relay-port" as const;
export const START_TIMEOUT = 30 as const;
export const POLL = 0.5 as const;

/** The part of a v2 sandbox the launcher uses, bound to the SDK's own signatures. */
export type ChromiumSandbox = {
  readonly exec: Sandbox["exec"];
  readonly process: Pick<Sandbox["process"], "start">;
};

export type ChromiumPaths = {
  /** The process tag Chromium runs under, so a borrowed sandbox's Chromium can be killed by it. */
  readonly tag: string;
  readonly profile: string;
  readonly downloadDir: string;
};

export type ChromiumLaunchOptions = {
  readonly chromium: string;
  readonly headless: boolean;
  readonly tag: string;
  readonly profile: string;
  readonly downloadDir: string;
  readonly viewport: readonly [number, number];
};

export class ChromiumLaunchError extends Error {
  readonly name = "ChromiumLaunchError";

  constructor(readonly profile: string) {
    super(`Chromium did not start in the sandbox; see ${profile}/chromium.log there`);
  }
}

/**
 * A TCP relay in front of Chromium's debugging port, run in the sandbox next to it.
 *
 * Chromium listens on loopback only (headless Chromium ignores `--remote-debugging-address`), and
 * the v2 preview proxy reaches the sandbox on its network address, so a loopback-only port answers
 * the proxy with 502. The relay listens on every address, on a free port it writes to its port
 * file, and dials Chromium on loopback. Chromium also refuses a request whose `Host` is not an IP
 * address or `localhost`, and the proxy sends the preview host, so the relay gives each request
 * head Chromium's own address as its `Host`; after a WebSocket upgrade it only copies bytes. The
 * port is reachable from outside only through the signed preview URL.
 */
export const RELAY = String.raw`import asyncio, os, sys
TARGET = int(sys.argv[1])
HOST = b"Host: 127.0.0.1:%d\r\n" % TARGET
async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except OSError:
        pass
    finally:
        writer.close()
async def requests(reader, writer):
    # Chromium serves its debugging port only to a Host that is an IP address or localhost, and the
    # preview proxy sends its own, so each request head gets Chromium's own address as its Host.
    try:
        while True:
            head = await reader.readuntil(b"\r\n\r\n")
            lines = head[:-2].split(b"\r\n")
            kept = [line for line in lines[1:-1] if not line.lower().startswith(b"host:")]
            writer.write(lines[0] + b"\r\n" + HOST + b"".join(line + b"\r\n" for line in kept) + b"\r\n")
            names = {line.split(b":", 1)[0].strip().lower(): line.split(b":", 1)[1].strip() for line in kept if b":" in line}
            if b"upgrade" in names or b"transfer-encoding" in names:
                break
            length = int(names.get(b"content-length", b"0") or b"0")
            if length:
                writer.write(await reader.readexactly(length))
            await writer.drain()
    except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ValueError, OSError):
        writer.close()
        return
    await pipe(reader, writer)
async def handle(reader, writer):
    try:
        upstream_reader, upstream_writer = await asyncio.open_connection("127.0.0.1", TARGET)
    except OSError:
        writer.close()
        return
    await asyncio.gather(requests(reader, upstream_writer), pipe(upstream_reader, writer))
async def main():
    server = await asyncio.start_server(handle, "0.0.0.0", 0)
    port = server.sockets[0].getsockname()[1]
    with open(sys.argv[2] + ".tmp", "w") as out:
        out.write("%d\n" % port)
    os.replace(sys.argv[2] + ".tmp", sys.argv[2])
    await server.serve_forever()
asyncio.run(main())
`;

export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

export const createChromiumPaths = (): ChromiumPaths => {
  const id = randomBytes(4).toString("hex");
  const prefix = `/tmp/daytona-claude-toolsets-ts-${id}`;
  return {
    tag: `daytona-claude-toolsets-ts-${id}`,
    profile: `${prefix}-profile`,
    downloadDir: `${prefix}-downloads`,
  };
};

const activePortPath = (profile: string): string => `${profile}/${ACTIVE_PORT_FILE}`;
const relayPortPath = (profile: string): string => `${profile}/${RELAY_PORT_FILE}`;

export const boundPort = async (
  sandbox: ChromiumSandbox,
  active: string,
): Promise<number | undefined> => {
  const response = await sandbox.exec(`head -n 1 -- ${shellQuote(active)} 2>/dev/null`);
  const line = response.stdout.split(/\r?\n/u)[0]?.trim();
  if (response.exitCode !== 0 || line === undefined || !/^\d+$/u.test(line)) {
    return undefined;
  }

  const port = Number(line);
  if (!Number.isSafeInteger(port)) {
    return undefined;
  }

  const probe =
    "command -v curl >/dev/null 2>&1 || exit 0; " +
    `curl -sf -o /dev/null http://127.0.0.1:${port}/json/version`;
  return (await sandbox.exec(probe)).exitCode === 0 ? port : undefined;
};

/**
 * The X display of the sandbox's desktop. `exec` does not set `DISPLAY`, and the desktop add-on does
 * not run on `:0`, so it is read from the X server's socket: the lowest-numbered one in `/tmp/.X11-unix`.
 */
export const desktopDisplay = async (sandbox: ChromiumSandbox): Promise<string> => {
  const listing = await sandbox.exec("ls /tmp/.X11-unix 2>/dev/null");
  const numbers = listing.stdout
    .split(/\s+/u)
    .map((name) => /^X(\d{1,5})$/u.exec(name)?.[1])
    .filter((number): number is string => number !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  return `:${numbers[0] ?? 0}`;
};

const launchCommand = (
  chromium: string,
  headless: boolean,
  profile: string,
  viewport: readonly [number, number],
  display: string | undefined,
): string => {
  const [width, height] = viewport;
  const flags: readonly string[] = [
    ...(headless ? ["--headless=new"] : []),
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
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
    // Chromium's own sandbox cannot start as root, and as a regular user it needs user
    // namespaces that Daytona sandboxes don't let it create; the Daytona sandbox is the
    // isolation either way.
    "--no-sandbox",
    "about:blank",
  ];
  const env = [
    `HOME=${profile}`,
    "PATH=/usr/local/bin:/usr/bin:/bin",
    "LANG=C.UTF-8",
    ...(display === undefined ? [] : [`DISPLAY=${display}`]),
  ];
  return `env -i ${env.map(shellQuote).join(" ")} ${shellQuote(chromium)} ${flags.map(shellQuote).join(" ")} >${shellQuote(`${profile}/chromium.log`)} 2>&1`;
};

export const launch = async (
  sandbox: ChromiumSandbox,
  options: ChromiumLaunchOptions,
): Promise<number> => {
  const active = activePortPath(options.profile);
  const directories = [options.profile, options.downloadDir].map(shellQuote).join(" ");
  await sandbox.exec(`mkdir -p -m 700 ${directories} && rm -f -- ${shellQuote(active)}`);

  const command = launchCommand(
    options.chromium,
    options.headless,
    options.profile,
    options.viewport,
    options.headless ? undefined : await desktopDisplay(sandbox),
  );
  await sandbox.process.start(command, { tag: options.tag });

  // performance.now() is monotonic; a wall-clock jump must not cut the launch wait short
  // or stretch it (the Python original uses time.monotonic() here for the same reason).
  const port = await waitForPort(sandbox, active, performance.now() + START_TIMEOUT * 1000, options.profile);
  const relayPort = relayPortPath(options.profile);
  await sandbox.process.start(
    `python3 -c ${shellQuote(RELAY)} ${port} ${shellQuote(relayPort)} >${shellQuote(`${options.profile}/cdp-relay.log`)} 2>&1`,
    { tag: options.tag },
  );
  // The relay gets a wait of its own: a Chromium that took most of its time must not leave the
  // relay too little to start in.
  return waitForPort(sandbox, relayPort, performance.now() + START_TIMEOUT * 1000, options.profile);
};

const waitForPort = async (
  sandbox: ChromiumSandbox,
  file: string,
  deadline: number,
  profile: string,
): Promise<number> => {
  while (true) {
    const port = await boundPort(sandbox, file);
    if (port !== undefined) {
      return port;
    }
    if (performance.now() > deadline) {
      throw new ChromiumLaunchError(profile);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, POLL * 1000);
    });
  }
};
