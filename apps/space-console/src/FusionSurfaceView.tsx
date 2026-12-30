import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ActivitySummaryI18n,
  ControlState,
  DesktopDeliverableUpdate,
  DesktopEventsPayload,
  HubServerEvent,
  VoiceListeningMode,
  ZeroOrbL3Override,
} from '@hi0/protocol';
import { createWland, createWsLink, setSelectionText, type ViewWindow, type Wland } from 'wland/client';
import wasmUrl from 'wland/wland.wasm?url';
import { AgentPointerOverlay } from './components/AgentPointerOverlay';
import {
  buildHostBrowserWsUrl,
  computeContainedRect,
  resolveHostBrowserPointerHighlight,
  type HostBrowserCursorMessage,
  type HostBrowserStateMessage,
  type HostBrowserViewportSize,
} from './components/host-browser-helpers';
import { applyHostSuggestedLocale, useI18n } from './i18n';
import { appendViewerTokenToUrl, hubFetch } from './lib/hub-auth';
import { lazyWithReload } from './lib/lazy-with-reload';
import { ReconnectingWebSocket } from './lib/reconnecting-ws';
import { normalizeWorkspaceRel } from './lib/outputs-model';
import {
  IntelligentUiActionProvider,
  IntelligentUiRenderer,
} from './managed-agent/IntelligentUiRenderer';
import {
  upsertSpatialDeliverableFromLiveOutput,
  useSpatialDeliverables,
} from './managed-agent/spatial-deliverable-store';
import {
  useLiveDuplexVoice,
  type PreferredLiveVoiceModel,
} from './managed-agent/useLiveDuplexVoice';
import {
  SpiritOrbDock,
  type SpiritOrbAnchor,
  type SpiritOrbDockHandle,
} from './managed-agent/SpiritOrbDock';
import type { ZeroOrbL1Task } from './managed-agent/ZeroSpiritOrb';
import { useDesktopCustomization } from './managed-agent/useDesktopCustomization';
import { useManagedAgent } from './managed-agent/useManagedAgent';
import type { ThemePreference } from './onboarding/Hi0Onboarding';
import type { SettingsRouteId } from './settings/SettingsModal';
import { selectSpaceDir, openInFinder, type SpaceStatusResponse } from './settings/space-types';
import { setHubWorkspaceDir, type HubStatusPayload, type NetworkEgressMode } from './stores/hub-status-store';
import type { LiveActivityHighlight, LiveWorkspaceOutput } from './types/activity';
import { Badge, EmptyState } from './ui';
import { syncCustomWallpaper, syncServerWallpaperState, syncWallpaperTheme, selectWallpaper } from './wallpapers';

const HostBrowserViewport = lazyWithReload(() =>
  import('./components/HostBrowserViewport').then((m) => ({ default: m.HostBrowserViewport })),
);
const SettingsModal = lazyWithReload(() =>
  import('./settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const OutputsGalleryView = lazyWithReload(() =>
  import('./native-apps/OutputsGalleryView').then((m) => ({ default: m.OutputsGalleryView })),
);

export type FusionSurfaceId =
  | 'browser'
  | 'wayland'
  | 'deliverable'
  | 'voice'
  | 'orb'
  | 'settings'
  | 'outputs';

interface FusionNativeBridge {
  isDesktopShell?: boolean;
  platform?: 'macos' | 'windows' | 'linux';
  closeWindow?: () => void;
  pickFolder?: () => Promise<string | null>;
  openOutput?: (path: string) => void;
  setLocale?: (locale: string) => void;
  setTheme?: (theme: 'light' | 'dark' | 'system') => void;
}

interface Hi0VoiceBridgeApi {
  start: (overrideModel?: PreferredLiveVoiceModel) => Promise<void>;
  stop: () => void;
  setListeningMode: (mode: VoiceListeningMode, reason?: string) => void;
  sendText: (text: string, opts?: { muteReplyAudio?: boolean }) => boolean;
}

interface WebKitVoiceMessageHandler {
  postMessage: (payload: unknown) => void;
}

function getFusionNative(): FusionNativeBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.hi0Native as FusionNativeBridge | undefined;
}

function postNativeVoiceEvent(payload: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    const webkit = (
      window as unknown as {
        webkit?: { messageHandlers?: { hi0VoiceEvent?: WebKitVoiceMessageHandler } };
      }
    ).webkit;
    webkit?.messageHandlers?.hi0VoiceEvent?.postMessage(payload);
  } catch {
    // Ignore bridge posting errors when running outside WKWebView
  }
}

function appendSessionTokenToUrl(url: string, sessionToken: string | null): string {
  if (!sessionToken || !url) return url;
  if (/[?&]sessionToken=/.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}sessionToken=${encodeURIComponent(sessionToken)}${hash}`;
}

function buildWsUrl(path: string, query: Record<string, string | undefined>, sessionToken: string | null): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') {
      params.set(k, v);
    }
  }
  const qs = params.toString();
  const raw = `${protocol}://${window.location.host}${path}${qs ? `?${qs}` : ''}`;
  return appendSessionTokenToUrl(appendViewerTokenToUrl(raw), sessionToken);
}

function isLoopbackDeliverableUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1';
    const parsed = new URL(trimmed, base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host === '::1' ||
      host === '[::1]' ||
      host === 'hi0.localhost' ||
      host.endsWith('.hi0.localhost');
    if (!isLoopback) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function detectImageMime(file: File): string {
  const lowerName = file.name.toLowerCase();
  if (file.type && file.type !== 'application/octet-stream') return file.type;
  if (lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) return 'image/heic';
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

const VALID_SETTINGS_ROUTES: ReadonlySet<SettingsRouteId> = new Set<SettingsRouteId>([
  'general',
  'general/about',
  'general/diagnostics',
  'general/licenses',
  'general/language',
  'general/maintenance',
  'appearance',
  'agent',
  'connectors',
  'mcp',
  'resources',
  'network',
]);

function parseRequestedSettingsRoute(raw: string | null): { route: SettingsRouteId; seq: number } | null {
  const clean = raw?.trim() as SettingsRouteId | undefined;
  if (!clean || !VALID_SETTINGS_ROUTES.has(clean)) return null;
  return { route: clean, seq: 1 };
}

function useFusionSessionAuth(): string | null {
  const initialToken = useMemo(() => {
    if (typeof window === 'undefined') return null;
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('sessionToken')?.trim() || null;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!initialToken || typeof window === 'undefined') return;
    let cancelled = false;
    void hubFetch('/api/auth/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: initialToken }),
    })
      .then((res) => {
        if (cancelled || !res.ok) return;
        try {
          const url = new URL(window.location.href);
          if (url.searchParams.has('sessionToken')) {
            url.searchParams.delete('sessionToken');
            const nextSearch = url.searchParams.toString();
            window.history.replaceState(
              null,
              '',
              `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
            );
          }
        } catch {
          // Ignore URL cleanup errors
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialToken]);

  return initialToken;
}

function useFusionThemeAndLocale(surface: FusionSurfaceId): {
  theme: 'light' | 'dark';
  themePreference: ThemePreference;
  setThemePreference: (next: ThemePreference) => void;
} {
  const [themePreference, setThemePreferenceState] = useState<ThemePreference>(() => {
    if (typeof window === 'undefined') return 'system';
    try {
      const qTheme = new URLSearchParams(window.location.search).get('theme')?.trim();
      if (qTheme === 'light' || qTheme === 'dark' || qTheme === 'system') return qTheme;
      const saved = localStorage.getItem('hi0.theme');
      if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    } catch {
      // Ignore storage errors
    }
    return 'system';
  });

  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : false,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const theme: 'light' | 'dark' =
    themePreference === 'system' ? (systemDark ? 'dark' : 'light') : themePreference;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.dataset.hi0Theme = theme;
    document.documentElement.dataset.hi0Surface = surface;
    document.documentElement.style.colorScheme = theme;
    getFusionNative()?.setTheme?.(themePreference);
    if (getFusionNative()?.isDesktopShell && !document.documentElement.dataset.hi0Shell) {
      document.documentElement.dataset.hi0Shell =
        getFusionNative()?.platform === 'windows' ? 'windows' : 'macos';
    }
    try {
      localStorage.setItem('hi0.theme', themePreference);
    } catch {
      // Ignore
    }
  }, [theme, themePreference, surface]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const qLocale = new URLSearchParams(window.location.search).get('locale')?.trim();
      if (qLocale) {
        applyHostSuggestedLocale(qLocale);
      }
    } catch {
      // Ignore
    }
  }, []);

  const setThemePreference = useCallback((next: ThemePreference) => {
    setThemePreferenceState(next);
    const resolved: 'light' | 'dark' =
      next === 'system'
        ? window.matchMedia?.('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : next;
    void hubFetch('/api/system/theme', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: resolved, preference: next }),
    }).catch(() => undefined);
  }, []);

  return { theme, themePreference, setThemePreference };
}

function useFusionControlAndActivity(sessionToken: string | null, clientId: string): {
  controlState: ControlState;
  actionHighlight: LiveActivityHighlight | null;
} {
  const [controlState, setControlState] = useState<ControlState>('HUMAN_TAKEOVER');
  const [actionHighlight, setActionHighlight] = useState<LiveActivityHighlight | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const scheduleHighlightExpiry = useCallback((durationMs?: number) => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    const holdMs = Math.max(1800, (durationMs ?? 0) + 1200);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setActionHighlight(null);
    }, holdMs);
  }, []);

  useEffect(() => {
    const controlWs = new ReconnectingWebSocket({
      url: () => buildWsUrl('/ws/control', { clientId }, sessionToken),
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as HubServerEvent;
          if (msg.type === 'session.state') {
            setControlState(msg.state);
            if (msg.state !== 'AGENT_CONTROL') {
              setActionHighlight(null);
            }
          } else if (msg.type === 'action.intent' && msg.highlight) {
            const incoming: LiveActivityHighlight = {
              ...msg.highlight,
              actionId: msg.actionId,
              tier: msg.tier,
              tool: msg.tool,
              summary: msg.summary,
              summaryI18n: msg.summaryI18n,
            };
            setActionHighlight((prev) =>
              prev?.actionId && prev.actionId === incoming.actionId
                ? { ...prev, ...incoming }
                : incoming,
            );
            scheduleHighlightExpiry(msg.highlight.durationMs);
          }
        } catch {
          // Ignore malformed WS payloads
        }
      },
    });

    const activityWs = new ReconnectingWebSocket({
      url: () => buildWsUrl('/ws/activity', {}, sessionToken),
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            actionId?: string;
            userId?: string;
            userDisplayName?: string;
            userColor?: string;
            tier?: LiveActivityHighlight['tier'];
            tool?: string;
            summary?: string;
            summaryI18n?: ActivitySummaryI18n;
            highlight?: LiveActivityHighlight;
          };
          if (msg.type === 'activity.highlight' && msg.highlight && msg.actionId) {
            const incoming: LiveActivityHighlight = {
              ...msg.highlight,
              actionId: msg.actionId,
              userId: msg.userId,
              userDisplayName: msg.userDisplayName,
              userColor: msg.userColor,
              tier: msg.tier,
              tool: msg.tool,
              summary: msg.summary,
              summaryI18n: msg.summaryI18n,
            };
            setActionHighlight((prev) =>
              prev?.actionId && prev.actionId === incoming.actionId
                ? { ...prev, ...incoming }
                : incoming,
            );
            scheduleHighlightExpiry(msg.highlight.durationMs);
          }
        } catch {
          // Ignore malformed WS payloads
        }
      },
    });

    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      controlWs.dispose();
      activityWs.dispose();
    };
  }, [clientId, scheduleHighlightExpiry, sessionToken]);

  return { controlState, actionHighlight };
}

function FusionBrowserSurface({ sessionToken }: { sessionToken: string | null }) {
  const params = useMemo(
    () => new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''),
    [],
  );
  const rawInteractive = params.get('interactive')?.trim().toLowerCase();
  const passiveMode = rawInteractive === '0' || rawInteractive === 'false';
  const clientId = passiveMode
    ? 'mcp-app:fusion-mini'
    : params.get('clientId')?.trim() || 'local-console';

  const { controlState, actionHighlight } = useFusionControlAndActivity(sessionToken, clientId);
  const isAgentControl = controlState === 'AGENT_CONTROL';
  const interactive = !passiveMode && !isAgentControl;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [remoteViewport, setRemoteViewport] = useState<HostBrowserViewportSize>({
    width: 1280,
    height: 800,
    dpr: 2,
  });
  const [browserRunning, setBrowserRunning] = useState(true);
  const [cursor, setCursor] = useState<HostBrowserCursorMessage | null>(null);
  const cursorTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = Math.round(el.clientWidth);
      const h = Math.round(el.clientHeight);
      if (w > 0 && h > 0) {
        setContainerSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    syncSize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (cursorTimerRef.current !== null) {
        window.clearTimeout(cursorTimerRef.current);
      }
    };
  }, []);

  const wsUrl = useMemo(() => {
    const base = buildHostBrowserWsUrl(window.location.protocol, window.location.host, clientId);
    const withMode = passiveMode ? `${base}${base.includes('?') ? '&' : '?'}interactive=0` : base;
    return appendSessionTokenToUrl(withMode, sessionToken);
  }, [clientId, passiveMode, sessionToken]);

  const handleStateChange = useCallback((state: HostBrowserStateMessage) => {
    setBrowserRunning(state.running);
    if (state.viewport && state.viewport.width > 0 && state.viewport.height > 0) {
      setRemoteViewport(state.viewport);
    }
  }, []);

  const handleAgentCursor = useCallback((msg: HostBrowserCursorMessage) => {
    setCursor(msg);
    if (cursorTimerRef.current !== null) {
      window.clearTimeout(cursorTimerRef.current);
    }
    cursorTimerRef.current = window.setTimeout(() => {
      cursorTimerRef.current = null;
      setCursor(null);
    }, 2200);
  }, []);

  const targetsNonBrowserWayland = Boolean(
    actionHighlight?.windowKey && !actionHighlight.windowKey.startsWith('host-browser'),
  );
  const pointerHighlight = resolveHostBrowserPointerHighlight({
    isHostBrowserMode: true,
    browserVisible: browserRunning,
    isAgentControl,
    actionHighlight,
    targetsNonBrowserWayland,
    hostBrowserCursor: cursor,
  });

  const overlayBox =
    containerSize.width > 0 && containerSize.height > 0
      ? computeContainedRect(
          containerSize.width,
          containerSize.height,
          remoteViewport.width || containerSize.width,
          remoteViewport.height || containerSize.height,
        )
      : null;

  return (
    <div
      ref={containerRef}
      data-fusion-surface="browser"
      data-interactive={String(interactive)}
      data-passive={String(passiveMode)}
      style={{
        position: 'fixed',
        inset: 0,
        overflow: 'hidden',
        backgroundColor: 'var(--hi0-surface-canvas)',
      }}
    >
      <Suspense fallback={null}>
        <HostBrowserViewport
          interactive={interactive}
          clientId={clientId}
          wsUrl={wsUrl}
          remoteViewport={remoteViewport}
          reconnectWakeKey={controlState}
          preserveDesktopLayout={passiveMode}
          onStateChange={handleStateChange}
          onAgentCursor={handleAgentCursor}
        />
      </Suspense>
      {pointerHighlight && overlayBox && overlayBox.width > 0 && overlayBox.height > 0 ? (
        <div
          style={{
            position: 'absolute',
            left: `${overlayBox.left}px`,
            top: `${overlayBox.top}px`,
            width: `${overlayBox.width}px`,
            height: `${overlayBox.height}px`,
            pointerEvents: 'none',
            zIndex: 30,
          }}
        >
          <AgentPointerOverlay
            highlight={pointerHighlight}
            win={{
              x: 0,
              y: 0,
              width: remoteViewport.width > 0 ? remoteViewport.width : overlayBox.width,
              height: remoteViewport.height > 0 ? remoteViewport.height : overlayBox.height,
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

function FusionWaylandSurface({ sessionToken }: { sessionToken: string | null }) {
  const { t } = useI18n();
  const params = useMemo(
    () => new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''),
    [],
  );
  const surfaceKey =
    params.get('surfaceKey')?.trim() || params.get('surfaceFilter')?.trim() || '';
  const rawInteractive = params.get('interactive')?.trim().toLowerCase();
  const passiveMode = rawInteractive === '0' || rawInteractive === 'false';
  const clientId = params.get('clientId')?.trim() || (passiveMode ? 'fusion-wayland-mini' : 'fusion-wayland');

  const { controlState, actionHighlight } = useFusionControlAndActivity(sessionToken, clientId);
  const isAgentControl = controlState === 'AGENT_CONTROL';
  const controlStateRef = useRef(controlState);
  controlStateRef.current = controlState;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const wlandRef = useRef<Wland | null>(null);
  const [linkStatus, setLinkStatus] = useState<'connecting' | 'synced' | 'reconnecting'>('connecting');
  const [reconnectTick, setReconnectTick] = useState(0);
  const [pointerBox, setPointerBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
    logicalW: number;
    logicalH: number;
  } | null>(null);

  const fitSingleWaylandWindow = useCallback(
    (wl: Wland, host: HTMLElement) => {
      const wins = wl.view.windows();
      const target: ViewWindow | undefined = wins[0];
      const hostW = Math.max(1, host.clientWidth);
      const hostH = Math.max(1, host.clientHeight);

      if (!passiveMode && controlStateRef.current !== 'AGENT_CONTROL') {
        wl.engine.setBounds(hostW, hostH, hostW, hostH);
      }

      if (!target) {
        setPointerBox(null);
        return;
      }

      const el = target.element;
      el.style.position = 'absolute';
      el.style.margin = '0';

      if (passiveMode || controlStateRef.current === 'AGENT_CONTROL') {
        const naturalW = Math.max(1, el.offsetWidth || hostW);
        const naturalH = Math.max(1, el.offsetHeight || hostH);
        const fit = computeContainedRect(hostW, hostH, naturalW, naturalH);
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.transformOrigin = 'top left';
        el.style.transform = `translate3d(${fit.left}px, ${fit.top}px, 0) scale(${fit.scale})`;
        setPointerBox({
          left: fit.left,
          top: fit.top,
          width: fit.width,
          height: fit.height,
          logicalW: naturalW,
          logicalH: naturalH,
        });
      } else {
        el.style.left = '0px';
        el.style.top = '0px';
        el.style.transform = '';
        el.style.transformOrigin = '';
        wl.engine.setWindowPosition(target.conn, target.surface, 0, 0);
        if (Math.abs((el.offsetWidth || 0) - hostW) > 2 || Math.abs((el.offsetHeight || 0) - hostH) > 2) {
          wl.engine.requestResize(target.conn, target.surface, hostW, hostH);
        }
        setPointerBox({
          left: 0,
          top: 0,
          width: hostW,
          height: hostH,
          logicalW: hostW,
          logicalH: hostH,
        });
      }
    },
    [passiveMode],
  );

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    let instance: Wland | null = null;
    let retryTimer: number | undefined;
    let ro: ResizeObserver | null = null;

    const wsUrl = buildWsUrl(
      '/ws/display',
      {
        clientId,
        ...(surfaceKey ? { surfaceKey } : {}),
      },
      sessionToken,
    );

    const scheduleReconnect = () => {
      if (cancelled || retryTimer !== undefined) return;
      setLinkStatus('reconnecting');
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined;
        if (!cancelled) setReconnectTick((n) => n + 1);
      }, 900);
    };

    void createWland({
      container: el,
      wasm: wasmUrl,
      link: createWsLink(wsUrl),
      webgl: 'auto',
      decorations: 'server',
      manageDisplay: true,
      clipboard: false,
      dnd: true,
      onWindowsChange() {
        if (!cancelled && instance) fitSingleWaylandWindow(instance, el);
      },
      onEvent(ev) {
        if (cancelled) return;
        if (ev.type === 'open') {
          setLinkStatus('connecting');
        } else if (ev.type === 'synced') {
          setLinkStatus('synced');
          if (instance) fitSingleWaylandWindow(instance, el);
        } else if (ev.type === 'commit') {
          if (instance) fitSingleWaylandWindow(instance, el);
        } else if (ev.type === 'close' || ev.type === 'error') {
          scheduleReconnect();
        }
      },
    })
      .then((wl) => {
        if (cancelled) {
          wl.dispose();
          return;
        }
        instance = wl;
        wlandRef.current = wl;
        fitSingleWaylandWindow(wl, el);
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(() => {
            if (!cancelled && instance) fitSingleWaylandWindow(instance, el);
          });
          ro.observe(el);
        }
        void import('wland/keymaps')
          .then(async ({ detectLayout, layoutKeymap }) => {
            if (cancelled) return;
            const detected = await detectLayout();
            if (!cancelled && detected && detected !== 'us' && typeof wl.engine.setKeymap === 'function') {
              wl.engine.setKeymap(layoutKeymap(detected));
            }
          })
          .catch(() => undefined);
      })
      .catch(() => {
        scheduleReconnect();
      });

    const onExplicitPaste = (ev: ClipboardEvent) => {
      if (cancelled || !instance || passiveMode || controlStateRef.current === 'AGENT_CONTROL') return;
      const text = ev.clipboardData?.getData('text/plain');
      if (text) {
        setSelectionText(instance.engine, text);
      }
    };
    el.addEventListener('paste', onExplicitPaste, true);

    return () => {
      cancelled = true;
      el.removeEventListener('paste', onExplicitPaste, true);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      ro?.disconnect();
      wlandRef.current = null;
      instance?.dispose();
    };
  }, [clientId, fitSingleWaylandWindow, passiveMode, reconnectTick, sessionToken, surfaceKey]);

  useEffect(() => {
    const wl = wlandRef.current;
    const el = hostRef.current;
    if (wl && el) {
      fitSingleWaylandWindow(wl, el);
    }
  }, [controlState, fitSingleWaylandWindow]);

  const showPointer = Boolean(isAgentControl && actionHighlight && pointerBox);

  return (
    <div
      data-fusion-surface="wayland"
      data-surface-key={surfaceKey}
      data-link-status={linkStatus}
      style={{
        position: 'fixed',
        inset: 0,
        overflow: 'hidden',
        backgroundColor: 'var(--hi0-surface-canvas)',
      }}
    >
      <div
        ref={hostRef}
        className="hi0-wland-canvas-host"
        role="region"
        aria-label={t('stage.canvasAria')}
        style={{ position: 'absolute', inset: 0 }}
      />
      {showPointer && actionHighlight && pointerBox ? (
        <div
          style={{
            position: 'absolute',
            left: `${pointerBox.left}px`,
            top: `${pointerBox.top}px`,
            width: `${pointerBox.width}px`,
            height: `${pointerBox.height}px`,
            pointerEvents: 'none',
            zIndex: 30,
          }}
        >
          <AgentPointerOverlay
            highlight={actionHighlight}
            win={{ x: 0, y: 0, width: pointerBox.logicalW, height: pointerBox.logicalH }}
          />
        </div>
      ) : null}
    </div>
  );
}

function FusionDeliverableSurface({ sessionToken }: { sessionToken: string | null }) {
  const { t } = useI18n();
  const params = useMemo(
    () => new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''),
    [],
  );
  const initialUrl = useMemo(() => isLoopbackDeliverableUrl(params.get('url')), [params]);
  const outputIdParam = params.get('outputId')?.trim() || '';
  const pathParam = params.get('path')?.trim() || '';

  const [previewUrl, setPreviewUrl] = useState<string | null>(initialUrl);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [hotReloadToast, setHotReloadToast] = useState(false);
  const toastTimerRef = useRef<number | null>(null);
  const lastUpdatedAtRef = useRef<number>(0);

  const deliverables = useSpatialDeliverables();
  const activeCard = useMemo(() => {
    if (!outputIdParam) return null;
    return deliverables.find((item) => item.outputId === outputIdParam) ?? null;
  }, [deliverables, outputIdParam]);

  const triggerHotReloadToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setHotReloadToast(true);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setHotReloadToast(false);
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Subscribe to Desktop SSE (`/api/managed/desktop/events`) for `deliverableUpdated`
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const controller = new AbortController();
    let reconnectTimer: number | null = null;

    const handleDeliverableUpdate = (update: DesktopDeliverableUpdate | null | undefined) => {
      if (!update || !update.updatedAt) return;
      if (update.updatedAt <= lastUpdatedAtRef.current) return;
      const candidateUrl = isLoopbackDeliverableUrl(update.previewUrl);
      const matchesPath =
        !pathParam ||
        normalizeWorkspaceRel(update.relPath || update.path) === normalizeWorkspaceRel(pathParam);
      if (!matchesPath && initialUrl && candidateUrl && candidateUrl !== initialUrl) {
        return;
      }
      if (candidateUrl) {
        lastUpdatedAtRef.current = update.updatedAt;
        setPreviewUrl(candidateUrl);
        setReloadSeq((n) => n + 1);
        triggerHotReloadToast();
      } else if (matchesPath && previewUrl) {
        lastUpdatedAtRef.current = update.updatedAt;
        setReloadSeq((n) => n + 1);
        triggerHotReloadToast();
      }
    };

    const connect = async () => {
      try {
        const sseUrl = appendSessionTokenToUrl(
          appendViewerTokenToUrl('/api/managed/desktop/events'),
          sessionToken,
        );
        const res = await hubFetch(sseUrl, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
          timeoutMs: null,
        });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sepIdx = buffer.indexOf('\n\n');
          while (sepIdx !== -1) {
            const block = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            sepIdx = buffer.indexOf('\n\n');
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const jsonText = line.slice(5).trim();
              if (!jsonText) continue;
              try {
                const payload = JSON.parse(jsonText) as Partial<DesktopEventsPayload>;
                if (payload.type === 'desktop.updated' && payload.deliverableUpdated) {
                  handleDeliverableUpdate(payload.deliverableUpdated);
                }
              } catch {
                // Ignore malformed SSE event
              }
            }
          }
        }
      } catch {
        // Reconnect below
      } finally {
        if (!controller.signal.aborted) {
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            void connect();
          }, 2000);
        }
      }
    };

    void connect();
    return () => {
      controller.abort();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
    };
  }, [initialUrl, pathParam, previewUrl, sessionToken, triggerHotReloadToast]);

  // Subscribe to `/ws/control` for `ui.spatial_deliverable` updates
  useEffect(() => {
    const controlWs = new ReconnectingWebSocket({
      url: () => buildWsUrl('/ws/control', { clientId: 'fusion-deliverable' }, sessionToken),
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.type !== 'ui.spatial_deliverable') return;
          const outputId = typeof msg.outputId === 'string' ? msg.outputId.trim() : '';
          if (outputIdParam && outputId && outputId !== outputIdParam) return;
          const candidateUrl = isLoopbackDeliverableUrl(
            typeof msg.previewUrl === 'string' ? msg.previewUrl : null,
          );
          if (outputId) {
            upsertSpatialDeliverableFromLiveOutput({
              outputId,
              kind: msg.kind === 'image' ? 'image' : msg.kind === 'html' ? 'html' : 'hi0-ui',
              ...(typeof msg.title === 'string' && msg.title.trim() ? { title: msg.title.trim() } : {}),
              ...(msg.status === 'synthesizing' || msg.status === 'streaming' || msg.status === 'completed'
                ? { status: msg.status }
                : {}),
              ...(typeof msg.delta === 'string' ? { delta: msg.delta } : {}),
              ...(typeof msg.text === 'string' ? { text: msg.text } : {}),
              ...(typeof msg.html === 'string' ? { html: msg.html } : {}),
              ...(candidateUrl ? { previewUrl: candidateUrl } : {}),
              ...(typeof msg.savedOutputPath === 'string'
                ? { savedOutputPath: msg.savedOutputPath }
                : {}),
              final: Boolean(msg.final),
              ...(typeof msg.timestamp === 'number' ? { updatedAt: msg.timestamp } : {}),
            });
          }
          if (candidateUrl) {
            setPreviewUrl(candidateUrl);
            setReloadSeq((n) => n + 1);
            triggerHotReloadToast();
          } else if (msg.final) {
            triggerHotReloadToast();
          }
        } catch {
          // Ignore malformed WS message
        }
      },
    });
    return () => controlWs.dispose();
  }, [outputIdParam, sessionToken, triggerHotReloadToast]);

  const cardPreviewUrl = isLoopbackDeliverableUrl(activeCard?.previewUrl);
  const effectiveIframeUrl = previewUrl ?? cardPreviewUrl;

  return (
    <div
      data-fusion-surface="deliverable"
      style={{
        position: 'fixed',
        inset: 0,
        overflow: 'hidden',
        backgroundColor: 'var(--hi0-surface-canvas)',
      }}
    >
      {effectiveIframeUrl ? (
        <iframe
          key={`${effectiveIframeUrl}#${reloadSeq}`}
          src={effectiveIframeUrl}
          title={activeCard?.title || pathParam || 'Hi0 Deliverable'}
          allow="pointer-lock; fullscreen; autoplay"
          style={{
            width: '100%',
            height: '100%',
            border: 0,
            display: 'block',
            backgroundColor: 'var(--hi0-surface-canvas)',
          }}
        />
      ) : activeCard?.document ? (
        <div
          style={{
            width: '100%',
            height: '100%',
            overflow: 'auto',
            padding: '20px',
            boxSizing: 'border-box',
          }}
        >
          <IntelligentUiActionProvider
            handlers={{
              onOpenOutputs: () => getFusionNative()?.openOutput?.(''),
              onOpenUrl: (u) => {
                const safe = isLoopbackDeliverableUrl(u);
                if (safe) {
                  setPreviewUrl(safe);
                }
              },
            }}
          >
            <IntelligentUiRenderer
              document={activeCard.document}
              scopeKey={activeCard.scopeKey}
              surface="canvas"
              streaming={!activeCard.final}
            />
          </IntelligentUiActionProvider>
        </div>
      ) : (
        <div
          style={{
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <EmptyState title={t('outputs.empty.declared')} />
        </div>
      )}

      {hotReloadToast ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            top: '10px',
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 40,
            pointerEvents: 'none',
          }}
        >
          <Badge size="sm" tone="info">
            Hi0 已热更新
          </Badge>
        </div>
      ) : null}
    </div>
  );
}

function FusionVoiceSurface() {
  const params = useMemo(
    () => new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''),
    [],
  );
  const initialSessionId = params.get('sessionId')?.trim() || null;
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId);

  useEffect(() => {
    if (initialSessionId) return;
    let cancelled = false;
    void hubFetch('/api/managed/sessions')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { activeSessionId?: string; sessions?: Array<{ id?: string }> } | null) => {
        if (cancelled || !data) return;
        const resolved = data.activeSessionId || data.sessions?.[0]?.id || null;
        if (resolved) setSessionId(resolved);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [initialSessionId]);

  const liveVoice = useLiveDuplexVoice({
    sessionId,
    configured: true,
  });

  const bridgeRef = useRef<Hi0VoiceBridgeApi>({
    start: (overrideModel) => liveVoice.start(overrideModel),
    stop: () => liveVoice.stop(),
    setListeningMode: (mode, reason) => liveVoice.setListeningMode(mode, reason),
    sendText: (text, opts) => liveVoice.sendTextTurn(text, opts),
  });
  bridgeRef.current = {
    start: (overrideModel) => liveVoice.start(overrideModel),
    stop: () => liveVoice.stop(),
    setListeningMode: (mode, reason) => liveVoice.setListeningMode(mode, reason),
    sendText: (text, opts) => liveVoice.sendTextTurn(text, opts),
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const bridge: Hi0VoiceBridgeApi = {
      start: (overrideModel) => bridgeRef.current.start(overrideModel),
      stop: () => bridgeRef.current.stop(),
      setListeningMode: (mode, reason) => bridgeRef.current.setListeningMode(mode, reason),
      sendText: (text, opts) => bridgeRef.current.sendText(text, opts),
    };
    (window as unknown as { __hi0VoiceBridge?: Hi0VoiceBridgeApi }).__hi0VoiceBridge = bridge;
    postNativeVoiceEvent({ type: 'ready' });
    return () => {
      const win = window as unknown as { __hi0VoiceBridge?: Hi0VoiceBridgeApi };
      if (win.__hi0VoiceBridge === bridge) {
        delete win.__hi0VoiceBridge;
      }
    };
  }, []);

  useEffect(() => {
    postNativeVoiceEvent({
      type: 'state',
      status: liveVoice.status,
      active: liveVoice.active,
      listeningMode: liveVoice.listeningMode,
      voiceLevel: liveVoice.voiceLevel,
      caption: liveVoice.caption,
      captionText: liveVoice.caption?.text ?? '',
      userCaption: liveVoice.userCaption,
      userCaptionText: liveVoice.userCaption?.text ?? '',
      assistantCaption: liveVoice.assistantCaption,
      assistantCaptionText: liveVoice.assistantCaption?.text ?? '',
      error: liveVoice.error,
      errorCode: liveVoice.errorCode,
    });
  }, [
    liveVoice.active,
    liveVoice.assistantCaption,
    liveVoice.caption,
    liveVoice.error,
    liveVoice.errorCode,
    liveVoice.listeningMode,
    liveVoice.status,
    liveVoice.userCaption,
    liveVoice.voiceLevel,
  ]);

  const statusTone =
    liveVoice.status === 'error'
      ? 'danger'
      : liveVoice.status === 'speaking' || liveVoice.status === 'listening'
        ? 'success'
        : liveVoice.status === 'connecting'
          ? 'info'
          : 'neutral';

  return (
    <div
      data-fusion-surface="voice"
      data-status={liveVoice.status}
      data-listening-mode={liveVoice.listeningMode}
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'transparent',
        color: 'var(--hi0-ink-primary)',
        padding: '12px',
        boxSizing: 'border-box',
      }}
    >
      <Badge size="sm" tone={statusTone}>
        {`${liveVoice.status} · ${liveVoice.listeningMode}`}
      </Badge>
    </div>
  );
}

