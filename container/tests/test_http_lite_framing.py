import http.client
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher
from hi0_guest import auth_proxy, http_lite


class _DummyConn:
    def __init__(self) -> None:
        self.closed = False

    def close(self) -> None:
        self.closed = True


class HttpLiteFramingUnitTests(unittest.TestCase):
    def _make_response(
        self,
        raw_body: bytes,
        headers: list[tuple[str, str]],
        *,
        status: int = 200,
        method: str = "GET",
    ) -> tuple[http_lite.UnixHTTPResponse, _DummyConn]:
        conn = _DummyConn()
        rfile = io.BytesIO(raw_body)
        resp = http_lite.UnixHTTPResponse(
            conn,  # type: ignore[arg-type]
            rfile,
            status,
            "OK",
            11,
            http_lite.HeaderMap(headers),
            method,
        )
        return resp, conn

    def test_fixed_length_truncated_raises_incomplete_read_and_closes_conn(
        self,
    ) -> None:
        resp, conn = self._make_response(
            b'{"ok": tr',
            [("Content-Length", "20"), ("Content-Type", "application/json")],
        )
        with self.assertRaises(http_lite.IncompleteRead) as ctx:
            resp.read()
        self.assertEqual(ctx.exception.partial, b'{"ok": tr')
        self.assertEqual(ctx.exception.expected, 11)
        self.assertTrue(resp.will_close)
        self.assertTrue(conn.closed)

    def test_chunked_truncated_mid_chunk_raises_incomplete_read(self) -> None:
        resp, conn = self._make_response(
            b"5\r\nhello\r\n6\r\nwor",
            [("Transfer-Encoding", "chunked")],
        )
        with self.assertRaises(http_lite.IncompleteRead) as ctx:
            resp.read()
        self.assertEqual(ctx.exception.partial, b"hellowor")
        self.assertEqual(ctx.exception.expected, 3)
        self.assertTrue(resp.will_close)
        self.assertTrue(conn.closed)

    def test_chunked_eof_before_zero_terminator_raises_incomplete_read(self) -> None:
        resp, conn = self._make_response(
            b"5\r\nhello\r\n",
            [("Transfer-Encoding", "chunked")],
        )
        with self.assertRaises(http_lite.IncompleteRead) as ctx:
            resp.read()
        self.assertEqual(ctx.exception.partial, b"hello")
        self.assertTrue(resp.will_close)
        self.assertTrue(conn.closed)

    def test_chunked_eof_after_zero_chunk_without_crlf_raises_incomplete_read(
        self,
    ) -> None:
        resp, conn = self._make_response(
            b"5\r\nhello\r\n0\r\n",
            [("Transfer-Encoding", "chunked")],
        )
        with self.assertRaises(http_lite.IncompleteRead) as ctx:
            resp.read()
        self.assertEqual(ctx.exception.partial, b"hello")
        self.assertTrue(resp.will_close)
        self.assertTrue(conn.closed)

    def test_chunked_complete_response_succeeds_and_preserves_keepalive(self) -> None:
        resp, conn = self._make_response(
            b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
            [("Transfer-Encoding", "chunked")],
        )
        self.assertEqual(resp.read(), b"hello world")
        self.assertFalse(resp.will_close)
        self.assertFalse(conn.closed)

    def test_response_too_large_fixed_length_chunked_and_unsized(self) -> None:
        with mock.patch.object(http_lite, "MAX_RESPONSE_BODY_BYTES", 16):
            # Fixed-length over limit
            resp_fixed, conn_fixed = self._make_response(
                b"x" * 17, [("Content-Length", "17")]
            )
            with self.assertRaises(http_lite.ResponseTooLarge):
                resp_fixed.read()
            self.assertTrue(resp_fixed.will_close)
            self.assertTrue(conn_fixed.closed)

            # Fixed-length at exact limit succeeds
            resp_fixed_ok, conn_fixed_ok = self._make_response(
                b"x" * 16, [("Content-Length", "16")]
            )
            self.assertEqual(resp_fixed_ok.read(), b"x" * 16)
            self.assertFalse(conn_fixed_ok.closed)

            # Chunked over limit across multiple chunks
            resp_chunked, conn_chunked = self._make_response(
                b"a\r\n0123456789\r\n7\r\nabcdefg\r\n0\r\n\r\n",
                [("Transfer-Encoding", "chunked")],
            )
            with self.assertRaises(http_lite.ResponseTooLarge):
                resp_chunked.read()
            self.assertTrue(resp_chunked.will_close)
            self.assertTrue(conn_chunked.closed)

            # Chunked at exact limit succeeds
            resp_chunked_ok, _ = self._make_response(
                b"a\r\n0123456789\r\n6\r\nabcdef\r\n0\r\n\r\n",
                [("Transfer-Encoding", "chunked")],
            )
            self.assertEqual(resp_chunked_ok.read(), b"0123456789abcdef")

            # Unsized EOF over limit
            resp_unsized, conn_unsized = self._make_response(b"z" * 17, [])
            with self.assertRaises(http_lite.ResponseTooLarge):
                resp_unsized.read()
            self.assertTrue(resp_unsized.will_close)
            self.assertTrue(conn_unsized.closed)

            # Unsized EOF at exact limit succeeds
            resp_unsized_ok, conn_unsized_ok = self._make_response(b"z" * 16, [])
            self.assertEqual(resp_unsized_ok.read(), b"z" * 16)
            self.assertTrue(conn_unsized_ok.closed)

            # HEAD with large Content-Length has no body and succeeds
            resp_head, _ = self._make_response(
                b"", [("Content-Length", "999999")], method="HEAD"
            )
            self.assertEqual(resp_head.read(), b"")

    def test_max_response_body_bytes_env_override(self) -> None:
        with mock.patch.dict(os.environ, {"HI0_MAX_RESPONSE_BODY_BYTES": "1048576"}):
            self.assertEqual(http_lite._default_max_response_body_bytes(), 1048576)
        with mock.patch.dict(os.environ, {"HI0_MAX_RESPONSE_BODY_BYTES": "invalid"}):
            self.assertEqual(
                http_lite._default_max_response_body_bytes(), 32 * 1024 * 1024
            )


