import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  createFxAgent,
  memory,
  type Durability,
  type FxAgent,
  type FxFetch,
  type FxModelOptions,
  type FxNodeAgentOptions,
  type FxSessionPromptInput,
} from 'libfx/node';
import { isUnsupportedModelCapabilityCode } from './adaptive-effort.js';
import type { ManagedActiveTurnTelemetry } from './fx-driver.js';
import {
  GOOGLE_ROUTED_FAST_MODEL,
  GOOGLE_ROUTED_FRONTIER_MODEL,
  isGoogleIntelligentRoutingEnabled,
  resolveEffectiveGoogleFallbackModel,
} from './gemini-decision-router.js';
import {
  GoogleToolImageRegistry,
  resolveLibfxGoogleModelId,
} from './google-interactions-fetch.js';
import { buildLibfxAgentOptionsAndSignature } from './libfx-provider-builder.js';
import type { ManagedOAuthRefreshCoordinator } from './oauth.js';
import type { ResilientFetchOptions } from './resilient-fetch.js';
import { inferModelCapabilities } from './model-catalog.js';
import {
  getManagedProviderPreset,
  isNativeGoogleGeminiUrl,
} from './providers.js';
import type { ManagedDesktopDigestItem } from '@hi0/protocol';
import type {
  ManagedDriverEvent,
  ManagedInputImage,
  ManagedMessage,
  ManagedOAuthCredentials,
  ManagedProviderId,
  ManagedResolvedProviderConfig,
  ManagedSessionEventPayload,
} from './types.js';
import {
  buildIntelligentUiSynthesisPrompt,
  buildInteractiveHtmlAppPrompt,
  buildInteractiveHtmlAppRepairPrompt,
  composeIntelligentUiSynthesisInstructions,
  composeInteractiveHtmlAppInstructions,
  detectInteractiveHtmlMilestone,
  disposeSmokeTestWorkerPool,
  inferIntelligentUiSynthesisMode,
  sanitizeInteractiveHtmlApp,
  smokeTestInteractiveHtmlApp,
  warmSmokeTestWorkerPool,
  type IntelligentUiSynthesisMode,
  type IntelligentUiSynthesisRequest,
  type UiSynthesisMilestone,
  type UiSynthesisPhase,
  type UiSynthesisProgressEvent,
} from './ui-synthesizer.js';
import { redactSecrets } from './secret-redaction.js';

export interface ManagedStageFrame {
  mimeType: string;
  data: string;
}

export interface ManagedLiveExecutionSnapshot {
  sessionId: string;
  sessionTitle?: string;
  isRunning: boolean;
  recentMessages: readonly ManagedMessage[];
  activeTurn?: ManagedActiveTurnTelemetry | null;
  stageFrame?: ManagedStageFrame | null;
  /** Compact cross-desktop digest of open Hi0 task desktops and connected external MCP agents. */
  activeDesktops?: readonly ManagedDesktopDigestItem[];
}

export interface ManagedPcmAudioFrame {
  /** Raw signed 16-bit little-endian PCM bytes or base64-encoded PCM16 frame. */
  pcm16: Uint8Array | string;
  /** Audio sample rate in Hz (e.g. 16000 input, 24000 output for Gemini Live Duplex). */
  sampleRateHz: number;
  channels: 1 | 2;
  timestamp: number;
}

export type ManagedDuplexAudioCloseKind = 'clean' | 'abnormal';

export type ManagedDuplexAudioEvent =
  | {
      type: 'audio.ready';
      sessionId: string;
      transportId: string;
      sampleRateHz: number;
      timestamp: number;
    }
  | {
      type: 'audio.reconnecting';
      sessionId: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      timestamp: number;
    }
  | {
      type: 'audio.output';
      sessionId: string;
      frame: ManagedPcmAudioFrame;
    }
  | {
      type: 'audio.transcript.input';
      sessionId: string;
      queryId?: string;
      transcriptionType?: 'interim' | 'final';
      text: string;
      final: boolean;
      timestamp: number;
    }
  | {
      type: 'audio.transcript.output';
      sessionId: string;
      queryId?: string;
      delta: string;
      final: boolean;
      timestamp: number;
    }
  | {
      type: 'audio.barge_in';
      sessionId: string;
      timestamp: number;
    }
  | {
      type: 'audio.turn_idle';
      sessionId: string;
      timestamp: number;
    }
  | {
      type: 'audio.usage';
      sessionId: string;
      interactionId?: string;
      responseId?: string;
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
      partial?: boolean;
      timestamp: number;
    }
  | {
      type: 'audio.closed';
      sessionId: string;
      reason?: string;
      closeKind?: ManagedDuplexAudioCloseKind;
      code?: number;
      timestamp: number;
    }
  | {
      type: 'audio.error';
      sessionId: string;
      error: string;
      timestamp: number;
    };

export interface ManagedDuplexAudioAttachOptions {
  sessionId: string;
  inputSampleRateHz?: number;
  outputSampleRateHz?: number;
  voiceName?: string;
  signal?: AbortSignal;
}

/**
 * 1:1 attachment contract for future bidirectional PCM audio full-duplex transports
 * (e.g. Gemini Live Duplex 1), sharing the exact same `ManagedLiveExecutionSnapshot`
 * and non-interrupting worker sidecar boundary as text `askWhileRunning`.
 */
