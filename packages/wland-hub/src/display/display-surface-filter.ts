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

export const SURFACE_LEN = 65;
export const BUFFER_HEADER = 21;
export const SURFACE_DESTROYED = 0xffffffff;
export const EVENT_OP_SYNCED = 13;

/**
 * Private DisplayMux control CALL opcode for runtime per-viewer surface subscription updates.
 * Intercepted by DisplayMux and never forwarded upstream to wlandr.
 */
export const CALL_OP_SUBSCRIBE_SURFACES = 0xff01;

// CALL opcodes allowed even in read-only mode (includes CALL 41 set_keymap from wland v0.1.0-261208)
export const SETUP_CALL_OPS = new Set([1, 2, 3, 4, 5, 16, 30, 33, 41]);
// Per-viewer viewport geometry CALL opcodes
export const VIEWPORT_CALL_OPS = new Set([3, 4, 30]);
// Active user interaction CALL opcodes that promote a non-passive viewer to own shared viewport/bounds
export const ACTIVE_VIEWER_OPS = new Set([
  6, 8, 11, 12, 13, 15, 19, 20, 21, 23, 29, 32, 34, 35, 36, 37, 38, 39, 40,
]);

export function buildSetSuspendedCallFrame(suspended: boolean): Buffer {
  const buf = Buffer.alloc(11);
  buf[0] = FRAME_CALL;
  buf.writeUInt16LE(5, 1);
  buf.writeUInt32LE(4, 3);
  buf.writeUInt32LE(suspended ? 1 : 0, 7);
  return buf;
}

const SURFACE_KEY_RE = /^\d+:\d+$/;
const MAX_STREAM_V2_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_STREAM_V2_RECTS = 65_536;
const DEFAULT_MAX_REMAINDER_BYTES = 32 * 1024 * 1024;

// FRAME_EVENT opcodes whose payload begins with (conn: u32, surface: u32) at offset 7.
const SURFACE_SCOPED_EVENT_OPS = new Set([2, 3, 4, 6, 8, 9, 14, 15, 16, 17, 18]);

const FRAME_LEN_INCOMPLETE = -1;
const FRAME_LEN_MALFORMED = -2;

