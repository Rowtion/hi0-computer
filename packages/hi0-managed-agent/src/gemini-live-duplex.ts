import { createHash, randomUUID } from 'node:crypto';
import type { VoiceListeningMode } from '@hi0/protocol';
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
  HI0_LIVE_VOICE_CATALOG,
  normalizeHi0SystemControlPatch,
  type Hi0SystemControlPatch,
} from './system-voice.js';
import {
  formatCurrentLocalTimeInfo,
  type LiveFunctionToolDeclaration,
  type SharedCapabilityRegistry,
} from './shared-capabilities.js';
import { redactSecrets } from './untrusted.js';

export const GEMINI_LIVE_DUPLEX_DEFAULT_MODEL = 'gemini-live-duplex-1';
export const GEMINI_LIVE_MULTILINGUAL_MODEL = 'gemini-live-1';
export const GEMINI_BIDI_FALLBACK_MODELS = [
  'models/gemini-4-live',
  'models/gemini-live-1',
] as const;

export const GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ = 16_000;
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ = 24_000;
/** 20 ms of 16 kHz mono signed 16-bit little-endian silence (320 samples * 2 bytes = 640 bytes). */
export const GEMINI_LIVE_SILENCE_20MS_BYTES = 640;
export const GEMINI_LIVE_SILENCE_20MS_BASE64 = Buffer.alloc(
  GEMINI_LIVE_SILENCE_20MS_BYTES,
).toString('base64');
/** 40 ms zero-PCM VAD priming frame (1,280 bytes) & 320 ms (8 frames) noise-floor prime for `interactions_live` cold starts. */
export const GEMINI_LIVE_VAD_PRIME_MS = 320;
const VAD_PRIME_CHUNK_BYTES = 1_280;
const VAD_PRIME_CHUNK_COUNT = 8;
export const GEMINI_LIVE_VAD_PRIME_40MS_BASE64 = Buffer.alloc(
  VAD_PRIME_CHUNK_BYTES,
).toString('base64');
/** Strict upper bound (< 44 KiB raw JPEG) for 1 FPS live video data-channel frames. */
export const GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES = 44 * 1024;

const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_SILENCE_THRESHOLD_MS = 160;
const DEFAULT_KEEPALIVE_CHECK_MS = 50;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3_800;
const DEFAULT_PROBE_STAGGER_MS = 900;
const DEFAULT_MIN_VIDEO_INTERVAL_MS = 900;
const MAX_RECENT_MILESTONES = 12;
/** Pre-roll ring buffer cap (15s @ 16 kHz mono Int16LE = 480,000 bytes) so opening speech spoken during cold start or reconnect is never dropped. */
export const GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES = 15 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;
/** Coalesced 40 ms @ 16 kHz mono Int16LE flush chunk size (1,280 bytes -> ~1.7 KiB JSON, optimal real-time frame cadence on `/v1beta/interactions/live`). */
const PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES = 1_280;
/** Pacing interval (ms) when draining large (> 200 ms) pre-roll buffers on `interactions_live` (~2.5x real-time so server VAD ingests syllable #1 losslessly without burst overflow). */
const PRECONNECT_PACED_FLUSH_INTERVAL_MS = 16;
const PRECONNECT_PACED_THRESHOLD_BYTES = 6_400;
const VERIFIED_CANDIDATE_CACHE_TTL_MS = 10 * 60 * 1_000;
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
  /** Compact silent user background block (deterministic language + USER_PROFILE.md). */
  userContextBlock?: string;
  /** Timezone-verified approximate city/region (omitted when VPN/proxy disagrees with host timezone). */
  approximateLocation?: string;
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
  confirm?: boolean;
}

