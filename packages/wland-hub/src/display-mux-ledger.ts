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
export const BUFFER_HEADER = 21;
export const SURFACE_DESTROYED = 0xffffffff;

// EVENT opcodes that represent persistent surface state to replay to late-joining viewers
const PERSISTENT_SURFACE_EVENT_OPS = new Set([2, 3, 8, 14, 15, 16, 17]);
const REPLAY_EVENT_OP_ORDER = [14, 2, 16, 15, 8, 17, 3];
const EVENT_OP_SYNCED = 13;

export const MAX_SURFACE_BUFFER_BYTES = 6 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_SURFACE_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_SURFACE_BUFFER_FRAMES = 32;
export const MAX_SURFACE_BUFFER_PATCHES = MAX_SURFACE_BUFFER_FRAMES - 1;

function streamV2FrameLen(buf: Buffer, off: number, total = buf.length): number {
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

export function retainImmutableBufferFrame(frame: Buffer, immutable: boolean): Buffer {
  return immutable && frame.byteLength * 5 >= frame.buffer.byteLength * 4
    ? frame
    : Buffer.from(frame);
}

export function isFullReplaceBufferFrame(frame: Buffer): boolean {
  if (frame.length < BUFFER_HEADER + 16) return false;
  const width = frame.readInt32LE(9);
  const height = frame.readInt32LE(13);
  const nRects = frame.readUInt32LE(17);
  if (nRects !== 1) return false;
  const rx = frame.readInt32LE(BUFFER_HEADER);
  const ry = frame.readInt32LE(BUFFER_HEADER + 4);
  const rw = frame.readInt32LE(BUFFER_HEADER + 8);
  const rh = frame.readInt32LE(BUFFER_HEADER + 12);
  return rx <= 0 && ry <= 0 && rw >= width && rh >= height;
}

interface SurfaceBufferLog {
  base: Buffer | null;
  patches: Buffer[];
  bytes: number;
  needsFullResync: boolean;
}

export interface SurfaceBufferEntry {
  surfaceKey: string;
  frame: Buffer;
}

export interface DisplayProtocolLedgerOptions {
  maxSurfaceBufferBytes?: number;
  maxTotalSurfaceBufferBytes?: number;
}

export class DisplayProtocolLedger {
  private readonly maxSurfaceBufferBytes: number;
  private readonly maxTotalSurfaceBufferBytes: number;

  private features: Buffer[] = [];
  private openConns = new Map<number, Buffer>();
  private surfaces = new Map<string, Buffer>();
  private surfaceEvents = new Map<string, Map<number, Buffer>>();
  private surfaceBuffers = new Map<string, SurfaceBufferLog>();
  private activeBufferKeys = new Set<string>();
  private totalSurfaceBufferBytes = 0;
  private syncedFrame: Buffer | null = null;

  constructor(options?: DisplayProtocolLedgerOptions) {
    this.maxSurfaceBufferBytes =
      typeof options?.maxSurfaceBufferBytes === 'number' &&
      Number.isFinite(options.maxSurfaceBufferBytes) &&
      options.maxSurfaceBufferBytes > 0
        ? Math.floor(options.maxSurfaceBufferBytes)
        : MAX_SURFACE_BUFFER_BYTES;
    this.maxTotalSurfaceBufferBytes =
      typeof options?.maxTotalSurfaceBufferBytes === 'number' &&
      Number.isFinite(options.maxTotalSurfaceBufferBytes) &&
      options.maxTotalSurfaceBufferBytes > 0
        ? Math.floor(options.maxTotalSurfaceBufferBytes)
        : DEFAULT_MAX_TOTAL_SURFACE_BUFFER_BYTES;
  }

  reset(): void {
    this.features = [];
    this.openConns.clear();
    this.surfaces.clear();
    this.surfaceEvents.clear();
    this.surfaceBuffers.clear();
    this.activeBufferKeys.clear();
    this.totalSurfaceBufferBytes = 0;
    this.syncedFrame = null;
  }

  isSynced(): boolean {
    return this.syncedFrame !== null;
  }

  getSyncedFrame(): Buffer | null {
    return this.syncedFrame;
  }

  getTotalSurfaceBufferBytes(): number {
    return this.totalSurfaceBufferBytes;
  }

  isSurfacePendingFullResync(conn: number, surface: number): boolean {
    return this.surfaceBuffers.get(`${conn}:${surface}`)?.needsFullResync === true;
  }

  private markSurfaceOverflowed(key: string, log: SurfaceBufferLog): void {
    if (log.bytes > 0) {
      this.totalSurfaceBufferBytes = Math.max(0, this.totalSurfaceBufferBytes - log.bytes);
    }
    log.base = null;
    log.patches.length = 0;
    log.bytes = 0;
    log.needsFullResync = true;
    this.activeBufferKeys.delete(key);
  }

  private touchActiveSurfaceKey(key: string): void {
    this.activeBufferKeys.delete(key);
    this.activeBufferKeys.add(key);
  }

  private enforceTotalBufferCap(protectedKey: string): void {
    while (this.totalSurfaceBufferBytes > this.maxTotalSurfaceBufferBytes) {
      let victimKey: string | null = null;
      for (const candidateKey of this.activeBufferKeys) {
        if (candidateKey !== protectedKey) {
          victimKey = candidateKey;
          break;
        }
      }
      if (victimKey !== null) {
        const victim = this.surfaceBuffers.get(victimKey);
        if (victim) {
          this.markSurfaceOverflowed(victimKey, victim);
        } else {
          this.activeBufferKeys.delete(victimKey);
        }
        continue;
      }
      const current = this.surfaceBuffers.get(protectedKey);
      if (current && current.bytes > 0) {
        this.markSurfaceOverflowed(protectedKey, current);
      }
      break;
    }
  }

  private deleteSurfaceBuffer(key: string): void {
    const log = this.surfaceBuffers.get(key);
    if (log && log.bytes > 0) {
      this.totalSurfaceBufferBytes = Math.max(0, this.totalSurfaceBufferBytes - log.bytes);
    }
    this.activeBufferKeys.delete(key);
    this.surfaceBuffers.delete(key);
  }

  private dropSurface(key: string): void {
    this.surfaces.delete(key);
    this.surfaceEvents.delete(key);
    this.deleteSurfaceBuffer(key);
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
      if (key.startsWith(prefix)) this.deleteSurfaceBuffer(key);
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
        const key = `${conn}:${surface}`;
        const retained = retainImmutableBufferFrame(frame, immutable);
        const isFullReplace = isFullReplaceBufferFrame(frame);

        let log = this.surfaceBuffers.get(key);
        if (isFullReplace) {
          if (!log) {
            log = {
              base: null,
              patches: [],
              bytes: 0,
              needsFullResync: false,
            };
            this.surfaceBuffers.set(key, log);
          } else if (log.bytes > 0) {
            this.totalSurfaceBufferBytes = Math.max(0, this.totalSurfaceBufferBytes - log.bytes);
          }
          log.patches.length = 0;
          if (retained.length > this.maxTotalSurfaceBufferBytes) {
            log.base = null;
            log.bytes = 0;
            log.needsFullResync = true;
            this.activeBufferKeys.delete(key);
          } else {
            log.base = retained;
            log.bytes = retained.length;
            log.needsFullResync = false;
            this.totalSurfaceBufferBytes += retained.length;
            this.touchActiveSurfaceKey(key);
            this.enforceTotalBufferCap(key);
          }
        } else if (!log) {
          if (retained.length > this.maxSurfaceBufferBytes || retained.length > this.maxTotalSurfaceBufferBytes) {
            this.surfaceBuffers.set(key, {
              base: null,
              patches: [],
              bytes: 0,
              needsFullResync: true,
            });
          } else {
            this.surfaceBuffers.set(key, {
              base: retained,
              patches: [],
              bytes: retained.length,
              needsFullResync: false,
            });
            this.totalSurfaceBufferBytes += retained.length;
            this.touchActiveSurfaceKey(key);
            this.enforceTotalBufferCap(key);
          }
        } else if (log.needsFullResync || log.base === null) {
          // Surface previously overflowed or was evicted under global cap; wait for a clean full-replace frame.
          continue;
        } else {
          const nextBytes = log.bytes + retained.length;
          if (log.patches.length >= MAX_SURFACE_BUFFER_PATCHES || nextBytes > this.maxSurfaceBufferBytes) {
            // Never drop middle dirty-rect patches or promote a partial patch to base.
            this.markSurfaceOverflowed(key, log);
          } else {
            log.patches.push(retained);
            log.bytes = nextBytes;
            this.totalSurfaceBufferBytes += retained.length;
            this.touchActiveSurfaceKey(key);
            this.enforceTotalBufferCap(key);
          }
        }
      }
    }
  }

  buildSurfaceBufferEntries(): SurfaceBufferEntry[] {
    const out: SurfaceBufferEntry[] = [];
    for (const [surfaceKey, log] of this.surfaceBuffers.entries()) {
      if (log.needsFullResync || !log.base) continue;
      out.push({ surfaceKey, frame: log.base });
      for (const patch of log.patches) {
        out.push({ surfaceKey, frame: patch });
      }
    }
    return out;
  }

  buildSurfaceBufferFrames(): Buffer[] {
    const out: Buffer[] = [];
    for (const log of this.surfaceBuffers.values()) {
      if (log.needsFullResync || !log.base) continue;
      out.push(log.base);
      for (const patch of log.patches) {
        out.push(patch);
      }
    }
    return out;
  }

  buildMetadataSnapshotFrames(): Buffer[] {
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
    return out;
  }

  buildSnapshotFrames(): Buffer[] {
    const out = this.buildMetadataSnapshotFrames();
    for (const f of this.buildSurfaceBufferFrames()) {
      out.push(f);
    }
    if (this.syncedFrame) {
      out.push(this.syncedFrame);
    }
    return out;
  }
}
