import { isSettingsRouteId, type SettingsOpenTarget } from '@hi0/protocol';
import {
  normalizeHexColor,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbSilhouette,
} from './desktop-customization.js';
import {
  normalizeSubtitleStylePatch,
  type LiveSubtitleStylePatch,
} from './subtitle-style.js';

export type Hi0LiveVoiceId =
  | 'Zephyr'
  | 'Aoede'
  | 'Kore'
  | 'Leda'
  | 'Puck'
  | 'Charon'
  | 'Fenrir'
  | 'Orus';

export interface Hi0LiveVoiceDescriptor {
  id: Hi0LiveVoiceId;
  gender: 'female' | 'male';
  tone: 'natural' | 'warm' | 'bright' | 'gentle' | 'lively' | 'calm' | 'deep' | 'crisp';
  labelEn: string;
  labelZh: string;
}

export const DEFAULT_HI0_LIVE_VOICE: Hi0LiveVoiceId = 'Aoede';

export const HI0_LIVE_VOICE_CATALOG: readonly Hi0LiveVoiceDescriptor[] = [
  {
    id: 'Zephyr',
    gender: 'female',
    tone: 'natural',
    labelEn: 'Zephyr · Clear & Natural',
    labelZh: 'Zephyr · 清澈自然',
  },
  {
    id: 'Aoede',
    gender: 'female',
    tone: 'warm',
    labelEn: 'Aoede · Warm & Gentle',
    labelZh: 'Aoede · 温润柔和',
  },
  {
    id: 'Kore',
    gender: 'female',
    tone: 'bright',
    labelEn: 'Kore · Bright & Crisp',
    labelZh: 'Kore · 明亮清脆',
  },
  {
    id: 'Leda',
    gender: 'female',
    tone: 'gentle',
    labelEn: 'Leda · Soft & Calm',
    labelZh: 'Leda · 轻柔亲切',
  },
  {
    id: 'Puck',
    gender: 'male',
    tone: 'lively',
    labelEn: 'Puck · Lively & Friendly',
    labelZh: 'Puck · 活力自然',
  },
  {
    id: 'Charon',
    gender: 'male',
    tone: 'calm',
    labelEn: 'Charon · Steady & Composed',
    labelZh: 'Charon · 沉稳磁性',
  },
  {
    id: 'Orus',
    gender: 'male',
    tone: 'crisp',
    labelEn: 'Orus · Clean & Direct',
    labelZh: 'Orus · 干练清晰',
  },
  {
    id: 'Fenrir',
    gender: 'male',
    tone: 'deep',
    labelEn: 'Fenrir · Deep & Resonant',
    labelZh: 'Fenrir · 浑厚低沉',
  },
] as const;

/**
 * High-contrast generic rotation order: alternates female & male personas from default `Aoede`
 * (`Aoede` -> `Charon` -> `Kore` -> `Puck` -> `Leda` -> `Fenrir` -> `Orus` -> `Zephyr`)
 * so generic "change your voice / 换个音色" commands produce an unmistakable audible change.
 */
const GENERIC_VOICE_ROTATION: readonly Hi0LiveVoiceId[] = [
  'Zephyr',
  'Aoede',
  'Charon',
  'Kore',
  'Puck',
  'Leda',
  'Fenrir',
  'Orus',
];

const VOICE_BY_LOWER = new Map<string, Hi0LiveVoiceId>(
  HI0_LIVE_VOICE_CATALOG.map((v) => [v.id.toLowerCase(), v.id]),
);

export function normalizeExactHi0VoiceId(raw: unknown): Hi0LiveVoiceId | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  return VOICE_BY_LOWER.get(clean) ?? null;
}

function pickRotatingVoice(
  candidates: readonly Hi0LiveVoiceId[],
  currentVoice?: string | null,
): Hi0LiveVoiceId {
  const exactCurrent = normalizeExactHi0VoiceId(currentVoice);
  if (!exactCurrent) {
    return candidates[0] ?? DEFAULT_HI0_LIVE_VOICE;
  }
  const idx = candidates.indexOf(exactCurrent);
  if (idx === -1) {
    return candidates[0] ?? DEFAULT_HI0_LIVE_VOICE;
  }
  return candidates[(idx + 1) % candidates.length] ?? DEFAULT_HI0_LIVE_VOICE;
}

