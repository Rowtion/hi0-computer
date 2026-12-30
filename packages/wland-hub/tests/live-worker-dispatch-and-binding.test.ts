import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildDispatchOrSteerWorkerParametersSchema } from '@hi0/managed-agent';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import {
  CONTRADICTORY_ACTION_REFUSAL_RE,
  matchesContradictoryActionRefusal,
  queryHeliumToolSidecar,
} from '../src/live/live-helium-sidecar.js';
import {
  LiveSessionBridgeBinder,
  type LiveClientBridge,
} from '../src/live/live-ws-gateway.js';
import type { DefaultManagedBackendHooks } from '../src/managed-agent-host.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-vw-${prefix}-`));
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

function parseFnResult(
  upstreamMsgs: readonly Record<string, unknown>[],
  callId: string,
): Record<string, unknown> {
  const msg = upstreamMsgs.find(
    (m) => m.event_type === 'function_result' && m.call_id === callId,
  );
  if (!msg) return {};
  if (typeof msg.result === 'string') {
    return JSON.parse(msg.result) as Record<string, unknown>;
  }
  return (msg.result as Record<string, unknown>) ?? {};
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop()!;
    try {
      await fn();
    } catch {
      // Best-effort test teardown
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function setupLiveHarness(options?: {
  arbiter?: InputArbiter;
  durableThreeSlot?: boolean;
  wrapHost?: (
    host: Awaited<ReturnType<typeof createHubServer>>['managedAgentHost'],
  ) => Awaited<ReturnType<typeof createHubServer>>['managedAgentHost'];
  turnExecutor?: DefaultManagedBackendHooks['turnExecutor'];
  executeSystemControl?: () => Promise<Record<string, unknown>>;
}) {
  const baseDir = makeTempDir('base');
  const workspaceDir = makeTempDir('work');
  const upstreamMsgs: Record<string, unknown>[] = [];
  const clientMsgs: Array<Record<string, unknown>> = [];
  const openLlmResponses = new Set<import('node:http').ServerResponse>();
  const llmRequests: string[] = [];
  let upstreamWs: WebSocket | null = null;

  const upstreamServer = createServer((req, res) => {
    if (options?.durableThreeSlot && req.method === 'POST') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        llmRequests.push(body);
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': keepalive\n\n');
        openLlmResponses.add(res);
        res.on('close', () => {
          openLlmResponses.delete(res);
          if (!res.writableEnded) res.end();
        });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const upstreamWss = new WebSocketServer({ server: upstreamServer });
  upstreamWss.on('connection', (ws) => {
    upstreamWs = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      upstreamMsgs.push(msg);
      if (msg.event_type === 'interaction.create') {
        ws.send(
          JSON.stringify({
            event_type: 'interaction.created',
            interaction_id: `int_vw_${Date.now()}`,
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstreamServer.address() as AddressInfo).port;
  closers.push(async () => {
    for (const res of Array.from(openLlmResponses)) {
      if (!res.writableEnded) res.end();
    }
    openLlmResponses.clear();
    for (const c of upstreamWss.clients) c.terminate();
    await new Promise<void>((r) => upstreamWss.close(() => r()));
    await new Promise<void>((r) => upstreamServer.close(() => r()));
  });

  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir,
    ...(!options?.durableThreeSlot && options?.turnExecutor
      ? { managedAgentHooks: { turnExecutor: options.turnExecutor } }
      : {}),
  });
  closers.push(() => hub.close());

  await hub.managedAgentHost.updateProviderConfig({
    provider: 'gemini',
    apiKey: 'AIzaSyVoiceWorkersSlice6TestKey_01',
    baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
    setActive: true,
  });

  const host = options?.wrapHost
    ? options.wrapHost(hub.managedAgentHost)
    : hub.managedAgentHost;
  const arbiter = options?.arbiter ?? new InputArbiter();

  const liveHttp = createServer();
  await new Promise<void>((r) => liveHttp.listen(0, '127.0.0.1', r));
  const livePort = (liveHttp.address() as AddressInfo).port;
  const liveCtrl = createManagedLiveWebSocketController({
    host,
    getServerPort: () => livePort,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
    arbiter,
    heartbeatIntervalMs: 0,
    heliumSidecarEnabled: false,
    ...(options?.executeSystemControl
      ? { executeSystemControl: options.executeSystemControl }
      : {}),
  });
  liveHttp.on('upgrade', (req, sock, head) => {
    liveCtrl.handleUpgrade(
      req,
      sock,
      head,
      new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`),
    );
  });
  closers.push(async () => {
    await liveCtrl.close();
    await new Promise<void>((r) => liveHttp.close(() => r()));
  });

  const clientWs = new WebSocket(
    `ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1`,
    { headers: { Origin: `http://127.0.0.1:${livePort}` } },
  );
  clientWs.on('message', (data, isBinary) => {
    if (!isBinary) {
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    }
  });
  closers.push(() => {
    if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
  });

  await waitForCondition(
    () => clientMsgs.some((m) => m.type === 'live.ready') && upstreamWs !== null,
    2_000,
    'live.ready',
  );

  return {
    hub,
    host,
    arbiter,
    liveCtrl,
    livePort,
    clientWs,
    getUpstreamWs: () => upstreamWs!,
    upstreamMsgs,
    clientMsgs,
    llmRequests,
  };
}

describe('HIGH-01: multi-worker 3-task concurrency SSOT & structured dispatch schema', () => {
  it('exposes explicit action (spawn|steer|cancel) and targetWorkerId alongside backwards-compatible mode', () => {
    const schema = buildDispatchOrSteerWorkerParametersSchema();
    const props = schema.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(props.action?.enum, ['spawn', 'steer', 'cancel']);
    assert.equal(props.targetWorkerId?.type, 'string');
    assert.deepEqual(props.mode?.enum, ['auto', 'prompt', 'steer']);
    assert.deepEqual(schema.required, ['instruction']);
  });

  it('dispatches 3 concurrent tasks WITHOUT saying "并行", never hijacks worker 1, and supports independent steer & cancel by targetWorkerId', async () => {
    const steeredEvents: Array<{ sessionId: string; text: string }> = [];

    const harness = await setupLiveHarness({ durableThreeSlot: true });
    const unsub = harness.hub.managedAgentHost.subscribeEvents((ev) => {
      if (ev.type === 'steer.accepted') {
        steeredEvents.push({ sessionId: ev.sessionId, text: ev.text });
      }
    });
    closers.push(() => unsub());

    const up = harness.getUpstreamWs();
    // Dispatch 3 completely independent tasks WITHOUT saying "并行" / "parallel" and WITHOUT mode="prompt"
    const tasks = [
      { callId: 'fc_w1', instruction: 'Research NVIDIA quarterly earnings report' },
      { callId: 'fc_w2', instruction: 'Search Tokyo flight prices for next month' },
      { callId: 'fc_w3', instruction: 'Draft Q4 engineering roadmap summary' },
    ];

    const workerIds: string[] = [];
    for (const task of tasks) {
      up.send(
        JSON.stringify({
          event_type: 'function_call',
          call_id: task.callId,
          name: 'dispatch_or_steer_worker',
          arguments: { instruction: task.instruction },
        }),
      );
      await waitForCondition(
        () =>
          harness.upstreamMsgs.some(
            (m) => m.event_type === 'function_result' && m.call_id === task.callId,
          ),
        2_000,
        `${task.callId} result`,
      );
      const res = parseFnResult(harness.upstreamMsgs, task.callId);
      assert.equal(res.accepted, true);
      assert.equal(res.action, 'dispatched', `${task.callId} must spawn, not steer/hijack`);
      assert.equal(res.status, 'running');
      assert.equal(typeof res.sessionId, 'string');
      workerIds.push(String(res.sessionId));
    }

    assert.equal(new Set(workerIds).size, 3, 'All 3 tasks must spawn 3 distinct worker sessions');
    assert.equal(steeredEvents.length, 0, 'Worker 1 must NEVER be hijacked via steerSession');
    await waitForCondition(() => harness.llmRequests.length === 3, 2_000, 'all 3 turns executing');

    const spawnedEvents = harness.clientMsgs.filter((m) => m.type === 'desktop.spawned');
    assert.equal(spawnedEvents.length, 3);
    assert.deepEqual(
      spawnedEvents.map((e) => e.status),
      ['running', 'running', 'running'],
    );

    const [w1, w2, w3] = workerIds as [string, string, string];

    // Steer Worker 2 specifically by targetWorkerId
    up.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_steer_w2',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: 'Include Haneda airport non-stop flights too',
          action: 'steer',
          targetWorkerId: w2,
        },
      }),
    );
    await waitForCondition(
      () =>
        harness.upstreamMsgs.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_steer_w2',
        ),
      2_000,
      'steer worker 2 result',
    );
    const steerRes = parseFnResult(harness.upstreamMsgs, 'fc_steer_w2');
    assert.equal(steerRes.accepted, true);
    assert.equal(steerRes.action, 'steered');
    assert.equal(steerRes.sessionId, w2);
    assert.equal(
      steeredEvents.some((e) => e.sessionId === w2),
      true,
      'Worker 2 must receive the targeted steer',
    );
    assert.equal(
      steeredEvents.some((e) => e.sessionId === w1 || e.sessionId === w3),
      false,
      'Workers 1 and 3 must remain untouched when steering Worker 2',
    );

    // Cancel Worker 1 independently by targetWorkerId
    up.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_cancel_w1',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: 'Cancel NVIDIA earnings worker',
          action: 'cancel',
          targetWorkerId: w1,
        },
      }),
    );
    await waitForCondition(
      () =>
        harness.upstreamMsgs.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_cancel_w1',
        ),
      2_000,
      'cancel worker 1 result',
    );
    const cancelW1Res = parseFnResult(harness.upstreamMsgs, 'fc_cancel_w1');
    assert.equal(cancelW1Res.accepted, true);
    assert.equal(cancelW1Res.action, 'cancelled');
    assert.equal(cancelW1Res.sessionId, w1);
    assert.equal(cancelW1Res.status, 'cancelled');

    await waitForCondition(
      () => harness.hub.managedAgentHost.getSessionSummary?.(w1)?.status === 'cancelled',
      2_000,
      'worker 1 cancelled',
    );
    assert.equal(harness.hub.managedAgentHost.getSessionSummary?.(w2)?.status, 'running');
    assert.equal(harness.hub.managedAgentHost.getSessionSummary?.(w3)?.status, 'running');

    // Cancel Worker 3 independently while Worker 2 stays running
    up.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_cancel_w3',
        name: 'dispatch_or_steer_worker',
        arguments: {
          instruction: 'Cancel roadmap summary worker',
          action: 'cancel',
          targetWorkerId: w3,
        },
      }),
    );
    await waitForCondition(
      () =>
        harness.upstreamMsgs.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_cancel_w3',
        ),
      2_000,
      'cancel worker 3 result',
    );
    assert.equal(parseFnResult(harness.upstreamMsgs, 'fc_cancel_w3').sessionId, w3);
    await waitForCondition(
      () => harness.hub.managedAgentHost.getSessionSummary?.(w3)?.status === 'cancelled',
      2_000,
      'worker 3 cancelled',
    );
    assert.equal(harness.hub.managedAgentHost.getSessionSummary?.(w2)?.status, 'running');
  });
});