interface WallpaperApiResponse {
  ok: boolean;
  hasCustom: boolean;
  url: string | null;
  state?: unknown;
  theme?: 'light' | 'dark' | null;
}

function useFusionSettingsSurface(
  themePreference: ThemePreference,
  setThemePreference: (next: ThemePreference) => void,
) {
  const params = useMemo(
    () => new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''),
    [],
  );
  const requestedRoute = useMemo(
    () => parseRequestedSettingsRoute(params.get('route')),
    [params],
  );

  const [workspaceDir, setWorkspaceDir] = useState('');
  const [egressMode, setEgressMode] = useState<NetworkEgressMode>('all');
  const [customWallpaperUrl, setCustomWallpaperUrl] = useState<string | null>(null);
  const [uploadingWallpaper, setUploadingWallpaper] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [resetting, setResetting] = useState(false);

  const refreshAll = useCallback(async () => {
    const [statusRes, wallpaperRes, spaceRes] = await Promise.all([
      hubFetch('/api/status', { cache: 'no-store' }).catch(() => null),
      hubFetch('/api/wallpaper', { cache: 'no-store' }).catch(() => null),
      hubFetch('/api/space', { cache: 'no-store' }).catch(() => null),
    ]);

    if (statusRes?.ok) {
      const statusData = (await statusRes.json().catch(() => null)) as HubStatusPayload | null;
      if (statusData) {
        const nextEgress = statusData.egressMode ?? statusData.vm?.egressMode;
        if (nextEgress === 'all' || nextEgress === 'allowlist' || nextEgress === 'none') {
          setEgressMode(nextEgress);
        }
        if (statusData.vm?.workspaceDir) {
          setWorkspaceDir(statusData.vm.workspaceDir);
        }
      }
    }

    if (wallpaperRes?.ok) {
      const wpData = (await wallpaperRes.json().catch(() => null)) as WallpaperApiResponse | null;
      if (wpData?.ok) {
        if (wpData.theme === 'light' || wpData.theme === 'dark') {
          syncWallpaperTheme(wpData.theme);
        }
        const resolvedUrl = wpData.url ? appendViewerTokenToUrl(wpData.url) : wpData.url;
        setCustomWallpaperUrl(resolvedUrl);
        syncCustomWallpaper(wpData.hasCustom ? resolvedUrl : null);
        syncServerWallpaperState(wpData.state ?? null);
      }
    }

    if (spaceRes?.ok) {
      const spaceData = (await spaceRes.json().catch(() => null)) as SpaceStatusResponse | null;
      if (spaceData?.ok && spaceData.spaceDir) {
        setWorkspaceDir(spaceData.spaceDir);
        setHubWorkspaceDir(spaceData.spaceDir);
      }
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const onUploadWallpaper = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setUploadingWallpaper(true);
    try {
      const res = await hubFetch('/api/wallpaper', {
        method: 'POST',
        headers: { 'Content-Type': detectImageMime(file) },
        body: file,
      });
      const body = (await res.json().catch(() => ({ ok: false }))) as WallpaperApiResponse;
      if (res.ok && body.ok && body.url) {
        const resolvedUrl = appendViewerTokenToUrl(body.url);
        setCustomWallpaperUrl(resolvedUrl);
        syncCustomWallpaper(resolvedUrl);
        void selectWallpaper({ kind: 'custom' });
      }
    } finally {
      setUploadingWallpaper(false);
    }
  }, []);

  const onRemoveCustomWallpaper = useCallback(async () => {
    const prev = customWallpaperUrl;
    setCustomWallpaperUrl(null);
    syncCustomWallpaper(null);
    try {
      const res = await hubFetch('/api/wallpaper', { method: 'DELETE' });
      const data = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (!res.ok || data?.ok === false) {
        setCustomWallpaperUrl(prev);
        syncCustomWallpaper(prev);
      }
    } catch {
      setCustomWallpaperUrl(prev);
      syncCustomWallpaper(prev);
    }
  }, [customWallpaperUrl]);

  const onRestartVm = useCallback(async () => {
    setRestarting(true);
    try {
      await hubFetch('/api/session/restart', { method: 'POST' });
      await refreshAll();
    } finally {
      setRestarting(false);
    }
  }, [refreshAll]);

  const onResetVm = useCallback(async () => {
    setResetting(true);
    try {
      await hubFetch('/api/session/reset', { method: 'POST' });
      await refreshAll();
    } finally {
      setResetting(false);
    }
  }, [refreshAll]);

  const onChangeSpaceDir = useCallback(async () => {
    const picker = getFusionNative()?.pickFolder;
    if (typeof picker !== 'function') return;
    try {
      const picked = await picker();
      if (!picked) return;
      const res = await selectSpaceDir(picked.trim());
      if (res.ok && res.spaceDir) {
        setWorkspaceDir(res.spaceDir);
        setHubWorkspaceDir(res.spaceDir);
        await refreshAll();
      }
    } catch {
      // Ignore picker cancellation
    }
  }, [refreshAll]);

  return {
    requestedRoute,
    themePreference,
    setThemePreference,
    customWallpaperUrl,
    uploadingWallpaper,
    onUploadWallpaper,
    onRemoveCustomWallpaper,
    restarting,
    onRestartVm,
    resetting,
    onResetVm,
    workspaceDir,
    egressMode,
    onOpenSpaceFinder: () => void openInFinder(),
    onChangeSpaceDir: () => void onChangeSpaceDir(),
    onAgentChanged: () => void refreshAll(),
  };
}

