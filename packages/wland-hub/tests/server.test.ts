import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createHubServer, isAllowedViewerApiRoute } from '../src/server.ts';
import { computeCenteredStripLayout, ShadowCompositor } from '../src/shadow-compositor.ts';
import {
  describeMcpToolCall,
  formatToolInputPreview,
  formatToolResultPreview,
} from '../src/activity.ts';

test('hub /api/status and /ws/control enforce state transitions and epoch bump', async () => {
  const hub = await createHubServer({ port: 0 });
  try {
    const res = await fetch(`${hub.url}/api/status`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      agentConfigured?: boolean;
      control: { state: string; epoch: number };
    };
    assert.equal(body.ok, true);
    assert.equal(body.agentConfigured, false);
    assert.equal(body.control.state, 'AGENT_CONTROL');
    assert.equal(body.control.epoch, 0);

    const ws = new WebSocket(
      `${hub.url.replace('http', 'ws')}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
    );
    const events: Array<{ type: string; state: string; epoch: number }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('message', (data) => {
        events.push(JSON.parse(data.toString('utf8')));
        if (events.length === 1) {
          ws.send(JSON.stringify({ type: 'control.takeover', clientId: 'test-client' }));
        } else if (events.length === 2) {
          ws.send(JSON.stringify({ type: 'control.handback', clientId: 'test-client' }));
        } else if (events.length === 3) {
          resolve();
        }
      });
      ws.on('error', reject);
    });
    ws.close();

    assert.equal(events[0].state, 'AGENT_CONTROL');
    assert.equal(events[1].state, 'HUMAN_TAKEOVER');
    assert.equal(events[1].epoch, 1);
    assert.equal(events[2].state, 'AGENT_CONTROL');
    assert.equal(events[2].epoch, 2);
  } finally {
    await hub.close();
  }
});

test('hub persists, serves, and deletes custom wallpapers', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-wallpaper-'));
  const hub = await createHubServer({ port: 0, wallpaperDir: tmp });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const emptyRes = await fetch(`${hub.url}/api/wallpaper`, { headers: authHeaders });
    assert.equal(emptyRes.status, 200);
    const emptyBody = (await emptyRes.json()) as { ok: boolean; hasCustom: boolean; url: string | null };
    assert.equal(emptyBody.ok, true);
    assert.equal(emptyBody.hasCustom, false);
    assert.equal(emptyBody.url, null);

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const uploadRes = await fetch(`${hub.url}/api/wallpaper`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', ...authHeaders },
      body: pngBytes,
    });
    assert.equal(uploadRes.status, 200);
    const uploadBody = (await uploadRes.json()) as { ok: boolean; hasCustom: boolean; url: string };
    assert.equal(uploadBody.ok, true);
    assert.equal(uploadBody.hasCustom, true);
    assert.ok(uploadBody.url.startsWith('/api/wallpaper/current?v='));

    const statusRes = await fetch(`${hub.url}/api/wallpaper`, { headers: authHeaders });
    const statusBody = (await statusRes.json()) as { hasCustom: boolean; url: string };
    assert.equal(statusBody.hasCustom, true);
    assert.equal(statusBody.url, uploadBody.url);

    const imgRes = await fetch(`${hub.url}${uploadBody.url}`, { headers: authHeaders });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(imgRes.headers.get('content-security-policy') ?? '', /default-src 'none'; sandbox/);
    const fetched = Buffer.from(await imgRes.arrayBuffer());
    assert.deepEqual(fetched, pngBytes);

    const delRes = await fetch(`${hub.url}/api/wallpaper`, { method: 'DELETE', headers: authHeaders });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { hasCustom: boolean; url: string | null };
    assert.equal(delBody.hasCustom, false);
    assert.equal(delBody.url, null);

    const missingImg = await fetch(`${hub.url}/api/wallpaper/current`, { headers: authHeaders });
    assert.equal(missingImg.status, 404);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hub /api/mcp/tools and /api/mcp/call enforce HUMAN_IN_CONTROL, STALE_EPOCH, and workspace_files', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-ws-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });
  writeFileSync(join(wsDir, 'out', 'hello.txt'), 'hi0-ok', 'utf8');

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    initialControlState: 'HUMAN_TAKEOVER',
    initialControllerClientId: 'local-console',
  });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const toolsRes = await fetch(`${hub.url}/api/mcp/tools`, { headers: authHeaders });
    assert.equal(toolsRes.status, 200);
    const toolsBody = (await toolsRes.json()) as { ok: boolean; mode?: string; tools: Array<{ name: string }> };
    assert.equal(toolsBody.mode, 'code');
    assert.deepEqual(
      toolsBody.tools.map((t) => t.name),
      [
        'hi0_search',
        'hi0_execute',
        'hi0_screenshot',
        'human_takeover',
        'hi0_artifact_publish',
        'hi0_artifact_read',
        'hi0_artifact_check',
        'hi0_artifact_data',
      ],
    );

    // External /api/mcp/call strictly enforces Code Mode (blocks V1 primitives like workspace_files)
    const extBlockedRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ tool: 'workspace_files', input: { action: 'list' } }),
    });
    const extBlocked = (await extBlockedRes.json()) as { ok: boolean; error?: { code: string } };
    assert.equal(extBlocked.ok, false);
    assert.equal(extBlocked.error?.code, 'ACTION_BLOCKED');

    // Internal Code Mode SDK RPC enforces HUMAN_IN_CONTROL, workspace_files, and STALE_EPOCH
    const blocked = await hub.runMcpTool(
      'workspace_files',
      { action: 'list' },
      { trustedInternalAdmin: true },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'HUMAN_IN_CONTROL');

    hub.arbiter.handback('local-console');

    const readBody = (await hub.runMcpTool(
      'workspace_files',
      { action: 'read', path: 'out/hello.txt' },
      { trustedInternalAdmin: true },
    )) as {
      ok: boolean;
      epoch: number;
      data?: { content: string };
    };
    assert.equal(readBody.ok, true);
    assert.equal(readBody.epoch, 1);
    assert.equal(readBody.data?.content, 'hi0-ok');

    const staleBody = await hub.runMcpTool(
      'ui_act',
      { action: 'click', ref: '@e0:s1:n1' },
      { trustedInternalAdmin: true },
    );
    assert.equal(staleBody.ok, false);
    assert.equal(staleBody.error?.code, 'STALE_EPOCH');

    const takeoverRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: 'login', reason: 'Need login', waitForHandback: false },
      }),
    });
    const takeoverBody = (await takeoverRes.json()) as { ok: boolean; data?: { state: string } };
    assert.equal(takeoverBody.ok, true);
    assert.equal(takeoverBody.data?.state, 'AWAITING_HUMAN');
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('hub /mcp Streamable HTTP, /api/mcp/connect-info, and /ws/activity stream chunks, blocked events, and workspaceDiff', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-mcp-http-'));
  mkdirSync(join(wsDir, 'out'), { recursive: true });

  const stubVm = {
    async status() {
      return {
        runtime: 'apple-container' as const,
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        workspaceDir: wsDir,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp() {
      return { ok: true };
    },
    async reset() {
      return this.status();
    },
    async execShell(
      command: string,
      opts?: { cwd?: string; timeoutMs?: number; onChunk?: (s: 'stdout' | 'stderr', c: string) => void },
    ) {
      opts?.onChunk?.('stdout', 'step 1 running\n');
      await new Promise((r) => setTimeout(r, 130));
      writeFileSync(join(wsDir, 'out', 'result.csv'), 'gene,score\nPEX11G,0.92\n', 'utf8');
      opts?.onChunk?.('stdout', `done: ${command}\n`);
      return {
        exitCode: 0,
        stdout: `step 1 running\ndone: ${command}\n`,
        stderr: '',
        cwd: opts?.cwd ?? '/workspace',
        user: 'guiuser' as const,
      };
    },
  };

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    upstreamDisplayWsUrl: 'ws://127.0.0.1:1/ws',
    initialControlState: 'HUMAN_TAKEOVER',
    initialControllerClientId: 'console',
    vm: stubVm,
  });

  const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
  const activityEvents: Array<Record<string, unknown>> = [];
  const ws = new WebSocket(
    `${hub.url.replace('http', 'ws')}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
  );
  await new Promise<void>((resolveReady, rejectReady) => {
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      activityEvents.push(ev);
      if (ev.type === 'activity.snapshot') resolveReady();
    });
    ws.on('error', rejectReady);
  });

  try {
    const infoRes = await fetch(`${hub.url}/api/mcp/connect-info`, { headers: authHeaders });
    assert.equal(infoRes.status, 200);
    const infoBody = (await infoRes.json()) as { ok: boolean; httpUrl: string; toolCount: number; mcpToolMode?: string };
    assert.equal(infoBody.ok, true);
    assert.equal(infoBody.httpUrl, `${hub.url}/mcp`);
    assert.equal(infoBody.mcpToolMode, 'code');
    assert.equal(infoBody.toolCount, 8);

    // Tokenless external MCP agent must be rejected with 401 (D6)
    const unregRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'unregistered-bot' } },
      }),
    });
    assert.equal(unregRes.status, 401);

    // Human registers claude-code before connecting
    const userRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: 'claude-code', displayName: 'Claude Code' }),
    });
    const userJson = (await userRes.json()) as { token?: string };
    assert.ok(userJson.token);
    const mcpAuth = { Authorization: `Bearer ${userJson.token}` };

    const initRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', clientInfo: { name: 'claude-code' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId);

    // External /mcp blocks hidden V1 shell_exec while allowing active Code Mode tools (hi0_search)
    const blockedExtRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId!, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'shell_exec', arguments: { command: 'echo blocked' } },
      }),
    });
    const blockedExtBody = (await blockedExtRes.json()) as { result: { isError: boolean } };
    assert.equal(blockedExtBody.result.isError, true);

    // Internal Code Mode SDK shell_exec emits activity.blocked during HUMAN_TAKEOVER
    const blockedInternal = await hub.runMcpTool(
      'shell_exec',
      { command: 'echo blocked' },
      { client: 'claude-code', userId: 'claude-code', token: userJson.token },
    );
    assert.equal(blockedInternal.ok, false);

    hub.arbiter.handback('console');

    const searchRes = await fetch(`${hub.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId!, ...mcpAuth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'hi0_search', arguments: { query: 'files' } },
      }),
    });
    const searchBody = (await searchRes.json()) as { result: { isError: boolean } };
    assert.equal(searchBody.result.isError, false);

    const okInternal = await hub.runMcpTool(
      'shell_exec',
      {
        command: 'python3 analyze.py',
        declare: {
          outputs: [{ path: '/workspace/out/result.csv', title: '销售分析结果表' }],
        },
      },
      { client: 'claude-code', userId: 'claude-code', token: userJson.token },
    );
    assert.equal(okInternal.ok, true);

    await new Promise((r) => setTimeout(r, 80));

    assert.ok(activityEvents.some((e) => e.type === 'activity.blocked' && e.client === 'claude-code'));
    assert.ok(activityEvents.some((e) => e.type === 'activity.chunk' && String(e.chunk).includes('step 1 running')));
    const doneEv = activityEvents.find(
      (e) =>
        e.type === 'activity.done' &&
        (e.entry as { tool?: string; status?: string })?.tool === 'shell_exec' &&
        (e.entry as { status?: string })?.status === 'ok',
    ) as { entry?: { workspaceDiff?: string[]; client?: string } } | undefined;
    assert.ok(doneEv);
    assert.equal(doneEv.entry?.client, 'claude-code');
    assert.ok(doneEv.entry?.workspaceDiff?.includes('/workspace/out/result.csv'));

    const actRes = await fetch(`${hub.url}/api/activity`, { headers: authHeaders });
    const actBody = (await actRes.json()) as {
      ok: boolean;
      entries: unknown[];
      recentOutputs: Array<{ path: string; title?: string }>;
    };
    assert.equal(actBody.ok, true);
    assert.ok(actBody.entries.length >= 2);
    const declared = actBody.recentOutputs.find((f) => f.path === '/workspace/out/result.csv');
    assert.ok(declared);
    assert.equal(declared.title, '销售分析结果表');
  } finally {
    ws.close();
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('computeCenteredStripLayout centers active window and flanks neighbors symmetrically', () => {
  const single = computeCenteredStripLayout(['w1'], 'w1', { width: 1280, height: 800 });
  assert.equal(single.length, 1);
  assert.equal(single[0].focused, true);
  assert.equal(single[0].x, Math.round((1280 - single[0].width) / 2));

  const triple = computeCenteredStripLayout(['w1', 'w2', 'w3'], 'w2', { width: 1280, height: 800 });
  assert.equal(triple.length, 3);
  const [left, center, right] = triple;
  assert.equal(center.focused, true);
  assert.equal(left.focused, false);
  assert.equal(right.focused, false);
  // Active window dead-center
  assert.equal(center.x + center.width / 2, 640);
  // Left peeks cleanly on left edge, right peeks symmetrically on right edge, zero overlap
  assert.ok(left.x < 0 && left.x + left.width > 120 && left.x + left.width < center.x);
  assert.ok(right.x > center.x + center.width && right.x < 1280 && right.x + right.width > 1280);
  assert.equal(center.x - (left.x + left.width), right.x - (center.x + center.width));
});

test('ShadowCompositor preserves manual move/resize geometry across arrangeStrip until restore', async () => {
  const shadow = new ShadowCompositor({ upstreamWsUrl: 'ws://127.0.0.1:1/ws' });
  const winA = { key: 'c1s1', appId: 'chromium', title: 'Dash', x: 128, y: 36, width: 1024, height: 680, focused: true, minimized: false, maximized: false, hidden: false, conn: 1, surface: 1, z: 1 };
  const winB = { key: 'c2s1', appId: 'foot', title: 'Code', x: 218, y: 36, width: 844, height: 680, focused: false, minimized: false, maximized: false, hidden: false, conn: 2, surface: 1, z: 2 };
  const byKey = new Map([[winA.key, winA], [winB.key, winB]]);
  const fakeHl = {
    windows: () => [winA, winB],
    window: (k: string) => byKey.get(k),
    focused: () => winA,
    raise: () => {},
    move: (k: string, x: number, y: number) => {
      const w = byKey.get(k);
      if (w) { w.x = x; w.y = y; }
    },
    resize: (k: string, width: number, height: number) => {
      const w = byKey.get(k);
      if (w) { w.width = width; w.height = height; }
    },
    setMaximized: () => {},
    minimize: () => {},
    restore: () => {},
    close: () => {},
    tick: () => {},
  };
  const internals = shadow as unknown as { headless: unknown; synced: boolean };
  internals.headless = fakeHl;
  internals.synced = true;

  // Manually tile winA left and winB right
  await shadow.windowAction({ windowId: 'c1s1' }, 'resize', { width: 630, height: 700 });
  await shadow.windowAction({ windowId: 'c1s1' }, 'move', { x: 8, y: 36 });
  await shadow.windowAction({ windowId: 'c2s1' }, 'resize', { width: 620, height: 700 });
  await shadow.windowAction({ windowId: 'c2s1' }, 'move', { x: 648, y: 36 });

  // Running arrangeStrip must NOT revert manually positioned windows!
  shadow.arrangeStrip();
  assert.equal(winA.x, 8);
  assert.equal(winA.width, 630);
  assert.equal(winB.x, 648);
  assert.equal(winB.width, 620);

  // Stage snapshot reports actual manual geometry
  const snap = shadow.getStageSnapshot();
  assert.equal(snap?.windows.find((w) => w.key === 'c1s1')?.x, 8);
  assert.equal(snap?.windows.find((w) => w.key === 'c2s1')?.x, 648);

  // Explicit restore re-enables strip auto-arrangement for that window
  await shadow.windowAction({ windowId: 'c2s1' }, 'restore');
  assert.notEqual(winB.width, 620);
});

test('describeMcpToolCall emits structured i18n keys and English fallbacks with zero hardcoded Chinese', () => {
  const cases = [
    { tool: 'app_list' as const, input: {}, key: 'activity.tool.appList', summary: 'Check status & windows' },
    { tool: 'app_launch' as const, input: { app: 'chromium' }, key: 'activity.tool.appLaunch', summary: 'Open chromium' },
    {
      tool: 'app_launch' as const,
      input: { app: 'chromium', args: ['file:///workspace/out/realtime_metrics_dashboard.html'] },
      key: 'activity.tool.appLaunchWithArg',
      summary: 'Open chromium realtime_metrics_dashboard.html',
    },
    { tool: 'ui_observe' as const, input: {}, key: 'activity.tool.observePage', summary: 'Inspect UI tree · page' },
    { tool: 'ui_observe' as const, input: { app: 'gimp' }, key: 'activity.tool.observeTarget', summary: 'Inspect UI tree · gimp' },
    {
      tool: 'ui_pointer' as const,
      input: { action: 'stroke', strokes: [[{ x: 1, y: 2 }], [{ x: 3, y: 4 }]] },
      key: 'activity.tool.pointerStrokeCount',
      summary: 'Canvas draw · 2 strokes',
    },
    {
      tool: 'ui_screenshot' as const,
      input: { scope: 'window', saveAs: '/workspace/out/a.png' },
      key: 'activity.tool.screenshotSave',
      summary: 'Screenshot (window) → /workspace/out/a.png',
    },
    { tool: 'ui_wait' as const, input: { settled: true }, key: 'activity.tool.waitSettled', summary: 'Wait for UI to settle' },
    {
      tool: 'workspace_files' as const,
      input: { action: 'write', path: '/workspace/out/notes.md' },
      key: 'activity.tool.workspaceFiles',
      summary: 'File write · /workspace/out/notes.md',
    },
    {
      tool: 'shell_exec' as const,
      input: { jobAction: 'status', jobId: 'job-1' },
      key: 'activity.tool.bgJobWithId',
      summary: 'Background job status · job-1',
    },
    { tool: 'human_takeover' as const, input: { reason: 'CAPTCHA' }, key: 'activity.tool.takeoverReason', summary: 'Request takeover · CAPTCHA' },
  ];

  for (const c of cases) {
    const desc = describeMcpToolCall(c.tool, c.input);
    assert.equal(desc.summary, c.summary);
    assert.equal(desc.summaryI18n?.key, c.key);
    assert.doesNotMatch(desc.summary, /[\u4e00-\u9fff]/);
  }
});

test('formatToolInputPreview and formatToolResultPreview produce crisp TUI summaries without leaking secrets or base64', () => {
  assert.equal(formatToolInputPreview('hi0_execute', { code: 'print(1)' }), undefined);
  assert.equal(formatToolInputPreview('shell_exec', { command: 'ls' }), undefined);

  const launchPreview = formatToolInputPreview('app_launch', {
    app: 'chromium',
    args: ['file:///workspace/out/report.html'],
    layout: 'maximize',
  });
  assert.ok(launchPreview?.includes('app: chromium'));
  assert.ok(launchPreview?.includes('layout: maximize'));

  const sensitiveType = formatToolInputPreview('ui_type', { text: 's3cr3t', sensitive: true });
  assert.ok(sensitiveType?.includes('text: [REDACTED]'));
  assert.equal(sensitiveType?.includes('s3cr3t'), false);

  const execRes = formatToolResultPreview('hi0_execute', { result: { ok: true, count: 3 } });
  assert.ok(execRes?.includes('"ok": true'));
  assert.ok(execRes?.includes('"count": 3'));

  const shotRes = formatToolResultPreview('hi0_screenshot', {
    width: 1360,
    height: 810,
    mimeType: 'image/png',
    dataBase64: 'AAAA'.repeat(200),
  });
  assert.equal(shotRes, '1360×810 · image/png');
});

test('ShadowCompositor.setViewport resizes output and keeps strip windows within synced desktop bounds', () => {
  const shadow = new ShadowCompositor({ upstreamWsUrl: 'ws://127.0.0.1:1/ws' });
  const win = {
    key: 'c1s1',
    appId: 'chromium',
    title: 'Canvas',
    x: 128,
    y: 36,
    width: 1024,
    height: 680,
    focused: true,
    minimized: false,
    maximized: false,
    hidden: false,
    conn: 1,
    surface: 1,
    z: 1,
  };
  const outputCalls: Array<{ width: number; height: number }> = [];
  const fakeHl = {
    windows: () => [win],
    window: (k: string) => (k === win.key ? win : undefined),
    focused: () => win,
    setOutput: (width: number, height: number) => {
      outputCalls.push({ width, height });
    },
    raise: () => {},
    move: (_k: string, x: number, y: number) => {
      win.x = x;
      win.y = y;
    },
    resize: (_k: string, width: number, height: number) => {
      win.width = width;
      win.height = height;
    },
    setMaximized: () => {},
    minimize: () => {},
    restore: () => {},
    close: () => {},
    tick: () => {},
  };
  const internals = shadow as unknown as { headless: unknown; synced: boolean };
  internals.headless = fakeHl;
  internals.synced = true;

  const changed = shadow.setViewport(1101, 651);
  assert.equal(changed, true);
  assert.deepEqual(shadow.getViewport(), { width: 1100, height: 650 });
  assert.deepEqual(outputCalls, [{ width: 1100, height: 650 }]);
  // Strip window height tracks synced viewport height minus vertical chrome (120px)
  assert.equal(win.height, 530);
  const snap = shadow.getStageSnapshot();
  assert.deepEqual(snap?.viewport, { width: 1100, height: 650 });
  // Duplicate call with identical rounded dimensions is a no-op
  assert.equal(shadow.setViewport(1100, 650), false);
});

test('blocking human_takeover waits for human handback, wipes guest clipboard, and supports still_waiting + wait continuation', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-handover-'));
  const clipboardWrites: string[] = [];
  const stubVm = {
    async status() {
      return {
        runtime: 'apple-container' as const,
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        workspaceDir: wsDir,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp() {
      return { ok: true, pid: 1 };
    },
    async reset() {
      return this.status();
    },
    async setGuestClipboard(text: string) {
      clipboardWrites.push(text);
    },
  };

  const hub = await createHubServer({
    port: 0,
    workspaceDir: wsDir,
    vm: stubVm,
    initialControlState: 'AGENT_CONTROL',
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    assert.equal(isAllowedViewerApiRoute('POST', '/api/agent/handoff/cancel', true), true);
    assert.equal(isAllowedViewerApiRoute('POST', '/api/agent/handoff/cancel', false), false);

    // Subscribe to /ws/control to verify real-time session.state takeover.deadlineAt broadcasts
    const controlWs = new WebSocket(
      `${hub.url.replace('http', 'ws')}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
    );
    const stateEvents: Array<{
      type: string;
      state?: string;
      locked?: boolean;
      takeover?: { reason?: string; deadlineAt?: number | null };
    }> = [];
    await new Promise<void>((resolve, reject) => {
      controlWs.on('message', (data) => {
        const ev = JSON.parse(data.toString('utf8')) as (typeof stateEvents)[number];
        if (ev.type === 'session.state') {
          stateEvents.push(ev);
          if (stateEvents.length === 1) resolve();
        }
      });
      controlWs.on('error', reject);
    });

    // 1. Start blocking human_takeover in background
    const takeoverPromise = fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: 'login', reason: 'Sign in to GitHub', timeoutSeconds: 5 },
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data?: Record<string, unknown> }>);

    // Wait briefly until hub transitions to AWAITING_HUMAN with waitingExternalTakeover = true
    let statusBody: {
      control?: { state: string; epoch: number; locked?: boolean };
      waitingExternalTakeover?: boolean;
      externalTakeoverDeadlineAt?: number | null;
    } = {};
    for (let i = 0; i < 30; i += 1) {
      const stRes = await fetch(`${hub.url}/api/status`);
      statusBody = (await stRes.json()) as typeof statusBody;
      if (statusBody.control?.state === 'AWAITING_HUMAN' && statusBody.waitingExternalTakeover) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(statusBody.control?.state, 'AWAITING_HUMAN');
    assert.equal(statusBody.waitingExternalTakeover, true);
    assert.equal(typeof statusBody.externalTakeoverDeadlineAt, 'number');
    assert.ok(
      (statusBody.externalTakeoverDeadlineAt ?? 0) > Date.now(),
      'externalTakeoverDeadlineAt should be in the future while waiting',
    );
    assert.ok(
      stateEvents.some(
        (ev) =>
          ev.state === 'AWAITING_HUMAN' &&
          typeof ev.takeover?.deadlineAt === 'number' &&
          ev.takeover.deadlineAt > Date.now(),
      ),
      'session.state broadcast should include takeover.deadlineAt when waiter registers',
    );
    const epochBefore = statusBody.control?.epoch ?? 0;

    // 2. Human clicks "Done, Hand Back" in HandoffBanner -> POST /api/agent/handoff/resume
    const resumeRes = await fetch(`${hub.url}/api/agent/handoff/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ mode: 'external_ready', note: 'Logged in' }),
    });
    const resumeBody = (await resumeRes.json()) as {
      ok: boolean;
      mode?: string;
      clipboardCleared?: boolean;
    };
    assert.equal(resumeBody.ok, true);
    assert.equal(resumeBody.mode, 'external_resumed');
    assert.equal(resumeBody.clipboardCleared, true);

    // 3. Blocked human_takeover resolves immediately with handed_back + clipboardCleared + bumped epoch
    const takeoverBody = await takeoverPromise;
    assert.equal(takeoverBody.ok, true);
    assert.equal(takeoverBody.data?.status, 'handed_back');
    assert.equal(takeoverBody.data?.state, 'AGENT_CONTROL');
    assert.equal(takeoverBody.data?.clipboardCleared, true);
    assert.equal(takeoverBody.data?.note, 'Logged in');
    assert.equal(takeoverBody.data?.epoch, epochBefore + 1);
    assert.deepEqual(clipboardWrites, ['']);

    // 4. Short timeout returns still_waiting cleanly and clears externalTakeoverDeadlineAt,
    //    then action="wait" blocks until /api/control/handback
    const timeoutRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: '2fa', reason: 'Enter 2FA code', timeoutSeconds: 0.08 },
      }),
    });
    const timeoutBody = (await timeoutRes.json()) as { ok: boolean; data?: Record<string, unknown> };
    assert.equal(timeoutBody.ok, true);
    assert.equal(timeoutBody.data?.status, 'still_waiting');
    assert.equal(timeoutBody.data?.state, 'AWAITING_HUMAN');

    const afterExpiryStatus = (await (await fetch(`${hub.url}/api/status`)).json()) as typeof statusBody;
    assert.equal(afterExpiryStatus.waitingExternalTakeover, false);
    assert.equal(afterExpiryStatus.externalTakeoverDeadlineAt, null);
    assert.ok(
      stateEvents.some(
        (ev) => ev.state === 'AWAITING_HUMAN' && ev.takeover?.deadlineAt === null,
      ),
      'session.state broadcast should clear takeover.deadlineAt to null on timeout expiry',
    );

    const waitPromise = fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { action: 'wait', reason: 'Enter 2FA code', timeoutSeconds: 5 },
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data?: Record<string, unknown> }>);

    await new Promise((r) => setTimeout(r, 40));
    const handbackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: authHeaders,
    });
    const handbackBody = (await handbackRes.json()) as { ok: boolean; clipboardCleared?: boolean };
    assert.equal(handbackBody.ok, true);
    assert.equal(handbackBody.clipboardCleared, true);

    const waitBody = await waitPromise;
    assert.equal(waitBody.ok, true);
    assert.equal(waitBody.data?.status, 'handed_back');
    assert.equal(waitBody.data?.state, 'AGENT_CONTROL');
    assert.equal(waitBody.data?.clipboardCleared, true);
    assert.deepEqual(clipboardWrites, ['', '']);

    // 5. POST /api/agent/handoff/cancel cancels active waiter with HUMAN_IN_CONTROL and locks human control
    const cancelTakeoverPromise = fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'human_takeover',
        input: { kind: 'login', reason: 'Sign in manually', timeoutSeconds: 5 },
      }),
    }).then(
      (r) =>
        r.json() as Promise<{
          ok: boolean;
          error?: { code?: string; message?: string };
        }>,
    );

    for (let i = 0; i < 30; i += 1) {
      const stRes = await fetch(`${hub.url}/api/status`);
      statusBody = (await stRes.json()) as typeof statusBody;
      if (statusBody.control?.state === 'AWAITING_HUMAN' && statusBody.waitingExternalTakeover) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(statusBody.control?.state, 'AWAITING_HUMAN');
    assert.equal(typeof statusBody.externalTakeoverDeadlineAt, 'number');

    const cancelRes = await fetch(`${hub.url}/api/agent/handoff/cancel`, {
      method: 'POST',
      headers: authHeaders,
    });
    const cancelBody = (await cancelRes.json()) as {
      ok: boolean;
      cancelled?: boolean;
      control?: { state: string; locked?: boolean };
    };
    assert.equal(cancelBody.ok, true);
    assert.equal(cancelBody.cancelled, true);
    assert.equal(cancelBody.control?.state, 'HUMAN_TAKEOVER');
    assert.equal(cancelBody.control?.locked, true);

    const cancelledMcpRes = await cancelTakeoverPromise;
    assert.equal(cancelledMcpRes.ok, false);
    assert.equal(cancelledMcpRes.error?.code, 'HUMAN_IN_CONTROL');

    const afterCancelStatus = (await (await fetch(`${hub.url}/api/status`)).json()) as typeof statusBody;
    assert.equal(afterCancelStatus.waitingExternalTakeover, false);
    assert.equal(afterCancelStatus.externalTakeoverDeadlineAt, null);
    assert.equal(afterCancelStatus.control?.state, 'HUMAN_TAKEOVER');
    assert.equal(afterCancelStatus.control?.locked, true);
    controlWs.close();
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('PUT /api/wallpaper/state persists shared wallpaper across standalone and plugin windows and broadcasts wallpaper.changed', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'hi0-wp-sync-'));
  const hub = await createHubServer({ port: 0, baseDataDir: baseDir, wallpaperDir: join(baseDir, 'wp') });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const ws = new WebSocket(
      `${hub.url.replace(/^http/, 'ws')}/ws/control?clientId=mcp-console&sessionToken=${encodeURIComponent(hub.sessionToken)}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const receivedEvent = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for wallpaper.changed')), 3000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === 'wallpaper.changed') {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    const putRes = await fetch(`${hub.url}/api/wallpaper/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        selection: { kind: 'random' },
        activePhoto: { id: '29', author: 'Go Wild', src: 'V0_3rY28m0E', w: 4000, h: 2670 },
        fallbackPresetId: null,
      }),
    });
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as {
      ok: boolean;
      state?: { selection?: { kind?: string }; activePhoto?: { id?: string } };
    };
    assert.equal(putBody.ok, true);
    assert.equal(putBody.state?.activePhoto?.id, '29');

    const ev = await receivedEvent;
    assert.equal(ev.type, 'wallpaper.changed');
    assert.equal((ev.state as { activePhoto?: { id?: string } })?.activePhoto?.id, '29');

    const getRes = await fetch(`${hub.url}/api/wallpaper`, { headers: authHeaders });
    const getBody = (await getRes.json()) as {
      ok: boolean;
      state?: { selection?: { kind?: string }; activePhoto?: { id?: string } };
    };
    assert.equal(getBody.ok, true);
    assert.equal(getBody.state?.selection?.kind, 'random');
    assert.equal(getBody.state?.activePhoto?.id, '29');

    ws.close();
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('hub /api/status reports boolean agentConfigured for managed BYOK and external agent clients without exposing secrets', async () => {
  // 1. Managed Gemini BYOK configuration
  {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-status-managed-'));
    const hub = await createHubServer({ port: 0, baseDataDir: baseDir });
    try {
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };
      const beforeRes = await fetch(`${hub.url}/api/status`);
      assert.equal(beforeRes.status, 200);
      const beforeBody = (await beforeRes.json()) as { ok: boolean; agentConfigured: boolean };
      assert.equal(beforeBody.ok, true);
      assert.equal(beforeBody.agentConfigured, false);

      const secretApiKey = 'AIzaSyTestSecretKeyNotExposed1234567890';
      const saveRes = await fetch(`${hub.url}/api/managed/providers/config`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          activeProvider: 'gemini',
          providerId: 'gemini',
          model: 'auto',
          setActive: true,
          apiKey: secretApiKey,
        }),
      });
      assert.equal(saveRes.status, 200);

      const afterRes = await fetch(`${hub.url}/api/status`);
      assert.equal(afterRes.status, 200);
      const afterText = await afterRes.text();
      assert.equal(afterText.includes(secretApiKey), false, '/api/status must never leak API keys');
      const afterBody = JSON.parse(afterText) as { ok: boolean; agentConfigured: boolean };
      assert.equal(afterBody.ok, true);
      assert.equal(afterBody.agentConfigured, true);
    } finally {
      await hub.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  }

  // 2. Provisioned external BYO MCP agent user
  {
    const baseDir = mkdtempSync(join(tmpdir(), 'hi0-status-external-'));
    const hub = await createHubServer({ port: 0, baseDataDir: baseDir });
    try {
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };
      const beforeRes = await fetch(`${hub.url}/api/status`);
      const beforeBody = (await beforeRes.json()) as { ok: boolean; agentConfigured: boolean };
      assert.equal(beforeBody.agentConfigured, false);

      const createRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'cursor',
          displayName: 'Cursor',
          source: 'manual',
        }),
      });
      assert.equal(createRes.status, 200);
      const created = (await createRes.json()) as { ok: boolean; token?: string };
      assert.equal(created.ok, true);

      const afterRes = await fetch(`${hub.url}/api/status`);
      assert.equal(afterRes.status, 200);
      const afterText = await afterRes.text();
      if (created.token) {
        assert.equal(afterText.includes(created.token), false, '/api/status must never leak user tokens');
      }
      const afterBody = JSON.parse(afterText) as { ok: boolean; agentConfigured: boolean };
      assert.equal(afterBody.ok, true);
      assert.equal(afterBody.agentConfigured, true);
    } finally {
      await hub.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  }
});

