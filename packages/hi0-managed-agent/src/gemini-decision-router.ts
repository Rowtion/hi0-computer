import type { FxFetch } from 'libfx';
import type { ManagedModelRoutingMode, ManagedProviderId } from './types.js';

export type { ManagedModelRoutingMode };

export const GEMINI_DECISION_PRIMARY_MODEL = 'gemini-decision-2';
export const GEMINI_DECISION_FALLBACK_MODEL = 'gemini-decision-1';

export const GOOGLE_ROUTED_FAST_MODEL = 'gemini-helium';
export const GOOGLE_ROUTED_FRONTIER_MODEL = 'gemini-4-neon';
export const GOOGLE_ROUTED_DEEP_MODEL = 'gemini-4-carbon';

export type GoogleRoutedWorkerModel =
  | typeof GOOGLE_ROUTED_FAST_MODEL
  | typeof GOOGLE_ROUTED_FRONTIER_MODEL
  | typeof GOOGLE_ROUTED_DEEP_MODEL;

export const GOOGLE_AUTO_ROUTING_MODEL_ALIASES: ReadonlySet<string> = new Set([
  'auto',
  'hi0-auto',
  'hi0-google-auto',
  'gemini-auto',
]);

const DEFAULT_DECISION_TIMEOUT_MS = 450;
const MIN_FALLBACK_BUDGET_MS = 200;
const DEFAULT_ENDPOINT_COOLDOWN_MS = 30_000;
const DEFAULT_ENDPOINT_FAILURE_THRESHOLD = 3;
const DEFAULT_CARBON_WINDOW_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_CARBON_TURNS_PER_WINDOW = 12;
const MAX_TRACKED_SESSIONS = 128;
const MAX_RECENT_TURNS_PER_SESSION = 3;
const MAX_TURN_SNIPPET_CHARS = 280;
const MAX_CURRENT_PROMPT_CHARS = 2_800;

export interface GeminiNoulSignal {
  noul: number;
  confidence: number;
}

export interface GeminiDecisionRouterSignals {
  needsFrontierModel: GeminiNoulSignal;
  needsDeepThinkingEffort: GeminiNoulSignal;
  explicitDeepOrAuditIntent: GeminiNoulSignal;
  userCorrectionOrRetrySignal: GeminiNoulSignal;
}

export type GeminiRoutingReason =
  | 'fast_default'
  | 'frontier_complexity'
  | 'uncertainty_escalation'
  | 'session_continuation'
  | 'explicit_deep_audit'
  | 'user_correction_escalation'
  | 'tool_error_escalation';

export interface GeminiRoutingDecision {
  targetModel: GoogleRoutedWorkerModel;
  effort: 'low' | 'medium' | 'high';
  reason: GeminiRoutingReason;
  carbonCappedByFairUse: boolean;
  escalatedFromErrorsOrCorrection: boolean;
  source: 'decisions_api' | 'local_fast_path' | 'heuristic_fallback';
  decisionModelUsed?: string;
  latencyMs: number;
  inputTokens?: number;
  signals: GeminiDecisionRouterSignals;
}

export interface SessionRoutingTurnSummary {
  userSnippet: string;
  assistantSnippet?: string;
  model: GoogleRoutedWorkerModel;
  effort?: string;
  toolCallsCount: number;
  hadToolError: boolean;
}

interface SessionRoutingLedger {
  lastModel: GoogleRoutedWorkerModel;
  lastEffort?: string;
  lastToolCallsCount: number;
  lastHadToolError: boolean;
  recentTurns: SessionRoutingTurnSummary[];
  updatedAt: number;
}

export interface RecordRoutedTurnOutcomeInput {
  userPrompt: string;
  assistantReply?: string;
  model: string;
  effort?: string;
  toolCallsCount?: number;
  hadToolError?: boolean;
}

export interface GeminiDecisionRouterOptions {
  fetchImpl?: typeof fetch | FxFetch;
  /** Total per-turn router timeout budget in ms across attempts (defaults to `450` ms). */
  timeoutMs?: number;
  /** Rolling fair-use window duration for `gemini-4-carbon` turns (defaults to `24h`). */
  carbonWindowMs?: number;
  /** Maximum `gemini-4-carbon` turns allowed per rolling window (defaults to `12`). */
  maxCarbonTurnsPerWindow?: number;
  /** Injectable clock for deterministic fair-use unit tests. */
  now?: () => number;
}

export interface RouteGoogleTurnInput {
  sessionId?: string;
  apiKey: string;
  baseUrl?: string;
  promptText: string;
  imageCount?: number;
  background?: boolean;
  consecutiveToolErrors?: number;
  /** Optional fair-use bucket key (e.g. account ID); defaults to `'default'`. */
  fairUseBucket?: string;
  signal?: AbortSignal;
}

interface DecisionNoulQuestionSpec {
  type: 'noul';
  instructions: string;
  criteria: {
    true_description: string;
    false_description: string;
  };
}

/**
 * 4 domain-general routing signals evaluated in a single `POST /v1beta/decisions` forward pass
 * (`gemini-decision-2`, `$0.10 / 1M` input tokens, `0` output tokens).
 *
 * Modeled on production real-time routers (GPT-5 Real-Time Router, Cursor Auto, Claude Code
 * role/advisor escalation, and RouteLLM confidence calibration):
 * - Zero problem-specific keyword blacklists.
 * - Zero per-turn `system_instruction` mutation (preserving multi-turn Prefix/KV Cache 100%).
 * - Context-aware over `[Session Context] + [Current User Message]` so short continuations
 *   (e.g. "继续", "按方案二改") keep task momentum and user pushback ("不对，还是报错") escalates tier.
 */
