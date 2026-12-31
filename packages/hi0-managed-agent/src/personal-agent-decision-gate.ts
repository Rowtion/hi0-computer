/**
 * Cohesive side-effect pre-execution gate & Waiting-on-You decision card manager
 * for `PersonalAgentKernel`: enforces CircuitBreaker -> CallerIntentJournal replay
 * guard -> SpendBudgetLedger ($200/$5) -> IndependentTrustReviewer (zero-untrusted,
 * fail-closed) -> JIT live state re-verification -> two-phase `in_flight` open.
 */

import { randomUUID } from 'node:crypto';
import {
  WaitingOnYouDecisionResponseDtoSchema,
  type WaitingOnYouDecisionCardDto,
  type WaitingOnYouDecisionResponseDto,
} from '@hi0/protocol';
import type { ActionLedger } from './ledger/action-ledger.js';
import {
  computeCanonicalArgsSha256,
  type CallerIntentJournal,
} from './ledger/caller-intent-journal.js';
import type { SpendBudgetLedger } from './ledger/spend-budget-ledger.js';
import {
  buildBudgetDecisionCard,
  buildUnknownReplayDecisionCard,
  toCallerIntentUnknownPromptDto,
  toSpendBudgetStatusDto,
} from './personal-agent-kernel-helpers.js';
import type {
  BeforeSideEffectToolCall,
  BeforeSideEffectToolDecision,
  ResolveDecisionCardResult,
} from './personal-agent-kernel-types.js';
import {
  verifyJitStateBeforeExecute,
  type IndependentTrustReviewer,
  type OwnerApprovalGrant,
  type TrustContextMessage,
  type TrustSideEffectPredicate,
  type TrustStandingRule,
} from './trust/independent-trust-reviewer.js';
import type { ToolCircuitBreaker } from './trust/postcondition-verifier.js';

interface PendingDecisionCardMeta {
  card: WaitingOnYouDecisionCardDto;
  predicate?: TrustSideEffectPredicate;
  toolName?: string;
  canonicalArgsSha256?: string;
  taskId?: string;
  intentUuid?: string;
}

export interface PersonalAgentDecisionGateDeps {
  callerIntentJournal: CallerIntentJournal;
  spendBudgetLedger: SpendBudgetLedger;
  trustReviewer: IndependentTrustReviewer;
  getActionLedger: (sessionId: string) => ActionLedger;
  getCircuitBreaker: (sessionId: string) => ToolCircuitBreaker;
  getSessionMessages: (sessionId: string) => readonly TrustContextMessage[];
  getStandingRules: () => readonly TrustStandingRule[];
  approvalGrantTtlMs: number;
  onDecisionCard?: (card: WaitingOnYouDecisionCardDto) => void;
  now: () => number;
}

export class PersonalAgentDecisionGate {
  private readonly pendingDecisionCards = new Map<string, PendingDecisionCardMeta>();
  private readonly ownerApprovalGrants: OwnerApprovalGrant[] = [];

  constructor(private readonly deps: PersonalAgentDecisionGateDeps) {}

  private registerCard(meta: PendingDecisionCardMeta): WaitingOnYouDecisionCardDto {
    this.pendingDecisionCards.set(meta.card.cardId, meta);
    this.deps.onDecisionCard?.(meta.card);
    return meta.card;
  }

  getPendingCards(sessionId?: string): WaitingOnYouDecisionCardDto[] {
    return [...this.pendingDecisionCards.values()]
      .filter((m) => !sessionId || m.card.sessionId === sessionId)
      .map((m) => ({ ...m.card }));
  }

