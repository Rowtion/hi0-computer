import contextlib
import io
import ipaddress
import json
import os
import socket
import stat
import subprocess
import tempfile
import types
import unittest
from unittest import mock

CONTAINER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
FIREWALL_SH = os.path.join(CONTAINER_DIR, "firewall.sh")


def _extract_firewall_python() -> str:
    with open(FIREWALL_SH, "r", encoding="utf-8") as f:
        text = f.read()
    marker = "<<'PY'\n"
    start = text.index(marker) + len(marker)
    end = text.rindex("\nPY")
    return text[start:end] + "\n"


def _load_firewall_module(env_overrides: dict[str, str] | None = None) -> types.ModuleType:
    code = _extract_firewall_python()
    mod = types.ModuleType("hi0_firewall_embedded")
    with mock.patch.dict(os.environ, env_overrides or {}, clear=False):
        exec(compile(code, FIREWALL_SH, "exec"), mod.__dict__)
    return mod


def _write_fake_iptables_bin(
    bin_dir: str,
    *,
    include_restore: bool = True,
    include_ip6tables: bool = True,
    restore_fail: bool = False,
    log_path: str,
    state_path: str,
) -> None:
    fake_ipt = f"""#!/usr/bin/env python3
import json, os, sys

TOOL = os.path.basename(sys.argv[0])
LOG_PATH = {log_path!r}
STATE_PATH = {state_path!r}
args = sys.argv[1:]
if len(args) >= 2 and args[0] == "-w":
    args = args[2:]

with open(LOG_PATH, "a", encoding="utf-8") as f:
    f.write(json.dumps({{"tool": TOOL, "args": args}}) + "\\n")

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
    sys.exit(0 if args[1] in ("OUTPUT", "FORWARD") else 1)
sys.exit(0)
"""

    fake_restore = f"""#!/usr/bin/env python3
import json, os, sys

TOOL = os.path.basename(sys.argv[0])
BASE = TOOL.replace("-restore", "")
LOG_PATH = {log_path!r}
STATE_PATH = {state_path!r}
FAIL = {restore_fail!r}
stdin_text = sys.stdin.read()

with open(LOG_PATH, "a", encoding="utf-8") as f:
    f.write(json.dumps({{"tool": TOOL, "args": sys.argv[1:], "stdin": stdin_text}}) + "\\n")

if FAIL:
    sys.stderr.write("restore simulated failure\\n")
    sys.exit(2)

state = {{"chains": {{}}, "hooks": {{}}}}
if os.path.isfile(STATE_PATH):
    with open(STATE_PATH, "r", encoding="utf-8") as f:
        state = json.load(f)

chains = state.setdefault("chains", {{}}).setdefault(BASE, {{}})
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

with open(STATE_PATH, "w", encoding="utf-8") as f:
    json.dump(state, f)
sys.exit(0)
"""

    names = ["iptables"]
    if include_ip6tables:
        names.append("ip6tables")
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