const ROUTER_QUESTIONS: Record<string, DecisionNoulQuestionSpec> = {
  needs_frontier_model: {
    type: 'noul',
    instructions:
      'Given the session context and the current user message, does handling this turn well require a frontier reasoning and coding model rather than a fast everyday model?',
    criteria: {
      true_description:
        'Multi-step research or cross-source synthesis/comparison, non-trivial software engineering, debugging, or refactoring, mathematical/scientific analysis, designing a rich interactive visual application or multi-metric dashboard, or continuing an active complex technical task from recent turns.',
      false_description:
        'Everyday conversation, simple Q&A, translation, short rewriting, single-fact lookup (e.g. weather, time, price), opening a website or app, desktop/system settings changes, straightforward single-step file/shell operations, or switching from an earlier complex task to a new simple request.',
    },
  },
  needs_deep_thinking_effort: {
    type: 'noul',
    instructions:
      'Does this turn warrant a high deliberative thinking budget because it poses a well-defined problem with strict formal or multi-component constraints, rather than an interactive, open-ended, or ill-posed request?',
    criteria: {
      true_description:
        'A well-posed problem with verifiable formal constraints requiring deep step-by-step deduction: subtle concurrency/deadlock root-cause diagnosis, multi-file architectural invariants, security vulnerability analysis, or a well-posed formal mathematical/algorithmic derivation.',
      false_description:
        'Routine chat, web search/synthesis, UI/app creation, standard code edits, OR broad open-ended, philosophical, paradoxical, or famously open/unsolvable prompts where prolonged internal chain-of-thought search cannot converge to a closed proof and a direct candid answer is optimal.',
    },
  },
  explicit_deep_or_audit_intent: {
    type: 'noul',
    instructions:
      'Is the user explicitly requesting exhaustive depth, formal security or architecture auditing across a system, or explicitly instructing the assistant to think deeply / verify every edge case thoroughly?',
    criteria: {
      true_description:
        'User explicitly asks for maximum reasoning depth or exhaustive verification (e.g. "think deeply", "深度思考", "彻底穷尽排查", "full security/concurrency audit", "rigorously verify every invariant") on a substantive technical or formal task.',
      false_description:
        'Standard task phrasing without an explicit demand for exhaustive deep-audit compute.',
    },
  },
  user_correction_or_retry_signal: {
    type: 'noul',
    instructions:
      'Based on the session context and current message, is the user signaling that the previous assistant attempt was wrong, incomplete, broken, or failed to resolve the problem?',
    criteria: {
      true_description:
        'User is pushing back on, correcting, or reporting failure of the assistant’s prior response on the ongoing task (e.g. "that still deadlocks", "wrong", "不对，还是报错", "重新仔细查").',
      false_description:
        'First turn of a session, a normal forward continuation ("continue", "now do step 2"), positive acknowledgment, or a brand-new topic.',
    },
  },
};

const HEURISTIC_EXPLICIT_DEEP_RE =
  /(?:深度思考|深入思考|穷尽排查|全面安全审计|形式化验证|彻底排查|\b(?:think\s+deeply|think\s+hard|exhaustive\s+(?:security\s+)?audit|formal\s+verification|thorough\s+root[-\s]*cause)\b)/i;

const HEURISTIC_USER_CORRECTION_RE =
  /^(?:不对|错了|还是不行|还是报错|依然报错|没修好|有问题|重来|重新排查|\b(?:no[,\s]+that(?:'s|\s+is)\s+(?:wrong|broken)|still\s+(?:broken|failing|deadlocking|crashing)|didn't\s+work|try\s+again)\b)/i;

const HEURISTIC_SHORT_CONTINUATION_RE =
  /^(?:继续|接着写|展开说说|详细说说|按(?:照)?(?:方案|第)[一二三123]|下一步|改吧|落地吧|\b(?:continue|go\s+ahead|proceed|expand\s+on\s+that|do\s+option\s+[123]|next\s+step)\b)/i;

const FAST_PATH_SHORT_CONTINUATION_RE =
  /^(?:继续|接着写|展开说说|详细说说|按(?:照)?(?:方案|第)[一二三123](?:改|写|来|做|实现)?|下一步|改吧|落地吧|continue|go\s+ahead|proceed|expand\s+on\s+that|do\s+option\s+[123]|next\s+step)[\s.!?。！？~～]*$/i;

const FAST_PATH_TRIVIAL_PROMPT_RE =
  /^(?:你好|您好|嗨|哈喽|早安|早上好|下午好|晚上好|晚安|谢谢(?:你|啦|了)?|感谢|多谢|好的|好哒|好滴|收到|明白|知道了|没问题|再见|拜拜|在吗|在么|ping|hi|hello|hey|hi\s+there|hello\s+there|good\s+(?:morning|afternoon|evening|night)|how\s+are\s+you|thanks?(?:\s+you)?|thx|ty|ok|okay|got\s+it|sounds\s+good|sure|bye|goodbye|see\s+you)[\s!！?？.。,，~～]*$/i;

const STRUCTURAL_CODE_FENCE_RE = /```[\s\S]{80,}```/;
const STRUCTURAL_STACK_TRACE_RE = /(?:Error:|Exception:|Traceback|at\s+\S+\s+\([^)]+:\d+:\d+\))/;
const STRUCTURAL_LONG_PROMPT_MIN_CHARS = 480;
const STRUCTURAL_MULTI_IMAGE_MIN_COUNT = 2;

function hasCodeFenceOrStackTrace(cleanPrompt: string): boolean {
  return STRUCTURAL_CODE_FENCE_RE.test(cleanPrompt) || STRUCTURAL_STACK_TRACE_RE.test(cleanPrompt);
}

function hasStructuralFrontierSignal(cleanPrompt: string, imageCount: number): boolean {
  return (
    hasCodeFenceOrStackTrace(cleanPrompt) ||
    cleanPrompt.length >= STRUCTURAL_LONG_PROMPT_MIN_CHARS ||
    imageCount >= STRUCTURAL_MULTI_IMAGE_MIN_COUNT
  );
}

export const GEMINI_PUBLIC_FALLBACK_MODEL = 'gemini-2.5-pro';
const GEMINI_PUBLIC_FAST_FALLBACK_MODEL = 'gemini-2.5-flash';

const MODERN_GOOGLE_STACK_RE = /^(?:gemini-helium|gemini-4-[a-z0-9-]+)\b/i;
const GEMINI_3_FAMILY_RE = /^gemini-3(?:\.|-|\b)/i;
const EXCLUDED_PUBLIC_GEMINI_MODEL_RE =
  /(?:-tts\b|embedding|imagen|veo|-live\b|^gemini-aqa\b|robotics|lyria|genie|nano-banana|native-audio|computer-use)/i;

export type GeminiAuxiliaryRole =
  | 'voice_grounding'
  | 'web_search'
  | 'compaction'
  | 'ui_synthesis';

export interface GeminiAuxiliaryModelCandidate {
  readonly model: string;
  readonly supportsThinkingLevel: boolean;
  readonly thinkingLevel?: 'MINIMAL' | 'LOW';
  readonly isInternalGoogleStack: boolean;
}

export interface ResolvedAuxiliaryGeminiModels {
  readonly role: GeminiAuxiliaryRole;
  readonly useInternalGoogleStack: boolean;
  readonly primary: GeminiAuxiliaryModelCandidate;
  readonly candidates: readonly GeminiAuxiliaryModelCandidate[];
  readonly fallbackOnNotFound?: GeminiAuxiliaryModelCandidate;
}

export function hasModernGoogleStackModels(discoveredModels?: readonly string[]): boolean {
  if (!discoveredModels || discoveredModels.length === 0) {
    return false;
  }
  return discoveredModels.some((id) => MODERN_GOOGLE_STACK_RE.test(id.trim()));
}

