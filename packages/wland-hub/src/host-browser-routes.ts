import { rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket } from 'ws';
import {
  encodeHostBrowserFrame,
  validateHostBrowserCdpCommand,
  validateHostBrowserNavigationUrl,
  type HostBrowserActiveSurface,
  type HostBrowserCdpCallOptions,
  type HostBrowserConsoleQuery,
  type HostBrowserConsoleResult,
  type HostBrowserContextInfo,
  type HostBrowserDialogPolicy,
  type HostBrowserDialogQuery,
  type HostBrowserDialogResult,
  type HostBrowserFrameEvent,
  type HostBrowserFrameSubscribeOptions,
  type HostBrowserHistoryAction,
  type HostBrowserHistoryResult,
  type HostBrowserImportedSessionStatus,
  type HostBrowserInputEvent,
  type HostBrowserMouseButton,
  type HostBrowserNavigateResult,
  type HostBrowserNavigationEvent,
  type HostBrowserNavigationUrlOptions,
  type HostBrowserNetworkQuery,
  type HostBrowserNetworkResult,
  type HostBrowserPageSnapshot,
  type HostBrowserScreenshotResult,
  type HostBrowserScriptOptions,
  type HostBrowserScriptResult,
  type HostBrowserSessionImportInput,
  type HostBrowserSessionImportResult,
  type HostBrowserSessionWipeResult,
  type HostBrowserStateEvent,
  type HostBrowserStatus,
  type HostBrowserTabItem,
  type HostBrowserTabOwnerOptions,
  type HostBrowserTabsResponse,
  type HostBrowserUnavailableReason,
  type HostBrowserViewport,
} from './host-browser-manager.js';
import { MAX_BROWSER_SESSION_IMPORT_BYTES } from './host-browser-session-import.js';
import type { OffscreenPageVerificationResult } from './deliverable-quality-gate.js';
import type {
  CdpBatchCommand,
  CdpBatchResult,
  CdpCallOptions,
  CdpCommandResult,
  CdpTarget,
  LaunchAppResult,
} from './vm-driver.js';

const MAX_WS_INCOMING_BYTES = 64 * 1024;
const MAX_WS_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
const MAX_WS_BUFFERED_BYTES = 6 * 1024 * 1024;
const MAX_CLIENT_FRAMES_IN_FLIGHT = 2;
const MAX_CLIENT_INPUT_IN_FLIGHT = 4;
const CLIENT_RESIZE_DEBOUNCE_MS = 50;
const BROWSER_APP_ALIASES = new Set(['chromium', 'chromium-browser', 'chrome', 'browser']);
const VALID_MOUSE_EVENT_TYPES = new Set(['mouseMoved', 'mousePressed', 'mouseReleased']);
const VALID_MOUSE_BUTTONS = new Set(['none', 'left', 'middle', 'right', 'back', 'forward']);
const VALID_KEY_EVENT_TYPES = new Set(['keyDown', 'keyUp', 'char']);
const VALID_HISTORY_ACTIONS = new Set(['back', 'forward', 'reload', 'stop']);

const SURFACE_CLAIMING_CDP_METHODS = new Set([
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.reload',
  'Page.bringToFront',
  'Target.createTarget',
  'Target.activateTarget',
  'DOM.focus',
  'DOM.setAttributeValue',
  'DOM.setNodeValue',
  'DOM.setOuterHTML',
  'Emulation.setFocusEmulationEnabled',
]);

/**
 * Determine whether an Agent CDP command represents an active navigation, tab-creation,
 * focus, or input interaction that should claim `activeSurface = 'host-browser'`.
 * Read-only introspection/probing (`Runtime.evaluate`, `DOM.getDocument`, `Accessibility.*`,
 * `Page.captureScreenshot`, `Page.getFrameTree`, `Target.getTargets`, etc.) returns `false`
 * so passive probes never steal active surface focus from Wayland apps.
 */
export function shouldCdpMethodClaimActiveSurface(method: string): boolean {
  const clean = typeof method === 'string' ? method.trim() : '';
  if (!clean) return false;
  if (clean.startsWith('Input.')) return true;
  return SURFACE_CLAIMING_CDP_METHODS.has(clean);
}

export const MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH = 1024;
export const MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT = 640;
export const MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT = 1800;

type HostBrowserResizeDecision =
  | boolean
  | {
      allowed: boolean;
      minWidth?: number;
      minHeight?: number;
      maxHeight?: number;
    };

export type HostBrowserErrorCode =
  | 'INVALID_URL'
  | 'BLOCKED_URL'
  | 'PREVIEW_NOT_FOUND'
  | 'HOST_BROWSER_UNAVAILABLE'
  | 'NAVIGATE_FAILED';

