import { AppWindow, Folder, Globe, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { WindowEntry } from 'wland/client';
import { findMatchingWindows, resolveWindowAppBadge, type GuestAppInfo } from '../../app-catalog';
import { useI18n } from '../../i18n';
import { appendViewerTokenToUrl } from '../../lib/hub-auth';
import { ChromeButton } from '../../ui';

export interface DesktopFloatingDockProps {
  pinnedApps: readonly string[];
  windows: readonly WindowEntry[];
  apps: readonly GuestAppInfo[];
  filesWindowOpen: boolean;
  filesWindowFocused: boolean;
  iconRevision: number;
  waylandReady: boolean;
  onLaunchOrFocusApp: (appId: string) => void;
  onToggleFilesWindow: () => void;
  onWindowClick: (win: WindowEntry) => void;
}

function resolveDockIconUrl(appId: string, iconRevision: number): string {
  return appendViewerTokenToUrl(
    `/api/desktop/icon/${encodeURIComponent(appId)}?v=${iconRevision}`,
  );
}

function DockAppGlyph({
  appId,
  iconRevision,
  waylandReady,
  label,
}: {
  appId: string;
  iconRevision: number;
  waylandReady: boolean;
  label: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [appId, iconRevision, waylandReady]);
  const src = resolveDockIconUrl(appId, iconRevision);
  const key = `${appId}:${iconRevision}:${waylandReady ? '1' : '0'}`;

  if (!imgFailed) {
    return (
      <img
        key={key}
        className="hi0-desk-dock__icon-img"
        src={src}
        alt={label}
        width={34}
        height={34}
        draggable={false}
        onError={() => setImgFailed(true)}
      />
    );
  }

  const tone =
    appId === 'chromium'
      ? 'browser'
      : appId === 'foot'
        ? 'terminal'
        : appId === 'files' || appId === 'thunar'
          ? 'files'
          : 'generic';

  return (
    <span className="hi0-desk-dock__icon-fallback" data-tone={tone} aria-hidden="true">
      {tone === 'browser' ? (
        <Globe size={18} />
      ) : tone === 'terminal' ? (
        <Terminal size={18} />
      ) : tone === 'files' ? (
        <Folder size={18} />
      ) : (
        <AppWindow size={18} />
      )}
    </span>
  );
}

/**
 * Layer 3 Bottom: Centered compact icon-only floating Dock (34x34px Gruvbox-Plus-Dark SVG icons,
 * zero visible text labels, hover floating tooltips, themed active running indicator dots).
 */
export function DesktopFloatingDock({
  pinnedApps,
  windows,
  apps,
  filesWindowOpen,
  filesWindowFocused,
  iconRevision,
  waylandReady,
  onLaunchOrFocusApp,
  onToggleFilesWindow,
  onWindowClick,
}: DesktopFloatingDockProps) {
  const { t, locale } = useI18n();

  const normalizedPins =
    pinnedApps.length > 0 ? pinnedApps : (['chromium', 'foot', 'files'] as const);
  const pinnedSet = new Set(normalizedPins.map((id) => id.toLowerCase()));

  const extraWindows = windows.filter((win) => {
    const id = (win.appId || '').toLowerCase();
    for (const pin of pinnedSet) {
      if (id === pin || id.includes(pin)) return false;
    }
    return true;
  });

  const getPinnedLabel = (appId: string): string => {
    if (appId === 'chromium') return t('fusion.computer.appBrowser');
    if (appId === 'foot') return t('fusion.computer.appTerminal');
    if (appId === 'files' || appId === 'thunar') return t('fusion.computer.appFiles');
    const found = apps.find((a) => a.id === appId);
    return found?.title || appId;
  };

  return (
    <footer
      className="hi0-desk-dock"
      aria-label={t('fusion.computer.taskbarAria')}
      data-testid="fusion-computer-taskbar"
    >
      <div
        className="hi0-desk-dock__group"
        role="group"
        aria-label={t('fusion.computer.quickAppsAria')}
      >
        {normalizedPins.map((appId) => {
          const isFiles = appId === 'files';
          const matched = isFiles ? [] : findMatchingWindows(windows, appId);
          const isOpen = isFiles ? filesWindowOpen : matched.length > 0;
          const isFocused = isFiles
            ? filesWindowOpen && filesWindowFocused
            : matched.some((w) => w.focused && !w.minimized);
          const label = getPinnedLabel(appId);
          return (
            <ChromeButton
              key={appId}
              className="hi0-desk-dock__item"
              data-open={isOpen ? 'true' : 'false'}
              data-focused={isFocused ? 'true' : 'false'}
              data-testid={`fusion-computer-launch-${appId}`}
              aria-label={label}
              title={label}
              onClick={() => (isFiles ? onToggleFilesWindow() : onLaunchOrFocusApp(appId))}
            >
              <span className="hi0-desk-dock__tooltip" role="tooltip">
                {label}
              </span>
              <DockAppGlyph
                appId={appId}
                iconRevision={iconRevision}
                waylandReady={waylandReady}
                label={label}
              />
              <span className="hi0-desk-dock__dot" aria-hidden="true" />
            </ChromeButton>
          );
        })}
      </div>

      {extraWindows.length > 0 ? (
        <>
          <span className="hi0-desk-dock__divider" aria-hidden="true" />
          <div
            className="hi0-desk-dock__group"
            role="group"
            aria-label={t('fusion.computer.windowListAria')}
          >
            {extraWindows.map((win) => {
              const badge = resolveWindowAppBadge(win.appId, apps, win.title, locale);
              const winLabel = win.title.trim() || badge.label;
              const isFocused = win.focused && !win.minimized;
              return (
                <ChromeButton
                  key={win.key}
                  className="hi0-desk-dock__item"
                  data-open="true"
                  data-focused={isFocused ? 'true' : 'false'}
                  data-minimized={win.minimized ? 'true' : 'false'}
                  aria-label={winLabel}
                  title={winLabel}
                  onClick={() => onWindowClick(win)}
                >
                  <span className="hi0-desk-dock__tooltip" role="tooltip">
                    {winLabel}
                  </span>
                  <DockAppGlyph
                    appId={win.appId || badge.id}
                    iconRevision={iconRevision}
                    waylandReady={waylandReady}
                    label={winLabel}
                  />
                  <span className="hi0-desk-dock__dot" aria-hidden="true" />
                </ChromeButton>
              );
            })}
          </div>
        </>
      ) : null}
    </footer>
  );
}
