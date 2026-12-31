import './fusion-shell.css';
import type {
  FusionCorner,
  TakeoverCredentialSaveOfferDto,
  WaitingOnYouDecisionCardDto,
} from '@hi0/protocol';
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
  type FormEvent,
} from 'react';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import { useDocumentTheme } from '../lib/use-document-theme';
import { useHubStatusPollingLifecycle } from '../stores/hub-status-store';
import { ChromeButton } from '../ui';
import {
  disposePreUnlockedAudioContext,
  preUnlockAudioContext,
} from '../managed-agent/live-audio-preunlock';
import type {
  LiveVoiceRuntimeController,
  LiveVoiceRuntimeState,
} from '../managed-agent/LiveVoiceRuntimeBridge';
import { DEFAULT_LIVE_SUBTITLE_STYLE } from '../managed-agent/live-subtitle-style';
import { useDesktopCustomization } from '../managed-agent/useDesktopCustomization';
import { useManagedAgentActions, useManagedAgentShell } from '../managed-agent/useManagedAgent';
import type { ZeroSpiritOrb } from '../managed-agent/ZeroSpiritOrb';
import type { FusionBudgetCheckpoint } from './FusionDecisionCapsule';
import { FusionDynamicIsland } from './FusionDynamicIsland';
import { FusionLiveSubtitle } from './FusionLiveSubtitle';
import { FusionLiveViewportCard } from './FusionLiveViewportCard';
import { FusionMultiTaskPopover } from './FusionMultiTaskPopover';
import {
  FUSION_FOCUS_SESSION_STORAGE_KEY,
  FusionTaskRingHalo,
  getFusionBridge,
  hasActiveDecisionCapsule,
  INITIAL_FUSION_VOICE_STATE,
  openFusionHomeWindow,
  openFusionNativeWindow,
  openFusionSettingsWindow,
  resolveFusionOrbState,
  useAnimatedPresence,
} from './fusion-orb-helpers';
import { useFusionControlEvents, type FusionArtifactArrival } from './useFusionControlEvents';
import { useFusionOrbInteractions } from './useFusionOrbInteractions';
import { useFusionOrbLifecycle } from './useFusionOrbLifecycle';

const LazyHostBrowserViewport = lazy(() =>
  import('../components/HostBrowserViewport').then((m) => ({ default: m.HostBrowserViewport })),
);
const LazyLiveVoiceRuntimeBridge = lazy(() =>
  import('../managed-agent/LiveVoiceRuntimeBridge').then((m) => ({
    default: m.LiveVoiceRuntimeBridge,
  })),
);

const VOICE_PREWARM_IDLE_MS = 1_200;

interface FusionOrbAppProps {
  initialCorner: FusionCorner;
  OrbComponent: ComponentType<ComponentProps<typeof ZeroSpiritOrb>>;
}

/**
 * Layer 1 of Hi0 Native Fusion (`/?fusion=orb`).
 * Transparent, borderless corner Spirit Orb + Dynamic Island + attached `passivePreview=1` Live Viewport.
 * Reuses the real `ZeroSpiritOrb`, `useLiveDuplexVoice`, `useManagedAgentShell`, and `HostBrowserViewport`.
 */
