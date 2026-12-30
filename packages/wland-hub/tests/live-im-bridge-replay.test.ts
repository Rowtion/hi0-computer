import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { LiveImBridge } from '../src/live/live-im-bridge.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-im-replay-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop()!;
    await Promise.resolve(fn()).catch(() => undefined);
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

function createFakeBridgeHarness(options?: {
  maxPendingInputs?: number;
  pendingQueueTtlMs?: number;
  initialNowMs?: number;
  bootstrapMode?: boolean;
}) {
  const mainSessionId = 'main_replay_1';
  let nowMs = options?.initialNowMs ?? 1_700_000_000_000;
  let bootstrapMode = options?.bootstrapMode ?? false;
  let cleanedUp = false;
  let hostListener: ((ev: Record<string, unknown>) => void) | null = null;

  const sentInputs: Array<{ text: string; mode: 'queue' | 'immediate' }> = [];
  const terminalTaskIds: string[] = [];
  let replyTriggers = 0;
  let sendBehavior: (text: string, mode: 'queue' | 'immediate') => boolean = () => true;

  const fakeHost = {
    getOrCreateMainSession: () => ({ id: mainSessionId, sessionKind: 'main' }),
    getSession: (sid: string) =>
      sid === mainSessionId
        ? { id: mainSessionId, sessionKind: 'main', title: 'Main' }
        : { id: sid, sessionKind: 'task', title: `Task ${sid}` },
    subscribeEvents: (fn: (ev: Record<string, unknown>) => void) => {
      hostListener = fn;
      return () => {
        hostListener = null;
      };
    },
    appendLiveMessage: () => undefined,
  };

  const fakeTransport = {
    connected: true,
    capabilities: { supportsMidSessionInput: true },
    sendMidSessionInput: (text: string, mode: 'queue' | 'immediate' = 'queue') => {
      const ok = sendBehavior(text, mode);
      if (ok) {
        sentInputs.push({ text, mode });
      }
      return ok;
    },
    notifySystemEvent: () => true,
    pushWorkerMilestone: () => undefined,
  };

  const bridge = new LiveImBridge({
    host: fakeHost as never,
    transport: fakeTransport,
    getActiveSessionId: () => mainSessionId,
    isBootstrapMode: () => bootstrapMode,
    isCleanedUp: () => cleanedUp,
    onAllowedModelReplyTrigger: () => {
      replyTriggers += 1;
    },
    onDelegatedTaskTerminal: (taskSessionId) => {
      terminalTaskIds.push(taskSessionId);
    },
    maxPendingInputs: options?.maxPendingInputs,
    pendingQueueTtlMs: options?.pendingQueueTtlMs,
    now: () => nowMs,
  });
  bridge.start();

  return {
    mainSessionId,
    bridge,
    sentInputs,
    terminalTaskIds,
    getReplyTriggers: () => replyTriggers,
    emit: (ev: Record<string, unknown>) => {
      assert.ok(hostListener, 'host listener must be subscribed');
      hostListener(ev);
    },
    setSendBehavior: (fn: (text: string, mode: 'queue' | 'immediate') => boolean) => {
      sendBehavior = fn;
    },
    setBootstrapMode: (value: boolean) => {
      bootstrapMode = value;
    },
    setCleanedUp: (value: boolean) => {
      cleanedUp = value;
    },
    advanceTime: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('LiveImBridge replay queue & reconnect flush', () => {
  it('queues all four event types when sendMidSessionInput returns false and flushes them in priority + arrival order', () => {
    const h = createFakeBridgeHarness();
    h.setSendBehavior(() => false);
    h.bridge.registerDelegatedTask('task_done');
    h.bridge.registerDelegatedTask('task_ask');
    h.bridge.registerDelegatedTask('task_fail');

    // 1. session.updated (main IM user turn -> queue)
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: {
        id: 'im_msg_1',
        role: 'user',
        channel: 'text',
        text: 'Please check the build logs while reconnecting.',
      },
      timestamp: 1001,
    });

    // 2. turn.completed (delegated task -> queue, immediate terminal cleanup)
    h.emit({
      type: 'turn.completed',
      sessionId: 'task_done',
      message: {
        id: 'done_msg_1',
        role: 'assistant',
        text: 'Finished compiling the quarterly summary.',
      },
      timestamp: 1002,
    });
    assert.equal(h.bridge.hasDelegatedTask('task_done'), false);
    assert.deepEqual(h.terminalTaskIds, ['task_done']);

    // 3. question.asked (delegated task -> immediate)
    h.emit({
      type: 'question.asked',
      sessionId: 'task_ask',
      question: {
        requestId: 'req_approve_1',
        sessionId: 'task_ask',
        questions: [{ question: 'Approve production migration?' }],
        createdAt: 1003,
      },
      timestamp: 1003,
    });
    assert.equal(h.bridge.hasDelegatedTask('task_ask'), true);

    // 4. turn.failed (delegated task -> queue, immediate terminal cleanup)
    h.emit({
      type: 'turn.failed',
      sessionId: 'task_fail',
      error: 'Container exited with code 137',
      timestamp: 1004,
    });
    assert.equal(h.bridge.hasDelegatedTask('task_fail'), false);
    assert.deepEqual(h.terminalTaskIds, ['task_done', 'task_fail']);

    // Nothing delivered while disconnected
    assert.equal(h.sentInputs.length, 0);

    // Reconnect succeeds -> flush delivers immediate first, then queue items in arrival order
    const triggersBeforeFlush = h.getReplyTriggers();
    h.setSendBehavior(() => true);
    const flushed = h.bridge.flushPendingInputs();
    assert.equal(flushed, 4);
    assert.equal(h.sentInputs.length, 4);

    assert.equal(h.sentInputs[0]?.mode, 'immediate');
    assert.match(h.sentInputs[0]?.text ?? '', /Approve production migration\?/);

    assert.equal(h.sentInputs[1]?.mode, 'queue');
    assert.match(h.sentInputs[1]?.text ?? '', /\[IM user\] Please check the build logs/);

    assert.equal(h.sentInputs[2]?.mode, 'queue');
    assert.match(h.sentInputs[2]?.text ?? '', /Background task completed.*quarterly summary/);

    assert.equal(h.sentInputs[3]?.mode, 'queue');
    assert.match(h.sentInputs[3]?.text ?? '', /Background task failed.*code 137/);

    // Replayed worker milestones refresh the allowed model reply trigger
    assert.equal(h.getReplyTriggers(), triggersBeforeFlush + 3);

    // Subsequent flush is a no-op
    assert.equal(h.bridge.flushPendingInputs(), 0);
    h.bridge.stop();
  });

  it('stops mid-drain on a second false return and preserves remaining items in order for the next flush', () => {
    const h = createFakeBridgeHarness();
    h.setSendBehavior(() => false);
    h.bridge.registerDelegatedTask('task_q1');
    h.bridge.registerDelegatedTask('task_q2');

    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_a', role: 'user', channel: 'text', text: 'First IM message' },
      timestamp: 2001,
    });
    h.emit({
      type: 'question.asked',
      sessionId: 'task_q1',
      question: {
        requestId: 'req_1',
        sessionId: 'task_q1',
        questions: [{ question: 'Urgent prompt 1?' }],
        createdAt: 2002,
      },
      timestamp: 2002,
    });
    h.emit({
      type: 'question.asked',
      sessionId: 'task_q2',
      question: {
        requestId: 'req_2',
        sessionId: 'task_q2',
        questions: [{ question: 'Urgent prompt 2?' }],
        createdAt: 2003,
      },
      timestamp: 2003,
    });
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_b', role: 'user', channel: 'text', text: 'Second IM message' },
      timestamp: 2004,
    });

    // First reconnect only accepts 2 sends before dropping again
    let remainingAccepts = 2;
    h.setSendBehavior(() => {
      if (remainingAccepts > 0) {
        remainingAccepts -= 1;
        return true;
      }
      return false;
    });
    assert.equal(h.bridge.flushPendingInputs(), 2);
    assert.equal(h.sentInputs.length, 2);
    assert.match(h.sentInputs[0]?.text ?? '', /Urgent prompt 1\?/);
    assert.match(h.sentInputs[1]?.text ?? '', /Urgent prompt 2\?/);

    // Second reconnect accepts the rest in exact arrival order
    h.setSendBehavior(() => true);
    assert.equal(h.bridge.flushPendingInputs(), 2);
    assert.equal(h.sentInputs.length, 4);
    assert.match(h.sentInputs[2]?.text ?? '', /First IM message/);
    assert.match(h.sentInputs[3]?.text ?? '', /Second IM message/);
    h.bridge.stop();
  });

  it('protects immediate approval prompts from eviction when queue capacity is exceeded', () => {
    const h = createFakeBridgeHarness({ maxPendingInputs: 3 });
    h.setSendBehavior(() => false);
    h.bridge.registerDelegatedTask('task_urgent');

    // Enqueue 1 immediate prompt + 4 non-urgent queue items (cap = 3)
    h.emit({
      type: 'question.asked',
      sessionId: 'task_urgent',
      question: {
        requestId: 'req_keep',
        sessionId: 'task_urgent',
        questions: [{ question: 'Keep this urgent approval?' }],
        createdAt: 3000,
      },
      timestamp: 3000,
    });
    for (let i = 1; i <= 4; i += 1) {
      h.emit({
        type: 'session.updated',
        sessionId: h.mainSessionId,
        session: { id: h.mainSessionId, sessionKind: 'main' },
        appendedMessage: { id: `im_cap_${i}`, role: 'user', channel: 'text', text: `Notice ${i}` },
        timestamp: 3000 + i,
      });
    }

    h.setSendBehavior(() => true);
    assert.equal(h.bridge.flushPendingInputs(), 3);
    assert.equal(h.sentInputs[0]?.mode, 'immediate');
    assert.match(h.sentInputs[0]?.text ?? '', /Keep this urgent approval\?/);
    assert.match(h.sentInputs[1]?.text ?? '', /Notice 3/);
    assert.match(h.sentInputs[2]?.text ?? '', /Notice 4/);

    // Also verify when capacity is full of immediate prompts, incoming queue notices are dropped
    h.setSendBehavior(() => false);
    for (let i = 1; i <= 3; i += 1) {
      h.emit({
        type: 'question.asked',
        sessionId: 'task_urgent',
        question: {
          requestId: `req_full_${i}`,
          sessionId: 'task_urgent',
          questions: [{ question: `Approval ${i}?` }],
          createdAt: 4000 + i,
        },
        timestamp: 4000 + i,
      });
    }
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_drop', role: 'user', channel: 'text', text: 'Should drop' },
      timestamp: 4010,
    });

    h.setSendBehavior(() => true);
    assert.equal(h.bridge.flushPendingInputs(), 3);
    assert.deepEqual(
      h.sentInputs.slice(3).map((item) => item.mode),
      ['immediate', 'immediate', 'immediate'],
    );
    assert.equal(
      h.sentInputs.some((item) => item.text.includes('Should drop')),
      false,
    );
    h.bridge.stop();
  });

  it('expires stale queue notices after TTL while keeping immediate approval prompts alive', () => {
    const h = createFakeBridgeHarness({ pendingQueueTtlMs: 60_000 });
    h.setSendBehavior(() => false);
    h.bridge.registerDelegatedTask('task_ttl');

    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_stale', role: 'user', channel: 'text', text: 'Old IM update' },
      timestamp: 5000,
    });
    h.emit({
      type: 'question.asked',
      sessionId: 'task_ttl',
      question: {
        requestId: 'req_ttl_keep',
        sessionId: 'task_ttl',
        questions: [{ question: 'Still waiting for approval?' }],
        createdAt: 5001,
      },
      timestamp: 5001,
    });

    // Advance past TTL, then enqueue a fresh notice
    h.advanceTime(65_000);
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_fresh', role: 'user', channel: 'text', text: 'Fresh IM update' },
      timestamp: 70_000,
    });

    h.setSendBehavior(() => true);
    assert.equal(h.bridge.flushPendingInputs(), 2);
    assert.match(h.sentInputs[0]?.text ?? '', /Still waiting for approval\?/);
    assert.match(h.sentInputs[1]?.text ?? '', /Fresh IM update/);
    assert.equal(
      h.sentInputs.some((item) => item.text.includes('Old IM update')),
      false,
    );
    h.bridge.stop();
  });

  it('defers IM message ID recording until delivery succeeds and deduplicates both queued and delivered IDs', () => {
    const h = createFakeBridgeHarness();
    h.setSendBehavior(() => false);

    // Emit session.updated followed by turn.completed with the SAME message ID while disconnected
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: {
        id: 'im_dup_1',
        role: 'assistant',
        channel: 'text',
        text: 'Drafted the release notes.',
      },
      timestamp: 6001,
    });
    h.emit({
      type: 'turn.completed',
      sessionId: h.mainSessionId,
      message: {
        id: 'im_dup_1',
        role: 'assistant',
        channel: 'text',
        text: 'Drafted the release notes.',
      },
      timestamp: 6002,
    });

    // Also emit duplicate question.asked with the same requestId while disconnected
    h.bridge.registerDelegatedTask('task_dup_q');
    for (let i = 0; i < 2; i += 1) {
      h.emit({
        type: 'question.asked',
        sessionId: 'task_dup_q',
        question: {
          requestId: 'req_dup_1',
          sessionId: 'task_dup_q',
          questions: [{ question: 'Delete staging branch?' }],
          createdAt: 6003,
        },
        timestamp: 6003 + i,
      });
    }

    // Reconnect and flush: each notice delivers exactly once
    h.setSendBehavior(() => true);
    assert.equal(h.bridge.flushPendingInputs(), 2);
    assert.equal(h.sentInputs.length, 2);
    assert.match(h.sentInputs[0]?.text ?? '', /Delete staging branch\?/);
    assert.match(h.sentInputs[1]?.text ?? '', /\[IM assistant\] Drafted the release notes\./);

    // Re-emitting the same IM message ID after successful delivery must NOT mirror again
    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: {
        id: 'im_dup_1',
        role: 'assistant',
        channel: 'text',
        text: 'Drafted the release notes.',
      },
      timestamp: 6010,
    });
    assert.equal(h.sentInputs.length, 2);
    h.bridge.stop();
  });

  it('clears pending notices on stop() and skips flushing in bootstrap mode or after cleanup', () => {
    const h = createFakeBridgeHarness();
    h.setSendBehavior(() => false);

    h.emit({
      type: 'session.updated',
      sessionId: h.mainSessionId,
      session: { id: h.mainSessionId, sessionKind: 'main' },
      appendedMessage: { id: 'im_stop_1', role: 'user', channel: 'text', text: 'Queued before stop' },
      timestamp: 7001,
    });

    // Bootstrap mode blocks flush without losing queued items
    h.setSendBehavior(() => true);
    h.setBootstrapMode(true);
    assert.equal(h.bridge.flushPendingInputs(), 0);
    assert.equal(h.sentInputs.length, 0);

    // Leaving bootstrap mode and calling stop() clears the queue and prevents post-teardown sends
    h.setBootstrapMode(false);
    h.bridge.stop();
    assert.equal(h.bridge.flushPendingInputs(), 0);
    assert.equal(h.sentInputs.length, 0);
  });

  it('flushes queued LiveImBridge notices automatically when live-session-controller receives audio.ready after reconnect', async () => {
    const baseDir = makeTempDir('ctrl-base');
    const workspaceDir = makeTempDir('ctrl-work');

    let connectionCount = 0;
    let firstUpstreamSocket: WebSocket | null = null;
    let releaseSecondInteractionCreated: (() => void) | null = null;
    let secondUpstreamReadyPromise: Promise<void> | null = null;
    const secondUpstreamInputs: Array<{ text: string; mode: string }> = [];

    const upstreamHttp = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamHttp });
    upstreamWss.on('connection', (sock) => {
      connectionCount += 1;
      const connIdx = connectionCount;
      if (connIdx === 1) {
        firstUpstreamSocket = sock;
      }
      sock.on('message', (raw) => {
        const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (parsed.event_type === 'interaction.create') {
          const sendCreated = () => {
            if (sock.readyState === WebSocket.OPEN) {
              sock.send(
                JSON.stringify({
                  interaction_id: `v1_replay_conn_${connIdx}`,
                  event_type: 'interaction.created',
                }),
              );
            }
          };
          if (connIdx === 1) {
            sendCreated();
          } else {
            // Hold the second connection's interaction.created until we emit an IM message while disconnected
            secondUpstreamReadyPromise = new Promise<void>((resolve) => {
              releaseSecondInteractionCreated = () => {
                sendCreated();
                resolve();
              };
            });
          }
          return;
        }
        if (connIdx >= 2 && parsed.event_type === 'input') {
          const parts = Array.isArray(parsed.content)
            ? (parsed.content as Array<{ text?: string }>)
            : [];
          const text = parts.map((p) => p.text ?? '').join(' ');
          secondUpstreamInputs.push({ text, mode: String(parsed.mode ?? '') });
        }
      });
    });
    await new Promise<void>((r) => upstreamHttp.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstreamHttp.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((r) => upstreamWss.close(() => r()));
      await new Promise<void>((r) => upstreamHttp.close(() => r()));
    });

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyReplayQueueControllerTest00001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    const mainSession = hub.managedAgentHost.getOrCreateMainSession();

    const testHttp = createServer();
    await new Promise<void>((r) => testHttp.listen(0, '127.0.0.1', r));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      heliumSidecarEnabled: false,
      hostBrowser: null,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((r) => testHttp.close(() => r()));
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${livePort}/api/managed/live?model=gemini-live-1&sessionId=${encodeURIComponent(mainSession.id)}`,
      { headers: { Origin: `http://127.0.0.1:${livePort}` } },
    );
    closers.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw, bin) => {
      if (!bin) clientMsgs.push(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
    });

    await waitForCondition(
      () => clientMsgs.filter((m) => m.type === 'live.ready').length >= 1 && Boolean(firstUpstreamSocket),
      3_000,
      'initial live.ready',
    );

    // Drop the upstream WebSocket to simulate a mid-session reconnect
    firstUpstreamSocket!.close(1011, 'simulated reconnect');

    // Wait until the transport opens the second upstream connection (still awaiting interaction.created)
    await waitForCondition(
      () => Boolean(releaseSecondInteractionCreated),
      4_000,
      'second upstream connection awaiting interaction.created',
    );

    // Emit a non-voice IM message on `main` while transport is reconnecting (sendMidSessionInput returns false)
    assert.ok(
      hub.managedAgentHost.appendLiveMessage,
      'expected managedAgentHost.appendLiveMessage to be available',
    );
    hub.managedAgentHost.appendLiveMessage(mainSession.id, {
      role: 'user',
      channel: 'text',
      text: 'Replay this message right after audio.ready',
    });

    // Release interaction.created -> transport emits audio.ready -> controller flushes LiveImBridge
    const release = releaseSecondInteractionCreated as (() => void) | null;
    assert.ok(release, 'expected release callback for second upstream connection');
    release();
    await secondUpstreamReadyPromise;

    await waitForCondition(
      () =>
        clientMsgs.filter((m) => m.type === 'live.ready').length >= 2 &&
        secondUpstreamInputs.some((i) =>
          i.text.includes('Replay this message right after audio.ready'),
        ),
      3_000,
      'queued IM notice replayed after second audio.ready',
    );

    const replayed = secondUpstreamInputs.find((i) =>
      i.text.includes('Replay this message right after audio.ready'),
    );
    assert.ok(replayed, 'expected queued IM notice to be replayed after reconnect');
    assert.equal(replayed.mode, 'queue');
    assert.match(replayed.text, /^\[IM user\] Replay this message right after audio\.ready$/);
  });
});
