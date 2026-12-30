import {
  BUFFER_HEADER,
  EVENT_OP_SYNCED,
  extractStreamV2SurfaceRootKey,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_CALL,
  FRAME_CONN_CLOSE,
  FRAME_CONN_OPEN,
  FRAME_EVENT,
  FRAME_FEATURE,
  FRAME_SURFACE,
  isSurfaceSubscribed,
  splitStreamV2Frames,
  SURFACE_DESTROYED,
  SURFACE_LEN,
} from './display-surface-filter.js';

// EVENT opcodes that represent persistent surface state to replay to late-joining viewers
const PERSISTENT_SURFACE_EVENT_OPS = new Set([2, 3, 8, 14, 15, 16, 17]);
const REPLAY_EVENT_OP_ORDER = [14, 2, 16, 15, 8, 17, 3];
const CALL_OP_SET_VISIBLE = 31;

export const MAX_SURFACE_BUFFER_BYTES = 6 * 1024 * 1024;
export const MAX_SURFACE_BUFFER_FRAMES = 32;
export const MAX_SURFACE_BUFFER_PATCHES = MAX_SURFACE_BUFFER_FRAMES - 1;

interface KeyframeNeededRequest {
  key: string;
  conn: number;
  surface: number;
}

interface DisplayProtocolLedgerOptions {
  onKeyframeNeeded?: (req: KeyframeNeededRequest) => void;
}

interface SurfaceBufferLog {
  conn: number;
  surface: number;
  base: Buffer | null;
  /** True when `base` aliases an external buffer or has been handed out via snapshot replay. */
  baseShared: boolean;
  patches: Array<Buffer | undefined>;
  head: number;
  count: number;
  bytes: number;
  needsKeyframe: boolean;
}

/**
 * Encodes a STREAM v2 `wland_set_visible(0)` + `wland_set_visible(1)` refresh pair
 * to request a fresh full-surface keyframe from upstream wlandr.
 */
export function buildSurfaceKeyframeRequestFrames(conn: number, surface: number): Buffer {
  const encodeVisible = (visible: number): Buffer => {
    const buf = Buffer.alloc(19);
    buf[0] = FRAME_CALL;
    buf.writeUInt16LE(CALL_OP_SET_VISIBLE, 1);
    buf.writeUInt32LE(12, 3);
    buf.writeUInt32LE(conn >>> 0, 7);
    buf.writeUInt32LE(surface >>> 0, 11);
    buf.writeUInt32LE(visible >>> 0, 15);
    return buf;
  };
  return Buffer.concat([encodeVisible(0), encodeVisible(1)]);
}

function isFullReplaceFrame(frame: Buffer, width: number, height: number, nRects: number): boolean {
  if (width <= 0 || height <= 0 || nRects !== 1 || frame.length < BUFFER_HEADER + 16) {
    return false;
  }
  const rx = frame.readInt32LE(BUFFER_HEADER);
  const ry = frame.readInt32LE(BUFFER_HEADER + 4);
  const rw = frame.readInt32LE(BUFFER_HEADER + 8);
  const rh = frame.readInt32LE(BUFFER_HEADER + 12);
  return rx <= 0 && ry <= 0 && rw >= width && rh >= height;
}

