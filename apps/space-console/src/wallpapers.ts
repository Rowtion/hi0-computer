import { useSyncExternalStore } from 'react';
import { t, type LocaleId, type MessageKey } from './i18n';
import { hubFetch } from './lib/hub-auth';

export const PICSUM_ORIGIN = 'https://picsum.photos';
export const WALLPAPER_CACHE_NAME = 'hi0-wallpaper-v4';
export const MAX_CACHED_PHOTOS = 8;
export const PHOTO_MAX_DIMENSION = 3840;
export const THUMB_W = 560;
export const THUMB_H = 350;
export const LIGHT_LUMA_THRESHOLD = 0.52;

const PREFS_KEY = 'hi0.wallpaper.v3';
const LEGACY_V2_KEY = 'hi0.wallpaper.v2';
export const HINT_KEY = 'hi0.wallpaper.hint.v2';
const CACHE_PREFIX = '/__hi0/wallpaper/photo/';

export type BuiltinWallpaperId =
  | 'abyss-sea'
  | 'alpine-mist'
  | 'amber-dusk'
  | 'forest-veil'
  | 'paper-morning'
  | 'glacier-silk'
  | 'solid-light'
  | 'solid-dark';

export interface WallpaperPreset {
  id: BuiltinWallpaperId;
  nameKey: MessageKey;
  tone: 'dark' | 'light';
  /** Local zero-network studio wallpaper asset served from /wallpapers/ (omitted for matte solids). */
  image?: string;
  /** Instant first-paint CSS gradient or solid Cloud/Abyss color. */
  background: string;
  luma: number;
  bottomLuma?: number;
  accentDark?: string;
  accentLight?: string;
}

export interface WallpaperPhoto {
  id: string;
  author: string;
  /** Unsplash photo ID for attribution link: https://unsplash.com/photos/<src> */
  src: string;
  w: number;
  h: number;
}

export type WallpaperSelection =
  | { kind: 'random' }
  | { kind: 'preset'; id: BuiltinWallpaperId }
  | { kind: 'photo'; photo: WallpaperPhoto }
  | { kind: 'custom' };

export interface WallpaperPrefs {
  selection: WallpaperSelection;
  /** Last random photo ID so consecutive loads never repeat. */
  lastPhotoId: string | null;
}

interface SharedWallpaperState {
  selection: WallpaperSelection;
  activePhoto?: WallpaperPhoto | null;
  fallbackPresetId?: BuiltinWallpaperId | null;
  updatedAt?: number;
}

export interface WallpaperHint {
  css: string;
  light: boolean;
  creditLight: boolean;
  luma: number;
  kind: 'preset' | 'photo' | 'custom';
}

export interface ShownWallpaper {
  key: string;
  kind: 'preset' | 'photo' | 'custom';
  css?: string;
  url?: string;
  photo?: WallpaperPhoto;
  luma: number;
  bottomLuma: number;
  tiny?: string;
  color?: string;
  /** True when showing a built-in preset as a silent offline/loading fallback for a photo mode. */
  isFallback?: boolean;
}

export interface WallpaperState {
  prefs: WallpaperPrefs;
  shown: ShownWallpaper | null;
  pending: string | null;
  error: string | null;
  more: WallpaperPhoto[];
  moreBusy: boolean;
  online: boolean;
  cachedPhotos: WallpaperPhoto[];
  customUrl: string | null;
  resolvedTheme: 'light' | 'dark';
}

/** Built-in zero-network studio presets (Apple-grade abstract & atmospheric art, dark & light first-class). */
export const WALLPAPER_PRESETS: WallpaperPreset[] = [
  {
    id: 'abyss-sea',
    nameKey: 'wallpaper.preset.abyss-sea',
    tone: 'dark',
    image: '/wallpapers/abyss-sea.webp',
    luma: 0.08,
    bottomLuma: 0.12,
    accentDark: '#3888f0',
    accentLight: '#1868c4',
    background: 'linear-gradient(180deg, #05080f 0%, #0d1a2a 55%, #070d16 100%)',
  },
  {
    id: 'alpine-mist',
    nameKey: 'wallpaper.preset.alpine-mist',
    tone: 'dark',
    image: '/wallpapers/alpine-mist.webp',
    luma: 0.14,
    bottomLuma: 0.44,
    accentDark: '#5ea3d8',
    accentLight: '#25689e',
    background: 'linear-gradient(180deg, #08121f 0%, #2a4660 55%, #5b7892 100%)',
  },
  {
    id: 'amber-dusk',
    nameKey: 'wallpaper.preset.amber-dusk',
    tone: 'dark',
    image: '/wallpapers/amber-dusk.webp',
    luma: 0.07,
    bottomLuma: 0.14,
    accentDark: '#e68a3e',
    accentLight: '#b85d19',
    background: 'linear-gradient(180deg, #08070c 0%, #1c1312 58%, #261812 100%)',
  },
  {
    id: 'forest-veil',
    nameKey: 'wallpaper.preset.forest-veil',
    tone: 'dark',
    image: '/wallpapers/forest-veil.webp',
    luma: 0.08,
    bottomLuma: 0.14,
    accentDark: '#3fb98c',
    accentLight: '#1e825c',
    background: 'linear-gradient(180deg, #050d0b 0%, #0d241e 58%, #071411 100%)',
  },
  {
    id: 'paper-morning',
    nameKey: 'wallpaper.preset.paper-morning',
    tone: 'light',
    image: '/wallpapers/paper-morning.webp',
    luma: 0.92,
    bottomLuma: 0.85,
    accentDark: '#d49b63',
    accentLight: '#9c6b3b',
    background: 'linear-gradient(180deg, #fbf9f5 0%, #f1ebe1 55%, #e4dccf 100%)',
  },
  {
    id: 'glacier-silk',
    nameKey: 'wallpaper.preset.glacier-silk',
    tone: 'light',
    image: '/wallpapers/glacier-silk.webp',
    luma: 0.89,
    bottomLuma: 0.84,
    accentDark: '#58a6eb',
    accentLight: '#2272b8',
    background: 'linear-gradient(180deg, #f3f8fd 0%, #e1edf8 55%, #d6e6f5 100%)',
  },
  {
    id: 'solid-light',
    nameKey: 'wallpaper.preset.solid-light',
    tone: 'light',
    luma: 0.96,
    bottomLuma: 0.96,
    accentDark: '#3888f0',
    accentLight: '#1868c4',
    background: '#F4F5F8',
  },
  {
    id: 'solid-dark',
    nameKey: 'wallpaper.preset.solid-dark',
    tone: 'dark',
    luma: 0.03,
    bottomLuma: 0.03,
    accentDark: '#3888f0',
    accentLight: '#1868c4',
    background: '#05070A',
  },
];

