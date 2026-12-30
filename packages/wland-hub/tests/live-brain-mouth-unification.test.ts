import assert from 'node:assert/strict';
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import {
  classifyInstantCasualPlayReflex,
  isExplicitWindowCloseIntent,
  isExplicitWorkerStopIntent,
  LiveActionArbiter,
  parseInstantDirectionalKeys,
} from '../src/live/live-action-arbiter.js';
import { LiveBootstrapOrchestrator } from '../src/live/live-bootstrap-orchestrator.js';
import {
  CONTRADICTORY_ACTION_REFUSAL_RE,
  matchesContradictoryActionRefusal,
  queryHeliumToolSidecar,
} from '../src/live/live-helium-sidecar.js';
import { LiveImBridge } from '../src/live/live-im-bridge.js';
import { buildReflexSearchUrl } from '../src/managed-live-reflex.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-bm-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  check: () => boolean,
  timeoutMs = 2_000,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop()!;
    try {
      await fn();
    } catch {
      // Ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe('Brain-Mouth Unification (10-scenario PR 1.3 regression suite)', () => {
  it('Scenario 1 & 2: keeps Live voice anchored on main when delegating tasks and delivers turn.completed (queue) + question.asked (immediate) to gemini-live-1', async () => {
    const sentInputs: Array<{ text: string; mode: 'queue' | 'immediate' }> = [];
    const mirroredToMain: Array<{ role: string; text: string; channel?: string }> = [];
    const terminalTaskIds: string[] = [];
    let mainSessionId = 'main_unified_1';
    let hostListener: ((ev: Record<string, unknown>) => void) | null = null;

    const fakeHost = {
      getOrCreateMainSession: () => ({ id: mainSessionId, sessionKind: 'main' }),
      getSession: (sid: string) =>
        sid === mainSessionId
          ? { id: mainSessionId, sessionKind: 'main', title: 'Main' }
          : { id: sid, sessionKind: 'task', title: 'Analyze quarterly revenue CSV' },
      subscribeEvents: (fn: (ev: Record<string, unknown>) => void) => {
        hostListener = fn;
        return () => {
          hostListener = null;
        };
      },
      appendLiveMessage: (sid: string, msg: { role: string; text: string; channel?: string }) => {
        if (sid === mainSessionId) mirroredToMain.push(msg);
      },
    };

    const fakeTransport = {
      connected: true,
      capabilities: { supportsMidSessionInput: true },
      sendMidSessionInput: (text: string, mode: 'queue' | 'immediate' = 'queue') => {
        sentInputs.push({ text, mode });
        return true;
      },
      notifySystemEvent: (text: string, options?: { immediate?: boolean }) => {
        sentInputs.push({ text, mode: options?.immediate ? 'immediate' : 'queue' });
        return true;
      },
      pushWorkerMilestone: () => undefined,
    };

    const bridge = new LiveImBridge({
      host: fakeHost as never,
      transport: fakeTransport,
      getActiveSessionId: () => mainSessionId,
      isCleanedUp: () => false,
      isBootstrapMode: () => false,
      scheduleLegacySilentContextRefresh: () => {
        throw new Error('gemini-live-1 must NEVER trigger legacy silent reconnect');
      },
      onDelegatedTaskTerminal: (taskSessionId) => {
        terminalTaskIds.push(taskSessionId);
      },
    });
    bridge.start();

    // Register delegated heavy background task while Live voice stays on mainSessionId
    bridge.registerDelegatedTask('task_bg_42');
    assert.equal(mainSessionId, 'main_unified_1');
    assert.equal(bridge.hasDelegatedTask('task_bg_42'), true);

    // Scenario 2: delegated task asks clarifying question -> urgent mode='immediate'!
    hostListener!({
      type: 'question.asked',
      sessionId: 'task_bg_42',
      question: {
        id: 'q_1',
        questions: [{ question: 'Should I include refunds in gross revenue?' }],
      },
      timestamp: Date.now(),
    });
    assert.equal(sentInputs.length, 1);
    assert.equal(sentInputs[0]?.mode, 'immediate');
    assert.match(sentInputs[0]?.text ?? '', /refunds/i);
    assert.deepEqual(
      terminalTaskIds,
      [],
      'question.asked is non-terminal and must NOT invoke onDelegatedTaskTerminal',
    );
    assert.equal(bridge.hasDelegatedTask('task_bg_42'), true);

    // Scenario 1: delegated task finishes -> graceful mode='queue'!
    hostListener!({
      type: 'turn.completed',
      sessionId: 'task_bg_42',
      message: {
        id: 'msg_done_1',
        role: 'assistant',
        text: 'Done: Q3 net revenue is $4.2M (+18% YoY).',
      },
      timestamp: Date.now(),
    });
    assert.equal(sentInputs.length, 2);
    assert.equal(sentInputs[1]?.mode, 'queue');
    assert.match(sentInputs[1]?.text ?? '', /\$4\.2M/);
    assert.deepEqual(terminalTaskIds, ['task_bg_42']);
    assert.equal(bridge.hasDelegatedTask('task_bg_42'), false);
    assert.equal(mainSessionId, 'main_unified_1');
    assert.equal(
      mirroredToMain.some((m) => m.role === 'system' && m.text.includes('[Task completed')),
      false,
      'LiveImBridge must not append a duplicate [Task completed] system bubble (ManagedAgentHost mirrors the assistant completion)',
    );

    // Also verify question.asked followed by turn.failed only calls onDelegatedTaskTerminal on turn.failed
    bridge.registerDelegatedTask('task_bg_43');
    hostListener!({
      type: 'question.asked',
      sessionId: 'task_bg_43',
      question: {
        id: 'q_2',
        questions: [{ question: 'Proceed with production deployment?' }],
      },
      timestamp: Date.now(),
    });
    assert.deepEqual(terminalTaskIds, ['task_bg_42']);
    assert.equal(bridge.hasDelegatedTask('task_bg_43'), true);

    hostListener!({
      type: 'turn.failed',
      sessionId: 'task_bg_43',
      error: 'Deployment timed out',
      timestamp: Date.now(),
    });
    assert.deepEqual(terminalTaskIds, ['task_bg_42', 'task_bg_43']);
    assert.equal(bridge.hasDelegatedTask('task_bg_43'), false);

    bridge.stop();
  });

  it('LiveImBridge skips session metadata lookups on non-milestone events while preserving session.updated IM mirroring', () => {
    const sentInputs: Array<{ text: string; mode: 'queue' | 'immediate' }> = [];
    const pushedMilestones: Array<{ kind: string; sessionId: string; summary: string; timestamp: number }> = [];
    let getSessionCalls = 0;
    let getSessionSummaryCalls = 0;
    let hostListener: ((ev: Record<string, unknown>) => void) | null = null;
    const mainSessionId = 'main_guard_1';
    const delegatedSessionId = 'task_guard_1';

    const fakeHost = {
      getOrCreateMainSession: () => ({ id: mainSessionId, sessionKind: 'main' }),
      getSession: (sid: string) => {
        getSessionCalls += 1;
        return { id: sid, sessionKind: sid === mainSessionId ? 'main' : 'task', title: 'Should not be read' };
      },
      getSessionSummary: (sid: string) => {
        getSessionSummaryCalls += 1;
        return { id: sid, sessionKind: sid === mainSessionId ? 'main' : 'task', title: 'Should not be read' };
      },
      subscribeEvents: (fn: (ev: Record<string, unknown>) => void) => {
        hostListener = fn;
        return () => {
          hostListener = null;
        };
      },
    };

    const fakeTransport = {
      connected: true,
      capabilities: { supportsMidSessionInput: true },
      sendMidSessionInput: (text: string, mode: 'queue' | 'immediate' = 'queue') => {
        sentInputs.push({ text, mode });
        return true;
      },
      notifySystemEvent: () => true,
      pushWorkerMilestone: (m: { kind: string; sessionId: string; summary: string; timestamp: number }) => {
        pushedMilestones.push(m);
      },
    };

    const bridge = new LiveImBridge({
      host: fakeHost as never,
      transport: fakeTransport,
      getActiveSessionId: () => mainSessionId,
      isCleanedUp: () => false,
      isBootstrapMode: () => false,
    });
    bridge.start();
    bridge.registerDelegatedTask(delegatedSessionId);

    for (const sessionId of [mainSessionId, delegatedSessionId]) {
      hostListener!({ type: 'text.delta', sessionId, delta: 'hello ', timestamp: 1001 });
      hostListener!({ type: 'tool.started', sessionId, toolName: 'shell', timestamp: 1002 });
      hostListener!({ type: 'heartbeat', sessionId, timestamp: 1003 });
      hostListener!({
        type: 'session.updated',
        sessionId,
        session: { id: sessionId, sessionKind: sessionId === mainSessionId ? 'main' : 'task' },
        timestamp: 1004,
      });
    }

    assert.equal(getSessionSummaryCalls, 0, 'Non-milestone events must never call getSessionSummary');
    assert.equal(getSessionCalls, 0, 'Non-milestone events must never call getSession');
    assert.equal(sentInputs.length, 0);
    assert.equal(pushedMilestones.length, 0);

    // session.updated with a non-voice IM message on main must still mirror into Live voice with 0 metadata lookups
    hostListener!({
      type: 'session.updated',
      sessionId: mainSessionId,
      session: { id: mainSessionId, sessionKind: 'main' },
      appendedMessage: {
        id: 'im_msg_1',
        role: 'user',
        channel: 'text',
        text: 'Please summarize the latest report',
      },
      timestamp: 1005,
    });

    assert.equal(getSessionSummaryCalls, 0, 'session.updated IM mirroring must not call getSessionSummary');
    assert.equal(getSessionCalls, 0, 'session.updated IM mirroring must not call getSession');
    assert.equal(sentInputs.length, 1);
    assert.deepEqual(sentInputs[0], {
      text: '[IM user] Please summarize the latest report',
      mode: 'queue',
    });
    assert.equal(pushedMilestones.length, 1);
    assert.deepEqual(pushedMilestones[0], {
      kind: 'tool.completed',
      sessionId: mainSessionId,
      summary: '[IM user] Please summarize the latest report',
      timestamp: 1005,
    });

    bridge.stop();
  });

  it('LiveImBridge reuses session summary on turn.completed, redacts secrets in taskLabel, and falls back to Background task', () => {
    const sentInputs: Array<{ text: string; mode: 'queue' | 'immediate' }> = [];
    const pushedMilestones: Array<{ kind: string; sessionId: string; summary: string; timestamp: number }> = [];
    const clientEvents: Array<{ sessionId: string; kind: string; summary: string; timestamp: number }> = [];
    const mirroredToMain: Array<{ role: string; text: string; linkedSessionId?: string }> = [];
    let getSessionCalls = 0;
    let getSessionSummaryCalls = 0;
    let hostListener: ((ev: Record<string, unknown>) => void) | null = null;
    const mainSessionId = 'main_reuse_1';
    const secretToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';

    const sessionMetaById = new Map<string, { id: string; sessionKind?: string; title?: string } | null>([
      [mainSessionId, { id: mainSessionId, sessionKind: 'main', title: 'Main' }],
      ['task_secret_1', { id: 'task_secret_1', sessionKind: 'task', title: `Deploy ${secretToken}` }],
      ['task_secret_fail', { id: 'task_secret_fail', sessionKind: 'task', title: `Sync ${secretToken}` }],
      ['task_null_meta', null],
      ['task_empty_title', { id: 'task_empty_title', sessionKind: 'task', title: '' }],
    ]);

    const fakeHost = {
      getOrCreateMainSession: () => ({ id: mainSessionId, sessionKind: 'main' }),
      getSession: (sid: string) => {
        getSessionCalls += 1;
        return sessionMetaById.get(sid) ?? null;
      },
      getSessionSummary: (sid: string) => {
        getSessionSummaryCalls += 1;
        return sessionMetaById.get(sid) ?? null;
      },
      subscribeEvents: (fn: (ev: Record<string, unknown>) => void) => {
        hostListener = fn;
        return () => {
          hostListener = null;
        };
      },
      appendLiveMessage: (sid: string, msg: { role: string; text: string; linkedSessionId?: string }) => {
        if (sid === mainSessionId) mirroredToMain.push(msg);
      },
    };

    const fakeTransport = {
      connected: true,
      capabilities: { supportsMidSessionInput: true },
      sendMidSessionInput: (text: string, mode: 'queue' | 'immediate' = 'queue') => {
        sentInputs.push({ text, mode });
        return true;
      },
      notifySystemEvent: () => true,
      pushWorkerMilestone: (m: { kind: string; sessionId: string; summary: string; timestamp: number }) => {
        pushedMilestones.push(m);
      },
    };

    const bridge = new LiveImBridge({
      host: fakeHost as never,
      transport: fakeTransport,
      getActiveSessionId: () => mainSessionId,
      isCleanedUp: () => false,
      isBootstrapMode: () => false,
      onMilestoneClientEvent: (payload) => {
        clientEvents.push(payload);
      },
    });
    bridge.start();
    bridge.registerDelegatedTask('task_secret_1');
    bridge.registerDelegatedTask('task_secret_fail');
    bridge.registerDelegatedTask('task_null_meta');
    bridge.registerDelegatedTask('task_empty_title');

    // 1. question.asked: redacts secret in taskLabel, 1 lookup
    hostListener!({
      type: 'question.asked',
      sessionId: 'task_secret_1',
      question: { id: 'q1', questions: [{ question: 'Proceed with deploy?' }] },
      timestamp: 2001,
    });
    assert.equal(getSessionSummaryCalls, 1);
    assert.equal(getSessionCalls, 0);
    assert.equal(sentInputs[0]?.mode, 'immediate');
    assert.equal(sentInputs[0]?.text.includes(secretToken), false, 'Secret token must be redacted in question.asked taskLabel');
    assert.match(sentInputs[0]?.text ?? '', /^\[Background task needs your decision: "Deploy .*"\] Proceed with deploy\?$/);
    assert.equal(mirroredToMain[0]?.text.includes(secretToken), false);
    assert.deepEqual(clientEvents[0], {
      sessionId: 'task_secret_1',
      kind: 'question.asked',
      summary: 'Proceed with deploy?',
      timestamp: 2001,
    });

    // 2. turn.completed: reuses session summary -> only 1 lookup (total 2), redacts secret in taskLabel
    hostListener!({
      type: 'turn.completed',
      sessionId: 'task_secret_1',
      message: { id: 'm1', role: 'assistant', text: 'Deployment finished.' },
      timestamp: 2002,
    });
    assert.equal(getSessionSummaryCalls, 2, 'turn.completed must perform only 1 session metadata lookup');
    assert.equal(getSessionCalls, 0);
    assert.equal(sentInputs[1]?.mode, 'queue');
    assert.equal(sentInputs[1]?.text.includes(secretToken), false, 'Secret token must be redacted in turn.completed taskLabel');
    assert.match(sentInputs[1]?.text ?? '', /^\[Background task completed: "Deploy .*"\] Deployment finished\.$/);
    assert.deepEqual(clientEvents[1], {
      sessionId: 'task_secret_1',
      kind: 'turn.completed',
      summary: 'Deployment finished.',
      timestamp: 2002,
    });

    // 3. turn.failed: redacts secret in taskLabel, 1 lookup (total 3)
    hostListener!({
      type: 'turn.failed',
      sessionId: 'task_secret_fail',
      error: 'Build exited with code 1',
      timestamp: 2003,
    });
    assert.equal(getSessionSummaryCalls, 3);
    assert.equal(sentInputs[2]?.mode, 'queue');
    assert.equal(sentInputs[2]?.text.includes(secretToken), false, 'Secret token must be redacted in turn.failed taskLabel');
    assert.match(sentInputs[2]?.text ?? '', /^\[Background task failed: "Sync .*"\] Build exited with code 1$/);
    assert.equal(mirroredToMain[1]?.text.includes(secretToken), false);
    assert.deepEqual(clientEvents[2], {
      sessionId: 'task_secret_fail',
      kind: 'turn.failed',
      summary: 'Build exited with code 1',
      timestamp: 2003,
    });

    // 4. turn.completed with null taskSession: still only 1 lookup (total 4), falls back to 'Background task'
    hostListener!({
      type: 'turn.completed',
      sessionId: 'task_null_meta',
      message: { id: 'm2', role: 'assistant', text: 'Null meta done.' },
      timestamp: 2004,
    });
    assert.equal(getSessionSummaryCalls, 4, 'turn.completed with null metadata must not perform a second lookup');
    assert.deepEqual(sentInputs[3], {
      text: '[Background task completed: Background task] Null meta done.',
      mode: 'queue',
    });

    // 5. turn.completed with empty title: still only 1 lookup (total 5), falls back to 'Background task'
    hostListener!({
      type: 'turn.completed',
      sessionId: 'task_empty_title',
      message: { id: 'm3', role: 'assistant', text: 'Empty title done.' },
      timestamp: 2005,
    });
    assert.equal(getSessionSummaryCalls, 5);
    assert.deepEqual(sentInputs[4], {
      text: '[Background task completed: Background task] Empty title done.',
      mode: 'queue',
    });

    assert.equal(pushedMilestones.length, 5);
    bridge.stop();
  });

  it('Scenario 3: right IM text turn syncs into live gemini-live-1 WebSocket via input (mode: "queue") in <100ms with 0 reconnects', async () => {
    const baseDir = makeTempDir('im-ws');
    const workspaceDir = makeTempDir('im-ws-work');
    const upstreamMsgs: Record<string, unknown>[] = [];
    let createCount = 0;

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          createCount += 1;
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: `int_ws_${createCount}` }));
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyImSyncWsKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(() => clientMsgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready');
    const ready = clientMsgs.find((m) => m.type === 'live.ready')!;
    assert.equal(ready.model, 'gemini-live-1');

    // Append an IM text turn on main session -> must push mid-session input (mode: 'queue') in <100ms, 0 reconnects!
    const t0 = performance.now();
    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'user',
      text: 'Secret codeword is Orion-7',
      channel: 'text',
    });

    await waitForCondition(
      () =>
        upstreamMsgs.some(
          (m) =>
            m.event_type === 'input' &&
            m.mode === 'queue' &&
            JSON.stringify(m.content).includes('Orion-7'),
        ),
      500,
      'mid-session input (mode: queue) on WS',
    );
    const syncMs = performance.now() - t0;
    assert.ok(syncMs < 100, `Expected <100ms IM->Voice sync, got ${syncMs.toFixed(1)}ms`);
    assert.equal(createCount, 1, 'Zero upstream reconnects allowed on gemini-live-1 IM sync');
  });

  it('Scenario 4: right IM text turn syncs into live gemini-live-1 WebRTC DataChannel via input (mode: "queue") in <100ms with 0 reconnects', async () => {
    const baseDir = makeTempDir('im-webrtc');
    const workspaceDir = makeTempDir('im-webrtc-work');
    let createCount = 0;

    const upstreamServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        const path = req.url ?? '';
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_rtc_${createCount}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && path.endsWith(':webrtc')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ answer_sdp: 'v=0\r\ns=google-gemini-live\r\n' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => new Promise<void>((r) => upstreamServer.close(() => r())));

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyImSyncRtcKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&model=gemini-live-1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => clientWs.once('open', r));

    clientWs.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=offer\r\n' }));
    await waitForCondition(() => clientMsgs.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer');
    clientWs.send(JSON.stringify({ type: 'webrtc.connected', interactionId: 'int_rtc_1' }));
    await waitForCondition(() => clientMsgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready webrtc');

    const t0 = performance.now();
    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    hub.managedAgentHost.appendLiveMessage?.(mainSess.id, {
      role: 'user',
      text: 'WebRTC shared note: Zenith-9',
      channel: 'text',
    });

    await waitForCondition(
      () =>
        clientMsgs.some((m) => {
          if (m.type !== 'webrtc.dc_send') return false;
          const p = m.payload as Record<string, unknown> | undefined;
          return (
            p?.event_type === 'input' &&
            p?.mode === 'queue' &&
            JSON.stringify(p.content).includes('Zenith-9')
          );
        }),
      500,
      'webrtc.dc_send input (mode: queue)',
    );
    const syncMs = performance.now() - t0;
    assert.ok(syncMs < 100, `Expected <100ms WebRTC IM->Voice sync, got ${syncMs.toFixed(1)}ms`);
    assert.equal(createCount, 1, 'Zero WebRTC renegotiations allowed on gemini-live-1 IM sync');
  });

  it('Scenario 5, 8, 9, 10: LiveActionArbiter objective evidence gate (uiChanged=false -> unverified), privacy fence, irreversible commitment hard gate, and <50ms Tier-0 fast path with receipt sync', async () => {
    const arbiter = new InputArbiter();
    const receipts: string[] = [];
    let frameFlushes = 0;
    let digest = 'frame_v1';

    const actionArbiter = new LiveActionArbiter({
      arbiter,
      getCleanFrameDigest: () => digest,
      onAfterVisualMutation: () => {
        frameFlushes += 1;
      },
      onLocalActionReceipt: (r) => receipts.push(r),
    });

    // Scenario 5: uiChanged === false returns status: 'unverified' (never claims verified success!)
    const unverified = await actionArbiter.execute(
      {
        tool: 'browser_action',
        args: { action: 'click_text', text: 'Phantom Button' },
        origin: 'voice_tool',
      },
      async () => ({ ok: true, uiChanged: false }),
    );
    assert.equal(unverified.actionId, 'act_1');
    assert.equal(unverified.status, 'unverified');
    assert.equal(unverified.uiChanged, false);

    // Verified mutation (frame digest changes) returns status: 'verified' & pushes fresh frame!
    const verified = await actionArbiter.execute(
      {
        tool: 'browser_action',
        args: { action: 'click_text', text: 'Next Page' },
        origin: 'voice_tool',
      },
      async () => {
        digest = 'frame_v2';
        return { ok: true, uiChanged: true };
      },
    );
    assert.equal(verified.actionId, 'act_2');
    assert.equal(verified.status, 'verified');
    assert.ok(frameFlushes >= 1);

    // Scenario 8: Privacy takeover fence hard-blocks with code: 'HUMAN_IN_CONTROL'
    arbiter.takeover('local-console', { locked: true });
    const privacyBlocked = await actionArbiter.execute(
      {
        tool: 'desktop_input',
        args: { action: 'type', text: 'secret' },
        origin: 'voice_tool',
      },
      async () => ({ ok: true }),
    );
    assert.equal(privacyBlocked.ok, false);
    assert.equal(privacyBlocked.blocked, true);
    assert.equal(privacyBlocked.code, 'HUMAN_IN_CONTROL');
    arbiter.handback('local-console');

    // Scenario 9: Irreversible commitment hard gate (payment/delete/send without confirmed: true)
    const payBlocked = await actionArbiter.execute(
      {
        tool: 'browser_action',
        args: { action: 'click_text', text: 'Pay Now' },
        commitmentTargetText: 'Pay Now',
        confirmed: false,
      },
      async () => ({ ok: true, uiChanged: true }),
    );
    assert.equal(payBlocked.ok, false);
    assert.equal(payBlocked.blocked, true);
    assert.equal(payBlocked.requiresConfirmation, true);
    assert.equal(payBlocked.commitmentCategory, 'payment');

    const payConfirmed = await actionArbiter.execute(
      {
        tool: 'browser_action',
        args: { action: 'click_text', text: 'Pay Now' },
        commitmentTargetText: 'Pay Now',
        confirmed: true,
        dedupeWindowMs: 0,
      },
      async () => ({ ok: true, uiChanged: true }),
    );
    assert.equal(payConfirmed.ok, true);
    assert.equal(payConfirmed.status, 'verified');

    // Scenario 10: Tier-0 local fast path (<50ms) + receipt sync back to voice + short-window dedupe
    const t0 = performance.now();
    const tier0 = await actionArbiter.execute(
      {
        tool: 'configure_system',
        args: { theme: 'dark' },
        origin: 'tier0_local_fast_path',
        visualMutating: false,
      },
      async () => ({ ok: true, theme: 'dark' }),
    );
    const tier0Ms = performance.now() - t0;
    assert.equal(tier0.ok, true);
    assert.ok(tier0Ms < 50, `Expected Tier-0 p50 <50ms, got ${tier0Ms.toFixed(2)}ms`);
    assert.equal(receipts.length, 1);
    assert.match(receipts[0]!, /Local fast action act_\d+.*theme/i);

    // Duplicate call within idempotency window is cleanly deduplicated
    const dup = await actionArbiter.execute(
      {
        tool: 'configure_system',
        args: { theme: 'dark' },
        origin: 'voice_tool',
        visualMutating: false,
      },
      async () => {
        throw new Error('Executor must not run twice for duplicate call within idempotency window');
      },
    );
    assert.equal(dup.status, 'deduped');
  });

  it('Scenario 6: architectural static guardrail — zero racing Tool Grounder remnants anywhere in packages/wland-hub/src', () => {
    const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src');
    const forbidden = [
      'callGeminiLiveToolGrounder',
      'toolGrounderGraceMs',
      'LAST_GROUNDER',
      'triggerGeminiLiveToolGrounder',
    ];
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walk(full));
        else if (entry.name.endsWith('.ts')) files.push(full);
      }
      return files;
    };
    const hits: string[] = [];
    for (const file of walk(srcRoot)) {
      const text = readFileSync(file, 'utf8');
      for (const token of forbidden) {
        if (text.includes(token)) {
          hits.push(`${file}: ${token}`);
        }
      }
    }
    assert.deepEqual(hits, [], `Found forbidden racing Tool Grounder remnants: ${hits.join(', ')}`);
  });

  it('Scenario 7: Act 1 LiveBootstrapOrchestrator fires greeting strictly once with zero 2.6s retry timers', async () => {
    const firedPrompts: string[] = [];
    const orch = new LiveBootstrapOrchestrator({
      enabled: true,
      locale: 'en',
      isCleanedUp: () => false,
      dispatchWakePrompt: (prompt) => {
        firedPrompts.push(prompt);
        return true;
      },
    });

    // Repeated readiness / audio_ready events + direct fire calls must fire greeting STRICTLY ONCE (greetingAttempted = true)
    orch.onLiveReady();
    orch.onClientAudioReady();
    orch.fireAwakeningOnce();
    orch.onLiveReady();
    orch.onClientAudioReady();
    orch.fireAwakeningOnce();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(firedPrompts.length, 1, 'Act 1 greeting must fire strictly once');
    assert.equal(orch.hasAttemptedGreeting, true);
    orch.dispose();

    // Unready transport returning false must stop cleanly after bounded retries (never infinite timer loop)
    let rejectedCalls = 0;
    const boundedOrch = new LiveBootstrapOrchestrator({
      enabled: true,
      locale: 'en',
      isCleanedUp: () => false,
      dispatchWakePrompt: () => {
        rejectedCalls += 1;
        return false;
      },
    });
    for (let i = 0; i < 20; i += 1) {
      boundedOrch.fireAwakeningOnce();
    }
    assert.equal(boundedOrch.hasAttemptedGreeting, false);
    assert.equal(rejectedCalls, 20);
    boundedOrch.dispose();
  });

  it('LivePreconnectPool production wiring: rotates warm TLS probes and consumes single-use Act 0/1 pre-created WebRTC ticket via /api/managed/live/prewarm', async () => {
    const baseDir = makeTempDir('preconnect-prod');
    const workspaceDir = makeTempDir('preconnect-prod-work');
    let headWarmCount = 0;
    let createCount = 0;
    const webrtcExchangedIds: string[] = [];

    const upstreamServer = createServer((req, res) => {
      const path = req.url ?? '';
      if (req.method === 'HEAD' && (path === '/v1beta' || path === '/v1beta/')) {
        headWarmCount += 1;
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          createCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_prewarm_${createCount}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && path.endsWith(':webrtc')) {
          const idMatch = path.match(/\/interactions\/([^:]+):webrtc$/);
          if (idMatch?.[1]) webrtcExchangedIds.push(idMatch[1]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ answer_sdp: 'v=0\r\ns=prewarm-answer\r\n' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => new Promise<void>((r) => upstreamServer.close(() => r())));

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPreconnectProdKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    // 1. Act 0 prewarm via production HTTP endpoint -> warms TLS endpoint + pre-creates ticket!
    const prewarmRes = await fetch(`http://127.0.0.1:${hub.port}/api/managed/live/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ bootstrap: true }),
    });
    assert.equal(prewarmRes.status, 200);
    const prewarmJson = (await prewarmRes.json()) as {
      ok: boolean;
      warmed: boolean;
      interactionPrecreated: boolean;
    };
    assert.equal(prewarmJson.ok, true);
    assert.equal(prewarmJson.interactionPrecreated, true);
    assert.ok(headWarmCount >= 1, `Expected TLS warm HEAD probe to fire, got ${headWarmCount}`);
    assert.equal(createCount, 1, 'Prewarm must create exactly 1 upstream interaction ticket');

    // 2. Act 1 WebRTC connect consumes the single-use ticket with ZERO additional POST /v1beta/interactions!
    const clientMsgs1: Record<string, unknown>[] = [];
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&bootstrap=1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (ws1.readyState === WebSocket.OPEN) ws1.close();
    });
    ws1.on('message', (d, bin) => {
      if (!bin) clientMsgs1.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws1.once('open', r));
    ws1.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=offer1\r\n' }));
    await waitForCondition(() => clientMsgs1.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer 1');

    assert.equal(createCount, 1, 'Act 1 WebRTC connect must reuse pre-created ticket without extra POST /v1beta/interactions');
    assert.deepEqual(webrtcExchangedIds, ['int_prewarm_1']);
    ws1.close();

    // 3. Second connection must NOT reuse the consumed single-use ticket -> creates fresh ticket #2!
    const clientMsgs2: Record<string, unknown>[] = [];
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&bootstrap=1`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (ws2.readyState === WebSocket.OPEN) ws2.close();
    });
    ws2.on('message', (d, bin) => {
      if (!bin) clientMsgs2.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws2.once('open', r));
    ws2.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=offer2\r\n' }));
    await waitForCondition(() => clientMsgs2.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer 2');

    assert.equal(createCount, 2, 'Consumed single-use ticket must never be reused by a later connection');
    assert.deepEqual(webrtcExchangedIds, ['int_prewarm_1', 'int_prewarm_2']);
  });

  it('LivePreconnectPool production wiring: normal prewarm preserves userContextBlock, normalizes delegated task sessionId to main, and rejects locale/credential mismatches', async () => {
    const baseDir = makeTempDir('preconnect-ctx');
    const workspaceDir = makeTempDir('preconnect-ctx-work');
    const createdBodies: Array<Record<string, unknown>> = [];
    const webrtcExchangedIds: string[] = [];

    const upstreamServer = createServer((req, res) => {
      const path = req.url ?? '';
      if (req.method === 'HEAD' && (path === '/v1beta' || path === '/v1beta/')) {
        res.writeHead(200);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        if (req.method === 'POST' && path === '/v1beta/interactions') {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          createdBodies.push(parsed);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: `int_ctx_${createdBodies.length}`, status: 'idle' }));
          return;
        }
        if (req.method === 'POST' && path.endsWith(':webrtc')) {
          const idMatch = path.match(/\/interactions\/([^:]+):webrtc$/);
          if (idMatch?.[1]) webrtcExchangedIds.push(idMatch[1]);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ answer_sdp: 'v=0\r\ns=ctx-answer\r\n' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => new Promise<void>((r) => upstreamServer.close(() => r())));

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPreconnectCtxKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });
    // Inject deterministic user profile context on main host
    hub.managedAgentHost.getUserContextBlock = () =>
      '<user_profile_data>\n- Preferred name: Ling\n- Role: Systems Architect\n</user_profile_data>';

    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    const delegatedTask = hub.managedAgentHost.createSession({
      title: 'Delegated Research Desktop',
      sessionKind: 'task',
      parentSessionId: mainSess.id,
    });

    // 1. Prewarm passing the delegated task sessionId -> must normalize to main AND include userContextBlock!
    const prewarmRes = await fetch(`http://127.0.0.1:${hub.port}/api/managed/live/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ sessionId: delegatedTask.id }),
    });
    assert.equal(prewarmRes.status, 200);
    assert.equal(createdBodies.length, 1);
    const sysInstr = String(createdBodies[0]?.system_instruction ?? '');
    assert.match(
      sysInstr,
      /Preferred name: Ling/,
      'Non-bootstrap prewarm must include userContextBlock so prewarmed voice sessions never have amnesia',
    );

    // 2. Connect WS with delegatedTask.id -> controller anchors on main and consumes pre-created ticket!
    const msgs1: Record<string, unknown>[] = [];
    const ws1 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&sessionId=${encodeURIComponent(delegatedTask.id)}`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (ws1.readyState === WebSocket.OPEN) ws1.close();
    });
    ws1.on('message', (d, bin) => {
      if (!bin) msgs1.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws1.once('open', r));
    ws1.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=ctx-offer1\r\n' }));
    await waitForCondition(() => msgs1.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer ctx1');
    assert.equal(
      createdBodies.length,
      1,
      'Delegated task sessionId prewarm must match main-anchored live connect with 0 extra POST /v1beta/interactions',
    );
    assert.deepEqual(webrtcExchangedIds, ['int_ctx_1']);
    ws1.close();

    // 3. Prewarm bootstrap in zh-Hans, then connect bootstrap in en -> locale mismatch MUST reject ticket!
    await fetch(`http://127.0.0.1:${hub.port}/api/managed/live/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ bootstrap: true, locale: 'zh-Hans' }),
    });
    assert.equal(createdBodies.length, 2);

    const msgs2: Record<string, unknown>[] = [];
    const ws2 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&bootstrap=1&locale=en`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (ws2.readyState === WebSocket.OPEN) ws2.close();
    });
    ws2.on('message', (d, bin) => {
      if (!bin) msgs2.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws2.once('open', r));
    ws2.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=ctx-offer2\r\n' }));
    await waitForCondition(() => msgs2.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer ctx2');
    assert.equal(createdBodies.length, 3, 'Mismatched bootstrapLocale must reject stale prewarm ticket');
    assert.deepEqual(webrtcExchangedIds, ['int_ctx_1', 'int_ctx_3']);
    ws2.close();

    // 4. Prewarm with API key #1, rotate to API key #2 -> credential fingerprint mismatch MUST reject ticket!
    await fetch(`http://127.0.0.1:${hub.port}/api/managed/live/prewarm`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${hub.sessionToken}`,
      },
      body: JSON.stringify({ bootstrap: true, locale: 'en' }),
    });
    assert.equal(createdBodies.length, 4);

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyPreconnectCtxKey_02_Rotated',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const msgs3: Record<string, unknown>[] = [];
    const ws3 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc&bootstrap=1&locale=en`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (ws3.readyState === WebSocket.OPEN) ws3.close();
    });
    ws3.on('message', (d, bin) => {
      if (!bin) msgs3.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((r) => ws3.once('open', r));
    ws3.send(JSON.stringify({ type: 'webrtc.offer', offerSdp: 'v=0\r\ns=ctx-offer3\r\n' }));
    await waitForCondition(() => msgs3.some((m) => m.type === 'webrtc.answer'), 2_000, 'webrtc.answer ctx3');
    assert.equal(createdBodies.length, 5, 'Rotated API key must reject prewarm ticket created with old credentials');
    assert.deepEqual(webrtcExchangedIds, ['int_ctx_1', 'int_ctx_3', 'int_ctx_5']);
    ws3.close();
  });

  it('activeSessionId audit: delegated Task Desktop session.switch never hijacks Live Voice off unified main timeline', async () => {
    const baseDir = makeTempDir('main-anchor');
    const workspaceDir = makeTempDir('main-anchor-work');
    let createCount = 0;

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          createCount += 1;
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: `int_anchor_${createCount}` }));
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyAnchorAuditKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const mainSess = hub.managedAgentHost.getOrCreateMainSession();
    const delegatedTask = hub.managedAgentHost.createSession({
      title: 'Background Task Desktop',
      sessionKind: 'task',
      parentSessionId: mainSess.id,
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${hub.port}/api/managed/live?model=gemini-live-1&sessionId=${encodeURIComponent(delegatedTask.id)}`,
      {
        headers: {
          Origin: `http://127.0.0.1:${hub.port}`,
          Authorization: `Bearer ${hub.sessionToken}`,
        },
      },
    );
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(() => clientMsgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready');
    const ready = clientMsgs.find((m) => m.type === 'live.ready')!;
    assert.equal(
      ready.sessionId,
      mainSess.id,
      'Connecting with a delegated task sessionId must remain anchored on unified main',
    );

    // Explicitly sending session.switch for the delegated task desktop must still stay anchored on main!
    clientWs.send(JSON.stringify({ type: 'session.switch', sessionId: delegatedTask.id }));
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'session.switched'),
      1_500,
      'session.switched reply',
    );
    const switched = clientMsgs.find((m) => m.type === 'session.switched')!;
    assert.equal(
      switched.sessionId,
      mainSess.id,
      'session.switch targeting a delegated Task Desktop must keep Live Voice anchored on main',
    );
    assert.equal(createCount, 1, 'gemini-live-1 must never trigger silent reconnect/refreshSilentContext');
  });

  it('Scenario 11: Multimodal Helium Computer Use sidecar uses gemini-helium (MINIMAL) with screenshot inlineData + ui_act, and routes 2048 cleanly to play2048.co', async () => {
    assert.equal(buildReflexSearchUrl('2048'), 'https://play2048.co/');
    assert.equal(buildReflexSearchUrl('play 2048 game'), 'https://play2048.co/');
    assert.equal(
      CONTRADICTORY_ACTION_REFUSAL_RE.test("I can't change your wallpaper directly, open settings yourself"),
      true,
    );
    assert.equal(
      CONTRADICTORY_ACTION_REFUSAL_RE.test('我无法直接更改主题，需要你自己打开设置'),
      true,
    );
    assert.equal(
      matchesContradictoryActionRefusal(
        '我 可以 帮 你打开 游戏 网页, 不过 我 没 办法 直接 操控 鼠标 玩 给 你 看.',
      ),
      true,
      'Inter-CJK spaces in Gemini Live output transcripts must not bypass contradictory refusal interception',
    );

    let capturedUrl = '';
    let capturedBody: Record<string, unknown> | null = null;
    const fakeFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'ui_act',
                      args: { action: 'click', ref: 's1:n2' },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await queryHeliumToolSidecar({
      apiKey: 'AIzaSyHeliumTestKey',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      fetchFn: fakeFetch,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      promptText: JSON.stringify({
        userUtterance: '把弹窗关掉',
        uiObserve: { nodes: [{ ref: 's1:n2', role: 'button', name: 'close icon button in "Welcome to 2048"', x: 836, y: 196 }] },
      }),
      screenshotJpegBase64: Buffer.from('fake-jpeg-bytes').toString('base64'),
      includeBrowserTools: true,
    });
    assert.equal(res.model, 'gemini-helium');
    assert.match(capturedUrl, /\/models\/gemini-helium:generateContent$/);
    const genCfg = (capturedBody as Record<string, unknown> | null)?.generationConfig as
      | Record<string, unknown>
      | undefined;
    assert.deepEqual(genCfg?.thinkingConfig, { thinkingLevel: 'MINIMAL' });
    const parts = (
      (capturedBody as { contents?: Array<{ parts?: Array<Record<string, unknown>> }> } | null)
        ?.contents?.[0]?.parts ?? []
    );
    assert.ok(
      parts.some(
        (p) =>
          (p.inlineData as { mimeType?: string } | undefined)?.mimeType === 'image/jpeg',
      ),
      'Multimodal Computer Use sidecar must attach the live JPEG screenshot as inlineData',
    );
    assert.deepEqual(res.functionCall, {
      name: 'ui_act',
      args: { action: 'click', ref: 's1:n2' },
    });
  });

  it('Scenario 12: Live Voice ui_observe + ui_act route directly through mcpRuntime and emit real onHighlight Agent Cursor coordinates (ZERO fake hardcoded coords)', async () => {
    const baseDir = makeTempDir('cu-mcp');
    const workspaceDir = makeTempDir('cu-mcp-work');
    const upstreamMsgs: Record<string, unknown>[] = [];
    const activityEvents: Array<Record<string, unknown>> = [];
    const mcpCalls: Array<{ tool: string; input: Record<string, unknown> }> = [];

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_cu_1' }));
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                event_type: 'function_call',
                call_id: 'fc_cu_obs',
                name: 'ui_observe',
                arguments: {},
              }),
            );
          }, 20);
        } else if (msg.event_type === 'function_result' && msg.call_id === 'fc_cu_obs') {
          ws.send(
            JSON.stringify({
              event_type: 'function_call',
              call_id: 'fc_cu_act',
              name: 'ui_act',
              arguments: { action: 'click', ref: 's1:n2' },
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyCuMcpTestKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
      broadcastActivityEvent: (ev) => {
        activityEvents.push(ev as unknown as Record<string, unknown>);
      },
      getMcpRuntime: () => ({
        executeTool: async (tool, input = {}, hooks) => {
          mcpCalls.push({ tool, input });
          if (tool === 'ui_observe') {
            return {
              ok: true,
              data: {
                url: 'https://play2048.co/',
                title: '2048',
                channel: 'cdp',
                nodes: [
                  {
                    ref: 's1:n2',
                    role: 'button',
                    name: 'close icon button in "Welcome to 2048"',
                    x: 822,
                    y: 184,
                    width: 28,
                    height: 28,
                  },
                ],
              },
            };
          }
          if (tool === 'ui_act') {
            hooks?.onHighlight?.({
              x: 822,
              y: 184,
              width: 28,
              height: 28,
              windowKey: 'host-browser',
              kind: 'click',
              to: { x: 836, y: 198 },
              label: 'close icon button in "Welcome to 2048"',
            });
            return { ok: true, data: { acted: true, ref: 's1:n2', uiChanged: true } };
          }
          return { ok: true, data: {} };
        },
      }),
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_cu_act'),
      2_500,
      'ui_act function_result returned via real mcpRuntime',
    );
    assert.deepEqual(
      mcpCalls.map((c) => c.tool),
      ['ui_observe', 'ui_act'],
      'Live Voice must dispatch ui_observe & ui_act straight into mcpRuntime',
    );
    const highlights = activityEvents.filter((e) => e.type === 'activity.highlight');
    assert.equal(highlights.length, 1, 'Only real onHighlight cursor event must be emitted');
    const hl = highlights[0]?.highlight as { to?: { x: number; y: number }; windowKey?: string };
    assert.deepEqual(hl?.to, { x: 836, y: 198 });
    assert.equal(hl?.windowKey, 'host-browser');
  });

  it('LiveActionArbiter: coalesces concurrent identical calls via in-flight lock without double-executing', async () => {
    let digestCalls = 0;
    let execCount = 0;
    let releaseExecutor!: () => void;
    const executorGate = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });

    const actionArbiter = new LiveActionArbiter({
      getCleanFrameDigest: async () => {
        digestCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return `digest_${digestCalls}`;
      },
    });

    const firstPromise = actionArbiter.execute(
      {
        tool: 'ui_act',
        args: { sessionId: 'sess_main', action: 'click', ref: 's1:n2', confirm: true },
        origin: 'voice_tool',
      },
      async () => {
        execCount += 1;
        await executorGate;
        return { ok: true, uiChanged: true, clicked: 's1:n2' };
      },
    );

    // Invoked immediately before getCleanFrameDigest or executor settles
    const secondPromise = actionArbiter.execute(
      {
        tool: 'ui_act',
        args: { ref: 's1:n2', action: 'click' },
        origin: 'helium_sidecar',
      },
      async () => {
        execCount += 1;
        return { ok: true, uiChanged: true, clicked: 's1:n2' };
      },
    );

    releaseExecutor();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    assert.equal(execCount, 1, 'Concurrent equivalent calls must invoke executor exactly once');
    assert.equal(first.ok, true);
    assert.equal(first.status, 'verified');
    assert.equal(second.ok, true);
    assert.equal(second.status, 'deduped');
    assert.equal(second.alreadyAppliedImmediately, true);
    assert.equal(second.dedupedOfActionId, first.actionId);
    assert.equal(second.origin, 'helium_sidecar');
  });

  it('LiveActionArbiter: strips sessionId/confirm, sorts keys, and omits undefined across all five cross-origin tools', async () => {
    const cases: Array<{
      label: string;
      tool:
        | 'ui_act'
        | 'ui_pointer'
        | 'close_window'
        | 'desktop_input'
        | 'dispatch_or_steer_worker';
      firstOrigin: 'voice_tool' | 'helium_sidecar' | 'tier0_local_fast_path';
      secondOrigin: 'voice_tool' | 'helium_sidecar' | 'tier0_local_fast_path';
      firstArgs: Record<string, unknown>;
      secondArgs: Record<string, unknown>;
    }> = [
      {
        label: 'ui_act',
        tool: 'ui_act',
        firstOrigin: 'voice_tool',
        secondOrigin: 'helium_sidecar',
        firstArgs: { sessionId: 'sess_1', action: 'click', query: 'Submit', confirm: true, app: undefined },
        secondArgs: { query: 'Submit', action: 'click' },
      },
      {
        label: 'ui_pointer',
        tool: 'ui_pointer',
        firstOrigin: 'voice_tool',
        secondOrigin: 'helium_sidecar',
        firstArgs: { sessionId: 'sess_1', x: 320, y: 240, action: 'click', confirm: false, deltaY: undefined },
        secondArgs: { action: 'click', y: 240, x: 320 },
      },
      {
        label: 'close_window',
        tool: 'close_window',
        firstOrigin: 'tier0_local_fast_path',
        secondOrigin: 'voice_tool',
        firstArgs: { action: 'close' },
        secondArgs: { sessionId: 'sess_1', action: 'close', confirm: undefined },
      },
      {
        label: 'desktop_input',
        tool: 'desktop_input',
        firstOrigin: 'voice_tool',
        secondOrigin: 'helium_sidecar',
        firstArgs: { sessionId: 'sess_1', action: 'type', text: 'hello world', confirm: true },
        secondArgs: { text: 'hello world', action: 'type' },
      },
      {
        label: 'dispatch_or_steer_worker',
        tool: 'dispatch_or_steer_worker',
        firstOrigin: 'voice_tool',
        secondOrigin: 'helium_sidecar',
        firstArgs: { sessionId: 'sess_1', mode: 'auto', instruction: 'Summarize Q3 metrics' },
        secondArgs: { instruction: 'Summarize Q3 metrics', mode: 'auto', extra: undefined },
      },
    ];

    for (const c of cases) {
      const actionArbiter = new LiveActionArbiter();
      let execCount = 0;

      // Sequential cross-origin dedupe
      const r1 = await actionArbiter.execute(
        { tool: c.tool, args: c.firstArgs, origin: c.firstOrigin },
        async () => {
          execCount += 1;
          return { ok: true, uiChanged: true };
        },
      );
      const r2 = await actionArbiter.execute(
        { tool: c.tool, args: c.secondArgs, origin: c.secondOrigin },
        async () => {
          execCount += 1;
          return { ok: true, uiChanged: true };
        },
      );
      assert.equal(execCount, 1, `${c.label} sequential cross-origin calls must execute once`);
      assert.equal(r1.ok, true);
      assert.equal(r2.status, 'deduped');
      assert.equal(r2.alreadyAppliedImmediately, true);
      assert.equal(r2.dedupedOfActionId, r1.actionId);

      // Concurrent cross-origin dedupe after reset()
      actionArbiter.reset();
      execCount = 0;
      const [c1, c2] = await Promise.all([
        actionArbiter.execute(
          { tool: c.tool, args: c.firstArgs, origin: c.firstOrigin },
          async () => {
            execCount += 1;
            await new Promise((r) => setTimeout(r, 15));
            return { ok: true, uiChanged: true };
          },
        ),
        actionArbiter.execute(
          { tool: c.tool, args: c.secondArgs, origin: c.secondOrigin },
          async () => {
            execCount += 1;
            return { ok: true, uiChanged: true };
          },
        ),
      ]);
      assert.equal(execCount, 1, `${c.label} concurrent cross-origin calls must execute once`);
      assert.equal(c1.ok, true);
      assert.equal(c2.status, 'deduped');
      assert.equal(c2.alreadyAppliedImmediately, true);
      assert.equal(c2.dedupedOfActionId, c1.actionId);
    }
  });

  it('LiveActionArbiter: normalizes ui_act scroll direction/amount into deltaY for sequential and concurrent dedupe', async () => {
    const actionArbiter = new LiveActionArbiter();
    let execCount = 0;

    // Default down 520: voice tool direction/amount vs sidecar deltaY: 520
    const s1 = await actionArbiter.execute(
      {
        tool: 'ui_act',
        args: { sessionId: 'sess_scroll', action: 'scroll', direction: 'down', amount: 520 },
        origin: 'voice_tool',
      },
      async () => {
        execCount += 1;
        return { ok: true, uiChanged: true };
      },
    );
    const s2 = await actionArbiter.execute(
      {
        tool: 'ui_act',
        args: { action: 'scroll', deltaY: 520 },
        origin: 'helium_sidecar',
      },
      async () => {
        execCount += 1;
        return { ok: true, uiChanged: true };
      },
    );
    assert.equal(execCount, 1);
    assert.equal(s2.status, 'deduped');
    assert.equal(s2.dedupedOfActionId, s1.actionId);

    // Concurrent scroll up with clamping (< 120 -> -120)
    let upExecCount = 0;
    const [u1, u2] = await Promise.all([
      actionArbiter.execute(
        {
          tool: 'ui_act',
          args: { sessionId: 'sess_scroll', action: 'scroll', direction: 'up', amount: 40 },
          origin: 'voice_tool',
        },
        async () => {
          upExecCount += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { ok: true, uiChanged: true };
        },
      ),
      actionArbiter.execute(
        {
          tool: 'ui_act',
          args: { action: 'scroll', deltaY: -120 },
          origin: 'helium_sidecar',
        },
        async () => {
          upExecCount += 1;
          return { ok: true, uiChanged: true };
        },
      ),
    ]);
    assert.equal(upExecCount, 1);
    assert.equal(u1.ok, true);
    assert.equal(u2.status, 'deduped');
    assert.equal(u2.dedupedOfActionId, u1.actionId);

    // Distinct scroll deltaY must not be suppressed
    let distinctExecCount = 0;
    const distinct = await actionArbiter.execute(
      {
        tool: 'ui_act',
        args: { action: 'scroll', direction: 'up', amount: 300 },
        origin: 'voice_tool',
      },
      async () => {
        distinctExecCount += 1;
        return { ok: true, uiChanged: true };
      },
    );
    assert.equal(distinctExecCount, 1);
    assert.equal(distinct.status, 'verified');
  });

  it('LiveActionArbiter: clears in-flight lock on failure/throw for immediate retry, preserves dedupeWindowMs: 0, and clears maps on reset()', async () => {
    const actionArbiter = new LiveActionArbiter();

    // 1. Returned ok: false allows immediate retry
    let failCount = 0;
    const failedRes = await actionArbiter.execute(
      { tool: 'ui_act', args: { action: 'click', ref: 's1:retry1' }, origin: 'voice_tool' },
      async () => {
        failCount += 1;
        return { ok: false, error: 'transient_not_found' };
      },
    );
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.status, 'failed');

    const retryRes = await actionArbiter.execute(
      { tool: 'ui_act', args: { action: 'click', ref: 's1:retry1' }, origin: 'voice_tool' },
      async () => {
        failCount += 1;
        return { ok: true, uiChanged: true };
      },
    );
    assert.equal(failCount, 2);
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, 'verified');

    // 2. Thrown error clears in-flight lock and allows immediate retry
    let throwCount = 0;
    const thrownRes = await actionArbiter.execute(
      { tool: 'ui_act', args: { action: 'click', ref: 's1:retry2' }, origin: 'voice_tool' },
      async () => {
        throwCount += 1;
        throw new Error('cdp_disconnected');
      },
    );
    assert.equal(thrownRes.ok, false);
    assert.equal(thrownRes.status, 'failed');
    assert.equal(thrownRes.error, 'cdp_disconnected');

    const retryAfterThrow = await actionArbiter.execute(
      { tool: 'ui_act', args: { action: 'click', ref: 's1:retry2' }, origin: 'voice_tool' },
      async () => {
        throwCount += 1;
        return { ok: true, uiChanged: true };
      },
    );
    assert.equal(throwCount, 2);
    assert.equal(retryAfterThrow.ok, true);
    assert.equal(retryAfterThrow.status, 'verified');

    // 3. dedupeWindowMs: 0 never blocks rapid repeated desktop_input key presses
    let keyCount = 0;
    const [k1, k2] = await Promise.all([
      actionArbiter.execute(
        {
          tool: 'desktop_input',
          args: { action: 'key', key: 'ArrowRight' },
          origin: 'voice_tool',
          dedupeWindowMs: 0,
        },
        async () => {
          keyCount += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { ok: true };
        },
      ),
      actionArbiter.execute(
        {
          tool: 'desktop_input',
          args: { action: 'key', key: 'ArrowRight' },
          origin: 'voice_tool',
          dedupeWindowMs: 0,
        },
        async () => {
          keyCount += 1;
          return { ok: true };
        },
      ),
    ]);
    assert.equal(keyCount, 2, 'dedupeWindowMs: 0 must never coalesce rapid key presses');
    assert.equal(k1.status, 'verified');
    assert.equal(k2.status, 'verified');

    // 4. reset() clears maps and guards post-await cache writes & callbacks for pre-reset actions
    let visualMutations = 0;
    const localReceipts: string[] = [];
    let resetInVisualCb = false;
    const resetArbiter = new LiveActionArbiter({
      onAfterVisualMutation: async () => {
        visualMutations += 1;
        if (resetInVisualCb) { resetInVisualCb = false; resetArbiter.reset(); }
      },
      onLocalActionReceipt: (summary) => localReceipts.push(summary),
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let resetExecCount = 0;
    let cacheExecCount = 0;
    const clickReset = { tool: 'ui_act' as const, args: { action: 'click', ref: 's1:reset' } };
    const clickCache = { tool: 'ui_act' as const, args: { action: 'click', ref: 's1:reset-cache' } };
    const okChanged = { ok: true, uiChanged: true };
    const pendingFirst = resetArbiter.execute({ ...clickReset, origin: 'tier0_local_fast_path' }, async () => { resetExecCount += 1; await firstGate; return okChanged; });
    const pendingCache = resetArbiter.execute({ ...clickCache, origin: 'tier0_local_fast_path' }, async () => { cacheExecCount += 1; await firstGate; return okChanged; });

    resetArbiter.reset();
    const afterReset = await resetArbiter.execute({ ...clickReset, origin: 'voice_tool' }, async () => { resetExecCount += 1; return okChanged; });
    releaseFirst();
    const [firstResult, cacheResult] = await Promise.all([pendingFirst, pendingCache]);
    assert.equal(resetExecCount, 2, 'reset() must clear in-flight executions so subsequent calls run');
    assert.deepEqual([afterReset.status, firstResult.status, cacheResult.status], ['verified', 'verified', 'verified']);
    assert.equal(visualMutations, 1, 'pre-reset actions must not trigger onAfterVisualMutation after reset()');
    assert.equal(localReceipts.length, 0, 'pre-reset actions must not emit onLocalActionReceipt after reset()');

    const postResolve = await resetArbiter.execute({ ...clickCache, origin: 'tier0_local_fast_path' }, async () => { cacheExecCount += 1; return okChanged; });
    assert.equal(cacheExecCount, 2, 'resolving pre-reset action must not repopulate recentExecutions');
    assert.deepEqual([postResolve.status, visualMutations, localReceipts.length], ['verified', 2, 1]);

    resetInVisualCb = true;
    const midCb = await resetArbiter.execute(
      { tool: 'ui_act', args: { action: 'click', ref: 's1:reset-mid-cb' }, origin: 'tier0_local_fast_path' },
      async () => okChanged,
    );
    assert.equal(midCb.status, 'verified');
    assert.equal(visualMutations, 3);
    assert.equal(localReceipts.length, 1, 'reset() during onAfterVisualMutation must suppress onLocalActionReceipt');
  });

  it('LiveActionArbiter: retries waiting concurrent callers when an in-flight call fails, blocks, or throws, and re-checks privacy takeover', async () => {
    // 1. Concurrent caller retries when in-flight call returns { ok: false }
    {
      const actionArbiter = new LiveActionArbiter();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const executed: string[] = [];

      const firstPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-fail' }, origin: 'helium_sidecar' },
        async () => {
          executed.push('first');
          await firstGate;
          return { ok: false, error: 'sidecar_transient_failure' };
        },
      );
      const secondPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-fail' }, origin: 'voice_tool' },
        async () => {
          executed.push('second');
          return { ok: true, uiChanged: true };
        },
      );

      releaseFirst();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      assert.deepEqual(executed, ['first', 'second']);
      assert.equal(first.ok, false);
      assert.equal(first.status, 'failed');
      assert.equal(second.ok, true);
      assert.equal(second.status, 'verified');
      assert.equal(second.alreadyAppliedImmediately, undefined);
      assert.equal(second.dedupedOfActionId, undefined);
    }

    // 2. Concurrent caller retries when in-flight call returns { ok: false, blocked: true }
    {
      const actionArbiter = new LiveActionArbiter();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const executed: string[] = [];

      const firstPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-blocked' }, origin: 'helium_sidecar' },
        async () => {
          executed.push('first');
          await firstGate;
          return { ok: false, blocked: true, error: 'sidecar_policy_blocked' };
        },
      );
      const secondPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-blocked' }, origin: 'voice_tool' },
        async () => {
          executed.push('second');
          return { ok: true, uiChanged: true };
        },
      );

      releaseFirst();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      assert.deepEqual(executed, ['first', 'second']);
      assert.equal(first.ok, false);
      assert.equal(first.status, 'blocked');
      assert.equal(second.ok, true);
      assert.equal(second.status, 'verified');
      assert.equal(second.alreadyAppliedImmediately, undefined);
    }

    // 3. Concurrent caller retries when in-flight call throws
    {
      const actionArbiter = new LiveActionArbiter();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const executed: string[] = [];

      const firstPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-throw' }, origin: 'helium_sidecar' },
        async () => {
          executed.push('first');
          await firstGate;
          throw new Error('cdp_socket_closed');
        },
      );
      const secondPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:concurrent-throw' }, origin: 'voice_tool' },
        async () => {
          executed.push('second');
          return { ok: true, uiChanged: true };
        },
      );

      releaseFirst();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      assert.deepEqual(executed, ['first', 'second']);
      assert.equal(first.ok, false);
      assert.equal(first.status, 'failed');
      assert.equal(first.error, 'cdp_socket_closed');
      assert.equal(second.ok, true);
      assert.equal(second.status, 'verified');
      assert.equal(second.alreadyAppliedImmediately, undefined);
    }

    // 4. Three concurrent callers: first fails, second executes and succeeds, third coalesces onto second
    {
      const actionArbiter = new LiveActionArbiter();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let releaseSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      const executed: string[] = [];

      const firstPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:three-way' }, origin: 'helium_sidecar' },
        async () => {
          executed.push('first');
          await firstGate;
          return { ok: false, error: 'first_failed' };
        },
      );
      const secondPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:three-way' }, origin: 'voice_tool' },
        async () => {
          executed.push('second');
          await secondGate;
          return { ok: true, uiChanged: true, winner: 'second' };
        },
      );
      const thirdPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:three-way' }, origin: 'tier0_local_fast_path' },
        async () => {
          executed.push('third');
          return { ok: true, uiChanged: true, winner: 'third' };
        },
      );

      releaseFirst();
      await new Promise((r) => setTimeout(r, 15));
      releaseSecond();
      const [first, second, third] = await Promise.all([firstPromise, secondPromise, thirdPromise]);

      assert.deepEqual(
        executed,
        ['first', 'second'],
        'Third caller must wait on second caller instead of double-executing',
      );
      assert.equal(first.ok, false);
      assert.equal(first.status, 'failed');
      assert.equal(second.ok, true);
      assert.equal(second.status, 'verified');
      assert.equal(third.ok, true);
      assert.equal(third.status, 'deduped');
      assert.equal(third.alreadyAppliedImmediately, true);
      assert.equal(third.dedupedOfActionId, second.actionId);
      assert.equal(third.winner, 'second');
    }

    // 5. Privacy takeover starting while waiting prevents fallback execution
    {
      let privacyLocked = false;
      const actionArbiter = new LiveActionArbiter({
        arbiter: {
          getSnapshot: () => ({
            state: privacyLocked ? 'HUMAN_TAKEOVER' : 'AGENT_CONTROL',
            locked: privacyLocked,
          }),
        },
      });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const executed: string[] = [];

      const firstPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:privacy-fallback' }, origin: 'helium_sidecar' },
        async () => {
          executed.push('first');
          await firstGate;
          return { ok: false, error: 'aborted_before_takeover' };
        },
      );
      const secondPromise = actionArbiter.execute(
        { tool: 'ui_act', args: { action: 'click', ref: 's1:privacy-fallback' }, origin: 'voice_tool' },
        async () => {
          executed.push('second');
          return { ok: true, uiChanged: true };
        },
      );

      privacyLocked = true;
      releaseFirst();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      assert.deepEqual(executed, ['first'], 'Waiting caller must not execute when privacy takeover is active');
      assert.equal(first.ok, false);
      assert.equal(first.status, 'failed');
      assert.equal(second.ok, false);
      assert.equal(second.blocked, true);
      assert.equal(second.code, 'HUMAN_IN_CONTROL');
      assert.equal(second.status, 'blocked');
      assert.equal(second.error, 'human_in_control');
    }
  });

  it('handles CJK-spaced ASR transcripts across directional, casual play, close, and worker-stop reflexes', () => {
    assert.deepEqual(parseInstantDirectionalKeys('往 上,'), ['ArrowUp']);
    assert.deepEqual(parseInstantDirectionalKeys('向 左 滑'), ['ArrowLeft']);
    assert.deepEqual(parseInstantDirectionalKeys('再 往 下'), ['ArrowDown']);
    assert.deepEqual(parseInstantDirectionalKeys('Go left'), ['ArrowLeft']);
    assert.equal(parseInstantDirectionalKeys('不 要 往 上'), null);
    assert.equal(parseInstantDirectionalKeys('左 边 按 钮'), null);

    assert.equal(classifyInstantCasualPlayReflex('你 自己 看着 屏幕 玩 几 不'), 'few_moves');
    assert.equal(classifyInstantCasualPlayReflex('你 自己 看着 屏幕 玩 幾不 吧,'), 'few_moves');
    assert.equal(classifyInstantCasualPlayReflex('你自己看着屏幕玩几步吧'), 'few_moves');
    assert.equal(classifyInstantCasualPlayReflex('play a few moves yourself'), 'few_moves');
    assert.equal(classifyInstantCasualPlayReflex('你自己玩吧'), 'continuous');
    assert.equal(classifyInstantCasualPlayReflex('play on your own'), 'continuous');
    assert.equal(classifyInstantCasualPlayReflex('你能自己玩吗？'), null);
    assert.equal(classifyInstantCasualPlayReflex('写脚本把分刷爆'), null);

    assert.equal(isExplicitWindowCloseIntent('把 窗口 关 掉'), true);
    assert.equal(isExplicitWorkerStopIntent('停 下来'), true);
  });

  it('acquires transient AGENT_CONTROL on unlocked idle-yielded desktop for Live ui_act while still blocking locked privacy takeover', async () => {
    const baseDir = makeTempDir('live-transient-ctrl');
    const workspaceDir = makeTempDir('live-transient-ctrl-work');
    const upstreamMsgs: Record<string, unknown>[] = [];
    const observedControlStates: string[] = [];
    const activityEvents: Array<Record<string, unknown>> = [];
    let releaseCalls = 0;

    const arbiter = new InputArbiter();
    // Simulate idle-yielded unlocked desktop (the exact default state when human opens Hi0!)
    arbiter.takeover('local-console', { locked: false, idleYield: true });
    const initialEpoch = arbiter.getSnapshot().epoch;

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_tc_1' }));
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                event_type: 'function_call',
                call_id: 'fc_tc_act_unlocked',
                name: 'ui_act',
                arguments: { action: 'click', ref: `@e${initialEpoch}:s1:n4` },
              }),
            );
          }, 20);
        }
        if (msg.event_type === 'function_result' && msg.call_id === 'fc_tc_act_unlocked') {
          // Now explicitly LOCK human privacy takeover and issue another ui_act -> MUST fail closed!
          arbiter.takeover('local-console', { locked: true });
          ws.send(
            JSON.stringify({
              event_type: 'function_call',
              call_id: 'fc_tc_act_locked',
              name: 'ui_act',
              arguments: { action: 'click', ref: `@e${initialEpoch}:s1:n4` },
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyTransientCtrlKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter,
      acquireAgentControlIfUnlocked: () => {
        const snap = arbiter.getSnapshot();
        if (snap.state === 'HUMAN_TAKEOVER' && !snap.locked) {
          arbiter.handback(snap.controllerClientId ?? 'local-console', {
            clearClipboard: false,
            preserveEpochIfIdle: true,
          });
          return true;
        }
        return false;
      },
      releaseTransientAgentControl: () => {
        releaseCalls += 1;
        if (arbiter.getSnapshot().state === 'AGENT_CONTROL') {
          arbiter.takeover('local-console', { locked: false, idleYield: true });
        }
      },
      heartbeatIntervalMs: 0,
      broadcastActivityEvent: (ev) => {
        activityEvents.push(ev as unknown as Record<string, unknown>);
      },
      getMcpRuntime: () => ({
        executeTool: async (tool, input = {}, hooks) => {
          const blocked = arbiter.guardMcpTool(tool, {
            ...(typeof input.ref === 'string' ? { ref: input.ref } : {}),
          });
          if (blocked) return blocked;
          observedControlStates.push(`${tool}:${arbiter.getSnapshot().state}:e${arbiter.getSnapshot().epoch}`);
          hooks?.onHighlight?.({
            x: 900,
            y: 40,
            width: 80,
            height: 28,
            windowKey: 'host-browser',
            kind: 'click',
            to: { x: 940, y: 54 },
            label: 'Clicking New Game',
          });
          return { ok: true, data: { acted: true, uiChanged: true } };
        },
      }),
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_tc_act_locked'),
      2_500,
      'both unlocked and locked ui_act results',
    );

    const parseFnResult = (callId: string): Record<string, unknown> => {
      const raw = upstreamMsgs.find(
        (m) => m.event_type === 'function_result' && m.call_id === callId,
      )?.result;
      if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>;
      return (raw as Record<string, unknown>) ?? {};
    };
    const unlockedRes = parseFnResult('fc_tc_act_unlocked');
    const lockedRes = parseFnResult('fc_tc_act_locked');

    assert.equal(unlockedRes?.ok, true, 'Unlocked idle-yielded desktop must allow transient AGENT_CONTROL for ui_act');
    assert.deepEqual(observedControlStates, [`ui_act:AGENT_CONTROL:e${initialEpoch}`]);
    assert.equal(releaseCalls, 1, 'Transient control must be released cleanly in finally');
    assert.equal(
      activityEvents.filter((e) => e.type === 'activity.highlight').length,
      1,
      'Real Agent Cursor highlight must fire on unlocked ui_act',
    );
    assert.equal(lockedRes?.ok, false, 'Explicit locked privacy takeover MUST fail closed');
    assert.equal(lockedRes?.code, 'HUMAN_IN_CONTROL');
  });

  it('spawns a second parallel Task Desktop instead of steering when user asks for another desktop, and serves 204 for artifact /favicon.ico', async () => {
    const baseDir = makeTempDir('live-parallel-tasks');
    const workspaceDir = makeTempDir('live-parallel-tasks-work');
    const upstreamMsgs: Record<string, unknown>[] = [];
    const clientMsgs: Array<Record<string, unknown>> = [];

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_par_1' }));
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                event_type: 'function_call',
                call_id: 'fc_par_1',
                name: 'dispatch_or_steer_worker',
                arguments: { instruction: 'Analyze inference cost trends in Python' },
              }),
            );
          }, 20);
        }
        if (msg.event_type === 'function_result' && msg.call_id === 'fc_par_1') {
          // While task 1 is still running, dispatch a second parallel desktop with default mode='auto'
          ws.send(
            JSON.stringify({
              event_type: 'function_call',
              call_id: 'fc_par_2',
              name: 'dispatch_or_steer_worker',
              arguments: {
                instruction: '同时再开第二个后台任务桌面，写一个番茄钟小程序',
                mode: 'auto',
              },
            }),
          );
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 1_500);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          ctx.emitTextDelta(`Done: ${ctx.text}`);
          return { stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyParallelTasksKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    clientWs.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_par_2'),
      2_500,
      'both parallel task dispatches returned',
    );

    const spawned = clientMsgs.filter((m) => m.type === 'desktop.spawned');
    assert.equal(spawned.length, 2, 'Explicit parallel desktop request must spawn a 2nd Task Desktop');
    assert.notEqual(spawned[0]?.sessionId, spawned[1]?.sessionId);

    // Also verify artifact preview server returns 204 No Content for /favicon.ico (never 403)
    const statusRes = await fetch(`${hub.url}/api/status`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    const statusJson = (await statusRes.json()) as { previewOrigin?: string };
    assert.ok(statusJson.previewOrigin, 'previewOrigin should be exposed on /api/status');
    const favRes = await fetch(`${statusJson.previewOrigin}/favicon.ico`);
    assert.equal(favRes.status, 204, 'Artifact preview server must return 204 for /favicon.ico');
  });

  it('Scenario 14: speaking casually on an empty desktop NEVER invokes ui_observe or cold-launches Host Browser', async () => {
    const baseDir = makeTempDir('empty-greet');
    const workspaceDir = makeTempDir('empty-greet-work');
    let sidecarFetchCalls = 0;
    let hostBrowserCdpCalls = 0;
    let hostBrowserNewTabCalls = 0;
    let mcpObserveCalls = 0;

    // 1. Direct mcp-runtime invariant: read-only `ui_observe` must fail cleanly without calling
    // `hostBrowser.cdpCommand` (which would cold-launch Chrome) when Host Browser is stopped.
    const directRuntime = createMcpRuntime({
      arbiter: new InputArbiter(),
      workspaceDir,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => false,
        getActiveSurface: () => 'wayland',
        launchApp: async () => null,
        markWaylandActive: () => {},
        shouldPreferForDesktopScreenshot: () => false,
        shouldRouteDefaultCdp: () => true,
        hasTrackedTarget: () => false,
        cdpTargets: async () => [],
        cdpCommand: async <T = unknown>() => {
          hostBrowserCdpCalls += 1;
          return { ok: true, result: {} as T };
        },
        cdpBatch: async () => {
          hostBrowserCdpCalls += 1;
          return { ok: true, results: [] };
        },
      },
    });
    const directObs = await directRuntime.executeTool('ui_observe', {});
    assert.equal(directObs.ok, false);
    assert.equal(directObs.error?.code, 'SEMANTIC_UNAVAILABLE');
    assert.equal(
      hostBrowserCdpCalls,
      0,
      'Read-only ui_observe must NEVER invoke hostBrowser.cdpCommand / cold-launch Chrome on empty desktop',
    );

    // 2. End-to-end Live Voice greeting ("你好") on an empty desktop must NOT invoke ui_observe or open a browser
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_empty_1' }));
          setTimeout(() => {
            ws.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tr_hi', source: 'user', transcription_type: 'final' }));
            ws.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tr_hi', source: 'user', transcription_type: 'final', text: '你好' }));
            ws.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tr_hi', source: 'user', transcription_type: 'final' }));
          }, 20);
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({ port: 0, baseDataDir: baseDir, workspaceDir });
    closers.push(() => hub.close());
    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyEmptyGreetKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
      heliumSidecarGraceMs: 0,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => false,
        getStatus: () => ({ screencastActive: false }),
        getActiveTabId: () => null,
        launchApp: async () => {
          hostBrowserNewTabCalls += 1;
          return null;
        },
        openTab: async () => {
          hostBrowserNewTabCalls += 1;
          return { ok: true, activeTabId: 'unexpected' };
        },
        cdpCommand: async <T = unknown>() => {
          hostBrowserCdpCalls += 1;
          return { ok: true, result: {} as T };
        },
        cdpTargets: async () => [],
      },
      getMcpRuntime: () => ({
        executeTool: async (tool) => {
          if (tool === 'ui_observe') mcpObserveCalls += 1;
          return { ok: true, data: {} };
        },
      }),
      fetchImpl: (async () => {
        sidecarFetchCalls += 1;
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'NOOP' }] } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    await waitForCondition(() => sidecarFetchCalls >= 1, 2_500, 'sidecar evaluated greeting');
    assert.equal(mcpObserveCalls, 0, 'Empty desktop greeting must NEVER call ui_observe');
    assert.equal(hostBrowserCdpCalls, 0, 'Empty desktop greeting must NEVER call hostBrowser.cdpCommand');
    assert.equal(hostBrowserNewTabCalls, 0, 'Empty desktop greeting must NEVER open a browser tab');
  });

  it('Scenario 13: queryHeliumToolSidecar selects public Flash without thinkingLevel for public BYOK keys and retries once on 404 when discoveredModels is empty', async () => {
    const publicCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const publicFetch = (async (url: string | URL, init?: RequestInit) => {
      publicCalls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'open_url_or_app',
                      args: { url: 'https://play2048.co' },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const pubRes = await queryHeliumToolSidecar({
      apiKey: 'AIzaSyPublicKey',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      discoveredModels: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
      fetchFn: publicFetch,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      promptText: JSON.stringify({ userUtterance: '打开 2048' }),
      includeBrowserTools: false,
    });
    assert.equal(pubRes.error, undefined);
    assert.equal(pubRes.model, 'gemini-2.5-flash');
    assert.equal(publicCalls.length, 1);
    assert.match(publicCalls[0]!.url, /\/models\/gemini-2\.5-flash:generateContent$/);
    const pubGenCfg = publicCalls[0]!.body.generationConfig as Record<string, unknown> | undefined;
    assert.equal(pubGenCfg?.thinkingConfig, undefined);
    assert.deepEqual(pubRes.functionCall, {
      name: 'open_url_or_app',
      args: { url: 'https://play2048.co' },
    });

    // Empty discoveredModels: HTTP 404 on gemini-helium triggers bounded single fallback retry to gemini-2.5-flash
    const fallbackCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fallbackFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      fallbackCalls.push({
        url: u,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      if (u.includes('/models/gemini-helium:generateContent')) {
        return new Response('{"error":{"code":404,"message":"Model not found"}}', { status: 404 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'ui_act',
                      args: { action: 'click', ref: 's1:n9' },
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const envRes = await queryHeliumToolSidecar({
      apiKey: 'AIzaSyEnvOnlyKey',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      discoveredModels: [],
      fetchFn: fallbackFetch,
      signal: new AbortController().signal,
      timeoutMs: 2_000,
      promptText: JSON.stringify({ userUtterance: 'click confirm' }),
      includeBrowserTools: true,
    });
    assert.equal(envRes.error, undefined);
    assert.equal(envRes.model, 'gemini-2.5-flash');
    assert.equal(fallbackCalls.length, 2);
    assert.match(fallbackCalls[0]!.url, /\/models\/gemini-helium:generateContent$/);
    assert.match(fallbackCalls[1]!.url, /\/models\/gemini-2\.5-flash:generateContent$/);
    assert.equal(
      (fallbackCalls[1]!.body.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig,
      undefined,
    );
    assert.deepEqual(envRes.functionCall, {
      name: 'ui_act',
      args: { action: 'click', ref: 's1:n9' },
    });
  });

  it('keeps activeBackgroundWorkerSessionId across question.asked so dispatch_or_steer_worker steers and stop_active_worker cancels the waiting worker instead of main', async () => {
    const baseDir = makeTempDir('question-steer-stop');
    const workspaceDir = makeTempDir('question-steer-stop-work');
    const upstreamMsgs: Record<string, unknown>[] = [];
    const clientMsgs: Array<Record<string, unknown>> = [];
    const steeredEvents: Array<{ sessionId: string; text: string }> = [];
    let upstreamWs: WebSocket | null = null;

    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer });
    upstreamWss.on('connection', (ws) => {
      upstreamWs = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        upstreamMsgs.push(msg);
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_q_steer_1' }));
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                event_type: 'function_call',
                call_id: 'fc_q_dispatch',
                name: 'dispatch_or_steer_worker',
                arguments: { instruction: 'Analyze quarterly revenue CSV' },
              }),
            );
          }, 20);
        }
      });
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamServer.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          await ctx.askQuestions([
            {
              id: 'q_refunds',
              question: 'Should I include refunds in gross revenue?',
            },
          ]);
          ctx.emitTextDelta('Completed after question.');
          return { stopReason: 'end_turn' };
        },
      },
    });
    closers.push(() => hub.close());
    const unsubSteer = hub.managedAgentHost.subscribeEvents((ev) => {
      if (ev.type === 'steer.accepted') {
        steeredEvents.push({ sessionId: ev.sessionId, text: ev.text });
      }
    });
    closers.push(() => unsubSteer());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyQuestionSteerStopKey_01',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const liveHttp = createServer();
    await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
    const livePort = (liveHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: new InputArbiter(),
      heartbeatIntervalMs: 0,
    });
    liveHttp.on('upgrade', (req, sock, head) => {
      liveCtrl.handleUpgrade(req, sock, head, new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`));
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => liveHttp.close(() => r()));
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    clientWs.on('message', (d, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(d.toString('utf8')) as Record<string, unknown>);
    });
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    // 1. Wait for delegated worker spawn and question.asked milestone
    await waitForCondition(
      () =>
        clientMsgs.some((m) => m.type === 'desktop.spawned') &&
        clientMsgs.some((m) => m.type === 'live.milestone' && m.kind === 'question.asked'),
      3_000,
      'delegated worker question.asked milestone',
    );
    const mainSessionId = hub.managedAgentHost.getOrCreateMainSession().id;
    const spawnedBeforeSteer = clientMsgs.filter((m) => m.type === 'desktop.spawned');
    assert.equal(spawnedBeforeSteer.length, 1);
    const workerSessionId = String(spawnedBeforeSteer[0]!.sessionId);
    assert.notEqual(workerSessionId, mainSessionId);
    assert.equal(hub.managedAgentHost.getSessionSummary?.(workerSessionId)?.status, 'waiting_question');

    const parseFnResult = (callId: string): Record<string, unknown> => {
      const raw = upstreamMsgs.find(
        (m) => m.event_type === 'function_result' && m.call_id === callId,
      )?.result;
      if (typeof raw === 'string') return JSON.parse(raw) as Record<string, unknown>;
      return (raw as Record<string, unknown>) ?? {};
    };

    // 2. Follow-up dispatch_or_steer_worker must steer the waiting worker (NOT spawn a new Task Desktop)
    upstreamWs!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_q_steer',
        name: 'dispatch_or_steer_worker',
        arguments: { instruction: 'Yes, include refunds in gross revenue', mode: 'auto' },
      }),
    );
    await waitForCondition(
      () =>
        upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_q_steer') &&
        steeredEvents.some((e) => e.sessionId === workerSessionId),
      2_500,
      'waiting worker steered',
    );
    const steerResult = parseFnResult('fc_q_steer');
    assert.equal(steerResult.ok, true);
    assert.equal(steerResult.action, 'steered');
    assert.equal(steerResult.sessionId, workerSessionId);
    assert.equal(
      clientMsgs.filter((m) => m.type === 'desktop.spawned').length,
      1,
      'Steering a waiting_question worker must not spawn a second Task Desktop',
    );
    assert.equal(
      steeredEvents.some(
        (e) => e.sessionId === workerSessionId && e.text === 'Yes, include refunds in gross revenue',
      ),
      true,
    );

    // 3. Explicit stop command + stop_active_worker must cancel the waiting worker instead of main
    clientWs.send(JSON.stringify({ type: 'text.input', text: 'stop the task' }));
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'transcript.input' && m.text === 'stop the task'),
      2_000,
      'explicit stop transcript recorded',
    );
    upstreamWs!.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_q_stop',
        name: 'stop_active_worker',
        arguments: {},
      }),
    );
    await waitForCondition(
      () => upstreamMsgs.some((m) => m.event_type === 'function_result' && m.call_id === 'fc_q_stop'),
      2_500,
      'stop_active_worker result',
    );
    const stopResult = parseFnResult('fc_q_stop');
    assert.equal(stopResult.ok, true);
    assert.equal(stopResult.stopped, true);
    assert.equal(stopResult.sessionId, workerSessionId);
    assert.notEqual(stopResult.sessionId, mainSessionId);
    await waitForCondition(
      () => hub.managedAgentHost.getSessionSummary?.(workerSessionId)?.status === 'cancelled',
      2_000,
      'waiting worker cancelled',
    );
    assert.notEqual(hub.managedAgentHost.getSessionSummary?.(mainSessionId)?.status, 'cancelled');
  });
});
