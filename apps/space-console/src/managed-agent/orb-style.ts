export type AgentOrbPreset = 'ink' | 'cloud' | 'slate' | 'cobalt' | 'jade' | 'amber' | 'custom';
export type AgentOrbEyeStyle = 'dot' | 'oval' | 'happy' | 'calm' | 'spark';
export type AgentOrbSilhouette = 'spirit' | 'sphere';

export interface AgentOrbStyle {
  preset: AgentOrbPreset;
  silhouette?: AgentOrbSilhouette;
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
  'dot',
  'oval',
  'happy',
  'calm',
  'spark',
] as const;

export const ORB_SILHOUETTES: readonly AgentOrbSilhouette[] = ['spirit', 'sphere'] as const;

export const ORB_PRESETS: readonly OrbPresetItem[] = [
  {
    preset: 'ink',
    silhouette: 'spirit',
    bodyColor: '#040509',
    accentColor: '#2c3244',
    eyeColor: '#ffffff',
    eyeStyle: 'dot',
    mistSoftness: 0.62,
    auraIntensity: 0,
  },
  {
    preset: 'cloud',
    silhouette: 'spirit',
    bodyColor: '#ffffff',
    accentColor: '#d9e0ec',
    eyeColor: '#0d1017',
    eyeStyle: 'dot',
    mistSoftness: 0.55,
    auraIntensity: 0,
  },
  {
    preset: 'slate',
    silhouette: 'spirit',
    bodyColor: '#293140',
    accentColor: '#7a8ca8',
    eyeColor: '#f8fafc',
    eyeStyle: 'dot',
    mistSoftness: 0.52,
    auraIntensity: 0.14,
  },
  {
    preset: 'cobalt',
    silhouette: 'spirit',
    bodyColor: '#132a52',
    accentColor: '#5c9eff',
    eyeColor: '#f4f9ff',
    eyeStyle: 'dot',
    mistSoftness: 0.56,
    auraIntensity: 0.24,
  },
  {
    preset: 'jade',
    silhouette: 'spirit',
    bodyColor: '#e7f2ed',
    accentColor: '#72b89e',
    eyeColor: '#102620',
    eyeStyle: 'dot',
    mistSoftness: 0.55,
    auraIntensity: 0.18,
  },
  {
    preset: 'amber',
    silhouette: 'spirit',
    bodyColor: '#fbf1e2',
    accentColor: '#e5a454',
    eyeColor: '#24180c',
    eyeStyle: 'dot',
    mistSoftness: 0.52,
    auraIntensity: 0.2,
  },
] as const;

export const DEFAULT_ORB_STYLE: NormalizedAgentOrbStyle = { ...ORB_PRESETS[0] };

export function hexToRgb01(
  hex: string,
  fallback: [number, number, number] = [0.03, 0.03, 0.05],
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
  const silhouette: AgentOrbSilhouette =
    raw.silhouette === 'sphere'
      ? 'sphere'
      : raw.silhouette === 'spirit'
        ? 'spirit'
        : (base.silhouette ?? 'spirit');
  return {
    preset:
      raw.preset === 'custom'
        ? 'custom'
        : matched
          ? matched.preset
          : base.preset,
    silhouette,
    bodyColor:
      typeof raw.bodyColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(raw.bodyColor)
        ? raw.bodyColor
        : base.bodyColor,
    accentColor:
      typeof raw.accentColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(raw.accentColor)
        ? raw.accentColor
        : base.accentColor,
    eyeColor:
      typeof raw.eyeColor === 'string' && /^#[0-9a-fA-F]{3,6}$/.test(raw.eyeColor)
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
