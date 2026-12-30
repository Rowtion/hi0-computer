import type { LiveVisualOutputPayload } from '../live-output.js';
import type { LiveSubtitleStylePatch } from '../subtitle-style.js';
import type { Hi0SystemControlPatch } from '../system-voice.js';
import type { LivePreconnectPool } from './live-preconnect-pool.js';
import type { SharedCapabilityRegistry } from '../shared-capabilities.js';
import type { ManagedLiveExecutionSnapshot } from '../duplex-sidecar.js';
import type { LiveTransportDiagnosticEvent } from './live-transport-diagnostics.js';

export type LiveVoiceEngineMode = 'gemini-live-1' | 'gemini-live-duplex-1';
export type LiveMidSessionInputMode = 'queue' | 'immediate';
export type GeminiLiveThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

/** Default real-time full-duplex Live Voice model (`gemini-live-duplex-1`: sub-second overlap, interim ASR, WebRTC standby). */
export const GEMINI_LIVE_DEFAULT_MODEL: LiveVoiceEngineMode = 'gemini-live-duplex-1';
/** Full-duplex Live model constant (`gemini-live-duplex-1`). */
export const GEMINI_LIVE_DUPLEX_DEFAULT_MODEL = 'gemini-live-duplex-1' as const;

export const GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ = 16_000;
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE_HZ = 24_000;
/** 20 ms of 16 kHz mono signed 16-bit little-endian silence (320 samples * 2 bytes = 640 bytes). */
export const GEMINI_LIVE_SILENCE_20MS_BYTES = 640;
export const GEMINI_LIVE_SILENCE_20MS_BASE64 = Buffer.alloc(
  GEMINI_LIVE_SILENCE_20MS_BYTES,
).toString('base64');
/** 40 ms zero-PCM priming frame (1,280 bytes) & 160 ms (4 frames) light baseline prime for `interactions_live`. */
export const GEMINI_LIVE_VAD_PRIME_MS = 160;
export const GEMINI_LIVE_VAD_PRIME_40MS_BASE64 = Buffer.alloc(1_280).toString('base64');
/** Strict upper bound (< 44 KiB raw JPEG) for 1 FPS live video data-channel frames. */
export const GEMINI_LIVE_MAX_VIDEO_FRAME_BYTES = 44 * 1024;
/** Pre-roll ring buffer cap (15s @ 16 kHz mono Int16LE = 480,000 bytes) so opening speech spoken during cold start or reconnect is never dropped. */
export const GEMINI_LIVE_MAX_PRECONNECT_AUDIO_BYTES = 15 * GEMINI_LIVE_INPUT_SAMPLE_RATE_HZ * 2;

export interface LiveVoiceTransportCapabilities {
  readonly model: LiveVoiceEngineMode;
  readonly supportsMidSessionInput: boolean;
  readonly supportsIdleAutoSuspend: boolean;
  readonly requiresSilenceKeepalive: boolean;
  readonly emitsOutputInterrupted: boolean;
  readonly supportsMinimalThinking: boolean;
  readonly supportsStandbyConfig: boolean;
}

export function normalizeLiveVoiceModel(raw: unknown): LiveVoiceEngineMode {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase().replace(/^models\//, '');
    if (clean === 'gemini-live-1') {
      return 'gemini-live-1';
    }
    if (clean === 'gemini-live-duplex-1') {
      return 'gemini-live-duplex-1';
    }
  }
  return GEMINI_LIVE_DEFAULT_MODEL;
}

