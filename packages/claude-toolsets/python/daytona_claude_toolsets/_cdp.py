"""Where the CDP connection goes, decided by the signed preview URL alone.

Chromium's `/json/version` answer is the sandbox's to write, so nothing in it may choose where the
driver connects. Its `webSocketDebuggerUrl` is accepted only in the exact shape Chromium writes
behind the Daytona preview proxy — a loopback host and a `/devtools/browser/<id>` path — and only
that path is kept. The scheme, host and port always come from the signed preview URL.

Playwright's `connect_over_cdp` follows one redirect on the WebSocket upgrade to wherever the
`Location` header points, and has no option to stop it. So Playwright is never pointed at the
sandbox: it connects to a single-use relay on loopback in this process, and the relay dials the
signed origin itself. Any answer to the upgrade other than `101 Switching Protocols` fails the
connection there, before Playwright could see a `Location`; after a `101` the relay only copies
bytes in both directions.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import socket
import ssl
import threading
import time
from dataclasses import dataclass
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx

log = logging.getLogger("daytona_claude_toolsets")

DEBUGGER_URL = re.compile(
    r"wss?://(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(/devtools/browser/[A-Za-z0-9-]{1,128})"
)
MAX_HEAD = 64 * 1024
"""The largest HTTP head either side may send, and the stream buffer size."""
HEAD_END = b"\r\n\r\n"
STATUS_LINE = re.compile(rb"HTTP/1\.[01] (\d{3})(?: |$)")
BAD_GATEWAY = b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
NOT_FOUND = b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
MAX_VERSION = 64 * 1024
"""The most of the sandbox's `/json/version` answer the driver reads; Chromium's is a few hundred
bytes."""


class CdpRefused(Exception):
    """The connection was refused before or during the upgrade; the message names why, and carries
    no URL."""


@dataclass(frozen=True)
class CdpOrigin:
    secure: bool
    host: str
    """The host to dial, without IPv6 brackets."""
    port: int
    host_header: str
    """The `Host` header for the upgrade: host and port as the signed URL spells them."""


def signed_origin(signed_url: str) -> CdpOrigin:
    """The scheme, host and port of the signed preview URL: the only place the CDP connection may
    go."""
    parts = urlsplit(signed_url)
    if parts.scheme not in ("https", "http"):
        raise CdpRefused("the signed preview URL is not an http(s) URL")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise CdpRefused("the signed preview URL carries credentials")
    host = parts.hostname
    if not host:
        raise CdpRefused("the signed preview URL has no host")
    secure = parts.scheme == "https"
    port = parts.port or (443 if secure else 80)
    return CdpOrigin(secure=secure, host=host, port=port, host_header=parts.netloc)


def debugger_path(answer: object) -> str:
    """The browser-target path out of Chromium's `webSocketDebuggerUrl`, refusing anything Chromium
    would not have written: another scheme, credentials, a host other than loopback, a port that is
    not a number, or a path other than `/devtools/browser/<id>` (an opaque one included), a query or
    a fragment. Matched on the whole string, so no URL parser gets to interpret it first."""
    match = DEBUGGER_URL.fullmatch(answer) if isinstance(answer, str) else None
    if match is None:
        raise CdpRefused(
            "Chromium's version endpoint named a debugger URL the driver does not connect to"
        )
    return match.group(1)


def read_version(base: str, *, ssl_context: ssl.SSLContext, timeout: float) -> object:
    """The `webSocketDebuggerUrl` in Chromium's `/json/version` answer at the signed URL.

    The answer is the sandbox's to write, so the request follows no redirect, anything but a `200`
    is refused, and at most `MAX_VERSION` bytes of it are read, uncompressed, before it is parsed.
    The whole answer must arrive within `timeout`: httpx times each read on its own, so a sandbox
    trickling bytes is cut off at the deadline, at the latest one stalled read past it.
    """
    deadline = time.monotonic() + timeout
    late = CdpRefused(f"Chromium's version endpoint did not answer within {timeout:g} seconds")
    try:
        with httpx.stream(
            "GET",
            f"{base}/json/version",
            headers={"Accept-Encoding": "identity"},
            timeout=timeout,
            follow_redirects=False,
            verify=ssl_context,
        ) as response:
            if response.status_code != 200:
                raise CdpRefused(
                    f"Chromium's version endpoint answered HTTP {response.status_code}"
                )
            body = bytearray()
            for chunk in response.iter_raw():
                body += chunk
                if len(body) > MAX_VERSION:
                    raise CdpRefused("Chromium's version endpoint answered with more than 64 KiB")
                if time.monotonic() > deadline:
                    raise late
    except httpx.TimeoutException:
        raise late from None
    try:
        version = json.loads(body)
    except ValueError:
        raise CdpRefused("Chromium's version endpoint did not answer with JSON") from None
    return version.get("webSocketDebuggerUrl") if isinstance(version, dict) else None


async def _read_head(reader: asyncio.StreamReader) -> bytes:
    """One HTTP message head, leaving whatever arrived after it in `reader`."""
    try:
        return (await reader.readuntil(HEAD_END))[: -len(HEAD_END)]
    except asyncio.IncompleteReadError:
        raise CdpRefused("the connection closed during the upgrade") from None
    except asyncio.LimitOverrunError:
        raise CdpRefused("an HTTP head was too large") from None


async def _pump(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    finally:
        writer.close()


class CdpRelay:
    """A single-use WebSocket relay on loopback to the CDP endpoint at the signed origin.

    It serves one upgrade, on a random path, and stops listening as soon as that arrives, so no
    other local process gets a second connection through it. The upgrade is re-sent to the signed
    origin with the `Host` header of the signed URL and the validated path; the rest of Playwright's
    handshake headers go through unchanged, so the WebSocket key, version and extensions are
    negotiated end to end. Bytes after the `101` are never parsed.

    The relay runs its own event loop on a daemon thread: Playwright's sync API owns the caller's
    thread, and one loop keeps each TLS connection on a single thread.
    """

    def __init__(
        self, origin: CdpOrigin, path: str, *, ssl_context: ssl.SSLContext, timeout: float
    ) -> None:
        self.refused: Optional[str] = None
        """Why the upgrade was refused, when it was; carries a status code at most, never a URL."""
        self._origin = origin
        self._path = path
        self._ssl = ssl_context if origin.secure else None
        self._timeout = timeout
        self._secret = secrets.token_hex(16)
        self._used = False
        self._tasks: set[asyncio.Task[Any]] = set()
        self._server: Optional[asyncio.base_events.Server] = None
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(
            target=self._loop.run_forever, name="daytona-cdp-relay", daemon=True
        )
        self._thread.start()
        try:
            port = asyncio.run_coroutine_threadsafe(self._listen(), self._loop).result(timeout)
        except BaseException:
            self.close()
            raise
        self.endpoint = f"ws://127.0.0.1:{port}/{self._secret}"
        """Where Playwright connects: loopback, a port the kernel picked, and the relay's random
        path."""

    async def _listen(self) -> int:
        self._server = await asyncio.start_server(self._accept, "127.0.0.1", 0, limit=MAX_HEAD)
        return int(self._server.sockets[0].getsockname()[1])

    def close(self) -> None:
        """Stop listening and drop any connection still open. Safe to call more than once."""
        loop = self._loop
        if loop.is_closed():
            return
        if loop.is_running():
            try:
                asyncio.run_coroutine_threadsafe(self._shutdown(), loop).result(5)
            except Exception as exc:
                log.debug("CDP relay shutdown failed: %s", type(exc).__name__)
            loop.call_soon_threadsafe(loop.stop)
            self._thread.join(5)
        if not loop.is_running():
            loop.close()

    async def _shutdown(self) -> None:
        if self._server is not None:
            self._server.close()
        tasks = [task for task in self._tasks if not task.done()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.ensure_future(self._serve(reader, writer))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream: Optional[asyncio.StreamWriter] = None
        try:
            head = await asyncio.wait_for(_read_head(reader), self._timeout)
            request_line, *headers = head.split(b"\r\n")
            if self._used or request_line != f"GET /{self._secret} HTTP/1.1".encode():
                writer.write(NOT_FOUND)
                return
            self._used = True
            if self._server is not None:
                self._server.close()
            up_reader, upstream = await self._dial()
            upstream.write(
                b"\r\n".join(
                    [
                        f"GET {self._path} HTTP/1.1".encode(),
                        f"Host: {self._origin.host_header}".encode("latin-1"),
                        *(h for h in headers if not re.match(rb"(?i)host\s*:", h)),
                        b"",
                        b"",
                    ]
                )
            )
            answer = await asyncio.wait_for(_read_head(up_reader), self._timeout)
            match = STATUS_LINE.match(answer)
            status = match.group(1).decode() if match else None
            if status != "101":
                self.refused = (
                    f"the debugging port answered the WebSocket upgrade with HTTP "
                    f"{status or '(no status)'}, not 101"
                )
                log.debug("CDP relay refused the upgrade: %s", self.refused)
                writer.write(BAD_GATEWAY)
                return
            writer.write(answer + HEAD_END)
            await asyncio.gather(
                _pump(up_reader, writer), _pump(reader, upstream), return_exceptions=True
            )
        except CdpRefused as exc:
            self.refused = self.refused or str(exc)
            log.debug("CDP relay failed: %s", exc)
            writer.write(BAD_GATEWAY)
        except asyncio.TimeoutError:
            self.refused = self.refused or "the upgrade timed out"
            writer.write(BAD_GATEWAY)
        except Exception as exc:
            log.debug("CDP relay failed: %s", type(exc).__name__)
            writer.write(BAD_GATEWAY)
        finally:
            for stream in (upstream, writer):
                if stream is not None:
                    stream.close()

    async def _dial(self) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        host = self._origin.host
        try:
            return await asyncio.wait_for(
                asyncio.open_connection(
                    host,
                    self._origin.port,
                    ssl=self._ssl,
                    server_hostname=host if self._ssl is not None else None,
                    limit=MAX_HEAD,
                ),
                self._timeout,
            )
        # Named by kind only: the exception text would carry the signed host, which is the token.
        except asyncio.TimeoutError:
            raise CdpRefused("the signed preview host did not answer in time") from None
        except ssl.SSLError:
            raise CdpRefused("the TLS handshake with the signed preview host failed") from None
        except socket.gaierror:
            raise CdpRefused("the signed preview host could not be resolved") from None
        except ConnectionRefusedError:
            raise CdpRefused("the signed preview host refused the connection") from None
        except OSError:
            raise CdpRefused("the connection to the signed preview host failed") from None