describe('HIGH-02: await submitInput real queued status & zero orphan desktops on failure', () => {
  it('returns real "queued" status (both tool result and desktop.spawned) for a 4th task at 3/3 capacity', async () => {
    const harness = await setupLiveHarness({ durableThreeSlot: true });
    const up = harness.getUpstreamWs();

    // Fill all 3 concurrent task desktop slots
    for (let i = 1; i <= 3; i += 1) {
      up.send(
        JSON.stringify({
          event_type: 'function_call',
          call_id: `fc_slot_${i}`,
          name: 'dispatch_or_steer_worker',
          arguments: { instruction: `Background task slot ${i}` },
        }),
      );
      await waitForCondition(
        () =>
          harness.upstreamMsgs.some(
            (m) => m.event_type === 'function_result' && m.call_id === `fc_slot_${i}`,
          ),
        2_000,
        `slot ${i} result`,
      );
      assert.equal(parseFnResult(harness.upstreamMsgs, `fc_slot_${i}`).status, 'running');
    }

    // Dispatch 4th task at 3/3 capacity -> MUST report real 'queued' status (never lie 'running')
    up.send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_slot_4',
        name: 'dispatch_or_steer_worker',
        arguments: { instruction: 'Fourth queued background task' },
      }),
    );
    await waitForCondition(
      () =>
        harness.upstreamMsgs.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_slot_4',
        ),
      2_000,
      'slot 4 result',
    );
    const res4 = parseFnResult(harness.upstreamMsgs, 'fc_slot_4');
    assert.equal(res4.accepted, true);
    assert.equal(res4.action, 'dispatched');
    assert.equal(res4.status, 'queued', '4th worker at 3/3 capacity must report status="queued"');

    const spawned4 = harness.clientMsgs.find(
      (m) => m.type === 'desktop.spawned' && m.sessionId === res4.sessionId,
    );
    assert.ok(spawned4, 'desktop.spawned must be emitted for the queued 4th task');
    assert.equal(
      spawned4?.status,
      'queued',
      'desktop.spawned must carry real status="queued" instead of lying "running"',
    );
  });

  it('cleans up newly created empty session and emits zero desktop.spawned when submitInput fails', async () => {
    const harness = await setupLiveHarness({
      wrapHost: (origHost) => {
        const wrapped = Object.create(origHost) as typeof origHost;
        wrapped.submitInput = async () => {
          throw new Error('simulated_provider_outage');
        };
        return wrapped;
      },
    });
    const sessionsBefore = harness.hub.managedAgentHost.listSessions(50).sessions.map((s) => s.id);

    harness.getUpstreamWs().send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_fail_orphan',
        name: 'dispatch_or_steer_worker',
        arguments: { instruction: 'Task that fails during submitInput' },
      }),
    );
    await waitForCondition(
      () =>
        harness.upstreamMsgs.some(
          (m) => m.event_type === 'function_result' && m.call_id === 'fc_fail_orphan',
        ),
      2_000,
      'failed dispatch result',
    );
    const failRes = parseFnResult(harness.upstreamMsgs, 'fc_fail_orphan');
    assert.equal(failRes.accepted, false);
    assert.equal(failRes.action, 'failed');
    assert.equal(failRes.status, 'error');

    const spawnedEvents = harness.clientMsgs.filter((m) => m.type === 'desktop.spawned');
    assert.equal(
      spawnedEvents.length,
      0,
      'Failed submitInput must NOT emit desktop.spawned or spawn a duplicate recovery desktop',
    );

    const sessionsAfter = harness.hub.managedAgentHost.listSessions(50).sessions.map((s) => s.id);
    assert.deepEqual(
      sessionsAfter,
      sessionsBefore,
      'Failed submitInput must delete the newly created empty session leaving 0 orphan desktops',
    );
  });
});

