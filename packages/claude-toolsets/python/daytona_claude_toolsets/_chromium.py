"""Starting Chromium inside a Daytona sandbox, and the relay in front of its debugging port.

Everything here talks to the sandbox and to the processes in it; nothing touches Playwright, the
driver or its tabs, so `browser.py` hands it a sandbox and a profile and gets back a port.
"""

from __future__ import annotations

import shlex
import time
from typing import Optional

from daytona.v2 import Sandbox

ACTIVE_PORT_FILE = "DevToolsActivePort"
"""Chromium writes the debugging port it bound into this file in its user-data-dir."""
START_TIMEOUT = 30.0
"""Seconds Chromium gets to come up and answer on its debugging port."""
POLL = 0.5
RELAY_PORT_FILE = "cdp-relay-port"
"""The relay writes the port it bound into this file in the profile directory."""

RELAY = r"""import asyncio, os, sys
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
"""
"""A TCP relay in front of Chromium's debugging port, run in the sandbox next to it.

Chromium listens on loopback only (headless Chromium ignores `--remote-debugging-address`), and
the v2 preview proxy reaches the sandbox on its network address, so a loopback-only port answers
the proxy with 502. The relay listens on every address, on a free port it writes to its port file,
and dials Chromium on loopback. Chromium also refuses a request whose `Host` is not an IP address
or `localhost`, and the proxy sends the preview host, so the relay gives each request head
Chromium's own address as its `Host`; after a WebSocket upgrade it only copies bytes. The port is
reachable from outside only through the signed preview URL. The same script, byte for byte, as
`RELAY` in the TypeScript package's `src/chromium.ts`."""


def launch(
    sandbox: Sandbox,
    *,
    chromium: str,
    headless: bool,
    tag: str,
    profile: str,
    download_dir: str,
    viewport: tuple[int, int],
) -> int:
    """Start Chromium in `sandbox` with a fresh profile and a scrubbed environment, then the relay in
    front of its debugging port (see `RELAY`), and return the relay's port: the one a preview URL
    can reach.

    The browser runs as a detached process (`process.start`), not `exec`, which would block for as
    long as the browser lives. It carries `tag`, so `process.kill_all(tag=...)` stops it and every
    process it started.

    Headful, it opens on the desktop's X display: the desktop is a platform add-on whose display
    is not `:0`, so its number is read from the X socket directory.
    """
    width, height = viewport
    flags = [
        *(["--headless=new"] if headless else []),
        # Port 0: the kernel picks one that is free, so a sandbox that already runs a browser of
        # its own cannot be collided with, and Chromium reports its choice in DevToolsActivePort.
        "--remote-debugging-port=0",
        f"--user-data-dir={profile}",
        f"--window-size={width},{height}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-extensions",
        "--disable-sync",
        "--password-store=basic",
        "--enable-features=LocalNetworkAccessChecks",
        # Pages restored from the back-forward cache fire no load events to wait for.
        "--disable-features=BackForwardCache",
        # Chromium's own sandbox cannot start as root, and as a regular user it needs user
        # namespaces that Daytona sandboxes don't let it create; the Daytona sandbox is the
        # isolation either way.
        "--no-sandbox",
        "about:blank",
    ]
    env = ["HOME=" + profile, "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8"]
    display = ""
    if not headless:
        display = (
            "d=$(ls /tmp/.X11-unix 2>/dev/null | sed -n 's/^X\\([0-9][0-9]*\\)$/\\1/p' "
            "| sort -n | head -n 1); "
        )
        env.append("DISPLAY=:${d:-0}")
    dirs = " ".join(shlex.quote(d) for d in (profile, download_dir))
    active = shlex.quote(f"{profile}/{ACTIVE_PORT_FILE}")
    relay = shlex.quote(f"{profile}/{RELAY_PORT_FILE}")
    sandbox.exec(f"mkdir -p -m 700 {dirs} && rm -f -- {active} {relay}", timeout=60)
    variables = " ".join(e if e.startswith("DISPLAY=") else shlex.quote(e) for e in env)
    command = (
        f"{display}exec env -i {variables} {shlex.quote(chromium)} "
        f"{' '.join(shlex.quote(f) for f in flags)} >{shlex.quote(profile)}/chromium.log 2>&1"
    )
    sandbox.process.start(command, tag=tag)
    deadline = time.monotonic() + START_TIMEOUT
    port = wait_for_port(sandbox, active, deadline, profile)
    sandbox.process.start(
        f"python3 -c {shlex.quote(RELAY)} {port} {relay} "
        f">{shlex.quote(profile)}/cdp-relay.log 2>&1",
        tag=tag,
    )
    # A deadline of its own: a Chromium that came up late must not leave the relay no time.
    return wait_for_port(sandbox, relay, time.monotonic() + START_TIMEOUT, profile)


def wait_for_port(sandbox: Sandbox, file: str, deadline: float, profile: str) -> int:
    """The port named in `file` (shell-quoted) once it answers, polling until `deadline`."""
    while True:
        port = bound_port(sandbox, file)
        if port is not None:
            return port
        if time.monotonic() > deadline:
            raise RuntimeError(
                f"Chromium did not start in the sandbox; see {profile}/chromium.log there"
            )
        time.sleep(POLL)


def bound_port(sandbox: Sandbox, active: str) -> Optional[int]:
    """The debugging port Chromium bound, once it answers there, or `None` while it is starting.

    Chromium writes the port it chose, with the browser's websocket path, into
    `DevToolsActivePort` in its user-data-dir, and only once the DevTools HTTP server is
    listening on it. That directory is the driver's own fresh profile, so reading the port back
    from it is what proves the endpoint answering belongs to the Chromium this launch started —
    on a borrowed sandbox another browser may already be listening, and probing a port the driver
    merely guessed would otherwise hand the model someone else's pages.

    The file is therefore the readiness signal on its own. Where the sandbox has `curl`, the
    endpoint is asked as well, which catches a browser that wrote the file and then died. Where
    it does not, the file stands alone rather than the launch failing on a binary the package
    never asked for: the borrowed-sandbox contract is Chromium and `python3` on `PATH`, nothing
    more, and the driver's own `GET /json/version` over the preview URL is what reports a dead
    endpoint. The relay's port file is read the same way.

    Args:
        active: The shell-quoted path of the profile's `DevToolsActivePort`.
    """
    read = sandbox.exec(f"head -n 1 -- {active} 2>/dev/null", timeout=60)
    line = (read.stdout or "").partition("\n")[0].strip()
    if read.exit_code != 0 or not line.isdigit():
        return None
    port = int(line)
    probe = (
        "command -v curl >/dev/null 2>&1 || exit 0; "
        f"curl -sf -o /dev/null http://127.0.0.1:{port}/json/version"
    )
    return port if sandbox.exec(probe, timeout=60).exit_code == 0 else None