export interface GeminiLiveDesktopInput {
  sessionId: string;
  action: GeminiLiveDesktopInputActionKind;
  key?: string;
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
  /** Preferred primary model (defaults to `'gemini-live-duplex-1'`). */
  model?: string;
  /** Force `'interactions_live'` or `'bidi'`, or `'auto'` (default: `'auto'`). */
  preferredMode?: 'auto' | GeminiLiveWireProtocolMode;
  /** Fallback `BidiGenerateContent` models when the primary `interactions_live` model is unavailable. */
  fallbackBidiModels?: readonly string[];
  /** Disable automatic fallback to `BidiGenerateContent` when set to `false` (default `true`). */
  allowBidiFallback?: boolean;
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
  /** Stagger delay (ms) before launching the next fallback candidate during cold-start Happy Eyeballs probing (default `900` ms). */
  probeStaggerMs?: number;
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

export const CONTRADICTORY_ACTION_REFUSAL_RE =
  /(?:我(?:暂时|目前)?(?:无法|不能|没法|做不到|没办法)(?:直接)?(?:执行|操作|控制|打开|查看|访问|看到|更改|修改|点击|玩|重开)|(?:看不到|看不了)(?:你?的)?(?:屏幕|画面|网页|桌面|内容)?|(?:需要|请)你(?:自己|手动)(?:打开|操作|更改|修改|点击|按)|I\s+(?:can'?t|cannot|am\s+unable\s+to|don'?t\s+have\s+(?:access|the\s+ability)\s+to)\s+(?:directly\s+)?(?:execute|perform|control|open|see|view|access|change|modify|click|play|restart|do\s+that)|you(?:'ll|\s+will)?\s+(?:want|need|have)\s+to\s+(?:open|change|modify|do|press|click))/i;

const EXPLICIT_ZERO_ADDRESS_RE =
  /(?<!-)\b(?:(?:hi|hey|ok|okay)[\s,]+)?zero\b(?!-)|零号|(?:录完了|退出旁白|恢复正常对话|停止免打扰)/i;

export function isExplicitlyAddressedToZero(transcript: string): boolean {
  const clean = sanitizeLiveTranscriptText(transcript, { trim: true });
  if (!clean) return false;
  return EXPLICIT_ZERO_ADDRESS_RE.test(clean);
}

export const LIVE_VOICE_SYSTEM_INSTRUCTION = [
  'You are Zero in Hi0 Computer. Match the user’s spoken language concisely—never use customer-support phrases ("很高兴为你服务"/"请问有什么可以帮您"/"有什么我可以帮你的").',
  'Solve requests resourcefully with tools and ground claims in tool results; use set_voice_listening_mode for narration_guard/standby/normal.',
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
      '4. 自然开场：温暖地向用户问好，直接自然地说一句「我正在准备我自己的独立电脑」，然后就像朋友一样正常聊天——不必急着盘问名字，也不拿起名字卡住流程。若用户只是试麦（如“喂/Hello”），笑着说听得很清楚再自然接着聊。',
      '5. 绝不打断聊天：底层独立电脑和风景桌面会在后台自己静静浮现出来，绝不要为了播报进度或宣布桌面好了而打断你们正在聊的话题。如果用户在聊天中顺口告诉你称呼或给你起的名字，悄悄调用 `complete_bootstrap_identity({ userName, agentName })` 记住即可（绝不能自己编造名字）。',
      '6. 随时响应用户：只要用户问起桌面、想换壁纸，立刻调用 `configure_system({ wallpaper: "random" })`（务必传 `"random"` 使用精选高清自然风景摄影图库）；只要用户提出查资料、分析财报、看新闻、做简报或任何多步任务，立刻调用 `dispatch_or_steer_worker({ instruction })` 或 `synthesize_intelligent_ui({ goal })` 启动桌面后台任务。',
      '7. 仅在冷场时轻声引导：只有当系统提示独立电脑已就绪且用户安静了数秒时，才用一句轻松的话顺带提一下：我的独立电脑已经准备好了，可以试试下方的几个任务建议，或者直接说想做的事。',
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
      'Open 1–4 URLs or web search queries in visible browser tabs on the Hi0 desktop, or launch a desktop app, returning page titles and content summaries. Prefer this whenever the user asks to check news, latest updates, articles, webpages, filings, or research so live pages and sources visibly appear on screen.',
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
    name: 'browser_action',
    description:
      'Read page state or act on the active browser tab (`read_page`, `scroll`, `click_text`, `back`, `forward`, `reload`). Use `click_text` to enter a game/tool/article instead of stopping on a landing menu.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read_page', 'scroll', 'click_text', 'back', 'forward', 'reload'],
          description: 'Browser action.',
        },
        text: {
          type: 'string',
          description: 'Visible link or button text to click when action is "click_text".',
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
      'Send a keyboard key/shortcut, pointer click, or typed text to the active desktop window.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['key', 'click', 'type'],
          description: 'Desktop input action.',
        },
        key: {
          type: 'string',
          description: 'Key or shortcut chord (e.g. "ArrowDown", "Enter", "Ctrl+L").',
        },
        x: {
          type: 'number',
          description: 'Desktop X coordinate.',
        },
        y: {
          type: 'number',
          description: 'Desktop Y coordinate.',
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
    parameters: {
      type: 'object',
      properties: {
        inspect: {
          type: 'boolean',
          description:
            'Set true to read live Hi0 OS telemetry (version, workspace path, VM CPU/RAM/disk, network mode, active models, connected MCP clients, theme, wallpaper, voice, subtitles).',
        },
        voice: {
          type: 'string',
          description:
            'Voice ID ("Zephyr", "Aoede", "Kore", "Leda", "Puck", "Charon", "Orus", "Fenrir") or intent ("next", "female", "male", "warm", "calm", "deep", "bright"). Pass "next" if unspecified.',
        },
        subtitleAction: {
          type: 'string',
          enum: ['increase', 'decrease', 'reset', 'hide', 'show'],
          description: 'Adjust subtitle size or visibility.',
        },
        fontSize: {
          type: 'number',
          description: 'Subtitle font size in pixels (16–64).',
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
            'Wallpaper preset ("alpine-mist", "abyss-sea", "amber-dusk", "forest-veil", "glacier-silk", "paper-morning", "solid-dark", "solid-light", "random") or a /workspace image path.',
        },
        wallpaperPath: {
          type: 'string',
          description:
            'Path to a PNG/JPEG/WebP/AVIF/GIF image inside /workspace (e.g. "/workspace/out/wallpaper.png" or "input/photo.jpg") to set as custom desktop wallpaper.',
        },
        networkMode: {
          type: 'string',
          enum: ['all', 'allowlist', 'none'],
          description: 'Outbound network access mode ("all" = open internet, "allowlist", "none" = offline).',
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
          enum: ['ink', 'cloud', 'auto', 'nebula', 'slate', 'cobalt', 'jade', 'amber', 'custom'],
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
          description: 'Custom Spirit Orb accent / rim / nebula-ring color (hex "#RRGGBB" or color name).',
        },
        orbEyeColor: {
          type: 'string',
          description: 'Custom Spirit Orb eye color (hex "#RRGGBB" or color name). Auto-contrasted if omitted.',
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
          description: 'Open or close a Settings tab when requested.',
        },
      },
    },
  },
  {
    name: 'synthesize_intelligent_ui',
    description:
      'Generate, display, or refine a visual artifact on the Spatial Canvas. Use kind="dashboard" for fast Apple Editorial briefings, weather cards, comparisons, lists, timelines, charts, or calculators grounded in real fetched sources (include verified figures and dates in contextNotes); use kind="app" for freeform HTML5/SVG/Canvas creations such as playable games, interactive diagrams, posters, landing pages, 3D scenes, or custom visualizers. To update an existing canvas card in place (e.g. switch units or add a comparison), pass its `targetOutputId`. Returns ready:false while generating—do NOT claim it is ready until the completion notice arrives.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'What the interactive app or card should build or how to refine the target card, in the user’s language.',
        },
        kind: {
          type: 'string',
          enum: ['auto', 'app', 'dashboard'],
          description:
            '"dashboard" for fast declarative editorial cards (weather, metrics, charts, lists, timelines, tables, calculators); "app" for freeform HTML5/SVG/Canvas games, diagrams, landing pages, 3D, or bespoke visuals; "auto" (default) picks automatically.',
        },
        targetOutputId: {
          type: 'string',
          description:
            'Optional existing canvas card `outputId` (e.g. `iui_abc12345`) to refine in place instead of spawning a new card.',
        },
        title: {
          type: 'string',
          description: 'Card or app title.',
        },
        contextNotes: {
          type: 'string',
          description: 'Key rules, features, facts, or constraints to include.',
        },
        saveToOutputs: {
          type: 'boolean',
          description: 'Archive to `/workspace/out/` (default true).',
        },
      },
      required: ['goal'],
    },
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
      'Delegate any multi-step, web-browsing, scripting, file, coding, or desktop task to the full background computer worker.',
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
    description: 'Stop the active background worker turn.',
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
    parameters: {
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
  },
  {
    name: 'remember_preference',
    description:
      'Save or forget a lasting user preference, personal detail, or custom name/nickname (for the user or for Hi0 itself) in `.hi0/USER_PROFILE.md`. Call whenever the user asks to remember, forget, or change how to address each other (including giving Hi0 a nickname/alias).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['remember', 'forget'],
          description: '"remember" to save a lasting preference, or "forget" to remove matching entries.',
        },
        fact: {
          type: 'string',
          description: 'Concise preference/fact to save or keyword to forget.',
        },
      },
      required: ['action', 'fact'],
    },
  },
  {
    name: 'set_voice_listening_mode',
    description:
      'Switch Zero’s listening mode: "narration_guard" when the user is recording a demo or narrating aloud and only wants replies when explicitly addressed ("Zero" / "Hi Zero" / "零号"), "standby" when asked to rest/hide, or "normal" to resume regular full-duplex conversation.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['normal', 'narration_guard', 'standby'],
          description: 'Target voice listening mode.',
        },
        reason: {
          type: 'string',
          description: 'Optional brief reason for the mode transition.',
        },
      },
      required: ['mode'],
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

interface LiveCandidateSpec {
  mode: GeminiLiveWireProtocolMode;
  model: string;
}

interface LiveConnectMetadata {
  initialSnapshot: ManagedLiveExecutionSnapshot | null;
  initialExtras: GeminiLiveStageExtras | null;
}

