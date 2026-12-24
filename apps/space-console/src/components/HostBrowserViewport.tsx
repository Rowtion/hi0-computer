import { useEffect, useRef, useState } from 'react';
import type { WindowEntry } from 'wland/client';
import type { BrowserTabItem } from './Hi0BrowserWindow';
import type { LiveActivityHighlight } from '../types/activity';
import { useI18n } from '../i18n';
import {
  appendViewerTokenToUrl,
  getMcpViewerToken,
  hubFetch,
  onMcpViewerTokenChange,
  requestMcpViewerTokenRefresh,
} from '../lib/hub-auth';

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

export type BrowserBackendKind = 'host-cdp';
export type HostBrowserActiveSurface = 'host-browser' | 'wayland' | null;
export type HostBrowserUnavailableReason = 'no_host_browser' | 'disabled' | 'launch_failed';

export interface HostBrowserViewportSize {
  width: number;
  height: number;
  dpr: number;
}

export interface HostBrowserDownloadNotice {
  id: string;
  filename: string;
  completedAt: number;
}

export interface HostBrowserContextRequest {
  clientX: number;
  clientY: number;
  viewportX: number;
  viewportY: number;
}

export interface HostBrowserStatusResponse {
  ok: boolean;
  backend: BrowserBackendKind | string;
  available: boolean;
  unavailableReason?: HostBrowserUnavailableReason | null;
  previewOrigin?: string | null;
  newTabUrl?: string | null;
  running: boolean;
  activeTabId: string | null;
  tabCount: number;
  viewport: HostBrowserViewportSize;
  lastDownload?: HostBrowserDownloadNotice | null;
  activeSurface?: HostBrowserActiveSurface;
}