/**
 * Resolves either an exact Gemini Live voice name (`"Aoede"`, `"Puck"`, ...) OR a natural
 * bilingual voice preference (`"next"`, `"换个声音"`, `"女声"`, `"男声"`, `"温柔"`, `"沉稳"`, `"活力"`),
 * rotating to a distinct voice whenever the requested category already matches `currentVoice`.
 */
export function resolveHi0VoiceSelection(
  rawRequest: unknown,
  currentVoice?: string | null,
): Hi0LiveVoiceId | null {
  if (typeof rawRequest !== 'string') return null;
  const clean = rawRequest.trim();
  if (!clean) return null;

  const exact = normalizeExactHi0VoiceId(clean);
  if (exact) return exact;

  const lower = clean.toLowerCase();

  // Check if any catalog ID appears inside a phrase like "switch to Aoede voice" / "换成 Puck"
  for (const entry of HI0_LIVE_VOICE_CATALOG) {
    const idLow = entry.id.toLowerCase();
    if (new RegExp(`\\b${idLow}\\b`, 'i').test(lower)) {
      return entry.id;
    }
  }

  if (/warm|gentle|soft|soothing|温柔|柔和|温润|亲切|甜|软/.test(lower)) {
    return pickRotatingVoice(['Aoede', 'Leda', 'Zephyr'], currentVoice);
  }
  if (/deep|resonant|low|baritone|低沉|浑厚/.test(lower)) {
    return pickRotatingVoice(['Fenrir', 'Charon'], currentVoice);
  }
  if (/calm|steady|composed|magnetic|沉稳|磁性|成熟|稳重/.test(lower)) {
    return pickRotatingVoice(['Charon', 'Orus', 'Aoede'], currentVoice);
  }
  if (/bright|energetic|lively|upbeat|crisp|活力|清脆|明亮|年轻|元气|干练/.test(lower)) {
    if (/male|man|boy|男/.test(lower)) {
      return pickRotatingVoice(['Puck', 'Orus'], currentVoice);
    }
    if (/female|woman|girl|女/.test(lower)) {
      return pickRotatingVoice(['Kore', 'Zephyr'], currentVoice);
    }
    return pickRotatingVoice(['Puck', 'Kore', 'Orus', 'Zephyr'], currentVoice);
  }
  if (/\bmale\b|\bman\b|\bboy\b|男声|男生|男性|男音/.test(lower)) {
    return pickRotatingVoice(['Puck', 'Charon', 'Orus', 'Fenrir'], currentVoice);
  }
  if (/\bfemale\b|\bwoman\b|\bgirl\b|女声|女生|女性|女音/.test(lower)) {
    return pickRotatingVoice(['Aoede', 'Kore', 'Leda', 'Zephyr'], currentVoice);
  }
  if (
    /next|different|another|switch|change|rotate|random|default|reset|换|切换|改|变|别的|其他|另一个|正常|自然|标准|默认/.test(
      lower,
    )
  ) {
    if (/default|reset|默认/.test(lower) && normalizeExactHi0VoiceId(currentVoice) !== DEFAULT_HI0_LIVE_VOICE) {
      return DEFAULT_HI0_LIVE_VOICE;
    }
    return pickRotatingVoice(GENERIC_VOICE_ROTATION, currentVoice);
  }

  return null;
}

export type Hi0SettingsRouteTarget = SettingsOpenTarget;

export type Hi0OrbDefaultInteraction = 'voice' | 'text';

export interface Hi0SystemControlPatch {
  inspect?: boolean;
  voice?: Hi0LiveVoiceId;
  voiceModel?: 'gemini-live-1' | 'gemini-live-duplex-1';
  orbDefaultInteraction?: Hi0OrbDefaultInteraction;
  subtitles?: LiveSubtitleStylePatch;
  theme?: 'light' | 'dark' | 'system';
  wallpaper?: string;
  wallpaperPath?: string;
  language?: 'zh-Hans' | 'en';
  networkMode?: 'all' | 'allowlist' | 'none';
  allowedDomains?: string[];
  orbPreset?: AgentOrbPreset;
  orbBodyColor?: string;
  orbAccentColor?: string;
  orbEyeColor?: string;
  orbSilhouette?: AgentOrbSilhouette;
  orbEyeStyle?: AgentOrbEyeStyle;
  shellForm?: 'material' | 'outlined';
  shellEdge?: 'left' | 'right';
  shellLayout?: 'floating' | 'docked' | 'split';
  shellMarkers?: 'numeral' | 'kanji' | 'dot';
  shellReset?: boolean;
  openSettings?: Hi0SettingsRouteTarget;
}

