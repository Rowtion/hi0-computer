import type { ManagedSessionStatus } from '@hi0/protocol';
import type { ManagedAgentHost } from '../managed-agent-host.js';
import { redactSecretText } from '../redaction.js';

type LiveWorkerAction = 'spawn' | 'steer' | 'cancel';
type LiveWorkerMode = 'auto' | 'prompt' | 'steer';
type LiveWorkerEntryStatus = 'running' | 'queued' | 'waiting_question' | 'waiting_human';

export interface LiveWorkerEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly desktopSlot: number | null;
  status: LiveWorkerEntryStatus;
  queuedTaskId?: string;
  readonly spawnedAt: number;
  updatedAt: number;
}

interface LiveWorkerDispatchInput {
  instruction: string;
  action?: LiveWorkerAction;
  targetWorkerId?: string;
  mode?: LiveWorkerMode;
  deterministicBootstrap?: boolean;
  preserveActiveSidecar?: boolean;
}

interface LiveWorkerDispatchResult extends Record<string, unknown> {
  ok: boolean;
  accepted: boolean;
  sessionId: string;
  action: 'dispatched' | 'steered' | 'cancelled' | 'failed';
  status: string;
  workerStatus: string;
  taskId?: string;
  error?: string;
  activeWorkerCount: number;
}

interface LiveWorkerStopResult {
  stopped: boolean;
  sessionId: string;
  status: string;
  reason?: string;
}

export interface ParsedStructuredWorkerArgs {
  action?: LiveWorkerAction;
  targetWorkerId?: string;
  mode?: LiveWorkerMode;
}

type LiveWorkerHostLike = Pick<
  ManagedAgentHost,
  'createSession' | 'getSession' | 'submitInput' | 'steerSession' | 'cancelSession'
> &
  Partial<
    Pick<
      ManagedAgentHost,
      'getSessionSummary' | 'listSessions' | 'deleteSession' | 'getQueueSnapshot' | 'updateQueuedTask' | 'deleteQueuedTask'
    >
  >;

interface LiveWorkerDispatcherDeps {
  host: LiveWorkerHostLike;
  getActiveSessionId: () => string;
  resolveMainSessionId: () => string;
  isCleanedUp: () => boolean;
  isWithinDeterministicMissionWindow: () => boolean;
  onBeforeDispatch: (opts: { preserveActiveSidecar?: boolean; now: number }) => void;
  registerDelegatedTask: (sessionId: string) => void;
  emitDesktopSpawned: (payload: {
    sessionId: string;
    desktopSlot: number | null;
    title: string;
    status: LiveWorkerEntryStatus;
    taskId?: string;
  }) => void;
  pushWorkerMilestone: (milestone: { kind: 'turn.failed'; sessionId: string; summary: string; timestamp: number }) => void;
  now?: () => number;
  explicitStopWindowMs?: number;
  logger?: Pick<Console, 'warn'>;
}

const DEFAULT_EXPLICIT_STOP_WINDOW_MS = 15_000;

export function isLiveWorkerBusyStatus(status: ManagedSessionStatus | string | undefined): boolean {
  return status === 'running' || status === 'waiting_question' || status === 'waiting_human';
}

function isLiveWorkerWaitingStatus(status: ManagedSessionStatus | string | undefined): boolean {
  return status === 'waiting_question' || status === 'waiting_human';
}

function isOpenTaskSession(
  meta: { sessionKind?: string; desktopClosedAt?: number | null } | null | undefined,
): meta is { sessionKind?: string; desktopClosedAt?: number | null } {
  return Boolean(meta && meta.sessionKind !== 'main' && !meta.desktopClosedAt);
}

function safeErrorText(err: unknown): string {
  return redactSecretText(err instanceof Error ? err.message : String(err));
}

