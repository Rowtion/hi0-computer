/**
 * Unified client transport supervisor for Live Duplex Voice.
 *
 * Owns:
 * - Bounded WebSocket open and `live.ready` handshake deadlines (both primary WS and WS fallback).
 * - Bounded automatic WebSocket retry scheduling with exponential backoff + jitter.
 * - Normal-close (`1000`) and fatal `live.error` (e.g. `gemini_api_key_required`) retry gating.
 * - One-shot WebRTC -> WebSocket fallback transition tracking and `webrtc.dc_send` failure dispatch.
 */

import type { WebRtcDataChannelSendResult } from './gemini-live-webrtc-client';

const DEFAULT_WS_OPEN_TIMEOUT_MS = 8_000;
const DEFAULT_LIVE_READY_TIMEOUT_MS = 12_000;
const DEFAULT_WS_MAX_RETRIES = 3;
const DEFAULT_WS_RETRY_BASE_DELAY_MS = 600;
const DEFAULT_WS_RETRY_MAX_DELAY_MS = 4_000;
const DEFAULT_WS_RETRY_JITTER_RATIO = 0.25;

const FATAL_LIVE_ERROR_CODES: ReadonlySet<string> = new Set([
  'gemini_api_key_required',
  'missing_api_key',
  'auth_required',
  'unauthorized',
  'invalid_api_key',
  'forbidden',
  'mic_unavailable',
  'mic_permission_denied',
  'webaudio_unavailable',
  'audiocontext_failed',
]);

type HandshakeDeadlinePhase = 'ws_open' | 'live_ready';

export type WebSocketDisconnectOutcome =
  | 'ignored'
  | 'normal_close'
  | 'fatal'
  | 'retrying'
  | 'exhausted';

export interface RetryBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export interface LiveTransportSupervisorOptions {
  epoch: number;
  wsOpenTimeoutMs?: number;
  liveReadyTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  retryJitterRatio?: number;
  random?: () => number;
  onHandshakeTimeout?: (info: {
    phase: HandshakeDeadlinePhase;
    timeoutMs: number;
    attempt: number;
  }) => void;
  onScheduleRetry?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason: string;
  }) => void;
  onRetryDue?: (info: {
    attempt: number;
    maxRetries: number;
    reason: string;
  }) => void;
  onExhausted?: (info: {
    attempt: number;
    maxRetries: number;
    reason: string;
    code?: string;
  }) => void;
  onFallbackTransition?: (info: {
    reason: string;
    from: 'webrtc';
    to: 'websocket';
  }) => void;
}

export function isFatalLiveErrorCode(code: string | null | undefined): boolean {
  if (!code) return false;
  return FATAL_LIVE_ERROR_CODES.has(code.trim().toLowerCase());
}

export function getFatalLiveErrorCodeForCloseCode(code: number): string | null {
  if (code === 4400) return 'gemini_api_key_required';
  if (code === 4401) return 'unauthorized';
  if (code === 4403) return 'forbidden';
  return null;
}

export function isNormalWebSocketCloseCode(code: number): boolean {
  // 1000 = clean close; 4409 = explicitly superseded by a newer Live Voice tab/connection (never retry!).
  return code === 1000 || code === 4409;
}

/**
 * Computes a bounded exponential backoff delay with symmetric jitter for retry attempt `1..N`.
 */
export function computeRetryBackoffDelayMs(
  attempt: number,
  options?: RetryBackoffOptions,
): number {
  const baseDelayMs = Math.max(10, options?.baseDelayMs ?? DEFAULT_WS_RETRY_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options?.maxDelayMs ?? DEFAULT_WS_RETRY_MAX_DELAY_MS);
  const jitterRatio = Math.max(
    0,
    Math.min(0.9, options?.jitterRatio ?? DEFAULT_WS_RETRY_JITTER_RATIO),
  );
  const rng = options?.random ?? Math.random;
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (safeAttempt - 1));
  if (jitterRatio === 0) {
    return Math.round(exponential);
  }
  const unit = Math.max(0, Math.min(1, rng()));
  const factor = 1 + (unit * 2 - 1) * jitterRatio;
  const jittered = Math.round(exponential * factor);
  return Math.max(10, Math.min(maxDelayMs, jittered));
}

export interface WebRtcDataChannelSendParams {
  sendEvent: (payload: Record<string, unknown>) => WebRtcDataChannelSendResult;
  payload: Record<string, unknown>;
  onDeferred?: (result: WebRtcDataChannelSendResult) => void;
  onOversized?: (result: WebRtcDataChannelSendResult) => void;
  onFallback: (reason: string) => boolean;
  onFailure: (code: string, message: string) => void;
}

/**
 * Dispatches an outbound `webrtc.dc_send` payload and enforces recovery only on real
 * transport failures (`send_error` or unexpected `channel_closed`). Deferred renegotiation
 * writes and oversized payload rejections are handled non-fatally.
 */
