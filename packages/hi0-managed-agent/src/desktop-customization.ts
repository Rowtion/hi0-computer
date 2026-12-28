import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { FxAgentHostTool } from 'libfx/node';
import {
  DEFAULT_ORB_STYLE,
  DEFAULT_SHELL_STYLE,
  MAX_CUSTOM_HTML_CHARS,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  normalizeOrbSilhouette,
  sanitizeCustomWidgetHtml,
  sanitizeShellScopedCss,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbSilhouette,
  type AgentOrbSilhouetteInput,
  type AgentOrbStyle,
  type AgentOrbStyleInput,
  type DesktopWidgetFeedEntry,
  type DesktopWidgetItem as ProtocolDesktopWidgetItem,
  type DesktopWidgetKind,
  type DesktopWidgetSlot,
  type DesktopWidgetTone,
  type Hi0ShellEdge,
  type Hi0ShellForm,
  type Hi0ShellLayout,
  type Hi0ShellMarkerStyle,
  type Hi0ShellStyleInput,
  type Hi0ShellStyleSpec,
  type Hi0ShellStyleTokens,
  type NormalizedAgentOrbStyle,
  type OrbPresetDefinition,
} from '@hi0/protocol';
import {
  compileStreamingHi0Ui,
  normalizeHi0UiDocument,
  type Hi0UiDocument,
} from '@hi0/protocol/intelligent-ui';

export {
  DEFAULT_ORB_STYLE,
  DEFAULT_SHELL_STYLE,
  MAX_CUSTOM_HTML_CHARS,
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
  normalizeOrbSilhouette,
  sanitizeCustomWidgetHtml,
  sanitizeShellScopedCss,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbSilhouette,
  type AgentOrbSilhouetteInput,
  type AgentOrbStyle,
  type AgentOrbStyleInput,
  type DesktopWidgetFeedEntry,
  type DesktopWidgetKind,
  type DesktopWidgetSlot,
  type DesktopWidgetTone,
  type Hi0ShellEdge,
  type Hi0ShellForm,
  type Hi0ShellLayout,
  type Hi0ShellMarkerStyle,
  type Hi0ShellStyleInput,
  type Hi0ShellStyleSpec,
  type Hi0ShellStyleTokens,
  type NormalizedAgentOrbStyle,
  type OrbPresetDefinition,
};

export type DesktopWidgetItem = ProtocolDesktopWidgetItem<Hi0UiDocument>;

export interface DesktopCustomizationState {
  version: 1;
  updatedAt: number;
  orbStyle: AgentOrbStyle;
  shellStyle: Hi0ShellStyleSpec;
  widgets: DesktopWidgetItem[];
}

