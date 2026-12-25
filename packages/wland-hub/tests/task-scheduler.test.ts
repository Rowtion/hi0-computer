import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { ManagedSessionStore } from '@hi0/managed-agent';
import type { ManagedQueuedTask, ManagedTaskSchedule } from '@hi0/protocol';
import { InputArbiter, isExplicitPrivacyTakeoverActive } from '../src/arbiter.js';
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
  now?: () => number;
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
  };

  schedulerRef = new ManagedTaskScheduler({
    backend,
    isHumanLocked: options.isHumanLocked ?? (() => false),
    acquireAgentControlIfUnlocked: options.acquireAgentControlIfUnlocked ?? (() => true),
    tickIntervalMs: 60_000,
    now: options.now,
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
});
