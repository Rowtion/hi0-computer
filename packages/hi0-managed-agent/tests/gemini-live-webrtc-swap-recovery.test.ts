import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  GeminiLiveTransport,
  type ManagedDuplexAudioEvent,
  type ManagedLiveExecutionSnapshot,
} from '../src/index.ts';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeSnapshot(sessionId: string): ManagedLiveExecutionSnapshot {
  return {
    sessionId,
    sessionTitle: 'WebRTC Swap Recovery Test',
    isRunning: false,
    recentMessages: [],
  };
}

describe('GeminiLiveTransport WebRTC commit-gated epoch advance and swap recovery', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        await fn?.();
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  it('restores connected and drains pendingVoiceSwitch when an active WebRTC voice swap fails with externalEventSender attached', async () => {
    const requestedVoices: string[] = [];
    const renegotiations: Array<{ interactionId: string; voice: string; handshakeEpoch: number }> =
      [];
    let failSecondFetch!: (res: Response) => void;
    let createCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createCount += 1;
      const seq = createCount;
      const body = JSON.parse(String(init.body ?? '{}')) as {
        generation_config?: { speech_config?: Array<{ voice?: string }> };
      };
      requestedVoices.push(body.generation_config?.speech_config?.[0]?.voice ?? '');

      if (seq === 2) {
        return await new Promise<Response>((resolve) => {
          failSecondFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ id: `int_voice_recover_${seq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeVoiceFailDrain',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) =>
        renegotiations.push({
          interactionId: payload.interactionId,
          voice: payload.voice,
          handshakeEpoch: payload.handshakeEpoch,
        }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_voice_fail_drain', voiceName: 'Aoede' },
      () => makeSnapshot('sess_voice_fail_drain'),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });
    assert.equal(transport.currentWebRtcHandshakeEpoch, 1);

    // Start first voice switch ('Puck') which hangs in staging
    const puckPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => requestedVoices.length === 2, 1_500, 'Puck fetch started');
    assert.equal(transport.state, 'reconnecting');
    assert.equal(
      transport.currentWebRtcHandshakeEpoch,
      1,
      'Epoch must not advance before atomic commit',
    );

    // Queue overlapping second voice switch ('Fenrir') into pendingVoiceSwitch
    const fenrirQueued = await transport.switchVoice('Fenrir', { announce: false });
    assert.equal(fenrirQueued, true);
    assert.equal(requestedVoices.length, 2, 'Fenrir must stay queued in pendingVoiceSwitch');

    // Fail Puck staging with a transient 500 error while DataChannel remains attached
    failSecondFetch(
      new Response(JSON.stringify({ error: { message: 'upstream transient 500' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );

    assert.equal(await puckPromise, false, 'Failed Puck swap must resolve false');
    assert.ok(
      events.some((ev) => ev.type === 'audio.error'),
      'Voice switch failure must still emit audio.error',
    );

    // Queued Fenrir voice switch must immediately drain and execute
    await waitForCondition(
      () => renegotiations.length === 1,
      1_500,
      'queued Fenrir voice switch drained and renegotiated after Puck failure',
    );
    assert.deepEqual(requestedVoices, ['Aoede', 'Puck', 'Fenrir']);
    assert.equal(renegotiations[0]!.interactionId, 'int_voice_recover_3');
    assert.equal(renegotiations[0]!.voice, 'Fenrir');
    assert.equal(renegotiations[0]!.handshakeEpoch, 2);
    assert.equal(transport.currentVoiceName, 'Fenrir');
    assert.equal(transport.currentWebRtcHandshakeEpoch, 2);
    assert.equal(
      events.some((ev) => ev.type === 'audio.closed'),
      false,
      'Session must not close when externalEventSender remains attached',
    );
  });

  it('transitions to closed without audio.error when a detached bootstrap-exit swap fails with externalEventSender === null', async () => {
    let resolveSecondFetch!: (res: Response) => void;
    let createCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createCount += 1;
      const seq = createCount;
      if (seq === 2) {
        return await new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ id: `int_boot_detach_${seq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeDetachedBootstrapFail',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_boot_detach', voiceName: 'Aoede' },
      () => makeSnapshot('sess_boot_detach'),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });
    assert.equal(transport.state, 'connected');

    // Start background bootstrap-exit swap
    const exitPromise = transport.exitBootstrapMode();
    await waitForCondition(() => createCount === 2, 1_500, 'bootstrap-exit staging started');

    // DataChannel detaches mid-staging -> externalEventSender becomes null and state becomes connecting
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(transport.state, 'connecting');

    // Fail the staging request
    resolveSecondFetch(
      new Response(JSON.stringify({ error: { message: 'upstream 503 unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );

    assert.equal(await exitPromise, false);
    assert.equal(
      transport.state,
      'closed',
      'Detached bootstrap-exit failure must transition to closed instead of wedging in connecting',
    );
    assert.equal(
      events.some((ev) => ev.type === 'audio.error'),
      false,
      'Silent background bootstrap-exit failure must not emit audio.error',
    );
    const closedEvent = events.find((ev) => ev.type === 'audio.closed');
    assert.ok(closedEvent && closedEvent.type === 'audio.closed');
    assert.equal(closedEvent.closeKind, 'abnormal');
    assert.equal(closedEvent.code, 1011);
    assert.equal(transport.currentWebRtcHandshakeEpoch, 1);
  });

  it('preserves currentWebRtcHandshakeEpoch across pre-staging and post-staging bootstrap-exit deferrals and stays aligned with hub epoch sync', async () => {
    let releaseDeferredFetch: (() => void) | null = null;
    let createCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createCount += 1;
      const seq = createCount;
      if (seq === 2) {
        await new Promise<void>((resolve) => {
          releaseDeferredFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ id: `int_boot_defer_${seq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiations: Array<{ interactionId: string; handshakeEpoch: number }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBootstrapDeferEpoch',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) =>
        renegotiations.push({
          interactionId: payload.interactionId,
          handshakeEpoch: payload.handshakeEpoch,
        }),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_boot_defer_epoch', voiceName: 'Aoede' },
      () => makeSnapshot('sess_boot_defer_epoch'),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });
    assert.equal(transport.currentWebRtcHandshakeEpoch, 1);

    // Start bootstrap exit while idle; while fetch #2 is in flight, model audio starts (post-staging deferral)
    const exitPromise = transport.exitBootstrapMode();
    await waitForCondition(
      () => releaseDeferredFetch !== null,
      1_500,
      'bootstrap-exit fetch #2 in flight',
    );
    assert.equal(transport.currentWebRtcHandshakeEpoch, 1);

    transport.handleExternalUpstreamEvent(
      { event_type: 'output.audio.start', mime_type: 'audio/pcm;rate=24000' },
      { handshakeEpoch: 1, interactionId: 'int_boot_defer_1' },
    );

    releaseDeferredFetch!();
    assert.equal(await exitPromise, true);
    assert.equal(renegotiations.length, 0, 'Must defer renegotiation while model audio is active');
    assert.equal(transport.state, 'connected');
    assert.equal(
      transport.currentWebRtcHandshakeEpoch,
      1,
      'Post-staging bootstrap-exit deferral must leave currentWebRtcHandshakeEpoch unchanged',
    );
    // Simulate hub webrtc.offer epoch sync check: transport epoch matches hub epoch 1 without drift
    assert.equal(transport.syncWebRtcHandshakeEpoch(1), 1);

    // Model stops speaking -> deferred bootstrap-exit swap now runs and commits epoch 2
    transport.handleExternalUpstreamEvent(
      { event_type: 'output.audio.stop' },
      { handshakeEpoch: 1, interactionId: 'int_boot_defer_1' },
    );
    await waitForCondition(
      () => renegotiations.length === 1,
      1_500,
      'deferred bootstrap-exit commits once turn becomes idle',
    );
    assert.equal(renegotiations[0]!.interactionId, 'int_boot_defer_3');
    assert.equal(renegotiations[0]!.handshakeEpoch, 2);
    assert.equal(transport.currentWebRtcHandshakeEpoch, 2);
  });

  it('discards staged swap when external epoch advances during staging and does not cancel an active offer on the newer epoch', async () => {
    let swapFetchSignal: AbortSignal | undefined;
    let releaseSwapFetch!: () => void;
    let releaseOfferFetch!: () => void;
    let offerAborted = false;
    let createCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/interactions') && init?.method === 'POST') {
        createCount += 1;
        const seq = createCount;
        if (seq === 2) {
          swapFetchSignal = init.signal ?? undefined;
          await new Promise<void>((resolve) => {
            releaseSwapFetch = resolve;
          });
        }
        return new Response(JSON.stringify({ id: `int_ext_epoch_${seq}`, status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith(':webrtc') && init?.method === 'POST') {
        init.signal?.addEventListener('abort', () => {
          offerAborted = true;
        });
        await new Promise<void>((resolve) => {
          releaseOfferFetch = resolve;
        });
        return new Response(JSON.stringify({ answer_sdp: 'v=0\r\nanswer-epoch-2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
    };

    const renegotiations: Array<{ interactionId: string; handshakeEpoch: number }> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeExternalEpochGuard',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) =>
        renegotiations.push({
          interactionId: payload.interactionId,
          handshakeEpoch: payload.handshakeEpoch,
        }),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_ext_epoch', voiceName: 'Aoede' },
      () => makeSnapshot('sess_ext_epoch'),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

    // Start a voice switch swap at baseEpoch 1
    const switchPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => Boolean(releaseSwapFetch), 1_500, 'swap fetch #2 started');

    // External webrtc.offer arrives for epoch 2 while swap is still staging
    assert.equal(transport.syncWebRtcHandshakeEpoch(2), 2);
    transport.suspendWebRtcDataChannelBridge();
    assert.equal(
      swapFetchSignal?.aborted,
      true,
      'External epoch sync must abort stale in-flight swap attempt controller',
    );

    const offerPromise = transport.exchangeWebRtcOffer('v=0\r\noffer-epoch-2', 'int_external_2');
    await waitForCondition(() => Boolean(releaseOfferFetch), 1_500, 'epoch 2 offer fetch started');

    // Even if the stale swap fetch resolves late instead of rejecting, it must be discarded
    releaseSwapFetch();
    assert.equal(await switchPromise, false);
    assert.equal(renegotiations.length, 0, 'Stale swap must not emit onWebRtcRenegotiate');
    assert.equal(
      offerAborted,
      false,
      'Stale swap cleanup must not cancel active offer belonging to newer externally synced epoch',
    );

    releaseOfferFetch();
    const answer = await offerPromise;
    assert.equal(answer.interactionId, 'int_external_2');
    assert.equal(answer.answerSdp, 'v=0\r\nanswer-epoch-2');
    assert.equal(transport.currentWebRtcHandshakeEpoch, 2);
  });

  it('coalesces overlapping swaps via per-attempt AbortController without advancing webrtcHandshakeEpoch before commit', async () => {
    let secondSignal: AbortSignal | undefined;
    let releaseThirdFetch!: () => void;
    let createCount = 0;

    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!url.endsWith('/interactions') || init?.method !== 'POST') {
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }
      createCount += 1;
      const seq = createCount;
      if (seq === 2) {
        secondSignal = init.signal ?? undefined;
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'));
          if (secondSignal?.aborted) {
            onAbort();
            return;
          }
          secondSignal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (seq === 3) {
        await new Promise<void>((resolve) => {
          releaseThirdFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ id: `int_coal_epoch_${seq}`, status: 'idle' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const renegotiations: Array<{ interactionId: string; voice: string; handshakeEpoch: number }> =
      [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeCoalesceEpoch',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      onWebRtcRenegotiate: (payload) =>
        renegotiations.push({
          interactionId: payload.interactionId,
          voice: payload.voice,
          handshakeEpoch: payload.handshakeEpoch,
        }),
    });
    cleanups.push(() => transport.detach());

    await transport.prepareWebRtcInteraction(
      { sessionId: 'sess_coal_epoch', voiceName: 'Aoede' },
      () => makeSnapshot('sess_coal_epoch'),
    );
    transport.attachWebRtcDataChannelBridge(() => true, { handshakeEpoch: 1 });

    const exitPromise = transport.exitBootstrapMode();
    await waitForCondition(() => createCount === 2, 1_500, 'bootstrap-exit fetch #2 started');
    assert.equal(transport.currentWebRtcHandshakeEpoch, 1);

    const voicePromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => Boolean(releaseThirdFetch), 1_500, 'coalesced fetch #3 started');
    assert.equal(secondSignal?.aborted, true, 'Superseded swap attempt must be aborted');
    assert.equal(
      transport.currentWebRtcHandshakeEpoch,
      1,
      'Coalescing swaps must not increment webrtcHandshakeEpoch before atomic commit',
    );

    releaseThirdFetch();
    assert.deepEqual(await Promise.all([exitPromise, voicePromise]), [true, true]);
    assert.equal(renegotiations.length, 1);
    assert.equal(renegotiations[0]!.interactionId, 'int_coal_epoch_3');
    assert.equal(renegotiations[0]!.voice, 'Puck');
    assert.equal(
      renegotiations[0]!.handshakeEpoch,
      2,
      'Atomic commit must advance epoch by exactly 1 (from 1 to 2)',
    );
    assert.equal(transport.currentWebRtcHandshakeEpoch, 2);
  });
});