  async beforeSideEffectTool(call: BeforeSideEffectToolCall): Promise<BeforeSideEffectToolDecision> {
    const nowMs = call.nowMs ?? this.deps.now();
    const taskId = call.taskId ?? call.turnId ?? call.sessionId;
    const breakerCheck = this.deps.getCircuitBreaker(call.sessionId).canExecute(call.toolName);
    if (!breakerCheck.allowed && breakerCheck.diagnostic) {
      return {
        allowed: false,
        decision: 'circuit_breaker_tripped',
        reason: breakerCheck.diagnostic.message,
        diagnostic: breakerCheck.diagnostic,
      };
    }

    const argsSha = computeCanonicalArgsSha256(call.args);
    const guard = this.deps.callerIntentJournal.checkReplayGuard(
      call.sessionId,
      call.target,
      call.toolName,
      argsSha,
    );
    if (guard.blocked && guard.blockingRecord && guard.prompt) {
      const unknownPrompt = toCallerIntentUnknownPromptDto(guard.prompt, nowMs);
      const card = this.registerCard({
        card: buildUnknownReplayDecisionCard(unknownPrompt, nowMs, this.deps.approvalGrantTtlMs),
        intentUuid: guard.blockingRecord.intentUuid,
      });
      this.deps.getActionLedger(call.sessionId).recordMutation({
        mutationId: guard.blockingRecord.intentUuid,
        toolName: call.toolName,
        target: call.target,
        status: 'unknown_interrupted',
        summary: unknownPrompt.summary,
        updatedAt: nowMs,
      });
      return { allowed: false, decision: 'blocked_unknown_replay', reason: unknownPrompt.summary, unknownPrompt, card };
    }

    const monthlyCheck = this.deps.spendBudgetLedger.checkMonthlyCap(call.projectedCostUsd ?? 0, nowMs);
    if (!monthlyCheck.allowed) {
      const budgetStatus = toSpendBudgetStatusDto(monthlyCheck.status);
      const summary = `Monthly spend limit ($${budgetStatus.monthlyLimitUsd.toFixed(2)}) reached ($${budgetStatus.monthlySpentUsd.toFixed(2)} spent).`;
      const card = this.registerCard({
        card: buildBudgetDecisionCard({
          sessionId: call.sessionId,
          title: 'Monthly spend cap reached',
          summary,
          actionPreview: `${call.toolName} on ${call.target}`,
          actions: ['deny'],
          budgetUsdSpent: budgetStatus.monthlySpentUsd,
          nowMs,
          ttlMs: this.deps.approvalGrantTtlMs,
        }),
        taskId,
      });
      return { allowed: false, decision: 'budget_blocked', reason: summary, budgetStatus, card };
    }

    const checkpoint = this.deps.spendBudgetLedger.checkTaskCheckpoint(taskId);
    if (checkpoint.pauseRequired) {
      const budgetStatus = toSpendBudgetStatusDto(this.deps.spendBudgetLedger.getStatus(nowMs));
      const summary = `Task "${taskId}" reached $${checkpoint.spentUsd.toFixed(2)} (checkpoint $${checkpoint.checkpointUsd.toFixed(2)}). Confirm to continue.`;
      const card = this.registerCard({
        card: buildBudgetDecisionCard({
          sessionId: call.sessionId,
          title: `Spend checkpoint reached ($${checkpoint.spentUsd.toFixed(2)})`,
          summary,
          actionPreview: `${call.toolName} on ${call.target}`,
          actions: ['continue', 'deny'],
          budgetUsdSpent: checkpoint.spentUsd,
          nowMs,
          ttlMs: this.deps.approvalGrantTtlMs,
        }),
        taskId,
      });
      return { allowed: false, decision: 'budget_checkpoint_pause', reason: summary, checkpoint, budgetStatus, card };
    }

    const trustResult = await this.deps.trustReviewer.evaluate({
      sessionId: call.sessionId,
      predicate: call.predicate,
      toolName: call.toolName,
      target: call.target,
      args: call.args,
      messages: this.deps.getSessionMessages(call.sessionId),
      standingRules: this.deps.getStandingRules(),
      ownerApprovals: this.ownerApprovalGrants,
      webDom: call.webDom,
      externalEmails: call.externalEmails,
      attachments: call.attachments,
      toolOutputs: call.toolOutputs,
      learnedSkills: call.learnedSkills,
      now: nowMs,
    });
    if (trustResult.decision === 'deny') {
      return { allowed: false, decision: 'denied', reason: trustResult.rationale, trustResult };
    }
    if (trustResult.decision === 'ask_owner') {
      const card = trustResult.card
        ? this.registerCard({
            card: trustResult.card,
            predicate: call.predicate,
            toolName: call.toolName,
            canonicalArgsSha256: trustResult.packet.proposedAction.canonicalArgsSha256,
          })
        : undefined;
      this.deps.getActionLedger(call.sessionId).recordMutation({
        mutationId: card?.cardId ?? `pending_${randomUUID().slice(0, 8)}`,
        toolName: call.toolName,
        target: call.target,
        status: 'pending_user_approval',
        summary: trustResult.rationale,
        updatedAt: nowMs,
      });
      return { allowed: false, decision: 'ask_owner', reason: trustResult.rationale, trustResult, card };
    }

    const consumeGrant = () => {
      const g = trustResult.matchedApprovalId
        ? this.ownerApprovalGrants.find((x) => x.approvalId === trustResult.matchedApprovalId)
        : undefined;
      if (g) g.consumed = true;
    };

    if (call.jitExpectedSnapshot && call.jitFetchLatestSnapshot) {
      const jitResult = await verifyJitStateBeforeExecute(
        call.jitExpectedSnapshot,
        call.jitFetchLatestSnapshot,
        { sessionId: call.sessionId, reason: call.predicate, toolName: call.toolName, now: nowMs },
      );
      if (!jitResult.ok) {
        consumeGrant();
        const card = jitResult.card
          ? this.registerCard({
              card: jitResult.card,
              predicate: call.predicate,
              toolName: call.toolName,
              canonicalArgsSha256: argsSha,
            })
          : undefined;
        return {
          allowed: false,
          decision: 'jit_drift_aborted',
          reason: `JIT re-verification aborted: ${jitResult.driftReasons.join(', ')}`,
          jitResult,
          card,
        };
      }
    }

    const begin = this.deps.callerIntentJournal.beginIntent({
      intentUuid: call.intentUuid,
      sessionId: call.sessionId,
      target: call.target,
      actionName: call.toolName,
      args: call.args,
      canonicalArgsSha256: argsSha,
      now: nowMs,
    });
    if (!begin.allowed) {
      const unknownPrompt = toCallerIntentUnknownPromptDto(begin.prompt, nowMs);
      const card = this.registerCard({
        card: buildUnknownReplayDecisionCard(unknownPrompt, nowMs, this.deps.approvalGrantTtlMs),
        intentUuid: begin.record.intentUuid,
      });
      return { allowed: false, decision: 'blocked_unknown_replay', reason: unknownPrompt.summary, unknownPrompt, card };
    }

    consumeGrant();
    return { allowed: true, decision: 'approved', intent: begin.record, trustResult };
  }