const WALLPAPER_ALIAS_MAP: ReadonlyArray<{ pattern: RegExp; id: string }> = [
  { pattern: /^solid-dark$|pure[-_\s]?dark|纯黑|纯暗|暗色纯色/i, id: 'solid-dark' },
  { pattern: /^solid-light$|pure[-_\s]?light|纯白|纯亮|浅色纯色/i, id: 'solid-light' },
  {
    pattern:
      /^random$|^next$|^scenic$|^photo$|^landscape$|shuffle|change|switch|photography|alpine|mountain|mist|abyss|ocean|sea|amber|dusk|sunset|forest|pine|glacier|paper|morning|风景|实景|摄影|自然风景|随机|换一张|换壁纸|下一张|换个背景|云海|远山|山脉|雪山|深海|海洋|森林|日落/i,
    id: 'random',
  },
];

const ORB_PRESET_ALIAS_MAP: ReadonlyArray<{ pattern: RegExp; preset: AgentOrbPreset }> = [
  { pattern: /^ink$|sumi|black|墨黑|水墨|纯黑|黑色/i, preset: 'ink' },
  { pattern: /^cloud$|white|porcelain|snow|云白|瓷白|纯白|白色|雪白/i, preset: 'cloud' },
  { pattern: /^auto$|match|system|自动|随主题|跟随/i, preset: 'auto' },
  { pattern: /^nebula$|ring|galaxy|星环|星云|光环/i, preset: 'nebula' },
  { pattern: /^slate$|charcoal|gray|grey|岩灰|灰石|灰色/i, preset: 'slate' },
  { pattern: /^cobalt$|blue|indigo|navy|钴蓝|深蓝|蓝色/i, preset: 'cobalt' },
  { pattern: /^jade$|celadon|green|mint|青玉|青瓷|玉色|绿色|翠绿/i, preset: 'jade' },
  { pattern: /^amber$|gold|ivory|yellow|琥珀|暖金|金色|黄色/i, preset: 'amber' },
  { pattern: /^custom$/i, preset: 'custom' },
];

const NAMED_ORB_COLORS: ReadonlyArray<{ pattern: RegExp; hex: string }> = [
  { pattern: /^white$|pure[-_\s]?white|纯白|白色|雪白|乳白/i, hex: '#ffffff' },
  { pattern: /^black$|pure[-_\s]?black|纯黑|黑色|墨黑/i, hex: '#07080d' },
  { pattern: /^pink$|rose|sakura|粉色|粉红|樱花粉|浅粉/i, hex: '#f8b4d9' },
  { pattern: /^red$|crimson|scarlet|红色|大红|深红|绯红/i, hex: '#dc2626' },
  { pattern: /^orange$|coral|tangerine|橙色|橘色|珊瑚橙/i, hex: '#f97316' },
  { pattern: /^yellow$|lemon|sun|黄色|明黄|鹅黄/i, hex: '#facc15' },
  { pattern: /^gold$|amber|金色|琥珀/i, hex: '#f59e0b' },
  { pattern: /^green$|emerald|mint|绿色|翠绿|薄荷绿/i, hex: '#22c55e' },
  { pattern: /^cyan$|teal|aqua|青色|天青|水蓝/i, hex: '#06b6d4' },
  { pattern: /^blue$|sky|azure|蓝色|天蓝|浅蓝/i, hex: '#3b82f6' },
  { pattern: /^purple$|violet|lavender|紫色|淡紫|薰衣草/i, hex: '#8b5cf6' },
  { pattern: /^gray$|grey$|silver|灰色|银灰|银色/i, hex: '#94a3b8' },
];

function normalizeOrbColorChoice(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const directHex = normalizeHexColor(trimmed);
  if (directHex) return directHex;
  for (const item of NAMED_ORB_COLORS) {
    if (item.pattern.test(trimmed)) return item.hex;
  }
  return undefined;
}

function autoContrastingOrbEyeColor(bodyHex: string): string {
  const clean = bodyHex.replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(clean)) return '#ffffff';
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma >= 0.52 ? '#0d1017' : '#ffffff';
}

