import './fusion-shell.css';
import type { FusionPanelTab } from '@hi0/protocol';
import { normalizeFusionPanelTab } from '@hi0/protocol';
import {
  ArrowUp,
  ArrowUpRight,
  FolderOpen,
  Globe,
  Layers,
  MessageSquare,
  Monitor,
  Plus,
  Search,
  Settings,
  Square,
  Terminal,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { openInFinder } from '../settings/space-types';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import {
  buildAuthenticatedArtifactThumbUrl,
  useArtifactsListState,
  type ArtifactSummaryItem,
} from '../artifacts/artifacts-list-store';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import {
  useManagedAgentActions,
  useManagedAgentShell,
  useManagedSessionStreaming,
} from '../managed-agent/useManagedAgent';
import { Button, ChromeButton, IconButton, Input } from '../ui';
import { FUSION_FOCUS_SESSION_STORAGE_KEY } from './fusion-orb-helpers';

const LazyHi0ImPanel = lazy(() =>
  import('../managed-agent/Hi0ImPanel').then((m) => ({ default: m.Hi0ImPanel })),
);

interface FusionPanelAppProps {
  initialTab: FusionPanelTab;
}

function formatShortAge(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (diffMin < 1) return '· now';
  if (diffMin < 60) return `· ${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `· ${diffHr}h`;
  const d = new Date(ts);
  return `· ${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * Standalone Native Fusion Home Window (`/?fusion=panel`).
 * Clean macOS Finder/Linear-style native two-column layout:
 * - Translucent frosted left sidebar (Works / Chat + quiet Workshop launchers + Settings ⌘,).
 * - Full-bleed right canvas defaulting to the Works & Active Tasks Gallery (no chat-clone look,
 *   no 4-tab Spotlight clutter, and ZERO nested SystemWindow modals!).
 */
export function FusionPanelApp({ initialTab }: FusionPanelAppProps) {
  const { t } = useI18n();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const managed = useManagedAgentShell(true);
  const managedActions = useManagedAgentActions();
  const artifactsState = useArtifactsListState();

  const [activeTab, setActiveTab] = useState<FusionPanelTab>(initialTab);
  const [searchQuery, setSearchQuery] = useState('');
  const [heroPrompt, setHeroPrompt] = useState('');
  const [focusChatSeq, setFocusChatSeq] = useState(0);
  const [loadedThumbIds, setLoadedThumbIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedThumbIds, setFailedThumbIds] = useState<ReadonlySet<string>>(() => new Set());
  const heroInputRef = useRef<HTMLInputElement | null>(null);

  const markThumbLoaded = useCallback((id: string) => {
    setLoadedThumbIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const markThumbFailed = useCallback((id: string) => {
    setFailedThumbIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const activeSession =
    managed.selectedSession ??
    (managed.mainSessionId ? managed.sessionDetails[managed.mainSessionId] ?? null : null) ??
    managed.activeSession;
  const activeStreaming = useManagedSessionStreaming(activeSession?.id ?? null);
  const runningSessions = useMemo(
    () => managed.sessions.filter((s) => s.status === 'running'),
    [managed.sessions],
  );

  const filteredArtifacts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return artifactsState.items;
    return artifactsState.items.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        (item.folder && item.folder.toLowerCase().includes(q)),
    );
  }, [artifactsState.items, searchQuery]);

  const openDedicatedSettings = useCallback(() => {
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openSettingsWindow();
      return;
    }
    window.open('/?fusion=settings', '_blank', 'noopener');
  }, []);

  const consumePendingSessionFocus = useCallback(() => {
    try {
      const raw = window.localStorage.getItem(FUSION_FOCUS_SESSION_STORAGE_KEY);
      if (!raw) return;
      window.localStorage.removeItem(FUSION_FOCUS_SESSION_STORAGE_KEY);
      const parsed = JSON.parse(raw) as { sessionId?: string; ts?: number };
      if (
        typeof parsed.sessionId === 'string' &&
        parsed.sessionId.trim() &&
        typeof parsed.ts === 'number' &&
        Date.now() - parsed.ts < 15_000
      ) {
        managedActions.selectSession(parsed.sessionId.trim(), false);
        setActiveTab('chat');
        setFocusChatSeq((n) => n + 1);
      }
    } catch {
      // Ignore malformed cross-window session focus payload
    }
  }, [managedActions]);

  useEffect(() => {
    document.title = '✦ Hi0';
    consumePendingSessionFocus();
    const onNativeCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; tab?: string }>).detail;
      if (detail?.command === 'set-panel-tab' && detail.tab) {
        const nextTab = normalizeFusionPanelTab(detail.tab);
        setActiveTab(nextTab);
        if (nextTab === 'chat') {
          consumePendingSessionFocus();
        }
      }
    };
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === FUSION_FOCUS_SESSION_STORAGE_KEY && ev.newValue) {
        consumePendingSessionFocus();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === ',') {
        ev.preventDefault();
        openDedicatedSettings();
      }
    };
    window.addEventListener('hi0-fusion-command', onNativeCommand);
    window.addEventListener('storage', onStorage);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('hi0-fusion-command', onNativeCommand);
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [consumePendingSessionFocus, openDedicatedSettings]);

  const openArtifactWindow = useCallback((artifact: ArtifactSummaryItem) => {
    const urlPath = `/?artifact=${encodeURIComponent(artifact.id)}&nativeWindow=1`;
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'artifact',
        windowId: `artifact:${artifact.id}`,
        title: artifact.title,
        urlPath,
        width: 1120,
        height: 760,
      });
      return;
    }
    window.open(urlPath, '_blank', 'noopener');
  }, []);

  const openBrowserWindow = useCallback(() => {
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'browser',
        windowId: 'browser',
        title: '',
        urlPath: '/?fusion=browser',
        width: 1220,
        height: 820,
      });
      return;
    }
    window.open('/?fusion=browser', '_blank', 'noopener');
  }, []);

  const openTerminalWindow = useCallback(async () => {
    await hubMutate('/api/apps/launch', { method: 'POST', json: { app: 'foot' } });
    if (window.hi0Native?.fusion) {
      window.hi0Native.fusion.openWindow({
        kind: 'wayland',
        windowId: 'wayland:foot',
        title: 'foot',
        urlPath: '/?fusion=wayland&surface=foot',
        width: 980,
        height: 660,
      });
      return;
    }
    window.open('/?fusion=wayland&surface=foot', '_blank', 'noopener');
  }, []);

  const handleOpenSpaceFinder = useCallback(async () => {
    const opened = await openInFinder();
    if (!opened) {
      setActiveTab('works');
    }
  }, []);

  const dispatchQuickPrompt = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      setHeroPrompt('');
      setActiveTab('chat');
      setFocusChatSeq((n) => n + 1);
      await managedActions.sendPrompt(text, 'auto', {
        sessionId: activeSession?.id ?? null,
      });
    },
    [activeSession?.id, managedActions],
  );

  const handleHeroSubmit = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      await dispatchQuickPrompt(heroPrompt);
    },
    [dispatchQuickPrompt, heroPrompt],
  );

  const handleStartNewTask = useCallback(() => {
    if (activeTab === 'works' && artifactsState.items.length === 0 && heroInputRef.current) {
      heroInputRef.current.focus();
      return;
    }
    setActiveTab('chat');
    setFocusChatSeq((n) => n + 1);
  }, [activeTab, artifactsState.items.length]);

  const workshopReady = hubStatus.vmLifecycleState === 'running' || hubStatus.loaded;

  return (
    <div className="hi0-fusion-home" data-testid="fusion-panel-root">
      <aside className="hi0-fusion-sidebar" aria-label="Hi0">
        <div
          className="hi0-fusion-sidebar__drag-top"
          onMouseDown={(ev) => {
            if (ev.button === 0) window.hi0Native?.startWindowDrag?.();
          }}
        />

        <nav className="hi0-fusion-sidebar__nav">
          <ChromeButton
            className="hi0-fusion-sidebar__item"
            data-active={activeTab === 'works' ? 'true' : 'false'}
            data-testid="fusion-panel-tab-works"
            onClick={() => setActiveTab('works')}
          >
            <Layers size={15} strokeWidth={1.9} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.navWorks')}</span>
            {artifactsState.items.length > 0 ? (
              <span className="hi0-fusion-sidebar__count">{artifactsState.items.length}</span>
            ) : null}
          </ChromeButton>

          <ChromeButton
            className="hi0-fusion-sidebar__item"
            data-active={activeTab === 'chat' ? 'true' : 'false'}
            data-testid="fusion-panel-tab-chat"
            onClick={() => {
              setActiveTab('chat');
              setFocusChatSeq((n) => n + 1);
            }}
          >
            <MessageSquare size={15} strokeWidth={1.9} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.navChat')}</span>
            {runningSessions.length > 0 ? (
              <span className="hi0-fusion-sidebar__live-dot" aria-hidden="true" />
            ) : null}
          </ChromeButton>
        </nav>

        <div className="hi0-fusion-sidebar__section-label">{t('fusion.panel.workshopSection')}</div>

        <div className="hi0-fusion-sidebar__nav">
          <ChromeButton className="hi0-fusion-sidebar__item" onClick={openBrowserWindow}>
            <Globe size={15} strokeWidth={1.8} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.workshopBrowser')}</span>
            <ArrowUpRight size={12} className="hi0-fusion-sidebar__ext" aria-hidden="true" />
          </ChromeButton>

          <ChromeButton
            className="hi0-fusion-sidebar__item"
            onClick={() => void openTerminalWindow()}
          >
            <Terminal size={15} strokeWidth={1.8} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.workshopTerminal')}</span>
            <ArrowUpRight size={12} className="hi0-fusion-sidebar__ext" aria-hidden="true" />
          </ChromeButton>

          <ChromeButton
            className="hi0-fusion-sidebar__item"
            onClick={() => void handleOpenSpaceFinder()}
          >
            <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.workshopFolder')}</span>
          </ChromeButton>

          <ChromeButton
            className="hi0-fusion-sidebar__item"
            onClick={() => {
              if (window.hi0Native?.fusion) {
                window.hi0Native.fusion.openClassicDesktop();
              } else {
                window.open('/', '_blank', 'noopener');
              }
            }}
          >
            <Monitor size={15} strokeWidth={1.8} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.workshopClassic')}</span>
          </ChromeButton>
        </div>

        <div className="hi0-fusion-sidebar__footer">
          <div className="hi0-fusion-sidebar__status">
            <span
              className="hi0-fusion-sidebar__status-dot"
              data-ready={workshopReady ? 'true' : 'false'}
            />
            <span>
              {workshopReady ? t('fusion.panel.runtimeReady') : t('fusion.panel.runtimeStarting')}
            </span>
          </div>
          <ChromeButton
            className="hi0-fusion-sidebar__item"
            data-testid="fusion-panel-open-settings"
            onClick={openDedicatedSettings}
          >
            <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
            <span className="hi0-fusion-sidebar__label">{t('fusion.panel.settings')}</span>
            <span className="hi0-fusion-sidebar__kbd">⌘,</span>
          </ChromeButton>
        </div>
      </aside>

      <main className="hi0-fusion-main">
        {activeTab === 'works' ? (
          <>
            <header
              className="hi0-fusion-main__header"
              onMouseDown={(ev) => {
                if (ev.button === 0 && ev.target === ev.currentTarget) {
                  window.hi0Native?.startWindowDrag?.();
                }
              }}
            >
              <h1 className="hi0-fusion-main__title">{t('fusion.panel.navWorks')}</h1>
              <div className="hi0-fusion-main__actions">
                {artifactsState.items.length > 0 ? (
                  <div className="hi0-fusion-main__search">
                    <Search size={13} className="hi0-fusion-main__search-icon" aria-hidden="true" />
                    <Input
                      label={t('fusion.panel.searchPlaceholder')}
                      hideLabel
                      className="hi0-fusion-main__search-input"
                      value={searchQuery}
                      onChange={(ev) => setSearchQuery(ev.target.value)}
                      placeholder={t('fusion.panel.searchPlaceholder')}
                    />
                  </div>
                ) : null}
                <Button size="sm" variant="primary" onClick={handleStartNewTask}>
                  <Plus size={13} aria-hidden="true" />
                  <span>{t('fusion.panel.newTask')}</span>
                </Button>
              </div>
            </header>

            {runningSessions.length > 0 ? (
              <div className="hi0-fusion-active-strip">
                {runningSessions.map((sess) => (
                  <div key={sess.id} className="hi0-fusion-active-pill">
                    <span className="hi0-fusion-sidebar__live-dot" aria-hidden="true" />
                    <span className="hi0-fusion-active-pill__title">{sess.title || sess.id}</span>
                    <Button size="sm" variant="ghost" onClick={() => setActiveTab('chat')}>
                      {t('fusion.panel.openChat')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void managedActions.cancel(sess.id)}
                    >
                      <Square size={10} aria-hidden="true" />
                      <span>{t('fusion.panel.stopTask')}</span>
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="hi0-fusion-main__scroll">
              {artifactsState.items.length === 0 ? (
                <section className="hi0-fusion-empty-hero" data-testid="fusion-works-empty">
                  <Hi0ComputerMark className="hi0-fusion-empty-hero__mark" aria-label="Hi0" />
                  <h2 className="hi0-fusion-empty-hero__title">{t('fusion.panel.emptyTitle')}</h2>
                  <p className="hi0-fusion-empty-hero__sub">{t('fusion.panel.emptySubtitle')}</p>

                  <form
                    className="hi0-fusion-empty-hero__form"
                    onSubmit={(ev) => void handleHeroSubmit(ev)}
                  >
                    <div className="hi0-fusion-empty-hero__input-wrap">
                      <Input
                        ref={heroInputRef}
                        label={t('fusion.panel.emptyPlaceholder')}
                        hideLabel
                        className="hi0-fusion-empty-hero__input"
                        value={heroPrompt}
                        onChange={(ev) => setHeroPrompt(ev.target.value)}
                        placeholder={t('fusion.panel.emptyPlaceholder')}
                      />
                    </div>
                    <IconButton
                      size="sm"
                      variant="primary"
                      type="submit"
                      aria-label={t('fusion.orb.quickPromptSend')}
                      title={t('fusion.orb.quickPromptSend')}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </IconButton>
                  </form>

                  <div className="hi0-fusion-starter-row">
                    {(
                      [
                        t('fusion.panel.starterDashboard'),
                        t('fusion.panel.starterGame'),
                        t('fusion.panel.starterWorkspace'),
                      ] as const
                    ).map((promptText) => (
                      <ChromeButton
                        key={promptText}
                        className="hi0-fusion-starter-chip"
                        onClick={() => void dispatchQuickPrompt(promptText)}
                      >
                        <span>{promptText}</span>
                      </ChromeButton>
                    ))}
                  </div>
                </section>
              ) : filteredArtifacts.length === 0 ? (
                <div className="hi0-fusion-no-matches">{t('fusion.panel.noSearchMatches')}</div>
              ) : (
                <div className="hi0-fusion-works-grid" data-testid="fusion-works-grid">
                  {filteredArtifacts.map((item) => {
                    const thumbSrc = buildAuthenticatedArtifactThumbUrl(item);
                    const showThumb = Boolean(thumbSrc) && !failedThumbIds.has(item.id);
                    const isLoaded = loadedThumbIds.has(item.id);
                    return (
                      <ChromeButton
                        key={item.id}
                        className="hi0-fusion-work-card"
                        onClick={() => openArtifactWindow(item)}
                      >
                        <div className="hi0-fusion-work-card__preview">
                          <div className="hi0-fusion-work-card__placeholder">
                            <span className="hi0-fusion-work-card__badge" aria-hidden="true">
                              <Layers size={18} strokeWidth={1.7} />
                            </span>
                            <span className="hi0-fusion-work-card__placeholder-title">
                              {item.title}
                            </span>
                          </div>
                          {showThumb && thumbSrc ? (
                            <img
                              src={thumbSrc}
                              alt=""
                              loading="lazy"
                              className="hi0-fusion-work-card__img"
                              data-loaded={isLoaded ? 'true' : 'false'}
                              onLoad={() => markThumbLoaded(item.id)}
                              onError={() => markThumbFailed(item.id)}
                            />
                          ) : null}
                        </div>
                        <div className="hi0-fusion-work-card__meta">
                          <span className="hi0-fusion-work-card__title">{item.title}</span>
                          <span className="hi0-fusion-work-card__sub">
                            v{item.latestVersion} {formatShortAge(item.updatedAt)}
                          </span>
                        </div>
                      </ChromeButton>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <header
              className="hi0-fusion-main__header"
              onMouseDown={(ev) => {
                if (ev.button === 0 && ev.target === ev.currentTarget) {
                  window.hi0Native?.startWindowDrag?.();
                }
              }}
            >
              <h1 className="hi0-fusion-main__title">
                {activeSession?.title || t('fusion.panel.navChat')}
              </h1>
              <div className="hi0-fusion-main__actions">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void managedActions.createNewSession();
                    setFocusChatSeq((n) => n + 1);
                  }}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>{t('fusion.panel.newChat')}</span>
                </Button>
              </div>
            </header>

            <div className="hi0-fusion-chat-stage">
              <Suspense fallback={null}>
                <LazyHi0ImPanel
                  configured={managed.configured}
                  session={activeSession}
                  streaming={activeStreaming}
                  focusInputSeq={focusChatSeq}
                  sending={managed.sending}
                  lastError={managed.lastError}
                  onOpenArtifact={(artifactId, meta) => {
                    openArtifactWindow({
                      id: artifactId,
                      title: meta?.title || artifactId,
                      createdAt: Date.now(),
                      updatedAt: Date.now(),
                      latestVersion: 1,
                      capabilities: [],
                      previewUrl: meta?.previewUrl ?? null,
                    });
                  }}
                  onSendPrompt={(text, mode, sid, images) =>
                    managedActions.sendPrompt(text, mode, {
                      sessionId: sid ?? activeSession?.id ?? null,
                      images,
                    })
                  }
                  onCancel={(sid) => managedActions.cancel(sid ?? activeSession?.id ?? null)}
                  onAnswerQuestion={(reqId, answers, action, sid) =>
                    managedActions.answerQuestion(
                      reqId,
                      answers,
                      action,
                      sid ?? activeSession?.id ?? null,
                    )
                  }
                  onOpenAgentSettings={openDedicatedSettings}
                />
              </Suspense>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
