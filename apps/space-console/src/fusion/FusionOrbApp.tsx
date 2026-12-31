import './fusion-shell.css';
import type { FusionCorner, FusionPanelTab } from '@hi0/protocol';
import { normalizeFusionCorner } from '@hi0/protocol';
import {
  ArrowUp,
  ArrowUpRight,
  ExternalLink,
  Eye,
  EyeOff,
  Keyboard,
  LayoutGrid,
  X,
} from 'lucide-react';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type DragEvent as ReactDragEvent,
  type FormEvent,
} from 'react';
import { useI18n } from '../i18n';
import { hubFetch } from '../lib/hub-auth';
import { hubMutate } from '../lib/hub-mutation';
import { useHubStatusAppSlice, useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { ChromeButton, IconButton, Input } from '../ui';
import {
  disposePreUnlockedAudioContext,
  preUnlockAudioContext,
} from '../managed-agent/live-audio-preunlock';
import type {
  LiveVoiceRuntimeController,
  LiveVoiceRuntimeState,
} from '../managed-agent/LiveVoiceRuntimeBridge';
import {
  createVoiceLevelChannel,
  type LiveVoiceCaption,
} from '../managed-agent/live-voice-preferences';
import { DEFAULT_LIVE_SUBTITLE_STYLE } from '../managed-agent/live-subtitle-style';
import { useDocumentTheme } from '../lib/use-document-theme';
import { useManagedAgentActions, useManagedAgentShell } from '../managed-agent/useManagedAgent';
import type { ZeroOrbState, ZeroSpiritOrb } from '../managed-agent/ZeroSpiritOrb';
import { useFusionControlEvents, type FusionArtifactArrival } from './useFusionControlEvents';

const LazyHostBrowserViewport = lazy(() =>
  import('../components/HostBrowserViewport').then((m) => ({ default: m.HostBrowserViewport })),
);
const LazyLiveVoiceRuntimeBridge = lazy(() =>
  import('../managed-agent/LiveVoiceRuntimeBridge').then((m) => ({
    default: m.LiveVoiceRuntimeBridge,
  })),
);

const INITIAL_VOICE_STATE: LiveVoiceRuntimeState = {
  active: false,
  status: 'idle',
  voiceLevelChannel: createVoiceLevelChannel(0),
  hasAssistantCaption: false,
  turnTranscript: null,
  error: null,
  errorCode: null,
  playbackBlocked: false,
  silentMode: false,
  recentToolCall: null,
  liveActivityPhase: 'idle',
  bootstrapSignal: {
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
    micDeniedAt: null,
  },
};

function resolveFusionOrbState(input: {
  configured: boolean;
  isRunning: boolean;
  hasError: boolean;
  needsYou: boolean;
  isComposing: boolean;
  isSpeaking: boolean;
  liveVoiceActive: boolean;
}): ZeroOrbState {
  if (input.needsYou) return 'needs_you';
  if (input.hasError) return 'error';
  if (input.isSpeaking) return 'speaking';
  if (input.isRunning) return 'acting';
  if (input.isComposing || input.liveVoiceActive) return 'composing';
  if (!input.configured) return 'dormant';
  return 'idle';
}

interface FusionOrbAppProps {
  initialCorner: FusionCorner;
  OrbComponent: ComponentType<ComponentProps<typeof ZeroSpiritOrb>>;
}

function openFusionNativeWindow(opts: {
  kind: 'artifact' | 'browser' | 'wayland' | 'panel' | 'classic';
  windowId: string;
  title: string;
  urlPath: string;
  width?: number;
  height?: number;
  activeAiControl?: boolean;
}) {
  const bridge = window.hi0Native?.fusion;
  if (bridge) {
    bridge.openWindow(opts);
    return;
  }
  window.open(opts.urlPath, '_blank', 'noopener');
}

function openFusionPanel(tab: FusionPanelTab = 'chat') {
  const bridge = window.hi0Native?.fusion;
  if (bridge) {
    bridge.togglePanel(tab);
    return;
  }
  window.open(`/?fusion=panel&tab=${encodeURIComponent(tab)}`, '_blank', 'noopener');
}

function TaskRingHalo({
  count,
  alertTone,
}: {
  count: number;
  alertTone: 'warning' | 'danger' | null;
}) {
  if (alertTone) {
    return (
      <svg className="hi0-fusion-task-halo" viewBox="0 0 74 74" aria-hidden="true">
        <circle
          cx="37"
          cy="37"
          r="33.5"
          fill="none"
          strokeWidth="2.5"
          strokeDasharray="192 20"
          strokeLinecap="round"
          className="hi0-fusion-task-halo__seg"
          data-seg={alertTone}
        />
      </svg>
    );
  }
  const clamped = Math.min(3, Math.max(0, count));
  if (clamped === 0) return null;
  const circumference = 2 * Math.PI * 33.5;
  const gap = clamped === 1 ? 26 : 12;
  const arcLen = Math.max(12, circumference / clamped - gap);

  return (
    <svg className="hi0-fusion-task-halo" viewBox="0 0 74 74" aria-hidden="true">
      {Array.from({ length: clamped }, (_, idx) => {
        const offset = -(idx * (circumference / clamped));
        return (
          <circle
            key={idx}
            cx="37"
            cy="37"
            r="33.5"
            fill="none"
            strokeWidth="2.4"
            strokeDasharray={`${arcLen.toFixed(1)} ${(circumference - arcLen).toFixed(1)}`}
            strokeDashoffset={offset.toFixed(1)}
            strokeLinecap="round"
            className="hi0-fusion-task-halo__seg"
            data-seg={String(idx + 1)}
          />
        );
      })}
    </svg>
  );
}

/**
 * Layer 1 of Hi0 Native Fusion (`/?fusion=orb`).
 * Transparent, borderless corner Spirit Orb + Dynamic Island + attached `passivePreview=1` Live Viewport.
 * Reuses the real `ZeroSpiritOrb`, `useLiveDuplexVoice` (`gemini-live-duplex-1` + `gemini-helium` + 140ms AudioWorklet),
 * `useManagedAgentShell`, and `HostBrowserViewport` with zero parallel fake UI.
 */
export function FusionOrbApp({ initialCorner, OrbComponent }: FusionOrbAppProps) {
  const { t } = useI18n();
  const docTheme = useDocumentTheme();
  useHubStatusPollingLifecycle(true);
  const hubStatus = useHubStatusAppSlice();
  const managed = useManagedAgentShell(true);
  const managedActions = useManagedAgentActions();

  const [corner, setCorner] = useState<FusionCorner>(
    () => window.hi0Native?.fusion?.corner ?? initialCorner,
  );
  const [viewportOpen, setViewportOpen] = useState(false);
  const [viewportDismissedByUser, setViewportDismissedByUser] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [dropActive, setDropActive] = useState(false);
  const [browserTabTitle, setBrowserTabTitle] = useState<string>('');
  const [browserHasActiveTab, setBrowserHasActiveTab] = useState(false);

  const stackRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const voiceControllerRef = useRef<LiveVoiceRuntimeController | null>(null);
  const preUnlockedAudioCtxRef = useRef<AudioContext | null>(null);
  const pendingVoiceToggleRef = useRef(false);

  const [voiceMounted, setVoiceMounted] = useState(false);
  const [liveVoice, setLiveVoice] = useState<LiveVoiceRuntimeState>(INITIAL_VOICE_STATE);
  const [userCaption, setUserCaption] = useState<LiveVoiceCaption | null>(null);

  useEffect(() => {
    return () => {
      disposePreUnlockedAudioContext(preUnlockedAudioCtxRef);
    };
  }, []);

  const toggleLiveVoice = useCallback(() => {
    preUnlockAudioContext(preUnlockedAudioCtxRef);
    const ctrl = voiceControllerRef.current;
    if (ctrl) {
      ctrl.toggle();
      return;
    }
    pendingVoiceToggleRef.current = true;
    setVoiceMounted(true);
  }, []);

  const handleVoiceBridgeReady = useCallback((controller: LiveVoiceRuntimeController) => {
    if (pendingVoiceToggleRef.current) {
      pendingVoiceToggleRef.current = false;
      controller.toggle();
    }
  }, []);

  const openArtifactInNativeWindow = useCallback((artifact: FusionArtifactArrival) => {
    openFusionNativeWindow({
      kind: 'artifact',
      windowId: `artifact:${artifact.artifactId}`,
      title: artifact.title,
      urlPath: `/?artifact=${encodeURIComponent(artifact.artifactId)}&nativeWindow=1`,
      width: 1120,
      height: 760,
    });
  }, []);

  const control = useFusionControlEvents({
    clientId: 'fusion-orb',
    onOpenSettingsRequested: () => openFusionPanel('settings'),
  });

  const activeSessionId = managed.mainSessionId ?? managed.activeSession?.id ?? null;

  const runningSessions = useMemo(
    () => managed.sessions.filter((s) => s.status === 'running'),
    [managed.sessions],
  );
  const activeTaskCount = runningSessions.length;

  const needsHuman =
    control.controlState === 'AWAITING_HUMAN' ||
    managed.sessions.some((s) => s.status === 'waiting_human' || s.status === 'waiting_question');

  const hasError =
    Boolean(liveVoice.error) ||
    Boolean(managed.lastError) ||
    managed.sessions.some((s) => s.status === 'error');

  const alertTone: 'warning' | 'danger' | null = needsHuman ? 'warning' : hasError ? 'danger' : null;

  const orbState = useMemo(
    () =>
      resolveFusionOrbState({
        configured: managed.configured,
        isRunning: activeTaskCount > 0 || Boolean(control.agentActivity),
        hasError,
        needsYou: needsHuman,
        isComposing: composerOpen || liveVoice.status === 'listening' || liveVoice.status === 'connecting',
        isSpeaking: liveVoice.status === 'speaking',
        liveVoiceActive: liveVoice.active,
      }),
    [
      activeTaskCount,
      composerOpen,
      control.agentActivity,
      hasError,
      liveVoice.active,
      liveVoice.status,
      managed.configured,
      needsHuman,
    ],
  );

  // Auto-show the compact passive Live Viewport while AI actively operates the browser (unless user collapsed it)
  useEffect(() => {
    const aiWorkingInBrowser =
      control.controlState === 'AGENT_CONTROL' &&
      (liveVoice.liveActivityPhase === 'browsing' ||
        Boolean(control.agentActivity) ||
        activeTaskCount > 0);
    if (aiWorkingInBrowser && browserHasActiveTab && !viewportDismissedByUser) {
      setViewportOpen(true);
    }
    if (!aiWorkingInBrowser && !browserHasActiveTab) {
      setViewportDismissedByUser(false);
    }
  }, [
    activeTaskCount,
    browserHasActiveTab,
    control.agentActivity,
    control.controlState,
    liveVoice.liveActivityPhase,
    viewportDismissedByUser,
  ]);

  // Poll lightweight browser status only while tasks/voice are active to detect live tabs
  useEffect(() => {
    if (!liveVoice.active && activeTaskCount === 0 && !viewportOpen) return;
    let stopped = false;
    const probe = async () => {
      try {
        const res = await hubFetch('/api/browser/status');
        if (!res.ok || stopped) return;
        const data = (await res.json()) as {
          ok?: boolean;
          running?: boolean;
          tabCount?: number;
          activeTitle?: string;
        };
        if (stopped) return;
        const hasTabs = Boolean(data.running && (data.tabCount ?? 0) > 0);
        setBrowserHasActiveTab(hasTabs);
        if (typeof data.activeTitle === 'string' && data.activeTitle.trim()) {
          setBrowserTabTitle(data.activeTitle.trim());
        }
      } catch {
        // Non-fatal probe error
      }
    };
    void probe();
    const timer = window.setInterval(() => void probe(), 2_500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [activeTaskCount, liveVoice.active, viewportOpen]);

  // Listen for native shell commands (global hotkey ⌃⌥Space, native right-click menu, menubar)
  useEffect(() => {
    const onNativeCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: string; corner?: string; tab?: string }>).detail;
      if (!detail?.command) return;
      switch (detail.command) {
        case 'toggle-voice':
          toggleLiveVoice();
          break;
        case 'toggle-viewport':
          setViewportOpen((prev) => {
            const next = !prev;
            setViewportDismissedByUser(!next);
            return next;
          });
          break;
        case 'open-composer':
          setComposerOpen(true);
          window.setTimeout(() => inputRef.current?.focus(), 40);
          break;
        case 'set-corner':
          if (detail.corner) {
            setCorner(normalizeFusionCorner(detail.corner));
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener('hi0-fusion-command', onNativeCommand);
    return () => window.removeEventListener('hi0-fusion-command', onNativeCommand);
  }, [toggleLiveVoice]);

  const activeCaption = liveVoice.turnTranscript?.assistantText
    ? { text: liveVoice.turnTranscript.assistantText, role: 'assistant' as const }
    : userCaption?.text
      ? { text: userCaption.text, role: 'user' as const }
      : liveVoice.turnTranscript?.userText
        ? { text: liveVoice.turnTranscript.userText, role: 'user' as const }
        : null;

  const showIsland =
    liveVoice.active ||
    activeTaskCount > 0 ||
    Boolean(control.agentActivity) ||
    Boolean(alertTone) ||
    composerOpen ||
    dropActive ||
    Boolean(control.latestArtifact);

  // Sync tight physical bounding box to native transparent NSPanel so desktop clicks pass through cleanly
  useLayoutEffect(() => {
    const el = stackRef.current;
    const bridge = window.hi0Native?.fusion;
    if (!el || !bridge) return;

    const pushBounds = () => {
      const rect = el.getBoundingClientRect();
      const pad = 28;
      bridge.setOrbBounds({
        width: Math.ceil(rect.width + pad),
        height: Math.ceil(rect.height + pad),
        corner,
      });
    };
    pushBounds();
    const ro = new ResizeObserver(pushBounds);
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    activeCaption?.text,
    activeTaskCount,
    alertTone,
    composerOpen,
    control.latestArtifact,
    corner,
    dropActive,
    showIsland,
    viewportOpen,
  ]);

  const handleSubmitQuickPrompt = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      const text = draftText.trim();
      if (!text) return;
      setDraftText('');
      setComposerOpen(false);
      if (liveVoice.active && voiceControllerRef.current?.sendTextTurn(text)) {
        return;
      }
      await managedActions.sendPrompt(text, 'auto', { sessionId: activeSessionId });
    },
    [activeSessionId, draftText, liveVoice.active, managedActions],
  );

  const handleExpandBrowserWindow = useCallback(() => {
    openFusionNativeWindow({
      kind: 'browser',
      windowId: 'browser',
      title: browserTabTitle || t('fusion.browser.title'),
      urlPath: '/?fusion=browser',
      width: 1220,
      height: 820,
      activeAiControl: control.controlState === 'AGENT_CONTROL',
    });
  }, [browserTabTitle, control.controlState, t]);

  const handleOrbDrop = useCallback(
    async (ev: ReactDragEvent) => {
      ev.preventDefault();
      setDropActive(false);
      const files = Array.from(ev.dataTransfer.files ?? []);
      if (files.length > 0) {
        const form = new FormData();
        for (const f of files) {
          form.append('file', f, f.name);
        }
        try {
          const res = await hubMutate('/api/space/upload', {
            method: 'POST',
            init: { body: form },
          });
          if (res.ok) {
            const names = files.map((f) => f.name).join(', ');
            await managedActions.sendPrompt(
              `Handle dropped workspace file(s): ${names}`,
              'auto',
              { sessionId: activeSessionId },
            );
          }
        } catch {
          // Upload failure is non-fatal
        }
        return;
      }
      const rawUrl = (
        ev.dataTransfer.getData('text/uri-list') ||
        ev.dataTransfer.getData('text/plain') ||
        ''
      ).trim();
      if (/^https?:\/\//i.test(rawUrl)) {
        await managedActions.sendPrompt(`Open and inspect ${rawUrl}`, 'auto', {
          sessionId: activeSessionId,
        });
      }
    },
    [activeSessionId, managedActions],
  );

  const islandTitle = useMemo(() => {
    if (dropActive) return t('fusion.orb.dropHint');
    if (needsHuman) return control.takeoverReason || t('fusion.orb.needsHuman');
    if (hasError) return liveVoice.error || managed.lastError || t('fusion.orb.errorAlert');
    if (control.latestArtifact) return `${t('fusion.orb.artifactReady')} · ${control.latestArtifact.title}`;
    if (liveVoice.active) {
      if (liveVoice.status === 'speaking') return t('fusion.orb.speaking');
      if (liveVoice.status === 'connecting') return t('fusion.orb.connecting');
      return t('fusion.orb.listening');
    }
    if (activeTaskCount > 0) {
      return activeTaskCount === 1
        ? runningSessions[0]?.title || t('fusion.orb.working')
        : t('fusion.orb.tasksRunning', { count: String(activeTaskCount) });
    }
    return control.agentActivity || t('fusion.orb.working');
  }, [
    activeTaskCount,
    control.agentActivity,
    control.latestArtifact,
    control.takeoverReason,
    dropActive,
    hasError,
    liveVoice.active,
    liveVoice.error,
    liveVoice.status,
    managed.lastError,
    needsHuman,
    runningSessions,
    t,
  ]);

  const orbAriaLabel = liveVoice.active ? t('fusion.orb.stopVoice') : t('fusion.orb.clickToTalk');

  return (
    <div
      className="hi0-fusion-orb-root"
      data-corner={corner}
      data-testid="fusion-orb-root"
      onDragOver={(ev) => {
        ev.preventDefault();
        if (!dropActive) setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(ev) => void handleOrbDrop(ev)}
    >
      <div className="hi0-fusion-orb-stack" ref={stackRef}>
        {activeCaption ? (
          <div
            className="hi0-fusion-subtitle"
            data-role={activeCaption.role}
            data-testid="fusion-live-subtitle"
          >
            {activeCaption.text}
          </div>
        ) : null}

        {viewportOpen ? (
          <section
            className="hi0-fusion-live-viewport"
            aria-label={t('fusion.orb.liveViewportTitle')}
            data-testid="fusion-live-viewport"
          >
            <header className="hi0-fusion-live-viewport__head">
              <span className="hi0-fusion-live-viewport__title">
                <span className="hi0-fusion-live-viewport__dot" />
                <span>{browserTabTitle || t('fusion.orb.liveViewportTitle')}</span>
              </span>
              <span className="hi0-fusion-live-viewport__actions">
                <IconButton
                  size="sm"
                  variant="ghost"
                  aria-label={t('fusion.orb.expandWindow')}
                  title={t('fusion.orb.expandWindow')}
                  onClick={handleExpandBrowserWindow}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                </IconButton>
                <IconButton
                  size="sm"
                  variant="ghost"
                  aria-label={t('fusion.orb.collapseViewport')}
                  title={t('fusion.orb.collapseViewport')}
                  onClick={() => {
                    setViewportOpen(false);
                    setViewportDismissedByUser(true);
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </IconButton>
              </span>
            </header>
            <div className="hi0-fusion-live-viewport__canvas">
              <Suspense fallback={null}>
                <LazyHostBrowserViewport
                  interactive={false}
                  passivePreview
                  clientId="fusion-mini-preview"
                  reconnectWakeKey={control.controlState}
                  onStateChange={(st) => {
                    const active = st.tabs?.find((tb) => tb.id === st.activeTabId) ?? st.tabs?.[0];
                    if (active?.title) setBrowserTabTitle(active.title);
                    setBrowserHasActiveTab(Boolean(st.tabs && st.tabs.length > 0));
                  }}
                />
              </Suspense>
            </div>
          </section>
        ) : null}

        <div className="hi0-fusion-orb-row">
          {showIsland ? (
            <div
              className="hi0-fusion-island"
              data-tone={alertTone ?? 'normal'}
              data-testid="fusion-dynamic-island"
            >
              {composerOpen ? (
                <form className="hi0-fusion-composer-form" onSubmit={(ev) => void handleSubmitQuickPrompt(ev)}>
                  <Input
                    ref={inputRef}
                    label={t('fusion.orb.quickPromptPlaceholder')}
                    hideLabel
                    className="hi0-fusion-composer-input"
                    value={draftText}
                    onChange={(ev) => setDraftText(ev.target.value)}
                    placeholder={t('fusion.orb.quickPromptPlaceholder')}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Escape') {
                        ev.preventDefault();
                        setComposerOpen(false);
                      }
                    }}
                  />
                  <IconButton
                    size="sm"
                    aria-label={t('fusion.orb.quickPromptSend')}
                    title={t('fusion.orb.quickPromptSend')}
                    type="submit"
                  >
                    <ArrowUp size={13} aria-hidden="true" />
                  </IconButton>
                </form>
              ) : (
                <>
                  <div className="hi0-fusion-island__text">
                    <span className="hi0-fusion-island__label">{islandTitle}</span>
                    {control.agentActivity && control.agentActivity !== islandTitle ? (
                      <span className="hi0-fusion-island__sub">{control.agentActivity}</span>
                    ) : null}
                  </div>
                  <div className="hi0-fusion-island__actions">
                    {control.latestArtifact ? (
                      <ChromeButton
                        onClick={() => {
                          const art = control.latestArtifact;
                          if (!art) return;
                          control.clearLatestArtifact();
                          openArtifactInNativeWindow(art);
                        }}
                      >
                        <ArrowUpRight size={12} aria-hidden="true" />
                        <span>{t('fusion.orb.openArtifact')}</span>
                      </ChromeButton>
                    ) : null}
                    <IconButton
                      size="sm"
                      variant="ghost"
                      aria-label={t('fusion.orb.quickPromptToggle')}
                      title={t('fusion.orb.quickPromptToggle')}
                      onClick={() => {
                        setComposerOpen(true);
                        window.setTimeout(() => inputRef.current?.focus(), 40);
                      }}
                    >
                      <Keyboard size={13} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      size="sm"
                      variant="ghost"
                      aria-label={t('fusion.orb.toggleViewport')}
                      title={t('fusion.orb.toggleViewport')}
                      onClick={() => {
                        setViewportOpen((prev) => {
                          const next = !prev;
                          setViewportDismissedByUser(!next);
                          return next;
                        });
                      }}
                    >
                      {viewportOpen ? <EyeOff size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
                    </IconButton>
                    <IconButton
                      size="sm"
                      variant="ghost"
                      aria-label={t('fusion.orb.openPanel')}
                      title={t('fusion.orb.openPanel')}
                      onClick={() => openFusionPanel('chat')}
                    >
                      <LayoutGrid size={13} aria-hidden="true" />
                    </IconButton>
                  </div>
                </>
              )}
            </div>
          ) : null}

          <ChromeButton
            className="hi0-fusion-orb-btn"
            data-drop-active={dropActive ? 'true' : 'false'}
            data-voice-active={liveVoice.active ? 'true' : 'false'}
            data-active-tasks={String(activeTaskCount)}
            data-testid="fusion-spirit-orb-btn"
            aria-label={orbAriaLabel}
            title={orbAriaLabel}
            onClick={(ev) => {
              if (ev.metaKey || ev.altKey) {
                openFusionPanel('chat');
                return;
              }
              if (!managed.configured) {
                openFusionPanel('settings');
                return;
              }
              toggleLiveVoice();
            }}
            onContextMenu={(ev) => {
              ev.preventDefault();
              if (window.hi0Native?.fusion) {
                window.hi0Native.fusion.showOrbContextMenu({
                  voiceActive: liveVoice.active,
                  liveViewportOpen: viewportOpen,
                  corner,
                  activeTaskCount,
                });
              } else {
                openFusionPanel('chat');
              }
            }}
          >
            <TaskRingHalo count={activeTaskCount} alertTone={alertTone} />
            <span className="hi0-fusion-orb-shell">
              <OrbComponent
                state={orbState}
                voiceLevelChannel={liveVoice.voiceLevelChannel}
                liveVoiceActive={liveVoice.active}
                backdropOccluded={!hubStatus.loaded}
              />
            </span>
          </ChromeButton>
        </div>
      </div>
      {voiceMounted ? (
        <Suspense fallback={null}>
          <LazyLiveVoiceRuntimeBridge
            sessionId={activeSessionId}
            configured={managed.configured}
            onOpenAgentSettings={() => openFusionPanel('settings')}
            onDesktopSpawned={() => {
              if (!viewportDismissedByUser) {
                setViewportOpen(true);
              }
            }}
            controllerRef={voiceControllerRef}
            preUnlockedAudioCtxRef={preUnlockedAudioCtxRef}
            onStateChange={setLiveVoice}
            onReady={handleVoiceBridgeReady}
            watchBootstrapUserCaption
            onBootstrapUserCaption={setUserCaption}
            visible={false}
            ambientProps={{
              active: false,
              status: liveVoice.status,
              voiceLevelChannel: liveVoice.voiceLevelChannel,
              originX: 0,
              originY: 0,
              anchor: corner,
              wakePulseSeq: 0,
              docTheme,
              usePortal: false,
            }}
            subtitleProps={{
              active: false,
              style: DEFAULT_LIVE_SUBTITLE_STYLE,
              docTheme,
              usePortal: false,
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
