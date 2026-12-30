import { createHash } from 'node:crypto';
import type { LiveVoiceEngineMode } from './live-voice-types.js';

export const LIVE_PRECONNECT_MAX_AGE_MS = 10_000;
export const LIVE_PRECREATED_TICKET_MAX_AGE_MS = 25_000;

/**
 * Deterministic one-way fingerprint for Live API credentials (`apiKey` + normalized `baseUrl`)
 * so a pre-created interaction ticket is never reused across API key or endpoint changes.
 */
export function computeLiveCredentialFingerprint(apiKey: string, baseUrl?: string): string {
  return createHash('sha256')
    .update(apiKey.trim())
    .update('\0')
    .update((baseUrl ?? '').trim())
    .digest('hex');
}

export interface PrecreatedLiveInteractionTicket {
  readonly interactionId: string;
  readonly model: LiveVoiceEngineMode;
  readonly voice: string;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly networkGeneration: number;
  readonly bootstrapMode?: boolean;
  readonly bootstrapLocale?: 'zh-Hans' | 'en';
  readonly credentialFingerprint?: string;
}

export interface LivePreconnectPoolOptions {
  /** Maximum age before rotating a warm TLS/HTTP preconnect entry (default 10s, avoiding 15s server half-close race). */
  maxPreconnectAgeMs?: number;
  /** Maximum lifetime for a single-use pre-created WebRTC interaction ticket (default 25s). */
  ticketTtlMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
  /** Optional lightweight warm-up probe (e.g. HEAD/OPTIONS keep-alive warm request). */
  warmEndpoint?: (signal: AbortSignal) => Promise<void>;
}

/**
 * Two-stage zero-wait Live connection pool (inspired by `openai/openai-live-esp32`
 * `preconnect.hpp` + `instant_connect.hpp`):
 * 1. Maintains a warm connection generation rotated every 10s so idle connections never race
 *    the upstream 15s half-close window.
 * 2. Caches at most one single-use pre-created `POST /v1beta/interactions` ticket per session
 *    (e.g. prepared during Act 0 while the user unlocks audio), immediately invalidated on
 *    network change, expiry, or consumption.
 */
export class LivePreconnectPool {
  private readonly maxPreconnectAgeMs: number;
  private readonly ticketTtlMs: number;
  private readonly now: () => number;
  private readonly warmEndpoint?: (signal: AbortSignal) => Promise<void>;

  private networkGeneration = 0;
  private lastWarmAt = 0;
  private rotationTimer: ReturnType<typeof setInterval> | null = null;
  private activeWarm: {
    generation: number;
    abort: AbortController;
    promise: Promise<boolean>;
  } | null = null;
  private ticket: PrecreatedLiveInteractionTicket | null = null;
  private disposed = false;

  constructor(options?: LivePreconnectPoolOptions) {
    this.maxPreconnectAgeMs = Math.max(
      1_000,
      options?.maxPreconnectAgeMs ?? LIVE_PRECONNECT_MAX_AGE_MS,
    );
    this.ticketTtlMs = Math.max(
      1_000,
      options?.ticketTtlMs ?? LIVE_PRECREATED_TICKET_MAX_AGE_MS,
    );
    this.now = options?.now ?? (() => Date.now());
    this.warmEndpoint = options?.warmEndpoint;
  }

  get currentNetworkGeneration(): number {
    return this.networkGeneration;
  }