export function parseStructuredWorkerToolArgs(
  args: Record<string, unknown>,
): ParsedStructuredWorkerArgs {
  const rawAction = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  const action: LiveWorkerAction | undefined =
    rawAction === 'spawn' || rawAction === 'steer' || rawAction === 'cancel'
      ? rawAction
      : undefined;
  const rawMode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : '';
  const mode: LiveWorkerMode | undefined =
    rawMode === 'auto' || rawMode === 'prompt' || rawMode === 'steer' ? rawMode : undefined;
  const rawTarget =
    typeof args.targetWorkerId === 'string'
      ? args.targetWorkerId
      : typeof args.workerId === 'string'
        ? args.workerId
        : undefined;
  const targetWorkerId = rawTarget?.trim() || undefined;
  return {
    ...(action ? { action } : {}),
    ...(targetWorkerId ? { targetWorkerId } : {}),
    ...(mode ? { mode } : {}),
  };
}

function resolveWorkerStatusFromSubmit(submitResult: {
  mode?: string;
  queued?: boolean;
  session?: { status?: ManagedSessionStatus | string };
}): LiveWorkerEntryStatus {
  if (submitResult.mode === 'queued' || submitResult.queued === true) return 'queued';
  if (submitResult.session?.status === 'waiting_question') return 'waiting_question';
  if (submitResult.session?.status === 'waiting_human') return 'waiting_human';
  return 'running';
}

/**
 * Multi-worker Task Desktop dispatcher for Live Voice.
 *
 * Maintains a `Map<string, LiveWorkerEntry>` synced with `ManagedAgentHost` / `TaskScheduler`
 * (supporting up to 3 concurrent running Task Desktops + queued overflow) instead of a scalar
 * `activeBackgroundWorkerSessionId` or natural-language parallel-intent regex.
 */
export class LiveWorkerDispatcher {
  private readonly deps: LiveWorkerDispatcherDeps;
  private readonly activeWorkers = new Map<string, LiveWorkerEntry>();
  private readonly now: () => number;
  private readonly explicitStopWindowMs: number;
  private readonly logger: Pick<Console, 'warn'>;
  private lastWorkerDispatchedAt = 0;
  private lastExplicitUserStopIntentAt = 0;

  constructor(deps: LiveWorkerDispatcherDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.explicitStopWindowMs = deps.explicitStopWindowMs ?? DEFAULT_EXPLICIT_STOP_WINDOW_MS;
    this.logger = deps.logger ?? console;
  }

  private getSessionMeta(sessionId: string) {
    return this.deps.host.getSessionSummary
      ? this.deps.host.getSessionSummary(sessionId)
      : this.deps.host.getSession(sessionId);
  }

