import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  attachStreamIdleTimeoutOverride,
  createResilientFetch,
  ensureResilientFetch,
  getStreamIdleWatchdogTimeoutMs,
  isResilientFetch,
  isStreamWatchedWithIdleWatchdog,
  LlmFetchTimeoutError,
  parseRetryAfterMs,
  sanitizeUrlForLog,
  wrapStreamWithIdleWatchdog,
  type ResilientFetchDiagnosticEvent,
} from '../src/resilient-fetch.js';

/** Keeps the Node event loop alive while synthetic mock promises wait on `.unref()`'d timers. */
async function withKeepAlive<T>(fn: () => Promise<T>): Promise<T> {
  const keepAlive = setInterval(() => {}, 50);
  try {
    return await fn();
  } finally {
    clearInterval(keepAlive);
  }
}

describe('resilient-fetch wrapper + stream idle watchdog', () => {
  it('retries HTTP 429 with numeric and HTTP-date Retry-After headers capped by maxBackoffMs and succeeds on HTTP 200', async () => {
    const fixedNow = Date.UTC(2026, 11, 24, 12, 0, 0);
    const sleeps: number[] = [];
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let attempts = 0;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'retry-after': '2' },
          });
        }
        if (attempts === 2) {
          // HTTP-date 30s in the future -> capped to maxBackoffMs (5_000)
          const futureDate = new Date(fixedNow + 30_000).toUTCString();
          return new Response('rate limited again', {
            status: 429,
            headers: { 'retry-after': futureDate },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      {
        maxRetries: 3,
        maxBackoffMs: 5_000,
        now: () => fixedNow,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    const res = await resilient('https://api.example.com/v1/chat?key=super-secret-key', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-secret-token' },
      body: JSON.stringify({ prompt: 'secret user prompt' }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(attempts, 3);
    assert.deepEqual(sleeps, [2_000, 5_000]);
    assert.equal(diagnostics.length, 2);
    assert.equal(diagnostics[0]?.type, 'retry');
    assert.equal(diagnostics[0]?.url, 'https://api.example.com/v1/chat');
    // Ensure diagnostic events never leak query-string API keys, bearer tokens, or prompt text.
    const serialized = JSON.stringify(diagnostics);
    assert.equal(serialized.includes('super-secret-key'), false);
    assert.equal(serialized.includes('sk-secret-token'), false);
    assert.equal(serialized.includes('secret user prompt'), false);
  });

  it('retries HTTP 503 and transient network errors with deterministic exponential backoff + jitter until HTTP 200', async () => {
    const sleeps: number[] = [];
    let attempts = 0;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('service unavailable', { status: 503 });
        }
        if (attempts === 2) {
          const netErr = new Error('socket hang up') as Error & { code?: string };
          netErr.code = 'ECONNRESET';
          throw netErr;
        }
        if (attempts === 3) {
          throw new TypeError('fetch failed');
        }
        return new Response('recovered', { status: 200 });
      },
      {
        maxRetries: 3,
        initialBackoffMs: 100,
        maxBackoffMs: 1_000,
        random: () => 0.5, // multiplier = 0.75 + 0.5 * 0.5 = 1.0x
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );

    const res = await resilient('https://api.example.com/v1/messages', {
      method: 'POST',
      body: '{}',
    });

    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'recovered');
    assert.equal(attempts, 4);
    assert.deepEqual(sleeps, [100, 200, 400]);
  });

  it('returns HTTP 400, 401, 403, 404, and 422 immediately without retrying', async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      let attempts = 0;
      const resilient = createResilientFetch(
        async () => {
          attempts += 1;
          return new Response(JSON.stringify({ status }), { status });
        },
        {
          maxRetries: 3,
          sleep: async () => {
            throw new Error('sleep must not be called for non-retryable status');
          },
        },
      );

      const res = await resilient('https://api.example.com/v1/chat', {
        method: 'POST',
        body: '{}',
      });
      assert.equal(res.status, status);
      assert.equal(attempts, 1);
    }
  });

  it('aborts requests exceeding headerTimeoutMs, retries up to limit, and throws typed LlmFetchTimeoutError', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let attempts = 0;
    let abortedSignals = 0;

    const resilient = createResilientFetch(
      async (_input: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedSignals += 1;
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
      },
      {
        headerTimeoutMs: 25,
        maxRetries: 2,
        sleep: async () => {},
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    await withKeepAlive(() =>
      assert.rejects(
        () => resilient('https://api.example.com/v1/slow', { method: 'POST', body: '{}' }),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'header');
          assert.equal(err.code, 'LLM_FETCH_HEADER_TIMEOUT');
          assert.equal(err.timeoutMs, 25);
          return true;
        },
      ),
    );

    assert.equal(attempts, 3);
    assert.equal(abortedSignals, 3);
    assert.equal(
      diagnostics.filter((d) => d.type === 'header_timeout').length,
      3,
    );
    assert.equal(diagnostics.filter((d) => d.type === 'retry').length, 2);
  });

  it('aborts immediately on caller AbortSignal during in-flight fetch without retrying', async () => {
    const controller = new AbortController();
    let attempts = 0;
    let observedAbort = false;

    const resilient = createResilientFetch(
      async (_input: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              observedAbort = true;
              reject(init.signal?.reason ?? new Error('caller aborted'));
            },
            { once: true },
          );
          setTimeout(() => controller.abort(new Error('user_cancelled_inflight')), 15);
        });
      },
      {
        headerTimeoutMs: 5_000,
        maxRetries: 3,
        sleep: async () => {
          throw new Error('must not sleep after caller abort');
        },
      },
    );

    await assert.rejects(
      () =>
        resilient('https://api.example.com/v1/chat', {
          method: 'POST',
          body: '{}',
          signal: controller.signal,
        }),
      /user_cancelled_inflight/,
    );
    assert.equal(attempts, 1);
    assert.equal(observedAbort, true);
  });

  it('aborts immediately on caller AbortSignal during retry backoff sleep without triggering another retry', async () => {
    const controller = new AbortController();
    let attempts = 0;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        return new Response('overloaded', {
          status: 503,
          headers: { 'retry-after': '10' },
        });
      },
      {
        maxRetries: 3,
        maxBackoffMs: 10_000,
      },
    );

    const startedAt = Date.now();
    setTimeout(() => controller.abort(new Error('user_cancelled_backoff')), 25);

    await assert.rejects(
      () =>
        resilient('https://api.example.com/v1/chat', {
          method: 'POST',
          body: '{}',
          signal: controller.signal,
        }),
      /user_cancelled_backoff/,
    );

    const elapsedMs = Date.now() - startedAt;
    assert.equal(attempts, 1);
    assert.ok(elapsedMs < 1_000, `Expected immediate abort during backoff, took ${elapsedMs}ms`);
  });

  it('enforces per-chunk stream idle watchdog on general streaming responses and never retries after HTTP 200', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let attempts = 0;
    let upstreamCancelled = false;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"chunk":1}\n\n'));
            // Stall forever after first chunk.
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
      {
        maxRetries: 3,
        streamIdleTimeoutMs: 40,
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    const res = await resilient('https://api.example.com/v1/stream', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.ok(res.body);

    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    assert.equal(new TextDecoder().decode(first.value), 'data: {"chunk":1}\n\n');

    await withKeepAlive(() =>
      assert.rejects(
        () => reader.read(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.code, 'LLM_FETCH_STREAM_IDLE_TIMEOUT');
          assert.equal(err.timeoutMs, 40);
          return true;
        },
      ),
    );

    assert.equal(attempts, 1, 'Must never retry after HTTP 200 headers were returned');
    assert.equal(upstreamCancelled, true, 'Idle watchdog must cancel stalled upstream reader');
    assert.equal(
      diagnostics.some((d) => d.type === 'stream_idle_timeout'),
      true,
    );
  });

  it('prevents double-wrapping via ensureResilientFetch and exposes parseRetryAfterMs/sanitizeUrlForLog helpers', () => {
    const base = async () => new Response('ok', { status: 200 });
    const wrapped = createResilientFetch(base);
    assert.equal(isResilientFetch(base), false);
    assert.equal(isResilientFetch(wrapped), true);
    assert.equal(ensureResilientFetch(wrapped), wrapped);

    assert.equal(
      sanitizeUrlForLog('https://generativelanguage.googleapis.com/v1beta/interactions?key=AIzaSecret'),
      'https://generativelanguage.googleapis.com/v1beta/interactions',
    );
    assert.equal(parseRetryAfterMs('3', 1_000, 10_000), 3_000);
    assert.equal(parseRetryAfterMs('30', 1_000, 10_000), 10_000);
    assert.equal(parseRetryAfterMs('invalid-date', 1_000, 10_000), null);
  });

  it('enforces stream idle watchdog on stalled HTTP 400 error bodies and cancels the upstream reader', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let attempts = 0;
    let upstreamCancelled = false;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        const stalledErrorBody = new ReadableStream<Uint8Array>({
          start() {
            // Headers sent with HTTP 400, then upstream stalls forever before sending body.
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(stalledErrorBody, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      },
      {
        maxRetries: 3,
        streamIdleTimeoutMs: 40,
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    const res = await resilient('https://api.example.com/v1/messages?key=secret', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 400);

    await withKeepAlive(() =>
      assert.rejects(
        () => res.text(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.code, 'LLM_FETCH_STREAM_IDLE_TIMEOUT');
          assert.equal(err.timeoutMs, 40);
          return true;
        },
      ),
    );

    assert.equal(attempts, 1);
    assert.equal(upstreamCancelled, true);
    assert.equal(
      diagnostics.some(
        (d) =>
          d.type === 'stream_idle_timeout' &&
          d.url === 'https://api.example.com/v1/messages',
      ),
      true,
    );
  });

  it('enforces stream idle watchdog on stalled exhausted HTTP 503 error bodies and cancels the upstream reader', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let attempts = 0;
    let finalUpstreamCancelled = false;

    const resilient = createResilientFetch(
      async () => {
        attempts += 1;
        const isFinalAttempt = attempts === 3;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (!isFinalAttempt) {
              controller.enqueue(new TextEncoder().encode('overloaded'));
              controller.close();
            }
            // Final attempt stalls indefinitely after sending HTTP 503 headers.
          },
          cancel() {
            if (isFinalAttempt) {
              finalUpstreamCancelled = true;
            }
          },
        });
        return new Response(body, {
          status: 503,
          headers: { 'content-type': 'text/plain' },
        });
      },
      {
        maxRetries: 2,
        streamIdleTimeoutMs: 40,
        sleep: async () => {},
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    const res = await resilient('https://api.example.com/v1/messages', {
      method: 'POST',
      body: '{}',
    });
    assert.equal(res.status, 503);
    assert.equal(attempts, 3);

    await withKeepAlive(() =>
      assert.rejects(
        () => res.text(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.code, 'LLM_FETCH_STREAM_IDLE_TIMEOUT');
          return true;
        },
      ),
    );

    assert.equal(finalUpstreamCancelled, true);
    assert.equal(
      diagnostics.some((d) => d.type === 'stream_idle_timeout'),
      true,
    );
  });

  it('forwards caller AbortSignal while reading a non-200 error response body and cancels upstream', async () => {
    const controller = new AbortController();
    let upstreamCancelled = false;
    let upstreamAborted = false;

    const resilient = createResilientFetch(
      async (_input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            upstreamAborted = true;
          },
          { once: true },
        );
        const body = new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new TextEncoder().encode('{"error":'));
            // Stall waiting for remainder of error body.
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(body, {
          status: 422,
          headers: { 'content-type': 'application/json' },
        });
      },
      {
        streamIdleTimeoutMs: 5_000,
      },
    );

    const res = await resilient('https://api.example.com/v1/messages', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });
    assert.equal(res.status, 422);

    setTimeout(() => controller.abort(new Error('caller_cancelled_error_body')), 20);

    await assert.rejects(() => res.text(), /caller_cancelled_error_body/);
    assert.equal(upstreamCancelled, true);
    assert.equal(upstreamAborted, true);
  });

  it('brands streams returned by wrapStreamWithIdleWatchdog and supports per-request timeout overrides', async () => {
    const rawStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hello'));
        controller.close();
      },
    });
    assert.equal(isStreamWatchedWithIdleWatchdog(rawStream), false);
    assert.equal(getStreamIdleWatchdogTimeoutMs(rawStream), null);

    const watched = wrapStreamWithIdleWatchdog(rawStream, { idleTimeoutMs: 12_345 });
    assert.equal(isStreamWatchedWithIdleWatchdog(watched), true);
    assert.equal(getStreamIdleWatchdogTimeoutMs(watched), 12_345);
    assert.equal(await new Response(watched).text(), 'hello');

    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    const resilient = createResilientFetch(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('first'));
              // Stall indefinitely after first chunk.
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      {
        streamIdleTimeoutMs: 30_000,
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
    );

    const overriddenRes = await resilient(
      'https://api.example.com/v1/messages',
      attachStreamIdleTimeoutOverride({ method: 'POST', body: '{}' }, 35),
    );
    assert.ok(overriddenRes.body);
    assert.equal(isStreamWatchedWithIdleWatchdog(overriddenRes.body), true);
    assert.equal(getStreamIdleWatchdogTimeoutMs(overriddenRes.body), 35);

    const reader = overriddenRes.body.getReader();
    assert.equal((await reader.read()).done, false);

    await withKeepAlive(() =>
      assert.rejects(
        () => reader.read(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.timeoutMs, 35);
          return true;
        },
      ),
    );
    assert.equal(
      diagnostics.filter((d) => d.type === 'stream_idle_timeout').length,
      1,
    );
  });
});
