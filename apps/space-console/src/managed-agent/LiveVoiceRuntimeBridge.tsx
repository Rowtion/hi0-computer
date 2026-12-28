import './live-voice-overlays.css';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { LiveSubtitleOverlay, type LiveSubtitleOverlayProps } from './LiveSubtitleOverlay';
import {
  LiveVoiceAmbientOverlay,
  type LiveVoiceAmbientOverlayProps,
} from './LiveVoiceAmbientOverlay';
import type {
  LiveVoiceBootstrapSignal,
  LiveVoiceCaption,
  LiveVoiceLevelChannel,
  LiveVoiceRecentToolCall,
  LiveVoiceStartOptions,
  LiveVoiceStatus,
  LiveVoiceTurnTranscript,
  PreferredLiveVoiceModel,
} from './live-voice-preferences';
import {
  useLiveDuplexVoice,
  type LiveVoiceDesktopSpawnedInfo,
} from './useLiveDuplexVoice';
import { registerLiveVoiceRuntimeBridge } from './live-voice-bridge-registry';

interface LiveVoiceFinalizedUserTurn {
  text: string;
  updatedAt: number;
}

export interface LiveVoiceRuntimeState {
  active: boolean;
  status: LiveVoiceStatus;
  voiceLevelChannel: LiveVoiceLevelChannel;
  finalizedUserTurn: LiveVoiceFinalizedUserTurn | null;
  hasAssistantCaption: boolean;
  turnTranscript: LiveVoiceTurnTranscript | null;
  error: string | null;
  errorCode: string | null;
  playbackBlocked: boolean;
  silentMode: boolean;
  recentToolCall: LiveVoiceRecentToolCall | null;
  liveActivityPhase: 'idle' | 'browsing' | 'synthesizing';
  bootstrapSignal: LiveVoiceBootstrapSignal;
}

export interface LiveVoiceRuntimeController {
  prepareBootstrapAudio: (opts?: { silent?: boolean }) => void;
  cancelBootstrapAudioPrep: () => void;
  prewarmMic: (opts?: { force?: boolean; ttlMs?: number }) => void;
  cancelPrewarmMic: () => void;
  start: (
    overrideModel?: PreferredLiveVoiceModel,
    startOpts?: LiveVoiceStartOptions,
  ) => Promise<void>;
  stop: () => void;
  toggle: () => void;
  resumeBlockedAudio: () => Promise<boolean>;
  sendTextTurn: (text: string, opts?: { muteReplyAudio?: boolean }) => boolean;
  launchBootstrapMission: (instruction: string, label?: string) => boolean;
  completeBootstrap: (opts?: { userTranscript?: string }) => void;
  sendBootstrapProgress: (ready: boolean) => boolean;
  sendBootstrapStageCue: (
    cue: 'ready' | 'quiet_pause' | 'mission_running',
    mission?: string,
  ) => boolean;
}

export interface LiveVoiceRuntimeBridgeProps {
  sessionId: string | null;
  configured: boolean;
  onOpenAgentSettings?: () => void;
  onDesktopSpawned?: (info: LiveVoiceDesktopSpawnedInfo) => void;
  controllerRef: MutableRefObject<LiveVoiceRuntimeController | null>;
  preUnlockedAudioCtxRef?: MutableRefObject<AudioContext | null>;
  onStateChange: (next: LiveVoiceRuntimeState) => void;
  onReady: (controller: LiveVoiceRuntimeController) => void;
  visible: boolean;
  ambientProps: LiveVoiceAmbientOverlayProps;
  subtitleProps: Omit<
    LiveSubtitleOverlayProps,
    'userCaption' | 'assistantCaption' | 'fallbackCaption'
  > & {
    userCaption?: LiveVoiceCaption | null;
    assistantCaption?: LiveVoiceCaption | null;
    fallbackCaption?: LiveVoiceCaption | null;
  };
}

