import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManagedSessionStore, openManagedSqliteDb } from '@hi0/managed-agent';
import type { ManagedQueuedTask, ManagedTaskSchedule } from '@hi0/protocol';
import { InputArbiter, isExplicitPrivacyTakeoverActive } from '../src/arbiter.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
import { createHubServer } from '../src/server.js';
import { ManagedTaskScheduler, type ManagedTaskSchedulerBackend } from '../src/task-scheduler.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-scheduler-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createStoreBackedSchedulerHarness(options: {
  store: ManagedSessionStore;
  runTask: (prompt: string) => Promise<void>;
  isHumanLocked?: () => boolean;
  acquireAgentControlIfUnlocked?: () => boolean;
  tickIntervalMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  logger?: (message: string) => void;
  backendOverrides?: Partial<ManagedTaskSchedulerBackend>;
}) {
  let runningSessionId: string | null = null;
  let schedulerRef: ManagedTaskScheduler | null = null;

  const backend: ManagedTaskSchedulerBackend = {
    listQueuedTasks: (opts) => options.store.listQueuedTasks(opts),
    getQueuedTask: (id) => options.store.getQueuedTask(id),
    enqueueTask: (input) => options.store.enqueueTask(input),
    updateQueuedTask: (id, patch) => options.store.updateQueuedTask(id, patch),
    deleteQueuedTask: (id) => options.store.deleteQueuedTask(id),
    claimNextReadyTask: (now) => options.store.claimNextReadyTask(now),
    hasPendingTaskForSchedule: (scheduleId) => options.store.hasPendingTaskForSchedule(scheduleId),
    listSchedules: (opts) => options.store.listSchedules(opts),
    getSchedule: (id) => options.store.getSchedule(id),
    listDueSchedules: (now) => options.store.listDueSchedules(now),
    createSchedule: (input) => options.store.createSchedule(input),
    updateSchedule: (id, patch) => options.store.updateSchedule(id, patch),
    markScheduleDispatched: (id, info) => options.store.markScheduleDispatched(id, info),
    promoteSchedule: (id, input) => options.store.promoteSchedule(id, input),
    deleteSchedule: (id) => options.store.deleteSchedule(id),
    hasActiveTurn: () => runningSessionId !== null,
    getRunningSessionId: () => runningSessionId,
    getSession: (id) => options.store.getSessionDetail(id),
    createSession: (opts) => {
      const created = options.store.createSession(opts);
      return options.store.getSessionDetail(created.id) ?? { ...created, messages: [] };
    },
    startQueuedTaskTurn: async (sessionId, prompt) => {
      runningSessionId = sessionId;
      void (async () => {
        try {
          await options.runTask(prompt);
        } finally {
          runningSessionId = null;
          schedulerRef?.onTurnFinished({ sessionId, hasRemainingActiveTurns: false });
        }
      })();
    },
    ...options.backendOverrides,
  };

  schedulerRef = new ManagedTaskScheduler({
    backend,
    isHumanLocked: options.isHumanLocked ?? (() => false),
    acquireAgentControlIfUnlocked: options.acquireAgentControlIfUnlocked ?? (() => true),
    tickIntervalMs: options.tickIntervalMs ?? 60_000,
    maxBackoffMs: options.maxBackoffMs,
    now: options.now,
    logger: options.logger,
  });

  return { backend, scheduler: schedulerRef };
}

