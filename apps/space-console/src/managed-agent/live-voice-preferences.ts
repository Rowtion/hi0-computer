export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = string;

export type LiveVoiceTransportMode = 'webrtc' | 'websocket';

const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-1';
const VALID_LIVE_VOICE_MODEL_RE = /^(?:models\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model.v2';
const LIVE_VOICE_VOLUME_STORAGE_KEY = 'hi0.liveVoice.volume.v1';

export function normalizeLiveVoiceModel(raw: unknown): PreferredLiveVoiceModel | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !VALID_LIVE_VOICE_MODEL_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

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
      const stored = normalizeLiveVoiceModel(localStorage.getItem(LIVE_VOICE_MODEL_STORAGE_KEY));
      if (stored) {
        return stored;
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_LIVE_VOICE_MODEL;
}

export function writePersistedLiveVoiceModel(model: PreferredLiveVoiceModel): void {
  const normalized = normalizeLiveVoiceModel(model);
  if (!normalized) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_MODEL_STORAGE_KEY, normalized);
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

export interface LiveVoiceLevelChannel {
  /** Current normalized vocal RMS level in [0..1], readable synchronously from rAF loops. */
  readonly current: number;
  /** Subscribe to level changes (e.g. for reduced-motion redraws, paused-loop wakeups, or CSS fallback). */
  subscribe: (listener: (level: number) => void) => () => void;
}

export interface MutableLiveVoiceLevelChannel extends LiveVoiceLevelChannel {
  set: (level: number) => void;
  clearListeners: () => void;
}

export function createVoiceLevelChannel(initialLevel = 0): MutableLiveVoiceLevelChannel {
  let currentLevel = Number.isFinite(initialLevel) ? Math.max(0, Math.min(1, initialLevel)) : 0;
  const listeners = new Set<(level: number) => void>();
  return {
    get current() {
      return currentLevel;
    },
    set(level: number) {
      const normalized = Number.isFinite(level) ? Math.max(0, Math.min(1, level)) : 0;
      if (normalized === currentLevel) return;
      currentLevel = normalized;
      for (const listener of listeners) {
        listener(normalized);
      }
    },
    subscribe(listener: (level: number) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clearListeners() {
      listeners.clear();
    },
  };
}
