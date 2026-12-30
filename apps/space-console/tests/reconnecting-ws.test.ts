import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeReconnectDelayMs,
  ReconnectingWebSocket,
  type DocumentLike,
  type EventTargetLike,
  type WebSocketLike,
} from '../src/lib/reconnecting-ws';

class FakeEventTarget implements EventTargetLike {
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string): void {
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn();
    }
  }
}

class FakeDocument extends FakeEventTarget implements DocumentLike {
  hidden = false;
}

class FakeWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  binaryType?: BinaryType;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  sent: string[] = [];
  closeCalls = 0;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3; // CLOSED
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  simulateMessage(data: string): void {
    this.onmessage?.({ data });
  }

  simulateClose(): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({});
  }
}

interface FakeTimerTask {
  id: number;
  at: number;
  delay: number;
  interval: boolean;
  cb: () => void;
  cleared: boolean;
}

class FakeClock {
  now = 0;
  private nextId = 1;
  private tasks: FakeTimerTask[] = [];
  scheduledTimeouts: number[] = [];

  setTimeoutFn = (cb: () => void, ms: number) => {
    const id = this.nextId++;
    this.scheduledTimeouts.push(ms);
    this.tasks.push({ id, at: this.now + ms, delay: ms, interval: false, cb, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeoutFn = (handle: ReturnType<typeof setTimeout>) => {
    const id = handle as unknown as number;
    const task = this.tasks.find((t) => t.id === id);
    if (task) task.cleared = true;
  };

  setIntervalFn = (cb: () => void, ms: number) => {
    const id = this.nextId++;
    this.tasks.push({ id, at: this.now + ms, delay: ms, interval: true, cb, cleared: false });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  clearIntervalFn = (handle: ReturnType<typeof setInterval>) => {
    const id = handle as unknown as number;
    const task = this.tasks.find((t) => t.id === id);
    if (task) task.cleared = true;
  };

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      const next = this.tasks
        .filter((t) => !t.cleared && t.at <= target)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) break;
      this.now = next.at;
      if (next.interval) {
        next.at = this.now + next.delay;
      } else {
        next.cleared = true;
      }
      next.cb();
    }
    this.now = target;
  }

  activeTimeoutCount(): number {
    return this.tasks.filter((t) => !t.cleared && !t.interval).length;
  }
}

test('computeReconnectDelayMs applies jittered exponential backoff starting at 1,000 ms and capped at 30,000 ms', () => {
  // random = 1 -> upper bound of jitter window
  assert.equal(computeReconnectDelayMs(0, { random: () => 1 }), 1_000);
  assert.equal(computeReconnectDelayMs(1, { random: () => 1 }), 2_000);
  assert.equal(computeReconnectDelayMs(2, { random: () => 1 }), 4_000);
  assert.equal(computeReconnectDelayMs(3, { random: () => 1 }), 8_000);
  assert.equal(computeReconnectDelayMs(4, { random: () => 1 }), 16_000);
  assert.equal(computeReconnectDelayMs(5, { random: () => 1 }), 30_000);
  assert.equal(computeReconnectDelayMs(10, { random: () => 1 }), 30_000);

  // random = 0 -> lower bound (50% of exponential window)
  assert.equal(computeReconnectDelayMs(0, { random: () => 0 }), 500);
  assert.equal(computeReconnectDelayMs(5, { random: () => 0 }), 15_000);
});

test('ReconnectingWebSocket catches constructor exceptions and retries with exponential backoff', () => {
  const clock = new FakeClock();
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  let attempts = 0;
  const sockets: FakeWebSocket[] = [];

  const rws = new ReconnectingWebSocket({
    url: 'ws://127.0.0.1/ws/control',
    random: () => 1,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    windowTarget: win,
    documentTarget: doc,
    isOnline: () => true,
    createWebSocket: (url) => {
      attempts += 1;
      if (attempts <= 2) {
        throw new Error('WebSocket construction failed');
      }
      const sock = new FakeWebSocket(url);
      sockets.push(sock);
      return sock;
    },
  });

  // Should not throw when WebSocket constructor throws
  rws.start();
  assert.equal(attempts, 1);
  assert.deepEqual(clock.scheduledTimeouts, [1_000]);

  clock.advance(1_000);
  assert.equal(attempts, 2);
  assert.deepEqual(clock.scheduledTimeouts, [1_000, 2_000]);

  clock.advance(2_000);
  assert.equal(attempts, 3);
  assert.equal(sockets.length, 1);

  rws.dispose();
});

test('ReconnectingWebSocket pauses when hidden or offline and wakes immediately with reset backoff', () => {
  const clock = new FakeClock();
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  let online = true;
  const sockets: FakeWebSocket[] = [];

  const rws = new ReconnectingWebSocket({
    url: 'ws://127.0.0.1/ws/activity',
    random: () => 1,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    windowTarget: win,
    documentTarget: doc,
    isOnline: () => online,
    createWebSocket: (url) => {
      const sock = new FakeWebSocket(url);
      sockets.push(sock);
      return sock;
    },
  });

  rws.start();
  assert.equal(sockets.length, 1);

  // Close twice to escalate backoff to 2,000 ms
  sockets[0]!.simulateClose();
  assert.deepEqual(clock.scheduledTimeouts, [1_000]);
  clock.advance(1_000);
  assert.equal(sockets.length, 2);
  sockets[1]!.simulateClose();
  assert.deepEqual(clock.scheduledTimeouts, [1_000, 2_000]);

  // Tab becomes hidden: pending reconnect timer must be cleared and no reconnects run
  doc.hidden = true;
  doc.dispatch('visibilitychange');
  assert.equal(clock.activeTimeoutCount(), 0);
  clock.advance(60_000);
  assert.equal(sockets.length, 2);

  // Tab becomes visible: immediately reconnects and resets backoff
  doc.hidden = false;
  doc.dispatch('visibilitychange');
  assert.equal(sockets.length, 3);

  // Disconnect while offline: no retry timer scheduled
  online = false;
  win.dispatch('offline');
  sockets[2]!.simulateClose();
  assert.equal(clock.activeTimeoutCount(), 0);
  clock.advance(60_000);
  assert.equal(sockets.length, 3);

  // Back online: reconnects immediately
  online = true;
  win.dispatch('online');
  assert.equal(sockets.length, 4);

  // Next close after reset uses 1,000 ms base delay again
  sockets[3]!.simulateClose();
  assert.equal(clock.scheduledTimeouts[clock.scheduledTimeouts.length - 1], 1_000);

  rws.dispose();
});

test('ReconnectingWebSocket sends ping heartbeats, consumes pong, and closes half-open sockets on missed pong', () => {
  const clock = new FakeClock();
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  const sockets: FakeWebSocket[] = [];
  const receivedMessages: unknown[] = [];
  let closeEvents = 0;

  const rws = new ReconnectingWebSocket({
    url: 'ws://127.0.0.1/ws/control',
    heartbeatIntervalMs: 10_000,
    pongTimeoutMs: 4_000,
    random: () => 1,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    windowTarget: win,
    documentTarget: doc,
    isOnline: () => true,
    onMessage: (ev) => {
      receivedMessages.push(ev.data);
    },
    onClose: () => {
      closeEvents += 1;
    },
    createWebSocket: (url) => {
      const sock = new FakeWebSocket(url);
      sockets.push(sock);
      return sock;
    },
  });

  rws.start();
  const firstSock = sockets[0]!;
  firstSock.simulateOpen();

  // Normal application message is forwarded
  firstSock.simulateMessage(JSON.stringify({ type: 'session.state' }));
  assert.equal(receivedMessages.length, 1);

  // First heartbeat ping after 10s -> server replies with pong
  clock.advance(10_000);
  assert.equal(firstSock.sent.length, 1);
  assert.equal(JSON.parse(firstSock.sent[0]!).type, 'ping');

  firstSock.simulateMessage(JSON.stringify({ type: 'pong', ts: 123 }));
  // Pong frame is consumed internally and NOT forwarded to onMessage
  assert.equal(receivedMessages.length, 1);

  // Advance past pong timeout: socket stays open because pong was received
  clock.advance(5_000);
  assert.equal(closeEvents, 0);
  assert.equal(firstSock.closeCalls, 0);

  // Second heartbeat ping at t=20s -> server does NOT reply (half-open socket)
  clock.advance(5_000);
  assert.equal(firstSock.sent.length, 2);

  // After pongTimeoutMs (4s), socket is closed immediately, onClose fires, and reconnect is scheduled
  clock.advance(4_000);
  assert.equal(firstSock.closeCalls, 1);
  assert.equal(closeEvents, 1);

  // Reconnect fires after base delay (1s)
  clock.advance(1_000);
  assert.equal(sockets.length, 2);

  rws.dispose();
});

test('computeReconnectDelayMs supports configurable multiplier, minDelayMs, and jitter bounds', () => {
  // Custom multiplier (1.6), minDelayMs (100), and asymmetric/symmetric jitter [0.85, 1.15]
  assert.equal(
    computeReconnectDelayMs(0, {
      baseDelayMs: 300,
      maxDelayMs: 8_000,
      multiplier: 1.6,
      minDelayMs: 100,
      jitterMin: 0.85,
      jitterMax: 1.15,
      random: () => 0,
    }),
    255,
  );
  assert.equal(
    computeReconnectDelayMs(0, {
      baseDelayMs: 300,
      maxDelayMs: 8_000,
      multiplier: 1.6,
      minDelayMs: 100,
      jitterMin: 0.85,
      jitterMax: 1.15,
      random: () => 1,
    }),
    345,
  );
  // Symmetric jitter [0.75, 1.25] capped at maxDelayMs
  assert.equal(
    computeReconnectDelayMs(4, {
      baseDelayMs: 500,
      maxDelayMs: 2_000,
      minDelayMs: 10,
      jitterMin: 0.75,
      jitterMax: 1.25,
      random: () => 1,
    }),
    2_000,
  );
  // Minimum delay floor enforced
  assert.equal(
    computeReconnectDelayMs(0, {
      baseDelayMs: 50,
      maxDelayMs: 1_000,
      minDelayMs: 100,
      jitterMin: 0.5,
      jitterMax: 1.0,
      random: () => 0,
    }),
    100,
  );
  // Non-finite attempt falls back to attempt 0
  assert.equal(
    computeReconnectDelayMs(Number.NaN, {
      baseDelayMs: 400,
      maxDelayMs: 5_000,
      random: () => 1,
    }),
    400,
  );
});

test('ReconnectingWebSocket supports binaryType, pauseWhenHidden=false, heartbeatIntervalMs=null, and stop()', () => {
  const clock = new FakeClock();
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  doc.hidden = true;
  const sockets: FakeWebSocket[] = [];
  const created: FakeWebSocket[] = [];
  const received: unknown[] = [];
  const scheduled: Array<{ delayMs: number; attempt: number }> = [];

  const rws = new ReconnectingWebSocket({
    url: 'ws://127.0.0.1/ws/audio',
    binaryType: 'arraybuffer',
    pauseWhenHidden: false,
    baseDelayMs: 600,
    maxDelayMs: 4_000,
    heartbeatIntervalMs: null,
    random: () => 0.5,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    windowTarget: win,
    documentTarget: doc,
    isOnline: () => true,
    onSocketCreated: (sock) => {
      created.push(sock as FakeWebSocket);
    },
    onMessage: (ev) => {
      received.push(ev.data);
    },
    onScheduleReconnect: (delayMs, attempt) => {
      scheduled.push({ delayMs, attempt });
    },
    createWebSocket: (url) => {
      const sock = new FakeWebSocket(url);
      sockets.push(sock);
      return sock;
    },
  });

  // Connects immediately even while document.hidden is true
  rws.start();
  assert.equal(sockets.length, 1);
  assert.equal(created.length, 1);
  assert.equal(sockets[0]!.binaryType, 'arraybuffer');

  sockets[0]!.simulateOpen();
  // No ping frames sent even after long interval when heartbeatIntervalMs is null
  clock.advance(60_000);
  assert.equal(sockets[0]!.sent.length, 0);

  // Text pong frame is NOT swallowed when heartbeatIntervalMs is null
  sockets[0]!.simulateMessage(JSON.stringify({ type: 'pong' }));
  assert.equal(received.length, 1);

  // Disconnect while hidden still schedules jittered retry (600 * 0.75 = 450ms)
  sockets[0]!.simulateClose();
  assert.deepEqual(scheduled, [{ delayMs: 450, attempt: 1 }]);

  // Hiding visibilitychange while pauseWhenHidden=false does not cancel retry or force immediate reconnect
  doc.dispatch('visibilitychange');
  assert.equal(sockets.length, 1);
  assert.equal(clock.activeTimeoutCount(), 1);

  clock.advance(450);
  assert.equal(sockets.length, 2);
  assert.equal(sockets[1]!.binaryType, 'arraybuffer');

  // stop() closes quietly without scheduling reconnect, and reconnectNow() resumes later
  rws.stop();
  assert.equal(sockets[1]!.closeCalls, 1);
  assert.equal(clock.activeTimeoutCount(), 0);
  assert.equal(scheduled.length, 1);

  rws.reconnectNow();
  assert.equal(sockets.length, 3);

  rws.dispose();
});
