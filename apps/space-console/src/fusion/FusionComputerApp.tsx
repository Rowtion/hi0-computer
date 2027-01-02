import './fusion-shell.css';
import './desktop/desktop-shell.css';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { WindowEntry } from 'wland/client';
import { findMatchingWindows, resolveWindowAppBadge } from '../app-catalog';
import { WallpaperCredit, WallpaperLayer } from '../components/WallpaperLayer';
import { applyHostSuggestedLocale, useI18n } from '../i18n';
import { appendViewerTokenToUrl, hubFetch, updateMcpViewerToken } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { syncCustomWallpaper, syncServerWallpaperState } from '../wallpapers';
import { DesktopFloatingDock } from './desktop/DesktopFloatingDock';
import { DesktopLauncherOverlay } from './desktop/DesktopLauncherOverlay';
import { DesktopTopBar, type DesktopControlMode } from './desktop/DesktopTopBar';
import {
  DesktopWidgetSandbox,
  type DesktopWidgetAction,
  type DesktopWidgetSdk,
} from './desktop/DesktopWidgetSandbox';
import { useDesktopShellState } from './desktop/useDesktopShellState';
import { useFusionControlEvents } from './useFusionControlEvents';

const LazyWlandStage = lazy(() =>
  import('../WlandStage').then((m) => ({ default: m.WlandStage })),
);

const COMPUTER_CLIENT_ID = 'fusion-computer-window';
const DEFAULT_STAGE_INSETS = { top: 40, bottom: 62 } as const;

interface HubWallpaperResponse {
  ok?: boolean;
  hasCustom?: boolean;
  url?: string | null;
  state?: unknown;
}

function shallowEqualWindows(a: readonly WindowEntry[], b: readonly WindowEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.key !== y.key ||
      x.appId !== y.appId ||
      x.title !== y.title ||
      x.focused !== y.focused ||
      x.minimized !== y.minimized ||
      x.maximized !== y.maximized ||
      x.fullscreen !== y.fullscreen
    ) {
      return false;
    }
  }
  return true;
}

function formatLocalClock(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function detectMacNativeWindow(): boolean {
  if (typeof window === 'undefined') return false;
  const native = window.hi0Native;
  if (!native?.fusion) return false;
  return (native.platform ?? 'macos') === 'macos';
}

function detectMcpEmbedMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.location.pathname === '/embed-desktop') return true;
    return new URLSearchParams(window.location.search).get('mcp') === '1';
  } catch {
    return false;
  }
}

/**
 * Pure 16:10 "Zero's Computer" 5-layer Web Layer-Shell (`/?fusion=computer`, `/`, and `/embed-desktop`):
 * - Layer 0 Background: Curated open-source Unsplash/Picsum wallpaper engine (`WallpaperLayer` + `WallpaperCredit`)
 * - Layer 1 Bottom: Sandboxed Sucrase-compiled TSX desktop widgets (`vantage-clock.tsx`)
 * - Layer 2 Windows: Unique real `WlandStage` (`wland.wasm`, compact `stageInsets`, real container `Thunar` & `HostBrowser`)
 * - Layer 3 Top: 28px floating slim status bar (native drag strip + live audio mute) + centered 34px icon-only floating Dock
 * - Layer 4 Overlay: Bottom-left narrow 2-column application launcher
 */
