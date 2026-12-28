import { useSyncExternalStore } from 'react';

export type LiveVoiceStatus = 'idle' | 'connecting' | 'listening' | 'speaking' | 'error';

export type PreferredLiveVoiceModel = 'gemini-live-1' | 'gemini-live-duplex-1';

export type LiveVoiceTransportMode = 'webrtc' | 'websocket';

export type LiveVisionState = 'active' | 'standby' | 'paused_privacy';

export interface LiveVoiceUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  audioInputTokens?: number;
  audioOutputTokens?: number;
  totalTokens?: number;
  partial?: boolean;
  updatedAt: number;
}

/** Stable default Google Live Voice engine (`gemini-live-1`: native mid-session `input`, $0 idle suspend). */
export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-1';

/** Alias retained for existing callers; defaults to stable `gemini-live-1`. */
export const LIVE_VOICE_MODEL: PreferredLiveVoiceModel = DEFAULT_LIVE_VOICE_MODEL;

const LIVE_VOICE_VOLUME_STORAGE_KEY = 'hi0.liveVoice.volume.v1';
const LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY = 'hi0.liveVoice.experimentalDuplex.v1';
const LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY = 'hi0.liveVoice.model.v1';

const experimentalDuplexListeners = new Set<() => void>();

function notifyExperimentalDuplexListeners(): void {
  for (const listener of experimentalDuplexListeners) {
    listener();
  }
}

/**
 * Reads the default-off Developer/Experimental toggle for `gemini-live-duplex-1`.
 * Automatically migrates any legacy persisted `gemini-live-duplex-1` model preference off
 * to stable `gemini-live-1` unless the explicit experimental flag is set to `'1'`.
 */
export function readPersistedExperimentalDuplexEnabled(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const explicit = localStorage.getItem(LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY);
      if (explicit === '1' || explicit === 'true') {
        return true;
      }
      // Clean up any legacy pre-PR-1.5 model key so users seamlessly land on stable `gemini-live-1`.
      if (localStorage.getItem(LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY) !== null) {
        localStorage.removeItem(LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return false;
}

export function writePersistedExperimentalDuplexEnabled(enabled: boolean): boolean {
  const next = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') {
      if (next) {
        localStorage.setItem(LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY, '1');
      } else {
        localStorage.removeItem(LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY);
      }
      localStorage.removeItem(LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors
  }
  notifyExperimentalDuplexListeners();
  return next;
}

export function resolvePreferredLiveVoiceModel(
  experimentalDuplexEnabled = readPersistedExperimentalDuplexEnabled(),
): PreferredLiveVoiceModel {
  return experimentalDuplexEnabled ? 'gemini-live-duplex-1' : DEFAULT_LIVE_VOICE_MODEL;
}

function subscribeExperimentalDuplex(listener: () => void): () => void {
  experimentalDuplexListeners.add(listener);
  return () => {
    experimentalDuplexListeners.delete(listener);
  };
}

export function useExperimentalDuplexEnabled(): boolean {
  return useSyncExternalStore(
    subscribeExperimentalDuplex,
    readPersistedExperimentalDuplexEnabled,
    () => false,
  );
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
