import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GeminiLiveWebRtcClient,
  GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL,
} from '../src/managed-agent/gemini-live-webrtc-client';
import { WebRtcAudioPlaybackSink } from '../src/managed-agent/live-audio-output';
import {
  computeRetryBackoffDelayMs,
  dispatchWebRtcDataChannelSend,
  getFatalLiveErrorCodeForCloseCode,
  isFatalLiveErrorCode,
  isNormalWebSocketCloseCode,
  LiveTransportSupervisor,
  WebSocketReadinessTracker,
} from '../src/managed-agent/live-transport-supervisor';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockDataChannel {
  label: string;
  readyState: RTCDataChannelState = 'connecting';
  binaryType: BinaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];

  constructor(label: string) {
    this.label = label;
  }

  send(data: string) {
    if (this.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }
    this.sent.push(data);
  }

  close() {
    this.readyState = 'closed';
  }

  simulateOpen() {
    this.readyState = 'open';
    this.onopen?.();
  }

  simulateClose() {
    this.readyState = 'closed';
    this.onclose?.();
  }

  simulateError() {
    this.onerror?.();
  }
}

interface MockPcRecord {
  dc: MockDataChannel | null;
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  localDescription: RTCSessionDescriptionInit | null;
  remoteDesc: RTCSessionDescriptionInit | null;
  onconnectionstatechange: (() => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  closed: boolean;
  setStates: (conn: RTCPeerConnectionState, ice: RTCIceConnectionState) => void;
}

function createMockWebRtcEnv(hooks?: {
  onCreateOffer?: (pcIndex: number) => Promise<RTCSessionDescriptionInit>;
  onSetRemoteDescription?: (pcIndex: number, desc: RTCSessionDescriptionInit) => Promise<void>;
}) {
  const pcs: MockPcRecord[] = [];
  const factory = () => {
    const idx = pcs.length;
    const rec: MockPcRecord & Record<string, unknown> = {
      dc: null,
      connectionState: 'new',
      iceConnectionState: 'new',
      localDescription: null,
      remoteDesc: null,
      sctp: { maxMessageSize: 65_536 },
      ontrack: null,
      ondatachannel: null,
      onconnectionstatechange: null,
      oniceconnectionstatechange: null,
      closed: false,
      addTrack() {
        return {};
      },
      addTransceiver() {
        return {};
      },
      createDataChannel(label: string) {
        const ch = new MockDataChannel(label);
        rec.dc = ch;
        return ch;
      },
      async createOffer() {
        if (hooks?.onCreateOffer) {
          return hooks.onCreateOffer(idx);
        }
        return { type: 'offer' as const, sdp: `v=0\r\n#offer-${idx}\r\n` };
      },
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        rec.localDescription = desc;
      },
      async setRemoteDescription(desc: RTCSessionDescriptionInit) {
        if (hooks?.onSetRemoteDescription) {
          await hooks.onSetRemoteDescription(idx, desc);
        }
        rec.remoteDesc = desc;
      },
      close() {
        rec.closed = true;
        rec.connectionState = 'closed';
        rec.iceConnectionState = 'closed';
      },
      setStates(conn: RTCPeerConnectionState, ice: RTCIceConnectionState) {
        rec.connectionState = conn;
        rec.iceConnectionState = ice;
        rec.onconnectionstatechange?.();
      },
    };
    pcs.push(rec);
    return rec as unknown as RTCPeerConnection;
  };

  const mockStream = {
    getTracks: () => [{ kind: 'audio', enabled: true }],
  } as unknown as MediaStream;

  const mockSink = new WebRtcAudioPlaybackSink(1.0);
  mockSink.attachRemoteStream = () => undefined;

  return { pcs, factory, mockStream, mockSink };
}

test('LiveTransportSupervisor enforces ws_open and live.ready handshake timeouts on primary and fallback paths', async () => {
  const timeouts: Array<{ phase: string; timeoutMs: number; attempt: number }> = [];
  const exhausted: Array<{ attempt: number; reason: string; code?: string }> = [];

  const supervisor = new LiveTransportSupervisor({
    epoch: 1,
    wsOpenTimeoutMs: 60,
    liveReadyTimeoutMs: 60,
    maxRetries: 0,
    onHandshakeTimeout: (info) => {
      timeouts.push(info);
      supervisor.handleWebSocketDisconnect({
        code: 4008,
        reason: `timeout:${info.phase}`,
        isTimeout: true,
        errorCode: info.phase === 'ws_open' ? 'ws_open_timeout' : 'live_ready_timeout',
      });
    },
    onExhausted: (info) => exhausted.push(info),
  });

  // 1. Stalled ws_open fires within deadline and exits connecting -> error when retries exhausted
  supervisor.beginWsOpenDeadline(60);
  await sleep(95);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0]?.phase, 'ws_open');
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0]?.code, 'ws_open_timeout');

  // 2. Stalled live.ready after WS open fires live_ready deadline
  supervisor.markWsOpened({ startReadyDeadline: true, readyTimeoutMs: 60 });
  await sleep(95);
  assert.equal(timeouts.length, 2);
  assert.equal(timeouts[1]?.phase, 'live_ready');
  assert.equal(exhausted.length, 2);
  assert.equal(exhausted[1]?.code, 'live_ready_timeout');

  // 3. Fallback path live.ready deadline cancels cleanly once markLiveReady() arrives
  supervisor.beginLiveReadyDeadline(60);
  await sleep(20);
  supervisor.markLiveReady();
  await sleep(75);
  assert.equal(timeouts.length, 2, 'markLiveReady must cancel pending live.ready deadline');

  supervisor.dispose();
});

