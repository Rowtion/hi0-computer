export const HOST_BROWSER_FRAME_MAGIC = 0x48; // 'H'
export const HOST_BROWSER_FRAME_CODEC_JPEG = 0x01;
export const HOST_BROWSER_FRAME_HEADER_BYTES = 10;

const SCREENCAST_METHOD_TOKEN = Buffer.from('"Page.screencastFrame"', 'utf8');
const SCREENCAST_METHOD_HEAD_RE = /^\{\s*"method"\s*:\s*"Page\.screencastFrame"\s*,/;
const CDP_SESSION_ID_RE = /"sessionId"\s*:\s*"([^"\\]+)"/;
const ACK_SESSION_ID_RE = /"sessionId"\s*:\s*(\d+)/;
const METHOD_SCAN_BYTES = 96;
const HEADER_TAIL_SCAN_BYTES = 512;

export interface RawScreencastPrecheck {
  buffer: Buffer;
  cdpSessionId: string;
  ackId: number;
}

export interface DecodedScreencastPacket {
  packetBuffer: ArrayBuffer;
  packetLength: number;
  width: number;
  height: number;
  seq: number;
  aspectDrift: boolean;
}

export interface DecodeScreencastFrameOptions {
  viewportWidth: number;
  viewportHeight: number;
  viewportDpr: number;
  seq: number;
}