describe('wland-hub SQLite Priority Queue & Cron Scheduler', () => {
  it('queues concurrent prompt submissions instead of returning 409, dispatches strictly 1 turn at a time in URGENT > HIGH > MEDIUM > LOW + FIFO order, and preserves steer/followup/ask', async () => {
    const baseDataDir = makeTempDir('concurrent-data');
    const workspaceDir = makeTempDir('concurrent-ws');

    const executionOrder: string[] = [];
    let activeTurns = 0;
    let maxConcurrentTurns = 0;
    let releaseFirstTurn: () => void = () => {};
    let firstTurnResolve: () => void = () => {};
    const firstTurnStarted = new Promise<void>((resolve) => {
      firstTurnResolve = resolve;
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          activeTurns += 1;
          maxConcurrentTurns = Math.max(maxConcurrentTurns, activeTurns);
          executionOrder.push(ctx.text);
          if (ctx.text === 'Initial running turn') {
            firstTurnResolve();
            await new Promise<void>((resolve) => {
              releaseFirstTurn = resolve;
            });
          } else {
            await new Promise((r) => setTimeout(r, 15));
          }
          activeTurns -= 1;
          return { text: `done:${ctx.text}` };
        },
        sidecarExecutor: async (ctx) => ({ answer: `sidecar:${ctx.question}` }),
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure provider so managed agent accepts turns
    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        activeProvider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-fixture-priority-queue-0001',
      }),
    });
    assert.equal(cfgRes.status, 200);

    // Create two sessions
    const s1Res = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Session 1', prompt: 'Initial running turn' }),
    });
    assert.equal(s1Res.status, 201);
    const s1Json = (await s1Res.json()) as { session: { id: string } };
    await firstTurnStarted;

    // Interactive steer, followup, and sidecar ask on the active session MUST still work normally
    const steerRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(s1Json.session.id)}/steer`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Check second tab' }),
      },
    );
    assert.equal(steerRes.status, 200);

    const followupRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(s1Json.session.id)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'Summarize at end', mode: 'followup' }),
      },
    );
    assert.equal(followupRes.status, 200);

    const askRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(s1Json.session.id)}/prompt`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ text: 'What are you doing?', mode: 'ask' }),
      },
    );
    assert.equal(askRes.status, 200);

    // Submitting new prompt turns while s1 is running must NOT return 409 — they enqueue!
    const s2Res = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Session 2' }),
    });
    const s2Json = (await s2Res.json()) as { session: { id: string } };

    const submitQueued = async (text: string, priority: string) => {
      const res = await fetch(
        `${hub.url}/api/managed/sessions/${encodeURIComponent(s2Json.session.id)}/prompt`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ text, mode: 'prompt', priority }),
        },
      );
      assert.notEqual(res.status, 409, `Expected queued response, not 409, for ${text}`);
      const json = (await res.json()) as { ok: boolean; queued?: boolean; task?: ManagedQueuedTask };
      assert.equal(json.ok, true);
      assert.equal(json.queued, true);
      assert.equal(json.task?.priority, priority);
    };

    await submitQueued('LOW task', 'LOW');
    await submitQueued('MEDIUM 1', 'MEDIUM');
    await submitQueued('MEDIUM 2', 'MEDIUM');
    await submitQueued('HIGH task', 'HIGH');
    await submitQueued('URGENT task', 'URGENT');

    // Release first turn -> followup finishes on Session 1, then queued tasks dispatch in priority + FIFO order
    releaseFirstTurn();

    await waitForCondition(() => executionOrder.length === 7, 8_000, 'all 7 turns to execute');
    assert.equal(maxConcurrentTurns, 1, 'Never run more than one desktop turn concurrently');
    assert.deepEqual(executionOrder, [
      'Initial running turn',
      'Summarize at end',
      'URGENT task',
      'HIGH task',
      'MEDIUM 1',
      'MEDIUM 2',
      'LOW task',
    ]);
  });

  it('respects explicit human desktop lock and dispatches waiting queued tasks once lock clears', async () => {
    const dataDir = makeTempDir('human-lock');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });
    const arbiter = new InputArbiter();
    arbiter.takeover('human-operator', { locked: true });

    const ranPrompts: string[] = [];
    const { scheduler } = createStoreBackedSchedulerHarness({
      store,
      runTask: async (prompt) => {
        ranPrompts.push(prompt);
      },
      isHumanLocked: () => isExplicitPrivacyTakeoverActive(arbiter),
      acquireAgentControlIfUnlocked: () => {
        const snap = arbiter.getSnapshot();
        if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
          arbiter.handback(snap.controllerClientId ?? 'human-operator', { clearClipboard: false });
          return true;
        }
        return snap.state === 'AGENT_CONTROL';
      },
    });
    closers.push(() => {
      scheduler.close();
      store.close();
    });

    const task = store.enqueueTask({
      title: 'Unattended report',
      prompt: 'Generate nightly report',
      priority: 'HIGH',
    });

    // Tick while human lock is active -> must NOT dispatch
    await scheduler.tick();
    assert.equal(isExplicitPrivacyTakeoverActive(arbiter), true);
    assert.equal(ranPrompts.length, 0);
    assert.equal(store.getQueuedTask(task.id)?.status, 'queued');

    // Human releases control -> scheduler dispatches waiting task
    arbiter.handback('human-operator');
    assert.equal(isExplicitPrivacyTakeoverActive(arbiter), false);
    await scheduler.tick();

    await waitForCondition(() => ranPrompts.length === 1, 5_000, 'queued task after unlock');
    assert.deepEqual(ranPrompts, ['Generate nightly report']);
    assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
  });

  it('promotes one-shot and recurring cron schedules, coalesces missed runs after extended downtime, and supports skip policy', async () => {
    const dataDir = makeTempDir('misfire');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });
    const fakeNow = Date.UTC(2026, 0, 10, 12, 0, 0);
    const ranPrompts: string[] = [];

    const { scheduler } = createStoreBackedSchedulerHarness({
      store,
      runTask: async (prompt) => {
        ranPrompts.push(prompt);
        await new Promise((r) => setTimeout(r, 10));
      },
      now: () => fakeNow,
    });
    closers.push(() => {
      scheduler.close();
      store.close();
    });

    // Hourly cron with coalesce policy whose nextRunAt was 10 hours ago (extended downtime!)
    const coalesceSched = store.createSchedule({
      title: 'Hourly Coalesce',
      prompt: 'Coalesced hourly job',
      priority: 'HIGH',
      scheduleType: 'cron',
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      misfirePolicy: 'coalesce',
      nextRunAt: fakeNow - 10 * 3_600_000,
    });

    // Hourly cron with skip policy whose nextRunAt was 10 hours ago -> should skip without enqueuing
    const skipSched = store.createSchedule({
      title: 'Hourly Skip',
      prompt: 'Skipped hourly job',
      priority: 'MEDIUM',
      scheduleType: 'cron',
      cronExpression: '0 * * * *',
      timezone: 'UTC',
      misfirePolicy: 'skip',
      nextRunAt: fakeNow - 10 * 3_600_000,
    });

    // One-shot schedule due now
    const onceSched = store.createSchedule({
      title: 'One-shot',
      prompt: 'One-shot job',
      priority: 'LOW',
      scheduleType: 'once',
      scheduledFor: fakeNow - 1_000,
      nextRunAt: fakeNow - 1_000,
      misfirePolicy: 'coalesce',
    });

    await scheduler.tick(fakeNow);

    // Verify nextRunAt for both cron schedules advanced strictly into the future (> fakeNow)
    const updatedCoalesce = store.getSchedule(coalesceSched.id);
    assert.ok(updatedCoalesce?.nextRunAt && updatedCoalesce.nextRunAt > fakeNow);
    assert.equal(updatedCoalesce?.runCount, 1);

    const updatedSkip = store.getSchedule(skipSched.id);
    assert.ok(updatedSkip?.nextRunAt && updatedSkip.nextRunAt > fakeNow);
    assert.equal(updatedSkip?.runCount, 0);

    const updatedOnce = store.getSchedule(onceSched.id);
    assert.equal(updatedOnce?.status, 'completed');
    assert.equal(updatedOnce?.nextRunAt, null);

    // Wait for both promoted tasks to finish in priority order (HIGH before LOW, and only 1 coalesced run)
    await waitForCondition(() => ranPrompts.length === 2, 5_000, 'promoted tasks to finish');
    assert.deepEqual(ranPrompts, ['Coalesced hourly job', 'One-shot job']);
  });

  it('survives hub restart with SQLite persistence and dispatches persisted queued tasks after reopen', async () => {
    const dataDir = makeTempDir('restart');
    const dbPath = join(dataDir, 'managed-agent.sqlite');

    // Boot 1: enqueue a task while human lock blocks dispatch, then shut down
    const store1 = new ManagedSessionStore({ dbPath });
    const h1 = createStoreBackedSchedulerHarness({
      store: store1,
      runTask: async () => {},
      isHumanLocked: () => true,
    });
    const persistedTask = store1.enqueueTask({
      title: 'Survive restart',
      prompt: 'Run after hub reboot',
      priority: 'URGENT',
    });
    await h1.scheduler.tick();
    assert.equal(store1.getQueuedTask(persistedTask.id)?.status, 'queued');
    h1.scheduler.close();
    store1.close();

    // Boot 2: reopen SQLite DB without human lock -> persisted task dispatches automatically
    const store2 = new ManagedSessionStore({ dbPath });
    const ranInBoot2: string[] = [];
    const h2 = createStoreBackedSchedulerHarness({
      store: store2,
      runTask: async (prompt) => {
        ranInBoot2.push(prompt);
      },
    });
    closers.push(() => {
      h2.scheduler.close();
      store2.close();
    });

    await waitForCondition(() => ranInBoot2.length === 1, 5_000, 'persisted task after restart');
    assert.deepEqual(ranInBoot2, ['Run after hub reboot']);
    const after = store2.getQueuedTask(persistedTask.id);
    assert.equal(after?.status, 'completed');
  });

  it('exposes /api/managed/queue and /api/managed/schedules REST endpoints with Hub auth', async () => {
    const baseDataDir = makeTempDir('http-data');
    const workspaceDir = makeTempDir('http-ws');
    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Unauthenticated request -> 401
    const unauth = await fetch(`${hub.url}/api/managed/queue`);
    assert.equal(unauth.status, 401);

    // Enqueue a paused task via POST /api/managed/queue
    const createTaskRes = await fetch(`${hub.url}/api/managed/queue`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'API Queue Task',
        prompt: 'Check dashboard metrics',
        priority: 'LOW',
        status: 'paused',
      }),
    });
    assert.equal(createTaskRes.status, 201);
    const createdTaskJson = (await createTaskRes.json()) as { ok: boolean; task: ManagedQueuedTask };
    assert.equal(createdTaskJson.ok, true);
    assert.equal(createdTaskJson.task.priority, 'LOW');
    assert.equal(createdTaskJson.task.status, 'paused');

    // Reprioritize via PATCH /api/managed/queue/:id
    const patchTaskRes = await fetch(
      `${hub.url}/api/managed/queue/${encodeURIComponent(createdTaskJson.task.id)}`,
      {
        method: 'PATCH',
        headers: authHeaders,
        body: JSON.stringify({ priority: 'URGENT' }),
      },
    );
    assert.equal(patchTaskRes.status, 200);
    const patchedTaskJson = (await patchTaskRes.json()) as { ok: boolean; task: ManagedQueuedTask };
    assert.equal(patchedTaskJson.task.priority, 'URGENT');

    // Cancel via POST /api/managed/queue/:id/cancel
    const cancelTaskRes = await fetch(
      `${hub.url}/api/managed/queue/${encodeURIComponent(createdTaskJson.task.id)}/cancel`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(cancelTaskRes.status, 200);
    const cancelledJson = (await cancelTaskRes.json()) as { ok: boolean; task: ManagedQueuedTask };
    assert.equal(cancelledJson.task.status, 'cancelled');

    // Create recurring cron schedule via POST /api/managed/schedules
    const createSchedRes = await fetch(`${hub.url}/api/managed/schedules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Weekday Morning Check',
        prompt: 'Check build pipeline',
        priority: 'HIGH',
        scheduleType: 'cron',
        cronExpression: '0 8 * * 1-5',
        timezone: 'America/New_York',
      }),
    });
    assert.equal(createSchedRes.status, 201);
    const createdSchedJson = (await createSchedRes.json()) as {
      ok: boolean;
      schedule: ManagedTaskSchedule;
    };
    assert.equal(createdSchedJson.schedule.cronExpression, '0 8 * * 1-5');
    assert.equal(createdSchedJson.schedule.timezone, 'America/New_York');
    assert.ok(createdSchedJson.schedule.nextRunAt && createdSchedJson.schedule.nextRunAt > Date.now());

    // Pause then resume schedule
    const pauseSchedRes = await fetch(
      `${hub.url}/api/managed/schedules/${encodeURIComponent(createdSchedJson.schedule.id)}/pause`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(pauseSchedRes.status, 200);
    assert.equal(
      ((await pauseSchedRes.json()) as { schedule: ManagedTaskSchedule }).schedule.status,
      'paused',
    );

    const resumeSchedRes = await fetch(
      `${hub.url}/api/managed/schedules/${encodeURIComponent(createdSchedJson.schedule.id)}/resume`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(resumeSchedRes.status, 200);
    assert.equal(
      ((await resumeSchedRes.json()) as { schedule: ManagedTaskSchedule }).schedule.status,
      'active',
    );

    // Invalid cron expression returns 400
    const badCronRes = await fetch(`${hub.url}/api/managed/schedules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        prompt: 'Bad cron',
        scheduleType: 'cron',
        cronExpression: 'not a cron',
      }),
    });
    assert.equal(badCronRes.status, 400);

    // GET /api/managed/queue returns full snapshot
    const snapRes = await fetch(`${hub.url}/api/managed/queue`, { headers: authHeaders });
    assert.equal(snapRes.status, 200);
    const snapJson = (await snapRes.json()) as {
      ok: boolean;
      tasks: ManagedQueuedTask[];
      schedules: ManagedTaskSchedule[];
      blockedByHumanLock: boolean;
    };
    assert.equal(snapJson.ok, true);
    assert.equal(snapJson.tasks.length, 1);
    assert.equal(snapJson.schedules.length, 1);

    // Delete schedule & task
    const delSchedRes = await fetch(
      `${hub.url}/api/managed/schedules/${encodeURIComponent(createdSchedJson.schedule.id)}`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(delSchedRes.status, 200);

    const delTaskRes = await fetch(
      `${hub.url}/api/managed/queue/${encodeURIComponent(createdTaskJson.task.id)}`,
      { method: 'DELETE', headers: authHeaders },
    );
    assert.equal(delTaskRes.status, 200);
  });

  it('catches tick errors from listDueSchedules, claimNextReadyTask, and dispatchNextReadyTask with zero unhandledRejection events and bounded exponential backoff', async () => {
    const dataDir = makeTempDir('tick-faults');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    closers.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    let failMode: 'listDue' | 'claim' | 'hasActiveTurn' | 'none' = 'listDue';
    const { scheduler } = createStoreBackedSchedulerHarness({
      store,
      runTask: async () => {},
      tickIntervalMs: 50,
      maxBackoffMs: 250,
      logger: (msg) => logs.push(msg),
      backendOverrides: {
        listDueSchedules: (now) => {
          if (failMode === 'listDue') throw new Error('SQLITE_BUSY: listDueSchedules');
          return store.listDueSchedules(now);
        },
        claimNextReadyTask: (now) => {
          if (failMode === 'claim') throw new Error('SQLITE_IOERR: claimNextReadyTask');
          return store.claimNextReadyTask(now);
        },
        hasActiveTurn: () => {
          if (failMode === 'hasActiveTurn') throw new Error('Backend state error in dispatch');
          return false;
        },
      },
    });
    closers.push(() => {
      scheduler.close();
      store.close();
    });

    // Wait for initial microtask startup tick to fail under 'listDue'
    await waitForCondition(() => logs.length >= 1, 2_000, 'initial failing startup tick');
    assert.equal(scheduler.getCurrentTickDelayMs(), 100);

    // Consecutive failures increase backoff up to bounded cap (100 -> 200 -> 250 -> 250)
    failMode = 'claim';
    await scheduler.tick();
    assert.equal(scheduler.getCurrentTickDelayMs(), 200);

    failMode = 'hasActiveTurn';
    await scheduler.tick();
    assert.equal(scheduler.getCurrentTickDelayMs(), 250);

    await scheduler.tick();
    assert.equal(scheduler.getCurrentTickDelayMs(), 250);

    // Healthy tick immediately restores normal tickIntervalMs (50ms)
    failMode = 'none';
    await scheduler.tick();
    assert.equal(scheduler.getCurrentTickDelayMs(), 50);

    // Flush microtasks/timers briefly and confirm zero unhandled rejections
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, 'Expected zero unhandledRejection events');
    assert.ok(
      logs.some((l) => l.includes('[hi0-hub][emitter-error]') && l.includes('SQLITE_BUSY')),
      'Expected structured emitter error log for listDueSchedules failure',
    );
    assert.ok(
      logs.some((l) => l.includes('[hi0-hub][emitter-error]') && l.includes('SQLITE_IOERR')),
      'Expected structured emitter error log for claimNextReadyTask failure',
    );
  });

  it('isolates per-schedule promotion errors so healthy due schedules still promote on the same tick', async () => {
    const dataDir = makeTempDir('sched-isolation');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });
    const fakeNow = Date.UTC(2026, 3, 1, 9, 0, 0);
    const logs: string[] = [];

    const badSched = store.createSchedule({
      title: 'Failing Schedule',
      prompt: 'Fail on promote',
      priority: 'HIGH',
      scheduleType: 'once',
      scheduledFor: fakeNow - 2_000,
    });
    const goodSched = store.createSchedule({
      title: 'Healthy Schedule',
      prompt: 'Run healthy job',
      priority: 'MEDIUM',
      scheduleType: 'once',
      scheduledFor: fakeNow - 1_000,
    });

    const ranPrompts: string[] = [];
    const { scheduler } = createStoreBackedSchedulerHarness({
      store,
      runTask: async (prompt) => {
        ranPrompts.push(prompt);
      },
      now: () => fakeNow,
      logger: (msg) => logs.push(msg),
      backendOverrides: {
        promoteSchedule: (scheduleId, input) => {
          if (scheduleId === badSched.id) {
            throw new Error('Injected schedule promotion error');
          }
          return store.promoteSchedule(scheduleId, input);
        },
      },
    });
    closers.push(() => {
      scheduler.close();
      store.close();
    });

    await waitForCondition(() => ranPrompts.length === 1, 5_000, 'healthy schedule to dispatch');
    assert.deepEqual(ranPrompts, ['Run healthy job']);
    assert.equal(store.getSchedule(goodSched.id)?.status, 'completed');
    assert.equal(store.getSchedule(badSched.id)?.status, 'active');
    assert.ok(
      logs.some((l) => l.includes('promoteDueSchedules') && l.includes(badSched.id)),
      'Expected structured error log identifying failing schedule',
    );
  });

  it('recovers from pre-launch errors in acquireAgentControlIfUnlocked, createSession, updateQueuedTask, markScheduleDispatched, and secondary recovery failures without stranding tasks', async () => {
    const dataDir = makeTempDir('dispatch-recovery');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });
    const logs: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    closers.push(() => {
      process.off('unhandledRejection', onUnhandled);
    });

    const ranPrompts: string[] = [];
    let failAcquireOnce = true;
    let failCreateSessionOnce = true;
    let failSessionBindUpdateOnce = true;
    let failMarkSchedOnce = true;

    const sched = store.createSchedule({
      title: 'Linked Schedule',
      prompt: 'Scheduled work',
      priority: 'LOW',
      scheduleType: 'once',
      scheduledFor: Date.now() + 60_000,
    });

    const t1 = store.enqueueTask({ prompt: 'Task 1 (acquire fails)', priority: 'URGENT' });
    const t2 = store.enqueueTask({ prompt: 'Task 2 (createSession fails)', priority: 'HIGH' });
    const t3 = store.enqueueTask({ prompt: 'Task 3 (updateQueuedTask fails)', priority: 'MEDIUM' });
    const t4 = store.enqueueTask({
      prompt: 'Task 4 (markScheduleDispatched fails)',
      priority: 'LOW',
      scheduleId: sched.id,
    });
    const t5 = store.enqueueTask({ prompt: 'Task 5 (healthy)', priority: 'LOW' });

    const { scheduler } = createStoreBackedSchedulerHarness({
      store,
      runTask: async (prompt) => {
        ranPrompts.push(prompt);
      },
      logger: (msg) => logs.push(msg),
      acquireAgentControlIfUnlocked: () => {
        if (failAcquireOnce) {
          failAcquireOnce = false;
          throw new Error('arbiter control error');
        }
        return true;
      },
      backendOverrides: {
        createSession: (opts) => {
          if (failCreateSessionOnce) {
            failCreateSessionOnce = false;
            throw new Error('session creation error');
          }
          const created = store.createSession(opts);
          return store.getSessionDetail(created.id) ?? { ...created, messages: [] };
        },
        updateQueuedTask: (taskId, patch) => {
          if (failSessionBindUpdateOnce && taskId === t3.id && patch.sessionId) {
            failSessionBindUpdateOnce = false;
            throw new Error('task sessionId bind error');
          }
          return store.updateQueuedTask(taskId, patch);
        },
        markScheduleDispatched: (scheduleId, info) => {
          if (failMarkSchedOnce && scheduleId === sched.id) {
            failMarkSchedOnce = false;
            throw new Error('schedule dispatch update error');
          }
          return store.markScheduleDispatched(scheduleId, info);
        },
      },
    });
    closers.push(() => {
      scheduler.close();
      store.close();
    });

    await waitForCondition(() => ranPrompts.length === 1, 5_000, 'healthy Task 5 to dispatch');
    assert.deepEqual(ranPrompts, ['Task 5 (healthy)']);

    assert.equal(store.getQueuedTask(t1.id)?.status, 'failed');
    assert.match(store.getQueuedTask(t1.id)?.error ?? '', /arbiter control error/);
    assert.equal(store.getQueuedTask(t2.id)?.status, 'failed');
    assert.match(store.getQueuedTask(t2.id)?.error ?? '', /session creation error/);
    assert.equal(store.getQueuedTask(t3.id)?.status, 'failed');
    assert.match(store.getQueuedTask(t3.id)?.error ?? '', /task sessionId bind error/);
    assert.equal(store.getQueuedTask(t4.id)?.status, 'failed');
    assert.match(store.getQueuedTask(t4.id)?.error ?? '', /schedule dispatch update error/);
    assert.equal(store.getQueuedTask(t5.id)?.status, 'completed');

    // Secondary recovery failure: updateQueuedTask throws inside catch block -> logs secondary error, zero unhandledRejection
    let failRecovery = true;
    const t6 = store.enqueueTask({ prompt: 'Task 6 (recovery also fails)', priority: 'URGENT' });
    const h2 = createStoreBackedSchedulerHarness({
      store,
      runTask: async () => {},
      logger: (msg) => logs.push(msg),
      backendOverrides: {
        createSession: () => {
          throw new Error('primary dispatch error');
        },
        updateQueuedTask: (taskId, patch) => {
          if (failRecovery && taskId === t6.id && patch.status === 'failed') {
            failRecovery = false;
            throw new Error('secondary recovery DB error');
          }
          return store.updateQueuedTask(taskId, patch);
        },
      },
    });
    closers.push(() => h2.scheduler.close());

    await waitForCondition(
      () => logs.some((l) => l.includes('dispatchNextReadyTask.recovery')),
      2_000,
      'secondary recovery log',
    );
    assert.equal(unhandled.length, 0);
  });

  it('releases activeTurnSessions in durable backend startQueuedTaskTurn on appendMessage and updateSession failures so subsequent tasks dispatch', async () => {
    const dataDir = makeTempDir('durable-turn-lock');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('durable-turn-ws');

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath },
    );
    closers.push(() => backend.close());

    backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-fixture-lock-release-0001',
    });

    const session1 = backend.createSession({ title: 'Session 1' });
    const session2 = backend.createSession({ title: 'Session 2' });

    const sideDb = openManagedSqliteDb(dbPath);
    closers.push(() => sideDb.close());

    // 1. Inject deleted-session / write error during store.appendMessage()
    sideDb.exec(`
      CREATE TRIGGER fail_append_message_s1
      BEFORE INSERT ON managed_messages
      WHEN NEW.session_id = '${session1.id}'
      BEGIN
        SELECT RAISE(ABORT, 'Session not found (deleted concurrently)');
      END;
    `);

    await assert.rejects(
      () => backend.startQueuedTaskTurn!(session1.id, 'Prompt 1'),
      /Session not found/,
    );
    assert.equal(backend.hasActiveTurn!(), false, 'activeTurnSessions must be released after appendMessage error');
    assert.equal(backend.getRunningSessionId!(), null);

    // 2. Drop message trigger, inject failure during store.updateSession()
    sideDb.exec('DROP TRIGGER fail_append_message_s1;');
    sideDb.exec(`
      CREATE TRIGGER fail_update_session_s1
      BEFORE UPDATE ON managed_sessions
      WHEN NEW.id = '${session1.id}' AND NEW.status = 'running'
      BEGIN
        SELECT RAISE(ABORT, 'SQLITE_BUSY: updateSession failed');
      END;
    `);

    await assert.rejects(
      () => backend.startQueuedTaskTurn!(session1.id, 'Prompt 2'),
      /updateSession failed/,
    );
    assert.equal(backend.hasActiveTurn!(), false, 'activeTurnSessions must be released after updateSession error');
    assert.equal(backend.getRunningSessionId!(), null);

    // 3. Clean up trigger and verify scheduler can dispatch subsequent queued task on session2
    sideDb.exec('DROP TRIGGER fail_update_session_s1;');
    const dispatched: string[] = [];
    const scheduler = new ManagedTaskScheduler({
      backend: {
        ...(backend as unknown as ManagedTaskSchedulerBackend),
        startQueuedTaskTurn: async (sid, prompt) => {
          dispatched.push(`${sid}:${prompt}`);
          scheduler.onTurnFinished({ sessionId: sid, hasRemainingActiveTurns: false });
        },
      },
      isHumanLocked: () => false,
      acquireAgentControlIfUnlocked: () => true,
      tickIntervalMs: 60_000,
    });
    closers.push(() => scheduler.close());

    const task = backend.enqueueTask!({
      sessionId: session2.id,
      prompt: 'Subsequent healthy task',
      priority: 'URGENT',
    });
    await scheduler.tick();
    assert.deepEqual(dispatched, [`${session2.id}:Subsequent healthy task`]);
    assert.equal(backend.getQueuedTask!(task.id)?.status, 'completed');
  });

  it('dispatches up to 3 distinct virtual task desktops concurrently, queues the 4th until a slot frees, and never double-dispatches the same session', async () => {
    const dataDir = makeTempDir('multi-desktop-concurrency');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const store = new ManagedSessionStore({ dbPath });

    const activeSessions = new Set<string>();
    const releases = new Map<string, () => void>();
    const startedPrompts: string[] = [];
    let maxConcurrent = 0;
    let schedulerRef: ManagedTaskScheduler | null = null;

    const s1 = store.createSession({ title: 'Desktop 1', sessionKind: 'task' });
    const s2 = store.createSession({ title: 'Desktop 2', sessionKind: 'task' });
    const s3 = store.createSession({ title: 'Desktop 3', sessionKind: 'task' });
    const s4 = store.createSession({ title: 'Desktop 4', sessionKind: 'task' });

    const backend: ManagedTaskSchedulerBackend = {
      listQueuedTasks: (opts) => store.listQueuedTasks(opts),
      getQueuedTask: (id) => store.getQueuedTask(id),
      enqueueTask: (input) => store.enqueueTask(input),
      updateQueuedTask: (id, patch) => store.updateQueuedTask(id, patch),
      deleteQueuedTask: (id) => store.deleteQueuedTask(id),
      claimNextReadyTask: (now, opts) => store.claimNextReadyTask(now, opts),
      hasPendingTaskForSchedule: (scheduleId) => store.hasPendingTaskForSchedule(scheduleId),
      listSchedules: (opts) => store.listSchedules(opts),
      getSchedule: (id) => store.getSchedule(id),
      listDueSchedules: (now) => store.listDueSchedules(now),
      createSchedule: (input) => store.createSchedule(input),
      updateSchedule: (id, patch) => store.updateSchedule(id, patch),
      markScheduleDispatched: (id, info) => store.markScheduleDispatched(id, info),
      promoteSchedule: (id, input) => store.promoteSchedule(id, input),
      deleteSchedule: (id) => store.deleteSchedule(id),
      hasActiveTurn: () => activeSessions.size > 0,
      getRunningSessionId: () => activeSessions.values().next().value ?? null,
      getActiveTaskSessionCount: () => activeSessions.size,
      getMaxConcurrentTaskDesktops: () => 3,
      isSessionActive: (sid) => activeSessions.has(sid),
      listActiveSessionIds: () => Array.from(activeSessions),
      getSession: (id) => store.getSessionDetail(id),
      createSession: (opts) => {
        const created = store.createSession(opts);
        return store.getSessionDetail(created.id) ?? { ...created, messages: [] };
      },
      startQueuedTaskTurn: async (sessionId, prompt) => {
        assert.equal(
          activeSessions.has(sessionId),
          false,
          `Must never double-dispatch active session ${sessionId}`,
        );
        activeSessions.add(sessionId);
        maxConcurrent = Math.max(maxConcurrent, activeSessions.size);
        startedPrompts.push(prompt);
        void new Promise<void>((resolve) => {
          releases.set(prompt, resolve);
        }).then(() => {
          activeSessions.delete(sessionId);
          schedulerRef?.onTurnFinished({
            sessionId,
            hasRemainingActiveTurns: activeSessions.size > 0,
          });
        });
      },
    };

    schedulerRef = new ManagedTaskScheduler({
      backend,
      isHumanLocked: () => false,
      acquireAgentControlIfUnlocked: () => true,
      tickIntervalMs: 60_000,
    });
    closers.push(() => {
      schedulerRef?.close();
      store.close();
    });

    // Enqueue 4 distinct desktop tasks + 1 URGENT second task on s1 (should wait for s1, not starve s2/s3)
    const t1 = store.enqueueTask({ sessionId: s1.id, prompt: 'D1-first', priority: 'URGENT' });
    store.enqueueTask({ sessionId: s1.id, prompt: 'D1-second', priority: 'URGENT' });
    const t2 = store.enqueueTask({ sessionId: s2.id, prompt: 'D2-first', priority: 'HIGH' });
    const t3 = store.enqueueTask({ sessionId: s3.id, prompt: 'D3-first', priority: 'MEDIUM' });
    const t4 = store.enqueueTask({ sessionId: s4.id, prompt: 'D4-first', priority: 'LOW' });

    await schedulerRef.tick();

    // Exactly 3 distinct desktops (s1, s2, s3) should be active simultaneously; s4 & D1-second remain queued
    assert.equal(activeSessions.size, 3);
    assert.equal(maxConcurrent, 3);
    assert.deepEqual(startedPrompts, ['D1-first', 'D2-first', 'D3-first']);
    assert.equal(store.getQueuedTask(t1.id)?.status, 'running');
    assert.equal(store.getQueuedTask(t2.id)?.status, 'running');
    assert.equal(store.getQueuedTask(t3.id)?.status, 'running');
    assert.equal(store.getQueuedTask(t4.id)?.status, 'queued');

    // Finish D1-first -> freed slot should immediately promote D1-second (URGENT on now-free s1)
    releases.get('D1-first')?.();
    await waitForCondition(() => startedPrompts.includes('D1-second'), 3_000, 'D1-second promotion');
    assert.equal(activeSessions.size, 3);
    assert.equal(store.getQueuedTask(t4.id)?.status, 'queued');

    // Finish D2-first -> freed slot should immediately promote D4-first
    releases.get('D2-first')?.();
    await waitForCondition(() => startedPrompts.includes('D4-first'), 3_000, 'D4-first promotion');
    assert.equal(activeSessions.size, 3);

    // Finish remaining tasks cleanly
    releases.get('D3-first')?.();
    releases.get('D1-second')?.();
    releases.get('D4-first')?.();
    await waitForCondition(() => activeSessions.size === 0, 3_000, 'all tasks drained');
    assert.equal(maxConcurrent, 3);
  });
});
