"""Tests for how the control server closes a request whose body it never read.

A refusal goes out before the client has finished sending. Closing the socket
right then resets the connection, and on Windows that throws away an answer
the client has not read yet (WinError 10053). Raw sockets make the order of
events explicit; every value is synthetic.
"""

import json
import socket
from http.server import ThreadingHTTPServer
from threading import Event, Thread
from typing import cast

import pytest
from apscheduler.schedulers.asyncio import AsyncIOScheduler

import main
from interactive_login import InteractiveLogins, LoginProvider, RunGuard
from main import Heartbeat, _make_control_handler


class _Server(ThreadingHTTPServer):
    """Says when it has closed a connection."""

    def __init__(self, *args):
        self.closed = Event()
        super().__init__(*args)

    def shutdown_request(self, request):
        super().shutdown_request(request)
        self.closed.set()


@pytest.fixture
def codes():
    return []


@pytest.fixture
def logins(codes):
    def run(await_code):
        codes.append(await_code())

    return InteractiveLogins({"fintual": LoginProvider("code", run)}, lambda slug: True, RunGuard())


@pytest.fixture
def server(logins):
    handler = _make_control_handler(cast(AsyncIOScheduler, None), set(), Heartbeat(), logins=logins)
    with _Server(("127.0.0.1", 0), handler) as httpd:
        Thread(target=httpd.serve_forever, args=(0.01,), daemon=True).start()
        yield httpd
        httpd.shutdown()


@pytest.fixture
def client(server):
    with socket.create_connection(server.server_address, timeout=10) as sock:
        yield sock


def _head(request_line: str, *headers: str) -> bytes:
    lines = [f"{request_line} HTTP/1.1", "Host: control.test", *headers]
    return ("\r\n".join(lines) + "\r\n\r\n").encode()


def _read_response(sock: socket.socket) -> tuple[int, bytes]:
    """Read until the server says it is done; the status and the body."""
    received = b""
    while chunk := sock.recv(4096):
        received += chunk
    head, _, body = received.partition(b"\r\n\r\n")
    return int(head.split()[1]), body


def _assert_not_reset(sock: socket.socket) -> None:
    """A reset can land just after the server closes, so give it time to show."""
    for _ in range(10):
        assert sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR) == 0
        Event().wait(0.02)


def _wait_state(logins: InteractiveLogins, state: str) -> None:
    for _ in range(500):
        if logins.status("fintual")[1]["state"] == state:
            return
        Event().wait(0.01)
    raise AssertionError(f"never reached {state}")


JSON = "Content-Type: application/json"
ORIGIN = "Origin: http://evil.test"

_REFUSALS = [
    pytest.param("POST /login/fintual", (JSON, ORIGIN), 403, id="origin"),
    pytest.param(
        "POST /login/fintual", (JSON, "Sec-Fetch-Site: cross-site"), 403, id="sec-fetch-site"
    ),
    pytest.param("POST /login/fintual", (), 415, id="unlabelled"),
    pytest.param("POST /login/fintual/code", (JSON,), 400, id="code-too-large"),
    pytest.param("POST /login/fintual/other", (JSON,), 404, id="unknown-login-route"),
    pytest.param("POST /credentials/reload", (JSON,), 404, id="no-credentials"),
    pytest.param("POST /refresh/unknown", (JSON,), 404, id="unknown-scraper"),
    pytest.param("POST /unknown", (JSON,), 404, id="unknown-route"),
    pytest.param("PUT /login/fintual", (JSON,), 501, id="unsupported-method"),
]