export function LiveVoiceRuntimeBridge({
  sessionId,
  configured,
  onOpenAgentSettings,
  onDesktopSpawned,
  controllerRef,
  preUnlockedAudioCtxRef,
  onStateChange,
  onReady,
  visible,
  ambientProps,
  subtitleProps,
}: LiveVoiceRuntimeBridgeProps) {
  const liveVoice = useLiveDuplexVoice({
    sessionId,
    configured,
    onOpenAgentSettings,
    onDesktopSpawned,
    preUnlockedAudioCtxRef,
  });

  const readyNotifiedRef = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  const controller: LiveVoiceRuntimeController = {
    prepareBootstrapAudio: liveVoice.prepareBootstrapAudio,
    cancelBootstrapAudioPrep: liveVoice.cancelBootstrapAudioPrep,
    prewarmMic: liveVoice.prewarmMic,
    cancelPrewarmMic: liveVoice.cancelPrewarmMic,
    start: liveVoice.start,
    stop: liveVoice.stop,
    toggle: liveVoice.toggle,
    resumeBlockedAudio: liveVoice.resumeBlockedAudio,
    sendTextTurn: liveVoice.sendTextTurn,
    launchBootstrapMission: liveVoice.launchBootstrapMission,
    completeBootstrap: liveVoice.completeBootstrap,
    sendBootstrapProgress: liveVoice.sendBootstrapProgress,
    sendBootstrapStageCue: liveVoice.sendBootstrapStageCue,
  };
  controllerRef.current = controller;

  useEffect(() => {
    if (!readyNotifiedRef.current) {
      readyNotifiedRef.current = true;
      onReadyRef.current(controllerRef.current!);
    }
    return () => {
      controllerRef.current = null;
    };
  }, [controllerRef]);

  const hasAssistantCaption = Boolean(liveVoice.assistantCaption?.text);
  const lastFinalizedUserTurnRef = useRef<{ text: string; updatedAt: number } | null>(null);
  if (!liveVoice.active) {
    lastFinalizedUserTurnRef.current = null;
  } else if (liveVoice.userCaption?.final && liveVoice.userCaption.text.trim().length > 0) {
    const prev = lastFinalizedUserTurnRef.current;
    if (
      prev === null ||
      prev.updatedAt !== liveVoice.userCaption.updatedAt ||
      prev.text !== liveVoice.userCaption.text
    ) {
      lastFinalizedUserTurnRef.current = {
        text: liveVoice.userCaption.text,
        updatedAt: liveVoice.userCaption.updatedAt,
      };
    }
  }
  const finalizedUserTurn = lastFinalizedUserTurnRef.current;

  useEffect(() => {
    onStateChangeRef.current({
      active: liveVoice.active,
      status: liveVoice.status,
      voiceLevelChannel: liveVoice.voiceLevelChannel,
      finalizedUserTurn,
      hasAssistantCaption,
      turnTranscript: liveVoice.turnTranscript,
      error: liveVoice.error,
      errorCode: liveVoice.errorCode,
      playbackBlocked: liveVoice.playbackBlocked,
      silentMode: liveVoice.silentMode,
      recentToolCall: liveVoice.recentToolCall,
      liveActivityPhase: liveVoice.liveActivityPhase ?? 'idle',
      bootstrapSignal: liveVoice.bootstrapSignal,
    });
  }, [
    liveVoice.active,
    liveVoice.status,
    liveVoice.voiceLevelChannel,
    finalizedUserTurn,
    hasAssistantCaption,
    liveVoice.turnTranscript,
    liveVoice.error,
    liveVoice.errorCode,
    liveVoice.playbackBlocked,
    liveVoice.silentMode,
    liveVoice.recentToolCall,
    liveVoice.liveActivityPhase,
    liveVoice.bootstrapSignal,
  ]);

  const resolvedSubtitleProps: LiveSubtitleOverlayProps = {
    ...subtitleProps,
    userCaption:
      subtitleProps.userCaption !== undefined ? subtitleProps.userCaption : liveVoice.userCaption,
    assistantCaption:
      subtitleProps.assistantCaption !== undefined
        ? subtitleProps.assistantCaption
        : liveVoice.assistantCaption,
    fallbackCaption:
      subtitleProps.fallbackCaption !== undefined
        ? subtitleProps.fallbackCaption
        : liveVoice.caption,
  };

  if (!visible) {
    if (!resolvedSubtitleProps.active) return null;
    return <LiveSubtitleOverlay {...resolvedSubtitleProps} />;
  }

  return (
    <>
      <LiveVoiceAmbientOverlay {...ambientProps} />
      <LiveSubtitleOverlay {...resolvedSubtitleProps} />
    </>
  );
}

registerLiveVoiceRuntimeBridge(LiveVoiceRuntimeBridge);
