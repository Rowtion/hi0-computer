import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HUB_FETCH_TIMEOUT_MS,
  hubFetch,
  setMcpViewerTokenForTest,
} from '../src/lib/hub-auth';

function withEventLoopKeepAlive<T>(fn: () => Promise<T>, maxMs = 1_000): Promise<T> {
  const keepAlive = setTimeout(() => {}, maxMs);
  return fn().finally(() => clearTimeout(keepAlive));
}

test('hubFetch attaches default 15,000 ms timeout and aborts when stalled', async () => {
  setMcpViewerTokenForTest(null);
  const originalTimeout = AbortSignal.timeout;
  const requestedTimeouts: number[] = [];

  // Spy on AbortSignal.timeout and map the default 15_000 ms to 25 ms so the test runs fast
  // while verifying the exact default duration requested.
  (AbortSignal as unknown as { timeout: typeof AbortSignal.timeout }).timeout = (ms: number) => {
    requestedTimeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms === DEFAULT_HUB_FETCH_TIMEOUT_MS ? 25 : ms);
  };

  try {
    let seenInit: RequestInit | undefined;
    const stallingFetch: typeof fetch = (_input, init) => {
      seenInit = init;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('Aborted'));
        });
      });
    };

    await withEventLoopKeepAlive(() =>
      assert.rejects(
        () => hubFetch('/api/status', undefined, stallingFetch),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.name, 'TimeoutError');
          return true;
        },
      ),
    );

    assert.deepEqual(requestedTimeouts, [15_000]);
    assert.ok(seenInit?.signal instanceof AbortSignal);
    assert.equal(seenInit?.signal?.aborted, true);
  } finally {
    (AbortSignal as unknown as { timeout: typeof AbortSignal.timeout }).timeout = originalTimeout;
  }
});

test('hubFetch honors custom timeoutMs and strips timeoutMs from forwarded RequestInit', async () => {
  setMcpViewerTokenForTest('viewer-tok-custom');
  try {
    let seenInit: Record<string, unknown> | undefined;
    const stallingFetch: typeof fetch = (_input, init) => {
      seenInit = init as Record<string, unknown> | undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('Aborted'));
        });
      });
    };

    const start = Date.now();
    await withEventLoopKeepAlive(() =>
      assert.rejects(
        () => hubFetch('/api/health', { cache: 'no-store', timeoutMs: 30 }, stallingFetch),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.name, 'TimeoutError');
          return true;
        },
      ),
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1_000, `Expected quick custom timeout, got ${elapsed}ms`);
    assert.equal('timeoutMs' in (seenInit ?? {}), false);
    const headers = new Headers(seenInit?.headers as HeadersInit);
    assert.equal(headers.get('X-Hi0-Viewer-Token'), 'viewer-tok-custom');
  } finally {
    setMcpViewerTokenForTest(null);
  }
});

test('hubFetch respects caller AbortSignal via AbortSignal.any and fallback controller', async () => {
  const runCase = async () => {
    const caller = new AbortController();
    const stallingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('Aborted'));
        });
      });

    const pending = hubFetch(
      '/api/status',
      { signal: caller.signal, timeoutMs: 5_000 },
      stallingFetch,
    );
    caller.abort(new Error('caller-cancelled'));
    await assert.rejects(() => pending, /caller-cancelled/);
  };

  // 1. Native AbortSignal.any path
  await runCase();

  // 2. Fallback AbortController path when AbortSignal.any is absent
  const originalAny = AbortSignal.any;
  (AbortSignal as unknown as { any: undefined }).any = undefined;
  try {
    await runCase();

    // Also verify timeout still fires on the fallback path when caller does not abort
    const caller = new AbortController();
    const stallingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('Aborted'));
        });
      });
    await withEventLoopKeepAlive(() =>
      assert.rejects(
        () => hubFetch('/api/status', { signal: caller.signal, timeoutMs: 25 }, stallingFetch),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.name, 'TimeoutError');
          return true;
        },
      ),
    );
  } finally {
    (AbortSignal as unknown as { any: typeof AbortSignal.any }).any = originalAny;
  }
});

test('hubFetch skips timeout automatically on SSE streams and on explicit timeoutMs: null', async () => {
  const seenSignals: Array<AbortSignal | null | undefined> = [];
  const mockFetch: typeof fetch = async (_input, init) => {
    seenSignals.push(init?.signal);
    return new Response('ok', { status: 200 });
  };

  const caller = new AbortController();

  // Auto opt-out via Accept: text/event-stream (plain object header)
  await hubFetch(
    '/api/managed/events',
    { headers: { Accept: 'text/event-stream' }, signal: caller.signal },
    mockFetch,
  );
  assert.equal(seenSignals[0], caller.signal, 'SSE request should forward caller signal directly without timeout wrapper');

  // Auto opt-out via Accept: text/event-stream without caller signal
  await hubFetch(
    '/api/managed/events',
    { headers: new Headers({ accept: 'text/event-stream, */*' }) },
    mockFetch,
  );
  assert.equal(seenSignals[1], undefined, 'SSE request without caller signal should have no timeout signal');

  // Explicit opt-out via timeoutMs: null
  await hubFetch('/api/custom-stream', { timeoutMs: null, signal: caller.signal }, mockFetch);
  assert.equal(seenSignals[2], caller.signal);

  // Explicit opt-out via timeoutMs: 0
  await hubFetch('/api/custom-stream', { timeoutMs: 0 }, mockFetch);
  assert.equal(seenSignals[3], undefined);
});
