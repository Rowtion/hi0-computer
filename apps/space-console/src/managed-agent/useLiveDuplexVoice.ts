import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hubMutate } from '../lib/hub-mutation';
import {
  shouldUseBootstrapOnReconnect,
  type VoiceBootstrapPhase,
} from '../onboarding/voice-bootstrap-state';
import { GeminiLiveWebRtcClient } from './gemini-live-webrtc-client';
import {
  isLeadingZeroPcmChunk,
  LoopbackWebRtcPcmSink,
  probeStalledAudioContext,
  resumeBlockedVoicePlayback,
  WebRtcAudioPlaybackSink,
  WebRtcPreRollAudioBridge,
} from './live-audio-output';
import {
  formatRollingLiveCaption,
  LIVE_CAPTION_COMPLETED_TTL_MS,
} from './live-duplex-timeline';
import {
  startLiveMicCapture,
  type LiveMicCaptureController,
} from './live-mic-capture';
import {
  dispatchWebRtcDataChannelSend,
  getFatalLiveErrorCodeForCloseCode,
  isFatalLiveErrorCode,
  LiveTransportSupervisor,
  WebSocketReadinessTracker,
} from './live-transport-supervisor';
import { LiveControlStateReconciler } from './live-control-state-reconciler';
import {
  getPreferredLiveVoice,
  normalizeClientLiveVoiceId,
  patchLiveSubtitleStyle,
  setPreferredLiveVoice,
  useLiveSubtitleStyle,
  usePreferredLiveVoice,
  type Hi0ClientVoiceId,
} from './live-subtitle-style';
import { playLiveVoiceChime } from './live-voice-chime';
import {
  abortUnfinishedSpatialDeliverable,
  dismissSpatialDeliverable,
  getSpatialDeliverables,
  setLiveCanvasActivity,
  subscribeSpatialAppEvents,
  subscribeSpatialDeliverable,
  subscribeSpatialDeliverableCancel,
  updateSpatialDeliverableSources,
  upsertSpatialDeliverableFromLiveOutput,
} from './spatial-deliverable-store';

import {
  publishLiveVoiceSessionState,
  readPersistedLiveVoiceVolume,
  resetLiveVoiceSessionState,
  resolvePreferredLiveVoiceModel,
  useExperimentalDuplexEnabled,
  writePersistedLiveVoiceVolume,
  type LiveVisionState,
  type LiveVoiceBootstrapSignal,
  type LiveVoiceCaption,
  type LiveVoiceRecentToolCall,
  type LiveVoiceStageSource,
  type LiveVoiceStartOptions,
  type LiveVoiceStatus,
  type LiveVoiceTransportMode,
  type LiveVoiceTurnTranscript,
  type LiveVoiceUsageSnapshot,
  createVoiceLevelChannel,
  type LiveVoiceVisualOutput,
  type MutableLiveVoiceLevelChannel,
  type PreferredLiveVoiceModel,
} from './live-voice-preferences';

export type { LiveVoiceCaption };

import {
  accumulateAssistantTranscriptOutput,
  ActiveDeliverableContextSync,
  applyLiveOutputUpdate,
  AssistantCaptionSyncScheduler,
  attachAudioContextResumeGuard,
  attachMicDisconnectRecovery,
  buildManagedLiveWebSocketUrl,
  coalesceLiveOutputUpdates,
  decodePcm16ToFloat32,
  DEFAULT_OUTPUT_SAMPLE_RATE_HZ,
  LIVE_MIC_AUDIO_CONSTRAINTS,
  LiveOutputFrameBatcher,
  LiveTranscriptFrameBatcher,
  mapAndSmoothVocalLevel,
  MAX_WS_BUFFERED_BYTES,
  normalizeLiveSpeechTranscript,
  PreOpenMicAudioBuffer,
  reduceLiveVoiceToolCallEvent,
  resolveLiveVoiceErrorMessage,
  resolvePreferredLiveTransport,
  shouldSendBootstrapAudioReady,
  syncGracefulHangupOnPlaybackTransition,
  TARGET_INPUT_SAMPLE_RATE_HZ,
  toSpatialDeliverableUpsertInput,
  WEBRTC_REMOTE_SPEECH_HANGOVER_MS,
  WEBRTC_REMOTE_SPEECH_RMS_THRESHOLD,
  type AssistantCaptionSyncEntry,
  type AssistantTranscriptAccumulatorState,
  type GracefulHangupState,
  type LiveVoiceDesktopSpawnedInfo,
  type UseLiveDuplexVoiceOptions,
  type UseLiveDuplexVoiceResult,
} from "./live-voice-helpers";

export type {
  LiveVoiceDesktopSpawnedInfo,
  UseLiveDuplexVoiceOptions,
  UseLiveDuplexVoiceResult,
};

export function hasActiveLiveVoiceTakeoverResources(refs: {
  ws: unknown;
  webrtcClient: unknown;
  fallbackCtx: unknown;
  mediaStream: unknown;
  transportSupervisor: unknown;
  wsReadiness: unknown;
  pendingFallbackSink: unknown;
  prewarmedMic: unknown;
  preUnlockedAudioCtx: unknown;
}): boolean {
  return Boolean(
    refs.ws ||
      refs.webrtcClient ||
      refs.fallbackCtx ||
      refs.mediaStream ||
      refs.transportSupervisor ||
      refs.wsReadiness ||
      refs.pendingFallbackSink ||
      refs.prewarmedMic ||
      refs.preUnlockedAudioCtx,
  );
}

