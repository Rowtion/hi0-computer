import type { IncomingMessage } from 'node:http';
import { parseStrictControlJson } from '@hi0/protocol';
import WebSocket from 'ws';
import { isLocalHubHost } from '../dev-port-proxy-security.js';
import { isLoopbackRemoteAddress } from '../network-blocklist.js';
import { redactSecretText } from '../redaction.js';

export const MANAGED_LIVE_WS_PATH = '/api/managed/live';
export const MAX_LIVE_WS_PAYLOAD_BYTES = 1 * 1024 * 1024;
export const DEFAULT_LIVE_WS_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_LIVE_WS_HEARTBEAT_MAX_MISSED_PONGS = 2;
export const DEFAULT_LIVE_WS_BACKPRESSURE_SOFT_BYTES = 256 * 1024;
export const DEFAULT_LIVE_WS_BACKPRESSURE_HARD_BYTES = 2 * 1024 * 1024;

export type ManagedLiveRequestAuth =
  | { kind: 'session'; canControl: true }
  | { kind: 'viewer'; canControl: boolean }
  | null;

export type OutboundFramePriority = 'droppable' | 'critical';

export interface LiveClientBridge {
  readonly ws: WebSocket;
  sessionId: string;
  missedPongs: number;
  readonly autoAssignedLiveSession?: boolean;
  readonly teardown: (closeOptions?: { code: number; reason: string }) => Promise<void>;
}

export interface LiveBridgeBindResult {
  readonly bound: boolean;
  readonly generation: number;
}

/**
 * Serializes live bridge bindings per `sessionId` using a monotonic `bindingGeneration` token.
 *
 * When rapid reconnects race (e.g., Bridge B and C both connect for session S while Bridge A
 * is tearing down), bindings execute in strict per-session order and re-verify their
 * generation token before and after awaiting `stale.teardown()`. Any superseded bridge aborts
 * cleanly without mutating session state.
 */
export class LiveSessionBridgeBinder {
  private readonly activeBridges = new Set<LiveClientBridge>();
  private readonly activeBridgesBySessionId = new Map<string, LiveClientBridge>();
  private readonly bridgeRegistrationSeq = new WeakMap<LiveClientBridge, number>();
  private readonly bridgeLatestGeneration = new WeakMap<LiveClientBridge, number>();
  private readonly latestGenerationBySessionId = new Map<string, number>();
  private readonly bindingChainBySessionId = new Map<string, Promise<void>>();
  private readonly logger: Pick<Console, 'warn'>;
  private registrationSeq = 0;
  private bindingGenerationSeq = 0;
  private closed = false;

  constructor(options?: { logger?: Pick<Console, 'warn'> }) {
    this.logger = options?.logger ?? console;
  }

  get size(): number {
    return this.activeBridges.size;
  }

  getBridges(): Iterable<LiveClientBridge> {
    return this.activeBridges;
  }

  getBoundBridge(sessionId: string): LiveClientBridge | undefined {
    return this.activeBridgesBySessionId.get(sessionId);
  }

  registerBridge(bridge: LiveClientBridge): void {
    if (!this.bridgeRegistrationSeq.has(bridge)) {
      this.bridgeRegistrationSeq.set(bridge, ++this.registrationSeq);
    }
    this.activeBridges.add(bridge);
  }

  unregisterBridge(bridge: LiveClientBridge): void {
    this.activeBridges.delete(bridge);
    if (this.activeBridgesBySessionId.get(bridge.sessionId) === bridge) {
      this.activeBridgesBySessionId.delete(bridge.sessionId);
    }
  }

  clearAll(): void {
    this.closed = true;
    this.activeBridges.clear();
    this.activeBridgesBySessionId.clear();
    this.latestGenerationBySessionId.clear();
    this.bindingChainBySessionId.clear();
  }

