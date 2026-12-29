#!/usr/bin/env python3
"""Standalone UID 1001 HTTP/CONNECT auth gatekeeper for Hi0 App Runtime."""

from __future__ import annotations

import contextlib
import os
import signal
import socket
import sys
import threading
import time
from collections import deque

_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_PARENT_DIR = os.path.dirname(_THIS_DIR)
if _PARENT_DIR not in sys.path:
    sys.path.insert(0, _PARENT_DIR)

from hi0_guest.http_lite import (
    DEFAULT_LAUNCHER_BACKEND_SOCKET,
    HOP_BY_HOP_HEADERS,
    MAX_CLIPBOARD_IMAGE_BYTES,
    MAX_JSON_BODY_BYTES,
    UNIX_BACKEND_TIMEOUT_SEC,
    UNIX_POOL_IDLE_TTL_SEC,
    UNIX_POOL_MAX_SIZE,
    BadStatusLine,
    HTTPException,
    IncompleteRead,
    LiteHTTPRequestHandler,
    RemoteDisconnected,
    ResponseTooLarge,
    ThreadingHTTPServer,
    UnixHTTPConnection,
    UnixHTTPResponse,
    connect_guest_loopback,
    init_launcher_token,
    start_shutdown_fd_watcher,
)

_RETRYABLE_STALE_SOCKET_ERRORS: tuple[type[BaseException], ...] = (
    RemoteDisconnected,
    BadStatusLine,
    BrokenPipeError,
    ConnectionResetError,
)