function FusionSettingsSurface({
  theme,
  themePreference,
  setThemePreference,
}: {
  theme: 'light' | 'dark';
  themePreference: ThemePreference;
  setThemePreference: (next: ThemePreference) => void;
}) {
  const s = useFusionSettingsSurface(themePreference, setThemePreference);

  return (
    <div
      data-fusion-surface="settings"
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'var(--hi0-surface-canvas)',
      }}
    >
      <Suspense fallback={null}>
        <SettingsModal
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              getFusionNative()?.closeWindow?.();
            }
          }}
          requestedRoute={s.requestedRoute}
          theme={theme}
          themePreference={s.themePreference}
          onThemeChange={(next) => s.setThemePreference(next)}
          onThemePreferenceChange={(next) => s.setThemePreference(next)}
          customWallpaperUrl={s.customWallpaperUrl}
          uploadingWallpaper={s.uploadingWallpaper}
          onUploadWallpaper={(file) => void s.onUploadWallpaper(file)}
          onRemoveCustomWallpaper={() => void s.onRemoveCustomWallpaper()}
          restarting={s.restarting}
          onRestartVm={() => void s.onRestartVm()}
          resetting={s.resetting}
          onResetVm={() => void s.onResetVm()}
          workspaceDir={s.workspaceDir}
          egressMode={s.egressMode}
          onAgentChanged={s.onAgentChanged}
          onOpenSpaceFinder={s.onOpenSpaceFinder}
          onChangeSpaceDir={s.onChangeSpaceDir}
        />
      </Suspense>
    </div>
  );
}

