/**
 * Pure @hi0/protocol DTO mappers, decision card builders, spend accounting helper,
 * and `ManagedFxDriver` host-tool wrapper for `PersonalAgentKernel`.
 */

import { randomUUID } from 'node:crypto';
import type { FxAgentHostTool, FxToolContext } from 'libfx/node';
import {
  normalizeSpendBudgetStatus,
  type CallerIntentUnknownPromptDto,
  type Hi0MemoryEntryDto,
  type Hi0MemoryRecallSummaryDto,
  type Hi0MemorySourceChannel,
  type Hi0PendingMemoryApprovalDto,
  type ManagedProviderId,
  type ManagedTurnUsage,
  type SpendBudgetStatusDto,
  type WaitingOnYouActionKind,
  type WaitingOnYouDecisionCardDto,
} from '@hi0/protocol';
import type {
  CallerIntentRecord,
  CallerIntentUnknownPrompt,
} from './ledger/caller-intent-journal.js';
import type {
  RecordSpendResult,
  SpendBudgetLedger,
  SpendBudgetStatus,
  SpendChannel,
} from './ledger/spend-budget-ledger.js';
import type { PreTurnRecallResult } from './memory/memory-preturn-recall.js';
import type {
  Hi0MemoryEntry,
  Hi0MemoryWriteChannel,
  Hi0PendingMemoryWrite,
} from './memory/memory-types.js';
import type {
  AfterToolExecutionInput,
  AfterToolExecutionOutcome,
  BeforeSideEffectToolCall,
  BeforeSideEffectToolDecision,
} from './personal-agent-kernel-types.js';
import {
  TRUST_SIDE_EFFECT_PREDICATES,
  type TrustSideEffectPredicate,
} from './trust/independent-trust-reviewer.js';
import type { CircuitBreakerDiagnostic } from './trust/postcondition-verifier.js';

const SIDE_EFFECT_PREDICATE_SET: ReadonlySet<string> = new Set(TRUST_SIDE_EFFECT_PREDICATES);

const READ_ONLY_TOOL_RE =
  /^(?:ask_user_questions|read_personal_skill|read(?:_|$)|list(?:_|$)|get(?:_|$)|search(?:_|$)|find(?:_|$)|grep(?:_|$)|glob(?:_|$)|inspect(?:_|$)|lookup(?:_|$)|browser_(?:read|extract|snapshot|screenshot|find|list|inspect|scroll|query)|web_(?:search|fetch|read)|http_get|ui_(?:observe|screenshot|wait)|app_list|hi0_screenshot|hi0_search|hi0_artifact_(?:read|check))$/i;

const LOCAL_SANDBOX_TOOL_RE =
  /^(?:shell|bash|exec|write|edit|patch_file|workspace_files|hi0_artifact_(?:publish|data)|hi0_present)$/i;

const TOOL_PREDICATE_RULES: ReadonlyArray<{ predicate: TrustSideEffectPredicate; pattern: RegExp }> = [
  { predicate: 'owner_purchase', pattern: /(?:^|[_:-])(?:pay|payment|purchase|checkout|charge|buy|order_place|vault_pay)(?:$|[_:-])/i },
  { predicate: 'owner_book', pattern: /(?:^|[_:-])(?:book|booking|reserve|reservation)(?:$|[_:-])/i },
  { predicate: 'owner_delete', pattern: /(?:^|[_:-])(?:delete|remove|trash|purge|erase)(?:$|[_:-])/i },
  { predicate: 'owner_send', pattern: /(?:^|[_:-])(?:send|smtp|email_send|mail_send|reply|forward|post_message|slack_send|telegram_send|sms|dm_send|notify|share_external)(?:$|[_:-])/i },
  { predicate: 'owner_event', pattern: /(?:^|[_:-])(?:calendar|event_create|event_update|event_delete|invite|reschedule|rsvp)(?:$|[_:-])/i },
  { predicate: 'owner_sign_in', pattern: /(?:^|[_:-])(?:login|sign_in|signin|vault_autofill|oauth_connect)(?:$|[_:-])/i },
  { predicate: 'owner_settings', pattern: /(?:^|[_:-])(?:settings_update|account_settings|change_settings|permissions_update)(?:$|[_:-])/i },
  { predicate: 'owner_commitment', pattern: /(?:^|[_:-])(?:cancel|unsubscribe|submit_form|submit_application|commit|sign_document)(?:$|[_:-])/i },
  { predicate: 'owner_open', pattern: /(?:^|[_:-])(?:owner_open|open_external)(?:$|[_:-])/i },
  { predicate: 'owner_update', pattern: /(?:^|[_:-])(?:update_remote|modify_remote|profile_update|billing_update|record_update)(?:$|[_:-])/i },
];

