import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as net from 'node:net';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import {
  attachTunnelHandoffGuard,
  consumeTunnelHandoffError,
  guardProxySocket,
  listenServerSafely,
} from './emitter-lifecycle.js';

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
  /** Parsed HTTP Host port when present (e.g. hubPort), else null. */
  hostPort?: number | null;
}

const PORTLESS_SUFFIX = '.hi0.localhost';
const VALID_ALIAS_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const DEFAULT_PORTLESS_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_MAX_SOCKETS = 16;
const DEFAULT_POOL_MAX_FREE_SOCKETS = 8;
const DEFAULT_POOL_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_MAX_QUEUE_SIZE = 64;

type GuestTunnelPoolErrorCode = 'POOL_QUEUE_FULL' | 'POOL_QUEUE_TIMEOUT';

class GuestTunnelPoolError extends Error {
  readonly code: GuestTunnelPoolErrorCode;

  constructor(code: GuestTunnelPoolErrorCode, message: string) {
    super(message);
    this.name = 'GuestTunnelPoolError';
    this.code = code;
  }
}

export function isValidDevPort(port: number, extraReservedPorts?: Iterable<number>): boolean {
  if (
    !Number.isInteger(port) ||
    port === 48080 ||
    port === 48081 ||
    port === 48082 ||
    (port >= 9222 && port <= 9299) ||
    !(port === 80 || port === 443 || (port >= 1024 && port <= 65535))
  ) {
    return false;
  }
  const envAudioPort = Number((process.env.HI0_AUDIO_PORT ?? '').trim());
  if (Number.isInteger(envAudioPort) && envAudioPort > 0 && port === envAudioPort) {
    return false;
  }
  if (extraReservedPorts) {
    for (const reserved of extraReservedPorts) {
      if (port === reserved) return false;
    }
  }
  return true;
}

/**
 * Parse a Vercel-portless-inspired `<port-or-name>.hi0.localhost[:<hubPort>]` Host header.
 * Returns null for normal Hub requests (`127.0.0.1`, `localhost`, etc.).
 */
export function parsePortlessHost(hostHeader: string | undefined): ParsedPortlessHost | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s@/\\?#]/.test(trimmed) || trimmed.startsWith('[')) return null;
  // Strictly parse optional :port (reject multi-colon / non-numeric / out-of-range ports)
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== lastColon) return null;
  let hostname = trimmed;
  let hostPort: number | null = null;
  if (firstColon >= 0) {
    hostname = trimmed.slice(0, firstColon);
    const portStr = trimmed.slice(firstColon + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const parsedPort = Number(portStr);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return null;
    hostPort = parsedPort;
  }
  if (!hostname.endsWith(PORTLESS_SUFFIX)) return null;
  const label = hostname.slice(0, -PORTLESS_SUFFIX.length);
  if (!label || label.includes('.') || !VALID_ALIAS_RE.test(label)) return null;
  if (/^\d+$/.test(label)) {
    const num = Number(label);
    return { label, directPort: isValidDevPort(num) ? num : null, hostPort };
  }
  return { label, directPort: null, hostPort };
}

/**
 * Open a raw bidirectional TCP tunnel to `127.0.0.1:<guestPort>` inside the Hi0 container
 * via `guest_launcher.py`'s loopback-only `CONNECT /dev/tunnel/<guestPort>` endpoint.
 */