function useFusionOutputsSurface(sessionToken: string | null) {
  const [outputs, setOutputs] = useState<LiveWorkspaceOutput[]>([]);

  useEffect(() => {
    let cancelled = false;
    void hubFetch('/api/outputs', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; outputs?: LiveWorkspaceOutput[] } | null) => {
        if (cancelled || !data?.ok || !Array.isArray(data.outputs)) return;
        setOutputs(data.outputs);
      })
      .catch(() => undefined);

    const activityWs = new ReconnectingWebSocket({
      url: () => buildWsUrl('/ws/activity', {}, sessionToken),
      onMessage: (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            recentOutputs?: LiveWorkspaceOutput[];
          };
          if (
            (msg.type === 'activity.snapshot' || msg.type === 'activity.done') &&
            Array.isArray(msg.recentOutputs)
          ) {
            setOutputs(msg.recentOutputs);
          }
        } catch {
          // Ignore malformed WS payloads
        }
      },
    });

    return () => {
      cancelled = true;
      activityWs.dispose();
    };
  }, [sessionToken]);

  const handleOpenOutput = useCallback((path: string) => {
    const cleanPath = normalizeWorkspaceRel(path);
    if (!cleanPath) return;
    const nativeOpen = getFusionNative()?.openOutput;
    if (typeof nativeOpen === 'function') {
      nativeOpen(cleanPath);
      return;
    }
    const fileUrl = appendViewerTokenToUrl(
      `${window.location.origin}/api/space/file?path=${encodeURIComponent(cleanPath)}`,
    );
    window.location.assign(
      `/?surface=deliverable&path=${encodeURIComponent(cleanPath)}&url=${encodeURIComponent(fileUrl)}`,
    );
  }, []);

  return { outputs, handleOpenOutput };
}

