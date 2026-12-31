import { WebSocket } from 'ws';
import {
  DEFAULT_MAX_TOTAL_SURFACE_BUFFER_BYTES,
  DisplayProtocolLedger,
  FRAME_ACK,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_CALL,
  FRAME_COMMIT,
  FRAME_CONN_CLOSE,
  FRAME_CONN_OPEN,
  FRAME_EVENT,
  FRAME_FEATURE,
  FRAME_HANDLE_CLOSE,
  FRAME_HANDLE_OPEN,
  FRAME_SURFACE,
  MAX_SURFACE_BUFFER_BYTES,
  splitStreamV2Frames,
} from './display-mux-ledger.js';
import {
  createViewerReplayState,
  holdLiveFramesDuringReplay,
  promotePendingLiveToReplayQueue,
  type ViewerReplayState,
} from './display-mux-replay.js';

export {
  DisplayProtocolLedger,
  FRAME_ACK,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_CALL,
  FRAME_COMMIT,
  FRAME_CONN_CLOSE,
  FRAME_CONN_OPEN,
  FRAME_EVENT,
  FRAME_FEATURE,
  FRAME_HANDLE_CLOSE,
  FRAME_HANDLE_OPEN,
  FRAME_SURFACE,
  splitStreamV2Frames,
};

// CALL opcodes allowed even in read-only mode (includes CALL 41 set_keymap from wland v0.1.0-261208)
const SETUP_CALL_OPS = new Set([1, 2, 3, 4, 5, 16, 30, 33, 41]);
// Per-viewer viewport geometry CALL opcodes (cached per viewer to prevent secondary tabs clobbering active bounds)
const VIEWPORT_CALL_OPS = new Set([3, 4, 30]);
// Active user interaction CALL opcodes that promote a viewer to own the shared upstream viewport/bounds
// (includes wl_touch CALL 35-38 and browser-to-Wayland HTML DnD CALL 39-40)
const ACTIVE_VIEWER_OPS = new Set([6, 8, 11, 12, 13, 15, 19, 20, 21, 23, 29, 32, 34, 35, 36, 37, 38, 39, 40]);

const SHADOW_VIEWER_CLIENT_ID = '__hi0_shadow__';
const MAX_VIEWER_ACK_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_PIXEL_SHED_HIGH_WATER_BYTES = MAX_VIEWER_ACK_BUFFERED_BYTES;
const DEFAULT_PIXEL_SHED_LOW_WATER_BYTES = 1 * 1024 * 1024;
const DEFAULT_PIXEL_SHED_DRAIN_CHECK_MS = 50;
const MAX_BACKPRESSURE_ACK_RETRIES = 10;
const DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_PENDING_UPSTREAM_FRAMES = 256;
const DEFAULT_MAX_PENDING_UPSTREAM_BYTES = 4 * 1024 * 1024;

function buildSetSuspendedCallFrame(suspended: boolean): Buffer {
  const buf = Buffer.alloc(11);
  buf[0] = FRAME_CALL;
  buf.writeUInt16LE(5, 1);
  buf.writeUInt32LE(4, 3);
  buf.writeUInt32LE(suspended ? 1 : 0, 7);
  return buf;
}
const MAX_DEFERRED_SHADOW_ACKS = 64;

interface ViewerRecord {
  id: number;
  clientId: string;
  ws: WebSocket;
  syncedSent: boolean;
  /** True when the viewer sent wland set_suspended(1) (e.g. hidden tab or backgrounded Hi0.app). */
  suspended: boolean;
  /** True when pixel frames are being shed due to outbound WebSocket backpressure. */
  sheddingPixels: boolean;
  /** Active paced surface buffer replay queue, if draining retained frames. */
  replayState: ViewerReplayState | null;
  /** True only if this viewer was attached before any upstream frames were ingested. */
  receivesInitialStream: boolean;
  lastDprFrame?: Buffer;
  lastDesktopFrame?: Buffer;
  lastBoundsFrame?: Buffer;
}

export interface DisplayMuxOptions {
  upstreamWsUrl: string;
  canForwardInput: (clientId: string) => boolean;
  createUpstream?: (url: string) => WebSocket;
  log?: (msg: string) => void;
  /**
   * Max ms to wait for the upstream WebSocket opening handshake before aborting (default 5000ms).
   */
  handshakeTimeoutMs?: number;
  /**
   * Max queued pre-open frames while upstream is CONNECTING before aborting (default 256).
   */
  maxPendingUpstreamFrames?: number;
  /**
   * Max queued pre-open bytes while upstream is CONNECTING before aborting (default 4 MiB).
   */
  maxPendingUpstreamBytes?: number;
  /**
   * Max ms to hold a ShadowCompositor FRAME_ACK waiting for a real UI viewer before flushing it.
   * Prevents occluded/App-Napped macOS WKWebView tabs from throttling Wayland to <1 FPS (default 32ms).
   */
  deferredShadowAckDeadlineMs?: number;
  /**
   * Outbound WebSocket bufferedAmount threshold (bytes) above which a viewer enters pixel-shedding mode (default 4 MiB).
   */
  pixelShedHighWaterBytes?: number;
  /**
   * Outbound WebSocket bufferedAmount threshold (bytes) at or below which a shedding viewer exits shedding mode and resyncs (default 1 MiB).
   */
  pixelShedLowWaterBytes?: number;
  /**
   * Periodic drain check interval (ms) for viewers in pixel-shedding mode so they resync even when upstream is idle (default 50ms).
   */
  pixelShedDrainCheckMs?: number;
  /**
   * Outbound WebSocket byte ceiling used while pacing surface replay frames (default 75% of pixelShedHighWaterBytes, i.e. 3 MiB).
   */
  pixelReplayBudgetBytes?: number;
  /**
   * Max retained buffer bytes per surface in DisplayProtocolLedger (default 6 MiB).
   */
  maxSurfaceBufferBytes?: number;
  /**
   * Max retained buffer bytes across all surfaces in DisplayProtocolLedger (default 16 MiB).
   */
  maxTotalSurfaceBufferBytes?: number;
}

