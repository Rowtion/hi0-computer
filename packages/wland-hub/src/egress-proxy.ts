import { lookup as dnsLookup } from 'node:dns/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { BlockList, connect as netConnect, isIP, type Socket } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import type { Duplex } from 'node:stream';
import {
  guardProxySocket,
  listenServerSafely,
  logEmitterError,
} from './emitter-lifecycle.js';
import type { NetworkEgressPolicy } from './network-egress.js';
import type { VmRuntimeKind } from './platform.js';

/**
 * Display-unsafe control, bidi, zero-width, and Unicode Tags characters
 * (adapted from anthropics/sandbox-runtime sandbox-violation-store.ts).
 */
// eslint-disable-next-line no-control-regex
const DISPLAY_UNSAFE_RE = /[\x00-\x1f\x7f-\x9f\u00ad\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]+/gu;

export function sanitizeViolationText(text: string, maxLen = 240): string {
  const cleaned = text
    .replace(DISPLAY_UNSAFE_RE, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
}

export type EgressViolationReason =
  | 'egress_offline'
  | 'domain_not_allowlisted'
  | 'invalid_host'
  | 'dns_lookup_failed'
  | 'resolved_address_denied'
  | 'policy_error'
  | 'malformed_request';

export type EgressViolationSource = 'container' | 'browser';

export interface EgressViolationEvent {
  id: number;
  timestamp: number;
  method: 'CONNECT' | 'HTTP';
  host: string;
  port: number;
  reason: EgressViolationReason;
  detail: string;
  source?: EgressViolationSource;
}

/**
 * Narrow allow-drop list of pure Chromium-family background telemetry, component-updater,
 * and SafeBrowsing probe hosts. On the host-browser egress listener these are still
 * 403-rejected (unless explicitly allowlisted), without flooding EgressViolationStore
 * with noisy alerts. Never includes user-navigable sites such as www.google.com or
 * accounts.google.com.
 */
const CHROME_HOUSEKEEPING_HOSTS: ReadonlySet<string> = new Set([
  'clients2.google.com',
  'clients2.googleusercontent.com',
  'update.googleapis.com',
  'optimizationguide-pa.googleapis.com',
  'safebrowsing.googleapis.com',
  'safebrowsingohttpgateway.googleapis.com',
  'sb-ssl.google.com',
  'clientservices.googleapis.com',
  'content-autofill.googleapis.com',
  'chromefeedcontentsuggestions-pa.googleapis.com',
  'componentupdater.chromium.org',
  'edgedl.me.gvt1.com',
  'redirector.gvt1.com',
  'mtalk.google.com',
  'msedge.api.cdp.microsoft.com',
  'componentupdater.brave.com',
  'go-updater.brave.com',
]);

const CHROME_MTALK_ALT_RE = /^alt\d+-mtalk\.google\.com$/;

export function isChromeHousekeepingHost(rawHost: string): boolean {
  const host = canonicalizeHostname(rawHost);
  if (!host) return false;
  if (CHROME_HOUSEKEEPING_HOSTS.has(host)) return true;
  if (host.endsWith('.componentupdater.chromium.org')) return true;
  if (CHROME_MTALK_ALT_RE.test(host)) return true;
  return false;
}

interface EgressLedgerEntry {
  id: number;
  timestamp: number;
  action: 'allowed' | 'blocked';
  method: 'CONNECT' | 'HTTP';
  host: string;
  port: number;
  source: EgressViolationSource;
  reason?: EgressViolationReason;
  detail?: string;
}

interface EgressLedgerCounts {
  total: number;
  allowed: number;
  blocked: number;
}

/**
 * Bounded sanitized ring buffer recording every allowed and blocked outbound request
 * routed through HostEgressProxy so users can audit sandbox network activity transparently.
 */
class EgressLedgerStore {
  private readonly maxSize: number;
  private entries: EgressLedgerEntry[] = [];
  private nextId = 1;
  private totalAllowed = 0;
  private totalBlocked = 0;

  constructor(maxSize = 200) {
    this.maxSize = Math.max(20, maxSize);
  }

  record(input: Omit<EgressLedgerEntry, 'id' | 'timestamp'>): EgressLedgerEntry {
    const entry: EgressLedgerEntry = {
      id: this.nextId++,
      timestamp: Date.now(),
      action: input.action,
      method: input.method,
      host: sanitizeViolationText(input.host, 128),
      port: input.port,
      source: input.source,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.detail ? { detail: sanitizeViolationText(input.detail, 220) } : {}),
    };
    if (entry.action === 'allowed') {
      this.totalAllowed += 1;
    } else {
      this.totalBlocked += 1;
    }
    this.entries.push(entry);
    if (this.entries.length > this.maxSize) {
      this.entries = this.entries.slice(-this.maxSize);
    }
    return entry;
  }

  list(options?: {
    limit?: number;
    action?: 'allowed' | 'blocked';
    source?: EgressViolationSource;
  }): EgressLedgerEntry[] {
    let filtered = this.entries;
    if (options?.action) {
      filtered = filtered.filter((e) => e.action === options.action);
    }
    if (options?.source) {
      filtered = filtered.filter((e) => e.source === options.source);
    }
    const sliced =
      options?.limit !== undefined ? filtered.slice(-Math.max(1, options.limit)) : filtered;
    // Return newest-first for immediate audit scanning
    return [...sliced].reverse();
  }

  getCounts(): EgressLedgerCounts {
    return {
      total: this.totalAllowed + this.totalBlocked,
      allowed: this.totalAllowed,
      blocked: this.totalBlocked,
    };
  }

  clear(): void {
    this.entries = [];
    this.totalAllowed = 0;
    this.totalBlocked = 0;
  }
}

/**
 * Bounded sanitized ring buffer of blocked egress attempts (inspired by anthropics/sandbox-runtime).
 */
class EgressViolationStore {
  private readonly maxSize: number;
  private events: EgressViolationEvent[] = [];
  private nextId = 1;
  private totalCount = 0;

  constructor(maxSize = 100) {
    this.maxSize = Math.max(10, maxSize);
  }

  record(input: Omit<EgressViolationEvent, 'id' | 'timestamp'>): EgressViolationEvent {
    const ev: EgressViolationEvent = {
      id: this.nextId++,
      timestamp: Date.now(),
      method: input.method,
      host: sanitizeViolationText(input.host, 128),
      port: input.port,
      reason: input.reason,
      detail: sanitizeViolationText(input.detail, 220),
      source: input.source ?? 'container',
    };
    this.totalCount += 1;
    this.events.push(ev);
    if (this.events.length > this.maxSize) {
      this.events = this.events.slice(-this.maxSize);
    }
    return ev;
  }

  list(limit?: number): EgressViolationEvent[] {
    if (limit === undefined) return [...this.events];
    return this.events.slice(-Math.max(1, limit));
  }

  getTotalCount(): number {
    return this.totalCount;
  }

  clear(): void {
    this.events = [];
  }
}

/**
 * Hardened non-public IP blocklists combining stripe/smokescreen IP policy
 * and anthropics/sandbox-runtime cloud metadata / local interface guards.
 *
 * Kept as separate IPv4 and IPv6 BlockList instances because Node's BlockList
 * maps IPv4 checks onto `::ffff:0:0/96` if both families share one BlockList.
 */
function buildDeniedV4BlockList(): BlockList {
  const bl = new BlockList();
  bl.addSubnet('0.0.0.0', 8, 'ipv4'); // Unspecified
  bl.addSubnet('10.0.0.0', 8, 'ipv4'); // RFC 1918
  bl.addSubnet('100.64.0.0', 10, 'ipv4'); // RFC 6598 CGNAT (incl. Alibaba 100.100.100.200)
  bl.addSubnet('127.0.0.0', 8, 'ipv4'); // Loopback
  bl.addSubnet('169.254.0.0', 16, 'ipv4'); // Link-local & AWS/GCP/Azure IMDS
  bl.addSubnet('172.16.0.0', 12, 'ipv4'); // RFC 1918
  bl.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF Protocol Assignments (incl. OCI 192.0.0.192)
  bl.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1
  bl.addSubnet('192.168.0.0', 16, 'ipv4'); // RFC 1918
  bl.addSubnet('198.18.0.0', 15, 'ipv4'); // RFC 2544 Benchmarking / Proxy Fake-IP
  bl.addSubnet('198.51.100.0', 24, 'ipv4'); // TEST-NET-2
  bl.addSubnet('203.0.113.0', 24, 'ipv4'); // TEST-NET-3
  bl.addSubnet('224.0.0.0', 4, 'ipv4'); // Multicast
  bl.addSubnet('240.0.0.0', 4, 'ipv4'); // Reserved / Broadcast
  // Cloud metadata outside RFC1918/link-local (from sandbox-runtime)
  bl.addAddress('168.63.129.16', 'ipv4'); // Azure WireServer
  return bl;
}

