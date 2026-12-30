import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

interface MockAudioTrack {
  kind: 'audio';
  id: string;
  readyState: 'live' | 'ended';
  stopped?: boolean;
  stop?: () => void;
}

interface MockMicSource {
  stream: MediaStream;
  rmsLevel: number;
  connectedTo: unknown[];
  disconnectedFrom: unknown[];
  connect: (dest: unknown) => void;
  disconnect: (dest?: unknown) => void;
}

function makeMicStream(tracks: MockAudioTrack[], rmsLevel: number): MediaStream {
  return {
    __rmsLevel: rmsLevel,
    getAudioTracks: () => tracks,
    getTracks: () => tracks,
  } as unknown as MediaStream;
}

function createPreRollAudioHarness() {
  let activeSource: MockMicSource | null = null;
  const sources: MockMicSource[] = [];
  let keepaliveStopped = 0;
  let keepaliveDisconnected = 0;
  let txTrackStopped = 0;
  let captureDisconnected = 0;
  const captureHolder: {
    fn:
      | ((ev: { inputBuffer: { sampleRate: number; getChannelData: (ch: number) => Float32Array } }) => void)
      | null;
    node: unknown;
  } = { fn: null, node: null };
  const replayHolder: {
    current: {
      buffer: unknown;
      onended: (() => void) | null;
      stopped: number;
      disconnected: number;
      connect: () => void;
      disconnect: () => void;
      start: () => void;
      stop: () => void;
    } | null;
    capturedOnEnded: (() => void) | null;
  } = { current: null, capturedOnEnded: null };

  const txTrack: MockAudioTrack = {
    kind: 'audio',
    id: 'preroll_tx_track',
    readyState: 'live',
    stopped: false,
    stop: () => {
      txTrack.readyState = 'ended';
      txTrack.stopped = true;
      txTrackStopped += 1;
    },
  };

  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 16_000,
    resume: async () => undefined,
    createMediaStreamSource: (stream: MediaStream) => {
      const rmsLevel = (stream as unknown as { __rmsLevel?: number }).__rmsLevel ?? 0;
      const src: MockMicSource = {
        stream,
        rmsLevel,
        connectedTo: [],
        disconnectedFrom: [],
        connect: (dest: unknown) => {
          src.connectedTo.push(dest);
          activeSource = src;
        },
        disconnect: (dest?: unknown) => {
          src.disconnectedFrom.push(dest ?? 'all');
          if (activeSource === src && dest === undefined) {
            activeSource = null;
          }
        },
      };
      sources.push(src);
      return src;
    },
    createAnalyser: () => ({
      fftSize: 256,
      smoothingTimeConstant: 0.5,
      getFloatTimeDomainData: (buf: Float32Array) => {
        buf.fill(activeSource?.rmsLevel ?? 0);
      },
      disconnect: () => undefined,
    }),
    createMediaStreamDestination: () => ({
      stream: {
        getTracks: () => [txTrack],
        getAudioTracks: () => [txTrack],
      },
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
      stop: () => {
        keepaliveStopped += 1;
      },
      disconnect: () => {
        keepaliveDisconnected += 1;
      },
    }),
    createScriptProcessor: () => {
      const proc = {
        connect: () => undefined,
        disconnect: () => {
          captureDisconnected += 1;
        },
        set onaudioprocess(fn: typeof captureHolder.fn) {
          captureHolder.fn = fn;
        },
        get onaudioprocess() {
          return captureHolder.fn;
        },
      };
      captureHolder.node = proc;
      return proc;
    },
    createBuffer: (_ch: number, len: number) => {
      const data = new Float32Array(len);
      return { getChannelData: () => data };
    },
    createBufferSource: () => {
      let onendedFn: (() => void) | null = null;
      const src = {
        buffer: null as unknown,
        get onended() {
          return onendedFn;
        },
        set onended(fn: (() => void) | null) {
          onendedFn = fn;
          if (fn) {
            replayHolder.capturedOnEnded = fn;
          }
        },
        stopped: 0,
        disconnected: 0,
        connect: () => undefined,
        disconnect: () => {
          src.disconnected += 1;
        },
        start: () => undefined,
        stop: () => {
          src.stopped += 1;
        },
      };
      replayHolder.current = src;
      return src;
    },
    destination: {},
  } as unknown as AudioContext;

  return {
    ctx,
    sources,
    txTrack,
    captureHolder,
    replayHolder,
    getKeepaliveStopped: () => keepaliveStopped,
    getKeepaliveDisconnected: () => keepaliveDisconnected,
    getTxTrackStopped: () => txTrackStopped,
    getCaptureDisconnected: () => captureDisconnected,
  };
}

