import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import {
  getMcpViewerToken,
  hubFetch,
  onMcpViewerTokenChange,
  requestMcpViewerTokenRefresh,
} from '../lib/hub-auth';
import {
  buildHostBrowserWsUrl,
  computeContainedRect,
  computeReconnectDelayMs,
  createHostBrowserWindowEntry,
  HOST_BROWSER_HIDDEN_SLEEP_MS,
  normalizeHostBrowserActiveSurface,
  reconcileHostBrowserTabs,
  resolveHostBrowserPointerHighlight,
  resolveHostBrowserSurfaceHandoff,
  shouldHideWaylandStatusPill,
  shouldSleepHostBrowserStream,
  useHostBrowserController,
  type BrowserBackendKind,
  type ContainedRect,
  type HostBrowserActiveSurface,
  type HostBrowserContextRequest,
  type HostBrowserCursorMessage,
  type HostBrowserDownloadNotice,
  type HostBrowserStateMessage,
  type HostBrowserStatusResponse,
  type HostBrowserSurfaceHandoffDecision,
  type HostBrowserSurfaceHandoffInput,
  type HostBrowserUnavailableReason,
  type HostBrowserViewportSize,
  type UseHostBrowserControllerOptions,
} from './host-browser-helpers';

export {
  buildHostBrowserWsUrl,
  computeContainedRect,
  computeReconnectDelayMs,
  createHostBrowserWindowEntry,
  HOST_BROWSER_HIDDEN_SLEEP_MS,
  normalizeHostBrowserActiveSurface,
  reconcileHostBrowserTabs,
  resolveHostBrowserPointerHighlight,
  resolveHostBrowserSurfaceHandoff,
  shouldHideWaylandStatusPill,
  shouldSleepHostBrowserStream,
  useHostBrowserController,
  type BrowserBackendKind,
  type ContainedRect,
  type HostBrowserActiveSurface,
  type HostBrowserContextRequest,
  type HostBrowserCursorMessage,
  type HostBrowserDownloadNotice,
  type HostBrowserStateMessage,
  type HostBrowserStatusResponse,
  type HostBrowserSurfaceHandoffDecision,
  type HostBrowserSurfaceHandoffInput,
  type HostBrowserUnavailableReason,
  type HostBrowserViewportSize,
  type UseHostBrowserControllerOptions,
};

export const HOST_BROWSER_FRAME_MAGIC = 0x48; // 'H'
export const HOST_BROWSER_FRAME_FORMAT_JPEG = 0x01;
export const HOST_BROWSER_FRAME_HEADER_BYTES = 10;

export const MIN_MEASURED_VIEWPORT_PX = 100;
export const MIN_BROWSER_VIEWPORT_WIDTH = 280;
export const MIN_BROWSER_VIEWPORT_HEIGHT = 200;
export const MIN_UNATTENDED_BROWSER_RESIZE_WIDTH = 1024;
export const MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT = 640;
export const MAX_UNATTENDED_BROWSER_RESIZE_HEIGHT = 1800;
export const MAX_BROWSER_VIEWPORT_WIDTH = 3840;
export const MAX_BROWSER_VIEWPORT_HEIGHT = 2160;

export interface DecodedHostBrowserFrame {
  magic: number;
  format: number;
  width: number;
  height: number;
  seq: number;
  jpegBytes: Uint8Array<ArrayBuffer>;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ViewportSizeLike {
  width: number;
  height: number;
}

export type HostBrowserMouseButton = 'left' | 'right' | 'middle';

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
  windowsVirtualKeyCode?: number;
  modifiers?: number;
}

export type HostBrowserClientMessage =
  | HostBrowserResizeMessage
  | HostBrowserMouseMessage
  | HostBrowserWheelMessage
  | HostBrowserKeyMessage;

export interface HostBrowserViewportProps {
  /** Forward mouse/wheel/keyboard events ONLY when true (false in read-only AGENT_CONTROL). */
  interactive: boolean;
  /** Console client ID forwarded to /ws/host-browser for server-side arbiter gating. */
  clientId?: string;
  /** Optional explicit WebSocket URL override (defaults to ws(s)://<host>/ws/host-browser). */
  wsUrl?: string;
  /** Latest known remote CSS viewport dimensions from /api/browser/status or WS state. */
  remoteViewport?: HostBrowserViewportSize | null;
  /** Called whenever the server pushes a { type: 'state', ... } update. */
  onStateChange?: (state: HostBrowserStateMessage) => void;
  /** Called whenever the server pushes a { type: 'cursor', ... } update. */
  onAgentCursor?: (cursor: HostBrowserCursorMessage) => void;
  /** Called when the user interacts with the canvas so the parent window can raise/focus. */
  onInteract?: () => void;
  /** Called when the user right-clicks on the interactive canvas (Shift+RightClick still passes through to the page). */
  onContextMenuRequest?: (req: HostBrowserContextRequest) => void;
  /** Called when the /ws/host-browser WebSocket connection state changes. */
  onConnectionChange?: (state: 'connecting' | 'connected' | 'reconnecting') => void;
  /** Optional key (e.g. Hub controlState) whose changes immediately break reconnect backoff. */
  reconnectWakeKey?: string | number;
  /**
   * When true (e.g. inside multi-column Niri Strip / Overview tiles < 1024px wide),
   * preserve a >= 1024px desktop CSS viewport scaled to the tile's exact aspect ratio
   * so websites never collapse into narrow mobile hamburger layouts.
   */
  preserveDesktopLayout?: boolean;
}

/**
 * Decode a binary Host GPU Browser screencast frame:
 * Byte 0: 0x48 ('H'), Byte 1: 0x01 (jpeg), Bytes 2-3: uint16BE width,
 * Bytes 4-5: uint16BE height, Bytes 6-9: uint32BE seq, Bytes 10..end: JPEG bytes.
 */
export function decodeHostBrowserFrame(
  buf: ArrayBuffer | Uint8Array,
): DecodedHostBrowserFrame | null {
  let bytes: Uint8Array;
  if (buf instanceof ArrayBuffer) {
    bytes = new Uint8Array(buf);
  } else if (buf instanceof Uint8Array) {
    bytes = buf;
  } else {
    return null;
  }

  if (bytes.byteLength <= HOST_BROWSER_FRAME_HEADER_BYTES) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint8(0);
  const format = view.getUint8(1);
  if (magic !== HOST_BROWSER_FRAME_MAGIC || format !== HOST_BROWSER_FRAME_FORMAT_JPEG) {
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
    format,
    width,
    height,
    seq,
    jpegBytes,
  };
}

/**
 * Clamp raw container CSS measurements into a valid browser viewport size.
 * Returns null for transient collapsed/hidden (< 100px) or non-finite measurements.
 */