def _has_no_new_privs() -> bool:
    """Return True if the kernel already reports NoNewPrivs: 1 for this process."""
    try:
        with open("/proc/self/status", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if line.startswith("NoNewPrivs:"):
                    return line.split(":", 1)[1].strip() == "1"
    except OSError:
        return False
    return False


def _ensure_no_new_privs() -> bool:
    """Ensure PR_SET_NO_NEW_PRIVS is enabled, avoiding ctypes when setpriv already set it."""
    if _has_no_new_privs():
        return True
    with contextlib.suppress(OSError, AttributeError, ImportError):
        import ctypes

        libc = ctypes.CDLL("libc.so.6")
        return libc.prctl(38, 1, 0, 0, 0) == 0  # PR_SET_NO_NEW_PRIVS
    return False


def _resolve_dev_ports_symbol(name: str):
    gl_mod = sys.modules.get("guest_launcher")
    if gl_mod is not None and name in gl_mod.__dict__:
        return gl_mod.__dict__[name]
    from hi0_guest import dev_ports

    return getattr(dev_ports, name)


def _resolve_connect_guest_loopback():
    gl_mod = sys.modules.get("guest_launcher")
    if gl_mod is not None and "_connect_guest_loopback" in gl_mod.__dict__:
        return gl_mod.__dict__["_connect_guest_loopback"]
    return connect_guest_loopback


class _UnixHTTPConnection(UnixHTTPConnection):
    """Persistent raw-socket HTTP/1.1 connection over an AF_UNIX socket."""

    def __init__(
        self, socket_path: str, timeout: float = UNIX_BACKEND_TIMEOUT_SEC
    ) -> None:
        super().__init__(socket_path, timeout=timeout)


class _UnixConnectionPool:
    """Bounded, thread-safe pool of persistent _UnixHTTPConnection instances."""

    def __init__(
        self,
        socket_path: str,
        *,
        max_size: int = UNIX_POOL_MAX_SIZE,
        idle_ttl: float = UNIX_POOL_IDLE_TTL_SEC,
        timeout: float = UNIX_BACKEND_TIMEOUT_SEC,
    ) -> None:
        self._socket_path = socket_path
        self._max_size = max(1, max_size)
        self._idle_ttl = max(0.0, idle_ttl)
        self._timeout = timeout
        self._lock = threading.Lock()
        self._idle: deque[tuple[_UnixHTTPConnection, float]] = deque()
        self._closed = False

    @property
    def socket_path(self) -> str:
        return self._socket_path

    def acquire(self) -> tuple[_UnixHTTPConnection, bool]:
        """Borrow an idle Unix HTTP connection or construct a fresh one.

        Returns ``(conn, reused)`` where ``reused`` is True iff ``conn`` came
        from the idle pool.
        """
        now = time.monotonic()
        expired: list[_UnixHTTPConnection] = []
        reused_conn: _UnixHTTPConnection | None = None
        with self._lock:
            while self._idle:
                conn, idle_since = self._idle.pop()
                if (
                    self._closed
                    or (now - idle_since) >= self._idle_ttl
                    or conn.sock is None
                ):
                    expired.append(conn)
                else:
                    reused_conn = conn
                    break
        for stale in expired:
            with contextlib.suppress(OSError, HTTPException):
                stale.close()
        if reused_conn is not None:
            return reused_conn, True
        return _UnixHTTPConnection(self._socket_path, timeout=self._timeout), False

    def release(self, conn: _UnixHTTPConnection) -> None:
        """Return a healthy persistent connection to the pool, or close it."""
        if conn.sock is None:
            with contextlib.suppress(OSError, HTTPException):
                conn.close()
            return
        now = time.monotonic()
        to_close: list[_UnixHTTPConnection] = []
        with self._lock:
            while self._idle and (now - self._idle[0][1]) >= self._idle_ttl:
                old_conn, _ = self._idle.popleft()
                to_close.append(old_conn)
            if self._closed or len(self._idle) >= self._max_size:
                to_close.append(conn)
            else:
                self._idle.append((conn, now))
        for stale in to_close:
            with contextlib.suppress(OSError, HTTPException):
                stale.close()

    def close_all(self) -> None:
        """Close all idle pooled sockets and prevent further pooling."""
        with self._lock:
            self._closed = True
            drained = [conn for conn, _ in self._idle]
            self._idle.clear()
        for conn in drained:
            with contextlib.suppress(OSError, HTTPException):
                conn.close()


class AuthProxyHandler(LiteHTTPRequestHandler):
    """Capability-dropped hi0launcher (UID 1001) HTTP/CONNECT auth gatekeeper.

    Validates X-Hi0-Launcher-Token against the startup-loaded token, strips the token
    header, and forwards authenticated HTTP requests over the internal Unix socket to
    the guiuser (UID 1000) backend.
    """

    def do_CONNECT(self) -> None:
        """Loopback-only TCP tunnel (`CONNECT /dev/tunnel/<port>` or `CONNECT 127.0.0.1:<port>`)."""
        if not self._authorize_request(is_connect=True):
            return
        raw_target = (self.path or "").strip()
        port_num: int | None = None
        if raw_target.startswith("/dev/tunnel/"):
            raw_port = (
                raw_target[len("/dev/tunnel/") :]
                .split("/", 1)[0]
                .split("?", 1)[0]
                .strip()
            )
            if raw_port.isdigit():
                port_num = int(raw_port)
        elif ":" in raw_target:
            host_part, _, port_part = raw_target.rpartition(":")
            if host_part in ("127.0.0.1", "localhost", "[::1]") and port_part.isdigit():
                port_num = int(port_part)

        if port_num is None or not _resolve_dev_ports_symbol("_is_allowed_dev_port")(
            port_num
        ):
            self.close_connection = True
            self.send_error(403, "Forbidden tunnel target")
            return

        upstream: socket.socket | None = None
        try:
            upstream = _resolve_connect_guest_loopback()(port_num)
        except OSError as err:
            self.close_connection = True
            self.send_error(502, f"Cannot reach guest port {port_num}: {err}")
            return

        client_sock = self.connection
        try:
            with contextlib.suppress(OSError):
                client_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            with contextlib.suppress(OSError):
                upstream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            with contextlib.suppress(OSError):
                client_sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                client_sock.settimeout(None)
                _resolve_dev_ports_symbol("_relay_bidirectional_sockets")(
                    client_sock, upstream
                )
        finally:
            with contextlib.suppress(OSError):
                upstream.close()
            self.close_connection = True

    def _proxy_to_backend(self, method: str) -> None:
        if not self._authorize_request():
            return

        if (self.headers.get("Transfer-Encoding") or "").strip():
            self.close_connection = True
            self._send_json(
                501, {"ok": False, "error": "Transfer-Encoding is not supported"}
            )
            return

        raw_len = (self.headers.get("Content-Length") or "").strip()
        body_bytes: bytes | None = None
        if raw_len:
            try:
                length = int(raw_len)
            except ValueError:
                self.close_connection = True
                self._send_json(
                    400, {"ok": False, "error": "Invalid Content-Length header"}
                )
                return
            if length < 0:
                self.close_connection = True
                self._send_json(
                    400, {"ok": False, "error": "Invalid Content-Length header"}
                )
                return
            req_path = self.path.partition("?")[0]
            req_content_type = (
                (self.headers.get("Content-Type") or "")
                .split(";", 1)[0]
                .strip()
                .lower()
            )
            max_body_bytes = (
                MAX_CLIPBOARD_IMAGE_BYTES
                if method == "POST"
                and req_path == "/clipboard"
                and req_content_type == "image/png"
                else MAX_JSON_BODY_BYTES
            )
            if length > max_body_bytes:
                self.close_connection = True
                self._send_json(
                    413,
                    {
                        "ok": False,
                        "error": f"Request body too large (max {max_body_bytes} bytes)",
                    },
                )
                return
            if length > 0:
                try:
                    body_bytes = self.rfile.read(length)
                except TimeoutError:
                    self.close_connection = True
                    self._send_json(
                        408, {"ok": False, "error": "Request body read timed out"}
                    )
                    return
                if len(body_bytes) < length:
                    self.close_connection = True
                    self._send_json(
                        400, {"ok": False, "error": "Incomplete request body"}
                    )
                    return
            else:
                body_bytes = b""

        fwd_headers: dict[str, str] = {}
        for k, v in self.headers.items():
            lk = k.lower()
            if (
                lk == "x-hi0-launcher-token"
                or lk == "host"
                or lk == "content-length"
                or lk in HOP_BY_HOP_HEADERS
            ):
                continue
            fwd_headers[k] = v
        fwd_body = None if method in ("GET", "HEAD") else body_bytes

        pool: _UnixConnectionPool | None = (
            self.server.get_backend_pool()
            if isinstance(self.server, AuthProxyHTTPServer)
            else None
        )
        backend_socket = getattr(
            self.server, "backend_socket", DEFAULT_LAUNCHER_BACKEND_SOCKET
        )

        resp_status = 502
        resp_reason = ""
        resp_headers: list[tuple[str, str]] = []
        backend_content_length: str | None = None
        resp_body = b""

        conn: _UnixHTTPConnection | None = None
        reusable = False
        try:
            resp: UnixHTTPResponse | None = None
            for attempt in range(2):
                if attempt == 0 and pool is not None:
                    conn, reused = pool.acquire()
                else:
                    conn = _UnixHTTPConnection(
                        backend_socket, timeout=UNIX_BACKEND_TIMEOUT_SEC
                    )
                    reused = False
                try:
                    conn.request(method, self.path, body=fwd_body, headers=fwd_headers)
                    resp = conn.getresponse()
                    break
                except _RETRYABLE_STALE_SOCKET_ERRORS:
                    with contextlib.suppress(OSError, HTTPException):
                        conn.close()
                    conn = None
                    if reused and attempt == 0:
                        continue
                    raise

            assert conn is not None and resp is not None
            resp_status = resp.status
            resp_reason = resp.reason
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk == "content-length":
                    if backend_content_length is None:
                        backend_content_length = v
                    continue
                if lk in HOP_BY_HOP_HEADERS:
                    continue
                resp_headers.append((k, v))
            resp_body = resp.read()
            reusable = (not resp.will_close) and (conn.sock is not None)
        except (IncompleteRead, ResponseTooLarge, BadStatusLine) as err:
            if conn is not None:
                with contextlib.suppress(OSError, HTTPException):
                    conn.close()
                conn = None
            self._send_json(
                502,
                {
                    "ok": False,
                    "error": f"Invalid response from launcher backend: {err}",
                },
            )
            return
        except (OSError, RemoteDisconnected) as err:
            if conn is not None:
                with contextlib.suppress(OSError, HTTPException):
                    conn.close()
                conn = None
            self._send_json(
                503, {"ok": False, "error": f"Launcher backend unavailable: {err}"}
            )
            return
        except HTTPException as err:
            if conn is not None:
                with contextlib.suppress(OSError, HTTPException):
                    conn.close()
                conn = None
            self._send_json(
                502,
                {
                    "ok": False,
                    "error": f"Invalid response from launcher backend: {err}",
                },
            )
            return
        finally:
            if conn is not None:
                if reusable and pool is not None:
                    pool.release(conn)
                else:
                    with contextlib.suppress(OSError, HTTPException):
                        conn.close()

        no_body_status = 100 <= resp_status < 200 or resp_status in (204, 304)
        self.send_response(resp_status, resp_reason)
        for k, v in resp_headers:
            self.send_header(k, v)
        if not no_body_status:
            if method == "HEAD":
                self.send_header(
                    "Content-Length",
                    backend_content_length
                    if backend_content_length is not None
                    else "0",
                )
            else:
                self.send_header("Content-Length", str(len(resp_body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if method != "HEAD" and not no_body_status and resp_body:
            self.wfile.write(resp_body)

    def do_GET(self) -> None:
        self._proxy_to_backend("GET")

    def do_POST(self) -> None:
        self._proxy_to_backend("POST")

    def do_DELETE(self) -> None:
        self._proxy_to_backend("DELETE")

    def do_PUT(self) -> None:
        self._proxy_to_backend("PUT")

    def do_PATCH(self) -> None:
        self._proxy_to_backend("PATCH")

    def do_HEAD(self) -> None:
        self._proxy_to_backend("HEAD")


class AuthProxyHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    backend_socket: str = ""
    backend_pool: _UnixConnectionPool | None = None

    def __init__(self, *args, **kwargs) -> None:
        self._pool_lock = threading.Lock()
        super().__init__(*args, **kwargs)

    def get_backend_pool(self) -> _UnixConnectionPool:
        socket_path = self.backend_socket or DEFAULT_LAUNCHER_BACKEND_SOCKET
        pool = self.backend_pool
        if pool is not None and pool.socket_path == socket_path:
            return pool
        old_pool: _UnixConnectionPool | None = None
        with self._pool_lock:
            pool = self.backend_pool
            if pool is not None and pool.socket_path == socket_path:
                return pool
            old_pool = pool
            pool = _UnixConnectionPool(socket_path)
            self.backend_pool = pool
        if old_pool is not None:
            old_pool.close_all()
        return pool

    def server_close(self) -> None:
        pool = self.backend_pool
        if pool is not None:
            pool.close_all()
        super().server_close()


def _parse_proxy_args(argv: list[str]) -> tuple[str, int | None, int]:
    backend_socket = os.environ.get(
        "HI0_LAUNCHER_BACKEND_SOCKET", DEFAULT_LAUNCHER_BACKEND_SOCKET
    )
    shutdown_fd: int | None = None
    port = int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081"))

    i = 0
    n = len(argv)
    while i < n:
        arg = argv[i]
        if arg == "--auth-proxy":
            i += 1
            continue
        if arg == "--backend-socket" and i + 1 < n:
            backend_socket = argv[i + 1]
            i += 2
            continue
        if arg.startswith("--backend-socket="):
            backend_socket = arg.split("=", 1)[1]
            i += 1
            continue
        if arg == "--shutdown-fd" and i + 1 < n:
            shutdown_fd = int(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--shutdown-fd="):
            shutdown_fd = int(arg.split("=", 1)[1])
            i += 1
            continue
        if arg == "--port" and i + 1 < n:
            port = int(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--port="):
            port = int(arg.split("=", 1)[1])
            i += 1
            continue
        if arg in ("-h", "--help"):
            print(
                "usage: auth_proxy.py [--backend-socket PATH] [--shutdown-fd FD] [--port PORT]"
            )
            raise SystemExit(0)
        raise SystemExit(f"auth_proxy.py: unrecognized argument: {arg}")

    return backend_socket, shutdown_fd, port


def run_auth_proxy(
    *,
    backend_socket: str,
    shutdown_fd: int | None = None,
    port: int | None = None,
) -> None:
    """Run the UID 1001 auth proxy HTTP/CONNECT server until signaled or shutdown pipe EOF."""
    _ensure_no_new_privs()
    env_shutdown_fd = (os.environ.pop("HI0_AUTH_PROXY_SHUTDOWN_FD", "") or "").strip()
    resolved_shutdown_fd = (
        shutdown_fd
        if shutdown_fd is not None
        else (int(env_shutdown_fd) if env_shutdown_fd.isdigit() else None)
    )
    listen_port = (
        port
        if port is not None
        else int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081"))
    )
    init_launcher_token()
    proxy_server = AuthProxyHTTPServer(("0.0.0.0", listen_port), AuthProxyHandler)
    proxy_server.backend_socket = backend_socket
    proxy_server.backend_pool = _UnixConnectionPool(backend_socket)

    def _handle_proxy_signal(_sig: int, _frame: object) -> None:
        threading.Thread(target=proxy_server.shutdown, daemon=True).start()

    for _sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(_sig, _handle_proxy_signal)

    if resolved_shutdown_fd is not None and resolved_shutdown_fd >= 0:
        start_shutdown_fd_watcher(resolved_shutdown_fd, proxy_server)

    try:
        proxy_server.serve_forever(poll_interval=0.25)
    finally:
        proxy_server.server_close()


def main(argv: list[str] | None = None) -> None:
    backend_socket, shutdown_fd, port = _parse_proxy_args(
        sys.argv[1:] if argv is None else argv
    )
    run_auth_proxy(backend_socket=backend_socket, shutdown_fd=shutdown_fd, port=port)


if __name__ == "__main__":
    main()
