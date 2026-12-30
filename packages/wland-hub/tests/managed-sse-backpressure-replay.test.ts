import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ManagedSessionStore } from '@hi0/managed-agent';
import type { ManagedSessionEvent } from '@hi0/protocol';
import { createManagedAgentRouteController } from '../src/routes/managed-agent-routes.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';

interface MockSseConnection {
  req: IncomingMessage;
  res: ServerResponse;
  resEmitter: EventEmitter;
  chunks: string[];
  setWritableLength: (n: number) => void;
  setWriteResult: (ok: boolean) => void;
  emitDrain: () => void;
  disconnect: () => void;
  getEnded: () => boolean;
  getDestroyed: () => boolean;
}

function createMockSseConnection(): MockSseConnection {
  const reqEmitter = new EventEmitter();
  const resEmitter = new EventEmitter();
  const chunks: string[] = [];
  let writableLength = 0;
  let writeResult = true;
  let ended = false;
  let destroyed = false;

  const req = Object.assign(reqEmitter, {
    method: 'GET',
    aborted: false,
    headers: {},
  }) as unknown as IncomingMessage;

  const res = Object.assign(resEmitter, {
    writeHead() {
      return res;
    },
    flushHeaders() {},
    write(chunk: string) {
      chunks.push(String(chunk));
      return writeResult;
    },
    end() {
      ended = true;
      return res;
    },
    destroy() {
      destroyed = true;
      resEmitter.emit('close');
      return res;
    },
  }) as unknown as ServerResponse;

  Object.defineProperties(res, {
    writableLength: {
      get: () => writableLength,
      configurable: true,
    },
    writableEnded: {
      get: () => ended,
      configurable: true,
    },
    destroyed: {
      get: () => destroyed,
      configurable: true,
    },
  });

  return {
    req,
    res,
    resEmitter,
    chunks,
    setWritableLength(n: number) {
      writableLength = n;
    },
    setWriteResult(ok: boolean) {
      writeResult = ok;
    },
    emitDrain() {
      writableLength = 0;
      writeResult = true;
      resEmitter.emit('drain');
    },
    disconnect() {
      destroyed = true;
      resEmitter.emit('close');
    },
    getEnded: () => ended,
    getDestroyed: () => destroyed,
  };
}

function createMinimalHostFromStore(store: ManagedSessionStore): ManagedAgentHost {
  return {
    listEventsAfter: (afterSeq: number, sessionId?: string, limit?: number) =>
      store.listEventsAfter(afterSeq, sessionId, limit),
    listEventFramesAfter: (
      afterSeq: number,
      sessionId?: string,
      limit?: number,
      options?: { namedEvents?: boolean },
    ) => store.listEventFramesAfter(afterSeq, sessionId, limit, options),
    subscribeEvents: (listener: (event: ManagedSessionEvent) => void) => store.subscribe(listener),
  } as unknown as ManagedAgentHost;
}

function extractSseEventSeqs(chunks: string[]): number[] {
  const joined = chunks.join('');
  const frames = joined.split('\n\n').filter((f) => f.includes('data: '));
  return frames.map((frame) => {
    const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))!;
    const parsed = JSON.parse(dataLine.slice('data: '.length)) as ManagedSessionEvent;
    return parsed.seq;
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('Timed out waiting for condition');
}

