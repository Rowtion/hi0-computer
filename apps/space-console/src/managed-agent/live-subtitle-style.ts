import { useSyncExternalStore } from 'react';
import { perceivedLuma } from './orb-style';

export type LiveSubtitlePlacement = 'top' | 'bottom';

export interface LiveSubtitleStyle {
  visible: boolean;
  /** Font size in CSS pixels, clamped to [16, 64] (default 28px Skydive large typography). */
  fontSizePx: number;
  /** `'auto'` (theme-adaptive high-contrast) or a normalized `#RRGGBB` hex color. */
  color: string;
  placement: LiveSubtitlePlacement;
}

export type LiveSubtitleSizeAction = 'increase' | 'decrease' | 'reset';

export interface LiveSubtitleStylePatch {
  visible?: boolean;
  fontSizePx?: number;
  fontSizeDelta?: number;
  sizeAction?: LiveSubtitleSizeAction;
  scale?: number;
  color?: string;
  placement?: LiveSubtitlePlacement;
  reset?: boolean;
}

export const LIVE_SUBTITLE_STYLE_STORAGE_KEY = 'hi0.liveVoice.subtitles.v3';
export const MIN_SUBTITLE_FONT_SIZE_PX = 16;
export const MAX_SUBTITLE_FONT_SIZE_PX = 64;
export const DEFAULT_SUBTITLE_FONT_SIZE_PX = 24;
export const SUBTITLE_FONT_STEP_PX = 4;

export const DEFAULT_LIVE_SUBTITLE_STYLE: Readonly<LiveSubtitleStyle> = Object.freeze({
  visible: true,
  fontSizePx: DEFAULT_SUBTITLE_FONT_SIZE_PX,
  color: 'auto',
  placement: 'top',
});

const NAMED_SUBTITLE_COLORS: Readonly<Record<string, string>> = {
  auto: 'auto',
  default: 'auto',
  默认: 'auto',
  red: '#EF4444',
  crimson: '#EF4444',
  红: '#EF4444',
  红色: '#EF4444',
  amber: '#F59E0B',
  yellow: '#FACC15',
  gold: '#F59E0B',
  orange: '#F97316',
  黄: '#FACC15',
  黄色: '#FACC15',
  金: '#F59E0B',
  金色: '#F59E0B',
  橙: '#F97316',
  橙色: '#F97316',
  white: '#FFFFFF',
  白: '#FFFFFF',
  白色: '#FFFFFF',
  black: '#111318',
  dark: '#111318',
  黑: '#111318',
  黑色: '#111318',
  cyan: '#06B6D4',
  teal: '#14B8A6',
  青: '#06B6D4',
  青色: '#06B6D4',
  blue: '#3888F0',
  蓝: '#3888F0',
  蓝色: '#3888F0',
  green: '#22C55E',
  emerald: '#10B981',
  绿: '#22C55E',
  绿色: '#22C55E',
  purple: '#A855F7',
  violet: '#8B5CF6',
  紫: '#A855F7',
  紫色: '#A855F7',
  pink: '#EC4899',
  magenta: '#EC4899',
  粉: '#EC4899',
  粉色: '#EC4899',
};

const SIZE_PRESET_MAP: Readonly<Record<string, number>> = {
  xs: 18,
  sm: 20,
  small: 20,
  小: 20,
  md: 24,
  medium: 24,
  normal: 24,
  中: 24,
  默认: 24,
  lg: 28,
  large: 28,
  大: 28,
  xl: 34,
  xlarge: 34,
  超大: 34,
  xxl: 42,
  huge: 42,
  特大: 42,
};

export function clampSubtitleFontSizePx(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_SUBTITLE_FONT_SIZE_PX;
  return Math.max(
    MIN_SUBTITLE_FONT_SIZE_PX,
    Math.min(MAX_SUBTITLE_FONT_SIZE_PX, Math.round(raw)),
  );
}

