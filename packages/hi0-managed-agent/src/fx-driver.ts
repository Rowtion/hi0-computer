import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  createFxAgent,
  memory,
  type Durability,
  type FxAgent,
  type FxAgentHostTool,
  type FxFetch,
  type FxModelOptions,
  type FxNodeAgentOptions,
  type FxSession,
  type FxSessionPromptInput,
  type FxToolContext,
} from 'libfx/node';
import {
  AdaptiveEffortPolicy,
  isUnsupportedModelCapabilityCode,
} from './adaptive-effort.js';
import {
  GeminiDecisionRouter,
  GOOGLE_ROUTED_DEEP_MODEL,
  GOOGLE_ROUTED_FAST_MODEL,
  isGoogleIntelligentRoutingEnabled,
  resolveEffectiveGoogleFallbackModel,
  type GeminiRoutingDecision,
} from './gemini-decision-router.js';
import {
  GoogleToolImageRegistry,
  resolveLibfxGoogleModelId,
  type CapturedGoogleProviderError,
} from './google-interactions-fetch.js';
import { buildLibfxAgentOptionsAndSignature } from './libfx-provider-builder.js';
import type { ManagedOAuthRefreshCoordinator } from './oauth.js';
import { estimateUsageCostUsd } from './pricing.js';
import type { ResilientFetchOptions } from './resilient-fetch.js';
import {
  composeManagedAgentInstructions,
  resolveActiveManagedPromptOverlay,
} from './prompts.js';
import {
  normalizePromptImageBlocks,
  type NormalizedPromptImageBlock,
} from './prompt-images.js';
import {
  getManagedProviderPreset,
  isNativeGoogleGeminiUrl,
} from './providers.js';
import { redactSecretText } from './secret-redaction.js';
import type { PersonalAgentKernel } from './personal-agent-kernel.js';
import type { SqliteDurableWorld } from './sqlite-world.js';
import type {
  ManagedDriverEvent,
  ManagedInputImage,
  ManagedInputMode,
  ManagedOAuthCredentials,
  ManagedProviderId,
  ManagedQuestionAnswerPayload,
  ManagedQuestionAnswerValue,
  ManagedQuestionItem,
  ManagedQuestionOption,
  ManagedQuestionRequest,
  ManagedResolvedProviderConfig,
  ManagedSessionBudget,
  ManagedSessionEventPayload,
  ManagedTurnHeartbeatPhase,
  ManagedTurnUsage,
} from './types.js';

export interface ManagedSessionBudgetSnapshot {
  maxSteps?: number | null;
  maxSpendUsd?: number | null;
  currentSteps?: number;
  currentSpendUsd?: number | null;
}

export const ASK_USER_QUESTIONS_TOOL_NAME = 'ask_user_questions';
export const DEFAULT_TURN_HEARTBEAT_INTERVAL_MS = 2_500;
const DEFAULT_USER_QUESTION_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_BUDGET_PROMPT_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_TIER_ESCALATION_INITIAL_BACKOFF_MS = 500;
const DEFAULT_TIER_ESCALATION_MAX_BACKOFF_MS = 4_000;

export interface ManagedLiveToolActivitySnapshot {
  phaseTitle?: string;
  stdoutBytes?: number;
  outputTail?: string;
  recentFiles?: ReadonlyArray<{ path: string; preview: string }>;
}

export interface ManagedActiveToolTelemetry {
  callId: string;
  toolName: string;
  inputPreview?: string;
  startedAt: number;
  elapsedMs: number;
}

export interface ManagedCompletedToolTelemetry {
  callId: string;
  toolName: string;
  isError: boolean;
  durationMs: number;
  outputPreview?: string;
}

export interface ManagedActiveTurnTelemetry {
  sessionId: string;
  turnId: string;
  messageId: string;
  promptText: string;
  startedAt: number;
  elapsedMs: number;
  phase: ManagedTurnHeartbeatPhase;
  accumulatedThought: string;
  accumulatedText: string;
  activeTool?: ManagedActiveToolTelemetry;
  completedTools: readonly ManagedCompletedToolTelemetry[];
  liveToolActivity?: ManagedLiveToolActivitySnapshot | null;
}

export interface SubmitManagedInputOptions {
  mode?: ManagedInputMode;
  images?: readonly ManagedInputImage[];
  messageId?: string;
  background?: boolean;
}

export interface ManagedTurnCompletion {
  sessionId: string;
  turnId: string;
  messageId: string;
  text: string;
  thought: string;
  stopReason: string;
  usage?: ManagedTurnUsage;
  error?: string;
  errorCode?: string;
}

export interface SubmitManagedInputResult {
  accepted: true;
  action: 'started' | 'steered' | 'queued_followup';
  sessionId: string;
  turnId?: string;
  messageId: string;
  completion: Promise<ManagedTurnCompletion>;
}

interface QueuedFollowupEntry {
  text: string;
  images?: readonly ManagedInputImage[];
  messageId: string;
  mode: 'followup' | 'prompt';
  background?: boolean;
  resolve: (result: ManagedTurnCompletion) => void;
  reject: (error: unknown) => void;
}

interface LiveTurnMutableState {
  promptText: string;
  startedAt: number;
  lastStreamActivityAt: number;
  hadTextSinceBoundary: boolean;
  accumulatedText: string;
  accumulatedThought: string;
  activeTools: Map<
    string,
    { callId: string; toolName: string; inputPreview?: string; startedAt: number }
  >;
  completedTools: ManagedCompletedToolTelemetry[];
  executedToolSteps: number;
  inTurnSpendUsd: number;
}

interface ActiveSessionRun {
  sessionId: string;
  fxSessionId: string;
  turnId: string;
  messageId: string;
  fxSession: FxSession;
  abortController: AbortController;
  cancelled: boolean;
  completion: Promise<ManagedTurnCompletion>;
  liveState: LiveTurnMutableState;
}

type PendingQuestionKind = 'user_question' | 'budget_cap';

type PromptWaitOutcome =
  | {
      status: 'resolved';
      action: 'answered' | 'declined';
      answers: Record<string, ManagedQuestionAnswerValue>;
    }
  | { status: 'aborted' }
  | { status: 'timed_out' }
  | { status: 'emit_error'; error: unknown; emittedWaitingStatus: boolean };

interface PendingQuestionState {
  kind: PendingQuestionKind;
  request: ManagedQuestionRequest;
  sessionId: string;
  turnId: string;
  resolve: (payload: {
    action: 'answered' | 'declined';
    answers: Record<string, ManagedQuestionAnswerValue>;
  }) => void;
}