export interface HostBrowserLike {
  isAvailable(): boolean;
  isRunning(): boolean;
  getStatus(): HostBrowserStatus;
  ensureStarted(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  setDownloadsDir(dir: string, spaceDir?: string): Promise<void>;
  switchProfileDir?(profileDir: string, downloadsDir?: string, spaceDir?: string): Promise<void>;
  clearBrowserData?(): Promise<{ ok: boolean; error?: string }>;
  getImportedSessionStatus?(): Promise<HostBrowserImportedSessionStatus>;
  importBrowserSession?(
    input: HostBrowserSessionImportInput,
  ): Promise<HostBrowserSessionImportResult>;
  wipeImportedSession?(): Promise<HostBrowserSessionWipeResult>;
  setColorScheme?(theme: 'light' | 'dark'): Promise<void>;
  listTabs(): Promise<HostBrowserTabsResponse>;
  newTab(
    url?: string,
    options?: { background?: boolean } & HostBrowserTabOwnerOptions,
  ): Promise<HostBrowserTabsResponse>;
  setViewerFocusOwner?(ownerKey: string | null): Promise<void> | void;
  getViewerFocusOwner?(): string | null;
  activateTab(targetId: string): Promise<HostBrowserTabsResponse>;
  closeTab(targetId: string): Promise<HostBrowserTabsResponse>;
  navigate(targetId: string, url: string): Promise<HostBrowserNavigateResult>;
  history(targetId: string, action: HostBrowserHistoryAction): Promise<HostBrowserHistoryResult>;
  inspectContext?(targetId: string, x: number, y: number): Promise<HostBrowserContextInfo>;
  resizeViewport(width: number, height: number, dpr?: number): Promise<HostBrowserViewport>;
  closeAll(): Promise<HostBrowserTabsResponse>;
  captureScreenshot(
    targetId?: string,
    options?: { format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<HostBrowserScreenshotResult>;
  getTabSnapshot?(
    targetId: string,
    options?: { forceRefresh?: boolean; maxAgeMs?: number },
  ): Promise<{ buffer: Buffer; seq: number } | null>;
  getLatestScreencastJpeg?(
    targetId?: string,
  ): {
    buffer: Buffer;
    updatedAt: number;
    live?: boolean;
    capturedAt?: number;
    targetId?: string;
    seq?: number;
    hash?: string;
  } | null;
  onScreencastFrame?(
    listener: (info: { targetId: string; seq: number }) => void,
  ): () => void;
  inspectActivePageSnapshot?(
    targetId?: string,
    timeoutMs?: number,
  ): Promise<HostBrowserPageSnapshot>;
  runBrowserScript?(
    options: HostBrowserScriptOptions,
  ): Promise<HostBrowserScriptResult>;
  subscribeFrames(
    cb: (frame: HostBrowserFrameEvent) => void,
    options?: HostBrowserFrameSubscribeOptions,
  ): () => void;
  notifyFrameSubscriberReady?(): void;
  ensureScreencast?(): Promise<void>;
  subscribeState(cb: (state: HostBrowserStateEvent) => void): () => void;
  subscribeNavigation?(cb: (event: HostBrowserNavigationEvent) => void): () => void;
  dispatchInput(
    inputEvent: HostBrowserInputEvent,
    targetId?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  hasTrackedTarget?(targetId: string): boolean;
  getMainFrameId?(targetId?: string): string | null;
  cdpTargets(options?: CdpCallOptions & { forceRefresh?: boolean }): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpBatchResult>;
  getConsoleLogs?(options?: HostBrowserConsoleQuery): HostBrowserConsoleResult;
  getNetworkLogs?(options?: HostBrowserNetworkQuery): HostBrowserNetworkResult;
  getDialogLogs?(options?: HostBrowserDialogQuery): HostBrowserDialogResult;
  setDialogPolicy?(policy: HostBrowserDialogPolicy): HostBrowserDialogPolicy;
  verifyOffscreenPageUrl?(
    url: string,
    options?: { timeoutMs?: number },
  ): Promise<OffscreenPageVerificationResult>;
  inspectOffscreenPageUrl?(
    url: string,
    options?: {
      timeoutMs?: number;
      width?: number;
      height?: number;
      theme?: 'light' | 'dark';
      captureScreenshot?: boolean;
      actions?: ReadonlyArray<{
        type: 'eval' | 'click' | 'type' | 'wait';
        selector?: string;
        expression?: string;
        text?: string;
        ms?: number;
      }>;
    },
  ): Promise<OffscreenPageVerificationResult>;
}

export interface HostBrowserRuntimeBridge {
  isEnabled(): boolean;
  isRunning(): boolean;
  getStatus?(): HostBrowserStatus;
  getLatestScreencastJpeg?(
    targetId?: string,
  ): {
    buffer: Buffer;
    updatedAt: number;
    live?: boolean;
    capturedAt?: number;
    targetId?: string;
    seq?: number;
    hash?: string;
  } | null;
  onScreencastFrame?(
    listener: (info: { targetId: string; seq: number }) => void,
  ): () => void;
  inspectActivePageSnapshot?(
    targetId?: string,
    timeoutMs?: number,
  ): Promise<HostBrowserPageSnapshot>;
  runBrowserScript?(
    options: HostBrowserScriptOptions,
  ): Promise<HostBrowserScriptResult>;
  getActiveSurface(): HostBrowserActiveSurface;
  getActiveTabId?(): string | null;
  listTabs?(): Promise<HostBrowserTabsResponse | null>;
  launchApp(
    app: string,
    args?: string[],
    owner?: HostBrowserTabOwnerOptions,
  ): Promise<LaunchAppResult | null>;
  openTab?(
    url: string,
    options?: { background?: boolean } & HostBrowserTabOwnerOptions,
  ): Promise<HostBrowserTabsResponse | null>;
  setViewerFocusOwner?(ownerKey: string | null): Promise<void> | void;
  activateTab?(targetId: string): Promise<HostBrowserTabsResponse | null>;
  closeTab?(targetId: string): Promise<HostBrowserTabsResponse | null>;
  navigateTab?(targetId: string, url: string): Promise<HostBrowserNavigateResult | null>;
  markWaylandActive(): void;
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  shouldPreferForDesktopScreenshot(visibleWaylandWindowCount: number): boolean;
  shouldRouteDefaultCdp(): boolean;
  hasTrackedTarget?(targetId: string): boolean;
  getMainFrameId?(targetId?: string): string | null;
  subscribeNavigation?(cb: (event: HostBrowserNavigationEvent) => void): () => void;
  cdpTargets(options?: CdpCallOptions & { forceRefresh?: boolean }): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch(
    commands: readonly CdpBatchCommand[],
    targetId?: string,
    options?: HostBrowserCdpCallOptions,
  ): Promise<CdpBatchResult>;
  getConsoleLogs?(options?: HostBrowserConsoleQuery): HostBrowserConsoleResult;
  getNetworkLogs?(options?: HostBrowserNetworkQuery): HostBrowserNetworkResult;
  getDialogLogs?(options?: HostBrowserDialogQuery): HostBrowserDialogResult;
  setDialogPolicy?(policy: HostBrowserDialogPolicy): HostBrowserDialogPolicy;
  verifyOffscreenPageUrl?(
    url: string,
    options?: { timeoutMs?: number },
  ): Promise<OffscreenPageVerificationResult>;
  inspectOffscreenPageUrl?(
    url: string,
    options?: {
      timeoutMs?: number;
      width?: number;
      height?: number;
      theme?: 'light' | 'dark';
      captureScreenshot?: boolean;
      actions?: ReadonlyArray<{
        type: 'eval' | 'click' | 'type' | 'wait';
        selector?: string;
        expression?: string;
        text?: string;
        ms?: number;
      }>;
    },
  ): Promise<OffscreenPageVerificationResult>;
}

export interface HostBrowserRouteControllerDeps {
  disabled?: boolean;
  hostBrowser: HostBrowserLike | null;
  canForwardInput: (clientId: string) => boolean;
  canForwardResize?: (
    clientId: string,
    size?: { width: number; height: number },
  ) => HostBrowserResizeDecision;
  /** Optional resolver mapping `/workspace/.../*.html` or `file:///workspace/.../*.html` to a tokenized read-only preview URL on the dedicated preview origin. */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  /** Optional resolver mapping `localhost:<port>` / `127.0.0.1:<port>` container dev servers to `http://<port>.hi0.localhost:<hubPort>/...`. */
  resolveDevPortUrl?: (port: number, suffix?: string) => string | null;
  /** Optional provider returning the dedicated preview origin (`http://127.0.0.1:<previewPort>`). */
  getPreviewOrigin?: () => string | null;
  /** Optional provider returning the theme-aware New Tab URL on the dedicated preview origin. */
  getNewTabUrl?: () => string | null;
  /** Optional narrow allowlist predicate permitting only dedicated preview origin and `<port>.hi0.localhost` dev-port URLs. */
  isAllowedLoopbackUrl?: (url: URL) => boolean;
  shadowClientId: string;
  isValidShadowAuthToken: (raw: string | null) => boolean;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  cleanupProfileDir?: string | null;
}

const DEFAULT_OMNIBAR_SEARCH_BASE = 'https://www.google.com/search?q=';

/**
 * Parse a `localhost:<port>` or `127.0.0.1:<port>` (with or without `http://`) target
 * so container dev servers can be seamlessly routed into Host GPU Browser via `DevPortProxy`.
 */
function parseLocalDevServerUrl(raw: string): { port: number; suffix: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#].*)?$/i.test(trimmed)
      ? `http://${trimmed}`
      : null;
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return null;
    if (!u.port) return null;
    const port = Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const suffix = `${u.pathname || '/'}${u.search}${u.hash}`;
    return { port, suffix };
  } catch {
    return null;
  }
}

function isLocalOrContainerHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host.startsWith('127.') ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local')
  ) {
    return true;
  }
  return false;
}

export interface NormalizeHostBrowserUserUrlOptions extends HostBrowserNavigationUrlOptions {
  /**
   * Optional resolver mapping verified `/workspace/.../*.html` or `file:///workspace/.../*.html`
   * targets to the dedicated preview origin's tokenized `/preview/<token>/...` URL.
   */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  /**
   * Optional resolver mapping container `localhost:<port>` / `127.0.0.1:<port>` targets
   * to `http://<port>.hi0.localhost:<hubPort>/...` via `DevPortProxy`.
   */
  resolveDevPortUrl?: (port: number, suffix?: string) => string | null;
}

/**
 * Normalize and strictly validate a user-entered address-bar URL or search query for Host GPU Browser.
 * - Allows `http:`, `https:`, and `about:blank`.
 * - Resolves verified `/workspace/.../*.html` and `file:///workspace/.../*.html` inputs
 *   into the dedicated preview origin's tokenized URL when `options.resolveSpacePreviewUrl` is provided.
 * - Routes `localhost:<port>` / `127.0.0.1:<port>` container dev servers through `DevPortProxy`
 *   (`http://<port>.hi0.localhost:<hubPort>/...`) when `options.resolveDevPortUrl` is provided.
 * - Prepends `https://` for bare domain inputs (e.g. `example.com/docs`) that have no scheme.
 * - Converts natural-language search queries (e.g. `weather tokyo`) into a search engine URL.
 * - Strictly rejects arbitrary `file:`, `chrome:`, `chrome-extension:`, `devtools:`, `view-source:`,
 *   `javascript:`, `data:`, filesystem paths, control chars, and embedded credentials.
 */
export function normalizeHostBrowserUserUrl(
  rawUrl: string,
  options?: NormalizeHostBrowserUserUrlOptions,
): { ok: true; url: string } | { ok: false; error: string; code: HostBrowserErrorCode } {
  if (typeof rawUrl !== 'string') {
    return { ok: false, code: 'INVALID_URL', error: 'URL must be a string' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: 'INVALID_URL', error: 'URL must not be empty' };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, code: 'BLOCKED_URL', error: 'URL contains forbidden control characters' };
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'about:blank') {
    return { ok: true, url: 'about:blank' };
  }
  if (
    options?.resolveSpacePreviewUrl &&
    (trimmed.startsWith('/workspace/') || lower.startsWith('file:///workspace/'))
  ) {
    const previewUrl = options.resolveSpacePreviewUrl(trimmed);
    if (previewUrl) {
      const checked = validateHostBrowserNavigationUrl(previewUrl, options);
      return checked.ok
        ? checked
        : { ok: false, code: 'BLOCKED_URL', error: checked.error };
    }
    return {
      ok: false,
      code: 'PREVIEW_NOT_FOUND',
      error: 'Workspace preview target must be an existing, symlink-free HTML file inside the active Space',
    };
  }
  // Reject raw local filesystem paths instead of turning them into web searches
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    return {
      ok: false,
      code: 'BLOCKED_URL',
      error: 'Local filesystem paths cannot be opened directly in Host GPU Browser',
    };
  }
  // Route container localhost:<port> / 127.0.0.1:<port> dev servers via DevPortProxy when configured
  const localDev = parseLocalDevServerUrl(trimmed);
  if (localDev) {
    if (options?.resolveDevPortUrl) {
      const devUrl = options.resolveDevPortUrl(localDev.port, localDev.suffix);
      if (devUrl) {
        const checked = validateHostBrowserNavigationUrl(devUrl, options);
        return checked.ok
          ? checked
          : { ok: false, code: 'BLOCKED_URL', error: checked.error };
      }
    }
    return {
      ok: false,
      code: 'BLOCKED_URL',
      error: `Loopback host ${trimmed} is not permitted in Host GPU Browser`,
    };
  }
  // Bare container dev-port host input (`myapp.hi0.localhost:1108` or `5173.hi0.localhost:1108`)
  // Checked BEFORE explicit-scheme detection because dots in hostname otherwise match RFC3986 scheme regex.
  if (/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\.hi0\.localhost:\d+(?:[/?#].*)?$/i.test(trimmed)) {
    const checked = validateHostBrowserNavigationUrl(`http://${trimmed}`, options);
    return checked.ok
      ? checked
      : { ok: false, code: 'BLOCKED_URL', error: checked.error };
  }
  // Explicit scheme (http:, https:, or forbidden schemes like javascript:, data:, chrome:, file:, devtools:)
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    const checked = validateHostBrowserNavigationUrl(trimmed, options);
    return checked.ok
      ? checked
      : { ok: false, code: 'BLOCKED_URL', error: checked.error };
  }
  // Bare domain / host input without whitespace (e.g. "example.com/docs")
  if (!trimmed.startsWith('.') && !/\s/.test(trimmed) && trimmed.includes('.')) {
    const checked = validateHostBrowserNavigationUrl(`https://${trimmed}`, options);
    return checked.ok
      ? checked
      : { ok: false, code: 'BLOCKED_URL', error: checked.error };
  }
  // Natural-language search query -> convert to search URL
  return {
    ok: true,
    url: `${DEFAULT_OMNIBAR_SEARCH_BASE}${encodeURIComponent(trimmed)}`,
  };
}

export interface ShouldRouteAppLaunchOptions {
  /** Optional resolver mapping verified `/workspace/.../*.html` targets to a tokenized preview URL. */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  /** Optional resolver mapping container `localhost:<port>` targets to `http://<port>.hi0.localhost:<hubPort>/...`. */
  resolveDevPortUrl?: (port: number, suffix?: string) => string | null;
  /** Optional narrow allowlist predicate permitting controlled loopback URLs (e.g. `<alias>.hi0.localhost:<hubPort>`). */
  isAllowedLoopbackUrl?: (url: URL) => boolean;
}

/**
 * Determine whether an app launch (`POST /api/apps/launch` or MCP `app_launch`) should
 * open a tab in the Host GPU Browser.
 * - Routes browser launches, `http(s)` URLs, verified `/workspace/.../*.html` files (when
 *   `resolveSpacePreviewUrl` is provided), and container `localhost:<port>` dev servers
 *   (when `resolveDevPortUrl` is provided) to Host GPU Browser.
 */
export function shouldRouteAppLaunchToHostBrowser(
  app: string,
  args?: readonly string[],
  options?: ShouldRouteAppLaunchOptions,
): { route: boolean; url?: string } {
  const trimmed = app.trim();
  if (!trimmed) return { route: false };
  const lower = trimmed.toLowerCase();

  const tryResolveHttpOrLocal = (rawTarget: string): { route: boolean; url?: string } => {
    const localDev = parseLocalDevServerUrl(rawTarget);
    if (localDev) {
      if (options?.resolveDevPortUrl) {
        const devUrl = options.resolveDevPortUrl(localDev.port, localDev.suffix);
        if (devUrl) {
          return { route: true, url: devUrl };
        }
      }
      return { route: false };
    }
    const checked = validateHostBrowserNavigationUrl(
      rawTarget,
      options?.isAllowedLoopbackUrl
        ? { isAllowedLoopbackUrl: options.isAllowedLoopbackUrl }
        : undefined,
    );
    if (!checked.ok) {
      return { route: false };
    }
    if (checked.url === 'about:blank') {
      return { route: true, url: 'about:blank' };
    }
    try {
      const parsed = new URL(checked.url);
      if (isLocalOrContainerHostname(parsed.hostname) && !options?.isAllowedLoopbackUrl?.(parsed)) {
        return { route: false };
      }
      return { route: true, url: checked.url };
    } catch {
      return { route: false };
    }
  };

  if (BROWSER_APP_ALIASES.has(lower)) {
    const firstTargetArg = (args ?? [])
      .map((a) => a.trim())
      .find((a) => a.length > 0 && !a.startsWith('-'));
    if (!firstTargetArg) {
      return { route: true };
    }
    const argLower = firstTargetArg.toLowerCase();
    if (firstTargetArg.startsWith('/') || argLower.startsWith('file:')) {
      const previewUrl = options?.resolveSpacePreviewUrl?.(firstTargetArg) ?? null;
      if (previewUrl) {
        return { route: true, url: previewUrl };
      }
      return { route: false };
    }
    return tryResolveHttpOrLocal(firstTargetArg);
  }

  if (lower.startsWith('file:') || trimmed.startsWith('/workspace/')) {
    const previewUrl = options?.resolveSpacePreviewUrl?.(trimmed) ?? null;
    if (previewUrl) {
      return { route: true, url: previewUrl };
    }
    return { route: false };
  }

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    return tryResolveHttpOrLocal(trimmed);
  }

  return { route: false };
}

