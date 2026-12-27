import { useSyncExternalStore } from 'react';
import {
  DEFAULT_LIVE_SUBTITLE_STYLE,
  DEFAULT_SUBTITLE_FONT_SIZE_PX,
  MAX_SUBTITLE_FONT_SIZE_PX,
  MIN_SUBTITLE_FONT_SIZE_PX,
  SUBTITLE_FONT_STEP_PX,
  applySubtitleStylePatch,
  clampSubtitleFontSizePx,
  normalizeSubtitleColor,
  normalizeSubtitlePlacement,
  normalizeSubtitleStylePatch,
  type LiveSubtitlePlacement,
  type LiveSubtitleSizeAction,
  type LiveSubtitleStyle,
  type LiveSubtitleStylePatch,
} from '@hi0/protocol';
import { perceivedLuma } from './orb-style';

export {
  DEFAULT_LIVE_SUBTITLE_STYLE,
  DEFAULT_SUBTITLE_FONT_SIZE_PX,
  MAX_SUBTITLE_FONT_SIZE_PX,
  MIN_SUBTITLE_FONT_SIZE_PX,
  SUBTITLE_FONT_STEP_PX,
  applySubtitleStylePatch,
  clampSubtitleFontSizePx,
  normalizeSubtitleColor,
  normalizeSubtitlePlacement,
  normalizeSubtitleStylePatch,
  type LiveSubtitlePlacement,
  type LiveSubtitleSizeAction,
  type LiveSubtitleStyle,
  type LiveSubtitleStylePatch,
};

export const LIVE_SUBTITLE_STYLE_STORAGE_KEY = 'hi0.liveVoice.subtitles.v3';

export interface SubtitleDisplayPalette {
  primaryColor: string;
  secondaryColor: string;
  textShadow: string;
  scrimTone: 'none' | 'light' | 'dark';
}

export interface SubtitleDisplayContext {
  /** Luminance tone of the active desktop wallpaper (`'light'` or `'dark'`). */
  wallpaperTone?: 'light' | 'dark';
  /** True when an open window, browser tab, or spatial card sits behind the subtitle strip. */
  backdropOccluded?: boolean;
}

export function resolveSubtitleDisplayPalette(
  style: LiveSubtitleStyle,
  docTheme: 'light' | 'dark',
  context?: SubtitleDisplayContext,
): SubtitleDisplayPalette {
  const occluded = Boolean(context?.backdropOccluded);
  const surfaceTone: 'light' | 'dark' = occluded
    ? docTheme
    : context?.wallpaperTone ?? docTheme;

  // Refined cinema drop-shadow (Netflix / Apple TV+ style — crisp, whisper-thin, ZERO chunky stroke)
  const cinemaDarkShadow =
    '0 1px 3px rgb(0 0 0 / 0.36), 0 2px 14px rgb(0 0 0 / 0.2)';
  const occludedDarkShadow =
    '0 1px 3px rgb(0 0 0 / 0.44), 0 2px 12px rgb(0 0 0 / 0.24)';
  const airLightLift = '0 1px 10px rgb(255 255 255 / 0.46)';
  const occludedLightLift = '0 1px 8px rgb(255 255 255 / 0.6)';

  if (!style.color || style.color === 'auto') {
    if (surfaceTone === 'dark') {
      return {
        primaryColor: occluded ? 'rgb(255 255 255 / 0.98)' : 'rgb(255 255 255 / 0.96)',
        secondaryColor: 'rgb(255 255 255 / 0.6)',
        textShadow: occluded ? occludedDarkShadow : cinemaDarkShadow,
        scrimTone: occluded ? 'dark' : 'none',
      };
    }
    return {
      primaryColor: occluded ? 'rgb(12 15 22 / 0.98)' : 'rgb(14 17 24 / 0.96)',
      secondaryColor: 'rgb(14 17 24 / 0.54)',
      textShadow: occluded ? occludedLightLift : airLightLift,
      scrimTone: occluded ? 'light' : 'none',
    };
  }

  const luma = perceivedLuma(style.color);
  const isLightInk = luma > 0.48;
  const polarityConflict =
    (isLightInk && surfaceTone === 'light') || (!isLightInk && surfaceTone === 'dark');
  const needsScrim = occluded || polarityConflict;
  return {
    primaryColor: style.color,
    secondaryColor: surfaceTone === 'dark' ? 'rgb(255 255 255 / 0.62)' : 'rgb(18 22 30 / 0.56)',
    textShadow: isLightInk ? occludedDarkShadow : occludedLightLift,
    scrimTone: needsScrim ? (isLightInk ? 'dark' : 'light') : 'none',
  };
}

function readStoredSubtitleStyle(): LiveSubtitleStyle {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LIVE_SUBTITLE_STYLE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        const patch = normalizeSubtitleStylePatch(parsed);
        if (patch) {
          return applySubtitleStylePatch({ ...DEFAULT_LIVE_SUBTITLE_STYLE }, patch);
        }
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return { ...DEFAULT_LIVE_SUBTITLE_STYLE };
}

function writeStoredSubtitleStyle(style: LiveSubtitleStyle): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_SUBTITLE_STYLE_STORAGE_KEY, JSON.stringify(style));
    }
  } catch {
    // Ignore storage access errors
  }
}

let currentStyle: LiveSubtitleStyle = readStoredSubtitleStyle();
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getLiveSubtitleStyle(): LiveSubtitleStyle {
  return currentStyle;
}

