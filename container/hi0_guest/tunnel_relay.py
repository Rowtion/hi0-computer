"""Shared non-blocking selector relay hub for established CONNECT dev-port tunnels."""

from __future__ import annotations

import contextlib
import os
import selectors
import socket
import threading
import time
from collections import deque

from . import launcher_attr

DEFAULT_MAX_ACTIVE_TUNNELS = 256
_WAKE_SENTINEL = object()


def _default_max_active_tunnels() -> int:
    raw = (os.environ.get("HI0_MAX_ACTIVE_TUNNELS") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return DEFAULT_MAX_ACTIVE_TUNNELS


def _resolve_idle_timeout(idle_timeout: float | None) -> float:
    if idle_timeout is not None:
        return max(0.01, float(idle_timeout))
    from . import dev_ports

    return max(
        0.01,
        float(
            launcher_attr(
                "DEV_TUNNEL_IDLE_TIMEOUT_SEC", dev_ports.DEV_TUNNEL_IDLE_TIMEOUT_SEC
            )
        ),
    )


class _TunnelState:
    __slots__ = (
        "a_eof",
        "a_shut_wr",
        "b_eof",
        "b_shut_wr",
        "buf_a_to_b",
        "buf_b_to_a",
        "closed",
        "idle_timeout",
        "last_activity",
        "max_buf_bytes",
        "reg_a",
        "reg_b",
        "sock_a",
        "sock_b",
    )

    def __init__(
        self,
        sock_a: socket.socket,
        sock_b: socket.socket,
        idle_timeout: float,
        max_buf_bytes: int,
        now: float,
    ) -> None:
        self.sock_a, self.sock_b = sock_a, sock_b
        self.buf_a_to_b, self.buf_b_to_a = bytearray(), bytearray()
        self.a_eof = self.b_eof = self.a_shut_wr = self.b_shut_wr = False
        self.reg_a = self.reg_b = 0
        self.last_activity = now
        self.idle_timeout = idle_timeout
        self.max_buf_bytes = max_buf_bytes
        self.closed = False


class TunnelRelayHub:
    """Shared non-blocking selector relay for established CONNECT tunnels.

    Lazily starts a single daemon thread on the first accepted tunnel so cold
    startup stays fast, while keeping long-lived tunnels off the HTTP worker pool.
    """

    def __init__(
        self, *, max_tunnels: int | None = None, max_buf_bytes: int = 1024 * 1024
    ) -> None:
        self._max_tunnels = max_tunnels
        self._max_buf_bytes = max(4096, int(max_buf_bytes))
        self._lock = threading.Lock()
        self._pending: deque[tuple[socket.socket, socket.socket, float, int]] = deque()
        self._active_count = 0
        self._reserved_count = 0
        self._closed = False
        self._thread: threading.Thread | None = None
        self._wake_r: socket.socket | None = None
        self._wake_w: socket.socket | None = None

    def _effective_max_tunnels(self) -> int:
        if self._max_tunnels is not None:
            return max(1, int(self._max_tunnels))
        return _default_max_active_tunnels()

    @property
    def active_count(self) -> int:
        with self._lock:
            return self._active_count

    def try_reserve(self) -> bool:
        """Reserve a tunnel slot before dialing upstream; returns False if full or closed."""
        with self._lock:
            if (
                self._closed
                or (self._active_count + self._reserved_count)
                >= self._effective_max_tunnels()
            ):
                return False
            self._reserved_count += 1
            return True

    def release_reservation(self) -> None:
        """Release a previously reserved slot if dialing or handshake failed."""
        with self._lock:
            if self._reserved_count > 0:
                self._reserved_count -= 1

    def _ensure_started_locked(self) -> bool:
        if self._thread is not None:
            return True
        if self._closed:
            return False
        wake_r, wake_w = socket.socketpair()
        wake_r.setblocking(False)
        wake_w.setblocking(False)
        self._wake_r, self._wake_w = wake_r, wake_w
        self._thread = threading.Thread(
            target=self._run_loop, args=(wake_r,), name="hi0-tunnel-relay", daemon=True
        )
        self._thread.start()
        return True

    def _wake(self) -> None:
        wake_w = self._wake_w
        if wake_w is not None:
            with contextlib.suppress(BlockingIOError, OSError):
                wake_w.send(b"\x01")

    def add_tunnel(
        self,
        sock_a: socket.socket,
        sock_b: socket.socket,
        *,
        idle_timeout: float | None = None,
        max_buf_bytes: int | None = None,
        reserved: bool = False,
    ) -> bool:
        """Hand off `(client_sock, upstream)` to the shared selector loop."""
        eff_timeout = _resolve_idle_timeout(idle_timeout)
        eff_buf = (
            self._max_buf_bytes
            if max_buf_bytes is None
            else max(4096, int(max_buf_bytes))
        )
        with self._lock:
            if reserved and self._reserved_count > 0:
                self._reserved_count -= 1
            if self._closed or (
                not reserved
                and (self._active_count + self._reserved_count)
                >= self._effective_max_tunnels()
            ):
                return False
            try:
                if not self._ensure_started_locked():
                    return False
            except OSError:
                return False
            self._active_count += 1
            self._pending.append((sock_a, sock_b, eff_timeout, eff_buf))
        self._wake()
        return True

    def close(self) -> None:
        """Stop the relay thread and close all active and pending tunnel sockets."""
        with self._lock:
            self._closed = True
            thread = self._thread
            pending = list(self._pending)
            self._pending.clear()
            self._active_count = max(0, self._active_count - len(pending))
        for sock_a, sock_b, _, _ in pending:
            for s in (sock_a, sock_b):
                with contextlib.suppress(OSError):
                    s.close()
        self._wake()
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=2.0)
        with self._lock:
            wakes = (self._wake_r, self._wake_w)
            self._wake_r = self._wake_w = None
        for wake_sock in wakes:
            if wake_sock is not None:
                with contextlib.suppress(OSError):
                    wake_sock.close()

    def _close_tunnel(
        self, sel: selectors.BaseSelector, t: _TunnelState, active: set[_TunnelState]
    ) -> None:
        if t.closed:
            return
        t.closed = True
        for sock, reg in ((t.sock_a, t.reg_a), (t.sock_b, t.reg_b)):
            if reg:
                with contextlib.suppress(KeyError, ValueError, OSError):
                    sel.unregister(sock)
            with contextlib.suppress(OSError):
                sock.close()
        t.reg_a = t.reg_b = 0
        active.discard(t)
        with self._lock:
            if self._active_count > 0:
                self._active_count -= 1

    def _sync_tunnel(
        self, sel: selectors.BaseSelector, t: _TunnelState, active: set[_TunnelState]
    ) -> None:
        if t.closed:
            return
        if t.a_eof and not t.buf_a_to_b and not t.b_shut_wr:
            t.b_shut_wr = True
            with contextlib.suppress(OSError):
                t.sock_b.shutdown(socket.SHUT_WR)
        if t.b_eof and not t.buf_b_to_a and not t.a_shut_wr:
            t.a_shut_wr = True
            with contextlib.suppress(OSError):
                t.sock_a.shutdown(socket.SHUT_WR)
        if (t.a_eof and not t.buf_a_to_b) and (t.b_eof and not t.buf_b_to_a):
            self._close_tunnel(sel, t, active)
            return

        want_a = (
            selectors.EVENT_READ
            if (not t.a_eof and not t.b_shut_wr and len(t.buf_a_to_b) < t.max_buf_bytes)
            else 0
        ) | (selectors.EVENT_WRITE if (t.buf_b_to_a and not t.a_shut_wr) else 0)
        want_b = (
            selectors.EVENT_READ
            if (not t.b_eof and not t.a_shut_wr and len(t.buf_b_to_a) < t.max_buf_bytes)
            else 0
        ) | (selectors.EVENT_WRITE if (t.buf_a_to_b and not t.b_shut_wr) else 0)
        if not want_a and not want_b:
            self._close_tunnel(sel, t, active)
            return
        try:
            for side, sock, want, cur in (
                ("a", t.sock_a, want_a, t.reg_a),
                ("b", t.sock_b, want_b, t.reg_b),
            ):
                if want == cur:
                    continue
                if cur == 0:
                    sel.register(sock, want, (t, side))
                elif want == 0:
                    sel.unregister(sock)
                else:
                    sel.modify(sock, want, (t, side))
            t.reg_a, t.reg_b = want_a, want_b
        except (OSError, ValueError):
            self._close_tunnel(sel, t, active)

    def _service_tunnel(
        self,
        sel: selectors.BaseSelector,
        t: _TunnelState,
        flags: int,
        now: float,
        active: set[_TunnelState],
    ) -> None:
        if t.closed:
            return
        a_r, a_w, b_r, b_w = (
            bool(flags & 1),
            bool(flags & 2),
            bool(flags & 4),
            bool(flags & 8),
        )
        if a_r:
            try:
                chunk = t.sock_a.recv(65536)
                t.last_activity = now
                if not chunk:
                    t.a_eof = True
                else:
                    t.buf_a_to_b.extend(chunk)
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                self._close_tunnel(sel, t, active)
                return
        if b_r:
            try:
                chunk = t.sock_b.recv(65536)
                t.last_activity = now
                if not chunk:
                    t.b_eof = True
                else:
                    t.buf_b_to_a.extend(chunk)
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                self._close_tunnel(sel, t, active)
                return
        if t.buf_a_to_b and (b_w or a_r):
            try:
                sent = t.sock_b.send(memoryview(t.buf_a_to_b)[:65536])
                if sent > 0:
                    del t.buf_a_to_b[:sent]
                    t.last_activity = now
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                t.buf_a_to_b.clear()
                t.a_eof = t.b_shut_wr = True
        if t.buf_b_to_a and (a_w or b_r):
            try:
                sent = t.sock_a.send(memoryview(t.buf_b_to_a)[:65536])
                if sent > 0:
                    del t.buf_b_to_a[:sent]
                    t.last_activity = now
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                t.buf_b_to_a.clear()
                t.b_eof = t.a_shut_wr = True
        self._sync_tunnel(sel, t, active)

    def _run_loop(self, wake_r: socket.socket) -> None:
        active: set[_TunnelState] = set()
        try:
            with selectors.DefaultSelector() as sel:
                sel.register(wake_r, selectors.EVENT_READ, _WAKE_SENTINEL)
                while True:
                    with self._lock:
                        closed = self._closed
                        pending = list(self._pending)
                        self._pending.clear()
                    if closed:
                        for sock_a, sock_b, _, _ in pending:
                            for s in (sock_a, sock_b):
                                with contextlib.suppress(OSError):
                                    s.close()
                        with self._lock:
                            self._active_count = max(
                                0, self._active_count - len(pending)
                            )
                        break

                    now = time.monotonic()
                    for sock_a, sock_b, eff_timeout, eff_buf in pending:
                        t = _TunnelState(sock_a, sock_b, eff_timeout, eff_buf, now)
                        active.add(t)
                        try:
                            sock_a.setblocking(False)
                            sock_b.setblocking(False)
                        except OSError:
                            self._close_tunnel(sel, t, active)
                            continue
                        self._sync_tunnel(sel, t, active)

                    wait_sec: float | None = None
                    if active:
                        now = time.monotonic()
                        for t in [
                            x
                            for x in active
                            if (now - x.last_activity) >= x.idle_timeout
                        ]:
                            self._close_tunnel(sel, t, active)
                        if active:
                            min_rem = min(
                                x.idle_timeout - (now - x.last_activity) for x in active
                            )
                            wait_sec = min(30.0, max(0.001, min_rem))

                    try:
                        events = sel.select(wait_sec)
                    except InterruptedError:
                        continue
                    except (OSError, ValueError):
                        break
                    if not events:
                        continue

                    ready: dict[_TunnelState, int] = {}
                    for key, mask in events:
                        if key.data is _WAKE_SENTINEL:
                            while True:
                                try:
                                    if not wake_r.recv(4096):
                                        break
                                except (BlockingIOError, InterruptedError, OSError):
                                    break
                            continue
                        t, side = key.data
                        shift = 0 if side == "a" else 2
                        f = ready.get(t, 0)
                        if mask & selectors.EVENT_READ:
                            f |= 1 << shift
                        if mask & selectors.EVENT_WRITE:
                            f |= 2 << shift
                        ready[t] = f

                    now = time.monotonic()
                    for t, flags in ready.items():
                        self._service_tunnel(sel, t, flags, now, active)

                for t in list(active):
                    self._close_tunnel(sel, t, active)
        except (OSError, ValueError):
            for t in list(active):
                for s in (t.sock_a, t.sock_b):
                    with contextlib.suppress(OSError):
                        s.close()
            active.clear()
            with self._lock:
                self._active_count = 0
        finally:
            with self._lock:
                pending_left = list(self._pending)
                self._pending.clear()
                self._active_count = max(0, self._active_count - len(pending_left))
            for sock_a, sock_b, _, _ in pending_left:
                for s in (sock_a, sock_b):
                    with contextlib.suppress(OSError):
                        s.close()