test('hub GET /api/clipboard returns guest clipboard text, rejects read-only viewers, and handles missing/failing VM drivers', async () => {
  assert.equal(isAllowedViewerApiRoute('GET', '/api/clipboard', true), true);
  assert.equal(isAllowedViewerApiRoute('GET', '/api/clipboard', false), false);
  assert.equal(isAllowedViewerApiRoute('HEAD', '/api/clipboard', true), true);
  assert.equal(isAllowedViewerApiRoute('HEAD', '/api/clipboard', false), false);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/clipboard', true), true);
  assert.equal(isAllowedViewerApiRoute('POST', '/api/clipboard', false), false);

  // 1. Missing VM driver returns 503 with Cache-Control: no-store
  {
    const hubNoVm = await createHubServer({ port: 0 });
    try {
      const res = await fetch(`${hubNoVm.url}/api/clipboard`, {
        headers: { 'X-Hi0-Session-Token': hubNoVm.sessionToken },
      });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = (await res.json()) as { ok: boolean; error?: string };
      assert.equal(body.ok, false);
      assert.ok(body.error && body.error.length > 0);
    } finally {
      await hubNoVm.close();
    }
  }

  // 2. Active VM driver returns guest clipboard text, enforces viewer control scope, and handles errors
  {
    const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-clipboard-route-'));
    const wsDir = join(tmpDir, 'space');
    mkdirSync(wsDir, { recursive: true });
    let nextClipboardResult: string | Error = 'copied from guest';
    const stubVm = {
      async status() {
        return {
          runtime: 'apple-container' as const,
          vmName: 'hi0-test',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          firewallActive: true,
          blockedCidrs: ['10.0.0.0/8'],
          workspaceDir: wsDir,
          apps: [],
        };
      },
      async ensureRunning() {
        return this.status();
      },
      async launchApp() {
        return { ok: true, pid: 1 };
      },
      async reset() {
        return this.status();
      },
      async getGuestClipboard() {
        if (nextClipboardResult instanceof Error) {
          throw nextClipboardResult;
        }
        return nextClipboardResult;
      },
    };

    const hub = await createHubServer({
      port: 0,
      baseDataDir: join(tmpDir, 'data'),
      workspaceDir: wsDir,
      usersStorePath: join(tmpDir, 'users.json'),
      vm: stubVm,
    });
    try {
      const adminHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };

      // Unauthenticated request is rejected with 401
      const unauthRes = await fetch(`${hub.url}/api/clipboard`);
      assert.equal(unauthRes.status, 401);

      // Full session token succeeds with Cache-Control: no-store
      const okRes = await fetch(`${hub.url}/api/clipboard`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('cache-control'), 'no-store');
      const okBody = (await okRes.json()) as { ok: boolean; text: string };
      assert.deepEqual(okBody, { ok: true, text: 'copied from guest' });

      // Mint collaborator (canControl=true) and readonly (canControl=false) viewer tokens
      const mintViewerToken = async (id: string, trustLevel: 'collaborator' | 'readonly'): Promise<string> => {
        const uRes = await fetch(`${hub.url}/api/users`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ id, displayName: id, trustLevel }),
        });
        const { token } = (await uRes.json()) as { token: string };
        const initRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              clientInfo: { name: 'antigravity' },
              capabilities: {
                extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
              },
            },
          }),
        });
        const sid = initRes.headers.get('mcp-session-id')!;
        const callRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'Mcp-Session-Id': sid,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'hi0_execute', arguments: {} },
          }),
        });
        const callJson = (await callRes.json()) as {
          result: { _meta?: { 'hi0/viewer'?: { token: string } } };
        };
        const vt = callJson.result._meta?.['hi0/viewer']?.token;
        assert.ok(vt, `Expected viewer token for ${id}`);
        return vt;
      };

      const rwToken = await mintViewerToken('clip-rw-viewer', 'collaborator');
      const roToken = await mintViewerToken('clip-ro-viewer', 'readonly');

      const rwRes = await fetch(`${hub.url}/api/clipboard`, {
        headers: { 'X-Hi0-Viewer-Token': rwToken },
      });
      assert.equal(rwRes.status, 200);
      assert.equal(rwRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await rwRes.json(), { ok: true, text: 'copied from guest' });

      const roRes = await fetch(`${hub.url}/api/clipboard`, {
        headers: { 'X-Hi0-Viewer-Token': roToken },
      });
      assert.equal(roRes.status, 403);
      const roBody = (await roRes.json()) as { ok: boolean; code?: string };
      assert.equal(roBody.ok, false);
      assert.equal(roBody.code, 'FORBIDDEN');

      // VM read failure returns 503 with error message
      nextClipboardResult = new Error('wl-paste failed');
      const errRes = await fetch(`${hub.url}/api/clipboard`, {
        headers: { 'X-Hi0-Session-Token': hub.sessionToken },
      });
      assert.equal(errRes.status, 503);
      assert.equal(errRes.headers.get('cache-control'), 'no-store');
      const errBody = (await errRes.json()) as { ok: boolean; error?: string };
      assert.deepEqual(errBody, { ok: false, error: 'wl-paste failed' });
    } finally {
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('hub GET/POST /api/clipboard supports image/png MIME negotiation, 16 MiB cap, privacy takeover locks, and vm-driver payload roundtrip', async () => {
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:http');
  const {
    AppleContainerVmDriver,
    GuestClipboardPayloadTooLargeError,
    MAX_GUEST_CLIPBOARD_IMAGE_BYTES,
  } = await import('../src/vm-driver.js');
  type GuestClipboardPayload = import('../src/vm-driver.js').GuestClipboardPayload;

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nfake-png-body', 'binary');
  const expectedSha256 = createHash('sha256').update(pngBytes).digest('hex');

  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-clipboard-mime-'));
  const wsDir = join(tmpDir, 'space');
  mkdirSync(wsDir, { recursive: true });

  let currentPayload: GuestClipboardPayload = {
    kind: 'image',
    mimeType: 'image/png',
    data: pngBytes,
    sha256: expectedSha256,
  };
  let nextReadError: Error | null = null;
  const writtenPayloads: GuestClipboardPayload[] = [];

  const stubVm = {
    async status() {
      return {
        runtime: 'apple-container' as const,
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        vmRunning: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        workspaceDir: wsDir,
        apps: [],
      };
    },
    async ensureRunning() {
      return this.status();
    },
    async launchApp() {
      return { ok: true, pid: 1 };
    },
    async reset() {
      return this.status();
    },
    async getGuestClipboard() {
      return currentPayload.kind === 'text' ? currentPayload.text : '';
    },
    async setGuestClipboard(text: string) {
      currentPayload = { kind: 'text', text };
      writtenPayloads.push(currentPayload);
    },
    async getGuestClipboardPayload(opts?: { acceptImage?: boolean }) {
      if (nextReadError) throw nextReadError;
      if (currentPayload.kind === 'image' && opts?.acceptImage === false) {
        return { kind: 'text' as const, text: '' };
      }
      return currentPayload;
    },
    async setGuestClipboardPayload(payload: GuestClipboardPayload) {
      currentPayload = payload;
      writtenPayloads.push(payload);
    },
  };

  const hub = await createHubServer({
    port: 0,
    baseDataDir: join(tmpDir, 'data'),
    workspaceDir: wsDir,
    usersStorePath: join(tmpDir, 'users.json'),
    vm: stubVm,
  });

  try {
    const adminHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. GET /api/clipboard with Accept: image/png returns raw PNG bytes + SHA-256 header
    const imgRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
    assert.equal(imgRes.headers.get('cache-control'), 'no-store');
    assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(imgRes.headers.get('x-hi0-clipboard-sha256'), expectedSha256);
    assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

    // 2. GET /api/clipboard without Accept: image/png returns JSON (backwards compatible)
    const jsonOnlyRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(jsonOnlyRes.status, 200);
    assert.match(jsonOnlyRes.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await jsonOnlyRes.json(), { ok: true, text: '' });

    // 3. GET /api/clipboard maps GuestClipboardPayloadTooLargeError to HTTP 413
    nextReadError = new GuestClipboardPayloadTooLargeError('Guest clipboard image exceeds 16 MiB limit');
    const getTooLargeRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(getTooLargeRes.status, 413);
    nextReadError = null;

    // 4. POST /api/clipboard with image/png writes raw PNG bytes and returns sha256
    const uploadedPng = Buffer.from('\x89PNG\r\n\x1a\nuploaded-from-host', 'binary');
    const uploadedSha256 = createHash('sha256').update(uploadedPng).digest('hex');
    const postImgRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'image/png',
      },
      body: uploadedPng,
    });
    assert.equal(postImgRes.status, 200);
    assert.equal(postImgRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await postImgRes.json(), {
      ok: true,
      mimeType: 'image/png',
      bytes: uploadedPng.byteLength,
      sha256: uploadedSha256,
    });
    assert.equal(currentPayload.kind, 'image');
    if (currentPayload.kind === 'image') {
      assert.deepEqual(currentPayload.data, uploadedPng);
    }

    // 5. POST /api/clipboard rejects > 16 MiB image/png with 413
    const oversizedImgRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'image/png',
      },
      body: Buffer.alloc(MAX_GUEST_CLIPBOARD_IMAGE_BYTES + 1, 0x41),
    });
    assert.equal(oversizedImgRes.status, 413);

    // 6. POST /api/clipboard with JSON text > 1 MiB returns 413, valid text returns 200
    const oversizedTextRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ text: 'a'.repeat(1024 * 1024 + 1) }),
    });
    assert.equal(oversizedTextRes.status, 413);

    const postTextRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ text: 'plain text sync' }),
    });
    assert.equal(postTextRes.status, 200);

    // 7. Unsupported Content-Type returns 415; non-PNG signature labeled image/png returns 400
    const badMimeRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'image/jpeg',
      },
      body: Buffer.from([0xff, 0xd8, 0xff]),
    });
    assert.equal(badMimeRes.status, 415);

    const forgedPngRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        'Content-Type': 'image/png',
      },
      body: Buffer.from('<html>not-a-png</html>', 'utf8'),
    });
    assert.equal(forgedPngRes.status, 400);
    assert.equal(forgedPngRes.headers.get('x-content-type-options'), 'nosniff');

    // 8. Collaborator viewer can POST /api/clipboard normally, readonly viewer gets 403,
    //    and during owner privacy takeover collaborator viewer gets 403 on BOTH GET and POST.
    const mintViewerToken = async (id: string, trustLevel: 'collaborator' | 'readonly'): Promise<string> => {
      const uRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ id, displayName: id, trustLevel }),
      });
      const { token } = (await uRes.json()) as { token: string };
      const initRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            clientInfo: { name: 'antigravity' },
            capabilities: {
              extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
            },
          },
        }),
      });
      const sid = initRes.headers.get('mcp-session-id')!;
      const callRes = await fetch(`${hub.url}/mcp?user=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'Mcp-Session-Id': sid,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'hi0_execute', arguments: {} },
        }),
      });
      const callJson = (await callRes.json()) as {
        result: { _meta?: { 'hi0/viewer'?: { token: string } } };
      };
      const vt = callJson.result._meta?.['hi0/viewer']?.token;
      assert.ok(vt);
      return vt;
    };

    const rwToken = await mintViewerToken('clip-img-rw', 'collaborator');
    const roToken = await mintViewerToken('clip-img-ro', 'readonly');

    const rwPostRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Viewer-Token': rwToken,
        'Content-Type': 'image/png',
      },
      body: uploadedPng,
    });
    assert.equal(rwPostRes.status, 200);

    const roPostRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Viewer-Token': roToken,
        'Content-Type': 'image/png',
      },
      body: uploadedPng,
    });
    assert.equal(roPostRes.status, 403);

    // Owner privacy takeover locks both GET and POST for viewers with HTTP 403
    const takeoverRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ clientId: 'local-owner', locked: true }),
    });
    assert.equal(takeoverRes.status, 200);

    const lockedGetRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Viewer-Token': rwToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(lockedGetRes.status, 403);

    const lockedPostRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'POST',
      headers: {
        'X-Hi0-Viewer-Token': rwToken,
        'Content-Type': 'image/png',
      },
      body: uploadedPng,
    });
    assert.equal(lockedPostRes.status, 403);

    // 9. Verify AppleContainerVmDriver getGuestClipboardPayload & setGuestClipboardPayload
    let lastLauncherBody: Buffer | null = null;
    let lastLauncherContentType = '';
    const launcherToken = 'd'.repeat(64);
    const mockLauncher = createServer((req, res) => {
      assert.equal(req.headers['x-hi0-launcher-token'], launcherToken);
      if (req.method === 'POST' && req.url === '/clipboard') {
        lastLauncherContentType = String(req.headers['content-type'] || '');
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          lastLauncherBody = Buffer.concat(chunks);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, bytes: lastLauncherBody.byteLength }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/clipboard') {
        if (String(req.headers.accept || '').includes('image/png') && lastLauncherBody) {
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'X-Hi0-Clipboard-Sha256': uploadedSha256,
          });
          res.end(lastLauncherBody);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, text: 'fallback' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockLauncher.listen(0, '127.0.0.1', r));
    const launcherAddr = mockLauncher.address();
    assert.ok(launcherAddr && typeof launcherAddr === 'object');
    try {
      const vm = new AppleContainerVmDriver({
        baseDataDir: join(tmpDir, 'vm-driver'),
        launcherPort: launcherAddr.port,
        launcherToken,
      });
      await vm.setGuestClipboardPayload({
        kind: 'image',
        mimeType: 'image/png',
        data: uploadedPng,
      });
      assert.equal(lastLauncherContentType, 'image/png');
      assert.deepEqual(lastLauncherBody, uploadedPng);

      const roundtrip = await vm.getGuestClipboardPayload({ acceptImage: true });
      assert.equal(roundtrip.kind, 'image');
      if (roundtrip.kind === 'image') {
        assert.equal(roundtrip.mimeType, 'image/png');
        assert.equal(roundtrip.sha256, uploadedSha256);
        assert.deepEqual(roundtrip.data, uploadedPng);
      }

      const textFallback = await vm.getGuestClipboardPayload({ acceptImage: false });
      assert.deepEqual(textFallback, { kind: 'text', text: 'fallback', sha256: undefined });

      await assert.rejects(
        () =>
          vm.setGuestClipboardPayload({
            kind: 'image',
            mimeType: 'image/png',
            data: Buffer.alloc(MAX_GUEST_CLIPBOARD_IMAGE_BYTES + 1),
          }),
        GuestClipboardPayloadTooLargeError,
      );
    } finally {
      await new Promise<void>((r) => mockLauncher.close(() => r()));
    }
  } finally {
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hub HEAD /api/clipboard, ETag 304 conditional sync, privacy lock on HEAD, and vm-driver HEAD/304 roundtrip', async () => {
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:http');
  const { AppleContainerVmDriver } = await import('../src/vm-driver.js');

  const pngBytes = Buffer.from('\x89PNG\r\n\x1a\nconditional-sync-png', 'binary');
  const pngSha = createHash('sha256').update(pngBytes).digest('hex');
  const pngEtag = `"image/png:${pngSha}"`;
  const textSample = 'conditional-sync-text';
  const textSha = createHash('sha256').update(textSample, 'utf8').digest('hex');
  const textEtag = `"text/plain:${textSha}"`;

  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-clipboard-etag-'));
  const wsDir = join(tmpDir, 'space');
  mkdirSync(wsDir, { recursive: true });

  const launcherToken = 'e'.repeat(64);
  let mode: 'png' | 'text' = 'png';
  const seenRequests: Array<{ method: string; ifNoneMatch: string | undefined }> = [];

  const mockLauncher = createServer((req, res) => {
    assert.equal(req.headers['x-hi0-launcher-token'], launcherToken);
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/clipboard') {
      const ifNoneMatch =
        typeof req.headers['if-none-match'] === 'string'
          ? req.headers['if-none-match']
          : undefined;
      seenRequests.push({ method: req.method, ifNoneMatch });
      const wantsImage = String(req.headers.accept || '').includes('image/png');
      if (mode === 'png' && wantsImage) {
        if (ifNoneMatch === pngEtag) {
          res.writeHead(304, {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ETag: pngEtag,
            'X-Hi0-Clipboard-Sha256': pngSha,
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': pngBytes.byteLength,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ETag: pngEtag,
          'X-Hi0-Clipboard-Sha256': pngSha,
        });
        res.end(req.method === 'HEAD' ? undefined : pngBytes);
        return;
      }
      const jsonBody = JSON.stringify({ ok: true, text: textSample });
      if (ifNoneMatch === textEtag) {
        res.writeHead(304, {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ETag: textEtag,
          'X-Hi0-Clipboard-Sha256': textSha,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(jsonBody),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ETag: textEtag,
        'X-Hi0-Clipboard-Sha256': textSha,
      });
      res.end(req.method === 'HEAD' ? undefined : jsonBody);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => mockLauncher.listen(0, '127.0.0.1', r));
  const launcherAddr = mockLauncher.address();
  assert.ok(launcherAddr && typeof launcherAddr === 'object');

  const vm = new AppleContainerVmDriver({
    baseDataDir: join(tmpDir, 'vm-driver'),
    launcherPort: launcherAddr.port,
    launcherToken,
  });

  const hub = await createHubServer({
    port: 0,
    baseDataDir: join(tmpDir, 'data'),
    workspaceDir: wsDir,
    usersStorePath: join(tmpDir, 'users.json'),
    vm,
  });

  try {
    // 1. HEAD /api/clipboard for PNG returns 200 with ETag + SHA-256 and 0 body bytes
    const headPngRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'HEAD',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(headPngRes.status, 200);
    assert.equal(headPngRes.headers.get('content-type'), 'image/png');
    assert.equal(headPngRes.headers.get('etag'), pngEtag);
    assert.equal(headPngRes.headers.get('x-hi0-clipboard-sha256'), pngSha);
    assert.equal(headPngRes.headers.get('cache-control'), 'no-store');
    assert.equal(headPngRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await headPngRes.arrayBuffer()).byteLength, 0);

    // 2. GET /api/clipboard with matching If-None-Match returns 304 with 0 body bytes
    const notModPngRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
        'If-None-Match': pngEtag,
      },
    });
    assert.equal(notModPngRes.status, 304);
    assert.equal(notModPngRes.headers.get('etag'), pngEtag);
    assert.equal(notModPngRes.headers.get('x-hi0-clipboard-sha256'), pngSha);
    assert.equal(notModPngRes.headers.get('cache-control'), 'no-store');
    assert.equal(notModPngRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await notModPngRes.arrayBuffer()).byteLength, 0);

    // 3. GET /api/clipboard with non-matching If-None-Match returns 200 with PNG and ETag
    const freshPngRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
        'If-None-Match': '"image/png:stale"',
      },
    });
    assert.equal(freshPngRes.status, 200);
    assert.equal(freshPngRes.headers.get('etag'), pngEtag);
    assert.deepEqual(Buffer.from(await freshPngRes.arrayBuffer()), pngBytes);

    // 4. HEAD and 304 for text clipboard
    mode = 'text';
    const headTextRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'HEAD',
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(headTextRes.status, 200);
    assert.match(headTextRes.headers.get('content-type') || '', /application\/json/);
    assert.equal(headTextRes.headers.get('etag'), textEtag);
    assert.equal(headTextRes.headers.get('x-hi0-clipboard-sha256'), textSha);
    assert.equal((await headTextRes.arrayBuffer()).byteLength, 0);

    const notModTextRes = await fetch(`${hub.url}/api/clipboard`, {
      headers: {
        'X-Hi0-Session-Token': hub.sessionToken,
        Accept: 'image/png, application/json',
        'If-None-Match': textEtag,
      },
    });
    assert.equal(notModTextRes.status, 304);
    assert.equal(notModTextRes.headers.get('etag'), textEtag);
    assert.equal((await notModTextRes.arrayBuffer()).byteLength, 0);

    // 5. Direct vm-driver HEAD and 304 return typed metadata results
    mode = 'png';
    const vmHead = await vm.getGuestClipboardPayload({ acceptImage: true, method: 'HEAD' });
    assert.deepEqual(vmHead, {
      kind: 'head',
      mimeType: 'image/png',
      etag: pngEtag,
      sha256: pngSha,
      contentLength: pngBytes.byteLength,
    });
    const vm304 = await vm.getGuestClipboardPayload({
      acceptImage: true,
      ifNoneMatch: pngEtag,
    });
    assert.deepEqual(vm304, {
      kind: 'not-modified',
      etag: pngEtag,
      sha256: pngSha,
    });

    // 6. Owner privacy takeover lock rejects viewer HEAD /api/clipboard with 403
    const adminHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };
    const createUserRes = await fetch(`${hub.url}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        id: 'clip-head-collab',
        displayName: 'clip-head-collab',
        trustLevel: 'collaborator',
      }),
    });
    assert.equal(createUserRes.status, 200);
    const { token: userToken } = (await createUserRes.json()) as { token: string };
    const initRes = await fetch(`${hub.url}/mcp?user=clip-head-collab`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'antigravity' },
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
        },
      }),
    });
    const sid = initRes.headers.get('mcp-session-id')!;
    const callRes = await fetch(`${hub.url}/mcp?user=clip-head-collab`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userToken}`,
        'Mcp-Session-Id': sid,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'hi0_execute', arguments: {} },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { _meta?: { 'hi0/viewer'?: { token: string } } };
    };
    const viewerToken = callJson.result._meta?.['hi0/viewer']?.token;
    assert.ok(viewerToken);

    const takeoverRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ clientId: 'local-owner', locked: true }),
    });
    assert.equal(takeoverRes.status, 200);

    const lockedHeadRes = await fetch(`${hub.url}/api/clipboard`, {
      method: 'HEAD',
      headers: {
        'X-Hi0-Viewer-Token': viewerToken,
        Accept: 'image/png, application/json',
      },
    });
    assert.equal(lockedHeadRes.status, 403);
    assert.equal((await lockedHeadRes.arrayBuffer()).byteLength, 0);

    assert.ok(seenRequests.some((r) => r.method === 'HEAD'));
    assert.ok(seenRequests.some((r) => r.method === 'GET' && r.ifNoneMatch === pngEtag));
  } finally {
    await hub.close();
    await new Promise<void>((r) => mockLauncher.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

