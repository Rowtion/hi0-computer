export type AgentOrbPreset =
  | 'ink'
  | 'cloud'
  | 'auto'
  | 'nebula'
  | 'slate'
  | 'cobalt'
  | 'jade'
  | 'amber'
  | 'custom';
export type AgentOrbEyeStyle = 'capsule' | 'dot' | 'oval' | 'happy' | 'calm' | 'spark';
export type AgentOrbSilhouette = 'sphere' | 'nebula';

export interface AgentOrbStyle {
  preset: AgentOrbPreset;
  silhouette?: AgentOrbSilhouette | 'spirit';
  bodyColor: string;
  accentColor: string;
  eyeColor: string;
  eyeStyle: AgentOrbEyeStyle;
  mistSoftness: number;
  auraIntensity: number;
}

export interface NormalizedAgentOrbStyle extends AgentOrbStyle {
  silhouette: AgentOrbSilhouette;
}

export interface OrbPresetItem extends NormalizedAgentOrbStyle {
  preset: Exclude<AgentOrbPreset, 'custom'>;
}

export const ORB_EYE_STYLES: readonly AgentOrbEyeStyle[] = [
  'capsule',
  'dot',
  'oval',
  'happy',
  'calm',
  'spark',
] as const;

export const ORB_SILHOUETTES: readonly AgentOrbSilhouette[] = ['sphere', 'nebula'] as const;

export const ORB_PRESET_INK: OrbPresetItem = {
  preset: 'ink',
  silhouette: 'sphere',
  bodyColor: '#07080d',
  accentColor: '#2c3244',
  eyeColor: '#ffffff',
  eyeStyle: 'capsule',
  mistSoftness: 0.58,
  auraIntensity: 0,
};

export const ORB_PRESET_CLOUD: OrbPresetItem = {
  preset: 'cloud',
  silhouette: 'sphere',
  bodyColor: '#ffffff',
  accentColor: '#d6dfee',
  eyeColor: '#0d1017',
  eyeStyle: 'capsule',
  mistSoftness: 0.58,
  auraIntensity: 0,
};

export const ORB_PRESETS: readonly OrbPresetItem[] = [
  ORB_PRESET_INK,
  ORB_PRESET_CLOUD,
  {
    preset: 'auto',
    silhouette: 'sphere',
    bodyColor: '#ffffff',
    accentColor: '#d6dfee',
    eyeColor: '#0d1017',
    eyeStyle: 'capsule',
    mistSoftness: 0.58,
    auraIntensity: 0,
  },
  {
    preset: 'nebula',
    silhouette: 'nebula',
    bodyColor: '#07080d',
    accentColor: '#5c9eff',
    eyeColor: '#ffffff',
    eyeStyle: 'capsule',
    mistSoftness: 0.58,
    auraIntensity: 0.24,
  },
  {
    preset: 'slate',
    silhouette: 'sphere',
    bodyColor: '#293140',
    accentColor: '#7a8ca8',
    eyeColor: '#f8fafc',
    eyeStyle: 'capsule',
    mistSoftness: 0.52,
    auraIntensity: 0.14,
  },
  {
    preset: 'cobalt',
    silhouette: 'sphere',
    bodyColor: '#132a52',
    accentColor: '#5c9eff',
    eyeColor: '#f4f9ff',
    eyeStyle: 'capsule',
    mistSoftness: 0.56,
    auraIntensity: 0.24,
  },
  {
    preset: 'jade',
    silhouette: 'sphere',
    bodyColor: '#e7f2ed',
    accentColor: '#72b89e',
    eyeColor: '#102620',
    eyeStyle: 'capsule',
    mistSoftness: 0.56,
    auraIntensity: 0.18,
  },
  {
    preset: 'amber',
    silhouette: 'sphere',
    bodyColor: '#fbf1e2',
    accentColor: '#e5a454',
    eyeColor: '#24180c',
    eyeStyle: 'capsule',
    mistSoftness: 0.52,
    auraIntensity: 0.2,
  },
] as const;

export const DEFAULT_ORB_STYLE: NormalizedAgentOrbStyle = { ...ORB_PRESET_INK };

export function hexToRgb01(
  hex: string,
  fallback: [number, number, number] = [0.027, 0.031, 0.051],
): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return fallback;
  return [
    parseInt(full.slice(0, 2), 16) / 255,
    parseInt(full.slice(2, 4), 16) / 255,
    parseInt(full.slice(4, 6), 16) / 255,
  ];
}

export function perceivedLuma(hex: string): number {
  const [r, g, b] = hexToRgb01(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function normalizeClientOrbStyle(
  raw?: Partial<AgentOrbStyle> | null,
): NormalizedAgentOrbStyle {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_ORB_STYLE };
  const matched =
    typeof raw.preset === 'string'
      ? ORB_PRESETS.find((item) => item.preset === raw.preset)
      : undefined;
  const base = matched ? { ...matched } : { ...DEFAULT_ORB_STYLE };
  const eyeStyle =
    typeof raw.eyeStyle === 'string' && (ORB_EYE_STYLES as readonly string[]).includes(raw.eyeStyle)
      ? (raw.eyeStyle as AgentOrbEyeStyle)
      : base.eyeStyle;
  // Normalize any legacy persisted `'spirit'` cat-ear silhouette cleanly to `'sphere'`
  const silhouette: AgentOrbSilhouette =
    raw.silhouette === 'nebula'
      ? 'nebula'
      : raw.silhouette === 'sphere' || raw.silhouette === 'spirit'
        ? 'sphere'
        : base.silhouette;
  const isThemeAuto = (matched?.preset ?? base.preset) === 'auto' && raw.preset !== 'custom';
  return {
    preset:
      raw.preset === 'custom'
        ? 'custom'
        : matched
          ? matched.preset
          : base.preset,
    silhouette,
    bodyColor:
      !isThemeAuto && typeof raw.bodyColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(raw.bodyColor)
        ? raw.bodyColor
        : base.bodyColor,
    accentColor:
      !isThemeAuto &&
      typeof raw.accentColor === 'string' &&
      /^#[0-9a-fA-F]{3,6}$/.test(raw.accentColor)
        ? raw.accentColor
        : base.accentColor,
    eyeColor:
      !isThemeAuto && typeof raw.eyeColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(raw.eyeColor)
        ? raw.eyeColor
        : base.eyeColor,
    eyeStyle,
    mistSoftness:
      typeof raw.mistSoftness === 'number' && Number.isFinite(raw.mistSoftness)
        ? Math.max(0, Math.min(1, raw.mistSoftness))
        : base.mistSoftness,
    auraIntensity:
      typeof raw.auraIntensity === 'number' && Number.isFinite(raw.auraIntensity)
        ? Math.max(0, Math.min(1, raw.auraIntensity))
        : base.auraIntensity,
  };
}

export function resolveThemeAwareOrbStyle(
  raw?: Partial<AgentOrbStyle> | null,
  theme?: 'light' | 'dark' | null,
): NormalizedAgentOrbStyle {
  const norm = normalizeClientOrbStyle(raw);
  if (norm.preset !== 'auto') {
    return norm;
  }
  const isDark =
    theme === 'dark' ||
    (theme === undefined &&
      typeof document !== 'undefined' &&
      document.documentElement.getAttribute('data-theme') === 'dark');
  const target = isDark ? ORB_PRESET_INK : ORB_PRESET_CLOUD;
  return {
    ...norm,
    bodyColor: target.bodyColor,
    accentColor: target.accentColor,
    eyeColor: target.eyeColor,
  };
}
