#!/usr/bin/env python3
"""
Hi0 Second-OS Host Docker Socket Proxy (runs inside the isolated Hi0 Linux container).

Spawned on demand by host `wland-hub` over `container exec -i -u root <vmName>` when
the user enables "Share Host Docker":
  1. Creates `/run/hi0-docker/docker.sock` (mode 0660, group `guiuser` so the unified
     non-root `guiuser` can run `docker` / `docker compose` / Testcontainers seamlessly).
  2. Symlinks `/var/run/docker.sock -> /run/hi0-docker/docker.sock` when absent.
  3. Multiplexes raw bidirectional byte streams per client connection over NDJSON
     stdin/stdout frames to host `HostDockerRelayManager` using non-blocking sockets,
     `selectors`, and per-connection bounded write buffers (eliminating head-of-line
     blocking when a single client like a paused `docker logs -f` stops reading):
       -> {"op": "ready", "socketPath": "/run/hi0-docker/docker.sock"}
       -> {"op": "open",  "id": "d1"}
       <> {"op": "data",  "id": "d1", "b64": "..."}
       <> {"op": "eof",   "id": "d1"}
       <> {"op": "close", "id": "d1"}
"""

from __future__ import annotations

import base64
from collections import deque
import grp
import json
import os
import selectors
import signal
import socket
import sys
import threading


SOCKET_PATH = os.environ.get("HI0_DOCKER_PROXY_SOCKET", "/run/hi0-docker/docker.sock")
SYMLINK_DEFAULT = os.environ.get("HI0_DOCKER_SYMLINK", "1") != "0"
DEFAULT_MAX_WRITE_BUF = 8 * 1024 * 1024  # 8 MiB per-connection write buffer cap


