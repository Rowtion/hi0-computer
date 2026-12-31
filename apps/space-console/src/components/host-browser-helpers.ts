import { useEffect, useRef, useState } from 'react';
import type { WindowEntry } from 'wland/client';
import type { BrowserTabItem } from './hi0-browser-helpers';
import type { LiveActivityHighlight } from '../types/activity';
import {
  appendViewerTokenToUrl,
  getMcpViewerToken,
  hubFetch,
  onMcpViewerTokenChange,
  requestMcpViewerTokenRefresh,
} from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import {
  computeReconnectDelayMs as computeSharedReconnectDelayMs,
  ReconnectingWebSocket,
} from '../lib/reconnecting-ws';

type BrowserBackendKind = 'host-cdp';
export type HostBrowserActiveSurface = 'host-browser' | 'wayland' | null;
export type HostBrowserUnavailableReason =
  | 'no_host_browser'
  | 'disabled'
  | 'launch_failed';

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

interface HostBrowserStatusResponse {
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
  sessionId?: string;
  client?: string;
  targetId?: string;
  ts: number;
}

/**
 * Synchronize the user's active Virtual Desktop focus (`session:<id>`, `client:<id>`, `home`, or `null`)
 * to Hub's HostBrowserManager so background desktops never hijack the active screencast tab.
 */
export async function syncHostBrowserViewerFocus(ownerKey: string | null): Promise<void> {
  await hubMutate('/api/browser/viewer-focus', {
    method: 'POST',
    json: { ownerKey },
  });
}