function canCompositeRawPatchIntoBase(base: Buffer | null, patch: Buffer): base is Buffer {
  if (!base || base[0] !== FRAME_BUFFER || patch[0] !== FRAME_BUFFER) return false;
  if (base.length < BUFFER_HEADER + 16 || patch.length < BUFFER_HEADER) return false;

  const baseW = base.readInt32LE(9);
  const baseH = base.readInt32LE(13);
  const baseN = base.readUInt32LE(17);
  if (baseW <= 0 || baseH <= 0 || baseN !== 1) return false;

  const brx = base.readInt32LE(BUFFER_HEADER);
  const bry = base.readInt32LE(BUFFER_HEADER + 4);
  const brw = base.readInt32LE(BUFFER_HEADER + 8);
  const brh = base.readInt32LE(BUFFER_HEADER + 12);
  if (brx !== 0 || bry !== 0 || brw !== baseW || brh !== baseH) return false;
  if (base.length < BUFFER_HEADER + 16 + baseW * baseH * 4) return false;

  const patchW = patch.readInt32LE(9);
  const patchH = patch.readInt32LE(13);
  const patchN = patch.readUInt32LE(17);
  if (patchW !== baseW || patchH !== baseH || patchN === 0) return false;

  const headerEnd = BUFFER_HEADER + patchN * 16;
  if (patch.length < headerEnd) return false;
  let pixelBytes = 0;
  for (let i = 0; i < patchN; i++) {
    const r = BUFFER_HEADER + i * 16;
    const rw = patch.readInt32LE(r + 8);
    const rh = patch.readInt32LE(r + 12);
    if (rw <= 0 || rh <= 0) return false;
    pixelBytes += rw * rh * 4;
  }
  return headerEnd + pixelBytes <= patch.length;
}

function compositeRawPatchIntoMutableBase(base: Buffer, patch: Buffer): void {
  const baseW = base.readInt32LE(9);
  const baseH = base.readInt32LE(13);
  const basePixOff = BUFFER_HEADER + 16;
  const baseStride = baseW * 4;
  const patchN = patch.readUInt32LE(17);
  let patchPixOff = BUFFER_HEADER + patchN * 16;

  for (let i = 0; i < patchN; i++) {
    const r = BUFFER_HEADER + i * 16;
    const rx = patch.readInt32LE(r);
    const ry = patch.readInt32LE(r + 4);
    const rw = patch.readInt32LE(r + 8);
    const rh = patch.readInt32LE(r + 12);
    const srcStride = rw * 4;

    const x0 = Math.max(0, rx);
    const y0 = Math.max(0, ry);
    const x1 = Math.min(baseW, rx + rw);
    const y1 = Math.min(baseH, ry + rh);
    if (x1 > x0 && y1 > y0) {
      const copyRowBytes = (x1 - x0) * 4;
      const srcColOff = (x0 - rx) * 4;
      for (let y = y0; y < y1; y++) {
        const srcStart = patchPixOff + (y - ry) * srcStride + srcColOff;
        const dstStart = basePixOff + y * baseStride + x0 * 4;
        patch.copy(base, dstStart, srcStart, srcStart + copyRowBytes);
      }
    }
    patchPixOff += rw * rh * 4;
  }
}

export class DisplayProtocolLedger {
  private readonly onKeyframeNeeded?: (req: KeyframeNeededRequest) => void;
  private features: Buffer[] = [];
  private openConns = new Map<number, Buffer>();
  private surfaces = new Map<string, Buffer>();
  private surfaceRoots = new Map<string, string>();
  private surfaceEvents = new Map<string, Map<number, Buffer>>();
  private surfaceBuffers = new Map<string, SurfaceBufferLog>();
  private syncedFrame: Buffer | null = null;

  constructor(options?: DisplayProtocolLedgerOptions) {
    this.onKeyframeNeeded = options?.onKeyframeNeeded;
  }

  reset(): void {
    this.features = [];
    this.openConns.clear();
    this.surfaces.clear();
    this.surfaceRoots.clear();
    this.surfaceEvents.clear();
    this.surfaceBuffers.clear();
    this.syncedFrame = null;
  }

  isSynced(): boolean {
    return this.syncedFrame !== null;
  }

  surfaceNeedsKeyframe(key: string): boolean {
    return this.surfaceBuffers.get(key)?.needsKeyframe === true;
  }

  getSurfacesNeedingKeyframe(): string[] {
    const out: string[] = [];
    for (const [key, log] of this.surfaceBuffers.entries()) {
      if (log.needsKeyframe) out.push(key);
    }
    return out;
  }

  resolveSurfaceRootKey(key: string): string | null {
    return this.surfaceRoots.get(key) ?? null;
  }

