#!/bin/sh
set -eu

cd /
exec python3 -I - "$@" <<'PY'
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import pwd
import re
import shlex
import shutil
import struct
import subprocess
import sys
import threading
import urllib.parse
from collections.abc import Sequence
from typing import Any

fcntl: Any
try:
    import fcntl as _fcntl

    fcntl = _fcntl
except ImportError:
    fcntl = None

STATUS_FILE = os.environ.get("HI0_FIREWALL_STATUS_FILE", "/run/hi0-firewall.json")
POLICY_RUN_FILE = os.environ.get(
    "HI0_EGRESS_RUN_POLICY_FILE", "/run/hi0-egress-policy.json"
)
LOCK_FILE = os.environ.get("HI0_EGRESS_LOCK_FILE", "/run/hi0-egress.lock")
PROXY_ENV_FILE = os.environ.get("HI0_PROXY_ENV_FILE", "/run/hi0-proxy.env")
ETC_ENV_FILE = os.environ.get(
    "HI0_ETC_ENVIRONMENT_FILE",
    "" if "HI0_PROXY_ENV_FILE" in os.environ else "/etc/environment",
)
APT_PROXY_FILE = os.environ.get(
    "HI0_APT_PROXY_CONF_FILE",
    "" if "HI0_PROXY_ENV_FILE" in os.environ else "/etc/apt/apt.conf.d/99hi0-proxy",
)
RESOLV_CONF = os.environ.get("HI0_RESOLV_CONF", "/etc/resolv.conf")
PROC_NET_ROUTE = os.environ.get("HI0_PROC_NET_ROUTE", "/proc/net/route")
CGROUP_ROOT = os.environ.get("HI0_CGROUP_ROOT", "/sys/fs/cgroup")
CHAIN_NAME, STAGE_CHAIN_NAME = "HI0_EGRESS", "HI0_EGRESS_STAGE"
IPV4_BLOCKED = [
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "100.64.0.0/10",
    "198.18.0.0/15",
    "168.63.129.16/32",
    "192.0.0.0/24",
]
IPV6_BLOCKED = [
    "fc00::/7",
    "fe80::/10",
    "::ffff:0:0/96",
    "64:ff9b::/96",
    "2002::/16",
]
BLOCKED_V4 = [ipaddress.ip_network(c) for c in IPV4_BLOCKED]
BLOCKED_V6 = [ipaddress.ip_network(c) for c in IPV6_BLOCKED]
DOMAIN_RE = re.compile(
    r"^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_WAIT_UNSUPPORTED: set[str] = set()
_WAIT_UNSUPPORTED_LOCK = threading.Lock()
PROXY_KEYS = frozenset(
    {
        "HI0_EGRESS_PROXY_URL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    }
)


def _port(raw: Any, default: int | None = None) -> int | None:
    try:
        v = int(str(raw).strip())
        return v if 1 <= v <= 65535 else default
    except (TypeError, ValueError):
        return default


def _cg_path(raw: str | None) -> str:
    v = re.sub(r"/+$", "", (raw or "").strip())
    return (
        v
        if (
            v.startswith("/")
            and v != "/"
            and ".." not in v
            and re.match(r"^/[A-Za-z0-9._/-]+$", v)
        )
        else "/hi0-computer"
    )


def atomic_write_json(path: str, payload: dict[str, Any]) -> None:
    if os.path.dirname(path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_json_dict(path: str) -> dict[str, Any]:
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
            return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _emit(payload: dict[str, Any]) -> None:
    try:
        atomic_write_json(STATUS_FILE, payload)
    except OSError:
        pass
    print(json.dumps(payload))


def is_wsl() -> bool:
    if os.environ.get("HI0_WSL_MODE") in ("0", "1"):
        return os.environ["HI0_WSL_MODE"] == "1"
    if os.path.exists("/proc/sys/fs/binfmt_misc/WSLInterop"):
        return True
    try:
        with open("/proc/version", encoding="utf-8") as f:
            return "microsoft" in f.read().lower()
    except OSError:
        return False


def is_allowed_global_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> bool:
    if (
        not ip_obj.is_global
        or ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    ):
        return False
    blocked = BLOCKED_V4 if ip_obj.version == 4 else BLOCKED_V6
    return not any(ip_obj in n for n in blocked)


def _norm_extra_ips(raw: Any) -> tuple[list[str], list[str]]:
    v4: set[str] = set()
    v6: set[str] = set()
    items = raw if isinstance(raw, list) else re.split(r"[\s,;]+", str(raw or ""))
    for x in items:
        try:
            net = ipaddress.ip_network(str(x or "").strip(), strict=False)
        except ValueError:
            continue
        blocked = BLOCKED_V4 if net.version == 4 else BLOCKED_V6
        if (
            is_allowed_global_ip(net.network_address)
            and is_allowed_global_ip(net.broadcast_address)
            and not any(net.overlaps(b) for b in blocked)
        ):
            target = v4 if net.version == 4 else v6
            target.add(
                str(net.network_address)
                if net.prefixlen == net.max_prefixlen
                else str(net)
            )
    return sorted(v4), sorted(v6)


def _resolve_proxy(
    req: dict[str, Any], saved: dict[str, Any]
) -> tuple[str | None, int | None]:
    url = (
        req.get("egressProxyUrl")
        or req.get("proxyUrl")
        or os.environ.get("HI0_EGRESS_PROXY_URL")
        or os.environ.get("HTTP_PROXY")
        or os.environ.get("http_proxy")
        or saved.get("egressProxyUrl")
        or ""
    ).strip()
    host = (
        req.get("egressProxyHost")
        or req.get("hostGatewayIp")
        or req.get("proxyHost")
        or os.environ.get("HI0_EGRESS_PROXY_HOST")
        or os.environ.get("HI0_HOST_GATEWAY_IP")
        or saved.get("egressProxyHost")
        or ""
    ).strip()
    port = _port(
        req.get("egressProxyPort")
        or req.get("proxyPort")
        or os.environ.get("HI0_EGRESS_PROXY_PORT")
        or saved.get("egressProxyPort")
    )
    if url:
        p = urllib.parse.urlparse(url if "://" in url else f"http://{url}")
        host = host or (p.hostname or "")
        port = port if port is not None else _port(p.port)
    ip_str: str | None = None
    if host:
        try:
            ip = ipaddress.ip_address(host.split("%", 1)[0])
            ip_str = str(
                ip.ipv4_mapped
                if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped
                else ip
            )
        except ValueError:
            pass
    if port is not None and not ip_str:
        try:
            with open(PROC_NET_ROUTE, encoding="utf-8", errors="ignore") as f:
                for cols in (ln.split() for ln in f.readlines()[1:]):
                    if len(cols) >= 3 and cols[1] == "00000000" and len(cols[2]) == 8:
                        gw = ipaddress.IPv4Address(struct.pack("=I", int(cols[2], 16)))
                        if not gw.is_unspecified:
                            return str(gw), port
        except (OSError, ValueError, struct.error):
            pass
    return ip_str, port


def read_nameservers(is_v6: bool) -> list[str]:
    out: list[str] = []
    try:
        with open(RESOLV_CONF, encoding="utf-8") as f:
            for parts in (ln.strip().split() for ln in f):
                if len(parts) >= 2 and parts[0] == "nameserver":
                    try:
                        ip = ipaddress.ip_address(parts[1].split("%", 1)[0])
                        if ip.version == (6 if is_v6 else 4) and str(ip) not in out:
                            out.append(str(ip))
                    except ValueError:
                        pass
    except OSError:
        pass
    return out


def _run(
    tool: str, args: Sequence[str], stdin_text: str | None = None
) -> subprocess.CompletedProcess[str]:
    t = 10 if stdin_text is not None else 8
    with _WAIT_UNSUPPORTED_LOCK:
        wait_unsupported = tool in _WAIT_UNSUPPORTED
    if not wait_unsupported:
        res = subprocess.run(
            [tool, "-w", "5", *args],
            input=stdin_text,
            capture_output=True,
            text=True,
            timeout=t,
            check=False,
        )
        low = (res.stderr or "").lower()
        if res.returncode == 0 or not (
            ("-w" in low or "wait" in low)
            and any(
                k in low for k in ("unknown", "unrecognized", "invalid", "bad argument")
            )
        ):
            return res
        with _WAIT_UNSUPPORTED_LOCK:
            _WAIT_UNSUPPORTED.add(tool)
    return subprocess.run(
        [tool, *args],
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=t,
        check=False,
    )


def _wsl_specs(cg_path: str) -> tuple[list[str], list[str]]:
    try:
        uid = str(pwd.getpwnam("guiuser").pw_uid)
    except KeyError:
        uid = "1000"
    return (
        ["OUTPUT", "-m", "cgroup", "--path", cg_path],
        ["OUTPUT", "-m", "owner", "--uid-owner", uid],
    )


def _ensure_spec(tool: str, spec: Sequence[str], cname: str) -> tuple[bool, str]:
    if _run(tool, ["-C", *spec, "-j", cname]).returncode == 0:
        return True, ""
    ins = _run(tool, ["-I", spec[0], "1", *spec[1:], "-j", cname])
    return ins.returncode == 0, ins.stderr.strip() or f"{tool} hook failed"


def ensure_hooks(
    tool: str, cname: str, wsl_mode: bool, cg_path: str
) -> tuple[bool, str, str | None]:
    if wsl_mode:
        cg_spec, uid_spec = _wsl_specs(cg_path)
        if os.path.isfile(os.path.join(CGROUP_ROOT, "cgroup.controllers")):
            try:
                os.makedirs(
                    os.path.join(CGROUP_ROOT, cg_path.lstrip("/")), exist_ok=True
                )
                if _ensure_spec(tool, cg_spec, cname)[0]:
                    while _run(tool, ["-D", *uid_spec, "-j", cname]).returncode == 0:
                        pass
                    return True, "", "cgroupv2"
            except OSError:
                pass
        ok_u, err_u = _ensure_spec(tool, uid_spec, cname)
        return ok_u, err_u, "uid-fallback"
    ok_o, err_o = _ensure_spec(tool, ["OUTPUT"], cname)
    if not ok_o:
        return False, err_o, None
    for extra in ("DOCKER-USER", "FORWARD"):
        if _run(tool, ["-L", extra, "-n"]).returncode == 0:
            _ensure_spec(tool, [extra], cname)
    return True, "", None


def _parse_filter_save(stdout: str) -> tuple[set[str], list[list[str]]]:
    in_filter = False
    saw_filter = False
    chains: set[str] = set()
    rules: list[list[str]] = []
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("*"):
            in_filter = line == "*filter"
            if in_filter:
                saw_filter = True
            continue
        if not in_filter:
            continue
        if line == "COMMIT":
            in_filter = False
            continue
        if line.startswith(":"):
            parts = line[1:].split()
            if parts:
                chains.add(parts[0])
        elif line.startswith("-A "):
            try:
                tokens = shlex.split(line)
            except ValueError:
                tokens = line.split()
            rules.append(tokens)
    if not saw_filter:
        chains = {"INPUT", "FORWARD", "OUTPUT"}
    return chains, rules


def _plan_restore_hooks(
    tool: str, cname: str, wsl_mode: bool, cg_path: str
) -> tuple[list[str], str | None] | None:
    save_tool = f"{tool}-save"
    if not shutil.which(save_tool):
        return None
    try:
        save_res = subprocess.run(
            [save_tool, "-t", "filter"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if save_res.returncode != 0:
        return None
    chains, rules = _parse_filter_save(save_res.stdout or "")
    hook_lines: list[str] = []
    if wsl_mode:
        cg_spec, uid_spec = _wsl_specs(cg_path)
        cg_target = cg_path.lstrip("/")
        uid_rule = ["-A", *uid_spec, "-j", cname]
        if os.path.isfile(os.path.join(CGROUP_ROOT, "cgroup.controllers")):
            try:
                os.makedirs(os.path.join(CGROUP_ROOT, cg_target), exist_ok=True)
            except OSError:
                pass
            else:
                has_cg = any(
                    len(r) == 8
                    and r[:5] == ["-A", "OUTPUT", "-m", "cgroup", "--path"]
                    and r[5].lstrip("/") == cg_target
                    and r[6:] == ["-j", cname]
                    for r in rules
                )
                if not has_cg:
                    hook_lines.append(
                        f"-I {cg_spec[0]} 1 {' '.join(cg_spec[1:])} -j {cname}"
                    )
                stale_uid_count = sum(1 for r in rules if r == uid_rule)
                for _ in range(stale_uid_count):
                    hook_lines.append(f"-D {' '.join(uid_spec)} -j {cname}")
                return hook_lines, "cgroupv2"
        if not any(r == uid_rule for r in rules):
            hook_lines.append(f"-I {uid_spec[0]} 1 {' '.join(uid_spec[1:])} -j {cname}")
        return hook_lines, "uid-fallback"
    if not any(r == ["-A", "OUTPUT", "-j", cname] for r in rules):
        hook_lines.append(f"-I OUTPUT 1 -j {cname}")
    for extra in ("DOCKER-USER", "FORWARD"):
        if extra in chains and not any(r == ["-A", extra, "-j", cname] for r in rules):
            hook_lines.append(f"-I {extra} 1 -j {cname}")
    return hook_lines, None


def hooks_intact(
    tool: str,
    cname: str,
    wsl_mode: bool,
    cg_path: str,
    conf: str | None = None,
) -> bool:
    spec = (
        _wsl_specs(cg_path)[0 if conf == "cgroupv2" else 1] if wsl_mode else ["OUTPUT"]
    )
    return _run(tool, ["-C", *spec, "-j", cname]).returncode == 0


def remove_hooks(tool: str, cname: str, wsl_mode: bool, cg_path: str) -> None:
    specs: list[list[str]] = (
        list(_wsl_specs(cg_path))
        if wsl_mode
        else [
            ["OUTPUT"],
            *(
                [x]
                for x in ("DOCKER-USER", "FORWARD")
                if _run(tool, ["-L", x, "-n"]).returncode == 0
            ),
        ]
    )
    for spec in specs:
        for _ in range(8):
            if _run(tool, ["-D", *spec, "-j", cname]).returncode != 0:
                break


def build_chain_rules(
    cidrs: Sequence[str],
    nameservers: Sequence[str],
    mode: str,
    proxy_host: str | None,
    proxy_port: int | None,
    extra_ips: Sequence[str],
    dp: int,
    lp: int,
    state_mode: str,
    deny: str,
    is_v6: bool,
) -> list[list[str]]:
    rules: list[list[str]] = [["-o", "lo", "-j", "ACCEPT"]]
    if state_mode in ("conntrack", "state"):
        rules.append(
            [
                "-m",
                state_mode,
                "--ctstate" if state_mode == "conntrack" else "--state",
                "ESTABLISHED,RELATED",
                "-j",
                "ACCEPT",
            ]
        )
    rules.extend(
        [
            ["-p", "tcp", "--sport", str(p), "!", "--syn", "-j", "ACCEPT"]
            for p in (dp, lp)
        ]
    )
    if mode != "none" and proxy_host and proxy_port:
        try:
            pip = ipaddress.ip_address(proxy_host)
            if pip.version == (6 if is_v6 else 4) and not pip.is_loopback:
                rules.append(
                    [
                        "-p",
                        "tcp",
                        "-d",
                        str(pip),
                        "--dport",
                        str(proxy_port),
                        "-j",
                        "ACCEPT",
                    ]
                )
        except ValueError:
            pass
    if mode == "all":
        for ns in nameservers:
            rules.extend(
                [
                    ["-p", "udp", "-d", ns, "--dport", "53", "-j", "ACCEPT"],
                    ["-p", "tcp", "-d", ns, "--dport", "53", "-j", "ACCEPT"],
                ]
            )
    rules.extend([["-d", c, "-j", deny] for c in cidrs])
    if mode == "allowlist":
        rules.extend([["-d", ip, "-j", "ACCEPT"] for ip in extra_ips] + [["-j", deny]])
    elif mode == "none":
        rules.append(["-j", deny])
    return rules


def apply_chain(
    tool: str,
    cidrs: Sequence[str],
    nameservers: Sequence[str],
    mode: str,
    proxy_host: str | None,
    proxy_port: int | None,
    extra_ips: Sequence[str],
    dp: int,
    lp: int,
    wsl_mode: bool,
    cg_path: str,
    is_v6: bool,
) -> tuple[bool, str, str, str | None]:
    restore = f"{tool}-restore"
    if shutil.which(restore):
        combos = (
            ("conntrack", "REJECT"),
            ("conntrack", "DROP"),
            ("state", "REJECT"),
            ("state", "DROP"),
            ("none", "REJECT"),
            ("none", "DROP"),
        )
        planned = _plan_restore_hooks(tool, CHAIN_NAME, wsl_mode, cg_path)
        need_rules_only_fallback = planned is None
        if planned is not None:
            hook_lines, conf = planned
            for st, deny in combos:
                lines = [
                    f"-A {CHAIN_NAME} {' '.join(r)}"
                    for r in build_chain_rules(
                        cidrs,
                        nameservers,
                        mode,
                        proxy_host,
                        proxy_port,
                        extra_ips,
                        dp,
                        lp,
                        st,
                        deny,
                        is_v6,
                    )
                ]
                payload = "\n".join(
                    [
                        "*filter",
                        f":{CHAIN_NAME} - [0:0]",
                        f"-F {CHAIN_NAME}",
                        *lines,
                        *hook_lines,
                        "COMMIT",
                        "",
                    ]
                )
                if _run(restore, ["--noflush"], payload).returncode == 0:
                    return True, "", "restore", conf
            need_rules_only_fallback = bool(hook_lines)
        if need_rules_only_fallback:
            for st, deny in combos:
                lines = [
                    f"-A {CHAIN_NAME} {' '.join(r)}"
                    for r in build_chain_rules(
                        cidrs,
                        nameservers,
                        mode,
                        proxy_host,
                        proxy_port,
                        extra_ips,
                        dp,
                        lp,
                        st,
                        deny,
                        is_v6,
                    )
                ]
                payload = "\n".join(
                    [
                        "*filter",
                        f":{CHAIN_NAME} - [0:0]",
                        f"-F {CHAIN_NAME}",
                        *lines,
                        "COMMIT",
                        "",
                    ]
                )
                if _run(restore, ["--noflush"], payload).returncode == 0:
                    ok_h, err_h, conf = ensure_hooks(
                        tool, CHAIN_NAME, wsl_mode, cg_path
                    )
                    return ok_h, err_h, "restore", conf

    def _pop(cname: str) -> tuple[bool, str]:
        _run(tool, ["-N", cname])
        fl = _run(tool, ["-F", cname])
        if fl.returncode != 0:
            return False, fl.stderr.strip() or f"{tool} -F {cname} failed"
        st = (
            "conntrack"
            if _run(
                tool,
                [
                    "-A",
                    cname,
                    "-m",
                    "conntrack",
                    "--ctstate",
                    "ESTABLISHED,RELATED",
                    "-j",
                    "ACCEPT",
                ],
            ).returncode
            == 0
            else (
                "state"
                if _run(
                    tool,
                    [
                        "-A",
                        cname,
                        "-m",
                        "state",
                        "--state",
                        "ESTABLISHED,RELATED",
                        "-j",
                        "ACCEPT",
                    ],
                ).returncode
                == 0
                else "none"
            )
        )
        _run(tool, ["-F", cname])
        deny = "REJECT"
        for r in build_chain_rules(
            cidrs,
            nameservers,
            mode,
            proxy_host,
            proxy_port,
            extra_ips,
            dp,
            lp,
            st,
            deny,
            is_v6,
        ):
            rule = [*r[:-1], deny] if r[-1] == "REJECT" else r
            if (
                _run(tool, ["-A", cname, *rule]).returncode != 0
                and rule[-1] == "REJECT"
            ):
                deny = "DROP"
                _run(tool, ["-A", cname, *rule[:-1], "DROP"])
        return True, ""

    staged = any(
        hooks_intact(tool, CHAIN_NAME, wsl_mode, cg_path, c)
        for c in (("cgroupv2", "uid-fallback") if wsl_mode else (None,))
    )
    if staged:
        stage_ok, stage_err = _pop(STAGE_CHAIN_NAME)
        if (
            not stage_ok
            or not ensure_hooks(tool, STAGE_CHAIN_NAME, wsl_mode, cg_path)[0]
        ):
            _run(tool, ["-F", STAGE_CHAIN_NAME])
            _run(tool, ["-X", STAGE_CHAIN_NAME])
            return False, stage_err or "stage hook failed", "staging", None
    try:
        ok_m, err_m = _pop(CHAIN_NAME)
        if not ok_m:
            return False, err_m, "staging", None
        ok_h, err_h, conf = ensure_hooks(tool, CHAIN_NAME, wsl_mode, cg_path)
        return ok_h, err_h, "staging", conf
    finally:
        if staged:
            remove_hooks(tool, STAGE_CHAIN_NAME, wsl_mode, cg_path)
            _run(tool, ["-F", STAGE_CHAIN_NAME])
            _run(tool, ["-X", STAGE_CHAIN_NAME])


def _proxy_config(
    proxy_host: str | None, proxy_port: int | None
) -> tuple[str, list[tuple[str, str]]] | None:
    if not proxy_host or not proxy_port:
        return None
    try:
        ip = ipaddress.ip_address(str(proxy_host).split("%", 1)[0])
        host_fmt = f"[{ip}]" if ip.version == 6 else str(ip)
    except ValueError:
        return None
    proxy_url = f"http://{host_fmt}:{int(proxy_port)}"
    no_proxy = (
        os.environ.get("NO_PROXY")
        or os.environ.get("no_proxy")
        or "localhost,127.0.0.1,::1,.localhost"
    ).strip()
    if not no_proxy or any(ord(c) < 32 or ord(c) == 127 for c in no_proxy):
        no_proxy = "localhost,127.0.0.1,::1,.localhost"
    pairs = [
        ("HI0_EGRESS_PROXY_URL", proxy_url),
        ("HTTP_PROXY", proxy_url),
        ("http_proxy", proxy_url),
        ("HTTPS_PROXY", proxy_url),
        ("https_proxy", proxy_url),
        ("ALL_PROXY", proxy_url),
        ("all_proxy", proxy_url),
        ("NO_PROXY", no_proxy),
        ("no_proxy", no_proxy),
    ]
    return proxy_url, pairs


def _parent_writable(path: str) -> bool:
    parent = os.path.dirname(path) or "."
    while parent and not os.path.exists(parent):
        nxt = os.path.dirname(parent)
        if nxt == parent:
            break
        parent = nxt
    return os.access(parent or ".", os.W_OK)


def proxy_files_match(proxy_host: str | None, proxy_port: int | None) -> bool:
    cfg = _proxy_config(proxy_host, proxy_port)
    if cfg is None:
        if not proxy_host or not proxy_port:
            if (
                PROXY_ENV_FILE
                and os.path.exists(PROXY_ENV_FILE)
                and not os.path.islink(PROXY_ENV_FILE)
                and _parent_writable(PROXY_ENV_FILE)
            ):
                return False
            if (
                ETC_ENV_FILE
                and os.path.isfile(ETC_ENV_FILE)
                and not os.path.islink(ETC_ENV_FILE)
                and _parent_writable(ETC_ENV_FILE)
            ):
                try:
                    with open(ETC_ENV_FILE, encoding="utf-8", errors="ignore") as f:
                        for line in f:
                            if (
                                "=" in line
                                and line.split("=", 1)[0].strip() in PROXY_KEYS
                            ):
                                return False
                except OSError:
                    pass
            if (
                APT_PROXY_FILE
                and os.path.isfile(APT_PROXY_FILE)
                and not os.path.islink(APT_PROXY_FILE)
                and _parent_writable(APT_PROXY_FILE)
            ):
                return False
        return True
    proxy_url, pairs = cfg
    proxy_keys = {k for k, _ in pairs}
    if PROXY_ENV_FILE and not os.path.islink(PROXY_ENV_FILE):
        expected_sh = "".join(f"export {k}={shlex.quote(v)}\n" for k, v in pairs)
        try:
            with open(PROXY_ENV_FILE, encoding="utf-8") as f:
                if f.read() != expected_sh and _parent_writable(PROXY_ENV_FILE):
                    return False
        except OSError:
            if _parent_writable(PROXY_ENV_FILE):
                return False
    if ETC_ENV_FILE and not os.path.islink(ETC_ENV_FILE):
        expected_map = dict(pairs)
        try:
            actual_map: dict[str, str] = {}
            with open(ETC_ENV_FILE, encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if "=" in line:
                        k, v = line.rstrip("\r\n").split("=", 1)
                        ks = k.strip()
                        if ks in proxy_keys:
                            actual_map[ks] = v
            if actual_map != expected_map and _parent_writable(ETC_ENV_FILE):
                return False
        except OSError:
            if _parent_writable(ETC_ENV_FILE):
                return False
    if APT_PROXY_FILE and not os.path.islink(APT_PROXY_FILE):
        expected_apt = (
            f'Acquire::http::Proxy "{proxy_url}";\n'
            f'Acquire::https::Proxy "{proxy_url}";\n'
        )
        try:
            with open(APT_PROXY_FILE, encoding="utf-8") as f:
                if f.read() != expected_apt and _parent_writable(APT_PROXY_FILE):
                    return False
        except OSError:
            if _parent_writable(APT_PROXY_FILE):
                return False
    return True


def sync_proxy_env_files(proxy_host: str | None, proxy_port: int | None) -> None:
    if not proxy_host or not proxy_port:
        if (
            PROXY_ENV_FILE
            and os.path.exists(PROXY_ENV_FILE)
            and not os.path.islink(PROXY_ENV_FILE)
        ):
            try:
                os.unlink(PROXY_ENV_FILE)
            except OSError:
                pass
        if (
            ETC_ENV_FILE
            and os.path.isfile(ETC_ENV_FILE)
            and not os.path.islink(ETC_ENV_FILE)
        ):
            try:
                kept: list[str] = []
                changed = False
                with open(ETC_ENV_FILE, encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        k = line.split("=", 1)[0].strip() if "=" in line else ""
                        if k in PROXY_KEYS:
                            changed = True
                        else:
                            kept.append(line.rstrip("\r\n"))
                if changed:
                    tmp_env = f"{ETC_ENV_FILE}.tmp.{os.getpid()}"
                    with open(tmp_env, "w", encoding="utf-8") as f:
                        f.write(("\n".join(kept) + "\n") if kept else "")
                    os.chmod(tmp_env, 0o644)
                    os.replace(tmp_env, ETC_ENV_FILE)
            except OSError:
                pass
        if (
            APT_PROXY_FILE
            and os.path.isfile(APT_PROXY_FILE)
            and not os.path.islink(APT_PROXY_FILE)
        ):
            try:
                os.remove(APT_PROXY_FILE)
            except OSError:
                pass
        return
    cfg = _proxy_config(proxy_host, proxy_port)
    if cfg is None:
        return
    proxy_url, pairs = cfg
    proxy_keys = {k for k, _ in pairs}
    if PROXY_ENV_FILE and not os.path.islink(PROXY_ENV_FILE):
        try:
            if os.path.dirname(PROXY_ENV_FILE):
                os.makedirs(os.path.dirname(PROXY_ENV_FILE), exist_ok=True)
            tmp_sh = f"{PROXY_ENV_FILE}.tmp.{os.getpid()}"
            with open(tmp_sh, "w", encoding="utf-8") as f:
                for k, v in pairs:
                    f.write(f"export {k}={shlex.quote(v)}\n")
            os.chmod(tmp_sh, 0o644)
            os.replace(tmp_sh, PROXY_ENV_FILE)
        except OSError:
            pass
    if ETC_ENV_FILE and not os.path.islink(ETC_ENV_FILE):
        try:
            kept = []
            if os.path.isfile(ETC_ENV_FILE):
                with open(ETC_ENV_FILE, encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        k = line.split("=", 1)[0].strip() if "=" in line else ""
                        if k not in proxy_keys:
                            kept.append(line.rstrip("\r\n"))
            for k, v in pairs:
                kept.append(f"{k}={v}")
            if os.path.dirname(ETC_ENV_FILE):
                os.makedirs(os.path.dirname(ETC_ENV_FILE), exist_ok=True)
            tmp_env = f"{ETC_ENV_FILE}.tmp.{os.getpid()}"
            with open(tmp_env, "w", encoding="utf-8") as f:
                f.write("\n".join(kept) + "\n")
            os.chmod(tmp_env, 0o644)
            os.replace(tmp_env, ETC_ENV_FILE)
        except OSError:
            pass
    if APT_PROXY_FILE and not os.path.islink(APT_PROXY_FILE):
        try:
            if os.path.dirname(APT_PROXY_FILE):
                os.makedirs(os.path.dirname(APT_PROXY_FILE), exist_ok=True)
            tmp_apt = f"{APT_PROXY_FILE}.tmp.{os.getpid()}"
            with open(tmp_apt, "w", encoding="utf-8") as f:
                f.write(
                    f'Acquire::http::Proxy "{proxy_url}";\n'
                    f'Acquire::https::Proxy "{proxy_url}";\n'
                )
            os.chmod(tmp_apt, 0o644)
            os.replace(tmp_apt, APT_PROXY_FILE)
        except OSError:
            pass


def _norm_mode(raw: Any) -> str:
    m = str(raw or "all").strip().lower()
    return {"standard": "all", "offline": "none"}.get(
        m, m if m in ("all", "allowlist", "none") else "all"
    )


def _norm_doms(raw: Any) -> list[str]:
    items = raw if isinstance(raw, list) else re.split(r"[\s,;]+", str(raw or ""))
    out: dict[str, None] = {}
    for x in items:
        d = str(x or "").strip().lower().rstrip(".")
        if d and DOMAIN_RE.match(d):
            out[d] = None
            if len(out) >= 64:
                break
    return list(out)


def _run_locked(argv: Sequence[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    refresh = "--refresh-if-changed" in args
    req: dict[str, Any] = {}
    for a in args:
        if a.strip().startswith("{"):
            try:
                p = json.loads(a)
                req = p if isinstance(p, dict) else {}
            except ValueError:
                req = {}
            break
    saved = (
        read_json_dict(POLICY_RUN_FILE)
        if (
            POLICY_RUN_FILE
            and not os.path.islink(POLICY_RUN_FILE)
            and os.path.isfile(POLICY_RUN_FILE)
        )
        else {}
    )
    if req:
        mode = _norm_mode(req.get("mode"))
        allowed = _norm_doms(req.get("allowedDomains") or [])
        refresh = refresh or req.get("refreshIfChanged") is True
    elif (os.environ.get("HI0_EGRESS_MODE") or "").strip():
        mode = _norm_mode(os.environ.get("HI0_EGRESS_MODE"))
        allowed = _norm_doms(os.environ.get("HI0_EGRESS_ALLOWED_DOMAINS") or "")
    else:
        mode, allowed = (
            (
                _norm_mode(saved.get("mode")),
                _norm_doms(saved.get("allowedDomains") or []),
            )
            if saved
            else ("all", [])
        )
    proxy_host, proxy_port = _resolve_proxy(req, saved)
    extra_v4, extra_v6 = _norm_extra_ips(
        req.get(
            "extraAllowedIps",
            req.get(
                "extra_allowed_ips",
                os.environ.get("HI0_EGRESS_EXTRA_ALLOWED_IPS")
                or saved.get("extraAllowedIps")
                or [],
            ),
        )
    )
    dp = _port(req.get("displayPort") or os.environ.get("HI0_DISPLAY_PORT"), 48080)
    lp = _port(req.get("launcherPort") or os.environ.get("HI0_LAUNCHER_PORT"), 48081)
    assert dp is not None and lp is not None
    wsl_mode = is_wsl()
    cg_path = _cg_path(
        req.get("wslCgroupPath") or os.environ.get("HI0_WSL_CGROUP_PATH")
    )
    if req:
        try:
            atomic_write_json(
                POLICY_RUN_FILE,
                {
                    "mode": mode,
                    "allowedDomains": allowed,
                    "egressProxyHost": proxy_host,
                    "egressProxyPort": proxy_port,
                    "extraAllowedIps": extra_v4 + extra_v6,
                },
            )
        except OSError:
            pass
    if not shutil.which("iptables"):
        sync_proxy_env_files(proxy_host, proxy_port)
        _emit(
            {
                "ok": False,
                "firewallActive": False,
                "mode": mode,
                "egressMode": mode,
                "allowedDomains": allowed,
                "blockedCidrs": [],
                "error": "iptables binary not installed",
            }
        )
        return
    v4_ns, v6_ns = (
        (read_nameservers(False), read_nameservers(True)) if mode == "all" else ([], [])
    )
    rhash = hashlib.sha256(
        json.dumps(
            {
                "v": 4,
                "mode": mode,
                "wsl": wsl_mode,
                "cg": cg_path,
                "dp": dp,
                "lp": lp,
                "ph": proxy_host,
                "pp": proxy_port,
                "v4n": v4_ns,
                "v6n": v6_ns,
                "e4": extra_v4,
                "e6": extra_v6,
                "b4": IPV4_BLOCKED,
                "b6": IPV6_BLOCKED,
            },
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    has_v6 = bool(shutil.which("ip6tables"))
    if (
        refresh
        and (prev := read_json_dict(STATUS_FILE)).get("firewallActive") is True
        and prev.get("rulesHash") == rhash
        and proxy_files_match(proxy_host, proxy_port)
        and hooks_intact(
            "iptables", CHAIN_NAME, wsl_mode, cg_path, prev.get("wslConfinement")
        )
        and (
            not has_v6
            or prev.get("ipv6Active") is not True
            or hooks_intact(
                "ip6tables", CHAIN_NAME, wsl_mode, cg_path, prev.get("wslConfinement")
            )
        )
    ):
        _emit(
            {
                **prev,
                "ok": True,
                "firewallActive": True,
                "mode": mode,
                "egressMode": mode,
                "allowedDomains": allowed,
                "applyMethod": "unchanged",
                "unchanged": True,
            }
        )
        return
    sync_proxy_env_files(proxy_host, proxy_port)
    if has_v6:
        v4_res: dict[str, Any] = {}
        v6_res: dict[str, Any] = {}

        def _run_v4() -> None:
            try:
                v4_res["val"] = apply_chain(
                    "iptables",
                    IPV4_BLOCKED,
                    v4_ns,
                    mode,
                    proxy_host,
                    proxy_port,
                    extra_v4,
                    dp,
                    lp,
                    wsl_mode,
                    cg_path,
                    False,
                )
            except Exception as exc:  # noqa: BLE001
                v4_res["err"] = exc

        def _run_v6() -> None:
            try:
                v6_res["val"] = apply_chain(
                    "ip6tables",
                    IPV6_BLOCKED,
                    v6_ns,
                    mode,
                    proxy_host,
                    proxy_port,
                    extra_v6,
                    dp,
                    lp,
                    wsl_mode,
                    cg_path,
                    True,
                )
            except Exception as exc:  # noqa: BLE001
                v6_res["err"] = exc

        t4 = threading.Thread(target=_run_v4)
        t6 = threading.Thread(target=_run_v6)
        t4.start()
        t6.start()
        t4.join()
        t6.join()
        if "err" in v4_res:
            raise v4_res["err"]
        ok4, err4, method4, wsl_conf = v4_res["val"]
        if "err" in v6_res:
            ok6, err6 = False, str(v6_res["err"])
        else:
            ok6, err6, _, _ = v6_res["val"]
    else:
        ok4, err4, method4, wsl_conf = apply_chain(
            "iptables",
            IPV4_BLOCKED,
            v4_ns,
            mode,
            proxy_host,
            proxy_port,
            extra_v4,
            dp,
            lp,
            wsl_mode,
            cg_path,
            False,
        )
        ok6, err6 = False, ""
    if not ok4:
        _emit(
            {
                "ok": False,
                "firewallActive": False,
                "mode": mode,
                "egressMode": mode,
                "allowedDomains": allowed,
                "ipv6Active": False,
                "blockedCidrs": [],
                "error": f"iptables failed: {err4}",
                **({"wslConfinement": wsl_conf} if wsl_mode and wsl_conf else {}),
            }
        )
        return
    cidrs, v6_ok, v6_err = list(IPV4_BLOCKED), False, None
    if has_v6:
        if ok6:
            v6_ok, cidrs = True, [*cidrs, *IPV6_BLOCKED]
        elif err6:
            v6_err = err6
    _emit(
        {
            "ok": True,
            "firewallActive": True,
            "mode": mode,
            "egressMode": mode,
            "allowedDomains": allowed,
            "egressProxyHost": proxy_host,
            "egressProxyPort": proxy_port,
            "extraAllowedIps": extra_v4 + extra_v6,
            "ipv6Active": v6_ok,
            "blockedCidrs": cidrs,
            "rulesHash": rhash,
            "applyMethod": method4,
            "unchanged": False,
            **(
                {"wslConfinement": wsl_conf or "uid-fallback", "wslCgroupPath": cg_path}
                if wsl_mode
                else {}
            ),
            **({"ipv6Error": v6_err} if v6_err else {}),
        }
    )


def main(argv: Sequence[str] | None = None) -> None:
    lock_fd: int | None = None
    if fcntl is not None and LOCK_FILE:
        try:
            if os.path.dirname(LOCK_FILE):
                os.makedirs(os.path.dirname(LOCK_FILE), exist_ok=True)
            lock_fd = os.open(LOCK_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
        except OSError:
            if lock_fd is not None:
                try:
                    os.close(lock_fd)
                except OSError:
                    pass
                lock_fd = None
    try:
        _run_locked(argv)
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass


if __name__ == "__main__":
    main()
PY
