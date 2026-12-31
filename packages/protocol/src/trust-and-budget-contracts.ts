/**
 * Single-direction cross-layer contracts for Hi0's out-of-band independent trust reviewer,
 * Waiting-on-You decision cards, two-phase CallerIntent replay protection, and 3-tier USD
 * spend budget ledger.
 */

import { z } from 'zod';

export const TRUST_ASK_REASONS = [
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
  'budget_checkpoint',
  'unknown_replay',
] as const;

export type TrustAskReason = (typeof TRUST_ASK_REASONS)[number];
export const TrustAskReasonSchema = z.enum(TRUST_ASK_REASONS);

export const WAITING_ON_YOU_ACTION_KINDS = [
  'approve',
  'deny',
  'open_viewport',
  'continue',
] as const;

export type WaitingOnYouActionKind = (typeof WAITING_ON_YOU_ACTION_KINDS)[number];
export const WaitingOnYouActionKindSchema = z.enum(WAITING_ON_YOU_ACTION_KINDS);

export const CALLER_INTENT_OUTCOMES = [
  'in_flight',
  'returned',
  'unknown',
  'not_executed',
] as const;

export type CallerIntentOutcome = (typeof CALLER_INTENT_OUTCOMES)[number];
export const CallerIntentOutcomeSchema = z.enum(CALLER_INTENT_OUTCOMES);

export const DEFAULT_MONTHLY_SPEND_LIMIT_USD = 200;
export const DEFAULT_TASK_CHECKPOINT_USD = 5;
export const DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD = 5;

const TRUST_ASK_REASON_SET: ReadonlySet<string> = new Set(TRUST_ASK_REASONS);
const CALLER_INTENT_OUTCOME_SET: ReadonlySet<string> = new Set(CALLER_INTENT_OUTCOMES);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function isTrustAskReason(raw: unknown): raw is TrustAskReason {
  return typeof raw === 'string' && TRUST_ASK_REASON_SET.has(raw);
}

export function isCallerIntentOutcome(raw: unknown): raw is CallerIntentOutcome {
  return typeof raw === 'string' && CALLER_INTENT_OUTCOME_SET.has(raw);
}

/**
 * Fail-closed replay guard: both `in_flight` and `unknown` outcomes must block
 * automatic re-execution until explicit owner verification resolves the intent.
 */
export function isCallerIntentReplayBlocked(outcome: CallerIntentOutcome): boolean {
  return outcome === 'in_flight' || outcome === 'unknown';
}

export interface WaitingOnYouDecisionCardDto {
  cardId: string;
  sessionId: string;
  reason: TrustAskReason;
  title: string;
  summary: string;
  actionPreview: string;
  actions: WaitingOnYouActionKind[];
  createdAt: number;
  expiresAt?: number | null;
  budgetUsdSpent?: number | null;
}

export const WaitingOnYouDecisionCardDtoSchema: z.ZodType<WaitingOnYouDecisionCardDto> = z
  .object({
    cardId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    reason: TrustAskReasonSchema,
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(1_000),
    actionPreview: z.string().min(1).max(2_000),
    actions: z.array(WaitingOnYouActionKindSchema).min(1).max(WAITING_ON_YOU_ACTION_KINDS.length),
    createdAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().nonnegative().nullable().optional(),
    budgetUsdSpent: z.number().finite().nonnegative().nullable().optional(),
  })
  .refine(
    (card) =>
      card.expiresAt === undefined ||
      card.expiresAt === null ||
      card.expiresAt > card.createdAt,
    { message: 'expiresAt must be greater than createdAt when present' },
  );

export interface WaitingOnYouDecisionResponseDto {
  cardId: string;
  sessionId: string;
  action: WaitingOnYouActionKind;
  decidedAt: number;
  note?: string;
}

export const WaitingOnYouDecisionResponseDtoSchema: z.ZodType<WaitingOnYouDecisionResponseDto> =
  z.object({
    cardId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    action: WaitingOnYouActionKindSchema,
    decidedAt: z.number().finite().nonnegative(),
    note: z.string().max(500).optional(),
  });

export interface CallerIntentUnknownPromptDto {
  intentUuid: string;
  sessionId: string;
  target: string;
  actionName: string;
  canonicalArgsSha256: string;
  outcome: 'in_flight' | 'unknown';
  summary: string;
  createdAt: number;
  detectedAt: number;
}