test('GET /api/managed/events replays 500 missed events across multiple event-loop turns in monotonic order and transitions to live updates', async () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  const controller = createManagedAgentRouteController({
    host: createMinimalHostFromStore(store),
    readJsonBody: async () => ({}),
    sendJson: () => {},
    sseHeartbeatMs: 60_000,
    sseReplayPageSize: 50,
    sseReplayMaxEvents: 500,
  });

  try {
    const session = store.createSession({ title: '500 Event Replay' });
    const startSeq = store.listEventsAfter(0, session.id, 100).at(-1)?.seq ?? 0;

    for (let i = 1; i <= 500; i += 1) {
      store.appendEvent({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 'turn_500',
        delta: `tok-${i}`,
      });
    }

    const conn = createMockSseConnection();
    let interleavedTicks = 0;
    let counting = true;
    const tickProbe = () => {
      if (!counting) return;
      interleavedTicks += 1;
      setImmediate(tickProbe);
    };
    setImmediate(tickProbe);

    const url = new URL(
      `http://127.0.0.1/api/managed/events?afterSeq=${startSeq}&sessionId=${encodeURIComponent(session.id)}`,
    );
    const handled = await controller.handleRequest(conn.req, conn.res, url);
    assert.equal(handled, true);

    // Emit a live event while replay is in progress to verify buffering + dedup + monotonic transition
    const liveEvent = store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 'turn_500',
      delta: 'live-tail',
    });

    await waitFor(() => extractSseEventSeqs(conn.chunks).includes(liveEvent.seq));
    counting = false;

    const seqs = extractSseEventSeqs(conn.chunks);
    assert.equal(seqs.length, 501, 'Expected 500 replayed events + 1 live event');
    for (let i = 1; i < seqs.length; i += 1) {
      assert.ok(seqs[i]! > seqs[i - 1]!, `Expected strictly monotonic seq at index ${i}`);
    }
    assert.ok(
      interleavedTicks >= 3,
      `Expected replay to yield across multiple event-loop turns, observed ${interleavedTicks} ticks`,
    );

    conn.disconnect();
    assert.equal(controller.activeSseClientCount(), 0);
  } finally {
    controller.close();
    store.close();
  }
});

test('GET /api/managed/events pauses chunked replay on backpressure until drain fires', async () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  const controller = createManagedAgentRouteController({
    host: createMinimalHostFromStore(store),
    readJsonBody: async () => ({}),
    sendJson: () => {},
    sseHeartbeatMs: 60_000,
    sseReplayPageSize: 5,
    sseDrainTimeoutMs: 5_000,
  });

  try {
    const session = store.createSession({ title: 'Backpressure Pause' });
    const startSeq = store.listEventsAfter(0, session.id, 100).at(-1)?.seq ?? 0;
    for (let i = 0; i < 12; i += 1) {
      store.appendEvent({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 't_bp',
        delta: `p-${i}`,
      });
    }

    const conn = createMockSseConnection();
    // Trigger backpressure on the very first write (after prelude) by returning false after prelude
    let writes = 0;
    const origWrite = conn.res.write.bind(conn.res);
    conn.res.write = ((chunk: string) => {
      writes += 1;
      origWrite(chunk);
      return writes <= 2 ? true : false;
    }) as typeof conn.res.write;

    const url = new URL(
      `http://127.0.0.1/api/managed/events?afterSeq=${startSeq}&sessionId=${encodeURIComponent(session.id)}`,
    );
    await controller.handleRequest(conn.req, conn.res, url);

    await new Promise((r) => setTimeout(r, 40));
    const countWhilePaused = extractSseEventSeqs(conn.chunks).length;
    assert.ok(
      countWhilePaused >= 1 && countWhilePaused < 12,
      `Expected replay to pause under backpressure (got ${countWhilePaused}/12)`,
    );

    // Restore healthy writes and emit drain -> replay should finish all 12 events
    conn.res.write = ((chunk: string) => {
      origWrite(chunk);
      return true;
    }) as typeof conn.res.write;
    conn.emitDrain();

    await waitFor(() => extractSseEventSeqs(conn.chunks).length === 12);
    conn.disconnect();
  } finally {
    controller.close();
    store.close();
  }
});