function extractCdpMouseCursor(
  method: string,
  params?: Record<string, unknown>,
): { x: number; y: number; action: string } | null {
  if (method !== 'Input.dispatchMouseEvent' || !params) return null;
  const x = typeof params.x === 'number' && Number.isFinite(params.x) ? params.x : null;
  const y = typeof params.y === 'number' && Number.isFinite(params.y) ? params.y : null;
  if (x === null || y === null) return null;
  const rawType = typeof params.type === 'string' ? params.type : '';
  if (rawType === 'mousePressed') return { x, y, action: 'click' };
  if (rawType === 'mouseWheel') return { x, y, action: 'scroll' };
  if (rawType === 'mouseMoved') return { x, y, action: 'move' };
  return null;
}

function validateCdpCommandSafety(
  method: string,
  params?: Record<string, unknown>,
  options?: HostBrowserNavigationUrlOptions,
): string | null {
  const check = validateHostBrowserCdpCommand(method, params, options);
  return check.ok ? null : check.error;
}

export function createHostBrowserRouteController(deps: HostBrowserRouteControllerDeps) {
  const { hostBrowser, canForwardInput, readJsonBody, sendJson } = deps;
  const canForwardResize = deps.canForwardResize ?? canForwardInput;
  const navUrlOptions: HostBrowserNavigationUrlOptions | undefined = deps.isAllowedLoopbackUrl
    ? { isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl }
    : undefined;
  const userUrlOptions: NormalizeHostBrowserUserUrlOptions | undefined =
    deps.isAllowedLoopbackUrl || deps.resolveSpacePreviewUrl || deps.resolveDevPortUrl
      ? {
          ...(deps.isAllowedLoopbackUrl ? { isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl } : {}),
          ...(deps.resolveSpacePreviewUrl
            ? { resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl }
            : {}),
          ...(deps.resolveDevPortUrl ? { resolveDevPortUrl: deps.resolveDevPortUrl } : {}),
        }
      : undefined;

  interface WsClientMeta {
    clientId: string;
    stateOnly: boolean;
    readOnly: boolean;
    framesInFlight: number;
    connectedAt: number;
    lastInteractionAt: number;
    lastResizeAt: number;
    visible: boolean;
    /** Explicit viewer focus state when reported (`true`/`false`), or `null` for legacy clients. */
    focused: boolean | null;
    /** Most recent validated viewport dimensions requested by this viewer (re-applied on leader handoff). */
    lastRequestedViewport?: { width: number; height: number; dpr?: number };
    cleanup: () => void;
  }

  const wsClients = new Map<WebSocket, WsClientMeta>();
  let resizeLeaderWs: WebSocket | null = null;
  let unsubFrames: (() => void) | null = null;
  let unsubState: (() => void) | null = null;
  let lastFramePacket: Buffer | null = null;
  let lastFrameTargetId: string | null = null;
  let lastFrameViewportSig: string | null = null;
  let lastActiveSurface: HostBrowserActiveSurface = null;
  let lastBroadcastSurface: HostBrowserActiveSurface | undefined = undefined;
  let cachedTabs: HostBrowserTabItem[] = [];
  let cachedTabsEpoch = 0;
  let pendingSurfaceHydration: Promise<void> | null = null;
  let closed = false;

  const isMcpSidebarClientId = (id: string): boolean =>
    id === 'mcp-console' || id.startsWith('mcp-app:');

  const isDesktopFrameClient = (meta: { clientId: string; stateOnly: boolean }): boolean =>
    !meta.stateOnly &&
    meta.clientId !== deps.shadowClientId &&
    !isMcpSidebarClientId(meta.clientId);

  const isEligibleResizeLeader = (ws: WebSocket, meta: WsClientMeta): boolean =>
    !meta.stateOnly &&
    !meta.readOnly &&
    meta.visible &&
    ws.readyState !== WebSocket.CLOSING &&
    ws.readyState !== WebSocket.CLOSED;

  const scoreViewportForResizeLeader = (
    vp?: { width: number; height: number },
  ): number => {
    if (!vp || vp.width <= 0 || vp.height <= 0) return 0;
    const area = vp.width * vp.height;
    const aspect = vp.width / vp.height;
    // Heavily penalize abnormally squashed/ultra-flat viewports (e.g. half-height split tabs
    // like 1267x454) so a full desktop Hi0 window always wins resize leadership over them.
    if (vp.height < 520 || aspect > 2.35) {
      return area * 0.4;
    }
    return area;
  };

  const electFallbackResizeLeader = (): void => {
    let bestWs: WebSocket | null = null;
    let bestMeta: WsClientMeta | null = null;
    for (const [candidate, meta] of wsClients.entries()) {
      if (!isEligibleResizeLeader(candidate, meta)) continue;
      if (!bestMeta) {
        bestWs = candidate;
        bestMeta = meta;
        continue;
      }
      const candDesktop = isDesktopFrameClient(meta);
      const bestDesktop = isDesktopFrameClient(bestMeta);
      if (candDesktop !== bestDesktop) {
        if (candDesktop) {
          bestWs = candidate;
          bestMeta = meta;
        }
        continue;
      }
      const candFocused = meta.focused === true ? 2 : meta.focused === null ? 1 : 0;
      const bestFocused = bestMeta.focused === true ? 2 : bestMeta.focused === null ? 1 : 0;
      if (candFocused !== bestFocused) {
        if (candFocused > bestFocused) {
          bestWs = candidate;
          bestMeta = meta;
        }
        continue;
      }
      if (meta.lastInteractionAt !== bestMeta.lastInteractionAt) {
        if (meta.lastInteractionAt > bestMeta.lastInteractionAt) {
          bestWs = candidate;
          bestMeta = meta;
        }
        continue;
      }
      const candScore = scoreViewportForResizeLeader(meta.lastRequestedViewport);
      const bestScore = scoreViewportForResizeLeader(bestMeta.lastRequestedViewport);
      if (candScore !== bestScore) {
        if (candScore > bestScore) {
          bestWs = candidate;
          bestMeta = meta;
        }
        continue;
      }
      if (meta.connectedAt > bestMeta.connectedAt) {
        bestWs = candidate;
        bestMeta = meta;
      }
    }
    resizeLeaderWs = bestWs;
  };

  const promoteResizeLeader = (
    ws: WebSocket,
    meta: WsClientMeta,
    scheduleResize: (dims: { width: number; height: number; dpr?: number }) => void,
  ): void => {
    const prevLeader = resizeLeaderWs;
    if (prevLeader && prevLeader !== ws) {
      const prevMeta = wsClients.get(prevLeader);
      if (prevMeta && prevMeta.focused === true) {
        prevMeta.focused = false;
      }
    }
    resizeLeaderWs = ws;
    if (prevLeader !== ws && meta.lastRequestedViewport) {
      meta.lastResizeAt = Date.now();
      scheduleResize(meta.lastRequestedViewport);
    }
  };

  const hasOtherVisibleClient = (excludeWs: WebSocket): boolean => {
    for (const [other, meta] of wsClients.entries()) {
      if (other === excludeWs) continue;
      if (isEligibleResizeLeader(other, meta) && meta.focused !== false) {
        return true;
      }
    }
    return false;
  };

  const canClientLeadResize = (
    ws: WebSocket,
    meta: WsClientMeta,
    explicitFocused: boolean | undefined,
  ): boolean => {
    if (!meta.visible) return false;
    // Unfocused secondary window never hijacks viewport while another visible viewer is open
    if (explicitFocused === false && hasOtherVisibleClient(ws)) {
      return false;
    }
    const leaderMeta = resizeLeaderWs ? wsClients.get(resizeLeaderWs) : undefined;
    if (!resizeLeaderWs || !leaderMeta || !isEligibleResizeLeader(resizeLeaderWs, leaderMeta)) {
      resizeLeaderWs = ws;
      return true;
    }
    if (resizeLeaderWs === ws) {
      return true;
    }
    const thisDesktop = isDesktopFrameClient(meta);
    const leaderDesktop = isDesktopFrameClient(leaderMeta);

    // Explicitly focused viewer claims leadership cleanly
    if (explicitFocused === true && (thisDesktop || !leaderDesktop || leaderMeta.focused !== true)) {
      if (leaderMeta.focused === true) {
        leaderMeta.focused = false;
      }
      resizeLeaderWs = ws;
      return true;
    }
    // Desktop viewer beats side-pane viewer unless side-pane is explicitly focused and desktop isn't
    if (thisDesktop && !leaderDesktop && leaderMeta.focused !== true) {
      resizeLeaderWs = ws;
      return true;
    }
    // If leader has explicit focus or recent user interaction, non-focused secondary viewers stay out
    if (leaderMeta.focused === true && meta.focused !== true) {
      return false;
    }
    if (leaderMeta.lastInteractionAt > 0 && meta.lastInteractionAt < leaderMeta.lastInteractionAt) {
      return false;
    }
    // Two concurrent desktop viewers without explicit focus (e.g. Preview app + background tab):
    // strictly monotonic viewport-score upgrade lets a full desktop window (e.g. 1280x700)
    // replace an abnormally squashed background tab (e.g. 1267x454) with zero ping-pong,
    // while otherwise honoring the active leader until it closes, hides, or loses focus.
    if (
      thisDesktop &&
      leaderDesktop &&
      meta.focused !== true &&
      meta.lastInteractionAt === 0 &&
      leaderMeta.lastResizeAt > 0
    ) {
      const candScore = scoreViewportForResizeLeader(meta.lastRequestedViewport);
      const leaderScore = scoreViewportForResizeLeader(leaderMeta.lastRequestedViewport);
      if (candScore > 0 && leaderScore > 0 && candScore > leaderScore * 1.15) {
        resizeLeaderWs = ws;
        return true;
      }
      return false;
    }
    return true;
  };

  const hasDesktopFrameClients = (): boolean => {
    for (const [client, meta] of wsClients.entries()) {
      if (!isDesktopFrameClient(meta)) continue;
      if (client.readyState === WebSocket.CLOSING || client.readyState === WebSocket.CLOSED) continue;
      return true;
    }
    return false;
  };

  const hasFrameClients = (): boolean => {
    for (const meta of wsClients.values()) {
      if (!meta.stateOnly) return true;
    }
    return false;
  };

  const areAllFrameClientsBackpressured = (): boolean => {
    let openFrameClients = 0;
    for (const [client, meta] of wsClients.entries()) {
      if (meta.stateOnly || client.readyState !== WebSocket.OPEN) continue;
      openFrameClients += 1;
      const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
      const backedUp =
        buffered > MAX_WS_BACKPRESSURE_BYTES ||
        meta.framesInFlight >= MAX_CLIENT_FRAMES_IN_FLIGHT;
      if (!backedUp) {
        return false;
      }
    }
    return openFrameClients > 0;
  };

  const isEnabled = (): boolean => !deps.disabled && Boolean(hostBrowser?.isAvailable());

  const getUnavailableReason = (): HostBrowserUnavailableReason | undefined => {
    if (deps.disabled) return 'disabled';
    if (!hostBrowser || !hostBrowser.isAvailable()) return 'no_host_browser';
    return hostBrowser.getStatus().unavailableReason;
  };

  const updateCachedTabs = (tabs: HostBrowserTabItem[]): void => {
    cachedTabs = tabs;
    cachedTabsEpoch += 1;
  };

  const broadcastText = (payload: string, excludeWs?: WebSocket): void => {
    for (const client of wsClients.keys()) {
      if (excludeWs && client === excludeWs) continue;
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch {
          // Ignore send errors on closing sockets
        }
      }
    }
  };

  const broadcastStateEvent = (event: HostBrowserStateEvent, excludeWs?: WebSocket): void => {
    lastBroadcastSurface = event.activeSurface ?? null;
    broadcastText(
      JSON.stringify({
        ...event,
        hasDesktopViewer: event.hasDesktopViewer ?? hasDesktopFrameClients(),
      }),
      excludeWs,
    );
  };

  const broadcastViewerPresenceUpdate = (excludeWs?: WebSocket): void => {
    if (closed || !hostBrowser || !isEnabled() || wsClients.size === 0) return;
    const st = hostBrowser.getStatus();
    if (st.running && st.tabCount > 0 && cachedTabs.length === 0) {
      void hostBrowser
        .listTabs()
        .then((tabsRes) => {
          if (closed || !hostBrowser || !isEnabled() || wsClients.size === 0) return;
          if (tabsRes.ok && tabsRes.tabs.length > 0) {
            updateCachedTabs(tabsRes.tabs);
          }
          const latest = hostBrowser.getStatus();
          if (latest.running && latest.tabCount > 0 && cachedTabs.length === 0) return;
          const snap = buildStateSnapshot();
          if (snap) broadcastStateEvent(snap, excludeWs);
        })
        .catch(() => undefined);
      return;
    }
    const snap = buildStateSnapshot();
    if (snap) broadcastStateEvent(snap, excludeWs);
  };

  const buildStateSnapshot = (overrides?: {
    running?: boolean;
    tabs?: HostBrowserTabItem[];
    activeTabId?: string | null;
  }): HostBrowserStateEvent | null => {
    if (!hostBrowser) return null;
    const st = hostBrowser.getStatus();
    const running = overrides?.running ?? st.running;
    const tabs = overrides?.tabs ?? (running ? cachedTabs : []);
    const activeTabId =
      overrides?.activeTabId !== undefined
        ? overrides.activeTabId
        : running
          ? st.activeTabId
          : null;
    return {
      type: 'state',
      backend: 'host-cdp',
      running,
      tabs,
      activeTabId,
      viewport: st.viewport,
      lastDownload: st.lastDownload ?? null,
      activeSurface: lastActiveSurface,
      hasDesktopViewer: hasDesktopFrameClients(),
    };
  };

  const setActiveSurface = (
    next: HostBrowserActiveSurface,
    opts?: {
      forceBroadcast?: boolean;
      running?: boolean;
      tabs?: HostBrowserTabItem[];
      activeTabId?: string | null;
    },
  ): void => {
    const changed = lastActiveSurface !== next;
    lastActiveSurface = next;
    if (opts?.tabs) {
      updateCachedTabs(opts.tabs);
    }
    if (!(changed || opts?.forceBroadcast) || wsClients.size === 0 || !isEnabled() || !hostBrowser) {
      return;
    }

    const st = hostBrowser.getStatus();
    const effectiveRunning = opts?.running ?? st.running;
    const needsTabsHydration =
      !opts?.tabs &&
      effectiveRunning &&
      st.tabCount > 0 &&
      cachedTabs.length === 0;

    if (!needsTabsHydration) {
      const snapshot = buildStateSnapshot({
        running: opts?.running,
        tabs: opts?.tabs,
        activeTabId: opts?.activeTabId,
      });
      if (snapshot) {
        broadcastStateEvent(snapshot);
      }
      return;
    }

    // Hydrate tabs from hostBrowser before broadcasting so we NEVER emit `{ running: true, tabs: [] }`
    // for a running browser with open tabs (which would clear frontend tabs and unmount <Hi0BrowserWindow>).
    if (pendingSurfaceHydration) {
      return;
    }
    const startEpoch = cachedTabsEpoch;
    pendingSurfaceHydration = hostBrowser
      .listTabs()
      .then((tabsRes) => {
        if (closed || !hostBrowser || wsClients.size === 0 || !isEnabled()) return;
        const latestStatus = hostBrowser.getStatus();
        if (cachedTabsEpoch === startEpoch) {
          if (tabsRes.ok && tabsRes.tabs.length > 0) {
            updateCachedTabs(tabsRes.tabs);
          } else if (!latestStatus.running || latestStatus.tabCount === 0) {
            updateCachedTabs([]);
          }
        } else if (lastBroadcastSurface === lastActiveSurface) {
          // A newer authoritative state/tab broadcast already fired with the current surface.
          return;
        }
        if (latestStatus.running && latestStatus.tabCount > 0 && cachedTabs.length === 0) {
          return;
        }
        const snapshot = buildStateSnapshot({
          running: latestStatus.running,
          tabs: latestStatus.running ? cachedTabs : [],
          activeTabId:
            cachedTabsEpoch === startEpoch && tabsRes.ok && tabsRes.activeTabId !== undefined
              ? tabsRes.activeTabId
              : latestStatus.activeTabId,
        });
        if (snapshot) {
          broadcastStateEvent(snapshot);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pendingSurfaceHydration = null;
      });
  };

  const broadcastCursor = (cursor: {
    x: number;
    y: number;
    action?: string;
    ts?: number;
    sessionId?: string;
    client?: string;
    targetId?: string;
  }): void => {
    if (!hasFrameClients()) return;
    if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return;
    const payload = JSON.stringify({
      type: 'cursor',
      x: Math.round(cursor.x),
      y: Math.round(cursor.y),
      ...(cursor.action ? { action: cursor.action } : {}),
      ...(cursor.sessionId ? { sessionId: cursor.sessionId } : {}),
      ...(cursor.client ? { client: cursor.client } : {}),
      ...(cursor.targetId ? { targetId: cursor.targetId } : {}),
      ts: typeof cursor.ts === 'number' && Number.isFinite(cursor.ts) ? cursor.ts : Date.now(),
    });
    for (const [client, meta] of wsClients.entries()) {
      if (meta.stateOnly || client.readyState !== WebSocket.OPEN) continue;
      try {
        client.send(payload);
      } catch {
        // Ignore send errors on closing sockets
      }
    }
  };

  const ensureSubscriptions = (): void => {
    if (!hostBrowser || wsClients.size === 0) return;
    if (hasFrameClients() && !unsubFrames) {
      unsubFrames = hostBrowser.subscribeFrames(
        (frame) => {
          lastFramePacket = frame.packet;
          lastFrameTargetId = frame.targetId;
          lastFrameViewportSig = `${frame.width}x${frame.height}`;
          for (const [client, meta] of wsClients.entries()) {
            if (meta.stateOnly || client.readyState !== WebSocket.OPEN) continue;
            const buffered = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
            if (
              buffered > MAX_WS_BUFFERED_BYTES ||
              meta.framesInFlight >= MAX_CLIENT_FRAMES_IN_FLIGHT
            ) {
              continue;
            }
            try {
              const isRealWs = (client as unknown) instanceof WebSocket;
              if (isRealWs) {
                meta.framesInFlight += 1;
                client.send(frame.packet, { binary: true }, () => {
                  meta.framesInFlight = Math.max(0, meta.framesInFlight - 1);
                  hostBrowser.notifyFrameSubscriberReady?.();
                });
              } else {
                client.send(frame.packet, { binary: true });
              }
            } catch {
              meta.framesInFlight = Math.max(0, meta.framesInFlight - 1);
              hostBrowser.notifyFrameSubscriberReady?.();
            }
          }
        },
        { isBackpressured: areAllFrameClientsBackpressured },
      );
    }
    if (!unsubState) {
      unsubState = hostBrowser.subscribeState((state) => {
        const nextVpSig = `${state.viewport.width}x${state.viewport.height}`;
        if (
          !state.running ||
          state.activeTabId !== lastFrameTargetId ||
          (lastFrameViewportSig && lastFrameViewportSig !== nextVpSig)
        ) {
          lastFramePacket = null;
          lastFrameTargetId = null;
          lastFrameViewportSig = null;
        }
        updateCachedTabs(state.running ? state.tabs : []);
        if (!state.running || state.tabs.length === 0) {
          if (lastActiveSurface === 'host-browser') {
            lastActiveSurface = null;
          }
        }
        broadcastStateEvent({
          ...state,
          activeSurface: lastActiveSurface,
        });
      });
    }
  };

  const teardownSubscriptionsIfIdle = (): void => {
    if (!hasFrameClients() && unsubFrames) {
      unsubFrames();
      unsubFrames = null;
    }
    if (wsClients.size === 0 && unsubState) {
      unsubState();
      unsubState = null;
    }
  };

  const sendInitialWsSnapshot = async (ws: WebSocket, stateOnly: boolean): Promise<void> => {
    if (!hostBrowser || ws.readyState !== WebSocket.OPEN) return;
    const st = hostBrowser.getStatus();
    const tabsRes = st.running ? await hostBrowser.listTabs().catch(() => null) : null;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (tabsRes?.tabs) {
      updateCachedTabs(tabsRes.tabs);
    } else if (!st.running) {
      updateCachedTabs([]);
    }
    const statePayload: HostBrowserStateEvent = {
      type: 'state',
      backend: 'host-cdp',
      running: st.running,
      tabs: tabsRes?.tabs ?? (st.running ? cachedTabs : []),
      activeTabId: tabsRes?.activeTabId ?? st.activeTabId,
      viewport: st.viewport,
      activeSurface: lastActiveSurface,
      hasDesktopViewer: hasDesktopFrameClients(),
    };
    try {
      ws.send(JSON.stringify(statePayload));
      if (!stateOnly && st.running && st.activeTabId) {
        void hostBrowser.ensureScreencast?.().catch(() => undefined);
        if (
          lastFramePacket &&
          lastFrameTargetId === st.activeTabId &&
          ws.bufferedAmount <= MAX_WS_BUFFERED_BYTES
        ) {
          ws.send(lastFramePacket, { binary: true });
        } else {
          // If the page is static and Page.startScreencast does not emit a fresh frame
          // within a short grace window, capture one fallback JPEG seed frame so the
          // viewer never stays stuck on a blank or stale canvas.
          const seedTargetId = st.activeTabId;
          const seedTimer = setTimeout(() => {
            if (
              closed ||
              ws.readyState !== WebSocket.OPEN ||
              ws.bufferedAmount > MAX_WS_BUFFERED_BYTES ||
              (lastFramePacket && lastFrameTargetId === seedTargetId)
            ) {
              return;
            }
            const curStatus = hostBrowser.getStatus();
            if (!curStatus.running || curStatus.activeTabId !== seedTargetId) {
              return;
            }
            void hostBrowser
              .captureScreenshot(seedTargetId, { format: 'jpeg', quality: 94 })
              .then((shot) => {
                if (
                  closed ||
                  !shot.ok ||
                  !shot.buffer ||
                  shot.buffer.length === 0 ||
                  ws.readyState !== WebSocket.OPEN ||
                  ws.bufferedAmount > MAX_WS_BUFFERED_BYTES ||
                  (lastFramePacket && lastFrameTargetId === seedTargetId)
                ) {
                  return;
                }
                const latestStatus = hostBrowser.getStatus();
                if (!latestStatus.running || latestStatus.activeTabId !== seedTargetId) {
                  return;
                }
                const packet = encodeHostBrowserFrame(shot.width, shot.height, 0, shot.buffer);
                lastFramePacket = packet;
                lastFrameTargetId = seedTargetId;
                lastFrameViewportSig = `${shot.width}x${shot.height}`;
                try {
                  ws.send(packet, { binary: true });
                } catch {
                  // Ignore closed socket
                }
              })
              .catch(() => undefined);
          }, 180);
          seedTimer.unref?.();
          ws.once('close', () => clearTimeout(seedTimer));
        }
      }
    } catch {
      // Ignore closed socket
    }
  };

  const createClientInputQueue = (clientId: string) => {
    const queue: HostBrowserInputEvent[] = [];
    let inFlightCount = 0;
    let cleared = false;

    const pump = (): void => {
      while (!cleared && inFlightCount < MAX_CLIENT_INPUT_IN_FLIGHT && queue.length > 0) {
        if (closed || !hostBrowser || !isEnabled() || !canForwardInput(clientId)) {
          queue.length = 0;
          break;
        }
        const next = queue.shift()!;
        if (
          next.type === 'mouse' &&
          next.eventType === 'mousePressed' &&
          lastActiveSurface !== 'host-browser'
        ) {
          setActiveSurface('host-browser');
        }
        inFlightCount += 1;
        void hostBrowser
          .dispatchInput(next)
          .catch(() => {
            // Ignore transient input dispatch errors
          })
          .finally(() => {
            inFlightCount -= 1;
            if (!cleared && queue.length > 0) {
              pump();
            }
          });
      }
    };

    const enqueue = (event: HostBrowserInputEvent): void => {
      if (cleared) return;
      const last = queue[queue.length - 1];
      if (
        event.type === 'mouse' &&
        event.eventType === 'mouseMoved' &&
        last?.type === 'mouse' &&
        last.eventType === 'mouseMoved'
      ) {
        queue[queue.length - 1] = event;
      } else if (
        event.type === 'wheel' &&
        last?.type === 'wheel' &&
        (last.modifiers ?? 0) === (event.modifiers ?? 0)
      ) {
        queue[queue.length - 1] = {
          ...event,
          deltaX: last.deltaX + event.deltaX,
          deltaY: last.deltaY + event.deltaY,
          ...(event.modifiers !== undefined
            ? { modifiers: event.modifiers }
            : last.modifiers !== undefined
              ? { modifiers: last.modifiers }
              : {}),
        };
      } else {
        queue.push(event);
      }

      if (inFlightCount < MAX_CLIENT_INPUT_IN_FLIGHT) {
        pump();
      }
    };

    const clear = (): void => {
      cleared = true;
      queue.length = 0;
    };

    return { enqueue, clear };
  };

  type ClientResizeTarget = { width: number; height: number; dpr?: number };

  const createClientResizeCoalescer = () => {
    let inFlight = false;
    let inBurst = false;
    let cleared = false;
    let pending: ClientResizeTarget | null = null;
    let lastExecuted: ClientResizeTarget | null = null;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const clearDebounceTimer = (): void => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const isSameTarget = (a: ClientResizeTarget | null, b: ClientResizeTarget | null): boolean =>
      a !== null && b !== null && a.width === b.width && a.height === b.height && a.dpr === b.dpr;

    const armTrailingTimer = (): void => {
      clearDebounceTimer();
      if (cleared) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (cleared || inFlight) return;
        if (!pending) {
          inBurst = false;
          lastExecuted = null;
          return;
        }
        const next = pending;
        pending = null;
        if (isSameTarget(next, lastExecuted)) {
          inBurst = false;
          lastExecuted = null;
          return;
        }
        execute(next);
      }, CLIENT_RESIZE_DEBOUNCE_MS);
      debounceTimer.unref?.();
    };

    const execute = (target: ClientResizeTarget): void => {
      if (cleared || closed || !hostBrowser || !isEnabled()) {
        inBurst = false;
        pending = null;
        lastExecuted = null;
        return;
      }
      inFlight = true;
      inBurst = true;
      lastExecuted = target;
      void hostBrowser
        .resizeViewport(target.width, target.height, target.dpr)
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
          if (cleared) return;
          armTrailingTimer();
        });
    };

    const schedule = (target: ClientResizeTarget): void => {
      if (cleared || closed || !hostBrowser || !isEnabled()) return;
      if (!inFlight && !inBurst) {
        execute(target);
        return;
      }
      pending = target;
      if (!inFlight) {
        armTrailingTimer();
      }
    };

    const clear = (): void => {
      cleared = true;
      inBurst = false;
      pending = null;
      lastExecuted = null;
      clearDebounceTimer();
    };

    return { schedule, clear };
  };

  const handleClientWsMessage = async (
    ws: WebSocket,
    clientId: string,
    raw: string,
    enqueueInput: (event: HostBrowserInputEvent) => void,
    scheduleResize: (target: ClientResizeTarget) => void,
  ): Promise<void> => {
    if (!hostBrowser || !isEnabled()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const type = typeof msg.type === 'string' ? msg.type : '';
    const clientMeta = wsClients.get(ws);

    if (type === 'viewer.visibility') {
      if (clientMeta) {
        if (typeof msg.visible === 'boolean') {
          clientMeta.visible = msg.visible;
          if (!msg.visible) {
            clientMeta.focused = false;
          }
        }
        if (typeof msg.focused === 'boolean') {
          clientMeta.focused = clientMeta.visible ? msg.focused : false;
        }
        if (clientMeta.visible && clientMeta.focused === true && isDesktopFrameClient(clientMeta)) {
          promoteResizeLeader(ws, clientMeta, scheduleResize);
        } else if ((!clientMeta.visible || clientMeta.focused === false) && resizeLeaderWs === ws) {
          resizeLeaderWs = null;
          electFallbackResizeLeader();
        }
      }
      return;
    }

    if (type === 'viewer.focus') {
      if (clientMeta && isDesktopFrameClient(clientMeta)) {
        clientMeta.visible = true;
        clientMeta.focused = true;
        clientMeta.lastInteractionAt = Date.now();
        promoteResizeLeader(ws, clientMeta, scheduleResize);
      }
      const ownerKey =
        typeof msg.ownerKey === 'string' && msg.ownerKey.trim() ? msg.ownerKey.trim() : null;
      await hostBrowser.setViewerFocusOwner?.(ownerKey);
      return;
    }

    if (type === 'resize') {
      const explicitVisible =
        typeof msg.visible === 'boolean'
          ? msg.visible
          : msg.hidden === true
            ? false
            : undefined;
      const explicitFocused = typeof msg.focused === 'boolean' ? msg.focused : undefined;
      if (clientMeta) {
        if (explicitVisible !== undefined) {
          clientMeta.visible = explicitVisible;
          if (!explicitVisible) clientMeta.focused = false;
        }
        if (explicitFocused !== undefined) {
          clientMeta.focused = clientMeta.visible ? explicitFocused : false;
        }
        if (!clientMeta.visible) {
          if (resizeLeaderWs === ws) {
            resizeLeaderWs = null;
            electFallbackResizeLeader();
          }
          return;
        }
      }
      const rawWidth = Number(msg.width);
      const rawHeight = Number(msg.height);
      if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight)) {
        return;
      }
      const width = Math.round(rawWidth);
      const height = Math.round(rawHeight);
      if (width < 100 || height < 100) {
        return;
      }
      const decision = canForwardResize(clientId, { width, height });
      const allowed = typeof decision === 'boolean' ? decision : decision.allowed;
      if (!allowed) return;

      const isSidePaneOrReadOnly =
        !canForwardInput(clientId) ||
        clientId === 'mcp-console' ||
        clientId.startsWith('mcp-app:');
      const minWidth =
        typeof decision === 'object' && decision.minWidth !== undefined
          ? decision.minWidth
          : isSidePaneOrReadOnly
            ? MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH
            : undefined;
      const minHeight =
        typeof decision === 'object' && decision.minHeight !== undefined
          ? decision.minHeight
          : isSidePaneOrReadOnly
            ? MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT
            : undefined;
      const maxHeight =
        typeof decision === 'object' && decision.maxHeight !== undefined
          ? decision.maxHeight
          : isSidePaneOrReadOnly
            ? MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT
            : undefined;

      if (minWidth !== undefined && width < minWidth) {
        return;
      }
      let targetHeight = height;
      if (minHeight !== undefined) {
        targetHeight = Math.max(minHeight, targetHeight);
      }
      if (maxHeight !== undefined) {
        targetHeight = Math.min(maxHeight, targetHeight);
      }

      const dpr =
        typeof msg.dpr === 'number' && Number.isFinite(msg.dpr) ? msg.dpr : undefined;
      const requestedDims = {
        width,
        height: targetHeight,
        ...(dpr !== undefined ? { dpr } : {}),
      };
      if (clientMeta) {
        clientMeta.lastRequestedViewport = requestedDims;
      }

      if (clientMeta && !canClientLeadResize(ws, clientMeta, explicitFocused)) {
        return;
      }

      if (clientMeta) {
        clientMeta.lastResizeAt = Date.now();
      }
      scheduleResize(requestedDims);
      return;
    }

    if (type === 'mouse') {
      if (!canForwardInput(clientId)) return;
      const eventType = typeof msg.eventType === 'string' ? msg.eventType : '';
      if (!VALID_MOUSE_EVENT_TYPES.has(eventType)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (
        clientMeta &&
        (eventType === 'mousePressed' || eventType === 'mouseReleased')
      ) {
        clientMeta.visible = true;
        clientMeta.focused = true;
        clientMeta.lastInteractionAt = Date.now();
        if (isDesktopFrameClient(clientMeta)) {
          promoteResizeLeader(ws, clientMeta, scheduleResize);
        }
      }
      const rawButton = typeof msg.button === 'string' ? msg.button : undefined;
      const button: HostBrowserMouseButton | undefined =
        rawButton && VALID_MOUSE_BUTTONS.has(rawButton)
          ? (rawButton as HostBrowserMouseButton)
          : undefined;
      enqueueInput({
        type: 'mouse',
        eventType: eventType as 'mouseMoved' | 'mousePressed' | 'mouseReleased',
        x,
        y,
        ...(button ? { button } : {}),
        ...(typeof msg.buttons === 'number' && Number.isFinite(msg.buttons)
          ? { buttons: msg.buttons }
          : {}),
        ...(typeof msg.clickCount === 'number' && Number.isFinite(msg.clickCount)
          ? { clickCount: msg.clickCount }
          : {}),
        ...(typeof msg.modifiers === 'number' && Number.isFinite(msg.modifiers)
          ? { modifiers: msg.modifiers }
          : {}),
      });
      return;
    }

    if (type === 'wheel') {
      if (!canForwardInput(clientId)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      const deltaX = Number(msg.deltaX ?? 0);
      const deltaY = Number(msg.deltaY ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
        return;
      }
      if (clientMeta) {
        clientMeta.visible = true;
        clientMeta.focused = true;
        clientMeta.lastInteractionAt = Date.now();
        if (isDesktopFrameClient(clientMeta)) {
          promoteResizeLeader(ws, clientMeta, scheduleResize);
        }
      }
      enqueueInput({
        type: 'wheel',
        x,
        y,
        deltaX,
        deltaY,
        ...(typeof msg.modifiers === 'number' && Number.isFinite(msg.modifiers)
          ? { modifiers: msg.modifiers }
          : {}),
      });
      return;
    }

    if (type === 'key') {
      if (!canForwardInput(clientId)) return;
      const eventType = typeof msg.eventType === 'string' ? msg.eventType : '';
      if (!VALID_KEY_EVENT_TYPES.has(eventType)) return;
      if (clientMeta) {
        clientMeta.visible = true;
        clientMeta.focused = true;
        clientMeta.lastInteractionAt = Date.now();
        if (isDesktopFrameClient(clientMeta)) {
          promoteResizeLeader(ws, clientMeta, scheduleResize);
        }
      }
      // Privacy invariant: never log human keystroke payloads
      enqueueInput({
        type: 'key',
        eventType: eventType as 'keyDown' | 'keyUp' | 'char',
        ...(typeof msg.key === 'string' ? { key: msg.key } : {}),
        ...(typeof msg.code === 'string' ? { code: msg.code } : {}),
        ...(typeof msg.text === 'string' ? { text: msg.text } : {}),
        ...(typeof msg.windowsVirtualKeyCode === 'number' && Number.isFinite(msg.windowsVirtualKeyCode)
          ? { windowsVirtualKeyCode: msg.windowsVirtualKeyCode }
          : {}),
        ...(typeof msg.modifiers === 'number' && Number.isFinite(msg.modifiers)
          ? { modifiers: msg.modifiers }
          : {}),
      });
    }
  };

  const attachWebSocket = (
    ws: WebSocket,
    reqUrl: URL,
    options?: { readOnly?: boolean },
  ): void => {
    const readOnly = options?.readOnly === true;
    ws.on('error', () => {
      // Handled gracefully by close cleanup
    });

    if (closed) {
      ws.close(1001, 'Hub closing');
      return;
    }

    const clientId = reqUrl.searchParams.get('clientId') || 'local-console';
    if (clientId === deps.shadowClientId) {
      const providedShadowToken = reqUrl.searchParams.get('shadowToken');
      if (!deps.isValidShadowAuthToken(providedShadowToken)) {
        ws.close(1008, 'Unauthorized shadow viewer clientId');
        return;
      }
    }

    if (!isEnabled() || !hostBrowser) {
      try {
        ws.send(
          JSON.stringify({
            type: 'state',
            backend: 'host-cdp',
            available: false,
            unavailableReason: getUnavailableReason() ?? 'no_host_browser',
            running: false,
            tabs: [],
            activeTabId: null,
            viewport: { width: 1280, height: 800, dpr: 2 },
            activeSurface: lastActiveSurface,
          }),
        );
      } catch {
        // Ignore
      }
      ws.close(1008, 'Host GPU browser is unavailable');
      return;
    }

    const rawStateOnly = reqUrl.searchParams.get('stateOnly')?.trim().toLowerCase();
    const rawFrames = reqUrl.searchParams.get('frames')?.trim().toLowerCase();
    const stateOnly =
      rawStateOnly === '1' ||
      rawStateOnly === 'true' ||
      rawFrames === '0' ||
      rawFrames === 'false';

    const hadDesktopBefore = hasDesktopFrameClients();
    const inputQueue = createClientInputQueue(clientId);
    const resizeCoalescer = createClientResizeCoalescer();
    const cleanupClient = () => {
      inputQueue.clear();
      resizeCoalescer.clear();
    };
    wsClients.set(ws, {
      clientId,
      stateOnly,
      readOnly,
      framesInFlight: 0,
      connectedAt: Date.now(),
      lastInteractionAt: 0,
      lastResizeAt: 0,
      visible: true,
      focused: null,
      cleanup: cleanupClient,
    });
    ensureSubscriptions();
    if (!stateOnly) {
      hostBrowser.notifyFrameSubscriberReady?.();
    }
    void sendInitialWsSnapshot(ws, stateOnly);
    if (wsClients.size > 1 && hasDesktopFrameClients() !== hadDesktopBefore) {
      broadcastViewerPresenceUpdate(ws);
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary || readOnly || stateOnly) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (buf.length > MAX_WS_INCOMING_BYTES) return;
      void handleClientWsMessage(
        ws,
        clientId,
        buf.toString('utf8'),
        inputQueue.enqueue,
        resizeCoalescer.schedule,
      );
    });

    const detach = () => {
      cleanupClient();
      const removed = wsClients.get(ws);
      if (!removed || !wsClients.delete(ws)) return;
      if (resizeLeaderWs === ws) {
        resizeLeaderWs = null;
        electFallbackResizeLeader();
      }
      teardownSubscriptionsIfIdle();
      if (!removed.stateOnly) {
        hostBrowser.notifyFrameSubscriberReady?.();
      }
      if (wsClients.size > 0 && isDesktopFrameClient(removed) && !hasDesktopFrameClients()) {
        broadcastViewerPresenceUpdate();
      }
    };
    ws.on('close', detach);
    ws.on('error', detach);
  };

  const tryLaunchApp = async (
    app: string,
    args?: string[],
    owner?: HostBrowserTabOwnerOptions,
  ): Promise<LaunchAppResult | null> => {
    if (!isEnabled() || !hostBrowser) return null;
    const route = shouldRouteAppLaunchToHostBrowser(app, args, {
      resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl,
      resolveDevPortUrl: deps.resolveDevPortUrl,
      isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl,
    });
    if (!route.route) return null;

    let tabRes: HostBrowserTabsResponse;
    if (route.url) {
      // Reuse an existing blank/new-tab page on first launch (only if unassigned) so we don't leave a dead blank tab,
      // then open any subsequent URLs as new Niri columns to the right (background for 2nd+ args).
      const before = hostBrowser.isRunning() ? await hostBrowser.listTabs().catch(() => null) : null;
      const blankFirst =
        before && before.tabs.length === 1 && !owner?.ownerSessionId && !owner?.ownerClient
          ? before.tabs.find(
              (t) =>
                (!t.url || t.url === 'about:blank' || /\/new-tab\/?$/.test(t.url)) &&
                !t.ownerSessionId &&
                !t.ownerClient,
            )
          : undefined;
      if (blankFirst) {
        const navRes = await hostBrowser.navigate(blankFirst.targetId || blankFirst.id, route.url);
        tabRes = navRes.ok
          ? await hostBrowser.listTabs()
          : {
              ok: false,
              backend: 'host-cdp',
              activeTabId: before?.activeTabId ?? null,
              tabs: before?.tabs ?? [],
              error: navRes.error,
            };
      } else {
        tabRes = await hostBrowser.newTab(route.url, owner);
      }
      if (tabRes.ok && Array.isArray(args) && args.length > 1) {
        const extraArgs = args
          .map((a) => a.trim())
          .filter((a) => a.length > 0 && !a.startsWith('-'))
          .slice(1, 6);
        for (const extraRaw of extraArgs) {
          const extraRoute = shouldRouteAppLaunchToHostBrowser(app, [extraRaw], {
            resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl,
            resolveDevPortUrl: deps.resolveDevPortUrl,
            isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl,
          });
          if (extraRoute.route && extraRoute.url) {
            const bgRes = await hostBrowser.newTab(extraRoute.url, { background: true, ...owner });
            if (bgRes.ok) {
              tabRes = bgRes;
            }
          }
        }
      }
    } else {
      const status = hostBrowser.getStatus();
      if (status.running && status.tabCount > 0 && status.activeTabId && !owner?.ownerSessionId && !owner?.ownerClient) {
        tabRes = await hostBrowser.activateTab(status.activeTabId);
      } else {
        tabRes = await hostBrowser.newTab(undefined, owner);
      }
    }

    if (!tabRes.ok) {
      return {
        ok: false,
        app: 'chromium',
        error: tabRes.error ?? 'Failed to launch host browser tab',
      };
    }

    setActiveSurface('host-browser', {
      forceBroadcast: true,
      running: true,
      tabs: tabRes.tabs,
      activeTabId: tabRes.activeTabId,
    });
    const activeTab =
      tabRes.tab ??
      tabRes.tabs.find((t) => t.id === tabRes.activeTabId) ??
      tabRes.tabs[0];

    return {
      ok: true,
      app: 'chromium',
      cdp: true,
      ...(activeTab?.id ? { tabId: activeTab.id } : {}),
      ...(activeTab?.targetId ? { targetId: activeTab.targetId } : {}),
      ...(activeTab?.url ? { openedUrl: activeTab.url } : {}),
      ...(activeTab?.title ? { title: activeTab.title } : {}),
    };
  };

  const handleHttp = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> => {
    if (req.method === 'GET' && url.pathname === '/api/browser/status') {
      const previewOrigin = deps.getPreviewOrigin?.() ?? null;
      const newTabUrl = deps.getNewTabUrl?.() ?? null;
      if (isEnabled() && hostBrowser) {
        const st = hostBrowser.getStatus();
        sendJson(res, 200, {
          ok: true,
          backend: 'host-cdp',
          available: true,
          ...(st.unavailableReason ? { unavailableReason: st.unavailableReason } : {}),
          running: st.running,
          activeTabId: st.activeTabId,
          tabCount: st.tabCount,
          viewport: st.viewport,
          activeSurface: lastActiveSurface,
          ...(st.binary ? { binary: st.binary } : {}),
          ...(st.cft ? { cft: st.cft } : {}),
          previewOrigin,
          newTabUrl,
        });
      } else {
        sendJson(res, 200, {
          ok: true,
          backend: 'host-cdp',
          available: false,
          unavailableReason: getUnavailableReason() ?? 'no_host_browser',
          running: false,
          activeTabId: null,
          tabCount: 0,
          viewport: { width: 1280, height: 800, dpr: 2 },
          activeSurface: lastActiveSurface,
          previewOrigin,
          newTabUrl,
        });
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/console') {
      if (!isEnabled() || !hostBrowser?.getConsoleLogs) {
        sendJson(res, 503, { ok: false, error: 'Host browser diagnostics unavailable.' });
        return true;
      }
      const sinceRaw = url.searchParams.get('sinceSeq');
      const limitRaw = url.searchParams.get('limit');
      sendJson(
        res,
        200,
        hostBrowser.getConsoleLogs({
          targetId: url.searchParams.get('targetId') ?? undefined,
          level: url.searchParams.get('level') ?? undefined,
          sinceSeq: sinceRaw ? Number(sinceRaw) : undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
          clear: url.searchParams.get('clear') === '1' || url.searchParams.get('clear') === 'true',
        }),
      );
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/network') {
      if (!isEnabled() || !hostBrowser?.getNetworkLogs) {
        sendJson(res, 503, { ok: false, error: 'Host browser diagnostics unavailable.' });
        return true;
      }
      const sinceRaw = url.searchParams.get('sinceSeq');
      const statusMinRaw = url.searchParams.get('statusMin');
      const limitRaw = url.searchParams.get('limit');
      sendJson(
        res,
        200,
        hostBrowser.getNetworkLogs({
          targetId: url.searchParams.get('targetId') ?? undefined,
          sinceSeq: sinceRaw ? Number(sinceRaw) : undefined,
          failedOnly:
            url.searchParams.get('failedOnly') === '1' ||
            url.searchParams.get('failedOnly') === 'true',
          statusMin: statusMinRaw ? Number(statusMinRaw) : undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
          clear: url.searchParams.get('clear') === '1' || url.searchParams.get('clear') === 'true',
        }),
      );
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/dialogs') {
      if (!isEnabled() || !hostBrowser?.getDialogLogs) {
        sendJson(res, 503, { ok: false, error: 'Host browser diagnostics unavailable.' });
        return true;
      }
      const limitRaw = url.searchParams.get('limit');
      sendJson(
        res,
        200,
        hostBrowser.getDialogLogs({
          targetId: url.searchParams.get('targetId') ?? undefined,
          limit: limitRaw ? Number(limitRaw) : undefined,
          clear: url.searchParams.get('clear') === '1' || url.searchParams.get('clear') === 'true',
        }),
      );
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/dialogs/policy') {
      if (!isEnabled() || !hostBrowser?.setDialogPolicy) {
        sendJson(res, 503, { ok: false, error: 'Host browser diagnostics unavailable.' });
        return true;
      }
      const body = await readJsonBody(req);
      const action = body.action === 'accept' ? 'accept' : 'dismiss';
      const promptText = typeof body.promptText === 'string' ? body.promptText : undefined;
      const policy = hostBrowser.setDialogPolicy(
        promptText !== undefined ? { action, promptText } : { action },
      );
      sendJson(res, 200, { ok: true, policy });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/viewer-focus') {
      const body = await readJsonBody(req);
      const ownerKey =
        typeof body.ownerKey === 'string' && body.ownerKey.trim() ? body.ownerKey.trim() : null;
      if (isEnabled() && hostBrowser?.setViewerFocusOwner) {
        await hostBrowser.setViewerFocusOwner(ownerKey);
      }
      sendJson(res, 200, { ok: true, ownerKey });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/clear-data') {
      if (hostBrowser?.clearBrowserData) {
        try {
          const result = await hostBrowser.clearBrowserData();
          updateCachedTabs([]);
          if (lastActiveSurface === 'host-browser') {
            setActiveSurface(null, { running: false, tabs: [], activeTabId: null });
          }
          lastFramePacket = null;
          lastFrameTargetId = null;
          sendJson(res, result.ok ? 200 : 500, result);
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            error: (err as Error).message,
          });
        }
        return true;
      }
      sendJson(res, 503, {
        ok: false,
        error: 'Host browser is unavailable.',
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/session/status') {
      if (!hostBrowser?.getImportedSessionStatus) {
        sendJson(res, 503, {
          ok: false,
          error: 'Host browser session import is unavailable.',
        });
        return true;
      }
      try {
        const session = await hostBrowser.getImportedSessionStatus();
        sendJson(res, 200, { ok: true, session });
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: (err as Error).message || 'Failed to read imported session status.',
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/session/import') {
      if (!hostBrowser?.importBrowserSession) {
        sendJson(res, 503, {
          ok: false,
          error: 'Host browser session import is unavailable.',
        });
        return true;
      }
      const contentLengthHeader = req.headers['content-length'];
      if (typeof contentLengthHeader === 'string') {
        const declaredBytes = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredBytes) && declaredBytes > MAX_BROWSER_SESSION_IMPORT_BYTES) {
          sendJson(res, 413, {
            ok: false,
            error: `Session import payload exceeds ${MAX_BROWSER_SESSION_IMPORT_BYTES} byte limit.`,
          });
          return true;
        }
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const statusCode =
          typeof (err as { statusCode?: unknown })?.statusCode === 'number'
            ? (err as { statusCode: number }).statusCode
            : 400;
        sendJson(res, statusCode, {
          ok: false,
          error:
            statusCode === 413
              ? `Session import payload exceeds ${MAX_BROWSER_SESSION_IMPORT_BYTES} byte limit.`
              : statusCode === 415
                ? 'Content-Type must be application/json.'
                : 'Malformed JSON body for browser session import.',
        });
        return true;
      }
      const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
      if (bodyBytes > MAX_BROWSER_SESSION_IMPORT_BYTES) {
        sendJson(res, 413, {
          ok: false,
          error: `Session import payload exceeds ${MAX_BROWSER_SESSION_IMPORT_BYTES} byte limit.`,
        });
        return true;
      }
      try {
        const result = await hostBrowser.importBrowserSession({
          storageState: body.storageState as HostBrowserSessionImportInput['storageState'],
          allowedDomains: Array.isArray(body.allowedDomains)
            ? body.allowedDomains.map((d) => String(d))
            : [],
          ttlSeconds:
            body.ttlSeconds === null || body.ttlSeconds === undefined
              ? null
              : typeof body.ttlSeconds === 'number'
                ? body.ttlSeconds
                : Number.NaN,
          sourceLabel: typeof body.sourceLabel === 'string' ? body.sourceLabel : undefined,
          allowInsecure: body.allowInsecure === true,
        });
        const status = result.ok ? 200 : (result.statusCode ?? 400);
        sendJson(res, status, result);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: (err as Error).message || 'Failed to import browser session.',
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/session/wipe') {
      if (!hostBrowser?.wipeImportedSession) {
        sendJson(res, 503, {
          ok: false,
          error: 'Host browser session import is unavailable.',
        });
        return true;
      }
      try {
        const result = await hostBrowser.wipeImportedSession();
        sendJson(res, result.ok ? 200 : 500, result);
      } catch (err) {
        sendJson(res, 500, {
          ok: false,
          error: (err as Error).message || 'Failed to wipe imported browser session.',
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/close-all') {
      if (isEnabled() && hostBrowser) {
        try {
          const result = await hostBrowser.closeAll();
          updateCachedTabs([]);
          if (lastActiveSurface === 'host-browser') {
            setActiveSurface(null, { running: false, tabs: [], activeTabId: null });
          }
          lastFramePacket = null;
          lastFrameTargetId = null;
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 500, {
            ok: false,
            backend: 'host-cdp',
            code: 'NAVIGATE_FAILED',
            error: (err as Error).message,
          });
        }
        return true;
      }
      sendJson(res, 503, {
        ok: false,
        backend: 'host-cdp',
        code: 'HOST_BROWSER_UNAVAILABLE',
        unavailableReason: getUnavailableReason() ?? 'no_host_browser',
        error: 'Host GPU browser is unavailable. Install Chrome, Edge, or Brave on the host to use Hi0 Browser.',
        tabs: [],
      });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/browser/tabs/snapshot') {
      const targetId = (url.searchParams.get('id') ?? url.searchParams.get('targetId') ?? '').trim();
      if (!targetId) {
        sendJson(res, 400, { ok: false, error: 'id query parameter is required' });
        return true;
      }
      if (!isEnabled() || !hostBrowser) {
        sendJson(res, 503, { ok: false, error: 'Host browser is unavailable' });
        return true;
      }
      const force =
        url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      let jpegBuf: Buffer | null = null;
      if (typeof hostBrowser.getTabSnapshot === 'function') {
        const snap = await hostBrowser
          .getTabSnapshot(targetId, { forceRefresh: force })
          .catch(() => null);
        jpegBuf = snap?.buffer ?? null;
      } else {
        const shot = await hostBrowser
          .captureScreenshot(targetId, { format: 'jpeg', quality: 74 })
          .catch(() => null);
        jpegBuf = shot?.ok && shot.buffer ? shot.buffer : null;
      }
      if (!jpegBuf || jpegBuf.length === 0) {
        res.statusCode = 404;
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return true;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Content-Length', String(jpegBuf.length));
      res.setHeader('Cache-Control', 'private, max-age=2');
      res.end(jpegBuf);
      return true;
    }

    const isTabsRoute =
      (req.method === 'GET' && url.pathname === '/api/browser/tabs') ||
      (req.method === 'POST' &&
        (url.pathname === '/api/browser/tabs/new' ||
          url.pathname === '/api/browser/tabs/activate' ||
          url.pathname === '/api/browser/tabs/close' ||
          url.pathname === '/api/browser/tabs/navigate' ||
          url.pathname === '/api/browser/tabs/history' ||
          url.pathname === '/api/browser/tabs/context'));

    if (!isTabsRoute) {
      return false;
    }

    if (isEnabled() && hostBrowser) {
      try {
        if (req.method === 'GET' && url.pathname === '/api/browser/tabs') {
          const result = await hostBrowser.listTabs();
          if (result.ok) {
            updateCachedTabs(result.tabs);
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }

        const body = await readJsonBody(req);
        const tabId =
          typeof body.id === 'string' && body.id.trim()
            ? body.id.trim()
            : typeof body.targetId === 'string' && body.targetId.trim()
              ? body.targetId.trim()
              : '';

        if (url.pathname === '/api/browser/tabs/new') {
          let targetUrl: string | undefined;
          if (typeof body.url === 'string' && body.url.trim() !== '') {
            const checked = normalizeHostBrowserUserUrl(body.url, userUrlOptions);
            if (!checked.ok) {
              sendJson(res, 400, {
                ok: false,
                backend: 'host-cdp',
                code: checked.code,
                error: checked.error,
              });
              return true;
            }
            targetUrl = checked.url;
          }
          const background = body.background === true;
          const result = await hostBrowser.newTab(
            targetUrl,
            background ? { background: true } : undefined,
          );
          if (result.ok) {
            setActiveSurface('host-browser', {
              forceBroadcast: true,
              running: true,
              tabs: result.tabs,
              activeTabId: result.activeTabId,
            });
          }
          sendJson(
            res,
            result.ok ? 200 : 400,
            result.ok ? result : { code: 'NAVIGATE_FAILED', ...result },
          );
          return true;
        }

        if (url.pathname === '/api/browser/tabs/activate') {
          if (!tabId) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              code: 'INVALID_URL',
              error: 'id is required',
            });
            return true;
          }
          const result = await hostBrowser.activateTab(tabId);
          if (result.ok) {
            setActiveSurface('host-browser', {
              forceBroadcast: true,
              running: true,
              tabs: result.tabs,
              activeTabId: result.activeTabId,
            });
          }
          sendJson(
            res,
            result.ok ? 200 : 400,
            result.ok ? result : { code: 'NAVIGATE_FAILED', ...result },
          );
          return true;
        }

        if (url.pathname === '/api/browser/tabs/close') {
          if (!tabId) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              code: 'INVALID_URL',
              error: 'id is required',
            });
            return true;
          }
          const result = await hostBrowser.closeTab(tabId);
          if (result.ok) {
            updateCachedTabs(result.tabs);
            if (result.tabs.length === 0 && lastActiveSurface === 'host-browser') {
              setActiveSurface(null, { running: false, tabs: [], activeTabId: null });
            }
          }
          sendJson(
            res,
            result.ok ? 200 : 400,
            result.ok ? result : { code: 'NAVIGATE_FAILED', ...result },
          );
          return true;
        }

        if (url.pathname === '/api/browser/tabs/navigate') {
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          if (!rawUrl) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              code: 'INVALID_URL',
              error: 'url is required',
            });
            return true;
          }
          const checked = normalizeHostBrowserUserUrl(rawUrl, userUrlOptions);
          if (!checked.ok) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              code: checked.code,
              error: checked.error,
            });
            return true;
          }
          const result = await hostBrowser.navigate(tabId, checked.url);
          if (result.ok) {
            const list = await hostBrowser.listTabs().catch(() => null);
            setActiveSurface('host-browser', {
              forceBroadcast: true,
              running: true,
              ...(list ? { tabs: list.tabs, activeTabId: list.activeTabId } : {}),
            });
            const tab = list?.tabs.find((t) => t.id === result.tabId);
            sendJson(res, 200, {
              ...result,
              ...(tab ? { tab } : {}),
              ...(list ? { activeTabId: list.activeTabId, tabs: list.tabs } : {}),
            });
            return true;
          }
          sendJson(res, 400, { code: 'NAVIGATE_FAILED', ...result });
          return true;
        }

        if (url.pathname === '/api/browser/tabs/history') {
          const action = typeof body.action === 'string' ? body.action.trim() : '';
          if (!VALID_HISTORY_ACTIONS.has(action)) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              code: 'INVALID_URL',
              error: 'action must be back, forward, reload, or stop',
            });
            return true;
          }
          const result = await hostBrowser.history(
            tabId,
            action as HostBrowserHistoryAction,
          );
          if (result.ok) {
            const list = await hostBrowser.listTabs().catch(() => null);
            if (list?.ok) {
              updateCachedTabs(list.tabs);
            }
            sendJson(res, 200, {
              ...result,
              ...(list ? { activeTabId: list.activeTabId, tabs: list.tabs } : {}),
            });
            return true;
          }
          sendJson(res, 400, { code: 'NAVIGATE_FAILED', ...result });
          return true;
        }

        if (url.pathname === '/api/browser/tabs/context') {
          if (!hostBrowser.inspectContext) {
            sendJson(res, 501, { ok: false, error: 'Context inspection is unavailable' });
            return true;
          }
          const x = typeof body.x === 'number' && Number.isFinite(body.x) ? body.x : 0;
          const y = typeof body.y === 'number' && Number.isFinite(body.y) ? body.y : 0;
          const result = await hostBrowser.inspectContext(tabId, x, y);
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        const status =
          typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600
            ? e.statusCode
            : 500;
        sendJson(res, status, {
          ok: false,
          backend: 'host-cdp',
          code: 'NAVIGATE_FAILED',
          error: e.message,
        });
        return true;
      }
    }

    sendJson(res, 503, {
      ok: false,
      backend: 'host-cdp',
      code: 'HOST_BROWSER_UNAVAILABLE',
      unavailableReason: getUnavailableReason() ?? 'no_host_browser',
      error: 'Host GPU browser is unavailable. Install Chrome, Edge, or Brave on the host to use Hi0 Browser.',
      tabs: [],
    });
    return true;
  };

  const runtimeBridge: HostBrowserRuntimeBridge = {
    isEnabled,
    isRunning: () => isEnabled() && Boolean(hostBrowser?.isRunning()),
    getStatus: () => {
      if (isEnabled() && hostBrowser) {
        return hostBrowser.getStatus();
      }
      return {
        ok: true,
        backend: 'host-cdp',
        available: false,
        unavailableReason: getUnavailableReason() ?? 'no_host_browser',
        running: false,
        screencastActive: false,
        activeTabId: null,
        tabCount: 0,
        viewport: { width: 1280, height: 800, dpr: 2 },
        binary: null,
        pid: null,
        debugPort: null,
      };
    },
    getLatestScreencastJpeg: (targetId?: string) => {
      if (!isEnabled() || !hostBrowser?.getLatestScreencastJpeg) return null;
      return hostBrowser.getLatestScreencastJpeg(targetId);
    },
    onScreencastFrame: (listener: (info: { targetId: string; seq: number }) => void) => {
      if (!hostBrowser?.onScreencastFrame) {
        return () => undefined;
      }
      return hostBrowser.onScreencastFrame(listener);
    },
    inspectActivePageSnapshot: async (
      targetId?: string,
      timeoutMs?: number,
    ): Promise<HostBrowserPageSnapshot> => {
      if (!isEnabled() || !hostBrowser?.inspectActivePageSnapshot) {
        return {
          ok: false,
          targetId: targetId ?? null,
          error: 'Host GPU browser inspector is unavailable',
        };
      }
      return hostBrowser.inspectActivePageSnapshot(targetId, timeoutMs);
    },
    runBrowserScript: async (options: HostBrowserScriptOptions): Promise<HostBrowserScriptResult> => {
      if (!isEnabled() || !hostBrowser?.runBrowserScript) {
        return {
          ok: false,
          targetId: options.targetId ?? null,
          logs: [],
          inputCount: 0,
          elapsedMs: 0,
          error: 'Host GPU browser script bridge is unavailable',
        };
      }
      const res = await hostBrowser.runBrowserScript(options);
      if (res.inputCount > 0) {
        setActiveSurface('host-browser');
      }
      return res;
    },
    getActiveSurface: () => lastActiveSurface,
    getActiveTabId: () => {
      if (!isEnabled() || !hostBrowser || !hostBrowser.isRunning()) return null;
      return hostBrowser.getStatus().activeTabId;
    },
    listTabs: async () => {
      if (!isEnabled() || !hostBrowser) return null;
      return hostBrowser.listTabs();
    },
    launchApp: (app, args, owner) => tryLaunchApp(app, args, owner),
    openTab: async (
      rawUrl: string,
      options?: { background?: boolean } & HostBrowserTabOwnerOptions,
    ) => {
      if (!isEnabled() || !hostBrowser) return null;
      const checked = normalizeHostBrowserUserUrl(rawUrl, userUrlOptions);
      if (!checked.ok) {
        return {
          ok: false,
          backend: 'host-cdp',
          activeTabId: null,
          tabs: [],
          error: checked.error,
        };
      }
      const tabRes = await hostBrowser.newTab(checked.url, options);
      if (tabRes.ok) {
        setActiveSurface('host-browser', {
          forceBroadcast: true,
          running: true,
          tabs: tabRes.tabs,
          activeTabId: tabRes.activeTabId,
        });
      }
      return tabRes;
    },
    setViewerFocusOwner: async (ownerKey: string | null) => {
      if (!isEnabled() || !hostBrowser?.setViewerFocusOwner) return;
      await hostBrowser.setViewerFocusOwner(ownerKey);
    },
    activateTab: async (targetId: string) => {
      if (!isEnabled() || !hostBrowser) return null;
      const cleanId = targetId.trim();
      if (!cleanId) return null;
      const tabRes = await hostBrowser.activateTab(cleanId);
      if (tabRes.ok) {
        setActiveSurface('host-browser', {
          forceBroadcast: true,
          running: true,
          tabs: tabRes.tabs,
          activeTabId: tabRes.activeTabId,
        });
      }
      return tabRes;
    },
    closeTab: async (targetId: string) => {
      if (!isEnabled() || !hostBrowser) return null;
      const cleanId = targetId.trim();
      if (!cleanId) return null;
      const tabRes = await hostBrowser.closeTab(cleanId);
      if (tabRes.ok) {
        setActiveSurface('host-browser', {
          forceBroadcast: true,
          running: tabRes.tabs.length > 0,
          tabs: tabRes.tabs,
          activeTabId: tabRes.activeTabId,
        });
      }
      return tabRes;
    },
    navigateTab: async (targetId: string, rawUrl: string) => {
      if (!isEnabled() || !hostBrowser) return null;
      const checked = normalizeHostBrowserUserUrl(rawUrl, userUrlOptions);
      if (!checked.ok) {
        return {
          ok: false,
          backend: 'host-cdp',
          tabId: targetId,
          error: checked.error,
        };
      }
      const navRes = await hostBrowser.navigate(targetId, checked.url);
      if (navRes.ok) {
        const list = await hostBrowser.listTabs().catch(() => null);
        setActiveSurface('host-browser', {
          forceBroadcast: true,
          running: true,
          ...(list ? { tabs: list.tabs, activeTabId: list.activeTabId } : {}),
        });
      }
      return navRes;
    },
    markWaylandActive: () => {
      setActiveSurface('wayland', { forceBroadcast: true });
    },
    ...(deps.resolveSpacePreviewUrl
      ? { resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl }
      : {}),
    shouldPreferForDesktopScreenshot: (visibleWaylandWindowCount: number) => {
      if (!isEnabled() || !hostBrowser) return false;
      const st = hostBrowser.getStatus();
      if (!st.running || st.tabCount <= 0) return false;
      if (visibleWaylandWindowCount <= 0) return true;
      return lastActiveSurface === 'host-browser';
    },
    shouldRouteDefaultCdp: () => isEnabled(),
    hasTrackedTarget: (targetId: string) =>
      isEnabled() && Boolean(hostBrowser?.isRunning() && hostBrowser.hasTrackedTarget?.(targetId)),
    getMainFrameId: (targetId?: string) => {
      if (!isEnabled() || !hostBrowser || !hostBrowser.isRunning()) return null;
      return hostBrowser.getMainFrameId?.(targetId) ?? null;
    },
    subscribeNavigation: (cb: (event: HostBrowserNavigationEvent) => void) => {
      if (!isEnabled() || !hostBrowser?.subscribeNavigation) {
        return () => undefined;
      }
      return hostBrowser.subscribeNavigation(cb);
    },
    cdpTargets: async (options?: CdpCallOptions & { forceRefresh?: boolean }) => {
      if (!isEnabled() || !hostBrowser) return [];
      return hostBrowser.cdpTargets(options);
    },
    cdpCommand: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
      options?: HostBrowserCdpCallOptions,
    ): Promise<CdpCommandResult<T>> => {
      if (!isEnabled() || !hostBrowser) {
        return { ok: false, error: 'Host GPU browser is unavailable' };
      }
      const safetyErr = validateCdpCommandSafety(method, params, navUrlOptions);
      if (safetyErr) {
        return { ok: false, targetId: targetId ?? null, error: safetyErr };
      }
      const cursor = extractCdpMouseCursor(method, params);
      if (cursor) {
        broadcastCursor({
          ...cursor,
          ...(options?.ownerSessionId ? { sessionId: options.ownerSessionId } : {}),
          ...(options?.ownerClient ? { client: options.ownerClient } : {}),
          ...(targetId ? { targetId } : {}),
        });
      }
      if (shouldCdpMethodClaimActiveSurface(method)) {
        setActiveSurface('host-browser');
      }
      return hostBrowser.cdpCommand<T>(method, params, targetId, options);
    },
    cdpBatch: async (
      commands: readonly CdpBatchCommand[],
      targetId?: string,
      options?: HostBrowserCdpCallOptions,
    ): Promise<CdpBatchResult> => {
      if (!isEnabled() || !hostBrowser) {
        return { ok: false, error: 'Host GPU browser is unavailable' };
      }
      let bestCursor: { x: number; y: number; action: string } | null = null;
      let shouldClaimSurface = false;
      for (const cmd of commands) {
        const safetyErr = validateCdpCommandSafety(cmd.method, cmd.params, navUrlOptions);
        if (safetyErr) {
          return { ok: false, targetId: targetId ?? null, error: safetyErr };
        }
        if (shouldCdpMethodClaimActiveSurface(cmd.method)) {
          shouldClaimSurface = true;
        }
        const cur = extractCdpMouseCursor(cmd.method, cmd.params);
        if (cur) {
          if (!bestCursor || cur.action === 'click' || cur.action === 'scroll' || bestCursor.action === 'move') {
            bestCursor = cur;
          }
        }
      }
      if (bestCursor) {
        broadcastCursor({
          ...bestCursor,
          ...(options?.ownerSessionId ? { sessionId: options.ownerSessionId } : {}),
          ...(options?.ownerClient ? { client: options.ownerClient } : {}),
          ...(targetId ? { targetId } : {}),
        });
      }
      if (shouldClaimSurface) {
        setActiveSurface('host-browser');
      }
      return hostBrowser.cdpBatch(commands, targetId, options);
    },
  };

  const updateDownloadsDir = async (downloadsDir: string, spaceDir?: string): Promise<void> => {
    if (!hostBrowser) return;
    try {
      await hostBrowser.setDownloadsDir(downloadsDir, spaceDir);
    } catch {
      // Non-fatal if browser closed mid-space-switch
    }
  };

  const switchProfileDir = async (
    profileDir: string,
    downloadsDir?: string,
    spaceDir?: string,
  ): Promise<void> => {
    if (!hostBrowser) return;
    try {
      if (typeof hostBrowser.switchProfileDir === 'function') {
        await hostBrowser.switchProfileDir(profileDir, downloadsDir, spaceDir);
      } else if (downloadsDir) {
        await hostBrowser.setDownloadsDir(downloadsDir, spaceDir);
      }
      if (!hostBrowser.isRunning()) {
        updateCachedTabs([]);
        lastFramePacket = null;
        lastFrameTargetId = null;
        lastFrameViewportSig = null;
        if (lastActiveSurface === 'host-browser') {
          setActiveSurface(null, { running: false, tabs: [], activeTabId: null });
        }
      }
    } catch {
      // Non-fatal if browser closed mid-space-switch
    }
  };

  const close = async (): Promise<void> => {
    closed = true;
    unsubFrames?.();
    unsubFrames = null;
    unsubState?.();
    unsubState = null;
    lastFramePacket = null;
    lastFrameTargetId = null;
    lastFrameViewportSig = null;

    for (const [client, meta] of Array.from(wsClients.entries())) {
      meta.cleanup();
      try {
        client.close(1001, 'Hub closing');
      } catch {
        // Ignore
      }
    }
    wsClients.clear();

    if (hostBrowser) {
      await hostBrowser.stop().catch(() => undefined);
    }

    if (deps.cleanupProfileDir) {
      try {
        rmSync(deps.cleanupProfileDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of ephemeral test profile directory
      }
    }
  };

  const setColorScheme = async (theme: 'light' | 'dark'): Promise<void> => {
    if (!hostBrowser || typeof hostBrowser.setColorScheme !== 'function') return;
    await hostBrowser.setColorScheme(theme).catch(() => undefined);
  };

  return {
    isEnabled,
    getUnavailableReason,
    getRuntimeBridge: () => runtimeBridge,
    tryLaunchApp,
    handleHttp,
    attachWebSocket,
    broadcastCursor,
    updateDownloadsDir,
    switchProfileDir,
    setColorScheme,
    close,
  };
}