export function dispatchWebRtcDataChannelSend(
  params: WebRtcDataChannelSendParams,
): 'sent' | 'deferred' | 'rejected_oversized' | 'fallback' | 'failed' {
  const result = params.sendEvent(params.payload);
  if (result.status === 'sent') {
    return 'sent';
  }
  if (result.status === 'deferred_renegotiating') {
    params.onDeferred?.(result);
    return 'deferred';
  }
  if (result.status === 'rejected_oversized') {
    params.onOversized?.(result);
    return 'rejected_oversized';
  }
  const reason = 'webrtc_dc_send_failed';
  if (params.onFallback(reason)) {
    return 'fallback';
  }
  params.onFailure(
    reason,
    'Live WebRTC data channel write failed after fallback was already attempted.',
  );
  return 'failed';
}

export class LiveTransportSupervisor {
  readonly epoch: number;
  private readonly wsOpenTimeoutMs: number;
  private readonly liveReadyTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly retryJitterRatio: number;
  private readonly random: () => number;
  private readonly opts: LiveTransportSupervisorOptions;

  private wsOpenTimer: ReturnType<typeof setTimeout> | null = null;
  private liveReadyTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  private wsOpened = false;
  private liveReady = false;
  private retryAttempt = 0;
  private fallbackTriggered = false;
  private fatalErrorCode: string | null = null;
  private disposed = false;

  constructor(options: LiveTransportSupervisorOptions) {
    this.epoch = options.epoch;
    this.opts = options;
    this.wsOpenTimeoutMs = Math.max(50, options.wsOpenTimeoutMs ?? DEFAULT_WS_OPEN_TIMEOUT_MS);
    this.liveReadyTimeoutMs = Math.max(
      50,
      options.liveReadyTimeoutMs ?? DEFAULT_LIVE_READY_TIMEOUT_MS,
    );
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_WS_MAX_RETRIES));
    this.retryBaseDelayMs = Math.max(
      10,
      options.retryBaseDelayMs ?? DEFAULT_WS_RETRY_BASE_DELAY_MS,
    );
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      options.retryMaxDelayMs ?? DEFAULT_WS_RETRY_MAX_DELAY_MS,
    );
    this.retryJitterRatio = Math.max(
      0,
      Math.min(0.9, options.retryJitterRatio ?? DEFAULT_WS_RETRY_JITTER_RATIO),
    );
    this.random = options.random ?? Math.random;
  }

  get retryCount(): number {
    return this.retryAttempt;
  }

  get hasFallbackTriggered(): boolean {
    return this.fallbackTriggered;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private clearWsOpenTimer(): void {
    if (this.wsOpenTimer) {
      clearTimeout(this.wsOpenTimer);
      this.wsOpenTimer = null;
    }
  }

  private clearLiveReadyTimer(): void {
    if (this.liveReadyTimer) {
      clearTimeout(this.liveReadyTimer);
      this.liveReadyTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /** Starts the bounded deadline for WebSocket `onopen`. */
  beginWsOpenDeadline(timeoutMs?: number): void {
    if (this.disposed) return;
    this.clearWsOpenTimer();
    this.clearLiveReadyTimer();
    this.clearRetryTimer();
    this.wsOpened = false;
    this.liveReady = false;
    const ms = Math.max(50, timeoutMs ?? this.wsOpenTimeoutMs);
    this.wsOpenTimer = setTimeout(() => {
      this.wsOpenTimer = null;
      if (this.disposed || this.wsOpened) return;
      this.opts.onHandshakeTimeout?.({
        phase: 'ws_open',
        timeoutMs: ms,
        attempt: this.retryAttempt,
      });
    }, ms);
  }

  /** Marks WebSocket as open and optionally starts the `live.ready` handshake deadline. */
  markWsOpened(options?: { startReadyDeadline?: boolean; readyTimeoutMs?: number }): void {
    if (this.disposed) return;
    this.wsOpened = true;
    this.clearWsOpenTimer();
    this.clearRetryTimer();
    if (options?.startReadyDeadline !== false) {
      this.beginLiveReadyDeadline(options?.readyTimeoutMs);
    }
  }

  /** Starts the bounded deadline for receiving `live.ready` (primary WS or WS fallback). */
  beginLiveReadyDeadline(timeoutMs?: number): void {
    if (this.disposed) return;
    this.clearLiveReadyTimer();
    this.clearRetryTimer();
    this.liveReady = false;
    const ms = Math.max(50, timeoutMs ?? this.liveReadyTimeoutMs);
    this.liveReadyTimer = setTimeout(() => {
      this.liveReadyTimer = null;
      if (this.disposed || this.liveReady) return;
      this.opts.onHandshakeTimeout?.({
        phase: 'live_ready',
        timeoutMs: ms,
        attempt: this.retryAttempt,
      });
    }, ms);
  }

  /** Marks `live.ready` received, clearing handshake deadlines and resetting retry budget. */
  markLiveReady(): void {
    if (this.disposed) return;
    this.liveReady = true;
    this.clearWsOpenTimer();
    this.clearLiveReadyTimer();
    this.clearRetryTimer();
    this.retryAttempt = 0;
  }

  /** Records a fatal `live.error` code so subsequent socket closures skip retries. */
  markFatalError(code: string): void {
    this.fatalErrorCode = code;
    this.clearWsOpenTimer();
    this.clearLiveReadyTimer();
    this.clearRetryTimer();
  }

  /**
   * Claims the one-shot WebRTC -> WebSocket fallback transition.
   * Returns `true` if fallback should proceed, `false` if already triggered or disposed.
   */
  beginFallbackToWebSocket(reason: string): boolean {
    if (this.disposed || this.fallbackTriggered) {
      return false;
    }
    this.fallbackTriggered = true;
    this.clearRetryTimer();
    this.opts.onFallbackTransition?.({
      reason,
      from: 'webrtc',
      to: 'websocket',
    });
    return true;
  }

  /**
   * Evaluates a WebSocket close or handshake timeout and schedules bounded backoff retry
   * when retryable, or emits `onExhausted` once retry budget is spent.
   */
  handleWebSocketDisconnect(params: {
    code: number;
    reason: string;
    isTimeout?: boolean;
    errorCode?: string;
  }): WebSocketDisconnectOutcome {
    if (this.disposed) return 'ignored';
    this.clearWsOpenTimer();
    this.clearLiveReadyTimer();

    if (this.fatalErrorCode && isFatalLiveErrorCode(this.fatalErrorCode)) {
      return 'fatal';
    }
    const fatalCloseErrorCode = !params.isTimeout
      ? getFatalLiveErrorCodeForCloseCode(params.code)
      : null;
    if (fatalCloseErrorCode) {
      this.fatalErrorCode = fatalCloseErrorCode;
      this.clearRetryTimer();
      return 'fatal';
    }
    if (!params.isTimeout && isNormalWebSocketCloseCode(params.code)) {
      return 'normal_close';
    }

    if (this.retryAttempt >= this.maxRetries) {
      this.clearRetryTimer();
      this.opts.onExhausted?.({
        attempt: this.retryAttempt,
        maxRetries: this.maxRetries,
        reason: params.reason,
        ...(params.errorCode ? { code: params.errorCode } : {}),
      });
      return 'exhausted';
    }

    this.retryAttempt += 1;
    const attempt = this.retryAttempt;
    const delayMs = computeRetryBackoffDelayMs(attempt, {
      baseDelayMs: this.retryBaseDelayMs,
      maxDelayMs: this.retryMaxDelayMs,
      jitterRatio: this.retryJitterRatio,
      random: this.random,
    });

    this.clearRetryTimer();
    this.opts.onScheduleRetry?.({
      attempt,
      maxRetries: this.maxRetries,
      delayMs,
      reason: params.reason,
    });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed) return;
      this.opts.onRetryDue?.({
        attempt,
        maxRetries: this.maxRetries,
        reason: params.reason,
      });
    }, delayMs);

    return 'retrying';
  }

  /** Disposes the supervisor and cancels all pending timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWsOpenTimer();
    this.clearLiveReadyTimer();
    this.clearRetryTimer();
  }
}

type WebSocketReadinessState = 'pending' | 'open' | 'failed';

/**
 * Tracks active-attempt WebSocket startup readiness across automatic retries.
 * Unlike a single-shot latch, transient disconnects during retry keep waiters
 * pending until either a retried attempt opens or a terminal failure occurs.
 */
