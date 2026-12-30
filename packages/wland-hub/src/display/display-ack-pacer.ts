import { WebSocket } from 'ws';

const MAX_VIEWER_ACK_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_BACKPRESSURE_ACK_RETRIES = 10;
const MAX_DEFERRED_SHADOW_ACKS = 64;
const DEFAULT_PIXEL_SHED_LOW_WATER_BYTES = 1 * 1024 * 1024;
const DEFAULT_PIXEL_SHED_DRAIN_CHECK_MS = 50;
const DEFAULT_SHADOW_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PENDING_UPSTREAM_FRAMES = 256;
const DEFAULT_MAX_PENDING_UPSTREAM_BYTES = 4 * 1024 * 1024;
const DEFAULT_UPSTREAM_RECONNECT_BASE_DELAY_MS = 100;
const DEFAULT_UPSTREAM_RECONNECT_MAX_DELAY_MS = 5_000;
const DEFAULT_MAX_UPSTREAM_RECONNECT_ATTEMPTS = 8;

interface PacerViewerLike {
  id: number;
  clientId: string;
  ws: WebSocket;
  syncedSent: boolean;
  suspended: boolean;
  sheddingPixels: boolean;
}

interface DisplayMuxResolvedConfig {
  handshakeTimeoutMs: number;
  maxPendingUpstreamFrames: number;
  maxPendingUpstreamBytes: number;
  deferredShadowAckDeadlineMs: number;
  pixelShedHighWaterBytes: number;
  pixelShedLowWaterBytes: number;
  pixelShedDrainCheckMs: number;
  shadowMaxBufferedBytes: number;
  shadowLowWaterBytes: number;
  upstreamReconnectBaseDelayMs: number;
  upstreamReconnectMaxDelayMs: number;
  maxUpstreamReconnectAttempts: number;
}

interface DisplayAckPacerDeps {
  config: DisplayMuxResolvedConfig;
  isShadowViewer: (clientId: string) => boolean;
  isClosing: () => boolean;
  hasUpstream: () => boolean;
  getViewer: (viewerId: number) => PacerViewerLike | undefined;
  allViewers: () => Iterable<PacerViewerLike>;
  checkViewerBufferLimit: (viewer: PacerViewerLike) => boolean;
  replaySurfaceBuffersTo: (viewer: PacerViewerLike) => void;
  sendToUpstream: (payload: Buffer) => void;
  log: (msg: string) => void;
}

function positiveIntOption(value: number | undefined, fallback: number, round = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  return round ? Math.round(value) : Math.floor(value);
}

function nonNegativeIntOption(value: number | undefined, fallback: number, round = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return round ? Math.round(value) : Math.floor(value);
}

