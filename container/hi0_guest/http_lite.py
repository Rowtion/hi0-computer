"""Lightweight raw-socket HTTP/1.1 framing, Unix client, and auth primitives.

Avoids importing `http.client`, `http.server`, `email.parser`, `ssl`, `argparse`,
`hashlib`, `hmac`, `shutil`, `urllib.parse`, `ctypes`, `typing`, `contextlib`,
or `json` on cold import so both the UID 1001 auth proxy and UID 1000 backend
start well under 60 ms.
"""

from __future__ import annotations

import io
import os
import socket
import socketserver
import stat
import struct
import sys
import threading


def _default_max_response_body_bytes() -> int:
    raw = (os.environ.get("HI0_MAX_RESPONSE_BODY_BYTES") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return 32 * 1024 * 1024  # 32 MiB response body cap


MAX_JSON_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB request body cap
MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024  # 16 MiB image/png clipboard cap
MAX_RESPONSE_BODY_BYTES = _default_max_response_body_bytes()
CLIENT_SOCKET_TIMEOUT_SEC = 15.0
UNIX_POOL_MAX_SIZE = 16
UNIX_POOL_IDLE_TTL_SEC = 20.0
UNIX_BACKEND_TIMEOUT_SEC = 60.0

DEFAULT_LAUNCHER_TOKEN_FILE = "/run/hi0-launcher.token"
DEFAULT_LAUNCHER_BACKEND_SOCKET = "/run/hi0-launcher/backend.sock"

MAX_HTTP_LINE_BYTES = 65536
MAX_HTTP_HEADERS = 128

HOP_BY_HOP_HEADERS: frozenset[str] = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    }
)

HTTP_STATUS_PHRASES: dict[int, str] = {
    100: "Continue",
    101: "Switching Protocols",
    200: "OK",
    201: "Created",
    202: "Accepted",
    204: "No Content",
    301: "Moved Permanently",
    302: "Found",
    304: "Not Modified",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    408: "Request Timeout",
    409: "Conflict",
    413: "Payload Too Large",
    414: "URI Too Long",
    431: "Request Header Fields Too Large",
    500: "Internal Server Error",
    501: "Not Implemented",
    502: "Bad Gateway",
    503: "Service Unavailable",
    504: "Gateway Timeout",
    505: "HTTP Version Not Supported",
}

_LAUNCHER_TOKEN: str | None = None
_LAUNCHER_TOKEN_LOCK = threading.Lock()


class HTTPException(Exception):
    """Base exception for raw-socket HTTP/1.1 client errors."""


class RemoteDisconnected(HTTPException):
    """Raised when the remote peer closes a socket before sending a status line."""


class BadStatusLine(HTTPException):
    """Raised when a remote HTTP response starts with a malformed status line."""


class IncompleteRead(HTTPException):
    """Raised when a remote HTTP response hits EOF before framing completes."""

    def __init__(self, partial: bytes, expected: int | None = None) -> None:
        self.partial = partial
        self.expected = expected
        if expected is None:
            msg = f"IncompleteRead({len(partial)} bytes read)"
        else:
            msg = f"IncompleteRead({len(partial)} bytes read, {expected} more expected)"
        super().__init__(msg)


class ResponseTooLarge(HTTPException):
    """Raised when a remote HTTP response body exceeds MAX_RESPONSE_BODY_BYTES."""


class HeaderMap:
    """Case-insensitive HTTP header container preserving insertion order."""

    def __init__(self, pairs: list[tuple[str, str]] | None = None) -> None:
        self._pairs: list[tuple[str, str]] = list(pairs) if pairs else []
        self._first: dict[str, str] = {}
        for k, v in self._pairs:
            lk = k.lower()
            if lk not in self._first:
                self._first[lk] = v

    def get(self, name: str, default: str | None = None) -> str | None:
        return self._first.get(name.lower(), default)

    def items(self) -> list[tuple[str, str]]:
        return list(self._pairs)

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and name.lower() in self._first

    def __getitem__(self, name: str) -> str:
        return self._first[name.lower()]

    def __len__(self) -> int:
        return len(self._pairs)


