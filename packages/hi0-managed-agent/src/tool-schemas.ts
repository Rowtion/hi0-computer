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

/**
 * Shared JSON Schema builder for `open_url_or_app` across Live Voice, text worker,
 * and Helium sidecar projections.
 */
export function buildOpenUrlOrAppParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Website URL to open.' },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: '2–4 URLs to open in parallel tabs.',
        },
        query: { type: 'string', description: 'Web search query.' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '2–3 web search queries to run in parallel tabs.',
        },
        replaceActive: {
          type: 'boolean',
          description: 'Navigate the active tab in-place instead of opening a new tab.',
        },
        app: {
          type: 'string',
          description: 'Desktop app ID to launch (e.g. "terminal", "chromium", "files").',
        },
      },
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `browser_action` across Live Voice and the text worker.
 */
export function buildBrowserActionParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read_page', 'scroll', 'click_text', 'back', 'forward', 'reload', 'close'],
          description:
            'Browser action (`click_text` for any labeled button/link/modal option; `read_page` to inspect visible buttons/dialogs).',
        },
        text: {
          type: 'string',
          description:
            'Exact visible button, link, or dialog button label seen on screen or in `activeDialog.buttons` / `visibleButtons` (required when action is "click_text").',
        },
        direction: {
          type: 'string',
          enum: ['down', 'up'],
          description: 'Scroll direction when action is "scroll".',
        },
        amount: {
          type: 'number',
          description: 'Scroll distance in pixels (default 560).',
        },
        confirm: {
          type: 'boolean',
          description:
            'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `desktop_input` across Live Voice, text worker,
 * and Helium sidecar projections. Reconciles `repeat` to `1–80`.
 */
export function buildDesktopInputParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['key', 'click', 'type', 'stop'],
          description: 'Desktop input action (`stop` halts any active repeating key burst).',
        },
        key: {
          type: 'string',
          description: 'Single key or shortcut chord (e.g. "ArrowDown", "Enter", "Ctrl+L").',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Ordered sequence of keys to press in one fast call (e.g. ["ArrowLeft", "ArrowDown"]).',
        },
        intervalMs: {
          type: 'number',
          description:
            'Milliseconds between sequential keys (15–800; default 50; lower values run faster, e.g. 240 calm -> 90 fast -> 20 max speed).',
        },
        repeat: {
          type: 'number',
          description:
            'Optional loop count (1–80) to repeat `keys` autonomously in the background; any newer `desktop_input` or `action: "stop"` immediately replaces/halts it.',
        },
        x: {
          type: 'number',
          description:
            'Desktop X coordinate (only for unlabeled canvas/desktop clicks; use `ui_act` or `browser_action` `click_text` for UI buttons).',
        },
        y: {
          type: 'number',
          description:
            'Desktop Y coordinate (only for unlabeled canvas/desktop clicks; use `ui_act` or `browser_action` `click_text` for UI buttons).',
        },
        text: { type: 'string', description: 'Text to type.' },
        confirm: {
          type: 'boolean',
          description:
            'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `ui_act` across Live Voice and Helium sidecar projections.
 */
export function buildUiActParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'scroll'],
          description: 'GUI action to execute.',
        },
        ref: {
          type: 'string',
          description: 'Element ref returned by `ui_observe` (e.g. "@e0:s1:n4"). Preferred whenever available.',
        },
        query: {
          type: 'string',
          description: 'Visible label or accessible name when ref is omitted.',
        },
        x: { type: 'number', description: 'Logical X coordinate (when clicking/hovering visually).' },
        y: { type: 'number', description: 'Logical Y coordinate (when clicking/hovering visually).' },
        text: { type: 'string', description: 'Text to fill or type.' },
        key: { type: 'string', description: 'Key/shortcut for `press` (e.g. "Escape", "Enter", "ArrowLeft").' },
        direction: { type: 'string', enum: ['up', 'down'], description: 'Scroll direction.' },
        amount: { type: 'number', description: 'Scroll distance in pixels.' },
        submit: { type: 'boolean', description: 'Press Enter after filling/typing.' },
        app: { type: 'string', description: 'Optional target desktop app ID.' },
        confirm: { type: 'boolean', description: 'True only after explicit user confirmation for irreversible actions.' },
      },
      required: ['action'],
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `ui_pointer` across Live Voice and Helium sidecar projections.
 */
