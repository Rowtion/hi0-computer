import { WebSocket } from 'ws';
import {
  DisplayAckPacer,
  resolveDisplayMuxConfig,
} from './display/display-ack-pacer.js';
import {
  buildSurfaceKeyframeRequestFrames,
  DisplayProtocolLedger,
} from './display/display-protocol-ledger.js';
import {
  ACTIVE_VIEWER_OPS,
  buildSetSuspendedCallFrame,
  CALL_OP_SUBSCRIBE_SURFACES,
  decodeSubscribeSurfacesCallFrame,
  filterFramesForViewer,
  FRAME_ACK,
  FRAME_CALL,
  normalizeSubscribedSurfacesOption,
  parseDisplaySubscribeJsonMessage,
  SETUP_CALL_OPS,
  StreamV2FrameDecoder,
  VIEWPORT_CALL_OPS,
} from './display/display-surface-filter.js';
import { ViewportSizeLease } from './display/viewport-size-lease.js';

export {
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
} from './display/display-surface-filter.js';
export { DisplayProtocolLedger } from './display/display-protocol-ledger.js';

const SHADOW_VIEWER_CLIENT_ID = '__hi0_shadow__';
const MAX_VIEWER_BUFFERED_BYTES = 32 * 1024 * 1024;
const MAX_VIEWER_CONTROL_TEXT_BYTES = 64 * 1024;
const MAX_VIEWER_REMAINDER_BYTES = 4 * 1024 * 1024;

interface ViewerRecord {
  id: number;
  clientId: string;
  ws: WebSocket;
  syncedSent: boolean;
  suspended: boolean;
  sheddingPixels: boolean;
  receivesInitialStream: boolean;
  subscribedSurfaces: Set<string> | null;
  passivePreview: boolean;
  decoder: StreamV2FrameDecoder;
  lastDprFrame?: Buffer;
  lastDesktopFrame?: Buffer;
  lastBoundsFrame?: Buffer;
}

interface AttachDisplayViewerOptions {
  /** Surface keys (`${conn}:${surface}`) to receive; null/omitted subscribes to all surfaces. */
  subscribedSurfaces?: Iterable<string> | null;
  /** When true, this viewer NEVER claims viewport resize leadership or sends desktop size overrides. */
  passivePreview?: boolean;
}

interface DisplayMuxOptions {
  upstreamWsUrl: string;
  canForwardInput: (clientId: string) => boolean;
  createUpstream?: (url: string) => WebSocket;
  log?: (msg: string) => void;
  handshakeTimeoutMs?: number;
  maxPendingUpstreamFrames?: number;
  maxPendingUpstreamBytes?: number;
  deferredShadowAckDeadlineMs?: number;
  pixelShedHighWaterBytes?: number;
  pixelShedLowWaterBytes?: number;
  pixelShedDrainCheckMs?: number;
  /** Hard drop-old-frames bufferedAmount cap (bytes) for SHADOW_VIEWER_CLIENT_ID (default 64 MiB). */
  shadowMaxBufferedBytes?: number;
  /** Initial exponential backoff delay (ms) before reconnecting dropped upstream (default 100ms). */
  upstreamReconnectBaseDelayMs?: number;
  /** Maximum exponential backoff delay (ms) between upstream reconnect attempts (default 5000ms). */
  upstreamReconnectMaxDelayMs?: number;
  /** Maximum consecutive upstream reconnect attempts before closing viewers (default 8). */
  maxUpstreamReconnectAttempts?: number;
}

export class DisplayMux {
  private readonly upstreamWsUrl: string;
  private readonly canForwardInput: (clientId: string) => boolean;
  private readonly createUpstream: (url: string) => WebSocket;
  private readonly log: (msg: string) => void;
  private readonly config: ReturnType<typeof resolveDisplayMuxConfig>;

  private upstream: WebSocket | null = null;
  private upstreamEverOpened = false;
  private upstreamInitSent = false;
  private upstreamFramesReceived = false;
  private upstreamSuspended = false;
  private upstreamReconnectAttempts = 0;
  private upstreamReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastInitFrame: Buffer | null = null;
  private pendingUpstream: Buffer[] = [];
  private pendingUpstreamBytes = 0;
  private upstreamDecoder = new StreamV2FrameDecoder();
  private keyframeRequestedSurfaces = new Set<string>();
  private readonly ledger: DisplayProtocolLedger;
  private readonly pacer: DisplayAckPacer;
  private viewers = new Map<number, ViewerRecord>();
  private viewportLease = new ViewportSizeLease<number>();
  private nextViewerId = 1;
  private closing = false;