function buildDeniedV6BlockList(): BlockList {
  const bl = new BlockList();
  bl.addAddress('::', 'ipv6');
  bl.addAddress('::1', 'ipv6');
  bl.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped IPv6
  bl.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64 well-known prefix
  bl.addSubnet('64:ff9b:1::', 48, 'ipv6'); // NAT64 local-use
  bl.addSubnet('100::', 64, 'ipv6'); // Discard-only
  bl.addSubnet('2001::', 32, 'ipv6'); // Teredo (embeds IPv4)
  bl.addSubnet('2002::', 16, 'ipv6'); // 6to4 (embeds IPv4)
  bl.addSubnet('fc00::', 7, 'ipv6'); // Unique Local (incl. AWS fd00:ec2::/32, GCP fd20:ce::254, etc.)
  bl.addSubnet('fe80::', 10, 'ipv6'); // Link-local
  bl.addSubnet('ff00::', 8, 'ipv6'); // Multicast
  return bl;
}

const DEFAULT_DENIED_V4 = buildDeniedV4BlockList();
const DEFAULT_DENIED_V6 = buildDeniedV6BlockList();
const FAKE_IP_TUN_SUBNET = (() => {
  const bl = new BlockList();
  bl.addSubnet('198.18.0.0', 15, 'ipv4');
  return bl;
})();

const BLOCKED_LOCAL_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.lan',
  '.internal',
  '.home',
  '.corp',
  '.intranet',
] as const;

const BLOCKED_REBIND_DOMAINS = [
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
] as const;

const DEV_PORT_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.hi0\.localhost$/;

const FAKE_IP_TUN_NAME_RE = /^(?:utun|tun|meta|clash|surge|wintun|sing)/i;

export const NETWORK_INTERFACE_SNAPSHOT_TTL_MS = 3_000;

interface NetworkInterfaceSnapshot {
  capturedAt: number;
  localIps: ReadonlySet<string>;
  fakeIpTunDetected: boolean;
}

let cachedNetworkInterfaceSnapshot: NetworkInterfaceSnapshot | null = null;
let networkInterfacesProvider: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces;
let snapshotNowProvider: () => number = () => Date.now();

/** @internal Test helper to reset the cached interface snapshot and optionally inject provider/clock. */
export function resetNetworkInterfaceSnapshotCacheForTest(options?: {
  networkInterfacesImpl?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  nowImpl?: () => number;
}): void {
  cachedNetworkInterfaceSnapshot = null;
  networkInterfacesProvider = options?.networkInterfacesImpl ?? networkInterfaces;
  snapshotNowProvider = options?.nowImpl ?? (() => Date.now());
}

function getNetworkInterfaceSnapshot(): NetworkInterfaceSnapshot {
  const now = snapshotNowProvider();
  if (
    cachedNetworkInterfaceSnapshot &&
    now >= cachedNetworkInterfaceSnapshot.capturedAt &&
    now - cachedNetworkInterfaceSnapshot.capturedAt < NETWORK_INTERFACE_SNAPSHOT_TTL_MS
  ) {
    return cachedNetworkInterfaceSnapshot;
  }

  let localIps = new Set<string>();
  let fakeIpTunDetected = false;
  try {
    const ifaces = networkInterfacesProvider();
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries) continue;
      const isFakeIpTunName = FAKE_IP_TUN_NAME_RE.test(name);
      for (const item of entries) {
        if (!item.address) continue;
        localIps.add(item.address.split('%', 1)[0]!.toLowerCase());
        if (
          !fakeIpTunDetected &&
          isFakeIpTunName &&
          item.family === 'IPv4' &&
          FAKE_IP_TUN_SUBNET.check(item.address, 'ipv4')
        ) {
          fakeIpTunDetected = true;
        }
      }
    }
  } catch {
    // Ignore restricted environments
    localIps = new Set<string>();
    fakeIpTunDetected = false;
  }

  cachedNetworkInterfaceSnapshot = {
    capturedAt: now,
    localIps,
    fakeIpTunDetected,
  };
  return cachedNetworkInterfaceSnapshot;
}

export function hasActiveFakeIpTunInterface(): boolean {
  return getNetworkInterfaceSnapshot().fakeIpTunDetected;
}

function collectLocalInterfaceIps(): ReadonlySet<string> {
  return getNetworkInterfaceSnapshot().localIps;
}

function canonicalizeHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%', 1)[0] ?? '';
  const noDot = trimmed.replace(/\.+$/, '');
  if (!noDot || noDot.length > 253) return null;
  if (noDot.includes('/') || noDot.includes('\\') || noDot.includes('@') || /\s/.test(noDot)) {
    return null;
  }
  return noDot;
}

/**
 * Return a denial reason when `rawHost` is a local, corporate/internal, single-label,
 * or known DNS-rebinding hostname that MUST ALWAYS be blocked — even when a host
 * Fake-IP TUN (Clash/Surge/Mihomo `198.18.0.0/15`) is active.
 */
export function getBlockedLocalOrRebindHostnameReason(rawHost: string): string | null {
  const host = canonicalizeHostname(rawHost);
  if (!host) return 'malformed hostname';
  // Bare IP literals are checked by classifyResolvedAddress (never allowed via Fake-IP TUN).
  if (isIP(host) !== 0) return null;
  if (!host.includes('.')) {
    return 'single-label local hostname';
  }
  for (const suffix of BLOCKED_LOCAL_HOSTNAME_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return 'reserved local/internal hostname';
    }
  }
  for (const rebindDomain of BLOCKED_REBIND_DOMAINS) {
    if (host === rebindDomain || host.endsWith(`.${rebindDomain}`)) {
      return 'DNS-rebinding service hostname';
    }
  }
  return null;
}

/**
 * Classify whether an IP address is denied under Hi0's strict public-egress policy.
 */
export function classifyResolvedAddress(
  rawIp: string,
  options?: { allowLoopbackForTest?: boolean; allowFakeIpTun?: boolean; localIps?: ReadonlySet<string> },
): { allowed: true; ip: string; family: 4 | 6 } | { allowed: false; reason: string } {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%', 1)[0]?.toLowerCase() ?? '';
  const ver = isIP(ip);
  if (ver !== 4 && ver !== 6) {
    return { allowed: false, reason: 'invalid IP address' };
  }
  if (options?.allowLoopbackForTest && (ip === '127.0.0.1' || ip === '::1')) {
    return { allowed: true, ip, family: ver };
  }
  const isHostFakeIp =
    Boolean(options?.allowFakeIpTun) && ver === 4 && FAKE_IP_TUN_SUBNET.check(ip, 'ipv4');
  const denied =
    !isHostFakeIp &&
    (ver === 4 ? DEFAULT_DENIED_V4.check(ip, 'ipv4') : DEFAULT_DENIED_V6.check(ip, 'ipv6'));
  if (denied) {
    return { allowed: false, reason: `non-public or reserved address (${ip})` };
  }
  const locals = options?.localIps ?? collectLocalInterfaceIps();
  if (locals.has(ip)) {
    return { allowed: false, reason: `host interface address (${ip})` };
  }
  return { allowed: true, ip, family: ver };
}

export interface CompiledAllowlist {
  exactHosts: ReadonlySet<string>;
  wildcardSuffixes: readonly string[];
}

/**
 * Compile raw domain allowlist entries into an exact-host `Set` (including wildcard apexes)
 * and a deduplicated array of pre-dotted wildcard suffixes (`.example.com`) for fast matching.
 */
export function compileAllowedDomains(allowedDomains: readonly string[]): CompiledAllowlist {
  const exactHosts = new Set<string>();
  const wildcardSet = new Set<string>();

  for (const rawPattern of allowedDomains) {
    const pat = rawPattern.trim().toLowerCase().replace(/\.+$/, '');
    if (!pat) continue;
    if (pat.startsWith('*.')) {
      const suffix = pat.slice(2);
      if (!suffix) continue;
      exactHosts.add(suffix);
      wildcardSet.add(`.${suffix}`);
    } else {
      exactHosts.add(pat);
    }
  }

  return {
    exactHosts,
    wildcardSuffixes: [...wildcardSet],
  };
}

function matchesCompiledAllowlistCanonical(canonicalHost: string, compiled: CompiledAllowlist): boolean {
  if (!canonicalHost) return false;
  // Bare IP literals never match domain allowlist entries
  if (isIP(canonicalHost) !== 0) return false;
  if (compiled.exactHosts.has(canonicalHost)) return true;
  for (const dotSuffix of compiled.wildcardSuffixes) {
    if (canonicalHost.endsWith(dotSuffix)) {
      return true;
    }
  }
  return false;
}

export function matchesCompiledAllowlist(hostname: string, compiled: CompiledAllowlist): boolean {
  const host = canonicalizeHostname(hostname);
  if (!host) return false;
  return matchesCompiledAllowlistCanonical(host, compiled);
}

/**
 * True wildcard domain matcher supporting both exact hosts (`api.github.com`)
 * and wildcard suffixes (`*.github.com`, matching `api.github.com`, `a.b.github.com`, and apex `github.com`).
 */