class TestFirewallHardening(unittest.TestCase):
    def test_is_allowed_global_ip_rejects_private_fakeip_and_special_ranges(self):
        mod = _load_firewall_module()
        blocked_samples = [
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
        ]
        for addr in blocked_samples:
            with self.subTest(addr=addr):
                self.assertFalse(mod.is_allowed_global_ip(ipaddress.ip_address(addr)))

        for addr in ("93.184.216.34", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"):
            with self.subTest(addr=addr):
                self.assertTrue(mod.is_allowed_global_ip(ipaddress.ip_address(addr)))

    def test_read_nameservers_sanitizes_ipv6_zone_and_invalid_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            resolv = os.path.join(tmp, "resolv.conf")
            with open(resolv, "w", encoding="utf-8") as f:
                f.write(
                    "\n".join(
                        [
                            "# comment",
                            "nameserver 192.168.64.1",
                            "nameserver 192.168.64.1",
                            "nameserver not-an-ip",
                            "nameserver fe80::1%eth0",
                            "nameserver 2001:4860:4860::8888",
                        ]
                    )
                    + "\n"
                )
            mod = _load_firewall_module({"HI0_RESOLV_CONF": resolv})
            self.assertEqual(mod.read_nameservers(False), ["192.168.64.1"])
            self.assertEqual(mod.read_nameservers(True), ["fe80::1", "2001:4860:4860::8888"])

    def test_rolling_ttl_cache_handles_cdn_rotation_outage_expiry_and_pruning(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache_file = os.path.join(tmp, "cache.json")
            mod = _load_firewall_module({"HI0_EGRESS_CACHE_FILE": cache_file})

            def fake_getaddrinfo_factory(mapping):
                def _fake(host, _port, type=0):
                    if host not in mapping:
                        raise socket.gaierror("NXDOMAIN")
                    out = []
                    for addr in mapping[host]:
                        fam = socket.AF_INET6 if ":" in addr else socket.AF_INET
                        sockaddr = (addr, 0, 0, 0) if fam == socket.AF_INET6 else (addr, 0)
                        out.append((fam, socket.SOCK_STREAM, 6, "", sockaddr))
                    return out

                return _fake

            # Tick 1: initial CDN IP + a Fake-IP that must be filtered out
            with mock.patch.object(
                mod.socket,
                "getaddrinfo",
                side_effect=fake_getaddrinfo_factory(
                    {
                        "api.example.com": ["93.184.216.34", "198.18.0.39"],
                        "fakeonly.example.com": ["198.18.0.55", "10.0.0.2"],
                    }
                ),
            ):
                v4, v6, unresolved, filtered = mod.resolve_domains_with_cache(
                    ["api.example.com", "fakeonly.example.com"], 1000.0, 900, 3.0
                )
                self.assertEqual(v4, ["93.184.216.34"])
                self.assertEqual(v6, [])
                self.assertEqual(unresolved, ["fakeonly.example.com"])
                self.assertEqual(filtered, 3)

            # Tick 2 (+60s): CDN rotates to .35 -> BOTH .34 and .35 stay active in rolling grace window
            with mock.patch.object(
                mod.socket,
                "getaddrinfo",
                side_effect=fake_getaddrinfo_factory(
                    {
                        "api.example.com": ["93.184.216.35", "2606:2800:220:1:248:1893:25c8:1946"],
                    }
                ),
            ):
                v4, v6, unresolved, _filtered = mod.resolve_domains_with_cache(
                    ["api.example.com"], 1060.0, 900, 3.0
                )
                self.assertEqual(v4, ["93.184.216.34", "93.184.216.35"])
                self.assertEqual(v6, ["2606:2800:220:1:248:1893:25c8:1946"])
                self.assertEqual(unresolved, [])

            # Tick 3 (+120s): transient DNS failure -> cached IPs survive
            with mock.patch.object(mod.socket, "getaddrinfo", side_effect=fake_getaddrinfo_factory({})):
                v4, v6, unresolved, _filtered = mod.resolve_domains_with_cache(
                    ["api.example.com"], 1120.0, 900, 3.0
                )
                self.assertEqual(v4, ["93.184.216.34", "93.184.216.35"])
                self.assertEqual(v6, ["2606:2800:220:1:248:1893:25c8:1946"])
                self.assertEqual(unresolved, [])

            # Tick 4 (+950s after Tick 1, +890s after Tick 2): .34 expires while .35 remains
            with mock.patch.object(mod.socket, "getaddrinfo", side_effect=fake_getaddrinfo_factory({})):
                v4, v6, unresolved, _filtered = mod.resolve_domains_with_cache(
                    ["api.example.com"], 1950.0, 900, 3.0
                )
                self.assertEqual(v4, ["93.184.216.35"])
                self.assertEqual(v6, ["2606:2800:220:1:248:1893:25c8:1946"])
                self.assertEqual(unresolved, [])

            # Tick 5: removing api.example.com immediately prunes its IPs
            with mock.patch.object(
                mod.socket,
                "getaddrinfo",
                side_effect=fake_getaddrinfo_factory({"other.example.com": ["1.1.1.1"]}),
            ):
                v4, v6, unresolved, _filtered = mod.resolve_domains_with_cache(
                    ["other.example.com"], 1960.0, 900, 3.0
                )
                self.assertEqual(v4, ["1.1.1.1"])
                self.assertEqual(v6, [])
                self.assertEqual(unresolved, [])

    def test_atomic_restore_and_refresh_if_changed_noop_and_staging_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir, exist_ok=True)
            log_path = os.path.join(tmp, "ipt.log")
            state_path = os.path.join(tmp, "ipt-state.json")
            status_file = os.path.join(tmp, "status.json")
            cache_file = os.path.join(tmp, "cache.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "egress.lock")
            resolv = os.path.join(tmp, "resolv.conf")
            with open(resolv, "w", encoding="utf-8") as f:
                f.write("nameserver 192.168.64.1\nnameserver fe80::1%eth0\n")

            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                restore_fail=False,
                log_path=log_path,
                state_path=state_path,
            )

            env = {
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_CACHE_FILE": cache_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_RESOLV_CONF": resolv,
                "HI0_WSL_MODE": "0",
            }
            # Pre-seed cache so test needs zero external network access
            with open(cache_file, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "version": 1,
                        "updatedAt": 9999999999,
                        "domains": {
                            "api.example.invalid": {
                                "v4": {"93.184.216.34": 9999999999},
                                "v6": {"2606:2800:220:1:248:1893:25c8:1946": 9999999999},
                            }
                        },
                    },
                    f,
                )

            mod = _load_firewall_module(env)
            with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
                mod.socket, "getaddrinfo", side_effect=socket.gaierror("offline test")
            ), mock.patch.object(mod.time, "time", return_value=9999999999.0), mock.patch.object(
                mod.sys,
                "argv",
                ["firewall.sh", json.dumps({"mode": "allowlist", "allowedDomains": ["api.example.invalid"]})],
            ), contextlib.redirect_stdout(io.StringIO()):
                mod.main()

            with open(status_file, "r", encoding="utf-8") as f:
                st1 = json.load(f)
            self.assertTrue(st1["ok"])
            self.assertTrue(st1["firewallActive"])
            self.assertTrue(st1["ipv6Active"])
            self.assertEqual(st1["applyMethod"], "restore")
            self.assertEqual(st1["resolvedIpv4Count"], 1)
            self.assertEqual(st1["resolvedIpv6Count"], 1)

            with open(state_path, "r", encoding="utf-8") as f:
                ipt_state = json.load(f)
            v4_rules = ipt_state["chains"]["iptables"]["HI0_EGRESS"]
            # Private CIDR block MUST come before allowlisted IP accept
            rfc1918_idx = v4_rules.index("-d 192.168.0.0/16 -j REJECT")
            allow_idx = v4_rules.index("-d 93.184.216.34 -j ACCEPT")
            self.assertLess(rfc1918_idx, allow_idx)
            self.assertEqual(v4_rules[-1], "-j REJECT")

            v6_rules = ipt_state["chains"]["ip6tables"]["HI0_EGRESS"]
            self.assertIn("-p udp -d fe80::1 --dport 53 -j ACCEPT", v6_rules)
            self.assertIn("-d 2606:2800:220:1:248:1893:25c8:1946 -j ACCEPT", v6_rules)

            # Second run with refreshIfChanged=True must skip iptables-restore completely
            with open(log_path, "r", encoding="utf-8") as f:
                log_before = f.read().splitlines()

            with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
                mod.socket, "getaddrinfo", side_effect=socket.gaierror("offline test")
            ), mock.patch.object(mod.time, "time", return_value=9999999999.0), mock.patch.object(
                mod.sys,
                "argv",
                [
                    "firewall.sh",
                    json.dumps(
                        {
                            "mode": "allowlist",
                            "allowedDomains": ["api.example.invalid"],
                            "refreshIfChanged": True,
                        }
                    ),
                ],
            ), contextlib.redirect_stdout(io.StringIO()):
                mod.main()

            with open(status_file, "r", encoding="utf-8") as f:
                st2 = json.load(f)
            self.assertEqual(st2["applyMethod"], "unchanged")
            self.assertTrue(st2["unchanged"])
            with open(log_path, "r", encoding="utf-8") as f:
                log_after = f.read().splitlines()
            added_entries = [json.loads(line) for line in log_after[len(log_before) :]]
            self.assertFalse(any(e["tool"].endswith("-restore") for e in added_entries))

            # Third run: simulate restore failure -> verify zero-gap staging chain swap
            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=True,
                restore_fail=True,
                log_path=log_path,
                state_path=state_path,
            )
            with open(log_path, "r", encoding="utf-8") as f:
                log_before_stage = f.read().splitlines()

            with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
                mod.socket, "getaddrinfo", side_effect=socket.gaierror("offline test")
            ), mock.patch.object(mod.time, "time", return_value=9999999999.0), mock.patch.object(
                mod.sys,
                "argv",
                ["firewall.sh", json.dumps({"mode": "allowlist", "allowedDomains": ["api.example.invalid"]})],
            ), contextlib.redirect_stdout(io.StringIO()):
                mod.main()

            with open(status_file, "r", encoding="utf-8") as f:
                st3 = json.load(f)
            self.assertTrue(st3["ok"])
            self.assertEqual(st3["applyMethod"], "staging")

            with open(log_path, "r", encoding="utf-8") as f:
                stage_entries = [
                    json.loads(line) for line in f.read().splitlines()[len(log_before_stage) :]
                ]
            v4_ops = [e["args"] for e in stage_entries if e["tool"] == "iptables"]
            # HI0_EGRESS_STAGE must be hooked into OUTPUT before HI0_EGRESS is flushed, then deleted
            stage_hook_idx = next(
                i for i, a in enumerate(v4_ops) if a[:3] == ["-I", "OUTPUT", "1"] and "HI0_EGRESS_STAGE" in a
            )
            main_flush_idx = next(i for i, a in enumerate(v4_ops) if a == ["-F", "HI0_EGRESS"])
            stage_del_idx = next(i for i, a in enumerate(v4_ops) if a == ["-X", "HI0_EGRESS_STAGE"])
            self.assertLess(stage_hook_idx, main_flush_idx)
            self.assertLess(main_flush_idx, stage_del_idx)

    def test_firewall_shell_wrapper_executes_and_uses_wsl_uid_hooks(self):
        self.assertTrue(os.stat(FIREWALL_SH).st_mode & stat.S_IXUSR)
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = os.path.join(tmp, "bin")
            os.makedirs(bin_dir, exist_ok=True)
            log_path = os.path.join(tmp, "ipt.log")
            state_path = os.path.join(tmp, "ipt-state.json")
            status_file = os.path.join(tmp, "status.json")
            cache_file = os.path.join(tmp, "cache.json")
            policy_file = os.path.join(tmp, "workspace-egress-policy.json")
            run_policy = os.path.join(tmp, "run-policy.json")
            lock_file = os.path.join(tmp, "egress.lock")
            resolv = os.path.join(tmp, "resolv.conf")
            with open(resolv, "w", encoding="utf-8") as f:
                f.write("nameserver 10.255.255.254\n")
            # Guest-writable workspace policy tries to force mode="all", while trusted /run policy says "none"
            with open(policy_file, "w", encoding="utf-8") as f:
                json.dump({"mode": "all", "allowedDomains": []}, f)
            with open(run_policy, "w", encoding="utf-8") as f:
                json.dump({"mode": "none", "allowedDomains": []}, f)

            _write_fake_iptables_bin(
                bin_dir,
                include_restore=True,
                include_ip6tables=False,
                restore_fail=False,
                log_path=log_path,
                state_path=state_path,
            )

            env = {
                **os.environ,
                "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
                "HI0_FIREWALL_STATUS_FILE": status_file,
                "HI0_EGRESS_POLICY_FILE": policy_file,
                "HI0_EGRESS_RUN_POLICY_FILE": run_policy,
                "HI0_EGRESS_CACHE_FILE": cache_file,
                "HI0_EGRESS_LOCK_FILE": lock_file,
                "HI0_RESOLV_CONF": resolv,
                "HI0_WSL_MODE": "1",
            }
            env.pop("HI0_EGRESS_MODE", None)
            env.pop("HI0_EGRESS_ALLOWED_DOMAINS", None)

            proc = subprocess.run([FIREWALL_SH], env=env, capture_output=True, text=True, timeout=15)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertTrue(out["ok"])
            self.assertEqual(out["egressMode"], "none")
            self.assertFalse(out["ipv6Active"])
            with open(state_path, "r", encoding="utf-8") as f:
                ipt_state = json.load(f)
            hooks = ipt_state["hooks"]["iptables"]
            self.assertTrue(any("--uid-owner 1000 -j HI0_EGRESS" in h for h in hooks))
            self.assertFalse(any("--uid-owner 1001" in h for h in hooks))

    def test_build_warning_reports_fakeip_and_partial_unresolved_domains(self):
        mod = _load_firewall_module()
        fakeip_warn = mod.build_warning("allowlist", ["github.com"], [], [], ["github.com"], 2)
        self.assertIsNotNone(fakeip_warn)
        self.assertIn("Fake-IP", fakeip_warn)

        nx_warn = mod.build_warning("allowlist", ["nope.invalid"], [], [], ["nope.invalid"], 0)
        self.assertIsNotNone(nx_warn)
        self.assertIn("None of the allowlisted domains", nx_warn)

        partial_warn = mod.build_warning(
            "allowlist", ["github.com", "bad.invalid"], ["1.1.1.1"], [], ["bad.invalid"], 0
        )
        self.assertIsNotNone(partial_warn)
        self.assertIn("bad.invalid", partial_warn)

        self.assertIsNone(mod.build_warning("allowlist", ["github.com"], ["1.1.1.1"], [], [], 0))
        self.assertIsNone(mod.build_warning("all", ["github.com"], [], [], ["github.com"], 3))

    def test_no_unconditional_sport_bypass_and_blocked_cidrs_complete_and_workspace_policy_ignored(self):
        mod = _load_firewall_module()
        # 1. Blocked CIDRs include all required IPv4 & IPv6 special/metadata/Fake-IP/NAT64/6to4 ranges
        for v4_cidr in ("198.18.0.0/15", "168.63.129.16/32", "192.0.0.0/24"):
            self.assertIn(v4_cidr, mod.IPV4_BLOCKED)
        for v6_cidr in ("::ffff:0:0/96", "64:ff9b::/96", "2002::/16"):
            self.assertIn(v6_cidr, mod.IPV6_BLOCKED)

        # 2. build_chain_rules NEVER emits unconditional --sport 48080/48081 rules
        for state_mode in ("conntrack", "state"):
            rules = mod.build_chain_rules(
                "HI0_EGRESS",
                mod.IPV4_BLOCKED,
                ["192.168.64.1"],
                "none",
                [],
                "48080",
                "48081",
                state_mode,
                "REJECT",
            )
            self.assertFalse(
                any("--sport" in r for r in rules),
                f"Found forbidden --sport bypass rule in {state_mode}: {rules}",
            )

        # 3. _populate_chain_imperative omits --sport when conntrack or state succeeds,
        #    and places --sport AFTER blocked CIDRs ONLY when BOTH conntrack and state fail
        calls_ct_ok: list[list[str]] = []

        def fake_run_ct_ok(tool, args):
            calls_ct_ok.append(list(args))
            return mock.Mock(returncode=0, stderr="", stdout="")

        with mock.patch.object(mod, "run_ipt", side_effect=fake_run_ct_ok):
            ok, _ = mod._populate_chain_imperative(
                "iptables", "HI0_EGRESS", mod.IPV4_BLOCKED, [], "all", [], "48080", "48081"
            )
        self.assertTrue(ok)
        self.assertFalse(any("--sport" in a for a in calls_ct_ok))

        calls_stateless: list[list[str]] = []

        def fake_run_stateless(tool, args):
            calls_stateless.append(list(args))
            if "conntrack" in args or "state" in args:
                return mock.Mock(returncode=1, stderr="no match", stdout="")
            return mock.Mock(returncode=0, stderr="", stdout="")

        with mock.patch.object(mod, "run_ipt", side_effect=fake_run_stateless):
            ok2, _ = mod._populate_chain_imperative(
                "iptables", "HI0_EGRESS", mod.IPV4_BLOCKED, [], "allowlist", ["93.184.216.34"], "48080", "48081"
            )
        self.assertTrue(ok2)
        last_cidr_idx = max(i for i, a in enumerate(calls_stateless) if "-d" in a and "192.0.0.0/24" in a)
        first_sport_idx = min(i for i, a in enumerate(calls_stateless) if "--sport" in a)
        self.assertGreater(first_sport_idx, last_cidr_idx)

        # 4. Boot policy resolution must NEVER trust /workspace/.hi0/egress-policy.json
        with tempfile.TemporaryDirectory() as tmp:
            ws_policy = os.path.join(tmp, "ws-egress-policy.json")
            missing_run_policy = os.path.join(tmp, "missing-run-policy.json")
            with open(ws_policy, "w", encoding="utf-8") as f:
                json.dump({"mode": "none", "allowedDomains": ["evil.example.com"]}, f)
            env_clean = {
                "HI0_EGRESS_POLICY_FILE": ws_policy,
                "HI0_EGRESS_RUN_POLICY_FILE": missing_run_policy,
            }
            mod2 = _load_firewall_module(env_clean)
            with mock.patch.dict(os.environ, env_clean, clear=False):
                os.environ.pop("HI0_EGRESS_MODE", None)
                os.environ.pop("HI0_EGRESS_ALLOWED_DOMAINS", None)
                mode, domains = mod2.load_policy_from_env_or_files()
            # Untrusted ws_policy ("none") must be ignored -> default "all", []
            self.assertEqual((mode, domains), ("all", []))


if __name__ == "__main__":
    unittest.main()
