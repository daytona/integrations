"""Where the CDP connection goes: only to the signed origin, and never where the sandbox says.

These run real sockets on loopback and a real Playwright client (no browser is needed to fail a
connect), so the redirect behaviour asserted is Playwright's own and not a double's.
"""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import shutil
import socketserver
import ssl
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import httpx
import pytest
from daytona.v2 import SignedPreviewLink
from playwright.sync_api import Error as PlaywrightError, sync_playwright

from daytona_claude_toolsets import DaytonaBrowser
from daytona_claude_toolsets._cdp import (
    CdpOrigin,
    CdpRefused,
    CdpRelay,
    MAX_VERSION,
    debugger_path,
    read_version,
    signed_origin,
)
from .conftest import fake_sandbox

BROWSER_PATH = "/devtools/browser/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

Reply = Callable[[socket.socket, dict[str, str]], None]


class Peer:
    """A stand-in for the signed preview host: `/json/version` is answered by `version`, an upgrade
    by `upgrade`. A peer with neither only records what reaches it."""

    def __init__(
        self,
        version: Optional[Reply] = None,
        upgrade: Optional[Reply] = None,
        tls: Optional[ssl.SSLContext] = None,
    ) -> None:
        self.requests: list[str] = []
        self.upgrades: list[tuple[str, str]] = []
        peer = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:
                conn: socket.socket = self.request
                conn.settimeout(5)
                head = b""
                while b"\r\n\r\n" not in head:
                    chunk = conn.recv(4096)
                    if not chunk:
                        return
                    head += chunk
                line, *rest = head.split(b"\r\n\r\n")[0].decode("latin-1").split("\r\n")
                headers = {
                    k.strip().lower(): v.strip() for k, _, v in (h.partition(":") for h in rest)
                }
                path = line.split(" ")[1]
                peer.requests.append(path)
                if headers.get("upgrade", "").lower() == "websocket":
                    peer.upgrades.append((path, headers.get("host", "")))
                    reply = upgrade
                else:
                    reply = version if path == "/json/version" else None
                if reply is None:
                    conn.sendall(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                    return
                reply(conn, headers)

        class Server(socketserver.ThreadingTCPServer):
            def get_request(self) -> tuple[Any, Any]:
                conn, address = super().get_request()
                if tls is None:
                    return conn, address
                # The handshake happens on first use, in the handler's own thread.
                return (
                    tls.wrap_socket(conn, server_side=True, do_handshake_on_connect=False),
                    address,
                )

        self.server = Server(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = int(self.server.server_address[1])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def peers() -> Iterator[Callable[..., Peer]]:
    made: list[Peer] = []

    def make(
        version: Optional[Reply] = None,
        upgrade: Optional[Reply] = None,
        tls: Optional[ssl.SSLContext] = None,
    ) -> Peer:
        made.append(Peer(version, upgrade, tls))
        return made[-1]

    yield make
    for peer in made:
        peer.close()


@pytest.fixture(scope="module")
def certificate(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, Path]:
    """A throwaway self-signed certificate for `localhost`, made for this run and never committed."""
    if shutil.which("openssl") is None:
        pytest.skip("openssl is needed to make a test certificate")
    folder = tmp_path_factory.mktemp("tls")
    cert, key = folder / "cert.pem", folder / "key.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1"]
        + ["-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost"]
        + ["-addext", "subjectAltName=DNS:localhost"],
        check=True,
        capture_output=True,
    )
    return cert, key


def serving(certificate: tuple[Path, Path]) -> ssl.SSLContext:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(*map(str, certificate))
    return context


def trusting(certificate: tuple[Path, Path]) -> ssl.SSLContext:
    return ssl.create_default_context(cafile=str(certificate[0]))


def answer(url: object) -> Reply:
    def reply(conn: socket.socket, headers: dict[str, str]) -> None:
        body = json.dumps({"webSocketDebuggerUrl": url}).encode()
        conn.sendall(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            + f"Content-Length: {len(body)}\r\n\r\n".encode()
            + body
        )

    return reply


def redirect(status: int, location: str) -> Reply:
    def reply(conn: socket.socket, headers: dict[str, str]) -> None:
        conn.sendall(
            f"HTTP/1.1 {status} Moved\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n".encode()
        )

    return reply