  // Protected accessors keep internal timer/ACK maps inspectable by deterministic tests
  protected get ackedSerials(): Set<string> {
    return this.pacer.ackedSerials;
  }
  protected get deferredShadowAcks(): Map<string, Buffer> {
    return this.pacer.deferredShadowAcks;
  }
  protected get deferredShadowAckTimers(): Map<string, ReturnType<typeof setTimeout>> {
    return this.pacer.deferredShadowAckTimers;
  }
  protected get pendingBackpressureAcks(): Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> {
    return this.pacer.pendingBackpressureAcks;
  }
  protected get sheddingDrainTimers(): Map<number, ReturnType<typeof setTimeout>> {
    return this.pacer.sheddingDrainTimers;
  }

  constructor(options: DisplayMuxOptions) {
    this.upstreamWsUrl = options.upstreamWsUrl;
    this.canForwardInput = options.canForwardInput;
    this.log = options.log ?? (() => {});
    this.config = resolveDisplayMuxConfig(options);
    this.createUpstream =
      options.createUpstream ??
      ((url) =>
        new WebSocket(url, {
          perMessageDeflate: false,
          handshakeTimeout: this.config.handshakeTimeoutMs,
        }));

    this.pacer = new DisplayAckPacer({
      config: this.config,
      isShadowViewer: (clientId) => this.isShadowViewer(clientId),
      isClosing: () => this.closing,
      hasUpstream: () => this.upstream !== null,
      getViewer: (id) => this.viewers.get(id),
      allViewers: () => this.viewers.values(),
      checkViewerBufferLimit: (v) => this.checkViewerBufferLimit(v as ViewerRecord),
      replaySurfaceBuffersTo: (v) => this.replaySurfaceBuffersTo(v as ViewerRecord),
      sendToUpstream: (payload) => this.sendToUpstream(payload),
      log: this.log,
    });

    this.ledger = new DisplayProtocolLedger({
      onKeyframeNeeded: ({ key, conn, surface }) => {
        if (this.closing || !this.upstream || this.keyframeRequestedSurfaces.has(key)) return;
        this.keyframeRequestedSurfaces.add(key);
        this.log(`[hi0-mux] requesting upstream keyframe for surface=${key}`);
        this.sendToUpstream(buildSurfaceKeyframeRequestFrames(conn, surface));
      },
    });
  }

  viewerCount(): number {
    return this.viewers.size;
  }

  hasUpstream(): boolean {
    return this.upstream !== null;
  }