export interface HostBrowserStateMessage {
  type: 'state';
  backend: 'host-cdp';
  running: boolean;
  tabs: BrowserTabItem[];
  activeTabId: string | null;
  viewport: HostBrowserViewportSize;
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

export interface ContainedRect {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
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
export function clampBrowserViewportSize(width: number, height: number): ViewportSizeLike | null {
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

function isProtectedHostBrowserViewer(opts: { interactive: boolean; clientId?: string }): boolean {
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
  if (isProtectedHostBrowserViewer(opts) && opts.width < MIN_UNATTENDED_BROWSER_RESIZE_WIDTH) {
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

export function normalizeHostBrowserActiveSurface(
  value: unknown,
): HostBrowserActiveSurface | undefined {
  if (value === 'host-browser' || value === 'wayland' || value === null) {
    return value;
  }
  return undefined;
}

export interface HostBrowserSurfaceHandoffInput {
  isHostBrowserMode: boolean;
  hasBrowserTabs: boolean;
  activeSurface: HostBrowserActiveSurface;
  isAgentControl: boolean;
  visibleWaylandCount: number;
  waylandWindowZIndices: readonly number[];
  currentBrowserZ: number;
  currentBrowserFocused: boolean;
  currentBrowserMinimized: boolean;
  currentBrowserYielded: boolean;
  waylandWindowActivatedInAgentControl?: boolean;
}

export interface HostBrowserSurfaceHandoffDecision {
  action: 'yield' | 'lower' | 'raise' | 'none';
  nextYielded: boolean;
  nextMinimized: boolean;
  nextFocused: boolean;
  loweredZIndex?: number;
}

/**
 * Compute z-order handoff between the Host GPU Browser window (`<Hi0BrowserWindow>`)
 * and Wayland Linux application windows based on Hub's `activeSurface` signal and control state (D12).
 *
 * Host Browser is NEVER hidden via `visibility: hidden` when a Wayland app takes focus:
 * it lowers cleanly behind visible Wayland windows so split-screen and human takeover reveal it naturally.
 */
export function resolveHostBrowserSurfaceHandoff(
  input: HostBrowserSurfaceHandoffInput,
): HostBrowserSurfaceHandoffDecision {
  if (!input.isHostBrowserMode || !input.hasBrowserTabs) {
    return {
      action: 'none',
      nextYielded: false,
      nextMinimized: input.currentBrowserMinimized,
      nextFocused: input.currentBrowserFocused,
    };
  }

  const validWaylandZs = input.waylandWindowZIndices.filter(
    (z) => typeof z === 'number' && Number.isFinite(z) && z > 0,
  );
  const minWaylandZ = validWaylandZs.length > 0 ? Math.min(...validWaylandZs) : null;
  const loweredZIndex =
    minWaylandZ !== null
      ? Math.max(1, minWaylandZ - 1)
      : Math.max(1, Math.min(input.currentBrowserZ, 99));

  if (input.activeSurface === 'host-browser') {
    return {
      action: 'raise',
      nextYielded: false,
      nextMinimized: false,
      nextFocused: true,
    };
  }

  const waylandDemandsStage =
    input.activeSurface === 'wayland' ||
    (input.isAgentControl && Boolean(input.waylandWindowActivatedInAgentControl));

  if (waylandDemandsStage) {
    if (input.visibleWaylandCount > 0) {
      return {
        action: 'lower',
        nextYielded: false,
        nextMinimized: input.currentBrowserMinimized,
        nextFocused: false,
        loweredZIndex,
      };
    }
    if (input.currentBrowserYielded) {
      return {
        action: 'raise',
        nextYielded: false,
        nextMinimized: input.currentBrowserMinimized,
        nextFocused: !input.currentBrowserMinimized,
      };
    }
    return {
      action: 'none',
      nextYielded: false,
      nextMinimized: input.currentBrowserMinimized,
      nextFocused: input.currentBrowserFocused,
    };
  }

  if (input.currentBrowserYielded) {
    return {
      action: 'raise',
      nextYielded: false,
      nextMinimized: input.currentBrowserMinimized,
      nextFocused: !input.currentBrowserMinimized,
    };
  }

  return {
    action: 'none',
    nextYielded: false,
    nextMinimized: input.currentBrowserMinimized,
    nextFocused: input.currentBrowserFocused,
  };
}

/**
 * Compute centered contain-fit display rect for a remote browser viewport inside a container.
 */
export function computeContainedRect(
  containerWidth: number,
  containerHeight: number,
  contentWidth: number,
  contentHeight: number,
): ContainedRect {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    return { left: 0, top: 0, width: 0, height: 0, scale: 1 };
  }
  if (
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return {
      left: 0,
      top: 0,
      width: Math.round(containerWidth),
      height: Math.round(containerHeight),
      scale: 1,
    };
  }

  const scale = Math.min(containerWidth / contentWidth, containerHeight / contentHeight);
  const width = Math.max(1, Math.round(contentWidth * scale));
  const height = Math.max(1, Math.round(contentHeight * scale));
  const left = Math.max(0, Math.round((containerWidth - width) / 2));
  const top = Math.max(0, Math.round((containerHeight - height) / 2));
  return { left, top, width, height, scale };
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
  return (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0);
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
  return Boolean(ev.isComposing) || ev.keyCode === 229 || ev.key === 'Process' || ev.key === 'Dead';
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

export function computeReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 0));
  return Math.min(5000, Math.round(400 * Math.pow(2, Math.min(safeAttempt, 4))));
}

export function buildHostBrowserWsUrl(
  protocol: string,
  host: string,
  clientId?: string,
  options?: { stateOnly?: boolean },
): string {
  const wsProto = protocol === 'https:' || protocol === 'wss:' ? 'wss' : 'ws';
  const params: string[] = [];
  if (clientId) {
    params.push(`clientId=${encodeURIComponent(clientId)}`);
  }
  if (options?.stateOnly) {
    params.push('stateOnly=1');
  }
  const query = params.length > 0 ? `?${params.join('&')}` : '';
  return appendViewerTokenToUrl(`${wsProto}://${host}/ws/host-browser${query}`);
}

export function reconcileHostBrowserTabs(
  incomingTabs: readonly BrowserTabItem[],
  closingIds: Set<string>,
  currentActiveTabId: string | null,
  serverActiveTabId: string | null | undefined,
  lastServerActiveTabId: string | null,
  userPickedTab = false,
): {
  tabs: BrowserTabItem[];
  activeTabId: string | null;
  nextLastServerActiveTabId: string | null;
} {
  const incomingIds = new Set(incomingTabs.map((tab) => tab.id));
  for (const id of Array.from(closingIds)) {
    if (!incomingIds.has(id)) {
      closingIds.delete(id);
    }
  }
  const tabs = incomingTabs.filter((tab) => !closingIds.has(tab.id));
  if (tabs.length === 0) {
    return {
      tabs: [],
      activeTabId: null,
      nextLastServerActiveTabId: lastServerActiveTabId,
    };
  }
  if (
    serverActiveTabId &&
    !closingIds.has(serverActiveTabId) &&
    tabs.some((t) => t.id === serverActiveTabId)
  ) {
    const isInitial = lastServerActiveTabId === null;
    const serverChanged =
      lastServerActiveTabId !== null && lastServerActiveTabId !== serverActiveTabId;
    const shouldAdopt =
      serverChanged ||
      (isInitial && !userPickedTab) ||
      !currentActiveTabId ||
      !tabs.some((t) => t.id === currentActiveTabId);
    return {
      tabs,
      activeTabId: shouldAdopt ? serverActiveTabId : currentActiveTabId,
      nextLastServerActiveTabId: serverActiveTabId,
    };
  }
  const keepCurrent = Boolean(currentActiveTabId && tabs.some((t) => t.id === currentActiveTabId));
  return {
    tabs,
    activeTabId: keepCurrent ? currentActiveTabId : tabs[0].id,
    nextLastServerActiveTabId: lastServerActiveTabId,
  };
}

export function createHostBrowserWindowEntry(opts: {
  key: string;
  title: string;
  focused: boolean;
  maximized: boolean;
  minimized: boolean;
  onRestore: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onSetMaximized: (maximized: boolean) => void;
}): WindowEntry {
  return {
    key: opts.key,
    appId: 'chromium',
    title: opts.title || 'Chromium',
    decorated: false,
    focused: opts.focused,
    maximized: opts.maximized,
    fullscreen: false,
    minimized: opts.minimized,
    raise: opts.onRestore,
    restore: opts.onRestore,
    minimize: opts.onMinimize,
    setMaximized: opts.onSetMaximized,
    setFullscreen() {
      // Host GPU browser uses maximize/restore rather than Wayland fullscreen
    },
    close: opts.onClose,
    setVisible(visible: boolean) {
      if (visible) {
        opts.onRestore();
      } else {
        opts.onMinimize();
      }
    },
  };
}

export const HOST_BROWSER_HIDDEN_SLEEP_MS = 2_000;

export function shouldSleepHostBrowserStream(visibilityState: string): boolean {
  return visibilityState === 'hidden';
}

export function shouldHideWaylandStatusPill(opts: {
  isHostBrowserMode: boolean;
  browserVisible: boolean;
  hostBrowserConnected: boolean;
  hasOpenWaylandSurfaces: boolean;
}): boolean {
  return (
    opts.isHostBrowserMode &&
    opts.browserVisible &&
    opts.hostBrowserConnected &&
    !opts.hasOpenWaylandSurfaces
  );
}

export function resolveHostBrowserPointerHighlight(opts: {
  isHostBrowserMode: boolean;
  browserVisible: boolean;
  isAgentControl: boolean;
  actionHighlight: LiveActivityHighlight | null;
  targetsNonBrowserWayland: boolean;
  hostBrowserCursor: HostBrowserCursorMessage | null;
  agentLabel?: string;
  agentColor?: string;
}): LiveActivityHighlight | null {
  if (!opts.isHostBrowserMode || !opts.browserVisible) {
    return null;
  }
  if (opts.isAgentControl && opts.actionHighlight && !opts.targetsNonBrowserWayland) {
    return opts.actionHighlight;
  }
  if (opts.hostBrowserCursor) {
    const isClick =
      opts.hostBrowserCursor.action === 'click' || opts.hostBrowserCursor.action === 'mousePressed';
    return {
      actionId: `host-browser-cursor-${opts.hostBrowserCursor.ts}`,
      x: opts.hostBrowserCursor.x,
      y: opts.hostBrowserCursor.y,
      width: 0,
      height: 0,
      space: 'viewport_logical',
      kind: isClick ? 'click' : 'move',
      to: { x: opts.hostBrowserCursor.x, y: opts.hostBrowserCursor.y },
      userDisplayName: opts.agentLabel || 'Agent',
      userColor: opts.agentColor || undefined,
      ...(opts.hostBrowserCursor.action
        ? {
            summary: opts.hostBrowserCursor.action,
            summaryI18n: {
              key: 'activity.tool.pointerAction',
              params: { action: opts.hostBrowserCursor.action },
            },
          }
        : {}),
    };
  }
  return null;
}

export interface UseHostBrowserControllerOptions {
  clientId?: string;
  hasVisibleBrowserWindow: boolean;
  isClosingAll: () => boolean;
  onClearClosingState: () => void;
  closingIdsRef: React.MutableRefObject<Set<string>>;
  apiTabsRef: React.MutableRefObject<BrowserTabItem[]>;
  activeTabIdRef: React.MutableRefObject<string | null>;
  lastServerActiveTabIdRef: React.MutableRefObject<string | null>;
  userPickedTabRef: React.MutableRefObject<boolean>;
  onTabsSynced: (
    tabs: BrowserTabItem[],
    activeTabId: string | null,
    becameNonEmpty: boolean,
  ) => void;
  onActiveSurfaceChange?: (
    surface: HostBrowserActiveSurface,
    meta: { changed: boolean; source: 'status' | 'ws' },
  ) => void;
  onRefreshTabs: () => Promise<void>;
}

export function useHostBrowserController(opts: UseHostBrowserControllerOptions) {
  const [available, setAvailable] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<HostBrowserUnavailableReason | null>(
    null,
  );
  const [viewport, setViewport] = useState<HostBrowserViewportSize>({
    width: 1280,
    height: 800,
    dpr: 2,
  });
  const [lastDownload, setLastDownload] = useState<HostBrowserDownloadNotice | null>(null);
  const [activeSurface, setActiveSurface] = useState<HostBrowserActiveSurface>(null);
  const activeSurfaceRef = useRef<HostBrowserActiveSurface>(null);
  const [cursor, setCursor] = useState<HostBrowserCursorMessage | null>(null);
  const cursorTimerRef = useRef<number | null>(null);

  const isHostBrowserMode = available;
  const isHostBrowserModeRef = useRef(isHostBrowserMode);
  isHostBrowserModeRef.current = isHostBrowserMode;
  const unavailableReasonRef = useRef<HostBrowserUnavailableReason | null>(unavailableReason);
  unavailableReasonRef.current = unavailableReason;

  const optsRef = useRef(opts);
  optsRef.current = opts;

  const applyActiveSurface = (raw: unknown, source: 'status' | 'ws') => {
    const normalized = normalizeHostBrowserActiveSurface(raw);
    if (normalized === undefined) return;
    const changed = activeSurfaceRef.current !== normalized;
    activeSurfaceRef.current = normalized;
    if (changed) {
      setActiveSurface(normalized);
    }
    optsRef.current.onActiveSurfaceChange?.(normalized, { changed, source });
  };

  const markHostBrowserMode = () => {
    isHostBrowserModeRef.current = true;
    unavailableReasonRef.current = null;
    setAvailable(true);
    setUnavailableReason(null);
  };

  const updateViewport = (next?: HostBrowserViewportSize | null) => {
    if (!next || next.width <= 0 || next.height <= 0) return;
    setViewport((prev) =>
      prev.width === next.width && prev.height === next.height && prev.dpr === next.dpr
        ? prev
        : next,
    );
  };

  const refreshStatusRef = useRef<() => Promise<boolean>>(async () => false);
  refreshStatusRef.current = async () => {
    try {
      const res = await hubFetch('/api/browser/status', { cache: 'no-store' });
      if (res.status === 401) {
        requestMcpViewerTokenRefresh();
        return false;
      }
      if (!res.ok) return false;
      const data = (await res.json()) as Partial<HostBrowserStatusResponse>;
      if (!data.ok) return false;
      if (data.available) {
        markHostBrowserMode();
        updateViewport(data.viewport);
        if (data.lastDownload) {
          setLastDownload((prev) =>
            prev?.id === data.lastDownload?.id ? prev : (data.lastDownload ?? null),
          );
        }
        const cur = optsRef.current;
        if (cur.isClosingAll()) return true;
        const tabCount = typeof data.tabCount === 'number' ? data.tabCount : 0;
        if (data.running && tabCount > 0) {
          const needsTabSync =
            cur.apiTabsRef.current.length !== tabCount ||
            (Boolean(data.activeTabId) && data.activeTabId !== cur.activeTabIdRef.current);
          if (needsTabSync) {
            void cur.onRefreshTabs();
          }
        } else if (cur.apiTabsRef.current.length > 0) {
          cur.onTabsSynced([], null, false);
        }
        applyActiveSurface(data.activeSurface, 'status');
        return true;
      }
      isHostBrowserModeRef.current = false;
      setAvailable(false);
      const reason = data.unavailableReason ?? 'no_host_browser';
      unavailableReasonRef.current = reason;
      setUnavailableReason(reason);
      return false;
    } catch {
      // Ignore transient Hub startup errors
      return false;
    }
  };

  const handleStateChangeRef = useRef<(state: HostBrowserStateMessage) => void>(() => {});

  useEffect(() => {
    void refreshStatusRef.current();
    const retry = window.setTimeout(() => {
      if (!isHostBrowserModeRef.current) {
        void refreshStatusRef.current();
      }
    }, 1500);
    return () => window.clearTimeout(retry);
  }, []);

  // When the Host Browser window is hidden/minimized (or has no tabs open yet),
  // maintain a lightweight stateOnly=1 WebSocket instead of polling /api/browser/status.
  useEffect(() => {
    if (!isHostBrowserMode || opts.hasVisibleBrowserWindow) return;
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;

    let disposed = false;
    let sleeping =
      typeof document !== 'undefined' && shouldSleepHostBrowserStream(document.visibilityState);
    let activeSocket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let hiddenSleepTimer: number | null = null;
    let attempt = 0;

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

    const closeSocketQuietly = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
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
    };

    const scheduleReconnect = () => {
      if (disposed || sleeping || reconnectTimer !== null) return;
      const delay = computeReconnectDelayMs(attempt);
      attempt += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        if (!disposed) connect();
      }, delay);
    };