def accept(conn: socket.socket, headers: dict[str, str]) -> None:
    """Completes the handshake and sends one text frame, which is all a client needs to prove the
    pipe."""
    digest = hashlib.sha1((headers["sec-websocket-key"] + WS_GUID).encode()).digest()
    conn.sendall(
        b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        + b"Sec-WebSocket-Accept: "
        + base64.b64encode(digest)
        + b"\r\n\r\n\x81\x05hello"
    )
    try:
        conn.recv(1)  # held open until the client goes
    except OSError:
        pass


def elsewhere(port: int) -> str:
    return f"ws://127.0.0.1:{port}{BROWSER_PATH}"


def origin(port: int) -> CdpOrigin:
    return signed_origin(f"http://127.0.0.1:{port}")


def handshake(endpoint: str) -> bytes:
    """A raw WebSocket client handshake against `endpoint`; returns everything the server sent."""
    host, _, path = endpoint.removeprefix("ws://").partition("/")
    address, _, port = host.partition(":")
    with socket.create_connection((address, int(port)), timeout=5) as conn:
        key = base64.b64encode(b"0123456789abcdef").decode()
        conn.sendall(
            f"GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\n"
            f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        received = b""
        # The head and the first frame may arrive in one read or in two; after a 101, wait for both.
        while b"\r\n\r\n" not in received or (
            received.startswith(b"HTTP/1.1 101 ") and not received.endswith(b"hello")
        ):
            chunk = conn.recv(4096)
            if not chunk:
                break
            received += chunk
        return received


# --- what the sandbox's answer may contribute -------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        f"ws://localhost:9222{BROWSER_PATH}",
        f"ws://127.0.0.1:41234{BROWSER_PATH}",
        f"ws://[::1]:9222{BROWSER_PATH}",
        f"ws://localhost{BROWSER_PATH}",
        f"wss://localhost:9222{BROWSER_PATH}",
    ],
)
def test_only_the_path_of_what_chromium_writes_is_kept(url: str) -> None:
    assert debugger_path(url) == BROWSER_PATH


@pytest.mark.parametrize(
    "url",
    [
        pytest.param(f"ws:{BROWSER_PATH[1:]}", id="an opaque path"),
        pytest.param(f"devtools:{BROWSER_PATH}", id="an opaque path under another scheme"),
        pytest.param(f"//localhost:9222{BROWSER_PATH}", id="a scheme-relative URL"),
        pytest.param(BROWSER_PATH, id="a bare path"),
        pytest.param(f"ws://user@localhost:9222{BROWSER_PATH}", id="userinfo"),
        pytest.param(f"ws://@localhost:9222{BROWSER_PATH}", id="empty userinfo"),
        pytest.param(f"ws://user:secret@127.0.0.1:9222{BROWSER_PATH}", id="userinfo with password"),
        pytest.param(f"ws://browser.test:9222{BROWSER_PATH}", id="another host by name"),
        pytest.param(f"ws://192.0.2.10:9222{BROWSER_PATH}", id="another host by address"),
        pytest.param(f"ws://localhost.test:9222{BROWSER_PATH}", id="a loopback name with a suffix"),
        pytest.param(f"http://localhost:9222{BROWSER_PATH}", id="another scheme"),
        pytest.param(f"ws://localhost:x{BROWSER_PATH}", id="a port that is not a number"),
        pytest.param("ws://localhost:9222/json/version", id="another path"),
        pytest.param("ws://localhost:9222/devtools/browser/../../json", id="a path that climbs"),
        pytest.param(f"ws://localhost:9222{BROWSER_PATH}?next=1", id="a query"),
        pytest.param(f"ws://localhost:9222{BROWSER_PATH}#top", id="a fragment"),
        pytest.param("ws://localhost:9222\\devtools\\browser\\id", id="a backslash"),
        pytest.param(f"ws://localhost:9222{BROWSER_PATH}\n", id="trailing whitespace"),
        pytest.param(42, id="a non-string"),
        pytest.param(None, id="nothing"),
    ],
)
def test_a_debugger_url_chromium_would_not_write_is_refused(url: Any) -> None:
    with pytest.raises(CdpRefused):
        debugger_path(url)