export function resolveDisplayMuxConfig(options: {
  handshakeTimeoutMs?: number;
  maxPendingUpstreamFrames?: number;
  maxPendingUpstreamBytes?: number;
  deferredShadowAckDeadlineMs?: number;
  pixelShedHighWaterBytes?: number;
  pixelShedLowWaterBytes?: number;
  pixelShedDrainCheckMs?: number;
  shadowMaxBufferedBytes?: number;
  upstreamReconnectBaseDelayMs?: number;
  upstreamReconnectMaxDelayMs?: number;
  maxUpstreamReconnectAttempts?: number;
}): DisplayMuxResolvedConfig {
  const pixelShedHighWaterBytes = positiveIntOption(
    options.pixelShedHighWaterBytes,
    MAX_VIEWER_ACK_BUFFERED_BYTES,
  );
  const defaultLow = Math.min(
    DEFAULT_PIXEL_SHED_LOW_WATER_BYTES,
    Math.floor(pixelShedHighWaterBytes / 4),
  );
  const pixelShedLowWaterBytes = Math.min(
    nonNegativeIntOption(options.pixelShedLowWaterBytes, defaultLow),
    pixelShedHighWaterBytes,
  );
  const shadowMaxBufferedBytes = positiveIntOption(
    options.shadowMaxBufferedBytes,
    DEFAULT_SHADOW_MAX_BUFFERED_BYTES,
  );
  const upstreamReconnectBaseDelayMs = positiveIntOption(
    options.upstreamReconnectBaseDelayMs,
    DEFAULT_UPSTREAM_RECONNECT_BASE_DELAY_MS,
    true,
  );
  return {
    handshakeTimeoutMs: positiveIntOption(
      options.handshakeTimeoutMs,
      DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS,
      true,
    ),
    maxPendingUpstreamFrames: positiveIntOption(
      options.maxPendingUpstreamFrames,
      DEFAULT_MAX_PENDING_UPSTREAM_FRAMES,
    ),
    maxPendingUpstreamBytes: positiveIntOption(
      options.maxPendingUpstreamBytes,
      DEFAULT_MAX_PENDING_UPSTREAM_BYTES,
    ),
    deferredShadowAckDeadlineMs: nonNegativeIntOption(options.deferredShadowAckDeadlineMs, 32, true),
    pixelShedHighWaterBytes,
    pixelShedLowWaterBytes,
    pixelShedDrainCheckMs: Math.max(
      1,
      positiveIntOption(options.pixelShedDrainCheckMs, DEFAULT_PIXEL_SHED_DRAIN_CHECK_MS, true),
    ),
    shadowMaxBufferedBytes,
    shadowLowWaterBytes: Math.floor(shadowMaxBufferedBytes / 2),
    upstreamReconnectBaseDelayMs,
    upstreamReconnectMaxDelayMs: Math.max(
      upstreamReconnectBaseDelayMs,
      positiveIntOption(
        options.upstreamReconnectMaxDelayMs,
        DEFAULT_UPSTREAM_RECONNECT_MAX_DELAY_MS,
        true,
      ),
    ),
    maxUpstreamReconnectAttempts: nonNegativeIntOption(
      options.maxUpstreamReconnectAttempts,
      DEFAULT_MAX_UPSTREAM_RECONNECT_ATTEMPTS,
    ),
  };
}

/**
 * Cohesive FRAME_ACK pacing, shadow ACK deferral watchdog, per-viewer pixel shedding,
 * and 64 MiB hard drop-old-frames shadow viewer memory cap extracted from DisplayMux.
 */
export class DisplayAckPacer {
  readonly ackedSerials = new Set<string>();
  readonly deferredShadowAcks = new Map<string, Buffer>();
  readonly deferredShadowAckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly sheddingDrainTimers = new Map<number, ReturnType<typeof setTimeout>>();
  pendingBackpressureAcks: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> = [];

  private readonly deps: DisplayAckPacerDeps;

  constructor(deps: DisplayAckPacerDeps) {
    this.deps = deps;
  }

  getHighWaterBytes(viewer: PacerViewerLike): number {
    return this.deps.isShadowViewer(viewer.clientId)
      ? this.deps.config.shadowMaxBufferedBytes
      : this.deps.config.pixelShedHighWaterBytes;
  }

  getLowWaterBytes(viewer: PacerViewerLike): number {
    return this.deps.isShadowViewer(viewer.clientId)
      ? this.deps.config.shadowLowWaterBytes
      : this.deps.config.pixelShedLowWaterBytes;
  }

  hasSyncedRealViewer(): boolean {
    for (const v of this.deps.allViewers()) {
      if (
        !this.deps.isShadowViewer(v.clientId) &&
        v.syncedSent &&
        !v.suspended &&
        v.ws.readyState === WebSocket.OPEN
      ) {
        return true;
      }
    }
    return false;
  }

  hasBackpressuredRealViewer(): boolean {
    for (const v of this.deps.allViewers()) {
      if (
        !this.deps.isShadowViewer(v.clientId) &&
        v.syncedSent &&
        !v.suspended &&
        v.ws.readyState === WebSocket.OPEN &&
        v.ws.bufferedAmount > MAX_VIEWER_ACK_BUFFERED_BYTES
      ) {
        return true;
      }
    }
    return false;
  }

