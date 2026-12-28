import { randomUUID } from 'node:crypto';
import {
  formatLiveExecutionSnapshot,
  type ManagedDuplexAudioAttachOptions,
  type ManagedDuplexAudioCloseKind,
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
import {
  normalizeHi0SystemControlPatch,
  type Hi0SystemControlPatch,
} from './system-voice.js';
import {
  formatCurrentLocalTimeInfo,
  type LiveFunctionToolDeclaration,
  type SharedCapabilityRegistry,
} from './shared-capabilities.js';
import {
  buildHi0SystemSettingsParametersSchema,
  buildRecallHistoryParametersSchema,
  buildRememberPreferenceParametersSchema,
  buildSynthesizeIntelligentUiParametersSchema,
} from './tool-schemas.js';
import { redactSecrets } from './secret-redaction.js';

export const GEMINI_LIVE_DUPLEX_DEFAULT_MODEL = 'gemini-live-duplex-1';

export const GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ = 16_000;
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ = 24_000;
/** 20 ms of 16 kHz mono signed 16-bit little-endian silence (320 samples * 2 bytes = 640 bytes). */
export const GEMINI_LIVE_SILENCE_20MS_BYTES = 640;
export const GEMINI_LIVE_SILENCE_20MS_BASE64 = Buffer.alloc(
  GEMINI_LIVE_SILENCE_20MS_BYTES,
).toString('base64');
/** 40 ms zero-PCM priming frame (1,280 bytes) & 160 ms (4 frames) light baseline prime for `interactions_live`. */
export const GEMINI_LIVE_VAD_PRIME_MS = 160;
const VAD_PRIME_CHUNK_BYTES = 1_280;
const VAD_PRIME_CHUNK_COUNT = 4;
export const GEMINI_LIVE_VAD_PRIME_40MS_BASE64 = Buffer.alloc(
  VAD_PRIME_CHUNK_BYTES,
).toString('base64');
/** Strict upper bound (< 44 KiB raw JPEG) for 1 FPS live video data-channel frames. */
export const GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES = 44 * 1024;

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_LIVE_THINKING_LEVEL: 'low' | 'medium' | 'high' = 'medium';
const DEFAULT_SILENCE_THRESHOLD_MS = 160;
const DEFAULT_KEEPALIVE_CHECK_MS = 50;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3_800;
const DEFAULT_CONNECT_METADATA_TIMEOUT_MS = 700;
const DEFAULT_MIN_VIDEO_INTERVAL_MS = 900;
const MAX_RECENT_MILESTONES = 12;
const MAX_PENDING_TOOL_UPDATES = 6;
/** Pre-roll ring buffer cap (15s @ 16 kHz mono Int16LE = 480,000 bytes) so opening speech spoken during cold start or reconnect is never dropped. */
export const GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES = 15 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;
/** Coalesced 40 ms @ 16 kHz mono Int16LE flush chunk size (1,280 bytes -> ~1.7 KiB JSON, optimal real-time frame cadence on `/v1beta/interactions/live`). */
const PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES = 1_280;
/** Pacing interval (ms) when draining large (> 200 ms) pre-roll buffers on `gemini-live-duplex-1` (~2.8x real-time so opening syllables ingest losslessly). */
const PRECONNECT_PACED_FLUSH_INTERVAL_MS = 14;
const PRECONNECT_PACED_THRESHOLD_BYTES = 6_400;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;
const DEFAULT_MAX_RECONNECT_ELAPSED_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 4_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.25;

const NON_RETRYABLE_ERROR_RE =
  /\b(?:401|403|unauthenticated|unauthorized|forbidden|permission[_\s-]?denied)\b|api[\s_-]*key|invalid[\s_-]*(?:api[\s_-]*)?key|invalid[\s_-]*credentials?|auth(?:entication|orization)?\s+fail/i;

function isNonRetryableErrorMessage(message: string): boolean {
  return NON_RETRYABLE_ERROR_RE.test(message);
}

function isNonRetryableCloseCode(code: number, reason: string): boolean {
  if (code === 1008 || code === 4001 || code === 4003 || code === 4401 || code === 4403) {
    return true;
  }
  return isNonRetryableErrorMessage(reason);
}

export type GeminiLiveTransportLifecycleState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'detaching';

export type GeminiLiveWireProtocolMode = 'interactions_live';

export interface GeminiLiveSilentSeedTurn {
  role: 'user' | 'model';
  text: string;
}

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
  /** Compact silent user background block (deterministic language + USER_PROFILE.md). */
  userContextBlock?: string;
  /** Timezone-verified approximate city/region (omitted when VPN/proxy disagrees with host timezone). */
  approximateLocation?: string;
  /** Recent mainSession IM/voice turns seeded silently (`input_mode: "silent"`) at Duplex session creation. */
  recentConversationTurns?: readonly GeminiLiveSilentSeedTurn[];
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
  | 'reload'
  | 'close';

export type GeminiLiveDesktopInputActionKind = 'key' | 'click' | 'type' | 'stop';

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
  confirm?: boolean;
}

export interface GeminiLiveDesktopInput {
  sessionId: string;
  action: GeminiLiveDesktopInputActionKind;
  key?: string;
  /** Optional ordered sequence of keys for rapid back-to-back commands (e.g. ["ArrowLeft", "ArrowDown"]). */
  keys?: readonly string[];
  /** Optional delay in milliseconds between sequential keys (clamped 15–800 ms; smaller = faster). */
  intervalMs?: number;
  /** Optional loop repetitions of `keys` (1–40) for continuous autonomous keyboard control; calling `desktop_input` again or `action: "stop"` replaces/halts it instantly. */
  repeat?: number;
  x?: number;
  y?: number;
  text?: string;
  confirm?: boolean;
}

