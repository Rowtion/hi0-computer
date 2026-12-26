import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, type WebSocketServer } from 'ws';
import {
  broadcastWebSocketSafely,
  sendWebSocketSafely,
  type GuardedWebSocketLike,
  type StructuredEmitterErrorLog,
} from '../src/emitter-lifecycle.js';
import { createHubServer, type VmController } from '../src/server.js';
import type { VmStatus } from '../src/vm-driver.js';

function captureConsoleErrors(): {
  lines: string[];
  parsed: () => StructuredEmitterErrorLog[];
  restore: () => void;
} {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return {
    lines,
    parsed: () =>
      lines
        .filter((line) => line.startsWith('[hi0-hub][emitter-error] '))
        .map(
          (line) =>
            JSON.parse(line.slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog,
        ),
    restore: () => {
      console.error = origError;
    },
  };
}

class FakeHubWebSocket extends EventEmitter implements GuardedWebSocketLike {
  readyState: number;
  sent: string[] = [];
  terminateCount = 0;
  closeCount = 0;
  private readonly sendImpl: (data: string, cb?: (err?: Error) => void) => void;
  private readonly throwOnTerminate: boolean;

  constructor(options?: {
    readyState?: number;
    sendImpl?: (data: string, cb?: (err?: Error) => void) => void;
    throwOnTerminate?: boolean;
  }) {
    super();
    this.readyState = options?.readyState ?? WebSocket.OPEN;
    this.throwOnTerminate = options?.throwOnTerminate ?? false;
    this.sendImpl =
      options?.sendImpl ??
      ((data, cb) => {
        this.sent.push(data);
        cb?.();
      });
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sendImpl(data, cb);
  }

  terminate(): void {
    this.terminateCount += 1;
    this.readyState = WebSocket.CLOSED;
    if (this.throwOnTerminate) {
      throw new Error('terminate failed');
    }
  }

  close(): void {
    this.closeCount += 1;
    this.readyState = WebSocket.CLOSED;
  }
}

function connectWs(
  url: string,
  headers?: Record<string, string>,
): Promise<{
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  nextJson: (
    predicate?: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const allMessages: Array<Record<string, unknown>> = [];
    const queue: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }> = [];

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        allMessages.push(parsed);
        const idx = waiters.findIndex((w) => !w.predicate || w.predicate(parsed));
        if (idx >= 0) {
          const [waiter] = waiters.splice(idx, 1);
          waiter!.resolve(parsed);
        } else {
          queue.push(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    });

    ws.once('open', () => {
      resolve({
        ws,
        messages: allMessages,
        nextJson: (predicate, timeoutMs = 4_000) => {
          const queuedIdx = queue.findIndex((m) => !predicate || predicate(m));
          if (queuedIdx >= 0) {
            return Promise.resolve(queue.splice(queuedIdx, 1)[0]!);
          }
          return new Promise<Record<string, unknown>>((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error('Timed out waiting for WebSocket JSON message'));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (msg) => {
                clearTimeout(timer);
                res(msg);
              },
            });
          });
        },
        close: () => {
          try {
            ws.close();
          } catch {
            // Ignore
          }
        },
      });
    });

    ws.once('error', reject);
  });
}

function makeVmStatus(overrides: Partial<VmStatus> = {}): VmStatus {
  return {
    runtime: 'docker',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64',
    vmRunning: false,
    waylandReady: false,
    lifecycleState: 'stopped',
    firewallActive: false,
    blockedCidrs: [],
    workspaceDir: '/tmp/workspace',
    apps: [],
    ...overrides,
  };
}

