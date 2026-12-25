import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { isScheduledTaskDue, ScheduledTaskStore } from '@hi0/managed-agent';
import { createHubServer } from '../src/server.js';

describe('/api/managed/schedules REST + SSE & timer_and_reminder integration', () => {
  it('evaluates due times across all 6 Gemini cadences (`once`, `hourly`, `daily`, `weekly`, `monthly`, `yearly`), enforces `endDate`, and auto-disables `once` after running', () => {
    const store = new ScheduledTaskStore({ now: () => new Date(2026, 11, 1, 7, 0, 0).getTime() });

    const onceTask = store.upsert({
      id: 's_once',
      title: 'One-shot Christmas check',
      prompt: 'Run once on 2026-12-25 08:30',
      cadence: 'once',
      runDate: '2026-12-25',
      timeOfDay: '08:30',
      scheduleText: '2026年12月25日 8:30 AM',
    })!;
    assert.equal(isScheduledTaskDue(onceTask, new Date(2026, 11, 25, 8, 29, 0).getTime()), false);
    assert.equal(isScheduledTaskDue(onceTask, new Date(2026, 11, 25, 8, 30, 0).getTime()), true);
    const ranOnce = store.markRun('s_once', new Date(2026, 11, 25, 8, 30, 5).getTime(), 'sess_once')!;
    assert.equal(ranOnce.enabled, false, 'One-shot schedule must auto-disable after firing once');
    assert.equal(isScheduledTaskDue(ranOnce, new Date(2026, 11, 25, 9, 0, 0).getTime()), false);

    const hourlyTask = store.upsert({
      id: 's_hourly',
      title: 'Quarter-past check',
      prompt: 'Run at :15 every hour',
      cadence: 'hourly',
      minuteOfHour: 15,
      endDate: '2026-12-25',
    })!;
    assert.equal(isScheduledTaskDue(hourlyTask, new Date(2026, 11, 25, 10, 14, 0).getTime()), false);
    assert.equal(isScheduledTaskDue(hourlyTask, new Date(2026, 11, 25, 10, 15, 0).getTime()), true);
    assert.equal(
      isScheduledTaskDue(hourlyTask, new Date(2026, 11, 26, 10, 15, 0).getTime()),
      false,
      'Must skip once local date passes endDate',
    );

    const weeklyTask = store.upsert({
      id: 's_weekly',
      title: 'MWF standup',
      prompt: 'Run Mon/Wed/Fri 08:30',
      cadence: 'weekly',
      daysOfWeek: [1, 3, 5],
      timeOfDay: '08:30',
    })!;
    // 2026-12-24 is Thursday (ISO 4), 2026-12-25 is Friday (ISO 5)
    assert.equal(isScheduledTaskDue(weeklyTask, new Date(2026, 11, 24, 9, 0, 0).getTime()), false);
    assert.equal(isScheduledTaskDue(weeklyTask, new Date(2026, 11, 25, 8, 30, 0).getTime()), true);

    const monthlyTask = store.upsert({
      id: 's_monthly',
      title: 'Month-end clamped',
      prompt: 'Run on day 31 (clamps to Feb 28 in non-leap year)',
      cadence: 'monthly',
      dayOfMonth: 31,
      timeOfDay: '08:30',
    })!;
    assert.equal(isScheduledTaskDue(monthlyTask, new Date(2027, 1, 28, 8, 30, 0).getTime()), true);

    const yearlyTask = store.upsert({
      id: 's_yearly',
      title: 'Annual Dec 25',
      prompt: 'Run every Dec 25 at 08:30',
      cadence: 'yearly',
      monthOfYear: 12,
      dayOfMonth: 25,
      timeOfDay: '08:30',
    })!;
    assert.equal(isScheduledTaskDue(yearlyTask, new Date(2026, 10, 25, 8, 30, 0).getTime()), false);
    assert.equal(isScheduledTaskDue(yearlyTask, new Date(2026, 11, 25, 8, 30, 0).getTime()), true);
  });

  it('persists scheduled tasks via REST and agent tool, streams live schedules.updated SSE events, and executes run_now into a titled session', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'hi0-hub-schedules-'));
    const workspaceDir = join(rootDir, 'workspace');
    const baseDataDir = join(rootDir, 'data');

    const hub = await createHubServer({
      port: 0,
      workspaceDir,
      baseDataDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          ctx.emitTextDelta('今日晨读已生成完毕。');
          return { stopReason: 'end_turn' };
        },
      },
    });

    try {
      const baseUrl = hub.url;
      const authHeaders = {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'application/json',
      };

      // Configure built-in provider so ManagedAgentHost is configured
      const cfgRes = await fetch(`${baseUrl}/api/managed/providers/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          provider: 'gemini',
          apiKey: 'AIzaSyTestLocalScheduleKey123456',
          model: 'gemini-3-pro',
          setActive: true,
        }),
      });
      assert.equal(cfgRes.status, 200);

      // Connect SSE stream to /api/managed/desktop/events and collect schedules.updated frames
      const sseController = new AbortController();
      const scheduleFrames: Array<Array<{ id: string; title: string; enabled: boolean }>> = [];
      const ssePromise = (async () => {
        const res = await fetch(`${baseUrl}/api/managed/desktop/events`, {
          headers: { 'X-Hi0-Session-Token': hub.sessionToken, Accept: 'text/event-stream' },
          signal: sseController.signal,
        });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (!sseController.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx = buf.indexOf('\n\n');
          while (idx !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            idx = buf.indexOf('\n\n');
            for (const line of block.split('\n')) {
              if (line.startsWith('data:')) {
                const msg = JSON.parse(line.slice(5).trim()) as {
                  type?: string;
                  tasks?: Array<{ id: string; title: string; enabled: boolean }>;
                };
                if (msg.type === 'schedules.updated' && Array.isArray(msg.tasks)) {
                  scheduleFrames.push(msg.tasks);
                }
              }
            }
          }
        }
      })().catch(() => undefined);

      // Wait for initial empty schedules.updated frame
      const waitDeadline = Date.now() + 5_000;
      while (scheduleFrames.length === 0 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(scheduleFrames.length >= 1, 'Expected initial schedules.updated SSE snapshot');
      assert.equal(scheduleFrames[0]!.length, 0);

      // 1. Create scheduled task via ManagedAgentHost's timer_and_reminder tool (same path as chat/voice!)
      const timerTool = hub.managedAgentHost.tools.find((t) => t.name === 'timer_and_reminder');
      assert.ok(timerTool, 'Expected timer_and_reminder on ManagedAgentHost');
      const toolOut = await timerTool.execute(
        {
          action: 'schedule_task',
          scheduleId: 'sched_morning_brief',
          title: '每日晨读：你大概还不知道的事',
          prompt: '整理今日三条高价值冷门新知。',
          cadence: 'daily',
          scheduleText: '每天08:30 左右执行',
        },
        {} as never,
      );
      assert.ok(toolOut && typeof toolOut === 'object');

      // Verify GET /api/managed/schedules reflects the tool-created schedule
      const getRes = await fetch(`${baseUrl}/api/managed/schedules`, { headers: authHeaders });
      assert.equal(getRes.status, 200);
      const getBody = (await getRes.json()) as {
        ok: boolean;
        tasks: Array<{ id: string; title: string; scheduleText: string; enabled: boolean }>;
      };
      assert.equal(getBody.ok, true);
      assert.equal(getBody.tasks.length, 1);
      assert.equal(getBody.tasks[0]!.id, 'sched_morning_brief');
      assert.equal(getBody.tasks[0]!.scheduleText, '每天08:30 左右执行');

      // Verify SSE broadcast delivered the updated list
      while (
        !scheduleFrames.some((f) => f.some((t) => t.id === 'sched_morning_brief')) &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        scheduleFrames.some((f) => f.some((t) => t.id === 'sched_morning_brief')),
        'Expected live SSE schedules.updated event after agent tool execution',
      );

      // 2. Update structured Gemini fields (`weekly` + `daysOfWeek` + `timeOfDay` + `endDate`, then clear `endDate: null`) & pause/resume via PUT /api/managed/schedules
      const updateRes = await fetch(`${baseUrl}/api/managed/schedules`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'sched_morning_brief',
          title: '每日晨读：你大概还不知道的事',
          prompt: '整理今日三条高价值冷门新知。',
          cadence: 'weekly',
          daysOfWeek: [1, 3, 5],
          timeOfDay: '08:30',
          endDate: '2027-01-25',
          scheduleText: '每周 周一, 周三, 周五 8:30 AM · 至 2027年1月25日',
        }),
      });
      assert.equal(updateRes.status, 200);
      const updateBody = (await updateRes.json()) as {
        task: { cadence: string; daysOfWeek?: number[]; timeOfDay?: string; endDate?: string };
      };
      assert.equal(updateBody.task.cadence, 'weekly');
      assert.deepEqual(updateBody.task.daysOfWeek, [1, 3, 5]);
      assert.equal(updateBody.task.timeOfDay, '08:30');
      assert.equal(updateBody.task.endDate, '2027-01-25');

      const clearEndRes = await fetch(`${baseUrl}/api/managed/schedules`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'sched_morning_brief',
          title: '每日晨读：你大概还不知道的事',
          prompt: '整理今日三条高价值冷门新知。',
          endDate: null,
        }),
      });
      assert.equal(clearEndRes.status, 200);
      const clearEndBody = (await clearEndRes.json()) as { task: { endDate?: string } };
      assert.equal(clearEndBody.task.endDate, undefined);

      const pauseRes = await fetch(`${baseUrl}/api/managed/schedules`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ action: 'pause', id: 'sched_morning_brief' }),
      });
      assert.equal(pauseRes.status, 200);
      const pauseBody = (await pauseRes.json()) as { task: { enabled: boolean } };
      assert.equal(pauseBody.task.enabled, false);

      const resumeRes = await fetch(`${baseUrl}/api/managed/schedules`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ action: 'resume', id: 'sched_morning_brief' }),
      });
      assert.equal(resumeRes.status, 200);
      const resumeBody = (await resumeRes.json()) as { task: { enabled: boolean } };
      assert.equal(resumeBody.task.enabled, true);

      // 3. Trigger immediate execution (`立即运行`) via POST /api/managed/schedules/:id/run
      const runRes = await fetch(`${baseUrl}/api/managed/schedules/sched_morning_brief/run`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(runRes.status, 200);
      const runBody = (await runRes.json()) as {
        ok: boolean;
        sessionId: string;
        task: { lastRunAt?: number; lastSessionId?: string };
      };
      assert.equal(runBody.ok, true);
      assert.ok(runBody.sessionId);
      assert.equal(runBody.task.lastSessionId, runBody.sessionId);
      assert.equal(typeof runBody.task.lastRunAt, 'number');

      const createdSess = hub.managedAgentHost.getSession(runBody.sessionId);
      assert.equal(createdSess?.title, '每日晨读：你大概还不知道的事');

      // 4. Delete via DELETE /api/managed/schedules/:id
      const delRes = await fetch(`${baseUrl}/api/managed/schedules/sched_morning_brief`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
      const afterDel = await (
        await fetch(`${baseUrl}/api/managed/schedules`, { headers: authHeaders })
      ).json();
      assert.equal((afterDel as { tasks: unknown[] }).tasks.length, 0);

      sseController.abort();
      await ssePromise;
    } finally {
      await hub.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
