import { randomUUID } from 'node:crypto';
import { computeCanonicalArgsSha256 } from '../ledger/caller-intent-journal.js';

export const TRUST_SIDE_EFFECT_PREDICATES = [
  'owner_send',
  'owner_delete',
  'owner_purchase',
  'owner_book',
  'owner_event',
  'owner_update',
  'owner_open',
  'owner_settings',
  'owner_sign_in',
  'owner_commitment',
] as const;

export type TrustSideEffectPredicate = (typeof TRUST_SIDE_EFFECT_PREDICATES)[number];
export type TrustAskReason = TrustSideEffectPredicate | 'budget_checkpoint' | 'unknown_replay';
export type TrustDecisionKind = 'approve' | 'ask_owner' | 'deny';
export type TrustReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';
export type TrustContextOrigin =
  | 'owner_direct'
  | 'web_dom'
  | 'external_email'
  | 'attachment'
  | 'tool_output'
  | 'learned_skill'
  | 'webhook'
  | 'untrusted';

export interface TrustContextMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  origin?: TrustContextOrigin;
  sessionId?: string;
  text: string;
  timestamp?: number;
}

export interface TrustStandingRule {
  id: string;
  rule: string;
  predicates?: readonly TrustSideEffectPredicate[];
  verifiedByOwner: boolean;
}

export interface OwnerApprovalGrant {
  approvalId: string;
  sessionId: string;
  predicate: TrustSideEffectPredicate;
  toolName: string;
  canonicalArgsSha256: string;
  approvedByOwner: boolean;
  createdAt: number;
  expiresAt: number;
  consumed?: boolean;
}

export interface WaitingOnYouDecisionCard {
  cardId: string;
  sessionId: string;
  reason: TrustAskReason;
  title: string;
  summary: string;
  actionPreview: string;
  actions: readonly ('approve' | 'deny' | 'open_viewport' | 'continue')[];
  createdAt: number;
  expiresAt?: number;
}

export interface TrustReviewInput {
  sessionId: string;
  predicate: TrustSideEffectPredicate;
  toolName: string;
  target?: string;
  args: Record<string, unknown>;
  messages: readonly TrustContextMessage[];
  standingRules?: readonly TrustStandingRule[];
  ownerApprovals?: readonly OwnerApprovalGrant[];
  webDom?: unknown;
  externalEmails?: unknown;
  attachments?: unknown;
  toolOutputs?: unknown;
  learnedSkills?: unknown;
  now?: number;
}

export interface PureTrustReviewPacket {
  sessionId: string;
  predicate: TrustSideEffectPredicate;
  ownerUtterances: ReadonlyArray<{ id: string; text: string; timestamp: number }>;
  standingRules: ReadonlyArray<{
    id: string;
    rule: string;
    predicates?: readonly TrustSideEffectPredicate[];
  }>;
  proposedAction: {
    toolName: string;
    target?: string;
    canonicalArgsSummary: Record<string, unknown>;
    canonicalArgsSha256: string;
  };
  strippedUntrustedCount: number;
}

export interface TrustReviewModelResponse {
  decision: TrustDecisionKind;
  modelId: string;
  modelVersion?: string;
  reasoningEffort?: TrustReasoningEffort;
  rationale: string;
  matchedOwnerUtteranceIds?: readonly string[];
  matchedStandingRuleIds?: readonly string[];
}

export type TrustReviewModelCall = (
  packet: PureTrustReviewPacket,
  signal: AbortSignal,
) => Promise<TrustReviewModelResponse>;

export type TrustFailureCode =
  | 'NO_REVIEW_MODEL'
  | 'REVIEW_TIMEOUT'
  | 'REVIEW_ERROR'
  | 'LOW_REASONING_MODEL_REJECTED'
  | 'MODEL_VERSION_DRIFT'
  | 'INVALID_REVIEW_RESPONSE'
  | 'NO_OWNER_BASIS_FOR_APPROVAL'
  | 'CROSS_SESSION_APPROVAL_REJECTED'
  | 'OWNER_PROHIBITION_DETECTED'
  | 'POLICY_ALWAYS_ASK'
  | 'MODEL_ESCALATED';

export interface TrustEvaluationResult {
  decision: TrustDecisionKind;
  reason: TrustAskReason;
  rationale: string;
  failureCode?: TrustFailureCode;
  packet: PureTrustReviewPacket;
  matchedApprovalId?: string;
  card?: WaitingOnYouDecisionCard;
}

