import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeLiveCredentialFingerprint,
  GeminiLiveTransport,
  LivePreconnectPool,
} from '../src/index.js';

describe('LivePreconnectPool coalescing & ticket-first prepareWebRtcInteraction', () => {
  it('coalesces concurrent ensureWarm() calls for the same generation into one probe without aborting', async () => {
    let nowMs = 1_000;
    let probeCount = 0;
    let abortedCount = 0;
    const resolvers: Array<() => void> = [];

    const pool = new LivePreconnectPool({
      maxPreconnectAgeMs: 10_000,
      now: () => nowMs,
      warmEndpoint: (signal) => {
        probeCount += 1;
        signal.addEventListener('abort', () => {
          abortedCount += 1;
        });
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    try {
      const p1 = pool.ensureWarm();
      const p2 = pool.ensureWarm();
      const p3 = pool.ensureWarm();

      assert.equal(probeCount, 1, 'Concurrent ensureWarm() calls must share one active probe');
      assert.equal(abortedCount, 0, 'Coalesced ensureWarm() must never abort the active probe');
      assert.equal(resolvers.length, 1, 'First probe should be in flight');

      resolvers[0]?.();
      const results = await Promise.all([p1, p2, p3]);
      assert.deepEqual(results, [true, true, true]);
      assert.equal(abortedCount, 0);

      // Subsequent call within maxPreconnectAgeMs returns false with no new probe
      nowMs += 2_000;
      assert.equal(await pool.ensureWarm(), false);
      assert.equal(probeCount, 1);
    } finally {
      pool.dispose();
    }
  });

  it('aborts in-flight probe on invalidateAll() and allows a fresh probe for the new generation', async () => {
    let nowMs = 5_000;
    let probeCount = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];

    const pool = new LivePreconnectPool({
      maxPreconnectAgeMs: 10_000,
      now: () => nowMs,
      warmEndpoint: (signal) => {
        probeCount += 1;
        signals.push(signal);
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    try {
      const p1 = pool.ensureWarm();
      const p2 = pool.ensureWarm();
      assert.equal(probeCount, 1);
      assert.equal(signals[0]?.aborted, false);

      pool.invalidateAll();
      assert.equal(signals[0]?.aborted, true, 'invalidateAll() must abort active probe');

      // Start a fresh probe immediately for the new generation while old promise is still settling
      const p3 = pool.ensureWarm();
      assert.equal(probeCount, 2, 'Fresh probe must start after invalidateAll()');
      assert.equal(signals[1]?.aborted, false);

      // Resolve old probe first -> must return false and not affect new generation
      resolvers[0]?.();
      assert.deepEqual(await Promise.all([p1, p2]), [false, false]);

      // Resolve new probe -> must succeed
      resolvers[1]?.();
      assert.equal(await p3, true);
    } finally {
      pool.dispose();
    }
  });

  it('aborts in-flight probe and clears reference on stopRotation()', async () => {
    let probeCount = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];

    const pool = new LivePreconnectPool({
      maxPreconnectAgeMs: 10_000,
      warmEndpoint: (signal) => {
        probeCount += 1;
        signals.push(signal);
        return new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    try {
      pool.startRotation();
      const joined = pool.ensureWarm();
      assert.equal(probeCount, 1, 'startRotation() + ensureWarm() must coalesce into one probe');
      assert.equal(signals[0]?.aborted, false);

      pool.stopRotation();
      assert.equal(signals[0]?.aborted, true, 'stopRotation() must abort active probe');
      resolvers[0]?.();
      assert.equal(await joined, false);

      // Subsequent ensureWarm() must start a fresh probe cleanly
      const next = pool.ensureWarm();
      assert.equal(probeCount, 2);
      resolvers[1]?.();
      assert.equal(await next, true);
    } finally {
      pool.dispose();
    }
  });

  it('prepareWebRtcInteraction() skips getSnapshot and getStageExtras on prewarmed ticket hit', async () => {
    let fetchCalls = 0;
    let snapshotCalls = 0;
    let overrideExtrasCalls = 0;
    let bridgeExtrasCalls = 0;

    const apiKey = 'AIzaSyTicketFastPathKey_01';
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';

    const pool = new LivePreconnectPool();
    pool.storeTicket({
      interactionId: 'int_fast_hit_1',
      model: 'gemini-live-1',
      voice: 'Fola',
      sessionId: 'sess_fast',
      credentialFingerprint: computeLiveCredentialFingerprint(apiKey, baseUrl),
    });

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      preconnectPool: pool,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ id: 'int_unexpected', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      resolveCredentials: () => ({ apiKey, baseUrl }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_fast',
          action: 'dispatched',
          status: 'ok',
        }),
        stopWorker: async () => ({ stopped: false, sessionId: 'sess_fast', status: 'idle' }),
        getStageExtras: async () => {
          bridgeExtrasCalls += 1;
          return { userContextBlock: 'should-not-run' };
        },
      },
    });

    try {
      const prepared = await transport.prepareWebRtcInteraction(
        {
          sessionId: 'sess_fast',
          voiceName: 'Fola',
          getStageExtras: async () => {
            overrideExtrasCalls += 1;
            return { userContextBlock: 'override-should-not-run' };
          },
        },
        () => {
          snapshotCalls += 1;
          return { sessionId: 'sess_fast', isRunning: false, recentMessages: [] };
        },
      );

      assert.equal(prepared.interactionId, 'int_fast_hit_1');
      assert.equal(fetchCalls, 0, 'Ticket hit must skip POST /interactions');
      assert.equal(snapshotCalls, 0, 'Ticket hit must not invoke getSnapshot');
      assert.equal(overrideExtrasCalls, 0, 'Ticket hit must not invoke override getStageExtras');
      assert.equal(bridgeExtrasCalls, 0, 'Ticket hit must not invoke workerBridge.getStageExtras');
    } finally {
      pool.dispose();
      await transport.detach();
    }
  });

  it('prepareWebRtcInteraction() bounds slow getSnapshot and getStageExtras under connectMetadataTimeoutMs on ticket miss', async () => {
    let fetchCalls = 0;
    let snapshotCalls = 0;
    let extrasCalls = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const pool = new LivePreconnectPool();
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      preconnectPool: pool,
      connectMetadataTimeoutMs: 60,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ id: 'int_cold_created_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      resolveCredentials: () => ({
        apiKey: 'AIzaSyColdMissTimeoutKey_01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_cold',
          action: 'dispatched',
          status: 'ok',
        }),
        stopWorker: async () => ({ stopped: false, sessionId: 'sess_cold', status: 'idle' }),
        getStageExtras: () => {
          extrasCalls += 1;
          return new Promise((resolve) => {
            const t = setTimeout(() => resolve({ userContextBlock: 'too-late' }), 5_000);
            t.unref?.();
            timers.push(t);
          });
        },
      },
    });

    try {
      const startedAt = Date.now();
      const prepared = await transport.prepareWebRtcInteraction(
        { sessionId: 'sess_cold', voiceName: 'Fola' },
        () => {
          snapshotCalls += 1;
          return new Promise((resolve) => {
            const t = setTimeout(
              () => resolve({ sessionId: 'sess_cold', isRunning: false, recentMessages: [] }),
              5_000,
            );
            t.unref?.();
            timers.push(t);
          });
        },
      );
      const elapsedMs = Date.now() - startedAt;

      assert.equal(prepared.interactionId, 'int_cold_created_1');
      assert.equal(snapshotCalls, 1, 'Cold miss must call getSnapshot');
      assert.equal(extrasCalls, 1, 'Cold miss must call getStageExtras');
      assert.equal(fetchCalls, 1, 'Cold miss must still create upstream interaction');
      assert.ok(
        elapsedMs < 1_000,
        `Expected metadata fetch to be bounded by connectMetadataTimeoutMs (60ms), took ${elapsedMs}ms`,
      );
    } finally {
      for (const t of timers) clearTimeout(t);
      pool.dispose();
      await transport.detach();
    }
  });

  it('prepareWebRtcInteraction() aborts before consuming a ticket when signal is already aborted', async () => {
    const apiKey = 'AIzaSyAbortedTicketKey_01';
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';

    const pool = new LivePreconnectPool();
    pool.storeTicket({
      interactionId: 'int_keep_me',
      model: 'gemini-live-1',
      voice: 'Fola',
      sessionId: 'sess_abort',
      credentialFingerprint: computeLiveCredentialFingerprint(apiKey, baseUrl),
    });

    const controller = new AbortController();
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      preconnectPool: pool,
      resolveCredentials: async () => {
        controller.abort();
        return { apiKey, baseUrl };
      },
    });

    try {
      await assert.rejects(
        transport.prepareWebRtcInteraction(
          { sessionId: 'sess_abort', voiceName: 'Fola', signal: controller.signal },
          () => ({ sessionId: 'sess_abort', isRunning: false, recentMessages: [] }),
        ),
        /aborted/i,
      );

      const remaining = pool.takeTicket({
        sessionId: 'sess_abort',
        model: 'gemini-live-1',
        voice: 'Fola',
        credentialFingerprint: computeLiveCredentialFingerprint(apiKey, baseUrl),
      });
      assert.equal(
        remaining?.interactionId,
        'int_keep_me',
        'Aborted prepareWebRtcInteraction must not consume cached ticket',
      );
    } finally {
      pool.dispose();
      await transport.detach();
    }
  });
});
