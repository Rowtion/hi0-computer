/**
 * Shared reconnecting WebSocket helper for Space Console (`/ws/control` and `/ws/activity`).
 *
 * Features:
 * - Constructor `try/catch` guard that schedules a retry instead of throwing.
 * - Exponential backoff with random jitter (1,000 ms base, doubling, capped at 30,000 ms).
 * - Pauses reconnect timers while `document.hidden` is true or `navigator.onLine` is false.
 * - Resets backoff and reconnects immediately on `online`, `focus`, visible `visibilitychange`,
 *   or explicit `reconnectNow()` (e.g. MCP viewer token refresh).
 * - Application-level `ping` / `pong` heartbeat that closes half-open sockets promptly on
 *   missed pong deadlines so offline detection and reconnection start immediately.
 */

const DEFAULT_WS_BASE_DELAY_MS = 1_000;
const DEFAULT_WS_MAX_DELAY_MS = 30_000;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_WS_PONG_TIMEOUT_MS = 4_000;

const WS_OPEN = 1;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

export interface WebSocketLike {
  readonly readyState: number;
  binaryType?: BinaryType;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface DocumentLike extends EventTargetLike {
  readonly hidden?: boolean;
}

type TimerHandle = ReturnType<typeof setTimeout>;
type IntervalHandle = ReturnType<typeof setInterval>;

export interface ReconnectingWebSocketOptions {
  url: string | (() => string);
  binaryType?: BinaryType;
  pauseWhenHidden?: boolean;
  onSocketCreated?: (socket: WebSocketLike) => void;
  onOpen?: (socket: WebSocketLike) => void;
  onMessage?: (event: { data: unknown }, socket: WebSocketLike) => void;
  onClose?: (socket: WebSocketLike) => void;
  onScheduleReconnect?: (delayMs: number, attempt: number) => void;
  /**
   * Called on wake events (`online`, `focus`, visible `visibilitychange`) when the tab is
   * visible and online. Return `false` to suppress automatic reconnection (e.g. pending reload).
   */
  onWake?: () => boolean | void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  heartbeatIntervalMs?: number | null;
  pongTimeoutMs?: number;
  createWebSocket?: (url: string) => WebSocketLike;
  random?: () => number;
  setTimeoutFn?: (cb: () => void, ms: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
  setIntervalFn?: (cb: () => void, ms: number) => IntervalHandle;
  clearIntervalFn?: (handle: IntervalHandle) => void;
  windowTarget?: EventTargetLike | null;
  documentTarget?: DocumentLike | null;
  isOnline?: () => boolean;
}

/**
 * Compute jittered exponential backoff delay in milliseconds:
 * baseDelayMs * multiplier^attempt capped at maxDelayMs, scaled by [jitterMin, jitterMax],
 * and bounded by [minDelayMs, maxDelayMs].
 */
export function computeReconnectDelayMs(
  attempt: number,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    multiplier?: number;
    minDelayMs?: number;
    jitterMin?: number;
    jitterMax?: number;
    random?: () => number;
  },
): number {
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_WS_BASE_DELAY_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_WS_MAX_DELAY_MS;
  const multiplier = options?.multiplier ?? 2;
  const minDelayMs = Math.min(maxDelayMs, Math.max(1, options?.minDelayMs ?? 1));
  const jitterMin = options?.jitterMin ?? 0.5;
  const jitterMax = options?.jitterMax ?? 1.0;
  const lowerJitter = Math.min(jitterMin, jitterMax);
  const upperJitter = Math.max(jitterMin, jitterMax);
  const random = options?.random ?? Math.random;
  const exp = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  const rawDelay = Math.min(maxDelayMs, baseDelayMs * multiplier ** exp);
  const jitter = Math.min(1, Math.max(0, random()));
  const jitterFactor = lowerJitter + (upperJitter - lowerJitter) * jitter;
  return Math.max(minDelayMs, Math.min(maxDelayMs, Math.round(rawDelay * jitterFactor)));
}

function isPongFrame(data: unknown): boolean {
  if (typeof data !== 'string') return false;
  if (!data.includes('"pong"')) return false;
  try {
    const parsed = JSON.parse(data) as { type?: unknown };
    return parsed?.type === 'pong';
  } catch {
    return false;
  }
}

export class ReconnectingWebSocket {
  private readonly options: ReconnectingWebSocketOptions;
  private readonly binaryType?: BinaryType;
  private readonly pauseWhenHidden: boolean;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly heartbeatIntervalMs: number | null;
  private readonly pongTimeoutMs: number;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly random: () => number;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearTimeoutFn: (handle: TimerHandle) => void;
  private readonly setIntervalFn: (cb: () => void, ms: number) => IntervalHandle;
  private readonly clearIntervalFn: (handle: IntervalHandle) => void;
  private readonly windowTarget: EventTargetLike | null;
  private readonly documentTarget: DocumentLike | null;
  private readonly isOnline: () => boolean;