export class DisplayMux {
  private readonly upstreamWsUrl: string;
  private readonly canForwardInput: (clientId: string) => boolean;
  private readonly createUpstream: (url: string) => WebSocket;
  private readonly log: (msg: string) => void;
  private readonly handshakeTimeoutMs: number;
  private readonly maxPendingUpstreamFrames: number;
  private readonly maxPendingUpstreamBytes: number;
  private readonly deferredShadowAckDeadlineMs: number;
  private readonly pixelShedHighWaterBytes: number;
  private readonly pixelShedLowWaterBytes: number;
  private readonly pixelShedDrainCheckMs: number;
  private readonly pixelReplayBudgetBytes: number;
  private readonly maxSurfaceBufferBytes: number;

  private upstream: WebSocket | null = null;
  private upstreamInitSent = false;
  private upstreamFramesReceived = false;
  private upstreamSuspended = false;
  private pendingUpstream: Buffer[] = [];
  private pendingUpstreamBytes = 0;
  private ledger: DisplayProtocolLedger;
  private viewers = new Map<number, ViewerRecord>();
  private activeViewportViewerId: number | null = null;
  private ackedSerials = new Set<string>();
  private deferredShadowAcks = new Map<string, Buffer>();
  private deferredShadowAckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingBackpressureAcks: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> = [];
  private sheddingDrainTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private replayTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private nextViewerId = 1;
  private closing = false;

  constructor(options: DisplayMuxOptions) {
    this.upstreamWsUrl = options.upstreamWsUrl;
    this.canForwardInput = options.canForwardInput;
    this.handshakeTimeoutMs =
      typeof options.handshakeTimeoutMs === 'number' &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? Math.round(options.handshakeTimeoutMs)
        : DEFAULT_UPSTREAM_HANDSHAKE_TIMEOUT_MS;
    this.maxPendingUpstreamFrames =
      typeof options.maxPendingUpstreamFrames === 'number' &&
      Number.isFinite(options.maxPendingUpstreamFrames) &&
      options.maxPendingUpstreamFrames > 0
        ? Math.floor(options.maxPendingUpstreamFrames)
        : DEFAULT_MAX_PENDING_UPSTREAM_FRAMES;
    this.maxPendingUpstreamBytes =
      typeof options.maxPendingUpstreamBytes === 'number' &&
      Number.isFinite(options.maxPendingUpstreamBytes) &&
      options.maxPendingUpstreamBytes > 0
        ? Math.floor(options.maxPendingUpstreamBytes)
        : DEFAULT_MAX_PENDING_UPSTREAM_BYTES;
    this.createUpstream =
      options.createUpstream ??
      ((url) =>
        new WebSocket(url, {
          perMessageDeflate: false,
          handshakeTimeout: this.handshakeTimeoutMs,
        }));
    this.log = options.log ?? (() => {});
    this.deferredShadowAckDeadlineMs =
      typeof options.deferredShadowAckDeadlineMs === 'number' &&
      Number.isFinite(options.deferredShadowAckDeadlineMs)
        ? Math.max(0, Math.round(options.deferredShadowAckDeadlineMs))
        : 32;
    this.pixelShedHighWaterBytes =
      typeof options.pixelShedHighWaterBytes === 'number' &&
      Number.isFinite(options.pixelShedHighWaterBytes) &&
      options.pixelShedHighWaterBytes > 0
        ? Math.floor(options.pixelShedHighWaterBytes)
        : DEFAULT_PIXEL_SHED_HIGH_WATER_BYTES;
    const rawLowWater =
      typeof options.pixelShedLowWaterBytes === 'number' &&
      Number.isFinite(options.pixelShedLowWaterBytes) &&
      options.pixelShedLowWaterBytes >= 0
        ? Math.floor(options.pixelShedLowWaterBytes)
        : Math.min(DEFAULT_PIXEL_SHED_LOW_WATER_BYTES, Math.floor(this.pixelShedHighWaterBytes / 4));
    this.pixelShedLowWaterBytes = Math.min(rawLowWater, this.pixelShedHighWaterBytes);
    this.pixelShedDrainCheckMs =
      typeof options.pixelShedDrainCheckMs === 'number' &&
      Number.isFinite(options.pixelShedDrainCheckMs) &&
      options.pixelShedDrainCheckMs > 0
        ? Math.max(1, Math.round(options.pixelShedDrainCheckMs))
        : DEFAULT_PIXEL_SHED_DRAIN_CHECK_MS;
    const defaultReplayBudget = Math.max(
      this.pixelShedLowWaterBytes,
      Math.floor(this.pixelShedHighWaterBytes * 0.75),
    );
    const rawReplayBudget =
      typeof options.pixelReplayBudgetBytes === 'number' &&
      Number.isFinite(options.pixelReplayBudgetBytes) &&
      options.pixelReplayBudgetBytes > 0
        ? Math.floor(options.pixelReplayBudgetBytes)
        : defaultReplayBudget;
    this.pixelReplayBudgetBytes = Math.min(
      this.pixelShedHighWaterBytes,
      Math.max(this.pixelShedLowWaterBytes, rawReplayBudget),
    );
    this.maxSurfaceBufferBytes =
      typeof options.maxSurfaceBufferBytes === 'number' &&
      Number.isFinite(options.maxSurfaceBufferBytes) &&
      options.maxSurfaceBufferBytes > 0
        ? Math.floor(options.maxSurfaceBufferBytes)
        : MAX_SURFACE_BUFFER_BYTES;
    const maxTotalSurfaceBufferBytes =
      typeof options.maxTotalSurfaceBufferBytes === 'number' &&
      Number.isFinite(options.maxTotalSurfaceBufferBytes) &&
      options.maxTotalSurfaceBufferBytes > 0
        ? Math.floor(options.maxTotalSurfaceBufferBytes)
        : DEFAULT_MAX_TOTAL_SURFACE_BUFFER_BYTES;
    this.ledger = new DisplayProtocolLedger({
      maxSurfaceBufferBytes: this.maxSurfaceBufferBytes,
      maxTotalSurfaceBufferBytes,
    });
  }