def _sync_guest_launcher_token(token: str | None) -> None:
    mod = sys.modules.get("guest_launcher")
    if mod is not None:
        mod._LAUNCHER_TOKEN = token  # type: ignore[attr-defined]


def read_token_file_no_symlink(path: str, *, unlink: bool = False) -> str:
    """Read a launcher token from a regular non-symlink file, optionally unlinking it."""
    if not path:
        return ""
    try:
        st = os.lstat(path)
        if not stat.S_ISREG(st.st_mode):
            return ""
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(path, flags)
        try:
            with os.fdopen(fd, "r", encoding="utf-8", errors="ignore") as f:
                return f.read().strip()
        except OSError:
            try:
                os.close(fd)
            except OSError:
                pass
            return ""
        finally:
            if unlink:
                try:
                    os.unlink(path)
                except OSError:
                    pass
    except OSError:
        return ""


def read_token_fd(fd_num: int) -> str:
    """Read and close a launcher token passed via an inherited file descriptor."""
    try:
        with os.fdopen(fd_num, "r", encoding="utf-8", errors="ignore") as f:
            return f.read().strip()
    except OSError:
        return ""


def init_launcher_token(
    *,
    token_file: str | None = None,
    token_fd: int | None = None,
    unlink: bool | None = None,
) -> str:
    """Load the expected launcher token once at startup from FD/file and scrub env vars."""
    global _LAUNCHER_TOKEN
    with _LAUNCHER_TOKEN_LOCK:
        fd_raw = os.environ.pop("HI0_LAUNCHER_TOKEN_FD", None)
        env_file = os.environ.pop("HI0_LAUNCHER_TOKEN_FILE", None)
        env_unlink = os.environ.pop("HI0_LAUNCHER_TOKEN_UNLINK", None)
        env_token = (os.environ.pop("HI0_LAUNCHER_TOKEN", "") or "").strip()

        should_unlink = (
            unlink if unlink is not None else ((env_unlink or "").strip() == "1")
        )
        token = ""

        resolved_fd = token_fd
        if resolved_fd is None and fd_raw is not None and fd_raw.strip().isdigit():
            resolved_fd = int(fd_raw.strip())
        if resolved_fd is not None and resolved_fd >= 0:
            token = read_token_fd(resolved_fd)

        if not token:
            resolved_file = (
                token_file if token_file is not None else (env_file or "")
            ).strip()
            if resolved_file:
                token = read_token_file_no_symlink(resolved_file, unlink=should_unlink)
            elif os.path.exists(DEFAULT_LAUNCHER_TOKEN_FILE):
                token = read_token_file_no_symlink(
                    DEFAULT_LAUNCHER_TOKEN_FILE, unlink=should_unlink
                )

        if not token and env_token:
            token = env_token

        _LAUNCHER_TOKEN = token
        _sync_guest_launcher_token(token)
        return _LAUNCHER_TOKEN


def reset_launcher_token_cache() -> None:
    """Reset the in-memory launcher token cache (used by unit tests)."""
    global _LAUNCHER_TOKEN
    with _LAUNCHER_TOKEN_LOCK:
        _LAUNCHER_TOKEN = None
        _sync_guest_launcher_token(None)


def get_expected_launcher_token() -> str:
    """Return the expected launcher token from startup cache, restricted file, or test env."""
    mod = sys.modules.get("guest_launcher")
    if mod is not None:
        gl_tok = getattr(mod, "_LAUNCHER_TOKEN", None)
        if gl_tok is not None:
            return str(gl_tok)
    if _LAUNCHER_TOKEN is not None:
        return _LAUNCHER_TOKEN
    env_file = (os.environ.get("HI0_LAUNCHER_TOKEN_FILE") or "").strip()
    if env_file:
        return read_token_file_no_symlink(env_file, unlink=False)
    return (os.environ.get("HI0_LAUNCHER_TOKEN") or "").strip()