export function getLiveVoiceTransportCapabilities(
  model: LiveVoiceEngineMode,
): LiveVoiceTransportCapabilities {
  if (model === 'gemini-live-duplex-1') {
    return {
      model: 'gemini-live-duplex-1',
      supportsMidSessionInput: false,
      supportsIdleAutoSuspend: false,
      requiresSilenceKeepalive: true,
      emitsOutputInterrupted: false,
      supportsMinimalThinking: false,
      supportsStandbyConfig: true,
    };
  }
  return {
    model: 'gemini-live-1',
    supportsMidSessionInput: true,
    supportsIdleAutoSuspend: true,
    requiresSilenceKeepalive: false,
    emitsOutputInterrupted: true,
    supportsMinimalThinking: true,
    supportsStandbyConfig: false,
  };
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
  /** Recent mainSession IM/voice turns seeded silently (`input_mode: "silent"`) at Live session creation. */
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
  urls?: readonly string[];
  query?: string;
  queries?: readonly string[];
  app?: string;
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
  keys?: readonly string[];
  intervalMs?: number;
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
  uiObserve?: (input: {
    sessionId: string;
    query?: string;
    app?: string;
    maxNodes?: number;
  }) => Promise<Record<string, unknown>>;
  uiAct?: (input: {
    sessionId: string;
    action: 'click' | 'dblclick' | 'fill' | 'type' | 'press' | 'hover' | 'scroll';
    ref?: string;
    query?: string;
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    direction?: 'up' | 'down';
    amount?: number;
    submit?: boolean;
    app?: string;
    confirm?: boolean;
  }) => Promise<Record<string, unknown>>;
  uiPointer?: (input: {
    sessionId: string;
    action: 'click' | 'dblclick' | 'right_click' | 'move' | 'drag' | 'wheel';
    x: number;
    y: number;
    endX?: number;
    endY?: number;
    deltaY?: number;
    app?: string;
    confirm?: boolean;
  }) => Promise<Record<string, unknown>>;
  openUrlOrApp?: (input: GeminiLiveOpenUrlOrAppInput) => Promise<Record<string, unknown>>;
  browserAction?: (input: GeminiLiveBrowserActionInput) => Promise<Record<string, unknown>>;
  desktopInput?: (input: GeminiLiveDesktopInput) => Promise<Record<string, unknown>>;
  configureSubtitles?: (input: {
    sessionId: string;
    patch: LiveSubtitleStylePatch;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  configureSystem?: (input: {
    sessionId: string;
    patch: Hi0SystemControlPatch;
    rawArgs: Record<string, unknown>;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  synthesizeIntelligentUi?: (
    input: GeminiLiveSynthesizeUiInput,
  ) => Promise<Record<string, unknown>>;
  renderLiveOutput?: (input: {
    sessionId: string;
    output: LiveVisualOutputPayload;
  }) => Promise<Record<string, unknown>>;
  dispatchOrSteer: (input: {
    sessionId: string;
    instruction: string;
    mode?: 'auto' | 'prompt' | 'steer';
    action?: 'spawn' | 'steer' | 'cancel';
    targetWorkerId?: string;
  }) => Promise<{
    accepted: boolean;
    sessionId: string;
    action: 'dispatched' | 'steered' | 'cancelled' | 'failed';
    status: string;
    error?: string;
  }>;
  stopWorker: (sessionId: string) => Promise<{
    stopped: boolean;
    sessionId: string;
    status: string;
    reason?: string;
  }>;
  getStageExtras?: (
    sessionId: string,
  ) => Promise<GeminiLiveStageExtras | null> | GeminiLiveStageExtras | null;
  captureSnapshotWithFrame?: (
    sessionId: string,
  ) => Promise<ManagedLiveExecutionSnapshot> | ManagedLiveExecutionSnapshot;
  captureLiveAudioClip?: (input: {
    sessionId: string;
    seconds?: number;
    label?: string;
  }) => Promise<Record<string, unknown>>;
  recallHistory?: (input: {
    sessionId: string;
    query?: string;
    days?: number;
    limit?: number;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  rememberPreference?: (input: {
    sessionId: string;
    action: 'remember' | 'forget';
    fact: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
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
  resolveCredentials: (
    sessionId: string,
  ) => GeminiLiveDuplexCredentials | Promise<GeminiLiveDuplexCredentials>;
  workerBridge?: GeminiLiveWorkerBridge;
  /** Defaults to `'gemini-live-1'` (stable). Pass `'gemini-live-duplex-1'` for experimental Duplex mode. */
  model?: LiveVoiceEngineMode;
  /** Lowercase Live Interactions thinking level (`'low'` default on `gemini-live-1`; `'medium'` default on `gemini-live-duplex-1`, where `'minimal'` is rejected). */
  thinkingLevel?: GeminiLiveThinkingLevel;
  /** Idle standby timeout (5..60 seconds) passed via `generation_config.audio_config.standby_config` on `gemini-live-duplex-1` WebRTC (default 30s). */
  standbyIdleTimeoutSec?: number;
  /** Optional two-stage TLS warm-up + single-use pre-created interaction ticket pool. */
  preconnectPool?: LivePreconnectPool;
  extraSystemInstruction?: string;
  bootstrapMode?: boolean;
  bootstrapLocale?: 'zh-Hans' | 'en';
  silenceThresholdMs?: number;
  keepaliveCheckIntervalMs?: number;
  handshakeTimeoutMs?: number;
  connectMetadataTimeoutMs?: number;
  pendingMidSessionReplyTimeoutMs?: number;
  maxReconnectAttempts?: number;
  maxReconnectElapsedMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  reconnectJitterRatio?: number;
  minVideoIntervalMs?: number;
  maxVideoFrameBytes?: number;
  onToolCall?: (telemetry: GeminiLiveToolCallTelemetry) => void;
  onMilestone?: (milestone: GeminiLiveWorkerMilestone) => void;
  /** Optional structured transport diagnostic / error sink invoked whenever parse, send, switch, or teardown errors occur. */
  onError?: (event: LiveTransportDiagnosticEvent) => void;
  sharedCapabilities?: SharedCapabilityRegistry;
  createWebSocket?: (url: string) => LiveWebSocketLike;
  fetchImpl?: typeof fetch;
  onWebRtcRenegotiate?: (payload: {
    interactionId: string;
    model: string;
    voice: string;
    handshakeEpoch: number;
    announcePrompt?: string;
  }) => void;
}