export function buildUiPointerParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['click', 'dblclick', 'right_click', 'move', 'drag', 'wheel'],
        },
        x: { type: 'number', description: 'Logical X coordinate.' },
        y: { type: 'number', description: 'Logical Y coordinate.' },
        endX: { type: 'number', description: 'End X for drag.' },
        endY: { type: 'number', description: 'End Y for drag.' },
        deltaY: { type: 'number', description: 'Wheel delta Y (positive scrolls down).' },
        app: { type: 'string', description: 'Optional target desktop app ID.' },
        confirm: { type: 'boolean' },
      },
      required: ['action', 'x', 'y'],
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `close_window` across Live Voice and Helium sidecar projections.
 */
export function buildCloseWindowParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['active', 'all'],
          description: 'Which window or tab to close (default "active").',
        },
      },
    },
    options,
  );
}

/**
 * Shared JSON Schema builder for `dispatch_or_steer_worker` across Live Voice
 * and Helium sidecar projections.
 */
export function buildDispatchOrSteerWorkerParametersSchema(
  options?: ToolParametersSchemaOptions,
): Record<string, unknown> {
  return withOptionalAdditionalProperties(
    {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description:
            'Task instruction written VERBATIM in the user’s exact spoken language (or brief reason when action="cancel").',
        },
        action: {
          type: 'string',
          enum: ['spawn', 'steer', 'cancel'],
          description:
            'Explicit worker operation: "spawn" to launch a new independent Task Desktop (up to 3 concurrent workers), "steer" to redirect a specific running/waiting worker, or "cancel" to stop a worker by targetWorkerId.',
        },
        targetWorkerId: {
          type: 'string',
          description:
            'Explicit target background worker session ID for action="steer" or action="cancel" when multiple workers are active.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'prompt', 'steer'],
          description:
            'Backwards-compatible alias: "prompt" spawns a new Task Desktop, "steer" redirects an active worker, or "auto" (default: spawns a new concurrent desktop unless replying to a waiting worker or explicit targetWorkerId).',
        },
      },
      required: ['instruction'],
    },
    options,
  );
}

interface GeminiSchemaProjectionOptions {
  allowedProperties?: readonly string[];
  enumOverrides?: Readonly<Record<string, readonly string[]>>;
  descriptionOverrides?: Readonly<Record<string, string>>;
}

function projectSchemaNodeToGeminiUppercase(node: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'additionalProperties') continue;
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toUpperCase();
    } else if (key === 'items' && value && typeof value === 'object' && !Array.isArray(value)) {
      out.items = projectSchemaNodeToGeminiUppercase(value as Record<string, unknown>);
    } else if (
      key === 'properties' &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const projectedProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
        if (propVal && typeof propVal === 'object' && !Array.isArray(propVal)) {
          projectedProps[propKey] = projectSchemaNodeToGeminiUppercase(
            propVal as Record<string, unknown>,
          );
        }
      }
      out.properties = projectedProps;
    } else if (Array.isArray(value)) {
      out[key] = [...value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Projects a lowercase JSON Schema object into Gemini REST `functionDeclarations`
 * uppercase schema casing (`OBJECT`, `STRING`, `NUMBER`, `BOOLEAN`, `ARRAY`),
 * optionally restricting top-level properties or overriding enums/descriptions.
 */
export function toGeminiToolParametersSchema(
  schema: Record<string, unknown>,
  options?: GeminiSchemaProjectionOptions,
): Record<string, unknown> {
  const projected = projectSchemaNodeToGeminiUppercase(schema);
  const rawProps =
    projected.properties &&
    typeof projected.properties === 'object' &&
    !Array.isArray(projected.properties)
      ? (projected.properties as Record<string, Record<string, unknown>>)
      : {};

  const selectedKeys = options?.allowedProperties
    ? options.allowedProperties.filter((key) => Object.prototype.hasOwnProperty.call(rawProps, key))
    : Object.keys(rawProps);

  const filteredProps: Record<string, Record<string, unknown>> = {};
  for (const key of selectedKeys) {
    const prop = { ...rawProps[key] };
    const enumOverride = options?.enumOverrides?.[key];
    if (enumOverride) {
      prop.enum = [...enumOverride];
    }
    const descOverride = options?.descriptionOverrides?.[key];
    if (descOverride !== undefined) {
      prop.description = descOverride;
    }
    filteredProps[key] = prop;
  }
  projected.properties = filteredProps;

  if (Array.isArray(projected.required)) {
    const keptRequired = projected.required.filter(
      (req): req is string => typeof req === 'string' && Object.prototype.hasOwnProperty.call(filteredProps, req),
    );
    if (keptRequired.length > 0) {
      projected.required = keptRequired;
    } else {
      delete projected.required;
    }
  }

  return projected;
}