export function clampViewportDimension(
  val: number,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function writeHostBrowserFrameHeader(
  target: Buffer,
  width: number,
  height: number,
  seq: number,
): void {
  const w = Math.max(0, Math.min(0xffff, Math.round(Number.isFinite(width) ? width : 0)));
  const h = Math.max(0, Math.min(0xffff, Math.round(Number.isFinite(height) ? height : 0)));
  const s = Math.floor(Number.isFinite(seq) ? seq : 0) >>> 0;
  target[0] = HOST_BROWSER_FRAME_MAGIC;
  target[1] = HOST_BROWSER_FRAME_CODEC_JPEG;
  target.writeUInt16BE(w, 2);
  target.writeUInt16BE(h, 4);
  target.writeUInt32BE(s, 6);
}

export function parseJpegDimensions(buf: Uint8Array): { width: number; height: number } | null {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone markers
    if (offset + 2 > buf.length) break;
    const segLen = (buf[offset]! << 8) | buf[offset + 1]!;
    if (segLen < 2 || offset + segLen > buf.length) break;
    // SOF0 / SOF1 / SOF2 / SOF3 baseline & progressive frame headers
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      if (segLen < 7) return null;
      const height = (buf[offset + 3]! << 8) | buf[offset + 4]!;
      const width = (buf[offset + 5]! << 8) | buf[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += segLen;
  }
  return null;
}

/**
 * Lightweight pre-check for raw CDP WebSocket frames before full UTF-8 conversion
 * or `JSON.parse`. Inspects only the head and tail slices of the buffer to detect
 * `Page.screencastFrame` events and extract the CDP sessionId and numeric frame ACK ID.
 * Returns `null` for non-screencast messages or unexpected field layouts so callers
 * can fall back safely to standard `JSON.parse`.
 */
export function inspectRawScreencastFrame(
  raw: Buffer | ArrayBuffer | Buffer[] | string,
): RawScreencastPrecheck | null {
  let buf: Buffer;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (Array.isArray(raw)) {
    buf = raw.length === 1 ? raw[0]! : Buffer.concat(raw);
  } else if (raw instanceof ArrayBuffer) {
    buf = Buffer.from(raw);
  } else {
    return null;
  }

  if (buf.length < 32 || buf[0] !== 0x7b /* '{' */) {
    return null;
  }

  const scanLen = Math.min(buf.length, METHOD_SCAN_BYTES);
  if (buf.subarray(0, scanLen).indexOf(SCREENCAST_METHOD_TOKEN) === -1) {
    return null;
  }

  const headLen = Math.min(buf.length, HEADER_TAIL_SCAN_BYTES);
  const headStr = buf.subarray(0, headLen).toString('utf8');
  if (!SCREENCAST_METHOD_HEAD_RE.test(headStr)) {
    return null;
  }

  const tailStart = Math.max(headLen, buf.length - HEADER_TAIL_SCAN_BYTES);
  const tailStr = tailStart < buf.length ? buf.subarray(tailStart).toString('utf8') : '';

  const sessionMatch = CDP_SESSION_ID_RE.exec(headStr) ?? (tailStr ? CDP_SESSION_ID_RE.exec(tailStr) : null);
  if (!sessionMatch || !sessionMatch[1]) {
    return null;
  }

  const ackMatch = ACK_SESSION_ID_RE.exec(headStr) ?? (tailStr ? ACK_SESSION_ID_RE.exec(tailStr) : null);
  if (!ackMatch || !ackMatch[1]) {
    return null;
  }

  const ackId = Number(ackMatch[1]);
  if (!Number.isSafeInteger(ackId)) {
    return null;
  }

  return {
    buffer: buf,
    cdpSessionId: sessionMatch[1],
    ackId,
  };
}

const DATA_FIELD_MARKER = Buffer.from('"data":"', 'ascii');
const QUOTE_BYTE = 0x22;
const BACKSLASH_BYTE = 0x5c;
const EQUALS_BYTE = 0x3d;
// Strict multiple of 4 bytes so Buffer.write(..., 'base64') never splits a 4-char quantum,
// while staying well below V8's Large Object Space threshold.
const BASE64_DECODE_CHUNK_BYTES = 64 * 1024;

interface FastScreencastFields {
  valStart: number;
  valEnd: number;
  deviceWidth?: number;
  deviceHeight?: number;
}

function estimateBase64DecodedLength(buf: Buffer, start: number, end: number): number {
  const len = end - start;
  if (len <= 0) return 0;
  let padding = 0;
  if (buf[end - 1] === EQUALS_BYTE) {
    padding = len >= 2 && buf[end - 2] === EQUALS_BYTE ? 2 : 1;
  }
  const fullQuantaBytes = Math.floor(len / 4) * 3;
  const rem = len & 3;
  if (rem === 0) {
    return Math.max(0, fullQuantaBytes - padding);
  }
  const tailBytes = rem === 2 ? 1 : rem === 3 ? 2 : 0;
  return fullQuantaBytes + tailBytes;
}

/**
 * Extracts the base64 `"data"` field bounds and `deviceWidth`/`deviceHeight` directly from the
 * raw CDP JSON bytes without decoding or running `JSON.parse()` over a multi-megabyte
 * base64 payload. Falls back to `JSON.parse()` only for escaped strings or non-compact whitespace.
 */
function extractScreencastFieldsFast(buf: Buffer): FastScreencastFields | null {
  const markerIdx = buf.indexOf(DATA_FIELD_MARKER);
  if (markerIdx < 0) return null;
  const valStart = markerIdx + DATA_FIELD_MARKER.length;
  const valEnd = buf.indexOf(QUOTE_BYTE, valStart);
  if (valEnd <= valStart) return null;
  // Bail out to JSON.parse if an escape sequence appears inside the base64 field.
  // Bounded to [valStart, valEnd) in a single scan so we never scan past valEnd.
  if (buf.subarray(valStart, valEnd).indexOf(BACKSLASH_BYTE) !== -1) {
    return null;
  }

  const metaTailStart = Math.max(0, valEnd);
  const metaTail = buf.subarray(metaTailStart, Math.min(buf.length, metaTailStart + 1024)).toString('utf8');
  const headText =
    markerIdx > 0 ? buf.subarray(0, Math.min(markerIdx, 512)).toString('utf8') : '';
  const metaSearch = `${metaTail}\n${headText}`;
  const wMatch = /"deviceWidth"\s*:\s*([\d.]+)/.exec(metaSearch);
  const hMatch = /"deviceHeight"\s*:\s*([\d.]+)/.exec(metaSearch);
  return {
    valStart,
    valEnd,
    deviceWidth: wMatch ? Number(wMatch[1]) : undefined,
    deviceHeight: hMatch ? Number(hMatch[1]) : undefined,
  };
}

/**
 * Parses a raw `Page.screencastFrame` JSON buffer, decodes the base64 JPEG payload
 * directly into an ArrayBuffer-backed framed binary packet with the 10-byte host
 * browser header, and validates JPEG dimensions against the target viewport.
 */
export function decodeScreencastFrameBuffer(
  rawBuffer: Uint8Array,
  options: DecodeScreencastFrameOptions,
): DecodedScreencastPacket | null {
  const buf = Buffer.from(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
  let fallbackDataB64 = '';
  let rawDeviceWidth: number | undefined;
  let rawDeviceHeight: number | undefined;

  const fast = extractScreencastFieldsFast(buf);
  if (fast) {
    rawDeviceWidth = fast.deviceWidth;
    rawDeviceHeight = fast.deviceHeight;
  } else {
    const parsed = JSON.parse(buf.toString('utf8')) as {
      params?: {
        data?: unknown;
        metadata?: {
          deviceWidth?: number;
          deviceHeight?: number;
        };
      };
    };
    const params = parsed?.params;
    fallbackDataB64 = typeof params?.data === 'string' ? params.data : '';
    rawDeviceWidth = params?.metadata?.deviceWidth;
    rawDeviceHeight = params?.metadata?.deviceHeight;
    if (!fallbackDataB64) {
      return null;
    }
  }

  const width = clampViewportDimension(
    rawDeviceWidth ?? options.viewportWidth,
    1,
    0xffff,
    options.viewportWidth,
  );
  const height = clampViewportDimension(
    rawDeviceHeight ?? options.viewportHeight,
    1,
    0xffff,
    options.viewportHeight,
  );

  const estimatedJpegBytes = fast
    ? estimateBase64DecodedLength(buf, fast.valStart, fast.valEnd)
    : Buffer.byteLength(fallbackDataB64, 'base64');
  if (estimatedJpegBytes === 0) {
    return null;
  }

  const packetBuffer = new ArrayBuffer(HOST_BROWSER_FRAME_HEADER_BYTES + estimatedJpegBytes);
  const rawPacket = Buffer.from(packetBuffer);
  let jpegBytes: number;
  if (fast) {
    let writeOffset = HOST_BROWSER_FRAME_HEADER_BYTES;
    for (let pos = fast.valStart; pos < fast.valEnd; pos += BASE64_DECODE_CHUNK_BYTES) {
      const chunkEnd = Math.min(fast.valEnd, pos + BASE64_DECODE_CHUNK_BYTES);
      const chunkStr = buf.toString('latin1', pos, chunkEnd);
      writeOffset += rawPacket.write(chunkStr, writeOffset, 'base64');
    }
    jpegBytes = writeOffset - HOST_BROWSER_FRAME_HEADER_BYTES;
  } else {
    jpegBytes = rawPacket.write(fallbackDataB64, HOST_BROWSER_FRAME_HEADER_BYTES, 'base64');
  }
  if (jpegBytes === 0) {
    return null;
  }

  const packetLength = HOST_BROWSER_FRAME_HEADER_BYTES + jpegBytes;
  const packet = rawPacket.subarray(0, packetLength);
  const jpeg = packet.subarray(HOST_BROWSER_FRAME_HEADER_BYTES);

  let frameWidth = width;
  let frameHeight = height;
  let aspectDrift = false;
  const jpegDims = parseJpegDimensions(jpeg);
  if (jpegDims && options.viewportWidth > 0 && options.viewportHeight > 0) {
    const jpegAr = jpegDims.width / jpegDims.height;
    const vpAr = options.viewportWidth / options.viewportHeight;
    if (Math.abs(jpegAr - vpAr) / vpAr > 0.03) {
      const dpr = Math.max(1, options.viewportDpr);
      frameWidth = clampViewportDimension(Math.round(jpegDims.width / dpr), 1, 0xffff, width);
      frameHeight = clampViewportDimension(Math.round(jpegDims.height / dpr), 1, 0xffff, height);
      aspectDrift = true;
    }
  }

  writeHostBrowserFrameHeader(packet, frameWidth, frameHeight, options.seq);

  return {
    packetBuffer,
    packetLength,
    width: frameWidth,
    height: frameHeight,
    seq: options.seq,
    aspectDrift,
  };
}