def handle_connect_tunnel(
    handler,
    *,
    is_allowed_port=None,
    connect_loopback=None,
    relay_sockets=None,
) -> None:
    """Validate CONNECT target, dial loopback, and hand off to TunnelRelayHub (or fallback relay)."""
    from . import dev_ports

    raw_target = (handler.path or "").strip()
    port_num: int | None = None
    if raw_target.startswith("/dev/tunnel/"):
        raw_port = (
            raw_target[len("/dev/tunnel/") :].split("/", 1)[0].split("?", 1)[0].strip()
        )
        if raw_port.isdigit():
            port_num = int(raw_port)
    elif ":" in raw_target:
        host_part, _, port_part = raw_target.rpartition(":")
        if host_part in ("127.0.0.1", "localhost", "[::1]") and port_part.isdigit():
            port_num = int(port_part)

    port_check = (
        dev_ports._is_allowed_dev_port if is_allowed_port is None else is_allowed_port
    )
    if port_num is None or not port_check(port_num):
        handler.close_connection = True
        handler.send_error(403, "Forbidden tunnel target")
        return

    relay_hub: TunnelRelayHub | None = None
    if relay_sockets is None:
        get_hub = getattr(handler.server, "_get_tunnel_relay", None)
        if get_hub is not None:
            relay_hub = get_hub()
            if relay_hub is not None and not relay_hub.try_reserve():
                handler.close_connection = True
                handler.send_error(503, "Too many active tunnels")
                return

    upstream: socket.socket | None = None
    try:
        upstream = connect_loopback(port_num)
    except OSError as err:
        if relay_hub is not None:
            relay_hub.release_reservation()
        handler.close_connection = True
        handler.send_error(502, f"Cannot reach guest port {port_num}: {err}")
        return

    client_sock = handler.connection
    reserved = relay_hub is not None
    try:
        with contextlib.suppress(OSError):
            client_sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with contextlib.suppress(OSError):
            upstream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with contextlib.suppress(OSError):
            client_sock.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            client_sock.settimeout(None)
            if relay_hub is not None:
                reserved = False
                if relay_hub.add_tunnel(client_sock, upstream, reserved=True):
                    handler.server._mark_request_handed_off(client_sock)
                    upstream = None
            else:
                relay_fn = (
                    dev_ports._relay_bidirectional_sockets
                    if relay_sockets is None
                    else relay_sockets
                )
                relay_fn(client_sock, upstream)
    finally:
        if reserved and relay_hub is not None:
            relay_hub.release_reservation()
        if upstream is not None:
            with contextlib.suppress(OSError):
                upstream.close()
        handler.close_connection = True