function FusionOutputsSurface({ sessionToken }: { sessionToken: string | null }) {
  const { outputs, handleOpenOutput } = useFusionOutputsSurface(sessionToken);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        getFusionNative()?.closeWindow?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div
      data-fusion-surface="outputs"
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--hi0-surface-canvas)',
        overflow: 'hidden',
      }}
    >
      <Suspense fallback={null}>
        <OutputsGalleryView
          outputs={outputs}
          onOpenOutput={(path) => handleOpenOutput(path)}
        />
      </Suspense>
    </div>
  );
}

function postNativeOrbOverlayEvent(payload: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  try {
    const webkit = (
      window as unknown as {
        webkit?: { messageHandlers?: { hi0OrbBridge?: WebKitVoiceMessageHandler } };
      }
    ).webkit;
    webkit?.messageHandlers?.hi0OrbBridge?.postMessage(payload);
  } catch {
    // Ignore when running outside WKWebView
  }
}

interface Hi0OrbOverlayApi {
  toggleVoice: () => void;
  startVoice: () => void;
  stopVoice: () => void;
  setListeningMode: (mode: VoiceListeningMode, reason?: string) => void;
  openInput: () => void;
  closeInput: () => void;
  setVisible: (visible: boolean) => void;
  setAnchor: (anchor: SpiritOrbAnchor) => void;
  pushPointer: (x: number, y: number) => void;
  reportHitRectsNow: () => void;
}