export function FusionComputerApp() {
  const { t, locale } = useI18n();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const control = useFusionControlEvents({ clientId: COMPUTER_CLIENT_ID });
  const desktop = useDesktopShellState(control.desktopRevision);

  const [windows, setWindows] = useState<readonly WindowEntry[]>([]);
  const [clockText, setClockText] = useState<string>(() => formatLocalClock());
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [audioMuted, setAudioMuted] = useState(false);
  const audioToggleRef = useRef<(() => void) | null>(null);
  const hostBrowserOpenRef = useRef<((url?: string) => Promise<boolean>) | null>(null);
  const isMacNativeWindow = useMemo(() => detectMacNativeWindow(), []);
  const mcpEmbedMode = useMemo(() => detectMcpEmbedMode(), []);

  const isExplicitHumanControl =
    control.controlState === 'AWAITING_HUMAN' ||
    control.controlState === 'PAUSED' ||
    (control.controlState === 'HUMAN_TAKEOVER' &&
      (control.controlLocked || Boolean(control.takeoverReason)));
  const isAgentControl =
    control.controlState === 'AGENT_CONTROL' &&
    (control.connected || Boolean(control.agentActivity));
  const controlMode: DesktopControlMode = isExplicitHumanControl
    ? 'human'
    : isAgentControl
      ? 'agent'
      : 'idle';
  const aiActive = control.controlState === 'AGENT_CONTROL' && Boolean(control.agentActivity);

  const desktopState = desktop.state;
  const iconRevision = desktopState?.iconRevision ?? 1;
  const stageInsets = desktopState?.layout.stageInsets ?? DEFAULT_STAGE_INSETS;

  const focusedWindowTitle = useMemo<string | null>(() => {
    const active = windows.find((w) => w.focused && !w.minimized);
    if (!active) return null;
    const raw = active.title.trim();
    if (raw) return raw;
    return resolveWindowAppBadge(active.appId, hubStatus.apps, active.title, locale).label;
  }, [hubStatus.apps, locale, windows]);

  useEffect(() => {
    if (!mcpEmbedMode) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const queryLocale = params.get('locale');
      if (queryLocale) applyHostSuggestedLocale(queryLocale);
      if (params.has('token')) {
        params.delete('token');
        const nextSearch = params.toString();
        window.history.replaceState(
          null,
          '',
          `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`,
        );
      }
    } catch {
      // Ignore invalid query string
    }
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'hi0-mcp-console-ready' }, '*');
      }
    } catch {
      // Ignore cross-origin postMessage failures
    }
    const onHostMessage = (ev: MessageEvent) => {
      if (ev.source !== window.parent) return;
      const msg = ev.data as { type?: unknown; locale?: unknown; viewerToken?: unknown } | null;
      if (!msg || typeof msg !== 'object' || msg.type !== 'hi0-mcp-host-context') return;
      if (typeof msg.locale === 'string' && msg.locale.trim()) {
        applyHostSuggestedLocale(msg.locale.trim());
      }
      if (typeof msg.viewerToken === 'string' && msg.viewerToken.trim()) {
        updateMcpViewerToken(msg.viewerToken.trim());
      }
    };
    window.addEventListener('message', onHostMessage);
    return () => window.removeEventListener('message', onHostMessage);
  }, [mcpEmbedMode]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await hubFetch('/api/wallpaper');
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as HubWallpaperResponse;
        if (!data?.ok || cancelled) return;
        const resolvedUrl = data.url ? appendViewerTokenToUrl(data.url) : null;
        syncCustomWallpaper(data.hasCustom ? resolvedUrl : null);
        syncServerWallpaperState(data.state ?? null);
      } catch {
        // WallpaperLayer falls back cleanly to cached photos or solid dark/light preset
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const title = t('fusion.computer.title');
    document.title = title;
    window.hi0Native?.fusion?.updateWindowState({
      windowId: 'computer',
      title,
      activeAiControl: aiActive,
    });
  }, [aiActive, t]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setClockText(formatLocalClock());
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const handleWindowsChange = useCallback((next: WindowEntry[]) => {
    setWindows((prev) => (shallowEqualWindows(prev, next) ? prev : [...next]));
  }, []);

  const handleDesktopAudioChange = useCallback(
    (audio: { muted: boolean; toggleMute: () => void } | null) => {
      audioToggleRef.current = audio?.toggleMute ?? null;
      if (audio) setAudioMuted(audio.muted);
    },
    [],
  );

  const handleToggleAudioMute = useCallback(() => {
    if (audioToggleRef.current) {
      audioToggleRef.current();
      return;
    }
    setAudioMuted((prev) => !prev);
  }, []);

  const handleHostBrowserOpenReady = useCallback(
    (openFn: ((url?: string) => Promise<boolean>) | null) => {
      hostBrowserOpenRef.current = openFn;
    },
    [],
  );

  const handleTakeover = useCallback(async () => {
    await hubMutate('/api/control/takeover', {
      method: 'POST',
      json: { clientId: COMPUTER_CLIENT_ID, locked: true },
    });
  }, []);

  const handleHandback = useCallback(async () => {
    if (control.controlState === 'PAUSED') {
      await hubMutate('/api/control/resume', { method: 'POST' });
      return;
    }
    await hubMutate('/api/control/handback', {
      method: 'POST',
      json: { clientId: COMPUTER_CLIENT_ID },
    });
  }, [control.controlState]);

  const handleLaunchOrFocusApp = useCallback(
    async (rawAppId: string) => {
      const appId = rawAppId.trim().toLowerCase() === 'files' ? 'thunar' : rawAppId.trim();
      if (!appId) return;
      const existing = findMatchingWindows(windows, appId);
      if (existing.length > 0) {
        const target = existing.find((w) => !w.minimized) ?? existing[0];
        target.setVisible(true);
        if (target.minimized) target.restore();
        target.raise();
        return;
      }
      await hubMutate('/api/apps/launch', {
        method: 'POST',
        json: { appId, app: appId },
      });
    },
    [windows],
  );

  const handleWindowClick = useCallback((win: WindowEntry) => {
    if (win.minimized) {
      win.setVisible(true);
      win.restore();
      win.raise();
      return;
    }
    if (win.focused) {
      win.minimize();
      return;
    }
    win.setVisible(true);
    win.raise();
  }, []);

  const handleCollapseWindow = useCallback(() => {
    if (window.hi0Native?.fusion?.closeOrHideWindow) {
      window.hi0Native.fusion.closeOrHideWindow('computer');
      return;
    }
    window.hi0Native?.closeWindow?.();
  }, []);

  const handleWidgetAction = useCallback(
    (act: DesktopWidgetAction) => {
      if (act.action === 'launchApp') {
        void handleLaunchOrFocusApp(act.appId);
      } else if (act.action === 'openUrl') {
        if (hostBrowserOpenRef.current) {
          void hostBrowserOpenRef.current(act.url);
        } else {
          void hubMutate('/api/apps/launch', {
            method: 'POST',
            json: { appId: 'chromium', app: 'chromium', args: [act.url] },
          });
        }
      } else if (act.action === 'reloadDesktop') {
        void desktop.reloadDesktop();
      }
    },
    [desktop, handleLaunchOrFocusApp],
  );

  const widgetSdk = useMemo<DesktopWidgetSdk>(
    () => ({
      locale,
      themeId: desktopState?.activeThemeId ?? 'nordic-dark',
      colorScheme: desktop.colorScheme,
      controlState: control.controlState,
      agentActivity: control.agentActivity,
      windowCount: windows.length,
    }),
    [
      control.agentActivity,
      control.controlState,
      desktop.colorScheme,
      desktopState?.activeThemeId,
      locale,
      windows.length,
    ],
  );

  return (
    <div
      className="hi0-fusion-native-win hi0-fusion-computer"
      data-hi0-theme={desktop.colorScheme}
      data-theme={desktop.colorScheme}
      data-ai-active={aiActive ? 'true' : 'false'}
      data-native-macos={isMacNativeWindow ? 'true' : 'false'}
      data-testid="fusion-computer-window"
      style={desktop.rootTokenStyle}
    >
      {/* Layer 0: Open-source Unsplash/Picsum wallpaper engine + attribution */}
      <WallpaperLayer theme={desktop.colorScheme} />
      <div className="hi0-wallpaper-scrim" aria-hidden="true" />
      <WallpaperCredit />

      {/* Layer 1: Sandboxed bottom desktop widgets */}
      <DesktopWidgetSandbox
        widgets={desktopState?.widgets ?? []}
        revision={desktopState?.revision ?? 1}
        tokens={desktopState?.theme.tokens ?? {}}
        layer="bottom"
        sdk={widgetSdk}
        onWidgetAction={handleWidgetAction}
      />

      {/* Layer 2: Real WlandStage multi-window layer (Thunar, Foot, HostBrowser) */}
      <div
        className="hi0-fusion-native-stage hi0-fusion-computer-stage"
        onPointerDownCapture={() => {
          if (control.controlState === 'AGENT_CONTROL') {
            void handleTakeover();
          }
        }}
      >
        <Suspense fallback={null}>
          <LazyWlandStage
            waylandReady={hubStatus.waylandReady}
            vmLifecycleState={hubStatus.vmLifecycleState}
            controlState={control.controlState}
            clientId={COMPUTER_CLIENT_ID}
            apps={hubStatus.apps}
            subscribedSurfaces={undefined}
            passivePreview={false}
            stageInsets={stageInsets}
            onWindowsChange={handleWindowsChange}
            onDesktopAudioChange={handleDesktopAudioChange}
            onHostBrowserOpenReady={handleHostBrowserOpenReady}
          />
        </Suspense>
      </div>

      {/* Layer 3: Floating slim top status bar + centered icon-only Dock */}
      <DesktopTopBar
        launcherOpen={launcherOpen}
        onToggleLauncher={() => setLauncherOpen((prev) => !prev)}
        controlMode={controlMode}
        agentActivity={control.agentActivity}
        focusedWindowTitle={focusedWindowTitle}
        onTakeover={() => void handleTakeover()}
        onHandback={() => void handleHandback()}
        audioMuted={audioMuted}
        onToggleAudioMute={handleToggleAudioMute}
        onCollapseWindow={handleCollapseWindow}
        clockText={clockText}
        isMacNativeWindow={isMacNativeWindow}
      />

      <DesktopFloatingDock
        pinnedApps={desktopState?.layout.dock.pinnedApps ?? ['chromium', 'foot', 'thunar']}
        windows={windows}
        apps={hubStatus.apps}
        iconRevision={iconRevision}
        waylandReady={hubStatus.waylandReady}
        onLaunchOrFocusApp={(appId) => void handleLaunchOrFocusApp(appId)}
        onWindowClick={handleWindowClick}
      />

      {/* Layer 4: Overlay bottom-left narrow 2-column launcher + optional overlay widgets */}
      <DesktopLauncherOverlay
        open={launcherOpen}
        apps={hubStatus.apps}
        iconRevision={iconRevision}
        waylandReady={hubStatus.waylandReady}
        isHumanControl={isExplicitHumanControl}
        onClose={() => setLauncherOpen(false)}
        onLaunchApp={(appId) => void handleLaunchOrFocusApp(appId)}
        onToggleControl={() =>
          void (isExplicitHumanControl ? handleHandback() : handleTakeover())
        }
        onReloadDesktop={() => void desktop.reloadDesktop()}
        onCollapseWindow={handleCollapseWindow}
      />

      <DesktopWidgetSandbox
        widgets={desktopState?.widgets ?? []}
        revision={desktopState?.revision ?? 1}
        tokens={desktopState?.theme.tokens ?? {}}
        layer="overlay"
        sdk={widgetSdk}
        onWidgetAction={handleWidgetAction}
      />
    </div>
  );
}