  /** Trigger an immediate warm-up if the current warm slot is absent or past the 10s rotation threshold. */
  async ensureWarm(): Promise<boolean> {
    if (this.disposed || !this.warmEndpoint) return false;
    const elapsed = this.now() - this.lastWarmAt;
    if (this.lastWarmAt > 0 && elapsed < this.maxPreconnectAgeMs) {
      return false;
    }
    const generation = this.networkGeneration;
    if (this.activeWarm && this.activeWarm.generation === generation) {
      return this.activeWarm.promise;
    }
    this.activeWarm?.abort.abort();
    const ctrl = new AbortController();
    const warmEndpoint = this.warmEndpoint;
    let resolvePromise!: (value: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolvePromise = resolve;
    });
    const entry = { generation, abort: ctrl, promise };
    this.activeWarm = entry;
    void (async () => {
      let ok = false;
      try {
        await warmEndpoint(ctrl.signal);
        if (!ctrl.signal.aborted && !this.disposed && this.networkGeneration === generation) {
          this.lastWarmAt = this.now();
          ok = true;
        }
      } catch {
        ok = false;
      } finally {
        if (this.activeWarm === entry) {
          this.activeWarm = null;
        }
        resolvePromise(ok);
      }
    })();
    return promise;
  }

  /** Start background 10s proactive rotation while awaiting voice start. */
  startRotation(options?: { immediate?: boolean }): void {
    if (this.disposed || this.rotationTimer || !this.warmEndpoint) return;
    if (options?.immediate !== false) {
      void this.ensureWarm();
    }
    this.rotationTimer = setInterval(() => {
      if (this.disposed) {
        this.stopRotation();
        return;
      }
      void this.ensureWarm();
    }, this.maxPreconnectAgeMs);
    this.rotationTimer.unref?.();
  }

  stopRotation(): void {
    if (this.rotationTimer) {
      clearInterval(this.rotationTimer);
      this.rotationTimer = null;
    }
    this.activeWarm?.abort.abort();
    this.activeWarm = null;
  }

  /** Store a single-use pre-created WebRTC interaction ticket bound to the current network generation. */
  storeTicket(input: {
    interactionId: string;
    model: LiveVoiceEngineMode;
    voice: string;
    sessionId: string;
    bootstrapMode?: boolean;
    bootstrapLocale?: 'zh-Hans' | 'en';
    credentialFingerprint?: string;
  }): PrecreatedLiveInteractionTicket {
    const ticket: PrecreatedLiveInteractionTicket = {
      interactionId: input.interactionId,
      model: input.model,
      voice: input.voice,
      sessionId: input.sessionId,
      createdAt: this.now(),
      networkGeneration: this.networkGeneration,
      ...(input.bootstrapMode !== undefined ? { bootstrapMode: input.bootstrapMode } : {}),
      ...(input.bootstrapLocale !== undefined ? { bootstrapLocale: input.bootstrapLocale } : {}),
      ...(input.credentialFingerprint !== undefined
        ? { credentialFingerprint: input.credentialFingerprint }
        : {}),
    };
    this.ticket = ticket;
    return ticket;
  }

  /**
   * Consume the cached ticket at most once if it matches session (or any accepted alternate),
   * model, voice, bootstrap mode/locale, credential fingerprint, network generation, and TTL.
   * Always clears any expired or mismatched ticket in a single atomic pass.
   */
  takeTicket(match: {
    sessionId: string;
    alternateSessionIds?: readonly string[];
    model: LiveVoiceEngineMode;
    voice: string;
    bootstrapMode?: boolean;
    bootstrapLocale?: 'zh-Hans' | 'en';
    credentialFingerprint?: string;
  }): PrecreatedLiveInteractionTicket | null {
    const existing = this.ticket;
    if (!existing) return null;
    this.ticket = null;
    const ageMs = this.now() - existing.createdAt;
    const sessionMatches =
      existing.sessionId === match.sessionId ||
      Boolean(match.alternateSessionIds?.includes(existing.sessionId));
    const bootstrapMatches = Boolean(existing.bootstrapMode) === Boolean(match.bootstrapMode);
    const localeMatches =
      !match.bootstrapMode ||
      existing.bootstrapLocale === undefined ||
      (existing.bootstrapLocale === (match.bootstrapLocale ?? 'en'));
    const credsMatch =
      !existing.credentialFingerprint ||
      !match.credentialFingerprint ||
      existing.credentialFingerprint === match.credentialFingerprint;
    if (
      ageMs < 0 ||
      ageMs > this.ticketTtlMs ||
      existing.networkGeneration !== this.networkGeneration ||
      !sessionMatches ||
      !bootstrapMatches ||
      !localeMatches ||
      !credsMatch ||
      existing.model !== match.model ||
      existing.voice !== match.voice
    ) {
      return null;
    }
    return existing;
  }

  /** Invalidate warm slots & tickets on network switch or explicit reset. */
  invalidateAll(): void {
    this.networkGeneration += 1;
    this.lastWarmAt = 0;
    this.ticket = null;
    this.activeWarm?.abort.abort();
    this.activeWarm = null;
  }

  dispose(): void {
    this.disposed = true;
    this.stopRotation();
    this.ticket = null;
  }
}