const ORB_OVERLAY_INTERACTIVE_SELECTOR = [
  '.hi0-spirit-shell',
  '.hi0-spirit-orb-btn',
  '.hi0-spirit-orb-kbd-trigger',
  '.hi0-spirit-orb-settings-trigger',
  '.hi0-spirit-dock__overhead',
  '.hi0-spirit-dock__orb-question',
  '.hi0-spirit-dock__voice-alert',
  '.hi0-spirit-dock__hover-tip',
  '.hi0-spirit-drop-banner',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(',');

/**
 * Native Fusion Transparent Desktop Orb Overlay (`/?surface=orb`).
 *
 * Mounts the real, tuned `SpiritOrbDock` + `ZeroSpiritOrb` + `LiveSubtitleOverlay`
 * + `LiveVoiceAmbientOverlay` directly on a 100% transparent click-through macOS panel
 * — zero fake wallpaper, zero fake Dock, zero duplicated SwiftUI orb shell.
 */
function FusionOrbSurface({
  theme,
  sessionToken,
}: {
  theme: 'light' | 'dark';
  sessionToken: string | null;
}) {
  const managedAgent = useManagedAgent(true);
  const desktopCustom = useDesktopCustomization(true);
  const dockRef = useRef<SpiritOrbDockHandle | null>(null);
  const [orbVisible, setOrbVisible] = useState(true);
  const [sseL1Tasks, setSseL1Tasks] = useState<readonly ZeroOrbL1Task[]>([]);
  const [sseL3Override, setSseL3Override] = useState<ZeroOrbL3Override>('none');
  const [sseVoiceMode, setSseVoiceMode] = useState<VoiceListeningMode>('normal');
  const [ssePendingDecisions, setSsePendingDecisions] = useState(0);

  // Enforce 100% transparent canvas behind the floating Spirit Orb & subtitles.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';
    const rootEl = document.getElementById('root');
    const prevRootBg = rootEl?.style.background ?? '';
    if (rootEl) {
      rootEl.style.background = 'transparent';
    }
    return () => {
      document.documentElement.style.background = prevHtmlBg;
      document.body.style.background = prevBodyBg;
      document.body.style.overflow = prevBodyOverflow;
      if (rootEl) rootEl.style.background = prevRootBg;
    };
  }, []);

  // Optional initial anchor override from URL (?anchor=bottom-right) only when user has no persisted rail yet.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const hasSaved = Boolean(
        localStorage.getItem('hi0.spiritOrb.rail') || localStorage.getItem('hi0.spiritOrb.anchor'),
      );
      if (hasSaved) return;
      const requested = new URLSearchParams(window.location.search).get('anchor')?.trim() as
        | SpiritOrbAnchor
        | undefined;
      if (
        requested === 'bottom-right' ||
        requested === 'bottom-left' ||
        requested === 'top-right' ||
        requested === 'top-left' ||
        requested === 'bottom-center' ||
        requested === 'top-center'
      ) {
        dockRef.current?.setAnchor?.(requested);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  // Subscribe to Hub Desktop SSE for L1 3-task ring colors, L3 attention overrides, and voice listening mode.
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const rawUrl = appendSessionTokenToUrl(
      appendViewerTokenToUrl('/api/managed/desktop/events'),
      sessionToken,
    );
    const es = new EventSource(rawUrl);
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data) as DesktopEventsPayload;
        if (Array.isArray(payload.tasks)) {
          const active = payload.tasks
            .filter(
              (t) =>
                t.status === 'running' ||
                t.status === 'waiting_human' ||
                t.status === 'waiting_question',
            )
            .slice(0, 3)
            .map((t) => ({
              id: t.id,
              slot: t.slot,
              colorHex: t.colorHex,
            }));
          setSseL1Tasks(active);
        }
        if (payload.attention) {
          const hasNeeds =
            payload.attention.kind === 'needs_you' ||
            payload.attention.pendingItems.some((item) => item.kind === 'needs_you');
          const hasErr =
            payload.attention.kind === 'error' ||
            payload.attention.pendingItems.some((item) => item.kind === 'error');
          setSseL3Override(hasNeeds ? 'needs_you' : hasErr ? 'error' : 'none');
          setSsePendingDecisions(payload.attention.pendingItems.length);
        } else {
          setSseL3Override('none');
          setSsePendingDecisions(0);
        }
        if (payload.voice?.mode) {
          setSseVoiceMode(payload.voice.mode);
        }
      } catch {
        // Ignore malformed SSE chunks
      }
    };
    return () => {
      es.close();
    };
  }, [sessionToken]);

  // Report live interactive DOM bounding rects so macOS click-through stays exact.
  const reportHitRects = useCallback(() => {
    if (typeof document === 'undefined') return;
    const nodes = document.querySelectorAll(ORB_OVERLAY_INTERACTIVE_SELECTOR);
    const rects: Array<{ x: number; y: number; width: number; height: number }> = [];
    for (const node of nodes) {
      if (!(node instanceof HTMLElement)) continue;
      const cs = window.getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') {
        continue;
      }
      if (Number.parseFloat(cs.opacity || '1') <= 0.02) continue;
      const r = node.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      // Give the floating orb a generous cushion so orbiting hover satellites remain seamlessly reachable.
      const pad = node.classList.contains('hi0-spirit-orb-btn') ? 34 : 6;
      rects.push({
        x: Math.max(0, Math.floor(r.left - pad)),
        y: Math.max(0, Math.floor(r.top - pad)),
        width: Math.ceil(r.width + pad * 2),
        height: Math.ceil(r.height + pad * 2),
      });
    }
    postNativeOrbOverlayEvent({ type: 'hitRects', rects });
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    let rafId: number | null = null;
    const scheduleReport = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        reportHitRects();
      });
    };

    const mo = new MutationObserver(scheduleReport);
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'data-stage', 'data-visible', 'data-dragging'],
    });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleReport) : null;
    ro?.observe(document.body);
    window.addEventListener('resize', scheduleReport, { passive: true });
    document.addEventListener('transitionend', scheduleReport, { passive: true });

    const onFocusIn = (ev: FocusEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        postNativeOrbOverlayEvent({ type: 'focusInput', active: true });
      }
    };
    const onFocusOut = () => {
      window.setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        const stillInput = Boolean(
          active &&
            (active.tagName === 'INPUT' ||
              active.tagName === 'TEXTAREA' ||
              active.isContentEditable),
        );
        if (!stillInput) {
          postNativeOrbOverlayEvent({ type: 'focusInput', active: false });
        }
      }, 40);
    };
    const onPointerDown = (ev: PointerEvent) => {
      if (ev.button === 0) {
        postNativeOrbOverlayEvent({ type: 'pointerActive', active: true });
      }
    };
    const onPointerDone = () => {
      postNativeOrbOverlayEvent({ type: 'pointerActive', active: false });
      scheduleReport();
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerDone, true);
    window.addEventListener('pointercancel', onPointerDone, true);

    const interval = window.setInterval(reportHitRects, 220);
    scheduleReport();

    const api: Hi0OrbOverlayApi = {
      toggleVoice: () => dockRef.current?.toggleVoice?.(),
      startVoice: () => dockRef.current?.startVoice?.(),
      stopVoice: () => dockRef.current?.stopVoice?.(),
      setListeningMode: (mode, reason) => dockRef.current?.setListeningMode?.(mode, reason),
      openInput: () => {
        dockRef.current?.setStage?.('capsule');
        scheduleReport();
      },
      closeInput: () => {
        dockRef.current?.setStage?.('orb');
        scheduleReport();
      },
      setVisible: (v) => {
        setOrbVisible(v);
        scheduleReport();
      },
      setAnchor: (anchor) => {
        dockRef.current?.setAnchor?.(anchor);
        scheduleReport();
      },
      pushPointer: (x, y) => {
        window.dispatchEvent(
          new PointerEvent('pointermove', {
            clientX: x,
            clientY: y,
            pointerType: 'mouse',
            bubbles: false,
          }),
        );
      },
      reportHitRectsNow: () => reportHitRects(),
    };
    (window as unknown as { __hi0OrbOverlay?: Hi0OrbOverlayApi }).__hi0OrbOverlay = api;
    postNativeOrbOverlayEvent({ type: 'ready' });

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      mo.disconnect();
      ro?.disconnect();
      window.removeEventListener('resize', scheduleReport);
      document.removeEventListener('transitionend', scheduleReport);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerDone, true);
      window.removeEventListener('pointercancel', onPointerDone, true);
      window.clearInterval(interval);
      const win = window as unknown as { __hi0OrbOverlay?: Hi0OrbOverlayApi };
      if (win.__hi0OrbOverlay === api) {
        delete win.__hi0OrbOverlay;
      }
    };
  }, [reportHitRects]);

  return (
    <div
      data-fusion-surface="orb"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'transparent',
        pointerEvents: 'none',
        overflow: 'hidden',
      }}
    >
      <style>{`html, body, #root { background: transparent !important; overflow: hidden !important; }`}</style>
      <SpiritOrbDock
        visible={orbVisible}
        configured={managedAgent.configured}
        dockHandleRef={dockRef}
        wallpaperTone={theme}
        backdropOccluded={true}
        orbStyle={desktopCustom.orbStyle}
        l1Tasks={sseL1Tasks}
        l3Override={sseL3Override}
        voiceListeningMode={sseVoiceMode}
        session={managedAgent.stageSession}
        streaming={managedAgent.stageStreaming}
        heartbeat={managedAgent.stageHeartbeat}
        sidecarStream={managedAgent.stageSidecar}
        lastError={managedAgent.lastError}
        pendingDecisionsCount={ssePendingDecisions}
        onLiveVoiceActiveChange={(active) =>
          postNativeOrbOverlayEvent({ type: 'voiceActive', active })
        }
        onDismissSidecar={(queryId) => managedAgent.dismissSidecar(queryId)}
        onSendPrompt={(text, mode, opts) => managedAgent.sendPrompt(text, mode, opts)}
        onCancel={() => managedAgent.cancel()}
        onAnswerQuestion={(requestId, answers, action) =>
          managedAgent.answerQuestion(requestId, answers, action)
        }
        onCreateNewSession={() => managedAgent.createNewSession()}
        onOpenFullActivitySession={() =>
          postNativeOrbOverlayEvent({ type: 'openSurface', surface: 'outputs' })
        }
        onOpenAgentSettings={() =>
          postNativeOrbOverlayEvent({ type: 'openSurface', surface: 'settings', route: 'agent' })
        }
        onOpenSystemSettings={() =>
          postNativeOrbOverlayEvent({ type: 'openSurface', surface: 'settings' })
        }
      />
    </div>
  );
}

export function FusionSurfaceView({ surface }: { surface: FusionSurfaceId }) {
  const sessionToken = useFusionSessionAuth();
  const { theme, themePreference, setThemePreference } = useFusionThemeAndLocale(surface);

  switch (surface) {
    case 'browser':
      return <FusionBrowserSurface sessionToken={sessionToken} />;
    case 'wayland':
      return <FusionWaylandSurface sessionToken={sessionToken} />;
    case 'deliverable':
      return <FusionDeliverableSurface sessionToken={sessionToken} />;
    case 'voice':
      return <FusionVoiceSurface />;
    case 'orb':
      return <FusionOrbSurface theme={theme} sessionToken={sessionToken} />;
    case 'settings':
      return (
        <FusionSettingsSurface
          theme={theme}
          themePreference={themePreference}
          setThemePreference={setThemePreference}
        />
      );
    case 'outputs':
      return <FusionOutputsSurface sessionToken={sessionToken} />;
  }
}