function openGuestTcpTunnel(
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
    sock.setNoDelay(true);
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
      attachTunnelHandoffGuard(sock);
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
      // Attach the temporary handoff error guard BEFORE removing onError so
      // sock never has zero error listeners across promise resolution.
      attachTunnelHandoffGuard(sock);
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

export interface DevPortProxyManagerOptions {
  getLauncherPort: () => number | null;
  getLauncherAuthHeaders?: () => Record<string, string>;
  getReservedPorts?: () => Iterable<number>;
  getHubPort: () => number;
  configFilePath?: string;
  /** Optional timeout in ms for proxied portless HTTP requests (default 30000ms). */
  httpRequestTimeoutMs?: number;
  /** Optional max concurrent pooled HTTP/1.1 CONNECT tunnels per guest port (default 16). */
  poolMaxSockets?: number;
  /** Optional max idle pooled HTTP/1.1 CONNECT tunnels per guest port (default 8). */
  poolMaxFreeSockets?: number;
  /** Optional idle timeout in ms for pooled tunnels and per-port agents (default 30000ms). */
  poolIdleTimeoutMs?: number;
  /** Optional max queued requests waiting for a pooled tunnel per guest port (default 64). */
  poolMaxQueueSize?: number;
  /** Optional max wait time in ms for queued requests waiting for a pooled tunnel (default httpRequestTimeoutMs). */
  poolQueueTimeoutMs?: number;
  /** Optional override for unit tests. */
  fetchGuestPorts?: () => Promise<DiscoveredGuestPort[]>;
  /** Optional tunnel opener override for unit tests. */
  openTunnel?: (guestPort: number, timeoutMs?: number) => Promise<{ socket: net.Socket; initialData: Buffer }>;
}

interface ActiveHostForward {
  hostPort: number;
  guestPort: number;
  server: net.Server;
  sockets: Set<net.Socket>;
}

interface QueuedAgentRequest {
  req: http.ClientRequest;
  options: http.RequestOptions;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

interface GuestTunnelAgentOptions extends http.AgentOptions {
  maxQueueSize: number;
  queueTimeoutMs: number;
}

/**
 * Bounded per-guest-port HTTP/1.1 keep-alive Agent backed by persistent CONNECT tunnels.
 * Enforces `maxSockets` even while async CONNECT handshakes are in flight.
 */
class GuestTunnelAgent extends http.Agent {
  private readonly guestPort: number;
  private readonly openTunnelFn: (
    guestPort: number,
  ) => Promise<{ socket: net.Socket; initialData: Buffer }>;
  private readonly maxQueueSize: number;
  private readonly queueTimeoutMs: number;
  private pendingDials = 0;
  private readonly waitQueue: QueuedAgentRequest[] = [];
  private isDestroyed = false;

  constructor(
    guestPort: number,
    openTunnelFn: (guestPort: number) => Promise<{ socket: net.Socket; initialData: Buffer }>,
    options: GuestTunnelAgentOptions,
  ) {
    super(options);
    this.guestPort = guestPort;
    this.openTunnelFn = openTunnelFn;
    this.maxQueueSize = options.maxQueueSize;
    this.queueTimeoutMs = options.queueTimeoutMs;
    this.on('free', () => {
      queueMicrotask(() => this.drainWaitQueue());
    });
  }

  private countSockets(dict: NodeJS.ReadOnlyDict<net.Socket[]>): number {
    let count = 0;
    for (const arr of Object.values(dict)) {
      if (!arr) continue;
      for (const s of arr) {
        if (!s.destroyed) count += 1;
      }
    }
    return count;
  }

  private hasUsableFreeSocket(): boolean {
    for (const arr of Object.values(this.freeSockets)) {
      if (arr && arr.some((s) => !s.destroyed)) return true;
    }
    return false;
  }

  private removeQueuedEntry(entry: QueuedAgentRequest): boolean {
    const idx = this.waitQueue.indexOf(entry);
    if (idx === -1) return false;
    this.waitQueue.splice(idx, 1);
    return true;
  }

  private destroyQueuedRequest(req: http.ClientRequest, err: Error): void {
    if (req.destroyed) return;
    const hadSocket = Boolean(req.socket);
    req.destroy(err);
    if (!hadSocket) {
      queueMicrotask(() => {
        if (req.listenerCount('error') > 0) {
          req.emit('error', err);
        }
        req.emit('close');
      });
    }
  }

  // Node's internal http.Agent calls addRequest(req, options) when scheduling a request.
  addRequest(req: http.ClientRequest, options: http.RequestOptions): void {
    if (this.isDestroyed) {
      this.destroyQueuedRequest(req, new Error('Dev port proxy pool closed'));
      return;
    }
    if (req.destroyed) {
      return;
    }
    if (!this.hasUsableFreeSocket()) {
      const total =
        this.countSockets(this.sockets) +
        this.countSockets(this.freeSockets) +
        this.pendingDials;
      if (total >= this.maxSockets) {
        if (this.waitQueue.length >= this.maxQueueSize) {
          this.destroyQueuedRequest(
            req,
            new GuestTunnelPoolError(
              'POOL_QUEUE_FULL',
              `Dev port proxy tunnel queue is full for port ${this.guestPort} (max ${this.maxQueueSize})`,
            ),
          );
          return;
        }
        let cleaned = false;
        const onReqClose = () => {
          entry.cleanup();
          this.removeQueuedEntry(entry);
        };
        const timer = setTimeout(() => {
          entry.cleanup();
          this.removeQueuedEntry(entry);
          this.destroyQueuedRequest(
            req,
            new GuestTunnelPoolError(
              'POOL_QUEUE_TIMEOUT',
              `Timed out waiting for pooled tunnel to guest port ${this.guestPort} after ${this.queueTimeoutMs}ms`,
            ),
          );
        }, this.queueTimeoutMs);
        timer.unref?.();
        const entry: QueuedAgentRequest = {
          req,
          options,
          timer,
          cleanup: () => {
            if (cleaned) return;
            cleaned = true;
            clearTimeout(timer);
            req.removeListener('close', onReqClose);
          },
        };
        req.on('close', onReqClose);
        this.waitQueue.push(entry);
        return;
      }
    }
    (
      http.Agent.prototype as unknown as {
        addRequest(r: http.ClientRequest, o: http.RequestOptions): void;
      }
    ).addRequest.call(this, req, options);
  }

  private drainWaitQueue(): void {
    if (this.isDestroyed) return;
    while (this.waitQueue.length > 0) {
      const head = this.waitQueue[0];
      if (!head || head.req.destroyed) {
        this.waitQueue.shift();
        head?.cleanup();
        continue;
      }
      const total =
        this.countSockets(this.sockets) +
        this.countSockets(this.freeSockets) +
        this.pendingDials;
      if (!this.hasUsableFreeSocket() && total >= this.maxSockets) {
        break;
      }
      this.waitQueue.shift();
      head.cleanup();
      (
        http.Agent.prototype as unknown as {
          addRequest(r: http.ClientRequest, o: http.RequestOptions): void;
        }
      ).addRequest.call(this, head.req, head.options);
    }
  }

  override createConnection(
    _options: http.ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const cb = callback;
    if (!cb) return undefined;
    if (this.isDestroyed) {
      queueMicrotask(() => cb(new Error('Dev port proxy pool closed'), undefined as unknown as Duplex));
      return undefined;
    }
    this.pendingDials += 1;
    void this.openTunnelFn(this.guestPort)
      .then(({ socket, initialData }) => {
        this.pendingDials = Math.max(0, this.pendingDials - 1);
        const handoffErr = consumeTunnelHandoffError(socket);
        if (handoffErr) {
          if (!socket.destroyed) socket.destroy();
          cb(handoffErr, undefined as unknown as Duplex);
          queueMicrotask(() => this.drainWaitQueue());
          return;
        }
        if (this.isDestroyed) {
          socket.destroy();
          cb(new Error('Dev port proxy pool closed'), undefined as unknown as Duplex);
          return;
        }
        if (typeof socket.setNoDelay === 'function') {
          socket.setNoDelay(true);
        }
        if (initialData.length > 0) {
          socket.unshift(initialData);
        }
        socket.once('close', () => {
          queueMicrotask(() => this.drainWaitQueue());
        });
        cb(null, socket);
        queueMicrotask(() => this.drainWaitQueue());
      })
      .catch((err: unknown) => {
        this.pendingDials = Math.max(0, this.pendingDials - 1);
        const error = err instanceof Error ? err : new Error(String(err));
        cb(error, undefined as unknown as Duplex);
        queueMicrotask(() => this.drainWaitQueue());
      });
    return undefined;
  }

  evictFreeSockets(): void {
    for (const arr of Object.values(this.freeSockets)) {
      if (!arr) continue;
      for (const sock of arr.slice()) {
        sock.destroy();
      }
    }
  }

  override destroy(): void {
    this.isDestroyed = true;
    const queued = this.waitQueue.splice(0);
    for (const entry of queued) {
      entry.cleanup();
      this.destroyQueuedRequest(entry.req, new Error('Dev port proxy pool closed'));
    }
    super.destroy();
  }
}

interface PortAgentEntry {
  agent: GuestTunnelAgent;
  activeRequests: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  destroyed: boolean;
}

export class DevPortProxyManager {
  private readonly getLauncherPort: () => number | null;
  private readonly getLauncherAuthHeaders?: () => Record<string, string>;
  private readonly getReservedPorts?: () => Iterable<number>;
  private readonly getHubPort: () => number;
  private readonly configFilePath?: string;
  private readonly httpRequestTimeoutMs: number;
  private readonly poolMaxSockets: number;
  private readonly poolMaxFreeSockets: number;
  private readonly poolIdleTimeoutMs: number;
  private readonly poolMaxQueueSize: number;
  private readonly poolQueueTimeoutMs: number;
  private readonly fetchGuestPortsOverride?: () => Promise<DiscoveredGuestPort[]>;
  private readonly openTunnelOverride?: (
    guestPort: number,
    timeoutMs?: number,
  ) => Promise<{ socket: net.Socket; initialData: Buffer }>;

  private readonly aliases = new Map<string, number>();
  private readonly forwards = new Map<number, ActiveHostForward>();
  private readonly oauthCallbacks = new Map<number, number>();
  private readonly portAgents = new Map<number, PortAgentEntry>();
  private lastPoolLauncherPort: number | null | undefined = undefined;
  private cachedPorts: { at: number; ports: DiscoveredGuestPort[] } | null = null;
  private pendingDiscovery: Promise<DiscoveredGuestPort[]> | null = null;
  private discoveryGeneration = 0;
  private lastDiscoveryLauncherPort: number | null | undefined = undefined;

  constructor(options: DevPortProxyManagerOptions) {
    this.getLauncherPort = options.getLauncherPort;
    this.getLauncherAuthHeaders = options.getLauncherAuthHeaders;
    this.getReservedPorts = options.getReservedPorts;
    this.getHubPort = options.getHubPort;
    this.configFilePath = options.configFilePath;
    this.httpRequestTimeoutMs =
      typeof options.httpRequestTimeoutMs === 'number' &&
      Number.isFinite(options.httpRequestTimeoutMs) &&
      options.httpRequestTimeoutMs > 0
        ? Math.round(options.httpRequestTimeoutMs)
        : DEFAULT_PORTLESS_HTTP_TIMEOUT_MS;
    this.poolMaxSockets =
      typeof options.poolMaxSockets === 'number' &&
      Number.isFinite(options.poolMaxSockets) &&
      options.poolMaxSockets >= 1
        ? Math.floor(options.poolMaxSockets)
        : DEFAULT_POOL_MAX_SOCKETS;
    const rawMaxFree =
      typeof options.poolMaxFreeSockets === 'number' &&
      Number.isFinite(options.poolMaxFreeSockets) &&
      options.poolMaxFreeSockets >= 0
        ? Math.floor(options.poolMaxFreeSockets)
        : DEFAULT_POOL_MAX_FREE_SOCKETS;
    this.poolMaxFreeSockets = Math.min(this.poolMaxSockets, rawMaxFree);
    this.poolIdleTimeoutMs =
      typeof options.poolIdleTimeoutMs === 'number' &&
      Number.isFinite(options.poolIdleTimeoutMs) &&
      options.poolIdleTimeoutMs > 0
        ? Math.round(options.poolIdleTimeoutMs)
        : DEFAULT_POOL_IDLE_TIMEOUT_MS;
    this.poolMaxQueueSize =
      typeof options.poolMaxQueueSize === 'number' &&
      Number.isFinite(options.poolMaxQueueSize) &&
      options.poolMaxQueueSize >= 0
        ? Math.floor(options.poolMaxQueueSize)
        : DEFAULT_POOL_MAX_QUEUE_SIZE;
    this.poolQueueTimeoutMs =
      typeof options.poolQueueTimeoutMs === 'number' &&
      Number.isFinite(options.poolQueueTimeoutMs) &&
      options.poolQueueTimeoutMs > 0
        ? Math.round(options.poolQueueTimeoutMs)
        : this.httpRequestTimeoutMs;
    this.fetchGuestPortsOverride = options.fetchGuestPorts;
    this.openTunnelOverride = options.openTunnel;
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
          if (
            VALID_ALIAS_RE.test(cleanName) &&
            !/^\d+$/.test(cleanName) &&
            this.isAllowedPort(num)
          ) {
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

  private isAllowedPort(port: number): boolean {
    return isValidDevPort(port, this.getReservedPorts?.());
  }

  setAlias(rawName: string, port: number): { ok: boolean; alias?: string; port?: number; error?: string } {
    const name = rawName.trim().toLowerCase();
    if (!VALID_ALIAS_RE.test(name) || /^\d+$/.test(name)) {
      return {
        ok: false,
        error: 'Alias must be 1-32 lowercase alphanumeric/hyphen characters and not purely numeric.',
      };
    }
    if (!this.isAllowedPort(port)) {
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

  private pruneExpiredOAuthCallbacks(now = Date.now()): void {
    for (const [port, expiresAt] of this.oauthCallbacks.entries()) {
      if (expiresAt <= now) {
        this.oauthCallbacks.delete(port);
      }
    }
  }

  /**
   * Temporarily allow Host GPU Browser OAuth redirects targeting `http://localhost:<guestPort>/*`
   * to be tunneled strictly into the isolated guest container's `127.0.0.1:<guestPort>` via
   * DevPortProxy (never dialing host loopback services). Expires automatically after `ttlMs`.
   */
  allowOAuthCallback(
    guestPort: number,
    ttlMs = 5 * 60_000,
  ): {
    ok: boolean;
    port?: number;
    expiresAt?: number;
    ttlSeconds?: number;
    callbackOrigin?: string;
    error?: string;
  } {
    const hubPort = this.getHubPort();
    if (
      !Number.isInteger(guestPort) ||
      guestPort < 1024 ||
      !this.isAllowedPort(guestPort) ||
      (hubPort > 0 && guestPort === hubPort)
    ) {
      return {
        ok: false,
        error: `Invalid or reserved guest OAuth callback port: ${String(guestPort)}`,
      };
    }
    const now = Date.now();
    this.pruneExpiredOAuthCallbacks(now);
    const clampedTtlMs = Math.max(
      10_000,
      Math.min(15 * 60_000, Number.isFinite(ttlMs) ? Math.round(ttlMs) : 5 * 60_000),
    );
    if (!this.oauthCallbacks.has(guestPort) && this.oauthCallbacks.size >= 16) {
      const oldestKey = this.oauthCallbacks.keys().next().value;
      if (typeof oldestKey === 'number') {
        this.oauthCallbacks.delete(oldestKey);
      }
    }
    const expiresAt = now + clampedTtlMs;
    this.oauthCallbacks.set(guestPort, expiresAt);
    return {
      ok: true,
      port: guestPort,
      expiresAt,
      ttlSeconds: Math.round(clampedTtlMs / 1000),
      callbackOrigin: `http://localhost:${guestPort}`,
    };
  }

  revokeOAuthCallback(guestPort: number): boolean {
    return this.oauthCallbacks.delete(guestPort);
  }

  hasActiveOAuthCallback(guestPort: number, now = Date.now()): boolean {
    const expiresAt = this.oauthCallbacks.get(guestPort);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.oauthCallbacks.delete(guestPort);
      return false;
    }
    return true;
  }

  listOAuthCallbacks(now = Date.now()): Array<{ port: number; expiresAt: number }> {
    this.pruneExpiredOAuthCallbacks(now);
    return Array.from(this.oauthCallbacks.entries()).map(([port, expiresAt]) => ({
      port,
      expiresAt,
    }));
  }

  private syncDiscoveryLauncherPort(): number | null {
    const currentLauncherPort = this.getLauncherPort();
    if (
      this.lastDiscoveryLauncherPort !== undefined &&
      this.lastDiscoveryLauncherPort !== currentLauncherPort
    ) {
      this.cachedPorts = null;
      this.pendingDiscovery = null;
      this.discoveryGeneration += 1;
    }
    this.lastDiscoveryLauncherPort = currentLauncherPort;
    return currentLauncherPort;
  }

  private async discoverPortsWithMeta(
    forceFresh = false,
  ): Promise<{ ports: DiscoveredGuestPort[]; fromCache: boolean }> {
    const startLauncherPort = this.syncDiscoveryLauncherPort();
    const now = Date.now();
    if (!forceFresh && this.cachedPorts && now - this.cachedPorts.at < 2_000) {
      return { ports: this.cachedPorts.ports, fromCache: true };
    }
    if (this.pendingDiscovery) {
      return { ports: await this.pendingDiscovery, fromCache: false };
    }
    if (!this.fetchGuestPortsOverride && !startLauncherPort) {
      return { ports: [], fromCache: false };
    }

    const generation = this.discoveryGeneration;
    const job = (async (): Promise<DiscoveredGuestPort[]> => {
      let ports: DiscoveredGuestPort[] = [];
      if (this.fetchGuestPortsOverride) {
        ports = await this.fetchGuestPortsOverride();
      } else {
        try {
          const res = await fetch(`http://127.0.0.1:${startLauncherPort}/dev/ports`, {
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
      const completedAt = Date.now();
      if (
        this.discoveryGeneration === generation &&
        this.getLauncherPort() === startLauncherPort
      ) {
        this.cachedPorts = { at: completedAt, ports };
      }
      return ports;
    })();

    this.pendingDiscovery = job;
    try {
      return { ports: await job, fromCache: false };
    } finally {
      if (this.pendingDiscovery === job) {
        this.pendingDiscovery = null;
      }
    }
  }

  async discoverPorts(forceFresh = false): Promise<DiscoveredGuestPort[]> {
    const { ports } = await this.discoverPortsWithMeta(forceFresh);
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

  private isAllowedPortlessOrigin(originHeader: string | undefined, _expectedHost: string | undefined): boolean {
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
      // Explicit loopback / `.hi0.localhost` allowlist ONLY — never trust `Origin == Host`
      // (defeats DNS rebinding attacks such as CVE-2026-160695).
      const originHost = parsedOrigin.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (originHost === 'localhost' || originHost === '127.0.0.1' || originHost === '::1') {
        return true;
      }
      if (originHost.endsWith(PORTLESS_SUFFIX)) {
        const label = originHost.slice(0, -PORTLESS_SUFFIX.length);
        return Boolean(label) && !label.includes('.') && VALID_ALIAS_RE.test(label);
      }
      return false;
    } catch {
      return false;
    }
  }

  async resolvePortForHost(parsed: ParsedPortlessHost): Promise<number | null> {
    if (parsed.directPort !== null) {
      if (!this.isAllowedPort(parsed.directPort)) return null;
      if (this.hasActiveOAuthCallback(parsed.directPort)) return parsed.directPort;
      // Only allow proxying to explicitly aliased or actively discovered guest dev ports
      for (const aliasedPort of this.aliases.values()) {
        if (aliasedPort === parsed.directPort) return parsed.directPort;
      }
      const initial = await this.discoverPortsWithMeta(false);
      if (initial.ports.some((p) => p.port === parsed.directPort)) return parsed.directPort;
      if (initial.fromCache) {
        const fresh = await this.discoverPorts(true);
        if (fresh.some((p) => p.port === parsed.directPort)) return parsed.directPort;
      }
      return null;
    }
    const explicit = this.aliases.get(parsed.label);
    if (explicit !== undefined) return this.isAllowedPort(explicit) ? explicit : null;
    const initial = await this.discoverPortsWithMeta(false);
    const bySuggested = initial.ports.find(
      (p) => p.suggestedName?.trim().toLowerCase() === parsed.label,
    );
    if (bySuggested && this.isAllowedPort(bySuggested.port)) return bySuggested.port;
    if (initial.fromCache) {
      // Retry once fresh in case a server just started
      const fresh = await this.discoverPorts(true);
      const found =
        fresh.find((p) => p.suggestedName?.trim().toLowerCase() === parsed.label)?.port ?? null;
      return found && this.isAllowedPort(found) ? found : null;
    }
    return null;
  }

  async openTunnel(
    guestPort: number,
    timeoutMs?: number,
  ): Promise<{ socket: net.Socket; initialData: Buffer }> {
    if (this.openTunnelOverride) {
      return await this.openTunnelOverride(guestPort, timeoutMs);
    }
    const launcherPort = this.getLauncherPort();
    if (!launcherPort) {
      throw new Error('Hi0 guest runtime is not running');
    }
    const effectiveTimeoutMs =
      timeoutMs !== undefined && Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : 5_000;
    return await openGuestTcpTunnel(
      launcherPort,
      guestPort,
      effectiveTimeoutMs,
      this.getLauncherAuthHeaders?.(),
    );
  }

  private destroyPortAgentEntry(guestPort: number, entry: PortAgentEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.destroyed = true;
    if (this.portAgents.get(guestPort) === entry) {
      this.portAgents.delete(guestPort);
    }
    entry.agent.destroy();
  }

  private destroyAllPortAgents(): void {
    for (const [guestPort, entry] of Array.from(this.portAgents.entries())) {
      this.destroyPortAgentEntry(guestPort, entry);
    }
    this.portAgents.clear();
  }

  private acquirePortAgent(guestPort: number): PortAgentEntry {
    const currentLauncherPort = this.getLauncherPort();
    if (
      this.lastPoolLauncherPort !== undefined &&
      this.lastPoolLauncherPort !== currentLauncherPort
    ) {
      this.destroyAllPortAgents();
    }
    this.lastPoolLauncherPort = currentLauncherPort;

    let entry = this.portAgents.get(guestPort);
    if (!entry || entry.destroyed) {
      const agent = new GuestTunnelAgent(guestPort, (port) => this.openTunnel(port), {
        keepAlive: true,
        maxSockets: this.poolMaxSockets,
        maxFreeSockets: this.poolMaxFreeSockets,
        timeout: this.poolIdleTimeoutMs,
        maxQueueSize: this.poolMaxQueueSize,
        queueTimeoutMs: this.poolQueueTimeoutMs,
      });
      entry = {
        agent,
        activeRequests: 0,
        idleTimer: null,
        destroyed: false,
      };
      this.portAgents.set(guestPort, entry);
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.activeRequests += 1;
    return entry;
  }

  private releasePortAgent(guestPort: number, entry: PortAgentEntry): void {
    entry.activeRequests = Math.max(0, entry.activeRequests - 1);
    if (entry.destroyed || entry.activeRequests > 0) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.activeRequests === 0 && !entry.destroyed) {
        this.destroyPortAgentEntry(guestPort, entry);
      }
    }, this.poolIdleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  /**
   * Proxy an incoming HTTP request targeting `<name|port>.hi0.localhost:<hubPort>`
   * directly into the guest dev server over the pooled loopback CONNECT tunnel.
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
    // Pause incoming request stream while async port lookup runs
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
    if (!fwdHeaders['x-forwarded-host'] && origHost) {
      fwdHeaders['x-forwarded-host'] = origHost;
      fwdHeaders['x-forwarded-proto'] = 'http';
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const isIdempotent = method === 'GET' || method === 'HEAD';
    const agentEntry = this.acquirePortAgent(guestPort);

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const clientDisconnected =
          res.destroyed || res.writableEnded || (req.destroyed && !req.readableEnded);
        if (clientDisconnected) {
          req.resume();
          return;
        }

        const shouldRetry = await new Promise<boolean>((resolveAttempt) => {
          let settled = false;
          let timedOut = false;
          let reqErrored = false;
          let cleanupReqError: (() => void) | null = null;
          let cleanupResClose: (() => void) | null = null;
          const finish = (retry: boolean) => {
            if (settled) return;
            settled = true;
            cleanupReqError?.();
            cleanupReqError = null;
            cleanupResClose?.();
            cleanupResClose = null;
            resolveAttempt(retry);
          };

          const proxyReq = http.request(
            {
              host: 'localhost',
              port: guestPort,
              method,
              path: req.url ?? '/',
              headers: fwdHeaders,
              agent: agentEntry.agent,
              timeout: this.httpRequestTimeoutMs,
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
                finish(false);
              });
              proxyRes.on('error', () => {
                if (!res.writableEnded) res.end();
                if (!proxyRes.complete && !res.destroyed) res.destroy();
                proxyReq.destroy();
                finish(false);
              });
              proxyRes.on('close', () => {
                if (settled) return;
                if (!res.writableEnded) res.end();
                if (!proxyRes.complete) {
                  if (!res.destroyed) res.destroy();
                  proxyReq.socket?.destroy();
                }
                proxyReq.destroy();
                finish(false);
              });
            },
          );

          proxyReq.setTimeout(this.httpRequestTimeoutMs);

          proxyReq.on('timeout', () => {
            timedOut = true;
            if (!res.headersSent) {
              const body = JSON.stringify({
                ok: false,
                error: `Upstream dev server timed out on port ${guestPort} after ${this.httpRequestTimeoutMs}ms`,
              });
              res.writeHead(504, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(body),
                Connection: 'close',
              });
              res.end(body);
            } else if (!res.writableEnded) {
              res.end();
            }
            proxyReq.socket?.destroy();
            proxyReq.destroy();
            finish(false);
          });

          proxyReq.on('error', (err) => {
            if (timedOut || reqErrored) {
              proxyReq.socket?.destroy();
              finish(false);
              return;
            }
            if (err instanceof GuestTunnelPoolError) {
              const statusCode = err.code === 'POOL_QUEUE_FULL' ? 503 : 504;
              if (!res.headersSent) {
                const body = JSON.stringify({
                  ok: false,
                  error: err.message,
                });
                res.writeHead(statusCode, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Content-Length': Buffer.byteLength(body),
                  Connection: 'close',
                });
                res.end(body);
              } else if (!res.writableEnded) {
                res.end();
              }
              proxyReq.socket?.destroy();
              finish(false);
              return;
            }
            if (
              attempt === 0 &&
              isIdempotent &&
              proxyReq.reusedSocket &&
              !res.headersSent &&
              !res.destroyed &&
              !res.writableEnded &&
              !(req.destroyed && !req.readableEnded)
            ) {
              proxyReq.socket?.destroy();
              agentEntry.agent.evictFreeSockets();
              finish(true);
              return;
            }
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
            proxyReq.socket?.destroy();
            finish(false);
          });

          const onResClose = () => {
            if (!res.writableEnded) {
              const hadSocket = Boolean(proxyReq.socket);
              proxyReq.socket?.destroy();
              proxyReq.destroy();
              if (!hadSocket) {
                proxyReq.emit('close');
              }
            }
            finish(false);
          };
          res.on('close', onResClose);
          cleanupResClose = () => res.removeListener('close', onResClose);

          if (proxyReq.destroyed) {
            req.resume();
          } else if (method === 'GET' || method === 'HEAD' || req.readableEnded) {
            req.resume();
            proxyReq.end();
          } else {
            const onReqError = () => {
              reqErrored = true;
              if (!res.writableEnded) {
                res.end();
              }
              proxyReq.socket?.destroy();
              proxyReq.destroy();
              finish(false);
            };
            req.on('error', onReqError);
            cleanupReqError = () => req.removeListener('error', onReqError);
            req.pipe(proxyReq);
            req.resume();
          }
        });

        if (!shouldRetry) {
          break;
        }
      }
    } finally {
      this.releasePortAgent(guestPort, agentEntry);
    }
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
    const clientGuard = guardProxySocket(clientSocket, {
      subsystem: 'dev-port-proxy',
      operation: 'portless-upgrade.client-socket',
    });

    if (!this.isAllowedPortlessOrigin(req.headers.origin, req.headers.host)) {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failure on closing socket
        }
      }
      clientSocket.destroy();
      return;
    }
    const guestPort = await this.resolvePortForHost(parsed);
    if (clientSocket.destroyed) return;
    if (!guestPort) {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failure on closing socket
        }
      }
      clientSocket.destroy();
      return;
    }

    let tunnel: { socket: net.Socket; initialData: Buffer };
    try {
      tunnel = await this.openTunnel(guestPort);
      const handoffErr = consumeTunnelHandoffError(tunnel.socket);
      if (handoffErr) {
        throw handoffErr;
      }
    } catch {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failure on closing socket
        }
        clientSocket.destroy();
      }
      return;
    }
    if (clientSocket.destroyed) {
      tunnel.socket.destroy();
      return;
    }

    const upstream = tunnel.socket;
    clientGuard.setPeer(upstream);
    guardProxySocket(
      upstream,
      {
        subsystem: 'dev-port-proxy',
        operation: 'portless-upgrade.upstream-socket',
        detail: `guestPort=${guestPort}`,
      },
      { peer: clientSocket },
    );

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
    if (!this.isAllowedPort(guestPort)) {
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
      desiredHostPort === 48082 ||
      (desiredHostPort !== 0 && !this.isAllowedPort(desiredHostPort)) ||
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
      const clientGuard = guardProxySocket(clientSock, {
        subsystem: 'dev-port-proxy',
        operation: 'host-forward.client-socket',
        detail: `guestPort=${guestPort}`,
      });
      void this.openTunnel(guestPort)
        .then(({ socket: upstream, initialData }) => {
          const handoffErr = consumeTunnelHandoffError(upstream);
          if (handoffErr || upstream.destroyed) {
            upstream.destroy();
            clientSock.destroy();
            return;
          }
          if (clientSock.destroyed) {
            upstream.destroy();
            return;
          }
          sockets.add(upstream);
          upstream.once('close', () => sockets.delete(upstream));
          clientGuard.setPeer(upstream);
          guardProxySocket(
            upstream,
            {
              subsystem: 'dev-port-proxy',
              operation: 'host-forward.upstream-socket',
              detail: `guestPort=${guestPort}`,
            },
            { peer: clientSock },
          );
          if (initialData.length > 0) {
            clientSock.write(initialData);
          }
          upstream.pipe(clientSock);
          clientSock.pipe(upstream);
          upstream.on('close', () => clientSock.destroy());
          clientSock.on('close', () => upstream.destroy());
        })
        .catch(() => {
          clientSock.destroy();
        });
    });

    try {
      await listenServerSafely(server, desiredHostPort, '127.0.0.1', {
        subsystem: 'dev-port-proxy',
        operation: 'host-forward-server',
        detail: `guestPort=${guestPort}`,
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to obtain bound TCP port');
      }
      const boundPort = addr.port;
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

  async close(): Promise<void> {
    this.oauthCallbacks.clear();
    this.destroyAllPortAgents();
    this.lastPoolLauncherPort = undefined;
    this.cachedPorts = null;
    this.pendingDiscovery = null;
    this.discoveryGeneration += 1;
    this.lastDiscoveryLauncherPort = undefined;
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