describe('MED-01: serialized per-session bindBridgeToSession with monotonic bindingGeneration', () => {
  function makeMockBridge(
    id: string,
    binder: LiveSessionBridgeBinder,
    options?: {
      initialSessionId?: string;
      autoAssignedLiveSession?: boolean;
      onTeardown?: (closeOptions?: { code: number; reason: string }) => Promise<void> | void;
    },
  ) {
    const teardownCalls: Array<{ code: number; reason: string } | undefined> = [];
    const bridge: LiveClientBridge = {
      ws: {} as WebSocket,
      sessionId: options?.initialSessionId ?? '',
      missedPongs: 0,
      autoAssignedLiveSession: options?.autoAssignedLiveSession,
      teardown: async (closeOptions) => {
        teardownCalls.push(closeOptions);
        await options?.onTeardown?.(closeOptions);
        binder.unregisterBridge(bridge);
      },
    };
    binder.registerBridge(bridge);
    return { id, bridge, teardownCalls };
  }

  it('aborts superseded bridge B cleanly after awaiting A.teardown() when bridge C races for the same sessionId', async () => {
    const binder = new LiveSessionBridgeBinder();
    const events: string[] = [];

    let resolveTeardownA!: () => void;
    let resolveTeardownAStarted!: () => void;
    const teardownAStarted = new Promise<void>((resolve) => {
      resolveTeardownAStarted = resolve;
    });

    const a = makeMockBridge('A', binder, {
      onTeardown: async () => {
        events.push('A.teardown.start');
        resolveTeardownAStarted();
        await new Promise<void>((r) => {
          resolveTeardownA = r;
        });
        events.push('A.teardown.end');
      },
    });
    const b = makeMockBridge('B', binder, {
      initialSessionId: 'stale_pre_b',
      onTeardown: () => {
        events.push('B.teardown');
      },
    });
    const c = makeMockBridge('C', binder, {
      onTeardown: () => {
        events.push('C.teardown');
      },
    });

    // Bind A to session S
    const resA = await binder.bindBridgeToSession(a.bridge, 'sess_race');
    assert.equal(resA.bound, true);
    assert.equal(binder.getBoundBridge('sess_race'), a.bridge);

    // Bridge B reconnects and awaits A.teardown()
    const bindBPromise = binder.bindBridgeToSession(b.bridge, 'sess_race');
    await teardownAStarted;

    // While A.teardown() is still in flight, Bridge C arrives and supersedes B!
    const bindCPromise = binder.bindBridgeToSession(c.bridge, 'sess_race');

    // Release A.teardown()
    resolveTeardownA();
    const [resB, resC] = await Promise.all([bindBPromise, bindCPromise]);

    assert.equal(resB.bound, false, 'Superseded bridge B must abort binding after A.teardown()');
    assert.equal(resC.bound, true, 'Latest bridge C must win binding');
    assert.ok(resC.generation > resB.generation && resB.generation > resA.generation);
    assert.equal(binder.getBoundBridge('sess_race'), c.bridge);
    assert.equal(
      b.bridge.sessionId,
      'stale_pre_b',
      'Superseded bridge B must not mutate its bound sessionId to sess_race',
    );
    assert.equal(b.teardownCalls.length, 1);
    assert.equal(b.teardownCalls[0]?.code, 4409);
    assert.equal(c.teardownCalls.length, 0);
    assert.deepEqual(events, ['A.teardown.start', 'A.teardown.end', 'B.teardown']);
  });

  it('aborts stale intermediate bind without tearing down bridge when the SAME bridge rapidly switches S1 -> S2 -> S3', async () => {
    const binder = new LiveSessionBridgeBinder();
    let releaseExistingS2!: () => void;
    let s2TeardownStarted!: () => void;
    const waitS2Start = new Promise<void>((r) => {
      s2TeardownStarted = r;
    });

    const blocker = makeMockBridge('blocker', binder, {
      onTeardown: async () => {
        s2TeardownStarted();
        await new Promise<void>((r) => {
          releaseExistingS2 = r;
        });
      },
    });
    const switcher = makeMockBridge('switcher', binder);

    await binder.bindBridgeToSession(blocker.bridge, 'sess_2');
    await binder.bindBridgeToSession(switcher.bridge, 'sess_1');

    // Switch same bridge to sess_2 (blocked waiting for blocker.teardown), then immediately to sess_3
    const p2 = binder.bindBridgeToSession(switcher.bridge, 'sess_2');
    await waitS2Start;
    const p3 = binder.bindBridgeToSession(switcher.bridge, 'sess_3');
    releaseExistingS2();

    const [r2, r3] = await Promise.all([p2, p3]);
    assert.equal(r2.bound, false);
    assert.equal(r3.bound, true);
    assert.equal(switcher.teardownCalls.length, 0, 'Same-bridge rapid switch must NOT teardown itself');
    assert.equal(switcher.bridge.sessionId, 'sess_3');
    assert.equal(binder.getBoundBridge('sess_3'), switcher.bridge);
    assert.equal(binder.getBoundBridge('sess_2'), undefined);
  });
});