function streamV2FrameLen(buf: Buffer, off: number, total = buf.length): number {
  const room = total - off;
  if (room < 1) return FRAME_LEN_INCOMPLETE;
  const u32 = (at: number) => (at + 4 <= total ? buf.readUInt32LE(at) : -1);
  const t = buf[off];
  let len: number;
  switch (t) {
    case 1: {
      if (room < 9) return FRAME_LEN_INCOMPLETE;
      len = 9 + u32(off + 5);
      break;
    }
    case FRAME_CONN_OPEN:
    case FRAME_CONN_CLOSE:
      return room < 5 ? FRAME_LEN_INCOMPLETE : 5;
    case FRAME_BUFFER: {
      if (room < BUFFER_HEADER) return FRAME_LEN_INCOMPLETE;
      const n = u32(off + 17);
      if (n < 0 || n > MAX_STREAM_V2_RECTS) return FRAME_LEN_MALFORMED;
      if (room < BUFFER_HEADER + n * 16) return FRAME_LEN_INCOMPLETE;
      len = BUFFER_HEADER + n * 16;
      for (let i = 0; i < n; i++) {
        const r = off + BUFFER_HEADER + i * 16;
        const w = buf.readInt32LE(r + 8);
        const h = buf.readInt32LE(r + 12);
        if (w < 0 || h < 0) return FRAME_LEN_MALFORMED;
        len += w * h * 4;
        if (!Number.isSafeInteger(len) || len > MAX_STREAM_V2_FRAME_BYTES) {
          return FRAME_LEN_MALFORMED;
        }
      }
      break;
    }
    case 5: {
      if (room < 17) return FRAME_LEN_INCOMPLETE;
      const bl = u32(off + 9);
      if (bl < 0 || bl > MAX_STREAM_V2_FRAME_BYTES) return FRAME_LEN_MALFORMED;
      if (off + 13 + bl + 4 > total) return FRAME_LEN_INCOMPLETE;
      const al = u32(off + 13 + bl);
      if (al < 0 || al > MAX_STREAM_V2_FRAME_BYTES) return FRAME_LEN_MALFORMED;
      len = 13 + bl + 4 + al;
      break;
    }
    case 6:
      return room < 13 ? FRAME_LEN_INCOMPLETE : 13;
    case FRAME_BUFFER_LZ: {
      if (room < BUFFER_HEADER) return FRAME_LEN_INCOMPLETE;
      const n = u32(off + 17);
      if (n < 0 || n > MAX_STREAM_V2_RECTS) return FRAME_LEN_MALFORMED;
      if (off + BUFFER_HEADER + n * 16 + 8 > total) return FRAME_LEN_INCOMPLETE;
      const comp = u32(off + BUFFER_HEADER + n * 16 + 4);
      if (comp < 0 || comp > MAX_STREAM_V2_FRAME_BYTES) return FRAME_LEN_MALFORMED;
      len = BUFFER_HEADER + n * 16 + 8 + comp;
      break;
    }
    case FRAME_HANDLE_OPEN: {
      if (room < 17) return FRAME_LEN_INCOMPLETE;
      len = 17 + u32(off + 13);
      break;
    }
    case FRAME_HANDLE_CLOSE:
    case FRAME_ACK:
      return room < 9 ? FRAME_LEN_INCOMPLETE : 9;
    case FRAME_FEATURE: {
      if (room < 9) return FRAME_LEN_INCOMPLETE;
      len = 9 + u32(off + 5);
      break;
    }
    case 18:
      return room < 9 ? FRAME_LEN_INCOMPLETE : 9;
    case FRAME_CALL:
    case FRAME_EVENT: {
      if (room < 7) return FRAME_LEN_INCOMPLETE;
      len = 7 + u32(off + 3);
      break;
    }
    case FRAME_SURFACE:
      return room < SURFACE_LEN ? FRAME_LEN_INCOMPLETE : SURFACE_LEN;
    case FRAME_COMMIT: {
      if (room < 25) return FRAME_LEN_INCOMPLETE;
      const rectCount = u32(off + 13);
      const extraLen = u32(off + 21);
      if (rectCount < 0 || rectCount > MAX_STREAM_V2_RECTS) return FRAME_LEN_MALFORMED;
      len = 25 + extraLen + rectCount * 16;
      break;
    }
    default:
      return FRAME_LEN_MALFORMED;
  }
  if (!Number.isSafeInteger(len) || len <= 0 || len > MAX_STREAM_V2_FRAME_BYTES) {
    return FRAME_LEN_MALFORMED;
  }
  return len;
}

function extractStreamV2Frames(
  chunk: Buffer,
  prevRemainder: Buffer | null = null,
): { frames: Buffer[]; remainder: Buffer | null; malformed: boolean; sourceBuffer: Buffer } {
  const buf =
    prevRemainder && prevRemainder.length > 0 ? Buffer.concat([prevRemainder, chunk]) : chunk;
  const frames: Buffer[] = [];
  let remainder: Buffer | null = null;
  let malformed = false;
  let off = 0;

  while (off < buf.length) {
    const len = streamV2FrameLen(buf, off, buf.length);
    if (len === FRAME_LEN_MALFORMED) {
      malformed = true;
      break;
    }
    if (len === FRAME_LEN_INCOMPLETE || off + len > buf.length) {
      remainder = Buffer.from(buf.subarray(off));
      break;
    }
    frames.push(off === 0 && len === buf.length ? buf : buf.subarray(off, off + len));
    off += len;
  }

  return { frames, remainder, malformed, sourceBuffer: buf };
}

/**
 * Splits a buffer into complete STREAM v2 frames.
 * Incomplete trailing half-frames are never emitted as truncated frames.
 */
export function splitStreamV2Frames(buf: Buffer): Buffer[] {
  return extractStreamV2Frames(buf, null).frames;
}

/**
 * Stateful cross-chunk STREAM v2 decoder that buffers incomplete trailing bytes
 * across WebSocket message boundaries so frames spanning chunks reassemble losslessly
 * with zero truncated broadcasts.
 */
export class StreamV2FrameDecoder {
  private readonly maxRemainderBytes: number;
  private remainder: Buffer | null = null;
  private malformedCount = 0;

  constructor(options?: { maxRemainderBytes?: number }) {
    this.maxRemainderBytes =
      typeof options?.maxRemainderBytes === 'number' &&
      Number.isFinite(options.maxRemainderBytes) &&
      options.maxRemainderBytes > 0
        ? Math.floor(options.maxRemainderBytes)
        : DEFAULT_MAX_REMAINDER_BYTES;
  }

