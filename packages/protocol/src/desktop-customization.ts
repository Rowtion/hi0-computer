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
export type AgentOrbSilhouetteInput = AgentOrbSilhouette | 'spirit';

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

export type AgentOrbStyleInput = Partial<Omit<AgentOrbStyle, 'silhouette'>> & {
  silhouette?: AgentOrbSilhouetteInput;
};

export interface NormalizedAgentOrbStyle extends AgentOrbStyle {
  silhouette: AgentOrbSilhouette;
}

export interface OrbPresetDefinition extends NormalizedAgentOrbStyle {
  preset: Exclude<AgentOrbPreset, 'custom'>;
  label: string;
  description: string;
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

export const ORB_PRESET_DEFINITIONS: readonly OrbPresetDefinition[] = [
  {
    preset: 'ink',
    silhouette: 'sphere',
    label: 'Sumi Ink',
    description: '1:1 crisp-top sumi-ink black sphere with 3D floating white capsule eyes.',
    bodyColor: '#07080d',
    accentColor: '#2c3244',
    eyeColor: '#ffffff',
    eyeStyle: 'capsule',
    mistSoftness: 0.58,
    auraIntensity: 0,
  },
  {
    preset: 'cloud',
    silhouette: 'sphere',
    label: 'Cloud White',
    description: '1:1 porcelain white sphere with 3D floating sumi-ink capsule eyes.',
    bodyColor: '#ffffff',
    accentColor: '#d6dfee',
    eyeColor: '#0d1017',
    eyeStyle: 'capsule',
    mistSoftness: 0.58,
    auraIntensity: 0,
  },
  {
    preset: 'auto',
    silhouette: 'sphere',
    label: 'Match Theme',
    description: 'Automatically switches between Cloud White (light) and Sumi Ink (dark).',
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
    label: 'Nebula Ring',
    description: 'Custom signature dark ink sphere encircled by a 3D banked nebula ring.',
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
    label: 'Quiet Slate',
    description: 'Understated warm charcoal-slate sphere with crisp snow capsule eyes.',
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
    label: 'Deep Cobalt',
    description: 'Midnight indigo sphere with soft azure silk highlight.',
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
    label: 'Celadon Mist',
    description: 'Pale celadon porcelain sphere with deep pine-ink capsule eyes.',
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
    label: 'Warm Amber',
    description: 'Creamy sunlit ivory sphere with warm espresso capsule eyes.',
    bodyColor: '#fbf1e2',
    accentColor: '#e5a454',
    eyeColor: '#24180c',
    eyeStyle: 'capsule',
    mistSoftness: 0.52,
    auraIntensity: 0.2,
  },
] as const;

export const DEFAULT_ORB_STYLE: NormalizedAgentOrbStyle = {
  preset: ORB_PRESET_DEFINITIONS[0].preset,
  silhouette: ORB_PRESET_DEFINITIONS[0].silhouette,
  bodyColor: ORB_PRESET_DEFINITIONS[0].bodyColor,
  accentColor: ORB_PRESET_DEFINITIONS[0].accentColor,
  eyeColor: ORB_PRESET_DEFINITIONS[0].eyeColor,
  eyeStyle: ORB_PRESET_DEFINITIONS[0].eyeStyle,
  mistSoftness: ORB_PRESET_DEFINITIONS[0].mistSoftness,
  auraIntensity: ORB_PRESET_DEFINITIONS[0].auraIntensity,
};

/**
 * Normalizes an orb silhouette value, migrating legacy persisted `'spirit'` values to `'sphere'`.
 * Returns `undefined` when the input is unrecognized so callers can fall back to preset/base defaults.
 */
export function normalizeOrbSilhouette(raw: unknown): AgentOrbSilhouette | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (clean === 'nebula') return 'nebula';
  if (clean === 'sphere' || clean === 'spirit') return 'sphere';
  return undefined;
}

export type DesktopWidgetKind =
  | 'system-stats'
  | 'quick-apps'
  | 'feed-card'
  | 'clock-card'
  | 'custom-html'
  | 'intelligent-ui'
  | 'artifact-card';

export type DesktopWidgetSlot =
  | 'top-left'
  | 'middle-left'
  | 'bottom-left'
  | 'top-right'
  | 'middle-right'
  | 'bottom-right';

export type DesktopWidgetTone = 'auto' | 'dark' | 'light';

export interface DesktopWidgetFeedEntry {
  label: string;
  meta?: string;
  url?: string;
  highlight?: boolean;
}