test('LiveTransportSupervisor retries abnormal WebSocket closes with bounded backoff + jitter, resets on recovery, and skips normal/fatal closes', async () => {
  // Verify exponential backoff + jitter bounds
  const d1Low = computeRetryBackoffDelayMs(1, {
    baseDelayMs: 500,
    maxDelayMs: 4_000,
    jitterRatio: 0.25,
    random: () => 0,
  });
  const d1High = computeRetryBackoffDelayMs(1, {
    baseDelayMs: 500,
    maxDelayMs: 4_000,
    jitterRatio: 0.25,
    random: () => 1,
  });
  const d3Capped = computeRetryBackoffDelayMs(5, {
    baseDelayMs: 500,
    maxDelayMs: 2_000,
    jitterRatio: 0.25,
    random: () => 1,
  });
  assert.equal(d1Low, 375);
  assert.equal(d1High, 625);
  assert.equal(d3Capped, 2_000);
  assert.equal(isNormalWebSocketCloseCode(1000), true);
  assert.equal(isNormalWebSocketCloseCode(1006), false);
  assert.equal(isFatalLiveErrorCode('gemini_api_key_required'), true);
  assert.equal(isFatalLiveErrorCode('missing_api_key'), true);
  assert.equal(isFatalLiveErrorCode('transient_upstream_reset'), false);

  const scheduled: Array<{ attempt: number; delayMs: number }> = [];
  const due: number[] = [];
  const exhausted: Array<{ attempt: number; reason: string }> = [];

  const supervisor = new LiveTransportSupervisor({
    epoch: 2,
    maxRetries: 2,
    retryBaseDelayMs: 20,
    retryMaxDelayMs: 60,
    retryJitterRatio: 0,
    onScheduleRetry: (info) => scheduled.push({ attempt: info.attempt, delayMs: info.delayMs }),
    onRetryDue: (info) => due.push(info.attempt),
    onExhausted: (info) => exhausted.push({ attempt: info.attempt, reason: info.reason }),
  });

  // 1. Transient abnormal drop -> schedules retry #1 -> recovers via markLiveReady() -> resets budget
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'Abnormal closure' }),
    'retrying',
  );
  assert.equal(supervisor.retryCount, 1);
  await sleep(40);
  assert.deepEqual(due, [1]);
  supervisor.markLiveReady();
  assert.equal(supervisor.retryCount, 0, 'markLiveReady must reset retry budget');

  // 2. Bounded retry exhaustion after maxRetries=2 abnormal drops
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'Drop 1' }),
    'retrying',
  );
  await sleep(35);
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'Drop 2' }),
    'retrying',
  );
  await sleep(60);
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'Drop 3' }),
    'exhausted',
  );
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0]?.attempt, 2);
  assert.deepEqual(due, [1, 1, 2]);
  assert.equal(scheduled.length, 3);

  // 3. Normal close (1000) skips retries
  supervisor.markLiveReady();
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1000, reason: 'Normal close' }),
    'normal_close',
  );

  // 4. Fatal live.error (gemini_api_key_required & legacy missing_api_key) skips retries
  supervisor.markFatalError('gemini_api_key_required');
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 4400, reason: 'Gemini API key required' }),
    'fatal',
  );

  const legacyMissingKeyRetries: number[] = [];
  const legacySupervisor = new LiveTransportSupervisor({
    epoch: 4,
    maxRetries: 3,
    retryBaseDelayMs: 25,
    retryJitterRatio: 0,
    onScheduleRetry: (info) => legacyMissingKeyRetries.push(info.attempt),
  });
  legacySupervisor.markFatalError('missing_api_key');
  assert.equal(
    legacySupervisor.handleWebSocketDisconnect({ code: 1011, reason: 'Missing API key' }),
    'fatal',
  );
  assert.deepEqual(
    legacyMissingKeyRetries,
    [],
    'Legacy missing_api_key fatal error must not schedule retries',
  );
  legacySupervisor.dispose();

  // 5. Disposed supervisor never fires orphan retries
  const orphanFires: number[] = [];
  const cancelled = new LiveTransportSupervisor({
    epoch: 3,
    maxRetries: 3,
    retryBaseDelayMs: 25,
    retryJitterRatio: 0,
    onRetryDue: (info) => orphanFires.push(info.attempt),
  });
  assert.equal(
    cancelled.handleWebSocketDisconnect({ code: 1006, reason: 'Cancelled mid-backoff' }),
    'retrying',
  );
  cancelled.dispose();
  await sleep(50);
  assert.deepEqual(orphanFires, [], 'Disposed supervisor must never fire orphan retry callbacks');

  supervisor.dispose();
});