  shouldDropShadowPixelFrame(viewer: PacerViewerLike): boolean {
    if (!this.deps.isShadowViewer(viewer.clientId)) return false;
    if (viewer.ws.bufferedAmount <= this.deps.config.shadowMaxBufferedBytes) return false;
    if (!viewer.sheddingPixels) {
      viewer.sheddingPixels = true;
      this.deps.log(
        `[hi0-mux] viewer[${viewer.id}] shadow cap reached (buffered=${viewer.ws.bufferedAmount}B > ${this.deps.config.shadowMaxBufferedBytes}B); dropping old pixel frames`,
      );
      this.scheduleSheddingDrainCheck(viewer);
    }
    return true;
  }

  reset(): void {
    this.ackedSerials.clear();
    this.deferredShadowAcks.clear();
    this.clearDeferredShadowAckTimers();
    this.clearBackpressureTimersForViewer();
    this.clearSheddingDrainTimers();
  }

  clearDeferredShadowAckTimers(): void {
    for (const timer of this.deferredShadowAckTimers.values()) clearTimeout(timer);
    this.deferredShadowAckTimers.clear();
  }

  clearBackpressureTimersForViewer(viewerId?: number): void {
    const keep: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> = [];
    for (const entry of this.pendingBackpressureAcks) {
      if (viewerId === undefined || entry.viewerId === viewerId) clearTimeout(entry.timer);
      else keep.push(entry);
    }
    this.pendingBackpressureAcks = keep;
  }

  clearSheddingDrainTimers(viewerId?: number): void {
    if (viewerId !== undefined) {
      const timer = this.sheddingDrainTimers.get(viewerId);
      if (timer) {
        clearTimeout(timer);
        this.sheddingDrainTimers.delete(viewerId);
      }
      return;
    }
    for (const timer of this.sheddingDrainTimers.values()) clearTimeout(timer);
    this.sheddingDrainTimers.clear();
    for (const viewer of this.deps.allViewers()) viewer.sheddingPixels = false;
  }

  scheduleSheddingDrainCheck(viewer: PacerViewerLike): void {
    if (this.deps.isClosing() || !this.deps.hasUpstream() || !viewer.sheddingPixels) return;
    if (this.sheddingDrainTimers.has(viewer.id)) return;
    const timer = setTimeout(() => {
      this.sheddingDrainTimers.delete(viewer.id);
      if (this.deps.isClosing() || !this.deps.hasUpstream()) return;
      const current = this.deps.getViewer(viewer.id);
      if (!current || !current.sheddingPixels) return;
      if (current.ws.readyState !== WebSocket.OPEN) {
        current.sheddingPixels = false;
        return;
      }
      if (!this.deps.checkViewerBufferLimit(current)) return;
      if (current.ws.bufferedAmount <= this.getLowWaterBytes(current)) {
        current.sheddingPixels = false;
        this.deps.log(
          `[hi0-mux] viewer[${current.id}] pixel shedding exited (drain check, buffered=${current.ws.bufferedAmount}B)`,
        );
        if (!current.suspended && current.syncedSent) {
          this.deps.replaySurfaceBuffersTo(current);
        }
        return;
      }
      this.scheduleSheddingDrainCheck(current);
    }, this.deps.config.pixelShedDrainCheckMs);
    timer.unref?.();
    this.sheddingDrainTimers.set(viewer.id, timer);
  }