  private dropSurface(key: string): void {
    this.surfaces.delete(key);
    this.surfaceRoots.delete(key);
    this.surfaceEvents.delete(key);
    this.surfaceBuffers.delete(key);
  }

  private dropConn(conn: number): void {
    this.openConns.delete(conn);
    const prefix = `${conn}:`;
    for (const key of Array.from(this.surfaces.keys())) {
      if (key.startsWith(prefix)) this.dropSurface(key);
    }
    for (const key of Array.from(this.surfaceRoots.keys())) {
      if (key.startsWith(prefix)) this.surfaceRoots.delete(key);
    }
    for (const key of Array.from(this.surfaceEvents.keys())) {
      if (key.startsWith(prefix)) this.surfaceEvents.delete(key);
    }
    for (const key of Array.from(this.surfaceBuffers.keys())) {
      if (key.startsWith(prefix)) this.surfaceBuffers.delete(key);
    }
  }

  private markNeedsKeyframe(key: string, log: SurfaceBufferLog): void {
    const wasNeeded = log.needsKeyframe;
    log.needsKeyframe = true;
    if (!wasNeeded) {
      this.onKeyframeNeeded?.({ key, conn: log.conn, surface: log.surface });
    }
  }

  private evictOldestPatch(key: string, log: SurfaceBufferLog): void {
    if (log.count === 0) return;
    const removed = log.patches[log.head]!;
    log.patches[log.head] = undefined;
    log.head = (log.head + 1) % MAX_SURFACE_BUFFER_PATCHES;
    log.count -= 1;
    log.bytes -= removed.length;

    if (canCompositeRawPatchIntoBase(log.base, removed)) {
      if (log.baseShared) {
        log.base = Buffer.from(log.base);
        log.baseShared = false;
      }
      compositeRawPatchIntoMutableBase(log.base, removed);
    } else {
      // Lossless compositing unavailable (e.g. LZ4 patch or missing/mismatched base):
      // never overwrite log.base with a partial patch; request a fresh full keyframe instead.
      this.markNeedsKeyframe(key, log);
    }
  }

  private ingestBufferFrame(
    frame: Buffer,
    immutable: boolean,
  ): void {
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
    const retainedIsShared = retained === frame;
    const fullReplace = isFullReplaceFrame(frame, width, height, nRects);

    if (fullReplace) {
      const log = this.surfaceBuffers.get(key);
      if (log) {
        for (let i = 0; i < log.count; i++) {
          log.patches[(log.head + i) % MAX_SURFACE_BUFFER_PATCHES] = undefined;
        }
        log.base = retained;
        log.baseShared = retainedIsShared;
        log.head = 0;
        log.count = 0;
        log.bytes = retained.length;
        log.needsKeyframe = false;
      } else {
        this.surfaceBuffers.set(key, {
          conn,
          surface,
          base: retained,
          baseShared: retainedIsShared,
          patches: new Array<Buffer | undefined>(MAX_SURFACE_BUFFER_PATCHES),
          head: 0,
          count: 0,
          bytes: retained.length,
          needsKeyframe: false,
        });
      }
      return;
    }

    // Partial dirty rect: NEVER promote to log.base!
    let log = this.surfaceBuffers.get(key);
    if (!log) {
      log = {
        conn,
        surface,
        base: null,
        baseShared: false,
        patches: new Array<Buffer | undefined>(MAX_SURFACE_BUFFER_PATCHES),
        head: 0,
        count: 0,
        bytes: 0,
        needsKeyframe: false,
      };
      this.surfaceBuffers.set(key, log);
    }

    if (log.base === null) {
      this.markNeedsKeyframe(key, log);
    } else if (
      log.base.length >= BUFFER_HEADER &&
      (log.base.readInt32LE(9) !== width || log.base.readInt32LE(13) !== height)
    ) {
      this.markNeedsKeyframe(key, log);
    }

    if (log.count === MAX_SURFACE_BUFFER_PATCHES) {
      this.evictOldestPatch(key, log);
    }

    const tail = (log.head + log.count) % MAX_SURFACE_BUFFER_PATCHES;
    log.patches[tail] = retained;
    log.count += 1;
    log.bytes += retained.length;

    while (log.count > 0 && log.bytes > MAX_SURFACE_BUFFER_BYTES) {
      this.evictOldestPatch(key, log);
    }
  }