const VALID_ORB_EYES = new Set<AgentOrbEyeStyle>([
  'capsule',
  'dot',
  'oval',
  'happy',
  'calm',
  'spark',
]);

function normalizeThemeChoice(raw: unknown): 'light' | 'dark' | 'system' | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^dark$|night|暗|深色|夜间|黑夜/.test(clean)) return 'dark';
  if (/^light$|day|亮|浅色|日间|白天|明亮/.test(clean)) return 'light';
  if (/^system$|^auto$|跟随系统|自动/.test(clean)) return 'system';
  return undefined;
}

function normalizeWallpaperChoice(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  for (const item of WALLPAPER_ALIAS_MAP) {
    if (item.pattern.test(clean)) return item.id;
  }
  return undefined;
}

function normalizeLanguageChoice(raw: unknown): 'zh-Hans' | 'en' | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^zh|chinese|mandarin|中文|汉语|简体/.test(clean)) return 'zh-Hans';
  if (/^en|english|英文|英语/.test(clean)) return 'en';
  return undefined;
}

function normalizeOrbPresetChoice(raw: unknown): AgentOrbPreset | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  for (const item of ORB_PRESET_ALIAS_MAP) {
    if (item.pattern.test(clean)) return item.preset;
  }
  return undefined;
}

function normalizeNetworkModeChoice(raw: unknown): 'all' | 'allowlist' | 'none' | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^all$|^open$|^standard$|自由联网|全部允许/.test(clean)) return 'all';
  if (/^allowlist$|^whitelist$|白名单/.test(clean)) return 'allowlist';
  if (/^none$|^offline$|完全离线|离线/.test(clean)) return 'none';
  return undefined;
}

function normalizeWallpaperFilePathChoice(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  if (
    /\.(?:png|jpe?g|webp|avif|heic|gif)$/i.test(clean) ||
    clean.startsWith('/workspace/') ||
    clean.startsWith('out/') ||
    clean.startsWith('input/')
  ) {
    return clean;
  }
  return undefined;
}

function normalizeOrbDefaultInteractionChoice(raw: unknown): Hi0OrbDefaultInteraction | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^text$|^typing$|^type$|^keyboard$|^input$|^chat$|打字|文字|文本|键盘|输入框|静音/.test(clean)) {
    return 'text';
  }
  if (/^voice$|^audio$|^mic$|^speech$|^speak$|语音|说话|开麦|麦克风/.test(clean)) {
    return 'voice';
  }
  return undefined;
}

function normalizeSettingsRouteChoice(raw: unknown): Hi0SettingsRouteTarget | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^close$|关闭/.test(clean)) return 'close';
  if (isSettingsRouteId(clean)) return clean;
  if (/^appearance$|wallpaper|theme|外观|壁纸|主题/.test(clean)) return 'appearance';
  if (/^voice$|orb|subtitle|语音|灵球|字幕/.test(clean)) return 'voice';
  if (/^agent$|model|provider|模型|服务商/.test(clean)) return 'agent';
  if (/^connectors$|slack|telegram|github|连接器/.test(clean)) return 'connectors';
  if (/^mcp$/.test(clean)) return 'mcp';
  if (/^network$|firewall|egress|allowlist|网络|防火墙/.test(clean)) return 'network';
  if (/^about$|关于/.test(clean)) return 'general/about';
  if (/^diagnostics$|doctor|logs|诊断|日志/.test(clean)) return 'general/diagnostics';
  if (/^licenses$|开源许可|许可/.test(clean)) return 'general/licenses';
  if (/^maintenance$|reset|维护|重置/.test(clean)) return 'general/maintenance';
  if (/^general$|^open$|^true$|通用|设置/.test(clean)) return 'general';
  return undefined;
}