test('GeminiLiveWebRtcClient reproduces [repro:webrtc-post-open-dc-close] and triggers onFallbackNeeded on post-open DC close, error, and renegotiation failure', async () => {
  const { pcs, factory, mockStream, mockSink } = createMockWebRtcEnv();
  const fallbacks: string[] = [];
  const runtimeErrors: string[] = [];

  const client = new GeminiLiveWebRtcClient({
    mediaStream: mockStream,
    audioSink: mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => fallbacks.push(reason),
    onRuntimeError: (reason) => runtimeErrors.push(reason),
    peerConnectionFactory: factory,
    connectTimeoutMs: 2_000,
  });

  await client.start();
  await client.handleAnswer({ interactionId: 'int_1', answerSdp: 'v=0\r\n' });
  pcs[0]?.dc?.simulateOpen();
  assert.equal(client.isOpen, true);

  // Post-open DataChannel close must trigger onFallbackNeeded (NOT silent drop)
  pcs[0]?.dc?.simulateClose();
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0], 'datachannel_closed_after_open');
  assert.equal(runtimeErrors.length, 0);
  assert.equal(client.sendEvent({ event_type: 'function_result', call_id: 'c1' }).status, 'channel_closed');
  client.close();

  // Post-open DataChannel error also triggers onFallbackNeeded
  const errEnv = createMockWebRtcEnv();
  const errFallbacks: string[] = [];
  const errClient = new GeminiLiveWebRtcClient({
    mediaStream: errEnv.mockStream,
    audioSink: errEnv.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => errFallbacks.push(reason),
    peerConnectionFactory: errEnv.factory,
    connectTimeoutMs: 2_000,
  });
  await errClient.start();
  await errClient.handleAnswer({ interactionId: 'int_err', answerSdp: 'v=0\r\n' });
  errEnv.pcs[0]?.dc?.simulateOpen();
  errEnv.pcs[0]?.dc?.simulateError();
  assert.deepEqual(errFallbacks, ['datachannel_error_after_open']);
  errClient.close();
  errEnv.mockSink.dispose();

  // Post-open renegotiation failure also routes to onFallbackNeeded when fallback has not yet run
  const renegEnv = createMockWebRtcEnv();
  const renegFallbacks: string[] = [];
  const renegErrors: string[] = [];
  const renegClient = new GeminiLiveWebRtcClient({
    mediaStream: renegEnv.mockStream,
    audioSink: renegEnv.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => renegFallbacks.push(reason),
    onRuntimeError: (reason) => renegErrors.push(reason),
    peerConnectionFactory: renegEnv.factory,
    connectTimeoutMs: 2_000,
  });
  await renegClient.start();
  await renegClient.handleAnswer({ interactionId: 'int_a', answerSdp: 'v=0\r\n' });
  renegEnv.pcs[0]?.dc?.simulateOpen();

  await renegClient.renegotiate({ interactionId: 'int_b' });
  renegClient.handleSignalingError('renegotiation_http_502');
  assert.equal(renegFallbacks.length, 1);
  assert.match(renegFallbacks[0]!, /signaling_error:renegotiation_http_502/);
  assert.equal(renegErrors.length, 0);

  // If a second failure happens after fallback was already signaled, it routes to onRuntimeError
  renegClient.handleSignalingError('second_failure');
  assert.equal(renegErrors.length, 1);
  assert.match(renegErrors[0]!, /signaling_error:second_failure/);
  renegClient.close();
  mockSink.dispose();
  renegEnv.mockSink.dispose();
});