  viewerCount(): number {
    return this.viewers.size;
  }

  hasUpstream(): boolean {
    return this.upstream !== null;
  }

  attachViewer(ws: WebSocket, clientId: string): void {
    if (this.closing) {
      ws.close(1001, 'Server shutting down');
      return;
    }

    const viewer: ViewerRecord = {
      id: this.nextViewerId++,
      clientId,
      ws,
      syncedSent: false,
      suspended: false,
      sheddingPixels: false,
      replayState: null,
      receivesInitialStream: !this.upstreamFramesReceived && !this.ledger.isSynced(),
    };
    this.viewers.set(viewer.id, viewer);
    this.log(`[hi0-mux] viewer[${viewer.id}] attached clientId=${clientId} total=${this.viewers.size}`);

    // If upstream is currently suspended (e.g. a hidden tab sent set_suspended(1) before closing),
    // immediately resume upstream wlandr now that an active non-suspended viewer attached!
    if (this.upstream && this.upstreamSuspended) {
      this.upstreamSuspended = false;
      this.sendToUpstream(buildSetSuspendedCallFrame(false));
    }

    // If upstream is already synced, replay full ledger immediately to the late-joining viewer!
    if (this.upstream && this.ledger.isSynced()) {
      this.replayLedgerTo(viewer);
    } else if (!this.upstream) {
      this.openUpstream();
    }

    ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.handleViewerMessage(viewer, buf);
    });

    ws.on('close', () => {
      this.removeViewer(viewer.id, 'closed');
    });

    ws.on('error', () => {
      this.removeViewer(viewer.id, 'errored');
    });
  }

  private removeViewer(viewerId: number, reason: string): void {
    if (!this.viewers.delete(viewerId)) return;
    this.log(`[hi0-mux] viewer[${viewerId}] ${reason} remaining=${this.viewers.size}`);
    this.clearBackpressureTimersForViewer(viewerId);
    this.clearSheddingDrainTimers(viewerId);
    this.clearReplayTimers(viewerId);
    if (this.viewers.size === 0) {
      this.activeViewportViewerId = null;
      this.closeUpstream();
      return;
    }
    if (!this.hasSyncedRealViewer() && this.deferredShadowAcks.size > 0) {
      this.flushDeferredShadowAcks();
    }
    if (this.upstream && this.upstreamSuspended && this.hasUnsuspendedViewer()) {
      this.upstreamSuspended = false;
      this.sendToUpstream(buildSetSuspendedCallFrame(false));
    }
    if (this.activeViewportViewerId === viewerId) {
      const next = this.viewers.values().next().value;
      this.activeViewportViewerId = next ? next.id : null;
      if (next) {
        const replay = this.collectViewerViewportFrames(next);
        if (replay.length > 0) {
          this.sendToUpstream(replay.length === 1 ? replay[0] : Buffer.concat(replay));
        }
      }
    }
  }

  private isShadowViewer(clientId: string): boolean {
    return clientId === SHADOW_VIEWER_CLIENT_ID;
  }

  private hasUnsuspendedViewer(): boolean {
    for (const v of this.viewers.values()) {
      if (!v.suspended && v.ws.readyState === WebSocket.OPEN) {
        return true;
      }
    }
    return false;
  }

  private hasSyncedRealViewer(): boolean {
    for (const v of this.viewers.values()) {
      if (
        !this.isShadowViewer(v.clientId) &&
        v.syncedSent &&
        !v.suspended &&
        v.ws.readyState === WebSocket.OPEN
      ) {
        return true;
      }
    }
    return false;
  }

  private hasBackpressuredRealViewer(): boolean {
    for (const v of this.viewers.values()) {
      if (
        !this.isShadowViewer(v.clientId) &&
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

  private clearDeferredShadowAckTimers(): void {
    for (const timer of this.deferredShadowAckTimers.values()) {
      clearTimeout(timer);
    }
    this.deferredShadowAckTimers.clear();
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

  private flushDeferredShadowAcks(): void {
    const out: Buffer[] = [];
    for (const [key, frame] of this.deferredShadowAcks.entries()) {
      if (this.ackedSerials.has(key)) continue;
      this.markAcked(key);
      out.push(frame);
    }
    this.deferredShadowAcks.clear();
    this.clearDeferredShadowAckTimers();
    if (out.length > 0) {
      this.sendToUpstream(out.length === 1 ? out[0] : Buffer.concat(out));
    }
  }

  private scheduleDeferredShadowAckFallback(key: string, attempt = 0): void {
    if (this.deferredShadowAckDeadlineMs <= 0 || this.deferredShadowAckTimers.has(key)) return;
    const timer = setTimeout(() => {
      this.deferredShadowAckTimers.delete(key);
      if (this.closing || !this.upstream || this.ackedSerials.has(key)) return;
      const frame = this.deferredShadowAcks.get(key);
      if (!frame) return;
      if (this.hasBackpressuredRealViewer() && attempt < MAX_BACKPRESSURE_ACK_RETRIES) {
        this.scheduleDeferredShadowAckFallback(key, attempt + 1);
        return;
      }
      this.markAcked(key);
      this.sendToUpstream(frame);
    }, this.deferredShadowAckDeadlineMs);
    timer.unref?.();
    this.deferredShadowAckTimers.set(key, timer);
  }

  private clearBackpressureTimersForViewer(viewerId?: number): void {
    const keep: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> = [];
    for (const entry of this.pendingBackpressureAcks) {
      if (viewerId === undefined || entry.viewerId === viewerId) {
        clearTimeout(entry.timer);
      } else {
        keep.push(entry);
      }
    }
    this.pendingBackpressureAcks = keep;
  }

  private clearSheddingDrainTimers(viewerId?: number): void {
    if (viewerId !== undefined) {
      const timer = this.sheddingDrainTimers.get(viewerId);
      if (timer) {
        clearTimeout(timer);
        this.sheddingDrainTimers.delete(viewerId);
      }
      return;
    }
    for (const timer of this.sheddingDrainTimers.values()) {
      clearTimeout(timer);
    }
    this.sheddingDrainTimers.clear();
    for (const viewer of this.viewers.values()) {
      viewer.sheddingPixels = false;
    }
  }

  private scheduleSheddingDrainCheck(viewer: ViewerRecord): void {
    if (this.closing || !this.upstream || !viewer.sheddingPixels) return;
    if (this.sheddingDrainTimers.has(viewer.id)) return;
    const timer = setTimeout(() => {
      this.sheddingDrainTimers.delete(viewer.id);
      if (this.closing || !this.upstream) return;
      const current = this.viewers.get(viewer.id);
      if (!current || !current.sheddingPixels) return;
      if (current.ws.readyState !== WebSocket.OPEN) {
        current.sheddingPixels = false;
        return;
      }
      if (!this.checkViewerBufferLimit(current)) return;
      if (current.ws.bufferedAmount <= this.pixelShedLowWaterBytes) {
        current.sheddingPixels = false;
        this.log(
          `[hi0-mux] viewer[${current.id}] pixel shedding exited (drain check, buffered=${current.ws.bufferedAmount}B)`,
        );
        if (!current.suspended && current.syncedSent) {
          this.replaySurfaceBuffersTo(current);
        }
        return;
      }
      this.scheduleSheddingDrainCheck(current);
    }, this.pixelShedDrainCheckMs);
    timer.unref?.();
    this.sheddingDrainTimers.set(viewer.id, timer);
  }

  private scheduleBackpressuredAck(viewer: ViewerRecord, key: string, frame: Buffer, attempt = 0): void {
    const entry: { timer: ReturnType<typeof setTimeout>; viewerId: number } = {
      viewerId: viewer.id,
      timer: setTimeout(() => {
        this.pendingBackpressureAcks = this.pendingBackpressureAcks.filter((e) => e !== entry);
        if (this.closing || !this.upstream || this.ackedSerials.has(key)) return;
        const stillAlive = this.viewers.get(viewer.id);
        if (!stillAlive || stillAlive.ws.readyState !== WebSocket.OPEN) {
          if (!this.hasSyncedRealViewer() && this.deferredShadowAcks.size > 0) {
            this.flushDeferredShadowAcks();
          }
          return;
        }
        if (stillAlive.ws.bufferedAmount > MAX_VIEWER_ACK_BUFFERED_BYTES && attempt < MAX_BACKPRESSURE_ACK_RETRIES) {
          this.scheduleBackpressuredAck(stillAlive, key, frame, attempt + 1);
          return;
        }
        this.markAcked(key);
        this.sendToUpstream(frame);
      }, 32),
    };
    this.pendingBackpressureAcks.push(entry);
  }

  private isViewerAllowedInput(viewerId: number): boolean {
    const v = this.viewers.get(viewerId);
    return v ? this.canForwardInput(v.clientId) : false;
  }

  private collectViewerViewportFrames(viewer: ViewerRecord): Buffer[] {
    const out: Buffer[] = [];
    if (viewer.lastDprFrame) out.push(viewer.lastDprFrame);
    if (viewer.lastDesktopFrame) out.push(viewer.lastDesktopFrame);
    if (viewer.lastBoundsFrame) out.push(viewer.lastBoundsFrame);
    return out;
  }

  close(): void {
    this.closing = true;
    this.closeUpstream();
    for (const v of this.viewers.values()) {
      try {
        v.ws.close(1001, 'Hub closing');
      } catch {
        // Ignore
      }
    }
    this.viewers.clear();
  }

  private clearReplayTimers(viewerId?: number): void {
    if (viewerId !== undefined) {
      const timer = this.replayTimers.get(viewerId);
      if (timer) {
        clearTimeout(timer);
        this.replayTimers.delete(viewerId);
      }
      const viewer = this.viewers.get(viewerId);
      if (viewer) {
        viewer.replayState = null;
      }
      return;
    }
    for (const timer of this.replayTimers.values()) {
      clearTimeout(timer);
    }
    this.replayTimers.clear();
    for (const viewer of this.viewers.values()) {
      viewer.replayState = null;
    }
  }

  private scheduleViewerReplayPump(viewer: ViewerRecord): void {
    if (this.closing || !this.upstream || !viewer.replayState) return;
    if (this.replayTimers.has(viewer.id)) return;
    const timer = setTimeout(() => {
      this.replayTimers.delete(viewer.id);
      if (this.closing || !this.upstream) return;
      const current = this.viewers.get(viewer.id);
      if (!current || !current.replayState) return;
      this.pumpViewerReplay(current);
    }, this.pixelShedDrainCheckMs);
    timer.unref?.();
    this.replayTimers.set(viewer.id, timer);
  }

  private pumpViewerReplay(viewer: ViewerRecord): void {
    const state = viewer.replayState;
    if (!state) return;
    if (this.closing || !this.upstream || !this.viewers.has(viewer.id)) {
      this.clearReplayTimers(viewer.id);
      return;
    }
    if (viewer.ws.readyState !== WebSocket.OPEN || viewer.suspended) {
      this.clearReplayTimers(viewer.id);
      return;
    }
    if (!this.checkViewerBufferLimit(viewer)) return;

    const isShadow = this.isShadowViewer(viewer.clientId);
    const initialBuffered = viewer.ws.bufferedAmount;
    let sentBytesThisPump = 0;

    while (true) {
      if (state.queueHead >= state.queue.length) {
        state.queue.length = 0;
        state.queueHead = 0;
        promotePendingLiveToReplayQueue(state);
        if (state.queue.length === 0) {
          break;
        }
      }

      if (viewer.ws.readyState !== WebSocket.OPEN) {
        this.clearReplayTimers(viewer.id);
        return;
      }
      if (!this.checkViewerBufferLimit(viewer)) return;

      const next = state.queue[state.queueHead]!;
      if (!isShadow) {
        const currentBuffered = viewer.ws.bufferedAmount;
        const effectiveBuffered = Math.max(currentBuffered, initialBuffered + sentBytesThisPump);
        const fitsBudget = effectiveBuffered + next.frame.byteLength <= this.pixelReplayBudgetBytes;
        if (!fitsBudget) {
          const allowSingleOversized =
            sentBytesThisPump === 0 && currentBuffered <= this.pixelShedLowWaterBytes;
          if (!allowSingleOversized) {
            this.scheduleViewerReplayPump(viewer);
            return;
          }
          state.queueHead += 1;
          viewer.ws.send(next.frame, { binary: true });
          sentBytesThisPump += next.frame.byteLength;
          if (
            state.queueHead < state.queue.length ||
            state.pendingLiveBySurface.size > 0 ||
            state.pendingCommits.size > 0
          ) {
            this.scheduleViewerReplayPump(viewer);
            return;
          }
          break;
        }
      }

      state.queueHead += 1;
      viewer.ws.send(next.frame, { binary: true });
      sentBytesThisPump += next.frame.byteLength;
    }

    if (state.sendSyncedOnComplete) {
      const syncedFrame = this.ledger.getSyncedFrame();
      if (syncedFrame && viewer.ws.readyState === WebSocket.OPEN && this.checkViewerBufferLimit(viewer)) {
        viewer.ws.send(syncedFrame, { binary: true });
      }
    }
    if (state.markSyncedOnComplete && this.viewers.has(viewer.id)) {
      viewer.syncedSent = true;
    }
    this.clearReplayTimers(viewer.id);
  }

  private replaySurfaceBuffersTo(
    viewer: ViewerRecord,
    options?: { sendSyncedOnComplete?: boolean; markSyncedOnComplete?: boolean },
  ): void {
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.checkViewerBufferLimit(viewer)) return;
    const prevTimer = this.replayTimers.get(viewer.id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      this.replayTimers.delete(viewer.id);
    }
    viewer.replayState = createViewerReplayState(this.ledger.buildSurfaceBufferEntries(), options);
    this.pumpViewerReplay(viewer);
  }

  private replayLedgerTo(viewer: ViewerRecord): void {
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.checkViewerBufferLimit(viewer)) return;
    const metadataFrames = this.ledger.buildMetadataSnapshotFrames();
    for (const frame of metadataFrames) {
      if (viewer.ws.readyState !== WebSocket.OPEN) return;
      if (!this.checkViewerBufferLimit(viewer)) return;
      viewer.ws.send(frame, { binary: true });
    }
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.checkViewerBufferLimit(viewer)) return;
    this.replaySurfaceBuffersTo(viewer, {
      sendSyncedOnComplete: true,
      markSyncedOnComplete: true,
    });
  }

  private checkViewerBufferLimit(viewer: ViewerRecord): boolean {
    if (
      !this.isShadowViewer(viewer.clientId) &&
      viewer.ws.bufferedAmount > 32 * 1024 * 1024
    ) {
      this.removeViewer(viewer.id, 'stalled (>32MiB buffered)');
      try {
        viewer.ws.close(1008, 'Viewer bufferedAmount exceeded 32 MiB limit');
      } catch {
        // Ignore close errors
      }
      return false;
    }
    return true;
  }

  private resetUpstreamState(): void {
    this.upstreamInitSent = false;
    this.upstreamFramesReceived = false;
    this.upstreamSuspended = false;
    this.pendingUpstream = [];
    this.pendingUpstreamBytes = 0;
    this.activeViewportViewerId = null;
    this.ackedSerials.clear();
    this.deferredShadowAcks.clear();
    this.clearDeferredShadowAckTimers();
    this.clearBackpressureTimersForViewer();
    this.clearSheddingDrainTimers();
    this.clearReplayTimers();
    this.ledger.reset();
  }

  private openUpstream(): void {
    if (this.upstream || this.closing) return;
    this.resetUpstreamState();

    const up = this.createUpstream(this.upstreamWsUrl);
    this.upstream = up;

    up.on('open', () => {
      if (this.upstream !== up) return;
      this.log(`[hi0-mux] upstream open url=${this.upstreamWsUrl}`);
      while (this.pendingUpstream.length > 0 && up.readyState === WebSocket.OPEN) {
        const next = this.pendingUpstream.shift()!;
        this.pendingUpstreamBytes = Math.max(0, this.pendingUpstreamBytes - next.byteLength);
        up.send(next);
      }
    });

    up.on('message', (data, isBinary) => {
      if (this.upstream !== up || !isBinary) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      this.upstreamFramesReceived = true;
      this.ledger.ingest(buf, { immutable: true });
      const nowSynced = this.ledger.isSynced();

      let suspendedPayload: Buffer | null | undefined;
      const getSuspendedPayload = (): Buffer | null => {
        if (suspendedPayload !== undefined) return suspendedPayload;
        const kept: Buffer[] = [];
        let droppedAny = false;
        for (const frame of splitStreamV2Frames(buf)) {
          if (frame.length === 0) continue;
          const t = frame[0];
          if (t === FRAME_BUFFER || t === FRAME_BUFFER_LZ || t === FRAME_COMMIT) {
            droppedAny = true;
            continue;
          }
          kept.push(frame);
        }
        if (kept.length === 0) {
          suspendedPayload = null;
        } else if (!droppedAny) {
          suspendedPayload = buf;
        } else {
          suspendedPayload = kept.length === 1 ? kept[0] : Buffer.concat(kept);
        }
        return suspendedPayload;
      };

      for (const viewer of this.viewers.values()) {
        if (viewer.ws.readyState !== WebSocket.OPEN) continue;
        if (!this.checkViewerBufferLimit(viewer)) continue;
        if (viewer.replayState) {
          holdLiveFramesDuringReplay(viewer.replayState, buf, this.maxSurfaceBufferBytes);
          const metaPayload = getSuspendedPayload();
          if (metaPayload !== null) {
            viewer.ws.send(metaPayload, { binary: true });
          }
        } else if (viewer.syncedSent) {
          if (viewer.sheddingPixels) {
            if (viewer.ws.bufferedAmount <= this.pixelShedLowWaterBytes) {
              viewer.sheddingPixels = false;
              this.clearSheddingDrainTimers(viewer.id);
              this.log(
                `[hi0-mux] viewer[${viewer.id}] pixel shedding exited (buffered=${viewer.ws.bufferedAmount}B)`,
              );
              const metaPayload = getSuspendedPayload();
              if (metaPayload !== null) {
                viewer.ws.send(metaPayload, { binary: true });
              }
              if (!viewer.suspended && this.viewers.has(viewer.id)) {
                this.replaySurfaceBuffersTo(viewer);
              }
            } else {
              this.scheduleSheddingDrainCheck(viewer);
              const payload = getSuspendedPayload();
              if (payload !== null) {
                viewer.ws.send(payload, { binary: true });
              }
            }
          } else if (
            !viewer.suspended &&
            !this.isShadowViewer(viewer.clientId) &&
            viewer.ws.bufferedAmount > this.pixelShedHighWaterBytes
          ) {
            viewer.sheddingPixels = true;
            this.log(
              `[hi0-mux] viewer[${viewer.id}] pixel shedding entered (buffered=${viewer.ws.bufferedAmount}B)`,
            );
            this.scheduleSheddingDrainCheck(viewer);
            const payload = getSuspendedPayload();
            if (payload !== null) {
              viewer.ws.send(payload, { binary: true });
            }
          } else {
            const payload = viewer.suspended ? getSuspendedPayload() : buf;
            if (payload !== null) {
              viewer.ws.send(payload, { binary: true });
            }
          }
        } else if (viewer.receivesInitialStream) {
          const payload = viewer.suspended ? getSuspendedPayload() : buf;
          if (payload !== null) {
            viewer.ws.send(payload, { binary: true });
          }
          if (nowSynced) {
            viewer.syncedSent = true;
          }
        } else if (nowSynced) {
          // Viewer joined mid-sync after earlier frames were already ingested: replay full ledger snapshot
          this.replayLedgerTo(viewer);
        }
      }
    });

    up.on('close', (code, reason) => {
      if (this.upstream !== up) return;
      this.log(`[hi0-mux] upstream closed code=${code} reason=${reason.toString()}`);
      this.upstream = null;
      this.resetUpstreamState();

      // Notify viewers cleanly so they reconnect if still open (never propagate 4000 takenOver unless real)
      const safeCode = code === 4000 ? 4000 : 1001;
      const viewersToClose = Array.from(this.viewers.values());
      this.viewers.clear();
      for (const viewer of viewersToClose) {
        if (viewer.ws.readyState === WebSocket.OPEN) {
          try {
            viewer.ws.close(safeCode, reason.toString());
          } catch {
            // Ignore
          }
        }
      }
    });

    up.on('error', (err) => {
      if (this.upstream !== up) return;
      this.log(`[hi0-mux] upstream error: ${err.message}`);
      try {
        up.terminate();
      } catch {
        // Ignore
      }
    });
  }

  private closeUpstream(): void {
    const up = this.upstream;
    this.upstream = null;
    this.resetUpstreamState();
    if (up) {
      try {
        if (up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING) {
          up.close(1000, 'No active viewers');
        }
      } catch {
        // Ignore
      }
    }
  }

  private sendToUpstream(payload: Buffer): void {
    const up = this.upstream;
    if (!up) return;
    if (up.readyState === WebSocket.OPEN) {
      up.send(payload);
    } else if (up.readyState === WebSocket.CONNECTING) {
      const nextCount = this.pendingUpstream.length + 1;
      const nextBytes = this.pendingUpstreamBytes + payload.byteLength;
      if (nextCount > this.maxPendingUpstreamFrames || nextBytes > this.maxPendingUpstreamBytes) {
        this.log(
          `[hi0-mux] pendingUpstream cap exceeded (frames=${nextCount}/${this.maxPendingUpstreamFrames}, bytes=${nextBytes}/${this.maxPendingUpstreamBytes}); terminating stalled upstream`,
        );
        this.upstream = null;
        this.resetUpstreamState();
        try {
          up.terminate();
        } catch {
          // Ignore
        }
        const viewersToClose = Array.from(this.viewers.values());
        this.viewers.clear();
        for (const viewer of viewersToClose) {
          if (viewer.ws.readyState === WebSocket.OPEN) {
            try {
              viewer.ws.close(1001, 'Upstream stalled');
            } catch {
              // Ignore
            }
          }
        }
        return;
      }
      this.pendingUpstream.push(payload);
      this.pendingUpstreamBytes = nextBytes;
    }
  }

  private handleViewerMessage(viewer: ViewerRecord, raw: Buffer): void {
    const allowInput = this.canForwardInput(viewer.clientId);
    const outFrames: Buffer[] = [];

    for (const frame of splitStreamV2Frames(raw)) {
      if (frame.length === 0) continue;
      const t = frame[0];

      if (t === FRAME_ACK && frame.length >= 9) {
        const key = `${frame.readUInt32LE(1)}:${frame.readUInt32LE(5)}`;
        if (this.ackedSerials.has(key)) continue;
        // Never let the headless shadow viewer short-circuit active foreground 60-120 FPS pacing,
        // but always enforce a short deadline so occluded/App-Napped background tabs cannot stall Wayland.
        if (this.isShadowViewer(viewer.clientId) && this.hasSyncedRealViewer()) {
          if (!this.deferredShadowAcks.has(key)) {
            this.deferredShadowAcks.set(key, Buffer.from(frame));
            this.scheduleDeferredShadowAckFallback(key);
            if (this.deferredShadowAcks.size > MAX_DEFERRED_SHADOW_ACKS) {
              const oldestEntry = this.deferredShadowAcks.entries().next().value;
              if (oldestEntry) {
                const [oldestKey, oldestFrame] = oldestEntry;
                this.markAcked(oldestKey);
                outFrames.push(oldestFrame);
              }
            }
          }
          continue;
        }
        // Pace upstream frame emission when a real viewer's outbound WebSocket buffer is backed up
        if (
          !this.isShadowViewer(viewer.clientId) &&
          viewer.ws.bufferedAmount > MAX_VIEWER_ACK_BUFFERED_BYTES
        ) {
          this.scheduleBackpressuredAck(viewer, key, Buffer.from(frame));
          continue;
        }
        this.markAcked(key);
        outFrames.push(frame);
        continue;
      }

      if (t === FRAME_CALL && frame.length >= 7) {
        const op = frame.readUInt16LE(1);

        // Intercept duplicate wland_init (op=1) so late-joining viewers NEVER re-init upstream wlandr!
        if (op === 1) {
          if (this.upstreamInitSent) {
            if (this.ledger.isSynced() && !viewer.syncedSent && !viewer.replayState) {
              this.replayLedgerTo(viewer);
            }
            continue;
          }
          this.upstreamInitSent = true;
          outFrames.push(frame);
          continue;
        }

        // Track per-viewer suspend state and prevent a background/hidden tab from suspending
        // the shared upstream or holding ShadowCompositor ACKs hostage while other viewers are open.
        if (op === 5 && frame.length >= 11) {
          const isSuspended = frame.readUInt32LE(7) !== 0;
          const wasSuspended = viewer.suspended;
          viewer.suspended = isSuspended;
          if (isSuspended && viewer.replayState) {
            const pendingSynced = viewer.replayState.sendSyncedOnComplete;
            const markSynced = viewer.replayState.markSyncedOnComplete;
            this.clearReplayTimers(viewer.id);
            if (pendingSynced) {
              const syncedFrame = this.ledger.getSyncedFrame();
              if (syncedFrame && viewer.ws.readyState === WebSocket.OPEN && this.checkViewerBufferLimit(viewer)) {
                viewer.ws.send(syncedFrame, { binary: true });
              }
            }
            if (markSynced && this.viewers.has(viewer.id)) {
              viewer.syncedSent = true;
            }
          }
          if (isSuspended && !this.hasSyncedRealViewer() && this.deferredShadowAcks.size > 0) {
            this.flushDeferredShadowAcks();
          }
          if (isSuspended) {
            if (this.hasUnsuspendedViewer() || this.upstreamSuspended) {
              continue;
            }
            this.upstreamSuspended = true;
          } else {
            if (wasSuspended && viewer.syncedSent) {
              if (viewer.sheddingPixels) {
                if (viewer.ws.bufferedAmount <= this.pixelShedLowWaterBytes) {
                  viewer.sheddingPixels = false;
                  this.clearSheddingDrainTimers(viewer.id);
                  this.replaySurfaceBuffersTo(viewer);
                  if (!this.viewers.has(viewer.id)) {
                    continue;
                  }
                } else {
                  this.scheduleSheddingDrainCheck(viewer);
                }
              } else if (
                !this.isShadowViewer(viewer.clientId) &&
                viewer.ws.bufferedAmount > this.pixelShedHighWaterBytes
              ) {
                viewer.sheddingPixels = true;
                this.log(
                  `[hi0-mux] viewer[${viewer.id}] pixel shedding entered on resume (buffered=${viewer.ws.bufferedAmount}B)`,
                );
                this.scheduleSheddingDrainCheck(viewer);
              } else {
                this.replaySurfaceBuffersTo(viewer);
                if (!this.viewers.has(viewer.id)) {
                  continue;
                }
              }
            }
            this.upstreamSuspended = false;
          }
        }

        // Cache per-viewer DPR/desktop-size/work-area bounds so secondary or narrow tabs
        // (e.g. IDE preview panes) never overwrite the active Hi0 window's maximize bounds.
        if (VIEWPORT_CALL_OPS.has(op)) {
          const copy = Buffer.from(frame);
          if (op === 3) viewer.lastDprFrame = copy;
          else if (op === 4) viewer.lastDesktopFrame = copy;
          else if (op === 30) viewer.lastBoundsFrame = copy;

          if (
            (this.activeViewportViewerId === null && (allowInput || this.viewers.size <= 1)) ||
            (allowInput &&
              this.activeViewportViewerId !== null &&
              this.activeViewportViewerId !== viewer.id &&
              !this.isViewerAllowedInput(this.activeViewportViewerId))
          ) {
            this.activeViewportViewerId = viewer.id;
          }
          if (this.viewers.size > 1 && this.activeViewportViewerId !== viewer.id) {
            continue;
          }
          outFrames.push(frame);
          continue;
        }

        // When multiple viewers are connected, avoid a passive secondary tab clobbering GPU source
        if (op === 2 && !allowInput && this.viewers.size > 1) {
          continue;
        }

        if (!allowInput && !SETUP_CALL_OPS.has(op)) {
          continue;
        }

        // When a different interactive viewer starts acting (click/key/maximize/resize),
        // promote it and replay its own desktop/bounds frames right before the action!
        if (allowInput && ACTIVE_VIEWER_OPS.has(op) && this.activeViewportViewerId !== viewer.id) {
          this.activeViewportViewerId = viewer.id;
          for (const vpFrame of this.collectViewerViewportFrames(viewer)) {
            outFrames.push(vpFrame);
          }
        }

        outFrames.push(frame);
        continue;
      }

      // Any other binary viewer frame
      if (allowInput) {
        outFrames.push(frame);
      }
    }

    if (outFrames.length > 0) {
      this.sendToUpstream(outFrames.length === 1 ? outFrames[0] : Buffer.concat(outFrames));
    }
  }
}