  private markAcked(key: string): void {
    this.ackedSerials.add(key);
    this.deferredShadowAcks.delete(key);
    const timer = this.deferredShadowAckTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.deferredShadowAckTimers.delete(key);
    }
    if (this.ackedSerials.size > 4096) {
      const oldest = this.ackedSerials.values().next().value;
      if (oldest) this.ackedSerials.delete(oldest);
    }
  }

  flushDeferredShadowAcks(): void {
    const out: Buffer[] = [];
    for (const [key, frame] of this.deferredShadowAcks.entries()) {
      if (this.ackedSerials.has(key)) continue;
      this.markAcked(key);
      out.push(frame);
    }
    this.deferredShadowAcks.clear();
    this.clearDeferredShadowAckTimers();
    if (out.length > 0) {
      this.deps.sendToUpstream(out.length === 1 ? out[0] : Buffer.concat(out));
    }
  }

  private scheduleDeferredShadowAckFallback(key: string, attempt = 0): void {
    const deadlineMs = this.deps.config.deferredShadowAckDeadlineMs;
    if (deadlineMs <= 0 || this.deferredShadowAckTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.deferredShadowAckTimers.delete(key);
      if (this.deps.isClosing() || !this.deps.hasUpstream() || this.ackedSerials.has(key)) return;
      const frame = this.deferredShadowAcks.get(key);
      if (!frame) return;
      if (this.hasBackpressuredRealViewer() && attempt < MAX_BACKPRESSURE_ACK_RETRIES) {
        this.scheduleDeferredShadowAckFallback(key, attempt + 1);
        return;
      }
      this.markAcked(key);
      this.deps.sendToUpstream(frame);
    }, deadlineMs);
    timer.unref?.();
    this.deferredShadowAckTimers.set(key, timer);
  }

  private scheduleBackpressuredAck(
    viewer: PacerViewerLike,
    key: string,
    frame: Buffer,
    attempt = 0,
  ): void {
    const entry: { timer: ReturnType<typeof setTimeout>; viewerId: number } = {
      viewerId: viewer.id,
      timer: setTimeout(() => {
        this.pendingBackpressureAcks = this.pendingBackpressureAcks.filter((e) => e !== entry);
        if (this.deps.isClosing() || !this.deps.hasUpstream() || this.ackedSerials.has(key)) return;
        const stillAlive = this.deps.getViewer(viewer.id);
        if (!stillAlive || stillAlive.ws.readyState !== WebSocket.OPEN) {
          if (!this.hasSyncedRealViewer() && this.deferredShadowAcks.size > 0) {
            this.flushDeferredShadowAcks();
          }
          return;
        }
        if (
          stillAlive.ws.bufferedAmount > MAX_VIEWER_ACK_BUFFERED_BYTES &&
          attempt < MAX_BACKPRESSURE_ACK_RETRIES
        ) {
          this.scheduleBackpressuredAck(stillAlive, key, frame, attempt + 1);
          return;
        }
        this.markAcked(key);
        this.deps.sendToUpstream(frame);
      }, 32),
    };
    this.pendingBackpressureAcks.push(entry);
  }

  handleAck(viewer: PacerViewerLike, frame: Buffer): Buffer | null {
    const isShadow = this.deps.isShadowViewer(viewer.clientId);
    const key = `${frame.readUInt32LE(1)}:${frame.readUInt32LE(5)}`;
    if (this.ackedSerials.has(key)) return null;
    if (isShadow && this.hasSyncedRealViewer()) {
      if (!this.deferredShadowAcks.has(key)) {
        this.deferredShadowAcks.set(key, Buffer.from(frame));
        this.scheduleDeferredShadowAckFallback(key);
        if (this.deferredShadowAcks.size > MAX_DEFERRED_SHADOW_ACKS) {
          const oldestEntry = this.deferredShadowAcks.entries().next().value;
          if (oldestEntry) {
            const [oldestKey, oldestFrame] = oldestEntry;
            this.markAcked(oldestKey);
            return oldestFrame;
          }
        }
      }
      return null;
    }
    if (!isShadow && viewer.ws.bufferedAmount > MAX_VIEWER_ACK_BUFFERED_BYTES) {
      this.scheduleBackpressuredAck(viewer, key, Buffer.from(frame));
      return null;
    }
    this.markAcked(key);
    return frame;
  }
}
