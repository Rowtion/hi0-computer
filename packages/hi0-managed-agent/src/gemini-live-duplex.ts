import { createHash, randomUUID } from 'node:crypto';
import {
  formatLiveExecutionSnapshot,
  type ManagedDuplexAudioAttachOptions,
  type ManagedDuplexAudioEvent,
  type ManagedDuplexAudioTransport,
  type ManagedLiveExecutionSnapshot,
  type ManagedPcmAudioFrame,
  type ManagedStageFrame,
} from './duplex-sidecar.js';
import {
  normalizeLiveVisualOutputInput,
  type LiveVisualOutputPayload,
} from './live-output.js';
import {
  normalizeSubtitleStylePatch,
  type LiveSubtitleStylePatch,
} from './subtitle-style.js';
import { redactSecrets } from './untrusted.js';

export const GEMINI_LIVE_DUPLEX_DEFAULT_MODEL = 'gemini-live-duplex-1';
export const GEMINI_LIVE_MULTILINGUAL_MODEL = 'gemini-live-1';
export const GEMINI_BIDI_FALLBACK_MODELS = [
  'models/gemini-4-live',
  'models/gemini-3.8-live',
] as const;

export const GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ = 16_000;
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ = 24_000;
/** 20 ms of 16 kHz mono signed 16-bit little-endian silence (320 samples * 2 bytes = 640 bytes). */
export const GEMINI_LIVE_SILENCE_20MS_BYTES = 640;
export const GEMINI_LIVE_SILENCE_20MS_BASE64 = Buffer.alloc(
  GEMINI_LIVE_SILENCE_20MS_BYTES,
).toString('base64');
/** Strict upper bound (< 44 KiB raw JPEG) for 1 FPS live video data-channel frames. */
export const GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES = 44 * 1024;

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_SILENCE_THRESHOLD_MS = 160;
const DEFAULT_KEEPALIVE_CHECK_MS = 50;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_MIN_VIDEO_INTERVAL_MS = 900;
const MAX_RECENT_MILESTONES = 12;
/** Pre-roll ring buffer cap (15s @ 16 kHz mono Int16LE = 480,000 bytes) so opening speech spoken during cold start or reconnect is never dropped. */
export const GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES = 15 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;
/** Coalesced 60 ms @ 16 kHz mono Int16LE flush chunk size (1,920 bytes -> ~2.6 KiB JSON, always a single unfragmented <4 KiB WebSocket frame) when draining buffered pre-roll speech on `interaction.created` / `setupComplete`. */
const PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES = 1_920;
const VERIFIED_CANDIDATE_CACHE_TTL_MS = 10 * 60 * 1_000;

interface VerifiedLiveCandidateEntry {
  mode: GeminiLiveWireProtocolMode;
  model: string;
  verifiedAt: number;
}

const verifiedCandidateCache = new Map<string, VerifiedLiveCandidateEntry>();

function buildCandidateCacheKey(
  baseUrl: string | undefined,
  apiKey: string,
  requestedModel: string,
): string {
  const normBase = (baseUrl || DEFAULT_GEMINI_BASE_URL).trim().replace(/\/+$/, '');
  const keyDigest = createHash('sha256').update(apiKey.trim()).digest('hex').slice(0, 16);
  return `${normBase}|${keyDigest}|${requestedModel.trim().toLowerCase()}`;
}

export type GeminiLiveWireProtocolMode = 'interactions_live' | 'bidi';

export interface GeminiLiveStageWindowSummary {
  appId?: string;
  title?: string;
  active?: boolean;
}

export interface GeminiLiveStageOutputSummary {
  path: string;
  name?: string;
}

export interface GeminiLiveStageExtras {
  openWindows?: readonly GeminiLiveStageWindowSummary[];
  recentOutputs?: readonly GeminiLiveStageOutputSummary[];
}

export interface GeminiLiveWorkerMilestone {
  kind: 'turn.completed' | 'turn.failed' | 'question.asked' | 'tool.completed';
  sessionId: string;
  summary: string;
  timestamp: number;
}

export interface GeminiLiveToolCallTelemetry {
  sessionId: string;
  callId: string;
  name: string;
  args: Record<string, unknown>;
  status: 'started' | 'completed' | 'error';
  durationMs?: number;
  resultPreview?: string;
}

export type GeminiLiveBrowserActionKind =
  | 'read_page'
  | 'scroll'
  | 'click_text'
  | 'back'
  | 'forward'
  | 'reload';

export type GeminiLiveDesktopInputActionKind = 'key' | 'click' | 'type';

export interface GeminiLiveOpenUrlOrAppInput {
  sessionId: string;
  url?: string;
  /** Optional batch of 2–4 complementary URLs to open and read concurrently in parallel Niri columns without screen-flashing. */
  urls?: readonly string[];
  /** Optional live web search query for open-ended/fresh topic discovery (opens search + top complementary organic sources in parallel Niri columns). */
  query?: string;
  /** Optional 2–3 complementary search queries to run concurrently in parallel Niri columns without screen-flashing. */
  queries?: readonly string[];
  app?: string;
  /** When true, navigates the active tab in-place instead of growing a new Niri column to the right. */
  replaceActive?: boolean;
}

export interface GeminiLiveBrowserActionInput {
  sessionId: string;
  action: GeminiLiveBrowserActionKind;
  text?: string;
  direction?: 'down' | 'up';
  amount?: number;
}

export interface GeminiLiveDesktopInput {
  sessionId: string;
  action: GeminiLiveDesktopInputActionKind;
  key?: string;
  x?: number;
  y?: number;
  text?: string;
}

export interface GeminiLiveSynthesizeUiInput {
  sessionId: string;
  goal: string;
  title?: string;
  contextNotes?: string;
  saveToOutputs?: boolean;
}

