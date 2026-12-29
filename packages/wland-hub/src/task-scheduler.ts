import { computeNextCronRunAt } from '@hi0/managed-agent';
import {
  MAX_CONCURRENT_TASK_DESKTOPS,
  type ManagedQueuedTask,
  type ManagedQueuedTaskStatus,
  type ManagedScheduleMisfirePolicy,
  type ManagedSessionDetail,
  type ManagedSessionKind,
  type ManagedSessionSummary,
  type ManagedTaskPriority,
  type ManagedTaskSchedule,
  type ManagedTaskScheduleStatus,
  type ManagedTaskScheduleType,
} from '@hi0/protocol';
import { logEmitterError } from './emitter-lifecycle.js';

const DEFAULT_TICK_INTERVAL_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const MISFIRE_SKIP_THRESHOLD_MS = 60_000;

export interface ManagedTaskEnqueueInput {
  sessionId?: string | null;
  scheduleId?: string | null;
  title?: string;
  prompt: string;
  priority?: ManagedTaskPriority;
  scheduledFor?: number | null;
  queuedAt?: number;
  status?: 'queued' | 'paused';
}

export interface ManagedTaskUpdatePatch {
  title?: string;
  prompt?: string;
  priority?: ManagedTaskPriority;
  status?: ManagedQueuedTaskStatus;
  scheduledFor?: number | null;
  sessionId?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
}

export interface ManagedScheduleCreateInput {
  sessionId?: string | null;
  title?: string;
  prompt: string;
  priority?: ManagedTaskPriority;
  scheduleType: ManagedTaskScheduleType;
  scheduledFor?: number | null;
  cronExpression?: string | null;
  timezone?: string;
  misfirePolicy?: ManagedScheduleMisfirePolicy;
  status?: 'active' | 'paused';
}

export interface ManagedScheduleUpdatePatch {
  title?: string;
  prompt?: string;
  priority?: ManagedTaskPriority;
  scheduleType?: ManagedTaskScheduleType;
  scheduledFor?: number | null;
  cronExpression?: string | null;
  timezone?: string;
  misfirePolicy?: ManagedScheduleMisfirePolicy;
  status?: ManagedTaskScheduleStatus;
  nextRunAt?: number | null;
}

export interface ManagedScheduleDispatchInfo {
  dispatchedAt: number;
  nextRunAt: number | null;
  status: ManagedTaskScheduleStatus;
  queuedTaskId?: string | null;
  sessionId?: string | null;
  incrementRunCount?: boolean;
}

export interface ManagedSchedulePromoteInput {
  task: Omit<ManagedTaskEnqueueInput, 'scheduleId'>;
  dispatch: Omit<ManagedScheduleDispatchInfo, 'queuedTaskId'>;
}

export interface ManagedSchedulePromoteResult {
  task: ManagedQueuedTask;
  schedule: ManagedTaskSchedule;
}

export interface ManagedTaskSchedulerBackend {
  listQueuedTasks(options?: {
    statuses?: readonly ManagedQueuedTaskStatus[];
    limit?: number;
  }): ManagedQueuedTask[];
  getQueuedTask(taskId: string): ManagedQueuedTask | null;
  enqueueTask(input: ManagedTaskEnqueueInput): ManagedQueuedTask;
  updateQueuedTask(taskId: string, patch: ManagedTaskUpdatePatch): ManagedQueuedTask | null;
  deleteQueuedTask(taskId: string): boolean;
  claimNextReadyTask(
    now?: number,
    options?: { excludeSessionIds?: readonly string[] },
  ): ManagedQueuedTask | null;
  hasPendingTaskForSchedule(scheduleId: string): boolean;
  listSchedules(options?: { limit?: number }): ManagedTaskSchedule[];
  getSchedule(scheduleId: string): ManagedTaskSchedule | null;
  listDueSchedules(now?: number): ManagedTaskSchedule[];
  createSchedule(input: ManagedScheduleCreateInput): ManagedTaskSchedule;
  updateSchedule(
    scheduleId: string,
    patch: ManagedScheduleUpdatePatch,
  ): ManagedTaskSchedule | null;
  markScheduleDispatched(
    scheduleId: string,
    info: ManagedScheduleDispatchInfo,
  ): ManagedTaskSchedule | null;
  promoteSchedule?(
    scheduleId: string,
    input: ManagedSchedulePromoteInput,
  ): ManagedSchedulePromoteResult | null;
  deleteSchedule(scheduleId: string): boolean;
  isConfigured?(): boolean;
  ensureVaultReady?(): Promise<boolean>;
  hasActiveTurn(): boolean;
  getRunningSessionId(): string | null;
  getActiveTaskSessionCount?(): number;
  getMaxConcurrentTaskDesktops?(): number;
  isSessionActive?(sessionId: string): boolean;
  listActiveSessionIds?(): string[];
  getSession(sessionId: string): ManagedSessionDetail | null;
  getSessionSummary?(sessionId: string): ManagedSessionSummary | null;
  createSession(input?: {
    title?: string;
    sessionKind?: ManagedSessionKind;
  }): ManagedSessionDetail;
  startQueuedTaskTurn(sessionId: string, prompt: string, taskId?: string): Promise<void>;
}

