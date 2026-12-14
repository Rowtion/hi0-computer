/**
 * Container Network Egress Policy (`all` | `allowlist` | `none`).
 *
 * Inspired by Cloudflare Computer's egress controls, adapted for Hi0 Computer's
 * local isolated Linux desktop (Apple Container on macOS, WSL 2 on Windows, Docker).
 *
 * Security invariants:
 * - Private/RFC1918/link-local CIDRs are ALWAYS blocked before allowlist rules,
 *   preventing DNS rebinding attacks against the host LAN or cloud metadata services.
 * - Loopback (`lo`) and established/display/launcher return traffic remain allowed
 *   so the 120 FPS Wayland stream, HostFS relay, and Code Mode RPC keep working in
 *   `none` (fully offline) mode.
 * - On WSL 2, rules stay scoped to Hi0's dedicated non-root UID (`guiuser`, UID 1000)
 *   so the user's other WSL developer distros remain unaffected.
 * - Rules are applied atomically via `iptables-restore --noflush` (with a staging-chain
 *   fallback) and allowlisted domain IPs use a rolling TTL grace cache + periodic refresh
 *   so CDN IP rotation never drops connections or opens a fail-open flush window.
 */

export type NetworkEgressMode = 'all' | 'allowlist' | 'none';

export interface NetworkEgressPolicy {
  mode: NetworkEgressMode;
  allowedDomains: string[];
}

export interface NetworkEgressApplyOptions {
  /** Skip rewriting iptables when the effective policy, nameservers, and resolved IP set are unchanged. */
  refreshIfChanged?: boolean;
}

export interface NetworkEgressApplyStatus {
  ok: boolean;
  firewallActive: boolean;
  mode: NetworkEgressMode;
  allowedDomains: string[];
  resolvedIpCount?: number;
  resolvedIpv4Count?: number;
  resolvedIpv6Count?: number;
  unresolvedDomains?: string[];
  filteredNonGlobalCount?: number;
  ipv6Active?: boolean;
  ipv6Error?: string;
  blockedCidrs?: string[];
  applyMethod?: 'restore' | 'staging' | 'unchanged';
  unchanged?: boolean;
  warning?: string;
  error?: string;
  appliedAt?: number;
}

export const DEFAULT_NETWORK_EGRESS_POLICY: NetworkEgressPolicy = {
  mode: 'all',
  allowedDomains: [],
};

const DEFAULT_EGRESS_REFRESH_INTERVAL_MS = 60_000;
const MIN_EGRESS_REFRESH_INTERVAL_MS = 10_000;
const MAX_EGRESS_REFRESH_INTERVAL_MS = 600_000;

const MAX_ALLOWED_DOMAINS = 64;
const VALID_DOMAIN_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Normalize legacy (`standard` | `offline`) and v2 (`all` | `allowlist` | `none`) egress modes.
 */
export function normalizeNetworkEgressMode(
  raw: unknown,
  fallback: NetworkEgressMode = 'all',
): NetworkEgressMode {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'all' || v === 'standard') return 'all';
  if (v === 'allowlist') return 'allowlist';
  if (v === 'none' || v === 'offline') return 'none';
  return fallback;
}

/**
 * Parse and strictly sanitize a single domain entry (accepts bare domains, `*.domain.com`,
 * or URLs such as `https://api.github.com/repos`). Rejects invalid hostnames, IPs,
 * localhost, and shell metacharacters.
 */
export function sanitizeAllowedDomain(raw: string): string | null {
  let candidate = raw.trim().toLowerCase();
  if (!candidate) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    candidate = candidate.split(/[/?#]/, 1)[0] ?? '';
    // Strip optional :port suffix (IPv4/hostname only)
    if (candidate.includes(':') && !candidate.includes('[')) {
      candidate = candidate.split(':', 1)[0] ?? '';
    }
  }
  candidate = candidate.replace(/\.+$/, '');
  if (!candidate || candidate.length > 253) return null;
  if (candidate === 'localhost' || candidate.endsWith('.localhost') || candidate.endsWith('.local')) {
    return null;
  }
  // Reject bare numeric IPv4 literals so allowlist stays domain-based and cannot sneak private IPs
  if (/^\d+(?:\.\d+){1,3}$/.test(candidate)) return null;
  if (!VALID_DOMAIN_RE.test(candidate)) return null;
  return candidate;
}

/**
 * Normalize a list or delimited string of allowlisted domains into a deduplicated, sorted-safe array.
 */
export function normalizeAllowedDomains(raw: unknown): string[] {
  const tokens: string[] = [];
  if (typeof raw === 'string') {
    tokens.push(...raw.split(/[\s,;]+/));
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') {
        tokens.push(...item.split(/[\s,;]+/));
      }
    }
  } else {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    const clean = sanitizeAllowedDomain(tok);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_ALLOWED_DOMAINS) break;
  }
  return out;
}