def test_the_origin_is_the_scheme_host_and_port_of_the_signed_url() -> None:
    assert signed_origin("https://9222-token.proxy.test") == CdpOrigin(
        secure=True, host="9222-token.proxy.test", port=443, host_header="9222-token.proxy.test"
    )
    assert signed_origin("https://9222-token.proxy.test:8443/path") == CdpOrigin(
        secure=True,
        host="9222-token.proxy.test",
        port=8443,
        host_header="9222-token.proxy.test:8443",
    )
    assert signed_origin("http://[::1]:4000") == CdpOrigin(
        secure=False, host="::1", port=4000, host_header="[::1]:4000"
    )


@pytest.mark.parametrize(
    "url", ["ftp://proxy.test", "https://user@proxy.test", "https://user:pass@proxy.test"]
)
def test_a_signed_url_that_is_not_plain_http_is_refused(url: str) -> None:
    with pytest.raises(CdpRefused):
        signed_origin(url)


# --- the relay ----------------------------------------------------------------------------------


def test_playwright_on_its_own_follows_an_upgrade_redirect_to_another_host(
    peers: Callable[..., Peer],
) -> None:
    """Why the relay exists. If this ever stops holding, the relay is still correct, merely
    redundant."""
    target = peers()
    sandbox = peers(upgrade=redirect(302, elsewhere(target.port)))
    with sync_playwright() as playwright, pytest.raises(PlaywrightError):
        playwright.chromium.connect_over_cdp(
            f"ws://127.0.0.1:{sandbox.port}{BROWSER_PATH}", timeout=5000
        )
    assert len(target.upgrades) == 1


def test_the_relay_resends_the_upgrade_to_the_signed_origin_then_pipes(
    peers: Callable[..., Peer],
) -> None:
    sandbox = peers(upgrade=accept)
    relay = CdpRelay(
        origin(sandbox.port), BROWSER_PATH, ssl_context=httpx.create_ssl_context(), timeout=5
    )
    try:
        assert relay.endpoint.startswith("ws://127.0.0.1:")
        received = handshake(relay.endpoint)
        assert received.startswith(b"HTTP/1.1 101 ")
        assert received.endswith(b"\x81\x05hello")
        assert sandbox.upgrades == [(BROWSER_PATH, f"127.0.0.1:{sandbox.port}")]
    finally:
        relay.close()


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_the_relay_fails_playwrights_connect_on_an_upgrade_redirect(
    peers: Callable[..., Peer], status: int
) -> None:
    target = peers()
    sandbox = peers(upgrade=redirect(status, elsewhere(target.port)))
    relay = CdpRelay(
        origin(sandbox.port), BROWSER_PATH, ssl_context=httpx.create_ssl_context(), timeout=5
    )
    try:
        with sync_playwright() as playwright, pytest.raises(PlaywrightError, match="502"):
            playwright.chromium.connect_over_cdp(relay.endpoint, timeout=5000)
        assert len(sandbox.upgrades) == 1
        assert target.requests == []
        assert relay.refused == (
            f"the debugging port answered the WebSocket upgrade with HTTP {status}, not 101"
        )
    finally:
        relay.close()


def test_the_relay_serves_only_its_own_path_and_only_once(peers: Callable[..., Peer]) -> None:
    sandbox = peers(upgrade=accept)
    relay = CdpRelay(
        origin(sandbox.port), BROWSER_PATH, ssl_context=httpx.create_ssl_context(), timeout=5
    )
    try:
        port = relay.endpoint.removeprefix("ws://127.0.0.1:").partition("/")[0]
        assert handshake(f"ws://127.0.0.1:{port}/another-path").startswith(b"HTTP/1.1 404 ")
        assert sandbox.upgrades == []
        assert handshake(relay.endpoint).startswith(b"HTTP/1.1 101 ")
        with pytest.raises(OSError):
            handshake(relay.endpoint)
        assert len(sandbox.upgrades) == 1
    finally:
        relay.close()