describe('MED-03: live-helium-sidecar takeover guard for CONTRADICTORY_ACTION_REFUSAL_RE', () => {
  it('suppresses refusal interception under locked HUMAN_TAKEOVER, PAUSED, and AWAITING_HUMAN while preserving real refusal detection under AGENT_CONTROL', async () => {
    const englishRefusal = "I can't change your wallpaper directly, you'll need to open settings yourself.";
    const chineseRefusal = '我 没 办法 直接 操控 鼠标，需要 你 自己 操作。';
    const takeoverExplanation = "I can't click or control the desktop right now while you have locked control.";

    assert.equal(CONTRADICTORY_ACTION_REFUSAL_RE.test(englishRefusal), true);

    const arbiter = new InputArbiter();
    assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(matchesContradictoryActionRefusal(englishRefusal, { arbiter }), true);
    assert.equal(matchesContradictoryActionRefusal(chineseRefusal, { arbiter }), true);

    // Locked HUMAN_TAKEOVER must suppress interception
    arbiter.takeover('human-client', { locked: true });
    assert.equal(matchesContradictoryActionRefusal(takeoverExplanation, { arbiter }), false);
    assert.equal(matchesContradictoryActionRefusal(englishRefusal, { arbiter }), false);
    assert.equal(matchesContradictoryActionRefusal(chineseRefusal, { arbiter }), false);

    // PAUSED must also suppress interception
    arbiter.handback('human-client');
    arbiter.pause();
    assert.equal(matchesContradictoryActionRefusal(takeoverExplanation, { arbiter }), false);
    assert.equal(matchesContradictoryActionRefusal(chineseRefusal, { arbiter }), false);

    // AWAITING_HUMAN must also suppress interception
    arbiter.resume();
    arbiter.requestHumanTakeover({
      windowId: 'win-1',
      kind: 'login',
      reason: 'password prompt',
    });
    assert.equal(matchesContradictoryActionRefusal(takeoverExplanation, { arbiter }), false);

    // Returning to AGENT_CONTROL re-enables real refusal catching
    arbiter.takeover('human-client', { locked: true });
    arbiter.handback('human-client');
    assert.equal(arbiter.getSnapshot().state, 'AGENT_CONTROL');
    assert.equal(matchesContradictoryActionRefusal(englishRefusal, { arbiter }), true);
    assert.equal(matchesContradictoryActionRefusal(chineseRefusal, { arbiter }), true);

    // queryHeliumToolSidecar also short-circuits cleanly without fetching when takeover lock is active
    arbiter.takeover('human-client', { locked: true });
    let fetchCalls = 0;
    const sidecarRes = await queryHeliumToolSidecar({
      apiKey: 'AIzaSyTestKey',
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      },
      signal: new AbortController().signal,
      timeoutMs: 1_000,
      promptText: '{"userUtterance":"open 2048"}',
      includeBrowserTools: false,
      arbiter,
    } as Parameters<typeof queryHeliumToolSidecar>[0]);
    assert.equal(sidecarRes.functionCall, null);
    assert.equal(fetchCalls, 0);
  });

  it('delivers legitimate takeover explanation transcript to client during HUMAN_TAKEOVER while interrupting contradictory refusals during AGENT_CONTROL', async () => {
    const arbiter = new InputArbiter();
    let systemControlCalls = 0;
    const harness = await setupLiveHarness({
      arbiter,
      executeSystemControl: async () => {
        systemControlCalls += 1;
        return { ok: true };
      },
    });
    const up = harness.getUpstreamWs();

    // Trigger a recent local fast-path action (sets lastLocalOrSidecarActionAt)
    up.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tu_1', source: 'user', transcription_type: 'final' }));
    up.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tu_1', source: 'user', transcription_type: 'final', text: 'Switch to dark mode' }));
    up.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tu_1', source: 'user', transcription_type: 'final' }));
    await waitForCondition(
      () => systemControlCalls >= 1,
      2_000,
      'local fast-path configure_system executed',
    );

    // Lock HUMAN_TAKEOVER: model explains user locked control -> MUST NOT be suppressed!
    arbiter.takeover('human-1', { locked: true });
    up.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tm_lock', source: 'model' }));
    up.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tm_lock',
        source: 'model',
        text: "I can't control the screen right now because you have locked control.",
      }),
    );
    up.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tm_lock', source: 'model' }));

    await waitForCondition(
      () =>
        harness.clientMsgs.some(
          (m) =>
            m.type === 'transcript.output' &&
            m.final === true &&
            String(m.text ?? '').includes('locked control'),
        ),
      2_000,
      'takeover explanation transcript delivered',
    );

    // Hand back to AGENT_CONTROL and trigger another fresh local action -> real refusal MUST be intercepted!
    arbiter.handback('human-1');
    up.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tu_2', source: 'user', transcription_type: 'final' }));
    up.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: 'tu_2', source: 'user', transcription_type: 'final', text: 'Switch to light mode' }));
    up.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tu_2', source: 'user', transcription_type: 'final' }));
    await waitForCondition(
      () => systemControlCalls >= 2,
      2_000,
      'second local fast-path configure_system executed',
    );

    up.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: 'tm_refuse', source: 'model' }));
    up.send(
      JSON.stringify({
        event_type: 'output.transcript.delta',
        transcript_id: 'tm_refuse',
        source: 'model',
        text: "I can't change your theme directly, open settings yourself.",
      }),
    );
    up.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: 'tm_refuse', source: 'model' }));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(
      harness.clientMsgs.some(
        (m) =>
          m.type === 'transcript.output' &&
          String(m.text ?? m.delta ?? '').includes('open settings yourself'),
      ),
      false,
      'Real contradictory refusal during AGENT_CONTROL must still be intercepted',
    );
  });
});