test('WebRtcPreRollAudioBridge.abortPreRollOutbound tears down TX idempotently while preserving passive RMS metering', async () => {
  const { WebRtcPreRollAudioBridge } = await import('../src/managed-agent/live-audio-output');
  const h = createPreRollAudioHarness();

  const mic1Track: MockAudioTrack = { kind: 'audio', id: 'mic_1', readyState: 'live' };
  const mic2Track: MockAudioTrack = { kind: 'audio', id: 'mic_2', readyState: 'live' };
  const mic1Stream = makeMicStream([mic1Track], 0.18);
  const mic2Stream = makeMicStream([mic2Track], 0.42);

  const bridge = new WebRtcPreRollAudioBridge({
    audioCtx: h.ctx,
    rawMicStream: mic1Stream,
  });

  // Capture voiced frames before early renegotiation
  const voicedFloat = new Float32Array(320).fill(0.2);
  for (let i = 0; i < 6; i += 1) {
    h.captureHolder.fn?.({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
  }
  assert.equal(bridge.isPreRollOutboundActive, true);
  assert.ok(Math.abs(bridge.sampleMicRms() - 0.18) < 1e-3);

  // First abort tears down micCapture, txDest, keepaliveOsc, and clears buffered frames
  bridge.abortPreRollOutbound();
  assert.equal(bridge.isPreRollOutboundActive, false);
  assert.equal(h.getKeepaliveStopped(), 1);
  assert.equal(h.getKeepaliveDisconnected(), 1);
  assert.equal(h.getTxTrackStopped(), 1);
  assert.equal(h.txTrack.readyState, 'ended');
  assert.ok(h.getCaptureDisconnected() >= 1);
  assert.deepEqual(bridge.drainCapturedPcm16kChunks(), []);

  // Idempotent second call does not throw or double-stop
  bridge.abortPreRollOutbound();
  assert.equal(bridge.isPreRollOutboundActive, false);
  assert.equal(h.getKeepaliveStopped(), 1);
  assert.equal(h.getTxTrackStopped(), 1);

  // Passive Spirit Orb RMS metering remains active before and after mic replacement
  assert.ok(Math.abs(bridge.sampleMicRms() - 0.18) < 1e-3);
  bridge.replaceRawMicStream(mic2Stream);
  assert.ok(Math.abs(bridge.sampleMicRms() - 0.42) < 1e-3);

  // Late commitToSender after abort is a safe no-op and never touches sender
  let lateReplaceCalls = 0;
  const sender = {
    replaceTrack: async () => {
      lateReplaceCalls += 1;
    },
  } as unknown as RTCRtpSender;
  const commitRes = bridge.commitToSender(sender);
  assert.deepEqual(commitRes, { replayedSpeech: false, frames: 0, durationMs: 0 });
  assert.equal(lateReplaceCalls, 0);

  bridge.dispose();
  assert.equal(bridge.sampleMicRms(), 0);
});

test('WebRtcPreRollAudioBridge.abortPreRollOutbound during active replay prevents late replaceTrack on closed initial sender', async () => {
  const { WebRtcPreRollAudioBridge } = await import('../src/managed-agent/live-audio-output');
  const h = createPreRollAudioHarness();

  const mic1Track: MockAudioTrack = { kind: 'audio', id: 'mic_1', readyState: 'live' };
  const mic2Track: MockAudioTrack = { kind: 'audio', id: 'mic_2', readyState: 'live' };
  const bridge = new WebRtcPreRollAudioBridge({
    audioCtx: h.ctx,
    rawMicStream: makeMicStream([mic1Track], 0.2),
    replaySafetyTimeoutMs: 50,
  });

  const voicedFloat = new Float32Array(320).fill(0.25);
  for (let i = 0; i < 8; i += 1) {
    h.captureHolder.fn?.({ inputBuffer: { sampleRate: 16_000, getChannelData: () => voicedFloat } });
  }

  const initialSenderReplaced: unknown[] = [];
  const closedInitialSender = {
    replaceTrack: async (trk: unknown) => {
      initialSenderReplaced.push(trk);
    },
  } as unknown as RTCRtpSender;

  const res = bridge.commitToSender(closedInitialSender);
  assert.equal(res.replayedSpeech, true);
  assert.equal(bridge.isPreRollOutboundActive, true);
  assert.ok(h.replayHolder.current, 'replaySource must be active');
  assert.ok(h.replayHolder.capturedOnEnded, 'onended handler must be installed');

  // Early webrtc.renegotiate arrives mid-replay
  bridge.abortPreRollOutbound();
  assert.equal(bridge.isPreRollOutboundActive, false);
  assert.equal(h.replayHolder.current.onended, null, 'abort must clear replaySource.onended');
  assert.equal(h.replayHolder.current.stopped, 1, 'abort must stop active replaySource');
  assert.equal(h.replayHolder.current.disconnected, 1, 'abort must disconnect active replaySource');
  assert.equal(h.getKeepaliveStopped(), 1);
  assert.equal(h.getTxTrackStopped(), 1);

  // Even if a stale onended callback fires or safety timeout window elapses, closed initial sender is untouched
  h.replayHolder.capturedOnEnded();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    initialSenderReplaced,
    [],
    'closed initial RTCRtpSender must never receive a late replaceTrack after abortPreRollOutbound',
  );

  // Passive RMS metering stays active across mic replacement
  bridge.replaceRawMicStream(makeMicStream([mic2Track], 0.35));
  assert.ok(Math.abs(bridge.sampleMicRms() - 0.35) < 1e-3);

  bridge.dispose();
});

test('GeminiLiveWebRtcClient.replaceLocalMediaStream derives deferral from active sender across early renegotiation', async () => {
  const { GeminiLiveWebRtcClient } = await import('../src/managed-agent/gemini-live-webrtc-client');
  const { WebRtcAudioPlaybackSink } = await import('../src/managed-agent/live-audio-output');

  const preRollTxTrack: MockAudioTrack = { kind: 'audio', id: 'preroll_tx', readyState: 'live' };
  const initialMicTrack: MockAudioTrack = { kind: 'audio', id: 'mic_initial', readyState: 'live' };
  const recoveredMicTrack1: MockAudioTrack = { kind: 'audio', id: 'mic_rec_1', readyState: 'live' };
  const recoveredMicTrack2: MockAudioTrack = { kind: 'audio', id: 'mic_rec_2', readyState: 'live' };

  const senderHistory: Array<{ added: MockAudioTrack; replaced: MockAudioTrack[] }> = [];

  const client = new GeminiLiveWebRtcClient({
    mediaStream: makeMicStream([initialMicTrack], 0.1),
    initialOutboundStream: makeMicStream([preRollTxTrack], 0),
    audioSink: new WebRtcAudioPlaybackSink(1.0),
    sendSignaling: () => true,
    peerConnectionFactory: () =>
      ({
        connectionState: 'connected',
        iceConnectionState: 'connected',
        ontrack: null,
        onconnectionstatechange: null,
        oniceconnectionstatechange: null,
        addTrack: (track: MockAudioTrack) => {
          let activeTrack = track;
          const record = { added: track, replaced: [] as MockAudioTrack[] };
          senderHistory.push(record);
          return {
            get track() {
              return activeTrack;
            },
            replaceTrack: async (next: MockAudioTrack) => {
              activeTrack = next;
              record.replaced.push(next);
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
  assert.equal(senderHistory.length, 1);
  assert.equal(senderHistory[0]?.added, preRollTxTrack);

  // Before renegotiation, active sender holds preRollTxTrack -> automatic deferral
  const preRenegSwap = await client.replaceLocalMediaStream(makeMicStream([recoveredMicTrack1], 0.2));
  assert.equal(preRenegSwap, false);
  assert.deepEqual(senderHistory[0]?.replaced, []);

  // Early renegotiation binds the new peer connection directly to the updated localMediaStream
  await client.renegotiate({ interactionId: 'int_early_reneg' });
  assert.equal(senderHistory.length, 2);
  assert.equal(senderHistory[1]?.added, recoveredMicTrack1);

  // Post-renegotiation mic recovery without options immediately swaps on the renegotiated sender
  const postRenegSwap = await client.replaceLocalMediaStream(makeMicStream([recoveredMicTrack2], 0.3));
  assert.equal(postRenegSwap, true);
  assert.deepEqual(senderHistory[0]?.replaced, []);
  assert.deepEqual(senderHistory[1]?.replaced, [recoveredMicTrack2]);

  // Even a stale deferTrackSwap: true cannot suppress replaceTrack when sender holds raw mic
  const recoveredMicTrack3: MockAudioTrack = { kind: 'audio', id: 'mic_rec_3', readyState: 'live' };
  const postRenegSwapWithStaleFlag = await client.replaceLocalMediaStream(
    makeMicStream([recoveredMicTrack3], 0.4),
    { deferTrackSwap: true },
  );
  assert.equal(postRenegSwapWithStaleFlag, true);
  assert.deepEqual(senderHistory[1]?.replaced, [recoveredMicTrack2, recoveredMicTrack3]);

  client.close();
});

test('renegotiated first-boot onReadyToListen allows single-shot bootstrap.audio_ready and skips commitToSender', async () => {
  const { shouldSendBootstrapAudioReady } = await import('../src/managed-agent/live-voice-helpers');

  // First-boot renegotiated ready event before bootstrap.audio_ready has been sent -> allowed
  assert.equal(
    shouldSendBootstrapAudioReady({
      bootstrapActive: true,
      transport: 'webrtc',
      liveReady: true,
      webrtcReadyToListen: true,
      renegotiated: true,
      alreadySent: false,
    }),
    true,
  );

  // Subsequent mid-call renegotiated ready event after bootstrap.audio_ready was sent -> blocked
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
  );

  // Verify exact wiring in useLiveDuplexVoice.ts
  const here = dirname(fileURLToPath(import.meta.url));
  const voiceSrc = readFileSync(resolve(here, '../src/managed-agent/useLiveDuplexVoice.ts'), 'utf8');

  const renegIdx = voiceSrc.indexOf("case 'webrtc.renegotiate':");
  const liveReadyIdx = voiceSrc.indexOf("case 'live.ready':", renegIdx);
  assert.ok(renegIdx >= 0 && liveReadyIdx > renegIdx);
  const renegBlock = voiceSrc.slice(renegIdx, liveReadyIdx);
  const abortPos = renegBlock.indexOf('webrtcPreRollBridgeRef.current?.abortPreRollOutbound()');
  const renegCallPos = renegBlock.indexOf('webrtcClientRef.current.renegotiate(');
  assert.ok(
    abortPos >= 0 && renegCallPos > abortPos,
    'webrtc.renegotiate must call abortPreRollOutbound() before renegotiate()',
  );

  const readyIdx = voiceSrc.indexOf('onReadyToListen:');
  const fallbackIdx = voiceSrc.indexOf('onFallbackNeeded:', readyIdx);
  assert.ok(readyIdx >= 0 && fallbackIdx > readyIdx);
  const readyBlock = voiceSrc.slice(readyIdx, fallbackIdx);
  const sendReadyPos = readyBlock.indexOf("sendJsonSafe({ type: 'bootstrap.audio_ready' })");
  const renegReturnPos = readyBlock.indexOf('if (renegotiated) return;');
  const commitPos = readyBlock.indexOf('bridge.commitToSender(sender)');
  assert.ok(
    sendReadyPos >= 0 && renegReturnPos > sendReadyPos && commitPos > renegReturnPos,
    'onReadyToListen must emit first-boot bootstrap.audio_ready before returning on renegotiated and skipping commitToSender',
  );
});
