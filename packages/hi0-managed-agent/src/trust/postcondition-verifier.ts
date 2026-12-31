import { performance } from 'node:perf_hooks';
import type { CallerIntentRecord } from '../ledger/caller-intent-journal.js';

export type CompletionClaimCategory =
  | 'send'
  | 'cancel_unsubscribe'
  | 'book'
  | 'purchase'
  | 'update'
  | 'delete'
  | 'generic_complete';

export interface DetectedCompletionClaim {
  category: CompletionClaimCategory;
  matchedText: string;
  clause: string;
}

export interface TurnToolTraceEvidence {
  toolName: string;
  kind: 'read' | 'write';
  httpStatus?: number;
  ok?: boolean;
  payload?: unknown;
  error?: string;
  readAfterWriteVerified?: boolean;
}

export interface CompletionTurnEvidence {
  toolTraces?: readonly TurnToolTraceEvidence[];
  callerIntents?: readonly CallerIntentRecord[];
}

export interface SilentBusinessFailureCheck {
  failed: boolean;
  reason?: string;
}

export interface CompletionVerificationResult {
  verified: boolean;
  blocked: boolean;
  claimsDetected: DetectedCompletionClaim[];
  verifiedReceiptCount: number;
  silentFailures: Array<{ source: string; reason: string }>;
  failureReasons: string[];
  correctiveFeedback?: string;
  durationMs: number;
}

export interface CircuitBreakerOptions {
  maxConsecutiveToolFailures?: number;
  maxConsecutiveReplanFailures?: number;
}

export interface CircuitBreakerDiagnostic {
  tripped: boolean;
  reason: 'tool_failure_limit' | 'replan_failure_limit' | null;
  toolName?: string;
  errorSignature?: string;
  consecutiveCount: number;
  threshold: number;
  message: string;
}

export const DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES = 5;
export const DEFAULT_MAX_CONSECUTIVE_REPLAN_FAILURES = 3;

const NEGATION_OR_PENDING_RE =
  /(?:\b(?:not|never|haven['’]?t|hasn['’]?t|didn['’]?t|did\s+not|have\s+not|has\s+not|failed\s+to|unable\s+to|cannot|can['’]?t|couldn['’]?t|could\s+not|won['’]?t|will\s+not|waiting\s+(?:for|on)|pending|about\s+to|ready\s+to|drafted\s+but)\b|尚未|还没|还没有|未能|无法|未发送|未退订|未预订|未修改|未删除|未下单|没有发送|没有退订|没有预订|没有修改|没有下单|未能完成|失败|待您确认|请确认后|暂未)/i;

