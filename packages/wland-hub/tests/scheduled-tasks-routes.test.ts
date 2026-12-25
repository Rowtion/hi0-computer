import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createHubServer } from '../src/server.js';

describe('/api/managed/schedules REST + SSE & timer_and_reminder integration', () => {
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

      // 2. Pause & resume via PUT /api/managed/schedules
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