test('broadcastWebSocketSafely isolates sync throw and async callback errors while delivering to healthy clients', async () => {
  const logs: string[] = [];
  const logger = (line: string) => logs.push(line);

  let asyncCb: ((err?: Error) => void) | undefined;
  const syncThrowing = new FakeHubWebSocket({
    sendImpl: () => {
      throw new Error('sync send failure');
    },
    throwOnTerminate: true,
  });
  const asyncFailing = new FakeHubWebSocket({
    sendImpl: (_data, cb) => {
      asyncCb = cb;
    },
  });
  const closingSocket = new FakeHubWebSocket({ readyState: WebSocket.CLOSING });
  const healthy = new FakeHubWebSocket();

  const clients = new Set<FakeHubWebSocket>([syncThrowing, asyncFailing, closingSocket, healthy]);

  const sentCount = broadcastWebSocketSafely(
    clients,
    '{"type":"ping"}',
    { subsystem: 'hub-server', operation: 'ws.test.broadcast' },
    { logger },
  );

  assert.equal(sentCount, 2); // asyncFailing initiated + healthy initiated
  assert.deepEqual(healthy.sent, ['{"type":"ping"}']);
  assert.equal(clients.has(syncThrowing), false);
  assert.equal(clients.has(closingSocket), false);
  assert.equal(clients.has(healthy), true);
  assert.equal(syncThrowing.terminateCount, 1);

  assert.ok(asyncCb, 'expected async callback to be registered');
  asyncCb(new Error('EPIPE async failure'));

  assert.equal(clients.has(asyncFailing), false);
  assert.equal(asyncFailing.terminateCount, 1);
  assert.equal(clients.has(healthy), true);

  const parsedLogs = logs.map(
    (line) => JSON.parse(line.slice('[hi0-hub][emitter-error] '.length)) as StructuredEmitterErrorLog,
  );
  assert.equal(parsedLogs.length, 2);
  assert.equal(parsedLogs[0]!.operation, 'ws.test.broadcast');
  assert.match(parsedLogs[0]!.message, /sync send failure/);
  assert.match(parsedLogs[0]!.detail ?? '', /phase=sync/);
  assert.match(parsedLogs[1]!.message, /EPIPE async failure/);
  assert.match(parsedLogs[1]!.detail ?? '', /phase=async/);
});

test('sendWebSocketSafely falls back to close() when terminate is absent and logs non-OPEN sockets when requested', () => {
  const logs: string[] = [];
  const logger = (line: string) => logs.push(line);

  let closeCalled = 0;
  const closeOnlySocket: GuardedWebSocketLike = {
    readyState: WebSocket.OPEN,
    send: () => {
      throw new Error('close-only send boom');
    },
    close: () => {
      closeCalled += 1;
    },
  };
  const clients = new Set<GuardedWebSocketLike>([closeOnlySocket]);

  const ok = sendWebSocketSafely(
    closeOnlySocket,
    '{"type":"test"}',
    { subsystem: 'hub-server', operation: 'ws.test.close-fallback' },
    { clients, logger },
  );
  assert.equal(ok, false);
  assert.equal(closeCalled, 1);
  assert.equal(clients.has(closeOnlySocket), false);

  const closedSocket = new FakeHubWebSocket({ readyState: WebSocket.CLOSED });
  clients.add(closedSocket);
  const okClosed = sendWebSocketSafely(
    closedSocket,
    '{"type":"test"}',
    { subsystem: 'hub-server', operation: 'ws.test.not-open' },
    { clients, logger, logWhenNotOpen: true },
  );
  assert.equal(okClosed, false);
  assert.equal(clients.has(closedSocket), false);
  assert.equal(logs.length, 2);
  assert.match(logs[1]!, /WebSocket is not open/);
});

