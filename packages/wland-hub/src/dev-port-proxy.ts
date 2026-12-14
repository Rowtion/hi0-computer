import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as net from 'node:net';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';

export interface DiscoveredGuestPort {
  port: number;
  bind: string;
  protocol: 'tcp';
  pid: number | null;
  process: string;
  cmdline: string;
  suggestedName: string;
}

export interface SharedDevPortEntry extends DiscoveredGuestPort {
  alias: string;
  portlessUrl: string;
  portUrl: string;
  hostForwardPort: number | null;
  hostForwardUrl: string | null;
}

export interface ParsedPortlessHost {
  /** Subdomain label before `.hi0.localhost` (e.g. "5173" or "myapp"). */
  label: string;
  /** Numeric guest port when label is digits, else null (resolved via alias / suggestedName). */
  directPort: number | null;
}

const PORTLESS_SUFFIX = '.hi0.localhost';
const VALID_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export function isValidDevPort(port: number): boolean {
  return (
    Number.isInteger(port) &&
    port !== 48080 &&
    port !== 48081 &&
    !(port >= 9222 && port <= 9299) &&
    (port === 80 || port === 443 || (port >= 1024 && port <= 65535))
  );
}

/**
 * Parse a Vercel-portless-inspired `<port-or-name>.hi0.localhost[:<hubPort>]` Host header.
 * Returns null for normal Hub requests (`127.0.0.1`, `localhost`, etc.).
 */
export function parsePortlessHost(hostHeader: string | undefined): ParsedPortlessHost | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;
  // Strip optional :port
  const hostname = trimmed.startsWith('[')
    ? trimmed
    : trimmed.includes(':')
      ? trimmed.slice(0, trimmed.lastIndexOf(':'))
      : trimmed;
  if (!hostname.endsWith(PORTLESS_SUFFIX)) return null;
  const label = hostname.slice(0, -PORTLESS_SUFFIX.length);
  if (!label || label.includes('.') || !VALID_ALIAS_RE.test(label)) return null;
  if (/^\d+$/.test(label)) {
    const num = Number(label);
    return { label, directPort: isValidDevPort(num) ? num : null };
  }
  return { label, directPort: null };
}

/**
 * Open a raw bidirectional TCP tunnel to `127.0.0.1:<guestPort>` inside the Hi0 container
 * via `guest_launcher.py`'s loopback-only `CONNECT /dev/tunnel/<guestPort>` endpoint.
 */
export function openGuestTcpTunnel(
  launcherPort: number,
  guestPort: number,
  timeoutMs = 5_000,
  authHeaders?: Record<string, string>,
): Promise<{ socket: net.Socket; initialData: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (!isValidDevPort(guestPort)) {
      rejectPromise(new Error(`Invalid or reserved guest port: ${guestPort}`));
      return;
    }

    const sock = net.createConnection({ host: '127.0.0.1', port: launcherPort });
    let settled = false;
    let headerBuf = Buffer.alloc(0);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      rejectPromise(new Error(`Timed out opening tunnel to guest port ${guestPort}`));
    }, timeoutMs);

    const cleanupListeners = () => {
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      sock.destroy();
      rejectPromise(err);
    };

    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error(`Tunnel closed before handshake for port ${guestPort}`));

    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) {
        if (headerBuf.length > 8192) {
          fail(new Error('Oversized CONNECT handshake header from guest launcher'));
        }
        return;
      }
      const headText = headerBuf.subarray(0, sepIdx).toString('latin1');
      const statusLine = headText.split('\r\n', 1)[0] ?? '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        fail(new Error(`Guest tunnel rejected (${statusLine || 'empty status'})`));
        return;
      }
      const leftover = headerBuf.subarray(sepIdx + 4);
      settled = true;
      cleanupListeners();
      resolvePromise({ socket: sock, initialData: leftover });
    };

    sock.on('error', onError);
    sock.on('close', onClose);
    sock.on('data', onData);
    sock.on('connect', () => {
      const extraHeaderLines = Object.entries(authHeaders ?? {})
        .filter(([k, v]) => k && v && !/[\r\n]/.test(k) && !/[\r\n]/.test(v))
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('');
      sock.write(
        `CONNECT /dev/tunnel/${guestPort} HTTP/1.1\r\nHost: 127.0.0.1:${launcherPort}\r\n${extraHeaderLines}Connection: keep-alive\r\n\r\n`,
      );
    });
  });
}