function supportsGeminiThinkingLevel(model: string): boolean {
  const clean = model.trim();
  return MODERN_GOOGLE_STACK_RE.test(clean) || GEMINI_3_FAMILY_RE.test(clean);
}

function scorePublicGeminiChatModel(id: string): number {
  const lower = id.toLowerCase();
  if (/^gemini-3(?:\.\d+)?-pro\b/.test(lower)) return 0;
  if (/^gemini-3(?:\.\d+)?-flash(?!-lite)\b/.test(lower)) return 1;
  if (/^gemini-3\b|^gemini-3\./.test(lower)) return 2;
  if (/^gemini-2\.5-pro\b/.test(lower)) return 10;
  if (/^gemini-2\.5-flash(?!-lite)\b/.test(lower)) return 11;
  if (/^gemini-2\.5-flash-lite\b/.test(lower)) return 12;
  if (/^gemini-2\.5\b/.test(lower)) return 13;
  if (/^gemini-2\.0\b/.test(lower)) return 20;
  return 30;
}

function scorePublicGeminiFastModel(id: string, preferFlashLiteFirst: boolean): number {
  const lower = id.toLowerCase();
  if (/^gemini-3(?:\.\d+)?-flash-lite\b/.test(lower)) return preferFlashLiteFirst ? 0 : 1;
  if (/^gemini-3(?:\.\d+)?-flash(?!-lite)\b/.test(lower)) return preferFlashLiteFirst ? 1 : 0;
  if (/^gemini-2\.5-flash(?!-lite)\b/.test(lower)) return 10;
  if (/^gemini-2\.5-flash-lite\b/.test(lower)) return 11;
  if (/^gemini-3(?:\.\d+)?-pro\b/.test(lower)) return 15;
  if (/^gemini-2\.5-pro\b/.test(lower)) return 16;
  if (/^gemini-3\b|^gemini-3\./.test(lower)) return 18;
  if (/^gemini-2\.5\b/.test(lower)) return 19;
  if (/^gemini-2\.0-flash\b/.test(lower)) return 20;
  if (/^gemini-2\.0\b/.test(lower)) return 21;
  return 30;
}

function buildAuxiliaryCandidate(
  model: string,
  preferredThinkingLevel: 'MINIMAL' | 'LOW',
): GeminiAuxiliaryModelCandidate {
  const clean = model.trim();
  const isInternalGoogleStack = MODERN_GOOGLE_STACK_RE.test(clean);
  const supportsThinkingLevel = supportsGeminiThinkingLevel(clean);
  return {
    model: clean,
    supportsThinkingLevel,
    ...(supportsThinkingLevel ? { thinkingLevel: preferredThinkingLevel } : {}),
    isInternalGoogleStack,
  };
}

function listRankedPublicGeminiModels(
  cleanDiscovered: readonly string[],
  role: GeminiAuxiliaryRole,
): string[] {
  const seen = new Set<string>();
  const unique: Array<{ id: string; idx: number }> = [];
  for (let idx = 0; idx < cleanDiscovered.length; idx += 1) {
    const id = cleanDiscovered[idx]!;
    if (!/^gemini-/i.test(id) || EXCLUDED_PUBLIC_GEMINI_MODEL_RE.test(id)) {
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ id, idx });
  }
  unique.sort((a, b) => {
    const scoreA =
      role === 'ui_synthesis'
        ? scorePublicGeminiChatModel(a.id)
        : scorePublicGeminiFastModel(a.id, role === 'web_search');
    const scoreB =
      role === 'ui_synthesis'
        ? scorePublicGeminiChatModel(b.id)
        : scorePublicGeminiFastModel(b.id, role === 'web_search');
    const diff = scoreA - scoreB;
    return diff !== 0 ? diff : a.idx - b.idx;
  });
  return unique.map((item) => item.id);
}

/**
 * Shared role-aware Gemini model resolver for auxiliary Hub workloads (`voice_grounding`,
 * `web_search`, `compaction`, `ui_synthesis`).
 *
 * - Preserves internal Google-stack model priority and `thinkingLevel` settings whenever
 *   `hasModernGoogleStackModels(discoveredModels)` is `true`.
 * - Selects discovered public Gemini models with compatible request capabilities (omitting
 *   `thinkingLevel` for Gemini 2.5/2.0) when `discoveredModels` contains only public models.
 * - Provides safe public fallback candidates when `discoveredModels` is empty or stale.
 */
export function resolveAuxiliaryGeminiModels(input: {
  role: GeminiAuxiliaryRole;
  discoveredModels?: readonly string[];
}): ResolvedAuxiliaryGeminiModels {
  const { role } = input;
  const preferredThinking: 'MINIMAL' | 'LOW' =
    role === 'voice_grounding' || role === 'web_search' ? 'MINIMAL' : 'LOW';
  const publicDefaultModel =
    role === 'ui_synthesis' ? GEMINI_PUBLIC_FALLBACK_MODEL : GEMINI_PUBLIC_FAST_FALLBACK_MODEL;
  const publicDefaultCandidate = buildAuxiliaryCandidate(publicDefaultModel, preferredThinking);

  const cleanDiscovered = (input.discoveredModels ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !isGoogleAutoModelAlias(id));

  if (hasModernGoogleStackModels(cleanDiscovered)) {
    let candidates: GeminiAuxiliaryModelCandidate[];
    switch (role) {
      case 'voice_grounding':
        candidates = [buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'MINIMAL')];
        break;
      case 'web_search':
        candidates = [
          buildAuxiliaryCandidate('gemini-3.5-flash-lite', 'MINIMAL'),
          buildAuxiliaryCandidate('gemini-3.1-flash-lite', 'MINIMAL'),
          buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'LOW'),
        ];
        break;
      case 'compaction':
        candidates = [buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'LOW')];
        break;
      case 'ui_synthesis':
        candidates = [buildAuxiliaryCandidate(GOOGLE_ROUTED_DEEP_MODEL, 'LOW')];
        break;
    }
    return {
      role,
      useInternalGoogleStack: true,
      primary: candidates[0]!,
      candidates,
      fallbackOnNotFound: publicDefaultCandidate,
    };
  }

  if (cleanDiscovered.length > 0) {
    const ranked = listRankedPublicGeminiModels(cleanDiscovered, role);
    const selectedModels = ranked.length > 0 ? ranked.slice(0, 3) : [publicDefaultModel];
    const candidates = selectedModels.map((model) =>
      buildAuxiliaryCandidate(model, preferredThinking),
    );
    const primary = candidates[0]!;
    const fallbackCandidate =
      candidates.find((c) => c.model.toLowerCase() !== primary.model.toLowerCase()) ??
      (primary.model.toLowerCase() !== publicDefaultCandidate.model.toLowerCase()
        ? publicDefaultCandidate
        : undefined);
    return {
      role,
      useInternalGoogleStack: false,
      primary,
      candidates,
      ...(fallbackCandidate ? { fallbackOnNotFound: fallbackCandidate } : {}),
    };
  }

  // Empty / unknown discoveredModels (e.g. env-only GEMINI_API_KEY / GOOGLE_API_KEY):
  // - ui_synthesis returns a static provider config directly, so default straight to the safe
  //   public model (`gemini-2.5-pro`).
  // - Call-site roles keep internal primary priority for compatibility with env-configured
  //   Google-stack keys while providing a bounded public 404 fallback (`gemini-2.5-flash`).
  switch (role) {
    case 'voice_grounding': {
      const primary = buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'MINIMAL');
      return {
        role,
        useInternalGoogleStack: false,
        primary,
        candidates: [primary, publicDefaultCandidate],
        fallbackOnNotFound: publicDefaultCandidate,
      };
    }
    case 'web_search': {
      const candidates = [
        buildAuxiliaryCandidate('gemini-3.5-flash-lite', 'MINIMAL'),
        buildAuxiliaryCandidate('gemini-3.1-flash-lite', 'MINIMAL'),
        buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'LOW'),
        publicDefaultCandidate,
      ];
      return {
        role,
        useInternalGoogleStack: false,
        primary: candidates[0]!,
        candidates,
        fallbackOnNotFound: publicDefaultCandidate,
      };
    }
    case 'compaction': {
      const primary = buildAuxiliaryCandidate(GOOGLE_ROUTED_FAST_MODEL, 'LOW');
      return {
        role,
        useInternalGoogleStack: false,
        primary,
        candidates: [primary, publicDefaultCandidate],
        fallbackOnNotFound: publicDefaultCandidate,
      };
    }
    case 'ui_synthesis': {
      const secondary = buildAuxiliaryCandidate(GEMINI_PUBLIC_FAST_FALLBACK_MODEL, 'LOW');
      return {
        role,
        useInternalGoogleStack: false,
        primary: publicDefaultCandidate,
        candidates: [publicDefaultCandidate, secondary],
        fallbackOnNotFound: secondary,
      };
    }
  }
}