export function matchesAllowedDomain(hostname: string, allowedDomains: readonly string[]): boolean {
  const host = canonicalizeHostname(hostname);
  if (!host) return false;
  // Bare IP literals never match domain allowlist entries
  if (isIP(host) !== 0) return false;

  for (const rawPattern of allowedDomains) {
    const pat = rawPattern.trim().toLowerCase().replace(/\.+$/, '');
    if (!pat) continue;
    if (pat.startsWith('*.')) {
      const suffix = pat.slice(2);
      if (!suffix) continue;
      if (host === suffix || host.endsWith(`.${suffix}`)) {
        return true;
      }
    } else if (host === pat) {
      return true;
    }
  }
  return false;
}

export type DnsLookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_TUNNEL_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_HTTP_UPSTREAM_TIMEOUT_MS = 20_000;
const DEFAULT_DNS_TIMEOUT_MS = 5_000;
const DEFAULT_DNS_MAX_CONCURRENCY = 2;
const MAX_DNS_CONCURRENCY = 3; // Strictly below libuv's default 4-thread pool
const DEFAULT_DNS_MAX_QUEUE_SIZE = 64;

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeDnsConcurrency(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.max(1, Math.min(MAX_DNS_CONCURRENCY, Math.floor(value)));
  }
  return DEFAULT_DNS_MAX_CONCURRENCY;
}

function normalizeDnsQueueSize(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return DEFAULT_DNS_MAX_QUEUE_SIZE;
}

interface DnsQueueWaiter {
  resolve: () => void;
  cancelled: boolean;
}

interface InFlightDnsEntry {
  promise: Promise<Array<{ address: string; family: number }>>;
}

/**
 * Bounds OS `getaddrinfo` (`dns.promises.lookup`) concurrency below libuv's
 * 4-thread pool, deduplicates concurrent lookups for the same canonical host
 * (single-flight), bounds the wait queue, and enforces a per-lookup deadline.
 */
class BoundedDnsResolver {
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly defaultTimeoutMs: number;
  private activeCount = 0;
  private readonly waitQueue: DnsQueueWaiter[] = [];
  private readonly inFlight = new Map<string, InFlightDnsEntry>();

  constructor(options?: {
    maxConcurrency?: number;
    maxQueueSize?: number;
    timeoutMs?: number;
  }) {
    this.maxConcurrency = normalizeDnsConcurrency(options?.maxConcurrency);
    this.maxQueueSize = normalizeDnsQueueSize(options?.maxQueueSize);
    this.defaultTimeoutMs = normalizePositiveMs(options?.timeoutMs, DEFAULT_DNS_TIMEOUT_MS);
  }

  private releasePermit(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    while (this.waitQueue.length > 0 && this.activeCount < this.maxConcurrency) {
      const next = this.waitQueue.shift()!;
      if (next.cancelled) continue;
      this.activeCount += 1;
      next.resolve();
      return;
    }
  }

  private runWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    host: string,
    onTimeout?: () => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        onTimeout?.();
        reject(new Error(`DNS lookup timed out for ${host} after ${timeoutMs}ms`));
      }, timeoutMs);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  resolve(
    host: string,
    lookupFn: DnsLookupFn,
    timeoutMs?: number,
  ): Promise<Array<{ address: string; family: number }>> {
    const effectiveTimeoutMs = normalizePositiveMs(timeoutMs, this.defaultTimeoutMs);
    const existing = this.inFlight.get(host);
    if (existing) {
      return this.runWithTimeout(existing.promise, effectiveTimeoutMs, host);
    }

    const executeSingleFlight = (): Promise<Array<{ address: string; family: number }>> =>
      new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        let settled = false;
        let waiter: DnsQueueWaiter | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finishResolve = (value: Array<{ address: string; family: number }>) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.inFlight.get(host)?.promise === singleFlightPromise) {
            this.inFlight.delete(host);
          }
          resolve(value);
        };

        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (this.inFlight.get(host)?.promise === singleFlightPromise) {
            this.inFlight.delete(host);
          }
          reject(err);
        };

        const startLookup = () => {
          if (settled) {
            this.releasePermit();
            return;
          }
          let lookupPromise: Promise<Array<{ address: string; family: number }>>;
          try {
            lookupPromise = Promise.resolve(lookupFn(host));
          } catch (err) {
            this.releasePermit();
            finishReject(err);
            return;
          }
          lookupPromise.then(
            (answers) => {
              this.releasePermit();
              finishResolve(answers);
            },
            (err) => {
              this.releasePermit();
              finishReject(err);
            },
          );
        };

        timer = setTimeout(() => {
          if (waiter) {
            waiter.cancelled = true;
            const idx = this.waitQueue.indexOf(waiter);
            if (idx >= 0) {
              this.waitQueue.splice(idx, 1);
            }
          }
          finishReject(new Error(`DNS lookup timed out for ${host} after ${effectiveTimeoutMs}ms`));
        }, effectiveTimeoutMs);

        if (this.activeCount < this.maxConcurrency) {
          this.activeCount += 1;
          startLookup();
        } else if (this.waitQueue.length >= this.maxQueueSize) {
          finishReject(new Error(`DNS lookup queue exhausted for ${host}`));
        } else {
          waiter = {
            cancelled: false,
            resolve: startLookup,
          };
          this.waitQueue.push(waiter);
        }
      });

    const singleFlightPromise = executeSingleFlight();
    // Prevent unhandled rejections if all callers time out before the shared promise settles
    singleFlightPromise.catch(() => {});
    this.inFlight.set(host, { promise: singleFlightPromise });
    return singleFlightPromise;
  }
}

const defaultOsDnsResolver = new BoundedDnsResolver();
const customLookupResolvers = new WeakMap<DnsLookupFn, BoundedDnsResolver>();

function getDefaultResolverForLookup(
  lookupImpl: DnsLookupFn | undefined,
  options?: { dnsTimeoutMs?: number; dnsMaxConcurrency?: number; dnsMaxQueueSize?: number },
): BoundedDnsResolver {
  if (!lookupImpl) {
    return defaultOsDnsResolver;
  }
  let resolver = customLookupResolvers.get(lookupImpl);
  if (!resolver) {
    resolver = new BoundedDnsResolver({
      timeoutMs: options?.dnsTimeoutMs,
      maxConcurrency: options?.dnsMaxConcurrency,
      maxQueueSize: options?.dnsMaxQueueSize,
    });
    customLookupResolvers.set(lookupImpl, resolver);
  }
  return resolver;
}

const osDnsLookup: DnsLookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Single-resolution anti-DNS-rebinding guard (adapted from anthropics/sandbox-runtime & stripe/smokescreen):
 * resolves the hostname ONCE, refuses any non-public / private / metadata / IPv6-embedded IP,
 * and returns the validated IP to dial directly with zero second resolution in between.
 */
export async function resolveAndGuardHost(
  rawHost: string,
  options?: {
    allowLoopbackForTest?: boolean;
    allowFakeIpTun?: boolean;
    lookupImpl?: DnsLookupFn;
    dnsTimeoutMs?: number;
    dnsMaxConcurrency?: number;
    dnsMaxQueueSize?: number;
    dnsResolver?: BoundedDnsResolver;
  },
): Promise<
  | { ok: true; canonicalHost: string; resolvedIp: string; family: 4 | 6 }
  | { ok: false; reason: EgressViolationReason; detail: string }
