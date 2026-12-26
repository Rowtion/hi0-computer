import {
  applySubtitleStylePatch,
  buildHi0SystemSettingsParametersSchema,
  DEFAULT_HI0_LIVE_VOICE,
  DEFAULT_LIVE_SUBTITLE_STYLE,
  HI0_LIVE_VOICE_CATALOG,
  normalizeExactHi0VoiceId,
  normalizeHi0SystemControlPatch,
  normalizeSubtitleStylePatch,
  resolveHi0VoiceSelection,
  type AgentOrbEyeStyle,
  type AgentOrbPreset,
  type AgentOrbStyle,
  type FxAgentHostTool,
  type Hi0LiveVoiceId,
  type Hi0SettingsRouteTarget,
  type Hi0SystemControlPatch,
  type LiveSubtitleStyle,
} from '@hi0/managed-agent';
import {
  pickNextCuratedScenicPhoto,
  type SharedWallpaperState,
} from '@hi0/protocol';
import type { SystemPreferences } from './routes/system-routes.js';

export interface PersistedLiveVoicePreferences {
  voice: Hi0LiveVoiceId;
  model: 'gemini-live-duplex-1' | 'gemini-live-1';
  orbDefaultInteraction: 'voice' | 'text';
  subtitles: LiveSubtitleStyle;
}

export function normalizePersistedLiveVoicePreferences(
  raw: unknown,
  fallback?: {
    voice?: string;
    model?: 'gemini-live-duplex-1' | 'gemini-live-1';
    orbDefaultInteraction?: 'voice' | 'text';
    subtitles?: Partial<LiveSubtitleStyle>;
  } | null,
): PersistedLiveVoicePreferences {
  const baseVoice = normalizeExactHi0VoiceId(fallback?.voice) ?? DEFAULT_HI0_LIVE_VOICE;
  const baseModel: 'gemini-live-duplex-1' | 'gemini-live-1' =
    fallback?.model === 'gemini-live-duplex-1' ? 'gemini-live-duplex-1' : 'gemini-live-1';
  const baseInteraction: 'voice' | 'text' =
    fallback?.orbDefaultInteraction === 'text' ? 'text' : 'voice';
  const baseSubtitles: LiveSubtitleStyle = fallback?.subtitles
    ? applySubtitleStylePatch(
        { ...DEFAULT_LIVE_SUBTITLE_STYLE },
        normalizeSubtitleStylePatch(fallback.subtitles) ?? {},
      )
    : { ...DEFAULT_LIVE_SUBTITLE_STYLE };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      voice: baseVoice,
      model: baseModel,
      orbDefaultInteraction: baseInteraction,
      subtitles: baseSubtitles,
    };
  }
  const obj = raw as Record<string, unknown>;
  const voice = normalizeExactHi0VoiceId(obj.voice) ?? baseVoice;
  const model: 'gemini-live-duplex-1' | 'gemini-live-1' =
    obj.model === 'gemini-live-1'
      ? 'gemini-live-1'
      : obj.model === 'gemini-live-duplex-1'
        ? 'gemini-live-duplex-1'
        : baseModel;
  const orbDefaultInteraction: 'voice' | 'text' =
    obj.orbDefaultInteraction === 'text'
      ? 'text'
      : obj.orbDefaultInteraction === 'voice'
        ? 'voice'
        : baseInteraction;
  const subPatch = normalizeSubtitleStylePatch(obj.subtitles);
  const subtitles = subPatch ? applySubtitleStylePatch(baseSubtitles, subPatch) : baseSubtitles;

  return {
    voice,
    model,
    orbDefaultInteraction,
    subtitles,
  };
}

