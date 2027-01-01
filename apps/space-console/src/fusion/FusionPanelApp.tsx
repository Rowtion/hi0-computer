import './fusion-shell.css';
import type { FusionPanelTab } from '@hi0/protocol';
import { normalizeFusionPanelTab } from '@hi0/protocol';
import {
  ArrowUp,
  FolderOpen,
  Layers,
  Mic,
  Monitor,
  Plus,
  Search,
  Settings,
  Square,
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  buildAuthenticatedArtifactThumbUrl,
  useArtifactsListState,
  type ArtifactSummaryItem,
} from '../artifacts/artifacts-list-store';
import { Hi0ComputerMark } from '../components/Hi0BootLogo';
import { useI18n } from '../i18n';
import {
  useManagedAgentActions,
  useManagedAgentShell,
  useManagedSessionStreaming,
} from '../managed-agent/useManagedAgent';
import { openInFinder } from '../settings/space-types';
import { useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { Button, ChromeButton, IconButton, Input } from '../ui';
import { FUSION_FOCUS_SESSION_STORAGE_KEY, openFusionNativeWindow } from './fusion-orb-helpers';

const LazyHi0ImPanel = lazy(() =>
  import('../managed-agent/Hi0ImPanel').then((m) => ({ default: m.Hi0ImPanel })),
);

interface FusionPanelAppProps {
  initialTab: FusionPanelTab;
}

/**
 * Standalone Native Fusion Home Window (`/?fusion=panel`).
 * Calm macOS consumer layout:
 * - Unified floating top bar tailored for transparent traffic lights (Home | Chat + quiet utilities).
 * - Home canvas: centered Hero Command Capsule always at top + starter chips & trust promise (when empty)
 *   or Recent Works gallery with semantic `<search>` and airy 16:10 cards.
 * - Chat canvas: airy centered column hosting real `Hi0ImPanel`.
 */
export function FusionPanelApp({ initialTab }: FusionPanelAppProps) {
  const { t } = useI18n();
  useHubStatusPollingLifecycle(true);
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

  const formatRelativeAge = useCallback(
    (ts: number): string => {
      if (!Number.isFinite(ts) || ts <= 0) return '';
      const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
      if (diffMin < 1) return t('fusion.panel.ageJustNow');
      if (diffMin < 60) return t('fusion.panel.ageMinutes', { count: String(diffMin) });
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return t('fusion.panel.ageHours', { count: String(diffHr) });
      const d = new Date(ts);
      return `${d.getMonth() + 1}/${d.getDate()}`;
    },
    [t],
  );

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
    document.title = 'Hi0';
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

  const handleHeaderDragMouseDown = useCallback((ev: MouseEvent<HTMLElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('button, input, a, [role="tab"]')) return;
    window.hi0Native?.startWindowDrag?.();
  }, []);

  const hasWorks = artifactsState.items.length > 0;
  const primaryRunning = runningSessions[0] ?? null;
  const runningPillLabel =
    runningSessions.length > 1
      ? t('fusion.orb.tasksRunning', { count: String(runningSessions.length) })
      : primaryRunning?.title || t('fusion.orb.working');

  return (
    <div className="hi0-fusion-home" data-testid="fusion-panel-root">
      <header
        className="hi0-fusion-topbar"
        onMouseDown={handleHeaderDragMouseDown}
        data-testid="fusion-panel-topbar"
      >
        <div className="hi0-fusion-topbar__nav" role="tablist" aria-label="Hi0">
          <ChromeButton
            role="tab"
            aria-selected={activeTab === 'works'}
            className="hi0-fusion-nav-tab"
            data-active={activeTab === 'works' ? 'true' : 'false'}
            data-testid="fusion-panel-tab-works"
            onClick={() => setActiveTab('works')}
          >
            <span>{t('fusion.panel.navHome')}</span>
          </ChromeButton>
          <ChromeButton
            role="tab"
            aria-selected={activeTab === 'chat'}
            className="hi0-fusion-nav-tab"
            data-active={activeTab === 'chat' ? 'true' : 'false'}
            data-testid="fusion-panel-tab-chat"
            onClick={() => {
              setActiveTab('chat');
              setFocusChatSeq((n) => n + 1);
            }}
          >
            <span>{t('fusion.panel.navChat')}</span>
            {runningSessions.length > 0 ? (
              <span className="hi0-fusion-live-dot" aria-hidden="true" />
            ) : null}
          </ChromeButton>
        </div>

        <div className="hi0-fusion-topbar__actions">
          {primaryRunning ? (
            <div className="hi0-fusion-running-pill" data-testid="fusion-panel-running-pill">
              <ChromeButton
                className="hi0-fusion-running-pill__open"
                onClick={() => {
                  managedActions.selectSession(primaryRunning.id, false);
                  setActiveTab('chat');
                  setFocusChatSeq((n) => n + 1);
                }}
              >
                <span className="hi0-fusion-live-dot" aria-hidden="true" />
                <span className="hi0-fusion-running-pill__title">{runningPillLabel}</span>
              </ChromeButton>
              <IconButton
                size="sm"
                variant="ghost"
                aria-label={t('fusion.panel.stopTask')}
                title={t('fusion.panel.stopTask')}
                onClick={() => void managedActions.cancel(primaryRunning.id)}
              >
                <Square size={10} aria-hidden="true" />
              </IconButton>
            </div>
          ) : null}

          {activeTab === 'chat' ? (
            <Button
              size="sm"
              variant="ghost"
              data-testid="fusion-panel-new-chat"
              onClick={() => {
                void managedActions.createNewSession();
                setFocusChatSeq((n) => n + 1);
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('fusion.panel.newChat')}</span>
            </Button>
          ) : null}

          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.computer.openComputer')}
            title={t('fusion.computer.openComputer')}
            data-testid="fusion-panel-open-computer"
            onClick={() =>
              openFusionNativeWindow({
                kind: 'computer',
                windowId: 'computer',
                title: t('fusion.computer.title'),
                urlPath: '/?fusion=computer',
                width: 1280,
                height: 800,
              })
            }
          >
            <Monitor size={15} strokeWidth={1.8} aria-hidden="true" />
          </IconButton>

          <IconButton
            size="sm"
            variant="ghost"
            aria-label={t('fusion.panel.openFolder')}
            title={t('fusion.panel.openFolder')}
            data-testid="fusion-panel-open-folder"
            onClick={() => void handleOpenSpaceFinder()}
          >
            <FolderOpen size={15} strokeWidth={1.8} aria-hidden="true" />
          </IconButton>

          <IconButton
            size="sm"
            variant="ghost"
            aria-label={`${t('fusion.panel.settings')} (⌘,)`}
            title={`${t('fusion.panel.settings')} (⌘,)`}
            data-testid="fusion-panel-open-settings"
            onClick={openDedicatedSettings}
          >
            <Settings size={15} strokeWidth={1.8} aria-hidden="true" />
          </IconButton>
        </div>
      </header>

      <main className="hi0-fusion-main">
        {activeTab === 'works' ? (
          <div className="hi0-fusion-main__scroll">
            <div className="hi0-fusion-home-inner" data-empty={!hasWorks ? 'true' : 'false'}>
              <section
                className="hi0-fusion-hero"
                data-compact={hasWorks ? 'true' : 'false'}
                data-testid="fusion-hero-section"
              >
                {!hasWorks ? (
                  <>
                    <Hi0ComputerMark className="hi0-fusion-hero__mark" aria-label="Hi0" />
                    <h1 className="hi0-fusion-hero__title">{t('fusion.panel.heroTitle')}</h1>
                  </>
                ) : null}

                <form
                  className="hi0-fusion-hero__capsule"
                  onSubmit={(ev) => void handleHeroSubmit(ev)}
                  data-testid="fusion-hero-capsule"
                >
                  <div className="hi0-fusion-hero__input-wrap">
                    <Input
                      ref={heroInputRef}
                      label={t('fusion.panel.heroPlaceholder')}
                      hideLabel
                      className="hi0-fusion-hero__input"
                      value={heroPrompt}
                      onChange={(ev) => setHeroPrompt(ev.target.value)}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter' && (ev.nativeEvent.isComposing || ev.keyCode === 229)) {
                          ev.preventDefault();
                        }
                      }}
                      placeholder={t('fusion.panel.heroPlaceholder')}
                    />
                  </div>
                  <span
                    className="hi0-fusion-hero__voice-hint"
                    title={t('fusion.panel.voiceShortcutHint')}
                  >
                    <Mic size={12} aria-hidden="true" />
                    <kbd className="hi0-fusion-kbd">⌃⌥Space</kbd>
                  </span>
                  <IconButton
                    size="sm"
                    variant="primary"
                    type="submit"
                    disabled={!heroPrompt.trim()}
                    aria-label={t('fusion.orb.quickPromptSend')}
                    title={t('fusion.orb.quickPromptSend')}
                  >
                    <ArrowUp size={14} aria-hidden="true" />
                  </IconButton>
                </form>

                {!hasWorks ? (
                  <div className="hi0-fusion-empty-extras" data-testid="fusion-works-empty">
                    <div className="hi0-fusion-starter-row">
                      {(
                        [
                          t('fusion.panel.starterFlights'),
                          t('fusion.panel.starterReceipts'),
                          t('fusion.panel.starterPriceWatch'),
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
                    <p className="hi0-fusion-trust-line">{t('fusion.panel.trustPromise')}</p>
                  </div>
                ) : null}
              </section>

              {hasWorks ? (
                <section className="hi0-fusion-gallery" aria-label={t('fusion.panel.recentWorks')}>
                  <div className="hi0-fusion-gallery__head">
                    <h2 className="hi0-fusion-gallery__title">{t('fusion.panel.recentWorks')}</h2>
                    <search className="hi0-fusion-gallery__search">
                      <Search
                        size={13}
                        className="hi0-fusion-gallery__search-icon"
                        aria-hidden="true"
                      />
                      <Input
                        type="search"
                        label={t('fusion.panel.searchPlaceholder')}
                        hideLabel
                        className="hi0-fusion-gallery__search-input"
                        value={searchQuery}
                        onChange={(ev) => setSearchQuery(ev.target.value)}
                        placeholder={t('fusion.panel.searchPlaceholder')}
                      />
                    </search>
                  </div>

                  {filteredArtifacts.length === 0 ? (
                    <div className="hi0-fusion-no-matches">
                      <p>{t('fusion.panel.noSearchMatches', { query: searchQuery.trim() })}</p>
                      <Button size="sm" variant="ghost" onClick={() => setSearchQuery('')}>
                        {t('fusion.panel.clearSearch')}
                      </Button>
                    </div>
                  ) : (
                    <div className="hi0-fusion-works-grid" data-testid="fusion-works-grid">
                      {filteredArtifacts.map((item) => {
                        const thumbSrc = buildAuthenticatedArtifactThumbUrl(item);
                        const showThumb = Boolean(thumbSrc) && !failedThumbIds.has(item.id);
                        const isLoaded = loadedThumbIds.has(item.id);
                        const age = formatRelativeAge(item.updatedAt);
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
                              {age ? <span className="hi0-fusion-work-card__sub">{age}</span> : null}
                            </div>
                          </ChromeButton>
                        );
                      })}
                    </div>
                  )}
                </section>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="hi0-fusion-chat-stage">
            <div className="hi0-fusion-chat-column">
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
          </div>
        )}
      </main>
    </div>
  );
}