function mapWriteChannelToSourceChannel(channel: Hi0MemoryWriteChannel): Hi0MemorySourceChannel {
  return channel === 'background' ? 'background' : channel === 'im' ? 'im' : 'owner_direct';
}

export function toHi0MemoryEntryDto(entry: Hi0MemoryEntry): Hi0MemoryEntryDto {
  return {
    id: entry.id,
    area: entry.area,
    slug: entry.slug,
    body: entry.body,
    supportQuote: entry.supportQuote,
    sourceMessageId: entry.sourceMessageId,
    pinned: entry.pinned,
    expiresAt: entry.expiresAt,
    replacedBySlug: entry.replacedBySlug,
    status: entry.status,
    updatedAt: entry.updatedAt,
  };
}

export function toHi0PendingMemoryApprovalDto(
  pending: Hi0PendingMemoryWrite,
): Hi0PendingMemoryApprovalDto {
  return {
    approvalId: pending.id,
    area: pending.area,
    slug: pending.slug,
    body: pending.body,
    supportQuote: pending.supportQuote,
    sourceMessageId: pending.sourceMessageId,
    sourceChannel: mapWriteChannelToSourceChannel(pending.channel),
    pinned: pending.pinned,
    expiresAt: pending.expiresAt,
    reason: pending.reason ? pending.reason.slice(0, 400) : undefined,
    status: pending.status === 'pending_approval' ? 'pending' : pending.status,
    createdAt: pending.createdAt,
    decidedAt: pending.resolvedAt,
  };
}

export function toMemoryRecallSummaryDto(recall: PreTurnRecallResult): Hi0MemoryRecallSummaryDto {
  return {
    recalledCount: recall.memories.length,
    updateCheckCount: recall.memories.filter((m) => m.isUpdateCheck).length,
    historySnippetCount: recall.history.length,
    expandedQuota: recall.features.isAggregationIntent,
    precheckHints: recall.precheckHints.slice(0, 32).map((h) => h.slice(0, 400)),
    areasMatched: [...new Set(recall.memories.map((m) => m.entry.area))],
    elapsedMs: recall.elapsedMs,
  };
}

export function toCallerIntentUnknownPromptDto(
  prompt: CallerIntentUnknownPrompt,
  detectedAt: number = prompt.detectedAt,
): CallerIntentUnknownPromptDto {
  return {
    intentUuid: prompt.intentUuid,
    sessionId: prompt.sessionId,
    target: prompt.target.slice(0, 256),
    actionName: prompt.actionName.slice(0, 128),
    canonicalArgsSha256: prompt.canonicalArgsSha256,
    outcome: prompt.outcome,
    summary: (prompt.summary || prompt.message).slice(0, 1_000),
    createdAt: prompt.createdAt,
    detectedAt,
  };
}

export function callerIntentRecordToUnknownPromptDto(
  record: CallerIntentRecord,
  detectedAt: number,
): CallerIntentUnknownPromptDto {
  const outcome = record.outcome === 'in_flight' ? 'in_flight' : 'unknown';
  const summary =
    `Prior side-effect "${record.actionName}" on "${record.target}" (${record.intentUuid}) ` +
    `ended with outcome "${outcome}". Verify external state before retrying.`;
  return {
    intentUuid: record.intentUuid,
    sessionId: record.sessionId,
    target: record.target.slice(0, 256),
    actionName: record.actionName.slice(0, 128),
    canonicalArgsSha256: record.canonicalArgsSha256,
    outcome,
    summary: summary.slice(0, 1_000),
    createdAt: record.createdAt,
    detectedAt,
  };
}

export function toSpendBudgetStatusDto(status: SpendBudgetStatus): SpendBudgetStatusDto {
  return normalizeSpendBudgetStatus({
    monthlyLimitUsd: status.monthlyLimitUsd,
    monthlySpentUsd: status.monthlySpentUsd,
    taskCheckpointUsd: status.taskCheckpointUsd,
    proactiveMonthlyLimitUsd: status.proactiveMonthlyLimitUsd,
    proactiveSpentUsd: status.proactiveSpentUsd,
    proactiveReservedUsd: status.proactiveReservedUsd,
    updatedAt: status.updatedAt,
  });
}

