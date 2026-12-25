import { computeNextCronRunAt } from '@hi0/managed-agent';
import type {
  ManagedQueuedTask,
  ManagedQueuedTaskStatus,
  ManagedScheduleMisfirePolicy,
  ManagedSessionDetail,
  ManagedTaskPriority,
  ManagedTaskSchedule,
  ManagedTaskScheduleStatus,
  ManagedTaskScheduleType,
} from '@hi0/protocol';

const DEFAULT_TICK_INTERVAL_MS = 1_000;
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

export interface ManagedTaskSchedulerBackend {
  listQueuedTasks(options?: {
    statuses?: readonly ManagedQueuedTaskStatus[];
    limit?: number;
  }): ManagedQueuedTask[];
  getQueuedTask(taskId: string): ManagedQueuedTask | null;
  enqueueTask(input: ManagedTaskEnqueueInput): ManagedQueuedTask;
  updateQueuedTask(taskId: string, patch: ManagedTaskUpdatePatch): ManagedQueuedTask | null;
  deleteQueuedTask(taskId: string): boolean;
  claimNextReadyTask(now?: number): ManagedQueuedTask | null;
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
  deleteSchedule(scheduleId: string): boolean;
  isConfigured?(): boolean;
  hasActiveTurn(): boolean;
  getRunningSessionId(): string | null;
  getSession(sessionId: string): ManagedSessionDetail | null;
  createSession(input?: { title?: string }): ManagedSessionDetail;
  startQueuedTaskTurn(sessionId: string, prompt: string, taskId?: string): Promise<void>;
}

interface ManagedTaskSchedulerOptions {
  backend: ManagedTaskSchedulerBackend;
  isHumanLocked: () => boolean;
  acquireAgentControlIfUnlocked: () => boolean;
  tickIntervalMs?: number;
  now?: () => number;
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
  private readonly nowFn: () => number;
  private readonly runningTaskBySessionId = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private pendingNudge = false;
  private closed = false;

  constructor(options: ManagedTaskSchedulerOptions) {
    this.backend = options.backend;
    this.isHumanLocked = options.isHumanLocked;
    this.acquireAgentControlIfUnlocked = options.acquireAgentControlIfUnlocked;
    this.nowFn = options.now ?? (() => Date.now());

    const intervalMs = Math.max(50, Math.floor(options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS));
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();

    // Perform an initial recovery tick asynchronously after construction so startup
    // immediately resumes any persisted queued/due work.
    queueMicrotask(() => {
      if (!this.closed) {
        void this.tick();
      }
    });
  }

  nudge(): void {
    if (this.closed) return;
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
      const curTask = this.backend.getQueuedTask(taskId);
      if (curTask && curTask.status === 'running') {
        const sess = this.backend.getSession(info.sessionId);
        const now = this.nowFn();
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
    }
    if (!info.hasRemainingActiveTurns) {
      this.nudge();
    }
  }

  async tick(explicitNow?: number): Promise<void> {
    if (this.closed) return;
    if (this.ticking) {
      this.pendingNudge = true;
      return;
    }
    this.ticking = true;
    this.pendingNudge = false;

    try {
      const now = explicitNow ?? this.nowFn();
      this.promoteDueSchedules(now);
      await this.dispatchNextReadyTask(now);
    } finally {
      this.ticking = false;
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

  private promoteDueSchedules(now: number): void {
    const dueSchedules = this.backend.listDueSchedules(now);
    for (const sched of dueSchedules) {
      if (sched.scheduleType === 'once') {
        const task = this.backend.enqueueTask({
          sessionId: sched.sessionId,
          scheduleId: sched.id,
          title: sched.title,
          prompt: sched.prompt,
          priority: sched.priority,
          scheduledFor: sched.nextRunAt ?? sched.scheduledFor ?? now,
          queuedAt: now,
        });
        this.backend.markScheduleDispatched(sched.id, {
          dispatchedAt: now,
          nextRunAt: null,
          status: 'completed',
          queuedTaskId: task.id,
          sessionId: task.sessionId,
          incrementRunCount: true,
        });
        continue;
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
        continue;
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
        continue;
      }

      const task = this.backend.enqueueTask({
        sessionId: sched.sessionId,
        scheduleId: sched.id,
        title: sched.title,
        prompt: sched.prompt,
        priority: sched.priority,
        scheduledFor: scheduledAt,
        queuedAt: now,
      });
      this.backend.markScheduleDispatched(sched.id, {
        dispatchedAt: now,
        nextRunAt,
        status: 'active',
        queuedTaskId: task.id,
        sessionId: task.sessionId,
        incrementRunCount: true,
      });
    }
  }

  private async dispatchNextReadyTask(now: number): Promise<void> {
    if (this.backend.hasActiveTurn()) {
      return;
    }
    if (this.backend.isConfigured && !this.backend.isConfigured()) {
      return;
    }
    if (this.isHumanLocked()) {
      return;
    }

    const claimed = this.backend.claimNextReadyTask(now);
    if (!claimed) {
      return;
    }

    // Re-check human lock right before handing control to the agent
    if (this.isHumanLocked()) {
      this.backend.updateQueuedTask(claimed.id, {
        status: 'queued',
        startedAt: null,
      });
      return;
    }

    this.acquireAgentControlIfUnlocked();

    let targetSessionId = claimed.sessionId;
    if (!targetSessionId || !this.backend.getSession(targetSessionId)) {
      const created = this.backend.createSession({ title: claimed.title });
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
    try {
      await this.backend.startQueuedTaskTurn(targetSessionId, claimed.prompt, claimed.id);
    } catch (err) {
      this.runningTaskBySessionId.delete(targetSessionId);
      const errMsg = err instanceof Error ? err.message : String(err);
      this.backend.updateQueuedTask(claimed.id, {
        status: 'failed',
        error: errMsg,
        completedAt: this.nowFn(),
      });
      this.pendingNudge = true;
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.runningTaskBySessionId.clear();
  }
}