export interface ManagedFxDriverOptions {
  /** Durable backend (`createSqliteDurability(...)` in production; defaults to in-memory `memory()`). */
  durability?: Durability;
  /** Optional SQLite world backing two-phase `CallerIntent` + `Unknown` crash-recovery anti-replay ledger. */
  sqliteWorld?: SqliteDurableWorld;
  /** Stable durable `libfx` agent name (defaults to `'hi0-managed'`). */
  agentName?: string;
  /** Dynamically resolves the active provider, model, base URL, effort policy, and credentials. */
  resolveProviderConfig: (
    sessionId?: string,
  ) => ManagedResolvedProviderConfig | Promise<ManagedResolvedProviderConfig>;
  /** Persists background OAuth token refreshes performed by `libfx` during turns. */
  onOAuthCredentialsRefreshed?: (
    providerId: 'codex' | 'grok',
    credentials: ManagedOAuthCredentials,
  ) => void | Promise<void>;
  /** Optional shared per-provider OAuth refresh coordinator. */
  oauthCoordinator?: ManagedOAuthRefreshCoordinator;
  /** Host tools (6 sandbox kernel primitives + 5 Hi0 Whole-Computer primitives). `ask_user_questions` is added automatically. */
  tools?:
    | readonly FxAgentHostTool[]
    | (() => readonly FxAgentHostTool[] | Promise<readonly FxAgentHostTool[]>);
  /** System prompt instructions or dynamic composer. */
  instructions?:
    | string
    | ((ctx: {
        sessionId: string;
        providerId: ManagedProviderId;
        model: string;
      }) => string | Promise<string>);
  /** Optional custom `fetch` (for tests or proxies); wrapped automatically with resilient timeouts/retries and `createAnthropicMessagesFetch` for Anthropic. */
  fetchImpl?: typeof fetch | FxFetch;
  /** Optional resilient fetch overrides (timeouts, retry limits, deterministic clock/sleep, diagnostics). */
  resilientFetch?: ResilientFetchOptions;
  /** Optional shared `AdaptiveEffortPolicy` instance. */
  effortPolicy?: AdaptiveEffortPolicy;
  /** Optional shared `GeminiDecisionRouter` instance for Official Google auto-routing. */
  decisionRouter?: GeminiDecisionRouter;
  /** Optional external event sink / sequence allocator (e.g. `SessionStore.appendEvent`). */
  emitEvent?: (
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ) => ManagedDriverEvent | void | Promise<ManagedDriverEvent | void>;
  /** Direct synchronous event observer. */
  onEvent?: (event: ManagedDriverEvent) => void;
  /** Optional persisted `sessionId -> fxSessionId` lookup (for `wrun_...` durable world IDs across restarts). */
  resolveFxSessionId?: (
    sessionId: string,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** Optional callback to persist newly minted `fxSessionId` (`wrun_...`) for a Hi0 `sessionId`. */
  saveFxSessionId?: (sessionId: string, fxSessionId: string) => void | Promise<void>;
  /**
   * Optional Hermes/OpenClaw-aligned context compaction & `fxSessionId` lineage rotation hook.
   * Invoked proactively before starting a turn (to rotate heavy/stale epochs) and reactively
   * once on `content_blocked` or `context_overflow` before surfacing an error.
   */
  maybePrepareCleanEpoch?: (
    sessionId: string,
    reason: 'proactive' | 'content_blocked' | 'context_overflow',
    ctx: {
      currentFxSessionId: string;
      currentMessageId: string;
      providerId: ManagedProviderId;
      model: string;
      mintNewFxSessionId: () => Promise<string>;
    },
  ) => Promise<{
    rotated: boolean;
    fxSessionId?: string;
    instructions?: string;
  } | null>;
  /**
   * Silent-gap progress heartbeat interval in ms during active turns (defaults to `2500` ms).
   * Whenever `>= heartbeatIntervalMs` elapses with zero `text_delta` / `reasoning_delta` /
   * `tool_start` / `tool_end`, `turn.heartbeat` is emitted. Set `0` to disable.
   */
  heartbeatIntervalMs?: number;
  /**
   * Optional live tool stdout / phase / workspace progress inspector used by both
   * `turn.heartbeat` and `ManagedDuplexSidecar` (`askWhileRunning`).
   */
  getLiveToolActivity?: (
    sessionId: string,
    activeToolName?: string,
    options?: { includeRecentFiles?: boolean },
  ) =>
    | ManagedLiveToolActivitySnapshot
    | null
    | undefined
    | Promise<ManagedLiveToolActivitySnapshot | null | undefined>;
  /** Optional lookup for per-session budget caps and cumulative step/spend totals. */
  getSessionBudgetState?: (
    sessionId: string,
  ) => ManagedSessionBudgetSnapshot | null | undefined;
  /** Optional callback invoked when the user approves raising or removing a budget cap mid-run. */
  onSessionBudgetUpdated?: (
    sessionId: string,
    budget: ManagedSessionBudget,
  ) => void | Promise<void>;
  /**
   * Maximum time in ms to wait for a user answer to `ask_user_questions` before timing out
   * and releasing session locks (defaults to 30 minutes). Set `0` to disable timeout.
   */
  questionTimeoutMs?: number;
  /**
   * Maximum time in ms to wait for a user response to a budget-cap prompt before timing out
   * and cancelling the turn cleanly (defaults to 30 minutes). Set `0` to disable timeout.
   */
  budgetPromptTimeoutMs?: number;
  /** Optional dynamic per-turn context overlay prepended to user input (keeps `system_instruction` static for KV cache hits). */
  getTurnContextOverlay?: (
    sessionId: string,
  ) => string | undefined | Promise<string | undefined>;
  /** Optional personal-agent runtime kernel (memory, SOP catalog, trust/replay/budget gates, postcondition verifier). */
  personalAgentKernel?: PersonalAgentKernel;
  /** Optional factory override for unit testing. */
  createAgent?: (options: FxNodeAgentOptions) => FxAgent;
}

const PREVIEW_CHAR_LIMIT = 500;
const WRUN_ID_PATTERN = /^wrun_[0-9A-Za-z]{10,64}$/;
const LIBFX_REFUSAL_NOTICE_PREFIX = 'The provider refused a request with ';
const LIBFX_REFUSAL_NOTICE_RE =
  /^The provider refused a request with \d+ new images?, so fx sent it again without (?:them|the image)\./i;
const LIBFX_HTTP_REFUSAL_TEXT_RE =
  /^\s*HTTP\s+[45]\d\d:\s*(?:Gemini|OpenAI|Anthropic|Grok|Provider)\b/i;

function isPotentialLibfxRefusalPrefix(buffer: string): boolean {
  if (!buffer) return false;
  if (LIBFX_REFUSAL_NOTICE_RE.test(buffer)) return true;
  if (buffer.length <= LIBFX_REFUSAL_NOTICE_PREFIX.length) {
    return LIBFX_REFUSAL_NOTICE_PREFIX.startsWith(buffer);
  }
  if (buffer.startsWith(LIBFX_REFUSAL_NOTICE_PREFIX) && buffer.length <= 120) {
    return true;
  }
  const trimmed = buffer.trimStart();
  if (trimmed.length > 0 && trimmed.length <= 48) {
    if ('HTTP '.startsWith(trimmed) || /^HTTP\s+[45]\d{0,2}:?\s*$/i.test(trimmed)) {
      return true;
    }
    if (LIBFX_HTTP_REFUSAL_TEXT_RE.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function isConfirmedLibfxRefusalText(buffer: string): boolean {
  return LIBFX_REFUSAL_NOTICE_RE.test(buffer) || LIBFX_HTTP_REFUSAL_TEXT_RE.test(buffer);
}

function formatProviderRefusalError(
  captured?: CapturedGoogleProviderError,
  fallbackText?: string,
  options?: { hasToolActivity?: boolean },
): { code: string; message: string } {
  const withToolActivityNote = (formatted: { code: string; message: string }) => {
    if (!options?.hasToolActivity) {
      return formatted;
    }
    return {
      code: formatted.code,
      message: `${formatted.message} Prior tool steps already executed during this turn and were not replayed; please continue in a follow-up turn.`,
    };
  };

  if (captured?.kind === 'content_blocked') {
    return withToolActivityNote({
      code: 'CONTENT_BLOCKED',
      message: 'Gemini safety filter blocked this request. Please try rephrasing your prompt.',
    });
  }
  if (captured?.kind === 'context_overflow') {
    return withToolActivityNote({
      code: 'CONTEXT_OVERFLOW',
      message: 'The conversation context exceeded the model limit for this request.',
    });
  }
  if (captured?.kind === 'rate_limit') {
    return withToolActivityNote({
      code: 'RATE_LIMITED',
      message: captured.message || 'Model provider rate limit reached. Please retry shortly.',
    });
  }
  if (captured?.kind === 'auth_error') {
    return withToolActivityNote({
      code: 'AUTH_ERROR',
      message: captured.message || 'Model provider rejected the configured API credentials.',
    });
  }
  if (captured?.message) {
    return withToolActivityNote({
      code: captured.code?.toUpperCase() || 'PROVIDER_REFUSED',
      message: captured.message,
    });
  }
  const cleanedFallback =
    fallbackText && !LIBFX_REFUSAL_NOTICE_RE.test(fallbackText)
      ? fallbackText.trim().slice(0, 300)
      : '';
  return withToolActivityNote({
    code: 'PROVIDER_REFUSED',
    message: cleanedFallback || 'The model provider refused this request. Please try again.',
  });
}

function truncatePreview(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  if (!text) return undefined;
  return text.length > PREVIEW_CHAR_LIMIT ? `${text.slice(0, PREVIEW_CHAR_LIMIT)}…` : text;
}

function buildPromptInput(
  text: string,
  images?: readonly ManagedInputImage[],
): FxSessionPromptInput {
  if (!images || images.length === 0) {
    return text;
  }
  const blocks: Array<{ type: 'text'; text: string } | NormalizedPromptImageBlock> = [];
  if (text.trim()) {
    blocks.push({ type: 'text', text });
  }
  blocks.push(...normalizePromptImageBlocks(images));
  return blocks.length > 0 ? blocks : text;
}

function normalizeQuestionItems(rawInput: Record<string, unknown>): ManagedQuestionItem[] {
  const rawQuestions = Array.isArray(rawInput.questions) ? rawInput.questions : [];
  const items: ManagedQuestionItem[] = [];

  for (let i = 0; i < Math.min(4, rawQuestions.length); i += 1) {
    const rawQ = rawQuestions[i];
    if (!rawQ || typeof rawQ !== 'object') continue;
    const qRec = rawQ as Record<string, unknown>;
    const question = typeof qRec.question === 'string' ? qRec.question.trim() : '';
    if (!question) continue;

    const rawOptions = Array.isArray(qRec.options) ? qRec.options : [];
    const options: ManagedQuestionOption[] = [];
    for (let oIdx = 0; oIdx < Math.min(6, rawOptions.length); oIdx += 1) {
      const opt = rawOptions[oIdx];
      if (typeof opt === 'string') {
        const label = opt.trim();
        if (label) options.push({ id: `opt_${oIdx + 1}`, label });
      } else if (opt && typeof opt === 'object') {
        const optRec = opt as Record<string, unknown>;
        const label = typeof optRec.label === 'string' ? optRec.label.trim() : '';
        if (!label) continue;
        const id =
          typeof optRec.id === 'string' && optRec.id.trim()
            ? optRec.id.trim()
            : `opt_${oIdx + 1}`;
        const description =
          typeof optRec.description === 'string' && optRec.description.trim()
            ? optRec.description.trim()
            : undefined;
        options.push({
          id,
          label,
          ...(description ? { description } : {}),
        });
      }
    }

    const id =
      typeof qRec.id === 'string' && qRec.id.trim() ? qRec.id.trim() : `q_${i + 1}`;
    const header =
      typeof qRec.header === 'string' && qRec.header.trim()
        ? qRec.header.trim().slice(0, 80)
        : undefined;
    const allowMultiple = qRec.allowMultiple === true;
    const allowFreeForm =
      typeof qRec.allowFreeForm === 'boolean' ? qRec.allowFreeForm : options.length === 0;

    if (options.length === 0 && !allowFreeForm) {
      continue;
    }

    items.push({
      id,
      question,
      ...(header ? { header } : {}),
      ...(options.length > 0 ? { options } : {}),
      ...(allowMultiple ? { allowMultiple: true } : {}),
      ...(allowFreeForm ? { allowFreeForm: true } : {}),
    });
  }

  return items;
}

function isWrappedAnswerPayload(
  input: ManagedQuestionAnswerPayload | Record<string, ManagedQuestionAnswerValue>,
  questionIds: ReadonlySet<string>,
): input is ManagedQuestionAnswerPayload {
  if (!input || typeof input !== 'object') return false;
  const keys = Object.keys(input);
  if (keys.some((k) => questionIds.has(k))) return false;
  const rec = input as Record<string, unknown>;
  if (rec.action === 'answered' || rec.action === 'declined') return true;
  if (rec.answers && typeof rec.answers === 'object' && !Array.isArray(rec.answers)) {
    return true;
  }
  return false;
}

/**
 * Converts `libfx` `FxUsage` (where `inputTokens` is total prompt tokens including cached tokens,
 * and `outputTokens` is total completion tokens including reasoning tokens) into Hi0's disjoint
 * 5-bucket `ManagedTurnUsage` (`inputTokens` = uncached input, `outputTokens` = non-reasoning output).
 */
function normalizeFxUsageToManagedUsage(
  raw?: ManagedTurnUsage | null,
): ManagedTurnUsage | undefined {
  if (!raw) return undefined;
  const cacheRead = Math.max(0, Math.floor(raw.cacheReadTokens ?? 0));
  const cacheWrite = Math.max(0, Math.floor(raw.cacheWriteTokens ?? 0));
  const reasoning = Math.max(0, Math.floor(raw.reasoningTokens ?? 0));
  const rawInput =
    typeof raw.inputTokens === 'number' && Number.isFinite(raw.inputTokens)
      ? Math.max(0, Math.floor(raw.inputTokens))
      : undefined;
  const rawOutput =
    typeof raw.outputTokens === 'number' && Number.isFinite(raw.outputTokens)
      ? Math.max(0, Math.floor(raw.outputTokens))
      : undefined;
  const uncachedInput =
    rawInput !== undefined ? Math.max(0, rawInput - cacheRead - cacheWrite) : undefined;
  const nonReasoningOutput =
    rawOutput !== undefined ? Math.max(0, rawOutput - reasoning) : undefined;
  const out: ManagedTurnUsage = {};
  if (uncachedInput !== undefined) out.inputTokens = uncachedInput;
  if (nonReasoningOutput !== undefined) out.outputTokens = nonReasoningOutput;
  if (cacheRead > 0 || raw.cacheReadTokens !== undefined) out.cacheReadTokens = cacheRead;
  if (cacheWrite > 0 || raw.cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWrite;
  if (reasoning > 0 || raw.reasoningTokens !== undefined) out.reasoningTokens = reasoning;
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildSideEffectArgsFingerprint(input: unknown): {
  argsHash: string;
  argsSummary: string;
} {
  let serialized = '';
  try {
    serialized = typeof input === 'string' ? input : JSON.stringify(input ?? {});
  } catch {
    serialized = String(input ?? '');
  }
  const argsHash = createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 32);
  const redacted = redactSecretText(serialized).replace(/\s+/g, ' ').trim();
  const argsSummary = redacted.length > 160 ? `${redacted.slice(0, 159)}…` : redacted;
  return { argsHash, argsSummary };
}

function classifyToolResultSideEffectOutcome(res: unknown): 'not_executed' | 'returned' {
  if (res && typeof res === 'object') {
    const rec = res as Record<string, unknown>;
    if (rec.cancelled === true || rec.replayBlocked === true) {
      return 'not_executed';
    }
    if (
      rec.type === 'libfx.tool-result' &&
      rec.isError === true &&
      typeof rec.text === 'string' &&
      rec.text.startsWith('[HUMAN_IN_CONTROL]')
    ) {
      return 'not_executed';
    }
  }
  return 'returned';
}

function classifyToolErrorSideEffectOutcome(err: unknown): 'not_executed' | 'unknown' {
  if (err && typeof err === 'object') {
    const rec = err as { statusCode?: unknown; code?: unknown };
    if (rec.statusCode === 400 || rec.code === 'INVALID_ARGUMENT') {
      return 'not_executed';
    }
  }
  return 'unknown';
}

export class ManagedFxDriver {
  private readonly durability: Durability;
  private readonly sqliteWorld: SqliteDurableWorld | null;
  private readonly baseAgentName: string;
  private readonly options: ManagedFxDriverOptions;
  private readonly effortPolicy: AdaptiveEffortPolicy;
  private readonly decisionRouter: GeminiDecisionRouter;
  private readonly createAgentFn: (options: FxNodeAgentOptions) => FxAgent;

  private fxAgent: FxAgent | null = null;
  private currentAgentSignature: string | null = null;
  private agentGeneration = 0;
  private latestConfig: ManagedResolvedProviderConfig | null = null;
  private agentSwitchLock: Promise<void> = Promise.resolve();
  private readonly agentActiveRunCounts = new Map<FxAgent, number>();
  private readonly retiringAgents = new Set<FxAgent>();
  private readonly closedAgents = new WeakSet<FxAgent>();

  private readonly fxSessionIds = new Map<string, string>();
  private readonly activeRuns = new Map<string, ActiveSessionRun>();
  private readonly followupQueues = new Map<string, QueuedFollowupEntry[]>();
  private readonly pendingQuestions = new Map<string, PendingQuestionState>();
  private readonly activeTurnIds = new Map<string, string>();
  private readonly budgetGateLocks = new Map<string, Promise<void>>();
  private readonly googleToolImages = new GoogleToolImageRegistry();
  private readonly googleTurnContextStorage = new AsyncLocalStorage<{
    model: string;
    turnId: string;
  }>();
  private readonly latestGoogleErrorByTurn = new Map<string, CapturedGoogleProviderError>();
  private readonly activeGoogleWireModels = new Map<
    string,
    { model: string; startedAt: number }
  >();
  private readonly listeners = new Set<(event: ManagedDriverEvent) => void>();
  private readonly unsubscribeOAuth?: () => void;
  private readonly sessionEmitChains = new Map<string, Promise<void>>();
  private localSeq = 0;

  constructor(options: ManagedFxDriverOptions) {
    this.options = options;
    this.durability = options.durability ?? memory();
    this.sqliteWorld = options.sqliteWorld ?? null;
    this.baseAgentName = options.agentName?.trim() || 'hi0-managed';
    this.effortPolicy = options.effortPolicy ?? new AdaptiveEffortPolicy();
    this.decisionRouter =
      options.decisionRouter ?? new GeminiDecisionRouter({ fetchImpl: options.fetchImpl });
    this.createAgentFn = options.createAgent ?? ((opts) => createFxAgent(opts));
    this.unsubscribeOAuth = options.oauthCoordinator?.subscribe((providerId, creds) => {
      if (this.latestConfig?.providerId === providerId) {
        this.latestConfig = { ...this.latestConfig, oauth: creds };
      }
    });
  }

  getDecisionRouter(): GeminiDecisionRouter {
    return this.decisionRouter;
  }

  private resolveActiveGoogleWireModel(fallbackModel: string): string {
    const fromContext = this.googleTurnContextStorage.getStore()?.model;
    if (fromContext) {
      return fromContext;
    }
    if (this.activeGoogleWireModels.size > 0) {
      let latestModel = '';
      let latestTs = -1;
      for (const entry of this.activeGoogleWireModels.values()) {
        if (entry.startedAt >= latestTs) {
          latestTs = entry.startedAt;
          latestModel = entry.model;
        }
      }
      if (latestModel) {
        return latestModel;
      }
    }
    const rawConfigured =
      this.latestConfig?.providerId === 'gemini' ? this.latestConfig.model : fallbackModel;
    const discoveredModels =
      this.latestConfig?.providerId === 'gemini' ? this.latestConfig.discoveredModels : undefined;
    return resolveEffectiveGoogleFallbackModel(
      rawConfigured,
      GOOGLE_ROUTED_FAST_MODEL,
      discoveredModels,
    );
  }

  getEffortPolicy(): AdaptiveEffortPolicy {
    return this.effortPolicy;
  }

  subscribe(listener: (event: ManagedDriverEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  isSessionRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  getActiveTurnId(sessionId: string): string | null {
    return this.activeTurnIds.get(sessionId) ?? this.activeRuns.get(sessionId)?.turnId ?? null;
  }

  async getActiveTurnTelemetry(sessionId: string): Promise<ManagedActiveTurnTelemetry | null> {
    const run = this.activeRuns.get(sessionId);
    if (!run || run.cancelled) {
      return null;
    }
    const now = Date.now();
    const st = run.liveState;
    const activeList = [...st.activeTools.values()];
    const latestTool = activeList.length > 0 ? activeList[activeList.length - 1] : undefined;
    const phase: ManagedTurnHeartbeatPhase = latestTool
      ? 'executing_tool'
      : st.hadTextSinceBoundary
        ? 'generating_tool'
        : 'thinking';

    let liveToolActivity: ManagedLiveToolActivitySnapshot | null = null;
    if (this.options.getLiveToolActivity) {
      try {
        liveToolActivity =
          (await this.options.getLiveToolActivity(sessionId, latestTool?.toolName, {
            includeRecentFiles: true,
          })) ?? null;
      } catch {
        liveToolActivity = null;
      }
    }

    return {
      sessionId,
      turnId: run.turnId,
      messageId: run.messageId,
      promptText: st.promptText,
      startedAt: st.startedAt,
      elapsedMs: Math.max(0, now - st.startedAt),
      phase,
      accumulatedThought: st.accumulatedThought,
      accumulatedText: st.accumulatedText,
      ...(latestTool
        ? {
            activeTool: {
              callId: latestTool.callId,
              toolName: latestTool.toolName,
              ...(latestTool.inputPreview ? { inputPreview: latestTool.inputPreview } : {}),
              startedAt: latestTool.startedAt,
              elapsedMs: Math.max(0, now - latestTool.startedAt),
            },
          }
        : {}),
      completedTools: [...st.completedTools],
      ...(liveToolActivity ? { liveToolActivity } : {}),
    };
  }

  getPendingQuestion(sessionId: string): ManagedQuestionRequest | null {
    for (const entry of this.pendingQuestions.values()) {
      if (entry.sessionId === sessionId) {
        return entry.request;
      }
    }
    return null;
  }

  private async emitNow(
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ): Promise<ManagedDriverEvent> {
    let fullEvent: ManagedDriverEvent | undefined;
    if (this.options.emitEvent) {
      const maybe = await this.options.emitEvent(sessionId, payload);
      if (maybe && typeof maybe === 'object' && typeof maybe.seq === 'number') {
        fullEvent = maybe;
      }
    }
    if (!fullEvent) {
      this.localSeq += 1;
      fullEvent = {
        ...payload,
        seq: this.localSeq,
        sessionId,
        timestamp: Date.now(),
      };
    }
    try {
      this.options.onEvent?.(fullEvent);
    } catch {
      // Isolate listener errors
    }
    for (const listener of this.listeners) {
      try {
        listener(fullEvent);
      } catch {
        // Isolate listener errors
      }
    }
    return fullEvent;
  }

  private enqueueEmit(
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ): Promise<ManagedDriverEvent> {
    const prev = this.sessionEmitChains.get(sessionId);
    const current = prev
      ? prev.then(() => this.emitNow(sessionId, payload))
      : this.emitNow(sessionId, payload);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this.sessionEmitChains.set(sessionId, settled);
    void settled.finally(() => {
      if (this.sessionEmitChains.get(sessionId) === settled) {
        this.sessionEmitChains.delete(sessionId);
      }
    });
    return current;
  }

  private emitQueued(sessionId: string, payload: ManagedSessionEventPayload): void {
    void this.enqueueEmit(sessionId, payload).catch(() => {});
  }

  private emit(
    sessionId: string,
    payload: ManagedSessionEventPayload,
  ): Promise<ManagedDriverEvent> {
    return this.enqueueEmit(sessionId, payload);
  }

  private buildAskUserQuestionsTool(): FxAgentHostTool {
    return {
      name: ASK_USER_QUESTIONS_TOOL_NAME,
      description:
        'Ask the user 1 to 4 multiple-choice questions when a decision blocks you, such as a preference the workspace cannot answer. The user can also type an answer, so do not add an "Other" option. The user may see the text you write before this call only as a short summary, so put everything the user needs to decide, such as findings and tradeoffs, in the questions.',
      idempotent: false,
      writes: false,
      inputSchema: {
        type: 'object',
        properties: {
          allowPartialAnswers: { type: 'boolean' },
          questions: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                header: { type: 'string' },
                question: { type: 'string' },
                allowMultiple: { type: 'boolean' },
                allowFreeForm: { type: 'boolean' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      label: { type: 'string' },
                      description: { type: 'string' },
                    },
                    required: ['label'],
                  },
                },
              },
              required: ['question'],
            },
          },
        },
        required: ['questions'],
      },
      execute: async (rawInput: unknown, toolCtx: FxToolContext) => {
        const inputObj =
          rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        const questions = normalizeQuestionItems(inputObj);
        if (questions.length === 0) {
          return {
            ok: false,
            error:
              'ask_user_questions requires 1 to 4 valid questions (each with options or allowFreeForm: true).',
          };
        }

        const hi0SessionId =
          toolCtx.context &&
          typeof toolCtx.context === 'object' &&
          !Array.isArray(toolCtx.context) &&
          typeof (toolCtx.context as Record<string, unknown>).hi0SessionId === 'string'
            ? ((toolCtx.context as Record<string, unknown>).hi0SessionId as string)
            : toolCtx.sessionId;
        const turnId = this.activeTurnIds.get(hi0SessionId) ?? `turn_${randomUUID()}`;

        // Dismiss any stale pending question on this session before opening a new one.
        this.dismissPendingQuestionsForSession(hi0SessionId, 'superseded');

        const request: ManagedQuestionRequest = {
          requestId: `qreq_${randomUUID()}`,
          sessionId: hi0SessionId,
          ...(inputObj.allowPartialAnswers === true ? { allowPartialAnswers: true } : {}),
          questions,
          createdAt: Date.now(),
        };

        const outcome = await this.waitForPromptResponse({
          kind: 'user_question',
          sessionId: hi0SessionId,
          turnId,
          request,
          signal: toolCtx.signal,
          timeoutMs: this.resolvePromptTimeoutMs(
            this.options.questionTimeoutMs,
            DEFAULT_USER_QUESTION_TIMEOUT_MS,
          ),
        });

        if (outcome.status === 'aborted') {
          return {
            ok: false,
            requestId: request.requestId,
            cancelled: true,
            error: 'Session turn was cancelled while waiting for user answer.',
          };
        }

        if (outcome.status === 'timed_out') {
          await this.emit(hi0SessionId, {
            type: 'session.updated',
            status: this.activeRuns.has(hi0SessionId) ? 'running' : 'idle',
          }).catch(() => {});
          return {
            ok: false,
            requestId: request.requestId,
            timedOut: true,
            error: 'Timed out waiting for user answer.',
          };
        }

        if (outcome.status === 'emit_error') {
          if (outcome.emittedWaitingStatus) {
            await this.emit(hi0SessionId, {
              type: 'session.updated',
              status: this.activeRuns.has(hi0SessionId) ? 'running' : 'idle',
            }).catch(() => {});
          }
          const errorMsg =
            outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
          return {
            ok: false,
            requestId: request.requestId,
            error: `Failed to emit user question prompt: ${errorMsg}`,
          };
        }

        return {
          ok: true,
          requestId: request.requestId,
          action: outcome.action,
          answers: outcome.answers,
        };
      },
    };
  }

  private resolvePromptTimeoutMs(configured: number | undefined, fallbackMs: number): number {
    if (configured === undefined) {
      return fallbackMs;
    }
    if (!Number.isFinite(configured) || configured <= 0) {
      return 0;
    }
    return Math.floor(configured);
  }

  private hasPendingQuestionOfKind(sessionId: string, kind: PendingQuestionKind): boolean {
    for (const entry of this.pendingQuestions.values()) {
      if (entry.sessionId === sessionId && entry.kind === kind) {
        return true;
      }
    }
    return false;
  }

  private async waitForPromptResponse(params: {
    kind: PendingQuestionKind;
    sessionId: string;
    turnId: string;
    request: ManagedQuestionRequest;
    signal: AbortSignal;
    timeoutMs: number;
  }): Promise<PromptWaitOutcome> {
    const { kind, sessionId, turnId, request, signal, timeoutMs } = params;
    if (signal.aborted) {
      return { status: 'aborted' };
    }

    return await new Promise<PromptWaitOutcome>((resolve) => {
      let settled = false;
      let emittedWaitingStatus = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        signal.removeEventListener('abort', onAbort);
        this.pendingQuestions.delete(request.requestId);
      };

      const finish = (outcome: PromptWaitOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onAbort = () => {
        finish({ status: 'aborted' });
      };

      signal.addEventListener('abort', onAbort, { once: true });

      if (timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          finish({ status: 'timed_out' });
        }, timeoutMs);
        timeoutHandle.unref?.();
      }

      this.pendingQuestions.set(request.requestId, {
        kind,
        request,
        sessionId,
        turnId,
        resolve: (payload) => {
          finish({
            status: 'resolved',
            action: payload.action,
            answers: payload.answers,
          });
        },
      });

      void (async () => {
        try {
          await this.emit(sessionId, {
            type: 'session.updated',
            status: 'waiting_question',
          });
          emittedWaitingStatus = true;
          if (settled) return;
          await this.emit(sessionId, {
            type: 'question.asked',
            turnId,
            request,
          });
        } catch (error) {
          finish({ status: 'emit_error', error, emittedWaitingStatus });
        }
      })();
    });
  }