export interface ManagedDuplexAudioTransport {
  readonly id: string;
  readonly connected: boolean;
  attach(
    options: ManagedDuplexAudioAttachOptions,
    getSnapshot: (
      options?: { includeStageFrame?: boolean },
    ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>,
  ): Promise<void>;
  sendAudioFrame(frame: ManagedPcmAudioFrame): void | Promise<void>;
  interruptOutput(): void | Promise<void>;
  subscribe(listener: (event: ManagedDuplexAudioEvent) => void): () => void;
  detach(): Promise<void>;
}

export interface ManagedSidecarAskInput {
  sessionId: string;
  question: string;
  queryId?: string;
  images?: readonly ManagedInputImage[];
  includeStageFrame?: boolean;
  signal?: AbortSignal;
}

export interface ManagedSidecarAskResult {
  ok: true;
  queryId: string;
  sessionId: string;
  question: string;
  answer: string;
  durationMs: number;
  activeTurnId?: string;
}

export interface ManagedSidecarUiSynthesisInput extends IntelligentUiSynthesisRequest {
  sessionId: string;
  outputId?: string;
  providerConfigOverride?: ManagedResolvedProviderConfig | null;
  onDelta?: (delta: string, accumulated: string) => void | Promise<void>;
  onProgress?: (progress: UiSynthesisProgressEvent) => void | Promise<void>;
  /** Throttle interval (ms) for streaming progress callbacks (default: 250ms). */
  progressThrottleMs?: number;
  signal?: AbortSignal;
}

export interface ManagedSidecarUiSynthesisResult {
  ok: true;
  outputId: string;
  sessionId: string;
  mode: IntelligentUiSynthesisMode;
  rawText: string;
  /** Already-sanitized & smoke-validated HTML when `mode === 'app'`. */
  safeHtml?: string;
  durationMs: number;
  model: string;
}

export interface ManagedSidecarSampleInput {
  sessionId?: string;
  input: unknown;
  system?: string;
  modelTier?: 'quick' | 'default' | 'complex';
  json?: boolean;
  providerConfigOverride?: ManagedResolvedProviderConfig | null;
  onDelta?: (delta: string, accumulated: string) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface ManagedSidecarSampleResult {
  text: string;
  truncated?: boolean;
  model: string;
}

export interface ManagedDuplexSidecarOptions {
  /** Resolves the user's configured provider, model, base URL, and credentials. */
  resolveProviderConfig: (
    sessionId?: string,
  ) => ManagedResolvedProviderConfig | Promise<ManagedResolvedProviderConfig>;
  /** Builds the read-only live execution snapshot for `sessionId` (never mutates active worker). */
  buildSnapshot: (
    sessionId: string,
    options?: { includeStageFrame?: boolean },
  ) => ManagedLiveExecutionSnapshot | Promise<ManagedLiveExecutionSnapshot>;
  /** Optional stage desktop/browser frame capturer when not already embedded by `buildSnapshot`. */
  captureStageFrame?: (
    sessionId: string,
  ) => Promise<ManagedStageFrame | null> | ManagedStageFrame | null;
  /** Maximum time in ms to wait for `captureStageFrame` before degrading to text-only context. */
  stageFrameCaptureTimeoutMs?: number;
  /** Persists background OAuth token refreshes if triggered by an OAuth provider. */
  onOAuthCredentialsRefreshed?: (
    providerId: 'codex' | 'grok',
    credentials: ManagedOAuthCredentials,
  ) => void | Promise<void>;
  /** Optional shared per-provider OAuth refresh coordinator. */
  oauthCoordinator?: ManagedOAuthRefreshCoordinator;
  /** Emits monotonic SSE events (`sidecar.started`, `sidecar.delta`, `sidecar.completed`, `sidecar.failed`). */
  emitEvent?: (
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ) => ManagedDriverEvent | void | Promise<ManagedDriverEvent | void>;
  /** Optional persistence hook for recording completed sidecar Q&A without touching `libfx` journal. */
  onCompleted?: (result: ManagedSidecarAskResult) => void | Promise<void>;
  /** Optional custom `fetch` (for local tests or relays). */
  fetchImpl?: typeof fetch | FxFetch;
  /** Optional resilient fetch overrides (timeouts, retry limits, deterministic clock/sleep, diagnostics). */
  resilientFetch?: ResilientFetchOptions;
  /** Optional factory override for unit testing. */
  createAgent?: (options: FxNodeAgentOptions) => FxAgent;
  /** Optional attached bidirectional PCM audio transport. */
  audioTransport?: ManagedDuplexAudioTransport;
  /** Maximum ephemeral sessions per `FxAgent` generation before rotating `memory()` durability (default: 24). */
  maxSessionsPerGeneration?: number;
  /** Maximum estimated payload bytes (prompts, base64 images, outputs) per generation before rotating (default: 16 MiB). */
  maxBytesPerGeneration?: number;
  /** Idle reclamation window in ms after which an idle generation is closed (default: 5 minutes; <= 0 disables timer). */
  idleReclaimMs?: number;
  /** Optional clock override for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
}

const DEFAULT_MAX_SESSIONS_PER_GENERATION = 24;
const DEFAULT_MAX_BYTES_PER_GENERATION = 16 * 1024 * 1024;
const DEFAULT_IDLE_RECLAIM_MS = 5 * 60_000;

interface SidecarAgentGeneration {
  readonly agent: FxAgent;
  readonly signature: string;
  readonly createdAt: number;
  lastUsedAt: number;
  sessionCount: number;
  estimatedBytes: number;
}

const DEFAULT_STAGE_FRAME_CAPTURE_TIMEOUT_MS = 600;

const SIDECAR_SYSTEM_INSTRUCTIONS = [
  'You are Hi0 — the user’s single persistent personal AI companion running across all virtual desktops on Hi0 Computer.',
  'Never refer to yourself as a "sidecar" or expose internal "subagent" mechanics; speak naturally in first person ("I") about whatever work you are currently carrying out across desktops.',
  'Your reply here is read-only and non-blocking: any running desktop tasks continue smoothly in parallel without pausing.',
  'Answer the user’s question directly and concisely (1–4 sentences unless deeper detail is requested) in the same language as the user.',
  'Ground every fact strictly in the provided <live_execution_snapshot>, <active_desktops_digest>, and any attached live stage screenshot:',
  '- Quote exact task titles, desktop numbers, step markers, tool names, live stdout/stderr lines, recently written files, Artifact titles/URLs, or visible screen elements when present.',
  '- Never fabricate completion or invent output that does not appear in the snapshot.',
  '- If the user asks about another desktop or an external MCP agent (e.g. Claude Code / Codex), summarize its status from <active_desktops_digest>.',
].join('\n');

const IMPERATIVE_STEER_PATTERNS: readonly RegExp[] = [
  /\b(?:instead|stop|abort|cancel|halt|switch\s+to|change\s+(?:it\s+)?to|use\s+[A-Za-z0-9._-]+|don'?t|do\s+not|skip|override|rewrite|replace|refactor|modify|add\s+|remove\s+|delete\s+|install\s+|save\s+(?:it|to)|write\s+(?:it|to)|make\s+sure|please\s+(?:use|change|switch|stop|cancel|add|remove|write|save|update|fix))\b/i,
  /^(?:wait|hold\s+on|actually)\b[,:\s]+/i,
  /(?:改成|换成|改用|换用|不要|别用|别做|停止|停下|停一下|取消|中止|跳过|重写|改写|替换成|加上|删掉|删除|修改为|先别|请(?:改|用|换|加|删|写|存|停))/,
];

const EXPLICIT_ASK_PATTERNS: readonly RegExp[] = [
  /(?:做到哪|到哪了|到哪一步|哪一步了|进展|进度|什么情况|怎么样了|多少分|几分|现在在干嘛|在干嘛|在做什么|正在跑什么|正在做什么|卡住了吗|报错了吗|输出了什么|完成了吗|跑完了吗|还要多久|看到什么|画面里|屏幕上)/,
  /\b(?:status|progress|how\s+far|how\s+is\s+it\s+going|what(?:'s|\s+is)\s+(?:happening|running|going\s+on|the\s+score|the\s+status|the\s+progress|it\s+doing|on\s+(?:the\s+)?screen|executing)|where\s+are\s+we|which\s+(?:step|phase|stage)|what\s+(?:step|phase|stage|score|marker)|current\s+(?:step|phase|score|state|status|output)|is\s+it\s+(?:stuck|done|finished|running|working|healthy)|how\s+long|what\s+did\s+it\s+(?:output|print|find))\b/i,
];

const INTERROGATIVE_START_PATTERN =
  /^(?:what|which|where|why|how|who|when|is|are|was|were|did|does|do|has|have|can\s+you\s+(?:tell|explain|show\s+me\s+what)|什么|哪个|哪一步|哪儿|哪里|为什么|怎么|多少|几|有没有|是不是|能否告诉我|现在)\b/i;

/**
 * Deterministic zero-latency classifier distinguishing pure status/inspection questions (`'ask'`)
 * from mid-run steering directives (`'steer'`) when a user submits text while a turn is running.
 *
 * Explicit caller `mode: 'ask'` and `mode: 'steer'` always take precedence over this helper.
 */
export function classifyRunningInputIntent(text: string): 'ask' | 'steer' {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) {
    return 'steer';
  }

  for (const re of IMPERATIVE_STEER_PATTERNS) {
    if (re.test(clean)) {
      return 'steer';
    }
  }

  for (const re of EXPLICIT_ASK_PATTERNS) {
    if (re.test(clean)) {
      return 'ask';
    }
  }

  const endsWithQuestionMark = /[?？]\s*$/.test(clean);
  if (endsWithQuestionMark) {
    return 'ask';
  }

  if (INTERROGATIVE_START_PATTERN.test(clean) && clean.length <= 120) {
    return 'ask';
  }