  async bindBridgeToSession(
    bridge: LiveClientBridge,
    nextSessionId: string,
  ): Promise<LiveBridgeBindResult> {
    if (this.closed) {
      return { bound: false, generation: 0 };
    }
    const generation = ++this.bindingGenerationSeq;
    this.latestGenerationBySessionId.set(nextSessionId, generation);
    this.bridgeLatestGeneration.set(bridge, generation);
    const bridgeRegSeq = this.bridgeRegistrationSeq.get(bridge) ?? ++this.registrationSeq;
    this.bridgeRegistrationSeq.set(bridge, bridgeRegSeq);

    const isSupersededByAnotherBridge = (): boolean =>
      this.latestGenerationBySessionId.get(nextSessionId) !== generation &&
      this.bridgeLatestGeneration.get(bridge) === generation;

    const isSupersededOrInactive = (): boolean =>
      this.closed ||
      !this.activeBridges.has(bridge) ||
      this.latestGenerationBySessionId.get(nextSessionId) !== generation ||
      this.bridgeLatestGeneration.get(bridge) !== generation;

    const teardownSupersededSelf = async (): Promise<void> => {
      if (!isSupersededByAnotherBridge()) return;
      try {
        await bridge.teardown({
          code: 4409,
          reason: 'Superseded by a newer live voice connection for this session',
        });
      } catch (err) {
        const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
        this.logger.warn(
          `[hi0-live] superseded_bridge_teardown_error session=${nextSessionId} gen=${generation} err=${safeErr}`,
        );
      }
    };

    const prevChain = this.bindingChainBySessionId.get(nextSessionId) ?? Promise.resolve();
    let result: LiveBridgeBindResult = { bound: false, generation };

    const runBind = async (): Promise<void> => {
      if (isSupersededOrInactive()) {
        await teardownSupersededSelf();
        result = { bound: false, generation };
        return;
      }

      const toSupersede = new Set<LiveClientBridge>();
      const existing = this.activeBridgesBySessionId.get(nextSessionId);
      if (existing && existing !== bridge) {
        toSupersede.add(existing);
      }
      if (bridge.autoAssignedLiveSession) {
        for (const other of this.activeBridges) {
          if (other === bridge || !other.autoAssignedLiveSession) continue;
          const otherSeq = this.bridgeRegistrationSeq.get(other) ?? 0;
          const otherIsBound = this.activeBridgesBySessionId.get(other.sessionId) === other;
          if (otherIsBound || otherSeq < bridgeRegSeq) {
            toSupersede.add(other);
          }
        }
      }

      for (const stale of toSupersede) {
        try {
          await stale.teardown({
            code: 4409,
            reason: 'Superseded by a newer live voice connection for this session',
          });
        } catch (err) {
          const safeErr = redactSecretText(err instanceof Error ? err.message : String(err));
          this.logger.warn(
            `[hi0-live] stale_bridge_teardown_error session=${nextSessionId} gen=${generation} err=${safeErr}`,
          );
        } finally {
          if (this.activeBridgesBySessionId.get(stale.sessionId) === stale) {
            this.activeBridgesBySessionId.delete(stale.sessionId);
          }
        }
        if (isSupersededOrInactive()) {
          await teardownSupersededSelf();
          result = { bound: false, generation };
          return;
        }
      }

      if (isSupersededOrInactive()) {
        await teardownSupersededSelf();
        result = { bound: false, generation };
        return;
      }

      const prevSessionId = bridge.sessionId;
      if (prevSessionId && prevSessionId !== nextSessionId) {
        if (this.activeBridgesBySessionId.get(prevSessionId) === bridge) {
          this.activeBridgesBySessionId.delete(prevSessionId);
        }
      }
      bridge.sessionId = nextSessionId;
      this.activeBridgesBySessionId.set(nextSessionId, bridge);
      result = { bound: true, generation };
    };

    const nextChain = prevChain.then(runBind, runBind);
    this.bindingChainBySessionId.set(nextSessionId, nextChain);
    try {
      await nextChain;
    } finally {
      if (this.bindingChainBySessionId.get(nextSessionId) === nextChain) {
        this.bindingChainBySessionId.delete(nextSessionId);
      }
    }
    return result;
  }
}

