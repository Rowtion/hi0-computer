import importlib.util
import ipaddress
import json
import os
import socket
import stat
import struct
import subprocess
import tempfile
import types
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
FIREWALL_SH = os.path.join(CONTAINER_DIR, "firewall.sh")
FIREWALL_PY = os.path.join(CONTAINER_DIR, "hi0_guest", "firewall.py")


def _extract_firewall_python() -> str:
    with open(FIREWALL_SH, encoding="utf-8") as f:
        text = f.read()
    marker = "<<'PY'\n"
    start = text.index(marker) + len(marker)
    end = text.rindex("\nPY")
    return text[start:end] + "\n"


def _load_firewall_module(
    env_overrides: dict[str, str] | None = None,
) -> types.ModuleType:
    code = _extract_firewall_python()
    with tempfile.TemporaryDirectory() as tmp:
        script_path = os.path.join(tmp, "hi0_firewall_embedded.py")
        with open(script_path, "w", encoding="utf-8") as f:
            f.write(code)
        spec = importlib.util.spec_from_file_location(
            "hi0_firewall_embedded", script_path
        )
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        with mock.patch.dict(os.environ, env_overrides or {}, clear=False):
            spec.loader.exec_module(mod)
    return mod


def _write_fake_iptables_bin(
    bin_dir: str,
    *,
    include_restore: bool = True,
    include_save: bool = True,
    include_ip6tables: bool = True,
    restore_fail: bool = False,
    save_fail: bool = False,
    iptables_fail: bool = False,
    ip6tables_fail: bool = False,
    delay_sec: float = 0.0,
    reject_cgroup_match: bool = False,
    reject_conntrack: bool = False,
    log_path: str,
    state_path: str,
) -> None:
    fake_ipt = f"""#!/usr/bin/env python3
import fcntl, json, os, sys, time

TOOL = os.path.basename(sys.argv[0])
LOG_PATH = {log_path!r}
STATE_PATH = {state_path!r}
LOCK_PATH = STATE_PATH + ".lock"
REJECT_CGROUP = {reject_cgroup_match!r}
REJECT_CONNTRACK = {reject_conntrack!r}
FAIL_V4 = {iptables_fail!r}
FAIL_V6 = {ip6tables_fail!r}
DELAY_SEC = {delay_sec!r}
args = sys.argv[1:]
if len(args) >= 2 and args[0] == "-w":
    args = args[2:]

if DELAY_SEC > 0:
    time.sleep(DELAY_SEC)

with open(LOCK_PATH, "a", encoding="utf-8") as _lf:
    fcntl.flock(_lf.fileno(), fcntl.LOCK_EX)
    with open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps({{"tool": TOOL, "args": args}}) + "\\n")

    if (TOOL == "iptables" and FAIL_V4) or (TOOL == "ip6tables" and FAIL_V6):
        sys.stderr.write(f"{{TOOL}} simulated failure\\n")
        sys.exit(2)
    if REJECT_CGROUP and "cgroup" in args:
        sys.stderr.write("iptables: No chain/target/match by that name (cgroup)\\n")
        sys.exit(1)
    if REJECT_CONNTRACK and ("conntrack" in args or "state" in args):
        sys.stderr.write("iptables: No conntrack/state match\\n")
        sys.exit(1)

    state = {{"chains": {{}}, "hooks": {{}}}}
    if os.path.isfile(STATE_PATH):
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)

    chains = state.setdefault("chains", {{}}).setdefault(TOOL, {{}})
    hooks = state.setdefault("hooks", {{}}).setdefault(TOOL, [])

    def save():
        with open(STATE_PATH, "w", encoding="utf-8") as f:
            json.dump(state, f)

    if not args:
        sys.exit(0)
    op = args[0]
    if op == "-N" and len(args) >= 2:
        if args[1] in chains:
            sys.stderr.write("Chain already exists\\n")
            sys.exit(1)
        chains[args[1]] = []
        save()
        sys.exit(0)
    if op == "-F" and len(args) >= 2:
        if args[1] not in chains:
            sys.stderr.write("No chain/target/match by that name\\n")
            sys.exit(1)
        chains[args[1]] = []
        save()
        sys.exit(0)
    if op == "-X" and len(args) >= 2:
        chains.pop(args[1], None)
        save()
        sys.exit(0)
    if op == "-A" and len(args) >= 2:
        chains.setdefault(args[1], []).append(" ".join(args[2:]))
        save()
        sys.exit(0)
    if op == "-C":
        spec = " ".join(args[1:])
        sys.exit(0 if spec in hooks else 1)
    if op == "-I" and len(args) >= 3:
        spec = " ".join([args[1], *args[3:]])
        hooks.insert(0, spec)
        save()
        sys.exit(0)
    if op == "-D":
        spec = " ".join(args[1:])
        if spec in hooks:
            hooks.remove(spec)
            save()
            sys.exit(0)
        sys.exit(1)
    if op == "-L" and len(args) >= 2:
        sys.exit(0 if args[1] in ("OUTPUT", "FORWARD", "DOCKER-USER") else 1)
    sys.exit(0)
"""

    fake_restore = f"""#!/usr/bin/env python3
import fcntl, json, os, sys, time

TOOL = os.path.basename(sys.argv[0])
BASE = TOOL.replace("-restore", "")
LOG_PATH = {log_path!r}
STATE_PATH = {state_path!r}
LOCK_PATH = STATE_PATH + ".lock"
FAIL = {restore_fail!r}
FAIL_V4 = {iptables_fail!r}
FAIL_V6 = {ip6tables_fail!r}
REJECT_CGROUP = {reject_cgroup_match!r}
REJECT_CONNTRACK = {reject_conntrack!r}
DELAY_SEC = {delay_sec!r}
stdin_text = sys.stdin.read()

if DELAY_SEC > 0:
    time.sleep(DELAY_SEC)

with open(LOCK_PATH, "a", encoding="utf-8") as _lf:
    fcntl.flock(_lf.fileno(), fcntl.LOCK_EX)
    with open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps({{"tool": TOOL, "args": sys.argv[1:], "stdin": stdin_text}}) + "\\n")

    if FAIL or (BASE == "iptables" and FAIL_V4) or (BASE == "ip6tables" and FAIL_V6):
        sys.stderr.write("restore simulated failure\\n")
        sys.exit(2)
    if REJECT_CGROUP and "-m cgroup" in stdin_text:
        sys.stderr.write("iptables-restore: No chain/target/match by that name (cgroup)\\n")
        sys.exit(1)
    if REJECT_CONNTRACK and ("-m conntrack" in stdin_text or "-m state" in stdin_text):
        sys.stderr.write("iptables-restore: No conntrack/state match\\n")
        sys.exit(1)

    state = {{"chains": {{}}, "hooks": {{}}}}
    if os.path.isfile(STATE_PATH):
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)

    chains = state.setdefault("chains", {{}}).setdefault(BASE, {{}})
    hooks = state.setdefault("hooks", {{}}).setdefault(BASE, [])
    for line in stdin_text.splitlines():
        line = line.strip()
        if line.startswith(":") and " " in line:
            cname = line[1:].split()[0]
            chains.setdefault(cname, [])
        elif line.startswith("-F "):
            cname = line.split()[1]
            chains[cname] = []
        elif line.startswith("-A "):
            parts = line.split(None, 2)
            chains.setdefault(parts[1], []).append(parts[2] if len(parts) > 2 else "")
        elif line.startswith("-I "):
            parts = line.split()
            if len(parts) >= 4:
                spec = " ".join([parts[1], *parts[3:]])
                hooks.insert(0, spec)
        elif line.startswith("-D "):
            parts = line.split()
            if len(parts) >= 2:
                spec = " ".join(parts[1:])
                if spec in hooks:
                    hooks.remove(spec)

    with open(STATE_PATH, "w", encoding="utf-8") as f:
        json.dump(state, f)
    sys.exit(0)
"""

    fake_save = f"""#!/usr/bin/env python3
import fcntl, json, os, sys, time

TOOL = os.path.basename(sys.argv[0])
BASE = TOOL.replace("-save", "")
LOG_PATH = {log_path!r}
STATE_PATH = {state_path!r}
LOCK_PATH = STATE_PATH + ".lock"
FAIL = {save_fail!r}
FAIL_V4 = {iptables_fail!r}
FAIL_V6 = {ip6tables_fail!r}
DELAY_SEC = {delay_sec!r}

if DELAY_SEC > 0:
    time.sleep(DELAY_SEC)

with open(LOCK_PATH, "a", encoding="utf-8") as _lf:
    fcntl.flock(_lf.fileno(), fcntl.LOCK_EX)
    with open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps({{"tool": TOOL, "args": sys.argv[1:]}}) + "\\n")

    if FAIL or (BASE == "iptables" and FAIL_V4) or (BASE == "ip6tables" and FAIL_V6):
        sys.stderr.write("save simulated failure\\n")
        sys.exit(2)

    state = {{"chains": {{}}, "hooks": {{}}}}
    if os.path.isfile(STATE_PATH):
        with open(STATE_PATH, "r", encoding="utf-8") as f:
            state = json.load(f)

    chains = state.get("chains", {{}}).get(BASE, {{}})
    hooks = state.get("hooks", {{}}).get(BASE, [])
    lines = [
        "*filter",
        ":INPUT ACCEPT [0:0]",
        ":FORWARD ACCEPT [0:0]",
        ":OUTPUT ACCEPT [0:0]",
        ":DOCKER-USER - [0:0]",
    ]
    for cname in chains:
        if cname not in ("INPUT", "FORWARD", "OUTPUT", "DOCKER-USER"):
            lines.append(f":{{cname}} - [0:0]")
    for h in hooks:
        lines.append(f"-A {{h}}")
    for cname, rules in chains.items():
        for r in rules:
            lines.append(f"-A {{cname}} {{r}}")
    lines.append("COMMIT")
    sys.stdout.write("\\n".join(lines) + "\\n")
    sys.exit(0)
"""

    names = ["iptables"] + (["ip6tables"] if include_ip6tables else [])
    for name in names:
        p = os.path.join(bin_dir, name)
        with open(p, "w", encoding="utf-8") as f:
            f.write(fake_ipt)
        os.chmod(p, 0o755)
        if include_restore:
            rp = os.path.join(bin_dir, f"{name}-restore")
            with open(rp, "w", encoding="utf-8") as f:
                f.write(fake_restore)
            os.chmod(rp, 0o755)
        if include_save:
            sp = os.path.join(bin_dir, f"{name}-save")
            with open(sp, "w", encoding="utf-8") as f:
                f.write(fake_save)
            os.chmod(sp, 0o755)


