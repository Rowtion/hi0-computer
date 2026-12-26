/**
 * Shared Host GPU Browser streaming contract across Hub (Node.js) and Console (browser).
 *
 * Keep this module free of Node.js built-ins (such as `node:buffer`) so browser bundlers
 * (Vite) can include it directly without polyfills.
 */

export const HOST_BROWSER_FRAME_MAGIC = 0x48; // 'H'
export const HOST_BROWSER_FRAME_CODEC_JPEG = 0x01;
export const HOST_BROWSER_FRAME_HEADER_BYTES = 10;

export interface DecodedHostBrowserFrame {
  magic: number;
  codec: number;
  width: number;
  height: number;
  seq: number;
  jpegBytes: Uint8Array<ArrayBuffer>;
}

/**
 * Write the frozen 10-byte `/ws/host-browser` binary frame header in place:
 * - Byte 0: 0x48 ('H')
 * - Byte 1: 0x01 (JPEG)
 * - Bytes 2-3: uint16BE width
 * - Bytes 4-5: uint16BE height
 * - Bytes 6-9: uint32BE seq
 */
export function writeHostBrowserFrameHeader(
  target: Uint8Array,
  width: number,
  height: number,
  seq: number,
): void {
  if (target.byteLength < HOST_BROWSER_FRAME_HEADER_BYTES) {
    throw new RangeError(
      `Host browser frame header requires at least ${HOST_BROWSER_FRAME_HEADER_BYTES} bytes, got ${target.byteLength}`,
    );
  }
  const w = Math.max(0, Math.min(0xffff, Math.round(Number.isFinite(width) ? width : 0)));
  const h = Math.max(0, Math.min(0xffff, Math.round(Number.isFinite(height) ? height : 0)));
  const s = Math.floor(Number.isFinite(seq) ? seq : 0) >>> 0;
  const view = new DataView(target.buffer, target.byteOffset, HOST_BROWSER_FRAME_HEADER_BYTES);
  view.setUint8(0, HOST_BROWSER_FRAME_MAGIC);
  view.setUint8(1, HOST_BROWSER_FRAME_CODEC_JPEG);
  view.setUint16(2, w, false);
  view.setUint16(4, h, false);
  view.setUint32(6, s, false);
}

/**
 * Encode a JPEG screencast frame into the frozen `/ws/host-browser` binary wire packet:
 * Byte 0: 0x48 ('H')
 * Byte 1: 0x01 (JPEG)
 * Bytes 2-3: uint16BE width
 * Bytes 4-5: uint16BE height
 * Bytes 6-9: uint32BE seq
 * Bytes 10..end: JPEG bytes
 */
export function encodeHostBrowserFrame(
  width: number,
  height: number,
  seq: number,
  jpegBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HOST_BROWSER_FRAME_HEADER_BYTES + jpegBytes.byteLength);
  writeHostBrowserFrameHeader(out, width, height, seq);
  out.set(jpegBytes, HOST_BROWSER_FRAME_HEADER_BYTES);
  return out;
}

/**
 * Decode a binary Host GPU Browser screencast frame.
 * Rejects truncated/empty frames (`byteLength <= 10`), invalid magic/codec bytes,
 * and zero-dimension frames (`width === 0 || height === 0`).
 */
export function decodeHostBrowserFrame(
  packet: ArrayBuffer | Uint8Array,
): DecodedHostBrowserFrame | null {
  let bytes: Uint8Array;
  if (packet instanceof ArrayBuffer) {
    bytes = new Uint8Array(packet);
  } else if (packet instanceof Uint8Array) {
    bytes = packet;
  } else {
    return null;
  }

  if (bytes.byteLength <= HOST_BROWSER_FRAME_HEADER_BYTES) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint8(0);
  const codec = view.getUint8(1);
  if (magic !== HOST_BROWSER_FRAME_MAGIC || codec !== HOST_BROWSER_FRAME_CODEC_JPEG) {
    return null;
  }

  const width = view.getUint16(2, false);
  const height = view.getUint16(4, false);
  const seq = view.getUint32(6, false);
  if (width === 0 || height === 0) {
    return null;
  }

  const payloadLen = bytes.byteLength - HOST_BROWSER_FRAME_HEADER_BYTES;
  let jpegBytes: Uint8Array<ArrayBuffer>;
  if (bytes.buffer instanceof ArrayBuffer) {
    jpegBytes = new Uint8Array(
      bytes.buffer,
      bytes.byteOffset + HOST_BROWSER_FRAME_HEADER_BYTES,
      payloadLen,
    );
  } else {
    const copy = new Uint8Array(payloadLen);
    copy.set(bytes.subarray(HOST_BROWSER_FRAME_HEADER_BYTES));
    jpegBytes = copy;
  }

  return {
    magic,
    codec,
    width,
    height,
    seq,
    jpegBytes,
  };
}

export type HostBrowserBackendKind = 'host-cdp';

export type HostBrowserActiveSurface = 'host-browser' | 'wayland' | null;

export type HostBrowserUnavailableReason =
  | 'no_host_browser'
  | 'disabled'
  | 'launch_failed';

export interface HostBrowserViewport {
  width: number;
  height: number;
  dpr: number;
}

export interface HostBrowserDownloadNotice {
  id: string;
  filename: string;
  completedAt: number;
}

export interface HostBrowserTabItem {
  id: string;
  appId: string;
  targetId: string;
  title: string;
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading?: boolean;
  /** Monotonic preview revision incremented whenever a fresh JPEG column snapshot is cached. */
  snapshotSeq?: number;
}

export interface HostBrowserStatusWireResponse {
  ok: boolean;
  backend: HostBrowserBackendKind;
  available: boolean;
  unavailableReason?: HostBrowserUnavailableReason | null;
  previewOrigin?: string | null;
  newTabUrl?: string | null;
  running: boolean;
  activeTabId: string | null;
  tabCount: number;
  viewport: HostBrowserViewport;
  lastDownload?: HostBrowserDownloadNotice | null;
  activeSurface?: HostBrowserActiveSurface;
}

export interface HostBrowserStateEvent {
  type: 'state';
  backend: HostBrowserBackendKind;
  running: boolean;
  tabs: HostBrowserTabItem[];
  activeTabId: string | null;
  viewport: HostBrowserViewport;
  lastDownload?: HostBrowserDownloadNotice | null;
  activeSurface?: HostBrowserActiveSurface;
  hasDesktopViewer?: boolean;
}

export interface HostBrowserCursorMessage {
  type: 'cursor';
  x: number;
  y: number;
  action?: string;
  ts: number;
}

export type HostBrowserMouseButton =
  | 'none'
  | 'left'
  | 'middle'
  | 'right'
  | 'back'
  | 'forward';

export interface HostBrowserResizeMessage {
  type: 'resize';
  width: number;
  height: number;
  dpr?: number;
}

export interface HostBrowserMouseMessage {
  type: 'mouse';
  eventType: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
  x: number;
  y: number;
  button?: HostBrowserMouseButton;
  buttons?: number;
  clickCount?: number;
  modifiers?: number;
}

export interface HostBrowserWheelMessage {
  type: 'wheel';
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  modifiers?: number;
}

export interface HostBrowserKeyMessage {
  type: 'key';
  eventType: 'keyDown' | 'keyUp' | 'char';
  key?: string;
  code?: string;
  text?: string;
  unmodifiedText?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  modifiers?: number;
  autoRepeat?: boolean;
  isKeypad?: boolean;
}

export type HostBrowserClientMessage =
  | HostBrowserResizeMessage
  | HostBrowserMouseMessage
  | HostBrowserWheelMessage
  | HostBrowserKeyMessage;