function deriveHarmoniousPhotoAccent(
  rawHex: string | undefined,
  theme: 'light' | 'dark',
): string | null {
  if (!rawHex || !/^#[0-9a-fA-F]{6}$/.test(rawHex.trim())) return null;
  const hex = rawHex.trim().slice(1);
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d < 0.14) return null; // Low-chroma grey/monochrome photo falls back to studio blue

  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;

  const lRaw = (max + min) / 2;
  const sRaw = d / (1 - Math.abs(2 * lRaw - 1));
  const s = Math.max(0.42, Math.min(0.76, sRaw * 1.15));
  const l = theme === 'dark' ? 0.64 : 0.42;

  const hue2rgb = (p: number, q: number, tVal: number) => {
    let tt = tVal;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const toHex = (c: number) =>
    Math.round(Math.max(0, Math.min(255, c * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(hue2rgb(p, q, h + 1 / 3))}${toHex(hue2rgb(p, q, h))}${toHex(hue2rgb(p, q, h - 1 / 3))}`;
}

/**
 * Resolves a calm, wallpaper-harmonized ambient accent color for Spirit Orb rim,
 * spatial card elevation rings, and Companion Drop Halo (`280ms` CSS color transition).
 */
export function resolveWallpaperAmbientAccent(
  shown: Pick<ShownWallpaper, 'key' | 'kind' | 'color'> | null | undefined,
  theme: 'light' | 'dark',
): string {
  const defaultAccent = theme === 'light' ? '#1868c4' : '#3888f0';
  if (!shown) return defaultAccent;
  if (shown.key.startsWith('preset:')) {
    const presetId = shown.key.slice('preset:'.length);
    const preset = WALLPAPER_PRESETS.find((p) => p.id === presetId);
    if (preset) {
      return (theme === 'light' ? preset.accentLight : preset.accentDark) ?? defaultAccent;
    }
  }
  return deriveHarmoniousPhotoAccent(shown.color, theme) ?? defaultAccent;
}

/**
 * Hi0-exclusive curated high-res (>=4000px landscape) Unsplash photography pool via Lorem Picsum.
 * Visually curated for calm, matte, architectural & atmospheric desktop legibility (zero overlap with Unkernel).
 */
export const CURATED_PHOTOS: WallpaperPhoto[] = [
  { id: '866', author: 'Samuel Zeller', w: 4704, h: 3136, src: '9RqA6tnT0gA' },
  { id: '992', author: 'Elliott Engelmann', w: 4000, h: 2660, src: 'DjlKxYFJlTc' },
  { id: '184', author: 'Tim de Groot', w: 4288, h: 2848, src: 'yNGQ830uFB4' },
  { id: '876', author: 'Carmine De Fazio', w: 5000, h: 3338, src: '3ytjETpQMNY' },
  { id: '450', author: 'Tanvi Malik', w: 4288, h: 2848, src: 'OeC1wIsKNpk' },
  { id: '377', author: 'Martin Staněk', w: 4884, h: 3256, src: '8WClaa1CmZ0' },
  { id: '525', author: 'Luca Zanon', w: 5000, h: 3333, src: 'aViOQZzikVs' },
  { id: '724', author: 'Nelly Volkovich', w: 5000, h: 3333, src: 'ZSMgNjYrHRM' },
  { id: '922', author: 'Patrick Hendry', w: 4452, h: 2472, src: '37ZuGYD3JOk' },
  { id: '715', author: 'Leah Tardivel', w: 4272, h: 2848, src: 'v8-AqxWvb6A' },
  { id: '426', author: 'Ales Krivec', w: 4272, h: 2848, src: '01ZeHnK3F_4' },
  { id: '905', author: 'Caitlin Wynne', w: 5000, h: 3333, src: '94sVs1D3Vvw' },
  { id: '327', author: 'Ryan Schroeder', w: 4442, h: 2961, src: 'Gg7uKdHFb_c' },
  { id: '702', author: 'Dominik Schröder', w: 5000, h: 3333, src: '9PCmMdc4Crw' },
  { id: '733', author: 'Dominik Schröder', w: 5000, h: 3334, src: 'FIKD9t5_5zQ' },
  { id: '942', author: 'Carl Nenzen Loven', w: 5000, h: 3333, src: 'busqfOj6i80' },
  { id: '964', author: 'Jon Ottosson', w: 5000, h: 3490, src: 'YD1uvthZwg4' },
  { id: '814', author: 'Ales Krivec', w: 5000, h: 3272, src: 'duoMdMm3aY0' },
  { id: '675', author: 'Barn Images', w: 4000, h: 2678, src: 'hBYzBU1xP6s' },
  { id: '969', author: 'Lee Miller', w: 4360, h: 2900, src: '_rsGm7nob3w' },
];

export const DEFAULT_WALLPAPER_PREFS: WallpaperPrefs = {
  selection: { kind: 'random' },
  lastPhotoId: null,
};

// ---- Pure helpers (DOM-free, unit-testable) --------------------------------

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length < 200;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export function isBuiltinPresetId(id: unknown): id is BuiltinWallpaperId {
  return typeof id === 'string' && WALLPAPER_PRESETS.some((p) => p.id === id);
}

export function findWallpaperPreset(id: string): WallpaperPreset {
  return WALLPAPER_PRESETS.find((p) => p.id === id) ?? WALLPAPER_PRESETS[0];
}

export function getLocalizedWallpaperName(
  presetOrId: WallpaperPreset | BuiltinWallpaperId,
  localeOverride?: LocaleId,
): string {
  const preset = typeof presetOrId === 'string' ? findWallpaperPreset(presetOrId) : presetOrId;
  return t(preset.nameKey, undefined, localeOverride);
}

export function defaultOfflinePreset(theme: 'light' | 'dark'): WallpaperPreset {
  return findWallpaperPreset(theme === 'light' ? 'paper-morning' : 'alpine-mist');
}

export function parsePhoto(v: unknown): WallpaperPhoto | null {
  const p = v as Partial<WallpaperPhoto> | null;
  if (!p || !isNonEmptyStr(p.id) || !/^\d+$/.test(p.id) || !isNonEmptyStr(p.author) || !isNonEmptyStr(p.src)) {
    return null;
  }
  return {
    id: p.id,
    author: p.author,
    src: p.src,
    w: isFiniteNum(p.w) && p.w > 0 ? p.w : 5000,
    h: isFiniteNum(p.h) && p.h > 0 ? p.h : 3333,
  };
}

export function parsePrefs(raw: string | null, legacyV2?: string | null): WallpaperPrefs {
  if (!raw && legacyV2) {
    if (legacyV2 === 'custom') {
      return { ...DEFAULT_WALLPAPER_PREFS, selection: { kind: 'custom' } };
    }
    if (isBuiltinPresetId(legacyV2)) {
      return { ...DEFAULT_WALLPAPER_PREFS, selection: { kind: 'preset', id: legacyV2 } };
    }
    return { ...DEFAULT_WALLPAPER_PREFS };
  }

  let parsed: Partial<Record<keyof WallpaperPrefs, unknown>>;
  try {
    parsed = (JSON.parse(raw ?? '{}') ?? {}) as Partial<Record<keyof WallpaperPrefs, unknown>>;
  } catch {
    return { ...DEFAULT_WALLPAPER_PREFS };
  }

  const sel = parsed.selection as { kind?: unknown; id?: unknown; photo?: unknown } | undefined;
  let selection: WallpaperSelection = { kind: 'random' };
  if (sel?.kind === 'custom') {
    selection = { kind: 'custom' };
  } else if (sel?.kind === 'preset' && isBuiltinPresetId(sel.id)) {
    selection = { kind: 'preset', id: sel.id };
  } else if (sel?.kind === 'photo') {
    const photo = parsePhoto(sel.photo);
    if (photo) selection = { kind: 'photo', photo };
  }

  return {
    selection,
    lastPhotoId: isNonEmptyStr(parsed.lastPhotoId) && /^\d+$/.test(parsed.lastPhotoId) ? parsed.lastPhotoId : null,
  };
}

export function selectionKey(sel: WallpaperSelection): string {
  switch (sel.kind) {
    case 'random':
      return 'random';
    case 'custom':
      return 'custom';
    case 'preset':
      return `preset:${sel.id}`;
    case 'photo':
      return `photo:${sel.photo.id}`;
  }
}

export function pickRandomPhoto(
  pool: WallpaperPhoto[],
  excludeIds: Array<string | null | undefined>,
  rnd: () => number = Math.random,
): WallpaperPhoto | null {
  if (pool.length === 0) return null;
  const remaining = pool.filter((p) => !excludeIds.includes(p.id));
  const candidates = remaining.length > 0 ? remaining : pool;
  const index = Math.min(candidates.length - 1, Math.max(0, Math.floor(rnd() * candidates.length)));
  return candidates[index] ?? null;
}

export function photoSize(
  vw: number,
  vh: number,
  dpr: number,
  photo?: { w: number; h: number },
): { w: number; h: number } {
  const safeDpr = Math.max(1, dpr || 1);
  const w = Math.max(1, vw) * safeDpr;
  const h = Math.max(1, vh) * safeDpr;
  const scale = Math.min(
    1,
    PHOTO_MAX_DIMENSION / Math.max(w, h),
    photo ? photo.w / w : 1,
    photo ? photo.h / h : 1,
  );
  const step = (n: number) => Math.max(64, Math.floor((n * scale) / 8) * 8);
  return { w: step(w), h: step(h) };
}

export function photoUrl(id: string, w: number, h: number): string {
  return `${PICSUM_ORIGIN}/id/${encodeURIComponent(id)}/${w}/${h}.jpg`;
}

export function thumbUrl(id: string): string {
  return photoUrl(id, THUMB_W, THUMB_H);
}

export function photoCreditUrl(photo: WallpaperPhoto): string {
  return `https://unsplash.com/photos/${encodeURIComponent(photo.src)}`;
}

export function parsePicsumList(list: unknown): WallpaperPhoto[] {
  if (!Array.isArray(list)) return [];
  const out: WallpaperPhoto[] = [];
  for (const raw of list as Array<{ id?: unknown; author?: unknown; width?: unknown; height?: unknown; url?: unknown }>) {
    const src = typeof raw?.url === 'string' ? raw.url.split('/').filter(Boolean).pop() : undefined;
    const parsed = parsePhoto({
      id: raw?.id,
      author: raw?.author,
      src,
      w: raw?.width,
      h: raw?.height,
    });
    if (parsed && parsed.w >= parsed.h) {
      out.push(parsed);
    }
  }
  return out;
}

/** Rec. 709 mean luma (0..1) of RGBA pixels within rectangle [x0, x1) × [y0, y1). */
export function sampleRegionLuma(
  rgba: ArrayLike<number>,
  width: number,
  x0 = 0,
  y0 = 0,
  x1 = width,
  y1 = Math.floor(rgba.length / 4 / width),
): number {
  let sum = 0;
  let count = 0;
  const maxY = Math.min(y1, Math.floor(rgba.length / 4 / width));
  const maxX = Math.min(x1, width);
  for (let y = Math.max(0, y0); y < maxY; y++) {
    for (let x = Math.max(0, x0); x < maxX; x++) {
      const idx = (y * width + x) * 4;
      sum += 0.2126 * (rgba[idx] ?? 0) + 0.7152 * (rgba[idx + 1] ?? 0) + 0.0722 * (rgba[idx + 2] ?? 0);
      count++;
    }
  }
  return count > 0 ? sum / count / 255 : 0;
}

export function meanColor(rgba: ArrayLike<number>): string {
  let r = 0;
  let g = 0;
  let b = 0;
  const count = Math.floor(rgba.length / 4) || 1;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    r += rgba[i] ?? 0;
    g += rgba[i + 1] ?? 0;
    b += rgba[i + 2] ?? 0;
  }
  const hex = (v: number) => Math.round(v / count).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function resolveTone(luma: number): { luma: number; light: boolean } {
  const effective = clamp(luma, 0, 1);
  return {
    luma: Math.round(effective * 100) / 100,
    light: effective >= LIGHT_LUMA_THRESHOLD,
  };
}

export function photoHintCss(tinyDataUrl: string, color: string): string {
  return `url("${tinyDataUrl}") center / cover no-repeat, ${color}`;
}

export function selectCacheEvictions(
  entries: Array<{ id: string; cachedAt: number }>,
  maxCount: number,
  protectedIds: Array<string | null | undefined>,
): string[] {
  if (entries.length <= maxCount) return [];
  const keep = new Set(protectedIds.filter((x): x is string => Boolean(x)));
  const evictable = [...entries]
    .filter((entry) => !keep.has(entry.id))
    .sort((a, b) => a.cachedAt - b.cachedAt);
  const needToRemove = entries.length - maxCount;
  return evictable.slice(0, Math.max(0, needToRemove)).map((entry) => entry.id);
}

// ---- Runtime store (offline-first multi-photo Cache API + smooth crossfade) ----

function readSavedPrefs(): WallpaperPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_WALLPAPER_PREFS };
  try {
    return parsePrefs(window.localStorage.getItem(PREFS_KEY), window.localStorage.getItem(LEGACY_V2_KEY));
  } catch {
    return { ...DEFAULT_WALLPAPER_PREFS };
  }
}

function writeSavedPrefs(prefs: WallpaperPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Storage quota or private mode
  }
}