export function resolveBestGeminiModelFromDiscovered(
  discoveredModels?: readonly string[],
): string {
  const cleanDiscovered = (discoveredModels ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !isGoogleAutoModelAlias(id));

  if (cleanDiscovered.length === 0) {
    return GEMINI_PUBLIC_FALLBACK_MODEL;
  }
  if (hasModernGoogleStackModels(cleanDiscovered)) {
    return 'auto';
  }
  const geminiChatModels = cleanDiscovered
    .map((id, idx) => ({ id, idx }))
    .filter(({ id }) => /^gemini-/i.test(id) && !EXCLUDED_PUBLIC_GEMINI_MODEL_RE.test(id))
    .sort((a, b) => {
      const diff = scorePublicGeminiChatModel(a.id) - scorePublicGeminiChatModel(b.id);
      return diff !== 0 ? diff : a.idx - b.idx;
    });
  return geminiChatModels[0]?.id ?? GEMINI_PUBLIC_FALLBACK_MODEL;
}

export function isGoogleAutoModelAlias(model: string | null | undefined): boolean {
  if (typeof model !== 'string') return false;
  return GOOGLE_AUTO_ROUTING_MODEL_ALIASES.has(model.trim().toLowerCase());
}

export function resolveEffectiveGoogleFallbackModel(
  configuredModel: string | null | undefined,
  fallback: string = GOOGLE_ROUTED_FAST_MODEL,
  discoveredModels?: readonly string[],
): string {
  const trimmed = (configuredModel ?? '').trim();
  if (!trimmed || isGoogleAutoModelAlias(trimmed) || trimmed.toLowerCase() === 'gemini-4-argon') {
    const nonEmptyDiscovered = (discoveredModels ?? [])
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && !isGoogleAutoModelAlias(id));
    if (nonEmptyDiscovered.length > 0 && !hasModernGoogleStackModels(nonEmptyDiscovered)) {
      return resolveBestGeminiModelFromDiscovered(nonEmptyDiscovered);
    }
    return fallback;
  }
  return trimmed;
}

export function isGoogleIntelligentRoutingEnabled(
  config: {
    providerId: ManagedProviderId;
    model: string;
    routingMode?: ManagedModelRoutingMode;
    discoveredModels?: readonly string[];
  },
  isNativeGoogle: boolean,
): boolean {
  if (!isNativeGoogle || config.providerId !== 'gemini') {
    return false;
  }
  if (config.routingMode === 'direct') {
    return false;
  }
  const nonEmptyDiscovered = (config.discoveredModels ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && !isGoogleAutoModelAlias(id));
  if (nonEmptyDiscovered.length > 0 && !hasModernGoogleStackModels(nonEmptyDiscovered)) {
    return false;
  }
  if (config.routingMode === 'official_google') {
    return true;
  }
  if (isGoogleAutoModelAlias(config.model)) {
    return true;
  }
  if (process.env.HI0_OFFICIAL_GOOGLE_ROUTING === '1') {
    return true;
  }
  return false;
}

export function escalateGoogleRoutedModel(
  current: GoogleRoutedWorkerModel,
): GoogleRoutedWorkerModel {
  if (current === GOOGLE_ROUTED_FAST_MODEL) {
    return GOOGLE_ROUTED_FRONTIER_MODEL;
  }
  return GOOGLE_ROUTED_DEEP_MODEL;
}

function isRoutedWorkerModel(model: string): model is GoogleRoutedWorkerModel {
  return (
    model === GOOGLE_ROUTED_FAST_MODEL ||
    model === GOOGLE_ROUTED_FRONTIER_MODEL ||
    model === GOOGLE_ROUTED_DEEP_MODEL
  );
}

function compactSnippet(raw: string | undefined, maxChars = MAX_TURN_SNIPPET_CHARS): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function formatRouterDecisionInput(params: {
  promptText: string;
  imageCount: number;
  ledger?: SessionRoutingLedger;
}): string {
  const truncatedPrompt =
    params.promptText.length > MAX_CURRENT_PROMPT_CHARS
      ? `${params.promptText.slice(0, MAX_CURRENT_PROMPT_CHARS)}…`
      : params.promptText;
  const attachmentPrefix =
    params.imageCount > 0 ? `[Attached images: ${params.imageCount}]\n` : '';

  if (!params.ledger || params.ledger.recentTurns.length === 0) {
    return `${attachmentPrefix}${truncatedPrompt}`;
  }

  const lines: string[] = [
    '[Session Context]',
    `Previous model tier: ${params.ledger.lastModel} (effort: ${params.ledger.lastEffort ?? 'medium'}, tool_calls: ${params.ledger.lastToolCallsCount}, had_tool_error: ${params.ledger.lastHadToolError})`,
    'Recent turns:',
  ];

  const turns = params.ledger.recentTurns;
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    const relIdx = i - turns.length;
    lines.push(`- Turn ${relIdx} [${t.model}] User: ${t.userSnippet}`);
    if (t.assistantSnippet) {
      lines.push(`  Assistant: ${t.assistantSnippet}`);
    }
  }

  lines.push('', '[Current User Message]', `${attachmentPrefix}${truncatedPrompt}`);
  return lines.join('\n');
}

