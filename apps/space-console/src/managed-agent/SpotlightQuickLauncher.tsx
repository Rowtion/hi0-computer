import { useEffect, useMemo, useRef } from 'react';
import {
  Activity,
  ArrowUpRight,
  Globe,
  Grid2x2,
  Layers,
  MessageSquareText,
  Settings,
  Terminal,
} from 'lucide-react';
import type { WindowEntry } from 'wland/client';
import {
  findMatchingWindows,
  formatAppTitle,
  isDesktopGuiApp,
  type GuestAppInfo,
} from '../app-catalog';
import { AppIcon } from '../AppIcon';
import { useI18n, type LocaleId } from '../i18n';
import { Tooltip } from '../ui';
import type { ManagedSessionSummary } from './types';

export interface SpotlightQuickActionItem {
  id: string;
  label: string;
  command: string;
  kind: 'core' | 'app';
  running?: boolean;
  badgeCount?: number;
  app?: GuestAppInfo;
  run: () => void;
}

export interface SpotlightQuickLauncherProps {
  open: boolean;
  slashQuery: string | null;
  highlightIndex: number;
  apps?: readonly GuestAppInfo[];
  windows?: readonly WindowEntry[];
  recentSessions?: readonly ManagedSessionSummary[];
  unseenOutputsCount?: number;
  hasUpdateAvailable?: boolean;
  onClose: () => void;
  onLaunchApp: (app: GuestAppInfo) => void;
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenOutputs: () => void;
  onOpenSettings: () => void;
  onOpenActivity: () => void;
  onOpenAllApps: () => void;
  onSelectSession: (sessionId: string) => void;
}

export function buildSpotlightCommandCatalog(opts: {
  t: ReturnType<typeof useI18n>['t'];
  locale: LocaleId;
  apps: readonly GuestAppInfo[];
  windows: readonly WindowEntry[];
  unseenOutputsCount: number;
  hasUpdateAvailable: boolean;
  onLaunchApp: (app: GuestAppInfo) => void;
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenOutputs: () => void;
  onOpenSettings: () => void;
  onOpenActivity: () => void;
  onOpenAllApps: () => void;
}): {
  coreTiles: SpotlightQuickActionItem[];
  slashItems: SpotlightQuickActionItem[];
} {
  const {
    t,
    locale,
    apps,
    windows,
    unseenOutputsCount,
    hasUpdateAvailable,
    onLaunchApp,
    onLaunchBrowser,
    onLaunchTerminal,
    onOpenOutputs,
    onOpenSettings,
    onOpenActivity,
    onOpenAllApps,
  } = opts;

  const browserOpen = windows.some((w) => w.key === '__hi0_browser__' || w.appId === 'chromium');
  const terminalApp = apps.find((a) => a.id === 'foot');
  const terminalOpen = terminalApp
    ? findMatchingWindows(windows, terminalApp).length > 0 || Boolean(terminalApp.running)
    : false;

  const coreTiles: SpotlightQuickActionItem[] = [
    {
      id: 'core:browser',
      label: t('idle.openBrowser'),
      command: '/browser',
      kind: 'core',
      running: browserOpen,
      run: onLaunchBrowser,
    },
    {
      id: 'core:terminal',
      label: t('catalog.app.terminal'),
      command: '/terminal',
      kind: 'core',
      running: terminalOpen,
      run: onLaunchTerminal,
    },
    {
      id: 'core:outputs',
      label: t('managed.openOutputs'),
      command: '/outputs',
      kind: 'core',
      badgeCount: unseenOutputsCount > 0 ? unseenOutputsCount : undefined,
      run: onOpenOutputs,
    },
    {
      id: 'core:settings',
      label: t('catalog.app.settings'),
      command: '/settings',
      kind: 'core',
      badgeCount: hasUpdateAvailable ? 1 : undefined,
      run: onOpenSettings,
    },
  ];

  const extraGuiApps: SpotlightQuickActionItem[] = apps
    .filter((a) => isDesktopGuiApp(a) && a.id !== 'chromium' && a.id !== 'foot' && a.installed !== false)
    .map((app) => {
      const matched = findMatchingWindows(windows, app);
      return {
        id: `app:${app.id}`,
        label: formatAppTitle(app, locale),
        command: `/${app.id}`,
        kind: 'app' as const,
        running: matched.length > 0 || Boolean(app.running),
        app,
        run: () => onLaunchApp(app),
      };
    });

  const systemExtras: SpotlightQuickActionItem[] = [
    {
      id: 'core:activity',
      label: t('catalog.app.activity'),
      command: '/activity',
      kind: 'core',
      run: onOpenActivity,
    },
    {
      id: 'core:all-apps',
      label: t('managed.launcherAllApps'),
      command: '/apps',
      kind: 'core',
      run: onOpenAllApps,
    },
  ];

  return {
    coreTiles,
    slashItems: [...coreTiles, ...extraGuiApps, ...systemExtras],
  };
}

