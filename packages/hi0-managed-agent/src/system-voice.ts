import type { AgentOrbEyeStyle, AgentOrbPreset } from './desktop-customization.js';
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

export type Hi0SettingsRouteTarget =
  | 'general'
  | 'appearance'
  | 'agent'
  | 'connectors'
  | 'mcp'
  | 'resources'
  | 'close';

export interface Hi0SystemControlPatch {
  inspect?: boolean;
  voice?: Hi0LiveVoiceId;
  voiceModel?: 'gemini-live-duplex-1' | 'gemini-live-1';
  subtitles?: LiveSubtitleStylePatch;
  theme?: 'light' | 'dark' | 'system';
  wallpaper?: string;
  language?: 'zh-Hans' | 'en';
  orbPreset?: AgentOrbPreset;
  orbEyeStyle?: AgentOrbEyeStyle;
  openSettings?: Hi0SettingsRouteTarget;
}

const WALLPAPER_ALIAS_MAP: ReadonlyArray<{ pattern: RegExp; id: string }> = [
  { pattern: /^alpine-mist$|alpine|mountain|mist|云海|远山|山脉|雪山|雾山/i, id: 'alpine-mist' },
  { pattern: /^abyss-sea$|abyss|ocean|sea|深海|海洋|流光/i, id: 'abyss-sea' },
  { pattern: /^amber-dusk$|amber|dusk|sunset|warm|琥珀|暮色|黄昏|日落|暖色/i, id: 'amber-dusk' },
  { pattern: /^forest-veil$|forest|pine|woods|green|森林|林间|薄雾|松林/i, id: 'forest-veil' },
  { pattern: /^glacier-silk$|glacier|ice|silk|冰川|丝绸|极地/i, id: 'glacier-silk' },
  { pattern: /^paper-morning$|paper|morning|晨纸|清晨|纸感/i, id: 'paper-morning' },
  { pattern: /^solid-dark$|pure[-_\s]?dark|纯黑|纯暗|暗色纯色/i, id: 'solid-dark' },
  { pattern: /^solid-light$|pure[-_\s]?light|纯白|纯亮|浅色纯色/i, id: 'solid-light' },
  { pattern: /^random$|^next$|shuffle|change|switch|随机|换一张|换壁纸|下一张|换个背景/i, id: 'random' },
];

const ORB_PRESET_ALIAS_MAP: ReadonlyArray<{ pattern: RegExp; preset: AgentOrbPreset }> = [
  { pattern: /^ink$|sumi|black|墨黑|水墨|黑色/i, preset: 'ink' },
  { pattern: /^cloud$|white|porcelain|云白|瓷白|白色/i, preset: 'cloud' },
  { pattern: /^auto$|match|system|自动|随主题|跟随/i, preset: 'auto' },
  { pattern: /^nebula$|ring|galaxy|星环|星云/i, preset: 'nebula' },
  { pattern: /^slate$|charcoal|岩灰|灰石/i, preset: 'slate' },
  { pattern: /^cobalt$|blue|indigo|钴蓝|深蓝|蓝色/i, preset: 'cobalt' },
  { pattern: /^jade$|celadon|green|青玉|青瓷|玉色|绿色/i, preset: 'jade' },
  { pattern: /^amber$|gold|ivory|琥珀|暖金|金色/i, preset: 'amber' },
];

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

function normalizeSettingsRouteChoice(raw: unknown): Hi0SettingsRouteTarget | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^close$|关闭/.test(clean)) return 'close';
  if (/^appearance$|wallpaper|theme|外观|壁纸|主题/.test(clean)) return 'appearance';
  if (/^agent$|model|provider|模型|服务商/.test(clean)) return 'agent';
  if (/^connectors$|slack|telegram|github|连接器/.test(clean)) return 'connectors';
  if (/^mcp$/.test(clean)) return 'mcp';
  if (/^resources$|cpu|memory|network|资源|网络/.test(clean)) return 'resources';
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

  if (args.inspect === true || args.action === 'get' || args.action === 'status') {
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
  } else if (rawModel === 'gemini-live-1' || rawModel === 'standard') {
    patch.voiceModel = 'gemini-live-1';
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

  const wallpaper = normalizeWallpaperChoice(args.wallpaper);
  if (wallpaper) {
    patch.wallpaper = wallpaper;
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

  if (
    typeof args.orbEyeStyle === 'string' &&
    VALID_ORB_EYES.has(args.orbEyeStyle.trim().toLowerCase() as AgentOrbEyeStyle)
  ) {
    patch.orbEyeStyle = args.orbEyeStyle.trim().toLowerCase() as AgentOrbEyeStyle;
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
  category: 'subtitles' | 'theme' | 'wallpaper' | 'voice';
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