export function normalizeHi0SystemControlPatch(
  rawInput: unknown,
  currentVoice?: string | null,
): Hi0SystemControlPatch | null {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return null;
  }
  const args = rawInput as Record<string, unknown>;
  const patch: Hi0SystemControlPatch = {};
  let hasField = false;

  if (
    args.inspect === true ||
    args.action === 'get' ||
    args.action === 'status' ||
    args.action === 'inspect'
  ) {
    patch.inspect = true;
    hasField = true;
  }

  const resolvedVoice = resolveHi0VoiceSelection(
    args.voice ?? args.voiceName ?? args.speaker,
    currentVoice,
  );
  if (resolvedVoice) {
    patch.voice = resolvedVoice;
    hasField = true;
  }

  const rawModel = typeof args.voiceModel === 'string' ? args.voiceModel.trim().toLowerCase() : '';
  if (rawModel === 'gemini-live-duplex-1' || rawModel === 'duplex') {
    patch.voiceModel = 'gemini-live-duplex-1';
    hasField = true;
  } else if (
    rawModel === 'gemini-live-1' ||
    rawModel === 'live' ||
    rawModel === 'standard' ||
    rawModel === 'default'
  ) {
    patch.voiceModel = 'gemini-live-1';
    hasField = true;
  }

  const orbDefaultInteraction = normalizeOrbDefaultInteractionChoice(
    args.orbDefaultInteraction ?? args.defaultInteraction ?? args.interactionMode,
  );
  if (orbDefaultInteraction) {
    patch.orbDefaultInteraction = orbDefaultInteraction;
    hasField = true;
  }

  // Subtitles: support either nested `subtitles: { ... }` OR top-level `subtitle*` / subtitle keys
  const nestedSubPatch =
    args.subtitles && typeof args.subtitles === 'object' && !Array.isArray(args.subtitles)
      ? normalizeSubtitleStylePatch(args.subtitles)
      : null;
  const flatSubCandidate: Record<string, unknown> = {};
  if (args.subtitleSize !== undefined) flatSubCandidate.size = args.subtitleSize;
  if (args.subtitleAction !== undefined) flatSubCandidate.sizeAction = args.subtitleAction;
  if (args.sizeAction !== undefined) flatSubCandidate.sizeAction = args.sizeAction;
  if (args.fontSize !== undefined) flatSubCandidate.fontSize = args.fontSize;
  if (args.fontSizePx !== undefined) flatSubCandidate.fontSizePx = args.fontSizePx;
  if (args.subtitleScale !== undefined) flatSubCandidate.scale = args.subtitleScale;
  if (args.scale !== undefined) flatSubCandidate.scale = args.scale;
  if (args.subtitleColor !== undefined) flatSubCandidate.color = args.subtitleColor;
  if (args.subtitlePlacement !== undefined) flatSubCandidate.placement = args.subtitlePlacement;
  if (args.subtitlesVisible !== undefined) flatSubCandidate.visible = args.subtitlesVisible;
  if (args.subtitleReset === true) flatSubCandidate.reset = true;
  const flatSubPatch =
    Object.keys(flatSubCandidate).length > 0
      ? normalizeSubtitleStylePatch(flatSubCandidate)
      : null;
  if (nestedSubPatch || flatSubPatch) {
    patch.subtitles = { ...(nestedSubPatch ?? {}), ...(flatSubPatch ?? {}) };
    hasField = true;
  }

  const theme = normalizeThemeChoice(args.theme ?? args.colorScheme);
  if (theme) {
    patch.theme = theme;
    hasField = true;
  }

  const wallpaperFile =
    normalizeWallpaperFilePathChoice(args.wallpaperPath) ??
    normalizeWallpaperFilePathChoice(args.wallpaper);
  if (wallpaperFile) {
    patch.wallpaperPath = wallpaperFile;
    hasField = true;
  } else {
    const wallpaper = normalizeWallpaperChoice(args.wallpaper);
    if (wallpaper) {
      patch.wallpaper = wallpaper;
      hasField = true;
    }
  }

  const networkMode = normalizeNetworkModeChoice(args.networkMode ?? args.egressMode);
  if (networkMode) {
    patch.networkMode = networkMode;
    hasField = true;
  }
  if (Array.isArray(args.allowedDomains)) {
    const domains = args.allowedDomains
      .filter((d): d is string => typeof d === 'string')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    patch.allowedDomains = Array.from(new Set(domains));
    hasField = true;
  } else if (typeof args.allowedDomains === 'string' && args.allowedDomains.trim()) {
    const domains = args.allowedDomains
      .split(/[\s,;]+/)
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    patch.allowedDomains = Array.from(new Set(domains));
    hasField = true;
  }

  const language = normalizeLanguageChoice(args.language ?? args.locale);
  if (language) {
    patch.language = language;
    hasField = true;
  }

  const orbPreset = normalizeOrbPresetChoice(args.orbPreset ?? args.orb);
  if (orbPreset) {
    patch.orbPreset = orbPreset;
    hasField = true;
  }

  const orbBodyColor = normalizeOrbColorChoice(args.orbBodyColor ?? args.orbColor);
  if (orbBodyColor) {
    patch.orbBodyColor = orbBodyColor;
    if (!patch.orbPreset) {
      patch.orbPreset = orbBodyColor === '#ffffff' ? 'cloud' : orbBodyColor === '#07080d' ? 'ink' : 'custom';
    }
    hasField = true;
  }

  const orbAccentColor = normalizeOrbColorChoice(args.orbAccentColor);
  if (orbAccentColor) {
    patch.orbAccentColor = orbAccentColor;
    hasField = true;
  }

  const orbEyeColor = normalizeOrbColorChoice(args.orbEyeColor);
  if (orbEyeColor) {
    patch.orbEyeColor = orbEyeColor;
    hasField = true;
  } else if (patch.orbBodyColor) {
    patch.orbEyeColor = autoContrastingOrbEyeColor(patch.orbBodyColor);
  }

  const rawOrbSilhouette =
    typeof args.orbSilhouette === 'string' ? args.orbSilhouette.trim().toLowerCase() : '';
  if (rawOrbSilhouette === 'sphere' || rawOrbSilhouette === 'nebula') {
    patch.orbSilhouette = rawOrbSilhouette;
    hasField = true;
  }

  if (
    typeof args.orbEyeStyle === 'string' &&
    VALID_ORB_EYES.has(args.orbEyeStyle.trim().toLowerCase() as AgentOrbEyeStyle)
  ) {
    patch.orbEyeStyle = args.orbEyeStyle.trim().toLowerCase() as AgentOrbEyeStyle;
    hasField = true;
  }

  const rawShellForm =
    typeof (args.shellForm ?? args.railForm ?? args.barForm) === 'string'
      ? String(args.shellForm ?? args.railForm ?? args.barForm)
          .trim()
          .toLowerCase()
      : '';
  if (rawShellForm) {
    if (/outlined|outline|border|描边|线框|扁平/.test(rawShellForm)) {
      patch.shellForm = 'outlined';
      hasField = true;
    } else if (/material|m3|tonal|surface|默认|质感|标准/.test(rawShellForm)) {
      patch.shellForm = 'material';
      hasField = true;
    }
  }

  const rawShellEdge =
    typeof (args.shellEdge ?? args.railEdge ?? args.barEdge) === 'string'
      ? String(args.shellEdge ?? args.railEdge ?? args.barEdge)
          .trim()
          .toLowerCase()
      : '';
  if (rawShellEdge) {
    if (/right|右/.test(rawShellEdge)) {
      patch.shellEdge = 'right';
      hasField = true;
    } else if (/left|左/.test(rawShellEdge)) {
      patch.shellEdge = 'left';
      hasField = true;
    }
  }

  const rawShellLayout =
    typeof (args.shellLayout ?? args.railLayout ?? args.barLayout) === 'string'
      ? String(args.shellLayout ?? args.railLayout ?? args.barLayout)
          .trim()
          .toLowerCase()
      : '';
  if (rawShellLayout) {
    if (/docked|dock|merged|merge|贴边|通栏|一体|合并|整条/.test(rawShellLayout)) {
      patch.shellLayout = 'docked';
      hasField = true;
    } else if (/floating|float|胶囊|悬浮/.test(rawShellLayout)) {
      patch.shellLayout = 'floating';
      hasField = true;
    } else if (/split|分段|分立|分散/.test(rawShellLayout)) {
      patch.shellLayout = 'split';
      hasField = true;
    }
  }

  const rawShellMarkers =
    typeof (args.shellMarkers ?? args.railMarkers) === 'string'
      ? String(args.shellMarkers ?? args.railMarkers)
          .trim()
          .toLowerCase()
      : '';
  if (rawShellMarkers) {
    if (/kanji|chinese|hanzi|汉字|中文|大写/.test(rawShellMarkers)) {
      patch.shellMarkers = 'kanji';
      hasField = true;
    } else if (/dot|stroke|minimal|圆点|极简|点/.test(rawShellMarkers)) {
      patch.shellMarkers = 'dot';
      hasField = true;
    } else if (/numeral|number|digit|数字|阿拉伯/.test(rawShellMarkers)) {
      patch.shellMarkers = 'numeral';
      hasField = true;
    }
  }

  if (args.shellReset === true || args.resetShellStyle === true) {
    patch.shellReset = true;
    hasField = true;
  }

  const openSettings = normalizeSettingsRouteChoice(args.openSettings);
  if (openSettings) {
    patch.openSettings = openSettings;
    hasField = true;
  }

  return hasField ? patch : null;
}