def test_the_relay_speaks_tls_to_a_secure_origin(
    peers: Callable[..., Peer], certificate: tuple[Path, Path]
) -> None:
    sandbox = peers(upgrade=accept, tls=serving(certificate))
    secure = signed_origin(f"https://localhost:{sandbox.port}")
    relay = CdpRelay(secure, BROWSER_PATH, ssl_context=trusting(certificate), timeout=5)
    try:
        received = handshake(relay.endpoint)
        assert received.startswith(b"HTTP/1.1 101 ")
        assert received.endswith(b"\x81\x05hello")
        assert sandbox.upgrades == [(BROWSER_PATH, f"localhost:{sandbox.port}")]
    finally:
        relay.close()


def test_a_certificate_the_relay_does_not_trust_fails_the_connect(
    peers: Callable[..., Peer], certificate: tuple[Path, Path]
) -> None:
    sandbox = peers(upgrade=accept, tls=serving(certificate))
    secure = signed_origin(f"https://localhost:{sandbox.port}")
    relay = CdpRelay(secure, BROWSER_PATH, ssl_context=ssl.create_default_context(), timeout=5)
    try:
        assert handshake(relay.endpoint).startswith(b"HTTP/1.1 502 ")
        assert sandbox.upgrades == []
        assert relay.refused == "the TLS handshake with the signed preview host failed"
    finally:
        relay.close()


def test_a_refused_dial_is_named_without_the_host(peers: Callable[..., Peer]) -> None:
    closed = peers()
    port = closed.port
    closed.close()
    relay = CdpRelay(origin(port), BROWSER_PATH, ssl_context=httpx.create_ssl_context(), timeout=5)
    try:
        assert handshake(relay.endpoint).startswith(b"HTTP/1.1 502 ")
        assert relay.refused == "the signed preview host refused the connection"
    finally:
        relay.close()


def test_closing_the_relay_twice_is_safe(peers: Callable[..., Peer]) -> None:
    relay = CdpRelay(
        origin(peers().port), BROWSER_PATH, ssl_context=httpx.create_ssl_context(), timeout=5
    )
    relay.close()
    relay.close()


# --- DaytonaBrowser connects only to the signed origin --------------------------------------------


def create(monkeypatch: pytest.MonkeyPatch, sandbox_peer: Peer) -> DaytonaBrowser:
    monkeypatch.setattr(DaytonaBrowser, "_launch", lambda self, chromium, headless: 9222)
    sandbox = fake_sandbox()
    sandbox.ports.signed_preview_link.return_value = SignedPreviewLink(
        url=f"http://127.0.0.1:{sandbox_peer.port}",
        token="signed-token",
        expires_at=datetime.now(timezone.utc),
    )
    browser = DaytonaBrowser(sandbox, url_policy=None)
    sandbox.ports.signed_preview_link.assert_called_once_with(9222, expires_in_seconds=120)
    return browser


@pytest.mark.parametrize(
    "url",
    [
        pytest.param(f"ws:{BROWSER_PATH[1:]}", id="an opaque path"),
        pytest.param(f"ws://user@localhost:9222{BROWSER_PATH}", id="userinfo"),
        pytest.param(f"ws://192.0.2.10:9222{BROWSER_PATH}", id="another host"),
    ],
)
def test_a_debugger_url_is_refused_before_any_connection(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer], url: str
) -> None:
    sandbox = peers(version=answer(url), upgrade=accept)
    with pytest.raises(RuntimeError) as raised:
        create(monkeypatch, sandbox)
    assert str(raised.value) == (
        "could not connect to Chromium in the sandbox over CDP: Chromium's version endpoint named "
        "a debugger URL the driver does not connect to"
    )
    assert sandbox.requests == ["/json/version"]


def test_the_host_and_port_the_version_answer_names_are_never_dialed(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer]
) -> None:
    target = peers()
    sandbox = peers(
        version=answer(elsewhere(target.port)), upgrade=redirect(302, elsewhere(target.port))
    )
    with pytest.raises(RuntimeError, match="HTTP 302, not 101"):
        create(monkeypatch, sandbox)
    assert sandbox.upgrades == [(BROWSER_PATH, f"127.0.0.1:{sandbox.port}")]
    assert target.requests == []


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_a_redirect_at_the_version_fetch_fails_the_connect(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer], status: int
) -> None:
    target = peers(version=answer(f"ws://localhost:9222{BROWSER_PATH}"), upgrade=accept)
    sandbox = peers(version=redirect(status, f"http://127.0.0.1:{target.port}/json/version"))
    with pytest.raises(RuntimeError) as raised:
        create(monkeypatch, sandbox)
    assert str(raised.value) == (
        "could not connect to Chromium in the sandbox over CDP: "
        f"Chromium's version endpoint answered HTTP {status}"
    )
    assert target.requests == []


