"""Guest dev-port discovery, loopback socket UID auth guard, and bidirectional non-blocking TCP relay."""

from __future__ import annotations

import ipaddress
import os
import re
import select
import socket
import struct
import time

try:
    import pwd
except ImportError:  # pragma: no cover - Windows host fallback
    pwd = None  # type: ignore[assignment]

from . import launcher_attr

PROC_NET_TCP_PATHS: tuple[str, ...] = ("/proc/net/tcp", "/proc/net/tcp6")
DEV_TUNNEL_IDLE_TIMEOUT_SEC = float(os.environ.get("HI0_TUNNEL_IDLE_TIMEOUT_SEC", "300.0") or "300.0")

_DEV_PORT_RESERVED = {
    48080,
    48081,
    int(os.environ.get("HI0_DISPLAY_PORT", "48080")),
    int(os.environ.get("HI0_GUEST_LAUNCHER_PORT", "48081")),
}


def _is_allowed_dev_port(port: int) -> bool:
    launcher_port = int(launcher_attr("LAUNCHER_PORT", 48081))
    if port in _DEV_PORT_RESERVED or port == launcher_port:
        return False
    if 9222 <= port <= 9299:
        return False
    return port in (80, 443) or (1024 <= port <= 65535)


def _slugify_dev_alias(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9-]+", "-", (raw or "").strip().lower()).strip("-")
    if not cleaned:
        return ""
    return cleaned[:32].rstrip("-")