interface ManagedTaskSchedulerOptions {
  backend: ManagedTaskSchedulerBackend;
  isHumanLocked: () => boolean;
  acquireAgentControlIfUnlocked: () => boolean;
  ensureVaultReady?: () => Promise<boolean>;
  tickIntervalMs?: number;
  maxBackoffMs?: number;
  maxConcurrentTaskDesktops?: number;
  now?: () => number;
  logger?: (message: string) => void;
}

/**
 * Single-node background scheduler & priority queue dispatcher for `wland-hub`.
 * - Promotes due one-shot and recurring cron schedules into the priority queue
 *   (coalescing or skipping missed runs after extended downtime).
 * - Dispatches at most one desktop automation turn at a time in priority order
 *   (`URGENT > HIGH > MEDIUM > LOW`, FIFO `queuedAt` tie-break).
 * - Never overrides an explicit human lock or paused arbiter state.
 */
export class ManagedTaskScheduler {
  private readonly backend: ManagedTaskSchedulerBackend;
  private readonly isHumanLocked: () => boolean;
  private readonly acquireAgentControlIfUnlocked: () => boolean;
  private readonly ensureVaultReady?: () => Promise<boolean>;
  private readonly tickIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly explicitMaxConcurrent?: number;
  private readonly nowFn: () => number;
  private readonly logger: (message: string) => void;
  private readonly runningTaskBySessionId = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticking = false;
  private pendingNudge = false;
  private closed = false;
  private consecutiveFailures = 0;
  private backoffUntil = 0;

  constructor(options: ManagedTaskSchedulerOptions) {
    this.backend = options.backend;
    this.isHumanLocked = options.isHumanLocked;
    this.acquireAgentControlIfUnlocked = options.acquireAgentControlIfUnlocked;
    this.ensureVaultReady = options.ensureVaultReady;
    this.tickIntervalMs = Math.max(50, Math.floor(options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS));
    this.maxBackoffMs = Math.max(
      this.tickIntervalMs,
      Math.floor(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS),
    );
    this.explicitMaxConcurrent =
      typeof options.maxConcurrentTaskDesktops === 'number' &&
      Number.isFinite(options.maxConcurrentTaskDesktops)
        ? Math.max(1, Math.floor(options.maxConcurrentTaskDesktops))
        : undefined;
    this.nowFn = options.now ?? (() => Date.now());
    this.logger = options.logger ?? console.error;

    this.scheduleNextTick(this.tickIntervalMs);

    // Perform an initial recovery tick asynchronously after construction so startup
    // immediately resumes any persisted queued/due work.
    queueMicrotask(() => {
      if (!this.closed) {
        void this.tick();
      }
    });
  }