@pytest.mark.parametrize("status", [301, 302, 307, 308])
def test_a_redirect_at_the_upgrade_fails_the_connect(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer], status: int
) -> None:
    target = peers()
    sandbox = peers(
        version=answer(f"ws://localhost:9222{BROWSER_PATH}"),
        upgrade=redirect(status, elsewhere(target.port)),
    )
    with pytest.raises(RuntimeError) as raised:
        create(monkeypatch, sandbox)
    assert str(raised.value) == (
        "could not connect to Chromium in the sandbox over CDP: the debugging port answered the "
        f"WebSocket upgrade with HTTP {status}, not 101"
    )
    assert target.requests == []


def test_an_oversized_version_answer_fails_the_connect(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer]
) -> None:
    def huge(conn: socket.socket, headers: dict[str, str]) -> None:
        body = b"{" + b" " * (MAX_VERSION * 4) + b"}"
        conn.sendall(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            + f"Content-Length: {len(body)}\r\n\r\n".encode()
        )
        try:
            conn.sendall(body)
        except OSError:
            pass  # the driver stopped reading

    sandbox = peers(version=huge, upgrade=accept)
    with pytest.raises(RuntimeError) as raised:
        create(monkeypatch, sandbox)
    assert str(raised.value) == (
        "could not connect to Chromium in the sandbox over CDP: "
        "Chromium's version endpoint answered with more than 64 KiB"
    )
    assert sandbox.upgrades == []


def test_the_version_fetch_and_the_relay_share_one_tls_trust(
    monkeypatch: pytest.MonkeyPatch, peers: Callable[..., Peer], certificate: tuple[Path, Path]
) -> None:
    """Over https end to end: the version answer is read and the relay dials the same origin, both
    trusting what `httpx.create_ssl_context` trusts. A redirect on the upgrade is still refused."""
    monkeypatch.setenv("SSL_CERT_FILE", str(certificate[0]))
    target = peers()
    sandbox = peers(
        version=answer(f"ws://localhost:9222{BROWSER_PATH}"),
        upgrade=redirect(302, elsewhere(target.port)),
        tls=serving(certificate),
    )
    monkeypatch.setattr(DaytonaBrowser, "_launch", lambda self, chromium, headless: 9222)
    signed = fake_sandbox()
    signed.ports.signed_preview_link.return_value = SignedPreviewLink(
        url=f"https://localhost:{sandbox.port}",
        token="signed-token",
        expires_at=datetime.now(timezone.utc),
    )
    with pytest.raises(RuntimeError, match="HTTP 302, not 101"):
        DaytonaBrowser(signed, url_policy=None)
    assert sandbox.requests == ["/json/version", BROWSER_PATH]
    assert target.requests == []


def slow_version(pause: float, *, trickle: bool) -> Reply:
    """A version answer whose body never finishes in time: a byte every `pause` seconds, or the
    headers and then nothing."""

    def reply(conn: socket.socket, headers: dict[str, str]) -> None:
        conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
        try:
            for _ in range(1000 if trickle else 1):
                time.sleep(pause)
                if trickle:
                    conn.sendall(b" ")
        except OSError:
            pass  # the driver gave up

    return reply


@pytest.mark.parametrize("trickle", [True, False], ids=["trickling", "stalled"])
def test_the_version_answer_must_arrive_within_the_timeout(
    peers: Callable[..., Peer], trickle: bool
) -> None:
    sandbox = peers(version=slow_version(0.1 if trickle else 10, trickle=trickle))
    started = time.monotonic()
    with pytest.raises(CdpRefused, match="did not answer within 1 seconds"):
        read_version(
            f"http://127.0.0.1:{sandbox.port}", ssl_context=httpx.create_ssl_context(), timeout=1
        )
    assert time.monotonic() - started < 2.5
