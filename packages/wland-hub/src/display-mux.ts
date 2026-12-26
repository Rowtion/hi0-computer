import { WebSocket } from 'ws';

// STREAM v2 frame types (from wland/dist/engine.mjs & remote-core.mjs)
export const FRAME_BUFFER = 2;
export const FRAME_CONN_OPEN = 3;
export const FRAME_CONN_CLOSE = 4;
export const FRAME_BUFFER_LZ = 7;
export const FRAME_HANDLE_OPEN = 8;
export const FRAME_HANDLE_CLOSE = 9;
export const FRAME_COMMIT = 10;
export const FRAME_ACK = 11;
export const FRAME_FEATURE = 12;
export const FRAME_CALL = 15;
export const FRAME_EVENT = 16;
export const FRAME_SURFACE = 17;

const SURFACE_LEN = 65;
const BUFFER_HEADER = 21;
const SURFACE_DESTROYED = 0xffffffff;

// EVENT opcodes that represent persistent surface state to replay to late-joining viewers
const PERSISTENT_SURFACE_EVENT_OPS = new Set([2, 3, 8, 14, 15, 16, 17]);
const REPLAY_EVENT_OP_ORDER = [14, 2, 16, 15, 8, 17, 3];
const EVENT_OP_SYNCED = 13;

// CALL opcodes allowed even in read-only mode (includes CALL 41 set_keymap from wland v0.1.0-261208)
const SETUP_CALL_OPS = new Set([1, 2, 3, 4, 5, 16, 30, 33, 41]);
// Per-viewer viewport geometry CALL opcodes (cached per viewer to prevent secondary tabs clobbering active bounds)
const VIEWPORT_CALL_OPS = new Set([3, 4, 30]);
// Active user interaction CALL opcodes that promote a viewer to own the shared upstream viewport/bounds
// (includes wl_touch CALL 35-38 and browser-to-Wayland HTML DnD CALL 39-40)
const ACTIVE_VIEWER_OPS = new Set([6, 8, 11, 12, 13, 15, 19, 20, 21, 23, 29, 32, 34, 35, 36, 37, 38, 39, 40]);

export function streamV2FrameLen(buf: Buffer, off: number, total = buf.length): number {
  const room = total - off;
  if (room < 1) return -1;
  const u32 = (at: number) => (at + 4 <= total ? buf.readUInt32LE(at) : -1);
  const t = buf[off];
  switch (t) {
    case 1:
      return room < 9 ? -1 : 9 + u32(off + 5);
    case FRAME_CONN_OPEN:
    case FRAME_CONN_CLOSE:
      return room < 5 ? -1 : 5;
    case FRAME_BUFFER: {
      if (room < BUFFER_HEADER) return -1;
      const n = u32(off + 17);
      if (n < 0 || room < BUFFER_HEADER + n * 16) return -1;
      let len = BUFFER_HEADER + n * 16;
      for (let i = 0; i < n; i++) {
        const r = off + BUFFER_HEADER + i * 16;
        const w = buf.readInt32LE(r + 8);
        const h = buf.readInt32LE(r + 12);
        if (w < 0 || h < 0) return -1;
        len += w * h * 4;
      }
      return len;
    }
    case 5: {
      if (room < 17) return -1;
      const bl = u32(off + 9);
      if (bl < 0 || off + 13 + bl + 4 > total) return -1;
      const al = u32(off + 13 + bl);
      return al < 0 ? -1 : 13 + bl + 4 + al;
    }
    case 6:
      return room < 13 ? -1 : 13;
    case FRAME_BUFFER_LZ: {
      if (room < BUFFER_HEADER) return -1;
      const n = u32(off + 17);
      if (n < 0 || off + BUFFER_HEADER + n * 16 + 8 > total) return -1;
      const comp = u32(off + BUFFER_HEADER + n * 16 + 4);
      return comp < 0 ? -1 : BUFFER_HEADER + n * 16 + 8 + comp;
    }
    case FRAME_HANDLE_OPEN:
      return room < 17 ? -1 : 17 + u32(off + 13);
    case FRAME_HANDLE_CLOSE:
    case FRAME_ACK:
      return room < 9 ? -1 : 9;
    case FRAME_FEATURE:
      return room < 9 ? -1 : 9 + u32(off + 5);
    case 18:
      return room < 9 ? -1 : 9;
    case FRAME_CALL:
    case FRAME_EVENT:
      return room < 7 ? -1 : 7 + u32(off + 3);
    case FRAME_SURFACE:
      return room < SURFACE_LEN ? -1 : SURFACE_LEN;
    case FRAME_COMMIT:
      return room < 25 ? -1 : 25 + u32(off + 21) + u32(off + 13) * 16;
    default:
      return -1;
  }
}

export function splitStreamV2Frames(buf: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let off = 0;
  while (off < buf.length) {
    const len = streamV2FrameLen(buf, off, buf.length);
    if (len <= 0 || off + len > buf.length) {
      // Preserve remainder if unknown framing occurs
      frames.push(off === 0 ? buf : buf.subarray(off));
      break;
    }
    frames.push(off === 0 && len === buf.length ? buf : buf.subarray(off, off + len));
    off += len;
  }
  return frames;
}

