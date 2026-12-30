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
} from '../duplex-sidecar.js';
import {
  normalizeLiveVisualOutputInput,
  type LiveVisualOutputPayload,
} from '../live-output.js';
import { normalizeSubtitleStylePatch } from '../subtitle-style.js';
import { normalizeHi0SystemControlPatch } from '../system-voice.js';
import {
  formatCurrentLocalTimeInfo,
  type LiveFunctionToolDeclaration,
} from '../shared-capabilities.js';
import { redactSecrets } from '../secret-redaction.js';
import {
  BOOTSTRAP_IDENTITY_TOOL,
  buildBootstrapSystemInstruction,
  buildGeminiInteractionsLiveWsUrl,
  buildGeminiInteractionsRestBaseUrl,
  buildLiveVoiceSystemInstruction,
  LIVE_STAGE_TOOLS,
} from './live-voice-prompts.js';
import {
  sanitizeLiveTranscriptText,
  scrubSecretText,
} from './live-transcript-sanitizer.js';
import { computeLiveCredentialFingerprint } from './live-preconnect-pool.js';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES,
  GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES,
  GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
  GEMINI_LIVE_SILENCE_20MS_BASE64,
  GEMINI_LIVE_VAD_PRIME_40MS_BASE64,
  getLiveVoiceTransportCapabilities,
  normalizeLiveVoiceModel,
  type GeminiLiveBrowserActionKind,
  type GeminiLiveDesktopInputActionKind,
  type GeminiLiveDuplexCredentials,
  type GeminiLiveDuplexTransportOptions,
  type GeminiLiveStageExtras,
  type GeminiLiveThinkingLevel,
  type GeminiLiveTransportLifecycleState,
  type GeminiLiveWireProtocolMode,
  type GeminiLiveWorkerMilestone,
  type LiveMidSessionInputMode,
  type LiveVoiceEngineMode,
  type LiveVoiceTransportCapabilities,
  type LiveWebSocketCloseEventLike,
  type LiveWebSocketErrorEventLike,
  type LiveWebSocketLike,
  type LiveWebSocketMessageEventLike,
} from './live-voice-types.js';

const VAD_PRIME_CHUNK_COUNT = 4;
const DEFAULT_LIVE_V1_THINKING_LEVEL: GeminiLiveThinkingLevel = 'minimal';
const DEFAULT_DUPLEX_THINKING_LEVEL: 'low' | 'medium' | 'high' = 'medium';
const DEFAULT_DUPLEX_STANDBY_IDLE_SEC = 30;
const DEFAULT_SILENCE_THRESHOLD_MS = 160;
const DEFAULT_KEEPALIVE_CHECK_MS = 50;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3_800;
const DEFAULT_CONNECT_METADATA_TIMEOUT_MS = 700;
const DEFAULT_PENDING_MID_SESSION_REPLY_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_VIDEO_INTERVAL_MS = 900;
const MAX_RECENT_MILESTONES = 12;
const MAX_PENDING_TOOL_UPDATES = 6;
const PRECONNECT_AUDIO_FLUSH_CHUNK_BYTES = 1_280;
const PRECONNECT_PACED_FLUSH_INTERVAL_MS = 14;
const PRECONNECT_PACED_THRESHOLD_BYTES = 6_400;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;
const DEFAULT_MAX_RECONNECT_ELAPSED_MS = 15_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 250;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 4_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.25;
const WS_OPEN_STATE = 1;
/** Safe default WebRTC SCTP ceiling below 65,536 bytes until browser reports negotiated `pc.sctp.maxMessageSize`. */
const DEFAULT_WEBRTC_SCTP_MAX_BYTES = 63_488;
const MIN_WEBRTC_SCTP_MAX_BYTES = 1_024;
const MAX_WEBRTC_RENEGOTIATION_QUEUE_ITEMS = 32;
const MAX_WEBRTC_RENEGOTIATION_QUEUE_BYTES = 256 * 1024;
const MAX_BOOTSTRAP_EXIT_RETRY_ATTEMPTS = 5;
const BOOTSTRAP_EXIT_RETRY_BASE_DELAY_MS = 500;
const BOOTSTRAP_EXIT_RETRY_MAX_DELAY_MS = 15_000;
const TRUNCATED_TEXT_SUFFIX = '... [truncated]';

function safeUtf16Prefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

