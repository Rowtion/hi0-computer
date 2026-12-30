/**
 * Tier-1 Execution Acceleration Stack:
 * - Multi-step compact action batching (`executeActionBatch`) with pre-step control assertions
 *   and fail-fast abort on unexpected UI mutation (e.g. surprise dialog, URL jump, vanished target).
 * - Per-session real `elapsed_ms` action clock (`ElapsedActionClock`) injected into every
 *   action/observation frame so the agent perceives real wall-clock pacing across multi-step loops.
 */

import { performance } from 'node:perf_hooks';

export interface ActionBatchUiProbeState {
  url?: string;
  title?: string;
  activeDialog?: string | null;
  frameDigest?: string | null;
  visibleRefs?: ReadonlySet<string>;
}

export interface ActionBatchPreStepAssertion {
  urlIncludes?: string;
  titleIncludes?: string;
  requireNoActiveDialog?: boolean;
  requireRefPresent?: string;
  requireFrameDigest?: string;
}

export interface ActionBatchStep {
  id?: string;
  action: string;
  params: Record<string, unknown>;
  assertBefore?: ActionBatchPreStepAssertion;
  /** Optional post-step settle pause in ms (capped at 2_000ms). */
  settleMs?: number;
}

interface ActionBatchStepOutcome {
  index: number;
  id: string;
  action: string;
  ok: boolean;
  aborted?: boolean;
  assertionFailure?: string;
  elapsed_ms: number;
  stepDurationMs: number;
  result?: Record<string, unknown>;
  error?: string;
}

export interface ActionBatchResult {
  ok: boolean;
  aborted: boolean;
  abortedAtIndex?: number;
  abortReason?: string;
  completedSteps: number;
  totalSteps: number;
  totalElapsedMs: number;
  elapsed_ms: number;
  steps: ActionBatchStepOutcome[];
}

/**
 * Tracks real wall-clock `elapsed_ms` since the previous action per session.
 */
export class ElapsedActionClock {
  private readonly lastActionAtBySession = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  /** Marks an action/observation boundary and returns `elapsed_ms` since the previous mark (0 on first). */
  mark(sessionId: string): number {
    const t = this.now();
    const prev = this.lastActionAtBySession.get(sessionId);
    this.lastActionAtBySession.set(sessionId, t);
    if (prev === undefined) return 0;
    return Math.max(0, Math.round(t - prev));
  }

  peekElapsedMs(sessionId: string): number {
    const prev = this.lastActionAtBySession.get(sessionId);
    if (prev === undefined) return 0;
    return Math.max(0, Math.round(this.now() - prev));
  }

  clear(sessionId: string): void {
    this.lastActionAtBySession.delete(sessionId);
  }
}

function evaluatePreStepAssertion(
  assertion: ActionBatchPreStepAssertion,
  state: ActionBatchUiProbeState,
): string | null {
  if (assertion.requireNoActiveDialog && state.activeDialog && state.activeDialog.trim()) {
    return `unexpected_active_dialog:${state.activeDialog.trim().slice(0, 64)}`;
  }
  if (assertion.urlIncludes) {
    const curUrl = state.url ?? '';
    if (!curUrl.includes(assertion.urlIncludes)) {
      return `url_mismatch:expected_substring=${assertion.urlIncludes}`;
    }
  }
  if (assertion.titleIncludes) {
    const curTitle = state.title ?? '';
    if (!curTitle.includes(assertion.titleIncludes)) {
      return `title_mismatch:expected_substring=${assertion.titleIncludes}`;
    }
  }
  if (assertion.requireRefPresent) {
    if (!state.visibleRefs || !state.visibleRefs.has(assertion.requireRefPresent)) {
      return `missing_ref:${assertion.requireRefPresent}`;
    }
  }
  if (assertion.requireFrameDigest && state.frameDigest !== assertion.requireFrameDigest) {
    return `frame_digest_mutated:expected=${assertion.requireFrameDigest}`;
  }
  return null;
}

