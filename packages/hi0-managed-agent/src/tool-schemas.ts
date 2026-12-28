import { SETTINGS_OPEN_TARGETS } from '@hi0/protocol';
import {
  ORB_EYE_STYLES,
  ORB_PRESET_DEFINITIONS,
  ORB_SILHOUETTES,
} from './desktop-customization.js';
import { MAX_SUBTITLE_FONT_SIZE_PX, MIN_SUBTITLE_FONT_SIZE_PX } from './subtitle-style.js';
import { HI0_LIVE_VOICE_CATALOG } from './system-voice.js';

interface ToolParametersSchemaOptions {
  additionalProperties?: boolean;
}

const VOICE_ID_LIST_LABEL = HI0_LIVE_VOICE_CATALOG.map((voice) => `"${voice.id}"`).join(', ');
const ORB_PRESET_ENUM = [...ORB_PRESET_DEFINITIONS.map((item) => item.preset), 'custom'] as const;

function withOptionalAdditionalProperties(
  schema: Record<string, unknown>,
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  if (options?.additionalProperties !== undefined) {
    return {
      ...schema,
      additionalProperties: options.additionalProperties,
    };
  }
  return schema;
}

/**
 * Shared JSON Schema builder for Hi0 system settings (`configure_system` on Live Voice
 * and `hi0_system_settings` on the text worker). Keeps both runtimes aligned with
 * `normalizeHi0SystemControlPatch`.
 */
export function buildHi0SystemSettingsParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        inspect: {
          type: 'boolean',
          description:
            'Set true to read live Hi0 OS telemetry (version, workspace path, VM CPU/RAM/disk, network mode, active models, connected MCP clients, theme, wallpaper, voice, subtitles).',
        },
        action: {
          type: 'string',
          enum: ['get', 'set'],
          description:
            'Use "get" to inspect current Hi0 system settings, or "set" (default) to update them.',
        },
        voice: {
          type: 'string',
          description: `Voice ID (${VOICE_ID_LIST_LABEL}) or intent ("next", "female", "male", "warm", "calm", "deep", "bright"). Pass "next" if unspecified.`,
        },
        orbDefaultInteraction: {
          type: 'string',
          enum: ['voice', 'text'],
          description:
            'Default action when clicking the Spirit Orb on the desktop: "voice" (start live duplex voice) or "text" (open the typing/file-drop composer without enabling mic).',
        },
        subtitleAction: {
          type: 'string',
          enum: ['increase', 'decrease', 'reset', 'hide', 'show'],
          description: 'Adjust subtitle size or visibility.',
        },
        fontSize: {
          type: 'number',
          description: `Subtitle font size in pixels (${MIN_SUBTITLE_FONT_SIZE_PX}–${MAX_SUBTITLE_FONT_SIZE_PX}).`,
        },
        subtitleScale: {
          type: 'number',
          description: 'Relative subtitle scale multiplier (e.g. 1.25 or 0.8).',
        },
        subtitleColor: {
          type: 'string',
          description: 'Subtitle color ("auto", "white", "amber", "cyan", "red", or "#RRGGBB").',
        },
        subtitlePlacement: {
          type: 'string',
          enum: ['top', 'bottom'],
          description: 'Subtitle placement.',
        },
        subtitlesVisible: {
          type: 'boolean',
          description: 'Show or hide subtitles.',
        },
        theme: {
          type: 'string',
          enum: ['light', 'dark', 'system'],
          description: 'Color theme.',
        },
        wallpaper: {
          type: 'string',
          description:
            'Wallpaper choice ("random" for curated scenic photography, "solid-dark", "solid-light") or a /workspace image path.',
        },
        wallpaperPath: {
          type: 'string',
          description:
            'Path to a PNG/JPEG/WebP/AVIF/GIF image inside /workspace (e.g. "/workspace/out/wallpaper.png" or "input/photo.jpg") to set as custom desktop wallpaper.',
        },
        networkMode: {
          type: 'string',
          enum: ['all', 'allowlist', 'none'],
          description:
            'Outbound network access mode ("all" = open internet, "allowlist", "none" = offline).',
        },
        allowedDomains: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowed outbound domains when networkMode is "allowlist".',
        },
        language: {
          type: 'string',
          enum: ['zh-Hans', 'en'],
          description: 'UI language.',
        },
        orbPreset: {
          type: 'string',
          enum: [...ORB_PRESET_ENUM],
          description:
            'Spirit Orb style preset: "cloud" (pure white sphere), "ink" (black), "auto" (match theme), "nebula" (black with glowing ring), "slate" (gray), "cobalt" (deep blue), "jade" (pale green), "amber" (warm cream/gold), or "custom" with custom colors.',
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
          enum: [...ORB_SILHOUETTES],
          description: 'Spirit Orb shape ("sphere" or "nebula" with glowing ring).',
        },
        orbEyeStyle: {
          type: 'string',
          enum: [...ORB_EYE_STYLES],
          description: 'Spirit Orb eye expression.',
        },
        shellForm: {
          type: 'string',
          enum: ['material', 'outlined'],
          description:
            'Material Design 3 shell navigation rail surface style: "material" (elevated tonal surface-container) or "outlined" (crisp outlined surface).',
        },
        shellEdge: {
          type: 'string',
          enum: ['left', 'right'],
          description: 'Screen edge where the Hi0 navigation rail docks ("left" or "right").',
        },
        shellLayout: {
          type: 'string',
          enum: ['floating', 'docked', 'split'],
          description:
            'Navigation rail layout ("floating" = M3 rounded floating capsule rail, "docked" = full-height edge rail, "split" = separated desktop and utility capsules).',
        },
        shellMarkers: {
          type: 'string',
          enum: ['numeral', 'kanji', 'dot'],
          description:
            'Virtual desktop slot marker style ("numeral" = 1/2/3, "kanji" = 一/二/三, "dot" = minimal geometric indicator).',
        },
        shellReset: {
          type: 'boolean',
          description: 'Set true to reset the navigation rail back to default Material Design 3 styling.',
        },
        openSettings: {
          type: 'string',
          enum: [...SETTINGS_OPEN_TARGETS],
          description: 'Open or close a Settings tab when requested.',
        },
      },
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `synthesize_intelligent_ui` across Live Voice
 * and the text worker runtime.
 */
export function buildSynthesizeIntelligentUiParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description:
            'What the visual card or interactive app should build or how to refine `targetOutputId`, in the user’s language.',
        },
        kind: {
          type: 'string',
          enum: ['auto', 'dashboard', 'app'],
          description:
            '"dashboard" for fast declarative Apple Editorial cards (weather, metrics, charts, lists, timelines, tables, calculators); "app" for freeform HTML5/SVG/Canvas games, diagrams, landing pages, 3D, or bespoke visuals; "auto" (default) picks automatically.',
        },
        targetOutputId: {
          type: 'string',
          description:
            'Optional existing canvas card `outputId` (e.g. `iui_abc12345`) to refine in place instead of spawning a new card.',
        },
        title: {
          type: 'string',
          description: 'Short card or app title.',
        },
        contextNotes: {
          type: 'string',
          description: 'Verified facts, numbers, dates, rules, or constraints to include.',
        },
        saveToOutputs: {
          type: 'boolean',
          description: 'Archive to `/workspace/out/` (default true).',
        },
      },
      required: ['goal'],
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `recall_history` across `SharedCapabilityRegistry`
 * and standalone `LIVE_STAGE_TOOLS`.
 */
export function buildRecallHistoryParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional search keywords (omit to list recent turns).',
        },
        days: {
          type: 'number',
          description: 'Optional lookback window in days (e.g. 1, 7, 30).',
        },
        limit: {
          type: 'number',
          description: 'Max results to return (1–15, default 6).',
        },
      },
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `remember_preference` across `SharedCapabilityRegistry`
 * and standalone `LIVE_STAGE_TOOLS`.
 */
export function buildRememberPreferenceParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['remember', 'forget'],
          description:
            '"remember" to save a lasting preference, or "forget" to remove matching entries.',
        },
        fact: {
          type: 'string',
          description: 'Concise preference/fact to save or keyword to forget.',
        },
      },
      required: ['action', 'fact'],
    },
    options,
  );
}