  resolveDecisionCard(response: WaitingOnYouDecisionResponseDto): ResolveDecisionCardResult {
    const parsed = WaitingOnYouDecisionResponseDtoSchema.safeParse(response);
    if (!parsed.success) {
      return {
        ok: false,
        status: 'invalid',
        cardId: response?.cardId ?? '',
        reason: parsed.error.issues[0]?.message ?? 'Invalid decision response.',
      };
    }
    const meta = this.pendingDecisionCards.get(parsed.data.cardId);
    if (!meta || meta.card.sessionId !== parsed.data.sessionId) {
      return {
        ok: false,
        status: 'not_found',
        cardId: parsed.data.cardId,
        reason: `Decision card "${parsed.data.cardId}" not found.`,
      };
    }
    if (parsed.data.action === 'open_viewport') {
      return { ok: true, status: 'awaiting_owner', cardId: parsed.data.cardId };
    }

    this.pendingDecisionCards.delete(parsed.data.cardId);
    const now = parsed.data.decidedAt;
    if (meta.card.reason === 'budget_checkpoint' && meta.taskId) {
      if (parsed.data.action === 'continue' || parsed.data.action === 'approve') {
        const checkpoint = this.deps.spendBudgetLedger.approveTaskCheckpointContinuation(
          meta.taskId,
          { ownerVerified: true },
          now,
        );
        return { ok: true, status: 'resolved', cardId: parsed.data.cardId, checkpoint };
      }
      return { ok: true, status: 'resolved', cardId: parsed.data.cardId };
    }
    if (meta.card.reason === 'unknown_replay' && meta.intentUuid) {
      const kind = parsed.data.action === 'deny' ? 'aborted' : 'confirmed_not_executed';
      const resolvedIntent = this.deps.callerIntentJournal.resolveUnknownByOwner(meta.intentUuid, {
        kind,
        note: parsed.data.note,
        now,
      });
      return { ok: true, status: 'resolved', cardId: parsed.data.cardId, resolvedIntent };
    }
    if (
      (parsed.data.action === 'approve' || parsed.data.action === 'continue') &&
      meta.predicate &&
      meta.toolName &&
      meta.canonicalArgsSha256
    ) {
      const approvalId = `grant_${randomUUID()}`;
      this.ownerApprovalGrants.push({
        approvalId,
        sessionId: parsed.data.sessionId,
        predicate: meta.predicate,
        toolName: meta.toolName,
        canonicalArgsSha256: meta.canonicalArgsSha256,
        approvedByOwner: true,
        createdAt: now,
        expiresAt: now + this.deps.approvalGrantTtlMs,
      });
      return { ok: true, status: 'resolved', cardId: parsed.data.cardId, approvalGrantId: approvalId };
    }
    return { ok: true, status: 'resolved', cardId: parsed.data.cardId };
  }
}