  attachViewer(ws: WebSocket, clientId: string, options?: AttachDisplayViewerOptions): void {
    if (this.closing) {
      ws.close(1001, 'Server shutting down');
      return;
    }

    const passivePreview = options?.passivePreview === true;
    const subscribedSurfaces = normalizeSubscribedSurfacesOption(options?.subscribedSurfaces);
    const viewer: ViewerRecord = {
      id: this.nextViewerId++,
      clientId,
      ws,
      syncedSent: false,
      suspended: false,
      sheddingPixels: false,
      receivesInitialStream: !this.upstreamFramesReceived && !this.ledger.isSynced(),
      subscribedSurfaces,
      passivePreview,
      decoder: new StreamV2FrameDecoder({ maxRemainderBytes: MAX_VIEWER_REMAINDER_BYTES }),
    };
    this.viewers.set(viewer.id, viewer);
    this.viewportLease.register(viewer.id, {
      passivePreview,
      eligible: !passivePreview,
      visible: true,
      focused: null,
      isDesktopViewer: !this.isShadowViewer(clientId) && !passivePreview,
      canControl: this.canForwardInput(clientId),
    });
    this.log(
      `[hi0-mux] viewer[${viewer.id}] attached clientId=${clientId} passivePreview=${passivePreview} surfaces=${subscribedSurfaces ? Array.from(subscribedSurfaces).join(',') : '*'} total=${this.viewers.size}`,
    );

    if (this.upstream && this.upstreamSuspended) {
      this.upstreamSuspended = false;
      this.sendToUpstream(buildSetSuspendedCallFrame(false));
    }

    if (this.upstream && this.ledger.isSynced()) {
      this.replayLedgerTo(viewer);
    } else if (!this.upstream && !this.upstreamReconnectTimer) {
      this.openUpstream();
    }

    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (!isBinary) {
        if (buf.length > MAX_VIEWER_CONTROL_TEXT_BYTES) return;
        const parsed = parseDisplaySubscribeJsonMessage(buf.toString('utf8'));
        if (parsed) this.updateViewerSubscription(viewer, parsed.surfaces);
        return;
      }
      this.handleViewerMessage(viewer, buf);
    });

    ws.on('close', () => this.removeViewer(viewer.id, 'closed'));
    ws.on('error', () => this.removeViewer(viewer.id, 'errored'));
  }

  private updateViewerSubscription(viewer: ViewerRecord, nextSurfaces: Set<string> | null): void {
    const prevSurfaces = viewer.subscribedSurfaces;
    viewer.subscribedSurfaces = nextSurfaces;
    if (
      !viewer.syncedSent ||
      viewer.suspended ||
      viewer.sheddingPixels ||
      viewer.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    let framesToReplay: Buffer[];
    if (nextSurfaces === null) {
      if (prevSurfaces === null) return;
      framesToReplay = this.ledger.buildSurfaceStateFrames(null, prevSurfaces);
    } else {
      const newlyAdded = new Set<string>();
      for (const key of nextSurfaces) {
        if (prevSurfaces !== null && !prevSurfaces.has(key)) newlyAdded.add(key);
      }
      if (newlyAdded.size === 0) return;
      framesToReplay = this.ledger.buildSurfaceStateFrames(newlyAdded);
    }
    for (const frame of framesToReplay) {
      if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) return;
      if (this.pacer.shouldDropShadowPixelFrame(viewer)) return;
      viewer.ws.send(frame, { binary: true });
    }
  }

  private removeViewer(viewerId: number, reason: string): void {
    if (!this.viewers.delete(viewerId)) return;
    this.log(`[hi0-mux] viewer[${viewerId}] ${reason} remaining=${this.viewers.size}`);
    this.pacer.clearBackpressureTimersForViewer(viewerId);
    this.pacer.clearSheddingDrainTimers(viewerId);
    const prevLeaderId = this.viewportLease.getLeaderKey();
    const nextLeaderId = this.viewportLease.unregister(viewerId);
    if (this.viewers.size === 0) {
      this.viewportLease.clear();
      this.closeUpstream();
      return;
    }
    if (!this.pacer.hasSyncedRealViewer() && this.pacer.deferredShadowAcks.size > 0) {
      this.pacer.flushDeferredShadowAcks();
    }
    if (this.upstream && this.upstreamSuspended && this.hasUnsuspendedViewer()) {
      this.upstreamSuspended = false;
      this.sendToUpstream(buildSetSuspendedCallFrame(false));
    }
    if (prevLeaderId === viewerId && nextLeaderId !== null) {
      const next = this.viewers.get(nextLeaderId);
      if (next && !next.passivePreview) {
        const replay = this.collectViewerViewportFrames(next);
        if (replay.length > 0) {
          this.viewportLease.markResizeApplied(next.id);
          this.sendToUpstream(replay.length === 1 ? replay[0] : Buffer.concat(replay));
        }
      }
    }
  }

  private isShadowViewer(clientId: string): boolean {
    return clientId === SHADOW_VIEWER_CLIENT_ID;
  }

  private refreshLeaseControlAuthority(): void {
    for (const v of this.viewers.values()) {
      this.viewportLease.update(v.id, {
        canControl: this.canForwardInput(v.clientId),
        visible: !v.suspended,
      });
    }
  }

  private hasUnsuspendedViewer(): boolean {
    for (const v of this.viewers.values()) {
      if (!v.suspended && v.ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  private clearUpstreamReconnectTimer(): void {
    if (this.upstreamReconnectTimer) {
      clearTimeout(this.upstreamReconnectTimer);
      this.upstreamReconnectTimer = null;
    }
  }

  private collectViewerViewportFrames(viewer: ViewerRecord): Buffer[] {
    if (viewer.passivePreview) return [];
    const out: Buffer[] = [];
    if (viewer.lastDprFrame) out.push(viewer.lastDprFrame);
    if (viewer.lastDesktopFrame) out.push(viewer.lastDesktopFrame);
    if (viewer.lastBoundsFrame) out.push(viewer.lastBoundsFrame);
    return out;
  }

  private safeCloseSocket(ws: WebSocket, code: number, reason: string, label: string): void {
    try {
      ws.close(code, reason);
    } catch (err) {
      this.log(`[hi0-mux] ${label} close error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private safeTerminateSocket(ws: WebSocket, label: string): void {
    try {
      ws.terminate();
    } catch (err) {
      this.log(`[hi0-mux] ${label} terminate error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  close(): void {
    this.closing = true;
    this.closeUpstream();
    this.viewportLease.clear();
    for (const v of this.viewers.values()) {
      this.safeCloseSocket(v.ws, 1001, 'Hub closing', `viewer[${v.id}]`);
    }
    this.viewers.clear();
  }

  private replaySurfaceBuffersTo(viewer: ViewerRecord): void {
    if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) return;
    if (this.pacer.shouldDropShadowPixelFrame(viewer)) return;
    for (const frame of this.ledger.buildSurfaceBufferFrames(viewer.subscribedSurfaces)) {
      if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) return;
      if (this.pacer.shouldDropShadowPixelFrame(viewer)) return;
      viewer.ws.send(frame, { binary: true });
    }
  }

  private replayLedgerTo(viewer: ViewerRecord): void {
    if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) return;
    for (const frame of this.ledger.buildSnapshotFrames(viewer.subscribedSurfaces)) {
      if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) return;
      if (this.pacer.shouldDropShadowPixelFrame(viewer)) {
        const filtered = filterFramesForViewer([frame], {
          subscribedSurfaces: viewer.subscribedSurfaces,
          dropPixels: true,
          resolveRootKey: (k) => this.ledger.resolveSurfaceRootKey(k),
        });
        if (filtered) viewer.ws.send(filtered, { binary: true });
        continue;
      }
      viewer.ws.send(frame, { binary: true });
    }
    viewer.syncedSent = true;
  }

  private checkViewerBufferLimit(viewer: ViewerRecord): boolean {
    if (
      !this.isShadowViewer(viewer.clientId) &&
      viewer.ws.bufferedAmount > MAX_VIEWER_BUFFERED_BYTES
    ) {
      this.removeViewer(viewer.id, 'stalled (>32MiB buffered)');
      this.safeCloseSocket(
        viewer.ws,
        1008,
        'Viewer bufferedAmount exceeded 32 MiB limit',
        `viewer[${viewer.id}]`,
      );
      return false;
    }
    return true;
  }

  private sendFilteredToViewer(
    viewer: ViewerRecord,
    frames: readonly Buffer[],
    dropPixels: boolean,
    rawBuffer: Buffer | undefined,
  ): void {
    const payload = filterFramesForViewer(frames, {
      subscribedSurfaces: viewer.subscribedSurfaces,
      dropPixels,
      resolveRootKey: (k) => this.ledger.resolveSurfaceRootKey(k),
      rawBuffer,
    });
    if (payload !== null) {
      viewer.ws.send(payload, { binary: true });
    }
  }

  private resetUpstreamState(): void {
    this.upstreamInitSent = false;
    this.upstreamFramesReceived = false;
    this.upstreamSuspended = false;
    this.pendingUpstream = [];
    this.pendingUpstreamBytes = 0;
    this.upstreamDecoder.reset();
    this.keyframeRequestedSurfaces.clear();
    this.pacer.reset();
    this.ledger.reset();
  }

  private closeAllViewers(code: number, reason: string): void {
    const viewersToClose = Array.from(this.viewers.values());
    this.viewers.clear();
    this.viewportLease.clear();
    this.upstreamEverOpened = false;
    this.upstreamReconnectAttempts = 0;
    this.lastInitFrame = null;
    for (const viewer of viewersToClose) {
      if (viewer.ws.readyState === WebSocket.OPEN) {
        this.safeCloseSocket(viewer.ws, code, reason, `viewer[${viewer.id}]`);
      }
    }
  }

  private scheduleUpstreamReconnect(): void {
    if (this.closing || this.viewers.size === 0 || this.upstream || this.upstreamReconnectTimer) {
      return;
    }
    const attempt = this.upstreamReconnectAttempts;
    this.upstreamReconnectAttempts += 1;
    const delayMs = Math.min(
      this.config.upstreamReconnectMaxDelayMs,
      this.config.upstreamReconnectBaseDelayMs * Math.pow(2, attempt),
    );
    this.log(
      `[hi0-mux] scheduling upstream reconnect attempt=${this.upstreamReconnectAttempts}/${this.config.maxUpstreamReconnectAttempts} in ${delayMs}ms (preserving ${this.viewers.size} viewer(s))`,
    );
    this.upstreamReconnectTimer = setTimeout(() => {
      this.upstreamReconnectTimer = null;
      if (this.closing || this.viewers.size === 0 || this.upstream) return;
      this.openUpstream();
    }, delayMs);
    this.upstreamReconnectTimer.unref?.();
  }

  private openUpstream(): void {
    if (this.upstream || this.closing) return;
    this.clearUpstreamReconnectTimer();
    this.resetUpstreamState();

    const up = this.createUpstream(this.upstreamWsUrl);
    this.upstream = up;

    up.on('open', () => {
      if (this.upstream !== up) return;
      this.upstreamEverOpened = true;
      this.log(`[hi0-mux] upstream open url=${this.upstreamWsUrl}`);

      if (this.lastInitFrame && !this.upstreamInitSent && up.readyState === WebSocket.OPEN) {
        this.upstreamInitSent = true;
        up.send(this.lastInitFrame);
        const leaderId = this.viewportLease.getLeaderKey();
        const leader = leaderId !== null ? this.viewers.get(leaderId) : undefined;
        if (leader && !leader.passivePreview) {
          const vpFrames = this.collectViewerViewportFrames(leader);
          if (vpFrames.length > 0 && up.readyState === WebSocket.OPEN) {
            up.send(vpFrames.length === 1 ? vpFrames[0] : Buffer.concat(vpFrames));
          }
        }
        if (!this.hasUnsuspendedViewer() && up.readyState === WebSocket.OPEN) {
          this.upstreamSuspended = true;
          up.send(buildSetSuspendedCallFrame(true));
        }
      }

      while (this.pendingUpstream.length > 0 && up.readyState === WebSocket.OPEN) {
        const next = this.pendingUpstream.shift()!;
        this.pendingUpstreamBytes = Math.max(0, this.pendingUpstreamBytes - next.byteLength);
        up.send(next);
      }
    });

    up.on('message', (data, isBinary) => {
      if (this.upstream !== up || !isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      const malformedBefore = this.upstreamDecoder.getMalformedCount();
      const decoded = this.upstreamDecoder.push(buf);
      if (this.upstreamDecoder.getMalformedCount() > malformedBefore) {
        this.log(`[hi0-mux] dropped malformed upstream STREAM v2 chunk (${buf.byteLength}B)`);
      }
      if (decoded.frames.length === 0) return;

      this.upstreamFramesReceived = true;
      this.ledger.ingestFrames(decoded.frames, { immutable: true });
      for (const requestedKey of Array.from(this.keyframeRequestedSurfaces)) {
        if (!this.ledger.surfaceNeedsKeyframe(requestedKey)) {
          this.keyframeRequestedSurfaces.delete(requestedKey);
        }
      }
      const nowSynced = this.ledger.isSynced();
      if (nowSynced) {
        this.upstreamReconnectAttempts = 0;
      }
      const rawBuf = this.upstreamDecoder.pendingBytes() === 0 ? decoded.sourceBuffer : undefined;

      for (const viewer of this.viewers.values()) {
        if (viewer.ws.readyState !== WebSocket.OPEN || !this.checkViewerBufferLimit(viewer)) continue;
        if (viewer.syncedSent) {
          const highWater = this.pacer.getHighWaterBytes(viewer);
          const lowWater = this.pacer.getLowWaterBytes(viewer);
          if (viewer.sheddingPixels) {
            if (viewer.ws.bufferedAmount <= lowWater) {
              viewer.sheddingPixels = false;
              this.pacer.clearSheddingDrainTimers(viewer.id);
              this.log(`[hi0-mux] viewer[${viewer.id}] pixel shedding exited (buffered=${viewer.ws.bufferedAmount}B)`);
              this.sendFilteredToViewer(viewer, decoded.frames, true, rawBuf);
              if (!viewer.suspended && this.viewers.has(viewer.id)) {
                this.replaySurfaceBuffersTo(viewer);
              }
            } else {
              this.pacer.scheduleSheddingDrainCheck(viewer);
              this.sendFilteredToViewer(viewer, decoded.frames, true, rawBuf);
            }
          } else if (!viewer.suspended && viewer.ws.bufferedAmount > highWater) {
            viewer.sheddingPixels = true;
            this.log(`[hi0-mux] viewer[${viewer.id}] pixel shedding entered (buffered=${viewer.ws.bufferedAmount}B > ${highWater}B)`);
            this.pacer.scheduleSheddingDrainCheck(viewer);
            this.sendFilteredToViewer(viewer, decoded.frames, true, rawBuf);
          } else {
            this.sendFilteredToViewer(viewer, decoded.frames, viewer.suspended, rawBuf);
          }
        } else if (viewer.receivesInitialStream) {
          const dropPixels = viewer.suspended || this.pacer.shouldDropShadowPixelFrame(viewer);
          this.sendFilteredToViewer(viewer, decoded.frames, dropPixels, rawBuf);
          if (nowSynced) viewer.syncedSent = true;
        } else if (nowSynced) {
          this.replayLedgerTo(viewer);
        }
      }
    });

    up.on('close', (code, reason) => {
      if (this.upstream !== up) return;
      this.log(`[hi0-mux] upstream closed code=${code} reason=${reason.toString()}`);
      this.upstream = null;
      this.resetUpstreamState();

      if (
        !this.closing &&
        this.viewers.size > 0 &&
        code !== 4000 &&
        this.upstreamEverOpened &&
        this.upstreamReconnectAttempts < this.config.maxUpstreamReconnectAttempts
      ) {
        for (const viewer of this.viewers.values()) {
          viewer.syncedSent = false;
          viewer.receivesInitialStream = false;
          viewer.sheddingPixels = false;
        }
        this.scheduleUpstreamReconnect();
        return;
      }

      this.closeAllViewers(code === 4000 ? 4000 : 1001, reason.toString());
    });

    up.on('error', (err) => {
      if (this.upstream !== up) return;
      this.log(`[hi0-mux] upstream error: ${err.message}`);
      this.safeTerminateSocket(up, 'upstream');
    });
  }

  private closeUpstream(): void {
    this.clearUpstreamReconnectTimer();
    this.upstreamEverOpened = false;
    this.upstreamReconnectAttempts = 0;
    this.lastInitFrame = null;
    const up = this.upstream;
    this.upstream = null;
    this.resetUpstreamState();
    if (up && (up.readyState === WebSocket.OPEN || up.readyState === WebSocket.CONNECTING)) {
      this.safeCloseSocket(up, 1000, 'No active viewers', 'upstream');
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
      if (
        nextCount > this.config.maxPendingUpstreamFrames ||
        nextBytes > this.config.maxPendingUpstreamBytes
      ) {
        this.log(
          `[hi0-mux] pendingUpstream cap exceeded (frames=${nextCount}/${this.config.maxPendingUpstreamFrames}, bytes=${nextBytes}/${this.config.maxPendingUpstreamBytes}); terminating stalled upstream`,
        );
        this.upstream = null;
        this.resetUpstreamState();
        this.safeTerminateSocket(up, 'stalled-upstream');
        this.closeAllViewers(1001, 'Upstream stalled');
        return;
      }
      this.pendingUpstream.push(payload);
      this.pendingUpstreamBytes = nextBytes;
    }
  }

  private handleViewerMessage(viewer: ViewerRecord, raw: Buffer): void {
    const allowInput = this.canForwardInput(viewer.clientId);
    const outFrames: Buffer[] = [];
    const malformedBefore = viewer.decoder.getMalformedCount();
    const { frames } = viewer.decoder.push(raw);
    if (viewer.decoder.getMalformedCount() > malformedBefore) {
      this.log(`[hi0-mux] viewer[${viewer.id}] dropped malformed STREAM v2 chunk (${raw.byteLength}B)`);
    }

    for (const frame of frames) {
      if (frame.length === 0) continue;
      const t = frame[0];

      if (t === FRAME_ACK && frame.length >= 9) {
        const toSend = this.pacer.handleAck(viewer, frame);
        if (toSend) outFrames.push(toSend);
        continue;
      }

      if (t === FRAME_CALL && frame.length >= 7) {
        const op = frame.readUInt16LE(1);

        if (op === CALL_OP_SUBSCRIBE_SURFACES) {
          const nextSurfaces = decodeSubscribeSurfacesCallFrame(frame);
          if (nextSurfaces !== undefined) this.updateViewerSubscription(viewer, nextSurfaces);
          continue;
        }

        if (op === 1) {
          this.lastInitFrame = Buffer.from(frame);
          if (this.upstreamInitSent) {
            if (this.ledger.isSynced() && !viewer.syncedSent) this.replayLedgerTo(viewer);
            continue;
          }
          if (!this.upstream) continue;
          this.upstreamInitSent = true;
          outFrames.push(frame);
          continue;
        }

        if (op === 5 && frame.length >= 11) {
          const isSuspended = frame.readUInt32LE(7) !== 0;
          const wasSuspended = viewer.suspended;
          viewer.suspended = isSuspended;
          this.viewportLease.update(viewer.id, { visible: !isSuspended });
          if (isSuspended) this.viewportLease.releaseIfLeader(viewer.id);
          if (isSuspended && !this.pacer.hasSyncedRealViewer() && this.pacer.deferredShadowAcks.size > 0) {
            this.pacer.flushDeferredShadowAcks();
          }
          if (isSuspended) {
            if (this.hasUnsuspendedViewer() || this.upstreamSuspended) continue;
            this.upstreamSuspended = true;
          } else {
            if (wasSuspended && viewer.syncedSent) {
              const highWater = this.pacer.getHighWaterBytes(viewer);
              const lowWater = this.pacer.getLowWaterBytes(viewer);
              if (viewer.sheddingPixels) {
                if (viewer.ws.bufferedAmount <= lowWater) {
                  viewer.sheddingPixels = false;
                  this.pacer.clearSheddingDrainTimers(viewer.id);
                  this.replaySurfaceBuffersTo(viewer);
                  if (!this.viewers.has(viewer.id)) continue;
                } else {
                  this.pacer.scheduleSheddingDrainCheck(viewer);
                }
              } else if (viewer.ws.bufferedAmount > highWater) {
                viewer.sheddingPixels = true;
                this.log(`[hi0-mux] viewer[${viewer.id}] pixel shedding entered on resume (buffered=${viewer.ws.bufferedAmount}B > ${highWater}B)`);
                this.pacer.scheduleSheddingDrainCheck(viewer);
              } else {
                this.replaySurfaceBuffersTo(viewer);
                if (!this.viewers.has(viewer.id)) continue;
              }
            }
            this.upstreamSuspended = false;
          }
        }

        if (VIEWPORT_CALL_OPS.has(op)) {
          if (viewer.passivePreview) continue;
          const copy = Buffer.from(frame);
          if (op === 3) {
            viewer.lastDprFrame = copy;
          } else if (op === 4) {
            viewer.lastDesktopFrame = copy;
            if (frame.length >= 15) {
              this.viewportLease.recordViewport(viewer.id, {
                width: frame.readInt32LE(7),
                height: frame.readInt32LE(11),
              });
            }
          } else if (op === 30) {
            viewer.lastBoundsFrame = copy;
            if (frame.length >= 15 && !this.viewportLease.get(viewer.id)?.viewport) {
              this.viewportLease.recordViewport(viewer.id, {
                width: frame.readInt32LE(7),
                height: frame.readInt32LE(11),
              });
            }
          }
          this.refreshLeaseControlAuthority();
          const canLead = this.viewportLease.canLeadResize(viewer.id, {
            enforceControlAuthority: true,
            allowSoleUncontrolled: this.viewers.size <= 1,
          });
          if (!canLead) continue;
          this.viewportLease.markResizeApplied(viewer.id);
          outFrames.push(frame);
          continue;
        }

        if (op === 2 && !allowInput && this.viewers.size > 1) continue;
        if (!allowInput && !SETUP_CALL_OPS.has(op)) continue;

        if (allowInput && ACTIVE_VIEWER_OPS.has(op) && !viewer.passivePreview) {
          this.refreshLeaseControlAuthority();
          const promotion = this.viewportLease.promoteOnInteraction(viewer.id);
          if (promotion.promoted && promotion.changed) {
            for (const vpFrame of this.collectViewerViewportFrames(viewer)) outFrames.push(vpFrame);
            this.viewportLease.markResizeApplied(viewer.id);
          }
        }

        outFrames.push(frame);
        continue;
      }

      if (allowInput) outFrames.push(frame);
    }

    if (outFrames.length > 0) {
      this.sendToUpstream(outFrames.length === 1 ? outFrames[0] : Buffer.concat(outFrames));
    }
  }
}