export { isLoopbackRemoteAddress };

/**
 * Strict CSWSH-resistant Origin validation for `/api/managed/live`:
 * - Rejects `'null'` origins and cross-port / external websites (`403 Forbidden`).
 * - Allows native desktop shell custom `app://` origins from loopback.
 * - Allows `http(s)://127.0.0.1:<hubPort>`, `localhost:<hubPort>`, `[::1]:<hubPort>`
 *   (or `HI0_CONSOLE_PORT` / `extraAllowedOrigins`).
 * - Allows missing `Origin` header ONLY from authenticated local loopback clients (e.g. CLI QA).
 */
export function isAllowedLiveWebSocketOrigin(
  origin: string | undefined,
  serverPort: number,
  extraAllowedOrigins: readonly string[] = [],
  remoteAddress?: string,
): boolean {
  if (!origin) {
    return isLoopbackRemoteAddress(remoteAddress);
  }
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'app:') {
    return remoteAddress === undefined || isLoopbackRemoteAddress(remoteAddress);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const lowerHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === 'https:'
      ? 443
      : 80;

  if (isLocalHubHost(lowerHost)) {
    if (serverPort > 0 && effectivePort === serverPort) {
      return true;
    }
    const devConsolePort = Number(process.env.HI0_CONSOLE_PORT ?? '');
    if (Number.isInteger(devConsolePort) && devConsolePort > 0 && effectivePort === devConsolePort) {
      return true;
    }
    const hostWithPort = `${lowerHost}:${effectivePort}`;
    return extraAllowedOrigins.some((pat) => pat === '*' || pat.toLowerCase() === hostWithPort);
  }

  const hostWithPort = `${lowerHost}:${effectivePort}`;
  for (const rawPat of extraAllowedOrigins) {
    const pat = rawPat.trim().toLowerCase();
    if (!pat) continue;
    if (pat === '*') return true;
    if (pat.includes(':')) {
      if (hostWithPort === pat) return true;
    } else if (pat.startsWith('.')) {
      if (lowerHost === pat.slice(1) || lowerHost.endsWith(pat)) return true;
    } else if (lowerHost === pat) {
      return true;
    }
  }

  return false;
}

export function classifyOutboundJsonPriority(
  payload: Record<string, unknown>,
): OutboundFramePriority {
  const type = payload.type;
  if (type === 'audio.output') {
    return 'droppable';
  }
  if (type === 'live.output' && payload.final !== true) {
    return 'droppable';
  }
  return 'critical';
}

