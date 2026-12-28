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
import { LiveActionArbiter } from '../src/live/live-action-arbiter.js';
import { LiveBootstrapOrchestrator } from '../src/live/live-bootstrap-orchestrator.js';
import { LiveImBridge } from '../src/live/live-im-bridge.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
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
    assert.equal(bridge.hasDelegatedTask('task_bg_42'), false);
    assert.equal(mainSessionId, 'main_unified_1');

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
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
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
      `ws://127.0.0.1:${hub.port}/api/managed/live?transport=webrtc`,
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
});
