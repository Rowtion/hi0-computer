import { lookup as dnsLookup } from 'node:dns/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { BlockList, connect as netConnect, isIP, type Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Duplex } from 'node:stream';
import type { NetworkEgressPolicy } from './network-egress.js';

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
  | 'resolved_address_denied';

export interface EgressViolationEvent {
  id: number;
  timestamp: number;
  method: 'CONNECT' | 'HTTP';
  host: string;
  port: number;
  reason: EgressViolationReason;
  detail: string;
}

/**
 * Bounded sanitized ring buffer of blocked egress attempts (inspired by anthropics/sandbox-runtime).
 */
export class EgressViolationStore {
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

function hasActiveFakeIpTunInterface(): boolean {
  try {
    const ifaces = networkInterfaces();
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries) continue;
      if (!/^(?:utun|tun|meta|clash|surge|wintun|sing)/i.test(name)) continue;
      for (const item of entries) {
        if (item.family === 'IPv4' && item.address && FAKE_IP_TUN_SUBNET.check(item.address, 'ipv4')) {
          return true;
        }
      }
    }
  } catch {
    // Ignore restricted environments
  }
  return false;
}

function collectLocalInterfaceIps(): Set<string> {
  const ips = new Set<string>();
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const item of entries) {
        if (item.address) {
          ips.add(item.address.split('%', 1)[0]!.toLowerCase());
        }
      }
    }
  } catch {
    // Ignore restricted environments
  }
  return ips;
}

