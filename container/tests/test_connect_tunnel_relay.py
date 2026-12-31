"""Tests for shared non-blocking CONNECT tunnel selector relay and keep-alive shedding."""

from __future__ import annotations

import http.client
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if CONTAINER_DIR not in sys.path:
    sys.path.insert(0, CONTAINER_DIR)

import guest_launcher
from hi0_guest import auth_proxy, dev_ports, http_lite


def _open_connect_tunnel(
    port: int, target: str, token: str | None
) -> tuple[socket.socket, bytes]:
    sock = socket.create_connection(("127.0.0.1", port), timeout=3.0)
    lines = [
        f"CONNECT {target} HTTP/1.1",
        f"Host: 127.0.0.1:{port}",
    ]
    if token is not None:
        lines.append(f"X-Hi0-Launcher-Token: {token}")
    sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("ascii"))
    sock.settimeout(3.0)
    head = b""
    while b"\r\n\r\n" not in head:
        chunk = sock.recv(4096)
        if not chunk:
            break
        head += chunk
    return sock, head


class _EchoUpstreamServer:
    """Simple multi-client loopback TCP echo server for CONNECT tunnel tests."""

    def __init__(self) -> None:
        self._stop = threading.Event()
        self._srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._srv.bind(("127.0.0.1", 0))
        self._srv.listen(128)
        self._srv.settimeout(0.1)
        self.port = self._srv.getsockname()[1]
        self._conns: list[socket.socket] = []
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._srv.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with self._lock:
                self._conns.append(conn)
            threading.Thread(target=self._serve_conn, args=(conn,), daemon=True).start()

    def _serve_conn(self, conn: socket.socket) -> None:
        try:
            conn.settimeout(0.2)
            while not self._stop.is_set():
                try:
                    data = conn.recv(65536)
                except TimeoutError:
                    continue
                if not data:
                    break
                conn.sendall(data)
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def close(self) -> None:
        self._stop.set()
        try:
            self._srv.close()
        except OSError:
            pass
        with self._lock:
            conns = list(self._conns)
            self._conns.clear()
        for c in conns:
            try:
                c.close()
            except OSError:
                pass
        self._thread.join(timeout=2.0)


class _HealthUnixBackend:
    """Minimal AF_UNIX HTTP/1.1 backend serving GET /health?view=live."""

    def __init__(self, sock_path: str) -> None:
        self.sock_path = sock_path
        self._stop = threading.Event()
        self._srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._srv.bind(sock_path)
        self._srv.listen(64)
        self._srv.settimeout(0.1)
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()

    def _accept_loop(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._srv.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(conn,), daemon=True).start()

    def _handle(self, conn: socket.socket) -> None:
        body = b'{"ok":true,"view":"live"}'
        resp = (
            f"HTTP/1.1 200 OK\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\n\r\n"
        ).encode("ascii") + body
        try:
            conn.settimeout(0.5)
            while not self._stop.is_set():
                buf = b""
                while b"\r\n\r\n" not in buf:
                    try:
                        chunk = conn.recv(4096)
                    except TimeoutError:
                        if self._stop.is_set():
                            return
                        continue
                    if not chunk:
                        return
                    buf += chunk
                conn.sendall(resp)
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass

    def close(self) -> None:
        self._stop.set()
        try:
            self._srv.close()
        except OSError:
            pass
        self._thread.join(timeout=2.0)


