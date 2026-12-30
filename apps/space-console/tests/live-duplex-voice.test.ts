import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

test('Cold-start SpiritOrbDock AudioContext pre-unlock, handoff, silent-start cleanup, and bootstrap.audio_ready gating work without pre-importing LiveVoiceRuntimeBridge', async () => {
  const { getRegisteredLiveVoiceRuntimeBridge } = await import(
    '../src/managed-agent/live-voice-bridge-registry'
  );
  assert.equal(
    getRegisteredLiveVoiceRuntimeBridge(),
    null,
    'Cold-start test must run before LiveVoiceRuntimeBridge is imported',
  );

  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const { I18nProvider } = await import('../src/i18n');
  const { disposePreUnlockedAudioContext, preUnlockAudioContext } = await import(
    '../src/managed-agent/live-audio-preunlock'
  );

  // Importing and rendering SpiritOrbDock on a cold desktop/onboarding session must not eagerly load LiveVoiceRuntimeBridge
  const noop = () => {};
  renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        session: null,
        streaming: null,
        lastError: null,
        liveVoiceActive: false,
        bootstrapPhase: 'inactive',
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.equal(
    getRegisteredLiveVoiceRuntimeBridge(),
    null,
    'SpiritOrbDock cold render must keep LiveVoiceRuntimeBridge lazy-loaded',
  );

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
  };
  const createDeferred = <T,>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const activeHooks: Array<{ stop: () => void }> = [];

  try {
    // 1. Synchronous pre-unlock helper creates/reuses AudioContext and disposes cleanly
    {
      const created: Array<{
        state: AudioContextState;
        resumeCalls: number;
        closeCalls: number;
        resume: () => Promise<void>;
        close: () => Promise<void>;
      }> = [];
      class MockSyncAudioContext {
        state: AudioContextState = 'suspended';
        resumeCalls = 0;
        closeCalls = 0;
        constructor() {
          created.push(this);
        }
        resume = () => {
          this.resumeCalls += 1;
          this.state = 'running';
          return Promise.resolve();
        };
        close = () => {
          this.closeCalls += 1;
          this.state = 'closed';
          return Promise.resolve();
        };
      }

      (globalThis as { window?: unknown }).window = {
        AudioContext: MockSyncAudioContext,
      };
      const ref: { current: AudioContext | null } = { current: null };
      const first = preUnlockAudioContext(ref);
      assert.ok(first, 'preUnlockAudioContext must create an AudioContext');
      assert.equal(created.length, 1);
      assert.equal(created[0]!.resumeCalls, 1, 'must invoke resume() synchronously');
      assert.equal(ref.current, first);

      const second = preUnlockAudioContext(ref);
      assert.equal(second, first, 'subsequent pre-unlock must reuse the live AudioContext');
      assert.equal(created.length, 1);

      disposePreUnlockedAudioContext(ref);
      assert.equal(ref.current, null);
      assert.equal(created[0]!.closeCalls, 1, 'dispose must close unclaimed AudioContext');
    }

    // 2. End-to-end handoff, silent-start cleanup, and bootstrap.audio_ready gating in useLiveDuplexVoice
    const { shouldSendBootstrapAudioReady } = await import(
      '../src/managed-agent/live-voice-helpers'
    );
    const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

    // Pure gate unit checks for playbackBlocked, silentMode, and audioContextState
    assert.equal(
      shouldSendBootstrapAudioReady({
        bootstrapActive: true,
        transport: 'websocket',
        liveReady: true,
        webrtcReadyToListen: false,
        playbackBlocked: true,
        audioContextState: 'running',
      }),
      false,
      'must not send bootstrap.audio_ready when playbackBlocked is true',
    );
    assert.equal(
      shouldSendBootstrapAudioReady({
        bootstrapActive: true,
        transport: 'websocket',
        liveReady: true,
        webrtcReadyToListen: false,
        playbackBlocked: false,
        silentMode: false,
        audioContextState: 'suspended',
      }),
      false,
      'must not send bootstrap.audio_ready when non-silent WebSocket AudioContext is suspended',
    );
    assert.equal(
      shouldSendBootstrapAudioReady({
        bootstrapActive: true,
        transport: 'websocket',
        liveReady: true,
        webrtcReadyToListen: false,
        playbackBlocked: false,
        silentMode: false,
        audioContextState: null,
      }),
      false,
      'must not send bootstrap.audio_ready when non-silent WebSocket AudioContext is null',
    );
    assert.equal(
      shouldSendBootstrapAudioReady({
        bootstrapActive: true,
        transport: 'websocket',
        liveReady: true,
        webrtcReadyToListen: false,
        playbackBlocked: false,
        silentMode: false,
        audioContextState: 'running',
      }),
      true,
      'must send bootstrap.audio_ready when non-silent WebSocket AudioContext is running and unblocked',
    );
    assert.equal(
      shouldSendBootstrapAudioReady({
        bootstrapActive: true,
        transport: 'websocket',
        liveReady: true,
        webrtcReadyToListen: false,
        playbackBlocked: false,
        silentMode: true,
        audioContextState: null,
      }),
      true,
      'silent WebSocket bootstrap does not require a running AudioContext',
    );

    const setupVoiceHarness = (opts: {
      resumeMode: 'immediate' | 'deferred' | 'blockedUntilGesture';
    }) => {
      const sockets: FakeWs[] = [];
      const audioContexts: FakeAudioCtx[] = [];
      let pendingResume: Deferred<void> | null = null;
      let allowResume = opts.resumeMode === 'immediate';

      class FakeWs {
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;
        readonly url: string;
        binaryType = 'blob';
        readyState = FakeWs.CONNECTING;
        bufferedAmount = 0;
        onopen: (() => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onerror: (() => void) | null = null;
        onclose: ((ev: CloseEvent) => void) | null = null;
        readonly sentJson: Array<Record<string, unknown>> = [];

        constructor(url: string) {
          this.url = url;
          sockets.push(this);
        }
        send(data: string | ArrayBuffer) {
          if (typeof data === 'string') {
            this.sentJson.push(JSON.parse(data) as Record<string, unknown>);
          }
        }
        close() {
          this.readyState = FakeWs.CLOSED;
        }
        emitOpen() {
          this.readyState = FakeWs.OPEN;
          this.onopen?.();
        }
        emitJson(payload: Record<string, unknown>) {
          this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
        }
      }

      class FakeAudioCtx {
        state: AudioContextState = 'suspended';
        sampleRate = 48_000;
        currentTime = 0;
        destination = {};
        onstatechange: (() => void) | null = null;
        resumeCalls = 0;
        closeCalls = 0;
        constructor() {
          audioContexts.push(this);
        }
        resume = () => {
          this.resumeCalls += 1;
          if (opts.resumeMode === 'immediate') {
            this.state = 'running';
            return Promise.resolve();
          }
          if (opts.resumeMode === 'blockedUntilGesture') {
            if (allowResume) {
              this.state = 'running';
            }
            return Promise.resolve();
          }
          if (!pendingResume) {
            pendingResume = createDeferred<void>();
          }
          return pendingResume.promise;
        };
        close = () => {
          this.closeCalls += 1;
          this.state = 'closed';
          return Promise.resolve();
        };
        createGain = () => ({
          gain: { value: 1, setValueAtTime: () => undefined, setTargetAtTime: () => undefined },
          connect: () => undefined,
          disconnect: () => undefined,
        });
        createAnalyser = () => ({
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          connect: () => undefined,
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        });
        createBuffer = (channels: number, length: number, sampleRate: number) => ({
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => new Float32Array(length),
        });
        createBufferSource = () => ({
          buffer: null,
          connect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
          disconnect: () => undefined,
          onended: null as (() => void) | null,
        });
      }

      const storage = new Map<string, string>();
      const fakeLocalStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      };

      (globalThis as { WebSocket?: unknown }).WebSocket = FakeWs;
      (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = () => undefined;
      (globalThis as { document?: unknown }).document = {
        body: { appendChild: () => undefined },
        createElement: () => ({
          autoplay: false,
          playsInline: false,
          muted: false,
          volume: 1,
          srcObject: null,
          style: {},
          setAttribute: () => undefined,
          play: () => Promise.resolve(),
          pause: () => undefined,
          remove: () => undefined,
        }),
      };
      (globalThis as { window?: unknown }).window = {
        location: { origin: 'http://127.0.0.1:17788', search: '' },
        localStorage: fakeLocalStorage,
        AudioContext: FakeAudioCtx,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => undefined,
      };
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: {
          mediaDevices: {
            getUserMedia: () => new Promise(() => undefined),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          },
        },
      });

      const sharedPreUnlockedRef: { current: AudioContext | null } = { current: null };
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function Harness() {
        capturedHook = useLiveDuplexVoice({
          sessionId: null,
          configured: true,
          preUnlockedAudioCtxRef: sharedPreUnlockedRef,
        });
        return null;
      }

      const mountHook = () => {
        renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
        assert.ok(capturedHook, 'expected useLiveDuplexVoice hook to be captured');
        activeHooks.push(capturedHook);
        return capturedHook;
      };

      return {
        sharedPreUnlockedRef,
        mountHook,
        sockets,
        audioContexts,
        allowGestureResume: () => {
          allowResume = true;
        },
        resolveDeferredResume: () => {
          const ctx = audioContexts[0];
          if (ctx) {
            ctx.state = 'running';
          }
          pendingResume?.resolve();
        },
      };
    };

    // 2a. Synchronous pre-unlock before bridge mounts -> handoff into useLiveDuplexVoice.start() with zero duplicate AudioContext
    {
      const env = setupVoiceHarness({ resumeMode: 'immediate' });
      const preUnlocked = preUnlockAudioContext(env.sharedPreUnlockedRef);
      assert.ok(preUnlocked);
      assert.equal(env.audioContexts.length, 1);
      assert.equal(env.audioContexts[0]!.state, 'running');

      const hook = env.mountHook();
      hook.prepareBootstrapAudio();
      assert.equal(
        env.audioContexts.length,
        1,
        'replayed prepareBootstrapAudio must reuse pre-unlocked AudioContext',
      );

      void hook.start(undefined, { bootstrap: true });
      assert.equal(env.sharedPreUnlockedRef.current, null, 'start() must claim preUnlockedAudioCtxRef');
      assert.equal(
        env.audioContexts.length,
        1,
        'start() must adopt handed-off running AudioContext without creating a second context',
      );

      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.emitOpen();
      env.sockets[0]!.emitJson({ type: 'live.ready', transport: 'websocket', outputSampleRateHz: 24_000 });
      const readyMessages = env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready');
      assert.equal(
        readyMessages.length,
        1,
        'running bootstrap AudioContext must send bootstrap.audio_ready exactly once per epoch',
      );
      hook.stop();
    }

    // 2b. Silent bootstrap start after prepareBootstrapAudio closes the pre-unlocked AudioContext cleanly
    {
      const env = setupVoiceHarness({ resumeMode: 'immediate' });
      const hook = env.mountHook();
      hook.prepareBootstrapAudio();
      assert.equal(env.audioContexts.length, 1);
      assert.ok(env.sharedPreUnlockedRef.current);

      void hook.start(undefined, { bootstrap: true, silent: true });
      assert.equal(
        env.sharedPreUnlockedRef.current,
        null,
        'silent start must clear preUnlockedAudioCtxRef',
      );
      assert.equal(
        env.audioContexts[0]!.closeCalls,
        1,
        'silent start must close previously pre-unlocked AudioContext via closeAudioContextTracked',
      );
      assert.equal(env.audioContexts.length, 1, 'silent start must not construct a new AudioContext');
      env.sockets[0]!.emitOpen();
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'silent bootstrap start should still send bootstrap.audio_ready once',
      );
      hook.stop();
    }

    // 2c. Suspended AudioContext withholds bootstrap.audio_ready until resume() transitions it to running (sent once)
    {
      const env = setupVoiceHarness({ resumeMode: 'deferred' });
      const hook = env.mountHook();
      void hook.start(undefined, { bootstrap: true });
      assert.equal(env.audioContexts.length, 1);
      assert.equal(env.audioContexts[0]!.state, 'suspended');

      env.sockets[0]!.emitOpen();
      env.sockets[0]!.emitJson({ type: 'live.ready', transport: 'websocket', outputSampleRateHz: 24_000 });
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        0,
        'must withhold bootstrap.audio_ready while bootstrap AudioContext is suspended',
      );

      env.resolveDeferredResume();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'must emit bootstrap.audio_ready once suspended AudioContext resumes to running',
      );

      // Subsequent statechange or resumeBlockedAudio in the same epoch must not duplicate bootstrap.audio_ready
      env.audioContexts[0]!.onstatechange?.();
      await hook.resumeBlockedAudio();
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'must guard bootstrap.audio_ready against duplicate sends within the same session epoch',
      );
      hook.stop();
    }

    // 2d. User tap-to-unmute (resumeBlockedAudio) emits deferred bootstrap.audio_ready once when context transitions to running
    {
      const env = setupVoiceHarness({ resumeMode: 'blockedUntilGesture' });
      const hook = env.mountHook();
      void hook.start(undefined, { bootstrap: true });
      await Promise.resolve();
      assert.equal(env.audioContexts[0]!.state, 'suspended');

      env.sockets[0]!.emitOpen();
      env.sockets[0]!.emitJson({ type: 'live.ready', transport: 'websocket', outputSampleRateHz: 24_000 });
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        0,
        'must withhold bootstrap.audio_ready when initial resume leaves AudioContext suspended',
      );

      env.allowGestureResume();
      const resumed = await hook.resumeBlockedAudio();
      assert.equal(resumed, true);
      assert.equal(
        env.sockets[0]!.sentJson.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'resumeBlockedAudio must emit bootstrap.audio_ready once AudioContext reaches running',
      );
      hook.stop();
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCancelRaf;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});

test('useLiveDuplexVoice DSP helpers: 48kHz -> 16kHz PCM16 downsampling, 24kHz PCM16 decode, vocal RMS smoothing, and binary=1 WS URL builder', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    computeRmsEnergy,
    downsampleFloat32ToInt16Pcm,
  } = await import('../src/managed-agent/live-mic-capture');
  const {
    buildManagedLiveWebSocketUrl,
    decodePcm16ToFloat32,
    mapAndSmoothVocalLevel,
  } = await import('../src/managed-agent/live-voice-helpers');

  // 1. WebSocket URL builder defaults to binary=1 (zero-base64 downstream 24kHz PCM) + viewerToken + model
  setMcpViewerTokenForTest(null);
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', { sessionId: 'msess_42' }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&binary=1',
  );
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      model: 'gemini-live-1',
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&model=gemini-live-1&binary=1',
  );
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      binary: false,
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42',
  );
  setMcpViewerTokenForTest('vtok_test_live_1');
  assert.equal(
    buildManagedLiveWebSocketUrl('https://localhost:17788', { sessionId: 'msess_42' }),
    'wss://localhost:17788/api/managed/live?sessionId=msess_42&binary=1&viewerToken=vtok_test_live_1',
  );
  setMcpViewerTokenForTest(null);

  // 2. 48kHz -> 16kHz anti-aliased 3:1 downsampling into signed Int16LE
  const input48k = new Float32Array(960);
  for (let i = 0; i < input48k.length; i += 1) {
    input48k[i] = Math.sin((2 * Math.PI * 440 * i) / 48_000) * 0.5;
  }
  const pcm16k = downsampleFloat32ToInt16Pcm(input48k, 48_000, 16_000);
  assert.equal(pcm16k.length, 320); // 20ms @ 16kHz = 320 samples (640 bytes)
  assert.equal(pcm16k.byteLength, 640);

  // 3. Round-trip base64 & binary 24kHz PCM16 -> Float32 decode
  const rawBytes = new Uint8Array(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
  const b64 = Buffer.from(rawBytes).toString('base64');
  const decodedFromB64 = decodePcm16ToFloat32(b64);
  const decodedFromBuf = decodePcm16ToFloat32(rawBytes.slice().buffer);
  assert.equal(decodedFromB64.length, 320);
  assert.equal(decodedFromBuf.length, 320);
  for (let i = 0; i < 16; i += 1) {
    assert.ok(Math.abs((decodedFromB64[i] ?? 0) - (decodedFromBuf[i] ?? 0)) < 1e-6);
  }

  // 4. Vocal RMS energy & attack/release envelope
  const speechRms = computeRmsEnergy(decodedFromB64);
  assert.ok(speechRms > 0.3 && speechRms < 0.4);
  const attacked = mapAndSmoothVocalLevel(0, speechRms);
  assert.ok(attacked > 0.25 && attacked <= 1);
  const released = mapAndSmoothVocalLevel(attacked, 0);
  assert.ok(released < attacked && released >= 0);

  // 5. PreOpenMicAudioBuffer preserves every 20ms Int16LE speech frame captured before ws.onopen
  //    in strict FIFO order, aligns to 2-byte PCM sample boundaries, and ring-evicts oldest beyond cap
  const {
    LIVE_MIC_AUDIO_CONSTRAINTS,
    MAX_PREOPEN_MIC_BUFFER_BYTES,
    PreOpenMicAudioBuffer,
  } = await import('../src/managed-agent/live-voice-helpers');
  assert.deepEqual(LIVE_MIC_AUDIO_CONSTRAINTS, {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  });
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      voice: 'Aoede',
      transport: 'webrtc',
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&voice=Aoede&binary=1&transport=webrtc',
  );
  assert.equal(MAX_PREOPEN_MIC_BUFFER_BYTES, 384_000);
  const preOpen = new PreOpenMicAudioBuffer(1_920); // 3 * 640B cap for ring-eviction test
  for (let i = 1; i <= 4; i += 1) {
    const chunk = new Uint8Array(641).fill(i); // odd 641B -> aligned to 640B Int16LE
    preOpen.push(chunk.buffer);
  }
  assert.equal(preOpen.chunkCount, 3);
  assert.equal(preOpen.bufferedBytes, 1_920);
  const drained: Uint8Array[] = [];
  let acceptLimit = 2;
  const firstDrainBytes = preOpen.drainTo((ab) => {
    if (drained.length >= acceptLimit) return false;
    drained.push(new Uint8Array(ab));
    return true;
  });
  assert.equal(firstDrainBytes, 1_280);
  assert.equal(preOpen.chunkCount, 1);
  acceptLimit = 10;
  preOpen.drainTo((ab) => {
    drained.push(new Uint8Array(ab));
    return true;
  });
  assert.equal(preOpen.chunkCount, 0);
  assert.equal(preOpen.bufferedBytes, 0);
  assert.deepEqual(
    drained.map((u) => [u.byteLength, u[0]]),
    [
      [640, 2],
      [640, 3],
      [640, 4],
    ],
  );
});

test('GeminiLiveWebRtcClient negotiates Google :webrtc SDP + "events" DataChannel, binds <audio> sink, supports renegotiation, and triggers automatic fallback on failure', async () => {
  const {
    decodeWebRtcDataChannelFrame,
    GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL,
    GeminiLiveWebRtcClient,
  } = await import('../src/managed-agent/gemini-live-webrtc-client');
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');

  // 1. Verify single & batched DataChannel JSON frame decoding
  assert.deepEqual(
    decodeWebRtcDataChannelFrame(JSON.stringify({ event_type: 'output.interrupted' })),
    [{ event_type: 'output.interrupted' }],
  );
  assert.deepEqual(
    decodeWebRtcDataChannelFrame(
      JSON.stringify({
        events: [
          { event_type: 'output.transcript.start', transcript_id: 'tr_1' },
          { event_type: 'output.transcript.delta', transcript_id: 'tr_1', text: '你好' },
        ],
      }),
    ),
    [
      { event_type: 'output.transcript.start', transcript_id: 'tr_1' },
      { event_type: 'output.transcript.delta', transcript_id: 'tr_1', text: '你好' },
    ],
  );
  assert.deepEqual(decodeWebRtcDataChannelFrame('not-json'), []);

  // 2. Full mock RTCPeerConnection negotiation matching Google's official _interactions_webrtc.ts order
  const orderLog: string[] = [];
  const signalingOut: Array<Record<string, unknown>> = [];
  const dcSent: string[] = [];
  const attachedRemoteStreams: unknown[] = [];

  class MockDataChannel {
    label: string;
    readyState = 'connecting';
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(label: string) {
      this.label = label;
    }
    send(data: string) {
      dcSent.push(data);
    }
    close() {
      this.readyState = 'closed';
    }
    simulateOpen() {
      this.readyState = 'open';
      this.onopen?.();
    }
    simulateMessage(payload: unknown) {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }
  }

  const createdPcs: Array<{
    dc: MockDataChannel | null;
    remoteDesc: RTCSessionDescriptionInit | null;
    connectionState: string;
    iceConnectionState: string;
    ontrack: ((ev: RTCTrackEvent) => void) | null;
    onconnectionstatechange: (() => void) | null;
    oniceconnectionstatechange: (() => void) | null;
    closed: boolean;
  }> = [];

  const mockPcFactory = () => {
    const rec = {
      dc: null as MockDataChannel | null,
      remoteDesc: null as RTCSessionDescriptionInit | null,
      localDescription: null as RTCSessionDescriptionInit | null,
      connectionState: 'new',
      iceConnectionState: 'new',
      sctp: { maxMessageSize: 65_536 },
      ontrack: null as ((ev: RTCTrackEvent) => void) | null,
      ondatachannel: null as ((ev: RTCDataChannelEvent) => void) | null,
      onconnectionstatechange: null as (() => void) | null,
      oniceconnectionstatechange: null as (() => void) | null,
      closed: false,
      addTrack(track: { kind: string }) {
        orderLog.push(`addTrack:${track.kind}`);
      },
      addTransceiver(kind: string, init?: { direction?: string }) {
        orderLog.push(`addTransceiver:${kind}:${init?.direction ?? ''}`);
      },
      createDataChannel(label: string) {
        orderLog.push(`createDataChannel:${label}`);
        const ch = new MockDataChannel(label);
        rec.dc = ch;
        return ch;
      },
      async createOffer() {
        orderLog.push('createOffer');
        return { type: 'offer' as const, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
      },
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        rec.localDescription = desc;
        orderLog.push('setLocalDescription');
      },
      async setRemoteDescription(desc: RTCSessionDescriptionInit) {
        rec.remoteDesc = desc;
        orderLog.push('setRemoteDescription');
      },
      close() {
        rec.closed = true;
      },
    };
    createdPcs.push(rec);
    return rec as unknown as RTCPeerConnection;
  };

  const mockSink = new WebRtcAudioPlaybackSink(0.85);
  mockSink.attachRemoteStream = (stream: MediaStream) => {
    attachedRemoteStreams.push(stream);
  };
  const mockLocalStream = {
    getTracks: () => [{ kind: 'audio', enabled: true }],
  } as unknown as MediaStream;

  const openEvents: Array<{ interactionId: string; renegotiated: boolean }> = [];
  const serverEvents: Array<Record<string, unknown>> = [];

  const client = new GeminiLiveWebRtcClient({
    mediaStream: mockLocalStream,
    audioSink: mockSink,
    sendSignaling: (msg) => {
      signalingOut.push(msg);
      return true;
    },
    onDataChannelOpen: (info) => openEvents.push(info),
    onServerEvent: (ev) => serverEvents.push(ev),
    peerConnectionFactory: mockPcFactory,
    connectTimeoutMs: 2_000,
  });

  await client.start();

  // Exact Google SDK order: audio track -> recvonly video transceiver -> "events" DC -> createOffer
  assert.deepEqual(orderLog, [
    'addTrack:audio',
    'addTransceiver:video:recvonly',
    `createDataChannel:${GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL}`,
    'createOffer',
    'setLocalDescription',
  ]);
  assert.equal(signalingOut[0]?.type, 'webrtc.offer');
  assert.match(String(signalingOut[0]?.offerSdp ?? ''), /^v=0/);

  await client.handleAnswer({
    interactionId: 'int_webrtc_01',
    answerSdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
  });
  assert.equal(createdPcs[0]?.remoteDesc?.type, 'answer');

  // Remote audio track attaches directly to WebRtcAudioPlaybackSink (<audio>)
  const fakeRemoteStream = { getAudioTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream;
  createdPcs[0]?.ontrack?.({
    track: { kind: 'video' },
    streams: [fakeRemoteStream],
  } as unknown as RTCTrackEvent);
  assert.equal(attachedRemoteStreams.length, 1);

  // Opening "events" DC sends webrtc.connected and relays server events + tool results
  createdPcs[0]?.dc?.simulateOpen();
  assert.equal(client.isOpen, true);
  assert.deepEqual(openEvents, [{ interactionId: 'int_webrtc_01', renegotiated: false }]);
  assert.deepEqual(signalingOut[1], {
    type: 'webrtc.connected',
    handshakeEpoch: 1,
    interactionId: 'int_webrtc_01',
    maxMessageSize: 65_536,
  });

  createdPcs[0]?.dc?.simulateMessage({
    event_type: 'function_call',
    call_id: 'call_time_1',
    name: 'get_current_time',
    arguments: {},
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(serverEvents[0]?.event_type, 'function_call');
  assert.equal(signalingOut[2]?.type, 'webrtc.dc_event');
  assert.equal(signalingOut[2]?.handshakeEpoch, 1);
  assert.equal(signalingOut[2]?.interactionId, 'int_webrtc_01');

  // Outgoing DataChannel event succeeds and enforces 64 KiB SCTP cap
  assert.equal(
    client.sendEvent({ event_type: 'function_result', call_id: 'call_time_1', result: '{"ok":true}' }).status,
    'sent',
  );
  assert.equal(
    client.sendEvent({ event_type: 'input.video.append', data: 'A'.repeat(70_000) }).status,
    'rejected_oversized',
    'Payloads exceeding 64 KiB SCTP limit must be rejected safely instead of throwing',
  );

  // Mid-call voice switch / reconnection renegotiates cleanly while preserving announcePrompt
  await client.renegotiate({
    interactionId: 'int_webrtc_02',
    announcePrompt: '[System: voice switched]',
  });
  assert.equal(createdPcs[0]?.closed, true);
  assert.ok(dcSent.some((raw) => raw.includes('interaction.complete')));
  assert.equal(signalingOut[signalingOut.length - 1]?.interactionId, 'int_webrtc_02');
  await client.handleAnswer({ interactionId: 'int_webrtc_02', answerSdp: 'v=0\r\n' });
  createdPcs[1]?.dc?.simulateOpen();
  assert.deepEqual(signalingOut[signalingOut.length - 1], {
    type: 'webrtc.connected',
    handshakeEpoch: 2,
    interactionId: 'int_webrtc_02',
    maxMessageSize: 65_536,
    announcePrompt: '[System: voice switched]',
  });

  client.close();
  assert.equal(createdPcs[1]?.closed, true);
  mockSink.dispose();

  // 3. Automatic fallback triggers cleanly when signaling errors or ICE fails before opening
  const fallbackReasons: string[] = [];
  const failingClient = new GeminiLiveWebRtcClient({
    mediaStream: mockLocalStream,
    audioSink: new WebRtcAudioPlaybackSink(1.0),
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => fallbackReasons.push(reason),
    peerConnectionFactory: mockPcFactory,
    connectTimeoutMs: 2_000,
  });
  await failingClient.start();
  failingClient.handleSignalingError('HTTP 503');
  assert.equal(fallbackReasons.length, 1);
  assert.match(fallbackReasons[0]!, /signaling_error:HTTP 503/);
  failingClient.close();
});

test('LoopbackWebRtcPcmSink plays fallback PCM, adjusts volume, and flushes in 0ms on barge-in', async () => {
  const { LoopbackWebRtcPcmSink } = await import('../src/managed-agent/live-audio-output');

  const stoppedSources: number[] = [];
  let gainVal = 1.0;
  const mockCtx = {
    state: 'running',
    currentTime: 5.0,
    destination: {},
    createGain: () => ({
      gain: {
        get value() {
          return gainVal;
        },
        set value(v: number) {
          gainVal = v;
        },
        setTargetAtTime(v: number) {
          gainVal = v;
        },
      },
      connect: () => undefined,
      disconnect: () => undefined,
    }),
    createAnalyser: () => ({
      fftSize: 256,
      smoothingTimeConstant: 0.5,
      connect: () => undefined,
      disconnect: () => undefined,
      getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0.18),
    }),
    createBuffer: (_ch: number, len: number, rate: number) => ({
      duration: len / rate,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () => ({
      buffer: null,
      onended: null,
      connect: () => undefined,
      disconnect: () => undefined,
      start: () => undefined,
      stop: (when = 0) => stoppedSources.push(when),
    }),
  } as unknown as AudioContext;

  const transitions: boolean[] = [];
  const sink = new LoopbackWebRtcPcmSink({
    audioCtx: mockCtx,
    initialVolume: 0.8,
    onPlaybackActiveChange: (active) => transitions.push(active),
  });
  const route = await sink.init();
  assert.equal(route, 'direct_destination', 'Gracefully falls back to direct destination in non-DOM Node test');
  assert.equal(sink.currentVolume, 0.8);

  sink.enqueuePcm(new Float32Array(2_400).fill(0.25), 24_000);
  assert.equal(sink.isOutputActive(), true);
  assert.deepEqual(transitions, [true]);
  assert.ok(sink.sampleSpeakerRms() > 0.15);

  sink.setVolume(0.45);
  assert.equal(sink.currentVolume, 0.45);

  // Instant 0ms barge-in flush stops active sources cleanly
  sink.flush();
  assert.equal(sink.isOutputActive(), false);
  assert.deepEqual(transitions, [true, false]);
  assert.equal(stoppedSources.length, 1);
  sink.dispose();
});

test('ZeroSpiritOrb & SpiritOrbDock render single-track and concurrent 2-track overlapping rolling captions with 4.5s completed TTL auto-fade', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    LIVE_CAPTION_COMPLETED_TTL_MS,
    formatRollingLiveCaption,
    resolveVisibleDualTrackCaptions,
  } = await import('../src/managed-agent/live-duplex-timeline');

  // 0. Verify intra-CJK space cleanup, natural multi-line wrap (no `…` truncation on normal 2-line replies),
  // and clean sentence-boundary page flip only when an unusually long multi-sentence reply exceeds ~3 lines
  assert.equal(
    formatRollingLiveCaption('请 问 五 点 详细 讲 一 讲 量子 计算'),
    '请问五点详细讲一讲量子计算',
  );
  const twoLineChinese =
    '我可以帮您处理日常事务、解答各种疑问，还能生成交互式应用和图表，协助您高效完成工作。';
  assert.equal(
    formatRollingLiveCaption(twoLineChinese),
    twoLineChinese,
    'normal 2-line Chinese reply must wrap naturally with zero ellipsis truncation',
  );
  const rolledTail = formatRollingLiveCaption(
    'First let us look at the complete historical background of quantum computing across multiple decades and hardware architectures in detail. Then we can compare superconducting qubits against trapped ions and neutral atoms. Actually stop there and just tell me what three times seven equals?',
  );
  assert.equal(rolledTail.startsWith('…'), false, 'sentence flip must not prepend ugly ellipsis');
  assert.ok(rolledTail.includes('three times seven equals?'));
  assert.equal(rolledTail.includes('complete historical background'), false);

  // 1. Verify dual-track caption resolver & ~4.5s completed line auto-fade
  const t0 = 100_000;
  const dualActive = resolveVisibleDualTrackCaptions({
    userCaption: {
      speaker: 'user',
      text: '停一下，换成往上滚动页面',
      final: false,
      updatedAt: t0 + 120,
    },
    assistantCaption: {
      speaker: 'assistant',
      text: '正在为你播报今日前三条头版新闻……',
      final: true,
      updatedAt: t0,
    },
    now: t0 + 1_200,
  });
  assert.equal(dualActive.isDualTrack, true);
  assert.equal(dualActive.userTrack?.text, '停一下，换成往上滚动页面');
  assert.equal(dualActive.assistantTrack?.text, '正在为你播报今日前三条头版新闻……');

  // After > 4.5s (`LIVE_CAPTION_COMPLETED_TTL_MS`), completed assistant track auto-fades while live user track remains
  const afterFade = resolveVisibleDualTrackCaptions({
    userCaption: dualActive.userTrack,
    assistantCaption: dualActive.assistantTrack,
    now: t0 + LIVE_CAPTION_COMPLETED_TTL_MS + 50,
  });
  assert.equal(afterFade.isDualTrack, false);
  assert.equal(afterFade.assistantTrack, null);
  assert.equal(afterFade.userTrack?.text, '停一下，换成往上滚动页面');

  // 2. Verify ZeroSpiritOrb + legacy single-track SpiritOrbDock backward compatibility
  await import('../src/managed-agent/LiveVoiceRuntimeBridge');
  const orbHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      voiceLevel: 0.72,
      liveVoiceActive: true,
      interactive: false,
    }),
  );
  assert.match(orbHtml, /data-live-voice="true"/);

  const noop = () => {};
  const now = Date.now();
  const singleTrackProps = {
    visible: true,
    configured: true,
    session: null,
    streaming: null,
    lastError: null,
    liveVoiceActive: true,
    voiceLevel: 0.68,
    liveVoiceStatus: 'speaking' as const,
    useSubtitlePortal: false,
    liveCaption: {
      speaker: 'assistant' as const,
      text: 'Rendering the interactive Q4 revenue chart on your desktop right now.',
      final: false,
      updatedAt: now,
    },
    onSendPrompt: noop,
    onCancel: noop,
    onAnswerQuestion: noop,
    onCreateNewSession: noop,
    onOpenFullActivitySession: noop,
    onOpenAgentSettings: noop,
  };

  // Pure Spirit Orb during active Live Voice: zero modal dashboard, zero `Duplex 1` pill,
  // zero `Speaking...` status dot/equalizer, micro-keyboard trigger hidden (`data-visible="false"`) when unhovered,
  // and independent frameless Skydive-style large subtitles rendered separately
  const pureOrbVoiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...singleTrackProps,
        initialStage: 'orb',
      }),
    ),
  );
  assert.match(pureOrbVoiceHtml, /hi0-spirit-shell--orb/);
  assert.match(pureOrbVoiceHtml, /hi0-spirit-orb-btn"[^>]*aria-pressed="true"/);
  assert.match(pureOrbVoiceHtml, /hi0-spirit-orb-kbd-trigger"[^>]*data-visible="false"/);
  assert.match(pureOrbVoiceHtml, /hi0-live-subtitles" data-placement="top"/);
  assert.match(pureOrbVoiceHtml, /font-size:24px/);
  assert.match(pureOrbVoiceHtml, /Rendering the interactive Q4 revenue chart/);
  assert.doesNotMatch(pureOrbVoiceHtml, /Duplex 1/);
  assert.doesNotMatch(pureOrbVoiceHtml, /hi0-spirit-voice-surface/);
  assert.doesNotMatch(pureOrbVoiceHtml, /hi0-spirit-live-caption/);

  // 3. Pure Skydive AI-only subtitles: concurrent user speech is NEVER echoed on screen (only AI speech renders!)
  const dualHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...singleTrackProps,
        liveUserCaption: {
          speaker: 'user',
          text: 'Wait, stop and scroll up instead',
          final: false,
          updatedAt: now,
        },
        liveAssistantCaption: {
          speaker: 'assistant',
          text: 'Reading the top Hacker News stories for you…',
          final: false,
          updatedAt: now - 400,
        },
        initialStage: 'orb',
      }),
    ),
  );
  assert.match(dualHtml, /Reading the top Hacker News stories for you/);
  assert.doesNotMatch(dualHtml, /Wait, stop and scroll up instead/);
  assert.doesNotMatch(dualHtml, /data-speaker="user"/);
  assert.doesNotMatch(dualHtml, /hi0-spirit-live-caption__badge/);

  const userOnlyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...singleTrackProps,
        liveCaption: null,
        liveUserCaption: {
          speaker: 'user',
          text: 'User speaking without assistant speech',
          final: false,
          updatedAt: now,
        },
        liveAssistantCaption: null,
        initialStage: 'orb',
      }),
    ),
  );
  assert.doesNotMatch(userOnlyHtml, /User speaking without assistant speech/);
  assert.doesNotMatch(userOnlyHtml, /hi0-live-subtitles"/);
});

test('Independent Skydive-style LiveSubtitleOverlay voice styling, Q2 minimal capsule composer, CJK ASR normalizer, and Spatial Deliverable Store guardrails', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    ORB_RADIUS_PX,
    SPIRIT_ORB_MAGNETIC_ANCHORS,
    anchorToRailPosition,
    resolveSafeRailPoint,
  } = await import('../src/managed-agent/spirit-orb-geometry');
  const {
    DEFAULT_LIVE_SUBTITLE_STYLE,
    patchLiveSubtitleStyle,
    resetLiveSubtitleStyle,
  } = await import('../src/managed-agent/live-subtitle-style');
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');
  await Promise.all([
    import('../src/managed-agent/intelligent-ui-compiler'),
    import('../src/managed-agent/IntelligentUiRenderer'),
  ]);
  const {
    dismissSpatialDeliverable,
    getSpatialDeliverable,
    resetSpatialDeliverableForTest,
    upsertSpatialDeliverableFromLiveOutput,
    upsertSpatialDeliverableFromTurnText,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  const noop = () => {};
  const now = Date.now();

    // 1. LiveSubtitleOverlay frameless air typography & voice-controlled styling (`configure_subtitles` client store):
  //    clean 21px default, zero chunky stroke, wallpaper-aware empty-desktop air ink, edge-less scrim only when occluded
  resetLiveSubtitleStyle();
  assert.equal(patchLiveSubtitleStyle({ scale: 1.25 }).fontSizePx, 30);
  assert.equal(patchLiveSubtitleStyle({ scale: 1.25 }).fontSizePx, 38);
  resetLiveSubtitleStyle();

  // Empty light wallpaper desktop -> pure air dark ink, zero scrim, zero stroke
  const airLightHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: DEFAULT_LIVE_SUBTITLE_STYLE,
        docTheme: 'dark',
        wallpaperTone: 'light',
        backdropOccluded: false,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '好的，马上为您查找最新的新闻。',
          final: true,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.match(airLightHtml, /data-placement="top"/);
  assert.match(airLightHtml, /data-tone="light"/);
  assert.doesNotMatch(airLightHtml, /hi0-live-subtitles__scrim/);
  assert.doesNotMatch(airLightHtml, /-webkit-text-stroke:/);
  assert.match(airLightHtml, /color:rgb\(14 17 24 \/ 0\.96\)/);

  // Open dark window over bright wallpaper -> keeps unified borderless cinema style (no dark box morph),
  // while switching ink polarity to crisp white (`docTheme: 'dark'`) so subtitles never turn black-on-dark.
  const occludedDarkHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: DEFAULT_LIVE_SUBTITLE_STYLE,
        docTheme: 'dark',
        wallpaperTone: 'light',
        backdropOccluded: true,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '正在浏览网页内容。',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.doesNotMatch(occludedDarkHtml, /hi0-live-subtitles__scrim/);
  assert.doesNotMatch(occludedDarkHtml, /data-occluded="true"/);
  assert.match(occludedDarkHtml, /data-window-below="true"/);
  assert.match(occludedDarkHtml, /top:10px/);
  assert.match(occludedDarkHtml, /data-placement="top"/);
  assert.match(occludedDarkHtml, /data-tone="dark"/);
  assert.match(occludedDarkHtml, /data-scrim="none"/);
  assert.match(occludedDarkHtml, /color:rgb\(255 255 255 \/ 0\.96\)/);
  assert.match(occludedDarkHtml, /font-size:24px/);
  assert.doesNotMatch(occludedDarkHtml, /-webkit-text-stroke:/);

  // Open window + Top Workspace Strip -> sits at 56px with layout-only 2-line rolling cap and zero dark box
  const occludedWithBannerHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: DEFAULT_LIVE_SUBTITLE_STYLE,
        docTheme: 'light',
        wallpaperTone: 'light',
        backdropOccluded: true,
        topBannerVisible: true,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '我已经帮你打开了 2048，现在可以继续往下玩。你可以直接告诉我方向，或者让我自动帮你合出更高分的方块。如果你需要重新开始，也可以随时告诉我点击新游戏按钮。无论回复多长，字幕都会在浏览器标题栏上方稳定滚动。',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.doesNotMatch(occludedWithBannerHtml, /data-occluded="true"/);
  assert.match(occludedWithBannerHtml, /data-window-below="true"/);
  assert.match(occludedWithBannerHtml, /data-top-banner="true"/);
  assert.match(occludedWithBannerHtml, /top:56px/);

  // Pass 5 layout clearance proof: 2-line rolling viewport cap + WlandStage top safe inset NEVER overlap browser chrome
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const { computeNiriStripLayout } = await import('../src/components/spatial-browser-canvas');
  const testDir = dirname(fileURLToPath(import.meta.url));
  const overlayCss = readFileSync(
    resolve(testDir, '../src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );
  const windowBelowViewportRule = overlayCss.match(
    /\.hi0-live-subtitles\[data-window-below='true'\]\s+\.hi0-live-subtitles__viewport\s*\{([^}]*)\}/,
  );
  assert.ok(windowBelowViewportRule, 'Expected layout-only 2-line rolling cap rule for data-window-below');
  assert.match(windowBelowViewportRule[1]!, /max-height:\s*calc\(1\.42em \* 2\)/);
  assert.match(windowBelowViewportRule[1]!, /padding:\s*0 16px/);
  assert.match(windowBelowViewportRule[1]!, /overflow:\s*hidden/);
  assert.doesNotMatch(
    windowBelowViewportRule[1]!,
    /(?:^|;|\s)(background(?:-color|-image)?|border(?:-[a-z]+)?|box-shadow)\s*:/,
  );

  // Pass 7b Fix 1: expanded top task popover fades out subtitles cleanly so zero collision occurs
  const suppressedByPopoverHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: DEFAULT_LIVE_SUBTITLE_STYLE,
        docTheme: 'light',
        wallpaperTone: 'light',
        backdropOccluded: true,
        topBannerVisible: true,
        hiddenByTopPopover: true,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '正在帮你运行任务。',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.match(suppressedByPopoverHtml, /data-hidden-by-popover="true"/);
  assert.match(suppressedByPopoverHtml, /aria-hidden="true"/);
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles\[data-hidden-by-popover='true'\][\s\S]*?opacity:\s*0;\s*pointer-events:\s*none;/,
  );

  const fontSizePx = DEFAULT_LIVE_SUBTITLE_STYLE.fontSizePx; // 24px
  const twoLineContentH = fontSizePx * 1.42 * 2; // 68.16px exact 2 whole lines (padding-block: 0)
  const viewportBottomBleedPx = 0;
  const scenarios = [
    { label: 'web-no-strip', topStripVisible: false, topOffsetPx: 10, macMarginTop: 0, safeTop: 84 },
    { label: 'macos-no-strip', topStripVisible: false, topOffsetPx: 10, macMarginTop: 8, safeTop: 84 },
    { label: 'web-with-strip', topStripVisible: true, topOffsetPx: 56, macMarginTop: 0, safeTop: 124 },
    { label: 'macos-with-strip', topStripVisible: true, topOffsetPx: 56, macMarginTop: 0, safeTop: 124 },
  ];
  for (const sc of scenarios) {
    const subtitleViewportBottom =
      sc.topOffsetPx + sc.macMarginTop + twoLineContentH + viewportBottomBleedPx;
    for (const expandedWide of [false, true]) {
      const layout = computeNiriStripLayout(
        ['tab-2048'],
        'tab-2048',
        { width: 1440, height: 900 },
        {
          expandedWide,
          safeInsets: { top: sc.safeTop, right: 0, bottom: 98, left: 0 },
        },
      );
      const card = layout.cards[0]!;
      const browserCardScreenTop = layout.fitCamera.translateY + card.y * layout.fitCamera.scale;
      assert.ok(
        browserCardScreenTop > subtitleViewportBottom,
        `${sc.label} (expandedWide=${expandedWide}): browserCardTop=${browserCardScreenTop}px must stay strictly below 2-line subtitle bottom=${subtitleViewportBottom.toFixed(2)}px`,
      );
    }
  }

  const enlargedRedBottom = patchLiveSubtitleStyle({
    sizeAction: '放大',
    color: '红色',
    placement: '下面',
  });
  assert.equal(enlargedRedBottom.fontSizePx, 28);
  assert.equal(enlargedRedBottom.color, '#EF4444');
  assert.equal(enlargedRedBottom.placement, 'bottom');
  assert.equal(enlargedRedBottom.visible, true);

  const styledSubtitleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: enlargedRedBottom,
        docTheme: 'dark',
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: '已将字幕放大并切换为红色。',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.match(styledSubtitleHtml, /data-placement="bottom"/);
  assert.match(styledSubtitleHtml, /data-custom-color="true"/);
  assert.match(styledSubtitleHtml, /font-size:28px/);
  assert.match(styledSubtitleHtml, /color:#EF4444/);
  assert.doesNotMatch(styledSubtitleHtml, /-webkit-text-stroke:/);
  assert.match(styledSubtitleHtml, /已将字幕放大并切换为红色/);

  const hiddenStyle = patchLiveSubtitleStyle({ visible: false });
  const hiddenSubtitleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: hiddenStyle,
        docTheme: 'dark',
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: 'Hidden speech',
          final: false,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.equal(hiddenSubtitleHtml, '');
  assert.deepEqual(resetLiveSubtitleStyle(), DEFAULT_LIVE_SUBTITLE_STYLE);

  // 2. Q2 = Option A: Minimal `capsule` text composer (`⌘K` / hover micro-keyboard entry)
  const capsuleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'capsule',
        session: null,
        streaming: null,
        lastError: null,
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.match(capsuleHtml, /hi0-spirit-shell--capsule/);
  assert.match(capsuleHtml, /hi0-spirit-capsule__input/);
  assert.doesNotMatch(capsuleHtml, /hi0-spirit-voice-surface/);

  // Legacy `initialStage: 'voice'` normalizes safely to pure `'orb'` without crashing
  const normalizedOrbHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        initialStage: 'voice',
        session: null,
        streaming: null,
        lastError: null,
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.match(normalizedOrbHtml, /hi0-spirit-shell--orb/);

  // 3. 6-anchor inward placement & resting 62×62 Orb obstacle box bounds
  const vp = { width: 1440, height: 900 };
  for (const anchor of SPIRIT_ORB_MAGNETIC_ANCHORS) {
    const rail = anchorToRailPosition(anchor);
    const pt = resolveSafeRailPoint(rail, vp, { topIslandVisible: true });
    assert.ok(pt.x - ORB_RADIUS_PX >= 16);
    assert.ok(pt.x + ORB_RADIUS_PX <= vp.width - 16);
    assert.ok(pt.y - ORB_RADIUS_PX >= 16);
    assert.ok(pt.y + ORB_RADIUS_PX <= vp.height - 16);
  }

  // 4. CJK ASR space normalizer collapses 3+ consecutive single-char tokens while preserving Latin spacing
  const { normalizeLiveSpeechTranscript } = await import('../src/managed-agent/live-voice-helpers');
  assert.equal(
    normalizeLiveSpeechTranscript('今 天 科 技 圈 有 什 么 事'),
    '今天科技圈有什么事',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('今天 AI 圈 和 Apple 有 什 么 新 闻'),
    '今天 AI 圈和 Apple 有什么新闻',
  );

  // 5. Spatial Deliverable Store: rejects plain-markdown shortcuts, streams real `hi0-ui` specs progressively
  resetSpatialDeliverableForTest();
  assert.equal(
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'plain_md_rejected',
      title: 'Lazy Plain Markdown Snippet',
      text: '### Bullet Dump\n- item 1\n- item 2',
      final: true,
    }),
    null,
    'Plain markdown without hi0-ui spec must never masquerade as an Intelligent UI Deliverable Card',
  );
  assert.equal(
    upsertSpatialDeliverableFromTurnText({
      turnKey: 'turn_plain_1',
      sessionId: 's1',
      markdown: 'Just a normal conversational reply.',
      final: true,
    }),
    null,
  );

  const partialJson =
    '```hi0-ui\n{"version":1,"id":"comp-board","title":"Latency Board","root":{"type":"stack","children":[{"type":"metric","label":"P99","value":8.3,"unit":"ms"}';
  const streamingItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'ui_stream_1',
    title: 'Latency Board',
    text: partialJson,
    final: false,
  });
  assert.ok(streamingItem);
  assert.equal(streamingItem.streaming, true);
  assert.ok(streamingItem.document, 'Auto-closing streaming compiler must produce live document mid-stream');
  assert.equal(streamingItem.document?.title, 'Latency Board');

  dismissSpatialDeliverable('ui_stream_1');
  assert.equal(getSpatialDeliverable(), null);
  // Late frame for an already-dismissed outputId stays dismissed
  assert.equal(
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'ui_stream_1',
      text: `${partialJson}]}}`,
      final: true,
    }),
    null,
  );
  resetSpatialDeliverableForTest();

  // 6. Saved `hi0-ui` deliverables in Outputs (`SpaceQuickLookOverlay` interactive compilation)
  const { SpaceQuickLookOverlay } = await import('../src/components/SpaceQuickLookOverlay');
  const { ManagedMarkdown } = await import('../src/managed-agent/ManagedMarkdown');

  const archivedHi0UiMarkdown = [
    '# Frame Budget Explorer',
    '',
    '```hi0-ui',
    JSON.stringify(
      {
        version: 1,
        id: 'archived-frame-budget',
        title: 'Frame Budget Explorer',
        subtitle: 'Interactive display latency model',
        root: {
          type: 'tabs',
          tabs: [
            {
              id: 'calc',
              label: 'Calculator',
              children: [
                {
                  type: 'slider',
                  stateKey: 'hz',
                  label: 'Refresh Rate',
                  min: 60,
                  max: 240,
                  defaultValue: 120,
                  unit: 'Hz',
                },
                {
                  type: 'metric',
                  label: 'Frame Window',
                  expression: '1000 / hz',
                  unit: 'ms',
                  decimals: 2,
                },
              ],
            },
            {
              id: 'sources',
              label: 'Specs',
              children: [
                {
                  type: 'checklist',
                  stateKey: 'checks',
                  items: [{ id: 'c1', label: 'Verify KMS atomic commit' }],
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    '```',
    '',
  ].join('\n');

  const archivedMdHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedMarkdown, { text: archivedHi0UiMarkdown }),
    ),
  );
  assert.match(archivedMdHtml, /hi0-iui/);
  assert.match(archivedMdHtml, /8\.33/);
  assert.doesNotMatch(archivedMdHtml, /hi0-md-codeblock__lang">hi0-ui/);
  assert.ok(
    typeof SpaceQuickLookOverlay === 'function' ||
      typeof (SpaceQuickLookOverlay as unknown as { type?: unknown })?.type === 'function',
  );
});

test('Live voice persona store and bilingual subtitle style patch normalization sync cleanly', async () => {
  const {
    CLIENT_LIVE_VOICE_IDS,
    DEFAULT_CLIENT_LIVE_VOICE,
    LIVE_VOICE_PERSONA_STORAGE_KEY,
    getLiveSubtitleStyle,
    getPreferredLiveVoice,
    normalizeClientLiveVoiceId,
    patchLiveSubtitleStyle,
    resetLiveSubtitleStyle,
    setPreferredLiveVoice,
  } = await import('../src/managed-agent/live-subtitle-style');
  const { buildManagedLiveWebSocketUrl } = await import('../src/managed-agent/live-voice-helpers');

  assert.equal(DEFAULT_CLIENT_LIVE_VOICE, 'Aoede');
  assert.equal(LIVE_VOICE_PERSONA_STORAGE_KEY, 'hi0.liveVoice.voice.v2');
  assert.equal(CLIENT_LIVE_VOICE_IDS.length, 8);
  assert.equal(normalizeClientLiveVoiceId('aoede'), 'Aoede');
  assert.equal(normalizeClientLiveVoiceId('unknown-voice'), null);

  setPreferredLiveVoice('Puck');
  assert.equal(getPreferredLiveVoice(), 'Puck');
  const wsUrl = buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
    sessionId: 'sess_v1',
    voice: getPreferredLiveVoice(),
    model: 'gemini-live-1',
    binary: true,
  });
  assert.match(wsUrl, /voice=Puck/);
  setPreferredLiveVoice(DEFAULT_CLIENT_LIVE_VOICE);

  resetLiveSubtitleStyle();
  assert.equal(getLiveSubtitleStyle().fontSizePx, 24);
  patchLiveSubtitleStyle({ action: '调大' });
  assert.equal(getLiveSubtitleStyle().fontSizePx, 28);
  patchLiveSubtitleStyle({ size: '放大一点' });
  assert.equal(getLiveSubtitleStyle().fontSizePx, 32);
  patchLiveSubtitleStyle({ action: '隐藏' });
  assert.equal(getLiveSubtitleStyle().visible, false);
  resetLiveSubtitleStyle();
});

test('Live captions strip <hidden> control tags and SpatialDeliverableCard renders sandboxed interactive HTML apps cleanly without duplicate buttons', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { formatRollingLiveCaption } = await import('../src/managed-agent/live-duplex-timeline');
  const { normalizeLiveSpeechTranscript } = await import('../src/managed-agent/live-voice-helpers');
  const {
    abortUnfinishedSpatialDeliverable,
    dismissSpatialDeliverable,
    getSpatialDeliverable,
    getSpatialDeliverables,
    getStashedDeliverableSnapshot,
    publishSpatialAppEvent,
    resetSpatialDeliverableForTest,
    restoreStashedDeliverable,
    subscribeSpatialAppEvents,
    updateSpatialDeliverableSources,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');
  const { SpatialDeliverableCard } = await import('../src/components/SpatialDeliverableCard');

  assert.equal(
    formatRollingLiveCaption('我为您调出棋盘，我们开始吧。 <hidden>'),
    '我为您调出棋盘，我们开始吧。',
  );
  assert.equal(
    formatRollingLiveCaption('<hidden reason="asr">こん にち は \u3400 \u3401\n안녕 하세요 Apple 2026</hidden>'),
    'こんにちは\u3400\u3401 안녕 하세요 Apple 2026',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('我 为 您 调 出 棋 盘 <hidden> <noise>'),
    '我为您调出棋盘',
  );
  assert.equal(
    normalizeLiveSpeechTranscript('<ctrl46 id="1">こん にち は \u3400 \u3401\n안녕 하세요   Apple 2026'),
    'こんにちは\u3400\u3401\n안녕 하세요 Apple 2026',
  );

  resetSpatialDeliverableForTest();
  updateSpatialDeliverableSources([
    { label: 'Lichess', url: 'https://lichess.org/', domain: 'lichess.org' },
  ]);

  const skeleton = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_app_1',
    kind: 'html',
    title: '国际象棋对弈',
    status: 'synthesizing',
    final: false,
  });
  assert.ok(skeleton);
  assert.equal(skeleton.kind, 'html');
  assert.equal(skeleton.synthesizing, true);
  assert.equal(skeleton.sources.length, 0, 'Standalone HTML apps must not inherit unrelated browser sources');

  const safeHtml =
    '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\';"></head><body><div id="board"></div></body></html>';
  const isolatedUrl = 'http://127.0.0.1:50641/preview/deadbeef/out/chess.html';
  const ready = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_app_1',
    kind: 'html',
    title: '国际象棋对弈',
    html: safeHtml,
    previewUrl: isolatedUrl,
    status: 'completed',
    final: true,
    savedOutputPath: '/workspace/out/chess.html',
  });
  assert.ok(ready);
  assert.equal(ready.kind, 'html');
  assert.equal(ready.synthesizing, false);
  assert.equal(ready.streaming, false);
  assert.equal(ready.html, safeHtml);
  assert.equal(ready.previewUrl, isolatedUrl);
  assert.equal(ready.sources.length, 0);

  const markup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: ready,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(markup, /<iframe[^>]*class="hi0-spatial-deliverable__app-frame"/);
  assert.match(markup, /src="http:\/\/127\.0\.0\.1:50641\/preview\/deadbeef\/out\/chess\.html"/);
  assert.doesNotMatch(markup, /\bsrcDoc=|\bsrcdoc=/i, 'Must load via isolated preview origin src (not srcDoc) to bypass parent script-src CSP');
  assert.match(markup, /sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads"/);
  assert.doesNotMatch(markup, /allow-same-origin/i, 'Sandboxed HTML iframe must NEVER grant allow-same-origin');
  assert.match(markup, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i);
  assert.doesNotMatch(markup, /lichess\.org/, 'Standalone HTML app must not show unrelated source pills');
  assert.doesNotMatch(markup, /hi0-spatial-deliverable__scroll/, 'HTML app iframe must render full-bleed without scroll wrapper');
  // Focused header keeps secondary export actions cleanly tucked inside a single accessible overflow menu
  const moreMatches = markup.match(/aria-haspopup="menu"/g) ?? [];
  assert.equal(moreMatches.length, 1, 'Focused SpatialDeliverableCard must render a single overflow actions menu trigger');
  assert.match(markup, /hi0-spatial-deliverable__back-btn/, 'Focused SpatialDeliverableCard must render a clear Back button');
  assert.doesNotMatch(markup, /hi0-spatial-deliverable__tile-focus-cover/, 'Focused HTML app must have zero overlay blocking clicks');
  assert.doesNotMatch(markup, /data-saved="true"[^>]*aria-label="Saved to Outputs|已存入产出"/, 'Auto-saved card must not render confusing checkmark button that navigates away to Outputs');

  // Verify voice-first hi0-ui briefing card: unified tile focus cover, prominent source pills, zero send_prompt dead buttons
  const briefingItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_nvda_fy26',
    kind: 'hi0-ui',
    title: 'NVIDIA FY2026 财报',
    text: `\`\`\`hi0-ui\n${JSON.stringify({
      version: 1,
      id: 'nvda-fy26',
      title: 'NVIDIA FY2026 财报',
      subtitle: '截至 2026 年 1 月 25 日',
      badge: 'FY2026',
      root: {
        type: 'stack',
        children: [
          { type: 'metric', label: '全年营收', value: '$215.94B', delta: '+65%', tone: 'success' },
          {
            type: 'row',
            children: [
              { type: 'action-button', label: '深入解读 Blackwell', intent: 'send_prompt', prompt: '解读' },
              { type: 'action-button', label: '查看官方公告', intent: 'open_url', url: 'https://nvidianews.nvidia.com/fy26' },
            ],
          },
        ],
      },
    })}\n\`\`\``,
    sources: [
      {
        label: 'nvidianews.nvidia.com',
        domain: 'vertexaisearch.cloud.google.com',
        url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/nvda-fy26',
      },
    ],
    status: 'completed',
    final: true,
  });
  assert.ok(briefingItem?.document);
  assert.equal(
    getSpatialDeliverables().length,
    2,
    'Distinct deliverables must coexist in parallel on the Spatial Canvas',
  );
  const briefingFocusedMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: briefingItem,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(briefingFocusedMarkup, /hi0-spatial-deliverable__doc-title[^>]*>NVIDIA FY2026 财报/);
  assert.match(briefingFocusedMarkup, /nvidianews\.nvidia\.com/, 'Clean publisher host must replace opaque Google redirect host');
  assert.doesNotMatch(briefingFocusedMarkup, /vertexaisearch\.cloud\.google\.com/, 'Must never expose raw grounding redirect hostname in source pill text');
  assert.doesNotMatch(briefingFocusedMarkup, /深入解读 Blackwell/, 'Voice-first canvas briefing must suppress dead send_prompt filler buttons');
  assert.match(briefingFocusedMarkup, /查看官方公告/, 'Verified open_url link buttons must remain clickable');

  const briefingTileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: briefingItem,
        mode: 'tile',
        placement: {
          tabId: '__hi0_deliverable__',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          headerHeight: 36,
          bodyY: 36,
          bodyWidth: 1280,
          bodyHeight: 764,
        },
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(briefingTileMarkup, /hi0-spatial-deliverable--windowless/, 'Canvas tile must use windowless editorial styling');
  assert.match(briefingTileMarkup, /hi0-spatial-deliverable__tile-corner/, 'Canvas tile must expose quiet floating top-right expand/close buttons');
  assert.doesNotMatch(briefingTileMarkup, /hi0-spatial-deliverable__head-slot/, 'Windowless tile must not render legacy window chrome bar');
  assert.match(briefingTileMarkup, /hi0-spatial-deliverable__tile-focus-cover/, 'hi0-ui tile must use unified click-to-focus cover');
  assert.match(briefingTileMarkup, /hi0-spatial-deliverable__doc-stage--tile/, 'hi0-ui tile body must disable nested pointer trapping');

  // Synthesizing tile renders serene Building · 0:00 progress rail instead of blocky grey wireframe skeletons
  const buildingTileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: skeleton,
        mode: 'tile',
        placement: {
          tabId: '__hi0_deliverable__:iui_chess_app_1',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          headerHeight: 36,
          bodyY: 36,
          bodyWidth: 1280,
          bodyHeight: 764,
        },
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(buildingTileMarkup, /hi0-spatial-deliverable__building/);
  assert.match(buildingTileMarkup, /hi0-spatial-deliverable__building-track/);
  assert.match(buildingTileMarkup, /0:00/);
  assert.doesNotMatch(buildingTileMarkup, /hi0-spatial-deliverable__skeleton/);

  // In tile mode, clicking anywhere on an interactive HTML app card must focus/enlarge it cleanly
  const tileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: ready,
        mode: 'tile',
        placement: {
          tabId: '__hi0_deliverable__',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 1280,
          height: 800,
          headerHeight: 36,
          bodyY: 36,
          bodyWidth: 1280,
          bodyHeight: 764,
        },
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(tileMarkup, /hi0-spatial-deliverable__tile-focus-cover/);
  assert.match(tileMarkup, /hi0-spatial-deliverable__app-frame--tile/);

  // Verify live app event bus relays sanitized app updates to Live Voice
  const capturedAppEvents: Array<{ title: string; summary: string; important?: boolean }> = [];
  const unsubAppEv = subscribeSpatialAppEvents((ev) => {
    capturedAppEvents.push({ title: ev.title, summary: ev.summary, important: ev.important });
  });
  publishSpatialAppEvent({
    outputId: 'iui_chess_app_1',
    title: '国际象棋对弈',
    summary: '红方炮二平五，Hi0 应马8进7',
    important: true,
  });
  unsubAppEv();
  assert.equal(capturedAppEvents.length, 1);
  assert.equal(capturedAppEvents[0]?.summary, '红方炮二平五，Hi0 应马8进7');
  assert.equal(capturedAppEvents[0]?.important, true);

  // Aborting one unfinished deliverable must preserve completed sibling cards on the Spatial Canvas
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_parallel_pending',
    kind: 'html',
    title: '围棋对弈',
    status: 'synthesizing',
    final: false,
  });
  assert.equal(getSpatialDeliverables().length, 3);
  abortUnfinishedSpatialDeliverable('iui_parallel_pending');
  assert.equal(
    getSpatialDeliverables().length,
    2,
    'Aborting one pending build must keep completed sibling cards intact',
  );

  // Verify stashing a synthesizing card lets background generation update the stashed item silently
  resetSpatialDeliverableForTest();
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_bg_xiangqi',
    kind: 'html',
    title: '中国象棋',
    status: 'synthesizing',
    final: false,
  });
  dismissSpatialDeliverable('iui_bg_xiangqi');
  assert.equal(getSpatialDeliverable(), null);
  const pulseBeforeDone = getStashedDeliverableSnapshot().pulseSeq;
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_bg_xiangqi',
    kind: 'html',
    title: '中国象棋',
    html: safeHtml,
    previewUrl: 'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html',
    status: 'completed',
    final: true,
    savedOutputPath: '/workspace/out/xiangqi.html',
  });
  assert.equal(getSpatialDeliverable(), null, 'Completed background update must not pop over user workspace');
  const stashedAfterDone = getStashedDeliverableSnapshot();
  assert.ok(stashedAfterDone.pulseSeq > pulseBeforeDone, 'Completion must pulse stashed pill');
  assert.equal(stashedAfterDone.item?.synthesizing, false);
  assert.equal(
    stashedAfterDone.item?.previewUrl,
    'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html',
  );
  const restored = restoreStashedDeliverable();
  assert.equal(restored?.final, true);
  assert.equal(restored?.previewUrl, 'http://127.0.0.1:50641/preview/cafe1234/out/xiangqi.html');

  // Verify A2UI-style in-place refinement: re-synthesizing an existing outputId preserves current
  // rendered document seamlessly while streaming (no duplicate card and no flash-to-blank)
  resetSpatialDeliverableForTest();
  const initialWeather = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_weather_ny',
    kind: 'hi0-ui',
    title: '纽约天气',
    text: '```hi0-ui\n{"version":1,"id":"ny-w","title":"纽约天气","root":{"type":"hero-stat","icon":"sun","value":50,"unit":"°F","label":"Clear"}}\n```',
    status: 'completed',
    final: true,
    updatedAt: 10_000,
  });
  assert.equal(getSpatialDeliverables().length, 1);
  assert.equal(initialWeather?.document?.title, '纽约天气');

  const refiningWeather = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_weather_ny',
    kind: 'hi0-ui',
    title: '纽约天气',
    status: 'synthesizing',
    final: false,
    updatedAt: 25_000,
  });
  assert.equal(getSpatialDeliverables().length, 1, 'In-place update must not spawn a duplicate card');
  assert.equal(refiningWeather?.synthesizing, false, 'Existing document stays visible instead of blanking out');
  assert.equal(refiningWeather?.streaming, true, 'Card enters calm streaming pulse while refining');
  assert.equal(refiningWeather?.startedAt, 25_000, 'Elapsed timer resets cleanly for the in-place refinement');
  assert.ok(refiningWeather?.document, 'Previous rendered document remains intact while refining');

  const refinedWeather = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_weather_ny',
    kind: 'hi0-ui',
    title: '纽约天气',
    text: '```hi0-ui\n{"version":1,"id":"ny-w","title":"纽约天气","root":{"type":"hero-stat","icon":"sun","value":10,"unit":"°C","label":"晴朗"}}\n```',
    status: 'completed',
    final: true,
    updatedAt: 27_000,
  });
  assert.equal(getSpatialDeliverables().length, 1);
  assert.equal(refinedWeather?.final, true);
  assert.match(refinedWeather?.rawText ?? '', /°C/);

  // Verify streaming fade-in subtitle tokenizer & adaptive reveal cadence
  const {
    computeStreamingRevealDelayMs,
    countCommonPrefixTokens,
    tokenizeStreamingSubtitle,
  } = await import('../src/managed-agent/live-duplex-timeline');
  assert.deepEqual(tokenizeStreamingSubtitle('今天天气不错，Hi0 ready!'), [
    '今',
    '天',
    '天',
    '气',
    '不',
    '错',
    '，',
    'Hi0 ',
    'ready',
    '!',
  ]);
  assert.equal(
    countCommonPrefixTokens(['今', '天', '天'], ['今', '天', '天', '气', '不', '错']),
    3,
  );
  // Speech-paced cadence: smooth ~165-178ms/char near the live edge, staying calm (>= 105ms) even on isFinal
  assert.ok(computeStreamingRevealDelayMs(2, false, '天') >= 150);
  assert.ok(computeStreamingRevealDelayMs(3, false, '天') > computeStreamingRevealDelayMs(14, false, '天'));
  assert.ok(computeStreamingRevealDelayMs(14, false, '天') >= 100);
  assert.ok(
    computeStreamingRevealDelayMs(20, true, '天') >= 105,
    'isFinal arriving ahead of audio must never turbo-dump subtitles at 38ms/char',
  );
  assert.ok(computeStreamingRevealDelayMs(4, false, '，') < computeStreamingRevealDelayMs(4, false, '天'));

  resetSpatialDeliverableForTest();
});

test('GeminiLiveWebRtcClient preserves native NetEQ jitter buffer, never mutes normal follow-ups, and suppresses only on real output.interrupted', async () => {
  const { GeminiLiveWebRtcClient } = await import('../src/managed-agent/gemini-live-webrtc-client');
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');

  let dcRef: {
    label: string;
    readyState: string;
    binaryType: string;
    onopen: (() => void) | null;
    onmessage: ((ev: { data: unknown }) => void) | null;
    onerror: (() => void) | null;
    onclose: (() => void) | null;
    send: (msg: string) => void;
    close: () => void;
  } | null = null;

  const fakeReceiver: {
    track: { kind: string };
    jitterBufferTarget: number | null;
    playoutDelayHint: number;
  } = {
    track: { kind: 'audio' },
    jitterBufferTarget: 200,
    playoutDelayHint: 0.25,
  };

  let onTrackCb: ((ev: unknown) => void) | null = null;
  const fakePc = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    localDescription: null as RTCSessionDescriptionInit | null,
    sctp: { maxMessageSize: 65_536 },
    set ontrack(fn: ((ev: unknown) => void) | null) {
      onTrackCb = fn;
    },
    get ontrack(): ((ev: unknown) => void) | null {
      return onTrackCb;
    },
    ondatachannel: null as ((ev: unknown) => void) | null,
    onconnectionstatechange: null as (() => void) | null,
    oniceconnectionstatechange: null as (() => void) | null,
    addTrack: () => ({}),
    addTransceiver: () => ({}),
    getReceivers: () => [fakeReceiver],
    createDataChannel: (label: string) => {
      dcRef = {
        label,
        readyState: 'open',
        binaryType: 'arraybuffer',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => undefined,
        close: () => undefined,
      };
      return dcRef;
    },
    createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\nm=audio 9\r\n' }),
    setLocalDescription: async (d: RTCSessionDescriptionInit) => {
      fakePc.localDescription = d;
    },
    setRemoteDescription: async () => undefined,
    close: () => undefined,
  };

  const fakeAudioEl = {
    volume: 0.85,
    muted: false,
    srcObject: null as unknown,
    play: () => Promise.resolve(),
    pause: () => undefined,
    remove: () => undefined,
  };
  const sink = new WebRtcAudioPlaybackSink(0.85);
  (sink as unknown as { audioEl: typeof fakeAudioEl }).audioEl = fakeAudioEl;

  const immediateBargeIns: string[] = [];
  const client = new GeminiLiveWebRtcClient({
    mediaStream: { getTracks: () => [{ kind: 'audio' }] } as unknown as MediaStream,
    audioSink: sink,
    sendSignaling: () => true,
    onImmediateBargeIn: (reason) => immediateBargeIns.push(reason),
    peerConnectionFactory: () => fakePc as unknown as RTCPeerConnection,
  });

  await client.start();
  fakePc.ontrack?.({ track: { kind: 'audio' }, receiver: fakeReceiver, streams: [{ getAudioTracks: () => [{ kind: 'audio' }] }] });
  // Native NetEQ adaptive jitter buffer must NEVER be starved to 0ms (prevents dropouts & PLC artifacts)
  assert.equal(fakeReceiver.jitterBufferTarget, 200);
  assert.equal(fakeReceiver.playoutDelayHint, 0.25);

  // Normal turn finishes playing (silent NetEQ) -> user follow-up must NOT mute audioEl.volume!
  dcRef!.onmessage?.({ data: JSON.stringify({ event_type: 'output.audio.start' }) });
  dcRef!.onmessage?.({ data: JSON.stringify({ event_type: 'output.audio.stop' }) });
  dcRef!.onmessage?.({
    data: JSON.stringify({ event_type: 'output.transcript.start', source: 'user', transcript_id: 'tu1' }),
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sink.isSuppressedForBargeIn, false, 'Normal follow-up after audio finished must NEVER mute volume');
  assert.equal(fakeAudioEl.volume, 0.85);
  assert.deepEqual(immediateBargeIns, []);

  // Real interruption (`output.interrupted`) immediately suppresses volume to 0
  dcRef!.onmessage?.({ data: JSON.stringify({ event_type: 'output.audio.start' }) });
  dcRef!.onmessage?.({ data: JSON.stringify({ event_type: 'output.interrupted' }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sink.isSuppressedForBargeIn, true);
  assert.equal(fakeAudioEl.volume, 0, 'Audio element volume must drop to 0 while keeping NetEQ draining');
  assert.equal(sink.sampleSpeakerRms(), 0, 'Suppressed sink must report 0 speaker RMS');
  assert.deepEqual(immediateBargeIns, ['output.interrupted']);

  // Mid-suppression volume adjustment is stored without unmuting early
  sink.setVolume(0.6);
  assert.equal(fakeAudioEl.volume, 0);

  // Next model turn begins -> immediately restores stored volume (0.6)
  dcRef!.onmessage?.({ data: JSON.stringify({ event_type: 'output.audio.start' }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sink.isSuppressedForBargeIn, false);
  assert.equal(fakeAudioEl.volume, 0.6);

  client.close();
  sink.dispose();
});

test('Live Voice tool.call progress stays visible while started and puts SpiritOrb into scanning state', async () => {
  const { reduceLiveVoiceToolCallEvent } = await import('../src/managed-agent/live-voice-helpers');
  const { resolveZeroOrbState } = await import('../src/managed-agent/ZeroSpiritOrb');

  const started = reduceLiveVoiceToolCallEvent(
    null,
    {
      callId: 'tc_bio_1',
      name: 'quick_web_search',
      status: 'started',
      detail: '生物圈最新新闻',
    },
    10_000,
  );
  assert.ok(started);
  assert.equal(started.status, 'started');
  assert.equal(started.startedAt, 10_000);
  assert.equal(started.detail, '生物圈最新新闻');

  // While running, SpiritOrb enters `scanning` for both `quick_web_search` and `open_url_or_app`
  assert.equal(
    resolveZeroOrbState({
      configured: true,
      liveVoiceActive: true,
      isRunning: true,
      activeToolName: 'quick_web_search',
    }),
    'scanning',
  );
  assert.equal(
    resolveZeroOrbState({
      configured: true,
      liveVoiceActive: true,
      isRunning: true,
      activeToolName: 'open_url_or_app',
    }),
    'scanning',
  );

  // Completing preserves original startedAt & detail until short fade-out clears it
  const completed = reduceLiveVoiceToolCallEvent(
    started,
    {
      callId: 'tc_bio_1',
      name: 'quick_web_search',
      status: 'completed',
    },
    12_400,
  );
  assert.ok(completed);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.startedAt, 10_000);
  assert.equal(completed.updatedAt, 12_400);
  assert.equal(completed.detail, '生物圈最新新闻');
});

test('WebRtcPreRollAudioBridge parallel early STT + 0ms replaceTrack commitForFastTranscribe', async () => {
  const { encodePcm16FramesToWavBase64, WebRtcPreRollAudioBridge } = await import(
    '../src/managed-agent/live-audio-output'
  );

  // 1. Valid 44-byte RIFF/WAVE header + Int16LE payload
  const sampleFrame = new Int16Array(320);
  for (let i = 0; i < 320; i += 1) {
    sampleFrame[i] = Math.round(Math.sin(i / 5) * 8000);
  }
  const wavB64 = encodePcm16FramesToWavBase64([sampleFrame], 16_000);
  const wavBytes = Buffer.from(wavB64, 'base64');
  assert.equal(wavBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavBytes.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wavBytes.readUInt32LE(24), 16_000);
  assert.equal(wavBytes.readUInt32LE(40), 640);

  // 2. Early speech trigger after ~440ms pause -> commitForFastTranscribe returns `use_early` & calls replaceTrack immediately
  const rawTrack = { kind: 'audio', id: 'raw_mic_track' };
  const replacedTracks: unknown[] = [];
  const fakeSender = {
    replaceTrack: async (trk: unknown) => {
      replacedTracks.push(trk);
    },
  } as unknown as RTCRtpSender;

  type FakeCaptureCb = (ev: { inputBuffer: { sampleRate: number; getChannelData: () => Float32Array } }) => void;
  const captureHolder: { fn: FakeCaptureCb | null } = { fn: null };
  const fakeCtx = {
    state: 'running',
    createMediaStreamSource: () => ({ connect: () => undefined, disconnect: () => undefined }),
    createAnalyser: () => ({
      fftSize: 256,
      smoothingTimeConstant: 0.5,
      disconnect: () => undefined,
      getFloatTimeDomainData: () => undefined,
    }),
    createGain: () => ({ gain: { value: 1 }, connect: () => undefined, disconnect: () => undefined }),
    createScriptProcessor: () => {
      const node = {
        onaudioprocess: null as FakeCaptureCb | null,
        connect: () => {
          captureHolder.fn = node.onaudioprocess;
        },
        disconnect: () => undefined,
      };
      return node;
    },
  } as unknown as AudioContext;

  const earlyPayloads: Array<{ frames: number; durationMs: number; wavLen: number }> = [];
  const bridge = new WebRtcPreRollAudioBridge({
    audioCtx: fakeCtx,
    rawMicStream: { getAudioTracks: () => [rawTrack] } as unknown as MediaStream,
    onEarlySpeechReady: (p) =>
      earlyPayloads.push({ frames: p.frames, durationMs: p.durationMs, wavLen: p.wavBase64.length }),
  });

  assert.ok(captureHolder.fn, 'immediate ScriptProcessor capture must be attached at t=0');
  const voicedFloat = new Float32Array(320).fill(0.18);
  const quietFloat = new Float32Array(320).fill(0.0005);
  for (let i = 0; i < 10; i += 1) {
    captureHolder.fn({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
  }
  for (let i = 0; i < 24; i += 1) {
    captureHolder.fn({ inputBuffer: { sampleRate: 16_000, getChannelData: () => quietFloat } });
  }

  assert.equal(earlyPayloads.length, 1, 'onEarlySpeechReady must fire once after ~440ms post-speech pause');
  assert.ok((earlyPayloads[0]?.wavLen ?? 0) > 100);

  const committed = bridge.commitForFastTranscribe(fakeSender);
  assert.equal(committed.mode, 'use_early');
  assert.deepEqual(replacedTracks, [rawTrack], 'replaceTrack must hot-swap raw hardware mic at 0ms');
  bridge.dispose();
});

test('LoopbackWebRtcPcmSink routes post-failure PCM to fallback BufferSource when audioWorklet.addModule rejects, and cleans up on flush/dispose/close', async () => {
  const { LoopbackWebRtcPcmSink } = await import('../src/managed-agent/live-audio-output');

  const createMockAudioCtx = (addModuleImpl: (url: string) => Promise<void>) => {
    const startedSources: Array<{ startAt: number; firstSample: number; duration: number }> = [];
    const stoppedSources: number[] = [];
    let currentTime = 10.0;
    const ctx = {
      state: 'running' as AudioContextState,
      get currentTime() {
        return currentTime;
      },
      set currentTime(t: number) {
        currentTime = t;
      },
      destination: {},
      audioWorklet: {
        addModule: addModuleImpl,
      },
      resume: async () => undefined,
      createGain: () => ({
        gain: {
          value: 1.0,
          setTargetAtTime: () => undefined,
        },
        connect: () => undefined,
        disconnect: () => undefined,
      }),
      createAnalyser: () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect: () => undefined,
        disconnect: () => undefined,
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      }),
      createBuffer: (_ch: number, len: number, rate: number) => {
        const data = new Float32Array(len);
        return {
          duration: len / rate,
          getChannelData: () => data,
        };
      },
      createBufferSource: () => {
        const src = {
          buffer: null as { duration: number; getChannelData: () => Float32Array } | null,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: (when = 0) => {
            startedSources.push({
              startAt: when,
              firstSample: src.buffer?.getChannelData()[0] ?? 0,
              duration: src.buffer?.duration ?? 0,
            });
          },
          stop: (when = 0) => {
            stoppedSources.push(when);
          },
        };
        return src;
      },
    };
    return { ctx: ctx as unknown as AudioContext, rawCtx: ctx, startedSources, stoppedSources };
  };

  const createDeferredAddModule = () => {
    let resolveCalled!: () => void;
    let rejectModule!: (err: Error) => void;
    const called = new Promise<void>((resolve) => {
      resolveCalled = resolve;
    });
    const addModule = () => {
      resolveCalled();
      return new Promise<void>((_resolve, reject) => {
        rejectModule = reject;
      });
    };
    return { addModule, called, reject: (err: Error) => rejectModule(err) };
  };

  const prevAudioWorkletNode = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = class MockAudioWorkletNode {};

  try {
    // 1. Pre-failure queued chunks AND all 10 post-failure chunks play in arrival order after addModule rejects
    const mod1 = createDeferredAddModule();
    const deferred = createMockAudioCtx(mod1.addModule);
    const transitions: boolean[] = [];
    const sink = new LoopbackWebRtcPcmSink({
      audioCtx: deferred.ctx,
      initialVolume: 0.85,
      onPlaybackActiveChange: (active) => transitions.push(active),
    });

    const initPromise = sink.init();
    await mod1.called;
    // Queue 2 chunks while addModule is still pending
    sink.enqueuePcm(new Float32Array(2_400).fill(0.11), 24_000);
    sink.enqueuePcm(new Float32Array(2_400).fill(0.12), 24_000);
    assert.equal(deferred.startedSources.length, 0, 'chunks wait in pendingBeforeWorklet while addModule is pending');

    // Reject addModule -> pre-failure chunks drain immediately to fallback BufferSource
    mod1.reject(new Error('AudioWorklet addModule blocked'));
    await initPromise;
    assert.equal(deferred.startedSources.length, 2);
    assert.ok(Math.abs(deferred.startedSources[0]!.firstSample - 0.11) < 1e-6);
    assert.ok(Math.abs(deferred.startedSources[1]!.firstSample - 0.12) < 1e-6);

    // Enqueue 10 post-failure chunks -> none trap in pendingBeforeWorklet; all 10 start immediately
    for (let i = 1; i <= 10; i += 1) {
      sink.enqueuePcm(new Float32Array(2_400).fill(0.2 + i * 0.01), 24_000);
    }
    assert.equal(deferred.startedSources.length, 12);
    assert.equal(sink.isOutputActive(), true);
    assert.deepEqual(transitions, [true]);
    for (let i = 1; i <= 10; i += 1) {
      assert.ok(
        Math.abs(deferred.startedSources[1 + i]!.firstSample - (0.2 + i * 0.01)) < 1e-5,
        `post-failure chunk #${i} must play in strict arrival order`,
      );
    }

    // flush() after worklet failure stops all 12 active fallbackSources and resets fallbackNextPlaySec
    sink.flush();
    assert.equal(deferred.stoppedSources.length, 12);
    assert.equal(sink.isOutputActive(), false);
    assert.deepEqual(transitions, [true, false]);

    // Next chunk after flush schedules at currentTime + 0.02 (not after previously flushed 1.2s schedule)
    deferred.rawCtx.currentTime = 10.05;
    sink.enqueuePcm(new Float32Array(2_400).fill(0.55), 24_000);
    assert.equal(deferred.startedSources.length, 13);
    assert.ok(Math.abs(deferred.startedSources[12]!.startAt - 10.07) < 1e-6);
    sink.dispose();

    // 2. flush() while addModule is pending clears pendingBeforeWorklet so stale chunks never play on rejection
    const mod2 = createDeferredAddModule();
    const flushPending = createMockAudioCtx(mod2.addModule);
    const flushSink = new LoopbackWebRtcPcmSink({
      audioCtx: flushPending.ctx,
      initialVolume: 0.8,
    });
    const flushInit = flushSink.init();
    await mod2.called;
    flushSink.enqueuePcm(new Float32Array(2_400).fill(0.31), 24_000);
    flushSink.flush();
    mod2.reject(new Error('addModule failed after flush'));
    await flushInit;
    assert.equal(flushPending.startedSources.length, 0, 'flushed pre-worklet chunks must not play when addModule rejects');
    flushSink.enqueuePcm(new Float32Array(2_400).fill(0.41), 24_000);
    assert.equal(flushPending.startedSources.length, 1, 'new post-failure chunks play immediately via fallback BufferSource');
    flushSink.dispose();

    // 3. dispose() while addModule is pending skips fallback buffer creation when addModule rejects
    const mod3 = createDeferredAddModule();
    const disposePending = createMockAudioCtx(mod3.addModule);
    const disposedSink = new LoopbackWebRtcPcmSink({
      audioCtx: disposePending.ctx,
      initialVolume: 0.8,
    });
    const disposeInit = disposedSink.init();
    await mod3.called;
    disposedSink.enqueuePcm(new Float32Array(2_400).fill(0.51), 24_000);
    disposedSink.dispose();
    mod3.reject(new Error('addModule failed after dispose'));
    await disposeInit;
    assert.equal(disposePending.startedSources.length, 0, 'disposed sink must not create fallback buffers');

    // 4. Context closure while addModule is pending skips fallback buffer creation when addModule rejects
    const mod4 = createDeferredAddModule();
    const closePending = createMockAudioCtx(mod4.addModule);
    const closedSink = new LoopbackWebRtcPcmSink({
      audioCtx: closePending.ctx,
      initialVolume: 0.8,
    });
    const closeInit = closedSink.init();
    await mod4.called;
    closedSink.enqueuePcm(new Float32Array(2_400).fill(0.61), 24_000);
    closePending.rawCtx.state = 'closed';
    mod4.reject(new Error('addModule failed after context close'));
    await closeInit;
    assert.equal(closePending.startedSources.length, 0, 'closed AudioContext must not create fallback buffers');
  } finally {
    if (prevAudioWorkletNode === undefined) {
      delete (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    } else {
      (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prevAudioWorkletNode;
    }
  }
});

test('LoopbackWebRtcPcmSink parallelizes WebRTC loopback and AudioWorklet setup, defers PCM drain until routed, and cleans up on mid-init dispose/close', async () => {
  const { LoopbackWebRtcPcmSink } = await import('../src/managed-agent/live-audio-output');

  const g = globalThis as unknown as {
    AudioWorkletNode?: unknown;
    RTCPeerConnection?: unknown;
    document?: unknown;
    MediaStream?: unknown;
  };
  const prevAudioWorkletNode = g.AudioWorkletNode;
  const prevRtcPeerConnection = g.RTCPeerConnection;
  const prevDocument = g.document;
  const prevMediaStream = g.MediaStream;

  interface MockAudioEl {
    autoplay: boolean;
    playsInline?: boolean;
    muted: boolean;
    volume: number;
    srcObject: unknown;
    style: Record<string, string>;
    paused: boolean;
    removed: boolean;
    setAttribute: (k: string, v: string) => void;
    play: () => Promise<void>;
    pause: () => void;
    remove: () => void;
  }

  interface MockPcInstance {
    signalingState: string;
    iceConnectionState: string;
    connectionState: string;
    closed: boolean;
    onicecandidate: ((ev: { candidate: unknown }) => void) | null;
    oniceconnectionstatechange: (() => void) | null;
    ontrack: ((ev: { track: unknown; streams?: unknown[] }) => void) | null;
    addTrack: (track: unknown, stream: unknown) => void;
    createOffer: () => Promise<{ type: string; sdp: string }>;
    createAnswer: () => Promise<{ type: string; sdp: string }>;
    setLocalDescription: (desc: unknown) => Promise<void>;
    setRemoteDescription: (desc: { type?: string }) => Promise<void>;
    addIceCandidate: (cand: unknown) => Promise<void>;
    close: () => void;
  }

  interface MockWorkletInstance {
    connectedTo: unknown[];
    disconnected: boolean;
    postedMessages: Array<{ type: string; samples?: Float32Array; sampleRateHz?: number }>;
    port: {
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: (msg: { type: string; samples?: Float32Array; sampleRateHz?: number }) => void;
    };
    connect: (dest: unknown) => void;
    disconnect: () => void;
  }

  const createHarness = () => {
    const events: string[] = [];
    const createdPcs: MockPcInstance[] = [];
    const createdAudioEls: MockAudioEl[] = [];
    const createdWorklets: MockWorkletInstance[] = [];
    const analyserConnections: unknown[] = [];
    const startedSources: Array<{ firstSample: number }> = [];
    let stoppedTracks = 0;

    let resolveAddModuleCalled!: () => void;
    const addModuleCalled = new Promise<void>((resolve) => {
      resolveAddModuleCalled = resolve;
    });
    let resolveAddModule!: () => void;
    let rejectAddModule!: (err: Error) => void;
    const addModulePromise = new Promise<void>((resolve, reject) => {
      resolveAddModule = resolve;
      rejectAddModule = reject;
    });

    let resolveSdpReady!: () => void;
    const sdpReady = new Promise<void>((resolve) => {
      resolveSdpReady = resolve;
    });

    const destination = { kind: 'ctx.destination' };
    const mediaTrack = {
      kind: 'audio',
      stopped: false,
      stop: () => {
        if (!mediaTrack.stopped) {
          mediaTrack.stopped = true;
          stoppedTracks += 1;
        }
      },
    };
    const mediaDest = {
      kind: 'mediaDest',
      stream: {
        getAudioTracks: () => [mediaTrack],
        getTracks: () => [mediaTrack],
      },
    };

    const rawCtx = {
      state: 'running' as AudioContextState,
      currentTime: 1.0,
      destination,
      audioWorklet: {
        addModule: () => {
          events.push('addModule:start');
          resolveAddModuleCalled();
          return addModulePromise;
        },
      },
      resume: async () => undefined,
      createMediaStreamDestination: () => mediaDest,
      createGain: () => ({
        gain: { value: 1.0, setTargetAtTime: () => undefined },
        connect: () => undefined,
        disconnect: () => undefined,
      }),
      createAnalyser: () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect: (target: unknown) => {
          analyserConnections.push(target);
          events.push(
            target === mediaDest
              ? 'analyser:connect:mediaDest'
              : target === destination
                ? 'analyser:connect:destination'
                : 'analyser:connect:other',
          );
        },
        disconnect: () => undefined,
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      }),
      createBuffer: (_ch: number, len: number, rate: number) => {
        const data = new Float32Array(len);
        return { duration: len / rate, getChannelData: () => data };
      },
      createBufferSource: () => {
        const src = {
          buffer: null as { duration: number; getChannelData: () => Float32Array } | null,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => {
            events.push('bufferSource:start');
            startedSources.push({ firstSample: src.buffer?.getChannelData()[0] ?? 0 });
          },
          stop: () => undefined,
        };
        return src;
      },
    };

    g.document = {
      body: {
        appendChild: (el: MockAudioEl) => el,
      },
      createElement: () => {
        const el: MockAudioEl = {
          autoplay: false,
          muted: false,
          volume: 1,
          srcObject: null,
          style: {},
          paused: false,
          removed: false,
          setAttribute: () => undefined,
          play: async () => undefined,
          pause: () => {
            el.paused = true;
          },
          remove: () => {
            el.removed = true;
          },
        };
        createdAudioEls.push(el);
        return el;
      },
    };

    g.MediaStream = class MockMediaStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
    };

    g.RTCPeerConnection = class MockRTCPeerConnection implements MockPcInstance {
      signalingState = 'stable';
      iceConnectionState = 'new';
      connectionState = 'new';
      closed = false;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      ontrack: ((ev: { track: unknown; streams?: unknown[] }) => void) | null = null;

      constructor() {
        createdPcs.push(this);
      }
      addTrack() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0' };
      }
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0' };
      }
      async setLocalDescription() {}
      async setRemoteDescription(desc: { type?: string }) {
        if (desc?.type === 'answer') {
          events.push('loopback:sdpReady');
          resolveSdpReady();
        }
      }
      async addIceCandidate() {}
      close() {
        this.closed = true;
        this.signalingState = 'closed';
        this.iceConnectionState = 'closed';
      }
    };

    g.AudioWorkletNode = class MockAudioWorkletNode implements MockWorkletInstance {
      connectedTo: unknown[] = [];
      disconnected = false;
      postedMessages: Array<{ type: string; samples?: Float32Array; sampleRateHz?: number }> = [];
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: (msg: { type: string; samples?: Float32Array; sampleRateHz?: number }) => {
          events.push(`worklet:post:${msg.type}`);
          this.postedMessages.push(msg);
        },
      };
      constructor() {
        createdWorklets.push(this);
      }
      connect(dest: unknown) {
        this.connectedTo.push(dest);
      }
      disconnect() {
        this.disconnected = true;
      }
    };

    return {
      ctx: rawCtx as unknown as AudioContext,
      rawCtx,
      events,
      createdPcs,
      createdAudioEls,
      createdWorklets,
      analyserConnections,
      startedSources,
      mediaDest,
      destination,
      getStoppedTracks: () => stoppedTracks,
      addModuleCalled,
      sdpReady,
      resolveAddModule,
      rejectAddModule,
      completeLoopback: () => {
        const [pc1, pc2] = createdPcs;
        assert.ok(pc1 && pc2, 'both loopback RTCPeerConnections must exist');
        pc2.ontrack?.({ track: mediaTrack, streams: [mediaDest.stream] });
        pc1.iceConnectionState = 'connected';
        pc2.iceConnectionState = 'connected';
        pc1.oniceconnectionstatechange?.();
      },
      failLoopback: () => {
        const [pc1] = createdPcs;
        assert.ok(pc1, 'pc1 must exist');
        pc1.iceConnectionState = 'failed';
        pc1.oniceconnectionstatechange?.();
      },
    };
  };

  try {
    // 1. audioWorklet.addModule starts before WebRTC loopback resolves; early PCM drains only after analyser connects to mediaDest
    {
      const h = createHarness();
      const sink = new LoopbackWebRtcPcmSink({ audioCtx: h.ctx, initialVolume: 0.8 });
      const initPromise = sink.init();

      await h.addModuleCalled;
      await h.sdpReady;
      assert.equal(h.analyserConnections.length, 0, 'addModule must start before loopback completes');

      // Worklet finishes first while loopback is still negotiating
      h.resolveAddModule();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(h.createdWorklets.length, 1, 'worklet node should be created while loopback is still pending');

      // Enqueue early PCM while worklet is ready but output routing is not yet connected
      sink.enqueuePcm(new Float32Array(240).fill(0.15), 24_000);
      sink.enqueuePcm(new Float32Array(240).fill(0.25), 24_000);
      assert.equal(
        h.createdWorklets[0]!.postedMessages.length,
        0,
        'early PCM must wait until analyser connects to mediaDest',
      );

      // Now complete WebRTC loopback
      h.completeLoopback();
      const route = await initPromise;
      assert.equal(route, 'webrtc_loopback');
      assert.deepEqual(h.analyserConnections, [h.mediaDest]);
      assert.equal(h.createdWorklets[0]!.postedMessages.length, 2);
      assert.ok(Math.abs((h.createdWorklets[0]!.postedMessages[0]!.samples?.[0] ?? 0) - 0.15) < 1e-6);
      assert.ok(Math.abs((h.createdWorklets[0]!.postedMessages[1]!.samples?.[0] ?? 0) - 0.25) < 1e-6);
      assert.ok(
        h.events.indexOf('analyser:connect:mediaDest') < h.events.indexOf('worklet:post:pcm'),
        'analyser must connect to mediaDest before draining queued PCM to worklet',
      );

      // Subsequent PCM posts immediately
      sink.enqueuePcm(new Float32Array(240).fill(0.35), 24_000);
      assert.equal(h.createdWorklets[0]!.postedMessages.length, 3);

      sink.dispose();
      assert.equal(h.createdWorklets[0]!.disconnected, true);
      assert.equal(h.createdPcs.every((pc) => pc.closed), true);
      assert.equal(h.createdAudioEls[0]!.removed, true);
      assert.equal(h.getStoppedTracks(), 1);
    }

    // 2. direct_destination fallback when WebRTC loopback fails while worklet succeeds
    {
      const h = createHarness();
      const sink = new LoopbackWebRtcPcmSink({ audioCtx: h.ctx, initialVolume: 0.75 });
      const initPromise = sink.init();

      await h.addModuleCalled;
      await h.sdpReady;
      h.resolveAddModule();
      await Promise.resolve();
      await Promise.resolve();

      sink.enqueuePcm(new Float32Array(240).fill(0.42), 24_000);
      assert.equal(h.createdWorklets[0]!.postedMessages.length, 0);

      h.failLoopback();
      const route = await initPromise;
      assert.equal(route, 'direct_destination');
      assert.deepEqual(h.analyserConnections, [h.destination]);
      assert.equal(h.createdPcs.every((pc) => pc.closed), true);
      assert.equal(h.createdAudioEls[0]!.removed, true);
      assert.equal(h.getStoppedTracks(), 1);
      assert.equal(h.createdWorklets[0]!.postedMessages.length, 1);
      assert.ok(
        h.events.indexOf('analyser:connect:destination') < h.events.indexOf('worklet:post:pcm'),
        'analyser must connect to ctx.destination before draining queued PCM',
      );
      sink.dispose();
    }

    // 3. audioWorklet.addModule rejects while WebRTC loopback succeeds -> AudioBufferSourceNode plays over webrtc_loopback
    {
      const h = createHarness();
      const sink = new LoopbackWebRtcPcmSink({ audioCtx: h.ctx, initialVolume: 0.75 });
      const initPromise = sink.init();

      await h.addModuleCalled;
      await h.sdpReady;
      h.rejectAddModule(new Error('worklet blocked'));
      await Promise.resolve();
      await Promise.resolve();

      sink.enqueuePcm(new Float32Array(240).fill(0.51), 24_000);
      assert.equal(
        h.startedSources.length,
        0,
        'fallback BufferSource must wait until analyser connects to mediaDest',
      );

      h.completeLoopback();
      const route = await initPromise;
      assert.equal(route, 'webrtc_loopback');
      assert.deepEqual(h.analyserConnections, [h.mediaDest]);
      assert.equal(h.startedSources.length, 1);
      assert.ok(Math.abs(h.startedSources[0]!.firstSample - 0.51) < 1e-6);

      sink.enqueuePcm(new Float32Array(240).fill(0.61), 24_000);
      assert.equal(h.startedSources.length, 2);
      sink.dispose();
    }

    // 4. dispose() during parallel init leaks no audio nodes, peer connections, media tracks, or audio elements
    {
      const h = createHarness();
      const sink = new LoopbackWebRtcPcmSink({ audioCtx: h.ctx, initialVolume: 0.8 });
      const initPromise = sink.init();

      await h.addModuleCalled;
      await h.sdpReady;
      sink.enqueuePcm(new Float32Array(240).fill(0.77), 24_000);
      sink.dispose();

      // Resolving addModule after dispose must not create/connect a worklet node or drain PCM
      h.resolveAddModule();
      await initPromise;
      assert.equal(h.createdWorklets.length, 0, 'disposed sink must not instantiate AudioWorkletNode');
      assert.equal(h.analyserConnections.length, 0, 'disposed sink must not connect analyser');
      assert.equal(h.startedSources.length, 0, 'disposed sink must not start fallback sources');
      assert.equal(h.createdPcs.every((pc) => pc.closed), true, 'both RTCPeerConnections must be closed');
      assert.equal(h.createdAudioEls[0]!.removed, true, 'attached audio element must be removed');
      assert.equal(h.getStoppedTracks(), 1, 'mediaDest audio track must be stopped');
    }

    // 5. AudioContext close while worklet already created and loopback still pending cleans up all resources
    {
      const h = createHarness();
      const sink = new LoopbackWebRtcPcmSink({ audioCtx: h.ctx, initialVolume: 0.8 });
      const initPromise = sink.init();

      await h.addModuleCalled;
      await h.sdpReady;
      h.resolveAddModule();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(h.createdWorklets.length, 1);

      sink.enqueuePcm(new Float32Array(240).fill(0.88), 24_000);
      h.rawCtx.state = 'closed';
      h.completeLoopback();
      await initPromise;

      assert.equal(h.createdWorklets[0]!.disconnected, true, 'worklet node must be disconnected when ctx closes mid-init');
      assert.equal(h.createdWorklets[0]!.postedMessages.length, 0, 'closed ctx must not drain PCM to worklet');
      assert.equal(h.analyserConnections.length, 0, 'closed ctx must not connect analyser');
      assert.equal(h.createdPcs.every((pc) => pc.closed), true, 'both RTCPeerConnections must be closed');
      assert.equal(h.createdAudioEls[0]!.removed, true, 'attached audio element must be removed');
      assert.equal(h.getStoppedTracks(), 1, 'mediaDest audio track must be stopped');
    }
  } finally {
    if (prevAudioWorkletNode === undefined) {
      delete g.AudioWorkletNode;
    } else {
      g.AudioWorkletNode = prevAudioWorkletNode;
    }
    if (prevRtcPeerConnection === undefined) {
      delete g.RTCPeerConnection;
    } else {
      g.RTCPeerConnection = prevRtcPeerConnection;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevMediaStream === undefined) {
      delete g.MediaStream;
    } else {
      g.MediaStream = prevMediaStream;
    }
  }
});

test('LoopbackWebRtcPcmSink falls back after sustained disconnected grace period, cancels on transient recovery, handles connectionState failures, and clears timer on dispose', async () => {
  const { LoopbackWebRtcPcmSink } = await import('../src/managed-agent/live-audio-output');

  const g = globalThis as unknown as {
    AudioWorkletNode?: unknown;
    RTCPeerConnection?: unknown;
    document?: unknown;
    MediaStream?: unknown;
  };
  const prevAudioWorkletNode = g.AudioWorkletNode;
  const prevRtcPeerConnection = g.RTCPeerConnection;
  const prevDocument = g.document;
  const prevMediaStream = g.MediaStream;

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  interface MockAudioEl {
    autoplay: boolean;
    playsInline?: boolean;
    muted: boolean;
    volume: number;
    srcObject: unknown;
    style: Record<string, string>;
    paused: boolean;
    removed: boolean;
    setAttribute: (k: string, v: string) => void;
    play: () => Promise<void>;
    pause: () => void;
    remove: () => void;
  }

  interface MockPcInstance {
    signalingState: string;
    iceConnectionState: string;
    connectionState: string;
    closed: boolean;
    onicecandidate: ((ev: { candidate: unknown }) => void) | null;
    oniceconnectionstatechange: (() => void) | null;
    onconnectionstatechange: (() => void) | null;
    ontrack: ((ev: { track: unknown; streams?: unknown[] }) => void) | null;
    addTrack: (track: unknown, stream: unknown) => void;
    createOffer: () => Promise<{ type: string; sdp: string }>;
    createAnswer: () => Promise<{ type: string; sdp: string }>;
    setLocalDescription: (desc: unknown) => Promise<void>;
    setRemoteDescription: (desc: { type?: string }) => Promise<void>;
    addIceCandidate: (cand: unknown) => Promise<void>;
    close: () => void;
  }

  const createConnectedLoopback = async (graceMs = 60) => {
    const createdPcs: MockPcInstance[] = [];
    const createdAudioEls: MockAudioEl[] = [];
    const analyserConnections: unknown[] = [];
    let stoppedTracks = 0;

    const destination = { kind: 'ctx.destination' };
    const mediaTrack = {
      kind: 'audio',
      stopped: false,
      stop: () => {
        if (!mediaTrack.stopped) {
          mediaTrack.stopped = true;
          stoppedTracks += 1;
        }
      },
    };
    const mediaDest = {
      kind: 'mediaDest',
      stream: {
        getAudioTracks: () => [mediaTrack],
        getTracks: () => [mediaTrack],
      },
    };

    const rawCtx = {
      state: 'running' as AudioContextState,
      currentTime: 1.0,
      destination,
      audioWorklet: {
        addModule: async () => undefined,
      },
      resume: async () => undefined,
      createMediaStreamDestination: () => mediaDest,
      createGain: () => ({
        gain: { value: 1.0, setTargetAtTime: () => undefined },
        connect: () => undefined,
        disconnect: () => undefined,
      }),
      createAnalyser: () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        connect: (target: unknown) => {
          analyserConnections.push(target);
        },
        disconnect: () => undefined,
        getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
      }),
      createBuffer: (_ch: number, len: number, rate: number) => {
        const data = new Float32Array(len);
        return { duration: len / rate, getChannelData: () => data };
      },
      createBufferSource: () => ({
        buffer: null as { duration: number; getChannelData: () => Float32Array } | null,
        onended: null as (() => void) | null,
        connect: () => undefined,
        disconnect: () => undefined,
        start: () => undefined,
        stop: () => undefined,
      }),
    };

    g.document = {
      body: {
        appendChild: (el: MockAudioEl) => el,
      },
      createElement: () => {
        const el: MockAudioEl = {
          autoplay: false,
          muted: false,
          volume: 1,
          srcObject: null,
          style: {},
          paused: false,
          removed: false,
          setAttribute: () => undefined,
          play: async () => undefined,
          pause: () => {
            el.paused = true;
          },
          remove: () => {
            el.removed = true;
          },
        };
        createdAudioEls.push(el);
        return el;
      },
    };

    g.MediaStream = class MockMediaStream {
      tracks: unknown[];
      constructor(tracks: unknown[] = []) {
        this.tracks = tracks;
      }
    };

    let resolveSdpReady!: () => void;
    const sdpReady = new Promise<void>((resolve) => {
      resolveSdpReady = resolve;
    });

    g.RTCPeerConnection = class MockRTCPeerConnection implements MockPcInstance {
      signalingState = 'stable';
      iceConnectionState = 'new';
      connectionState = 'new';
      closed = false;
      onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      ontrack: ((ev: { track: unknown; streams?: unknown[] }) => void) | null = null;

      constructor() {
        createdPcs.push(this);
      }
      addTrack() {}
      async createOffer() {
        return { type: 'offer', sdp: 'v=0' };
      }
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0' };
      }
      async setLocalDescription() {}
      async setRemoteDescription(desc: { type?: string }) {
        if (desc?.type === 'answer') {
          resolveSdpReady();
        }
      }
      async addIceCandidate() {}
      close() {
        this.closed = true;
        this.signalingState = 'closed';
        this.iceConnectionState = 'closed';
        this.connectionState = 'closed';
      }
    };

    g.AudioWorkletNode = class MockAudioWorkletNode {
      port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: () => undefined,
      };
      connect() {}
      disconnect() {}
    };

    const sink = new LoopbackWebRtcPcmSink({
      audioCtx: rawCtx as unknown as AudioContext,
      initialVolume: 0.8,
      iceDisconnectedGraceMs: graceMs,
    });
    const initPromise = sink.init();
    await sdpReady;

    const [pc1, pc2] = createdPcs;
    assert.ok(pc1 && pc2, 'both loopback RTCPeerConnections must exist');
    pc2.ontrack?.({ track: mediaTrack, streams: [mediaDest.stream] });
    pc1.iceConnectionState = 'connected';
    pc2.iceConnectionState = 'connected';
    pc1.connectionState = 'connected';
    pc2.connectionState = 'connected';
    pc1.oniceconnectionstatechange?.();

    const route = await initPromise;
    assert.equal(route, 'webrtc_loopback');
    assert.equal(sink.route, 'webrtc_loopback');
    assert.deepEqual(analyserConnections, [mediaDest]);

    return {
      sink,
      pc1,
      pc2,
      createdAudioEls,
      analyserConnections,
      mediaDest,
      destination,
      getStoppedTracks: () => stoppedTracks,
    };
  };

  try {
    // 1. Sustained `disconnected` state promotes to `direct_destination` after the grace window
    {
      const h = await createConnectedLoopback(60);
      h.pc1.iceConnectionState = 'disconnected';
      h.pc1.oniceconnectionstatechange?.();

      // Still on webrtc_loopback before grace window elapses
      assert.equal(h.sink.route, 'webrtc_loopback');
      assert.deepEqual(h.analyserConnections, [h.mediaDest]);

      await sleep(110);

      assert.equal(h.sink.route, 'direct_destination');
      assert.deepEqual(h.analyserConnections, [h.mediaDest, h.destination]);
      assert.equal(h.pc1.closed, true);
      assert.equal(h.pc2.closed, true);
      assert.equal(h.pc1.oniceconnectionstatechange, null);
      assert.equal(h.pc1.onconnectionstatechange, null);
      assert.equal(h.pc2.oniceconnectionstatechange, null);
      assert.equal(h.pc2.onconnectionstatechange, null);
      assert.equal(h.createdAudioEls[0]!.removed, true);
      assert.equal(h.getStoppedTracks(), 1);
      h.sink.dispose();
    }

    // 2. Transient `disconnected` recovery on both peers cancels the timer and preserves `webrtc_loopback`
    {
      const h = await createConnectedLoopback(80);
      h.pc2.iceConnectionState = 'disconnected';
      h.pc2.oniceconnectionstatechange?.();
      assert.equal(h.sink.route, 'webrtc_loopback');

      await sleep(25);
      h.pc2.iceConnectionState = 'completed';
      h.pc2.oniceconnectionstatechange?.();

      await sleep(110);
      assert.equal(h.sink.route, 'webrtc_loopback');
      assert.deepEqual(h.analyserConnections, [h.mediaDest]);
      assert.equal(h.pc1.closed, false);
      assert.equal(h.pc2.closed, false);
      h.sink.dispose();
    }

    // 3. Partial recovery (pc1 recovers while pc2 remains disconnected) does NOT cancel fallback
    {
      const h = await createConnectedLoopback(70);
      h.pc1.iceConnectionState = 'disconnected';
      h.pc2.connectionState = 'disconnected';
      h.pc1.oniceconnectionstatechange?.();

      await sleep(20);
      h.pc1.iceConnectionState = 'connected';
      h.pc1.oniceconnectionstatechange?.();

      await sleep(100);
      assert.equal(h.sink.route, 'direct_destination');
      assert.deepEqual(h.analyserConnections, [h.mediaDest, h.destination]);
      h.sink.dispose();
    }

    // 4. Immediate fallback when `connectionState` enters `failed` or `closed`
    for (const terminalState of ['failed', 'closed'] as const) {
      const h = await createConnectedLoopback(200);
      // Start a disconnected timer first, then immediately fail/close via connectionState
      h.pc1.connectionState = 'disconnected';
      h.pc1.onconnectionstatechange?.();
      assert.equal(h.sink.route, 'webrtc_loopback');

      h.pc2.connectionState = terminalState;
      h.pc2.onconnectionstatechange?.();

      assert.equal(
        h.sink.route,
        'direct_destination',
        `connectionState=${terminalState} must promote immediately without waiting for grace timer`,
      );
      assert.deepEqual(h.analyserConnections, [h.mediaDest, h.destination]);
      assert.equal(h.pc1.closed, true);
      assert.equal(h.pc2.closed, true);
      h.sink.dispose();
    }

    // 5. `dispose()` cancels pending disconnect grace timer and never reconnects analyser to destination
    {
      const h = await createConnectedLoopback(60);
      h.pc1.connectionState = 'disconnected';
      h.pc1.onconnectionstatechange?.();
      assert.equal(h.sink.route, 'webrtc_loopback');

      h.sink.dispose();
      assert.equal(h.pc1.oniceconnectionstatechange, null);
      assert.equal(h.pc1.onconnectionstatechange, null);
      assert.equal(h.pc2.oniceconnectionstatechange, null);
      assert.equal(h.pc2.onconnectionstatechange, null);

      await sleep(110);
      assert.deepEqual(
        h.analyserConnections,
        [h.mediaDest],
        'disposed sink must not promote to direct_destination after grace timer window',
      );
    }
  } finally {
    if (prevAudioWorkletNode === undefined) {
      delete g.AudioWorkletNode;
    } else {
      g.AudioWorkletNode = prevAudioWorkletNode;
    }
    if (prevRtcPeerConnection === undefined) {
      delete g.RTCPeerConnection;
    } else {
      g.RTCPeerConnection = prevRtcPeerConnection;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevMediaStream === undefined) {
      delete g.MediaStream;
    } else {
      g.MediaStream = prevMediaStream;
    }
  }
});

test('useLiveDuplexVoice assigns fallbackSinkRef after sink.init() and clears preSinkOutputQueueRef on audio.barge_in', async () => {
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const src = readFileSync(
    resolve(import.meta.dirname, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );

  // 1. activateWebSocketFallback awaits sink.init() and checks epoch before assigning fallbackSinkRef.current
  //    and immediately drains preSinkOutputQueueRef.current afterward so chunks stay in arrival order.
  const initMatch = src.match(
    /const sink = new LoopbackWebRtcPcmSink\([\s\S]*?const route = await sink\.init\(\);[\s\S]*?if \(startEpochRef\.current !== myEpoch \|\| !mountedRef\.current\) \{[\s\S]*?sink\.dispose\(\);[\s\S]*?return;[\s\S]*?\}\s*fallbackSinkRef\.current = sink;\s*if \(preSinkOutputQueueRef\.current\.length > 0\)/,
  );
  assert.ok(
    initMatch,
    'fallbackSinkRef.current must be assigned after await sink.init() and epoch check, immediately before draining preSinkOutputQueueRef',
  );
  const beforeInitBlock = src.slice(
    src.indexOf('const sink = new LoopbackWebRtcPcmSink('),
    src.indexOf('const route = await sink.init();'),
  );
  assert.equal(
    beforeInitBlock.includes('fallbackSinkRef.current = sink'),
    false,
    'fallbackSinkRef.current must not be assigned before await sink.init()',
  );

  // 2. audio.barge_in clears preSinkOutputQueueRef.current before flushing fallbackSinkRef.current
  const bargeInMatch = src.match(
    /case 'audio\.barge_in': \{\s*if \(transportModeRef\.current === 'websocket'\) \{\s*preSinkOutputQueueRef\.current\.length = 0;\s*fallbackSinkRef\.current\?\.flush\(\);/,
  );
  assert.ok(
    bargeInMatch,
    'audio.barge_in websocket handler must clear preSinkOutputQueueRef.current.length = 0 before flushing fallbackSinkRef.current',
  );
});

async function loadWorkletProcessor(relativePath: string, sampleRateHz: number) {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const fileUrl = new URL(relativePath, import.meta.url);
  const code = readFileSync(fileUrl, 'utf8');
  const registered = new Map<string, new () => unknown>();
  const posted: unknown[] = [];

  class MockAudioWorkletProcessor {
    port = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage: (msg: unknown) => {
        posted.push(msg);
      },
    };
  }

  const context = vm.createContext({
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    registerProcessor: (name: string, ctor: new () => unknown) => {
      registered.set(name, ctor);
    },
    sampleRate: sampleRateHz,
    Float32Array,
    Int16Array,
    Math,
  });
  vm.runInContext(code, context);
  return { registered, posted };
}

test('live-mic-capture worklet: 8kHz upsampling, 48kHz downsampling, and full-frame 320-sample RMS', async () => {
  // 1. 8 kHz Bluetooth HFP upsampling -> 2:1 linear interpolation across quanta (no 2x-speed audio)
  {
    const { registered, posted } = await loadWorkletProcessor(
      '../public/worklets/live-mic-capture.js',
      8_000,
    );
    const Ctor = registered.get('hi0-live-mic-capture') as new () => {
      process: (inputs: Float32Array[][]) => boolean;
    };
    assert.ok(Ctor, 'hi0-live-mic-capture processor must register');
    const proc = new Ctor();

    // Feed 10 quanta (1280 samples @ 8 kHz = 160 ms) of a 400 Hz sine wave -> expect ~2560 samples @ 16 kHz = 7-8 frames
    const totalInputSamples = 128 * 10;
    const allInput = new Float32Array(totalInputSamples);
    for (let i = 0; i < totalInputSamples; i += 1) {
      allInput[i] = Math.sin((2 * Math.PI * 400 * i) / 8_000) * 0.5;
    }
    for (let offset = 0; offset < totalInputSamples; offset += 128) {
      proc.process([[allInput.subarray(offset, offset + 128)]]);
    }
    const frames = posted as Array<{ pcmBuffer: ArrayBuffer; rms: number }>;
    // 1280 input samples @ 8kHz = 2559 output samples @ 16kHz -> floor(2559 / 320) = 7 full 320-sample frames
    // (old broken worklet emitted at most 1280 samples = 4 frames, playing at 2x speed)
    assert.equal(frames.length, 7);
    for (const f of frames) {
      assert.equal(f.pcmBuffer.byteLength, 640);
    }

    // Verify 400 Hz sine periodicity at 16 kHz (period = 40 samples) and smooth interpolation at quantum boundary
    const firstFrame = new Int16Array(frames[0]!.pcmBuffer);
    // Sample 1 should be interpolated midpoint between input[0] (0) and input[1] (sin(2*pi*400/8000)*0.5)
    const expectedMid = Math.round(((allInput[0]! + allInput[1]!) / 2) * 32767);
    assert.ok(
      Math.abs((firstFrame[1] ?? 0) - expectedMid) <= 2,
      `Expected linear midpoint ${expectedMid}, got ${firstFrame[1]}`,
    );
    // Check quantum boundary interpolation (index 255 in first frame = midpoint between input[127] and input[128])
    const expectedSeam = Math.round(((allInput[127]! + allInput[128]!) / 2) * 32767);
    assert.ok(
      Math.abs((firstFrame[255] ?? 0) - expectedSeam) <= 2,
      `Expected smooth quantum-boundary interpolation ${expectedSeam}, got ${firstFrame[255]}`,
    );
  }

  // 2. 48 kHz downsampling -> exact 3:1 rate (960 input samples -> 320 output samples = 1 frame)
  {
    const { registered, posted } = await loadWorkletProcessor(
      '../public/worklets/live-mic-capture.js',
      48_000,
    );
    const Ctor = registered.get('hi0-live-mic-capture') as new () => {
      process: (inputs: Float32Array[][]) => boolean;
    };
    const proc = new Ctor();

    // Feed 15 quanta (1920 samples @ 48 kHz = 40 ms) -> exact 640 output samples = 2 frames
    for (let q = 0; q < 15; q += 1) {
      const quantum = new Float32Array(128);
      for (let i = 0; i < 128; i += 1) {
        const idx = q * 128 + i;
        quantum[i] = Math.sin((2 * Math.PI * 440 * idx) / 48_000) * 0.5;
      }
      proc.process([[quantum]]);
    }
    const frames = posted as Array<{ pcmBuffer: ArrayBuffer; rms: number }>;
    assert.equal(frames.length, 2);
    assert.equal(frames[0]!.pcmBuffer.byteLength, 640);
    assert.equal(frames[1]!.pcmBuffer.byteLength, 640);
    // RMS of 0.5-amplitude sine wave is ~0.3535
    assert.ok(
      frames[0]!.rms > 0.33 && frames[0]!.rms < 0.38,
      `Expected 48kHz sine RMS ~0.3535, got ${frames[0]!.rms}`,
    );
  }

  // 3. Full-frame RMS accumulates across all 320 output samples (not reset per 128-sample quantum)
  {
    const { registered, posted } = await loadWorkletProcessor(
      '../public/worklets/live-mic-capture.js',
      16_000,
    );
    const Ctor = registered.get('hi0-live-mic-capture') as new () => {
      process: (inputs: Float32Array[][]) => boolean;
    };
    const proc = new Ctor();

    // Quantum 1 (128 samples): loud 0.5 DC
    // Quantum 2 (128 samples): loud 0.5 DC
    // Quantum 3 (128 samples): silence 0.0 (first 64 samples finish frame 1, remaining 64 start frame 2)
    proc.process([[new Float32Array(128).fill(0.5)]]);
    proc.process([[new Float32Array(128).fill(0.5)]]);
    proc.process([[new Float32Array(128).fill(0.0)]]);

    const frames = posted as Array<{ pcmBuffer: ArrayBuffer; rms: number }>;
    assert.equal(frames.length, 1);
    // Expected full-frame RMS = sqrt((256 * 0.5^2 + 64 * 0) / 320) = sqrt(0.2) ~= 0.4472
    // (old broken worklet reset sumSq per quantum and would have reported 0!)
    const expectedRms = Math.sqrt((256 * 0.25) / 320);
    assert.ok(
      Math.abs(frames[0]!.rms - expectedRms) < 1e-4,
      `Expected full-frame RMS ${expectedRms.toFixed(4)}, got ${frames[0]!.rms.toFixed(4)}`,
    );

    // Next frame should have sumSq cleanly reset (320 silent samples -> RMS = 0)
    proc.process([[new Float32Array(128).fill(0.0)]]);
    proc.process([[new Float32Array(128).fill(0.0)]]);
    assert.equal(frames.length, 2);
    assert.equal(frames[1]!.rms, 0);
  }
});

test('live-pcm-player worklet: underrun grace window, <25ms tail draining, and instant barge-in flush', async () => {
  const { registered, posted } = await loadWorkletProcessor(
    '../public/worklets/live-pcm-player.js',
    48_000,
  );
  const Ctor = registered.get('hi0-live-pcm-player') as new () => {
    port: { onmessage: ((ev: { data: unknown }) => void) | null };
    process: (_inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
  };
  assert.ok(Ctor, 'hi0-live-pcm-player processor must register');
  const proc = new Ctor();
  const stateEvents = () =>
    (posted as Array<{ type?: string; playing?: boolean }>)
      .filter((m) => m.type === 'state')
      .map((m) => ({ type: m.type, playing: m.playing }));

  // 1. Enqueue 150ms @ 48 kHz (7200 samples > 6720 jitter-hardened 140ms start threshold) -> starts playing
  proc.port.onmessage?.({
    data: { type: 'pcm', samples: new Float32Array(7200).fill(0.4), sampleRateHz: 48_000 },
  });
  const out = new Float32Array(128);
  for (let q = 0; q < 57; q += 1) {
    proc.process([], [[out]]);
  }
  assert.deepEqual(stateEvents(), [{ type: 'state', playing: true }]);

  // 2. Brief underrun (20 empty quanta ~53ms < 83 grace quanta ~220ms) must NOT emit playing: false
  for (let q = 0; q < 20; q += 1) {
    proc.process([], [[out]]);
  }
  assert.deepEqual(
    stateEvents(),
    [{ type: 'state', playing: true }],
    'Brief underrun inside grace window must keep playing=true',
  );

  // 3. Tiny 5ms tail (240 samples < startThreshold) arrives during grace window -> drains immediately!
  proc.port.onmessage?.({
    data: { type: 'pcm', samples: new Float32Array(240).fill(0.3), sampleRateHz: 48_000 },
  });
  let tailEnergy = 0;
  for (let q = 0; q < 2; q += 1) {
    proc.process([], [[out]]);
    for (let i = 0; i < out.length; i += 1) tailEnergy += Math.abs(out[i] ?? 0);
  }
  assert.ok(tailEnergy > 50, 'Tail audio arriving during grace window must drain instead of being stranded');

  // 4. Sustained silence past 220ms grace window eventually emits playing: false
  for (let q = 0; q < 88; q += 1) {
    proc.process([], [[out]]);
  }
  assert.deepEqual(stateEvents(), [
    { type: 'state', playing: true },
    { type: 'state', playing: false },
  ]);

  // 5. Short <140ms ending arriving while stopped drains after short wait instead of staying trapped
  proc.port.onmessage?.({
    data: { type: 'pcm', samples: new Float32Array(300).fill(0.25), sampleRateHz: 48_000 },
  });
  let shortTailEnergy = 0;
  for (let q = 0; q < 66; q += 1) {
    proc.process([], [[out]]);
    for (let i = 0; i < out.length; i += 1) shortTailEnergy += Math.abs(out[i] ?? 0);
  }
  assert.ok(shortTailEnergy > 10, 'Short tail must drain instead of remaining stranded');

  // 6. Instant 0ms barge-in flush still stops playback immediately
  proc.port.onmessage?.({
    data: { type: 'pcm', samples: new Float32Array(12000).fill(0.5), sampleRateHz: 48_000 },
  });
  proc.process([], [[out]]);
  const beforeFlushCount = stateEvents().length;
  proc.port.onmessage?.({ data: { type: 'flush' } });
  const afterFlush = stateEvents();
  assert.equal(afterFlush.length, beforeFlushCount + 1);
  assert.equal(afterFlush[afterFlush.length - 1]?.playing, false);
});

test('useLiveDuplexVoice recovery helpers: mic disconnect/devicechange, AudioContext suspended/interrupted resume, and graceful hangup cancellation', async () => {
  const {
    attachAudioContextResumeGuard,
    attachMicDisconnectRecovery,
    isResumableAudioContextState,
    syncGracefulHangupOnPlaybackTransition,
  } = await import('../src/managed-agent/live-voice-helpers');

  // 1. AudioContext resume guard handles both 'suspended' and 'interrupted' states
  assert.equal(isResumableAudioContextState('suspended'), true);
  assert.equal(isResumableAudioContextState('interrupted'), true);
  assert.equal(isResumableAudioContextState('running'), false);
  assert.equal(isResumableAudioContextState('closed'), false);

  let resumeCount = 0;
  let guardActive = true;
  const observedStates: string[] = [];
  const fakeCtx = {
    state: 'suspended' as string,
    onstatechange: null as (() => void) | null,
    resume: async () => {
      resumeCount += 1;
      fakeCtx.state = 'running';
    },
  };
  const detachGuard = attachAudioContextResumeGuard(fakeCtx as unknown as AudioContext, {
    isActive: () => guardActive,
    onStateChange: (s) => observedStates.push(s),
  });
  assert.equal(resumeCount, 1, 'Initial suspended state triggers resume');

  fakeCtx.state = 'interrupted';
  fakeCtx.onstatechange?.();
  assert.equal(resumeCount, 2, 'Interrupted state triggers resume via onstatechange');
  assert.deepEqual(observedStates, ['interrupted']);

  guardActive = false;
  fakeCtx.state = 'suspended';
  fakeCtx.onstatechange?.();
  assert.equal(resumeCount, 2, 'Stale/inactive guard must not resume');
  detachGuard();
  assert.equal(fakeCtx.onstatechange, null);

  // 2. Mic disconnect recovery: track.onended + debounced devicechange + failure without infinite retries + stale epoch abort
  const makeMockTrack = (id: string, deviceId: string) => {
    const track = {
      id,
      kind: 'audio',
      readyState: 'live' as 'live' | 'ended',
      onended: null as (() => void) | null,
      stopped: false,
      getSettings: () => ({ deviceId }),
      stop: () => {
        track.stopped = true;
        track.readyState = 'ended';
      },
    };
    return track;
  };
  const makeMockStream = (track: ReturnType<typeof makeMockTrack>) =>
    ({
      getTracks: () => [track],
      getAudioTracks: () => [track],
    }) as unknown as MediaStream;

  const track1 = makeMockTrack('t1', 'dev-1');
  const stream1 = makeMockStream(track1);
  const track2 = makeMockTrack('t2', 'dev-2');
  const stream2 = makeMockStream(track2);
  const track3 = makeMockTrack('t3', 'dev-3');
  const stream3 = makeMockStream(track3);

  const listeners = new Map<string, Set<() => void>>();
  const gumQueue: Array<() => Promise<MediaStream>> = [
    async () => stream2,
    async () => stream3,
    async () => {
      throw new Error('No microphone found');
    },
  ];
  let gumCalls = 0;
  const mockMediaDevices = {
    getUserMedia: async () => {
      gumCalls += 1;
      const next = gumQueue.shift();
      if (!next) throw new Error('Unexpected getUserMedia call');
      return next();
    },
    addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn as () => void);
    },
    removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
      listeners.get(type)?.delete(fn as () => void);
    },
  };

  let epochActive = true;
  const replaced: Array<{ nextId: string; reason: string }> = [];
  const failures: Array<{ msg: string; reason: string }> = [];
  const cleanupMic = attachMicDisconnectRecovery({
    initialStream: stream1,
    mediaDevices: mockMediaDevices as unknown as MediaDevices,
    isActive: () => epochActive,
    deviceChangeDebounceMs: 20,
    onStreamReplaced: (nextStream, _prevStream, reason) => {
      replaced.push({ nextId: nextStream.getAudioTracks()[0]?.id ?? '', reason });
    },
    onRecoveryFailed: (err, reason) => {
      failures.push({ msg: err instanceof Error ? err.message : String(err), reason });
    },
  });

  // Trigger track.onended -> recovers to stream2 & stops old track1
  track1.readyState = 'ended';
  track1.onended?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(replaced, [{ nextId: 't2', reason: 'track_ended' }]);
  assert.equal(track1.stopped, true);

  // Trigger rapid devicechange burst -> debounced into single recovery to stream3
  for (const fn of listeners.get('devicechange') ?? []) fn();
  for (const fn of listeners.get('devicechange') ?? []) fn();
  await new Promise((r) => setTimeout(r, 45));
  assert.deepEqual(replaced, [
    { nextId: 't2', reason: 'track_ended' },
    { nextId: 't3', reason: 'devicechange' },
  ]);
  assert.equal(gumCalls, 2);
  assert.equal(track2.stopped, true);

  // Hardware disconnect where getUserMedia fails -> surfaces failure once and removes listeners (no infinite retries)
  track3.readyState = 'ended';
  track3.onended?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(failures, [{ msg: 'No microphone found', reason: 'track_ended' }]);
  assert.equal(listeners.get('devicechange')?.size ?? 0, 0, 'devicechange listener removed after failure');
  cleanupMic();

  // Stale epoch cancels pending debounced devicechange recovery
  const trackStale = makeMockTrack('t_stale', 'dev-stale');
  let staleGumCalls = 0;
  const cleanupStale = attachMicDisconnectRecovery({
    initialStream: makeMockStream(trackStale),
    mediaDevices: {
      getUserMedia: async () => {
        staleGumCalls += 1;
        return makeMockStream(makeMockTrack('t_new', 'dev-new'));
      },
      addEventListener: mockMediaDevices.addEventListener,
      removeEventListener: mockMediaDevices.removeEventListener,
    } as unknown as MediaDevices,
    isActive: () => epochActive,
    deviceChangeDebounceMs: 25,
    onStreamReplaced: () => undefined,
    onRecoveryFailed: () => undefined,
  });
  for (const fn of listeners.get('devicechange') ?? []) fn();
  epochActive = false; // Simulate startEpochRef advancing before debounce fires
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(staleGumCalls, 0, 'Stale epoch must abort pending devicechange recovery');
  cleanupStale();

  // 3. Graceful hangup timer is cancelled when playback resumes (isActive becomes true)
  const hangupState: { pending: boolean; timer: ReturnType<typeof setTimeout> | null } = {
    pending: true,
    timer: null,
  };
  let hangupCalls = 0;
  syncGracefulHangupOnPlaybackTransition(hangupState, false, () => {
    hangupCalls += 1;
  }, 40);
  assert.ok(hangupState.timer !== null, 'Pause with pending graceful hangup schedules timer');

  // Playback resumes after brief underrun -> timer must be cancelled
  syncGracefulHangupOnPlaybackTransition(hangupState, true, () => {
    hangupCalls += 1;
  }, 40);
  assert.equal(hangupState.timer, null, 'Resuming playback must clear gracefulHangupTimerRef');
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(hangupCalls, 0, 'Cancelled graceful hangup must not fire mid-sentence');

  // Final pause without resume -> fires hangup cleanly
  syncGracefulHangupOnPlaybackTransition(hangupState, false, () => {
    hangupCalls += 1;
  }, 25);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(hangupCalls, 1);
  assert.equal(hangupState.pending, false);

  // 4. GeminiLiveWebRtcClient.replaceLocalMediaStream swaps active WebRTC sender track via replaceTrack
  const { GeminiLiveWebRtcClient } = await import('../src/managed-agent/gemini-live-webrtc-client');
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');
  const swappedTracks: unknown[] = [];
  const rtcClient = new GeminiLiveWebRtcClient({
    mediaStream: makeMockStream(makeMockTrack('rtc_t1', 'dev-rtc-1')),
    audioSink: new WebRtcAudioPlaybackSink(1.0),
    sendSignaling: () => true,
    peerConnectionFactory: () =>
      ({
        connectionState: 'connected',
        iceConnectionState: 'connected',
        localDescription: null,
        sctp: { maxMessageSize: 65_536 },
        ontrack: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        addTrack: () => ({
          replaceTrack: async (trk: unknown) => {
            swappedTracks.push(trk);
          },
        }),
        addTransceiver: () => ({}),
        createDataChannel: (label: string) => ({
          label,
          readyState: 'open',
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => undefined,
          close: () => undefined,
        }),
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\nm=audio 9\r\n' }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }) as unknown as RTCPeerConnection,
  });
  await rtcClient.start();
  const replacementTrack = makeMockTrack('rtc_t2', 'dev-rtc-2');
  const didSwap = await rtcClient.replaceLocalMediaStream(makeMockStream(replacementTrack));
  assert.equal(didSwap, true);
  assert.deepEqual(swappedTracks, [replacementTrack]);
  rtcClient.close();
});

test('useLiveDuplexVoice accumulates delta-only transcript.output frames in turnTranscript and assistantCaption and negotiates transcriptDelta=1', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    accumulateAssistantTranscriptOutput,
    buildManagedLiveWebSocketUrl,
  } = await import('../src/managed-agent/live-voice-helpers');

  setMcpViewerTokenForTest(null);
  assert.equal(
    buildManagedLiveWebSocketUrl('http://127.0.0.1:17788', {
      sessionId: 'msess_42',
      transcriptDelta: true,
    }),
    'ws://127.0.0.1:17788/api/managed/live?sessionId=msess_42&binary=1&transcriptDelta=1',
  );

  let state = { queryId: '', rawText: '', turnFinal: false };

  const step1 = accumulateAssistantTranscriptOutput(state, {
    queryId: 'tr_1',
    delta: 'Hello',
    final: false,
  });
  state = step1.nextState;
  assert.equal(step1.turnAssistantText, 'Hello');
  assert.equal(step1.captionText, 'Hello');
  assert.equal(step1.isFinal, false);

  const step2 = accumulateAssistantTranscriptOutput(state, {
    queryId: 'tr_1',
    delta: ' from delta captions',
    final: false,
  });
  state = step2.nextState;
  assert.equal(step2.turnAssistantText, 'Hello from delta captions');
  assert.equal(step2.captionText, 'Hello from delta captions');
  assert.equal(step2.isFinal, false);

  const step3 = accumulateAssistantTranscriptOutput(state, {
    queryId: 'tr_1',
    delta: '!',
    text: 'Hello from delta captions!',
    final: true,
  });
  state = step3.nextState;
  assert.equal(step3.turnAssistantText, 'Hello from delta captions!');
  assert.equal(step3.captionText, 'Hello from delta captions!');
  assert.equal(step3.isFinal, true);

  // Next turn starts fresh cleanly
  const nextTurn = accumulateAssistantTranscriptOutput(state, {
    queryId: 'tr_2',
    delta: 'Second turn',
    final: false,
  });
  assert.equal(nextTurn.turnAssistantText, 'Second turn');
  assert.equal(nextTurn.captionText, 'Second turn');
});

test('GeminiLiveWebRtcClient tags webrtc.offer with handshakeEpoch and drops stale answers and errors', async () => {
  const { GeminiLiveWebRtcClient } = await import(
    '../src/managed-agent/gemini-live-webrtc-client'
  );
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');

  const signalingOut: Array<Record<string, unknown>> = [];
  const fallbackReasons: string[] = [];
  const remoteDescs: Array<RTCSessionDescriptionInit | null> = [];

  const mockPcFactory = () => {
    const rec = {
      localDescription: null as RTCSessionDescriptionInit | null,
      connectionState: 'new',
      iceConnectionState: 'new',
      sctp: { maxMessageSize: 65_536 },
      ontrack: null,
      ondatachannel: null,
      onconnectionstatechange: null,
      oniceconnectionstatechange: null,
      addTrack: () => ({}),
      addTransceiver: () => ({}),
      createDataChannel: (label: string) => ({
        label,
        readyState: 'connecting',
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => undefined,
        close: () => undefined,
      }),
      createOffer: async () => ({ type: 'offer' as const, sdp: 'v=0\r\ns=epoch-offer\r\n' }),
      setLocalDescription: async (desc: RTCSessionDescriptionInit) => {
        rec.localDescription = desc;
      },
      setRemoteDescription: async (desc: RTCSessionDescriptionInit) => {
        remoteDescs.push(desc);
      },
      close: () => undefined,
    };
    return rec as unknown as RTCPeerConnection;
  };

  const client = new GeminiLiveWebRtcClient({
    mediaStream: { getTracks: () => [{ kind: 'audio', enabled: true }] } as unknown as MediaStream,
    audioSink: new WebRtcAudioPlaybackSink(0.8),
    sendSignaling: (msg) => {
      signalingOut.push(msg);
      return true;
    },
    onFallbackNeeded: (reason) => fallbackReasons.push(reason),
    peerConnectionFactory: mockPcFactory,
    connectTimeoutMs: 2_000,
  });

  await client.start();
  assert.equal(client.handshakeEpoch, 1);
  assert.equal(signalingOut[0]?.type, 'webrtc.offer');
  assert.equal(signalingOut[0]?.handshakeEpoch, 1);

  // Renegotiate advances epoch to 2
  await client.renegotiate({ interactionId: 'int_epoch_2' });
  assert.equal(client.handshakeEpoch, 2);
  assert.equal(signalingOut[1]?.type, 'webrtc.offer');
  assert.equal(signalingOut[1]?.handshakeEpoch, 2);

  // Stale epoch 1 answer & error must be dropped
  await client.handleAnswer({
    interactionId: 'int_epoch_1',
    answerSdp: 'v=0\r\ns=stale\r\n',
    handshakeEpoch: 1,
  });
  assert.equal(remoteDescs.length, 0, 'stale handshakeEpoch answer must be dropped');

  client.handleSignalingError('stale_err', 1);
  assert.equal(fallbackReasons.length, 0, 'stale handshakeEpoch error must be dropped');

  // Matching epoch 2 answer is applied
  await client.handleAnswer({
    interactionId: 'int_epoch_2',
    answerSdp: 'v=0\r\ns=fresh\r\n',
    handshakeEpoch: 2,
  });
  assert.equal(remoteDescs.length, 1);

  // Renegotiate with a higher hub handshakeEpoch adopts at least the hub epoch
  await client.renegotiate({ interactionId: 'int_epoch_5', handshakeEpoch: 5 });
  assert.equal(client.handshakeEpoch, 5);
  assert.equal(signalingOut[signalingOut.length - 1]?.type, 'webrtc.offer');
  assert.equal(signalingOut[signalingOut.length - 1]?.handshakeEpoch, 5);

  // Stale renegotiate with lower handshakeEpoch is ignored
  const signalingCountBeforeStale = signalingOut.length;
  await client.renegotiate({ interactionId: 'int_epoch_3', handshakeEpoch: 3 });
  assert.equal(client.handshakeEpoch, 5);
  assert.equal(signalingOut.length, signalingCountBeforeStale);

  client.close();
});

test('WebRtcPreRollAudioBridge.commitToSender restores raw mic track via safety timeout when AudioContext is suspended and onended stalls', async () => {
  const { WebRtcPreRollAudioBridge } = await import('../src/managed-agent/live-audio-output');

  const rawTrack = { kind: 'audio', id: 'raw_mic_suspended' };
  const replacedTracks: unknown[] = [];
  const fakeSender = {
    replaceTrack: async (trk: unknown) => {
      replacedTracks.push(trk);
    },
  } as unknown as RTCRtpSender;

  type FakeCaptureCb = (ev: {
    inputBuffer: { sampleRate: number; getChannelData: () => Float32Array };
  }) => void;
  const captureHolder: { fn: FakeCaptureCb | null } = { fn: null };
  const replaySourceHolder: {
    current: { onended: (() => void) | null; stopped: boolean } | null;
  } = { current: null };
  let resumeCalls = 0;

  const createFakeSuspendedCtx = () =>
    ({
      state: 'suspended',
      resume: async () => {
        resumeCalls += 1;
      },
      createMediaStreamSource: () => ({ connect: () => undefined, disconnect: () => undefined }),
      createAnalyser: () => ({
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        disconnect: () => undefined,
        getFloatTimeDomainData: () => undefined,
      }),
      createGain: () => ({
        gain: { value: 1 },
        connect: () => undefined,
        disconnect: () => undefined,
      }),
      createConstantSource: () => ({
        offset: { value: 0 },
        connect: () => undefined,
        start: () => undefined,
        stop: () => undefined,
        disconnect: () => undefined,
      }),
      createMediaStreamDestination: () => ({
        stream: { getTracks: () => [{ stop: () => undefined }] },
      }),
      createBuffer: (_ch: number, len: number) => {
        const data = new Float32Array(len);
        return { getChannelData: () => data };
      },
      createBufferSource: () => {
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          stopped: false,
          connect: () => undefined,
          start: () => undefined,
          stop: () => {
            src.stopped = true;
          },
          disconnect: () => undefined,
        };
        replaySourceHolder.current = src;
        return src;
      },
      createScriptProcessor: () => {
        const node = {
          onaudioprocess: null as FakeCaptureCb | null,
          connect: () => {
            captureHolder.fn = node.onaudioprocess;
          },
          disconnect: () => undefined,
        };
        return node;
      },
    }) as unknown as AudioContext;

  const bridge = new WebRtcPreRollAudioBridge({
    audioCtx: createFakeSuspendedCtx(),
    rawMicStream: { getAudioTracks: () => [rawTrack] } as unknown as MediaStream,
    replaySafetyTimeoutMs: 60,
  });

  assert.ok(captureHolder.fn);
  const voicedFloat = new Float32Array(320).fill(0.2);
  for (let i = 0; i < 8; i += 1) {
    captureHolder.fn({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
  }

  const res = bridge.commitToSender(fakeSender);
  assert.equal(res.replayedSpeech, true);
  assert.ok(resumeCalls >= 1);
  assert.equal(replacedTracks.length, 0, 'replaceTrack has not run yet while replay is pending');

  // Wait for bounded safety timeout to fire even though src.onended never ran
  await new Promise((r) => setTimeout(r, 110));
  assert.deepEqual(
    replacedTracks,
    [rawTrack],
    'safety timeout must invoke sender.replaceTrack(rawMicTrack) when onended stalls',
  );
  assert.equal(
    replaySourceHolder.current?.stopped,
    true,
    'stalled replay source must be stopped on timeout',
  );

  // Late src.onended must be idempotent (no duplicate replaceTrack)
  replaySourceHolder.current?.onended?.();
  assert.equal(replacedTracks.length, 1, 'swapToRawMic must be idempotent');
  bridge.dispose();

  // Verify dispose() clears the safety timer before it fires
  const disposedReplaced: unknown[] = [];
  const bridge2 = new WebRtcPreRollAudioBridge({
    audioCtx: createFakeSuspendedCtx(),
    rawMicStream: { getAudioTracks: () => [rawTrack] } as unknown as MediaStream,
    replaySafetyTimeoutMs: 60,
  });
  for (let i = 0; i < 8; i += 1) {
    captureHolder.fn?.({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
  }
  bridge2.commitToSender({
    replaceTrack: async (trk: unknown) => {
      disposedReplaced.push(trk);
    },
  } as unknown as RTCRtpSender);
  bridge2.dispose();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(disposedReplaced.length, 0, 'dispose() must clear replay safety timer');
});

test('WebRtcAudioPlaybackSink surfaces NotAllowedError playback blocks, recovers on resumePlayback, and clears on dispose', async () => {
  const {
    isAudioAutoplayBlockedError,
    resumeBlockedVoicePlayback,
    WebRtcAudioPlaybackSink,
  } = await import('../src/managed-agent/live-audio-output');

  const notAllowedErr = Object.assign(new Error('play() failed because the user did not interact'), {
    name: 'NotAllowedError',
  });
  const abortErr = Object.assign(new Error('play() request was interrupted'), {
    name: 'AbortError',
  });
  assert.equal(isAudioAutoplayBlockedError(notAllowedErr), true);
  assert.equal(isAudioAutoplayBlockedError(abortErr), false);
  assert.equal(isAudioAutoplayBlockedError(null), false);

  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevWindow = (globalThis as { window?: unknown }).window;

  let playOutcome: 'resolve' | 'not_allowed' | 'abort' = 'not_allowed';
  let playCalls = 0;
  let meterResumeCalls = 0;
  let meterCtxState: AudioContextState = 'suspended';

  const fakeAudioEl = {
    autoplay: false,
    playsInline: false,
    muted: false,
    volume: 1,
    srcObject: null as unknown,
    style: {} as Record<string, string>,
    setAttribute: () => undefined,
    play: () => {
      playCalls += 1;
      if (playOutcome === 'not_allowed') {
        return Promise.reject(notAllowedErr);
      }
      if (playOutcome === 'abort') {
        return Promise.reject(abortErr);
      }
      return Promise.resolve();
    },
    pause: () => undefined,
    remove: () => undefined,
  };

  class FakeMeterAudioContext {
    get state(): AudioContextState {
      return meterCtxState;
    }
    resume() {
      meterResumeCalls += 1;
      meterCtxState = 'running';
      return Promise.resolve();
    }
    createMediaStreamSource() {
      return { connect: () => undefined, disconnect: () => undefined };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        disconnect: () => undefined,
        getFloatTimeDomainData: () => undefined,
      };
    }
    close() {
      meterCtxState = 'closed';
      return Promise.resolve();
    }
  }

  (globalThis as { document?: unknown }).document = {
    body: { appendChild: () => undefined },
    createElement: (tag: string) => {
      assert.equal(tag, 'audio');
      return fakeAudioEl;
    },
  };
  (globalThis as { window?: unknown }).window = {
    AudioContext: FakeMeterAudioContext,
  };

  try {
    const blockedEvents: Array<{ blocked: boolean; errName?: string }> = [];
    const sink = new WebRtcAudioPlaybackSink(0.85, {
      onPlaybackBlockedChange: (blocked, err) => {
        blockedEvents.push({
          blocked,
          errName: err && typeof err === 'object' ? String((err as { name?: unknown }).name) : undefined,
        });
      },
    });
    assert.equal(sink.isPlaybackBlocked, false);
    assert.equal(sink.audioElement, fakeAudioEl as unknown as HTMLAudioElement);

    // 1. NotAllowedError on attachRemoteStream marks playback blocked and notifies callback
    playOutcome = 'not_allowed';
    sink.attachRemoteStream({} as MediaStream);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(playCalls, 1);
    assert.equal(sink.isPlaybackBlocked, true);
    assert.deepEqual(blockedEvents, [{ blocked: true, errName: 'NotAllowedError' }]);

    // 2. resumeBlockedVoicePlayback retries audioEl.play() + resumes suspended AudioContexts
    playOutcome = 'resolve';
    meterCtxState = 'suspended';
    let fallbackResumeCalls = 0;
    const fakeFallbackCtx = {
      state: 'suspended' as AudioContextState,
      resume: () => {
        fallbackResumeCalls += 1;
        fakeFallbackCtx.state = 'running';
        return Promise.resolve();
      },
    };
    const recovered = await resumeBlockedVoicePlayback({
      webrtcSink: sink,
      audioContexts: [fakeFallbackCtx],
    });
    assert.equal(recovered, true);
    assert.equal(playCalls, 2);
    assert.equal(fallbackResumeCalls, 1);
    assert.ok(meterResumeCalls >= 1);
    assert.equal(sink.isPlaybackBlocked, false);
    assert.deepEqual(blockedEvents, [
      { blocked: true, errName: 'NotAllowedError' },
      { blocked: false, errName: undefined },
    ]);

    // 3. Non-NotAllowedError rejections (e.g. AbortError) do not trigger blocked CTA
    playOutcome = 'abort';
    sink.attachRemoteStream({} as MediaStream);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sink.isPlaybackBlocked, false);

    // 4. dispose() clears blocked state automatically when voice session stops
    playOutcome = 'not_allowed';
    sink.attachRemoteStream({} as MediaStream);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sink.isPlaybackBlocked, true);
    sink.dispose();
    assert.equal(sink.isPlaybackBlocked, false);
    assert.equal(blockedEvents.at(-1)?.blocked, false);
  } finally {
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('SpiritOrbDock renders one-click audio unlock CTA when live playback is blocked and hides it once cleared', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const noop = () => {};
  const baseProps = {
    visible: true,
    configured: true,
    session: null,
    streaming: null,
    lastError: null,
    liveVoiceActive: true,
    voiceLevel: 0.4,
    liveVoiceStatus: 'speaking' as const,
    useSubtitlePortal: false,
    initialStage: 'orb' as const,
    onSendPrompt: noop,
    onCancel: noop,
    onAnswerQuestion: noop,
    onCreateNewSession: noop,
    onOpenFullActivitySession: noop,
    onOpenAgentSettings: noop,
  };

  for (const stage of ['orb', 'capsule', 'panel'] as const) {
    const blockedHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpiritOrbDock, {
          ...baseProps,
          initialStage: stage,
          liveAudioPlaybackBlocked: true,
        }),
      ),
    );
    assert.match(
      blockedHtml,
      /hi0-spirit-dock__voice-alert--audio-unlock/,
      `expected audio-unlock alert in stage=${stage}`,
    );
    assert.match(
      blockedHtml,
      /Enable Audio/,
      `expected Enable Audio CTA in stage=${stage}`,
    );
  }

  const unblockedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        liveAudioPlaybackBlocked: false,
      }),
    ),
  );
  assert.doesNotMatch(unblockedHtml, /hi0-spirit-dock__voice-alert--audio-unlock/);
  assert.doesNotMatch(unblockedHtml, /Enable Audio/);
});

test('shouldSendBootstrapAudioReady defers bootstrap.audio_ready on WebRTC until both live.ready and onReadyToListen occur', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { shouldSendBootstrapAudioReady } = await import('../src/managed-agent/live-voice-helpers');

  // WebRTC: must wait for BOTH liveReady AND webrtcReadyToListen
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: false,
      webrtcReadyToListen: false,
    }),
    false,
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: false,
    }),
    false,
    'WebRTC must NOT emit bootstrap.audio_ready on live.ready before interaction.connected',
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: false,
      webrtcReadyToListen: true,
    }),
    false,
    'WebRTC must NOT emit bootstrap.audio_ready on interaction.connected before live.ready',
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: true,
    }),
    true,
    'WebRTC emits bootstrap.audio_ready once both live.ready and onReadyToListen have occurred',
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: true,
      renegotiated: true,
    }),
    true,
    'Early WebRTC renegotiation before initial readiness must allow first-boot bootstrap.audio_ready',
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: true,
      renegotiated: true,
      alreadySent: true,
    }),
    false,
    'Subsequent WebRTC renegotiation must NOT re-emit bootstrap.audio_ready once already sent',
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: false,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: true,
    }),
    false,
    'Non-bootstrap sessions must never emit bootstrap.audio_ready',
  );

  // WebSocket: emits once live.ready arrives without waiting for webrtcReadyToListen
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'websocket',
      liveReady: true,
      webrtcReadyToListen: false,
    }),
    true,
  );
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'websocket',
      liveReady: false,
      webrtcReadyToListen: false,
    }),
    false,
  );

  // Verify hook wiring in useLiveDuplexVoice.ts:
  // - nextWs.onopen skips bootstrap.audio_ready on WebRTC
  // - live.ready and onReadyToListen both gate bootstrap.audio_ready via shouldSendBootstrapAudioReady
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(
    resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  assert.ok(
    voiceSrc.includes("if (bootstrapActiveRef.current && transportModeRef.current !== 'webrtc')"),
    'ws.onopen must not send bootstrap.audio_ready on WebRTC',
  );
  const liveReadyIdx = voiceSrc.indexOf("case 'live.ready':");
  const audioOutputIdx = voiceSrc.indexOf("case 'audio.output':", liveReadyIdx);
  assert.ok(liveReadyIdx >= 0 && audioOutputIdx > liveReadyIdx);
  const liveReadyBlock = voiceSrc.slice(liveReadyIdx, audioOutputIdx);
  assert.ok(
    liveReadyBlock.includes('shouldSendBootstrapAudioReady('),
    'live.ready must gate bootstrap.audio_ready through shouldSendBootstrapAudioReady',
  );
  const readyToListenIdx = voiceSrc.indexOf('onReadyToListen:');
  const fallbackNeededIdx = voiceSrc.indexOf('onFallbackNeeded:', readyToListenIdx);
  assert.ok(readyToListenIdx >= 0 && fallbackNeededIdx > readyToListenIdx);
  const readyToListenBlock = voiceSrc.slice(readyToListenIdx, fallbackNeededIdx);
  assert.ok(
    readyToListenBlock.includes('shouldSendBootstrapAudioReady('),
    'onReadyToListen must emit deferred bootstrap.audio_ready through shouldSendBootstrapAudioReady',
  );
  assert.ok(
    readyToListenBlock.includes("sendJsonSafe({ type: 'bootstrap.audio_ready' })"),
    'onReadyToListen must send bootstrap.audio_ready when both live.ready and interaction.connected are true',
  );
});

test('createVoiceLevelChannel clamps values, deduplicates updates, and manages listener lifecycles cleanly', async () => {
  const { createVoiceLevelChannel } = await import('../src/managed-agent/live-voice-preferences');

  const ch = createVoiceLevelChannel(0.25);
  assert.equal(ch.current, 0.25);

  const receivedA: number[] = [];
  const receivedB: number[] = [];
  const unsubA = ch.subscribe((lvl) => receivedA.push(lvl));
  ch.subscribe((lvl) => receivedB.push(lvl));

  // Identical value is a no-op
  ch.set(0.25);
  assert.deepEqual(receivedA, []);
  assert.deepEqual(receivedB, []);

  // Clamping [0, 1] and non-finite fallback to 0
  ch.set(1.8);
  assert.equal(ch.current, 1);
  ch.set(-0.5);
  assert.equal(ch.current, 0);
  ch.set(0.64);
  assert.equal(ch.current, 0.64);
  ch.set(Number.NaN);
  assert.equal(ch.current, 0);

  assert.deepEqual(receivedA, [1, 0, 0.64, 0]);
  assert.deepEqual(receivedB, [1, 0, 0.64, 0]);

  // Individual unsubscribe stops only that listener
  unsubA();
  ch.set(0.42);
  assert.deepEqual(receivedA, [1, 0, 0.64, 0]);
  assert.deepEqual(receivedB, [1, 0, 0.64, 0, 0.42]);

  // clearListeners removes all remaining subscribers
  ch.clearListeners();
  ch.set(0.9);
  assert.equal(ch.current, 0.9);
  assert.deepEqual(receivedB, [1, 0, 0.64, 0, 0.42]);
});

test('LiveOutputFrameBatcher coalesces non-final deltas per animation frame, flushes immediately on final/terminal status, and cancels cleanly', async () => {
  const {
    applyLiveOutputUpdate,
    LiveOutputFrameBatcher,
  } = await import('../src/managed-agent/live-voice-helpers');

  type Update = Parameters<typeof applyLiveOutputUpdate>[1];
  type Output = ReturnType<typeof applyLiveOutputUpdate>;

  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  const cancelledIds: number[] = [];
  let nextRafId = 1;
  let flushCount = 0;
  const resultBox: { state: Output } = { state: null };

  const batcher = new LiveOutputFrameBatcher({
    onFlush: (updates) => {
      flushCount += 1;
      resultBox.state = updates.reduce(applyLiveOutputUpdate, resultBox.state);
    },
    scheduleFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelFrame: (id) => {
      cancelledIds.push(id);
      const idx = rafQueue.findIndex((entry) => entry.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  });

  // 1. Burst of 12 non-final deltas in the same frame schedules exactly 1 rAF and flushes once
  const burst: Update[] = Array.from({ length: 12 }, (_, idx) => ({
    outputId: 'out_1',
    kind: 'html',
    title: idx === 0 ? 'Live Report' : undefined,
    fullText: '',
    deltaText: `chunk-${idx} `,
    final: false,
    updatedAt: 1000 + idx,
  }));
  for (const item of burst) {
    batcher.enqueue(item);
  }
  assert.equal(flushCount, 0, 'non-final deltas must wait for the animation frame');
  assert.equal(rafQueue.length, 1, 'burst must schedule at most one animation frame');

  const frame1 = rafQueue.shift();
  assert.ok(frame1);
  frame1.cb();

  assert.equal(flushCount, 1, 'single animation frame must trigger exactly one state flush');
  assert.equal(resultBox.state?.outputId, 'out_1');
  assert.equal(resultBox.state?.title, 'Live Report');
  assert.equal(resultBox.state?.text, burst.map((b) => b.deltaText).join(''));
  assert.equal(resultBox.state?.final, false);

  // 2. Pending non-final deltas followed by final: true flush immediately and cancel the queued rAF
  batcher.enqueue({
    outputId: 'out_1',
    fullText: '',
    deltaText: 'penultimate ',
    final: false,
    updatedAt: 2000,
  });
  assert.equal(rafQueue.length, 1);
  const queuedIdForFinal = rafQueue[0]!.id;

  batcher.enqueue({
    outputId: 'out_1',
    fullText: '',
    deltaText: 'done!',
    final: true,
    updatedAt: 2001,
  });
  assert.equal(flushCount, 2, 'final: true must flush immediately without waiting for rAF');
  assert.equal(rafQueue.length, 0, 'immediate final flush must cancel the pending rAF');
  assert.ok(cancelledIds.includes(queuedIdForFinal));
  assert.equal(resultBox.state?.final, true);
  assert.ok(resultBox.state?.text.endsWith('penultimate done!'));

  // 3. Terminal status events (completed / cancelled / error) also flush immediately
  for (const terminalStatus of ['completed', 'cancelled', 'error'] as const) {
    const beforeFlushes: number = flushCount;
    batcher.enqueue({
      outputId: `out_${terminalStatus}`,
      fullText: '',
      deltaText: 'part-a ',
      final: false,
      updatedAt: 3000,
    });
    assert.equal(flushCount, beforeFlushes);
    assert.equal(rafQueue.length, 1);

    batcher.enqueue({
      outputId: `out_${terminalStatus}`,
      fullText: '',
      deltaText: 'part-b',
      outputStatus: terminalStatus,
      final: false,
      updatedAt: 3001,
    });
    assert.equal(flushCount, beforeFlushes + 1, `status=${terminalStatus} must flush immediately`);
    assert.equal(rafQueue.length, 0, `status=${terminalStatus} must cancel queued rAF`);
    assert.equal(resultBox.state?.status, terminalStatus);
    assert.equal(resultBox.state?.text, 'part-a part-b');
  }

  // 4. cancel() drops pending deltas and cancels the scheduled rAF without flushing
  const flushesBeforeCancel = flushCount;
  batcher.enqueue({
    outputId: 'out_cancelled_raf',
    fullText: 'should never commit',
    deltaText: '',
    final: false,
    updatedAt: 4000,
  });
  assert.equal(rafQueue.length, 1);
  const cancelledRafId = rafQueue[0]!.id;
  batcher.cancel();
  assert.equal(rafQueue.length, 0);
  assert.ok(cancelledIds.includes(cancelledRafId));
  assert.equal(flushCount, flushesBeforeCancel);
});

test('Imperative voiceLevelChannel powers ZeroSpiritOrb and LiveVoiceAmbientOverlay without SpiritOrbDock voiceLevel React state', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { createVoiceLevelChannel } = await import('../src/managed-agent/live-voice-preferences');
  const { LiveVoiceAmbientOverlay } = await import('../src/managed-agent/LiveVoiceAmbientOverlay');
  const { ZeroSpiritOrb } = await import('../src/managed-agent/ZeroSpiritOrb');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  // 1. LiveVoiceAmbientOverlay reads initial --hi0-voice-level from voiceLevelChannel when uncontrolled
  const channel = createVoiceLevelChannel(0.62);
  const channelOverlayHtml = renderToStaticMarkup(
    React.createElement(LiveVoiceAmbientOverlay, {
      active: true,
      status: 'speaking',
      voiceLevelChannel: channel,
      originX: 640,
      originY: 820,
      anchor: 'bottom-center',
      wakePulseSeq: 1,
      docTheme: 'dark',
      usePortal: false,
    }),
  );
  assert.match(channelOverlayHtml, /--hi0-voice-level:0\.620/);

  // 2. Controlled voiceLevel prop takes precedence over voiceLevelChannel (including 0)
  const controlledOverlayHtml = renderToStaticMarkup(
    React.createElement(LiveVoiceAmbientOverlay, {
      active: true,
      status: 'speaking',
      voiceLevel: 0,
      voiceLevelChannel: channel,
      originX: 640,
      originY: 820,
      anchor: 'bottom-center',
      wakePulseSeq: 1,
      docTheme: 'dark',
      usePortal: false,
    }),
  );
  assert.match(controlledOverlayHtml, /--hi0-voice-level:0\.000/);

  // 3. ZeroSpiritOrb renders cleanly with voiceLevelChannel and with controlled voiceLevel
  const orbChannelHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'speaking',
      liveVoiceActive: true,
      voiceLevelChannel: channel,
    }),
  );
  assert.match(orbChannelHtml, /class="zero-orb"/);

  // 4. SpiritOrbDock preserves controlled voiceLevel override for previews/tests
  const dockControlledHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      liveVoiceActive: true,
      liveVoiceStatus: 'speaking',
      voiceLevel: 0.77,
      useSubtitlePortal: false,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(dockControlledHtml, /--hi0-voice-level:0\.770/);

  // 5. Structural guardrails ensuring 22 Hz vocal RMS updates never trigger React state renders
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(
    resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  const dockSrc = readFileSync(
    resolve(here, '../src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  const orbSrc = readFileSync(
    resolve(here, '../src/managed-agent/ZeroSpiritOrb.tsx'),
    'utf8',
  );
  const ambientSrc = readFileSync(
    resolve(here, '../src/managed-agent/LiveVoiceAmbientOverlay.tsx'),
    'utf8',
  );

  assert.doesNotMatch(
    voiceSrc,
    /const\s*\[\s*voiceLevel\s*,\s*setVoiceLevel\s*\]\s*=\s*useState/,
    'useLiveDuplexVoice must not store voiceLevel in React useState',
  );
  assert.ok(
    voiceSrc.includes('voiceLevelChannel.set(quantized)'),
    'tickMeter must publish quantized vocal RMS through voiceLevelChannel.set',
  );
  assert.ok(
    voiceSrc.includes('voiceLevelChannel.clearListeners()'),
    'useLiveDuplexVoice must clear channel listeners on unmount',
  );
  assert.ok(
    voiceSrc.includes('liveOutputBatcherRef.current?.cancel()'),
    'useLiveDuplexVoice must cancel pending liveOutput rAF flushes on stop/clear/unmount',
  );
  assert.ok(
    dockSrc.includes('liveVoice.voiceLevelChannel'),
    'SpiritOrbDock must pass liveVoice.voiceLevelChannel to visual consumers',
  );
  assert.ok(
    !dockSrc.includes('liveVoice.voiceLevel,') && !dockSrc.includes('liveVoice.voiceLevel;'),
    'SpiritOrbDock must not read reactive liveVoice.voiceLevel state',
  );
  assert.ok(
    orbSrc.includes('voiceLevelChannel.subscribe('),
    'ZeroSpiritOrb must subscribe to voiceLevelChannel for paused/reduced-motion redraws',
  );
  assert.ok(
    ambientSrc.includes("el.style.setProperty('--hi0-voice-level'"),
    'LiveVoiceAmbientOverlay must imperatively update --hi0-voice-level in non-WebGL fallback mode',
  );
});

test('LiveVoiceAmbientOverlay snaps all uniforms under reduced motion and schedules redraws on display prop updates', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { stepAmbientOverlayUniforms } = await import('../src/managed-agent/LiveVoiceAmbientOverlay');

  // 1. Reduced motion snaps presence, spread, voiceMix, speakingMix, and darkMix in a single frame
  const initialReduced = stepAmbientOverlayUniforms(
    { presence: 0.12, spread: 0.08, voiceMix: 0, speakingMix: 0, darkMix: 0 },
    { isActive: true, isSpeaking: true, isDark: true, voiceLevel: 0.72 },
    0.016,
    true,
  );
  assert.deepEqual(initialReduced, {
    presence: 1,
    spread: 1,
    voiceMix: 0.72,
    speakingMix: 1,
    darkMix: 1,
  });

  // 2. Theme, status, and voice level changes snap immediately on the next single frame
  const switchedReduced = stepAmbientOverlayUniforms(
    initialReduced,
    { isActive: true, isSpeaking: false, isDark: false, voiceLevel: 0.15 },
    0.016,
    true,
  );
  assert.deepEqual(switchedReduced, {
    presence: 1,
    spread: 1,
    voiceMix: 0.15,
    speakingMix: 0,
    darkMix: 0,
  });

  // 3. Deactivation snaps presence and spread to 0 immediately during the EXIT_COLLAPSE_MS window
  const deactivatedReduced = stepAmbientOverlayUniforms(
    switchedReduced,
    { isActive: false, isSpeaking: false, isDark: false, voiceLevel: 0 },
    0.016,
    true,
  );
  assert.deepEqual(deactivatedReduced, {
    presence: 0,
    spread: 0,
    voiceMix: 0,
    speakingMix: 0,
    darkMix: 0,
  });

  // 4. Standard motion (isReduced === false) preserves dt-based exponential interpolation
  const standardStep = stepAmbientOverlayUniforms(
    { presence: 0.12, spread: 0.08, voiceMix: 0, speakingMix: 0, darkMix: 0 },
    { isActive: true, isSpeaking: true, isDark: true, voiceLevel: 0.8 },
    0.016,
    false,
  );
  assert.ok(standardStep.presence > 0.12 && standardStep.presence < 1);
  assert.ok(standardStep.spread > 0.08 && standardStep.spread < 1);
  assert.ok(standardStep.voiceMix > 0 && standardStep.voiceMix < 0.8);
  assert.ok(standardStep.speakingMix > 0 && standardStep.speakingMix < 1);
  assert.ok(standardStep.darkMix > 0 && standardStep.darkMix < 1);

  // 5. Reduced-motion redraw effect depends on reactive display props and separates channel subscription
  const here = dirname(fileURLToPath(import.meta.url));
  const ambientSrc = readFileSync(
    resolve(here, '../src/managed-agent/LiveVoiceAmbientOverlay.tsx'),
    'utf8',
  );
  const redrawEffectMatch = ambientSrc.match(
    /useEffect\(\(\) => \{\s*if \(!mounted \|\| !webglReady \|\| !reducedMotion\) return;\s*renderOnceRef\.current\?\.\(\);\s*\}, \[([^\]]+)\]\);/,
  );
  assert.ok(
    redrawEffectMatch,
    'LiveVoiceAmbientOverlay must have a dedicated reduced-motion display-prop redraw useEffect',
  );
  const redrawDeps = redrawEffectMatch[1]!.split(',').map((s) => s.trim());
  for (const dep of ['mounted', 'webglReady', 'reducedMotion', 'active', 'status', 'docTheme', 'anchor', 'originX', 'voiceLevel']) {
    assert.ok(
      redrawDeps.includes(dep),
      `Reduced-motion redraw effect must include "${dep}" in its dependency array`,
    );
  }

  const channelEffectMatch = ambientSrc.match(
    /useEffect\(\(\) => \{\s*if \(!mounted \|\| !webglReady \|\| !reducedMotion\) return;\s*if \(voiceLevel !== undefined \|\| !voiceLevelChannel\) return;[\s\S]*?voiceLevelChannel\.subscribe\(\(\) => \{\s*renderOnceRef\.current\?\.\(\);\s*\}\);\s*\}, \[([^\]]+)\]\);/,
  );
  assert.ok(
    channelEffectMatch,
    'LiveVoiceAmbientOverlay must isolate voiceLevelChannel.subscribe in its own reduced-motion effect',
  );
  const channelDeps = channelEffectMatch[1]!.split(',').map((s) => s.trim());
  for (const propDep of ['active', 'status', 'docTheme', 'anchor', 'originX']) {
    assert.ok(
      !channelDeps.includes(propDep),
      `voiceLevelChannel subscription effect should not re-subscribe on "${propDep}" changes`,
    );
  }
});

test('SpatialDeliverableCard displays live synthesis phase labels/progress and preserves srcDoc across async metadata arrival', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const {
    resetSpatialDeliverableForTest,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');
  const { SpatialDeliverableCard } = await import('../src/components/SpatialDeliverableCard');
  resetSpatialDeliverableForTest();

  const genMarkupItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_1',
    kind: 'html',
    title: 'Pendulum Lab',
    status: 'streaming',
    phase: 'generating',
    milestone: 'logic',
    charsReceived: 1200,
    attempt: 1,
    final: false,
  })!;
  assert.equal(genMarkupItem.synthesisPhase, 'generating');
  assert.equal(genMarkupItem.synthesisMilestone, 'logic');
  const genPhaseHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: genMarkupItem,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(genPhaseHtml, /Writing interactive logic/);
  assert.match(genPhaseHtml, /role="progressbar"/);
  assert.match(genPhaseHtml, /data-phase="generating"/);

  const validatingItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_1',
    kind: 'html',
    title: 'Pendulum Lab',
    status: 'streaming',
    phase: 'validating',
    charsReceived: 1600,
    attempt: 1,
    final: false,
  })!;
  const validatingHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: validatingItem,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(validatingHtml, /Running startup checks/);
  assert.match(validatingHtml, /data-phase="validating"/);

  const repairItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_1',
    kind: 'html',
    title: 'Pendulum Lab',
    status: 'streaming',
    phase: 'repairing',
    milestone: 'logic',
    charsReceived: 1400,
    attempt: 2,
    final: false,
  })!;
  const repairPhaseHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: repairItem,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(repairPhaseHtml, /Running quick repair pass/);
  assert.match(repairPhaseHtml, /data-phase="repairing"/);

  const safeHtml =
    '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\';"></head><body><canvas id="pendulum"></canvas></body></html>';
  const earlyReady = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_1',
    kind: 'html',
    title: 'Pendulum Lab',
    html: safeHtml,
    status: 'completed',
    final: true,
  })!;
  assert.equal(earlyReady.synthesisPhase, undefined);
  assert.equal(earlyReady.html, safeHtml);
  assert.equal(earlyReady.savedOutputPath, undefined);
  const earlyInlineHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: earlyReady,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(earlyInlineHtml, /\bsrcDoc=|\bsrcdoc=/i, 'Early inline HTML must render via srcDoc before savedOutputPath arrives');
  assert.match(earlyInlineHtml, /sandbox="allow-scripts"/);

  const afterMeta = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_1',
    kind: 'html',
    title: 'Pendulum Lab',
    status: 'completed',
    savedOutputPath: '/workspace/out/pendulum-lab.html',
    previewUrl: 'http://127.0.0.1:50641/preview/deadbeef/out/pendulum-lab.html',
    final: true,
  })!;
  assert.equal(afterMeta.html, safeHtml, 'Lightweight metadata update must preserve inline html');
  assert.equal(afterMeta.savedOutputPath, '/workspace/out/pendulum-lab.html');
  assert.equal(afterMeta.previewUrl, 'http://127.0.0.1:50641/preview/deadbeef/out/pendulum-lab.html');

  // HTML apps containing inline <script> must wait for isolated previewUrl rather than mounting onto CSP-blocked srcDoc
  const scriptedHtml =
    '<!DOCTYPE html><html><body><canvas id="sim"></canvas><script>const ok = 1;</script></body></html>';
  const scriptedEarly = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_scripted',
    kind: 'html',
    title: 'Scripted Sim',
    html: scriptedHtml,
    status: 'completed',
    final: true,
  })!;
  const scriptedBeforeUrlMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: scriptedEarly,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.doesNotMatch(
    scriptedBeforeUrlMarkup,
    /\bsrcDoc=|\bsrcdoc=/i,
    'HTML containing inline <script> must never mount via CSP-restricted srcDoc',
  );
  const scriptedAfterMeta = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_phase_card_scripted',
    kind: 'html',
    title: 'Scripted Sim',
    status: 'completed',
    savedOutputPath: '/workspace/out/scripted-sim.html',
    previewUrl: 'http://127.0.0.1:50641/preview/deadbeef/out/scripted-sim.html',
    final: true,
  })!;
  const scriptedAfterUrlMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: scriptedAfterMeta,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(
    scriptedAfterUrlMarkup,
    /src="http:\/\/127\.0\.0\.1:50641\/preview\/deadbeef\/out\/scripted-sim\.html"/,
  );
  resetSpatialDeliverableForTest();
});

test('WebRtcPreRollAudioBridge.replaceRawMicStream supports pre-commit, mid-replay, and post-commit hot-swaps safely', async () => {
  const { WebRtcPreRollAudioBridge } = await import('../src/managed-agent/live-audio-output');

  type MockAudioTrack = { kind: 'audio'; id: string; readyState: 'live' | 'ended' };
  type MockStreamWithLevel = MediaStream & { __level: number };
  type FakeCaptureCb = (ev: {
    inputBuffer: { sampleRate: number; getChannelData: () => Float32Array };
  }) => void;

  const makeStream = (tracks: MockAudioTrack[], level = 0): MockStreamWithLevel =>
    ({
      __level: level,
      getAudioTracks: () => tracks,
      getTracks: () => tracks,
    }) as unknown as MockStreamWithLevel;

  const createHarness = (initialState: AudioContextState = 'running') => {
    let ctxState: AudioContextState = initialState;
    let createSourceCalls = 0;
    let analyserConnectedSource: { stream: MockStreamWithLevel } | null = null;
    const sources: Array<{
      stream: MockStreamWithLevel;
      connectedTo: unknown[];
      disconnectedFrom: Array<unknown | 'all'>;
    }> = [];
    const captureHolder: { fn: FakeCaptureCb | null; node: unknown } = { fn: null, node: null };
    const replaySourceHolder: {
      current: { onended: (() => void) | null; stopped: boolean } | null;
    } = { current: null };
    let analyserObj: unknown = null;

    const ctx = {
      get state() {
        return ctxState;
      },
      setState(next: AudioContextState) {
        ctxState = next;
      },
      resume: async () => undefined,
      createMediaStreamSource: (stream: MockStreamWithLevel) => {
        createSourceCalls += 1;
        const record = {
          stream,
          connectedTo: [] as unknown[],
          disconnectedFrom: [] as Array<unknown | 'all'>,
        };
        sources.push(record);
        return {
          connect: (dest: unknown) => {
            record.connectedTo.push(dest);
            if (dest === analyserObj) {
              analyserConnectedSource = { stream };
            }
          },
          disconnect: (dest?: unknown) => {
            record.disconnectedFrom.push(dest ?? 'all');
            if ((dest === undefined || dest === analyserObj) && analyserConnectedSource?.stream === stream) {
              analyserConnectedSource = null;
            }
          },
        };
      },
      createAnalyser: () => {
        const analyser = {
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          disconnect: () => undefined,
          getFloatTimeDomainData: (buf: Float32Array) => {
            const amp = analyserConnectedSource?.stream.__level ?? 0;
            buf.fill(amp);
          },
        };
        analyserObj = analyser;
        return analyser;
      },
      createGain: () => ({
        gain: { value: 1 },
        connect: () => undefined,
        disconnect: () => undefined,
      }),
      createConstantSource: () => ({
        offset: { value: 0 },
        connect: () => undefined,
        start: () => undefined,
        stop: () => undefined,
        disconnect: () => undefined,
      }),
      createMediaStreamDestination: () => ({
        stream: {
          getAudioTracks: () => [{ kind: 'audio', id: 'tx_dest_track', readyState: 'live' }],
          getTracks: () => [{ kind: 'audio', id: 'tx_dest_track', readyState: 'live', stop: () => undefined }],
        },
      }),
      createBuffer: (_ch: number, len: number) => {
        const data = new Float32Array(len);
        return { getChannelData: () => data };
      },
      createBufferSource: () => {
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          stopped: false,
          connect: () => undefined,
          start: () => undefined,
          stop: () => {
            src.stopped = true;
          },
          disconnect: () => undefined,
        };
        replaySourceHolder.current = src;
        return src;
      },
      createScriptProcessor: () => {
        const node = {
          onaudioprocess: null as FakeCaptureCb | null,
          connect: () => {
            captureHolder.fn = node.onaudioprocess;
            captureHolder.node = node;
          },
          disconnect: () => undefined,
        };
        return node;
      },
    } as unknown as AudioContext & { setState: (next: AudioContextState) => void };

    return {
      ctx,
      sources,
      captureHolder,
      replaySourceHolder,
      getCreateSourceCalls: () => createSourceCalls,
    };
  };

  // 1. Pre-commit hot-swap -> commitForFastTranscribe passes replacement live track & rewires micCapture
  {
    const h = createHarness();
    const t1: MockAudioTrack = { kind: 'audio', id: 'mic_1', readyState: 'live' };
    const t2: MockAudioTrack = { kind: 'audio', id: 'mic_2', readyState: 'live' };
    const s1 = makeStream([t1], 0.12);
    const s2 = makeStream([t2], 0.25);

    const bridge = new WebRtcPreRollAudioBridge({
      audioCtx: h.ctx,
      rawMicStream: s1,
    });
    assert.equal(bridge.isPreRollOutboundActive, true);
    assert.equal(h.sources.length, 1);

    bridge.replaceRawMicStream(s2);
    t1.readyState = 'ended';

    assert.equal(h.sources.length, 2, 'replaceRawMicStream must create a new MediaStreamAudioSourceNode');
    assert.ok(
      h.sources[0]?.disconnectedFrom.includes('all'),
      'previous micSource must be disconnected on hot-swap',
    );
    assert.ok(
      h.sources[1]?.connectedTo.includes(h.captureHolder.node),
      'active micCapture must be rewired to the replacement micSource',
    );

    const replacedTracks: unknown[] = [];
    const sender = {
      replaceTrack: async (trk: unknown) => {
        replacedTracks.push(trk);
      },
    } as unknown as RTCRtpSender;

    bridge.commitForFastTranscribe(sender);
    assert.deepEqual(
      replacedTracks,
      [t2],
      'commitForFastTranscribe must pass the replacement live track to sender.replaceTrack',
    );
    assert.equal(bridge.isPreRollOutboundActive, false);
    bridge.dispose();
  }

  // 2. commitForFastTranscribe skips sender.replaceTrack when candidate track is ended or missing
  {
    const h = createHarness();
    const endedTrack: MockAudioTrack = { kind: 'audio', id: 'mic_ended', readyState: 'ended' };
    const bridge = new WebRtcPreRollAudioBridge({
      audioCtx: h.ctx,
      rawMicStream: makeStream([endedTrack], 0),
    });
    const replacedTracks: unknown[] = [];
    bridge.commitForFastTranscribe({
      replaceTrack: async (trk: unknown) => {
        replacedTracks.push(trk);
      },
    } as unknown as RTCRtpSender);
    assert.deepEqual(
      replacedTracks,
      [],
      'commitForFastTranscribe must skip replaceTrack when track readyState is ended',
    );
    bridge.dispose();
  }

  // 3. Mid-replay hot-swap during commitToSender swaps to the replacement live track on replay completion
  {
    const h = createHarness();
    const t1: MockAudioTrack = { kind: 'audio', id: 'duplex_mic_1', readyState: 'live' };
    const t2: MockAudioTrack = { kind: 'audio', id: 'duplex_mic_2', readyState: 'live' };
    const s1 = makeStream([t1], 0.15);
    const s2 = makeStream([t2], 0.3);

    const bridge = new WebRtcPreRollAudioBridge({
      audioCtx: h.ctx,
      rawMicStream: s1,
      replaySafetyTimeoutMs: 500,
    });

    const voicedFloat = new Float32Array(320).fill(0.2);
    for (let i = 0; i < 8; i += 1) {
      h.captureHolder.fn?.({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
    }

    const replacedTracks: unknown[] = [];
    const sender = {
      replaceTrack: async (trk: unknown) => {
        replacedTracks.push(trk);
      },
    } as unknown as RTCRtpSender;

    const res = bridge.commitToSender(sender);
    assert.equal(res.replayedSpeech, true);
    assert.equal(bridge.isPreRollOutboundActive, true, 'txDest remains active while replay is running');
    assert.equal(replacedTracks.length, 0);

    // Hot-swap occurs mid-replay and initial track is stopped
    bridge.replaceRawMicStream(s2);
    t1.readyState = 'ended';

    // Replay completes -> swapToRawMic must resolve the replacement track, not the ended initial track
    h.replaySourceHolder.current?.onended?.();
    assert.deepEqual(
      replacedTracks,
      [t2],
      'mid-replay hot-swap must transition sender.replaceTrack to replacement live track',
    );
    assert.equal(bridge.isPreRollOutboundActive, false);
    bridge.dispose();
  }

  // 4. Pre-commit hot-swap during commitToSender with ended replacement track skips replaceTrack
  {
    const h = createHarness();
    const t1: MockAudioTrack = { kind: 'audio', id: 'duplex_pre_1', readyState: 'live' };
    const t2: MockAudioTrack = { kind: 'audio', id: 'duplex_pre_2', readyState: 'live' };
    const bridge = new WebRtcPreRollAudioBridge({
      audioCtx: h.ctx,
      rawMicStream: makeStream([t1], 0.1),
      replaySafetyTimeoutMs: 500,
    });
    const voicedFloat = new Float32Array(320).fill(0.2);
    for (let i = 0; i < 8; i += 1) {
      h.captureHolder.fn?.({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
    }
    bridge.replaceRawMicStream(makeStream([t2], 0.2));
    t1.readyState = 'ended';
    t2.readyState = 'ended';

    const replacedTracks: unknown[] = [];
    bridge.commitToSender({
      replaceTrack: async (trk: unknown) => {
        replacedTracks.push(trk);
      },
    } as unknown as RTCRtpSender);
    h.replaySourceHolder.current?.onended?.();
    assert.deepEqual(
      replacedTracks,
      [],
      'commitToSender must skip replaceTrack when replacement track has ended before swap',
    );
    bridge.dispose();
  }

  // 5. Post-commit hot-swap keeps sampleMicRms() responsive to replacement stream energy
  {
    const h = createHarness();
    const t1: MockAudioTrack = { kind: 'audio', id: 'rms_mic_1', readyState: 'live' };
    const t2: MockAudioTrack = { kind: 'audio', id: 'rms_mic_2', readyState: 'live' };
    const s1 = makeStream([t1], 0.1);
    const s2 = makeStream([t2], 0.42);

    const bridge = new WebRtcPreRollAudioBridge({
      audioCtx: h.ctx,
      rawMicStream: s1,
    });
    bridge.commitForFastTranscribe({
      replaceTrack: async () => undefined,
    } as unknown as RTCRtpSender);

    assert.ok(Math.abs(bridge.sampleMicRms() - 0.1) < 1e-3);

    // Simulate old stream stopped (0 energy) and hot-swap to s2
    s1.__level = 0;
    t1.readyState = 'ended';
    assert.equal(bridge.sampleMicRms(), 0);

    bridge.replaceRawMicStream(s2);
    assert.ok(
      Math.abs(bridge.sampleMicRms() - 0.42) < 1e-3,
      'sampleMicRms() must read live speech energy from the replacement stream after post-commit hot-swap',
    );
    bridge.dispose();
  }

  // 6. replaceRawMicStream is a safe no-op after dispose() or when AudioContext.state === 'closed'
  {
    const h1 = createHarness('running');
    const bridge1 = new WebRtcPreRollAudioBridge({
      audioCtx: h1.ctx,
      rawMicStream: makeStream([{ kind: 'audio', id: 'd1', readyState: 'live' }], 0.1),
    });
    const beforeDisposeCalls = h1.getCreateSourceCalls();
    bridge1.dispose();
    assert.doesNotThrow(() =>
      bridge1.replaceRawMicStream(
        makeStream([{ kind: 'audio', id: 'd2', readyState: 'live' }], 0.3),
      ),
    );
    assert.equal(
      h1.getCreateSourceCalls(),
      beforeDisposeCalls,
      'replaceRawMicStream must be a no-op after dispose()',
    );

    const h2 = createHarness('running');
    const bridge2 = new WebRtcPreRollAudioBridge({
      audioCtx: h2.ctx,
      rawMicStream: makeStream([{ kind: 'audio', id: 'c1', readyState: 'live' }], 0.1),
    });
    const beforeCloseCalls = h2.getCreateSourceCalls();
    h2.ctx.setState('closed');
    assert.doesNotThrow(() =>
      bridge2.replaceRawMicStream(
        makeStream([{ kind: 'audio', id: 'c2', readyState: 'live' }], 0.3),
      ),
    );
    assert.equal(
      h2.getCreateSourceCalls(),
      beforeCloseCalls,
      'replaceRawMicStream must be a no-op when AudioContext.state === closed',
    );
    bridge2.dispose();
  }
});

test('GeminiLiveWebRtcClient.replaceLocalMediaStream defers sender.replaceTrack during pre-roll and updates localMediaStream for renegotiation', async () => {
  const { GeminiLiveWebRtcClient } = await import('../src/managed-agent/gemini-live-webrtc-client');
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');

  const makeTrack = (id: string, readyState: 'live' | 'ended' = 'live') =>
    ({ kind: 'audio', id, readyState }) as unknown as MediaStreamTrack;
  const makeStream = (track: MediaStreamTrack) =>
    ({
      getAudioTracks: () => [track],
      getTracks: () => [track],
    }) as unknown as MediaStream;

  const initialRawTrack = makeTrack('raw_initial');
  const preRollTxTrack = makeTrack('preroll_tx_track');
  const replacementTrack = makeTrack('raw_replacement');
  const postCommitTrack = makeTrack('raw_post_commit');

  const addedTracks: MediaStreamTrack[] = [];
  const replacedTracks: MediaStreamTrack[] = [];
  let senderTrack: MediaStreamTrack = preRollTxTrack;

  const client = new GeminiLiveWebRtcClient({
    mediaStream: makeStream(initialRawTrack),
    initialOutboundStream: makeStream(preRollTxTrack),
    audioSink: new WebRtcAudioPlaybackSink(1.0),
    sendSignaling: () => true,
    peerConnectionFactory: () =>
      ({
        connectionState: 'connected',
        iceConnectionState: 'connected',
        localDescription: null,
        sctp: { maxMessageSize: 65_536 },
        ontrack: null,
        ondatachannel: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        addTrack: (track: MediaStreamTrack) => {
          addedTracks.push(track);
          senderTrack = track;
          return {
            get track() {
              return senderTrack;
            },
            replaceTrack: async (next: MediaStreamTrack) => {
              senderTrack = next;
              replacedTracks.push(next);
            },
          };
        },
        addTransceiver: () => ({}),
        createDataChannel: (label: string) => ({
          label,
          readyState: 'open',
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => undefined,
          close: () => undefined,
        }),
        createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\nm=audio 9\r\n' }),
        setLocalDescription: async () => undefined,
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      }) as unknown as RTCPeerConnection,
  });

  await client.start();
  assert.deepEqual(addedTracks, [preRollTxTrack]);

  // Pre-commit recovery with deferTrackSwap: true must NOT disrupt active pre-roll txDest track
  const deferredSwap = await client.replaceLocalMediaStream(makeStream(replacementTrack), {
    deferTrackSwap: true,
  });
  assert.equal(deferredSwap, false);
  assert.deepEqual(replacedTracks, []);

  // Even without explicit option, active initialOutboundStream track on audioSender must not be disrupted
  const autoDeferredSwap = await client.replaceLocalMediaStream(makeStream(replacementTrack));
  assert.equal(autoDeferredSwap, false);
  assert.deepEqual(replacedTracks, []);

  // Subsequent renegotiation must attach the updated localMediaStream (replacementTrack), not initialRawTrack
  await client.renegotiate({ interactionId: 'int_1' });
  assert.deepEqual(addedTracks, [preRollTxTrack, replacementTrack]);

  // Post-renegotiation recovery (sender now holds live mic track) swaps immediately without deferTrackSwap: false
  const postCommitSwap = await client.replaceLocalMediaStream(makeStream(postCommitTrack));
  assert.equal(postCommitSwap, true);
  assert.deepEqual(replacedTracks, [postCommitTrack]);

  // Even a stale deferTrackSwap: true cannot suppress replaceTrack once sender carries raw mic
  const postCommitTrack2 = makeTrack('raw_post_commit_2');
  const postCommitSwap2 = await client.replaceLocalMediaStream(makeStream(postCommitTrack2), {
    deferTrackSwap: true,
  });
  assert.equal(postCommitSwap2, true);
  assert.deepEqual(replacedTracks, [postCommitTrack, postCommitTrack2]);

  // Dead passiveMic refs must be removed from useLiveDuplexVoice.ts and bridge hot-swap wired
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(
    resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  assert.equal(voiceSrc.includes('passiveMicSourceRef'), false);
  assert.equal(voiceSrc.includes('passiveMicAnalyserRef'), false);
  assert.equal(voiceSrc.includes('passiveMicBufRef'), false);
  assert.ok(voiceSrc.includes('replaceRawMicStream(nextStream)'));
  assert.ok(voiceSrc.includes('webrtcPreRollBridgeRef.current?.abortPreRollOutbound()'));
  assert.equal(voiceSrc.includes('deferTrackSwap: bridge?.isPreRollOutboundActive ?? false'), false);

  client.close();
});

test('LoopbackWebRtcPcmSink retains webrtc_loopback on NotAllowedError, recovers on resumePlayback/statechange/dispose, and falls back on non-autoplay errors', async () => {
  const { LoopbackWebRtcPcmSink } = await import('../src/managed-agent/live-audio-output');

  const notAllowedErr = Object.assign(new Error('play() blocked by autoplay policy'), {
    name: 'NotAllowedError',
  });
  const abortErr = Object.assign(new Error('play() aborted'), {
    name: 'AbortError',
  });

  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevRTCPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevMediaStream = (globalThis as { MediaStream?: unknown }).MediaStream;

  let playOutcome: 'resolve' | 'not_allowed' | 'abort' = 'not_allowed';
  let iceOutcome: 'connected' | 'failed' = 'connected';
  let playCalls = 0;
  let audioPaused = true;
  const audioListeners = new Map<string, Set<() => void>>();

  const makeFakeAudioEl = () => ({
    autoplay: false,
    playsInline: false,
    muted: false,
    volume: 1,
    srcObject: null as unknown,
    style: {} as Record<string, string>,
    get paused() {
      return audioPaused;
    },
    setAttribute: () => undefined,
    addEventListener: (ev: string, fn: () => void) => {
      if (!audioListeners.has(ev)) audioListeners.set(ev, new Set());
      audioListeners.get(ev)!.add(fn);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      audioListeners.get(ev)?.delete(fn);
    },
    play: () => {
      playCalls += 1;
      if (playOutcome === 'not_allowed') {
        audioPaused = true;
        return Promise.reject(notAllowedErr);
      }
      if (playOutcome === 'abort') {
        audioPaused = true;
        return Promise.reject(abortErr);
      }
      audioPaused = false;
      return Promise.resolve();
    },
    pause: () => {
      audioPaused = true;
    },
    remove: () => undefined,
  });

  const peers: FakeLoopbackPeerConnection[] = [];
  class FakeLoopbackPeerConnection {
    signalingState = 'stable';
    iceConnectionState = 'new';
    connectionState = 'new';
    onicecandidate: ((ev: { candidate: unknown }) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    ontrack: ((ev: { track: unknown; streams?: unknown[] }) => void) | null = null;
    closed = false;

    constructor() {
      peers.push(this);
    }

    addTrack() {
      // Track registered on pc1
    }

    async createOffer() {
      return { type: 'offer', sdp: 'v=0' };
    }

    async createAnswer() {
      return { type: 'answer', sdp: 'v=0' };
    }

    async setLocalDescription() {}

    async setRemoteDescription(desc: { type: string }) {
      if (desc.type === 'offer') {
        // Trigger ontrack on pc2
        queueMicrotask(() => {
          this.ontrack?.({ track: { stop: () => undefined }, streams: [{}] });
        });
      }
      if (desc.type === 'answer') {
        queueMicrotask(() => {
          for (const peer of peers) {
            peer.iceConnectionState = iceOutcome;
            peer.connectionState = iceOutcome;
            peer.oniceconnectionstatechange?.();
          }
        });
      }
    }

    async addIceCandidate() {}

    close() {
      this.closed = true;
      this.signalingState = 'closed';
    }
  }

  class FakeMediaStream {
    constructor(private readonly tracks: unknown[] = []) {}
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }

  const createFakeAudioContext = (initialState: AudioContextState = 'running') => {
    let ctxState: AudioContextState = initialState;
    let resumeCalls = 0;
    const listeners = new Map<string, Set<() => void>>();
    let destinationConnected = false;
    const ctx = {
      get state(): AudioContextState {
        return ctxState;
      },
      setState(next: AudioContextState) {
        ctxState = next;
        for (const fn of listeners.get('statechange') ?? []) {
          fn();
        }
      },
      get resumeCalls() {
        return resumeCalls;
      },
      get destinationConnected() {
        return destinationConnected;
      },
      currentTime: 0,
      destination: { __dest: true },
      addEventListener(ev: string, fn: () => void) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener(ev: string, fn: () => void) {
        listeners.get(ev)?.delete(fn);
      },
      resume() {
        resumeCalls += 1;
        ctxState = 'running';
        return Promise.resolve();
      },
      createGain() {
        return {
          gain: { value: 1, setTargetAtTime: () => undefined },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      },
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          connect: (target: unknown) => {
            if (target === ctx.destination) {
              destinationConnected = true;
            }
          },
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        };
      },
      createMediaStreamDestination() {
        return {
          stream: {
            getAudioTracks: () => [{ stop: () => undefined }],
            getTracks: () => [{ stop: () => undefined }],
          },
        };
      },
    };
    return ctx;
  };

  (globalThis as { document?: unknown }).document = {
    body: { appendChild: () => undefined },
    createElement: (tag: string) => {
      assert.equal(tag, 'audio');
      return makeFakeAudioEl();
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    },
    configurable: true,
  });
  (globalThis as { window?: unknown }).window = {};
  (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakeLoopbackPeerConnection;
  (globalThis as { MediaStream?: unknown }).MediaStream = FakeMediaStream;

  try {
    // 1. NotAllowedError keeps webrtc_loopback route and emits playbackBlocked(true, err)
    peers.length = 0;
    playCalls = 0;
    playOutcome = 'not_allowed';
    iceOutcome = 'connected';
    const ctx1 = createFakeAudioContext('suspended');
    const blockedEvents1: Array<{ blocked: boolean; errName?: string }> = [];
    const sink1 = new LoopbackWebRtcPcmSink({
      audioCtx: ctx1 as unknown as AudioContext,
      initialVolume: 0.9,
      onPlaybackBlockedChange: (blocked, err) => {
        blockedEvents1.push({
          blocked,
          errName:
            err && typeof err === 'object' ? String((err as { name?: unknown }).name) : undefined,
        });
      },
    });
    const route1 = await sink1.init();
    assert.equal(route1, 'webrtc_loopback', 'NotAllowedError must retain webrtc_loopback route');
    assert.equal(ctx1.destinationConnected, false, 'must NOT fall back to direct_destination');
    assert.ok(sink1.audioElement, 'loopback <audio> element must stay attached');
    assert.equal(sink1.isPlaybackBlocked, true);
    assert.deepEqual(blockedEvents1, [{ blocked: true, errName: 'NotAllowedError' }]);

    // 2. resumePlayback() invokes ctx.resume() + audioEl.play() synchronously and clears blocked state
    playOutcome = 'resolve';
    const playCallsBefore = playCalls;
    const resumePromise = sink1.resumePlayback();
    assert.equal(
      ctx1.resumeCalls,
      1,
      'resumePlayback() must invoke ctx.resume() synchronously inside user gesture',
    );
    assert.equal(
      playCalls,
      playCallsBefore + 1,
      'resumePlayback() must invoke audioEl.play() synchronously inside user gesture',
    );
    const recovered = await resumePromise;
    assert.equal(recovered, true);
    assert.equal(sink1.route, 'webrtc_loopback');
    assert.equal(sink1.isPlaybackBlocked, false);
    assert.deepEqual(blockedEvents1, [
      { blocked: true, errName: 'NotAllowedError' },
      { blocked: false, errName: undefined },
    ]);
    sink1.dispose();

    // 3. Clearing blocked state when ctx transitions to running and audioEl plays, and on dispose()
    peers.length = 0;
    playOutcome = 'not_allowed';
    iceOutcome = 'connected';
    const ctx2 = createFakeAudioContext('suspended');
    const blockedEvents2: boolean[] = [];
    const sink2 = new LoopbackWebRtcPcmSink({
      audioCtx: ctx2 as unknown as AudioContext,
      initialVolume: 0.9,
      onPlaybackBlockedChange: (blocked) => blockedEvents2.push(blocked),
    });
    assert.equal(await sink2.init(), 'webrtc_loopback');
    assert.equal(sink2.isPlaybackBlocked, true);
    playOutcome = 'resolve';
    ctx2.setState('running');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(
      sink2.isPlaybackBlocked,
      false,
      'blocked state must clear when ctx transitions to running and audioEl plays',
    );
    assert.deepEqual(blockedEvents2, [true, false]);
    sink2.dispose();

    // dispose() clears blocked state automatically
    peers.length = 0;
    playOutcome = 'not_allowed';
    const ctx3 = createFakeAudioContext('running');
    const blockedEvents3: boolean[] = [];
    const sink3 = new LoopbackWebRtcPcmSink({
      audioCtx: ctx3 as unknown as AudioContext,
      initialVolume: 0.9,
      onPlaybackBlockedChange: (blocked) => blockedEvents3.push(blocked),
    });
    assert.equal(await sink3.init(), 'webrtc_loopback');
    assert.equal(sink3.isPlaybackBlocked, true);
    sink3.dispose();
    assert.equal(sink3.isPlaybackBlocked, false);
    assert.deepEqual(blockedEvents3, [true, false]);

    // 4. Non-NotAllowedError (AbortError) falls back to direct_destination without emitting blocked
    peers.length = 0;
    playOutcome = 'abort';
    iceOutcome = 'connected';
    const ctx4 = createFakeAudioContext('running');
    const blockedEvents4: boolean[] = [];
    const sink4 = new LoopbackWebRtcPcmSink({
      audioCtx: ctx4 as unknown as AudioContext,
      initialVolume: 0.9,
      onPlaybackBlockedChange: (blocked) => blockedEvents4.push(blocked),
    });
    assert.equal(await sink4.init(), 'direct_destination');
    assert.equal(ctx4.destinationConnected, true);
    assert.equal(sink4.isPlaybackBlocked, false);
    assert.deepEqual(blockedEvents4, []);
    sink4.dispose();

    // 5. ICE failure falls back to direct_destination without falsely showing unlock prompt
    peers.length = 0;
    playOutcome = 'not_allowed';
    iceOutcome = 'failed';
    const ctx5 = createFakeAudioContext('running');
    const blockedEvents5: boolean[] = [];
    const sink5 = new LoopbackWebRtcPcmSink({
      audioCtx: ctx5 as unknown as AudioContext,
      initialVolume: 0.9,
      onPlaybackBlockedChange: (blocked) => blockedEvents5.push(blocked),
    });
    assert.equal(await sink5.init(), 'direct_destination');
    assert.equal(ctx5.destinationConnected, true);
    assert.equal(sink5.isPlaybackBlocked, false);
    assert.deepEqual(blockedEvents5, []);
    sink5.dispose();
  } finally {
    (globalThis as { document?: unknown }).document = prevDocument;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRTCPeerConnection;
    (globalThis as { MediaStream?: unknown }).MediaStream = prevMediaStream;
  }
});

test('resumeBlockedVoicePlayback invokes fallbackSink and AudioContext.resume synchronously and requires running state', async () => {
  const { resumeBlockedVoicePlayback } = await import('../src/managed-agent/live-audio-output');

  // 1. Calls fallbackSink.resumePlayback() and ctx.resume() synchronously before awaiting
  const callOrder: string[] = [];
  let resolveFallback!: (ok: boolean) => void;
  let resolveCtx!: () => void;
  const ctx1 = {
    state: 'suspended' as AudioContextState,
    resume: () => {
      callOrder.push('ctx.resume');
      return new Promise<void>((r) => {
        resolveCtx = () => {
          ctx1.state = 'running';
          r();
        };
      });
    },
  };
  const fallbackSink1 = {
    resumePlayback: () => {
      callOrder.push('fallbackSink.resumePlayback');
      return new Promise<boolean>((r) => {
        resolveFallback = r;
      });
    },
  };

  const pending = resumeBlockedVoicePlayback({
    webrtcSink: null,
    fallbackSink: fallbackSink1,
    audioContexts: [ctx1],
  });
  assert.deepEqual(
    callOrder,
    ['ctx.resume', 'fallbackSink.resumePlayback'],
    'both ctx.resume and fallbackSink.resumePlayback must run synchronously inside the user gesture',
  );
  resolveCtx();
  resolveFallback(true);
  assert.equal(await pending, true);

  // 2. Returns false when resumed AudioContext remains suspended
  const stuckCtx = {
    state: 'suspended' as AudioContextState,
    resume: () => Promise.resolve(),
  };
  const stuckResult = await resumeBlockedVoicePlayback({
    webrtcSink: null,
    fallbackSink: { resumePlayback: async () => true },
    audioContexts: [stuckCtx],
  });
  assert.equal(stuckResult, false, 'must return false when AudioContext does not reach running');

  // 3. Returns false when fallbackSink.resumePlayback() fails even if AudioContext reaches running
  const runningCtx = {
    state: 'suspended' as AudioContextState,
    resume: () => {
      runningCtx.state = 'running';
      return Promise.resolve();
    },
  };
  const sinkFailResult = await resumeBlockedVoicePlayback({
    webrtcSink: null,
    fallbackSink: { resumePlayback: async () => false },
    audioContexts: [runningCtx],
  });
  assert.equal(sinkFailResult, false, 'must return false when fallbackSink playback stays blocked');
});

test('AudioContext stall recovery detects stalled suspended contexts and clears on running state', async () => {
  const { probeStalledAudioContext } = await import('../src/managed-agent/live-audio-output');
  const { attachAudioContextResumeGuard } = await import('../src/managed-agent/live-voice-helpers');
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  // 1. Stays suspended after resume() resolves -> reports blocked (true)
  const suspendedCtx = {
    state: 'suspended' as AudioContextState,
    resume: () => Promise.resolve(),
  };
  assert.equal(await probeStalledAudioContext(suspendedCtx, 30), true);

  // 2. resume() stays pending indefinitely while suspended -> times out and reports blocked (true)
  const pendingCtx = {
    state: 'suspended' as AudioContextState,
    resume: () => new Promise<void>(() => undefined),
  };
  assert.equal(await probeStalledAudioContext(pendingCtx, 25), true);

  // 3. resume() transitions to running -> reports not blocked (false)
  const recoveringCtx = {
    state: 'suspended' as AudioContextState,
    resume: () => {
      recoveringCtx.state = 'running';
      return Promise.resolve();
    },
  };
  assert.equal(await probeStalledAudioContext(recoveringCtx, 30), false);

  // 4. closed context -> reports not blocked (false)
  const closedCtx = {
    state: 'closed' as AudioContextState,
    resume: () => Promise.resolve(),
  };
  assert.equal(await probeStalledAudioContext(closedCtx, 30), false);

  // 5. attachAudioContextResumeGuard notifies onStateChange('running') to clear blocked state
  let blocked = true;
  const fakeCtx = {
    state: 'suspended' as AudioContextState,
    onstatechange: null as (() => void) | null,
    resume: () => Promise.resolve(),
  };
  const detach = attachAudioContextResumeGuard(fakeCtx as unknown as AudioContext, {
    isActive: () => true,
    onStateChange: (state) => {
      if (state === 'running') {
        blocked = false;
      }
    },
  });
  fakeCtx.state = 'running';
  fakeCtx.onstatechange?.();
  assert.equal(blocked, false);
  detach();

  // 6. Verify useLiveDuplexVoice.ts wires LoopbackWebRtcPcmSink, fallbackSink, and stall probe
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(
    resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  assert.ok(
    voiceSrc.includes('fallbackSink: fallbackSinkRef.current,'),
    'resumeBlockedAudio must pass fallbackSinkRef.current to resumeBlockedVoicePlayback',
  );
  assert.ok(
    voiceSrc.includes('probeStalledAudioContext(liveCtx)'),
    'tick_after_audio must probe stalled AudioContext and set playbackBlocked when still suspended',
  );
  const loopbackCtorIdx = voiceSrc.indexOf('const sink = new LoopbackWebRtcPcmSink(');
  const loopbackInitIdx = voiceSrc.indexOf('const route = await sink.init();', loopbackCtorIdx);
  assert.ok(loopbackCtorIdx >= 0 && loopbackInitIdx > loopbackCtorIdx);
  const loopbackCtorBlock = voiceSrc.slice(loopbackCtorIdx, loopbackInitIdx);
  assert.ok(
    loopbackCtorBlock.includes('onPlaybackBlockedChange:'),
    'activateWebSocketFallback must wire LoopbackWebRtcPcmSink.onPlaybackBlockedChange',
  );
  assert.ok(
    loopbackCtorBlock.includes("sendClientAudioDiag('audio_playback_blocked'"),
    'LoopbackWebRtcPcmSink.onPlaybackBlockedChange must emit audio_playback_blocked diagnostic',
  );
  assert.ok(
    loopbackCtorBlock.includes("sendClientAudioDiag('audio_playback_resumed')"),
    'LoopbackWebRtcPcmSink.onPlaybackBlockedChange must emit audio_playback_resumed diagnostic',
  );
});

test('useLiveDuplexVoice early retry before getUserMedia synchronizes websocket mode, retains binary PCM, skips WebRTC/pre-roll, and cleans up on retry exhaustion', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;

  interface FakeWsInstance {
    url: string;
    binaryType: string;
    readyState: number;
    bufferedAmount: number;
    onopen: (() => void) | null;
    onmessage: ((ev: MessageEvent) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: CloseEvent) => void) | null;
    sent: unknown[];
    closedWith: Array<{ code?: number; reason?: string }>;
    send: (data: unknown) => void;
    close: (code?: number, reason?: string) => void;
    simulateOpen: () => void;
    simulateBinaryMessage: (buf: ArrayBuffer) => void;
    simulateJsonMessage: (msg: Record<string, unknown>) => void;
    simulateErrorAndClose: (code?: number, reason?: string) => void;
  }

  interface FakeAudioCtxRecord {
    state: AudioContextState;
    closed: boolean;
    mediaStreamSources: MediaStream[];
    bufferSourcesStarted: number;
    scriptProcessorsCreated: number;
  }

  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const waitFor = async (predicate: () => boolean, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  const activeHooks: Array<ReturnType<typeof useLiveDuplexVoice>> = [];

  const setupHarness = () => {
    const sockets: FakeWsInstance[] = [];
    const audioContexts: FakeAudioCtxRecord[] = [];
    const rtcPeerConnections: unknown[] = [];
    let rafCalls = 0;
    let getUserMediaDeferred = createDeferred<MediaStream>();

    class FakeWebSocket implements FakeWsInstance {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      url: string;
      binaryType = 'blob';
      readyState = FakeWebSocket.CONNECTING;
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      sent: unknown[] = [];
      closedWith: Array<{ code?: number; reason?: string }> = [];

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }

      send(data: unknown) {
        this.sent.push(data);
      }

      close(code?: number, reason?: string) {
        this.closedWith.push({ code, reason });
        this.readyState = FakeWebSocket.CLOSED;
      }

      simulateOpen() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }

      simulateBinaryMessage(buf: ArrayBuffer) {
        this.onmessage?.({ data: buf } as MessageEvent);
      }

      simulateJsonMessage(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }

      simulateErrorAndClose(code = 1006, reason = 'Abnormal closure') {
        this.onerror?.();
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
    }

    class FakeAudioContext {
      sampleRate = 48_000;
      currentTime = 1.0;
      destination = {};
      onstatechange: (() => void) | null = null;
      readonly record: FakeAudioCtxRecord;

      constructor() {
        this.record = {
          state: 'running',
          closed: false,
          mediaStreamSources: [],
          bufferSourcesStarted: 0,
          scriptProcessorsCreated: 0,
        };
        audioContexts.push(this.record);
      }

      get state(): AudioContextState {
        return this.record.state;
      }

      resume() {
        if (this.record.state !== 'closed') {
          this.record.state = 'running';
        }
        return Promise.resolve();
      }

      close() {
        this.record.state = 'closed';
        this.record.closed = true;
        return Promise.resolve();
      }

      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => undefined,
            setTargetAtTime: () => undefined,
            linearRampToValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          connect: () => undefined,
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        };
      }

      createMediaStreamSource(stream: MediaStream) {
        this.record.mediaStreamSources.push(stream);
        return {
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createScriptProcessor() {
        this.record.scriptProcessorsCreated += 1;
        return {
          onaudioprocess: null,
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createMediaStreamDestination() {
        return {
          stream: {
            getTracks: () => [],
            getAudioTracks: () => [],
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data,
          copyToChannel: (src: Float32Array) => {
            data.set(src.subarray(0, length));
          },
        };
      }

      createBufferSource() {
        const rec = this.record;
        return {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => {
            rec.bufferSourcesStarted += 1;
          },
          stop: () => undefined,
        };
      }

      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
          connect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
    }

    class FakeRTCPeerConnection {
      connectionState = 'new';
      iceConnectionState = 'new';
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      sctp = { maxMessageSize: 65_536 };
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;

      constructor() {
        rtcPeerConnections.push(this);
      }

      addTrack() {
        return {};
      }
      addTransceiver() {
        return {};
      }
      createDataChannel(label: string) {
        return {
          label,
          readyState: 'connecting',
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => undefined,
          close: () => undefined,
        };
      }
      async createOffer() {
        return { type: 'offer' as const, sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' };
      }
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
      }
      async setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
      }
      close() {
        this.connectionState = 'closed';
        this.iceConnectionState = 'closed';
      }
    }

    const storage = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };

    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakeRTCPeerConnection;
    (globalThis as { document?: unknown }).document = {
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '?liveTransport=webrtc' },
      localStorage: fakeLocalStorage,
      AudioContext: FakeAudioContext,
      requestAnimationFrame: () => {
        rafCalls += 1;
        return rafCalls;
      },
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => getUserMediaDeferred.promise,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
    function Harness() {
      capturedHook = useLiveDuplexVoice({ sessionId: 'msess_early_retry', configured: true });
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'useLiveDuplexVoice harness must capture hook result');
    activeHooks.push(capturedHook);

    const createMockStream = () => {
      let stopped = false;
      const track = {
        kind: 'audio',
        enabled: true,
        readyState: 'live',
        onended: null as (() => void) | null,
        stop: () => {
          stopped = true;
          track.readyState = 'ended';
        },
      };
      const stream = {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
      return {
        stream,
        isStopped: () => stopped,
      };
    };

    return {
      hook: capturedHook as ReturnType<typeof useLiveDuplexVoice>,
      sockets,
      audioContexts,
      rtcPeerConnections,
      getRafCalls: () => rafCalls,
      resolveMic: (s: MediaStream) => getUserMediaDeferred.resolve(s),
      resetMicDeferred: () => {
        getUserMediaDeferred = createDeferred<MediaStream>();
      },
      createMockStream,
    };
  };

  try {
    // 1. Early retry before getUserMedia() resolves:
    //    - Initial 'webrtc' WS fails -> retry opens 'websocket' WS
    //    - Incoming binary PCM received before mic grant is retained (not dropped)
    //    - Once getUserMedia() resolves, skips WebRTC/pre-roll, attaches mic to fallback pipeline,
    //      drains retained binary PCM to fallback sink, and starts vocal meter
    {
      const env = setupHarness();
      const startPromise = env.hook.start();

      // Initial signaling socket opens in parallel with getUserMedia() in 'webrtc' mode
      assert.equal(env.sockets.length, 1);
      assert.match(env.sockets[0]!.url, /transport=webrtc/);

      // Initial signaling socket disconnects transiently before getUserMedia() resolves
      env.sockets[0]!.simulateErrorAndClose(1006, 'Transient network hiccup');

      // Wait for LiveTransportSupervisor retry #1 to open a 'websocket' mode socket
      await waitFor(() => env.sockets.length === 2, 2_500);
      assert.doesNotMatch(env.sockets[1]!.url, /transport=webrtc/);

      // Retried socket opens and receives binary PCM + live.ready BEFORE getUserMedia() resolves
      env.sockets[1]!.simulateOpen();
      const pcmChunk = new Int16Array([1200, -1200, 1800, -1800, 900, -900]).buffer;
      env.sockets[1]!.simulateBinaryMessage(pcmChunk);
      env.sockets[1]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });

      // Now grant microphone permission
      const mic = env.createMockStream();
      env.resolveMic(mic.stream);
      await startPromise;

      assert.equal(
        env.rtcPeerConnections.length,
        0,
        'Must not create GeminiLiveWebRtcClient after early retry switched to websocket mode',
      );
      assert.equal(
        env.audioContexts.length,
        1,
        'Must reuse single fallback AudioContext without creating an orphaned WebRtcPreRollAudioBridge context',
      );
      assert.equal(
        env.audioContexts[0]!.mediaStreamSources.length,
        1,
        'Microphone stream must be attached to WebSocket fallback AudioContext',
      );
      assert.equal(
        env.audioContexts[0]!.mediaStreamSources[0],
        mic.stream,
        'Attached MediaStream must be the granted microphone stream',
      );
      assert.ok(
        env.audioContexts[0]!.bufferSourcesStarted >= 1,
        'Binary PCM received before getUserMedia() must be retained and drained into fallback sink',
      );
      assert.ok(
        env.getRafCalls() >= 1,
        'Vocal meter loop must start after attaching microphone in WebSocket fallback mode',
      );
      assert.equal(mic.isStopped(), false, 'Active microphone stream must remain live');

      env.hook.stop();
      assert.equal(mic.isStopped(), true, 'stop() must stop active microphone tracks');
    }

    // 2. Retry exhaustion before getUserMedia() resolves:
    //    - All retries fail before user grants mic
    //    - When getUserMedia() resolves, all MediaStream tracks are stopped and no AudioContext leaks
    {
      const env = setupHarness();
      const startPromise = env.hook.start();

      assert.equal(env.sockets.length, 1);
      // Fail initial attempt + all 3 supervisor retries (4 sockets total)
      let closedCount = 0;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        await waitFor(() => env.sockets.length > closedCount, 5_500);
        env.sockets[closedCount]!.simulateErrorAndClose(1006, `Drop #${attempt + 1}`);
        closedCount += 1;
      }

      // Now resolve getUserMedia() after retries have already exhausted
      const mic = env.createMockStream();
      env.resolveMic(mic.stream);
      await startPromise;

      assert.equal(
        mic.isStopped(),
        true,
        'All MediaStream tracks must be stopped when getUserMedia() resolves after retry exhaustion',
      );
      assert.equal(
        env.rtcPeerConnections.length,
        0,
        'Must not create RTCPeerConnection after retry exhaustion',
      );
      assert.ok(
        env.audioContexts.every((ctx) => ctx.closed),
        'Every created AudioContext must be closed after retry exhaustion',
      );
    }

    // 3. Healthy initial WebRTC signaling socket during getUserMedia():
    //    - Preserves parallel startup and starts GeminiLiveWebRtcClient in WebRTC mode
    {
      const env = setupHarness();
      const startPromise = env.hook.start();

      assert.equal(env.sockets.length, 1);
      assert.match(env.sockets[0]!.url, /transport=webrtc/);
      env.sockets[0]!.simulateOpen();

      const mic = env.createMockStream();
      env.resolveMic(mic.stream);
      await startPromise;

      assert.equal(
        env.rtcPeerConnections.length,
        1,
        'Healthy WebRTC startup must still negotiate RTCPeerConnection',
      );
      assert.ok(env.getRafCalls() >= 1, 'Healthy WebRTC startup must start vocal meter');

      env.hook.stop();
      assert.equal(mic.isStopped(), true);
    }

    // 4. Retry fires while start() is awaiting active WS readiness (getUserMedia resolved during backoff):
    //    - Must tear down pre-roll bridge, skip RTCPeerConnection, attach fallback mic, and start vocal meter
    {
      const env = setupHarness();
      const startPromise = env.hook.start();

      assert.equal(env.sockets.length, 1);
      assert.match(env.sockets[0]!.url, /transport=webrtc/);
      env.sockets[0]!.simulateErrorAndClose(1006, 'Transient drop before mic grant');

      // Resolve getUserMedia() while retry #1 is still in backoff timer
      const mic = env.createMockStream();
      env.resolveMic(mic.stream);

      // Wait for retry #1 to open in 'websocket' mode, then open it
      await waitFor(() => env.sockets.length === 2, 2_500);
      assert.doesNotMatch(env.sockets[1]!.url, /transport=webrtc/);
      env.sockets[1]!.simulateOpen();
      await startPromise;

      assert.equal(
        env.rtcPeerConnections.length,
        0,
        'Must not create RTCPeerConnection when retry switched to websocket during startup wait',
      );
      assert.ok(
        env.audioContexts.some((ctx) => ctx.mediaStreamSources.includes(mic.stream)),
        'Microphone must be attached to fallback AudioContext after retry during startup wait',
      );
      assert.ok(env.getRafCalls() >= 1, 'Vocal meter must start after retry during startup wait');

      env.hook.stop();
      assert.equal(mic.isStopped(), true);
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('useLiveDuplexVoice starts speaker sink in parallel with closing AudioContext and getUserMedia on standard WebSocket starts, drains audio early, deduplicates sink, and disposes cleanly on mic denial', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevAudioWorkletNode = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;

  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const waitFor = async (predicate: () => boolean, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  interface FakeWorkletNodeRecord {
    disconnected: boolean;
    messages: unknown[];
    port: {
      onmessage: ((ev: MessageEvent<{ type?: string; playing?: boolean }>) => void) | null;
      postMessage: (msg: unknown) => void;
    };
  }

  interface FakePcRecord {
    closed: boolean;
    connectionState: string;
    iceConnectionState: string;
  }

  interface FakeAudioCtxRecord {
    state: AudioContextState;
    closed: boolean;
    addModuleCalls: number;
    mediaStreamSources: MediaStream[];
  }

  const activeHooks: Array<ReturnType<typeof useLiveDuplexVoice>> = [];

  const setupHarness = (opts?: {
    search?: string;
    deferAddModule?: boolean;
    deferCloseCtx?: boolean;
    completeLoopback?: boolean;
  }) => {
    const events: string[] = [];
    const sockets: Array<{
      url: string;
      readyState: number;
      sent: unknown[];
      simulateOpen: () => void;
      simulateBinaryMessage: (buf: ArrayBuffer) => void;
      getAudioDiags: () => Array<{ stage: string; detail?: string; atMs: number }>;
    }> = [];
    const audioContexts: FakeAudioCtxRecord[] = [];
    const workletNodes: FakeWorkletNodeRecord[] = [];
    const rtcPeerConnections: FakePcRecord[] = [];
    let rafCalls = 0;
    let getUserMediaCalls = 0;
    let getUserMediaDeferred = createDeferred<MediaStream>();
    let addModuleDeferred = createDeferred<void>();
    let closeCtxDeferred = createDeferred<void>();
    const diagEvents: Array<{ stage: string; detail?: string; atMs: number }> = [];

    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      url: string;
      binaryType = 'blob';
      readyState = FakeWebSocket.CONNECTING;
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      sent: unknown[] = [];

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }

      send(data: unknown) {
        this.sent.push(data);
        if (typeof data === 'string') {
          try {
            const parsed = JSON.parse(data) as { type?: string; stage?: string; detail?: string };
            if (parsed.type === 'client.audio_diag' && typeof parsed.stage === 'string') {
              diagEvents.push({
                stage: parsed.stage,
                detail: parsed.detail,
                atMs: performance.now(),
              });
            }
          } catch {
            // Ignore non-JSON
          }
        }
      }

      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }

      simulateOpen() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }

      simulateBinaryMessage(buf: ArrayBuffer) {
        this.onmessage?.({ data: buf } as MessageEvent);
      }

      getAudioDiags() {
        return diagEvents;
      }
    }

    class FakeAudioWorkletNode {
      readonly record: FakeWorkletNodeRecord;
      readonly port: FakeWorkletNodeRecord['port'];

      constructor() {
        const messages: unknown[] = [];
        const port: FakeWorkletNodeRecord['port'] = {
          onmessage: null,
          postMessage: (msg: unknown) => {
            messages.push(msg);
          },
        };
        this.port = port;
        this.record = {
          disconnected: false,
          messages,
          port,
        };
        workletNodes.push(this.record);
      }

      connect() {
        return undefined;
      }

      disconnect() {
        this.record.disconnected = true;
      }
    }

    class FakeAudioContext {
      sampleRate = 48_000;
      currentTime = 1.0;
      destination = {};
      onstatechange: (() => void) | null = null;
      readonly record: FakeAudioCtxRecord;
      readonly audioWorklet: { addModule: (url: string) => Promise<void> };

      constructor() {
        const rec: FakeAudioCtxRecord = {
          state: 'running',
          closed: false,
          addModuleCalls: 0,
          mediaStreamSources: [],
        };
        this.record = rec;
        audioContexts.push(rec);
        this.audioWorklet = {
          addModule: (url: string) => {
            if (url.includes('live-pcm-player')) {
              rec.addModuleCalls += 1;
              events.push('sink_addModule_called');
              if (opts?.deferAddModule) {
                return addModuleDeferred.promise;
              }
            }
            return Promise.resolve();
          },
        };
      }

      get state(): AudioContextState {
        return this.record.state;
      }

      resume() {
        if (this.record.state !== 'closed') {
          this.record.state = 'running';
        }
        return Promise.resolve();
      }

      close() {
        this.record.state = 'closed';
        this.record.closed = true;
        if (opts?.deferCloseCtx) {
          events.push('ctx_close_started');
          return closeCtxDeferred.promise;
        }
        return Promise.resolve();
      }

      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => undefined,
            setTargetAtTime: () => undefined,
            linearRampToValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          connect: () => undefined,
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        };
      }

      createMediaStreamSource(stream: MediaStream) {
        this.record.mediaStreamSources.push(stream);
        return {
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createScriptProcessor() {
        return {
          onaudioprocess: null,
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createMediaStreamDestination() {
        const fakeTrack = { kind: 'audio', stop: () => undefined };
        return {
          stream: {
            getTracks: () => [fakeTrack],
            getAudioTracks: () => [fakeTrack],
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data,
        };
      }

      createBufferSource() {
        return {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }

      createOscillator() {
        return {
          type: 'sine',
          frequency: { setValueAtTime: () => undefined, exponentialRampToValueAtTime: () => undefined },
          connect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
    }

    const pcInstances: FakeRTCPeerConnection[] = [];
    class FakeRTCPeerConnection {
      readonly record: FakePcRecord;
      localDescription: RTCSessionDescriptionInit | null = null;
      remoteDescription: RTCSessionDescriptionInit | null = null;
      onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      oniceconnectionstatechange: (() => void) | null = null;
      onconnectionstatechange: (() => void) | null = null;
      private addedTrack: MediaStreamTrack | null = null;
      private addedStream: MediaStream | null = null;

      constructor() {
        this.record = {
          closed: false,
          connectionState: 'new',
          iceConnectionState: 'new',
        };
        rtcPeerConnections.push(this.record);
        pcInstances.push(this);
      }

      get connectionState() {
        return this.record.connectionState;
      }
      get iceConnectionState() {
        return this.record.iceConnectionState;
      }

      addTrack(track: MediaStreamTrack, stream: MediaStream) {
        this.addedTrack = track;
        this.addedStream = stream;
        return {};
      }
      addTransceiver() {
        return {};
      }
      createDataChannel(label: string) {
        return {
          label,
          readyState: 'connecting',
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: () => undefined,
          close: () => undefined,
        };
      }
      async createOffer() {
        return { type: 'offer' as const, sdp: 'v=0\r\n' };
      }
      async createAnswer() {
        return { type: 'answer' as const, sdp: 'v=0\r\n' };
      }
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = desc;
      }
      async setRemoteDescription(desc: RTCSessionDescriptionInit) {
        this.remoteDescription = desc;
        if (opts?.completeLoopback && desc.type === 'answer') {
          const peer = pcInstances[pcInstances.length - 1];
          queueMicrotask(() => {
            if (this.record.closed || peer?.record.closed) return;
            this.record.iceConnectionState = 'connected';
            this.record.connectionState = 'connected';
            if (peer) {
              peer.record.iceConnectionState = 'connected';
              peer.record.connectionState = 'connected';
              peer.ontrack?.({
                track: this.addedTrack ?? ({ kind: 'audio' } as MediaStreamTrack),
                streams: this.addedStream ? [this.addedStream] : [],
              } as unknown as RTCTrackEvent);
              peer.oniceconnectionstatechange?.();
            }
            this.oniceconnectionstatechange?.();
          });
        }
      }
      async addIceCandidate() {
        return undefined;
      }
      close() {
        this.record.closed = true;
        this.record.connectionState = 'closed';
        this.record.iceConnectionState = 'closed';
      }
    }

    const storage = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };

    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = FakeRTCPeerConnection;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = FakeAudioWorkletNode;
    (globalThis as { document?: unknown }).document = {
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: opts?.search ?? '' },
      localStorage: fakeLocalStorage,
      AudioContext: FakeAudioContext,
      requestAnimationFrame: () => {
        rafCalls += 1;
        return rafCalls;
      },
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => {
            getUserMediaCalls += 1;
            events.push('getUserMedia_called');
            return getUserMediaDeferred.promise;
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
    function Harness() {
      capturedHook = useLiveDuplexVoice({ sessionId: 'msess_parallel_sink', configured: true });
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'useLiveDuplexVoice harness must capture hook result');
    activeHooks.push(capturedHook);

    const createMockStream = () => {
      let stopped = false;
      const track = {
        kind: 'audio',
        enabled: true,
        readyState: 'live',
        onended: null as (() => void) | null,
        stop: () => {
          stopped = true;
          track.readyState = 'ended';
        },
      };
      const stream = {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
      return { stream, isStopped: () => stopped };
    };

    return {
      hook: capturedHook as ReturnType<typeof useLiveDuplexVoice>,
      events,
      sockets,
      audioContexts,
      workletNodes,
      rtcPeerConnections,
      diagEvents,
      getRafCalls: () => rafCalls,
      getUserMediaCalls: () => getUserMediaCalls,
      resolveMic: (s: MediaStream) => {
        events.push('getUserMedia_resolved');
        getUserMediaDeferred.resolve(s);
      },
      rejectMic: (err: unknown) => {
        events.push('getUserMedia_rejected');
        getUserMediaDeferred.reject(err);
      },
      resolveAddModule: () => addModuleDeferred.resolve(),
      resolveCloseCtx: () => closeCtxDeferred.resolve(),
      resetMicDeferred: () => {
        getUserMediaDeferred = createDeferred<MediaStream>();
      },
      createMockStream,
    };
  };

  try {
    // 1. Standard WebSocket start runs LoopbackWebRtcPcmSink.init() BEFORE closingAudioCtxPromiseRef and getUserMedia settle,
    //    drains server audio early while mic acquisition is pending, starts vocal meter on active playback,
    //    and reuses the same sink when getUserMedia resolves.
    {
      const env = setupHarness({ completeLoopback: true, deferCloseCtx: true });
      // Seed a previous session with a pending close so closingAudioCtxPromiseRef is non-null on restart
      const firstStart = env.hook.start();
      const firstMic = env.createMockStream();
      env.resolveMic(firstMic.stream);
      await firstStart;
      env.hook.stop(); // Schedules stop chime & closingAudioCtxRef

      // Reset deferred mic for the second standard WebSocket start
      env.resetMicDeferred();
      env.events.length = 0;
      env.diagEvents.length = 0;
      const prevAddModules = env.audioContexts.reduce((n, c) => n + c.addModuleCalls, 0);
      const prevWorklets = env.workletNodes.length;
      const prevPcs = env.rtcPeerConnections.length;
      const prevRafs = env.getRafCalls();

      const startAtMs = performance.now();
      const startPromise = env.hook.start();

      // Sink init MUST begin BEFORE closingAudioCtxPromiseRef resolves and BEFORE getUserMedia is even called
      await waitFor(
        () => env.audioContexts.reduce((n, c) => n + c.addModuleCalls, 0) === prevAddModules + 1,
        1_000,
      );
      assert.equal(
        env.events.indexOf('sink_addModule_called') >= 0,
        true,
        'LoopbackWebRtcPcmSink.init() must start immediately on standard WebSocket start',
      );
      assert.equal(
        env.events.includes('getUserMedia_called'),
        false,
        'LoopbackWebRtcPcmSink.init() must start before closingAudioCtxPromiseRef finishes and before getUserMedia is called',
      );

      // Open the new WebSocket and let the speaker sink finish while getUserMedia is still pending
      const ws = env.sockets[env.sockets.length - 1]!;
      ws.simulateOpen();

      await waitFor(
        () => env.diagEvents.some((d) => d.stage === 'fallback_init'),
        1_500,
      );
      const fallbackInitDiag = env.diagEvents.find((d) => d.stage === 'fallback_init')!;
      assert.match(fallbackInitDiag.detail ?? '', /reason=preferred_websocket/);
      assert.equal(
        env.getRafCalls(),
        prevRafs,
        'Vocal meter must NOT start before active audio playback or microphone capture is ready',
      );

      // Incoming server PCM drains immediately before getUserMedia settles
      const pcmChunk = new Int16Array([1600, -1600, 2000, -2000, 1200, -1200]).buffer;
      ws.simulateBinaryMessage(pcmChunk);
      await waitFor(
        () => env.diagEvents.some((d) => d.stage === 'first_audio_out'),
        1_000,
      );
      const firstAudioDiag = env.diagEvents.find((d) => d.stage === 'first_audio_out')!;
      const workletNode = env.workletNodes[prevWorklets];
      assert.ok(workletNode, 'AudioWorkletNode must be created for the parallel speaker sink');
      assert.ok(
        workletNode.messages.some((m) => (m as { type?: string })?.type === 'pcm'),
        'Server PCM chunk must drain into AudioWorkletNode without waiting for getUserMedia',
      );

      // Active playback starts vocal meter immediately
      workletNode.port.onmessage?.({ data: { type: 'state', playing: true } } as MessageEvent<{
        type?: string;
        playing?: boolean;
      }>);
      assert.ok(
        env.getRafCalls() > prevRafs,
        'Vocal meter must start once active audio playback begins',
      );

      // Simulate realistic 120ms getUserMedia latency after releasing previous AudioContext close
      env.resolveCloseCtx();
      await new Promise((r) => setTimeout(r, 120));
      const micResolvedAtMs = performance.now();
      const secondMic = env.createMockStream();
      env.resolveMic(secondMic.stream);
      await startPromise;

      assert.ok(
        firstAudioDiag.atMs - startAtMs < micResolvedAtMs - startAtMs,
        'first_audio_out diagnostic must fire before getUserMedia resolves on default WebSocket start',
      );
      assert.equal(
        env.audioContexts.reduce((n, c) => n + c.addModuleCalls, 0),
        prevAddModules + 1,
        'finishWebSocketStartup must reuse the in-flight fallbackActivationPromise without creating a second LoopbackWebRtcPcmSink',
      );
      assert.equal(
        env.rtcPeerConnections.length,
        prevPcs + 2,
        'Must only create a single loopback RTCPeerConnection pair for the session',
      );
      const activeCtx = env.audioContexts[env.audioContexts.length - 1]!;
      assert.deepEqual(
        activeCtx.mediaStreamSources,
        [secondMic.stream],
        'Microphone stream must be attached to the existing fallback AudioContext once getUserMedia resolves',
      );

      env.hook.stop();
      assert.equal(secondMic.isStopped(), true);
    }

    // 2. Non-bootstrap getUserMedia rejection while LoopbackWebRtcPcmSink.init() is STILL IN FLIGHT:
    //    releaseAllResources() must cancel and dispose pending sink with zero leaked AudioWorkletNode, RTCPeerConnection, or AudioContext.
    {
      const env = setupHarness({ deferAddModule: true, completeLoopback: false });
      const startPromise = env.hook.start();

      await waitFor(
        () => env.audioContexts.some((c) => c.addModuleCalls === 1) && env.rtcPeerConnections.length === 2,
        1_000,
      );

      env.rejectMic(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      await startPromise;

      // Resolve deferred addModule after rejection to ensure late worklet completion does not leak a node
      env.resolveAddModule();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(
        env.workletNodes.length,
        0,
        'Late-resolving audioWorklet.addModule must not construct an AudioWorkletNode after disposal',
      );
      assert.ok(
        env.rtcPeerConnections.every((pc) => pc.closed),
        'All in-flight loopback RTCPeerConnections must be closed after getUserMedia rejection',
      );
      assert.ok(
        env.audioContexts.every((ctx) => ctx.closed),
        'AudioContext must be closed after non-bootstrap getUserMedia rejection',
      );
      assert.equal(
        env.getRafCalls(),
        0,
        'Vocal meter must not start when getUserMedia rejects before playback',
      );
    }

    // 3. Non-bootstrap getUserMedia rejection AFTER LoopbackWebRtcPcmSink.init() completed:
    //    releaseAllResources() must dispose completed AudioWorkletNode, RTCPeerConnections, and AudioContext.
    {
      const env = setupHarness({ completeLoopback: true });
      const startPromise = env.hook.start();
      env.sockets[0]!.simulateOpen();

      await waitFor(() => env.diagEvents.some((d) => d.stage === 'fallback_init'), 1_500);
      assert.equal(env.workletNodes.length, 1);
      assert.equal(env.rtcPeerConnections.length, 2);

      env.rejectMic(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      await startPromise;

      assert.equal(
        env.workletNodes[0]!.disconnected,
        true,
        'Completed AudioWorkletNode must be disconnected after getUserMedia rejection',
      );
      assert.ok(
        env.rtcPeerConnections.every((pc) => pc.closed),
        'Completed loopback RTCPeerConnections must be closed after getUserMedia rejection',
      );
      assert.ok(
        env.audioContexts.every((ctx) => ctx.closed),
        'AudioContext must be closed after non-bootstrap getUserMedia rejection',
      );
    }

    // 4. Silent start skips audio sink setup and microphone prompt; explicit WebRTC primary skips eager WebSocket sink setup.
    {
      const silentEnv = setupHarness({ completeLoopback: true });
      await silentEnv.hook.start(undefined, { silent: true });
      assert.equal(silentEnv.sockets.length, 1);
      assert.equal(silentEnv.getUserMediaCalls(), 0, 'Silent start must not call getUserMedia');
      assert.equal(
        silentEnv.audioContexts.length,
        0,
        'Silent start must not create AudioContext or speaker sink',
      );
      silentEnv.hook.stop();

      const webrtcEnv = setupHarness({ search: '?liveTransport=webrtc', completeLoopback: true });
      const webrtcStart = webrtcEnv.hook.start();
      assert.equal(webrtcEnv.sockets.length, 1);
      assert.match(webrtcEnv.sockets[0]!.url, /transport=webrtc/);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(
        webrtcEnv.audioContexts.reduce((n, c) => n + c.addModuleCalls, 0),
        0,
        'Explicit WebRTC primary start must not eagerly initialize WebSocket speaker sink',
      );
      webrtcEnv.hook.stop();
      webrtcEnv.rejectMic(new Error('cancelled'));
      await webrtcStart;
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prevAudioWorkletNode;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('useLiveDuplexVoice batches live.output spatial deliverable upserts per rAF, preserves delta order, and flushes synchronously on terminal updates', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const {
    coalesceLiveOutputUpdates,
    LiveOutputFrameBatcher,
  } = await import('../src/managed-agent/live-voice-helpers');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');
  const {
    getSpatialDeliverables,
    resetSpatialDeliverableForTest,
    subscribeSpatialDeliverable,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  resetSpatialDeliverableForTest();

  // 1. Direct coalescing test: 20 delta chunks for the same hi0-ui outputId preserve exact concatenation order
  //    and carry phase, milestone, charsReceived, attempt, sources, and sessionId
  const twentyDeltas = Array.from({ length: 20 }, (_, i) => ({
    outputId: 'out_coalesce_1',
    kind: 'hi0-ui' as const,
    title: i === 0 ? 'Streaming Chart' : undefined,
    fullText: '',
    deltaText: `[${i}]`,
    outputStatus: i === 0 ? 'synthesizing' : 'streaming',
    phase: i < 10 ? ('generating' as const) : ('validating' as const),
    milestone: i < 10 ? ('markup' as const) : ('logic' as const),
    charsReceived: (i + 1) * 64,
    attempt: i < 15 ? 1 : 2,
    sources:
      i === 5
        ? [{ label: 'Docs', url: 'https://example.com/docs', domain: 'example.com' }]
        : undefined,
    final: false,
    sessionId: 'msess_coalesce',
    updatedAt: 1000 + i,
  }));
  const coalesced = coalesceLiveOutputUpdates(twentyDeltas);
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0]!.deltaText, twentyDeltas.map((d) => d.deltaText).join(''));
  assert.equal(coalesced[0]!.title, 'Streaming Chart');
  assert.equal(coalesced[0]!.phase, 'validating');
  assert.equal(coalesced[0]!.milestone, 'logic');
  assert.equal(coalesced[0]!.charsReceived, 20 * 64);
  assert.equal(coalesced[0]!.attempt, 2);
  assert.equal(coalesced[0]!.sources?.length, 1);
  assert.equal(coalesced[0]!.sessionId, 'msess_coalesce');

  // 2. End-to-end hook WebSocket test: 20 non-final live.output frames in one rAF trigger 1 store emission
  //    (down from 20 synchronous emissions before batching), and terminal updates flush synchronously
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;

  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  let nextRafId = 1;
  const sockets: Array<{
    url: string;
    readyState: number;
    sent: string[];
    onopen: (() => void) | null;
    onmessage: ((ev: MessageEvent) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: CloseEvent) => void) | null;
    simulateOpen: () => void;
    simulateJsonMessage: (payload: Record<string, unknown>) => void;
    simulateClose: (code?: number, reason?: string) => void;
  }> = [];

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    url: string;
    binaryType = 'blob';
    readyState = FakeWebSocket.CONNECTING;
    bufferedAmount = 0;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string | ArrayBuffer) {
      if (typeof data === 'string') {
        this.sent.push(data);
      }
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
    simulateOpen() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }
    simulateJsonMessage(payload: Record<string, unknown>) {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }
    simulateClose(code = 1006, reason = 'Socket dropped') {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    }
  }

  let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
  let storeEmissions = 0;
  const unsubStore = subscribeSpatialDeliverable(() => {
    storeEmissions += 1;
  });

  try {
    const storage = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };
    const fakeCancelRaf = (id: number) => {
      const idx = rafQueue.findIndex((entry) => entry.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    };
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { document?: unknown }).document = {
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '?liveTransport=websocket' },
      localStorage: fakeLocalStorage,
      requestAnimationFrame: (cb: () => void) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      },
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise(() => undefined),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    function Harness() {
      capturedHook = useLiveDuplexVoice({ sessionId: 'msess_batch_test', configured: true });
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook);
    const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;

    void hook.start();
    assert.equal(sockets.length, 1);
    const sock = sockets[0]!;
    sock.simulateOpen();

    // Send 20 non-final hi0-ui synthesis chunks within one animation frame
    for (let i = 0; i < 20; i += 1) {
      sock.simulateJsonMessage({
        type: 'live.output',
        outputId: 'out_hi0ui_burst',
        kind: 'hi0-ui',
        title: 'Interactive Dashboard',
        delta: i === 0 ? '```hi0-ui\n{"title":"Interactive Dashboard","blocks":[' : `{"type":"text","text":"c${i}"},`,
        status: i === 0 ? 'synthesizing' : 'streaming',
        phase: i < 10 ? 'generating' : 'validating',
        milestone: i < 10 ? 'markup' : 'logic',
        charsReceived: (i + 1) * 250,
        attempt: 1,
        final: false,
      });
    }

    assert.equal(
      storeEmissions,
      0,
      'Non-final live.output burst must NOT synchronously emit to spatial-deliverable-store before rAF',
    );
    assert.equal(rafQueue.length, 1, '20 non-final chunks must schedule exactly one rAF');

    const frame = rafQueue.shift();
    assert.ok(frame);
    frame.cb();

    assert.equal(
      storeEmissions,
      1,
      'Flushing 20 coalesced non-final chunks must trigger exactly 1 spatial-deliverable-store emission',
    );
    const afterBurst = getSpatialDeliverables().find((d) => d.outputId === 'out_hi0ui_burst');
    assert.ok(afterBurst);
    assert.equal(afterBurst.kind, 'hi0-ui');
    assert.equal(afterBurst.title, 'Interactive Dashboard');
    assert.ok(afterBurst.rawText.startsWith('```hi0-ui\n'));
    assert.ok(afterBurst.rawText.includes('"c19"'));
    assert.equal(afterBurst.sessionId, 'msess_batch_test');
    assert.equal(afterBurst.final, false);

    // Queue 3 more non-final chunks, then send final: true -> must flush synchronously without rAF
    for (let i = 0; i < 3; i += 1) {
      sock.simulateJsonMessage({
        type: 'live.output',
        outputId: 'out_hi0ui_burst',
        kind: 'hi0-ui',
        delta: `{"type":"text","text":"tail${i}"},`,
        status: 'streaming',
        charsReceived: 5_500 + i * 100,
        final: false,
      });
    }
    assert.equal(storeEmissions, 1);
    assert.equal(rafQueue.length, 1);

    sock.simulateJsonMessage({
      type: 'live.output',
      outputId: 'out_hi0ui_burst',
      kind: 'hi0-ui',
      title: 'Interactive Dashboard',
      text: '```hi0-ui\n{"title":"Ready","blocks":[]}\n```',
      status: 'completed',
      final: true,
    });

    assert.equal(
      storeEmissions,
      2,
      'Terminal final: true message must flush pending chunks synchronously to spatial-deliverable-store',
    );
    assert.equal(rafQueue.length, 0, 'Immediate terminal flush must cancel queued rAF');
    const afterFinal = getSpatialDeliverables().find((d) => d.outputId === 'out_hi0ui_burst');
    assert.ok(afterFinal);
    assert.equal(afterFinal.final, true);
    assert.equal(afterFinal.kind, 'hi0-ui');

    // Terminal outputStatus ('completed', 'cancelled', 'error') with final: false also flushes synchronously
    for (const terminalStatus of ['completed', 'cancelled', 'error'] as const) {
      const before: number = storeEmissions;
      sock.simulateJsonMessage({
        type: 'live.output',
        outputId: `out_term_${terminalStatus}`,
        kind: 'hi0-ui',
        title: `Card ${terminalStatus}`,
        status: 'synthesizing',
        final: false,
      });
      assert.equal(storeEmissions, before);
      sock.simulateJsonMessage({
        type: 'live.output',
        outputId: `out_term_${terminalStatus}`,
        kind: 'hi0-ui',
        title: `Card ${terminalStatus}`,
        text: `\`\`\`hi0-ui\n{"title":"${terminalStatus}","blocks":[]}\n\`\`\``,
        status: terminalStatus,
        final: false,
      });
      assert.equal(
        storeEmissions,
        before + 1,
        `Terminal outputStatus "${terminalStatus}" must flush synchronously without waiting for rAF`,
      );
      assert.equal(rafQueue.length, 0);
    }

    // Plan B guard: kind: 'html' live.output must NOT spawn a legacy spatial deliverable card
    const beforeHtml = storeEmissions;
    sock.simulateJsonMessage({
      type: 'live.output',
      outputId: 'out_html_plan_b_ignored',
      kind: 'html',
      title: 'HTML Artifact Only',
      html: '<html><body>Workbench</body></html>',
      status: 'completed',
      final: true,
    });
    assert.equal(storeEmissions, beforeHtml, 'Plan B: kind=html must not upsert into spatial-deliverable-store');
    assert.equal(
      getSpatialDeliverables().find((d) => d.outputId === 'out_html_plan_b_ignored'),
      undefined,
    );

    // Verify LiveOutputFrameBatcher.cancel() drops pending chunks cleanly
    const cancelRafs: Array<{ id: number; cb: () => void }> = [];
    let cancelBatchFlushes = 0;
    const cancelBatcher = new LiveOutputFrameBatcher({
      onFlush: (updates) => {
        cancelBatchFlushes += 1;
        for (const u of coalesceLiveOutputUpdates(updates)) {
          upsertSpatialDeliverableFromLiveOutput({
            outputId: u.outputId,
            kind: u.kind,
            title: u.title,
            delta: u.deltaText,
            status: u.outputStatus,
            final: u.final,
            updatedAt: u.updatedAt,
          });
        }
      },
      scheduleFrame: (cb) => {
        const id = cancelRafs.length + 1;
        cancelRafs.push({ id, cb });
        return id;
      },
      cancelFrame: (id) => {
        const idx = cancelRafs.findIndex((r) => r.id === id);
        if (idx >= 0) cancelRafs.splice(idx, 1);
      },
    });
    cancelBatcher.enqueue({
      outputId: 'out_cancelled_before_flush',
      kind: 'html',
      title: 'Never Flushed',
      fullText: '',
      deltaText: '',
      outputStatus: 'synthesizing',
      final: false,
      updatedAt: 9_000,
    });
    assert.equal(cancelRafs.length, 1);
    cancelBatcher.cancel();
    assert.equal(cancelRafs.length, 0);
    assert.equal(cancelBatchFlushes, 0);
  } finally {
    unsubStore();
    (capturedHook as ReturnType<typeof useLiveDuplexVoice> | null)?.stop();
    resetSpatialDeliverableForTest();
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('ActiveDeliverableContextSync deduplicates unchanged app.context frames during streaming and resets on WebSocket reconnect', async () => {
  const {
    ActiveDeliverableContextSync,
    buildActiveDeliverableContextPayload,
  } = await import('../src/managed-agent/live-voice-helpers');
  const {
    dismissSpatialDeliverable,
    getSpatialDeliverables,
    resetSpatialDeliverableForTest,
    subscribeSpatialDeliverable,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store');

  resetSpatialDeliverableForTest();

  const sentFrames: Array<Record<string, unknown>> = [];
  let socketOpen = true;
  const sync = new ActiveDeliverableContextSync();
  const sendContext = () => {
    sync.sendIfChanged(getSpatialDeliverables(), (serialized) => {
      if (!socketOpen) return false;
      sentFrames.push(JSON.parse(serialized) as Record<string, unknown>);
      return true;
    });
  };

  let storeEmissions = 0;
  const unsub = subscribeSpatialDeliverable(() => {
    storeEmissions += 1;
    sendContext();
  });

  try {
    // 1. Initial socket open with no ready cards sends 1 inactive app.context frame
    sendContext();
    assert.equal(sentFrames.length, 1);
    assert.deepEqual(sentFrames[0], { type: 'app.context', active: false, cards: [] });

    // Non-ready synthesizing card does NOT change ready card metadata -> 0 extra app.context frames
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'card_1',
      kind: 'html',
      title: 'Sales Dashboard',
      status: 'synthesizing',
      charsReceived: 0,
      final: false,
    });
    assert.equal(storeEmissions, 1);
    assert.equal(sentFrames.length, 1, 'Synthesizing card without html/previewUrl/document must not send duplicate inactive app.context');

    // 2. Completing / making card_1 ready sends exactly 1 updated app.context frame
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'card_1',
      kind: 'html',
      title: 'Sales Dashboard',
      html: '<html><body>v1</body></html>',
      status: 'completed',
      final: true,
    });
    assert.equal(sentFrames.length, 2);
    assert.deepEqual(sentFrames[1], {
      type: 'app.context',
      active: true,
      outputId: 'card_1',
      kind: 'html',
      title: 'Sales Dashboard',
      cards: [{ outputId: 'card_1', kind: 'html', title: 'Sales Dashboard' }],
    });

    // 3. Streaming synthesisChars updates on an already-ready card trigger store emissions
    //    but send ZERO app.context frames when outputId, kind, title, and cards are unchanged
    const emissionsBeforeStream = storeEmissions;
    for (let i = 1; i <= 15; i += 1) {
      upsertSpatialDeliverableFromLiveOutput({
        outputId: 'card_1',
        kind: 'html',
        title: 'Sales Dashboard',
        status: 'streaming',
        phase: 'generating',
        charsReceived: i * 100,
        final: false,
      });
    }
    assert.ok(
      storeEmissions > emissionsBeforeStream,
      'Store must have emitted for synthesisChars updates',
    );
    assert.equal(
      sentFrames.length,
      2,
      'Streaming synthesisChars on an already-ready card with unchanged metadata must send 0 app.context frames',
    );

    // 4. Renaming a ready card sends exactly 1 updated app.context frame
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'card_1',
      kind: 'html',
      title: 'Q4 Sales Dashboard',
      status: 'completed',
      final: true,
    });
    assert.equal(sentFrames.length, 3);
    assert.equal(sentFrames[2]!.title, 'Q4 Sales Dashboard');

    // 5. Adding a second ready card sends exactly 1 updated app.context frame with ordered cards
    upsertSpatialDeliverableFromLiveOutput({
      outputId: 'card_2',
      kind: 'html',
      title: 'Budget Planner',
      html: '<html><body>budget</body></html>',
      status: 'completed',
      final: true,
    });
    assert.equal(sentFrames.length, 4);
    assert.deepEqual(sentFrames[3], {
      type: 'app.context',
      active: true,
      outputId: 'card_2',
      kind: 'html',
      title: 'Budget Planner',
      cards: [
        { outputId: 'card_1', kind: 'html', title: 'Q4 Sales Dashboard' },
        { outputId: 'card_2', kind: 'html', title: 'Budget Planner' },
      ],
    });

    // 6. Dismissing a ready card sends exactly 1 updated app.context frame
    dismissSpatialDeliverable('card_2');
    assert.equal(sentFrames.length, 5);
    assert.deepEqual(sentFrames[4], {
      type: 'app.context',
      active: true,
      outputId: 'card_1',
      kind: 'html',
      title: 'Q4 Sales Dashboard',
      cards: [{ outputId: 'card_1', kind: 'html', title: 'Q4 Sales Dashboard' }],
    });

    // 7. Reconnecting WebSocket resets fingerprint and sends 1 initial app.context frame
    //    even though open cards did not change since the prior socket
    sync.reset();
    sendContext();
    assert.equal(sentFrames.length, 6);
    assert.deepEqual(sentFrames[5], sentFrames[4]);

    // Subsequent duplicate call after reconnect is still suppressed
    sendContext();
    assert.equal(sentFrames.length, 6);

    // 8. Failed send (socket closed) does NOT record fingerprint so next open send succeeds
    sync.reset();
    socketOpen = false;
    sendContext();
    assert.equal(sentFrames.length, 6);
    socketOpen = true;
    sendContext();
    assert.equal(sentFrames.length, 7);

    // Verify fingerprint helper changes when card order or metadata changes
    const snapA = buildActiveDeliverableContextPayload(getSpatialDeliverables());
    assert.equal(snapA.payload.active, true);
    assert.ok(snapA.fingerprint.includes('card_1'));
  } finally {
    unsub();
    resetSpatialDeliverableForTest();
  }
});

test('LiveTranscriptFrameBatcher coalesces burst transcript deltas per animation frame, flushes immediately on final/barge-in/no-rAF, and cancels cleanly', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const {
    accumulateAssistantTranscriptOutput,
    LiveTranscriptFrameBatcher,
  } = await import('../src/managed-agent/live-voice-helpers');

  const rafQueue: Array<{ id: number; cb: () => void }> = [];
  const cancelledIds: number[] = [];
  let nextRafId = 1;

  let assistantCaptionCommits = 0;
  let userCaptionCommits = 0;
  let turnTranscriptCommits = 0;
  let finalizeOnlyCalls = 0;
  const stateBox: {
    assistantCaption: { text: string; isFinal: boolean } | null;
    userCaption: { text: string; isFinal: boolean } | null;
    turnTranscript: { userText: string; assistantText: string; updatedAt: number } | null;
  } = {
    assistantCaption: null,
    userCaption: null,
    turnTranscript: null,
  };

  const batcher = new LiveTranscriptFrameBatcher({
    onFlush: (batch) => {
      if (batch.turnTranscript) {
        turnTranscriptCommits += 1;
        const tt = batch.turnTranscript;
        stateBox.turnTranscript = {
          userText:
            tt.userText !== undefined ? tt.userText : (stateBox.turnTranscript?.userText ?? ''),
          assistantText:
            tt.assistantText !== undefined
              ? tt.assistantText
              : tt.clearAssistantText
                ? ''
                : (stateBox.turnTranscript?.assistantText ?? ''),
          updatedAt: tt.updatedAt,
        };
      }
      if (batch.userCaption) {
        userCaptionCommits += 1;
        stateBox.userCaption = batch.userCaption;
      }
      if (batch.assistantCaption) {
        assistantCaptionCommits += 1;
        stateBox.assistantCaption = batch.assistantCaption;
      } else if (batch.finalizeAssistant) {
        finalizeOnlyCalls += 1;
      }
    },
    scheduleFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelFrame: (id) => {
      cancelledIds.push(id);
      const idx = rafQueue.findIndex((entry) => entry.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  });

  // 1. Burst of 50 non-final transcript.output deltas within one frame -> 1 rAF -> 1 setAssistantCaption & 1 setTurnTranscript commit
  let accState = { queryId: '', rawText: '', turnFinal: false };
  for (let i = 0; i < 50; i += 1) {
    const res = accumulateAssistantTranscriptOutput(accState, {
      queryId: 'q_burst',
      delta: `word${i} `,
      final: false,
    });
    accState = res.nextState;
    batcher.enqueueOutput({
      assistantText: res.turnAssistantText || undefined,
      captionText: res.captionText || undefined,
      isFinal: res.isFinal,
      updatedAt: 1000 + i,
    });
  }

  assert.equal(assistantCaptionCommits, 0, 'non-final deltas must buffer until animation frame');
  assert.equal(turnTranscriptCommits, 0, 'turnTranscript must buffer until animation frame');
  assert.equal(rafQueue.length, 1, '50 deltas in one frame must schedule at most one rAF');

  rafQueue.shift()!.cb();
  assert.equal(assistantCaptionCommits, 1, 'burst must coalesce into one assistantCaption commit');
  assert.equal(turnTranscriptCommits, 1, 'burst must coalesce into one turnTranscript commit');
  assert.equal(stateBox.assistantCaption?.isFinal, false);
  assert.ok(stateBox.assistantCaption?.text.includes('word0'));
  assert.ok(stateBox.assistantCaption?.text.includes('word49'));
  assert.ok(stateBox.turnTranscript?.assistantText.includes('word49'));

  // 2. Pending non-final delta followed by final: true flushes immediately without waiting for rAF
  batcher.enqueueOutput({
    assistantText: 'part one',
    captionText: 'part one',
    isFinal: false,
    updatedAt: 2000,
  });
  assert.equal(rafQueue.length, 1);
  const queuedId = rafQueue[0]!.id;

  batcher.enqueueOutput({
    assistantText: 'part one complete.',
    captionText: 'part one complete.',
    isFinal: true,
    updatedAt: 2001,
  });
  assert.equal(assistantCaptionCommits, 2, 'final: true must flush immediately');
  assert.equal(turnTranscriptCommits, 2);
  assert.equal(rafQueue.length, 0, 'immediate final flush must cancel queued rAF');
  assert.ok(cancelledIds.includes(queuedId));
  assert.equal(stateBox.assistantCaption?.isFinal, true);
  assert.equal(stateBox.assistantCaption?.text, 'part one complete.');

  // 3. Final frame with empty captionText upgrades pending non-final assistantCaption in one commit
  batcher.enqueueOutput({
    assistantText: 'buffered tail',
    captionText: 'buffered tail',
    isFinal: false,
    updatedAt: 2500,
  });
  batcher.enqueueOutput({
    isFinal: true,
    updatedAt: 2501,
  });
  assert.equal(assistantCaptionCommits, 3);
  assert.equal(finalizeOnlyCalls, 0);
  assert.equal(stateBox.assistantCaption?.text, 'buffered tail');
  assert.equal(stateBox.assistantCaption?.isFinal, true);

  // 4. transcript.input burst coalesces and preserves sticky clearAssistantText across deltas
  batcher.enqueueInput({
    userText: 'Hel',
    clearAssistantText: true,
    captionText: 'Hel',
    isFinal: false,
    updatedAt: 3000,
  });
  batcher.enqueueInput({
    userText: 'Hello world',
    clearAssistantText: false,
    captionText: 'Hello world',
    isFinal: false,
    updatedAt: 3001,
  });
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()!.cb();
  assert.equal(userCaptionCommits, 1);
  assert.equal(stateBox.userCaption?.text, 'Hello world');
  assert.equal(stateBox.turnTranscript?.userText, 'Hello world');
  assert.equal(
    stateBox.turnTranscript?.assistantText,
    '',
    'sticky clearAssistantText must survive subsequent input deltas in the same frame',
  );

  // 5. Explicit flush() (barge-in path) flushes immediately and cancels queued rAF
  batcher.enqueueOutput({
    assistantText: 'interrupted sentence',
    captionText: 'interrupted sentence',
    isFinal: false,
    updatedAt: 4000,
  });
  assert.equal(rafQueue.length, 1);
  const bargeInRafId = rafQueue[0]!.id;
  batcher.flush();
  assert.equal(rafQueue.length, 0);
  assert.ok(cancelledIds.includes(bargeInRafId));
  assert.equal(stateBox.assistantCaption?.text, 'interrupted sentence');

  // 6. cancel() drops pending deltas without flushing
  const commitsBeforeCancel = assistantCaptionCommits;
  batcher.enqueueOutput({
    assistantText: 'dropped on stop',
    captionText: 'dropped on stop',
    isFinal: false,
    updatedAt: 5000,
  });
  assert.equal(rafQueue.length, 1);
  batcher.cancel();
  assert.equal(rafQueue.length, 0);
  assert.equal(assistantCaptionCommits, commitsBeforeCancel);

  // 7. Unavailable requestAnimationFrame flushes synchronously immediately
  let syncFlushes = 0;
  const noRafBatcher = new LiveTranscriptFrameBatcher({
    onFlush: () => {
      syncFlushes += 1;
    },
    scheduleFrame: null,
  });
  noRafBatcher.enqueueOutput({
    assistantText: 'sync fallback',
    captionText: 'sync fallback',
    isFinal: false,
    updatedAt: 6000,
  });
  assert.equal(syncFlushes, 1, 'missing requestAnimationFrame must flush immediately');

  // 8. Structural verification that useLiveDuplexVoice wires transcriptBatcherRef on deltas, barge-in, and teardown
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(
    resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  assert.ok(voiceSrc.includes('transcriptBatcherRef.current?.enqueueInput('));
  assert.ok(voiceSrc.includes('transcriptBatcherRef.current?.enqueueOutput('));
  assert.ok(voiceSrc.includes('transcriptBatcherRef.current?.flush()'));
  assert.ok(voiceSrc.includes('transcriptBatcherRef.current?.cancel()'));
});

test('LiveVoiceRuntimeBridge isolates caption strings from SpiritOrbDock state and exposes boolean hasAssistantCaption', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { accumulateAssistantTranscriptOutput } = await import(
    '../src/managed-agent/live-voice-helpers'
  );

  const here = dirname(fileURLToPath(import.meta.url));
  const bridgeSrc = readFileSync(
    resolve(here, '../src/managed-agent/LiveVoiceRuntimeBridge.tsx'),
    'utf8',
  );
  const dockSrc = readFileSync(
    resolve(here, '../src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );

  // 1. Regression gate: LiveVoiceRuntimeState must NOT contain caption strings and MUST expose hasAssistantCaption
  const stateInterfaceMatch = bridgeSrc.match(
    /export interface LiveVoiceRuntimeState\s*\{([\s\S]*?)\}/,
  );
  assert.ok(stateInterfaceMatch, 'LiveVoiceRuntimeState interface must exist');
  const stateBody = stateInterfaceMatch[1]!;
  assert.match(stateBody, /\bhasAssistantCaption:\s*boolean\b/);
  assert.doesNotMatch(
    stateBody,
    /\bcaption\s*:/,
    'caption must not return to LiveVoiceRuntimeState',
  );
  assert.doesNotMatch(
    stateBody,
    /\buserCaption\s*:/,
    'userCaption must not return to LiveVoiceRuntimeState',
  );
  assert.doesNotMatch(
    stateBody,
    /\bassistantCaption\s*:/,
    'assistantCaption must not return to LiveVoiceRuntimeState',
  );

  // 2. LiveVoiceRuntimeBridge onStateChange effect must depend on hasAssistantCaption, not caption strings
  assert.ok(bridgeSrc.includes('const hasAssistantCaption = Boolean(liveVoice.assistantCaption?.text);'));
  assert.doesNotMatch(bridgeSrc, /onStateChangeRef\.current\(\{[\s\S]*?caption:\s*liveVoice\.caption/);
  assert.doesNotMatch(
    bridgeSrc,
    /onStateChangeRef\.current\(\{[\s\S]*?assistantCaption:\s*liveVoice\.assistantCaption/,
  );

  // 3. LiveVoiceRuntimeBridge passes live captions directly to LiveSubtitleOverlay while honoring overrides
  assert.ok(bridgeSrc.includes('subtitleProps.userCaption !== undefined ? subtitleProps.userCaption : liveVoice.userCaption'));
  assert.ok(bridgeSrc.includes('subtitleProps.assistantCaption !== undefined'));
  assert.ok(bridgeSrc.includes(': liveVoice.assistantCaption'));
  assert.ok(bridgeSrc.includes('subtitleProps.fallbackCaption !== undefined'));
  assert.ok(bridgeSrc.includes(': liveVoice.caption'));

  // 4. SpiritOrbDock uses liveVoice.hasAssistantCaption for bootstrap speech detection and never reads caption strings
  assert.ok(dockSrc.includes('liveVoice.hasAssistantCaption'));
  assert.equal(dockSrc.includes('liveVoice.caption'), false);
  assert.equal(dockSrc.includes('liveVoice.userCaption'), false);
  assert.equal(dockSrc.includes('liveVoice.assistantCaption'), false);

  // 5. Simulate 50 transcript.output deltas: hasAssistantCaption flips false -> true at most once
  let accState = { queryId: '', rawText: '', turnFinal: false };
  let prevHasAssistantCaption = false;
  let stateChangeCount = 0;
  for (let i = 0; i < 50; i += 1) {
    const res = accumulateAssistantTranscriptOutput(accState, {
      queryId: 'q_50_deltas',
      delta: `token-${i} `,
      final: i === 49,
    });
    accState = res.nextState;
    const nextHasAssistantCaption = Boolean(res.captionText);
    if (nextHasAssistantCaption !== prevHasAssistantCaption) {
      prevHasAssistantCaption = nextHasAssistantCaption;
      stateChangeCount += 1;
    }
  }
  assert.equal(
    stateChangeCount,
    1,
    '50 transcript.output deltas must trigger at most one hasAssistantCaption state change (false -> true)',
  );
});

test('useLiveDuplexVoice Hub frame protocol sequences: retry on abnormal live.closed and non-fatal live.error, immediate teardown on clean live.closed and fatal live.error', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;

  interface FakeWsInstance {
    url: string;
    binaryType: string;
    readyState: number;
    bufferedAmount: number;
    onopen: (() => void) | null;
    onmessage: ((ev: MessageEvent) => void) | null;
    onerror: (() => void) | null;
    onclose: ((ev: CloseEvent) => void) | null;
    sent: unknown[];
    closedWith: Array<{ code?: number; reason?: string }>;
    send: (data: unknown) => void;
    close: (code?: number, reason?: string) => void;
    simulateOpen: () => void;
    simulateJsonMessage: (msg: Record<string, unknown>) => void;
    simulateClose: (code: number, reason: string) => void;
  }

  const waitFor = async (predicate: () => boolean, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  const activeHooks: Array<ReturnType<typeof useLiveDuplexVoice>> = [];

  const setupHarness = (opts?: { configured?: boolean }) => {
    const sockets: FakeWsInstance[] = [];
    let openSettingsCalls = 0;

    const createMockStream = () => {
      let stopped = false;
      const track = {
        kind: 'audio',
        enabled: true,
        readyState: 'live',
        onended: null as (() => void) | null,
        stop: () => {
          stopped = true;
          track.readyState = 'ended';
        },
      };
      const stream = {
        getTracks: () => [track],
        getAudioTracks: () => [track],
      } as unknown as MediaStream;
      return {
        stream,
        isStopped: () => stopped,
      };
    };

    const mic = createMockStream();

    class FakeWebSocket implements FakeWsInstance {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      url: string;
      binaryType = 'blob';
      readyState = FakeWebSocket.CONNECTING;
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      sent: unknown[] = [];
      closedWith: Array<{ code?: number; reason?: string }> = [];

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }

      send(data: unknown) {
        this.sent.push(data);
      }

      close(code?: number, reason?: string) {
        this.closedWith.push({ code, reason });
        this.readyState = FakeWebSocket.CLOSED;
      }

      simulateOpen() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }

      simulateJsonMessage(msg: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
      }

      simulateClose(code: number, reason: string) {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
    }

    class FakeAudioContext {
      sampleRate = 48_000;
      currentTime = 1.0;
      destination = {};
      state: AudioContextState = 'running';
      onstatechange: (() => void) | null = null;

      resume() {
        return Promise.resolve();
      }
      close() {
        this.state = 'closed';
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return { connect: () => undefined, disconnect: () => undefined };
      }
      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.7,
          getFloatTimeDomainData: (arr: Float32Array) => arr.fill(0),
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }
      createScriptProcessor() {
        return {
          onaudioprocess: null,
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }
      createMediaStreamDestination() {
        return {
          stream: { getTracks: () => [], getAudioTracks: () => [] },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }
      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data,
          copyToChannel: (src: Float32Array) => data.set(src.subarray(0, length)),
        };
      }
      createBufferSource() {
        return {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
      createOscillator() {
        return {
          type: 'sine',
          frequency: {
            setValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
    }

    const storage = new Map<string, string>();
    const fakeLocalStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    };

    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = undefined;
    (globalThis as { document?: unknown }).document = {
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '?liveTransport=websocket' },
      localStorage: fakeLocalStorage,
      AudioContext: FakeAudioContext,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => Promise.resolve(mic.stream),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
    const configured = opts?.configured ?? true;
    function Harness() {
      capturedHook = useLiveDuplexVoice({
        sessionId: 'msess_hub_frame_seq',
        configured,
        onOpenAgentSettings: () => {
          openSettingsCalls += 1;
        },
      });
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'useLiveDuplexVoice harness must capture hook result');
    activeHooks.push(capturedHook);

    return {
      hook: capturedHook as ReturnType<typeof useLiveDuplexVoice>,
      sockets,
      mic,
      getOpenSettingsCalls: () => openSettingsCalls,
    };
  };

  try {
    // 1. live.closed (closeKind: 'abnormal') followed by WebSocket close 1011 -> schedules retry & recovers
    {
      const env = setupHarness();
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();
      env.sockets[0]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      await startPromise;

      env.sockets[0]!.simulateJsonMessage({
        type: 'live.closed',
        closeKind: 'abnormal',
        reason: 'Upstream audio transport dropped',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        0,
        'Abnormal live.closed must not immediately close the socket from the client side',
      );
      assert.ok(
        env.sockets[0]!.onclose,
        'Abnormal live.closed must keep nextWs.onclose attached for the following 1011 close',
      );
      assert.equal(env.mic.isStopped(), false, 'Mic must stay active across abnormal live.closed');

      env.sockets[0]!.simulateClose(1011, 'Upstream audio transport dropped');

      await waitFor(() => env.sockets.length === 2, 2_500);
      env.sockets[1]!.simulateOpen();
      env.sockets[1]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      assert.equal(env.mic.isStopped(), false, 'Mic must remain live after automatic reconnect');

      env.hook.stop();
      assert.equal(env.mic.isStopped(), true);
    }

    // 2. live.error (code: 'upstream_error') followed by WebSocket close 1011 -> retries up to budget & tears down on exhaustion
    {
      const env = setupHarness();
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();
      env.sockets[0]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      await startPromise;

      // First failure schedules retry #1
      env.sockets[0]!.simulateJsonMessage({
        type: 'live.error',
        code: 'upstream_error',
        error: 'Gemini upstream dropped',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        0,
        'Non-fatal upstream_error must not immediately tear down the socket',
      );
      assert.ok(
        env.sockets[0]!.onclose,
        'Non-fatal upstream_error must preserve nextWs.onclose for the following 1011 close',
      );
      env.sockets[0]!.simulateClose(1011, 'Upstream live transport closed abnormally');

      await waitFor(() => env.sockets.length === 2, 2_500);
      assert.equal(env.mic.isStopped(), false, 'Mic must stay active while retrying upstream_error');

      // Exhaust remaining 2 retries (sockets #2, #3) and final attempt (#4)
      for (let idx = 1; idx < 4; idx += 1) {
        await waitFor(() => env.sockets.length > idx, 5_500);
        env.sockets[idx]!.simulateOpen();
        env.sockets[idx]!.simulateJsonMessage({
          type: 'live.error',
          code: 'upstream_error',
          error: `Gemini upstream dropped #${idx + 1}`,
        });
        env.sockets[idx]!.simulateClose(1011, 'Upstream live transport closed abnormally');
      }

      assert.equal(env.sockets.length, 4, 'Must attempt initial + 3 bounded retries before exhaustion');
      assert.equal(env.mic.isStopped(), true, 'Exhaustion must release microphone resources');
    }

    // 3. live.error (code: 'attach_failed') followed by WebSocket close 1011 -> schedules retry & recovers
    {
      const env = setupHarness();
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();
      env.sockets[0]!.simulateJsonMessage({
        type: 'live.error',
        code: 'attach_failed',
        error: 'Upstream handshake returned 503',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        0,
        'Non-fatal attach_failed must not immediately close the socket from the client side',
      );
      assert.ok(
        env.sockets[0]!.onclose,
        'Non-fatal attach_failed must preserve nextWs.onclose for the Hub 1011 close frame',
      );
      env.sockets[0]!.simulateClose(1011, 'Upstream handshake returned 503');

      await waitFor(() => env.sockets.length === 2, 2_500);
      env.sockets[1]!.simulateOpen();
      env.sockets[1]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      await startPromise;
      assert.equal(env.mic.isStopped(), false, 'Recovered session must keep microphone live');

      env.hook.stop();
      assert.equal(env.mic.isStopped(), true);
    }

    // 4. live.closed (closeKind: 'clean') followed by WebSocket close 1000 -> immediate teardown, 0 retries
    {
      const env = setupHarness();
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();
      env.sockets[0]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      await startPromise;

      env.sockets[0]!.simulateJsonMessage({
        type: 'live.closed',
        closeKind: 'clean',
        reason: 'Session closed',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        1,
        'Clean live.closed must tear down immediately via releaseAllResources()',
      );
      assert.equal(env.sockets[0]!.closedWith[0]?.code, 1000);
      assert.equal(env.sockets[0]!.onclose, null, 'Clean live.closed must detach nextWs.onclose');
      assert.equal(env.mic.isStopped(), true, 'Clean live.closed must stop microphone immediately');

      env.sockets[0]!.simulateClose(1000, 'Session closed');
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(env.sockets.length, 1, 'Clean live.closed must schedule 0 retries');
    }

    // 5. live.error (code: 'gemini_api_key_required') followed by close 4400 -> immediate fatal teardown, 0 retries
    {
      const env = setupHarness({ configured: false });
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();

      env.sockets[0]!.simulateJsonMessage({
        type: 'live.error',
        code: 'gemini_api_key_required',
        error: 'Gemini API key is required for Live Voice.',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        1,
        'Fatal gemini_api_key_required must tear down immediately via releaseAllResources()',
      );
      assert.equal(env.sockets[0]!.closedWith[0]?.code, 1000);
      assert.equal(env.sockets[0]!.onclose, null, 'Fatal live.error must detach nextWs.onclose');
      assert.equal(
        env.getOpenSettingsCalls(),
        1,
        'Fatal gemini_api_key_required with configured=false must invoke onOpenAgentSettings',
      );

      env.sockets[0]!.simulateClose(4400, 'Gemini API key required');
      await startPromise;
      assert.equal(env.mic.isStopped(), true, 'Fatal live.error must stop microphone tracks');
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(env.sockets.length, 1, 'Fatal live.error must schedule 0 retries');
    }

    // 5b. Legacy live.error (code: 'missing_api_key') followed by close 4400 -> normalized fatal teardown & settings redirect
    {
      const env = setupHarness({ configured: false });
      const startPromise = env.hook.start();
      assert.equal(env.sockets.length, 1);
      env.sockets[0]!.simulateOpen();

      env.sockets[0]!.simulateJsonMessage({
        type: 'live.error',
        code: 'missing_api_key',
        error: 'Configure your Google Gemini API key in Settings before starting Live Voice.',
      });
      assert.equal(
        env.sockets[0]!.closedWith.length,
        1,
        'Legacy missing_api_key must tear down immediately via releaseAllResources()',
      );
      assert.equal(env.sockets[0]!.onclose, null, 'Legacy missing_api_key must detach nextWs.onclose');
      assert.equal(
        env.getOpenSettingsCalls(),
        1,
        'Legacy missing_api_key with configured=false must invoke onOpenAgentSettings once',
      );

      env.sockets[0]!.simulateClose(4400, 'Google Gemini API key not configured');
      await startPromise;
      assert.equal(env.mic.isStopped(), true, 'Legacy missing_api_key must stop microphone tracks');
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(env.sockets.length, 1, 'Legacy missing_api_key must schedule 0 retries');
      assert.equal(
        env.getOpenSettingsCalls(),
        1,
        'Subsequent 4400 close must not double-invoke onOpenAgentSettings',
      );
    }

    // 5c. Direct WebSocket close 4400 without prior fatal live.error -> invokes onOpenAgentSettings only when configured=false
    {
      const envUnconfigured = setupHarness({ configured: false });
      const startPromise = envUnconfigured.hook.start();
      assert.equal(envUnconfigured.sockets.length, 1);
      envUnconfigured.sockets[0]!.simulateOpen();

      envUnconfigured.sockets[0]!.simulateClose(4400, 'Google Gemini API key not configured');
      await startPromise;
      assert.equal(
        envUnconfigured.getOpenSettingsCalls(),
        1,
        'Direct close 4400 with configured=false must invoke onOpenAgentSettings',
      );
      assert.equal(envUnconfigured.mic.isStopped(), true, 'Direct close 4400 must stop microphone tracks');
      await new Promise((r) => setTimeout(r, 900));
      assert.equal(envUnconfigured.sockets.length, 1, 'Direct close 4400 must schedule 0 retries');

      const envConfigured = setupHarness({ configured: true });
      const startConfiguredPromise = envConfigured.hook.start();
      assert.equal(envConfigured.sockets.length, 1);
      envConfigured.sockets[0]!.simulateOpen();

      envConfigured.sockets[0]!.simulateClose(4400, 'Google Gemini API key not configured');
      await startConfiguredPromise;
      assert.equal(
        envConfigured.getOpenSettingsCalls(),
        0,
        'Direct close 4400 with configured=true must not auto-open settings',
      );
    }

    // 6. Verify hook source passes stored lastLiveErrorRef code/reason into handleWebSocketDisconnect
    //    and clears it on live.ready and releaseAllResources().
    {
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const source = readFileSync(
        resolve(import.meta.dirname, '../src/managed-agent/useLiveDuplexVoice.ts'),
        'utf8',
      );
      assert.match(
        source,
        /lastLiveErrorRef\.current\s*=\s*\{\s*code,\s*message:\s*errText\s*\}/,
        'Non-fatal live.error must store code and message in lastLiveErrorRef',
      );
      assert.match(
        source,
        /errorCode:\s*lastLiveError\.code/,
        'nextWs.onclose must forward stored lastLiveError.code to supervisor.handleWebSocketDisconnect',
      );
      assert.match(
        source,
        /case 'live\.ready':[\s\S]{0,120}lastLiveErrorRef\.current\s*=\s*null;/,
        'live.ready must clear lastLiveErrorRef',
      );
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('AssistantCaptionSyncScheduler enforces monotonic release order, turn isolation, fallback coalescing, and user-turn resets', async () => {
  const { AssistantCaptionSyncScheduler } = await import(
    '../src/managed-agent/live-voice-helpers'
  );

  interface FakeTimer {
    id: number;
    dueAt: number;
    callback: () => void;
    cancelled: boolean;
    fired: boolean;
  }

  const createHarness = (initialNow = 10_000) => {
    let nowMs = initialNow;
    let nextTimerId = 1;
    const timers = new Map<number, FakeTimer>();
    const allTimers: FakeTimer[] = [];
    const released: Array<{
      assistantText?: string;
      captionText?: string;
      isFinal: boolean;
      updatedAt: number;
    }> = [];

    const scheduler = new AssistantCaptionSyncScheduler({
      now: () => nowMs,
      setTimer: (callback, delayMs) => {
        const id = nextTimerId++;
        const record: FakeTimer = {
          id,
          dueAt: nowMs + delayMs,
          callback,
          cancelled: false,
          fired: false,
        };
        timers.set(id, record);
        allTimers.push(record);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        const id = timer as unknown as number;
        const record = timers.get(id);
        if (record) {
          record.cancelled = true;
          timers.delete(id);
        }
      },
      onRelease: (entry) => {
        released.push(entry);
      },
    });

    const advanceBy = (deltaMs: number) => {
      const target = nowMs + deltaMs;
      while (true) {
        let nextDue: FakeTimer | null = null;
        for (const t of timers.values()) {
          if (t.dueAt <= target && (!nextDue || t.dueAt < nextDue.dueAt)) {
            nextDue = t;
          }
        }
        if (!nextDue) break;
        nowMs = nextDue.dueAt;
        timers.delete(nextDue.id);
        nextDue.fired = true;
        nextDue.callback();
      }
      nowMs = target;
    };

    return {
      scheduler,
      released,
      timers,
      allTimers,
      advanceBy,
      setNow: (ms: number) => {
        nowMs = ms;
      },
    };
  };

  // 1. Shrinking playout latency: later chunk fires earlier, cancels older pending timer, and
  //    even a manually invoked stale callback is dropped by seq <= lastReleasedSeq.
  {
    const h = createHarness(10_000);
    h.scheduler.notifyVoicedAudio(600);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Hello', captionText: 'Hello', isFinal: false, updatedAt: 10_000 },
      { estimatedPlayoutLatencyMs: 600 },
    );
    const firstTimer = h.allTimers[0]!;
    assert.ok(firstTimer, 'first chunk must schedule a timer');

    h.advanceBy(100);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Hello world', captionText: 'Hello world', isFinal: true, updatedAt: 10_100 },
      { estimatedPlayoutLatencyMs: 200 },
    );

    h.advanceBy(200);
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Hello world'],
      'later chunk with shorter latency must release without being overwritten',
    );
    assert.equal(firstTimer.cancelled, true, 'older pending timer must be cancelled on newer release');

    h.advanceBy(500);
    firstTimer.callback();
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Hello world'],
      'stale earlier callback must be dropped even if invoked directly',
    );
  }

  // 2. Immediate delayMs <= 20 release cancels older pending timers in the same turn.
  {
    const h = createHarness(20_000);
    h.scheduler.notifyVoicedAudio(500);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Draft', captionText: 'Draft', isFinal: false, updatedAt: 20_000 },
      { estimatedPlayoutLatencyMs: 500 },
    );
    assert.equal(h.timers.size, 1);

    h.advanceBy(50);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Draft complete', captionText: 'Draft complete', isFinal: true, updatedAt: 20_050 },
      { estimatedPlayoutLatencyMs: 15 },
    );
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Draft complete'],
      'delayMs <= 20 must release synchronously',
    );
    assert.equal(h.timers.size, 0, 'synchronous release must cancel older pending timers');

    h.advanceBy(1_000);
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Draft complete'],
    );
  }

  // 3. Mid-turn mute (immediate: true) cancels older pending timers and staged fallback timers.
  {
    const h = createHarness(30_000);
    h.scheduler.notifyVoicedAudio(500);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Before mute', captionText: 'Before mute', isFinal: false, updatedAt: 30_000 },
      { estimatedPlayoutLatencyMs: 500 },
    );
    assert.equal(h.timers.size, 1);

    h.scheduler.schedule(
      'q1',
      { assistantText: 'After mute', captionText: 'After mute', isFinal: true, updatedAt: 30_050 },
      { immediate: true },
    );
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['After mute'],
    );
    assert.equal(h.timers.size, 0, 'mid-turn mute release must clear pending timers');

    h.advanceBy(1_000);
    assert.deepEqual(h.released.map((e) => e.assistantText), ['After mute']);

    // Also verify mid-turn mute clears staged entries & 1,450ms fallbackTimer when !voicedSeen
    h.scheduler.clear();
    h.scheduler.schedule(
      'q2',
      { assistantText: 'Staged prefix', captionText: 'Staged prefix', isFinal: false, updatedAt: 31_000 },
      { estimatedPlayoutLatencyMs: 400 },
    );
    assert.equal(h.timers.size, 1, 'fallbackTimer must be armed while unvoiced');
    h.scheduler.schedule(
      'q2',
      { assistantText: 'Muted immediate', captionText: 'Muted immediate', isFinal: true, updatedAt: 31_050 },
      { immediate: true },
    );
    assert.equal(h.timers.size, 0, 'immediate release must cancel staged fallbackTimer');
    h.advanceBy(2_000);
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['After mute', 'Muted immediate'],
    );
  }

  // 4. Direct queryId transition cancels prior turn timers, isolates prior lastVoicedAtMs,
  //    and drops stale callbacks via generation check.
  {
    const h = createHarness(40_000);
    h.scheduler.notifyVoicedAudio(500);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Turn 1', captionText: 'Turn 1', isFinal: false, updatedAt: 40_000 },
      { estimatedPlayoutLatencyMs: 500 },
    );
    const q1Timer = h.allTimers[0]!;
    assert.equal(h.timers.size, 1);

    // Voiced PCM arrives for q1 right before q2 starts (within 350ms)
    h.advanceBy(50);
    h.scheduler.notifyVoicedAudio(400);

    // Direct transition to q2 50ms later
    h.advanceBy(50);
    h.scheduler.schedule(
      'q2',
      { assistantText: 'Turn 2 prefix', captionText: 'Turn 2 prefix', isFinal: false, updatedAt: 40_100 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    assert.equal(q1Timer.cancelled, true, 'queryId transition must cancel prior turn timers');
    assert.equal(
      h.released.length,
      0,
      'prior turn PCM must not unlock new non-empty queryId even within 350ms',
    );
    assert.equal(h.timers.size, 1, 'q2 must stage and arm the 1,450ms fallback timer');

    // Manually invoke stale q1 timer callback -> must be dropped by generation mismatch
    q1Timer.callback();
    assert.equal(h.released.length, 0, 'stale generation callback must be ignored');

    // Add a second staged chunk for q2 and let fallback fire -> only latest staged snapshot releases
    h.advanceBy(100);
    h.scheduler.schedule(
      'q2',
      { assistantText: 'Turn 2 full', captionText: 'Turn 2 full', isFinal: true, updatedAt: 40_200 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    h.advanceBy(1_350);
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Turn 2 full'],
      '1,450ms fallback must release only the latest staged snapshot',
    );
  }

  // 5. Empty-queryId 350ms grace window after clear() vs. reset of prior-turn lastVoicedAtMs.
  {
    const h = createHarness(50_000);
    h.scheduler.notifyVoicedAudio(100);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Old turn', captionText: 'Old turn', isFinal: true, updatedAt: 50_000 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    assert.deepEqual(h.released.map((e) => e.assistantText), ['Old turn']);

    // Clear resets lastVoicedAtMs to 0 so prior PCM cannot unlock next turn
    h.scheduler.clear();
    h.advanceBy(50);
    h.scheduler.schedule(
      'q2',
      { assistantText: 'Should stage', captionText: 'Should stage', isFinal: false, updatedAt: 50_050 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    assert.equal(
      h.released.length,
      1,
      'clear() must reset lastVoicedAtMs so prior turn PCM cannot unlock q2',
    );

    // After clear(), fresh voiced PCM arriving while queryId is empty preserves the 350ms grace window
    h.scheduler.clear();
    h.advanceBy(50);
    h.scheduler.notifyVoicedAudio(100);
    h.advanceBy(200); // within 350ms
    h.scheduler.schedule(
      'q3',
      { assistantText: 'Grace unlocked', captionText: 'Grace unlocked', isFinal: true, updatedAt: 50_300 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    assert.deepEqual(
      h.released.map((e) => e.assistantText),
      ['Old turn', 'Grace unlocked'],
      'voiced PCM arriving after clear() while queryId is empty must unlock within 350ms',
    );

    // Beyond 350ms grace window, new turn must stage
    h.scheduler.clear();
    h.scheduler.notifyVoicedAudio(100);
    h.advanceBy(400);
    h.scheduler.schedule(
      'q4',
      { assistantText: 'Expired grace', captionText: 'Expired grace', isFinal: false, updatedAt: 50_700 },
      { estimatedPlayoutLatencyMs: 10 },
    );
    assert.equal(h.released.length, 2, 'grace window must expire after 350ms');
  }

  // 6. User turn clear cancels pending timers and fallbackTimer, and hook source invokes
  //    clearAssistantCaptionSync() on transcript.input when clearCompletedPrevAssistant is true.
  {
    const h = createHarness(60_000);
    h.scheduler.schedule(
      'q1',
      { assistantText: 'Completed turn pending', captionText: 'Completed turn pending', isFinal: true, updatedAt: 60_000 },
      { estimatedPlayoutLatencyMs: 400 },
    );
    const fallbackTimer = h.allTimers[0]!;
    assert.equal(h.timers.size, 1);

    h.scheduler.clear();
    assert.equal(h.timers.size, 0, 'clear() on new user turn must cancel fallbackTimer');
    assert.equal(fallbackTimer.cancelled, true);

    h.advanceBy(2_000);
    fallbackTimer.callback();
    assert.equal(h.released.length, 0, 'cancelled fallback callback must not leak into user turn');

    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(
      resolve(import.meta.dirname, '../src/managed-agent/useLiveDuplexVoice.ts'),
      'utf8',
    );
    assert.match(
      source,
      /case 'transcript\.input':[\s\S]{0,450}if \(clearCompletedPrevAssistant\)[\s\S]{0,120}clearAssistantCaptionSync\(\);/,
      'transcript.input must call clearAssistantCaptionSync() when clearCompletedPrevAssistant is true',
    );
  }
});

test('hasActiveLiveVoiceTakeoverResources and stopSilentlyForTakeover tear down retry-backoff supervisors, silent-mode trackers, and prewarm refs', async () => {
  const { hasActiveLiveVoiceTakeoverResources } = await import(
    '../src/managed-agent/useLiveDuplexVoice'
  );
  const { LiveTransportSupervisor, WebSocketReadinessTracker } = await import(
    '../src/managed-agent/live-transport-supervisor'
  );

  const idleRefs = {
    ws: null,
    webrtcClient: null,
    fallbackCtx: null,
    mediaStream: null,
    transportSupervisor: null,
    wsReadiness: null,
    pendingFallbackSink: null,
    prewarmedMic: null,
    preUnlockedAudioCtx: null,
  };

  // 1. Idle / already-in-error state keeps all refs null -> early return
  assert.equal(
    hasActiveLiveVoiceTakeoverResources(idleRefs),
    false,
    'Idle tab with all refs null must not trigger takeover teardown',
  );

  // 2. Each individual active/startup/supervisor ref triggers takeover teardown
  const refKeys = Object.keys(idleRefs) as Array<keyof typeof idleRefs>;
  for (const key of refKeys) {
    assert.equal(
      hasActiveLiveVoiceTakeoverResources({ ...idleRefs, [key]: {} }),
      true,
      `Takeover predicate must return true when ${key} is active`,
    );
  }

  // 3. Silent-mode / pre-media retry backoff: ws/webrtc/fallbackCtx/mediaStream are all null,
  //    while transportSupervisor holds an armed retry timer and wsReadiness is retrying.
  let retryDueCalls = 0;
  let scheduleRetryCalls = 0;
  const supervisor = new LiveTransportSupervisor({
    epoch: 1,
    retryBaseDelayMs: 40,
    retryMaxDelayMs: 40,
    retryJitterRatio: 0,
    onScheduleRetry: () => {
      scheduleRetryCalls += 1;
    },
    onRetryDue: () => {
      retryDueCalls += 1;
    },
  });
  const wsReadiness = new WebSocketReadinessTracker();
  const attempt = wsReadiness.beginAttempt();
  const outcome = supervisor.handleWebSocketDisconnect({
    code: 1011,
    reason: 'Transient silent-mode disconnect',
  });
  assert.equal(outcome, 'retrying');
  assert.equal(scheduleRetryCalls, 1);
  wsReadiness.markRetrying(attempt);

  const backoffRefs: {
    ws: unknown;
    webrtcClient: unknown;
    fallbackCtx: unknown;
    mediaStream: unknown;
    transportSupervisor: typeof supervisor | null;
    wsReadiness: typeof wsReadiness | null;
    pendingFallbackSink: unknown;
    prewarmedMic: unknown;
    preUnlockedAudioCtx: unknown;
  } = {
    ...idleRefs,
    transportSupervisor: supervisor,
    wsReadiness,
  };
  assert.equal(
    hasActiveLiveVoiceTakeoverResources(backoffRefs),
    true,
    'Silent-mode retry backoff with null wsRef must still trigger takeover teardown',
  );

  // Simulate stopSilentlyForTakeover -> releaseAllResources disposing supervisor & readiness tracker
  backoffRefs.transportSupervisor?.dispose();
  backoffRefs.transportSupervisor = null;
  backoffRefs.wsReadiness?.markTerminalFailure();
  backoffRefs.wsReadiness = null;

  assert.equal(supervisor.isDisposed, true, 'Takeover must dispose LiveTransportSupervisor');
  assert.equal(
    wsReadiness.currentState,
    'failed',
    'Takeover must mark WebSocketReadinessTracker as failed',
  );
  assert.equal(
    hasActiveLiveVoiceTakeoverResources(backoffRefs),
    false,
    'Repeated takeover broadcasts must be idempotent once refs are cleared',
  );

  // Wait past the 40ms retry timer to confirm no stale retry fires and reclaims Live Voice
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(
    retryDueCalls,
    0,
    'Disposing LiveTransportSupervisor on takeover must cancel pending retry timer',
  );

  // 4. Prewarm state (prewarmedMic + preUnlockedAudioCtx) triggers takeover teardown
  assert.equal(
    hasActiveLiveVoiceTakeoverResources({
      ...idleRefs,
      prewarmedMic: { cancelled: false },
      preUnlockedAudioCtx: { state: 'running' },
    }),
    true,
    'Prewarmed mic and pre-unlocked AudioContext must trigger takeover teardown',
  );

  // 5. Verify stopSilentlyForTakeover in useLiveDuplexVoice.ts checks all 9 refs via the predicate
  //    and closes unclaimed preUnlockedAudioCtxRef before releaseAllResources({ playStopChime: false }).
  const { readFileSync } = await import('node:fs');
  const { resolve } = await import('node:path');
  const source = readFileSync(
    resolve(import.meta.dirname, '../src/managed-agent/useLiveDuplexVoice.ts'),
    'utf8',
  );
  const takeoverStart = source.indexOf('const stopSilentlyForTakeover = useCallback(');
  assert.notEqual(takeoverStart, -1, 'stopSilentlyForTakeover must exist in useLiveDuplexVoice.ts');
  const takeoverEnd = source.indexOf('const liveVoiceTabIdRef', takeoverStart);
  assert.notEqual(takeoverEnd, -1);
  const takeoverBlock = source.slice(takeoverStart, takeoverEnd);

  assert.match(
    takeoverBlock,
    /!hasActiveLiveVoiceTakeoverResources\(\{/,
    'stopSilentlyForTakeover must guard via hasActiveLiveVoiceTakeoverResources',
  );
  for (const refExpr of [
    'wsRef.current',
    'webrtcClientRef.current',
    'fallbackCtxRef.current',
    'mediaStreamRef.current',
    'transportSupervisorRef.current',
    'wsReadinessRef.current',
    'pendingFallbackSinkRef.current',
    'prewarmedMicRef.current',
    'preUnlockedAudioCtxRef.current',
  ]) {
    assert.ok(
      takeoverBlock.includes(refExpr),
      `stopSilentlyForTakeover must inspect ${refExpr}`,
    );
  }
  const closeIdx = takeoverBlock.indexOf('closeAudioContextTracked(unclaimedCtx)');
  const releaseIdx = takeoverBlock.indexOf('releaseAllResources({ playStopChime: false })');
  assert.ok(
    closeIdx !== -1 && releaseIdx !== -1 && closeIdx < releaseIdx,
    'stopSilentlyForTakeover must close unclaimed preUnlockedAudioCtxRef before releaseAllResources',
  );
  assert.match(
    takeoverBlock,
    /preUnlockedAudioCtxRef\.current\s*=\s*null;/,
    'stopSilentlyForTakeover must clear preUnlockedAudioCtxRef.current before closing',
  );
});

test('useLiveDuplexVoice reconciles live.output attribution, reconnect voice/session URLs, and bootstrap sessionId=null via LiveControlStateReconciler', async () => {
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');
  const { I18nProvider } = await import('../src/i18n');
  const { setPreferredLiveVoice } = await import('../src/managed-agent/live-subtitle-style');
  const { dismissSpatialDeliverable, getSpatialDeliverables } = await import(
    '../src/managed-agent/spatial-deliverable-store'
  );

  const clearDeliverables = () => {
    for (const d of getSpatialDeliverables()) {
      dismissSpatialDeliverable(d.outputId);
    }
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;

  const activeHooks: Array<{ stop: () => void }> = [];
  clearDeliverables();
  setPreferredLiveVoice('Zephyr');

  const waitFor = async (predicate: () => boolean, timeoutMs = 2_500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    url: string;
    readyState = FakeWebSocket.CONNECTING;
    binaryType = 'blob';
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    sent: string[] = [];

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }

    send(data: unknown): void {
      if (typeof data === 'string') {
        this.sent.push(data);
      }
    }

    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }

    simulateOpen(): void {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }

    simulateJsonMessage(payload: Record<string, unknown>): void {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }

    simulateClose(code: number, reason = ''): void {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    }
  }

  let sockets: FakeWebSocket[] = [];
  const storage = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  try {
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = undefined;
    (globalThis as { document?: unknown }).document = {
      hidden: false,
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '?liveTransport=websocket' },
      localStorage: fakeLocalStorage,
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise(() => undefined),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    // 1. live.output uses msg.sessionId when present, or confirmed session after session.switched (not stale initial prop),
    //    and reconnect URL picks up server-confirmed voice change
    {
      sockets = [];
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function Harness() {
        capturedHook = useLiveDuplexVoice({ sessionId: 'msess_initial', configured: true });
        return null;
      }
      renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
      assert.ok(capturedHook);
      const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
      activeHooks.push(hook);

      void hook.start();
      assert.equal(sockets.length, 1);
      const firstUrl = new URL(sockets[0]!.url);
      assert.equal(firstUrl.searchParams.get('sessionId'), 'msess_initial');
      assert.equal(firstUrl.searchParams.get('voice'), 'Zephyr');

      sockets[0]!.simulateOpen();
      sockets[0]!.simulateJsonMessage({
        type: 'live.ready',
        transport: 'websocket',
        sessionId: 'msess_initial',
        voice: 'Zephyr',
      });

      // Hub switches bound session and voice mid-call
      sockets[0]!.simulateJsonMessage({
        type: 'session.switched',
        sessionId: 'msess_confirmed_active',
      });
      sockets[0]!.simulateJsonMessage({
        type: 'live.voice.changed',
        voice: 'Aoede',
      });

      // Explicit msg.sessionId wins for live.output
      sockets[0]!.simulateJsonMessage({
        type: 'live.output',
        outputId: 'out_explicit_sess',
        sessionId: 'msess_explicit_from_hub',
        kind: 'hi0-ui',
        title: 'Explicit Session Card',
        text: '```hi0-ui\n{"title":"Explicit","blocks":[]}\n```',
        status: 'completed',
        final: true,
      });
      const explicitCard = getSpatialDeliverables().find((d) => d.outputId === 'out_explicit_sess');
      assert.ok(explicitCard);
      assert.equal(
        explicitCard.sessionId,
        'msess_explicit_from_hub',
        'live.output with explicit msg.sessionId must attach to msg.sessionId',
      );

      // Omitted msg.sessionId falls back to reconciler confirmed session (not initial closed-over sessionId)
      sockets[0]!.simulateJsonMessage({
        type: 'live.output',
        outputId: 'out_confirmed_sess',
        kind: 'hi0-ui',
        title: 'Confirmed Session Card',
        text: '```hi0-ui\n{"title":"Confirmed","blocks":[]}\n```',
        status: 'completed',
        final: true,
      });
      const confirmedCard = getSpatialDeliverables().find(
        (d) => d.outputId === 'out_confirmed_sess',
      );
      assert.ok(confirmedCard);
      assert.equal(
        confirmedCard.sessionId,
        'msess_confirmed_active',
        'live.output without msg.sessionId must fall back to reconciler confirmed session',
      );

      // Abnormal close triggers reconnect -> URL must reflect latest desired voice ('Aoede')
      sockets[0]!.simulateClose(1011, 'Transient drop');
      await waitFor(() => sockets.length === 2, 2_500);
      const retryUrl = new URL(sockets[1]!.url);
      assert.equal(
        retryUrl.searchParams.get('voice'),
        'Aoede',
        'Reconnect URL must use latest voice from reconciler',
      );
      hook.stop();
    }

    // 2. Bootstrap mode keeps sessionId absent/null on initial connect and reconnect
    {
      sockets = [];
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function BootstrapHarness() {
        capturedHook = useLiveDuplexVoice({ sessionId: 'msess_background', configured: true });
        return null;
      }
      renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(BootstrapHarness)),
      );
      assert.ok(capturedHook);
      const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
      activeHooks.push(hook);

      void hook.start(undefined, { bootstrap: true, silent: true });
      assert.equal(sockets.length, 1);
      const bootUrl = new URL(sockets[0]!.url);
      assert.equal(
        bootUrl.searchParams.get('sessionId'),
        null,
        'Bootstrap connect URL must preserve sessionId=null',
      );
      sockets[0]!.simulateOpen();
      const sentSwitchDuringBoot = sockets[0]!.sent.some((raw) => raw.includes('"session.switch"'));
      assert.equal(
        sentSwitchDuringBoot,
        false,
        'Bootstrap mode must not emit session.switch on open',
      );
      hook.stop();
    }

    // 3. Mid-connect completeBootstrap delivers bootstrap.complete with userTranscript before session.switch on open,
    //    retries after transient send failure on live.ready, and omits ?bootstrap=1 after reconnect backoff exit
    {
      sockets = [];
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function EarlyExitHarness() {
        capturedHook = useLiveDuplexVoice({ sessionId: 'msess_desktop_main', configured: true });
        return null;
      }
      renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(EarlyExitHarness)),
      );
      assert.ok(capturedHook);
      const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
      activeHooks.push(hook);

      // (a) Mid-connect exit while WebSocket is CONNECTING
      void hook.start(undefined, { bootstrap: true, silent: true });
      assert.equal(sockets.length, 1);
      const bootSocket = sockets[0]!;
      assert.equal(new URL(bootSocket.url).searchParams.get('bootstrap'), '1');
      assert.equal(bootSocket.readyState, FakeWebSocket.CONNECTING);

      hook.completeBootstrap({ userTranscript: 'Show my desktop notes' });
      // Follow-up completeBootstrap() without transcript must preserve the pending transcript
      hook.completeBootstrap();
      assert.equal(bootSocket.sent.length, 0, 'Nothing sent while socket is still CONNECTING');

      bootSocket.simulateOpen();
      const parsedFrames = bootSocket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      const completeIdx = parsedFrames.findIndex((f) => f.type === 'bootstrap.complete');
      const switchIdx = parsedFrames.findIndex((f) => f.type === 'session.switch');
      assert.ok(completeIdx >= 0, 'bootstrap.complete must be delivered on open');
      assert.ok(switchIdx > completeIdx, 'bootstrap.complete must be delivered before session.switch');
      assert.equal(
        parsedFrames[completeIdx]?.userTranscript,
        'Show my desktop notes',
        'userTranscript must be preserved on mid-connect bootstrap.complete',
      );
      assert.equal(parsedFrames[switchIdx]?.sessionId, 'msess_desktop_main');

      // live.ready must not duplicate bootstrap.complete
      bootSocket.simulateJsonMessage({
        type: 'live.ready',
        transport: 'websocket',
        sessionId: 'msess_desktop_main',
        voice: 'Zephyr',
      });
      const completeCountAfterReady = bootSocket.sent.filter((raw) =>
        raw.includes('"bootstrap.complete"'),
      ).length;
      assert.equal(completeCountAfterReady, 1, 'bootstrap.complete must be sent at most once per socket');
      hook.stop();

      // (b) Transient send failure on onopen retries on live.ready
      sockets = [];
      void hook.start(undefined, { bootstrap: true, silent: true });
      assert.equal(sockets.length, 1);
      const retrySocket = sockets[0]!;
      let failOnce = true;
      const origSend = retrySocket.send.bind(retrySocket);
      retrySocket.send = (data: unknown) => {
        if (failOnce && typeof data === 'string' && data.includes('"bootstrap.complete"')) {
          failOnce = false;
          throw new Error('transient send failure');
        }
        origSend(data);
      };

      hook.completeBootstrap({ userTranscript: 'Retry me' });
      retrySocket.simulateOpen();
      assert.equal(
        retrySocket.sent.some((raw) => raw.includes('"bootstrap.complete"')),
        false,
        'Failed onopen send must not record bootstrap.complete as sent',
      );
      assert.equal(
        retrySocket.sent.some((raw) => raw.includes('"session.switch"')),
        false,
        'session.switch must wait until bootstrap.complete succeeds',
      );

      retrySocket.simulateJsonMessage({
        type: 'live.ready',
        transport: 'websocket',
        sessionId: null,
        voice: 'Zephyr',
      });
      const retriedFrames = retrySocket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
      const retriedCompleteIdx = retriedFrames.findIndex((f) => f.type === 'bootstrap.complete');
      const retriedSwitchIdx = retriedFrames.findIndex((f) => f.type === 'session.switch');
      assert.ok(retriedCompleteIdx >= 0, 'live.ready must retry bootstrap.complete');
      assert.ok(retriedSwitchIdx > retriedCompleteIdx, 'retried bootstrap.complete must precede session.switch');
      assert.equal(retriedFrames[retriedCompleteIdx]?.userTranscript, 'Retry me');
      hook.stop();

      // (c) Exiting onboarding during reconnect backoff omits ?bootstrap=1 on the next socket
      sockets = [];
      void hook.start(undefined, { bootstrap: true, silent: true });
      assert.equal(sockets.length, 1);
      assert.equal(new URL(sockets[0]!.url).searchParams.get('bootstrap'), '1');
      sockets[0]!.simulateClose(1011, 'Transient drop during bootstrap');
      hook.completeBootstrap({ userTranscript: 'Left during backoff' });
      await waitFor(() => sockets.length === 2, 2_500);
      const reconnectUrl = new URL(sockets[1]!.url);
      assert.equal(
        reconnectUrl.searchParams.get('bootstrap'),
        null,
        'Reconnect URL after onboarding exit during backoff must omit ?bootstrap=1',
      );
      assert.equal(
        reconnectUrl.searchParams.get('sessionId'),
        'msess_desktop_main',
        'Reconnect URL after onboarding exit during backoff must bind desktop sessionId',
      );
      hook.stop();
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    clearDeliverables();
    setPreferredLiveVoice('Zephyr');
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('useLiveDuplexVoice attaches and replaces live mic capture on the latest active stream during WebSocket startup recovery', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevAudioWorkletNode = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;

  const createDeferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const waitFor = async (predicate: () => boolean, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  interface FakeTrack {
    kind: 'audio';
    readyState: 'live' | 'ended';
    stopped: boolean;
    onended: (() => void) | null;
    getSettings: () => { deviceId: string };
    stop: () => void;
    emitEnded: () => void;
  }

  interface FakeStream {
    id: string;
    track: FakeTrack;
    getTracks: () => FakeTrack[];
    getAudioTracks: () => FakeTrack[];
  }

  const createFakeMicStream = (id: string): FakeStream => {
    const track: FakeTrack = {
      kind: 'audio',
      readyState: 'live',
      stopped: false,
      onended: null,
      getSettings: () => ({ deviceId: id }),
      stop() {
        this.stopped = true;
        this.readyState = 'ended';
      },
      emitEnded() {
        this.readyState = 'ended';
        this.onended?.();
      },
    };
    return {
      id,
      track,
      getTracks: () => [track],
      getAudioTracks: () => [track],
    };
  };

  interface FakeSourceNode {
    stream: FakeStream;
    connectedTo: unknown[];
    disconnected: boolean;
    disconnectedTargets: unknown[];
    connect: (dest: unknown) => void;
    disconnect: (dest?: unknown) => void;
  }

  interface FakeScriptProcessor {
    onaudioprocess: ((ev: AudioProcessingEvent) => void) | null;
    disconnected: boolean;
    connect: () => void;
    disconnect: () => void;
    emitPcmFrame: (amplitude?: number) => void;
  }

  interface FakeAudioContextRecord {
    state: AudioContextState;
    mediaStreamSources: FakeSourceNode[];
    scriptProcessors: FakeScriptProcessor[];
  }

  const activeHooks: Array<ReturnType<typeof useLiveDuplexVoice>> = [];

  const setupHarness = (opts: {
    search?: string;
    deferPlayerAddModule?: boolean;
    withRtcPeerConnection?: boolean;
  }) => {
    const sockets: FakeWebSocket[] = [];
    const audioContexts: FakeAudioContextRecord[] = [];
    const mediaStreamSources: FakeSourceNode[] = [];
    const scriptProcessors: FakeScriptProcessor[] = [];
    const diagEvents: Array<{ stage: string; detail?: string }> = [];
    const getUserMediaQueue: Array<Promise<MediaStream>> = [];
    const playerAddModuleDeferred = createDeferred<void>();
    let playerAddModuleCalls = 0;

    class FakeAudioWorkletNode {
      readonly port = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: () => undefined,
      };
      connect() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    }

    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;

      url: string;
      binaryType = 'blob';
      readyState = FakeWebSocket.CONNECTING;
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      sentBinary: ArrayBuffer[] = [];

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }

      send(data: unknown) {
        if (data instanceof ArrayBuffer) {
          this.sentBinary.push(data);
        } else if (typeof data === 'string') {
          try {
            const parsed = JSON.parse(data) as { type?: string; stage?: string; detail?: string };
            if (parsed.type === 'client.audio_diag' && typeof parsed.stage === 'string') {
              diagEvents.push({ stage: parsed.stage, detail: parsed.detail });
            }
          } catch {
            // Ignore non-JSON
          }
        }
      }

      close() {
        this.readyState = FakeWebSocket.CLOSED;
      }

      simulateOpen() {
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      }

      simulateJsonMessage(payload: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
      }

      simulateClose(code: number, reason = '') {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code, reason } as CloseEvent);
      }
    }

    class FakeAudioContext {
      sampleRate = 48_000;
      currentTime = 1.0;
      destination = {};
      onstatechange: (() => void) | null = null;
      readonly record: FakeAudioContextRecord;
      readonly audioWorklet = {
        addModule: (url: string) => {
          if (url.includes('live-pcm-player')) {
            playerAddModuleCalls += 1;
            if (opts.deferPlayerAddModule) {
              return playerAddModuleDeferred.promise;
            }
            return Promise.resolve();
          }
          return Promise.reject(new Error('worklet_disabled_in_test'));
        },
      };

      constructor() {
        this.record = {
          state: 'running',
          mediaStreamSources: [],
          scriptProcessors: [],
        };
        audioContexts.push(this.record);
      }

      get state(): AudioContextState {
        return this.record.state;
      }

      resume() {
        if (this.record.state !== 'closed') {
          this.record.state = 'running';
        }
        return Promise.resolve();
      }

      close() {
        this.record.state = 'closed';
        return Promise.resolve();
      }

      createGain() {
        return {
          gain: {
            value: 1,
            setValueAtTime: () => undefined,
            setTargetAtTime: () => undefined,
            linearRampToValueAtTime: () => undefined,
            exponentialRampToValueAtTime: () => undefined,
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.5,
          connect: () => undefined,
          disconnect: () => undefined,
          getFloatTimeDomainData: () => undefined,
        };
      }

      createMediaStreamSource(stream: MediaStream) {
        const node: FakeSourceNode = {
          stream: stream as unknown as FakeStream,
          connectedTo: [],
          disconnected: false,
          disconnectedTargets: [],
          connect(dest: unknown) {
            this.connectedTo.push(dest);
          },
          disconnect(dest?: unknown) {
            if (dest !== undefined) {
              this.disconnectedTargets.push(dest);
            } else {
              this.disconnected = true;
            }
          },
        };
        this.record.mediaStreamSources.push(node);
        mediaStreamSources.push(node);
        return node;
      }

      createScriptProcessor() {
        const proc: FakeScriptProcessor = {
          onaudioprocess: null,
          disconnected: false,
          connect: () => undefined,
          disconnect() {
            this.disconnected = true;
          },
          emitPcmFrame(amplitude = 0.25) {
            const channel = new Float32Array(512).fill(amplitude);
            this.onaudioprocess?.({
              inputBuffer: {
                sampleRate: 48_000,
                getChannelData: () => channel,
              },
            } as unknown as AudioProcessingEvent);
          },
        };
        this.record.scriptProcessors.push(proc);
        scriptProcessors.push(proc);
        return proc;
      }

      createMediaStreamDestination() {
        const fakeTrack = { kind: 'audio', stop: () => undefined };
        return {
          stream: {
            getTracks: () => [fakeTrack],
            getAudioTracks: () => [fakeTrack],
          },
          connect: () => undefined,
          disconnect: () => undefined,
        };
      }

      createBuffer(channels: number, length: number, sampleRate: number) {
        const data = new Float32Array(length);
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          duration: length / sampleRate,
          getChannelData: () => data,
        };
      }

      createBufferSource() {
        return {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: () => undefined,
          start: () => undefined,
          stop: () => undefined,
        };
      }
    }

    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = FakeAudioWorkletNode;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = opts.withRtcPeerConnection
      ? class FakeUnusedRtcPeerConnection {
          close() {
            return undefined;
          }
        }
      : undefined;
    (globalThis as { document?: unknown }).document = {
      hidden: false,
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      AudioContext: FakeAudioContext,
      location: {
        origin: 'http://127.0.0.1:17788',
        search: opts.search ?? '?liveTransport=websocket',
      },
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => {
            const next = getUserMediaQueue.shift();
            if (!next) {
              throw new Error('Unexpected getUserMedia call with empty queue');
            }
            return next;
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
    function Harness() {
      capturedHook = useLiveDuplexVoice({ sessionId: 'msess_ws_mic_recovery', configured: true });
      return null;
    }
    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook);
    const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
    activeHooks.push(hook);

    return {
      hook,
      sockets,
      audioContexts,
      mediaStreamSources,
      scriptProcessors,
      diagEvents,
      enqueueMicStream: (stream: FakeStream) => {
        getUserMediaQueue.push(Promise.resolve(stream as unknown as MediaStream));
      },
      enqueueDeferredMic: () => {
        const d = createDeferred<MediaStream>();
        getUserMediaQueue.push(d.promise);
        return d;
      },
      resolvePlayerAddModule: () => {
        playerAddModuleDeferred.resolve();
      },
      getPlayerAddModuleCalls: () => playerAddModuleCalls,
    };
  };

  try {
    // 1. Mic replacement (including repeated device switches) while sink.init() is pending
    {
      const h = setupHarness({ search: '?liveTransport=websocket', deferPlayerAddModule: true });
      const initialMicDeferred = h.enqueueDeferredMic();
      const stream1 = createFakeMicStream('mic-initial-1');
      const stream2 = createFakeMicStream('mic-recovered-2');
      const stream3 = createFakeMicStream('mic-recovered-3');

      void h.hook.start();
      assert.equal(h.sockets.length, 1);
      h.sockets[0]!.simulateOpen();
      h.sockets[0]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });

      await waitFor(() => h.getPlayerAddModuleCalls() === 1);
      initialMicDeferred.resolve(stream1 as unknown as MediaStream);
      await waitFor(() => stream1.track.onended !== null);

      assert.equal(
        h.mediaStreamSources.length,
        0,
        'No mic source should be attached while sink.init() is pending before recovery',
      );
      assert.equal(h.scriptProcessors.length, 0);

      // First recovery during pending sink.init() must attach live capture on stream2
      h.enqueueMicStream(stream2);
      stream1.track.emitEnded();
      await waitFor(() => h.diagEvents.filter((e) => e.stage === 'mic_recovered').length === 1);

      assert.equal(stream1.track.stopped, true, 'Replaced initial stream tracks must be stopped');
      assert.equal(h.mediaStreamSources.length, 1, 'First recovery must create one source node');
      assert.equal(
        h.mediaStreamSources[0]!.stream.id,
        'mic-recovered-2',
        'Capture must attach to the recovered stream, not the stopped initial stream',
      );
      assert.equal(
        h.scriptProcessors.length,
        1,
        'First recovery during pending sink.init() must start live mic capture',
      );
      assert.ok(
        h.mediaStreamSources[0]!.connectedTo.includes(h.scriptProcessors[0]),
        'Recovered source node must be connected to live capture processor',
      );

      h.scriptProcessors[0]!.emitPcmFrame(0.3);
      assert.equal(
        h.sockets[0]!.sentBinary.length,
        1,
        'PCM frames from recovered mic must stream over WebSocket immediately',
      );

      // Second recovery while sink.init() is STILL pending must hot-swap source without duplicating capture
      h.enqueueMicStream(stream3);
      stream2.track.emitEnded();
      await waitFor(() => h.diagEvents.filter((e) => e.stage === 'mic_recovered').length === 2);

      assert.equal(stream2.track.stopped, true);
      assert.equal(h.mediaStreamSources.length, 2);
      assert.equal(h.mediaStreamSources[0]!.disconnected, true, 'Previous source must disconnect');
      assert.equal(h.mediaStreamSources[1]!.stream.id, 'mic-recovered-3');
      assert.equal(
        h.scriptProcessors.length,
        1,
        'Subsequent recovery must reuse existing capture controller via replaceSource',
      );
      assert.ok(
        h.mediaStreamSources[1]!.connectedTo.includes(h.scriptProcessors[0]),
        'Second recovered source must connect to the existing capture processor',
      );

      // Resolving sink.init() lets finishWebSocketStartup resume; it must NOT duplicate capture or revert to stream1
      h.resolvePlayerAddModule();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(h.mediaStreamSources.length, 2);
      assert.equal(h.scriptProcessors.length, 1);
      h.scriptProcessors[0]!.emitPcmFrame(0.3);
      assert.equal(
        h.sockets[0]!.sentBinary.length,
        2,
        'Capture must continue streaming PCM after sink.init() finishes',
      );
      h.hook.stop();
    }

    // 2. Mic replacement before fallbackCtxRef creation -> finishWebSocketStartup attaches latest active stream
    {
      const h = setupHarness({
        search: '?liveTransport=webrtc',
        deferPlayerAddModule: false,
        withRtcPeerConnection: true,
      });
      const stream1 = createFakeMicStream('mic-pre-ctx-1');
      const stream2 = createFakeMicStream('mic-pre-ctx-2');
      h.enqueueMicStream(stream1);

      void h.hook.start();
      assert.equal(h.sockets.length, 1);
      await waitFor(() => stream1.track.onended !== null);

      // Mic recovers while WS is still connecting (WebRTC branch updates mediaStreamRef; fallbackCtx has no capture yet)
      h.enqueueMicStream(stream2);
      stream1.track.emitEnded();
      await waitFor(() => stream1.track.stopped);
      const fallbackCtx = h.audioContexts[0]!;
      assert.equal(
        fallbackCtx.mediaStreamSources.length,
        0,
        'Fallback AudioContext must not have attached mic capture before WebSocket fallback activates',
      );

      // Abnormal close on WS #1 triggers early retry which switches transport to WebSocket
      h.sockets[0]!.simulateClose(1006, 'Early drop before open');
      await waitFor(() => h.sockets.length === 2, 3_500);
      h.sockets[1]!.simulateOpen();
      h.sockets[1]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });

      await waitFor(() => fallbackCtx.scriptProcessors.length === 1);
      assert.equal(fallbackCtx.mediaStreamSources.length, 1);
      assert.equal(
        fallbackCtx.mediaStreamSources[0]!.stream.id,
        'mic-pre-ctx-2',
        'finishWebSocketStartup must attach mediaStreamRef.current rather than the stopped initial stream',
      );
      assert.equal(stream2.track.stopped, false);
      fallbackCtx.scriptProcessors[0]!.emitPcmFrame(0.3);
      assert.equal(
        h.sockets[1]!.sentBinary.length,
        1,
        'Active recovered stream must transmit PCM over the fallback WebSocket',
      );
      h.hook.stop();
    }

    // 3. Post-startup source replacement swaps source on existing capture without creating a second capture
    {
      const h = setupHarness({ search: '?liveTransport=websocket', deferPlayerAddModule: false });
      const stream1 = createFakeMicStream('mic-post-1');
      const stream2 = createFakeMicStream('mic-post-2');
      h.enqueueMicStream(stream1);

      void h.hook.start();
      h.sockets[0]!.simulateOpen();
      h.sockets[0]!.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });

      await waitFor(() => h.scriptProcessors.length === 1);
      assert.equal(h.mediaStreamSources.length, 1);
      assert.equal(h.mediaStreamSources[0]!.stream.id, 'mic-post-1');

      h.enqueueMicStream(stream2);
      stream1.track.emitEnded();
      await waitFor(() => h.diagEvents.filter((e) => e.stage === 'mic_recovered').length === 1);

      assert.equal(h.mediaStreamSources.length, 2);
      assert.equal(h.mediaStreamSources[0]!.disconnected, true);
      assert.equal(h.mediaStreamSources[1]!.stream.id, 'mic-post-2');
      assert.equal(h.scriptProcessors.length, 1, 'Post-startup swap must not recreate capture');
      assert.ok(h.mediaStreamSources[1]!.connectedTo.includes(h.scriptProcessors[0]));

      h.scriptProcessors[0]!.emitPcmFrame(0.3);
      assert.equal(h.sockets[0]!.sentBinary.length, 1);
      h.hook.stop();
    }

    // 4. Stopping session while sink.init() is pending skips mic attachment cleanly
    {
      const h = setupHarness({ search: '?liveTransport=websocket', deferPlayerAddModule: true });
      const stream1 = createFakeMicStream('mic-stop-pending');
      h.enqueueMicStream(stream1);

      void h.hook.start();
      h.sockets[0]!.simulateOpen();
      await waitFor(() => h.getPlayerAddModuleCalls() === 1 && stream1.track.onended !== null);

      h.hook.stop();
      h.resolvePlayerAddModule();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(
        h.mediaStreamSources.length,
        0,
        'Stopping before finishWebSocketStartup resumes must skip mic attachment',
      );
      assert.equal(h.scriptProcessors.length, 0);
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prevAudioWorkletNode;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('useLiveDuplexVoice keeps ?bootstrap=1 and re-sends bootstrap.audio_ready on pre-greeting abyss reconnects, and downgrades post-greeting or post-abyss reconnects to normal voice', async () => {
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');
  const { I18nProvider } = await import('../src/i18n');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const prevRtcPeerConnection = (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection;
  const prevCancelAnimationFrame = (globalThis as { cancelAnimationFrame?: unknown })
    .cancelAnimationFrame;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;

  const activeHooks: Array<{ stop: () => void }> = [];

  const waitFor = async (predicate: () => boolean, timeoutMs = 2_500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    url: string;
    readyState = FakeWebSocket.CONNECTING;
    binaryType = 'blob';
    bufferedAmount = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    sent: Array<Record<string, unknown>> = [];

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }

    send(data: unknown): void {
      if (typeof data === 'string') {
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
      }
    }

    close(): void {
      this.readyState = FakeWebSocket.CLOSED;
    }

    simulateOpen(): void {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }

    simulateJsonMessage(payload: Record<string, unknown>): void {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }

    simulateClose(code: number, reason = ''): void {
      this.readyState = FakeWebSocket.CLOSED;
      this.onclose?.({ code, reason } as CloseEvent);
    }
  }

  let sockets: FakeWebSocket[] = [];
  const storage = new Map<string, string>();
  const fakeLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };

  try {
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = undefined;
    (globalThis as { document?: unknown }).document = {
      hidden: false,
      body: { appendChild: () => undefined },
      createElement: () => ({
        autoplay: false,
        playsInline: false,
        muted: false,
        volume: 1,
        srcObject: null,
        style: {},
        setAttribute: () => undefined,
        play: () => Promise.resolve(),
        pause: () => undefined,
        remove: () => undefined,
      }),
    };
    const fakeCancelRaf = () => undefined;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = fakeCancelRaf;
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '?liveTransport=websocket' },
      localStorage: fakeLocalStorage,
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame: fakeCancelRaf,
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => new Promise(() => undefined),
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    // 1. Pre-greeting abyss reconnect keeps ?bootstrap=1 and sends bootstrap.audio_ready on the new socket;
    //    post-greeting reconnect drops ?bootstrap=1 and does not send bootstrap.audio_ready.
    {
      sockets = [];
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function AbyssHarness() {
        capturedHook = useLiveDuplexVoice({
          sessionId: 'msess_abyss_reconnect',
          configured: true,
          bootstrapPhase: 'abyss',
        });
        return null;
      }
      renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(AbyssHarness)),
      );
      assert.ok(capturedHook);
      const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
      activeHooks.push(hook);

      void hook.start(undefined, { bootstrap: true, locale: 'en', silent: true });
      assert.equal(sockets.length, 1);
      const sock1 = sockets[0]!;
      const url1 = new URL(sock1.url);
      assert.equal(url1.searchParams.get('bootstrap'), '1');
      assert.equal(url1.searchParams.get('locale'), 'en');

      sock1.simulateOpen();
      assert.equal(
        sock1.sent.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'Initial abyss socket must send bootstrap.audio_ready once on open',
      );
      sock1.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });
      assert.equal(
        sock1.sent.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'Same socket must not duplicate bootstrap.audio_ready on live.ready',
      );

      // Transient drop BEFORE any greeting speech starts -> reconnect keeps ?bootstrap=1 and sends bootstrap.audio_ready
      sock1.simulateClose(1006, 'Transient drop before greeting');
      await waitFor(() => sockets.length === 2, 2_500);
      const sock2 = sockets[1]!;
      const url2 = new URL(sock2.url);
      assert.equal(
        url2.searchParams.get('bootstrap'),
        '1',
        'Pre-greeting abyss reconnect must keep ?bootstrap=1',
      );
      sock2.simulateOpen();
      assert.equal(
        sock2.sent.filter((m) => m.type === 'bootstrap.audio_ready').length,
        1,
        'Pre-greeting abyss reconnect must send bootstrap.audio_ready on the new socket',
      );
      sock2.simulateJsonMessage({ type: 'live.ready', transport: 'websocket' });

      // Opening greeting speech/transcript starts on sock2
      sock2.simulateJsonMessage({
        type: 'transcript.output',
        text: 'Welcome to your new computer.',
        final: false,
      });

      // Transient drop AFTER greeting starts -> reconnect must downgrade to normal Live Voice (no ?bootstrap=1)
      sock2.simulateClose(1006, 'Transient drop after greeting');
      await waitFor(() => sockets.length === 3, 2_500);
      const sock3 = sockets[2]!;
      const url3 = new URL(sock3.url);
      assert.equal(
        url3.searchParams.get('bootstrap'),
        null,
        'Post-greeting reconnect must omit ?bootstrap=1',
      );
      assert.equal(
        url3.searchParams.get('locale'),
        null,
        'Post-greeting reconnect must omit bootstrap locale param',
      );
      sock3.simulateOpen();
      assert.equal(
        sock3.sent.filter((m) => m.type === 'bootstrap.audio_ready').length,
        0,
        'Post-greeting normal reconnect must not send bootstrap.audio_ready',
      );
      hook.stop();
    }

    // 2. Reconnect once phase has left abyss (docked_missions) downgrades to normal Live Voice even if no greeting was observed
    {
      sockets = [];
      let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
      function DockedHarness() {
        capturedHook = useLiveDuplexVoice({
          sessionId: 'msess_docked_reconnect',
          configured: true,
          bootstrapPhase: 'docked_missions',
        });
        return null;
      }
      renderToStaticMarkup(
        React.createElement(I18nProvider, null, React.createElement(DockedHarness)),
      );
      assert.ok(capturedHook);
      const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;
      activeHooks.push(hook);

      void hook.start(undefined, { bootstrap: true, locale: 'en', silent: true });
      assert.equal(sockets.length, 1);
      const sock1 = sockets[0]!;
      sock1.simulateOpen();
      sock1.simulateClose(1006, 'Transient drop in Act 3');
      await waitFor(() => sockets.length === 2, 2_500);
      const sock2 = sockets[1]!;
      const url2 = new URL(sock2.url);
      assert.equal(
        url2.searchParams.get('bootstrap'),
        null,
        'Act 3 (docked_missions) reconnect must omit ?bootstrap=1',
      );
      sock2.simulateOpen();
      assert.equal(
        sock2.sent.filter((m) => m.type === 'bootstrap.audio_ready').length,
        0,
        'Act 3 reconnect must not send bootstrap.audio_ready',
      );
      hook.stop();
    }
  } finally {
    for (const h of activeHooks) {
      try {
        h.stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    if (prevNavigator !== undefined) {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: prevNavigator,
      });
    }
    (globalThis as { WebSocket?: unknown }).WebSocket = prevWebSocket;
    (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection = prevRtcPeerConnection;
    (globalThis as { document?: unknown }).document = prevDocument;
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame =
      prevCancelAnimationFrame;
  }
});

test('prepareBootstrapAudio supports skipHubPrewarm, reuses audio/mic on post-save prewarm, and resets prewarm dedupe on unwarmed/failed responses or cancelBootstrapAudioPrep', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { useLiveDuplexVoice } = await import('../src/managed-agent/useLiveDuplexVoice');

  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevFetch = globalThis.fetch;
  const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const audioContexts: Array<{
    state: AudioContextState;
    resumeCalls: number;
    closeCalls: number;
  }> = [];
  let getUserMediaCalls = 0;
  let stoppedTracks = 0;
  const prewarmRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let nextPrewarmBehavior: () => Promise<Response> = async () =>
    new Response(
      JSON.stringify({ ok: true, warmed: true, interactionPrecreated: true }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  class FakeAudioCtx {
    state: AudioContextState = 'suspended';
    resumeCalls = 0;
    closeCalls = 0;
    constructor() {
      audioContexts.push(this);
    }
    resume = () => {
      this.resumeCalls += 1;
      this.state = 'running';
      return Promise.resolve();
    };
    close = () => {
      this.closeCalls += 1;
      this.state = 'closed';
      return Promise.resolve();
    };
  }

  const flushMicrotasks = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  };

  let capturedHook: ReturnType<typeof useLiveDuplexVoice> | null = null;
  try {
    const storage = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'http://127.0.0.1:17788', search: '' },
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storage.set(k, v);
        },
        removeItem: (k: string) => {
          storage.delete(k);
        },
      },
      AudioContext: FakeAudioCtx,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => undefined,
    };

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        mediaDevices: {
          getUserMedia: () => {
            getUserMediaCalls += 1;
            return Promise.resolve({
              getTracks: () => [
                {
                  kind: 'audio',
                  stop: () => {
                    stoppedTracks += 1;
                  },
                },
              ],
            });
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        },
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      prewarmRequests.push({ url, body });
      return nextPrewarmBehavior();
    }) as typeof fetch;

    const sharedPreUnlockedRef: { current: AudioContext | null } = { current: null };
    function Harness() {
      capturedHook = useLiveDuplexVoice({
        sessionId: null,
        configured: false,
        preUnlockedAudioCtxRef: sharedPreUnlockedRef,
      });
      return null;
    }

    renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(Harness)));
    assert.ok(capturedHook, 'expected useLiveDuplexVoice hook to be captured');
    const hook = capturedHook as ReturnType<typeof useLiveDuplexVoice>;

    // 1. Synchronous click gesture unlock with skipHubPrewarm: unlocks AudioContext and mic without calling Hub prewarm
    hook.prepareBootstrapAudio({ silent: false, skipHubPrewarm: true });
    assert.equal(audioContexts.length, 1, 'skipHubPrewarm must still create and unlock AudioContext synchronously');
    assert.equal(audioContexts[0]!.state, 'running');
    assert.equal(getUserMediaCalls, 1, 'skipHubPrewarm must still prewarm microphone synchronously');
    assert.equal(prewarmRequests.length, 0, 'skipHubPrewarm must NOT fire POST /api/managed/live/prewarm');

    // 2. Post-save prewarm fires Hub prewarm and reuses existing AudioContext and mic without duplicating either
    nextPrewarmBehavior = async () =>
      new Response(
        JSON.stringify({ ok: true, warmed: false, interactionPrecreated: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(audioContexts.length, 1, 'post-save prepareBootstrapAudio must reuse existing AudioContext');
    assert.equal(getUserMediaCalls, 1, 'post-save prepareBootstrapAudio must reuse existing prewarmed mic');
    assert.equal(prewarmRequests.length, 1, 'post-save prepareBootstrapAudio must fire POST /api/managed/live/prewarm');
    assert.equal(prewarmRequests[0]!.url, '/api/managed/live/prewarm');
    assert.equal(prewarmRequests[0]!.body.bootstrap, true);

    // 3. Unwarmed response (warmed: false) clears dedupe stamp so immediate retry sends a new request
    await flushMicrotasks();
    nextPrewarmBehavior = async () =>
      new Response(
        JSON.stringify({ ok: true, warmed: true, interactionPrecreated: false }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(prewarmRequests.length, 2, 'unwarmed response must clear dedupe stamp for immediate retry');

    // 4. Missing precreated ticket (interactionPrecreated: false) also clears dedupe stamp
    await flushMicrotasks();
    nextPrewarmBehavior = async () =>
      new Response(JSON.stringify({ ok: false }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(
      prewarmRequests.length,
      3,
      'interactionPrecreated: false must clear dedupe stamp for immediate retry',
    );

    // 5. Non-OK HTTP status clears dedupe stamp
    await flushMicrotasks();
    nextPrewarmBehavior = async () => {
      throw new Error('ECONNREFUSED');
    };
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(prewarmRequests.length, 4, 'non-OK HTTP status must clear dedupe stamp');

    // 6. Network throw clears dedupe stamp
    await flushMicrotasks();
    nextPrewarmBehavior = async () =>
      new Response(
        JSON.stringify({ ok: true, warmed: true, interactionPrecreated: true }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(prewarmRequests.length, 5, 'rejected prewarm fetch must clear dedupe stamp');

    // 7. Fully warmed response keeps dedupe stamp within 8,000 ms
    await flushMicrotasks();
    hook.prepareBootstrapAudio({ silent: false });
    assert.equal(
      prewarmRequests.length,
      5,
      'fully warmed response (warmed: true, interactionPrecreated: true) must deduplicate retries within 8s',
    );

    // 8. cancelBootstrapAudioPrep resets dedupe stamp, closes AudioContext, and cancels mic prewarm
    hook.cancelBootstrapAudioPrep();
    assert.equal(audioContexts[0]!.closeCalls, 1, 'cancelBootstrapAudioPrep must close pre-unlocked AudioContext');
    assert.ok(stoppedTracks >= 1, 'cancelBootstrapAudioPrep must stop prewarmed mic tracks');

    hook.prepareBootstrapAudio({ silent: true });
    assert.equal(
      prewarmRequests.length,
      6,
      'cancelBootstrapAudioPrep must clear dedupe stamp so retry prewarms immediately',
    );
    await flushMicrotasks();
    hook.cancelBootstrapAudioPrep();
  } finally {
    if (capturedHook) {
      try {
        (capturedHook as ReturnType<typeof useLiveDuplexVoice>).cancelBootstrapAudioPrep();
        (capturedHook as ReturnType<typeof useLiveDuplexVoice>).stop();
      } catch {
        // Ignore cleanup errors
      }
    }
    (globalThis as { window?: unknown }).window = prevWindow;
    globalThis.fetch = prevFetch;
    if (prevNavigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prevNavigatorDesc);
    } else {
      delete (globalThis as { navigator?: unknown }).navigator;
    }
  }
});
