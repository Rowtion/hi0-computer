import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireManagedAgentLeaseForTest,
  askManagedSession,
  CLIENT_WAKE_COOLDOWN_MS,
  computeNextRunningTurnPollDelayMs,
  computeSseReconnectDelayMs,
  fetchManagedSessionDetail,
  getManagedAgentSnapshot,
  MANAGED_AGENT_ACTIONS,
  resetManagedAgentStoreForTest,
  RUNNING_TURN_POLL_INITIAL_INTERVAL_MS,
  RUNNING_TURN_POLL_MAX_INTERVAL_MS,
  RUNNING_TURN_POLL_SSE_SILENCE_MS,
  sendManagedPrompt,
  shouldPollRunningTurn,
  shouldRefetchSessionOnTerminalEvent,
  SSE_RECONNECT_INITIAL_MS,
  SSE_STALL_TIMEOUT_MS,
  SSE_WAKE_STALE_MS,
  subscribeManagedAgentShell,
} from '../src/managed-agent/useManagedAgent';
import type { ManagedSessionDetail, ManagedSessionEvent } from '../src/managed-agent/types';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function installBrowserShims(): () => void {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const listeners = new Map<string, Set<() => void>>();

  const fakeWindow = {
    location: { origin: 'http://127.0.0.1' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: (event: string, fn: () => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    },
    removeEventListener: (event: string, fn: () => void) => {
      listeners.get(event)?.delete(fn);
    },
  };

  const fakeDocument = {
    hidden: false,
    addEventListener: fakeWindow.addEventListener,
    removeEventListener: fakeWindow.removeEventListener,
  };

  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;

  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  };
}

