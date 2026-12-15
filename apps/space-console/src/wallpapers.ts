import { useSyncExternalStore } from 'react';
import { tDynamic, type LocaleId } from './i18n';
import { hubFetch } from './lib/hub-auth';

export const LIGHT_LUMA_THRESHOLD = 0.52;
const PREFS_KEY = 'hi0.wallpaper.v3';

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
  name: string;
  tone: 'dark' | 'light';
  /** Local zero-network wallpaper asset served from /wallpapers/ (omitted for solid matte presets). */
  image?: string;
  /** Instant first-paint CSS gradient or solid Cloud/Abyss color. */
  background: string;
  luma: number;
  bottomLuma?: number;
}

export type WallpaperSelection =
  | { kind: 'preset'; id: BuiltinWallpaperId }
  | { kind: 'custom' };

export interface WallpaperPrefs {
  selection: WallpaperSelection;
}

export interface ShownWallpaper {
  key: string;
  kind: 'preset' | 'custom';
  css?: string;
  url?: string;
  luma: number;
  bottomLuma: number;
}

export interface WallpaperState {
  prefs: WallpaperPrefs;
  shown: ShownWallpaper | null;
  customUrl: string | null;
  resolvedTheme: 'light' | 'dark';
}

/** Built-in zero-network local presets: 6 bundled WebPs + 2 matte Cloud/Abyss solids. */
export const WALLPAPER_PRESETS: readonly WallpaperPreset[] = [
  {
    id: 'abyss-sea',
    name: '深海暮云',
    tone: 'dark',
    image: '/wallpapers/abyss-sea.webp',
    luma: 0.08,
    bottomLuma: 0.12,
    background: 'linear-gradient(180deg, #05080f 0%, #0d1a2a 55%, #070d16 100%)',
  },
  {
    id: 'alpine-mist',
    name: '雪线晨雾',
    tone: 'dark',
    image: '/wallpapers/alpine-mist.webp',
    luma: 0.14,
    bottomLuma: 0.44,
    background: 'linear-gradient(180deg, #08121f 0%, #2a4660 55%, #5b7892 100%)',
  },
  {
    id: 'amber-dusk',
    name: '余晖沙丘',
    tone: 'dark',
    image: '/wallpapers/amber-dusk.webp',
    luma: 0.07,
    bottomLuma: 0.14,
    background: 'linear-gradient(180deg, #08070c 0%, #1c1312 58%, #261812 100%)',
  },
  {
    id: 'forest-veil',
    name: '松林夜幕',
    tone: 'dark',
    image: '/wallpapers/forest-veil.webp',
    luma: 0.08,
    bottomLuma: 0.14,
    background: 'linear-gradient(180deg, #050d0b 0%, #0d241e 58%, #071411 100%)',
  },
  {
    id: 'paper-morning',
    name: '暖白晨光',
    tone: 'light',
    image: '/wallpapers/paper-morning.webp',
    luma: 0.92,
    bottomLuma: 0.85,
    background: 'linear-gradient(180deg, #fbf9f5 0%, #f1ebe1 55%, #e4dccf 100%)',
  },
  {
    id: 'glacier-silk',
    name: '冰川微光',
    tone: 'light',
    image: '/wallpapers/glacier-silk.webp',
    luma: 0.89,
    bottomLuma: 0.84,
    background: 'linear-gradient(180deg, #f3f8fd 0%, #e1edf8 55%, #d6e6f5 100%)',
  },
  {
    id: 'solid-light',
    name: '云白纯色',
    tone: 'light',
    luma: 0.96,
    bottomLuma: 0.96,
    background: '#F4F5F8',
  },
  {
    id: 'solid-dark',
    name: '深渊纯色',
    tone: 'dark',
    luma: 0.03,
    bottomLuma: 0.03,
    background: '#05070A',
  },
];

export const DEFAULT_WALLPAPER_PREFS: WallpaperPrefs = {
  selection: { kind: 'preset', id: 'abyss-sea' },
};

export function isBuiltinPresetId(id: unknown): id is BuiltinWallpaperId {
  return typeof id === 'string' && WALLPAPER_PRESETS.some((p) => p.id === id);
}