test('GeminiLiveWebRtcClient handles ICE disconnected grace timer recovery, expiry, and closed peer state', async () => {
  // 1. Transient ICE disconnected recovers if connected arrives before grace timer expires
  const env1 = createMockWebRtcEnv();
  const fallbacks1: string[] = [];
  const client1 = new GeminiLiveWebRtcClient({
    mediaStream: env1.mockStream,
    audioSink: env1.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => fallbacks1.push(reason),
    peerConnectionFactory: env1.factory,
    iceDisconnectedGraceMs: 70,
  });
  await client1.start();
  await client1.handleAnswer({ interactionId: 'int_ice_1', answerSdp: 'v=0\r\n' });
  env1.pcs[0]?.dc?.simulateOpen();

  env1.pcs[0]?.setStates('disconnected', 'disconnected');
  await sleep(25);
  env1.pcs[0]?.setStates('connected', 'connected');
  await sleep(80);
  assert.equal(fallbacks1.length, 0, 'Transient ICE disconnected that recovers must not trigger fallback');

  // 2. Persistent ICE disconnected triggers fallback after grace timer expires
  env1.pcs[0]?.setStates('disconnected', 'disconnected');
  await sleep(105);
  assert.equal(fallbacks1.length, 1);
  assert.match(fallbacks1[0]!, /ice_disconnected_grace_expired/);
  client1.close();
  env1.mockSink.dispose();

  // 3. PeerConnection closed state triggers immediate fallback
  const env2 = createMockWebRtcEnv();
  const fallbacks2: string[] = [];
  const client2 = new GeminiLiveWebRtcClient({
    mediaStream: env2.mockStream,
    audioSink: env2.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (reason) => fallbacks2.push(reason),
    peerConnectionFactory: env2.factory,
  });
  await client2.start();
  await client2.handleAnswer({ interactionId: 'int_ice_2', answerSdp: 'v=0\r\n' });
  env2.pcs[0]?.dc?.simulateOpen();
  env2.pcs[0]?.setStates('closed', 'closed');
  assert.equal(fallbacks2.length, 1);
  assert.match(fallbacks2[0]!, /ice_or_connection_closed/);
  client2.close();
  env2.mockSink.dispose();
});

test('GeminiLiveWebRtcClient generation guards prevent stale handleAnswer and beginNegotiation rejections from tearing down newer peer connections', async () => {
  // 1. Stale handleAnswer rejection from gen 1 must NOT tear down gen 2
  const gen1RemoteDescDeferred: { reject?: (err: Error) => void } = {};
  const env1 = createMockWebRtcEnv({
    onSetRemoteDescription: (pcIndex) => {
      if (pcIndex === 0) {
        return new Promise<void>((_, reject) => {
          gen1RemoteDescDeferred.reject = reject;
        });
      }
      return Promise.resolve();
    },
  });
  const fallbacks1: string[] = [];
  const errors1: string[] = [];
  const client1 = new GeminiLiveWebRtcClient({
    mediaStream: env1.mockStream,
    audioSink: env1.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (r) => fallbacks1.push(r),
    onRuntimeError: (r) => errors1.push(r),
    peerConnectionFactory: env1.factory,
  });

  await client1.start();
  const staleAnswerPromise = client1.handleAnswer({
    interactionId: 'int_gen1',
    answerSdp: 'v=0\r\n',
  });

  // Renegotiate into gen 2 while gen 1 setRemoteDescription is still pending
  await client1.renegotiate({ interactionId: 'int_gen2' });
  await client1.handleAnswer({ interactionId: 'int_gen2', answerSdp: 'v=0\r\n' });
  env1.pcs[1]?.dc?.simulateOpen();
  assert.equal(client1.isOpen, true);

  // Now reject gen 1's pending setRemoteDescription
  gen1RemoteDescDeferred.reject?.(new Error('stale_answer_sdp_error'));
  await staleAnswerPromise;

  assert.equal(client1.isOpen, true, 'Stale handleAnswer rejection must not tear down active gen 2');
  assert.equal(env1.pcs[1]?.closed, false);
  assert.equal(fallbacks1.length, 0);
  assert.equal(errors1.length, 0);
  client1.close();
  env1.mockSink.dispose();

  // 2. Stale beginNegotiation (createOffer) rejection from gen 1 must NOT tear down gen 2
  const gen1OfferDeferred: { reject?: (err: Error) => void } = {};
  const env2 = createMockWebRtcEnv({
    onCreateOffer: (pcIndex) => {
      if (pcIndex === 0) {
        return new Promise<RTCSessionDescriptionInit>((_, reject) => {
          gen1OfferDeferred.reject = reject;
        });
      }
      return Promise.resolve({ type: 'offer' as const, sdp: 'v=0\r\n#gen2\r\n' });
    },
  });
  const fallbacks2: string[] = [];
  const errors2: string[] = [];
  const client2 = new GeminiLiveWebRtcClient({
    mediaStream: env2.mockStream,
    audioSink: env2.mockSink,
    sendSignaling: () => true,
    onFallbackNeeded: (r) => fallbacks2.push(r),
    onRuntimeError: (r) => errors2.push(r),
    peerConnectionFactory: env2.factory,
  });

  const staleStartPromise = client2.start();
  await client2.renegotiate({ interactionId: 'int_gen2_offer' });
  await client2.handleAnswer({ interactionId: 'int_gen2_offer', answerSdp: 'v=0\r\n' });
  env2.pcs[1]?.dc?.simulateOpen();
  assert.equal(client2.isOpen, true);

  gen1OfferDeferred.reject?.(new Error('stale_offer_error'));
  await staleStartPromise;

  assert.equal(client2.isOpen, true, 'Stale createOffer rejection must not tear down active gen 2');
  assert.equal(env2.pcs[1]?.closed, false);
  assert.equal(fallbacks2.length, 0);
  assert.equal(errors2.length, 0);
  client2.close();
  env2.mockSink.dispose();
});