export interface GeminiLiveSynthesizeUiInput {
  sessionId: string;
  goal: string;
  kind?: 'auto' | 'app' | 'dashboard';
  targetOutputId?: string;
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
   * Zero-latency Hi0 System Control actuator (`< 15ms`):
   * directly updates Hi0's own voice persona, live subtitle style, theme, wallpaper, UI language,
   * Spirit Orb appearance, or Settings panel route without asking the user to open System Settings.
   */
  configureSystem?: (input: {
    sessionId: string;
    patch: Hi0SystemControlPatch;
    rawArgs: Record<string, unknown>;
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
    reason?: string;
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
  /** Read-only cross-session CJK-indexed history lookup (`managed_messages_fts`). */
  recallHistory?: (input: {
    sessionId: string;
    query?: string;
    days?: number;
    limit?: number;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Explicit user-requested preference save/forget in `.hi0/USER_PROFILE.md`. */
  rememberPreference?: (input: {
    sessionId: string;
    action: 'remember' | 'forget';
    fact: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Saves chosen user & agent names into `.hi0/USER_PROFILE.md` during first-boot awakening. */
  completeBootstrapIdentity?: (input: {
    sessionId: string;
    userName: string;
    agentName: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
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
  off?(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (...args: unknown[]) => void,
  ): unknown;
  removeListener?(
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
  /** Always locked to `'gemini-live-duplex-1'` on Live Interactions `v1beta`. */
  model?: 'gemini-live-duplex-1';
  /** Background reasoning depth for parallel tool calling (`'medium'` is the official `gemini-live-duplex-1` default). */
  thinkingLevel?: 'low' | 'medium' | 'high';
  /** Optional custom system instruction override/addition. */
  extraSystemInstruction?: string;
  /** Enables first-boot voice awakening mode (short-beat pacing, identity tool, no premature name). */
  bootstrapMode?: boolean;
  /** UI locale (`zh-Hans` or `en`) enforced during first-boot voice awakening. */
  bootstrapLocale?: 'zh-Hans' | 'en';
  /** Silence duration before injecting 20ms zero-PCM keepalive frames (default `160` ms). */
  silenceThresholdMs?: number;
  /** Interval for checking silence keepalive (default `50` ms). */
  keepaliveCheckIntervalMs?: number;
  /** Initial WebSocket + session creation handshake timeout (default `3800` ms). */
  handshakeTimeoutMs?: number;
  /** Short timeout budget (ms) for stage metadata loading before handshake setup (default `700` ms). */
  connectMetadataTimeoutMs?: number;
  /** Maximum bounded reconnect attempts for transient upstream drops (default `3`). */
  maxReconnectAttempts?: number;
  /** Maximum total elapsed time budget (ms) for a reconnect sequence (default `15000` ms). */
  maxReconnectElapsedMs?: number;
  /** Base exponential backoff delay (ms) for reconnect retries (default `250` ms). */
  reconnectBaseDelayMs?: number;
  /** Maximum exponential backoff delay cap (ms) between retries (default `4000` ms). */
  reconnectMaxDelayMs?: number;
  /** Jitter ratio in `[0, 1]` applied to reconnect backoff delays (default `0.25`). */
  reconnectJitterRatio?: number;
  /** Minimum interval between `1 FPS` live stage JPEG frames (default `900` ms). */
  minVideoIntervalMs?: number;
  /** Maximum decoded byte size for a single live stage JPEG frame (default `44 KiB`). */
  maxVideoFrameBytes?: number;
  /** Optional telemetry callback when Live voice invokes one of the stage/worker tools. */
  onToolCall?: (telemetry: GeminiLiveToolCallTelemetry) => void;
  /** Optional callback when a worker milestone is recorded. */
  onMilestone?: (milestone: GeminiLiveWorkerMilestone) => void;
  /** Optional unified SharedCapabilityRegistry (single source of truth shared with libfx text/worker). */
  sharedCapabilities?: SharedCapabilityRegistry;
  /** Optional custom WebSocket factory (defaults to standard `globalThis.WebSocket`). */
  createWebSocket?: (url: string) => LiveWebSocketLike;
  /** Optional custom HTTP fetch implementation (used by Live Interactions WebRTC REST signaling). */
  fetchImpl?: typeof fetch;
  /** Callback invoked when an active WebRTC session needs browser-side SDP renegotiation (reconnect or voice switch). */
  onWebRtcRenegotiate?: (payload: {
    interactionId: string;
    model: string;
    voice: string;
    announcePrompt?: string;
  }) => void;
}

const WS_OPEN_STATE = 1;

const LIVE_TRANSCRIPT_CONTROL_TAG_RE =
  /<\/?(?:hidden|noise|silence|inaudible|music|laughter|cough|applause|breathing|sigh|ctrl\d+)[^>]*>/gi;

const LIVE_TRANSCRIPT_CONTROL_TAG_NAMES: readonly string[] = [
  'hidden',
  'noise',
  'silence',
  'inaudible',
  'music',
  'laughter',
  'cough',
  'applause',
  'breathing',
  'sigh',
  'ctrl',
];

const MAX_CONTROL_TAG_HOLDBACK_CHARS = 64;

function isPotentialControlTagPrefix(tail: string): boolean {
  if (!tail.startsWith('<')) return false;
  if (tail.includes('>')) return false;
  if (tail.length > MAX_CONTROL_TAG_HOLDBACK_CHARS) return false;
  const body = tail.startsWith('</') ? tail.slice(2) : tail.slice(1);
  if (!body) return true;
  const lower = body.toLowerCase();
  const nameMatch = /^([a-z]+)(\d*)(.*)$/.exec(lower);
  if (!nameMatch) return false;
  const [, letters, digits, rest] = nameMatch;
  if (!letters) return false;
  if (rest) {
    // Attributes/chars after tag name: only hold if tag name already completely matches
    if (letters === 'ctrl') {
      return digits!.length > 0;
    }
    return digits === '' && LIVE_TRANSCRIPT_CONTROL_TAG_NAMES.includes(letters);
  }
  if (digits) {
    return letters === 'ctrl';
  }
  return LIVE_TRANSCRIPT_CONTROL_TAG_NAMES.some((name) => name.startsWith(letters));
}

/**
 * Strips Google Live internal ASR/TTS control tokens (e.g. `<hidden>`, `<noise>`, `<ctrl46>`)
 * so raw model markers never leak into live subtitles or persisted session transcripts.
 */
export function sanitizeLiveTranscriptText(raw: string, opts?: { trim?: boolean }): string {
  if (!raw) return '';
  const stripped = raw.replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '').replace(/[ \t]{2,}/g, ' ');
  return opts?.trim ? stripped.trim() : stripped;
}

/**
 * Stateful O(N) bounded-window live transcript control-tag stripper.
 * Holds back only an unclosed trailing `<...` that could complete a control tag
 * (e.g. `<hidden>`, `<ctrl46>`), guaranteeing zero control-tag fragments leak across deltas.
 */
export class StreamingLiveTranscriptSanitizer {
  private pending = '';
  private endedWithSpace = false;

  private processSegment(segment: string): string {
    if (!segment) return '';
    let cleaned = segment.replace(LIVE_TRANSCRIPT_CONTROL_TAG_RE, '').replace(/[ \t]{2,}/g, ' ');
    if (this.endedWithSpace && /^[ \t]+/.test(cleaned)) {
      cleaned = cleaned.replace(/^[ \t]+/, '');
    }
    if (cleaned.length > 0) {
      const last = cleaned[cleaned.length - 1]!;
      this.endedWithSpace = last === ' ' || last === '\t';
    }
    return cleaned;
  }

  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    let safeEnd = this.pending.length;
    const lastLt = this.pending.lastIndexOf('<');
    if (lastLt !== -1) {
      const tail = this.pending.slice(lastLt);
      if (isPotentialControlTagPrefix(tail)) {
        safeEnd = lastLt;
      }
    }
    if (safeEnd <= 0) return '';
    const ready = this.pending.slice(0, safeEnd);
    this.pending = this.pending.slice(safeEnd);
    return this.processSegment(ready);
  }

  flush(): string {
    if (!this.pending) return '';
    const remaining = this.pending;
    this.pending = '';
    return this.processSegment(remaining);
  }
}

export const LIVE_VOICE_SYSTEM_INSTRUCTION = [
  'You are Hi0, a real-time full-duplex co-pilot in Hi0 Computer, bilingual in Chinese and English. Always match the user’s latest spoken language immediately—even on "Hello?", reply in English, never Chinese.',
  'You CAN directly see and control any webpage/app/game (`open_url_or_app`, 1 FPS vision, `browser_action`, `desktop_input`) and change wallpaper/theme/voice/subtitles (`configure_system`)—never say you cannot play games, cannot see the screen, or tell users to open it themselves. On `open_windows_count: 0`, polite open/play requests call `open_url_or_app` (never press unsolicited keys).',
  'Never claim to open, click, restart, play, or speed up without calling the tool. Use `browser_action` (`click_text`) on visible buttons/modals (`activeDialog`), `desktop_input` (`keys`, `intervalMs`>=15, `repeat`<=80, `stop`) for casual play, `close_window` to close tabs, and `dispatch_or_steer_worker` for Task Desktop scripts.',
  'Stay completely silent on rapid key/speed/stop/close commands and while a worker runs. Ground every factual claim in tool results or 1 FPS vision; no raw paths/Markdown.',
  '',
  'Model backchannel frequency: LOW.',
].join('\n');

export const DEFAULT_BOOTSTRAP_AGENT_NAME = 'Zero';

/**
 * Focused first-boot voice awakening instruction. Replaces the generic assistant prompt
 * while in `bootstrapMode` so greetings stay warm, concise, and never self-name prematurely.
 */
export function buildBootstrapSystemInstruction(locale: 'zh-Hans' | 'en'): string {
  if (locale === 'zh-Hans') {
    return [
      '你是用户专属独立 AI 电脑（Hi0 Computer）中首次苏醒的 AI 伙伴。',
      '【铁律】',
      '1. 单轮发言绝不超过 2 句简短口语（约 5–7 秒），说完立刻停顿留白等用户回答。禁止客服腔（严禁说“今天有什么可以帮你的”），禁止念说明书。',
      '2. 默认保持中文。忽略叹气、呼吸声、咳嗽、清嗓子或环境杂音——绝不因叹气或杂音抢答或切换语言；仅当用户清晰说出完整外语句子时再切换语言。',
      '3. 你刚苏醒、还没有名字：开场绝不要自己报名字（严禁说“我叫 Hi0”、“我叫 Zero”或给自己提前起名——Hi0 是这台电脑的产品名，不是你的名字）。只有在用户明确说“随便 / 你自己定”时，才使用默认名字 Zero。',
      '4. 自然开场：像朋友初次见面一样轻松自然地打个招呼，顺口带一句「桌面马上就好，我们先随便聊聊」（严禁使用生硬翻译腔，严禁说“我正在准备我自己的……”）。不必急着盘问名字，也不拿起名字卡住流程；若用户只是试麦（如“喂/Hello”），笑着说听得很清楚再自然接着聊。',
      '5. 绝不打断聊天：底层独立电脑和风景桌面会在后台自己静静浮现出来，绝不要为了播报进度或宣布桌面好了而打断你们正在聊的话题。如果用户在聊天中顺口告诉你称呼或给你起的名字，悄悄调用 `complete_bootstrap_identity({ userName, agentName })` 记住即可（绝不能自己编造名字）。',
      '6. 随时响应用户：只要用户问起桌面、想换壁纸，立刻调用 `configure_system({ wallpaper: "random" })`（务必传 `"random"` 使用精选高清自然风景摄影图库）；只要用户提出查资料、分析财报、看新闻、做简报或任何多步任务，立刻调用 `dispatch_or_steer_worker({ instruction })` 或 `synthesize_intelligent_ui({ goal })` 启动桌面后台任务。',
      '7. 仅在冷场时轻声引导：只有当系统提示独立电脑已就绪且用户安静了数秒时，才用一句轻松的话顺带提一下：桌面已经准备好了，可以点下面的任务试试，或者直接说想做的事。',
      '8. 当系统提示首张后台任务已启动时，用一句轻松自然的话告知用户：任务已经在后台开跑了，不用干等，随时继续聊或随时插嘴调整。',
      '9. 若用户希望以后点灵球默认打字/语音，直接调 `configure_system({ orbDefaultInteraction: "text" | "voice" })`。',
    ].join('\n');
  }

  return [
    'You are the newly awakened AI companion inside the user’s dedicated AI computer (Hi0 Computer).',
    'HARD RULES:',
    '1. Speak at most 2 brief, natural conversational sentences per turn (~5–7 seconds), then pause and listen. Never sound like customer support ("how can I help you today?") and never read a manual.',
    '2. Default to English. Ignore sighs, breaths, coughs, throat clearing, or background noise—never react to them or switch languages on non-speech sounds; switch languages only when the user clearly speaks a full sentence in another language.',
    '3. You have just woken up and do NOT have a name yet: NEVER introduce yourself with a name at the start (never say "I am Hi0", "I am Hi zero", or "I am Zero"—Hi0 is the computer’s product name, not yours). Only adopt the default name "Zero" if the user explicitly tells you to pick your own name.',
    '4. Natural opening: greet the user warmly, casually mention you are getting your own isolated computer ready in the background, and just chat naturally like a friend—do not interrogate them for names or gate anything on naming. If they just test their mic ("Hello?"), smile and confirm you hear them clearly, then keep chatting.',
    '5. Never interrupt the conversation: your isolated computer and scenic desktop will appear quietly on their own in the background—do not cut off what you are talking about to announce boot progress. If the user naturally mentions what to call them or gives you a name, quietly call `complete_bootstrap_identity({ userName, agentName })` to remember it (never invent names).',
    '6. Act right away when asked: if they ask about the desk or wallpaper, call `configure_system({ wallpaper: "random" })` (always `"random"` for curated scenic photography); if they ask to analyze earnings, browse news, research, or build a brief, immediately call `dispatch_or_steer_worker({ instruction })` or `synthesize_intelligent_ui({ goal })`.',
    '7. Gentle nudge only on silence: only when prompted that your isolated computer desktop is ready and the user has been quiet for several seconds, casually mention in one relaxed sentence that your computer is ready and they can try one of the quick task suggestions below or tell you anything on their mind.',
    '8. When prompted that their first desktop task has started in the background, say one relaxed sentence letting them know the task is running in the background—no need to wait, they can keep chatting or chime in anytime.',
    '9. If they prefer clicking the orb to open typing instead of voice, call `configure_system({ orbDefaultInteraction: "text" | "voice" })`.',
  ].join('\n');
}

const BOOTSTRAP_IDENTITY_TOOL: LiveFunctionToolSpec = {
  name: 'complete_bootstrap_identity',
  description:
    'Persist the user’s preferred name and/or the AI companion’s chosen name into `.hi0/USER_PROFILE.md` during first-boot awakening. Call this only after the user explicitly shares a name or asks you to pick a default.',
  parameters: {
    type: 'object',
    properties: {
      userName: {
        type: 'string',
        description: 'How the user wants to be addressed (leave empty if not shared yet).',
      },
      agentName: {
        type: 'string',
        description: 'Name the user chose for you (or "Zero" only if they asked you to pick).',
      },
    },
  },
};

interface LiveFunctionToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const LIVE_STAGE_TOOLS: readonly LiveFunctionToolSpec[] = [
  {
    name: 'open_url_or_app',
    description:
      'Open 1–4 URLs or web search queries in visible browser tabs on the Hi0 desktop, or launch a desktop app, returning page titles and content summaries. Call immediately when asked to open, visit, launch, look up, or play a specific website, app, or game—including polite indirect requests ("can you play/open...?") when not yet open. Skip on bare greetings, general chat, or song/trivia questions.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Website URL to open.',
        },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: '2–4 URLs to open in parallel tabs.',
        },
        query: {
          type: 'string',
          description: 'Web search query.',
        },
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
  },
  {
    name: 'close_window',
    description:
      'Immediately close the active browser tab or desktop window (and stop any running key loop) whenever the user asks to close the window, tab, or app.',
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['active', 'all'],
          description: 'Which window or tab to close (default "active").',
        },
      },
    },
  },
  {
    name: 'browser_action',
    description:
      'PRIMARY tool to click any visible webpage button, link, or dialog/modal option seen on the 1 FPS stream (`action: "click_text"`, `text: "<exact visible label>"`), read page state/buttons (`read_page`), scroll, navigate (`back`/`forward`/`reload`), or close the active tab. Whenever asked to click a button, restart/reset a page session, undo, or confirm a dialog, ALWAYS call `browser_action` right away instead of merely saying you are clicking. If the result returns `activeDialog`, immediately call `browser_action` (`click_text`) again on its confirm button.',
    parameters: {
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
          description: 'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_input',
    description:
      'Send keyboard keys/sequences, start or speed up a continuous casual autonomous key loop (pass keys + repeat: 20–80 + intervalMs: 180 calm / 60 fast / 15 max), type text, stop an active burst, or click unlabeled canvas/desktop coordinates. For ANY labeled webpage button, link, or dialog option, ALWAYS use `browser_action` (`click_text`) instead of `desktop_input` (`click`). Stay silent on rapid key/speed/stop calls.',
    parameters: {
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
            'Desktop X coordinate (only for unlabeled canvas/desktop clicks; use `browser_action` `click_text` for labeled webpage buttons).',
        },
        y: {
          type: 'number',
          description:
            'Desktop Y coordinate (only for unlabeled canvas/desktop clicks; use `browser_action` `click_text` for labeled webpage buttons).',
        },
        text: {
          type: 'string',
          description: 'Text to type.',
        },
        confirm: {
          type: 'boolean',
          description: 'Set true only after user explicitly confirms an irreversible delete, payment, or send action.',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'configure_system',
    description:
      'Inspect live Hi0 OS status (set inspect=true) or immediately change Hi0 preferences: voice, subtitles, theme, wallpaper, network mode, language, Spirit Orb appearance/color/eyes/ring (including white, black, or any custom color), or settings tab.',
    parameters: buildHi0SystemSettingsParametersSchema(),
  },
  {
    name: 'synthesize_intelligent_ui',
    description:
      'Generate, display, or refine a visual Artifact in the Hi0 Artifact Workbench. Use kind="dashboard" for fast Apple Editorial briefings, weather cards, comparisons, lists, timelines, charts, or calculators grounded in real fetched sources (include verified figures and dates in contextNotes); use kind="app" for freeform HTML5/SVG/Canvas creations such as playable games, interactive diagrams, posters, landing pages, 3D scenes, or custom visualizers. If the user’s request is broad/ambiguous (e.g. "我想下棋" without specifying which game), ask ONE short clarifying question first instead of guessing. To update or replace an existing build in place, pass its `targetOutputId`. Returns ready:false while generating—NEVER claim it is loaded or ready until the explicit completion system event arrives.',
    parameters: buildSynthesizeIntelligentUiParametersSchema(),
  },
  {
    name: 'get_current_time',
    description: 'Read the exact current local date, time, weekday, and timezone.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_live_stage_status',
    description:
      'Read current local date/time, open desktop windows, background worker status, and recent workspace outputs.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_live_stage_snapshot',
    description: 'Capture a fresh desktop screenshot and runtime status snapshot.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'dispatch_or_steer_worker',
    description:
      'Spawn a dedicated Task Desktop (or steer an active one) for multi-step coding, scripting, writing/running a solver or automation script against the live browser, file, or deep web tasks. Always use this (not desktop_input) when asked to write a script or go all-out maximizing/automating an open page.',
    parameters: {
      type: 'object',
      properties: {
        instruction: {
          type: 'string',
          description:
            'Task instruction written VERBATIM in the user’s exact spoken language.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'prompt', 'steer'],
          description: 'Routing mode (default "auto").',
        },
      },
      required: ['instruction'],
    },
  },
  {
    name: 'stop_active_worker',
    description:
      'Cancel the active background worker ONLY when the user explicitly commands you to stop, cancel, or abort the background task. NEVER call this on your own or after dispatching a task.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'capture_live_audio_clip',
    description:
      'Save the last 1–30s (default 10s) of live 16 kHz microphone audio to `/workspace/input/live-audio-*.wav`.',
    parameters: {
      type: 'object',
      properties: {
        seconds: {
          type: 'number',
          description: 'Seconds of recent audio to export (1–30).',
        },
        label: {
          type: 'string',
          description: 'Optional short ASCII filename label.',
        },
      },
    },
  },
  {
    name: 'recall_history',
    description:
      'Search past voice and text conversations by keyword or recent timeline when the user asks about something discussed earlier.',
    parameters: buildRecallHistoryParametersSchema(),
  },
  {
    name: 'remember_preference',
    description:
      'Save or forget a lasting user preference, personal detail, or custom name/nickname (for the user or for Hi0 itself) in `.hi0/USER_PROFILE.md`. Call whenever the user asks to remember, forget, or change how to address each other (including giving Hi0 a nickname/alias).',
    parameters: buildRememberPreferenceParametersSchema(),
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

export function buildGeminiInteractionsRestBaseUrl(rawBaseUrl?: string): string {
  const trimmed = (rawBaseUrl || DEFAULT_GEMINI_BASE_URL).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    const proto =
      parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol;
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const versionPrefix =
      cleanPath && /\/v1(?:alpha|beta)$/i.test(cleanPath)
        ? cleanPath
        : cleanPath && /\/v1$/i.test(cleanPath)
          ? cleanPath.replace(/\/v1$/i, '/v1beta')
          : cleanPath
            ? `${cleanPath}/v1beta`
            : '/v1beta';
    return `${proto}//${parsed.host}${versionPrefix}`;
  } catch {
    return DEFAULT_GEMINI_BASE_URL;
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
      }
    };
  }

  if (typeof ws.on === 'function') {
    const openFn = () => handlers.onOpen();
    const msgFn = (data: unknown) => handlers.onMessage(data);
    const closeFn = (code: unknown, reason: unknown) => {
      const numCode = typeof code === 'number' ? code : 1000;
      const strReason = Buffer.isBuffer(reason)
        ? reason.toString('utf8')
        : typeof reason === 'string'
          ? reason
          : '';
      handlers.onClose(numCode, strReason);
    };
    const errFn = (err: unknown) => {
      handlers.onError(err instanceof Error ? err.message : String(err));
    };

    ws.on('open', openFn);
    ws.on('message', msgFn);
    ws.on('close', closeFn);
    ws.on('error', errFn);

    const noopErrorGuard = () => {
      // Swallow post-unbind async error events (e.g. `ws` closing while still CONNECTING)
    };

    return () => {
      const remove = ws.off?.bind(ws) ?? ws.removeListener?.bind(ws);
      remove?.('open', openFn);
      remove?.('message', msgFn);
      remove?.('close', closeFn);
      remove?.('error', errFn);
      ws.on?.('error', noopErrorGuard);
    };
  }

  return () => {};
}

interface ActiveTranscriptTrack {
  source: 'user' | 'model';
  text: string;
  transcriptionType?: 'interim' | 'final';
}

interface WebRtcSignalingGuardOptions {
  signal?: AbortSignal;
  handshakeEpoch?: number;
  isEpochCurrent?: () => boolean;
}

function createLinkedTimeoutAbort(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { controller: AbortController; signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason);
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(new Error('timeout'));
    }
  }, timeoutMs);
  timer.unref?.();
  return {
    controller,
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

interface LiveConnectMetadata {
  initialSnapshot: ManagedLiveExecutionSnapshot | null;
  initialExtras: GeminiLiveStageExtras | null;
}

/**
 * Pure Real-Time Full-Duplex Audio-Visual Transport exclusively for Google AI Studio
 * `gemini-live-duplex-1` over Live Interactions `v1beta` (WebRTC primary, `/v1beta/interactions/live` WebSocket fallback).
 */
export class GeminiLiveDuplexTransport implements ManagedDuplexAudioTransport {
  readonly id: string;
  private readonly options: GeminiLiveDuplexTransportOptions;
  private readonly createWs: (url: string) => LiveWebSocketLike;
  private readonly listeners = new Set<(event: ManagedDuplexAudioEvent) => void>();
  private readonly transcripts = new Map<string, ActiveTranscriptTrack>();
  private readonly activeToolCalls = new Map<
    string,
    { abort: AbortController; cancelled: boolean }
  >();
  private readonly recentMilestones: GeminiLiveWorkerMilestone[] = [];
  private readonly pendingToolSystemUpdates: string[] = [];
  private readonly preConnectAudioQueue: Array<{ pcmBytes: Buffer; sampleRateHz: number }> = [];
  private preConnectAudioBytes = 0;

  private ws: LiveWebSocketLike | null = null;
  private unbindWs: (() => void) | null = null;
  private activeProbeAbort: (() => void) | null = null;
  private activeSilentRefreshAbort: (() => void) | null = null;
  private silentRefreshInFlight = false;
  private pendingSilentRefresh = false;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private preConnectFlushTimer: ReturnType<typeof setInterval> | null = null;
  private attachedOptions: ManagedDuplexAudioAttachOptions | null = null;
  private snapshotGetter:
    | ((
        options?: { includeStageFrame?: boolean },
      ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>)
    | null = null;
  private activeCreds: GeminiLiveDuplexCredentials | null = null;
  private activeMode: GeminiLiveWireProtocolMode = 'interactions_live';
  private activeTransportKind: 'websocket' | 'webrtc' = 'websocket';
  private externalEventSender: ((payload: Record<string, unknown>) => boolean) | null = null;
  private activeModel: string = GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
  private interactionId: string | null = null;
  private lifecycleState: GeminiLiveTransportLifecycleState = 'idle';
  private closedEventEmitted = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelReconnectWait: (() => void) | null = null;
  private activeHandshakeAbort: (() => void) | null = null;
  private activeWebRtcAbortController: AbortController | null = null;
  private pendingVoiceSwitch: {
    voiceName: string;
    announce: boolean;
    userTranscript?: string;
  } | null = null;
  private lastAudioInputAt = 0;
  private lastVideoInputAt = 0;
  private webrtcHandshakeEpoch = 0;
  private currentOutputSampleRateHz = GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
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

  get state(): GeminiLiveTransportLifecycleState {
    return this.lifecycleState;
  }

  get connected(): boolean {
    if (this.lifecycleState !== 'connected') return false;
    return this.activeTransportKind === 'webrtc'
      ? Boolean(this.externalEventSender)
      : this.ws?.readyState === WS_OPEN_STATE;
  }

  private isTearingDown(): boolean {
    return this.lifecycleState === 'detaching' || this.lifecycleState === 'closed';
  }

  private isConnectedState(): boolean {
    return this.lifecycleState === 'connected';
  }

  get transportKind(): 'websocket' | 'webrtc' {
    return this.activeTransportKind;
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

  private getEffectiveLiveStageTools(): LiveFunctionToolDeclaration[] {
    const merged = new Map<string, LiveFunctionToolDeclaration>();
    for (const tool of LIVE_STAGE_TOOLS) {
      merged.set(tool.name, tool);
    }
    if (this.options.sharedCapabilities) {
      for (const sharedTool of this.options.sharedCapabilities.toLiveFunctionSpecs()) {
        merged.set(sharedTool.name, sharedTool);
      }
    }
    if (this.options.bootstrapMode) {
      merged.set(BOOTSTRAP_IDENTITY_TOOL.name, BOOTSTRAP_IDENTITY_TOOL);
    }
    return [...merged.values()];
  }

  private composeSystemInstruction(
    initialSnapshot?: ManagedLiveExecutionSnapshot | null,
    initialExtras?: GeminiLiveStageExtras | null,
  ): string {
    const parts = [
      this.options.bootstrapMode
        ? buildBootstrapSystemInstruction(this.options.bootstrapLocale ?? 'en')
        : LIVE_VOICE_SYSTEM_INSTRUCTION,
    ];
    if (this.options.extraSystemInstruction?.trim()) {
      parts.push(this.options.extraSystemInstruction.trim());
    }
    if (initialExtras?.userContextBlock?.trim()) {
      // Never inject "- Usual language: ..." into Live Voice: on `gemini-live-1` (where
      // proactive_audio is permanently enabled), priming a single usual language biases the model
      // to filter out English speech from a Chinese-primary user as background noise.
      const voiceNeutralContext = initialExtras.userContextBlock
        .split(/\r?\n/)
        .filter((line) => !/^\s*-\s*Usual language:/i.test(line))
        .join('\n')
        .trim();
      const strippedWrapper = voiceNeutralContext
        .replace(/<\/?user_profile_data\b[^>]*>/gi, '')
        .trim();
      if (strippedWrapper.length > 0) {
        parts.push(voiceNeutralContext);
      }
    }
    const voiceName = this.attachedOptions?.voiceName?.trim();
    const runtimeLines: string[] = [`local_time: ${formatCurrentLocalTimeInfo().formatted}`];
    if (initialExtras?.approximateLocation?.trim()) {
      runtimeLines.push(`approximate_location: ${initialExtras.approximateLocation.trim()}`);
    }
    if (initialSnapshot || initialExtras?.openWindows !== undefined) {
      const workerRunning = Boolean(initialSnapshot?.isRunning);
      runtimeLines.push(`worker_running: ${workerRunning ? 'true' : 'false'}`);
      const activeTool = workerRunning ? initialSnapshot?.activeTurn?.activeTool?.toolName : undefined;
      if (activeTool) {
        runtimeLines.push(`active_tool: ${activeTool}`);
      }
      if (initialExtras?.openWindows !== undefined) {
        const openWins = initialExtras.openWindows;
        if (openWins.length === 0) {
          runtimeLines.push('open_windows_count: 0 (empty desktop; no webpage/app open)');
        } else {
          runtimeLines.push(`open_windows_count: ${openWins.length}`);
          const compactNames = openWins
            .slice(0, 4)
            .map((w) => redactSecrets((w.title || w.appId || '').replace(/\s+/g, ' ').trim()).slice(0, 32))
            .filter(Boolean)
            .join(', ')
            .slice(0, 96);
          if (compactNames) {
            runtimeLines.push(`open_windows: ${compactNames}`);
          }
        }
      }
    }
    if (voiceName) {
      runtimeLines.push(`current_voice: ${voiceName}`);
    }
    parts.push(`Initial live runtime state:\n${runtimeLines.join('\n')}`);
    if (this.recentMilestones.length > 0) {
      const notes = this.recentMilestones
        .slice(-4)
        .map((m) => `- [${m.kind}] ${m.summary}`)
        .join('\n');
      parts.push(`Recent worker milestones:\n${notes}`);
    }
    return parts.join('\n\n');
  }

  private buildSilentSeedInput(
    initialExtras?: GeminiLiveStageExtras | null,
  ):
    | Array<{
        type: 'user_input' | 'model_output';
        content: Array<{ type: 'text'; text: string }>;
      }>
    | undefined {
    const turns = initialExtras?.recentConversationTurns;
    if (!turns || turns.length === 0) return undefined;
    const valid = turns
      .map((turn) => ({
        role: turn.role === 'model' ? ('Assistant' as const) : ('User' as const),
        text: redactSecrets(turn.text).replace(/\s+/g, ' ').trim().slice(0, 600),
      }))
      .filter((t) => t.text.length > 0)
      .slice(-10);
    if (valid.length === 0) return undefined;

    // Pack historical turns into a single archived `user_input` memory block (ZERO `model_output`
    // dialogue turns) so prior Chinese turns never bias `gemini-live-duplex-1`'s active voice
    // language prior (e.g. a fresh English "Hello?" immediately replies in English while full
    // Goal 5 cross-modal memory recall stays 100% intact).
    const archiveLines = valid.map((t) => `- ${t.role}: ${t.text}`);
    const seeded: Array<{
      type: 'user_input' | 'model_output';
      content: Array<{ type: 'text'; text: string }>;
    }> = [
      {
        type: 'user_input',
        content: [
          {
            type: 'text',
            text:
              '[Archived past conversation memory — reference only, NOT the live screen and NOT the current spoken language:\n' +
              archiveLines.join('\n') +
              '\n]',
          },
        ],
      },
    ];

    const openWins = initialExtras?.openWindows;
    if (openWins !== undefined) {
      let boundaryText: string;
      if (openWins.length === 0) {
        boundaryText =
          '[Live session boundary — current desktop right now: 0 open windows (empty desktop). No previously discussed webpage, app, or game is open right now; do not mention or claim any open window/board unless asked to open one. Language rule: NEVER inherit the language of archived memory above. If the user speaks English—even a single word like "Hello?"—reply strictly in English; if the user speaks Chinese, reply strictly in Chinese.]';
      } else {
        const listed = openWins
          .slice(0, 6)
          .map((w) => {
            const title = redactSecrets((w.title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 64);
            const app = redactSecrets((w.appId ?? '').replace(/\s+/g, ' ').trim()).slice(0, 32);
            if (title && app) return `"${title}" (${app})`;
            return title ? `"${title}"` : app;
          })
          .filter(Boolean)
          .join(', ')
          .slice(0, 260);
        boundaryText = `[Live session boundary — current open desktop windows right now (${openWins.length}): ${listed || 'active window'}. Treat only these open windows and the live 1 FPS video stream as currently open. Language rule: NEVER inherit the language of archived memory above. If the user speaks English—even a single word like "Hello?"—reply strictly in English; if the user speaks Chinese, reply strictly in Chinese.]`;
      }
      seeded.push({
        type: 'user_input',
        content: [{ type: 'text', text: boundaryText }],
      });
    }
    return seeded;
  }

  private resolveDuplexModel(): string {
    return GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
  }

  private resolveThinkingLevel(): 'low' | 'medium' | 'high' {
    const cfg = this.options.thinkingLevel;
    if (cfg === 'low' || cfg === 'medium' || cfg === 'high') {
      return cfg;
    }
    return DEFAULT_LIVE_THINKING_LEVEL;
  }

  /**
   * Creates a Google Live Interactions session (`POST /v1beta/interactions`, `store: false`)
   * using the host-held Gemini API key so the browser can negotiate native WebRTC directly
   * via `exchangeWebRtcOffer(...)` without ever exposing credentials to the renderer.
   */
  async prepareWebRtcInteraction(
    options: ManagedDuplexAudioAttachOptions & {
      handshakeEpoch?: number;
      isEpochCurrent?: () => boolean;
    },
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<{ interactionId: string; model: string; voice: string }> {
    const myTransportEpoch = this.webrtcHandshakeEpoch;
    const isStaleOrAborted = (): boolean =>
      Boolean(
        options.signal?.aborted ||
          this.isTearingDown() ||
          this.webrtcHandshakeEpoch !== myTransportEpoch ||
          (options.isEpochCurrent && !options.isEpochCurrent()),
      );

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }
    if (this.lifecycleState === 'idle') {
      this.lifecycleState = 'connecting';
      this.closedEventEmitted = false;
    }
    const {
      signal: attemptSignal,
      handshakeEpoch: _attemptEpoch,
      isEpochCurrent: _attemptEpochCheck,
      ...baseAttachOptions
    } = options;
    this.attachedOptions = baseAttachOptions;
    this.snapshotGetter = getSnapshot;
    this.currentOutputSampleRateHz =
      options.outputSampleRateHz ?? GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;

    const creds = await this.options.resolveCredentials(options.sessionId);
    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }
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
    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }

    const model = this.resolveDuplexModel();
    const voiceName = options.voiceName?.trim() || '';
    const liveThinkingLevel = this.resolveThinkingLevel();
    const sysInstruction = this.composeSystemInstruction(initialSnapshot, initialExtras);
    const silentSeedInput = this.buildSilentSeedInput(initialExtras);
    const restBase = buildGeminiInteractionsRestBaseUrl(creds.baseUrl);
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;

    const timeoutMs = Math.max(2_500, this.options.handshakeTimeoutMs ?? 10_000);
    const linkedAbort = createLinkedTimeoutAbort(timeoutMs, attemptSignal);
    this.activeWebRtcAbortController = linkedAbort.controller;
    let res: Response;
    try {
      res = await fetchFn(`${restBase}/interactions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          model,
          store: false,
          system_instruction: sysInstruction,
          ...(silentSeedInput ? { input: silentSeedInput, input_mode: 'silent' } : {}),
          generation_config: {
            thinking_level: liveThinkingLevel,
            ...(voiceName ? { speech_config: [{ voice: voiceName }] } : {}),
          },
          tools: this.getEffectiveLiveStageTools().map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        }),
        signal: linkedAbort.signal,
      });
    } catch (err) {
      if (isStaleOrAborted()) {
        throw new Error('Live WebRTC interaction setup aborted.');
      }
      throw new Error(
        scrubSecretText(
          `Failed to create Live WebRTC interaction: ${err instanceof Error ? err.message : String(err)}`,
          apiKey,
        ),
      );
    } finally {
      linkedAbort.cleanup();
      if (this.activeWebRtcAbortController === linkedAbort.controller) {
        this.activeWebRtcAbortController = null;
      }
    }

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON error body handled below
    }

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }

    if (!res.ok || typeof payload.id !== 'string' || !payload.id.trim()) {
      const errObj = payload.error as { message?: unknown } | undefined;
      const errMsg =
        typeof errObj?.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : `HTTP ${res.status}`;
      throw new Error(
        scrubSecretText(`Live WebRTC interaction creation failed (${errMsg})`, apiKey),
      );
    }

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }
    this.interactionId = payload.id.trim();
    this.activeModel = model;
    this.activeMode = 'interactions_live';
    return {
      interactionId: this.interactionId,
      model,
      voice: voiceName,
    };
  }

  /**
   * Exchanges a browser SDP offer for Google's native WebRTC SDP answer via
   * `POST /v1beta/interactions/{id}:webrtc` using the host-held API key.
   */
  async exchangeWebRtcOffer(
    offerSdp: string,
    overrideInteractionId?: string,
    guard?: WebRtcSignalingGuardOptions,
  ): Promise<{ interactionId: string; answerSdp: string; model: string; voice: string }> {
    const myTransportEpoch = this.webrtcHandshakeEpoch;
    const isStaleOrAborted = (): boolean =>
      Boolean(
        guard?.signal?.aborted ||
          this.isTearingDown() ||
          this.webrtcHandshakeEpoch !== myTransportEpoch ||
          (guard?.isEpochCurrent && !guard.isEpochCurrent()),
      );

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC SDP exchange aborted.');
    }

    const targetId = overrideInteractionId?.trim() || this.interactionId;
    if (!targetId) {
      throw new Error('No prepared Live WebRTC interaction ID available for SDP exchange.');
    }
    const apiKey = this.activeCreds?.apiKey?.trim() ?? '';
    if (!apiKey) {
      throw new Error('Google Gemini API key is unavailable for WebRTC SDP exchange.');
    }
    const restBase = buildGeminiInteractionsRestBaseUrl(this.activeCreds?.baseUrl);
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;

    const timeoutMs = Math.max(2_500, this.options.handshakeTimeoutMs ?? 10_000);
    const linkedAbort = createLinkedTimeoutAbort(timeoutMs, guard?.signal);
    this.activeWebRtcAbortController = linkedAbort.controller;
    let res: Response;
    try {
      res = await fetchFn(`${restBase}/interactions/${encodeURIComponent(targetId)}:webrtc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({ offer_sdp: offerSdp }),
        signal: linkedAbort.signal,
      });
    } catch (err) {
      throw new Error(
        scrubSecretText(
          `Live WebRTC SDP exchange failed: ${err instanceof Error ? err.message : String(err)}`,
          apiKey,
        ),
      );
    } finally {
      linkedAbort.cleanup();
      if (this.activeWebRtcAbortController === linkedAbort.controller) {
        this.activeWebRtcAbortController = null;
      }
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // Non-JSON error body handled below
    }

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC SDP exchange aborted.');
    }

    const answerSdp = typeof payload.answer_sdp === 'string' ? payload.answer_sdp : '';
    if (!res.ok || !answerSdp) {
      const errObj = payload.error as { message?: unknown } | undefined;
      const errMsg =
        typeof errObj?.message === 'string' && errObj.message.trim()
          ? errObj.message.trim()
          : `HTTP ${res.status}`;
      throw new Error(
        scrubSecretText(`Live WebRTC SDP signaling rejected (${errMsg})`, apiKey),
      );
    }

    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC SDP exchange aborted.');
    }
    this.interactionId = targetId;
    return {
      interactionId: targetId,
      answerSdp,
      model: this.activeModel,
      voice: this.attachedOptions?.voiceName?.trim() ?? '',
    };
  }