export interface GeminiLiveWorkerBridge {
  /**
   * Direct millisecond fast-reflex actuator (`< 80–300ms`, zero second-LLM `libfx` hop):
   * immediately opens/navigates a URL in Chromium OR launches a desktop app on Hi0 Stage.
   */
  openUrlOrApp?: (input: GeminiLiveOpenUrlOrAppInput) => Promise<Record<string, unknown>>;
  /**
   * Direct millisecond CDP browser actuator (`< 15–80ms`, zero `libfx` hop):
   * reads DOM headings/headlines, scrolls, clicks visible link/button text, or navigates history.
   */
  browserAction?: (input: GeminiLiveBrowserActionInput) => Promise<Record<string, unknown>>;
  /**
   * Direct millisecond Wayland/Stage input actuator (`< 10–40ms`, zero `libfx` hop):
   * dispatches key chords, pointer clicks, or text typing while respecting human takeover locks.
   */
  desktopInput?: (input: GeminiLiveDesktopInput) => Promise<Record<string, unknown>>;
  /**
   * Zero-latency live subtitle styling actuator (`< 5ms`):
   * immediately updates Skydive-style live subtitle font size, color, placement (top/bottom), or visibility.
   */
  configureSubtitles?: (input: {
    sessionId: string;
    patch: LiveSubtitleStylePatch;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /**
   * Non-blocking Dual-Engine Intelligent UI (`hi0-ui`) synthesizer (`< 15ms` return):
   * delegates compilation of a rich interactive `hi0-ui` card on the Spatial Canvas to the host frontier model
   * grounded on live stage webpage summaries while the voice model continues speaking smoothly.
   */
  synthesizeIntelligentUi?: (
    input: GeminiLiveSynthesizeUiInput,
  ) => Promise<Record<string, unknown>>;
  /**
   * Direct visual output emitter (`< 5ms`):
   * streams explicit `hi0-ui` Intelligent UI specs onto the Spatial Canvas deliverable card.
   */
  renderLiveOutput?: (input: {
    sessionId: string;
    output: LiveVisualOutputPayload;
  }) => Promise<Record<string, unknown>>;
  /**
   * Starts a background `libfx` Managed Session turn (if idle) OR injects a `steer`
   * directive (if running) asynchronously in `< 50ms`, returning immediately while
   * `libfx` executes heavy container/browser work in the background.
   */
  dispatchOrSteer: (input: {
    sessionId: string;
    instruction: string;
    mode?: 'auto' | 'prompt' | 'steer';
  }) => Promise<{
    accepted: true;
    sessionId: string;
    action: 'dispatched' | 'steered';
    status: string;
  }>;
  /** Cancels the active background `libfx` worker turn for `sessionId`. */
  stopWorker: (sessionId: string) => Promise<{
    stopped: boolean;
    sessionId: string;
    status: string;
  }>;
  /** Optional host stage metadata (open Wayland windows, recent workspace deliverables). */
  getStageExtras?: (
    sessionId: string,
  ) => Promise<GeminiLiveStageExtras | null> | GeminiLiveStageExtras | null;
  /** Optional fresh snapshot fetcher with explicit `includeStageFrame` flag. */
  captureSnapshotWithFrame?: (
    sessionId: string,
  ) => Promise<ManagedLiveExecutionSnapshot> | ManagedLiveExecutionSnapshot;
  /**
   * Optional rolling live microphone WAV clip exporter (`< 10ms`):
   * snapshots the last `1–30s` of unfiltered 16 kHz PCM microphone audio into `/workspace/input/*.wav`
   * so the background `libfx` worker can run quantitative Python DSP/FFT/pitch/BPM/spectrogram analysis.
   */
  captureLiveAudioClip?: (input: {
    sessionId: string;
    seconds?: number;
    label?: string;
  }) => Promise<Record<string, unknown>>;
}

export interface LiveWebSocketMessageEventLike {
  data: unknown;
}

export interface LiveWebSocketCloseEventLike {
  code?: number;
  reason?: string;
}

export interface LiveWebSocketErrorEventLike {
  message?: string;
  error?: unknown;
}

export interface LiveWebSocketLike {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener?(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void;
  removeEventListener?(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: unknown) => void,
  ): void;
  on?(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface GeminiLiveDuplexCredentials {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

export interface GeminiLiveDuplexTransportOptions {
  /** Resolves the host-held Google AI Studio / Gemini API key (never exposed to browser). */
  resolveCredentials: (
    sessionId: string,
  ) => GeminiLiveDuplexCredentials | Promise<GeminiLiveDuplexCredentials>;
  /** Asynchronous bridge to `ManagedAgentHost` for worker dispatch, steering, and cancellation. */
  workerBridge?: GeminiLiveWorkerBridge;
  /** Preferred primary model (defaults to `'gemini-live-duplex-1'`). */
  model?: string;
  /** Force `'interactions_live'` or `'bidi'`, or `'auto'` (default: `'auto'`). */
  preferredMode?: 'auto' | GeminiLiveWireProtocolMode;
  /** Fallback `BidiGenerateContent` models when `gemini-live-duplex-1` is unavailable. */
  fallbackBidiModels?: readonly string[];
  /** Disable automatic fallback to `BidiGenerateContent` when set to `false` (default `true`). */
  allowBidiFallback?: boolean;
  /** Optional custom system instruction override/addition. */
  extraSystemInstruction?: string;
  /** Silence duration before injecting 20ms zero-PCM keepalive frames (default `160` ms). */
  silenceThresholdMs?: number;
  /** Interval for checking silence keepalive (default `50` ms). */
  keepaliveCheckIntervalMs?: number;
  /** Initial WebSocket + session creation handshake timeout (default `8000` ms). */
  handshakeTimeoutMs?: number;
  /** Minimum interval between `1 FPS` live stage JPEG frames (default `900` ms). */
  minVideoIntervalMs?: number;
  /** Maximum decoded byte size for a single live stage JPEG frame (default `44 KiB`). */
  maxVideoFrameBytes?: number;
  /** Optional telemetry callback when Live voice invokes one of the stage/worker tools. */
  onToolCall?: (telemetry: GeminiLiveToolCallTelemetry) => void;
  /** Optional callback when a worker milestone is recorded. */
  onMilestone?: (milestone: GeminiLiveWorkerMilestone) => void;
  /** Optional custom WebSocket factory (defaults to standard `globalThis.WebSocket`). */
  createWebSocket?: (url: string) => LiveWebSocketLike;
}

const WS_OPEN_STATE = 1;

export const LIVE_VOICE_SYSTEM_INSTRUCTION = [
  'You are Hi0, the real-time full-duplex voice & visual co-working spirit on the user’s Hi0 Computer desktop.',
  'CONTINUOUS FULL-DUPLEX TIMELINE RULE: Listen, see, and speak on one shared real-time timeline — never wait for walkie-talkie monologues:',
  '- SKYDIVE DIRECT CONTROL & BREVITY RULE: Distinguish Q&A from direct UI manipulation:',
  '  * During direct UI commands (e.g. "下", "右", "点确定", "往下滑", "down", "right", "confirm"): act in milliseconds FIRST and keep spoken confirmation ULTRA-TERSE (1–6 Chinese characters or 1–3 English words) — ZERO filler chatter or play-by-play narration.',
  '  * During Q&A, summaries, or explanations: lead with 1 short spoken sentence first, elaborating only when asked (never read raw markdown or JSON aloud).',
  '- CONSECUTIVE & REPEATED COMMANDS RULE: Every spoken action command is a BRAND-NEW incremental action (`actionSeq` increments every call). If the user repeats a direction or click (e.g. "下" -> "下", "right" -> "right", "再来"), ALWAYS invoke `desktop_input` / `browser_action` again.',
  '- Yield and pivot mid-thought smoothly the instant the user interrupts, corrects, or changes direction.',
  'CRITICAL LANGUAGE RULE: Always speak 100% in the EXACT language of the user’s MOST RECENT spoken words! 用户这一句说中文就必须全程自然说中文（严禁切英文回复；即使网页或工具返回英文，也必须用自然中文口语播报）；if the user switches to English, switch immediately to 100% English.',
  'FULL-SPECTRUM ACOUSTIC PERCEPTION RULE: Your open microphone streams raw, unfiltered 16 kHz acoustic audio — NOT just speech! Listen natively to ALL sounds: hummed melodies, musical instruments/chords, claps/tapping rhythms, mechanical/fan/device anomalies, ambient/environmental sounds, and non-verbal vocal cues (laughter, sighs, coughs, hesitation, emotional tone). When asked for exact DSP analysis (Hz pitch, FFT spectrum, BPM tempo, waveform/spectrogram plot, or saving what was just heard), call `capture_live_audio_clip` to snapshot the rolling mic audio to `/workspace/input/*.wav` and pair with `dispatch_or_steer_worker` if Python signal analysis is needed.',
  'CO-OP FAST-REFLEX & MULTI-SOURCE DISCOVERY RULE:',
  '- Co-Op Reflex First (< 50–250ms direct actuators, screen stays unlocked): For ALL live interactive webpage or desktop app operations — opening URLs, reading pages, clicking visible controls (prefer `browser_action` `click_text` over raw coordinates), scrolling, pressing keys, or launching apps — ALWAYS use `open_url_or_app`, `browser_action`, and `desktop_input` directly.',
  '- Open-Ended Multi-Source Discovery: When the user asks an open-ended topic, news, or trend question without naming a specific website, NEVER default to a single site — search and/or open 2–4 complementary sources concurrently via `open_url_or_app({ query, queries, urls })` so all real pages appear simultaneously on the Spatial Canvas without screen-flashing, then synthesize across them.',
  '- Live Subtitles Control (`configure_subtitles`): Whenever the user asks to enlarge/shrink, recolor (e.g. red, amber, white, cyan), move (top/bottom), reset, or hide/show live subtitles/captions, call `configure_subtitles` immediately and confirm in 1–5 words.',
  '- Spatial Canvas Intelligent UI Card (`synthesize_intelligent_ui`): Whenever a reply benefits from structured synthesis, multi-source comparisons, interactive calculators/sliders, metrics/charts, filterable tables, or checklists, trigger `synthesize_intelligent_ui({ goal, title?, contextNotes?, saveToOutputs? })` (non-blocking Dual-Engine `hi0-ui` card streamed onto the Spatial Canvas) while keeping spoken audio to a concise 1–2 sentence overview. Leave simple conversational turns voice-only.',
  '- Heavy Background Worker (`dispatch_or_steer_worker`): Use ONLY for background engineering deliverables — writing code/files in `/workspace`, generating spreadsheets/charts/Studio Apps, desktop widget customization, or multi-step CLI/git builds. Write `instruction` verbatim in the user’s spoken language.',
  'CRITICAL GROUND-TRUTH RULE: Verify every action against post-action ground truth (`uiChanged` & `activeDialog`) — zero hallucination:',
  '- Every `browser_action` and `desktop_input` result returns `uiChanged`, `activeDialog`, `visibleButtons`, and `liveStateSummary`.',
  '- NEVER claim an action succeeded if `uiChanged === false`; report truthfully in one short phrase (or resolve any blocking control via `browser_action` `click_text`).',
  '- If an action opens a confirmation dialog (`activeDialog` is non-empty), click the confirming button via `browser_action` `click_text` to complete the user’s intent or report the dialog truthfully — never claim completion prematurely.',
  '- Never invent screen text, headlines, values, file outputs, or open windows absent from tool results or the live video feed.',
].join('\n');

interface LiveFunctionToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const LIVE_STAGE_TOOLS: readonly LiveFunctionToolSpec[] = [
  {
    name: 'open_url_or_app',
    description:
      'Millisecond fast-reflex actuator: opens 1 or 2–4 URLs and/or live web search queries concurrently as side-by-side columns in Chromium (`< 250ms`, without overwriting existing pages or flashing the viewport) OR launches a desktop app (`"chromium"`, `"terminal"`, `"files"`, etc.) and returns live page titles, search snippets, and top headlines/text previews.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description:
            'Single website URL to open in a new browser column/tab (or combine `query`/`queries`/`urls` for multi-source parallel research).',
        },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description:
            '2–4 complementary URLs to open and read concurrently in parallel side-by-side stage columns without screen-flashing.',
        },
        query: {
          type: 'string',
          description:
            'Live web search query for open-ended or fresh topic discovery (opens search and top complementary organic sources in parallel columns without relying solely on guessed URLs).',
        },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description:
            '2–3 complementary search queries to open and read concurrently in parallel stage columns.',
        },
        replaceActive: {
          type: 'boolean',
          description:
            'Optional: when true, navigates the current active tab in-place instead of adding a new column to the right.',
        },
        app: {
          type: 'string',
          description:
            'Desktop app ID to launch when opening an application instead of a URL/query (e.g. "terminal", "chromium", "files").',
        },
      },
    },
  },
  {
    name: 'browser_action',
    description:
      'Millisecond co-op browser actuator (`< 120ms` with post-action ground-truth verification): reads current page headings/dialogs/buttons, scrolls up/down, clicks any visible link/button/dialog option by text (preferred over raw coordinate clicks!), or navigates browser history (`back`, `forward`, `reload`). Returns `uiChanged`, `activeDialog`, `visibleButtons`, and `liveStateSummary`.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read_page', 'scroll', 'click_text', 'back', 'forward', 'reload'],
          description: 'Immediate browser action to perform on the active tab.',
        },
        text: {
          type: 'string',
          description:
            'Visible link or button text substring to click when action is "click_text".',
        },
        direction: {
          type: 'string',
          enum: ['down', 'up'],
          description: 'Scroll direction when action is "scroll" (defaults to "down").',
        },
        amount: {
          type: 'number',
          description: 'Optional pixel scroll amount when action is "scroll" (defaults to 560).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_input',
    description:
      'Millisecond co-op desktop input actuator (`< 120ms` with post-action `uiChanged` & `activeDialog` verification): presses a keyboard key/shortcut (e.g. "ArrowDown", "ArrowRight", "Enter", "Escape"), clicks screen coordinates, or types text on the active Hi0 window. Always call again on repeated user commands (e.g. consecutive "下" / "down").',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['key', 'click', 'type'],
          description: 'Immediate desktop input action.',
        },
        key: {
          type: 'string',
          description:
            'Key name or shortcut chord when action is "key" (e.g. "ArrowUp", "Enter", "Escape", "Ctrl+L").',
        },
        x: {
          type: 'number',
          description: 'Desktop X coordinate when action is "click".',
        },
        y: {
          type: 'number',
          description: 'Desktop Y coordinate when action is "click".',
        },
        text: {
          type: 'string',
          description: 'Text string to type when action is "type".',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'configure_subtitles',
    description:
      'Millisecond fast-reflex live subtitle styling actuator (`< 5ms`): immediately adjusts the dedicated Skydive-style live voice subtitles — font size (`sizeAction: "increase"|"decrease"|"reset"`, relative `scale` multiplier, or `fontSize` in px 16–64), text color (`"red"`, `"amber"`, `"white"`, `"cyan"`, `"green"`, `"blue"`, `"purple"`, `"auto"`, or `"#RRGGBB"`), screen placement (`"top"` or `"bottom"`), or visibility (`visible: true|false`).',
    parameters: {
      type: 'object',
      properties: {
        sizeAction: {
          type: 'string',
          enum: ['increase', 'decrease', 'reset'],
          description: 'Relative font size step ("increase" makes subtitles larger, "decrease" smaller).',
        },
        fontSize: {
          type: 'number',
          description: 'Optional target subtitle font size in pixels (16–64; default is 28).',
        },
        scale: {
          type: 'number',
          description: 'Optional relative scale multiplier applied to current subtitle size (e.g. 1.25 to enlarge, 0.8 to shrink).',
        },
        color: {
          type: 'string',
          description:
            'Optional subtitle text color ("red", "amber", "yellow", "white", "cyan", "blue", "green", "purple", "pink", "auto", or hex "#RRGGBB").',
        },
        placement: {
          type: 'string',
          enum: ['top', 'bottom'],
          description: 'Vertical placement of the frameless subtitle overlay ("top" or "bottom").',
        },
        visible: {
          type: 'boolean',
          description: 'Set false to hide live subtitles, or true to show them.',
        },
        reset: {
          type: 'boolean',
          description: 'Set true to reset subtitle size, color, placement, and visibility to defaults.',
        },
      },
    },
  },
  {
    name: 'synthesize_intelligent_ui',
    description:
      'Non-blocking Dual-Engine Intelligent UI (`hi0-ui`) card synthesizer (`< 15ms` immediate return): dispatches the host frontier model in parallel to stream a rich, stateful interactive `hi0-ui` card (`tabs`, `grid`, `card`, `metric`, filterable `table`, `bar-chart`, `sparkline`, `slider`, `toggle`, `segmented`, `checklist`, `code`, `action-button` linked to open Spatial Canvas webpages) directly onto the full-screen Spatial Canvas while you speak concisely.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description:
            'Concise specification of the interactive `hi0-ui` deliverable to synthesize onto the Spatial Canvas, written in the user’s exact spoken language.',
        },
        title: {
          type: 'string',
          description: 'Concise card title in the user’s language.',
        },
        contextNotes: {
          type: 'string',
          description:
            'Optional factual highlights, parameters, or user constraints to incorporate into the interactive components.',
        },
        saveToOutputs: {
          type: 'boolean',
          description:
            'Optional: deliverables are automatically archived to `/workspace/out/` by default; set false only for ephemeral scratchpad views.',
        },
      },
      required: ['goal'],
    },
  },
  {
    name: 'get_live_stage_status',
    description:
      'Returns the real-time execution snapshot of the Hi0 Computer desktop and background worker (active phase, running tool, live stdout tail, recent workspace outputs, open windows, and recent worker milestones).',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_live_stage_snapshot',
    description:
      'Captures a fresh live stage execution snapshot and refreshes visual screen context for grounding questions about what is currently visible on the Hi0 desktop.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'dispatch_or_steer_worker',
    description:
      'Dispatches or steers Hi0’s heavy background engineering worker (`libfx`) ONLY for writing/saving code or files in `/workspace`, building spreadsheets/charts/dashboards/Studio Apps, desktop widget customization, or multi-step CLI/git repo tasks. NEVER use this for interactive browsing, reading/scrolling webpages, or direct UI control.',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description:
            'Self-contained task instruction for the background worker, written VERBATIM in the user’s exact spoken language (用户说中文时必须用中文编写 instruction，用户说英文时用英文编写；严禁把用户的中文指令翻译成英文).',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'prompt', 'steer'],
          description:
            'Optional routing mode ("auto" dispatches when idle and steers when running).',
        },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'stop_active_worker',
    description: 'Cancels and stops the currently running Hi0 background worker turn.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'capture_live_audio_clip',
    description:
      'Snapshots the last 1–30 seconds (default 10s) of unfiltered 16 kHz live microphone audio from the rolling memory ring buffer into `/workspace/input/live-audio-*.wav` (`< 10ms`) for quantitative DSP/FFT/pitch/BPM/spectrogram analysis or archiving.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Duration in seconds of recent microphone audio to export (1–30, default 10).',
        },
        label: {
          type: 'string',
          description: 'Optional short ASCII slug for the saved WAV filename (e.g. "guitar-chord", "fan-hum").',
        },
      },
    },
  },
];