  push(chunk: Buffer): { frames: Buffer[]; sourceBuffer: Buffer; reassembled: boolean } {
    if (chunk.length === 0) {
      return { frames: [], sourceBuffer: chunk, reassembled: false };
    }
    const hadRemainder = this.remainder !== null && this.remainder.length > 0;
    const result = extractStreamV2Frames(chunk, this.remainder);
    if (result.malformed) {
      this.malformedCount += 1;
      this.remainder = null;
    } else if (result.remainder && result.remainder.length > this.maxRemainderBytes) {
      this.malformedCount += 1;
      this.remainder = null;
    } else {
      this.remainder = result.remainder;
    }
    return {
      frames: result.frames,
      sourceBuffer: result.sourceBuffer,
      reassembled: hadRemainder,
    };
  }

  pendingBytes(): number {
    return this.remainder ? this.remainder.length : 0;
  }

  getMalformedCount(): number {
    return this.malformedCount;
  }

  reset(): void {
    this.remainder = null;
  }
}

function isPixelStreamV2Frame(frame: Buffer): boolean {
  if (frame.length === 0) return false;
  const t = frame[0];
  return t === FRAME_BUFFER || t === FRAME_BUFFER_LZ || t === FRAME_COMMIT;
}

/**
 * Extracts the owning `${conn}:${surface}` key for surface-scoped STREAM v2 frames.
 * Returns `null` for global control/connection frames that must be delivered to every viewer.
 */
export function extractStreamV2SurfaceKey(frame: Buffer): string | null {
  if (frame.length === 0) return null;
  const t = frame[0];
  if (t === FRAME_BUFFER || t === FRAME_BUFFER_LZ || t === FRAME_COMMIT || t === FRAME_SURFACE) {
    if (frame.length < 9) return null;
    return `${frame.readUInt32LE(1)}:${frame.readUInt32LE(5)}`;
  }
  if (t === FRAME_EVENT && frame.length >= 15) {
    const op = frame.readUInt16LE(1);
    if (SURFACE_SCOPED_EVENT_OPS.has(op)) {
      return `${frame.readUInt32LE(7)}:${frame.readUInt32LE(11)}`;
    }
  }
  return null;
}

/**
 * Extracts the root `${conn}:${root}` key from a FRAME_SURFACE packet when the surface
 * is a child popup/subsurface attached to a toplevel root surface.
 */
export function extractStreamV2SurfaceRootKey(frame: Buffer): string | null {
  if (frame.length < SURFACE_LEN || frame[0] !== FRAME_SURFACE) return null;
  const conn = frame.readUInt32LE(1);
  const surface = frame.readUInt32LE(5);
  const root = frame.readUInt32LE(29);
  if (root > 0 && root !== surface) {
    return `${conn}:${root}`;
  }
  return null;
}

export function isSurfaceSubscribed(
  surfaceKey: string,
  subscribedSurfaces: ReadonlySet<string> | null | undefined,
  resolveRootKey?: (key: string) => string | null,
): boolean {
  if (!subscribedSurfaces) return true;
  if (subscribedSurfaces.has(surfaceKey)) return true;
  const rootKey = resolveRootKey?.(surfaceKey);
  return rootKey !== null && rootKey !== undefined && subscribedSurfaces.has(rootKey);
}

export function filterFramesForViewer(
  frames: readonly Buffer[],
  options: {
    subscribedSurfaces: ReadonlySet<string> | null;
    dropPixels: boolean;
    resolveRootKey?: (key: string) => string | null;
    rawBuffer?: Buffer;
  },
): Buffer | null {
  if (frames.length === 0) return null;
  const { subscribedSurfaces, dropPixels, resolveRootKey, rawBuffer } = options;
  if (!subscribedSurfaces && !dropPixels && rawBuffer) {
    return rawBuffer;
  }

  const kept: Buffer[] = [];
  let droppedAny = false;
  for (const frame of frames) {
    if (frame.length === 0) continue;
    if (dropPixels && isPixelStreamV2Frame(frame)) {
      droppedAny = true;
      continue;
    }
    if (subscribedSurfaces) {
      const surfaceKey = extractStreamV2SurfaceKey(frame);
      if (
        surfaceKey !== null &&
        !isSurfaceSubscribed(surfaceKey, subscribedSurfaces, resolveRootKey)
      ) {
        droppedAny = true;
        continue;
      }
    }
    kept.push(frame);
  }

  if (kept.length === 0) return null;
  if (!droppedAny && rawBuffer) return rawBuffer;
  return kept.length === 1 ? kept[0] : Buffer.concat(kept);
}