export function sendGuardedWsPayload(
  ws: WebSocket,
  data: string | Buffer,
  options: {
    binary?: boolean;
    priority: OutboundFramePriority;
    softLimitBytes: number;
    hardLimitBytes: number;
    sessionId: string;
    isCleanedUp: () => boolean;
    onTeardown: () => void;
  },
): boolean {
  if (options.isCleanedUp() || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  const buffered = ws.bufferedAmount ?? 0;
  if (buffered > options.hardLimitBytes) {
    console.warn(
      `[hi0-live] client_stalled session=${options.sessionId} bufferedAmount=${buffered} hardLimit=${options.hardLimitBytes}`,
    );
    try {
      ws.close(1008, 'Client bufferedAmount exceeded backpressure limit');
    } catch {
      // Ignore close errors
    }
    options.onTeardown();
    return false;
  }
  if (options.priority === 'droppable' && buffered > options.softLimitBytes) {
    return false;
  }

  const handleSendError = (err: unknown): void => {
    if (
      !options.isCleanedUp() &&
      ws.readyState !== WebSocket.CLOSING &&
      ws.readyState !== WebSocket.CLOSED
    ) {
      console.warn(
        `[hi0-live] send_error session=${options.sessionId} err=${redactSecretText(err instanceof Error ? err.message : String(err))}`,
      );
      options.onTeardown();
    }
  };

  try {
    if (options.binary) {
      ws.send(data, { binary: true }, (err) => {
        if (err) handleSendError(err);
      });
    } else {
      ws.send(data, (err) => {
        if (err) handleSendError(err);
      });
    }
    return true;
  } catch (err) {
    handleSendError(err);
    return false;
  }
}

export function truncateWsCloseReason(reason: string, maxBytes = 120): string {
  const safe = redactSecretText(reason).replace(/[\r\n]+/g, ' ').trim();
  if (Buffer.byteLength(safe, 'utf8') <= maxBytes) return safe;
  let cut = safe.slice(0, maxBytes);
  while (cut.length > 0 && Buffer.byteLength(cut, 'utf8') > maxBytes) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

export function decodeLiveClientControlJson(
  data: WebSocket.RawData,
): Record<string, unknown> | null {
  const rawText = Buffer.isBuffer(data)
    ? data.toString('utf8')
    : typeof data === 'string'
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data).toString('utf8')
        : '';
  if (!rawText) return null;
  try {
    return parseStrictControlJson<Record<string, unknown>>(rawText, {
      maxBytes: MAX_LIVE_WS_PAYLOAD_BYTES,
      requireObject: true,
    });
  } catch {
    return null;
  }
}

export function startLiveWsHeartbeatTimer(options: {
  intervalMs: number;
  maxMissedPongs: number;
  isClosed: () => boolean;
  getBridges: () => Iterable<LiveClientBridge>;
}): ReturnType<typeof setInterval> | null {
  if (options.intervalMs <= 0) return null;
  const timer = setInterval(() => {
    if (options.isClosed()) return;
    for (const bridge of Array.from(options.getBridges())) {
      if (bridge.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (bridge.missedPongs >= options.maxMissedPongs) {
        console.warn(
          `[hi0-live] heartbeat_timeout session=${bridge.sessionId} missedPongs=${bridge.missedPongs}`,
        );
        try {
          bridge.ws.terminate();
        } catch {
          // Ignore terminate error
        }
        void bridge.teardown();
        continue;
      }
      bridge.missedPongs += 1;
      try {
        bridge.ws.ping();
      } catch (err) {
        console.warn(
          `[hi0-live] heartbeat_ping_error session=${bridge.sessionId} err=${redactSecretText(err instanceof Error ? err.message : String(err))}`,
        );
        try {
          bridge.ws.terminate();
        } catch {
          // Ignore terminate error
        }
        void bridge.teardown();
      }
    }
  }, options.intervalMs);
  timer.unref?.();
  return timer;
}

export function authorizeLiveUpgradeRequest(
  req: IncomingMessage,
  url: URL,
  deps: {
    getServerPort: () => number;
    extraAllowedOrigins?: readonly string[];
    authenticateRequest: (req: IncomingMessage, url: URL) => ManagedLiveRequestAuth;
  },
): { ok: true } | { ok: false; status: 401 | 403; message: string } {
  const remoteAddr = req.socket?.remoteAddress;
  if (
    !isAllowedLiveWebSocketOrigin(
      req.headers.origin,
      deps.getServerPort(),
      deps.extraAllowedOrigins ?? [],
      remoteAddr,
    )
  ) {
    return {
      ok: false,
      status: 403,
      message: `403 Forbidden origin=${String(req.headers.origin)} remote=${String(remoteAddr)}`,
    };
  }
  const auth = deps.authenticateRequest(req, url);
  if (!auth) {
    return {
      ok: false,
      status: 401,
      message: `401 Unauthorized origin=${String(req.headers.origin)}`,
    };
  }
  if (auth.kind !== 'session' || !auth.canControl) {
    return {
      ok: false,
      status: 403,
      message: `403 Forbidden authKind=${auth.kind} canControl=${String(auth.canControl)}`,
    };
  }
  return { ok: true };
}