interface SurfaceBufferLog {
  base: Buffer | null;
  patches: Array<Buffer | undefined>;
  head: number;
  count: number;
  bytes: number;
}

const MAX_SURFACE_BUFFER_BYTES = 6 * 1024 * 1024;
const MAX_SURFACE_BUFFER_FRAMES = 32;
const MAX_SURFACE_BUFFER_PATCHES = MAX_SURFACE_BUFFER_FRAMES - 1;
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

export class DisplayProtocolLedger {
  private features: Buffer[] = [];
  private openConns = new Map<number, Buffer>();
  private surfaces = new Map<string, Buffer>();
  private surfaceEvents = new Map<string, Map<number, Buffer>>();
  private surfaceBuffers = new Map<string, SurfaceBufferLog>();
  private syncedFrame: Buffer | null = null;

  reset(): void {
    this.features = [];
    this.openConns.clear();
    this.surfaces.clear();
    this.surfaceEvents.clear();
    this.surfaceBuffers.clear();
    this.syncedFrame = null;
  }

  isSynced(): boolean {
    return this.syncedFrame !== null;
  }

  private dropSurface(key: string): void {
    this.surfaces.delete(key);
    this.surfaceEvents.delete(key);
    this.surfaceBuffers.delete(key);
  }

  private dropConn(conn: number): void {
    this.openConns.delete(conn);
    const prefix = `${conn}:`;
    for (const key of Array.from(this.surfaces.keys())) {
      if (key.startsWith(prefix)) this.dropSurface(key);
    }
    for (const key of Array.from(this.surfaceEvents.keys())) {
      if (key.startsWith(prefix)) this.surfaceEvents.delete(key);
    }
    for (const key of Array.from(this.surfaceBuffers.keys())) {
      if (key.startsWith(prefix)) this.surfaceBuffers.delete(key);
    }
  }

  ingest(raw: Buffer, options?: { immutable?: boolean }): void {
    const immutable = options?.immutable === true;
    for (const frame of splitStreamV2Frames(raw)) {
      if (frame.length === 0) continue;
      const t = frame[0];
      if (t === FRAME_FEATURE) {
        this.features.push(Buffer.from(frame));
      } else if (t === FRAME_CONN_OPEN && frame.length >= 5) {
        const conn = frame.readUInt32LE(1);
        this.openConns.set(conn, Buffer.from(frame));
      } else if (t === FRAME_CONN_CLOSE && frame.length >= 5) {
        const conn = frame.readUInt32LE(1);
        this.dropConn(conn);
      } else if (t === FRAME_SURFACE && frame.length >= SURFACE_LEN) {
        const conn = frame.readUInt32LE(1);
        const surface = frame.readUInt32LE(5);
        this.surfaces.set(`${conn}:${surface}`, Buffer.from(frame));
      } else if (t === FRAME_EVENT && frame.length >= 7) {
        const op = frame.readUInt16LE(1);
        if (op === EVENT_OP_SYNCED) {
          this.syncedFrame = Buffer.from(frame);
        } else if (PERSISTENT_SURFACE_EVENT_OPS.has(op) && frame.length >= 15) {
          const conn = frame.readUInt32LE(7);
          const surface = frame.readUInt32LE(11);
          const key = `${conn}:${surface}`;
          if (op === 3 && frame.length >= 19 && frame.readUInt32LE(15) === SURFACE_DESTROYED) {
            this.dropSurface(key);
          } else {
            let map = this.surfaceEvents.get(key);
            if (!map) {
              map = new Map<number, Buffer>();
              this.surfaceEvents.set(key, map);
            }
            map.set(op, Buffer.from(frame));
          }
        }
      } else if ((t === FRAME_BUFFER || t === FRAME_BUFFER_LZ) && frame.length >= BUFFER_HEADER) {
        const conn = frame.readUInt32LE(1);
        const surface = frame.readUInt32LE(5);
        const width = frame.readInt32LE(9);
        const height = frame.readInt32LE(13);
        const nRects = frame.readUInt32LE(17);
        const key = `${conn}:${surface}`;
        const retained =
          immutable && frame.byteLength * 5 >= frame.buffer.byteLength * 4
            ? frame
            : Buffer.from(frame);

        let isFullReplace = false;
        if (nRects === 1 && frame.length >= BUFFER_HEADER + 16) {
          const rx = frame.readInt32LE(BUFFER_HEADER);
          const ry = frame.readInt32LE(BUFFER_HEADER + 4);
          const rw = frame.readInt32LE(BUFFER_HEADER + 8);
          const rh = frame.readInt32LE(BUFFER_HEADER + 12);
          if (rx <= 0 && ry <= 0 && rw >= width && rh >= height) {
            isFullReplace = true;
          }
        }

        if (isFullReplace) {
          const log = this.surfaceBuffers.get(key);
          if (log) {
            for (let i = 0; i < log.count; i++) {
              log.patches[(log.head + i) % MAX_SURFACE_BUFFER_PATCHES] = undefined;
            }
            log.base = retained;
            log.head = 0;
            log.count = 0;
            log.bytes = retained.length;
          } else {
            this.surfaceBuffers.set(key, {
              base: retained,
              patches: new Array<Buffer | undefined>(MAX_SURFACE_BUFFER_PATCHES),
              head: 0,
              count: 0,
              bytes: retained.length,
            });
          }
        } else {
          const log = this.surfaceBuffers.get(key);
          if (!log) {
            this.surfaceBuffers.set(key, {
              base: retained,
              patches: new Array<Buffer | undefined>(MAX_SURFACE_BUFFER_PATCHES),
              head: 0,
              count: 0,
              bytes: retained.length,
            });
          } else if (log.base === null) {
            log.base = retained;
            log.head = 0;
            log.count = 0;
            log.bytes = retained.length;
          } else {
            if (log.count === MAX_SURFACE_BUFFER_PATCHES) {
              const removed = log.patches[log.head]!;
              log.bytes -= removed.length;
              log.patches[log.head] = retained;
              log.head = (log.head + 1) % MAX_SURFACE_BUFFER_PATCHES;
              log.bytes += retained.length;
            } else {
              const tail = (log.head + log.count) % MAX_SURFACE_BUFFER_PATCHES;
              log.patches[tail] = retained;
              log.count += 1;
              log.bytes += retained.length;
            }
            while (log.count > 0 && log.bytes > MAX_SURFACE_BUFFER_BYTES) {
              if (log.count > 1) {
                const removed = log.patches[log.head]!;
                log.patches[log.head] = undefined;
                log.head = (log.head + 1) % MAX_SURFACE_BUFFER_PATCHES;
                log.count -= 1;
                log.bytes -= removed.length;
              } else {
                log.bytes -= log.base.length;
                const promoted = log.patches[log.head]!;
                log.patches[log.head] = undefined;
                log.base = promoted;
                log.head = 0;
                log.count = 0;
              }
            }
          }
        }
      }
    }
  }