def _normalize_ip(raw_ip: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    if not raw_ip:
        return None
    clean = raw_ip.strip().split("%", 1)[0]
    try:
        ip_obj = ipaddress.ip_address(clean)
    except ValueError:
        return None
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return ip_obj.ipv4_mapped
    return ip_obj


def _is_loopback_ip(raw_ip: str) -> bool:
    ip_obj = _normalize_ip(raw_ip)
    return ip_obj is not None and ip_obj.is_loopback


def _is_same_host_ip(peer_ip: str, local_ip: str) -> bool:
    if _is_loopback_ip(peer_ip):
        return True
    norm_peer = _normalize_ip(peer_ip)
    norm_local = _normalize_ip(local_ip)
    return norm_peer is not None and norm_local is not None and norm_peer == norm_local


def _parse_proc_net_endpoint(token: str) -> tuple[ipaddress.IPv4Address | ipaddress.IPv6Address | None, int | None]:
    if ":" not in token:
        return None, None
    hex_ip, hex_port = token.split(":", 1)
    try:
        port = int(hex_port, 16)
    except ValueError:
        return None, None
    try:
        if len(hex_ip) == 8:
            ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address = ipaddress.IPv4Address(
                struct.pack("=I", int(hex_ip, 16))
            )
            return ip_obj, port
        if len(hex_ip) == 32:
            words = [int(hex_ip[i : i + 8], 16) for i in range(0, 32, 8)]
            ip6 = ipaddress.IPv6Address(struct.pack("=4I", *words))
            if ip6.ipv4_mapped is not None:
                return ip6.ipv4_mapped, port
            return ip6, port
    except (ValueError, struct.error):
        return None, None
    return None, None


def _resolve_blocked_local_uids() -> set[int]:
    """Return local container UIDs blocked from calling `guest_launcher` (`shelluser` uid=1001 by default)."""
    raw = os.environ.get("HI0_BLOCKED_LOCAL_UIDS")
    if raw is not None and raw.strip():
        uids: set[int] = set()
        for tok in re.split(r"[\s,;]+", raw.strip()):
            if tok.isdigit():
                uids.add(int(tok))
        return uids
    blocked = {1001}
    if pwd is not None:
        try:
            blocked.add(int(pwd.getpwnam("shelluser").pw_uid))
        except KeyError:
            pass
    return blocked


def _lookup_loopback_peer_uid(
    peer_ip: str,
    peer_port: int,
    local_ip: str,
    local_port: int,
) -> int | None:
    """Inspect `/proc/net/tcp` and `/proc/net/tcp6` to find the local in-container UID owning a client socket."""
    norm_peer = _normalize_ip(peer_ip)
    if norm_peer is None:
        return None
    norm_local = _normalize_ip(local_ip)
    tcp_paths = launcher_attr("PROC_NET_TCP_PATHS", PROC_NET_TCP_PATHS)

    for proto_path in tcp_paths:
        if not proto_path or not os.path.isfile(proto_path):
            continue
        try:
            with open(proto_path, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 8:
                continue
            if parts[3] == "0A":  # skip TCP_LISTEN sockets
                continue
            src_ip, src_port = _parse_proc_net_endpoint(parts[1])
            if src_port != peer_port or src_ip != norm_peer:
                continue
            dst_ip, dst_port = _parse_proc_net_endpoint(parts[2])
            if dst_port != local_port:
                continue
            if norm_local is not None and dst_ip is not None and dst_ip != norm_local:
                continue
            try:
                return int(parts[7])
            except ValueError:
                continue
    return None


def _parse_proc_net_listen_inodes() -> list[dict]:
    """Parse /proc/net/tcp and /proc/net/tcp6 for listening TCP sockets."""
    found: dict[int, dict] = {}
    tcp_paths = launcher_attr("PROC_NET_TCP_PATHS", PROC_NET_TCP_PATHS)
    for idx, proto_path in enumerate(tcp_paths):
        is_v6 = proto_path.endswith("tcp6") or idx == 1
        if not os.path.isfile(proto_path):
            continue
        try:
            with open(proto_path, "r", encoding="utf-8", errors="ignore") as f:
                lines = f.readlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10:
                continue
            state = parts[3]
            if state != "0A":  # TCP_LISTEN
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
            if not _is_allowed_dev_port(port):
                continue
            if is_v6:
                bind = "::" if hex_ip == "00000000000000000000000000000000" else "::1"
            else:
                bind = "0.0.0.0" if hex_ip == "00000000" else "127.0.0.1"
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
    try:
        pids = [name for name in os.listdir(proc_root) if name.isdigit()]
    except OSError:
        return mapping
    for pid_str in pids:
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
                if ino in target_inodes:
                    matched.append(ino)
        if not matched:
            continue
        pid = int(pid_str)
        comm = ""
        cmdline = ""
        cwd_name = ""
        try:
            with open(os.path.join(proc_root, pid_str, "comm"), "r", encoding="utf-8", errors="ignore") as f:
                comm = f.read().strip()
        except OSError:
            pass
        try:
            with open(os.path.join(proc_root, pid_str, "cmdline"), "rb") as f:
                raw = f.read().replace(b"\x00", b" ").decode("utf-8", errors="ignore").strip()
                cmdline = raw[:200]
        except OSError:
            pass
        try:
            cwd_real = os.readlink(os.path.join(proc_root, pid_str, "cwd"))
            base = os.path.basename(cwd_real.rstrip("/"))
            if base and base not in ("workspace", "projects", "guiuser", "shelluser", "root", ""):
                cwd_name = base
        except OSError:
            pass
        info = {"pid": pid, "process": comm, "cmdline": cmdline, "cwdName": cwd_name}
        for ino in matched:
            mapping[ino] = info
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
        raw_alias = _slugify_dev_alias(cwd_name) or _slugify_dev_alias(framework) or _slugify_dev_alias(process)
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
        else float(launcher_attr("DEV_TUNNEL_IDLE_TIMEOUT_SEC", DEV_TUNNEL_IDLE_TIMEOUT_SEC))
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

            rlist: list[socket.socket] = []
            wlist: list[socket.socket] = []
            if not a_eof and not b_shut_wr and len(buf_a_to_b) < max_buf_bytes:
                rlist.append(sock_a)
            if not b_eof and not a_shut_wr and len(buf_b_to_a) < max_buf_bytes:
                rlist.append(sock_b)
            if buf_a_to_b and not b_shut_wr:
                wlist.append(sock_b)
            if buf_b_to_a and not a_shut_wr:
                wlist.append(sock_a)

            if not rlist and not wlist:
                break

            wait_sec = min(30.0, max(0.001, eff_timeout - elapsed))
            try:
                readable, writable, exceptional = select.select(rlist, wlist, [sock_a, sock_b], wait_sec)
            except InterruptedError:
                continue
            if exceptional:
                break
            if not readable and not writable:
                continue

            if sock_a in readable:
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

            if sock_b in readable:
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

            if buf_a_to_b and (sock_b in writable or sock_a in readable):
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

            if buf_b_to_a and (sock_a in writable or sock_b in readable):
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
    except OSError:
        pass