export interface Hi0SystemControlDeps {
  getSystemPreferences: () => SystemPreferences;
  saveSystemPreferences: (next: SystemPreferences) => void;
  getCurrentTheme: () => 'light' | 'dark';
  applyTheme?: (input: {
    theme: 'light' | 'dark';
    preference: 'light' | 'dark' | 'system';
    source: string;
  }) => Promise<void> | void;
  applyWallpaperState?: (state: SharedWallpaperState) => void;
  applyLocale?: (locale: 'zh-Hans' | 'en', source: string) => void;
  applyLiveVoiceBroadcast?: (payload: {
    voice: Hi0LiveVoiceId;
    model: 'gemini-live-duplex-1' | 'gemini-live-1';
    orbDefaultInteraction: 'voice' | 'text';
    subtitles: LiveSubtitleStyle;
    source: string;
  }) => void;
  getOrbStyle?: () => AgentOrbStyle | null;
  updateOrbStyle?: (patch: {
    preset?: AgentOrbPreset;
    eyeStyle?: AgentOrbEyeStyle;
  }) => AgentOrbStyle | null;
  openSettingsRoute?: (route: Hi0SettingsRouteTarget, source: string) => void;
  getSystemTelemetry?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  applyWallpaperFromWorkspacePath?: (rawPath: string) => Promise<{
    url: string;
    updatedAt: number;
    state: SharedWallpaperState;
  }>;
  applyNetworkPolicy?: (input: {
    mode: 'all' | 'allowlist' | 'none';
    allowedDomains?: string[];
  }) => Promise<Record<string, unknown>>;
}

