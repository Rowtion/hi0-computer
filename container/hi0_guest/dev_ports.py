"""Guest dev-port discovery and bidirectional non-blocking TCP relay."""

from __future__ import annotations

import ipaddress
import os
import re
import selectors
import socket
import struct
import time

from . import launcher_attr
from .tunnel_relay import (
    DEFAULT_MAX_ACTIVE_TUNNELS,
    TunnelRelayHub,
    _default_max_active_tunnels,
    handle_connect_tunnel,
)

PROC_NET_TCP_PATHS: tuple[str, ...] = ("/proc/net/tcp", "/proc/net/tcp6")
DEV_TUNNEL_IDLE_TIMEOUT_SEC = float(
    os.environ.get("HI0_TUNNEL_IDLE_TIMEOUT_SEC", "300.0") or "300.0"
)

_DEV_PORT_RESERVED = {
    48080,
    48081,
    48082,
    int(os.environ.get("HI0_DISPLAY_PORT", "48080") or "48080"),
    int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081") or "48081"),
    int(os.environ.get("HI0_AUDIO_PORT", "48082") or "48082"),
}


def _is_allowed_dev_port(port: int) -> bool:
    launcher_port = int(launcher_attr("LAUNCHER_PORT", 48081))
    if port in _DEV_PORT_RESERVED or port == launcher_port:
        return False
    raw_audio_port = (os.environ.get("HI0_AUDIO_PORT") or "").strip()
    if raw_audio_port.isdigit() and port == int(raw_audio_port):
        return False
    if 9222 <= port <= 9299:
        return False
    return port in (80, 443) or (1024 <= port <= 65535)


def _slugify_dev_alias(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9-]+", "-", (raw or "").strip().lower()).strip("-")
    if not cleaned:
        return ""
    return cleaned[:32].rstrip("-")


def _parse_proc_net_bind_ip(hex_ip: str, is_v6: bool) -> str:
    """Decode Linux `/proc/net/tcp{,6}` local hex address to canonical IP string (`0.0.0.0`, `::`, or actual IP)."""
    try:
        if not is_v6 and len(hex_ip) == 8:
            return str(ipaddress.IPv4Address(struct.pack("=I", int(hex_ip, 16))))
        if is_v6 and len(hex_ip) == 32:
            words = [int(hex_ip[i : i + 8], 16) for i in range(0, 32, 8)]
            ip6 = ipaddress.IPv6Address(struct.pack("=4I", *words))
            if ip6.ipv4_mapped is not None:
                return str(ip6.ipv4_mapped)
            return str(ip6)
    except (ValueError, struct.error):
        pass
    return "::" if is_v6 else "0.0.0.0"


