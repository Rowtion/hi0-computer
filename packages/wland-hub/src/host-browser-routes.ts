import { rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket } from 'ws';
import {
  validateHostBrowserCdpCommand,
  validateHostBrowserNavigationUrl,
  type HostBrowserFrameEvent,
  type HostBrowserHistoryResult,
  type HostBrowserInputEvent,
  type HostBrowserMouseButton,
  type HostBrowserNavigateResult,
  type HostBrowserScreenshotResult,
  type HostBrowserStateEvent,
  type HostBrowserStatus,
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
  launchApp(app: string, args?: string[]): Promise<LaunchAppResult | null>;
  markWaylandActive(): void;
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
  canForwardResize?: (clientId: string) => boolean;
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

/**
 * Normalize and strictly validate a user-entered address-bar URL for the Host GPU Browser.
 * - Allows `http:`, `https:`, and `about:blank`.
 * - Prepends `https://` for bare domain inputs (e.g. `example.com/docs`) that have no scheme.
 * - Strictly rejects `file:`, `chrome:`, `chrome-extension:`, `devtools:`, `view-source:`,
 *   `javascript:`, `data:`, control chars, and embedded credentials.
 */
export function normalizeHostBrowserUserUrl(
  rawUrl: string,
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
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return validateHostBrowserNavigationUrl(trimmed);
  }
  if (!trimmed.startsWith('/') && !trimmed.startsWith('.') && !/\s/.test(trimmed) && trimmed.includes('.')) {
    return validateHostBrowserNavigationUrl(`https://${trimmed}`);
  }
  return validateHostBrowserNavigationUrl(trimmed);
}

/**
 * Determine whether an app launch (`POST /api/apps/launch` or MCP `app_launch`) should
 * open a tab in the Host GPU Browser instead of spawning container Chromium.
 * Container-internal targets (`canvas`, `file://`, `/workspace/...`, `127.0.0.1`, `localhost`,
 * `*.hi0.localhost`, and non-browser Linux GUI apps) always stay in the container.
 */
export function shouldRouteAppLaunchToHostBrowser(
  app: string,
  args?: readonly string[],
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
): string | null {
  const check = validateHostBrowserCdpCommand(method, params);
  return check.ok ? null : check.error;
}

export function createHostBrowserRouteController(deps: HostBrowserRouteControllerDeps) {
  const { demoMode, hostBrowser, vm, canForwardInput, readJsonBody, sendJson } = deps;
  const canForwardResize = deps.canForwardResize ?? canForwardInput;

  const wsClients = new Map<WebSocket, { clientId: string }>();
  let unsubFrames: (() => void) | null = null;
  let unsubState: (() => void) | null = null;
  let lastFramePacket: Buffer | null = null;
  let lastFrameTargetId: string | null = null;
  let lastFrameViewportSig: string | null = null;
  let lastActiveSurface: 'host-browser' | 'wayland' | null = null;
  let closed = false;

  const isEnabled = (): boolean => !demoMode && Boolean(hostBrowser?.isAvailable());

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
        if (!state.running || state.tabs.length === 0) {
          if (lastActiveSurface === 'host-browser') {
            lastActiveSurface = null;
          }
        }
        broadcastText(JSON.stringify(state));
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
    const statePayload: HostBrowserStateEvent = {
      type: 'state',
      backend: 'host-cdp',
      running: st.running,
      tabs: tabsRes?.tabs ?? [],
      activeTabId: tabsRes?.activeTabId ?? st.activeTabId,
      viewport: st.viewport,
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
      if (!canForwardResize(clientId)) return;
      const width = Number(msg.width);
      const height = Number(msg.height);
      if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || height < 100) {
        return;
      }
      const dpr =
        typeof msg.dpr === 'number' && Number.isFinite(msg.dpr) ? msg.dpr : undefined;
      await hostBrowser.resizeViewport(width, height, dpr).catch(() => undefined);
      return;
    }

    if (type === 'mouse') {
      if (!canForwardInput(clientId)) return;
      const eventType = typeof msg.eventType === 'string' ? msg.eventType : '';
      if (!VALID_MOUSE_EVENT_TYPES.has(eventType)) return;
      const x = Number(msg.x);
      const y = Number(msg.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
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
    const route = shouldRouteAppLaunchToHostBrowser(app, args);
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

    lastActiveSurface = 'host-browser';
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
        });
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/browser/close-all') {
      if (isEnabled() && hostBrowser) {
        try {
          const result = await hostBrowser.closeAll();
          if (lastActiveSurface === 'host-browser') {
            lastActiveSurface = null;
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
            const checked = normalizeHostBrowserUserUrl(body.url);
            if (!checked.ok) {
              sendJson(res, 400, { ok: false, backend: 'host-cdp', error: checked.error });
              return true;
            }
            targetUrl = checked.url;
          }
          const result = await hostBrowser.newTab(targetUrl);
          if (result.ok) {
            lastActiveSurface = 'host-browser';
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
            lastActiveSurface = 'host-browser';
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
          if (result.ok && result.tabs.length === 0 && lastActiveSurface === 'host-browser') {
            lastActiveSurface = null;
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
          const checked = normalizeHostBrowserUserUrl(rawUrl);
          if (!checked.ok) {
            sendJson(res, 400, { ok: false, backend: 'host-cdp', error: checked.error });
            return true;
          }
          const result = await hostBrowser.navigate(tabId, checked.url);
          if (result.ok) {
            lastActiveSurface = 'host-browser';
            const list = await hostBrowser.listTabs().catch(() => null);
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
    launchApp: (app, args) => tryLaunchApp(app, args),
    markWaylandActive: () => {
      lastActiveSurface = 'wayland';
    },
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
      const safetyErr = validateCdpCommandSafety(method, params);
      if (safetyErr) {
        return { ok: false, targetId: targetId ?? null, error: safetyErr };
      }
      const cursor = extractCdpMouseCursor(method, params);
      if (cursor) {
        broadcastCursor(cursor);
      }
      lastActiveSurface = 'host-browser';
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
        const safetyErr = validateCdpCommandSafety(cmd.method, cmd.params);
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
      lastActiveSurface = 'host-browser';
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
