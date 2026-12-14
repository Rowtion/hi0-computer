import { rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket } from 'ws';
import {
  validateHostBrowserCdpCommand,
  validateHostBrowserNavigationUrl,
  type HostBrowserActiveSurface,
  type HostBrowserFrameEvent,
  type HostBrowserHistoryResult,
  type HostBrowserInputEvent,
  type HostBrowserMouseButton,
  type HostBrowserNavigateResult,
  type HostBrowserNavigationUrlOptions,
  type HostBrowserScreenshotResult,
  type HostBrowserStateEvent,
  type HostBrowserStatus,
  type HostBrowserTabItem,
  type HostBrowserTabsResponse,
  type HostBrowserViewport,
} from './host-browser-manager.js';
import type {
  CdpBatchCommand,
  CdpBatchResult,
  CdpCommandResult,
  CdpTarget,
  LaunchAppResult,
} from './vm-driver.js';

const MAX_WS_INCOMING_BYTES = 64 * 1024;
const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024;
const BROWSER_APP_ALIASES = new Set(['chromium', 'chromium-browser', 'chrome', 'browser']);
const VALID_MOUSE_EVENT_TYPES = new Set(['mouseMoved', 'mousePressed', 'mouseReleased']);
const VALID_MOUSE_BUTTONS = new Set(['none', 'left', 'middle', 'right', 'back', 'forward']);
const VALID_KEY_EVENT_TYPES = new Set(['keyDown', 'keyUp', 'char']);
const VALID_HISTORY_ACTIONS = new Set(['back', 'forward', 'reload']);

export const MIN_UNATTENDED_HOST_BROWSER_RESIZE_WIDTH = 1024;
export const MIN_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT = 640;
export const MAX_UNATTENDED_HOST_BROWSER_RESIZE_HEIGHT = 1800;

export type HostBrowserResizeDecision =
  | boolean
  | {
      allowed: boolean;
      minWidth?: number;
      minHeight?: number;
      maxHeight?: number;
    };

