import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { FxAgentHostTool } from 'libfx/node';
import {
  compileStreamingHi0Ui,
  normalizeHi0UiDocument,
  type Hi0UiDocument,
} from '@hi0/protocol/intelligent-ui';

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
  silhouette?: AgentOrbSilhouette;
  bodyColor: string;
  accentColor: string;
  eyeColor: string;
  eyeStyle: AgentOrbEyeStyle;
  mistSoftness: number;
  auraIntensity: number;
}

export interface OrbPresetDefinition extends AgentOrbStyle {
  preset: Exclude<AgentOrbPreset, 'custom'>;
  silhouette: AgentOrbSilhouette;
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

export const DEFAULT_ORB_STYLE: AgentOrbStyle = {
  preset: ORB_PRESET_DEFINITIONS[0].preset,
  silhouette: ORB_PRESET_DEFINITIONS[0].silhouette,
  bodyColor: ORB_PRESET_DEFINITIONS[0].bodyColor,
  accentColor: ORB_PRESET_DEFINITIONS[0].accentColor,
  eyeColor: ORB_PRESET_DEFINITIONS[0].eyeColor,
  eyeStyle: ORB_PRESET_DEFINITIONS[0].eyeStyle,
  mistSoftness: ORB_PRESET_DEFINITIONS[0].mistSoftness,
  auraIntensity: ORB_PRESET_DEFINITIONS[0].auraIntensity,
};

export type DesktopWidgetKind =
  | 'system-stats'
  | 'quick-apps'
  | 'feed-card'
  | 'clock-card'
  | 'custom-html'
  | 'intelligent-ui';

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

export interface DesktopWidgetItem {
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
  ui?: Hi0UiDocument;
  updatedAt: number;
}

export interface DesktopCustomizationState {
  version: 1;
  updatedAt: number;
  orbStyle: AgentOrbStyle;
  widgets: DesktopWidgetItem[];
}

export interface DesktopCustomizationPatch {
  orbStyle?: Partial<AgentOrbStyle>;
  upsertWidget?: Partial<DesktopWidgetItem> & { id?: string; kind?: string };
  widgets?: Array<Partial<DesktopWidgetItem>>;
  removeWidgetId?: string;
  clearWidgets?: boolean;
}

const VALID_WIDGET_KINDS = new Set<DesktopWidgetKind>([
  'system-stats',
  'quick-apps',
  'feed-card',
  'clock-card',
  'custom-html',
  'intelligent-ui',
]);

const VALID_WIDGET_SLOTS = new Set<DesktopWidgetSlot>([
  'top-left',
  'middle-left',
  'bottom-left',
  'top-right',
  'middle-right',
  'bottom-right',
]);

const VALID_WIDGET_TONES = new Set<DesktopWidgetTone>(['auto', 'dark', 'light']);

const MAX_WIDGETS = 12;
const MAX_FEED_ITEMS = 12;
const MAX_CUSTOM_HTML_CHARS = 24_000;

export function normalizeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  const shortMatch = trimmed.match(/^#?([0-9a-f]{3})$/);
  if (shortMatch) {
    const [r, g, b] = shortMatch[1].split('');
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const fullMatch = trimmed.match(/^#?([0-9a-f]{6})$/);
  if (fullMatch) {
    return `#${fullMatch[1]}`;
  }
  return null;
}

export function normalizeOrbStyle(
  patch?: Partial<AgentOrbStyle> | null,
  previous: AgentOrbStyle = DEFAULT_ORB_STYLE,
): AgentOrbStyle {
  if (!patch || typeof patch !== 'object') {
    return { ...previous };
  }
  const presetKey = typeof patch.preset === 'string' ? patch.preset.trim().toLowerCase() : '';
  const presetDef = ORB_PRESET_DEFINITIONS.find((item) => item.preset === presetKey);
  const base: AgentOrbStyle = presetDef ? { ...presetDef } : { ...previous };

  const rawBodyColor = normalizeHexColor(patch.bodyColor);
  const rawAccentColor = normalizeHexColor(patch.accentColor);
  const eyeColor = normalizeHexColor(patch.eyeColor);

  // Seamless migration for legacy v0.4 default hex values (#040509 -> #07080d, #d9e0ec -> #d6dfee)
  const bodyColor =
    presetKey === 'ink' && rawBodyColor === '#040509' ? base.bodyColor : rawBodyColor;
  const accentColor =
    presetKey === 'cloud' && rawAccentColor === '#d9e0ec' ? base.accentColor : rawAccentColor;

  const hasCustomColorOverride = Boolean(
    (bodyColor && bodyColor !== base.bodyColor) ||
      (accentColor && accentColor !== base.accentColor) ||
      (eyeColor && eyeColor !== base.eyeColor),
  );

  const eyeStyle =
    typeof patch.eyeStyle === 'string' &&
    (ORB_EYE_STYLES as readonly string[]).includes(patch.eyeStyle)
      ? (patch.eyeStyle as AgentOrbEyeStyle)
      : base.eyeStyle;

  const mistSoftness =
    typeof patch.mistSoftness === 'number' && Number.isFinite(patch.mistSoftness)
      ? Math.max(0, Math.min(1, Number(patch.mistSoftness.toFixed(3))))
      : base.mistSoftness;

  const auraIntensity =
    typeof patch.auraIntensity === 'number' && Number.isFinite(patch.auraIntensity)
      ? Math.max(0, Math.min(1, Number(patch.auraIntensity.toFixed(3))))
      : base.auraIntensity;

  const preset: AgentOrbPreset =
    presetKey === 'custom'
      ? 'custom'
      : presetDef
        ? hasCustomColorOverride
          ? 'custom'
          : presetDef.preset
        : hasCustomColorOverride
          ? 'custom'
          : base.preset;

  const rawSilhouette = typeof patch.silhouette === 'string' ? patch.silhouette.trim().toLowerCase() : '';
  const silhouette: AgentOrbSilhouette =
    rawSilhouette === 'nebula'
      ? 'nebula'
      : rawSilhouette === 'sphere'
        ? 'sphere'
        : presetDef
          ? presetDef.silhouette
          : base.silhouette === 'nebula'
            ? 'nebula'
            : 'sphere';

  return {
    preset,
    silhouette,
    bodyColor: bodyColor ?? base.bodyColor,
    accentColor: accentColor ?? base.accentColor,
    eyeColor: eyeColor ?? base.eyeColor,
    eyeStyle,
    mistSoftness,
    auraIntensity,
  };
}

function sanitizeWidgetId(raw: unknown, fallbackPrefix = 'widget'): string {
  const str = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const slug = str
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (slug && /^[a-z0-9]/.test(slug)) {
    return slug;
  }
  return `${fallbackPrefix}-${Date.now().toString(36).slice(-5)}`;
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

export function normalizeDesktopWidget(
  raw: Partial<DesktopWidgetItem> & Record<string, unknown>,
  existing?: DesktopWidgetItem,
): DesktopWidgetItem | null {
  const rawKind = (typeof raw.kind === 'string' ? raw.kind.trim() : existing?.kind) as
    | DesktopWidgetKind
    | undefined;
  if (!rawKind || !VALID_WIDGET_KINDS.has(rawKind)) {
    return null;
  }

  const id = existing?.id ?? sanitizeWidgetId(raw.id, rawKind);
  const rawSlot = (typeof raw.slot === 'string' ? raw.slot.trim() : existing?.slot) as
    | DesktopWidgetSlot
    | undefined;
  const slot: DesktopWidgetSlot =
    rawSlot && VALID_WIDGET_SLOTS.has(rawSlot) ? rawSlot : (existing?.slot ?? 'top-left');

  const rawTone = (typeof raw.tone === 'string' ? raw.tone.trim() : existing?.tone) as
    | DesktopWidgetTone
    | undefined;
  const tone: DesktopWidgetTone =
    rawTone && VALID_WIDGET_TONES.has(rawTone) ? rawTone : (existing?.tone ?? 'auto');

  const title =
    typeof raw.title === 'string'
      ? raw.title.trim().slice(0, 80) || undefined
      : existing?.title;
  const subtitle =
    typeof raw.subtitle === 'string'
      ? raw.subtitle.trim().slice(0, 140) || undefined
      : existing?.subtitle;
  const badge =
    typeof raw.badge === 'string'
      ? raw.badge.trim().slice(0, 32) || undefined
      : existing?.badge;

  const width =
    typeof raw.width === 'number' && Number.isFinite(raw.width)
      ? Math.round(Math.max(160, Math.min(420, raw.width)))
      : existing?.width;
  const height =
    typeof raw.height === 'number' && Number.isFinite(raw.height)
      ? Math.round(Math.max(64, Math.min(460, raw.height)))
      : existing?.height;
  const offsetX =
    typeof raw.offsetX === 'number' && Number.isFinite(raw.offsetX)
      ? Math.round(Math.max(-600, Math.min(600, raw.offsetX)))
      : existing?.offsetX;
  const offsetY =
    typeof raw.offsetY === 'number' && Number.isFinite(raw.offsetY)
      ? Math.round(Math.max(-600, Math.min(600, raw.offsetY)))
      : existing?.offsetY;

  let apps = existing?.apps;
  if (Array.isArray(raw.apps)) {
    apps = raw.apps
      .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
      .map((a) => a.trim().slice(0, 48))
      .slice(0, 8);
  } else if (rawKind === 'quick-apps' && !apps) {
    apps = ['chromium', 'foot', 'outputs', 'wallpapers', 'settings'];
  }

  let items = existing?.items;
  if (Array.isArray(raw.items)) {
    const parsedItems: DesktopWidgetFeedEntry[] = [];
    for (const entry of raw.items.slice(0, MAX_FEED_ITEMS)) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as unknown as Record<string, unknown>;
      const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 160) : '';
      if (!label) continue;
      const meta =
        typeof rec.meta === 'string' && rec.meta.trim()
          ? rec.meta.trim().slice(0, 80)
          : undefined;
      const url =
        typeof rec.url === 'string' && /^https?:\/\//i.test(rec.url.trim())
          ? rec.url.trim().slice(0, 500)
          : undefined;
      parsedItems.push({
        label,
        ...(meta ? { meta } : {}),
        ...(url ? { url } : {}),
        ...(rec.highlight === true ? { highlight: true } : {}),
      });
    }
    items = parsedItems;
  }

  const html =
    typeof raw.html === 'string'
      ? sanitizeCustomWidgetHtml(raw.html)
      : existing?.html;

  let ui: Hi0UiDocument | undefined = existing?.ui;
  if (raw.ui !== undefined) {
    if (typeof raw.ui === 'string') {
      const compiled = compileStreamingHi0Ui(raw.ui, { fenceClosed: true });
      ui = compiled.ok && compiled.document ? compiled.document : undefined;
    } else if (raw.ui && typeof raw.ui === 'object') {
      ui = normalizeHi0UiDocument(raw.ui) ?? undefined;
    } else {
      ui = undefined;
    }
  }
  if (rawKind === 'intelligent-ui' && !ui) {
    return null;
  }

  return {
    id,
    kind: rawKind,
    slot,
    tone,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(badge ? { badge } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(offsetX !== undefined ? { offsetX } : {}),
    ...(offsetY !== undefined ? { offsetY } : {}),
    ...(apps && apps.length > 0 ? { apps } : {}),
    ...(items ? { items } : {}),
    ...(html ? { html } : {}),
    ...(ui ? { ui } : {}),
    updatedAt: Date.now(),
  };
}

export class DesktopCustomizationStore {
  private state: DesktopCustomizationState;
  private readonly resolveStateFilePath: () => string | null;
  private lastLoadedPath: string | null = null;
  private readonly listeners = new Set<(state: DesktopCustomizationState) => void>();

  constructor(options: { resolveRootDir?: () => string | null | undefined } = {}) {
    this.resolveStateFilePath = () => {
      const root = options.resolveRootDir?.();
      if (!root || !root.trim()) return null;
      return join(resolve(root), '.hi0', 'desktop', 'desktop-state.json');
    };
    this.state = {
      version: 1,
      updatedAt: 0,
      orbStyle: { ...DEFAULT_ORB_STYLE },
      widgets: [],
    };
    this.reloadIfPathChanged();
  }

  private reloadIfPathChanged(): void {
    const filePath = this.resolveStateFilePath();
    if (!filePath || filePath === this.lastLoadedPath) return;
    this.lastLoadedPath = filePath;
    if (!existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<DesktopCustomizationState>;
      const orbStyle = normalizeOrbStyle(parsed.orbStyle, DEFAULT_ORB_STYLE);
      const widgets: DesktopWidgetItem[] = [];
      if (Array.isArray(parsed.widgets)) {
        for (const rawW of parsed.widgets.slice(0, MAX_WIDGETS)) {
          if (!rawW || typeof rawW !== 'object') continue;
          const norm = normalizeDesktopWidget(rawW as Partial<DesktopWidgetItem> & Record<string, unknown>);
          if (norm) widgets.push(norm);
        }
      }
      this.state = {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        orbStyle,
        widgets,
      };
    } catch {
      // Keep clean Day-0 default on malformed state file
    }
  }

  private persistAndNotify(): DesktopCustomizationState {
    this.state = {
      ...this.state,
      updatedAt: Date.now(),
    };
    const filePath = this.resolveStateFilePath();
    if (filePath) {
      this.lastLoadedPath = filePath;
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.${process.pid}.tmp`;
        writeFileSync(tmpPath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
        renameSync(tmpPath, filePath);
      } catch {
        // Non-fatal in read-only or ephemeral test directories
      }
    }
    const snap = this.getState();
    for (const listener of this.listeners) {
      listener(snap);
    }
    return snap;
  }

  getState(): DesktopCustomizationState {
    this.reloadIfPathChanged();
    return {
      version: 1,
      updatedAt: this.state.updatedAt,
      orbStyle: { ...this.state.orbStyle },
      widgets: this.state.widgets.map((w) => ({
        ...w,
        ...(w.apps ? { apps: [...w.apps] } : {}),
        ...(w.items ? { items: w.items.map((it) => ({ ...it })) } : {}),
        ...(w.ui ? { ui: JSON.parse(JSON.stringify(w.ui)) as Hi0UiDocument } : {}),
      })),
    };
  }

  subscribe(listener: (state: DesktopCustomizationState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  updateOrbStyle(patch: Partial<AgentOrbStyle>): DesktopCustomizationState {
    this.reloadIfPathChanged();
    this.state = {
      ...this.state,
      orbStyle: normalizeOrbStyle(patch, this.state.orbStyle),
    };
    return this.persistAndNotify();
  }

  upsertWidget(raw: Partial<DesktopWidgetItem> & Record<string, unknown>): DesktopCustomizationState {
    this.reloadIfPathChanged();
    const candidateId = typeof raw.id === 'string' && raw.id.trim() ? sanitizeWidgetId(raw.id) : undefined;
    const existingIdx = candidateId
      ? this.state.widgets.findIndex((w) => w.id === candidateId)
      : -1;
    const existing = existingIdx >= 0 ? this.state.widgets[existingIdx] : undefined;
    const normalized = normalizeDesktopWidget(
      candidateId ? { ...raw, id: candidateId } : raw,
      existing,
    );
    if (!normalized) {
      throw new Error(
        raw.kind === 'intelligent-ui'
          ? 'Invalid "intelligent-ui" widget: requires a valid `ui` Hi0UiDocument object (e.g. { title, root: { type: "stack", children: [...] } }).'
          : 'Invalid widget kind. Expected one of: "intelligent-ui", "system-stats", "quick-apps", "feed-card", "clock-card", or "custom-html".',
      );
    }
    const nextWidgets = [...this.state.widgets];
    if (existingIdx >= 0) {
      nextWidgets[existingIdx] = normalized;
    } else {
      if (nextWidgets.length >= MAX_WIDGETS) {
        nextWidgets.shift();
      }
      nextWidgets.push(normalized);
    }
    this.state = {
      ...this.state,
      widgets: nextWidgets,
    };
    return this.persistAndNotify();
  }

  removeWidget(widgetId: string): DesktopCustomizationState {
    this.reloadIfPathChanged();
    const cleanId = widgetId.trim().toLowerCase();
    this.state = {
      ...this.state,
      widgets: this.state.widgets.filter((w) => w.id !== cleanId),
    };
    return this.persistAndNotify();
  }

  clearWidgets(): DesktopCustomizationState {
    this.reloadIfPathChanged();
    this.state = {
      ...this.state,
      widgets: [],
    };
    return this.persistAndNotify();
  }

  applyPatch(patch: DesktopCustomizationPatch): DesktopCustomizationState {
    this.reloadIfPathChanged();
    let nextOrb = this.state.orbStyle;
    let nextWidgets = [...this.state.widgets];

    if (patch.orbStyle && typeof patch.orbStyle === 'object') {
      nextOrb = normalizeOrbStyle(patch.orbStyle, nextOrb);
    }
    if (patch.clearWidgets === true) {
      nextWidgets = [];
    }
    if (Array.isArray(patch.widgets)) {
      const rebuilt: DesktopWidgetItem[] = [];
      for (const rawW of patch.widgets.slice(0, MAX_WIDGETS)) {
        if (!rawW || typeof rawW !== 'object') continue;
        const norm = normalizeDesktopWidget(rawW as Partial<DesktopWidgetItem> & Record<string, unknown>);
        if (norm) rebuilt.push(norm);
      }
      nextWidgets = rebuilt;
    }
    if (typeof patch.removeWidgetId === 'string' && patch.removeWidgetId.trim()) {
      const target = patch.removeWidgetId.trim().toLowerCase();
      nextWidgets = nextWidgets.filter((w) => w.id !== target);
    }
    if (patch.upsertWidget && typeof patch.upsertWidget === 'object') {
      const raw = patch.upsertWidget as Partial<DesktopWidgetItem> & Record<string, unknown>;
      const candidateId =
        typeof raw.id === 'string' && raw.id.trim() ? sanitizeWidgetId(raw.id) : undefined;
      const existingIdx = candidateId ? nextWidgets.findIndex((w) => w.id === candidateId) : -1;
      const existing = existingIdx >= 0 ? nextWidgets[existingIdx] : undefined;
      const norm = normalizeDesktopWidget(
        candidateId ? { ...raw, id: candidateId } : raw,
        existing,
      );
      if (norm) {
        if (existingIdx >= 0) {
          nextWidgets[existingIdx] = norm;
        } else {
          if (nextWidgets.length >= MAX_WIDGETS) nextWidgets.shift();
          nextWidgets.push(norm);
        }
      }
    }

    this.state = {
      ...this.state,
      orbStyle: nextOrb,
      widgets: nextWidgets,
    };
    return this.persistAndNotify();
  }
}

export function createDesktopCustomizationTools(
  store: DesktopCustomizationStore,
): FxAgentHostTool<Record<string, unknown>>[] {
  const orbAppearanceTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'orb_appearance',
    description:
      'Inspect or customize your 3D Spirit Orb appearance on the Hi0 desktop (preset material, matte body/accent/eye colors, eye expression, and lower ink-mist softness).',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set'],
          description: 'Use "get" to inspect current Spirit Orb style, or "set" to update it.',
        },
        preset: {
          type: 'string',
          enum: ['ink', 'cloud', 'auto', 'nebula', 'slate', 'cobalt', 'jade', 'amber', 'custom'],
          description:
            'Built-in Spirit Orb preset ("ink" black sphere, "cloud" white sphere, "auto" match light/dark theme, "nebula" 3D orbital nebula-ring sphere, or color variants) or "custom".',
        },
        silhouette: {
          type: 'string',
          enum: ['sphere', 'nebula'],
          description: 'Orb geometry: "sphere" (1:1 crisp-top sumi-ink sphere) or "nebula" (with 3D orbital ring).',
        },
        bodyColor: {
          type: 'string',
          description: 'Optional hex color (#RRGGBB) for the sphere body.',
        },
        accentColor: {
          type: 'string',
          description: 'Optional hex color (#RRGGBB) for subtle rim highlight.',
        },
        eyeColor: {
          type: 'string',
          description: 'Optional hex color (#RRGGBB) for the 3D floating capsule eyes.',
        },
        eyeStyle: {
          type: 'string',
          enum: ['capsule', 'dot', 'oval', 'happy', 'calm', 'spark'],
          description: 'Eye shape (default "capsule").',
        },
        mistSoftness: {
          type: 'number',
          description: 'Lower-edge ink-mist feathering from 0 (crisp sphere) to 1 (soft ink mist).',
        },
        auraIntensity: {
          type: 'number',
          description: 'Subtle internal color wash from 0 to 1.',
        },
      },
      additionalProperties: false,
    },
    idempotent: false,
    writes: true,
    execute: async (rawInput) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      if (input.action === 'get') {
        return JSON.stringify({
          ok: true,
          orbStyle: store.getState().orbStyle,
          presets: ORB_PRESET_DEFINITIONS.map((p) => ({
            preset: p.preset,
            label: p.label,
            description: p.description,
          })),
        });
      }
      const updated = store.updateOrbStyle({
        ...(typeof input.preset === 'string'
          ? { preset: input.preset as AgentOrbPreset }
          : {}),
        ...(typeof input.silhouette === 'string'
          ? { silhouette: input.silhouette as AgentOrbSilhouette }
          : {}),
        ...(typeof input.bodyColor === 'string' ? { bodyColor: input.bodyColor } : {}),
        ...(typeof input.accentColor === 'string' ? { accentColor: input.accentColor } : {}),
        ...(typeof input.eyeColor === 'string' ? { eyeColor: input.eyeColor } : {}),
        ...(typeof input.eyeStyle === 'string'
          ? { eyeStyle: input.eyeStyle as AgentOrbEyeStyle }
          : {}),
        ...(typeof input.mistSoftness === 'number' ? { mistSoftness: input.mistSoftness } : {}),
        ...(typeof input.auraIntensity === 'number' ? { auraIntensity: input.auraIntensity } : {}),
      });
      return JSON.stringify({
        ok: true,
        orbStyle: updated.orbStyle,
      });
    },
  };

  const desktopCustomizeTool: FxAgentHostTool<Record<string, unknown>> = {
    name: 'desktop_customize',
    description:
      'Inspect, grow, update, or clear Linux-ricing-style desktop widgets on the Hi0 wallpaper layer (positioned above the wallpaper and below Wayland app windows). Use when the user asks to customize/rice the desktop or when planting persistent live cards (system telemetry, quick app launchers, briefing feeds, clocks, or custom HTML/CSS widgets) for ongoing tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'upsert_widget', 'remove_widget', 'clear_widgets'],
          description: 'Action to perform on the wallpaper-level Desktop Widget Layer.',
        },
        id: {
          type: 'string',
          description: 'Stable slug ID for the widget (e.g. "sys-stats", "quick-dock", "hn-radar").',
        },
        kind: {
          type: 'string',
          enum: [
            'intelligent-ui',
            'system-stats',
            'quick-apps',
            'feed-card',
            'clock-card',
            'custom-html',
          ],
          description:
            'Widget kind: "intelligent-ui" (native interactive Hi0 component tree with metrics, SVG charts, sliders, toggles, checklists, and host action buttons — preferred!), "system-stats" (live OS/VM/window telemetry), "quick-apps" (vertical launcher), "feed-card" (digest list), "clock-card" (date/time status card), or "custom-html" (scriptless static HTML+CSS card).',
        },
        slot: {
          type: 'string',
          enum: [
            'top-left',
            'middle-left',
            'bottom-left',
            'top-right',
            'middle-right',
            'bottom-right',
          ],
          description: 'Desktop wallpaper anchor slot.',
        },
        tone: {
          type: 'string',
          enum: ['auto', 'dark', 'light'],
          description: 'Surface tone ("dark" for obsidian Umbriel/Arch Linux ricing, "light" for Cloud porcelain, "auto" to follow system theme).',
        },
        title: {
          type: 'string',
          description: 'Optional widget header title.',
        },
        subtitle: {
          type: 'string',
          description: 'Optional secondary caption.',
        },
        badge: {
          type: 'string',
          description: 'Optional short status badge (e.g. "LIVE", "TOP 5").',
        },
        apps: {
          type: 'array',
          items: { type: 'string' },
          description:
            'For "quick-apps": app/action IDs such as ["chromium", "foot", "outputs", "wallpapers", "settings"].',
        },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              meta: { type: 'string' },
              url: { type: 'string' },
              highlight: { type: 'boolean' },
            },
            required: ['label'],
          },
          description: 'For "feed-card": structured list items with optional meta and clickable URL.',
        },
        html: {
          type: 'string',
          description:
            'For "custom-html": self-contained HTML + <style> markup rendered inside a scriptless sandboxed desktop card.',
        },
        ui: {
          type: 'object',
          description:
            'For "intelligent-ui": declarative Hi0UiDocument { id?, title?, subtitle?, badge?, initialState?, root: Hi0UiNode } using layout (card/stack/row/grid/tabs/divider), data (metric/sparkline/bar-chart/progress/key-value/table/badge/text/code), and stateful controls (slider/toggle/segmented/select/checklist/action-button).',
        },
        width: {
          type: 'number',
          description: 'Optional card width in px (160..420).',
        },
        height: {
          type: 'number',
          description: 'Optional card height in px for "custom-html" (64..460).',
        },
        widget: {
          type: 'object',
          description: 'Optional nested widget object (equivalent to passing widget fields at top level).',
        },
      },
      required: ['action'],
      additionalProperties: true,
    },
    idempotent: false,
    writes: true,
    execute: async (rawInput) => {
      const input =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
      const action = typeof input.action === 'string' ? input.action.trim() : 'list';

      if (action === 'list') {
        const snap = store.getState();
        return JSON.stringify({
          ok: true,
          widgetCount: snap.widgets.length,
          widgets: snap.widgets,
        });
      }

      if (action === 'clear_widgets') {
        const snap = store.clearWidgets();
        return JSON.stringify({
          ok: true,
          cleared: true,
          widgetCount: snap.widgets.length,
        });
      }

      if (action === 'remove_widget') {
        const nested =
          input.widget && typeof input.widget === 'object'
            ? (input.widget as Record<string, unknown>)
            : null;
        const targetId =
          typeof input.id === 'string'
            ? input.id
            : typeof nested?.id === 'string'
              ? nested.id
              : '';
        if (!targetId.trim()) {
          return {
            type: 'libfx.tool-result',
            text: '[INVALID_INPUT] remove_widget requires a non-empty `id`.',
            images: [],
            isError: true,
          };
        }
        const snap = store.removeWidget(targetId);
        return JSON.stringify({
          ok: true,
          removedId: targetId.trim().toLowerCase(),
          widgetCount: snap.widgets.length,
        });
      }

      if (action === 'upsert_widget') {
        const nested =
          input.widget && typeof input.widget === 'object' && !Array.isArray(input.widget)
            ? (input.widget as Record<string, unknown>)
            : {};
        const merged = { ...input, ...nested };
        try {
          const snap = store.upsertWidget(merged);
          return JSON.stringify({
            ok: true,
            widgetCount: snap.widgets.length,
            widgets: snap.widgets,
          });
        } catch (err) {
          return {
            type: 'libfx.tool-result',
            text: `[INVALID_INPUT] ${(err as Error).message}`,
            images: [],
            isError: true,
          };
        }
      }

      return {
        type: 'libfx.tool-result',
        text: `[INVALID_INPUT] Unknown desktop_customize action: ${action}`,
        images: [],
        isError: true,
      };
    },
  };

  return [orbAppearanceTool, desktopCustomizeTool];
}