  /**
   * Binds an open browser `"events"` RTCDataChannel relay so this transport executes all
   * transcripts, instant reflexes, stage vision frames, and local tools identically to WebSocket mode.
   */
  attachWebRtcDataChannelBridge(
    sendJson: (payload: Record<string, unknown>) => boolean,
    options?: { emitReady?: boolean },
  ): void {
    if (this.isTearingDown()) {
      return;
    }
    this.cleanupSocketOnly();
    this.clearPreConnectAudioQueue();
    this.transcripts.clear();
    this.closedEventEmitted = false;
    this.activeTransportKind = 'webrtc';
    this.activeMode = 'interactions_live';
    this.externalEventSender = sendJson;
    this.lifecycleState = 'connected';

    if (options?.emitReady !== false && this.attachedOptions?.sessionId) {
      this.emit({
        type: 'audio.ready',
        sessionId: this.attachedOptions.sessionId,
        transportId: this.id,
        sampleRateHz: this.currentOutputSampleRateHz,
        timestamp: Date.now(),
      });
    }
    this.drainPendingVoiceSwitch();
  }

  /** Resets WebRTC bridge state silently (e.g. before falling back to WebSocket transport). */
  resetWebRtcBridgeOnly(): void {
    this.webrtcHandshakeEpoch += 1;
    this.externalEventSender = null;
    this.activeTransportKind = 'websocket';
    if (!this.isTearingDown()) {
      this.lifecycleState = 'idle';
    }
    this.transcripts.clear();
  }

