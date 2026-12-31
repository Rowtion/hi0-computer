/**
 * Public option, lifecycle, and Hub-facade DTO interfaces for `PersonalAgentKernel`.
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  CallerIntentUnknownPromptDto,
  Hi0MemoryEntryDto,
  Hi0MemoryRecallSummaryDto,
  Hi0MemorySettingsDto,
  Hi0PendingMemoryApprovalDto,
  ManagedProviderId,
  ManagedTurnUsage,
  SpendBudgetStatusDto,
  WaitingOnYouDecisionCardDto,
} from '@hi0/protocol';
import type { CallerIntentRecord } from './ledger/caller-intent-journal.js';
import type {
  RecordSpendResult,
  SpendBudgetLimits,
  SpendChannel,
  TaskCheckpointDecision,
} from './ledger/spend-budget-ledger.js';
import type {
  HistoryFtsLookupFn,
  PreTurnRecallResult,
} from './memory/memory-preturn-recall.js';
import type {
  Hi0FrozenMemorySnapshot,
  Hi0MemoryMessageOrigin,
  Hi0OwnerMessageLookup,
} from './memory/memory-types.js';
import type {
  LearnedSkillRecord,
  SkillCurateResult,
  SkillTrajectoryStep,
} from './skills/learned-skill-curator.js';
import type { BoundedBrowserHelperPoolOptions } from './trust/bounded-browser-helper.js';
import type {
  IndependentTrustReviewer,
  IndependentTrustReviewerOptions,
  JitResourceSnapshot,
  JitVerificationResult,
  TrustEvaluationResult,
  TrustSideEffectPredicate,
  TrustStandingRule,
} from './trust/independent-trust-reviewer.js';
import type {
  CircuitBreakerDiagnostic,
  CircuitBreakerOptions,
  CompletionVerificationResult,
  SilentBusinessFailureCheck,
} from './trust/postcondition-verifier.js';

export interface PersonalAgentKernelOptions {
  db?: DatabaseSync;
  dbPath?: string;
  workspaceDir?: string;
  legacyUserProfilePath?: string | null;
  privateStateRootDir?: string;
  builtinSkillsDir?: string;
  lookupOwnerMessage?: Hi0OwnerMessageLookup;
  historyLookup?: HistoryFtsLookupFn;
  memorySettings?: Partial<Hi0MemorySettingsDto>;
  initialBudgetLimits?: Partial<SpendBudgetLimits>;
  trustReviewer?: IndependentTrustReviewerOptions | IndependentTrustReviewer;
  standingRules?: readonly TrustStandingRule[];
  circuitBreaker?: CircuitBreakerOptions;
  boundedHelperPool?: BoundedBrowserHelperPoolOptions;
  approvalGrantTtlMs?: number;
  recoverInFlightOnInit?: boolean;
  classifyToolPredicate?: (
    toolName: string,
    args: Record<string, unknown>,
    idempotent?: boolean,
  ) => TrustSideEffectPredicate | null;
  onDecisionCard?: (card: WaitingOnYouDecisionCardDto) => void;
  onPostconditionBlocked?: (sessionId: string, result: CompletionVerificationResult) => void;
  now?: () => number;
}

export interface BuildTurnPromptContextInput {
  sessionId: string;
  ownerInput: string;
  ownerMessageId?: string;
  origin?: Hi0MemoryMessageOrigin;
  compactionEpoch?: number;
  historyLookup?: HistoryFtsLookupFn;
  nowMs?: number;
  recordAccess?: boolean;
}

export interface TurnPromptContext {
  frozenMemoryBlock: string;
  frozenSnapshot: Hi0FrozenMemorySnapshot;
  level1SkillCatalog: string;
  systemPromptAppendix: string;
  preTurnRecallOverlay: string;
  actionLedgerXml: string;
  turnContextOverlay: string;
  precheckHints: string[];
  recallSummary: Hi0MemoryRecallSummaryDto;
  recall: PreTurnRecallResult;
}

export interface BeforeSideEffectToolCall {
  sessionId: string;
  taskId?: string;
  turnId?: string;
  intentUuid?: string;
  toolName: string;
  target: string;
  args: Record<string, unknown>;
  predicate: TrustSideEffectPredicate;
  projectedCostUsd?: number;
  channel?: SpendChannel;
  webDom?: unknown;
  externalEmails?: unknown;
  attachments?: unknown;
  toolOutputs?: unknown;
  learnedSkills?: unknown;
  jitExpectedSnapshot?: JitResourceSnapshot;
  jitFetchLatestSnapshot?: (signal: AbortSignal) => Promise<JitResourceSnapshot>;
  nowMs?: number;
}

export type BeforeSideEffectToolDecision =
  | {
      allowed: true;
      decision: 'approved';
      intent: CallerIntentRecord;
      trustResult: TrustEvaluationResult;
    }
  | {
      allowed: false;
      decision:
        | 'circuit_breaker_tripped'
        | 'blocked_unknown_replay'
        | 'budget_blocked'
        | 'budget_checkpoint_pause'
        | 'ask_owner'
        | 'denied'
        | 'jit_drift_aborted';
      reason: string;
      card?: WaitingOnYouDecisionCardDto;
      unknownPrompt?: CallerIntentUnknownPromptDto;
      diagnostic?: CircuitBreakerDiagnostic;
      checkpoint?: TaskCheckpointDecision;
      budgetStatus?: SpendBudgetStatusDto;
      trustResult?: TrustEvaluationResult;
      jitResult?: JitVerificationResult;
    };

export interface AfterToolExecutionInput {
  sessionId: string;
  turnId?: string;
  taskId?: string;
  toolName: string;
  target?: string;
  kind: 'read' | 'write';
  intentUuid?: string;
  intentOutcome?: 'returned' | 'unknown' | 'not_executed';
  ok?: boolean;
  isError?: boolean;
  interrupted?: boolean;
  httpStatus?: number;
  payload?: unknown;
  error?: string;
  summary?: string;
  readAfterWriteVerified?: boolean;
  costUsd?: number;
  providerId?: ManagedProviderId | string;
  modelId?: string;
  usage?: ManagedTurnUsage | null;
  nowMs?: number;
}

export interface AfterToolExecutionOutcome {
  intent: CallerIntentRecord | null;
  silentFailure: SilentBusinessFailureCheck;
  circuitBreaker: CircuitBreakerDiagnostic | null;
  spendResult: RecordSpendResult | null;
}

export interface AfterTurnSummaryInput {
  sessionId: string;
  turnId?: string;
  taskId?: string;
  succeeded: boolean;
  skillName?: string;
  skillDescription?: string;
  overlayFor?: string | null;
  isMessagingTopic?: boolean;
  draftBody?: string;
  knownNames?: readonly string[];
  toolSteps?: readonly SkillTrajectoryStep[];
  usedLearnedSkills?: readonly string[];
  providerId?: ManagedProviderId | string;
  modelId?: string;
  usage?: ManagedTurnUsage | null;
  costUsd?: number;
  channel?: SpendChannel;
  nowMs?: number;
}

export interface AfterTurnOutcome {
  curated: SkillCurateResult | null;
  updatedSkills: LearnedSkillRecord[];
  staledSkills: LearnedSkillRecord[];
  spendResult: RecordSpendResult | null;
}

export interface PersonalMemoryOverviewDto {
  entries: Hi0MemoryEntryDto[];
  pendingApprovals: Hi0PendingMemoryApprovalDto[];
  settings: Hi0MemorySettingsDto;
  version: number;
  activeBytes: number;
  maxTotalBytes: number;
  frozenSnapshot: Hi0FrozenMemorySnapshot;
}

export interface ResolvePendingMemoryResult {
  ok: boolean;
  action: 'approve' | 'reject';
  entry?: Hi0MemoryEntryDto;
  reason?: string;
}

export interface ResolveDecisionCardResult {
  ok: boolean;
  status: 'resolved' | 'awaiting_owner' | 'not_found' | 'invalid';
  cardId: string;
  approvalGrantId?: string;
  resolvedIntent?: CallerIntentRecord;
  checkpoint?: TaskCheckpointDecision;
  reason?: string;
}