  private ws: WebSocketLike | null = null;
  private retryTimer: TimerHandle | null = null;
  private heartbeatTimer: IntervalHandle | null = null;
  private pongTimer: TimerHandle | null = null;
  private attempt = 0;
  private disposed = false;
  private listenersAttached = false;

  constructor(options: ReconnectingWebSocketOptions) {
    this.options = options;
    this.binaryType = options.binaryType;
    this.pauseWhenHidden = options.pauseWhenHidden ?? true;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_WS_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_WS_MAX_DELAY_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs === undefined
        ? DEFAULT_WS_HEARTBEAT_INTERVAL_MS
        : options.heartbeatIntervalMs;
    this.pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS;
    this.createWebSocket =
      options.createWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.random = options.random ?? Math.random;
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
    this.clearTimeoutFn =
      options.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle));
    this.setIntervalFn =
      options.setIntervalFn ?? ((cb, ms) => globalThis.setInterval(cb, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((handle) => globalThis.clearInterval(handle));
    this.windowTarget =
      options.windowTarget !== undefined
        ? options.windowTarget
        : typeof window !== 'undefined' &&
            typeof (window as unknown as Partial<EventTargetLike>).addEventListener === 'function' &&
            typeof (window as unknown as Partial<EventTargetLike>).removeEventListener === 'function'
          ? (window as unknown as EventTargetLike)
          : null;
    this.documentTarget =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof document !== 'undefined' &&
            typeof (document as unknown as Partial<DocumentLike>).addEventListener === 'function' &&
            typeof (document as unknown as Partial<DocumentLike>).removeEventListener === 'function'
          ? (document as unknown as DocumentLike)
          : null;
    this.isOnline =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true));
  }

  private isPaused(): boolean {
    if (this.pauseWhenHidden && this.documentTarget?.hidden === true) return true;
    if (!this.isOnline()) return true;
    return false;
  }

  private resolveUrl(): string {
    return typeof this.options.url === 'function' ? this.options.url() : this.options.url;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      this.clearTimeoutFn(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer !== null) {
      this.clearIntervalFn(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimer !== null) {
      this.clearTimeoutFn(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private detachSocket(sock: WebSocketLike): void {
    sock.onopen = null;
    sock.onmessage = null;
    sock.onerror = null;
    sock.onclose = null;
  }

  private startHeartbeat(sock: WebSocketLike): void {
    this.clearHeartbeatTimers();
    if (this.heartbeatIntervalMs === null || this.heartbeatIntervalMs <= 0) return;

    this.heartbeatTimer = this.setIntervalFn(() => {
      if (this.disposed || this.ws !== sock) {
        this.clearHeartbeatTimers();
        return;
      }
      if (sock.readyState !== WS_OPEN) {
        this.clearHeartbeatTimers();
        return;
      }
      if (this.pongTimer !== null) {
        // Previous ping still awaiting pong; let its deadline handle it.
        return;
      }
      try {
        sock.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } catch {
        this.handleDisconnect(sock, true);
        return;
      }
      this.pongTimer = this.setTimeoutFn(() => {
        this.pongTimer = null;
        if (this.disposed || this.ws !== sock) return;
        // Half-open socket missed its pong deadline: detach and close immediately so
        // offline detection and reconnection start without waiting for TCP close.
        this.handleDisconnect(sock, true);
      }, this.pongTimeoutMs);
    }, this.heartbeatIntervalMs);
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.retryTimer !== null) return;
    if (this.isPaused()) return;
    const delay = computeReconnectDelayMs(this.attempt, {
      baseDelayMs: this.baseDelayMs,
      maxDelayMs: this.maxDelayMs,
      random: this.random,
    });
    this.attempt += 1;
    this.options.onScheduleReconnect?.(delay, this.attempt);
    this.retryTimer = this.setTimeoutFn(() => {
      this.retryTimer = null;
      if (this.disposed || this.isPaused()) return;
      this.openSocket();
    }, delay);
  }

  private handleDisconnect(sock: WebSocketLike, forceCloseSocket: boolean): void {
    if (this.ws !== sock) return;
    this.ws = null;
    this.clearHeartbeatTimers();
    this.detachSocket(sock);
    if (forceCloseSocket) {
      try {
        sock.close();
      } catch {
        // Ignore close errors on dead sockets
      }
    }
    if (!this.disposed) {
      this.options.onClose?.(sock);
      this.scheduleReconnect();
    }
  }

  private openSocket(): void {
    if (this.disposed) return;
    if (this.isPaused()) return;

    this.clearRetryTimer();
    this.clearHeartbeatTimers();

    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      this.detachSocket(prev);
      try {
        prev.close();
      } catch {
        // Ignore
      }
    }

    let sock: WebSocketLike;
    try {
      sock = this.createWebSocket(this.resolveUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }

    if (this.binaryType) {
      sock.binaryType = this.binaryType;
    }

    this.ws = sock;
    this.options.onSocketCreated?.(sock);

    sock.onopen = () => {
      if (this.disposed || this.ws !== sock) return;
      this.attempt = 0;
      this.startHeartbeat(sock);
      this.options.onOpen?.(sock);
    };

    sock.onmessage = (event) => {
      if (this.disposed || this.ws !== sock) return;
      if (this.heartbeatIntervalMs !== null && isPongFrame(event.data)) {
        if (this.pongTimer !== null) {
          this.clearTimeoutFn(this.pongTimer);
          this.pongTimer = null;
        }
        return;
      }
      this.options.onMessage?.(event, sock);
    };

    sock.onerror = () => {
      if (this.disposed || this.ws !== sock) return;
      try {
        sock.close();
      } catch {
        // Ignore
      }
    };

    sock.onclose = () => {
      this.handleDisconnect(sock, false);
    };
  }

  private readonly handleWake = (): void => {
    if (this.disposed) return;
    if (this.isPaused()) {
      this.clearRetryTimer();
      return;
    }
    const shouldContinue = this.options.onWake?.();
    if (shouldContinue === false) return;
    if (!this.ws || this.ws.readyState === WS_CLOSED || this.ws.readyState === WS_CLOSING) {
      this.clearRetryTimer();
      this.attempt = 0;
      this.openSocket();
    }
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed) return;
    if (this.documentTarget?.hidden === true) {
      if (this.pauseWhenHidden) {
        this.clearRetryTimer();
      }
      return;
    }
    this.handleWake();
  };

  private readonly handleOffline = (): void => {
    this.clearRetryTimer();
  };

  private attachListeners(): void {
    if (this.listenersAttached) return;
    this.listenersAttached = true;
    this.windowTarget?.addEventListener('online', this.handleWake);
    this.windowTarget?.addEventListener('offline', this.handleOffline);
    this.windowTarget?.addEventListener('focus', this.handleWake);
    this.documentTarget?.addEventListener('visibilitychange', this.handleVisibilityChange);
  }

  private detachListeners(): void {
    if (!this.listenersAttached) return;
    this.listenersAttached = false;
    this.windowTarget?.removeEventListener('online', this.handleWake);
    this.windowTarget?.removeEventListener('offline', this.handleOffline);
    this.windowTarget?.removeEventListener('focus', this.handleWake);
    this.documentTarget?.removeEventListener('visibilitychange', this.handleVisibilityChange);
  }

  start(): void {
    if (this.disposed) return;
    this.attachListeners();
    this.openSocket();
  }

  reconnectNow(options?: { force?: boolean }): void {
    if (this.disposed) return;
    if (!options?.force && this.ws && this.ws.readyState === WS_OPEN) {
      return;
    }
    this.clearRetryTimer();
    this.attempt = 0;
    if (this.isPaused()) return;
    this.openSocket();
  }

  isOpen(): boolean {
    return !this.disposed && this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  send(data: string): boolean {
    if (!this.isOpen() || !this.ws) return false;
    try {
      this.ws.send(data);
      return true;
    } catch {
      return false;
    }
  }

  sendJson(payload: unknown): boolean {
    return this.send(JSON.stringify(payload));
  }

  stop(): void {
    this.clearRetryTimer();
    this.clearHeartbeatTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      this.detachSocket(sock);
      try {
        sock.close();
      } catch {
        // Ignore
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachListeners();
    this.stop();
  }
}