> {
  const host = canonicalizeHostname(rawHost);
  if (!host) {
    return { ok: false, reason: 'invalid_host', detail: `Invalid host: ${rawHost}` };
  }

  const literalVer = isIP(host);
  if (literalVer === 4 || literalVer === 6) {
    // Bare IP literals must NEVER inherit allowFakeIpTun (only DNS-resolved public hostnames may use host Fake-IP TUN).
    const check = classifyResolvedAddress(host, {
      allowLoopbackForTest: options?.allowLoopbackForTest,
    });
    if (!check.allowed) {
      return { ok: false, reason: 'resolved_address_denied', detail: check.reason };
    }
    return { ok: true, canonicalHost: host, resolvedIp: check.ip, family: check.family };
  }

  const blockedHostnameReason = getBlockedLocalOrRebindHostnameReason(host);
  if (
    blockedHostnameReason &&
    !(options?.allowLoopbackForTest && (host === 'localhost' || host.endsWith('.localhost')))
  ) {
    return {
      ok: false,
      reason: 'resolved_address_denied',
      detail: `${blockedHostnameReason} (${host})`,
    };
  }

  let answers: Array<{ address: string; family: number }>;
  try {
    const resolver =
      options?.dnsResolver ?? getDefaultResolverForLookup(options?.lookupImpl, options);
    answers = await resolver.resolve(
      host,
      options?.lookupImpl ?? osDnsLookup,
      options?.dnsTimeoutMs,
    );
  } catch (err) {
    return {
      ok: false,
      reason: 'dns_lookup_failed',
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (!answers || answers.length === 0) {
    return { ok: false, reason: 'dns_lookup_failed', detail: `No DNS records for ${host}` };
  }

  const localIps = collectLocalInterfaceIps();
  const allowFakeIpTun =
    typeof options?.allowFakeIpTun === 'boolean'
      ? options.allowFakeIpTun
      : !options?.lookupImpl && hasActiveFakeIpTunInterface();
  let firstAllowed: { ip: string; family: 4 | 6 } | null = null;
  for (const ans of answers) {
    const check = classifyResolvedAddress(ans.address, {
      allowLoopbackForTest: options?.allowLoopbackForTest,
      allowFakeIpTun,
      localIps,
    });
    if (!check.allowed) {
      // Fail-closed: if ANY DNS answer for this host points to a private/metadata/loopback IP, refuse the hop!
      return { ok: false, reason: 'resolved_address_denied', detail: `${host} -> ${check.reason}` };
    }
    if (!firstAllowed) {
      firstAllowed = { ip: check.ip, family: check.family };
    }
  }

  if (!firstAllowed) {
    return { ok: false, reason: 'dns_lookup_failed', detail: `No usable addresses for ${host}` };
  }
  return {
    ok: true,
    canonicalHost: host,
    resolvedIp: firstAllowed.ip,
    family: firstAllowed.family,
  };
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

function countRawHeaderOccurrences(
  rawHeaders: readonly string[] | undefined,
  headerNameLower: string,
): number {
  if (!rawHeaders || rawHeaders.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? '').toLowerCase() === headerNameLower) {
      count += 1;
    }
  }
  return count;
}

function parseAuthorityWithOptionalPort(
  authority: string,
  defaultPort: number,
): { host: string; port: number; hasExplicitPort: boolean } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (!rest) {
      return { host, port: defaultPort, hasExplicitPort: false };
    }
    if (!rest.startsWith(':')) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, hasExplicitPort: true };
  }
  const firstColon = trimmed.indexOf(':');
  if (firstColon < 0) {
    return { host: trimmed, port: defaultPort, hasExplicitPort: false };
  }
  if (trimmed.indexOf(':', firstColon + 1) >= 0) {
    return null;
  }
  const host = trimmed.slice(0, firstColon);
  const port = Number.parseInt(trimmed.slice(firstColon + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, hasExplicitPort: true };
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    const port = rest.startsWith(':') ? Number.parseInt(rest.slice(1), 10) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx < 0) return { host: trimmed, port: 443 };
  const host = trimmed.slice(0, idx);
  const port = Number.parseInt(trimmed.slice(idx + 1), 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export type BrowserLoopbackAllowFn = (req: {
  method: string;
  rawUrl: string;
  url: URL;
  port: number;
}) => boolean;

interface BrowserLoopbackRewriteResult {
  /** Always loopback IP hosting Hi0's controlled DevPortProxy endpoint (never direct host target). */
  dialHost: '127.0.0.1';
  /** Controlled host port to dial (e.g. Hi0 Hub port serving DevPortProxy). */
  dialPort: number;
  /** Upstream Host header selecting the guest dev port (e.g. `8976.hi0.localhost:1108`). */
  forwardHostHeader: string;
  /** Strip browser Origin/Authorization headers (e.g. cross-origin OAuth redirects sending Origin: null). */
  stripOrigin?: boolean;
}

export type BrowserLoopbackRewriteFn = (req: {
  method: string;
  rawUrl: string;
  url: URL;
  port: number;
}) => BrowserLoopbackRewriteResult | null;

export interface HostEgressProxyOptions {
  getPolicy: () => NetworkEgressPolicy;
  host?: string;
  port?: number;
  browserPort?: number;
  allowLoopbackForTest?: boolean;
  lookupImpl?: DnsLookupFn;
  /**
   * Optional narrow L7 allowlist predicate evaluated ONLY on the `browser` listener
   * for controlled loopback previews (`127.0.0.1:<previewPort>` GET/HEAD) and
   * container dev-port proxies (`<port|alias>.hi0.localhost:<hubPort>` HTTP/WS/CONNECT).
   * Never applies to the container listener.
   */
  browserLoopbackAllow?: BrowserLoopbackAllowFn;
  /**
   * Optional narrow L7 loopback rewrite evaluated ONLY on the `browser` listener
   * for short-lived container OAuth callbacks (`http://localhost:<guestPort>/*`),
   * forwarding them strictly through Hi0 Hub's DevPortProxy into the isolated container
   * rather than dialing host loopback services. Never applies to the container listener.
   */
  browserLoopbackRewrite?: BrowserLoopbackRewriteFn;
  /** Optional Fake-IP TUN interface detector override (primarily for deterministic unit tests). */
  detectFakeIpTun?: () => boolean;
  onViolation?: (event: EgressViolationEvent) => void;
  /** Upstream TCP connect timeout for CONNECT and WebSocket upgrades (default 30_000ms). */
  connectTimeoutMs?: number;
  /** Idle timeout applied to both sockets of an established CONNECT or WebSocket tunnel (default 300_000ms). */
  tunnelIdleTimeoutMs?: number;
  /** Upstream HTTP request timeout for plain HTTP forwarding (default 20_000ms). */
  httpUpstreamTimeoutMs?: number;
  /** Per-lookup deadline for OS DNS resolution (default 5_000ms). */
  dnsTimeoutMs?: number;
  /** Maximum concurrent DNS lookups (default 2, clamped strictly below libuv's 4-thread pool). */
  dnsMaxConcurrency?: number;
  /** Maximum queued DNS lookups waiting for a concurrency permit (default 64). */
  dnsMaxQueueSize?: number;
  /** Optional TCP dialer override (primarily for deterministic unit tests). */
  connectImpl?: (options: { host: string; port: number; family: 4 | 6 }) => Socket;
}

export interface ContainerEgressProxyEndpoint {
  /** Host IP reachable from inside the guest container (e.g. `192.168.64.1`, `172.17.0.1`, `127.0.0.1`). */
  hostGatewayIp: string;
  /** Bound TCP port of the HostEgressProxy container listener. */
  port: number;
  /** Full HTTP proxy URL passed to guest `HI0_EGRESS_PROXY_URL` / `HTTP_PROXY` / `HTTPS_PROXY`. */
  url: string;
}

const PRIVATE_OR_LOOPBACK_V4 = (() => {
  const bl = new BlockList();
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  return bl;
})();

function isPrivateOrLoopbackIpv4(ip: string): boolean {
  return isIP(ip) === 4 && PRIVATE_OR_LOOPBACK_V4.check(ip, 'ipv4');
}

function isNonLoopbackPrivateIpv4(ip: string): boolean {
  return isPrivateOrLoopbackIpv4(ip) && !ip.startsWith('127.');
}

/**
 * Detect the private host bridge/gateway IPv4 address reachable from inside the
 * active guest VM/container runtime (`apple-container` vmnet `bridge1xx`,
 * Windows WSL 2 `vEthernet (WSL*)`, Linux `docker0`/`podman0`), falling back to
 * `127.0.0.1` for local/mirrored/Docker Desktop runtimes. Never returns a public LAN IP.
 */
export function detectContainerHostGatewayIp(
  runtime: VmRuntimeKind,
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | null {
  const findIpv4 = (namePattern: RegExp): string | null => {
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries || !namePattern.test(name)) continue;
      for (const entry of entries) {
        if (entry.family === 'IPv4' && !entry.internal && isNonLoopbackPrivateIpv4(entry.address)) {
          return entry.address;
        }
      }
    }
    return null;
  };

  if (runtime === 'apple-container') {
    // Apple Virtualization / vmnet shared network creates `bridge100`, `bridge101`, ...
    return findIpv4(/^bridge1\d\d$/i) ?? findIpv4(/^bridge\d+$/i);
  }
  if (runtime === 'wsl2') {
    return findIpv4(/vethernet.*wsl/i) ?? '127.0.0.1';
  }
  if (runtime === 'docker' || runtime === 'podman') {
    return (
      findIpv4(/^(?:docker0|podman0|cni-podman0)$/i) ??
      (process.platform === 'linux' ? findIpv4(/^br-[a-f0-9]+$/i) : '127.0.0.1')
    );
  }
  return '127.0.0.1';
}

export interface HostEgressProxyStatus {
  running: boolean;
  url: string | null;
  port: number | null;
  containerGatewayUrl?: string | null;
  containerGatewayPort?: number | null;
  browserRunning?: boolean;
  browserUrl?: string | null;
  browserPort?: number | null;
  fakeIpTunDetected: boolean;
  violationCount: number;
  totalViolations: number;
}

/**
 * Host-side domain-aware HTTP / HTTPS CONNECT egress proxy.
 *
 * Enforces real wildcard domain allowlists (`*.github.com`) without terminating TLS,
 * protects against DNS rebinding / SSRF via single-resolution IP dialing, and
 * streams blocked attempts into a sanitized `EgressViolationStore`.
 */