export interface ContainedRect {
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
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

const HOST_BROWSER_RECONNECT_BASE_DELAY_MS = 400;
const HOST_BROWSER_RECONNECT_MAX_DELAY_MS = 5_000;

export function computeReconnectDelayMs(
  attempt: number,
  options?: { random?: () => number },
): number {
  return computeSharedReconnectDelayMs(attempt, {
    baseDelayMs: HOST_BROWSER_RECONNECT_BASE_DELAY_MS,
    maxDelayMs: HOST_BROWSER_RECONNECT_MAX_DELAY_MS,
    random: options?.random,
  });
}

export function buildHostBrowserWsUrl(
  protocol: string,
  host: string,
  clientId?: string,
  options?: { stateOnly?: boolean; passivePreview?: boolean },
): string {
  const wsProto = protocol === 'https:' || protocol === 'wss:' ? 'wss' : 'ws';
  const params: string[] = [];
  if (clientId) params.push(`clientId=${encodeURIComponent(clientId)}`);
  if (options?.stateOnly) params.push('stateOnly=1');
  if (options?.passivePreview) params.push('passivePreview=1');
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
  if (serverActiveTabId && !closingIds.has(serverActiveTabId) && tabs.some((t) => t.id === serverActiveTabId)) {
    const isInitial = lastServerActiveTabId === null;
    const serverChanged = lastServerActiveTabId !== null && lastServerActiveTabId !== serverActiveTabId;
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

const PASSIVE_READ_TOOLS = new Set([
  'ui_observe', 'ui_screenshot', 'hi0_screenshot', 'read_page', 'browser_read', 'browser_snapshot', 'inspect',
]);
const PASSIVE_READ_SUMMARY_RE = /^(?:reading\b|正在读取|正在浏览)/i;

export function isPassiveReadOnlyHighlight(highlight: LiveActivityHighlight | null | undefined): boolean {
  if (!highlight) return false;
  const tool = (highlight.tool ?? '').trim().toLowerCase();
  const i18nKey = (highlight.summaryI18n?.key ?? '').trim().toLowerCase();
  return (
    highlight.kind === 'inspect' ||
    PASSIVE_READ_TOOLS.has(tool) ||
    i18nKey === 'managed.activity.browsing' ||
    PASSIVE_READ_SUMMARY_RE.test((highlight.summary ?? '').trim())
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
  if (
    opts.actionHighlight &&
    !isPassiveReadOnlyHighlight(opts.actionHighlight) &&
    opts.actionHighlight.windowKey !== 'stage' &&
    !opts.targetsNonBrowserWayland
  ) {
    return opts.actionHighlight;
  }
  if (opts.hostBrowserCursor) {
    const isClick =
      opts.hostBrowserCursor.action === 'click' ||
      opts.hostBrowserCursor.action === 'mousePressed';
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

interface ManagedHostBrowserSocketOptions {
  buildUrl: () => string;
  binaryType?: BinaryType;
  onSocketCreated?: (socket: WebSocket) => void;
  onOpen?: (socket: WebSocket) => void;
  onMessage: (event: MessageEvent, socket: WebSocket) => void;
  onSocketClosed?: (socket: WebSocket) => void;
  onCloseQuietly?: () => void;
  onScheduleReconnect?: () => void;
  onBeforeWakeReconnect?: (force: boolean) => void;
  onVisibleWhileConnected?: () => void;
  onTokenChange?: () => void;
}

interface ManagedHostBrowserSocketHandle {
  wake: (force?: boolean) => void;
  dispose: () => void;
}

export function createManagedHostBrowserSocket(
  opts: ManagedHostBrowserSocketOptions,
): ManagedHostBrowserSocketHandle {
  let disposed = false;
  let sleeping =
    typeof document !== 'undefined' && shouldSleepHostBrowserStream(document.visibilityState);
  let activeSocket: WebSocket | null = null;
  let hiddenSleepTimer: number | null = null;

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

  const rws = new ReconnectingWebSocket({
    url: opts.buildUrl,
    binaryType: opts.binaryType,
    baseDelayMs: HOST_BROWSER_RECONNECT_BASE_DELAY_MS,
    maxDelayMs: HOST_BROWSER_RECONNECT_MAX_DELAY_MS,
    heartbeatIntervalMs: null,
    pauseWhenHidden: false,
    windowTarget: null,
    documentTarget: null,
    onSocketCreated: (sock) => {
      const ws = sock as unknown as WebSocket;
      activeSocket = ws;
      opts.onSocketCreated?.(ws);
    },
    onOpen: (sock) => {
      if (disposed) return;
      opts.onOpen?.(sock as unknown as WebSocket);
    },
    onMessage: (ev, sock) => {
      if (disposed) return;
      opts.onMessage(ev as MessageEvent, sock as unknown as WebSocket);
    },
    onClose: (sock) => {
      const ws = sock as unknown as WebSocket;
      if (activeSocket === ws) {
        activeSocket = null;
      }
      opts.onSocketClosed?.(ws);
      if (!disposed) {
        probeViewerTokenExpiry();
      }
    },
    onScheduleReconnect: () => {
      if (!disposed && !sleeping) {
        opts.onScheduleReconnect?.();
      }
    },
  });

  const closeSocketQuietly = () => {
    rws.stop();
    activeSocket = null;
    opts.onCloseQuietly?.();
  };

  const wake = (notifyWhenConnected = false, force = false) => {
    if (disposed) return;
    if (
      !force &&
      typeof document !== 'undefined' &&
      shouldSleepHostBrowserStream(document.visibilityState)
    ) {
      return;
    }
    if (hiddenSleepTimer !== null) {
      window.clearTimeout(hiddenSleepTimer);
      hiddenSleepTimer = null;
    }
    if (force) {
      sleeping = false;
      closeSocketQuietly();
      opts.onBeforeWakeReconnect?.(true);
      rws.reconnectNow({ force: true });
      return;
    }
    if (sleeping || !activeSocket || activeSocket.readyState === WebSocket.CLOSED) {
      sleeping = false;
      opts.onBeforeWakeReconnect?.(false);
      rws.reconnectNow();
      return;
    }
    if (notifyWhenConnected) {
      opts.onVisibleWhileConnected?.();
    }
  };

  const onVisibilityOrOnline = () => {
    if (disposed) return;
    if (
      typeof document !== 'undefined' &&
      shouldSleepHostBrowserStream(document.visibilityState)
    ) {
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
    wake(true);
  };

  const unsubToken = onMcpViewerTokenChange(() => {
    if (disposed) return;
    opts.onTokenChange?.();
    if (
      typeof document !== 'undefined' &&
      shouldSleepHostBrowserStream(document.visibilityState)
    ) {
      return;
    }
    sleeping = false;
    if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
      closeSocketQuietly();
      opts.onBeforeWakeReconnect?.(false);
      rws.reconnectNow({ force: true });
    }
  });

  if (!sleeping) {
    rws.start();
  }
  window.addEventListener('online', onVisibilityOrOnline);
  window.addEventListener('focus', onVisibilityOrOnline);
  document.addEventListener('visibilitychange', onVisibilityOrOnline);

  return {
    wake: (force = false) => wake(false, force),
    dispose: () => {
      disposed = true;
      unsubToken();
      window.removeEventListener('online', onVisibilityOrOnline);
      window.removeEventListener('focus', onVisibilityOrOnline);
      document.removeEventListener('visibilitychange', onVisibilityOrOnline);
      if (hiddenSleepTimer !== null) {
        window.clearTimeout(hiddenSleepTimer);
        hiddenSleepTimer = null;
      }
      rws.dispose();
      activeSocket = null;
      opts.onCloseQuietly?.();
    },
  };
}

export interface UseHostBrowserControllerOptions {
  clientId?: string;
  hasVisibleBrowserWindow: boolean;
  isClosingAll: () => boolean;
  onClearClosingState: () => void;
  closingIdsRef: React.RefObject<Set<string>>;
  apiTabsRef: React.RefObject<BrowserTabItem[]>;
  activeTabIdRef: React.RefObject<string | null>;
  lastServerActiveTabIdRef: React.RefObject<string | null>;
  userPickedTabRef: React.RefObject<boolean>;
  onTabsSynced: (tabs: BrowserTabItem[], activeTabId: string | null, becameNonEmpty: boolean) => void;
  onActiveSurfaceChange?: (
    surface: HostBrowserActiveSurface,
    meta: { changed: boolean; source: 'status' | 'ws' },
  ) => void;
  onRefreshTabs: () => Promise<void>;
}

export function useHostBrowserController(opts: UseHostBrowserControllerOptions) {
  const [available, setAvailable] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<HostBrowserUnavailableReason | null>(null);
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
            prev?.id === data.lastDownload?.id ? prev : data.lastDownload ?? null,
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

    const managed = createManagedHostBrowserSocket({
      buildUrl: () =>
        buildHostBrowserWsUrl(window.location.protocol, window.location.host, opts.clientId, {
          stateOnly: true,
        }),
      onMessage: (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as Record<string, unknown>;
          if (parsed.type === 'state' && parsed.backend === 'host-cdp') {
            handleStateChangeRef.current(parsed as unknown as HostBrowserStateMessage);
          }
        } catch {
          // Ignore malformed JSON control frame
        }
      },
      onTokenChange: () => {
        void refreshStatusRef.current();
      },
    });

    return () => {
      managed.dispose();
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
        prev?.id === state.lastDownload?.id ? prev : state.lastDownload ?? null,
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
    cur.onTabsSynced(reconciled.tabs, reconciled.activeTabId, !hadTabs && reconciled.tabs.length > 0);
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