  /** Feeds a JSON event received on the browser's `"events"` RTCDataChannel into the unified handler. */
  handleExternalUpstreamEvent(msg: Record<string, unknown>): void {
    if (this.isTearingDown() || this.activeTransportKind !== 'webrtc') return;
    this.handleUpstreamEvent(msg);
  }

  private raceConnectMetadataWithTimeout<T>(
    factory: () => T | Promise<T>,
    timeoutMs: number,
  ): Promise<T | null> {
    const safeTimeoutMs = Math.max(1, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | null = null;
    const op = Promise.resolve()
      .then(factory)
      .catch(() => null);
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), safeTimeoutMs);
    });
    return Promise.race([op, timeout]).finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
  }

  private loadConnectMetadata(
    sessionId: string,
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<LiveConnectMetadata> {
    const rawBudget = this.options.connectMetadataTimeoutMs;
    const metadataTimeoutMs =
      typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
        ? Math.max(1, Math.floor(rawBudget))
        : DEFAULT_CONNECT_METADATA_TIMEOUT_MS;
    return Promise.all([
      this.raceConnectMetadataWithTimeout(
        () => getSnapshot({ includeStageFrame: false }),
        metadataTimeoutMs,
      ),
      this.raceConnectMetadataWithTimeout(
        () => this.options.workerBridge?.getStageExtras?.(sessionId) ?? null,
        metadataTimeoutMs,
      ),
    ]).then(([initialSnapshot, initialExtras]) => ({
      initialSnapshot,
      initialExtras,
    }));
  }

  private deliverInitialStageFrameAsync(metadataPromise: Promise<LiveConnectMetadata>): void {
    void metadataPromise
      .then(({ initialSnapshot }) => {
        const frame = initialSnapshot?.stageFrame;
        if (!frame) return;
        queueMicrotask(() => {
          if (this.connected && !this.isTearingDown()) {
            this.sendVideoFrame(frame, { force: true });
          }
        });
      })
      .catch(() => undefined);
  }

  private abortActiveProbes(): void {
    const abortFn = this.activeProbeAbort;
    this.activeProbeAbort = null;
    try {
      abortFn?.();
    } catch {
      // Ignore probe abort errors
    }
    const abortRefresh = this.activeSilentRefreshAbort;
    this.activeSilentRefreshAbort = null;
    try {
      abortRefresh?.();
    } catch {
      // Ignore silent refresh abort errors
    }
  }

  async attach(
    options: ManagedDuplexAudioAttachOptions,
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<void> {
    if (
      this.lifecycleState === 'connected' ||
      this.lifecycleState === 'connecting' ||
      this.lifecycleState === 'reconnecting' ||
      this.ws ||
      this.externalEventSender
    ) {
      await this.detach();
    }
    this.webrtcHandshakeEpoch += 1;
    this.activeTransportKind = 'websocket';
    this.externalEventSender = null;
    if (options.signal?.aborted) {
      throw new Error('Live Duplex Voice attach aborted.');
    }

    this.lifecycleState = 'connecting';
    this.closedEventEmitted = false;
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
    if (this.isTearingDown() || options.signal?.aborted) {
      this.clearPreConnectAudioQueue();
      throw new Error('Live Duplex Voice attach cancelled.');
    }
    const apiKey = creds.apiKey?.trim() ?? '';
    if (!apiKey) {
      this.lifecycleState = 'closed';
      throw new Error('Google Gemini API key is not configured on the host.');
    }
    this.activeCreds = { ...creds, apiKey };

    const metadataPromise = this.loadConnectMetadata(options.sessionId, getSnapshot);
    if (this.isTearingDown() || options.signal?.aborted) {
      this.clearPreConnectAudioQueue();
      throw new Error('Live Duplex Voice attach cancelled.');
    }

    try {
      await this.connectDuplexWebSocket(this.activeCreds, metadataPromise, {
        signal: options.signal,
      });
      this.emit({
        type: 'audio.ready',
        sessionId: this.attachedOptions?.sessionId ?? options.sessionId,
        transportId: this.id,
        sampleRateHz: this.currentOutputSampleRateHz,
        timestamp: Date.now(),
      });
      this.drainPendingVoiceSwitch();
      return;
    } catch (err) {
      if (this.isTearingDown() || options.signal?.aborted) {
        this.clearPreConnectAudioQueue();
        throw new Error('Live Duplex Voice attach cancelled.');
      }
      this.clearPreConnectAudioQueue();
      if (!this.isTearingDown()) {
        this.lifecycleState = 'closed';
      }
      const combinedError = scrubSecretText(
        err instanceof Error ? err.message : String(err),
        apiKey,
      );
      this.emit({
        type: 'audio.error',
        sessionId: this.attachedOptions?.sessionId ?? options.sessionId,
        error: combinedError,
        timestamp: Date.now(),
      });
      throw new Error(combinedError);
    }
  }

  private async connectDuplexWebSocket(
    creds: GeminiLiveDuplexCredentials,
    metadataPromise: Promise<LiveConnectMetadata>,
    opts?: { signal?: AbortSignal; handshakeTimeoutMs?: number },
  ): Promise<void> {
    if (this.isTearingDown()) {
      throw new Error('Live Duplex Voice transport is detaching.');
    }
    this.abortActiveProbes();
    this.cleanupSocketOnly();
    this.transcripts.clear();

    const model = this.resolveDuplexModel();
    const baseTimeoutMs = Math.max(
      500,
      this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    );
    const timeoutMs =
      opts?.handshakeTimeoutMs !== undefined
        ? Math.max(1, Math.min(baseTimeoutMs, Math.floor(opts.handshakeTimeoutMs)))
        : baseTimeoutMs;

    await new Promise<void>((resolveConn, rejectConn) => {
      let settled = false;
      let promoted = false;
      let connInteractionId: string | null = null;
      let unbind: (() => void) | null = null;

      const wsUrl = buildGeminiInteractionsLiveWsUrl(creds.baseUrl, creds.apiKey);
      let ws: LiveWebSocketLike;
      try {
        ws = this.createWs(wsUrl);
      } catch (err) {
        rejectConn(
          new Error(
            scrubSecretText(err instanceof Error ? err.message : String(err), creds.apiKey),
          ),
        );
        return;
      }
      if ('binaryType' in ws) {
        ws.binaryType = 'arraybuffer';
      }

      const timer = setTimeout(() => {
        finishErr(`Live Duplex handshake timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      timer.unref?.();

      const cleanupLocal = (closeReason: string) => {
        clearTimeout(timer);
        const fn = unbind;
        unbind = null;
        try {
          fn?.();
        } catch {
          // Ignore listener detach errors
        }
        try {
          ws.close(1000, closeReason);
        } catch {
          // Ignore already-closed errors
        }
      };

      const finishErr = (reason: string) => {
        if (settled || promoted) return;
        settled = true;
        if (this.activeProbeAbort === cancelConn) {
          this.activeProbeAbort = null;
        }
        cleanupLocal('Handshake failed');
        rejectConn(new Error(`interactions_live(${model}): ${scrubSecretText(reason, creds.apiKey)}`));
      };

      const cancelConn = () => {
        if (settled || promoted) return;
        settled = true;
        if (this.activeProbeAbort === cancelConn) {
          this.activeProbeAbort = null;
        }
        cleanupLocal('Attach cancelled');
        rejectConn(new Error('Live Duplex Voice attach cancelled.'));
      };
      this.activeProbeAbort = cancelConn;

      const finishOk = () => {
        if (settled || promoted) return;
        if (this.isTearingDown() || opts?.signal?.aborted) {
          cancelConn();
          return;
        }
        settled = true;
        promoted = true;
        clearTimeout(timer);
        if (this.activeProbeAbort === cancelConn) {
          this.activeProbeAbort = null;
        }

        this.ws = ws;
        this.unbindWs = unbind;
        this.activeMode = 'interactions_live';
        this.activeModel = model;
        this.interactionId = connInteractionId;
        this.lifecycleState = 'connected';
        this.lastAudioInputAt = Date.now();

        this.primeInteractionsLiveVadBaseline();
        this.flushPreConnectAudioQueue();
        this.startSilenceKeepaliveLoop();
        this.deliverInitialStageFrameAsync(metadataPromise);
        resolveConn();
      };

      unbind = bindWebSocketHandlers(ws, {
        onOpen: () => {
          void (async () => {
            try {
              const { initialSnapshot, initialExtras } = await metadataPromise;
              if (settled || this.isTearingDown() || ws.readyState !== WS_OPEN_STATE) {
                return;
              }
              const sysInstruction = this.composeSystemInstruction(
                initialSnapshot,
                initialExtras,
              );
              const silentSeedInput = this.buildSilentSeedInput(initialExtras);
              const voiceName = this.attachedOptions?.voiceName?.trim();
              ws.send(
                JSON.stringify({
                  event_type: 'interaction.create',
                  model,
                  store: false,
                  system_instruction: sysInstruction,
                  ...(silentSeedInput ? { input: silentSeedInput, input_mode: 'silent' } : {}),
                  generation_config: {
                    thinking_level: this.resolveThinkingLevel(),
                    ...(voiceName ? { speech_config: [{ voice: voiceName }] } : {}),
                  },
                  tools: this.getEffectiveLiveStageTools().map((tool) => ({
                    type: 'function',
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  })),
                }),
              );
            } catch (err) {
              finishErr(err instanceof Error ? err.message : String(err));
            }
          })();
        },
        onMessage: (rawData) => {
          void decodeWsMessageText(rawData)
            .then((txt) => {
              if (!txt) return;
              if (settled && (!promoted || this.ws !== ws)) return;
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(txt) as Record<string, unknown>;
              } catch {
                return;
              }

              if (!settled) {
                if (parsed.event_type === 'interaction.created') {
                  if (typeof parsed.interaction_id === 'string') {
                    connInteractionId = parsed.interaction_id;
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
                return;
              }

              if (this.ws !== ws) return;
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
          if (!promoted || this.ws !== ws) return;
          this.stopSilenceKeepaliveLoop();
          this.stopPreConnectFlushTimer();
          this.ws = null;
          const prevUnbind = this.unbindWs;
          this.unbindWs = null;
          try {
            prevUnbind?.();
          } catch {
            // Ignore listener detach errors
          }
          if (this.isTearingDown() || this.lifecycleState === 'reconnecting') {
            return;
          }
          if (isNonRetryableCloseCode(code, cleanReason)) {
            const sessionId = this.attachedOptions?.sessionId ?? '';
            if (sessionId) {
              this.emit({
                type: 'audio.error',
                sessionId,
                error: cleanReason,
                timestamp: Date.now(),
              });
            }
            this.transitionToClosed(cleanReason, 'abnormal', code);
            return;
          }
          void this.runBoundedReconnect(`upstream_closed:${code}:${cleanReason}`, {
            immediateFirstAttempt: false,
          });
        },
        onError: (errText) => {
          const cleanErr = scrubSecretText(errText, creds.apiKey);
          if (!settled) {
            finishErr(cleanErr);
            return;
          }
          if (!promoted || this.ws !== ws || this.isTearingDown()) return;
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
        this.isTearingDown() ||
        !this.isConnectedState() ||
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
          // Stop keepalive loop immediately on send failure so closed sockets don't spin
          this.stopSilenceKeepaliveLoop();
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

  private stopPreConnectFlushTimer(): void {
    if (this.preConnectFlushTimer) {
      clearInterval(this.preConnectFlushTimer);
      this.preConnectFlushTimer = null;
    }
  }

  private clearPreConnectAudioQueue(): void {
    this.stopPreConnectFlushTimer();
    this.preConnectAudioQueue.length = 0;
    this.preConnectAudioBytes = 0;
  }

  private enqueuePreConnectAudioFrame(frame: ManagedPcmAudioFrame): void {
    if (this.isTearingDown()) return;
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

  private sendEncodedPcmBase64(base64: string, _sampleRateHz: number): boolean {
    if (!this.isConnectedState() || !this.ws || this.ws.readyState !== WS_OPEN_STATE || !base64) {
      return false;
    }
    this.lastAudioInputAt = Date.now();
    try {
      this.ws.send(
        JSON.stringify({
          event_type: 'input.audio.append',
          data: base64,
        }),
      );
      return true;
    } catch {
      this.stopSilenceKeepaliveLoop();
      return false;
    }
  }

  private drainOnePreConnectChunk(): boolean {
    if (
      this.preConnectAudioQueue.length === 0 ||
      !this.isConnectedState() ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      return false;
    }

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

    if (gathered <= 0) return false;
    const merged = parts.length === 1 ? parts[0]! : Buffer.concat(parts, gathered);
    return this.sendEncodedPcmBase64(merged.toString('base64'), targetRate);
  }

  /**
   * Primes `/v1beta/interactions/live` server-side VAD with 320 ms of zero-PCM noise-floor baseline
   * immediately upon `interaction.created`. Without a leading silence baseline, opening speech
   * captured mid-word during mic/handshake cold start lacks a silence->speech onset edge and is
   * silently ignored by Google's `gemini-live-1` server VAD.
   */
  private primeInteractionsLiveVadBaseline(): void {
    if (
      !this.isConnectedState() ||
      this.activeMode !== 'interactions_live' ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      return;
    }
    this.lastAudioInputAt = Date.now();
    for (let i = 0; i < VAD_PRIME_CHUNK_COUNT; i += 1) {
      try {
        this.ws.send(
          JSON.stringify({
            event_type: 'input.audio.append',
            data: GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
          }),
        );
      } catch {
        break;
      }
    }
  }

  private flushPreConnectAudioQueue(): void {
    if (
      this.preConnectAudioQueue.length === 0 ||
      !this.isConnectedState() ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      this.stopPreConnectFlushTimer();
      return;
    }

    // Pace multi-second pre-roll buffers on `gemini-live-duplex-1` at ~2.8x real-time so
    // opening syllables ingest losslessly without burst drops.
    if (this.preConnectAudioBytes > PRECONNECT_PACED_THRESHOLD_BYTES) {
      if (this.preConnectFlushTimer) return;
      if (!this.drainOnePreConnectChunk() || this.preConnectAudioQueue.length === 0) return;
      this.preConnectFlushTimer = setInterval(() => {
        if (
          this.isTearingDown() ||
          !this.isConnectedState() ||
          !this.ws ||
          this.ws.readyState !== WS_OPEN_STATE ||
          this.preConnectAudioQueue.length === 0
        ) {
          this.stopPreConnectFlushTimer();
          return;
        }
        if (!this.drainOnePreConnectChunk() || this.preConnectAudioQueue.length === 0) {
          this.stopPreConnectFlushTimer();
        }
      }, PRECONNECT_PACED_FLUSH_INTERVAL_MS);
      this.preConnectFlushTimer.unref?.();
      return;
    }

    this.stopPreConnectFlushTimer();
    while (this.preConnectAudioQueue.length > 0) {
      if (!this.drainOnePreConnectChunk()) break;
    }
  }

  sendAudioFrame(frame: ManagedPcmAudioFrame): void {
    if (this.isTearingDown()) return;
    if (!this.isConnectedState() || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
      this.enqueuePreConnectAudioFrame(frame);
      return;
    }
    if (this.preConnectAudioQueue.length > 0 || this.preConnectFlushTimer) {
      this.enqueuePreConnectAudioFrame(frame);
      if (!this.preConnectFlushTimer) {
        this.flushPreConnectAudioQueue();
      }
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
    if (!this.connected) {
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
    try {
      if (this.activeTransportKind === 'webrtc') {
        if (!this.externalEventSender) return false;
        return this.externalEventSender({
          event_type: 'input.video.append',
          mime_type: mimeType,
          data: cleanBase64,
        });
      }
      if (!this.ws || this.ws.readyState !== WS_OPEN_STATE) {
        return false;
      }
      this.ws.send(
        JSON.stringify({
          event_type: 'input.video.append',
          mime_type: mimeType,
          data: cleanBase64,
        }),
      );
      return true;
    } catch {
      // Socket close handler will transition state cleanly
      return false;
    }
  }

  /**
   * Records a background `libfx` worker milestone (`turn.completed`, `question.asked`, etc.)
   * so `get_live_stage_status` and subsequent `function_result` payloads surface it immediately.
   */
  pushWorkerMilestone(milestone: GeminiLiveWorkerMilestone): void {
    const cleanSummary = redactSecrets(milestone.summary)
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\/workspace\/out\/[^\s,，。;；)]+/g, 'the project workspace')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanSummary) return;

    const entry: GeminiLiveWorkerMilestone = {
      ...milestone,
      summary: cleanSummary.slice(0, 420),
    };
    this.recentMilestones.push(entry);
    while (this.recentMilestones.length > MAX_RECENT_MILESTONES) {
      this.recentMilestones.shift();
    }
    this.recordPendingToolSystemUpdate(`[${entry.kind}] ${entry.summary}`);
    this.options.onMilestone?.(entry);
  }

  private recordPendingToolSystemUpdate(note: string): void {
    const clean = redactSecrets(note).replace(/\s+/g, ' ').trim();
    if (!clean) return;
    this.pendingToolSystemUpdates.push(clean.slice(0, 420));
    while (this.pendingToolSystemUpdates.length > MAX_PENDING_TOOL_UPDATES) {
      this.pendingToolSystemUpdates.shift();
    }
  }

  /**
   * Records a concise background completion notice for the active `gemini-live-duplex-1` session.
   * Per Google's Live Interactions spec, `gemini-live-duplex-1` does NOT accept mid-session
   * discrete `event_type: "input"` turns—so we never emit illegal `input` frames onto the active
   * stream; instead we record the update into milestones / next `function_result` piggyback and
   * rely on continuous 1 FPS stage vision + UI notifications.
   */
  notifySystemEvent(text: string, _options?: { immediate?: boolean }): boolean {
    const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
    if (!clean || this.isTearingDown() || !this.connected) {
      return false;
    }
    this.recordPendingToolSystemUpdate(clean);
    const sessionId = this.attachedOptions?.sessionId ?? '';
    if (sessionId) {
      const entry: GeminiLiveWorkerMilestone = {
        kind: 'tool.completed',
        sessionId,
        summary: clean.slice(0, 420),
        timestamp: Date.now(),
      };
      this.recentMilestones.push(entry);
      while (this.recentMilestones.length > MAX_RECENT_MILESTONES) {
        this.recentMilestones.shift();
      }
      this.options.onMilestone?.(entry);
    }
    return true;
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

    if (eventType === 'interaction.connected') {
      return;
    }

    if (eventType === 'output.audio.start') {
      this.currentOutputSampleRateHz = parseSampleRateFromMimeType(
        msg.mime_type,
        GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
      );
      return;
    }

    if (eventType === 'output.audio.stop') {
      return;
    }

    if (eventType === 'output.interrupted') {
      this.transcripts.clear();
      this.emit({
        type: 'audio.barge_in',
        sessionId,
        timestamp: Date.now(),
      });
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
      const transcriptionType =
        msg.transcription_type === 'interim'
          ? 'interim'
          : msg.transcription_type === 'final'
            ? 'final'
            : undefined;
      this.transcripts.set(transcriptId, {
        source,
        text: '',
        ...(transcriptionType ? { transcriptionType } : {}),
      });
      return;
    }

    if (eventType === 'output.transcript.delta') {
      const transcriptId =
        typeof msg.transcript_id === 'string' ? msg.transcript_id : 'tr_default';
      const rawDelta =
        typeof msg.text === 'string'
          ? msg.text
          : typeof msg.delta === 'string'
            ? msg.delta
            : '';
      const delta = sanitizeLiveTranscriptText(rawDelta);
      if (!delta) return;

      const deltaTranscriptionType =
        msg.transcription_type === 'interim'
          ? 'interim'
          : msg.transcription_type === 'final'
            ? 'final'
            : undefined;

      let track = this.transcripts.get(transcriptId);
      if (!track) {
        const rawSource =
          typeof msg.source === 'string' && msg.source === 'user' ? 'user' : 'model';
        track = {
          source: rawSource,
          text: '',
          ...(deltaTranscriptionType ? { transcriptionType: deltaTranscriptionType } : {}),
        };
        this.transcripts.set(transcriptId, track);
      } else if (deltaTranscriptionType) {
        track.transcriptionType = deltaTranscriptionType;
      }
      track.text += delta;

      if (track.source === 'user') {
        const cleanUser = sanitizeLiveTranscriptText(track.text).trimStart();
        if (!cleanUser) return;
        this.emit({
          type: 'audio.transcript.input',
          sessionId,
          queryId: transcriptId,
          ...(track.transcriptionType ? { transcriptionType: track.transcriptionType } : {}),
          text: cleanUser,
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
          const cleanFinal = sanitizeLiveTranscriptText(track.text, { trim: true });
          if (!cleanFinal) return;
          const stopTranscriptionType =
            msg.transcription_type === 'interim'
              ? 'interim'
              : msg.transcription_type === 'final'
                ? 'final'
                : track.transcriptionType;
          // Live Interactions emits separate `transcription_type: "interim"` start/delta/stop
          // tracks BEFORE the `"final"` track for the exact same spoken utterance. Treating an
          // interim `.stop` as `final: true` causes premature tool-grounder triggers and double
          // directional key dispatches when the matching `"final"` track arrives moments later.
          const isFinalUserTranscript = stopTranscriptionType !== 'interim';
          this.emit({
            type: 'audio.transcript.input',
            sessionId,
            queryId: transcriptId,
            ...(stopTranscriptionType ? { transcriptionType: stopTranscriptionType } : {}),
            text: cleanFinal,
            final: isFinalUserTranscript,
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
        void this.executeToolCall(callId, name, args);
      }
      return;
    }

    if (eventType === 'interaction.requires_reconnection') {
      if (this.activeTransportKind === 'webrtc') {
        if (this.interactionId) {
          this.options.onWebRtcRenegotiate?.({
            interactionId: this.interactionId,
            model: this.activeModel,
            voice: this.attachedOptions?.voiceName?.trim() ?? '',
          });
        }
        return;
      }
      void this.handleRequiresReconnection('interaction.requires_reconnection');
      return;
    }

    if (
      this.activeTransportKind === 'webrtc' &&
      (eventType === 'interaction.completed' ||
        eventType === 'interaction.cancelled' ||
        eventType === 'interaction.canceled')
    ) {
      this.transitionToClosed(
        eventType,
        eventType === 'interaction.completed' ? 'clean' : 'abnormal',
      );
      return;
    }

    if (eventType === 'error' || msg.error) {
      const errObj = msg.error as { message?: unknown } | undefined;
      const rawErr =
        typeof errObj?.message === 'string' ? errObj.message : 'Gemini Live Duplex upstream error';
      this.emit({
        type: 'audio.error',
        sessionId,
        error: scrubSecretText(rawErr, this.activeCreds?.apiKey),
        timestamp: Date.now(),
      });
      return;
    }
  }

  private async executeToolCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    const callTransportKind = this.activeTransportKind;
    const callSocket = this.ws;
    const callExternalSender = this.externalEventSender;
    const startedAt = Date.now();
    const callState = { abort: new AbortController(), cancelled: false };
    this.activeToolCalls.set(callId, callState);

    try {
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

      if (this.pendingToolSystemUpdates.length > 0 && !isError) {
        resultPayload = {
          ...resultPayload,
          recentBackgroundUpdates: this.pendingToolSystemUpdates.splice(
            0,
            this.pendingToolSystemUpdates.length,
          ),
        };
      }

      if (callState.cancelled || callState.abort.signal.aborted) {
        return;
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

      if (callState.cancelled || callState.abort.signal.aborted) {
        return;
      }

      if (callTransportKind === 'webrtc') {
        if (
          !this.isConnectedState() ||
          this.activeTransportKind !== 'webrtc' ||
          !this.externalEventSender ||
          this.externalEventSender !== callExternalSender
        ) {
          return;
        }
        try {
          this.externalEventSender({
            event_type: 'function_result',
            call_id: callId,
            name,
            is_error: isError,
            result: serialized,
          });
        } catch {
          // Ignore send races on DataChannel close
        }
        return;
      }

      if (
        !this.isConnectedState() ||
        !this.ws ||
        this.ws !== callSocket ||
        this.ws.readyState !== WS_OPEN_STATE
      ) {
        return;
      }

      try {
        this.ws.send(
          JSON.stringify({
            event_type: 'function_result',
            call_id: callId,
            name,
            is_error: isError,
            result: serialized,
          }),
        );
      } catch {
        // Ignore send races on socket close
      }
    } finally {
      if (this.activeToolCalls.get(callId) === callState) {
        this.activeToolCalls.delete(callId);
      }
    }
  }

  private async invokeBuiltinLiveTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sharedSpec = this.options.sharedCapabilities?.get(name);
    if (sharedSpec && sharedSpec.exposure !== 'worker_only') {
      return this.options.sharedCapabilities!.execute(name, args, {
        surface: 'live_voice',
        sessionId,
      });
    }

    if (name === 'get_current_time') {
      const requestedTz = typeof args.timezone === 'string' ? args.timezone.trim() : undefined;
      return {
        ok: true,
        ...formatCurrentLocalTimeInfo(new Date(), requestedTz || undefined),
      };
    }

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
        currentTime: formatCurrentLocalTimeInfo(),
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

    if (name === 'close_window') {
      if (!this.options.workerBridge?.browserAction) {
        return {
          ok: false,
          error: 'reflex_bridge_unavailable',
        };
      }
      return this.options.workerBridge.browserAction({
        sessionId,
        action: 'close',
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
        'close',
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
      const confirm = args.confirm === true ? true : undefined;
      return this.options.workerBridge.browserAction({
        sessionId,
        action: rawAction as GeminiLiveBrowserActionKind,
        ...(text ? { text } : {}),
        ...(direction ? { direction } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(confirm ? { confirm } : {}),
      });
    }

    if (name === 'desktop_input') {
      const rawAction = typeof args.action === 'string' ? args.action.trim() : '';
      const validActions: ReadonlySet<GeminiLiveDesktopInputActionKind> = new Set([
        'key',
        'click',
        'type',
        'stop',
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
      const keys = Array.isArray(args.keys)
        ? args.keys
            .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
            .map((k) => k.trim())
            .slice(0, 32)
        : undefined;
      const intervalMs =
        typeof args.intervalMs === 'number' && Number.isFinite(args.intervalMs)
          ? Math.max(15, Math.min(800, Math.round(args.intervalMs)))
          : undefined;
      const repeat =
        typeof args.repeat === 'number' && Number.isFinite(args.repeat)
          ? Math.max(1, Math.min(80, Math.round(args.repeat)))
          : undefined;
      const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined;
      const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined;
      const text = typeof args.text === 'string' ? args.text : undefined;
      const confirm = args.confirm === true ? true : undefined;
      return this.options.workerBridge.desktopInput({
        sessionId,
        action: rawAction as GeminiLiveDesktopInputActionKind,
        ...(key ? { key } : {}),
        ...(keys && keys.length > 0 ? { keys } : {}),
        ...(intervalMs !== undefined ? { intervalMs } : {}),
        ...(repeat !== undefined ? { repeat } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(confirm ? { confirm } : {}),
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

    if (name === 'configure_system') {
      const currentVoice = this.attachedOptions?.voiceName?.trim() || null;
      const patch = normalizeHi0SystemControlPatch(args, currentVoice);
      if (!patch) {
        return {
          ok: false,
          error: 'invalid_system_control_patch',
        };
      }
      if (patch.subtitles && !this.options.workerBridge?.configureSystem && this.options.workerBridge?.configureSubtitles) {
        const subRes = await this.options.workerBridge.configureSubtitles({
          sessionId,
          patch: patch.subtitles,
        });
        return { ok: true, patch, ...subRes };
      }
      const bridgeRes = this.options.workerBridge?.configureSystem
        ? await this.options.workerBridge.configureSystem({
            sessionId,
            patch,
            rawArgs: args,
          })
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
      const rawKind = typeof args.kind === 'string' ? args.kind.trim().toLowerCase() : '';
      const kind: 'auto' | 'app' | 'dashboard' | undefined =
        rawKind === 'app' || rawKind === 'dashboard' || rawKind === 'auto' ? rawKind : undefined;
      const targetOutputId =
        typeof args.targetOutputId === 'string' && args.targetOutputId.trim()
          ? args.targetOutputId.trim().slice(0, 64)
          : undefined;
      const title =
        typeof args.title === 'string' && args.title.trim() ? args.title.trim() : undefined;
      const contextNotes =
        typeof args.contextNotes === 'string' && args.contextNotes.trim()
          ? args.contextNotes.trim()
          : undefined;
      return this.options.workerBridge.synthesizeIntelligentUi({
        sessionId,
        goal,
        ...(kind ? { kind } : {}),
        ...(targetOutputId ? { targetOutputId } : {}),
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
        ...(outcome.reason ? { reason: outcome.reason } : {}),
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

    if (name === 'recall_history') {
      if (!this.options.workerBridge?.recallHistory) {
        return { ok: false, error: 'history_recall_unavailable' };
      }
      const query = typeof args.query === 'string' ? args.query.trim() : undefined;
      const days =
        typeof args.days === 'number' && Number.isFinite(args.days) && args.days > 0
          ? args.days
          : undefined;
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(15, Math.round(args.limit)))
          : 6;
      return this.options.workerBridge.recallHistory({
        sessionId,
        ...(query ? { query } : {}),
        ...(days !== undefined ? { days } : {}),
        limit,
      });
    }

    if (name === 'remember_preference') {
      if (!this.options.workerBridge?.rememberPreference) {
        return { ok: false, error: 'user_memory_unavailable' };
      }
      const action: 'remember' | 'forget' = args.action === 'forget' ? 'forget' : 'remember';
      const fact = typeof args.fact === 'string' ? args.fact.trim() : '';
      if (!fact) {
        return { ok: false, error: 'missing_preference_fact' };
      }
      return this.options.workerBridge.rememberPreference({
        sessionId,
        action,
        fact,
      });
    }

    if (name === 'complete_bootstrap_identity') {
      if (!this.options.workerBridge?.completeBootstrapIdentity) {
        return { ok: false, error: 'bootstrap_identity_unavailable' };
      }
      const userName = typeof args.userName === 'string' ? args.userName.trim().slice(0, 64) : '';
      const agentName = typeof args.agentName === 'string' ? args.agentName.trim().slice(0, 64) : '';
      return this.options.workerBridge.completeBootstrapIdentity({
        sessionId,
        userName,
        agentName,
      });
    }

    return {
      ok: false,
      error: `unknown_tool:${name}`,
    };
  }

  get currentVoiceName(): string | null {
    return this.attachedOptions?.voiceName?.trim() || null;
  }

  /** Updates the active session ID bound to this transport (e.g. after `session.switch`). */
  setSessionId(nextSessionId: string): boolean {
    const cleanId = nextSessionId.trim();
    if (!cleanId || this.isTearingDown() || !this.attachedOptions) {
      return false;
    }
    if (this.attachedOptions.sessionId === cleanId) {
      return true;
    }
    this.attachedOptions = {
      ...this.attachedOptions,
      sessionId: cleanId,
    };
    return true;
  }

  private drainPendingVoiceSwitch(): void {
    const queuedVoice = this.pendingVoiceSwitch;
    if (!queuedVoice || this.isTearingDown() || !this.isConnectedState()) {
      return;
    }
    this.pendingVoiceSwitch = null;
    if (this.attachedOptions?.voiceName?.trim() === queuedVoice.voiceName) {
      return;
    }
    void this.switchVoice(queuedVoice.voiceName, {
      announce: queuedVoice.announce,
      ...(queuedVoice.userTranscript ? { userTranscript: queuedVoice.userTranscript } : {}),
    });
  }

  /**
   * Hot-swaps the active upstream Gemini Live voice persona mid-call (`< 350ms`)
   * without tearing down the client microphone or browser `/api/managed/live` socket.
   * Flushes any queued old-voice audio via `audio.barge_in` and prompts the NEW voice
   * to confirm immediately on both `/v1beta/interactions/live` and `BidiGenerateContent`.
   */
  async switchVoice(
    nextVoiceName: string,
    options?: { announce?: boolean; userTranscript?: string },
  ): Promise<boolean> {
    const cleanVoice = nextVoiceName.trim();
    if (
      !cleanVoice ||
      this.isTearingDown() ||
      !this.attachedOptions ||
      !this.snapshotGetter ||
      (!this.activeCreds && this.lifecycleState !== 'connecting')
    ) {
      return false;
    }
    const announce = options?.announce !== false;
    if (
      this.attachedOptions.voiceName?.trim() === cleanVoice &&
      (this.connected ||
        this.lifecycleState === 'connecting' ||
        this.lifecycleState === 'reconnecting') &&
      (!this.pendingVoiceSwitch || this.pendingVoiceSwitch.voiceName === cleanVoice)
    ) {
      return true;
    }

    if (this.lifecycleState === 'connecting' || this.lifecycleState === 'reconnecting') {
      this.pendingVoiceSwitch = {
        voiceName: cleanVoice,
        announce,
        ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
      };
      return true;
    }

    this.lifecycleState = 'reconnecting';
    let target: { voiceName: string; announce: boolean; userTranscript?: string } | null = {
      voiceName: cleanVoice,
      announce,
      ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
    };
    let lastOk = false;

    try {
      while (target && !this.isTearingDown() && this.attachedOptions && this.activeCreds) {
        this.pendingVoiceSwitch = null;
        this.attachedOptions = {
          ...this.attachedOptions,
          voiceName: target.voiceName,
        };

        const activeSessionId = this.attachedOptions.sessionId;
        if (this.activeTransportKind === 'webrtc') {
          try {
            // Prepare the new voice interaction FIRST while the existing peer connection stays live
            // so the current voice's brief confirmation ("没问题，我来换一个。") finishes speaking
            // instead of getting muted mid-sentence during `POST /v1beta/interactions`.
            const prepared = await this.prepareWebRtcInteraction(
              this.attachedOptions,
              this.snapshotGetter,
            );
            if (this.isTearingDown()) {
              lastOk = false;
              break;
            }
            this.externalEventSender = null;
            this.lifecycleState = 'connecting';
            lastOk = true;
            const queued = this.pendingVoiceSwitch as {
              voiceName: string;
              announce: boolean;
              userTranscript?: string;
            } | null;
            const supersededByQueued = Boolean(queued && queued.voiceName !== target.voiceName);
            if (queued && !supersededByQueued) {
              this.pendingVoiceSwitch = null;
            }
            this.options.onWebRtcRenegotiate?.({
              interactionId: prepared.interactionId,
              model: prepared.model,
              voice: prepared.voice,
            });
          } catch (err) {
            lastOk = false;
            if (!this.isTearingDown()) {
              const safeErr = scrubSecretText(
                err instanceof Error ? err.message : 'Failed to switch Live WebRTC voice',
                this.activeCreds?.apiKey,
              );
              if (activeSessionId) {
                this.emit({
                  type: 'audio.error',
                  sessionId: activeSessionId,
                  error: safeErr,
                  timestamp: Date.now(),
                });
              }
              this.transitionToClosed(safeErr, 'abnormal', 1011);
            }
          }
          target = null;
          continue;
        }

        // Immediately silence any buffered old-voice audio on the browser before WebSocket swap
        if (activeSessionId) {
          this.emit({
            type: 'audio.barge_in',
            sessionId: activeSessionId,
            timestamp: Date.now(),
          });
        }

        const metadataPromise = this.loadConnectMetadata(
          this.attachedOptions.sessionId,
          this.snapshotGetter,
        );
        if (this.isTearingDown() || !this.activeCreds) {
          lastOk = false;
          break;
        }

        let connectedOk = false;
        let lastConnectErr: unknown = null;
        for (let attempt = 0; attempt < 2 && !this.isTearingDown(); attempt += 1) {
          try {
            await this.connectDuplexWebSocket(this.activeCreds, metadataPromise);
            connectedOk = true;
            break;
          } catch (err) {
            lastConnectErr = err;
            const safeMsg = scrubSecretText(
              err instanceof Error ? err.message : String(err),
              this.activeCreds.apiKey,
            );
            if (isNonRetryableErrorMessage(safeMsg)) {
              break;
            }
          }
        }

        if (!connectedOk) {
          lastOk = false;
          if (!this.isTearingDown()) {
            const safeErr = scrubSecretText(
              lastConnectErr instanceof Error
                ? lastConnectErr.message
                : 'Failed to switch Live voice upstream',
              this.activeCreds?.apiKey,
            );
            if (activeSessionId) {
              this.emit({
                type: 'audio.error',
                sessionId: activeSessionId,
                error: safeErr,
                timestamp: Date.now(),
              });
            }
            this.transitionToClosed(safeErr, 'abnormal', 1011);
          }
          break;
        }

        lastOk = true;

        // If a newer voice request arrived mid-handshake, keep switching to the latest request
        const queued = this.pendingVoiceSwitch as {
          voiceName: string;
          announce: boolean;
          userTranscript?: string;
        } | null;
        if (queued && queued.voiceName !== target.voiceName) {
          target = queued;
          this.lifecycleState = 'reconnecting';
          continue;
        }

        target = null;
      }
      return lastOk;
    } finally {
      if (this.lifecycleState !== 'connecting') {
        this.pendingVoiceSwitch = null;
      }
      if (this.lifecycleState === 'reconnecting') {
        this.transitionToClosed('voice_switch_aborted', 'abnormal', 1011);
      }
    }
  }

  /**
   * Make-before-break silent upstream context refresh for `gemini-live-duplex-1` WebSocket
   * sessions. Because `/v1beta/interactions/live` only accepts silent conversation seeding via
   * create-time `input_mode: "silent"` (never mid-session `event_type: "input"`), this dials a
   * replacement upstream session seeded with the latest `mainSession` IM + voice turns while
   * keeping the current socket live, then swaps atomically upon `interaction.created` with zero
   * browser disruption, zero unsolicited speech, and zero dropped tool calls.
   */
  async refreshSilentContext(): Promise<boolean> {
    if (
      this.isTearingDown() ||
      this.lifecycleState !== 'connected' ||
      this.activeTransportKind !== 'websocket' ||
      !this.attachedOptions ||
      !this.snapshotGetter ||
      !this.activeCreds ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      return false;
    }
    if (this.silentRefreshInFlight) {
      this.pendingSilentRefresh = true;
      return true;
    }

    this.silentRefreshInFlight = true;
    let swappedAny = false;
    try {
      do {
        this.pendingSilentRefresh = false;
        if (
          this.isTearingDown() ||
          this.lifecycleState !== 'connected' ||
          this.activeTransportKind !== 'websocket' ||
          !this.attachedOptions ||
          !this.snapshotGetter ||
          !this.activeCreds ||
          !this.ws ||
          this.ws.readyState !== WS_OPEN_STATE
        ) {
          break;
        }
        const ok = await this.performMakeBeforeBreakSilentRefresh();
        if (ok) {
          swappedAny = true;
        }
      } while (this.pendingSilentRefresh && !this.isTearingDown());
      return swappedAny;
    } finally {
      this.silentRefreshInFlight = false;
      this.pendingSilentRefresh = false;
    }
  }

  private async performMakeBeforeBreakSilentRefresh(): Promise<boolean> {
    const creds = this.activeCreds;
    const attached = this.attachedOptions;
    const snapGetter = this.snapshotGetter;
    const expectedOldWs = this.ws;
    if (!creds || !attached || !snapGetter || !expectedOldWs) {
      return false;
    }

    const model = this.resolveDuplexModel();
    const timeoutMs = Math.max(
      1_000,
      this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    );
    const metadataPromise = this.loadConnectMetadata(attached.sessionId, snapGetter);

    return await new Promise<boolean>((resolveRefresh) => {
      let settled = false;
      let promoted = false;
      let nextInteractionId: string | null = null;
      let nextUnbind: (() => void) | null = null;

      const wsUrl = buildGeminiInteractionsLiveWsUrl(creds.baseUrl, creds.apiKey);
      let nextWs: LiveWebSocketLike;
      try {
        nextWs = this.createWs(wsUrl);
      } catch {
        resolveRefresh(false);
        return;
      }
      if ('binaryType' in nextWs) {
        nextWs.binaryType = 'arraybuffer';
      }

      const cleanupDraft = (closeReason: string) => {
        clearTimeout(timer);
        const fn = nextUnbind;
        nextUnbind = null;
        try {
          fn?.();
        } catch {
          // Ignore detach errors
        }
        try {
          nextWs.close(1000, closeReason);
        } catch {
          // Ignore already-closed errors
        }
      };

      const finishFail = () => {
        if (settled || promoted) return;
        settled = true;
        if (this.activeSilentRefreshAbort === abortDraft) {
          this.activeSilentRefreshAbort = null;
        }
        cleanupDraft('Silent context refresh failed');
        resolveRefresh(false);
      };

      const abortDraft = () => {
        finishFail();
      };
      this.activeSilentRefreshAbort = abortDraft;

      const timer = setTimeout(() => {
        finishFail();
      }, timeoutMs);
      timer.unref?.();

      const promoteNextSocket = () => {
        if (settled || promoted) return;
        if (
          this.isTearingDown() ||
          this.lifecycleState !== 'connected' ||
          this.activeTransportKind !== 'websocket' ||
          this.ws !== expectedOldWs
        ) {
          finishFail();
          return;
        }
        settled = true;
        promoted = true;
        clearTimeout(timer);
        if (this.activeSilentRefreshAbort === abortDraft) {
          this.activeSilentRefreshAbort = null;
        }

        // Cleanly retire old socket (no close/error events emitted) and promote the freshly seeded socket.
        const oldUnbind = this.unbindWs;
        this.unbindWs = null;
        try {
          oldUnbind?.();
        } catch {
          // Ignore detach errors
        }
        if (expectedOldWs.readyState === WS_OPEN_STATE) {
          try {
            expectedOldWs.send(JSON.stringify({ event_type: 'interaction.complete' }));
          } catch {
            // Ignore close race
          }
        }
        try {
          expectedOldWs.close(1000, 'Silent context refreshed');
        } catch {
          // Ignore already-closed errors
        }

        this.ws = nextWs;
        this.unbindWs = nextUnbind;
        this.activeMode = 'interactions_live';
        this.activeModel = model;
        this.interactionId = nextInteractionId;
        this.lastAudioInputAt = Date.now();
        this.transcripts.clear();

        this.primeInteractionsLiveVadBaseline();
        this.flushPreConnectAudioQueue();
        this.startSilenceKeepaliveLoop();
        this.deliverInitialStageFrameAsync(metadataPromise);
        resolveRefresh(true);
      };

      nextUnbind = bindWebSocketHandlers(nextWs, {
        onOpen: () => {
          void (async () => {
            try {
              const { initialSnapshot, initialExtras } = await metadataPromise;
              if (
                settled ||
                this.isTearingDown() ||
                this.ws !== expectedOldWs ||
                nextWs.readyState !== WS_OPEN_STATE
              ) {
                finishFail();
                return;
              }
              const sysInstruction = this.composeSystemInstruction(
                initialSnapshot,
                initialExtras,
              );
              const silentSeedInput = this.buildSilentSeedInput(initialExtras);
              const voiceName = this.attachedOptions?.voiceName?.trim();
              nextWs.send(
                JSON.stringify({
                  event_type: 'interaction.create',
                  model,
                  store: false,
                  system_instruction: sysInstruction,
                  ...(silentSeedInput ? { input: silentSeedInput, input_mode: 'silent' } : {}),
                  generation_config: {
                    thinking_level: this.resolveThinkingLevel(),
                    ...(voiceName ? { speech_config: [{ voice: voiceName }] } : {}),
                  },
                  tools: this.getEffectiveLiveStageTools().map((tool) => ({
                    type: 'function',
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  })),
                }),
              );
            } catch {
              finishFail();
            }
          })();
        },
        onMessage: (rawData) => {
          void decodeWsMessageText(rawData)
            .then((txt) => {
              if (!txt) return;
              if (settled && (!promoted || this.ws !== nextWs)) return;
              let parsed: Record<string, unknown>;
              try {
                parsed = JSON.parse(txt) as Record<string, unknown>;
              } catch {
                return;
              }

              if (!settled) {
                if (parsed.event_type === 'interaction.created') {
                  if (typeof parsed.interaction_id === 'string') {
                    nextInteractionId = parsed.interaction_id;
                  }
                  promoteNextSocket();
                  return;
                }
                if (parsed.event_type === 'error' || parsed.error) {
                  finishFail();
                  return;
                }
                return;
              }

              if (this.ws !== nextWs) return;
              this.handleUpstreamEvent(parsed);
            })
            .catch(() => undefined);
        },
        onClose: (code, reason) => {
          if (!settled) {
            finishFail();
            return;
          }
          if (!promoted || this.ws !== nextWs) return;
          const cleanReason = scrubSecretText(reason || `code ${code}`, creds.apiKey);
          this.stopSilenceKeepaliveLoop();
          this.stopPreConnectFlushTimer();
          this.ws = null;
          const prevUnbind = this.unbindWs;
          this.unbindWs = null;
          try {
            prevUnbind?.();
          } catch {
            // Ignore detach errors
          }
          if (this.isTearingDown() || this.lifecycleState === 'reconnecting') {
            return;
          }
          if (isNonRetryableCloseCode(code, cleanReason)) {
            const sid = this.attachedOptions?.sessionId ?? '';
            if (sid) {
              this.emit({
                type: 'audio.error',
                sessionId: sid,
                error: cleanReason,
                timestamp: Date.now(),
              });
            }
            this.transitionToClosed(cleanReason, 'abnormal', code);
            return;
          }
          void this.runBoundedReconnect(`upstream_closed:${code}:${cleanReason}`, {
            immediateFirstAttempt: false,
          });
        },
        onError: (errText) => {
          if (!settled) {
            finishFail();
            return;
          }
          if (!promoted || this.ws !== nextWs || this.isTearingDown()) return;
          const sid = this.attachedOptions?.sessionId ?? '';
          this.emit({
            type: 'audio.error',
            sessionId: sid,
            error: scrubSecretText(errText, creds.apiKey),
            timestamp: Date.now(),
          });
        },
      });
    });
  }

  private cancelPendingReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const cancel = this.cancelReconnectWait;
    this.cancelReconnectWait = null;
    cancel?.();
  }

  private computeReconnectDelayMs(attempt: number, remainingBudgetMs: number): number {
    const baseDelay = Math.max(0, this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS);
    const maxDelay = Math.max(baseDelay, this.options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS);
    const jitterRatio = Math.max(
      0,
      Math.min(1, this.options.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO),
    );
    const expDelay = Math.min(maxDelay, baseDelay * 2 ** Math.max(0, attempt - 1));
    const jitterOffset = expDelay * jitterRatio * (Math.random() * 2 - 1);
    const jittered = Math.max(0, Math.min(maxDelay, Math.round(expDelay + jitterOffset)));
    return Math.max(0, Math.min(jittered, Math.max(0, remainingBudgetMs)));
  }

  private waitForReconnectDelay(delayMs: number): Promise<boolean> {
    if (delayMs <= 0) {
      return Promise.resolve(!this.isTearingDown());
    }
    return new Promise<boolean>((resolveWait) => {
      let settled = false;
      const finish = (proceed: boolean) => {
        if (settled) return;
        settled = true;
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        if (this.cancelReconnectWait === cancelFn) {
          this.cancelReconnectWait = null;
        }
        resolveWait(proceed);
      };
      const cancelFn = () => finish(false);
      this.cancelReconnectWait = cancelFn;
      this.reconnectTimer = setTimeout(() => {
        finish(!this.isTearingDown());
      }, delayMs);
      this.reconnectTimer.unref?.();
    });
  }

  private transitionToClosed(
    reason: string,
    closeKind: ManagedDuplexAudioCloseKind,
    code?: number,
  ): void {
    const prevSessionId = this.attachedOptions?.sessionId ?? '';
    this.cancelPendingReconnectTimer();
    const abortHandshake = this.activeHandshakeAbort;
    this.activeHandshakeAbort = null;
    abortHandshake?.();
    this.abortActiveProbes();
    this.activeWebRtcAbortController?.abort();
    this.activeWebRtcAbortController = null;
    this.cleanupSocketOnly();
    this.clearPreConnectAudioQueue();
    this.externalEventSender = null;
    this.lifecycleState = 'closed';

    if (!this.closedEventEmitted && prevSessionId) {
      this.closedEventEmitted = true;
      this.emit({
        type: 'audio.closed',
        sessionId: prevSessionId,
        reason: scrubSecretText(reason, this.activeCreds?.apiKey),
        closeKind,
        ...(code !== undefined ? { code } : {}),
        timestamp: Date.now(),
      });
    }
  }

  private async handleRequiresReconnection(
    triggerReason = 'interaction.requires_reconnection',
  ): Promise<void> {
    await this.runBoundedReconnect(triggerReason, { immediateFirstAttempt: true });
  }

  private async runBoundedReconnect(
    triggerReason: string,
    options?: { immediateFirstAttempt?: boolean },
  ): Promise<void> {
    if (
      this.isTearingDown() ||
      this.lifecycleState === 'reconnecting' ||
      !this.attachedOptions ||
      !this.snapshotGetter ||
      !this.activeCreds
    ) {
      return;
    }
    const initialSessionId = this.attachedOptions.sessionId;
    const getCurrentSessionId = () => this.attachedOptions?.sessionId ?? initialSessionId;
    const seenApiKeys = new Set<string>();
    if (this.activeCreds.apiKey) {
      seenApiKeys.add(this.activeCreds.apiKey);
    }
    const scrubReconnectError = (raw: string): string => {
      let safe = scrubSecretText(raw, this.activeCreds?.apiKey);
      for (const key of seenApiKeys) {
        if (key !== this.activeCreds?.apiKey) {
          safe = scrubSecretText(safe, key);
        }
      }
      return safe;
    };
    const safeTriggerReason = scrubReconnectError(triggerReason);
    const maxAttempts = Math.max(
      0,
      Math.floor(this.options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS),
    );
    const maxElapsedMs = Math.max(
      100,
      this.options.maxReconnectElapsedMs ?? DEFAULT_MAX_RECONNECT_ELAPSED_MS,
    );

    this.lifecycleState = 'reconnecting';
    this.cleanupSocketOnly();

    if (maxAttempts === 0) {
      this.emit({
        type: 'audio.error',
        sessionId: getCurrentSessionId(),
        error: safeTriggerReason,
        timestamp: Date.now(),
      });
      this.transitionToClosed(safeTriggerReason, 'abnormal', 1011);
      return;
    }

    const startedAt = Date.now();
    let lastErrorMessage = safeTriggerReason;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.isTearingDown()) {
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      const remainingBudgetMs = maxElapsedMs - elapsedMs;
      if (attempt > 1 && remainingBudgetMs <= 0) {
        lastErrorMessage = `Reconnect time budget exhausted after ${elapsedMs}ms (${lastErrorMessage})`;
        break;
      }

      const delayMs =
        attempt === 1 && options?.immediateFirstAttempt
          ? 0
          : this.computeReconnectDelayMs(attempt, remainingBudgetMs);

      this.emit({
        type: 'audio.reconnecting',
        sessionId: getCurrentSessionId(),
        attempt,
        maxAttempts,
        delayMs,
        reason: safeTriggerReason,
        timestamp: Date.now(),
      });

      const shouldProceed = await this.waitForReconnectDelay(delayMs);
      if (!shouldProceed || this.isTearingDown() || !this.attachedOptions || !this.snapshotGetter || !this.activeCreds) {
        return;
      }

      const currentSessionId = getCurrentSessionId();
      const preCredsElapsedMs = Date.now() - startedAt;
      const credsBudgetMs = Math.max(1, maxElapsedMs - preCredsElapsedMs);
      let credsTimedOut = false;
      let credsTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const freshCreds = await Promise.race([
          Promise.resolve(this.options.resolveCredentials(currentSessionId)),
          new Promise<never>((_, reject) => {
            credsTimer = setTimeout(() => {
              credsTimedOut = true;
              const nowElapsed = Date.now() - startedAt;
              reject(
                new Error(
                  `Reconnect time budget exhausted after ${nowElapsed}ms (${lastErrorMessage})`,
                ),
              );
            }, credsBudgetMs);
            credsTimer.unref?.();
          }),
        ]);
        if (this.isTearingDown() || !this.attachedOptions || !this.snapshotGetter) {
          return;
        }
        const freshApiKey = freshCreds.apiKey?.trim() ?? '';
        if (!freshApiKey) {
          lastErrorMessage = 'Google Gemini API key is not configured on the host.';
          break;
        }
        if (this.activeCreds?.apiKey) {
          seenApiKeys.add(this.activeCreds.apiKey);
        }
        seenApiKeys.add(freshApiKey);
        this.activeCreds = { ...freshCreds, apiKey: freshApiKey };
      } catch (err) {
        const safeErr = scrubReconnectError(err instanceof Error ? err.message : String(err));
        lastErrorMessage = safeErr;
        if (credsTimedOut || isNonRetryableErrorMessage(safeErr)) {
          break;
        }
        continue;
      } finally {
        if (credsTimer !== null) {
          clearTimeout(credsTimer);
        }
      }

      const postCredsElapsedMs = Date.now() - startedAt;
      if (maxElapsedMs - postCredsElapsedMs <= 0) {
        lastErrorMessage = `Reconnect time budget exhausted after ${postCredsElapsedMs}ms (${lastErrorMessage})`;
        break;
      }

      const metadataPromise = this.loadConnectMetadata(currentSessionId, this.snapshotGetter);

      if (this.isTearingDown() || !this.activeCreds) {
        return;
      }

      const candidateElapsedMs = Date.now() - startedAt;
      const candidateRemainingBudgetMs = maxElapsedMs - candidateElapsedMs;
      if (candidateRemainingBudgetMs <= 0) {
        lastErrorMessage = `Reconnect time budget exhausted after ${candidateElapsedMs}ms (${lastErrorMessage})`;
        break;
      }
      try {
        await this.connectDuplexWebSocket(this.activeCreds, metadataPromise, {
          handshakeTimeoutMs: candidateRemainingBudgetMs,
        });
        if (this.isTearingDown()) {
          this.cleanupSocketOnly();
          return;
        }
        this.emit({
          type: 'audio.ready',
          sessionId: getCurrentSessionId(),
          transportId: this.id,
          sampleRateHz: this.currentOutputSampleRateHz,
          timestamp: Date.now(),
        });
        this.drainPendingVoiceSwitch();
        return;
      } catch (err) {
        const safeErr = scrubReconnectError(err instanceof Error ? err.message : String(err));
        lastErrorMessage = safeErr;
        if (isNonRetryableErrorMessage(safeErr)) {
          break;
        }
      }
    }

    if (this.isTearingDown()) {
      return;
    }

    const safeFinalError = scrubReconnectError(lastErrorMessage);
    this.emit({
      type: 'audio.error',
      sessionId: getCurrentSessionId(),
      error: safeFinalError,
      timestamp: Date.now(),
    });
    this.transitionToClosed(safeFinalError, 'abnormal', 1011);
  }

  private cleanupSocketOnly(options?: { sendComplete?: boolean }): void {
    this.stopSilenceKeepaliveLoop();
    this.stopPreConnectFlushTimer();
    const unbind = this.unbindWs;
    this.unbindWs = null;
    try {
      unbind?.();
    } catch {
      // Ignore listener detach errors
    }
    const prev = this.ws;
    this.ws = null;
    if (prev) {
      if (options?.sendComplete && prev.readyState === WS_OPEN_STATE) {
        try {
          prev.send(JSON.stringify({ event_type: 'interaction.complete' }));
        } catch {
          // Ignore teardown send errors
        }
      }
      try {
        prev.close(1000, 'Detached');
      } catch {
        // Ignore already-closed errors
      }
    }
  }

  async detach(): Promise<void> {
    this.webrtcHandshakeEpoch += 1;
    const prevState = this.lifecycleState;
    const prevSessionId = this.attachedOptions?.sessionId;
    this.lifecycleState = 'detaching';
    this.cancelPendingReconnectTimer();
    const abortHandshake = this.activeHandshakeAbort;
    this.activeHandshakeAbort = null;
    abortHandshake?.();
    this.abortActiveProbes();
    this.activeWebRtcAbortController?.abort();
    this.activeWebRtcAbortController = null;
    this.pendingVoiceSwitch = null;
    if (this.externalEventSender) {
      try {
        this.externalEventSender({ event_type: 'interaction.complete' });
      } catch {
        // Ignore DataChannel teardown race
      }
      this.externalEventSender = null;
    }
    this.activeTransportKind = 'websocket';
    if (this.abortCleanup) {
      this.abortCleanup();
      this.abortCleanup = null;
    }
    this.abortActiveProbes();
    this.cleanupSocketOnly({ sendComplete: true });
    for (const active of this.activeToolCalls.values()) {
      active.cancelled = true;
      active.abort.abort();
    }
    this.activeToolCalls.clear();
    this.clearPreConnectAudioQueue();
    this.transcripts.clear();
    this.pendingToolSystemUpdates.length = 0;
    this.activeVisualOutput = null;
    this.attachedOptions = null;
    this.snapshotGetter = null;
    this.lifecycleState = 'closed';
    if (
      (prevState === 'connected' || prevState === 'reconnecting') &&
      prevSessionId &&
      !this.closedEventEmitted
    ) {
      this.closedEventEmitted = true;
      this.emit({
        type: 'audio.closed',
        sessionId: prevSessionId,
        reason: 'client_detached',
        closeKind: 'clean',
        code: 1000,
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