    const connect = () => {
      if (disposed || sleeping) return;
      const wsUrl = buildHostBrowserWsUrl(
        window.location.protocol,
        window.location.host,
        opts.clientId,
        { stateOnly: true },
      );
      let sock: WebSocket;
      try {
        sock = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }
      activeSocket = sock;
      sock.onopen = () => {
        if (disposed || activeSocket !== sock) return;
        attempt = 0;
      };
      sock.onmessage = (ev: MessageEvent) => {
        if (disposed || activeSocket !== sock || typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as Record<string, unknown>;
          if (parsed.type === 'state' && parsed.backend === 'host-cdp') {
            handleStateChangeRef.current(parsed as unknown as HostBrowserStateMessage);
          }
        } catch {
          // Ignore malformed JSON control frame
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
        if (activeSocket === sock) {
          activeSocket = null;
        }
        if (!disposed) {
          probeViewerTokenExpiry();
          scheduleReconnect();
        }
      };
    };

    const onVisibilityOrOnline = () => {
      if (disposed) return;
      if (shouldSleepHostBrowserStream(document.visibilityState)) {
        if (hiddenSleepTimer === null && !sleeping) {
          hiddenSleepTimer = window.setTimeout(() => {
            hiddenSleepTimer = null;
            if (!disposed && shouldSleepHostBrowserStream(document.visibilityState)) {
              sleeping = true;
              closeSocketQuietly();
            }
          }, HOST_BROWSER_HIDDEN_SLEEP_MS);
        }
        return;
      }
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      if (sleeping || !activeSocket || activeSocket.readyState === WebSocket.CLOSED) {
        sleeping = false;
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        attempt = 0;
        connect();
      }
    };

    const unsubToken = onMcpViewerTokenChange(() => {
      if (disposed) return;
      void refreshStatusRef.current();
      if (
        typeof document !== 'undefined' &&
        shouldSleepHostBrowserStream(document.visibilityState)
      ) {
        return;
      }
      sleeping = false;
      if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
        closeSocketQuietly();
        attempt = 0;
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
      unsubToken();
      window.removeEventListener('online', onVisibilityOrOnline);
      window.removeEventListener('focus', onVisibilityOrOnline);
      document.removeEventListener('visibilitychange', onVisibilityOrOnline);
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      closeSocketQuietly();
    };
  }, [isHostBrowserMode, opts.hasVisibleBrowserWindow, opts.clientId]);