function makeSseStream() {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    cancel() {
      closed = true;
    },
  });

  return {
    stream,
    pushRaw(chunk: string) {
      if (closed || !controllerRef) return;
      controllerRef.enqueue(encoder.encode(chunk));
    },
    pushEvent(ev: ManagedSessionEvent) {
      this.pushRaw(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`);
    },
    pushPing() {
      this.pushRaw(': ping\n\n');
    },
    close() {
      if (closed || !controllerRef) return;
      closed = true;
      try {
        controllerRef.close();
      } catch {
        // Already closed
      }
    },
  };
}

function makeSessionDetail(
  id: string,
  overrides: Partial<ManagedSessionDetail> = {},
): ManagedSessionDetail {
  return {
    id,
    agentId: 'default-operator',
    title: 'Test Session',
    status: 'running',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    createdAt: 1_000,
    updatedAt: 1_000,
    messages: [],
    ...overrides,
  };
}

test('single-request new-conversation sendManagedPrompt and askManagedSession use 1 HTTP request and 0 detail refetches', async () => {
  resetManagedAgentStoreForTest();

  const promptRequests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  let sawOptimisticBeforeResolve = false;

  const mockPromptFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    promptRequests.push({ method, url, body });

    // Confirm optimistic user message is already rendered before server responds
    const midSnap = getManagedAgentSnapshot();
    const optimisticId = midSnap.selectedSessionId;
    if (optimisticId && midSnap.sessionDetails[optimisticId]?.messages.some((m) => m.text === 'Build dashboard')) {
      sawOptimisticBeforeResolve = true;
    }

    if (url === '/api/managed/sessions' && method === 'POST') {
      const detail = makeSessionDetail('sess_atomic_1', {
        title: 'Build dashboard',
        status: 'running',
        messages: [
          {
            id: 'mmsg_srv_1',
            sessionId: 'sess_atomic_1',
            role: 'user',
            text: 'Build dashboard',
            mode: 'prompt',
            createdAt: 2_000,
          },
        ],
      });
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: detail,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response('unexpected request', { status: 500 });
  };

  const detail = await sendManagedPrompt('Build dashboard', 'auto', {
    fetchImpl: mockPromptFetch,
  });

  assert.equal(sawOptimisticBeforeResolve, true, 'Optimistic user message should appear immediately');
  assert.equal(promptRequests.length, 1, 'New-conversation prompt must issue exactly 1 HTTP request');
  assert.equal(promptRequests[0]?.method, 'POST');
  assert.equal(promptRequests[0]?.url, '/api/managed/sessions');
  assert.deepEqual(promptRequests[0]?.body.prompt, { text: 'Build dashboard', mode: 'auto' });
  assert.equal(detail?.id, 'sess_atomic_1');
  assert.equal(detail?.messages.length, 1);
  assert.equal(detail?.messages[0]?.id, 'mmsg_srv_1');
  assert.equal(getManagedAgentSnapshot().selectedSessionId, 'sess_atomic_1');
  assert.equal(getManagedAgentSnapshot().sessions.some((s) => s.id.startsWith('local_sess_')), false);

  // Now verify askManagedSession on a fresh conversation uses 1 HTTP request and 0 detail refetches
  resetManagedAgentStoreForTest();
  const askRequests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
  const mockAskFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    askRequests.push({ method, url, body });

    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'ask',
          queryId: 'q_atomic_1',
          question: 'What is running?',
          answer: 'Nothing is running yet.',
          durationMs: 42,
          session: makeSessionDetail('sess_ask_atomic_1', { status: 'idle', messages: [] }),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('unexpected request', { status: 500 });
  };

  const askEntry = await askManagedSession('What is running?', { fetchImpl: mockAskFetch });
  assert.equal(askRequests.length, 1, 'New-conversation ask must issue exactly 1 HTTP request');
  assert.equal(askRequests[0]?.method, 'POST');
  assert.equal(askRequests[0]?.url, '/api/managed/sessions');
  assert.deepEqual(askRequests[0]?.body.ask, { text: 'What is running?' });
  assert.equal(askEntry?.queryId, 'q_atomic_1');
  assert.equal(askEntry?.answer, 'Nothing is running yet.');
  assert.equal(getManagedAgentSnapshot().selectedSessionId, 'sess_ask_atomic_1');
  assert.equal(getManagedAgentSnapshot().sidecarBySession.sess_ask_atomic_1?.length, 1);

  resetManagedAgentStoreForTest();
});

test('5s simulated thinking pause records 0 GET /api/managed/sessions/:id polls while turn.heartbeat or : ping frames arrive over SSE, and activates backoff polling when SSE is down', async () => {
  resetManagedAgentStoreForTest();
  const restoreShims = installBrowserShims();
  const origFetch = globalThis.fetch;

  const detailPolls: string[] = [];
  const sse = makeSseStream();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';

    if (url.startsWith('/api/managed/providers')) {
      return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/status')) {
      return new Response(JSON.stringify({ ok: true, configured: true, sessions: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/events')) {
      sse.pushRaw(': connected\n\n');
      return new Response(sse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: makeSessionDetail('sess_think_5s', {
            status: 'running',
            messages: [
              {
                id: 'm_u_1',
                sessionId: 'sess_think_5s',
                role: 'user',
                text: 'Think for 5 seconds',
                mode: 'prompt',
                createdAt: Date.now(),
              },
            ],
          }),
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === '/api/managed/sessions/sess_think_5s' && method === 'GET') {
      detailPolls.push(url);
      return new Response(
        JSON.stringify({ ok: true, session: makeSessionDetail('sess_think_5s', { status: 'running' }) }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const releaseLease = acquireManagedAgentLeaseForTest();
  try {
    await sleep(50);
    await sendManagedPrompt('Think for 5 seconds', 'auto');

    sse.pushEvent({
      seq: 1,
      sessionId: 'sess_think_5s',
      timestamp: Date.now(),
      type: 'turn.started',
      turnId: 'turn_think_5s',
    });

    // Simulate a 5s thinking pause with a turn.heartbeat at 2.5s and a : ping frame at 4s
    await sleep(2_500);
    sse.pushEvent({
      seq: 2,
      sessionId: 'sess_think_5s',
      timestamp: Date.now(),
      type: 'turn.heartbeat',
      turnId: 'turn_think_5s',
      phase: 'thinking',
      elapsedMs: 2_500,
    });
    await sleep(1_500);
    sse.pushPing();
    await sleep(1_100);

    assert.equal(
      detailPolls.length,
      0,
      `Expected 0 GET /api/managed/sessions/:id polls during 5s healthy SSE pause, got ${detailPolls.length}`,
    );

    // Complete turn cleanly
    sse.pushEvent({
      seq: 3,
      sessionId: 'sess_think_5s',
      timestamp: Date.now(),
      type: 'turn.completed',
      status: 'idle',
      message: {
        id: 'm_a_1',
        sessionId: 'sess_think_5s',
        role: 'assistant',
        text: 'Done thinking!',
        createdAt: Date.now(),
      },
    });
    await waitForCondition(
      () => getManagedAgentSnapshot().sessionDetails.sess_think_5s?.status === 'idle',
      2_000,
      'turn completion',
    );
    assert.equal(detailPolls.length, 0, 'Hydrated turn.completed must issue 0 detail refetches');

    // Verify pure transport health and exponential backoff helpers (3s -> 4.5s -> 6.75s -> 10s)
    assert.equal(RUNNING_TURN_POLL_INITIAL_INTERVAL_MS, 3_000);
    assert.equal(RUNNING_TURN_POLL_MAX_INTERVAL_MS, 10_000);
    assert.equal(RUNNING_TURN_POLL_SSE_SILENCE_MS, 6_000);
    assert.equal(
      shouldPollRunningTurn({
        now: 10_000,
        sseConnected: true,
        lastSseByteAt: 8_000,
        lastSessionEventAt: 1_000,
      }),
      false,
      'Healthy SSE transport with recent : ping must suppress polling',
    );
    assert.equal(
      shouldPollRunningTurn({
        now: 10_000,
        sseConnected: false,
        lastSseByteAt: 1_000,
        lastSessionEventAt: 3_000,
      }),
      true,
      'Disconnected SSE silent past 6s must enable fallback polling',
    );
    const d1 = computeNextRunningTurnPollDelayMs(3_000);
    const d2 = computeNextRunningTurnPollDelayMs(d1);
    const d3 = computeNextRunningTurnPollDelayMs(d2);
    assert.equal(d1, 4_500);
    assert.equal(d2, 6_750);
    assert.equal(d3, 10_000);
  } finally {
    sse.close();
    releaseLease();
    globalThis.fetch = origFetch;
    restoreShims();
    resetManagedAgentStoreForTest();
  }
});

test('turn.completed and turn.failed issue 0 fetchManagedSessionDetail calls on hydrated sessions and 1 fallback fetch when unhydrated or sequence gap occurs', async () => {
  // 1. Unit assertions on shouldRefetchSessionOnTerminalEvent
  const completeEv: ManagedSessionEvent = {
    seq: 10,
    sessionId: 's1',
    timestamp: 1000,
    type: 'turn.completed',
    status: 'idle',
    message: {
      id: 'asst_1',
      sessionId: 's1',
      role: 'assistant',
      text: 'All done',
      createdAt: 1000,
    },
  };
  const failEv: ManagedSessionEvent = {
    seq: 11,
    sessionId: 's1',
    timestamp: 1001,
    type: 'turn.failed',
    error: 'Provider timeout',
  };

  assert.equal(
    shouldRefetchSessionOnTerminalEvent(completeEv, { wasHydrated: true, hadSeqGap: false }),
    false,
  );
  assert.equal(
    shouldRefetchSessionOnTerminalEvent(failEv, { wasHydrated: true, hadSeqGap: false }),
    false,
  );
  assert.equal(
    shouldRefetchSessionOnTerminalEvent(completeEv, { wasHydrated: false, hadSeqGap: false }),
    true,
  );
  assert.equal(
    shouldRefetchSessionOnTerminalEvent(failEv, { wasHydrated: false, hadSeqGap: false }),
    true,
  );
  assert.equal(
    shouldRefetchSessionOnTerminalEvent(completeEv, { wasHydrated: true, hadSeqGap: true }),
    true,
  );
  assert.equal(
    shouldRefetchSessionOnTerminalEvent(failEv, { wasHydrated: true, hadSeqGap: true }),
    true,
  );

  // 2. Live SSE stream test verifying actual fetch counts across hydrated, unhydrated, and seq-gap cases
  resetManagedAgentStoreForTest();
  const restoreShims = installBrowserShims();
  const origFetch = globalThis.fetch;

  const fetchedDetailIds: string[] = [];
  const sse = makeSseStream();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';

    if (url.startsWith('/api/managed/providers')) {
      return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/status')) {
      return new Response(JSON.stringify({ ok: true, configured: true, sessions: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/events')) {
      sse.pushRaw(': connected\n\n');
      return new Response(sse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: makeSessionDetail('sess_hyd', {
            status: 'running',
            messages: [
              { id: 'u1', sessionId: 'sess_hyd', role: 'user', text: 'Hi', createdAt: 100 },
            ],
          }),
        }),
        { status: 201 },
      );
    }
    const detailMatch = url.match(/^\/api\/managed\/sessions\/([^/?]+)$/);
    if (detailMatch && method === 'GET') {
      const sid = decodeURIComponent(detailMatch[1]!);
      fetchedDetailIds.push(sid);
      return new Response(
        JSON.stringify({ ok: true, session: makeSessionDetail(sid, { status: 'idle', messages: [] }) }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const releaseLease = acquireManagedAgentLeaseForTest();
  try {
    await sleep(50);
    // Hydrate sess_hyd via single-request prompt
    await sendManagedPrompt('Hi', 'auto');

    // Case A: Hydrated session, contiguous seq 1 -> 2 -> turn.completed => 0 detail fetches
    sse.pushEvent({ seq: 1, sessionId: 'sess_hyd', timestamp: 101, type: 'turn.started', turnId: 'turn_hyd' });
    sse.pushEvent({
      seq: 2,
      sessionId: 'sess_hyd',
      timestamp: 102,
      type: 'turn.completed',
      status: 'idle',
      message: { id: 'a1', sessionId: 'sess_hyd', role: 'assistant', text: 'Hello!', createdAt: 102 },
    });
    await waitForCondition(
      () => getManagedAgentSnapshot().sessionDetails.sess_hyd?.messages.some((m) => m.id === 'a1'),
      2_000,
      'hydrated turn.completed',
    );
    assert.equal(fetchedDetailIds.length, 0, 'Hydrated turn.completed must not refetch detail');

    // Case B: Hydrated session, contiguous seq 3 -> turn.failed => 0 detail fetches
    sse.pushEvent({
      seq: 3,
      sessionId: 'sess_hyd',
      timestamp: 103,
      type: 'turn.failed',
      error: 'Simulated failure',
    });
    await waitForCondition(
      () => getManagedAgentSnapshot().sessionDetails.sess_hyd?.status === 'error',
      2_000,
      'hydrated turn.failed',
    );
    assert.equal(fetchedDetailIds.length, 0, 'Hydrated turn.failed must not refetch detail');

    // Case C: Unhydrated session receives turn.completed (seq 4) => 1 fallback fetch
    sse.pushEvent({
      seq: 4,
      sessionId: 'sess_unhydrated',
      timestamp: 104,
      type: 'turn.completed',
      status: 'idle',
      message: { id: 'a2', sessionId: 'sess_unhydrated', role: 'assistant', text: 'Remote', createdAt: 104 },
    });
    await waitForCondition(
      () => fetchedDetailIds.includes('sess_unhydrated'),
      2_000,
      'unhydrated fallback fetch',
    );
    assert.equal(
      fetchedDetailIds.filter((id) => id === 'sess_unhydrated').length,
      1,
      'Unhydrated session must trigger exactly 1 fallback detail fetch',
    );

    // Case D: Hydrated session with sequence gap (seq jumps 4 -> 10) => 1 fallback fetch
    sse.pushEvent({
      seq: 10,
      sessionId: 'sess_hyd',
      timestamp: 110,
      type: 'turn.completed',
      status: 'idle',
      message: { id: 'a3', sessionId: 'sess_hyd', role: 'assistant', text: 'After gap', createdAt: 110 },
    });
    await waitForCondition(
      () => fetchedDetailIds.includes('sess_hyd'),
      2_000,
      'seq-gap fallback fetch',
    );
    assert.equal(
      fetchedDetailIds.filter((id) => id === 'sess_hyd').length,
      1,
      'Sequence gap on hydrated session must trigger exactly 1 fallback detail fetch',
    );
  } finally {
    sse.close();
    releaseLease();
    globalThis.fetch = origFetch;
    restoreShims();
    resetManagedAgentStoreForTest();
  }
});

test('simulated SSE disconnect reconnects within 1s, replays missed deltas via afterSeq, avoids healthy teardown, and reaches exact final message state', async () => {
  // Check tightened recovery constants & jitter
  assert.equal(SSE_STALL_TIMEOUT_MS, 20_000);
  assert.equal(SSE_RECONNECT_INITIAL_MS, 300);
  const minDelay = computeSseReconnectDelayMs(0, 0);
  const maxDelay = computeSseReconnectDelayMs(0, 1);
  assert.ok(minDelay >= 250 && minDelay <= 300, `Expected jitter min near 255ms, got ${minDelay}`);
  assert.ok(maxDelay >= 300 && maxDelay <= 400, `Expected jitter max near 345ms, got ${maxDelay}`);

  resetManagedAgentStoreForTest();
  const restoreShims = installBrowserShims();
  const origFetch = globalThis.fetch;

  const eventLog: ManagedSessionEvent[] = [];
  const sseUrls: string[] = [];
  const sseHolder: { current: ReturnType<typeof makeSseStream> | null } = { current: null };
  let disconnectAt = 0;
  let reconnectAt = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';

    if (url.startsWith('/api/managed/providers')) {
      return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/status')) {
      return new Response(JSON.stringify({ ok: true, configured: true, sessions: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/events')) {
      sseUrls.push(url);
      if (sseUrls.length === 2) {
        reconnectAt = Date.now();
      }
      const parsedUrl = new URL(url, 'http://localhost');
      const afterSeq = Number(parsedUrl.searchParams.get('afterSeq') ?? '0');
      const sse = makeSseStream();
      sseHolder.current = sse;
      sse.pushRaw(': connected\n\n');
      for (const ev of eventLog) {
        if (ev.seq > afterSeq) {
          sse.pushEvent(ev);
        }
      }
      return new Response(sse.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: makeSessionDetail('sess_reconn', {
            status: 'running',
            messages: [
              { id: 'u_r1', sessionId: 'sess_reconn', role: 'user', text: 'Stream test', createdAt: 100 },
            ],
          }),
        }),
        { status: 201 },
      );
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const releaseLease = acquireManagedAgentLeaseForTest();
  try {
    await waitForCondition(() => sseUrls.length === 1, 2_000, 'initial SSE connect');

    // Sending a prompt while SSE recently received bytes must NOT tear down the healthy SSE stream
    await sendManagedPrompt('Stream test', 'auto');
    assert.equal(sseUrls.length, 1, 'Healthy SSE stream must not be torn down before prompt submit');

    const emitAndRecord = (ev: ManagedSessionEvent, deliverLive = true) => {
      eventLog.push(ev);
      if (deliverLive && sseHolder.current) {
        sseHolder.current.pushEvent(ev);
      }
    };

    emitAndRecord({ seq: 1, sessionId: 'sess_reconn', timestamp: 200, type: 'turn.started', turnId: 'turn_reconn' });
    emitAndRecord({ seq: 2, sessionId: 'sess_reconn', timestamp: 210, type: 'text.delta', delta: 'Part 1 - ' });

    await waitForCondition(
      () => getManagedAgentSnapshot().streamingBySession.sess_reconn?.text === 'Part 1 - ',
      2_000,
      'initial delta received',
    );

    // Simulate network drop!
    disconnectAt = Date.now();
    sseHolder.current?.close();
    sseHolder.current = null;

    // Emit missed deltas + completion while client is disconnected
    emitAndRecord({ seq: 3, sessionId: 'sess_reconn', timestamp: 220, type: 'text.delta', delta: 'Part 2 - ' }, false);
    emitAndRecord({ seq: 4, sessionId: 'sess_reconn', timestamp: 230, type: 'text.delta', delta: 'Part 3!' }, false);
    emitAndRecord(
      {
        seq: 5,
        sessionId: 'sess_reconn',
        timestamp: 240,
        type: 'turn.completed',
        status: 'idle',
        message: {
          id: 'asst_reconn_1',
          sessionId: 'sess_reconn',
          role: 'assistant',
          text: 'Part 1 - Part 2 - Part 3!',
          createdAt: 240,
        },
      },
      false,
    );

    // Wait for reconnect + full lossless replay
    await waitForCondition(
      () => getManagedAgentSnapshot().sessionDetails.sess_reconn?.status === 'idle',
      2_000,
      'reconnect and replay completion',
    );

    const reconnectElapsedMs = reconnectAt - disconnectAt;
    assert.ok(
      reconnectElapsedMs < 1_000,
      `Expected SSE reconnect within 1000ms, got ${reconnectElapsedMs}ms`,
    );
    assert.equal(sseUrls.length, 2);
    assert.ok(
      sseUrls[1]?.includes('afterSeq=2'),
      `Expected reconnect URL to include afterSeq=2, got ${sseUrls[1]}`,
    );

    const finalDetail = getManagedAgentSnapshot().sessionDetails.sess_reconn;
    assert.equal(finalDetail?.messages.length, 2);
    assert.equal(finalDetail?.messages[1]?.text, 'Part 1 - Part 2 - Part 3!');
    assert.equal(getManagedAgentSnapshot().lastSeq, 5);
  } finally {
    sseHolder.current?.close();
    releaseLease();
    globalThis.fetch = origFetch;
    restoreShims();
    resetManagedAgentStoreForTest();
  }
});

test('before-and-after benchmark records baseline vs. post-fix HTTP request counts for new-session startup, 10s active thinking turn, and turn completion', async () => {
  // Baseline model (prior implementation):
  // 1. New-session startup: POST /api/managed/sessions + POST /api/managed/sessions/:id/prompt + GET /api/managed/sessions/:id (since POST /prompt returned summary without messages) = 3 HTTP requests
  // 2. 10s active thinking turn (2.5s server turn.heartbeat vs old 1.8s grace + 1.5s interval):
  //    At t=1500 (diff 1500 < 1800, skip), t=3000 (heartbeat at 2500 -> diff 500, skip),
  //    t=4500 (diff 2000 >= 1800 -> POLL #1), t=6000 (heartbeat at 5000 -> diff 1000, skip),
  //    t=7500 (diff 2500 >= 1800 -> POLL #2), t=9000 (heartbeat at 7500 -> diff 1500, skip),
  //    and with only : ping (15s) and no per-session events: t=3000, 4500, 6000, 7500, 9000 -> 5 polls!
  // 3. Turn completion on hydrated session: unconditional GET /api/managed/sessions/:id = 1 HTTP request

  const simulateBaselineActiveThinkingPolls = (durationMs: number, heartbeatIntervalMs: number): number => {
    const oldInterval = 1_500;
    const oldGrace = 1_800;
    let polls = 0;
    let lastEvAt = 0;
    for (let t = oldInterval; t <= durationMs; t += oldInterval) {
      while (lastEvAt + heartbeatIntervalMs <= t) {
        lastEvAt += heartbeatIntervalMs;
      }
      if (t - lastEvAt >= oldGrace) {
        polls += 1;
      }
    }
    return polls;
  };

  const simulatePostFixActiveThinkingPolls = (durationMs: number, heartbeatIntervalMs: number): number => {
    let polls = 0;
    let lastEvAt = 0;
    let lastByteAt = 1;
    let t = RUNNING_TURN_POLL_INITIAL_INTERVAL_MS;
    let delay = RUNNING_TURN_POLL_INITIAL_INTERVAL_MS;
    while (t <= durationMs) {
      while (lastEvAt + heartbeatIntervalMs <= t) {
        lastEvAt += heartbeatIntervalMs;
        lastByteAt = lastEvAt;
      }
      const needsPoll = shouldPollRunningTurn({
        now: t,
        sseConnected: true,
        lastSseByteAt: lastByteAt,
        lastSessionEventAt: lastEvAt,
      });
      if (needsPoll) {
        polls += 1;
        delay = computeNextRunningTurnPollDelayMs(delay);
      } else {
        delay = RUNNING_TURN_POLL_INITIAL_INTERVAL_MS;
      }
      t += delay;
    }
    return polls;
  };

  // Measure actual post-fix startup + completion HTTP request counts
  resetManagedAgentStoreForTest();
  let startupRequests = 0;
  let completionRefetches = 0;

  const benchFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? 'GET';
    if (url === '/api/managed/sessions' && method === 'POST') {
      startupRequests += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: makeSessionDetail('sess_bench', {
            status: 'running',
            messages: [
              { id: 'u_b1', sessionId: 'sess_bench', role: 'user', text: 'Benchmark turn', createdAt: 100 },
            ],
          }),
        }),
        { status: 201 },
      );
    }
    if (url === '/api/managed/sessions/sess_bench' && method === 'GET') {
      completionRefetches += 1;
      return new Response(
        JSON.stringify({ ok: true, session: makeSessionDetail('sess_bench', { status: 'idle' }) }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  await sendManagedPrompt('Benchmark turn', 'auto', { fetchImpl: benchFetch });

  const needsCompletionRefetch = shouldRefetchSessionOnTerminalEvent(
    {
      seq: 2,
      sessionId: 'sess_bench',
      timestamp: 10_000,
      type: 'turn.completed',
      status: 'idle',
      message: { id: 'a_b1', sessionId: 'sess_bench', role: 'assistant', text: 'Done', createdAt: 10_000 },
    },
    { wasHydrated: Boolean(getManagedAgentSnapshot().sessionDetails.sess_bench), hadSeqGap: false },
  );
  if (needsCompletionRefetch) {
    completionRefetches += 1;
  }

  const benchmark = {
    newSessionStartupRequests: { baseline: 3, postFix: startupRequests },
    active10sThinkingPollsWithHeartbeat: {
      baseline: simulateBaselineActiveThinkingPolls(10_000, 2_500),
      postFix: simulatePostFixActiveThinkingPolls(10_000, 2_500),
    },
    active10sThinkingPollsWithPingOnly: {
      baseline: simulateBaselineActiveThinkingPolls(10_000, 15_000),
      postFix: simulatePostFixActiveThinkingPolls(10_000, 15_000),
    },
    turnCompletionRefetches: { baseline: 1, postFix: completionRefetches },
  };

  console.info('[managed-agent benchmark]', JSON.stringify(benchmark));

  assert.equal(benchmark.newSessionStartupRequests.postFix, 1);
  assert.ok(benchmark.active10sThinkingPollsWithHeartbeat.baseline >= 1);
  assert.equal(benchmark.active10sThinkingPollsWithHeartbeat.postFix, 0);
  assert.ok(benchmark.active10sThinkingPollsWithPingOnly.baseline >= 5);
  assert.equal(benchmark.active10sThinkingPollsWithPingOnly.postFix, 0);
  assert.equal(benchmark.turnCompletionRefetches.postFix, 0);

  resetManagedAgentStoreForTest();
});

test('sendManagedPrompt merges slim ManagedSessionSummary and userMessage from POST /prompt without extra GET refetch or message loss', async () => {
  const restoreShims = installBrowserShims();
  resetManagedAgentStoreForTest();

  const requests: Array<{ method: string; url: string }> = [];
  const origFetch = globalThis.fetch;

  const existingDetail = {
    id: 'sess_slim_prompt',
    agentId: 'default-operator',
    title: 'Long Session',
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'gemini-2.5-flash',
    createdAt: 1_000,
    updatedAt: 2_000,
    messages: [
      {
        id: 'mmsg_hist_1',
        sessionId: 'sess_slim_prompt',
        role: 'user' as const,
        text: 'Earlier user message',
        createdAt: 1_100,
      },
      {
        id: 'mmsg_hist_2',
        sessionId: 'sess_slim_prompt',
        role: 'assistant' as const,
        text: 'Earlier assistant reply',
        createdAt: 1_200,
      },
    ],
  };

  let promptCallCount = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    requests.push({ method, url });

    if (method === 'GET' && url.endsWith('/api/managed/sessions/sess_slim_prompt')) {
      return new Response(JSON.stringify({ ok: true, session: existingDetail }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'POST' && url.endsWith('/api/managed/sessions/sess_slim_prompt/prompt')) {
      promptCallCount += 1;
      if (promptCallCount === 1) {
        // Slim ManagedSessionSummary (no messages array) + userMessage
        return new Response(
          JSON.stringify({
            ok: true,
            accepted: true,
            mode: 'prompt',
            session: {
              id: 'sess_slim_prompt',
              agentId: 'default-operator',
              title: 'Long Session',
              status: 'running',
              provider: 'gemini',
              model: 'gemini-2.5-flash',
              lastMessagePreview: 'Next turn prompt',
              createdAt: 1_000,
              updatedAt: 3_000,
            },
            userMessage: {
              id: 'mmsg_server_3',
              sessionId: 'sess_slim_prompt',
              role: 'user',
              text: 'Next turn prompt',
              mode: 'prompt',
              createdAt: 3_000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Second call: queued prompt returns slim summary without userMessage
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'queued',
          queued: true,
          task: {
            id: 'task_q_1',
            sessionId: 'sess_slim_prompt',
            title: 'Queued follow-up',
            prompt: 'Queued follow-up',
            priority: 'MEDIUM',
            status: 'queued',
            queuedAt: 4_000,
            createdAt: 4_000,
            updatedAt: 4_000,
          },
          session: {
            id: 'sess_slim_prompt',
            agentId: 'default-operator',
            title: 'Long Session',
            status: 'running',
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            lastMessagePreview: 'Next turn prompt',
            createdAt: 1_000,
            updatedAt: 4_000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  globalThis.fetch = mockFetch;

  try {
    // 1. Hydrate existing session once
    await fetchManagedSessionDetail('sess_slim_prompt', mockFetch);
    requests.length = 0;

    // 2. Submit prompt -> server returns slim summary + userMessage
    const updated = await sendManagedPrompt('Next turn prompt', 'prompt', {
      sessionId: 'sess_slim_prompt',
      fetchImpl: mockFetch,
    });
    assert.ok(updated);
    assert.equal(updated.status, 'running');
    assert.equal(updated.messages.length, 3);
    assert.equal(updated.messages[0]?.id, 'mmsg_hist_1');
    assert.equal(updated.messages[1]?.id, 'mmsg_hist_2');
    assert.equal(updated.messages[2]?.id, 'mmsg_server_3');
    assert.equal(updated.messages[2]?.text, 'Next turn prompt');
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      ['POST /api/managed/sessions/sess_slim_prompt/prompt'],
      'POST /prompt with slim summary must not trigger an extra GET /api/managed/sessions/:id',
    );

    // 3. Submit queued prompt -> optimistic message is stripped, prior 3 messages preserved
    requests.length = 0;
    const queuedResult = await sendManagedPrompt('Queued follow-up', 'prompt', {
      sessionId: 'sess_slim_prompt',
      fetchImpl: mockFetch,
    });
    assert.ok(queuedResult);
    assert.equal(queuedResult.messages.length, 3);
    assert.ok(!queuedResult.messages.some((m) => m.text === 'Queued follow-up'));
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 1);
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      ['POST /api/managed/sessions/sess_slim_prompt/prompt'],
    );
  } finally {
    globalThis.fetch = origFetch;
    restoreShims();
    resetManagedAgentStoreForTest();
  }
});

function installDispatchableBrowserShims() {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winMap = new Map<string, Set<() => void>>();
  const docMap = new Map<string, Set<() => void>>();
  const add = (map: Map<string, Set<() => void>>, ev: string, fn: () => void) => {
    const set = map.get(ev) ?? new Set<() => void>();
    set.add(fn);
    map.set(ev, set);
  };
  const fakeWindow = {
    location: { origin: 'http://127.0.0.1' },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: (ev: string, fn: () => void) => add(winMap, ev, fn),
    removeEventListener: (ev: string, fn: () => void) => winMap.get(ev)?.delete(fn),
  };
  const fakeDocument = {
    hidden: false,
    addEventListener: (ev: string, fn: () => void) => add(docMap, ev, fn),
    removeEventListener: (ev: string, fn: () => void) => docMap.get(ev)?.delete(fn),
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  (globalThis as { document?: unknown }).document = fakeDocument;
  return {
    dispatchWindow: (ev: string) => { for (const fn of Array.from(winMap.get(ev) ?? [])) fn(); },
    dispatchDocument: (ev: string) => { for (const fn of Array.from(docMap.get(ev) ?? [])) fn(); },
    restore() {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
      else (globalThis as { document?: unknown }).document = prevDocument;
    },
  };
}

function makeWakeMockPayloads(overrides?: { blockedByHumanLock?: boolean }) {
  const mainSession = {
    id: 'sess_wake_main', agentId: 'default-operator', title: 'Main Desktop',
    status: 'idle' as const, provider: 'anthropic' as const, model: 'claude-sonnet-5-5',
    sessionKind: 'main' as const, createdAt: 1_000, updatedAt: 2_000,
  };
  return {
    status: {
      ok: true, configured: true, activeSession: null, recentSessions: [mainSession],
      config: {
        activeProvider: 'anthropic', model: 'claude-sonnet-5-5', baseUrl: 'https://api.anthropic.com',
        effortMode: 'high', hasApiKey: true, oauthConnected: false, configuredProviders: {},
      },
    },
    desktops: { ok: true, mainSession, taskDesktops: [], externalDesktops: [] },
    queue: {
      ok: true, schedules: [], runningSessionId: null,
      blockedByHumanLock: overrides?.blockedByHumanLock ?? false,
      tasks: [{
        id: 'task_wake_1', sessionId: 'sess_wake_main', scheduleId: null,
        title: 'Queued check', prompt: 'Check workspace', priority: 'MEDIUM', status: 'queued',
        queuedAt: 1_500, scheduledFor: null, startedAt: null, completedAt: null, error: null,
        createdAt: 1_500, updatedAt: 1_500,
      }],
    },
  };
}

function createWakeMockFetch(opts?: {
  getPayloads?: () => ReturnType<typeof makeWakeMockPayloads>;
  onStatus?: () => Promise<void> | void;
  onDesktops?: () => void;
  onQueue?: () => void;
  onEvents?: (count: number) => Promise<void> | void;
}) {
  const defaultPayloads = makeWakeMockPayloads();
  const counts = { status: 0, desktops: 0, queue: 0, events: 0 };
  const sseStreams: Array<ReturnType<typeof makeSseStream>> = [];

  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const payloads = opts?.getPayloads ? opts.getPayloads() : defaultPayloads;
    if (url.startsWith('/api/managed/providers')) {
      return new Response(JSON.stringify({ ok: true, providers: [] }), { status: 200 });
    }
    if (url.startsWith('/api/managed/status')) {
      counts.status += 1;
      await opts?.onStatus?.();
      return new Response(JSON.stringify(payloads.status), { status: 200 });
    }
    if (url.startsWith('/api/managed/desktops')) {
      counts.desktops += 1;
      opts?.onDesktops?.();
      return new Response(JSON.stringify(payloads.desktops), { status: 200 });
    }
    if (url.startsWith('/api/managed/queue')) {
      counts.queue += 1;
      opts?.onQueue?.();
      return new Response(JSON.stringify(payloads.queue), { status: 200 });
    }
    if (url.startsWith('/api/managed/events')) {
      counts.events += 1;
      const stream = makeSseStream();
      sseStreams.push(stream);
      await opts?.onEvents?.(counts.events);
      stream.pushRaw(': connected\n\n');
      return new Response(stream.stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  return {
    counts,
    sseStreams,
    fetchImpl,
    closeStreams() {
      for (const s of sseStreams) s.close();
    },
  };
}

test('back-to-back visibilitychange and focus coalesce to 3 Hub requests, rapid repeats send 0, online bypasses cooldown, and single-flight deduplicates concurrent calls', async () => {
  resetManagedAgentStoreForTest();
  const shims = installDispatchableBrowserShims();
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  let fakeNow = 100_000;
  Date.now = () => fakeNow;

  let holdStatusResolver: (() => void) | null = null;
  const mock = createWakeMockFetch({
    onStatus: async () => {
      if (holdStatusResolver) {
        await new Promise<void>((resolve) => {
          const prev = holdStatusResolver;
          holdStatusResolver = () => {
            prev?.();
            resolve();
          };
        });
      }
    },
  });
  globalThis.fetch = mock.fetchImpl;

  const releaseLease = acquireManagedAgentLeaseForTest();
  try {
    await waitForCondition(
      () =>
        mock.counts.status === 1 &&
        mock.counts.desktops === 1 &&
        mock.counts.queue === 1 &&
        mock.counts.events === 1,
      2_000,
      'initial lease load',
    );
    await sleep(25);
    mock.counts.status = 0;
    mock.counts.desktops = 0;
    mock.counts.queue = 0;

    // Back-to-back visibilitychange + focus must send at most 1 request per endpoint (3 total, down from 6)
    shims.dispatchDocument('visibilitychange');
    shims.dispatchWindow('focus');
    await waitForCondition(
      () => mock.counts.status === 1 && mock.counts.desktops === 1 && mock.counts.queue === 1,
      2_000,
      'first wake burst',
    );
    await sleep(25);
    assert.equal(mock.counts.status, 1);
    assert.equal(mock.counts.desktops, 1);
    assert.equal(mock.counts.queue, 1);
    assert.equal(mock.counts.status + mock.counts.desktops + mock.counts.queue, 3);

    // Rapid repeat tab switches within cooldown must send 0 additional requests
    fakeNow += Math.floor(CLIENT_WAKE_COOLDOWN_MS / 2);
    shims.dispatchDocument('visibilitychange');
    shims.dispatchWindow('focus');
    await sleep(25);
    assert.equal(mock.counts.status, 1);
    assert.equal(mock.counts.desktops, 1);
    assert.equal(mock.counts.queue, 1);

    // online event bypasses focus cooldown and runs 1 deduplicated refresh pass
    shims.dispatchWindow('online');
    await waitForCondition(
      () => mock.counts.status === 2 && mock.counts.desktops === 2 && mock.counts.queue === 2,
      2_000,
      'online cooldown bypass',
    );
    await sleep(25);
    assert.equal(mock.counts.status, 2);
    assert.equal(mock.counts.desktops, 2);
    assert.equal(mock.counts.queue, 2);

    // Direct concurrent calls share single-flight inflight promises
    holdStatusResolver = () => {};
    const p1 = MANAGED_AGENT_ACTIONS.refreshStatus();
    const p2 = MANAGED_AGENT_ACTIONS.refreshStatus();
    const releaseStatus = holdStatusResolver;
    holdStatusResolver = null;
    releaseStatus();
    await Promise.all([p1, p2]);
    assert.equal(mock.counts.status, 3, 'Two concurrent refreshStatus calls must issue only 1 HTTP request');
  } finally {
    mock.closeStreams();
    releaseLease();
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    shims.restore();
    resetManagedAgentStoreForTest();
  }
});

test('repeat wake burst with identical payloads emits 0 store subscriber notifications and preserves snapshot identity', async () => {
  resetManagedAgentStoreForTest();
  const shims = installDispatchableBrowserShims();
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  let fakeNow = 200_000;
  Date.now = () => fakeNow;

  let currentPayloads = makeWakeMockPayloads();
  const mock = createWakeMockFetch({ getPayloads: () => currentPayloads });
  globalThis.fetch = mock.fetchImpl;

  const releaseLease = acquireManagedAgentLeaseForTest();
  let subscriberNotifications = 0;
  const unsub = subscribeManagedAgentShell(() => {
    subscriberNotifications += 1;
  });

  try {
    await waitForCondition(
      () =>
        mock.counts.status === 1 &&
        mock.counts.desktops === 1 &&
        mock.counts.queue === 1 &&
        getManagedAgentSnapshot().loaded,
      2_000,
      'initial wake equality load',
    );
    await sleep(30);

    subscriberNotifications = 0;
    const snapBefore = getManagedAgentSnapshot();

    // Advance past cooldown and dispatch a repeat wake burst with identical payloads
    fakeNow += CLIENT_WAKE_COOLDOWN_MS + 500;
    shims.dispatchDocument('visibilitychange');
    shims.dispatchWindow('focus');
    await waitForCondition(
      () => mock.counts.status === 2 && mock.counts.desktops === 2 && mock.counts.queue === 2,
      2_000,
      'identical repeat wake burst',
    );
    await sleep(30);

    assert.equal(subscriberNotifications, 0, 'Unchanged wake payloads must emit 0 subscriber notifications');
    assert.equal(
      Object.is(getManagedAgentSnapshot(), snapBefore),
      true,
      'Unchanged wake payloads must preserve the exact snapshot reference',
    );

    // Mutate payload and verify a real change still notifies subscribers
    currentPayloads = makeWakeMockPayloads({ blockedByHumanLock: true });
    fakeNow += CLIENT_WAKE_COOLDOWN_MS + 500;
    shims.dispatchDocument('visibilitychange');
    await waitForCondition(() => subscriberNotifications > 0, 2_000, 'changed payload notification');
    assert.equal(getManagedAgentSnapshot().queueBlockedByHumanLock, true);
  } finally {
    unsub();
    mock.closeStreams();
    releaseLease();
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    shims.restore();
    resetManagedAgentStoreForTest();
  }
});

test('stale SSE stream restarts at most once during back-to-back wake events', async () => {
  resetManagedAgentStoreForTest();
  const shims = installDispatchableBrowserShims();
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  let fakeNow = 300_000;
  Date.now = () => fakeNow;

  let holdSecondSse: (() => void) | null = null;
  const mock = createWakeMockFetch({
    onEvents: async (count) => {
      if (count === 2) {
        await new Promise<void>((resolve) => {
          holdSecondSse = resolve;
        });
      }
    },
  });
  globalThis.fetch = mock.fetchImpl;

  const releaseLease = acquireManagedAgentLeaseForTest();
  try {
    await waitForCondition(() => mock.counts.events === 1, 2_000, 'initial SSE connection');
    await sleep(30);

    // Advance clock beyond SSE_WAKE_STALE_MS so lastSseByteAt is stale
    fakeNow += SSE_WAKE_STALE_MS + 1_000;

    // Fire back-to-back visibilitychange + focus + online while reconnect is still starting
    shims.dispatchDocument('visibilitychange');
    shims.dispatchWindow('focus');
    shims.dispatchWindow('online');

    await waitForCondition(
      () => mock.counts.events === 2 && holdSecondSse !== null,
      2_000,
      'single SSE restart',
    );
    await sleep(30);
    assert.equal(mock.counts.events, 2, 'Stale SSE stream must restart at most once during a wake burst');

    const releaseSecond = holdSecondSse as (() => void) | null;
    if (releaseSecond) releaseSecond();
    await sleep(30);
    assert.equal(mock.counts.events, 2);
  } finally {
    const releaseSecond = holdSecondSse as (() => void) | null;
    if (releaseSecond) releaseSecond();
    mock.closeStreams();
    releaseLease();
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    shims.restore();
    resetManagedAgentStoreForTest();
  }
});

test('10 simulated tab switches benchmark records baseline vs post-fix Hub requests and subscriber notifications', async () => {
  resetManagedAgentStoreForTest();
  const shims = installDispatchableBrowserShims();
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;

  let fakeNow = 400_000;
  Date.now = () => fakeNow;

  let wakeHubRequests = 0;
  let initialReady = false;
  const mock = createWakeMockFetch({
    onStatus: () => {
      if (initialReady) wakeHubRequests += 1;
    },
    onDesktops: () => {
      if (initialReady) wakeHubRequests += 1;
    },
    onQueue: () => {
      if (initialReady) wakeHubRequests += 1;
    },
  });
  globalThis.fetch = mock.fetchImpl;

  const releaseLease = acquireManagedAgentLeaseForTest();
  let subscriberNotifications = 0;
  const unsub = subscribeManagedAgentShell(() => {
    if (initialReady) subscriberNotifications += 1;
  });

  try {
    await waitForCondition(() => getManagedAgentSnapshot().loaded, 2_000, 'benchmark initial load');
    await sleep(30);
    initialReady = true;

    // 10 simulated tab switches spaced 2.5s apart while SSE stays healthy via : ping
    for (let i = 0; i < 10; i += 1) {
      fakeNow += CLIENT_WAKE_COOLDOWN_MS + 500;
      mock.sseStreams[0]?.pushPing();
      await sleep(5);
      shims.dispatchDocument('visibilitychange');
      shims.dispatchWindow('focus');
      await sleep(10);
    }
    await sleep(30);

    // Baseline: 10 tab switches * 2 wake events * 3 endpoints = 60 requests and 60 store snapshot notifications
    const benchmark = {
      simulatedTabSwitches: 10,
      hubRequests: { baseline: 60, postFix: wakeHubRequests },
      subscriberNotifications: { baseline: 60, postFix: subscriberNotifications },
    };
    console.info('[managed-agent wake benchmark]', JSON.stringify(benchmark));

    assert.equal(benchmark.hubRequests.postFix, 30, 'Post-fix should cut 10 spaced tab switches from 60 to 30 requests (50% reduction)');
    assert.equal(benchmark.subscriberNotifications.postFix, 0, 'Unchanged payloads across 10 tab switches must emit 0 subscriber notifications');
  } finally {
    unsub();
    mock.closeStreams();
    releaseLease();
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    shims.restore();
    resetManagedAgentStoreForTest();
  }
});