function normalizeSurfaceKeys(rawKeys: Iterable<string>): Set<string> | null {
  const out = new Set<string>();
  for (const entry of rawKeys) {
    for (const part of entry.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed === '*') return null;
      if (SURFACE_KEY_RE.test(trimmed)) {
        out.add(trimmed);
      }
    }
  }
  return out;
}

export function normalizeSubscribedSurfacesOption(
  input: Iterable<string> | null | undefined,
): Set<string> | null {
  if (input === null || input === undefined) return null;
  return normalizeSurfaceKeys(input);
}

export function encodeSubscribeSurfacesCallFrame(surfaces: readonly string[] | null): Buffer {
  const payload = Buffer.from(JSON.stringify({ surfaces }), 'utf8');
  const frame = Buffer.alloc(7 + payload.length);
  frame[0] = FRAME_CALL;
  frame.writeUInt16LE(CALL_OP_SUBSCRIBE_SURFACES, 1);
  frame.writeUInt32LE(payload.length, 3);
  payload.copy(frame, 7);
  return frame;
}

export function decodeSubscribeSurfacesCallFrame(
  frame: Buffer,
): Set<string> | null | undefined {
  if (frame.length < 7 || frame[0] !== FRAME_CALL) return undefined;
  if (frame.readUInt16LE(1) !== CALL_OP_SUBSCRIBE_SURFACES) return undefined;
  const payloadLen = frame.readUInt32LE(3);
  if (7 + payloadLen > frame.length) return undefined;
  const raw = frame.subarray(7, 7 + payloadLen).toString('utf8').trim();
  if (!raw || raw === '*') return null;
  if (raw.startsWith('{') || raw.startsWith('[') || raw === 'null') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null) return null;
      if (Array.isArray(parsed)) {
        return normalizeSurfaceKeys(parsed.filter((item): item is string => typeof item === 'string'));
      }
      if (typeof parsed === 'object' && parsed !== null && 'surfaces' in parsed) {
        const surfaces = (parsed as { surfaces: unknown }).surfaces;
        if (surfaces === null || surfaces === '*') return null;
        if (Array.isArray(surfaces)) {
          return normalizeSurfaceKeys(
            surfaces.filter((item): item is string => typeof item === 'string'),
          );
        }
      }
      return undefined;
    } catch (_err) {
      return undefined;
    }
  }
  return normalizeSurfaceKeys([raw]);
}

export function parseDisplaySubscribeJsonMessage(
  raw: string,
): { kind: 'subscribe'; surfaces: Set<string> | null } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (_err) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const msg = parsed as Record<string, unknown>;
  if (msg.type !== 'display.subscribe' && msg.type !== 'subscribe') return null;
  if (msg.surfaces === null || msg.surfaces === '*') {
    return { kind: 'subscribe', surfaces: null };
  }
  if (typeof msg.surface === 'string') {
    return { kind: 'subscribe', surfaces: normalizeSurfaceKeys([msg.surface]) };
  }
  if (Array.isArray(msg.surfaces)) {
    return {
      kind: 'subscribe',
      surfaces: normalizeSurfaceKeys(
        msg.surfaces.filter((item): item is string => typeof item === 'string'),
      ),
    };
  }
  return null;
}

export function parseDisplayViewerQueryOptions(searchParams: URLSearchParams): {
  subscribedSurfaces: Set<string> | null;
  passivePreview: boolean;
} {
  const surfaceValues = [
    ...searchParams.getAll('surface'),
    ...searchParams.getAll('surfaces'),
  ].filter((v) => v.trim().length > 0);
  const subscribedSurfaces =
    surfaceValues.length > 0 ? normalizeSurfaceKeys(surfaceValues) : null;
  const rawPassive = searchParams.get('passivePreview')?.trim().toLowerCase();
  const passivePreview = rawPassive === '1' || rawPassive === 'true';
  return { subscribedSurfaces, passivePreview };
}