export interface HostBrowserLike {
  isAvailable(): boolean;
  isRunning(): boolean;
  getStatus(): HostBrowserStatus;
  ensureStarted(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  setDownloadsDir(dir: string, spaceDir?: string): Promise<void>;
  listTabs(): Promise<HostBrowserTabsResponse>;
  newTab(url?: string): Promise<HostBrowserTabsResponse>;
  activateTab(targetId: string): Promise<HostBrowserTabsResponse>;
  closeTab(targetId: string): Promise<HostBrowserTabsResponse>;
  navigate(targetId: string, url: string): Promise<HostBrowserNavigateResult>;
  history(targetId: string, action: 'back' | 'forward' | 'reload'): Promise<HostBrowserHistoryResult>;
  resizeViewport(width: number, height: number, dpr?: number): Promise<HostBrowserViewport>;
  closeAll(): Promise<HostBrowserTabsResponse>;
  captureScreenshot(
    targetId?: string,
    options?: { format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<HostBrowserScreenshotResult>;
  subscribeFrames(cb: (frame: HostBrowserFrameEvent) => void): () => void;
  subscribeState(cb: (state: HostBrowserStateEvent) => void): () => void;
  dispatchInput(
    inputEvent: HostBrowserInputEvent,
    targetId?: string,
  ): Promise<{ ok: boolean; error?: string }>;
  cdpTargets(): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch(commands: readonly CdpBatchCommand[], targetId?: string): Promise<CdpBatchResult>;
}

export interface HostBrowserRuntimeBridge {
  isEnabled(): boolean;
  isRunning(): boolean;
  getActiveSurface(): HostBrowserActiveSurface;
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult | null>;
  markWaylandActive(): void;
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  shouldPreferForDesktopScreenshot(visibleWaylandWindowCount: number): boolean;
  shouldRouteDefaultCdp(): boolean;
  cdpTargets(): Promise<CdpTarget[]>;
  cdpCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    targetId?: string,
  ): Promise<CdpCommandResult<T>>;
  cdpBatch(commands: readonly CdpBatchCommand[], targetId?: string): Promise<CdpBatchResult>;
}

interface FallbackBrowserVm {
  browserRequest?: (
    method: 'GET' | 'POST',
    subpath: string,
    body?: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  closeAllBrowser?: () => Promise<Record<string, unknown>>;
}

export interface HostBrowserRouteControllerDeps {
  demoMode: boolean;
  hostBrowser: HostBrowserLike | null;
  vm?: FallbackBrowserVm;
  canForwardInput: (clientId: string) => boolean;
  canForwardResize?: (
    clientId: string,
    size?: { width: number; height: number },
  ) => HostBrowserResizeDecision;
  /** Optional resolver mapping `/workspace/.../*.html` or `file:///workspace/.../*.html` to a tokenized read-only Hub preview URL. */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
  /** Optional narrow allowlist predicate permitting only Hub's tokenized Space preview loopback URL. */
  isAllowedLoopbackUrl?: (url: URL) => boolean;
  shadowClientId: string;
  isValidShadowAuthToken: (raw: string | null) => boolean;
  readJsonBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, status: number, payload: unknown) => void;
  cleanupProfileDir?: string | null;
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
   * targets to Hub's tokenized read-only `/api/space-preview/<token>/...` URL.
   */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
}

/**
 * Normalize and strictly validate a user-entered address-bar URL for the Host GPU Browser.
 * - Allows `http:`, `https:`, and `about:blank`.
 * - Resolves verified `/workspace/.../*.html` and `file:///workspace/.../*.html` inputs
 *   into Hub's tokenized Space preview URL when `options.resolveSpacePreviewUrl` is provided.
 * - Prepends `https://` for bare domain inputs (e.g. `example.com/docs`) that have no scheme.
 * - Strictly rejects arbitrary `file:`, `chrome:`, `chrome-extension:`, `devtools:`, `view-source:`,
 *   `javascript:`, `data:`, control chars, and embedded credentials.
 */
export function normalizeHostBrowserUserUrl(
  rawUrl: string,
  options?: NormalizeHostBrowserUserUrlOptions,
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
  if (
    options?.resolveSpacePreviewUrl &&
    (trimmed.startsWith('/workspace/') || lower.startsWith('file:///workspace/'))
  ) {
    const previewUrl = options.resolveSpacePreviewUrl(trimmed);
    if (previewUrl) {
      return validateHostBrowserNavigationUrl(previewUrl, options);
    }
    return {
      ok: false,
      error: 'Workspace preview target must be an existing, symlink-free HTML file inside the active Space',
    };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return validateHostBrowserNavigationUrl(trimmed, options);
  }
  if (!trimmed.startsWith('/') && !trimmed.startsWith('.') && !/\s/.test(trimmed) && trimmed.includes('.')) {
    return validateHostBrowserNavigationUrl(`https://${trimmed}`, options);
  }
  return validateHostBrowserNavigationUrl(trimmed, options);
}

export interface ShouldRouteAppLaunchOptions {
  /** Optional resolver mapping verified `/workspace/.../*.html` targets to a tokenized preview URL. */
  resolveSpacePreviewUrl?: (rawTarget: string) => string | null;
}

/**
 * Determine whether an app launch (`POST /api/apps/launch` or MCP `app_launch`) should
 * open a tab in the Host GPU Browser instead of spawning container Chromium.
 * Container-internal targets (`canvas`, `127.0.0.1`, `localhost`, `*.hi0.localhost`, and
 * non-browser Linux GUI apps) stay in the container. Container workspace HTML files
 * (`file:///workspace/.../*.html` or `/workspace/.../*.html`) route to the Host GPU Browser
 * ONLY when `options.resolveSpacePreviewUrl` validates the file and returns a tokenized
 * read-only preview URL (remaining backwards-compatible when workspaceDir is unavailable).
 */
export function shouldRouteAppLaunchToHostBrowser(
  app: string,
  args?: readonly string[],
  options?: ShouldRouteAppLaunchOptions,
): { route: boolean; url?: string } {
  const trimmed = app.trim();
  if (!trimmed) return { route: false };
  const lower = trimmed.toLowerCase();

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
    const checked = validateHostBrowserNavigationUrl(firstTargetArg);
    if (!checked.ok) {
      return { route: false };
    }
    if (checked.url === 'about:blank') {
      return { route: true, url: 'about:blank' };
    }
    try {
      const parsed = new URL(checked.url);
      if (isLocalOrContainerHostname(parsed.hostname)) {
        return { route: false };
      }
      return { route: true, url: checked.url };
    } catch {
      return { route: false };
    }
  }

  if (lower.startsWith('file:') || trimmed.startsWith('/workspace/')) {
    const previewUrl = options?.resolveSpacePreviewUrl?.(trimmed) ?? null;
    if (previewUrl) {
      return { route: true, url: previewUrl };
    }
    return { route: false };
  }

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    const checked = validateHostBrowserNavigationUrl(trimmed);
    if (!checked.ok) {
      return { route: false };
    }
    try {
      const parsed = new URL(checked.url);
      if (isLocalOrContainerHostname(parsed.hostname)) {
        return { route: false };
      }
      return { route: true, url: checked.url };
    } catch {
      return { route: false };
    }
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
  const { demoMode, hostBrowser, vm, canForwardInput, readJsonBody, sendJson } = deps;
  const canForwardResize = deps.canForwardResize ?? canForwardInput;
  const navUrlOptions: HostBrowserNavigationUrlOptions | undefined = deps.isAllowedLoopbackUrl
    ? { isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl }
    : undefined;
  const userUrlOptions: NormalizeHostBrowserUserUrlOptions | undefined =
    deps.isAllowedLoopbackUrl || deps.resolveSpacePreviewUrl
      ? {
          ...(deps.isAllowedLoopbackUrl ? { isAllowedLoopbackUrl: deps.isAllowedLoopbackUrl } : {}),
          ...(deps.resolveSpacePreviewUrl
            ? { resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl }
            : {}),
        }
      : undefined;

  const wsClients = new Map<WebSocket, { clientId: string }>();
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

  const isEnabled = (): boolean => !demoMode && Boolean(hostBrowser?.isAvailable());

  const updateCachedTabs = (tabs: HostBrowserTabItem[]): void => {
    cachedTabs = tabs;
    cachedTabsEpoch += 1;
  };

  const broadcastText = (payload: string): void => {
    for (const client of wsClients.keys()) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch {
          // Ignore send errors on closing sockets
        }
      }
    }
  };

  const broadcastStateEvent = (event: HostBrowserStateEvent): void => {
    lastBroadcastSurface = event.activeSurface ?? null;
    broadcastText(JSON.stringify(event));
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
      activeSurface: lastActiveSurface,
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

  const broadcastCursor = (cursor: { x: number; y: number; action?: string; ts?: number }): void => {
    if (wsClients.size === 0) return;
    if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return;
    broadcastText(
      JSON.stringify({
        type: 'cursor',
        x: Math.round(cursor.x),
        y: Math.round(cursor.y),
        ...(cursor.action ? { action: cursor.action } : {}),
        ts: typeof cursor.ts === 'number' && Number.isFinite(cursor.ts) ? cursor.ts : Date.now(),
      }),
    );
  };

  const ensureSubscriptions = (): void => {
    if (!hostBrowser || wsClients.size === 0) return;
    if (!unsubFrames) {
      unsubFrames = hostBrowser.subscribeFrames((frame) => {
        lastFramePacket = frame.packet;
        lastFrameTargetId = frame.targetId;
        lastFrameViewportSig = `${frame.width}x${frame.height}`;
        for (const client of wsClients.keys()) {
          if (client.readyState !== WebSocket.OPEN) continue;
          if (client.bufferedAmount > MAX_WS_BUFFERED_BYTES) continue;
          try {
            client.send(frame.packet, { binary: true });
          } catch {
            // Ignore transient send errors
          }
        }
      });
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
    if (wsClients.size > 0) return;
    unsubFrames?.();
    unsubFrames = null;
    unsubState?.();
    unsubState = null;
  };

  const sendInitialWsSnapshot = async (ws: WebSocket): Promise<void> => {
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
    };
    try {
      ws.send(JSON.stringify(statePayload));
      if (
        st.running &&
        lastFramePacket &&
        st.activeTabId &&
        lastFrameTargetId === st.activeTabId &&
        ws.bufferedAmount <= MAX_WS_BUFFERED_BYTES
      ) {
        ws.send(lastFramePacket, { binary: true });
      }
    } catch {
      // Ignore closed socket
    }
  };

  const handleClientWsMessage = async (clientId: string, raw: string): Promise<void> => {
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

    if (type === 'resize') {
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
      await hostBrowser.resizeViewport(width, targetHeight, dpr).catch(() => undefined);
      return;
    }

    if (type === 'mouse') {
      if (!canForwardInput(clientId)) return;
      const eventType = typeof msg.eventType === 'string' ? msg.eventType : '';
      if (!VALID_MOUSE_EVENT_TYPES.has(eventType)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (eventType === 'mousePressed' && lastActiveSurface !== 'host-browser') {
        setActiveSurface('host-browser');
      }
      const rawButton = typeof msg.button === 'string' ? msg.button : undefined;
      const button: HostBrowserMouseButton | undefined =
        rawButton && VALID_MOUSE_BUTTONS.has(rawButton)
          ? (rawButton as HostBrowserMouseButton)
          : undefined;
      await hostBrowser
        .dispatchInput({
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
        })
        .catch(() => undefined);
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
      await hostBrowser
        .dispatchInput({
          type: 'wheel',
          x,
          y,
          deltaX,
          deltaY,
          ...(typeof msg.modifiers === 'number' && Number.isFinite(msg.modifiers)
            ? { modifiers: msg.modifiers }
            : {}),
        })
        .catch(() => undefined);
      return;
    }

    if (type === 'key') {
      if (!canForwardInput(clientId)) return;
      const eventType = typeof msg.eventType === 'string' ? msg.eventType : '';
      if (!VALID_KEY_EVENT_TYPES.has(eventType)) return;
      // Privacy invariant: never log human keystroke payloads
      await hostBrowser
        .dispatchInput({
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
        })
        .catch(() => undefined);
    }
  };

  const attachWebSocket = (ws: WebSocket, reqUrl: URL): void => {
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
            backend: 'container-wayland',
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

    wsClients.set(ws, { clientId });
    ensureSubscriptions();
    void sendInitialWsSnapshot(ws);

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (buf.length > MAX_WS_INCOMING_BYTES) return;
      void handleClientWsMessage(clientId, buf.toString('utf8'));
    });

    const detach = () => {
      if (!wsClients.delete(ws)) return;
      teardownSubscriptionsIfIdle();
    };
    ws.on('close', detach);
    ws.on('error', detach);
  };

  const tryLaunchApp = async (app: string, args?: string[]): Promise<LaunchAppResult | null> => {
    if (!isEnabled() || !hostBrowser) return null;
    const route = shouldRouteAppLaunchToHostBrowser(app, args, {
      resolveSpacePreviewUrl: deps.resolveSpacePreviewUrl,
    });
    if (!route.route) return null;

    let tabRes: HostBrowserTabsResponse;
    if (route.url) {
      tabRes = await hostBrowser.newTab(route.url);
    } else {
      const status = hostBrowser.getStatus();
      if (status.running && status.tabCount > 0 && status.activeTabId) {
        tabRes = await hostBrowser.activateTab(status.activeTabId);
      } else {
        tabRes = await hostBrowser.newTab();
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
      if (isEnabled() && hostBrowser) {
        const st = hostBrowser.getStatus();
        sendJson(res, 200, {
          ok: true,
          backend: 'host-cdp',
          available: true,
          running: st.running,
          activeTabId: st.activeTabId,
          tabCount: st.tabCount,
          viewport: st.viewport,
          activeSurface: lastActiveSurface,
        });
      } else {
        sendJson(res, 200, {
          ok: true,
          backend: 'container-wayland',
          available: false,
          running: false,
          activeTabId: null,
          tabCount: 0,
          viewport: { width: 1280, height: 800, dpr: 2 },
          activeSurface: lastActiveSurface,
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
          sendJson(res, 500, { ok: false, backend: 'host-cdp', error: (err as Error).message });
        }
        return true;
      }
      if (!vm) {
        sendJson(res, 501, {
          ok: false,
          backend: 'container-wayland',
          error: 'Browser controller not configured',
          tabs: [],
        });
        return true;
      }
      try {
        if (typeof vm.closeAllBrowser === 'function') {
          const result = await vm.closeAllBrowser();
          sendJson(res, result.ok ? 200 : 400, { backend: 'container-wayland', ...result });
        } else if (typeof vm.browserRequest === 'function') {
          const result = await vm.browserRequest('POST', '/browser/close-all', {});
          sendJson(res, result.ok ? 200 : 400, { backend: 'container-wayland', ...result });
        } else {
          sendJson(res, 501, {
            ok: false,
            backend: 'container-wayland',
            error: 'Browser controller not configured',
            tabs: [],
          });
        }
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return true;
    }

    const isTabsRoute =
      (req.method === 'GET' && url.pathname === '/api/browser/tabs') ||
      (req.method === 'POST' &&
        (url.pathname === '/api/browser/tabs/new' ||
          url.pathname === '/api/browser/tabs/activate' ||
          url.pathname === '/api/browser/tabs/close' ||
          url.pathname === '/api/browser/tabs/navigate' ||
          url.pathname === '/api/browser/tabs/history'));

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
              sendJson(res, 400, { ok: false, backend: 'host-cdp', error: checked.error });
              return true;
            }
            targetUrl = checked.url;
          }
          const result = await hostBrowser.newTab(targetUrl);
          if (result.ok) {
            setActiveSurface('host-browser', {
              forceBroadcast: true,
              running: true,
              tabs: result.tabs,
              activeTabId: result.activeTabId,
            });
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }

        if (url.pathname === '/api/browser/tabs/activate') {
          if (!tabId) {
            sendJson(res, 400, { ok: false, backend: 'host-cdp', error: 'id is required' });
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
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }

        if (url.pathname === '/api/browser/tabs/close') {
          if (!tabId) {
            sendJson(res, 400, { ok: false, backend: 'host-cdp', error: 'id is required' });
            return true;
          }
          const result = await hostBrowser.closeTab(tabId);
          if (result.ok) {
            updateCachedTabs(result.tabs);
            if (result.tabs.length === 0 && lastActiveSurface === 'host-browser') {
              setActiveSurface(null, { running: false, tabs: [], activeTabId: null });
            }
          }
          sendJson(res, result.ok ? 200 : 400, result);
          return true;
        }

        if (url.pathname === '/api/browser/tabs/navigate') {
          const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
          if (!rawUrl) {
            sendJson(res, 400, { ok: false, backend: 'host-cdp', error: 'url is required' });
            return true;
          }
          const checked = normalizeHostBrowserUserUrl(rawUrl, userUrlOptions);
          if (!checked.ok) {
            sendJson(res, 400, { ok: false, backend: 'host-cdp', error: checked.error });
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
          sendJson(res, 400, result);
          return true;
        }

        if (url.pathname === '/api/browser/tabs/history') {
          const action = typeof body.action === 'string' ? body.action.trim() : '';
          if (!VALID_HISTORY_ACTIONS.has(action)) {
            sendJson(res, 400, {
              ok: false,
              backend: 'host-cdp',
              error: 'action must be back, forward, or reload',
            });
            return true;
          }
          const result = await hostBrowser.history(
            tabId,
            action as 'back' | 'forward' | 'reload',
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
          sendJson(res, 400, result);
          return true;
        }
      } catch (err) {
        const e = err as Error & { statusCode?: number };
        const status =
          typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600
            ? e.statusCode
            : 500;
        sendJson(res, status, { ok: false, backend: 'host-cdp', error: e.message });
        return true;
      }
    }

    // Fallback to container Chromium via vm.browserRequest
    if (!vm || typeof vm.browserRequest !== 'function') {
      sendJson(res, 501, {
        ok: false,
        backend: 'container-wayland',
        error: 'Browser tab controller not configured',
        tabs: [],
      });
      return true;
    }
    try {
      const subpath = url.pathname.replace(/^\/api/, '');
      const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
      const result = await vm.browserRequest(req.method as 'GET' | 'POST', subpath, body);
      sendJson(res, result.ok ? 200 : 400, { backend: 'container-wayland', ...result });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: (err as Error).message });
    }
    return true;
  };

  const runtimeBridge: HostBrowserRuntimeBridge = {
    isEnabled,
    isRunning: () => isEnabled() && Boolean(hostBrowser?.isRunning()),
    getActiveSurface: () => lastActiveSurface,
    launchApp: (app, args) => tryLaunchApp(app, args),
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
    cdpTargets: async () => {
      if (!isEnabled() || !hostBrowser) return [];
      return hostBrowser.cdpTargets();
    },
    cdpCommand: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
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
        broadcastCursor(cursor);
      }
      setActiveSurface('host-browser');
      return hostBrowser.cdpCommand<T>(method, params, targetId);
    },
    cdpBatch: async (
      commands: readonly CdpBatchCommand[],
      targetId?: string,
    ): Promise<CdpBatchResult> => {
      if (!isEnabled() || !hostBrowser) {
        return { ok: false, error: 'Host GPU browser is unavailable' };
      }
      let bestCursor: { x: number; y: number; action: string } | null = null;
      for (const cmd of commands) {
        const safetyErr = validateCdpCommandSafety(cmd.method, cmd.params, navUrlOptions);
        if (safetyErr) {
          return { ok: false, targetId: targetId ?? null, error: safetyErr };
        }
        const cur = extractCdpMouseCursor(cmd.method, cmd.params);
        if (cur) {
          if (!bestCursor || cur.action === 'click' || cur.action === 'scroll' || bestCursor.action === 'move') {
            bestCursor = cur;
          }
        }
      }
      if (bestCursor) {
        broadcastCursor(bestCursor);
      }
      setActiveSurface('host-browser');
      return hostBrowser.cdpBatch(commands, targetId);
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

  const close = async (): Promise<void> => {
    closed = true;
    unsubFrames?.();
    unsubFrames = null;
    unsubState?.();
    unsubState = null;
    lastFramePacket = null;
    lastFrameTargetId = null;
    lastFrameViewportSig = null;

    for (const client of Array.from(wsClients.keys())) {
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

  return {
    isEnabled,
    getRuntimeBridge: () => runtimeBridge,
    tryLaunchApp,
    handleHttp,
    attachWebSocket,
    broadcastCursor,
    updateDownloadsDir,
    close,
  };
}