export class WebSocketReadinessTracker {
  private attemptId = 0;
  private state: WebSocketReadinessState = 'pending';
  private waiters: Array<(ready: boolean) => void> = [];

  get currentAttempt(): number {
    return this.attemptId;
  }

  get currentState(): WebSocketReadinessState {
    return this.state;
  }

  /** Starts a new connection attempt and resets readiness to pending (unless terminally failed). */
  beginAttempt(): number {
    if (this.state === 'failed') {
      return this.attemptId;
    }
    this.attemptId += 1;
    this.state = 'pending';
    return this.attemptId;
  }

  /** Marks the given attempt as open and resolves all pending waiters with `true`. */
  markOpened(attempt: number): boolean {
    if (this.state === 'failed' || attempt !== this.attemptId) {
      return false;
    }
    this.state = 'open';
    this.flushWaiters(true);
    return true;
  }

  /**
   * Marks the given attempt as transiently disconnected while a retry is pending.
   * Keeps waiters pending so a subsequent retried attempt can satisfy readiness.
   */
  markRetrying(attempt: number): boolean {
    if (this.state === 'failed' || attempt !== this.attemptId) {
      return false;
    }
    this.state = 'pending';
    return true;
  }

  /** Marks startup readiness as terminally failed and resolves all pending waiters with `false`. */
  markTerminalFailure(): void {
    if (this.state === 'failed') return;
    this.state = 'failed';
    this.flushWaiters(false);
  }

  /**
   * Resolves `true` once the active attempt is open, or `false` if startup
   * terminates (retries exhausted, fatal error, normal close, or session disposed).
   */
  waitUntilReady(): Promise<boolean> {
    if (this.state === 'open') {
      return Promise.resolve(true);
    }
    if (this.state === 'failed') {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private flushWaiters(ready: boolean): void {
    if (this.waiters.length === 0) return;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const resolve of pending) {
      resolve(ready);
    }
  }
}
