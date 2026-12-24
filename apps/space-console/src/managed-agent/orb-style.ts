import {
  DEFAULT_ORB_STYLE,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  normalizeOrbSilhouette,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbSilhouette,
  type AgentOrbSilhouetteInput,
  type AgentOrbStyle,
  type AgentOrbStyleInput,
  type NormalizedAgentOrbStyle,
  type OrbPresetDefinition,
} from '@hi0/protocol';

export {
  DEFAULT_ORB_STYLE,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  normalizeOrbSilhouette,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbSilhouette,
  type AgentOrbSilhouetteInput,
  type AgentOrbStyle,
  type AgentOrbStyleInput,
  type NormalizedAgentOrbStyle,
  type OrbPresetDefinition,
};

export type OrbPresetItem = OrbPresetDefinition;

export const ORB_PRESET_INK: OrbPresetItem = ORB_PRESET_DEFINITIONS[0];
export const ORB_PRESET_CLOUD: OrbPresetItem = ORB_PRESET_DEFINITIONS[1];
export const ORB_PRESETS: readonly OrbPresetItem[] = ORB_PRESET_DEFINITIONS;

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
  raw?: AgentOrbStyleInput | null,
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
  const silhouette: AgentOrbSilhouette = normalizeOrbSilhouette(raw.silhouette) ?? base.silhouette;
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
  raw?: AgentOrbStyleInput | null,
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