export function clampBrowserViewportSize(
  width: number,
  height: number,
): ViewportSizeLike | null {
  if (!Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  const rawW = Math.round(width);
  const rawH = Math.round(height);
  if (rawW < MIN_MEASURED_VIEWPORT_PX || rawH < MIN_MEASURED_VIEWPORT_PX) {
    return null;
  }
  return {
    width: Math.min(MAX_BROWSER_VIEWPORT_WIDTH, Math.max(MIN_BROWSER_VIEWPORT_WIDTH, rawW)),
    height: Math.min(MAX_BROWSER_VIEWPORT_HEIGHT, Math.max(MIN_BROWSER_VIEWPORT_HEIGHT, rawH)),
  };
}

export function isMcpSidebarViewer(clientId?: string): boolean {
  return clientId === 'mcp-console' || Boolean(clientId && clientId.startsWith('mcp-app:'));
}

function isProtectedHostBrowserViewer(opts: {
  interactive: boolean;
  clientId?: string;
}): boolean {
  return !opts.interactive || isMcpSidebarViewer(opts.clientId);
}

/**
 * Prevent narrow embedded MCP side panes (< 1024px) from fighting a wide desktop `Hi0.app`
 * viewer for aspect-ratio control of the shared Host GPU Browser viewport (D12).
 * When a standalone desktop viewer is actively connected (`hasDesktopViewer !== false`) and
 * the remote browser already holds a desktop-class viewport, the narrow sidebar yields and
 * contain-fits it cleanly. When NO desktop viewer is connected (`hasDesktopViewer === false`),
 * the MCP side pane is allowed to resize to its own aspect ratio (at >= 1024px desktop width)
 * to eliminate black letterbox bars.
 */
export function shouldYieldViewportResizeToDesktop(opts: {
  width: number;
  clientId?: string;
  remoteViewport?: ViewportSizeLike | null;
  hasDesktopViewer?: boolean;
}): boolean {
  if (!isMcpSidebarViewer(opts.clientId)) return false;
  if (opts.hasDesktopViewer === false) return false;
  if (!Number.isFinite(opts.width) || opts.width >= MIN_UNATTENDED_BROWSER_RESIZE_WIDTH) {
    return false;
  }
  const rv = opts.remoteViewport;
  return Boolean(
    rv &&
      rv.width >= MIN_UNATTENDED_BROWSER_RESIZE_WIDTH &&
      rv.height >= MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT,
  );
}

/**
 * Choose display dimensions for aspect-preserving `<canvas>` placement.
 * Normally follows `serverViewport`, but if the actual decoded JPEG bitmap's aspect ratio
 * diverges from `serverViewport` by >3% (e.g. during a transient resize or CDP screencast
 * desync), locks the CSS display box to `lastBitmapSize` so pixels are never stretched.
 */
export function resolveHostBrowserDisplayDims(opts: {
  serverViewport?: ViewportSizeLike | null;
  lastFrameSize?: ViewportSizeLike | null;
  lastBitmapSize?: ViewportSizeLike | null;
}): ViewportSizeLike | null {
  const bm =
    opts.lastBitmapSize && opts.lastBitmapSize.width > 0 && opts.lastBitmapSize.height > 0
      ? opts.lastBitmapSize
      : null;
  const sv =
    opts.serverViewport && opts.serverViewport.width > 0 && opts.serverViewport.height > 0
      ? { width: opts.serverViewport.width, height: opts.serverViewport.height }
      : null;
  if (bm && sv) {
    const bmRatio = bm.width / bm.height;
    const svRatio = sv.width / sv.height;
    const drift = Math.abs(bmRatio - svRatio) / Math.max(bmRatio, svRatio);
    if (drift > 0.03) {
      return bm;
    }
    return sv;
  }
  if (sv) return sv;
  if (bm) return bm;
  if (opts.lastFrameSize && opts.lastFrameSize.width > 0 && opts.lastFrameSize.height > 0) {
    return opts.lastFrameSize;
  }
  return null;
}

/**
 * Guard against narrow non-interactive viewers (AGENT_CONTROL) or narrow MCP side panes (< 1024px)
 * sending sub-desktop resize widths to the shared Host GPU Browser mid-automation.
 */
export function shouldSendHostBrowserResize(opts: {
  width: number;
  interactive: boolean;
  clientId?: string;
}): boolean {
  if (!Number.isFinite(opts.width) || opts.width <= 0) {
    return false;
  }
  if (
    isProtectedHostBrowserViewer(opts) &&
    opts.width < MIN_UNATTENDED_BROWSER_RESIZE_WIDTH
  ) {
    return false;
  }
  return true;
}

/**
 * Resolve the target Host GPU Browser CSS viewport size for the measured container.
 * - For narrow read-only (`!interactive`) or MCP side-pane (`mcp-console` / `mcp-app:*`) viewers
 *   whose container width is `< 1024px`, upgrades width to `1024px` (preserving desktop layout)
 *   and scales height to match the exact container aspect ratio clamped to `[640, 1800]` so the
 *   2x Retina screencast fills portrait sidebars with zero top/bottom black letterbox bars.
 * - For wide protected viewers (`>= 1024px`), clamps width to `[1024, 3840]` and height to `[640, 1800]`.
 * - For interactive local desktop controllers (`HUMAN_TAKEOVER`), uses full clamped CSS bounds.
 */
export function resolveHostBrowserTargetViewport(opts: {
  width: number;
  height: number;
  interactive: boolean;
  clientId?: string;
  preserveDesktopLayout?: boolean;
}): ViewportSizeLike | null {
  if (!Number.isFinite(opts.width) || !Number.isFinite(opts.height)) {
    return null;
  }
  const rawW = Math.round(opts.width);
  const rawH = Math.round(opts.height);
  if (rawW < MIN_MEASURED_VIEWPORT_PX || rawH < MIN_MEASURED_VIEWPORT_PX) {
    return null;
  }
  if (isProtectedHostBrowserViewer(opts) || opts.preserveDesktopLayout) {
    if (rawW < MIN_UNATTENDED_BROWSER_RESIZE_WIDTH) {
      const targetWidth = MIN_UNATTENDED_BROWSER_RESIZE_WIDTH;
      const scaledHeight = Math.round(targetWidth * (opts.height / opts.width));
      const targetHeight = Math.min(
        MAX_UNATTENDED_BROWSER_RESIZE_HEIGHT,
        Math.max(MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT, scaledHeight),
      );
      return { width: targetWidth, height: targetHeight };
    }
    return {
      width: Math.min(MAX_BROWSER_VIEWPORT_WIDTH, rawW),
      height: Math.min(
        MAX_UNATTENDED_BROWSER_RESIZE_HEIGHT,
        Math.max(MIN_UNATTENDED_BROWSER_RESIZE_HEIGHT, rawH),
      ),
    };
  }
  return clampBrowserViewportSize(opts.width, opts.height);
}

/**
 * Map a DOM client pointer coordinate (clientX, clientY) relative to the rendered canvas rect
 * into remote browser CSS viewport pixel coordinates, clamped to [0, viewport].
 */
export function mapClientPointToViewport(
  clientX: number,
  clientY: number,
  rect: RectLike,
  viewport: ViewportSizeLike,
): { x: number; y: number } {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(clientY) ||
    rect.width <= 0 ||
    rect.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { x: 0, y: 0 };
  }
  const normX = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const normY = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return {
    x: Math.round(normX * viewport.width * 100) / 100,
    y: Math.round(normY * viewport.height * 100) / 100,
  };
}

/**
 * Compute Chrome DevTools Protocol (CDP) Input modifier bitmask:
 * Alt = 1, Ctrl = 2, Meta = 4, Shift = 8.
 */