export function FusionOrbApp({ initialCorner, OrbComponent }: FusionOrbAppProps) {
  const { t } = useI18n();
  const docTheme = useDocumentTheme();
  useHubStatusPollingLifecycle(true);
  const desktop = useDesktopCustomization(true);
  const managed = useManagedAgentShell(true);
  const managedActions = useManagedAgentActions();

  const [corner, setCorner] = useState<FusionCorner>(
    () => window.hi0Native?.fusion?.corner ?? initialCorner,
  );
  const [viewportOpen, setViewportOpen] = useState(false);
  const [viewportDismissedByUser, setViewportDismissedByUser] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [tasksPopoverOpen, setTasksPopoverOpen] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [dropError, setDropError] = useState<string | null>(null);
  const [orbHovered, setOrbHovered] = useState(false);
  const [voiceWakePulse, setVoiceWakePulse] = useState(0);
  const [voiceMounted, setVoiceMounted] = useState(false);
  const [liveVoice, setLiveVoice] = useState<LiveVoiceRuntimeState>(INITIAL_FUSION_VOICE_STATE);

  const stackRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const voiceControllerRef = useRef<LiveVoiceRuntimeController | null>(null);
  const preUnlockedAudioCtxRef = useRef<AudioContext | null>(null);
  const pendingVoiceToggleRef = useRef(false);

  useEffect(() => () => disposePreUnlockedAudioContext(preUnlockedAudioCtxRef), []);

  // Prewarm LiveVoiceRuntimeBridge lazy chunk during idle 1.2s after mount without opening audio/mic
  useEffect(() => {
    if (voiceMounted) return;
    const timer = window.setTimeout(() => {
      void import('../managed-agent/LiveVoiceRuntimeBridge').catch(() => {});
    }, VOICE_PREWARM_IDLE_MS);
    return () => window.clearTimeout(timer);
  }, [voiceMounted]);

  // Sync active voice state to native shell so macOS offline wake-word pauses during live duplex voice
  useEffect(() => {
    const bridge = getFusionBridge();
    bridge?.setVoiceActive?.(liveVoice.active);
    return () => {
      if (liveVoice.active) bridge?.setVoiceActive?.(false);
    };
  }, [liveVoice.active]);

  useEffect(() => () => getFusionBridge()?.blurOrbComposer?.(), []);

  const toggleLiveVoice = useCallback(() => {
    setComposerOpen(false);
    getFusionBridge()?.blurOrbComposer?.();
    preUnlockAudioContext(preUnlockedAudioCtxRef);
    setVoiceWakePulse((n) => n + 1);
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

  const toggleViewport = useCallback(() => {
    setViewportOpen((prev) => {
      const next = !prev;
      setViewportDismissedByUser(!next);
      return next;
    });
  }, []);

  const control = useFusionControlEvents({
    clientId: 'fusion-orb',
    onOpenSettingsRequested: () => openFusionSettingsWindow(),
  });

  const activeSessionId = managed.mainSessionId ?? managed.activeSession?.id ?? null;
  const runningSessions = useMemo(
    () => managed.sessions.filter((s) => s.status === 'running'),
    [managed.sessions],
  );
  const activeTaskCount = runningSessions.length;
  const waitingQuestionSession = useMemo(
    () => managed.sessions.find((s) => s.status === 'waiting_question') ?? null,
    [managed.sessions],
  );
  const needsHuman =
    control.controlState === 'AWAITING_HUMAN' ||
    managed.sessions.some((s) => s.status === 'waiting_human' || s.status === 'waiting_question');
  const hasError =
    Boolean(liveVoice.error) ||
    Boolean(managed.lastError) ||
    Boolean(dropError) ||
    managed.sessions.some((s) => s.status === 'error');
  const alertTone: 'warning' | 'danger' | null =
    control.budgetCheckpoint || control.pendingDecisionCard || needsHuman
      ? 'warning'
      : hasError
        ? 'danger'
        : null;

  const handleAutoOpenViewport = useCallback(() => setViewportOpen(true), []);
  const handleResetViewportDismissed = useCallback(() => setViewportDismissedByUser(false), []);
  const handleClearDropError = useCallback(() => setDropError(null), []);
  const handleTasksEmptied = useCallback(() => setTasksPopoverOpen(false), []);

  const lifecycle = useFusionOrbLifecycle({
    controlState: control.controlState,
    agentActivity: control.agentActivity,
    latestArtifact: control.latestArtifact,
    clearLatestArtifact: control.clearLatestArtifact,
    vaultSaveOffer: control.vaultSaveOffer,
    clearVaultSaveOffer: control.clearVaultSaveOffer,
    budgetCheckpoint: control.budgetCheckpoint,
    pendingDecisionCard: control.pendingDecisionCard,
    runningSessions,
    hasError,
    needsHuman,
    liveVoiceActive: liveVoice.active,
    liveActivityPhase: liveVoice.liveActivityPhase,
    viewportOpen,
    viewportDismissedByUser,
    dropError,
    fallbackWorkingLabel: t('fusion.orb.working'),
    onAutoOpenViewport: handleAutoOpenViewport,
    onResetViewportDismissed: handleResetViewportDismissed,
    onClearDropError: handleClearDropError,
    onTasksEmptied: handleTasksEmptied,
  });

  const { clearDoneBeat } = lifecycle;
  const openComposer = useCallback(() => {
    setTasksPopoverOpen(false);
    clearDoneBeat();
    setComposerOpen(true);
    getFusionBridge()?.focusOrbComposer?.();
    window.setTimeout(() => inputRef.current?.focus(), 40);
  }, [clearDoneBeat]);

  const closeComposer = useCallback(() => {
    setComposerOpen(false);
    getFusionBridge()?.blurOrbComposer?.();
  }, []);

  const uploadDroppedFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const form = new FormData();
      for (const f of files) form.append('file', f, f.name);
      try {
        const res = await hubMutate('/api/space/upload', { method: 'POST', init: { body: form } });
        if (!res.ok) {
          setDropError(res.error || t('fusion.orb.dropUploadFailed'));
          return;
        }
        setDropError(null);
        const names = files.map((f) => f.name).join(', ');
        await managedActions.sendPrompt(t('fusion.orb.dropFilesPrompt', { names }), 'auto', {
          sessionId: activeSessionId,
        });
      } catch (err) {
        setDropError(err instanceof Error ? err.message : t('fusion.orb.dropUploadFailed'));
      }
    },
    [activeSessionId, managedActions, t],
  );

  const sendDroppedPrompt = useCallback(
    async (prompt: string) => {
      await managedActions.sendPrompt(prompt, 'auto', { sessionId: activeSessionId });
    },
    [activeSessionId, managedActions],
  );

  const interactions = useFusionOrbInteractions({
    onToggleVoice: toggleLiveVoice,
    onToggleViewport: toggleViewport,
    onOpenComposer: openComposer,
    onSetCorner: setCorner,
    onHoverChange: setOrbHovered,
    onUploadFiles: uploadDroppedFiles,
    onSendDroppedPrompt: sendDroppedPrompt,
    onDropError: setDropError,
    formatUrlPrompt: useCallback((url: string) => t('fusion.orb.dropUrlPrompt', { url }), [t]),
    formatTextPrompt: useCallback((text: string) => t('fusion.orb.dropTextPrompt', { text }), [t]),
    formatTooLargeError: useCallback(
      (names: string) => t('fusion.orb.dropFileTooLarge', { names }),
      [t],
    ),
  });

  const dropTargetActive = interactions.systemDragActive || interactions.dropActive;

  const orbState = useMemo(
    () =>
      resolveFusionOrbState({
        configured: managed.configured,
        isRunning: activeTaskCount > 0 || Boolean(control.agentActivity),
        hasError,
        needsYou: Boolean(control.budgetCheckpoint || control.pendingDecisionCard || needsHuman),
        isComposing:
          dropTargetActive ||
          composerOpen ||
          liveVoice.status === 'listening' ||
          liveVoice.status === 'connecting',
        isSpeaking: liveVoice.status === 'speaking',
        liveVoiceActive: liveVoice.active,
      }),
    [
      activeTaskCount,
      composerOpen,
      control.agentActivity,
      control.budgetCheckpoint,
      control.pendingDecisionCard,
      dropTargetActive,
      hasError,
      liveVoice.active,
      liveVoice.status,
      managed.configured,
      needsHuman,
    ],
  );

  const decisionCapsuleInput = useMemo(
    () => ({
      budgetCheckpoint: control.budgetCheckpoint,
      pendingDecisionCard: control.pendingDecisionCard,
      needsHuman,
      takeoverReason: control.takeoverReason,
      vaultSaveOffer: lifecycle.visibleVaultSaveOffer,
      dropError,
      latestArtifact: control.latestArtifact,
      doneBeatTitle: lifecycle.doneBeatTitle,
    }),
    [
      control.budgetCheckpoint,
      control.latestArtifact,
      control.pendingDecisionCard,
      control.takeoverReason,
      dropError,
      lifecycle.doneBeatTitle,
      lifecycle.visibleVaultSaveOffer,
      needsHuman,
    ],
  );
  const hasDecisionCapsule = hasActiveDecisionCapsule(decisionCapsuleInput);

  // Auto-expand the Dynamic Island when a macOS system file/link drag starts (before cursor reaches orb);
  // bounds stay frozen once hovering over the expanded panel (`dropActiveRef`) so the drop target never jumps.
  const showIsland =
    liveVoice.active ||
    activeTaskCount > 0 ||
    Boolean(control.agentActivity) ||
    Boolean(alertTone) ||
    composerOpen ||
    dropTargetActive ||
    hasDecisionCapsule;
  const islandPresence = useAnimatedPresence(showIsland, 200);

  // Sync tight physical bounding box to native transparent NSPanel so desktop clicks pass through cleanly
  useLayoutEffect(() => {
    const el = stackRef.current;
    const bridge = getFusionBridge();
    if (!el || !bridge) return;
    const pushBounds = () => {
      if (interactions.dropActiveRef.current) return;
      const rect = el.getBoundingClientRect();
      bridge.setOrbBounds({
        width: Math.ceil(rect.width + 68),
        height: Math.ceil(rect.height + 68),
        corner,
      });
    };
    pushBounds();
    const ro = new ResizeObserver(pushBounds);
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    activeTaskCount,
    alertTone,
    composerOpen,
    corner,
    hasDecisionCapsule,
    interactions.dropActiveRef,
    islandPresence.rendered,
    liveVoice.assistantCaptionText,
    liveVoice.playbackBlocked,
    liveVoice.userCaptionText,
    showIsland,
    tasksPopoverOpen,
    viewportOpen,
  ]);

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

  const handleSubmitQuickPrompt = useCallback(
    async (ev: FormEvent) => {
      ev.preventDefault();
      const text = draftText.trim();
      if (!text) return;
      setDraftText('');
      closeComposer();
      if (liveVoice.active && voiceControllerRef.current?.sendTextTurn(text)) return;
      await managedActions.sendPrompt(text, 'auto', { sessionId: activeSessionId });
    },
    [activeSessionId, closeComposer, draftText, liveVoice.active, managedActions],
  );

  const handleExpandBrowserWindow = useCallback(() => {
    openFusionNativeWindow({
      kind: 'browser',
      windowId: 'browser',
      title: lifecycle.browserTabTitle || t('fusion.browser.title'),
      urlPath: '/?fusion=browser',
      width: 1220,
      height: 820,
      activeAiControl: control.controlState === 'AGENT_CONTROL',
    });
  }, [control.controlState, lifecycle.browserTabTitle, t]);

  const handleOpenSessionInChat = useCallback(
    (sessionId: string) => {
      setTasksPopoverOpen(false);
      managedActions.selectSession(sessionId, false);
      try {
        window.localStorage.setItem(
          FUSION_FOCUS_SESSION_STORAGE_KEY,
          JSON.stringify({ sessionId, ts: Date.now() }),
        );
      } catch {
        // Ignore storage quota errors
      }
      openFusionHomeWindow('chat');
    },
    [managedActions],
  );

  const handleOpenTakeoverView = useCallback(() => {
    if (waitingQuestionSession && control.controlState !== 'AWAITING_HUMAN') {
      handleOpenSessionInChat(waitingQuestionSession.id);
      return;
    }
    handleExpandBrowserWindow();
  }, [control.controlState, handleExpandBrowserWindow, handleOpenSessionInChat, waitingQuestionSession]);

  const { clearPendingDecisionCard, clearVaultSaveOffer, clearBudgetCheckpoint } = control;

  const handleRespondDecisionCard = useCallback(
    (card: WaitingOnYouDecisionCardDto, action: 'approve' | 'deny') => {
      clearPendingDecisionCard();
      void hubMutate(`/api/personal/decisions/${encodeURIComponent(card.cardId)}/resolve`, {
        method: 'POST',
        json: { sessionId: card.sessionId, action },
      }).catch(() => {});
    },
    [clearPendingDecisionCard],
  );

  const handleRespondVaultSaveOffer = useCallback(
    (offer: TakeoverCredentialSaveOfferDto, action: 'save' | 'dismiss') => {
      clearVaultSaveOffer();
      void hubMutate(`/api/personal/vault/offers/${encodeURIComponent(offer.offerId)}/resolve`, {
        method: 'POST',
        json: { action },
      }).catch(() => {});
    },
    [clearVaultSaveOffer],
  );

  const handleRespondBudgetCheckpoint = useCallback(
    (checkpoint: FusionBudgetCheckpoint, action: 'continue' | 'stop') => {
      clearBudgetCheckpoint();
      if (action === 'stop') void managedActions.cancel(checkpoint.sessionId ?? activeSessionId);
      void hubMutate(`/api/personal/decisions/${encodeURIComponent(checkpoint.checkpointId)}/resolve`, {
        method: 'POST',
        json: { sessionId: checkpoint.sessionId, action },
      })
        .then((res) => {
          if (!res.ok && res.status === 404 && action === 'continue') {
            return hubMutate('/api/personal/budget', {
              method: 'POST',
              json: { taskCheckpointUsd: Math.max(checkpoint.thresholdUsd, checkpoint.spentUsd) + 5 },
            });
          }
          return hubMutate('/api/personal/budget', { method: 'GET' });
        })
        .catch(() => {});
    },
    [activeSessionId, clearBudgetCheckpoint, managedActions],
  );

  const islandTitle = useMemo(() => {
    if (hasError) return liveVoice.error || managed.lastError || t('fusion.orb.errorAlert');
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
    hasError,
    liveVoice.active,
    liveVoice.error,
    liveVoice.status,
    managed.lastError,
    runningSessions,
    t,
  ]);

  const subtitleAssistantText = liveVoice.active
    ? (liveVoice.assistantCaptionText ?? liveVoice.turnTranscript?.assistantText ?? null)
    : null;
  const subtitleUserText = liveVoice.active
    ? (liveVoice.userCaptionText ?? liveVoice.turnTranscript?.userText ?? null)
    : null;
  const orbAriaLabel = interactions.dropActive
    ? t('fusion.orb.dropHint')
    : liveVoice.active
      ? t('fusion.orb.stopVoice')
      : t('fusion.orb.clickToTalk');

  return (
    <div
      className="hi0-fusion-orb-root"
      data-corner={corner}
      data-testid="fusion-orb-root"
      onDragEnter={interactions.handleDragEnter}
      onDragOver={interactions.handleDragOver}
      onDragLeave={interactions.handleDragLeave}
      onDrop={(ev) => void interactions.handleDrop(ev)}
    >
      <div className="hi0-fusion-orb-stack" ref={stackRef}>
        <FusionLiveSubtitle
          assistantText={subtitleAssistantText}
          userText={subtitleUserText}
          playbackBlocked={liveVoice.playbackBlocked}
          onResumeAudio={() => void voiceControllerRef.current?.resumeBlockedAudio()}
        />

        <FusionLiveViewportCard
          open={viewportOpen}
          corner={corner}
          title={lifecycle.browserTabTitle}
          aiActive={control.controlState === 'AGENT_CONTROL' && Boolean(control.agentActivity)}
          onExpandBrowser={handleExpandBrowserWindow}
          onCollapse={() => {
            setViewportOpen(false);
            setViewportDismissedByUser(true);
          }}
        >
          <Suspense fallback={null}>
            <LazyHostBrowserViewport
              interactive={false}
              passivePreview
              clientId="fusion-mini-preview"
              reconnectWakeKey={control.controlState}
              onStateChange={(st) => {
                const active = st.tabs?.find((tb) => tb.id === st.activeTabId) ?? st.tabs?.[0];
                if (active?.title) lifecycle.setBrowserTabTitle(active.title);
                lifecycle.setBrowserHasActiveTab(Boolean(st.tabs && st.tabs.length > 0));
              }}
            />
          </Suspense>
        </FusionLiveViewportCard>

        <FusionMultiTaskPopover
          open={tasksPopoverOpen}
          corner={corner}
          sessions={runningSessions}
          onViewInChat={handleOpenSessionInChat}
          onCancelSession={(sid) => void managedActions.cancel(sid)}
          onClose={() => setTasksPopoverOpen(false)}
        />

        <div className="hi0-fusion-orb-row">
          <FusionDynamicIsland
            rendered={islandPresence.rendered}
            exiting={islandPresence.exiting}
            alertTone={alertTone}
            dropTargetActive={dropTargetActive}
            dropHoverActive={interactions.dropActive}
            composerOpen={composerOpen}
            draftText={draftText}
            inputRef={inputRef}
            hasDecisionCapsule={hasDecisionCapsule}
            decisionCapsuleInput={decisionCapsuleInput}
            liveVoiceActive={liveVoice.active}
            browserHasActiveTab={lifecycle.browserHasActiveTab}
            activeTaskCount={activeTaskCount}
            tasksPopoverOpen={tasksPopoverOpen}
            islandTitle={islandTitle}
            agentActivity={control.agentActivity}
            viewportOpen={viewportOpen}
            onDraftChange={setDraftText}
            onSubmitQuickPrompt={(ev) => void handleSubmitQuickPrompt(ev)}
            onOpenComposer={openComposer}
            onCloseComposer={closeComposer}
            onToggleTasksPopover={() => setTasksPopoverOpen((prev) => !prev)}
            onToggleViewport={toggleViewport}
            onRespondBudgetCheckpoint={handleRespondBudgetCheckpoint}
            onRespondDecisionCard={handleRespondDecisionCard}
            onOpenTakeoverView={handleOpenTakeoverView}
            onRespondVaultSaveOffer={handleRespondVaultSaveOffer}
            onDismissDropError={handleClearDropError}
            onOpenArtifact={(art) => {
              control.clearLatestArtifact();
              openArtifactInNativeWindow(art);
            }}
            onDismissArtifact={control.clearLatestArtifact}
          />

          <ChromeButton
            className="hi0-fusion-orb-btn"
            data-drop-active={dropTargetActive ? 'true' : 'false'}
            data-voice-active={liveVoice.active ? 'true' : 'false'}
            data-long-pressing={interactions.longPressing ? 'true' : 'false'}
            data-active-tasks={String(activeTaskCount)}
            data-testid="fusion-spirit-orb-btn"
            aria-label={orbAriaLabel}
            title={orbAriaLabel}
            onPointerEnter={() => setOrbHovered(true)}
            onPointerLeave={() => setOrbHovered(false)}
            onPointerDown={interactions.handleOrbPointerDown}
            onClick={(ev) => {
              if (interactions.consumeSuppressedOrbClick()) return;
              if (ev.metaKey || ev.altKey) {
                openFusionHomeWindow('works');
                return;
              }
              if (!managed.configured) {
                openFusionSettingsWindow();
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
                openFusionHomeWindow('works');
              }
            }}
          >
            <FusionTaskRingHalo count={activeTaskCount} alertTone={alertTone} />
            <span className="hi0-fusion-orb-shell">
              <OrbComponent
                orbStyle={desktop.orbStyle}
                state={orbState}
                hovered={orbHovered}
                voiceWakePulse={voiceWakePulse}
                voiceLevelChannel={liveVoice.voiceLevelChannel}
                liveVoiceActive={liveVoice.active}
                sleepAfterMs={120_000}
                backdropOccluded={false}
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
            onOpenAgentSettings={() => openFusionSettingsWindow()}
            onDesktopSpawned={() => {
              if (!viewportDismissedByUser) setViewportOpen(true);
            }}
            controllerRef={voiceControllerRef}
            preUnlockedAudioCtxRef={preUnlockedAudioCtxRef}
            onStateChange={setLiveVoice}
            onReady={handleVoiceBridgeReady}
            forwardCaptionTexts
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