def get_unix_peer_uid(sock: socket.socket) -> int | None:
    """Return peer UID via Linux SO_PEERCRED (or macOS LOCAL_PEERCRED) for AF_UNIX sockets."""
    if sock.family != getattr(socket, "AF_UNIX", -1):
        return None
    so_peercred = getattr(socket, "SO_PEERCRED", None)
    if so_peercred is not None:
        try:
            creds = sock.getsockopt(
                socket.SOL_SOCKET, so_peercred, struct.calcsize("3i")
            )
            _, uid, _ = struct.unpack("3i", creds)
            return int(uid)
        except OSError:
            return None
    if sys.platform == "darwin":
        try:
            # macOS SOL_LOCAL (0) / LOCAL_PEERCRED (1) -> struct xucred { u_int cr_version; uid_t cr_uid; ... }
            creds = sock.getsockopt(0, 1, 76)
            version, uid = struct.unpack_from("II", creds, 0)
            if version == 0:
                return int(uid)
        except (OSError, struct.error):
            return None
    return None


def connect_guest_loopback(port_num: int, timeout: float = 3.0) -> socket.socket:
    """Connect to a guest loopback dev server, trying IPv4 127.0.0.1 first and falling back to IPv6 ::1."""
    last_err: OSError | None = None
    for host in ("127.0.0.1", "::1"):
        try:
            sock = socket.create_connection((host, port_num), timeout=timeout)
            sock.settimeout(None)
            return sock
        except OSError as err:
            last_err = err
    assert last_err is not None
    raise last_err


def start_shutdown_fd_watcher(
    fd_num: int, server: socketserver.BaseServer
) -> threading.Thread:
    """Shut down `server` cleanly when the inherited shutdown pipe reaches EOF."""

    def _watch() -> None:
        try:
            while True:
                try:
                    chunk = os.read(fd_num, 64)
                except InterruptedError:
                    continue
                except OSError:
                    break
                if not chunk:
                    break
        finally:
            try:
                os.close(fd_num)
            except OSError:
                pass
            server.shutdown()

    t = threading.Thread(target=_watch, name="hi0-shutdown-fd-watcher", daemon=True)
    t.start()
    return t


def _clean_header_token(val: str) -> str:
    if "\r" in val or "\n" in val or "\x00" in val:
        return val.replace("\r", " ").replace("\n", " ").replace("\x00", "")
    return val


class _BodyTrackingReader:
    """Thin rfile wrapper that tracks how many request-body bytes the handler consumed."""

    def __init__(self, raw, remaining: int) -> None:
        self._raw = raw
        self.remaining = max(0, remaining)

    def read(self, size: int = -1) -> bytes:
        data = self._raw.read(size)
        if data:
            self.remaining = max(0, self.remaining - len(data))
        return data

    def readline(self, size: int = -1) -> bytes:
        data = self._raw.readline(size)
        if data:
            self.remaining = max(0, self.remaining - len(data))
        return data

    def __getattr__(self, name: str):
        return getattr(self._raw, name)


def _read_http_headers(rfile) -> tuple[HeaderMap | None, int | None]:
    """Read HTTP/1.x headers from a buffered binary stream until blank line."""
    pairs: list[tuple[str, str]] = []
    content_lengths: set[str] = set()
    while True:
        line = rfile.readline(MAX_HTTP_LINE_BYTES + 1)
        if len(line) > MAX_HTTP_LINE_BYTES:
            return None, 431
        if line in (b"\r\n", b"\n", b""):
            break
        if len(pairs) >= MAX_HTTP_HEADERS:
            return None, 431
        if line.endswith(b"\r\n"):
            raw_line = line[:-2]
        elif line.endswith(b"\n"):
            raw_line = line[:-1]
        else:
            raw_line = line
        if b"\r" in raw_line or b"\x00" in raw_line:
            return None, 400
        text = raw_line.decode("latin-1")
        colon = text.find(":")
        if colon <= 0:
            return None, 400
        raw_name = text[:colon]
        if any(ch.isspace() for ch in raw_name):
            return None, 400
        name = raw_name
        value = text[colon + 1 :].strip()
        if name.lower() == "content-length":
            content_lengths.add(value)
            if len(content_lengths) > 1:
                return None, 400
        pairs.append((name, value))
    return HeaderMap(pairs), None