export function findWallpaperPreset(id: string): WallpaperPreset {
  return WALLPAPER_PRESETS.find((p) => p.id === id) ?? WALLPAPER_PRESETS[0];
}

export function defaultPresetForTheme(theme: 'light' | 'dark'): WallpaperPreset {
  return findWallpaperPreset(theme === 'light' ? 'paper-morning' : 'abyss-sea');
}

export function getLocalizedWallpaperName(
  presetOrId: WallpaperPreset | BuiltinWallpaperId,
  localeOverride?: LocaleId,
): string {
  const preset = typeof presetOrId === 'string' ? findWallpaperPreset(presetOrId) : presetOrId;
  return tDynamic(`wallpaper.preset.${preset.id}`, preset.name, undefined, localeOverride);
}

export function selectionKey(sel: WallpaperSelection): string {
  return sel.kind === 'custom' ? 'custom' : `preset:${sel.id}`;
}

export function parsePrefs(raw: string | null, theme: 'light' | 'dark' = 'dark'): WallpaperPrefs {
  if (raw) {
    try {
      const sel = (JSON.parse(raw) as { selection?: { kind?: unknown; id?: unknown } } | null)?.selection;
      if (sel?.kind === 'custom') return { selection: { kind: 'custom' } };
      if (sel?.kind === 'preset' && isBuiltinPresetId(sel.id)) {
        return { selection: { kind: 'preset', id: sel.id } };
      }
    } catch {
      // Fall through to theme-matched local preset
    }
  }
  return { selection: { kind: 'preset', id: defaultPresetForTheme(theme).id } };
}

function readStoredPrefs(theme: 'light' | 'dark'): WallpaperPrefs {
  if (typeof window === 'undefined') return parsePrefs(null, theme);
  try {
    return parsePrefs(window.localStorage.getItem(PREFS_KEY), theme);
  } catch {
    return parsePrefs(null, theme);
  }
}

function writeStoredPrefs(prefs: WallpaperPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function buildShownWallpaper(
  sel: WallpaperSelection,
  customUrl: string | null,
  theme: 'light' | 'dark',
): ShownWallpaper {
  if (sel.kind === 'custom' && customUrl) {
    const luma = theme === 'light' ? 0.65 : 0.25;
    return { key: `custom:${customUrl}`, kind: 'custom', url: customUrl, luma, bottomLuma: luma };
  }
  const preset = sel.kind === 'preset' ? findWallpaperPreset(sel.id) : defaultPresetForTheme(theme);
  return {
    key: `preset:${preset.id}`,
    kind: 'preset',
    css: preset.background,
    url: preset.image,
    luma: preset.luma,
    bottomLuma: preset.bottomLuma ?? preset.luma,
  };
}

function applyDocumentWallpaperAttributes(shown: ShownWallpaper): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.wallpaperLight = String(shown.luma >= LIGHT_LUMA_THRESHOLD);
  if (shown.css) {
    root.style.setProperty('--hi0-wallpaper-bg', shown.css);
  } else {
    root.style.removeProperty('--hi0-wallpaper-bg');
  }
}

let state: WallpaperState = {
  prefs: DEFAULT_WALLPAPER_PREFS,
  shown: buildShownWallpaper(DEFAULT_WALLPAPER_PREFS.selection, null, 'dark'),
  customUrl: null,
  resolvedTheme: 'dark',
};
let engineStarted = false;
let hasExplicitUserPref = false;
const listeners = new Set<() => void>();

function setState(patch: Partial<WallpaperState>): void {
  state = { ...state, ...patch };
  if (state.shown) applyDocumentWallpaperAttributes(state.shown);
  for (const listener of listeners) listener();
}

function persistSelectionToHub(selection: WallpaperSelection): void {
  if (typeof fetch !== 'function') return;
  void hubFetch('/api/wallpaper/state', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ selection }),
  }).catch(() => null);
}