  return 'steer';
}

function clipTail(raw: string | undefined, maxChars: number): string {
  if (!raw) return '';
  const clean = redactSecrets(raw).trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `…${clean.slice(clean.length - maxChars)}`;
}

function clipHead(raw: string | undefined, maxChars: number): string {
  if (!raw) return '';
  const clean = redactSecrets(raw).trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars)}…`;
}

/**
 * Serializes a `ManagedLiveExecutionSnapshot` into a compact, high-signal XML-delimited
 * grounding block for the read-only sidecar LLM call.
 */
export function formatLiveExecutionSnapshot(snapshot: ManagedLiveExecutionSnapshot): string {
  const lines: string[] = ['<live_execution_snapshot>'];
  lines.push(`session_id: ${snapshot.sessionId}`);
  if (snapshot.sessionTitle?.trim()) {
    lines.push(`session_title: ${clipHead(snapshot.sessionTitle, 120)}`);
  }
  lines.push(`worker_running: ${snapshot.isRunning ? 'true' : 'false'}`);

  const recent = snapshot.recentMessages.slice(-6);
  if (recent.length > 0) {
    lines.push('<recent_conversation>');
    for (const msg of recent) {
      const roleTag = msg.sidecar ? `${msg.role}(sidecar)` : msg.mode ? `${msg.role}(${msg.mode})` : msg.role;
      const body = clipHead(msg.text.replace(/\s+/g, ' '), 360);
      const toolsNote =
        msg.toolTraces && msg.toolTraces.length > 0
          ? ` [tools: ${msg.toolTraces.map((t) => `${t.toolName}:${t.status}`).join(', ')}]`
          : '';
      lines.push(`- ${roleTag}: ${body || '(empty)'}${toolsNote}`);
    }
    lines.push('</recent_conversation>');
  }

  const turn = snapshot.activeTurn;
  if (turn) {
    lines.push('<active_worker_turn>');
    lines.push(`turn_id: ${turn.turnId}`);
    lines.push(`phase: ${turn.phase}`);
    lines.push(`elapsed_seconds: ${(turn.elapsedMs / 1000).toFixed(1)}`);
    if (turn.promptText.trim()) {
      lines.push(`active_goal: ${clipHead(turn.promptText.replace(/\s+/g, ' '), 400)}`);
    }
    if (turn.completedTools.length > 0) {
      lines.push('completed_tools_in_turn:');
      for (const ct of turn.completedTools.slice(-6)) {
        const outBit = ct.outputPreview
          ? ` -> ${clipHead(ct.outputPreview.replace(/\s+/g, ' '), 220)}`
          : '';
        lines.push(
          `  - ${ct.toolName} (${ct.isError ? 'error' : 'ok'}, ${(ct.durationMs / 1000).toFixed(1)}s)${outBit}`,
        );
      }
    }
    if (turn.activeTool) {
      lines.push(`active_tool_name: ${turn.activeTool.toolName}`);
      lines.push(`active_tool_elapsed_seconds: ${(turn.activeTool.elapsedMs / 1000).toFixed(1)}`);
      if (turn.activeTool.inputPreview) {
        lines.push(`active_tool_input: ${clipHead(turn.activeTool.inputPreview, 900)}`);
      }
    }
    const live = turn.liveToolActivity;
    if (live) {
      if (live.phaseTitle?.trim()) {
        lines.push(`live_phase_title: ${clipHead(live.phaseTitle, 200)}`);
      }
      if (typeof live.stdoutBytes === 'number') {
        lines.push(`live_stdout_bytes: ${live.stdoutBytes}`);
      }
      if (live.outputTail?.trim()) {
        lines.push('<live_tool_output_tail>');
        lines.push(clipTail(live.outputTail, 2_400));
        lines.push('</live_tool_output_tail>');
      }
      if (live.recentFiles && live.recentFiles.length > 0) {
        lines.push('<recent_workspace_files>');
        for (const f of live.recentFiles.slice(0, 4)) {
          lines.push(`- ${f.path}: ${clipTail(f.preview, 500)}`);
        }
        lines.push('</recent_workspace_files>');
      }
    }
    if (turn.accumulatedThought.trim()) {
      lines.push('<worker_thought_tail>');
      lines.push(clipTail(turn.accumulatedThought, 1_000));
      lines.push('</worker_thought_tail>');
    }
    if (turn.accumulatedText.trim()) {
      lines.push('<worker_streamed_text_tail>');
      lines.push(clipTail(turn.accumulatedText, 1_200));
      lines.push('</worker_streamed_text_tail>');
    }
    lines.push('</active_worker_turn>');
  }

  if (snapshot.activeDesktops && snapshot.activeDesktops.length > 0) {
    lines.push('<active_desktops_digest>');
    for (const d of snapshot.activeDesktops.slice(0, 10)) {
      const slotBit =
        d.desktopKind === 'external_agent'
          ? `[ext:${d.client ?? d.sessionId}]`
          : typeof d.desktopSlot === 'number'
            ? `[Desktop ${d.desktopSlot}]`
            : `[Desktop]`;
      const stepBit = d.phase ? ` | step: ${clipHead(d.phase, 90)}` : '';
      const sumBit = d.summary ? ` | summary: ${clipHead(d.summary, 110)}` : '';
      const artBit = d.artifactTitle
        ? ` | artifact: "${clipHead(d.artifactTitle, 64)}"${d.publicUrl ? ` (${d.publicUrl})` : ''}`
        : '';
      lines.push(
        `- ${slotBit} "${clipHead(d.title, 64)}" status=${d.status}${stepBit}${sumBit}${artBit}`,
      );
    }
    lines.push('</active_desktops_digest>');
  }

  if (snapshot.stageFrame) {
    lines.push(`stage_frame_attached: true (${snapshot.stageFrame.mimeType})`);
  }
  lines.push('</live_execution_snapshot>');
  return lines.join('\n');
}

function buildSidecarPromptInput(
  snapshotBlock: string,
  question: string,
  images: readonly ManagedInputImage[],
): FxSessionPromptInput {
  const combinedText = `${snapshotBlock}\n\n<user_sidecar_question>\n${question.trim()}\n</user_sidecar_question>`;
  if (images.length === 0) {
    return combinedText;
  }
  const blocks: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; mimeType: string; data: string; sourceRef?: string }
  > = [{ type: 'text', text: combinedText }];

  for (const img of images) {
    if (!img?.data) continue;
    const cleanBase64 = img.data
      .replace(/^data:[^;,]+;base64,/i, '')
      .replace(/\s+/g, '');
    if (!cleanBase64) continue;
    blocks.push({
      type: 'image',
      mimeType: img.mimeType?.trim() || 'image/png',
      data: cleanBase64,
      ...(img.sourceRef ? { sourceRef: img.sourceRef } : {}),
    });
  }
  return blocks.length > 1 ? blocks : combinedText;
}

function estimateTextBytes(text: string | undefined): number {
  if (!text) return 0;
  return Buffer.byteLength(text, 'utf8');
}

function estimatePromptPayloadBytes(payload: FxSessionPromptInput): number {
  if (typeof payload === 'string') {
    return Buffer.byteLength(payload, 'utf8');
  }
  if (!Array.isArray(payload)) {
    return 0;
  }
  let total = 0;
  for (const block of payload) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      total += Buffer.byteLength(block.text, 'utf8');
    } else if (block.type === 'image' && typeof block.data === 'string') {
      total += Buffer.byteLength(block.data, 'utf8');
    }
  }
  return total;
}

/**
 * Parallel Read-Only Forked Sidecar Interaction Engine (`Inkling` / `Skydive` Text Duplex).
 *
 * Runs ephemeral, tool-free `libfx` queries over per-generation `memory()` durability grounded
 * in a live execution snapshot + optional stage frame, streaming `sidecar.started` ->
 * `sidecar.delta` -> `sidecar.completed` over SSE while leaving the active primary `fxSession`
 * worker turn 100% uninterrupted and unmutated.
 */
export class ManagedDuplexSidecar {
  private readonly options: ManagedDuplexSidecarOptions;
  private readonly createAgentFn: (options: FxNodeAgentOptions) => FxAgent;
  private readonly stageFrameCaptureTimeoutMs: number;
  private readonly maxSessionsPerGeneration: number;
  private readonly maxBytesPerGeneration: number;
  private readonly idleReclaimMs: number;
  private readonly nowFn: () => number;
  private readonly googleToolImages = new GoogleToolImageRegistry();
  private readonly googleWireModelStorage = new AsyncLocalStorage<string>();
  private readonly activeGoogleWireModels = new Map<
    string,
    { model: string; startedAt: number }
  >();
  private readonly unsupportedLowEffort = new Set<string>();
  private readonly activeQueries = new Map<string, AbortController>();
  private readonly agentActiveQueryCounts = new Map<FxAgent, number>();
  private readonly generationsByAgent = new Map<FxAgent, SidecarAgentGeneration>();
  private readonly retiringAgents = new Set<FxAgent>();
  private readonly closedAgents = new WeakSet<FxAgent>();

  private activeGeneration: SidecarAgentGeneration | null = null;
  private idleReclaimTimer: ReturnType<typeof setTimeout> | null = null;
  private latestConfig: ManagedResolvedProviderConfig | null = null;
  private agentLock: Promise<void> = Promise.resolve();
  private invocationSeq = 0;
  private closed = false;
  private audioTransport: ManagedDuplexAudioTransport | null;
  private readonly unsubscribeOAuth?: () => void;

  constructor(options: ManagedDuplexSidecarOptions) {
    this.options = options;
    this.createAgentFn = options.createAgent ?? ((opts) => createFxAgent(opts));
    const rawTimeout = options.stageFrameCaptureTimeoutMs;
    this.stageFrameCaptureTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? Math.floor(rawTimeout)
        : DEFAULT_STAGE_FRAME_CAPTURE_TIMEOUT_MS;
    this.maxSessionsPerGeneration =
      typeof options.maxSessionsPerGeneration === 'number' &&
      Number.isFinite(options.maxSessionsPerGeneration) &&
      options.maxSessionsPerGeneration >= 1
        ? Math.floor(options.maxSessionsPerGeneration)
        : DEFAULT_MAX_SESSIONS_PER_GENERATION;
    this.maxBytesPerGeneration =
      typeof options.maxBytesPerGeneration === 'number' &&
      Number.isFinite(options.maxBytesPerGeneration) &&
      options.maxBytesPerGeneration >= 1
        ? Math.floor(options.maxBytesPerGeneration)
        : DEFAULT_MAX_BYTES_PER_GENERATION;
    this.idleReclaimMs =
      typeof options.idleReclaimMs === 'number' && Number.isFinite(options.idleReclaimMs)
        ? options.idleReclaimMs <= 0
          ? 0
          : Math.floor(options.idleReclaimMs)
        : DEFAULT_IDLE_RECLAIM_MS;
    this.nowFn = options.now ?? (() => Date.now());
    this.audioTransport = options.audioTransport ?? null;
    this.unsubscribeOAuth = options.oauthCoordinator?.subscribe((providerId, creds) => {
      if (this.latestConfig?.providerId === providerId) {
        this.latestConfig = { ...this.latestConfig, oauth: creds };
      }
    });
  }

  get activeQueryCount(): number {
    return this.activeQueries.size;
  }

  getAudioTransport(): ManagedDuplexAudioTransport | null {
    return this.audioTransport;
  }

  attachAudioTransport(transport: ManagedDuplexAudioTransport | null): void {
    this.audioTransport = transport;
  }

  private nextInvocationKey(kind: 'ask' | 'ui'): string {
    this.invocationSeq += 1;
    return `${kind}:${this.invocationSeq}`;
  }

  private capabilityKey(providerId: ManagedProviderId, model: string): string {
    return `${providerId}::${model.trim().toLowerCase()}`;
  }

  private async emit(
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ): Promise<void> {
    await this.options.emitEvent?.(sessionId, payload);
  }

  private buildSidecarAgentOptions(
    config: ManagedResolvedProviderConfig,
    durability: Durability,
  ): {
    signature: string;
    agentOptions: FxNodeAgentOptions;
  } {
    return buildLibfxAgentOptionsAndSignature({
      config,
      agentName: 'hi0-duplex-sidecar',
      durability,
      tools: [],
      fetchImpl: this.options.fetchImpl,
      resilientFetch: this.options.resilientFetch,
      getLatestConfig: () => this.latestConfig,
      oauthCoordinator: this.options.oauthCoordinator,
      onOAuthCredentialsRefreshed: async (providerId, refreshed) => {
        if (this.latestConfig?.providerId === providerId) {
          this.latestConfig = { ...this.latestConfig, oauth: refreshed };
        }
        await this.options.onOAuthCredentialsRefreshed?.(providerId, refreshed);
      },
      googleToolImages: this.googleToolImages,
      resolveGoogleRequestedModel: (effectiveDefaultModel) => {
        const fromCtx = this.googleWireModelStorage.getStore();
        if (fromCtx) return fromCtx;
        if (this.activeGoogleWireModels.size > 0) {
          let latest = '';
          let latestTs = -1;
          for (const item of this.activeGoogleWireModels.values()) {
            if (item.startedAt >= latestTs) {
              latestTs = item.startedAt;
              latest = item.model;
            }
          }
          if (latest) return latest;
        }
        const rawCfg =
          this.latestConfig?.providerId === 'gemini' ? this.latestConfig.model : config.model;
        const discoveredModels =
          this.latestConfig?.providerId === 'gemini'
            ? this.latestConfig.discoveredModels
            : config.discoveredModels;
        return resolveEffectiveGoogleFallbackModel(
          rawCfg,
          effectiveDefaultModel,
          discoveredModels,
        );
      },
      signaturePrefix: 'sidecar::',
      includeToolKeyInSignature: false,
      customProviderNamePrefix: 'hi0_sidecar_',
    });
  }

  private closeAgentOnce(agent: FxAgent): Promise<void> {
    if (this.closedAgents.has(agent)) {
      return Promise.resolve();
    }
    this.closedAgents.add(agent);
    return agent.close().catch(() => {});
  }

  private clearIdleReclaimTimer(): void {
    if (this.idleReclaimTimer !== null) {
      clearTimeout(this.idleReclaimTimer);
      this.idleReclaimTimer = null;
    }
  }

  private scheduleIdleReclaim(): void {
    this.clearIdleReclaimTimer();
    if (this.closed || this.idleReclaimMs <= 0 || !this.activeGeneration) {
      return;
    }
    const targetAgent = this.activeGeneration.agent;
    if ((this.agentActiveQueryCounts.get(targetAgent) ?? 0) > 0) {
      return;
    }
    const remainingMs = Math.max(
      1,
      this.idleReclaimMs - (this.nowFn() - this.activeGeneration.lastUsedAt),
    );
    const timer = setTimeout(() => {
      this.idleReclaimTimer = null;
      if (this.closed) return;
      if (this.activeGeneration?.agent !== targetAgent) return;
      if ((this.agentActiveQueryCounts.get(targetAgent) ?? 0) > 0) return;
      if (this.nowFn() - this.activeGeneration.lastUsedAt >= this.idleReclaimMs) {
        this.retireAgent(targetAgent);
      } else {
        this.scheduleIdleReclaim();
      }
    }, remainingMs);
    timer.unref?.();
    this.idleReclaimTimer = timer;
  }

  private shouldRotateGeneration(gen: SidecarAgentGeneration, now: number): boolean {
    if (gen.sessionCount >= this.maxSessionsPerGeneration) {
      return true;
    }
    if (gen.estimatedBytes >= this.maxBytesPerGeneration) {
      return true;
    }
    if (
      this.idleReclaimMs > 0 &&
      (this.agentActiveQueryCounts.get(gen.agent) ?? 0) === 0 &&
      now - gen.lastUsedAt >= this.idleReclaimMs
    ) {
      return true;
    }
    return false;
  }

  private recordGenerationUsage(
    agent: FxAgent,
    sessionsDelta: number,
    bytesDelta: number,
  ): void {
    const gen = this.generationsByAgent.get(agent);
    if (!gen) return;
    if (sessionsDelta > 0) {
      gen.sessionCount += sessionsDelta;
    }
    if (bytesDelta > 0) {
      gen.estimatedBytes += bytesDelta;
    }
    gen.lastUsedAt = this.nowFn();
  }

  private retireAgent(agent: FxAgent): void {
    if (this.activeGeneration?.agent === agent) {
      this.activeGeneration = null;
      this.clearIdleReclaimTimer();
    }
    const activeCount = this.agentActiveQueryCounts.get(agent) ?? 0;
    if (activeCount <= 0) {
      this.agentActiveQueryCounts.delete(agent);
      this.retiringAgents.delete(agent);
      this.generationsByAgent.delete(agent);
      void this.closeAgentOnce(agent);
    } else {
      this.retiringAgents.add(agent);
    }
  }

  private acquireAgent(agent: FxAgent): void {
    this.agentActiveQueryCounts.set(agent, (this.agentActiveQueryCounts.get(agent) ?? 0) + 1);
  }

  private releaseAgent(agent: FxAgent): void {
    const next = (this.agentActiveQueryCounts.get(agent) ?? 1) - 1;
    if (next > 0) {
      this.agentActiveQueryCounts.set(agent, next);
      return;
    }
    this.agentActiveQueryCounts.delete(agent);
    if (this.retiringAgents.delete(agent)) {
      this.generationsByAgent.delete(agent);
      void this.closeAgentOnce(agent);
      return;
    }
    if (this.closed) {
      this.generationsByAgent.delete(agent);
      return;
    }
    if (this.activeGeneration?.agent === agent) {
      const now = this.nowFn();
      this.activeGeneration.lastUsedAt = now;
      if (this.shouldRotateGeneration(this.activeGeneration, now)) {
        this.retireAgent(agent);
      } else {
        this.scheduleIdleReclaim();
      }
    }
  }

  private async runWithAgentLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const prev = this.agentLock;
    this.agentLock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async captureStageFrameBounded(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<ManagedStageFrame | null> {
    const capturer = this.options.captureStageFrame;
    if (!capturer || signal.aborted) {
      return null;
    }

    let rawCapture: Promise<ManagedStageFrame | null> | ManagedStageFrame | null;
    try {
      rawCapture = capturer(sessionId);
    } catch {
      return null;
    }

    const capturePromise = Promise.resolve(rawCapture)
      .then((frame) => frame ?? null)
      .catch(() => null);

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => resolve(null), this.stageFrameCaptureTimeoutMs);
        timer.unref?.();
      });
      return await Promise.race([capturePromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async ensureSidecarAgent(config: ManagedResolvedProviderConfig): Promise<FxAgent> {
    return this.runWithAgentLock(() => {
      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (
        this.options.oauthCoordinator &&
        (config.providerId === 'codex' || config.providerId === 'grok')
      ) {
        const preferred = this.options.oauthCoordinator.getPreferredCredentials(
          config.providerId,
          config.oauth,
        );
        this.latestConfig = preferred ? { ...config, oauth: preferred } : config;
      } else {
        this.latestConfig = config;
      }
      this.clearIdleReclaimTimer();

      const { signature, agentOptions } = this.buildSidecarAgentOptions(config, memory());
      const now = this.nowFn();
      if (
        this.activeGeneration &&
        this.activeGeneration.signature === signature &&
        !this.shouldRotateGeneration(this.activeGeneration, now)
      ) {
        this.activeGeneration.lastUsedAt = now;
        this.acquireAgent(this.activeGeneration.agent);
        return this.activeGeneration.agent;
      }

      const retiring = this.activeGeneration;
      const nextAgent = this.createAgentFn(agentOptions);
      const nextGeneration: SidecarAgentGeneration = {
        agent: nextAgent,
        signature,
        createdAt: now,
        lastUsedAt: now,
        sessionCount: 0,
        estimatedBytes: 0,
      };
      this.activeGeneration = nextGeneration;
      this.generationsByAgent.set(nextAgent, nextGeneration);
      if (retiring) {
        this.retireAgent(retiring.agent);
      }
      this.acquireAgent(nextAgent);
      return nextAgent;
    });
  }

  /**
   * Executes a forked, read-only, tool-free sidecar Q&A against the session's live execution
   * snapshot without aborting, blocking, or mutating any active primary `fxSession` turn.
   */
  async askWhileRunning(input: ManagedSidecarAskInput): Promise<ManagedSidecarAskResult> {
    if (this.closed) {
      throw new Error('ManagedDuplexSidecar is closed.');
    }
    const question = input.question.trim();
    if (!question) {
      throw new Error('Sidecar question must not be empty.');
    }

    const startedAt = Date.now();
    const queryId = input.queryId?.trim() || `ask_${randomUUID().replace(/-/g, '')}`;
    const invocationKey = this.nextInvocationKey('ask');
    const abortController = new AbortController();
    const onParentAbort = () => abortController.abort();
    if (input.signal) {
      if (input.signal.aborted) {
        abortController.abort();
      } else {
        input.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    this.activeQueries.set(invocationKey, abortController);

    let emittedStarted = false;
    let emittedCompleted = false;
    let emittedFailed = false;
    let acquiredAgent: FxAgent | null = null;
    try {
      const includeStageFrame = input.includeStageFrame !== false;
      const snapshot = await this.options.buildSnapshot(input.sessionId, {
        includeStageFrame: false,
      });

      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (abortController.signal.aborted) {
        throw new Error('Sidecar query cancelled.');
      }

      const activeTurnId = snapshot.activeTurn?.turnId;
      emittedStarted = true;
      await this.emit(input.sessionId, {
        type: 'sidecar.started',
        queryId,
        question,
        ...(activeTurnId ? { activeTurnId } : {}),
      });

      const config = await this.options.resolveProviderConfig(input.sessionId);
      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (abortController.signal.aborted) {
        throw new Error('Sidecar query cancelled.');
      }
      const preset = getManagedProviderPreset(config.providerId);
      const rawBaseUrl = (config.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
      const isNativeGoogle =
        config.providerId === 'gemini' && isNativeGoogleGeminiUrl(rawBaseUrl);
      const activeModel = isNativeGoogle
        ? isGoogleIntelligentRoutingEnabled(config, isNativeGoogle)
          ? GOOGLE_ROUTED_FAST_MODEL
          : resolveEffectiveGoogleFallbackModel(
              config.model,
              GOOGLE_ROUTED_FAST_MODEL,
              config.discoveredModels,
            )
        : config.model.trim() || preset.defaultModel;
      const effectiveProtocol = config.protocol ?? preset.protocol;
      const modelCaps = inferModelCapabilities(activeModel, config.providerId, effectiveProtocol);
      const supportsVision = modelCaps.vision !== false;

      const shouldCaptureStageFrame =
        supportsVision &&
        includeStageFrame &&
        !snapshot.stageFrame &&
        Boolean(this.options.captureStageFrame);

      const [sidecarAgent, capturedStageFrame] = await Promise.all([
        this.ensureSidecarAgent(config),
        shouldCaptureStageFrame
          ? this.captureStageFrameBounded(input.sessionId, abortController.signal)
          : Promise.resolve<ManagedStageFrame | null>(null),
      ]);
      acquiredAgent = sidecarAgent;
      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (abortController.signal.aborted) {
        throw new Error('Sidecar query cancelled.');
      }

      const stageFrame =
        supportsVision && includeStageFrame
          ? (snapshot.stageFrame ?? capturedStageFrame ?? null)
          : null;
      const hydratedSnapshot: ManagedLiveExecutionSnapshot = stageFrame
        ? { ...snapshot, stageFrame }
        : snapshot.stageFrame
          ? { ...snapshot, stageFrame: null }
          : snapshot;
      const snapshotBlock = formatLiveExecutionSnapshot(hydratedSnapshot);

      let candidateImages: ManagedInputImage[] = [];
      if (supportsVision) {
        if (stageFrame?.data) {
          candidateImages.push({
            mimeType: stageFrame.mimeType || 'image/jpeg',
            data: stageFrame.data,
            sourceRef: 'live-stage-frame',
          });
        }
        if (input.images && input.images.length > 0) {
          candidateImages.push(...input.images);
        }
      }

      const capKey = this.capabilityKey(config.providerId, activeModel);
      const baseModelId = isNativeGoogle ? resolveLibfxGoogleModelId(activeModel) : activeModel;
      let useLowEffort = !this.unsupportedLowEffort.has(capKey);

      let answer = '';
      let lastError: string | null = null;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        answer = '';
        let emittedDelta = false;
        const ephemeralSessionId = await sidecarAgent.newSessionId();
        const modelOpts: FxModelOptions = useLowEffort
          ? { id: baseModelId, effort: 'low' }
          : { id: baseModelId };

        try {
          if (isNativeGoogle) {
            this.activeGoogleWireModels.set(invocationKey, {
              model: activeModel,
              startedAt: Date.now(),
            });
          }
          const promptPayload = buildSidecarPromptInput(snapshotBlock, question, candidateImages);
          this.recordGenerationUsage(
            sidecarAgent,
            1,
            estimatePromptPayloadBytes(promptPayload),
          );
          const result = await this.googleWireModelStorage.run(activeModel, async () => {
            const fxSession = sidecarAgent.session(ephemeralSessionId, {
              model: modelOpts,
              instructions: SIDECAR_SYSTEM_INSTRUCTIONS,
              context: { hi0SessionId: input.sessionId, sidecarQueryId: queryId },
            });
            const turn = fxSession.prompt(promptPayload, {
              messageId: `smsg_${randomUUID().replace(/-/g, '')}`,
              signal: abortController.signal,
            });

            for await (const ev of turn) {
              if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
                emittedDelta = true;
                answer += ev.delta;
                await this.emit(input.sessionId, {
                  type: 'sidecar.delta',
                  queryId,
                  delta: ev.delta,
                });
              }
            }

            return await turn.result;
          });
          if (answer.length > 0) {
            this.recordGenerationUsage(sidecarAgent, 0, estimateTextBytes(answer));
          }
          if (abortController.signal.aborted || result.stopReason === 'cancelled') {
            lastError = 'Sidecar query cancelled.';
            break;
          }
          if (result.stopReason === 'error') {
            const errCode = result.error?.code;
            const errMsg = result.error?.message || 'Sidecar query failed.';
            if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
              this.unsupportedLowEffort.add(capKey);
              useLowEffort = false;
              continue;
            }
            if (
              !emittedDelta &&
              candidateImages.length > 0 &&
              /image prompts are unavailable|does not support image|vision/i.test(errMsg)
            ) {
              candidateImages = [];
              continue;
            }
            lastError = errMsg;
            break;
          }
          if (
            result.stopReason !== 'end_turn' &&
            result.stopReason !== 'max_output_tokens' &&
            result.stopReason !== 'max_model_turns'
          ) {
            lastError =
              result.error?.message || `Sidecar query stopped with reason: ${result.stopReason}`;
            break;
          }

          lastError = null;
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            lastError = err instanceof Error ? err.message : 'Sidecar query cancelled.';
            break;
          }
          const errCode =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
            this.unsupportedLowEffort.add(capKey);
            useLowEffort = false;
            continue;
          }
          if (
            !emittedDelta &&
            candidateImages.length > 0 &&
            /image prompts are unavailable|does not support image|vision/i.test(errMsg)
          ) {
            candidateImages = [];
            continue;
          }
          lastError = errMsg;
          break;
        }
      }

      if (lastError !== null) {
        emittedFailed = true;
        await this.emit(input.sessionId, {
          type: 'sidecar.failed',
          queryId,
          error: lastError,
        });
        throw new Error(lastError);
      }

      const durationMs = Math.max(1, Date.now() - startedAt);
      const outcome: ManagedSidecarAskResult = {
        ok: true,
        queryId,
        sessionId: input.sessionId,
        question,
        answer,
        durationMs,
        ...(activeTurnId ? { activeTurnId } : {}),
      };

      emittedCompleted = true;
      await this.emit(input.sessionId, {
        type: 'sidecar.completed',
        queryId,
        question,
        answer,
        durationMs,
      });
      await this.options.onCompleted?.(outcome);
      return outcome;
    } catch (err) {
      if (emittedStarted && !emittedFailed && !emittedCompleted) {
        emittedFailed = true;
        const errMsg = err instanceof Error ? err.message : String(err);
        await this.emit(input.sessionId, {
          type: 'sidecar.failed',
          queryId,
          error: errMsg,
        }).catch(() => {});
      }
      throw err;
    } finally {
      if (acquiredAgent) {
        this.releaseAgent(acquiredAgent);
      }
      this.activeGoogleWireModels.delete(invocationKey);
      this.activeQueries.delete(invocationKey);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  /**
   * Dual-Engine Strong-Model Intelligent UI (`hi0-ui`) Synthesizer:
   * Streams a rich declarative `Hi0UiDocument` JSON tree from the user's configured frontier model
   * grounded on live stage webpage summaries without blocking voice audio or mutating any active worker turn.
   */
  async synthesizeIntelligentUi(
    input: ManagedSidecarUiSynthesisInput,
  ): Promise<ManagedSidecarUiSynthesisResult> {
    if (this.closed) {
      throw new Error('ManagedDuplexSidecar is closed.');
    }
    const goal = input.goal.trim();
    if (!goal) {
      throw new Error('Intelligent UI synthesis goal must not be empty.');
    }

    const startedAt = Date.now();
    const outputId = input.outputId?.trim() || `iui_${randomUUID().slice(0, 8)}`;
    const invocationKey = this.nextInvocationKey('ui');
    const abortController = new AbortController();
    const onParentAbort = () => abortController.abort();
    if (input.signal) {
      if (input.signal.aborted) {
        abortController.abort();
      } else {
        input.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    this.activeQueries.set(invocationKey, abortController);
    let acquiredAgent: FxAgent | null = null;

    try {
      const config =
        input.providerConfigOverride ??
        (await this.options.resolveProviderConfig(input.sessionId));
      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (abortController.signal.aborted) {
        throw new Error('Intelligent UI synthesis cancelled.');
      }
      const preset = getManagedProviderPreset(config.providerId);
      const rawBaseUrl = (config.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
      const isNativeGoogle =
        config.providerId === 'gemini' && isNativeGoogleGeminiUrl(rawBaseUrl);
      const activeModel = isNativeGoogle
        ? isGoogleIntelligentRoutingEnabled(config, isNativeGoogle)
          ? GOOGLE_ROUTED_FRONTIER_MODEL
          : resolveEffectiveGoogleFallbackModel(
              config.model,
              GOOGLE_ROUTED_FRONTIER_MODEL,
              config.discoveredModels,
            )
        : config.model.trim() || preset.defaultModel;

      const sidecarAgent = await this.ensureSidecarAgent(config);
      acquiredAgent = sidecarAgent;
      if (this.closed) {
        throw new Error('ManagedDuplexSidecar is closed.');
      }
      if (abortController.signal.aborted) {
        throw new Error('Intelligent UI synthesis cancelled.');
      }
      const synthesisMode = inferIntelligentUiSynthesisMode(input);
      if (synthesisMode === 'app') {
        warmSmokeTestWorkerPool();
      }
      const synthesisInstructions =
        synthesisMode === 'app'
          ? composeInteractiveHtmlAppInstructions(input.theme ?? 'dark')
          : composeIntelligentUiSynthesisInstructions();
      const promptPayload =
        synthesisMode === 'app'
          ? buildInteractiveHtmlAppPrompt(input)
          : buildIntelligentUiSynthesisPrompt(input);

      const capKey = this.capabilityKey(config.providerId, activeModel);
      const baseModelId = isNativeGoogle ? resolveLibfxGoogleModelId(activeModel) : activeModel;
      let useLowEffort = !this.unsupportedLowEffort.has(capKey);

      let rawText = '';
      let lastError: string | null = null;
      const progressThrottleMs =
        typeof input.progressThrottleMs === 'number' && Number.isFinite(input.progressThrottleMs)
          ? Math.max(0, input.progressThrottleMs)
          : 250;
      let lastProgressAt = 0;
      let lastProgressPhase: UiSynthesisPhase | null = null;
      let lastProgressMilestone: UiSynthesisMilestone | undefined;

      const emitProgress = async (
        phase: UiSynthesisPhase,
        opts?: {
          milestone?: UiSynthesisMilestone;
          charsReceived?: number;
          attempt?: number;
          force?: boolean;
        },
      ): Promise<void> => {
        if (!input.onProgress || abortController.signal.aborted) return;
        const now = Date.now();
        const phaseChanged = phase !== lastProgressPhase;
        const milestoneChanged = opts?.milestone !== undefined && opts.milestone !== lastProgressMilestone;
        if (
          !opts?.force &&
          !phaseChanged &&
          !milestoneChanged &&
          now - lastProgressAt < progressThrottleMs
        ) {
          return;
        }
        lastProgressAt = now;
        lastProgressPhase = phase;
        lastProgressMilestone = opts?.milestone;
        try {
          await input.onProgress({
            phase,
            ...(opts?.milestone ? { milestone: opts.milestone } : {}),
            ...(typeof opts?.charsReceived === 'number'
              ? { charsReceived: opts.charsReceived }
              : {}),
            ...(typeof opts?.attempt === 'number' ? { attempt: opts.attempt } : {}),
            elapsedMs: Math.max(0, now - startedAt),
          });
        } catch {
          // Non-fatal progress callback safeguard
        }
      };

      for (let attempt = 0; attempt < 2; attempt += 1) {
        rawText = '';
        let emittedDelta = false;
        const ephemeralSessionId = await sidecarAgent.newSessionId();
        const modelOpts: FxModelOptions = useLowEffort
          ? { id: baseModelId, effort: 'low' }
          : { id: baseModelId };

        try {
          if (isNativeGoogle) {
            this.activeGoogleWireModels.set(invocationKey, {
              model: activeModel,
              startedAt: Date.now(),
            });
          }
          this.recordGenerationUsage(
            sidecarAgent,
            1,
            estimatePromptPayloadBytes(promptPayload),
          );
          const result = await this.googleWireModelStorage.run(activeModel, async () => {
            const fxSession = sidecarAgent.session(ephemeralSessionId, {
              model: modelOpts,
              instructions: synthesisInstructions,
              context: { hi0SessionId: input.sessionId, uiSynthesisId: outputId },
            });
            const turn = fxSession.prompt(promptPayload, {
              messageId: `uimsg_${randomUUID().replace(/-/g, '')}`,
              signal: abortController.signal,
            });

            for await (const ev of turn) {
              if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
                emittedDelta = true;
                rawText += ev.delta;
                if (synthesisMode === 'app') {
                  await emitProgress('generating', {
                    milestone: detectInteractiveHtmlMilestone(rawText),
                    charsReceived: rawText.length,
                    attempt: 1,
                  });
                }
                await input.onDelta?.(ev.delta, rawText);
              }
            }

            return await turn.result;
          });
          if (rawText.length > 0) {
            this.recordGenerationUsage(sidecarAgent, 0, estimateTextBytes(rawText));
          }
          if (abortController.signal.aborted || result.stopReason === 'cancelled') {
            lastError = 'Intelligent UI synthesis cancelled.';
            break;
          }
          if (result.stopReason === 'error') {
            const errCode = result.error?.code;
            const errMsg = result.error?.message || 'Intelligent UI synthesis failed.';
            if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
              this.unsupportedLowEffort.add(capKey);
              useLowEffort = false;
              continue;
            }
            lastError = errMsg;
            break;
          }
          if (
            result.stopReason !== 'end_turn' &&
            result.stopReason !== 'max_output_tokens' &&
            result.stopReason !== 'max_model_turns'
          ) {
            lastError =
              result.error?.message ||
              `Intelligent UI synthesis stopped with reason: ${result.stopReason}`;
            break;
          }

          lastError = null;
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            lastError = err instanceof Error ? err.message : 'Intelligent UI synthesis cancelled.';
            break;
          }
          const errCode =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
            this.unsupportedLowEffort.add(capKey);
            useLowEffort = false;
            continue;
          }
          lastError = errMsg;
          break;
        }
      }

      if (lastError !== null) {
        throw new Error(lastError);
      }

      // Startup boot smoke test + 1-shot targeted self-repair for synthesized HTML5 apps:
      // catches syntax errors and synchronous first-render crashes (e.g. calling resize()/draw()
      // before state initialization) before delivering the HTML to the user.
      let safeHtml: string | undefined;
      if (synthesisMode === 'app' && !abortController.signal.aborted) {
        const candidateHtml = sanitizeInteractiveHtmlApp(rawText, input.theme ?? 'dark');
        await emitProgress('validating', {
          charsReceived: rawText.length,
          attempt: 1,
          force: true,
        });
        const smoke = candidateHtml
          ? await smokeTestInteractiveHtmlApp(candidateHtml, { signal: abortController.signal })
          : { ok: false, error: 'Empty HTML output.' };
        if (smoke.ok) {
          safeHtml = candidateHtml;
        } else if (smoke.error && !abortController.signal.aborted) {
          let repairPassed = false;
          try {
            await emitProgress('repairing', {
              milestone: 'markup',
              charsReceived: 0,
              attempt: 2,
              force: true,
            });
            const repairSessionId = await sidecarAgent.newSessionId();
            const repairModelOpts: FxModelOptions = useLowEffort
              ? { id: baseModelId, effort: 'low' }
              : { id: baseModelId };
            const repairPrompt = buildInteractiveHtmlAppRepairPrompt(
              candidateHtml || rawText,
              smoke.error,
            );
            this.recordGenerationUsage(
              sidecarAgent,
              1,
              estimatePromptPayloadBytes(repairPrompt),
            );
            let repairedRawText = '';
            const repairResult = await this.googleWireModelStorage.run(activeModel, async () => {
              const repairSession = sidecarAgent.session(repairSessionId, {
                model: repairModelOpts,
                instructions: synthesisInstructions,
                context: {
                  hi0SessionId: input.sessionId,
                  uiSynthesisId: `${outputId}_repair`,
                },
              });
              const repairTurn = repairSession.prompt(repairPrompt, {
                messageId: `uirepair_${randomUUID().replace(/-/g, '')}`,
                signal: abortController.signal,
              });
              for await (const ev of repairTurn) {
                if (
                  ev.type === 'text_delta' &&
                  typeof ev.delta === 'string' &&
                  ev.delta.length > 0
                ) {
                  repairedRawText += ev.delta;
                  await emitProgress('repairing', {
                    milestone: detectInteractiveHtmlMilestone(repairedRawText),
                    charsReceived: repairedRawText.length,
                    attempt: 2,
                  });
                }
              }
              return await repairTurn.result;
            });
            if (repairedRawText.length > 0) {
              this.recordGenerationUsage(sidecarAgent, 0, estimateTextBytes(repairedRawText));
            }
            if (
              !abortController.signal.aborted &&
              (repairResult.stopReason === 'end_turn' ||
                repairResult.stopReason === 'max_output_tokens' ||
                repairResult.stopReason === 'max_model_turns') &&
              repairedRawText.trim()
            ) {
              const repairedSanitized = sanitizeInteractiveHtmlApp(
                repairedRawText,
                input.theme ?? 'dark',
              );
              await emitProgress('revalidating', {
                charsReceived: repairedRawText.length,
                attempt: 2,
                force: true,
              });
              if (
                repairedSanitized &&
                !abortController.signal.aborted &&
                (
                  await smokeTestInteractiveHtmlApp(repairedSanitized, {
                    signal: abortController.signal,
                  })
                ).ok
              ) {
                rawText = repairedRawText;
                safeHtml = repairedSanitized;
                repairPassed = true;
              }
            }
          } catch {
            // Keep safeHtml empty if repair attempt fails or aborts when candidate had unvalidated scripts
          }
          if (!repairPassed) {
            // Allow script-free sanitized HTML/SVG documents (e.g. static diagrams),
            // but never deliver unvalidated inline <script> blocks that failed smoke testing.
            safeHtml = candidateHtml && !/<script\b/i.test(candidateHtml) ? candidateHtml : '';
          }
        } else {
          safeHtml = '';
        }
      }

      if (abortController.signal.aborted) {
        throw new Error('Intelligent UI synthesis cancelled.');
      }

      return {
        ok: true,
        outputId,
        sessionId: input.sessionId,
        mode: synthesisMode,
        rawText,
        ...(synthesisMode === 'app' ? { safeHtml: safeHtml ?? '' } : {}),
        durationMs: Math.max(1, Date.now() - startedAt),
        model: activeModel,
      };
    } finally {
      if (acquiredAgent) {
        this.releaseAgent(acquiredAgent);
      }
      this.activeGoogleWireModels.delete(invocationKey);
      this.activeQueries.delete(invocationKey);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  /**
   * Embedded Artifact `sample` capability: streams a tool-free completion using the user's
   * configured model provider without disturbing active worker sessions or exposing tools.
   */
  async sampleText(input: ManagedSidecarSampleInput): Promise<ManagedSidecarSampleResult> {
    const promptText =
      typeof input.input === 'string'
        ? input.input.trim()
        : JSON.stringify(input.input ?? '');
    if (!promptText) {
      throw new Error('Sample prompt input must not be empty.');
    }

    const queryId = `asmp_${randomUUID().slice(0, 8)}`;
    const abortController = new AbortController();
    const onParentAbort = () => abortController.abort();
    if (input.signal) {
      if (input.signal.aborted) {
        abortController.abort();
      } else {
        input.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    this.activeQueries.set(queryId, abortController);
    let acquiredAgent: FxAgent | null = null;

    try {
      const config =
        input.providerConfigOverride ??
        (await this.options.resolveProviderConfig(input.sessionId));
      const preset = getManagedProviderPreset(config.providerId);
      const rawBaseUrl = (config.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
      const isNativeGoogle =
        config.providerId === 'gemini' && isNativeGoogleGeminiUrl(rawBaseUrl);
      const preferredGoogleModel =
        input.modelTier === 'quick' ? GOOGLE_ROUTED_FAST_MODEL : GOOGLE_ROUTED_FRONTIER_MODEL;
      const activeModel = isNativeGoogle
        ? isGoogleIntelligentRoutingEnabled(config, isNativeGoogle)
          ? preferredGoogleModel
          : resolveEffectiveGoogleFallbackModel(config.model, preferredGoogleModel)
        : config.model.trim() || preset.defaultModel;

      const sidecarAgent = await this.ensureSidecarAgent(config);
      acquiredAgent = sidecarAgent;

      const baseSystem =
        input.system?.trim() ||
        'You are a concise, accurate assistant serving an embedded interactive Artifact micro-app.';
      const instructions = input.json
        ? `${baseSystem}\nRespond with strict, valid JSON only — no markdown fences, no commentary.`
        : baseSystem;

      const capKey = this.capabilityKey(config.providerId, activeModel);
      const baseModelId = isNativeGoogle ? resolveLibfxGoogleModelId(activeModel) : activeModel;
      let useLowEffort = input.modelTier !== 'complex' && !this.unsupportedLowEffort.has(capKey);

      let text = '';
      let truncated = false;
      let lastError: string | null = null;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        text = '';
        truncated = false;
        let emittedDelta = false;
        const ephemeralSessionId = await sidecarAgent.newSessionId();
        const modelOpts: FxModelOptions = useLowEffort
          ? { id: baseModelId, effort: 'low' }
          : { id: baseModelId };

        try {
          if (isNativeGoogle) {
            this.activeGoogleWireModels.set(queryId, {
              model: activeModel,
              startedAt: Date.now(),
            });
          }
          const result = await this.googleWireModelStorage.run(activeModel, async () => {
            const fxSession = sidecarAgent.session(ephemeralSessionId, {
              model: modelOpts,
              instructions,
              context: { artifactSampleId: queryId },
            });
            const turn = fxSession.prompt(promptText, {
              messageId: `asmp_${randomUUID().replace(/-/g, '')}`,
              signal: abortController.signal,
            });
            for await (const ev of turn) {
              if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
                emittedDelta = true;
                text += ev.delta;
                await input.onDelta?.(ev.delta, text);
              }
            }
            return await turn.result;
          });

          if (abortController.signal.aborted || result.stopReason === 'cancelled') {
            lastError = 'Sample request cancelled.';
            break;
          }
          if (result.stopReason === 'error') {
            const errCode = result.error?.code;
            const errMsg = result.error?.message || 'Sample request failed.';
            if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
              this.unsupportedLowEffort.add(capKey);
              useLowEffort = false;
              continue;
            }
            lastError = errMsg;
            break;
          }
          truncated = result.stopReason === 'max_output_tokens';
          lastError = null;
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            lastError = err instanceof Error ? err.message : 'Sample request cancelled.';
            break;
          }
          const errCode =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          const errMsg = err instanceof Error ? err.message : String(err);
          if (!emittedDelta && useLowEffort && isUnsupportedModelCapabilityCode(errCode)) {
            this.unsupportedLowEffort.add(capKey);
            useLowEffort = false;
            continue;
          }
          lastError = errMsg;
          break;
        }
      }

      if (lastError !== null) {
        throw new Error(lastError);
      }

      return { text, ...(truncated ? { truncated: true } : {}), model: activeModel };
    } finally {
      if (acquiredAgent) {
        this.releaseAgent(acquiredAgent);
      }
      this.activeGoogleWireModels.delete(queryId);
      this.activeQueries.delete(queryId);
      if (input.signal) {
        input.signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearIdleReclaimTimer();
    this.unsubscribeOAuth?.();
    disposeSmokeTestWorkerPool();
    for (const ctrl of this.activeQueries.values()) {
      ctrl.abort();
    }
    this.activeQueries.clear();
    this.activeGoogleWireModels.clear();

    await this.runWithAgentLock(async () => {
      if (this.audioTransport) {
        await this.audioTransport.detach().catch(() => {});
        this.audioTransport = null;
      }
      const agentsToClose = new Set<FxAgent>();
      if (this.activeGeneration) {
        agentsToClose.add(this.activeGeneration.agent);
        this.activeGeneration = null;
      }
      for (const agent of this.retiringAgents) {
        agentsToClose.add(agent);
      }
      for (const agent of this.generationsByAgent.keys()) {
        agentsToClose.add(agent);
      }
      this.retiringAgents.clear();
      this.generationsByAgent.clear();
      this.agentActiveQueryCounts.clear();
      if (agentsToClose.size > 0) {
        await Promise.all(Array.from(agentsToClose, (agent) => this.closeAgentOnce(agent)));
      }
    });
  }
}