export function computeCdpModifiers(ev: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  return (
    (ev.altKey ? 1 : 0) |
    (ev.ctrlKey ? 2 : 0) |
    (ev.metaKey ? 4 : 0) |
    (ev.shiftKey ? 8 : 0)
  );
}

export function mapMouseButton(button: number): HostBrowserMouseButton | undefined {
  if (button === 0) return 'left';
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return undefined;
}

export function mapMouseButtonsMask(buttons: number): HostBrowserMouseButton | undefined {
  if ((buttons & 1) !== 0) return 'left';
  if ((buttons & 2) !== 0) return 'right';
  if ((buttons & 4) !== 0) return 'middle';
  return undefined;
}

const SPECIAL_VK_MAP: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  ' ': 32,
  Spacebar: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

export function resolveWindowsVirtualKeyCode(
  key: string,
  code?: string,
  keyCode?: number,
): number | undefined {
  if (typeof keyCode === 'number' && Number.isFinite(keyCode) && keyCode > 0) {
    return keyCode;
  }
  if (key in SPECIAL_VK_MAP) {
    return SPECIAL_VK_MAP[key];
  }
  if (code) {
    if (/^Key([A-Z])$/.test(code)) {
      return code.charCodeAt(3);
    }
    if (/^Digit([0-9])$/.test(code)) {
      return code.charCodeAt(5);
    }
  }
  if (key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if ((upper >= 65 && upper <= 90) || (upper >= 48 && upper <= 57)) {
      return upper;
    }
  }
  return undefined;
}

export function isHostBrowserImeKeyEvent(ev: {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
}): boolean {
  return (
    Boolean(ev.isComposing) ||
    ev.keyCode === 229 ||
    ev.key === 'Process' ||
    ev.key === 'Dead'
  );
}

/**
 * Build CDP `char` key messages for IME-committed or pasted text.
 * Dispatches one message per Unicode code point so multi-character CJK phrases
 * never truncate against Blink's WebKeyboardEvent 4-code-unit text buffer.
 */
export function buildHostBrowserCharMessages(text: string): HostBrowserKeyMessage[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, '\r').replace(/\n/g, '\r');
  const messages: HostBrowserKeyMessage[] = [];
  for (const ch of normalized) {
    messages.push({
      type: 'key',
      eventType: 'char',
      text: ch,
    });
  }
  return messages;
}

