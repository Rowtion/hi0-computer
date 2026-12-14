import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActivityEntry } from '../src/activity.ts';
import { createHubServer } from '../src/server.ts';
import {
  isPrivacySensitiveStep,
  parseTraceWorkDeclaration,
  redactTraceText,
  VisualTraceRecorder,
} from '../src/trace-recorder.ts';

function makeEntry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  const now = Date.now();
  return {
    actionId: `act_${Math.random().toString(36).slice(2, 8)}`,
    client: 'claude-code',
    tier: 'gui',
    tool: 'ui_act',
    summary: 'Clicked Export button',
    status: 'ok',
    startedAt: now - 120,
    finishedAt: now,
    elapsedMs: 120,
    outputTail: '',
    ...overrides,
  };
}

test('redactTraceText scrubs API keys, GitHub tokens, Bearer/Basic/Token headers, AWS ASIA, passwords, and PEM keys', () => {
  const dirty = [
    'curl -H "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload" https://api.example.com',
    'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
    'Authorization: Token tok_abcdef1234567890abcdef',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.deadbeefsignature1234',
    'OPENAI_API_KEY=sk-proj-1234567890abcdef1234567890',
    'SVC=sk-svcacct-1234567890abcdef1234567890',
    'ANT=sk-ant-api03-1234567890abcdef1234567890',
    'GH_TOKEN=ghp_1234567890abcdef1234567890abcdef',
    'AWS_TEMP=ASIA1234567890ABCDEF',
    'https://alice:hunter2pass@git.example.com/repo.git',
    'password=MySecretPassword99',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
  ].join('\n');

  const clean = redactTraceText(dirty);
  assert.equal(clean.includes('supersecretpayload'), false);
  assert.equal(clean.includes('dXNlcjpzZWNyZXRwYXNz'), false);
  assert.equal(clean.includes('tok_abcdef1234567890abcdef'), false);
  assert.equal(clean.includes('deadbeefsignature1234'), false);
  assert.equal(clean.includes('sk-proj-1234567890'), false);
  assert.equal(clean.includes('sk-svcacct-1234567890'), false);
  assert.equal(clean.includes('sk-ant-api03-1234567890'), false);
  assert.equal(clean.includes('ghp_1234567890'), false);
  assert.equal(clean.includes('ASIA1234567890ABCDEF'), false);
  assert.equal(clean.includes('hunter2pass'), false);
  assert.equal(clean.includes('MySecretPassword99'), false);
  assert.equal(clean.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw'), false);
  assert.match(clean, /\[REDACTED/);
  assert.equal(redactTraceText(clean), clean);

  assert.equal(isPrivacySensitiveStep('ui_act', { action: 'fill_credential' }), true);
  assert.equal(isPrivacySensitiveStep('human_takeover', { kind: 'login' }), true);
  assert.equal(isPrivacySensitiveStep('human_takeover', { kind: 'review' }), false);
  assert.equal(isPrivacySensitiveStep('ui_act', { action: 'click' }), false);
});

test('VisualTraceRecorder skips idle/privacy frames, throttles keyframes, enforces retention quota, and strips excluded steps on export', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-rec-'));
  const tracesDir = join(tmp, 'traces');
  let captureCalls = 0;
  let fakeCommitSeq = 1;
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

  const recorder = new VisualTraceRecorder({
    getTracesDir: () => tracesDir,
    captureFrame: () => {
      captureCalls += 1;
      return { data: fakeJpeg, width: 1280, height: 800, commitSeq: fakeCommitSeq };
    },
    maxTraces: 2,
    minFrameIntervalMs: 0,
  });

  try {
    // 1. Headless shell_exec MUST NOT invoke captureFrame (preserves idle energy saving!)
    recorder.recordCompletedActivity(
      makeEntry({
        tool: 'shell_exec',
        tier: 'shell',
        summary: 'Run tests',
        command: 'API_KEY=sk-proj-abcdef1234567890abcdef npm test',
        outputTail: 'PASS </script><script>alert(1)</script>',
      }),
    );
    await recorder.flush();
    assert.equal(captureCalls, 0);

    // 2. Privacy-sensitive fill_credential MUST skip frame capture
    recorder.recordCompletedActivity(
      makeEntry({
        tool: 'ui_act',
        summary: 'Fill saved login',
      }),
      { input: { action: 'fill_credential' } },
    );
    await recorder.flush();
    assert.equal(captureCalls, 0);

    // 3. Normal GUI click captures a JPEG keyframe
    recorder.recordCompletedActivity(
      makeEntry({
        tool: 'ui_act',
        summary: 'Click Publish',
        highlight: { x: 400, y: 300, width: 120, height: 40, space: 'viewport_logical' },
      }),
      { input: { action: 'click' } },
    );
    await recorder.flush();
    assert.equal(captureCalls, 1);

    // 4. Same commitSeq is deduplicated (no duplicate JPEG written)
    recorder.recordCompletedActivity(
      makeEntry({ tool: 'ui_act', summary: 'Hover tooltip' }),
      { input: { action: 'hover' } },
    );
    await recorder.flush();
    const traceId = recorder.getActiveTraceId()!;
    const rec = recorder.getTrace(traceId)!;
    assert.equal(rec.stepCount, 4);
    assert.equal(rec.frameCount, 1);
    assert.equal(rec.steps[0].command?.includes('sk-proj-abcdef'), false);
    assert.equal(rec.steps[1].privacySkippedFrame, true);
    assert.ok(rec.steps[2].frameFile);
    assert.equal(rec.steps[3].frameFile, undefined);

    // 5. Curate excludes sensitive step cleanly, embeds kept frame, and dead methods are pruned
    assert.equal('clearAllTraces' in recorder, false);
    assert.equal('readTraceFrame' in recorder, false);
    const curated = recorder.buildCuratedTrace(traceId, {
      title: 'Clean Demo',
      excludeSeqs: [2],
    })!;
    assert.equal(curated.trace.stepCount, 3);
    assert.equal(Object.keys(curated.framesBase64).length, 1);
    assert.equal(curated.trace.steps.some((s) => s.summary.includes('Fill saved login')), false);

    // 6. Quota retention: maxTraces=2 evicts oldest when 3rd trace starts
    fakeCommitSeq = 2;
    recorder.startNewRun('Run 2');
    recorder.recordCompletedActivity(makeEntry({ summary: 'Run 2 step' }));
    await recorder.flush();
    fakeCommitSeq = 3;
    recorder.startNewRun('Run 3');
    recorder.recordCompletedActivity(makeEntry({ summary: 'Run 3 step' }));
    await recorder.flush();
    const listed = recorder.listTraces();
    assert.equal(listed.length, 2);
    assert.equal(listed.some((t) => t.id === traceId), false);
  } finally {
    await recorder.flush();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Hub serves in-memory live execution stream without writing .hi0/traces to disk', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-hub-'));
  const wsDir = join(tmp, 'space');
  mkdirSync(wsDir, { recursive: true });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmp, 'data'),
    workspaceDir: wsDir,
    vm: {
      status: async () => ({ vmRunning: true, waylandReady: true, apps: [] }),
      launchApp: async () => ({ ok: true }),
      execShell: async () => ({
        exitCode: 0,
        stdout: 'Build succeeded',
        stderr: '',
        cwd: '/workspace',
        user: 'shelluser' as const,
      }),
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'shell_exec',
        input: { command: 'echo Bearer superSecretToken1234567890' },
      }),
    });
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        tool: 'workspace_files',
        input: { action: 'write', path: 'out/hello.txt', content: 'hi' },
      }),
    });

    const liveRes = await fetch(`${hub.url}/api/traces/live`, { headers: authHeaders });
    assert.equal(liveRes.status, 200);
    const liveBody = (await liveRes.json()) as {
      ok: boolean;
      hierarchies: Array<{ traceId: string; stepCount: number }>;
    };
    assert.equal(liveBody.ok, true);
    assert.equal(liveBody.hierarchies.length, 1);
    assert.equal(liveBody.hierarchies[0].stepCount, 2);

    // Must NOT persist trace files or JPEG frames to disk
    assert.equal(existsSync(join(wsDir, '.hi0', 'traces')), false);

    // Player & export endpoints are removed
    const traceId = liveBody.hierarchies[0].traceId;
    const playerRes = await fetch(`${hub.url}/api/traces/${encodeURIComponent(traceId)}/player`, {
      headers: authHeaders,
    });
    assert.equal(playerRes.status, 404);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('VisualTraceRecorder buckets concurrent external MCP sessions separately by sessionId', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-buckets-'));
  const wsDir = join(tmp, 'space');
  mkdirSync(wsDir, { recursive: true });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmp, 'data'),
    workspaceDir: wsDir,
    vm: {
      status: async () => ({ vmRunning: true, waylandReady: true, apps: [] }),
      launchApp: async () => ({ ok: true }),
      execShell: async (cmd) => ({
        exitCode: 0,
        stdout: `ran:${cmd}`,
        stderr: '',
        cwd: '/workspace',
        user: 'shelluser' as const,
      }),
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // Register both external agent users (matching human-confirmed setup)
    for (const u of ['claude-code', 'cursor']) {
      await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: u, displayName: u }),
      });
    }

    // Interleave actions from two different MCP sessions simultaneously
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Client': 'claude-code',
        'Mcp-Session-Id': 'stdio_claude_1',
        ...authHeaders,
      },
      body: JSON.stringify({ tool: 'shell_exec', input: { command: 'echo claude-1' } }),
    });
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Client': 'cursor',
        'Mcp-Session-Id': 'stdio_cursor_2',
        ...authHeaders,
      },
      body: JSON.stringify({ tool: 'shell_exec', input: { command: 'echo cursor-1' } }),
    });
    await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hi0-Client': 'claude-code',
        'Mcp-Session-Id': 'stdio_claude_1',
        ...authHeaders,
      },
      body: JSON.stringify({ tool: 'shell_exec', input: { command: 'echo claude-2' } }),
    });

    const listRes = await fetch(`${hub.url}/api/traces`, { headers: authHeaders });
    const listBody = (await listRes.json()) as {
      ok: boolean;
      activeTraceIds: Record<string, string>;
      traces: Array<{ id: string; sessionId?: string; stepCount: number; active: boolean }>;
    };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.traces.length, 2);
    const claudeTrace = listBody.traces.find((t) => t.sessionId === 'stdio_claude_1');
    const cursorTrace = listBody.traces.find((t) => t.sessionId === 'stdio_cursor_2');
    assert.ok(claudeTrace && cursorTrace);
    assert.notEqual(claudeTrace.id, cursorTrace.id);
    assert.equal(claudeTrace.stepCount, 2);
    assert.equal(cursorTrace.stepCount, 1);
    assert.equal(claudeTrace.active, true);
    assert.equal(cursorTrace.active, true);

    // Splitting only claude's session leaves cursor's bucket active untouched
    await fetch(`${hub.url}/api/traces/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ sessionId: 'stdio_claude_1' }),
    });
    const afterSplit = (await (await fetch(`${hub.url}/api/traces`, { headers: authHeaders })).json()) as {
      activeTraceIds: Record<string, string>;
    };
    assert.equal(afterSplit.activeTraceIds['stdio_claude_1'], undefined);
    assert.equal(afterSplit.activeTraceIds['stdio_cursor_2'], cursorTrace.id);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('3-tier Session -> Turn -> Step hierarchy promotes auto-titles past probes, splits turns, renames via PATCH, and exports single turn', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-3tier-'));
  const tracesDir = join(tmp, 'traces');
  const t0 = 1_700_000_000_000;

  const recorder = new VisualTraceRecorder({
    getTracesDir: () => tracesDir,
    turnIdleSplitMs: 30_000,
    sessionIdleSplitMs: 30 * 60_000,
  });

  try {
    // Turn 1 starts with low-signal probe app_list, then meaningful workspace_files.edit -> title MUST auto-promote!
    const m1 = recorder.recordCompletedActivity(
      makeEntry({
        tool: 'app_list',
        tier: 'meta',
        summary: '列出当前运行应用',
        startedAt: t0,
        finishedAt: t0 + 40,
        elapsedMs: 40,
      }),
      { sessionId: 'sess-dev', workspaceName: 'analytics-web' },
    );
    assert.ok(m1);
    assert.equal(m1.traceTitle, 'claude-code · analytics-web');
    assert.equal(m1.turnId, 'turn_1');

    const m2 = recorder.recordCompletedActivity(
      makeEntry({
        tool: 'workspace_files',
        tier: 'files',
        summary: '修改 ChartPanel.tsx 深色主题',
        startedAt: t0 + 2_000,
        finishedAt: t0 + 2_100,
        elapsedMs: 100,
        workspaceDiff: ['/host/analytics-web/src/ChartPanel.tsx'],
      }),
      { sessionId: 'sess-dev', input: { action: 'edit' } },
    );
    assert.ok(m2);
    assert.equal(m2.traceId, m1.traceId);
    assert.equal(m2.turnId, 'turn_1');
    assert.equal(m2.turnTitle, '修改 ChartPanel.tsx 深色主题');

    // 45s idle gap (> 30s turnIdleSplitMs, < 30m sessionIdleSplitMs) -> SAME Session, NEW Turn #2!
    const m3 = recorder.recordCompletedActivity(
      makeEntry({
        tool: 'shell_exec',
        tier: 'shell',
        summary: '运行单元测试并生成报告',
        command: 'pnpm test',
        startedAt: t0 + 48_000,
        finishedAt: t0 + 50_000,
        elapsedMs: 2_000,
      }),
      { sessionId: 'sess-dev' },
    );
    assert.ok(m3);
    assert.equal(m3.traceId, m1.traceId);
    assert.equal(m3.turnId, 'turn_2');
    assert.equal(m3.turnTitle, '运行单元测试并生成报告');

    // Explicit human takeover boundary -> SAME Session, NEW Turn #3!
    recorder.markTurnBoundary('sess-dev');
    const m4 = recorder.recordCompletedActivity(
      makeEntry({
        tool: 'ui_act',
        tier: 'gui',
        summary: '点击导出 PDF 报告',
        startedAt: t0 + 52_000,
        finishedAt: t0 + 52_400,
        elapsedMs: 400,
      }),
      { sessionId: 'sess-dev', input: { action: 'click' } },
    );
    assert.ok(m4);
    assert.equal(m4.traceId, m1.traceId);
    assert.equal(m4.turnId, 'turn_3');
    await recorder.flush();

    const full = recorder.getTrace(m1.traceId)!;
    assert.equal(full.turnCount, 3);
    assert.equal(full.turns.length, 3);
    assert.equal(full.turns[0].title, '修改 ChartPanel.tsx 深色主题');
    assert.equal(full.turns[0].stepCount, 2);
    assert.equal(full.turns[1].title, '运行单元测试并生成报告');
    assert.equal(full.turns[1].stepCount, 1);
    assert.equal(full.turns[2].title, '点击导出 PDF 报告');

    // Rename Session & Turn #2
    const renamed = recorder.renameTrace(m1.traceId, {
      title: 'Analytics Web 升级',
      turnId: 'turn_2',
      turnTitle: '全量回归验证',
    })!;
    assert.equal(renamed.title, 'Analytics Web 升级');
    assert.equal(renamed.turns[1].title, '全量回归验证');

    // Export ONLY Turn #2 -> single-turn curated share artifact!
    const singleTurn = recorder.buildCuratedTrace(m1.traceId, { turnId: 'turn_2' })!;
    assert.equal(singleTurn.trace.title, '全量回归验证');
    assert.equal(singleTurn.trace.turnCount, 1);
    assert.equal(singleTurn.trace.stepCount, 1);
    assert.equal(singleTurn.trace.steps[0].summary, '运行单元测试并生成报告');
  } finally {
    await recorder.flush();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('External MCP JSON declare protocol pins Session/Turn across idle gaps, separates stdio multi-chats, backfills Call 2, and resumes from disk across clients', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-declare-'));
  const wsDir = join(tmp, 'space');
  mkdirSync(wsDir, { recursive: true });

  // Unit check: forgiving declaration parser
  assert.deepEqual(
    parseTraceWorkDeclaration({ sessionTitle: 'Q4 报表', turnTitle: '画柱状图' }),
    { action: 'new_session', sessionTitle: 'Q4 报表', turnTitle: '画柱状图' },
  );
  assert.deepEqual(
    parseTraceWorkDeclaration({ sessionId: 'tr_2026_abc123', turnTitle: '改深色主题' }),
    { action: 'new_turn', sessionId: 'tr_2026_abc123', turnTitle: '改深色主题' },
  );
  assert.equal(parseTraceWorkDeclaration({ sessionId: '../etc/passwd' }), null);

  // Unit check: declared turn NEVER splits on idle (even 5 min pause); undeclared splits on root switch, not 45s pause
  const unitTracesDir = join(tmp, 'unit-traces');
  const t0 = 1_700_000_000_000;
  const rec = new VisualTraceRecorder({ getTracesDir: () => unitTracesDir });
  const pinned = rec.applyDeclaration(
    { action: 'new_session', sessionTitle: '整理销售报表', turnTitle: '清洗 CSV 数据' },
    { sessionId: 'stdio_shared', client: 'cursor', now: t0 },
  )!;
  assert.equal(pinned.traceTitle, '整理销售报表');
  assert.equal(pinned.turnId, 'turn_1');
  assert.equal(pinned.turnTitle, '清洗 CSV 数据');
  assert.equal(pinned.traceSource, 'declared');

  const s1 = rec.recordCompletedActivity(
    makeEntry({ client: 'cursor', tool: 'shell_exec', tier: 'shell', summary: 'Run clean.py', startedAt: t0 + 100, finishedAt: t0 + 300 }),
    { sessionId: 'stdio_shared' },
  )!;
  // 5 minutes later (LLM thinking / local edits), NO declare passed -> stays pinned in turn_1!
  const s2 = rec.recordCompletedActivity(
    makeEntry({ client: 'cursor', tool: 'shell_exec', tier: 'shell', summary: 'Run plot.py', startedAt: t0 + 5 * 60_000, finishedAt: t0 + 5 * 60_000 + 200 }),
    { sessionId: 'stdio_shared' },
  )!;
  assert.equal(s2.traceId, s1.traceId);
  assert.equal(s2.turnId, 'turn_1');
  assert.equal(s2.traceSource, 'declared');

  // Undeclared transport does NOT split on 45s thinking gap, DOES split on workspace root switch
  const u1 = rec.recordCompletedActivity(
    makeEntry({ client: 'raw-bot', tool: 'shell_exec', tier: 'shell', summary: 'Build alpha', startedAt: t0, finishedAt: t0 + 100 }),
    { sessionId: 'stdio_raw', workspaceName: 'repo-a' },
  )!;
  const u2 = rec.recordCompletedActivity(
    makeEntry({ client: 'raw-bot', tool: 'shell_exec', tier: 'shell', summary: 'Test alpha', startedAt: t0 + 45_000, finishedAt: t0 + 45_200 }),
    { sessionId: 'stdio_raw', workspaceName: 'repo-a' },
  )!;
  assert.equal(u2.turnId, u1.turnId);
  assert.equal(u2.traceSource, 'inferred');
  rec.onWorkspaceRootChanged('stdio_raw', 'repo-b');
  const u3 = rec.recordCompletedActivity(
    makeEntry({ client: 'raw-bot', tool: 'shell_exec', tier: 'shell', summary: 'Build beta', startedAt: t0 + 47_000, finishedAt: t0 + 47_200 }),
    { sessionId: 'stdio_raw', workspaceName: 'repo-b' },
  )!;
  assert.equal(u3.traceId, u1.traceId);
  assert.equal(u3.turnId, 'turn_2');
  await rec.flush();

  // End-to-end Hub test: long-lived stdio multi-chats, cross-client resume, backfill, and one-time reminder
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmp, 'data'),
    workspaceDir: wsDir,
    vm: {
      status: async () => ({ vmRunning: true, waylandReady: true, apps: [] }),
      launchApp: async () => ({ ok: true }),
      execShell: async (cmd) => ({
        exitCode: 0,
        stdout: `ok:${cmd}`,
        stderr: '',
        cwd: '/workspace',
        user: 'shelluser' as const,
      }),
    },
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    for (const u of ['cursor', 'claude-code', 'lazy-agent']) {
      await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: u, displayName: u }),
      });
    }

    const callTool = async (
      client: string,
      mcpSessionId: string,
      tool: string,
      input: Record<string, unknown>,
    ) => {
      const res = await fetch(`${hub.url}/api/mcp/call`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Client': client,
          'Mcp-Session-Id': mcpSessionId,
          ...authHeaders,
        },
        body: JSON.stringify({ tool, input }),
      });
      return (await res.json()) as { ok: boolean; data?: Record<string, unknown> };
    };

    // 1. Chat A over long-lived stdio_cursor_pipe declares new_session on app_list (0 extra rounds)
    const chatA1 = await callTool('cursor', 'stdio_cursor_pipe', 'app_list', {
      declare: {
        action: 'new_session',
        sessionTitle: '整理 Q4 销售报表',
        turnTitle: '查看应用并准备表格数据',
      },
    });
    assert.equal(chatA1.ok, true);
    const traceSessionA = chatA1.data?.traceSession as {
      sessionId: string;
      sessionTitle: string;
      turnId: string;
      turnTitle: string;
      source: string;
    };
    assert.ok(traceSessionA?.sessionId);
    assert.equal(traceSessionA.sessionTitle, '整理 Q4 销售报表');
    assert.equal(traceSessionA.turnId, 'turn_1');
    assert.equal(traceSessionA.source, 'declared');
    assert.equal(chatA1.data?._hi0TraceHint, undefined);

    // 2. Follow-up call in Chat A omits declare -> stays pinned in Chat A turn_1
    const chatA2 = await callTool('cursor', 'stdio_cursor_pipe', 'shell_exec', {
      command: 'echo step-2',
    });
    assert.equal(chatA2.ok, true);
    assert.equal(chatA2.data?._hi0TraceHint, undefined);

    // 3. Turn 2 in Chat A declares new_turn with sessionId
    const chatA3 = await callTool('cursor', 'stdio_cursor_pipe', 'shell_exec', {
      command: 'echo dark-theme-pdf',
      declare: {
        action: 'new_turn',
        sessionId: traceSessionA.sessionId,
        turnTitle: '切换深色主题并导出 PDF',
      },
    });
    assert.equal(chatA3.ok, true);
    const traceSessionA2 = chatA3.data?.traceSession as { sessionId: string; turnId: string; turnTitle: string };
    assert.equal(traceSessionA2.sessionId, traceSessionA.sessionId);
    assert.equal(traceSessionA2.turnId, 'turn_2');
    assert.equal(traceSessionA2.turnTitle, '切换深色主题并导出 PDF');

    // 4. User opens Chat B over the EXACT SAME stdio_cursor_pipe -> declares new_session -> separate trace!
    const chatB1 = await callTool('cursor', 'stdio_cursor_pipe', 'shell_exec', {
      command: 'echo fix-login-css',
      declare: {
        action: 'new_session',
        sessionTitle: '修复登录页样式',
        turnTitle: '检查按钮对齐问题',
      },
    });
    const traceSessionB = chatB1.data?.traceSession as { sessionId: string; sessionTitle: string };
    assert.notEqual(traceSessionB.sessionId, traceSessionA.sessionId);
    assert.equal(traceSessionB.sessionTitle, '修复登录页样式');

    // 5. Cross-client resume: claude-code calls app_list, sees recentSessions including Chat A,
    //    then resumes Chat A's turn_2 via continue_turn (and bare app_list temp trace is cleaned up!)
    const claudeList = await callTool('claude-code', 'stdio_claude_new', 'app_list', {});
    const recent = claudeList.data?.recentSessions as Array<{ sessionId: string; sessionTitle: string }>;
    assert.ok(Array.isArray(recent) && recent.some((r) => r.sessionId === traceSessionA.sessionId));
    assert.equal(typeof claudeList.data?._hi0TraceHint, 'string');

    const claudeResume = await callTool('claude-code', 'stdio_claude_new', 'shell_exec', {
      command: 'echo polish-pdf',
      declare: {
        action: 'continue_turn',
        sessionId: traceSessionA.sessionId,
        turnId: 'turn_2',
      },
    });
    assert.equal(
      (claudeResume.data?.traceSession as { sessionId: string; turnId: string }).sessionId,
      traceSessionA.sessionId,
    );
    assert.equal(
      (claudeResume.data?.traceSession as { sessionId: string; turnId: string }).turnId,
      'turn_2',
    );

    // 6. Undeclared agent gets one-time reminder on Call 1, then declares on Call 2 -> backfills Call 1 in place!
    const lazy1 = await callTool('lazy-agent', 'stdio_lazy', 'shell_exec', { command: 'echo first' });
    assert.equal(typeof lazy1.data?._hi0TraceHint, 'string');
    const lazy2 = await callTool('lazy-agent', 'stdio_lazy', 'shell_exec', {
      command: 'echo second',
      declare: {
        action: 'new_session',
        sessionTitle: '补发的会话标题',
        turnTitle: '补发的对话目标',
      },
    });
    assert.equal(lazy2.data?._hi0TraceHint, undefined);
    const lazyTraceId = (lazy2.data?.traceSession as { sessionId: string }).sessionId;

    // Verify all persisted traces are clean & exact (no orphan probe trace from claudeList or lazy1!)
    const allTraces = (await (await fetch(`${hub.url}/api/traces`, { headers: authHeaders })).json()) as {
      traces: Array<{ id: string; title: string; stepCount: number; turnCount: number; source?: string }>;
    };
    assert.equal(allTraces.traces.length, 3);

    const detailA = (
      await (
        await fetch(`${hub.url}/api/traces/${encodeURIComponent(traceSessionA.sessionId)}`, {
          headers: authHeaders,
        })
      ).json()
    ) as {
      trace: { title: string; source: string; turnCount: number; stepCount: number; clients: string[]; turns: Array<{ id: string; stepCount: number }> };
    };
    assert.equal(detailA.trace.title, '整理 Q4 销售报表');
    assert.equal(detailA.trace.source, 'declared');
    assert.equal(detailA.trace.turnCount, 2);
    assert.equal(detailA.trace.stepCount, 4); // app_list + step-2 + dark-theme-pdf + claude polish-pdf
    assert.equal(detailA.trace.turns[0].stepCount, 2);
    assert.equal(detailA.trace.turns[1].stepCount, 2);
    assert.ok(detailA.trace.clients.includes('cursor') && detailA.trace.clients.includes('claude-code'));

    const detailLazy = (
      await (
        await fetch(`${hub.url}/api/traces/${encodeURIComponent(lazyTraceId)}`, {
          headers: authHeaders,
        })
      ).json()
    ) as {
      trace: { title: string; source: string; stepCount: number; turns: Array<{ title: string; stepCount: number }> };
    };
    assert.equal(detailLazy.trace.title, '补发的会话标题');
    assert.equal(detailLazy.trace.source, 'declared');
    assert.equal(detailLazy.trace.stepCount, 2); // Both lazy1 AND lazy2 unified in place!
    assert.equal(detailLazy.trace.turns[0].title, '补发的对话目标');
    assert.equal(detailLazy.trace.turns[0].stepCount, 2);
  } finally {
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('4-tier L1-L4 hierarchy coalesces reads/edits/searches/tests/GUI probes into L3 phases, tracks L2 plan progress, and serves /api/traces/live', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-4tier-'));
  const tracesDir = join(tmp, 'traces');
  const t0 = 1_700_100_000_000;
  const rec = new VisualTraceRecorder({ getTracesDir: () => tracesDir });

  try {
    // 1. Declare Session + Turn + 5-step Plan (L1 + L2)
    const decl = rec.applyDeclaration(
      {
        action: 'new_session',
        sessionTitle: 'Fix billing invoice calculation',
        turnTitle: 'Update invoice logic and test suite',
        plan: [
          'Read billing files',
          'Locate call sites',
          'Edit invoice.ts',
          'Update test files',
          'Run tests',
        ],
      },
      {
        sessionId: 'stdio_sonnet',
        client: 'claude-code',
        userId: 'claude-code',
        userDisplayName: 'Claude Sonnet',
        userColor: '#d97757',
        now: t0,
      },
    )!;
    assert.equal(decl.planStepIndex, 1);
    assert.equal(decl.planTotalSteps, 5);

    // 2. Four consecutive workspace_files(read) -> coalesce into ONE L3 Phase "Read 4 files"!
    for (let i = 1; i <= 4; i += 1) {
      rec.recordCompletedActivity(
        makeEntry({
          client: 'claude-code',
          userId: 'claude-code',
          userDisplayName: 'Claude Sonnet',
          userColor: '#d97757',
          tool: 'workspace_files',
          tier: 'files',
          summary: `Read file ${i}`,
          startedAt: t0 + i * 200,
          finishedAt: t0 + i * 200 + 150,
          elapsedMs: 150,
        }),
        { sessionId: 'stdio_sonnet', input: { action: 'read', path: `/workspace/src/billing/f${i}.ts` } },
      );
    }

    // 3. Search command -> ONE L3 Phase "Found 3 matches"
    rec.recordCompletedActivity(
      makeEntry({
        client: 'claude-code',
        userId: 'claude-code',
        tool: 'shell_exec',
        tier: 'shell',
        summary: 'rg computeInvoice',
        command: 'rg computeInvoice src/',
        exitCode: 0,
        outputTail: 'src/a.ts:10\nsrc/b.ts:24\nsrc/c.ts:55',
        startedAt: t0 + 1_200,
        finishedAt: t0 + 1_500,
        elapsedMs: 300,
      }),
      { sessionId: 'stdio_sonnet', input: { command: 'rg computeInvoice src/' } },
    );

    // 4. Edit single source file -> ONE L3 Phase "Edited src/billing/invoice.ts"
    rec.recordCompletedActivity(
      makeEntry({
        client: 'claude-code',
        userId: 'claude-code',
        tool: 'workspace_files',
        tier: 'files',
        summary: 'Edit invoice.ts',
        startedAt: t0 + 2_000,
        finishedAt: t0 + 2_500,
        elapsedMs: 500,
      }),
      { sessionId: 'stdio_sonnet', input: { action: 'edit', path: '/workspace/src/billing/invoice.ts' } },
    );

    // 5. Advance plan to step 4 with explicit phaseTitle -> two edits coalesce under declared phase!
    const adv = rec.applyDeclaration(
      { action: 'continue_turn', stepIndex: 4, phaseTitle: 'Updating 2 test files' },
      { sessionId: 'stdio_sonnet', client: 'claude-code', userId: 'claude-code', now: t0 + 3_000 },
    )!;
    assert.equal(adv.planStepIndex, 4);
    assert.equal(adv.planTotalSteps, 5);
    assert.equal(adv.liveHierarchy?.plan?.steps[2].status, 'done');
    assert.equal(adv.liveHierarchy?.plan?.steps[3].status, 'active');

    // Preview while running step 4 -> liveHierarchy reflects running phase immediately!
    const livePreview = rec.peekLiveMeta(
      {
        client: 'claude-code',
        userId: 'claude-code',
        userDisplayName: 'Claude Sonnet',
        userColor: '#d97757',
        summary: 'Edit test 1',
        tool: 'workspace_files',
      },
      { sessionId: 'stdio_sonnet', input: { action: 'edit', path: '/workspace/tests/inv1.test.ts' }, now: t0 + 3_050 },
    );
    assert.equal(livePreview.phaseTitle, 'Updating 2 test files');
    assert.equal(livePreview.liveHierarchy?.turnStatus, 'running');
    assert.equal(
      livePreview.liveHierarchy?.phases.find((p) => p.id === livePreview.phaseId)?.status,
      'running',
    );

    for (const tf of ['/workspace/tests/inv1.test.ts', '/workspace/tests/inv2.test.ts']) {
      rec.recordCompletedActivity(
        makeEntry({
          client: 'claude-code',
          userId: 'claude-code',
          tool: 'workspace_files',
          tier: 'files',
          summary: `Edit ${tf}`,
          startedAt: t0 + 3_100,
          finishedAt: t0 + 3_300,
          elapsedMs: 200,
        }),
        { sessionId: 'stdio_sonnet', input: { action: 'edit', path: tf } },
      );
    }

    // 6. Test run in a new un-declared phase (step 5) -> parsed outcome "Tests passed (144)"
    rec.applyDeclaration(
      { action: 'continue_turn', stepIndex: 5, phaseTitle: 'Run tests' },
      { sessionId: 'stdio_sonnet', client: 'claude-code', userId: 'claude-code', now: t0 + 4_000 },
    );
    const doneMeta = rec.recordCompletedActivity(
      makeEntry({
        client: 'claude-code',
        userId: 'claude-code',
        tool: 'shell_exec',
        tier: 'shell',
        summary: 'pnpm test',
        command: 'pnpm --filter @hi0/wland-hub test',
        exitCode: 0,
        outputTail: 'ℹ tests 144\nℹ pass 144\nℹ fail 0',
        startedAt: t0 + 4_100,
        finishedAt: t0 + 5_100,
        elapsedMs: 1_000,
      }),
      { sessionId: 'stdio_sonnet', input: { command: 'pnpm --filter @hi0/wland-hub test' } },
    )!;
    assert.equal(doneMeta.planStepIndex, 5);

    // 7. GUI workflow absorbs ui_observe + ui_wait silently into the active GUI phase
    rec.applyDeclaration(
      { action: 'new_turn', sessionId: decl.traceId, turnTitle: 'Export chart in LibreOffice' },
      { sessionId: 'stdio_sonnet', client: 'claude-code', userId: 'claude-code', now: t0 + 6_000 },
    );
    rec.recordCompletedActivity(
      makeEntry({ client: 'claude-code', tool: 'app_launch', tier: 'gui', summary: 'Launch LibreOffice', startedAt: t0 + 6_100, finishedAt: t0 + 6_300, elapsedMs: 200 }),
      { sessionId: 'stdio_sonnet', input: { app: 'libreoffice' } },
    );
    rec.recordCompletedActivity(
      makeEntry({ client: 'claude-code', tool: 'ui_observe', tier: 'gui', summary: 'Observe LibreOffice', startedAt: t0 + 6_400, finishedAt: t0 + 6_500, elapsedMs: 100 }),
      { sessionId: 'stdio_sonnet', input: {} },
    );
    rec.recordCompletedActivity(
      makeEntry({ client: 'claude-code', tool: 'ui_act', tier: 'gui', summary: 'Click Export PDF', savedPath: 'out/q4.pdf', startedAt: t0 + 6_600, finishedAt: t0 + 6_900, elapsedMs: 300 }),
      { sessionId: 'stdio_sonnet', input: { action: 'click', query: 'Export PDF' } },
    );
    await rec.flush();

    const full = rec.getTrace(decl.traceId)!;
    assert.equal(full.turns.length, 2);
    // Turn 1: 9 raw L4 steps folded into 5 crisp L3 phases!
    const t1 = full.turns[0];
    assert.equal(t1.stepCount, 9);
    assert.equal(t1.phases.length, 5);
    assert.equal(t1.phases[0].kind, 'read');
    assert.equal(t1.phases[0].title, 'Read 4 files');
    assert.equal(t1.phases[0].stepSeqs.length, 4);
    assert.equal(t1.phases[0].elapsedMs, 600);
    assert.equal(t1.phases[1].kind, 'search');
    assert.equal(t1.phases[1].title, 'Found 3 matches');
    assert.equal(t1.phases[2].kind, 'edit');
    assert.equal(t1.phases[2].title, 'Edited src/billing/invoice.ts');
    assert.equal(t1.phases[3].title, 'Updating 2 test files');
    assert.equal(t1.phases[3].stepCount, 2);
    assert.equal(t1.phases[4].kind, 'test');
    assert.equal(t1.plan?.steps.every((s) => s.status === 'done'), true); // Auto-finalized on turn_2!

    // Turn 2: app_launch + ui_observe + ui_act collapsed into ONE GUI phase with outcome title!
    const t2 = full.turns[1];
    assert.equal(t2.stepCount, 3);
    assert.equal(t2.phases.length, 1);
    assert.equal(t2.phases[0].kind, 'gui');
    assert.equal(t2.phases[0].title, 'Created q4.pdf in LibreOffice');

    // Live hierarchies snapshot works synchronously
    const liveList = rec.getLiveHierarchies();
    assert.equal(liveList.length, 1);
    assert.equal(liveList[0].userDisplayName, 'Claude Sonnet');
    assert.equal(liveList[0].traceId, decl.traceId);
    assert.equal(liveList[0].turnId, 'turn_2');
    assert.equal(liveList[0].phases.length, 1);

    // Curated single-turn export preserves L3 phases cleanly
    const curatedT1 = rec.buildCuratedTrace(decl.traceId, { turnId: 'turn_1' })!;
    assert.equal(curatedT1.trace.turns[0].phases.length, 5);
    assert.equal(curatedT1.trace.turns[0].phases[0].title, 'Read 4 files');
  } finally {
    await rec.flush();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 1 fixes: absorbs lone initial app_list, ignores screenshot/lock outputs, caps long GUI runs, and supports live Code Mode phases', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-trace-phase1-'));
  const rec = new VisualTraceRecorder({
    getTracesDir: () => tmp,
  });
  try {
    const t0 = 1_710_000_000_000;

    // 1. Initial lone app_list probe followed by LibreOffice GUI marathon (15 actions + debug screenshots + lockfile)
    rec.recordCompletedActivity(
      makeEntry({
        client: 'Grok Build',
        tool: 'app_list',
        tier: 'T0',
        summary: 'Check status & windows',
        startedAt: t0,
        finishedAt: t0 + 250,
        elapsedMs: 250,
      }),
      { sessionId: 'grok_1', input: {} },
    );

    rec.recordCompletedActivity(
      makeEntry({
        client: 'Grok Build',
        tool: 'app_launch',
        tier: 'T0',
        summary: 'Open libreoffice-calc',
        startedAt: t0 + 1_000,
        finishedAt: t0 + 1_500,
        elapsedMs: 500,
      }),
      { sessionId: 'grok_1', input: { app: 'libreoffice-calc' } },
    );

    for (let i = 0; i < 14; i += 1) {
      rec.recordCompletedActivity(
        makeEntry({
          client: 'Grok Build',
          tool: 'ui_act',
          tier: 'T2.5',
          summary: `ui_act · batch ${i}`,
          workspaceDiff: i === 2 ? ['out/.~lock.saas.xlsx#'] : undefined,
          startedAt: t0 + 2_000 + i * 1_000,
          finishedAt: t0 + 2_400 + i * 1_000,
          elapsedMs: 400,
        }),
        { sessionId: 'grok_1', input: { action: 'batch' } },
      );
    }

    // Debug screenshot saved to disk MUST NOT enter phase.outputs or hijack title
    rec.recordCompletedActivity(
      makeEntry({
        client: 'Grok Build',
        tool: 'ui_screenshot',
        tier: 'T3',
        summary: 'Screenshot (window) → calc-save.png',
        savedPath: 'out/calc-save.png',
        workspaceDiff: ['out/calc-save.png'],
        startedAt: t0 + 18_000,
        finishedAt: t0 + 18_200,
        elapsedMs: 200,
      }),
      { sessionId: 'grok_1', input: { scope: 'window', saveAs: 'out/calc-save.png' } },
    );

    const hierarchies = rec.getLiveHierarchies();
    assert.equal(hierarchies.length, 1);
    const phases = hierarchies[0].phases;

    // Initial app_list must be absorbed — NEVER an orphaned "Checked active apps" phase
    assert.equal(phases.some((p) => p.title === 'Checked active apps'), false);
    // 15 GUI steps (1 launch + 14 ui_act) + 1 absorbed app_list MUST split at the 12-step cap into >= 2 phases
    assert.ok(phases.length >= 2, `Expected >= 2 phases after 12-step cap, got ${phases.length}`);
    // Screenshot & LibreOffice lockfile MUST NEVER appear in any phase outputs or title
    for (const p of phases) {
      assert.equal(p.title.includes('calc-save.png'), false, `Screenshot hijacked title: ${p.title}`);
      assert.equal(p.outputs.some((o) => o.includes('calc-save.png')), false);
      assert.equal(p.outputs.some((o) => o.includes('.~lock.')), false);
    }

    // 2. Code Mode declareLivePhase: absorbs lone hi0_search and transitions running phases cleanly
    rec.recordCompletedActivity(
      makeEntry({
        client: 'Cursor',
        tool: 'hi0_search',
        tier: 'T0',
        summary: 'Search Hi0 · spreadsheet',
        startedAt: t0 + 50_000,
        finishedAt: t0 + 50_100,
        elapsedMs: 100,
      }),
      { sessionId: 'cursor_cm', input: { query: 'spreadsheet' } },
    );

    const h1 = rec.declareLivePhase('构建 SaaS 收入模型', {
      sessionId: 'cursor_cm',
      client: 'Cursor',
      userId: 'cursor',
      now: t0 + 51_000,
    });
    assert.ok(h1);
    assert.equal(h1.phases.length, 1);
    assert.equal(h1.phases[0].title, '构建 SaaS 收入模型');
    assert.equal(h1.phases[0].status, 'running');
    // Session & Turn hero titles must promote past the initial low-signal `Search Hi0 · ...` probe
    assert.equal(h1.traceTitle, '构建 SaaS 收入模型');
    assert.equal(h1.turnTitle, '构建 SaaS 收入模型');

    const longEnglishPhase =
      'Fetch top 10 Hacker News stories, build a dark-mode interactive dashboard, and verify category filters in Chromium';
    const h2 = rec.declareLivePhase(longEnglishPhase, {
      sessionId: 'cursor_cm',
      client: 'Cursor',
      userId: 'cursor',
      now: t0 + 53_000,
    });
    assert.ok(h2);
    assert.equal(h2.phases.length, 2);
    assert.equal(h2.phases[0].status, 'ok');
    assert.ok(h2.phases[0].elapsedMs >= 2_000);
    assert.equal(h2.phases[0].kind, 'edit'); // inferred from '构建 SaaS 收入模型'
    assert.equal(h2.phases[1].title, longEnglishPhase);
    assert.equal(h2.phases[1].status, 'running');
    assert.equal(h2.phases[1].kind, 'browse'); // inferred from Hacker News / Chromium

    // 3. Nested real RPC upgrades declared phase kind from default 'run' to ground truth ('read' -> 'gui')
    const h3 = rec.declareLivePhase('Step 3 generic milestone', {
      sessionId: 'cursor_cm',
      client: 'Cursor',
      userId: 'cursor',
      now: t0 + 54_000,
    });
    assert.ok(h3);
    assert.equal(h3.phases[2].kind, 'run');

    rec.recordCompletedActivity(
      makeEntry({
        client: 'Cursor',
        tool: 'workspace_files',
        tier: 'T0',
        summary: 'List /workspace',
        startedAt: t0 + 54_100,
        finishedAt: t0 + 54_150,
        elapsedMs: 50,
      }),
      { sessionId: 'cursor_cm', input: { action: 'list', path: '/workspace' } },
    );
    const liveAfterRead = rec.getLiveHierarchies().find((h) => h.client === 'Cursor');
    assert.equal(liveAfterRead?.phases[2]?.kind, 'read');

    rec.recordCompletedActivity(
      makeEntry({
        client: 'Cursor',
        tool: 'ui_act',
        tier: 'T2',
        summary: 'Click primary button',
        startedAt: t0 + 54_200,
        finishedAt: t0 + 54_320,
        elapsedMs: 120,
      }),
      { sessionId: 'cursor_cm', input: { action: 'click', ref: '@e1', app: 'chromium' } },
    );
    const liveAfterGui = rec.getLiveHierarchies().find((h) => h.client === 'Cursor');
    assert.equal(liveAfterGui?.phases[2]?.kind, 'gui');
  } finally {
    await rec.flush();
    rmSync(tmp, { recursive: true, force: true });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(existsSync(tmp), false, 'flush() must drain persistQueue before tmp cleanup');
});