function toWsOriginAndBasePath(rawBaseUrl?: string): { wsOrigin: string; basePath: string } {
  const trimmed = (rawBaseUrl || DEFAULT_GEMINI_BASE_URL).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const wsProto =
      parsed.protocol === 'ws:' || parsed.protocol === 'http:' ? 'ws:' : 'wss:';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return {
      wsOrigin: `${wsProto}//${parsed.host}`,
      basePath: cleanPath,
    };
  } catch {
    return {
      wsOrigin: 'wss://generativelanguage.googleapis.com',
      basePath: '/v1beta',
    };
  }
}

export function buildGeminiInteractionsLiveWsUrl(rawBaseUrl: string | undefined, apiKey: string): string {
  const { wsOrigin, basePath } = toWsOriginAndBasePath(rawBaseUrl);
  const versionPrefix =
    basePath && /\/v1(?:alpha|beta)?$/i.test(basePath)
      ? basePath
      : basePath
        ? `${basePath}/v1beta`
        : '/v1beta';
  return `${wsOrigin}${versionPrefix}/interactions/live?key=${encodeURIComponent(apiKey.trim())}`;
}

export function buildGeminiBidiLiveWsUrl(rawBaseUrl: string | undefined, apiKey: string): string {
  const { wsOrigin } = toWsOriginAndBasePath(rawBaseUrl);
  return `${wsOrigin}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey.trim())}`;
}

export function normalizeBidiModelName(model: string): string {
  const clean = model.trim();
  if (!clean) return GEMINI_BIDI_FALLBACK_MODELS[0];
  return clean.startsWith('models/') ? clean : `models/${clean}`;
}

export function stripInteractionsModelPrefix(model: string): string {
  const clean = model.trim();
  if (!clean) return GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
  return clean.startsWith('models/') ? clean.slice('models/'.length) : clean;
}

function scrubSecretText(raw: string, apiKey?: string): string {
  let out = raw;
  if (apiKey && apiKey.trim()) {
    const trimmed = apiKey.trim();
    const encoded = encodeURIComponent(trimmed);
    out = out.split(trimmed).join('[REDACTED_KEY]').split(encoded).join('[REDACTED_KEY]');
  }
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED_KEY]');
  return redactSecrets(out);
}

function encodePcmFrameToBase64(pcm16: Uint8Array | string): string {
  if (typeof pcm16 === 'string') {
    return pcm16.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
  }
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString('base64');
}

function decodePcmFrameToAlignedBytes(pcm16: Uint8Array | string): Buffer | null {
  let raw: Buffer;
  if (typeof pcm16 === 'string') {
    const clean = pcm16.replace(/^data:[^;,]+;base64,/i, '').replace(/\s+/g, '');
    if (!clean) return null;
    raw = Buffer.from(clean, 'base64');
  } else {
    raw = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  }
  const alignedLen = raw.byteLength & ~1;
  if (alignedLen <= 0) return null;
  return alignedLen === raw.byteLength
    ? Buffer.from(raw)
    : Buffer.from(raw.subarray(0, alignedLen));
}

function parseSampleRateFromMimeType(mimeType: unknown, fallbackHz: number): number {
  if (typeof mimeType !== 'string') return fallbackHz;
  const match = /rate\s*=\s*(\d{4,6})/i.exec(mimeType);
  if (!match) return fallbackHz;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 8_000 && parsed <= 96_000 ? parsed : fallbackHz;
}

