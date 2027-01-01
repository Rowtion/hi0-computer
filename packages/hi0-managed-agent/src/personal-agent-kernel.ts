/**
 * PersonalAgentKernel — cohesive runtime facade & turn-lifecycle orchestrator uniting
 * Hi0's P0 safety/reliability primitives and P1 personal memory & SOP skills.
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FxAgentHostTool } from 'libfx/node';
import {
  DEFAULT_HI0_MEMORY_SETTINGS, normalizeHi0MemorySettings,
  type CallerIntentUnknownPromptDto, type Hi0MemoryArea, type Hi0MemorySettingsDto,
  type ManagedProviderId, type ManagedTurnUsage, type SpendBudgetStatusDto,
  type WaitingOnYouDecisionCardDto, type WaitingOnYouDecisionResponseDto,
} from '@hi0/protocol';
import { ActionLedger } from './ledger/action-ledger.js';
import { CallerIntentJournal, type CallerIntentRecord, type OwnerUnknownResolution } from './ledger/caller-intent-journal.js';
import {
  SpendBudgetLedger, type BudgetUpdateResult, type ProactiveReleaseResult,
  type ProactiveReservationResult, type ProactiveSettlementResult,
  type SpendBudgetLimits, type SpendBudgetStatus, type SpendChannel,
} from './ledger/spend-budget-ledger.js';
import { formatPreTurnRecallOverlay, runPreTurnRecall, type HistoryFtsLookupFn } from './memory/memory-preturn-recall.js';
import type { ProvenanceGateOptions } from './memory/memory-provenance-gate.js';
import { Hi0MemoryStore, type MemoryRollbackResult, type MemoryWriteResult } from './memory/memory-store.js';
import type {
  Hi0MemoryMessageOrigin, Hi0MemoryMigrationResult, Hi0MemoryWriteRequest,
  Hi0OwnerMessageLookup, Hi0OwnerSourceMessage,
} from './memory/memory-types.js';
import { PersonalAgentDecisionGate } from './personal-agent-decision-gate.js';
import {
  callerIntentRecordToUnknownPromptDto, classifyToolSideEffectPredicate, recordKernelSpend,
  summarizeToolStep, toHi0MemoryEntryDto, toHi0PendingMemoryApprovalDto,
  toMemoryRecallSummaryDto, toSpendBudgetStatusDto, wrapKernelHostTool,
} from './personal-agent-kernel-helpers.js';
import type {
  AfterToolExecutionInput, AfterToolExecutionOutcome, AfterTurnOutcome, AfterTurnSummaryInput,
  BeforeSideEffectToolCall, BeforeSideEffectToolDecision, BuildTurnPromptContextInput,
  PersonalAgentKernelOptions, PersonalMemoryOverviewDto, ResolveDecisionCardResult,
  ResolvePendingMemoryResult, TurnPromptContext,
} from './personal-agent-kernel-types.js';
import { LearnedSkillCurator, MIN_TOOL_STEPS_FOR_LEARNING, type LearnedSkillRecord, type SkillCurateResult, type SkillTrajectoryStep } from './skills/learned-skill-curator.js';
import { SkillCatalog, type ReadPersonalSkillResult } from './skills/skill-catalog.js';
import { openManagedSqliteDb } from './sqlite-world.js';
import {
  BoundedBrowserHelperPool, type BoundedHelperRunRequest,
  type BoundedHelperRunResult, type BoundedHelperStatusSnapshot,
} from './trust/bounded-browser-helper.js';
import {
  IndependentTrustReviewer, type TrustContextMessage, type TrustContextOrigin,
  type TrustSideEffectPredicate, type TrustStandingRule,
} from './trust/independent-trust-reviewer.js';
import {
  ToolCircuitBreaker, detectSilentBusinessFailure, verifyCompletionClaim,
  type CircuitBreakerOptions, type CompletionTurnEvidence,
  type CompletionVerificationResult, type TurnToolTraceEvidence,
} from './trust/postcondition-verifier.js';
import { resolveUserProfileFilePath } from './user-memory.js';

export type {
  AfterToolExecutionInput, AfterToolExecutionOutcome, AfterTurnOutcome, AfterTurnSummaryInput,
  BeforeSideEffectToolCall, BeforeSideEffectToolDecision, BuildTurnPromptContextInput,
  PersonalAgentKernelOptions, PersonalMemoryOverviewDto, ResolveDecisionCardResult,
  ResolvePendingMemoryResult, TurnPromptContext,
};

const DEFAULT_APPROVAL_GRANT_TTL_MS = 30 * 60 * 1_000;
const MAX_SESSION_TRUST_MESSAGES = 200;

interface TurnEvidenceBuffer {
  toolTraces: TurnToolTraceEvidence[];
  callerIntents: CallerIntentRecord[];
  toolSteps: SkillTrajectoryStep[];
  usedLearnedSkills: Set<string>;
}

export class PersonalAgentKernel {
  readonly memoryStore: Hi0MemoryStore;
  readonly skillCurator: LearnedSkillCurator;
  readonly skillCatalog: SkillCatalog;
  readonly callerIntentJournal: CallerIntentJournal;
  readonly spendBudgetLedger: SpendBudgetLedger;
  readonly trustReviewer: IndependentTrustReviewer;
  readonly boundedHelperPool: BoundedBrowserHelperPool;

  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly nowFn: () => number;
  private readonly externalLookupOwnerMessage?: Hi0OwnerMessageLookup;
  private readonly historyLookup?: HistoryFtsLookupFn;
  private readonly circuitBreakerOpts?: CircuitBreakerOptions;
  private readonly classifyToolPredicateFn: (
    toolName: string,
    args: Record<string, unknown>,
    idempotent?: boolean,
  ) => TrustSideEffectPredicate | null;
  private readonly onPostconditionBlocked?: (
    sessionId: string,
    result: CompletionVerificationResult,
  ) => void;
  private readonly decisionGate: PersonalAgentDecisionGate;

  private memorySettings: Hi0MemorySettingsDto;
  private readonly legacyMigrationResult: Hi0MemoryMigrationResult | null;
  private readonly recoveredOrphanedIntents: CallerIntentRecord[];
  private readonly standingRules: TrustStandingRule[] = [];
  private readonly ownerMessagesById = new Map<string, Hi0OwnerSourceMessage>();
  private readonly sessionMessages = new Map<string, TrustContextMessage[]>();
  private readonly actionLedgers = new Map<string, ActionLedger>();
  private readonly circuitBreakers = new Map<string, ToolCircuitBreaker>();
  private readonly turnBuffers = new Map<string, TurnEvidenceBuffer>();
  private readonly sessionActiveSkills = new Map<string, Set<string>>();

  constructor(options: PersonalAgentKernelOptions = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.externalLookupOwnerMessage = options.lookupOwnerMessage;
    this.historyLookup = options.historyLookup;
    this.circuitBreakerOpts = options.circuitBreaker;
    this.classifyToolPredicateFn = options.classifyToolPredicate ?? classifyToolSideEffectPredicate;
    this.onPostconditionBlocked = options.onPostconditionBlocked;
    this.memorySettings = normalizeHi0MemorySettings({
      ...DEFAULT_HI0_MEMORY_SETTINGS,
      ...options.memorySettings,
    });

    this.db = options.db ?? openManagedSqliteDb(options.dbPath ?? ':memory:');
    this.ownsDb = !options.db;

    this.memoryStore = new Hi0MemoryStore({
      db: this.db,
      privateStateRootDir: options.privateStateRootDir,
      now: this.nowFn,
    });
    this.skillCurator = new LearnedSkillCurator({ db: this.db, now: this.nowFn });
    this.skillCatalog = new SkillCatalog({
      builtinSkillsDir: options.builtinSkillsDir,
      curator: this.skillCurator,
    });
    this.callerIntentJournal = new CallerIntentJournal({ db: this.db });
    this.spendBudgetLedger = new SpendBudgetLedger({
      db: this.db,
      initialLimits: options.initialBudgetLimits,
    });
    this.trustReviewer =
      options.trustReviewer instanceof IndependentTrustReviewer
        ? options.trustReviewer
        : new IndependentTrustReviewer(options.trustReviewer);
    this.boundedHelperPool = new BoundedBrowserHelperPool({
      ...options.boundedHelperPool,
      now: this.nowFn,
    });

    for (const rule of options.standingRules ?? []) this.standingRules.push({ ...rule });

    this.decisionGate = new PersonalAgentDecisionGate({
      callerIntentJournal: this.callerIntentJournal,
      spendBudgetLedger: this.spendBudgetLedger,
      trustReviewer: this.trustReviewer,
      getActionLedger: (sid) => this.getActionLedger(sid),
      getCircuitBreaker: (sid) => this.getCircuitBreaker(sid),
      getSessionMessages: (sid) => this.sessionMessages.get(sid) ?? [],
      getStandingRules: () => this.standingRules,
      approvalGrantTtlMs: Math.max(60_000, options.approvalGrantTtlMs ?? DEFAULT_APPROVAL_GRANT_TTL_MS),
      onDecisionCard: options.onDecisionCard,
      now: this.nowFn,
    });

    const legacyPath =
      options.legacyUserProfilePath !== undefined
        ? options.legacyUserProfilePath
        : options.workspaceDir
          ? resolveUserProfileFilePath(options.workspaceDir)
          : null;
    this.legacyMigrationResult = legacyPath
      ? this.memoryStore.migrateLegacyUserProfile(legacyPath)
      : null;

    this.recoveredOrphanedIntents =
      options.recoverInFlightOnInit === false
        ? []
        : this.callerIntentJournal.recoverInFlightAsUnknown({ now: this.nowFn() });
    for (const orphan of this.recoveredOrphanedIntents) {
      this.getActionLedger(orphan.sessionId).recordMutation({
        mutationId: orphan.intentUuid,
        toolName: orphan.actionName,
        target: orphan.target,
        status: 'unknown_interrupted',
        summary: `Recovered orphaned in_flight intent as unknown on startup (${orphan.intentUuid}).`,
        updatedAt: orphan.updatedAt,
      });
    }
  }

  getLegacyMigrationResult(): Hi0MemoryMigrationResult | null {
    return this.legacyMigrationResult;
  }

  getRecoveredOrphanedIntents(): CallerIntentRecord[] {
    return this.recoveredOrphanedIntents.map((r) => ({ ...r }));
  }

  getActionLedger(sessionId: string): ActionLedger {
    let ledger = this.actionLedgers.get(sessionId);
    if (!ledger) {
      ledger = new ActionLedger();
      this.actionLedgers.set(sessionId, ledger);
    }
    return ledger;
  }

  rotateActionLedgerEpoch(sessionId: string): ActionLedger {
    const next = this.getActionLedger(sessionId).carryForwardToNextEpoch();
    this.actionLedgers.set(sessionId, next);
    return next;
  }

  getCircuitBreaker(sessionId: string): ToolCircuitBreaker {
    let breaker = this.circuitBreakers.get(sessionId);
    if (!breaker) {
      breaker = new ToolCircuitBreaker(this.circuitBreakerOpts);
      this.circuitBreakers.set(sessionId, breaker);
    }
    return breaker;
  }

  resetCircuitBreaker(sessionId: string): void {
    this.getCircuitBreaker(sessionId).reset();
  }

  addStandingRule(rule: TrustStandingRule): void {
    this.standingRules.push({ ...rule });
  }

  recordOwnerMessage(input: {
    messageId: string;
    sessionId: string;
    text: string;
    origin?: Hi0MemoryMessageOrigin;
    timestamp?: number;
  }): void {
    const now = input.timestamp ?? this.nowFn();
    const origin: Hi0MemoryMessageOrigin = input.origin ?? 'owner_direct';
    this.ownerMessagesById.set(input.messageId, {
      messageId: input.messageId,
      role: 'user',
      origin,
      content: input.text,
      sessionId: input.sessionId,
      createdAt: now,
    });
    const trustOrigin: TrustContextOrigin =
      origin === 'owner_direct' ? 'owner_direct' : origin === 'external_email' ? 'external_email' : 'untrusted';
    const list = this.sessionMessages.get(input.sessionId) ?? [];
    list.push({ id: input.messageId, role: 'user', origin: trustOrigin, sessionId: input.sessionId, text: input.text, timestamp: now });
    if (list.length > MAX_SESSION_TRUST_MESSAGES) list.shift();
    this.sessionMessages.set(input.sessionId, list);
    if (origin === 'owner_direct') {
      this.getActionLedger(input.sessionId).recordOwnerUtterance(input.text, now);
    }
  }

  private lookupOwnerMessage: Hi0OwnerMessageLookup = (messageId) =>
    this.ownerMessagesById.get(messageId) ?? this.externalLookupOwnerMessage?.(messageId) ?? null;

  private getTurnBuffer(sessionId: string, turnId?: string): TurnEvidenceBuffer {
    const key = `${sessionId}::${turnId ?? 'default'}`;
    let buf = this.turnBuffers.get(key);
    if (!buf) {
      buf = { toolTraces: [], callerIntents: [], toolSteps: [], usedLearnedSkills: new Set() };
      this.turnBuffers.set(key, buf);
    }
    return buf;
  }

  buildTurnPromptContext(input: BuildTurnPromptContextInput): TurnPromptContext {
    const nowMs = input.nowMs ?? this.nowFn();
    this.recordOwnerMessage({
      messageId: input.ownerMessageId?.trim() || `owner_${randomUUID().slice(0, 12)}`,
      sessionId: input.sessionId,
      text: input.ownerInput,
      origin: input.origin ?? 'owner_direct',
      timestamp: nowMs,
    });

    const ledger = this.getActionLedger(input.sessionId);
    const frozenSnapshot = this.memoryStore.getFrozenHotTierSnapshot({
      compactionEpoch: input.compactionEpoch ?? ledger.getEpoch(),
      nowMs,
    });
    const frozenMemoryBlock = this.memorySettings.frozenSnapshotEnabled ? frozenSnapshot.text : '';
    const level1SkillCatalog = this.skillCatalog.buildLevel1CatalogPrompt();
    const recall = runPreTurnRecall(this.memoryStore, input.ownerInput, {
      historyLookup: input.historyLookup ?? this.historyLookup,
      nowMs,
      recordAccess: input.recordAccess,
    });
    const preTurnRecallOverlay = formatPreTurnRecallOverlay(recall);
    const actionLedgerXml = ledger.serialize();

    return {
      frozenMemoryBlock,
      frozenSnapshot,
      level1SkillCatalog,
      systemPromptAppendix: [frozenMemoryBlock, level1SkillCatalog].filter(Boolean).join('\n\n'),
      preTurnRecallOverlay,
      actionLedgerXml,
      turnContextOverlay: [preTurnRecallOverlay, actionLedgerXml].filter(Boolean).join('\n\n'),
      precheckHints: recall.precheckHints,
      recallSummary: toMemoryRecallSummaryDto(recall),
      recall,
    };
  }

  beforeSideEffectTool(call: BeforeSideEffectToolCall): Promise<BeforeSideEffectToolDecision> {
    return this.decisionGate.beforeSideEffectTool(call);
  }

  afterToolExecution(result: AfterToolExecutionInput): AfterToolExecutionOutcome {
    const nowMs = result.nowMs ?? this.nowFn();
    const target = result.target ?? result.toolName;
    const ledger = this.getActionLedger(result.sessionId);
    const buffer = this.getTurnBuffer(result.sessionId, result.turnId);
    const silentFailure = detectSilentBusinessFailure(result.payload);
    if (result.payload !== undefined) ledger.recordToolObservation(result.payload, nowMs);

    let settledIntent: CallerIntentRecord | null = null;
    if (result.intentUuid) {
      const outcome = result.intentOutcome ?? (result.interrupted ? 'unknown' : 'returned');
      settledIntent =
        outcome === 'unknown'
          ? this.callerIntentJournal.markUnknown(result.intentUuid, result.error ?? 'Interrupted before receipt was confirmed', nowMs)
          : outcome === 'not_executed'
            ? this.callerIntentJournal.markNotExecuted(result.intentUuid, result.error ?? 'Not executed', 'completed', nowMs)
            : this.callerIntentJournal.markReturned(
                result.intentUuid,
                result.payload ?? { ok: result.ok ?? !result.isError, ...(result.error ? { error: result.error } : {}) },
                'completed',
                nowMs,
              );
      buffer.callerIntents.push(settledIntent);
    }

    const httpFailed = result.httpStatus !== undefined && (result.httpStatus < 200 || result.httpStatus >= 300);
    const failed = Boolean(result.isError) || result.ok === false || Boolean(result.error) || Boolean(result.interrupted) || httpFailed || silentFailure.failed;
    const stepSummary = result.summary ?? summarizeToolStep(result.toolName, target, result.payload, result.error ?? silentFailure.reason);

    if (result.intentUuid || result.kind === 'write') {
      ledger.recordMutation({
        mutationId: result.intentUuid ?? `mut_${randomUUID().slice(0, 8)}`,
        toolName: result.toolName,
        target,
        status: settledIntent?.outcome === 'unknown' || result.interrupted ? 'unknown_interrupted' : failed ? 'pending_user_approval' : 'confirmed',
        summary: stepSummary,
        updatedAt: nowMs,
      });
    }

    const breaker = this.getCircuitBreaker(result.sessionId);
    const circuitBreaker = failed
      ? breaker.recordToolFailure(result.toolName, result.error ?? silentFailure.reason ?? (httpFailed ? `http_${result.httpStatus}` : 'tool_error'))
      : (breaker.recordToolSuccess(result.toolName), null);

    buffer.toolTraces.push({
      toolName: result.toolName,
      kind: result.kind,
      httpStatus: result.httpStatus,
      ok: result.ok ?? !failed,
      payload: result.payload,
      error: result.error,
      readAfterWriteVerified: result.readAfterWriteVerified,
    });
    buffer.toolSteps.push({ toolName: result.toolName, summary: stepSummary, succeeded: !failed });

    const spendResult = recordKernelSpend(this.spendBudgetLedger, {
      taskId: result.taskId ?? result.turnId ?? result.sessionId,
      sessionId: result.sessionId,
      providerId: result.providerId,
      modelId: result.modelId,
      usage: result.usage,
      costUsd: result.costUsd,
      nowMs,
    });
    return { intent: settledIntent, silentFailure, circuitBreaker, spendResult };
  }

  beforeFinalizeAssistantReply(
    replyText: string,
    turnEvidence?: CompletionTurnEvidence & { sessionId?: string; turnId?: string },
  ): CompletionVerificationResult {
    const hasExplicit = turnEvidence !== undefined && (turnEvidence.toolTraces !== undefined || turnEvidence.callerIntents !== undefined);
    const buf = !hasExplicit && turnEvidence?.sessionId ? this.turnBuffers.get(`${turnEvidence.sessionId}::${turnEvidence.turnId ?? 'default'}`) : undefined;
    const effective: CompletionTurnEvidence = hasExplicit
      ? { toolTraces: turnEvidence.toolTraces, callerIntents: turnEvidence.callerIntents }
      : buf
        ? { toolTraces: buf.toolTraces, callerIntents: buf.callerIntents }
        : {};
    const verification = verifyCompletionClaim(replyText, effective);
    if (verification.blocked && turnEvidence?.sessionId) {
      this.onPostconditionBlocked?.(turnEvidence.sessionId, verification);
    }
    return verification;
  }

  afterTurnSuccess(summary: AfterTurnSummaryInput): AfterTurnOutcome {
    const nowMs = summary.nowMs ?? this.nowFn();
    const bufferKey = `${summary.sessionId}::${summary.turnId ?? 'default'}`;
    const buffer = this.turnBuffers.get(bufferKey);
    const steps = summary.toolSteps ?? buffer?.toolSteps ?? [];
    const usedSkills = new Set<string>([
      ...(summary.usedLearnedSkills ?? []),
      ...(buffer?.usedLearnedSkills ?? []),
      ...(this.sessionActiveSkills.get(summary.sessionId) ?? []),
    ]);

    const updatedSkills: LearnedSkillRecord[] = [];
    const staledSkills: LearnedSkillRecord[] = [];
    for (const name of usedSkills) {
      const updated = this.skillCurator.recordSkillOutcome(name, summary.succeeded ? 'success' : 'failure', nowMs);
      if (updated) {
        updatedSkills.push(updated);
        if (updated.status === 'stale') staledSkills.push(updated);
      }
    }

    let curated: SkillCurateResult | null = null;
    const succeededSteps = steps.filter((s) => s.succeeded);
    if (summary.succeeded && summary.skillName && succeededSteps.length >= MIN_TOOL_STEPS_FOR_LEARNING) {
      curated = this.skillCurator.curateFromTaskTrace(
        {
          skillName: summary.skillName,
          description: summary.skillDescription ?? `Use when repeating verified workflow ${summary.skillName}.`,
          overlayFor: summary.overlayFor ?? null,
          isMessagingTopic: summary.isMessagingTopic,
          succeeded: true,
          toolSteps: succeededSteps,
          knownNames: summary.knownNames,
        },
        { draftBody: summary.draftBody, nowMs },
      );
    }

    const spendResult = recordKernelSpend(this.spendBudgetLedger, {
      taskId: summary.taskId ?? summary.turnId ?? summary.sessionId,
      sessionId: summary.sessionId,
      channel: summary.channel,
      providerId: summary.providerId,
      modelId: summary.modelId,
      usage: summary.usage,
      costUsd: summary.costUsd,
      nowMs,
    });

    this.turnBuffers.delete(bufferKey);
    this.sessionActiveSkills.delete(summary.sessionId);
    return { curated, updatedSkills, staledSkills, spendResult };
  }

  readPersonalSkill(name: string, referenceFile?: string, sessionId?: string): ReadPersonalSkillResult {
    const res = this.skillCatalog.readPersonalSkill(name, referenceFile);
    if (res.ok && sessionId) {
      let active = this.sessionActiveSkills.get(sessionId);
      if (!active) {
        active = new Set<string>();
        this.sessionActiveSkills.set(sessionId, active);
      }
      if (res.source !== 'builtin') active.add(res.name);
      for (const overlay of res.activeOverlayNames) active.add(overlay);
    }
    return res;
  }

  writeVerifiedMemory(
    req: Hi0MemoryWriteRequest,
    options?: ProvenanceGateOptions & { lookupMessage?: Hi0OwnerMessageLookup; nowMs?: number },
  ): MemoryWriteResult {
    return this.memoryStore.writeMemory(
      { ...req, sensitiveMemoryEnabled: req.sensitiveMemoryEnabled ?? this.memorySettings.sensitiveMemoryEnabled },
      options?.lookupMessage ?? this.lookupOwnerMessage,
      options,
    );
  }

  rollbackMemoryEntry(entryId: string, nowMs?: number): MemoryRollbackResult {
    return this.memoryStore.rollbackEntry(entryId, nowMs);
  }

  getBudgetStatus(nowMs?: number): SpendBudgetStatusDto {
    return toSpendBudgetStatusDto(this.spendBudgetLedger.getStatus(nowMs ?? this.nowFn()));
  }

  getDetailedBudgetStatus(nowMs?: number): SpendBudgetStatus {
    return this.spendBudgetLedger.getStatus(nowMs ?? this.nowFn());
  }

  tightenBudgetByAgent(proposed: Partial<SpendBudgetLimits>, nowMs?: number): BudgetUpdateResult {
    return this.spendBudgetLedger.tightenBudgetByAgent(proposed, nowMs ?? this.nowFn());
  }

  updateBudgetByOwner(
    proposed: Partial<SpendBudgetLimits>,
    auth: { ownerVerified: boolean },
    nowMs?: number,
  ): BudgetUpdateResult {
    return this.spendBudgetLedger.updateBudgetByOwner(proposed, auth, nowMs ?? this.nowFn());
  }

  reserveProactiveBudget(taskId: string, maxUsd: number, nowMs?: number): ProactiveReservationResult {
    return this.spendBudgetLedger.reserveProactiveBudget(taskId, maxUsd, nowMs);
  }

  settleProactiveBudget(taskId: string, actualUsd: number, nowMs?: number): ProactiveSettlementResult {
    return this.spendBudgetLedger.settleProactiveBudget(taskId, actualUsd, nowMs);
  }

  releaseProactiveReservation(taskId: string, nowMs?: number): ProactiveReleaseResult {
    return this.spendBudgetLedger.releaseProactiveReservation(taskId, nowMs);
  }

  getMemoryOverview(options?: { area?: Hi0MemoryArea; nowMs?: number }): PersonalMemoryOverviewDto {
    const nowMs = options?.nowMs ?? this.nowFn();
    return {
      entries: this.memoryStore.listActiveEntries({ area: options?.area, includeExpired: false, nowMs }).map(toHi0MemoryEntryDto),
      pendingApprovals: this.memoryStore.listPendingWrites('pending_approval').map(toHi0PendingMemoryApprovalDto),
      settings: { ...this.memorySettings },
      version: this.memoryStore.getVersion(),
      activeBytes: this.memoryStore.getActiveSerializedBytes(nowMs),
      maxTotalBytes: this.memorySettings.maxTotalBytes,
      frozenSnapshot: this.memoryStore.getFrozenHotTierSnapshot({ nowMs }),
    };
  }

  updateMemorySettings(patch: Partial<Hi0MemorySettingsDto>): Hi0MemorySettingsDto {
    this.memorySettings = normalizeHi0MemorySettings({ ...this.memorySettings, ...patch });
    return { ...this.memorySettings };
  }

  resolvePendingMemory(
    approvalId: string,
    action: 'approve' | 'reject',
    nowMs: number = this.nowFn(),
  ): ResolvePendingMemoryResult {
    if (action === 'approve') {
      const res = this.memoryStore.approvePendingWrite(approvalId, nowMs);
      if (!res.ok || res.status !== 'committed') {
        return { ok: false, action, reason: res.ok ? 'Pending write was not committed.' : res.reason };
      }
      return { ok: true, action, entry: toHi0MemoryEntryDto(res.entry) };
    }
    return this.memoryStore.rejectPendingWrite(approvalId, nowMs)
      ? { ok: true, action }
      : { ok: false, action, reason: `Pending memory "${approvalId}" not found.` };
  }

  resolveDecisionCard(response: WaitingOnYouDecisionResponseDto): ResolveDecisionCardResult {
    return this.decisionGate.resolveDecisionCard(response);
  }

  getPendingDecisionCards(sessionId?: string): WaitingOnYouDecisionCardDto[] {
    return this.decisionGate.getPendingCards(sessionId);
  }

  getUnknownIntents(sessionId: string, nowMs: number = this.nowFn()): CallerIntentUnknownPromptDto[] {
    const unknowns = this.callerIntentJournal.listIntentsBySession(sessionId, { outcome: 'unknown' });
    const inFlight = this.callerIntentJournal.listIntentsBySession(sessionId, { outcome: 'in_flight' });
    return [...unknowns, ...inFlight].map((rec) => callerIntentRecordToUnknownPromptDto(rec, nowMs));
  }

  resolveUnknownIntent(intentUuid: string, resolution: OwnerUnknownResolution): CallerIntentRecord {
    return this.callerIntentJournal.resolveUnknownByOwner(intentUuid, resolution);
  }

  runBoundedHelpers(requests: readonly BoundedHelperRunRequest[]): Promise<BoundedHelperRunResult[]> {
    return this.boundedHelperPool.runBatch(requests);
  }

  getBoundedHelperSnapshots(): BoundedHelperStatusSnapshot[] {
    return this.boundedHelperPool.getSnapshots();
  }

  augmentSystemInstructions(baseInstructions: string, sessionId: string, compactionEpoch?: number): string {
    const epoch = compactionEpoch ?? this.getActionLedger(sessionId).getEpoch();
    const frozen = this.memorySettings.frozenSnapshotEnabled
      ? this.memoryStore.getFrozenHotTierSnapshot({ compactionEpoch: epoch }).text
      : '';
    return [baseInstructions.trim(), frozen, this.skillCatalog.buildLevel1CatalogPrompt()].filter(Boolean).join('\n\n');
  }

  wrapHostTool(
    tool: FxAgentHostTool,
    hooks: { getActiveTurnId: (sessionId: string) => string | null },
  ): FxAgentHostTool {
    return wrapKernelHostTool(tool, {
      getActiveTurnId: hooks.getActiveTurnId,
      classifyToolPredicate: this.classifyToolPredicateFn,
      canExecuteTool: (sid, name) => this.getCircuitBreaker(sid).canExecute(name),
      beforeSideEffectTool: (call) => this.beforeSideEffectTool(call),
      afterToolExecution: (res) => this.afterToolExecution(res),
    });
  }

  finalizeDriverTurn(input: {
    sessionId: string;
    turnId: string;
    replyText: string;
    succeeded: boolean;
    providerId: ManagedProviderId;
    modelId: string;
    usage?: ManagedTurnUsage;
    channel?: SpendChannel;
  }): { text: string; verification: CompletionVerificationResult } {
    const verification = this.beforeFinalizeAssistantReply(input.replyText, {
      sessionId: input.sessionId,
      turnId: input.turnId,
    });
    const text =
      verification.blocked && verification.correctiveFeedback
        ? `${input.replyText.trim()}\n\n${verification.correctiveFeedback}`.trim()
        : input.replyText;
    this.afterTurnSuccess({
      sessionId: input.sessionId,
      turnId: input.turnId,
      taskId: input.turnId,
      succeeded: input.succeeded && !verification.blocked,
      providerId: input.providerId,
      modelId: input.modelId,
      usage: input.usage,
      channel: input.channel,
    });
    return { text, verification };
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