  useEffect(() => {
    return () => {
      if (cursorTimerRef.current !== null) {
        window.clearTimeout(cursorTimerRef.current);
        cursorTimerRef.current = null;
      }
    };
  }, []);

  const handleStateChange = (state: HostBrowserStateMessage) => {
    updateViewport(state.viewport);
    if (state.lastDownload) {
      setLastDownload((prev) =>
        prev?.id === state.lastDownload?.id ? prev : (state.lastDownload ?? null),
      );
    }
    const cur = optsRef.current;
    if (cur.isClosingAll()) {
      if (!state.running || state.tabs.length === 0) {
        cur.onClearClosingState();
        cur.closingIdsRef.current.clear();
      }
      applyActiveSurface(state.activeSurface, 'ws');
      return;
    }
    const hadTabs = cur.apiTabsRef.current.length > 0;
    const reconciled = reconcileHostBrowserTabs(
      state.tabs,
      cur.closingIdsRef.current,
      cur.activeTabIdRef.current,
      state.activeTabId,
      cur.lastServerActiveTabIdRef.current,
      cur.userPickedTabRef.current,
    );
    cur.lastServerActiveTabIdRef.current = reconciled.nextLastServerActiveTabId;
    cur.onTabsSynced(
      reconciled.tabs,
      reconciled.activeTabId,
      !hadTabs && reconciled.tabs.length > 0,
    );
    applyActiveSurface(state.activeSurface, 'ws');
  };
  handleStateChangeRef.current = handleStateChange;