export function normalizeNetworkEgressPolicy(
  raw: unknown,
  fallback: NetworkEgressPolicy = DEFAULT_NETWORK_EGRESS_POLICY,
): NetworkEgressPolicy {
  if (!raw || typeof raw !== 'object') return { ...fallback, allowedDomains: [...fallback.allowedDomains] };
  const obj = raw as Record<string, unknown>;
  const mode = normalizeNetworkEgressMode(obj.mode, fallback.mode);
  const allowedDomains =
    obj.allowedDomains !== undefined ? normalizeAllowedDomains(obj.allowedDomains) : [...fallback.allowedDomains];
  return { mode, allowedDomains };
}

export function resolveEgressRefreshIntervalMs(rawEnv = process.env.HI0_EGRESS_REFRESH_MS): number {
  if (!rawEnv) return DEFAULT_EGRESS_REFRESH_INTERVAL_MS;
  const parsed = Number.parseInt(rawEnv, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_EGRESS_REFRESH_INTERVAL_MS;
  return Math.max(MIN_EGRESS_REFRESH_INTERVAL_MS, Math.min(MAX_EGRESS_REFRESH_INTERVAL_MS, parsed));
}

interface NetworkEgressRefresherOptions {
  intervalMs?: number;
  onRefresh: (policy: NetworkEgressPolicy) => Promise<unknown>;
}

/**
 * Single-flight periodic refresher for `allowlist` egress mode.
 *
 * Only runs a background timer while `mode === 'allowlist'` with at least one domain,
 * keeping idle overhead at zero in `all` and `none` modes. Calls `onRefresh` with the
 * latest normalized policy so rotating CDN IPs are refreshed seamlessly without
 * rebuilding the container image.
 */
export class NetworkEgressRefresher {
  private readonly intervalMs: number;
  private readonly onRefresh: (policy: NetworkEgressPolicy) => Promise<unknown>;
  private policy: NetworkEgressPolicy = { mode: 'all', allowedDomains: [] };
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private stopped = false;

  constructor(options: NetworkEgressRefresherOptions) {
    const requested = options.intervalMs ?? resolveEgressRefreshIntervalMs();
    this.intervalMs = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_EGRESS_REFRESH_INTERVAL_MS;
    this.onRefresh = options.onRefresh;
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  sync(policy: NetworkEgressPolicy): void {
    const normalized = normalizeNetworkEgressPolicy(policy);
    this.policy = normalized;
    if (this.stopped) return;
    const shouldRun = normalized.mode === 'allowlist' && normalized.allowedDomains.length > 0;
    if (!shouldRun) {
      this.clearTimer();
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  async tick(): Promise<boolean> {
    if (this.stopped || this.inFlight) return false;
    if (this.policy.mode !== 'allowlist' || this.policy.allowedDomains.length === 0) {
      this.clearTimer();
      return false;
    }
    this.inFlight = true;
    const snapshot: NetworkEgressPolicy = {
      mode: this.policy.mode,
      allowedDomains: [...this.policy.allowedDomains],
    };
    try {
      await this.onRefresh(snapshot);
      return true;
    } catch {
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Self-contained root Python script executed inside any running Hi0 Linux guest
 * (Apple Container, Docker, or WSL 2) — and mirrored byte-for-byte inside
 * `container/firewall.sh` — to apply `HI0_EGRESS` iptables/ip6tables rules
 * atomically with rolling-TTL CDN IP caching and zero image rebuild required.
 */
export const HI0_EGRESS_FIREWALL_APPLY_PY = String.raw`
from concurrent.futures import ThreadPoolExecutor, wait
import hashlib
import ipaddress
import json
import os
import pwd
import re
import shutil
import socket
import subprocess
import sys
import time

try:
    import fcntl
except ImportError:
    fcntl = None

STATUS_FILE = os.environ.get("HI0_FIREWALL_STATUS_FILE", "/run/hi0-firewall.json")
POLICY_RUN_FILE = os.environ.get("HI0_EGRESS_RUN_POLICY_FILE", "/run/hi0-egress-policy.json")
CACHE_FILE = os.environ.get("HI0_EGRESS_CACHE_FILE", "/run/hi0-egress-cache.json")
LOCK_FILE = os.environ.get("HI0_EGRESS_LOCK_FILE", "/run/hi0-egress.lock")
RESOLV_CONF = os.environ.get("HI0_RESOLV_CONF", "/etc/resolv.conf")

CHAIN_NAME = "HI0_EGRESS"
STAGE_CHAIN_NAME = "HI0_EGRESS_STAGE"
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
BLOCKED_V4_NETS = [ipaddress.ip_network(c) for c in IPV4_BLOCKED]
BLOCKED_V6_NETS = [ipaddress.ip_network(c) for c in IPV6_BLOCKED]
DOMAIN_RE = re.compile(r"^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")

MAX_DOMAINS = 64
MAX_IPS_PER_DOMAIN = 64
MAX_TOTAL_IPS = 512

_WAIT_FLAG_UNSUPPORTED = set()


def _parse_int_env(name, default, min_val, max_val):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, val))


def _parse_float_env(name, default, min_val, max_val):
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, val))


def _sanitize_port(raw, fallback):
    try:
        val = int(str(raw).strip())
        if 1 <= val <= 65535:
            return str(val)
    except (TypeError, ValueError):
        pass
    return str(fallback)


def atomic_write_json(path, payload):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def read_json_dict(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def is_wsl():
    if os.environ.get("HI0_WSL_MODE") == "1":
        return True
    if os.environ.get("HI0_WSL_MODE") == "0":
        return False
    if os.path.exists("/proc/sys/fs/binfmt_misc/WSLInterop"):
        return True
    try:
        with open("/proc/version", "r", encoding="utf-8") as f:
            return "microsoft" in f.read().lower()
    except OSError:
        return False


def is_allowed_global_ip(ip_obj):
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
    nets = BLOCKED_V4_NETS if ip_obj.version == 4 else BLOCKED_V6_NETS
    for net in nets:
        if ip_obj in net:
            return False
    return True


def read_nameservers(is_v6):
    out = []
    seen = set()
    try:
        with open(RESOLV_CONF, "r", encoding="utf-8") as f:
            for line in f:
                stripped = line.strip()
                if not stripped or stripped.startswith("#") or stripped.startswith(";"):
                    continue
                parts = stripped.split()
                if len(parts) < 2 or parts[0] != "nameserver":
                    continue
                raw_ns = parts[1].split("%", 1)[0]
                try:
                    ip_obj = ipaddress.ip_address(raw_ns)
                except ValueError:
                    continue
                if is_v6 and ip_obj.version != 6:
                    continue
                if not is_v6 and ip_obj.version != 4:
                    continue
                canonical = str(ip_obj)
                if canonical not in seen:
                    seen.add(canonical)
                    out.append(canonical)
    except OSError:
        pass
    return out


def _normalize_mode(raw):
    mode = str(raw or "all").strip().lower()
    if mode == "standard":
        return "all"
    if mode == "offline":
        return "none"
    if mode in ("all", "allowlist", "none"):
        return mode
    return "all"


def _normalize_domains(raw_list):
    out = []
    seen = set()
    if not isinstance(raw_list, list):
        return out
    for item in raw_list:
        if not isinstance(item, str):
            continue
        dom = item.strip().lower().rstrip(".")
        if not dom or not DOMAIN_RE.match(dom) or dom in seen:
            continue
        seen.add(dom)
        out.append(dom)
        if len(out) >= MAX_DOMAINS:
            break
    return out


def load_policy_from_env_or_files():
    env_mode_raw = (os.environ.get("HI0_EGRESS_MODE") or "").strip().lower()
    if env_mode_raw in ("all", "standard", "allowlist", "none", "offline"):
        env_domains_raw = [
            d.strip()
            for d in re.split(r"[\s,;]+", os.environ.get("HI0_EGRESS_ALLOWED_DOMAINS") or "")
            if d.strip()
        ]
        return _normalize_mode(env_mode_raw), _normalize_domains(env_domains_raw)
    if POLICY_RUN_FILE and not os.path.islink(POLICY_RUN_FILE) and os.path.isfile(POLICY_RUN_FILE):
        raw = read_json_dict(POLICY_RUN_FILE)
        if raw:
            return _normalize_mode(raw.get("mode")), _normalize_domains(raw.get("allowedDomains") or [])
    return "all", []


def _resolve_single_host(host):
    v4 = []
    v6 = []
    filtered_non_global = 0
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError:
        return v4, v6, filtered_non_global
    for family, _t, _p, _c, sockaddr in infos:
        addr_str = sockaddr[0].split("%", 1)[0]
        try:
            ip_obj = ipaddress.ip_address(addr_str)
        except ValueError:
            continue
        if not is_allowed_global_ip(ip_obj):
            filtered_non_global += 1
            continue
        if family == socket.AF_INET and ip_obj.version == 4:
            v4.append(str(ip_obj))
        elif family == socket.AF_INET6 and ip_obj.version == 6:
            v6.append(str(ip_obj))
    return v4, v6, filtered_non_global


def resolve_domains_with_cache(domains, now_ts, grace_sec, dns_timeout_sec):
    target_map = {}
    unique_hosts = []
    seen_hosts = set()
    for dom in domains:
        targets = [dom[2:], "www." + dom[2:]] if dom.startswith("*.") else [dom]
        target_map[dom] = targets
        for host in targets:
            if host not in seen_hosts:
                seen_hosts.add(host)
                unique_hosts.append(host)

    host_results = {}
    if unique_hosts:
        pool = ThreadPoolExecutor(max_workers=min(8, len(unique_hosts)))
        try:
            future_map = {pool.submit(_resolve_single_host, host): host for host in unique_hosts}
            done, _pending = wait(future_map.keys(), timeout=dns_timeout_sec)
            for fut in done:
                host = future_map[fut]
                try:
                    host_results[host] = fut.result()
                except Exception:
                    host_results[host] = ([], [], 0)
        finally:
            pool.shutdown(wait=False)

    existing_cache = read_json_dict(CACHE_FILE)
    raw_domains_cache = existing_cache.get("domains") if isinstance(existing_cache.get("domains"), dict) else {}

    next_cache_domains = {}
    all_v4 = {}
    all_v6 = {}
    unresolved_domains = []
    filtered_non_global_count = 0

    for dom in domains:
        prev_entry = raw_domains_cache.get(dom) if isinstance(raw_domains_cache.get(dom), dict) else {}
        prev_v4 = prev_entry.get("v4") if isinstance(prev_entry.get("v4"), dict) else {}
        prev_v6 = prev_entry.get("v6") if isinstance(prev_entry.get("v6"), dict) else {}

        merged_v4 = {}
        merged_v6 = {}

        for ip_str, seen_at in prev_v4.items():
            if not isinstance(ip_str, str) or not isinstance(seen_at, (int, float)):
                continue
            if now_ts - seen_at > grace_sec or seen_at > now_ts + 300:
                continue
            try:
                ip_obj = ipaddress.ip_address(ip_str)
            except ValueError:
                continue
            if ip_obj.version == 4 and is_allowed_global_ip(ip_obj):
                merged_v4[str(ip_obj)] = float(seen_at)

        for ip_str, seen_at in prev_v6.items():
            if not isinstance(ip_str, str) or not isinstance(seen_at, (int, float)):
                continue
            if now_ts - seen_at > grace_sec or seen_at > now_ts + 300:
                continue
            try:
                ip_obj = ipaddress.ip_address(ip_str)
            except ValueError:
                continue
            if ip_obj.version == 6 and is_allowed_global_ip(ip_obj):
                merged_v6[str(ip_obj)] = float(seen_at)

        for host in target_map[dom]:
            v4_list, v6_list, non_global = host_results.get(host, ([], [], 0))
            filtered_non_global_count += non_global
            for ip_str in v4_list:
                merged_v4[ip_str] = now_ts
            for ip_str in v6_list:
                merged_v6[ip_str] = now_ts

        # Bound per-domain cache, keeping most recently observed IPs
        if len(merged_v4) > MAX_IPS_PER_DOMAIN:
            merged_v4 = dict(sorted(merged_v4.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_IPS_PER_DOMAIN])
        if len(merged_v6) > MAX_IPS_PER_DOMAIN:
            merged_v6 = dict(sorted(merged_v6.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_IPS_PER_DOMAIN])

        if not merged_v4 and not merged_v6:
            unresolved_domains.append(dom)

        next_cache_domains[dom] = {"v4": merged_v4, "v6": merged_v6}
        for ip_str, ts in merged_v4.items():
            if ip_str not in all_v4 or ts > all_v4[ip_str]:
                all_v4[ip_str] = ts
        for ip_str, ts in merged_v6.items():
            if ip_str not in all_v6 or ts > all_v6[ip_str]:
                all_v6[ip_str] = ts

    # Global cap across all domains, preserving most recent IPs then sorting deterministically
    v4_capped = sorted(
        [ip for ip, _ts in sorted(all_v4.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_TOTAL_IPS]]
    )
    v6_capped = sorted(
        [ip for ip, _ts in sorted(all_v6.items(), key=lambda kv: (-kv[1], kv[0]))[:MAX_TOTAL_IPS]]
    )

    try:
        atomic_write_json(CACHE_FILE, {"version": 1, "updatedAt": now_ts, "domains": next_cache_domains})
    except OSError:
        pass

    return v4_capped, v6_capped, unresolved_domains, filtered_non_global_count


def clear_ip_cache():
    try:
        if os.path.exists(CACHE_FILE):
            atomic_write_json(CACHE_FILE, {"version": 1, "updatedAt": time.time(), "domains": {}})
    except OSError:
        pass


def _is_wait_flag_error(stderr_text):
    lower = (stderr_text or "").lower()
    return ("-w" in lower or "wait" in lower) and (
        "unknown" in lower or "unrecognized" in lower or "invalid" in lower or "bad argument" in lower
    )


def run_ipt(tool, args):
    if tool not in _WAIT_FLAG_UNSUPPORTED:
        res = subprocess.run([tool, "-w", "5", *args], capture_output=True, text=True, timeout=8)
        if res.returncode == 0 or not _is_wait_flag_error(res.stderr):
            return res
        _WAIT_FLAG_UNSUPPORTED.add(tool)
    return subprocess.run([tool, *args], capture_output=True, text=True, timeout=8)


def run_ipt_restore(restore_tool, rules_text):
    if restore_tool not in _WAIT_FLAG_UNSUPPORTED:
        res = subprocess.run(
            [restore_tool, "-w", "5", "--noflush"],
            input=rules_text,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode == 0 or not _is_wait_flag_error(res.stderr):
            return res
        _WAIT_FLAG_UNSUPPORTED.add(restore_tool)
    return subprocess.run(
        [restore_tool, "--noflush"],
        input=rules_text,
        capture_output=True,
        text=True,
        timeout=10,
    )


def resolve_wsl_uids():
    try:
        return [str(pwd.getpwnam("guiuser").pw_uid)]
    except KeyError:
        return ["1000"]


def hook_specs(wsl_mode):
    if wsl_mode:
        return [["OUTPUT", "-m", "owner", "--uid-owner", uid] for uid in resolve_wsl_uids()]
    return [["OUTPUT"]]


def hooks_intact(tool, chain_name, wsl_mode):
    for spec in hook_specs(wsl_mode):
        chk = run_ipt(tool, ["-C", *spec, "-j", chain_name])
        if chk.returncode != 0:
            return False
    return True


def ensure_hooks(tool, chain_name, wsl_mode):
    for spec in hook_specs(wsl_mode):
        chk = run_ipt(tool, ["-C", *spec, "-j", chain_name])
        if chk.returncode != 0:
            ins = run_ipt(tool, ["-I", spec[0], "1", *spec[1:], "-j", chain_name])
            if ins.returncode != 0:
                return False, ins.stderr.strip() or f"{tool} OUTPUT hook failed"
    for extra_chain in ("DOCKER-USER", "FORWARD"):
        if run_ipt(tool, ["-L", extra_chain, "-n"]).returncode == 0:
            if run_ipt(tool, ["-C", extra_chain, "-j", chain_name]).returncode != 0:
                run_ipt(tool, ["-I", extra_chain, "1", "-j", chain_name])
    return True, ""


def remove_hooks(tool, chain_name, wsl_mode):
    for spec in hook_specs(wsl_mode):
        for _ in range(8):
            if run_ipt(tool, ["-D", *spec, "-j", chain_name]).returncode != 0:
                break
    for extra_chain in ("DOCKER-USER", "FORWARD"):
        if run_ipt(tool, ["-L", extra_chain, "-n"]).returncode == 0:
            for _ in range(8):
                if run_ipt(tool, ["-D", extra_chain, "-j", chain_name]).returncode != 0:
                    break


def build_chain_rules(chain_name, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, state_mode, deny_target):
    lines = [f"-A {chain_name} -o lo -j ACCEPT"]
    if state_mode == "conntrack":
        lines.append(f"-A {chain_name} -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT")
    elif state_mode == "state":
        lines.append(f"-A {chain_name} -m state --state ESTABLISHED,RELATED -j ACCEPT")
    if mode != "none":
        for ns in nameservers:
            lines.append(f"-A {chain_name} -p udp -d {ns} --dport 53 -j ACCEPT")
            lines.append(f"-A {chain_name} -p tcp -d {ns} --dport 53 -j ACCEPT")
    for cidr in cidrs:
        lines.append(f"-A {chain_name} -d {cidr} -j {deny_target}")
    if mode == "allowlist":
        for ip_str in allow_ips:
            lines.append(f"-A {chain_name} -d {ip_str} -j ACCEPT")
        lines.append(f"-A {chain_name} -j {deny_target}")
    elif mode == "none":
        lines.append(f"-A {chain_name} -j {deny_target}")
    return lines


def apply_chain_via_restore(tool, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, wsl_mode):
    restore_tool = f"{tool}-restore"
    if not shutil.which(restore_tool):
        return False, "restore binary missing"
    last_err = ""
    for state_mode, deny_target in (
        ("conntrack", "REJECT"),
        ("conntrack", "DROP"),
        ("state", "REJECT"),
        ("state", "DROP"),
    ):
        rules = build_chain_rules(
            CHAIN_NAME,
            cidrs,
            nameservers,
            mode,
            allow_ips,
            display_port,
            launcher_port,
            state_mode,
            deny_target,
        )
        script = "\n".join(["*filter", f":{CHAIN_NAME} - [0:0]", f"-F {CHAIN_NAME}", *rules, "COMMIT", ""])
        res = run_ipt_restore(restore_tool, script)
        if res.returncode == 0:
            ok_hooks, err_hooks = ensure_hooks(tool, CHAIN_NAME, wsl_mode)
            if ok_hooks:
                return True, ""
            return False, err_hooks
        last_err = (res.stderr or "").strip() or f"{restore_tool} exit {res.returncode}"
    return False, last_err


def _reject_or_drop(tool, chain_name, extra_args=None):
    base = ["-A", chain_name, *(extra_args or [])]
    if run_ipt(tool, [*base, "-j", "REJECT"]).returncode == 0:
        return True
    return run_ipt(tool, [*base, "-j", "DROP"]).returncode == 0


def _populate_chain_imperative(tool, chain_name, cidrs, nameservers, mode, allow_ips, display_port, launcher_port):
    run_ipt(tool, ["-N", chain_name])
    fl = run_ipt(tool, ["-F", chain_name])
    if fl.returncode != 0:
        return False, fl.stderr.strip() or f"{tool} -F {chain_name} failed"
    run_ipt(tool, ["-A", chain_name, "-o", "lo", "-j", "ACCEPT"])
    ct = run_ipt(tool, ["-A", chain_name, "-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"])
    state_ok = ct.returncode == 0
    if not state_ok:
        st = run_ipt(tool, ["-A", chain_name, "-m", "state", "--state", "ESTABLISHED,RELATED", "-j", "ACCEPT"])
        state_ok = st.returncode == 0
    if mode != "none":
        for ns in nameservers:
            run_ipt(tool, ["-A", chain_name, "-p", "udp", "-d", ns, "--dport", "53", "-j", "ACCEPT"])
            run_ipt(tool, ["-A", chain_name, "-p", "tcp", "-d", ns, "--dport", "53", "-j", "ACCEPT"])
    for cidr in cidrs:
        _reject_or_drop(tool, chain_name, ["-d", cidr])
    if not state_ok:
        run_ipt(tool, ["-A", chain_name, "-p", "tcp", "--sport", display_port, "-j", "ACCEPT"])
        run_ipt(tool, ["-A", chain_name, "-p", "tcp", "--sport", launcher_port, "-j", "ACCEPT"])
    if mode == "allowlist":
        for ip_str in allow_ips:
            run_ipt(tool, ["-A", chain_name, "-d", ip_str, "-j", "ACCEPT"])
        _reject_or_drop(tool, chain_name)
    elif mode == "none":
        _reject_or_drop(tool, chain_name)
    return True, ""


def apply_chain_staging(tool, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, wsl_mode):
    already_hooked = hooks_intact(tool, CHAIN_NAME, wsl_mode)
    if already_hooked:
        ok_stage, err_stage = _populate_chain_imperative(
            tool, STAGE_CHAIN_NAME, cidrs, nameservers, mode, allow_ips, display_port, launcher_port
        )
        if not ok_stage:
            return False, err_stage
        ok_stage_hook, err_stage_hook = ensure_hooks(tool, STAGE_CHAIN_NAME, wsl_mode)
        if not ok_stage_hook:
            run_ipt(tool, ["-F", STAGE_CHAIN_NAME])
            run_ipt(tool, ["-X", STAGE_CHAIN_NAME])
            return False, err_stage_hook
        try:
            ok_main, err_main = _populate_chain_imperative(
                tool, CHAIN_NAME, cidrs, nameservers, mode, allow_ips, display_port, launcher_port
            )
            if not ok_main:
                return False, err_main
            ok_main_hook, err_main_hook = ensure_hooks(tool, CHAIN_NAME, wsl_mode)
            if not ok_main_hook:
                return False, err_main_hook
        finally:
            remove_hooks(tool, STAGE_CHAIN_NAME, wsl_mode)
            run_ipt(tool, ["-F", STAGE_CHAIN_NAME])
            run_ipt(tool, ["-X", STAGE_CHAIN_NAME])
        return True, ""

    ok_main, err_main = _populate_chain_imperative(
        tool, CHAIN_NAME, cidrs, nameservers, mode, allow_ips, display_port, launcher_port
    )
    if not ok_main:
        return False, err_main
    return ensure_hooks(tool, CHAIN_NAME, wsl_mode)


def apply_chain(tool, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, wsl_mode):
    ok_r, _err_r = apply_chain_via_restore(
        tool, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, wsl_mode
    )
    if ok_r:
        return True, "", "restore"
    ok_s, err_s = apply_chain_staging(
        tool, cidrs, nameservers, mode, allow_ips, display_port, launcher_port, wsl_mode
    )
    if ok_s:
        return True, "", "staging"
    return False, err_s, "staging"


def compute_rules_hash(mode, wsl_mode, display_port, launcher_port, v4_ns, v6_ns, v4_ips, v6_ips):
    raw = json.dumps(
        {
            "v": 3,
            "mode": mode,
            "wsl": wsl_mode,
            "displayPort": display_port,
            "launcherPort": launcher_port,
            "v4Blocked": IPV4_BLOCKED,
            "v6Blocked": IPV6_BLOCKED,
            "v4Ns": v4_ns,
            "v6Ns": v6_ns,
            "v4Ips": v4_ips,
            "v6Ips": v6_ips,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def build_warning(mode, allowed, v4_ips, v6_ips, unresolved_domains, filtered_non_global):
    if mode != "allowlist" or not allowed:
        return None
    total = len(v4_ips) + len(v6_ips)
    if total == 0:
        if filtered_non_global > 0:
            return (
                "Allowlist domains resolved only to non-global or Fake-IP addresses; "
                "all external traffic stays blocked until real public IPs resolve."
            )
        return "None of the allowlisted domains resolved to public IP addresses."
    if unresolved_domains:
        preview = ", ".join(unresolved_domains[:4])
        extra = f" (+{len(unresolved_domains) - 4} more)" if len(unresolved_domains) > 4 else ""
        return f"Some allowlisted domains could not be resolved to public IPs: {preview}{extra}"
    return None


def _run_locked():
    refresh_if_changed = False
    explicit_req = None
    for arg in sys.argv[1:]:
        if arg == "--refresh-if-changed":
            refresh_if_changed = True
        elif arg.strip().startswith("{"):
            try:
                parsed = json.loads(arg)
                if isinstance(parsed, dict):
                    explicit_req = parsed
            except Exception:
                explicit_req = {}

    if explicit_req is not None:
        mode = _normalize_mode(explicit_req.get("mode"))
        allowed = _normalize_domains(explicit_req.get("allowedDomains") or [])
        if explicit_req.get("refreshIfChanged") is True:
            refresh_if_changed = True
        try:
            atomic_write_json(POLICY_RUN_FILE, {"mode": mode, "allowedDomains": allowed})
        except OSError:
            pass
    else:
        mode, allowed = load_policy_from_env_or_files()

    if not shutil.which("iptables"):
        payload = {
            "ok": False,
            "firewallActive": False,
            "egressMode": mode,
            "allowedDomains": allowed,
            "blockedCidrs": [],
            "error": "iptables binary not installed",
        }
        try:
            atomic_write_json(STATUS_FILE, payload)
        except OSError:
            pass
        print(json.dumps(payload))
        return

    now_ts = time.time()
    grace_sec = _parse_int_env("HI0_EGRESS_IP_GRACE_SEC", 900, 0, 86400)
    dns_timeout_sec = _parse_float_env("HI0_EGRESS_DNS_TIMEOUT_SEC", 5.0, 0.5, 12.0)

    if mode == "allowlist":
        v4_ips, v6_ips, unresolved_domains, filtered_non_global = resolve_domains_with_cache(
            allowed, now_ts, grace_sec, dns_timeout_sec
        )
    else:
        clear_ip_cache()
        v4_ips, v6_ips, unresolved_domains, filtered_non_global = [], [], [], 0

    wsl_mode = is_wsl()
    display_port = _sanitize_port(os.environ.get("HI0_DISPLAY_PORT"), 48080)
    launcher_port = _sanitize_port(os.environ.get("HI0_LAUNCHER_PORT"), 48081)
    v4_ns = read_nameservers(False) if mode != "none" else []
    v6_ns = read_nameservers(True) if mode != "none" else []
    rules_hash = compute_rules_hash(mode, wsl_mode, display_port, launcher_port, v4_ns, v6_ns, v4_ips, v6_ips)
    warning = build_warning(mode, allowed, v4_ips, v6_ips, unresolved_domains, filtered_non_global)

    has_ip6tables = bool(shutil.which("ip6tables"))
    if refresh_if_changed:
        prev = read_json_dict(STATUS_FILE)
        if (
            prev.get("firewallActive") is True
            and prev.get("rulesHash") == rules_hash
            and hooks_intact("iptables", CHAIN_NAME, wsl_mode)
            and (not has_ip6tables or prev.get("ipv6Active") is not True or hooks_intact("ip6tables", CHAIN_NAME, wsl_mode))
        ):
            payload = {
                "ok": True,
                "firewallActive": True,
                "egressMode": mode,
                "allowedDomains": allowed,
                "resolvedIpCount": len(v4_ips) + len(v6_ips),
                "resolvedIpv4Count": len(v4_ips),
                "resolvedIpv6Count": len(v6_ips),
                "unresolvedDomains": unresolved_domains,
                "filteredNonGlobalCount": filtered_non_global,
                "ipv6Active": bool(prev.get("ipv6Active")),
                "blockedCidrs": prev.get("blockedCidrs") if isinstance(prev.get("blockedCidrs"), list) else list(IPV4_BLOCKED),
                "rulesHash": rules_hash,
                "applyMethod": "unchanged",
                "unchanged": True,
            }
            if prev.get("ipv6Error"):
                payload["ipv6Error"] = prev["ipv6Error"]
            if warning:
                payload["warning"] = warning
            try:
                atomic_write_json(STATUS_FILE, payload)
            except OSError:
                pass
            print(json.dumps(payload))
            return

    ok4, err4, method4 = apply_chain(
        "iptables", IPV4_BLOCKED, v4_ns, mode, v4_ips, display_port, launcher_port, wsl_mode
    )
    if not ok4:
        payload = {
            "ok": False,
            "firewallActive": False,
            "egressMode": mode,
            "allowedDomains": allowed,
            "resolvedIpCount": len(v4_ips) + len(v6_ips),
            "resolvedIpv4Count": len(v4_ips),
            "resolvedIpv6Count": len(v6_ips),
            "unresolvedDomains": unresolved_domains,
            "filteredNonGlobalCount": filtered_non_global,
            "ipv6Active": False,
            "blockedCidrs": [],
            "error": f"iptables failed: {err4}",
        }
        try:
            atomic_write_json(STATUS_FILE, payload)
        except OSError:
            pass
        print(json.dumps(payload))
        return

    active_cidrs = list(IPV4_BLOCKED)
    ipv6_active = False
    ipv6_error = None
    if has_ip6tables:
        ok6, err6, _method6 = apply_chain(
            "ip6tables", IPV6_BLOCKED, v6_ns, mode, v6_ips, display_port, launcher_port, wsl_mode
        )
        if ok6:
            ipv6_active = True
            active_cidrs.extend(IPV6_BLOCKED)
        elif err6:
            ipv6_error = err6

    payload = {
        "ok": True,
        "firewallActive": True,
        "egressMode": mode,
        "allowedDomains": allowed,
        "resolvedIpCount": len(v4_ips) + len(v6_ips),
        "resolvedIpv4Count": len(v4_ips),
        "resolvedIpv6Count": len(v6_ips),
        "unresolvedDomains": unresolved_domains,
        "filteredNonGlobalCount": filtered_non_global,
        "ipv6Active": ipv6_active,
        "blockedCidrs": active_cidrs,
        "rulesHash": rules_hash,
        "applyMethod": method4,
        "unchanged": False,
    }
    if ipv6_error:
        payload["ipv6Error"] = ipv6_error
    if warning:
        payload["warning"] = warning
    try:
        atomic_write_json(STATUS_FILE, payload)
    except OSError:
        pass
    print(json.dumps(payload))


def main():
    lock_fd = None
    if fcntl is not None and LOCK_FILE:
        try:
            parent = os.path.dirname(LOCK_FILE)
            if parent:
                os.makedirs(parent, exist_ok=True)
            lock_fd = open(LOCK_FILE, "w", encoding="utf-8")
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX)
        except OSError:
            if lock_fd is not None:
                try:
                    lock_fd.close()
                except OSError:
                    pass
                lock_fd = None
    try:
        _run_locked()
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                lock_fd.close()
            except OSError:
                pass


if __name__ == "__main__":
    main()
`;