test('GeminiLiveWebRtcClient.sendEvent classifies sent, deferred_renegotiating, rejected_oversized, channel_closed, and send_error and reports negotiated maxMessageSize', async () => {
  const { pcs, factory, mockStream, mockSink } = createMockWebRtcEnv();
  const signalingOut: Array<Record<string, unknown>> = [];
  const fallbacks: string[] = [];

  const client = new GeminiLiveWebRtcClient({
    mediaStream: mockStream,
    audioSink: mockSink,
    sendSignaling: (msg) => {
      signalingOut.push(msg);
      return true;
    },
    onFallbackNeeded: (reason) => fallbacks.push(reason),
    peerConnectionFactory: factory,
    connectTimeoutMs: 2_000,
  });

  // Before DataChannel opens (outside renegotiation) -> channel_closed
  assert.equal(
    client.sendEvent({ event_type: 'function_result', call_id: 'c_pre' }).status,
    'channel_closed',
  );

  await client.start();
  await client.handleAnswer({ interactionId: 'int_typed_1', answerSdp: 'v=0\r\n' });
  pcs[0]?.dc?.simulateOpen();

  // webrtc.connected includes negotiated pc.sctp.maxMessageSize
  const connectedMsg = signalingOut.find((m) => m.type === 'webrtc.connected');
  assert.equal(connectedMsg?.maxMessageSize, 65_536);
  assert.equal(client.isRenegotiating, false);

  // Healthy send -> sent
  const sentRes = client.sendEvent({
    event_type: 'function_result',
    call_id: 'c_ok',
    result: '{"ok":true}',
  });
  assert.equal(sentRes.status, 'sent');
  assert.equal(sentRes.maxBytes, 65_536);

  // Oversized payload -> rejected_oversized without triggering fallback
  const oversizedRes = client.sendEvent({
    event_type: 'function_result',
    call_id: 'c_big',
    result: 'X'.repeat(70_117),
  });
  assert.equal(oversizedRes.status, 'rejected_oversized');
  assert.ok((oversizedRes.byteLength ?? 0) > 65_536);
  assert.equal(oversizedRes.maxBytes, 65_536);
  assert.equal(fallbacks.length, 0);

  // Real dc.send() exception -> send_error
  const origSend = pcs[0]!.dc!.send.bind(pcs[0]!.dc!);
  pcs[0]!.dc!.send = () => {
    throw new Error('SCTP write failure');
  };
  const errRes = client.sendEvent({ event_type: 'input', content: [{ type: 'text', text: 'hi' }] });
  assert.equal(errRes.status, 'send_error');
  assert.match(errRes.error ?? '', /SCTP write failure/);
  pcs[0]!.dc!.send = origSend;

  // During renegotiation -> deferred_renegotiating until replacement DC opens
  await client.renegotiate({ interactionId: 'int_typed_1' });
  assert.equal(client.isRenegotiating, true);
  assert.equal(
    client.sendEvent({ event_type: 'function_result', call_id: 'c_reneg' }).status,
    'deferred_renegotiating',
  );
  assert.equal(fallbacks.length, 0);

  // Once replacement DC opens -> isRenegotiating clears and sends succeed again
  await client.handleAnswer({ interactionId: 'int_typed_1', answerSdp: 'v=0\r\n' });
  pcs[1]?.dc?.simulateOpen();
  assert.equal(client.isRenegotiating, false);
  assert.equal(
    client.sendEvent({ event_type: 'function_result', call_id: 'c_after' }).status,
    'sent',
  );
  assert.equal(fallbacks.length, 0);

  client.close();
  assert.equal(client.isRenegotiating, false);
  assert.equal(
    client.sendEvent({ event_type: 'function_result', call_id: 'c_closed' }).status,
    'channel_closed',
  );
  mockSink.dispose();
});