export interface HostBrowserImeKeyboardEventLike {
  key: string;
  code?: string;
  keyCode?: number;
  which?: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface HostBrowserImeInputEventLike {
  isComposing?: boolean;
  inputType?: string;
  data?: string | null;
}

/**
 * Pure keyboard + IME composition controller shared by the interactive canvas
 * and hidden IME textarea sink so CJK/dead-key input commits cleanly via CDP
 * `char` events without duplicating ASCII keystrokes or breaking shortcuts.
 */
export function createHostBrowserImeController(opts: {
  isInteractive: () => boolean;
  sendMessage: (msg: HostBrowserClientMessage) => boolean;
  now?: () => number;
}) {
  const now = opts.now ?? (() => Date.now());
  let composing = false;
  const suppressedImeKeys = new Set<string>();
  let lastCompositionCommit: { text: string; ts: number } | null = null;

  const dispatchCommittedText = (text: string) => {
    if (!opts.isInteractive() || !text) return;
    for (const msg of buildHostBrowserCharMessages(text)) {
      opts.sendMessage(msg);
    }
  };

  return {
    get isComposing(): boolean {
      return composing;
    },
    reset(sink?: { value: string } | null) {
      composing = false;
      suppressedImeKeys.clear();
      lastCompositionCommit = null;
      if (sink) sink.value = '';
    },
    onKeyDown(ev: HostBrowserImeKeyboardEventLike) {
      if (!opts.isInteractive()) return;
      const keyId = ev.code || ev.key;
      if (composing || isHostBrowserImeKeyEvent(ev)) {
        if (keyId) suppressedImeKeys.add(keyId);
        return;
      }
      if (keyId) suppressedImeKeys.delete(keyId);
      ev.preventDefault();
      ev.stopPropagation();
      opts.sendMessage(buildHostBrowserKeyMessage('keyDown', ev));
    },
    onKeyUp(ev: HostBrowserImeKeyboardEventLike) {
      if (!opts.isInteractive()) return;
      const keyId = ev.code || ev.key;
      if (composing || isHostBrowserImeKeyEvent(ev)) {
        if (keyId) suppressedImeKeys.delete(keyId);
        return;
      }
      if (keyId && suppressedImeKeys.delete(keyId)) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      opts.sendMessage(buildHostBrowserKeyMessage('keyUp', ev));
    },
    onCompositionStart() {
      if (!opts.isInteractive()) return;
      composing = true;
      lastCompositionCommit = null;
    },
    onCompositionEnd(data: string | null | undefined, sink?: { value: string } | null) {
      composing = false;
      const committed = typeof data === 'string' ? data : (sink?.value ?? '');
      if (sink) sink.value = '';
      if (!opts.isInteractive() || !committed) return;
      lastCompositionCommit = { text: committed, ts: now() };
      dispatchCommittedText(committed);
    },
    onInput(ev: HostBrowserImeInputEventLike, sink?: { value: string } | null) {
      if (!opts.isInteractive()) {
        if (sink) sink.value = '';
        return;
      }
      if (composing || ev.isComposing) {
        return;
      }
      const inputType = typeof ev.inputType === 'string' ? ev.inputType : '';
      const text = sink?.value || (typeof ev.data === 'string' ? ev.data : '');
      if (sink) sink.value = '';
      if (!text) return;
      if (inputType === 'insertFromComposition' || inputType === 'insertCompositionText') {
        return;
      }
      if (inputType && !inputType.startsWith('insert')) {
        return;
      }
      if (
        lastCompositionCommit &&
        lastCompositionCommit.text === text &&
        now() - lastCompositionCommit.ts < 50
      ) {
        lastCompositionCommit = null;
        return;
      }
      dispatchCommittedText(text);
    },
    onPaste(pastedText: string, sink?: { value: string } | null) {
      if (sink) sink.value = '';
      if (!opts.isInteractive() || !pastedText) return;
      dispatchCommittedText(pastedText);
    },
    onBlur(sink?: { value: string } | null) {
      composing = false;
      suppressedImeKeys.clear();
      if (sink) sink.value = '';
    },
  };
}

export function buildHostBrowserKeyMessage(
  eventType: 'keyDown' | 'keyUp',
  ev: {
    key: string;
    code?: string;
    keyCode?: number;
    which?: number;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  },
): HostBrowserKeyMessage {
  const modifiers = computeCdpModifiers(ev);
  const vk = resolveWindowsVirtualKeyCode(ev.key, ev.code, ev.keyCode || ev.which);
  let text: string | undefined;
  if (eventType === 'keyDown' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    if (ev.key === 'Enter') {
      text = '\r';
    } else if (ev.key.length === 1) {
      text = ev.key;
    }
  }
  return {
    type: 'key',
    eventType,
    key: ev.key,
    ...(ev.code ? { code: ev.code } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(vk !== undefined ? { windowsVirtualKeyCode: vk } : {}),
    modifiers,
  };
}

function normalizeWheelDelta(
  delta: number,
  deltaMode: number,
  pageExtent: number,
): number {
  if (!Number.isFinite(delta)) return 0;
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * Math.max(200, pageExtent);
  return delta;
}

export interface QueuedHostBrowserMove {
  clientX: number;
  clientY: number;
  buttons: number;
  modifiers: number;
}

export interface HostBrowserWheelInput {
  clientX: number;
  clientY: number;
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  modifiers: number;
}

interface QueuedHostBrowserWheel {
  clientX: number;
  clientY: number;
  deltaX: number;
  deltaY: number;
  modifiers: number;
}

/**
 * Pure animation-frame coalescer for pointer moves and wheel ticks.
 * Defers DOM layout reads (`getCanvasRect`) until frame flush or discrete
 * pointer boundaries, coalesces `mouseMoved` to the latest coordinates, and
 * accumulates `wheel` deltas per modifier group without dropping scroll distance.
 */
export function createHostBrowserInputCoalescer(opts: {
  isInteractive: () => boolean;
  getCanvasRect: () => RectLike | null;
  getLogicalViewport: () => ViewportSizeLike;
  sendMessage: (msg: HostBrowserClientMessage) => boolean;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
}) {
  const requestFrame = opts.requestFrame ?? ((cb: () => void) => window.requestAnimationFrame(cb));
  const cancelFrame = opts.cancelFrame ?? ((id: number) => window.cancelAnimationFrame(id));

  let moveRafId: number | null = null;
  let queuedMove: QueuedHostBrowserMove | null = null;

  let wheelRafId: number | null = null;
  let queuedWheel: QueuedHostBrowserWheel | null = null;

  const flushMove = (
    premeasuredRect?: RectLike | null,
    premeasuredViewport?: ViewportSizeLike,
  ): void => {
    if (moveRafId !== null) {
      cancelFrame(moveRafId);
      moveRafId = null;
    }
    const pending = queuedMove;
    queuedMove = null;
    if (!pending || !opts.isInteractive()) return;
    const rect = premeasuredRect !== undefined ? premeasuredRect : opts.getCanvasRect();
    if (!rect) return;
    const vp = premeasuredViewport ?? opts.getLogicalViewport();
    const pt = mapClientPointToViewport(pending.clientX, pending.clientY, rect, vp);
    const heldButton = mapMouseButtonsMask(pending.buttons);
    opts.sendMessage({
      type: 'mouse',
      eventType: 'mouseMoved',
      x: pt.x,
      y: pt.y,
      ...(heldButton ? { button: heldButton } : {}),
      modifiers: pending.modifiers,
    });
  };

  const flushWheel = (
    premeasuredRect?: RectLike | null,
    premeasuredViewport?: ViewportSizeLike,
  ): void => {
    if (wheelRafId !== null) {
      cancelFrame(wheelRafId);
      wheelRafId = null;
    }
    const pending = queuedWheel;
    queuedWheel = null;
    if (!pending || !opts.isInteractive()) return;
    const rect = premeasuredRect !== undefined ? premeasuredRect : opts.getCanvasRect();
    if (!rect) return;
    const vp = premeasuredViewport ?? opts.getLogicalViewport();
    const pt = mapClientPointToViewport(pending.clientX, pending.clientY, rect, vp);
    opts.sendMessage({
      type: 'wheel',
      x: pt.x,
      y: pt.y,
      deltaX: pending.deltaX,
      deltaY: pending.deltaY,
      modifiers: pending.modifiers,
    });
  };

  const queueMove = (move: QueuedHostBrowserMove): void => {
    if (!opts.isInteractive()) return;
    queuedMove = {
      clientX: move.clientX,
      clientY: move.clientY,
      buttons: move.buttons,
      modifiers: move.modifiers,
    };
    if (moveRafId === null) {
      moveRafId = requestFrame(() => {
        moveRafId = null;
        flushMove();
      });
    }
  };

  const queueWheel = (ev: HostBrowserWheelInput): void => {
    if (!opts.isInteractive()) return;
    let deltaX: number;
    let deltaY: number;
    if (ev.deltaMode === 2) {
      const vp = opts.getLogicalViewport();
      deltaX = normalizeWheelDelta(ev.deltaX, ev.deltaMode, vp.width);
      deltaY = normalizeWheelDelta(ev.deltaY, ev.deltaMode, vp.height);
    } else {
      deltaX = normalizeWheelDelta(ev.deltaX, ev.deltaMode, 0);
      deltaY = normalizeWheelDelta(ev.deltaY, ev.deltaMode, 0);
    }

    if (queuedWheel && queuedWheel.modifiers !== ev.modifiers) {
      flushWheel();
    }

    if (queuedWheel) {
      queuedWheel.clientX = ev.clientX;
      queuedWheel.clientY = ev.clientY;
      queuedWheel.deltaX += deltaX;
      queuedWheel.deltaY += deltaY;
    } else {
      queuedWheel = {
        clientX: ev.clientX,
        clientY: ev.clientY,
        deltaX,
        deltaY,
        modifiers: ev.modifiers,
      };
    }

    if (wheelRafId === null) {
      wheelRafId = requestFrame(() => {
        wheelRafId = null;
        flushWheel();
      });
    }
  };

  const cancel = (): void => {
    if (moveRafId !== null) {
      cancelFrame(moveRafId);
      moveRafId = null;
    }
    queuedMove = null;
    if (wheelRafId !== null) {
      cancelFrame(wheelRafId);
      wheelRafId = null;
    }
    queuedWheel = null;
  };

  return {
    queueMove,
    flushMove,
    queueWheel,
    flushWheel,
    cancel,
  };
}

const HOST_BROWSER_IME_SINK_STYLE: React.CSSProperties = {
  position: 'absolute',
  left: 8,
  top: 8,
  width: 1,
  height: 1,
  padding: 0,
  margin: 0,
  border: 0,
  outline: 'none',
  opacity: 0,
  resize: 'none',
  overflow: 'hidden',
  pointerEvents: 'none',
  background: 'transparent',
  color: 'transparent',
  caretColor: 'transparent',
};

export function HostBrowserViewport({
  interactive,
  clientId = 'local-console',
  wsUrl,
  remoteViewport = null,
  onStateChange,
  onAgentCursor,
  onInteract,
  onContextMenuRequest,
  onConnectionChange,
  reconnectWakeKey,
  preserveDesktopLayout = false,
}: HostBrowserViewportProps) {
  const { t } = useI18n();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const imeInputRef = useRef<HTMLTextAreaElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wakeReconnectRef = useRef<() => void>(() => {});

  const interactiveRef = useRef(interactive);
  interactiveRef.current = interactive;
  const preserveDesktopLayoutRef = useRef(preserveDesktopLayout);
  preserveDesktopLayoutRef.current = preserveDesktopLayout;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onAgentCursorRef = useRef(onAgentCursor);
  onAgentCursorRef.current = onAgentCursor;
  const onInteractRef = useRef(onInteract);
  onInteractRef.current = onInteract;
  const onContextMenuRequestRef = useRef(onContextMenuRequest);
  onContextMenuRequestRef.current = onContextMenuRequest;
  const onConnectionChangeRef = useRef(onConnectionChange);
  onConnectionChangeRef.current = onConnectionChange;

  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'reconnecting'>(
    'connecting',
  );
  useEffect(() => {
    onConnectionChangeRef.current?.(connectionState);
  }, [connectionState]);
  useEffect(() => {
    return () => {
      onConnectionChangeRef.current?.('connecting');
    };
  }, []);
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(false);

  const [containerSize, setContainerSize] = useState<ViewportSizeLike>({ width: 0, height: 0 });
  const [serverViewport, setServerViewport] = useState<HostBrowserViewportSize | null>(remoteViewport);
  const [lastFrameSize, setLastFrameSize] = useState<ViewportSizeLike | null>(null);
  const [lastBitmapSize, setLastBitmapSize] = useState<ViewportSizeLike | null>(null);

  const serverViewportRef = useRef<HostBrowserViewportSize | null>(remoteViewport);
  const lastSentResizeRef = useRef<HostBrowserViewportSize | null>(null);
  const lastSentResizeSigRef = useRef<string>('');
  const lastFrameSizeRef = useRef<ViewportSizeLike | null>(null);
  const lastBitmapSizeRef = useRef<ViewportSizeLike | null>(null);
  const hasDesktopViewerRef = useRef<boolean | undefined>(undefined);

  // Sync external remoteViewport updates (from /api/browser/status or parent)
  useEffect(() => {
    if (remoteViewport && remoteViewport.width > 0 && remoteViewport.height > 0) {
      serverViewportRef.current = remoteViewport;
      setServerViewport((prev) =>
        prev &&
        prev.width === remoteViewport.width &&
        prev.height === remoteViewport.height &&
        prev.dpr === remoteViewport.dpr
          ? prev
          : remoteViewport,
      );
    }
  }, [remoteViewport?.width, remoteViewport?.height, remoteViewport?.dpr]);

  const sendMessage = (msg: HostBrowserClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  };
  const sendMessageRef = useRef(sendMessage);
  sendMessageRef.current = sendMessage;

  const imeControllerRef = useRef<ReturnType<typeof createHostBrowserImeController> | null>(null);
  if (!imeControllerRef.current) {
    imeControllerRef.current = createHostBrowserImeController({
      isInteractive: () => interactiveRef.current,
      sendMessage: (msg) => sendMessageRef.current(msg),
    });
  }

  const getLogicalViewport = (): ViewportSizeLike => {
    const sv = serverViewportRef.current;
    if (sv && sv.width > 0 && sv.height > 0) {
      return { width: sv.width, height: sv.height };
    }
    const sent = lastSentResizeRef.current;
    if (sent && sent.width > 0 && sent.height > 0) {
      return { width: sent.width, height: sent.height };
    }
    const canvas = canvasRef.current;
    if (canvas && canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      return { width: canvas.clientWidth, height: canvas.clientHeight };
    }
    const fs = lastFrameSizeRef.current;
    if (fs && fs.width > 0 && fs.height > 0) {
      return fs;
    }
    return { width: 1280, height: 800 };
  };

  const inputCoalescerRef = useRef<ReturnType<typeof createHostBrowserInputCoalescer> | null>(null);
  if (!inputCoalescerRef.current) {
    inputCoalescerRef.current = createHostBrowserInputCoalescer({
      isInteractive: () => interactiveRef.current,
      getCanvasRect: () => canvasRef.current?.getBoundingClientRect() ?? null,
      getLogicalViewport: () => getLogicalViewport(),
      sendMessage: (msg) => sendMessageRef.current(msg),
    });
  }

  const sendCurrentViewportResize = (force = false) => {
    if (typeof document !== 'undefined' && shouldSleepHostBrowserStream(document.visibilityState)) {
      return;
    }
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    if (
      shouldYieldViewportResizeToDesktop({
        width: wrapper.clientWidth,
        clientId,
        remoteViewport: serverViewportRef.current,
        hasDesktopViewer: hasDesktopViewerRef.current,
      })
    ) {
      return;
    }
    const target = resolveHostBrowserTargetViewport({
      width: wrapper.clientWidth,
      height: wrapper.clientHeight,
      interactive: interactiveRef.current,
      clientId,
      preserveDesktopLayout: preserveDesktopLayoutRef.current,
    });
    if (!target) return;
    if (
      !shouldSendHostBrowserResize({
        width: target.width,
        interactive: interactiveRef.current,
        clientId,
      })
    ) {
      return;
    }
    const dpr = Math.min(Math.max(window.devicePixelRatio || 2, 1), 3);
    const sig = `${target.width}x${target.height}@${dpr}`;
    if (!force && sig === lastSentResizeSigRef.current) return;
    if (sendMessage({ type: 'resize', width: target.width, height: target.height, dpr })) {
      lastSentResizeSigRef.current = sig;
      lastSentResizeRef.current = { width: target.width, height: target.height, dpr };
    }
  };
  const sendCurrentViewportResizeRef = useRef(sendCurrentViewportResize);
  sendCurrentViewportResizeRef.current = sendCurrentViewportResize;

  // ResizeObserver on viewport container (debounced ~80ms, ignoring transient < 100px sizes)
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    let debounceTimer: number | null = null;
    const measureAndSync = () => {
      const rawW = Math.round(wrapper.clientWidth);
      const rawH = Math.round(wrapper.clientHeight);
      if (rawW >= MIN_MEASURED_VIEWPORT_PX && rawH >= MIN_MEASURED_VIEWPORT_PX) {
        setContainerSize((prev) =>
          prev.width === rawW && prev.height === rawH ? prev : { width: rawW, height: rawH },
        );
      }
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null;
        sendCurrentViewportResizeRef.current(false);
      }, 80);
    };