class HttpLiteErrorBoundaryTests(unittest.TestCase):
    def test_send_json_suppresses_broken_pipe_and_connection_reset(self) -> None:
        for exc_cls in (BrokenPipeError, ConnectionResetError):
            handler = http_lite.LiteHTTPRequestHandler.__new__(
                http_lite.LiteHTTPRequestHandler
            )
            handler.protocol_version = "HTTP/1.1"
            handler.close_connection = False
            handler._headers_buffer = []
            handler._headers_sent = False
            handler._body_tracker = None

            class _FailingWriter:
                def __init__(self, error_type: type[OSError]) -> None:
                    self._error_type = error_type

                def write(self, _data: bytes) -> int:
                    raise self._error_type("client disconnected")

            handler.wfile = _FailingWriter(exc_cls)  # type: ignore[assignment]
            handler._send_json(200, {"ok": True})
            self.assertTrue(handler.close_connection)

    def test_handle_one_request_catches_uncaught_exceptions_before_and_after_headers(
        self,
    ) -> None:
        class FlakyHandler(http_lite.LiteHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path == "/boom-unsent":
                    raise RuntimeError("boom before headers")
                if self.path == "/boom-buffered":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    raise RuntimeError("boom after send_response")
                if self.path == "/boom-committed":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", "50")
                    self.end_headers()
                    self.wfile.write(b'{"partial":')
                    raise RuntimeError("boom after end_headers")
                self._send_json(200, {"ok": True})

        srv = http_lite.ThreadingHTTPServer(("127.0.0.1", 0), FlakyHandler)
        port = srv.server_address[1]
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            # 1. Uncaught exception before headers -> JSON HTTP 500 + Connection: close
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("GET", "/boom-unsent")
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 500)
                self.assertEqual(resp.getheader("Connection"), "close")
                self.assertFalse(body["ok"])
                self.assertIn("boom before headers", body["error"])
            finally:
                conn.close()

            # 2. Uncaught exception after send_response (unsent) -> clean JSON HTTP 500
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.request("GET", "/boom-buffered")
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 500)
                self.assertEqual(resp.getheader("Connection"), "close")
                self.assertFalse(body["ok"])
                self.assertIn("boom after send_response", body["error"])
            finally:
                conn.close()

            # 3. Uncaught exception after end_headers -> socket closes without trailing 500
            with socket.create_connection(("127.0.0.1", port), timeout=5) as s:
                s.sendall(b"GET /boom-committed HTTP/1.1\r\nHost: localhost\r\n\r\n")
                chunks = bytearray()
                while True:
                    chunk = s.recv(4096)
                    if not chunk:
                        break
                    chunks.extend(chunk)
                raw = chunks.decode("latin-1")
                self.assertTrue(raw.startswith("HTTP/1.1 200 OK\r\n"))
                self.assertTrue(raw.endswith('{"partial":'))
                self.assertNotIn("HTTP/1.1 500", raw)
        finally:
            srv.shutdown()
            srv.server_close()


class AuthProxyFramingIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_auth_proxy_maps_framing_errors_to_502_and_never_reuses_broken_sockets(
        self,
    ) -> None:
        token_val = "framing-proxy-token-1234567890"
        sock_path = os.path.join(self.tmp.name, "raw_backend.sock")
        accept_count = {"n": 0}
        stop_event = threading.Event()

        server_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server_sock.bind(sock_path)
        server_sock.listen(16)
        server_sock.settimeout(0.1)

        def _serve_backend() -> None:
            while not stop_event.is_set():
                try:
                    client, _ = server_sock.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                accept_count["n"] += 1
                try:
                    client.settimeout(2.0)
                    while not stop_event.is_set():
                        data = b""
                        while b"\r\n\r\n" not in data:
                            part = client.recv(4096)
                            if not part:
                                break
                            data += part
                        if not data:
                            break
                        req_line = data.split(b"\r\n", 1)[0].decode("latin-1")
                        path = req_line.split()[1]
                        if path == "/ok":
                            body = b'{"ok": true}'
                            client.sendall(
                                f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n".encode(
                                    "ascii"
                                )
                                + body
                            )
                            continue
                        if path == "/truncated-fixed":
                            client.sendall(
                                b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"ok": tr'
                            )
                            break
                        if path == "/truncated-chunked":
                            client.sendall(
                                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"
                            )
                            break
                        if path == "/oversized-fixed":
                            client.sendall(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 128\r\n\r\n"
                                + (b"a" * 128)
                            )
                            break
                        if path == "/oversized-unsized":
                            client.sendall(b"HTTP/1.1 200 OK\r\n\r\n" + (b"b" * 128))
                            break
                        if path == "/bad-status":
                            client.sendall(b"GARBAGE_STATUS_LINE\r\n\r\n")
                            break
                        if path == "/disconnect":
                            break
                except OSError:
                    pass
                finally:
                    client.close()

        backend_thread = threading.Thread(target=_serve_backend, daemon=True)
        backend_thread.start()

        proxy_srv = auth_proxy.AuthProxyHTTPServer(
            ("127.0.0.1", 0), auth_proxy.AuthProxyHandler
        )
        proxy_srv.backend_socket = sock_path
        proxy_port = proxy_srv.server_address[1]
        proxy_thread = threading.Thread(target=proxy_srv.serve_forever, daemon=True)
        proxy_thread.start()

        headers = {"X-Hi0-Launcher-Token": token_val}
        try:
            with (
                mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": token_val}),
                mock.patch.object(http_lite, "MAX_RESPONSE_BODY_BYTES", 64),
            ):
                http_lite.reset_launcher_token_cache()
                conn = http.client.HTTPConnection("127.0.0.1", proxy_port, timeout=5)
                try:
                    # Healthy keep-alive requests reuse 1 Unix socket
                    for _ in range(3):
                        conn.request("GET", "/ok", headers=headers)
                        r = conn.getresponse()
                        self.assertEqual(r.status, 200)
                        self.assertEqual(
                            json.loads(r.read().decode("utf-8")), {"ok": True}
                        )
                    self.assertEqual(accept_count["n"], 1)

                    # Framing errors return JSON 502 and discard the broken Unix socket
                    for bad_path in (
                        "/truncated-fixed",
                        "/truncated-chunked",
                        "/oversized-fixed",
                        "/oversized-unsized",
                        "/bad-status",
                    ):
                        before_accepts = accept_count["n"]
                        conn.request("GET", bad_path, headers=headers)
                        r = conn.getresponse()
                        payload = json.loads(r.read().decode("utf-8"))
                        self.assertEqual(r.status, 502, f"Expected 502 for {bad_path}")
                        self.assertFalse(payload["ok"])
                        self.assertIn("error", payload)

                        # Subsequent /ok must open a fresh Unix socket (broken socket not pooled)
                        conn.request("GET", "/ok", headers=headers)
                        r_ok = conn.getresponse()
                        self.assertEqual(r_ok.status, 200)
                        _ = r_ok.read()
                        self.assertGreater(
                            accept_count["n"],
                            before_accepts,
                            f"Broken Unix socket was reused after {bad_path}",
                        )

                    # RemoteDisconnected maps to JSON 503
                    conn.request("GET", "/disconnect", headers=headers)
                    r_disc = conn.getresponse()
                    payload_disc = json.loads(r_disc.read().decode("utf-8"))
                    self.assertEqual(r_disc.status, 503)
                    self.assertFalse(payload_disc["ok"])
                finally:
                    conn.close()
        finally:
            http_lite.reset_launcher_token_cache()
            stop_event.set()
            proxy_srv.shutdown()
            proxy_srv.server_close()
            server_sock.close()
            backend_thread.join(timeout=2.0)