  private dismissPendingQuestionsForSession(
    sessionId: string,
    reason: 'cancelled' | 'steered' | 'superseded',
  ): void {
    for (const [reqId, pending] of this.pendingQuestions.entries()) {
      if (pending.sessionId !== sessionId) continue;
      if (reason === 'steered' && pending.kind !== 'user_question') continue;
      this.pendingQuestions.delete(reqId);
      pending.resolve({
        action: 'declined',
        answers:
          reason === 'steered'
            ? { _note: 'User sent live steering guidance instead of selecting an option.' }
            : {},
      });
    }
  }

  async answerQuestion(
    sessionId: string,
    requestId: string,
    answersOrPayload:
      | ManagedQuestionAnswerPayload
      | Record<string, ManagedQuestionAnswerValue> = {},
  ): Promise<{ ok: boolean; error?: string }> {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending || pending.sessionId !== sessionId) {
      return {
        ok: false,
        error: `No pending question ${requestId} found for session ${sessionId}.`,
      };
    }

    const questionIds = new Set(pending.request.questions.map((q) => q.id));
    let action: 'answered' | 'declined' = 'answered';
    let answers: Record<string, ManagedQuestionAnswerValue> = {};

    if (isWrappedAnswerPayload(answersOrPayload, questionIds)) {
      action = answersOrPayload.action === 'declined' ? 'declined' : 'answered';
      answers = answersOrPayload.answers ?? {};
    } else {
      answers = answersOrPayload ?? {};
    }

    pending.resolve({ action, answers });

    await this.emit(sessionId, {
      type: 'question.answered',
      requestId,
      action,
      answers,
    });
    if (this.activeRuns.has(sessionId)) {
      await this.emit(sessionId, {
        type: 'session.updated',
        status: 'running',
      });
    }