    measureAndSync();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measureAndSync);
      ro.observe(wrapper);
    }
    return () => {
      ro?.disconnect();
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer);
      }
    };
  }, []);

  // When transitioning between read-only AGENT_CONTROL <-> interactive HUMAN_TAKEOVER, sync viewport size;
  // when returning to read-only, cleanly abort any active IME sink focus/composition state and pending input frames.
  useEffect(() => {
    if (interactive) {
      sendCurrentViewportResizeRef.current(true);
      return;
    }
    inputCoalescerRef.current?.cancel();
    const imeInput = imeInputRef.current;
    imeControllerRef.current?.reset(imeInput);
    if (imeInput && typeof document !== 'undefined' && document.activeElement === imeInput) {
      imeInput.blur();
    }
    sendCurrentViewportResizeRef.current(false);
  }, [interactive]);

  useEffect(() => {
    sendCurrentViewportResizeRef.current(true);
  }, [preserveDesktopLayout]);

  useEffect(() => {
    wakeReconnectRef.current();
  }, [reconnectWakeKey, interactive]);

  // WebSocket stream connection, latest-frame-only JPEG decoder, and clean backoff reconnect
  useEffect(() => {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;

    let disposed = false;
    let sleeping =
      typeof document !== 'undefined' && shouldSleepHostBrowserStream(document.visibilityState);
    let activeSocket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let hiddenSleepTimer: number | null = null;
    let attempt = 0;

    let pendingFrame: DecodedHostBrowserFrame | null = null;
    let decoding = false;

    let lastAuthProbeMs = 0;
    const probeViewerTokenExpiry = () => {
      if (disposed || sleeping || !getMcpViewerToken()) return;
      const now = Date.now();
      if (now - lastAuthProbeMs < 3_000) return;
      lastAuthProbeMs = now;
      void hubFetch('/api/browser/status', { cache: 'no-store' })
        .then((res) => {
          if (!disposed && res.status === 401) {
            requestMcpViewerTokenRefresh();
          }
        })
        .catch(() => undefined);
    };

    const closeActiveSocketQuietly = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      pendingFrame = null;
      if (activeSocket) {
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onerror = null;
        activeSocket.onclose = null;
        try {
          activeSocket.close();
        } catch {
          // Ignore
        }
        activeSocket = null;
      }
      wsRef.current = null;
    };

    const drawDecodedFrame = async (frame: DecodedHostBrowserFrame) => {
      const canvas = canvasRef.current;
      if (!canvas || disposed) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const blob = new Blob([frame.jpegBytes], { type: 'image/jpeg' });
      if (typeof createImageBitmap === 'function') {
        let bitmap: ImageBitmap | null = null;
        let bmW = 0;
        let bmH = 0;
        try {
          bitmap = await createImageBitmap(blob);
          if (disposed) return;
          bmW = bitmap.width;
          bmH = bitmap.height;
          if (canvas.width !== bmW || canvas.height !== bmH) {
            canvas.width = bmW;
            canvas.height = bmH;
          }
          ctx.drawImage(bitmap, 0, 0);
        } catch {
          // Fallback below if createImageBitmap fails on a platform/browser quirk
          bitmap = null;
        } finally {
          bitmap?.close();
        }
        if (bitmap) {
          if (
            bmW > 0 &&
            bmH > 0 &&
            (!lastBitmapSizeRef.current ||
              lastBitmapSizeRef.current.width !== bmW ||
              lastBitmapSizeRef.current.height !== bmH)
          ) {
            lastBitmapSizeRef.current = { width: bmW, height: bmH };
            setLastBitmapSize(lastBitmapSizeRef.current);
          }
          if (
            !lastFrameSizeRef.current ||
            lastFrameSizeRef.current.width !== frame.width ||
            lastFrameSizeRef.current.height !== frame.height
          ) {
            lastFrameSizeRef.current = { width: frame.width, height: frame.height };
            setLastFrameSize(lastFrameSizeRef.current);
          }
          if (!hasFrameRef.current) {
            hasFrameRef.current = true;
            setHasFrame(true);
          }
          return;
        }
      }

      // Fallback decode path via Blob URL + HTMLImageElement
      const url = URL.createObjectURL(blob);
      let decodedW = 0;
      let decodedH = 0;
      try {
        await new Promise<void>((resolve, reject) => {
          const img = new Image();
          img.onload = () => {
            if (!disposed && canvasRef.current) {
              const target = canvasRef.current;
              const targetCtx = target.getContext('2d');
              if (targetCtx) {
                const w = img.naturalWidth || frame.width;
                const h = img.naturalHeight || frame.height;
                decodedW = w;
                decodedH = h;
                if (target.width !== w || target.height !== h) {
                  target.width = w;
                  target.height = h;
                }
                targetCtx.drawImage(img, 0, 0);
              }
            }
            resolve();
          };
          img.onerror = () => reject(new Error('Host browser frame image decode failed'));
          img.src = url;
        });
        if (!disposed) {
          if (
            decodedW > 0 &&
            decodedH > 0 &&
            (!lastBitmapSizeRef.current ||
              lastBitmapSizeRef.current.width !== decodedW ||
              lastBitmapSizeRef.current.height !== decodedH)
          ) {
            lastBitmapSizeRef.current = { width: decodedW, height: decodedH };
            setLastBitmapSize(lastBitmapSizeRef.current);
          }
          if (
            !lastFrameSizeRef.current ||
            lastFrameSizeRef.current.width !== frame.width ||
            lastFrameSizeRef.current.height !== frame.height
          ) {
            lastFrameSizeRef.current = { width: frame.width, height: frame.height };
            setLastFrameSize(lastFrameSizeRef.current);
          }
          if (!hasFrameRef.current) {
            hasFrameRef.current = true;
            setHasFrame(true);
          }
        }
      } catch {
        // Ignore single corrupt/aborted frame
      } finally {
        URL.revokeObjectURL(url);
      }
    };

    const drainFrames = async () => {
      if (decoding) return;
      decoding = true;
      try {
        while (!disposed && pendingFrame) {
          const next = pendingFrame;
          pendingFrame = null;
          await drawDecodedFrame(next);
        }
      } finally {
        decoding = false;
      }
    };

    const enqueueBinaryBuffer = (buf: ArrayBuffer) => {
      if (disposed) return;
      const decoded = decodeHostBrowserFrame(buf);
      if (!decoded) return;
      // Overwrite any queued undecoded frame so slow decoders drop stale frames and stay real-time
      pendingFrame = decoded;
      if (!decoding) {
        void drainFrames();
      }
    };

    const scheduleReconnect = () => {
      if (disposed || sleeping || reconnectTimer !== null) return;
      const delay = computeReconnectDelayMs(attempt);
      attempt += 1;
      setConnectionState('reconnecting');
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) connect();
      }, delay);
    };

    const connect = () => {
      if (disposed || sleeping) return;
      const targetUrl =
        wsUrl ?? buildHostBrowserWsUrl(window.location.protocol, window.location.host, clientId);
      let sock: WebSocket;
      try {
        sock = new WebSocket(targetUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      sock.binaryType = 'arraybuffer';
      activeSocket = sock;
      wsRef.current = sock;

      sock.onopen = () => {
        if (disposed || wsRef.current !== sock) return;
        attempt = 0;
        lastSentResizeSigRef.current = '';
        setConnectionState('connected');
        sendCurrentViewportResizeRef.current(true);
        window.requestAnimationFrame(() => {
          if (!disposed && wsRef.current === sock) {
            sendCurrentViewportResizeRef.current(false);
          }
        });
      };

      sock.onmessage = (ev: MessageEvent) => {
        if (disposed || wsRef.current !== sock) return;
        if (typeof ev.data === 'string') {
          try {
            const parsed = JSON.parse(ev.data) as Record<string, unknown>;
            if (parsed.type === 'state' && parsed.backend === 'host-cdp') {
              const stateMsg = parsed as unknown as HostBrowserStateMessage;
              const prevHasDesktopViewer = hasDesktopViewerRef.current;
              if (typeof stateMsg.hasDesktopViewer === 'boolean') {
                hasDesktopViewerRef.current = stateMsg.hasDesktopViewer;
              }
              if (
                stateMsg.viewport &&
                stateMsg.viewport.width > 0 &&
                stateMsg.viewport.height > 0
              ) {
                serverViewportRef.current = stateMsg.viewport;
                setServerViewport((prev) =>
                  prev &&
                  prev.width === stateMsg.viewport.width &&
                  prev.height === stateMsg.viewport.height &&
                  prev.dpr === stateMsg.viewport.dpr
                    ? prev
                    : stateMsg.viewport,
                );
                const isSidePaneSolo =
                  isMcpSidebarViewer(clientId) && stateMsg.hasDesktopViewer === false;
                if (
                  stateMsg.running &&
                  ((interactiveRef.current && !isMcpSidebarViewer(clientId)) || isSidePaneSolo)
                ) {
                  const wrapper = wrapperRef.current;
                  const target = wrapper
                    ? resolveHostBrowserTargetViewport({
                        width: wrapper.clientWidth,
                        height: wrapper.clientHeight,
                        interactive: interactiveRef.current,
                        clientId,
                        preserveDesktopLayout: preserveDesktopLayoutRef.current,
                      })
                    : null;
                  if (
                    target &&
                    (target.width !== stateMsg.viewport.width ||
                      target.height !== stateMsg.viewport.height)
                  ) {
                    sendCurrentViewportResizeRef.current(
                      isSidePaneSolo && prevHasDesktopViewer !== false,
                    );
                  }
                }
              }
              onStateChangeRef.current?.(stateMsg);
            } else if (
              parsed.type === 'cursor' &&
              typeof parsed.x === 'number' &&
              typeof parsed.y === 'number'
            ) {
              onAgentCursorRef.current?.(parsed as unknown as HostBrowserCursorMessage);
            }
          } catch {
            // Ignore malformed JSON control frame
          }
          return;
        }
        if (ev.data instanceof ArrayBuffer) {
          enqueueBinaryBuffer(ev.data);
        } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
          void ev.data
            .arrayBuffer()
            .then((ab) => enqueueBinaryBuffer(ab))
            .catch(() => undefined);
        }
      };

      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          // Ignore
        }
      };

      sock.onclose = () => {
        if (wsRef.current === sock) {
          wsRef.current = null;
        }
        if (activeSocket === sock) {
          activeSocket = null;
        }
        if (!disposed) {
          probeViewerTokenExpiry();
          scheduleReconnect();
        }
      };
    };

    const wakeIfDisconnected = () => {
      if (disposed) return;
      if (
        typeof document !== 'undefined' &&
        shouldSleepHostBrowserStream(document.visibilityState)
      ) {
        return;
      }
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      if (sleeping) {
        sleeping = false;
        attempt = 0;
        lastSentResizeSigRef.current = '';
        connect();
        return;
      }
      if (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        attempt = 0;
        lastSentResizeSigRef.current = '';
        connect();
      }
    };
    wakeReconnectRef.current = wakeIfDisconnected;

    const onVisibilityOrOnline = () => {
      if (disposed) return;
      if (shouldSleepHostBrowserStream(document.visibilityState)) {
        if (hiddenSleepTimer === null && !sleeping) {
          hiddenSleepTimer = window.setTimeout(() => {
            hiddenSleepTimer = null;
            if (!disposed && shouldSleepHostBrowserStream(document.visibilityState)) {
              sleeping = true;
              closeActiveSocketQuietly();
            }
          }, HOST_BROWSER_HIDDEN_SLEEP_MS);
        }
        return;
      }
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      if (sleeping) {
        sleeping = false;
        attempt = 0;
        lastSentResizeSigRef.current = '';
        connect();
        return;
      }
      if (!wsRef.current || wsRef.current.readyState === WebSocket.CLOSED) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        attempt = 0;
        lastSentResizeSigRef.current = '';
        connect();
      } else {
        sendCurrentViewportResizeRef.current(false);
      }
    };

    const unsubToken = onMcpViewerTokenChange(() => {
      if (disposed) return;
      if (
        typeof document !== 'undefined' &&
        shouldSleepHostBrowserStream(document.visibilityState)
      ) {
        return;
      }
      sleeping = false;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        closeActiveSocketQuietly();
        attempt = 0;
        lastSentResizeSigRef.current = '';
        connect();
      }
    });

    if (!sleeping) {
      connect();
    }
    window.addEventListener('online', onVisibilityOrOnline);
    window.addEventListener('focus', onVisibilityOrOnline);
    document.addEventListener('visibilitychange', onVisibilityOrOnline);

    return () => {
      disposed = true;
      wakeReconnectRef.current = () => {};
      unsubToken();
      window.removeEventListener('online', onVisibilityOrOnline);
      window.removeEventListener('focus', onVisibilityOrOnline);
      document.removeEventListener('visibilitychange', onVisibilityOrOnline);
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      closeActiveSocketQuietly();
    };
  }, [clientId, wsUrl]);

  // Native non-passive wheel listener to prevent host page scrolling while wheeling inside canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onWheel = (ev: WheelEvent) => {
      if (!interactiveRef.current) return;
      ev.preventDefault();
      ev.stopPropagation();
      inputCoalescerRef.current?.queueWheel({
        clientX: ev.clientX,
        clientY: ev.clientY,
        deltaX: ev.deltaX,
        deltaY: ev.deltaY,
        deltaMode: ev.deltaMode,
        modifiers: computeCdpModifiers(ev),
      });
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onWheel);
    };
  }, []);

  // Window drag tracking cleanup + cancel pending RAF input callbacks on unmount
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      inputCoalescerRef.current?.cancel();
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const scheduleMouseMove = (
    clientX: number,
    clientY: number,
    buttons: number,
    modifiers: number,
  ) => {
    if (!interactiveRef.current || !canvasRef.current) return;
    inputCoalescerRef.current?.queueMove({
      clientX,
      clientY,
      buttons,
      modifiers,
    });
  };

  const positionImeAnchor = (
    clientX: number,
    clientY: number,
    premeasuredWrapperRect?: RectLike | null,
  ) => {
    const imeInput = imeInputRef.current;
    if (!imeInput) return;
    const rect =
      premeasuredWrapperRect !== undefined
        ? premeasuredWrapperRect
        : (wrapperRef.current?.getBoundingClientRect() ?? null);
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(rect.width - 2, Math.round(clientX - rect.left)));
    const y = Math.max(0, Math.min(rect.height - 2, Math.round(clientY - rect.top)));
    imeInput.style.left = `${x}px`;
    imeInput.style.top = `${y}px`;
  };

  const focusInputTarget = () => {
    const imeInput = imeInputRef.current;
    if (imeInput && interactiveRef.current) {
      if (document.activeElement !== imeInput) {
        imeInput.focus({ preventScroll: true });
      }
      return;
    }
    const canvas = canvasRef.current;
    if (canvas && document.activeElement !== canvas) {
      canvas.focus({ preventScroll: true });
    }
  };

  const handleCanvasFocus = () => {
    if (!interactiveRef.current) return;
    const imeInput = imeInputRef.current;
    if (imeInput && document.activeElement !== imeInput) {
      imeInput.focus({ preventScroll: true });
    }
  };

  const handleMouseDown = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactiveRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    ev.preventDefault();
    onInteractRef.current?.();
    // Keep text selection intact when opening Hi0's native context menu on plain right-click.
    // Shift+RightClick still passes through to web apps with custom JS context menus.
    if (ev.button === 2 && !ev.shiftKey && onContextMenuRequestRef.current) {
      return;
    }

    // Read layout before writing IME anchor styles or focusing to avoid a synchronous reflow.
    const canvasRect = canvas.getBoundingClientRect();
    const wrapperRect = wrapperRef.current?.getBoundingClientRect() ?? null;
    const vp = getLogicalViewport();

    positionImeAnchor(ev.clientX, ev.clientY, wrapperRect);
    focusInputTarget();

    inputCoalescerRef.current?.flushMove(canvasRect, vp);
    inputCoalescerRef.current?.flushWheel(canvasRect, vp);
    const pt = mapClientPointToViewport(ev.clientX, ev.clientY, canvasRect, vp);
    const button = mapMouseButton(ev.button);
    const clickCount = Math.max(1, ev.detail || 1);
    const modifiers = computeCdpModifiers(ev);

    sendMessage({
      type: 'mouse',
      eventType: 'mousePressed',
      x: pt.x,
      y: pt.y,
      ...(button ? { button } : {}),
      clickCount,
      modifiers,
    });

    // Track drag & release cleanly even if cursor leaves the canvas bounds
    dragCleanupRef.current?.();
    const pressedButton = ev.button;
    const onWinMove = (mv: MouseEvent) => {
      scheduleMouseMove(mv.clientX, mv.clientY, mv.buttons, computeCdpModifiers(mv));
    };
    const onWinUp = (up: MouseEvent) => {
      if (up.button !== pressedButton) return;
      cleanup();
      if (!interactiveRef.current || !canvasRef.current) return;
      const upCanvasRect = canvasRef.current.getBoundingClientRect();
      const upVp = getLogicalViewport();
      inputCoalescerRef.current?.flushMove(upCanvasRect, upVp);
      inputCoalescerRef.current?.flushWheel(upCanvasRect, upVp);
      const upPt = mapClientPointToViewport(up.clientX, up.clientY, upCanvasRect, upVp);
      const upBtn = mapMouseButton(up.button);
      sendMessage({
        type: 'mouse',
        eventType: 'mouseReleased',
        x: upPt.x,
        y: upPt.y,
        ...(upBtn ? { button: upBtn } : {}),
        clickCount: Math.max(1, up.detail || 1),
        modifiers: computeCdpModifiers(up),
      });
    };
    const onWinBlur = () => {
      cleanup();
      if (!interactiveRef.current) return;
      inputCoalescerRef.current?.flushMove();
      inputCoalescerRef.current?.flushWheel();
      const upBtn = mapMouseButton(pressedButton);
      sendMessage({
        type: 'mouse',
        eventType: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        ...(upBtn ? { button: upBtn } : {}),
        clickCount: 1,
        modifiers: 0,
      });
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      window.removeEventListener('blur', onWinBlur);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
    window.addEventListener('blur', onWinBlur);
  };

  const handleMouseMove = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    if (!interactiveRef.current) return;
    // Skip duplicate moves while window drag listener is already tracking the pressed pointer
    if (dragCleanupRef.current) return;
    scheduleMouseMove(ev.clientX, ev.clientY, ev.buttons, computeCdpModifiers(ev));
  };

  const handleKeyDown = (ev: React.KeyboardEvent<HTMLElement>) => {
    imeControllerRef.current?.onKeyDown({
      key: ev.key,
      code: ev.code,
      keyCode: ev.keyCode,
      which: ev.which,
      altKey: ev.altKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
      isComposing: ev.nativeEvent.isComposing,
      preventDefault: () => ev.preventDefault(),
      stopPropagation: () => ev.stopPropagation(),
    });
  };

  const handleKeyUp = (ev: React.KeyboardEvent<HTMLElement>) => {
    imeControllerRef.current?.onKeyUp({
      key: ev.key,
      code: ev.code,
      keyCode: ev.keyCode,
      which: ev.which,
      altKey: ev.altKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
      isComposing: ev.nativeEvent.isComposing,
      preventDefault: () => ev.preventDefault(),
      stopPropagation: () => ev.stopPropagation(),
    });
  };

  const handleCompositionStart = () => {
    imeControllerRef.current?.onCompositionStart();
  };

  const handleCompositionEnd = (ev: React.CompositionEvent<HTMLTextAreaElement>) => {
    imeControllerRef.current?.onCompositionEnd(ev.data, imeInputRef.current);
  };

  const handleImeInput = (ev: React.FormEvent<HTMLTextAreaElement>) => {
    const nativeEv = ev.nativeEvent as InputEvent;
    imeControllerRef.current?.onInput(
      {
        isComposing: nativeEv.isComposing,
        inputType: nativeEv.inputType,
        data: nativeEv.data,
      },
      imeInputRef.current,
    );
  };

  const handleImePaste = (ev: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!interactiveRef.current) return;
    ev.preventDefault();
    ev.stopPropagation();
    imeControllerRef.current?.onPaste(
      ev.clipboardData?.getData('text/plain') ?? '',
      imeInputRef.current,
    );
  };

  const handleImeBlur = () => {
    imeControllerRef.current?.onBlur(imeInputRef.current);
  };

  const handleContextMenu = (ev: React.MouseEvent<HTMLCanvasElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!interactiveRef.current || ev.shiftKey) return;
    const cb = onContextMenuRequestRef.current;
    const canvas = canvasRef.current;
    if (!cb || !canvas) return;
    onInteractRef.current?.();
    const canvasRect = canvas.getBoundingClientRect();
    const vp = getLogicalViewport();
    inputCoalescerRef.current?.flushWheel(canvasRect, vp);
    const pt = mapClientPointToViewport(ev.clientX, ev.clientY, canvasRect, vp);
    cb({
      clientX: ev.clientX,
      clientY: ev.clientY,
      viewportX: pt.x,
      viewportY: pt.y,
    });
  };

  // Compute exact display box matching the unstretched remote viewport / bitmap aspect ratio
  const contentDims = resolveHostBrowserDisplayDims({
    serverViewport,
    lastFrameSize,
    lastBitmapSize,
  });

  const displayBox =
    containerSize.width > 0 && containerSize.height > 0 && contentDims
      ? computeContainedRect(
          containerSize.width,
          containerSize.height,
          contentDims.width,
          contentDims.height,
        )
      : null;

  const canvasStyle: React.CSSProperties = displayBox
    ? {
        left: `${displayBox.left}px`,
        top: `${displayBox.top}px`,
        width: `${displayBox.width}px`,
        height: `${displayBox.height}px`,
      }
    : {
        left: 0,
        top: 0,
        width: '100%',
        height: '100%',
      };

  return (
    <div
      ref={wrapperRef}
      className="hi0-host-browser-viewport"
      data-interactive={String(interactive)}
      data-connection={connectionState}
      data-has-frame={String(hasFrame)}
    >
      <canvas
        ref={canvasRef}
        className="hi0-host-browser-canvas"
        tabIndex={interactive ? 0 : -1}
        aria-label={t('browser.viewportAria')}
        data-interactive={String(interactive)}
        style={canvasStyle}
        onFocus={handleCanvasFocus}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onContextMenu={handleContextMenu}
      />
      <textarea
        ref={imeInputRef}
        className="hi0-host-browser-ime-input"
        tabIndex={-1}
        aria-label={t('browser.viewportAria')}
        data-ime-sink="true"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        readOnly={!interactive}
        style={HOST_BROWSER_IME_SINK_STYLE}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onInput={handleImeInput}
        onPaste={handleImePaste}
        onBlur={handleImeBlur}
      />

      {connectionState === 'reconnecting' ? (
        <div className="hi0-host-browser-status" role="status">
          <span className="hi0-host-browser-status__dot" aria-hidden="true" />
          <span>{t('stage.status.reconnecting')}</span>
        </div>
      ) : null}
    </div>
  );
}