@pytest.mark.parametrize(("request_line", "headers", "status"), _REFUSALS)
def test_a_client_still_sending_is_answered_and_not_reset(
    monkeypatch, server, client, request_line, headers, status
):
    """The refusal arrives before the body ends, and the rest of it is taken."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 30)
    client.sendall(_head(request_line, *headers, "Content-Length: 4096") + b"x" * 2048)

    answered, body = _read_response(client)
    client.sendall(b"x" * 2048)

    assert (answered, server.closed.wait(10)) == (status, True)
    assert body
    _assert_not_reset(client)


def test_a_client_that_sends_everything_first_gets_the_refusal(monkeypatch, server, client):
    """A body up to the size limit is all taken before the client reads."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 30)
    size = main._MAX_DISCARDED_BODY
    client.sendall(_head("POST /login/fintual", JSON, ORIGIN, f"Content-Length: {size}"))

    client.sendall(b"x" * size)

    assert (_read_response(client)[0], server.closed.wait(10)) == (403, True)
    _assert_not_reset(client)


@pytest.mark.parametrize(
    ("path", "headers", "status", "error"),
    [
        ("/login/fintual", (ORIGIN, "Transfer-Encoding: chunked"), 403, "browser requests"),
        ("/login/fintual", (ORIGIN, "Content-Length: unknown"), 403, "browser requests"),
        ("/login/fintual/code", ("Transfer-Encoding: chunked",), 400, "invalid JSON body"),
    ],
)
def test_a_body_of_unknown_length_is_taken_until_the_client_ends(
    monkeypatch, server, client, path, headers, status, error
):
    """Without a usable Content-Length the body ends when the client says so."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 30)
    client.sendall(_head(f"POST {path}", JSON, *headers) + b"x" * 2048)

    answered, body = _read_response(client)
    client.sendall(b"x" * 2048)
    client.shutdown(socket.SHUT_WR)

    assert (answered, server.closed.wait(10)) == (status, True)
    assert error in json.loads(body)["error"]
    _assert_not_reset(client)


def test_a_huge_body_is_cut_at_the_size_limit(monkeypatch, server, client):
    """The server gives up on a body past the limit instead of reading it all."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 30)
    monkeypatch.setattr(main, "_MAX_DISCARDED_BODY", 1024)
    client.sendall(_head("POST /login/fintual", JSON, ORIGIN, "Content-Length: 1073741824"))

    answered, _ = _read_response(client)
    client.sendall(b"x" * 1024)

    assert (answered, server.closed.wait(10)) == (403, True)


@pytest.mark.parametrize("drip", [b"", b"x"], ids=["silent", "dripping"])
def test_a_slow_body_is_cut_at_the_time_limit(monkeypatch, server, client, drip):
    """The limit covers the whole body, so a byte at a time does not extend it."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 0.2)
    client.sendall(_head("POST /login/fintual", JSON, ORIGIN, "Content-Length: 4096"))

    answered, _ = _read_response(client)
    for _ in range(500):
        if server.closed.wait(0.02):
            break
        try:
            client.sendall(drip)
        except OSError:
            break  # Closed between the wait and this byte.

    assert (answered, server.closed.wait(10)) == (403, True)


def test_the_body_of_a_refused_request_is_never_used(logins, codes, server, client):
    """A valid code in a browser's request is discarded, not submitted."""
    logins.start("fintual")
    _wait_state(logins, "awaiting_code")
    body = json.dumps({"code": "000000"}).encode()
    client.sendall(
        _head("POST /login/fintual/code", JSON, ORIGIN, f"Content-Length: {len(body)}") + body
    )

    answered, _ = _read_response(client)
    closed = server.closed.wait(10)
    state = logins.status("fintual")[1]["state"]
    logins.submit_code("fintual", "111111")
    _wait_state(logins, "succeeded")

    assert (answered, closed, state, codes) == (403, True, "awaiting_code", ["111111"])


def test_a_body_a_route_read_is_not_waited_for_again(monkeypatch, logins, server, client):
    """An accepted code closes at once instead of holding the thread."""
    monkeypatch.setattr(main, "_DISCARD_SECONDS", 30)
    logins.start("fintual")
    _wait_state(logins, "awaiting_code")
    body = json.dumps({"code": "000000"}).encode()
    client.sendall(_head("POST /login/fintual/code", JSON, f"Content-Length: {len(body)}") + body)

    answered, _ = _read_response(client)

    assert (answered, server.closed.wait(10)) == (202, True)