export function canonicalizeHostname(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%', 1)[0] ?? '';
  const noDot = trimmed.replace(/\.+$/, '');
  if (!noDot || noDot.length > 253) return null;
  if (noDot.includes('/') || noDot.includes('\\') || noDot.includes('@') || /\s/.test(noDot)) {
    return null;
  }
  return noDot;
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

/**
 * Single-resolution anti-DNS-rebinding guard (adapted from anthropics/sandbox-runtime & stripe/smokescreen):
 * resolves the hostname ONCE, refuses any non-public / private / metadata / IPv6-embedded IP,
 * and returns the validated IP to dial directly with zero second resolution in between.
 */
export async function resolveAndGuardHost(
  rawHost: string,
  options?: { allowLoopbackForTest?: boolean; allowFakeIpTun?: boolean; lookupImpl?: DnsLookupFn },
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

  if (
    !options?.allowLoopbackForTest &&
    (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
  ) {
    return { ok: false, reason: 'resolved_address_denied', detail: `reserved local hostname (${host})` };
  }

  let answers: Array<{ address: string; family: number }>;
  try {
    answers = options?.lookupImpl
      ? await options.lookupImpl(host)
      : await dnsLookup(host, { all: true, verbatim: true });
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

export interface HostEgressProxyOptions {
  getPolicy: () => NetworkEgressPolicy;
  host?: string;
  port?: number;
  allowLoopbackForTest?: boolean;
  lookupImpl?: DnsLookupFn;
  onViolation?: (event: EgressViolationEvent) => void;
}

export interface HostEgressProxyStatus {
  running: boolean;
  url: string | null;
  port: number | null;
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
  private readonly allowLoopbackForTest: boolean;
  private readonly lookupImpl?: DnsLookupFn;
  private readonly onViolation?: (event: EgressViolationEvent) => void;
  private readonly violations = new EgressViolationStore(100);
  private server: Server | null = null;
  private boundPort: number | null = null;
  private readonly activeSockets = new Set<Duplex>();

  constructor(options: HostEgressProxyOptions) {
    this.getPolicy = options.getPolicy;
    this.bindHost = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.lookupImpl = options.lookupImpl;
    this.onViolation = options.onViolation;
  }

  async start(): Promise<{ port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
    }

    const server = createServer((req, res) => {
      void this.handleHttpForward(req, res);
    });
    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head);
    });
    server.on('connection', (sock) => {
      this.activeSockets.add(sock);
      sock.once('close', () => this.activeSockets.delete(sock));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    this.server = server;
    this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    return { port: this.boundPort, url: `http://${this.bindHost}:${this.boundPort}` };
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore
      }
    }
    this.activeSockets.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getStatus(): HostEgressProxyStatus {
    return {
      running: this.server !== null && this.boundPort !== null,
      port: this.boundPort,
      url: this.boundPort !== null ? `http://${this.bindHost}:${this.boundPort}` : null,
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

  recordExternalViolation(input: Omit<EgressViolationEvent, 'id' | 'timestamp'>): EgressViolationEvent {
    const ev = this.violations.record(input);
    this.onViolation?.(ev);
    return ev;
  }

  private recordViolation(input: Omit<EgressViolationEvent, 'id' | 'timestamp'>): void {
    const ev = this.violations.record(input);
    this.onViolation?.(ev);
  }

  private async evaluateDestination(
    method: 'CONNECT' | 'HTTP',
    rawHost: string,
    port: number,
  ): Promise<
    | { ok: true; canonicalHost: string; resolvedIp: string; family: 4 | 6 }
    | { ok: false; status: number; message: string }
  > {
    const policy = this.getPolicy();
    if (policy.mode === 'none') {
      this.recordViolation({
        method,
        host: rawHost,
        port,
        reason: 'egress_offline',
        detail: 'Network egress is set to offline (none)',
      });
      return { ok: false, status: 403, message: 'Connection blocked: egress mode is offline' };
    }

    const canonical = canonicalizeHostname(rawHost);
    if (!canonical) {
      this.recordViolation({
        method,
        host: rawHost,
        port,
        reason: 'invalid_host',
        detail: 'Malformed target hostname',
      });
      return { ok: false, status: 400, message: 'Invalid target host' };
    }

    if (policy.mode === 'allowlist' && !matchesAllowedDomain(canonical, policy.allowedDomains)) {
      this.recordViolation({
        method,
        host: canonical,
        port,
        reason: 'domain_not_allowlisted',
        detail: `Domain ${canonical} is not in allowlist`,
      });
      return { ok: false, status: 403, message: 'Connection blocked by network allowlist' };
    }

    const guarded = await resolveAndGuardHost(canonical, {
      allowLoopbackForTest: this.allowLoopbackForTest,
      lookupImpl: this.lookupImpl,
    });
    if (!guarded.ok) {
      this.recordViolation({
        method,
        host: canonical,
        port,
        reason: guarded.reason,
        detail: guarded.detail,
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

    return guarded;
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer): Promise<void> {
    const parsed = parseConnectAuthority(req.url ?? '');
    if (!parsed) {
      clientSocket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const decision = await this.evaluateDestination('CONNECT', parsed.host, parsed.port);
    if (clientSocket.destroyed) return;
    if (!decision.ok) {
      const phrase = decision.status === 502 ? 'Bad Gateway' : decision.status === 400 ? 'Bad Request' : 'Forbidden';
      clientSocket.write(
        `HTTP/1.1 ${decision.status} ${phrase}\r\nX-Hi0-Proxy-Error: ${sanitizeViolationText(decision.message, 120)}\r\nConnection: close\r\n\r\n`,
      );
      clientSocket.destroy();
      return;
    }

    // Dial the exact pre-validated resolved IP directly (zero DNS rebinding window)
    const upstream: Socket = netConnect({
      host: decision.resolvedIp,
      port: parsed.port,
      family: decision.family,
    });
    this.activeSockets.add(upstream);
    upstream.once('close', () => this.activeSockets.delete(upstream));
    upstream.setTimeout(30_000, () => upstream.destroy());

    let connected = false;
    upstream.once('connect', () => {
      connected = true;
      upstream.setTimeout(0);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.once('error', () => {
      if (!connected && !clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      clientSocket.destroy();
    });

    clientSocket.once('error', () => upstream.destroy());
    clientSocket.once('close', () => upstream.destroy());
  }

  private async handleHttpForward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let targetUrl: URL;
    try {
      const rawUrl = req.url ?? '';
      targetUrl = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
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
    const decision = await this.evaluateDestination('HTTP', targetUrl.hostname, port);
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
      if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
        outHeaders[k] = v;
      }
    }
    outHeaders.host = targetUrl.host;

    let activeUpRes: IncomingMessage | null = null;
    const upReq = httpRequest(
      {
        host: decision.resolvedIp,
        port,
        family: decision.family,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: outHeaders,
        timeout: 20_000,
      },
      (upRes) => {
        activeUpRes = upRes;
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );

    res.once('close', () => {
      if (!res.writableEnded) {
        upReq.destroy();
        activeUpRes?.destroy();
      }
    });

    upReq.once('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Upstream connection failed');
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    upReq.once('timeout', () => {
      upReq.destroy(new Error('Upstream timeout'));
    });
    req.pipe(upReq);
  }
}