export interface DesktopWidgetItem<TUi = unknown> {
  id: string;
  kind: DesktopWidgetKind;
  slot: DesktopWidgetSlot;
  tone: DesktopWidgetTone;
  title?: string;
  subtitle?: string;
  badge?: string;
  width?: number;
  height?: number;
  offsetX?: number;
  offsetY?: number;
  apps?: string[];
  items?: DesktopWidgetFeedEntry[];
  html?: string;
  ui?: TUi;
  artifactId?: string;
  updatedAt: number;
}

export const MAX_CUSTOM_HTML_CHARS = 24_000;
export const MAX_SHELL_SCOPED_CSS_CHARS = 8_000;

export type Hi0ShellForm = 'material' | 'outlined';
export type Hi0ShellEdge = 'left' | 'right';
export type Hi0ShellLayout = 'floating' | 'docked' | 'split';
export type Hi0ShellMarkerStyle = 'numeral' | 'kanji' | 'dot';
export type VoiceListeningMode = 'normal' | 'narration_guard' | 'standby';

export interface Hi0ShellStyleTokens {
  plate?: string;
  plateHover?: string;
  ink?: string;
  muted?: string;
  border?: string;
  rim?: string;
  cord?: string;
  accent?: string;
}

export interface Hi0ShellStyleSpec {
  form: Hi0ShellForm;
  edge: Hi0ShellEdge;
  layout: Hi0ShellLayout;
  markers: Hi0ShellMarkerStyle;
  railWidthPx: number;
  tokens?: Hi0ShellStyleTokens;
  scopedCss?: string;
}

export type Hi0ShellStyleInput = Partial<Omit<Hi0ShellStyleSpec, 'tokens'>> & {
  tokens?: Partial<Hi0ShellStyleTokens> | null;
};

export const DEFAULT_SHELL_STYLE: Hi0ShellStyleSpec = {
  form: 'material',
  edge: 'left',
  layout: 'floating',
  markers: 'numeral',
  railWidthPx: 56,
};

/**
 * Sanitizes Agent-authored scoped CSS for the Hi0 Shell Navigation Rail so custom styles cannot
 * load external URLs, break out of `<style>`, hide interactive chrome, or hijack positioning.
 */
export function sanitizeShellScopedCss(raw: string): string {
  return raw
    .slice(0, MAX_SHELL_SCOPED_CSS_CHARS)
    .replace(/<\/?style\b[^>]*>/gi, '')
    .replace(/@import\b[^;{}]*(?:;|$)/gi, '')
    .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/|data:|javascript:)[^)]*\)/gi, 'none')
    .replace(/expression\s*\([^)]*\)/gi, 'none')
    .replace(/backdrop-filter\s*:[^;{}]+;?/gi, '')
    .replace(/-webkit-backdrop-filter\s*:[^;{}]+;?/gi, '')
    .replace(/display\s*:\s*none\b[^;{}]*;?/gi, '')
    .replace(/visibility\s*:\s*hidden\b[^;{}]*;?/gi, '')
    .replace(/pointer-events\s*:\s*none\b[^;{}]*;?/gi, '')
    .replace(/position\s*:\s*(?:fixed|absolute)\b[^;{}]*;?/gi, '')
    .trim();
}

/**
 * Strips `<script>`, `<meta>`, `<link>`, `<base>`, `<iframe>`, `<object>`, `<embed>`,
 * structural breakout tags (`</style`, `</head`, `</html`, `</body`), inline event handlers (`on*=`),
 * `javascript:`/`vbscript:` URIs, CSS `@import`, and external network resource URLs (`https?://`, `//`)
 * so `custom-html` widgets cannot exfiltrate data over the host network.
 */
export function sanitizeCustomWidgetHtml(raw: string): string {
  return raw
    .slice(0, MAX_CUSTOM_HTML_CHARS)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, '')
    .replace(/<iframe\b[^>]*\/?>/gi, '')
    .replace(/<object\b[\s\S]*?<\/object>/gi, '')
    .replace(/<object\b[^>]*\/?>/gi, '')
    .replace(/<(?:meta|link|base|embed|applet)\b[^>]*\/?>/gi, '')
    .replace(/<\/?(?:head|html|body)\b[^>]*>/gi, '')
    .replace(/<\/style/gi, '')
    .replace(/@import\b[^;{}]*(?:;|$)/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:javascript|vbscript)\s*:/gi, 'blocked:')
    .replace(
      /\b(src|href|xlink:href|srcset|poster|action|formaction|background)\s*=\s*(?:"\s*(?:https?:|\/\/)[^"]*"|'\s*(?:https?:|\/\/)[^']*'|(?:\s*(?:https?:|\/\/)[^\s>]+))/gi,
      '$1=""',
    )
    .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/)[^)]*\)/gi, 'url($1about:blank$1)');
}