test('broadcastControlEvent delivers to subsequent open clients and nudges scheduler when first controlClient throws synchronously', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-control-'));
  const consoleCapture = captureConsoleErrors();
  let hubWs:
    | {
        controlWss: WebSocketServer;
        activityWss: WebSocketServer;
        controlClients: Set<WebSocket>;
        activityClients: Set<WebSocket>;
      }
    | undefined;

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    initialControlState: 'AGENT_CONTROL',
    onHubWebSocketsForTest: (ws) => {
      hubWs = ws;
    },
  });

  try {
    assert.ok(hubWs, 'expected onHubWebSocketsForTest to run');

    let nudgeCount = 0;
    const origNudge = hub.managedAgentHost.nudgeScheduler.bind(hub.managedAgentHost);
    hub.managedAgentHost.nudgeScheduler = () => {
      nudgeCount += 1;
      origNudge();
    };

    // Inject throwing client BEFORE connecting the healthy client so it is first in Set iteration order
    const badClient = new FakeHubWebSocket({
      sendImpl: () => {
        throw new Error('control client sync ECONNRESET');
      },
    });
    hubWs.controlClients.add(badClient as unknown as WebSocket);

    const healthyConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      const initial = await healthyConn.nextJson((m) => m.type === 'session.state');
      assert.equal(initial.type, 'session.state');

      const nextStatePromise = healthyConn.nextJson(
        (m) => m.type === 'session.state' && m.state === 'HUMAN_TAKEOVER',
      );

      // Trigger a session.state broadcast with privacy takeover inactive (locked: false)
      const res = await fetch(`${hub.url}/api/control/takeover`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ clientId: 'test-human', locked: false }),
      });
      assert.equal(res.status, 200);

      const stateMsg = await nextStatePromise;
      assert.equal(stateMsg.state, 'HUMAN_TAKEOVER');
      assert.equal(hubWs.controlClients.has(badClient as unknown as WebSocket), false);
      assert.equal(badClient.terminateCount, 1);
      assert.ok(nudgeCount >= 1, `expected managedAgentHost.nudgeScheduler() to run, got ${nudgeCount}`);

      const errorLogs = consoleCapture.parsed();
      assert.ok(
        errorLogs.some(
          (entry) =>
            entry.subsystem === 'hub-server' &&
            entry.operation === 'ws.control.broadcast' &&
            entry.message.includes('control client sync ECONNRESET'),
        ),
      );
    } finally {
      healthyConn.close();
    }
  } finally {
    consoleCapture.restore();
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('synchronous VM readiness listener isolates throwing controlClients without uncaught exceptions', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-readiness-'));
  const consoleCapture = captureConsoleErrors();
  let hubWs:
    | {
        controlWss: WebSocketServer;
        activityWss: WebSocketServer;
        controlClients: Set<WebSocket>;
        activityClients: Set<WebSocket>;
      }
    | undefined;
  let statusListener: ((status: VmStatus) => void) | null = null;
  let cachedStatus = makeVmStatus({ vmRunning: false, waylandReady: false, lifecycleState: 'stopped' });

  const fakeVm: VmController = {
    status: async () => cachedStatus,
    peekCachedStatus: () => cachedStatus,
    onStatusChange: (listener) => {
      statusListener = listener;
      return () => {
        statusListener = null;
      };
    },
    ensureRunning: async () => cachedStatus,
    launchApp: async () => ({ ok: true }),
    reset: async () => cachedStatus,
  };

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    vm: fakeVm,
    onHubWebSocketsForTest: (ws) => {
      hubWs = ws;
    },
  });

  try {
    assert.ok(hubWs);
    assert.ok(statusListener, 'expected server to subscribe to vm.onStatusChange');

    const badClient = new FakeHubWebSocket({
      sendImpl: () => {
        throw new Error('readiness sync send failure');
      },
    });
    hubWs.controlClients.add(badClient as unknown as WebSocket);

    const healthyConn = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      await healthyConn.nextJson((m) => m.type === 'session.state');
      const readinessPromise = healthyConn.nextJson(
        (m) =>
          m.type === 'runtime.readiness' &&
          typeof m.vm === 'object' &&
          m.vm !== null &&
          (m.vm as { waylandReady?: boolean }).waylandReady === true,
      );

      cachedStatus = makeVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
      assert.doesNotThrow(() => {
        statusListener!(cachedStatus);
      });

      const readinessMsg = await readinessPromise;
      assert.equal(readinessMsg.type, 'runtime.readiness');
      assert.equal(hubWs.controlClients.has(badClient as unknown as WebSocket), false);
      assert.equal(badClient.terminateCount, 1);
    } finally {
      healthyConn.close();
    }
  } finally {
    consoleCapture.restore();
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('broadcastActivityEvent isolates sync and async send failures and delivers to remaining open subscribers', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-activity-'));
  const consoleCapture = captureConsoleErrors();
  let hubWs:
    | {
        controlWss: WebSocketServer;
        activityWss: WebSocketServer;
        controlClients: Set<WebSocket>;
        activityClients: Set<WebSocket>;
      }
    | undefined;

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    onHubWebSocketsForTest: (ws) => {
      hubWs = ws;
    },
  });

  try {
    assert.ok(hubWs);

    const syncBad = new FakeHubWebSocket({
      sendImpl: () => {
        throw new Error('activity sync throw');
      },
    });
    const asyncBad = new FakeHubWebSocket({
      sendImpl: (_data, cb) => {
        queueMicrotask(() => cb?.(new Error('activity async EPIPE')));
      },
    });
    hubWs.activityClients.add(syncBad as unknown as WebSocket);
    hubWs.activityClients.add(asyncBad as unknown as WebSocket);

    const healthyActivity = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      await healthyActivity.nextJson((m) => m.type === 'activity.snapshot');

      const userRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ id: 'activity-agent', displayName: 'Activity Agent' }),
      });
      assert.equal(userRes.status, 200);

      const activityEventPromise = healthyActivity.nextJson(
        (m) => m.type === 'activity.start' || m.type === 'activity.done',
      );

      // Trigger an activity broadcast via a Hub MCP tool call
      const toolResult = await hub.runMcpTool(
        'workspace_files',
        { action: 'list' },
        { client: 'activity-agent', userId: 'activity-agent' },
      );
      assert.equal(toolResult.ok, true, `unexpected toolResult: ${JSON.stringify(toolResult)}`);

      const ev = await activityEventPromise;
      assert.ok(ev.type === 'activity.start' || ev.type === 'activity.done');

      // Allow queued microtask for asyncBad callback to execute
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(hubWs.activityClients.has(syncBad as unknown as WebSocket), false);
      assert.equal(hubWs.activityClients.has(asyncBad as unknown as WebSocket), false);
      assert.equal(syncBad.terminateCount, 1);
      assert.equal(asyncBad.terminateCount, 1);

      const errorLogs = consoleCapture.parsed();
      assert.ok(
        errorLogs.some(
          (entry) =>
            entry.operation === 'ws.activity.broadcast' &&
            entry.message.includes('activity sync throw'),
        ),
      );
      assert.ok(
        errorLogs.some(
          (entry) =>
            entry.operation === 'ws.activity.broadcast' &&
            entry.message.includes('activity async EPIPE'),
        ),
      );
    } finally {
      healthyActivity.close();
    }
  } finally {
    consoleCapture.restore();
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/ws/control handshake and message replies isolate non-OPEN and throwing sockets cleanly', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-handshake-'));
  const consoleCapture = captureConsoleErrors();
  let hubWs:
    | {
        controlWss: WebSocketServer;
        activityWss: WebSocketServer;
        controlClients: Set<WebSocket>;
        activityClients: Set<WebSocket>;
      }
    | undefined;
  const cachedStatus = makeVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });

  const fakeVm: VmController = {
    status: async () => cachedStatus,
    peekCachedStatus: () => cachedStatus,
    ensureRunning: async () => cachedStatus,
    launchApp: async () => ({ ok: true }),
    reset: async () => cachedStatus,
  };

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    vm: fakeVm,
    onHubWebSocketsForTest: (ws) => {
      hubWs = ws;
    },
  });

  try {
    assert.ok(hubWs);

    // 1. Socket not OPEN during handshake
    const closedOnConnect = new FakeHubWebSocket({ readyState: WebSocket.CLOSED });
    assert.doesNotThrow(() => {
      hubWs!.controlWss.emit('connection', closedOnConnect as unknown as WebSocket, {} as never);
    });
    assert.equal(hubWs.controlClients.has(closedOnConnect as unknown as WebSocket), false);
    assert.equal(closedOnConnect.sent.length, 0);

    // 2. Socket throws on initialControlState send
    const throwsOnState = new FakeHubWebSocket({
      sendImpl: () => {
        throw new Error('handshake state send boom');
      },
    });
    assert.doesNotThrow(() => {
      hubWs!.controlWss.emit('connection', throwsOnState as unknown as WebSocket, {} as never);
    });
    assert.equal(hubWs.controlClients.has(throwsOnState as unknown as WebSocket), false);
    assert.equal(throwsOnState.terminateCount, 1);

    // 3. Socket succeeds on initialControlState, throws on initialReadiness
    let callIdx = 0;
    const throwsOnReadiness = new FakeHubWebSocket({
      sendImpl: (data, cb) => {
        callIdx += 1;
        if (callIdx === 2) {
          throw new Error('handshake readiness send boom');
        }
        throwsOnReadiness.sent.push(data);
        cb?.();
      },
    });
    assert.doesNotThrow(() => {
      hubWs!.controlWss.emit('connection', throwsOnReadiness as unknown as WebSocket, {} as never);
    });
    assert.equal(throwsOnReadiness.sent.length, 1);
    assert.equal(hubWs.controlClients.has(throwsOnReadiness as unknown as WebSocket), false);
    assert.equal(throwsOnReadiness.terminateCount, 1);

    // 4. Socket succeeds on handshake, then throws when replying to ping
    let replySendCount = 0;
    const throwsOnReply = new FakeHubWebSocket({
      sendImpl: (data, cb) => {
        replySendCount += 1;
        if (replySendCount >= 3) {
          throw new Error('control pong reply boom');
        }
        throwsOnReply.sent.push(data);
        cb?.();
      },
    });
    hubWs.controlWss.emit('connection', throwsOnReply as unknown as WebSocket, {} as never);
    assert.equal(hubWs.controlClients.has(throwsOnReply as unknown as WebSocket), true);

    throwsOnReply.emit('message', Buffer.from(JSON.stringify({ type: 'ping', ts: 42 }), 'utf8'));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(hubWs.controlClients.has(throwsOnReply as unknown as WebSocket), false);
    assert.equal(throwsOnReply.terminateCount, 1);

    const errorLogs = consoleCapture.parsed();
    assert.ok(
      errorLogs.some(
        (e) => e.operation === 'ws.control.handshake.state' && e.message.includes('not open'),
      ),
    );
    assert.ok(
      errorLogs.some(
        (e) =>
          e.operation === 'ws.control.handshake.state' &&
          e.message.includes('handshake state send boom'),
      ),
    );
    assert.ok(
      errorLogs.some(
        (e) =>
          e.operation === 'ws.control.handshake.readiness' &&
          e.message.includes('handshake readiness send boom'),
      ),
    );
    assert.ok(
      errorLogs.some(
        (e) =>
          e.operation === 'ws.control.reply.pong' && e.message.includes('control pong reply boom'),
      ),
    );
  } finally {
    consoleCapture.restore();
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scheduleTtl timer broadcasts safely when controlClients and activityClients contain throwing sockets', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-ttl-'));
  const externalFolder = mkdtempSync(join(tmpdir(), 'hi0-ws-guarded-ext-'));
  const consoleCapture = captureConsoleErrors();
  let hubWs:
    | {
        controlWss: WebSocketServer;
        activityWss: WebSocketServer;
        controlClients: Set<WebSocket>;
        activityClients: Set<WebSocket>;
      }
    | undefined;

  const uncaughtErrors: Error[] = [];
  const onUncaught = (err: Error) => {
    uncaughtErrors.push(err);
  };
  process.on('uncaughtException', onUncaught);

  const hub = await createHubServer({
    port: 0,
    workspaceDir: tmpDir,
    baseDataDir: tmpDir,
    initialControlState: 'AGENT_CONTROL',
    folderApprovalWaitMs: 50,
    folderApprovalTtlMs: 200,
    onHubWebSocketsForTest: (ws) => {
      hubWs = ws;
    },
  });

  try {
    assert.ok(hubWs);

    const healthyControl = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );
    const healthyActivity = await connectWs(
      `ws://127.0.0.1:${hub.port}/ws/activity?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      { Origin: hub.url },
    );

    try {
      await healthyControl.nextJson((m) => m.type === 'session.state');
      await healthyActivity.nextJson((m) => m.type === 'activity.snapshot');

      const userRes = await fetch(`${hub.url}/api/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hi0-Session-Token': hub.sessionToken,
        },
        body: JSON.stringify({ id: 'ttl-agent', displayName: 'TTL Agent' }),
      });
      assert.equal(userRes.status, 200);

      // Trigger a pending host-folder link request (waits 50ms, returns still_waiting, TTL expires at 200ms)
      const toolResult = await hub.runMcpTool(
        'workspace_files',
        {
          action: 'link_host_folder',
          path: externalFolder,
          reason: 'TTL broadcast resilience test',
        },
        { client: 'ttl-agent', userId: 'ttl-agent' },
      );
      assert.equal(toolResult.ok, true, `unexpected toolResult: ${JSON.stringify(toolResult)}`);

      // Now inject throwing sockets into BOTH controlClients and activityClients BEFORE the 200ms TTL fires
      const badControl = new FakeHubWebSocket({
        sendImpl: () => {
          throw new Error('ttl control socket throw');
        },
      });
      const badActivity = new FakeHubWebSocket({
        sendImpl: () => {
          throw new Error('ttl activity socket throw');
        },
      });
      hubWs.controlClients.add(badControl as unknown as WebSocket);
      hubWs.activityClients.add(badActivity as unknown as WebSocket);

      let nudgeCount = 0;
      const origNudge = hub.managedAgentHost.nudgeScheduler.bind(hub.managedAgentHost);
      hub.managedAgentHost.nudgeScheduler = () => {
        nudgeCount += 1;
        origNudge();
      };

      const resolvedPromise = healthyActivity.nextJson(
        (m) => m.type === 'space.folder_link.resolved' && m.decision === 'deny',
        3_000,
      );
      const restoredStatePromise = healthyControl.nextJson(
        (m) => m.type === 'session.state' && m.state === 'HUMAN_TAKEOVER',
        3_000,
      );

      const [resolvedMsg, restoredStateMsg] = await Promise.all([
        resolvedPromise,
        restoredStatePromise,
      ]);
      assert.equal(resolvedMsg.type, 'space.folder_link.resolved');
      assert.equal(restoredStateMsg.state, 'HUMAN_TAKEOVER');
      assert.equal(uncaughtErrors.length, 0);
      assert.equal(hubWs.controlClients.has(badControl as unknown as WebSocket), false);
      assert.equal(hubWs.activityClients.has(badActivity as unknown as WebSocket), false);
      assert.equal(badControl.terminateCount, 1);
      assert.equal(badActivity.terminateCount, 1);
      assert.ok(nudgeCount >= 1, 'expected nudgeScheduler to run after TTL takeover cleanup');
    } finally {
      healthyControl.close();
      healthyActivity.close();
    }
  } finally {
    process.off('uncaughtException', onUncaught);
    consoleCapture.restore();
    await hub.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(externalFolder, { recursive: true, force: true });
  }
});