function readHint(): WallpaperHint | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = JSON.parse(window.localStorage.getItem(HINT_KEY) ?? 'null') as WallpaperHint | null;
    if (raw && typeof raw.css === 'string' && isFiniteNum(raw.luma)) {
      return raw;
    }
  } catch {
    // Ignore malformed hint
  }
  return null;
}

function isNavigatorOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

let state: WallpaperState = {
  prefs: readSavedPrefs(),
  shown: null,
  pending: null,
  error: null,
  more: [],
  moreBusy: false,
  online: isNavigatorOnline(),
  cachedPhotos: [],
  customUrl: null,
  resolvedTheme: 'dark',
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function patchState(patch: Partial<WallpaperState>): void {
  state = { ...state, ...patch };
  emit();
}

function commitPrefs(patch: Partial<WallpaperPrefs>): void {
  const nextPrefs = { ...state.prefs, ...patch };
  patchState({ prefs: nextPrefs });
  writeSavedPrefs(nextPrefs);
}

export function getWallpaperState(): WallpaperState {
  return state;
}

export function subscribeWallpaper(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWallpaper<T>(selector: (s: WallpaperState) => T): T {
  return useSyncExternalStore(
    subscribeWallpaper,
    () => selector(state),
    () => selector(state),
  );
}

/** Apply cached first-paint hint synchronously before React renders to prevent white/black flash. */
export function applyFirstPaintWallpaperHint(): void {
  if (typeof document === 'undefined') return;
  const hint = readHint();
  if (!hint) return;
  const root = document.documentElement;
  root.dataset.wallpaper = hint.light ? 'light' : 'dark';
  root.dataset.wallpaperCreditTone = hint.creditLight ? 'light' : 'dark';
  root.dataset.wallpaperKind = hint.kind;
  root.style.setProperty('--wallpaper-luma', String(hint.luma));
  root.style.setProperty('--hi0-wp-hint', hint.css);
}

function applyRootAttributes(writeHint = true): void {
  if (typeof document === 'undefined') return;
  const { shown } = state;
  const root = document.documentElement;
  const hint = readHint();

  const topTone = shown
    ? resolveTone(shown.luma)
    : hint
      ? { luma: hint.luma, light: hint.light }
      : resolveTone(defaultOfflinePreset(state.resolvedTheme).luma);
  const bottomTone = shown
    ? resolveTone(shown.bottomLuma)
    : hint
      ? { luma: hint.luma, light: hint.creditLight }
      : topTone;

  root.dataset.wallpaper = topTone.light ? 'light' : 'dark';
  root.dataset.wallpaperCreditTone = bottomTone.light ? 'light' : 'dark';
  root.style.setProperty('--wallpaper-luma', String(topTone.luma));
  if (shown) {
    root.dataset.wallpaperKind = shown.kind;
  }

  if (!writeHint || !shown) return;
  try {
    const css =
      shown.url && shown.tiny && shown.color
        ? photoHintCss(shown.tiny, shown.color)
        : shown.css;
    if (css) {
      const nextHint: WallpaperHint = {
        css,
        light: topTone.light,
        creditLight: bottomTone.light,
        luma: topTone.luma,
        kind: shown.kind,
      };
      localStorage.setItem(HINT_KEY, JSON.stringify(nextHint));
      root.style.setProperty('--hi0-wp-hint', css);
    }
  } catch {
    // Ignore storage failures
  }
}

interface DecodedImage {
  key: string;
  kind: 'photo' | 'custom';
  url: string;
  img: HTMLImageElement;
  photo?: WallpaperPhoto;
  luma: number;
  bottomLuma: number;
  tiny?: string;
  color?: string;
  revokeUrl: boolean;
}

let loadSeq = 0;
let suppressHubPublish = false;
let lastSyncedRemoteFingerprint: string | null = null;
let initialServerSyncResolved = false;
let initialServerAppliedRemote = false;
let resolveInitialServerSync: (() => void) | null = null;
const initialServerSyncPromise = new Promise<void>((resolve) => {
  resolveInitialServerSync = resolve;
});

function wallpaperStateFingerprint(remote: SharedWallpaperState): string {
  return `${selectionKey(remote.selection)}|${remote.activePhoto?.id ?? ''}|${remote.fallbackPresetId ?? ''}`;
}

function parseRemoteSelection(raw: unknown): WallpaperSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sel = raw as { kind?: unknown; id?: unknown; photo?: unknown };
  if (sel.kind === 'random') return { kind: 'random' };
  if (sel.kind === 'custom') return { kind: 'custom' };
  if (sel.kind === 'preset' && isBuiltinPresetId(sel.id)) {
    return { kind: 'preset', id: sel.id };
  }
  if (sel.kind === 'photo') {
    const photo = parsePhoto(sel.photo);
    if (photo) return { kind: 'photo', photo };
  }
  return null;
}

function parseRemoteWallpaperState(raw: unknown): SharedWallpaperState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const selection = parseRemoteSelection(obj.selection);
  if (!selection) return null;
  const activePhoto = parsePhoto(obj.activePhoto);
  const fallbackPresetId = isBuiltinPresetId(obj.fallbackPresetId)
    ? obj.fallbackPresetId
    : null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : undefined;
  return {
    selection,
    activePhoto: activePhoto ?? null,
    fallbackPresetId,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function publishWallpaperStateToHub(
  selection: WallpaperSelection,
  activePhoto: WallpaperPhoto | null = null,
  fallbackPresetId: BuiltinWallpaperId | null = null,
): void {
  if (suppressHubPublish || typeof fetch !== 'function' || typeof window === 'undefined') return;
  const payload: SharedWallpaperState = {
    selection,
    activePhoto,
    fallbackPresetId,
  };
  lastSyncedRemoteFingerprint = wallpaperStateFingerprint(payload);
  void hubFetch('/api/wallpaper/state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch(() => {
    // Non-fatal in offline / test contexts
  });
}

function showPresetById(id: BuiltinWallpaperId, isFallback: boolean): void {
  const preset = findWallpaperPreset(id);
  showWallpaper({
    key: isFallback ? `fallback:${preset.id}` : `preset:${preset.id}`,
    kind: 'preset',
    url: preset.image,
    css: preset.background,
    luma: preset.luma,
    bottomLuma: preset.bottomLuma ?? preset.luma,
    isFallback,
  });
}

function revokeLater(...urls: Array<string | undefined>): void {
  if (typeof URL === 'undefined' || typeof window === 'undefined') return;
  window.setTimeout(() => {
    for (const u of urls) {
      if (u && u.startsWith('blob:')) {
        URL.revokeObjectURL(u);
      }
    }
  }, 1500);
}

async function openWallpaperCache(): Promise<Cache | null> {
  try {
    if (typeof caches === 'undefined') return null;
    return await caches.open(WALLPAPER_CACHE_NAME);
  } catch {
    return null;
  }
}

function cacheUrlForPhoto(id: string): string {
  return new URL(`${CACHE_PREFIX}${encodeURIComponent(id)}`, location.href).href;
}

function pinnedPhotoId(): string | null {
  return state.prefs.selection.kind === 'photo' ? state.prefs.selection.photo.id : null;
}

async function refreshCachedPhotosList(): Promise<WallpaperPhoto[]> {
  try {
    const cache = await openWallpaperCache();
    if (!cache) return [];
    const requests = await cache.keys();
    const entries: Array<{ photo: WallpaperPhoto; cachedAt: number }> = [];
    for (const req of requests) {
      const res = await cache.match(req);
      if (!res) continue;
      const metaRaw = res.headers.get('x-hi0-photo');
      if (!metaRaw) continue;
      try {
        const photo = parsePhoto(JSON.parse(decodeURIComponent(metaRaw)));
        if (!photo) continue;
        const cachedAt = Number(res.headers.get('x-hi0-cached-at') ?? '0') || 0;
        entries.push({ photo, cachedAt });
      } catch {
        // Ignore corrupt entry
      }
    }
    entries.sort((a, b) => b.cachedAt - a.cachedAt);
    const photos = entries.map((e) => e.photo);
    patchState({ cachedPhotos: photos });
    return photos;
  } catch {
    return [];
  }
}

export async function getCachedPhotoBlob(
  photoId: string,
): Promise<{ photo: WallpaperPhoto; blob: Blob; width: number; height: number } | null> {
  try {
    const cache = await openWallpaperCache();
    if (!cache) return null;
    const res = await cache.match(cacheUrlForPhoto(photoId));
    if (!res) return null;
    const metaRaw = res.headers.get('x-hi0-photo');
    if (!metaRaw) return null;
    const photo = parsePhoto(JSON.parse(decodeURIComponent(metaRaw)));
    if (!photo) return null;
    const width = Number(res.headers.get('x-hi0-width') ?? '0') || 0;
    const height = Number(res.headers.get('x-hi0-height') ?? '0') || 0;
    return { photo, blob: await res.blob(), width, height };
  } catch {
    return null;
  }
}

async function putCachedPhoto(
  photo: WallpaperPhoto,
  blob: Blob,
  width = 0,
  height = 0,
): Promise<void> {
  try {
    const cache = await openWallpaperCache();
    if (!cache) return;
    await cache.put(
      cacheUrlForPhoto(photo.id),
      new Response(blob, {
        headers: {
          'content-type': blob.type || 'image/jpeg',
          'x-hi0-photo': encodeURIComponent(JSON.stringify(photo)),
          'x-hi0-cached-at': String(Date.now()),
          'x-hi0-width': String(width),
          'x-hi0-height': String(height),
        },
      }),
    );

    const requests = await cache.keys();
    const entries: Array<{ id: string; cachedAt: number; url: string }> = [];
    for (const req of requests) {
      const res = await cache.match(req);
      if (!res) continue;
      const metaRaw = res.headers.get('x-hi0-photo');
      if (!metaRaw) continue;
      try {
        const parsed = parsePhoto(JSON.parse(decodeURIComponent(metaRaw)));
        if (!parsed) continue;
        entries.push({
          id: parsed.id,
          cachedAt: Number(res.headers.get('x-hi0-cached-at') ?? '0') || 0,
          url: req.url,
        });
      } catch {
        // Ignore
      }
    }

    const toEvict = new Set(
      selectCacheEvictions(entries, MAX_CACHED_PHOTOS, [photo.id, pinnedPhotoId()]),
    );
    for (const entry of entries) {
      if (toEvict.has(entry.id)) {
        await cache.delete(entry.url);
      }
    }

    await refreshCachedPhotosList();
  } catch {
    // Storage quota or unsupported environment
  }
}

function sampleImageMetrics(img: HTMLImageElement): {
  luma: number;
  bottomLuma: number;
  color?: string;
  tiny?: string;
} {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { luma: 0.35, bottomLuma: 0.35 };
    ctx.drawImage(img, 0, 0, 32, 32);
    const data = ctx.getImageData(0, 0, 32, 32).data;
    const luma = sampleRegionLuma(data, 32, 0, 0, 32, 4);
    const bottomLuma = sampleRegionLuma(data, 32, 18, 24, 32, 32);
    const color = meanColor(data);
    canvas.width = 32;
    canvas.height = Math.max(1, Math.round((32 * (img.naturalHeight || 9)) / (img.naturalWidth || 16)));
    const tinyCtx = canvas.getContext('2d');
    tinyCtx?.drawImage(img, 0, 0, canvas.width, canvas.height);
    const tiny = canvas.toDataURL('image/jpeg', 0.6);
    return { luma, bottomLuma, color, tiny };
  } catch {
    return { luma: 0.35, bottomLuma: 0.35 };
  }
}