  buildSurfaceBufferFrames(): Buffer[] {
    const out: Buffer[] = [];
    for (const log of this.surfaceBuffers.values()) {
      if (log.base) out.push(log.base);
      for (let i = 0; i < log.count; i++) {
        const patch = log.patches[(log.head + i) % MAX_SURFACE_BUFFER_PATCHES];
        if (patch) out.push(patch);
      }
    }
    return out;
  }

  buildSnapshotFrames(): Buffer[] {
    const out: Buffer[] = [];
    for (const f of this.features) out.push(f);
    for (const f of this.openConns.values()) out.push(f);
    for (const f of this.surfaces.values()) out.push(f);

    for (const evMap of this.surfaceEvents.values()) {
      for (const op of REPLAY_EVENT_OP_ORDER) {
        const f = evMap.get(op);
        if (f) out.push(f);
      }
    }

    for (const f of this.buildSurfaceBufferFrames()) {
      out.push(f);
    }

    if (this.syncedFrame) {
      out.push(this.syncedFrame);
    }
    return out;
  }
}

interface ViewerRecord {
  id: number;
  clientId: string;
  ws: WebSocket;
  syncedSent: boolean;
  /** True when the viewer sent wland set_suspended(1) (e.g. hidden tab or backgrounded Hi0.app). */
  suspended: boolean;
  /** True when pixel frames are being shed due to outbound WebSocket backpressure. */
  sheddingPixels: boolean;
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

  private upstream: WebSocket | null = null;
  private upstreamInitSent = false;
  private upstreamFramesReceived = false;
  private upstreamSuspended = false;
  private pendingUpstream: Buffer[] = [];
  private pendingUpstreamBytes = 0;
  private ledger = new DisplayProtocolLedger();
  private viewers = new Map<number, ViewerRecord>();
  private activeViewportViewerId: number | null = null;
  private ackedSerials = new Set<string>();
  private deferredShadowAcks = new Map<string, Buffer>();
  private deferredShadowAckTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingBackpressureAcks: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }> = [];
  private sheddingDrainTimers = new Map<number, ReturnType<typeof setTimeout>>();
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

  private replaySurfaceBuffersTo(viewer: ViewerRecord): void {
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.checkViewerBufferLimit(viewer)) return;
    const frames = this.ledger.buildSurfaceBufferFrames();
    for (const frame of frames) {
      if (viewer.ws.readyState !== WebSocket.OPEN) return;
      if (!this.checkViewerBufferLimit(viewer)) return;
      viewer.ws.send(frame, { binary: true });
    }
  }

  private replayLedgerTo(viewer: ViewerRecord): void {
    if (viewer.ws.readyState !== WebSocket.OPEN) return;
    if (!this.checkViewerBufferLimit(viewer)) return;
    const frames = this.ledger.buildSnapshotFrames();
    for (const frame of frames) {
      if (viewer.ws.readyState !== WebSocket.OPEN) return;
      if (!this.checkViewerBufferLimit(viewer)) return;
      viewer.ws.send(frame, { binary: true });
    }
    viewer.syncedSent = true;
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
        if (viewer.syncedSent) {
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
            if (this.ledger.isSynced() && !viewer.syncedSent) {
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
