import {
  ExternalLink,
  FileText,
  FolderOutput,
  Globe,
  Grid,
  Image as ImageIcon,
  MessageSquare,
  PanelLeft,
  Plus,
  RotateCcw,
  Settings,
  Sliders,
  Terminal,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AppIcon } from '../AppIcon';
import { formatAppTitle, type GuestAppInfo } from '../app-catalog';
import { useI18n } from '../i18n';
import type { LiveWorkspaceOutput } from '../types/activity';
import type { ManagedSessionSummary } from './types';

export type DesktopSidebarTab = 'outputs' | 'apps' | 'sessions';

export interface DesktopEdgeSidebarProps {
  visible: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  outputs: readonly LiveWorkspaceOutput[];
  unseenOutputsCount: number;
  apps: readonly GuestAppInfo[];
  sessions: readonly ManagedSessionSummary[];
  activeSessionId: string | null;
  widgetCount: number;
  hasUpdateAvailable?: boolean;
  onOpenOutputsBoard: () => void;
  onOpenOutputItem: (relPath: string, siblings: LiveWorkspaceOutput[]) => void;
  onLaunchBrowser: () => void;
  onLaunchTerminal: () => void;
  onOpenLaunchpad: () => void;
  onLaunchApp: (app: GuestAppInfo) => void;
  onOpenWallpapers: () => void;
  onClearWidgets: () => void;
  onSelectSession: (sessionId: string) => void;
  onCreateNewSession: () => void;
  onOpenAgentSettings: () => void;
  onOpenSystemSettings: () => void;
}