export async function executeHi0SystemControl(
  patch: Hi0SystemControlPatch,
  deps: Hi0SystemControlDeps,
  options?: { currentVoice?: string | null; source?: string },
): Promise<Record<string, unknown>> {
  const source = options?.source ?? 'system-agent';
  const initialPrefs = deps.getSystemPreferences();
  const prevLive = normalizePersistedLiveVoicePreferences(initialPrefs.liveVoice);

  if (
    patch.inspect &&
    !patch.voice &&
    !patch.voiceModel &&
    !patch.orbDefaultInteraction &&
    !patch.subtitles &&
    !patch.theme &&
    !patch.wallpaper &&
    !patch.wallpaperPath &&
    !patch.networkMode &&
    !patch.allowedDomains &&
    !patch.language &&
    !patch.orbPreset &&
    !patch.orbBodyColor &&
    !patch.orbAccentColor &&
    !patch.orbEyeColor &&
    !patch.orbSilhouette &&
    !patch.orbEyeStyle &&
    !patch.openSettings
  ) {
    const liveTelemetry = deps.getSystemTelemetry ? await deps.getSystemTelemetry() : {};
    return {
      ok: true,
      voice: prevLive.voice,
      voiceModel: prevLive.model,
      orbDefaultInteraction: prevLive.orbDefaultInteraction,
      availableVoices: HI0_LIVE_VOICE_CATALOG.map((v) => ({
        id: v.id,
        gender: v.gender,
        tone: v.tone,
        labelZh: v.labelZh,
        labelEn: v.labelEn,
      })),
      subtitles: prevLive.subtitles,
      theme: initialPrefs.theme ?? deps.getCurrentTheme(),
      themePreference: initialPrefs.themePreference ?? 'system',
      wallpaper: initialPrefs.wallpaper?.selection ?? { kind: 'preset', id: 'alpine-mist' },
      language: initialPrefs.language === 'zh-Hans' ? 'zh-Hans' : 'en',
      network: {
        mode: initialPrefs.network.mode,
        allowedDomains: initialPrefs.network.allowedDomains,
      },
      ...(deps.getOrbStyle ? { orbStyle: deps.getOrbStyle() } : {}),
      ...liveTelemetry,
    };
  }

  let nextPrefs: SystemPreferences = { ...initialPrefs };
  const changed: string[] = [];
  const applied: Record<string, unknown> = { ok: true };

  // 1. Voice, Default Orb Interaction & Subtitles
  let nextVoice: Hi0LiveVoiceId = prevLive.voice;
  let nextModel: 'gemini-live-duplex-1' | 'gemini-live-1' = prevLive.model;
  let nextOrbDefaultInteraction: 'voice' | 'text' = prevLive.orbDefaultInteraction;
  let nextSubtitles: LiveSubtitleStyle = prevLive.subtitles;
  let liveVoiceDirty = false;

  if (patch.voice) {
    const effectiveCurrent = options?.currentVoice ?? prevLive.voice;
    nextVoice = resolveHi0VoiceSelection(patch.voice, effectiveCurrent) ?? patch.voice;
    const voiceChanged = nextVoice !== effectiveCurrent;
    liveVoiceDirty = true;
    if (voiceChanged) {
      changed.push('voice');
    }
    const meta = HI0_LIVE_VOICE_CATALOG.find((v) => v.id === nextVoice);
    applied.voice = nextVoice;
    applied.previousVoice = effectiveCurrent;
    applied.voiceChanged = voiceChanged;
    if (meta) {
      applied.voiceLabel = meta.labelZh;
      applied.voiceGender = meta.gender;
    }
  }

  if (patch.voiceModel) {
    nextModel = patch.voiceModel;
    liveVoiceDirty = true;
    changed.push('voiceModel');
    applied.voiceModel = nextModel;
  }

  if (patch.orbDefaultInteraction) {
    nextOrbDefaultInteraction = patch.orbDefaultInteraction;
    liveVoiceDirty = true;
    changed.push('orbDefaultInteraction');
    applied.orbDefaultInteraction = nextOrbDefaultInteraction;
  }

  if (patch.subtitles) {
    nextSubtitles = applySubtitleStylePatch(prevLive.subtitles, patch.subtitles);
    liveVoiceDirty = true;
    changed.push('subtitles');
    applied.subtitles = nextSubtitles;
  }

  if (liveVoiceDirty) {
    nextPrefs = {
      ...nextPrefs,
      liveVoice: {
        voice: nextVoice,
        model: nextModel,
        orbDefaultInteraction: nextOrbDefaultInteraction,
        subtitles: nextSubtitles,
      },
    };
  }

  // 2. Wallpaper (preset or workspace custom image file)
  let nextWallpaperState: SharedWallpaperState | null = null;
  let customWallpaperBroadcasted = false;
  if (patch.wallpaperPath && deps.applyWallpaperFromWorkspacePath) {
    const customWp = await deps.applyWallpaperFromWorkspacePath(patch.wallpaperPath);
    nextWallpaperState = customWp.state;
    customWallpaperBroadcasted = true;
    nextPrefs = {
      ...nextPrefs,
      wallpaper: nextWallpaperState,
    };
    changed.push('wallpaper');
    applied.wallpaper = 'custom';
    applied.wallpaperUrl = customWp.url;
  } else if (patch.wallpaper) {
    if (patch.wallpaper === 'random') {
      const currentPhotoId = nextPrefs.wallpaper?.activePhoto?.id ?? null;
      const pickedPhoto = pickNextCuratedScenicPhoto(currentPhotoId);
      nextWallpaperState = {
        selection: { kind: 'random' },
        activePhoto: pickedPhoto,
        fallbackPresetId: 'alpine-mist',
        updatedAt: Date.now(),
      };
      nextPrefs = {
        ...nextPrefs,
        wallpaper: nextWallpaperState,
      };
      changed.push('wallpaper');
      applied.wallpaper = 'random';
      applied.photoId = pickedPhoto.id;
      applied.photographer = pickedPhoto.author;
    } else {
      const chosenId = patch.wallpaper;
      nextWallpaperState = {
        selection: { kind: 'preset', id: chosenId },
        activePhoto: null,
        fallbackPresetId: chosenId,
        updatedAt: Date.now(),
      };
      nextPrefs = {
        ...nextPrefs,
        wallpaper: nextWallpaperState,
      };
      changed.push('wallpaper');
      applied.wallpaper = chosenId;
    }
  }

  // 3. Language
  if (patch.language) {
    nextPrefs = {
      ...nextPrefs,
      language: patch.language,
    };
    changed.push('language');
    applied.language = patch.language;
  }

  // 4. Theme
  let resolvedConcreteTheme: 'light' | 'dark' | null = null;
  if (patch.theme) {
    resolvedConcreteTheme =
      patch.theme === 'system' ? deps.getCurrentTheme() : patch.theme;
    nextPrefs = {
      ...nextPrefs,
      theme: resolvedConcreteTheme,
      themePreference: patch.theme,
    };
    changed.push('theme');
    applied.theme = resolvedConcreteTheme;
    applied.themePreference = patch.theme;
  }

  // 4b. Outbound Network Policy
  let networkDirty = false;
  if (patch.networkMode || patch.allowedDomains) {
    const targetMode = patch.networkMode ?? nextPrefs.network.mode;
    const targetDomains = patch.allowedDomains ?? nextPrefs.network.allowedDomains;
    nextPrefs = {
      ...nextPrefs,
      network: {
        ...nextPrefs.network,
        mode: targetMode,
        allowedDomains: targetDomains,
      },
    };
    networkDirty = true;
    changed.push('network');
    applied.network = {
      mode: targetMode,
      allowedDomains: targetDomains,
    };
  }

  if (
    liveVoiceDirty ||
    nextWallpaperState !== null ||
    networkDirty ||
    Boolean(patch.language) ||
    resolvedConcreteTheme !== null
  ) {
    deps.saveSystemPreferences(nextPrefs);
  }

  if (networkDirty && deps.applyNetworkPolicy) {
    applied.egressStatus = await deps.applyNetworkPolicy({
      mode: nextPrefs.network.mode,
      allowedDomains: nextPrefs.network.allowedDomains,
    });
  }

  if (liveVoiceDirty) {
    deps.applyLiveVoiceBroadcast?.({
      voice: nextVoice,
      model: nextModel,
      orbDefaultInteraction: nextOrbDefaultInteraction,
      subtitles: nextSubtitles,
      source,
    });
  }

  if (nextWallpaperState && !customWallpaperBroadcasted) {
    deps.applyWallpaperState?.(nextWallpaperState);
  }

  if (patch.language) {
    deps.applyLocale?.(patch.language, source);
  }

  if (patch.theme && resolvedConcreteTheme) {
    await deps.applyTheme?.({
      theme: resolvedConcreteTheme,
      preference: patch.theme,
      source,
    });
  }

  // 5. Spirit Orb style
  if (
    (patch.orbPreset ||
      patch.orbBodyColor ||
      patch.orbAccentColor ||
      patch.orbEyeColor ||
      patch.orbSilhouette ||
      patch.orbEyeStyle) &&
    deps.updateOrbStyle
  ) {
    const nextOrb = deps.updateOrbStyle({
      ...(patch.orbPreset ? { preset: patch.orbPreset } : {}),
      ...(patch.orbBodyColor ? { bodyColor: patch.orbBodyColor } : {}),
      ...(patch.orbAccentColor ? { accentColor: patch.orbAccentColor } : {}),
      ...(patch.orbEyeColor ? { eyeColor: patch.orbEyeColor } : {}),
      ...(patch.orbSilhouette ? { silhouette: patch.orbSilhouette } : {}),
      ...(patch.orbEyeStyle ? { eyeStyle: patch.orbEyeStyle } : {}),
    });
    changed.push('orbStyle');
    if (nextOrb) {
      applied.orbStyle = nextOrb;
    }
  }

  // 6. Optional Settings modal navigation
  if (patch.openSettings && deps.openSettingsRoute) {
    deps.openSettingsRoute(patch.openSettings, source);
    changed.push('openSettings');
    applied.openSettings = patch.openSettings;
  }

  applied.changed = changed;
  return applied;
}

export function createHi0SystemSettingsTool(
  deps: Hi0SystemControlDeps,
): FxAgentHostTool<Record<string, unknown>> {
  return {
    name: 'hi0_system_settings',
    description:
      'Inspect or directly update Hi0 Computer system settings (spoken voice persona, live on-screen subtitles size/color/placement/visibility, light/dark theme, desktop wallpaper, UI language, Spirit Orb preset, or opening a Settings tab). Always use this instead of telling the user to open System Settings manually.',
    inputSchema: buildHi0SystemSettingsParametersSchema({ additionalProperties: true }),
    idempotent: false,
    writes: true,
    execute: async (rawInput) => {
      const currentPrefs = deps.getSystemPreferences();
      const currentVoice = normalizePersistedLiveVoicePreferences(currentPrefs.liveVoice).voice;
      const normalized = normalizeHi0SystemControlPatch(rawInput, currentVoice);
      if (!normalized) {
        return JSON.stringify(
          await executeHi0SystemControl({ inspect: true }, deps, {
            currentVoice,
            source: 'managed-agent',
          }),
        );
      }
      const outcome = await executeHi0SystemControl(normalized, deps, {
        currentVoice,
        source: 'managed-agent',
      });
      return JSON.stringify(outcome);
    },
  };
}