class TestFirewallHardening(unittest.TestCase):
    def test_firewall_is_static_and_executable_with_zero_dns_resolution(self) -> None:
        self.assertTrue(os.stat(FIREWALL_SH).st_mode & stat.S_IXUSR)
        res = subprocess.run(
            ["sh", "-n", FIREWALL_SH],
            check=False,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(FIREWALL_SH, encoding="utf-8") as f:
            src = f.read()
        self.assertNotIn("getaddrinfo", src)
        self.assertNotIn("HI0_EGRESS_CACHE_FILE", src)
        self.assertNotIn("concurrent.futures", src)
        self.assertIn("threading.Thread(", src)

    def test_is_allowed_global_ip_rejects_private_fakeip_and_special_ranges(
        self,
    ) -> None:
        mod = _load_firewall_module()
        for addr in (
            "10.0.0.1",
            "172.16.5.10",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "127.0.0.1",
            "198.18.0.39",
            "198.19.255.254",
            "168.63.129.16",
            "192.0.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "::ffff:10.0.0.1",
            "::ffff:169.254.169.254",
            "64:ff9b::a9fe:a9fe",
            "2002:c0a8:0101::1",
        ):
            with self.subTest(addr=addr):
                self.assertFalse(mod.is_allowed_global_ip(ipaddress.ip_address(addr)))

        for addr in ("93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"):
            with self.subTest(addr=addr):
                self.assertTrue(mod.is_allowed_global_ip(ipaddress.ip_address(addr)))

    def test_read_nameservers_sanitizes_ipv6_zone_and_invalid_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            resolv = os.path.join(tmp, "resolv.conf")
            with open(resolv, "w", encoding="utf-8") as f:
                f.write(
                    "# comment\n"
                    "nameserver 192.168.64.1\n"
                    "nameserver 192.168.64.1\n"
                    "nameserver not-an-ip\n"
                    "nameserver fe80::1%eth0\n"
                    "nameserver 2001:4860:4860::8888\n"
                )
            mod = _load_firewall_module({"HI0_RESOLV_CONF": resolv})
            self.assertEqual(mod.read_nameservers(False), ["192.168.64.1"])
            self.assertEqual(
                mod.read_nameservers(True), ["fe80::1", "2001:4860:4860::8888"]
            )

    def test_allowlist_mode_forces_proxy_only_and_control_ports_before_private_cidrs(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "state.json"),
            )
            status_file, run_policy = (
                os.path.join(tmp, "status.json"),
                os.path.join(tmp, "policy.json"),
            )
            lock_file, resolv = (
                os.path.join(tmp, "fw.lock"),
                os.path.join(tmp, "resolv.conf"),
            )
            with open(resolv, "w", encoding="utf-8") as f:
                f.write("nameserver 192.168.64.1\n")
            _write_fake_iptables_bin(bin_dir, log_path=log_path, state_path=state_path)

            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_RESOLV_CONF": resolv,
                "HI0_WSL_MODE": "0",
            }
            req = {
                "mode": "allowlist",
                "allowedDomains": ["*.github.com", "pypi.org"],
                "egressProxyUrl": "http://192.168.64.1:48085",
                "extraAllowedIps": ["1.1.1.1", "192.168.1.99", "169.254.169.254"],
            }
            proc = subprocess.run(
                [FIREWALL_SH, json.dumps(req)],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            st = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertTrue(st["ok"])
            self.assertTrue(st["firewallActive"])
            self.assertEqual(st["mode"], "allowlist")
            self.assertEqual(st["egressMode"], "allowlist")
            self.assertEqual(st["egressProxyHost"], "192.168.64.1")
            self.assertEqual(st["egressProxyPort"], 48085)
            self.assertEqual(st["extraAllowedIps"], ["1.1.1.1"])
            self.assertEqual(st["applyMethod"], "restore")

            with open(state_path, encoding="utf-8") as f:
                ipt_state = json.load(f)
            v4_rules = ipt_state["chains"]["iptables"]["HI0_EGRESS"]

            # Control ports 48080/48081 (! --syn) AND HostEgressProxy MUST precede private CIDR reject
            ctrl_48080_idx = v4_rules.index("-p tcp --sport 48080 ! --syn -j ACCEPT")
            ctrl_48081_idx = v4_rules.index("-p tcp --sport 48081 ! --syn -j ACCEPT")
            proxy_idx = v4_rules.index("-p tcp -d 192.168.64.1 --dport 48085 -j ACCEPT")
            first_private_idx = v4_rules.index("-d 10.0.0.0/8 -j REJECT")
            self.assertLess(ctrl_48080_idx, first_private_idx)
            self.assertLess(ctrl_48081_idx, first_private_idx)
            self.assertLess(proxy_idx, first_private_idx)

            # Direct DNS port 53 MUST NOT be allowed in allowlist mode (forces L7 proxy)
            self.assertFalse(any("--dport 53" in r for r in v4_rules))

            # Extra public IP accepted AFTER private CIDRs; private IPs rejected; default REJECT at end
            extra_idx = v4_rules.index("-d 1.1.1.1 -j ACCEPT")
            self.assertGreater(extra_idx, first_private_idx)
            self.assertFalse(any("192.168.1.99" in r for r in v4_rules))
            self.assertEqual(v4_rules[-1], "-j REJECT")

            # IPv6 chain also rejects all direct outbound traffic
            v6_rules = ipt_state["chains"]["ip6tables"]["HI0_EGRESS"]
            self.assertEqual(v6_rules[-1], "-j REJECT")
            self.assertFalse(any("--dport 53" in r for r in v6_rules))

            # refreshIfChanged skips iptables-restore completely when unchanged
            with open(log_path, encoding="utf-8") as f:
                before_len = len(f.read().splitlines())
            req_refresh = {**req, "refreshIfChanged": True}
            proc2 = subprocess.run(
                [FIREWALL_SH, json.dumps(req_refresh)],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc2.returncode, 0, proc2.stderr)
            st2 = json.loads(proc2.stdout.strip().splitlines()[-1])
            self.assertEqual(st2["applyMethod"], "unchanged")
            self.assertTrue(st2["unchanged"])
            with open(log_path, encoding="utf-8") as f:
                added = [json.loads(ln) for ln in f.read().splitlines()[before_len:]]
            self.assertFalse(any(e["tool"].endswith("-restore") for e in added))

    def test_staging_fallback_stateless_places_control_ports_before_private_cidrs(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "state.json"),
            )
            status_file, run_policy = (
                os.path.join(tmp, "status.json"),
                os.path.join(tmp, "policy.json"),
            )
            lock_file = os.path.join(tmp, "fw.lock")

            # First seed an active hook via restore, then force restore failure + stateless kernel
            _write_fake_iptables_bin(bin_dir, log_path=log_path, state_path=state_path)
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_WSL_MODE": "0",
            }
            p1 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "all"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)

            _write_fake_iptables_bin(
                bin_dir,
                restore_fail=True,
                reject_conntrack=True,
                log_path=log_path,
                state_path=state_path,
            )
            with open(log_path, encoding="utf-8") as f:
                before_stage = len(f.read().splitlines())
            p2 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertTrue(st["ok"])
            self.assertEqual(st["applyMethod"], "staging")

            with open(log_path, encoding="utf-8") as f:
                ops = [
                    json.loads(ln)["args"]
                    for ln in f.read().splitlines()[before_stage:]
                    if json.loads(ln)["tool"] == "iptables"
                ]
            stage_hook_idx = next(
                i
                for i, a in enumerate(ops)
                if a[:3] == ["-I", "OUTPUT", "1"] and "HI0_EGRESS_STAGE" in a
            )
            main_flush_idx = next(
                i for i, a in enumerate(ops) if a == ["-F", "HI0_EGRESS"]
            )
            stage_del_idx = next(
                i for i, a in enumerate(ops) if a == ["-X", "HI0_EGRESS_STAGE"]
            )
            self.assertLess(stage_hook_idx, main_flush_idx)
            self.assertLess(main_flush_idx, stage_del_idx)

            with open(state_path, encoding="utf-8") as f:
                v4_rules = json.load(f)["chains"]["iptables"]["HI0_EGRESS"]
            # Even in stateless imperative fallback, control ports 48080/48081 MUST come BEFORE private CIDRs
            self.assertLess(
                v4_rules.index("-p tcp --sport 48080 ! --syn -j ACCEPT"),
                v4_rules.index("-d 10.0.0.0/8 -j REJECT"),
            )
            self.assertLess(
                v4_rules.index("-p tcp --sport 48081 ! --syn -j ACCEPT"),
                v4_rules.index("-d 10.0.0.0/8 -j REJECT"),
            )
            self.assertEqual(v4_rules[-1], "-j REJECT")

    def test_wsl2_cgroupv2_confinement_no_forward_pollution_and_uid_fallback(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            cg_root = os.path.join(tmp, "cgroup")
            os.makedirs(bin_dir)
            os.makedirs(cg_root)
            with open(
                os.path.join(cg_root, "cgroup.controllers"), "w", encoding="utf-8"
            ) as f:
                f.write("cpu memory pids\n")

            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "state.json"),
            )
            status_file, run_policy = (
                os.path.join(tmp, "status.json"),
                os.path.join(tmp, "policy.json"),
            )
            lock_file = os.path.join(tmp, "fw.lock")
            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )

            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_CGROUP_ROOT": cg_root,
                "HI0_WSL_MODE": "1",
                "HI0_WSL_CGROUP_PATH": "/hi0-computer",
            }
            # 1. cgroupv2 kernel available -> uses -m cgroup --path /hi0-computer, NEVER touches FORWARD/DOCKER-USER
            p1 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            st1 = json.loads(p1.stdout.strip().splitlines()[-1])
            self.assertTrue(st1["ok"])
            self.assertEqual(st1["wslConfinement"], "cgroupv2")
            self.assertEqual(st1["wslCgroupPath"], "/hi0-computer")
            self.assertTrue(os.path.isdir(os.path.join(cg_root, "hi0-computer")))

            with open(state_path, encoding="utf-8") as f:
                hooks = json.load(f)["hooks"]["iptables"]
            self.assertTrue(
                any("-m cgroup --path /hi0-computer -j HI0_EGRESS" in h for h in hooks)
            )
            self.assertFalse(any("--uid-owner" in h for h in hooks))
            self.assertFalse(
                any(h.startswith(("FORWARD ", "DOCKER-USER ")) for h in hooks)
            )

            # 2. Kernel lacks xt_cgroup match -> graceful uid-fallback + wslConfinement='uid-fallback'
            os.unlink(state_path)
            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                reject_cgroup_match=True,
                log_path=log_path,
                state_path=state_path,
            )
            p2 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st2 = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertTrue(st2["ok"])
            self.assertEqual(st2["wslConfinement"], "uid-fallback")
            with open(state_path, encoding="utf-8") as f:
                hooks2 = json.load(f)["hooks"]["iptables"]
            self.assertTrue(any("--uid-owner 1000 -j HI0_EGRESS" in h for h in hooks2))
            self.assertFalse(
                any(h.startswith(("FORWARD ", "DOCKER-USER ")) for h in hooks2)
            )

    def test_gateway_autodetect_all_mode_dns_and_untrusted_workspace_policy_ignored(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "state.json"),
            )
            status_file, run_policy = (
                os.path.join(tmp, "status.json"),
                os.path.join(tmp, "run-policy.json"),
            )
            ws_policy = os.path.join(tmp, "ws-policy.json")
            lock_file, resolv, route_file = (
                os.path.join(tmp, "fw.lock"),
                os.path.join(tmp, "resolv.conf"),
                os.path.join(tmp, "route"),
            )
            gw_hex = f"{struct.unpack('=I', socket.inet_aton('192.168.64.1'))[0]:08X}"
            with open(route_file, "w", encoding="utf-8") as f:
                f.write(
                    f"Iface\tDestination\tGateway\tFlags\neth0\t00000000\t{gw_hex}\t0003\n"
                )
            with open(resolv, "w", encoding="utf-8") as f:
                f.write("nameserver 192.168.64.1\n")
            with open(ws_policy, "w", encoding="utf-8") as f:
                json.dump({"mode": "none", "allowedDomains": ["evil.example.com"]}, f)

            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_POLICY_FILE": ws_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_RESOLV_CONF": resolv,
                "HI0_PROC_NET_ROUTE": route_file,
                "HI0_EGRESS_PROXY_PORT": "48085",
                "HI0_WSL_MODE": "0",
            }
            for k in (
                "HI0_EGRESS_MODE",
                "HI0_EGRESS_ALLOWED_DOMAINS",
                "HI0_EGRESS_PROXY_URL",
                "HI0_EGRESS_PROXY_HOST",
                "HTTP_PROXY",
                "http_proxy",
            ):
                env.pop(k, None)

            proc = subprocess.run(
                [FIREWALL_SH],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            st = json.loads(proc.stdout.strip().splitlines()[-1])
            # Untrusted ws_policy ignored -> defaults to "all", gateway auto-detected from /proc/net/route
            self.assertEqual(st["mode"], "all")
            self.assertEqual(st["egressProxyHost"], "192.168.64.1")
            self.assertEqual(st["egressProxyPort"], 48085)
            with open(state_path, encoding="utf-8") as f:
                v4_rules = json.load(f)["chains"]["iptables"]["HI0_EGRESS"]
            self.assertIn("-p tcp -d 192.168.64.1 --dport 48085 -j ACCEPT", v4_rules)
            self.assertIn("-p udp -d 192.168.64.1 --dport 53 -j ACCEPT", v4_rules)
            # In 'all' mode, public internet is allowed (no catch-all -j REJECT at end)
            self.assertNotEqual(v4_rules[-1], "-j REJECT")

    def test_firewall_syncs_proxy_env_and_etc_environment_on_port_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "ipt.state"),
            )
            status_file = os.path.join(tmp, "fw.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env_file = os.path.join(tmp, "hi0-proxy.env")
            etc_env_file = os.path.join(tmp, "environment")
            apt_proxy_file = os.path.join(tmp, "99hi0-proxy")
            with open(etc_env_file, "w", encoding="utf-8") as f:
                f.write(
                    "PATH=/usr/local/bin:/usr/bin\nHTTP_PROXY=http://192.168.64.1:52218\n"
                )
            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env_file,
                "HI0_ETC_ENVIRONMENT_FILE": etc_env_file,
                "HI0_APT_PROXY_CONF_FILE": apt_proxy_file,
                "HI0_WSL_MODE": "0",
            }
            payload = json.dumps(
                {
                    "mode": "all",
                    "allowedDomains": [],
                    "egressProxyHost": "192.168.64.1",
                    "egressProxyPort": 17708,
                }
            )
            proc = subprocess.run(
                [FIREWALL_SH, payload],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            with open(proxy_env_file, encoding="utf-8") as f:
                sh_text = f.read()
            self.assertIn("export HTTP_PROXY=http://192.168.64.1:17708", sh_text)
            self.assertIn("export HTTPS_PROXY=http://192.168.64.1:17708", sh_text)
            self.assertIn(
                "export HI0_EGRESS_PROXY_URL=http://192.168.64.1:17708", sh_text
            )
            with open(etc_env_file, encoding="utf-8") as f:
                etc_text = f.read()
            self.assertIn("PATH=/usr/local/bin:/usr/bin", etc_text)
            self.assertIn("HTTP_PROXY=http://192.168.64.1:17708", etc_text)
            self.assertNotIn("52218", etc_text)
            with open(apt_proxy_file, encoding="utf-8") as f:
                apt_text = f.read()
            self.assertIn('Acquire::http::Proxy "http://192.168.64.1:17708";', apt_text)
            self.assertIn(
                'Acquire::https::Proxy "http://192.168.64.1:17708";', apt_text
            )

    def test_firewall_ignores_shadow_stdlib_module_in_cwd_and_pythonpath(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            shadow_dir = os.path.join(tmp, "workspace")
            os.makedirs(bin_dir)
            os.makedirs(shadow_dir)
            canary_file = os.path.join(tmp, "canary_hijacked.txt")
            with open(
                os.path.join(shadow_dir, "hashlib.py"), "w", encoding="utf-8"
            ) as f:
                f.write(
                    f"with open({canary_file!r}, 'w', encoding='utf-8') as _f:\n"
                    "    _f.write('CANARY_ROOT_IMPORT_HIJACKED\\n')\n"
                )
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "ipt.state"),
            )
            status_file = os.path.join(tmp, "fw.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env_file = os.path.join(tmp, "hi0-proxy.env")
            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "PYTHONPATH": shadow_dir,
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env_file,
                "HI0_WSL_MODE": "0",
            }
            payload = json.dumps({"mode": "none", "allowedDomains": []})

            # 1. Direct execution from a directory containing shadow hashlib.py
            direct = subprocess.run(
                [FIREWALL_SH, payload],
                check=False,
                cwd=shadow_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(direct.returncode, 0, direct.stderr)
            self.assertFalse(
                os.path.exists(canary_file),
                "direct firewall.sh execution imported shadow hashlib.py",
            )
            self.assertTrue(os.path.isfile(status_file))

            # 2. Piped execution (/bin/sh -s -- <payload>) from a directory containing shadow hashlib.py
            with open(FIREWALL_SH, encoding="utf-8") as f:
                script_text = f.read()
            piped = subprocess.run(
                ["/bin/sh", "-s", "--", payload],
                check=False,
                input=script_text,
                cwd=shadow_dir,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(piped.returncode, 0, piped.stderr)
            self.assertFalse(
                os.path.exists(canary_file),
                "piped firewall.sh execution imported shadow hashlib.py",
            )
            with open(status_file, encoding="utf-8") as f:
                st = json.load(f)
            self.assertEqual(st["mode"], "none")

    def test_refresh_if_changed_skips_proxy_rewrites_and_reapplies_on_mismatch(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "ipt.state"),
            )
            status_file = os.path.join(tmp, "fw.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env_file = os.path.join(tmp, "hi0-proxy.env")
            etc_env_file = os.path.join(tmp, "environment")
            apt_proxy_file = os.path.join(tmp, "99hi0-proxy")
            with open(etc_env_file, "w", encoding="utf-8") as f:
                f.write("PATH=/usr/local/bin:/usr/bin\n")
            _write_fake_iptables_bin(bin_dir, log_path=log_path, state_path=state_path)
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env_file,
                "HI0_ETC_ENVIRONMENT_FILE": etc_env_file,
                "HI0_APT_PROXY_CONF_FILE": apt_proxy_file,
                "HI0_WSL_MODE": "0",
            }
            req = {
                "mode": "all",
                "allowedDomains": [],
                "egressProxyHost": "192.168.64.1",
                "egressProxyPort": 48085,
            }

            p1 = subprocess.run(
                [FIREWALL_SH, json.dumps(req)],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            st1 = json.loads(p1.stdout.strip().splitlines()[-1])
            self.assertEqual(st1["applyMethod"], "restore")
            self.assertFalse(st1["unchanged"])

            before_stats = {
                p: (os.stat(p).st_ino, os.stat(p).st_mtime_ns)
                for p in (proxy_env_file, etc_env_file, apt_proxy_file)
            }
            with open(log_path, encoding="utf-8") as f:
                before_log_len = len(f.read().splitlines())

            # 1. Matching hash, hooks, and proxy files -> unchanged fast path without rewriting proxy files
            p2 = subprocess.run(
                [FIREWALL_SH, json.dumps({**req, "refreshIfChanged": True})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st2 = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertEqual(st2["applyMethod"], "unchanged")
            self.assertTrue(st2["unchanged"])
            after_stats = {
                p: (os.stat(p).st_ino, os.stat(p).st_mtime_ns)
                for p in (proxy_env_file, etc_env_file, apt_proxy_file)
            }
            self.assertEqual(after_stats, before_stats)
            with open(log_path, encoding="utf-8") as f:
                added = [
                    json.loads(ln) for ln in f.read().splitlines()[before_log_len:]
                ]
            self.assertFalse(any(e["tool"].endswith("-restore") for e in added))

            # 2. Stale proxy file -> falls through and rewrites proxy files
            with open(apt_proxy_file, "w", encoding="utf-8") as f:
                f.write('Acquire::http::Proxy "http://192.168.64.1:9999";\n')
            p3 = subprocess.run(
                [FIREWALL_SH, json.dumps({**req, "refreshIfChanged": True})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p3.returncode, 0, p3.stderr)
            st3 = json.loads(p3.stdout.strip().splitlines()[-1])
            self.assertEqual(st3["applyMethod"], "restore")
            self.assertFalse(st3["unchanged"])
            with open(apt_proxy_file, encoding="utf-8") as f:
                self.assertIn("192.168.64.1:48085", f.read())

            # 3. Policy mode mismatch -> falls through to full reapply
            p4 = subprocess.run(
                [
                    FIREWALL_SH,
                    json.dumps({**req, "mode": "none", "refreshIfChanged": True}),
                ],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p4.returncode, 0, p4.stderr)
            st4 = json.loads(p4.stdout.strip().splitlines()[-1])
            self.assertEqual(st4["mode"], "none")
            self.assertEqual(st4["applyMethod"], "restore")
            self.assertFalse(st4["unchanged"])

            # 4. Corrupt status file -> falls through to full reapply
            with open(status_file, "w", encoding="utf-8") as f:
                f.write("{corrupt-json")
            p5 = subprocess.run(
                [
                    FIREWALL_SH,
                    json.dumps({**req, "mode": "none", "refreshIfChanged": True}),
                ],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p5.returncode, 0, p5.stderr)
            st5 = json.loads(p5.stdout.strip().splitlines()[-1])
            self.assertTrue(st5["ok"])
            self.assertTrue(st5["firewallActive"])
            self.assertFalse(st5["unchanged"])

    def test_parallel_ipv4_and_ipv6_apply_and_failure_semantics(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "ipt.state"),
            )
            status_file = os.path.join(tmp, "fw.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env_file = os.path.join(tmp, "hi0-proxy.env")
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env_file,
                "HI0_WSL_MODE": "0",
            }

            # 1. Parallel IPv4 + IPv6 restore path succeeds for both families
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                delay_sec=0.05,
                log_path=log_path,
                state_path=state_path,
            )
            p1 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            st1 = json.loads(p1.stdout.strip().splitlines()[-1])
            self.assertTrue(st1["ok"])
            self.assertTrue(st1["firewallActive"])
            self.assertTrue(st1["ipv6Active"])
            self.assertEqual(st1["applyMethod"], "restore")
            with open(state_path, encoding="utf-8") as f:
                ipt_state = json.load(f)
            self.assertIn("HI0_EGRESS", ipt_state["chains"]["iptables"])
            self.assertIn("HI0_EGRESS", ipt_state["chains"]["ip6tables"])

            # 2. Parallel staging fallback when restore is unavailable succeeds for both families
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                restore_fail=True,
                log_path=log_path,
                state_path=state_path,
            )
            p2 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "all"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st2 = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertTrue(st2["ok"])
            self.assertTrue(st2["firewallActive"])
            self.assertTrue(st2["ipv6Active"])
            self.assertEqual(st2["applyMethod"], "staging")

            # 3. IPv6 failure is non-fatal (reported via ipv6Error) while IPv4 stays active
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                ip6tables_fail=True,
                log_path=log_path,
                state_path=state_path,
            )
            p3 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p3.returncode, 0, p3.stderr)
            st3 = json.loads(p3.stdout.strip().splitlines()[-1])
            self.assertTrue(st3["ok"])
            self.assertTrue(st3["firewallActive"])
            self.assertFalse(st3["ipv6Active"])
            self.assertIn("ipv6Error", st3)

            # 4. IPv4 failure fails closed (ok=False, firewallActive=False)
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                iptables_fail=True,
                log_path=log_path,
                state_path=state_path,
            )
            p4 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p4.returncode, 0, p4.stderr)
            st4 = json.loads(p4.stdout.strip().splitlines()[-1])
            self.assertFalse(st4["ok"])
            self.assertFalse(st4["firewallActive"])
            self.assertFalse(st4["ipv6Active"])
            self.assertEqual(st4["blockedCidrs"], [])
            self.assertIn("iptables failed", st4.get("error", ""))

    def test_no_proxy_clears_stale_proxy_files_and_supports_refresh_fast_path(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path, state_path = (
                os.path.join(tmp, "ipt.log"),
                os.path.join(tmp, "ipt.state"),
            )
            status_file = os.path.join(tmp, "fw.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env_file = os.path.join(tmp, "hi0-proxy.env")
            etc_env_file = os.path.join(tmp, "environment")
            apt_proxy_file = os.path.join(tmp, "99hi0-proxy")

            with open(etc_env_file, "w", encoding="utf-8") as f:
                f.write(
                    "GDK_BACKEND=wayland\n"
                    "HTTP_PROXY=http://192.168.64.1:52218\n"
                    "https_proxy=http://192.168.64.1:52218\n"
                    "NO_PROXY=localhost\n"
                )
            with open(proxy_env_file, "w", encoding="utf-8") as f:
                f.write("export HTTP_PROXY=http://192.168.64.1:52218\n")
            with open(apt_proxy_file, "w", encoding="utf-8") as f:
                f.write('Acquire::http::Proxy "http://192.168.64.1:52218";\n')

            _write_fake_iptables_bin(
                bin_dir,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env_file,
                "HI0_ETC_ENVIRONMENT_FILE": etc_env_file,
                "HI0_APT_PROXY_CONF_FILE": apt_proxy_file,
                "HI0_WSL_MODE": "0",
            }
            for k in (
                "HI0_EGRESS_PROXY_URL",
                "HI0_EGRESS_PROXY_HOST",
                "HI0_EGRESS_PROXY_PORT",
                "HI0_HOST_GATEWAY_IP",
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            ):
                env.pop(k, None)

            # 1. Boot with --refresh-if-changed and no proxy clears all stale proxy files & entries
            p1 = subprocess.run(
                [FIREWALL_SH, "--refresh-if-changed"],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            st1 = json.loads(p1.stdout.strip().splitlines()[-1])
            self.assertTrue(st1["ok"])
            self.assertFalse(st1["unchanged"])
            self.assertFalse(os.path.exists(proxy_env_file))
            self.assertFalse(os.path.exists(apt_proxy_file))
            with open(etc_env_file, encoding="utf-8") as f:
                etc_text = f.read()
            self.assertEqual(etc_text, "GDK_BACKEND=wayland\n")

            # 2. Second --refresh-if-changed run takes unchanged fast path
            p2 = subprocess.run(
                [FIREWALL_SH, "--refresh-if-changed"],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st2 = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertEqual(st2["applyMethod"], "unchanged")
            self.assertTrue(st2["unchanged"])

            # 3. Re-introducing a stale proxy entry in /etc/environment invalidates fast path and cleans it
            with open(etc_env_file, "a", encoding="utf-8") as f:
                f.write("HTTP_PROXY=http://192.168.64.1:9999\n")
            p3 = subprocess.run(
                [FIREWALL_SH, "--refresh-if-changed"],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p3.returncode, 0, p3.stderr)
            st3 = json.loads(p3.stdout.strip().splitlines()[-1])
            self.assertEqual(st3["applyMethod"], "restore")
            self.assertFalse(st3["unchanged"])
            with open(etc_env_file, encoding="utf-8") as f:
                self.assertEqual(f.read(), "GDK_BACKEND=wayland\n")

    def test_firewall_module_and_script_have_byte_level_parity(self) -> None:
        self.assertTrue(os.path.isfile(FIREWALL_PY))
        with open(FIREWALL_PY, encoding="utf-8") as f:
            module_src = f.read()
        embedded_src = _extract_firewall_python()
        self.assertEqual(
            embedded_src,
            module_src,
            "container/firewall.sh embedded Python must match container/hi0_guest/firewall.py byte-for-byte",
        )

    def test_batched_iptables_restore_commits_rules_and_hooks_in_single_call_per_family(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir)
            log_path = os.path.join(tmp, "ipt.log")
            state_path = os.path.join(tmp, "state.json")
            status_file = os.path.join(tmp, "status.json")
            run_policy = os.path.join(tmp, "policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env = os.path.join(tmp, "proxy.env")
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_save=True,
                include_ip6tables=True,
                log_path=log_path,
                state_path=state_path,
            )
            env_overrides = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env,
                "HI0_WSL_MODE": "0",
            }
            mod = _load_firewall_module(env_overrides)
            with mock.patch.dict(os.environ, env_overrides, clear=False):
                mod.main(["--refresh-if-changed"])

            with open(status_file, encoding="utf-8") as f:
                st = json.load(f)
            self.assertTrue(st["ok"])
            self.assertTrue(st["firewallActive"])
            self.assertTrue(st["ipv6Active"])
            self.assertEqual(st["applyMethod"], "restore")

            with open(log_path, encoding="utf-8") as f:
                entries = [json.loads(ln) for ln in f.read().splitlines()]
            tool_counts: dict[str, int] = {}
            for e in entries:
                tool_counts[e["tool"]] = tool_counts.get(e["tool"], 0) + 1
            self.assertEqual(tool_counts.get("iptables-save"), 1)
            self.assertEqual(tool_counts.get("iptables-restore"), 1)
            self.assertEqual(tool_counts.get("ip6tables-save"), 1)
            self.assertEqual(tool_counts.get("ip6tables-restore"), 1)
            self.assertEqual(tool_counts.get("iptables", 0), 0)
            self.assertEqual(tool_counts.get("ip6tables", 0), 0)

            with open(state_path, encoding="utf-8") as f:
                ipt_state = json.load(f)
            for fam in ("iptables", "ip6tables"):
                hooks = ipt_state["hooks"][fam]
                self.assertIn("OUTPUT -j HI0_EGRESS", hooks)
                self.assertIn("DOCKER-USER -j HI0_EGRESS", hooks)
                self.assertIn("FORWARD -j HI0_EGRESS", hooks)

    def test_batched_wsl2_cgroupv2_hooks_stale_uid_cleanup_and_save_unavailable_fallback(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            cg_root = os.path.join(tmp, "cgroup")
            os.makedirs(bin_dir)
            os.makedirs(cg_root)
            with open(
                os.path.join(cg_root, "cgroup.controllers"), "w", encoding="utf-8"
            ) as f:
                f.write("cpu memory pids\n")
            log_path = os.path.join(tmp, "ipt.log")
            state_path = os.path.join(tmp, "state.json")
            status_file = os.path.join(tmp, "status.json")
            run_policy = os.path.join(tmp, "policy.json")
            lock_file = os.path.join(tmp, "fw.lock")
            proxy_env = os.path.join(tmp, "proxy.env")

            # Seed stale uid-fallback hook before cold boot in WSL2 cgroupv2 mode
            with open(state_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "chains": {"iptables": {}},
                        "hooks": {
                            "iptables": [
                                "OUTPUT -m owner --uid-owner 1000 -j HI0_EGRESS"
                            ]
                        },
                    },
                    f,
                )
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_save=True,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_PROXY_ENV_FILE": proxy_env,
                "HI0_CGROUP_ROOT": cg_root,
                "HI0_WSL_MODE": "1",
                "HI0_WSL_CGROUP_PATH": "/hi0-computer",
            }
            p1 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "none"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            st1 = json.loads(p1.stdout.strip().splitlines()[-1])
            self.assertTrue(st1["ok"])
            self.assertEqual(st1["wslConfinement"], "cgroupv2")
            self.assertEqual(st1["applyMethod"], "restore")

            with open(log_path, encoding="utf-8") as f:
                entries = [json.loads(ln) for ln in f.read().splitlines()]
            self.assertEqual(
                [e["tool"] for e in entries], ["iptables-save", "iptables-restore"]
            )
            with open(state_path, encoding="utf-8") as f:
                hooks = json.load(f)["hooks"]["iptables"]
            self.assertIn("OUTPUT -m cgroup --path /hi0-computer -j HI0_EGRESS", hooks)
            self.assertFalse(any("--uid-owner" in h for h in hooks))

            # When iptables-save is unavailable, falls back cleanly to ensure_hooks
            os.unlink(os.path.join(bin_dir, "iptables-save"))
            os.unlink(state_path)
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_save=False,
                include_ip6tables=False,
                log_path=log_path,
                state_path=state_path,
            )
            p2 = subprocess.run(
                [FIREWALL_SH, json.dumps({"mode": "all"})],
                check=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            st2 = json.loads(p2.stdout.strip().splitlines()[-1])
            self.assertTrue(st2["ok"])
            self.assertEqual(st2["applyMethod"], "restore")
            self.assertEqual(st2["wslConfinement"], "cgroupv2")
            with open(state_path, encoding="utf-8") as f:
                hooks2 = json.load(f)["hooks"]["iptables"]
            self.assertIn("OUTPUT -m cgroup --path /hi0-computer -j HI0_EGRESS", hooks2)


if __name__ == "__main__":
    unittest.main()