export function patchLiveSubtitleStyle(
  rawPatch: LiveSubtitleStylePatch | Record<string, unknown>,
): LiveSubtitleStyle {
  const normalized = normalizeSubtitleStylePatch(rawPatch);
  if (!normalized) return currentStyle;
  const next = applySubtitleStylePatch(currentStyle, normalized);
  if (
    next.visible === currentStyle.visible &&
    next.fontSizePx === currentStyle.fontSizePx &&
    next.color === currentStyle.color &&
    next.placement === currentStyle.placement
  ) {
    return currentStyle;
  }
  currentStyle = next;
  writeStoredSubtitleStyle(next);
  emitChange();
  return currentStyle;
}

export function resetLiveSubtitleStyle(): LiveSubtitleStyle {
  currentStyle = { ...DEFAULT_LIVE_SUBTITLE_STYLE };
  writeStoredSubtitleStyle(currentStyle);
  emitChange();
  return currentStyle;
}

export function reloadLiveSubtitleStyleFromStorageForTest(): LiveSubtitleStyle {
  currentStyle = readStoredSubtitleStyle();
  emitChange();
  return currentStyle;
}

export function subscribeLiveSubtitleStyle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLiveSubtitleStyle(): LiveSubtitleStyle {
  return useSyncExternalStore(
    subscribeLiveSubtitleStyle,
    getLiveSubtitleStyle,
    getLiveSubtitleStyle,
  );
}

export type Hi0ClientVoiceId =
  | 'Zephyr'
  | 'Aoede'
  | 'Kore'
  | 'Leda'
  | 'Puck'
  | 'Charon'
  | 'Orus'
  | 'Fenrir';

export const DEFAULT_CLIENT_LIVE_VOICE: Hi0ClientVoiceId = 'Aoede';
export const LIVE_VOICE_PERSONA_STORAGE_KEY = 'hi0.liveVoice.voice.v2';

export const CLIENT_LIVE_VOICE_IDS: readonly Hi0ClientVoiceId[] = [
  'Zephyr',
  'Aoede',
  'Kore',
  'Leda',
  'Puck',
  'Charon',
  'Orus',
  'Fenrir',
] as const;

export function normalizeClientLiveVoiceId(raw: unknown): Hi0ClientVoiceId | null {
  if (typeof raw !== 'string') return null;
  const low = raw.trim().toLowerCase();
  return CLIENT_LIVE_VOICE_IDS.find((id) => id.toLowerCase() === low) ?? null;
}

function readStoredLiveVoiceId(): Hi0ClientVoiceId {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LIVE_VOICE_PERSONA_STORAGE_KEY);
      const norm = normalizeClientLiveVoiceId(raw);
      if (norm) return norm;
    }
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_CLIENT_LIVE_VOICE;
}

let currentVoiceId: Hi0ClientVoiceId = readStoredLiveVoiceId();
const voiceListeners = new Set<() => void>();

export function getPreferredLiveVoice(): Hi0ClientVoiceId {
  return currentVoiceId;
}

export function setPreferredLiveVoice(raw: unknown): Hi0ClientVoiceId {
  const norm = normalizeClientLiveVoiceId(raw);
  if (!norm || norm === currentVoiceId) return currentVoiceId;
  currentVoiceId = norm;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LIVE_VOICE_PERSONA_STORAGE_KEY, norm);
    }
  } catch {
    // Ignore storage errors
  }
  for (const fn of voiceListeners) fn();
  return currentVoiceId;
}

function subscribePreferredLiveVoice(listener: () => void): () => void {
  voiceListeners.add(listener);
  return () => {
    voiceListeners.delete(listener);
  };
}

export function usePreferredLiveVoice(): Hi0ClientVoiceId {
  return useSyncExternalStore(
    subscribePreferredLiveVoice,
    getPreferredLiveVoice,
    getPreferredLiveVoice,
  );
}

type OrbDefaultInteractionMode = 'voice' | 'text';
const ORB_DEFAULT_INTERACTION_STORAGE_KEY = 'hi0.orb.defaultInteraction.v1';

function readStoredOrbDefaultInteraction(): OrbDefaultInteractionMode {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ORB_DEFAULT_INTERACTION_STORAGE_KEY)?.trim().toLowerCase();
      if (raw === 'text') return 'text';
    }
  } catch {
    // Ignore storage errors
  }
  return 'voice';
}

let currentOrbDefaultInteraction: OrbDefaultInteractionMode = readStoredOrbDefaultInteraction();
const orbInteractionListeners = new Set<() => void>();

function getOrbDefaultInteraction(): OrbDefaultInteractionMode {
  return currentOrbDefaultInteraction;
}

export function setOrbDefaultInteraction(raw: unknown): OrbDefaultInteractionMode {
  const next: OrbDefaultInteractionMode =
    typeof raw === 'string' && raw.trim().toLowerCase() === 'text' ? 'text' : 'voice';
  if (next === currentOrbDefaultInteraction) return currentOrbDefaultInteraction;
  currentOrbDefaultInteraction = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ORB_DEFAULT_INTERACTION_STORAGE_KEY, next);
    }
  } catch {
    // Ignore storage errors
  }
  for (const fn of orbInteractionListeners) fn();
  return currentOrbDefaultInteraction;
}

function subscribeOrbDefaultInteraction(listener: () => void): () => void {
  orbInteractionListeners.add(listener);
  return () => {
    orbInteractionListeners.delete(listener);
  };
}

export function useOrbDefaultInteraction(): OrbDefaultInteractionMode {
  return useSyncExternalStore(
    subscribeOrbDefaultInteraction,
    getOrbDefaultInteraction,
    getOrbDefaultInteraction,
  );
}
