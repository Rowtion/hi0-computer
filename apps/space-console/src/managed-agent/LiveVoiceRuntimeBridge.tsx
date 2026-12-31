import './live-voice-overlays.css';
import type { VoiceBootstrapPhase } from '@hi0/protocol';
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

export interface LiveVoiceRuntimeState {
  active: boolean;
  status: LiveVoiceStatus;
  voiceLevelChannel: LiveVoiceLevelChannel;
  hasAssistantCaption: boolean;
  assistantCaptionText?: string | null;
  userCaptionText?: string | null;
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
  prepareBootstrapAudio: (opts?: { silent?: boolean; skipHubPrewarm?: boolean }) => void;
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
  getLatestUserCaption?: () => LiveVoiceCaption | null;
}

export interface LiveVoiceRuntimeBridgeProps {
  sessionId: string | null;
  configured: boolean;
  bootstrapPhase?: VoiceBootstrapPhase;
  onOpenAgentSettings?: () => void;
  onDesktopSpawned?: (info: LiveVoiceDesktopSpawnedInfo) => void;
  controllerRef: MutableRefObject<LiveVoiceRuntimeController | null>;
  preUnlockedAudioCtxRef?: MutableRefObject<AudioContext | null>;
  onStateChange: (next: LiveVoiceRuntimeState) => void;
  onReady: (controller: LiveVoiceRuntimeController) => void;
  watchBootstrapUserCaption?: boolean;
  onBootstrapUserCaption?: (caption: LiveVoiceCaption | null) => void;
  forwardCaptionTexts?: boolean;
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
  bootstrapPhase,
  onOpenAgentSettings,
  onDesktopSpawned,
  controllerRef,
  preUnlockedAudioCtxRef,
  onStateChange,
  onReady,
  watchBootstrapUserCaption = false,
  onBootstrapUserCaption,
  forwardCaptionTexts = false,
  visible,
  ambientProps,
  subtitleProps,
}: LiveVoiceRuntimeBridgeProps) {
  const liveVoice = useLiveDuplexVoice({
    sessionId,
    configured,
    bootstrapPhase,
    onOpenAgentSettings,
    onDesktopSpawned,
    preUnlockedAudioCtxRef,
  });

  const readyNotifiedRef = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onBootstrapUserCaptionRef = useRef(onBootstrapUserCaption);
  onBootstrapUserCaptionRef.current = onBootstrapUserCaption;
  const latestUserCaptionRef = useRef<LiveVoiceCaption | null>(liveVoice.userCaption);
  latestUserCaptionRef.current = liveVoice.userCaption;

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
    getLatestUserCaption: () => latestUserCaptionRef.current,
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
  const assistantCaptionText =
    forwardCaptionTexts && liveVoice.active
      ? liveVoice.assistantCaption?.text?.trim() || null
      : null;
  const userCaptionText =
    forwardCaptionTexts && liveVoice.active
      ? liveVoice.userCaption?.text?.trim() || null
      : null;

  useEffect(() => {
    onStateChangeRef.current({
      active: liveVoice.active,
      status: liveVoice.status,
      voiceLevelChannel: liveVoice.voiceLevelChannel,
      hasAssistantCaption,
      assistantCaptionText,
      userCaptionText,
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
    hasAssistantCaption,
    assistantCaptionText,
    userCaptionText,
    liveVoice.turnTranscript,
    liveVoice.error,
    liveVoice.errorCode,
    liveVoice.playbackBlocked,
    liveVoice.silentMode,
    liveVoice.recentToolCall,
    liveVoice.liveActivityPhase,
    liveVoice.bootstrapSignal,
  ]);

  // Only forward user captions out of the bridge during Act 3 (`docked_missions`) so
  // normal voice sessions never re-render SpiritOrbDock on partial ASR captions.
  useEffect(() => {
    if (!watchBootstrapUserCaption) return;
    onBootstrapUserCaptionRef.current?.(liveVoice.userCaption);
  }, [watchBootstrapUserCaption, liveVoice.userCaption]);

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
