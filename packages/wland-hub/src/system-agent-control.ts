import {
  applySubtitleStylePatch,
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
import type { SharedWallpaperState, SystemPreferences } from './routes/system-routes.js';

export interface PersistedLiveVoicePreferences {
  voice: Hi0LiveVoiceId;
  model: 'gemini-live-duplex-1' | 'gemini-live-1';
  subtitles: LiveSubtitleStyle;
}

const SCENIC_WALLPAPER_ROTATION = [
  'alpine-mist',
  'abyss-sea',
  'amber-dusk',
  'forest-veil',
  'glacier-silk',
  'paper-morning',
] as const;

export function normalizePersistedLiveVoicePreferences(
  raw: unknown,
  fallback?: {
    voice?: string;
    model?: 'gemini-live-duplex-1' | 'gemini-live-1';
    subtitles?: Partial<LiveSubtitleStyle>;
  } | null,
): PersistedLiveVoicePreferences {
  const baseVoice = normalizeExactHi0VoiceId(fallback?.voice) ?? DEFAULT_HI0_LIVE_VOICE;
  const baseModel: 'gemini-live-duplex-1' | 'gemini-live-1' =
    fallback?.model === 'gemini-live-duplex-1' ? 'gemini-live-duplex-1' : 'gemini-live-1';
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
  const subPatch = normalizeSubtitleStylePatch(obj.subtitles);
  const subtitles = subPatch ? applySubtitleStylePatch(baseSubtitles, subPatch) : baseSubtitles;

  return {
    voice,
    model,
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

  // 1. Voice & Subtitles
  let nextVoice: Hi0LiveVoiceId = prevLive.voice;
  let nextModel: 'gemini-live-duplex-1' | 'gemini-live-1' = prevLive.model;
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
    const currentPresetId =
      nextPrefs.wallpaper?.selection.kind === 'preset' ? nextPrefs.wallpaper.selection.id : null;
    const chosenId =
      patch.wallpaper === 'random'
        ? (SCENIC_WALLPAPER_ROTATION.find((id) => id !== currentPresetId) ??
          SCENIC_WALLPAPER_ROTATION[
            (SCENIC_WALLPAPER_ROTATION.indexOf(
              (currentPresetId as (typeof SCENIC_WALLPAPER_ROTATION)[number]) ?? 'alpine-mist',
            ) +
              1) %
              SCENIC_WALLPAPER_ROTATION.length
          ] ??
          'alpine-mist')
        : patch.wallpaper;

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
    resolvedConcreteTheme = patch.theme === 'system' ? deps.getCurrentTheme() : patch.theme;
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
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set'],
          description:
            'Use "get" to inspect current Hi0 system settings, or "set" (default) to update them.',
        },
        voice: {
          type: 'string',
          description:
            'Spoken voice persona ("Zephyr", "Aoede", "Kore", "Leda", "Puck", "Charon", "Orus", "Fenrir", or "next", "female", "male", "warm", "calm", "bright").',
        },
        subtitleAction: {
          type: 'string',
          enum: ['increase', 'decrease', 'reset', 'hide', 'show'],
          description: 'Adjust live subtitle font size or visibility.',
        },
        fontSize: {
          type: 'number',
          description: 'Exact live subtitle font size in pixels (16–64).',
        },
        subtitleColor: {
          type: 'string',
          description:
            'Live subtitle color ("auto", "white", "amber", "cyan", "red", or "#RRGGBB").',
        },
        subtitlePlacement: {
          type: 'string',
          enum: ['top', 'bottom'],
          description: 'Live subtitle screen placement.',
        },
        subtitlesVisible: {
          type: 'boolean',
          description: 'Show or hide live subtitles.',
        },
        theme: {
          type: 'string',
          enum: ['light', 'dark', 'system'],
          description: 'Hi0 system color theme.',
        },
        wallpaper: {
          type: 'string',
          description:
            'Wallpaper preset ("alpine-mist", "abyss-sea", "amber-dusk", "forest-veil", "glacier-silk", "paper-morning", "solid-dark", "solid-light", "random") or a /workspace image path.',
        },
        wallpaperPath: {
          type: 'string',
          description:
            'Path to a PNG/JPEG/WebP/AVIF/GIF image inside /workspace (e.g. "/workspace/out/wallpaper.png" or "input/photo.jpg") to apply directly as the desktop wallpaper.',
        },
        networkMode: {
          type: 'string',
          enum: ['all', 'allowlist', 'none'],
          description: 'Outbound network access mode ("all", "allowlist", "none").',
        },
        allowedDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed outbound domains when networkMode is "allowlist".',
        },
        language: {
          type: 'string',
          enum: ['zh-Hans', 'en'],
          description: 'Hi0 UI language.',
        },
        orbPreset: {
          type: 'string',
          enum: ['ink', 'cloud', 'auto', 'nebula', 'slate', 'cobalt', 'jade', 'amber', 'custom'],
          description:
            'Spirit Orb style preset: "cloud" (pure white sphere), "ink" (black), "auto" (match theme), "nebula" (black with glowing ring), "slate" (gray), "cobalt" (deep blue), "jade" (pale green), "amber" (warm cream/gold), or "custom".',
        },
        orbBodyColor: {
          type: 'string',
          description:
            'Custom Spirit Orb body color (hex "#RRGGBB" or color name like "white", "pink", "purple", "red", "blue", "green", "gold").',
        },
        orbAccentColor: {
          type: 'string',
          description:
            'Custom Spirit Orb accent / rim / nebula-ring color (hex "#RRGGBB" or color name).',
        },
        orbEyeColor: {
          type: 'string',
          description:
            'Custom Spirit Orb eye color (hex "#RRGGBB" or color name). Auto-contrasted if omitted.',
        },
        orbSilhouette: {
          type: 'string',
          enum: ['sphere', 'nebula'],
          description: 'Spirit Orb shape ("sphere" or "nebula" with glowing ring).',
        },
        orbEyeStyle: {
          type: 'string',
          enum: ['capsule', 'dot', 'oval', 'happy', 'calm', 'spark'],
          description: 'Spirit Orb eye expression.',
        },
        openSettings: {
          type: 'string',
          enum: ['general', 'appearance', 'agent', 'connectors', 'mcp', 'resources', 'close'],
          description: 'Open or close a Hi0 Settings tab when requested.',
        },
      },
      additionalProperties: true,
    },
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