def _resolve_max_write_buf() -> int:
    raw = (os.environ.get("HI0_DOCKER_PROXY_MAX_WRITE_BUF") or "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 4096:
                return val
        except ValueError:
            pass
    return DEFAULT_MAX_WRITE_BUF


stdout_lock = threading.Lock()
stop_event = threading.Event()


def emit(frame: dict) -> None:
    line = json.dumps(frame, separators=(",", ":")) + "\n"
    with stdout_lock:
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
        except BrokenPipeError:
            stop_event.set()


class _ClientConn:
    __slots__ = ("cid", "sock", "out_buf", "read_open", "eof_pending", "write_closed")

    def __init__(self, cid: str, sock: socket.socket) -> None:
        self.cid = cid
        self.sock = sock
        self.out_buf = bytearray()
        self.read_open = True
        self.eof_pending = False
        self.write_closed = False


def setup_socket(sock_path: str) -> socket.socket:
    parent = os.path.dirname(sock_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    try:
        gui_gid = grp.getgrnam("guiuser").gr_gid
    except KeyError:
        gui_gid = -1

    if gui_gid >= 0 and parent:
        try:
            os.chown(parent, 0, gui_gid)
            os.chmod(parent, 0o750)
        except OSError:
            pass

    try:
        os.unlink(sock_path)
    except FileNotFoundError:
        pass

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(sock_path)
    if gui_gid >= 0:
        try:
            os.chown(sock_path, 0, gui_gid)
        except OSError:
            pass
    try:
        os.chmod(sock_path, 0o660)
    except OSError:
        pass
    srv.listen(64)
    srv.setblocking(False)

    if SYMLINK_DEFAULT and sock_path != "/var/run/docker.sock":
        try:
            if not os.path.exists("/var/run/docker.sock") or os.path.islink("/var/run/docker.sock"):
                os.makedirs("/var/run", exist_ok=True)
                try:
                    os.unlink("/var/run/docker.sock")
                except FileNotFoundError:
                    pass
                os.symlink(sock_path, "/var/run/docker.sock")
        except OSError:
            pass

    return srv


class DockerSocketMultiplexer:
    """Single-loop non-blocking AF_UNIX multiplexer backed by `selectors.DefaultSelector`."""

    def __init__(self, server_sock: socket.socket, max_write_buf: int) -> None:
        self.server_sock = server_sock
        self.max_write_buf = max_write_buf
        self.sel = selectors.DefaultSelector()
        self.conns: dict[str, _ClientConn] = {}
        self.conn_seq = 0
        self._queue_lock = threading.Lock()
        self._frame_queue: deque[dict] = deque()
        self._wake_r, self._wake_w = socket.socketpair()
        self._wake_r.setblocking(False)
        self._wake_w.setblocking(False)

        self.sel.register(self.server_sock, selectors.EVENT_READ, ("accept", None))
        self.sel.register(self._wake_r, selectors.EVENT_READ, ("wake", None))

    def wake(self) -> None:
        try:
            self._wake_w.send(b"\x01")
        except (BlockingIOError, InterruptedError, OSError):
            pass

    def enqueue_frame(self, frame: dict) -> None:
        with self._queue_lock:
            self._frame_queue.append(frame)
        self.wake()

    def _desired_events(self, conn: _ClientConn) -> int:
        ev = 0
        if conn.read_open:
            ev |= selectors.EVENT_READ
        if not conn.write_closed and (len(conn.out_buf) > 0 or conn.eof_pending):
            ev |= selectors.EVENT_WRITE
        return ev

    def _sync_selector(self, conn: _ClientConn) -> None:
        if conn.cid not in self.conns:
            return
        want = self._desired_events(conn)
        try:
            key = self.sel.get_key(conn.sock)
        except KeyError:
            key = None

        if want == 0:
            if key is not None:
                try:
                    self.sel.unregister(conn.sock)
                except (KeyError, OSError):
                    pass
            if not conn.read_open and conn.write_closed:
                self._close_conn(conn.cid, notify_host=False)
            return

        try:
            if key is None:
                self.sel.register(conn.sock, want, ("client", conn.cid))
            elif key.events != want:
                self.sel.modify(conn.sock, want, ("client", conn.cid))
        except OSError:
            self._close_conn(conn.cid, notify_host=True)

    def _close_conn(self, cid: str, *, notify_host: bool) -> None:
        conn = self.conns.pop(cid, None)
        if conn is None:
            return
        try:
            self.sel.unregister(conn.sock)
        except (KeyError, ValueError, OSError):
            pass
        try:
            conn.sock.close()
        except OSError:
            pass
        conn.out_buf.clear()
        if notify_host:
            emit({"op": "close", "id": cid})

    def _accept_ready(self) -> None:
        while not stop_event.is_set():
            try:
                client_sock, _ = self.server_sock.accept()
            except (BlockingIOError, InterruptedError):
                break
            except OSError:
                break
            client_sock.setblocking(False)
            self.conn_seq += 1
            cid = f"d{self.conn_seq}"
            conn = _ClientConn(cid, client_sock)
            self.conns[cid] = conn
            self._sync_selector(conn)
            emit({"op": "open", "id": cid})

    def _handle_client_read(self, conn: _ClientConn) -> None:
        try:
            chunk = conn.sock.recv(65536)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            self._close_conn(conn.cid, notify_host=True)
            return

        if not chunk:
            conn.read_open = False
            emit({"op": "eof", "id": conn.cid})
            self._sync_selector(conn)
            return

        emit({"op": "data", "id": conn.cid, "b64": base64.b64encode(chunk).decode("ascii")})

    def _flush_client_write(self, conn: _ClientConn) -> None:
        while conn.out_buf and not conn.write_closed:
            try:
                sent = conn.sock.send(memoryview(conn.out_buf)[:65536])
            except (BlockingIOError, InterruptedError):
                break
            except OSError:
                self._close_conn(conn.cid, notify_host=True)
                return
            if sent <= 0:
                break
            del conn.out_buf[:sent]

        if not conn.out_buf and conn.eof_pending and not conn.write_closed:
            conn.eof_pending = False
            conn.write_closed = True
            try:
                conn.sock.shutdown(socket.SHUT_WR)
            except OSError:
                pass

        self._sync_selector(conn)

    def _process_queued_frames(self) -> None:
        while True:
            with self._queue_lock:
                if not self._frame_queue:
                    break
                frame = self._frame_queue.popleft()

            op = frame.get("op")
            cid = str(frame.get("id") or "")
            if op == "shutdown":
                stop_event.set()
                break
            if not cid:
                continue
            conn = self.conns.get(cid)
            if conn is None:
                continue

            if op == "data":
                b64 = frame.get("b64")
                if not isinstance(b64, str) or not b64 or conn.write_closed or conn.eof_pending:
                    continue
                try:
                    raw = base64.b64decode(b64)
                except Exception:
                    continue
                if not raw:
                    continue
                conn.out_buf.extend(raw)
                self._flush_client_write(conn)
                if conn.cid in self.conns and len(conn.out_buf) > self.max_write_buf:
                    # Stalled client exceeded its per-connection write buffer cap -> evict only this connection
                    self._close_conn(cid, notify_host=True)
            elif op == "eof":
                if not conn.write_closed:
                    conn.eof_pending = True
                    self._flush_client_write(conn)
            elif op == "close":
                self._close_conn(cid, notify_host=False)

    def run(self) -> None:
        while not stop_event.is_set():
            try:
                events = self.sel.select(timeout=0.5)
            except InterruptedError:
                continue
            except OSError:
                break

            for key, mask in events:
                kind, cid = key.data
                if kind == "accept":
                    self._accept_ready()
                elif kind == "wake":
                    while True:
                        try:
                            if not self._wake_r.recv(4096):
                                break
                        except (BlockingIOError, InterruptedError, OSError):
                            break
                    self._process_queued_frames()
                elif kind == "client" and cid:
                    conn = self.conns.get(cid)
                    if conn is None:
                        continue
                    if mask & selectors.EVENT_READ:
                        self._handle_client_read(conn)
                    conn = self.conns.get(cid)
                    if conn is not None and (mask & selectors.EVENT_WRITE):
                        self._flush_client_write(conn)

            if self._frame_queue:
                self._process_queued_frames()

    def close(self) -> None:
        for cid in list(self.conns.keys()):
            self._close_conn(cid, notify_host=False)
        for s in (self.server_sock, self._wake_r, self._wake_w):
            try:
                self.sel.unregister(s)
            except (KeyError, ValueError, OSError):
                pass
            try:
                s.close()
            except OSError:
                pass
        try:
            self.sel.close()
        except OSError:
            pass


def main() -> int:
    try:
        srv = setup_socket(SOCKET_PATH)
    except OSError as err:
        emit({"op": "error", "message": f"Failed to bind {SOCKET_PATH}: {err}"})
        return 1

    mux = DockerSocketMultiplexer(srv, max_write_buf=_resolve_max_write_buf())

    def _handle_sig(_signum, _frame) -> None:
        stop_event.set()
        mux.wake()

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)

    def _stdin_reader() -> None:
        try:
            for raw_line in sys.stdin:
                if stop_event.is_set():
                    break
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    frame = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(frame, dict):
                    continue
                mux.enqueue_frame(frame)
                if frame.get("op") == "shutdown":
                    break
        except OSError:
            pass
        finally:
            stop_event.set()
            mux.wake()

    t_in = threading.Thread(target=_stdin_reader, daemon=True, name="hi0-docker-stdin")
    t_in.start()
    emit({"op": "ready", "socketPath": SOCKET_PATH})

    try:
        mux.run()
    finally:
        stop_event.set()
        mux.close()
        try:
            os.unlink(SOCKET_PATH)
        except OSError:
            pass
        if SYMLINK_DEFAULT and os.path.islink("/var/run/docker.sock"):
            try:
                if os.readlink("/var/run/docker.sock") == SOCKET_PATH:
                    os.unlink("/var/run/docker.sock")
            except OSError:
                pass

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