  private makeResult(
    ok: boolean,
    sessionId: string,
    action: LiveWorkerDispatchResult['action'],
    status: string,
    extra?: { taskId?: string; error?: string },
  ): LiveWorkerDispatchResult {
    return {
      ok,
      accepted: ok,
      sessionId,
      action,
      status,
      workerStatus: status,
      ...(extra?.taskId ? { taskId: extra.taskId } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
      activeWorkerCount: this.activeWorkers.size,
    };
  }

  private upsertWorker(
    sessionId: string,
    meta: { title?: string; desktopSlot?: number | null; createdAt?: number },
    status: LiveWorkerEntryStatus,
    queuedTaskId?: string,
  ): void {
    const now = this.now();
    const prev = this.activeWorkers.get(sessionId);
    this.activeWorkers.set(sessionId, {
      sessionId,
      title: meta.title || prev?.title || 'Task',
      desktopSlot: meta.desktopSlot ?? prev?.desktopSlot ?? null,
      status,
      ...(queuedTaskId ? { queuedTaskId } : {}),
      spawnedAt: prev?.spawnedAt ?? meta.createdAt ?? now,
      updatedAt: now,
    });
  }

  noteExplicitUserStopIntent(at = this.now()): void {
    this.lastExplicitUserStopIntentAt = at;
  }

  trackExistingWorker(sessionId: string): void {
    const clean = sessionId.trim();
    const meta = clean ? this.getSessionMeta(clean) : null;
    if (!isOpenTaskSession(meta)) return;
    const existing = this.activeWorkers.get(clean);
    if (existing) {
      if (isLiveWorkerBusyStatus(meta.status)) existing.status = meta.status as LiveWorkerEntryStatus;
      existing.updatedAt = this.now();
    } else if (isLiveWorkerBusyStatus(meta.status)) {
      this.upsertWorker(clean, meta, meta.status as LiveWorkerEntryStatus);
    }
  }

  markWorkerTerminal(sessionId: string): void {
    this.activeWorkers.delete(sessionId);
  }

  syncWithHost(): void {
    let queuedTasksById: Map<string, string> | null = null;
    if (
      Array.from(this.activeWorkers.values()).some((e) => e.status === 'queued') &&
      typeof this.deps.host.getQueueSnapshot === 'function'
    ) {
      try {
        queuedTasksById = new Map(this.deps.host.getQueueSnapshot().tasks.map((t) => [t.id, t.status]));
      } catch (err) {
        this.logger.warn(`[hi0-live] worker_queue_sync_failed err=${safeErrorText(err)}`);
      }
    }

    for (const [sessionId, entry] of Array.from(this.activeWorkers.entries())) {
      const meta = this.getSessionMeta(sessionId);
      if (!isOpenTaskSession(meta)) {
        this.activeWorkers.delete(sessionId);
      } else if (isLiveWorkerBusyStatus(meta.status)) {
        entry.status = meta.status as LiveWorkerEntryStatus;
        entry.updatedAt = Math.max(entry.updatedAt, meta.updatedAt ?? 0);
      } else if (entry.status === 'queued') {
        const taskStatus = entry.queuedTaskId ? queuedTasksById?.get(entry.queuedTaskId) : undefined;
        const queueTerminal =
          Boolean(queuedTasksById && entry.queuedTaskId) &&
          taskStatus !== 'queued' &&
          taskStatus !== 'paused' &&
          taskStatus !== 'running';
        if (meta.status === 'cancelled' || meta.status === 'error' || queueTerminal) {
          this.activeWorkers.delete(sessionId);
        }
      } else {
        this.activeWorkers.delete(sessionId);
      }
    }

    for (const s of this.deps.host.listSessions?.(50)?.sessions ?? []) {
      if (s.sessionKind === 'task' && !s.desktopClosedAt && isLiveWorkerBusyStatus(s.status) && !this.activeWorkers.has(s.id)) {
        this.upsertWorker(s.id, s, s.status as LiveWorkerEntryStatus);
      }
    }
  }

  getActiveWorkers(): readonly LiveWorkerEntry[] {
    this.syncWithHost();
    return Array.from(this.activeWorkers.values());
  }

  hasActiveBusyWorker(): boolean {
    this.syncWithHost();
    return this.activeWorkers.size > 0;
  }

  private pickMostRecentWorker(predicate?: (entry: LiveWorkerEntry) => boolean): LiveWorkerEntry | null {
    let best: LiveWorkerEntry | null = null;
    for (const entry of this.activeWorkers.values()) {
      if (predicate && !predicate(entry)) continue;
      if (!best || entry.updatedAt >= best.updatedAt) best = entry;
    }
    return best;
  }

  private async cancelTrackedOrHostWorker(targetId: string): Promise<{ stopped: boolean; status: string }> {
    const entry = this.activeWorkers.get(targetId);
    let cancelledQueuedTask = false;
    if (entry?.queuedTaskId) {
      try {
        if (typeof this.deps.host.updateQueuedTask === 'function') {
          cancelledQueuedTask = Boolean(
            await this.deps.host.updateQueuedTask(entry.queuedTaskId, { status: 'cancelled' }),
          );
        } else if (typeof this.deps.host.deleteQueuedTask === 'function') {
          cancelledQueuedTask = this.deps.host.deleteQueuedTask(entry.queuedTaskId);
        }
      } catch (err) {
        this.logger.warn(
          `[hi0-live] worker_queued_task_cancel_failed session=${targetId} task=${entry.queuedTaskId} err=${safeErrorText(err)}`,
        );
      }
    }
    this.activeWorkers.delete(targetId);
    const cancelled = await this.deps.host.cancelSession(targetId);
    return {
      stopped: Boolean(cancelled || cancelledQueuedTask),
      status: cancelledQueuedTask ? 'cancelled' : (cancelled?.status ?? 'cancelled'),
    };
  }

  private async cleanupOrphanSession(sessionId: string): Promise<void> {
    this.activeWorkers.delete(sessionId);
    if (typeof this.deps.host.deleteSession !== 'function') return;
    try {
      await this.deps.host.deleteSession(sessionId);
    } catch (err) {
      this.logger.warn(`[hi0-live] worker_orphan_cleanup_failed session=${sessionId} err=${safeErrorText(err)}`);
    }
  }

  private resolveSteerCandidateId(
    explicitAction: LiveWorkerAction | undefined,
    explicitTargetId: string | undefined,
    activeSessionId: string,
    mainSessionId: string,
  ): string | null {
    if (explicitAction === 'spawn') return null;
    if (explicitTargetId) return explicitTargetId;
    if (explicitAction === 'steer') {
      if (activeSessionId !== mainSessionId) return activeSessionId;
      return (
        this.pickMostRecentWorker((w) => isLiveWorkerWaitingStatus(w.status))?.sessionId ??
        this.pickMostRecentWorker((w) => isLiveWorkerBusyStatus(w.status))?.sessionId ??
        null
      );
    }
    return this.pickMostRecentWorker((w) => isLiveWorkerWaitingStatus(w.status))?.sessionId ?? null;
  }

  async dispatchOrSteer(input: LiveWorkerDispatchInput): Promise<LiveWorkerDispatchResult> {
    const dispatchNow = this.now();
    this.deps.onBeforeDispatch({ preserveActiveSidecar: input.preserveActiveSidecar, now: dispatchNow });
    this.lastWorkerDispatchedAt = dispatchNow;
    this.syncWithHost();

    if (!input.deterministicBootstrap && this.deps.isWithinDeterministicMissionWindow()) {
      return this.makeResult(
        true,
        this.pickMostRecentWorker()?.sessionId ?? this.deps.getActiveSessionId(),
        'dispatched',
        'running',
      );
    }

    const cleanInstruction = input.instruction.trim();
    const mainSessionId = this.deps.resolveMainSessionId();
    const activeSessionId = this.deps.getActiveSessionId();
    const explicitTargetId = input.targetWorkerId?.trim() || undefined;
    const explicitAction: LiveWorkerAction | undefined =
      input.action === 'spawn' || input.action === 'steer' || input.action === 'cancel'
        ? input.action
        : input.mode === 'prompt'
          ? 'spawn'
          : input.mode === 'steer'
            ? 'steer'
            : undefined;

    if (explicitAction === 'cancel') {
      const targetId = explicitTargetId ?? this.pickMostRecentWorker()?.sessionId;
      const meta = targetId ? this.getSessionMeta(targetId) : null;
      if (!targetId || !meta || meta.sessionKind === 'main') {
        return this.makeResult(false, explicitTargetId ?? '', 'failed', 'not_found', { error: 'target_worker_not_found' });
      }
      try {
        const res = await this.cancelTrackedOrHostWorker(targetId);
        return this.makeResult(res.stopped, targetId, res.stopped ? 'cancelled' : 'failed', res.status);
      } catch (err) {
        const safeErr = safeErrorText(err);
        this.logger.warn(`[hi0-live] worker_cancel_failed session=${targetId} err=${safeErr}`);
        return this.makeResult(false, targetId, 'failed', 'error', { error: safeErr });
      }
    }

    const steerCandidateId = this.resolveSteerCandidateId(explicitAction, explicitTargetId, activeSessionId, mainSessionId);
    const steerCandidate = steerCandidateId ? this.getSessionMeta(steerCandidateId) : null;
    if (explicitTargetId && explicitAction !== 'spawn' && !isOpenTaskSession(steerCandidate)) {
      return this.makeResult(false, explicitTargetId, 'failed', 'not_found', { error: 'target_worker_not_found' });
    }

    if (isOpenTaskSession(steerCandidate) && isLiveWorkerBusyStatus(steerCandidate.status) && explicitAction !== 'spawn') {
      const targetSessionId = steerCandidate.id;
      this.deps.registerDelegatedTask(targetSessionId);
      try {
        const steerRes = await this.deps.host.steerSession(targetSessionId, cleanInstruction);
        const resolvedStatus = resolveWorkerStatusFromSubmit(steerRes);
        this.upsertWorker(targetSessionId, steerCandidate, resolvedStatus, steerRes.task?.id);
        return this.makeResult(true, targetSessionId, 'steered', resolvedStatus);
      } catch (err) {
        const safeErr = safeErrorText(err);
        this.logger.warn(`[hi0-live] worker_steer_failed session=${targetSessionId} err=${safeErr}`);
        this.deps.pushWorkerMilestone({ kind: 'turn.failed', sessionId: targetSessionId, summary: safeErr, timestamp: this.now() });
        return this.makeResult(false, targetSessionId, 'failed', 'error', { error: safeErr });
      }
    }

    const currentSession =
      isOpenTaskSession(steerCandidate) && explicitAction !== 'spawn'
        ? steerCandidate
        : this.getSessionMeta(activeSessionId);
    const shouldSpawnNewDesktop =
      !isOpenTaskSession(currentSession) || explicitAction === 'spawn' || isLiveWorkerBusyStatus(currentSession.status);

    let targetSession = currentSession;
    let newlyCreatedSessionId: string | null = null;
    if (shouldSpawnNewDesktop) {
      const spawned = this.deps.host.createSession({
        title: cleanInstruction.slice(0, 48) || 'New Task',
        sessionKind: 'task',
        parentSessionId: mainSessionId,
      });
      targetSession = spawned;
      newlyCreatedSessionId = spawned.id;
    }

    const dispatchSessionId = targetSession!.id;
    try {
      const submitRes = await this.deps.host.submitInput(dispatchSessionId, cleanInstruction, { mode: 'prompt' });
      const realStatus = resolveWorkerStatusFromSubmit(submitRes);
      this.upsertWorker(dispatchSessionId, targetSession!, realStatus, submitRes.task?.id);
      this.deps.registerDelegatedTask(dispatchSessionId);
      if (newlyCreatedSessionId && !this.deps.isCleanedUp()) {
        this.deps.emitDesktopSpawned({
          sessionId: dispatchSessionId,
          desktopSlot: targetSession!.desktopSlot ?? null,
          title: targetSession!.title,
          status: realStatus,
          ...(submitRes.task?.id ? { taskId: submitRes.task.id } : {}),
        });
      }
      return this.makeResult(true, dispatchSessionId, 'dispatched', realStatus, { taskId: submitRes.task?.id });
    } catch (err) {
      const safeErr = safeErrorText(err);
      this.logger.warn(
        `[hi0-live] worker_dispatch_failed session=${dispatchSessionId} newlyCreated=${Boolean(newlyCreatedSessionId)} err=${safeErr}`,
      );
      if (newlyCreatedSessionId) await this.cleanupOrphanSession(newlyCreatedSessionId);
      this.deps.pushWorkerMilestone({ kind: 'turn.failed', sessionId: dispatchSessionId, summary: safeErr, timestamp: this.now() });
      return this.makeResult(false, newlyCreatedSessionId ? '' : dispatchSessionId, 'failed', 'error', { error: safeErr });
    }
  }

  async stopActiveWorker(options?: { targetWorkerId?: string }): Promise<LiveWorkerStopResult> {
    this.syncWithHost();
    const now = this.now();
    const hasRecentExplicitStop =
      this.lastExplicitUserStopIntentAt > 0 &&
      now - this.lastExplicitUserStopIntentAt <= this.explicitStopWindowMs &&
      this.lastExplicitUserStopIntentAt >= this.lastWorkerDispatchedAt;

    const explicitTargetId = options?.targetWorkerId?.trim() || undefined;
    const targetId =
      explicitTargetId ?? this.pickMostRecentWorker()?.sessionId ?? this.deps.getActiveSessionId();

    if (!hasRecentExplicitStop) {
      return {
        stopped: false,
        sessionId: targetId,
        status: this.getSessionMeta(targetId)?.status ?? 'running',
        reason: 'explicit_user_stop_required',
      };
    }
    if (explicitTargetId) {
      const meta = this.getSessionMeta(explicitTargetId);
      if (!meta || meta.sessionKind === 'main') {
        return { stopped: false, sessionId: explicitTargetId, status: 'not_found', reason: 'target_worker_not_found' };
      }
    }
    const res = await this.cancelTrackedOrHostWorker(targetId);
    return { stopped: res.stopped, sessionId: targetId, status: res.status };
  }
}