  const handleAgentCursor = (msg: HostBrowserCursorMessage) => {
    setCursor(msg);
    if (cursorTimerRef.current !== null) {
      window.clearTimeout(cursorTimerRef.current);
    }
    cursorTimerRef.current = window.setTimeout(() => {
      cursorTimerRef.current = null;
      setCursor(null);
    }, 2200);
  };

  return {
    isHostBrowserMode,
    isHostBrowserModeRef,
    unavailableReason,
    unavailableReasonRef,
    viewport,
    lastDownload,
    activeSurface,
    activeSurfaceRef,
    cursor,
    markHostBrowserMode,
    refreshStatus: () => refreshStatusRef.current(),
    handleStateChange,
    handleAgentCursor,
  };
}

function normalizeWheelDelta(delta: number, deltaMode: number, pageExtent: number): number {
  if (!Number.isFinite(delta)) return 0;
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * Math.max(200, pageExtent);
  return delta;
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

  const [connectionState, setConnectionState] = useState<
    'connecting' | 'connected' | 'reconnecting'
  >('connecting');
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
  const [serverViewport, setServerViewport] = useState<HostBrowserViewportSize | null>(
    remoteViewport,
  );
  const [lastFrameSize, setLastFrameSize] = useState<ViewportSizeLike | null>(null);
  const [lastBitmapSize, setLastBitmapSize] = useState<ViewportSizeLike | null>(null);

  const serverViewportRef = useRef<HostBrowserViewportSize | null>(remoteViewport);
  const lastSentResizeRef = useRef<HostBrowserViewportSize | null>(null);
  const lastSentResizeSigRef = useRef<string>('');
  const lastFrameSizeRef = useRef<ViewportSizeLike | null>(null);
  const lastBitmapSizeRef = useRef<ViewportSizeLike | null>(null);
  const hasDesktopViewerRef = useRef<boolean | undefined>(undefined);

  // Sync external remoteViewport updates (from /api/browser/status or parent)
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally keyed to specific property rather than full object identity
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
  // when returning to read-only, cleanly abort any active IME sink focus/composition state.
  useEffect(() => {
    if (interactive) {
      sendCurrentViewportResizeRef.current(true);
      return;
    }
    const imeInput = imeInputRef.current;
    imeControllerRef.current?.reset(imeInput);
    if (imeInput && typeof document !== 'undefined' && document.activeElement === imeInput) {
      imeInput.blur();
    }
    sendCurrentViewportResizeRef.current(false);
  }, [interactive]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
  useEffect(() => {
    sendCurrentViewportResizeRef.current(true);
  }, [preserveDesktopLayout]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional trigger dependencies to re-run hook when these values change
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: omitted render-scope helpers/refs are intentionally excluded from hook dependencies
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const onWheel = (ev: WheelEvent) => {
      if (!interactiveRef.current) return;
      ev.preventDefault();
      ev.stopPropagation();
      const vp = getLogicalViewport();
      const pt = mapClientPointToViewport(
        ev.clientX,
        ev.clientY,
        canvas.getBoundingClientRect(),
        vp,
      );
      const deltaX = normalizeWheelDelta(ev.deltaX, ev.deltaMode, vp.width);
      const deltaY = normalizeWheelDelta(ev.deltaY, ev.deltaMode, vp.height);
      sendMessage({
        type: 'wheel',
        x: pt.x,
        y: pt.y,
        deltaX,
        deltaY,
        modifiers: computeCdpModifiers(ev),
      });
    };

    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onWheel);
    };
  }, []);

  // Throttled mouseMoved + window drag tracking cleanup
  const moveRafRef = useRef<number | null>(null);
  const queuedMoveRef = useRef<HostBrowserMouseMessage | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const flushQueuedMove = () => {
    if (moveRafRef.current !== null) {
      window.cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = queuedMoveRef.current;
    queuedMoveRef.current = null;
    if (pending && interactiveRef.current) {
      sendMessage(pending);
    }
  };

  useEffect(() => {
    return () => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      queuedMoveRef.current = null;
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
    if (!interactiveRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const pt = mapClientPointToViewport(
      clientX,
      clientY,
      canvas.getBoundingClientRect(),
      getLogicalViewport(),
    );
    const heldButton = mapMouseButtonsMask(buttons);
    queuedMoveRef.current = {
      type: 'mouse',
      eventType: 'mouseMoved',
      x: pt.x,
      y: pt.y,
      ...(heldButton ? { button: heldButton } : {}),
      modifiers,
    };
    if (moveRafRef.current === null) {
      moveRafRef.current = window.requestAnimationFrame(() => {
        moveRafRef.current = null;
        const msg = queuedMoveRef.current;
        queuedMoveRef.current = null;
        if (msg && interactiveRef.current) {
          sendMessage(msg);
        }
      });
    }
  };

  const positionImeAnchor = (clientX: number, clientY: number) => {
    const imeInput = imeInputRef.current;
    const wrapper = wrapperRef.current;
    if (!imeInput || !wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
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
    positionImeAnchor(ev.clientX, ev.clientY);
    focusInputTarget();

    flushQueuedMove();
    const pt = mapClientPointToViewport(
      ev.clientX,
      ev.clientY,
      canvas.getBoundingClientRect(),
      getLogicalViewport(),
    );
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
      flushQueuedMove();
      const upPt = mapClientPointToViewport(
        up.clientX,
        up.clientY,
        canvasRef.current.getBoundingClientRect(),
        getLogicalViewport(),
      );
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
      flushQueuedMove();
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
    const pt = mapClientPointToViewport(
      ev.clientX,
      ev.clientY,
      canvas.getBoundingClientRect(),
      getLogicalViewport(),
    );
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