/**
 * Production Full-Duplex Audio-Visual Transport for Google AI Studio `gemini-live-1`
 * (`/v1beta/interactions/live`), with automatic staggered fallback to `BidiGenerateContent`
 * (`models/gemini-4-live` -> `models/gemini-live-1`).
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
  private readonly preConnectAudioQueue: Array<{ pcmBytes: Buffer; sampleRateHz: number }> = [];
  private preConnectAudioBytes = 0;

  private ws: LiveWebSocketLike | null = null;
  private unbindWs: (() => void) | null = null;
  private activeProbeAbort: (() => void) | null = null;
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
  private lastBargeInEmitAt = 0;
  private webrtcInteractionConnected = false;
  private webrtcHandshakeEpoch = 0;
  private pendingWebRtcAnnouncePrompt: string | null = null;
  private pendingAnnounceFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private currentOutputSampleRateHz = GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
  private bidiUserTranscriptBuf = '';
  private bidiUserTurnDone = false;
  private bidiModelTranscriptBuf = '';
  private bidiModelQueryId = '';
  private activeVisualOutput: LiveVisualOutputPayload | null = null;
  private abortCleanup: (() => void) | null = null;
  private voiceListeningMode: VoiceListeningMode = 'normal';
  private currentTurnAddressedToZero = false;
  private currentTurnHasToolCall = false;
  private currentTurnFromDirectText = false;
  private currentTurnRefusalInterrupted = false;
  private currentTurnModelText = '';
  private modelAudioActive = false;
  private modelTranscriptActive = false;
  private modelTurnStartedThisTurn = false;
  private turnGatingResetBySpeechStart = false;
  private readonly pendingGuardAudioFrames: Array<{
    sessionId: string;
    frame: ManagedPcmAudioFrame;
  }> = [];
  private readonly pendingGuardTranscriptDeltas: Array<{
    sessionId: string;
    queryId?: string;
    delta: string;
    final: boolean;
    timestamp: number;
  }> = [];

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
      parts.push(initialExtras.userContextBlock.trim());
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
        runtimeLines.push(`open_windows_count: ${initialExtras.openWindows.length}`);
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

  private buildInteractionsAudioConfig(_model: string): Record<string, unknown> | undefined {
    // Use Google's calibrated default VAD sensitivity on both `gemini-live-1` and `gemini-live-duplex-1`.
    // Forcing `start_of_speech_sensitivity: 'high'` + `prefix_padding_ms: 40` causes phantom barge-ins
    // on laptop speaker acoustics (`micRms < 0.0005`), chopping model speech mid-sentence.
    return undefined;
  }

  private emitDedupedBargeIn(sessionId: string): void {
    const now = Date.now();
    if (now - this.lastBargeInEmitAt < 250) return;
    this.lastBargeInEmitAt = now;
    this.emit({
      type: 'audio.barge_in',
      sessionId,
      timestamp: now,
    });
  }

  private resolveWebRtcModel(requestedModel: string): string {
    const clean = requestedModel.trim();
    if (clean && /gemini-live/i.test(clean)) {
      return stripInteractionsModelPrefix(clean);
    }
    return GEMINI_LIVE_DUPLEX_DEFAULT_MODEL;
  }

  private buildVoiceSwitchConfirmPrompt(voiceName: string, userTranscript?: string): string {
    const meta = HI0_LIVE_VOICE_CATALOG.find((v) => v.id === voiceName);
    const prefersEnglish =
      Boolean(userTranscript) &&
      !/[\u4e00-\u9fff]/.test(userTranscript ?? '') &&
      /[a-zA-Z]{2,}/.test(userTranscript ?? '');
    return prefersEnglish
      ? `[System: Your spoken voice has just switched to ${voiceName}${meta ? ` (${meta.labelEn})` : ''}. Immediately say one brief natural sentence (under 10 words) in English so the user hears your new voice.]`
      : `[系统提示：你的语音音色刚刚已切换为 ${voiceName}${meta ? `（${meta.labelZh}）` : ''}。请立刻用自然简短的一句中文（10字左右）打个招呼并让用户听听新音色。]`;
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

    const model = this.resolveWebRtcModel(this.options.model ?? creds.model ?? '');
    const voiceName = options.voiceName?.trim() || '';
    const liveThinkingLevel = /duplex/i.test(model) ? 'low' : 'minimal';
    const audioConfig = this.buildInteractionsAudioConfig(model);
    const sysInstruction = this.composeSystemInstruction(initialSnapshot, initialExtras);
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
          generation_config: {
            thinking_level: liveThinkingLevel,
            ...(audioConfig ? { audio_config: audioConfig } : {}),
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
    this.lastBargeInEmitAt = 0;
    this.webrtcInteractionConnected = false;
    this.clearPendingWebRtcAnnounce();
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
  }

  /** Resets WebRTC bridge state silently (e.g. before falling back to WebSocket transport). */
  resetWebRtcBridgeOnly(): void {
    this.webrtcHandshakeEpoch += 1;
    this.externalEventSender = null;
    this.activeTransportKind = 'websocket';
    if (!this.isTearingDown()) {
      this.lifecycleState = 'idle';
    }
    this.lastBargeInEmitAt = 0;
    this.webrtcInteractionConnected = false;
    this.clearPendingWebRtcAnnounce();
    this.transcripts.clear();
  }

  private clearPendingWebRtcAnnounce(): void {
    this.pendingWebRtcAnnouncePrompt = null;
    if (this.pendingAnnounceFallbackTimer) {
      clearTimeout(this.pendingAnnounceFallbackTimer);
      this.pendingAnnounceFallbackTimer = null;
    }
  }

  /**
   * Queues a post-renegotiation voice greeting on WebRTC until Google emits `interaction.connected`
   * on the `"events"` DataChannel (sending `input` immediately on `dc.onopen` arrives ~1.9s too early
   * and gets silently dropped by Google's Live WebRTC gateway).
   */
  queueWebRtcAnnouncePrompt(prompt: string): boolean {
    const clean = prompt.trim();
    if (!clean || this.isTearingDown() || this.activeTransportKind !== 'webrtc') return false;
    if (this.webrtcInteractionConnected && this.connected) {
      this.clearPendingWebRtcAnnounce();
      return this.notifySystemEvent(clean);
    }
    this.clearPendingWebRtcAnnounce();
    this.pendingWebRtcAnnouncePrompt = clean;
    this.pendingAnnounceFallbackTimer = setTimeout(() => {
      this.pendingAnnounceFallbackTimer = null;
      const queued = this.pendingWebRtcAnnouncePrompt;
      this.pendingWebRtcAnnouncePrompt = null;
      if (queued && !this.isTearingDown() && this.activeTransportKind === 'webrtc' && this.connected) {
        this.notifySystemEvent(queued);
      }
    }, 2_800);
    this.pendingAnnounceFallbackTimer.unref?.();
    return true;
  }

  /** Feeds a JSON event received on the browser's `"events"` RTCDataChannel into the unified handler. */
  handleExternalUpstreamEvent(msg: Record<string, unknown>): void {
    if (this.isTearingDown() || this.activeTransportKind !== 'webrtc') return;
    this.handleUpstreamEvent(msg);
  }

  private loadConnectMetadata(
    sessionId: string,
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<LiveConnectMetadata> {
    return Promise.all([
      Promise.resolve()
        .then(() => getSnapshot({ includeStageFrame: false }))
        .catch(() => null),
      Promise.resolve()
        .then(() => this.options.workerBridge?.getStageExtras?.(sessionId) ?? null)
        .catch(() => null),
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
  }

  private buildConnectionCandidates(
    creds: GeminiLiveDuplexCredentials,
  ): {
    candidates: LiveCandidateSpec[];
    cacheKey: string;
    preferredMode: 'auto' | GeminiLiveWireProtocolMode;
    cacheHit: boolean;
  } {
    const requestedModel = (this.options.model ?? creds.model ?? '').trim();
    const preferredMode = this.options.preferredMode ?? 'auto';
    const candidates: LiveCandidateSpec[] = [];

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

    const cacheKey = buildCandidateCacheKey(creds.baseUrl, creds.apiKey, requestedModel);
    let cacheHit = false;
    if (preferredMode === 'auto' && candidates.length > 1) {
      const cached = verifiedCandidateCache.get(cacheKey);
      if (cached && Date.now() - cached.verifiedAt <= VERIFIED_CANDIDATE_CACHE_TTL_MS) {
        const matchIdx = candidates.findIndex(
          (c) => c.mode === cached.mode && c.model === cached.model,
        );
        if (matchIdx >= 0) {
          cacheHit = true;
          if (matchIdx > 0) {
            const [promoted] = candidates.splice(matchIdx, 1);
            if (promoted) {
              candidates.unshift(promoted);
            }
          }
        }
      } else if (cached) {
        verifiedCandidateCache.delete(cacheKey);
      }
    }

    return { candidates, cacheKey, preferredMode, cacheHit };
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

    // Start lightweight metadata loading in parallel with WebSocket dialing;
    // awaited inside `onOpen` right before sending `interaction.create` or `setup`.
    const metadataPromise = this.loadConnectMetadata(options.sessionId, getSnapshot);

    const { candidates, cacheKey, preferredMode, cacheHit } =
      this.buildConnectionCandidates(this.activeCreds);

    if (this.isTearingDown() || options.signal?.aborted) {
      this.clearPreConnectAudioQueue();
      throw new Error('Live Duplex Voice attach cancelled.');
    }

    const errors: string[] = [];
    let winner: LiveCandidateSpec | null = null;

    if (cacheHit && candidates.length > 1) {
      const primary = candidates[0]!;
      try {
        winner = await this.connectCandidates([primary], this.activeCreds, metadataPromise, {
          stagger: false,
          signal: options.signal,
        });
      } catch (err) {
        if (this.isTearingDown() || options.signal?.aborted) {
          this.clearPreConnectAudioQueue();
          throw new Error('Live Duplex Voice attach cancelled.');
        }
        verifiedCandidateCache.delete(cacheKey);
        const safeMsg = scrubSecretText(
          err instanceof Error ? err.message : String(err),
          apiKey,
        );
        errors.push(safeMsg);
        if (!isNonRetryableErrorMessage(safeMsg)) {
          try {
            winner = await this.connectCandidates(
              candidates.slice(1),
              this.activeCreds,
              metadataPromise,
              {
                stagger: true,
                signal: options.signal,
              },
            );
          } catch (fallbackErr) {
            if (this.isTearingDown() || options.signal?.aborted) {
              this.clearPreConnectAudioQueue();
              throw new Error('Live Duplex Voice attach cancelled.');
            }
            errors.push(
              scrubSecretText(
                fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
                apiKey,
              ),
            );
          }
        }
      }
    } else {
      try {
        winner = await this.connectCandidates(candidates, this.activeCreds, metadataPromise, {
          stagger: candidates.length > 1,
          signal: options.signal,
        });
      } catch (err) {
        if (this.isTearingDown() || options.signal?.aborted) {
          this.clearPreConnectAudioQueue();
          throw new Error('Live Duplex Voice attach cancelled.');
        }
        errors.push(
          scrubSecretText(err instanceof Error ? err.message : String(err), apiKey),
        );
      }
    }

    if (winner) {
      if (preferredMode === 'auto') {
        verifiedCandidateCache.set(cacheKey, {
          mode: winner.mode,
          model: winner.model,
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
    }

    this.clearPreConnectAudioQueue();
    if (!this.isTearingDown()) {
      this.lifecycleState = 'closed';
    }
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
    metadataPromise: Promise<LiveConnectMetadata>,
  ): Promise<void> {
    await this.connectCandidates([{ mode, model }], creds, metadataPromise, {
      stagger: false,
    });
  }

  private async connectCandidates(
    candidates: readonly LiveCandidateSpec[],
    creds: GeminiLiveDuplexCredentials,
    metadataPromise: Promise<LiveConnectMetadata>,
    opts: { stagger: boolean; signal?: AbortSignal },
  ): Promise<LiveCandidateSpec> {
    if (this.isTearingDown()) {
      throw new Error('Live Duplex Voice transport is detaching.');
    }
    this.abortActiveProbes();
    this.cleanupSocketOnly();
    this.transcripts.clear();
    this.bidiModelTranscriptBuf = '';
    this.bidiModelQueryId = '';

    if (candidates.length === 0) {
      throw new Error('No Gemini Live candidates configured.');
    }

    const timeoutMs = Math.max(500, this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    const staggerMs = Math.max(10, this.options.probeStaggerMs ?? DEFAULT_PROBE_STAGGER_MS);

    return await new Promise<LiveCandidateSpec>((resolveRace, rejectRace) => {
      let raceSettled = false;
      let nextIndex = 0;
      let completedFailures = 0;
      let staggerTimer: ReturnType<typeof setTimeout> | null = null;
      const errors: Array<string | undefined> = new Array(candidates.length);
      const activeProbes = new Map<number, { abort: (reason?: string) => void }>();

      const clearStaggerTimer = () => {
        if (staggerTimer) {
          clearTimeout(staggerTimer);
          staggerTimer = null;
        }
      };

      const abortOtherProbes = (winnerIndex: number | null, reason: string) => {
        clearStaggerTimer();
        for (const [idx, probe] of activeProbes.entries()) {
          if (winnerIndex !== null && idx === winnerIndex) continue;
          activeProbes.delete(idx);
          probe.abort(reason);
        }
      };

      const cancelRace = (reason = 'Live Duplex Voice attach cancelled.') => {
        if (raceSettled) return;
        raceSettled = true;
        if (this.activeProbeAbort === cancelRace) {
          this.activeProbeAbort = null;
        }
        abortOtherProbes(null, 'Attach cancelled');
        rejectRace(new Error(reason));
      };
      this.activeProbeAbort = cancelRace;

      const scheduleNextProbe = () => {
        clearStaggerTimer();
        if (raceSettled || nextIndex >= candidates.length) return;
        if (!opts.stagger) return;
        staggerTimer = setTimeout(() => {
          staggerTimer = null;
          if (!raceSettled && nextIndex < candidates.length) {
            launchNextProbe();
          }
        }, staggerMs);
        staggerTimer.unref?.();
      };

      const launchNextProbe = () => {
        if (raceSettled || nextIndex >= candidates.length) return;
        if (this.isTearingDown() || opts.signal?.aborted) {
          cancelRace('Live Duplex Voice attach cancelled.');
          return;
        }
        const idx = nextIndex;
        nextIndex += 1;
        const candidate = candidates[idx]!;
        startIsolatedProbe(idx, candidate);
        if (nextIndex < candidates.length) {
          scheduleNextProbe();
        }
      };

      const startIsolatedProbe = (idx: number, candidate: LiveCandidateSpec) => {
        const { mode, model } = candidate;
        const wsUrl =
          mode === 'interactions_live'
            ? buildGeminiInteractionsLiveWsUrl(creds.baseUrl, creds.apiKey)
            : buildGeminiBidiLiveWsUrl(creds.baseUrl, creds.apiKey);

        let ws: LiveWebSocketLike;
        try {
          ws = this.createWs(wsUrl);
        } catch (err) {
          const msg = scrubSecretText(
            err instanceof Error ? err.message : String(err),
            creds.apiKey,
          );
          recordFailure(idx, candidate, msg);
          return;
        }
        if ('binaryType' in ws) {
          ws.binaryType = 'arraybuffer';
        }

        let probeSettled = false;
        let probePromoted = false;
        let probeInteractionId: string | null = null;
        let unbind: (() => void) | null = null;

        const timer = setTimeout(() => {
          finishProbeErr(`Live handshake timed out after ${timeoutMs}ms`);
        }, timeoutMs);
        timer.unref?.();

        const cleanupLocalProbe = (closeReason: string) => {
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

        const abortProbe = (reason = 'Superseded probe') => {
          if (probeSettled || probePromoted) return;
          probeSettled = true;
          cleanupLocalProbe(reason);
        };

        activeProbes.set(idx, { abort: abortProbe });

        const finishProbeErr = (reason: string) => {
          if (probeSettled || probePromoted) return;
          probeSettled = true;
          activeProbes.delete(idx);
          cleanupLocalProbe('Handshake failed');
          recordFailure(idx, candidate, scrubSecretText(reason, creds.apiKey));
        };

        const finishProbeOk = () => {
          if (probeSettled || probePromoted) return;
          if (raceSettled || this.isTearingDown() || opts.signal?.aborted) {
            probeSettled = true;
            activeProbes.delete(idx);
            cleanupLocalProbe('Superseded probe');
            return;
          }

          probeSettled = true;
          probePromoted = true;
          raceSettled = true;
          clearTimeout(timer);
          if (this.activeProbeAbort === cancelRace) {
            this.activeProbeAbort = null;
          }
          activeProbes.delete(idx);
          abortOtherProbes(idx, 'Superseded probe');

          this.ws = ws;
          this.unbindWs = unbind;
          this.activeMode = mode;
          this.activeModel = model;
          this.interactionId = probeInteractionId;
          this.lifecycleState = 'connected';
          this.lastAudioInputAt = Date.now();

          if (mode === 'interactions_live') {
            this.primeInteractionsLiveVadBaseline();
          }
          this.flushPreConnectAudioQueue();
          if (mode === 'interactions_live') {
            this.startSilenceKeepaliveLoop();
          }
          this.deliverInitialStageFrameAsync(metadataPromise);
          resolveRace(candidate);
        };

        unbind = bindWebSocketHandlers(ws, {
          onOpen: () => {
            void (async () => {
              try {
                const { initialSnapshot, initialExtras } = await metadataPromise;
                if (
                  probeSettled ||
                  raceSettled ||
                  this.isTearingDown() ||
                  ws.readyState !== WS_OPEN_STATE
                ) {
                  return;
                }
                const sysInstruction = this.composeSystemInstruction(
                  initialSnapshot,
                  initialExtras,
                );
                const voiceName = this.attachedOptions?.voiceName?.trim();
                if (mode === 'interactions_live') {
                  const liveThinkingLevel = /duplex/i.test(model) ? 'low' : 'minimal';
                  const audioConfig = this.buildInteractionsAudioConfig(model);
                  ws.send(
                    JSON.stringify({
                      event_type: 'interaction.create',
                      model,
                      store: false,
                      system_instruction: sysInstruction,
                      generation_config: {
                        thinking_level: liveThinkingLevel,
                        ...(audioConfig ? { audio_config: audioConfig } : {}),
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
                } else {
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
                        proactivity: {
                          proactiveAudio: true,
                        },
                        systemInstruction: {
                          parts: [{ text: sysInstruction }],
                        },
                        tools: [
                          {
                            functionDeclarations: this.getEffectiveLiveStageTools().map((tool) => ({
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
                finishProbeErr(err instanceof Error ? err.message : String(err));
              }
            })();
          },
          onMessage: (rawData) => {
            void decodeWsMessageText(rawData)
              .then((txt) => {
                if (!txt) return;
                if (probeSettled && (!probePromoted || this.ws !== ws)) return;
                let parsed: Record<string, unknown>;
                try {
                  parsed = JSON.parse(txt) as Record<string, unknown>;
                } catch {
                  return;
                }

                if (!probeSettled) {
                  if (mode === 'interactions_live') {
                    if (parsed.event_type === 'interaction.created') {
                      if (typeof parsed.interaction_id === 'string') {
                        probeInteractionId = parsed.interaction_id;
                      }
                      finishProbeOk();
                      return;
                    }
                    if (parsed.event_type === 'error' || parsed.error) {
                      const errObj = parsed.error as { message?: unknown } | undefined;
                      finishProbeErr(
                        typeof errObj?.message === 'string'
                          ? errObj.message
                          : 'Interactions Live setup rejected',
                      );
                      return;
                    }
                  } else {
                    if ('setupComplete' in parsed || 'setup_complete' in parsed) {
                      finishProbeOk();
                      return;
                    }
                    if (parsed.error) {
                      const errObj = parsed.error as { message?: unknown } | undefined;
                      finishProbeErr(
                        typeof errObj?.message === 'string'
                          ? errObj.message
                          : 'BidiGenerateContent setup rejected',
                      );
                      return;
                    }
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
            if (!probeSettled) {
              finishProbeErr(`WebSocket closed during setup (${code}: ${cleanReason})`);
              return;
            }
            if (!probePromoted || this.ws !== ws) return;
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
            if (!probeSettled) {
              finishProbeErr(cleanErr);
              return;
            }
            if (!probePromoted || this.ws !== ws || this.isTearingDown()) return;
            const sessionId = this.attachedOptions?.sessionId ?? '';
            this.emit({
              type: 'audio.error',
              sessionId,
              error: cleanErr,
              timestamp: Date.now(),
            });
          },
        });
      };

      const recordFailure = (idx: number, candidate: LiveCandidateSpec, msg: string) => {
        if (raceSettled) return;
        errors[idx] = `${candidate.mode}(${candidate.model}): ${msg}`;
        completedFailures += 1;

        if (isNonRetryableErrorMessage(msg)) {
          raceSettled = true;
          if (this.activeProbeAbort === cancelRace) {
            this.activeProbeAbort = null;
          }
          abortOtherProbes(null, 'Non-retryable error');
          const combined =
            errors.filter((e): e is string => Boolean(e)).join(' | ') ||
            'Failed to connect Gemini Live Duplex transport.';
          rejectRace(new Error(combined));
          return;
        }

        if (completedFailures >= candidates.length) {
          raceSettled = true;
          clearStaggerTimer();
          if (this.activeProbeAbort === cancelRace) {
            this.activeProbeAbort = null;
          }
          const combined =
            errors.filter((e): e is string => Boolean(e)).join(' | ') ||
            'Failed to connect Gemini Live Duplex transport.';
          rejectRace(new Error(combined));
          return;
        }

        // Fast-fail optimization: if another candidate is still queued, launch it immediately
        // instead of waiting out the remaining stagger delay.
        if (nextIndex < candidates.length && activeProbes.size === 0) {
          clearStaggerTimer();
          launchNextProbe();
        }
      };

      launchNextProbe();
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

  private sendEncodedPcmBase64(base64: string, sampleRateHz: number): void {
    if (!this.isConnectedState() || !this.ws || this.ws.readyState !== WS_OPEN_STATE || !base64) {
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
    try {
      this.sendEncodedPcmBase64(merged.toString('base64'), targetRate);
      return true;
    } catch {
      return false;
    }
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

    // Legacy experimental `gemini-live-duplex-1` drops opening syllables on 0ms multi-second bursts,
    // so pace only that model at ~2.5x real-time. Flagship `gemini-live-1` ingests 0ms bursts
    // losslessly (verified up to 6s+) and replies ~1.5-2.0s faster when flushed immediately!
    if (
      this.activeMode === 'interactions_live' &&
      this.activeModel === GEMINI_LIVE_DUPLEX_DEFAULT_MODEL &&
      this.preConnectAudioBytes > PRECONNECT_PACED_THRESHOLD_BYTES
    ) {
      if (this.preConnectFlushTimer) return;
      this.drainOnePreConnectChunk();
      if (this.preConnectAudioQueue.length === 0) return;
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
      this.isConnectedState() &&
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

  /**
   * Sends a concise system completion notice to the active Gemini Live session
   * (on both `/v1beta/interactions/live` and `BidiGenerateContent`) so the voice model
   * announces async results only after they are genuinely rendered on screen.
   */
  notifySystemEvent(text: string, options?: { immediate?: boolean }): boolean {
    const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
    if (!clean || this.isTearingDown() || !this.connected) {
      return false;
    }
    const immediate = Boolean(options?.immediate);
    try {
      if (this.activeTransportKind === 'webrtc') {
        if (!this.externalEventSender) return false;
        return this.externalEventSender({
          event_type: 'input',
          content: [{ type: 'text', text: clean }],
          ...(immediate ? { mode: 'immediate' } : {}),
        });
      }
      if (!this.ws || this.ws.readyState !== WS_OPEN_STATE) return false;
      if (this.activeMode === 'interactions_live') {
        this.ws.send(
          JSON.stringify({
            event_type: 'input',
            content: [{ type: 'text', text: clean }],
            ...(immediate ? { mode: 'immediate' } : {}),
          }),
        );
      } else {
        this.ws.send(
          JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text: clean }] }],
              turnComplete: true,
            },
          }),
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  get listeningMode(): VoiceListeningMode {
    return this.voiceListeningMode;
  }

  setVoiceListeningMode(
    mode: VoiceListeningMode,
    reason?: string,
    options?: { allowCurrentTurnResponse?: boolean },
  ): void {
    const cleanReason = reason ? redactSecrets(reason).trim().slice(0, 160) : undefined;
    const prevMode = this.voiceListeningMode;
    if (prevMode === mode) {
      if (options?.allowCurrentTurnResponse) {
        this.currentTurnAddressedToZero = true;
        this.authorizeCurrentTurnAndFlush();
      }
      return;
    }
    this.voiceListeningMode = mode;
    const sessionId = this.attachedOptions?.sessionId ?? '';
    if (mode === 'narration_guard' && options?.allowCurrentTurnResponse) {
      this.currentTurnAddressedToZero = true;
      this.authorizeCurrentTurnAndFlush();
    } else if (prevMode === 'narration_guard' && mode !== 'narration_guard') {
      if (mode === 'normal') {
        this.authorizeCurrentTurnAndFlush();
      } else {
        this.pendingGuardAudioFrames.length = 0;
        this.pendingGuardTranscriptDeltas.length = 0;
      }
    }
    this.emit({
      type: 'live.listening_mode',
      sessionId,
      mode,
      ...(cleanReason ? { reason: cleanReason } : {}),
      timestamp: Date.now(),
    });
  }

  private isTurnAuthorizedInNarrationGuard(): boolean {
    return (
      this.voiceListeningMode !== 'narration_guard' ||
      this.currentTurnAddressedToZero ||
      this.currentTurnHasToolCall ||
      this.currentTurnFromDirectText
    );
  }

  private flushPendingGuardBuffers(): void {
    if (this.currentTurnRefusalInterrupted) {
      this.pendingGuardAudioFrames.length = 0;
      this.pendingGuardTranscriptDeltas.length = 0;
      return;
    }
    if (this.pendingGuardAudioFrames.length > 0) {
      const frames = this.pendingGuardAudioFrames.splice(0, this.pendingGuardAudioFrames.length);
      for (const item of frames) {
        this.emit({
          type: 'audio.output',
          sessionId: item.sessionId,
          frame: item.frame,
        });
      }
    }
    if (this.pendingGuardTranscriptDeltas.length > 0) {
      const deltas = this.pendingGuardTranscriptDeltas.splice(
        0,
        this.pendingGuardTranscriptDeltas.length,
      );
      for (const item of deltas) {
        this.emit({
          type: 'audio.transcript.output',
          sessionId: item.sessionId,
          ...(item.queryId ? { queryId: item.queryId } : {}),
          delta: item.delta,
          final: item.final,
          timestamp: item.timestamp,
        });
      }
    }
  }

  private authorizeCurrentTurnAndFlush(): void {
    if (this.isTurnAuthorizedInNarrationGuard()) {
      this.flushPendingGuardBuffers();
    }
  }

  private resetTurnGatingState(): void {
    this.pendingGuardAudioFrames.length = 0;
    this.pendingGuardTranscriptDeltas.length = 0;
    this.currentTurnAddressedToZero = false;
    this.currentTurnHasToolCall = false;
    this.currentTurnFromDirectText = false;
    this.currentTurnRefusalInterrupted = false;
    this.currentTurnModelText = '';
    this.modelAudioActive = false;
    this.modelTranscriptActive = false;
    this.modelTurnStartedThisTurn = false;
  }

  private finishModelTurnGating(): void {
    if (this.isTurnAuthorizedInNarrationGuard() && !this.currentTurnRefusalInterrupted) {
      this.flushPendingGuardBuffers();
    }
    this.resetTurnGatingState();
  }

  private checkContradictoryRefusalGuard(sessionId: string, deltaText: string): boolean {
    if (!deltaText || this.currentTurnRefusalInterrupted) return false;
    this.currentTurnModelText += deltaText;
    if (
      this.getEffectiveLiveStageTools().length > 0 &&
      CONTRADICTORY_ACTION_REFUSAL_RE.test(this.currentTurnModelText)
    ) {
      const hadEmittedOutput =
        this.voiceListeningMode !== 'narration_guard' ||
        this.isTurnAuthorizedInNarrationGuard();
      this.currentTurnRefusalInterrupted = true;
      this.pendingGuardAudioFrames.length = 0;
      this.pendingGuardTranscriptDeltas.length = 0;
      this.transcripts.clear();
      this.bidiModelTranscriptBuf = '';
      this.bidiModelQueryId = '';
      if (hadEmittedOutput) {
        this.emitDedupedBargeIn(sessionId);
      }
      return true;
    }
    return false;
  }

  private emitOrBufferModelAudio(sessionId: string, frame: ManagedPcmAudioFrame): void {
    if (this.currentTurnRefusalInterrupted) return;
    this.modelTurnStartedThisTurn = true;
    if (!this.isTurnAuthorizedInNarrationGuard()) {
      if (this.pendingGuardAudioFrames.length < 750) {
        this.pendingGuardAudioFrames.push({ sessionId, frame });
      }
      return;
    }
    this.emit({
      type: 'audio.output',
      sessionId,
      frame,
    });
  }

  private emitOrBufferModelTranscript(
    sessionId: string,
    item: {
      queryId?: string;
      delta: string;
      final: boolean;
      timestamp: number;
    },
  ): void {
    if (this.currentTurnRefusalInterrupted) return;
    this.modelTurnStartedThisTurn = true;
    if (!this.isTurnAuthorizedInNarrationGuard()) {
      if (this.pendingGuardTranscriptDeltas.length < 1_000) {
        this.pendingGuardTranscriptDeltas.push({
          sessionId,
          ...(item.queryId ? { queryId: item.queryId } : {}),
          delta: item.delta,
          final: item.final,
          timestamp: item.timestamp,
        });
      }
      return;
    }
    this.emit({
      type: 'audio.transcript.output',
      sessionId,
      ...(item.queryId ? { queryId: item.queryId } : {}),
      delta: item.delta,
      final: item.final,
      timestamp: item.timestamp,
    });
  }

  /**
   * Sends a user-typed text turn into the active Gemini Live session (used for silent/typing
   * replies during first-boot voice awakening or hybrid voice+text turns).
   */
  sendUserTextTurn(text: string): boolean {
    const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    this.currentTurnFromDirectText = true;
    this.authorizeCurrentTurnAndFlush();
    return this.notifySystemEvent(clean);
  }

  interruptOutput(): void {
    const sessionId = this.attachedOptions?.sessionId;
    this.resetTurnGatingState();
    this.turnGatingResetBySpeechStart = false;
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
      this.webrtcInteractionConnected = true;
      const pendingPrompt = this.pendingWebRtcAnnouncePrompt;
      if (pendingPrompt) {
        this.clearPendingWebRtcAnnounce();
        this.notifySystemEvent(pendingPrompt);
      }
      return;
    }

    if (
      eventType === 'speech_start' ||
      eventType === 'input.speech.start' ||
      eventType === 'vad.speech_start'
    ) {
      this.resetTurnGatingState();
      this.turnGatingResetBySpeechStart = true;
      return;
    }

    if (
      eventType === 'turn_complete' ||
      eventType === 'interaction.turn_complete' ||
      eventType === 'output.turn.complete'
    ) {
      this.modelAudioActive = false;
      this.modelTranscriptActive = false;
      this.turnGatingResetBySpeechStart = false;
      this.finishModelTurnGating();
      return;
    }

    if (eventType === 'output.audio.start') {
      this.modelAudioActive = true;
      this.modelTurnStartedThisTurn = true;
      this.currentOutputSampleRateHz = parseSampleRateFromMimeType(
        msg.mime_type,
        GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
      );
      return;
    }

    if (eventType === 'output.audio.stop') {
      this.modelAudioActive = false;
      if (!this.modelTranscriptActive) {
        this.finishModelTurnGating();
      }
      return;
    }

    if (eventType === 'output.audio.append') {
      const data = typeof msg.data === 'string' ? msg.data : '';
      if (data) {
        const rate =
          typeof msg.mime_type === 'string'
            ? parseSampleRateFromMimeType(msg.mime_type, this.currentOutputSampleRateHz)
            : this.currentOutputSampleRateHz;
        this.emitOrBufferModelAudio(sessionId, {
          pcm16: data,
          sampleRateHz: rate,
          channels: 1,
          timestamp: Date.now(),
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
      if (source === 'user') {
        if (this.turnGatingResetBySpeechStart) {
          this.turnGatingResetBySpeechStart = false;
        } else if (
          this.modelTurnStartedThisTurn &&
          this.pendingGuardAudioFrames.length === 0 &&
          this.pendingGuardTranscriptDeltas.length === 0
        ) {
          this.resetTurnGatingState();
        }
      } else {
        this.modelTranscriptActive = true;
        this.modelTurnStartedThisTurn = true;
      }
      this.transcripts.set(transcriptId, { source, text: '' });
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

      let track = this.transcripts.get(transcriptId);
      if (!track) {
        const rawSource =
          typeof msg.source === 'string' && msg.source === 'user' ? 'user' : 'model';
        track = { source: rawSource, text: '' };
        this.transcripts.set(transcriptId, track);
      }
      track.text += delta;

      if (track.source === 'user') {
        const cleanUser = sanitizeLiveTranscriptText(track.text).trimStart();
        if (!cleanUser) return;
        if (isExplicitlyAddressedToZero(cleanUser)) {
          this.currentTurnAddressedToZero = true;
          this.authorizeCurrentTurnAndFlush();
        }
        this.emit({
          type: 'audio.transcript.input',
          sessionId,
          text: cleanUser,
          final: false,
          timestamp: Date.now(),
        });
      } else {
        if (this.checkContradictoryRefusalGuard(sessionId, delta)) {
          return;
        }
        this.emitOrBufferModelTranscript(sessionId, {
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
          if (isExplicitlyAddressedToZero(cleanFinal)) {
            this.currentTurnAddressedToZero = true;
            this.authorizeCurrentTurnAndFlush();
          }
          this.emit({
            type: 'audio.transcript.input',
            sessionId,
            text: cleanFinal,
            final: true,
            timestamp: Date.now(),
          });
        } else {
          this.modelTranscriptActive = false;
          if (!this.currentTurnRefusalInterrupted) {
            this.emitOrBufferModelTranscript(sessionId, {
              queryId: transcriptId,
              delta: '',
              final: true,
              timestamp: Date.now(),
            });
          }
          if (!this.modelAudioActive) {
            this.finishModelTurnGating();
          }
        }
      }
      return;
    }

    if (eventType === 'output.interrupted') {
      this.transcripts.clear();
      this.resetTurnGatingState();
      this.turnGatingResetBySpeechStart = false;
      this.emitDedupedBargeIn(sessionId);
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

    const toolCallCancellation =
      (msg.toolCallCancellation as Record<string, unknown> | undefined) ??
      (msg.tool_call_cancellation as Record<string, unknown> | undefined);
    if (toolCallCancellation && typeof toolCallCancellation === 'object') {
      const ids = Array.isArray(toolCallCancellation.ids) ? toolCallCancellation.ids : [];
      for (const rawId of ids) {
        if (typeof rawId !== 'string' || !rawId) continue;
        const active = this.activeToolCalls.get(rawId);
        if (active) {
          active.cancelled = true;
          active.abort.abort();
          this.activeToolCalls.delete(rawId);
        }
      }
    }

    if ('goAway' in msg || 'go_away' in msg) {
      void this.handleRequiresReconnection('go_away');
    }
  }

  private handleBidiServerContent(
    sessionId: string,
    serverContent: Record<string, unknown>,
  ): void {
    if (serverContent.interrupted === true) {
      this.bidiModelTranscriptBuf = '';
      this.bidiModelQueryId = '';
      this.resetTurnGatingState();
      this.turnGatingResetBySpeechStart = false;
      this.emit({
        type: 'audio.barge_in',
        sessionId,
        timestamp: Date.now(),
      });
    }

    const inputTrans =
      (serverContent.inputTranscription as { text?: unknown; finished?: unknown } | undefined) ??
      (serverContent.input_transcription as { text?: unknown; finished?: unknown } | undefined);
    const cleanInputTransText =
      inputTrans && typeof inputTrans.text === 'string'
        ? sanitizeLiveTranscriptText(inputTrans.text)
        : '';
    if (cleanInputTransText) {
      if (this.bidiUserTurnDone) {
        this.bidiUserTranscriptBuf = '';
        this.bidiUserTurnDone = false;
        if (
          this.modelTurnStartedThisTurn &&
          this.pendingGuardAudioFrames.length === 0 &&
          this.pendingGuardTranscriptDeltas.length === 0
        ) {
          this.resetTurnGatingState();
        }
      }
      this.bidiUserTranscriptBuf = reconcileBidiInputTranscript(
        this.bidiUserTranscriptBuf,
        cleanInputTransText,
      );
      const isUserFinal = Boolean(inputTrans?.finished);
      if (isUserFinal) {
        this.bidiUserTurnDone = true;
      }
      const emittedUserText = isUserFinal
        ? this.bidiUserTranscriptBuf.trim()
        : this.bidiUserTranscriptBuf.trimStart();
      if (isExplicitlyAddressedToZero(emittedUserText)) {
        this.currentTurnAddressedToZero = true;
        this.authorizeCurrentTurnAndFlush();
      }
      this.emit({
        type: 'audio.transcript.input',
        sessionId,
        text: emittedUserText,
        final: isUserFinal,
        timestamp: Date.now(),
      });
    }

    const outputTrans =
      (serverContent.outputTranscription as { text?: unknown; finished?: unknown } | undefined) ??
      (serverContent.output_transcription as { text?: unknown; finished?: unknown } | undefined);
    const cleanOutputTransText =
      outputTrans && typeof outputTrans.text === 'string'
        ? sanitizeLiveTranscriptText(outputTrans.text)
        : '';
    if (cleanOutputTransText) {
      if (this.bidiUserTranscriptBuf) {
        this.bidiUserTurnDone = true;
      }
      if (!this.bidiModelQueryId) {
        this.bidiModelQueryId = `bidi_tr_${randomUUID().slice(0, 8)}`;
      }
      this.bidiModelTranscriptBuf += cleanOutputTransText;
      if (!this.checkContradictoryRefusalGuard(sessionId, cleanOutputTransText)) {
        this.emitOrBufferModelTranscript(sessionId, {
          queryId: this.bidiModelQueryId,
          delta: cleanOutputTransText,
          final: Boolean(outputTrans?.finished),
          timestamp: Date.now(),
        });
      }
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
            this.emitOrBufferModelAudio(sessionId, {
              pcm16: inlineData.data,
              sampleRateHz: rate,
              channels: 1,
              timestamp: Date.now(),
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
          if (!this.checkContradictoryRefusalGuard(sessionId, p.text)) {
            this.emitOrBufferModelTranscript(sessionId, {
              queryId: this.bidiModelQueryId,
              delta: p.text,
              final: false,
              timestamp: Date.now(),
            });
          }
        }
      }
    }

    if (serverContent.turnComplete === true || serverContent.turn_complete === true) {
      if (this.bidiUserTranscriptBuf) {
        this.bidiUserTurnDone = true;
      }
      if (this.bidiModelQueryId && !this.currentTurnRefusalInterrupted) {
        this.emitOrBufferModelTranscript(sessionId, {
          queryId: this.bidiModelQueryId,
          delta: '',
          final: true,
          timestamp: Date.now(),
        });
      }
      this.bidiModelTranscriptBuf = '';
      this.bidiModelQueryId = '';
      this.finishModelTurnGating();
    }
  }

  private async executeToolCall(
    wireMode: GeminiLiveWireProtocolMode,
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    this.currentTurnHasToolCall = true;
    this.authorizeCurrentTurnAndFlush();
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

      // If the tool hot-swapped the upstream WebSocket (e.g. `configure_system` voice switch),
      // never send the old interaction's `call_id` onto the brand-new socket or speak with the old voice.
      if (
        !this.isConnectedState() ||
        !this.ws ||
        this.ws !== callSocket ||
        this.ws.readyState !== WS_OPEN_STATE
      ) {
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
      const confirm = args.confirm === true ? true : undefined;
      return this.options.workerBridge.desktopInput({
        sessionId,
        action: rawAction as GeminiLiveDesktopInputActionKind,
        ...(key ? { key } : {}),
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

    if (name === 'set_voice_listening_mode') {
      const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
      if (rawMode !== 'normal' && rawMode !== 'narration_guard' && rawMode !== 'standby') {
        return {
          ok: false,
          error: 'invalid_voice_listening_mode',
        };
      }
      const reason =
        typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;
      this.setVoiceListeningMode(rawMode, reason);
      return {
        ok: true,
        mode: rawMode,
        ...(reason ? { reason } : {}),
      };
    }

    return {
      ok: false,
      error: `unknown_tool:${name}`,
    };
  }

  get currentVoiceName(): string | null {
    return this.attachedOptions?.voiceName?.trim() || null;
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
      !this.activeCreds
    ) {
      return false;
    }
    const announce = options?.announce !== false;
    if (
      this.attachedOptions.voiceName?.trim() === cleanVoice &&
      (this.connected || this.lifecycleState === 'reconnecting') &&
      (!this.pendingVoiceSwitch || this.pendingVoiceSwitch.voiceName === cleanVoice)
    ) {
      return true;
    }

    if (this.lifecycleState === 'reconnecting') {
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
            this.webrtcInteractionConnected = false;
            this.clearPendingWebRtcAnnounce();
            lastOk = true;
            const confirmPrompt = target.announce
              ? this.buildVoiceSwitchConfirmPrompt(target.voiceName, target.userTranscript)
              : undefined;
            this.options.onWebRtcRenegotiate?.({
              interactionId: prepared.interactionId,
              model: prepared.model,
              voice: prepared.voice,
              ...(confirmPrompt ? { announcePrompt: confirmPrompt } : {}),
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
            await this.connectCandidate(
              this.activeMode,
              this.activeModel,
              this.activeCreds,
              metadataPromise,
            );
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

        // If a newer voice request arrived mid-handshake, skip speaking for the superseded voice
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

        if (target.announce && this.ws && this.ws.readyState === WS_OPEN_STATE) {
          const confirmPrompt = this.buildVoiceSwitchConfirmPrompt(
            target.voiceName,
            target.userTranscript,
          );
          try {
            if (this.activeMode === 'interactions_live') {
              this.ws.send(
                JSON.stringify({
                  event_type: 'input',
                  content: [{ type: 'text', text: confirmPrompt }],
                }),
              );
            } else {
              this.ws.send(
                JSON.stringify({
                  clientContent: {
                    turns: [
                      {
                        role: 'user',
                        parts: [{ text: confirmPrompt }],
                      },
                    ],
                    turnComplete: true,
                  },
                }),
              );
            }
          } catch {
            // Non-fatal
          }
        }

        target = null;
      }
      return lastOk;
    } finally {
      this.pendingVoiceSwitch = null;
      if (this.lifecycleState === 'reconnecting') {
        this.transitionToClosed('voice_switch_aborted', 'abnormal', 1011);
      }
    }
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
    this.clearPendingWebRtcAnnounce();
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
    const sessionId = this.attachedOptions.sessionId;
    const creds = this.activeCreds;
    const safeTriggerReason = scrubSecretText(triggerReason, creds.apiKey);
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
        sessionId,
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
        sessionId,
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

      const metadataPromise = this.loadConnectMetadata(sessionId, this.snapshotGetter);

      if (this.isTearingDown() || !this.activeCreds) {
        return;
      }

      // Try current active candidate first, then fallback candidates from buildConnectionCandidates
      const { candidates: configuredCandidates, cacheKey, preferredMode } =
        this.buildConnectionCandidates(this.activeCreds);
      const attemptCandidates: Array<{ mode: GeminiLiveWireProtocolMode; model: string }> = [
        { mode: this.activeMode, model: this.activeModel },
      ];
      for (const candidate of configuredCandidates) {
        if (
          !attemptCandidates.some(
            (c) => c.mode === candidate.mode && c.model === candidate.model,
          )
        ) {
          attemptCandidates.push(candidate);
        }
      }

      let nonRetryable = false;
      for (const candidate of attemptCandidates) {
        if (this.isTearingDown()) {
          return;
        }
        try {
          await this.connectCandidate(
            candidate.mode,
            candidate.model,
            this.activeCreds,
            metadataPromise,
          );
          if (this.isTearingDown()) {
            this.cleanupSocketOnly();
            return;
          }
          if (preferredMode === 'auto') {
            verifiedCandidateCache.set(cacheKey, {
              mode: candidate.mode,
              model: candidate.model,
              verifiedAt: Date.now(),
            });
          }
          this.emit({
            type: 'audio.ready',
            sessionId,
            transportId: this.id,
            sampleRateHz: this.currentOutputSampleRateHz,
            timestamp: Date.now(),
          });
          const queuedVoice = this.pendingVoiceSwitch;
          if (queuedVoice && !this.isTearingDown()) {
            this.pendingVoiceSwitch = null;
            void this.switchVoice(queuedVoice.voiceName, {
              announce: queuedVoice.announce,
              ...(queuedVoice.userTranscript ? { userTranscript: queuedVoice.userTranscript } : {}),
            });
          }
          return;
        } catch (err) {
          const safeErr = scrubSecretText(
            err instanceof Error ? err.message : String(err),
            this.activeCreds?.apiKey,
          );
          lastErrorMessage = safeErr;
          if (isNonRetryableErrorMessage(safeErr)) {
            nonRetryable = true;
            break;
          }
        }
      }

      if (nonRetryable) {
        break;
      }
    }

    if (this.isTearingDown()) {
      return;
    }

    this.emit({
      type: 'audio.error',
      sessionId,
      error: lastErrorMessage,
      timestamp: Date.now(),
    });
    this.transitionToClosed(lastErrorMessage, 'abnormal', 1011);
  }

  private cleanupSocketOnly(): void {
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
    this.clearPendingWebRtcAnnounce();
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
    this.cleanupSocketOnly();
    for (const active of this.activeToolCalls.values()) {
      active.cancelled = true;
      active.abort.abort();
    }
    this.activeToolCalls.clear();
    this.clearPreConnectAudioQueue();
    this.transcripts.clear();
    this.bidiUserTranscriptBuf = '';
    this.bidiUserTurnDone = false;
    this.bidiModelTranscriptBuf = '';
    this.bidiModelQueryId = '';
    this.activeVisualOutput = null;
    this.voiceListeningMode = 'normal';
    this.resetTurnGatingState();
    this.turnGatingResetBySpeechStart = false;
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

function reconcileBidiInputTranscript(prev: string, incoming: string): string {
  if (!prev) return incoming;
  if (!incoming) return prev;

  const prevTrimmed = prev.trim();
  const incTrimmed = incoming.trim();
  if (!prevTrimmed) return incoming;
  if (!incTrimmed) return prev;

  const prevLower = prevTrimmed.toLowerCase();
  const incLower = incTrimmed.toLowerCase();

  // Exact duplicate or cumulative prefix extension (exact or case-insensitive)
  if (incLower === prevLower || incoming.startsWith(prev) || incLower.startsWith(prevLower)) {
    return incoming;
  }

  // Incoming is already a shorter prefix of what we have
  if (prev.startsWith(incoming) || prevLower.startsWith(incLower)) {
    return prev;
  }

  // Suffix-prefix overlap merge (e.g., "open the weather" + "weather app" -> "open the weather app")
  const maxOverlap = Math.min(prev.length, incoming.length);
  for (let len = maxOverlap; len >= 2; len -= 1) {
    const prevSuffix = prev.slice(-len);
    const incPrefix = incoming.slice(0, len);
    if (prevSuffix.toLowerCase() !== incPrefix.toLowerCase()) continue;
    const prevBoundary = len === prev.length || /\s/.test(prev[prev.length - len - 1]!);
    const incBoundary = len === incoming.length || /\s/.test(incoming[len]!);
    if ((prevBoundary && incBoundary) || len >= 3) {
      return prev + incoming.slice(len);
    }
  }

  // Non-prefix full-utterance revision (e.g., "show me beat coin" -> "show me bitcoin price")
  let commonPrefixLen = 0;
  const minLen = Math.min(prevLower.length, incLower.length);
  while (commonPrefixLen < minLen && prevLower[commonPrefixLen] === incLower[commonPrefixLen]) {
    commonPrefixLen += 1;
  }
  const commonPrefix = prevLower.slice(0, commonPrefixLen);
  if (
    (/\s/.test(commonPrefix) && commonPrefix.trim().length >= 2) ||
    (commonPrefixLen >= 3 && /[^\x00-\x7f]/.test(commonPrefix))
  ) {
    return incoming;
  }

  // Non-prefix revision where the opening word changed (e.g., "hi zero open browser" -> "Hi0 open browser")
  const tokenize = (text: string): string[] =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);
  const prevWords = tokenize(prevTrimmed);
  const incWords = tokenize(incTrimmed);
  if (prevWords.length >= 2 && incWords.length >= 2) {
    const incSet = new Set(incWords);
    let shared = 0;
    for (const w of prevWords) {
      if (incSet.has(w)) shared += 1;
    }
    if (shared >= 2 && shared / prevWords.length >= 0.5) {
      return incoming;
    }
  }

  // Disjoint incremental delta
  return prev + incoming;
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