export async function executeActionBatch(params: {
  sessionId: string;
  steps: readonly ActionBatchStep[];
  executeStep: (step: ActionBatchStep, index: number) => Promise<Record<string, unknown>>;
  probeUiState?: (
    assertion: ActionBatchPreStepAssertion,
  ) => Promise<ActionBatchUiProbeState> | ActionBatchUiProbeState;
  clock?: ElapsedActionClock;
  maxSteps?: number;
  stopOnError?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ActionBatchResult> {
  const now = params.now ?? (() => performance.now());
  const clock = params.clock ?? new ElapsedActionClock(now);
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxSteps = Math.max(1, Math.min(20, params.maxSteps ?? 12));
  const stopOnError = params.stopOnError !== false;
  const boundedSteps = params.steps.slice(0, maxSteps);
  const batchStart = now();
  const outcomes: ActionBatchStepOutcome[] = [];

  for (let i = 0; i < boundedSteps.length; i += 1) {
    const step = boundedSteps[i]!;
    const stepId = step.id ?? `step_${i + 1}`;
    const elapsedSincePrev = clock.mark(params.sessionId);

    if (step.assertBefore && params.probeUiState) {
      const uiState = await params.probeUiState(step.assertBefore);
      const failure = evaluatePreStepAssertion(step.assertBefore, uiState);
      if (failure) {
        outcomes.push({
          index: i,
          id: stepId,
          action: step.action,
          ok: false,
          aborted: true,
          assertionFailure: failure,
          elapsed_ms: elapsedSincePrev,
          stepDurationMs: 0,
          error: `pre_step_assertion_failed:${failure}`,
        });
        return {
          ok: false,
          aborted: true,
          abortedAtIndex: i,
          abortReason: failure,
          completedSteps: i,
          totalSteps: boundedSteps.length,
          totalElapsedMs: Math.max(0, Math.round(now() - batchStart)),
          elapsed_ms: elapsedSincePrev,
          steps: outcomes,
        };
      }
    }

    const stepStart = now();
    try {
      const res = await params.executeStep(step, i);
      const stepDurationMs = Math.max(0, Math.round(now() - stepStart));
      const ok = res.ok !== false;
      outcomes.push({
        index: i,
        id: stepId,
        action: step.action,
        ok,
        elapsed_ms: elapsedSincePrev,
        stepDurationMs,
        result: { ...res, elapsed_ms: elapsedSincePrev },
        ...(!ok && typeof res.error === 'string' ? { error: res.error } : {}),
      });
      if (!ok && stopOnError) {
        return {
          ok: false,
          aborted: true,
          abortedAtIndex: i,
          abortReason: typeof res.error === 'string' ? res.error : 'step_failed',
          completedSteps: outcomes.filter((o) => o.ok).length,
          totalSteps: boundedSteps.length,
          totalElapsedMs: Math.max(0, Math.round(now() - batchStart)),
          elapsed_ms: elapsedSincePrev,
          steps: outcomes,
        };
      }
      if (typeof step.settleMs === 'number' && step.settleMs > 0) {
        await sleep(Math.min(2_000, Math.floor(step.settleMs)));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      outcomes.push({
        index: i,
        id: stepId,
        action: step.action,
        ok: false,
        aborted: stopOnError,
        elapsed_ms: elapsedSincePrev,
        stepDurationMs: Math.max(0, Math.round(now() - stepStart)),
        error: msg,
      });
      if (stopOnError) {
        return {
          ok: false,
          aborted: true,
          abortedAtIndex: i,
          abortReason: msg,
          completedSteps: outcomes.filter((o) => o.ok).length,
          totalSteps: boundedSteps.length,
          totalElapsedMs: Math.max(0, Math.round(now() - batchStart)),
          elapsed_ms: elapsedSincePrev,
          steps: outcomes,
        };
      }
    }
  }

  const totalElapsedMs = Math.max(0, Math.round(now() - batchStart));
  const finalElapsed = outcomes.length > 0 ? outcomes[outcomes.length - 1]!.elapsed_ms : 0;
  const completedSteps = outcomes.filter((o) => o.ok).length;
  return {
    ok: completedSteps === outcomes.length,
    aborted: false,
    completedSteps,
    totalSteps: boundedSteps.length,
    totalElapsedMs,
    elapsed_ms: finalElapsed,
    steps: outcomes,
  };
}