test('GET /api/managed/events bounds bufferedDuringReplay and isolates stalled clients from healthy subscribers', async () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  const controller = createManagedAgentRouteController({
    host: createMinimalHostFromStore(store),
    readJsonBody: async () => ({}),
    sendJson: () => {},
    sseHeartbeatMs: 60_000,
    sseReplayPageSize: 2,
    sseMaxBufferedReplayEvents: 3,
    sseDrainTimeoutMs: 5_000,
  });

  try {
    const session = store.createSession({ title: 'Bounded Replay Buffer' });
    const startSeq = store.listEventsAfter(0, session.id, 100).at(-1)?.seq ?? 0;
    for (let i = 0; i < 6; i += 1) {
      store.appendEvent({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 't_buf',
        delta: `init-${i}`,
      });
    }

    const healthy = createMockSseConnection();
    await controller.handleRequest(
      healthy.req,
      healthy.res,
      new URL(`http://127.0.0.1/api/managed/events?sessionId=${encodeURIComponent(session.id)}`),
    );

    const slow = createMockSseConnection();
    slow.setWriteResult(false);
    await controller.handleRequest(
      slow.req,
      slow.res,
      new URL(
        `http://127.0.0.1/api/managed/events?afterSeq=${startSeq}&sessionId=${encodeURIComponent(session.id)}`,
      ),
    );
    assert.equal(controller.activeSseClientCount(), 2);

    // Emit 4 live events while slow client is still replaying (exceeds sseMaxBufferedReplayEvents=3)
    for (let i = 0; i < 4; i += 1) {
      store.appendEvent({
        type: 'text.delta',
        sessionId: session.id,
        turnId: 't_buf',
        delta: `live-${i}`,
      });
    }

    assert.equal(slow.getEnded(), true, 'Slow client exceeding bufferedDuringReplay cap must be closed');
    assert.equal(controller.activeSseClientCount(), 1, 'Only healthy client should remain subscribed');
    assert.equal(extractSseEventSeqs(healthy.chunks).length, 4, 'Healthy client must receive all live events');

    healthy.disconnect();
  } finally {
    controller.close();
    store.close();
  }
});

test('subscribeSharedEvents reuses cached subscriber snapshot with zero Set iteration copies on steady-state fanout and removes stalled sockets', async () => {
  const store = new ManagedSessionStore({ deltaCoalesceWindowMs: 0 });
  const controller = createManagedAgentRouteController({
    host: createMinimalHostFromStore(store),
    readJsonBody: async () => ({}),
    sendJson: () => {},
    sseHeartbeatMs: 60_000,
    sseMaxBufferedBytes: 128,
  });

  try {
    const session = store.createSession({ title: 'Zero Copy Fanout' });
    const c1 = createMockSseConnection();
    const c2 = createMockSseConnection();
    const url = new URL(`http://127.0.0.1/api/managed/events?sessionId=${encodeURIComponent(session.id)}`);
    await controller.handleRequest(c1.req, c1.res, url);
    await controller.handleRequest(c2.req, c2.res, url);
    assert.equal(controller.activeSseClientCount(), 2);

    // Spy on Set.prototype[Symbol.iterator] during steady-state event fanout
    const origSetIterator = Set.prototype[Symbol.iterator];
    let setIteratorCalls = 0;
    Set.prototype[Symbol.iterator] = function (...args) {
      setIteratorCalls += 1;
      return origSetIterator.apply(this, args);
    };

    try {
      for (let i = 0; i < 10; i += 1) {
        store.appendEvent({
          type: 'text.delta',
          sessionId: session.id,
          turnId: 't_fanout',
          delta: `d-${i}`,
        });
      }
    } finally {
      Set.prototype[Symbol.iterator] = origSetIterator;
    }

    assert.equal(
      setIteratorCalls,
      0,
      'Steady-state fanout must not clone sseSubscribers via Set iteration',
    );
    assert.equal(extractSseEventSeqs(c1.chunks).length, 10);
    assert.equal(extractSseEventSeqs(c2.chunks).length, 10);

    // Stall c1 past sseMaxBufferedBytes (128 bytes) -> c1 should be torn down and removed, c2 stays healthy
    c1.setWritableLength(256);
    store.appendEvent({
      type: 'text.delta',
      sessionId: session.id,
      turnId: 't_fanout',
      delta: 'after-stall',
    });

    assert.equal(c1.getEnded(), true);
    assert.equal(c1.getDestroyed(), true);
    assert.equal(controller.activeSseClientCount(), 1);
    assert.equal(extractSseEventSeqs(c2.chunks).length, 11);

    c2.disconnect();
    assert.equal(controller.activeSseClientCount(), 0);
  } finally {
    controller.close();
    store.close();
  }
});