class GuestLauncherRouteGuardTests(unittest.TestCase):
    def test_health_issues_clipboard_theme_return_json_500_on_exception(self) -> None:
        token_val = "route-guard-token-abcdef"
        srv = http_lite.ThreadingHTTPServer(("127.0.0.1", 0), guest_launcher.Handler)
        port = srv.server_address[1]
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()

        headers = {"X-Hi0-Launcher-Token": token_val}
        try:
            with (
                mock.patch.dict(os.environ, {"HI0_LAUNCHER_TOKEN": token_val}),
                mock.patch.object(
                    guest_launcher,
                    "status_payload",
                    side_effect=RuntimeError("health failed"),
                ),
                mock.patch.object(
                    guest_launcher,
                    "get_recent_launch_issues",
                    side_effect=RuntimeError("issues failed"),
                ),
                mock.patch.object(
                    guest_launcher,
                    "set_clipboard",
                    side_effect=RuntimeError("clipboard failed"),
                ),
                mock.patch.object(
                    guest_launcher,
                    "_load_hi0_guest_symbol",
                    return_value=mock.Mock(side_effect=RuntimeError("theme failed")),
                ),
            ):
                http_lite.reset_launcher_token_cache()
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                try:
                    conn.request("GET", "/health", headers=headers)
                    r_health = conn.getresponse()
                    b_health = json.loads(r_health.read().decode("utf-8"))
                    self.assertEqual(r_health.status, 500)
                    self.assertEqual(b_health, {"ok": False, "error": "health failed"})

                    conn.request("GET", "/launch/issues?app=foot", headers=headers)
                    r_issues = conn.getresponse()
                    b_issues = json.loads(r_issues.read().decode("utf-8"))
                    self.assertEqual(r_issues.status, 500)
                    self.assertEqual(
                        b_issues,
                        {"ok": False, "error": "issues failed", "issues": []},
                    )

                    cb_body = json.dumps({"text": "hello"}).encode("utf-8")
                    conn.request(
                        "POST",
                        "/clipboard",
                        body=cb_body,
                        headers={**headers, "Content-Type": "application/json"},
                    )
                    r_cb = conn.getresponse()
                    b_cb = json.loads(r_cb.read().decode("utf-8"))
                    self.assertEqual(r_cb.status, 500)
                    self.assertEqual(b_cb, {"ok": False, "error": "clipboard failed"})

                    theme_body = json.dumps({"theme": "dark"}).encode("utf-8")
                    conn.request(
                        "POST",
                        "/theme",
                        body=theme_body,
                        headers={**headers, "Content-Type": "application/json"},
                    )
                    r_theme = conn.getresponse()
                    b_theme = json.loads(r_theme.read().decode("utf-8"))
                    self.assertEqual(r_theme.status, 500)
                    self.assertEqual(b_theme, {"ok": False, "error": "theme failed"})
                finally:
                    conn.close()
        finally:
            http_lite.reset_launcher_token_cache()
            srv.shutdown()
            srv.server_close()

    def test_cold_import_auth_proxy_and_guest_launcher_under_budget(self) -> None:
        probe = f"""
import sys, time
sys.path.insert(0, {CONTAINER_DIR!r})
t0 = time.perf_counter()
import hi0_guest.http_lite
import hi0_guest.auth_proxy
t1 = time.perf_counter()
import guest_launcher
t2 = time.perf_counter()
forbidden = [
    "http.client",
    "http.server",
    "urllib.parse",
    "typing",
    "contextlib",
    "json",
    "re",
    "ctypes",
]
loaded = [m for m in forbidden if m in sys.modules]
import json
print(json.dumps({{
    "auth_proxy_ms": (t1 - t0) * 1000.0,
    "guest_launcher_ms": (t2 - t1) * 1000.0,
    "loaded": loaded,
    "pkg_re_ok": bool(guest_launcher.PKG_NAME_RE.match("foot")),
    "x11_pats_count": len(guest_launcher.X11_FAILURE_PATTERNS),
}}))
"""
        proc = subprocess.run(
            [sys.executable, "-B", "-I", "-c", probe],
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        data = json.loads(proc.stdout)
        self.assertEqual(data["loaded"], [])
        self.assertTrue(data["pkg_re_ok"])
        self.assertEqual(data["x11_pats_count"], 14)
        self.assertLess(data["auth_proxy_ms"], 60.0)
        self.assertLess(data["guest_launcher_ms"], 60.0)

    def test_unix_http_connection_request_sends_head_and_body_separately(self) -> None:
        sent_chunks: list[bytes] = []

        class _FakeSock:
            def sendall(self, data: bytes) -> None:
                sent_chunks.append(data)

        conn = http_lite.UnixHTTPConnection("/tmp/unused.sock", timeout=1.0)
        conn.sock = _FakeSock()  # type: ignore[assignment]
        payload = b"\x89PNG\r\n\x1a\n" + b"Z" * 1024
        conn.request(
            "POST",
            "/clipboard",
            body=payload,
            headers={"Content-Type": "image/png"},
        )
        self.assertEqual(len(sent_chunks), 2)
        self.assertTrue(sent_chunks[0].startswith(b"POST /clipboard HTTP/1.1\r\n"))
        self.assertTrue(sent_chunks[0].endswith(b"\r\n\r\n"))
        self.assertIs(sent_chunks[1], payload)

    def test_head_send_json_omits_body(self) -> None:
        import http.client

        class _HeadJsonHandler(http_lite.LiteHTTPRequestHandler):
            def do_HEAD(self) -> None:
                self._send_json(200, {"ok": True, "text": "secret"})

        srv = http_lite.ThreadingHTTPServer(("127.0.0.1", 0), _HeadJsonHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
            conn.request("HEAD", "/clipboard")
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 200)
            self.assertEqual(body, b"")
            self.assertGreater(int(resp.getheader("Content-Length") or "0"), 0)
            conn.close()
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