export interface DesktopCustomizationPatch {
  orbStyle?: AgentOrbStyleInput;
  shellStyle?: Hi0ShellStyleInput;
  resetShellStyle?: boolean;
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
  'artifact-card',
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

const VALID_SHELL_FORMS = new Set<Hi0ShellForm>(['material', 'outlined']);
const VALID_SHELL_EDGES = new Set<Hi0ShellEdge>(['left', 'right']);
const VALID_SHELL_LAYOUTS = new Set<Hi0ShellLayout>(['floating', 'docked', 'split']);
const VALID_SHELL_MARKERS = new Set<Hi0ShellMarkerStyle>(['numeral', 'kanji', 'dot']);

function coerceLegacyShellForm(raw: unknown): Hi0ShellForm | null {
  if (typeof raw !== 'string') return null;
  if (VALID_SHELL_FORMS.has(raw as Hi0ShellForm)) return raw as Hi0ShellForm;
  if (raw === 'light' || raw === 'paper') return 'material';
  return null;
}

function coerceLegacyShellLayout(raw: unknown): Hi0ShellLayout | null {
  if (typeof raw !== 'string') return null;
  if (VALID_SHELL_LAYOUTS.has(raw as Hi0ShellLayout)) return raw as Hi0ShellLayout;
  if (raw === 'merged') return 'docked';
  return null;
}

function coerceLegacyShellMarkers(raw: unknown): Hi0ShellMarkerStyle | null {
  if (typeof raw !== 'string') return null;
  if (VALID_SHELL_MARKERS.has(raw as Hi0ShellMarkerStyle)) return raw as Hi0ShellMarkerStyle;
  if (raw === 'stroke') return 'dot';
  return null;
}

export function normalizeShellStyle(
  patch?: Hi0ShellStyleInput | null,
  previous: Hi0ShellStyleSpec = DEFAULT_SHELL_STYLE,
): Hi0ShellStyleSpec {
  if (!patch || typeof patch !== 'object') {
    return {
      ...previous,
      ...(previous.tokens ? { tokens: { ...previous.tokens } } : {}),
    };
  }
  const form: Hi0ShellForm = coerceLegacyShellForm(patch.form) ?? previous.form;
  const edge: Hi0ShellEdge =
    typeof patch.edge === 'string' && VALID_SHELL_EDGES.has(patch.edge as Hi0ShellEdge)
      ? (patch.edge as Hi0ShellEdge)
      : previous.edge;
  const layout: Hi0ShellLayout = coerceLegacyShellLayout(patch.layout) ?? previous.layout;
  const markers: Hi0ShellMarkerStyle = coerceLegacyShellMarkers(patch.markers) ?? previous.markers;
  const railWidthPx =
    typeof patch.railWidthPx === 'number' && Number.isFinite(patch.railWidthPx)
      ? Math.round(Math.max(48, Math.min(72, patch.railWidthPx)))
      : previous.railWidthPx;

  let nextTokens: Hi0ShellStyleTokens | undefined = previous.tokens
    ? { ...previous.tokens }
    : undefined;
  if (patch.tokens === null) {
    nextTokens = undefined;
  } else if (patch.tokens && typeof patch.tokens === 'object') {
    const merged: Hi0ShellStyleTokens = { ...(nextTokens ?? {}) };
    const t = patch.tokens;
    const plate = normalizeHexColor(t.plate);
    if (plate) merged.plate = plate;
    const plateHover = normalizeHexColor(t.plateHover);
    if (plateHover) merged.plateHover = plateHover;
    const ink = normalizeHexColor(t.ink);
    if (ink) merged.ink = ink;
    const muted = normalizeHexColor(t.muted);
    if (muted) merged.muted = muted;
    const border = normalizeHexColor(t.border);
    if (border) merged.border = border;
    const rim = normalizeHexColor(t.rim);
    if (rim) merged.rim = rim;
    const cord = normalizeHexColor(t.cord);
    if (cord) merged.cord = cord;
    const accent = normalizeHexColor(t.accent);
    if (accent) merged.accent = accent;
    nextTokens = Object.keys(merged).length > 0 ? merged : undefined;
  }

  let nextScopedCss: string | undefined = previous.scopedCss;
  if (patch.scopedCss === '') {
    nextScopedCss = undefined;
  } else if (typeof patch.scopedCss === 'string') {
    const clean = sanitizeShellScopedCss(patch.scopedCss);
    nextScopedCss = clean || undefined;
  }

  return {
    form,
    edge,
    layout,
    markers,
    railWidthPx,
    ...(nextTokens ? { tokens: nextTokens } : {}),
    ...(nextScopedCss ? { scopedCss: nextScopedCss } : {}),
  };
}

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
  patch?: AgentOrbStyleInput | null,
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

  const normalizedSilhouette = normalizeOrbSilhouette(patch.silhouette);
  const silhouette: AgentOrbSilhouette =
    normalizedSilhouette ??
    (presetDef
      ? presetDef.silhouette
      : base.silhouette === 'nebula'
        ? 'nebula'
        : 'sphere');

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

  const maxWidth = rawKind === 'artifact-card' ? 520 : 420;
  const maxHeight = rawKind === 'artifact-card' ? 640 : 460;
  const width =
    typeof raw.width === 'number' && Number.isFinite(raw.width)
      ? Math.round(Math.max(160, Math.min(maxWidth, raw.width)))
      : existing?.width;
  const height =
    typeof raw.height === 'number' && Number.isFinite(raw.height)
      ? Math.round(Math.max(64, Math.min(maxHeight, raw.height)))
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