export function startWallpaperEngine(initialTheme: 'light' | 'dark'): void {
  if (engineStarted) {
    syncWallpaperTheme(initialTheme);
    return;
  }
  engineStarted = true;
  let storedRaw: string | null = null;
  if (typeof window !== 'undefined') {
    try {
      storedRaw = window.localStorage.getItem(PREFS_KEY);
    } catch {
      storedRaw = null;
    }
  }
  hasExplicitUserPref = Boolean(storedRaw);
  const prefs = readStoredPrefs(initialTheme);
  setState({ prefs, shown: buildShownWallpaper(prefs.selection, state.customUrl, initialTheme), resolvedTheme: initialTheme });

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (ev) => {
      if (ev.key !== PREFS_KEY) return;
      const nextPrefs = parsePrefs(ev.newValue, state.resolvedTheme);
      hasExplicitUserPref = Boolean(ev.newValue);
      setState({ prefs: nextPrefs, shown: buildShownWallpaper(nextPrefs.selection, state.customUrl, state.resolvedTheme) });
    });
  }
}

export function syncWallpaperTheme(theme: 'light' | 'dark'): void {
  if (state.resolvedTheme === theme) return;
  const nextPrefs = hasExplicitUserPref
    ? state.prefs
    : { selection: { kind: 'preset', id: defaultPresetForTheme(theme).id } as WallpaperSelection };
  setState({ resolvedTheme: theme, prefs: nextPrefs, shown: buildShownWallpaper(nextPrefs.selection, state.customUrl, theme) });
}

export function selectWallpaper(selection: WallpaperSelection, opts?: { syncServer?: boolean }): void {
  hasExplicitUserPref = true;
  const nextPrefs: WallpaperPrefs = { selection };
  writeStoredPrefs(nextPrefs);
  setState({ prefs: nextPrefs, shown: buildShownWallpaper(selection, state.customUrl, state.resolvedTheme) });
  if (opts?.syncServer !== false) persistSelectionToHub(selection);
}

export function nextPresetWallpaper(): void {
  const imagePresets = WALLPAPER_PRESETS.filter((p) => Boolean(p.image));
  const curId = state.prefs.selection.kind === 'preset' ? state.prefs.selection.id : null;
  const curIdx = curId ? imagePresets.findIndex((p) => p.id === curId) : -1;
  const next = imagePresets[(curIdx + 1) % imagePresets.length] ?? WALLPAPER_PRESETS[0];
  selectWallpaper({ kind: 'preset', id: next.id });
}

export function syncCustomWallpaper(url: string | null): void {
  const cleanUrl = url && url.trim() ? url.trim() : null;
  if (state.customUrl === cleanUrl) return;
  let nextPrefs = state.prefs;
  if (!cleanUrl && nextPrefs.selection.kind === 'custom') {
    nextPrefs = { selection: { kind: 'preset', id: defaultPresetForTheme(state.resolvedTheme).id } };
    writeStoredPrefs(nextPrefs);
  }
  setState({ customUrl: cleanUrl, prefs: nextPrefs, shown: buildShownWallpaper(nextPrefs.selection, cleanUrl, state.resolvedTheme) });
}

export function syncServerWallpaperState(
  rawState: unknown,
  opts?: { resetIfEmpty?: boolean },
): void {
  if (!rawState || typeof rawState !== 'object') {
    if (opts?.resetIfEmpty) {
      hasExplicitUserPref = false;
      const defaultPrefs: WallpaperPrefs = {
        selection: { kind: 'preset', id: defaultPresetForTheme(state.resolvedTheme).id },
      };
      setState({
        prefs: defaultPrefs,
        shown: buildShownWallpaper(defaultPrefs.selection, state.customUrl, state.resolvedTheme),
      });
    }
    return;
  }
  const sel = (rawState as { selection?: { kind?: unknown; id?: unknown } }).selection;
  if (!sel) return;
  if (sel.kind === 'custom' && state.customUrl) {
    selectWallpaper({ kind: 'custom' }, { syncServer: false });
  } else if (sel.kind === 'preset' && isBuiltinPresetId(sel.id)) {
    selectWallpaper({ kind: 'preset', id: sel.id }, { syncServer: false });
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWallpaper<T>(selector: (s: WallpaperState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(state));
}