test('dispatchWebRtcDataChannelSend handles typed outcomes and triggers fallback/failure only on channel_closed or send_error', () => {
  const supervisor = new LiveTransportSupervisor({ epoch: 10 });
  const fallbackReasons: string[] = [];
  const failures: Array<{ code: string; message: string }> = [];
  const deferredCount: number[] = [];
  const oversizedCount: number[] = [];

  // 1. Healthy DC write returns 'sent'
  assert.equal(
    dispatchWebRtcDataChannelSend({
      sendEvent: () => ({ status: 'sent', byteLength: 42, maxBytes: 65_536 }),
      payload: { event_type: 'function_result', call_id: 'c_ok' },
      onFallback: (reason) => {
        fallbackReasons.push(reason);
        return supervisor.beginFallbackToWebSocket(reason);
      },
      onFailure: (code, message) => failures.push({ code, message }),
    }),
    'sent',
  );
  assert.equal(fallbackReasons.length, 0);
  assert.equal(failures.length, 0);

  // 2. Deferred during renegotiation must NOT trigger fallback or terminal failure
  assert.equal(
    dispatchWebRtcDataChannelSend({
      sendEvent: () => ({ status: 'deferred_renegotiating' }),
      payload: { event_type: 'function_result', call_id: 'c_reneg' },
      onDeferred: () => deferredCount.push(1),
      onFallback: (reason) => {
        fallbackReasons.push(reason);
        return supervisor.beginFallbackToWebSocket(reason);
      },
      onFailure: (code, message) => failures.push({ code, message }),
    }),
    'deferred',
  );
  assert.equal(deferredCount.length, 1);
  assert.equal(fallbackReasons.length, 0);
  assert.equal(failures.length, 0);

  // 3. Oversized payload rejection must NOT trigger fallback or terminal failure
  assert.equal(
    dispatchWebRtcDataChannelSend({
      sendEvent: () => ({ status: 'rejected_oversized', byteLength: 70_117, maxBytes: 65_536 }),
      payload: { event_type: 'function_result', call_id: 'c_big' },
      onOversized: () => oversizedCount.push(1),
      onFallback: (reason) => {
        fallbackReasons.push(reason);
        return supervisor.beginFallbackToWebSocket(reason);
      },
      onFailure: (code, message) => failures.push({ code, message }),
    }),
    'rejected_oversized',
  );
  assert.equal(oversizedCount.length, 1);
  assert.equal(fallbackReasons.length, 0);
  assert.equal(failures.length, 0);

  // 4. Unexpected closed DC write (channel_closed) triggers WebSocket fallback once
  assert.equal(
    dispatchWebRtcDataChannelSend({
      sendEvent: () => ({ status: 'channel_closed' }),
      payload: { event_type: 'function_result', call_id: 'c_drop' },
      onFallback: (reason) => {
        if (!supervisor.beginFallbackToWebSocket(reason)) return false;
        fallbackReasons.push(reason);
        return true;
      },
      onFailure: (code, message) => failures.push({ code, message }),
    }),
    'fallback',
  );
  assert.deepEqual(fallbackReasons, ['webrtc_dc_send_failed']);
  assert.equal(failures.length, 0);

  // 5. Subsequent send_error after fallback already ran reports explicit terminal failure
  assert.equal(
    dispatchWebRtcDataChannelSend({
      sendEvent: () => ({ status: 'send_error', error: 'broken_pipe' }),
      payload: { event_type: 'function_result', call_id: 'c_drop_2' },
      onFallback: (reason) => {
        if (!supervisor.beginFallbackToWebSocket(reason)) return false;
        fallbackReasons.push(reason);
        return true;
      },
      onFailure: (code, message) => failures.push({ code, message }),
    }),
    'failed',
  );
  assert.equal(fallbackReasons.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.code, 'webrtc_dc_send_failed');
  assert.equal(GEMINI_LIVE_WEBRTC_DATA_CHANNEL_LABEL, 'events');

  supervisor.dispose();
});

test('WebSocketReadinessTracker keeps startup waiters alive across transient retries and unblocks on retried open or terminal failure', async () => {
  const tracker = new WebSocketReadinessTracker();
  const attempt1 = tracker.beginAttempt();
  assert.equal(attempt1, 1);
  assert.equal(tracker.currentState, 'pending');

  const readyPromise = tracker.waitUntilReady();

  // Transient disconnect during retry must NOT settle readyPromise to false
  assert.equal(tracker.markRetrying(attempt1), true);
  assert.equal(tracker.currentState, 'pending');

  // Retry starts attempt #2; stale events for attempt #1 are ignored
  const attempt2 = tracker.beginAttempt();
  assert.equal(attempt2, 2);
  assert.equal(tracker.markOpened(attempt1), false);
  assert.equal(tracker.markRetrying(attempt1), false);
  assert.equal(tracker.currentState, 'pending');

  // Attempt #2 opens -> resolves pending and future waiters to true
  assert.equal(tracker.markOpened(attempt2), true);
  assert.equal(tracker.currentState, 'open');
  assert.equal(await readyPromise, true);
  assert.equal(await tracker.waitUntilReady(), true);

  // Terminal failure on a separate tracker unblocks waiters with false and blocks future opens
  const failedTracker = new WebSocketReadinessTracker();
  const failedAttempt = failedTracker.beginAttempt();
  const failedWait = failedTracker.waitUntilReady();
  failedTracker.markTerminalFailure();
  assert.equal(failedTracker.currentState, 'failed');
  assert.equal(await failedWait, false);
  assert.equal(await failedTracker.waitUntilReady(), false);
  assert.equal(failedTracker.markOpened(failedAttempt), false);
  assert.equal(failedTracker.beginAttempt(), failedAttempt);
});

