import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acquireManagedAgentLeaseForTest,
  askManagedSession,
  computeNextRunningTurnPollDelayMs,
  computeSseReconnectDelayMs,
  fetchManagedSessionDetail,
  getManagedAgentSnapshot,
  resetManagedAgentStoreForTest,
  RUNNING_TURN_POLL_INITIAL_INTERVAL_MS,
  RUNNING_TURN_POLL_MAX_INTERVAL_MS,
  RUNNING_TURN_POLL_SSE_SILENCE_MS,
  sendManagedPrompt,
  shouldPollRunningTurn,
  shouldRefetchSessionOnTerminalEvent,
  SSE_RECONNECT_INITIAL_MS,
  SSE_STALL_TIMEOUT_MS,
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