export function evaluateHeuristicGoogleRouting(
  promptText: string,
  options?: {
    imageCount?: number;
    previousModel?: GoogleRoutedWorkerModel;
  },
): GeminiDecisionRouterSignals {
  const trimmed = promptText.trim();
  const imageCount = options?.imageCount ?? 0;
  const previousModel = options?.previousModel;

  const hasCodeFenceOrTrace = hasCodeFenceOrStackTrace(trimmed);
  const explicitDeep = HEURISTIC_EXPLICIT_DEEP_RE.test(trimmed);
  const userCorrection = Boolean(previousModel) && HEURISTIC_USER_CORRECTION_RE.test(trimmed);
  const shortContinuationOnFrontier =
    (previousModel === GOOGLE_ROUTED_FRONTIER_MODEL ||
      previousModel === GOOGLE_ROUTED_DEEP_MODEL) &&
    trimmed.length <= 64 &&
    HEURISTIC_SHORT_CONTINUATION_RE.test(trimmed);
  const isTrivialGreeting =
    imageCount === 0 &&
    trimmed.length > 0 &&
    trimmed.length <= 48 &&
    FAST_PATH_TRIVIAL_PROMPT_RE.test(trimmed);

  const highConfidenceFrontier =
    explicitDeep ||
    userCorrection ||
    shortContinuationOnFrontier ||
    hasStructuralFrontierSignal(trimmed, imageCount);

  const deepEffort = explicitDeep || hasCodeFenceOrTrace;

  // Domain-agnostic fail-safe calibration:
  // - Pure greetings/acknowledgments stay fast (`helium` / `low`).
  // - Structural high-complexity signals (`explicitDeep`, `userCorrection`, code traces, long prompts)
  //   score high confidence frontier.
  // - Any other non-trivial prompt when `/v1beta/decisions` is unavailable reports genuine low
  //   confidence (`noul: 0.35, confidence: 0.35`), triggering RouteLLM uncertainty escalation to
  //   `gemini-4-neon (medium)` instead of blindly downgrading domain queries to `gemini-helium`.
  const needsFrontierModel: GeminiNoulSignal = highConfidenceFrontier
    ? { noul: 0.84, confidence: 0.78 }
    : isTrivialGreeting
      ? { noul: 0.08, confidence: 0.9 }
      : { noul: 0.35, confidence: 0.35 };

  return {
    needsFrontierModel,
    needsDeepThinkingEffort: {
      noul: deepEffort ? 0.82 : isTrivialGreeting ? 0.05 : 0.25,
      confidence: deepEffort || isTrivialGreeting ? 0.76 : 0.45,
    },
    explicitDeepOrAuditIntent: {
      noul: explicitDeep ? 0.86 : 0.06,
      confidence: 0.82,
    },
    userCorrectionOrRetrySignal: {
      noul: userCorrection ? 0.85 : 0.05,
      confidence: 0.8,
    },
  };
}

function clampUnit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, value));
}

function parseNoulAnswer(raw: unknown, fallback: GeminiNoulSignal): GeminiNoulSignal {
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.noul !== 'number' || !Number.isFinite(rec.noul)) {
    return fallback;
  }
  return {
    noul: clampUnit(rec.noul, fallback.noul),
    confidence: clampUnit(rec.confidence, 0.75),
  };
}

function normalizeDecisionsEndpoint(rawBaseUrl?: string): string {
  const clean = (rawBaseUrl || 'https://generativelanguage.googleapis.com/v1beta')
    .trim()
    .replace(/\/+$/, '');
  if (clean.endsWith('/v1beta')) {
    return `${clean}/decisions`;
  }
  if (clean.endsWith('/v1')) {
    return `${clean.slice(0, -3)}/v1beta/decisions`;
  }
  return `${clean}/v1beta/decisions`;
}

/**
 * Context-aware, Prefix-Cache-preserving All-Google Model Router powered by `gemini-decision-2`
 * (`POST /v1beta/decisions`, `$0.10 / 1M` input tokens, `0` output tokens).
 *
 * Routing architecture:
 * 1. Primary 2-tier split (`gemini-helium` vs `gemini-4-neon`) with RouteLLM-style confidence
 *    calibration: stays on `gemini-helium` only when `needs_frontier_model` is low AND confident.
 * 2. Multi-turn context ledger (`[Session Context] + [Current User Message]`) prevents mid-task
 *    cliff-drops on short follow-ups ("继续", "展开第二个方案") while allowing clean step-down when
 *    switching to a new simple topic.
 * 3. `gemini-4-carbon` is reserved strictly for:
 *    - Explicit deep-audit / exhaustive formal verification requests on well-posed problems,
 *    - User correction / dissatisfaction escalation when `gemini-4-neon` fell short, or
 *    - Runtime consecutive tool-error cascading (`helium -> neon -> carbon`),
 *    guarded by a rolling `24h` fair-use cap.
 * 4. Never mutates `system_instruction` per turn, keeping multi-turn KV/Prefix Cache 100% intact.
 */
export class GeminiDecisionRouter {
  private readonly fetchFn: FxFetch;
  private readonly timeoutMs: number;
  private readonly carbonWindowMs: number;
  private readonly maxCarbonTurnsPerWindow: number;
  private readonly nowFn: () => number;

  private readonly carbonTurnTimestamps = new Map<string, number[]>();
  private readonly sessionLedgers = new Map<string, SessionRoutingLedger>();
  private readonly preferredDecisionModelByEndpoint = new Map<string, string>();
  private readonly endpointHealth = new Map<
    string,
    { consecutiveFailures: number; cooldownUntil: number }
  >();