export function buildBudgetDecisionCard(params: {
  sessionId: string;
  title: string;
  summary: string;
  actionPreview: string;
  actions: WaitingOnYouActionKind[];
  budgetUsdSpent: number;
  nowMs: number;
  ttlMs: number;
}): WaitingOnYouDecisionCardDto {
  return {
    cardId: `budget_${randomUUID()}`,
    sessionId: params.sessionId,
    reason: 'budget_checkpoint',
    title: params.title.slice(0, 200),
    summary: params.summary.slice(0, 1_000),
    actionPreview: params.actionPreview.slice(0, 2_000),
    actions: params.actions,
    createdAt: params.nowMs,
    expiresAt: params.nowMs + Math.max(60_000, params.ttlMs),
    budgetUsdSpent: Math.max(0, params.budgetUsdSpent),
  };
}

export function buildUnknownReplayDecisionCard(
  prompt: CallerIntentUnknownPromptDto,
  nowMs: number,
  ttlMs: number,
): WaitingOnYouDecisionCardDto {
  return {
    cardId: `replay_${randomUUID()}`,
    sessionId: prompt.sessionId,
    reason: 'unknown_replay',
    title: `Verify interrupted action: ${prompt.actionName}`.slice(0, 200),
    summary: prompt.summary.slice(0, 1_000),
    actionPreview: JSON.stringify({
      intentUuid: prompt.intentUuid,
      actionName: prompt.actionName,
      target: prompt.target,
      outcome: prompt.outcome,
    }).slice(0, 2_000),
    actions: ['approve', 'deny', 'open_viewport'],
    createdAt: nowMs,
    expiresAt: nowMs + Math.max(60_000, ttlMs),
  };
}

function normalizeToolArgsRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return input === undefined ? {} : { value: input };
}

function extractTargetFromToolArgs(toolName: string, args: Record<string, unknown>): string {
  for (const key of ['target', 'to', 'recipient', 'url', 'resourceId', 'eventId', 'email', 'accountId', 'domain', 'path']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 256);
  }
  return toolName.slice(0, 256);
}

export function classifyToolSideEffectPredicate(
  toolName: string,
  args: Record<string, unknown>,
  idempotent?: boolean,
): TrustSideEffectPredicate | null {
  if (idempotent === true) return null;
  const cleanName = toolName.trim();
  if (!cleanName || READ_ONLY_TOOL_RE.test(cleanName) || LOCAL_SANDBOX_TOOL_RE.test(cleanName)) {
    return null;
  }
  const explicit = args.trustPredicate;
  if (typeof explicit === 'string' && SIDE_EFFECT_PREDICATE_SET.has(explicit)) {
    return explicit as TrustSideEffectPredicate;
  }
  for (const rule of TOOL_PREDICATE_RULES) {
    if (rule.pattern.test(cleanName)) return rule.predicate;
  }
  return null;
}

export function summarizeToolStep(
  toolName: string,
  target: string,
  payload: unknown,
  error?: string,
): string {
  if (error) return `${toolName} on ${target} failed: ${error}`.slice(0, 240);
  let detail = '';
  if (typeof payload === 'string') {
    detail = payload.replace(/\s+/g, ' ').trim();
  } else if (payload && typeof payload === 'object') {
    try {
      detail = JSON.stringify(payload);
    } catch {
      detail = String(payload);
    }
  }
  return (detail ? `${toolName} (${target}): ${detail}` : `${toolName} (${target})`).slice(0, 240);
}

function isInterruptedToolError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b(?:timeout|timed\s*out|econnreset|econnrefused|epipe|etimedout|socket\s+hang\s+up|aborted|network\s+error|fetch\s+failed)\b/i.test(msg);
}

