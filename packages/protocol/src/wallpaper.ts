export const BUILTIN_WALLPAPER_IDS = [
  'abyss-sea',
  'alpine-mist',
  'amber-dusk',
  'forest-veil',
  'paper-morning',
  'glacier-silk',
  'solid-light',
  'solid-dark',
] as const;

export type BuiltinWallpaperId = (typeof BUILTIN_WALLPAPER_IDS)[number];

const BUILTIN_WALLPAPER_ID_SET: ReadonlySet<string> = new Set(BUILTIN_WALLPAPER_IDS);

export function isBuiltinWallpaperId(value: unknown): value is BuiltinWallpaperId {
  return typeof value === 'string' && BUILTIN_WALLPAPER_ID_SET.has(value);
}

export interface SharedWallpaperPhoto {
  id: string;
  author: string;
  /** Unsplash photo ID for attribution link: https://unsplash.com/photos/<src> */
  src: string;
  w: number;
  h: number;
}

export type SharedWallpaperSelection =
  | { kind: 'random' }
  | { kind: 'preset'; id: BuiltinWallpaperId }
  | { kind: 'photo'; photo: SharedWallpaperPhoto }
  | { kind: 'custom' };

export interface SharedWallpaperState {
  selection: SharedWallpaperSelection;
  activePhoto?: SharedWallpaperPhoto | null;
  fallbackPresetId?: BuiltinWallpaperId | null;
  updatedAt?: number;
}

interface NormalizeSharedWallpaperPhotoOptions {
  /** When true, rejects photo IDs that are not purely numeric digits (`/^\d+$/`). */
  requireNumericId?: boolean;
  /** Optional fallback dimensions when `w` or `h` are missing or non-positive. */
  defaultDimensions?: { w: number; h: number };
}

interface NormalizeSharedWallpaperStateOptions extends NormalizeSharedWallpaperPhotoOptions {
  /** Fallback timestamp when `updatedAt` is absent or invalid. When omitted, `updatedAt` is omitted if absent. */
  defaultUpdatedAt?: number;
}

export function normalizeSharedWallpaperPhoto(
  raw: unknown,
  options?: NormalizeSharedWallpaperPhotoOptions,
): SharedWallpaperPhoto | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
  const author = typeof obj.author === 'string' ? obj.author.trim().slice(0, 120) : '';
  const src = typeof obj.src === 'string' ? obj.src.trim().slice(0, 120) : '';
  if (!id || !author || !src) return null;
  if (options?.requireNumericId && !/^\d+$/.test(id)) return null;

  const w =
    typeof obj.w === 'number' && Number.isFinite(obj.w) && obj.w > 0
      ? Math.round(obj.w)
      : (options?.defaultDimensions?.w ?? 0);
  const h =
    typeof obj.h === 'number' && Number.isFinite(obj.h) && obj.h > 0
      ? Math.round(obj.h)
      : (options?.defaultDimensions?.h ?? 0);
  if (w <= 0 || h <= 0) return null;

  return { id, author, src, w, h };
}

export function normalizeSharedWallpaperState(
  raw: unknown,
  options?: NormalizeSharedWallpaperStateOptions,
): SharedWallpaperState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const sel = obj.selection;
  if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return null;
  const selObj = sel as Record<string, unknown>;
  const kind = selObj.kind;
  let selection: SharedWallpaperSelection | null = null;
  if (kind === 'random') {
    selection = { kind: 'random' };
  } else if (kind === 'custom') {
    selection = { kind: 'custom' };
  } else if (kind === 'preset' && isBuiltinWallpaperId(selObj.id)) {
    selection = { kind: 'preset', id: selObj.id };
  } else if (kind === 'photo') {
    const photo = normalizeSharedWallpaperPhoto(selObj.photo, options);
    if (photo) selection = { kind: 'photo', photo };
  }
  if (!selection) return null;

  const activePhoto = normalizeSharedWallpaperPhoto(obj.activePhoto, options);
  const fallbackPresetId = isBuiltinWallpaperId(obj.fallbackPresetId)
    ? obj.fallbackPresetId
    : null;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
      ? Math.round(obj.updatedAt)
      : options?.defaultUpdatedAt;

  return {
    selection,
    activePhoto: activePhoto ?? null,
    fallbackPresetId,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/**
 * Hi0-exclusive curated high-res (>=4000px landscape) Unsplash photography pool via Lorem Picsum.
 * Visually curated for calm, matte, architectural & atmospheric desktop legibility (zero overlap with Unkernel).
 */
export const CURATED_SCENIC_PHOTOS: readonly SharedWallpaperPhoto[] = [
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
] as const;

export function pickNextCuratedScenicPhoto(
  currentPhotoId?: string | null,
  rnd: () => number = Math.random,
): SharedWallpaperPhoto {
  const pool = CURATED_SCENIC_PHOTOS.filter((p) => p.id !== currentPhotoId);
  const candidates = pool.length > 0 ? pool : CURATED_SCENIC_PHOTOS;
  const idx = Math.min(candidates.length - 1, Math.max(0, Math.floor(rnd() * candidates.length)));
  return { ...candidates[idx]! };
}