  constructor(options: GeminiDecisionRouterOptions = {}) {
    this.fetchFn = options.fetchImpl
      ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
      : (input, init) => globalThis.fetch(input, init);
    this.timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS));
    this.carbonWindowMs = Math.max(
      1_000,
      Math.floor(options.carbonWindowMs ?? DEFAULT_CARBON_WINDOW_MS),
    );
    this.maxCarbonTurnsPerWindow = Math.max(
      0,
      Math.floor(options.maxCarbonTurnsPerWindow ?? DEFAULT_MAX_CARBON_TURNS_PER_WINDOW),
    );
    this.nowFn = options.now ?? (() => Date.now());
  }

  recordTurnOutcome(sessionId: string, outcome: RecordRoutedTurnOutcomeInput): void {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) return;
    const model: GoogleRoutedWorkerModel = isRoutedWorkerModel(outcome.model)
      ? outcome.model
      : GOOGLE_ROUTED_FRONTIER_MODEL;
    const userSnippet = compactSnippet(outcome.userPrompt);
    if (!userSnippet) return;

    const assistantSnippet = compactSnippet(outcome.assistantReply, 220);
    const toolCallsCount = Math.max(0, Math.floor(outcome.toolCallsCount ?? 0));
    const hadToolError = Boolean(outcome.hadToolError);

    const existing = this.sessionLedgers.get(cleanSessionId);
    const nextTurns = existing ? [...existing.recentTurns] : [];
    nextTurns.push({
      userSnippet,
      ...(assistantSnippet ? { assistantSnippet } : {}),
      model,
      ...(outcome.effort ? { effort: outcome.effort } : {}),
      toolCallsCount,
      hadToolError,
    });
    while (nextTurns.length > MAX_RECENT_TURNS_PER_SESSION) {
      nextTurns.shift();
    }

    // Refresh LRU insertion order
    this.sessionLedgers.delete(cleanSessionId);
    this.sessionLedgers.set(cleanSessionId, {
      lastModel: model,
      lastEffort: outcome.effort,
      lastToolCallsCount: toolCallsCount,
      lastHadToolError: hadToolError,
      recentTurns: nextTurns,
      updatedAt: this.nowFn(),
    });

    while (this.sessionLedgers.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = this.sessionLedgers.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessionLedgers.delete(oldestKey);
    }
  }

  clearSession(sessionId: string): void {
    this.sessionLedgers.delete(sessionId.trim());
  }

  getSessionLastModel(sessionId: string): GoogleRoutedWorkerModel | undefined {
    return this.sessionLedgers.get(sessionId.trim())?.lastModel;
  }

  private pruneAndCountCarbonUsage(bucket: string, now: number): number[] {
    const existing = this.carbonTurnTimestamps.get(bucket);
    if (!existing || existing.length === 0) {
      return [];
    }
    const cutoff = now - this.carbonWindowMs;
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.carbonTurnTimestamps.delete(bucket);
    } else if (active.length !== existing.length) {
      this.carbonTurnTimestamps.set(bucket, active);
    }
    return active;
  }

  getRemainingCarbonBudget(fairUseBucket = 'default'): number {
    const active = this.pruneAndCountCarbonUsage(fairUseBucket, this.nowFn());
    return Math.max(0, this.maxCarbonTurnsPerWindow - active.length);
  }

  private tryConsumeCarbonSlot(fairUseBucket: string): boolean {
    if (this.maxCarbonTurnsPerWindow <= 0) {
      return false;
    }
    const now = this.nowFn();
    const active = this.pruneAndCountCarbonUsage(fairUseBucket, now);
    if (active.length >= this.maxCarbonTurnsPerWindow) {
      return false;
    }
    active.push(now);
    this.carbonTurnTimestamps.set(fairUseBucket, active);
    return true;
  }

  /**
   * Steps up one tier along `gemini-helium -> gemini-4-neon -> gemini-4-carbon`
   * during cascading retries, respecting the rolling fair-use budget on `gemini-4-carbon`.
   */
  tryEscalateToModel(
    current: string,
    fairUseBucket = 'default',
  ): GoogleRoutedWorkerModel | null {
    const clean = current.trim();
    if (clean === GOOGLE_ROUTED_FAST_MODEL) {
      return GOOGLE_ROUTED_FRONTIER_MODEL;
    }
    if (clean === GOOGLE_ROUTED_FRONTIER_MODEL) {
      return this.tryConsumeCarbonSlot(fairUseBucket) ? GOOGLE_ROUTED_DEEP_MODEL : null;
    }
    return null;
  }

  private async fetchDecisionsOnce(params: {
    endpoint: string;
    apiKey: string;
    decisionModel: string;
    routerInput: string;
    timeoutMs: number;
    parentSignal?: AbortSignal;
  }): Promise<
    | {
        ok: true;
        answers: Record<string, unknown>;
        inputTokens?: number;
      }
    | {
        ok: false;
        modelUnsupported: boolean;
        transportOrTimeoutFailure: boolean;
      }
  > {
    if (params.timeoutMs <= 0) {
      return { ok: false, modelUnsupported: false, transportOrTimeoutFailure: true };
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, params.timeoutMs);
    timer.unref?.();
    const onParentAbort = () => controller.abort();
    if (params.parentSignal) {
      if (params.parentSignal.aborted) {
        clearTimeout(timer);
        return { ok: false, modelUnsupported: false, transportOrTimeoutFailure: false };
      }
      params.parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const response = await this.fetchFn(params.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': params.apiKey,
        },
        body: JSON.stringify({
          model: params.decisionModel,
          input: params.routerInput,
          questions: ROUTER_QUESTIONS,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errBody = '';
        try {
          errBody = await response.text();
        } catch {
          errBody = '';
        }
        const modelUnsupported =
          (response.status === 404 || response.status === 400) &&
          /model|not\s+found|not\s+supported|invalid|gemini-decision/i.test(errBody);
        return { ok: false, modelUnsupported, transportOrTimeoutFailure: false };
      }

      const json = (await response.json()) as {
        answers?: Record<string, unknown>;
        usage?: { total_input_tokens?: unknown; total_tokens?: unknown };
      };
      if (!json || typeof json !== 'object' || !json.answers || typeof json.answers !== 'object') {
        return { ok: false, modelUnsupported: false, transportOrTimeoutFailure: false };
      }

      const rawIn = json.usage?.total_input_tokens ?? json.usage?.total_tokens;
      const inputTokens =
        typeof rawIn === 'number' && Number.isFinite(rawIn) ? rawIn : undefined;
      return {
        ok: true,
        answers: json.answers,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
      };
    } catch {
      const transportOrTimeoutFailure = timedOut || !params.parentSignal?.aborted;
      return { ok: false, modelUnsupported: false, transportOrTimeoutFailure };
    } finally {
      clearTimeout(timer);
      if (params.parentSignal) {
        params.parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  private canUseLocalFastPath(params: {
    cleanPrompt: string;
    imageCount: number;
    consecutiveToolErrors: number;
    ledger?: SessionRoutingLedger;
    heuristicSignals: GeminiDecisionRouterSignals;
  }): boolean {
    const { cleanPrompt, imageCount, consecutiveToolErrors, ledger, heuristicSignals } = params;

    // 1. Deterministic runtime tool-error escalation: when already on Neon/Carbon and
    //    `consecutiveToolErrors >= 2`, local escalation unconditionally targets Carbon
    //    (or fair-use-capped Neon) regardless of any remote decision score.
    if (
      consecutiveToolErrors >= 2 &&
      ledger &&
      (ledger.lastModel === GOOGLE_ROUTED_FRONTIER_MODEL ||
        ledger.lastModel === GOOGLE_ROUTED_DEEP_MODEL)
    ) {
      return true;
    }

    if (!cleanPrompt && imageCount < STRUCTURAL_MULTI_IMAGE_MIN_COUNT) {
      return false;
    }

    // 2. High-confidence explicit deep-audit intent (`gemini-4-carbon` or fair-use-capped `gemini-4-neon`).
    if (
      cleanPrompt.length >= 20 &&
      heuristicSignals.needsFrontierModel.noul >= 0.68 &&
      heuristicSignals.needsDeepThinkingEffort.noul >= 0.72 &&
      heuristicSignals.explicitDeepOrAuditIntent.noul >= 0.72
    ) {
      return true;
    }

    // 3. High-confidence structural frontier prompts already classified by `evaluateHeuristicGoogleRouting`
    //    (fenced code blocks >= 80 chars, stack traces, prompts >= 480 chars, or >= 2 attached images).
    //    Interactive frontier turns resolve to `gemini-4-neon` (`medium` effort; `high` for background),
    //    while `routeTurn` still applies `explicitDeep`, heuristic `userCorrection`, and tool-error
    //    escalations with full fair-use enforcement.
    if (
      hasStructuralFrontierSignal(cleanPrompt, imageCount) &&
      heuristicSignals.needsFrontierModel.noul >= 0.68
    ) {
      return true;
    }

    if (!cleanPrompt) {
      return false;
    }

    // 4. Clear short continuation on an active frontier/deep session (no new images).
    if (
      imageCount === 0 &&
      ledger &&
      (ledger.lastModel === GOOGLE_ROUTED_FRONTIER_MODEL ||
        ledger.lastModel === GOOGLE_ROUTED_DEEP_MODEL) &&
      cleanPrompt.length <= 64 &&
      heuristicSignals.needsFrontierModel.noul >= 0.45 &&
      heuristicSignals.userCorrectionOrRetrySignal.noul < 0.25 &&
      FAST_PATH_SHORT_CONTINUATION_RE.test(cleanPrompt)
    ) {
      return true;
    }

    // 5. Clear trivial conversational prompt with no images.
    if (
      imageCount === 0 &&
      cleanPrompt.length <= 48 &&
      heuristicSignals.needsFrontierModel.noul < 0.25 &&
      heuristicSignals.needsFrontierModel.confidence >= 0.7 &&
      heuristicSignals.explicitDeepOrAuditIntent.noul < 0.25 &&
      heuristicSignals.userCorrectionOrRetrySignal.noul < 0.25 &&
      FAST_PATH_TRIVIAL_PROMPT_RE.test(cleanPrompt)
    ) {
      return true;
    }

    return false;
  }

  async routeTurn(input: RouteGoogleTurnInput): Promise<GeminiRoutingDecision> {
    const startedAt = this.nowFn();
    const cleanPrompt = input.promptText.trim();
    const imageCount = Math.max(0, Math.floor(input.imageCount ?? 0));
    const bucket = input.fairUseBucket?.trim() || 'default';
    const consecutiveToolErrors = Math.max(0, Math.floor(input.consecutiveToolErrors ?? 0));
    const ledger = input.sessionId?.trim()
      ? this.sessionLedgers.get(input.sessionId.trim())
      : undefined;

    const heuristicSignals = evaluateHeuristicGoogleRouting(cleanPrompt, {
      imageCount,
      previousModel: ledger?.lastModel,
    });
    let signals: GeminiDecisionRouterSignals = heuristicSignals;
    let source: 'decisions_api' | 'local_fast_path' | 'heuristic_fallback' = 'heuristic_fallback';
    let decisionModelUsed: string | undefined;
    let inputTokens: number | undefined;

    const apiKey = input.apiKey.trim();
    if (
      this.canUseLocalFastPath({
        cleanPrompt,
        imageCount,
        consecutiveToolErrors,
        ledger,
        heuristicSignals,
      })
    ) {
      source = 'local_fast_path';
    } else if (apiKey && (cleanPrompt.length > 0 || imageCount > 0)) {
      const endpoint = normalizeDecisionsEndpoint(input.baseUrl);
      const health = this.endpointHealth.get(endpoint);
      const inCooldown = health !== undefined && this.nowFn() < health.cooldownUntil;

      if (!inCooldown) {
        const routerInput = formatRouterDecisionInput({
          promptText: cleanPrompt,
          imageCount,
          ledger,
        });

        const preferredModel =
          this.preferredDecisionModelByEndpoint.get(endpoint) ?? GEMINI_DECISION_PRIMARY_MODEL;
        const candidateModels =
          preferredModel === GEMINI_DECISION_PRIMARY_MODEL
            ? [GEMINI_DECISION_PRIMARY_MODEL, GEMINI_DECISION_FALLBACK_MODEL]
            : [preferredModel];

        const deadlineAt = startedAt + this.timeoutMs;
        for (let i = 0; i < candidateModels.length; i += 1) {
          const candidateModel = candidateModels[i];
          const remainingMs = Math.max(0, deadlineAt - this.nowFn());
          if (i === 0 ? remainingMs <= 0 : remainingMs < MIN_FALLBACK_BUDGET_MS) {
            break;
          }

          const res = await this.fetchDecisionsOnce({
            endpoint,
            apiKey,
            decisionModel: candidateModel,
            routerInput,
            timeoutMs: remainingMs,
            parentSignal: input.signal,
          });
          if (res.ok) {
            source = 'decisions_api';
            decisionModelUsed = candidateModel;
            inputTokens = res.inputTokens;
            this.preferredDecisionModelByEndpoint.set(endpoint, candidateModel);
            this.endpointHealth.delete(endpoint);
            signals = {
              needsFrontierModel: parseNoulAnswer(
                res.answers.needs_frontier_model,
                heuristicSignals.needsFrontierModel,
              ),
              needsDeepThinkingEffort: parseNoulAnswer(
                res.answers.needs_deep_thinking_effort,
                heuristicSignals.needsDeepThinkingEffort,
              ),
              explicitDeepOrAuditIntent: parseNoulAnswer(
                res.answers.explicit_deep_or_audit_intent,
                heuristicSignals.explicitDeepOrAuditIntent,
              ),
              userCorrectionOrRetrySignal: parseNoulAnswer(
                res.answers.user_correction_or_retry_signal,
                heuristicSignals.userCorrectionOrRetrySignal,
              ),
            };
            break;
          }
          if (res.transportOrTimeoutFailure) {
            const prevFailures = this.endpointHealth.get(endpoint)?.consecutiveFailures ?? 0;
            const consecutiveFailures = prevFailures + 1;
            const cooldownUntil =
              consecutiveFailures >= DEFAULT_ENDPOINT_FAILURE_THRESHOLD
                ? this.nowFn() + DEFAULT_ENDPOINT_COOLDOWN_MS
                : 0;
            this.endpointHealth.set(endpoint, { consecutiveFailures, cooldownUntil });
          }
          if (res.modelUnsupported && candidateModel === GEMINI_DECISION_PRIMARY_MODEL) {
            this.preferredDecisionModelByEndpoint.set(endpoint, GEMINI_DECISION_FALLBACK_MODEL);
          }
          if (!res.modelUnsupported) {
            break;
          }
        }
      }
    }

    // 1. Base 2-tier split (`gemini-helium` vs `gemini-4-neon`) with RouteLLM uncertainty calibration:
    // Only stay on fast `gemini-helium` when `needs_frontier_model` is low AND confident.
    const frontierByComplexity = signals.needsFrontierModel.noul >= 0.45;
    const frontierByUncertainty =
      !frontierByComplexity &&
      signals.needsFrontierModel.noul >= 0.25 &&
      signals.needsFrontierModel.confidence < 0.6;

    let targetModel: GoogleRoutedWorkerModel = GOOGLE_ROUTED_FAST_MODEL;
    let reason: GeminiRoutingReason = 'fast_default';
    let carbonCappedByFairUse = false;
    let escalatedFromErrorsOrCorrection = false;

    if (frontierByComplexity) {
      targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
      reason =
        ledger &&
        (ledger.lastModel === GOOGLE_ROUTED_FRONTIER_MODEL ||
          ledger.lastModel === GOOGLE_ROUTED_DEEP_MODEL) &&
        cleanPrompt.length <= 64
          ? 'session_continuation'
          : 'frontier_complexity';
    } else if (frontierByUncertainty) {
      targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
      reason = 'uncertainty_escalation';
    }

    // 2. Principled `gemini-4-carbon` triggers:
    //    (a) Explicit deep-audit / exhaustive formal reasoning request on a well-posed hard problem.
    const wantsExplicitDeepCarbon =
      signals.needsFrontierModel.noul >= 0.68 &&
      signals.needsDeepThinkingEffort.noul >= 0.72 &&
      signals.explicitDeepOrAuditIntent.noul >= 0.72;

    if (wantsExplicitDeepCarbon) {
      if (this.tryConsumeCarbonSlot(bucket)) {
        targetModel = GOOGLE_ROUTED_DEEP_MODEL;
        reason = 'explicit_deep_audit';
      } else {
        targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
        carbonCappedByFairUse = true;
      }
    }

    //    (b) User correction / pushback escalation (GPT-5 Router user-correction signal):
    //        - If previous turn was on `gemini-helium` -> step up to `gemini-4-neon`.
    //        - If previous turn was already on `gemini-4-neon` (or `carbon`) and task is non-trivial -> step up to `gemini-4-carbon`.
    const isUserCorrection =
      Boolean(ledger) && signals.userCorrectionOrRetrySignal.noul >= 0.68;
    if (isUserCorrection && ledger && targetModel !== GOOGLE_ROUTED_DEEP_MODEL) {
      if (ledger.lastModel === GOOGLE_ROUTED_FAST_MODEL) {
        targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
        reason = 'user_correction_escalation';
        escalatedFromErrorsOrCorrection = true;
      } else if (signals.needsFrontierModel.noul >= 0.45) {
        if (this.tryConsumeCarbonSlot(bucket)) {
          targetModel = GOOGLE_ROUTED_DEEP_MODEL;
          reason = 'user_correction_escalation';
          escalatedFromErrorsOrCorrection = true;
        } else {
          targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
          carbonCappedByFairUse = true;
        }
      }
    }

    //    (c) Runtime consecutive tool-error cascading (`helium -> neon -> carbon`).
    if (consecutiveToolErrors >= 2 && targetModel !== GOOGLE_ROUTED_DEEP_MODEL) {
      const baselineTier =
        ledger &&
        (ledger.lastModel === GOOGLE_ROUTED_FRONTIER_MODEL ||
          ledger.lastModel === GOOGLE_ROUTED_DEEP_MODEL)
          ? GOOGLE_ROUTED_FRONTIER_MODEL
          : targetModel;
      const nextTier = escalateGoogleRoutedModel(baselineTier);
      if (nextTier === GOOGLE_ROUTED_DEEP_MODEL) {
        if (this.tryConsumeCarbonSlot(bucket)) {
          targetModel = GOOGLE_ROUTED_DEEP_MODEL;
          reason = 'tool_error_escalation';
          escalatedFromErrorsOrCorrection = true;
        } else {
          targetModel = GOOGLE_ROUTED_FRONTIER_MODEL;
          reason = 'tool_error_escalation';
          escalatedFromErrorsOrCorrection = true;
          carbonCappedByFairUse = true;
        }
      } else {
        targetModel = nextTier;
        reason = 'tool_error_escalation';
        escalatedFromErrorsOrCorrection = true;
      }
    }

    // 3. Adaptive thinking effort allocation:
    //    - `gemini-4-carbon`: `'high'` when well-posed deep deduction or background, else `'medium'`.
    //    - `gemini-4-neon`: `'medium'` interactive default (prevents 30s silent stalls on ill-posed/open
    //      questions while preserving fast tool streaming); `'high'` for background runs.
    //    - `gemini-helium`: `'low'` for brief direct queries (< 20% frontier score, no images), else `'medium'`.
    let effort: 'low' | 'medium' | 'high';
    if (input.background) {
      effort = 'high';
    } else if (targetModel === GOOGLE_ROUTED_DEEP_MODEL) {
      effort = signals.needsDeepThinkingEffort.noul >= 0.65 ? 'high' : 'medium';
    } else if (targetModel === GOOGLE_ROUTED_FRONTIER_MODEL) {
      effort = 'medium';
    } else {
      effort =
        signals.needsFrontierModel.noul < 0.22 &&
        signals.needsDeepThinkingEffort.noul < 0.3 &&
        imageCount === 0
          ? 'low'
          : 'medium';
    }

    return {
      targetModel,
      effort,
      reason,
      carbonCappedByFairUse,
      escalatedFromErrorsOrCorrection,
      source,
      ...(decisionModelUsed ? { decisionModelUsed } : {}),
      latencyMs: Math.max(0, this.nowFn() - startedAt),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      signals,
    };
  }
}
