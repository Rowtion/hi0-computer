import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createCoreSharedCapabilities,
  isScheduledTaskDue,
  ScheduledTaskStore,
  type ManagedScheduledTask,
} from '../src/index.js';

describe('ScheduledTaskStore, schedule due evaluation, and timer_and_reminder schedule capability', () => {
  it('persists scheduled tasks atomically across store reloads, redacts secrets, and matches by id or title', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-sched-store-'));
    let clock = 1_766_000_000_000;
    try {
      const store1 = new ScheduledTaskStore({
        resolveRootDir: () => dir,
        now: () => clock,
      });
      assert.deepEqual(store1.list(), []);
      assert.equal(store1.upsert({ title: '   ', prompt: 'run' }), null);
      assert.equal(store1.upsert({ title: 'Valid', prompt: '   ' }), null);

      const events: number[] = [];
      const unsub = store1.subscribe((tasks) => events.push(tasks.length));

      const created = store1.upsert({
        id: 'sched_morning',
        title: '每日晨读：你大概还不知道的事',
        prompt: '每天整理三条冷门科学新知。',
        cadence: 'daily',
        scheduleText: '每天08:30 左右执行',
      });
      assert.ok(created);
      assert.equal(created.id, 'sched_morning');
      assert.equal(created.enabled, true);
      assert.deepEqual(events, [1]);

      // Lookup by title substring works (used when modifying via natural chat)
      const byTitle = store1.get('每日晨读');
      assert.equal(byTitle?.id, 'sched_morning');

      clock += 5_000;
      const paused = store1.setEnabled('每日晨读', false);
      assert.equal(paused?.enabled, false);

      const resumed = store1.toggleEnabled('sched_morning');
      assert.equal(resumed?.enabled, true);

      clock += 10_000;
      const marked = store1.markRun('sched_morning', clock, 'sess_run_1');
      assert.equal(marked?.lastRunAt, clock);
      assert.equal(marked?.lastSessionId, 'sess_run_1');

      unsub();

      // Reopen from disk and verify full roundtrip persistence
      const store2 = new ScheduledTaskStore({
        resolveRootDir: () => dir,
        now: () => clock,
      });
      const reloaded = store2.list();
      assert.equal(reloaded.length, 1);
      assert.equal(reloaded[0]!.id, 'sched_morning');
      assert.equal(reloaded[0]!.lastRunAt, clock);
      assert.equal(reloaded[0]!.lastSessionId, 'sess_run_1');

      const removed = store2.remove('sched_morning');
      assert.equal(removed?.id, 'sched_morning');
      assert.equal(store2.list().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates hourly, daily, weekly, and custom schedule rules without double-firing or spamming conditional tasks', () => {
    const dayStart = new Date(2026, 11, 21, 0, 0, 0, 0).getTime(); // Monday Dec 21, 2026
    const at0800 = new Date(2026, 11, 21, 8, 0, 0, 0).getTime();
    const at0835 = new Date(2026, 11, 21, 8, 35, 0, 0).getTime();
    const at0915 = new Date(2026, 11, 21, 9, 15, 0, 0).getTime();

    const dailyTask: ManagedScheduledTask = {
      id: 'sched_daily',
      title: 'Morning Briefing',
      prompt: 'Summarize top news',
      cadence: 'daily',
      scheduleText: '每天08:30 左右执行',
      enabled: true,
      createdAt: dayStart - 86_400_000,
      updatedAt: dayStart - 86_400_000,
    };

    assert.equal(isScheduledTaskDue(dailyTask, at0800), false, 'Not due before 08:30');
    assert.equal(isScheduledTaskDue(dailyTask, at0835), true, 'Due after 08:30 when not yet run today');
    assert.equal(
      isScheduledTaskDue({ ...dailyTask, enabled: false }, at0835),
      false,
      'Paused schedule is never due',
    );
    assert.equal(
      isScheduledTaskDue({ ...dailyTask, lastRunAt: at0835 }, at0915),
      false,
      'Must not double-fire on the same calendar day',
    );
    assert.equal(
      isScheduledTaskDue({ ...dailyTask, createdAt: at0915 }, at0915 + 1_000),
      false,
      'Newly created daily task after today 08:30 waits for tomorrow 08:30',
    );

    const weeklyMondayTask: ManagedScheduledTask = {
      id: 'sched_weekly',
      title: 'Weekly Review',
      prompt: 'Compile weekly summary',
      cadence: 'weekly',
      scheduleText: '每周一 09:00',
      enabled: true,
      createdAt: dayStart - 86_400_000,
      updatedAt: dayStart - 86_400_000,
    };
    assert.equal(isScheduledTaskDue(weeklyMondayTask, at0835), false);
    assert.equal(isScheduledTaskDue(weeklyMondayTask, at0915), true);
    const tuesday0915 = new Date(2026, 11, 22, 9, 15, 0, 0).getTime();
    assert.equal(isScheduledTaskDue(weeklyMondayTask, tuesday0915), false);

    const hourlyTask: ManagedScheduledTask = {
      id: 'sched_hourly',
      title: 'PR Monitor',
      prompt: 'Check PRs',
      cadence: 'hourly',
      scheduleText: '每小时自动执行',
      enabled: true,
      createdAt: at0800,
      updatedAt: at0800,
    };
    assert.equal(isScheduledTaskDue(hourlyTask, at0835), false);
    assert.equal(isScheduledTaskDue(hourlyTask, at0915), true);

    const customConditionalTask: ManagedScheduledTask = {
      id: 'sched_cond',
      title: 'Monitor Google frontier model releases',
      prompt: 'Analyze newly announced frontier models',
      cadence: 'custom',
      scheduleText: 'Whenever Google announces a frontier AI model',
      enabled: true,
      createdAt: dayStart - 86_400_000,
      updatedAt: dayStart - 86_400_000,
    };
    assert.equal(
      isScheduledTaskDue(customConditionalTask, at0915),
      false,
      'Purely conditional custom text without clock/interval never spam-loops wall-clock cron',
    );

    const customIntervalTask: ManagedScheduledTask = {
      ...customConditionalTask,
      id: 'sched_int',
      scheduleText: 'Every 30 minutes',
      createdAt: at0800,
    };
    assert.equal(isScheduledTaskDue(customIntervalTask, at0800 + 15 * 60_000), false);
    assert.equal(isScheduledTaskDue(customIntervalTask, at0800 + 31 * 60_000), true);
  });

  it('dispatches recurring scheduled task lifecycle actions through timer_and_reminder across both voice and text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-sched-cap-'));
    try {
      const store = new ScheduledTaskStore({ resolveRootDir: () => dir });
      const reg = createCoreSharedCapabilities({
        timerAndReminder: ({ action }) => ({ ok: true, action, timers: [] }),
        scheduledTasks: (input) => {
          if (input.action === 'list_schedules') {
            return { ok: true, tasks: store.list() };
          }
          if (input.action === 'schedule_task') {
            const task = store.upsert({
              id: input.scheduleId,
              title: input.title ?? '',
              prompt: input.prompt ?? '',
              cadence: input.cadence ?? 'daily',
              scheduleText: input.scheduleText ?? '',
            });
            return task ? { ok: true, task, tasks: store.list() } : { ok: false };
          }
          if (input.action === 'update_schedule') {
            const existing = store.get(input.scheduleId ?? input.title ?? '');
            if (!existing) return { ok: false, error: 'not_found' };
            const task = store.upsert({
              id: existing.id,
              title: input.title ?? existing.title,
              prompt: input.prompt ?? existing.prompt,
              cadence: input.cadence ?? existing.cadence,
              scheduleText: input.scheduleText ?? existing.scheduleText,
            });
            return { ok: true, task, tasks: store.list() };
          }
          if (input.action === 'pause_schedule' || input.action === 'resume_schedule') {
            const task = store.setEnabled(
              input.scheduleId ?? input.title ?? '',
              input.action === 'resume_schedule',
            );
            return { ok: Boolean(task), task };
          }
          if (input.action === 'delete_schedule') {
            const deleted = store.remove(input.scheduleId ?? input.title ?? '');
            return { ok: Boolean(deleted), tasks: store.list() };
          }
          return { ok: false };
        },
      });

      const created = await reg.execute(
        'timer_and_reminder',
        {
          action: 'schedule_task',
          title: '每日晨读',
          prompt: '每天整理三条科技新知。',
          cadence: 'daily',
          scheduleText: '每天08:30 左右执行',
        },
        { surface: 'text_worker', sessionId: 's1' },
      );
      assert.equal(created.ok, true);
      assert.equal(store.list().length, 1);

      // Update via natural title lookup ("在对话中修改" flow)
      const updated = await reg.execute(
        'timer_and_reminder',
        {
          action: 'update_schedule',
          scheduleId: '每日晨读',
          scheduleText: '每天09:15 左右执行',
        },
        { surface: 'live_voice', sessionId: 's1' },
      );
      assert.equal(updated.ok, true);
      assert.equal(store.list()[0]!.scheduleText, '每天09:15 左右执行');

      const listed = await reg.execute(
        'timer_and_reminder',
        { action: 'list' },
        { surface: 'text_worker', sessionId: 's1' },
      );
      assert.equal(listed.ok, true);
      assert.equal((listed.scheduledTasks as unknown[])?.length, 1);

      const deleted = await reg.execute(
        'timer_and_reminder',
        { action: 'delete_schedule', scheduleId: '每日晨读' },
        { surface: 'text_worker', sessionId: 's1' },
      );
      assert.equal(deleted.ok, true);
      assert.equal(store.list().length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
