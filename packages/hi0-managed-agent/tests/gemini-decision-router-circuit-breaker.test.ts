import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GEMINI_DECISION_FALLBACK_MODEL,
  GEMINI_DECISION_PRIMARY_MODEL,
  GeminiDecisionRouter,
  GOOGLE_ROUTED_FAST_MODEL,
  GOOGLE_ROUTED_FRONTIER_MODEL,
} from '../src/gemini-decision-router.js';

function makeDecisionsResponse(
  answers: Record<string, [number, number]>,
  inputTokens = 120,
): Response {
  const payload = {
    answers: Object.fromEntries(
      Object.entries(answers).map(([key, [noul, confidence]]) => [key, { noul, confidence }]),
    ),
    usage: { total_input_tokens: inputTokens },
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('GeminiDecisionRouter HTTP circuit breaker', () => {
  it('opens 30s cooldown after 3 consecutive HTTP 5xx failures, re-opens on failed probe, and resets cleanly on probe success', async () => {
    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    const statuses: number[] = [500, 502, 503, 503, 200, 502, 503, 200];

    const router = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async () => {
        const status = statuses[fetchCalls] ?? 200;
        fetchCalls += 1;
        if (status >= 500) {
          return new Response(JSON.stringify({ error: { message: 'Internal error' } }), {
            status,
          });
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
      },
    });

    // 1st and 2nd 5xx do not open cooldown yet
    for (let i = 1; i <= 2; i += 1) {
      const res = await router.routeTurn({ apiKey: 'test-key', promptText: `check report ${i}` });
      assert.equal(res.source, 'heuristic_fallback');
      assert.equal(res.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(fetchCalls, i);
    }

    // 3rd consecutive 5xx opens 30s cooldown
    const fail3 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 3' });
    assert.equal(fail3.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 3);

    // During 30s cooldown -> 0 network calls
    fakeNow += 29_999;
    const cooled1 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 4' });
    assert.equal(cooled1.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 3);

    // Cooldown expires -> half-open probe fails with 503 -> immediately re-opens 30s cooldown
    fakeNow += 1;
    const failedProbe = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'check report 5',
    });
    assert.equal(failedProbe.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 4);

    fakeNow += 15_000;
    const cooled2 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 6' });
    assert.equal(cooled2.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 4);

    // Second cooldown expires -> half-open probe succeeds -> resets health completely
    fakeNow += 15_000;
    const recovered = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'check report 7',
    });
    assert.equal(recovered.source, 'decisions_api');
    assert.equal(recovered.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(fetchCalls, 5);

    // After recovery, 2 transient failures must NOT trip cooldown (count was fully reset)
    const afterReset1 = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'check report 8',
    });
    assert.equal(afterReset1.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 6);

    const afterReset2 = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'check report 9',
    });
    assert.equal(afterReset2.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 7);

    // 3rd request still hits network (not in cooldown) and succeeds
    const afterResetOk = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'check report 10',
    });
    assert.equal(afterResetOk.source, 'decisions_api');
    assert.equal(fetchCalls, 8);
  });

  it('opens 30s cooldown after 3 consecutive HTTP 429 responses and recovers after expiry', async () => {
    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    let rateLimited = true;

    const router = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async () => {
        fetchCalls += 1;
        if (rateLimited) {
          return new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
            status: 429,
          });
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
      },
    });

    for (let i = 1; i <= 3; i += 1) {
      const res = await router.routeTurn({ apiKey: 'test-key', promptText: `rate limit ${i}` });
      assert.equal(res.source, 'heuristic_fallback');
      assert.equal(fetchCalls, i);
    }

    fakeNow += 20_000;
    const cooled = await router.routeTurn({ apiKey: 'test-key', promptText: 'rate limit 4' });
    assert.equal(cooled.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 3);

    rateLimited = false;
    fakeNow += 10_000;
    const recovered = await router.routeTurn({ apiKey: 'test-key', promptText: 'rate limit 5' });
    assert.equal(recovered.source, 'decisions_api');
    assert.equal(recovered.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(fetchCalls, 4);
  });

  it('opens 5-minute cooldown immediately on HTTP 401 and 403 and unblocks immediately when apiKey changes', async () => {
    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    let currentStatus = 401;

    const router = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        const headers = new Headers(init?.headers);
        if (headers.get('x-goog-api-key') === 'valid-key') {
          return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
        }
        return new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
          status: currentStatus,
        });
      },
    });

    // Single 401 immediately opens 5-minute cooldown
    const fail401 = await router.routeTurn({ apiKey: 'bad-key-1', promptText: 'check auth 1' });
    assert.equal(fail401.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 1);

    // Still cooled down at 4m 59s with the same invalid key
    fakeNow += 299_999;
    const cooled401 = await router.routeTurn({ apiKey: 'bad-key-1', promptText: 'check auth 2' });
    assert.equal(cooled401.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 1);

    // At 5m, probe runs and fails with 403 -> re-opens 5-minute cooldown
    currentStatus = 403;
    fakeNow += 1;
    const fail403 = await router.routeTurn({ apiKey: 'bad-key-1', promptText: 'check auth 3' });
    assert.equal(fail403.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 2);

    // Same key stays blocked during 5-minute cooldown
    fakeNow += 60_000;
    const cooled403 = await router.routeTurn({ apiKey: 'bad-key-1', promptText: 'check auth 4' });
    assert.equal(cooled403.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 2);

    // Updating apiKey during auth cooldown immediately unblocks and succeeds
    const fixedKey = await router.routeTurn({ apiKey: 'valid-key', promptText: 'check auth 5' });
    assert.equal(fixedKey.source, 'decisions_api');
    assert.equal(fixedKey.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(fetchCalls, 3);
  });

  it('opens 5-minute cooldown immediately on unrouted HTTP 404 without tripping on modelUnsupported 404/400 fallback', async () => {
    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    const attemptedModels: string[] = [];

    // 1. Unrouted 404 ("404 page not found") immediately opens 5-minute cooldown without trying fallback model
    const unroutedRouter = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        attemptedModels.push(String(body.model));
        return new Response('404 page not found', { status: 404 });
      },
    });

    const res404 = await unroutedRouter.routeTurn({
      apiKey: 'test-key',
      promptText: 'check unrouted 1',
    });
    assert.equal(res404.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 1);
    assert.deepEqual(attemptedModels, [GEMINI_DECISION_PRIMARY_MODEL]);

    fakeNow += 299_999;
    const cooled404 = await unroutedRouter.routeTurn({
      apiKey: 'test-key',
      promptText: 'check unrouted 2',
    });
    assert.equal(cooled404.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 1);

    // After 5m cooldown expires, probes again
    fakeNow += 1;
    const probe404 = await unroutedRouter.routeTurn({
      apiKey: 'test-key',
      promptText: 'check unrouted 3',
    });
    assert.equal(probe404.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 2);

    // 2. modelUnsupported 400 and 404 remain exempt from auth_or_config and preserve primary->fallback switching
    const fallbackAttempts: string[] = [];
    const fallbackRouter = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        fallbackAttempts.push(String(body.model));
        if (body.model === GEMINI_DECISION_PRIMARY_MODEL) {
          return new Response(
            JSON.stringify({ error: { message: 'Model gemini-decision-2 is not supported' } }),
            { status: 400 },
          );
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
      },
    });

    const switched = await fallbackRouter.routeTurn({
      apiKey: 'test-key',
      promptText: 'check model fallback',
    });
    assert.equal(switched.source, 'decisions_api');
    assert.equal(switched.decisionModelUsed, GEMINI_DECISION_FALLBACK_MODEL);
    assert.deepEqual(fallbackAttempts, [
      GEMINI_DECISION_PRIMARY_MODEL,
      GEMINI_DECISION_FALLBACK_MODEL,
    ]);
  });

  it('allows only a single concurrent half-open probe and releases half-open state cleanly on caller abort', async () => {
    let fakeNow = 1_700_000_000_000;
    let fetchCalls = 0;
    let resolveProbe: (() => void) | null = null;
    let mode: 'network_error' | 'hold_abortable' | 'ok' = 'network_error';

    const router = new GeminiDecisionRouter({
      now: () => fakeNow,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        if (mode === 'network_error') {
          throw new Error('ECONNREFUSED');
        }
        if (mode === 'hold_abortable') {
          await new Promise<void>((resolve, reject) => {
            resolveProbe = resolve;
            if (init?.signal?.aborted) {
              reject(new Error('Aborted'));
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true,
            });
          });
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
      },
    });

    // 3 non-aborted fetch exceptions open 30s transient cooldown
    for (let i = 1; i <= 3; i += 1) {
      const res = await router.routeTurn({ apiKey: 'test-key', promptText: `net err ${i}` });
      assert.equal(res.source, 'heuristic_fallback');
      assert.equal(fetchCalls, i);
    }

    // Expire cooldown and start a half-open probe that blocks until aborted
    fakeNow += 30_000;
    mode = 'hold_abortable';
    const ac = new AbortController();
    const probePromise = router.routeTurn({
      apiKey: 'test-key',
      promptText: 'half-open probe',
      signal: ac.signal,
    });

    // Concurrent caller while probe is in flight must fall back locally without firing a 2nd probe
    const concurrent = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'concurrent during probe',
    });
    assert.equal(concurrent.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 4);

    // Abort the in-flight probe from caller -> must NOT re-open cooldown
    ac.abort();
    const abortedProbe = await probePromise;
    assert.equal(abortedProbe.source, 'heuristic_fallback');
    assert.equal(typeof resolveProbe, 'function');

    // Next request immediately probes and recovers
    mode = 'ok';
    const recovered = await router.routeTurn({
      apiKey: 'test-key',
      promptText: 'probe after caller abort',
    });
    assert.equal(recovered.source, 'decisions_api');
    assert.equal(recovered.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(fetchCalls, 5);
  });
});