  getCurrentTickDelayMs(): number {
    if (this.consecutiveFailures <= 0) {
      return this.tickIntervalMs;
    }
    const exponent = Math.min(this.consecutiveFailures, 30);
    return Math.min(this.maxBackoffMs, this.tickIntervalMs * 2 ** exponent);
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.closed) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.closed) {
        void this.tick();
      }
    }, delayMs);
    this.timer.unref?.();
  }

  nudge(): void {
    if (this.closed) return;
    if (this.consecutiveFailures > 0 && this.safeNow() < this.backoffUntil) {
      return;
    }
    if (this.ticking) {
      this.pendingNudge = true;
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        void this.tick();
      }
    });
  }

  onTurnFinished(info: { sessionId: string; hasRemainingActiveTurns: boolean }): void {
    const taskId = this.runningTaskBySessionId.get(info.sessionId);
    if (taskId) {
      this.runningTaskBySessionId.delete(info.sessionId);
      try {
        const curTask = this.backend.getQueuedTask(taskId);
        if (curTask && curTask.status === 'running') {
          const sess = this.backend.getSessionSummary
            ? this.backend.getSessionSummary(info.sessionId)
            : this.backend.getSession(info.sessionId);
          const now = this.safeNow();
          if (sess?.status === 'cancelled') {
            this.backend.updateQueuedTask(taskId, {
              status: 'cancelled',
              completedAt: now,
            });
          } else if (sess?.status === 'error') {
            this.backend.updateQueuedTask(taskId, {
              status: 'failed',
              error: sess.lastMessagePreview || 'Turn failed',
              completedAt: now,
            });
          } else {
            this.backend.updateQueuedTask(taskId, {
              status: 'completed',
              completedAt: now,
            });
          }
        }
      } catch (err) {
        logEmitterError(
          {
            subsystem: 'task-scheduler',
            operation: 'onTurnFinished',
            detail: `taskId=${taskId} sessionId=${info.sessionId}`,
          },
          err,
          this.logger,
        );
      }
    }
    if (!info.hasRemainingActiveTurns || this.getActiveTaskCount() < this.resolveMaxConcurrent()) {
      this.nudge();
    }
  }

  private resolveMaxConcurrent(): number {
    if (this.explicitMaxConcurrent !== undefined) {
      return this.explicitMaxConcurrent;
    }
    if (typeof this.backend.getMaxConcurrentTaskDesktops === 'function') {
      return Math.max(1, Math.floor(this.backend.getMaxConcurrentTaskDesktops()));
    }
    if (typeof this.backend.getActiveTaskSessionCount === 'function') {
      return MAX_CONCURRENT_TASK_DESKTOPS;
    }
    return 1;
  }

  private getActiveTaskCount(): number {
    if (typeof this.backend.getActiveTaskSessionCount === 'function') {
      return Math.max(this.runningTaskBySessionId.size, this.backend.getActiveTaskSessionCount());
    }
    if (this.backend.hasActiveTurn()) {
      return Math.max(1, this.runningTaskBySessionId.size);
    }
    return this.runningTaskBySessionId.size;
  }

  private listActiveSessionIds(): string[] {
    const ids = new Set<string>(this.runningTaskBySessionId.keys());
    if (typeof this.backend.listActiveSessionIds === 'function') {
      for (const id of this.backend.listActiveSessionIds()) {
        if (id) ids.add(id);
      }
    } else {
      const single = this.backend.getRunningSessionId();
      if (single) ids.add(single);
    }
    return Array.from(ids);
  }

  async tick(explicitNow?: number): Promise<void> {
    if (this.closed) return;
    if (this.ticking) {
      this.pendingNudge = true;
      return;
    }
    this.ticking = true;
    this.pendingNudge = false;

    let tickFailed = false;
    let tickNow = explicitNow;
    try {
      const now = explicitNow ?? this.nowFn();
      tickNow = now;
      const promotionHadFailure = this.promoteDueSchedules(now);
      const dispatchHadStorageFailure = await this.dispatchNextReadyTask(now);
      if (promotionHadFailure || dispatchHadStorageFailure) {
        tickFailed = true;
      }
    } catch (err) {
      tickFailed = true;
      logEmitterError(
        {
          subsystem: 'task-scheduler',
          operation: 'tick',
          detail: `consecutiveFailures=${this.consecutiveFailures + 1}`,
        },
        err,
        this.logger,
      );
    } finally {
      this.ticking = false;
      if (tickFailed) {
        this.consecutiveFailures += 1;
        const delayMs = this.getCurrentTickDelayMs();
        const now = tickNow ?? this.safeNow();
        this.backoffUntil = now + delayMs;
        this.pendingNudge = false;
        this.scheduleNextTick(delayMs);
      } else {
        this.consecutiveFailures = 0;
        this.backoffUntil = 0;
        this.scheduleNextTick(this.tickIntervalMs);
        if (this.pendingNudge && !this.closed) {
          this.pendingNudge = false;
          queueMicrotask(() => {
            if (!this.closed) {
              void this.tick();
            }
          });
        }
      }
    }
  }

  private safeNow(): number {
    try {
      return this.nowFn();
    } catch {
      return Date.now();
    }
  }

  private promoteSingleSchedule(
    sched: ManagedTaskSchedule,
    now: number,
  ): void {
    const commitPromotion = (input: ManagedSchedulePromoteInput): void => {
      if (this.backend.promoteSchedule) {
        this.backend.promoteSchedule(sched.id, input);
        return;
      }
      const task = this.backend.enqueueTask({
        ...input.task,
        scheduleId: sched.id,
      });
      this.backend.markScheduleDispatched(sched.id, {
        ...input.dispatch,
        queuedTaskId: task.id,
        sessionId: input.dispatch.sessionId ?? task.sessionId,
      });
    };

    if (sched.scheduleType === 'once') {
      commitPromotion({
        task: {
          sessionId: sched.sessionId,
          title: sched.title,
          prompt: sched.prompt,
          priority: sched.priority,
          scheduledFor: sched.nextRunAt ?? sched.scheduledFor ?? now,
          queuedAt: now,
        },
        dispatch: {
          dispatchedAt: now,
          nextRunAt: null,
          status: 'completed',
          sessionId: sched.sessionId,
          incrementRunCount: true,
        },
      });
      return;
    }

    // Recurring cron schedule
    let nextRunAt: number | null = null;
    try {
      if (!sched.cronExpression) {
        throw new Error('Missing cron expression');
      }
      nextRunAt = computeNextCronRunAt(sched.cronExpression, sched.timezone, now);
    } catch {
      this.backend.updateSchedule(sched.id, { status: 'paused', nextRunAt: null });
      return;
    }

    const scheduledAt = sched.nextRunAt ?? now;
    const misfireLagMs = Math.max(0, now - scheduledAt);
    const shouldSkipMisfire =
      sched.misfirePolicy === 'skip' && misfireLagMs > MISFIRE_SKIP_THRESHOLD_MS;

    if (shouldSkipMisfire || this.backend.hasPendingTaskForSchedule(sched.id)) {
      // Coalesce or skip missed runs so extended downtime never floods the queue
      this.backend.markScheduleDispatched(sched.id, {
        dispatchedAt: now,
        nextRunAt,
        status: 'active',
        incrementRunCount: false,
      });
      return;
    }

    commitPromotion({
      task: {
        sessionId: sched.sessionId,
        title: sched.title,
        prompt: sched.prompt,
        priority: sched.priority,
        scheduledFor: scheduledAt,
        queuedAt: now,
      },
      dispatch: {
        dispatchedAt: now,
        nextRunAt,
        status: 'active',
        sessionId: sched.sessionId,
        incrementRunCount: true,
      },
    });
  }

  private promoteDueSchedules(now: number): boolean {
    const dueSchedules = this.backend.listDueSchedules(now);
    let hadFailure = false;
    for (const sched of dueSchedules) {
      try {
        this.promoteSingleSchedule(sched, now);
      } catch (err) {
        hadFailure = true;
        logEmitterError(
          {
            subsystem: 'task-scheduler',
            operation: 'promoteDueSchedules',
            detail: `scheduleId=${sched.id}`,
          },
          err,
          this.logger,
        );
      }
    }
    return hadFailure;
  }

  private reconcileOrphanedRunningTasks(now: number): boolean {
    let hadFailure = false;
    const activeIds = new Set(this.listActiveSessionIds());
    const runningTasks = this.backend.listQueuedTasks({ statuses: ['running'] });
    for (const task of runningTasks) {
      if (task.sessionId && (this.runningTaskBySessionId.has(task.sessionId) || activeIds.has(task.sessionId))) {
        continue;
      }
      try {
        const sess = task.sessionId
          ? this.backend.getSessionSummary
            ? this.backend.getSessionSummary(task.sessionId)
            : this.backend.getSession(task.sessionId)
          : null;
        if (sess?.status === 'running' || sess?.status === 'waiting_question') {
          continue;
        }
        if (sess?.status === 'cancelled') {
          this.backend.updateQueuedTask(task.id, {
            status: 'cancelled',
            completedAt: now,
          });
        } else if (sess?.status === 'error') {
          this.backend.updateQueuedTask(task.id, {
            status: 'failed',
            error: sess.lastMessagePreview || 'Turn failed',
            completedAt: now,
          });
        } else {
          this.backend.updateQueuedTask(task.id, {
            status: 'completed',
            completedAt: now,
          });
        }
      } catch (err) {
        hadFailure = true;
        logEmitterError(
          {
            subsystem: 'task-scheduler',
            operation: 'reconcileOrphanedRunningTasks',
            detail: `taskId=${task.id}`,
          },
          err,
          this.logger,
        );
      }
    }
    return hadFailure;
  }

  private async dispatchNextReadyTask(now: number): Promise<boolean> {
    const maxConcurrent = this.resolveMaxConcurrent();
    if (this.getActiveTaskCount() >= maxConcurrent) {
      return false;
    }
    const orphanFailure = this.reconcileOrphanedRunningTasks(now);
    const ensureReady = this.ensureVaultReady ?? this.backend.ensureVaultReady?.bind(this.backend);
    if (ensureReady) {
      await ensureReady().catch(() => false);
    }
    if (this.backend.isConfigured && !this.backend.isConfigured()) {
      return orphanFailure;
    }
    if (this.isHumanLocked()) {
      return orphanFailure;
    }

    let storageFailure = orphanFailure;
    while (this.getActiveTaskCount() < maxConcurrent) {
      if (this.isHumanLocked()) {
        break;
      }
      const activeIds = this.listActiveSessionIds();
      const claimed = this.backend.claimNextReadyTask(
        now,
        activeIds.length > 0 ? { excludeSessionIds: activeIds } : undefined,
      );
      if (!claimed) {
        break;
      }

      // Defensive guard: if a custom backend ignores excludeSessionIds and hands back a task
      // for a session that is already active, restore it to queued and stop this pass.
      if (
        claimed.sessionId &&
        (this.runningTaskBySessionId.has(claimed.sessionId) ||
          this.backend.isSessionActive?.(claimed.sessionId))
      ) {
        this.backend.updateQueuedTask(claimed.id, {
          status: 'queued',
          startedAt: null,
        });
        break;
      }

      let targetSessionId: string | null = null;
      try {
        // Re-check human lock right before handing control to the agent
        if (this.isHumanLocked()) {
          this.backend.updateQueuedTask(claimed.id, {
            status: 'queued',
            startedAt: null,
          });
          break;
        }

        this.acquireAgentControlIfUnlocked();

        targetSessionId = claimed.sessionId;
        const existingTarget = targetSessionId
          ? this.backend.getSessionSummary
            ? this.backend.getSessionSummary(targetSessionId)
            : this.backend.getSession(targetSessionId)
          : null;
        if (!targetSessionId || !existingTarget) {
          const created = this.backend.createSession({
            title: claimed.title,
            sessionKind: 'task',
          });
          targetSessionId = created.id;
          this.backend.updateQueuedTask(claimed.id, { sessionId: targetSessionId });
        }

        if (claimed.scheduleId) {
          const sched = this.backend.getSchedule(claimed.scheduleId);
          if (sched) {
            this.backend.markScheduleDispatched(sched.id, {
              dispatchedAt: now,
              nextRunAt: sched.nextRunAt,
              status: sched.status,
              queuedTaskId: claimed.id,
              sessionId: targetSessionId,
              incrementRunCount: false,
            });
          }
        }

        this.runningTaskBySessionId.set(targetSessionId, claimed.id);
        await this.backend.startQueuedTaskTurn(targetSessionId, claimed.prompt, claimed.id);
      } catch (err) {
        if (targetSessionId) {
          this.runningTaskBySessionId.delete(targetSessionId);
        }
        logEmitterError(
          {
            subsystem: 'task-scheduler',
            operation: 'dispatchNextReadyTask',
            detail: `taskId=${claimed.id}${targetSessionId ? ` sessionId=${targetSessionId}` : ''}`,
          },
          err,
          this.logger,
        );
        const errMsg = err instanceof Error ? err.message : String(err);
        try {
          this.backend.updateQueuedTask(claimed.id, {
            status: 'failed',
            error: errMsg,
            completedAt: this.safeNow(),
          });
          this.pendingNudge = true;
        } catch (recoveryErr) {
          logEmitterError(
            {
              subsystem: 'task-scheduler',
              operation: 'dispatchNextReadyTask.recovery',
              detail: `taskId=${claimed.id}`,
            },
            recoveryErr,
            this.logger,
          );
          storageFailure = true;
          break;
        }
      }
    }
    return storageFailure;
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.runningTaskBySessionId.clear();
  }
}