    return { ok: true };
  }

  private roundUsdOption(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private async withSessionBudgetLock<T>(
    sessionId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.budgetGateLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next, () => next);
    this.budgetGateLocks.set(sessionId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.budgetGateLocks.get(sessionId) === tail) {
        this.budgetGateLocks.delete(sessionId);
      }
    }
  }

  private async checkAndEnforceBudgetCap(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const activeRun = this.activeRuns.get(sessionId);
    if (signal.aborted || activeRun?.cancelled) {
      return { allowed: false, reason: 'Session stopped because budget cap was reached.' };
    }
    const budgetState = this.options.getSessionBudgetState?.(sessionId);
    if (!budgetState) {
      return { allowed: true };
    }

    const inTurnSteps = activeRun?.liveState.executedToolSteps ?? 0;
    const inTurnSpendUsd = activeRun?.liveState.inTurnSpendUsd ?? 0;
    const effectiveSteps = Math.max(0, budgetState.currentSteps ?? 0) + inTurnSteps;
    const maxSteps =
      typeof budgetState.maxSteps === 'number' &&
      Number.isFinite(budgetState.maxSteps) &&
      budgetState.maxSteps > 0
        ? Math.floor(budgetState.maxSteps)
        : null;
    const maxSpendUsd =
      typeof budgetState.maxSpendUsd === 'number' &&
      Number.isFinite(budgetState.maxSpendUsd) &&
      budgetState.maxSpendUsd > 0
        ? budgetState.maxSpendUsd
        : null;
    const baseSpendUsd =
      typeof budgetState.currentSpendUsd === 'number' &&
      Number.isFinite(budgetState.currentSpendUsd) &&
      budgetState.currentSpendUsd >= 0
        ? budgetState.currentSpendUsd
        : null;
    const currentSpendUsd =
      baseSpendUsd !== null
        ? baseSpendUsd + inTurnSpendUsd
        : inTurnSpendUsd > 0
          ? inTurnSpendUsd
          : null;

    const hitStepCap = maxSteps !== null && effectiveSteps >= maxSteps;
    const hitSpendCap =
      !hitStepCap &&
      maxSpendUsd !== null &&
      currentSpendUsd !== null &&
      currentSpendUsd >= maxSpendUsd;

    if (!hitStepCap && !hitSpendCap) {
      return { allowed: true };
    }

    const turnId = this.activeTurnIds.get(sessionId) ?? `turn_${randomUUID()}`;
    this.dismissPendingQuestionsForSession(sessionId, 'superseded');

    let questionItem: ManagedQuestionItem;
    let nextSmallSpend = 0;
    let nextLargeSpend = 0;

    if (hitStepCap && maxSteps !== null) {
      const plus5 = effectiveSteps + 5;
      const plus20 = effectiveSteps + 20;
      questionItem = {
        id: 'budget_cap_action',
        header: 'Step cap reached',
        question: `This session has reached its step cap (${effectiveSteps}/${maxSteps} steps). Raise the limit to continue, or stop now to keep all completed work.`,
        options: [
          {
            id: 'raise_5',
            label: `Allow +5 steps (cap: ${plus5})`,
            description: `Raise the step cap to ${plus5} and continue this run`,
          },
          {
            id: 'raise_20',
            label: `Allow +20 steps (cap: ${plus20})`,
            description: `Raise the step cap to ${plus20} and continue this run`,
          },
          {
            id: 'remove_cap',
            label: 'Remove step cap',
            description: 'Continue without a step limit for this session',
          },
          {
            id: 'stop',
            label: 'Stop session',
            description: 'Stop cleanly now and keep all completed messages and usage totals',
          },
        ],
      };
    } else {
      const capUsd = maxSpendUsd ?? 1;
      const spentUsd = currentSpendUsd ?? capUsd;
      const base = Math.max(spentUsd, capUsd);
      nextSmallSpend = this.roundUsdOption(base + Math.max(0.5, capUsd * 0.5));
      nextLargeSpend = this.roundUsdOption(base + Math.max(2, capUsd * 2));
      questionItem = {
        id: 'budget_cap_action',
        header: 'Spend cap reached',
        question: `This session has reached its estimated spend cap (Est. $${spentUsd.toFixed(4)} / $${capUsd.toFixed(2)}). Raise the limit to continue, or stop now to keep all completed work.`,
        options: [
          {
            id: 'raise_small',
            label: `Raise cap to $${nextSmallSpend.toFixed(2)}`,
            description: `Increase the estimated spend cap to $${nextSmallSpend.toFixed(2)} and continue`,
          },
          {
            id: 'raise_large',
            label: `Raise cap to $${nextLargeSpend.toFixed(2)}`,
            description: `Increase the estimated spend cap to $${nextLargeSpend.toFixed(2)} and continue`,
          },
          {
            id: 'remove_cap',
            label: 'Remove spend cap',
            description: 'Continue without a spend limit for this session',
          },
          {
            id: 'stop',
            label: 'Stop session',
            description: 'Stop cleanly now and keep all completed messages and usage totals',
          },
        ],
      };
    }

    const request: ManagedQuestionRequest = {
      requestId: `qreq_budget_${randomUUID()}`,
      sessionId,
      questions: [questionItem],
      createdAt: Date.now(),
    };

    const outcome = await this.waitForPromptResponse({
      kind: 'budget_cap',
      sessionId,
      turnId,
      request,
      signal,
      timeoutMs: this.resolvePromptTimeoutMs(
        this.options.budgetPromptTimeoutMs,
        DEFAULT_BUDGET_PROMPT_TIMEOUT_MS,
      ),
    });

    if (outcome.status === 'emit_error') {
      if (outcome.emittedWaitingStatus) {
        await this.emit(sessionId, {
          type: 'session.updated',
          status: this.activeRuns.has(sessionId) ? 'running' : 'idle',
        }).catch(() => {});
      }
      throw outcome.error;
    }

    const rawAnswer = outcome.status === 'resolved' ? outcome.answers?.budget_cap_action : undefined;
    const selected = Array.isArray(rawAnswer) ? rawAnswer[0] : rawAnswer;

    if (
      outcome.status === 'aborted' ||
      outcome.status === 'timed_out' ||
      outcome.action === 'declined' ||
      !selected ||
      selected === 'stop'
    ) {
      if (activeRun) {
        activeRun.cancelled = true;
        if (!activeRun.abortController.signal.aborted) {
          activeRun.abortController.abort();
        }
      }
      const reason =
        outcome.status === 'timed_out'
          ? hitStepCap
            ? 'Timed out waiting for step cap approval.'
            : 'Timed out waiting for spend cap approval.'
          : hitStepCap
            ? 'Session stopped because the step cap was reached.'
            : 'Session stopped because the estimated spend cap was reached.';
      return {
        allowed: false,
        reason,
      };
    }

    const nextBudget: ManagedSessionBudget = {
      maxSteps,
      maxSpendUsd,
    };

    if (hitStepCap) {
      if (selected === 'raise_5') {
        nextBudget.maxSteps = effectiveSteps + 5;
      } else if (selected === 'raise_20') {
        nextBudget.maxSteps = effectiveSteps + 20;
      } else if (selected === 'remove_cap') {
        nextBudget.maxSteps = null;
      } else {
        const parsed = Number.parseInt(selected, 10);
        nextBudget.maxSteps = Number.isFinite(parsed) && parsed > effectiveSteps ? parsed : effectiveSteps + 5;
      }
    } else {
      if (selected === 'raise_small') {
        nextBudget.maxSpendUsd = nextSmallSpend;
      } else if (selected === 'raise_large') {
        nextBudget.maxSpendUsd = nextLargeSpend;
      } else if (selected === 'remove_cap') {
        nextBudget.maxSpendUsd = null;
      } else {
        const parsed = Number.parseFloat(selected.replace(/[^0-9.]/g, ''));
        nextBudget.maxSpendUsd =
          Number.isFinite(parsed) && parsed > (currentSpendUsd ?? 0) ? parsed : nextSmallSpend;
      }
    }

    await this.options.onSessionBudgetUpdated?.(sessionId, nextBudget);
    return { allowed: true };
  }

  private async resolveTools(): Promise<FxAgentHostTool[]> {
    const supplied =
      typeof this.options.tools === 'function'
        ? await this.options.tools()
        : (this.options.tools ?? []);
    const list = [...supplied];
    if (!list.some((t) => t.name === ASK_USER_QUESTIONS_TOOL_NAME)) {
      list.push(this.buildAskUserQuestionsTool());
    }
    const wrapped = list.map((tool) => ({
      ...tool,
      execute: async (input: unknown, ctx: FxToolContext) => {
        if (tool.name !== ASK_USER_QUESTIONS_TOOL_NAME) {
          const hi0SessionId =
            ctx?.context &&
            typeof ctx.context === 'object' &&
            !Array.isArray(ctx.context) &&
            typeof (ctx.context as Record<string, unknown>).hi0SessionId === 'string'
              ? ((ctx.context as Record<string, unknown>).hi0SessionId as string)
              : ctx?.sessionId;
          if (hi0SessionId) {
            const gate = await this.withSessionBudgetLock(hi0SessionId, async () => {
              const check = await this.checkAndEnforceBudgetCap(hi0SessionId, ctx.signal);
              if (!check.allowed) {
                return check;
              }
              const activeRun = this.activeRuns.get(hi0SessionId);
              if (activeRun) {
                activeRun.liveState.executedToolSteps += 1;
              }
              return check;
            });
            if (!gate.allowed) {
              return {
                ok: false,
                cancelled: true,
                error: gate.reason ?? 'Session stopped because budget cap was reached.',
              };
            }
          }
        }
        const hi0SessionIdForLedger =
          ctx?.context &&
          typeof ctx.context === 'object' &&
          !Array.isArray(ctx.context) &&
          typeof (ctx.context as Record<string, unknown>).hi0SessionId === 'string'
            ? ((ctx.context as Record<string, unknown>).hi0SessionId as string)
            : (ctx?.sessionId ?? 'unknown');
        const trackSideEffect =
          this.sqliteWorld !== null &&
          tool.idempotent !== true &&
          tool.name !== ASK_USER_QUESTIONS_TOOL_NAME &&
          typeof ctx?.executionId === 'string' &&
          ctx.executionId.trim().length > 0;
        const intentId = trackSideEffect ? ctx.executionId.trim() : '';

        if (trackSideEffect && this.sqliteWorld) {
          const { argsHash, argsSummary } = buildSideEffectArgsFingerprint(input);
          const begin = this.sqliteWorld.beginSideEffectIntent({
            intentId,
            sessionId: hi0SessionIdForLedger,
            toolName: tool.name,
            argsHash,
            argsSummary,
          });
          if (begin.decision === 'blocked_unknown') {
            return {
              ok: false,
              replayBlocked: true,
              sideEffectOutcome: 'unknown',
              intentId,
              toolName: tool.name,
              error: `Crash-recovery replay guard blocked "${tool.name}" (intent ${intentId}): the previous attempt ended before a receipt was recorded (outcome=unknown). Verify external state before retrying to avoid duplicate side effects.`,
            };
          }
          if (begin.decision === 'already_returned') {
            return {
              ok: false,
              replayBlocked: true,
              sideEffectOutcome: 'returned',
              intentId,
              toolName: tool.name,
              error: `Replay guard skipped duplicate "${tool.name}" (intent ${intentId}): a receipt was already recorded for this execution.`,
            };
          }
          if (begin.decision === 'blocked_in_flight') {
            return {
              ok: false,
              replayBlocked: true,
              sideEffectOutcome: 'in_flight',
              intentId,
              toolName: tool.name,
              error: `Replay guard blocked concurrent "${tool.name}" (intent ${intentId}): this side-effecting call is already in flight.`,
            };
          }
        }

        let res: unknown;
        try {
          res = await tool.execute(input, ctx);
        } catch (err) {
          if (trackSideEffect && this.sqliteWorld) {
            const errOutcome = classifyToolErrorSideEffectOutcome(err);
            const rawErrMsg = err instanceof Error ? err.message : String(err);
            this.sqliteWorld.recordSideEffectOutcome(intentId, errOutcome, {
              errorMessage: redactSecretText(rawErrMsg).slice(0, 240),
            });
          }
          throw err;
        }
        if (trackSideEffect && this.sqliteWorld) {
          const outcome = classifyToolResultSideEffectOutcome(res);
          const preview = truncatePreview(res);
          this.sqliteWorld.recordSideEffectOutcome(intentId, outcome, {
            resultSummary: preview ? redactSecretText(preview).slice(0, 240) : null,
          });
        }
        if (
          ctx?.executionId &&
          res &&
          typeof res === 'object' &&
          (res as { type?: unknown }).type === 'libfx.tool-result' &&
          Array.isArray((res as { images?: unknown }).images) &&
          ((res as { images: unknown[] }).images.length > 0)
        ) {
          this.googleToolImages.record(
            ctx.executionId,
            (res as { images: readonly import('libfx').FxToolImage[] }).images,
          );
        }
        return res;
      },
    }));
    const kernel = this.options.personalAgentKernel;
    return kernel
      ? wrapped.map((tool) => kernel.wrapHostTool(tool, { getActiveTurnId: (sid) => this.getActiveTurnId(sid) }))
      : wrapped;
  }

  private async resolveInstructions(
    sessionId: string,
    config: ManagedResolvedProviderConfig,
  ): Promise<string> {
    const base =
      typeof this.options.instructions === 'function'
        ? await this.options.instructions({ sessionId, providerId: config.providerId, model: config.model })
        : typeof this.options.instructions === 'string' && this.options.instructions.trim()
          ? this.options.instructions
          : composeManagedAgentInstructions();
    return this.options.personalAgentKernel
      ? this.options.personalAgentKernel.augmentSystemInstructions(base, sessionId)
      : base;
  }

  private buildAgentOptionsAndSignature(
    config: ManagedResolvedProviderConfig,
    tools: readonly FxAgentHostTool[],
    agentName: string,
  ): { signature: string; agentOptions: FxNodeAgentOptions } {
    return buildLibfxAgentOptionsAndSignature({
      config,
      agentName,
      durability: this.durability,
      tools,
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
      resolveGoogleRequestedModel: (effectiveDefaultModel) =>
        this.resolveActiveGoogleWireModel(effectiveDefaultModel),
      onGoogleProviderError: (providerErr) => {
        const activeTurnId = this.googleTurnContextStorage.getStore()?.turnId;
        if (activeTurnId) {
          this.latestGoogleErrorByTurn.set(activeTurnId, providerErr);
        } else if (this.activeGoogleWireModels.size === 1) {
          const soleTurnId = this.activeGoogleWireModels.keys().next().value;
          if (soleTurnId) {
            this.latestGoogleErrorByTurn.set(soleTurnId, providerErr);
          }
        }
      },
      signaturePrefix: '',
      includeToolKeyInSignature: true,
      customProviderNamePrefix: 'hi0_',
    });
  }

  private closeAgentOnce(agent: FxAgent): Promise<void> {
    if (this.closedAgents.has(agent)) {
      return Promise.resolve();
    }
    this.closedAgents.add(agent);
    return agent.close().catch(() => {});
  }

  private acquireAgent(agent: FxAgent): void {
    this.agentActiveRunCounts.set(agent, (this.agentActiveRunCounts.get(agent) ?? 0) + 1);
  }

  private releaseAgent(agent: FxAgent): void {
    const next = (this.agentActiveRunCounts.get(agent) ?? 1) - 1;
    if (next > 0) {
      this.agentActiveRunCounts.set(agent, next);
      return;
    }
    this.agentActiveRunCounts.delete(agent);
    if (this.retiringAgents.delete(agent)) {
      void this.closeAgentOnce(agent);
    }
  }

  private retireAgent(agent: FxAgent): void {
    const activeCount = this.agentActiveRunCounts.get(agent) ?? 0;
    if (activeCount <= 0) {
      this.agentActiveRunCounts.delete(agent);
      this.retiringAgents.delete(agent);
      void this.closeAgentOnce(agent);
    } else {
      this.retiringAgents.add(agent);
    }
  }

  private async runWithAgentSwitchLock<T>(fn: () => Promise<T> | T): Promise<T> {
    let releaseLock!: () => void;
    const prevLock = this.agentSwitchLock;
    this.agentSwitchLock = new Promise<void>((r) => {
      releaseLock = r;
    });
    await prevLock;
    try {
      return await fn();
    } finally {
      releaseLock();
    }
  }

  private computeTierEscalationBackoffMs(attempt: number): number {
    const configuredInitial = this.options.resilientFetch?.initialBackoffMs;
    const initialBackoffMs =
      configuredInitial !== undefined && Number.isFinite(configuredInitial)
        ? Math.max(0, configuredInitial)
        : DEFAULT_TIER_ESCALATION_INITIAL_BACKOFF_MS;
    const configuredMax = this.options.resilientFetch?.maxBackoffMs;
    const maxBackoffMs =
      configuredMax !== undefined && Number.isFinite(configuredMax)
        ? Math.max(0, Math.min(DEFAULT_TIER_ESCALATION_MAX_BACKOFF_MS, configuredMax))
        : DEFAULT_TIER_ESCALATION_MAX_BACKOFF_MS;
    if (initialBackoffMs <= 0 || maxBackoffMs <= 0) {
      return 0;
    }
    const base = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, attempt));
    const randomFn = this.options.resilientFetch?.random ?? Math.random;
    const rawRand = randomFn();
    const clampedRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
    // Bounded jitter in [0.75x, 1.25x], capped by maxBackoffMs.
    const jittered = Math.round(base * (0.75 + clampedRand * 0.5));
    return Math.max(0, Math.min(maxBackoffMs, jittered));
  }

  private async sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    const createAbortErr = () => {
      if (signal.reason !== undefined) {
        return signal.reason;
      }
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      return err;
    };
    if (signal.aborted) {
      throw createAbortErr();
    }
    if (ms <= 0) {
      return;
    }
    const customSleep = this.options.resilientFetch?.sleep;
    if (customSleep) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(createAbortErr());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve()
          .then(() => customSleep(ms, signal))
          .then(
            () => {
              if (settled) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              resolve();
            },
            (err) => {
              if (settled) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
      });
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(createAbortErr());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async ensureFxAgent(
    config: ManagedResolvedProviderConfig,
    tools: readonly FxAgentHostTool[],
    requestingSessionId?: string,
  ): Promise<FxAgent> {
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

    return this.runWithAgentSwitchLock(async () => {
      const probeName =
        this.agentGeneration === 0
          ? this.baseAgentName
          : `${this.baseAgentName}-${this.agentGeneration}`;
      const { signature, agentOptions } = this.buildAgentOptionsAndSignature(
        config,
        tools,
        probeName,
      );

      if (this.fxAgent && this.currentAgentSignature === signature) {
        this.acquireAgent(this.fxAgent);
        return this.fxAgent;
      }

      if (this.fxAgent) {
        const otherActiveRuns = [...this.activeRuns.keys()].filter(
          (id) => id !== requestingSessionId,
        ).length;
        const agentActiveCount = this.agentActiveRunCounts.get(this.fxAgent) ?? 0;
        if (otherActiveRuns === 0 && agentActiveCount === 0) {
          const oldAgent = this.fxAgent;
          this.fxAgent = null;
          this.currentAgentSignature = null;
          await this.closeAgentOnce(oldAgent);
          // Reuse baseAgentName cleanly so existing durable sessions continue seamlessly!
          this.agentGeneration = 0;
          const rebuilt = this.buildAgentOptionsAndSignature(
            config,
            tools,
            this.baseAgentName,
          );
          this.fxAgent = this.createAgentFn(rebuilt.agentOptions);
          this.currentAgentSignature = rebuilt.signature;
          this.acquireAgent(this.fxAgent);
          return this.fxAgent;
        }

        // Another session is still running on the previous agent: retire the old agent once idle
        // and create a new generation immediately without blocking.
        const retiringAgent = this.fxAgent;
        this.agentGeneration += 1;
        const nextName = `${this.baseAgentName}-${this.agentGeneration}`;
        const rebuilt = this.buildAgentOptionsAndSignature(config, tools, nextName);
        this.fxAgent = this.createAgentFn(rebuilt.agentOptions);
        this.currentAgentSignature = rebuilt.signature;
        this.retireAgent(retiringAgent);
        this.acquireAgent(this.fxAgent);
        return this.fxAgent;
      }

      this.fxAgent = this.createAgentFn(agentOptions);
      this.currentAgentSignature = signature;
      this.acquireAgent(this.fxAgent);
      return this.fxAgent;
    });
  }

  private async ensureFxSessionId(sessionId: string, fxAgent: FxAgent): Promise<string> {
    const cached = this.fxSessionIds.get(sessionId);
    if (cached) return cached;

    const persisted = await this.options.resolveFxSessionId?.(sessionId);
    if (typeof persisted === 'string' && persisted.trim()) {
      this.fxSessionIds.set(sessionId, persisted.trim());
      return persisted.trim();
    }

    if (WRUN_ID_PATTERN.test(sessionId)) {
      this.fxSessionIds.set(sessionId, sessionId);
      return sessionId;
    }

    const minted = await fxAgent.newSessionId();
    this.fxSessionIds.set(sessionId, minted);
    await this.options.saveFxSessionId?.(sessionId, minted);
    return minted;
  }

  async submitInput(
    sessionId: string,
    text: string,
    options: SubmitManagedInputOptions = {},
  ): Promise<SubmitManagedInputResult> {
    const mode: ManagedInputMode = options.mode ?? 'auto';
    const images = options.images;
    const hasImages = Boolean(images && images.length > 0);
    const activeRun = this.activeRuns.get(sessionId);

    if (activeRun && !activeRun.cancelled) {
      const hasBudgetCapPrompt = this.hasPendingQuestionOfKind(sessionId, 'budget_cap');
      // Live mid-turn steering (`'steer'`, or `'auto'` without images), unless paused on a budget-cap prompt
      if (!hasBudgetCapPrompt && (mode === 'steer' || (mode === 'auto' && !hasImages))) {
        const steered = await activeRun.fxSession.steer(
          text,
          options.messageId ? { messageId: options.messageId } : undefined,
        );
        // If the turn was paused waiting on `ask_user_questions`, unblock it so the steer takes effect immediately.
        this.dismissPendingQuestionsForSession(sessionId, 'steered');
        await this.emit(sessionId, {
          type: 'steer.accepted',
          messageId: steered.messageId,
          text,
          mode: 'steer',
        });
        return {
          accepted: true,
          action: 'steered',
          sessionId,
          turnId: activeRun.turnId,
          messageId: steered.messageId,
          completion: activeRun.completion,
        };
      }

      // Queue behind active turn (`'followup'`, `'prompt'` while busy, `'auto'` with images, or while paused on a budget-cap prompt)
      const queuedMessageId = options.messageId?.trim() || `msg_${randomUUID().replace(/-/g, '')}`;
      const queueMode: 'followup' | 'prompt' = mode === 'prompt' ? 'prompt' : 'followup';
      let resolveCompletion!: (res: ManagedTurnCompletion) => void;
      let rejectCompletion!: (err: unknown) => void;
      const completion = new Promise<ManagedTurnCompletion>((resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      });
      void completion.catch(() => {});

      let queue = this.followupQueues.get(sessionId);
      if (!queue) {
        queue = [];
        this.followupQueues.set(sessionId, queue);
      }
      queue.push({
        text,
        images,
        messageId: queuedMessageId,
        mode: queueMode,
        background: options.background,
        resolve: resolveCompletion,
        reject: rejectCompletion,
      });

      await this.emit(sessionId, {
        type: 'steer.accepted',
        messageId: queuedMessageId,
        text,
        mode: 'followup',
      });

      return {
        accepted: true,
        action: 'queued_followup',
        sessionId,
        messageId: queuedMessageId,
        completion,
      };
    }

    // Idle session: start a new turn immediately
    const turnMode: 'prompt' | 'steer' | 'followup' =
      mode === 'followup' ? 'followup' : mode === 'steer' ? 'steer' : 'prompt';
    const messageId = options.messageId?.trim() || `msg_${randomUUID().replace(/-/g, '')}`;
    const turnId = `turn_${randomUUID().replace(/-/g, '')}`;

    const completion = this.executeTurnAndDrainQueue({
      sessionId,
      turnId,
      messageId,
      text,
      images,
      mode: turnMode,
      background: options.background,
    });
    void completion.catch(() => {});

    return {
      accepted: true,
      action: 'started',
      sessionId,
      turnId,
      messageId,
      completion,
    };
  }

  private async executeTurnAndDrainQueue(params: {
    sessionId: string;
    turnId: string;
    messageId: string;
    text: string;
    images?: readonly ManagedInputImage[];
    mode: 'prompt' | 'steer' | 'followup';
    background?: boolean;
  }): Promise<ManagedTurnCompletion> {
    const abortController = new AbortController();

    let resolveRun!: (res: ManagedTurnCompletion) => void;
    let rejectRun!: (err: unknown) => void;
    const runPromise = new Promise<ManagedTurnCompletion>((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
    });

    // Reserve `activeRuns` synchronously before the first `await` so concurrent `submitInput`
    // calls on the same `sessionId` steer or queue deterministically without races!
    let lateSteerBuffer: Array<{
      text: string;
      messageId?: string;
      resolve: (v: { messageId: string }) => void;
      reject: (e: unknown) => void;
    }> = [];
    let lateSteerClosed = false;
    let lateSteerClosedError: unknown = undefined;
    const rejectBufferedSteers = (err: unknown): void => {
      if (!lateSteerClosed) {
        lateSteerClosed = true;
        lateSteerClosedError = err;
      }
      if (lateSteerBuffer.length === 0) {
        return;
      }
      const pending = lateSteerBuffer;
      lateSteerBuffer = [];
      for (const pendingSteer of pending) {
        pendingSteer.reject(lateSteerClosedError);
      }
    };
    const placeholderSession = {
      steer: (input: FxSessionPromptInput, opts?: { messageId?: string }) =>
        new Promise<{ messageId: string }>((resolve, reject) => {
          if (lateSteerClosed) {
            reject(lateSteerClosedError);
            return;
          }
          const textVal = typeof input === 'string' ? input : '';
          lateSteerBuffer.push({ text: textVal, messageId: opts?.messageId, resolve, reject });
        }),
      cancel: async () => {
        abortController.abort();
        rejectBufferedSteers(
          new Error('Active turn was cancelled before steering could be delivered.'),
        );
      },
    } as unknown as FxSession;

    const nowInit = Date.now();
    const runRecord: ActiveSessionRun = {
      sessionId: params.sessionId,
      fxSessionId: '',
      turnId: params.turnId,
      messageId: params.messageId,
      fxSession: placeholderSession,
      abortController,
      cancelled: false,
      completion: runPromise,
      liveState: {
        promptText: params.text,
        startedAt: nowInit,
        lastStreamActivityAt: nowInit,
        hadTextSinceBoundary: false,
        accumulatedText: '',
        accumulatedThought: '',
        activeTools: new Map(),
        completedTools: [],
        executedToolSteps: 0,
        inTurnSpendUsd: 0,
      },
    };
    this.activeRuns.set(params.sessionId, runRecord);
    this.activeTurnIds.set(params.sessionId, params.turnId);

    try {
      const outcome = await this.runSingleTurn(params, runRecord, () => {
        const buffered = lateSteerBuffer;
        lateSteerBuffer = [];
        return buffered;
      });
      if (lateSteerBuffer.length > 0) {
        const reason =
          outcome.error ||
          (outcome.stopReason === 'cancelled'
            ? 'Active turn was cancelled before steering could be delivered.'
            : `Active turn ended (${outcome.stopReason}) before steering could be delivered.`);
        rejectBufferedSteers(new Error(reason));
      }
      resolveRun(outcome);
      return outcome;
    } catch (err) {
      rejectBufferedSteers(err);
      rejectRun(err);
      throw err;
    } finally {
      rejectBufferedSteers(
        new Error('Active turn exited before steering could be delivered.'),
      );
      this.activeTurnIds.delete(params.sessionId);
      if (this.activeRuns.get(params.sessionId) === runRecord) {
        this.activeRuns.delete(params.sessionId);
      }

      if (runRecord.cancelled) {
        this.cancelQueuedFollowups(params.sessionId);
      } else {
        // Drain next queued follow-up automatically unless the session was cancelled.
        const queue = this.followupQueues.get(params.sessionId);
        if (queue && queue.length > 0) {
          const next = queue.shift()!;
          if (queue.length === 0) {
            this.followupQueues.delete(params.sessionId);
          }
          const nextTurnId = `turn_${randomUUID().replace(/-/g, '')}`;
          this.executeTurnAndDrainQueue({
            sessionId: params.sessionId,
            turnId: nextTurnId,
            messageId: next.messageId,
            text: next.text,
            images: next.images,
            mode: next.mode,
            background: next.background,
          }).then(next.resolve, next.reject);
        }
      }
    }
  }

  private async runSingleTurn(
    params: {
      sessionId: string;
      turnId: string;
      messageId: string;
      text: string;
      images?: readonly ManagedInputImage[];
      mode: 'prompt' | 'steer' | 'followup';
      background?: boolean;
    },
    runRecord: ActiveSessionRun,
    drainBufferedSteers: () => Array<{
      text: string;
      messageId?: string;
      resolve: (v: { messageId: string }) => void;
      reject: (e: unknown) => void;
    }>,
  ): Promise<ManagedTurnCompletion> {
    const { sessionId, turnId } = params;
    let currentMessageId = params.messageId;

    let config: ManagedResolvedProviderConfig;
    let fxAgent: FxAgent;
    let fxSessionId: string;
    let instructions: string;
    let preset: ReturnType<typeof getManagedProviderPreset>;
    let isNativeGoogle: boolean;
    let useGoogleRouter: boolean;
    let activeModel: string;
    let routingDecision: GeminiRoutingDecision | null = null;
    let scopedOverlay: string | undefined;
    let dynamicTurnOverlay: string | undefined;

    let acquiredAgent: FxAgent | null = null;
    let turnExited = false;

    try {
    const setupAbortController = new AbortController();
    const onRunAbort = () => setupAbortController.abort();
    if (runRecord.abortController.signal.aborted) {
      setupAbortController.abort();
    } else {
      runRecord.abortController.signal.addEventListener('abort', onRunAbort, { once: true });
    }

    try {
      const toolsPromise = this.resolveTools();
      // Prevent unhandled rejection if `resolveProviderConfig` rejects before `toolsPromise` is awaited.
      void toolsPromise.catch(() => {});

      // Overlap host-scoped overlay (cross-channel continuity / active browser inspect) and
      // driver turn-context overlay with provider config, agent/session, instructions, and routing setup.
      const scopedOverlayPromise: Promise<string | undefined> =
        resolveActiveManagedPromptOverlay().catch(() => undefined);
      const turnContextOverlayPromise: Promise<string | undefined> = this.options
        .getTurnContextOverlay
        ? Promise.resolve()
            .then(() => this.options.getTurnContextOverlay!(sessionId))
            .then((val) => val?.trim() || undefined)
            .catch(() => undefined)
        : Promise.resolve(undefined);

      config = await this.options.resolveProviderConfig(sessionId);

      preset = getManagedProviderPreset(config.providerId);
      const rawBaseUrl = (config.baseUrl || preset.defaultBaseUrl).trim().replace(/\/+$/, '');
      isNativeGoogle = config.providerId === 'gemini' && isNativeGoogleGeminiUrl(rawBaseUrl);
      useGoogleRouter = isGoogleIntelligentRoutingEnabled(config, isNativeGoogle);

      activeModel = isNativeGoogle
        ? resolveEffectiveGoogleFallbackModel(
            config.model,
            GOOGLE_ROUTED_FAST_MODEL,
            config.discoveredModels,
          )
        : config.model.trim() || preset.defaultModel;

      const agentAndSessionPromise = (async () => {
        const resolvedTools = await toolsPromise;
        if (turnExited) {
          throw new Error('Turn aborted during setup.');
        }
        const resolvedAgent = await this.ensureFxAgent(config, resolvedTools, sessionId);
        if (turnExited) {
          this.releaseAgent(resolvedAgent);
          throw new Error('Turn aborted during setup.');
        }
        acquiredAgent = resolvedAgent;
        const resolvedSessionId = await this.ensureFxSessionId(sessionId, resolvedAgent);
        return { resolvedAgent, resolvedSessionId };
      })();
      void agentAndSessionPromise.catch(() => {});

      const instructionsPromise = this.resolveInstructions(sessionId, config);

      const routingPromise: Promise<GeminiRoutingDecision | null> = useGoogleRouter
        ? this.decisionRouter.routeTurn({
            sessionId,
            apiKey: config.apiKey ?? '',
            baseUrl: rawBaseUrl,
            promptText: params.text,
            imageCount: params.images?.length ?? 0,
            background: params.background,
            consecutiveToolErrors: this.effortPolicy.getSessionState(sessionId).consecutiveToolErrors,
            signal: setupAbortController.signal,
          })
        : Promise.resolve(null);

      const [
        { resolvedAgent, resolvedSessionId },
        resolvedInstructions,
        resolvedRouting,
        resolvedScopedOverlay,
        resolvedTurnContextOverlay,
      ] = await Promise.all([
        agentAndSessionPromise,
        instructionsPromise,
        routingPromise,
        scopedOverlayPromise,
        turnContextOverlayPromise,
      ]);

      fxAgent = resolvedAgent;
      fxSessionId = resolvedSessionId;
      runRecord.fxSessionId = fxSessionId;
      instructions = resolvedInstructions;
      routingDecision = resolvedRouting;
      scopedOverlay = resolvedScopedOverlay;
      dynamicTurnOverlay = resolvedTurnContextOverlay;
      if (routingDecision) {
        activeModel = routingDecision.targetModel;
      }

      // Proactive Hermes/OpenClaw-aligned epoch compaction & rotation before starting the turn.
      if (this.options.maybePrepareCleanEpoch && !setupAbortController.signal.aborted) {
        try {
          const proactivePrep = await this.options.maybePrepareCleanEpoch(sessionId, 'proactive', {
            currentFxSessionId: fxSessionId,
            currentMessageId,
            providerId: config.providerId,
            model: activeModel,
            mintNewFxSessionId: () => fxAgent.newSessionId(),
          });
          if (proactivePrep?.rotated && proactivePrep.fxSessionId?.trim()) {
            fxSessionId = proactivePrep.fxSessionId.trim();
            this.fxSessionIds.set(sessionId, fxSessionId);
            runRecord.fxSessionId = fxSessionId;
            if (proactivePrep.instructions?.trim()) {
              instructions = proactivePrep.instructions;
            }
          }
        } catch {
          // Never block a user turn if proactive compaction preparation fails
        }
      }
    } catch (err) {
      setupAbortController.abort();
      const errorMsg = err instanceof Error ? err.message : String(err);
      await this.emit(sessionId, {
        type: 'turn.failed',
        turnId,
        messageId: currentMessageId,
        error: errorMsg,
      });
      await this.emit(sessionId, {
        type: 'session.updated',
        status: 'error',
      });
      return {
        sessionId,
        turnId,
        messageId: currentMessageId,
        text: '',
        thought: '',
        stopReason: 'error',
        error: errorMsg,
      };
    } finally {
      runRecord.abortController.signal.removeEventListener('abort', onRunAbort);
    }

    const effectiveEffortMode =
      routingDecision &&
      config.effortMode !== 'low' &&
      config.effortMode !== 'medium' &&
      config.effortMode !== 'high'
        ? routingDecision.effort
        : config.effortMode;

    let modelOptions: FxModelOptions = this.effortPolicy.resolveModelOptions({
      sessionId,
      providerId: config.providerId,
      model: activeModel,
      effortMode: effectiveEffortMode,
      promptText: params.text,
      background: params.background,
      imageCount: params.images?.length ?? 0,
    });

    this.emitQueued(sessionId, {
      type: 'session.updated',
      status: 'running',
    });
    this.emitQueued(sessionId, {
      type: 'turn.started',
      turnId,
      messageId: currentMessageId,
      mode: params.mode,
      provider: config.providerId,
      model: activeModel,
      ...(modelOptions.effort ? { effort: modelOptions.effort } : {}),
      ...(modelOptions.fast !== undefined ? { fast: modelOptions.fast } : {}),
      ...(routingDecision
        ? {
            routingSource: routingDecision.source,
            routingReason: routingDecision.reason,
          }
        : {}),
    });

    const overlayParts: string[] = [];
    if (scopedOverlay) overlayParts.push(scopedOverlay);
    if (dynamicTurnOverlay) overlayParts.push(dynamicTurnOverlay);
    const kernelOverlay = this.options.personalAgentKernel?.buildTurnPromptContext({
      sessionId,
      ownerInput: params.text,
      ownerMessageId: currentMessageId,
      origin: params.background ? 'background_proactive' : 'owner_direct',
    }).turnContextOverlay;
    if (kernelOverlay) overlayParts.push(kernelOverlay);
    const effectivePromptText =
      overlayParts.length > 0
        ? `<hi0_turn_context>\n${overlayParts.join('\n\n')}\n</hi0_turn_context>\n\n${params.text}`
        : params.text;
    const promptInput = buildPromptInput(effectivePromptText, params.images);
    const turnStartedAt = Date.now();
    runRecord.liveState.startedAt = turnStartedAt;
    runRecord.liveState.lastStreamActivityAt = turnStartedAt;

    const heartbeatIntervalMs =
      this.options.heartbeatIntervalMs === undefined
        ? DEFAULT_TURN_HEARTBEAT_INTERVAL_MS
        : Math.max(0, Math.floor(this.options.heartbeatIntervalMs));

    const formatHeartbeatDetail = (
      phase: ManagedTurnHeartbeatPhase,
      now: number,
      latestTool?: { toolName: string; inputPreview?: string; startedAt: number },
    ): string | undefined => {
      if (phase === 'executing_tool' && latestTool) {
        let live: ManagedLiveToolActivitySnapshot | null | undefined;
        try {
          const rawLive = this.options.getLiveToolActivity?.(sessionId, latestTool.toolName, {
            includeRecentFiles: false,
          });
          if (rawLive && typeof (rawLive as PromiseLike<unknown>).then === 'function') {
            live = null;
            void Promise.resolve(rawLive).catch(() => {});
          } else {
            live = rawLive as ManagedLiveToolActivitySnapshot | null | undefined;
          }
        } catch {
          live = null;
        }
        const parts: string[] = [];
        if (live?.phaseTitle?.trim()) {
          parts.push(live.phaseTitle.trim().slice(0, 80));
        } else {
          const toolSec = ((now - latestTool.startedAt) / 1000).toFixed(1);
          parts.push(`${latestTool.toolName} (${toolSec}s)`);
        }
        if (typeof live?.stdoutBytes === 'number' && live.stdoutBytes > 0) {
          parts.push(`${live.stdoutBytes} B stdout`);
        }
        if (live?.outputTail?.trim()) {
          const tailLines = live.outputTail
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          const lastLine = tailLines[tailLines.length - 1];
          if (lastLine) {
            parts.push(lastLine.length > 140 ? `${lastLine.slice(0, 139)}…` : lastLine);
          }
        } else if (!live?.phaseTitle?.trim() && latestTool.inputPreview?.trim()) {
          const cleanIn = latestTool.inputPreview.replace(/\s+/g, ' ').trim();
          parts.push(cleanIn.length > 100 ? `${cleanIn.slice(0, 99)}…` : cleanIn);
        }
        return parts.join(' · ');
      }

      if (phase === 'generating_tool') {
        return undefined;
      }

      const thoughtTail = runRecord.liveState.accumulatedThought.trim();
      if (thoughtTail) {
        const lines = thoughtTail
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          return lastLine.length > 140 ? `${lastLine.slice(0, 139)}…` : lastLine;
        }
      }
      return undefined;
    };

    let didEpochRecovery = false;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      let accumulatedText = '';
      let accumulatedThought = '';
      let hadToolSinceLastText = false;
      let hadToolSinceLastThought = false;
      let hadToolError = false;
      let emittedStreamActivity = false;
      let emittedVisibleText = false;
      let pendingRefusalProbe = '';
      let suppressedLibfxRefusal = false;
      const toolStartTimes = new Map<string, number>();

      this.latestGoogleErrorByTurn.delete(turnId);
      runRecord.liveState.accumulatedText = '';
      runRecord.liveState.accumulatedThought = '';
      runRecord.liveState.hadTextSinceBoundary = false;
      runRecord.liveState.activeTools.clear();
      runRecord.liveState.completedTools = [];
      runRecord.liveState.executedToolSteps = 0;
      runRecord.liveState.inTurnSpendUsd = 0;
      runRecord.liveState.lastStreamActivityAt = Date.now();

      let attemptActive = true;
      let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

      try {
        const preTurnGate = await this.checkAndEnforceBudgetCap(
          sessionId,
          runRecord.abortController.signal,
        );
        if (!preTurnGate.allowed) {
          await this.emit(sessionId, {
            type: 'turn.completed',
            turnId,
            messageId: currentMessageId,
            text: accumulatedText,
            stopReason: 'cancelled',
          });
          await this.emit(sessionId, {
            type: 'session.updated',
            status: 'cancelled',
          });
          return {
            sessionId,
            turnId,
            messageId: currentMessageId,
            text: accumulatedText,
            thought: accumulatedThought,
            stopReason: 'cancelled',
          };
        }

        if (heartbeatIntervalMs > 0) {
          const silenceThresholdMs = Math.max(10, heartbeatIntervalMs - 25);
          heartbeatTimer = setInterval(() => {
            if (
              !attemptActive ||
              runRecord.cancelled ||
              runRecord.abortController.signal.aborted
            ) {
              return;
            }
            if (this.getPendingQuestion(sessionId)) {
              return;
            }
            const now = Date.now();
            if (now - runRecord.liveState.lastStreamActivityAt < silenceThresholdMs) {
              return;
            }
            const activeList = [...runRecord.liveState.activeTools.values()];
            const latestTool =
              activeList.length > 0 ? activeList[activeList.length - 1] : undefined;
            const phase: ManagedTurnHeartbeatPhase = latestTool
              ? 'executing_tool'
              : runRecord.liveState.hadTextSinceBoundary
                ? 'generating_tool'
                : 'thinking';
            const detail = formatHeartbeatDetail(phase, now, latestTool);
            void this.emit(sessionId, {
              type: 'turn.heartbeat',
              turnId,
              phase,
              elapsedMs: Math.max(0, now - turnStartedAt),
              ...(latestTool ? { activeToolName: latestTool.toolName } : {}),
              ...(detail ? { detail } : {}),
            }).catch(() => {});
          }, heartbeatIntervalMs);
          heartbeatTimer.unref?.();
        }
        if (isNativeGoogle) {
          this.activeGoogleWireModels.set(turnId, {
            model: activeModel,
            startedAt: Date.now(),
          });
        }
        const sessionModelOptions: FxModelOptions = isNativeGoogle
          ? {
              ...modelOptions,
              id: resolveLibfxGoogleModelId(modelOptions.id ?? activeModel),
            }
          : modelOptions;
        const fxSession = fxAgent.session(fxSessionId, {
          model: sessionModelOptions,
          instructions,
          context: { hi0SessionId: sessionId },
        });
        runRecord.fxSession = fxSession;

        const emitVisibleTextDelta = (delta: string) => {
          if (!delta) return;
          emittedStreamActivity = true;
          emittedVisibleText = true;
          runRecord.liveState.lastStreamActivityAt = Date.now();
          runRecord.liveState.hadTextSinceBoundary = true;
          let effectiveDelta = delta;
          if (hadToolSinceLastText && effectiveDelta.length > 0) {
            if (
              accumulatedText.trim().length > 0 &&
              !accumulatedText.endsWith('\n\n') &&
              !effectiveDelta.startsWith('\n\n')
            ) {
              const sep =
                accumulatedText.endsWith('\n') || effectiveDelta.startsWith('\n')
                  ? '\n'
                  : '\n\n';
              effectiveDelta = sep + effectiveDelta;
            }
            hadToolSinceLastText = false;
          }
          accumulatedText += effectiveDelta;
          runRecord.liveState.accumulatedText = accumulatedText;
          this.emitQueued(sessionId, {
            type: 'text.delta',
            turnId,
            messageId: currentMessageId,
            delta: effectiveDelta,
          });
        };

        const result = await this.googleTurnContextStorage.run(
          { model: activeModel, turnId },
          async () => {
            const fxTurn = fxSession.prompt(promptInput, {
              messageId: currentMessageId,
              signal: runRecord.abortController.signal,
            });

            // Flush any steers that arrived during the brief async setup window.
            for (const buffered of drainBufferedSteers()) {
              fxSession
                .steer(
                  buffered.text,
                  buffered.messageId ? { messageId: buffered.messageId } : undefined,
                )
                .then(buffered.resolve, buffered.reject);
            }

            for await (const ev of fxTurn) {
              if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
                if (suppressedLibfxRefusal) {
                  continue;
                }
                if (!emittedVisibleText) {
                  const candidate = pendingRefusalProbe + ev.delta;
                  if (isConfirmedLibfxRefusalText(candidate)) {
                    suppressedLibfxRefusal = true;
                    pendingRefusalProbe = '';
                    continue;
                  }
                  if (isPotentialLibfxRefusalPrefix(candidate)) {
                    pendingRefusalProbe = candidate;
                    continue;
                  }
                  pendingRefusalProbe = '';
                  emitVisibleTextDelta(candidate);
                } else {
                  emitVisibleTextDelta(ev.delta);
                }
              } else if (ev.type === 'reasoning_delta' && typeof ev.delta === 'string') {
              emittedStreamActivity = true;
              runRecord.liveState.lastStreamActivityAt = Date.now();
              let effectiveThoughtDelta = ev.delta;
              if (hadToolSinceLastThought && effectiveThoughtDelta.length > 0) {
                if (
                  accumulatedThought.trim().length > 0 &&
                  !accumulatedThought.endsWith('\n\n') &&
                  !effectiveThoughtDelta.startsWith('\n\n')
                ) {
                  const sep =
                    accumulatedThought.endsWith('\n') || effectiveThoughtDelta.startsWith('\n')
                      ? '\n'
                      : '\n\n';
                  effectiveThoughtDelta = sep + effectiveThoughtDelta;
                }
                hadToolSinceLastThought = false;
              }
              accumulatedThought += effectiveThoughtDelta;
              runRecord.liveState.accumulatedThought = accumulatedThought;
              this.emitQueued(sessionId, {
                type: 'thought.delta',
                turnId,
                messageId: currentMessageId,
                delta: effectiveThoughtDelta,
              });
            } else if (ev.type === 'tool_start') {
              emittedStreamActivity = true;
              hadToolSinceLastText = true;
              hadToolSinceLastThought = true;
              const startedAtNow = Date.now();
              runRecord.liveState.lastStreamActivityAt = startedAtNow;
              runRecord.liveState.hadTextSinceBoundary = false;
              toolStartTimes.set(ev.id, startedAtNow);
              const inputPreview = ev.inputTruncated
                ? truncatePreview(ev.inputPreview)
                : truncatePreview(ev.input);
              runRecord.liveState.activeTools.set(ev.id, {
                callId: ev.id,
                toolName: ev.name,
                ...(inputPreview ? { inputPreview } : {}),
                startedAt: startedAtNow,
              });
              await this.emit(sessionId, {
                type: 'tool.started',
                turnId,
                callId: ev.id,
                toolName: ev.name,
                ...(inputPreview ? { inputPreview } : {}),
              });
            } else if (ev.type === 'tool_end') {
              emittedStreamActivity = true;
              const endedAtNow = Date.now();
              runRecord.liveState.lastStreamActivityAt = endedAtNow;
              runRecord.liveState.hadTextSinceBoundary = false;
              runRecord.liveState.activeTools.delete(ev.id);
              const startedAt = toolStartTimes.get(ev.id) ?? endedAtNow;
              toolStartTimes.delete(ev.id);
              const durationMs = Math.max(0, endedAtNow - startedAt);
              this.effortPolicy.recordToolOutcome(sessionId, ev.isError);
              if (ev.isError) hadToolError = true;
              const outputPreview = truncatePreview(ev.content);
              runRecord.liveState.completedTools.push({
                callId: ev.id,
                toolName: ev.name,
                isError: ev.isError,
                durationMs,
                ...(outputPreview ? { outputPreview } : {}),
              });
              await this.emit(sessionId, {
                type: 'tool.completed',
                turnId,
                callId: ev.id,
                toolName: ev.name,
                isError: ev.isError,
                ...(outputPreview ? { outputPreview } : {}),
                durationMs,
              });
            } else {
              const maybeUsage = (ev as { usage?: ManagedTurnUsage }).usage;
              if (maybeUsage) {
                const stepUsage = normalizeFxUsageToManagedUsage(maybeUsage);
                const stepUsd = stepUsage
                  ? estimateUsageCostUsd(config.providerId, activeModel, stepUsage)
                  : null;
                if (typeof stepUsd === 'number' && Number.isFinite(stepUsd) && stepUsd > 0) {
                  runRecord.liveState.inTurnSpendUsd += stepUsd;
                }
              }
            }
          }

          return await fxTurn.result;
        },
        );

        const capturedGoogleError = this.latestGoogleErrorByTurn.get(turnId);

        // Flush any buffered prefix probe only if the turn ended normally (not a libfx refusal).
        if (
          !suppressedLibfxRefusal &&
          pendingRefusalProbe.length > 0 &&
          result.stopReason !== 'refused' &&
          result.stopReason !== 'error'
        ) {
          emitVisibleTextDelta(pendingRefusalProbe);
          pendingRefusalProbe = '';
        }

        // OpenClaw/Hermes-aligned reactive self-healing for `content_blocked` / `context_overflow` /
        // `libfx` internal refusal notices: never leak raw `"so fx sent it again"` text into the
        // conversation; rotate to a clean compacted/sanitized `fxSessionId` and retry once.
        const isProviderRefusalOrOverflow =
          !emittedVisibleText &&
          !runRecord.cancelled &&
          !runRecord.abortController.signal.aborted &&
          (suppressedLibfxRefusal ||
            result.stopReason === 'refused' ||
            (result.stopReason === 'error' &&
              (capturedGoogleError?.kind === 'content_blocked' ||
                capturedGoogleError?.kind === 'context_overflow')));

        if (isProviderRefusalOrOverflow) {
          const recoveryReason: 'content_blocked' | 'context_overflow' =
            capturedGoogleError?.kind === 'context_overflow'
              ? 'context_overflow'
              : 'content_blocked';
          const hasToolActivity =
            runRecord.liveState.activeTools.size > 0 ||
            runRecord.liveState.completedTools.length > 0;
          const canRotateCleanEpoch =
            !emittedVisibleText && !emittedStreamActivity && !hasToolActivity;

          if (
            canRotateCleanEpoch &&
            !didEpochRecovery &&
            attempt < 2 &&
            this.options.maybePrepareCleanEpoch
          ) {
            didEpochRecovery = true;
            try {
              const recoveryPrep = await this.options.maybePrepareCleanEpoch(
                sessionId,
                recoveryReason,
                {
                  currentFxSessionId: fxSessionId,
                  currentMessageId,
                  providerId: config.providerId,
                  model: activeModel,
                  mintNewFxSessionId: () => fxAgent.newSessionId(),
                },
              );
              if (recoveryPrep?.rotated && recoveryPrep.fxSessionId?.trim()) {
                fxSessionId = recoveryPrep.fxSessionId.trim();
                this.fxSessionIds.set(sessionId, fxSessionId);
                runRecord.fxSessionId = fxSessionId;
                if (recoveryPrep.instructions?.trim()) {
                  instructions = recoveryPrep.instructions;
                }
                currentMessageId = `msg_${randomUUID().replace(/-/g, '')}`;
                runRecord.messageId = currentMessageId;
                continue;
              }
            } catch {
              // Fall through to clean structured error below
            }
          }

          const formattedRefusal = formatProviderRefusalError(
            capturedGoogleError,
            result.error?.message || pendingRefusalProbe,
            { hasToolActivity },
          );
          const normalizedRefusalUsage = normalizeFxUsageToManagedUsage(result.usage);
          await this.emit(sessionId, {
            type: 'turn.failed',
            turnId,
            messageId: currentMessageId,
            error: formattedRefusal.message,
            code: formattedRefusal.code,
            ...(normalizedRefusalUsage ? { usage: normalizedRefusalUsage } : {}),
          });
          await this.emit(sessionId, {
            type: 'session.updated',
            status: 'error',
          });
          return {
            sessionId,
            turnId,
            messageId: currentMessageId,
            text: '',
            thought: accumulatedThought,
            stopReason: 'error',
            usage: normalizedRefusalUsage,
            error: formattedRefusal.message,
            errorCode: formattedRefusal.code,
          };
        }

        // Transparent capability downgrade retry for `LIBFX_MODEL_UNSUPPORTED_FAST` / `LIBFX_MODEL_UNSUPPORTED_EFFORT`
        if (
          result.stopReason === 'error' &&
          !emittedStreamActivity &&
          runRecord.liveState.activeTools.size === 0 &&
          runRecord.liveState.completedTools.length === 0 &&
          isUnsupportedModelCapabilityCode(result.error?.code)
        ) {
          const downgraded = this.effortPolicy.recordUnsupportedCapability(
            config.providerId,
            activeModel,
            modelOptions,
            result.error?.code,
          );
          if (downgraded) {
            modelOptions = downgraded;
            currentMessageId = `msg_${randomUUID().replace(/-/g, '')}`;
            runRecord.messageId = currentMessageId;
            continue;
          }
        }

        // Cascading tier escalation (`gemini-helium -> gemini-4-neon -> gemini-4-carbon`) when an
        // Official Google routed turn fails before any stream or tool activity (excluding auth/permission errors).
        if (
          useGoogleRouter &&
          result.stopReason === 'error' &&
          attempt < 2 &&
          !emittedStreamActivity &&
          accumulatedText.length === 0 &&
          runRecord.liveState.activeTools.size === 0 &&
          runRecord.liveState.completedTools.length === 0 &&
          !runRecord.cancelled &&
          !runRecord.abortController.signal.aborted &&
          !/api\s*key|unauthorized|unauthenticated|permission|401|403/i.test(
            result.error?.message ?? '',
          )
        ) {
          const escalatedModel = this.decisionRouter.tryEscalateToModel(activeModel);
          if (escalatedModel) {
            const backoffDelayMs = this.computeTierEscalationBackoffMs(attempt);
            if (backoffDelayMs > 0) {
              await this.sleepWithAbort(backoffDelayMs, runRecord.abortController.signal);
            }
            activeModel = escalatedModel;
            modelOptions = this.effortPolicy.resolveModelOptions({
              sessionId,
              providerId: config.providerId,
              model: activeModel,
              effortMode: activeModel === GOOGLE_ROUTED_DEEP_MODEL ? 'high' : 'medium',
              promptText: params.text,
              background: params.background,
              imageCount: params.images?.length ?? 0,
            });
            currentMessageId = `msg_${randomUUID().replace(/-/g, '')}`;
            runRecord.messageId = currentMessageId;
            continue;
          }
        }

        this.effortPolicy.recordTurnCompleted(sessionId, {
          hadToolError,
          usedEffort: modelOptions.effort,
        });
        if (useGoogleRouter) {
          this.decisionRouter.recordTurnOutcome(sessionId, {
            userPrompt: params.text,
            assistantReply: accumulatedText,
            model: activeModel,
            effort: modelOptions.effort,
            toolCallsCount: runRecord.liveState.completedTools.length,
            hadToolError: hadToolError || result.stopReason === 'error',
          });
        }

        const normalizedTurnUsage = normalizeFxUsageToManagedUsage(result.usage);

        if (result.stopReason === 'error') {
          const errMessage = result.error?.message || 'Agent turn failed.';
          const errCode = result.error?.code !== undefined ? String(result.error.code) : undefined;
          await this.emit(sessionId, {
            type: 'turn.failed',
            turnId,
            messageId: currentMessageId,
            error: errMessage,
            ...(errCode ? { code: errCode } : {}),
            ...(normalizedTurnUsage ? { usage: normalizedTurnUsage } : {}),
          });
          await this.emit(sessionId, {
            type: 'session.updated',
            status: 'error',
          });
          return {
            sessionId,
            turnId,
            messageId: currentMessageId,
            text: accumulatedText,
            thought: accumulatedThought,
            stopReason: 'error',
            usage: normalizedTurnUsage,
            error: errMessage,
            ...(errCode ? { errorCode: errCode } : {}),
          };
        }

        const wasCancelled =
          runRecord.cancelled ||
          runRecord.abortController.signal.aborted ||
          result.stopReason === 'cancelled';
        const finalStopReason = wasCancelled ? 'cancelled' : result.stopReason;
        const finalText = this.options.personalAgentKernel
          ? this.options.personalAgentKernel.finalizeDriverTurn({
              sessionId, turnId, replyText: accumulatedText, succeeded: !wasCancelled,
              providerId: config.providerId, modelId: activeModel, usage: normalizedTurnUsage,
              channel: params.background ? 'proactive' : 'interactive',
            }).text
          : accumulatedText;

        await this.emit(sessionId, {
          type: 'turn.completed',
          turnId,
          messageId: currentMessageId,
          text: finalText,
          ...(accumulatedThought ? { thought: accumulatedThought } : {}),
          stopReason: finalStopReason,
          ...(normalizedTurnUsage ? { usage: normalizedTurnUsage } : {}),
        });
        await this.emit(sessionId, {
          type: 'session.updated',
          status: wasCancelled ? 'cancelled' : 'idle',
        });

        return {
          sessionId,
          turnId,
          messageId: currentMessageId,
          text: finalText,
          thought: accumulatedThought,
          stopReason: finalStopReason,
          usage: normalizedTurnUsage,
        };
      } catch (err) {
        const errCode =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (
          !emittedStreamActivity &&
          runRecord.liveState.activeTools.size === 0 &&
          runRecord.liveState.completedTools.length === 0 &&
          isUnsupportedModelCapabilityCode(errCode)
        ) {
          const downgraded = this.effortPolicy.recordUnsupportedCapability(
            config.providerId,
            activeModel,
            modelOptions,
            errCode,
          );
          if (downgraded) {
            modelOptions = downgraded;
            currentMessageId = `msg_${randomUUID().replace(/-/g, '')}`;
            runRecord.messageId = currentMessageId;
            continue;
          }
        }

        if (runRecord.cancelled || runRecord.abortController.signal.aborted) {
          await this.emit(sessionId, {
            type: 'turn.completed',
            turnId,
            messageId: currentMessageId,
            text: accumulatedText,
            ...(accumulatedThought ? { thought: accumulatedThought } : {}),
            stopReason: 'cancelled',
          });
          await this.emit(sessionId, {
            type: 'session.updated',
            status: 'cancelled',
          });
          return {
            sessionId,
            turnId,
            messageId: currentMessageId,
            text: accumulatedText,
            thought: accumulatedThought,
            stopReason: 'cancelled',
          };
        }

        const errorMsg = err instanceof Error ? err.message : String(err);
        await this.emit(sessionId, {
          type: 'turn.failed',
          turnId,
          messageId: currentMessageId,
          error: errorMsg,
          ...(errCode !== undefined ? { code: String(errCode) } : {}),
        });
        await this.emit(sessionId, {
          type: 'session.updated',
          status: 'error',
        });
        return {
          sessionId,
          turnId,
          messageId: currentMessageId,
          text: accumulatedText,
          thought: accumulatedThought,
          stopReason: errorMsg ? 'error' : 'error',
          error: errorMsg,
          ...(errCode !== undefined ? { errorCode: String(errCode) } : {}),
        };
      } finally {
        this.activeGoogleWireModels.delete(turnId);
        this.latestGoogleErrorByTurn.delete(turnId);
        attemptActive = false;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
      }
    }

    const exhaustedError = `Failed to negotiate compatible model options for "${activeModel}".`;
    await this.emit(sessionId, {
      type: 'turn.failed',
      turnId,
      messageId: currentMessageId,
      error: exhaustedError,
    });
    await this.emit(sessionId, {
      type: 'session.updated',
      status: 'error',
    });
    return {
      sessionId,
      turnId,
      messageId: currentMessageId,
      text: '',
      thought: '',
      stopReason: 'error',
      error: exhaustedError,
    };
    } finally {
      turnExited = true;
      if (acquiredAgent) {
        const toRelease = acquiredAgent;
        acquiredAgent = null;
        this.releaseAgent(toRelease);
      }
    }
  }

  private cancelQueuedFollowups(sessionId: string): void {
    const queued = this.followupQueues.get(sessionId);
    if (!queued) {
      return;
    }
    this.followupQueues.delete(sessionId);
    for (const item of queued) {
      item.resolve({
        sessionId,
        turnId: `turn_cancelled_${randomUUID().slice(0, 8)}`,
        messageId: item.messageId,
        text: '',
        thought: '',
        stopReason: 'cancelled',
      });
    }
  }

  async cancelSession(sessionId: string): Promise<boolean> {
    this.dismissPendingQuestionsForSession(sessionId, 'cancelled');
    this.cancelQueuedFollowups(sessionId);

    const active = this.activeRuns.get(sessionId);
    if (!active) {
      return false;
    }

    active.cancelled = true;
    active.abortController.abort();
    await active.fxSession.cancel().catch(() => {});
    return true;
  }

  hasActiveRuns(): boolean {
    return this.activeRuns.size > 0;
  }

  resetForRestore(): void {
    this.fxSessionIds.clear();
    this.followupQueues.clear();
    this.activeTurnIds.clear();
    this.latestGoogleErrorByTurn.clear();
    this.activeGoogleWireModels.clear();
    for (const [questionId, pending] of this.pendingQuestions.entries()) {
      this.pendingQuestions.delete(questionId);
      pending.resolve({ action: 'declined', answers: {} });
    }
  }

  async close(): Promise<void> {
    this.unsubscribeOAuth?.();
    for (const sessionId of [...this.activeRuns.keys()]) {
      await this.cancelSession(sessionId);
    }
    if (this.sessionEmitChains.size > 0) {
      await Promise.allSettled([...this.sessionEmitChains.values()]);
    }
    await this.runWithAgentSwitchLock(async () => {
      const agentsToClose = new Set<FxAgent>();
      if (this.fxAgent) {
        agentsToClose.add(this.fxAgent);
        this.fxAgent = null;
        this.currentAgentSignature = null;
      }
      for (const agent of this.retiringAgents) {
        agentsToClose.add(agent);
      }
      for (const agent of this.agentActiveRunCounts.keys()) {
        agentsToClose.add(agent);
      }
      this.retiringAgents.clear();
      this.agentActiveRunCounts.clear();
      if (agentsToClose.size > 0) {
        await Promise.all(Array.from(agentsToClose, (agent) => this.closeAgentOnce(agent)));
      }
    });
  }
}