export function filterSpotlightSlashItems(
  items: readonly SpotlightQuickActionItem[],
  slashQuery: string | null,
): SpotlightQuickActionItem[] {
  if (slashQuery === null) return [];
  const needle = slashQuery.trim().toLowerCase();
  if (!needle) return [...items];
  return items.filter(
    (item) =>
      item.command.slice(1).toLowerCase().includes(needle) ||
      item.label.toLowerCase().includes(needle),
  );
}

export function SpotlightQuickLauncher({
  open,
  slashQuery,
  highlightIndex,
  apps = [],
  windows = [],
  recentSessions = [],
  unseenOutputsCount = 0,
  hasUpdateAvailable = false,
  onClose,
  onLaunchApp,
  onLaunchBrowser,
  onLaunchTerminal,
  onOpenOutputs,
  onOpenSettings,
  onOpenActivity,
  onOpenAllApps,
  onSelectSession,
}: SpotlightQuickLauncherProps) {
  const { t, locale } = useI18n();
  const popRef = useRef<HTMLDivElement | null>(null);

  const catalog = useMemo(
    () =>
      buildSpotlightCommandCatalog({
        t,
        locale,
        apps,
        windows,
        unseenOutputsCount,
        hasUpdateAvailable,
        onLaunchApp,
        onLaunchBrowser,
        onLaunchTerminal,
        onOpenOutputs,
        onOpenSettings,
        onOpenActivity,
        onOpenAllApps,
      }),
    [
      t,
      locale,
      apps,
      windows,
      unseenOutputsCount,
      hasUpdateAvailable,
      onLaunchApp,
      onLaunchBrowser,
      onLaunchTerminal,
      onOpenOutputs,
      onOpenSettings,
      onOpenActivity,
      onOpenAllApps,
    ],
  );

  const filteredSlash = useMemo(
    () => filterSpotlightSlashItems(catalog.slashItems, slashQuery),
    [catalog.slashItems, slashQuery],
  );

  const extraGuiItems = useMemo(
    () => catalog.slashItems.filter((item) => item.kind === 'app'),
    [catalog.slashItems],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (!target) return;
      if (popRef.current?.contains(target)) return;
      if (target.closest('[data-action="spotlight-launcher-toggle"]')) return;
      if (target.closest('.hi0-mstage__bare-input')) return;
      onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open, onClose]);

  if (!open) return null;

  const renderCoreTileIcon = (id: string) => {
    if (id === 'core:browser') return <Globe size={16} strokeWidth={1.85} aria-hidden="true" />;
    if (id === 'core:terminal') return <Terminal size={16} strokeWidth={1.85} aria-hidden="true" />;
    if (id === 'core:outputs') return <Layers size={16} strokeWidth={1.85} aria-hidden="true" />;
    return <Settings size={16} strokeWidth={1.85} aria-hidden="true" />;
  };

  if (slashQuery !== null) {
    return (
      <div
        ref={popRef}
        className="hi0-splaunch"
        role="listbox"
        aria-label={t('managed.launcherAria')}
      >
        <div className="hi0-splaunch__sec-head">
          <span>{t('managed.launcherAppsTitle')}</span>
        </div>
        {filteredSlash.length === 0 ? (
          <div className="hi0-splaunch__empty">{t('managed.switcher.noMatch')}</div>
        ) : (
          <div className="hi0-splaunch__list">
            {filteredSlash.map((item, idx) => {
              const active = idx === highlightIndex % Math.max(1, filteredSlash.length);
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className="hi0-splaunch__row"
                  data-highlighted={active ? 'true' : 'false'}
                  onClick={() => {
                    onClose();
                    item.run();
                  }}
                >
                  <span className="hi0-splaunch__row-left">
                    {item.app ? (
                      <AppIcon app={item.app} size={16} />
                    ) : item.id === 'core:activity' ? (
                      <Activity size={14.5} aria-hidden="true" />
                    ) : item.id === 'core:all-apps' ? (
                      <Grid2x2 size={14.5} aria-hidden="true" />
                    ) : (
                      renderCoreTileIcon(item.id)
                    )}
                    <span className="hi0-splaunch__row-title">{item.label}</span>
                    {item.running ? <span className="hi0-splaunch__live-dot" aria-hidden="true" /> : null}
                  </span>
                  <span className="hi0-splaunch__cmd">{item.command}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  const topSessions = recentSessions.slice(0, 3);

  return (
    <div
      ref={popRef}
      className="hi0-splaunch"
      role="dialog"
      aria-label={t('managed.launcherAria')}
    >
      {/* 4 Core System & App Tiles */}
      <div className="hi0-splaunch__tiles">
        {catalog.coreTiles.map((tile) => (
          <button
            key={tile.id}
            type="button"
            className="hi0-splaunch__tile"
            data-running={tile.running ? 'true' : 'false'}
            onClick={() => {
              onClose();
              tile.run();
            }}
          >
            <span className="hi0-splaunch__tile-ico">
              {renderCoreTileIcon(tile.id)}
              {tile.running ? <span className="hi0-splaunch__live-dot" aria-hidden="true" /> : null}
              {tile.badgeCount ? (
                <span className="hi0-splaunch__badge">{tile.badgeCount}</span>
              ) : null}
            </span>
            <span className="hi0-splaunch__tile-label">{tile.label}</span>
          </button>
        ))}
      </div>

      {/* Extra Installed Linux GUI Apps + All Apps Grid Trigger */}
      <div className="hi0-splaunch__list">
        {extraGuiItems.slice(0, 4).map((item) => (
          <button
            key={item.id}
            type="button"
            className="hi0-splaunch__row"
            onClick={() => {
              onClose();
              item.run();
            }}
          >
            <span className="hi0-splaunch__row-left">
              {item.app ? <AppIcon app={item.app} size={16} /> : null}
              <span className="hi0-splaunch__row-title">{item.label}</span>
              {item.running ? <span className="hi0-splaunch__live-dot" aria-hidden="true" /> : null}
            </span>
            <span className="hi0-splaunch__cmd">{item.command}</span>
          </button>
        ))}

        <button
          type="button"
          className="hi0-splaunch__row"
          onClick={() => {
            onClose();
            onOpenAllApps();
          }}
        >
          <span className="hi0-splaunch__row-left">
            <Grid2x2 size={14.5} aria-hidden="true" />
            <span className="hi0-splaunch__row-title">{t('managed.launcherAllApps')}</span>
          </span>
          <span className="hi0-splaunch__cmd">⌘K</span>
        </button>
      </div>

      {/* Recent Managed Sessions + Activity Link */}
      <div className="hi0-splaunch__divider" />
      <div className="hi0-splaunch__sec-head">
        <span>{t('managed.launcherRecentTitle')}</span>
        <button
          type="button"
          className="hi0-splaunch__sec-link"
          onClick={() => {
            onClose();
            onOpenActivity();
          }}
        >
          <span>{t('catalog.app.activity')}</span>
          <ArrowUpRight size={11.5} aria-hidden="true" />
        </button>
      </div>

      {topSessions.length > 0 ? (
        <div className="hi0-splaunch__list">
          {topSessions.map((sess) => (
            <button
              key={sess.id}
              type="button"
              className="hi0-splaunch__row"
              onClick={() => {
                onClose();
                onSelectSession(sess.id);
              }}
            >
              <span className="hi0-splaunch__row-left">
                <MessageSquareText size={13.5} aria-hidden="true" />
                <span className="hi0-splaunch__row-title">
                  {sess.title.trim() || t('managed.reopenSessionFallback')}
                </span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export interface TopWindowSwitcherProps {
  windows: readonly WindowEntry[];
  windowsShell?: boolean;
  visible?: boolean;
}

/**
 * Quiet top-right window strip aligned horizontally with the Dynamic Island.
 * Stays completely invisible during 0-window idle and 1-window active work;
 * only surfaces when >= 2 windows are open or a window is minimized so users
 * can restore or switch windows in 1 click without a bottom Dock.
 */
export function TopWindowSwitcher({
  windows,
  windowsShell = false,
  visible = true,
}: TopWindowSwitcherProps) {
  const { t } = useI18n();

  const shouldShow =
    visible &&
    windows.length > 0 &&
    (windows.length >= 2 || windows.some((w) => w.minimized));

  if (!shouldShow) return null;

  return (
    <nav
      className={windowsShell ? 'hi0-topwins hi0-topwins--win' : 'hi0-topwins'}
      aria-label={t('managed.topWindowsAria')}
    >
      {windows.map((win) => {
        const isBrowser = win.key === '__hi0_browser__' || win.appId === 'chromium';
        const label =
          win.title?.trim() ||
          win.appId ||
          (isBrowser ? t('idle.openBrowser') : t('catalog.app.terminal'));

        return (
          <Tooltip key={win.key} content={label}>
            <button
              type="button"
              className="hi0-topwins__chip"
              data-focused={win.focused && !win.minimized ? 'true' : 'false'}
              data-minimized={win.minimized ? 'true' : 'false'}
              onClick={() => {
                if (win.minimized) {
                  win.restore();
                }
                win.raise();
              }}
            >
              {isBrowser ? (
                <Globe size={12.5} aria-hidden="true" />
              ) : (
                <Terminal size={12.5} aria-hidden="true" />
              )}
              <span className="hi0-topwins__label">{label}</span>
            </button>
          </Tooltip>
        );
      })}
    </nav>
  );
}
