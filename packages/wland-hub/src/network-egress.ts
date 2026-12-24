import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Container Network Egress Policy (`all` | `allowlist` | `none`).
 *
 * Security invariants:
 * - Private/RFC1918/link-local CIDRs are ALWAYS blocked in `container/firewall.sh`
 *   so containers cannot reach the host LAN or cloud metadata services.
 * - In `allowlist` mode, `container/firewall.sh` blocks direct outbound traffic
 *   and allows ONLY the HostEgressProxy gateway TCP endpoint (`<hostGatewayIp>:<port>`),
 *   so HostEgressProxy enforces real wildcard domain allowlists (`*.github.com`),
 *   Fake-IP TUN awareness, and DNS-rebinding guards without any container DNS polling.
 * - In `none` (offline) mode, even the proxy endpoint is blocked; only loopback (`lo`)
 *   and established/display/launcher return traffic remain open.
 * - On WSL 2, rules target Hi0's dedicated cgroupv2 (`/hi0-computer`, with UID fallback)
 *   so other user WSL distros remain unaffected.
 */

export type NetworkEgressMode = 'all' | 'allowlist' | 'none';

export interface NetworkEgressPolicy {
  mode: NetworkEgressMode;
  allowedDomains: string[];
}

export interface NetworkEgressApplyOptions {
  /** Skip rewriting iptables when the effective policy, proxy, and hooks are unchanged. */
  refreshIfChanged?: boolean;
  /** Skip the redundant isVmRunning() check when the caller has already verified the guest is running. */
  skipRunningCheck?: boolean;
}

export interface NetworkEgressApplyStatus {
  ok: boolean;
  firewallActive: boolean;
  mode: NetworkEgressMode;
  allowedDomains: string[];
  egressProxyHost?: string | null;
  egressProxyPort?: number | null;
  ipv6Active?: boolean;
  ipv6Error?: string;
  blockedCidrs?: string[];
  applyMethod?: 'restore' | 'staging' | 'unchanged';
  unchanged?: boolean;
  wslConfinement?: string;
  wslCgroupPath?: string;
  warning?: string;
  error?: string;
  appliedAt?: number;
}

export const DEFAULT_NETWORK_EGRESS_POLICY: NetworkEgressPolicy = {
  mode: 'all',
  allowedDomains: [],
};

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
    if (candidate.includes(':') && !candidate.includes('[')) {
      candidate = candidate.split(':', 1)[0] ?? '';
    }
  }
  candidate = candidate.replace(/\.+$/, '');
  if (!candidate || candidate.length > 253) return null;
  if (
    candidate === 'localhost' ||
    candidate.endsWith('.localhost') ||
    candidate.endsWith('.local')
  ) {
    return null;
  }
  if (/^\d+(?:\.\d+){1,3}$/.test(candidate)) return null;
  if (!VALID_DOMAIN_RE.test(candidate)) return null;
  return candidate;
}

/**
 * Normalize a list or delimited string of allowlisted domains into a deduplicated array.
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
  if (!raw || typeof raw !== 'object') {
    return { ...fallback, allowedDomains: [...fallback.allowedDomains] };
  }
  const obj = raw as Record<string, unknown>;
  const mode = normalizeNetworkEgressMode(obj.mode, fallback.mode);
  const allowedDomains =
    obj.allowedDomains !== undefined
      ? normalizeAllowedDomains(obj.allowedDomains)
      : [...fallback.allowedDomains];
  return { mode, allowedDomains };
}

let cachedFirewallScript: string | null = null;

/**
 * Resolve the single-source `container/firewall.sh` asset path.
 * In packaged macOS (`Hi0.app`) and Windows builds, `wland-hub` copies
 * `container/firewall.sh` into `packages/wland-hub/dist/firewall.sh`.
 * During source/tsx execution, falls back directly to `<repo>/container/firewall.sh`.
 */
export function resolveFirewallScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'firewall.sh'),
    resolve(here, '../dist/firewall.sh'),
    resolve(here, '../../../container/firewall.sh'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Unable to locate single-source firewall.sh (searched: ${candidates.join(', ')})`,
  );
}

/**
 * Load the single-source `container/firewall.sh` script to push via root stdin
 * on container boot, reconnect, and policy changes.
 */
export function loadFirewallScript(options?: { bypassCache?: boolean }): string {
  if (!options?.bypassCache && cachedFirewallScript !== null) {
    return cachedFirewallScript;
  }
  const scriptPath = resolveFirewallScriptPath();
  const content = readFileSync(scriptPath, 'utf8');
  if (!content.trim()) {
    throw new Error(`Empty firewall script at ${scriptPath}`);
  }
  cachedFirewallScript = content;
  return content;
}