export const CallerIntentUnknownPromptDtoSchema: z.ZodType<CallerIntentUnknownPromptDto> = z.object({
  intentUuid: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128),
  target: z.string().min(1).max(256),
  actionName: z.string().min(1).max(128),
  canonicalArgsSha256: z.string().regex(SHA256_HEX_RE),
  outcome: z.enum(['in_flight', 'unknown']),
  summary: z.string().min(1).max(1_000),
  createdAt: z.number().finite().nonnegative(),
  detectedAt: z.number().finite().nonnegative(),
});

export interface SpendBudgetStatusDto {
  monthlyLimitUsd: number;
  monthlySpentUsd: number;
  taskCheckpointUsd: number;
  proactiveMonthlyLimitUsd: number;
  proactiveSpentUsd: number;
  proactiveReservedUsd: number;
  updatedAt?: number;
}

export const DEFAULT_SPEND_BUDGET_STATUS: Readonly<SpendBudgetStatusDto> = Object.freeze({
  monthlyLimitUsd: DEFAULT_MONTHLY_SPEND_LIMIT_USD,
  monthlySpentUsd: 0,
  taskCheckpointUsd: DEFAULT_TASK_CHECKPOINT_USD,
  proactiveMonthlyLimitUsd: DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD,
  proactiveSpentUsd: 0,
  proactiveReservedUsd: 0,
});

export const SpendBudgetStatusDtoSchema: z.ZodType<SpendBudgetStatusDto> = z.object({
  monthlyLimitUsd: z.number().finite().nonnegative(),
  monthlySpentUsd: z.number().finite().nonnegative(),
  taskCheckpointUsd: z.number().finite().nonnegative(),
  proactiveMonthlyLimitUsd: z.number().finite().nonnegative(),
  proactiveSpentUsd: z.number().finite().nonnegative(),
  proactiveReservedUsd: z.number().finite().nonnegative(),
  updatedAt: z.number().finite().nonnegative().optional(),
});

function roundUsd(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function sanitizeUsd(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return fallback;
  }
  return roundUsd(raw);
}

export function normalizeSpendBudgetStatus(
  raw?: Partial<SpendBudgetStatusDto> | null,
): SpendBudgetStatusDto {
  const input = raw && typeof raw === 'object' ? raw : {};
  const normalized: SpendBudgetStatusDto = {
    monthlyLimitUsd: sanitizeUsd(input.monthlyLimitUsd, DEFAULT_MONTHLY_SPEND_LIMIT_USD),
    monthlySpentUsd: sanitizeUsd(input.monthlySpentUsd, 0),
    taskCheckpointUsd: sanitizeUsd(input.taskCheckpointUsd, DEFAULT_TASK_CHECKPOINT_USD),
    proactiveMonthlyLimitUsd: sanitizeUsd(
      input.proactiveMonthlyLimitUsd,
      DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD,
    ),
    proactiveSpentUsd: sanitizeUsd(input.proactiveSpentUsd, 0),
    proactiveReservedUsd: sanitizeUsd(input.proactiveReservedUsd, 0),
  };
  if (typeof input.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt >= 0) {
    normalized.updatedAt = input.updatedAt;
  }
  return normalized;
}

export function getRemainingMonthlyBudgetUsd(status: SpendBudgetStatusDto): number {
  return Math.max(0, roundUsd(status.monthlyLimitUsd - status.monthlySpentUsd));
}

export function getRemainingProactiveBudgetUsd(status: SpendBudgetStatusDto): number {
  return Math.max(
    0,
    roundUsd(status.proactiveMonthlyLimitUsd - status.proactiveSpentUsd - status.proactiveReservedUsd),
  );
}

/**
 * Monotonic safety invariant: agent-initiated budget adjustments may only tighten
 * (keep equal or reduce) limits; raising any limit requires explicit owner action.
 */
export function canTightenSpendBudgetMonotonically(
  current: SpendBudgetStatusDto,
  proposed: Partial<
    Pick<SpendBudgetStatusDto, 'monthlyLimitUsd' | 'taskCheckpointUsd' | 'proactiveMonthlyLimitUsd'>
  >,
): boolean {
  const pairs: Array<[number | undefined, number]> = [
    [proposed.monthlyLimitUsd, current.monthlyLimitUsd],
    [proposed.taskCheckpointUsd, current.taskCheckpointUsd],
    [proposed.proactiveMonthlyLimitUsd, current.proactiveMonthlyLimitUsd],
  ];
  return pairs.every(
    ([nextVal, currVal]) =>
      nextVal === undefined || (Number.isFinite(nextVal) && nextVal >= 0 && nextVal <= currVal),
  );
}
