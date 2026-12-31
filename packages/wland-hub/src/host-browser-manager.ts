import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, rmSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import WebSocket, { type RawData } from 'ws';
import type { CftInstallerLike, CftInstallSnapshot } from './cft-installer.js';
import type { OffscreenPageVerificationResult } from './deliverable-quality-gate.js';
import type { HostEgressProxy } from './egress-proxy.js';
import { isNonPublicHostname } from './network-blocklist.js';
import { redactSecretText } from './redaction.js';
import { shouldDropIgnoredRawCdpEventFrame } from './host-browser-cdp-filter.js';
import {
  assertEpochFence,
  composeEpochSignal,
  createStaleAbortError,
  executeFencedCdpBatch,
  executeFencedCdpCommand,
  isStaleEpochError,
  raceWithEpochFence,
  resolveAgentEpochFence,
  resolveFencedScriptKeySpec,
  sleepWithEpochFence,
  type EpochFenceContext,
  type EpochFenceProvider,
  type FencedCdpDispatchRuntime,
} from './host-browser-epoch-fence.js';
import {
  HostBrowserDiagnosticsStore,
  type HostBrowserConsoleQuery,
  type HostBrowserConsoleResult,
  type HostBrowserDialogPolicy,
  type HostBrowserDialogQuery,
  type HostBrowserDialogResult,
  type HostBrowserNetworkQuery,
  type HostBrowserNetworkResult,
} from './host-browser-diagnostics.js';
import {
  detectHostBrowser,
  launchHostBrowser,
  reapOrphanedHostBrowser,
  type HostBrowserBinary,
  type HostBrowserKind,
  type LaunchedHostBrowser,
} from './host-browser-launcher.js';

export type {
  HostBrowserConsoleQuery,
  HostBrowserConsoleResult,
  HostBrowserDialogPolicy,
  HostBrowserDialogQuery,
  HostBrowserDialogResult,
  HostBrowserNetworkQuery,
  HostBrowserNetworkResult,
};
import { isPathEqualOrInside, normalizeComparablePath, realpathCanonical } from './platform.js';
import {
  HOST_BROWSER_FRAME_CODEC_JPEG,
  HOST_BROWSER_FRAME_HEADER_BYTES,
  HOST_BROWSER_FRAME_MAGIC,
  clampViewportDimension,
  decodeScreencastFrameBuffer,
  inspectRawScreencastFrame,
  parseJpegDimensions,
  writeHostBrowserFrameHeader,
  type DecodedScreencastPacket,
  type RawScreencastPrecheck,
} from './screencast-frame.js';
import {
  copyToTransferableBuffer,
  createSingletonWorkerPool,
  type SingletonWorkerPool,
  type WorkerReplyBase,
} from './singleton-worker-pool.js';
import type {
  CdpBatchCommand,
  CdpBatchResult,
  CdpCallOptions,
  CdpCommandResult,
  CdpTarget,
} from './vm-driver.js';

export {
  HOST_BROWSER_FRAME_CODEC_JPEG,
  HOST_BROWSER_FRAME_HEADER_BYTES,
  HOST_BROWSER_FRAME_MAGIC,
  parseJpegDimensions,
};
/**
 * Idle auto-shutdown is disabled by default (0) so users never lose open tabs or
 * in-memory Session Cookies while Hi0's window is hidden (screencast frames already stop
 * 2s after hiding, so idle tabs consume ~0% CPU). Set `HI0_HOST_BROWSER_IDLE_MS` or
 * `options.idleShutdownMs` to opt into automatic idle process reaping.
 */
export const DEFAULT_HOST_BROWSER_IDLE_MS = 0;
/**
 * Empirically calibrated for crisp Retina UI text and numeric game boards (e.g. 2048):
 * lowering to ~82 introduces visible chroma/ringing blur on text and tiles, while q=95
 * adds negligible latency over local 127.0.0.1 loopback.
 */
export const DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY = 95;
const SCREENCAST_RESTART_DEBOUNCE_MS = 100;
const MAX_IN_FLIGHT_SCREENCAST_DECODES = 2;
const STOP_CDP_TEARDOWN_BUDGET_MS = 150;

interface ScreencastWorkerReply extends WorkerReplyBase {
  empty?: boolean;
  packetBuffer?: ArrayBuffer;
  packetLength?: number;
  width?: number;
  height?: number;
  seq?: number;
  aspectDrift?: boolean;
}

type ScreencastDecodeOutcome = DecodedScreencastPacket | { empty: true };

export interface NormalizedUserAgentOverride {
  userAgent: string;
  userAgentMetadata: {
    brands: Array<{ brand: string; version: string }>;
    fullVersionList: Array<{ brand: string; version: string }>;
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    model: string;
    mobile: boolean;
    bitness: string;
  };
}

/**
 * Strip Chrome's `HeadlessChrome/` marker from `--headless=new` User-Agent strings so
 * normal user logins (SSO, enterprise portals) via Human Takeover are not rejected as
 * non-interactive bots. Returns `null` if no rewrite is needed.
 */
export function normalizeHeadlessUserAgent(userAgent: string): string | null {
  if (typeof userAgent !== 'string' || !userAgent.includes('HeadlessChrome/')) {
    return null;
  }
  const normalized = userAgent.replace(/HeadlessChrome\//g, 'Chrome/');
  return normalized !== userAgent ? normalized : null;
}

/**
 * Build a complete `Emulation.setUserAgentOverride` payload that preserves accurate
 * UA Client Hints (`Sec-CH-UA`, `Sec-CH-UA-Platform`, `navigator.userAgentData`).
 * Calling `Emulation.setUserAgentOverride` with only `userAgent` wipes Chromium's
 * Client Hints to empty arrays and omits `Sec-CH-UA*` headers.
 */
export function buildNormalizedUserAgentOverride(options: {
  userAgent: string;
  product?: string;
  browserKind?: HostBrowserKind;
  platform?: NodeJS.Platform;
  arch?: string;
}): NormalizedUserAgentOverride | null {
  const normalized = normalizeHeadlessUserAgent(options.userAgent);
  if (!normalized) return null;

  const productVer =
    typeof options.product === 'string'
      ? options.product.match(/\/(\d+(?:\.\d+)*)/)?.[1]
      : undefined;
  const uaVer = normalized.match(/Chrome\/(\d+(?:\.\d+)*)/)?.[1];
  const fullVersion = productVer || uaVer || '134.0.0.0';
  const major = fullVersion.split('.')[0] || '134';

  const vendorBrand =
    options.browserKind === 'edge'
      ? 'Microsoft Edge'
      : options.browserKind === 'brave'
        ? 'Brave'
        : options.browserKind === 'chrome' || options.browserKind === 'cft'
          ? 'Google Chrome'
          : null;

  const brands: Array<{ brand: string; version: string }> = [
    { brand: 'Chromium', version: major },
    ...(vendorBrand ? [{ brand: vendorBrand, version: major }] : []),
    { brand: 'Not_A Brand', version: '24' },
  ];
  const fullVersionList: Array<{ brand: string; version: string }> = [
    { brand: 'Chromium', version: fullVersion },
    ...(vendorBrand ? [{ brand: vendorBrand, version: fullVersion }] : []),
    { brand: 'Not_A Brand', version: '24.0.0.0' },
  ];

  const plat = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformName =
    plat === 'darwin' ? 'macOS' : plat === 'win32' ? 'Windows' : 'Linux';
  const platformVersion =
    plat === 'darwin' ? '15.0.0' : plat === 'win32' ? '15.0.0' : '6.0.0';
  const architecture = arch === 'arm64' ? 'arm' : 'x86';
  const bitness = arch === 'ia32' ? '32' : '64';

  return {
    userAgent: normalized,
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion,
      platform: platformName,
      platformVersion,
      architecture,
      model: '',
      mobile: false,
      bitness,
    },
  };
}
const SCREENCAST_BACKPRESSURE_POLL_MS = 35;
const SCREENCAST_BACKPRESSURE_MAX_HOLD_MS = 500;

export const HOST_BROWSER_BLOCKED_FETCH_PATTERNS: ReadonlyArray<{ urlPattern: string }> = [
  { urlPattern: 'file://*' },
  { urlPattern: 'chrome://*' },
  { urlPattern: 'chrome-untrusted://*' },
  { urlPattern: 'chrome-extension://*' },
  { urlPattern: 'edge://*' },
  { urlPattern: 'edge-untrusted://*' },
  { urlPattern: 'brave://*' },
  { urlPattern: 'arc://*' },
  { urlPattern: 'devtools://*' },
  { urlPattern: 'view-source:*' },
];

const BLOCKED_EXTERNAL_CDP_METHODS = new Set([
  'Fetch.disable',
  'Fetch.enable',
  'Browser.setDownloadBehavior',
  'Page.setDownloadBehavior',
  'Target.createBrowserContext',
  'Target.setAutoAttach',
  'Target.exposeDevToolsProtocol',
  'DOM.setFileInputFiles',
  'Page.setInterceptFileChooserDialog',
]);

const FORBIDDEN_INTERNAL_TARGET_PREFIXES = [
  'chrome://',
  'chrome-untrusted://',
  'chrome-extension://',
  'edge://',
  'edge-untrusted://',
  'brave://',
  'arc://',
  'devtools://',
  'file://',
  'view-source:',
] as const;

export function isForbiddenHostBrowserTargetUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const lower = rawUrl.trim().toLowerCase();
  if (!lower || lower.startsWith('chrome-error://')) return false;
  return FORBIDDEN_INTERNAL_TARGET_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export interface HostBrowserNavigationUrlOptions {
  /**
   * Optional narrow allowlist callback permitting a specific loopback URL
   * (e.g. Hub's per-boot tokenized read-only `/api/space-preview/<token>/...` route)
   * while keeping all other loopback/local SSRF targets strictly rejected.
   */
  isAllowedLoopbackUrl?: (url: URL) => boolean;
}

/**
 * Central security guard for external CDP commands dispatched to HostBrowserManager.
 * - Rejects tampering with the Fetch security fence (`Fetch.disable` / `Fetch.enable`)
 *   and download sandbox (`Browser.setDownloadBehavior` / `Page.setDownloadBehavior`).
 * - Enforces `validateHostBrowserNavigationUrl` on `Page.navigate` and `Target.createTarget`
 *   so internal WebUI schemes (`chrome://`, `chrome-untrusted://`, etc.) that bypass
 *   Chromium's `Fetch.enable` cannot be opened via CDP.
 */
export function validateHostBrowserCdpCommand(
  method: string,
  params?: Record<string, unknown>,
  options?: HostBrowserNavigationUrlOptions,
): { ok: true } | { ok: false; error: string } {
  const cleanMethod = typeof method === 'string' ? method.trim() : '';
  if (!cleanMethod) {
    return { ok: false, error: 'CDP method must not be empty' };
  }
  if (BLOCKED_EXTERNAL_CDP_METHODS.has(cleanMethod) || cleanMethod.startsWith('Browser.')) {
    return {
      ok: false,
      error: `CDP method ${cleanMethod} is blocked by Host GPU Browser security policy`,
    };
  }
  if (cleanMethod === 'Page.navigate') {
    const rawUrl = params?.url;
    if (typeof rawUrl !== 'string') {
      return { ok: false, error: 'Page.navigate requires a string url' };
    }
    const checked = validateHostBrowserNavigationUrl(rawUrl, options);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
  } else if (cleanMethod === 'Target.createTarget') {
    const rawUrl = params?.url;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return {
        ok: false,
        error: 'Target.createTarget requires a non-empty string url (http:, https:, or about:blank)',
      };
    }
    const checked = validateHostBrowserNavigationUrl(rawUrl, options);
    if (!checked.ok) {
      return { ok: false, error: checked.error };
    }
  }
  return { ok: true };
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
  jpegBuf: Buffer | Uint8Array,
): Buffer {
  const body = Buffer.isBuffer(jpegBuf)
    ? jpegBuf
    : Buffer.from(jpegBuf.buffer, jpegBuf.byteOffset, jpegBuf.byteLength);
  const out = Buffer.allocUnsafe(HOST_BROWSER_FRAME_HEADER_BYTES + body.length);
  writeHostBrowserFrameHeader(out, width, height, seq);
  body.copy(out, HOST_BROWSER_FRAME_HEADER_BYTES);
  return out;
}

export interface DecodedHostBrowserFrame {
  magic: number;
  codec: number;
  width: number;
  height: number;
  seq: number;
  jpeg: Buffer;
}

/**
 * Map standard primary-modifier editing shortcuts (`Meta`/`Control` + `a/c/v/x/z/y`,
 * without `Alt`) to Chromium Blink editor command names for CDP `Input.dispatchKeyEvent`.
 * Headless Chromium on macOS does not trigger native clipboard/selection/undo commands
 * from synthetic `Meta+v` / `Control+c` keyDown events unless `commands` is supplied.
 */
export function resolveCdpEditCommands(
  key: string | undefined,
  modifiers: number,
): string[] | undefined {
  if (!key || typeof modifiers !== 'number') return undefined;
  const hasPrimaryMod = (modifiers & (2 | 4)) !== 0; // Control (2) or Meta (4)
  const hasAlt = (modifiers & 1) !== 0;
  if (!hasPrimaryMod || hasAlt) return undefined;
  const hasShift = (modifiers & 8) !== 0;
  const low = key.toLowerCase();
  if (low === 'v') {
    return [hasShift ? 'PasteAndMatchStyle' : 'Paste'];
  }
  if (low === 'z') {
    return [hasShift ? 'Redo' : 'Undo'];
  }
  if (hasShift) return undefined;
  if (low === 'c') return ['Copy'];
  if (low === 'x') return ['Cut'];
  if (low === 'a') return ['SelectAll'];
  if (low === 'y' && (modifiers & 2) !== 0) return ['Redo'];
  return undefined;
}

export function decodeHostBrowserFrame(packet: Buffer | Uint8Array): DecodedHostBrowserFrame | null {
  const buf = Buffer.isBuffer(packet)
    ? packet
    : Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
  if (buf.length < HOST_BROWSER_FRAME_HEADER_BYTES) return null;
  const magic = buf[0]!;
  const codec = buf[1]!;
  if (magic !== HOST_BROWSER_FRAME_MAGIC || codec !== HOST_BROWSER_FRAME_CODEC_JPEG) {
    return null;
  }
  const width = buf.readUInt16BE(2);
  const height = buf.readUInt16BE(4);
  const seq = buf.readUInt32BE(6);
  const jpeg = buf.subarray(HOST_BROWSER_FRAME_HEADER_BYTES);
  return { magic, codec, width, height, seq, jpeg };
}

/**
 * Strict top-level navigation URL guard for the Host GPU Browser.
 * Allows ONLY public `http:`, `https:`, exact `about:blank`, and explicitly
 * allowlisted loopback preview URLs (when `options.isAllowedLoopbackUrl` returns true).
 * Rejects `file:`, `chrome:`, `chrome-extension:`, `devtools:`, `view-source:`,
 * `javascript:`, `data:`, `blob:`, `vbscript:`, arbitrary loopback/local SSRF targets,
 * control chars, and userinfo spoofing.
 */