  const rawArtifactId =
    typeof raw.artifactId === 'string'
      ? raw.artifactId.trim()
      : existing?.artifactId;
  const artifactId =
    rawArtifactId && /^[a-z0-9_-]{4,64}$/i.test(rawArtifactId) ? rawArtifactId : undefined;
  if (rawKind === 'artifact-card' && !artifactId) {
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
    ...(artifactId ? { artifactId } : {}),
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
      shellStyle: { ...DEFAULT_SHELL_STYLE },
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
      const shellStyle = normalizeShellStyle(parsed.shellStyle, DEFAULT_SHELL_STYLE);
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
        shellStyle,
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
      shellStyle: {
        ...this.state.shellStyle,
        ...(this.state.shellStyle.tokens ? { tokens: { ...this.state.shellStyle.tokens } } : {}),
      },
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

  updateShellStyle(patch: Hi0ShellStyleInput): DesktopCustomizationState {
    this.reloadIfPathChanged();
    this.state = {
      ...this.state,
      shellStyle: normalizeShellStyle(patch, this.state.shellStyle),
    };
    return this.persistAndNotify();
  }

  resetShellStyle(): DesktopCustomizationState {
    this.reloadIfPathChanged();
    this.state = {
      ...this.state,
      shellStyle: { ...DEFAULT_SHELL_STYLE },
    };
    return this.persistAndNotify();
  }

  updateOrbStyle(patch: AgentOrbStyleInput): DesktopCustomizationState {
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
    let nextShell = this.state.shellStyle;
    let nextWidgets = [...this.state.widgets];

    if (patch.orbStyle && typeof patch.orbStyle === 'object') {
      nextOrb = normalizeOrbStyle(patch.orbStyle, nextOrb);
    }
    if (patch.resetShellStyle === true) {
      nextShell = { ...DEFAULT_SHELL_STYLE };
    } else if (patch.shellStyle && typeof patch.shellStyle === 'object') {
      nextShell = normalizeShellStyle(patch.shellStyle, nextShell);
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
      shellStyle: nextShell,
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
          enum: [
            'list',
            'upsert_widget',
            'remove_widget',
            'clear_widgets',
            'set_shell_style',
            'reset_shell_style',
          ],
          description:
            'Action to perform on the Desktop Widget Layer or Hi0 Material Design 3 Navigation Rail (`set_shell_style` / `reset_shell_style` customizes form material|outlined, edge left|right, layout floating|docked|split, markers numeral|kanji|dot, tokens, and scopedCss).',
        },
        shellStyle: {
          type: 'object',
          description:
            'For `set_shell_style`: { form?: "material"|"outlined", edge?: "left"|"right", layout?: "floating"|"docked"|"split", markers?: "numeral"|"kanji"|"dot", railWidthPx?: number, tokens?: { plate?, plateHover?, ink?, muted?, border?, rim?, accent? }, scopedCss?: string }.',
        },
        id: {
          type: 'string',
          description: 'Stable slug ID for the widget (e.g. "sys-stats", "quick-dock", "hn-radar").',
        },
        kind: {
          type: 'string',
          enum: [
            'intelligent-ui',
            'artifact-card',
            'system-stats',
            'quick-apps',
            'feed-card',
            'clock-card',
            'custom-html',
          ],
          description:
            'Widget kind: "artifact-card" (live sandboxed interactive Artifact pinned directly on the desktop via `artifactId`), "intelligent-ui" (native interactive Hi0 component tree), "system-stats" (live OS/VM/window telemetry), "quick-apps" (vertical launcher), "feed-card" (digest list), "clock-card" (date/time status card), or "custom-html" (scriptless static HTML+CSS card).',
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
        artifactId: {
          type: 'string',
          description:
            'For "artifact-card": published Hi0 Artifact ID to pin directly onto the desktop wallpaper layer as a live interactive card.',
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
          shellStyle: snap.shellStyle,
          widgetCount: snap.widgets.length,
          widgets: snap.widgets,
        });
      }

      if (action === 'set_shell_style') {
        const nested =
          input.shellStyle && typeof input.shellStyle === 'object' && !Array.isArray(input.shellStyle)
            ? (input.shellStyle as Hi0ShellStyleInput)
            : (input as unknown as Hi0ShellStyleInput);
        const snap = store.updateShellStyle(nested);
        return JSON.stringify({
          ok: true,
          shellStyle: snap.shellStyle,
        });
      }

      if (action === 'reset_shell_style') {
        const snap = store.resetShellStyle();
        return JSON.stringify({
          ok: true,
          reset: true,
          shellStyle: snap.shellStyle,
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