const CLAIM_RULES: ReadonlyArray<{ category: CompletionClaimCategory; pattern: RegExp }> = [
  {
    category: 'send',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:发送|发出去|发出|回复)|发送成功|\b(?:i['’]?ve\s+sent|i\s+have\s+sent|successfully\s+sent|has\s+been\s+sent|was\s+sent|email\s+sent|message\s+sent|sent\s+(?:the\s+)?(?:email|message|reply|invite))\b)/i,
  },
  {
    category: 'cancel_unsubscribe',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:退订|取消)|退订成功|取消成功|\b(?:unsubscribed|successfully\s+(?:canceled|cancelled|unsubscribed)|has\s+been\s+(?:canceled|cancelled)|subscription\s+(?:canceled|cancelled)|(?:canceled|cancelled)\s+(?:the\s+)?(?:subscription|plan|booking|order|reservation))\b)/i,
  },
  {
    category: 'book',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:预订|预定|订好)|预订成功|预定成功|订好了|\b(?:i['’]?ve\s+booked|i\s+have\s+booked|successfully\s+booked|has\s+been\s+booked|reservation\s+confirmed|flight\s+booked|hotel\s+booked|booked\s+(?:the\s+)?(?:flight|hotel|table|room|ticket|appointment))\b)/i,
  },
  {
    category: 'purchase',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:下单|购买|付款|支付)|购买成功|下单成功|支付成功|\b(?:i['’]?ve\s+purchased|i\s+have\s+purchased|successfully\s+purchased|order\s+placed|purchase\s+complete(?:d)?|checkout\s+complete(?:d)?|purchased\s+(?:the\s+)?\w+|paid\s+for)\b)/i,
  },
  {
    category: 'update',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:修改|更新|改好)|修改成功|更新成功|\b(?:i['’]?ve\s+(?:updated|modified)|i\s+have\s+(?:updated|modified)|successfully\s+(?:updated|modified|changed)|has\s+been\s+(?:updated|modified|changed)|(?:updated|modified)\s+(?:the\s+)?(?:event|calendar|invite|settings?|record|profile|booking|order))\b)/i,
  },
  {
    category: 'delete',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:删除|移除)|删除成功|\b(?:i['’]?ve\s+(?:deleted|removed)|i\s+have\s+(?:deleted|removed)|successfully\s+(?:deleted|removed)|has\s+been\s+(?:deleted|removed)|(?:deleted|removed)\s+(?:the\s+)?(?:email|event|file|item|record|account))\b)/i,
  },
  {
    category: 'generic_complete',
    pattern:
      /(?:已(?:经)?(?:(?:帮|为|替)(?:您|你))?(?:办妥|搞定|完成操作)|全部完成|操作已完成|\b(?:all\s+done|task\s+completed|successfully\s+completed|done\s+and\s+confirmed)\b|^\s*done[!.]?\s*$)/i,
  },
];

const SILENT_FAILURE_STATUS_RE =
  /^(?:fail(?:ed|ure)?|error|validation_failed|rejected|denied|declined|aborted|blocked|invalid|unprocessable|partial_failure|not_applied|unverified)$/i;

/** Inspects HTTP 200 / transport-OK payloads for silent business failures (e.g. `{ status: "validation_failed" }`, `{ ok: false }`). */
export function detectSilentBusinessFailure(payload: unknown, depth: number = 0): SilentBusinessFailureCheck {
  if (payload === null || payload === undefined || depth > 3) return { failed: false };
  if (typeof payload === 'string') {
    const t = payload.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try {
        return detectSilentBusinessFailure(JSON.parse(t), depth + 1);
      } catch {
        return { failed: false };
      }
    }
    return { failed: false };
  }
  if (Array.isArray(payload)) {
    for (const item of payload.slice(0, 10)) {
      const nested = detectSilentBusinessFailure(item, depth + 1);
      if (nested.failed) return nested;
    }
    return { failed: false };
  }
  if (typeof payload !== 'object') return { failed: false };

  const record = payload as Record<string, unknown>;
  for (const key of ['ok', 'success', 'succeeded', 'applied', 'committed']) {
    if (record[key] === false) {
      const detail = typeof record.message === 'string' ? record.message : typeof record.error === 'string' ? record.error : `${key}=false`;
      return { failed: true, reason: `Silent business failure (${key}: false — ${detail})` };
    }
  }
  for (const key of ['status', 'state', 'result']) {
    const val = record[key];
    if (typeof val === 'string' && SILENT_FAILURE_STATUS_RE.test(val.trim())) {
      return { failed: true, reason: `Silent business failure (${key}: "${val.trim()}")` };
    }
  }
  if (typeof record.error === 'string' && record.error.trim().length > 0) {
    return { failed: true, reason: `Silent business failure (error: "${record.error.trim()}")` };
  }
  if (record.error && typeof record.error === 'object') {
    return { failed: true, reason: 'Silent business failure (non-empty error object)' };
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    return { failed: true, reason: `Silent business failure (${record.errors.length} error(s) in errors[])` };
  }
  for (const key of ['errorCode', 'error_code']) {
    const code = record[key];
    if ((typeof code === 'string' && code.trim() !== '' && !/^(?:0|ok|none)$/i.test(code.trim())) || (typeof code === 'number' && code !== 0)) {
      return { failed: true, reason: `Silent business failure (${key}: ${String(code)})` };
    }
  }
  for (const key of ['data', 'body', 'response', 'receipt']) {
    if (record[key] !== undefined) {
      const nested = detectSilentBusinessFailure(record[key], depth + 1);
      if (nested.failed) return nested;
    }
  }
  return { failed: false };
}

/** Deterministically detects side-effect completion claims while filtering negated/pending statements. */
export function detectCompletionClaims(replyText: string): DetectedCompletionClaim[] {
  const clauses = replyText
    .split(/[\n.!?;。！？；]+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const claims: DetectedCompletionClaim[] = [];
  const seen = new Set<string>();

  for (const clause of clauses) {
    if (NEGATION_OR_PENDING_RE.test(clause)) continue;
    for (const rule of CLAIM_RULES) {
      const match = rule.pattern.exec(clause);
      if (!match) continue;
      const key = `${rule.category}:${match[0].toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      claims.push({
        category: rule.category,
        matchedText: match[0],
        clause: clause.length > 160 ? `${clause.slice(0, 157)}...` : clause,
      });
    }
  }
  return claims;
}

/**
 * ICML 2026 FAGEN <2ms deterministic false-success detector.
 * Cross-checks completion claims against caller-intent-journal `returned` write receipts,
 * write tool traces, and read-after-write verification (catching HTTP 200 silent failures).
 */
export function verifyCompletionClaim(
  replyText: string,
  turnEvidence: CompletionTurnEvidence,
): CompletionVerificationResult {
  const startMs = performance.now();
  const claimsDetected = detectCompletionClaims(replyText);
  if (claimsDetected.length === 0) {
    return {
      verified: true,
      blocked: false,
      claimsDetected: [],
      verifiedReceiptCount: 0,
      silentFailures: [],
      failureReasons: [],
      durationMs: performance.now() - startMs,
    };
  }

  let verifiedReceiptCount = 0;
  const silentFailures: Array<{ source: string; reason: string }> = [];
  const unresolvedActionFailures = new Map<string, string>();
  const unresolvedUncertainIntents = new Map<string, string>();
  const failureReasons: string[] = [];

  const chronologicalIntents = [...(turnEvidence.callerIntents ?? [])].sort(
    (a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt,
  );

  for (const intent of chronologicalIntents) {
    if (intent.outcome === 'returned') {
      const check = detectSilentBusinessFailure(intent.receiptJson);
      if (check.failed) {
        const reason = check.reason ?? 'Silent business failure in intent receipt';
        silentFailures.push({ source: `intent:${intent.actionName}(${intent.intentUuid})`, reason });
        unresolvedActionFailures.set(intent.actionName, reason);
      } else {
        verifiedReceiptCount += 1;
        unresolvedActionFailures.delete(intent.actionName);
        unresolvedUncertainIntents.delete(intent.intentUuid);
      }
    } else if (intent.outcome === 'in_flight' || intent.outcome === 'unknown') {
      const reason = `Intent "${intent.actionName}" (${intent.intentUuid}) is "${intent.outcome}".`;
      failureReasons.push(reason);
      unresolvedUncertainIntents.set(intent.intentUuid, reason);
    } else {
      const reason = `Intent "${intent.actionName}" (${intent.intentUuid}) is "${intent.outcome}".`;
      failureReasons.push(reason);
      unresolvedActionFailures.set(intent.actionName, reason);
    }
  }

  for (const trace of turnEvidence.toolTraces ?? []) {
    const check = detectSilentBusinessFailure(trace.payload);
    if (trace.kind === 'write') {
      const httpFailed = trace.httpStatus !== undefined && (trace.httpStatus < 200 || trace.httpStatus >= 300);
      if (trace.error) {
        const reason = `Write tool "${trace.toolName}" returned error: ${trace.error}`;
        failureReasons.push(reason);
        unresolvedActionFailures.set(trace.toolName, reason);
      } else if (trace.ok === false || httpFailed) {
        const reason = `Write tool "${trace.toolName}" failed (ok=${String(trace.ok)}, httpStatus=${String(trace.httpStatus)}).`;
        failureReasons.push(reason);
        unresolvedActionFailures.set(trace.toolName, reason);
      } else if (check.failed) {
        const reason = check.reason ?? 'HTTP 200 silent business failure';
        silentFailures.push({ source: `tool:${trace.toolName}`, reason });
        unresolvedActionFailures.set(trace.toolName, reason);
      } else {
        verifiedReceiptCount += 1;
        unresolvedActionFailures.delete(trace.toolName);
      }
    } else if (trace.readAfterWriteVerified === true) {
      if (check.failed) {
        const reason = check.reason ?? 'Read-after-write verification failed';
        silentFailures.push({ source: `read_after_write:${trace.toolName}`, reason });
        unresolvedActionFailures.set(trace.toolName, reason);
      } else {
        verifiedReceiptCount += 1;
        unresolvedActionFailures.delete(trace.toolName);
      }
    }
  }

  for (const sf of silentFailures) failureReasons.push(`${sf.source}: ${sf.reason}`);

  if (
    verifiedReceiptCount === 0 ||
    unresolvedActionFailures.size > 0 ||
    unresolvedUncertainIntents.size > 0
  ) {
    if (failureReasons.length === 0) {
      failureReasons.push('No matching `returned` caller-intent write receipt or read-after-write verification exists.');
    }
    const summary = claimsDetected.map((c) => `"${c.matchedText}" (${c.category})`).join(', ');
    return {
      verified: false,
      blocked: true,
      claimsDetected,
      verifiedReceiptCount,
      silentFailures,
      failureReasons,
      correctiveFeedback:
        `[POSTCONDITION_BLOCKED] Reply claimed completion (${summary}), but deterministic verification found unconfirmed/failed write postconditions: ` +
        `${failureReasons.join(' | ')}. Report the actual blocker or verify the write before claiming completion.`,
      durationMs: performance.now() - startMs,
    };
  }

  return {
    verified: true,
    blocked: false,
    claimsDetected,
    verifiedReceiptCount,
    silentFailures,
    failureReasons,
    durationMs: performance.now() - startMs,
  };
}

const normalizeSignature = (raw?: string): string => {
  const cleaned = (raw ?? '*').trim().toLowerCase().replace(/\s+/g, ' ');
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned || '*';
};

/** Hard circuit breaker: trips after 5 consecutive same-tool/signature failures or 3 replan failures. */
export class ToolCircuitBreaker {
  private readonly maxToolFailures: number;
  private readonly maxReplanFailures: number;
  private readonly toolStreaks = new Map<string, number>();
  private readonly sigStreaks = new Map<string, number>();
  private replanStreak = 0;
  private trippedDiagnostic: CircuitBreakerDiagnostic | null = null;

  constructor(options: CircuitBreakerOptions = {}) {
    this.maxToolFailures = Math.max(1, Math.floor(options.maxConsecutiveToolFailures ?? DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURES));
    this.maxReplanFailures = Math.max(1, Math.floor(options.maxConsecutiveReplanFailures ?? DEFAULT_MAX_CONSECUTIVE_REPLAN_FAILURES));
  }

  recordToolFailure(toolName: string, errorSignature?: string): CircuitBreakerDiagnostic {
    if (this.trippedDiagnostic) return this.trippedDiagnostic;
    const tool = toolName.trim() || 'unknown_tool';
    const sig = normalizeSignature(errorSignature);
    const toolCount = (this.toolStreaks.get(tool) ?? 0) + 1;
    const sigCount = (this.sigStreaks.get(`${tool}::${sig}`) ?? 0) + 1;
    this.toolStreaks.set(tool, toolCount);
    this.sigStreaks.set(`${tool}::${sig}`, sigCount);

    const count = Math.max(toolCount, sigCount);
    if (count >= this.maxToolFailures) {
      this.trippedDiagnostic = {
        tripped: true,
        reason: 'tool_failure_limit',
        toolName: tool,
        errorSignature: sig,
        consecutiveCount: count,
        threshold: this.maxToolFailures,
        message: `Circuit breaker tripped: tool "${tool}" failed ${count} consecutive times (signature="${sig}").`,
      };
      return this.trippedDiagnostic;
    }
    return {
      tripped: false,
      reason: null,
      toolName: tool,
      errorSignature: sig,
      consecutiveCount: count,
      threshold: this.maxToolFailures,
      message: `Tool "${tool}" consecutive failure ${count}/${this.maxToolFailures}.`,
    };
  }

  recordToolSuccess(toolName: string): void {
    if (this.trippedDiagnostic) return;
    const tool = toolName.trim() || 'unknown_tool';
    this.toolStreaks.delete(tool);
    for (const key of this.sigStreaks.keys()) {
      if (key.startsWith(`${tool}::`)) this.sigStreaks.delete(key);
    }
  }

  recordReplanFailure(reason?: string): CircuitBreakerDiagnostic {
    if (this.trippedDiagnostic) return this.trippedDiagnostic;
    this.replanStreak += 1;
    const sig = normalizeSignature(reason);
    if (this.replanStreak >= this.maxReplanFailures) {
      this.trippedDiagnostic = {
        tripped: true,
        reason: 'replan_failure_limit',
        errorSignature: sig,
        consecutiveCount: this.replanStreak,
        threshold: this.maxReplanFailures,
        message: `Circuit breaker tripped: ${this.replanStreak} consecutive decomposition/replan failures.`,
      };
      return this.trippedDiagnostic;
    }
    return {
      tripped: false,
      reason: null,
      errorSignature: sig,
      consecutiveCount: this.replanStreak,
      threshold: this.maxReplanFailures,
      message: `Decomposition/replan consecutive failure ${this.replanStreak}/${this.maxReplanFailures}.`,
    };
  }

  recordReplanSuccess(): void {
    if (!this.trippedDiagnostic) this.replanStreak = 0;
  }

  isTripped(): boolean {
    return this.trippedDiagnostic !== null;
  }

  getDiagnostic(): CircuitBreakerDiagnostic | null {
    return this.trippedDiagnostic ? { ...this.trippedDiagnostic } : null;
  }

  canExecute(toolName?: string): { allowed: boolean; diagnostic: CircuitBreakerDiagnostic | null } {
    if (this.trippedDiagnostic) return { allowed: false, diagnostic: { ...this.trippedDiagnostic } };
    if (toolName && (this.toolStreaks.get(toolName.trim()) ?? 0) >= this.maxToolFailures) {
      return {
        allowed: false,
        diagnostic: {
          tripped: true,
          reason: 'tool_failure_limit',
          toolName: toolName.trim(),
          consecutiveCount: this.toolStreaks.get(toolName.trim()) ?? this.maxToolFailures,
          threshold: this.maxToolFailures,
          message: `Tool "${toolName.trim()}" reached failure limit.`,
        },
      };
    }
    return { allowed: true, diagnostic: null };
  }

  reset(): void {
    this.toolStreaks.clear();
    this.sigStreaks.clear();
    this.replanStreak = 0;
    this.trippedDiagnostic = null;
  }
}