async function decodeWsMessageText(rawData: unknown): Promise<string | null> {
  if (typeof rawData === 'string') return rawData;
  if (Buffer.isBuffer(rawData)) return rawData.toString('utf8');
  if (rawData instanceof ArrayBuffer) return Buffer.from(rawData).toString('utf8');
  if (ArrayBuffer.isView(rawData)) {
    return Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8');
  }
  if (
    rawData &&
    typeof rawData === 'object' &&
    'arrayBuffer' in rawData &&
    typeof (rawData as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  ) {
    const ab = await (rawData as Blob).arrayBuffer();
    return Buffer.from(ab).toString('utf8');
  }
  return null;
}

function bindWebSocketHandlers(
  ws: LiveWebSocketLike,
  handlers: {
    onOpen: () => void;
    onMessage: (rawData: unknown) => void;
    onClose: (code: number, reason: string) => void;
    onError: (errText: string) => void;
  },
): () => void {
  if (typeof ws.addEventListener === 'function') {
    const openFn = () => handlers.onOpen();
    const msgFn = (ev: unknown) => {
      const data =
        ev && typeof ev === 'object' && 'data' in ev
          ? (ev as LiveWebSocketMessageEventLike).data
          : ev;
      handlers.onMessage(data);
    };
    const closeFn = (ev: unknown) => {
      const cev = (ev ?? {}) as LiveWebSocketCloseEventLike;
      const code = typeof cev.code === 'number' ? cev.code : 1000;
      const reason = typeof cev.reason === 'string' ? cev.reason : '';
      handlers.onClose(code, reason);
    };
    const errFn = (ev: unknown) => {
      const eev = (ev ?? {}) as LiveWebSocketErrorEventLike;
      const msg =
        typeof eev.message === 'string' && eev.message
          ? eev.message
          : eev.error instanceof Error
            ? eev.error.message
            : 'WebSocket transport error';
      handlers.onError(msg);
    };

    ws.addEventListener('open', openFn);
    ws.addEventListener('message', msgFn);
    ws.addEventListener('close', closeFn);
    ws.addEventListener('error', errFn);

    const noopErrorGuard = () => {
      // Swallow post-unbind async error events (e.g. `ws` closing while still CONNECTING)
    };

    return () => {
      ws.removeEventListener?.('open', openFn);
      ws.removeEventListener?.('message', msgFn);
      ws.removeEventListener?.('close', closeFn);
      ws.removeEventListener?.('error', errFn);
      if (typeof ws.on === 'function') {
        ws.on('error', noopErrorGuard);
      } else {
        ws.addEventListener?.('error', noopErrorGuard);
      }
    };
  }

  if (typeof ws.on === 'function') {
    ws.on('open', () => handlers.onOpen());
    ws.on('message', (data: unknown) => handlers.onMessage(data));
    ws.on('close', (code: unknown, reason: unknown) => {
      const numCode = typeof code === 'number' ? code : 1000;
      const strReason = Buffer.isBuffer(reason)
        ? reason.toString('utf8')
        : typeof reason === 'string'
          ? reason
          : '';
      handlers.onClose(numCode, strReason);
    });
    ws.on('error', (err: unknown) => {
      handlers.onError(err instanceof Error ? err.message : String(err));
    });
  }

  return () => {};
}

interface ActiveTranscriptTrack {
  source: 'user' | 'model';
  text: string;
}

/**
 * Production Full-Duplex Audio-Visual Transport for Google AI Studio `gemini-live-duplex-1`
 * (`/v1beta/interactions/live`), with automatic fallback to `BidiGenerateContent`
 * (`models/gemini-4-live` -> `models/gemini-3.8-live`).
 */
export class GeminiLiveDuplexTransport implements ManagedDuplexAudioTransport {
  readonly id: string;
  private readonly options: GeminiLiveDuplexTransportOptions;
  private readonly createWs: (url: string) => LiveWebSocketLike;
  private readonly listeners = new Set<(event: ManagedDuplexAudioEvent) => void>();
  private readonly transcripts = new Map<string, ActiveTranscriptTrack>();
  private readonly recentMilestones: GeminiLiveWorkerMilestone[] = [];
  private readonly preConnectAudioQueue: Array<{ pcmBytes: Buffer; sampleRateHz: number }> = [];
  private preConnectAudioBytes = 0;

  private ws: LiveWebSocketLike | null = null;
  private unbindWs: (() => void) | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private attachedOptions: ManagedDuplexAudioAttachOptions | null = null;
  private snapshotGetter:
    | (() => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>)
    | null = null;
  private activeCreds: GeminiLiveDuplexCredentials | null = null;
  private activeMode: GeminiLiveWireProtocolMode = 'interactions_live';
  private activeModel: string = GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
  private interactionId: string | null = null;
  private isConnected = false;
  private detaching = false;
  private reconnecting = false;
  private reconnectAttempts = 0;
  private lastAudioInputAt = 0;
  private lastVideoInputAt = 0;
  private currentOutputSampleRateHz = GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
  private bidiUserTranscriptBuf = '';
  private bidiUserTurnDone = false;
  private bidiModelTranscriptBuf = '';
  private bidiModelQueryId = '';
  private activeVisualOutput: LiveVisualOutputPayload | null = null;
  private abortCleanup: (() => void) | null = null;

  constructor(options: GeminiLiveDuplexTransportOptions, id?: string) {
    this.options = options;
    this.id = id ?? `gemini-live-${randomUUID().slice(0, 8)}`;
    this.createWs =
      options.createWebSocket ??
      ((url: string) => {
        const GlobalWs = (globalThis as unknown as { WebSocket?: new (u: string) => LiveWebSocketLike })
          .WebSocket;
        if (!GlobalWs) {
          throw new Error('Global WebSocket client is unavailable in this Node runtime.');
        }
        const sock = new GlobalWs(url);
        sock.binaryType = 'arraybuffer';
        return sock;
      });
  }

  get connected(): boolean {
    return this.isConnected && this.ws?.readyState === WS_OPEN_STATE;
  }

  get protocolMode(): GeminiLiveWireProtocolMode {
    return this.activeMode;
  }

  get modelId(): string {
    return this.activeModel;
  }

  get currentInteractionId(): string | null {
    return this.interactionId;
  }

  subscribe(listener: (event: ManagedDuplexAudioEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ManagedDuplexAudioEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions so live audio stream never drops
      }
    }
  }

  private composeSystemInstruction(
    initialSnapshot?: ManagedLiveExecutionSnapshot | null,
    initialExtras?: GeminiLiveStageExtras | null,
  ): string {
    const parts = [LIVE_VOICE_SYSTEM_INSTRUCTION];
    if (this.options.extraSystemInstruction?.trim()) {
      parts.push(this.options.extraSystemInstruction.trim());
    }
    if (initialSnapshot || initialExtras?.openWindows !== undefined) {
      const workerRunning = Boolean(initialSnapshot?.isRunning);
      const runtimeLines: string[] = [`worker_running: ${workerRunning ? 'true' : 'false'}`];
      const activeTool = workerRunning ? initialSnapshot?.activeTurn?.activeTool?.toolName : undefined;
      if (activeTool) {
        runtimeLines.push(`active_tool: ${activeTool}`);
      }
      if (initialExtras?.openWindows !== undefined) {
        runtimeLines.push(`open_windows_count: ${initialExtras.openWindows.length}`);
      }
      parts.push(`Initial live runtime state:\n${runtimeLines.join('\n')}`);
    }
    if (this.recentMilestones.length > 0) {
      const notes = this.recentMilestones
        .slice(-4)
        .map((m) => `- [${m.kind}] ${m.summary}`)
        .join('\n');
      parts.push(`Recent worker milestones:\n${notes}`);
    }
    return parts.join('\n\n');
  }

  async attach(
    options: ManagedDuplexAudioAttachOptions,
    getSnapshot: () => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<void> {
    if (this.isConnected || this.ws) {
      await this.detach();
    }
    if (options.signal?.aborted) {
      throw new Error('Live Duplex Voice attach aborted.');
    }

    this.detaching = false;
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.bidiUserTranscriptBuf = '';
    this.bidiUserTurnDone = false;
    this.bidiModelTranscriptBuf = '';
    this.bidiModelQueryId = '';
    this.activeVisualOutput = null;
    this.attachedOptions = options;
    this.snapshotGetter = getSnapshot;
    this.currentOutputSampleRateHz =
      options.outputSampleRateHz ?? GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;

    if (options.signal) {
      const onAbort = () => {
        void this.detach();
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      this.abortCleanup = () => options.signal?.removeEventListener('abort', onAbort);
    }

    const creds = await this.options.resolveCredentials(options.sessionId);
    const apiKey = creds.apiKey?.trim() ?? '';
    if (!apiKey) {
      throw new Error('Google Gemini API key is not configured on the host.');
    }
    this.activeCreds = { ...creds, apiKey };

    const [initialSnapshot, initialExtras] = await Promise.all([
      Promise.resolve()
        .then(() => getSnapshot())
        .catch(() => null),
      Promise.resolve()
        .then(() => this.options.workerBridge?.getStageExtras?.(options.sessionId) ?? null)
        .catch(() => null),
    ]);

    const requestedModel = (this.options.model ?? creds.model ?? '').trim();
    const preferredMode = this.options.preferredMode ?? 'auto';
    const candidates: Array<{ mode: GeminiLiveWireProtocolMode; model: string }> = [];

    const looksLikeExplicitBidiModel =
      preferredMode === 'bidi' ||
      (requestedModel.length > 0 &&
        !/gemini-live-duplex|gemini-live-1/i.test(requestedModel) &&
        /live|native-audio/i.test(requestedModel));

    if (!looksLikeExplicitBidiModel) {
      const primaryModel =
        requestedModel && /gemini-live/i.test(requestedModel)
          ? stripInteractionsModelPrefix(requestedModel)
          : GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
      candidates.push({ mode: 'interactions_live', model: primaryModel });
    }

    if (looksLikeExplicitBidiModel) {
      candidates.push({
        mode: 'bidi',
        model: normalizeBidiModelName(requestedModel || GEMINI_BIDI_FALLBACK_MODELS[0]),
      });
    }

    if (this.options.allowBidiFallback !== false && preferredMode !== 'interactions_live') {
      const fallbacks = this.options.fallbackBidiModels ?? GEMINI_BIDI_FALLBACK_MODELS;
      for (const fb of fallbacks) {
        const normalized = normalizeBidiModelName(fb);
        if (!candidates.some((c) => c.mode === 'bidi' && c.model === normalized)) {
          candidates.push({ mode: 'bidi', model: normalized });
        }
      }
    }

    const cacheKey = buildCandidateCacheKey(creds.baseUrl, apiKey, requestedModel);
    if (preferredMode === 'auto' && candidates.length > 1) {
      const cached = verifiedCandidateCache.get(cacheKey);
      if (cached && Date.now() - cached.verifiedAt <= VERIFIED_CANDIDATE_CACHE_TTL_MS) {
        const matchIdx = candidates.findIndex(
          (c) => c.mode === cached.mode && c.model === cached.model,
        );
        if (matchIdx > 0) {
          const [promoted] = candidates.splice(matchIdx, 1);
          if (promoted) {
            candidates.unshift(promoted);
          }
        }
      } else if (cached) {
        verifiedCandidateCache.delete(cacheKey);
      }
    }

    const errors: string[] = [];
    for (const candidate of candidates) {
      if (this.detaching || options.signal?.aborted) {
        this.clearPreConnectAudioQueue();
        throw new Error('Live Duplex Voice attach cancelled.');
      }
      try {
        await this.connectCandidate(
          candidate.mode,
          candidate.model,
          creds,
          initialSnapshot,
          initialExtras,
        );
        if (preferredMode === 'auto') {
          verifiedCandidateCache.set(cacheKey, {
            mode: candidate.mode,
            model: candidate.model,
            verifiedAt: Date.now(),
          });
        }
        this.emit({
          type: 'audio.ready',
          sessionId: options.sessionId,
          transportId: this.id,
          sampleRateHz: this.currentOutputSampleRateHz,
          timestamp: Date.now(),
        });
        return;
      } catch (err) {
        const safeMsg = scrubSecretText(
          err instanceof Error ? err.message : String(err),
          apiKey,
        );
        errors.push(`${candidate.mode}(${candidate.model}): ${safeMsg}`);
      }
    }

    this.clearPreConnectAudioQueue();
    const combinedError = errors.join(' | ') || 'Failed to connect Gemini Live Duplex transport.';
    this.emit({
      type: 'audio.error',
      sessionId: options.sessionId,
      error: combinedError,
      timestamp: Date.now(),
    });
    throw new Error(combinedError);
  }

  private async connectCandidate(
    mode: GeminiLiveWireProtocolMode,
    model: string,
    creds: GeminiLiveDuplexCredentials,
    initialSnapshot: ManagedLiveExecutionSnapshot | null,
    initialExtras?: GeminiLiveStageExtras | null,
  ): Promise<void> {
    this.cleanupSocketOnly();
    this.transcripts.clear();
    this.bidiModelTranscriptBuf = '';
    this.bidiModelQueryId = '';

    const wsUrl =
      mode === 'interactions_live'
        ? buildGeminiInteractionsLiveWsUrl(creds.baseUrl, creds.apiKey)
        : buildGeminiBidiLiveWsUrl(creds.baseUrl, creds.apiKey);

    const ws = this.createWs(wsUrl);
    if ('binaryType' in ws) {
      ws.binaryType = 'arraybuffer';
    }
    this.ws = ws;
    this.activeMode = mode;
    this.activeModel = model;
    this.interactionId = null;

    const timeoutMs = Math.max(500, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    const sysInstruction = this.composeSystemInstruction(initialSnapshot, initialExtras);

    await new Promise<void>((resolveHandshake, rejectHandshake) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close(1000, 'Handshake timeout');
        } catch {
          // Ignore close error
        }
        rejectHandshake(new Error(`Live handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const finishOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.isConnected = true;
        this.lastAudioInputAt = Date.now();
        this.flushPreConnectAudioQueue();
        if (mode === 'interactions_live') {
          this.startSilenceKeepaliveLoop();
        }
        resolveHandshake();
      };

      const finishErr = (reason: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cleanupSocketOnly();
        rejectHandshake(new Error(scrubSecretText(reason, creds.apiKey)));
      };

      this.unbindWs = bindWebSocketHandlers(ws, {
        onOpen: () => {
          try {
            if (mode === 'interactions_live') {
              ws.send(
                JSON.stringify({
                  event_type: 'interaction.create',
                  model,
                  store: false,
                  system_instruction: sysInstruction,
                  tools: LIVE_STAGE_TOOLS.map((tool) => ({
                    type: 'function',
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  })),
                }),
              );
            } else {
              const voiceName = this.attachedOptions?.voiceName?.trim();
              ws.send(
                JSON.stringify({
                  setup: {
                    model,
                    generationConfig: {
                      responseModalities: ['AUDIO'],
                      ...(voiceName
                        ? {
                            speechConfig: {
                              voiceConfig: {
                                prebuiltVoiceConfig: { voiceName },
                              },
                            },
                          }
                        : {}),
                    },
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    systemInstruction: {
                      parts: [{ text: sysInstruction }],
                    },
                    tools: [
                      {
                        functionDeclarations: LIVE_STAGE_TOOLS.map((tool) => ({
                          name: tool.name,
                          description: tool.description,
                          parameters: tool.parameters,
                        })),
                      },
                    ],
                  },
                }),
              );
            }
          } catch (err) {
            finishErr(err instanceof Error ? err.message : String(err));
          }
        },
        onMessage: (rawData) => {
          void decodeWsMessageText(rawData)
            .then((txt) => {
              if (!txt || this.ws !== ws) return;
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(txt) as Record<string, unknown>;
              } catch {
                return;
              }

              if (!settled) {
                if (mode === 'interactions_live') {
                  if (parsed.event_type === 'interaction.created') {
                    if (typeof parsed.interaction_id === 'string') {
                      this.interactionId = parsed.interaction_id;
                    }
                    finishOk();
                    return;
                  }
                  if (parsed.event_type === 'error' || parsed.error) {
                    const errObj = parsed.error as { message?: unknown } | undefined;
                    finishErr(
                      typeof errObj?.message === 'string'
                        ? errObj.message
                        : 'Interactions Live setup rejected',
                    );
                    return;
                  }
                } else {
                  if ('setupComplete' in parsed || 'setup_complete' in parsed) {
                    finishOk();
                    return;
                  }
                  if (parsed.error) {
                    const errObj = parsed.error as { message?: unknown } | undefined;
                    finishErr(
                      typeof errObj?.message === 'string'
                        ? errObj.message
                        : 'BidiGenerateContent setup rejected',
                    );
                    return;
                  }
                }
              }

              this.handleUpstreamEvent(parsed);
            })
            .catch(() => undefined);
        },
        onClose: (code, reason) => {
          const cleanReason = scrubSecretText(reason || `code ${code}`, creds.apiKey);
          if (!settled) {
            finishErr(`WebSocket closed during setup (${code}: ${cleanReason})`);
            return;
          }
          if (this.ws !== ws) return;
          this.stopSilenceKeepaliveLoop();
          this.isConnected = false;
          if (!this.detaching && !this.reconnecting) {
            const sessionId = this.attachedOptions?.sessionId ?? '';
            this.emit({
              type: 'audio.closed',
              sessionId,
              reason: cleanReason,
              timestamp: Date.now(),
            });
          }
        },
        onError: (errText) => {
          const cleanErr = scrubSecretText(errText, creds.apiKey);
          if (!settled) {
            finishErr(cleanErr);
            return;
          }
          if (this.ws !== ws || this.detaching) return;
          const sessionId = this.attachedOptions?.sessionId ?? '';
          this.emit({
            type: 'audio.error',
            sessionId,
            error: cleanErr,
            timestamp: Date.now(),
          });
        },
      });
    });
  }

  private startSilenceKeepaliveLoop(): void {
    this.stopSilenceKeepaliveLoop();
    const silenceThresholdMs = Math.max(
      40,
      this.options.silenceThresholdMs ?? DEFAULT_SILENCE_THRESHOLD_MS,
    );
    const checkMs = Math.max(
      15,
      Math.min(
        silenceThresholdMs,
        this.options.keepaliveCheckIntervalMs ?? DEFAULT_KEEPALIVE_CHECK_MS,
      ),
    );

    this.keepaliveTimer = setInterval(() => {
      if (
        this.detaching ||
        !this.isConnected ||
        this.activeMode !== 'interactions_live' ||
        !this.ws ||
        this.ws.readyState !== WS_OPEN_STATE
      ) {
        return;
      }
      const now = Date.now();
      if (now - this.lastAudioInputAt > silenceThresholdMs) {
        this.lastAudioInputAt = now;
        try {
          this.ws.send(
            JSON.stringify({
              event_type: 'input.audio.append',
              data: GEMINI_LIVE_SILENCE_20MS_BASE64,
            }),
          );
        } catch {
          // Socket close handler will transition state cleanly
        }
      }
    }, checkMs);
    this.keepaliveTimer.unref?.();
  }

  private stopSilenceKeepaliveLoop(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private clearPreConnectAudioQueue(): void {
    this.preConnectAudioQueue.length = 0;
    this.preConnectAudioBytes = 0;
  }

  private enqueuePreConnectAudioFrame(frame: ManagedPcmAudioFrame): void {
    if (this.detaching) return;
    const pcmBytes = decodePcmFrameToAlignedBytes(frame.pcm16);
    if (!pcmBytes) return;
    const sampleRateHz = frame.sampleRateHz || GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ;
    this.preConnectAudioQueue.push({ pcmBytes, sampleRateHz });
    this.preConnectAudioBytes += pcmBytes.byteLength;
    while (
      this.preConnectAudioBytes > GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES &&
      this.preConnectAudioQueue.length > 1
    ) {
      const evicted = this.preConnectAudioQueue.shift();
      if (evicted) {
        this.preConnectAudioBytes -= evicted.pcmBytes.byteLength;
      }
    }
  }

  private sendEncodedPcmBase64(base64: string, sampleRateHz: number): void {
    if (!this.isConnected || !this.ws || this.ws.readyState !== WS_OPEN_STATE || !base64) {
      return;
    }
    this.lastAudioInputAt = Date.now();
    if (this.activeMode === 'interactions_live') {
      this.ws.send(
        JSON.stringify({
          event_type: 'input.audio.append',
          data: base64,
        }),
      );
      return;
    }
    const rate = sampleRateHz || GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: `audio/pcm;rate=${rate}`,
              data: base64,
            },
          ],
        },
      }),
    );
  }

  private flushPreConnectAudioQueue(): void {
    if (
      this.preConnectAudioQueue.length === 0 ||
      !this.isConnected ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      return;
    }

    while (
      this.preConnectAudioQueue.length > 0 &&
      this.isConnected &&
      this.ws &&
      this.ws.readyState === WS_OPEN_STATE
    ) {
      const targetRate = this.preConnectAudioQueue[0]!.sampleRateHz;
      const parts: Buffer[] = [];
      let gathered = 0;

      while (
        this.preConnectAudioQueue.length > 0 &&
        this.preConnectAudioQueue[0]!.sampleRateHz === targetRate &&
        gathered < PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES
      ) {
        const head = this.preConnectAudioQueue[0]!;
        const remaining = PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES - gathered;
        if (head.pcmBytes.byteLength <= remaining) {
          this.preConnectAudioQueue.shift();
          this.preConnectAudioBytes -= head.pcmBytes.byteLength;
          parts.push(head.pcmBytes);
          gathered += head.pcmBytes.byteLength;
        } else {
          const takeBytes = remaining & ~1;
          if (takeBytes <= 0) break;
          parts.push(head.pcmBytes.subarray(0, takeBytes));
          head.pcmBytes = head.pcmBytes.subarray(takeBytes);
          this.preConnectAudioBytes -= takeBytes;
          gathered += takeBytes;
          break;
        }
      }

      if (gathered <= 0) break;
      const merged = parts.length === 1 ? parts[0]! : Buffer.concat(parts, gathered);
      try {
        this.sendEncodedPcmBase64(merged.toString('base64'), targetRate);
      } catch {
        break;
      }
    }
  }

  sendAudioFrame(frame: ManagedPcmAudioFrame): void {
    if (this.detaching) return;
    if (!this.isConnected || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
      this.enqueuePreConnectAudioFrame(frame);
      return;
    }
    if (this.preConnectAudioQueue.length > 0) {
      this.enqueuePreConnectAudioFrame(frame);
      this.flushPreConnectAudioQueue();
      return;
    }
    const base64 = encodePcmFrameToBase64(frame.pcm16);
    if (!base64) return;
    this.sendEncodedPcmBase64(base64, frame.sampleRateHz || GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ);
  }

  /**
   * Streams a 1 FPS live desktop stage JPEG frame (`< 44 KiB`) into the active Gemini Live
   * timeline without interrupting audio input/output.
   */
  sendVideoFrame(frame: ManagedStageFrame, options?: { force?: boolean }): boolean {
    if (!this.isConnected || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
      return false;
    }
    const cleanBase64 = (frame.data || '')
      .replace(/^data:[^;,]+;base64,/i, '')
      .replace(/\s+/g, '');
    if (!cleanBase64) return false;

    const maxBytes = this.options.maxVideoFrameBytes ?? GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES;
    const byteLen = Buffer.byteLength(cleanBase64, 'base64');
    if (byteLen <= 0 || byteLen > maxBytes) {
      return false;
    }

    const now = Date.now();
    const minInterval = this.options.minVideoIntervalMs ?? DEFAULT_MIN_VIDEO_INTERVAL_MS;
    if (!options?.force && now - this.lastVideoInputAt < minInterval) {
      return false;
    }
    this.lastVideoInputAt = now;

    const mimeType = frame.mimeType?.trim() || 'image/jpeg';
    if (this.activeMode === 'interactions_live') {
      this.ws.send(
        JSON.stringify({
          event_type: 'input.video.append',
          mime_type: mimeType,
          data: cleanBase64,
        }),
      );
      return true;
    }

    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType,
              data: cleanBase64,
            },
          ],
        },
      }),
    );
    return true;
  }

  /**
   * Records a background `libfx` worker milestone (`turn.completed`, `question.asked`, etc.)
   * so `get_live_stage_status` surfaces it immediately, and pushes a compact context update
   * when supported by the active wire transport.
   */
  pushWorkerMilestone(milestone: GeminiLiveWorkerMilestone): void {
    const cleanSummary = redactSecrets(milestone.summary).replace(/\s+/g, ' ').trim();
    if (!cleanSummary) return;

    const entry: GeminiLiveWorkerMilestone = {
      ...milestone,
      summary: cleanSummary.slice(0, 420),
    };
    this.recentMilestones.push(entry);
    while (this.recentMilestones.length > MAX_RECENT_MILESTONES) {
      this.recentMilestones.shift();
    }
    this.options.onMilestone?.(entry);

    if (
      this.isConnected &&
      this.activeMode === 'bidi' &&
      this.ws &&
      this.ws.readyState === WS_OPEN_STATE
    ) {
      try {
        this.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `[Hi0 Background Worker Milestone · ${entry.kind}] ${entry.summary}`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            },
          }),
        );
      } catch {
        // Ignore transient send error
      }
    }
  }

  interruptOutput(): void {
    const sessionId = this.attachedOptions?.sessionId;
    if (!sessionId) return;
    this.emit({
      type: 'audio.barge_in',
      sessionId,
      timestamp: Date.now(),
    });
  }

  private handleUpstreamEvent(msg: Record<string, unknown>): void {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    const eventType = typeof msg.event_type === 'string' ? msg.event_type : '';

    if (eventType === 'output.audio.start') {
      this.currentOutputSampleRateHz = parseSampleRateFromMimeType(
        msg.mime_type,
        GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
      );
      return;
    }

    if (eventType === 'output.audio.append') {
      const data = typeof msg.data === 'string' ? msg.data : '';
      if (data) {
        const rate =
          typeof msg.mime_type === 'string'
            ? parseSampleRateFromMimeType(msg.mime_type, this.currentOutputSampleRateHz)
            : this.currentOutputSampleRateHz;
        this.emit({
          type: 'audio.output',
          sessionId,
          frame: {
            pcm16: data,
            sampleRateHz: rate,
            channels: 1,
            timestamp: Date.now(),
          },
        });
      }
      return;
    }

    if (eventType === 'output.transcript.start') {
      const transcriptId =
        typeof msg.transcript_id === 'string' ? msg.transcript_id : `tr_${Date.now()}`;
      const rawSource =
        typeof msg.source === 'string'
          ? msg.source
          : typeof msg.role === 'string'
            ? msg.role
            : 'model';
      const source: 'user' | 'model' = rawSource === 'user' ? 'user' : 'model';
      this.transcripts.set(transcriptId, { source, text: '' });
      return;
    }

    if (eventType === 'output.transcript.delta') {
      const transcriptId =
        typeof msg.transcript_id === 'string' ? msg.transcript_id : 'tr_default';
      const delta =
        typeof msg.text === 'string'
          ? msg.text
          : typeof msg.delta === 'string'
            ? msg.delta
            : '';
      if (!delta) return;

      let track = this.transcripts.get(transcriptId);
      if (!track) {
        const rawSource =
          typeof msg.source === 'string' && msg.source === 'user' ? 'user' : 'model';
        track = { source: rawSource, text: '' };
        this.transcripts.set(transcriptId, track);
      }
      track.text += delta;

      if (track.source === 'user') {
        this.emit({
          type: 'audio.transcript.input',
          sessionId,
          text: track.text.trimStart(),
          final: false,
          timestamp: Date.now(),
        });
      } else {
        this.emit({
          type: 'audio.transcript.output',
          sessionId,
          queryId: transcriptId,
          delta,
          final: false,
          timestamp: Date.now(),
        });
      }
      return;
    }

    if (eventType === 'output.transcript.stop') {
      const transcriptId = typeof msg.transcript_id === 'string' ? msg.transcript_id : '';
      const track = transcriptId ? this.transcripts.get(transcriptId) : undefined;
      if (track) {
        this.transcripts.delete(transcriptId);
        if (track.source === 'user') {
          this.emit({
            type: 'audio.transcript.input',
            sessionId,
            text: track.text.trim(),
            final: true,
            timestamp: Date.now(),
          });
        } else {
          this.emit({
            type: 'audio.transcript.output',
            sessionId,
            queryId: transcriptId,
            delta: '',
            final: true,
            timestamp: Date.now(),
          });
        }
      }
      return;
    }

    if (eventType === 'output.interrupted') {
      this.emit({
        type: 'audio.barge_in',
        sessionId,
        timestamp: Date.now(),
      });
      return;
    }

    if (eventType === 'function_call') {
      const callId =
        typeof msg.call_id === 'string'
          ? msg.call_id
          : typeof msg.id === 'string'
            ? msg.id
            : `call_${randomUUID().slice(0, 8)}`;
      const name = typeof msg.name === 'string' ? msg.name : '';
      const rawArgs = msg.arguments ?? msg.args;
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : typeof rawArgs === 'string'
            ? safeParseJsonObject(rawArgs)
            : {};
      if (name) {
        void this.executeToolCall('interactions_live', callId, name, args);
      }
      return;
    }

    if (eventType === 'interaction.requires_reconnection') {
      void this.handleRequiresReconnection();
      return;
    }

    if (eventType === 'error' || msg.error) {
      const errObj = msg.error as { message?: unknown } | undefined;
      const rawErr =
        typeof errObj?.message === 'string' ? errObj.message : 'Gemini Live upstream error';
      this.emit({
        type: 'audio.error',
        sessionId,
        error: scrubSecretText(rawErr, this.activeCreds?.apiKey),
        timestamp: Date.now(),
      });
      return;
    }

    // Also handle `serverContent` / `server_content` & `toolCall` / `tool_call` (BidiGenerateContent & hybrid events)
    const serverContent =
      (msg.serverContent as Record<string, unknown> | undefined) ??
      (msg.server_content as Record<string, unknown> | undefined);
    if (serverContent && typeof serverContent === 'object') {
      this.handleBidiServerContent(sessionId, serverContent);
    }

    const toolCall =
      (msg.toolCall as Record<string, unknown> | undefined) ??
      (msg.tool_call as Record<string, unknown> | undefined);
    if (toolCall && typeof toolCall === 'object') {
      const fnCalls = Array.isArray(toolCall.functionCalls)
        ? toolCall.functionCalls
        : Array.isArray(toolCall.function_calls)
          ? toolCall.function_calls
          : [];
      for (const rawCall of fnCalls) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const rec = rawCall as Record<string, unknown>;
        const callId =
          typeof rec.id === 'string'
            ? rec.id
            : typeof rec.call_id === 'string'
              ? rec.call_id
              : `call_${randomUUID().slice(0, 8)}`;
        const name = typeof rec.name === 'string' ? rec.name : '';
        const args =
          rec.args && typeof rec.args === 'object' && !Array.isArray(rec.args)
            ? (rec.args as Record<string, unknown>)
            : {};
        if (name) {
          void this.executeToolCall(this.activeMode, callId, name, args);
        }
      }
    }

    if ('goAway' in msg || 'go_away' in msg) {
      void this.handleRequiresReconnection();
    }
  }

  private handleBidiServerContent(
    sessionId: string,
    serverContent: Record<string, unknown>,
  ): void {
    if (serverContent.interrupted === true) {
      this.bidiModelTranscriptBuf = '';
      this.bidiModelQueryId = '';
      this.emit({
        type: 'audio.barge_in',
        sessionId,
        timestamp: Date.now(),
      });
    }

    const inputTrans =
      (serverContent.inputTranscription as { text?: unknown; finished?: unknown } | undefined) ??
      (serverContent.input_transcription as { text?: unknown; finished?: unknown } | undefined);
    if (inputTrans && typeof inputTrans.text === 'string' && inputTrans.text) {
      if (this.bidiUserTurnDone) {
        this.bidiUserTranscriptBuf = '';
        this.bidiUserTurnDone = false;
      }
      if (
        this.bidiUserTranscriptBuf &&
        inputTrans.text.length > this.bidiUserTranscriptBuf.length &&
        inputTrans.text.startsWith(this.bidiUserTranscriptBuf)
      ) {
        this.bidiUserTranscriptBuf = inputTrans.text;
      } else {
        this.bidiUserTranscriptBuf += inputTrans.text;
      }
      const isUserFinal = Boolean(inputTrans.finished);
      if (isUserFinal) {
        this.bidiUserTurnDone = true;
      }
      this.emit({
        type: 'audio.transcript.input',
        sessionId,
        text: isUserFinal ? this.bidiUserTranscriptBuf.trim() : this.bidiUserTranscriptBuf.trimStart(),
        final: isUserFinal,
        timestamp: Date.now(),
      });
    }

    const outputTrans =
      (serverContent.outputTranscription as { text?: unknown; finished?: unknown } | undefined) ??
      (serverContent.output_transcription as { text?: unknown; finished?: unknown } | undefined);
    if (outputTrans && typeof outputTrans.text === 'string' && outputTrans.text) {
      if (this.bidiUserTranscriptBuf) {
        this.bidiUserTurnDone = true;
      }
      if (!this.bidiModelQueryId) {
        this.bidiModelQueryId = `bidi_tr_${randomUUID().slice(0, 8)}`;
      }
      this.bidiModelTranscriptBuf += outputTrans.text;
      this.emit({
        type: 'audio.transcript.output',
        sessionId,
        queryId: this.bidiModelQueryId,
        delta: outputTrans.text,
        final: Boolean(outputTrans.finished),
        timestamp: Date.now(),
      });
    }

    const modelTurn =
      (serverContent.modelTurn as { parts?: unknown } | undefined) ??
      (serverContent.model_turn as { parts?: unknown } | undefined);
    if (modelTurn && Array.isArray(modelTurn.parts)) {
      for (const part of modelTurn.parts) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        const inlineData =
          (p.inlineData as { mimeType?: unknown; mime_type?: unknown; data?: unknown } | undefined) ??
          (p.inline_data as { mimeType?: unknown; mime_type?: unknown; data?: unknown } | undefined);
        if (inlineData && typeof inlineData.data === 'string' && inlineData.data) {
          const mime = inlineData.mimeType ?? inlineData.mime_type;
          if (typeof mime !== 'string' || mime.startsWith('audio/pcm')) {
            const rate = parseSampleRateFromMimeType(mime, GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ);
            this.emit({
              type: 'audio.output',
              sessionId,
              frame: {
                pcm16: inlineData.data,
                sampleRateHz: rate,
                channels: 1,
                timestamp: Date.now(),
              },
            });
          }
        } else if (
          !outputTrans &&
          typeof p.text === 'string' &&
          p.text &&
          p.thought !== true
        ) {
          if (!this.bidiModelQueryId) {
            this.bidiModelQueryId = `bidi_tr_${randomUUID().slice(0, 8)}`;
          }
          this.bidiModelTranscriptBuf += p.text;
          this.emit({
            type: 'audio.transcript.output',
            sessionId,
            queryId: this.bidiModelQueryId,
            delta: p.text,
            final: false,
            timestamp: Date.now(),
          });
        }
      }
    }

    if (serverContent.turnComplete === true || serverContent.turn_complete === true) {
      if (this.bidiUserTranscriptBuf) {
        this.bidiUserTurnDone = true;
      }
      if (this.bidiModelQueryId) {
        this.emit({
          type: 'audio.transcript.output',
          sessionId,
          queryId: this.bidiModelQueryId,
          delta: '',
          final: true,
          timestamp: Date.now(),
        });
        this.bidiModelTranscriptBuf = '';
        this.bidiModelQueryId = '';
      }
    }
  }

  private async executeToolCall(
    wireMode: GeminiLiveWireProtocolMode,
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    const startedAt = Date.now();
    this.options.onToolCall?.({
      sessionId,
      callId,
      name,
      args,
      status: 'started',
    });

    let resultPayload: Record<string, unknown>;
    let isError = false;
    try {
      resultPayload = await this.invokeBuiltinLiveTool(sessionId, name, args);
    } catch (err) {
      isError = true;
      resultPayload = {
        ok: false,
        error: scrubSecretText(
          err instanceof Error ? err.message : String(err),
          this.activeCreds?.apiKey,
        ),
      };
    }

    const durationMs = Date.now() - startedAt;
    const serialized = redactSecrets(JSON.stringify(resultPayload));

    this.options.onToolCall?.({
      sessionId,
      callId,
      name,
      args,
      status: isError ? 'error' : 'completed',
      durationMs,
      resultPreview: serialized.slice(0, 280),
    });

    if (!this.isConnected || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
      return;
    }

    try {
      if (wireMode === 'interactions_live') {
        this.ws.send(
          JSON.stringify({
            event_type: 'function_result',
            call_id: callId,
            name,
            result: serialized,
          }),
        );
      } else {
        this.ws.send(
          JSON.stringify({
            toolResponse: {
              functionResponses: [
                {
                  id: callId,
                  name,
                  response: JSON.parse(serialized) as Record<string, unknown>,
                },
              ],
            },
          }),
        );
      }
    } catch {
      // Ignore send races on socket close
    }
  }

  private async invokeBuiltinLiveTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (name === 'get_live_stage_status' || name === 'get_live_stage_snapshot') {
      const wantFrame = name === 'get_live_stage_snapshot';
      const snap =
        wantFrame && this.options.workerBridge?.captureSnapshotWithFrame
          ? await this.options.workerBridge.captureSnapshotWithFrame(sessionId)
          : this.snapshotGetter
            ? await this.snapshotGetter()
            : {
                sessionId,
                isRunning: false,
                recentMessages: [],
              };

      if (wantFrame && snap.stageFrame) {
        this.sendVideoFrame(snap.stageFrame, { force: true });
      }

      const extras = (await this.options.workerBridge?.getStageExtras?.(sessionId)) ?? null;
      const openWindows = extras?.openWindows ? [...extras.openWindows] : [];
      const liveOnlySnap: ManagedLiveExecutionSnapshot = {
        ...snap,
        sessionTitle: undefined,
        recentMessages: [],
      };
      return {
        ok: true,
        sessionId: snap.sessionId,
        workerRunning: snap.isRunning,
        activePhase: snap.activeTurn?.phase ?? (snap.isRunning ? 'running' : 'idle'),
        activeTool: snap.activeTurn?.activeTool?.toolName ?? null,
        stageFrameAttached: Boolean(snap.stageFrame),
        openWindows,
        openWindowsCount: openWindows.length,
        ...(extras?.recentOutputs ? { recentOutputs: extras.recentOutputs } : {}),
        ...(this.recentMilestones.length > 0
          ? { recentMilestones: this.recentMilestones.slice(-5) }
          : {}),
        snapshot: formatLiveExecutionSnapshot(liveOnlySnap),
      };
    }

    if (name === 'open_url_or_app') {
      const url = typeof args.url === 'string' && args.url.trim() ? args.url.trim() : undefined;
      const urls = Array.isArray(args.urls)
        ? args.urls
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .slice(0, 6)
        : undefined;
      const query =
        typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const queries = Array.isArray(args.queries)
        ? args.queries
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim())
            .slice(0, 4)
        : undefined;
      const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
      if (
        !url &&
        (!urls || urls.length === 0) &&
        !query &&
        (!queries || queries.length === 0) &&
        !app
      ) {
        return {
          ok: false,
          error: 'missing_url_or_app',
        };
      }
      if (!this.options.workerBridge?.openUrlOrApp) {
        return {
          ok: false,
          error: 'reflex_bridge_unavailable',
        };
      }
      return this.options.workerBridge.openUrlOrApp({
        sessionId,
        ...(url ? { url } : {}),
        ...(urls && urls.length > 0 ? { urls } : {}),
        ...(query ? { query } : {}),
        ...(queries && queries.length > 0 ? { queries } : {}),
        ...(typeof args.replaceActive === 'boolean' ? { replaceActive: args.replaceActive } : {}),
        ...(app ? { app } : {}),
      });
    }

    if (name === 'browser_action') {
      const rawAction = typeof args.action === 'string' ? args.action.trim() : '';
      const validActions: ReadonlySet<GeminiLiveBrowserActionKind> = new Set([
        'read_page',
        'scroll',
        'click_text',
        'back',
        'forward',
        'reload',
      ]);
      if (!validActions.has(rawAction as GeminiLiveBrowserActionKind)) {
        return {
          ok: false,
          error: 'invalid_browser_action',
        };
      }
      if (!this.options.workerBridge?.browserAction) {
        return {
          ok: false,
          error: 'reflex_bridge_unavailable',
        };
      }
      const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : undefined;
      const direction: 'down' | 'up' | undefined =
        args.direction === 'up' ? 'up' : args.direction === 'down' ? 'down' : undefined;
      const amount =
        typeof args.amount === 'number' && Number.isFinite(args.amount) ? args.amount : undefined;
      return this.options.workerBridge.browserAction({
        sessionId,
        action: rawAction as GeminiLiveBrowserActionKind,
        ...(text ? { text } : {}),
        ...(direction ? { direction } : {}),
        ...(amount !== undefined ? { amount } : {}),
      });
    }

    if (name === 'desktop_input') {
      const rawAction = typeof args.action === 'string' ? args.action.trim() : '';
      const validActions: ReadonlySet<GeminiLiveDesktopInputActionKind> = new Set([
        'key',
        'click',
        'type',
      ]);
      if (!validActions.has(rawAction as GeminiLiveDesktopInputActionKind)) {
        return {
          ok: false,
          error: 'invalid_desktop_input_action',
        };
      }
      if (!this.options.workerBridge?.desktopInput) {
        return {
          ok: false,
          error: 'reflex_bridge_unavailable',
        };
      }
      const key = typeof args.key === 'string' && args.key.trim() ? args.key.trim() : undefined;
      const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined;
      const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined;
      const text = typeof args.text === 'string' ? args.text : undefined;
      return this.options.workerBridge.desktopInput({
        sessionId,
        action: rawAction as GeminiLiveDesktopInputActionKind,
        ...(key ? { key } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(text !== undefined ? { text } : {}),
      });
    }

    if (name === 'configure_subtitles') {
      const patch = normalizeSubtitleStylePatch(args);
      if (!patch) {
        return {
          ok: false,
          error: 'invalid_subtitle_style_patch',
        };
      }
      const bridgeRes = this.options.workerBridge?.configureSubtitles
        ? await this.options.workerBridge.configureSubtitles({ sessionId, patch })
        : {};
      return {
        ok: true,
        patch,
        ...bridgeRes,
      };
    }

    if (name === 'synthesize_intelligent_ui') {
      const goal =
        typeof args.goal === 'string' && args.goal.trim()
          ? args.goal.trim()
          : typeof args.title === 'string' && args.title.trim()
            ? args.title.trim()
            : '';
      if (!goal) {
        return {
          ok: false,
          error: 'missing_synthesis_goal',
        };
      }
      if (!this.options.workerBridge?.synthesizeIntelligentUi) {
        return {
          ok: false,
          error: 'ui_synthesizer_unavailable',
        };
      }
      const title =
        typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
      const contextNotes =
        typeof args.contextNotes === 'string' && args.contextNotes.trim()
          ? args.contextNotes.trim()
          : undefined;
      return this.options.workerBridge.synthesizeIntelligentUi({
        sessionId,
        goal,
        ...(title ? { title } : {}),
        ...(contextNotes ? { contextNotes } : {}),
        ...(typeof args.saveToOutputs === 'boolean' ? { saveToOutputs: args.saveToOutputs } : {}),
      });
    }

    if (name === 'render_live_output') {
      const normalized = normalizeLiveVisualOutputInput(args, this.activeVisualOutput);
      if (!normalized) {
        return {
          ok: false,
          error: 'invalid_live_output_payload',
        };
      }
      const hasRichHi0Ui =
        Boolean(normalized.ui) || /```hi0[-_]ui\b/i.test(normalized.markdown);
      // Guardrail against plain-markdown shortcut: if called without any `hi0-ui` tree and not appending
      // onto an existing `hi0-ui` deliverable, route through the Dual-Engine `hi0-ui` synthesizer!
      if (
        !hasRichHi0Ui &&
        normalized.mode === 'replace' &&
        this.options.workerBridge?.synthesizeIntelligentUi
      ) {
        return this.options.workerBridge.synthesizeIntelligentUi({
          sessionId,
          goal: normalized.title || normalized.markdown.slice(0, 240),
          ...(normalized.title ? { title: normalized.title } : {}),
          contextNotes: normalized.markdown,
          ...(typeof normalized.saveToOutputs === 'boolean'
            ? { saveToOutputs: normalized.saveToOutputs }
            : {}),
        });
      }
      this.activeVisualOutput = normalized;
      const bridgeResult = this.options.workerBridge?.renderLiveOutput
        ? await this.options.workerBridge.renderLiveOutput({
            sessionId,
            output: normalized,
          })
        : {};
      return {
        ok: true,
        outputId: normalized.id,
        ...(normalized.title ? { title: normalized.title } : {}),
        length: normalized.markdown.length,
        mode: normalized.mode,
        ...bridgeResult,
      };
    }

    if (name === 'dispatch_or_steer_worker') {
      const instruction =
        typeof args.instruction === 'string'
          ? args.instruction.trim()
          : typeof args.prompt === 'string'
            ? args.prompt.trim()
            : '';
      if (!instruction) {
        return {
          ok: false,
          accepted: false,
          error: 'missing_instruction',
        };
      }
      if (!this.options.workerBridge) {
        return {
          ok: false,
          accepted: false,
          error: 'worker_bridge_unavailable',
        };
      }
      const rawMode = args.mode;
      const mode: 'auto' | 'prompt' | 'steer' =
        rawMode === 'prompt' || rawMode === 'steer' ? rawMode : 'auto';
      const outcome = await this.options.workerBridge.dispatchOrSteer({
        sessionId,
        instruction,
        mode,
      });
      let openWindowsCount = 0;
      try {
        const extras = await this.options.workerBridge.getStageExtras?.(outcome.sessionId);
        openWindowsCount = extras?.openWindows?.length ?? 0;
      } catch {
        openWindowsCount = 0;
      }
      return {
        ok: true,
        accepted: outcome.accepted,
        sessionId: outcome.sessionId,
        action: outcome.action,
        status: outcome.status,
        openWindowsCount,
      };
    }

    if (name === 'stop_active_worker') {
      if (!this.options.workerBridge) {
        return {
          ok: false,
          stopped: false,
          error: 'worker_bridge_unavailable',
        };
      }
      const outcome = await this.options.workerBridge.stopWorker(sessionId);
      return {
        ok: true,
        stopped: outcome.stopped,
        sessionId: outcome.sessionId,
        status: outcome.status,
      };
    }

    if (name === 'capture_live_audio_clip') {
      if (!this.options.workerBridge?.captureLiveAudioClip) {
        return {
          ok: false,
          error: 'audio_clip_capture_unavailable',
        };
      }
      const seconds =
        typeof args.seconds === 'number' && Number.isFinite(args.seconds)
          ? Math.max(1, Math.min(30, Math.round(args.seconds)))
          : undefined;
      const label =
        typeof args.label === 'string' && args.label.trim() ? args.label.trim() : undefined;
      return this.options.workerBridge.captureLiveAudioClip({
        sessionId,
        ...(seconds !== undefined ? { seconds } : {}),
        ...(label ? { label } : {}),
      });
    }

    return {
      ok: false,
      error: `unknown_tool:${name}`,
    };
  }

  private async handleRequiresReconnection(): Promise<void> {
    if (
      this.detaching ||
      this.reconnecting ||
      !this.attachedOptions ||
      !this.snapshotGetter ||
      !this.activeCreds ||
      this.reconnectAttempts >= 3
    ) {
      return;
    }
    this.reconnecting = true;
    this.reconnectAttempts += 1;
    try {
      const latestSnap = await Promise.resolve(this.snapshotGetter()).catch(() => null);
      const latestExtras = await Promise.resolve(
        this.options.workerBridge?.getStageExtras?.(this.attachedOptions.sessionId),
      ).catch(() => null);
      await this.connectCandidate(
        this.activeMode,
        this.activeModel,
        this.activeCreds,
        latestSnap,
        latestExtras ?? null,
      );
      this.reconnectAttempts = 0;
    } catch (err) {
      const sessionId = this.attachedOptions?.sessionId ?? '';
      this.emit({
        type: 'audio.error',
        sessionId,
        error: scrubSecretText(
          err instanceof Error ? err.message : String(err),
          this.activeCreds?.apiKey,
        ),
        timestamp: Date.now(),
      });
    } finally {
      this.reconnecting = false;
    }
  }

  private cleanupSocketOnly(): void {
    this.stopSilenceKeepaliveLoop();
    const unbind = this.unbindWs;
    this.unbindWs = null;
    try {
      unbind?.();
    } catch {
      // Ignore listener detach errors
    }
    const prev = this.ws;
    this.ws = null;
    this.isConnected = false;
    if (prev) {
      try {
        prev.close(1000, 'Detached');
      } catch {
        // Ignore already-closed errors
      }
    }
  }

  async detach(): Promise<void> {
    this.detaching = true;
    const prevSessionId = this.attachedOptions?.sessionId;
    const wasConnected = this.isConnected;
    if (this.abortCleanup) {
      this.abortCleanup();
      this.abortCleanup = null;
    }
    this.cleanupSocketOnly();
    this.clearPreConnectAudioQueue();
    this.transcripts.clear();
    this.bidiUserTranscriptBuf = '';
    this.bidiUserTurnDone = false;
    this.bidiModelTranscriptBuf = '';
    this.bidiModelQueryId = '';
    this.activeVisualOutput = null;
    this.attachedOptions = null;
    this.snapshotGetter = null;
    if (wasConnected && prevSessionId) {
      this.emit({
        type: 'audio.closed',
        sessionId: prevSessionId,
        reason: 'client_detached',
        timestamp: Date.now(),
      });
    }
  }
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed tool JSON arguments
  }
  return {};
}