export class HostEgressProxy {
  private readonly getPolicy: () => NetworkEgressPolicy;
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly requestedBrowserPort: number;
  private readonly allowLoopbackForTest: boolean;
  private readonly lookupImpl?: DnsLookupFn;
  private readonly connectImpl: (options: { host: string; port: number; family: 4 | 6 }) => Socket;
  private readonly connectTimeoutMs: number;
  private readonly tunnelIdleTimeoutMs: number;
  private readonly httpUpstreamTimeoutMs: number;
  private readonly dnsTimeoutMs: number;
  private readonly dnsResolver: BoundedDnsResolver;
  private readonly detectFakeIpTun: () => boolean;
  private browserLoopbackAllow: BrowserLoopbackAllowFn | null;
  private browserLoopbackRewrite: BrowserLoopbackRewriteFn | null;
  private readonly onViolation?: (event: EgressViolationEvent) => void;
  private readonly violations = new EgressViolationStore(100);
  private readonly ledger = new EgressLedgerStore(200);
  private server: Server | null = null;
  private boundPort: number | null = null;
  private gatewayServer: Server | null = null;
  private gatewayBindHost: string | null = null;
  private gatewayBoundPort: number | null = null;
  private browserServer: Server | null = null;
  private browserBoundPort: number | null = null;
  private readonly activeSockets = new Set<Duplex>();
  private cachedAllowlistSnapshot: string[] | null = null;
  private cachedCompiledAllowlist: CompiledAllowlist | null = null;

  constructor(options: HostEgressProxyOptions) {
    this.getPolicy = options.getPolicy;
    this.bindHost = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.requestedBrowserPort = options.browserPort ?? 0;
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.lookupImpl = options.lookupImpl;
    this.connectImpl = options.connectImpl ?? netConnect;
    this.connectTimeoutMs = normalizePositiveMs(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
    this.tunnelIdleTimeoutMs = normalizePositiveMs(
      options.tunnelIdleTimeoutMs,
      DEFAULT_TUNNEL_IDLE_TIMEOUT_MS,
    );
    this.httpUpstreamTimeoutMs = normalizePositiveMs(
      options.httpUpstreamTimeoutMs,
      DEFAULT_HTTP_UPSTREAM_TIMEOUT_MS,
    );
    this.dnsTimeoutMs = normalizePositiveMs(options.dnsTimeoutMs, DEFAULT_DNS_TIMEOUT_MS);
    const hasCustomDnsPool =
      options.lookupImpl !== undefined ||
      options.dnsMaxConcurrency !== undefined ||
      options.dnsMaxQueueSize !== undefined;
    this.dnsResolver = hasCustomDnsPool
      ? new BoundedDnsResolver({
          timeoutMs: this.dnsTimeoutMs,
          maxConcurrency: options.dnsMaxConcurrency,
          maxQueueSize: options.dnsMaxQueueSize,
        })
      : defaultOsDnsResolver;
    this.detectFakeIpTun = options.detectFakeIpTun ?? hasActiveFakeIpTunInterface;
    this.browserLoopbackAllow = options.browserLoopbackAllow ?? null;
    this.browserLoopbackRewrite = options.browserLoopbackRewrite ?? null;
    this.onViolation = options.onViolation;
  }

  setBrowserLoopbackAllow(fn: BrowserLoopbackAllowFn | null): void {
    this.browserLoopbackAllow = fn;
  }

  setBrowserLoopbackRewrite(fn: BrowserLoopbackRewriteFn | null): void {
    this.browserLoopbackRewrite = fn;
  }

  private createListenerServer(source: EgressViolationSource): Server {
    const server = createServer((req, res) => {
      void this.handleHttpForward(req, res, source).catch((err) => {
        logEmitterError(
          {
            subsystem: 'egress-proxy',
            operation: 'http-forward.unhandled',
            detail: `source=${source}`,
          },
          err,
        );
        if (!res.headersSent && !res.destroyed && !res.writableEnded) {
          try {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Proxy internal error');
          } catch {
            res.destroy();
          }
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head, source).catch((err) => {
        logEmitterError(
          {
            subsystem: 'egress-proxy',
            operation: 'connect.unhandled',
            detail: `source=${source}`,
          },
          err,
        );
        if (!clientSocket.destroyed) {
          try {
            clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          } catch {
            // Ignore write failure on closing socket
          }
          clientSocket.destroy();
        }
      });
    });
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head, source).catch((err) => {
        logEmitterError(
          {
            subsystem: 'egress-proxy',
            operation: 'upgrade.unhandled',
            detail: `source=${source}`,
          },
          err,
        );
        if (!socket.destroyed) {
          try {
            socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          } catch {
            // Ignore write failure on closing socket
          }
          socket.destroy();
        }
      });
    });
    server.on('connection', (sock) => {
      this.activeSockets.add(sock);
      sock.once('close', () => this.activeSockets.delete(sock));
    });
    return server;
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
    }

    const server = this.createListenerServer('container');

    await listenServerSafely(server, this.requestedPort, this.bindHost, {
      subsystem: 'egress-proxy',
      operation: 'container-listener',
    });