  ingest(raw: Buffer, options?: { immutable?: boolean }): void {
    this.ingestFrames(splitStreamV2Frames(raw), options);
  }

  ingestFrames(frames: readonly Buffer[], options?: { immutable?: boolean }): void {
    const immutable = options?.immutable === true;
    for (const frame of frames) {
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
        const key = `${conn}:${surface}`;
        this.surfaces.set(key, Buffer.from(frame));
        const rootKey = extractStreamV2SurfaceRootKey(frame);
        if (rootKey) {
          this.surfaceRoots.set(key, rootKey);
        } else {
          this.surfaceRoots.delete(key);
        }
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
        this.ingestBufferFrame(frame, immutable);
      }
    }
  }

  private matchesSubscription(
    key: string,
    subscribedSurfaces?: ReadonlySet<string> | null,
  ): boolean {
    return isSurfaceSubscribed(key, subscribedSurfaces, (k) => this.resolveSurfaceRootKey(k));
  }

  buildSurfaceBufferFrames(subscribedSurfaces?: ReadonlySet<string> | null): Buffer[] {
    const out: Buffer[] = [];
    for (const [key, log] of this.surfaceBuffers.entries()) {
      if (!this.matchesSubscription(key, subscribedSurfaces)) continue;
      if (log.base) {
        log.baseShared = true;
        out.push(log.base);
      }
      for (let i = 0; i < log.count; i++) {
        const patch = log.patches[(log.head + i) % MAX_SURFACE_BUFFER_PATCHES];
        if (patch) out.push(patch);
      }
    }
    return out;
  }

  buildSurfaceStateFrames(
    surfaceKeys: ReadonlySet<string> | null,
    excludeKeys?: ReadonlySet<string> | null,
  ): Buffer[] {
    if (surfaceKeys !== null && surfaceKeys.size === 0) return [];
    const include = (key: string): boolean => {
      if (excludeKeys && this.matchesSubscription(key, excludeKeys)) return false;
      return this.matchesSubscription(key, surfaceKeys);
    };
    const out: Buffer[] = [];
    for (const [key, frame] of this.surfaces.entries()) {
      if (include(key)) out.push(frame);
    }
    for (const [key, evMap] of this.surfaceEvents.entries()) {
      if (!include(key)) continue;
      for (const op of REPLAY_EVENT_OP_ORDER) {
        const frame = evMap.get(op);
        if (frame) out.push(frame);
      }
    }
    for (const [key, log] of this.surfaceBuffers.entries()) {
      if (!include(key)) continue;
      if (log.base) {
        log.baseShared = true;
        out.push(log.base);
      }
      for (let i = 0; i < log.count; i++) {
        const patch = log.patches[(log.head + i) % MAX_SURFACE_BUFFER_PATCHES];
        if (patch) out.push(patch);
      }
    }
    return out;
  }

  buildSnapshotFrames(subscribedSurfaces?: ReadonlySet<string> | null): Buffer[] {
    const out: Buffer[] = [];
    for (const f of this.features) out.push(f);
    for (const f of this.openConns.values()) out.push(f);
    for (const [key, f] of this.surfaces.entries()) {
      if (this.matchesSubscription(key, subscribedSurfaces)) out.push(f);
    }

    for (const [key, evMap] of this.surfaceEvents.entries()) {
      if (!this.matchesSubscription(key, subscribedSurfaces)) continue;
      for (const op of REPLAY_EVENT_OP_ORDER) {
        const f = evMap.get(op);
        if (f) out.push(f);
      }
    }

    for (const f of this.buildSurfaceBufferFrames(subscribedSurfaces)) {
      out.push(f);
    }

    if (this.syncedFrame) {
      out.push(this.syncedFrame);
    }
    return out;
  }
}