export function useLiveDuplexVoice(
  options: UseLiveDuplexVoiceOptions,
): UseLiveDuplexVoiceResult {
  const { sessionId, configured, bootstrapPhase, onOpenAgentSettings, onDesktopSpawned } = options;
  const onDesktopSpawnedRef = useRef(onDesktopSpawned);
  onDesktopSpawnedRef.current = onDesktopSpawned;
  const bootstrapPhaseRef = useRef<VoiceBootstrapPhase | undefined>(bootstrapPhase);
  bootstrapPhaseRef.current = bootstrapPhase;
  const { locale } = useI18n();

  const [status, setStatus] = useState<LiveVoiceStatus>('idle');
  const statusRef = useRef<LiveVoiceStatus>('idle');
  const commitStatus = useCallback(
    (next: LiveVoiceStatus | ((prev: LiveVoiceStatus) => LiveVoiceStatus)) => {
      const resolved = typeof next === 'function' ? next(statusRef.current) : next;
      statusRef.current = resolved;
      setStatus(resolved);
    },
    [],
  );
  const voiceLevelChannelRef = useRef<MutableLiveVoiceLevelChannel | null>(null);
  if (!voiceLevelChannelRef.current) {
    voiceLevelChannelRef.current = createVoiceLevelChannel(0);
  }
  const voiceLevelChannel = voiceLevelChannelRef.current;
  const [caption, setCaption] = useState<LiveVoiceCaption | null>(null);
  const [userCaption, setUserCaption] = useState<LiveVoiceCaption | null>(null);
  const [assistantCaption, setAssistantCaption] = useState<LiveVoiceCaption | null>(null);
  const [turnTranscript, setTurnTranscript] = useState<LiveVoiceTurnTranscript | null>(null);
  const [liveOutput, setLiveOutput] = useState<LiveVoiceVisualOutput | null>(null);
  const [liveSources, setLiveSources] = useState<readonly LiveVoiceStageSource[]>([]);
  const [recentToolCall, setRecentToolCall] = useState<LiveVoiceRecentToolCall | null>(null);
  const [liveActivityPhase, setLiveActivityPhase] = useState<'idle' | 'browsing' | 'synthesizing'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const playbackBlockedRef = useRef(false);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [activeTransport, setActiveTransport] = useState<LiveVoiceTransportMode | null>(null);
  const [visionState, setVisionState] = useState<LiveVisionState>('active');
  const [liveUsage, setLiveUsage] = useState<LiveVoiceUsageSnapshot | null>(null);
  const experimentalDuplexEnabled = useExperimentalDuplexEnabled();
  const preferredModel: PreferredLiveVoiceModel = resolvePreferredLiveVoiceModel(
    experimentalDuplexEnabled,
  );
  const preferredVoice = usePreferredLiveVoice();
  const controlReconcilerRef = useRef<LiveControlStateReconciler<Hi0ClientVoiceId> | null>(null);
  if (!controlReconcilerRef.current) {
    controlReconcilerRef.current = new LiveControlStateReconciler<Hi0ClientVoiceId>({
      sessionId,
      voice: preferredVoice,
    });
  }
  controlReconcilerRef.current.setDesiredSessionId(sessionId);
  controlReconcilerRef.current.setDesiredVoice(preferredVoice);
  const subtitleStyle = useLiveSubtitleStyle();

  const wsRef = useRef<WebSocket | null>(null);
  const transportSupervisorRef = useRef<LiveTransportSupervisor | null>(null);
  const wsReadinessRef = useRef<WebSocketReadinessTracker | null>(null);
  const lastLiveErrorRef = useRef<{ code: string; message: string } | null>(null);
  const upstreamReadyRef = useRef<boolean>(false);
  const transportModeRef = useRef<LiveVoiceTransportMode>('webrtc');

  // Primary native Google WebRTC refs
  const webrtcClientRef = useRef<GeminiLiveWebRtcClient | null>(null);
  const webrtcSinkRef = useRef<WebRtcAudioPlaybackSink | null>(null);
  const webrtcPreRollBridgeRef = useRef<WebRtcPreRollAudioBridge | null>(null);
  const webrtcReadyToListenRef = useRef<boolean>(false);
  const passiveMicCtxRef = useRef<AudioContext | null>(null);
  const remoteSpeakingRef = useRef<boolean>(false);
  const lastRemoteSpeechAtRef = useRef<number>(0);
  const lastBargeInAppliedAtRef = useRef<number>(0);

  // Automatic WebSocket + Local WebRTC Loopback AEC3 fallback refs
  const fallbackCtxRef = useRef<AudioContext | null>(null);
  const fallbackSinkRef = useRef<LoopbackWebRtcPcmSink | null>(null);
  const pendingFallbackSinkRef = useRef<LoopbackWebRtcPcmSink | null>(null);
  const closingAudioCtxRef = useRef<{
    ctx: AudioContext;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const closingAudioCtxPromiseRef = useRef<Promise<void> | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const micCaptureRef = useRef<LiveMicCaptureController | null>(null);
  const preOpenMicBufferRef = useRef<PreOpenMicAudioBuffer>(new PreOpenMicAudioBuffer());
  const preSinkOutputQueueRef = useRef<
    Array<{ rawPcm: string | ArrayBuffer; sampleRateHz: number }>
  >([]);

  const prewarmedMicRef = useRef<{
    promise: Promise<MediaStream>;
    stream: MediaStream | null;
    cancelled: boolean;
    expiryTimer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const internalPreUnlockedAudioCtxRef = useRef<AudioContext | null>(null);
  const preUnlockedAudioCtxRef =
    options.preUnlockedAudioCtxRef ?? internalPreUnlockedAudioCtxRef;
  const bootstrapAudioReadySentWsRef = useRef<WebSocket | null>(null);
  const bootstrapGreetingStartedRef = useRef<boolean>(false);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const micDisconnectCleanupRef = useRef<(() => void) | null>(null);

  const audioDiagRef = useRef<{
    enqueuedChunks: number;
    bargeInCount: number;
    tickTimer: ReturnType<typeof setTimeout> | null;
  }>({
    enqueuedChunks: 0,
    bargeInCount: 0,
    tickTimer: null,
  });

  const pendingGracefulHangupRef = useRef<boolean>(false);
  const gracefulHangupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopVoiceRef = useRef<(() => void) | null>(null);
  const userCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assistantCaptionFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toolCallFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const outputSampleRateRef = useRef<number>(DEFAULT_OUTPUT_SAMPLE_RATE_HZ);

  const micRmsRef = useRef<number>(0);
  const smoothedLevelRef = useRef<number>(0);
  const lastReportedLevelRef = useRef<number>(0);
  const lastReportedLevelAtRef = useRef<number>(0);
  const meterRafRef = useRef<number>(0);
  const startEpochRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const liveOutputBatcherRef = useRef<LiveOutputFrameBatcher | null>(null);
  if (!liveOutputBatcherRef.current) {
    liveOutputBatcherRef.current = new LiveOutputFrameBatcher({
      onFlush: (updates) => {
        if (!mountedRef.current) return;
        const coalesced = coalesceLiveOutputUpdates(updates);
        for (const update of coalesced) {
          // Plan B unification: interactive HTML apps published via Live Voice open directly
          // in the dedicated Artifact Workbench overlay, never spawning legacy dark Niri cards.
          if (update.kind !== 'html') {
            upsertSpatialDeliverableFromLiveOutput(toSpatialDeliverableUpsertInput(update));
          }
        }
        setLiveOutput((prev) => updates.reduce(applyLiveOutputUpdate, prev));
      },
    });
  }
  const appContextSyncRef = useRef<ActiveDeliverableContextSync | null>(null);
  if (!appContextSyncRef.current) {
    appContextSyncRef.current = new ActiveDeliverableContextSync();
  }
  const sendActiveDeliverableContext = useCallback(() => {
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    appContextSyncRef.current?.sendIfChanged(getSpatialDeliverables(), (serialized) => {
      const activeSock = wsRef.current;
      if (!activeSock || activeSock.readyState !== WebSocket.OPEN) return false;
      try {
        activeSock.send(serialized);
        return true;
      } catch {
        return false;
      }
    });
  }, []);
  const assistantTurnFinalRef = useRef<boolean>(false);
  const assistantTranscriptStateRef = useRef<AssistantTranscriptAccumulatorState>({
    queryId: '',
    rawText: '',
    turnFinal: false,
  });
  // Audio-synced assistant subtitle release gate: holds pre-voice transcript tokens until the
  // first voiced PCM frame begins playing, and aligns subsequent deltas to real speaker playout
  // latency (`sink.getEstimatedPlayoutLatencyMs()`) so captions never jump ahead of speech.
  const assistantCaptionSyncRef = useRef<AssistantCaptionSyncScheduler | null>(null);
  if (!assistantCaptionSyncRef.current) {
    assistantCaptionSyncRef.current = new AssistantCaptionSyncScheduler({
      onRelease: (entry) => {
        if (!mountedRef.current) return;
        transcriptBatcherRef.current?.enqueueOutput({
          assistantText: entry.assistantText,
          captionText: entry.captionText,
          isFinal: entry.isFinal,
          updatedAt: Date.now(),
        });
      },
    });
  }
  const clearAssistantCaptionSync = useCallback(() => {
    assistantCaptionSyncRef.current?.clear();
  }, []);
  const scheduleSyncedAssistantCaption = useCallback(
    (queryId: string, entry: AssistantCaptionSyncEntry) => {
      const sink = fallbackSinkRef.current;
      // Silent/muted mode or direct WebRTC RTP: emit immediately without WS audio-queue staging.
      const immediate = silentModeRef.current || !sink || sink.currentVolume <= 0.001;
      assistantCaptionSyncRef.current?.schedule(queryId, entry, {
        immediate,
        estimatedPlayoutLatencyMs: immediate ? 0 : sink.getEstimatedPlayoutLatencyMs(),
      });
    },
    [],
  );
  const notifyVoicedOutputAudioArrived = useCallback(() => {
    const sink = fallbackSinkRef.current;
    assistantCaptionSyncRef.current?.notifyVoicedAudio(
      sink ? sink.getEstimatedPlayoutLatencyMs() : 0,
    );
  }, []);
  const [silentMode, setSilentMode] = useState(false);
  const silentModeRef = useRef(false);
  const bootstrapActiveRef = useRef(false);

  const reconcileControlState = useCallback(() => {
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    controlReconcilerRef.current?.reconcile(
      {
        socketOpen: true,
        bootstrapActive: bootstrapActiveRef.current,
      },
      (cmd) => {
        if (wsRef.current !== sock || sock.readyState !== WebSocket.OPEN) return false;
        try {
          sock.send(JSON.stringify(cmd));
          return true;
        } catch {
          return false;
        }
      },
    );
  }, []);
  const [bootstrapSignal, setBootstrapSignal] = useState<LiveVoiceBootstrapSignal>({
    identitySavedAt: null,
    dawnAppliedAt: null,
    userInteractionCount: 0,
    assistantTurnCompletedCount: 0,
    micDeniedAt: null,
  });

  const isOutputCurrentlyActive = useCallback((): boolean => {
    if (transportModeRef.current === 'webrtc') {
      return remoteSpeakingRef.current;
    }
    return Boolean(fallbackSinkRef.current?.isOutputActive());
  }, []);

  const sampleCurrentSpeakerRms = useCallback((): number => {
    if (transportModeRef.current === 'webrtc') {
      return webrtcSinkRef.current?.sampleSpeakerRms() ?? 0;
    }
    return fallbackSinkRef.current?.sampleSpeakerRms() ?? 0;
  }, []);

  const clearCaptionFadeTimers = useCallback(() => {
    if (userCaptionFadeTimerRef.current) {
      clearTimeout(userCaptionFadeTimerRef.current);
      userCaptionFadeTimerRef.current = null;
    }
    if (assistantCaptionFadeTimerRef.current) {
      clearTimeout(assistantCaptionFadeTimerRef.current);
      assistantCaptionFadeTimerRef.current = null;
    }
    if (toolCallFadeTimerRef.current) {
      clearTimeout(toolCallFadeTimerRef.current);
      toolCallFadeTimerRef.current = null;
    }
  }, []);

  const scheduleAssistantFadeTimer = useCallback(
    (targetUpdatedAt: number, isFinal: boolean) => {
      if (assistantCaptionFadeTimerRef.current) {
        clearTimeout(assistantCaptionFadeTimerRef.current);
        assistantCaptionFadeTimerRef.current = null;
      }
      const ttl = isFinal ? LIVE_CAPTION_COMPLETED_TTL_MS : LIVE_CAPTION_COMPLETED_TTL_MS * 2;
      assistantCaptionFadeTimerRef.current = setTimeout(() => {
        assistantCaptionFadeTimerRef.current = null;
        if (!mountedRef.current) return;
        if (isOutputCurrentlyActive()) {
          scheduleAssistantFadeTimer(targetUpdatedAt, isFinal);
          return;
        }
        setAssistantCaption((prev) => (prev && prev.updatedAt === targetUpdatedAt ? null : prev));
        setCaption((prev) =>
          prev &&
          (prev.speaker === 'assistant' || prev.speaker === 'milestone') &&
          prev.updatedAt === targetUpdatedAt
            ? null
            : prev,
        );
      }, ttl);
    },
    [isOutputCurrentlyActive],
  );

  const finalizeAssistantCaption = useCallback(() => {
    const now = Date.now();
    setAssistantCaption((prev) => {
      if (!prev || prev.final) return prev;
      scheduleAssistantFadeTimer(now, true);
      return { ...prev, final: true, updatedAt: now };
    });
    setCaption((prev) => {
      if (!prev || prev.speaker !== 'assistant' || prev.final) return prev;
      return { ...prev, final: true, updatedAt: now };
    });
  }, [scheduleAssistantFadeTimer]);

  const updateUserCaption = useCallback((text: string, isFinal: boolean) => {
    if (userCaptionFadeTimerRef.current) {
      clearTimeout(userCaptionFadeTimerRef.current);
      userCaptionFadeTimerRef.current = null;
    }
    const now = Date.now();
    const entry: LiveVoiceCaption = {
      speaker: 'user',
      text,
      final: isFinal,
      updatedAt: now,
    };
    setUserCaption(entry);
    setCaption(entry);

    const ttl = isFinal ? LIVE_CAPTION_COMPLETED_TTL_MS : LIVE_CAPTION_COMPLETED_TTL_MS * 2;
    userCaptionFadeTimerRef.current = setTimeout(() => {
      userCaptionFadeTimerRef.current = null;
      if (!mountedRef.current) return;
      setUserCaption((prev) => (prev && prev.updatedAt === now ? null : prev));
      setCaption((prev) =>
        prev && prev.speaker === 'user' && prev.updatedAt === now ? null : prev,
      );
    }, ttl);
  }, []);

  const updateAssistantCaption = useCallback(
    (speaker: 'assistant' | 'milestone', text: string, isFinal: boolean) => {
      const now = Date.now();
      const entry: LiveVoiceCaption = {
        speaker,
        text,
        final: isFinal,
        updatedAt: now,
      };
      setAssistantCaption(entry);
      setCaption(entry);
      scheduleAssistantFadeTimer(now, isFinal);
    },
    [scheduleAssistantFadeTimer],
  );

  const transcriptBatcherRef = useRef<LiveTranscriptFrameBatcher | null>(null);
  if (!transcriptBatcherRef.current) {
    transcriptBatcherRef.current = new LiveTranscriptFrameBatcher({
      onFlush: (batch) => {
        if (!mountedRef.current) return;
        if (batch.turnTranscript) {
          const tt = batch.turnTranscript;
          setTurnTranscript((prev) => ({
            userText: tt.userText !== undefined ? tt.userText : (prev?.userText ?? ''),
            assistantText:
              tt.assistantText !== undefined
                ? tt.assistantText
                : tt.clearAssistantText
                  ? ''
                  : (prev?.assistantText ?? ''),
            updatedAt: tt.updatedAt,
          }));
        }
        const applyUser = () => {
          if (batch.userCaption) {
            updateUserCaption(batch.userCaption.text, batch.userCaption.isFinal);
          }
        };
        const applyAssistant = () => {
          if (batch.assistantCaption) {
            updateAssistantCaption(
              'assistant',
              batch.assistantCaption.text,
              batch.assistantCaption.isFinal,
            );
          } else if (batch.finalizeAssistant) {
            finalizeAssistantCaption();
          }
        };
        if (batch.lastCaptionSpeaker === 'user') {
          applyAssistant();
          applyUser();
        } else {
          applyUser();
          applyAssistant();
        }
      },
    });
  }

  const handlePlaybackActiveTransition = useCallback(
    (isActive: boolean) => {
      if (!mountedRef.current) return;
      if (isActive) {
        if (bootstrapActiveRef.current) {
          bootstrapGreetingStartedRef.current = true;
        }
        const hangupState: GracefulHangupState = {
          pending: pendingGracefulHangupRef.current,
          timer: gracefulHangupTimerRef.current,
        };
        syncGracefulHangupOnPlaybackTransition(hangupState, true, () => undefined);
        gracefulHangupTimerRef.current = hangupState.timer;
        commitStatus((prev) => (prev === 'listening' || prev === 'connecting' ? 'speaking' : prev));
      } else if (wsRef.current) {
        commitStatus((prev) => (prev === 'speaking' ? 'listening' : prev));
        setAssistantCaption((prev) => {
          if (prev && prev.final) {
            scheduleAssistantFadeTimer(prev.updatedAt, true);
          }
          return prev;
        });
        const hangupState: GracefulHangupState = {
          pending: pendingGracefulHangupRef.current,
          timer: gracefulHangupTimerRef.current,
        };
        syncGracefulHangupOnPlaybackTransition(hangupState, false, () => {
          gracefulHangupTimerRef.current = null;
          if (pendingGracefulHangupRef.current) {
            pendingGracefulHangupRef.current = false;
            stopVoiceRef.current?.();
          }
        });
        gracefulHangupTimerRef.current = hangupState.timer;
      }
    },
    [commitStatus, scheduleAssistantFadeTimer],
  );

  const sendClientAudioDiag = useCallback(
    (stage: string, detail?: string) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      const ctx = fallbackCtxRef.current ?? passiveMicCtxRef.current;
      const route =
        transportModeRef.current === 'webrtc'
          ? (webrtcSinkRef.current?.route ?? 'webrtc_remote')
          : (fallbackSinkRef.current?.route ?? 'direct_destination');
      const vol =
        transportModeRef.current === 'webrtc'
          ? (webrtcSinkRef.current?.currentVolume ?? readPersistedLiveVoiceVolume())
          : (fallbackSinkRef.current?.currentVolume ?? readPersistedLiveVoiceVolume());
      const detailParts = [`route=${route}`, `vol=${vol.toFixed(2)}`];
      if (detail) detailParts.push(detail);
      try {
        sock.send(
          JSON.stringify({
            type: 'client.audio_diag',
            stage,
            ctxState: ctx?.state ?? 'none',
            sampleRate: ctx?.sampleRate ?? 0,
            currentTime: ctx?.currentTime ?? -1,
            enqueuedChunks: audioDiagRef.current.enqueuedChunks,
            scheduledSources: isOutputCurrentlyActive() ? 1 : 0,
            playbackGain: vol,
            speakerRms: sampleCurrentSpeakerRms(),
            micRms: micRmsRef.current,
            ambientFloor: 0,
            bargeInCount: audioDiagRef.current.bargeInCount,
            detail: detailParts.join(' '),
          }),
        );
      } catch {
        // Ignore send race
      }
    },
    [isOutputCurrentlyActive, sampleCurrentSpeakerRms],
  );

  const cancelPrewarmMic = useCallback(() => {
    const entry = prewarmedMicRef.current;
    if (!entry) return;
    prewarmedMicRef.current = null;
    entry.cancelled = true;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    if (entry.stream) {
      for (const track of entry.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore
        }
      }
      entry.stream = null;
    }
  }, []);

  const closeAudioContextTracked = useCallback((ctx: AudioContext) => {
    if (ctx.state === 'closed') return;
    const p = ctx
      .close()
      .catch(() => undefined)
      .finally(() => {
        if (closingAudioCtxPromiseRef.current === p) {
          closingAudioCtxPromiseRef.current = null;
        }
      });
    closingAudioCtxPromiseRef.current = p;
  }, []);

  const lastLivePrewarmRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });

  const triggerLivePreconnectPrewarm = useCallback(
    (opts?: { bootstrap?: boolean; force?: boolean }) => {
      if (!configured && !opts?.force) return;
      const model = resolvePreferredLiveVoiceModel();
      const voice = getPreferredLiveVoice();
      const prewarmKey = `${opts?.bootstrap ? 'boot' : 'std'}|${locale}|${model}|${voice}|${sessionId ?? ''}`;
      const now = Date.now();
      if (
        lastLivePrewarmRef.current.key === prewarmKey &&
        now - lastLivePrewarmRef.current.at < 8_000
      ) {
        return;
      }
      const clearStampIfCurrent = () => {
        if (
          lastLivePrewarmRef.current.key === prewarmKey &&
          lastLivePrewarmRef.current.at === now
        ) {
          lastLivePrewarmRef.current = { key: '', at: 0 };
        }
      };
      lastLivePrewarmRef.current = { key: prewarmKey, at: now };
      void hubMutate<{
        ok?: boolean;
        warmed?: boolean;
        interactionPrecreated?: boolean;
      }>('/api/managed/live/prewarm', {
        method: 'POST',
        json: {
          ...(sessionId ? { sessionId } : {}),
          model,
          voice,
          ...(opts?.bootstrap ? { bootstrap: true, locale } : {}),
        },
        validate: (data) =>
          Boolean(
            data &&
              typeof data === 'object' &&
              (data as { warmed?: unknown }).warmed === true &&
              (data as { interactionPrecreated?: unknown }).interactionPrecreated === true,
          ),
      }).then((result) => {
        if (!result.ok) {
          clearStampIfCurrent();
        }
      });
    },
    [configured, locale, sessionId],
  );

  const prewarmMic = useCallback((opts?: { force?: boolean; ttlMs?: number; skipPreconnectPrewarm?: boolean }) => {
    const force = Boolean(opts?.force);
    const ttlMs = typeof opts?.ttlMs === 'number' && opts.ttlMs > 0 ? opts.ttlMs : 1_800;
    const currentStatus = statusRef.current;
    if (
      (!configured && !force) ||
      currentStatus === 'connecting' ||
      currentStatus === 'listening' ||
      currentStatus === 'speaking' ||
      prewarmedMicRef.current ||
      closingAudioCtxRef.current ||
      closingAudioCtxPromiseRef.current ||
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }
    if (!opts?.skipPreconnectPrewarm) {
      triggerLivePreconnectPrewarm({ force });
    }
    const entry: {
      promise: Promise<MediaStream>;
      stream: MediaStream | null;
      cancelled: boolean;
      expiryTimer: ReturnType<typeof setTimeout> | null;
    } = {
      promise: Promise.resolve(null as unknown as MediaStream),
      stream: null,
      cancelled: false,
      expiryTimer: null,
    };
    entry.promise = navigator.mediaDevices
      .getUserMedia({ audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS } })
      .then((stream) => {
        if (entry.cancelled || !mountedRef.current) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore
            }
          }
          throw new Error('Prewarmed microphone cancelled');
        }
        entry.stream = stream;
        return stream;
      });
    void entry.promise.catch(() => undefined);
    entry.expiryTimer = setTimeout(() => {
      if (prewarmedMicRef.current === entry) {
        cancelPrewarmMic();
      }
    }, ttlMs);
    prewarmedMicRef.current = entry;
  }, [cancelPrewarmMic, configured, triggerLivePreconnectPrewarm]);

  const prepareBootstrapAudio = useCallback(
    (opts?: { silent?: boolean; skipHubPrewarm?: boolean }) => {
      const silent = Boolean(opts?.silent);
      if (!opts?.skipHubPrewarm) {
        triggerLivePreconnectPrewarm({ bootstrap: true, force: true });
      }
      if (silent || typeof window === 'undefined') return;
      const AudioCtxCtor = window.AudioContext;
      if (AudioCtxCtor) {
        try {
          let ctx = preUnlockedAudioCtxRef.current;
          if (!ctx || ctx.state === 'closed') {
            ctx = new AudioCtxCtor();
            preUnlockedAudioCtxRef.current = ctx;
          }
          if (ctx.state === 'suspended') {
            void ctx.resume().catch(() => undefined);
          }
        } catch {
          // Non-fatal
        }
      }
      prewarmMic({ force: true, ttlMs: 12_000, skipPreconnectPrewarm: true });
    },
    [prewarmMic, triggerLivePreconnectPrewarm],
  );

  const cancelBootstrapAudioPrep = useCallback(() => {
    lastLivePrewarmRef.current = { key: '', at: 0 };
    cancelPrewarmMic();
    const ctx = preUnlockedAudioCtxRef.current;
    preUnlockedAudioCtxRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      closeAudioContextTracked(ctx);
    }
  }, [cancelPrewarmMic, closeAudioContextTracked]);

  const teardownPassiveMicMeter = useCallback(() => {
    if (webrtcPreRollBridgeRef.current) {
      try {
        webrtcPreRollBridgeRef.current.dispose();
      } catch {
        // Ignore
      }
      webrtcPreRollBridgeRef.current = null;
    }
    if (passiveMicCtxRef.current) {
      const ctx = passiveMicCtxRef.current;
      passiveMicCtxRef.current = null;
      try {
        ctx.onstatechange = null;
      } catch {
        // Ignore
      }
      closeAudioContextTracked(ctx);
    }
  }, [closeAudioContextTracked]);

  const teardownWebRtcPrimaryOnly = useCallback(() => {
    if (webrtcClientRef.current) {
      try {
        webrtcClientRef.current.close();
      } catch {
        // Ignore
      }
      webrtcClientRef.current = null;
    }
    if (webrtcSinkRef.current) {
      try {
        webrtcSinkRef.current.dispose();
      } catch {
        // Ignore
      }
      webrtcSinkRef.current = null;
    }
    remoteSpeakingRef.current = false;
    lastRemoteSpeechAtRef.current = 0;
    lastBargeInAppliedAtRef.current = 0;
    teardownPassiveMicMeter();
  }, [teardownPassiveMicMeter]);

  const releaseAllResources = useCallback(
    (opts?: { closeAudioContext?: boolean; playStopChime?: boolean }) => {
      startEpochRef.current += 1;
      bootstrapAudioReadySentWsRef.current = null;
      bootstrapGreetingStartedRef.current = false;
      clearAssistantCaptionSync();
      if (transportSupervisorRef.current) {
        transportSupervisorRef.current.dispose();
        transportSupervisorRef.current = null;
      }
      if (wsReadinessRef.current) {
        wsReadinessRef.current.markTerminalFailure();
        wsReadinessRef.current = null;
      }
      lastLiveErrorRef.current = null;
      cancelPrewarmMic();
      if (closingAudioCtxRef.current) {
        clearTimeout(closingAudioCtxRef.current.timer);
        const staleClosing = closingAudioCtxRef.current.ctx;
        closingAudioCtxRef.current = null;
        closeAudioContextTracked(staleClosing);
      }
      if (meterRafRef.current) {
        cancelAnimationFrame(meterRafRef.current);
        meterRafRef.current = 0;
      }
      liveOutputBatcherRef.current?.cancel();
      transcriptBatcherRef.current?.cancel();
      if (audioDiagRef.current.tickTimer) {
        clearTimeout(audioDiagRef.current.tickTimer);
        audioDiagRef.current.tickTimer = null;
      }
      audioDiagRef.current.enqueuedChunks = 0;
      audioDiagRef.current.bargeInCount = 0;
      clearCaptionFadeTimers();
      if (mountedRef.current) {
        setRecentToolCall(null);
        setLiveActivityPhase('idle');
        playbackBlockedRef.current = false;
        setPlaybackBlocked(false);
      }
      preOpenMicBufferRef.current.clear();
      preSinkOutputQueueRef.current.length = 0;
      webrtcReadyToListenRef.current = false;

      teardownWebRtcPrimaryOnly();

      if (micCaptureRef.current) {
        micCaptureRef.current.dispose();
        micCaptureRef.current = null;
      }
      if (micSourceRef.current) {
        try {
          micSourceRef.current.disconnect();
        } catch {
          // Ignore
        }
        micSourceRef.current = null;
      }

      if (pendingFallbackSinkRef.current) {
        try {
          pendingFallbackSinkRef.current.dispose();
        } catch {
          // Ignore
        }
        pendingFallbackSinkRef.current = null;
      }

      if (fallbackSinkRef.current) {
        try {
          fallbackSinkRef.current.dispose();
        } catch {
          // Ignore
        }
        fallbackSinkRef.current = null;
      }

      pendingGracefulHangupRef.current = false;
      if (gracefulHangupTimerRef.current) {
        clearTimeout(gracefulHangupTimerRef.current);
        gracefulHangupTimerRef.current = null;
      }

      if (micDisconnectCleanupRef.current) {
        try {
          micDisconnectCleanupRef.current();
        } catch {
          // Ignore
        }
        micDisconnectCleanupRef.current = null;
      }

      if (mediaStreamRef.current) {
        for (const track of mediaStreamRef.current.getTracks()) {
          try {
            track.onended = null;
            track.stop();
          } catch {
            // Ignore
          }
        }
        mediaStreamRef.current = null;
      }

      if (wsRef.current) {
        const sock = wsRef.current;
        wsRef.current = null;
        appContextSyncRef.current?.reset();
        try {
          sock.onopen = null;
          sock.onmessage = null;
          sock.onerror = null;
          sock.onclose = null;
          if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
            sock.close(1000, 'Client stopped Live Voice');
          }
        } catch {
          // Ignore
        }
      }
      bootstrapActiveRef.current = false;
      controlReconcilerRef.current?.resetConnection();

      if (fallbackCtxRef.current) {
        const ctx = fallbackCtxRef.current;
        fallbackCtxRef.current = null;
        try {
          ctx.onstatechange = null;
        } catch {
          // Ignore
        }
        if (opts?.playStopChime && !opts.closeAudioContext && ctx.state === 'running') {
          playLiveVoiceChime('stop', { audioCtx: ctx });
          const timer = setTimeout(() => {
            if (closingAudioCtxRef.current?.ctx === ctx) {
              closingAudioCtxRef.current = null;
            }
            closeAudioContextTracked(ctx);
          }, 240);
          closingAudioCtxRef.current = { ctx, timer };
        } else {
          closeAudioContextTracked(ctx);
        }
      }

      outputSampleRateRef.current = DEFAULT_OUTPUT_SAMPLE_RATE_HZ;
      micRmsRef.current = 0;
      smoothedLevelRef.current = 0;
      lastReportedLevelRef.current = 0;
      voiceLevelChannel.set(0);
    },
    [
      cancelPrewarmMic,
      clearCaptionFadeTimers,
      closeAudioContextTracked,
      teardownWebRtcPrimaryOnly,
      voiceLevelChannel,
    ],
  );

  const clearLiveOutput = useCallback(() => {
    liveOutputBatcherRef.current?.cancel();
    setLiveOutput(null);
    dismissSpatialDeliverable();
  }, []);

  const stop = useCallback(() => {
    releaseAllResources({ playStopChime: true });
    abortUnfinishedSpatialDeliverable();
    setLiveCanvasActivity({ phase: 'idle' });
    if (!mountedRef.current) return;
    commitStatus('idle');
    voiceLevelChannel.set(0);
    transcriptBatcherRef.current?.cancel();
    setCaption(null);
    setUserCaption(null);
    setAssistantCaption(null);
    setRecentToolCall(null);
    setActiveModel(null);
    setActiveTransport(null);
    playbackBlockedRef.current = false;
    setPlaybackBlocked(false);
  }, [commitStatus, releaseAllResources, voiceLevelChannel]);

  const stopSilentlyForTakeover = useCallback(() => {
    if (
      !hasActiveLiveVoiceTakeoverResources({
        ws: wsRef.current,
        webrtcClient: webrtcClientRef.current,
        fallbackCtx: fallbackCtxRef.current,
        mediaStream: mediaStreamRef.current,
        transportSupervisor: transportSupervisorRef.current,
        wsReadiness: wsReadinessRef.current,
        pendingFallbackSink: pendingFallbackSinkRef.current,
        prewarmedMic: prewarmedMicRef.current,
        preUnlockedAudioCtx: preUnlockedAudioCtxRef.current,
      })
    ) {
      return;
    }
    const unclaimedCtx = preUnlockedAudioCtxRef.current;
    preUnlockedAudioCtxRef.current = null;
    if (unclaimedCtx && unclaimedCtx.state !== 'closed') {
      closeAudioContextTracked(unclaimedCtx);
    }
    releaseAllResources({ playStopChime: false });
    abortUnfinishedSpatialDeliverable();
    setLiveCanvasActivity({ phase: 'idle' });
    if (!mountedRef.current) return;
    commitStatus('idle');
    voiceLevelChannel.set(0);
    transcriptBatcherRef.current?.cancel();
    setCaption(null);
    setUserCaption(null);
    setAssistantCaption(null);
    setRecentToolCall(null);
    setActiveModel(null);
    setActiveTransport(null);
    playbackBlockedRef.current = false;
    setPlaybackBlocked(false);
  }, [closeAudioContextTracked, commitStatus, preUnlockedAudioCtxRef, releaseAllResources, voiceLevelChannel]);

  const liveVoiceTabIdRef = useRef<string>(
    `lv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
  );
  const broadcastLiveVoiceClaim = useCallback(() => {
    const ownerId = liveVoiceTabIdRef.current;
    const payload = { type: 'live_voice_claim', ownerId, at: Date.now() };
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel('hi0-live-voice-exclusive');
        ch.postMessage(payload);
        ch.close();
      }
    } catch {
      // Non-fatal
    }
    try {
      window.localStorage?.setItem('hi0.liveVoice.owner', JSON.stringify(payload));
    } catch {
      // Non-fatal
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const myId = liveVoiceTabIdRef.current;
    const handleClaim = (ownerId: unknown) => {
      if (typeof ownerId === 'string' && ownerId && ownerId !== myId) {
        stopSilentlyForTakeover();
      }
    };
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('hi0-live-voice-exclusive');
        channel.onmessage = (ev: MessageEvent) => {
          const data = ev.data as { type?: string; ownerId?: string } | null;
          if (data?.type === 'live_voice_claim') {
            handleClaim(data.ownerId);
          }
        };
      }
    } catch {
      channel = null;
    }
    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== 'hi0.liveVoice.owner' || !ev.newValue) return;
      try {
        const parsed = JSON.parse(ev.newValue) as { type?: string; ownerId?: string } | null;
        if (parsed?.type === 'live_voice_claim') {
          handleClaim(parsed.ownerId);
        }
      } catch {
        // Ignore malformed payload
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      try {
        channel?.close();
      } catch {
        // Ignore
      }
    };
  }, [stopSilentlyForTakeover]);

  const maybeSendDeferredBootstrapAudioReady = useCallback((epoch: number): boolean => {
    const sock = wsRef.current;
    if (
      epoch !== startEpochRef.current ||
      !mountedRef.current ||
      !sock ||
      sock.readyState !== WebSocket.OPEN ||
      bootstrapAudioReadySentWsRef.current === sock
    ) {
      return false;
    }
    const transport = transportModeRef.current;
    if (
      !shouldSendBootstrapAudioReady({
        bootstrapActive: bootstrapActiveRef.current,
        transport,
        liveReady: transport === 'websocket' ? true : upstreamReadyRef.current,
        webrtcReadyToListen: webrtcReadyToListenRef.current,
        playbackBlocked: playbackBlockedRef.current,
        silentMode: silentModeRef.current,
        audioContextState: fallbackCtxRef.current?.state ?? null,
      })
    ) {
      return false;
    }
    try {
      sock.send(JSON.stringify({ type: 'bootstrap.audio_ready' }));
      bootstrapAudioReadySentWsRef.current = sock;
      return true;
    } catch {
      return false;
    }
  }, []);

  const resumeBlockedAudio = useCallback(async (): Promise<boolean> => {
    const epoch = startEpochRef.current;
    const played = await resumeBlockedVoicePlayback({
      webrtcSink: webrtcSinkRef.current,
      fallbackSink: fallbackSinkRef.current,
      audioContexts: [fallbackCtxRef.current, passiveMicCtxRef.current],
    });
    if (played && mountedRef.current) {
      playbackBlockedRef.current = false;
      setPlaybackBlocked(false);
      maybeSendDeferredBootstrapAudioReady(epoch);
    }
    return played;
  }, [maybeSendDeferredBootstrapAudioReady]);

  stopVoiceRef.current = stop;

  const enqueueFallbackOutputAudioChunk = useCallback(
    (rawPcm: string | ArrayBuffer, sampleRateHz: number) => {
      const sink = fallbackSinkRef.current;
      const ctx = fallbackCtxRef.current;
      if (!sink || !ctx) {
        if (preSinkOutputQueueRef.current.length < 256) {
          preSinkOutputQueueRef.current.push({
            rawPcm: rawPcm instanceof ArrayBuffer ? rawPcm.slice(0) : rawPcm,
            sampleRateHz,
          });
        }
        return;
      }
      const samples = decodePcm16ToFloat32(rawPcm);
      if (samples.length === 0) return;
      // Discard leading <= 4-byte (<= 2-sample) all-zero 24 kHz PCM chunks before TTFA & playback
      if (
        (audioDiagRef.current.enqueuedChunks === 0 || !sink.isOutputActive()) &&
        isLeadingZeroPcmChunk(samples)
      ) {
        return;
      }
      audioDiagRef.current.enqueuedChunks += 1;
      if (bootstrapActiveRef.current) {
        bootstrapGreetingStartedRef.current = true;
      }
      // Detect real voiced speech onset (peak >= 0.004) to unlock audio-synced subtitle reveal
      let peak = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const a = Math.abs(samples[i]!);
        if (a > peak) peak = a;
      }
      sink.enqueuePcm(samples, sampleRateHz);
      if (peak >= 0.004) {
        notifyVoicedOutputAudioArrived();
      }

      if (audioDiagRef.current.enqueuedChunks === 1) {
        const t0 = ctx.currentTime;
        sendClientAudioDiag('first_audio_out', `samples=${samples.length} inRate=${sampleRateHz}`);
        if (audioDiagRef.current.tickTimer) {
          clearTimeout(audioDiagRef.current.tickTimer);
        }
        audioDiagRef.current.tickTimer = setTimeout(() => {
          audioDiagRef.current.tickTimer = null;
          const liveCtx = fallbackCtxRef.current;
          if (!liveCtx || liveCtx !== ctx || !mountedRef.current) return;
          const dt = liveCtx.currentTime - t0;
          const stalled = liveCtx.state !== 'running' || dt <= 0.002;
          if (stalled && liveCtx.state !== 'closed') {
            void probeStalledAudioContext(liveCtx).then((blocked) => {
              if (
                blocked &&
                fallbackCtxRef.current === liveCtx &&
                mountedRef.current &&
                liveCtx.state !== 'closed'
              ) {
                playbackBlockedRef.current = true;
                setPlaybackBlocked(true);
                console.warn(
                  `[hi0:live-voice] AudioContext remained ${liveCtx.state} after resume; waiting for user gesture unlock.`,
                );
                sendClientAudioDiag(
                  'audio_playback_blocked',
                  `audiocontext_stalled state=${liveCtx.state}`,
                );
              }
            });
          }
          sendClientAudioDiag('tick_after_audio', `dt=${dt.toFixed(3)} stalled=${stalled}`);
        }, 700);
      }
    },
    [notifyVoicedOutputAudioArrived, sendClientAudioDiag],
  );

  const start = useCallback(
    async (overrideModel?: PreferredLiveVoiceModel, startOpts?: LiveVoiceStartOptions) => {
      const isBootstrapStart = Boolean(startOpts?.bootstrap);
      const isSilentStart = Boolean(startOpts?.silent);
      const bootstrapLocale = startOpts?.locale ?? 'en';

      const currentStatus = statusRef.current;
      if (
        !overrideModel &&
        !isBootstrapStart &&
        (currentStatus === 'connecting' ||
          currentStatus === 'listening' ||
          currentStatus === 'speaking')
      ) {
        return;
      }

      // Immediately silence any other open Hi0 tab running Live Voice before dialing a new session
      broadcastLiveVoiceClaim();

      const targetModel: PreferredLiveVoiceModel =
        overrideModel ?? resolvePreferredLiveVoiceModel();
      const claimedPrewarm = isSilentStart ? null : prewarmedMicRef.current;
      if (claimedPrewarm) {
        prewarmedMicRef.current = null;
        if (claimedPrewarm.expiryTimer) {
          clearTimeout(claimedPrewarm.expiryTimer);
          claimedPrewarm.expiryTimer = null;
        }
      }
      const existingPreUnlockedCtx = preUnlockedAudioCtxRef.current;
      preUnlockedAudioCtxRef.current = null;
      const claimedUnlockedCtx = isSilentStart ? null : existingPreUnlockedCtx;
      if (isSilentStart && existingPreUnlockedCtx) {
        closeAudioContextTracked(existingPreUnlockedCtx);
      }
      releaseAllResources();
      if (claimedUnlockedCtx && claimedUnlockedCtx.state !== 'closed') {
        fallbackCtxRef.current = claimedUnlockedCtx;
      }
      const myEpoch = startEpochRef.current;
      upstreamReadyRef.current = false;
      bootstrapActiveRef.current = isBootstrapStart;
      controlReconcilerRef.current?.setDesiredBootstrapActive(isBootstrapStart);
      bootstrapGreetingStartedRef.current = false;
      silentModeRef.current = isSilentStart;
      setSilentMode(isSilentStart);
      if (isBootstrapStart) {
        setBootstrapSignal({
          identitySavedAt: null,
          dawnAppliedAt: null,
          userInteractionCount: 0,
          assistantTurnCompletedCount: 0,
          micDeniedAt: null,
        });
      }
      setError(null);
      setErrorCode(null);
      clearAssistantCaptionSync();
      transcriptBatcherRef.current?.cancel();
      setCaption(null);
      setUserCaption(null);
      setAssistantCaption(null);
      setLiveSources([]);
      setActiveModel(targetModel);
      setActiveTransport(null);
      assistantTurnFinalRef.current = false;
      assistantTranscriptStateRef.current = { queryId: '', rawText: '', turnFinal: false };
      commitStatus('connecting');

      if (
        !isSilentStart &&
        !isBootstrapStart &&
        (typeof window === 'undefined' ||
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices?.getUserMedia)
      ) {
        commitStatus('error');
        setActiveModel(null);
        setErrorCode('mic_unavailable');
        setError(resolveLiveVoiceErrorMessage('mic_unavailable'));
        return;
      }

      const AudioCtxCtor = typeof window !== 'undefined' ? window.AudioContext : undefined;

      // Synchronously unlock WebAudio inside the initiating user-gesture click stack before any await
      // so Safari/WebKit/Chromium autoplay policies never stall first-boot voice playback.
      if (!isSilentStart && AudioCtxCtor) {
        try {
          let targetCtx = fallbackCtxRef.current;
          if (!targetCtx || targetCtx.state === 'closed') {
            targetCtx = new AudioCtxCtor();
            fallbackCtxRef.current = targetCtx;
          }
          if (targetCtx.state === 'suspended' || (targetCtx.state as string) === 'interrupted') {
            const resumePromise = targetCtx.resume();
            if (resumePromise && typeof resumePromise.then === 'function') {
              void resumePromise
                .then(() => {
                  if (
                    startEpochRef.current !== myEpoch ||
                    !mountedRef.current ||
                    fallbackCtxRef.current !== targetCtx
                  ) {
                    return;
                  }
                  maybeSendDeferredBootstrapAudioReady(myEpoch);
                })
                .catch(() => undefined);
            }
          }
        } catch {
          // Non-fatal: fallback path will create AudioContext when needed
        }
      }

      // First-boot awakening (`isBootstrapStart`) uses direct TCP/TLS WebSocket + unlocked WebAudio
      // playback so TUN/Fake-IP proxies never stall 4s on UDP STUN/ICE and greeting audio plays immediately.
      const preferredTransport = resolvePreferredLiveTransport();
      const useWebRtcPrimary =
        !isSilentStart &&
        !isBootstrapStart &&
        preferredTransport === 'webrtc' &&
        typeof RTCPeerConnection === 'function';
      transportModeRef.current = useWebRtcPrimary ? 'webrtc' : 'websocket';

      // Open Hub Live control/signaling WebSocket immediately at t=0ms in parallel with mic wake
      const initialVoice = getPreferredLiveVoice();
      controlReconcilerRef.current?.setDesiredVoice(initialVoice);
      const reportTerminalTransportError = (code: string, message: string) => {
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        console.warn(`[hi0:live-voice] Terminal transport error (${code}): ${message}`);
        sendClientAudioDiag('terminal_error', `code=${code} detail=${message}`);
        releaseAllResources();
        abortUnfinishedSpatialDeliverable();
        setLiveCanvasActivity({ phase: 'idle' });
        commitStatus('error');
        voiceLevelChannel.set(0);
        setActiveModel(null);
        setActiveTransport(null);
        setErrorCode(code);
        setError(message);
      };

      const sendJsonSafe = (payload: Record<string, unknown>): boolean => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return false;
        try {
          sock.send(JSON.stringify(payload));
          return true;
        } catch {
          return false;
        }
      };

      const trySendSocketChunk = (chunk: ArrayBuffer): boolean => {
        const sock = wsRef.current;
        if (!sock || sock.readyState !== WebSocket.OPEN) return false;
        if (sock.bufferedAmount > MAX_WS_BUFFERED_BYTES) return false;
        try {
          sock.send(chunk);
          return true;
        } catch {
          return false;
        }
      };

      const flushPreOpenMicBuffer = () => {
        preOpenMicBufferRef.current.drainTo(trySendSocketChunk);
      };

      const wsReadiness = new WebSocketReadinessTracker();
      wsReadinessRef.current = wsReadiness;
      let activeWsAttempt = 0;

      const sendFallbackMicPcmBuffer = (pcmBuffer: ArrayBuffer) => {
        if (transportModeRef.current !== 'websocket') return;
        const sock = wsRef.current;
        if (!sock) return;
        if (sock.readyState === WebSocket.CONNECTING || preOpenMicBufferRef.current.chunkCount > 0) {
          preOpenMicBufferRef.current.push(pcmBuffer);
          if (sock.readyState === WebSocket.OPEN) {
            flushPreOpenMicBuffer();
          }
          return;
        }
        if (sock.readyState !== WebSocket.OPEN) return;
        if (!trySendSocketChunk(pcmBuffer)) {
          preOpenMicBufferRef.current.push(pcmBuffer);
        }
      };

      let fallbackActivated = false;
      let micAcquisitionPending = !isSilentStart;
      let meterLoopStarted = false;
      let openLiveWebSocket!: (transportForAttempt: LiveVoiceTransportMode) => WebSocket;

      const attachFallbackMicStream = (ctx: AudioContext, micStream: MediaStream) => {
        if (
          micCaptureRef.current ||
          ctx.state === 'closed' ||
          startEpochRef.current !== myEpoch ||
          !mountedRef.current
        ) {
          return;
        }
        if (micSourceRef.current) {
          try {
            micSourceRef.current.disconnect();
          } catch {
            // Ignore
          }
          micSourceRef.current = null;
        }
        const micSource = ctx.createMediaStreamSource(micStream);
        micSourceRef.current = micSource;

        // Speaking-only anti-false-barge-in gate for WebSocket PCM capture:
        // - Whenever the AI is NOT speaking (`!outputActive` and past the 320ms speaker-reverb tail),
        //   stream 100% raw un-gated microphone PCM so `gemini-live-1` proactive_audio ("自己说话")
        //   and soft human speech work completely naturally.
        // - ONLY while AI audio is actively playing out of the speakers (+ 320ms reverb tail), block
        //   low ambient noise / sighs / laptop speaker bleed (`rms < max(0.052, speakerRms * 0.34)`)
        //   so background noise or speaker echo never cuts off the AI's sentence mid-word (`barge_in`),
        //   while flushing a 3-frame (~96ms) pre-roll losslessly on genuine human barge-in (>= 2 frames).
        const MIC_GATE_PRE_ROLL_FRAMES = 3;
        const MIC_BARGE_IN_HANGOVER_MS = 450;
        const MIC_SPEAKER_REVERB_TAIL_MS = 320;
        const MIC_BARGE_IN_MIN_RMS = 0.052;
        const MIC_BARGE_IN_SPEAKER_RATIO = 0.34;
        const MIC_BARGE_IN_CONFIRM_FRAMES = 2;
        const micGatePreRoll: ArrayBuffer[] = [];
        let bargeInGateOpenUntilMs = 0;
        let lastOutputActiveAtMs = -1_000;
        let consecutiveLoudFrames = 0;
        let cachedSilenceBuf: ArrayBuffer | null = null;

        const dispatchGatedMicPcm = (pcmBuffer: ArrayBuffer, rms: number) => {
          const nowMs = performance.now();
          const outputActive = isOutputCurrentlyActive();
          if (outputActive) {
            lastOutputActiveAtMs = nowMs;
          }
          const inSpeakerGuardWindow =
            outputActive || nowMs - lastOutputActiveAtMs <= MIC_SPEAKER_REVERB_TAIL_MS;

          if (!inSpeakerGuardWindow) {
            consecutiveLoudFrames = 0;
            micGatePreRoll.length = 0;
            if (rms > 0) {
              micRmsRef.current = Math.max(micRmsRef.current, rms);
            }
            sendFallbackMicPcmBuffer(pcmBuffer);
            return;
          }

          const speakerRms = sampleCurrentSpeakerRms();
          const bargeInThreshold = Math.max(
            MIC_BARGE_IN_MIN_RMS,
            speakerRms * MIC_BARGE_IN_SPEAKER_RATIO,
          );
          const wasOpen = nowMs <= bargeInGateOpenUntilMs;

          if (rms >= bargeInThreshold) {
            consecutiveLoudFrames += 1;
          } else if (!wasOpen) {
            consecutiveLoudFrames = 0;
          }

          if (wasOpen || consecutiveLoudFrames >= MIC_BARGE_IN_CONFIRM_FRAMES) {
            if (rms > 0) {
              micRmsRef.current = Math.max(micRmsRef.current, rms);
            }
            if (!wasOpen && micGatePreRoll.length > 0) {
              for (const preFrame of micGatePreRoll) {
                sendFallbackMicPcmBuffer(preFrame);
              }
              micGatePreRoll.length = 0;
            }
            if (rms >= bargeInThreshold * 0.45) {
              bargeInGateOpenUntilMs = nowMs + MIC_BARGE_IN_HANGOVER_MS;
            }
            sendFallbackMicPcmBuffer(pcmBuffer);
            return;
          }

          micGatePreRoll.push(pcmBuffer.slice(0));
          if (micGatePreRoll.length > MIC_GATE_PRE_ROLL_FRAMES) {
            micGatePreRoll.shift();
          }
          if (!cachedSilenceBuf || cachedSilenceBuf.byteLength !== pcmBuffer.byteLength) {
            cachedSilenceBuf = new ArrayBuffer(pcmBuffer.byteLength);
          }
          sendFallbackMicPcmBuffer(cachedSilenceBuf);
        };

        micCaptureRef.current = startLiveMicCapture({
          audioCtx: ctx,
          source: micSource,
          legacyBufferSize: 512,
          targetSampleRateHz: TARGET_INPUT_SAMPLE_RATE_HZ,
          isActive: () =>
            startEpochRef.current === myEpoch &&
            mountedRef.current &&
            fallbackCtxRef.current === ctx,
          onFrame: (pcm, rms) => {
            dispatchGatedMicPcm(pcm.buffer as ArrayBuffer, rms);
          },
        });
      };

      const ensureVocalMeterStarted = () => {
        if (meterLoopStarted || startEpochRef.current !== myEpoch || !mountedRef.current) return;
        meterLoopStarted = true;
        const tickMeter = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          const speakerRms = sampleCurrentSpeakerRms();

          if (transportModeRef.current === 'webrtc') {
            if (webrtcPreRollBridgeRef.current) {
              micRmsRef.current = webrtcPreRollBridgeRef.current.sampleMicRms();
            }
            const now = Date.now();
            if (speakerRms >= WEBRTC_REMOTE_SPEECH_RMS_THRESHOLD) {
              lastRemoteSpeechAtRef.current = now;
              if (!remoteSpeakingRef.current) {
                remoteSpeakingRef.current = true;
                handlePlaybackActiveTransition(true);
              }
            } else if (
              remoteSpeakingRef.current &&
              now - lastRemoteSpeechAtRef.current >= WEBRTC_REMOTE_SPEECH_HANGOVER_MS
            ) {
              remoteSpeakingRef.current = false;
              handlePlaybackActiveTransition(false);
            }
          }

          const combinedRms = Math.max(micRmsRef.current, speakerRms);
          if (transportModeRef.current === 'websocket') {
            micRmsRef.current *= 0.84;
          }

          const smoothed = mapAndSmoothVocalLevel(smoothedLevelRef.current, combinedRms);
          smoothedLevelRef.current = smoothed;
          const quantized = Math.round(smoothed * 100) / 100;
          const nowMs = performance.now();
          const droppedToZero = quantized === 0 && lastReportedLevelRef.current !== 0;
          if (
            droppedToZero ||
            (nowMs - lastReportedLevelAtRef.current >= 46 &&
              Math.abs(quantized - lastReportedLevelRef.current) >= 0.025)
          ) {
            lastReportedLevelRef.current = quantized;
            lastReportedLevelAtRef.current = nowMs;
            voiceLevelChannel.set(quantized);
          }
          meterRafRef.current = window.requestAnimationFrame(tickMeter);
        };
        meterRafRef.current = window.requestAnimationFrame(tickMeter);
      };

      const supervisor = new LiveTransportSupervisor({
        epoch: myEpoch,
        onHandshakeTimeout: ({ phase, timeoutMs }) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          const stalledSock = wsRef.current;
          const stalledAttempt = activeWsAttempt;
          if (stalledSock) {
            wsRef.current = null;
            appContextSyncRef.current?.reset();
            try {
              stalledSock.onopen = null;
              stalledSock.onmessage = null;
              stalledSock.onerror = null;
              stalledSock.onclose = null;
              if (
                stalledSock.readyState === WebSocket.OPEN ||
                stalledSock.readyState === WebSocket.CONNECTING
              ) {
                stalledSock.close(4008, 'Handshake timeout');
              }
            } catch {
              // Ignore close race
            }
          }
          const errCode = phase === 'ws_open' ? 'ws_open_timeout' : 'live_ready_timeout';
          const reason =
            phase === 'ws_open'
              ? `Live voice WebSocket open timed out after ${timeoutMs}ms.`
              : `Live voice handshake timed out waiting for live.ready after ${timeoutMs}ms.`;
          const outcome = supervisor.handleWebSocketDisconnect({
            code: 4008,
            reason,
            isTimeout: true,
            errorCode: errCode,
          });
          if (outcome === 'retrying') {
            wsReadiness.markRetrying(stalledAttempt);
          } else if (outcome !== 'ignored') {
            wsReadiness.markTerminalFailure();
          }
        },
        onScheduleRetry: () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          upstreamReadyRef.current = false;
          fallbackSinkRef.current?.flush();
          webrtcSinkRef.current?.suppressForBargeIn();
          commitStatus('connecting');
        },
        onRetryDue: ({ attempt, maxRetries, reason }) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          if (
            bootstrapActiveRef.current &&
            !shouldUseBootstrapOnReconnect({
              bootstrapActive: bootstrapActiveRef.current,
              bootstrapPhase: bootstrapPhaseRef.current,
              greetingStarted: bootstrapGreetingStartedRef.current,
            })
          ) {
            bootstrapActiveRef.current = false;
            controlReconcilerRef.current?.completeBootstrap();
          }
          // Never resurrect Live Voice silently in a hidden background tab after a disconnect/restart.
          if (
            typeof document !== 'undefined' &&
            document.hidden &&
            !bootstrapActiveRef.current
          ) {
            releaseAllResources({ playStopChime: false });
            setLiveCanvasActivity({ phase: 'idle' });
            voiceLevelChannel.set(0);
            setActiveTransport(null);
            commitStatus('idle');
            return;
          }
          if (transportModeRef.current === 'webrtc') {
            const retryReason = `ws_retry_${attempt}/${maxRetries}:${reason}`;
            supervisor.beginFallbackToWebSocket(retryReason);
            transportModeRef.current = 'websocket';
            setActiveTransport('websocket');
            openLiveWebSocket('websocket');
            if (!fallbackActivated && mediaStreamRef.current) {
              void activateWebSocketFallback(retryReason, false);
            }
            return;
          }
          openLiveWebSocket('websocket');
        },
        onExhausted: ({ reason, code }) => {
          wsReadiness.markTerminalFailure();
          reportTerminalTransportError(code ?? 'ws_reconnect_exhausted', reason);
        },
      });
      transportSupervisorRef.current = supervisor;

      // Starts WebSocket + AudioWorklet + Local WebRTC Loopback (<audio> AEC3) fallback cleanly
      // reusing the already-acquired MediaStream & open Hub WebSocket.
      let fallbackActivationPromise: Promise<void> | null = null;
      const activateWebSocketFallback = (reason: string, notifyServer: boolean): Promise<void> => {
        if (fallbackActivationPromise) {
          return fallbackActivationPromise;
        }
        if (fallbackActivated || startEpochRef.current !== myEpoch || !mountedRef.current) {
          return Promise.resolve();
        }
        fallbackActivated = true;
        fallbackActivationPromise = (async () => {
        if (notifyServer) {
          supervisor.beginFallbackToWebSocket(reason);
        }
        transportModeRef.current = 'websocket';
        setActiveTransport('websocket');
        const fallbackEpoch = webrtcClientRef.current?.handshakeEpoch;
        // Preserve any speech already spoken during WebRTC handshake into WebSocket pre-open buffer
        const preRollChunks = webrtcPreRollBridgeRef.current?.drainCapturedPcm16kChunks() ?? [];
        for (const ab of preRollChunks) {
          preOpenMicBufferRef.current.push(ab);
        }
        teardownWebRtcPrimaryOnly();

        if (notifyServer) {
          upstreamReadyRef.current = false;
          const sentFallback = sendJsonSafe({
            type: 'webrtc.fallback',
            reason,
            ...(typeof fallbackEpoch === 'number' && fallbackEpoch > 0
              ? { handshakeEpoch: fallbackEpoch }
              : {}),
            ...(preRollChunks.length > 0 ? { prerollHandoff: 'client_pcm' } : {}),
          });
          if (sentFallback) {
            supervisor.beginLiveReadyDeadline();
          } else {
            if (
              bootstrapActiveRef.current &&
              !shouldUseBootstrapOnReconnect({
                bootstrapActive: bootstrapActiveRef.current,
                bootstrapPhase: bootstrapPhaseRef.current,
                greetingStarted: bootstrapGreetingStartedRef.current,
              })
            ) {
              bootstrapActiveRef.current = false;
              controlReconcilerRef.current?.completeBootstrap();
            }
            openLiveWebSocket('websocket');
          }
        }
        if (wsRef.current?.readyState === WebSocket.OPEN && preOpenMicBufferRef.current.chunkCount > 0) {
          flushPreOpenMicBuffer();
        }

        const stream = mediaStreamRef.current;
        if (
          !AudioCtxCtor ||
          (!micAcquisitionPending && (!stream && !bootstrapActiveRef.current))
        ) {
          reportTerminalTransportError(
            'webaudio_unavailable',
            'WebAudio fallback is unavailable in this environment.',
          );
          return;
        }

        let ctx: AudioContext;
        try {
          if (fallbackCtxRef.current && fallbackCtxRef.current.state !== 'closed') {
            ctx = fallbackCtxRef.current;
          } else {
            ctx = new AudioCtxCtor();
          }
        } catch (err) {
          releaseAllResources({ closeAudioContext: true });
          if (!mountedRef.current) return;
          commitStatus('error');
          setActiveModel(null);
          setErrorCode('audiocontext_failed');
          setError(resolveLiveVoiceErrorMessage('audiocontext_failed'));
          return;
        }

        if (startEpochRef.current !== myEpoch || !mountedRef.current) {
          if (ctx.state !== 'closed') {
            void ctx.close().catch(() => undefined);
          }
          return;
        }
        fallbackCtxRef.current = ctx;
        attachAudioContextResumeGuard(ctx, {
          isActive: () =>
            startEpochRef.current === myEpoch &&
            mountedRef.current &&
            fallbackCtxRef.current === ctx,
          onStateChange: (state) => {
            sendClientAudioDiag('ctx_state');
            if (state === 'running') {
              if (!fallbackSinkRef.current?.isPlaybackBlocked && playbackBlockedRef.current) {
                playbackBlockedRef.current = false;
                setPlaybackBlocked(false);
                sendClientAudioDiag('audio_playback_resumed');
              }
              maybeSendDeferredBootstrapAudioReady(myEpoch);
            }
          },
        });

        // Attach 16 kHz mic capture when a mic stream is available; in bootstrap mic-denied
        // or pre-permission-grant mode (`stream === null`), keep WebSocket audio playback & subtitles alive.
        if (stream && !micCaptureRef.current) {
          attachFallbackMicStream(ctx, stream);
        }

        const sink = new LoopbackWebRtcPcmSink({
          audioCtx: ctx,
          initialVolume: readPersistedLiveVoiceVolume(),
          onPlaybackActiveChange: (active) => {
            if (active) {
              ensureVocalMeterStarted();
            }
            handlePlaybackActiveTransition(active);
          },
          onPlaybackBlockedChange: (blocked, err) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            if (!blocked && fallbackSinkRef.current !== null && fallbackSinkRef.current !== sink) {
              return;
            }
            playbackBlockedRef.current = blocked;
            setPlaybackBlocked(blocked);
            if (blocked) {
              const detail = err instanceof Error ? err.message : 'NotAllowedError';
              console.warn(
                '[hi0:live-voice] Loopback audio playback blocked by browser autoplay policy; waiting for user gesture unlock.',
                err,
              );
              sendClientAudioDiag('audio_playback_blocked', detail);
            } else {
              sendClientAudioDiag('audio_playback_resumed');
              maybeSendDeferredBootstrapAudioReady(myEpoch);
            }
          },
        });
        pendingFallbackSinkRef.current = sink;
        const route = await sink.init();
        if (pendingFallbackSinkRef.current === sink) {
          pendingFallbackSinkRef.current = null;
        }
        if (startEpochRef.current !== myEpoch || !mountedRef.current) {
          sink.dispose();
          return;
        }
        fallbackSinkRef.current = sink;

        if (preSinkOutputQueueRef.current.length > 0) {
          const queuedOut = preSinkOutputQueueRef.current.splice(
            0,
            preSinkOutputQueueRef.current.length,
          );
          for (const item of queuedOut) {
            enqueueFallbackOutputAudioChunk(item.rawPcm, item.sampleRateHz);
          }
        }

        sendClientAudioDiag(
          'fallback_init',
          `reason=${reason.slice(0, 64)} route=${route} prewarm=${Boolean(claimedPrewarm)}`,
        );
        })();
        return fallbackActivationPromise;
      };

      openLiveWebSocket = (transportForAttempt: LiveVoiceTransportMode): WebSocket => {
        if (wsRef.current) {
          const prevSock = wsRef.current;
          wsRef.current = null;
          appContextSyncRef.current?.reset();
          try {
            prevSock.onopen = null;
            prevSock.onmessage = null;
            prevSock.onerror = null;
            prevSock.onclose = null;
            if (
              prevSock.readyState === WebSocket.OPEN ||
              prevSock.readyState === WebSocket.CONNECTING
            ) {
              prevSock.close(1000, 'Reconnecting Live Voice');
            }
          } catch {
            // Ignore close race
          }
        }

        upstreamReadyRef.current = false;
        bootstrapAudioReadySentWsRef.current = null;
        const stillInBootstrap = bootstrapActiveRef.current;
        const connectParams = controlReconcilerRef.current!.beginConnection({
          bootstrapActive: stillInBootstrap,
        });
        const wsUrl = buildManagedLiveWebSocketUrl(window.location.origin, {
          sessionId: connectParams.sessionId,
          voice: connectParams.voice ?? getPreferredLiveVoice(),
          model: targetModel,
          binary: true,
          transport: transportForAttempt,
          transcriptDelta: true,
          ...(stillInBootstrap ? { bootstrap: true, locale: bootstrapLocale } : {}),
        });
        const nextWs = new WebSocket(wsUrl);
        nextWs.binaryType = 'arraybuffer';
        wsRef.current = nextWs;
        appContextSyncRef.current?.reset();
        const attempt = wsReadiness.beginAttempt();
        activeWsAttempt = attempt;
        supervisor.beginWsOpenDeadline();

        nextWs.onopen = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          wsReadiness.markOpened(attempt);
          supervisor.markWsOpened({
            startReadyDeadline: transportModeRef.current === 'websocket',
          });
          if (silentModeRef.current) {
            sendJsonSafe({ type: 'audio.mute_output', muted: true });
          }
          if (bootstrapActiveRef.current && transportModeRef.current !== 'webrtc') {
            if (
              bootstrapAudioReadySentWsRef.current !== nextWs &&
              shouldSendBootstrapAudioReady({
                bootstrapActive: bootstrapActiveRef.current,
                transport: transportModeRef.current,
                liveReady: true,
                webrtcReadyToListen: webrtcReadyToListenRef.current,
                playbackBlocked: playbackBlockedRef.current,
                silentMode: silentModeRef.current,
                audioContextState: fallbackCtxRef.current?.state ?? null,
              })
            ) {
              if (sendJsonSafe({ type: 'bootstrap.audio_ready' })) {
                bootstrapAudioReadySentWsRef.current = nextWs;
              }
            }
          }
          if (transportModeRef.current === 'websocket') {
            flushPreOpenMicBuffer();
          }
          appContextSyncRef.current?.reset();
          sendActiveDeliverableContext();
          reconcileControlState();
        };

        nextWs.onmessage = (ev: MessageEvent) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }

        if (ev.data instanceof ArrayBuffer) {
          if (transportModeRef.current === 'websocket') {
            enqueueFallbackOutputAudioChunk(ev.data, outputSampleRateRef.current);
          }
          return;
        }

        if (typeof ev.data !== 'string') return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }

        const msgType = typeof msg.type === 'string' ? msg.type : '';
        switch (msgType) {
          case 'webrtc.answer': {
            if (transportModeRef.current !== 'webrtc' || !webrtcClientRef.current) return;
            const handshakeEpoch =
              typeof msg.handshakeEpoch === 'number' && Number.isInteger(msg.handshakeEpoch)
                ? msg.handshakeEpoch
                : undefined;
            if (
              handshakeEpoch !== undefined &&
              handshakeEpoch !== webrtcClientRef.current.handshakeEpoch
            ) {
              return;
            }
            const answerSdp = typeof msg.answerSdp === 'string' ? msg.answerSdp : '';
            const interactionId = typeof msg.interactionId === 'string' ? msg.interactionId : '';
            if (typeof msg.model === 'string') {
              setActiveModel(msg.model);
            }
            if (typeof msg.voice === 'string' && msg.voice.trim()) {
              const normVoice = normalizeClientLiveVoiceId(msg.voice.trim());
              if (normVoice) {
                const shouldSyncPreference = controlReconcilerRef.current?.confirmVoice(normVoice, {
                  serverInitiated: false,
                });
                if (shouldSyncPreference) {
                  setPreferredLiveVoice(normVoice);
                }
              }
            }
            if (answerSdp) {
              void webrtcClientRef.current.handleAnswer({
                interactionId,
                answerSdp,
                ...(handshakeEpoch !== undefined ? { handshakeEpoch } : {}),
              });
            }
            return;
          }
          case 'webrtc.error': {
            const errText =
              typeof msg.error === 'string' && msg.error ? msg.error : 'signaling_failed';
            const handshakeEpoch =
              typeof msg.handshakeEpoch === 'number' && Number.isInteger(msg.handshakeEpoch)
                ? msg.handshakeEpoch
                : undefined;
            webrtcClientRef.current?.handleSignalingError(errText, handshakeEpoch);
            return;
          }
          case 'webrtc.dc_send': {
            if (
              transportModeRef.current === 'webrtc' &&
              webrtcClientRef.current &&
              msg.payload &&
              typeof msg.payload === 'object' &&
              !Array.isArray(msg.payload)
            ) {
              const client = webrtcClientRef.current;
              const payloadObj = msg.payload as Record<string, unknown>;
              const eventType =
                typeof payloadObj.event_type === 'string' ? payloadObj.event_type : 'unknown';
              dispatchWebRtcDataChannelSend({
                sendEvent: (payload) => client.sendEvent(payload),
                payload: payloadObj,
                onDeferred: () => {
                  sendClientAudioDiag('webrtc_dc_send_deferred', `event=${eventType}`);
                },
                onOversized: (result) => {
                  sendClientAudioDiag(
                    'webrtc_dc_send_oversized',
                    `event=${eventType} bytes=${result.byteLength ?? 0} max=${result.maxBytes ?? 0}`,
                  );
                },
                onFallback: (reason) => {
                  if (fallbackActivated || !supervisor.beginFallbackToWebSocket(reason)) {
                    return false;
                  }
                  void activateWebSocketFallback(reason, true);
                  return true;
                },
                onFailure: (code, message) => {
                  reportTerminalTransportError(code, message);
                },
              });
            }
            return;
          }
          case 'webrtc.renegotiate': {
            if (transportModeRef.current !== 'webrtc' || !webrtcClientRef.current) return;
            const handshakeEpoch =
              typeof msg.handshakeEpoch === 'number' &&
              Number.isInteger(msg.handshakeEpoch) &&
              msg.handshakeEpoch > 0
                ? msg.handshakeEpoch
                : undefined;
            if (
              handshakeEpoch !== undefined &&
              handshakeEpoch < webrtcClientRef.current.handshakeEpoch
            ) {
              return;
            }
            const interactionId =
              typeof msg.interactionId === 'string' ? msg.interactionId.trim() : '';
            const announcePrompt =
              typeof msg.announcePrompt === 'string' ? msg.announcePrompt : undefined;
            if (interactionId) {
              void webrtcClientRef.current.renegotiate({
                interactionId,
                ...(handshakeEpoch !== undefined ? { handshakeEpoch } : {}),
                ...(announcePrompt ? { announcePrompt } : {}),
              });
            }
            return;
          }
          case 'live.ready': {
            lastLiveErrorRef.current = null;
            upstreamReadyRef.current = true;
            supervisor.markLiveReady();
            const readySessionId =
              typeof msg.sessionId === 'string' && msg.sessionId.trim()
                ? msg.sessionId.trim()
                : null;
            const readyVoice =
              typeof msg.voice === 'string' && msg.voice.trim()
                ? normalizeClientLiveVoiceId(msg.voice.trim())
                : null;
            const readyConfirm = controlReconcilerRef.current?.confirmLiveReady({
              sessionId: readySessionId,
              voice: readyVoice,
            });
            const confirmedTransport: LiveVoiceTransportMode =
              msg.transport === 'webrtc' ? 'webrtc' : 'websocket';
            setActiveTransport(confirmedTransport);
            if (
              typeof msg.outputSampleRateHz === 'number' &&
              Number.isFinite(msg.outputSampleRateHz) &&
              msg.outputSampleRateHz >= 8_000
            ) {
              outputSampleRateRef.current = msg.outputSampleRateHz;
            }
            // On WebRTC, wait until Google's `interaction.connected` (`onReadyToListen`) actually fires
            // before switching the Spirit Orb from `connecting` -> `listening`, eliminating the ~1.9s fake-ready gap.
            if (confirmedTransport !== 'webrtc' || webrtcReadyToListenRef.current) {
              commitStatus((prev) =>
                isOutputCurrentlyActive() ? 'speaking' : prev === 'error' ? prev : 'listening',
              );
            }
            if (typeof msg.model === 'string') {
              setActiveModel(msg.model);
            }
            if (readyVoice && readyConfirm?.shouldSyncVoicePreference) {
              setPreferredLiveVoice(readyVoice);
            }
            reconcileControlState();
            sendClientAudioDiag('live_ready', `transport=${confirmedTransport}`);
            if (
              bootstrapAudioReadySentWsRef.current !== nextWs &&
              shouldSendBootstrapAudioReady({
                bootstrapActive: bootstrapActiveRef.current,
                transport: confirmedTransport,
                liveReady: upstreamReadyRef.current,
                webrtcReadyToListen: webrtcReadyToListenRef.current,
                playbackBlocked: playbackBlockedRef.current,
                silentMode: silentModeRef.current,
                audioContextState: fallbackCtxRef.current?.state ?? null,
              })
            ) {
              if (sendJsonSafe({ type: 'bootstrap.audio_ready' })) {
                bootstrapAudioReadySentWsRef.current = nextWs;
              }
            }
            return;
          }
          case 'live.vision.state': {
            const nextState = msg.state;
            if (
              nextState === 'active' ||
              nextState === 'standby' ||
              nextState === 'paused_privacy'
            ) {
              setVisionState(nextState);
            }
            return;
          }
          case 'live.usage': {
            const rawUsage = msg.usage;
            if (rawUsage && typeof rawUsage === 'object' && !Array.isArray(rawUsage)) {
              const rec = rawUsage as Record<string, unknown>;
              setLiveUsage({
                ...(typeof rec.inputTokens === 'number' ? { inputTokens: rec.inputTokens } : {}),
                ...(typeof rec.outputTokens === 'number' ? { outputTokens: rec.outputTokens } : {}),
                ...(typeof rec.audioInputTokens === 'number'
                  ? { audioInputTokens: rec.audioInputTokens }
                  : {}),
                ...(typeof rec.audioOutputTokens === 'number'
                  ? { audioOutputTokens: rec.audioOutputTokens }
                  : {}),
                ...(typeof rec.totalTokens === 'number' ? { totalTokens: rec.totalTokens } : {}),
                ...(typeof rec.partial === 'boolean' ? { partial: rec.partial } : {}),
                updatedAt: Date.now(),
              });
            }
            return;
          }
          case 'audio.output': {
            if (
              transportModeRef.current === 'websocket' &&
              typeof msg.data === 'string' &&
              msg.data
            ) {
              const rate =
                typeof msg.sampleRateHz === 'number'
                  ? msg.sampleRateHz
                  : outputSampleRateRef.current;
              enqueueFallbackOutputAudioChunk(msg.data, rate);
            }
            return;
          }
          case 'audio.barge_in': {
            if (transportModeRef.current === 'websocket') {
              preSinkOutputQueueRef.current.length = 0;
              fallbackSinkRef.current?.flush();
            } else {
              webrtcSinkRef.current?.suppressForBargeIn();
              if (remoteSpeakingRef.current) {
                remoteSpeakingRef.current = false;
                handlePlaybackActiveTransition(false);
              }
            }
            const now = Date.now();
            clearAssistantCaptionSync();
            transcriptBatcherRef.current?.flush();
            if (now - lastBargeInAppliedAtRef.current >= 250) {
              lastBargeInAppliedAtRef.current = now;
              audioDiagRef.current.bargeInCount += 1;
              assistantTurnFinalRef.current = true;
              assistantTranscriptStateRef.current = {
                ...assistantTranscriptStateRef.current,
                turnFinal: true,
              };
              finalizeAssistantCaption();
              commitStatus('listening');
              sendClientAudioDiag('barge_in', 'reason=server_event');
            }
            return;
          }
          case 'transcript.input': {
            const rawInput = typeof msg.text === 'string' ? msg.text : '';
            const isFinal = Boolean(msg.final);
            const cleanFull = normalizeLiveSpeechTranscript(rawInput);
            let clearCompletedPrevAssistant = false;
            if (cleanFull) {
              clearCompletedPrevAssistant = assistantTurnFinalRef.current;
              if (clearCompletedPrevAssistant) {
                clearAssistantCaptionSync();
                assistantTurnFinalRef.current = false;
                assistantTranscriptStateRef.current = {
                  queryId: '',
                  rawText: '',
                  turnFinal: false,
                };
              }
            }
            const text = formatRollingLiveCaption(rawInput);
            if (cleanFull || text) {
              transcriptBatcherRef.current?.enqueueInput({
                userText: cleanFull || undefined,
                clearAssistantText: clearCompletedPrevAssistant,
                captionText: text || undefined,
                isFinal,
                updatedAt: Date.now(),
              });
            } else if (isFinal) {
              transcriptBatcherRef.current?.flush();
            }
            if (isFinal && cleanFull && bootstrapActiveRef.current) {
              const stripped = cleanFull.replace(/[\s\p{P}]/gu, '');
              if (stripped.length >= 2) {
                setBootstrapSignal((prev) =>
                  prev.assistantTurnCompletedCount >= 1
                    ? {
                        ...prev,
                        userInteractionCount: prev.userInteractionCount + 1,
                      }
                    : prev,
                );
              }
            }
            return;
          }
          case 'transcript.output': {
            const { nextState, turnAssistantText, captionText, isFinal } =
              accumulateAssistantTranscriptOutput(
                {
                  ...assistantTranscriptStateRef.current,
                  turnFinal: assistantTurnFinalRef.current,
                },
                msg,
              );
            assistantTranscriptStateRef.current = nextState;
            assistantTurnFinalRef.current = isFinal;
            // Keep full multi-sentence turn intact (900 display units ≈ ~500 CJK chars) so
            // LiveSubtitleOverlay rolls smoothly line-by-line instead of abruptly erasing earlier words.
            if (turnAssistantText || captionText || isFinal) {
              if (bootstrapActiveRef.current) {
                bootstrapGreetingStartedRef.current = true;
              }
              scheduleSyncedAssistantCaption(nextState.queryId, {
                assistantText: turnAssistantText || undefined,
                captionText: captionText || undefined,
                isFinal,
                updatedAt: Date.now(),
              });
            }
            if (isFinal && bootstrapActiveRef.current) {
              setBootstrapSignal((prev) => ({
                ...prev,
                assistantTurnCompletedCount: prev.assistantTurnCompletedCount + 1,
              }));
            }
            return;
          }
          case 'bootstrap.identity_saved': {
            if (bootstrapActiveRef.current) {
              bootstrapGreetingStartedRef.current = true;
            }
            setBootstrapSignal((prev) => ({
              ...prev,
              identitySavedAt: Date.now(),
            }));
            return;
          }
          case 'bootstrap.dawn_applied': {
            if (bootstrapActiveRef.current) {
              bootstrapGreetingStartedRef.current = true;
            }
            setBootstrapSignal((prev) => ({
              ...prev,
              dawnAppliedAt: Date.now(),
            }));
            return;
          }
          case 'live.subtitles.style': {
            if (msg.style && typeof msg.style === 'object' && !Array.isArray(msg.style)) {
              patchLiveSubtitleStyle(msg.style as Record<string, unknown>);
            } else if (msg.patch && typeof msg.patch === 'object' && !Array.isArray(msg.patch)) {
              patchLiveSubtitleStyle(msg.patch as Record<string, unknown>);
            }
            return;
          }
          case 'live.voice.changed': {
            if (typeof msg.voice === 'string' && msg.voice.trim()) {
              const normVoice = normalizeClientLiveVoiceId(msg.voice.trim());
              if (normVoice) {
                const shouldSyncPreference = controlReconcilerRef.current?.confirmVoice(normVoice, {
                  serverInitiated: true,
                });
                if (shouldSyncPreference) {
                  setPreferredLiveVoice(normVoice);
                }
                reconcileControlState();
              }
            }
            return;
          }
          case 'live.stage_control': {
            if (
              msg.action === 'set_volume' &&
              typeof msg.volume === 'number' &&
              Number.isFinite(msg.volume)
            ) {
              const clamped = Math.max(0, Math.min(1, msg.volume));
              writePersistedLiveVoiceVolume(clamped);
              webrtcSinkRef.current?.setVolume(clamped);
              fallbackSinkRef.current?.setVolume(clamped);
            } else if (msg.action === 'end_voice') {
              pendingGracefulHangupRef.current = true;
              if (gracefulHangupTimerRef.current) {
                clearTimeout(gracefulHangupTimerRef.current);
              }
              const hasActiveAudio = isOutputCurrentlyActive();
              gracefulHangupTimerRef.current = setTimeout(
                () => {
                  gracefulHangupTimerRef.current = null;
                  if (pendingGracefulHangupRef.current) {
                    pendingGracefulHangupRef.current = false;
                    stopVoiceRef.current?.();
                  }
                },
                hasActiveAudio ? 6_500 : 2_800,
              );
            }
            return;
          }
          case 'live.output': {
            const outputId =
              typeof msg.outputId === 'string' && msg.outputId.trim()
                ? msg.outputId.trim()
                : `out_${Date.now()}`;
            const kind: 'hi0-ui' | 'html' | undefined =
              msg.kind === 'html' || msg.kind === 'hi0-ui' ? msg.kind : undefined;
            const fullText = typeof msg.text === 'string' ? msg.text : '';
            const deltaText = typeof msg.delta === 'string' ? msg.delta : '';
            const htmlDoc =
              typeof msg.html === 'string' && msg.html.trim() ? msg.html : undefined;
            const previewUrl =
              typeof msg.previewUrl === 'string' && msg.previewUrl.trim()
                ? msg.previewUrl.trim()
                : undefined;
            const outputStatus =
              typeof msg.status === 'string' && msg.status.trim()
                ? msg.status.trim()
                : undefined;
            const outputPhase =
              msg.phase === 'generating' ||
              msg.phase === 'validating' ||
              msg.phase === 'repairing' ||
              msg.phase === 'revalidating'
                ? msg.phase
                : undefined;
            const outputMilestone =
              msg.milestone === 'markup' ||
              msg.milestone === 'styles' ||
              msg.milestone === 'logic'
                ? msg.milestone
                : undefined;
            const outputCharsReceived =
              typeof msg.charsReceived === 'number' ? msg.charsReceived : undefined;
            const outputAttempt = typeof msg.attempt === 'number' ? msg.attempt : undefined;
            const title =
              typeof msg.title === 'string' && msg.title.trim() ? msg.title.trim() : undefined;
            const savedOutputPath =
              typeof msg.savedOutputPath === 'string' && msg.savedOutputPath.trim()
                ? msg.savedOutputPath.trim()
                : undefined;
            const rawSources = Array.isArray(msg.sources) ? msg.sources : [];
            const outputSources: LiveVoiceStageSource[] = [];
            for (const item of rawSources) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const url = typeof rec.url === 'string' ? rec.url.trim() : '';
              if (!url) continue;
              const domain =
                typeof rec.domain === 'string' && rec.domain.trim()
                  ? rec.domain.trim()
                  : (() => {
                      try {
                        return new URL(url).hostname.replace(/^www\./, '');
                      } catch {
                        return url;
                      }
                    })();
              const label =
                typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : domain;
              outputSources.push({ label, url, domain });
            }
            const isFinal = Boolean(msg.final);
            if (
              isFinal ||
              outputStatus === 'completed' ||
              outputStatus === 'cancelled' ||
              outputStatus === 'error'
            ) {
              setLiveActivityPhase((prev) => (prev === 'synthesizing' ? 'idle' : prev));
              setLiveCanvasActivity({ phase: 'idle' });
            }
            const now = Date.now();
            liveOutputBatcherRef.current?.enqueue({
              outputId,
              kind,
              title,
              fullText,
              deltaText,
              htmlDoc,
              previewUrl,
              outputStatus,
              ...(outputPhase ? { phase: outputPhase } : {}),
              ...(outputMilestone ? { milestone: outputMilestone } : {}),
              ...(outputCharsReceived !== undefined ? { charsReceived: outputCharsReceived } : {}),
              ...(outputAttempt !== undefined ? { attempt: outputAttempt } : {}),
              ...(outputSources.length > 0 ? { sources: outputSources } : {}),
              final: isFinal,
              sessionId: controlReconcilerRef.current?.resolveDeliverableSessionId(msg.sessionId) ?? null,
              savedOutputPath,
              updatedAt: now,
            });
            return;
          }
          case 'live.activity': {
            const rawPhase = typeof msg.phase === 'string' ? msg.phase : 'idle';
            const phase: 'idle' | 'browsing' | 'synthesizing' =
              rawPhase === 'browsing' || rawPhase === 'synthesizing' ? rawPhase : 'idle';
            const activeUrls = Array.isArray(msg.activeUrls)
              ? msg.activeUrls.filter(
                  (u): u is string => typeof u === 'string' && u.trim().length > 0,
                )
              : [];
            const activeTabIds = Array.isArray(msg.activeTabIds)
              ? msg.activeTabIds.filter(
                  (id): id is string => typeof id === 'string' && id.trim().length > 0,
                )
              : [];
            setLiveActivityPhase(phase);
            setLiveCanvasActivity({
              phase,
              activeUrls,
              activeTabIds,
              updatedAt: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now(),
            });
            return;
          }
          case 'live.sources': {
            if (!Array.isArray(msg.sources)) return;
            const nextSources: LiveVoiceStageSource[] = [];
            const seen = new Set<string>();
            for (const item of msg.sources) {
              if (!item || typeof item !== 'object') continue;
              const rec = item as Record<string, unknown>;
              const url = typeof rec.url === 'string' ? rec.url.trim() : '';
              const domain = typeof rec.domain === 'string' ? rec.domain.trim() : '';
              const label = typeof rec.label === 'string' ? rec.label.trim() : domain;
              if (!url || !domain || seen.has(url)) continue;
              seen.add(url);
              nextSources.push({ label: label || domain, url, domain });
            }
            setLiveSources(nextSources);
            updateSpatialDeliverableSources(nextSources);
            return;
          }
          case 'live.milestone': {
            const summary = formatRollingLiveCaption(
              typeof msg.summary === 'string' ? msg.summary : '',
            );
            if (summary) {
              transcriptBatcherRef.current?.flush();
              updateAssistantCaption('milestone', summary, true);
            }
            return;
          }
          case 'tool.call': {
            const now = Date.now();
            const nextStatus: 'started' | 'completed' | 'error' =
              msg.status === 'started'
                ? 'started'
                : msg.status === 'error'
                  ? 'error'
                  : 'completed';
            let applied = false;
            setRecentToolCall((prev) => {
              const next = reduceLiveVoiceToolCallEvent(prev, msg, now);
              applied = next !== prev;
              return next;
            });
            if (!applied && !(typeof msg.name === 'string' && msg.name.trim())) {
              return;
            }
            if (toolCallFadeTimerRef.current) {
              clearTimeout(toolCallFadeTimerRef.current);
              toolCallFadeTimerRef.current = null;
            }
            const clearDelayMs =
              nextStatus === 'started'
                ? 45_000
                : nextStatus === 'error'
                  ? 1_600
                  : 900;
            toolCallFadeTimerRef.current = setTimeout(() => {
              toolCallFadeTimerRef.current = null;
              if (!mountedRef.current) return;
              setRecentToolCall((prev) => (prev && prev.updatedAt === now ? null : prev));
            }, clearDelayMs);
            return;
          }
          case 'live.error': {
            const rawCode = typeof msg.code === 'string' ? msg.code : 'live_error';
            const code =
              rawCode.trim().toLowerCase() === 'missing_api_key'
                ? 'gemini_api_key_required'
                : rawCode;
            const errText =
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'Live Duplex Voice encountered an error.';
            if (isFatalLiveErrorCode(code)) {
              console.warn(`[hi0:live-voice] Fatal live.error (${code}): ${errText}`);
              sendClientAudioDiag('live_error_fatal', `code=${code} detail=${errText}`);
              supervisor.markFatalError(code);
              releaseAllResources();
              abortUnfinishedSpatialDeliverable();
              setLiveCanvasActivity({ phase: 'idle' });
              commitStatus('error');
              voiceLevelChannel.set(0);
              setActiveModel(null);
              setActiveTransport(null);
              setErrorCode(code);
              setError(errText);
              if (code === 'gemini_api_key_required' && !configured) {
                onOpenAgentSettings?.();
              }
              return;
            }
            // Non-fatal Hub error (e.g. upstream_error, attach_failed): keep supervisor and
            // nextWs.onclose attached so the subsequent abnormal close (1011) drives bounded retry.
            lastLiveErrorRef.current = { code, message: errText };
            return;
          }
          case 'desktop.spawned': {
            const spawnedId = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
            if (spawnedId) {
              const desktopSlot =
                typeof msg.desktopSlot === 'number' && Number.isFinite(msg.desktopSlot)
                  ? msg.desktopSlot
                  : null;
              const title =
                typeof msg.title === 'string' && msg.title.trim() ? msg.title.trim() : undefined;
              onDesktopSpawnedRef.current?.({
                sessionId: spawnedId,
                desktopSlot,
                ...(title ? { title } : {}),
              });
            }
            return;
          }
          case 'session.switched': {
            const switchedId = typeof msg.sessionId === 'string' ? msg.sessionId.trim() : '';
            if (switchedId) {
              controlReconcilerRef.current?.confirmSessionSwitched(switchedId);
            }
            return;
          }
          case 'live.closed': {
            const closeKind = typeof msg.closeKind === 'string' ? msg.closeKind : 'clean';
            if (closeKind === 'abnormal') {
              // Preserve supervisor and nextWs.onclose so the following Hub close frame (1011)
              // triggers LiveTransportSupervisor.handleWebSocketDisconnect().
              return;
            }
            releaseAllResources();
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
            commitStatus('idle');
            voiceLevelChannel.set(0);
            setActiveTransport(null);
            return;
          }
        }
      };

        nextWs.onerror = () => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          // Transient socket errors are followed by onclose, which coordinates retry vs terminal failure.
        };

        nextWs.onclose = (ev: CloseEvent) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current || wsRef.current !== nextWs) {
            return;
          }
          wsRef.current = null;
          appContextSyncRef.current?.reset();
          const lastLiveError = lastLiveErrorRef.current;
          const closeReason =
            lastLiveError?.message || ev.reason || `Live voice disconnected (${ev.code})`;
          const outcome = supervisor.handleWebSocketDisconnect({
            code: ev.code,
            reason: closeReason,
            ...(lastLiveError?.code ? { errorCode: lastLiveError.code } : {}),
          });
          if (outcome === 'retrying') {
            wsReadiness.markRetrying(attempt);
            return;
          }
          if (outcome === 'ignored') {
            return;
          }
          wsReadiness.markTerminalFailure();
          if (outcome === 'exhausted') {
            return;
          }
          if (outcome === 'fatal') {
            reportTerminalTransportError(
              getFatalLiveErrorCodeForCloseCode(ev.code) ?? lastLiveError?.code ?? 'live_error',
              closeReason,
            );
            if (ev.code === 4400 && !configured) {
              onOpenAgentSettings?.();
            }
            return;
          }
          releaseAllResources();
          abortUnfinishedSpatialDeliverable();
          setLiveCanvasActivity({ phase: 'idle' });
          voiceLevelChannel.set(0);
          setActiveModel(null);
          setActiveTransport(null);
          commitStatus((prev) => (prev === 'error' ? 'error' : 'idle'));
        };

        return nextWs;
      };

      openLiveWebSocket(useWebRtcPrimary ? 'webrtc' : 'websocket');

      if (isSilentStart) {
        // Silent subtitle-only awakening: stay connected over WebSocket with zero mic prompt
        // and muted speaker output so user can converse via the native bottom capsule composer.
        return;
      }

      if (!useWebRtcPrimary) {
        if (isBootstrapStart) {
          // In first-boot awakening (`isBootstrapStart`), initialize speaker playback + vocal RMS meter
          // immediately at t=0ms BEFORE awaiting `getUserMedia` so the greeting plays out loud and the
          // Spirit Orb pulses with voice energy even while a browser mic permission prompt is open.
          ensureVocalMeterStarted();
          void activateWebSocketFallback('bootstrap_immediate_output', false);
        } else if (AudioCtxCtor) {
          // On standard WebSocket starts, initialize the speaker output sink immediately in parallel
          // with previous AudioContext teardown and `getUserMedia()` so first audio drains without waiting.
          void activateWebSocketFallback(
            preferredTransport === 'websocket' ? 'preferred_websocket' : 'webrtc_unsupported',
            false,
          );
        }
      }

      // Wait briefly for any previous AudioContext.close() to settle before calling getUserMedia()
      if (!claimedPrewarm && closingAudioCtxPromiseRef.current) {
        await Promise.race([
          closingAudioCtxPromiseRef.current,
          new Promise<void>((resolve) => setTimeout(resolve, 180)),
        ]);
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
      }

      let stream: MediaStream;
      let micUnavailable = false;
      try {
        if (
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices?.getUserMedia
        ) {
          micUnavailable = true;
          throw new Error('mic_unavailable');
        }
        if (claimedPrewarm && !claimedPrewarm.cancelled) {
          stream = claimedPrewarm.stream ?? (await claimedPrewarm.promise);
        } else {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { ...LIVE_MIC_AUDIO_CONSTRAINTS },
          });
        }
      } catch (_err) {
        if (
          startEpochRef.current !== myEpoch ||
          !mountedRef.current ||
          supervisor.isDisposed ||
          wsReadiness.currentState === 'failed'
        ) {
          if (startEpochRef.current === myEpoch) {
            releaseAllResources({ closeAudioContext: true });
          }
          return;
        }
        if (isBootstrapStart) {
          // Graceful degradation when mic permission is denied or unavailable during first-boot:
          // preserve the open Live WebSocket, speaker audio output, and subtitles so the user
          // hears the greeting and can reply via the bottom capsule composer without getting stuck.
          sendClientAudioDiag('mic_denied_bootstrap_fallback');
          setBootstrapSignal((prev) => ({
            ...prev,
            micDeniedAt: Date.now(),
          }));
          ensureVocalMeterStarted();
          await activateWebSocketFallback(
            'bootstrap_mic_denied',
            transportModeRef.current === 'webrtc',
          );
          return;
        }
        releaseAllResources();
        commitStatus('error');
        setActiveModel(null);
        const nextCode = micUnavailable ? 'mic_unavailable' : 'mic_permission_denied';
        setErrorCode(nextCode);
        setError(resolveLiveVoiceErrorMessage(nextCode));
        return;
      } finally {
        micAcquisitionPending = false;
      }

      if (
        startEpochRef.current !== myEpoch ||
        !mountedRef.current ||
        supervisor.isDisposed ||
        wsReadiness.currentState === 'failed'
      ) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore
          }
        }
        if (startEpochRef.current === myEpoch) {
          releaseAllResources({ closeAudioContext: true });
        }
        return;
      }
      mediaStreamRef.current = stream;
      micDisconnectCleanupRef.current = attachMicDisconnectRecovery({
        initialStream: stream,
        mediaDevices: navigator.mediaDevices,
        isActive: () => startEpochRef.current === myEpoch && mountedRef.current,
        onStreamReplaced: async (nextStream, _prevStream, reason) => {
          mediaStreamRef.current = nextStream;
          if (transportModeRef.current === 'webrtc') {
            const bridge = webrtcPreRollBridgeRef.current;
            bridge?.replaceRawMicStream(nextStream);
            if (webrtcClientRef.current) {
              await webrtcClientRef.current.replaceLocalMediaStream(nextStream, {
                deferTrackSwap: bridge?.isPreRollOutboundActive ?? false,
              });
            }
          } else {
            const fCtx = fallbackCtxRef.current;
            if (fCtx && fCtx.state !== 'closed') {
              if (micCaptureRef.current) {
                if (micSourceRef.current) {
                  try {
                    micSourceRef.current.disconnect();
                  } catch {
                    // Ignore
                  }
                }
                const nextMicSource = fCtx.createMediaStreamSource(nextStream);
                micCaptureRef.current.replaceSource(nextMicSource);
                micSourceRef.current = nextMicSource;
              } else {
                attachFallbackMicStream(fCtx, nextStream);
              }
            }
          }
          sendClientAudioDiag('mic_recovered', `reason=${reason}`);
        },
        onRecoveryFailed: (err, reason) => {
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          const errDetail =
            err instanceof Error && err.message ? err.message : 'Microphone was disconnected.';
          console.warn(`[hi0:live-voice] Microphone disconnected (${reason}): ${errDetail}`);
          sendClientAudioDiag('mic_disconnected', `reason=${reason} detail=${errDetail}`);
          releaseAllResources();
          abortUnfinishedSpatialDeliverable();
          setLiveCanvasActivity({ phase: 'idle' });
          commitStatus('error');
          voiceLevelChannel.set(0);
          setActiveModel(null);
          setActiveTransport(null);
          setErrorCode('mic_disconnected');
          setError(errDetail);
        },
      });

      const finishWebSocketStartup = async (fallbackReason: string) => {
        await activateWebSocketFallback(fallbackReason, false);
        if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
        const activeMicStream = mediaStreamRef.current ?? stream;
        if (
          fallbackCtxRef.current &&
          fallbackCtxRef.current.state !== 'closed' &&
          !micCaptureRef.current
        ) {
          attachFallbackMicStream(fallbackCtxRef.current, activeMicStream);
        }
      };

      if (transportModeRef.current === 'webrtc') {
        webrtcReadyToListenRef.current = false;
        // Start capturing pre-connect speech IMMEDIATELY at t=0ms so words spoken right after
        // clicking the Spirit Orb replay natively straight into the `gemini-live-duplex-1` WebRTC
        // audio track as soon as the peer connection opens, with zero STT roundtrip!
        let preRollBridge: WebRtcPreRollAudioBridge | null = null;
        if (AudioCtxCtor) {
          try {
            const pCtx = new AudioCtxCtor();
            passiveMicCtxRef.current = pCtx;
            attachAudioContextResumeGuard(pCtx, {
              isActive: () =>
                startEpochRef.current === myEpoch &&
                mountedRef.current &&
                passiveMicCtxRef.current === pCtx,
              onStateChange: () => {
                sendClientAudioDiag('passive_ctx_state');
              },
            });
            preRollBridge = new WebRtcPreRollAudioBridge({
              audioCtx: pCtx,
              rawMicStream: stream,
            });
            webrtcPreRollBridgeRef.current = preRollBridge;
          } catch {
            // Fall back to direct mic stream without pre-roll bridge if WebAudio fails
            preRollBridge = null;
          }
        }

        // Wait for local loopback control WS to open (typically <5ms) before sending SDP offer
        const activeWs = wsRef.current;
        const wsReady =
          activeWs && activeWs.readyState === WebSocket.OPEN
            ? true
            : await wsReadiness.waitUntilReady();
        if (!wsReady || startEpochRef.current !== myEpoch || !mountedRef.current) {
          if (startEpochRef.current === myEpoch) {
            releaseAllResources({ closeAudioContext: true });
          }
          return;
        }
        if (transportModeRef.current !== 'webrtc') {
          await finishWebSocketStartup('ws_retry_during_startup_wait');
          if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
          ensureVocalMeterStarted();
          return;
        }

        const webrtcSink = new WebRtcAudioPlaybackSink(readPersistedLiveVoiceVolume(), {
          onPlaybackBlockedChange: (blocked, err) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            if (
              !blocked &&
              ((webrtcSinkRef.current !== null && webrtcSinkRef.current !== webrtcSink) ||
                Boolean(fallbackSinkRef.current?.isPlaybackBlocked))
            ) {
              return;
            }
            playbackBlockedRef.current = blocked;
            setPlaybackBlocked(blocked);
            if (blocked) {
              const detail = err instanceof Error ? err.message : 'NotAllowedError';
              console.warn(
                '[hi0:live-voice] Remote audio playback blocked by browser autoplay policy; waiting for user gesture unlock.',
                err,
              );
              sendClientAudioDiag('audio_playback_blocked', detail);
            } else {
              sendClientAudioDiag('audio_playback_resumed');
            }
          },
        });
        webrtcSinkRef.current = webrtcSink;

        const webrtcClient = new GeminiLiveWebRtcClient({
          mediaStream: mediaStreamRef.current ?? stream,
          ...(preRollBridge ? { initialOutboundStream: preRollBridge.outboundStream } : {}),
          audioSink: webrtcSink,
          sendSignaling: sendJsonSafe,
          onImmediateBargeIn: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            const now = Date.now();
            if (remoteSpeakingRef.current) {
              remoteSpeakingRef.current = false;
              handlePlaybackActiveTransition(false);
            }
            transcriptBatcherRef.current?.flush();
            if (now - lastBargeInAppliedAtRef.current >= 250) {
              lastBargeInAppliedAtRef.current = now;
              audioDiagRef.current.bargeInCount += 1;
              assistantTurnFinalRef.current = true;
              assistantTranscriptStateRef.current = {
                ...assistantTranscriptStateRef.current,
                turnFinal: true,
              };
              finalizeAssistantCaption();
              commitStatus('listening');
              sendClientAudioDiag('barge_in', `reason=dc_${reason}`);
            }
          },
          onDataChannelOpen: ({ renegotiated }) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            setActiveTransport('webrtc');
            sendClientAudioDiag(
              renegotiated ? 'webrtc_renegotiated' : 'webrtc_connected',
              `prewarm=${Boolean(claimedPrewarm)}`,
            );
          },
          onReadyToListen: ({ renegotiated, reason }) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            webrtcReadyToListenRef.current = true;
            commitStatus((prev) =>
              isOutputCurrentlyActive() ? 'speaking' : prev === 'error' ? prev : 'listening',
            );
            if (renegotiated) return;
            const currentSock = wsRef.current;
            if (
              currentSock !== null &&
              bootstrapAudioReadySentWsRef.current !== currentSock &&
              shouldSendBootstrapAudioReady({
                bootstrapActive: bootstrapActiveRef.current,
                transport: transportModeRef.current,
                liveReady: upstreamReadyRef.current,
                webrtcReadyToListen: webrtcReadyToListenRef.current,
                renegotiated,
                playbackBlocked: playbackBlockedRef.current,
                silentMode: silentModeRef.current,
                audioContextState: fallbackCtxRef.current?.state ?? null,
              })
            ) {
              if (sendJsonSafe({ type: 'bootstrap.audio_ready' })) {
                bootstrapAudioReadySentWsRef.current = currentSock;
              }
            }
            const bridge = webrtcPreRollBridgeRef.current;
            if (!bridge) return;
            const sender = webrtcClientRef.current?.getAudioSender() ?? null;
            const result = bridge.commitToSender(sender);
            sendClientAudioDiag(
              'preroll_commit',
              `reason=${reason} speech=${result.replayedSpeech} frames=${result.frames} durMs=${result.durationMs}`,
            );
          },
          onFallbackNeeded: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            supervisor.beginFallbackToWebSocket(reason);
            void activateWebSocketFallback(reason, true);
          },
          onRuntimeError: (reason) => {
            if (startEpochRef.current !== myEpoch || !mountedRef.current) return;
            console.warn(`[hi0:live-voice] WebRTC runtime error: ${reason}`);
            sendClientAudioDiag('webrtc_disconnected', `reason=${reason}`);
            releaseAllResources();
            abortUnfinishedSpatialDeliverable();
            setLiveCanvasActivity({ phase: 'idle' });
            commitStatus('error');
            voiceLevelChannel.set(0);
            setActiveModel(null);
            setActiveTransport(null);
            setErrorCode('webrtc_disconnected');
            setError(`Live WebRTC connection lost (${reason}).`);
          },
        });
        webrtcClientRef.current = webrtcClient;
        void webrtcClient.start();
      } else {
        await finishWebSocketStartup(
          useWebRtcPrimary
            ? 'early_ws_retry_fallback'
            : preferredTransport === 'websocket'
              ? 'preferred_websocket'
              : 'webrtc_unsupported',
        );
      }

      if (startEpochRef.current !== myEpoch || !mountedRef.current) return;

      ensureVocalMeterStarted();
    },
    [
      clearAssistantCaptionSync,
      commitStatus,
      configured,
      enqueueFallbackOutputAudioChunk,
      finalizeAssistantCaption,
      handlePlaybackActiveTransition,
      isOutputCurrentlyActive,
      maybeSendDeferredBootstrapAudioReady,
      onOpenAgentSettings,
      preferredModel,
      releaseAllResources,
      sampleCurrentSpeakerRms,
      scheduleSyncedAssistantCaption,
      sendActiveDeliverableContext,
      reconcileControlState,
      sendClientAudioDiag,
      teardownWebRtcPrimaryOnly,
      updateAssistantCaption,
      updateUserCaption,
      voiceLevelChannel,
    ],
  );

  // Keep active Live Voice socket synced with open Spatial Canvas interactive apps & live app events
  useEffect(() => {
    const syncContext = () => {
      sendActiveDeliverableContext();
    };
    const unsubDeliverable = subscribeSpatialDeliverable(syncContext);
    const unsubAppEvents = subscribeSpatialAppEvents((ev) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      try {
        sock.send(
          JSON.stringify({
            type: 'app.event',
            outputId: ev.outputId,
            title: ev.title,
            summary: ev.summary,
            ...(ev.important ? { important: true } : {}),
          }),
        );
      } catch {
        // Ignore send race
      }
    });
    const unsubCancel = subscribeSpatialDeliverableCancel((outputId) => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return;
      try {
        sock.send(JSON.stringify({ type: 'ui.cancel', outputId }));
      } catch {
        // Ignore send race
      }
    });
    return () => {
      unsubDeliverable();
      unsubAppEvents();
      unsubCancel();
    };
  }, [sendActiveDeliverableContext]);

  const toggle = useCallback(() => {
    const currentStatus = statusRef.current;
    if (
      currentStatus === 'connecting' ||
      currentStatus === 'listening' ||
      currentStatus === 'speaking'
    ) {
      stop();
      return;
    }
    void start();
  }, [start, stop]);

  // Keep active Live Voice persona hot-synced whenever changed from Settings UI mid-call.
  // Non-OPEN changes remain in the reconciler and replay automatically on socket open / live.ready.
  useEffect(() => {
    controlReconcilerRef.current?.setDesiredVoice(preferredVoice);
    reconcileControlState();
  }, [preferredVoice, reconcileControlState]);

  // Keep active Live Voice target session synchronized ONLY when switching to a genuinely
  // different session than the one already bound on the server (avoids destructive state resets).
  useEffect(() => {
    controlReconcilerRef.current?.setDesiredSessionId(sessionId);
    reconcileControlState();
  }, [sessionId, reconcileControlState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const unclaimedCtx = preUnlockedAudioCtxRef.current;
      preUnlockedAudioCtxRef.current = null;
      if (unclaimedCtx) {
        closeAudioContextTracked(unclaimedCtx);
      }
      releaseAllResources({ closeAudioContext: true });
      voiceLevelChannel.clearListeners();
    };
  }, [closeAudioContextTracked, preUnlockedAudioCtxRef, releaseAllResources, voiceLevelChannel]);

  const sendTextTurn = useCallback(
    (text: string, opts?: { muteReplyAudio?: boolean }): boolean => {
      const clean = text.trim();
      const sock = wsRef.current;
      if (!clean || !sock || sock.readyState !== WebSocket.OPEN) return false;
      try {
        sock.send(
          JSON.stringify({
            type: 'text.input',
            text: clean,
            muteReplyAudio: opts?.muteReplyAudio ?? silentModeRef.current,
          }),
        );
        if (bootstrapActiveRef.current) {
          setBootstrapSignal((prev) => ({
            ...prev,
            userInteractionCount: prev.userInteractionCount + 1,
          }));
        }
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const setOutputMuted = useCallback((muted: boolean) => {
    silentModeRef.current = muted;
    setSilentMode(muted);
    const sock = wsRef.current;
    if (sock && sock.readyState === WebSocket.OPEN) {
      try {
        sock.send(JSON.stringify({ type: 'audio.mute_output', muted }));
      } catch {
        // Ignore send race
      }
    }
  }, []);

  const sendBootstrapProgress = useCallback((ready: boolean): boolean => {
    const sock = wsRef.current;
    if (!sock || sock.readyState !== WebSocket.OPEN) return false;
    try {
      sock.send(JSON.stringify({ type: 'bootstrap.progress', ready }));
      return true;
    } catch {
      return false;
    }
  }, []);

  const sendBootstrapStageCue = useCallback(
    (cue: 'ready' | 'quiet_pause' | 'mission_running', mission?: string): boolean => {
      const sock = wsRef.current;
      if (!sock || sock.readyState !== WebSocket.OPEN) return false;
      try {
        sock.send(
          JSON.stringify({
            type: 'bootstrap.stage_cue',
            cue,
            ...(mission ? { mission } : {}),
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const launchBootstrapMission = useCallback(
    (instruction: string, label?: string): boolean => {
      const cleanInstruction = instruction.trim();
      const sock = wsRef.current;
      if (!cleanInstruction || !sock || sock.readyState !== WebSocket.OPEN) return false;
      try {
        sock.send(
          JSON.stringify({
            type: 'bootstrap.launch_mission',
            instruction: cleanInstruction,
            ...(label?.trim() ? { label: label.trim() } : {}),
          }),
        );
        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  const completeBootstrap = useCallback(
    (opts?: { userTranscript?: string }) => {
      bootstrapActiveRef.current = false;
      controlReconcilerRef.current?.completeBootstrap({
        userTranscript: opts?.userTranscript,
      });
      reconcileControlState();
    },
    [reconcileControlState],
  );

  const active =
    status === 'connecting' || status === 'listening' || status === 'speaking';

  const sessionOwnerRef = useRef<symbol>(Symbol('live-voice-session'));
  const reconnectWithModel = useCallback(
    async (model?: PreferredLiveVoiceModel) => {
      const targetModel = model ?? resolvePreferredLiveVoiceModel();
      await start(targetModel);
    },
    [start],
  );

  useEffect(() => {
    publishLiveVoiceSessionState(
      {
        active,
        status,
        activeModel,
        reconnect: reconnectWithModel,
      },
      sessionOwnerRef.current,
    );
  }, [active, activeModel, reconnectWithModel, status]);

  useEffect(() => {
    const owner = sessionOwnerRef.current;
    return () => {
      resetLiveVoiceSessionState(owner);
    };
  }, []);

  const localizedError = errorCode
    ? resolveLiveVoiceErrorMessage(errorCode, undefined, locale)
    : error
      ? resolveLiveVoiceErrorMessage('live_error', undefined, locale)
      : null;

  return useMemo(
    () => ({
      status,
      active,
      voiceLevelChannel,
      caption,
      userCaption,
      assistantCaption,
      turnTranscript,
      liveOutput,
      liveSources,
      subtitleStyle,
      clearLiveOutput,
      recentToolCall,
      liveActivityPhase,
      error: localizedError,
      errorCode,
      playbackBlocked,
      resumeBlockedAudio,
      activeModel,
      activeTransport,
      visionState,
      liveUsage,
      experimentalDuplexEnabled,
      preferredVoice,
      setPreferredVoice: setPreferredLiveVoice,
      preferredModel,
      start,
      stop,
      toggle,
      prewarmMic,
      cancelPrewarmMic,
      prepareBootstrapAudio,
      cancelBootstrapAudioPrep,
      sendTextTurn,
      setOutputMuted,
      sendBootstrapProgress,
      sendBootstrapStageCue,
      launchBootstrapMission,
      completeBootstrap,
      bootstrapSignal,
      silentMode,
    }),
    [
      active,
      activeModel,
      activeTransport,
      assistantCaption,
      bootstrapSignal,
      cancelBootstrapAudioPrep,
      cancelPrewarmMic,
      caption,
      clearLiveOutput,
      completeBootstrap,
      errorCode,
      experimentalDuplexEnabled,
      launchBootstrapMission,
      liveActivityPhase,
      liveOutput,
      liveSources,
      liveUsage,
      localizedError,
      playbackBlocked,
      preferredModel,
      preferredVoice,
      prepareBootstrapAudio,
      prewarmMic,
      recentToolCall,
      resumeBlockedAudio,
      sendBootstrapProgress,
      sendBootstrapStageCue,
      sendTextTurn,
      setOutputMuted,
      silentMode,
      start,
      status,
      stop,
      subtitleStyle,
      toggle,
      turnTranscript,
      userCaption,
      visionState,
      voiceLevelChannel,
    ],
  );
}