export function normalizeSubtitleColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;

  if (Object.prototype.hasOwnProperty.call(NAMED_SUBTITLE_COLORS, trimmed)) {
    return NAMED_SUBTITLE_COLORS[trimmed];
  }

  for (const [alias, hex] of Object.entries(NAMED_SUBTITLE_COLORS)) {
    if (alias.length >= 2 && /[\u4e00-\u9fff]/.test(alias) && trimmed.includes(alias)) {
      return hex;
    }
  }

  const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (hex3) {
    const [r, g, b] = hex3[1]!.split('');
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (hex6) {
    return `#${hex6[1]!.toUpperCase()}`;
  }
  return undefined;
}

export function normalizeSubtitlePlacement(raw: unknown): LiveSubtitlePlacement | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (
    clean === 'top' ||
    clean === 'upper' ||
    clean === '上' ||
    clean === '上面' ||
    clean === '上方' ||
    clean === '顶部'
  ) {
    return 'top';
  }
  if (
    clean === 'bottom' ||
    clean === 'lower' ||
    clean === '下' ||
    clean === '下面' ||
    clean === '下方' ||
    clean === '底部'
  ) {
    return 'bottom';
  }
  return undefined;
}

export function normalizeSubtitleStylePatch(rawInput: unknown): LiveSubtitleStylePatch | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return null;
  }
  const args = rawInput as Record<string, unknown>;
  const patch: LiveSubtitleStylePatch = {};
  let hasField = false;

  if (args.reset === true) {
    patch.reset = true;
    hasField = true;
  }

  if (typeof args.visible === 'boolean') {
    patch.visible = args.visible;
    hasField = true;
  } else if (typeof args.enabled === 'boolean') {
    patch.visible = args.enabled;
    hasField = true;
  } else if (typeof args.show === 'boolean') {
    patch.visible = args.show;
    hasField = true;
  }

  const placement = normalizeSubtitlePlacement(args.placement ?? args.position);
  if (placement) {
    patch.placement = placement;
    hasField = true;
  }

  const color = normalizeSubtitleColor(args.color ?? args.textColor);
  if (color) {
    patch.color = color;
    hasField = true;
  }

  const rawAction =
    typeof args.sizeAction === 'string'
      ? args.sizeAction.trim().toLowerCase()
      : typeof args.action === 'string'
        ? args.action.trim().toLowerCase()
        : '';
  if (
    rawAction === 'increase' ||
    rawAction === 'increase_size' ||
    rawAction === 'larger' ||
    rawAction === 'bigger' ||
    rawAction === 'grow' ||
    rawAction === 'up' ||
    /放大|调大|变大|加大|大一点|大些/.test(rawAction)
  ) {
    patch.sizeAction = 'increase';
    hasField = true;
  } else if (
    rawAction === 'decrease' ||
    rawAction === 'decrease_size' ||
    rawAction === 'smaller' ||
    rawAction === 'shrink' ||
    rawAction === 'down' ||
    /缩小|调小|变小|减小|小一点|小些/.test(rawAction)
  ) {
    patch.sizeAction = 'decrease';
    hasField = true;
  } else if (rawAction === 'reset' || rawAction === 'default' || /重置|恢复默认|默认/.test(rawAction)) {
    patch.sizeAction = 'reset';
    hasField = true;
  } else if (rawAction === 'hide' || rawAction === 'off' || /隐藏|关闭|关掉/.test(rawAction)) {
    patch.visible = false;
    hasField = true;
  } else if (rawAction === 'show' || rawAction === 'on' || /显示|开启|打开/.test(rawAction)) {
    patch.visible = true;
    hasField = true;
  }

  const rawSize = args.fontSize ?? args.fontSizePx ?? args.size;
  if (typeof rawSize === 'number' && Number.isFinite(rawSize)) {
    patch.fontSizePx = clampSubtitleFontSizePx(rawSize);
    hasField = true;
  } else if (typeof rawSize === 'string' && rawSize.trim()) {
    const cleanSize = rawSize.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SIZE_PRESET_MAP, cleanSize)) {
      patch.fontSizePx = SIZE_PRESET_MAP[cleanSize];
      hasField = true;
    } else if (/larger|bigger|increase|up|放大|调大|变大|加大|大一点|更大/.test(cleanSize)) {
      patch.sizeAction = 'increase';
      hasField = true;
    } else if (/smaller|decrease|shrink|down|缩小|调小|变小|减小|小一点|更小/.test(cleanSize)) {
      patch.sizeAction = 'decrease';
      hasField = true;
    } else if (/reset|default|重置|恢复默认/.test(cleanSize)) {
      patch.sizeAction = 'reset';
      hasField = true;
    } else {
      const parsedNum = Number(cleanSize.replace(/px$/i, '').trim());
      if (Number.isFinite(parsedNum) && parsedNum > 0) {
        patch.fontSizePx = clampSubtitleFontSizePx(parsedNum);
        hasField = true;
      }
    }
  }

  const rawDelta = args.fontSizeDelta ?? args.delta;
  if (typeof rawDelta === 'number' && Number.isFinite(rawDelta) && rawDelta !== 0) {
    patch.fontSizeDelta = Math.max(-48, Math.min(48, Math.round(rawDelta)));
    hasField = true;
  }

  if (typeof args.scale === 'number' && Number.isFinite(args.scale) && args.scale > 0) {
    patch.scale = Math.max(0.5, Math.min(2.5, args.scale));
    hasField = true;
  }

  return hasField ? patch : null;
}