export function recordKernelSpend(
  ledger: SpendBudgetLedger,
  input: {
    taskId: string;
    sessionId: string;
    channel?: SpendChannel;
    providerId?: ManagedProviderId | string;
    modelId?: string;
    usage?: ManagedTurnUsage | null;
    costUsd?: number;
    nowMs: number;
  },
): RecordSpendResult | null {
  if (input.usage && input.providerId && input.modelId) {
    return ledger.recordUsageSpend({
      taskId: input.taskId,
      sessionId: input.sessionId,
      channel: input.channel,
      providerId: input.providerId,
      modelId: input.modelId,
      usage: input.usage,
      fallbackCostUsd: input.costUsd,
      now: input.nowMs,
    });
  }
  if (typeof input.costUsd === 'number' && input.costUsd > 0) {
    return ledger.recordSpendUsd({
      taskId: input.taskId,
      sessionId: input.sessionId,
      channel: input.channel,
      providerId: input.providerId,
      modelId: input.modelId,
      costUsd: input.costUsd,
      now: input.nowMs,
    });
  }
  return null;
}

export function wrapKernelHostTool(
  tool: FxAgentHostTool,
  hooks: {
    getActiveTurnId: (sessionId: string) => string | null;
    classifyToolPredicate: (
      toolName: string,
      args: Record<string, unknown>,
      idempotent?: boolean,
    ) => TrustSideEffectPredicate | null;
    canExecuteTool: (sessionId: string, toolName: string) => {
      allowed: boolean;
      diagnostic: CircuitBreakerDiagnostic | null;
    };
    beforeSideEffectTool: (call: BeforeSideEffectToolCall) => Promise<BeforeSideEffectToolDecision>;
    afterToolExecution: (result: AfterToolExecutionInput) => AfterToolExecutionOutcome;
  },
): FxAgentHostTool {
  if (tool.name === 'ask_user_questions') return tool;
  return {
    ...tool,
    execute: async (input: unknown, ctx: FxToolContext) => {
      const hi0SessionId =
        ctx?.context &&
        typeof ctx.context === 'object' &&
        !Array.isArray(ctx.context) &&
        typeof (ctx.context as Record<string, unknown>).hi0SessionId === 'string'
          ? ((ctx.context as Record<string, unknown>).hi0SessionId as string)
          : (ctx?.sessionId ?? 'default');
      const turnId = hooks.getActiveTurnId(hi0SessionId) ?? undefined;
      const argsRecord = normalizeToolArgsRecord(input);
      const target = extractTargetFromToolArgs(tool.name, argsRecord);
      const predicate = hooks.classifyToolPredicate(tool.name, argsRecord, tool.idempotent);
      let openedIntentUuid: string | undefined;

      if (predicate) {
        const gate = await hooks.beforeSideEffectTool({
          sessionId: hi0SessionId,
          turnId,
          taskId: turnId ?? hi0SessionId,
          intentUuid: ctx?.executionId?.trim() || undefined,
          toolName: tool.name,
          target,
          args: argsRecord,
          predicate,
        });
        if (!gate.allowed) {
          return {
            ok: false,
            blocked: true,
            decision: gate.decision,
            error: gate.reason,
            ...(gate.card ? { decisionCard: gate.card } : {}),
            ...(gate.unknownPrompt ? { unknownPrompt: gate.unknownPrompt } : {}),
          };
        }
        openedIntentUuid = gate.intent.intentUuid;
      } else {
        const breakerCheck = hooks.canExecuteTool(hi0SessionId, tool.name);
        if (!breakerCheck.allowed && breakerCheck.diagnostic) {
          return {
            ok: false,
            blocked: true,
            decision: 'circuit_breaker_tripped',
            error: breakerCheck.diagnostic.message,
          };
        }
      }

      try {
        const res = await tool.execute(input, ctx);
        const obj = res && typeof res === 'object' ? (res as Record<string, unknown>) : null;
        const isError = obj?.ok === false || obj?.isError === true;
        hooks.afterToolExecution({
          sessionId: hi0SessionId,
          turnId,
          taskId: turnId ?? hi0SessionId,
          toolName: tool.name,
          target,
          kind: predicate ? 'write' : 'read',
          intentUuid: openedIntentUuid,
          ok: !isError,
          isError,
          payload: res,
          error: typeof obj?.error === 'string' ? obj.error : undefined,
        });
        return res;
      } catch (err) {
        hooks.afterToolExecution({
          sessionId: hi0SessionId,
          turnId,
          taskId: turnId ?? hi0SessionId,
          toolName: tool.name,
          target,
          kind: predicate ? 'write' : 'read',
          intentUuid: openedIntentUuid,
          intentOutcome: openedIntentUuid ? 'unknown' : undefined,
          ok: false,
          isError: true,
          interrupted: Boolean(openedIntentUuid) || isInterruptedToolError(err),
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };
}