def _parse_proc_net_listen_inodes(include_all: bool = False) -> list[dict]:
    """Parse /proc/net/tcp and /proc/net/tcp6 for listening TCP sockets."""
    found: dict[int, dict] = {}
    tcp_paths = launcher_attr("PROC_NET_TCP_PATHS", PROC_NET_TCP_PATHS)
    for idx, proto_path in enumerate(tcp_paths):
        is_v6 = proto_path.endswith("tcp6") or idx == 1
        if not os.path.isfile(proto_path):
            continue
        try:
            with open(proto_path, encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10 or parts[3] != "0A":  # TCP_LISTEN
                continue
            local_addr = parts[1]
            if ":" not in local_addr:
                continue
            hex_ip, hex_port = local_addr.split(":", 1)
            try:
                port = int(hex_port, 16)
                inode = int(parts[9])
            except ValueError:
                continue
            if not include_all and not _is_allowed_dev_port(port):
                continue
            bind = _parse_proc_net_bind_ip(hex_ip, is_v6)
            prev = found.get(port)
            if prev is None:
                found[port] = {"port": port, "bind": bind, "inodes": {inode}}
            else:
                prev["inodes"].add(inode)
                if bind in ("0.0.0.0", "::"):
                    prev["bind"] = bind
    return [found[p] for p in sorted(found.keys())]


def _map_inodes_to_processes(target_inodes: set[int]) -> dict[int, dict]:
    if not target_inodes:
        return {}
    proc_root = str(launcher_attr("PROC_ROOT", "/proc"))
    mapping: dict[int, dict] = {}
    remaining = set(target_inodes)
    try:
        pids = [name for name in os.listdir(proc_root) if name.isdigit()]
    except OSError:
        return mapping
    for pid_str in pids:
        if not remaining:
            break
        fd_dir = os.path.join(proc_root, pid_str, "fd")
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        matched: list[int] = []
        for fd in fds:
            try:
                link = os.readlink(os.path.join(fd_dir, fd))
            except OSError:
                continue
            if link.startswith("socket:[") and link.endswith("]"):
                try:
                    ino = int(link[8:-1])
                except ValueError:
                    continue
                if ino in remaining:
                    matched.append(ino)
                    remaining.discard(ino)
                    if not remaining:
                        break
        if not matched:
            continue
        pid = int(pid_str)
        comm = ""
        cmdline = ""
        cwd_name = ""
        try:
            with open(
                os.path.join(proc_root, pid_str, "comm"),
                encoding="utf-8",
                errors="ignore",
            ) as f:
                comm = f.read().strip()
        except OSError:
            pass
        try:
            with open(os.path.join(proc_root, pid_str, "cmdline"), "rb") as f:
                cmdline = (
                    f.read()
                    .replace(b"\x00", b" ")
                    .decode("utf-8", errors="ignore")
                    .strip()[:200]
                )
        except OSError:
            pass
        try:
            cwd_real = os.readlink(os.path.join(proc_root, pid_str, "cwd"))
            base = os.path.basename(cwd_real.rstrip("/"))
            if base and base not in ("workspace", "projects", "guiuser", "root", ""):
                cwd_name = base
        except OSError:
            pass
        info = {"pid": pid, "process": comm, "cmdline": cmdline, "cwdName": cwd_name}
        for ino in matched:
            mapping[ino] = info
        if not remaining:
            break
    return mapping


def discover_dev_ports() -> list[dict]:
    entries = _parse_proc_net_listen_inodes()
    if not entries:
        return []
    all_inodes: set[int] = set()
    for e in entries:
        all_inodes.update(e["inodes"])
    proc_map = _map_inodes_to_processes(all_inodes)
    used_names: set[str] = set()
    result: list[dict] = []
    for e in entries:
        proc_info = None
        for ino in e["inodes"]:
            if ino in proc_map:
                proc_info = proc_map[ino]
                break
        process = (proc_info or {}).get("process") or ""
        cmdline = (proc_info or {}).get("cmdline") or ""
        cwd_name = (proc_info or {}).get("cwdName") or ""
        lower_cmd = cmdline.lower()
        framework = ""
        for fw in (
            "vite",
            "next",
            "astro",
            "nuxt",
            "storybook",
            "uvicorn",
            "fastapi",
            "flask",
            "django",
            "jupyter",
            "marimo",
            "rails",
            "postgres",
            "redis",
        ):
            if fw in lower_cmd:
                framework = fw
                break
        raw_alias = (
            _slugify_dev_alias(cwd_name)
            or _slugify_dev_alias(framework)
            or _slugify_dev_alias(process)
        )
        if not raw_alias or raw_alias.isdigit() or raw_alias in used_names:
            raw_alias = f"app-{e['port']}"
        used_names.add(raw_alias)
        result.append(
            {
                "port": e["port"],
                "bind": e["bind"],
                "protocol": "tcp",
                "pid": (proc_info or {}).get("pid"),
                "process": process,
                "cmdline": cmdline,
                "suggestedName": raw_alias,
            }
        )
    return result


def _relay_bidirectional_sockets(
    sock_a: socket.socket,
    sock_b: socket.socket,
    *,
    idle_timeout: float | None = None,
    max_buf_bytes: int = 1024 * 1024,
) -> None:
    """Non-blocking bidirectional TCP relay with half-close (`SHUT_WR`), backpressure, and idle timeout."""
    eff_timeout = (
        float(idle_timeout)
        if idle_timeout is not None
        else float(
            launcher_attr("DEV_TUNNEL_IDLE_TIMEOUT_SEC", DEV_TUNNEL_IDLE_TIMEOUT_SEC)
        )
    )
    eff_timeout = max(0.01, eff_timeout)

    sock_a.setblocking(False)
    sock_b.setblocking(False)

    buf_a_to_b = bytearray()
    buf_b_to_a = bytearray()
    a_eof = False
    b_eof = False
    b_shut_wr = False
    a_shut_wr = False
    last_activity = time.monotonic()

    try:
        with selectors.DefaultSelector() as sel:
            reg_a = 0
            reg_b = 0
            while True:
                if a_eof and not buf_a_to_b and not b_shut_wr:
                    b_shut_wr = True
                    try:
                        sock_b.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                if b_eof and not buf_b_to_a and not a_shut_wr:
                    a_shut_wr = True
                    try:
                        sock_a.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass

                if (a_eof and not buf_a_to_b) and (b_eof and not buf_b_to_a):
                    break

                elapsed = time.monotonic() - last_activity
                if elapsed >= eff_timeout:
                    break

                want_a = 0
                want_b = 0
                if not a_eof and not b_shut_wr and len(buf_a_to_b) < max_buf_bytes:
                    want_a |= selectors.EVENT_READ
                if not b_eof and not a_shut_wr and len(buf_b_to_a) < max_buf_bytes:
                    want_b |= selectors.EVENT_READ
                if buf_a_to_b and not b_shut_wr:
                    want_b |= selectors.EVENT_WRITE
                if buf_b_to_a and not a_shut_wr:
                    want_a |= selectors.EVENT_WRITE

                if not want_a and not want_b:
                    break

                if want_a != reg_a:
                    if reg_a == 0:
                        sel.register(sock_a, want_a, "a")
                    elif want_a == 0:
                        sel.unregister(sock_a)
                    else:
                        sel.modify(sock_a, want_a, "a")
                    reg_a = want_a

                if want_b != reg_b:
                    if reg_b == 0:
                        sel.register(sock_b, want_b, "b")
                    elif want_b == 0:
                        sel.unregister(sock_b)
                    else:
                        sel.modify(sock_b, want_b, "b")
                    reg_b = want_b

                wait_sec = min(30.0, max(0.001, eff_timeout - elapsed))
                try:
                    events = sel.select(wait_sec)
                except InterruptedError:
                    continue
                if not events:
                    continue

                a_readable = False
                b_readable = False
                a_writable = False
                b_writable = False
                for key, mask in events:
                    if key.data == "a":
                        if mask & selectors.EVENT_READ:
                            a_readable = True
                        if mask & selectors.EVENT_WRITE:
                            a_writable = True
                    else:
                        if mask & selectors.EVENT_READ:
                            b_readable = True
                        if mask & selectors.EVENT_WRITE:
                            b_writable = True

                if a_readable:
                    try:
                        chunk = sock_a.recv(65536)
                        last_activity = time.monotonic()
                        if not chunk:
                            a_eof = True
                        else:
                            buf_a_to_b.extend(chunk)
                    except (BlockingIOError, InterruptedError):
                        pass
                    except OSError:
                        break

                if b_readable:
                    try:
                        chunk = sock_b.recv(65536)
                        last_activity = time.monotonic()
                        if not chunk:
                            b_eof = True
                        else:
                            buf_b_to_a.extend(chunk)
                    except (BlockingIOError, InterruptedError):
                        pass
                    except OSError:
                        break

                if buf_a_to_b and (b_writable or a_readable):
                    try:
                        sent = sock_b.send(memoryview(buf_a_to_b)[:65536])
                        if sent > 0:
                            del buf_a_to_b[:sent]
                            last_activity = time.monotonic()
                    except (BlockingIOError, InterruptedError):
                        pass
                    except OSError:
                        buf_a_to_b.clear()
                        a_eof = True
                        b_shut_wr = True

                if buf_b_to_a and (a_writable or b_readable):
                    try:
                        sent = sock_a.send(memoryview(buf_b_to_a)[:65536])
                        if sent > 0:
                            del buf_b_to_a[:sent]
                            last_activity = time.monotonic()
                    except (BlockingIOError, InterruptedError):
                        pass
                    except OSError:
                        buf_b_to_a.clear()
                        b_eof = True
                        a_shut_wr = True
    except (OSError, ValueError):
        pass


_DEFAULT_RELAY_BIDIRECTIONAL_SOCKETS = _relay_bidirectional_sockets

__all__ = [
    "DEFAULT_MAX_ACTIVE_TUNNELS",
    "DEV_TUNNEL_IDLE_TIMEOUT_SEC",
    "PROC_NET_TCP_PATHS",
    "_DEFAULT_RELAY_BIDIRECTIONAL_SOCKETS",
    "TunnelRelayHub",
    "_default_max_active_tunnels",
    "_is_allowed_dev_port",
    "_map_inodes_to_processes",
    "_parse_proc_net_listen_inodes",
    "_relay_bidirectional_sockets",
    "discover_dev_ports",
    "handle_connect_tunnel",
]