export function DesktopEdgeSidebar({
  visible,
  open,
  onOpenChange,
  outputs,
  unseenOutputsCount,
  apps,
  sessions,
  activeSessionId,
  widgetCount,
  hasUpdateAvailable = false,
  onOpenOutputsBoard,
  onOpenOutputItem,
  onLaunchBrowser,
  onLaunchTerminal,
  onOpenLaunchpad,
  onLaunchApp,
  onOpenWallpapers,
  onClearWidgets,
  onSelectSession,
  onCreateNewSession,
  onOpenAgentSettings,
  onOpenSystemSettings,
}: DesktopEdgeSidebarProps) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<DesktopSidebarTab>('outputs');

  const fileOutputs = useMemo(
    () => outputs.filter((item) => !item.isDirectory),
    [outputs],
  );

  // Global Cmd+B / Ctrl+B sidebar toggle & Escape close
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'b') {
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        onOpenChange(!open);
        return;
      }
      if (ev.key === 'Escape' && open) {
        if (document.querySelector('[role="dialog"]')) return;
        ev.preventDefault();
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenChange, open, visible]);

  if (!visible) {
    return null;
  }

  const badgeCount = unseenOutputsCount + (hasUpdateAvailable ? 1 : 0);

  return (
    <>
      {/* Quiet Edge Handle when collapsed — keeps Day-0 desktop clean */}
      {!open ? (
        <button
          type="button"
          className="hi0-edge-trigger"
          onClick={() => onOpenChange(true)}
          aria-label={t('managed.sidebar.openAria')}
          title={`${t('managed.sidebar.openAria')} (⌘B)`}
        >
          <PanelLeft size={15} aria-hidden="true" />
          {badgeCount > 0 ? (
            <span className="hi0-edge-trigger__badge tabular-nums" aria-hidden="true">
              {badgeCount > 9 ? '9+' : badgeCount}
            </span>
          ) : null}
        </button>
      ) : null}

      {/* Backdrop click catcher when drawer is open */}
      {open ? (
        <div
          className="hi0-edge-backdrop"
          aria-hidden="true"
          onClick={() => onOpenChange(false)}
        />
      ) : null}

      <aside
        className="hi0-edge-sidebar"
        data-open={open}
        aria-label={t('managed.sidebar.aria')}
        aria-hidden={!open || undefined}
        inert={!open ? true : undefined}
      >
        <header className="hi0-edge-sidebar__header">
          <div className="hi0-edge-sidebar__tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'outputs'}
              className="hi0-edge-sidebar__tab"
              data-active={tab === 'outputs'}
              onClick={() => setTab('outputs')}
            >
              <FolderOutput size={13.5} aria-hidden="true" />
              <span>{t('managed.sidebar.tabOutputs')}</span>
              {unseenOutputsCount > 0 ? (
                <span className="hi0-edge-sidebar__pill tabular-nums">{unseenOutputsCount}</span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'apps'}
              className="hi0-edge-sidebar__tab"
              data-active={tab === 'apps'}
              onClick={() => setTab('apps')}
            >
              <Grid size={13.5} aria-hidden="true" />
              <span>{t('managed.sidebar.tabApps')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'sessions'}
              className="hi0-edge-sidebar__tab"
              data-active={tab === 'sessions'}
              onClick={() => setTab('sessions')}
            >
              <MessageSquare size={13.5} aria-hidden="true" />
              <span>{t('managed.sidebar.tabSessions')}</span>
            </button>
          </div>

          <button
            type="button"
            className="hi0-edge-sidebar__close"
            onClick={() => onOpenChange(false)}
            aria-label={t('common.close')}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div className="hi0-edge-sidebar__body">
          {tab === 'outputs' ? (
            <div className="hi0-edge-sidebar__section">
              <button
                type="button"
                className="hi0-edge-sidebar__board-cta"
                onClick={() => {
                  onOpenChange(false);
                  onOpenOutputsBoard();
                }}
              >
                <FolderOutput size={15} aria-hidden="true" />
                <span>{t('managed.sidebar.openOutputsBoard')}</span>
                <ExternalLink size={13} aria-hidden="true" />
              </button>

              {fileOutputs.length === 0 ? (
                <div className="hi0-edge-sidebar__empty">
                  <p>{t('managed.sidebar.noOutputs')}</p>
                </div>
              ) : (
                <ul className="hi0-edge-sidebar__list">
                  {fileOutputs.slice(0, 24).map((item) => (
                    <li key={item.path}>
                      <button
                        type="button"
                        className="hi0-edge-sidebar__row"
                        onClick={() => {
                          onOpenChange(false);
                          onOpenOutputItem(item.path, fileOutputs);
                        }}
                      >
                        <FileText size={15} className="hi0-edge-sidebar__row-icon" aria-hidden="true" />
                        <span className="hi0-edge-sidebar__row-main">
                          <span className="hi0-edge-sidebar__row-title">{item.name}</span>
                          <span className="hi0-edge-sidebar__row-sub">{item.path}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : tab === 'apps' ? (
            <div className="hi0-edge-sidebar__section">
              <div className="hi0-edge-sidebar__quick-grid">
                <button
                  type="button"
                  className="hi0-edge-sidebar__quick-card"
                  onClick={() => {
                    onOpenChange(false);
                    onLaunchBrowser();
                  }}
                >
                  <Globe size={16} aria-hidden="true" />
                  <span>{t('managed.widgets.browser')}</span>
                </button>
                <button
                  type="button"
                  className="hi0-edge-sidebar__quick-card"
                  onClick={() => {
                    onOpenChange(false);
                    onLaunchTerminal();
                  }}
                >
                  <Terminal size={16} aria-hidden="true" />
                  <span>{t('managed.widgets.terminal')}</span>
                </button>
                <button
                  type="button"
                  className="hi0-edge-sidebar__quick-card"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenWallpapers();
                  }}
                >
                  <ImageIcon size={16} aria-hidden="true" />
                  <span>{t('managed.widgets.wallpapers')}</span>
                </button>
                <button
                  type="button"
                  className="hi0-edge-sidebar__quick-card"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenLaunchpad();
                  }}
                >
                  <Grid size={16} aria-hidden="true" />
                  <span>{t('dock.launchpad')}</span>
                </button>
              </div>

              {widgetCount > 0 ? (
                <div className="hi0-edge-sidebar__widget-reset">
                  <span className="tabular-nums">
                    {t('managed.sidebar.activeWidgets', { count: widgetCount })}
                  </span>
                  <button
                    type="button"
                    className="hi0-edge-sidebar__reset-btn"
                    onClick={() => onClearWidgets()}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>{t('managed.sidebar.resetCleanDesktop')}</span>
                  </button>
                </div>
              ) : null}

              <ul className="hi0-edge-sidebar__list">
                {apps.slice(0, 16).map((app) => {
                  const title = formatAppTitle(app, locale);
                  return (
                    <li key={app.id}>
                      <button
                        type="button"
                        className="hi0-edge-sidebar__row"
                        onClick={() => {
                          onOpenChange(false);
                          onLaunchApp(app);
                        }}
                      >
                        <AppIcon app={app} size={20} />
                        <span className="hi0-edge-sidebar__row-main">
                          <span className="hi0-edge-sidebar__row-title">{title}</span>
                        </span>
                        {app.running ? (
                          <span className="hi0-edge-sidebar__live-dot" aria-hidden="true" />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <div className="hi0-edge-sidebar__section">
              <button
                type="button"
                className="hi0-edge-sidebar__board-cta"
                onClick={() => {
                  onOpenChange(false);
                  onCreateNewSession();
                }}
              >
                <Plus size={15} aria-hidden="true" />
                <span>{t('managed.orb.newSession')}</span>
              </button>

              {sessions.length === 0 ? (
                <div className="hi0-edge-sidebar__empty">
                  <p>{t('managed.orb.emptyHint')}</p>
                </div>
              ) : (
                <ul className="hi0-edge-sidebar__list">
                  {sessions.map((sess) => (
                    <li key={sess.id}>
                      <button
                        type="button"
                        className="hi0-edge-sidebar__row"
                        data-selected={sess.id === activeSessionId || undefined}
                        onClick={() => {
                          onOpenChange(false);
                          onSelectSession(sess.id);
                        }}
                      >
                        <MessageSquare
                          size={14}
                          className="hi0-edge-sidebar__row-icon"
                          aria-hidden="true"
                        />
                        <span className="hi0-edge-sidebar__row-main">
                          <span className="hi0-edge-sidebar__row-title">
                            {sess.title || 'Session'}
                          </span>
                          <span className="hi0-edge-sidebar__row-sub">{sess.model}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <footer className="hi0-edge-sidebar__footer">
          <button
            type="button"
            className="hi0-edge-sidebar__foot-btn"
            onClick={() => {
              onOpenChange(false);
              onOpenAgentSettings();
            }}
          >
            <Sliders size={14} aria-hidden="true" />
            <span>{t('managed.sidebar.agentSettings')}</span>
          </button>
          <button
            type="button"
            className="hi0-edge-sidebar__foot-btn"
            onClick={() => {
              onOpenChange(false);
              onOpenSystemSettings();
            }}
          >
            <Settings size={14} aria-hidden="true" />
            <span>{t('catalog.app.settings')}</span>
            {hasUpdateAvailable ? (
              <span className="hi0-edge-sidebar__update-dot" aria-hidden="true" />
            ) : null}
          </button>
        </footer>
      </aside>
    </>
  );
}