class TunnelRelayHubUnitTests(unittest.TestCase):
    def test_hub_half_close_backpressure_and_idle_timeout(self) -> None:
        hub = dev_ports.TunnelRelayHub(max_tunnels=8, max_buf_bytes=4096)
        try:
            # Lazy startup: no thread until first tunnel
            self.assertIsNone(hub._thread)

            # 1. Half-close flushes buffered bytes before SHUT_WR and allows reply
            a_client, a_relay = socket.socketpair()
            b_relay, b_server = socket.socketpair()
            self.assertTrue(hub.add_tunnel(a_relay, b_relay, idle_timeout=2.0))
            self.assertIsNotNone(hub._thread)
            with a_client, b_server:
                a_client.sendall(b"half-close-request")
                a_client.shutdown(socket.SHUT_WR)
                b_server.settimeout(2.0)
                req = bytearray()
                while True:
                    chunk = b_server.recv(4096)
                    if not chunk:
                        break
                    req.extend(chunk)
                self.assertEqual(bytes(req), b"half-close-request")

                b_server.sendall(b"half-close-response")
                b_server.shutdown(socket.SHUT_WR)
                a_client.settimeout(2.0)
                resp = bytearray()
                while True:
                    chunk = a_client.recv(4096)
                    if not chunk:
                        break
                    resp.extend(chunk)
                self.assertEqual(bytes(resp), b"half-close-response")

            deadline = time.monotonic() + 2.0
            while hub.active_count > 0 and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertEqual(hub.active_count, 0)

            # 2. Backpressure transfers 128 KiB intact with 4 KiB buffer cap
            a_c2, a_r2 = socket.socketpair()
            b_r2, b_s2 = socket.socketpair()
            payload = b"B" * (128 * 1024)
            self.assertTrue(
                hub.add_tunnel(a_r2, b_r2, idle_timeout=3.0, max_buf_bytes=4096)
            )
            with a_c2, b_s2:

                def _send() -> None:
                    a_c2.sendall(payload)
                    a_c2.shutdown(socket.SHUT_WR)

                t_send = threading.Thread(target=_send, daemon=True)
                t_send.start()
                time.sleep(0.04)
                b_s2.settimeout(3.0)
                got = bytearray()
                while True:
                    part = b_s2.recv(4096)
                    if not part:
                        break
                    got.extend(part)
                b_s2.shutdown(socket.SHUT_WR)
                t_send.join(timeout=3.0)
                self.assertEqual(bytes(got), payload)

            # 3. Idle timeout closes silent tunnel cleanly
            a_idle, a_idle_r = socket.socketpair()
            b_idle_r, b_idle = socket.socketpair()
            self.assertTrue(hub.add_tunnel(a_idle_r, b_idle_r, idle_timeout=0.12))
            with a_idle, b_idle:
                a_idle.settimeout(2.0)
                t0 = time.monotonic()
                self.assertEqual(a_idle.recv(1024), b"")
                elapsed = time.monotonic() - t0
                self.assertGreaterEqual(elapsed, 0.08)
                self.assertLess(elapsed, 1.5)
        finally:
            hub.close()


class ConnectTunnelRelayIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.token = "relay-integration-token-0123456789"
        self.echo = _EchoUpstreamServer()
        self.sock_path = os.path.join(self.tmp.name, "backend.sock")
        self.backend = _HealthUnixBackend(self.sock_path)

    def tearDown(self) -> None:
        self.backend.close()
        self.echo.close()
        self.tmp.cleanup()

    def _start_auth_proxy(
        self,
    ) -> tuple[auth_proxy.AuthProxyHTTPServer, int, threading.Thread]:
        srv = auth_proxy.AuthProxyHTTPServer(
            ("127.0.0.1", 0), auth_proxy.AuthProxyHandler
        )
        srv.backend_socket = self.sock_path
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        return srv, port, t

    def test_64_open_tunnels_and_keepalive_do_not_starve_health_probes(self) -> None:
        srv, port, _ = self._start_auth_proxy()
        tunnels: list[socket.socket] = []
        keepalives: list[http.client.HTTPConnection] = []
        headers = {"X-Hi0-Launcher-Token": self.token}
        try:
            with mock.patch.object(http_lite, "_LAUNCHER_TOKEN", self.token):
                # Relay must not be initialized before first CONNECT
                self.assertIsNone(srv._hi0_tunnel_relay)

                # Open 64 concurrent CONNECT tunnels (> 2x the 32-worker pool)
                for _ in range(64):
                    s, head = _open_connect_tunnel(
                        port, f"/dev/tunnel/{self.echo.port}", self.token
                    )
                    self.assertIn(b" 200 ", head.splitlines()[0])
                    tunnels.append(s)

                # Hold 16 idle HTTP/1.1 keep-alive connections simultaneously
                for _ in range(16):
                    ka = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                    ka.request("GET", "/health?view=live", headers=headers)
                    r = ka.getresponse()
                    self.assertEqual(r.status, 200)
                    _ = r.read()
                    keepalives.append(ka)

                # Control-plane GET /health?view=live must stay responsive (never 4000ms timeout)
                latencies_ms: list[float] = []
                for _ in range(10):
                    t0 = time.perf_counter()
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                    try:
                        conn.request("GET", "/health?view=live", headers=headers)
                        resp = conn.getresponse()
                        body = json.loads(resp.read().decode("utf-8"))
                        self.assertEqual(resp.status, 200)
                        self.assertTrue(body["ok"])
                    finally:
                        conn.close()
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)

                latencies_ms.sort()
                self.assertLess(latencies_ms[-1], 250.0)

                # Verify tunnels are genuinely active and relaying data
                for idx in (0, 31, 63):
                    msg = f"ping-{idx}".encode("ascii")
                    tunnels[idx].sendall(msg)
                    self.assertEqual(tunnels[idx].recv(64), msg)
        finally:
            for ka in keepalives:
                ka.close()
            for s in tunnels:
                s.close()
            srv.shutdown()
            srv.server_close()

    def test_max_active_tunnels_cap_returns_503_and_recovers(self) -> None:
        srv, port, _ = self._start_auth_proxy()
        tunnels: list[socket.socket] = []
        headers = {"X-Hi0-Launcher-Token": self.token}
        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", self.token),
                mock.patch.dict(os.environ, {"HI0_MAX_ACTIVE_TUNNELS": "4"}),
            ):
                for _ in range(4):
                    s, head = _open_connect_tunnel(
                        port, f"/dev/tunnel/{self.echo.port}", self.token
                    )
                    self.assertIn(b" 200 ", head.splitlines()[0])
                    tunnels.append(s)

                # 5th tunnel exceeds cap -> HTTP 503 with Connection: close
                over_sock, over_head = _open_connect_tunnel(
                    port, f"/dev/tunnel/{self.echo.port}", self.token
                )
                with over_sock:
                    self.assertIn(b" 503 ", over_head.splitlines()[0])
                    self.assertIn(b"connection: close", over_head.lower())

                # Existing tunnels and control-plane HTTP keep working
                tunnels[0].sendall(b"still-alive")
                self.assertEqual(tunnels[0].recv(64), b"still-alive")
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                try:
                    conn.request("GET", "/health?view=live", headers=headers)
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    _ = resp.read()
                finally:
                    conn.close()

                # Closing one tunnel frees a slot for a new tunnel
                tunnels.pop().close()
                deadline = time.monotonic() + 2.0
                relay = srv._hi0_tunnel_relay
                assert relay is not None
                while relay.active_count >= 4 and time.monotonic() < deadline:  # type: ignore[attr-defined]
                    time.sleep(0.01)

                new_sock, new_head = _open_connect_tunnel(
                    port, f"/dev/tunnel/{self.echo.port}", self.token
                )
                tunnels.append(new_sock)
                self.assertIn(b" 200 ", new_head.splitlines()[0])
        finally:
            for s in tunnels:
                s.close()
            srv.shutdown()
            srv.server_close()

    def test_worker_pressure_sheds_keep_alive_above_50_percent(self) -> None:
        class _SmallPoolServer(http_lite.ThreadingHTTPServer):
            max_workers = 8

        class _OkHandler(http_lite.LiteHTTPRequestHandler):
            def do_GET(self) -> None:
                self._send_json(200, {"ok": True})

        srv = _SmallPoolServer(("127.0.0.1", 0), _OkHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        held: list[http.client.HTTPConnection] = []
        try:
            # First 4 keep-alive connections (<= 50% of 8) do NOT shed keep-alive
            for _ in range(4):
                c = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                c.request("GET", "/ping")
                r = c.getresponse()
                self.assertEqual(r.status, 200)
                self.assertIsNone(r.getheader("Connection"))
                _ = r.read()
                held.append(c)

            # 5th concurrent connection (> 50% of 8) MUST send Connection: close
            c5 = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
            try:
                c5.request("GET", "/ping")
                r5 = c5.getresponse()
                self.assertEqual(r5.status, 200)
                self.assertEqual((r5.getheader("Connection") or "").lower(), "close")
                _ = r5.read()
            finally:
                c5.close()
        finally:
            for c in held:
                c.close()
            srv.shutdown()
            srv.server_close()

    def test_direct_mode_threading_server_hands_off_tunnels_and_closes_on_shutdown(
        self,
    ) -> None:
        srv = guest_launcher.ThreadingHTTPServer(
            ("127.0.0.1", 0), guest_launcher.Handler
        )
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        tunnels: list[socket.socket] = []
        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", self.token),
                mock.patch.object(guest_launcher, "_LAUNCHER_TOKEN", self.token),
                mock.patch.object(
                    guest_launcher, "status_payload", return_value={"ok": True}
                ),
            ):
                for _ in range(40):
                    s, head = _open_connect_tunnel(
                        port, f"/dev/tunnel/{self.echo.port}", self.token
                    )
                    self.assertIn(b" 200 ", head.splitlines()[0])
                    tunnels.append(s)

                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
                try:
                    conn.request(
                        "GET",
                        "/health?view=live",
                        headers={"X-Hi0-Launcher-Token": self.token},
                    )
                    resp = conn.getresponse()
                    self.assertEqual(resp.status, 200)
                    _ = resp.read()
                finally:
                    conn.close()

                # server_close() must close all active relayed tunnels cleanly
                srv.shutdown()
                srv.server_close()
                tunnels[0].settimeout(2.0)
                self.assertEqual(tunnels[0].recv(64), b"")
        finally:
            for s in tunnels:
                s.close()
            srv.shutdown()
            srv.server_close()

    def test_unauthorized_and_disallowed_ports_return_403_before_dial(self) -> None:
        srv, port, _ = self._start_auth_proxy()
        dialed_ports: list[int] = []

        def _spy_dial(port_num: int, timeout: float = 3.0) -> socket.socket:
            dialed_ports.append(port_num)
            return http_lite.connect_guest_loopback(port_num, timeout=timeout)

        try:
            with (
                mock.patch.object(http_lite, "_LAUNCHER_TOKEN", self.token),
                mock.patch.object(auth_proxy, "connect_guest_loopback", _spy_dial),
            ):
                # Missing and wrong token -> 403
                for bad_tok in (None, "wrong-token"):
                    s, head = _open_connect_tunnel(
                        port, f"/dev/tunnel/{self.echo.port}", bad_tok
                    )
                    with s:
                        self.assertIn(b" 403 ", head.splitlines()[0])

                # Disallowed ports -> 403
                for forbidden_port in (48080, 48081, 48082, 9222, 9299):
                    s, head = _open_connect_tunnel(
                        port, f"/dev/tunnel/{forbidden_port}", self.token
                    )
                    with s:
                        self.assertIn(b" 403 ", head.splitlines()[0])

                self.assertEqual(dialed_ports, [])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_auth_proxy_subprocess_exits_cleanly_on_shutdown_fd_and_sigterm(
        self,
    ) -> None:
        auth_proxy_script = os.path.join(CONTAINER_DIR, "hi0_guest", "auth_proxy.py")
        for mode in ("shutdown_fd", "sigterm"):
            probe_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            probe_sock.bind(("127.0.0.1", 0))
            proxy_port = probe_sock.getsockname()[1]
            probe_sock.close()

            r_fd, w_fd = os.pipe()
            env = os.environ.copy()
            env["HI0_LAUNCHER_TOKEN"] = self.token
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    auth_proxy_script,
                    "--backend-socket",
                    self.sock_path,
                    "--port",
                    str(proxy_port),
                    "--shutdown-fd",
                    str(r_fd),
                ],
                pass_fds=(r_fd,),
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            os.close(r_fd)
            tunnel_sock: socket.socket | None = None
            try:
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    try:
                        tunnel_sock, head = _open_connect_tunnel(
                            proxy_port, f"/dev/tunnel/{self.echo.port}", self.token
                        )
                        if b" 200 " in head.splitlines()[0]:
                            break
                    except OSError:
                        time.sleep(0.05)
                assert tunnel_sock is not None
                tunnel_sock.sendall(b"before-exit")
                self.assertEqual(tunnel_sock.recv(64), b"before-exit")

                if mode == "shutdown_fd":
                    os.close(w_fd)
                    w_fd = -1
                else:
                    proc.send_signal(signal.SIGTERM)

                rc = proc.wait(timeout=5.0)
                self.assertEqual(rc, 0, f"auth_proxy failed clean exit on {mode}")
                tunnel_sock.settimeout(2.0)
                self.assertEqual(tunnel_sock.recv(64), b"")
            finally:
                if tunnel_sock is not None:
                    tunnel_sock.close()
                if w_fd >= 0:
                    os.close(w_fd)
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=2.0)
                if proc.stderr is not None:
                    proc.stderr.close()


if __name__ == "__main__":
    unittest.main()