function measureJsonUtf8Bytes(payload: Record<string, unknown>): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function compactOversizedFunctionResult(
  payload: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> | null {
  const originalResult =
    typeof payload.result === 'string'
      ? payload.result
      : JSON.stringify(payload.result ?? {});
  const originalBytes = Buffer.byteLength(originalResult, 'utf8');

  let parsedOk: boolean | undefined;
  let parsedError: string | undefined;
  try {
    const parsed = JSON.parse(originalResult) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.ok === 'boolean') {
        parsedOk = rec.ok;
      }
      if (typeof rec.error === 'string' && rec.error.trim()) {
        parsedError = safeUtf16Prefix(rec.error.trim(), 240);
      }
    }
  } catch {
    // Original result was not a JSON object; preserve raw prefix in `summary` below.
  }

  const buildCandidate = (summaryText: string, includeMeta: boolean): Record<string, unknown> => {
    const compactBody: Record<string, unknown> = includeMeta
      ? {
          ...(parsedOk !== undefined ? { ok: parsedOk } : {}),
          ...(parsedError !== undefined ? { error: parsedError } : {}),
          truncated: true,
          originalBytes,
          summary: summaryText,
        }
      : {
          truncated: true,
          originalBytes,
          ...(summaryText ? { summary: summaryText } : {}),
        };
    return {
      ...payload,
      result: JSON.stringify(compactBody),
    };
  };

  let includeMeta = true;
  if (measureJsonUtf8Bytes(buildCandidate('', true)) > maxBytes) {
    includeMeta = false;
    const minimalWithBytes = buildCandidate('', false);
    if (measureJsonUtf8Bytes(minimalWithBytes) > maxBytes) {
      const bareMinimal: Record<string, unknown> = {
        ...payload,
        result: JSON.stringify({ truncated: true }),
      };
      return measureJsonUtf8Bytes(bareMinimal) <= maxBytes ? bareMinimal : null;
    }
  }

  let lo = 0;
  let hi = originalResult.length;
  let best = buildCandidate('', includeMeta);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildCandidate(safeUtf16Prefix(originalResult, mid), includeMeta);
    if (measureJsonUtf8Bytes(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function truncateOversizedMidSessionInput(
  payload: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> | null {
  const rawContent = Array.isArray(payload.content) ? payload.content : [];
  const textParts: string[] = [];
  for (const item of rawContent) {
    if (
      item &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      (item as Record<string, unknown>).type === 'text' &&
      typeof (item as Record<string, unknown>).text === 'string'
    ) {
      textParts.push((item as Record<string, unknown>).text as string);
    }
  }
  const combined = textParts.join('\n');
  const buildCandidate = (prefixUnits: number, suffix: string): Record<string, unknown> => ({
    ...payload,
    content: [{ type: 'text', text: `${safeUtf16Prefix(combined, prefixUnits)}${suffix}` }],
  });

  if (measureJsonUtf8Bytes(buildCandidate(0, TRUNCATED_TEXT_SUFFIX)) > maxBytes) {
    const minimal = buildCandidate(0, '');
    return measureJsonUtf8Bytes(minimal) <= maxBytes ? minimal : null;
  }

  let lo = 0;
  let hi = combined.length;
  let best = buildCandidate(0, TRUNCATED_TEXT_SUFFIX);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = buildCandidate(mid, TRUNCATED_TEXT_SUFFIX);
    if (measureJsonUtf8Bytes(candidate) <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function budgetWebRtcPayload(
  payload: Record<string, unknown>,
  maxBytes: number,
): { payload: Record<string, unknown>; byteLength: number } | null {
  const safeMax = Math.max(MIN_WEBRTC_SCTP_MAX_BYTES, Math.floor(maxBytes));
  const initialBytes = measureJsonUtf8Bytes(payload);
  if (initialBytes <= safeMax) {
    return { payload, byteLength: initialBytes };
  }
  const eventType = typeof payload.event_type === 'string' ? payload.event_type : '';
  if (eventType === 'input.video.append') {
    return null;
  }
  if (eventType === 'function_result') {
    const compacted = compactOversizedFunctionResult(payload, safeMax);
    if (!compacted) return null;
    return { payload: compacted, byteLength: measureJsonUtf8Bytes(compacted) };
  }
  if (eventType === 'input') {
    const truncated = truncateOversizedMidSessionInput(payload, safeMax);
    if (!truncated) return null;
    return { payload: truncated, byteLength: measureJsonUtf8Bytes(truncated) };
  }
  return null;
}

const INVALID_API_KEY_ERROR_RE =
  /(?<![a-z])(?:invalid[\s_-]*(?:(?:google|gemini)[\s_-]+)*(?:api[\s_-]*)?key|(?:expired|revoked|disabled|missing|unconfigured|unavailable)[\s_-]+(?:(?:google|gemini)[\s_-]+)*api[\s_-]*key|api[\s_-]*key(?:[\s_-]+(?:is|was|has(?:[\s_-]+been)?))?[\s_-]+(?:invalid|not[\s_-]+valid|not[\s_-]+found|expired|revoked|disabled|missing|required|not[\s_-]+configured|unavailable))(?![a-z])/i;
const UNAUTHORIZED_ERROR_RE =
  /\b(?:401|unauthenticated|unauthorized)\b|invalid[\s_-]*credentials?|auth(?:entication|orization)?\s+fail/i;
const FORBIDDEN_ERROR_RE = /\b(?:403|forbidden|permission[_\s-]?denied)\b/i;
const EMBEDDED_NON_RETRYABLE_CLOSE_CODE_RE =
  /(?:WebSocket closed during setup\s*\(|upstream_closed:|\bcode\s+)(1008|4001|4003|4401|4403)\b/i;

interface NonRetryableLiveErrorClassification {
  code: 'invalid_api_key' | 'unauthorized' | 'forbidden';
  wsCloseCode: 4401 | 4403;
}

export function classifyNonRetryableLiveError(params: {
  code?: number;
  message?: string;
}): NonRetryableLiveErrorClassification | null {
  const message = typeof params.message === 'string' ? params.message : '';
  const numericCode =
    typeof params.code === 'number' && Number.isFinite(params.code) ? params.code : undefined;
  const embeddedMatch = EMBEDDED_NON_RETRYABLE_CLOSE_CODE_RE.exec(message);
  const embeddedCode = embeddedMatch ? Number(embeddedMatch[1]) : undefined;

  if (INVALID_API_KEY_ERROR_RE.test(message)) {
    return { code: 'invalid_api_key', wsCloseCode: 4401 };
  }
  if (
    UNAUTHORIZED_ERROR_RE.test(message) ||
    numericCode === 4001 ||
    numericCode === 4401 ||
    embeddedCode === 4001 ||
    embeddedCode === 4401
  ) {
    return { code: 'unauthorized', wsCloseCode: 4401 };
  }
  if (
    FORBIDDEN_ERROR_RE.test(message) ||
    numericCode === 1008 ||
    numericCode === 4003 ||
    numericCode === 4403 ||
    embeddedCode === 1008 ||
    embeddedCode === 4003 ||
    embeddedCode === 4403
  ) {
    return { code: 'forbidden', wsCloseCode: 4403 };
  }
  return null;
}

export function isNonRetryableErrorMessage(message: string): boolean {
  return classifyNonRetryableLiveError({ message }) !== null;
}

export function isNonRetryableCloseCode(code: number, reason: string): boolean {
  return classifyNonRetryableLiveError({ code, message: reason }) !== null;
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

interface StagedWebRtcInteraction {
  interactionId: string;
  model: LiveVoiceEngineMode;
  voice: string;
  createdWithBootstrapMode: boolean;
  attachOptions: ManagedDuplexAudioAttachOptions;
  outputSampleRateHz: number;
}

interface ActiveWebRtcSwap {
  targetVoice: string;
  targetBootstrapMode: boolean;
  includesBootstrapExit: boolean;
  includesVoiceSwitch: boolean;
  epoch: number;
  superseded: boolean;
  waiters: Array<(ok: boolean) => void>;
}

interface QueuedWebRtcSwap {
  voiceName?: string;
  announce?: boolean;
  userTranscript?: string;
  includesBootstrapExit: boolean;
  includesVoiceSwitch: boolean;
  waiters: Array<(ok: boolean) => void>;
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

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Native Real-Time Bidirectional Audio-Visual Transport for Google Live Interactions `v1beta`
 * supporting both **`gemini-live-duplex-1`** (default full-duplex engine: sub-second overlap,
 * interim ASR, WebRTC `standby_config`, and WS zero-PCM keepalive) and **`gemini-live-1`**
 * (turn-based fallback with mid-session `input` queue/immediate and server-side idle auto-suspend).
 */
export class GeminiLiveTransport implements ManagedDuplexAudioTransport {
  readonly id: string;
  private readonly options: GeminiLiveDuplexTransportOptions;
  private readonly createWs: (url: string) => LiveWebSocketLike;
  private readonly listeners = new Set<(event: ManagedDuplexAudioEvent) => void>();
  private readonly transcripts = new Map<string, ActiveTranscriptTrack>();
  private readonly transcriptSources = new Map<string, 'user' | 'model'>();
  private readonly activeToolCalls = new Map<
    string,
    { abort: AbortController; cancelled: boolean }
  >();
  private readonly recentMilestones: GeminiLiveWorkerMilestone[] = [];
  private readonly pendingToolSystemUpdates: string[] = [];
  private readonly preConnectAudioQueue: Array<{ pcmBytes: Buffer; sampleRateHz: number }> = [];
  private readonly seenUsageDedupeKeys = new Set<string>();
  private preConnectAudioBytes = 0;

  private ws: LiveWebSocketLike | null = null;
  private unbindWs: (() => void) | null = null;
  private activeProbeAbort: (() => void) | null = null;
  private activeSilentRefreshAbort: (() => void) | null = null;
  private silentRefreshInFlight = false;
  private pendingSilentRefresh = false;
  private bootstrapMode: boolean;
  private lastSessionCreatedWithBootstrapMode = false;
  private lastSessionCreatedWithVoice: string | null = null;
  private modelOutputAudioActive = false;
  private pendingMidSessionReply = false;
  private pendingMidSessionReplyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingBootstrapExitSwap = false;
  private bootstrapExitSwapInFlight = false;
  private bootstrapExitRetryCount = 0;
  private bootstrapExitNextRetryAt = 0;
  private activeWebRtcSwap: ActiveWebRtcSwap | null = null;
  private queuedWebRtcSwap: QueuedWebRtcSwap | null = null;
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
  private webrtcMaxMessageBytes = DEFAULT_WEBRTC_SCTP_MAX_BYTES;
  private readonly pendingWebRtcEvents: Array<{
    payload: Record<string, unknown>;
    byteLength: number;
    interactionId: string | null;
  }> = [];
  private pendingWebRtcEventBytes = 0;
  private activeModel: LiveVoiceEngineMode;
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
  private attachedWebRtcBridgeEpoch: number | null = null;
  private currentOutputSampleRateHz = GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
  private activeVisualOutput: LiveVisualOutputPayload | null = null;
  private abortCleanup: (() => void) | null = null;
  private hasSessionActivity = false;
  private receivedTerminalUsage = false;
  private lastUsageTotals: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  } | null = null;

  constructor(options: GeminiLiveDuplexTransportOptions, id?: string) {
    this.options = options;
    this.bootstrapMode = Boolean(options.bootstrapMode);
    this.activeModel = normalizeLiveVoiceModel(options.model ?? GEMINI_LIVE_DEFAULT_MODEL);
    this.id = id ?? `gemini-live-${randomUUID().slice(0, 8)}`;
    this.createWs =
      options.createWebSocket ??
      ((url: string) => {
        const GlobalWs = (
          globalThis as unknown as { WebSocket?: new (u: string) => LiveWebSocketLike }
        ).WebSocket;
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

  /** True when the transport can accept mid-session system events (connected or renegotiating WebRTC). */
  canAcceptSystemEvents(): boolean {
    return !this.isTearingDown() && (this.connected || this.isWebRtcRenegotiatingState());
  }

  get capabilities(): LiveVoiceTransportCapabilities {
    return getLiveVoiceTransportCapabilities(this.activeModel);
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

  get modelId(): LiveVoiceEngineMode {
    return this.activeModel;
  }

  get currentInteractionId(): string | null {
    return this.interactionId;
  }

  get currentWebRtcHandshakeEpoch(): number {
    return this.webrtcHandshakeEpoch;
  }

  syncWebRtcHandshakeEpoch(epoch: number): number {
    if (Number.isInteger(epoch) && epoch > this.webrtcHandshakeEpoch) {
      this.webrtcHandshakeEpoch = epoch;
    }
    return this.webrtcHandshakeEpoch;
  }

  advanceWebRtcHandshakeEpoch(reason = 'webrtc_epoch_advanced'): number {
    this.webrtcHandshakeEpoch += 1;
    this.abortActiveWebRtcRequest(reason);
    return this.webrtcHandshakeEpoch;
  }

  abortWebRtcSignaling(reason = 'webrtc_signaling_aborted'): void {
    this.abortActiveWebRtcRequest(reason);
    this.cancelPendingWebRtcSwaps();
  }

  private abortActiveWebRtcRequest(reason = 'webrtc_request_superseded'): void {
    const prev = this.activeWebRtcAbortController;
    this.activeWebRtcAbortController = null;
    if (prev && !prev.signal.aborted) {
      prev.abort(new Error(reason));
    }
  }

  private cancelPendingWebRtcSwaps(): void {
    if (this.activeWebRtcSwap) {
      this.activeWebRtcSwap.superseded = true;
    }
    if (this.queuedWebRtcSwap) {
      const waiters = this.queuedWebRtcSwap.waiters.splice(0);
      this.queuedWebRtcSwap = null;
      for (const resolve of waiters) {
        resolve(false);
      }
    }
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

  private resolveLiveModel(): LiveVoiceEngineMode {
    if (this.options.model) {
      return normalizeLiveVoiceModel(this.options.model);
    }
    if (this.activeCreds?.model) {
      return normalizeLiveVoiceModel(this.activeCreds.model);
    }
    return GEMINI_LIVE_DEFAULT_MODEL;
  }

  private resolveThinkingLevel(model: LiveVoiceEngineMode): GeminiLiveThinkingLevel {
    const cfg = this.options.thinkingLevel;
    const caps = getLiveVoiceTransportCapabilities(model);
    if (!caps.supportsMinimalThinking) {
      if (cfg === 'low' || cfg === 'medium' || cfg === 'high') {
        return cfg;
      }
      return DEFAULT_DUPLEX_THINKING_LEVEL;
    }
    if (cfg === 'minimal' || cfg === 'low' || cfg === 'medium' || cfg === 'high') {
      return cfg;
    }
    return DEFAULT_LIVE_V1_THINKING_LEVEL;
  }

  private buildAudioConfig(
    model: LiveVoiceEngineMode,
    transportKind: 'webrtc' | 'websocket',
  ): Record<string, unknown> | undefined {
    const caps = getLiveVoiceTransportCapabilities(model);
    if (transportKind === 'webrtc' && caps.supportsStandbyConfig) {
      const rawSec = this.options.standbyIdleTimeoutSec;
      if (rawSec === 0) return undefined;
      // Google Live Interactions Duplex 1 accepts `idle_timeout_seconds` in [5, 60]
      const idleSec =
        typeof rawSec === 'number' && Number.isFinite(rawSec)
          ? Math.max(5, Math.min(60, Math.round(rawSec)))
          : DEFAULT_DUPLEX_STANDBY_IDLE_SEC;
      return {
        standby_config: {
          idle_timeout_seconds: idleSec,
        },
      };
    }
    return undefined;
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
    if (this.bootstrapMode) {
      merged.set(BOOTSTRAP_IDENTITY_TOOL.name, BOOTSTRAP_IDENTITY_TOOL);
    }
    return [...merged.values()];
  }

  private composeSystemInstruction(
    model: LiveVoiceEngineMode,
    initialSnapshot?: ManagedLiveExecutionSnapshot | null,
    initialExtras?: GeminiLiveStageExtras | null,
    voiceNameOverride?: string,
  ): string {
    const parts = [
      this.bootstrapMode
        ? buildBootstrapSystemInstruction(this.options.bootstrapLocale ?? 'en')
        : buildLiveVoiceSystemInstruction(model),
    ];
    if (this.options.extraSystemInstruction?.trim()) {
      parts.push(this.options.extraSystemInstruction.trim());
    }
    if (initialExtras?.userContextBlock?.trim()) {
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
    const voiceName = voiceNameOverride?.trim() || this.attachedOptions?.voiceName?.trim();
    const runtimeLines: string[] = [`local_time: ${formatCurrentLocalTimeInfo().formatted}`];
    if (initialExtras?.approximateLocation?.trim()) {
      runtimeLines.push(`approximate_location: ${initialExtras.approximateLocation.trim()}`);
    }
    if (initialSnapshot || initialExtras?.openWindows !== undefined) {
      const workerRunning = Boolean(initialSnapshot?.isRunning);
      runtimeLines.push(`worker_running: ${workerRunning ? 'true' : 'false'}`);
      const activeTool = workerRunning
        ? initialSnapshot?.activeTurn?.activeTool?.toolName
        : undefined;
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
            .map((w) =>
              redactSecrets((w.title || w.appId || '').replace(/\s+/g, ' ').trim()).slice(0, 32),
            )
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

  /**
   * Creates a Google Live Interactions session (`POST /v1beta/interactions`, `store: false`)
   * using the host-held Gemini API key so the browser can negotiate native WebRTC directly
   * via `exchangeWebRtcOffer(...)` without ever exposing credentials to the renderer.
   */
  async prepareWebRtcInteraction(
    options: ManagedDuplexAudioAttachOptions & {
      handshakeEpoch?: number;
      isEpochCurrent?: () => boolean;
      getStageExtras?: () => Promise<GeminiLiveStageExtras | null> | GeminiLiveStageExtras | null;
      commitAttachOptions?: boolean;
      commitState?: boolean;
    },
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<{ interactionId: string; model: LiveVoiceEngineMode; voice: string }> {
    const staged = await this.prepareWebRtcInteractionStaged(options, getSnapshot);
    if (options.commitState !== false) {
      this.commitStagedWebRtcInteraction(
        staged,
        getSnapshot,
        options.commitAttachOptions !== false,
        false,
      );
    }
    return {
      interactionId: staged.interactionId,
      model: staged.model,
      voice: staged.voice,
    };
  }

  private commitStagedWebRtcInteraction(
    staged: StagedWebRtcInteraction,
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
    commitAttachOptions: boolean,
    preserveExistingSessionId: boolean,
  ): void {
    if (commitAttachOptions) {
      if (preserveExistingSessionId && this.attachedOptions) {
        this.attachedOptions = {
          ...this.attachedOptions,
          ...(staged.voice ? { voiceName: staged.voice } : {}),
        };
      } else {
        this.attachedOptions = staged.attachOptions;
      }
      this.snapshotGetter = getSnapshot;
      this.currentOutputSampleRateHz = staged.outputSampleRateHz;
    }
    this.interactionId = staged.interactionId;
    this.activeModel = staged.model;
    this.activeMode = 'interactions_live';
    this.lastSessionCreatedWithBootstrapMode = staged.createdWithBootstrapMode;
    this.lastSessionCreatedWithVoice = staged.voice;
    if (!staged.createdWithBootstrapMode) {
      this.pendingBootstrapExitSwap = false;
      this.bootstrapExitRetryCount = 0;
      this.bootstrapExitNextRetryAt = 0;
    }
    this.hasSessionActivity = false;
    this.receivedTerminalUsage = false;
    this.seenUsageDedupeKeys.clear();
    this.lastUsageTotals = null;
  }

  private async prepareWebRtcInteractionStaged(
    options: ManagedDuplexAudioAttachOptions & {
      handshakeEpoch?: number;
      isEpochCurrent?: () => boolean;
      getStageExtras?: () => Promise<GeminiLiveStageExtras | null> | GeminiLiveStageExtras | null;
      commitAttachOptions?: boolean;
      commitState?: boolean;
    },
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<StagedWebRtcInteraction> {
    if (
      typeof options.handshakeEpoch === 'number' &&
      Number.isInteger(options.handshakeEpoch) &&
      options.handshakeEpoch > this.webrtcHandshakeEpoch
    ) {
      this.webrtcHandshakeEpoch = options.handshakeEpoch;
    }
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
      getStageExtras: overrideGetStageExtras,
      commitAttachOptions = true,
      commitState = true,
      ...baseAttachOptions
    } = options;
    const outputSampleRateHz = options.outputSampleRateHz ?? GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
    if (commitState && commitAttachOptions) {
      this.attachedOptions = baseAttachOptions;
      this.snapshotGetter = getSnapshot;
      this.currentOutputSampleRateHz = outputSampleRateHz;
    }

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
        .then(
          () =>
            overrideGetStageExtras?.() ??
            this.options.workerBridge?.getStageExtras?.(options.sessionId) ??
            null,
        )
        .catch(() => null),
    ]);
    if (isStaleOrAborted()) {
      throw new Error('Live WebRTC interaction setup aborted.');
    }

    const model = this.resolveLiveModel();
    const voiceName = options.voiceName?.trim() || '';

    const createdWithBootstrapMode = this.bootstrapMode;
    // Zero-wait Act 0/1 pre-created interaction ticket fast path (single-use atomic match)
    const precreatedTicket = this.options.preconnectPool?.takeTicket({
      sessionId: options.sessionId,
      ...(createdWithBootstrapMode ? { alternateSessionIds: ['bootstrap'] } : {}),
      model,
      voice: voiceName,
      bootstrapMode: createdWithBootstrapMode,
      ...(createdWithBootstrapMode
        ? { bootstrapLocale: this.options.bootstrapLocale ?? 'en' }
        : {}),
      credentialFingerprint: computeLiveCredentialFingerprint(apiKey, creds.baseUrl),
    });
    if (precreatedTicket && precreatedTicket.interactionId.trim()) {
      return {
        interactionId: precreatedTicket.interactionId.trim(),
        model,
        voice: voiceName,
        createdWithBootstrapMode,
        attachOptions: baseAttachOptions,
        outputSampleRateHz,
      };
    }

    const liveThinkingLevel = this.resolveThinkingLevel(model);
    const sysInstruction = this.composeSystemInstruction(
      model,
      initialSnapshot,
      initialExtras,
      voiceName,
    );
    const silentSeedInput = this.buildSilentSeedInput(initialExtras);
    const audioConfig = this.buildAudioConfig(model, 'webrtc');
    const restBase = buildGeminiInteractionsRestBaseUrl(creds.baseUrl);
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;

    const timeoutMs = Math.max(2_500, this.options.handshakeTimeoutMs ?? 10_000);
    const linkedAbort = createLinkedTimeoutAbort(timeoutMs, attemptSignal);
    this.abortActiveWebRtcRequest('webrtc_prep_superseded');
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
            ...(audioConfig ? { audio_config: audioConfig } : {}),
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
    return {
      interactionId: payload.id.trim(),
      model,
      voice: voiceName,
      createdWithBootstrapMode,
      attachOptions: baseAttachOptions,
      outputSampleRateHz,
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
  ): Promise<{
    interactionId: string;
    answerSdp: string;
    model: LiveVoiceEngineMode;
    voice: string;
  }> {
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
    this.abortActiveWebRtcRequest('webrtc_offer_superseded');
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
   * transcripts, mid-session inputs, stage vision frames, and local tools identically to WebSocket mode.
   */
  attachWebRtcDataChannelBridge(
    sendJson: (payload: Record<string, unknown>) => boolean,
    options?: { emitReady?: boolean; handshakeEpoch?: number; maxMessageSize?: number },
  ): void {
    if (this.isTearingDown()) {
      return;
    }
    const bridgeEpoch =
      typeof options?.handshakeEpoch === 'number' &&
      Number.isInteger(options.handshakeEpoch) &&
      options.handshakeEpoch > 0
        ? options.handshakeEpoch
        : null;
    if (
      bridgeEpoch !== null &&
      this.attachedWebRtcBridgeEpoch !== null &&
      bridgeEpoch < this.attachedWebRtcBridgeEpoch
    ) {
      return;
    }
    this.cleanupSocketOnly();
    this.clearPreConnectAudioQueue();
    this.transcripts.clear();
    this.modelOutputAudioActive = false;
    this.clearPendingMidSessionReply();
    this.closedEventEmitted = false;
    this.activeTransportKind = 'webrtc';
    this.activeMode = 'interactions_live';
    if (
      typeof options?.maxMessageSize === 'number' &&
      Number.isFinite(options.maxMessageSize) &&
      options.maxMessageSize > 0
    ) {
      this.webrtcMaxMessageBytes = Math.max(
        MIN_WEBRTC_SCTP_MAX_BYTES,
        Math.floor(options.maxMessageSize),
      );
    }
    this.externalEventSender = sendJson;
    if (bridgeEpoch !== null) {
      this.attachedWebRtcBridgeEpoch = bridgeEpoch;
      if (bridgeEpoch > this.webrtcHandshakeEpoch) {
        this.webrtcHandshakeEpoch = bridgeEpoch;
      }
    }
    this.lifecycleState = 'connected';
    this.bootstrapExitRetryCount = 0;
    this.bootstrapExitNextRetryAt = 0;

    this.flushWebRtcRenegotiationQueue(sendJson);

    if (options?.emitReady !== false && this.isConnectedState() && this.attachedOptions?.sessionId) {
      this.emit({
        type: 'audio.ready',
        sessionId: this.attachedOptions.sessionId,
        transportId: this.id,
        sampleRateHz: this.currentOutputSampleRateHz,
        timestamp: Date.now(),
      });
    }
    this.drainPendingVoiceSwitch();
    this.maybeRunPendingBootstrapExitSwap();
  }

  /** Detaches the active WebRTC DataChannel bridge and enters renegotiating state while preserving queued events. */
  suspendWebRtcDataChannelBridge(): void {
    if (this.isTearingDown() || this.activeTransportKind !== 'webrtc') {
      return;
    }
    this.externalEventSender = null;
    this.lifecycleState = 'connecting';
  }

  /** Resets WebRTC bridge state silently (e.g. before falling back to WebSocket transport). */
  resetWebRtcBridgeOnly(): void {
    this.advanceWebRtcHandshakeEpoch('webrtc_bridge_reset');
    this.cancelPendingWebRtcSwaps();
    this.attachedWebRtcBridgeEpoch = null;
    this.externalEventSender = null;
    this.webrtcMaxMessageBytes = DEFAULT_WEBRTC_SCTP_MAX_BYTES;
    this.clearWebRtcRenegotiationQueue();
    this.activeTransportKind = 'websocket';
    this.modelOutputAudioActive = false;
    this.clearPendingMidSessionReply();
    this.bootstrapExitRetryCount = 0;
    this.bootstrapExitNextRetryAt = 0;
    if (!this.isTearingDown()) {
      this.lifecycleState = 'idle';
    }
    this.transcripts.clear();
  }

  private clearWebRtcRenegotiationQueue(): void {
    this.pendingWebRtcEvents.length = 0;
    this.pendingWebRtcEventBytes = 0;
  }

  private pruneBoundWebRtcRenegotiationQueue(): void {
    let writeIdx = 0;
    let remainingBytes = 0;
    for (let i = 0; i < this.pendingWebRtcEvents.length; i += 1) {
      const item = this.pendingWebRtcEvents[i]!;
      if (item.interactionId === null || item.interactionId === this.interactionId) {
        this.pendingWebRtcEvents[writeIdx] = item;
        writeIdx += 1;
        remainingBytes += item.byteLength;
      }
    }
    this.pendingWebRtcEvents.length = writeIdx;
    this.pendingWebRtcEventBytes = remainingBytes;
  }

  private isWebRtcRenegotiatingState(): boolean {
    return (
      this.activeTransportKind === 'webrtc' &&
      ((!this.externalEventSender && this.lifecycleState === 'connecting') ||
        this.lifecycleState === 'reconnecting')
    );
  }

  private shiftPendingWebRtcEvent(): void {
    const removed = this.pendingWebRtcEvents.shift();
    if (!removed) return;
    this.pendingWebRtcEventBytes = Math.max(0, this.pendingWebRtcEventBytes - removed.byteLength);
  }

  private enqueueBudgetedWebRtcRenegotiationEvent(
    budgeted: { payload: Record<string, unknown>; byteLength: number },
    interactionId: string | null = this.interactionId,
  ): boolean {
    if (budgeted.byteLength > MAX_WEBRTC_RENEGOTIATION_QUEUE_BYTES) {
      return false;
    }
    while (
      this.pendingWebRtcEvents.length >= MAX_WEBRTC_RENEGOTIATION_QUEUE_ITEMS ||
      this.pendingWebRtcEventBytes + budgeted.byteLength > MAX_WEBRTC_RENEGOTIATION_QUEUE_BYTES
    ) {
      const evicted = this.pendingWebRtcEvents.shift();
      if (!evicted) break;
      this.pendingWebRtcEventBytes = Math.max(0, this.pendingWebRtcEventBytes - evicted.byteLength);
    }
    this.pendingWebRtcEvents.push({
      payload: budgeted.payload,
      byteLength: budgeted.byteLength,
      interactionId,
    });
    this.pendingWebRtcEventBytes += budgeted.byteLength;
    return true;
  }

  private sendOrQueueWebRtcPayload(
    payload: Record<string, unknown>,
    interactionId: string | null = this.interactionId,
  ): boolean {
    if (this.isTearingDown() || this.activeTransportKind !== 'webrtc') {
      return false;
    }
    const budgeted = budgetWebRtcPayload(payload, this.webrtcMaxMessageBytes);
    if (!budgeted) {
      return false;
    }
    if (this.isConnectedState() && this.externalEventSender) {
      const sender = this.externalEventSender;
      let sent = false;
      try {
        sent = sender(budgeted.payload);
      } catch {
        sent = false;
      }
      if (sent) {
        return true;
      }
      if (this.isTearingDown() || this.activeTransportKind !== 'webrtc') {
        return false;
      }
      if (this.externalEventSender === sender) {
        this.suspendWebRtcDataChannelBridge();
      }
      if (interactionId && this.interactionId && this.interactionId !== interactionId) {
        return false;
      }
      return this.enqueueBudgetedWebRtcRenegotiationEvent(budgeted, interactionId);
    }
    if (this.isWebRtcRenegotiatingState()) {
      return this.enqueueBudgetedWebRtcRenegotiationEvent(budgeted, interactionId);
    }
    return false;
  }

  private emitBudgetedWebRtcPayload(
    payload: Record<string, unknown>,
    sender: (p: Record<string, unknown>) => boolean = this.externalEventSender!,
  ): boolean {
    const budgeted = budgetWebRtcPayload(payload, this.webrtcMaxMessageBytes);
    if (!budgeted) {
      return false;
    }
    return sender(budgeted.payload);
  }

  private flushWebRtcRenegotiationQueue(
    sender: (payload: Record<string, unknown>) => boolean,
  ): void {
    while (this.pendingWebRtcEvents.length > 0) {
      if (
        this.isTearingDown() ||
        this.activeTransportKind !== 'webrtc' ||
        this.externalEventSender !== sender
      ) {
        return;
      }
      const item = this.pendingWebRtcEvents[0]!;
      if (item.interactionId && this.interactionId && item.interactionId !== this.interactionId) {
        this.shiftPendingWebRtcEvent();
        continue;
      }
      const budgeted = budgetWebRtcPayload(item.payload, this.webrtcMaxMessageBytes);
      if (!budgeted) {
        this.shiftPendingWebRtcEvent();
        continue;
      }
      let sent = false;
      try {
        sent = sender(budgeted.payload);
      } catch {
        sent = false;
      }
      if (!sent) {
        if (
          !this.isTearingDown() &&
          this.activeTransportKind === 'webrtc' &&
          this.externalEventSender === sender
        ) {
          this.suspendWebRtcDataChannelBridge();
        }
        return;
      }
      if (item.payload.event_type === 'input') {
        this.markPendingMidSessionReply();
      }
      if (this.pendingWebRtcEvents[0] === item) {
        this.shiftPendingWebRtcEvent();
      }
    }
  }

  /** Feeds a JSON event received on the browser's `"events"` RTCDataChannel into the unified handler. */
  handleExternalUpstreamEvent(
    msg: Record<string, unknown>,
    options?: { handshakeEpoch?: number; interactionId?: string },
  ): void {
    if (
      this.isTearingDown() ||
      this.activeTransportKind !== 'webrtc' ||
      !this.externalEventSender
    ) {
      return;
    }
    const msgEpoch =
      typeof options?.handshakeEpoch === 'number' &&
      Number.isInteger(options.handshakeEpoch) &&
      options.handshakeEpoch > 0
        ? options.handshakeEpoch
        : null;
    if (
      msgEpoch !== null &&
      this.attachedWebRtcBridgeEpoch !== null &&
      msgEpoch !== this.attachedWebRtcBridgeEpoch
    ) {
      return;
    }
    const envelopeInteractionId =
      typeof options?.interactionId === 'string' && options.interactionId.trim()
        ? options.interactionId.trim()
        : null;
    if (
      envelopeInteractionId &&
      this.interactionId &&
      envelopeInteractionId !== this.interactionId
    ) {
      return;
    }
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
      throw new Error('Live Voice attach aborted.');
    }

    this.lifecycleState = 'connecting';
    this.closedEventEmitted = false;
    this.activeVisualOutput = null;
    this.attachedOptions = options;
    this.snapshotGetter = getSnapshot;
    this.currentOutputSampleRateHz =
      options.outputSampleRateHz ?? GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ;
    this.hasSessionActivity = false;
    this.receivedTerminalUsage = false;
    this.seenUsageDedupeKeys.clear();
    this.lastUsageTotals = null;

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
      throw new Error('Live Voice attach cancelled.');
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
      throw new Error('Live Voice attach cancelled.');
    }

    try {
      await this.connectInteractionsWebSocket(this.activeCreds, metadataPromise, {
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
      this.maybeRunPendingBootstrapExitSwap();
      return;
    } catch (err) {
      if (this.isTearingDown() || options.signal?.aborted) {
        this.clearPreConnectAudioQueue();
        throw new Error('Live Voice attach cancelled.');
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

  private async connectInteractionsWebSocket(
    creds: GeminiLiveDuplexCredentials,
    metadataPromise: Promise<LiveConnectMetadata>,
    opts?: { signal?: AbortSignal; handshakeTimeoutMs?: number },
  ): Promise<void> {
    if (this.isTearingDown()) {
      throw new Error('Live Voice transport is detaching.');
    }
    this.abortActiveProbes();
    this.cleanupSocketOnly();
    this.transcripts.clear();

    const model = this.resolveLiveModel();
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
      let connBootstrapMode = this.bootstrapMode;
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
        finishErr(`Live handshake timed out after ${timeoutMs}ms`);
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
        rejectConn(
          new Error(`interactions_live(${model}): ${scrubSecretText(reason, creds.apiKey)}`),
        );
      };

      const cancelConn = () => {
        if (settled || promoted) return;
        settled = true;
        if (this.activeProbeAbort === cancelConn) {
          this.activeProbeAbort = null;
        }
        cleanupLocal('Attach cancelled');
        rejectConn(new Error('Live Voice attach cancelled.'));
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
        this.lastSessionCreatedWithBootstrapMode = connBootstrapMode;
        this.lastSessionCreatedWithVoice = this.attachedOptions?.voiceName?.trim() ?? '';
        if (!connBootstrapMode) {
          this.pendingBootstrapExitSwap = false;
          this.bootstrapExitRetryCount = 0;
          this.bootstrapExitNextRetryAt = 0;
        }
        this.modelOutputAudioActive = false;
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
              connBootstrapMode = this.bootstrapMode;
              const sysInstruction = this.composeSystemInstruction(
                model,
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
                    thinking_level: this.resolveThinkingLevel(model),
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

  /**
   * Default `gemini-live-duplex-1` WebSocket mode requires continuous zero-PCM
   * keepalive frames (to avoid its 60s `session_idle_timeout`). Fallback `gemini-live-1`
   * supports server-side idle auto-suspend at $0 idle cost, so keepalive is disabled.
   */
  private startSilenceKeepaliveLoop(): void {
    this.stopSilenceKeepaliveLoop();
    if (!this.capabilities.requiresSilenceKeepalive) {
      return;
    }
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
        !this.capabilities.requiresSilenceKeepalive ||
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
    this.hasSessionActivity = true;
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

  private primeInteractionsLiveVadBaseline(): void {
    if (
      !this.isConnectedState() ||
      this.activeMode !== 'interactions_live' ||
      !this.ws ||
      this.ws.readyState !== WS_OPEN_STATE
    ) {
      return;
    }
    // On `gemini-live-1`, avoid sending unsolicited silence frames when idle (no pre-roll audio)
    // so server-side idle auto-suspend activates cleanly at $0 idle cost.
    if (!this.capabilities.requiresSilenceKeepalive && this.preConnectAudioQueue.length === 0) {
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
    this.hasSessionActivity = true;

    const mimeType = frame.mimeType?.trim() || 'image/jpeg';
    try {
      if (this.activeTransportKind === 'webrtc') {
        if (!this.externalEventSender || !this.isConnectedState()) return false;
        return this.emitBudgetedWebRtcPayload({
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
      return false;
    }
  }

  /**
   * Native mid-session text turn injection for `gemini-live-1` across BOTH WebRTC DataChannel
   * and WebSocket transports (`mode: "queue"` for IM sync & background milestones;
   * `mode: "immediate"` for urgent approval questions or text barge-in).
   * Returns `false` on `gemini-live-duplex-1` where mid-session `input` frames are unsupported.
   */
  sendMidSessionInput(text: string, mode: LiveMidSessionInputMode = 'queue'): boolean {
    if (!this.capabilities.supportsMidSessionInput || this.isTearingDown()) {
      return false;
    }
    const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
    if (!clean) return false;

    const payload: Record<string, unknown> = {
      event_type: 'input',
      content: [{ type: 'text', text: clean }],
      mode,
    };

    try {
      if (this.activeTransportKind === 'webrtc') {
        const wasConnectedWithSender = this.isConnectedState() && this.externalEventSender !== null;
        const accepted = this.sendOrQueueWebRtcPayload(payload, null);
        if (accepted) {
          this.hasSessionActivity = true;
          if (wasConnectedWithSender && this.isConnectedState() && this.externalEventSender !== null) {
            this.markPendingMidSessionReply();
          }
        }
        return accepted;
      }
      if (!this.connected || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
        return false;
      }
      this.hasSessionActivity = true;
      this.ws.send(JSON.stringify(payload));
      this.markPendingMidSessionReply();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Records a background `libfx` worker milestone (`turn.completed`, `question.asked`, etc.)
   * so `get_live_stage_status`, `function_result` piggybacks, and `gemini-live-1` live voice
   * receive it immediately.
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
   * Passively records a local fast-path or sidecar action receipt into pending tool-result
   * piggybacks WITHOUT sending a mid-session `input` turn (which would force `gemini-live-1`
   * to generate an unsolicited spoken reply).
   */
  recordPassiveUpdate(note: string): void {
    this.recordPendingToolSystemUpdate(note);
  }

  /**
   * Delivers a system/IM/worker notification to the live voice session:
   * - On `gemini-live-1` (WebRTC & WebSocket): sends directly via native `event_type: "input"`
   *   (`mode: "immediate"` or `"queue"`), achieving <200ms sync with ZERO connection rebuilds.
   * - On experimental `gemini-live-duplex-1`: never emits illegal mid-session `input` frames;
   *   queues into milestones / next `function_result` piggyback.
   */
  notifySystemEvent(text: string, options?: { immediate?: boolean }): boolean {
    const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
    if (!clean || !this.canAcceptSystemEvents()) {
      return false;
    }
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

    if (this.capabilities.supportsMidSessionInput) {
      const mode: LiveMidSessionInputMode = options?.immediate ? 'immediate' : 'queue';
      return this.sendMidSessionInput(clean, mode);
    }

    this.recordPendingToolSystemUpdate(clean);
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

  private emitDeduplicatedUsage(msg: Record<string, unknown>, sessionId: string): void {
    const rawUsage = msg.usage;
    if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
      return;
    }
    const usage = rawUsage as Record<string, unknown>;
    const inputTokens =
      readOptionalFiniteNumber(usage.input_tokens) ??
      readOptionalFiniteNumber(usage.prompt_tokens) ??
      readOptionalFiniteNumber(usage.total_input_tokens);
    const outputTokens =
      readOptionalFiniteNumber(usage.output_tokens) ??
      readOptionalFiniteNumber(usage.candidates_tokens) ??
      readOptionalFiniteNumber(usage.total_output_tokens);
    const totalTokens =
      readOptionalFiniteNumber(usage.total_tokens) ??
      (inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined);
    if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
      return;
    }

    const status = typeof msg.status === 'string' ? msg.status.trim().toLowerCase() : '';
    if (status === 'idle' || status === 'completed') {
      this.receivedTerminalUsage = true;
    }

    const responseId =
      typeof msg.response_id === 'string' && msg.response_id.trim()
        ? msg.response_id.trim()
        : undefined;
    const msgInteractionId =
      typeof msg.interaction_id === 'string' && msg.interaction_id.trim()
        ? msg.interaction_id.trim()
        : this.interactionId ?? undefined;
    const dedupeKey = responseId
      ? `resp:${responseId}`
      : `int:${msgInteractionId ?? 'unknown'}:${inputTokens ?? 0}:${outputTokens ?? 0}:${totalTokens ?? 0}`;
    if (this.seenUsageDedupeKeys.has(dedupeKey)) {
      return;
    }
    this.seenUsageDedupeKeys.add(dedupeKey);
    this.lastUsageTotals = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
    if (!sessionId) return;
    this.emit({
      type: 'audio.usage',
      sessionId,
      ...(msgInteractionId ? { interactionId: msgInteractionId } : {}),
      ...(responseId ? { responseId } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      partial: false,
      timestamp: Date.now(),
    });
  }

  private handleUpstreamEvent(msg: Record<string, unknown>): void {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    const eventType = typeof msg.event_type === 'string' ? msg.event_type : '';

    if (eventType === 'interaction.connected') {
      return;
    }

    if (eventType === 'interaction.status_update') {
      this.emitDeduplicatedUsage(msg, sessionId);
      const status = typeof msg.status === 'string' ? msg.status.trim().toLowerCase() : '';
      if (status === 'idle' || status === 'completed') {
        this.modelOutputAudioActive = false;
        this.clearPendingMidSessionReply();
        if (this.lastUsageTotals !== null) {
          this.receivedTerminalUsage = true;
        }
      }
      if (status === 'idle' && sessionId) {
        this.emit({
          type: 'audio.turn_idle',
          sessionId,
          timestamp: Date.now(),
        });
      }
      if ((status === 'idle' || status === 'completed') && this.activeToolCalls.size === 0) {
        this.maybeRunPendingBootstrapExitSwap({ forceTurnIdle: true });
      }
      return;
    }

    if (eventType === 'output.audio.start') {
      this.hasSessionActivity = true;
      this.modelOutputAudioActive = true;
      this.currentOutputSampleRateHz = parseSampleRateFromMimeType(
        msg.mime_type,
        GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ,
      );
      return;
    }

    if (eventType === 'output.audio.stop') {
      this.modelOutputAudioActive = false;
      this.clearPendingMidSessionReply();
      this.maybeRunPendingBootstrapExitSwap();
      return;
    }

    if (eventType === 'output.interrupted') {
      // Clear buffered transcript text so stale stops never leak, while retaining `transcriptSources`
      // so any subsequent user `output.transcript.delta` (which omits `source`) never falls back to `'model'`.
      this.modelOutputAudioActive = false;
      this.clearPendingMidSessionReply();
      this.transcripts.clear();
      this.emit({
        type: 'audio.barge_in',
        sessionId,
        timestamp: Date.now(),
      });
      this.maybeRunPendingBootstrapExitSwap();
      return;
    }

    if (eventType === 'output.audio.append') {
      this.hasSessionActivity = true;
      this.modelOutputAudioActive = true;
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
      this.hasSessionActivity = true;
      const transcriptId =
        typeof msg.transcript_id === 'string' ? msg.transcript_id : `tr_${Date.now()}`;
      const transcriptionType =
        msg.transcription_type === 'interim'
          ? 'interim'
          : msg.transcription_type === 'final'
            ? 'final'
            : undefined;
      const explicitSourceRaw =
        typeof msg.source === 'string'
          ? msg.source.trim().toLowerCase()
          : typeof msg.role === 'string'
            ? msg.role.trim().toLowerCase()
            : '';
      const resolvedSource: 'user' | 'model' | null =
        explicitSourceRaw === 'user'
          ? 'user'
          : explicitSourceRaw === 'model' || explicitSourceRaw === 'assistant'
            ? 'model'
            : transcriptionType
              ? 'user'
              : (this.transcriptSources.get(transcriptId) ?? null);
      // Never blindly fall back to 'model' when source/role is missing on a modern transcript frame,
      // or user speech can be misattributed as an assistant message and corrupt conversation memory.
      if (!resolvedSource) {
        return;
      }
      this.transcriptSources.set(transcriptId, resolvedSource);
      if (this.transcriptSources.size > 64) {
        const oldestKey = this.transcriptSources.keys().next().value;
        if (oldestKey !== undefined) {
          this.transcriptSources.delete(oldestKey);
        }
      }
      this.transcripts.set(transcriptId, {
        source: resolvedSource,
        text: '',
        ...(transcriptionType ? { transcriptionType } : {}),
      });
      return;
    }

    if (eventType === 'output.transcript.delta') {
      this.hasSessionActivity = true;
      const hasModernTranscriptId = typeof msg.transcript_id === 'string';
      const transcriptId = hasModernTranscriptId
        ? (msg.transcript_id as string)
        : typeof msg.query_id === 'string'
          ? msg.query_id
          : 'tr_default';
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
        const rememberedSource = this.transcriptSources.get(transcriptId);
        const explicitSourceRaw =
          typeof msg.source === 'string'
            ? msg.source.trim().toLowerCase()
            : typeof msg.role === 'string'
              ? msg.role.trim().toLowerCase()
              : '';
        const resolvedSource: 'user' | 'model' | null =
          explicitSourceRaw === 'user'
            ? 'user'
            : explicitSourceRaw === 'model' || explicitSourceRaw === 'assistant'
              ? 'model'
              : rememberedSource
                ? rememberedSource
                : deltaTranscriptionType
                  ? 'user'
                  : !hasModernTranscriptId && typeof msg.query_id === 'string'
                    ? 'model'
                    : null;
        if (!resolvedSource) {
          return;
        }
        this.transcriptSources.set(transcriptId, resolvedSource);
        track = {
          source: resolvedSource,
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
          this.maybeRunPendingBootstrapExitSwap();
        }
      }
      return;
    }

    if (eventType === 'function_call') {
      this.hasSessionActivity = true;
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
          const nextEpoch = this.advanceWebRtcHandshakeEpoch('interaction_requires_reconnection');
          this.cancelPendingWebRtcSwaps();
          this.externalEventSender = null;
          this.lifecycleState = 'connecting';
          this.options.onWebRtcRenegotiate?.({
            interactionId: this.interactionId,
            model: this.activeModel,
            voice: this.attachedOptions?.voiceName?.trim() ?? '',
            handshakeEpoch: nextEpoch,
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
      const eventInteractionId =
        typeof msg.interaction_id === 'string' && msg.interaction_id.trim()
          ? msg.interaction_id.trim()
          : typeof msg.interactionId === 'string' && msg.interactionId.trim()
            ? msg.interactionId.trim()
            : null;
      if (eventInteractionId && this.interactionId && eventInteractionId !== this.interactionId) {
        return;
      }
      this.emitDeduplicatedUsage(msg, sessionId);
      if (eventType === 'interaction.completed') {
        this.receivedTerminalUsage = true;
      }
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
  }

  private async executeToolCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = this.attachedOptions?.sessionId ?? '';
    const callTransportKind = this.activeTransportKind;
    const callSocket = this.ws;
    const callInteractionId = this.interactionId;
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
          this.isTearingDown() ||
          this.activeTransportKind !== 'webrtc' ||
          (callInteractionId && this.interactionId && this.interactionId !== callInteractionId)
        ) {
          return;
        }
        const functionResultPayload: Record<string, unknown> = {
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: isError,
          result: serialized,
        };
        this.sendOrQueueWebRtcPayload(functionResultPayload, callInteractionId);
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
      if (this.activeToolCalls.size === 0) {
        this.maybeRunPendingBootstrapExitSwap();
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

    if (name === 'ui_observe') {
      if (!this.options.workerBridge?.uiObserve) {
        return { ok: false, error: 'computer_use_bridge_unavailable' };
      }
      const query =
        typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
      const maxNodes =
        typeof args.maxNodes === 'number' && Number.isFinite(args.maxNodes)
          ? Math.max(5, Math.min(80, Math.round(args.maxNodes)))
          : 50;
      return this.options.workerBridge.uiObserve({
        sessionId,
        ...(query ? { query } : {}),
        ...(app ? { app } : {}),
        maxNodes,
      });
    }

    if (name === 'ui_act') {
      if (!this.options.workerBridge?.uiAct) {
        return { ok: false, error: 'computer_use_bridge_unavailable' };
      }
      const rawAct = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
      const allowedActs = new Set(['click', 'dblclick', 'fill', 'type', 'press', 'hover', 'scroll']);
      if (!allowedActs.has(rawAct)) {
        return { ok: false, error: 'invalid_ui_act_action' };
      }
      const ref = typeof args.ref === 'string' && args.ref.trim() ? args.ref.trim() : undefined;
      const query =
        typeof args.query === 'string' && args.query.trim() ? args.query.trim() : undefined;
      const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined;
      const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined;
      const text = typeof args.text === 'string' ? args.text : undefined;
      const key = typeof args.key === 'string' && args.key.trim() ? args.key.trim() : undefined;
      const direction =
        args.direction === 'up' ? 'up' : args.direction === 'down' ? 'down' : undefined;
      const amount =
        typeof args.amount === 'number' && Number.isFinite(args.amount) ? args.amount : undefined;
      const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
      return this.options.workerBridge.uiAct({
        sessionId,
        action: rawAct as 'click' | 'dblclick' | 'fill' | 'type' | 'press' | 'hover' | 'scroll',
        ...(ref ? { ref } : {}),
        ...(query ? { query } : {}),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(key ? { key } : {}),
        ...(direction ? { direction } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(args.submit === true ? { submit: true } : {}),
        ...(app ? { app } : {}),
        ...(args.confirm === true ? { confirm: true } : {}),
      });
    }

    if (name === 'ui_pointer') {
      if (!this.options.workerBridge?.uiPointer) {
        return { ok: false, error: 'computer_use_bridge_unavailable' };
      }
      const rawAct = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
      const allowedPtr = new Set(['click', 'dblclick', 'right_click', 'move', 'drag', 'wheel']);
      if (!allowedPtr.has(rawAct)) {
        return { ok: false, error: 'invalid_ui_pointer_action' };
      }
      const x = typeof args.x === 'number' && Number.isFinite(args.x) ? args.x : undefined;
      const y = typeof args.y === 'number' && Number.isFinite(args.y) ? args.y : undefined;
      if (x === undefined || y === undefined) {
        return { ok: false, error: 'missing_coordinates' };
      }
      const endX =
        typeof args.endX === 'number' && Number.isFinite(args.endX) ? args.endX : undefined;
      const endY =
        typeof args.endY === 'number' && Number.isFinite(args.endY) ? args.endY : undefined;
      const deltaY =
        typeof args.deltaY === 'number' && Number.isFinite(args.deltaY) ? args.deltaY : undefined;
      const app = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
      return this.options.workerBridge.uiPointer({
        sessionId,
        action: rawAct as 'click' | 'dblclick' | 'right_click' | 'move' | 'drag' | 'wheel',
        x,
        y,
        ...(endX !== undefined ? { endX } : {}),
        ...(endY !== undefined ? { endY } : {}),
        ...(deltaY !== undefined ? { deltaY } : {}),
        ...(app ? { app } : {}),
        ...(args.confirm === true ? { confirm: true } : {}),
      });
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
        return { ok: false, error: 'missing_url_or_app' };
      }
      if (!this.options.workerBridge?.openUrlOrApp) {
        return { ok: false, error: 'reflex_bridge_unavailable' };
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
        return { ok: false, error: 'reflex_bridge_unavailable' };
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
        return { ok: false, error: 'invalid_browser_action' };
      }
      if (!this.options.workerBridge?.browserAction) {
        return { ok: false, error: 'reflex_bridge_unavailable' };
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
        return { ok: false, error: 'invalid_desktop_input_action' };
      }
      if (!this.options.workerBridge?.desktopInput) {
        return { ok: false, error: 'reflex_bridge_unavailable' };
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
        return { ok: false, error: 'invalid_subtitle_style_patch' };
      }
      const bridgeRes = this.options.workerBridge?.configureSubtitles
        ? await this.options.workerBridge.configureSubtitles({ sessionId, patch })
        : {};
      return { ok: true, patch, ...bridgeRes };
    }

    if (name === 'configure_system') {
      const currentVoice = this.attachedOptions?.voiceName?.trim() || null;
      const patch = normalizeHi0SystemControlPatch(args, currentVoice);
      if (!patch) {
        return { ok: false, error: 'invalid_system_control_patch' };
      }
      if (
        patch.subtitles &&
        !this.options.workerBridge?.configureSystem &&
        this.options.workerBridge?.configureSubtitles
      ) {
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
      return { ok: true, patch, ...bridgeRes };
    }

    if (name === 'synthesize_intelligent_ui') {
      const goal =
        typeof args.goal === 'string' && args.goal.trim()
          ? args.goal.trim()
          : typeof args.title === 'string' && args.title.trim()
            ? args.title.trim()
            : '';
      if (!goal) {
        return { ok: false, error: 'missing_synthesis_goal' };
      }
      if (!this.options.workerBridge?.synthesizeIntelligentUi) {
        return { ok: false, error: 'ui_synthesizer_unavailable' };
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
        return { ok: false, error: 'invalid_live_output_payload' };
      }
      const hasRichHi0Ui =
        Boolean(normalized.ui) || /```hi0[-_]ui\b/i.test(normalized.markdown);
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
        return { ok: false, accepted: false, error: 'missing_instruction' };
      }
      if (!this.options.workerBridge) {
        return { ok: false, accepted: false, error: 'worker_bridge_unavailable' };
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
        return { ok: false, stopped: false, error: 'worker_bridge_unavailable' };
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
        return { ok: false, error: 'audio_clip_capture_unavailable' };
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

    return { ok: false, error: `unknown_tool:${name}` };
  }

  get currentVoiceName(): string | null {
    return this.attachedOptions?.voiceName?.trim() || null;
  }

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

  private hasActiveModelTranscript(): boolean {
    for (const track of this.transcripts.values()) {
      if (track.source === 'model') {
        return true;
      }
    }
    return false;
  }

  private markPendingMidSessionReply(): void {
    this.pendingMidSessionReply = true;
    if (this.pendingMidSessionReplyTimer !== null) {
      clearTimeout(this.pendingMidSessionReplyTimer);
      this.pendingMidSessionReplyTimer = null;
    }
    const rawTimeout =
      this.options.pendingMidSessionReplyTimeoutMs ?? DEFAULT_PENDING_MID_SESSION_REPLY_TIMEOUT_MS;
    const timeoutMs = Math.max(
      1,
      Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : DEFAULT_PENDING_MID_SESSION_REPLY_TIMEOUT_MS,
    );
    this.pendingMidSessionReplyTimer = setTimeout(() => {
      this.pendingMidSessionReplyTimer = null;
      if (!this.pendingMidSessionReply) {
        return;
      }
      this.pendingMidSessionReply = false;
      this.maybeRunPendingBootstrapExitSwap();
    }, timeoutMs);
    this.pendingMidSessionReplyTimer.unref?.();
  }

  private clearPendingMidSessionReply(): void {
    this.pendingMidSessionReply = false;
    if (this.pendingMidSessionReplyTimer !== null) {
      clearTimeout(this.pendingMidSessionReplyTimer);
      this.pendingMidSessionReplyTimer = null;
    }
  }

  private isTurnIdleForSessionSwap(): boolean {
    return (
      !this.pendingMidSessionReply &&
      !this.modelOutputAudioActive &&
      !this.hasActiveModelTranscript() &&
      this.activeToolCalls.size === 0
    );
  }

  /**
   * Transitions this transport out of first-run bootstrap mode in place:
   * - Stops registering `BOOTSTRAP_IDENTITY_TOOL` and switches `composeSystemInstruction()`
   *   to `buildLiveVoiceSystemInstruction(model)` for this and all future reconnects/swaps.
   * - Schedules an in-place upstream session swap at the next idle turn boundary without
   *   interrupting active assistant speech or in-flight tool calls.
   */
  async exitBootstrapMode(): Promise<boolean> {
    if (!this.bootstrapMode) {
      return false;
    }
    this.bootstrapMode = false;
    if (this.isTearingDown()) {
      return false;
    }
    if (this.lifecycleState === 'idle' && !this.lastSessionCreatedWithBootstrapMode) {
      return true;
    }
    this.pendingBootstrapExitSwap = true;
    this.bootstrapExitRetryCount = 0;
    this.bootstrapExitNextRetryAt = 0;
    if (
      this.activeTransportKind === 'webrtc' &&
      this.activeWebRtcSwap !== null &&
      this.activeWebRtcSwap.targetBootstrapMode
    ) {
      return await this.requestWebRtcSwap({
        kind: 'bootstrap_exit',
        includesBootstrapExit: true,
        includesVoiceSwitch: false,
      });
    }
    if (this.lifecycleState === 'connected' && this.isTurnIdleForSessionSwap()) {
      return await this.runPendingBootstrapExitSwap();
    }
    return true;
  }

  private maybeRunPendingBootstrapExitSwap(options?: { forceTurnIdle?: boolean }): void {
    if (
      !this.pendingBootstrapExitSwap ||
      this.bootstrapExitSwapInFlight ||
      this.activeWebRtcSwap !== null ||
      this.isTearingDown() ||
      this.lifecycleState !== 'connected'
    ) {
      return;
    }
    if (!this.lastSessionCreatedWithBootstrapMode) {
      this.pendingBootstrapExitSwap = false;
      this.bootstrapExitRetryCount = 0;
      this.bootstrapExitNextRetryAt = 0;
      return;
    }
    if (
      this.bootstrapExitRetryCount >= MAX_BOOTSTRAP_EXIT_RETRY_ATTEMPTS ||
      (this.bootstrapExitNextRetryAt > 0 && Date.now() < this.bootstrapExitNextRetryAt)
    ) {
      return;
    }
    if (!options?.forceTurnIdle && !this.isTurnIdleForSessionSwap()) {
      return;
    }
    if (this.activeToolCalls.size > 0) {
      return;
    }
    void this.runPendingBootstrapExitSwap();
  }

  private requestWebRtcSwap(req: {
    kind: 'bootstrap_exit' | 'voice_switch';
    voiceName?: string;
    announce?: boolean;
    userTranscript?: string;
    includesBootstrapExit: boolean;
    includesVoiceSwitch: boolean;
  }): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (this.activeWebRtcSwap !== null) {
        const current = this.activeWebRtcSwap;
        const mergedWaiters = [
          ...(this.queuedWebRtcSwap?.waiters ?? []),
          ...current.waiters.splice(0),
          resolve,
        ];
        const mergedVoice =
          req.voiceName?.trim() ||
          this.queuedWebRtcSwap?.voiceName ||
          (current.includesVoiceSwitch ? current.targetVoice : undefined);
        const mergedAnnounce = req.announce ?? this.queuedWebRtcSwap?.announce;
        const mergedUserTranscript = req.userTranscript ?? this.queuedWebRtcSwap?.userTranscript;
        this.queuedWebRtcSwap = {
          ...(mergedVoice ? { voiceName: mergedVoice } : {}),
          ...(mergedAnnounce !== undefined ? { announce: mergedAnnounce } : {}),
          ...(mergedUserTranscript ? { userTranscript: mergedUserTranscript } : {}),
          includesBootstrapExit: Boolean(
            this.queuedWebRtcSwap?.includesBootstrapExit ||
              req.includesBootstrapExit ||
              current.includesBootstrapExit ||
              this.pendingBootstrapExitSwap,
          ),
          includesVoiceSwitch: Boolean(
            this.queuedWebRtcSwap?.includesVoiceSwitch ||
              req.includesVoiceSwitch ||
              current.includesVoiceSwitch,
          ),
          waiters: mergedWaiters,
        };
        current.superseded = true;
        this.advanceWebRtcHandshakeEpoch('webrtc_swap_coalesced');
        return;
      }

      const existingWaiters = this.queuedWebRtcSwap?.waiters ?? [];
      const mergedVoice = req.voiceName?.trim() || this.queuedWebRtcSwap?.voiceName;
      const mergedAnnounce = req.announce ?? this.queuedWebRtcSwap?.announce;
      const mergedUserTranscript = req.userTranscript ?? this.queuedWebRtcSwap?.userTranscript;
      this.queuedWebRtcSwap = {
        ...(mergedVoice ? { voiceName: mergedVoice } : {}),
        ...(mergedAnnounce !== undefined ? { announce: mergedAnnounce } : {}),
        ...(mergedUserTranscript ? { userTranscript: mergedUserTranscript } : {}),
        includesBootstrapExit: Boolean(
          this.queuedWebRtcSwap?.includesBootstrapExit || req.includesBootstrapExit,
        ),
        includesVoiceSwitch: Boolean(
          this.queuedWebRtcSwap?.includesVoiceSwitch || req.includesVoiceSwitch,
        ),
        waiters: [...existingWaiters, resolve],
      };
      void this.runWebRtcSwapCoordinator();
    });
  }

  private async runWebRtcSwapCoordinator(): Promise<void> {
    while (this.queuedWebRtcSwap) {
      const req = this.queuedWebRtcSwap;
      this.queuedWebRtcSwap = null;

      if (
        this.isTearingDown() ||
        this.activeTransportKind !== 'webrtc' ||
        !this.attachedOptions ||
        !this.snapshotGetter
      ) {
        for (const resolve of req.waiters) {
          resolve(false);
        }
        return;
      }

      const activeSessionId = this.attachedOptions.sessionId;
      const targetVoice = req.voiceName?.trim() || this.attachedOptions.voiceName?.trim() || '';
      const targetBootstrapMode = this.bootstrapMode;
      const swapEpoch = this.advanceWebRtcHandshakeEpoch('webrtc_swap_start');
      const swap: ActiveWebRtcSwap = {
        targetVoice,
        targetBootstrapMode,
        includesBootstrapExit: Boolean(
          req.includesBootstrapExit ||
            (!targetBootstrapMode && this.lastSessionCreatedWithBootstrapMode),
        ),
        includesVoiceSwitch: req.includesVoiceSwitch,
        epoch: swapEpoch,
        superseded: false,
        waiters: req.waiters,
      };
      this.activeWebRtcSwap = swap;
      this.bootstrapExitSwapInFlight = swap.includesBootstrapExit;
      if (swap.includesVoiceSwitch) {
        this.lifecycleState = 'reconnecting';
      } else if (this.externalEventSender === null) {
        this.lifecycleState = 'connecting';
      }

      const isWebRtcAttemptCurrent = (): boolean =>
        !this.isTearingDown() &&
        this.activeTransportKind === 'webrtc' &&
        this.webrtcHandshakeEpoch === swapEpoch &&
        !swap.superseded;

      const candidateAttachOptions: ManagedDuplexAudioAttachOptions = {
        ...this.attachedOptions,
        ...(targetVoice ? { voiceName: targetVoice } : {}),
      };

      try {
        const staged = await this.prepareWebRtcInteractionStaged(
          {
            ...candidateAttachOptions,
            handshakeEpoch: swapEpoch,
            isEpochCurrent: isWebRtcAttemptCurrent,
            commitAttachOptions: false,
            commitState: false,
          },
          this.snapshotGetter,
        );
        if (!isWebRtcAttemptCurrent()) {
          this.activeWebRtcSwap = null;
          this.bootstrapExitSwapInFlight = false;
          if (swap.superseded && this.queuedWebRtcSwap) {
            continue;
          }
          const remainingWaiters = swap.waiters.splice(0);
          for (const resolve of remainingWaiters) {
            resolve(false);
          }
          return;
        }

        if (
          !swap.includesVoiceSwitch &&
          swap.includesBootstrapExit &&
          (this.lifecycleState !== 'connected' || !this.isTurnIdleForSessionSwap())
        ) {
          this.activeWebRtcSwap = null;
          this.bootstrapExitSwapInFlight = false;
          if (this.lastSessionCreatedWithBootstrapMode) {
            this.pendingBootstrapExitSwap = true;
          }
          const deferredWaiters = swap.waiters.splice(0);
          for (const resolve of deferredWaiters) {
            resolve(true);
          }
          return;
        }

        // Atomic commit immediately before detaching the active DataChannel and emitting renegotiation
        this.commitStagedWebRtcInteraction(staged, this.snapshotGetter, true, true);
        this.externalEventSender = null;
        this.pruneBoundWebRtcRenegotiationQueue();
        this.lifecycleState = 'connecting';
        this.activeWebRtcSwap = null;
        this.bootstrapExitSwapInFlight = false;

        if (this.pendingVoiceSwitch && this.pendingVoiceSwitch.voiceName === staged.voice) {
          this.pendingVoiceSwitch = null;
        }

        this.options.onWebRtcRenegotiate?.({
          interactionId: staged.interactionId,
          model: staged.model,
          voice: staged.voice,
          handshakeEpoch: swapEpoch,
        });

        const doneWaiters = swap.waiters.splice(0);
        for (const resolve of doneWaiters) {
          resolve(true);
        }
        return;
      } catch (err) {
        this.activeWebRtcSwap = null;
        this.bootstrapExitSwapInFlight = false;
        if (swap.superseded && this.queuedWebRtcSwap) {
          continue;
        }
        if (!isWebRtcAttemptCurrent()) {
          const remainingWaiters = swap.waiters.splice(0);
          for (const resolve of remainingWaiters) {
            resolve(false);
          }
          return;
        }

        const safeErr = scrubSecretText(
          err instanceof Error ? err.message : 'Failed to switch Live WebRTC session',
          this.activeCreds?.apiKey,
        );
        if (
          swap.includesBootstrapExit &&
          !this.bootstrapMode &&
          this.lastSessionCreatedWithBootstrapMode
        ) {
          if (!isNonRetryableErrorMessage(safeErr)) {
            this.pendingBootstrapExitSwap = true;
            this.bootstrapExitRetryCount += 1;
            if (this.bootstrapExitRetryCount <= 1) {
              this.bootstrapExitNextRetryAt = 0;
            } else {
              const delayMs = Math.min(
                BOOTSTRAP_EXIT_RETRY_MAX_DELAY_MS,
                BOOTSTRAP_EXIT_RETRY_BASE_DELAY_MS * 2 ** (this.bootstrapExitRetryCount - 2),
              );
              this.bootstrapExitNextRetryAt = Date.now() + delayMs;
            }
          }
        }

        if (swap.includesVoiceSwitch && activeSessionId) {
          this.emit({
            type: 'audio.error',
            sessionId: activeSessionId,
            error: safeErr,
            timestamp: Date.now(),
          });
        }

        if (this.externalEventSender !== null) {
          this.lifecycleState = 'connected';
        } else if (swap.includesVoiceSwitch) {
          this.transitionToClosed(safeErr, 'abnormal', 1011);
        }

        const failedWaiters = swap.waiters.splice(0);
        for (const resolve of failedWaiters) {
          resolve(false);
        }
        return;
      }
    }
  }

  private async runPendingBootstrapExitSwap(): Promise<boolean> {
    if (
      !this.pendingBootstrapExitSwap ||
      this.bootstrapExitSwapInFlight ||
      this.isTearingDown() ||
      this.lifecycleState !== 'connected' ||
      !this.attachedOptions ||
      !this.snapshotGetter
    ) {
      return false;
    }
    if (!this.lastSessionCreatedWithBootstrapMode) {
      this.pendingBootstrapExitSwap = false;
      this.bootstrapExitRetryCount = 0;
      this.bootstrapExitNextRetryAt = 0;
      return true;
    }

    if (this.activeTransportKind === 'webrtc') {
      return await this.requestWebRtcSwap({
        kind: 'bootstrap_exit',
        includesBootstrapExit: true,
        includesVoiceSwitch: false,
      });
    }

    if (!this.activeCreds || !this.ws || this.ws.readyState !== WS_OPEN_STATE) {
      return false;
    }
    if (this.silentRefreshInFlight) {
      // Leave `pendingBootstrapExitSwap = true` so it drains as soon as the in-flight silent refresh settles
      return true;
    }

    this.bootstrapExitSwapInFlight = true;
    this.silentRefreshInFlight = true;
    this.pendingBootstrapExitSwap = false;
    try {
      return await this.performMakeBeforeBreakWebSocketSwap('Bootstrap mode exited');
    } finally {
      this.silentRefreshInFlight = false;
      this.bootstrapExitSwapInFlight = false;
      if (this.pendingSilentRefresh && !this.isTearingDown()) {
        this.pendingSilentRefresh = false;
        void this.refreshSilentContext();
      }
    }
  }

  private drainPendingVoiceSwitch(): void {
    const queuedVoice = this.pendingVoiceSwitch;
    if (!queuedVoice || this.isTearingDown() || !this.isConnectedState()) {
      return;
    }
    this.pendingVoiceSwitch = null;
    if (
      this.attachedOptions?.voiceName?.trim() === queuedVoice.voiceName &&
      (this.lastSessionCreatedWithVoice === null ||
        this.lastSessionCreatedWithVoice === queuedVoice.voiceName)
    ) {
      return;
    }
    void this.switchVoice(queuedVoice.voiceName, {
      announce: queuedVoice.announce,
      ...(queuedVoice.userTranscript ? { userTranscript: queuedVoice.userTranscript } : {}),
    });
  }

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
    const activeVoiceMatches =
      this.attachedOptions.voiceName?.trim() === cleanVoice &&
      (this.lastSessionCreatedWithVoice === null ||
        this.lastSessionCreatedWithVoice === cleanVoice);
    if (
      activeVoiceMatches &&
      (this.connected ||
        this.lifecycleState === 'connecting' ||
        this.lifecycleState === 'reconnecting') &&
      (!this.pendingVoiceSwitch || this.pendingVoiceSwitch.voiceName === cleanVoice)
    ) {
      return true;
    }

    if (this.activeTransportKind === 'webrtc') {
      if (this.activeWebRtcSwap !== null) {
        if (
          this.activeWebRtcSwap.includesVoiceSwitch &&
          this.activeWebRtcSwap.targetBootstrapMode === this.bootstrapMode
        ) {
          this.pendingVoiceSwitch = {
            voiceName: cleanVoice,
            announce,
            ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
          };
          return true;
        }
        return await this.requestWebRtcSwap({
          kind: 'voice_switch',
          voiceName: cleanVoice,
          announce,
          ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
          includesBootstrapExit:
            this.pendingBootstrapExitSwap || this.activeWebRtcSwap.includesBootstrapExit,
          includesVoiceSwitch: true,
        });
      }
      if (this.lifecycleState === 'connecting' || this.lifecycleState === 'reconnecting') {
        this.pendingVoiceSwitch = {
          voiceName: cleanVoice,
          announce,
          ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
        };
        return true;
      }
      return await this.requestWebRtcSwap({
        kind: 'voice_switch',
        voiceName: cleanVoice,
        announce,
        ...(options?.userTranscript ? { userTranscript: options.userTranscript } : {}),
        includesBootstrapExit: this.pendingBootstrapExitSwap,
        includesVoiceSwitch: true,
      });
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

        const activeSessionId = this.attachedOptions.sessionId;
        this.attachedOptions = {
          ...this.attachedOptions,
          voiceName: target.voiceName,
        };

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

        const maxAttempts = Math.max(0, Math.floor(this.options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS));
        const maxElapsedMs = Math.max(100, this.options.maxReconnectElapsedMs ?? DEFAULT_MAX_RECONNECT_ELAPSED_MS);
        const startedAt = Date.now();
        let connectedOk = false;
        let lastConnectErr: string | null = null;
        for (let attempt = 1; attempt <= maxAttempts && !this.isTearingDown(); attempt += 1) {
          if (attempt > 1) {
            const elapsedMs = Date.now() - startedAt;
            const remainingMs = maxElapsedMs - elapsedMs;
            if (remainingMs <= 0) {
              lastConnectErr = `Reconnect time budget exhausted after ${elapsedMs}ms${lastConnectErr ? ` (${lastConnectErr})` : ''}`;
              break;
            }
            const ok = await this.waitForReconnectDelay(this.computeReconnectDelayMs(attempt, remainingMs));
            if (!ok || this.isTearingDown() || !this.attachedOptions || !this.activeCreds) break;
          }
          const attemptElapsedMs = Date.now() - startedAt;
          const handshakeTimeoutMs = maxElapsedMs - attemptElapsedMs;
          if (handshakeTimeoutMs <= 0) {
            lastConnectErr = `Reconnect time budget exhausted after ${attemptElapsedMs}ms${lastConnectErr ? ` (${lastConnectErr})` : ''}`;
            break;
          }
          try {
            await this.connectInteractionsWebSocket(this.activeCreds, metadataPromise, { handshakeTimeoutMs });
            if (this.isTearingDown()) { this.cleanupSocketOnly(); break; }
            connectedOk = true;
            break;
          } catch (err) {
            lastConnectErr = scrubSecretText(err instanceof Error ? err.message : String(err), this.activeCreds.apiKey);
            if (isNonRetryableErrorMessage(lastConnectErr)) break;
          }
        }

        if (!connectedOk) {
          lastOk = false;
          if (!this.isTearingDown()) {
            const safeErr = lastConnectErr || 'Failed to switch Live voice upstream';
            if (activeSessionId) {
              this.emit({ type: 'audio.error', sessionId: activeSessionId, error: safeErr, timestamp: Date.now() });
            }
            this.transitionToClosed(safeErr, 'abnormal', 1011);
          }
          break;
        }

        lastOk = true;

        const queued = this.pendingVoiceSwitch as { voiceName: string; announce: boolean; userTranscript?: string } | null;
        if (queued && queued.voiceName !== target.voiceName) {
          target = queued;
          this.lifecycleState = 'reconnecting';
          continue;
        }

        target = null;
      }
      if (lastOk && !this.isTearingDown() && this.isConnectedState()) {
        const readySessionId = this.attachedOptions?.sessionId;
        if (readySessionId) {
          this.emit({
            type: 'audio.ready',
            sessionId: readySessionId,
            transportId: this.id,
            sampleRateHz: this.currentOutputSampleRateHz,
            timestamp: Date.now(),
          });
        }
        this.maybeRunPendingBootstrapExitSwap();
      }
      return lastOk;
    } finally {
      this.pendingVoiceSwitch = null;
      if (this.lifecycleState === 'reconnecting') {
        this.transitionToClosed('voice_switch_aborted', 'abnormal', 1011);
      }
    }
  }

  /**
   * Make-before-break silent upstream context refresh (only needed on experimental
   * `gemini-live-duplex-1` WebSocket sessions where mid-session `input` is forbidden).
   * On default `gemini-live-1`, context syncs directly via `sendMidSessionInput` with
   * zero connection teardown/rebuild.
   */
  async refreshSilentContext(): Promise<boolean> {
    if (this.capabilities.supportsMidSessionInput) {
      return false;
    }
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
        const ok = await this.performMakeBeforeBreakWebSocketSwap('Silent context refreshed');
        if (ok) {
          swappedAny = true;
        }
      } while (this.pendingSilentRefresh && !this.isTearingDown());
      return swappedAny;
    } finally {
      this.silentRefreshInFlight = false;
      this.pendingSilentRefresh = false;
      if (this.pendingBootstrapExitSwap && !this.isTearingDown()) {
        this.maybeRunPendingBootstrapExitSwap();
      }
    }
  }

  private async performMakeBeforeBreakWebSocketSwap(
    closeReason = 'Silent context refreshed',
  ): Promise<boolean> {
    const creds = this.activeCreds;
    const attached = this.attachedOptions;
    const snapGetter = this.snapshotGetter;
    const expectedOldWs = this.ws;
    if (!creds || !attached || !snapGetter || !expectedOldWs) {
      return false;
    }

    const model = this.resolveLiveModel();
    const timeoutMs = Math.max(
      1_000,
      this.options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
    );
    const metadataPromise = this.loadConnectMetadata(attached.sessionId, snapGetter);

    return await new Promise<boolean>((resolveRefresh) => {
      let settled = false;
      let promoted = false;
      let nextInteractionId: string | null = null;
      let nextBootstrapMode = this.bootstrapMode;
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
          expectedOldWs.close(1000, closeReason);
        } catch {
          // Ignore already-closed errors
        }

        this.ws = nextWs;
        this.unbindWs = nextUnbind;
        this.activeMode = 'interactions_live';
        this.activeModel = model;
        this.interactionId = nextInteractionId;
        this.lastSessionCreatedWithBootstrapMode = nextBootstrapMode;
        this.lastSessionCreatedWithVoice = this.attachedOptions?.voiceName?.trim() ?? '';
        if (!nextBootstrapMode) {
          this.pendingBootstrapExitSwap = false;
          this.bootstrapExitRetryCount = 0;
          this.bootstrapExitNextRetryAt = 0;
        }
        this.modelOutputAudioActive = false;
        this.clearPendingMidSessionReply();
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
              nextBootstrapMode = this.bootstrapMode;
              const sysInstruction = this.composeSystemInstruction(
                model,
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
                    thinking_level: this.resolveThinkingLevel(model),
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
    const baseDelay = Math.max(
      0,
      this.options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS,
    );
    const maxDelay = Math.max(
      baseDelay,
      this.options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS,
    );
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
    const shouldEmitPartialUsage =
      closeKind === 'abnormal' &&
      this.hasSessionActivity &&
      !this.receivedTerminalUsage &&
      Boolean(prevSessionId);

    this.cancelPendingReconnectTimer();
    const abortHandshake = this.activeHandshakeAbort;
    this.activeHandshakeAbort = null;
    abortHandshake?.();
    this.abortActiveProbes();
    this.abortActiveWebRtcRequest('transport_closed');
    this.cancelPendingWebRtcSwaps();
    this.cleanupSocketOnly();
    this.clearPreConnectAudioQueue();
    this.clearWebRtcRenegotiationQueue();
    this.externalEventSender = null;
    this.modelOutputAudioActive = false;
    this.clearPendingMidSessionReply();
    this.pendingBootstrapExitSwap = false;
    this.bootstrapExitRetryCount = 0;
    this.bootstrapExitNextRetryAt = 0;
    this.lifecycleState = 'closed';

    if (shouldEmitPartialUsage) {
      this.emit({
        type: 'audio.usage',
        sessionId: prevSessionId,
        ...(this.interactionId ? { interactionId: this.interactionId } : {}),
        ...(this.lastUsageTotals?.inputTokens !== undefined
          ? { inputTokens: this.lastUsageTotals.inputTokens }
          : {}),
        ...(this.lastUsageTotals?.outputTokens !== undefined
          ? { outputTokens: this.lastUsageTotals.outputTokens }
          : {}),
        ...(this.lastUsageTotals?.totalTokens !== undefined
          ? { totalTokens: this.lastUsageTotals.totalTokens }
          : {}),
        partial: true,
        timestamp: Date.now(),
      });
    }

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
    this.clearPendingMidSessionReply();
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
      if (
        !shouldProceed ||
        this.isTearingDown() ||
        !this.attachedOptions ||
        !this.snapshotGetter ||
        !this.activeCreds
      ) {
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
        await this.connectInteractionsWebSocket(this.activeCreds, metadataPromise, {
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
        this.maybeRunPendingBootstrapExitSwap();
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
    this.advanceWebRtcHandshakeEpoch('transport_detached');
    this.cancelPendingWebRtcSwaps();
    this.attachedWebRtcBridgeEpoch = null;
    const prevState = this.lifecycleState;
    const prevSessionId = this.attachedOptions?.sessionId;
    this.lifecycleState = 'detaching';
    this.cancelPendingReconnectTimer();
    const abortHandshake = this.activeHandshakeAbort;
    this.activeHandshakeAbort = null;
    abortHandshake?.();
    this.abortActiveProbes();
    this.pendingVoiceSwitch = null;
    this.pendingBootstrapExitSwap = false;
    this.bootstrapExitRetryCount = 0;
    this.bootstrapExitNextRetryAt = 0;
    this.modelOutputAudioActive = false;
    this.clearPendingMidSessionReply();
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
    this.clearWebRtcRenegotiationQueue();
    this.webrtcMaxMessageBytes = DEFAULT_WEBRTC_SCTP_MAX_BYTES;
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

export { GeminiLiveTransport as GeminiLiveDuplexTransport };