export function applySubtitleStylePatch(
  current: LiveSubtitleStyle,
  patch: LiveSubtitleStylePatch,
): LiveSubtitleStyle {
  const next: LiveSubtitleStyle = patch.reset
    ? { ...DEFAULT_LIVE_SUBTITLE_STYLE }
    : {
        visible: typeof current.visible === 'boolean' ? current.visible : true,
        fontSizePx: clampSubtitleFontSizePx(current.fontSizePx),
        color: normalizeSubtitleColor(current.color) ?? 'auto',
        placement: current.placement === 'bottom' ? 'bottom' : 'top',
      };

  if (patch.sizeAction === 'reset') {
    next.fontSizePx = DEFAULT_SUBTITLE_FONT_SIZE_PX;
  } else if (patch.sizeAction === 'increase') {
    next.fontSizePx = clampSubtitleFontSizePx(next.fontSizePx + SUBTITLE_FONT_STEP_PX);
    next.visible = true;
  } else if (patch.sizeAction === 'decrease') {
    next.fontSizePx = clampSubtitleFontSizePx(next.fontSizePx - SUBTITLE_FONT_STEP_PX);
    next.visible = true;
  }

  if (typeof patch.fontSizeDelta === 'number' && Number.isFinite(patch.fontSizeDelta)) {
    next.fontSizePx = clampSubtitleFontSizePx(next.fontSizePx + patch.fontSizeDelta);
    next.visible = true;
  }

  if (typeof patch.scale === 'number' && Number.isFinite(patch.scale)) {
    next.fontSizePx = clampSubtitleFontSizePx(next.fontSizePx * patch.scale);
    next.visible = true;
  }

  if (typeof patch.fontSizePx === 'number' && Number.isFinite(patch.fontSizePx)) {
    next.fontSizePx = clampSubtitleFontSizePx(patch.fontSizePx);
    next.visible = true;
  }

  if (patch.color) {
    const normalized = normalizeSubtitleColor(patch.color);
    if (normalized) {
      next.color = normalized;
      if (patch.visible === undefined) {
        next.visible = true;
      }
    }
  }

  if (patch.placement === 'top' || patch.placement === 'bottom') {
    next.placement = patch.placement;
    if (patch.visible === undefined) {
      next.visible = true;
    }
  }

  if (typeof patch.visible === 'boolean') {
    next.visible = patch.visible;
  }

  return next;
}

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
  return {
    primaryColor: style.color,
    secondaryColor: surfaceTone === 'dark' ? 'rgb(255 255 255 / 0.62)' : 'rgb(18 22 30 / 0.56)',
    textShadow: isLightInk ? occludedDarkShadow : occludedLightLift,
    scrimTone: occluded ? (isLightInk ? 'dark' : 'light') : 'none',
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
