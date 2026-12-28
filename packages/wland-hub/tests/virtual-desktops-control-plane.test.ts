import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { formatLiveExecutionSnapshot } from '@hi0/managed-agent';
import type { ManagedDesktopDigestItem } from '@hi0/protocol';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-vdesktop-${prefix}-`));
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

describe('Phase 2 Virtual Desktops Unified Control Plane', () => {
  it('formats <active_desktops_digest> cleanly in ManagedLiveExecutionSnapshot without exposing subagent jargon', () => {
    const digests: ManagedDesktopDigestItem[] = [
      {
        desktopKind: 'hi0_task',
        sessionId: 'sess_1',
        desktopSlot: 1,
        title: '今日 Hacker News 调研',
        status: 'running',
        phase: '正在阅读 Top 10 帖子',
        updatedAt: Date.now(),
      },
      {
        desktopKind: 'hi0_task',
        sessionId: 'sess_2',
        desktopSlot: 2,
        title: 'Q2 竞品分析看板',
        status: 'delivered',
        artifactId: 'art_1',
        artifactTitle: 'Q2 竞品分析看板',
        publicUrl: 'https://q2-board.hi0.app',
        updatedAt: Date.now(),
      },
      {
        desktopKind: 'external_agent',
        sessionId: 'ext:claude-code',
        desktopSlot: null,
        title: 'Claude Code',
        status: 'running',
        client: 'claude-code',
        color: '#d97757',
        phase: 'Running pytest',
        updatedAt: Date.now(),
      },
    ];

    const formatted = formatLiveExecutionSnapshot({
      sessionId: 'sess_main',
      sessionTitle: 'Hi0',
      isRunning: false,
      recentMessages: [],
      activeDesktops: digests,
    });

    assert.match(formatted, /<active_desktops_digest>/);
    assert.match(formatted, /\[Desktop 1\] "今日 Hacker News 调研" status=running \| step: 正在阅读 Top 10 帖子/);
    assert.match(formatted, /\[Desktop 2\] "Q2 竞品分析看板" status=delivered \| artifact: "Q2 竞品分析看板" \(https:\/\/q2-board\.hi0\.app\)/);
    assert.match(formatted, /\[ext:claude-code\] "Claude Code" status=running \| step: Running pytest/);
  });

  it('routes fast Desktop 0 queries to main, spawns isolated task desktops for heavy missions, supports close/reopen, and routes drawer edits back to the owning desktop', async () => {
    const baseDataDir = makeTempDir('interact-data');
    const workspaceDir = makeTempDir('interact-ws');
    const receivedTurns: Array<{ sessionId: string; text: string }> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          receivedTurns.push({ sessionId: ctx.sessionId, text: ctx.text });
          return { text: `ok:${ctx.text}` };
        },
        sidecarExecutor: async (ctx) => ({ answer: `sidecar:${ctx.question}` }),
      },
    });
    closers.push(() => hub.close());

    const headers = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };

    // Configure provider
    const cfgRes = await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        activeProvider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-fixture-vdesktop-0001',
      }),
    });
    assert.equal(cfgRes.status, 200);

    // 1. Fast ephemeral math query on Desktop 0 stays on `main` and creates ZERO task desktops
    const fastRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '288 * 17 等于多少？', channel: 'orb', activeSessionId: null }),
    });
    assert.equal(fastRes.status, 200);
    const fastJson = (await fastRes.json()) as {
      ok: boolean;
      routedTo: string;
      createdDesktop: boolean;
      desktopSessionId: string;
    };
    assert.equal(fastJson.ok, true);
    assert.equal(fastJson.routedTo, 'main');
    assert.equal(fastJson.createdDesktop, false);

    // Wait briefly for main turn to settle
    await new Promise((r) => setTimeout(r, 40));

    const snapAfterFast = (await (
      await fetch(`${hub.url}/api/managed/desktops`, { headers })
    ).json()) as {
      ok: boolean;
      mainSession: { id: string; sessionKind?: string };
      taskDesktops: Array<{ id: string; desktopSlot?: number }>;
    };
    assert.equal(snapAfterFast.ok, true);
    assert.equal(snapAfterFast.mainSession.id, fastJson.desktopSessionId);
    assert.equal(snapAfterFast.taskDesktops.length, 0, 'Ephemeral math must not spawn a virtual task desktop');

    // 2. Heavy deliverable mission on Desktop 0 spawns a new Virtual Task Desktop
    const heavyRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '帮我调研一下今天的 Hacker News 并做一个交互看板',
        channel: 'orb',
        activeSessionId: null,
      }),
    });
    assert.equal(heavyRes.status, 200);
    const heavyJson = (await heavyRes.json()) as {
      ok: boolean;
      routedTo: string;
      createdDesktop: boolean;
      desktopSessionId: string;
    };
    assert.equal(heavyJson.ok, true);
    assert.equal(heavyJson.routedTo, 'new_task_desktop');
    assert.equal(heavyJson.createdDesktop, true);
    assert.notEqual(heavyJson.desktopSessionId, snapAfterFast.mainSession.id);

    await new Promise((r) => setTimeout(r, 40));

    // 3. Follow-up from Right Companion Drawer while viewing that Task Desktop stays on that desktop
    const drawerRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '把标题字号再放大一点',
        channel: 'drawer',
        activeSessionId: heavyJson.desktopSessionId,
      }),
    });
    assert.equal(drawerRes.status, 200);
    const drawerJson = (await drawerRes.json()) as {
      ok: boolean;
      routedTo: string;
      createdDesktop: boolean;
      desktopSessionId: string;
    };
    assert.equal(drawerJson.ok, true);
    assert.equal(drawerJson.routedTo, 'active_task_desktop');
    assert.equal(drawerJson.createdDesktop, false);
    assert.equal(drawerJson.desktopSessionId, heavyJson.desktopSessionId);

    // 4. Close and Reopen Virtual Desktop via POST /api/managed/sessions/:id/desktop
    const closeRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(heavyJson.desktopSessionId)}/desktop`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'close' }),
      },
    );
    assert.equal(closeRes.status, 200);
    const snapAfterClose = (await (
      await fetch(`${hub.url}/api/managed/desktops`, { headers })
    ).json()) as { taskDesktops: Array<{ id: string }> };
    assert.equal(snapAfterClose.taskDesktops.length, 0);

    const reopenRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(heavyJson.desktopSessionId)}/desktop`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'reopen' }),
      },
    );
    assert.equal(reopenRes.status, 200);
    const snapAfterReopen = (await (
      await fetch(`${hub.url}/api/managed/desktops`, { headers })
    ).json()) as { taskDesktops: Array<{ id: string }> };
    assert.equal(snapAfterReopen.taskDesktops.length, 1);
    assert.equal(snapAfterReopen.taskDesktops[0]?.id, heavyJson.desktopSessionId);

    // 5. Persistent single-persona thread (`mainSession`) must mirror delegated task messages with `linkedSessionId`
    const mainDetailRes = await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(snapAfterFast.mainSession.id)}`,
      { headers },
    );
    assert.equal(mainDetailRes.status, 200);
    const mainDetail = (await mainDetailRes.json()) as {
      ok: boolean;
      session: {
        messages: Array<{ role: string; text: string; linkedSessionId?: string }>;
      };
    };
    const linkedUserMsg = mainDetail.session.messages.find(
      (m) =>
        m.role === 'user' &&
        m.linkedSessionId === heavyJson.desktopSessionId &&
        m.text.includes('Hacker News'),
    );
    assert.ok(
      linkedUserMsg,
      'Delegated heavy task prompt must mirror into the persistent main IM thread with linkedSessionId',
    );

    // 6. Closed / ghost task sessions (`desktopClosedAt != null`, `desktopSlot: null`) MUST NEVER hijack routing
    await fetch(
      `${hub.url}/api/managed/sessions/${encodeURIComponent(heavyJson.desktopSessionId)}/desktop`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'close' }),
      },
    );
    const afterClosedRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '做个幸存者 like 的小游戏来玩玩',
        channel: 'drawer',
        activeSessionId: heavyJson.desktopSessionId,
      }),
    });
    assert.equal(afterClosedRes.status, 200);
    const afterClosedJson = (await afterClosedRes.json()) as {
      ok: boolean;
      routedTo: string;
      createdDesktop: boolean;
      desktopSessionId: string;
    };
    assert.equal(afterClosedJson.ok, true);
    assert.equal(
      afterClosedJson.routedTo,
      'new_task_desktop',
      'Passing a closed desktop session ID must not hijack routing into a ghost session',
    );
    assert.equal(afterClosedJson.createdDesktop, true);
    assert.notEqual(afterClosedJson.desktopSessionId, heavyJson.desktopSessionId);
  });
});