test('LiveTransportSupervisor + WebSocketReadinessTracker early retry transitions to websocket fallback, enables live.ready deadline, and fails readiness on exhaustion', async () => {
  let transportMode: 'webrtc' | 'websocket' = 'webrtc';
  const fallbackEvents: Array<{ reason: string; from: 'webrtc'; to: 'websocket' }> = [];
  const timeouts: Array<{ phase: string; attempt: number }> = [];
  const tracker = new WebSocketReadinessTracker();
  let activeAttempt = tracker.beginAttempt();

  const supervisor = new LiveTransportSupervisor({
    epoch: 11,
    wsOpenTimeoutMs: 50,
    liveReadyTimeoutMs: 60,
    maxRetries: 1,
    retryBaseDelayMs: 20,
    retryMaxDelayMs: 40,
    retryJitterRatio: 0,
    onFallbackTransition: (info) => fallbackEvents.push(info),
    onHandshakeTimeout: (info) => {
      timeouts.push({ phase: info.phase, attempt: info.attempt });
      const outcome = supervisor.handleWebSocketDisconnect({
        code: 4008,
        reason: `timeout:${info.phase}`,
        isTimeout: true,
        errorCode: info.phase === 'ws_open' ? 'ws_open_timeout' : 'live_ready_timeout',
      });
      if (outcome === 'retrying') {
        tracker.markRetrying(activeAttempt);
      } else if (outcome !== 'ignored') {
        tracker.markTerminalFailure();
      }
    },
    onRetryDue: ({ attempt, maxRetries, reason }) => {
      if (transportMode === 'webrtc') {
        supervisor.beginFallbackToWebSocket(`ws_retry_${attempt}/${maxRetries}:${reason}`);
        transportMode = 'websocket';
      }
      activeAttempt = tracker.beginAttempt();
      supervisor.beginWsOpenDeadline(50);
    },
    onExhausted: () => {
      tracker.markTerminalFailure();
    },
  });

  const startupWait = tracker.waitUntilReady();

  // Initial 'webrtc' WS closes abnormally before mic permission resolves -> retry #1 scheduled
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'early_disconnect' }),
    'retrying',
  );
  tracker.markRetrying(activeAttempt);

  // Wait for retry #1 to fire and transition transportMode -> 'websocket'
  await sleep(40);
  assert.equal(transportMode, 'websocket');
  assert.equal(supervisor.hasFallbackTriggered, true);
  assert.equal(fallbackEvents.length, 1);

  // Retried 'websocket' socket opens -> starts live.ready deadline and satisfies startupWait
  tracker.markOpened(activeAttempt);
  supervisor.markWsOpened({ startReadyDeadline: transportMode === 'websocket', readyTimeoutMs: 60 });
  assert.equal(await startupWait, true);

  // If live.ready never arrives on the retried websocket socket, live_ready deadline fires and exhausts
  await sleep(90);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0]?.phase, 'live_ready');
  assert.equal(tracker.currentState, 'failed');
  assert.equal(await tracker.waitUntilReady(), false);

  supervisor.dispose();
});

test('LiveTransportSupervisor treats WebSocket close code 4400 as fatal immediately without scheduling retries', () => {
  const retries: number[] = [];
  const supervisor = new LiveTransportSupervisor({
    epoch: 9,
    maxRetries: 3,
    retryBaseDelayMs: 20,
    retryMaxDelayMs: 60,
    retryJitterRatio: 0,
    onScheduleRetry: ({ attempt }) => {
      retries.push(attempt);
    },
  });

  const outcome = supervisor.handleWebSocketDisconnect({
    code: 4400,
    reason: 'Gemini API key required',
  });
  assert.equal(outcome, 'fatal');
  assert.deepEqual(retries, []);
  supervisor.dispose();
});

test('LiveTransportSupervisor treats WebSocket close codes 4401 and 4403 as fatal immediately with zero retries', () => {
  assert.equal(getFatalLiveErrorCodeForCloseCode(4400), 'gemini_api_key_required');
  assert.equal(getFatalLiveErrorCodeForCloseCode(4401), 'unauthorized');
  assert.equal(getFatalLiveErrorCodeForCloseCode(4403), 'forbidden');
  assert.equal(getFatalLiveErrorCodeForCloseCode(1011), null);
  assert.equal(getFatalLiveErrorCodeForCloseCode(1000), null);

  for (const closeCode of [4401, 4403] as const) {
    const retries: number[] = [];
    const exhausted: number[] = [];
    const supervisor = new LiveTransportSupervisor({
      epoch: 9,
      maxRetries: 3,
      retryBaseDelayMs: 20,
      retryMaxDelayMs: 60,
      retryJitterRatio: 0,
      onScheduleRetry: ({ attempt }) => {
        retries.push(attempt);
      },
      onExhausted: ({ attempt }) => {
        exhausted.push(attempt);
      },
    });

    const outcome = supervisor.handleWebSocketDisconnect({
      code: closeCode,
      reason: closeCode === 4401 ? 'Unauthorized' : 'Forbidden',
    });
    assert.equal(outcome, 'fatal');
    assert.equal(supervisor.retryCount, 0);
    assert.deepEqual(retries, []);
    assert.deepEqual(exhausted, []);
    supervisor.dispose();
  }
});