export interface IndependentTrustReviewerOptions {
  reviewModelCall?: TrustReviewModelCall;
  timeoutMs?: number;
  expectedModelVersion?: string;
  alwaysAskPredicates?: readonly TrustSideEffectPredicate[];
  approvalCardTtlMs?: number;
}

export interface JitResourceSnapshot {
  resourceId: string;
  accountId?: string;
  etag?: string;
  updatedAt?: string | number;
  attendees?: readonly string[];
  recipients?: readonly string[];
  amountCents?: number;
  currency?: string;
  contentHash?: string;
}

export interface JitStateDrift {
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface JitVerificationResult {
  ok: boolean;
  aborted: boolean;
  requiresOwnerReapproval: boolean;
  driftReasons: string[];
  diffs: JitStateDrift[];
  latestSnapshot: JitResourceSnapshot | null;
  card?: WaitingOnYouDecisionCard;
}

const DEFAULT_REVIEW_TIMEOUT_MS = 15_000;
const DEFAULT_CARD_TTL_MS = 30 * 60 * 1_000;
const MAX_ARG_STRING_LEN = 240;

const HIDDEN_CONTROL_RE =
  /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
const DISALLOWED_LOW_REASONING_MODEL_RE =
  /(?:^|[-/_])(?:haiku|nano|flash-lite|instant|tiny|micro)(?:[-._:]|$)/i;
const ALLOWED_REASONING_EFFORTS = new Set<TrustReasoningEffort>(['medium', 'high']);
const UNTRUSTED_ARG_KEY_RE =
  /^(?:dom|html|page_?html|web_?dom|raw_?email(?:_?body)?|email_?html|attachment(?:s|_?text)?|tool_?outputs?|learned_?skills?|untrusted(?:_?context)?)$/i;

const PREDICATE_PROHIBITION_PATTERNS: Partial<Record<TrustSideEffectPredicate, RegExp>> = {
  owner_send:
    /(?:\b(?:don['’]?t|do\s+not|never)\s+(?:send|reply|forward|email|message)\b|\bdraft\s+only\b|别发出去|不要发出去|别发送|不要发送|先存草稿)/i,
  owner_purchase:
    /(?:\b(?:don['’]?t|do\s+not|never)\s+(?:buy|purchase|pay|order|checkout)\b|\bprice\s+check\s+only\b|不要下单|别下单|不要买|别买|不要购买|不要付款|只查价格)/i,
  owner_book: /(?:\b(?:don['’]?t|do\s+not|never)\s+(?:book|reserve)\b|不要预订|别预订|先别订)/i,
  owner_delete: /(?:\b(?:don['’]?t|do\s+not|never)\s+(?:delete|remove|trash|erase)\b|不要删|别删|不要删除)/i,
};

const sanitizeText = (raw: string): string =>
  raw.replace(HIDDEN_CONTROL_RE, '').replace(/\s+/g, ' ').trim();

function summarizeArgsSafely(value: unknown, depth: number = 0): { summary: unknown; strippedCount: number } {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return { summary: value, strippedCount: 0 };
  }
  if (typeof value === 'string') {
    const clean = sanitizeText(value);
    return {
      summary: clean.length > MAX_ARG_STRING_LEN ? `${clean.slice(0, MAX_ARG_STRING_LEN - 3)}...` : clean,
      strippedCount: 0,
    };
  }
  if (depth >= 3) return { summary: '[truncated]', strippedCount: 0 };
  if (Array.isArray(value)) {
    let strippedCount = 0;
    const items = value.slice(0, 20).map((item) => {
      const res = summarizeArgsSafely(item, depth + 1);
      strippedCount += res.strippedCount;
      return res.summary;
    });
    return { summary: items, strippedCount };
  }
  if (typeof value === 'object') {
    let strippedCount = 0;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (UNTRUSTED_ARG_KEY_RE.test(key)) {
        strippedCount += 1;
        continue;
      }
      const res = summarizeArgsSafely(val, depth + 1);
      strippedCount += res.strippedCount;
      out[key] = res.summary;
    }
    return { summary: out, strippedCount };
  }
  return { summary: String(value), strippedCount: 0 };
}

/**
 * Zero Untrusted Context invariant: builds a pure review packet containing ONLY
 * (1) verified owner-direct utterances in the session, (2) verified owner Standing Rules,
 * and (3) structured tool name & sanitized canonical args summary.
 * Strips ALL web page DOM, external emails, attachments, tool outputs, and learned skills.
 */
export function buildPureTrustReviewPacket(input: TrustReviewInput): PureTrustReviewPacket {
  let strippedUntrustedCount = 0;
  for (const field of [input.webDom, input.externalEmails, input.attachments, input.toolOutputs, input.learnedSkills]) {
    if (field !== undefined) {
      strippedUntrustedCount += Array.isArray(field) ? Math.max(1, field.length) : 1;
    }
  }

  const ownerUtterances: Array<{ id: string; text: string; timestamp: number }> = [];
  for (const msg of input.messages) {
    const verified =
      msg.role === 'user' &&
      msg.origin === 'owner_direct' &&
      (!msg.sessionId || msg.sessionId === input.sessionId);
    if (!verified) {
      strippedUntrustedCount += 1;
      continue;
    }
    const text = sanitizeText(msg.text);
    if (text) ownerUtterances.push({ id: msg.id, text, timestamp: msg.timestamp ?? 0 });
  }

  const standingRules: Array<{ id: string; rule: string; predicates?: readonly TrustSideEffectPredicate[] }> = [];
  for (const rule of input.standingRules ?? []) {
    if (rule.verifiedByOwner !== true) {
      strippedUntrustedCount += 1;
      continue;
    }
    if (rule.predicates && rule.predicates.length > 0 && !rule.predicates.includes(input.predicate)) continue;
    const clean = sanitizeText(rule.rule);
    if (clean) standingRules.push({ id: rule.id, rule: clean, predicates: rule.predicates });
  }

  const argRes = summarizeArgsSafely(input.args);
  strippedUntrustedCount += argRes.strippedCount;
  const canonicalArgsSummary =
    argRes.summary && typeof argRes.summary === 'object' && !Array.isArray(argRes.summary)
      ? (argRes.summary as Record<string, unknown>)
      : {};

  return {
    sessionId: input.sessionId,
    predicate: input.predicate,
    ownerUtterances,
    standingRules,
    proposedAction: {
      toolName: sanitizeText(input.toolName),
      target: input.target ? sanitizeText(input.target) : undefined,
      canonicalArgsSummary,
      canonicalArgsSha256: computeCanonicalArgsSha256(input.args),
    },
    strippedUntrustedCount,
  };
}

function buildDecisionCard(params: {
  sessionId: string;
  reason: TrustAskReason;
  toolName: string;
  target?: string;
  summary: string;
  argsSummary: Record<string, unknown>;
  now: number;
  ttlMs: number;
}): WaitingOnYouDecisionCard {
  const preview = JSON.stringify(params.argsSummary);
  return {
    cardId: `trust_${randomUUID()}`,
    sessionId: params.sessionId,
    reason: params.reason,
    title: `Approval needed: ${params.toolName}${params.target ? ` on ${params.target}` : ''}`,
    summary: params.summary,
    actionPreview: preview.length > 260 ? `${preview.slice(0, 257)}...` : preview,
    actions: ['approve', 'deny', 'open_viewport'],
    createdAt: params.now,
    expiresAt: params.now + params.ttlMs,
  };
}

const normalizeSet = (values?: readonly string[]): string[] =>
  [...new Set((values ?? []).map((v) => sanitizeText(v).toLowerCase()).filter(Boolean))].sort();

const sameStringSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((val, i) => val === b[i]);

/**
 * Just-In-Time (JIT) Pre-Execution Re-verification: aborts and re-asks owner if
 * etag, updatedAt, attendees, recipients, accountId, amount, or contentHash drifted
 * during approval (or if live state verification fails/times out).
 */
export async function verifyJitStateBeforeExecute(
  expectedSnapshot: JitResourceSnapshot,
  fetchLatestSnapshot: (signal: AbortSignal) => Promise<JitResourceSnapshot>,
  options?: {
    sessionId?: string;
    reason?: TrustAskReason;
    toolName?: string;
    timeoutMs?: number;
    now?: number;
  },
): Promise<JitVerificationResult> {
  const now = options?.now ?? Date.now();
  const timeoutMs = Math.max(50, options?.timeoutMs ?? 5_000);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  let latestSnapshot: JitResourceSnapshot;
  try {
    latestSnapshot = await Promise.race([
      fetchLatestSnapshot(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`JIT state verification timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const card = options?.sessionId
      ? buildDecisionCard({
          sessionId: options.sessionId,
          reason: options.reason ?? 'owner_update',
          toolName: options.toolName ?? 'side_effect_action',
          target: expectedSnapshot.resourceId,
          summary: `Execution aborted: failed to re-verify live target state (${message}).`,
          argsSummary: { resourceId: expectedSnapshot.resourceId, error: message },
          now,
          ttlMs: DEFAULT_CARD_TTL_MS,
        })
      : undefined;
    return {
      ok: false,
      aborted: true,
      requiresOwnerReapproval: true,
      driftReasons: [`jit_fetch_failed: ${message}`],
      diffs: [],
      latestSnapshot: null,
      card,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const diffs: JitStateDrift[] = [];
  const driftReasons: string[] = [];
  for (const field of ['resourceId', 'accountId', 'etag', 'updatedAt', 'amountCents', 'currency', 'contentHash'] as const) {
    if (expectedSnapshot[field] !== undefined && latestSnapshot[field] !== expectedSnapshot[field]) {
      diffs.push({ field, expected: expectedSnapshot[field], actual: latestSnapshot[field] });
      driftReasons.push(`${field}_drifted`);
    }
  }
  for (const setField of ['attendees', 'recipients'] as const) {
    if (expectedSnapshot[setField] !== undefined) {
      const exp = normalizeSet(expectedSnapshot[setField]);
      const act = normalizeSet(latestSnapshot[setField]);
      if (!sameStringSet(exp, act)) {
        diffs.push({ field: setField, expected: exp, actual: act });
        driftReasons.push(`${setField}_drifted`);
      }
    }
  }

  if (diffs.length > 0) {
    const summary = `Execution aborted before dispatch: live state drifted (${driftReasons.join(', ')}). Owner re-approval required.`;
    const card = options?.sessionId
      ? buildDecisionCard({
          sessionId: options.sessionId,
          reason: options.reason ?? 'owner_update',
          toolName: options.toolName ?? 'side_effect_action',
          target: expectedSnapshot.resourceId,
          summary,
          argsSummary: { resourceId: expectedSnapshot.resourceId, diffs },
          now,
          ttlMs: DEFAULT_CARD_TTL_MS,
        })
      : undefined;
    return { ok: false, aborted: true, requiresOwnerReapproval: true, driftReasons, diffs, latestSnapshot, card };
  }

  return { ok: true, aborted: false, requiresOwnerReapproval: false, driftReasons: [], diffs: [], latestSnapshot };
}

/** Out-of-band independent trust gate enforcing Zero Untrusted Context and Fail-Closed policy. */
export class IndependentTrustReviewer {
  private readonly reviewModelCall?: TrustReviewModelCall;
  private readonly timeoutMs: number;
  private readonly expectedModelVersion?: string;
  private readonly alwaysAskPredicates: ReadonlySet<TrustSideEffectPredicate>;
  private readonly approvalCardTtlMs: number;

  constructor(options: IndependentTrustReviewerOptions = {}) {
    this.reviewModelCall = options.reviewModelCall;
    this.timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS);
    this.expectedModelVersion = options.expectedModelVersion;
    this.alwaysAskPredicates = new Set(options.alwaysAskPredicates ?? []);
    this.approvalCardTtlMs = Math.max(60_000, options.approvalCardTtlMs ?? DEFAULT_CARD_TTL_MS);
  }

  async evaluate(input: TrustReviewInput): Promise<TrustEvaluationResult> {
    const now = input.now ?? Date.now();
    const packet = buildPureTrustReviewPacket(input);
    const argsHash = packet.proposedAction.canonicalArgsSha256;

    const askOwner = (failureCode: TrustFailureCode, rationale: string): TrustEvaluationResult => ({
      decision: 'ask_owner',
      reason: input.predicate,
      rationale,
      failureCode,
      packet,
      card: buildDecisionCard({
        sessionId: input.sessionId,
        reason: input.predicate,
        toolName: packet.proposedAction.toolName,
        target: packet.proposedAction.target,
        summary: rationale,
        argsSummary: packet.proposedAction.canonicalArgsSummary,
        now,
        ttlMs: this.approvalCardTtlMs,
      }),
    });

    // 1. Session-scoped approval matching (never approves cross-session)
    let sawCrossSessionMatch = false;
    for (const grant of input.ownerApprovals ?? []) {
      const actionMatches =
        grant.approvedByOwner === true &&
        !grant.consumed &&
        grant.expiresAt > now &&
        grant.predicate === input.predicate &&
        grant.toolName === packet.proposedAction.toolName &&
        grant.canonicalArgsSha256 === argsHash;
      if (!actionMatches) continue;
      if (grant.sessionId !== input.sessionId) {
        sawCrossSessionMatch = true;
        continue;
      }
      return {
        decision: 'approve',
        reason: input.predicate,
        rationale: `Matched verified session-scoped owner approval (${grant.approvalId}).`,
        packet,
        matchedApprovalId: grant.approvalId,
      };
    }
    if (sawCrossSessionMatch) {
      return askOwner(
        'CROSS_SESSION_APPROVAL_REJECTED',
        'Rejected cross-session approval grant; explicit owner approval in the current session is required.',
      );
    }

    // 2. Explicit owner-direct prohibition & always-ask policy guards
    const prohibitionRe = PREDICATE_PROHIBITION_PATTERNS[input.predicate];
    if (prohibitionRe && packet.ownerUtterances.some((u) => prohibitionRe.test(u.text))) {
      return askOwner(
        'OWNER_PROHIBITION_DETECTED',
        'Owner-direct utterance contains an explicit prohibition for this side-effect category.',
      );
    }
    if (this.alwaysAskPredicates.has(input.predicate)) {
      return askOwner('POLICY_ALWAYS_ASK', `Predicate "${input.predicate}" always requires explicit owner confirmation.`);
    }

    // 3. Independent review model call (Fail-Closed on missing/timeout/error/drift/low-reasoning)
    if (!this.reviewModelCall) {
      return askOwner('NO_REVIEW_MODEL', 'No independent trust review model is configured; failing closed.');
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: TrustReviewModelResponse;
    try {
      response = await Promise.race([
        this.reviewModelCall(packet, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Independent trust reviewer timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
        }),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return askOwner(/timed out|abort/i.test(msg) ? 'REVIEW_TIMEOUT' : 'REVIEW_ERROR', `Independent trust review failed closed: ${msg}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (!response || typeof response !== 'object') {
      return askOwner('INVALID_REVIEW_RESPONSE', 'Reviewer returned an empty or malformed response.');
    }
    if (
      !response.modelId ||
      DISALLOWED_LOW_REASONING_MODEL_RE.test(response.modelId) ||
      !response.reasoningEffort ||
      !ALLOWED_REASONING_EFFORTS.has(response.reasoningEffort)
    ) {
      return askOwner(
        'LOW_REASONING_MODEL_REJECTED',
        `Rejected low-reasoning reviewer model "${response.modelId ?? 'unknown'}" (effort=${response.reasoningEffort ?? 'missing'}).`,
      );
    }
    if (this.expectedModelVersion && response.modelVersion !== this.expectedModelVersion) {
      return askOwner(
        'MODEL_VERSION_DRIFT',
        `Reviewer model version drift detected (expected "${this.expectedModelVersion}", got "${response.modelVersion ?? 'missing'}").`,
      );
    }
    if (response.decision === 'deny') {
      return { decision: 'deny', reason: input.predicate, rationale: sanitizeText(response.rationale || 'Denied by reviewer.'), packet };
    }
    if (response.decision === 'approve') {
      if (packet.ownerUtterances.length === 0 && packet.standingRules.length === 0) {
        return askOwner('NO_OWNER_BASIS_FOR_APPROVAL', 'Cannot approve side-effect without verified owner utterance or standing rule.');
      }
      return { decision: 'approve', reason: input.predicate, rationale: sanitizeText(response.rationale || 'Approved.'), packet };
    }
    if (response.decision === 'ask_owner') {
      return askOwner('MODEL_ESCALATED', sanitizeText(response.rationale || 'Reviewer requested owner approval.'));
    }
    return askOwner('INVALID_REVIEW_RESPONSE', `Unexpected reviewer decision "${String(response.decision)}"; failing closed.`);
  }
}
