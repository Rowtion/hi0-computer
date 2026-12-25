export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = 'gemini-live-duplex-1' | 'gemini-live-1';

export type LiveVoiceTransportMode = 'webrtc' | 'websocket';

export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-1';
export const LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model.v2';
const LIVE_VOICE_VOLUME_STORAGE_KEY = 'hi0.liveVoice.volume.v1';

export function readPersistedLiveVoiceVolume(): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LIVE_VOICE_VOLUME_STORAGE_KEY);
      if (raw !== null) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          return Math.max(0, Math.min(1, parsed));
        }
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return 1.0;
}

export function writePersistedLiveVoiceVolume(volume: number): void {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1.0));
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_VOLUME_STORAGE_KEY, String(clamped));
    }
  } catch {
    // Ignore storage access errors
  }
}

export function readPersistedLiveVoiceModel(): PreferredLiveVoiceModel {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(LIVE_VOICE_MODEL_STORAGE_KEY)?.trim();
      if (stored === 'gemini-live-1' || stored === 'gemini-live-duplex-1') {
        return stored;
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_LIVE_VOICE_MODEL;
}

export function writePersistedLiveVoiceModel(model: PreferredLiveVoiceModel): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_MODEL_STORAGE_KEY, model);
    }
  } catch {
    // Ignore storage access errors
  }
}

export interface LiveVoiceCaption {
  speaker: 'user' | 'assistant' | 'milestone';
  text: string;
  final: boolean;
  updatedAt: number;
}

export interface LiveVoiceRecentToolCall {
  callId: string;
  name: string;
  status: 'started' | 'completed' | 'error';
  detail?: string;
  startedAt: number;
  updatedAt: number;
}

export interface LiveVoiceVisualOutput {
  outputId: string;
  kind?: 'hi0-ui' | 'html';
  title?: string;
  text: string;
  html?: string;
  previewUrl?: string;
  status?: string;
  final: boolean;
  savedOutputPath?: string;
  updatedAt: number;
}

export interface LiveVoiceStageSource {
  label: string;
  url: string;
  domain: string;
}

export interface LiveVoiceTurnTranscript {
  userText: string;
  assistantText: string;
  updatedAt: number;
}

export interface LiveVoiceStartOptions {
  bootstrap?: boolean;
  locale?: 'zh-Hans' | 'en';
  silent?: boolean;
}

export interface LiveVoiceBootstrapSignal {
  identitySavedAt: number | null;
  dawnAppliedAt: number | null;
  userInteractionCount: number;
  assistantTurnCompletedCount: number;
  micDeniedAt: number | null;
}