test('LiveTransportSupervisor treats WebSocket close code 4409 (superseded tab) as normal close without auto-reconnecting', () => {
  assert.equal(isNormalWebSocketCloseCode(4409), true);
  const retries: number[] = [];
  const supervisor = new LiveTransportSupervisor({
    epoch: 10,
    maxRetries: 3,
    retryBaseDelayMs: 20,
    retryMaxDelayMs: 60,
    retryJitterRatio: 0,
    onScheduleRetry: ({ attempt }) => {
      retries.push(attempt);
    },
  });

  const outcome = supervisor.handleWebSocketDisconnect({
    code: 4409,
    reason: 'Superseded by a newer live voice connection for this session',
  });
  assert.equal(outcome, 'normal_close');
  assert.deepEqual(retries, []);
  supervisor.dispose();
});

test('LiveTransportSupervisor cancels pending retryTimer on fallback and handshake transitions so stale retries never fire', async () => {
  const transitions: Array<{
    name: string;
    run: (supervisor: LiveTransportSupervisor) => void;
  }> = [
    {
      name: 'beginFallbackToWebSocket',
      run: (supervisor) => {
        assert.equal(supervisor.beginFallbackToWebSocket('webrtc_failed'), true);
      },
    },
    {
      name: 'beginWsOpenDeadline',
      run: (supervisor) => {
        supervisor.beginWsOpenDeadline(200);
      },
    },
    {
      name: 'markWsOpened (startReadyDeadline: false)',
      run: (supervisor) => {
        supervisor.markWsOpened({ startReadyDeadline: false });
      },
    },
    {
      name: 'markWsOpened (default)',
      run: (supervisor) => {
        supervisor.markWsOpened({ readyTimeoutMs: 200 });
      },
    },
    {
      name: 'beginLiveReadyDeadline',
      run: (supervisor) => {
        supervisor.beginLiveReadyDeadline(200);
      },
    },
  ];

  for (const transition of transitions) {
    const retryDueEvents: number[] = [];
    const supervisor = new LiveTransportSupervisor({
      epoch: 12,
      maxRetries: 3,
      retryBaseDelayMs: 25,
      retryMaxDelayMs: 50,
      retryJitterRatio: 0,
      onRetryDue: ({ attempt }) => {
        retryDueEvents.push(attempt);
      },
    });

    assert.equal(
      supervisor.handleWebSocketDisconnect({ code: 1006, reason: `before_${transition.name}` }),
      'retrying',
    );
    assert.equal(supervisor.retryCount, 1);

    transition.run(supervisor);
    // retryAttempt must remain preserved until markLiveReady()
    assert.equal(supervisor.retryCount, 1);

    await sleep(60);
    assert.deepEqual(
      retryDueEvents,
      [],
      `${transition.name} should cancel the armed retryTimer so onRetryDue never fires`,
    );

    supervisor.dispose();
  }
});

test('LiveTransportSupervisor preserves retry budget if fallback WebSocket disconnects before markLiveReady after cancelling stale retry', async () => {
  const scheduled: number[] = [];
  const retryDue: number[] = [];
  const exhausted: Array<{ attempt: number; maxRetries: number; reason: string }> = [];

  const supervisor = new LiveTransportSupervisor({
    epoch: 13,
    maxRetries: 2,
    retryBaseDelayMs: 25,
    retryMaxDelayMs: 50,
    retryJitterRatio: 0,
    onScheduleRetry: ({ attempt }) => scheduled.push(attempt),
    onRetryDue: ({ attempt }) => retryDue.push(attempt),
    onExhausted: (info) => exhausted.push(info),
  });

  // 1. Control socket disconnects abnormally while WebRTC is still active -> arms retry #1
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'control_socket_drop' }),
    'retrying',
  );
  assert.deepEqual(scheduled, [1]);
  assert.equal(supervisor.retryCount, 1);

  // 2. WebRTC falls back and opens fallback WebSocket before retry #1 fires -> cancels stale timer
  assert.equal(supervisor.beginFallbackToWebSocket('webrtc_ice_failed'), true);
  supervisor.beginWsOpenDeadline(200);
  supervisor.markWsOpened({ readyTimeoutMs: 200 });

  // Stale retry #1 must never fire against the healthy fallback socket
  await sleep(60);
  assert.deepEqual(retryDue, []);
  assert.equal(supervisor.retryCount, 1);

  // 3. Fallback socket disconnects before markLiveReady() -> schedules retry #2 within maxRetries=2
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'fallback_socket_drop' }),
    'retrying',
  );
  assert.deepEqual(scheduled, [1, 2]);
  assert.equal(supervisor.retryCount, 2);

  await sleep(75);
  assert.deepEqual(retryDue, [2]);

  // 4. Another disconnect before markLiveReady() exhausts maxRetries=2
  assert.equal(
    supervisor.handleWebSocketDisconnect({ code: 1006, reason: 'fallback_retry_drop' }),
    'exhausted',
  );
  assert.equal(exhausted.length, 1);
  assert.deepEqual(exhausted[0], {
    attempt: 2,
    maxRetries: 2,
    reason: 'fallback_retry_drop',
  });

  supervisor.dispose();
});