function buildForwardedRawHeaders(
  req: IncomingMessage,
  guestPort: number,
  isUpgrade: boolean,
): string {
  const method = req.method ?? 'GET';
  const reqPath = req.url ?? '/';
  const raw = req.rawHeaders;
  const lines: string[] = [`${method} ${reqPath} HTTP/1.1`];
  let hasHost = false;
  let hasForwardedHost = false;
  const origHost = req.headers.host ?? '';

  for (let i = 0; i < raw.length; i += 2) {
    const key = raw[i];
    const val = raw[i + 1] ?? '';
    const low = key.toLowerCase();
    if (low === 'host') {
      // Rewrite Host to localhost:<guestPort> so Vite / Next.js / Webpack dev servers never block the request
      lines.push(`Host: localhost:${guestPort}`);
      hasHost = true;
      continue;
    }
    if (!isUpgrade && low === 'connection') {
      lines.push('Connection: close');
      continue;
    }
    if (low === 'x-forwarded-host') {
      hasForwardedHost = true;
    }
    lines.push(`${key}: ${val}`);
  }
  if (!hasHost) {
    lines.push(`Host: localhost:${guestPort}`);
  }
  if (!isUpgrade && !req.headers.connection) {
    lines.push('Connection: close');
  }
  if (!hasForwardedHost && origHost) {
    lines.push(`X-Forwarded-Host: ${origHost}`);
    lines.push('X-Forwarded-Proto: http');
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

export interface GuestHttpRequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  path: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface GuestHttpResponse {
  ok: boolean;
  status: number;
  contentType: string;
  body: Buffer;
  headers?: Record<string, string>;
  setCookies?: string[];
  error?: string;
}

export interface GuestJsonRequestOptions {
  method: 'GET' | 'POST';
  path: string;
  body?: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface GuestJsonResponse {
  ok: boolean;
  status: number;
  data?: unknown;
  text?: string;
  error?: string;
}

export function isLegacyTunnelUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b(501|404|405)\b|unsupported method/i.test(msg);
}

export interface DevPortProxyManagerOptions {
  getLauncherPort: () => number | null;
  getLauncherAuthHeaders?: () => Record<string, string>;
  getHubPort: () => number;
  configFilePath?: string;
  /** Optional override for unit tests. */
  fetchGuestPorts?: () => Promise<DiscoveredGuestPort[]>;
  /** Optional tunnel opener override for unit tests. */
  openTunnel?: (guestPort: number) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  /** Optional fallback JSON request path when a legacy container image lacks `CONNECT /dev/tunnel`. */
  requestGuestJsonFallback?: (
    guestPort: number,
    options: {
      method: 'GET' | 'POST';
      path: string;
      body?: Record<string, unknown>;
      timeoutMs: number;
      maxResponseBytes: number;
    },
  ) => Promise<GuestJsonResponse>;
  /** Optional fallback raw HTTP request path when a legacy container image lacks `CONNECT /dev/tunnel`. */
  requestGuestHttpFallback?: (
    guestPort: number,
    options: {
      method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
      path: string;
      headers?: Record<string, string>;
      body?: Buffer;
      timeoutMs: number;
      maxResponseBytes: number;
    },
  ) => Promise<GuestHttpResponse>;
}

interface ActiveHostForward {
  hostPort: number;
  guestPort: number;
  server: net.Server;
  sockets: Set<net.Socket>;
}

export class DevPortProxyManager {
  private readonly getLauncherPort: () => number | null;
  private readonly getLauncherAuthHeaders?: () => Record<string, string>;
  private readonly getHubPort: () => number;
  private readonly configFilePath?: string;
  private readonly fetchGuestPortsOverride?: () => Promise<DiscoveredGuestPort[]>;
  private readonly openTunnelOverride?: (
    guestPort: number,
  ) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  private readonly requestGuestJsonFallback?: DevPortProxyManagerOptions['requestGuestJsonFallback'];
  private readonly requestGuestHttpFallback?: DevPortProxyManagerOptions['requestGuestHttpFallback'];

  private readonly aliases = new Map<string, number>();
  private readonly forwards = new Map<number, ActiveHostForward>();
  private cachedPorts: { at: number; ports: DiscoveredGuestPort[] } | null = null;
  private legacyTunnelFallbackUntil = 0;

  constructor(options: DevPortProxyManagerOptions) {
    this.getLauncherPort = options.getLauncherPort;
    this.getLauncherAuthHeaders = options.getLauncherAuthHeaders;
    this.getHubPort = options.getHubPort;
    this.configFilePath = options.configFilePath;
    this.fetchGuestPortsOverride = options.fetchGuestPorts;
    this.openTunnelOverride = options.openTunnel;
    this.requestGuestJsonFallback = options.requestGuestJsonFallback;
    this.requestGuestHttpFallback = options.requestGuestHttpFallback;
    this.loadPersistedAliases();
  }

  private loadPersistedAliases(): void {
    if (!this.configFilePath || !existsSync(this.configFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.configFilePath, 'utf8')) as {
        aliases?: Record<string, unknown>;
      };
      if (raw.aliases && typeof raw.aliases === 'object') {
        for (const [name, port] of Object.entries(raw.aliases)) {
          const cleanName = name.trim().toLowerCase();
          const num = Number(port);
          if (VALID_ALIAS_RE.test(cleanName) && !/^\d+$/.test(cleanName) && isValidDevPort(num)) {
            this.aliases.set(cleanName, num);
          }
        }
      }
    } catch {
      // Ignore malformed persisted file
    }
  }

  private savePersistedAliases(): void {
    if (!this.configFilePath) return;
    try {
      mkdirSync(dirname(this.configFilePath), { recursive: true });
      writeFileSync(
        this.configFilePath,
        `${JSON.stringify({ aliases: Object.fromEntries(this.aliases.entries()) }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Non-fatal
    }
  }

  setAlias(rawName: string, port: number): { ok: boolean; alias?: string; port?: number; error?: string } {
    const name = rawName.trim().toLowerCase();
    if (!VALID_ALIAS_RE.test(name) || /^\d+$/.test(name)) {
      return {
        ok: false,
        error: 'Alias must be 1-32 lowercase alphanumeric/hyphen characters and not purely numeric.',
      };
    }
    if (!isValidDevPort(port)) {
      return { ok: false, error: `Invalid or reserved guest port: ${port}` };
    }
    this.aliases.set(name, port);
    this.savePersistedAliases();
    return { ok: true, alias: name, port };
  }

  removeAlias(rawName: string): boolean {
    const deleted = this.aliases.delete(rawName.trim().toLowerCase());
    if (deleted) this.savePersistedAliases();
    return deleted;
  }

  listAliases(): Record<string, number> {
    return Object.fromEntries(this.aliases.entries());
  }

  async discoverPorts(forceFresh = false): Promise<DiscoveredGuestPort[]> {
    const now = Date.now();
    if (!forceFresh && this.cachedPorts && now - this.cachedPorts.at < 2_000) {
      return this.cachedPorts.ports;
    }
    let ports: DiscoveredGuestPort[] = [];
    if (this.fetchGuestPortsOverride) {
      ports = await this.fetchGuestPortsOverride();
    } else {
      const launcherPort = this.getLauncherPort();
      if (!launcherPort) return [];
      try {
        const res = await fetch(`http://127.0.0.1:${launcherPort}/dev/ports`, {
          headers: this.getLauncherAuthHeaders?.(),
          signal: AbortSignal.timeout(3_000),
        });
        if (res.ok) {
          const body = (await res.json()) as { ok?: boolean; ports?: DiscoveredGuestPort[] };
          if (body.ok && Array.isArray(body.ports)) {
            ports = body.ports;
          }
        }
      } catch {
        ports = [];
      }
    }
    this.cachedPorts = { at: now, ports };
    return ports;
  }

  async listSharedPorts(): Promise<SharedDevPortEntry[]> {
    const hubPort = this.getHubPort();
    const discovered = await this.discoverPorts(true);
    const reverseAliases = new Map<number, string>();
    for (const [name, p] of this.aliases.entries()) {
      reverseAliases.set(p, name);
    }
    const forwardByGuest = new Map<number, number>();
    for (const fwd of this.forwards.values()) {
      forwardByGuest.set(fwd.guestPort, fwd.hostPort);
    }

    return discovered.map((entry) => {
      const alias = reverseAliases.get(entry.port) ?? entry.suggestedName ?? `app-${entry.port}`;
      const hostForwardPort = forwardByGuest.get(entry.port) ?? null;
      return {
        ...entry,
        alias,
        portlessUrl: `http://${alias}.hi0.localhost:${hubPort}`,
        portUrl: `http://${entry.port}.hi0.localhost:${hubPort}`,
        hostForwardPort,
        hostForwardUrl: hostForwardPort ? `http://127.0.0.1:${hostForwardPort}` : null,
      };
    });
  }

  private isAllowedPortlessOrigin(originHeader: string | undefined, expectedHost: string | undefined): boolean {
    if (!originHeader) return true;
    if (originHeader === 'null') return false;
    try {
      const parsedOrigin = new URL(originHeader);
      if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return false;
      const originPort = parsedOrigin.port
        ? Number(parsedOrigin.port)
        : parsedOrigin.protocol === 'https:'
          ? 443
          : 80;
      const hubPort = this.getHubPort();
      if (!Number.isInteger(originPort) || (hubPort > 0 && originPort !== hubPort)) {
        return false;
      }
      const originHost = parsedOrigin.hostname.toLowerCase();
      if (expectedHost) {
        const expectedHostname = expectedHost.split(':')[0].toLowerCase();
        if (originHost === expectedHostname) return true;
      }
      return originHost.endsWith('.hi0.localhost') || originHost === 'localhost' || originHost === '127.0.0.1';
    } catch {
      return false;
    }
  }

  async resolvePortForHost(parsed: ParsedPortlessHost): Promise<number | null> {
    if (parsed.directPort !== null) {
      if (!isValidDevPort(parsed.directPort)) return null;
      // Only allow proxying to explicitly aliased or actively discovered guest dev ports
      for (const aliasedPort of this.aliases.values()) {
        if (aliasedPort === parsed.directPort) return parsed.directPort;
      }
      const ports = await this.discoverPorts(false);
      if (ports.some((p) => p.port === parsed.directPort)) return parsed.directPort;
      const fresh = await this.discoverPorts(true);
      if (fresh.some((p) => p.port === parsed.directPort)) return parsed.directPort;
      return null;
    }
    const explicit = this.aliases.get(parsed.label);
    if (explicit !== undefined) return isValidDevPort(explicit) ? explicit : null;
    const ports = await this.discoverPorts(false);
    const bySuggested = ports.find((p) => p.suggestedName === parsed.label);
    if (bySuggested && isValidDevPort(bySuggested.port)) return bySuggested.port;
    // Retry once fresh in case a server just started
    const fresh = await this.discoverPorts(true);
    const found = fresh.find((p) => p.suggestedName === parsed.label)?.port ?? null;
    return found && isValidDevPort(found) ? found : null;
  }

  async openTunnel(guestPort: number): Promise<{ socket: net.Socket; initialData: Buffer }> {
    if (this.openTunnelOverride) {
      return await this.openTunnelOverride(guestPort);
    }
    const launcherPort = this.getLauncherPort();
    if (!launcherPort) {
      throw new Error('Hi0 guest runtime is not running');
    }
    return await openGuestTcpTunnel(launcherPort, guestPort, 5_000, this.getLauncherAuthHeaders?.());
  }

  /**
   * Proxy an incoming HTTP request targeting `<name|port>.hi0.localhost:<hubPort>`
   * directly into the guest dev server over the loopback CONNECT tunnel.
   */
  async handlePortlessHttp(
    req: IncomingMessage,
    res: ServerResponse,
    parsed: ParsedPortlessHost,
  ): Promise<void> {
    if (!this.isAllowedPortlessOrigin(req.headers.origin, req.headers.host)) {
      const body = JSON.stringify({ ok: false, error: 'Forbidden origin for Hi0 dev port proxy' });
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }
    // Pause incoming request stream while async port lookup & CONNECT tunnel setup runs
    // so POST/PUT body chunks or GET end events are never lost before piping into proxyReq.
    req.pause();
    const guestPort = await this.resolvePortForHost(parsed);
    if (req.destroyed || res.destroyed) {
      req.resume();
      return;
    }
    if (!guestPort) {
      req.resume();
      const body = JSON.stringify({
        ok: false,
        error: `No active Hi0 dev server matched "${parsed.label}.hi0.localhost".`,
        hint: 'Check GET /api/dev-ports or use <port>.hi0.localhost directly.',
      });
      res.writeHead(404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      });
      res.end(body);
      return;
    }

    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.openTunnel(guestPort);
    } catch (err) {
      req.resume();
      if (req.destroyed || res.destroyed) {
        return;
      }
      const body = JSON.stringify({
        ok: false,
        error: `Cannot reach Hi0 dev server on port ${guestPort}: ${(err as Error).message}`,
      });
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      });
      res.end(body);
      return;
    }

    if (req.destroyed || res.destroyed) {
      tunnel.socket.destroy();
      req.resume();
      return;
    }

    const upstream = tunnel.socket;
    if (tunnel.initialData.length > 0) {
      upstream.unshift(tunnel.initialData);
    }

    const fwdHeaders: http.OutgoingHttpHeaders = {};
    const origHost = req.headers.host ?? '';
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const low = k.toLowerCase();
      if (low === 'host' || low === 'connection' || low === 'keep-alive' || low === 'proxy-connection') {
        continue;
      }
      fwdHeaders[k] = v;
    }
    fwdHeaders.host = `localhost:${guestPort}`;
    fwdHeaders.connection = 'close';
    if (!fwdHeaders['x-forwarded-host'] && origHost) {
      fwdHeaders['x-forwarded-host'] = origHost;
      fwdHeaders['x-forwarded-proto'] = 'http';
    }

    await new Promise<void>((resolveProxy) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolveProxy();
      };

      const proxyReq = http.request(
        {
          host: 'localhost',
          port: guestPort,
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          headers: fwdHeaders,
          agent: false,
          createConnection: () => upstream,
        },
        (proxyRes) => {
          const outHeaders: http.OutgoingHttpHeaders = {};
          const raw = proxyRes.rawHeaders;
          for (let i = 0; i < raw.length; i += 2) {
            const key = raw[i];
            const val = raw[i + 1] ?? '';
            const low = key.toLowerCase();
            if (low === 'connection' || low === 'keep-alive' || low === 'proxy-connection') {
              continue;
            }
            const existing = outHeaders[key];
            if (existing === undefined) {
              outHeaders[key] = val;
            } else if (Array.isArray(existing)) {
              existing.push(val);
            } else {
              outHeaders[key] = [String(existing), val];
            }
          }
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, outHeaders);
          proxyRes.pipe(res);
          proxyRes.on('end', () => {
            upstream.destroy();
            done();
          });
          proxyRes.on('error', () => {
            if (!res.writableEnded) res.end();
            upstream.destroy();
            done();
          });
        },
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          const body = JSON.stringify({
            ok: false,
            error: `Upstream dev server error on port ${guestPort}: ${err.message}`,
          });
          res.writeHead(502, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
        } else if (!res.writableEnded) {
          res.end();
        }
        upstream.destroy();
        done();
      });

      res.on('close', () => {
        if (!res.writableEnded) {
          proxyReq.destroy();
          upstream.destroy();
        }
        done();
      });

      if (req.method === 'GET' || req.method === 'HEAD' || req.readableEnded) {
        req.resume();
        proxyReq.end();
      } else {
        req.pipe(proxyReq);
        req.resume();
      }
    });
  }

  /**
   * Proxy an incoming WebSocket / HTTP Upgrade request (e.g. Vite HMR)
   * targeting `<name|port>.hi0.localhost:<hubPort>`.
   */
  async handlePortlessUpgrade(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    parsed: ParsedPortlessHost,
  ): Promise<void> {
    if (!this.isAllowedPortlessOrigin(req.headers.origin, req.headers.host)) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }
    const guestPort = await this.resolvePortForHost(parsed);
    if (clientSocket.destroyed) return;
    if (!guestPort) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.openTunnel(guestPort);
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      }
      return;
    }
    if (clientSocket.destroyed) {
      tunnel.socket.destroy();
      return;
    }

    const upstream = tunnel.socket;
    upstream.write(buildForwardedRawHeaders(req, guestPort, true));
    if (head && head.length > 0) {
      upstream.write(head);
    }
    if (tunnel.initialData.length > 0) {
      clientSocket.write(tunnel.initialData);
    }
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
    clientSocket.resume();
    upstream.resume();

    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.on('close', () => upstream.destroy());
  }

  /**
   * Bind a local host loopback port (`127.0.0.1:<hostPort>`) forwarding raw TCP traffic
   * into `<guestPort>` inside the Hi0 container (so `localhost:5173` or `psql -p 5432` works directly on host).
   */
  async startHostForward(
    guestPort: number,
    requestedHostPort?: number,
  ): Promise<{ ok: boolean; hostPort?: number; guestPort?: number; url?: string; error?: string }> {
    if (!isValidDevPort(guestPort)) {
      return { ok: false, error: `Invalid or reserved guest port: ${guestPort}` };
    }
    const desiredHostPort = requestedHostPort ?? guestPort;
    const hubPort = this.getHubPort();
    if (
      !Number.isInteger(desiredHostPort) ||
      (desiredHostPort !== 0 && (desiredHostPort < 1024 || desiredHostPort > 65535)) ||
      (desiredHostPort !== 0 && hubPort > 0 && desiredHostPort === hubPort) ||
      desiredHostPort === 48080 ||
      desiredHostPort === 48081 ||
      (desiredHostPort >= 9222 && desiredHostPort <= 9299)
    ) {
      return { ok: false, error: `Invalid or reserved hostPort: ${String(desiredHostPort)}` };
    }
    const existing = this.forwards.get(desiredHostPort);
    if (existing) {
      if (existing.guestPort === guestPort) {
        return {
          ok: true,
          hostPort: existing.hostPort,
          guestPort,
          url: `http://127.0.0.1:${existing.hostPort}`,
        };
      }
      return {
        ok: false,
        error: `Host port ${desiredHostPort} is already forwarded to guest port ${existing.guestPort}.`,
      };
    }

    const sockets = new Set<net.Socket>();
    const server = net.createServer((clientSock) => {
      sockets.add(clientSock);
      clientSock.once('close', () => sockets.delete(clientSock));
      void this.openTunnel(guestPort)
        .then(({ socket: upstream, initialData }) => {
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          if (initialData.length > 0) {
            clientSock.write(initialData);
          }
          upstream.pipe(clientSock);
          clientSock.pipe(upstream);
          upstream.on('error', () => clientSock.destroy());
          clientSock.on('error', () => upstream.destroy());
          upstream.on('close', () => clientSock.destroy());
          clientSock.on('close', () => upstream.destroy());
        })
        .catch(() => {
          clientSock.destroy();
        });
    });

    try {
      const boundPort = await new Promise<number>((resolveBind, rejectBind) => {
        server.once('error', rejectBind);
        server.listen(desiredHostPort, '127.0.0.1', () => {
          server.removeListener('error', rejectBind);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            rejectBind(new Error('Failed to obtain bound TCP port'));
            return;
          }
          resolveBind(addr.port);
        });
      });
      this.forwards.set(boundPort, { hostPort: boundPort, guestPort, server, sockets });
      return {
        ok: true,
        hostPort: boundPort,
        guestPort,
        url: `http://127.0.0.1:${boundPort}`,
      };
    } catch (err) {
      try {
        server.close();
      } catch {
        // Ignore close error
      }
      return { ok: false, error: (err as Error).message };
    }
  }

  async stopHostForward(hostPort: number): Promise<boolean> {
    const entry = this.forwards.get(hostPort);
    if (!entry) return false;
    this.forwards.delete(hostPort);
    for (const sock of entry.sockets) {
      sock.destroy();
    }
    entry.sockets.clear();
    await new Promise<void>((resolve) => entry.server.close(() => resolve()));
    return true;
  }

  listHostForwards(): Array<{ hostPort: number; guestPort: number; url: string }> {
    return Array.from(this.forwards.values()).map((f) => ({
      hostPort: f.hostPort,
      guestPort: f.guestPort,
      url: `http://127.0.0.1:${f.hostPort}`,
    }));
  }

  /**
   * Resolve a guest port from either an explicit port number or a registered/discovered alias.
   */
  async resolveGuestBackendPort(ref: { port?: number; alias?: string }): Promise<number | null> {
    if (typeof ref.port === 'number' && isValidDevPort(ref.port)) {
      return ref.port;
    }
    if (typeof ref.alias === 'string' && ref.alias.trim()) {
      const clean = ref.alias.trim().toLowerCase();
      if (!VALID_ALIAS_RE.test(clean)) return null;
      return await this.resolvePortForHost({ label: clean, directPort: null });
    }
    return null;
  }

  /**
   * Issue a single bounded JSON HTTP request to a guest container port via the loopback CONNECT tunnel.
   * Used by Hybrid Hi0 App inline MCP cards (`hi0_present` / `/api/mcp-app-proxy/*`) with strict
   * port validation, response size capping, and timeout enforcement.
   */
  async requestGuestJson(
    guestPort: number,
    options: GuestJsonRequestOptions,
  ): Promise<GuestJsonResponse> {
    if (!isValidDevPort(guestPort)) {
      return { ok: false, status: 400, error: `Invalid or reserved guest port: ${guestPort}` };
    }
    const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 12_000));
    const maxBytes = Math.max(1024, Math.min(4 * 1024 * 1024, options.maxResponseBytes ?? 2 * 1024 * 1024));
    if (this.requestGuestJsonFallback && Date.now() < this.legacyTunnelFallbackUntil) {
      return await this.requestGuestJsonFallback(guestPort, {
        method: options.method,
        path: options.path,
        body: options.body,
        timeoutMs,
        maxResponseBytes: maxBytes,
      });
    }
    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.openTunnel(guestPort);
    } catch (err) {
      if (this.requestGuestJsonFallback && isLegacyTunnelUnsupportedError(err)) {
        this.legacyTunnelFallbackUntil = Date.now() + 30_000;
        return await this.requestGuestJsonFallback(guestPort, {
          method: options.method,
          path: options.path,
          body: options.body,
          timeoutMs,
          maxResponseBytes: maxBytes,
        });
      }
      return { ok: false, status: 502, error: (err as Error).message };
    }

    const payload =
      options.method === 'POST' && options.body !== undefined
        ? Buffer.from(JSON.stringify(options.body), 'utf8')
        : null;

    return await new Promise((resolvePromise) => {
      let settled = false;
      const done = (result: { ok: boolean; status: number; data?: unknown; text?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          tunnel.socket.destroy();
        } catch {
          // Ignore destroy error
        }
        resolvePromise(result);
      };

      const timer = setTimeout(() => {
        done({ ok: false, status: 504, error: `Guest backend timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();

      const headers: Record<string, string | number> = {
        Host: `127.0.0.1:${guestPort}`,
        Accept: 'application/json',
        Connection: 'close',
      };
      if (payload) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = payload.length;
      }

      const req = http.request(
        {
          method: options.method,
          path: options.path,
          headers,
          createConnection: () => {
            if (tunnel.initialData.length > 0) {
              tunnel.socket.unshift(tunnel.initialData);
            }
            return tunnel.socket;
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              res.destroy();
              done({ ok: false, status: 502, error: 'Guest backend response exceeded size limit' });
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 502;
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            if (text.trim()) {
              try {
                parsed = JSON.parse(text);
              } catch {
                parsed = undefined;
              }
            }
            done({
              ok: status >= 200 && status < 300,
              status,
              ...(parsed !== undefined ? { data: parsed } : { text }),
            });
          });
          res.on('error', (err) => {
            done({ ok: false, status: 502, error: err.message });
          });
        },
      );

      req.on('error', (err) => {
        done({ ok: false, status: 502, error: err.message });
      });
      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  /**
   * Issue a single bounded raw HTTP request (HTML/CSS/JS/binary/JSON) to a guest container port.
   * Powers the open Hybrid App iframe reverse proxy (`/api/mcp-app-proxy/frame/<token>/*`)
   * with automatic legacy container fallback when `CONNECT /dev/tunnel` is unavailable.
   */
  async requestGuestHttp(
    guestPort: number,
    options: GuestHttpRequestOptions,
  ): Promise<GuestHttpResponse> {
    if (!isValidDevPort(guestPort)) {
      return {
        ok: false,
        status: 400,
        contentType: 'text/plain; charset=utf-8',
        body: Buffer.from(`Invalid or reserved guest port: ${guestPort}`),
        error: `Invalid or reserved guest port: ${guestPort}`,
      };
    }
    const timeoutMs = Math.max(500, Math.min(30_000, options.timeoutMs ?? 15_000));
    const maxBytes = Math.max(1024, Math.min(8 * 1024 * 1024, options.maxResponseBytes ?? 6 * 1024 * 1024));

    if (this.requestGuestHttpFallback && Date.now() < this.legacyTunnelFallbackUntil) {
      return await this.requestGuestHttpFallback(guestPort, {
        method: options.method,
        path: options.path,
        headers: options.headers,
        body: options.body,
        timeoutMs,
        maxResponseBytes: maxBytes,
      });
    }

    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.openTunnel(guestPort);
    } catch (err) {
      if (this.requestGuestHttpFallback && isLegacyTunnelUnsupportedError(err)) {
        this.legacyTunnelFallbackUntil = Date.now() + 30_000;
        return await this.requestGuestHttpFallback(guestPort, {
          method: options.method,
          path: options.path,
          headers: options.headers,
          body: options.body,
          timeoutMs,
          maxResponseBytes: maxBytes,
        });
      }
      const msg = (err as Error).message;
      return {
        ok: false,
        status: 502,
        contentType: 'text/plain; charset=utf-8',
        body: Buffer.from(msg),
        error: msg,
      };
    }

    return await new Promise((resolvePromise) => {
      let settled = false;
      const done = (result: GuestHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          tunnel.socket.destroy();
        } catch {
          // Ignore destroy error
        }
        resolvePromise(result);
      };

      const timer = setTimeout(() => {
        done({
          ok: false,
          status: 504,
          contentType: 'text/plain; charset=utf-8',
          body: Buffer.from(`Guest backend timed out after ${timeoutMs}ms`),
          error: `Guest backend timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      timer.unref?.();

      const headers: Record<string, string | number> = {
        Host: `127.0.0.1:${guestPort}`,
        Connection: 'close',
      };
      if (options.headers) {
        for (const [k, v] of Object.entries(options.headers)) {
          const low = k.toLowerCase();
          if (low === 'host' || low === 'connection' || low === 'content-length' || low === 'accept-encoding') {
            continue;
          }
          headers[k] = v;
        }
      }
      if (options.body && options.body.length > 0 && options.method !== 'GET' && options.method !== 'HEAD') {
        headers['Content-Length'] = options.body.length;
      }

      const req = http.request(
        {
          method: options.method,
          path: options.path,
          headers,
          createConnection: () => {
            if (tunnel.initialData.length > 0) {
              tunnel.socket.unshift(tunnel.initialData);
            }
            return tunnel.socket;
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              res.destroy();
              done({
                ok: false,
                status: 502,
                contentType: 'text/plain; charset=utf-8',
                body: Buffer.from('Guest backend response exceeded size limit'),
                error: 'Guest backend response exceeded size limit',
              });
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            const status = res.statusCode ?? 502;
            const ct =
              typeof res.headers['content-type'] === 'string' && res.headers['content-type'].trim()
                ? res.headers['content-type']
                : 'application/octet-stream';
            const outHeaders: Record<string, string> = {};
            let setCookies: string[] | undefined;
            for (const [hk, hv] of Object.entries(res.headers)) {
              const low = hk.toLowerCase();
              if (typeof hv === 'string') {
                outHeaders[low] = hv;
              } else if (Array.isArray(hv) && hv.length > 0) {
                if (low === 'set-cookie') {
                  setCookies = [...hv];
                  outHeaders[low] = hv.join('; ');
                } else {
                  outHeaders[low] = hv.join(', ');
                }
              }
            }
            done({
              ok: status >= 200 && status < 400,
              status,
              contentType: ct,
              body: Buffer.concat(chunks),
              headers: outHeaders,
              ...(setCookies ? { setCookies } : {}),
            });
          });
          res.on('error', (err) => {
            done({
              ok: false,
              status: 502,
              contentType: 'text/plain; charset=utf-8',
              body: Buffer.from(err.message),
              error: err.message,
            });
          });
        },
      );

      req.on('error', (err) => {
        done({
          ok: false,
          status: 502,
          contentType: 'text/plain; charset=utf-8',
          body: Buffer.from(err.message),
          error: err.message,
        });
      });
      if (options.body && options.body.length > 0 && options.method !== 'GET' && options.method !== 'HEAD') {
        req.write(options.body);
      }
      req.end();
    });
  }

  async close(): Promise<void> {
    const entries = Array.from(this.forwards.values());
    this.forwards.clear();
    await Promise.all(
      entries.map(
        (entry) => {
          for (const sock of entry.sockets) {
            sock.destroy();
          }
          entry.sockets.clear();
          return new Promise<void>((resolve) => entry.server.close(() => resolve()));
        },
      ),
    );
  }
}

export function resolveDevPortsConfigPath(baseDataDir: string): string {
  return join(baseDataDir, 'dev-ports.json');
}