    const addr = server.address();
    this.server = server;
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
  }

  /**
   * Start a secondary loopback-only listener (`127.0.0.1`) on the same HostEgressProxy
   * instance dedicated to the Host GPU Browser. Shares the exact same policy,
   * allowedDomains, DNS-rebinding guard, and EgressViolationStore while tagging
   * violations with `source: 'browser'` and silently rejecting noisy Chrome
   * internal housekeeping probes.
   */
  async startBrowserListener(port?: number): Promise<{ port: number; url: string }> {
    if (this.browserServer && this.browserBoundPort !== null) {
      return { port: this.browserBoundPort, url: `http://127.0.0.1:${this.browserBoundPort}` };
    }

    const listenPort = port ?? this.requestedBrowserPort;
    const server = this.createListenerServer('browser');

    await listenServerSafely(server, listenPort, '127.0.0.1', {
      subsystem: 'egress-proxy',
      operation: 'browser-listener',
    });

    const addr = server.address();
    this.browserServer = server;
    this.browserBoundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
    return { port: this.browserBoundPort, url: `http://127.0.0.1:${this.browserBoundPort}` };
  }

  /**
   * Ensure a container-reachable `HostEgressProxy` listener is bound on the given
   * private virtual bridge / gateway IPv4 (e.g. macOS vmnet `192.168.64.1`, WSL 2
   * `vEthernet (WSL)` IP, Linux `docker0`, or `127.0.0.1`). Refuses public IPs and `0.0.0.0`.
   */
  async ensureContainerGatewayListener(
    hostIp: string,
    options?: { preferredPort?: number },
  ): Promise<ContainerEgressProxyEndpoint> {
    const cleanHost = hostIp.trim();
    if (!isPrivateOrLoopbackIpv4(cleanHost)) {
      throw new Error(`Refusing to bind container egress proxy on non-private address: ${cleanHost}`);
    }
    if (cleanHost === this.bindHost) {
      const started = await this.start();
      return {
        hostGatewayIp: this.bindHost,
        port: started.port,
        url: `http://${this.bindHost}:${started.port}`,
      };
    }
    if (this.gatewayServer && this.gatewayBindHost === cleanHost && this.gatewayBoundPort !== null) {
      return {
        hostGatewayIp: cleanHost,
        port: this.gatewayBoundPort,
        url: `http://${cleanHost}:${this.gatewayBoundPort}`,
      };
    }
    if (this.gatewayServer) {
      const prev = this.gatewayServer;
      this.gatewayServer = null;
      this.gatewayBindHost = null;
      this.gatewayBoundPort = null;
      await new Promise<void>((resolve) => prev.close(() => resolve()));
    }
    const preferred =
      typeof options?.preferredPort === 'number' &&
      Number.isInteger(options.preferredPort) &&
      options.preferredPort >= 1 &&
      options.preferredPort <= 65535
        ? options.preferredPort
        : 0;
    const tryListen = async (bindPort: number): Promise<Server> => {
      const srv = this.createListenerServer('container');
      await listenServerSafely(srv, bindPort, cleanHost, {
        subsystem: 'egress-proxy',
        operation: 'gateway-listener',
      });
      return srv;
    };
    let server: Server;
    if (preferred > 0) {
      try {
        server = await tryListen(preferred);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'EADDRINUSE' || code === 'EACCES') {
          server = await tryListen(0);
        } else {
          throw err;
        }
      }
    } else {
      server = await tryListen(0);
    }
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (!port) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error(`Failed to bind container egress proxy on ${cleanHost}`);
    }
    this.gatewayServer = server;
    this.gatewayBindHost = cleanHost;
    this.gatewayBoundPort = port;
    return {
      hostGatewayIp: cleanHost,
      port,
      url: `http://${cleanHost}:${port}`,
    };
  }

  getContainerGatewayEndpoint(): ContainerEgressProxyEndpoint | null {
    if (this.gatewayServer && this.gatewayBindHost && this.gatewayBoundPort !== null) {
      return {
        hostGatewayIp: this.gatewayBindHost,
        port: this.gatewayBoundPort,
        url: `http://${this.gatewayBindHost}:${this.gatewayBoundPort}`,
      };
    }
    if (this.server && this.boundPort !== null) {
      return {
        hostGatewayIp: this.bindHost,
        port: this.boundPort,
        url: `http://${this.bindHost}:${this.boundPort}`,
      };
    }
    return null;
  }

  getBrowserPort(): number | null {
    return this.browserBoundPort;
  }

  getBrowserUrl(): string | null {
    return this.browserBoundPort !== null ? `http://127.0.0.1:${this.browserBoundPort}` : null;
  }

  async stopBrowserListener(): Promise<void> {
    const srv = this.browserServer;
    this.browserServer = null;
    this.browserBoundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  async stop(): Promise<void> {
    const srv = this.server;
    const gwSrv = this.gatewayServer;
    const browserSrv = this.browserServer;
    this.server = null;
    this.boundPort = null;
    this.gatewayServer = null;
    this.gatewayBindHost = null;
    this.gatewayBoundPort = null;
    this.browserServer = null;
    this.browserBoundPort = null;
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    this.activeSockets.clear();
    const closes: Array<Promise<void>> = [];
    if (srv) {
      closes.push(new Promise<void>((resolve) => srv.close(() => resolve())));
    }
    if (gwSrv) {
      closes.push(new Promise<void>((resolve) => gwSrv.close(() => resolve())));
    }
    if (browserSrv) {
      closes.push(new Promise<void>((resolve) => browserSrv.close(() => resolve())));
    }
    if (closes.length > 0) {
      await Promise.all(closes);
    }
  }

  getStatus(): HostEgressProxyStatus {
    return {
      running: this.server !== null && this.boundPort !== null,
      port: this.boundPort,
      url: this.boundPort !== null ? `http://${this.bindHost}:${this.boundPort}` : null,
      ...(this.gatewayServer && this.gatewayBindHost && this.gatewayBoundPort !== null
        ? {
            containerGatewayPort: this.gatewayBoundPort,
            containerGatewayUrl: `http://${this.gatewayBindHost}:${this.gatewayBoundPort}`,
          }
        : {}),
      browserRunning: this.browserServer !== null && this.browserBoundPort !== null,
      browserPort: this.browserBoundPort,
      browserUrl: this.browserBoundPort !== null ? `http://127.0.0.1:${this.browserBoundPort}` : null,
      fakeIpTunDetected: this.detectFakeIpTun(),
      violationCount: this.violations.list().length,
      totalViolations: this.violations.getTotalCount(),
    };
  }

  getViolations(limit?: number): EgressViolationEvent[] {
    return this.violations.list(limit);
  }

  clearViolations(): void {
    this.violations.clear();
  }

  getLedger(options?: {
    limit?: number;
    action?: 'allowed' | 'blocked';
    source?: EgressViolationSource;
  }): EgressLedgerEntry[] {
    return this.ledger.list(options);
  }

  getLedgerCounts(): EgressLedgerCounts {
    return this.ledger.getCounts();
  }

  clearLedger(): void {
    this.ledger.clear();
  }

  recordExternalViolation(input: Omit<EgressViolationEvent, 'id' | 'timestamp'>): EgressViolationEvent {
    const ev = this.violations.record(input);
    this.ledger.record({
      action: 'blocked',
      method: ev.method,
      host: ev.host,
      port: ev.port,
      source: ev.source ?? 'container',
      reason: ev.reason,
      detail: ev.detail,
    });
    this.notifyViolation(ev);
    return ev;
  }

  private recordViolation(input: Omit<EgressViolationEvent, 'id' | 'timestamp'>): void {
    const ev = this.violations.record(input);
    this.ledger.record({
      action: 'blocked',
      method: ev.method,
      host: ev.host,
      port: ev.port,
      source: ev.source ?? 'container',
      reason: ev.reason,
      detail: ev.detail,
    });
    this.notifyViolation(ev);
  }

  private notifyViolation(ev: EgressViolationEvent): void {
    if (!this.onViolation) return;
    try {
      this.onViolation(ev);
    } catch (err) {
      logEmitterError(
        {
          subsystem: 'egress-proxy',
          operation: 'callback.onViolation',
          detail: `reason=${ev.reason}`,
        },
        err,
      );
    }
  }

  private evaluateBrowserLoopbackAllow(
    req: Parameters<BrowserLoopbackAllowFn>[0],
    operation: string,
  ): boolean {
    if (!this.browserLoopbackAllow) return false;
    try {
      return Boolean(this.browserLoopbackAllow(req));
    } catch (err) {
      logEmitterError(
        {
          subsystem: 'egress-proxy',
          operation,
          detail: `method=${req.method}`,
        },
        err,
      );
      return false;
    }
  }

  private evaluateBrowserLoopbackRewrite(
    req: Parameters<BrowserLoopbackRewriteFn>[0],
  ): BrowserLoopbackRewriteResult | null {
    if (!this.browserLoopbackRewrite) return null;
    try {
      return this.browserLoopbackRewrite(req) ?? null;
    } catch (err) {
      logEmitterError(
        {
          subsystem: 'egress-proxy',
          operation: 'http-forward.browserLoopbackRewrite',
          detail: `method=${req.method}`,
        },
        err,
      );
      return null;
    }
  }

  private attachTunnelIdleTimeout(upstream: Socket, clientSocket: Duplex): void {
    const onIdleTimeout = () => {
      if (!upstream.destroyed) {
        upstream.destroy();
      }
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    };
    upstream.setTimeout(this.tunnelIdleTimeoutMs, onIdleTimeout);
    if ('setTimeout' in clientSocket && typeof (clientSocket as Socket).setTimeout === 'function') {
      (clientSocket as Socket).setTimeout(this.tunnelIdleTimeoutMs, onIdleTimeout);
    }
  }

  private recordAllowed(input: {
    method: 'CONNECT' | 'HTTP';
    host: string;
    port: number;
    source: EgressViolationSource;
  }): void {
    this.ledger.record({
      action: 'allowed',
      method: input.method,
      host: input.host,
      port: input.port,
      source: input.source,
    });
  }

  private getCompiledAllowlist(allowedDomains: readonly string[]): CompiledAllowlist {
    const prev = this.cachedAllowlistSnapshot;
    if (prev !== null && this.cachedCompiledAllowlist !== null && prev.length === allowedDomains.length) {
      let unchanged = true;
      for (let i = 0; i < prev.length; i += 1) {
        if (prev[i] !== allowedDomains[i]) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        return this.cachedCompiledAllowlist;
      }
    }

    const compiled = compileAllowedDomains(allowedDomains);
    this.cachedAllowlistSnapshot = allowedDomains.slice();
    this.cachedCompiledAllowlist = compiled;
    return compiled;
  }

  private async evaluateDestination(
    method: 'CONNECT' | 'HTTP',
    rawHost: string,
    port: number,
    source: EgressViolationSource = 'container',
  ): Promise<
    | { ok: true; canonicalHost: string; resolvedIp: string; family: 4 | 6 }
    | { ok: false; status: number; message: string }
  > {
    let policy: NetworkEgressPolicy;
    try {
      policy = this.getPolicy();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.recordViolation({
        method,
        host: rawHost || 'unknown',
        port,
        reason: 'policy_error',
        detail: `Failed to read egress policy (fail-closed): ${detail}`,
        source,
      });
      return {
        ok: false,
        status: 403,
        message: 'Connection blocked: egress policy read failed (fail-closed)',
      };
    }

    if (
      !policy ||
      typeof policy !== 'object' ||
      (policy.mode !== 'all' && policy.mode !== 'allowlist' && policy.mode !== 'none') ||
      (policy.mode === 'allowlist' && !Array.isArray(policy.allowedDomains))
    ) {
      this.recordViolation({
        method,
        host: rawHost || 'unknown',
        port,
        reason: 'policy_error',
        detail: 'Malformed egress policy object (fail-closed)',
        source,
      });
      return {
        ok: false,
        status: 403,
        message: 'Connection blocked: malformed egress policy (fail-closed)',
      };
    }

    const canonical = canonicalizeHostname(rawHost);
    let compiledAllowlist: CompiledAllowlist | null = null;
    if (policy.mode === 'allowlist' && canonical) {
      try {
        compiledAllowlist = this.getCompiledAllowlist(policy.allowedDomains);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.recordViolation({
          method,
          host: canonical,
          port,
          reason: 'policy_error',
          detail: `Allowlist compilation failed (fail-closed): ${detail}`,
          source,
        });
        return {
          ok: false,
          status: 403,
          message: 'Connection blocked: allowlist evaluation failed (fail-closed)',
        };
      }
    }

    // Silently reject (403, zero noisy alerts) pure Chromium-family background
    // telemetry/component-updater probes arriving from the host browser unless
    // explicitly allowlisted by the user.
    if (
      source === 'browser' &&
      canonical &&
      isChromeHousekeepingHost(canonical) &&
      !(compiledAllowlist && matchesCompiledAllowlistCanonical(canonical, compiledAllowlist))
    ) {
      return {
        ok: false,
        status: 403,
        message: `Connection blocked: suppressed browser housekeeping host (${canonical})`,
      };
    }

    if (policy.mode === 'none') {
      this.recordViolation({
        method,
        host: rawHost,
        port,
        reason: 'egress_offline',
        detail: 'Network egress is set to offline (none)',
        source,
      });
      return { ok: false, status: 403, message: 'Connection blocked: egress mode is offline' };
    }

    if (!canonical) {
      this.recordViolation({
        method,
        host: rawHost,
        port,
        reason: 'invalid_host',
        detail: 'Malformed target hostname',
        source,
      });
      return { ok: false, status: 400, message: 'Invalid target host' };
    }

    if (compiledAllowlist && !matchesCompiledAllowlistCanonical(canonical, compiledAllowlist)) {
      this.recordViolation({
        method,
        host: canonical,
        port,
        reason: 'domain_not_allowlisted',
        detail: `Domain ${canonical} is not in allowlist`,
        source,
      });
      return { ok: false, status: 403, message: 'Connection blocked by network allowlist' };
    }

    const guarded = await resolveAndGuardHost(canonical, {
      allowLoopbackForTest: this.allowLoopbackForTest,
      allowFakeIpTun: this.lookupImpl ? undefined : this.detectFakeIpTun(),
      lookupImpl: this.lookupImpl,
      dnsTimeoutMs: this.dnsTimeoutMs,
      dnsResolver: this.dnsResolver,
    });
    if (!guarded.ok) {
      this.recordViolation({
        method,
        host: canonical,
        port,
        reason: guarded.reason,
        detail: guarded.detail,
        source,
      });
      return {
        ok: false,
        status: guarded.reason === 'dns_lookup_failed' ? 502 : 403,
        message:
          guarded.reason === 'dns_lookup_failed'
            ? `DNS lookup failed for ${canonical}`
            : `Connection blocked: ${guarded.detail}`,
      };
    }

    this.recordAllowed({
      method,
      host: guarded.canonicalHost,
      port,
      source,
    });
    return guarded;
  }

  private async handleConnect(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    source: EgressViolationSource = 'container',
  ): Promise<void> {
    const clientGuard = guardProxySocket(clientSocket, {
      subsystem: 'egress-proxy',
      operation: 'connect.client-socket',
      detail: `source=${source}`,
    });

    const parsed = parseConnectAuthority(req.url ?? '');
    if (!parsed) {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failure on closing socket
        }
      }
      clientSocket.destroy();
      return;
    }

    // Fail-closed on duplicate Host headers or CONNECT authority / Host header mismatch
    if (countRawHeaderOccurrences(req.rawHeaders, 'host') > 1) {
      this.recordViolation({
        method: 'CONNECT',
        host: parsed.host,
        port: parsed.port,
        reason: 'malformed_request',
        detail: 'Rejected CONNECT with duplicate Host headers',
        source,
      });
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failure on closing socket
        }
      }
      clientSocket.destroy();
      return;
    }
    const rawHostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    if (rawHostHeader) {
      const parsedHostHeader = parseAuthorityWithOptionalPort(rawHostHeader, parsed.port);
      const canonicalAuthority = canonicalizeHostname(parsed.host);
      const canonicalHeader = parsedHostHeader ? canonicalizeHostname(parsedHostHeader.host) : null;
      if (
        !parsedHostHeader ||
        !canonicalAuthority ||
        !canonicalHeader ||
        canonicalHeader !== canonicalAuthority ||
        (parsedHostHeader.hasExplicitPort && parsedHostHeader.port !== parsed.port)
      ) {
        this.recordViolation({
          method: 'CONNECT',
          host: parsed.host,
          port: parsed.port,
          reason: 'malformed_request',
          detail: `CONNECT authority (${parsed.host}:${parsed.port}) does not match Host header (${rawHostHeader})`,
          source,
        });
        if (!clientSocket.destroyed) {
          try {
            clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          } catch {
            // Ignore write failure on closing socket
          }
        }
        clientSocket.destroy();
        return;
      }
    }

    const hostLower = parsed.host.trim().toLowerCase().replace(/\.+$/, '');
    let isAllowedDevPortConnect = false;
    if (source === 'browser' && DEV_PORT_HOST_RE.test(hostLower) && this.browserLoopbackAllow) {
      try {
        const connectUrl = new URL(`http://${hostLower}:${parsed.port}/`);
        isAllowedDevPortConnect = this.evaluateBrowserLoopbackAllow(
          {
            method: 'CONNECT',
            rawUrl: connectUrl.href,
            url: connectUrl,
            port: parsed.port,
          },
          'connect.browserLoopbackAllow',
        );
      } catch {
        isAllowedDevPortConnect = false;
      }
    }

    const decision = isAllowedDevPortConnect
      ? ({ ok: true, canonicalHost: hostLower, resolvedIp: '127.0.0.1', family: 4 } as const)
      : await this.evaluateDestination('CONNECT', parsed.host, parsed.port, source);
    if (clientSocket.destroyed) return;
    if (!decision.ok) {
      const phrase = decision.status === 502 ? 'Bad Gateway' : decision.status === 400 ? 'Bad Request' : 'Forbidden';
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write(
            `HTTP/1.1 ${decision.status} ${phrase}\r\nX-Hi0-Proxy-Error: ${sanitizeViolationText(decision.message, 120)}\r\nConnection: close\r\n\r\n`,
          );
        } catch {
          // Ignore write failure on closing socket
        }
      }
      clientSocket.destroy();
      return;
    }

    // Dial the exact pre-validated resolved IP directly (zero DNS rebinding window)
    const upstream: Socket = this.connectImpl({
      host: decision.resolvedIp,
      port: parsed.port,
      family: decision.family,
    });
    this.activeSockets.add(upstream);
    upstream.once('close', () => {
      this.activeSockets.delete(upstream);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientGuard.setPeer(upstream);

    let connected = false;
    guardProxySocket(
      upstream,
      {
        subsystem: 'egress-proxy',
        operation: 'connect.upstream-socket',
        detail: `source=${source}`,
      },
      {
        peer: clientSocket,
        onError: (err) => {
          if (!connected && !clientSocket.destroyed) {
            const isTimeout = (err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT';
            const statusLine = isTimeout
              ? 'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n'
              : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n';
            try {
              clientSocket.write(statusLine);
            } catch {
              // Ignore write failure on closing socket
            }
          }
        },
      },
    );

    const onConnectTimeout = () => {
      if (!connected) {
        const timeoutErr = Object.assign(
          new Error(`Upstream connect timeout after ${this.connectTimeoutMs}ms`),
          { code: 'ETIMEDOUT' },
        );
        upstream.destroy(timeoutErr);
      }
    };
    upstream.setTimeout(this.connectTimeoutMs, onConnectTimeout);

    upstream.once('connect', () => {
      connected = true;
      upstream.off('timeout', onConnectTimeout);
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      this.attachTunnelIdleTimeout(upstream, clientSocket);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    clientSocket.once('close', () => {
      this.activeSockets.delete(clientSocket);
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    });
  }

  private async handleUpgrade(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    source: EgressViolationSource = 'container',
  ): Promise<void> {
    const clientGuard = guardProxySocket(clientSocket, {
      subsystem: 'egress-proxy',
      operation: 'upgrade.client-socket',
      detail: `source=${source}`,
    });

    const reject403 = () => {
      try {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        }
      } catch {
        // Ignore
      }
      clientSocket.destroy();
    };

    if (source !== 'browser' || !this.browserLoopbackAllow) {
      reject403();
      return;
    }

    if (countRawHeaderOccurrences(req.rawHeaders, 'host') > 1) {
      this.recordViolation({
        method: 'HTTP',
        host: String(req.headers.host ?? 'unknown'),
        port: 80,
        reason: 'malformed_request',
        detail: 'Rejected WebSocket upgrade with duplicate Host headers',
        source,
      });
      reject403();
      return;
    }

    const upgradeHdr = String(req.headers.upgrade ?? '').trim().toLowerCase();
    if (upgradeHdr !== 'websocket') {
      reject403();
      return;
    }

    const rawReqUrl = req.url ?? '';
    if (rawReqUrl.includes('\\')) {
      reject403();
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl =
        rawReqUrl.startsWith('http://') || rawReqUrl.startsWith('https://')
          ? new URL(rawReqUrl)
          : new URL(rawReqUrl || '/', `http://${req.headers.host ?? ''}`);
    } catch {
      reject403();
      return;
    }

    const hostLower = targetUrl.hostname.toLowerCase();
    const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
    const allowed =
      targetUrl.protocol === 'http:' &&
      DEV_PORT_HOST_RE.test(hostLower) &&
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      this.evaluateBrowserLoopbackAllow(
        {
          method: 'GET',
          rawUrl: rawReqUrl,
          url: targetUrl,
          port,
        },
        'upgrade.browserLoopbackAllow',
      );

    if (!allowed) {
      reject403();
      return;
    }

    const upstream: Socket = this.connectImpl({
      host: '127.0.0.1',
      port,
      family: 4,
    });
    this.activeSockets.add(upstream);
    upstream.once('close', () => {
      this.activeSockets.delete(upstream);
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    });
    clientGuard.setPeer(upstream);

    let connected = false;
    guardProxySocket(
      upstream,
      {
        subsystem: 'egress-proxy',
        operation: 'upgrade.upstream-socket',
        detail: `source=${source}`,
      },
      {
        peer: clientSocket,
        onError: (err) => {
          if (!connected && !clientSocket.destroyed) {
            const isTimeout = (err as NodeJS.ErrnoException)?.code === 'ETIMEDOUT';
            const statusLine = isTimeout
              ? 'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n'
              : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n';
            try {
              clientSocket.write(statusLine);
            } catch {
              // Ignore
            }
          }
        },
      },
    );

    const onConnectTimeout = () => {
      if (!connected) {
        const timeoutErr = Object.assign(
          new Error(`Upstream connect timeout after ${this.connectTimeoutMs}ms`),
          { code: 'ETIMEDOUT' },
        );
        upstream.destroy(timeoutErr);
      }
    };
    upstream.setTimeout(this.connectTimeoutMs, onConnectTimeout);

    upstream.once('connect', () => {
      connected = true;
      upstream.off('timeout', onConnectTimeout);
      if (clientSocket.destroyed) {
        upstream.destroy();
        return;
      }
      this.attachTunnelIdleTimeout(upstream, clientSocket);
      const lines: string[] = [`GET ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`];
      let hasHost = false;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i] ?? '';
        const val = req.rawHeaders[i + 1] ?? '';
        const low = key.toLowerCase();
        if (
          low === 'proxy-connection' ||
          low === 'proxy-authorization' ||
          low === 'proxy-authenticate'
        ) {
          continue;
        }
        if (low === 'host') {
          lines.push(`Host: ${hostLower}:${port}`);
          hasHost = true;
          continue;
        }
        lines.push(`${key}: ${val}`);
      }
      if (!hasHost) {
        lines.push(`Host: ${hostLower}:${port}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    clientSocket.once('close', () => {
      this.activeSockets.delete(clientSocket);
      if (!upstream.destroyed) {
        upstream.destroy();
      }
    });
  }

  private async handleHttpForward(
    req: IncomingMessage,
    res: ServerResponse,
    source: EgressViolationSource = 'container',
  ): Promise<void> {
    if (countRawHeaderOccurrences(req.rawHeaders, 'host') > 1) {
      this.recordViolation({
        method: 'HTTP',
        host: String(req.headers.host ?? 'unknown'),
        port: 80,
        reason: 'malformed_request',
        detail: 'Rejected HTTP proxy request with duplicate Host headers',
        source,
      });
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Malformed request: duplicate Host headers');
      return;
    }

    let targetUrl: URL;
    const rawUrl = req.url ?? '';
    const isAbsoluteUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://');
    try {
      targetUrl = isAbsoluteUrl
        ? new URL(rawUrl)
        : new URL(rawUrl, `http://${req.headers.host ?? ''}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Invalid proxy request URL');
      return;
    }

    if (targetUrl.protocol !== 'http:') {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Use CONNECT tunnel for HTTPS');
      return;
    }

    const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 80;
    const rawHostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
    if (isAbsoluteUrl && rawHostHeader) {
      const parsedHostHeader = parseAuthorityWithOptionalPort(rawHostHeader, port);
      const canonicalTarget = canonicalizeHostname(targetUrl.hostname);
      const canonicalHeader = parsedHostHeader ? canonicalizeHostname(parsedHostHeader.host) : null;
      if (
        !parsedHostHeader ||
        !canonicalTarget ||
        !canonicalHeader ||
        canonicalHeader !== canonicalTarget ||
        (parsedHostHeader.hasExplicitPort && parsedHostHeader.port !== port)
      ) {
        this.recordViolation({
          method: 'HTTP',
          host: targetUrl.hostname,
          port,
          reason: 'malformed_request',
          detail: `HTTP request target (${targetUrl.host}) does not match Host header (${rawHostHeader})`,
          source,
        });
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Malformed request: Host header mismatch');
        return;
      }
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const rawReqUrl = req.url ?? '';
    const hostLower = targetUrl.hostname.toLowerCase();
    const isArtifactSubdomainHost = /^[a-z2-7]{26}\.a\.localhost$/i.test(hostLower);
    const isPreviewLoopbackCandidate =
      (method === 'GET' || method === 'HEAD') &&
      (hostLower === '127.0.0.1' || isArtifactSubdomainHost);
    const isDevPortHostCandidate = DEV_PORT_HOST_RE.test(hostLower);
    const isAllowedBrowserLoopback =
      source === 'browser' &&
      targetUrl.protocol === 'http:' &&
      (isPreviewLoopbackCandidate || isDevPortHostCandidate) &&
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      !rawReqUrl.includes('\\') &&
      this.evaluateBrowserLoopbackAllow(
        {
          method,
          rawUrl: rawReqUrl,
          url: targetUrl,
          port,
        },
        'http-forward.browserLoopbackAllow',
      );

    const isOAuthLoopbackCandidate =
      !isAllowedBrowserLoopback &&
      source === 'browser' &&
      targetUrl.protocol === 'http:' &&
      (method === 'GET' || method === 'HEAD' || method === 'POST') &&
      (hostLower === 'localhost' || hostLower === '127.0.0.1') &&
      Number.isInteger(port) &&
      port >= 1024 &&
      port <= 65535 &&
      !rawReqUrl.includes('\\');
    const browserRewrite = isOAuthLoopbackCandidate
      ? this.evaluateBrowserLoopbackRewrite({
          method,
          rawUrl: rawReqUrl,
          url: targetUrl,
          port,
        })
      : null;

    const decision = isAllowedBrowserLoopback
      ? ({ ok: true, canonicalHost: hostLower, resolvedIp: '127.0.0.1', family: 4 } as const)
      : browserRewrite
        ? ({
            ok: true,
            canonicalHost: hostLower,
            resolvedIp: browserRewrite.dialHost,
            family: 4,
          } as const)
        : await this.evaluateDestination('HTTP', targetUrl.hostname, port, source);
    if (req.destroyed || res.destroyed) return;
    if (!decision.ok) {
      res.writeHead(decision.status, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Hi0-Proxy-Error': sanitizeViolationText(decision.message, 120),
      });
      res.end(decision.message);
      return;
    }

    const outHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lk)) continue;
      if (
        isAllowedBrowserLoopback &&
        isPreviewLoopbackCandidate &&
        (lk === 'origin' || lk === 'cookie' || lk === 'authorization')
      ) {
        continue;
      }
      if (browserRewrite?.stripOrigin && (lk === 'origin' || lk === 'authorization')) {
        continue;
      }
      outHeaders[k] = v;
    }
    const dialPort = browserRewrite ? browserRewrite.dialPort : port;
    outHeaders.host = browserRewrite
      ? browserRewrite.forwardHostHeader
      : isAllowedBrowserLoopback
        ? isPreviewLoopbackCandidate && !isArtifactSubdomainHost
          ? `127.0.0.1:${port}`
          : `${hostLower}:${port}`
        : targetUrl.host;

    let activeUpRes: IncomingMessage | null = null;
    const upReq = httpRequest(
      {
        host: decision.resolvedIp,
        port: dialPort,
        family: decision.family,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: outHeaders,
        timeout: this.httpUpstreamTimeoutMs,
      },
      (upRes) => {
        activeUpRes = upRes;
        guardProxySocket(
          upRes,
          {
            subsystem: 'egress-proxy',
            operation: 'http-forward.upstream-response',
            detail: `source=${source}`,
          },
          {
            peer: upReq,
            destroyPeerOnClose: false,
            onError: () => {
              if (!res.writableEnded && !res.destroyed) {
                res.destroy();
              }
            },
          },
        );
        if (res.destroyed || res.writableEnded) {
          upRes.destroy();
          return;
        }
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );

    guardProxySocket(
      req,
      {
        subsystem: 'egress-proxy',
        operation: 'http-forward.client-request',
        detail: `source=${source}`,
      },
      {
        peer: upReq,
        destroyPeerOnClose: false,
        onError: () => {
          activeUpRes?.destroy();
        },
      },
    );
    guardProxySocket(
      res,
      {
        subsystem: 'egress-proxy',
        operation: 'http-forward.client-response',
        detail: `source=${source}`,
      },
      {
        peer: upReq,
        destroyPeerOnClose: false,
        onError: () => {
          activeUpRes?.destroy();
        },
      },
    );

    res.once('close', () => {
      if (!res.writableEnded) {
        upReq.destroy();
        activeUpRes?.destroy();
      }
    });

    upReq.once('error', (err) => {
      logEmitterError(
        {
          subsystem: 'egress-proxy',
          operation: 'http-forward.upstream-request',
          detail: `source=${source}`,
        },
        err,
      );
      activeUpRes?.destroy();
      if (!res.headersSent) {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Upstream connection failed');
        }
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });
    upReq.once('timeout', () => {
      upReq.destroy(new Error('Upstream timeout'));
    });
    req.pipe(upReq);
  }
}