class LiteHTTPRequestHandler(socketserver.StreamRequestHandler):
    """Minimal HTTP/1.1 request handler built directly on socketserver."""

    protocol_version = "HTTP/1.1"
    timeout = CLIENT_SOCKET_TIMEOUT_SEC
    rbufsize = -1
    wbufsize = 0

    def setup(self) -> None:
        super().setup()
        self.close_connection = True
        self.command = ""
        self.path = ""
        self.request_version = "HTTP/1.1"
        self.headers = HeaderMap()
        self._headers_buffer: list[bytes] = []
        self._headers_sent = False
        self._body_tracker: _BodyTrackingReader | None = None
        if self.connection.family in (socket.AF_INET, socket.AF_INET6):
            try:
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass

    def log_message(self, format: str, *args) -> None:
        return

    def address_string(self) -> str:
        if isinstance(self.client_address, tuple) and self.client_address:
            return str(self.client_address[0])
        return "unix-peer"

    def handle(self) -> None:
        self.close_connection = True
        self.handle_one_request()
        while not self.close_connection:
            self.handle_one_request()

    def handle_one_request(self) -> None:
        self._headers_sent = False
        try:
            raw_requestline = self.rfile.readline(MAX_HTTP_LINE_BYTES + 1)
        except (TimeoutError, OSError):
            self.close_connection = True
            return

        if not raw_requestline:
            self.close_connection = True
            return

        if len(raw_requestline) > MAX_HTTP_LINE_BYTES:
            self.close_connection = True
            self.send_error(414, "Request-URI Too Long")
            return

        if raw_requestline.endswith(b"\r\n"):
            stripped_req = raw_requestline[:-2]
        elif raw_requestline.endswith(b"\n"):
            stripped_req = raw_requestline[:-1]
        else:
            stripped_req = raw_requestline
        if b"\r" in stripped_req or b"\x00" in stripped_req:
            self.close_connection = True
            self.send_error(400, "Bad request line")
            return

        requestline = stripped_req.decode("latin-1")
        words = requestline.split()
        if len(words) == 3:
            command, path, version = words
            if not version.startswith("HTTP/"):
                self.close_connection = True
                self.send_error(400, f"Bad request version ({version!r})")
                return
            try:
                ver_parts = version.split("/", 1)[1].split(".")
                if len(ver_parts) != 2:
                    raise ValueError
                ver_tuple = (int(ver_parts[0]), int(ver_parts[1]))
            except ValueError:
                self.close_connection = True
                self.send_error(400, f"Bad request version ({version!r})")
                return
            if ver_tuple >= (2, 0):
                self.close_connection = True
                self.send_error(505, f"Invalid HTTP version ({version})")
                return
        elif len(words) == 2:
            command, path = words
            version = "HTTP/0.9"
            ver_tuple = (0, 9)
        else:
            self.close_connection = True
            self.send_error(400, f"Bad request syntax ({requestline!r})")
            return

        self.command = command
        self.path = path
        self.request_version = version
        self.close_connection = ver_tuple < (1, 1)
        self._body_tracker = None

        if ver_tuple >= (1, 0):
            try:
                headers, hdr_err = _read_http_headers(self.rfile)
            except (TimeoutError, OSError):
                self.close_connection = True
                return
            if hdr_err is not None or headers is None:
                self.close_connection = True
                self.send_error(hdr_err or 400, "Bad request headers")
                return
            self.headers = headers
            conntype = (self.headers.get("Connection") or "").lower()
            if "close" in conntype:
                self.close_connection = True
            elif "keep-alive" in conntype and ver_tuple >= (1, 0):
                self.close_connection = False
            if (self.headers.get("Transfer-Encoding") or "").strip():
                self.close_connection = True
        else:
            self.headers = HeaderMap()

        method_fn = getattr(self, f"do_{self.command}", None)
        if method_fn is None:
            self.close_connection = True
            self.send_error(501, f"Unsupported method ({self.command!r})")
            return

        orig_rfile = self.rfile
        raw_cl = (self.headers.get("Content-Length") or "").strip()
        if raw_cl:
            try:
                parsed_cl = int(raw_cl)
            except ValueError:
                self.close_connection = True
                parsed_cl = 0
            if parsed_cl > 0:
                tracker = _BodyTrackingReader(orig_rfile, parsed_cl)
                self._body_tracker = tracker
                self.rfile = tracker  # type: ignore[assignment]
            elif parsed_cl < 0:
                self.close_connection = True

        try:
            method_fn()
        except Exception as err:  # noqa: BLE001
            self.close_connection = True
            if not self._headers_sent:
                self._send_json(
                    500, {"ok": False, "error": f"Internal server error: {err}"}
                )
        finally:
            if self._body_tracker is not None and self._body_tracker.remaining > 0:
                self.close_connection = True
            self._body_tracker = None
            self.rfile = orig_rfile
        try:
            self.wfile.flush()
        except OSError:
            pass

    def send_response(self, code: int, message: str | None = None) -> None:
        reason = _clean_header_token(
            message if message is not None else HTTP_STATUS_PHRASES.get(code, "")
        )
        status_line = f"{self.protocol_version} {code} {reason}\r\n".encode(
            "latin-1", errors="replace"
        )
        self._headers_buffer = [status_line]

    def send_header(self, keyword: str, value: str) -> None:
        clean_kw = _clean_header_token(keyword)
        clean_val = _clean_header_token(value)
        self._headers_buffer.append(
            f"{clean_kw}: {clean_val}\r\n".encode("latin-1", errors="replace")
        )
        if clean_kw.lower() == "connection" and clean_val.lower() == "close":
            self.close_connection = True

    def end_headers(self) -> None:
        if (
            self._body_tracker is not None
            and self._body_tracker.remaining > 0
            and not self.close_connection
        ):
            self.close_connection = True
            has_conn_close = any(
                hdr.lower().startswith(b"connection:")
                for hdr in self._headers_buffer[1:]
            )
            if not has_conn_close:
                self._headers_buffer.append(b"Connection: close\r\n")
        self._headers_buffer.append(b"\r\n")
        payload = b"".join(self._headers_buffer)
        self._headers_buffer = []
        self._headers_sent = True
        self.wfile.write(payload)

    def send_error(self, code: int, message: str | None = None) -> None:
        reason = message if message is not None else HTTP_STATUS_PHRASES.get(code, "")
        body = f"{code} {reason}\n".encode("utf-8", errors="replace")
        self.send_response(code, reason)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
            if self.command != "HEAD" and code not in (204, 304):
                self.wfile.write(body)
        except OSError:
            self.close_connection = True

    def _has_unread_request_body(self) -> bool:
        if (self.headers.get("Transfer-Encoding") or "").strip():
            return True
        raw_len = (self.headers.get("Content-Length") or "").strip()
        if not raw_len:
            return False
        try:
            return int(raw_len) != 0
        except ValueError:
            return True

    def _send_json(
        self,
        status: int,
        body: dict,
        *,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        import json

        raw = json.dumps(body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(raw)
        except OSError:
            self.close_connection = True

    def _send_bytes(
        self,
        status: int,
        content_type: str,
        data: bytes,
        *,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        if self.close_connection:
            self.send_header("Connection", "close")
        try:
            self.end_headers()
            if self.command != "HEAD" and data:
                self.wfile.write(data)
        except OSError:
            self.close_connection = True

    def _reject_forbidden(self, message: str, *, is_connect: bool = False) -> None:
        if is_connect:
            self.close_connection = True
            self.send_error(403, message)
        else:
            if self._has_unread_request_body():
                self.close_connection = True
            self._send_json(403, {"ok": False, "error": message})

    def _authorize_request(self, *, is_connect: bool = False) -> bool:
        allowed_peer_uid = getattr(self.server, "allowed_peer_uid", None)
        if allowed_peer_uid is not None:
            peer_uid = get_unix_peer_uid(self.connection)
            if peer_uid is None or peer_uid != allowed_peer_uid:
                self._reject_forbidden(
                    "Forbidden: unauthorized Unix socket peer UID",
                    is_connect=is_connect,
                )
                return False
            return True

        expected_token = get_expected_launcher_token()
        if not expected_token:
            self._reject_forbidden(
                "Forbidden: HI0_LAUNCHER_TOKEN is not configured",
                is_connect=is_connect,
            )
            return False
        provided_token = (self.headers.get("X-Hi0-Launcher-Token") or "").strip()
        import hmac

        if not provided_token or not hmac.compare_digest(
            provided_token, expected_token
        ):
            self._reject_forbidden(
                "Forbidden: missing or invalid X-Hi0-Launcher-Token",
                is_connect=is_connect,
            )
            return False
        return True

    def _handle_connect_tunnel(
        self,
        *,
        is_allowed_port=None,
        connect_loopback=None,
        relay_sockets=None,
    ) -> None:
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

        if port_num is not None and is_allowed_port is None:
            from hi0_guest.dev_ports import _is_allowed_dev_port

            is_allowed_port = _is_allowed_dev_port

        if port_num is None or not is_allowed_port(port_num):
            self.close_connection = True
            self.send_error(403, "Forbidden tunnel target")
            return

        dial = connect_guest_loopback if connect_loopback is None else connect_loopback
        upstream: socket.socket | None = None
        try:
            upstream = dial(port_num)
        except OSError as err:
            self.close_connection = True
            self.send_error(502, f"Cannot reach guest port {port_num}: {err}")
            return

        client_sock = self.connection
        try:
            for s in (client_sock, upstream):
                try:
                    s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            try:
                client_sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                client_sock.settimeout(None)
                if relay_sockets is None:
                    from hi0_guest.dev_ports import _relay_bidirectional_sockets

                    relay_sockets = _relay_bidirectional_sockets
                relay_sockets(client_sock, upstream)
            except OSError:
                pass
        finally:
            try:
                upstream.close()
            except OSError:
                pass
            self.close_connection = True


_DEFAULT_HTTP_MAX_WORKERS = 32


class _BoundedThreadingMixIn:
    """Bounded worker pool replacement for unbounded `socketserver.ThreadingMixIn`.

    Caps concurrent handler threads at 32 so burst traffic or stalled clients cannot
    exhaust guest VM memory or thread limits, while lazily importing `concurrent.futures`
    only when the server actually starts accepting requests.
    """

    daemon_threads = True
    max_workers: int = _DEFAULT_HTTP_MAX_WORKERS

    def _get_executor(self):
        executor = getattr(self, "_hi0_executor", None)
        if executor is None:
            from concurrent.futures import ThreadPoolExecutor

            executor = ThreadPoolExecutor(
                max_workers=max(4, int(self.max_workers)),
                thread_name_prefix="hi0-http",
            )
            self._hi0_executor = executor
        return executor

    def process_request_thread(self, request, client_address) -> None:
        try:
            self.finish_request(request, client_address)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            self.handle_error(request, client_address)  # type: ignore[attr-defined]
        finally:
            self.shutdown_request(request)  # type: ignore[attr-defined]

    def process_request(self, request, client_address) -> None:
        try:
            self._get_executor().submit(
                self.process_request_thread, request, client_address
            )
        except RuntimeError:
            self.shutdown_request(request)  # type: ignore[attr-defined]

    def server_close(self) -> None:
        executor = getattr(self, "_hi0_executor", None)
        if executor is not None:
            delattr(self, "_hi0_executor")
        try:
            super().server_close()  # type: ignore[misc]
        finally:
            if executor is not None:
                try:
                    executor.shutdown(wait=False, cancel_futures=True)
                except (RuntimeError, OSError):
                    pass


class ThreadingHTTPServer(_BoundedThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True

    def server_bind(self) -> None:
        super().server_bind()
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = int(port)


if sys.platform != "win32":

    class ThreadingUnixStreamHTTPServer(
        _BoundedThreadingMixIn, socketserver.UnixStreamServer
    ):
        allow_reuse_address = True
        allowed_peer_uid: int | None = None

        def server_bind(self) -> None:
            super().server_bind()
            self.server_name = "localhost"
            self.server_port = 0
else:

    class ThreadingUnixStreamHTTPServer(_BoundedThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        allowed_peer_uid: int | None = None

        def server_bind(self) -> None:
            raise OSError("Unix domain sockets are unavailable on win32")


class UnixHTTPResponse:
    """Minimal HTTP/1.1 response reader for UnixHTTPConnection."""

    def __init__(
        self,
        conn: UnixHTTPConnection,
        rfile,
        status: int,
        reason: str,
        version: int,
        headers: HeaderMap,
        method: str,
    ) -> None:
        self._conn = conn
        self._rfile = rfile
        self.status = status
        self.reason = reason
        self.version = version
        self.headers = headers
        self._method = method
        self._body_consumed = False

        conn_hdr = (headers.get("Connection") or "").lower()
        if "close" in conn_hdr or (version < 11 and "keep-alive" not in conn_hdr):
            self.will_close = True
        else:
            self.will_close = False

        te = (headers.get("Transfer-Encoding") or "").lower()
        self._chunked = "chunked" in te
        self._length: int | None = None
        if not self._chunked:
            raw_cl = (headers.get("Content-Length") or "").strip()
            if raw_cl:
                try:
                    self._length = max(0, int(raw_cl))
                except ValueError:
                    self._length = None
        if (
            self._method != "HEAD"
            and not (100 <= self.status < 200 or self.status in (204, 304))
            and not self._chunked
            and self._length is None
        ):
            self.will_close = True

    def getheaders(self) -> list[tuple[str, str]]:
        return self.headers.items()

    def getheader(self, name: str, default: str | None = None) -> str | None:
        return self.headers.get(name, default)

    def _read_exact(self, n: int) -> bytes:
        if n <= 0:
            return b""
        chunks: list[bytes] = []
        remaining = n
        while remaining > 0:
            chunk = self._rfile.read(remaining)
            if not chunk:
                self.will_close = True
                raise IncompleteRead(b"".join(chunks), remaining)
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _read_chunked(self, limit: int) -> bytes:
        out: list[bytes] = []
        total = 0
        while True:
            line = self._rfile.readline(MAX_HTTP_LINE_BYTES + 1)
            if not line:
                self.will_close = True
                raise IncompleteRead(b"".join(out))
            if len(line) > MAX_HTTP_LINE_BYTES:
                self.will_close = True
                raise HTTPException("Chunk size line too long")
            if not line.endswith(b"\n"):
                self.will_close = True
                raise IncompleteRead(b"".join(out))
            size_str = line.split(b";", 1)[0].strip()
            try:
                size = int(size_str, 16)
            except ValueError as err:
                self.will_close = True
                raise HTTPException(f"Invalid chunk size: {line!r}") from err
            if size < 0:
                self.will_close = True
                raise HTTPException(f"Invalid chunk size: {line!r}")
            if size == 0:
                while True:
                    trailer = self._rfile.readline(MAX_HTTP_LINE_BYTES + 1)
                    if len(trailer) > MAX_HTTP_LINE_BYTES:
                        self.will_close = True
                        raise HTTPException("Chunk trailer line too long")
                    if trailer in (b"\r\n", b"\n"):
                        break
                    if not trailer:
                        self.will_close = True
                        raise IncompleteRead(b"".join(out))
                break
            if size > limit - total:
                self.will_close = True
                raise ResponseTooLarge(
                    f"Chunked response body exceeds limit ({total + size} > {limit} bytes)"
                )
            try:
                chunk_data = self._read_exact(size)
            except IncompleteRead as err:
                raise IncompleteRead(b"".join(out) + err.partial, err.expected) from err
            out.append(chunk_data)
            total += len(chunk_data)
            crlf = self._rfile.readline(MAX_HTTP_LINE_BYTES + 1)
            if crlf not in (b"\r\n", b"\n"):
                self.will_close = True
                if not crlf:
                    raise IncompleteRead(b"".join(out))
                raise HTTPException(f"Malformed chunk terminator: {crlf!r}")
        return b"".join(out)

    def _read_until_eof(self, limit: int) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            to_read = min(65536, max(1, limit - total + 1))
            chunk = self._rfile.read(to_read)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                self.will_close = True
                raise ResponseTooLarge(f"Response body exceeds limit (>{limit} bytes)")
            chunks.append(chunk)
        return b"".join(chunks)

    def read(self, max_bytes: int | None = None) -> bytes:
        if self._body_consumed:
            return b""
        self._body_consumed = True
        if self._method == "HEAD" or (
            100 <= self.status < 200 or self.status in (204, 304)
        ):
            if self.will_close:
                self._conn.close()
            return b""
        limit = MAX_RESPONSE_BODY_BYTES if max_bytes is None else max_bytes
        try:
            if self._chunked:
                data = self._read_chunked(limit)
            elif self._length is not None:
                if self._length > limit:
                    self.will_close = True
                    raise ResponseTooLarge(
                        f"Response body exceeds limit ({self._length} > {limit} bytes)"
                    )
                data = self._read_exact(self._length)
            else:
                data = self._read_until_eof(limit)
            return data
        finally:
            if self.will_close:
                self._conn.close()


class UnixHTTPConnection:
    """Persistent raw-socket HTTP/1.1 client over AF_UNIX."""

    def __init__(
        self, socket_path: str, timeout: float = UNIX_BACKEND_TIMEOUT_SEC
    ) -> None:
        self._socket_path = socket_path
        self.timeout = timeout
        self.sock: socket.socket | None = None
        self._rfile: io.BufferedReader | None = None
        self._last_method = "GET"

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock
        self._rfile = sock.makefile("rb", -1)

    def request(
        self,
        method: str,
        url: str,
        body: bytes | str | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        if self.sock is None:
            self.connect()
        assert self.sock is not None

        method_upper = _clean_header_token(method.upper())
        clean_url = _clean_header_token(url)
        self._last_method = method_upper
        req_headers = dict(headers) if headers else {}
        lower_keys = {k.lower() for k in req_headers}

        body_bytes: bytes | None
        if body is None:
            body_bytes = None
        elif isinstance(body, str):
            body_bytes = body.encode("utf-8")
        else:
            body_bytes = bytes(body)

        lines = [f"{method_upper} {clean_url} HTTP/1.1\r\n"]
        if "host" not in lower_keys:
            lines.append("Host: localhost\r\n")
        if "content-length" not in lower_keys:
            if body_bytes is not None:
                lines.append(f"Content-Length: {len(body_bytes)}\r\n")
            elif method_upper in ("POST", "PUT", "PATCH"):
                lines.append("Content-Length: 0\r\n")
        for k, v in req_headers.items():
            lines.append(f"{_clean_header_token(k)}: {_clean_header_token(v)}\r\n")
        lines.append("\r\n")

        raw_head = "".join(lines).encode("latin-1")
        self.sock.sendall(raw_head)
        if body_bytes:
            self.sock.sendall(body_bytes)

    def getresponse(self) -> UnixHTTPResponse:
        if self._rfile is None:
            raise RemoteDisconnected("Not connected")
        status_line = self._rfile.readline(MAX_HTTP_LINE_BYTES + 1)
        if not status_line:
            raise RemoteDisconnected("Remote end closed connection without response")
        if len(status_line) > MAX_HTTP_LINE_BYTES:
            raise BadStatusLine("Status line too long")

        decoded = status_line.rstrip(b"\r\n").decode("latin-1")
        parts = decoded.split(None, 2)
        if len(parts) < 2 or not parts[0].startswith("HTTP/"):
            raise BadStatusLine(decoded)
        ver_str = parts[0]
        try:
            status = int(parts[1])
        except ValueError as err:
            raise BadStatusLine(decoded) from err
        reason = parts[2] if len(parts) >= 3 else ""
        if ver_str == "HTTP/1.1":
            version = 11
        elif ver_str == "HTTP/1.0":
            version = 10
        else:
            raise BadStatusLine(decoded)

        headers, hdr_err = _read_http_headers(self._rfile)
        if hdr_err is not None or headers is None:
            raise HTTPException(f"Malformed backend response headers ({hdr_err})")

        return UnixHTTPResponse(
            self,
            self._rfile,
            status,
            reason,
            version,
            headers,
            self._last_method,
        )

    def close(self) -> None:
        rfile, sock = self._rfile, self.sock
        self._rfile = None
        self.sock = None
        for obj in (rfile, sock):
            if obj is not None:
                try:
                    obj.close()
                except OSError:
                    pass