export interface InstantLiveSystemReflexMatch {
  category: 'subtitles' | 'theme' | 'wallpaper' | 'voice' | 'settings';
  signature: string;
  patch: Hi0SystemControlPatch;
}

const INSTANT_NEGATION_RE =
  /(?:不要|别|不用|不必|不想|没必要|别帮我|don't|do not|dont|never).{0,12}(?:放大|调大|变大|缩小|调小|变小|隐藏|关闭|关掉|切换|换|改|bigger|larger|smaller|hide|switch|change)/i;

const INSTANT_SUBTITLE_SUBJECT_RE = /(?:字幕|subtitle|subtitles|caption|captions)/i;

const INSTANT_VOLUME_GUARD_RE =
  /(?:音量|调大|调小|大声|小声|静音|太大声|太小声|volume|louder|quieter|softer|mute|unmute)/i;

const INSTANT_HOWTO_GUARD_RE = /(?:怎么|如何|为什么|how\s+to|why\s+(?:is|are|do|does|can))/i;

/**
 * Ultra-fast (`< 0.1ms`) high-precision detector for unambiguous direct Hi0 system commands
 * spoken over live audio (`audio.transcript.input`).
 *
 * Enables Skydive-speed visual response (subtitles/theme/wallpaper react *before* the user
 * even finishes speaking or waits for cloud VAD silence timeout), while returning a stable
 * `category` + `signature` so the subsequent model `function_call` deduplicates cleanly
 * without double-applying relative steps like `increase` / `decrease`.
 */
export function matchInstantLiveSystemReflex(
  rawTranscript: string,
  currentVoice?: string | null,
  options?: { final?: boolean },
): InstantLiveSystemReflexMatch | null {
  const clean = rawTranscript.replace(/\s+/g, ' ').trim();
  if (clean.length < 3 || INSTANT_NEGATION_RE.test(clean)) {
    return null;
  }
  const compactZh = clean.replace(/\s+/g, '');

  // 1. Live Subtitles (fires on both partial & final transcripts for sub-100ms Skydive feel!)
  if (INSTANT_SUBTITLE_SUBJECT_RE.test(clean) || INSTANT_SUBTITLE_SUBJECT_RE.test(compactZh)) {
    const subPatch: LiveSubtitleStylePatch = {};
    const sigParts: string[] = [];

    const pxMatch = /(?:字幕|subtitle|caption)[^\d]{0,12}(\d{2})\s*(?:px|像素|号)?/i.exec(compactZh);
    if (pxMatch) {
      const parsed = Number(pxMatch[1]);
      if (Number.isFinite(parsed) && parsed >= 16 && parsed <= 64) {
        subPatch.fontSizePx = parsed;
        sigParts.push(`px:${parsed}`);
      }
    }

    if (subPatch.fontSizePx === undefined) {
      if (
        /(?:放大|调大|变大|加大|大一点|大些|更大|再大|调高|bigger|larger|increase|enlarge)/i.test(
          compactZh,
        )
      ) {
        subPatch.sizeAction = 'increase';
        sigParts.push('size:inc');
      } else if (
        /(?:缩小|调小|变小|减小|小一点|小些|更小|再小|调低|smaller|decrease|shrink)/i.test(
          compactZh,
        )
      ) {
        subPatch.sizeAction = 'decrease';
        sigParts.push('size:dec');
      } else if (/(?:恢复默认|默认大小|重置|还原|reset)/i.test(compactZh)) {
        subPatch.reset = true;
        sigParts.push('reset');
      }
    }

    if (/(?:隐藏|关掉|关闭|取消|不显示|hide|turnoff|disable)/i.test(compactZh)) {
      subPatch.visible = false;
      sigParts.push('vis:0');
    } else if (/(?:显示|打开|开启|show|turnon|enable)/i.test(compactZh)) {
      subPatch.visible = true;
      sigParts.push('vis:1');
    }

    if (/(?:放|移|改|调|到|在|move|put).{0,6}(?:底部|下面|下方|bottom)/i.test(compactZh)) {
      subPatch.placement = 'bottom';
      sigParts.push('pos:bottom');
    } else if (/(?:放|移|改|调|到|在|move|put).{0,6}(?:顶部|上面|上方|top)/i.test(compactZh)) {
      subPatch.placement = 'top';
      sigParts.push('pos:top');
    }

    const colorMatch =
      /(?:改成|换成|调成|变成|设为|颜色|color|set).{0,6}(红色|黄色|金色|橙色|白色|黑色|蓝色|青色|绿色|紫色|粉色|默认|auto|red|yellow|amber|gold|orange|white|black|blue|cyan|green|purple|pink)/i.exec(
        compactZh,
      );
    if (colorMatch && colorMatch[1]) {
      const normColor = normalizeSubtitleStylePatch({ color: colorMatch[1] })?.color;
      if (normColor) {
        subPatch.color = normColor;
        sigParts.push(`color:${normColor}`);
      }
    }

    if (sigParts.length > 0) {
      return {
        category: 'subtitles',
        signature: `subtitles:${sigParts.join('|')}`,
        patch: { subtitles: subPatch },
      };
    }
  }

  // 2. Theme (instant light/dark switch)
  if (
    /(?:切换|改成|换成|调成|变成|打开|开启|switch|change|set).{0,8}(?:深色|暗色|暗黑|夜间|dark)(?:模式|主题|mode|theme)?/i.test(
      compactZh,
    )
  ) {
    return {
      category: 'theme',
      signature: 'theme:dark',
      patch: { theme: 'dark' },
    };
  }
  if (
    /(?:切换|改成|换成|调成|变成|打开|开启|switch|change|set).{0,8}(?:浅色|亮色|日间|白天|light)(?:模式|主题|mode|theme)?/i.test(
      compactZh,
    )
  ) {
    return {
      category: 'theme',
      signature: 'theme:light',
      patch: { theme: 'light' },
    };
  }

  // 3. Wallpaper (instant switch)
  if (
    /(?:换一张|换个|换一下|切换|随机换|换张|change|switch|next).{0,6}(?:壁纸|桌面背景|wallpaper)/i.test(
      compactZh,
    )
  ) {
    return {
      category: 'wallpaper',
      signature: 'wallpaper:random',
      patch: { wallpaper: 'random' },
    };
  }

  // 3b. Open/Close Settings (instant mid-utterance UI reflex)
  if (
    !INSTANT_HOWTO_GUARD_RE.test(clean) &&
    /(?:打开|进|进入|看下|看一下|open|show).{0,4}(?:系统)?(?:设置|settings)/i.test(compactZh)
  ) {
    return {
      category: 'settings',
      signature: 'settings:general',
      patch: { openSettings: 'general' },
    };
  }
  if (
    !INSTANT_HOWTO_GUARD_RE.test(clean) &&
    /(?:关掉|关闭|退出|close).{0,4}(?:系统)?(?:设置|settings)/i.test(compactZh)
  ) {
    return {
      category: 'settings',
      signature: 'settings:close',
      patch: { openSettings: 'close' },
    };
  }

  // 4. Voice persona switch (fires ONLY on finalized utterance so upstream reconnect never cuts mid-sentence)
  if (
    options?.final &&
    !INSTANT_HOWTO_GUARD_RE.test(clean) &&
    !INSTANT_VOLUME_GUARD_RE.test(compactZh) &&
    (/(?:换|切换|改|变|调成|换成|switch|change).{0,10}(?:声音|语音|音色|嗓音|口音|男声|女声|voice)/i.test(
      compactZh,
    ) ||
      /(?:换成|切换成|改用|改回|用|switchto|use).{0,6}(?:zephyr|aoede|kore|leda|puck|charon|orus|fenrir)/i.test(
        compactZh,
      ))
  ) {
    const resolved = resolveHi0VoiceSelection(clean, currentVoice);
    if (resolved) {
      return {
        category: 'voice',
        signature: `voice:${resolved}`,
        patch: { voice: resolved },
      };
    }
  }

  return null;
}