async function decodePhotoBlob(photo: WallpaperPhoto, blob: Blob): Promise<DecodedImage> {
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const metrics = sampleImageMetrics(img);
    return {
      key: `photo:${photo.id}`,
      kind: 'photo',
      url,
      img,
      photo,
      luma: metrics.luma,
      bottomLuma: metrics.bottomLuma,
      tiny: metrics.tiny,
      color: metrics.color,
      revokeUrl: true,
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function decodeCustomUrl(srcUrl: string): Promise<DecodedImage> {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = srcUrl;
  await img.decode();
  const metrics = sampleImageMetrics(img);
  return {
    key: `custom:${srcUrl}`,
    kind: 'custom',
    url: srcUrl,
    img,
    luma: metrics.luma,
    bottomLuma: metrics.bottomLuma,
    tiny: metrics.tiny,
    color: metrics.color,
    revokeUrl: false,
  };
}

function plainRequest(timeoutMs: number): RequestInit {
  return {
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(timeoutMs),
  };
}

async function fetchRemotePhoto(photo: WallpaperPhoto, lowPriority = false): Promise<Blob> {
  const { w, h } = photoSize(window.innerWidth, window.innerHeight, window.devicePixelRatio, photo);
  const init: RequestInit & { priority?: 'low' | 'high' | 'auto' } = {
    ...plainRequest(18_000),
    ...(lowPriority ? { priority: 'low' } : {}),
  };
  const res = await fetch(photoUrl(photo.id, w, h), init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('Invalid image response');
  return blob;
}

function showWallpaper(next: ShownWallpaper): void {
  const prev = state.shown;
  patchState({ shown: next });
  if (prev && prev.url !== next.url) {
    revokeLater(prev.url);
  }
  applyRootAttributes();
}

function showOfflineFallbackPreset(): BuiltinWallpaperId {
  const preset = defaultOfflinePreset(state.resolvedTheme);
  showPresetById(preset.id, true);
  return preset.id;
}

function showDecodedImage(decoded: DecodedImage): void {
  showWallpaper({
    key: decoded.key,
    kind: decoded.kind,
    url: decoded.url,
    photo: decoded.photo,
    luma: decoded.luma,
    bottomLuma: decoded.bottomLuma,
    tiny: decoded.tiny,
    color: decoded.color,
    isFallback: false,
  });
}

async function loadPhoto(
  photo: WallpaperPhoto,
  seq: number,
  opts: { cachedBlob?: Blob; lowPriority?: boolean; allowNetwork?: boolean } = {},
): Promise<boolean> {
  let blob = opts.cachedBlob;
  let fromCache = Boolean(blob);
  const canUseNetwork = opts.allowNetwork !== false && isNavigatorOnline();
  const desired = photoSize(window.innerWidth, window.innerHeight, window.devicePixelRatio, photo);

  if (!blob) {
    const cached = await getCachedPhotoBlob(photo.id);
    if (cached) {
      const tooSmall =
        canUseNetwork &&
        cached.width > 0 &&
        cached.height > 0 &&
        (cached.width < desired.w * 0.85 || cached.height < desired.h * 0.85);
      if (!tooSmall) {
        blob = cached.blob;
        fromCache = true;
      } else {
        try {
          blob = await fetchRemotePhoto(photo, opts.lowPriority);
          fromCache = false;
        } catch {
          blob = cached.blob;
          fromCache = true;
        }
      }
    }
  }
  if (!blob) {
    if (!canUseNetwork) {
      throw new Error('offline');
    }
    blob = await fetchRemotePhoto(photo, opts.lowPriority);
  }
  const decoded = await decodePhotoBlob(photo, blob);
  if (seq !== loadSeq) {
    URL.revokeObjectURL(decoded.url);
    return false;
  }
  await showDecodedImage(decoded);
  if (!fromCache) {
    void putCachedPhoto(photo, blob, decoded.img.naturalWidth, decoded.img.naturalHeight);
  }
  return true;
}

async function rollFromCachedPool(seq: number, excludeIds: Array<string | null | undefined>): Promise<boolean> {
  const cached = state.cachedPhotos.length > 0 ? state.cachedPhotos : await refreshCachedPhotosList();
  const picked = pickRandomPhoto(cached, excludeIds);
  if (!picked) return false;
  const hit = await getCachedPhotoBlob(picked.id);
  if (!hit) return false;
  const ok = await loadPhoto(hit.photo, seq, { cachedBlob: hit.blob, allowNetwork: false });
  if (ok) {
    commitPrefs({ lastPhotoId: hit.photo.id });
    publishWallpaperStateToHub(state.prefs.selection, hit.photo, null);
  }
  return ok;
}

async function prefetchNextRandomPhoto(excludeIds: Array<string | null | undefined>): Promise<void> {
  if (!isNavigatorOnline() || typeof window === 'undefined') return;
  try {
    const cached = state.cachedPhotos.length > 0 ? state.cachedPhotos : await refreshCachedPhotosList();
    const cachedIds = new Set(cached.map((p) => p.id));
    const unseen = CURATED_PHOTOS.filter((p) => !cachedIds.has(p.id) && !excludeIds.includes(p.id));
    const pool = unseen.length > 0 ? unseen : CURATED_PHOTOS;
    const picked = pickRandomPhoto(pool, excludeIds);
    if (!picked) return;
    const blob = await fetchRemotePhoto(picked, true);
    const decoded = await decodePhotoBlob(picked, blob);
    const w = decoded.img.naturalWidth;
    const h = decoded.img.naturalHeight;
    URL.revokeObjectURL(decoded.url);
    await putCachedPhoto(picked, blob, w, h);
  } catch {
    // Silent background prefetch — never disrupts the active desktop wallpaper
  }
}

async function rollRandom(quiet = false): Promise<void> {
  const seq = ++loadSeq;
  const exclude = [state.prefs.lastPhotoId, state.shown?.photo?.id];
  patchState({ pending: quiet ? null : 'random', error: null });

  try {
    if (!isNavigatorOnline()) {
      const ok = await rollFromCachedPool(seq, exclude);
      if (!ok && seq === loadSeq) {
        if (!state.shown) showOfflineFallbackPreset();
        if (!quiet) {
          patchState({
            error:
              state.cachedPhotos.length > 0
                ? t('wallpaper.error.offlineCached')
                : t('wallpaper.error.offlineBuiltin'),
          });
        }
      }
      return;
    }

    const picked = pickRandomPhoto(CURATED_PHOTOS, exclude);
    if (!picked) return;
    const ok = await loadPhoto(picked, seq, { lowPriority: quiet });
    if (ok) {
      commitPrefs({ lastPhotoId: picked.id });
      publishWallpaperStateToHub(state.prefs.selection, picked, null);
    }
  } catch {
    if (seq !== loadSeq) return;
    // Network unreachable despite navigator.onLine: gracefully fall back to cached photos or built-in preset
    const fallbackOk = await rollFromCachedPool(seq, exclude).catch(() => false);
    if (!fallbackOk) {
      if (!state.shown) showOfflineFallbackPreset();
      if (!quiet) {
        patchState({ error: t('wallpaper.error.galleryUnavailable') });
      }
    } else if (!quiet) {
      patchState({ error: t('wallpaper.error.galleryFallbackCached') });
    }
  } finally {
    if (seq === loadSeq) {
      patchState({ pending: null });
    }
  }
}

export async function selectWallpaper(selection: WallpaperSelection): Promise<void> {
  const key = selectionKey(selection);
  if (selection.kind === 'random') {
    commitPrefs({ selection });
    await rollRandom(false);
    return;
  }

  if (selection.kind === 'preset') {
    ++loadSeq;
    patchState({ pending: null, error: null });
    commitPrefs({ selection });
    showPresetById(selection.id, false);
    publishWallpaperStateToHub(selection, null, selection.id);
    return;
  }

  if (selection.kind === 'custom') {
    const customUrl = state.customUrl;
    if (!customUrl) return;
    const seq = ++loadSeq;
    patchState({ pending: key, error: null });
    commitPrefs({ selection });
    publishWallpaperStateToHub(selection, null, null);
    try {
      const decoded = await decodeCustomUrl(customUrl);
      if (seq !== loadSeq) return;
      await showDecodedImage(decoded);
    } catch {
      if (seq === loadSeq) {
        showWallpaper({
          key: `custom:${customUrl}`,
          kind: 'custom',
          url: customUrl,
          luma: 0.35,
          bottomLuma: 0.35,
          isFallback: false,
        });
      }
    } finally {
      if (seq === loadSeq) {
        patchState({ pending: null });
      }
    }
    return;
  }

  // Pinned photo
  if (state.shown?.key === key) {
    ++loadSeq;
    patchState({ pending: null, error: null });
    commitPrefs({ selection });
    publishWallpaperStateToHub(selection, selection.photo, null);
    return;
  }

  const seq = ++loadSeq;
  patchState({ pending: key, error: null });
  try {
    const ok = await loadPhoto(selection.photo, seq);
    if (ok) {
      commitPrefs({ selection });
      publishWallpaperStateToHub(selection, selection.photo, null);
    }
  } catch {
    if (seq === loadSeq) {
      patchState({
        error: isNavigatorOnline()
          ? t('wallpaper.error.photoLoadFailed')
          : t('wallpaper.error.photoOfflineUncached'),
      });
    }
  } finally {
    if (seq === loadSeq) {
      patchState({ pending: null });
    }
  }
}

export async function nextRandomWallpaper(): Promise<void> {
  if (state.prefs.selection.kind !== 'random') {
    commitPrefs({ selection: { kind: 'random' } });
  }
  await rollRandom(false);
}

/**
 * Quietly ensures a curated high-res scenic photograph is loaded behind the dark veil
 * during first-boot awakening when wallpaper mode is `random` and only an offline fallback is shown.
 */
export async function ensureScenicWallpaperLoaded(): Promise<void> {
  if (state.prefs.selection.kind !== 'random') return;
  if (state.shown && state.shown.kind === 'photo' && !state.shown.isFallback) return;
  await rollRandom(true);
}

export function keepCurrentPhoto(): void {
  const photo = state.shown?.photo;
  if (!photo) return;
  void selectWallpaper({ kind: 'photo', photo });
}

export async function loadMorePhotos(): Promise<void> {
  if (state.moreBusy) return;
  if (!isNavigatorOnline()) {
    patchState({ error: t('wallpaper.error.offlineMore') });
    return;
  }
  patchState({ moreBusy: true, error: null });
  try {
    const page = 1 + Math.floor(Math.random() * 33);
    const res = await fetch(`${PICSUM_ORIGIN}/v2/list?page=${page}&limit=30`, plainRequest(15_000));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const known = new Set(CURATED_PHOTOS.map((p) => p.id));
    const parsed = parsePicsumList(await res.json()).filter((p) => !known.has(p.id)).slice(0, 12);
    patchState({ more: parsed });
  } catch {
    patchState({ error: t('wallpaper.error.galleryUnavailableMore') });
  } finally {
    patchState({ moreBusy: false });
  }
}

export function syncWallpaperTheme(theme: 'light' | 'dark'): void {
  if (state.resolvedTheme === theme) return;
  patchState({ resolvedTheme: theme });
  if (state.shown?.isFallback) {
    showOfflineFallbackPreset();
  }
}

export function syncCustomWallpaper(url: string | null, hasCustom = Boolean(url)): void {
  const cleanUrl = url && url.trim() ? url.trim() : null;
  const activeCustom = hasCustom && Boolean(cleanUrl);
  const prevUrl = state.customUrl;
  patchState({ customUrl: activeCustom ? cleanUrl : null });

  if (!activeCustom && state.prefs.selection.kind === 'custom') {
    void selectWallpaper({ kind: 'random' });
    return;
  }

  if (activeCustom && cleanUrl && state.prefs.selection.kind === 'custom' && (cleanUrl !== prevUrl || !state.shown)) {
    void selectWallpaper({ kind: 'custom' });
  }
}

export function syncServerWallpaperState(
  rawRemote: unknown,
  opts?: { customUrl?: string | null; hasCustom?: boolean; resetIfEmpty?: boolean },
): void {
  const remote = parseRemoteWallpaperState(rawRemote);
  if (opts && opts.hasCustom !== undefined) {
    patchState({ customUrl: opts.hasCustom ? (opts.customUrl ?? null) : null });
  }
  const markInitialSynced = (applied: boolean) => {
    if (!initialServerSyncResolved) {
      initialServerSyncResolved = true;
      initialServerAppliedRemote = applied;
      resolveInitialServerSync?.();
      resolveInitialServerSync = null;
    }
  };
  if (!remote) {
    markInitialSynced(false);
    if (opts?.resetIfEmpty) {
      commitPrefs({ selection: { kind: 'random' } });
      showOfflineFallbackPreset();
      return;
    }
    // Hub has no persisted wallpaper yet: publish our active wallpaper once ready so sibling windows match
    if (state.shown) {
      const shownFallbackId =
        state.shown.kind === 'preset' && state.shown.key.startsWith('fallback:')
          ? (state.shown.key.slice('fallback:'.length) as BuiltinWallpaperId)
          : state.prefs.selection.kind === 'preset'
            ? state.prefs.selection.id
            : null;
      publishWallpaperStateToHub(
        state.prefs.selection,
        state.shown.photo ?? null,
        isBuiltinPresetId(shownFallbackId) ? shownFallbackId : null,
      );
    }
    return;
  }

  const fp = wallpaperStateFingerprint(remote);
  const alreadyMatches = lastSyncedRemoteFingerprint === fp && state.shown !== null;
  markInitialSynced(true);
  if (alreadyMatches) return;
  lastSyncedRemoteFingerprint = fp;

  suppressHubPublish = true;
  try {
    const sel = remote.selection;
    if (sel.kind === 'preset') {
      ++loadSeq;
      patchState({ pending: null, error: null });
      commitPrefs({ selection: sel });
      showPresetById(sel.id, false);
      return;
    }
    if (sel.kind === 'custom') {
      const customUrl = opts?.customUrl ?? state.customUrl;
      if (customUrl) {
        void selectWallpaper({ kind: 'custom' });
      } else if (remote.fallbackPresetId) {
        showPresetById(remote.fallbackPresetId, true);
      } else {
        showOfflineFallbackPreset();
      }
      return;
    }
    if (sel.kind === 'photo') {
      commitPrefs({ selection: sel });
      if (state.shown?.key === selectionKey(sel)) return;
      const seq = ++loadSeq;
      void (async () => {
        try {
          await loadPhoto(sel.photo, seq, { lowPriority: true });
        } catch {
          if (seq === loadSeq && !state.shown) {
            showOfflineFallbackPreset();
          }
        }
      })();
      return;
    }
    // Random mode synced from Hub: display the EXACT activePhoto (or fallbackPresetId) instead of rolling another photo
    commitPrefs({
      selection: { kind: 'random' },
      ...(remote.activePhoto ? { lastPhotoId: remote.activePhoto.id } : {}),
    });
    if (remote.activePhoto) {
      const targetPhoto = remote.activePhoto;
      if (state.shown?.photo?.id === targetPhoto.id) return;
      const seq = ++loadSeq;
      void (async () => {
        try {
          await loadPhoto(targetPhoto, seq, { lowPriority: false });
        } catch {
          if (seq === loadSeq && !state.shown) {
            if (remote.fallbackPresetId) showPresetById(remote.fallbackPresetId, true);
            else showOfflineFallbackPreset();
          }
        }
      })();
    } else if (remote.fallbackPresetId) {
      ++loadSeq;
      showPresetById(remote.fallbackPresetId, true);
    } else {
      ++loadSeq;
      showOfflineFallbackPreset();
    }
  } finally {
    suppressHubPublish = false;
  }
}

let started = false;

export function startWallpaperEngine(initialTheme: 'light' | 'dark' = 'dark'): void {
  if (started) return;
  started = true;
  patchState({ resolvedTheme: initialTheme, online: isNavigatorOnline() });
  applyRootAttributes(false);

  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      patchState({ online: true, error: null });
      const sel = state.prefs.selection;
      if (sel.kind === 'random') {
        void prefetchNextRandomPhoto([state.prefs.lastPhotoId, state.shown?.photo?.id]);
      } else if (sel.kind === 'photo' && state.shown?.isFallback) {
        const seq = ++loadSeq;
        void loadPhoto(sel.photo, seq, { lowPriority: true }).catch(() => {});
      }
    });

    window.addEventListener('offline', () => {
      patchState({ online: false });
    });
  }

  const sel = state.prefs.selection;
  void refreshCachedPhotosList();

  if (sel.kind === 'preset') {
    const preset = findWallpaperPreset(sel.id);
    showWallpaper({
      key: selectionKey(sel),
      kind: 'preset',
      url: preset.image,
      css: preset.background,
      luma: preset.luma,
      bottomLuma: preset.bottomLuma ?? preset.luma,
      isFallback: false,
    });
    return;
  }

  if (sel.kind === 'custom') {
    if (state.customUrl) {
      void selectWallpaper({ kind: 'custom' });
    } else {
      showOfflineFallbackPreset();
    }
    return;
  }

  if (sel.kind === 'photo') {
    const seq = ++loadSeq;
    void (async () => {
      const cached = await getCachedPhotoBlob(sel.photo.id);
      if (cached) {
        try {
          await loadPhoto(sel.photo, seq, { cachedBlob: cached.blob, allowNetwork: false });
          return;
        } catch {
          // Fall through to network/fallback
        }
      }
      if (!isNavigatorOnline()) {
        if (seq === loadSeq && !state.shown) showOfflineFallbackPreset();
        return;
      }
      if (!state.shown) showOfflineFallbackPreset();
      try {
        await loadPhoto(sel.photo, seq, { lowPriority: true });
      } catch {
        // Offline fallback preset remains cleanly visible
      }
    })();
    return;
  }

  // Random mode: zero mid-session swap and deterministic cross-window sync!
  // Wait briefly (<=220ms) for GET /api/wallpaper from Hub so standalone + plugin webviews
  // never roll conflicting random photos; publish the chosen wallpaper to Hub if Hub had none.
  void (async () => {
    if (!initialServerSyncResolved) {
      await Promise.race([
        initialServerSyncPromise,
        new Promise<void>((r) => window.setTimeout(r, 220)),
      ]);
    }
    if (initialServerAppliedRemote) {
      if (isNavigatorOnline()) {
        void prefetchNextRandomPhoto([state.prefs.lastPhotoId, state.shown?.photo?.id]);
      }
      return;
    }
    const cachedList = await refreshCachedPhotosList();
    if (cachedList.length > 0 && !state.shown) {
      const seq = ++loadSeq;
      const ok = await rollFromCachedPool(seq, [state.prefs.lastPhotoId]);
      if (!ok && seq === loadSeq && !state.shown) {
        const fbId = showOfflineFallbackPreset();
        publishWallpaperStateToHub(state.prefs.selection, null, fbId);
      }
    } else if (!state.shown) {
      const fbId = showOfflineFallbackPreset();
      publishWallpaperStateToHub(state.prefs.selection, null, fbId);
    }
    if (isNavigatorOnline()) {
      void prefetchNextRandomPhoto([state.prefs.lastPhotoId, state.shown?.photo?.id]);
    }
  })();
}
