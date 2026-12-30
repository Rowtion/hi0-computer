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

/** Default real-time full-duplex Google Live Voice engine (`gemini-live-duplex-1`). */
export const DEFAULT_LIVE_VOICE_MODEL: PreferredLiveVoiceModel = 'gemini-live-duplex-1';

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
 * Reads whether full-duplex `gemini-live-duplex-1` is enabled (defaults to `true` for sub-second
 * real-time responsiveness; users can explicitly toggle it off to `'0'` to fall back to `gemini-live-1`).
 */
export function readPersistedExperimentalDuplexEnabled(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const explicit = localStorage.getItem(LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY);
      if (explicit === '0' || explicit === 'false') {
        return false;
      }
      if (explicit === '1' || explicit === 'true') {
        return true;
      }
      if (localStorage.getItem(LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY) !== null) {
        localStorage.removeItem(LEGACY_LIVE_VOICE_MODEL_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return true;
}

export function writePersistedExperimentalDuplexEnabled(enabled: boolean): boolean {
  const next = Boolean(enabled);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_EXPERIMENTAL_DUPLEX_KEY, next ? '1' : '0');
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
  return experimentalDuplexEnabled ? 'gemini-live-duplex-1' : 'gemini-live-1';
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
    readPersistedExperimentalDuplexEnabled,
  );
}

interface LiveVoiceActiveSessionState {
  active: boolean;
  status: LiveVoiceStatus;
  activeModel: string | null;
  canReconnect: boolean;
}

type LiveVoiceReconnectHandler = (model?: PreferredLiveVoiceModel) => Promise<void> | void;

const IDLE_LIVE_VOICE_SESSION_STATE: LiveVoiceActiveSessionState = Object.freeze({
  active: false,
  status: 'idle',
  activeModel: null,
  canReconnect: false,
});

let currentLiveVoiceSessionState: LiveVoiceActiveSessionState = IDLE_LIVE_VOICE_SESSION_STATE;
let currentLiveVoiceSessionOwner: symbol | null = null;
let currentLiveVoiceReconnectHandler: LiveVoiceReconnectHandler | null = null;
const liveVoiceSessionListeners = new Set<() => void>();

function notifyLiveVoiceSessionListeners(): void {
  for (const listener of liveVoiceSessionListeners) {
    listener();
  }
}

export function publishLiveVoiceSessionState(
  next: {
    active: boolean;
    status: LiveVoiceStatus;
    activeModel: string | null;
    reconnect?: LiveVoiceReconnectHandler | null;
  },
  owner?: symbol,
): void {
  if (owner) {
    currentLiveVoiceSessionOwner = owner;
  }
  const nextReconnect = next.reconnect ?? null;
  currentLiveVoiceReconnectHandler = nextReconnect;
  const canReconnect = typeof nextReconnect === 'function';
  if (
    currentLiveVoiceSessionState.active === next.active &&
    currentLiveVoiceSessionState.status === next.status &&
    currentLiveVoiceSessionState.activeModel === next.activeModel &&
    currentLiveVoiceSessionState.canReconnect === canReconnect
  ) {
    return;
  }
  currentLiveVoiceSessionState = Object.freeze({
    active: next.active,
    status: next.status,
    activeModel: next.activeModel,
    canReconnect,
  });
  notifyLiveVoiceSessionListeners();
}

export function resetLiveVoiceSessionState(owner?: symbol): void {
  if (owner && currentLiveVoiceSessionOwner !== null && currentLiveVoiceSessionOwner !== owner) {
    return;
  }
  currentLiveVoiceSessionOwner = null;
  currentLiveVoiceReconnectHandler = null;
  if (currentLiveVoiceSessionState === IDLE_LIVE_VOICE_SESSION_STATE) {
    return;
  }
  currentLiveVoiceSessionState = IDLE_LIVE_VOICE_SESSION_STATE;
  notifyLiveVoiceSessionListeners();
}

export async function requestLiveVoiceReconnect(
  model?: PreferredLiveVoiceModel,
): Promise<boolean> {
  const handler = currentLiveVoiceReconnectHandler;
  if (!handler) return false;
  await handler(model);
  return true;
}

function subscribeLiveVoiceSession(listener: () => void): () => void {
  liveVoiceSessionListeners.add(listener);
  return () => {
    liveVoiceSessionListeners.delete(listener);
  };
}

function getLiveVoiceSessionSnapshot(): LiveVoiceActiveSessionState {
  return currentLiveVoiceSessionState;
}

export function useLiveVoiceSessionState(): LiveVoiceActiveSessionState {
  return useSyncExternalStore(
    subscribeLiveVoiceSession,
    getLiveVoiceSessionSnapshot,
    getLiveVoiceSessionSnapshot,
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