export function validateHostBrowserNavigationUrl(
  rawUrl: string,
  options?: HostBrowserNavigationUrlOptions,
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'URL must be a string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'URL must not be empty' };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'URL contains forbidden control characters' };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'about:blank') {
    return { ok: true, url: 'about:blank' };
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
    const scheme = schemeMatch ? `${schemeMatch[1]!.toLowerCase()}:` : 'relative/unknown';
    return {
      ok: false,
      error: `Disallowed URL scheme (${scheme}): only http:, https:, and about:blank are permitted`,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Malformed URL: ${trimmed}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Disallowed URL protocol (${parsed.protocol}): only http:, https:, and about:blank are permitted`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL hostname must not be empty' };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'URLs with embedded credentials (userinfo) are not permitted' };
  }
  if (isNonPublicHostname(parsed.hostname)) {
    // Reject obfuscated integer/hex/octal/short IPv4 host forms (e.g. 2130706433, 0x7f000001, 127.1)
    // and RFC1918/private/local hosts before consulting the narrow loopback preview / container dev-port allowlist.
    const isExplicitLoopbackOrDevPort =
      /^http:\/\/127\.0\.0\.1:\d+\//i.test(trimmed) ||
      /^http:\/\/[a-z2-7]{26}\.a\.localhost:\d+\//i.test(trimmed) ||
      /^http:\/\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.(?:devport|hi0)\.localhost:\d+(?:\/|$)/i.test(trimmed);
    if (!isExplicitLoopbackOrDevPort || !options?.isAllowedLoopbackUrl?.(parsed)) {
      return {
        ok: false,
        error: `Direct navigation to local/private host (${parsed.hostname}) is blocked by Host GPU Browser security policy`,
      };
    }
    // Reject raw traversal tokens even if `new URL()` normalized them away
    const pathPortion = trimmed.slice(trimmed.indexOf('://') + 3);
    const slashIdx = pathPortion.indexOf('/');
    const rawPath = (slashIdx >= 0 ? pathPortion.slice(slashIdx) : '/').split(/[?#]/, 1)[0] ?? '';
    if (/(?:^|\/)\.\.(?:\/|$)|%2e|%2f|%5c|\\/i.test(rawPath)) {
      return {
        ok: false,
        error: 'Loopback preview URL contains forbidden path traversal sequence',
      };
    }
  }
  return { ok: true, url: parsed.toString() };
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
  /** Owning Hi0 Virtual Desktop session ID (`null`/omitted for shared or unassigned tabs). */
  ownerSessionId?: string | null;
  /** Owning external MCP agent client ID (e.g. `claude-code`, `codex`) when opened by an external agent. */
  ownerClient?: string | null;
}

export interface HostBrowserTabOwnerOptions {
  ownerSessionId?: string | null;
  ownerClient?: string | null;
}

export interface HostBrowserCdpCallOptions extends CdpCallOptions, HostBrowserTabOwnerOptions {}

export interface HostBrowserDownloadNotice {
  id: string;
  filename: string;
  completedAt: number;
}

export type HostBrowserHistoryAction = 'back' | 'forward' | 'reload' | 'stop';

export interface HostBrowserContextInfo {
  ok: boolean;
  linkUrl?: string;
  selectionText?: string;
  isEditable?: boolean;
  error?: string;
}

export interface HostBrowserViewport {
  width: number;
  height: number;
  dpr: number;
}

export type HostBrowserActiveSurface = 'host-browser' | 'wayland' | null;

export type HostBrowserUnavailableReason =
  | 'no_host_browser'
  | 'disabled'
  | 'launch_failed';

export interface HostBrowserStatus {
  ok: true;
  backend: 'host-cdp';
  available: boolean;
  unavailableReason?: HostBrowserUnavailableReason;
  running: boolean;
  /** True while a live CDP screencast is actively attached and streaming to >= 1 viewer. */
  screencastActive?: boolean;
  activeTabId: string | null;
  tabCount: number;
  viewport: HostBrowserViewport;
  lastDownload?: HostBrowserDownloadNotice | null;
  activeSurface?: HostBrowserActiveSurface;
  binary: { name: string; kind: HostBrowserKind; path: string; source?: HostBrowserBinary['source'] } | null;
  cft?: CftInstallSnapshot;
  pid: number | null;
  debugPort: number | null;
}

export interface HostBrowserTabsResponse {
  ok: boolean;
  backend: 'host-cdp';
  activeTabId: string | null;
  tabs: HostBrowserTabItem[];
  tab?: HostBrowserTabItem;
  errorCode?: 'STALE_EPOCH';
  error?: string;
}

export interface HostBrowserNavigateResult {
  ok: boolean;
  backend: 'host-cdp';
  tabId: string;
  url?: string;
  frameId?: string;
  errorText?: string;
  errorCode?: 'STALE_EPOCH';
  error?: string;
}

export interface HostBrowserHistoryResult {
  ok: boolean;
  backend: 'host-cdp';
  action: HostBrowserHistoryAction;
  noop?: boolean;
  errorCode?: 'STALE_EPOCH';
  error?: string;
}

export interface HostBrowserScreenshotResult {
  ok: boolean;
  targetId: string | null;
  format: 'png' | 'jpeg';
  data?: string;
  buffer?: Buffer;
  width: number;
  height: number;
  error?: string;
}

export interface HostBrowserFrameEvent {
  targetId: string;
  width: number;
  height: number;
  seq: number;
  jpeg: Buffer;
  /** Pre-encoded binary packet matching /ws/host-browser wire contract. */
  packet: Buffer;
  timestamp: number;
}

export interface HostBrowserStateEvent {
  type: 'state';
  backend: 'host-cdp';
  running: boolean;
  tabs: HostBrowserTabItem[];
  activeTabId: string | null;
  viewport: HostBrowserViewport;
  lastDownload?: HostBrowserDownloadNotice | null;
  activeSurface?: HostBrowserActiveSurface;
  hasDesktopViewer?: boolean;
}

export interface HostBrowserNavigationEvent {
  type: 'navigation';
  /** Target ID whose execution context/frame was invalidated, or omitted when all targets were invalidated (e.g. browser stop/restart). */
  targetId?: string;
  reason:
    | 'frame-navigated'
    | 'navigate'
    | 'target-destroyed'
    | 'execution-contexts-cleared'
    | 'browser-stopped';
  frameId?: string;
  url?: string;
}

export type HostBrowserMouseButton = 'none' | 'left' | 'middle' | 'right' | 'back' | 'forward';

export interface HostBrowserPageSnapshot {
  ok: boolean;
  targetId: string | null;
  url?: string;
  title?: string;
  readyState?: string;
  viewport?: { width: number; height: number };
  hasPasswordField?: boolean;
  localStorage?: Record<string, string>;
  visibleButtons?: Array<{ label: string; tag: string; x: number; y: number }>;
  canvases?: Array<{ width: number; height: number; x: number; y: number }>;
  domSummary?: {
    topClasses: string[];
    dataAttributes?: string[];
    shadowRootCount?: number;
    repeatingGroups?: Array<{
      selector: string;
      count: number;
      samples: Array<{
        cls?: string;
        data?: Record<string, string>;
        style?: string;
        text?: string;
        rect: { x: number; y: number; w: number; h: number };
      }>;
    }>;
    sampleElements?: Array<{
      tag: string;
      cls?: string;
      data?: Record<string, string>;
      text?: string;
      rect: { x: number; y: number; w: number; h: number };
    }>;
    customWindowKeys?: string[];
    elementCounts: Record<string, number>;
    activeTag?: string;
  };
  textSample?: string;
  error?: string;
}

export interface HostBrowserScriptOptions {
  /** Async JavaScript body executed inside the active tab's V8 sandbox with `hi0` trusted input helpers. */
  code: string;
  targetId?: string;
  timeoutMs?: number;
  maxInputs?: number;
  expectedEpoch?: number;
  signal?: AbortSignal;
  /** Checked before every trusted input action; returning false immediately aborts input (e.g. HUMAN_IN_CONTROL). */
  canDispatchInput?: () => boolean;
  /** Optional callback for live log lines emitted via `hi0.log(...)`. */
  onLog?: (message: string) => void;
}

export interface HostBrowserScriptResult {
  ok: boolean;
  targetId: string | null;
  url?: string;
  title?: string;
  value?: unknown;
  logs: string[];
  inputCount: number;
  elapsedMs: number;
  aborted?: boolean;
  errorCode?: 'STALE_EPOCH';
  error?: string;
}

export type HostBrowserInputEvent =
  | {
      type: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
      x: number;
      y: number;
      button?: HostBrowserMouseButton;
      buttons?: number;
      clickCount?: number;
      modifiers?: number;
    }
  | {
      type: 'mouse';
      eventType: 'mouseMoved' | 'mousePressed' | 'mouseReleased';
      x: number;
      y: number;
      button?: HostBrowserMouseButton;
      buttons?: number;
      clickCount?: number;
      modifiers?: number;
    }
  | {
      type: 'mouseWheel';
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      modifiers?: number;
    }
  | {
      type: 'wheel';
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      modifiers?: number;
    }
  | {
      type: 'keyDown' | 'keyUp' | 'char';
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
  | {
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
    };

/**
 * Resolve and validate a Host GPU Browser `downloadsDir` against `spaceDir` (defaulting to
 * `dirname(downloadsDir)` if omitted):
 * - Rejects any lexical traversal outside `spaceDir`.
 * - Rejects `spaceDir` itself if it is a symlink or non-directory.
 * - Walks every path component from `realpathSync(spaceDir)` down to `downloadsDir` using
 *   `lstatSync`, rejecting any symlink (existing or dangling) or non-directory.
 * - Verifies `realpathSync(downloadsDir)` stays inside `realpathSync(spaceDir)`.
 */
export function resolveSafeHostBrowserDownloadsDir(
  downloadsDir: string,
  spaceDir?: string,
  options?: { platform?: NodeJS.Platform; createMissing?: boolean },
): { ok: true; path: string; spaceRealPath: string } | { ok: false; reason: string } {
  const rawDownloads = typeof downloadsDir === 'string' ? downloadsDir.trim() : '';
  if (!rawDownloads) {
    return { ok: false, reason: 'downloadsDir must not be empty' };
  }
  const targetPlatform = options?.platform ?? process.platform;
  const createMissing = options?.createMissing ?? true;
  const resolvedDownloads = resolve(rawDownloads);
  const rawSpace = typeof spaceDir === 'string' && spaceDir.trim() ? spaceDir.trim() : '';
  const resolvedSpace = rawSpace ? resolve(rawSpace) : dirname(resolvedDownloads);

  if (!isPathEqualOrInside(resolvedDownloads, resolvedSpace, targetPlatform)) {
    return {
      ok: false,
      reason: `downloadsDir (${resolvedDownloads}) escapes spaceDir (${resolvedSpace})`,
    };
  }

  let spaceStat: Stats | null = null;
  try {
    spaceStat = lstatSync(resolvedSpace);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return { ok: false, reason: `Cannot inspect spaceDir (${resolvedSpace})` };
    }
  }
  if (spaceStat !== null) {
    if (spaceStat.isSymbolicLink()) {
      return { ok: false, reason: `spaceDir must not be a symlink (${resolvedSpace})` };
    }
    if (!spaceStat.isDirectory()) {
      return { ok: false, reason: `spaceDir is not a directory (${resolvedSpace})` };
    }
  } else {
    if (!createMissing) {
      return { ok: false, reason: `spaceDir does not exist (${resolvedSpace})` };
    }
    try {
      mkdirSync(resolvedSpace, { recursive: true });
    } catch {
      return { ok: false, reason: `Failed to create spaceDir (${resolvedSpace})` };
    }
    try {
      const createdSpaceStat = lstatSync(resolvedSpace);
      if (createdSpaceStat.isSymbolicLink() || !createdSpaceStat.isDirectory()) {
        return { ok: false, reason: `spaceDir is a symlink or non-directory (${resolvedSpace})` };
      }
    } catch {
      return { ok: false, reason: `Failed to verify spaceDir (${resolvedSpace})` };
    }
  }

  let realSpace: string;
  try {
    realSpace = realpathCanonical(resolvedSpace);
  } catch {
    return { ok: false, reason: `Failed to resolve realpath of spaceDir (${resolvedSpace})` };
  }

  const rel = relative(resolvedSpace, resolvedDownloads);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return {
      ok: false,
      reason: `downloadsDir (${resolvedDownloads}) escapes spaceDir (${resolvedSpace})`,
    };
  }

  const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
  let cur = realSpace;
  for (const part of parts) {
    if (part === '.' || part === '..') {
      return { ok: false, reason: 'downloadsDir contains disallowed traversal segment' };
    }
    const next = join(cur, part);
    let st: Stats | null = null;
    try {
      st = lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return { ok: false, reason: `Cannot inspect downloadsDir component (${next})` };
      }
    }
    if (st !== null) {
      if (st.isSymbolicLink()) {
        return { ok: false, reason: `downloadsDir component is a symlink (${next})` };
      }
      if (!st.isDirectory()) {
        return { ok: false, reason: `downloadsDir component is not a directory (${next})` };
      }
    } else {
      if (!createMissing) {
        return { ok: false, reason: `downloadsDir component does not exist (${next})` };
      }
      try {
        mkdirSync(next);
      } catch (mkdirErr) {
        if ((mkdirErr as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          return { ok: false, reason: `Failed to create downloadsDir component (${next})` };
        }
      }
      let afterSt: Stats;
      try {
        afterSt = lstatSync(next);
      } catch {
        return { ok: false, reason: `Failed to verify downloadsDir component (${next})` };
      }
      if (afterSt.isSymbolicLink() || !afterSt.isDirectory()) {
        return { ok: false, reason: `downloadsDir component is a symlink or non-directory (${next})` };
      }
    }

    let realNext: string;
    try {
      realNext = realpathCanonical(next);
    } catch {
      return { ok: false, reason: `Failed to resolve realpath of downloadsDir component (${next})` };
    }
    if (!isPathEqualOrInside(realNext, realSpace, targetPlatform)) {
      return {
        ok: false,
        reason: `downloadsDir component (${realNext}) escapes spaceDir (${realSpace})`,
      };
    }
    cur = realNext;
  }

  // Final lstat + realpath confinement verification
  try {
    const finalStat = lstatSync(cur);
    if (finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
      return { ok: false, reason: `downloadsDir is a symlink or non-directory (${cur})` };
    }
    const finalReal = realpathCanonical(cur);
    if (!isPathEqualOrInside(finalReal, realSpace, targetPlatform)) {
      return {
        ok: false,
        reason: `downloadsDir (${finalReal}) escapes spaceDir (${realSpace})`,
      };
    }
    return { ok: true, path: finalReal, spaceRealPath: realSpace };
  } catch {
    return { ok: false, reason: `Failed final confinement verification on downloadsDir (${cur})` };
  }
}

export interface HostBrowserManagerOptions {
  /** Isolated per-space Chromium profile directory (never user's personal profile). */
  profileDir: string;
  /** Workspace downloads directory passed to Browser.setDownloadBehavior. */
  downloadsDir: string;
  /** Optional trusted Space root directory confining downloadsDir (defaults to dirname(downloadsDir)). */
  spaceDir?: string;
  /** Shared HostEgressProxy instance (preferred single source of truth). */
  egressProxy?: HostEgressProxy;
  /** Explicit loopback egress browser port (if not passing egressProxy). */
  egressBrowserPort?: number;
  /** Lazy provider for egress browser port. */
  getEgressBrowserPort?: () => Promise<number> | number;
  viewport?: { width?: number; height?: number; dpr?: number };
  binary?: HostBrowserBinary;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  commandTimeoutMs?: number;
  extraLaunchArgs?: readonly string[];
  /** Optional narrow allowlist predicate for controlled loopback Space HTML previews. */
  isAllowedLoopbackUrl?: (url: URL) => boolean;
  /** Optional provider returning a theme-aware New Tab URL on the dedicated preview origin. */
  defaultNewTabUrl?: () => string | null;
  /** Initial prefers-color-scheme synced to Host Browser sessions via CDP Emulation.setEmulatedMedia. */
  initialColorScheme?: 'light' | 'dark';
  /** Auto-shutdown headless browser after this many ms with no screencast subscribers and no CDP/tab/input activity (default 10 min; 0 disables). */
  idleShutdownMs?: number;
  /** Default JPEG quality for CDP Page.startScreencast (default 82). */
  screencastQuality?: number;
  /** Optional pinned Chrome for Testing installer used before falling back to system Chrome/Edge. */
  cftInstaller?: CftInstallerLike | null;
  launchImpl?: typeof launchHostBrowser;
  /** Optional WebSocket factory override for deterministic CDP connection lifecycle tests. */
  webSocketFactory?: (
    wsUrl: string,
    options: { handshakeTimeout: number; perMessageDeflate: boolean },
  ) => WebSocket;
  /** Optional worker factory override for deterministic screencast worker lifecycle tests. */
  screencastWorkerFactory?: (workerUrl: URL) => Worker;
  /** Optional InputArbiter epoch fence provider for agent CDP cancellation on human takeover. */
  epochFence?: EpochFenceProvider;
}

interface CdpTargetInfo {
  targetId: string;
  type: string;
  title?: string;
  url?: string;
  attached?: boolean;
}

interface PendingCdpRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

interface TrackedTab {
  targetId: string;
  title: string;
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  historyDirty: boolean;
  historyRevision?: number;
  loading?: boolean;
  mainFrameId?: string;
  loadingTimer?: ReturnType<typeof setTimeout>;
  snapshotSeq?: number;
  ownerSessionId?: string | null;
  ownerClient?: string | null;
}

function clampDpr(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return fallback;
  return Math.max(1, Math.min(3, Math.round(val * 100) / 100));
}

function buttonToButtonsBitmask(button: HostBrowserMouseButton): number {
  switch (button) {
    case 'left':
      return 1;
    case 'right':
      return 2;
    case 'middle':
      return 4;
    case 'back':
      return 8;
    case 'forward':
      return 16;
    default:
      return 0;
  }
}

function toAppId(targetId: string): string {
  return `host-browser:${targetId}`;
}

/**
 * Host GPU Browser engine managing a lazy-started, isolated headless-new Chromium
 * instance over browser-level CDP with hard security fences (egress-only routing,
 * Fetch.enable blocking local/internal schemes before execution, download sandboxing,
 * and file-chooser interception), real-time JPEG screencasting, and trusted input.
 */
export interface HostBrowserFrameSubscribeOptions {
  /** Optional backpressure predicate returning true while this consumer is backed up and should pause upstream CDP frame ACKs. */
  isBackpressured?: () => boolean;
}

export class HostBrowserManager {
  private profileDir: string;
  private downloadsDir: string;
  private spaceDir: string;
  private readonly egressProxy?: HostEgressProxy;
  private readonly explicitEgressPort?: number;
  private readonly getEgressBrowserPortFn?: () => Promise<number> | number;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitBinary?: HostBrowserBinary;
  private readonly startupTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly idleShutdownMs: number;
  private readonly screencastQuality: number;
  private readonly extraLaunchArgs?: readonly string[];
  private readonly isAllowedLoopbackUrl?: (url: URL) => boolean;
  private readonly defaultNewTabUrlFn?: () => string | null;
  private colorScheme: 'light' | 'dark' | null = null;
  private normalizedUaOverride: NormalizedUserAgentOverride | null = null;
  private lastLaunchFailed = false;
  private readonly cftInstaller: CftInstallerLike | null;
  private readonly launchImpl: typeof launchHostBrowser;
  private readonly webSocketFactory: (
    wsUrl: string,
    options: { handshakeTimeout: number; perMessageDeflate: boolean },
  ) => WebSocket;
  private readonly epochFence?: EpochFenceProvider;

  private viewport: HostBrowserViewport;
  private readonly pendingDownloads = new Map<string, string>();
  private lastDownload: HostBrowserDownloadNotice | null = null;
  private detectedBinary: HostBrowserBinary | null | undefined = undefined;
  private browser: LaunchedHostBrowser | null = null;
  private ws: WebSocket | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private disconnectCleanupPromise: Promise<void> | null = null;
  private lifecycleGeneration = 0;
  private pendingStopGraceMs: number | undefined = undefined;
  private profileSwitchQueue: Promise<void> = Promise.resolve();
  private nextCmdId = 1;
  private readonly pending = new Map<number, PendingCdpRequest>();

  private readonly tabs = new Map<string, TrackedTab>();
  private readonly targetToSession = new Map<string, string>();
  private readonly sessionToTarget = new Map<string, string>();
  private readonly sessionReady = new Map<string, Promise<void>>();
  private readonly tabViewportSig = new Map<string, string>();
  private readonly targetColorScheme = new Map<string, 'light' | 'dark'>();
  private graphicsCapabilitiesCache: { webglAvailable: boolean; webgpuAvailable: boolean } | null =
    null;
  private readonly tabSnapshots = new Map<
    string,
    { buffer: Buffer; updatedAt: number; url: string; seq: number; hash: string }
  >();
  private readonly tabSnapshotInFlight = new Map<
    string,
    Promise<{ buffer: Buffer; seq: number } | null>
  >();
  private readonly tabHistoryRefreshInFlight = new Map<string, Promise<void>>();
  private readonly tabSnapshotSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastTargetIdByOwner = new Map<string, string>();
  private viewerFocusOwner: string | null = null;
  private nextSnapshotSeq = 1;
  private activeTabId: string | null = null;

  private readonly frameSubscribers = new Map<
    (frame: HostBrowserFrameEvent) => void,
    HostBrowserFrameSubscribeOptions
  >();
  private readonly screencastFrameListeners = new Set<
    (info: { targetId: string; seq: number }) => void
  >();
  private readonly stateSubscribers = new Set<(state: HostBrowserStateEvent) => void>();
  private readonly navigationSubscribers = new Set<(event: HostBrowserNavigationEvent) => void>();
  private readonly neutralizingTargets = new Set<string>();
  private readonly closingTargets = new Set<string>();
  private readonly offscreenProbeTargets = new Set<string>();
  private readonly maxConcurrentOffscreenProbes = 3;
  private activeOffscreenProbes = 0;
  private readonly offscreenProbeQueue: Array<() => void> = [];
  private readonly offscreenLoadWaiters = new Map<
    string,
    {
      resolve: (outcome: 'load' | 'stopped' | 'destroyed' | 'disconnected' | 'timeout') => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly offscreenLoadedTargets = new Set<string>();
  private readonly offscreenProbeMainFrames = new Map<string, string>();
  private readonly diagnostics = new HostBrowserDiagnosticsStore();
  private screencastSessionId: string | null = null;
  private screencastTargetId: string | null = null;
  private screencastSyncInFlight: Promise<void> | null = null;
  private screencastSyncPending = false;
  private screencastForceRestartPending = false;
  private screencastRestartDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inputSendGate: Promise<void> = Promise.resolve();
  private readonly inputRecoveryInFlight = new Map<
    string,
    Promise<{ targetId: string; sessionId: string }>
  >();
  private lastScreencastSelfHealAt = 0;
  private screencastSelfHealState: { key: string; count: number } = { key: '', count: 0 };
  private lastViewportResizeAt = 0;
  private lastWindowBoundsSig = '';
  private readonly runtimeBindingHandlers = new Map<
    string,
    (payload: string, cdpSessionId?: string) => void
  >();
  private deferredAckTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredAck: { ackId: number; sessionId: string; startedAt: number } | null = null;
  private lastActivityAt = Date.now();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private frameSeq = 0;
  private readonly screencastWorkerPool: SingletonWorkerPool<ScreencastDecodeOutcome>;
  private screencastDecodeInFlight = 0;
  private screencastDecodeSeq = 0;
  private lastDeliveredDecodeSeq = 0;
  private screencastGeneration = 0;

  constructor(options: HostBrowserManagerOptions) {
    if (!options.profileDir || !options.profileDir.trim()) {
      throw new Error('HostBrowserManager requires a non-empty profileDir');
    }
    if (!options.downloadsDir || !options.downloadsDir.trim()) {
      throw new Error('HostBrowserManager requires a non-empty downloadsDir');
    }
    this.profileDir = resolve(options.profileDir.trim());
    this.downloadsDir = resolve(options.downloadsDir.trim());
    this.spaceDir = options.spaceDir?.trim()
      ? resolve(options.spaceDir.trim())
      : dirname(this.downloadsDir);
    this.egressProxy = options.egressProxy;
    this.explicitEgressPort = options.egressBrowserPort;
    this.getEgressBrowserPortFn = options.getEgressBrowserPort;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.explicitBinary = options.binary;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
    this.commandTimeoutMs = Math.max(1_000, Math.min(60_000, options.commandTimeoutMs ?? 15_000));
    if (typeof options.idleShutdownMs === 'number' && Number.isFinite(options.idleShutdownMs)) {
      this.idleShutdownMs = Math.max(0, Math.round(options.idleShutdownMs));
    } else {
      const envIdleRaw = this.env.HI0_HOST_BROWSER_IDLE_MS?.trim();
      const envIdle = envIdleRaw !== undefined && envIdleRaw !== '' ? Number(envIdleRaw) : Number.NaN;
      this.idleShutdownMs = Number.isFinite(envIdle)
        ? Math.max(0, Math.round(envIdle))
        : DEFAULT_HOST_BROWSER_IDLE_MS;
    }
    this.screencastQuality =
      typeof options.screencastQuality === 'number' && Number.isFinite(options.screencastQuality)
        ? Math.max(10, Math.min(100, Math.round(options.screencastQuality)))
        : DEFAULT_HOST_BROWSER_SCREENCAST_QUALITY;
    this.extraLaunchArgs = options.extraLaunchArgs;
    this.isAllowedLoopbackUrl = options.isAllowedLoopbackUrl;
    this.defaultNewTabUrlFn = options.defaultNewTabUrl;
    this.colorScheme = options.initialColorScheme ?? null;
    this.cftInstaller = options.cftInstaller ?? null;
    this.launchImpl = options.launchImpl ?? launchHostBrowser;
    this.epochFence = options.epochFence;
    this.webSocketFactory =
      options.webSocketFactory ?? ((wsUrl, wsOptions) => new WebSocket(wsUrl, wsOptions));
    this.viewport = {
      width: clampViewportDimension(options.viewport?.width ?? 1280, 100, 4096, 1280),
      height: clampViewportDimension(options.viewport?.height ?? 800, 100, 4096, 800),
      dpr: clampDpr(options.viewport?.dpr, 2),
    };
    this.screencastWorkerPool = createSingletonWorkerPool<
      ScreencastWorkerReply,
      ScreencastDecodeOutcome
    >({
      label: 'Screencast',
      scriptName: 'screencast-worker.js',
      createWorker:
        options.screencastWorkerFactory ?? ((workerUrl: URL) => new Worker(workerUrl, { execArgv: [] })),
      parseReply: (msg) => {
        if (msg.empty) {
          return { empty: true };
        }
        if (
          msg.packetBuffer instanceof ArrayBuffer &&
          typeof msg.packetLength === 'number' &&
          typeof msg.width === 'number' &&
          typeof msg.height === 'number' &&
          typeof msg.seq === 'number'
        ) {
          return {
            packetBuffer: msg.packetBuffer,
            packetLength: msg.packetLength,
            width: msg.width,
            height: msg.height,
            seq: msg.seq,
            aspectDrift: Boolean(msg.aspectDrift),
          };
        }
        return null;
      },
    });
  }

  private resolveBinary(): HostBrowserBinary | null {
    if (this.explicitBinary) return this.explicitBinary;
    if (
      this.cftInstaller &&
      !this.env.HI0_HOST_BROWSER_BIN?.trim() &&
      this.env.HI0_HOST_BROWSER_PREFER_SYSTEM !== '1'
    ) {
      const cftPath = this.cftInstaller.getInstalledBinaryPath();
      if (cftPath) {
        const snap = this.cftInstaller.getSnapshot();
        return {
          path: cftPath,
          name: `Chrome for Testing (${snap.version})`,
          kind: 'cft',
          source: 'cft',
        };
      }
    }
    if (this.detectedBinary === undefined) {
      this.detectedBinary = detectHostBrowser({ platform: this.platform, env: this.env });
    }
    return this.detectedBinary;
  }

  isAvailable(): boolean {
    if (this.resolveBinary() !== null) return true;
    return Boolean(this.cftInstaller && this.cftInstaller.getSnapshot().cftPlatform !== null);
  }

  isRunning(): boolean {
    return (
      this.browser !== null &&
      this.browser.isAlive() &&
      this.ws !== null &&
      this.ws.readyState === WebSocket.OPEN
    );
  }

  getProfileDir(): string {
    return this.profileDir;
  }

  getDownloadsDir(): string {
    return this.downloadsDir;
  }

  private currentViewportSig(): string {
    return `${this.viewport.width}x${this.viewport.height}@${this.viewport.dpr}`;
  }

  private setTabLoading(tab: TrackedTab, loading: boolean): boolean {
    const prev = Boolean(tab.loading);
    if (tab.loadingTimer) {
      clearTimeout(tab.loadingTimer);
      tab.loadingTimer = undefined;
    }
    tab.loading = loading;
    if (loading) {
      tab.loadingTimer = setTimeout(() => {
        tab.loadingTimer = undefined;
        if (tab.loading) {
          tab.loading = false;
          this.emitState();
        }
      }, 25_000);
      tab.loadingTimer.unref?.();
    }
    return prev !== loading;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.idleShutdownMs <= 0) return;
    if (!this.isRunning()) return;
    if (this.frameSubscribers.size > 0) return;

    const elapsed = Date.now() - this.lastActivityAt;
    const delay = Math.max(20, this.idleShutdownMs - elapsed);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.isRunning() || this.frameSubscribers.size > 0) return;
      const idleFor = Date.now() - this.lastActivityAt;
      if (idleFor >= this.idleShutdownMs) {
        void this.closeAll().catch(() => undefined);
      } else {
        this.scheduleIdleShutdown();
      }
    }, delay);
    this.idleTimer.unref?.();
  }

  private touchActivity(): void {
    this.lastActivityAt = Date.now();
    this.scheduleIdleShutdown();
  }

  private clearDeferredScreencastAck(): void {
    if (this.deferredAckTimer) {
      clearTimeout(this.deferredAckTimer);
      this.deferredAckTimer = null;
    }
    this.deferredAck = null;
  }

  /**
   * Switch the isolated Chromium profile directory (e.g. when switching active Spaces).
   * If `profileDir` changes, cleanly shuts down any running headless browser instance so
   * the next use launches in the new Space's isolated profile with zero Cookie/Tab leakage.
   */
  async switchProfileDir(
    profileDir: string,
    downloadsDir?: string,
    spaceDir?: string,
  ): Promise<void> {
    const nextRaw = typeof profileDir === 'string' ? profileDir.trim() : '';
    if (!nextRaw) {
      throw new Error('HostBrowserManager requires a non-empty profileDir');
    }
    const task = this.profileSwitchQueue.then(async () => {
      const nextResolved = resolve(nextRaw);
      const changed =
        normalizeComparablePath(nextResolved, this.platform) !==
        normalizeComparablePath(this.profileDir, this.platform);

      if (!changed) {
        if (typeof downloadsDir === 'string' && downloadsDir.trim()) {
          await this.setDownloadsDir(downloadsDir, spaceDir);
        }
        return;
      }

      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }
      if (this.browser || this.ws || this.stopPromise || this.disconnectCleanupPromise) {
        await this.stop();
      }

      this.profileDir = nextResolved;
      this.lastLaunchFailed = false;

      if (typeof downloadsDir === 'string' && downloadsDir.trim()) {
        this.downloadsDir = resolve(downloadsDir.trim());
        this.spaceDir = spaceDir?.trim()
          ? resolve(spaceDir.trim())
          : dirname(this.downloadsDir);
      } else if (typeof spaceDir === 'string' && spaceDir.trim()) {
        this.spaceDir = resolve(spaceDir.trim());
      }
    });
    this.profileSwitchQueue = task.catch(() => undefined);
    await task;
  }

  /**
   * Clear all persisted browsing data (cookies, login sessions, localStorage, cache)
   * for the active Space's isolated Host Browser profile. Stops any running browser
   * first and recreates an empty owner-only (`0700`) profile directory.
   */
  async clearBrowserData(): Promise<{ ok: boolean; error?: string }> {
    let result: { ok: boolean; error?: string } = { ok: true };
    const task = this.profileSwitchQueue.then(async () => {
      try {
        if (this.startPromise) {
          await this.startPromise.catch(() => undefined);
        }
        if (this.browser || this.ws || this.stopPromise || this.disconnectCleanupPromise) {
          await this.stop();
        }
        await reapOrphanedHostBrowser(this.profileDir, { platform: this.platform }).catch(
          () => undefined,
        );
        rmSync(this.profileDir, { recursive: true, force: true });
        mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
        if (this.platform !== 'win32') {
          try {
            chmodSync(this.profileDir, 0o700);
          } catch {
            // Best-effort owner-only permissions
          }
        }
        this.lastLaunchFailed = false;
        this.emitState();
      } catch (err) {
        result = { ok: false, error: (err as Error).message };
      }
    });
    this.profileSwitchQueue = task.catch(() => undefined);
    await task;
    return result;
  }

  private async applyDownloadBehavior(): Promise<{ allowed: boolean; reason?: string }> {
    const checked = resolveSafeHostBrowserDownloadsDir(this.downloadsDir, this.spaceDir, {
      platform: this.platform,
      createMissing: true,
    });
    if (!checked.ok) {
      await this.sendRaw('Browser.setDownloadBehavior', {
        behavior: 'deny',
        eventsEnabled: true,
      });
      return { allowed: false, reason: checked.reason };
    }
    await this.sendRaw('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: checked.path,
      eventsEnabled: true,
    });
    return { allowed: true };
  }

  async setDownloadsDir(dir: string, spaceDir?: string): Promise<void> {
    const nextDir = typeof dir === 'string' ? dir.trim() : '';
    if (!nextDir) {
      throw new Error('HostBrowserManager requires a non-empty downloadsDir');
    }
    this.downloadsDir = resolve(nextDir);
    this.spaceDir = spaceDir?.trim() ? resolve(spaceDir.trim()) : dirname(this.downloadsDir);
    if (!this.isRunning()) {
      return;
    }
    await this.applyDownloadBehavior();
  }

  async setColorScheme(theme: 'light' | 'dark'): Promise<void> {
    this.colorScheme = theme;
    if (!this.isRunning()) return;
    const sessions = Array.from(this.targetToSession.values());
    await Promise.allSettled(
      sessions.map((sid) =>
        this.sendRaw(
          'Emulation.setEmulatedMedia',
          { features: [{ name: 'prefers-color-scheme', value: theme }] },
          sid,
          5_000,
        ),
      ),
    );
  }

  getStatus(): HostBrowserStatus {
    const bin = this.resolveBinary();
    const cftSnap = this.cftInstaller ? this.cftInstaller.getSnapshot() : undefined;
    const canInstallCft = Boolean(cftSnap && cftSnap.cftPlatform !== null);
    const available = bin !== null || canInstallCft;
    const running = this.isRunning();
    const unavailableReason: HostBrowserUnavailableReason | undefined =
      !available
        ? 'no_host_browser'
        : this.lastLaunchFailed && !running
          ? 'launch_failed'
          : undefined;
    return {
      ok: true,
      backend: 'host-cdp',
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
      running,
      screencastActive:
        running && Boolean(this.screencastSessionId && this.frameSubscribers.size > 0),
      activeTabId: running ? this.activeTabId : null,
      tabCount: running ? this.tabs.size : 0,
      viewport: { ...this.viewport },
      lastDownload: this.lastDownload,
      binary: bin ? { name: bin.name, kind: bin.kind, path: bin.path, source: bin.source } : null,
      ...(cftSnap ? { cft: cftSnap } : {}),
      pid: running && this.browser ? this.browser.pid : null,
      debugPort: running && this.browser ? this.browser.debugPort : null,
    };
  }

  getActiveTabUrl(): string | null {
    if (!this.isRunning() || !this.activeTabId) return null;
    const tab = this.tabs.get(this.activeTabId);
    const url = typeof tab?.url === 'string' ? tab.url.trim() : '';
    return url || null;
  }

  private snapshotTabs(): HostBrowserTabItem[] {
    const out: HostBrowserTabItem[] = [];
    for (const tab of this.tabs.values()) {
      out.push({
        id: tab.targetId,
        appId: toAppId(tab.targetId),
        targetId: tab.targetId,
        title: tab.title,
        url: tab.url,
        canGoBack: tab.canGoBack,
        canGoForward: tab.canGoForward,
        loading: Boolean(tab.loading),
        ...(typeof tab.snapshotSeq === 'number' && tab.snapshotSeq > 0
          ? { snapshotSeq: tab.snapshotSeq }
          : {}),
        ...(tab.ownerSessionId ? { ownerSessionId: tab.ownerSessionId } : {}),
        ...(tab.ownerClient ? { ownerClient: tab.ownerClient } : {}),
      });
    }
    return out;
  }

  private resolveOwnerKey(owner?: HostBrowserTabOwnerOptions | null): string | null {
    const sid = typeof owner?.ownerSessionId === 'string' ? owner.ownerSessionId.trim() : '';
    if (sid) return `session:${sid}`;
    const client = typeof owner?.ownerClient === 'string' ? owner.ownerClient.trim() : '';
    if (client) return `client:${client}`;
    return null;
  }

  private matchesOwnerKey(tab: TrackedTab, ownerKey: string): boolean {
    if (ownerKey.startsWith('session:')) {
      return tab.ownerSessionId === ownerKey.slice('session:'.length);
    }
    if (ownerKey.startsWith('client:')) {
      return tab.ownerClient === ownerKey.slice('client:'.length);
    }
    return false;
  }

  private findLiveTabForOwnerKey(ownerKey: string): string | null {
    const remembered = this.lastTargetIdByOwner.get(ownerKey);
    if (remembered && this.tabs.has(remembered)) {
      return remembered;
    }
    for (const [tid, tab] of this.tabs.entries()) {
      if (this.matchesOwnerKey(tab, ownerKey)) {
        this.lastTargetIdByOwner.set(ownerKey, tid);
        return tid;
      }
    }
    return null;
  }

  getViewerFocusOwner(): string | null {
    return this.viewerFocusOwner;
  }

  setTabOwner(targetId: string, owner?: HostBrowserTabOwnerOptions | null): void {
    const tab = this.tabs.get(targetId);
    if (!tab) return;
    if (owner?.ownerSessionId !== undefined) {
      tab.ownerSessionId = owner.ownerSessionId?.trim() || null;
    }
    if (owner?.ownerClient !== undefined) {
      tab.ownerClient = owner.ownerClient?.trim() || null;
    }
    const key = this.resolveOwnerKey(tab);
    if (key) {
      this.lastTargetIdByOwner.set(key, targetId);
    }
  }

  /**
   * Synchronize which Virtual Desktop (`session:<id>`, `client:<id>`, `home`, or `null`)
   * the user is currently viewing. Background tasks owned by a different desktop will NOT
   * steal `activeTabId` / `Page.startScreencast`, while switching viewer focus smoothly
   * activates that desktop's live tab if one exists.
   */
  async setViewerFocusOwner(ownerKey: string | null): Promise<void> {
    const normalized = typeof ownerKey === 'string' && ownerKey.trim() ? ownerKey.trim() : null;
    this.viewerFocusOwner = normalized;
    if (!normalized || normalized === 'home' || !this.isRunning()) {
      return;
    }
    const ownedTabId = this.findLiveTabForOwnerKey(normalized);
    if (ownedTabId && ownedTabId !== this.activeTabId) {
      await this.activateTab(ownedTabId).catch(() => undefined);
    }
  }

  private hasActiveUiSubscribers(): boolean {
    return this.stateSubscribers.size > 0 || this.frameSubscribers.size > 0;
  }

  private clearTabSnapshotSettleTimer(targetId: string): void {
    const existing = this.tabSnapshotSettleTimers.get(targetId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.tabSnapshotSettleTimers.delete(targetId);
    }
  }

  private clearAllTabSnapshotSettleTimers(): void {
    for (const timer of this.tabSnapshotSettleTimers.values()) {
      clearTimeout(timer);
    }
    this.tabSnapshotSettleTimers.clear();
  }

  private scheduleBackgroundLoadSnapshot(targetId: string): void {
    if (!this.hasActiveUiSubscribers()) {
      this.clearTabSnapshotSettleTimer(targetId);
      return;
    }
    // Capture an initial thumbnail right away if none exists yet (maxAgeMs dedupes
    // back-to-back frameStoppedLoading + loadEventFired), then at most ONE 750ms
    // settle pass for background tabs (eliminating the redundant 3rd +2.2s readback).
    void this.getTabSnapshot(targetId, {
      forceRefresh: !this.tabSnapshots.has(targetId),
      maxAgeMs: 450,
    }).catch(() => undefined);

    if (targetId === this.screencastTargetId) return;
    this.clearTabSnapshotSettleTimer(targetId);
    const timer = setTimeout(() => {
      this.tabSnapshotSettleTimers.delete(targetId);
      if (
        !this.isRunning() ||
        !this.hasActiveUiSubscribers() ||
        targetId === this.screencastTargetId
      ) {
        return;
      }
      const cur = this.tabs.get(targetId);
      if (!cur || !cur.url || cur.url === 'about:blank') return;
      void this.getTabSnapshot(targetId, { forceRefresh: true }).catch(() => undefined);
    }, 750);
    timer.unref?.();
    this.tabSnapshotSettleTimers.set(targetId, timer);
  }

  private computeFastBufferHash(buf: Buffer): string {
    // Fast FNV-1a 64-bit sampled digest (<0.02ms even on 500KB JPEGs) for O(1) frame checkpoints.
    let h = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    const len = buf.length;
    h = ((h ^ BigInt(len)) * prime) & mask;
    const stride = len > 4096 ? Math.floor(len / 4096) : 1;
    for (let i = 0; i < len; i += stride) {
      h = ((h ^ BigInt(buf[i]!)) * prime) & mask;
    }
    return h.toString(16).padStart(16, '0');
  }

  private recordTabSnapshot(
    targetId: string,
    jpegBuf: Buffer,
    options?: { emitIfBackground?: boolean },
  ): { buffer: Buffer; seq: number } | null {
    const tab = this.tabs.get(targetId);
    if (!tab || !jpegBuf || jpegBuf.length === 0) return null;
    const prev = this.tabSnapshots.get(targetId);
    const urlChanged = !prev || prev.url !== tab.url;
    const seq = ++this.nextSnapshotSeq;
    const hash = this.computeFastBufferHash(jpegBuf);
    tab.snapshotSeq = seq;
    this.tabSnapshots.set(targetId, {
      buffer: jpegBuf,
      updatedAt: Date.now(),
      url: tab.url,
      seq,
      hash,
    });
    if (this.screencastFrameListeners.size > 0) {
      const info = { targetId, seq };
      for (const listener of this.screencastFrameListeners) {
        try {
          listener(info);
        } catch {
          // Isolate passive vision listeners
        }
      }
    }
    if (options?.emitIfBackground && (targetId !== this.activeTabId || urlChanged)) {
      this.emitState();
    } else if (urlChanged && prev === undefined) {
      this.emitState();
    }
    return { buffer: jpegBuf, seq };
  }

  /**
   * Non-invasive read of the latest live screencast JPEG already cached in RAM by
   * `handleScreencastFrame`. Allows 1 FPS live vision without calling `Page.captureScreenshot`
   * with `clip.scale` mid-screencast (which mutates Chromium's compositor metrics and causes
   * visible flicker / black-bar aspect-ratio jumps on connected viewers).
   */
  /**
   * Passive event-driven notification whenever a new tab snapshot / screencast frame
   * is recorded in RAM. Does NOT activate CDP screencast on its own.
   */
  onScreencastFrame(
    listener: (info: { targetId: string; seq: number }) => void,
  ): () => void {
    this.screencastFrameListeners.add(listener);
    return () => {
      this.screencastFrameListeners.delete(listener);
    };
  }

  getLatestScreencastJpeg(
    targetId?: string,
  ): {
    buffer: Buffer;
    updatedAt: number;
    live: boolean;
    capturedAt: number;
    targetId: string;
    seq: number;
    hash: string;
  } | null {
    if (!this.isRunning()) return null;
    const id = (targetId && targetId.trim()) || this.activeTabId || this.screencastTargetId || '';
    if (!id) return null;
    const tab = this.tabs.get(id);
    const cached = this.tabSnapshots.get(id);
    if (!cached || cached.buffer.length === 0) return null;
    if (tab && cached.url && tab.url && cached.url !== tab.url) return null;
    const isLiveForTab = Boolean(
      this.screencastSessionId &&
        this.screencastTargetId === id &&
        this.frameSubscribers.size > 0,
    );
    return {
      buffer: cached.buffer,
      // While CDP screencast is actively streaming this tab, Chromium only pushes frames on
      // pixel repaint, so the cached frame stays 100% current across static intervals.
      updatedAt: isLiveForTab ? Date.now() : cached.updatedAt,
      live: isLiveForTab,
      capturedAt: cached.updatedAt,
      targetId: id,
      seq: cached.seq,
      hash: cached.hash,
    };
  }

  async getTabSnapshot(
    targetId: string,
    options?: { forceRefresh?: boolean; maxAgeMs?: number },
  ): Promise<{ buffer: Buffer; seq: number } | null> {
    if (!this.isRunning()) return null;
    const cleanId = typeof targetId === 'string' ? targetId.trim() : '';
    if (!cleanId) return null;
    if (!this.tabs.has(cleanId)) {
      await this.listTabs().catch(() => undefined);
    }
    const tab = this.tabs.get(cleanId);
    if (!tab) return null;

    const maxAgeMs = Math.max(0, options?.maxAgeMs ?? 2_200);
    const cached = this.tabSnapshots.get(cleanId);
    if (
      cached &&
      !options?.forceRefresh &&
      cached.url === tab.url &&
      Date.now() - cached.updatedAt <= maxAgeMs
    ) {
      return { buffer: cached.buffer, seq: cached.seq };
    }

    const inflight = this.tabSnapshotInFlight.get(cleanId);
    if (inflight) return inflight;

    const capturePromise = (async () => {
      const shot = await this.captureScreenshot(cleanId, {
        format: 'jpeg',
        quality: 74,
      }).catch(() => null);
      if (!shot?.ok || !shot.buffer || shot.buffer.length === 0) {
        return cached ? { buffer: cached.buffer, seq: cached.seq } : null;
      }
      return this.recordTabSnapshot(cleanId, shot.buffer, {
        emitIfBackground: cleanId !== this.activeTabId,
      });
    })().finally(() => {
      this.tabSnapshotInFlight.delete(cleanId);
    });

    this.tabSnapshotInFlight.set(cleanId, capturePromise);
    return capturePromise;
  }

  private emitState(): void {
    if (this.stateSubscribers.size === 0) return;
    const running = this.isRunning();
    const event: HostBrowserStateEvent = {
      type: 'state',
      backend: 'host-cdp',
      running,
      tabs: running ? this.snapshotTabs() : [],
      activeTabId: running ? this.activeTabId : null,
      viewport: { ...this.viewport },
      lastDownload: this.lastDownload,
    };
    for (const cb of this.stateSubscribers) {
      try {
        cb(event);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  subscribeState(cb: (state: HostBrowserStateEvent) => void): () => void {
    this.stateSubscribers.add(cb);
    return () => {
      if (this.stateSubscribers.delete(cb) && !this.hasActiveUiSubscribers()) {
        this.clearAllTabSnapshotSettleTimers();
      }
    };
  }

  private emitNavigationInvalidation(event: Omit<HostBrowserNavigationEvent, 'type'>): void {
    if (this.navigationSubscribers.size === 0) return;
    const payload: HostBrowserNavigationEvent = {
      type: 'navigation',
      ...event,
    };
    for (const cb of this.navigationSubscribers) {
      try {
        cb(payload);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  subscribeNavigation(cb: (event: HostBrowserNavigationEvent) => void): () => void {
    this.navigationSubscribers.add(cb);
    return () => {
      this.navigationSubscribers.delete(cb);
    };
  }

  private async resolveEgressBrowserPort(): Promise<number> {
    if (this.egressProxy) {
      const existing = this.egressProxy.getBrowserPort();
      if (existing !== null) return existing;
      const started = await this.egressProxy.startBrowserListener();
      return started.port;
    }
    if (this.getEgressBrowserPortFn) {
      const port = await this.getEgressBrowserPortFn();
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid egressBrowserPort from provider: ${String(port)}`);
      }
      return port;
    }
    if (this.explicitEgressPort !== undefined) {
      if (
        !Number.isInteger(this.explicitEgressPort) ||
        this.explicitEgressPort < 1 ||
        this.explicitEgressPort > 65535
      ) {
        throw new Error(`Invalid egressBrowserPort: ${String(this.explicitEgressPort)}`);
      }
      return this.explicitEgressPort;
    }
    throw new Error('HostBrowserManager requires egressProxy or egressBrowserPort to start safely');
  }

  /**
   * Lazy-start the host browser if not already running. Single-flight deduplicated.
   */
  async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    while (this.stopPromise || this.disconnectCleanupPromise) {
      if (this.stopPromise) {
        await this.stopPromise;
      }
      if (this.disconnectCleanupPromise) {
        await this.disconnectCleanupPromise;
      }
    }
    if (this.isRunning()) return;
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private assertStartGeneration(generation: number): void {
    if (this.lifecycleGeneration !== generation) {
      throw new Error('Host browser stopped during startup');
    }
  }

  private trackDisconnectCleanup(staleBrowser: LaunchedHostBrowser): void {
    const prev = this.disconnectCleanupPromise;
    const cleanup = (async () => {
      if (prev) {
        await prev.catch(() => undefined);
      }
      await staleBrowser.stop().catch(() => undefined);
    })();
    const tracked = cleanup.finally(() => {
      if (this.disconnectCleanupPromise === tracked) {
        this.disconnectCleanupPromise = null;
      }
    });
    this.disconnectCleanupPromise = tracked;
  }

  private async doStart(): Promise<void> {
    const generation = this.lifecycleGeneration;
    this.graphicsCapabilitiesCache = null;
    let binary: HostBrowserBinary | null = null;
    if (
      !this.explicitBinary &&
      this.cftInstaller &&
      !this.env.HI0_HOST_BROWSER_BIN?.trim() &&
      this.env.HI0_HOST_BROWSER_PREFER_SYSTEM !== '1'
    ) {
      const cftSnap = await this.cftInstaller.ensureInstalled().catch(() => null);
      this.assertStartGeneration(generation);
      if (cftSnap?.phase === 'ready' && cftSnap.binaryPath) {
        binary = {
          path: cftSnap.binaryPath,
          name: `Chrome for Testing (${cftSnap.version})`,
          kind: 'cft',
          source: 'cft',
        };
      }
    }
    if (!binary) {
      binary = this.resolveBinary();
    }
    if (!binary) {
      throw new Error('Host browser binary is unavailable or disabled');
    }
    const egressBrowserPort = await this.resolveEgressBrowserPort();
    this.assertStartGeneration(generation);

    const launched = await this.launchImpl({
      profileDir: this.profileDir,
      egressBrowserPort,
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: this.viewport.dpr,
      binary,
      platform: this.platform,
      env: this.env,
      startupTimeoutMs: this.startupTimeoutMs,
      extraArgs: this.extraLaunchArgs,
    });

    if (this.lifecycleGeneration !== generation) {
      await launched.stop(this.pendingStopGraceMs).catch(() => undefined);
      throw new Error('Host browser stopped during startup');
    }

    this.browser = launched;
    launched.onExit(() => {
      if (this.browser === launched) {
        this.browser = null;
        this.cleanupDisconnectedState();
      }
    });

    let ws: WebSocket | null = null;
    let launchedStoppedByDisconnect = false;
    try {
      ws = await this.connectWebSocket(launched.wsUrl);
      this.assertStartGeneration(generation);
      this.ws = ws;
      const connectedWs = ws;
      connectedWs.on('message', (data) => this.handleWsMessage(data));
      connectedWs.on('close', () => {
        if (this.ws === connectedWs) {
          const staleBrowser = this.browser === launched ? launched : null;
          this.browser = null;
          this.cleanupDisconnectedState();
          if (staleBrowser) {
            launchedStoppedByDisconnect = true;
            this.trackDisconnectCleanup(staleBrowser);
          }
        }
      });
      connectedWs.on('error', () => {
        // Error is followed by close; prevent unhandled EventEmitter error
      });

      // 1. Restrict browser downloads strictly to symlink-verified workspace downloadsDir (fail-closed -> deny)
      await this.applyDownloadBehavior();
      this.assertStartGeneration(generation);

      // 1b. Query browser version to normalize `HeadlessChrome/` -> `Chrome/` UA while preserving UA-CH metadata
      const verInfo = (await this.sendRaw('Browser.getVersion', {}, undefined, 5_000).catch(
        () => undefined,
      )) as { userAgent?: unknown; product?: unknown } | undefined;
      this.assertStartGeneration(generation);
      this.normalizedUaOverride =
        typeof verInfo?.userAgent === 'string'
          ? buildNormalizedUserAgentOverride({
              userAgent: verInfo.userAgent,
              product: typeof verInfo.product === 'string' ? verInfo.product : undefined,
              browserKind: launched.binary.kind,
              platform: this.platform,
              arch: process.arch,
            })
          : null;

      // 2. Discover targets so tab lifecycle stays synchronized
      await this.sendRaw('Target.setDiscoverTargets', { discover: true });
      this.assertStartGeneration(generation);

      // 3. Auto-attach ALL current & future targets paused on start so security fences
      //    are installed BEFORE any page/iframe/worker executes or loads resources
      await this.sendRaw('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      this.assertStartGeneration(generation);

      // Ensure at least the initial page target is attached & fenced
      await this.ensureInitialTargetsAttached();
      this.assertStartGeneration(generation);

      if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
        const firstTab = this.tabs.keys().next().value as string | undefined;
        this.activeTabId = firstTab ?? null;
      }

      // If any frame subscribers connected before lazy start, kick off screencast now
      if (this.frameSubscribers.size > 0 && this.activeTabId) {
        await this.syncScreencast();
        this.assertStartGeneration(generation);
      }
      this.touchActivity();
      this.emitState();
    } catch (err) {
      if (ws) {
        if (this.ws === ws) {
          this.browser = null;
          this.cleanupDisconnectedState();
        }
        try {
          ws.close();
        } catch {
          // Ignore
        }
      } else if (this.browser === launched) {
        this.browser = null;
        this.cleanupDisconnectedState();
      }
      if (!launchedStoppedByDisconnect) {
        await launched.stop(this.pendingStopGraceMs).catch(() => undefined);
      } else if (this.disconnectCleanupPromise) {
        await this.disconnectCleanupPromise.catch(() => undefined);
      }
      throw err;
    }
  }

  private connectWebSocket(wsUrl: string): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = this.webSocketFactory(wsUrl, {
        handshakeTimeout: Math.min(20_000, this.startupTimeoutMs),
        perMessageDeflate: false,
      });
      const cleanup = () => {
        ws.off('open', onOpen);
        ws.off('error', onError);
        ws.off('close', onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve(ws);
      };
      const onError = (err: Error) => {
        cleanup();
        ws.on('error', () => undefined);
        reject(new Error(`CDP WebSocket connection failed (${wsUrl}): ${err.message}`));
      };
      const onClose = (code: number, reason: Buffer) => {
        cleanup();
        ws.on('error', () => undefined);
        const reasonText = reason?.length ? ` (${reason.toString('utf8')})` : '';
        reject(
          new Error(`CDP WebSocket closed before open (${wsUrl}): code=${code}${reasonText}`),
        );
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('close', onClose);
    });
  }

  private async ensureInitialTargetsAttached(): Promise<void> {
    const res = (await this.sendRaw('Target.getTargets', {})) as { targetInfos?: CdpTargetInfo[] } | undefined;
    const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    for (const info of infos) {
      if (info.type === 'page' && info.targetId && !info.url?.startsWith('devtools://')) {
        const isOffscreenProbe =
          this.offscreenProbeTargets.has(info.targetId) ||
          Boolean(info.url?.includes('__hi0_offscreen_probe=1'));
        if (!isOffscreenProbe) {
          const existing = this.tabs.get(info.targetId);
          if (!existing) {
            this.tabs.set(info.targetId, {
              targetId: info.targetId,
              title: info.title ?? '',
              url: info.url ?? 'about:blank',
              canGoBack: false,
              canGoForward: false,
              historyDirty: true,
              historyRevision: 1,
            });
          } else if (info.url !== undefined && info.url !== existing.url) {
            existing.url = info.url;
            this.markTabHistoryDirty(existing);
          }
        }
        if (!this.targetToSession.has(info.targetId)) {
          try {
            const attached = (await this.sendRaw('Target.attachToTarget', {
              targetId: info.targetId,
              flatten: true,
            })) as { sessionId?: string } | undefined;
            if (attached?.sessionId && !this.sessionReady.has(attached.sessionId)) {
              this.onAttachedToTarget({
                sessionId: attached.sessionId,
                targetInfo: info,
                waitingForDebugger: false,
              });
            }
          } catch {
            // Target may already be auto-attached or closed
          }
        }
      }
    }
    const pendingReady = [...this.sessionReady.values()];
    if (pendingReady.length > 0) {
      await Promise.allSettled(pendingReady);
    }
  }

  private cleanupDisconnectedState(): void {
    this.clearIdleTimer();
    this.clearDeferredScreencastAck();
    this.clearScreencastRestartTimer();
    this.screencastSyncPending = false;
    this.screencastForceRestartPending = false;
    this.screencastGeneration += 1;
    this.lastDeliveredDecodeSeq = 0;
    this.inputRecoveryInFlight.clear();
    this.normalizedUaOverride = null;
    this.ws = null;
    this.screencastSessionId = null;
    this.screencastTargetId = null;
    for (const tab of this.tabs.values()) {
      if (tab.loadingTimer) {
        clearTimeout(tab.loadingTimer);
        tab.loadingTimer = undefined;
      }
    }
    this.tabs.clear();
    this.lastTargetIdByOwner.clear();
    this.pendingDownloads.clear();
    this.targetToSession.clear();
    this.sessionToTarget.clear();
    this.sessionReady.clear();
    this.tabViewportSig.clear();
    this.targetColorScheme.clear();
    this.graphicsCapabilitiesCache = null;
    this.lastViewportResizeAt = 0;
    this.lastWindowBoundsSig = '';
    this.screencastSelfHealState = { key: '', count: 0 };
    this.runtimeBindingHandlers.clear();
    this.tabSnapshots.clear();
    this.tabSnapshotInFlight.clear();
    this.tabHistoryRefreshInFlight.clear();
    this.clearAllTabSnapshotSettleTimers();
    this.neutralizingTargets.clear();
    this.closingTargets.clear();
    for (const waiter of this.offscreenLoadWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve('disconnected');
    }
    this.offscreenLoadWaiters.clear();
    this.offscreenLoadedTargets.clear();
    this.offscreenProbeMainFrames.clear();
    this.offscreenProbeTargets.clear();
    this.diagnostics.clearAll();
    this.activeTabId = null;

    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.cleanup?.();
      req.reject(new Error(`CDP connection closed while awaiting ${req.method}`));
    }
    this.pending.clear();
    this.emitNavigationInvalidation({ reason: 'browser-stopped' });
    this.emitState();
  }

  private resolveDiagnosticTargetId(requested?: string): string | null {
    const clean = typeof requested === 'string' ? requested.trim() : '';
    if (clean && this.tabs.has(clean)) return clean;
    if (this.activeTabId && this.tabs.has(this.activeTabId)) return this.activeTabId;
    const first = this.tabs.keys().next().value as string | undefined;
    return first ?? (clean || null);
  }

  getConsoleLogs(options?: HostBrowserConsoleQuery): HostBrowserConsoleResult {
    const targetId = this.resolveDiagnosticTargetId(options?.targetId);
    return this.diagnostics.getConsoleLogs(targetId, options);
  }

  getNetworkLogs(options?: HostBrowserNetworkQuery): HostBrowserNetworkResult {
    const targetId = this.resolveDiagnosticTargetId(options?.targetId);
    return this.diagnostics.getNetworkLogs(targetId, options);
  }

  getDialogLogs(options?: HostBrowserDialogQuery): HostBrowserDialogResult {
    const targetId = this.resolveDiagnosticTargetId(options?.targetId);
    return this.diagnostics.getDialogLogs(targetId, options);
  }

  setDialogPolicy(policy: HostBrowserDialogPolicy): HostBrowserDialogPolicy {
    return this.diagnostics.setDialogPolicy(policy);
  }

  private async acquireOffscreenProbeSlot(): Promise<void> {
    if (this.activeOffscreenProbes < this.maxConcurrentOffscreenProbes) {
      this.activeOffscreenProbes += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.offscreenProbeQueue.push(resolve);
    });
  }

  private releaseOffscreenProbeSlot(): void {
    const next = this.offscreenProbeQueue.shift();
    if (next) {
      next();
      return;
    }
    this.activeOffscreenProbes = Math.max(0, this.activeOffscreenProbes - 1);
  }

  private waitForOffscreenTargetLoad(
    targetId: string,
    timeoutMs: number,
  ): Promise<'load' | 'stopped' | 'destroyed' | 'disconnected' | 'timeout'> {
    if (this.offscreenLoadedTargets.has(targetId)) {
      return Promise.resolve('load');
    }
    this.clearOffscreenLoadWaiter(targetId);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.resolveOffscreenLoadWaiter(targetId, 'timeout');
      }, Math.max(1, timeoutMs));
      this.offscreenLoadWaiters.set(targetId, { resolve, timer });
    });
  }

  private resolveOffscreenLoadWaiter(
    targetId: string,
    outcome: 'load' | 'stopped' | 'destroyed' | 'disconnected' | 'timeout',
  ): void {
    const waiter = this.offscreenLoadWaiters.get(targetId);
    if (!waiter) return;
    this.offscreenLoadWaiters.delete(targetId);
    clearTimeout(waiter.timer);
    waiter.resolve(outcome);
  }

  private clearOffscreenLoadWaiter(targetId: string): void {
    const waiter = this.offscreenLoadWaiters.get(targetId);
    if (!waiter) return;
    this.offscreenLoadWaiters.delete(targetId);
    clearTimeout(waiter.timer);
  }

  private async evaluateOffscreenProbeMetrics(
    sessionId: string,
    rpcTimeoutMs: number,
  ): Promise<{
    readyState: string;
    visibleTextLength: number;
    visualElementCount: number;
    bodyHeight: number;
  } | null> {
    const evalRes = (await this.sendRaw(
      'Runtime.evaluate',
      {
        expression: `(() => new Promise((resolve) => {
          const sample = () => {
            const body = document.body;
            const txt = String(body ? (body.innerText || body.textContent || '') : '').replace(/\\s+/g, ' ').trim();
            const visuals = document.querySelectorAll('canvas, svg, img, video, iframe, table, button, input, select').length;
            const rect = body && typeof body.getBoundingClientRect === 'function' ? body.getBoundingClientRect() : { height: 0 };
            resolve({
              readyState: document.readyState || 'loading',
              visibleTextLength: txt.length,
              visualElementCount: visuals,
              bodyHeight: Math.round(Math.max(rect.height || 0, document.documentElement?.scrollHeight || 0)),
            });
          };
          if (document.readyState === 'complete') {
            requestAnimationFrame(() => Promise.resolve().then(sample));
          } else {
            sample();
          }
        }))()`,
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
      Math.max(150, Math.min(1_500, Math.round(rpcTimeoutMs))),
    ).catch(() => null)) as {
      result?: {
        value?: {
          readyState: string;
          visibleTextLength: number;
          visualElementCount: number;
          bodyHeight: number;
        };
      };
    } | null;
    return evalRes?.result?.value ?? null;
  }

  private async teardownOffscreenProbeTarget(targetId: string): Promise<void> {
    this.clearOffscreenLoadWaiter(targetId);
    this.offscreenLoadedTargets.delete(targetId);
    this.offscreenProbeMainFrames.delete(targetId);
    this.closingTargets.add(targetId);
    await this.sendRaw('Target.closeTarget', { targetId }, undefined, 1_500).catch(
      () => undefined,
    );
    this.diagnostics.deleteTarget(targetId);
    this.offscreenProbeTargets.delete(targetId);
    this.closingTargets.delete(targetId);
    this.tabViewportSig.delete(targetId);
    this.targetColorScheme.delete(targetId);

    const sid = this.targetToSession.get(targetId);
    if (sid) {
      this.targetToSession.delete(targetId);
      this.sessionToTarget.delete(sid);
      this.sessionReady.delete(sid);
    }
    for (const [mappedSid, mappedTid] of this.sessionToTarget.entries()) {
      if (mappedTid === targetId) {
        this.sessionToTarget.delete(mappedSid);
        this.sessionReady.delete(mappedSid);
      }
    }

    const doomed = this.tabs.get(targetId);
    if (doomed) {
      if (doomed.loadingTimer) {
        clearTimeout(doomed.loadingTimer);
        doomed.loadingTimer = undefined;
      }
      this.tabs.delete(targetId);
      this.tabViewportSig.delete(targetId);
      this.tabSnapshots.delete(targetId);
      this.tabSnapshotInFlight.delete(targetId);
      this.tabHistoryRefreshInFlight.delete(targetId);
      this.clearTabSnapshotSettleTimer(targetId);
    }

    if (this.screencastTargetId === targetId) {
      this.screencastSessionId = null;
      this.screencastTargetId = null;
    }

    const hadActiveTab = this.activeTabId === targetId;
    if (hadActiveTab) {
      const next = this.tabs.keys().next().value as string | undefined;
      this.activeTabId = next ?? null;
      if (this.frameSubscribers.size > 0) {
        void this.syncScreencast();
      }
    }

    if (doomed || hadActiveTab) {
      this.emitState();
    }
  }

  private async withOffscreenProbeTarget<T>(
    options: {
      initialUrl: string;
      sessionTimeoutMs: number;
      onMissingTargetId: () => T;
    },
    run: (ctx: { targetId: string; sessionId: string }) => Promise<T>,
  ): Promise<T> {
    await this.acquireOffscreenProbeSlot();
    let targetId = '';
    try {
      const created = (await this.sendRaw('Target.createTarget', {
        url: options.initialUrl,
        background: true,
      })) as { targetId?: string };
      targetId = typeof created?.targetId === 'string' ? created.targetId.trim() : '';
      if (!targetId) {
        return options.onMissingTargetId();
      }
      this.offscreenProbeTargets.add(targetId);
      const sessionId = await this.waitForTargetSession(targetId, options.sessionTimeoutMs);
      return await run({ targetId, sessionId });
    } finally {
      if (targetId) {
        await this.teardownOffscreenProbeTarget(targetId);
      }
      this.releaseOffscreenProbeSlot();
    }
  }

  /**
   * Renders a preview URL inside a hidden background CDP target excluded from `this.tabs`
   * (zero UI tab flash or focus change), captures uncaught JS exceptions and post-paint DOM
   * health, and tears down the probe target immediately.
   */
  async verifyOffscreenPageUrl(
    rawUrl: string,
    options?: { timeoutMs?: number },
  ): Promise<OffscreenPageVerificationResult> {
    const urlCheck = validateHostBrowserNavigationUrl(rawUrl, {
      isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        exceptions: [],
        visibleTextLength: 0,
        visualElementCount: 0,
        bodyHeight: 0,
        reason: urlCheck.error,
      };
    }

    await this.ensureStarted();
    const probeUrl = urlCheck.url.includes('#')
      ? `${urlCheck.url}&__hi0_offscreen_probe=1`
      : `${urlCheck.url}#__hi0_offscreen_probe=1`;

    return this.withOffscreenProbeTarget<OffscreenPageVerificationResult>(
      {
        initialUrl: probeUrl,
        sessionTimeoutMs: 2_500,
        onMissingTargetId: () => ({
          ok: true,
          exceptions: [],
          visibleTextLength: 1,
          visualElementCount: 1,
          bodyHeight: 1,
        }),
      },
      async ({ targetId, sessionId }) => {
        const timeoutMs = Math.max(250, Math.min(4_000, Math.round(options?.timeoutMs ?? 900)));
        const deadline = Date.now() + timeoutMs;

        // Attach event-driven load waiter before fast-path readyState probe so no load event is missed.
        const loadWaitPromise = this.waitForOffscreenTargetLoad(targetId, timeoutMs);
        let metrics = await this.evaluateOffscreenProbeMetrics(
          sessionId,
          Math.max(150, deadline - Date.now()),
        );

        if (metrics?.readyState === 'complete') {
          this.clearOffscreenLoadWaiter(targetId);
        } else {
          const waitOutcome = await loadWaitPromise;
          this.clearOffscreenLoadWaiter(targetId);
          if (waitOutcome !== 'destroyed' && waitOutcome !== 'disconnected') {
            const remainingMs = Math.max(0, deadline - Date.now());
            const settledMetrics = await this.evaluateOffscreenProbeMetrics(
              sessionId,
              Math.max(150, remainingMs),
            );
            if (settledMetrics) {
              metrics = settledMetrics;
            }
          }
        }

        const diag = this.diagnostics.getConsoleLogs(targetId, { limit: 20 });
        const exceptions = diag.entries
          .filter((e) => e.level === 'exception')
          .map((e) => redactSecretText(e.text).slice(0, 220))
          .filter(Boolean);

        const visibleTextLength = metrics?.visibleTextLength ?? 0;
        const visualElementCount = metrics?.visualElementCount ?? 0;
        const bodyHeight = metrics?.bodyHeight ?? 0;

        if (exceptions.length > 0) {
          return {
            ok: false,
            exceptions,
            visibleTextLength,
            visualElementCount,
            bodyHeight,
            reason: `Uncaught JS exception: ${exceptions.slice(0, 2).join(' | ')}`,
          };
        }
        if (metrics?.readyState === 'complete' && visibleTextLength === 0 && visualElementCount === 0) {
          return {
            ok: false,
            exceptions: [],
            visibleTextLength: 0,
            visualElementCount: 0,
            bodyHeight,
            reason: 'Page rendered completely blank (0 visible text and 0 visual elements after load).',
          };
        }

        return {
          ok: true,
          exceptions: [],
          visibleTextLength,
          visualElementCount,
          bodyHeight,
        };
      },
    );
  }

  /**
   * Deep real-Chromium CDP inspection & interactive verification for Artifacts and HTML deliverables.
   * Supports viewport width/height emulation, light/dark media emulation, console/network/broken-image/
   * horizontal-overflow/zero-size-canvas diagnostics, optional interactive steps (eval/click/type/wait),
   * and optional PNG screenshot capture without disturbing visible foreground tabs.
   */
  async inspectOffscreenPageUrl(
    rawUrl: string,
    options?: {
      timeoutMs?: number;
      width?: number;
      height?: number;
      theme?: 'light' | 'dark';
      captureScreenshot?: boolean;
      captureFrames?: number;
      frameDelayMs?: number;
      measureFps?: boolean;
      screenshotFormat?: 'jpeg' | 'png';
      extraHeaders?: Record<string, string>;
      actions?: ReadonlyArray<{
        type: 'eval' | 'click' | 'type' | 'wait';
        selector?: string;
        expression?: string;
        text?: string;
        ms?: number;
      }>;
    },
  ): Promise<OffscreenPageVerificationResult> {
    const urlCheck = validateHostBrowserNavigationUrl(rawUrl, {
      isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
    });
    if (!urlCheck.ok) {
      return {
        ok: false,
        exceptions: [],
        visibleTextLength: 0,
        visualElementCount: 0,
        bodyHeight: 0,
        reason: urlCheck.error,
      };
    }

    await this.ensureStarted();
    const width = Math.max(320, Math.min(2560, Math.round(options?.width ?? 1280)));
    const height = Math.max(320, Math.min(1800, Math.round(options?.height ?? 800)));
    const theme = options?.theme;
    const measureFps = options?.measureFps !== false;

    interface InspectEvalResult {
      readyState: string;
      visibleTextLength: number;
      visualElementCount: number;
      bodyHeight: number;
      brokenImages: string[];
      horizontalOverflow: boolean;
      zeroSizeVisuals: number;
      canvasCount?: number;
      nonBlankCanvasCount?: number;
      webgpuAvailable?: boolean;
      webglAvailable?: boolean;
      measuredFps?: number;
    }

    const evaluateCombinedInspect = async (
      sessionId: string,
      evalOpts: {
        remainingMs: number;
        applyTheme: 'light' | 'dark' | undefined;
        allowBlankWait: boolean;
      },
    ): Promise<InspectEvalResult | null> => {
      const cachedCaps = this.graphicsCapabilitiesCache;
      const needCapabilityProbe = cachedCaps === null;
      const blankWaitMs = evalOpts.allowBlankWait
        ? Math.max(0, Math.min(300, Math.round(evalOpts.remainingMs - 150)))
        : 0;
      const loadWaitMs = Math.max(0, Math.min(1_200, Math.round(evalOpts.remainingMs)));
      const rpcTimeoutMs = Math.max(1_500, Math.min(4_000, loadWaitMs + blankWaitMs + 800));
      const themeLiteral =
        evalOpts.applyTheme === 'light' || evalOpts.applyTheme === 'dark'
          ? JSON.stringify(evalOpts.applyTheme)
          : 'null';

      const evalRes = (await this.sendRaw(
        'Runtime.evaluate',
        {
          expression: `(() => new Promise((resolve) => {
            const themeVal = ${themeLiteral};
            if (themeVal && document.documentElement) {
              document.documentElement.dataset.theme = themeVal;
            }
            const sampleDom = () => {
              const body = document.body;
              const txt = String(body ? (body.innerText || body.textContent || '') : '').replace(/\\s+/g, ' ').trim();
              const visEls = Array.from(document.querySelectorAll('canvas, svg, img, video, iframe, table, button, input, select'));
              const imgs = Array.from(document.querySelectorAll('img'));
              const brokenImages = imgs
                .filter((im) => im.complete && im.naturalWidth === 0 && im.getAttribute('src'))
                .map((im) => String(im.getAttribute('src') || '').slice(0, 140))
                .slice(0, 10);
              const zeroSizeVisuals = Array.from(document.querySelectorAll('canvas, svg')).filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width <= 0 || r.height <= 0;
              }).length;
              const docEl = document.documentElement;
              const overflow = Boolean(docEl && docEl.scrollWidth > (window.innerWidth || ${width}) + 4);
              const rect = body && typeof body.getBoundingClientRect === 'function' ? body.getBoundingClientRect() : { height: 0 };
              return {
                readyState: document.readyState || 'loading',
                visibleTextLength: txt.length,
                visualElementCount: visEls.length,
                bodyHeight: Math.round(Math.max(rect.height || 0, docEl?.scrollHeight || 0)),
                brokenImages,
                horizontalOverflow: overflow,
                zeroSizeVisuals,
              };
            };
            const finishWithGraphics = (domMetrics) => {
              const canvases = Array.from(document.querySelectorAll('canvas'));
              let webgpuAvailable;
              let webglAvailable;
              if (${needCapabilityProbe ? 'true' : 'false'}) {
                webgpuAvailable = Boolean(typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu);
                webglAvailable = false;
                try {
                  const probe = document.createElement('canvas');
                  webglAvailable = Boolean(probe.getContext('webgl2') || probe.getContext('webgl'));
                } catch (_) {}
              }
              const capFields = ${needCapabilityProbe ? 'true' : 'false'}
                ? { webgpuAvailable, webglAvailable }
                : {};
              if (canvases.length === 0) {
                resolve({ ...domMetrics, canvasCount: 0, nonBlankCanvasCount: 0, ...capFields });
                return;
              }
              const sampleCanvases = () => {
                let nonBlank = 0;
                const tmp = document.createElement('canvas');
                tmp.width = 24;
                tmp.height = 24;
                const tctx = tmp.getContext('2d', { willReadFrequently: true });
                for (const c of canvases) {
                  const r = c.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || c.width <= 0 || c.height <= 0) continue;
                  let painted = false;
                  if (tctx) {
                    try {
                      tctx.clearRect(0, 0, 24, 24);
                      tctx.drawImage(c, 0, 0, 24, 24);
                      const data = tctx.getImageData(0, 0, 24, 24).data;
                      const firstR = data[0], firstG = data[1], firstB = data[2];
                      let hasAlpha = false, hasVariance = false;
                      for (let i = 0; i < data.length; i += 4) {
                        if (data[i + 3] > 0) hasAlpha = true;
                        if (Math.abs(data[i] - firstR) > 3 || Math.abs(data[i + 1] - firstG) > 3 || Math.abs(data[i + 2] - firstB) > 3) {
                          hasVariance = true;
                          break;
                        }
                      }
                      if (hasAlpha && hasVariance) painted = true;
                    } catch (_) {}
                  }
                  if (painted) nonBlank += 1;
                }
                return nonBlank;
              };
              if (!${measureFps ? 'true' : 'false'}) {
                if (typeof requestAnimationFrame === 'function') {
                  requestAnimationFrame(() => {
                    resolve({
                      ...domMetrics,
                      canvasCount: canvases.length,
                      nonBlankCanvasCount: sampleCanvases(),
                      ...capFields,
                    });
                  });
                } else {
                  resolve({
                    ...domMetrics,
                    canvasCount: canvases.length,
                    nonBlankCanvasCount: sampleCanvases(),
                    ...capFields,
                  });
                }
                return;
              }
              const t0 = performance.now();
              let frames = 0;
              let done = false;
              const completeCanvas = () => {
                if (done) return;
                done = true;
                clearTimeout(fpsGuard);
                const elapsed = performance.now() - t0;
                const fps = frames > 0 && elapsed > 10 ? Math.round((frames * 1000) / elapsed) : undefined;
                resolve({
                  ...domMetrics,
                  canvasCount: canvases.length,
                  nonBlankCanvasCount: sampleCanvases(),
                  ...capFields,
                  ...(fps !== undefined ? { measuredFps: fps } : {}),
                });
              };
              const fpsGuard = setTimeout(completeCanvas, document.hidden ? 30 : 260);
              const tick = () => {
                if (done) return;
                frames += 1;
                const elapsed = performance.now() - t0;
                if (frames >= 6 || elapsed >= 220) {
                  completeCanvas();
                  return;
                }
                requestAnimationFrame(tick);
              };
              if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(tick);
              } else {
                completeCanvas();
              }
            };
            const afterFrame = (cb) => {
              if (!document.hidden && typeof requestAnimationFrame === 'function') {
                let ran = false;
                const run = () => {
                  if (ran) return;
                  ran = true;
                  clearTimeout(guard);
                  cb();
                };
                const guard = setTimeout(run, 32);
                requestAnimationFrame(run);
              } else {
                cb();
              }
            };
            const runSample = () => {
              afterFrame(() => {
                const initial = sampleDom();
                const maxWait = ${blankWaitMs};
                if (
                  initial.readyState === 'complete' &&
                  initial.visibleTextLength === 0 &&
                  initial.visualElementCount === 0 &&
                  maxWait > 0 &&
                  typeof MutationObserver === 'function'
                ) {
                  const targetNode = document.body || document.documentElement;
                  if (targetNode) {
                    let settled = false;
                    let obs = null;
                    const finalize = (m) => {
                      if (settled) return;
                      settled = true;
                      clearTimeout(obsTimer);
                      if (obs) {
                        try { obs.disconnect(); } catch (_) {}
                      }
                      finishWithGraphics(m);
                    };
                    const obsTimer = setTimeout(() => {
                      finalize(sampleDom());
                    }, maxWait);
                    obs = new MutationObserver(() => {
                      const next = sampleDom();
                      if (next.visibleTextLength > 0 || next.visualElementCount > 0) {
                        finalize(next);
                      }
                    });
                    try {
                      obs.observe(targetNode, { childList: true, subtree: true, characterData: true });
                      return;
                    } catch (_) {
                      clearTimeout(obsTimer);
                    }
                  }
                }
                finishWithGraphics(initial);
              });
            };
            if (document.readyState === 'complete' || ${loadWaitMs} <= 0) {
              runSample();
            } else {
              let readyDone = false;
              const onReady = () => {
                if (readyDone) return;
                readyDone = true;
                clearTimeout(readyTimer);
                window.removeEventListener('load', onReady);
                runSample();
              };
              const readyTimer = setTimeout(onReady, ${loadWaitMs});
              window.addEventListener('load', onReady, { once: true });
            }
          }))()`,
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId,
        rpcTimeoutMs,
      ).catch(() => null)) as { result?: { value?: InspectEvalResult } } | null;

      const val = evalRes?.result?.value ?? null;
      if (
        val &&
        typeof val.webglAvailable === 'boolean' &&
        typeof val.webgpuAvailable === 'boolean'
      ) {
        this.graphicsCapabilitiesCache = {
          webglAvailable: val.webglAvailable,
          webgpuAvailable: val.webgpuAvailable,
        };
      }
      return val;
    };

    return this.withOffscreenProbeTarget<OffscreenPageVerificationResult>(
      {
        initialUrl: 'about:blank#__hi0_offscreen_probe=1',
        sessionTimeoutMs: 3_000,
        onMissingTargetId: () => ({
          ok: false,
          exceptions: [],
          visibleTextLength: 0,
          visualElementCount: 0,
          bodyHeight: 0,
          reason: 'Failed to create offscreen CDP target.',
        }),
      },
      async ({ targetId, sessionId }) => {
        const timeoutMs = Math.max(400, Math.min(8_000, Math.round(options?.timeoutMs ?? 2_200)));
        const deadline = Date.now() + timeoutMs;
        const mobile = width <= 480;
        const desiredViewportSig = `${width}x${height}@1`;

        // Clear any stale about:blank load marker before arming the event-driven load waiter.
        this.offscreenLoadedTargets.delete(targetId);
        const loadWaitPromise = this.waitForOffscreenTargetLoad(targetId, timeoutMs);

        let waitOutcome: 'load' | 'stopped' | 'destroyed' | 'disconnected' | 'timeout' = 'load';
        const hasExtraHeaders = Boolean(options?.extraHeaders && Object.keys(options.extraHeaders).length > 0);
        try {
          if (hasExtraHeaders) {
            await this.sendRaw('Network.enable', {}, sessionId, 1_500).catch(() => undefined);
            await this.sendRaw('Network.setExtraHTTPHeaders', { headers: options!.extraHeaders }, sessionId, 1_500).catch(() => undefined);
          }
          try {
          // Pipeline only non-redundant emulation overrides together with Page.navigate.
          const setupAndNavCalls: Promise<unknown>[] = [];
          if (mobile || this.tabViewportSig.get(targetId) !== desiredViewportSig) {
            setupAndNavCalls.push(
              this.sendRaw(
                'Emulation.setDeviceMetricsOverride',
                { width, height, deviceScaleFactor: 1, mobile },
                sessionId,
                1_500,
              )
                .then(() => {
                  if (!mobile) {
                    this.tabViewportSig.set(targetId, desiredViewportSig);
                  } else {
                    this.tabViewportSig.delete(targetId);
                  }
                })
                .catch(() => undefined),
            );
          }

          if (
            (theme === 'light' || theme === 'dark') &&
            this.targetColorScheme.get(targetId) !== theme
          ) {
            setupAndNavCalls.push(
              this.sendRaw(
                'Emulation.setEmulatedMedia',
                { features: [{ name: 'prefers-color-scheme', value: theme }] },
                sessionId,
                1_500,
              )
                .then(() => {
                  this.targetColorScheme.set(targetId, theme);
                })
                .catch(() => undefined),
            );
          }

          const navPromise = this.sendRaw('Page.navigate', { url: urlCheck.url }, sessionId, 3_000);
          setupAndNavCalls.push(navPromise);
          await Promise.all(setupAndNavCalls);

          const navRes = (await navPromise) as { frameId?: string } | undefined;
          if (typeof navRes?.frameId === 'string' && !this.offscreenProbeMainFrames.has(targetId)) {
            this.offscreenProbeMainFrames.set(targetId, navRes.frameId);
          }

          waitOutcome = await loadWaitPromise;
        } finally {
          this.clearOffscreenLoadWaiter(targetId);
        }

        const hasActions = Array.isArray(options?.actions) && options.actions.length > 0;
        const actionResults: NonNullable<OffscreenPageVerificationResult['actionResults']> = [];
        let evalMetrics: InspectEvalResult | null = null;

        if (waitOutcome !== 'destroyed' && waitOutcome !== 'disconnected') {
          if (hasActions) {
            const steps = options!.actions!.slice(0, 12);
            let themeAppliedBeforeActions = !(theme === 'light' || theme === 'dark');
            const firstStep = steps[0];
            if (
              !themeAppliedBeforeActions &&
              firstStep &&
              firstStep.type !== 'click' &&
              firstStep.type !== 'type'
            ) {
              await this.sendRaw(
                'Runtime.evaluate',
                {
                  expression: `if (document.documentElement) document.documentElement.dataset.theme = ${JSON.stringify(theme)};`,
                },
                sessionId,
                1_000,
              ).catch(() => undefined);
              themeAppliedBeforeActions = true;
            }

            // Run optional interactive REPL actions (`eval`, `click`, `type`, `wait`)
            for (const step of steps) {
              if (step.type === 'wait') {
                const ms = Math.max(10, Math.min(2_000, Math.round(step.ms ?? 150)));
                await new Promise((r) => setTimeout(r, ms));
                actionResults.push({ action: `wait(${ms}ms)`, ok: true });
                continue;
              }
              if (step.type === 'eval' && typeof step.expression === 'string') {
                const res = (await this.sendRaw(
                  'Runtime.evaluate',
                  { expression: step.expression, returnByValue: true, awaitPromise: true },
                  sessionId,
                  2_500,
                ).catch((err) => ({ exceptionDetails: { text: String(err) } }))) as {
                  result?: { value?: unknown };
                  exceptionDetails?: { text?: string; exception?: { description?: string } };
                };
                if (res.exceptionDetails) {
                  actionResults.push({
                    action: 'eval',
                    ok: false,
                    error: redactSecretText(
                      res.exceptionDetails.exception?.description ||
                        res.exceptionDetails.text ||
                        'Eval failed',
                    ).slice(0, 240),
                  });
                } else {
                  actionResults.push({ action: 'eval', ok: true, value: res.result?.value });
                }
                continue;
              }
              if (step.type === 'click' && typeof step.selector === 'string') {
                const themePrefix = !themeAppliedBeforeActions
                  ? `if (document.documentElement) document.documentElement.dataset.theme = ${JSON.stringify(theme)}; `
                  : '';
                themeAppliedBeforeActions = true;
                const expr = `(() => { ${themePrefix}const el = document.querySelector(${JSON.stringify(step.selector)}); if (!el) return { ok: false, error: 'Element not found' }; el.click(); return { ok: true }; })()`;
                const res = (await this.sendRaw(
                  'Runtime.evaluate',
                  { expression: expr, returnByValue: true },
                  sessionId,
                  1_500,
                ).catch(() => null)) as { result?: { value?: { ok?: boolean; error?: string } } } | null;
                actionResults.push({
                  action: `click(${step.selector})`,
                  ok: Boolean(res?.result?.value?.ok),
                  ...(res?.result?.value?.error ? { error: res.result.value.error } : {}),
                });
                continue;
              }
              if (step.type === 'type' && typeof step.selector === 'string') {
                const themePrefix = !themeAppliedBeforeActions
                  ? `if (document.documentElement) document.documentElement.dataset.theme = ${JSON.stringify(theme)}; `
                  : '';
                themeAppliedBeforeActions = true;
                const expr = `(() => { ${themePrefix}const el = document.querySelector(${JSON.stringify(step.selector)}); if (!el) return { ok: false, error: 'Element not found' }; el.focus(); if ('value' in el) { el.value = ${JSON.stringify(step.text ?? '')}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } return { ok: true }; })()`;
                const res = (await this.sendRaw(
                  'Runtime.evaluate',
                  { expression: expr, returnByValue: true },
                  sessionId,
                  1_500,
                ).catch(() => null)) as { result?: { value?: { ok?: boolean; error?: string } } } | null;
                actionResults.push({
                  action: `type(${step.selector})`,
                  ok: Boolean(res?.result?.value?.ok),
                  ...(res?.result?.value?.error ? { error: res.result.value.error } : {}),
                });
              }
            }

            // Short settle delay only after interactive actions so DOM updates & paints finish.
            await new Promise((r) => setTimeout(r, 80));

            evalMetrics = await evaluateCombinedInspect(sessionId, {
              remainingMs: Math.max(250, deadline - Date.now()),
              applyTheme: theme,
              allowBlankWait: false,
            });
          } else {
            evalMetrics = await evaluateCombinedInspect(sessionId, {
              remainingMs: Math.max(250, deadline - Date.now()),
              applyTheme: theme,
              allowBlankWait: true,
            });
          }
        }

        const metrics = evalMetrics;
        const cachedCaps = this.graphicsCapabilitiesCache;
        const hasGfx =
          metrics !== null &&
          (typeof metrics.canvasCount === 'number' ||
            (typeof metrics.webglAvailable === 'boolean' &&
              typeof metrics.webgpuAvailable === 'boolean'));
        const gfxMetrics = hasGfx
          ? {
              canvasCount: metrics!.canvasCount ?? 0,
              nonBlankCanvasCount: metrics!.nonBlankCanvasCount ?? 0,
              webgpuAvailable: metrics!.webgpuAvailable ?? cachedCaps?.webgpuAvailable ?? false,
              webglAvailable: metrics!.webglAvailable ?? cachedCaps?.webglAvailable ?? false,
              ...(metrics!.measuredFps !== undefined ? { measuredFps: metrics!.measuredFps } : {}),
            }
          : undefined;

        const requestedFrames =
          typeof options?.captureFrames === 'number' && Number.isFinite(options.captureFrames)
            ? Math.max(0, Math.min(4, Math.round(options.captureFrames)))
            : 0;
        const totalShots =
          waitOutcome === 'destroyed' || waitOutcome === 'disconnected'
            ? 0
            : Math.max(options?.captureScreenshot ? 1 : 0, requestedFrames);
        const frameDelayMs =
          typeof options?.frameDelayMs === 'number' && Number.isFinite(options.frameDelayMs)
            ? Math.max(60, Math.min(2_000, Math.round(options.frameDelayMs)))
            : 250;

        const screenshotFormat: 'jpeg' | 'png' =
          options?.screenshotFormat === 'png' ? 'png' : 'jpeg';
        const screenshotMimeType: 'image/jpeg' | 'image/png' =
          screenshotFormat === 'png' ? 'image/png' : 'image/jpeg';

        let screenshotBase64: string | undefined;
        const extraScreenshotsBase64: string[] = [];
        for (let shotIdx = 0; shotIdx < totalShots; shotIdx += 1) {
          if (shotIdx > 0) {
            await new Promise((r) => setTimeout(r, frameDelayMs));
          }
          const cap = (await this.sendRaw(
            'Page.captureScreenshot',
            screenshotFormat === 'jpeg'
              ? {
                  format: 'jpeg',
                  quality: 82,
                  fromSurface: true,
                }
              : {
                  format: 'png',
                  fromSurface: true,
                },
            sessionId,
            2_500,
          ).catch(() => null)) as { data?: string } | null;
          if (typeof cap?.data === 'string' && cap.data.length > 0) {
            if (shotIdx === 0) screenshotBase64 = cap.data;
            else extraScreenshotsBase64.push(cap.data);
          }
        }

        const consoleDiag = this.diagnostics.getConsoleLogs(targetId, { level: 'error', limit: 30 });
        const exceptions = consoleDiag.entries
          .filter((e) => e.level === 'exception')
          .map((e) => redactSecretText(e.text).slice(0, 240))
          .filter(Boolean);
        const consoleErrors = consoleDiag.entries
          .filter((e) => e.level === 'error')
          .map((e) => redactSecretText(e.text).slice(0, 240))
          .filter(Boolean);
        const netDiag = this.diagnostics.getNetworkLogs(targetId, { failedOnly: true, limit: 20 });
        const failedRequests = netDiag.entries.map((e) => ({
          url: redactSecretText(e.url).slice(0, 200),
          ...(e.status !== undefined ? { status: e.status } : {}),
          ...(e.errorText ? { errorText: redactSecretText(e.errorText).slice(0, 120) } : {}),
        }));

        const visibleTextLength = metrics?.visibleTextLength ?? 0;
        const visualElementCount = metrics?.visualElementCount ?? 0;
        const bodyHeight = metrics?.bodyHeight ?? 0;
        const brokenImages = metrics?.brokenImages ?? [];
        const horizontalOverflow = Boolean(metrics?.horizontalOverflow);
        const zeroSizeVisuals = metrics?.zeroSizeVisuals ?? 0;

        const reasons: string[] = [];
        if (exceptions.length > 0) {
          reasons.push(`Uncaught JS exception: ${exceptions.slice(0, 2).join(' | ')}`);
        }
        if (metrics?.readyState === 'complete' && visibleTextLength === 0 && visualElementCount === 0) {
          reasons.push('Page rendered completely blank (0 visible text and 0 visual elements).');
        }
        if (brokenImages.length > 0) {
          reasons.push(`Broken images (${brokenImages.length}): ${brokenImages.slice(0, 2).join(', ')}`);
        }

        return {
          ok: reasons.length === 0,
          exceptions,
          consoleErrors,
          failedRequests,
          brokenImages,
          horizontalOverflow,
          zeroSizeVisuals,
          visibleTextLength,
          visualElementCount,
          bodyHeight,
          width,
          ...(theme ? { theme } : {}),
          ...(gfxMetrics
            ? {
                canvasCount: gfxMetrics.canvasCount,
                nonBlankCanvasCount: gfxMetrics.nonBlankCanvasCount,
                webgpuAvailable: gfxMetrics.webgpuAvailable,
                webglAvailable: gfxMetrics.webglAvailable,
                ...(gfxMetrics.measuredFps !== undefined
                  ? { measuredFps: gfxMetrics.measuredFps }
                  : {}),
              }
            : {}),
          ...(screenshotBase64 ? { screenshotBase64 } : {}),
          ...(screenshotBase64 || extraScreenshotsBase64.length > 0
            ? { screenshotMimeType }
            : {}),
          ...(extraScreenshotsBase64.length > 0 ? { extraScreenshotsBase64 } : {}),
          ...(actionResults.length > 0 ? { actionResults } : {}),
          ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
        };
        } finally {
          if (hasExtraHeaders) {
            await this.sendRaw('Network.setExtraHTTPHeaders', { headers: {} }, sessionId, 1_000).catch(() => undefined);
          }
        }
      },
    );
  }

  async stop(graceMs?: number): Promise<void> {
    this.lifecycleGeneration += 1;
    if (typeof graceMs === 'number' && Number.isFinite(graceMs)) {
      this.pendingStopGraceMs =
        this.pendingStopGraceMs === undefined
          ? graceMs
          : Math.min(this.pendingStopGraceMs, graceMs);
    }
    this.clearIdleTimer();
    this.clearDeferredScreencastAck();
    this.clearScreencastRestartTimer();
    this.screencastGeneration += 1;
    this.screencastWorkerPool.shutdown();
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }

      const ws = this.ws;
      const browser = this.browser;
      // Clear this.browser before best-effort CDP teardown so an immediate server-side
      // WebSocket close during Browser.close does not trigger a duplicate stop().
      this.browser = null;

      // Best-effort graceful stop of screencast & browser within a short shared budget
      // so browser.stop() always runs well before Hub shutdown's 500ms step timeout.
      if (ws && ws.readyState === WebSocket.OPEN) {
        const cdpTeardownDeadline = performance.now() + STOP_CDP_TEARDOWN_BUDGET_MS;
        let cdpBudgetExhausted = false;
        if (this.screencastSessionId) {
          const remainingMs = Math.ceil(cdpTeardownDeadline - performance.now());
          if (remainingMs > 0) {
            await this.sendRaw('Page.stopScreencast', {}, this.screencastSessionId, remainingMs).catch(
              (err) => {
                if (err instanceof Error && /timed out/i.test(err.message)) {
                  cdpBudgetExhausted = true;
                }
              },
            );
          } else {
            cdpBudgetExhausted = true;
          }
        }
        const remainingMs = Math.ceil(cdpTeardownDeadline - performance.now());
        if (!cdpBudgetExhausted && remainingMs > 0) {
          await this.sendRaw('Browser.close', {}, undefined, remainingMs).catch(() => undefined);
        }
      }

      this.cleanupDisconnectedState();

      if (ws) {
        try {
          ws.close();
        } catch {
          // Ignore
        }
      }

      if (browser) {
        await browser.stop(this.pendingStopGraceMs ?? graceMs).catch(() => undefined);
      }
      if (this.disconnectCleanupPromise) {
        await this.disconnectCleanupPromise.catch(() => undefined);
      }
    })().finally(() => {
      this.stopPromise = null;
      this.pendingStopGraceMs = undefined;
    });
    return this.stopPromise;
  }

  private sendRaw(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = this.commandTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(createStaleAbortError(`cdp:${method}`, signal, this.epochFence));
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket is not connected (method=${method})`));
    }
    const id = this.nextCmdId++;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        cleanup();
        entry.reject(createStaleAbortError(`cdp:${method}`, signal!, this.epochFence));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { method, resolve, reject, timer, cleanup });
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        ws.send(JSON.stringify(payload), (err) => {
          if (err) {
            const entry = this.pending.get(id);
            if (entry) {
              this.pending.delete(id);
              clearTimeout(entry.timer);
              entry.cleanup?.();
              entry.reject(new Error(`CDP send failed (${method}): ${err.message}`));
            }
          }
        });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleWsMessage(raw: RawData): void {
    // Fast-path pre-check: screen raw Page.screencastFrame buffers before full UTF-8
    // conversion or JSON.parse so backpressured frames cost near-zero main-loop CPU
    // and active frames offload JSON parsing + base64 JPEG decoding to a worker thread.
    const precheck = inspectRawScreencastFrame(raw);
    if (precheck) {
      this.handleFastPathScreencastFrame(precheck);
      return;
    }

    // Fast-path pre-filter: drop ignored CDP events (e.g. Network.dataReceived,
    // Network.*ExtraInfo, Network.loadingFinished) from the first 96 bytes before
    // full UTF-8 decoding or JSON.parse on the Node main thread.
    if (shouldDropIgnoredRawCdpEventFrame(raw)) {
      return;
    }

    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
      result?: unknown;
      error?: { code?: number; message?: string; data?: string };
    };
    try {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.from(raw).toString('utf8');
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.cleanup?.();
      if (msg.error) {
        const detail = msg.error.data ? ` (${msg.error.data})` : '';
        pending.reject(
          new Error(`CDP ${pending.method} failed: ${msg.error.message ?? 'unknown error'}${detail}`),
        );
      } else {
        pending.resolve(msg.result ?? {});
      }
      return;
    }

    if (typeof msg.method === 'string') {
      this.handleCdpEvent(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  private handleCdpEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): void {
    switch (method) {
      case 'Browser.downloadWillBegin': {
        // Defense-in-depth against runtime symlink swap on downloadsDir after startup
        const guid = typeof params.guid === 'string' ? params.guid : '';
        const checked = resolveSafeHostBrowserDownloadsDir(this.downloadsDir, this.spaceDir, {
          platform: this.platform,
          createMissing: false,
        });
        if (!checked.ok) {
          if (guid) {
            void this.sendRaw('Browser.cancelDownload', { guid }).catch(() => undefined);
          }
          void this.sendRaw('Browser.setDownloadBehavior', {
            behavior: 'deny',
            eventsEnabled: true,
          }).catch(() => undefined);
          return;
        }
        if (guid) {
          const rawSuggested =
            typeof params.suggestedFilename === 'string' ? params.suggestedFilename.trim() : '';
          const safeName = basename(rawSuggested.replace(/\\/g, '/')) || 'download';
          this.pendingDownloads.set(guid, safeName.slice(0, 160));
        }
        return;
      }
      case 'Browser.downloadProgress': {
        const guid = typeof params.guid === 'string' ? params.guid : '';
        const state = typeof params.state === 'string' ? params.state : '';
        if (!guid) return;
        if (state === 'completed') {
          const filename = this.pendingDownloads.get(guid) ?? 'download';
          this.pendingDownloads.delete(guid);
          this.lastDownload = {
            id: guid,
            filename,
            completedAt: Date.now(),
          };
          this.emitState();
        } else if (state === 'canceled') {
          this.pendingDownloads.delete(guid);
        }
        return;
      }
      case 'Target.attachedToTarget': {
        this.onAttachedToTarget(
          params as {
            sessionId?: string;
            targetInfo?: CdpTargetInfo;
            waitingForDebugger?: boolean;
          },
        );
        return;
      }
      case 'Target.detachedFromTarget': {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : undefined;
        if (sid) {
          const tid = this.sessionToTarget.get(sid);
          this.sessionToTarget.delete(sid);
          this.sessionReady.delete(sid);
          if (tid && this.targetToSession.get(tid) === sid) {
            this.targetToSession.delete(tid);
          }
          if (tid && this.offscreenProbeTargets.has(tid)) {
            this.resolveOffscreenLoadWaiter(tid, 'destroyed');
          }
          if (this.screencastSessionId === sid) {
            this.screencastSessionId = null;
            this.screencastTargetId = null;
            if (this.frameSubscribers.size > 0 && this.activeTabId) {
              void this.syncScreencast();
            }
          }
        }
        return;
      }
      case 'Target.targetCreated': {
        const info = params.targetInfo as CdpTargetInfo | undefined;
        if (info?.type === 'page' && info.targetId && !info.url?.startsWith('devtools://')) {
          if (
            this.closingTargets.has(info.targetId) ||
            this.offscreenProbeTargets.has(info.targetId) ||
            info.url?.includes('__hi0_offscreen_probe=1')
          ) {
            if (info.url?.includes('__hi0_offscreen_probe=1')) {
              this.offscreenProbeTargets.add(info.targetId);
            }
            return;
          }
          if (isForbiddenHostBrowserTargetUrl(info.url)) {
            this.neutralizeForbiddenTarget(info.targetId);
            return;
          }
          const existing = this.tabs.get(info.targetId);
          if (!existing) {
            this.tabs.set(info.targetId, {
              targetId: info.targetId,
              title: info.title ?? '',
              url: info.url ?? 'about:blank',
              canGoBack: false,
              canGoForward: false,
              historyDirty: true,
              historyRevision: 1,
            });
            if (!this.activeTabId) {
              this.activeTabId = info.targetId;
            }
            this.emitState();
          } else if (info.url !== undefined && info.url !== existing.url) {
            existing.url = info.url;
            this.markTabHistoryDirty(existing);
            this.emitState();
          }
        }
        return;
      }
      case 'Target.targetInfoChanged': {
        const info = params.targetInfo as CdpTargetInfo | undefined;
        if (info?.type === 'page' && info.targetId && !info.url?.startsWith('devtools://')) {
          if (
            this.closingTargets.has(info.targetId) ||
            this.offscreenProbeTargets.has(info.targetId) ||
            info.url?.includes('__hi0_offscreen_probe=1')
          ) {
            if (info.url?.includes('__hi0_offscreen_probe=1')) {
              this.offscreenProbeTargets.add(info.targetId);
            }
            return;
          }
          if (isForbiddenHostBrowserTargetUrl(info.url)) {
            this.neutralizeForbiddenTarget(info.targetId);
            return;
          }
          const existing = this.tabs.get(info.targetId);
          if (existing) {
            const nextTitle = info.title ?? existing.title;
            const nextUrl = info.url ?? existing.url;
            const urlChanged = existing.url !== nextUrl;
            const changed = existing.title !== nextTitle || urlChanged;
            existing.title = nextTitle;
            existing.url = nextUrl;
            if (urlChanged) {
              this.markTabHistoryDirty(existing);
            }
            if (changed) this.emitState();
          } else {
            this.tabs.set(info.targetId, {
              targetId: info.targetId,
              title: info.title ?? '',
              url: info.url ?? 'about:blank',
              canGoBack: false,
              canGoForward: false,
              historyDirty: true,
              historyRevision: 1,
            });
            this.emitState();
          }
        }
        return;
      }
      case 'Target.targetDestroyed': {
        const tid = typeof params.targetId === 'string' ? params.targetId : undefined;
        if (tid) {
          this.resolveOffscreenLoadWaiter(tid, 'destroyed');
          this.offscreenLoadedTargets.delete(tid);
          this.offscreenProbeMainFrames.delete(tid);
          this.closingTargets.delete(tid);
          this.offscreenProbeTargets.delete(tid);
          this.tabViewportSig.delete(tid);
          this.targetColorScheme.delete(tid);
        }
        if (tid && this.tabs.has(tid)) {
          const doomed = this.tabs.get(tid);
          if (doomed?.loadingTimer) {
            clearTimeout(doomed.loadingTimer);
            doomed.loadingTimer = undefined;
          }
          this.tabs.delete(tid);
          this.tabViewportSig.delete(tid);
          this.tabSnapshots.delete(tid);
          this.tabSnapshotInFlight.delete(tid);
          this.tabHistoryRefreshInFlight.delete(tid);
          this.clearTabSnapshotSettleTimer(tid);
          this.diagnostics.deleteTarget(tid);
          const sid = this.targetToSession.get(tid);
          if (sid) {
            this.targetToSession.delete(tid);
            this.sessionToTarget.delete(sid);
            this.sessionReady.delete(sid);
          }
          if (this.screencastTargetId === tid) {
            this.screencastSessionId = null;
            this.screencastTargetId = null;
          }
          if (this.activeTabId === tid) {
            const next = this.tabs.keys().next().value as string | undefined;
            this.activeTabId = next ?? null;
            if (this.frameSubscribers.size > 0) {
              void this.syncScreencast();
            }
          }
          this.emitNavigationInvalidation({
            targetId: tid,
            reason: 'target-destroyed',
          });
          this.emitState();
        }
        return;
      }
      case 'Fetch.requestPaused': {
        // Hard security fence: every paused request matches a forbidden local/internal URL pattern.
        const requestId = typeof params.requestId === 'string' ? params.requestId : null;
        if (requestId && sessionId) {
          void this.sendRaw(
            'Fetch.failRequest',
            { requestId, errorReason: 'BlockedByClient' },
            sessionId,
            5_000,
          ).catch(() => undefined);
        }
        return;
      }
      case 'Page.frameStartedLoading': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
        const tab = tid ? this.tabs.get(tid) : undefined;
        if (tab && (!tab.mainFrameId || !frameId || frameId === tab.mainFrameId)) {
          if (!tab.mainFrameId && frameId) {
            tab.mainFrameId = frameId;
          }
          if (tid) {
            this.clearTabSnapshotSettleTimer(tid);
          }
          if (this.setTabLoading(tab, true)) {
            this.emitState();
          }
        }
        return;
      }
      case 'Page.frameStoppedLoading':
      case 'Page.loadEventFired': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        const frameId = typeof params.frameId === 'string' ? params.frameId : undefined;
        if (tid && this.offscreenProbeTargets.has(tid)) {
          const mainFrameId = this.offscreenProbeMainFrames.get(tid);
          if (
            method === 'Page.loadEventFired' ||
            !frameId ||
            !mainFrameId ||
            frameId === mainFrameId
          ) {
            this.offscreenLoadedTargets.add(tid);
            this.resolveOffscreenLoadWaiter(
              tid,
              method === 'Page.loadEventFired' ? 'load' : 'stopped',
            );
          }
          return;
        }
        const tab = tid ? this.tabs.get(tid) : undefined;
        if (tid && tab && (!frameId || !tab.mainFrameId || frameId === tab.mainFrameId)) {
          if (this.setTabLoading(tab, false)) {
            this.emitState();
          }
          if (
            this.hasActiveUiSubscribers() &&
            tab.url &&
            tab.url !== 'about:blank' &&
            (tid !== this.screencastTargetId || !this.tabSnapshots.has(tid))
          ) {
            this.scheduleBackgroundLoadSnapshot(tid);
          }
        }
        return;
      }
      case 'Page.frameNavigated': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        const frame = params.frame as { id?: string; parentId?: string; url?: string } | undefined;
        if (tid && frame && !frame.parentId && typeof frame.url === 'string') {
          if (isForbiddenHostBrowserTargetUrl(frame.url)) {
            this.emitNavigationInvalidation({
              targetId: tid,
              reason: 'frame-navigated',
              ...(typeof frame.id === 'string' && frame.id ? { frameId: frame.id } : {}),
              url: frame.url,
            });
            this.neutralizeForbiddenTarget(tid, sessionId);
            return;
          }
          if (this.offscreenProbeTargets.has(tid)) {
            if (typeof frame.id === 'string' && frame.id) {
              this.offscreenProbeMainFrames.set(tid, frame.id);
            }
            return;
          }
          const tab = this.tabs.get(tid);
          if (tab) {
            if (typeof frame.id === 'string' && frame.id) {
              tab.mainFrameId = frame.id;
            }
            tab.url = frame.url;
            this.markTabHistoryDirty(tab);
            // Cross-origin redirects (e.g. news -> SSO/CAPTCHA challenge) can swap Chromium renderer
            // compositors and drop emulated device metrics; invalidate and re-sync immediately.
            this.tabViewportSig.delete(tid);
            if (tid === this.activeTabId) {
              this.screencastSelfHealState = { key: '', count: 0 };
              void this.syncTabViewportIfStale(tid, sessionId, 1_500);
            }
            this.diagnostics.onTopFrameNavigated(tid);
            this.emitNavigationInvalidation({
              targetId: tid,
              reason: 'frame-navigated',
              ...(tab.mainFrameId ? { frameId: tab.mainFrameId } : {}),
              url: frame.url,
            });
            void this.refreshTabHistoryFlags(tid).finally(() => this.emitState());
          }
        }
        return;
      }
      case 'Page.navigatedWithinDocument': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        const url = typeof params.url === 'string' ? params.url : undefined;
        if (tid && url) {
          const tab = this.tabs.get(tid);
          if (tab) {
            tab.url = url;
            this.markTabHistoryDirty(tab);
            void this.refreshTabHistoryFlags(tid).finally(() => this.emitState());
          }
        }
        return;
      }
      case 'Page.screencastFrame': {
        this.handleScreencastFrame(params, sessionId);
        return;
      }
      case 'Runtime.executionContextsCleared': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid && this.tabs.has(tid)) {
          this.tabViewportSig.delete(tid);
          if (tid === this.activeTabId) {
            void this.syncTabViewportIfStale(tid, sessionId, 1_500);
          }
          this.emitNavigationInvalidation({
            targetId: tid,
            reason: 'execution-contexts-cleared',
          });
        }
        return;
      }
      case 'Runtime.consoleAPICalled': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid) {
          this.diagnostics.recordConsoleApiCalled(tid, params);
        }
        return;
      }
      case 'Runtime.exceptionThrown': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid) {
          this.diagnostics.recordExceptionThrown(tid, params);
        }
        return;
      }
      case 'Network.requestWillBeSent': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid) {
          this.diagnostics.recordRequestWillBeSent(tid, params);
        }
        return;
      }
      case 'Network.responseReceived': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid) {
          this.diagnostics.recordResponseReceived(tid, params);
        }
        return;
      }
      case 'Network.loadingFailed': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId);
        if (tid) {
          this.diagnostics.recordLoadingFailed(tid, params);
        }
        return;
      }
      case 'Runtime.bindingCalled': {
        const name = typeof params.name === 'string' ? params.name : '';
        const payload = typeof params.payload === 'string' ? params.payload : '';
        if (name) {
          const handler = this.runtimeBindingHandlers.get(name);
          if (handler) {
            try {
              handler(payload, sessionId);
            } catch {
              // Isolate per-run binding handler errors
            }
          }
        }
        return;
      }
      case 'Page.javascriptDialogOpening': {
        if (!sessionId) return;
        const tid = this.sessionToTarget.get(sessionId) ?? this.activeTabId;
        const { policy } = tid
          ? this.diagnostics.recordDialogOpening(tid, params)
          : { policy: this.diagnostics.getDialogPolicy() };
        // Always auto-handle native JS dialogs immediately so Runtime.evaluate & CDP batches never deadlock.
        void this.sendRaw(
          'Page.handleJavaScriptDialog',
          {
            accept: policy.action === 'accept',
            ...(policy.action === 'accept' && policy.promptText !== undefined
              ? { promptText: policy.promptText }
              : {}),
          },
          sessionId,
          5_000,
        ).catch(() => undefined);
        return;
      }
      default:
        return;
    }
  }

  /**
   * Defense-in-depth fallback: if any page target somehow enters a forbidden internal
   * scheme (e.g. Chromium's WebUIURLLoaderFactory bypassing Fetch.enable), immediately
   * stop loading and redirect back to `about:blank` (or close a rogue extra popup).
   */
  private neutralizeForbiddenTarget(targetId: string, sessionId?: string): void {
    if (!this.isRunning() || this.neutralizingTargets.has(targetId)) return;
    this.neutralizingTargets.add(targetId);

    const sid = sessionId ?? this.targetToSession.get(targetId);
    const task = (async () => {
      if (!this.tabs.has(targetId) && this.tabs.size > 0) {
        await this.sendRaw('Target.closeTarget', { targetId }, undefined, 3_000).catch(() => undefined);
        return;
      }
      const targetSid = sid ?? (await this.waitForTargetSession(targetId, 2_000).catch(() => null));
      if (!targetSid) {
        if (this.tabs.size > 1) {
          await this.sendRaw('Target.closeTarget', { targetId }, undefined, 3_000).catch(() => undefined);
        }
        return;
      }
      await this.sendRaw('Page.stopLoading', {}, targetSid, 2_000).catch(() => undefined);
      await this.sendRaw('Page.navigate', { url: 'about:blank' }, targetSid, 3_000).catch(() => undefined);
      const tab = this.tabs.get(targetId);
      if (tab) {
        tab.url = 'about:blank';
        tab.title = '';
        this.markTabHistoryDirty(tab);
        this.emitState();
      }
    })();

    void task.finally(() => {
      this.neutralizingTargets.delete(targetId);
    });
  }

  private onAttachedToTarget(params: {
    sessionId?: string;
    targetInfo?: CdpTargetInfo;
    waitingForDebugger?: boolean;
  }): void {
    const sessionId = params.sessionId;
    const info = params.targetInfo;
    if (!sessionId || !info?.targetId) return;

    if (this.sessionReady.has(sessionId)) {
      if (params.waitingForDebugger) {
        void this.sendRaw('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
      }
      return;
    }

    const targetId = info.targetId;
    const isOffscreenProbe =
      this.offscreenProbeTargets.has(targetId) ||
      Boolean(info.url?.includes('__hi0_offscreen_probe=1'));
    if (isOffscreenProbe) {
      this.offscreenProbeTargets.add(targetId);
    }
    this.sessionToTarget.set(sessionId, targetId);
    if (info.type === 'page' && !info.url?.startsWith('devtools://')) {
      this.targetToSession.set(targetId, sessionId);
      if (!isOffscreenProbe) {
        const existing = this.tabs.get(targetId);
        if (!existing) {
          this.tabs.set(targetId, {
            targetId,
            title: info.title ?? '',
            url: info.url ?? 'about:blank',
            canGoBack: false,
            canGoForward: false,
            historyDirty: true,
            historyRevision: 1,
          });
        } else if (info.url !== undefined && info.url !== existing.url) {
          existing.url = info.url;
          this.markTabHistoryDirty(existing);
        }
        if (!this.activeTabId) {
          this.activeTabId = targetId;
        }
      }
    }

    const ready = this.installTargetSecurityFence(
      sessionId,
      info,
      Boolean(params.waitingForDebugger),
    );
    this.sessionReady.set(sessionId, ready);
    if (!isOffscreenProbe && info.type === 'page' && !info.url?.startsWith('devtools://')) {
      void ready.then(() => {
        if (
          this.isRunning() &&
          this.activeTabId === targetId &&
          this.frameSubscribers.size > 0 &&
          this.screencastSessionId !== sessionId
        ) {
          void this.syncScreencast();
        }
      });
    }
  }

  /**
   * Install the mandatory per-target security fence BEFORE `Runtime.runIfWaitingForDebugger`:
   * 1. `Fetch.enable` blocking file://, chrome://, chrome-extension://, devtools://, view-source:*
   * 2. `Page.enable` + `Page.setInterceptFileChooserDialog({ enabled: true })` (page targets)
   * 3. Viewport device metrics emulation matching current HostBrowserViewport (page targets)
   * 4. `Runtime.runIfWaitingForDebugger` to safely resume execution
   */
  private async installTargetSecurityFence(
    sessionId: string,
    info: CdpTargetInfo,
    waitingForDebugger: boolean,
  ): Promise<void> {
    try {
      const setupCalls: Promise<unknown>[] = [];

      // Layer 1: Block forbidden local/internal URL schemes on EVERY target (pages, iframes, workers)
      setupCalls.push(
        this.sendRaw(
          'Fetch.enable',
          { patterns: HOST_BROWSER_BLOCKED_FETCH_PATTERNS as unknown as Record<string, unknown>[] },
          sessionId,
        ).catch(() => undefined),
      );

      // Layer 1b: Normalize `HeadlessChrome/` -> `Chrome/` UA with full UA-CH metadata so Sec-CH-UA stays intact
      if (this.normalizedUaOverride) {
        setupCalls.push(
          this.sendRaw(
            'Emulation.setUserAgentOverride',
            this.normalizedUaOverride as unknown as Record<string, unknown>,
            sessionId,
            5_000,
          ).catch(() => undefined),
        );
      }

      if (info.type === 'page') {
        // Layer 2: Auto-attach child OOPIFs & dedicated workers paused so they inherit Fetch fence
        setupCalls.push(
          this.sendRaw(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            sessionId,
          ).catch(() => undefined),
        );

        // Layer 3: Enable Page, Runtime, and Network domains & intercept native OS file chooser dialogs
        setupCalls.push(this.sendRaw('Page.enable', {}, sessionId).catch(() => undefined));
        setupCalls.push(this.sendRaw('Runtime.enable', {}, sessionId).catch(() => undefined));
        setupCalls.push(
          this.sendRaw(
            'Network.enable',
            { maxPostDataSize: 0, maxTotalBufferSize: 0, maxResourceBufferSize: 0 },
            sessionId,
          ).catch(() => undefined),
        );
        setupCalls.push(
          this.sendRaw('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId).catch(
            () => undefined,
          ),
        );

        // Layer 4: Align viewport metrics & preferred color scheme immediately
        const vpSig = this.currentViewportSig();
        setupCalls.push(
          this.sendRaw(
            'Emulation.setDeviceMetricsOverride',
            {
              width: this.viewport.width,
              height: this.viewport.height,
              deviceScaleFactor: this.viewport.dpr,
              mobile: false,
            },
            sessionId,
          )
            .then(() => {
              this.tabViewportSig.set(info.targetId, vpSig);
            })
            .catch(() => undefined),
        );
        if (this.colorScheme) {
          const appliedColorScheme = this.colorScheme;
          setupCalls.push(
            this.sendRaw(
              'Emulation.setEmulatedMedia',
              { features: [{ name: 'prefers-color-scheme', value: appliedColorScheme }] },
              sessionId,
              5_000,
            )
              .then(() => {
                this.targetColorScheme.set(info.targetId, appliedColorScheme);
              })
              .catch(() => undefined),
          );
        }
      }

      await Promise.all(setupCalls);
    } finally {
      if (waitingForDebugger) {
        await this.sendRaw('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
      }
    }
  }

  private async waitForTargetSession(targetId: string, timeoutMs = 5_000): Promise<string> {
    const existing = this.targetToSession.get(targetId);
    if (existing) {
      const ready = this.sessionReady.get(existing);
      if (ready) await ready;
      return existing;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && this.isRunning()) {
      const sid = this.targetToSession.get(targetId);
      if (sid) {
        const ready = this.sessionReady.get(sid);
        if (ready) await ready;
        return sid;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    // Fallback: explicitly attach if auto-attach raced
    const attached = (await this.sendRaw(
      'Target.attachToTarget',
      {
        targetId,
        flatten: true,
      },
      undefined,
      timeoutMs,
    )) as { sessionId?: string };
    if (!attached.sessionId) {
      throw new Error(`Unable to attach CDP session for target ${targetId}`);
    }
    if (!this.sessionReady.has(attached.sessionId)) {
      const tab = this.tabs.get(targetId);
      this.onAttachedToTarget({
        sessionId: attached.sessionId,
        targetInfo: {
          targetId,
          type: 'page',
          title: tab?.title ?? '',
          url: tab?.url ?? 'about:blank',
        },
        waitingForDebugger: false,
      });
    }
    const ready = this.sessionReady.get(attached.sessionId);
    if (ready) await ready;
    return attached.sessionId;
  }

  private normalizeOptionalTimeoutMs(timeoutMs?: number): number | undefined {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return Math.max(1, Math.floor(timeoutMs));
    }
    return undefined;
  }

  private async resolveActiveOrTargetSession(
    targetId?: string,
    timeoutMs?: number,
    owner?: HostBrowserTabOwnerOptions,
  ): Promise<{ targetId: string; sessionId: string }> {
    let tid = targetId && targetId.trim() ? targetId.trim() : null;
    if (!tid) {
      const ownerKey = this.resolveOwnerKey(owner);
      if (ownerKey) {
        tid = this.findLiveTabForOwnerKey(ownerKey);
      }
    }
    if (!tid) {
      tid = this.activeTabId;
    }
    if (!tid || !this.tabs.has(tid)) {
      tid = (this.tabs.keys().next().value as string | undefined) ?? null;
    }
    if (!tid) {
      // No open page target left; create a clean about:blank page
      const created = (await this.sendRaw(
        'Target.createTarget',
        { url: 'about:blank' },
        undefined,
        timeoutMs,
      )) as {
        targetId: string;
      };
      tid = created.targetId;
      this.activeTabId = tid;
    }
    const sessionId = await this.waitForTargetSession(tid, timeoutMs);
    await this.syncTabViewportIfStale(tid, sessionId, timeoutMs);
    return { targetId: tid, sessionId };
  }

  private markTabHistoryDirty(tab: TrackedTab): void {
    tab.historyDirty = true;
    tab.historyRevision = (tab.historyRevision ?? 0) + 1;
  }

  private refreshTabHistoryFlags(targetId: string): Promise<void> {
    const existing = this.tabHistoryRefreshInFlight.get(targetId);
    if (existing) {
      return existing;
    }
    const sid = this.targetToSession.get(targetId);
    const tab = this.tabs.get(targetId);
    if (!sid || !tab || !this.isRunning()) {
      return Promise.resolve();
    }

    const task = (async () => {
      for (let pass = 0; pass < 3; pass += 1) {
        const currentSid = this.targetToSession.get(targetId);
        const currentTab = this.tabs.get(targetId);
        if (!currentSid || !currentTab || !this.isRunning()) {
          return;
        }
        const startRevision = currentTab.historyRevision ?? 0;
        try {
          const hist = (await this.sendRaw('Page.getNavigationHistory', {}, currentSid, 3_000)) as {
            currentIndex?: number;
            entries?: Array<{ id: number; url?: string; title?: string }>;
          };
          if (this.tabs.get(targetId) !== currentTab) {
            return;
          }
          const idx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
          const entries = Array.isArray(hist.entries) ? hist.entries : [];
          const current = entries[idx];
          const currentUrl = (current?.url ?? currentTab.url ?? '').trim().toLowerCase();
          const isCurrentBlankOrNewTab =
            !currentUrl || currentUrl === 'about:blank' || currentUrl.includes('/new-tab');
          currentTab.canGoBack =
            idx > 0 &&
            entries.slice(0, idx).some((entry) => {
              const u = (entry?.url ?? '').trim().toLowerCase();
              if (!u || u === 'about:blank') return false;
              if (isCurrentBlankOrNewTab && u.includes('/new-tab')) return false;
              return true;
            });
          currentTab.canGoForward = idx >= 0 && idx < entries.length - 1;
          if (current?.url && !currentTab.url) currentTab.url = current.url;
          if (current?.title && !currentTab.title) currentTab.title = current.title;

          if ((currentTab.historyRevision ?? 0) === startRevision) {
            currentTab.historyDirty = false;
            return;
          }
        } catch {
          // Ignore transient navigation/close errors; keep historyDirty=true so next listTabs retries.
          return;
        }
      }
    })().finally(() => {
      if (this.tabHistoryRefreshInFlight.get(targetId) === task) {
        this.tabHistoryRefreshInFlight.delete(targetId);
      }
    });

    this.tabHistoryRefreshInFlight.set(targetId, task);
    return task;
  }

  // ---------------------------------------------------------------------------
  // McpVmController-compatible CDP API
  // ---------------------------------------------------------------------------

  private static isStaleTargetError(message: string): boolean {
    return /no target with given id|target closed|target .*not found|session with given id|not attached to an active page/i.test(
      message,
    );
  }

  private snapshotCdpTargets(): CdpTarget[] {
    const out: CdpTarget[] = [];
    for (const t of this.snapshotTabs()) {
      if (!t.targetId) continue;
      if (this.closingTargets.has(t.targetId)) continue;
      if (t.url.startsWith('devtools://')) continue;
      if (
        this.offscreenProbeTargets.has(t.targetId) ||
        t.url.includes('__hi0_offscreen_probe=1')
      ) {
        continue;
      }
      out.push({
        targetId: t.targetId,
        type: 'page',
        title: t.title,
        url: t.url,
        attached: this.targetToSession.has(t.targetId),
        tabId: t.id,
        appId: t.appId,
      });
    }
    return out;
  }

  private async fetchLiveCdpTargets(timeoutMs?: number): Promise<CdpTarget[]> {
    if (!this.isRunning()) {
      return [];
    }
    try {
      const res = (await this.sendRaw('Target.getTargets', {}, undefined, timeoutMs)) as {
        targetInfos?: CdpTargetInfo[];
      };
      const infos = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
      const out: CdpTarget[] = [];
      const liveIds = new Set<string>();
      for (const info of infos) {
        if (info.type !== 'page' || !info.targetId) continue;
        if (this.closingTargets.has(info.targetId)) continue;
        if (info.url?.startsWith('devtools://')) continue;
        if (
          this.offscreenProbeTargets.has(info.targetId) ||
          info.url?.includes('__hi0_offscreen_probe=1')
        ) {
          continue;
        }
        liveIds.add(info.targetId);
        const tab = this.tabs.get(info.targetId);
        if (tab) {
          const nextUrl = info.url ?? tab.url;
          if (nextUrl !== tab.url) {
            this.markTabHistoryDirty(tab);
          }
          tab.title = info.title ?? tab.title;
          tab.url = nextUrl;
        } else if (!isForbiddenHostBrowserTargetUrl(info.url)) {
          this.tabs.set(info.targetId, {
            targetId: info.targetId,
            title: info.title ?? '',
            url: info.url ?? 'about:blank',
            canGoBack: false,
            canGoForward: false,
            historyDirty: true,
            historyRevision: 1,
          });
        }
        out.push({
          targetId: info.targetId,
          type: info.type,
          title: info.title ?? '',
          url: info.url ?? '',
          attached: this.targetToSession.has(info.targetId),
          tabId: info.targetId,
          appId: toAppId(info.targetId),
        });
      }
      for (const tid of [...this.tabs.keys()]) {
        if (!liveIds.has(tid)) {
          this.tabs.delete(tid);
          this.tabHistoryRefreshInFlight.delete(tid);
        }
      }
      if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
        this.activeTabId = (this.tabs.keys().next().value as string | undefined) ?? null;
      }
      return out;
    } catch {
      return this.snapshotCdpTargets();
    }
  }

  /**
   * Synchronously check whether a CDP targetId is currently tracked by this running host browser.
   * Excludes closing targets and internal offscreen probe targets.
   */
  hasTrackedTarget(targetId: string): boolean {
    if (!this.isRunning() || !targetId) {
      return false;
    }
    if (this.closingTargets.has(targetId) || this.offscreenProbeTargets.has(targetId)) {
      return false;
    }
    return this.tabs.has(targetId) || this.targetToSession.has(targetId);
  }

  /**
   * Synchronously read the tracked top-level frame ID for a tab (or the active tab when omitted).
   * Returns `null` when the browser is not running, the tab is untracked/closing, or no mainFrameId
   * has been observed yet.
   */
  getMainFrameId(targetId?: string): string | null {
    if (!this.isRunning()) {
      return null;
    }
    const cleanId = typeof targetId === 'string' ? targetId.trim() : '';
    const resolvedTid = cleanId || this.activeTabId;
    if (!resolvedTid) {
      return null;
    }
    if (this.closingTargets.has(resolvedTid) || this.offscreenProbeTargets.has(resolvedTid)) {
      return null;
    }
    const frameId = this.tabs.get(resolvedTid)?.mainFrameId;
    return typeof frameId === 'string' && frameId.length > 0 ? frameId : null;
  }

  /**
   * List live CDP page targets. Serves from the event-synced `this.tabs` registry when running and
   * populated, falling back to a live `Target.getTargets` RPC on cold start or `forceRefresh: true`.
   * Does NOT lazy-start Chrome when idle (0 MB when idle).
   */
  async cdpTargets(options?: CdpCallOptions & { forceRefresh?: boolean }): Promise<CdpTarget[]> {
    if (!this.isRunning()) {
      return [];
    }
    this.touchActivity();
    if (!options?.forceRefresh && this.tabs.size > 0) {
      const snapshot = this.snapshotCdpTargets();
      if (snapshot.length > 0) {
        return snapshot;
      }
    }
    return this.fetchLiveCdpTargets(this.normalizeOptionalTimeoutMs(options?.timeoutMs));
  }

  private checkFenceFail(
    fence: EpochFenceContext | undefined,
    operation: string,
  ): { errorCode?: 'STALE_EPOCH'; error: string } | null {
    if (!fence) return null;
    try {
      assertEpochFence(this.epochFence, fence, operation);
      return null;
    } catch (err) {
      return {
        ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private getFencedCdpRuntime(): FencedCdpDispatchRuntime {
    return {
      epochFence: this.epochFence,
      validateCommand: (method, params) =>
        validateHostBrowserCdpCommand(method, params, { isAllowedLoopbackUrl: this.isAllowedLoopbackUrl }),
      getActiveTabId: () => this.activeTabId,
      isRunning: () => this.isRunning(),
      isStaleTargetError: (error) => HostBrowserManager.isStaleTargetError(error),
      normalizeOptionalTimeoutMs: (raw) => this.normalizeOptionalTimeoutMs(raw),
      ensureStarted: () => this.ensureStarted(),
      touchActivity: () => this.touchActivity(),
      resolveActiveOrTargetSession: (tid, timeoutMs, owner) =>
        this.resolveActiveOrTargetSession(tid, timeoutMs, owner),
      sendRaw: (method, params, sessionId, timeoutMs, signal) =>
        this.sendRaw(method, params, sessionId, timeoutMs, signal),
      refreshTargets: async () => {
        await this.cdpTargets({ forceRefresh: true });
      },
    };
  }

  async cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpCommandResult<T>> {
    return executeFencedCdpCommand<T>(this.getFencedCdpRuntime(), method, params, targetId, options);
  }

  async cdpBatch(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpBatchResult> {
    return executeFencedCdpBatch(this.getFencedCdpRuntime(), commands, targetId, options);
  }

  // ---------------------------------------------------------------------------
  // Tab / Navigation / Viewport / Screenshot API
  // ---------------------------------------------------------------------------

  /**
   * Return current tabs without forcing a browser launch when idle.
   */
  async listTabs(): Promise<HostBrowserTabsResponse> {
    return this.reconcileAndListTabs();
  }

  private async reconcileAndListTabs(
    prefetchedTargets?: CdpTarget[],
  ): Promise<HostBrowserTabsResponse> {
    if (!this.isRunning()) {
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId: null,
        tabs: [],
      };
    }

    // Reconcile metadata & dirty history flags against live targets
    try {
      const liveTargets = (prefetchedTargets ?? (await this.fetchLiveCdpTargets())).filter(
        (t) => !this.closingTargets.has(t.targetId),
      );
      const liveIds = new Set(liveTargets.map((t) => t.targetId));
      for (const tid of [...this.tabs.keys()]) {
        if (!liveIds.has(tid)) {
          this.tabs.delete(tid);
          this.tabHistoryRefreshInFlight.delete(tid);
        }
      }
      for (const target of liveTargets) {
        const existing = this.tabs.get(target.targetId);
        if (existing) {
          if (target.url !== existing.url) {
            this.markTabHistoryDirty(existing);
          }
          existing.title = target.title;
          existing.url = target.url;
        } else {
          this.tabs.set(target.targetId, {
            targetId: target.targetId,
            title: target.title,
            url: target.url,
            canGoBack: false,
            canGoForward: false,
            historyDirty: true,
            historyRevision: 1,
          });
        }
      }
      if (this.activeTabId && !this.tabs.has(this.activeTabId)) {
        this.activeTabId = (this.tabs.keys().next().value as string | undefined) ?? null;
      }
      const tabsToRefresh = [...this.tabs.entries()]
        .filter(([tid, tab]) => tab.historyDirty || this.tabHistoryRefreshInFlight.has(tid))
        .map(([tid]) => tid);
      if (tabsToRefresh.length > 0) {
        await Promise.all(tabsToRefresh.map((tid) => this.refreshTabHistoryFlags(tid)));
      }
    } catch {
      // Use cached state if reconciling races with close
    }

    return {
      ok: true,
      backend: 'host-cdp',
      activeTabId: this.activeTabId,
      tabs: this.snapshotTabs(),
    };
  }

  async newTab(
    url?: string,
    options?: { background?: boolean } & HostBrowserTabOwnerOptions & EpochFenceContext,
  ): Promise<HostBrowserTabsResponse> {
    const fence = options?.expectedEpoch !== undefined || options?.signal ? options : undefined;
    const fenceFail = this.checkFenceFail(fence, 'hostBrowser.newTab');
    if (fenceFail) {
      return { ok: false, backend: 'host-cdp', activeTabId: this.isRunning() ? this.activeTabId : null, tabs: this.isRunning() ? this.snapshotTabs() : [], ...fenceFail };
    }
    let targetUrl = 'about:blank';
    if (url !== undefined && url.trim() !== '') {
      const checked = validateHostBrowserNavigationUrl(url, {
        isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
      });
      if (!checked.ok) {
        return {
          ok: false,
          backend: 'host-cdp',
          activeTabId: this.isRunning() ? this.activeTabId : null,
          tabs: this.isRunning() ? this.snapshotTabs() : [],
          error: checked.error,
        };
      }
      targetUrl = checked.url;
    } else {
      const defaultCandidate = this.defaultNewTabUrlFn?.()?.trim() || '';
      if (defaultCandidate) {
        const checkedDefault = validateHostBrowserNavigationUrl(defaultCandidate, {
          isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
        });
        if (checkedDefault.ok) {
          targetUrl = checkedDefault.url;
        }
      }
    }

    const wasRunning = this.isRunning();
    try {
      await (fence
        ? raceWithEpochFence(this.ensureStarted(), this.epochFence, fence, 'hostBrowser.newTab')
        : this.ensureStarted());
      if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.newTab');
      this.lastLaunchFailed = false;
      this.touchActivity();
    } catch (err) {
      if (isStaleEpochError(err)) {
        return {
          ok: false,
          backend: 'host-cdp',
          activeTabId: this.isRunning() ? this.activeTabId : null,
          tabs: this.isRunning() ? this.snapshotTabs() : [],
          errorCode: 'STALE_EPOCH',
          error: err.message,
        };
      }
      this.lastLaunchFailed = true;
      throw err;
    }

    const ownerSessionId =
      typeof options?.ownerSessionId === 'string' && options.ownerSessionId.trim()
        ? options.ownerSessionId.trim()
        : null;
    const ownerClient =
      typeof options?.ownerClient === 'string' && options.ownerClient.trim()
        ? options.ownerClient.trim()
        : null;
    const callerOwnerKey = this.resolveOwnerKey({ ownerSessionId, ownerClient });
    const viewerFocusedOtherOwner = Boolean(
      this.viewerFocusOwner &&
        callerOwnerKey &&
        this.viewerFocusOwner !== callerOwnerKey,
    );

    // If this call just lazy-started the browser with its single fresh about:blank tab,
    // reuse that initial tab instead of spawning a redundant blank tab (unless owned by another desktop).
    let targetId: string;
    const onlyInitialTab =
      !wasRunning &&
      this.tabs.size === 1 &&
      (() => {
        const only = this.tabs.values().next().value as TrackedTab | undefined;
        return (
          only &&
          (!only.url || only.url === 'about:blank') &&
          !only.ownerSessionId &&
          !only.ownerClient
        );
      })();
    const openInBackground =
      (options?.background === true || viewerFocusedOtherOwner) &&
      !onlyInitialTab &&
      this.activeTabId !== null &&
      this.tabs.has(this.activeTabId);

    const composed = fence ? composeEpochSignal(this.epochFence, fence) : null;
    try {
      if (onlyInitialTab) {
        targetId = this.tabs.keys().next().value as string;
        this.setTabOwner(targetId, { ownerSessionId, ownerClient });
        const sessionId = fence
          ? await raceWithEpochFence(this.waitForTargetSession(targetId), this.epochFence, fence, 'hostBrowser.newTab')
          : await this.waitForTargetSession(targetId);
        if (targetUrl !== 'about:blank') {
          if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.newTab');
          await this.sendRaw('Page.navigate', { url: targetUrl }, sessionId, undefined, composed?.signal);
          const tab = this.tabs.get(targetId);
          if (tab) { tab.url = targetUrl; this.markTabHistoryDirty(tab); }
        }
      } else {
        const createParams: Record<string, unknown> = openInBackground
          ? { url: 'about:blank', background: true }
          : { url: 'about:blank' };
        if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.newTab');
        const created = (await this.sendRaw('Target.createTarget', createParams, undefined, undefined, composed?.signal).catch(async (err) => {
          if (isStaleEpochError(err)) throw err;
          return openInBackground
            ? this.sendRaw('Target.createTarget', { url: 'about:blank' }, undefined, undefined, composed?.signal)
            : Promise.reject(new Error('Target.createTarget failed'));
        })) as { targetId: string };
        targetId = created.targetId;
        if (!this.tabs.has(targetId)) {
          this.tabs.set(targetId, { targetId, title: '', url: targetUrl, canGoBack: false, canGoForward: false, historyDirty: true, historyRevision: 1, ownerSessionId, ownerClient });
        } else {
          this.setTabOwner(targetId, { ownerSessionId, ownerClient });
        }
        if (callerOwnerKey) this.lastTargetIdByOwner.set(callerOwnerKey, targetId);
        const sessionId = fence
          ? await raceWithEpochFence(this.waitForTargetSession(targetId), this.epochFence, fence, 'hostBrowser.newTab')
          : await this.waitForTargetSession(targetId);
        if (targetUrl !== 'about:blank') {
          if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.newTab');
          await this.sendRaw('Page.navigate', { url: targetUrl }, sessionId, undefined, composed?.signal);
          const tab = this.tabs.get(targetId);
          if (tab) { tab.url = targetUrl; this.markTabHistoryDirty(tab); }
        }
      }
      if (!openInBackground) {
        if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.newTab');
        this.activeTabId = targetId;
        await this.sendRaw('Target.activateTarget', { targetId }, undefined, undefined, composed?.signal).catch((err) => {
          if (isStaleEpochError(err)) throw err;
        });
        const sid = this.targetToSession.get(targetId);
        if (sid) {
          await this.sendRaw('Page.bringToFront', {}, sid, undefined, composed?.signal).catch((err) => {
            if (isStaleEpochError(err)) throw err;
          });
        }
        if (this.frameSubscribers.size > 0) await this.syncScreencast();
      }
    } catch (err) {
      if (isStaleEpochError(err)) {
        return { ok: false, backend: 'host-cdp', activeTabId: this.isRunning() ? this.activeTabId : null, tabs: this.isRunning() ? this.snapshotTabs() : [], errorCode: 'STALE_EPOCH', error: err.message };
      }
      throw err;
    } finally {
      composed?.dispose();
    }

    const list = await this.listTabs();
    const tab = list.tabs.find((t) => t.targetId === targetId);
    if (targetUrl !== 'about:blank' && tab && (!tab.url || tab.url === 'about:blank')) {
      tab.url = targetUrl;
      const tracked = this.tabs.get(targetId);
      if (tracked && (!tracked.url || tracked.url === 'about:blank')) {
        tracked.url = targetUrl;
      }
    }
    this.emitState();
    return {
      ok: true,
      backend: 'host-cdp',
      tab,
      activeTabId: list.activeTabId,
      tabs: list.tabs,
    };
  }

  async activateTab(targetId: string, fence?: EpochFenceContext): Promise<HostBrowserTabsResponse> {
    const fenceFail = this.checkFenceFail(fence, 'hostBrowser.activateTab');
    if (fenceFail) {
      return { ok: false, backend: 'host-cdp', activeTabId: this.isRunning() ? this.activeTabId : null, tabs: this.isRunning() ? this.snapshotTabs() : [], ...fenceFail };
    }
    if (!this.isRunning()) {
      return {
        ok: false,
        backend: 'host-cdp',
        activeTabId: null,
        tabs: [],
        error: 'Host browser is not running',
      };
    }
    if (!this.tabs.has(targetId)) {
      await this.listTabs();
    }
    if (!this.tabs.has(targetId)) {
      return {
        ok: false,
        backend: 'host-cdp',
        activeTabId: this.activeTabId,
        tabs: this.snapshotTabs(),
        error: `Browser tab ${targetId} not found`,
      };
    }

    this.touchActivity();
    this.activeTabId = targetId;
    await this.sendRaw('Target.activateTarget', { targetId }).catch(() => undefined);
    const sid = await this.waitForTargetSession(targetId).catch(() => null);
    if (sid) {
      await this.syncTabViewportIfStale(targetId, sid);
      await this.sendRaw('Page.bringToFront', {}, sid).catch(() => undefined);
    }

    if (this.frameSubscribers.size > 0) {
      await this.syncScreencast();
    }
    const list = await this.listTabs();
    this.emitState();
    return list;
  }

  async closeTab(targetId: string, fence?: EpochFenceContext): Promise<HostBrowserTabsResponse> {
    const fenceFail = this.checkFenceFail(fence, 'hostBrowser.closeTab');
    if (fenceFail) {
      return { ok: false, backend: 'host-cdp', activeTabId: this.isRunning() ? this.activeTabId : null, tabs: this.isRunning() ? this.snapshotTabs() : [], ...fenceFail };
    }
    if (!this.isRunning()) {
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId: null,
        tabs: [],
      };
    }

    const remainingIds = [...this.tabs.keys()].filter((id) => id !== targetId);
    if (remainingIds.length === 0) {
      return this.closeAll();
    }

    this.touchActivity();
    const prevIndex = [...this.tabs.keys()].indexOf(targetId);
    this.closingTargets.add(targetId);
    await this.sendRaw('Target.closeTarget', { targetId }).catch(() => undefined);
    const hadTab = this.tabs.delete(targetId);
    for (const [ownerKey, tid] of this.lastTargetIdByOwner.entries()) {
      if (tid === targetId) {
        this.lastTargetIdByOwner.delete(ownerKey);
      }
    }
    this.tabViewportSig.delete(targetId);
    this.tabSnapshots.delete(targetId);
    this.tabSnapshotInFlight.delete(targetId);
    this.tabHistoryRefreshInFlight.delete(targetId);
    this.clearTabSnapshotSettleTimer(targetId);

    const closedSid = this.targetToSession.get(targetId);
    if (closedSid) {
      this.targetToSession.delete(targetId);
      this.sessionToTarget.delete(closedSid);
      this.sessionReady.delete(closedSid);
    }
    if (hadTab || closedSid) {
      this.emitNavigationInvalidation({
        targetId,
        ...(closedSid ? { sessionId: closedSid } : {}),
        reason: 'target-destroyed',
      });
    }
    if (this.screencastTargetId === targetId) {
      this.screencastSessionId = null;
      this.screencastTargetId = null;
    }

    if (this.activeTabId === targetId) {
      const nextIdx = Math.min(Math.max(prevIndex, 0), remainingIds.length - 1);
      const nextId = remainingIds[nextIdx] ?? null;
      this.activeTabId = nextId;
      if (nextId) {
        await this.sendRaw('Target.activateTarget', { targetId: nextId }).catch(() => undefined);
        const nextSid = this.targetToSession.get(nextId);
        if (nextSid) {
          await this.syncTabViewportIfStale(nextId, nextSid);
        }
      }
      if (this.frameSubscribers.size > 0) {
        await this.syncScreencast();
      }
    }

    // Wait briefly for Chromium to finish destroying the closed target so subsequent
    // Target.getTargets reconciliations do not briefly see a dying target.
    const destroyDeadline = Date.now() + 600;
    let finalTargets: CdpTarget[] | null = null;
    while (this.closingTargets.has(targetId) && Date.now() < destroyDeadline) {
      const currentTargets = await this.fetchLiveCdpTargets().catch(() => null);
      if (!currentTargets || !currentTargets.some((t) => t.targetId === targetId)) {
        finalTargets = currentTargets;
        this.closingTargets.delete(targetId);
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    const list = await this.reconcileAndListTabs(finalTargets ?? undefined);
    this.emitState();
    return list;
  }

  async navigate(
    targetId: string,
    url: string,
    fence?: EpochFenceContext,
  ): Promise<HostBrowserNavigateResult> {
    const fenceFail = this.checkFenceFail(fence, 'hostBrowser.navigate');
    if (fenceFail) return { ok: false, backend: 'host-cdp', tabId: targetId, ...fenceFail };
    const checked = validateHostBrowserNavigationUrl(url, {
      isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
    });
    if (!checked.ok) {
      return {
        ok: false,
        backend: 'host-cdp',
        tabId: targetId,
        error: checked.error,
      };
    }

    if (!this.isRunning()) {
      if (targetId) {
        return {
          ok: false,
          backend: 'host-cdp',
          tabId: targetId,
          error: 'Host browser is not running',
        };
      }
      try {
        await (fence
          ? raceWithEpochFence(this.ensureStarted(), this.epochFence, fence, 'hostBrowser.navigate')
          : this.ensureStarted());
      } catch (err) {
        return {
          ok: false,
          backend: 'host-cdp',
          tabId: targetId,
          ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const resolvedTid = targetId && this.tabs.has(targetId) ? targetId : this.activeTabId;
    if (!resolvedTid || !this.tabs.has(resolvedTid)) {
      return {
        ok: false,
        backend: 'host-cdp',
        tabId: targetId,
        error: `Browser tab ${targetId} not found`,
      };
    }

    const composed = fence ? composeEpochSignal(this.epochFence, fence) : null;
    try {
      this.touchActivity();
      const sessionId = fence
        ? await raceWithEpochFence(
            this.waitForTargetSession(resolvedTid),
            this.epochFence,
            fence,
            'hostBrowser.navigate',
          )
        : await this.waitForTargetSession(resolvedTid);
      if (fence) assertEpochFence(this.epochFence, fence, 'hostBrowser.navigate');
      const navRes = (await this.sendRaw(
        'Page.navigate',
        { url: checked.url },
        sessionId,
        undefined,
        composed?.signal,
      )) as {
        frameId?: string;
        errorText?: string;
      };
      const tab = this.tabs.get(resolvedTid);
      if (tab) {
        tab.url = checked.url;
        if (navRes.frameId) {
          tab.mainFrameId = navRes.frameId;
        }
        this.setTabLoading(tab, !navRes.errorText);
        this.markTabHistoryDirty(tab);
      }
      this.emitNavigationInvalidation({
        targetId: resolvedTid,
        reason: 'navigate',
        ...(navRes.frameId ? { frameId: navRes.frameId } : {}),
        url: checked.url,
      });
      await this.refreshTabHistoryFlags(resolvedTid);
      this.emitState();
      return {
        ok: true,
        backend: 'host-cdp',
        tabId: resolvedTid,
        url: checked.url,
        frameId: navRes.frameId,
        ...(navRes.errorText ? { errorText: navRes.errorText } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        backend: 'host-cdp',
        tabId: resolvedTid,
        ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      composed?.dispose();
    }
  }

  async history(
    targetId: string,
    action: HostBrowserHistoryAction,
    fence?: EpochFenceContext,
  ): Promise<HostBrowserHistoryResult> {
    const fenceFail = this.checkFenceFail(fence, `hostBrowser.history:${action}`);
    if (fenceFail) return { ok: false, backend: 'host-cdp', action, ...fenceFail };
    if (!this.isRunning()) {
      return { ok: false, backend: 'host-cdp', action, error: 'Host browser is not running' };
    }
    const resolvedTid = targetId && this.tabs.has(targetId) ? targetId : this.activeTabId;
    if (!resolvedTid || !this.tabs.has(resolvedTid)) {
      return { ok: false, backend: 'host-cdp', action, error: `Browser tab ${targetId} not found` };
    }

    const composed = fence ? composeEpochSignal(this.epochFence, fence) : null;
    try {
      this.touchActivity();
      const sessionId = fence
        ? await raceWithEpochFence(this.waitForTargetSession(resolvedTid), this.epochFence, fence, `hostBrowser.history:${action}`)
        : await this.waitForTargetSession(resolvedTid);
      if (fence) assertEpochFence(this.epochFence, fence, `hostBrowser.history:${action}`);
      const tab = this.tabs.get(resolvedTid);
      if (action === 'stop') {
        await this.sendRaw('Page.stopLoading', {}, sessionId, 3_000, composed?.signal);
        if (tab && this.setTabLoading(tab, false)) this.emitState();
        return { ok: true, backend: 'host-cdp', action };
      }
      if (action === 'reload') {
        if (tab) {
          this.setTabLoading(tab, true);
          this.emitState();
        }
        await this.sendRaw('Page.reload', {}, sessionId, undefined, composed?.signal);
        return { ok: true, backend: 'host-cdp', action };
      }

      let hist: { currentIndex?: number; entries?: Array<{ id: number; url?: string }> } | null = null;
      let lastHistErr: unknown;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          if (fence) assertEpochFence(this.epochFence, fence, `hostBrowser.history:${action}`);
          hist = (await this.sendRaw('Page.getNavigationHistory', {}, sessionId, undefined, composed?.signal)) as {
            currentIndex?: number;
            entries?: Array<{ id: number; url?: string }>;
          };
          break;
        } catch (err) {
          if (isStaleEpochError(err)) throw err;
          lastHistErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes('Not attached to an active page') || attempt === 3) throw err;
          await sleepWithEpochFence(80 * (attempt + 1), this.epochFence, fence, `hostBrowser.history:${action}`);
        }
      }
      if (!hist) throw lastHistErr ?? new Error('Unable to query navigation history');
      const idx = typeof hist.currentIndex === 'number' ? hist.currentIndex : 0;
      const entries = Array.isArray(hist.entries) ? hist.entries : [];
      const nextIdx = action === 'back' ? idx - 1 : idx + 1;
      if (nextIdx >= 0 && nextIdx < entries.length && entries[nextIdx]) {
        const entry = entries[nextIdx]!;
        if (entry.url) {
          const check = validateHostBrowserNavigationUrl(entry.url, { isAllowedLoopbackUrl: this.isAllowedLoopbackUrl });
          if (!check.ok) return { ok: false, backend: 'host-cdp', action, error: check.error };
        }
        if (fence) assertEpochFence(this.epochFence, fence, `hostBrowser.history:${action}`);
        await this.sendRaw('Page.navigateToHistoryEntry', { entryId: entry.id }, sessionId, undefined, composed?.signal);
        if (tab) {
          if (entry.url) tab.url = entry.url;
          this.markTabHistoryDirty(tab);
        }
        await this.refreshTabHistoryFlags(resolvedTid);
        this.emitState();
        return { ok: true, backend: 'host-cdp', action };
      }
      return { ok: true, backend: 'host-cdp', action, noop: true };
    } catch (err) {
      return {
        ok: false,
        backend: 'host-cdp',
        action,
        ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      composed?.dispose();
    }
  }

  async closeAll(): Promise<HostBrowserTabsResponse> {
    await this.stop();
    return {
      ok: true,
      backend: 'host-cdp',
      activeTabId: null,
      tabs: [],
    };
  }

  private async syncBrowserWindowBounds(targetId?: string, timeoutMs = 1_500): Promise<void> {
    if (!this.isRunning()) return;
    const width = this.viewport.width;
    const height = this.viewport.height;
    const boundsSig = `${width}x${height}`;
    if (this.lastWindowBoundsSig === boundsSig) return;
    const resolvedTid = targetId || this.activeTabId || undefined;
    try {
      const winRes = (await this.sendRaw(
        'Browser.getWindowForTarget',
        resolvedTid ? { targetId: resolvedTid } : {},
        undefined,
        timeoutMs,
      )) as { windowId?: number } | null;
      const windowId = typeof winRes?.windowId === 'number' ? winRes.windowId : null;
      if (windowId === null) return;
      await this.sendRaw(
        'Browser.setWindowBounds',
        {
          windowId,
          bounds: {
            width,
            height,
            windowState: 'normal',
          },
        },
        undefined,
        timeoutMs,
      );
      this.lastWindowBoundsSig = boundsSig;
    } catch {
      // Non-fatal: older Chromium/CDP stubs may not expose Browser.getWindowForTarget
    }
  }

  private async syncTabViewportIfStale(
    targetId: string,
    sessionId: string,
    timeoutMs?: number,
  ): Promise<void> {
    const targetVpSig = this.currentViewportSig();
    if (this.tabViewportSig.get(targetId) === targetVpSig) {
      return;
    }
    await this.syncBrowserWindowBounds(targetId, Math.min(timeoutMs ?? 1_500, 1_500));
    await this.sendRaw(
      'Emulation.setDeviceMetricsOverride',
      {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: this.viewport.dpr,
        mobile: false,
      },
      sessionId,
      timeoutMs,
    )
      .then(() => {
        this.tabViewportSig.set(targetId, targetVpSig);
      })
      .catch(() => undefined);
  }

  async resizeViewport(width: number, height: number, dpr?: number): Promise<HostBrowserViewport> {
    const nextW = clampViewportDimension(width, 100, 4096, this.viewport.width);
    const nextH = clampViewportDimension(height, 100, 4096, this.viewport.height);
    const nextDpr = clampDpr(dpr, this.viewport.dpr);
    const changed =
      nextW !== this.viewport.width ||
      nextH !== this.viewport.height ||
      nextDpr !== this.viewport.dpr;

    if (changed) {
      this.lastViewportResizeAt = Date.now();
    }
    this.viewport = { width: nextW, height: nextH, dpr: nextDpr };

    if (this.isRunning()) {
      this.touchActivity();
      const targetVpSig = this.currentViewportSig();
      const metricsParams = {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: this.viewport.dpr,
        mobile: false,
      };
      // Keep the headless OS window bounds aligned with the emulated viewport so Chromium's
      // screencast compositor surface never leaves a blank right strip or aspect-ratio drift.
      const activeTid = this.activeTabId;
      await this.syncBrowserWindowBounds(activeTid ?? undefined);
      // Apply only to the active tab immediately; background tabs lazily sync on activateTab or captureScreenshot.
      if (activeTid) {
        const activeSid = this.targetToSession.get(activeTid);
        if (activeSid) {
          await this.sendRaw('Emulation.setDeviceMetricsOverride', metricsParams, activeSid)
            .then(() => {
              this.tabViewportSig.set(activeTid, targetVpSig);
            })
            .catch(() => undefined);
        }
      }
      if (changed && this.frameSubscribers.size > 0 && this.activeTabId) {
        this.scheduleScreencastRestart();
      }
    }

    if (changed) {
      this.emitState();
    }
    return { ...this.viewport };
  }

  async inspectContext(targetId: string, x: number, y: number): Promise<HostBrowserContextInfo> {
    if (!this.isRunning()) {
      return { ok: false, error: 'Host browser is not running' };
    }
    try {
      this.touchActivity();
      const resolved = await this.resolveActiveOrTargetSession(targetId || undefined);
      const px = Math.max(0, Math.min(16384, Number.isFinite(x) ? x : 0));
      const py = Math.max(0, Math.min(16384, Number.isFinite(y) ? y : 0));
      const expr = `(() => {
        const el = document.elementFromPoint(${px}, ${py});
        const anchor = el && typeof el.closest === 'function' ? el.closest('a[href]') : null;
        const linkUrl = anchor && typeof anchor.href === 'string' ? anchor.href : '';
        const sel = window.getSelection ? String(window.getSelection() || '').trim().slice(0, 10000) : '';
        const tag = el ? (el.tagName || '').toLowerCase() : '';
        const isEditable = Boolean(el && (tag === 'input' || tag === 'textarea' || el.isContentEditable));
        return { linkUrl, selectionText: sel, isEditable };
      })()`;
      const evalRes = (await this.sendRaw(
        'Runtime.evaluate',
        { expression: expr, returnByValue: true },
        resolved.sessionId,
        3_000,
      )) as { result?: { value?: { linkUrl?: unknown; selectionText?: unknown; isEditable?: unknown } } };
      const val = evalRes?.result?.value;
      const rawLink = typeof val?.linkUrl === 'string' ? val.linkUrl.trim() : '';
      let safeLink: string | undefined;
      if (rawLink) {
        const checked = validateHostBrowserNavigationUrl(rawLink, {
          isAllowedLoopbackUrl: this.isAllowedLoopbackUrl,
        });
        if (checked.ok && checked.url !== 'about:blank') {
          safeLink = checked.url;
        }
      }
      const selectionText =
        typeof val?.selectionText === 'string' && val.selectionText.length > 0
          ? val.selectionText
          : undefined;
      return {
        ok: true,
        ...(safeLink ? { linkUrl: safeLink } : {}),
        ...(selectionText ? { selectionText } : {}),
        isEditable: Boolean(val?.isEditable),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async captureScreenshot(
    targetId?: string,
    options?: { format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<HostBrowserScreenshotResult> {
    const format = options?.format ?? 'png';
    try {
      await this.ensureStarted();
      this.touchActivity();
      const resolved = await this.resolveActiveOrTargetSession(targetId);
      await this.syncTabViewportIfStale(resolved.targetId, resolved.sessionId);
      const params: Record<string, unknown> = {
        format,
        fromSurface: true,
      };
      if (format === 'jpeg') {
        params.quality = Math.max(10, Math.min(100, Math.round(options?.quality ?? 94)));
      }
      const res = (await this.sendRaw('Page.captureScreenshot', params, resolved.sessionId)) as {
        data?: string;
      };
      if (!res?.data) {
        return {
          ok: false,
          targetId: resolved.targetId,
          format,
          width: this.viewport.width,
          height: this.viewport.height,
          error: 'Empty screenshot returned from CDP',
        };
      }
      return {
        ok: true,
        targetId: resolved.targetId,
        format,
        data: res.data,
        buffer: Buffer.from(res.data, 'base64'),
        width: this.viewport.width,
        height: this.viewport.height,
      };
    } catch (err) {
      return {
        ok: false,
        targetId: targetId ?? this.activeTabId,
        format,
        width: this.viewport.width,
        height: this.viewport.height,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Real-time Screencast + Trusted Input Streaming API
  // ---------------------------------------------------------------------------

  /**
   * Subscribe to real-time JPEG screencast frames (default quality 82, everyNthFrame 1).
   * - Starts `Page.startScreencast` ONLY when >= 1 subscriber exists and browser is running
   * - Automatically switches screencast target when `activeTabId` changes
   * - Respects optional `isBackpressured` predicate to pause CDP frame ACKs when WS consumers stall
   * - Stops screencast automatically when the last subscriber unsubscribes
   */
  subscribeFrames(
    cb: (frame: HostBrowserFrameEvent) => void,
    options?: HostBrowserFrameSubscribeOptions,
  ): () => void {
    const wasEmpty = this.frameSubscribers.size === 0;
    this.frameSubscribers.set(cb, options ?? {});
    this.screencastGeneration += 1;
    this.clearIdleTimer();

    if (wasEmpty && this.isRunning()) {
      this.warmupScreencastWorker();
    }

    if (
      (wasEmpty || !this.screencastSessionId || this.screencastTargetId !== this.activeTabId) &&
      this.isRunning() &&
      this.activeTabId
    ) {
      void this.syncScreencast();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      this.frameSubscribers.delete(cb);
      this.screencastGeneration += 1;
      if (this.frameSubscribers.size === 0) {
        if (!this.hasActiveUiSubscribers()) {
          this.clearAllTabSnapshotSettleTimers();
        }
        void this.syncScreencast();
        if (this.isRunning()) {
          this.touchActivity();
        }
      }
    };
  }

  private warmupScreencastWorker(): void {
    void this.screencastWorkerPool
      .run((id) => ({
        message: { id, warmup: true },
      }))
      .catch(() => undefined);
  }

  /**
   * Ensure live CDP screencast is actively streaming for the current active tab
   * whenever >= 1 frame subscriber is attached (recovers cleanly after renderer swaps
   * or transient startScreencast failures).
   */
  async ensureScreencast(): Promise<void> {
    if (!this.isRunning() || !this.activeTabId || this.frameSubscribers.size === 0) {
      return;
    }
    if (!this.screencastSessionId || this.screencastTargetId !== this.activeTabId) {
      await this.syncScreencast();
    }
  }

  /**
   * Wake a deferred CDP `Page.screencastFrameAck` immediately when a frame subscriber
   * clears backpressure (e.g. WebSocket send completes or frame client attaches/detaches),
   * avoiding the 35 ms polling delay while keeping the fallback timer intact.
   */
  notifyFrameSubscriberReady(): void {
    const entry = this.deferredAck;
    if (!entry) return;
    if (!this.isRunning() || this.screencastSessionId !== entry.sessionId) {
      this.clearDeferredScreencastAck();
      return;
    }
    if (!this.areAllFrameSubscribersBackpressured()) {
      this.clearDeferredScreencastAck();
      this.sendScreencastAck(entry.ackId, entry.sessionId);
    }
  }

  private areAllFrameSubscribersBackpressured(): boolean {
    if (this.frameSubscribers.size === 0) return false;
    for (const opts of this.frameSubscribers.values()) {
      if (typeof opts.isBackpressured !== 'function' || !opts.isBackpressured()) {
        return false;
      }
    }
    return true;
  }

  private sendScreencastAck(ackId: number, cdpSessionId: string): void {
    if (!this.isRunning()) return;
    void this.sendRaw(
      'Page.screencastFrameAck',
      { sessionId: ackId },
      cdpSessionId,
      2_000,
    ).catch(() => undefined);
  }

  private scheduleDeferredScreencastAck(ackId: number, cdpSessionId: string): void {
    if (this.deferredAck) {
      const prev = this.deferredAck;
      this.clearDeferredScreencastAck();
      this.sendScreencastAck(prev.ackId, prev.sessionId);
    }
    const entry = { ackId, sessionId: cdpSessionId, startedAt: Date.now() };
    this.deferredAck = entry;

    const poll = () => {
      this.deferredAckTimer = null;
      if (this.deferredAck !== entry) return;
      if (!this.isRunning() || this.screencastSessionId !== entry.sessionId) {
        this.deferredAck = null;
        return;
      }
      const heldMs = Date.now() - entry.startedAt;
      if (
        !this.areAllFrameSubscribersBackpressured() ||
        heldMs >= SCREENCAST_BACKPRESSURE_MAX_HOLD_MS
      ) {
        this.deferredAck = null;
        this.sendScreencastAck(entry.ackId, entry.sessionId);
        return;
      }
      this.deferredAckTimer = setTimeout(poll, SCREENCAST_BACKPRESSURE_POLL_MS);
      this.deferredAckTimer.unref?.();
    };

    this.deferredAckTimer = setTimeout(poll, SCREENCAST_BACKPRESSURE_POLL_MS);
    this.deferredAckTimer.unref?.();
  }

  private clearScreencastRestartTimer(): void {
    if (this.screencastRestartDebounceTimer) {
      clearTimeout(this.screencastRestartDebounceTimer);
      this.screencastRestartDebounceTimer = null;
    }
  }

  private scheduleScreencastRestart(debounceMs = SCREENCAST_RESTART_DEBOUNCE_MS): void {
    this.clearScreencastRestartTimer();
    this.screencastRestartDebounceTimer = setTimeout(() => {
      this.screencastRestartDebounceTimer = null;
      if (this.isRunning() && this.frameSubscribers.size > 0 && this.activeTabId) {
        void this.syncScreencast(true);
      }
    }, debounceMs);
    this.screencastRestartDebounceTimer.unref?.();
  }

  private syncScreencast(forceRestart = false): Promise<void> {
    if (forceRestart) {
      this.clearScreencastRestartTimer();
      this.screencastForceRestartPending = true;
    }
    this.screencastSyncPending = true;
    if (this.screencastSyncInFlight) {
      return this.screencastSyncInFlight;
    }
    this.screencastSyncInFlight = (async () => {
      while (this.screencastSyncPending) {
        this.screencastSyncPending = false;
        const restart = this.screencastForceRestartPending;
        this.screencastForceRestartPending = false;
        try {
          await this.doSyncScreencast(restart);
        } catch {
          // Ignore transient screencast sync errors
        }
      }
    })().finally(() => {
      this.screencastSyncInFlight = null;
    });
    return this.screencastSyncInFlight;
  }

  private async doSyncScreencast(forceRestart: boolean): Promise<void> {
    const shouldStream =
      this.frameSubscribers.size > 0 && this.isRunning() && this.activeTabId !== null;

    if (!shouldStream) {
      this.clearScreencastRestartTimer();
      const oldSid = this.screencastSessionId;
      this.clearDeferredScreencastAck();
      this.screencastSessionId = null;
      this.screencastTargetId = null;
      this.screencastGeneration += 1;
      if (oldSid && this.isRunning()) {
        await this.sendRaw('Page.stopScreencast', {}, oldSid, 2_000).catch(() => undefined);
      }
      return;
    }

    const desiredTargetId = this.activeTabId!;
    const desiredSid = await this.waitForTargetSession(desiredTargetId).catch(() => null);
    if (!desiredSid || !this.isRunning() || this.frameSubscribers.size === 0) {
      return;
    }

    if (!forceRestart && this.screencastSessionId === desiredSid) {
      return;
    }

    this.clearScreencastRestartTimer();
    const oldSid = this.screencastSessionId;
    const isSameSessionRestart =
      oldSid !== null && oldSid === desiredSid && this.screencastTargetId === desiredTargetId;

    // Overlap restart: keep the current screencastSessionId active during viewport sync
    // and restart handshake so in-flight frames are forwarded without a blank transition gap.
    await this.syncTabViewportIfStale(desiredTargetId, desiredSid, 3_000);
    if (!this.isRunning() || this.frameSubscribers.size === 0 || this.activeTabId !== desiredTargetId) {
      return;
    }

    // Symmetric DPR-aware cap (4096px @ 1x, 5120px @ 2x, 6144px @ 3x) so narrow tall sidebars
    // never get downscaled/blurred by an artificial 2560px height ceiling.
    const dprCap = Math.max(4096, Math.min(6144, Math.round(2560 * Math.max(1, this.viewport.dpr))));
    const maxWidth = Math.min(dprCap, Math.max(1, Math.round(this.viewport.width * this.viewport.dpr)));
    const maxHeight = Math.min(dprCap, Math.max(1, Math.round(this.viewport.height * this.viewport.dpr)));

    // Skip redundant Page.bringToFront when restarting screencast on the already-active tab.
    if (!isSameSessionRestart) {
      await this.sendRaw('Page.bringToFront', {}, desiredSid, 2_000).catch(() => undefined);
      if (
        !this.isRunning() ||
        this.frameSubscribers.size === 0 ||
        this.activeTabId !== desiredTargetId
      ) {
        return;
      }
    }

    const startParams = {
      format: 'jpeg',
      quality: this.screencastQuality,
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
    };

    if (isSameSessionRestart) {
      this.clearDeferredScreencastAck();
      // Pipeline stop + start on the same ordered CDP session while keeping
      // screencastSessionId active so frames arriving in the gap are never dropped.
      const stopPromise = this.sendRaw('Page.stopScreencast', {}, desiredSid, 2_000).catch(
        () => undefined,
      );
      const startPromise = this.sendRaw('Page.startScreencast', startParams, desiredSid, 5_000)
        .then(() => true)
        .catch(() => false);
      const [, started] = await Promise.all([stopPromise, startPromise]);
      if (!started && this.screencastSessionId === desiredSid) {
        this.screencastSessionId = null;
        this.screencastTargetId = null;
        this.screencastGeneration += 1;
      }
      return;
    }

    this.clearDeferredScreencastAck();
    this.screencastSessionId = desiredSid;
    this.screencastTargetId = desiredTargetId;
    this.screencastGeneration += 1;

    const stopOldPromise = oldSid
      ? this.sendRaw('Page.stopScreencast', {}, oldSid, 2_000).catch(() => undefined)
      : Promise.resolve();
    const startNewPromise = this.sendRaw('Page.startScreencast', startParams, desiredSid, 5_000)
      .then(() => true)
      .catch(() => false);
    const [, started] = await Promise.all([stopOldPromise, startNewPromise]);
    if (!started && this.screencastSessionId === desiredSid) {
      this.screencastSessionId = null;
      this.screencastTargetId = null;
      this.screencastGeneration += 1;
    }
  }

  private handleFastPathScreencastFrame(precheck: RawScreencastPrecheck): void {
    const { buffer, cdpSessionId, ackId } = precheck;

    if (this.frameSubscribers.size === 0 || cdpSessionId !== this.screencastSessionId) {
      this.sendScreencastAck(ackId, cdpSessionId);
      return;
    }

    // Backpressure: skip full UTF-8 conversion, JSON.parse, and worker dispatch completely.
    if (this.areAllFrameSubscribersBackpressured()) {
      this.scheduleDeferredScreencastAck(ackId, cdpSessionId);
      return;
    }

    // Consumer is ready: immediately ACK the screencast frame so Chromium's compositor stays smooth.
    this.sendScreencastAck(ackId, cdpSessionId);

    // Bound in-flight worker decode jobs so a slow worker cannot accumulate unbounded memory.
    if (this.screencastDecodeInFlight >= MAX_IN_FLIGHT_SCREENCAST_DECODES) {
      return;
    }

    const dispatchGeneration = this.screencastGeneration;
    const dispatchSessionId = this.screencastSessionId;
    const dispatchActiveTabId = this.activeTabId;
    const dispatchTargetId = this.screencastTargetId ?? this.activeTabId ?? '';
    const dispatchSubscriberCount = this.frameSubscribers.size;
    const viewportWidth = this.viewport.width;
    const viewportHeight = this.viewport.height;
    const viewportDpr = this.viewport.dpr;
    const orderSeq = ++this.screencastDecodeSeq;
    const frameSeq = ++this.frameSeq;

    const canTransferDirect =
      buffer.byteOffset === 0 &&
      buffer.byteLength === buffer.buffer.byteLength &&
      buffer.buffer instanceof ArrayBuffer;

    this.screencastDecodeInFlight += 1;

    void this.screencastWorkerPool
      .run((id) => {
        const transferable = canTransferDirect
          ? (buffer.buffer as ArrayBuffer)
          : copyToTransferableBuffer(buffer);
        return {
          message: {
            id,
            buffer: transferable,
            viewportWidth,
            viewportHeight,
            viewportDpr,
            seq: frameSeq,
          },
          transferList: [transferable],
        };
      })
      .then((outcome) => {
        this.screencastDecodeInFlight = Math.max(0, this.screencastDecodeInFlight - 1);
        if ('empty' in outcome) {
          return;
        }
        if (
          !this.isRunning() ||
          this.frameSubscribers.size === 0 ||
          this.frameSubscribers.size !== dispatchSubscriberCount ||
          this.activeTabId !== dispatchActiveTabId ||
          this.screencastSessionId !== dispatchSessionId ||
          this.screencastGeneration !== dispatchGeneration ||
          orderSeq <= this.lastDeliveredDecodeSeq
        ) {
          return;
        }
        this.lastDeliveredDecodeSeq = orderSeq;
        this.deliverDecodedScreencastPacket(outcome, dispatchTargetId);
      })
      .catch(() => {
        this.screencastDecodeInFlight = Math.max(0, this.screencastDecodeInFlight - 1);
        // If the worker script was unavailable before transfer detached the buffer,
        // fall back synchronously so streaming still works in unbuilt environments.
        if (
          buffer.byteLength > 0 &&
          this.isRunning() &&
          this.frameSubscribers.size > 0 &&
          this.frameSubscribers.size === dispatchSubscriberCount &&
          this.activeTabId === dispatchActiveTabId &&
          this.screencastSessionId === dispatchSessionId &&
          this.screencastGeneration === dispatchGeneration &&
          orderSeq > this.lastDeliveredDecodeSeq
        ) {
          try {
            const decoded = decodeScreencastFrameBuffer(buffer, {
              viewportWidth,
              viewportHeight,
              viewportDpr,
              seq: frameSeq,
            });
            if (decoded) {
              this.lastDeliveredDecodeSeq = orderSeq;
              this.deliverDecodedScreencastPacket(decoded, dispatchTargetId);
            }
          } catch {
            // Ignore malformed frame fallback errors
          }
        }
      });
  }

  private deliverDecodedScreencastPacket(
    decoded: DecodedScreencastPacket,
    targetId: string,
  ): void {
    if (decoded.aspectDrift) {
      const now = Date.now();
      // Skip premature self-heal while a legitimate resizeViewport() transition is still
      // settling its debounced screencast restart (prevents double-restart flashes on resize).
      const inResizeSettleWindow =
        this.lastViewportResizeAt > 0 && now - this.lastViewportResizeAt < 450;
      if (!inResizeSettleWindow) {
        const healKey = `${this.activeTabId ?? ''}:${this.currentViewportSig()}`;
        const prevCount =
          this.screencastSelfHealState.key === healKey ? this.screencastSelfHealState.count : 0;
        // Cap self-heal retries per (tab, viewport) signature so Chromium rounding quirks
        // can never enter an infinite screencast-restart jitter loop.
        if (prevCount < 2 && now - this.lastScreencastSelfHealAt >= 2_500 && this.activeTabId) {
          this.lastScreencastSelfHealAt = now;
          this.screencastSelfHealState = { key: healKey, count: prevCount + 1 };
          this.lastWindowBoundsSig = '';
          this.tabViewportSig.delete(this.activeTabId);
          void this.syncScreencast(true);
        }
      }
    } else if (this.screencastSelfHealState.count > 0) {
      this.screencastSelfHealState = { key: '', count: 0 };
    }

    const packet = Buffer.from(decoded.packetBuffer, 0, decoded.packetLength);
    const jpeg = packet.subarray(HOST_BROWSER_FRAME_HEADER_BYTES);
    if (targetId) {
      this.recordTabSnapshot(targetId, jpeg);
    }
    const event: HostBrowserFrameEvent = {
      targetId,
      width: decoded.width,
      height: decoded.height,
      seq: decoded.seq,
      jpeg,
      packet,
      timestamp: Date.now(),
    };

    for (const cb of this.frameSubscribers.keys()) {
      try {
        cb(event);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private handleScreencastFrame(params: Record<string, unknown>, cdpSessionId?: string): void {
    const ackId = typeof params.sessionId === 'number' ? params.sessionId : null;

    if (this.frameSubscribers.size === 0 || !cdpSessionId || cdpSessionId !== this.screencastSessionId) {
      if (ackId !== null && cdpSessionId) {
        this.sendScreencastAck(ackId, cdpSessionId);
      }
      return;
    }

    // Backpressure: if every active frame consumer is backed up, skip base64 decode on Node's
    // main thread and hold the CDP ACK briefly so Chromium naturally paces frame generation.
    if (this.areAllFrameSubscribersBackpressured()) {
      if (ackId !== null) {
        this.scheduleDeferredScreencastAck(ackId, cdpSessionId);
      }
      return;
    }

    // Consumer is ready: immediately ACK the screencast frame so Chromium's compositor stays smooth
    if (ackId !== null) {
      this.sendScreencastAck(ackId, cdpSessionId);
    }

    const dataB64 = typeof params.data === 'string' ? params.data : '';
    if (!dataB64) return;

    const meta = (params.metadata ?? {}) as {
      deviceWidth?: number;
      deviceHeight?: number;
      timestamp?: number;
    };
    const width = clampViewportDimension(
      meta.deviceWidth ?? this.viewport.width,
      1,
      0xffff,
      this.viewport.width,
    );
    const height = clampViewportDimension(
      meta.deviceHeight ?? this.viewport.height,
      1,
      0xffff,
      this.viewport.height,
    );
    const estimatedJpegBytes = Buffer.byteLength(dataB64, 'base64');
    if (estimatedJpegBytes === 0) return;
    const rawPacket = Buffer.allocUnsafe(HOST_BROWSER_FRAME_HEADER_BYTES + estimatedJpegBytes);
    const jpegBytes = rawPacket.write(dataB64, HOST_BROWSER_FRAME_HEADER_BYTES, 'base64');
    if (jpegBytes === 0) return;
    const packet =
      jpegBytes === estimatedJpegBytes
        ? rawPacket
        : rawPacket.subarray(0, HOST_BROWSER_FRAME_HEADER_BYTES + jpegBytes);
    const jpeg = packet.subarray(HOST_BROWSER_FRAME_HEADER_BYTES);

    // Guard against Chromium headless screencast frames whose JPEG aspect ratio drifts from
    // `this.viewport` (e.g. clipped height after rapid tab/renderer transitions): report the
    // unstretched dimensions to viewers and schedule a debounced device-metrics + screencast heal.
    let frameWidth = width;
    let frameHeight = height;
    const jpegDims = parseJpegDimensions(jpeg);
    if (jpegDims && this.viewport.width > 0 && this.viewport.height > 0) {
      const jpegAr = jpegDims.width / jpegDims.height;
      const vpAr = this.viewport.width / this.viewport.height;
      if (Math.abs(jpegAr - vpAr) / vpAr > 0.03) {
        const dpr = Math.max(1, this.viewport.dpr);
        frameWidth = clampViewportDimension(Math.round(jpegDims.width / dpr), 1, 0xffff, width);
        frameHeight = clampViewportDimension(Math.round(jpegDims.height / dpr), 1, 0xffff, height);
        const now = Date.now();
        // Skip premature self-heal while a legitimate resizeViewport() transition is still
        // settling its debounced screencast restart (prevents double-restart flashes on resize).
        const inResizeSettleWindow =
          this.lastViewportResizeAt > 0 && now - this.lastViewportResizeAt < 450;
        if (!inResizeSettleWindow) {
          const healKey = `${this.activeTabId ?? ''}:${this.currentViewportSig()}`;
          const prevCount =
            this.screencastSelfHealState.key === healKey ? this.screencastSelfHealState.count : 0;
          // Cap self-heal retries per (tab, viewport) signature so Chromium rounding quirks
          // can never enter an infinite 1.5s screencast-restart jitter loop.
          if (prevCount < 2 && now - this.lastScreencastSelfHealAt >= 2_500 && this.activeTabId) {
            this.lastScreencastSelfHealAt = now;
            this.screencastSelfHealState = { key: healKey, count: prevCount + 1 };
            this.lastWindowBoundsSig = '';
            this.tabViewportSig.delete(this.activeTabId);
            void this.syncScreencast(true);
          }
        }
      } else if (this.screencastSelfHealState.count > 0) {
        this.screencastSelfHealState = { key: '', count: 0 };
      }
    }

    const seq = ++this.frameSeq;
    writeHostBrowserFrameHeader(packet, frameWidth, frameHeight, seq);
    const targetId = this.screencastTargetId ?? this.activeTabId ?? '';
    if (targetId) {
      this.recordTabSnapshot(targetId, jpeg);
    }
    const event: HostBrowserFrameEvent = {
      targetId,
      width: frameWidth,
      height: frameHeight,
      seq,
      jpeg,
      packet,
      timestamp: Date.now(),
    };

    for (const cb of this.frameSubscribers.keys()) {
      try {
        cb(event);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private recoverInputSession(
    failedTargetId: string,
    failedSessionId: string,
    requestedTargetId?: string,
  ): Promise<{ targetId: string; sessionId: string }> {
    const existing = this.inputRecoveryInFlight.get(failedTargetId);
    if (existing) {
      return existing;
    }
    const currentSid = this.targetToSession.get(failedTargetId);
    if (currentSid && currentSid !== failedSessionId) {
      return this.resolveActiveOrTargetSession(requestedTargetId);
    }
    const recovery = (async () => {
      if (this.targetToSession.get(failedTargetId) === failedSessionId) {
        this.targetToSession.delete(failedTargetId);
      }
      this.sessionToTarget.delete(failedSessionId);
      this.sessionReady.delete(failedSessionId);
      return await this.resolveActiveOrTargetSession(requestedTargetId);
    })().finally(() => {
      if (this.inputRecoveryInFlight.get(failedTargetId) === recovery) {
        this.inputRecoveryInFlight.delete(failedTargetId);
      }
    });
    this.inputRecoveryInFlight.set(failedTargetId, recovery);
    return recovery;
  }

  private async sendInputWithRecovery(
    method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent',
    params: Record<string, unknown>,
    targetId?: string,
    fence?: EpochFenceContext,
  ): Promise<void> {
    if (fence) assertEpochFence(this.epochFence, fence, method);
    const composed = fence ? composeEpochSignal(this.epochFence, fence) : null;
    try {
      let resolved!: { targetId: string; sessionId: string };
      let sendPromise!: Promise<unknown>;

      // Serialize session resolution and send initiation (not CDP response) so pipelined
      // inputs preserve strict FIFO wire order and abort immediately on epoch takeover.
      const gate = this.inputSendGate.then(async () => {
        if (fence) assertEpochFence(this.epochFence, fence, method);
        while (true) {
          const checkTid = targetId && targetId.trim() ? targetId.trim() : this.activeTabId;
          const pendingRecovery = checkTid ? this.inputRecoveryInFlight.get(checkTid) : undefined;
          if (!pendingRecovery) break;
          await (fence
            ? raceWithEpochFence(pendingRecovery, this.epochFence, fence, method)
            : pendingRecovery
          ).catch((err) => {
            if (isStaleEpochError(err)) throw err;
          });
        }
        resolved = await (fence
          ? raceWithEpochFence(this.resolveActiveOrTargetSession(targetId), this.epochFence, fence, method)
          : this.resolveActiveOrTargetSession(targetId));
        if (fence) assertEpochFence(this.epochFence, fence, method);
        sendPromise = this.sendRaw(method, params, resolved.sessionId, undefined, composed?.signal);
        sendPromise.catch(() => undefined);
      });
      this.inputSendGate = gate.catch(() => undefined);
      await (fence ? raceWithEpochFence(gate, this.epochFence, fence, method) : gate);

      try {
        await sendPromise;
      } catch (err) {
        if (isStaleEpochError(err)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!/session.*not found|target closed|not attached/i.test(msg)) {
          throw err;
        }
        if (fence) assertEpochFence(this.epochFence, fence, method);
        const retried = await this.recoverInputSession(resolved.targetId, resolved.sessionId, targetId);
        if (fence) assertEpochFence(this.epochFence, fence, method);
        await this.sendRaw(method, params, retried.sessionId, undefined, composed?.signal);
      }
    } finally {
      composed?.dispose();
    }
  }

  /**
   * Dispatch a native trusted CDP input event (`isTrusted === true`) to the active
   * (or specified) page target without moving the host cursor or stealing focus.
   */
  async dispatchInput(
    inputEvent: HostBrowserInputEvent,
    targetId?: string,
    fence?: EpochFenceContext,
  ): Promise<{ ok: boolean; errorCode?: 'STALE_EPOCH'; error?: string }> {
    const fenceFail = this.checkFenceFail(fence, `dispatchInput:${inputEvent.type}`);
    if (fenceFail) return { ok: false, ...fenceFail };
    if (!this.isRunning()) {
      return { ok: false, error: 'Host browser is not running' };
    }
    this.touchActivity();
    try {
      if (
        inputEvent.type === 'mouse' ||
        inputEvent.type === 'mouseMoved' ||
        inputEvent.type === 'mousePressed' ||
        inputEvent.type === 'mouseReleased'
      ) {
        const eventType = inputEvent.type === 'mouse' ? inputEvent.eventType : inputEvent.type;
        const x = Number.isFinite(inputEvent.x) ? inputEvent.x : 0;
        const y = Number.isFinite(inputEvent.y) ? inputEvent.y : 0;
        const defaultBtn: HostBrowserMouseButton = eventType === 'mouseMoved' ? 'none' : 'left';
        const button = inputEvent.button ?? defaultBtn;
        const clickCount =
          typeof inputEvent.clickCount === 'number'
            ? inputEvent.clickCount
            : eventType === 'mouseMoved'
              ? 0
              : 1;
        const buttons =
          typeof inputEvent.buttons === 'number'
            ? inputEvent.buttons
            : eventType === 'mousePressed'
              ? buttonToButtonsBitmask(button)
              : 0;
        const modifiers = typeof inputEvent.modifiers === 'number' ? inputEvent.modifiers : 0;

        await this.sendInputWithRecovery(
          'Input.dispatchMouseEvent',
          { type: eventType, x, y, button, buttons, clickCount, modifiers },
          targetId,
          fence,
        );
        return { ok: true };
      }

      if (inputEvent.type === 'wheel' || inputEvent.type === 'mouseWheel') {
        const x = Number.isFinite(inputEvent.x) ? inputEvent.x : 0;
        const y = Number.isFinite(inputEvent.y) ? inputEvent.y : 0;
        const deltaX = Number.isFinite(inputEvent.deltaX) ? inputEvent.deltaX : 0;
        const deltaY = Number.isFinite(inputEvent.deltaY) ? inputEvent.deltaY : 0;
        const modifiers = typeof inputEvent.modifiers === 'number' ? inputEvent.modifiers : 0;

        await this.sendInputWithRecovery(
          'Input.dispatchMouseEvent',
          { type: 'mouseWheel', x, y, deltaX, deltaY, modifiers },
          targetId,
          fence,
        );
        return { ok: true };
      }

      if (
        inputEvent.type === 'key' ||
        inputEvent.type === 'keyDown' ||
        inputEvent.type === 'keyUp' ||
        inputEvent.type === 'char'
      ) {
        const eventType = inputEvent.type === 'key' ? inputEvent.eventType : inputEvent.type;
        const modifiers = typeof inputEvent.modifiers === 'number' ? inputEvent.modifiers : 0;
        const hasCommandMod = (modifiers & (1 | 2 | 4)) !== 0;

        const params: Record<string, unknown> = { type: eventType, modifiers };
        if (inputEvent.key !== undefined) params.key = inputEvent.key;
        if (inputEvent.code !== undefined) params.code = inputEvent.code;

        let text = inputEvent.text;
        if (text === undefined && (eventType === 'keyDown' || eventType === 'char') && !hasCommandMod) {
          if (inputEvent.key === 'Enter') text = '\r';
          else if (typeof inputEvent.key === 'string' && inputEvent.key.length === 1) text = inputEvent.key;
        }
        if (text !== undefined) {
          params.text = text;
          params.unmodifiedText = inputEvent.unmodifiedText ?? text;
        }

        const vk =
          inputEvent.windowsVirtualKeyCode ??
          (inputEvent.key === 'Enter'
            ? 13
            : inputEvent.key === 'Backspace'
              ? 8
              : inputEvent.key === 'Tab'
                ? 9
                : inputEvent.key === 'Escape'
                  ? 27
                  : undefined);
        if (typeof vk === 'number') {
          params.windowsVirtualKeyCode = vk;
          params.nativeVirtualKeyCode = inputEvent.nativeVirtualKeyCode ?? vk;
        }
        if (typeof inputEvent.autoRepeat === 'boolean') params.autoRepeat = inputEvent.autoRepeat;
        if (typeof inputEvent.isKeypad === 'boolean') params.isKeypad = inputEvent.isKeypad;
        if (eventType === 'keyDown') {
          const editCommands = resolveCdpEditCommands(inputEvent.key, modifiers);
          if (editCommands) params.commands = editCommands;
        }

        await this.sendInputWithRecovery('Input.dispatchKeyEvent', params, targetId, fence);
        return { ok: true };
      }

      return { ok: false, error: 'Unsupported input event type' };
    } catch (err) {
      return {
        ok: false,
        ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Fast (<15ms) single-shot, privacy-safe page inspector for an open Host GPU Browser tab.
   * Returns URL, title, non-sensitive localStorage schema/values, visible interactive buttons,
   * `<canvas>` metrics, top DOM class patterns, and a short text sample so automation workers
   * can skip multi-turn probing and launch immediately.
   */
  async inspectActivePageSnapshot(
    targetId?: string,
    timeoutMs = 1_500,
  ): Promise<HostBrowserPageSnapshot> {
    if (!this.isRunning()) {
      return {
        ok: false,
        targetId: targetId ?? null,
        error: 'Host browser is not running',
      };
    }
    try {
      const candidateTid =
        (targetId && targetId.trim()) ||
        this.activeTabId ||
        (this.tabs.keys().next().value as string | undefined) ||
        '';
      if (!candidateTid || !this.tabs.has(candidateTid)) {
        return {
          ok: false,
          targetId: candidateTid || null,
          error: 'No active page open',
        };
      }
      const resolved = await this.resolveActiveOrTargetSession(candidateTid, timeoutMs);
      const tab = this.tabs.get(resolved.targetId);
      const tabUrl = (tab?.url ?? '').trim();
      if (!tabUrl || tabUrl === 'about:blank' || tabUrl.includes('/new-tab')) {
        return {
          ok: false,
          targetId: resolved.targetId,
          url: tabUrl || 'about:blank',
          error: 'No non-blank page loaded',
        };
      }
      const inspectExpr = `(() => {
        const clean = (s, max = 140) => String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
        const isVis = (el) => {
          if (!el || typeof el.getBoundingClientRect !== 'function') return false;
          const r = el.getBoundingClientRect();
          if (r.width < 2 || r.height < 2) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0.04;
        };
        const hasPasswordField = Array.from(
          document.querySelectorAll('input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"]')
        ).some(isVis);
        const base = {
          url: location.href || '',
          title: clean(document.title, 140),
          readyState: document.readyState || 'loading',
          viewport: { width: Math.round(window.innerWidth || 0), height: Math.round(window.innerHeight || 0) },
          hasPasswordField,
        };
        if (hasPasswordField) return base;

        const secretKeyRe = /token|auth|secret|session|cookie|jwt|pass|cred|api[_-]?key|private/i;
        const noiseKeyRe = /^(?:_ga|_gid|_fbp|_gcl|amp_|amplitude|mixpanel|intercom|ajs_|__gads|__gpi|fc_|google_ama|euconsent|usprivacy|optanon|cookieconsent|onesignal|sentry|datadog|clarity|hj_|matomo|plausible)/i;
        const localStorageOut = {};
        let lsBudget = 2400;
        try {
          const ls = window.localStorage;
          if (ls) {
            const entries = [];
            for (let i = 0; i < Math.min(ls.length, 48); i++) {
              const k = ls.key(i) || '';
              if (!k || secretKeyRe.test(k) || noiseKeyRe.test(k)) continue;
              const v = ls.getItem(k);
              if (typeof v !== 'string') continue;
              const trimmedV = v.trim();
              const isJsonLike = trimmedV.startsWith('{') || trimmedV.startsWith('[');
              entries.push({ k, v, isJsonLike });
            }
            entries.sort((a, b) => Number(b.isJsonLike) - Number(a.isJsonLike) || a.v.length - b.v.length);
            let kept = 0;
            for (const entry of entries) {
              if (kept >= 10 || lsBudget <= 0) break;
              const clipped = entry.v.length > 1100 ? entry.v.slice(0, 1100) + '…' : entry.v;
              if (clipped.length > lsBudget && kept > 0) continue;
              localStorageOut[entry.k] = clipped.slice(0, lsBudget);
              lsBudget -= localStorageOut[entry.k].length;
              kept += 1;
            }
          }
        } catch (_) {}

        const visibleButtons = [];
        const seenBtn = new Set();
        for (const el of document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a[href]')) {
          if (visibleButtons.length >= 12) break;
          if (!isVis(el)) continue;
          const label = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value'), 48);
          if (!label || seenBtn.has(label)) continue;
          seenBtn.add(label);
          const r = el.getBoundingClientRect();
          visibleButtons.push({
            label,
            tag: el.tagName.toLowerCase(),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          });
        }

        const canvases = Array.from(document.querySelectorAll('canvas'))
          .filter(isVis)
          .slice(0, 6)
          .map((c) => {
            const r = c.getBoundingClientRect();
            return {
              width: Math.round(r.width),
              height: Math.round(r.height),
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
            };
          });

        const classCounts = new Map();
        const dataAttrSet = new Set();
        const sampleElements = [];
        const sampleSigs = new Set();
        const groupMap = new Map();
        let shadowRootCount = 0;
        const skipTags = new Set(['script', 'style', 'noscript', 'svg', 'path', 'meta', 'link', 'br', 'hr']);
        const allEls = document.querySelectorAll('body *');
        const cap = Math.min(allEls.length, 450);
        for (let i = 0; i < cap; i++) {
          const el = allEls[i];
          if (!el) continue;
          if (el.shadowRoot) shadowRootCount += 1;
          const tag = el.tagName.toLowerCase();
          if (skipTags.has(tag)) continue;
          const clsStr = typeof el.className === 'string' ? el.className.trim() : '';
          const clsTokens = clsStr ? clsStr.split(/\\s+/).filter((c) => c && c.length <= 40) : [];
          for (const cls of clsTokens) {
            classCounts.set(cls, (classCounts.get(cls) || 0) + 1);
          }
          const dataObj = {};
          let hasData = false;
          if (el.attributes) {
            for (let j = 0; j < el.attributes.length; j++) {
              const attr = el.attributes[j];
              if (!attr || !attr.name || !attr.name.startsWith('data-')) continue;
              if (secretKeyRe.test(attr.name)) continue;
              if (dataAttrSet.size < 16) dataAttrSet.add(attr.name);
              if (Object.keys(dataObj).length < 4) {
                dataObj[attr.name] = clean(attr.value, 40);
                hasData = true;
              }
            }
          }
          if (isVis(el) && el.children.length <= 3) {
            const txt = clean(el.innerText || el.textContent, 36);
            const r = el.getBoundingClientRect();
            const shortCls = clsTokens.slice(0, 3).join(' ').slice(0, 64);
            const inlineStyle = el.getAttribute('style') || '';
            const posStyle = /(?:transform|grid-area|grid-row|grid-column|translate|left:|top:)/i.test(inlineStyle)
              ? clean(inlineStyle, 80)
              : '';
            const primaryKey = clsTokens.length > 0
              ? tag + '.' + clsTokens[0]
              : hasData
                ? tag + '[' + Object.keys(dataObj).slice(0, 2).join(',') + ']'
                : '';
            if (primaryKey) {
              let g = groupMap.get(primaryKey);
              if (!g) {
                g = { selector: primaryKey, count: 0, textHits: 0, dataHits: 0, samples: [] };
                groupMap.set(primaryKey, g);
              }
              g.count += 1;
              if (txt) g.textHits += 1;
              if (hasData || posStyle) g.dataHits += 1;
              if (g.samples.length < 3 && (txt || hasData || posStyle || g.samples.length === 0)) {
                g.samples.push({
                  ...(shortCls ? { cls: shortCls } : {}),
                  ...(hasData ? { data: dataObj } : {}),
                  ...(posStyle ? { style: posStyle } : {}),
                  ...(txt ? { text: txt } : {}),
                  rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                });
              }
            }
            if (sampleElements.length < 6 && (hasData || clsStr || el.getAttribute('role') || el.id)) {
              if (txt || hasData) {
                const sig = tag + '|' + shortCls + '|' + Object.keys(dataObj).join(',');
                if (!sampleSigs.has(sig)) {
                  sampleSigs.add(sig);
                  sampleElements.push({
                    tag,
                    ...(shortCls ? { cls: shortCls } : {}),
                    ...(hasData ? { data: dataObj } : {}),
                    ...(txt ? { text: txt } : {}),
                    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
                  });
                }
              }
            }
          }
        }
        const repeatingGroups = Array.from(groupMap.values())
          .filter((g) => g.count >= 3 && g.samples.length > 0)
          .sort((a, b) => (b.textHits + b.dataHits * 2) - (a.textHits + a.dataHits * 2) || b.count - a.count)
          .slice(0, 5)
          .map((g) => ({ selector: g.selector, count: g.count, samples: g.samples }));

        const customWindowKeys = [];
        try {
          const skipWinRe = /^(?:webkit|chrome|moz|ms|gtag|ga|gaGlobal|dataLayer|google|fbq|_fbp|__REACT|__NEXT|__NUXT|__VUE|__REDUX|__SENTRY|Sentry|DD_|amplitude|mixpanel|Intercom|OneSignal|adsbygoogle|googletag|__tcfapi|__uspapi|__gpp|performance|console|document|window|self|top|parent|frames|location|history|navigator|screen|localStorage|sessionStorage|indexedDB|caches|crypto|Intl|Math|JSON|Reflect|Atomics|WebAssembly|Promise|Symbol|Proxy|Array|Object|Function|String|Number|Boolean|RegExp|Date|Error|Map|Set|WeakMap|WeakSet|URL|fetch|setTimeout|setInterval|clearTimeout|clearInterval|requestAnimationFrame|cancelAnimationFrame|alert|confirm|prompt|open|close|postMessage|addEventListener|removeEventListener|dispatchEvent|on[a-z])/i;
          for (const k of Object.getOwnPropertyNames(window)) {
            if (customWindowKeys.length >= 12) break;
            if (!k || k.length > 48 || skipWinRe.test(k) || secretKeyRe.test(k) || noiseKeyRe.test(k)) continue;
            if (/^[A-Z][a-z]+(?:Event|Element|Error|Observer|Stream|Buffer|Array|List|Node|Storage|Media|Audio|Video|Canvas|GL|SVG|HTML|CSS|DOM|RTC|USB|HID|MIDI|XR|GPU|Crypto|Subtle|Worker|Lock|Cache|Cookie|Speech|Touch|Pointer|Mouse|Keyboard|Wheel|Focus|Input|Clipboard|Drag|PopState|HashChange|PageTransition|BeforeUnload|Message|Close|Progress|Track|Font|Image|Text|Range|Selection|NodeIterator|TreeWalker|Mutation|Intersection|Resize|Performance|Navigation|Reporting|Abort|Readable|Writable|Transform|Compression|Decompression|TextEncoder|TextDecoder|Broadcast|Channel|Notification|Permission|Credential|Payment|Presentation|Remote|Sensor|WakeLock|Screen|Visual|Window|Document|Shadow|Custom|Slot|Template|Form|File|Blob|Response|Request|Headers|AbortController|EventTarget|AbortSignal)/.test(k)) continue;
            const desc = Object.getOwnPropertyDescriptor(window, k);
            if (!desc || !desc.enumerable) continue;
            const t = typeof window[k];
            if (t === 'object' && window[k] !== null) {
              customWindowKeys.push(k);
            } else if (t === 'function') {
              customWindowKeys.push(k + '()');
            }
          }
        } catch (_) {}

        const topClasses = Array.from(classCounts.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 18)
          .map(([cls, count]) => cls + '(' + count + ')');

        const elementCounts = {
          canvas: canvases.length,
          svg: document.querySelectorAll('svg').length,
          iframe: document.querySelectorAll('iframe').length,
          input: document.querySelectorAll('input, textarea, select').length,
          table: document.querySelectorAll('table').length,
        };
        const textSample = clean(document.body ? (document.body.innerText || document.body.textContent) : '', 420);
        return {
          ...base,
          localStorage: localStorageOut,
          visibleButtons,
          canvases,
          domSummary: {
            topClasses,
            ...(dataAttrSet.size > 0 ? { dataAttributes: Array.from(dataAttrSet) } : {}),
            ...(shadowRootCount > 0 ? { shadowRootCount } : {}),
            ...(repeatingGroups.length > 0 ? { repeatingGroups } : {}),
            ...(sampleElements.length > 0 ? { sampleElements } : {}),
            ...(customWindowKeys.length > 0 ? { customWindowKeys } : {}),
            elementCounts,
            activeTag: document.activeElement ? document.activeElement.tagName.toLowerCase() : undefined,
          },
          textSample,
        };
      })()`;

      const evalRes = (await this.sendRaw(
        'Runtime.evaluate',
        { expression: inspectExpr, returnByValue: true },
        resolved.sessionId,
        Math.max(200, Math.min(3_000, timeoutMs)),
      )) as {
        result?: { value?: Omit<HostBrowserPageSnapshot, 'ok' | 'targetId'> };
      };
      const val = evalRes?.result?.value;
      if (!val || typeof val !== 'object') {
        return { ok: false, targetId: resolved.targetId, error: 'Empty inspect result' };
      }
      const redactedLs: Record<string, string> = {};
      if (val.localStorage && typeof val.localStorage === 'object') {
        for (const [k, v] of Object.entries(val.localStorage)) {
          if (typeof v === 'string') {
            redactedLs[k] = redactSecretText(v);
          }
        }
      }
      const redactElementSample = <T extends { text?: string; style?: string; data?: Record<string, string> }>(
        item: T,
      ): T => ({
        ...item,
        ...(typeof item.text === 'string' ? { text: redactSecretText(item.text) } : {}),
        ...(typeof item.style === 'string' ? { style: redactSecretText(item.style) } : {}),
        ...(item.data
          ? {
              data: Object.fromEntries(
                Object.entries(item.data).map(([dk, dv]) => [dk, redactSecretText(String(dv))]),
              ),
            }
          : {}),
      });
      const redactedDomSummary = val.domSummary
        ? {
            ...val.domSummary,
            ...(Array.isArray(val.domSummary.repeatingGroups)
              ? {
                  repeatingGroups: val.domSummary.repeatingGroups.map((g) => ({
                    ...g,
                    samples: Array.isArray(g.samples) ? g.samples.map(redactElementSample) : [],
                  })),
                }
              : {}),
            ...(Array.isArray(val.domSummary.sampleElements)
              ? {
                  sampleElements: val.domSummary.sampleElements.map(redactElementSample),
                }
              : {}),
          }
        : undefined;
      return {
        ok: true,
        targetId: resolved.targetId,
        url: val.url,
        title: typeof val.title === 'string' ? redactSecretText(val.title) : undefined,
        readyState: val.readyState,
        viewport: val.viewport,
        hasPasswordField: Boolean(val.hasPasswordField),
        ...(!val.hasPasswordField
          ? {
              localStorage: redactedLs,
              visibleButtons: val.visibleButtons ?? [],
              canvases: val.canvases ?? [],
              domSummary: redactedDomSummary,
              textSample:
                typeof val.textSample === 'string' ? redactSecretText(val.textSample) : undefined,
            }
          : {}),
      };
    } catch (err) {
      return {
        ok: false,
        targetId: targetId ?? this.activeTabId,
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Executes a general-purpose async JavaScript automation script strictly inside the
   * active Host GPU Browser tab's V8 sandbox (zero host Node.js execution), bridged via
   * a nonce-authenticated ephemeral CDP `Runtime.addBinding` channel to trusted CDP
   * keyboard/mouse/wheel inputs (`isTrusted === true`) at 100+ actions/second.
   */
  async runBrowserScript(options: HostBrowserScriptOptions): Promise<HostBrowserScriptResult> {
    const startedAt = Date.now();
    const rawCode = typeof options.code === 'string' ? options.code.trim() : '';
    if (!rawCode) {
      return {
        ok: false,
        targetId: options.targetId ?? this.activeTabId,
        logs: [],
        inputCount: 0,
        elapsedMs: 0,
        error: 'browser_script requires non-empty code',
      };
    }

    let effectiveFence: EpochFenceContext | undefined;
    try {
      effectiveFence = resolveAgentEpochFence(this.epochFence, options, 'browser_script');
    } catch (err) {
      return {
        ok: false,
        targetId: options.targetId ?? this.activeTabId,
        logs: [],
        inputCount: 0,
        elapsedMs: 0,
        aborted: true,
        ...(isStaleEpochError(err) ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (options.signal?.aborted || options.canDispatchInput?.() === false) {
      return {
        ok: false,
        targetId: options.targetId ?? this.activeTabId,
        logs: [],
        inputCount: 0,
        elapsedMs: 0,
        aborted: true,
        ...(options.signal?.aborted ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: 'HUMAN_IN_CONTROL or aborted before script start',
      };
    }

    const timeoutMs = Math.max(
      1_000,
      Math.min(120_000, Math.round(options.timeoutMs ?? 45_000)),
    );
    const maxInputs = Math.max(
      1,
      Math.min(10_000, Math.round(options.maxInputs ?? 5_000)),
    );
    const logs: string[] = [];
    let inputCount = 0;
    let aborted = false;

    const pushLog = (raw: string): void => {
      const clean = redactSecretText(raw).replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!clean) return;
      if (logs.length < 60) {
        logs.push(clean);
      } else {
        logs.shift();
        logs.push(clean);
      }
      try {
        options.onLog?.(clean);
      } catch {
        // Isolate log subscriber errors
      }
    };

    try {
      await this.ensureStarted();
      this.touchActivity();
    } catch (err) {
      return {
        ok: false,
        targetId: options.targetId ?? this.activeTabId,
        logs,
        inputCount: 0,
        elapsedMs: Date.now() - startedAt,
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }

    let resolved: { targetId: string; sessionId: string };
    try {
      resolved = await this.resolveActiveOrTargetSession(options.targetId, 5_000);
    } catch (err) {
      return {
        ok: false,
        targetId: options.targetId ?? this.activeTabId,
        logs,
        inputCount: 0,
        elapsedMs: Date.now() - startedAt,
        error: redactSecretText(err instanceof Error ? err.message : String(err)),
      };
    }

    const { targetId, sessionId } = resolved;
    const runId = randomBytes(8).toString('hex');
    const bindingName = `__hi0_bridge_${runId}`;
    const nonce = randomBytes(16).toString('hex');

    const composedSignal = composeEpochSignal(this.epochFence, effectiveFence);
    const activeSignal = composedSignal.signal;
    let staleEpochAbort = false;
    const checkAllowed = (): { ok: true } | { ok: false; aborted: boolean; error: string } => {
      if (effectiveFence) {
        try {
          assertEpochFence(this.epochFence, effectiveFence, 'browser_script');
        } catch (err) {
          aborted = true;
          staleEpochAbort = true;
          return { ok: false, aborted: true, error: err instanceof Error ? err.message : 'STALE_EPOCH' };
        }
      }
      if (aborted || activeSignal?.aborted || !this.isRunning()) {
        aborted = true;
        if (activeSignal?.aborted) staleEpochAbort = true;
        return { ok: false, aborted: true, error: staleEpochAbort ? 'STALE_EPOCH: Script aborted' : 'Script aborted' };
      }
      if (options.canDispatchInput && !options.canDispatchInput()) {
        aborted = true;
        return { ok: false, aborted: true, error: 'HUMAN_IN_CONTROL' };
      }
      return { ok: true };
    };

    const resolveInPageCall = (reqId: string, reply: Record<string, unknown>): void => {
      if (!this.isRunning()) return;
      const expr = `globalThis[Symbol.for(${JSON.stringify(`__hi0_r_${nonce}`)})]?.(${JSON.stringify(reqId)}, ${JSON.stringify(reply)})`;
      void this.sendRaw('Runtime.evaluate', { expression: expr }, sessionId, 2_000).catch(
        () => undefined,
      );
    };

    const signalInPageAbort = (): void => {
      aborted = true;
      resolveInPageCall('__abort__', { ok: false, aborted: true, error: 'aborted' });
    };

    const dispatchSingleKey = async (rawKey: string, extraMods = 0): Promise<boolean> => {
      const gate = checkAllowed();
      if (!gate.ok) return false;
      if (inputCount >= maxInputs) return false;
      const spec = resolveFencedScriptKeySpec(rawKey, extraMods);
      inputCount += 1;
      const downParams: Record<string, unknown> = {
        type: 'keyDown',
        key: spec.key,
        modifiers: spec.modifiers,
        ...(spec.code ? { code: spec.code } : {}),
        ...(spec.text !== undefined ? { text: spec.text, unmodifiedText: spec.text } : {}),
        ...(spec.windowsVirtualKeyCode !== undefined
          ? {
              windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
              nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
            }
          : {}),
      };
      const upParams: Record<string, unknown> = {
        type: 'keyUp',
        key: spec.key,
        modifiers: spec.modifiers,
        ...(spec.code ? { code: spec.code } : {}),
        ...(spec.windowsVirtualKeyCode !== undefined
          ? {
              windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
              nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
            }
          : {}),
      };
      await Promise.all([
        this.sendRaw('Input.dispatchKeyEvent', downParams, sessionId, 2_500, activeSignal),
        this.sendRaw('Input.dispatchKeyEvent', upParams, sessionId, 2_500, activeSignal),
      ]);
      return true;
    };

    // Serialize bridged inputs per script run so rapid calls preserve strict FIFO order.
    let bridgeQueue: Promise<void> = Promise.resolve();

    const handleBindingPayload = (rawPayload: string): void => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawPayload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || msg.nonce !== nonce) {
        return;
      }
      const kind = typeof msg.kind === 'string' ? msg.kind : '';
      if (kind === 'log') {
        if (typeof msg.message === 'string') {
          pushLog(msg.message);
        }
        return;
      }
      const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
      if (!reqId) return;

      bridgeQueue = bridgeQueue
        .then(async () => {
          const gate = checkAllowed();
          if (!gate.ok) {
            resolveInPageCall(reqId, gate);
            return;
          }
          if (inputCount >= maxInputs) {
            resolveInPageCall(reqId, {
              ok: false,
              aborted: false,
              error: `max_inputs_exceeded (${maxInputs})`,
            });
            return;
          }
          this.touchActivity();
          try {
            if (kind === 'press') {
              const key = typeof msg.key === 'string' ? msg.key.trim() : '';
              if (!key) {
                resolveInPageCall(reqId, { ok: false, error: 'key is required' });
                return;
              }
              const mods = typeof msg.modifiers === 'number' ? msg.modifiers : 0;
              const dispatched = await dispatchSingleKey(key, mods);
              resolveInPageCall(
                reqId,
                dispatched
                  ? { ok: true, key, inputCount }
                  : {
                      ok: false,
                      aborted,
                      error: aborted ? 'HUMAN_IN_CONTROL or aborted' : 'max_inputs_exceeded',
                    },
              );
              return;
            }

            if (kind === 'pressKeys') {
              const rawKeys = Array.isArray(msg.keys)
                ? msg.keys
                    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
                    .slice(0, 64)
                : [];
              const intervalMs =
                typeof msg.intervalMs === 'number' && Number.isFinite(msg.intervalMs)
                  ? Math.max(0, Math.min(500, Math.round(msg.intervalMs)))
                  : 0;
              const mods = typeof msg.modifiers === 'number' ? msg.modifiers : 0;
              let sent = 0;
              for (let i = 0; i < rawKeys.length; i += 1) {
                const ok = await dispatchSingleKey(rawKeys[i]!, mods);
                if (!ok) break;
                sent += 1;
                if (intervalMs > 0 && i < rawKeys.length - 1) {
                  await sleepWithEpochFence(intervalMs, this.epochFence, effectiveFence, 'browser_script.pressKeys');
                }
              }
              resolveInPageCall(reqId, {
                ok: sent > 0 && !aborted,
                sent,
                inputCount,
                ...(aborted ? { aborted: true, error: 'HUMAN_IN_CONTROL or aborted' } : {}),
              });
              return;
            }

            if (kind === 'click') {
              const x = Number(msg.x);
              const y = Number(msg.y);
              if (!Number.isFinite(x) || !Number.isFinite(y)) {
                resolveInPageCall(reqId, { ok: false, error: 'Valid numeric x and y required' });
                return;
              }
              const rawBtn = typeof msg.button === 'string' ? msg.button : 'left';
              const button: HostBrowserMouseButton =
                rawBtn === 'right' || rawBtn === 'middle' ? rawBtn : 'left';
              const clickCount =
                typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount)
                  ? Math.max(1, Math.min(3, Math.round(msg.clickCount)))
                  : 1;
              const modifiers = typeof msg.modifiers === 'number' ? msg.modifiers : 0;
              inputCount += 1;
              await this.sendRaw(
                'Input.dispatchMouseEvent',
                { type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers },
                sessionId,
                2_500,
              );
              await this.sendRaw(
                'Input.dispatchMouseEvent',
                {
                  type: 'mousePressed',
                  x,
                  y,
                  button,
                  buttons: buttonToButtonsBitmask(button),
                  clickCount,
                  modifiers,
                },
                sessionId,
                2_500,
              );
              await this.sendRaw(
                'Input.dispatchMouseEvent',
                {
                  type: 'mouseReleased',
                  x,
                  y,
                  button,
                  buttons: 0,
                  clickCount,
                  modifiers,
                },
                sessionId,
                2_500,
              );
              resolveInPageCall(reqId, { ok: true, x, y, inputCount });
              return;
            }

            if (kind === 'wheel') {
              const x = Number(msg.x);
              const y = Number(msg.y);
              const deltaX = Number(msg.deltaX ?? 0);
              const deltaY = Number(msg.deltaY ?? 0);
              if (
                !Number.isFinite(x) ||
                !Number.isFinite(y) ||
                !Number.isFinite(deltaX) ||
                !Number.isFinite(deltaY)
              ) {
                resolveInPageCall(reqId, { ok: false, error: 'Valid numeric wheel params required' });
                return;
              }
              inputCount += 1;
              await this.sendRaw(
                'Input.dispatchMouseEvent',
                { type: 'mouseWheel', x, y, deltaX, deltaY },
                sessionId,
                2_500,
              );
              resolveInPageCall(reqId, { ok: true, inputCount });
              return;
            }

            if (kind === 'type') {
              const text = typeof msg.text === 'string' ? msg.text.slice(0, 2000) : '';
              if (!text) {
                resolveInPageCall(reqId, { ok: false, error: 'text is required' });
                return;
              }
              inputCount += 1;
              await this.sendRaw('Input.insertText', { text }, sessionId, 2_500);
              resolveInPageCall(reqId, { ok: true, length: text.length, inputCount });
              return;
            }

            resolveInPageCall(reqId, { ok: false, error: `Unsupported input action: ${kind}` });
          } catch (err) {
            resolveInPageCall(reqId, {
              ok: false,
              error: redactSecretText(err instanceof Error ? err.message : String(err)),
            });
          }
        })
        .catch(() => undefined);
    };

    this.runtimeBindingHandlers.set(bindingName, handleBindingPayload);

    const onAbort = () => {
      staleEpochAbort = true;
      signalInPageAbort();
    };
    if (activeSignal) {
      activeSignal.addEventListener('abort', onAbort, { once: true });
    }
    const deadlineTimer = setTimeout(() => {
      signalInPageAbort();
    }, timeoutMs);
    deadlineTimer.unref?.();

    try {
      await this.sendRaw('Runtime.addBinding', { name: bindingName }, sessionId, 3_000);
      if (targetId === this.activeTabId || this.tabs.size <= 1) {
        await this.sendRaw('Page.bringToFront', {}, sessionId, 1_500).catch(() => undefined);
      }

      const wrappedExpr = `(async () => {
  const __nonce = ${JSON.stringify(nonce)};
  const __bindingName = ${JSON.stringify(bindingName)};
  const __binding = globalThis[__bindingName];
  const __resSym = Symbol.for('__hi0_r_' + __nonce);
  let __seq = 0;
  let __aborted = false;
  const __pending = new Map();
  const __sleepers = new Set();
  const __abortErr = () => {
    const e = new Error('HI0_SCRIPT_ABORTED');
    e.name = 'Hi0ScriptAbortError';
    return e;
  };
  globalThis[__resSym] = (id, res) => {
    if (id === '__abort__') {
      __aborted = true;
      for (const [k, entry] of __pending.entries()) {
        __pending.delete(k);
        entry.reject(__abortErr());
      }
      for (const s of Array.from(__sleepers)) {
        __sleepers.delete(s);
        clearTimeout(s.timer);
        s.reject(__abortErr());
      }
      return;
    }
    const entry = __pending.get(id);
    if (entry) {
      __pending.delete(id);
      if (res && res.aborted) {
        __aborted = true;
        entry.reject(__abortErr());
        return;
      }
      entry.resolve(res);
    }
  };
  const __call = (kind, data) => {
    if (__aborted) return Promise.reject(__abortErr());
    if (typeof __binding !== 'function') return Promise.resolve({ ok: false, error: 'binding_unavailable' });
    const reqId = String(++__seq);
    return new Promise((resolve, reject) => {
      __pending.set(reqId, { resolve, reject });
      __binding(JSON.stringify({ nonce: __nonce, reqId, kind, ...(data || {}) }));
    });
  };
  const __sleep = (ms) => {
    if (__aborted) return Promise.reject(__abortErr());
    const delay = Math.max(0, Math.min(10000, Number(ms) || 0));
    return new Promise((resolve, reject) => {
      const entry = { timer: null, reject };
      entry.timer = setTimeout(() => {
        __sleepers.delete(entry);
        if (__aborted) reject(__abortErr());
        else resolve();
      }, delay);
      __sleepers.add(entry);
    });
  };
  const __nextFrame = () => {
    if (__aborted) return Promise.reject(__abortErr());
    return new Promise((resolve, reject) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (__aborted) reject(__abortErr());
          else resolve();
        });
      } else {
        __sleep(16).then(resolve, reject);
      }
    });
  };
  const __snapshotSig = (val) => {
    if (typeof val === 'string') return val;
    try { return JSON.stringify(val); } catch (_) { return String(val); }
  };
  const __waitForChange = async (readFn, opts) => {
    const t0 = Date.now();
    const timeout = Math.max(20, Math.min(5000, Number(opts && opts.timeoutMs) || 220));
    const poll = Math.max(10, Math.min(200, Number(opts && opts.pollMs) || 20));
    const baseline = opts && 'baseline' in opts ? opts.baseline : await readFn();
    const baseSig = __snapshotSig(baseline);
    while (Date.now() - t0 < timeout) {
      if (__aborted) throw __abortErr();
      await __sleep(poll);
      const cur = await readFn();
      if (__snapshotSig(cur) !== baseSig) {
        return { changed: true, value: cur, waitedMs: Date.now() - t0 };
      }
    }
    const finalVal = await readFn();
    return { changed: __snapshotSig(finalVal) !== baseSig, value: finalVal, waitedMs: Date.now() - t0 };
  };
  const hi0 = Object.freeze({
    press: async (key, opts) => {
      const res = await __call('press', { key: String(key || ''), ...(opts && typeof opts === 'object' ? opts : {}) });
      const settleMs = opts && typeof opts.settleMs === 'number' ? opts.settleMs : 0;
      if (settleMs > 0) await __sleep(settleMs);
      return res;
    },
    pressAndWait: async (key, readFn, opts) => {
      const before = typeof readFn === 'function' ? await readFn() : null;
      const pressRes = await __call('press', { key: String(key || ''), ...(opts && typeof opts === 'object' ? opts : {}) });
      if (typeof readFn !== 'function') {
        await __nextFrame();
        return { ...pressRes, changed: true, before: null, after: null, waitedMs: 16 };
      }
      const waited = await __waitForChange(readFn, {
        baseline: before,
        timeoutMs: opts && typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 260,
        pollMs: opts && typeof opts.pollMs === 'number' ? opts.pollMs : 20,
      });
      const settleMs = opts && typeof opts.settleMs === 'number' ? opts.settleMs : 0;
      let finalAfter = waited.value;
      let totalWaitedMs = waited.waitedMs;
      if (waited.changed && settleMs > 0) {
        const remainingSettle = Math.max(0, settleMs - waited.waitedMs);
        if (remainingSettle > 0) {
          await __sleep(remainingSettle);
          totalWaitedMs += remainingSettle;
        }
        finalAfter = await readFn();
      }
      return { ...pressRes, changed: waited.changed, before, after: finalAfter, waitedMs: totalWaitedMs };
    },
    pressKeys: (keys, opts) => __call('pressKeys', { keys: Array.isArray(keys) ? keys.map(String) : [], ...(opts && typeof opts === 'object' ? opts : {}) }),
    click: (x, y, opts) => __call('click', { x: Number(x), y: Number(y), ...(opts && typeof opts === 'object' ? opts : {}) }),
    clickText: async (text) => {
      if (__aborted) throw __abortErr();
      const needle = String(text || '').trim().toLowerCase();
      if (!needle) return { ok: false, error: 'text_required' };
      const isVis = (el) => {
        if (!el || typeof el.getBoundingClientRect !== 'function') return false;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const st = window.getComputedStyle(el);
        return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity || '1') > 0.04;
      };
      const cands = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], [tabindex]'));
      let best = null;
      for (const el of cands) {
        if (!isVis(el)) continue;
        const label = String(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        if (!label) continue;
        if (label === needle) { best = el; break; }
        if (!best && label.includes(needle)) best = el;
      }
      if (!best) return { ok: false, error: 'element_not_found' };
      try { best.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
      const r = best.getBoundingClientRect();
      return await __call('click', { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
    },
    type: (text) => __call('type', { text: String(text || '') }),
    wheel: (x, y, deltaX, deltaY) => __call('wheel', { x: Number(x), y: Number(y), deltaX: Number(deltaX || 0), deltaY: Number(deltaY || 0) }),
    sleep: __sleep,
    nextFrame: __nextFrame,
    waitForChange: __waitForChange,
    log: (msg) => {
      if (typeof __binding === 'function') {
        __binding(JSON.stringify({ nonce: __nonce, kind: 'log', message: typeof msg === 'string' ? msg : JSON.stringify(msg) }));
      }
    },
    stopped: () => __aborted,
  });
  try {
    const __value = await (async (hi0) => {
${rawCode}
    })(hi0);
    return {
      __hi0ScriptOk: true,
      url: location.href || '',
      title: String(document.title || ''),
      value: __value === undefined ? null : __value,
    };
  } finally {
    delete globalThis[__resSym];
    try { delete globalThis[__bindingName]; } catch (_) {}
  }
})()`;

      const evalRes = (await this.sendRaw(
        'Runtime.evaluate',
        {
          expression: wrappedExpr,
          returnByValue: true,
          awaitPromise: true,
        },
        sessionId,
        timeoutMs + 2_500,
        activeSignal,
      )) as {
        result?: {
          value?: {
            __hi0ScriptOk?: boolean;
            url?: string;
            title?: string;
            value?: unknown;
          };
        };
        exceptionDetails?: {
          text?: string;
          exception?: { description?: string; value?: unknown };
        };
      };

      await bridgeQueue.catch(() => undefined);

      if (evalRes?.exceptionDetails) {
        const errText =
          evalRes.exceptionDetails.exception?.description ??
          (typeof evalRes.exceptionDetails.exception?.value === 'string'
            ? evalRes.exceptionDetails.exception.value
            : undefined) ??
          evalRes.exceptionDetails.text ??
          'Browser script threw an exception';
        const tab = this.tabs.get(targetId);
        return {
          ok: false,
          targetId,
          ...(tab?.url ? { url: tab.url } : {}),
          ...(tab?.title ? { title: tab.title } : {}),
          logs,
          inputCount,
          elapsedMs: Date.now() - startedAt,
          ...(aborted ? { aborted: true } : {}),
          error: redactSecretText(String(errText)).slice(0, 600),
        };
      }

      const out = evalRes?.result?.value;
      const tab = this.tabs.get(targetId);
      return {
        ok: !aborted,
        targetId,
        url: typeof out?.url === 'string' && out.url ? out.url : tab?.url,
        title: typeof out?.title === 'string' ? out.title : tab?.title,
        value: out?.value ?? null,
        logs,
        inputCount,
        elapsedMs: Date.now() - startedAt,
        ...(aborted ? { aborted: true, error: 'Script aborted or timed out' } : {}),
      };
    } catch (err) {
      const tab = this.tabs.get(targetId);
      const stale = staleEpochAbort || isStaleEpochError(err);
      return {
        ok: false,
        targetId,
        ...(tab?.url ? { url: tab.url } : {}),
        ...(tab?.title ? { title: tab.title } : {}),
        logs,
        inputCount,
        elapsedMs: Date.now() - startedAt,
        ...(aborted || stale ? { aborted: true } : {}),
        ...(stale ? { errorCode: 'STALE_EPOCH' as const } : {}),
        error: redactSecretText(err instanceof Error ? err.message : String(err)).slice(0, 600),
      };
    } finally {
      clearTimeout(deadlineTimer);
      if (activeSignal) {
        activeSignal.removeEventListener('abort', onAbort);
      }
      composedSignal.dispose();
      this.runtimeBindingHandlers.delete(bindingName);
      if (this.isRunning()) {
        void this.sendRaw('Runtime.removeBinding', { name: bindingName }, sessionId, 1_500).catch(
          () => undefined,
        );
      }
    }
  }
}
