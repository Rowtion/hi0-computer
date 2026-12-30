import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { GeminiLiveTransport } from '@hi0/managed-agent';
import WebSocket from 'ws';
import {
  classifyOutboundJsonPriority,
  sendGuardedWsPayload,
} from '../src/live/live-ws-gateway.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-live-bp-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  return new Promise((resolveWait, rejectWait) => {
    const tick = () => {
      if (predicate()) {
        resolveWait();
        return;
      }
      if (Date.now() - started > timeoutMs) {
        rejectWait(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function createFakeWs(overrides?: {
  readyState?: number;
  bufferedAmount?: number;
  sendImpl?: (data: string | Buffer, optsOrCb?: unknown, cb?: (err?: Error) => void) => void;
}) {
  const sent: Array<string | Buffer> = [];
  let closeCalls = 0;
  let terminateCalls = 0;
  const ws = {
    readyState: overrides?.readyState ?? WebSocket.OPEN,
    bufferedAmount: overrides?.bufferedAmount ?? 0,
    send(data: string | Buffer, optsOrCb?: unknown, cb?: (err?: Error) => void) {
      if (overrides?.sendImpl) {
        overrides.sendImpl(data, optsOrCb, cb);
        return;
      }
      sent.push(data);
      const callback = typeof optsOrCb === 'function' ? optsOrCb : cb;
      if (typeof callback === 'function') {
        callback();
      }
    },
    close() {
      closeCalls += 1;
      ws.readyState = WebSocket.CLOSING;
    },
    terminate() {
      terminateCalls += 1;
      ws.readyState = WebSocket.CLOSED;
    },
  };
  return {
    ws,
    sent,
    get closeCalls() {
      return closeCalls;
    },
    get terminateCalls() {
      return terminateCalls;
    },
  };
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('live-ws-gateway unit tests: priority classification and guarded send teardown', () => {
  it('classifyOutboundJsonPriority marks webrtc.dc_send input.video.append as droppable and other webrtc.dc_send events as critical', () => {
    assert.equal(
      classifyOutboundJsonPriority({
        type: 'webrtc.dc_send',
        sessionId: 'sess_1',
        payload: {
          event_type: 'input.video.append',
          mime_type: 'image/jpeg',
          data: '/9j/4AAQSkZJRg==',
        },
      }),
      'droppable',
    );

    assert.equal(
      classifyOutboundJsonPriority({
        type: 'webrtc.dc_send',
        sessionId: 'sess_1',
        payload: {
          event_type: 'function_result',
          call_id: 'call_1',
          result: { ok: true },
        },
      }),
      'critical',
    );

    assert.equal(
      classifyOutboundJsonPriority({
        type: 'webrtc.dc_send',
        sessionId: 'sess_1',
        payload: {
          event_type: 'input',
          content: [{ type: 'text', text: 'hello' }],
          mode: 'queue',
        },
      }),
      'critical',
    );

    assert.equal(
      classifyOutboundJsonPriority({
        type: 'webrtc.dc_send',
        sessionId: 'sess_1',
        payload: {
          event_type: 'interaction.complete',
        },
      }),
      'critical',
    );

    // Malformed / missing payload stays critical
    assert.equal(classifyOutboundJsonPriority({ type: 'webrtc.dc_send' }), 'critical');
    assert.equal(
      classifyOutboundJsonPriority({ type: 'webrtc.dc_send', payload: null }),
      'critical',
    );
    assert.equal(
      classifyOutboundJsonPriority({ type: 'webrtc.dc_send', payload: ['input.video.append'] }),
      'critical',
    );

    // Existing audio.output and non-final live.output behavior preserved
    assert.equal(classifyOutboundJsonPriority({ type: 'audio.output', data: 'abc' }), 'droppable');
    assert.equal(
      classifyOutboundJsonPriority({ type: 'live.output', final: false, delta: 'hi' }),
      'droppable',
    );
    assert.equal(
      classifyOutboundJsonPriority({ type: 'live.output', final: true, text: 'done' }),
      'critical',
    );
  });

  it('sendGuardedWsPayload calls ws.terminate() (not ws.close), invokes onTeardown, and returns false past hardLimitBytes', () => {
    const fake = createFakeWs({ bufferedAmount: 2 * 1024 * 1024 + 1 });
    let teardownCalls = 0;

    const ok = sendGuardedWsPayload(fake.ws as unknown as WebSocket, '{"type":"ping"}', {
      priority: 'critical',
      softLimitBytes: 256 * 1024,
      hardLimitBytes: 2 * 1024 * 1024,
      sessionId: 'sess_hard_limit',
      isCleanedUp: () => false,
      onTeardown: () => {
        teardownCalls += 1;
      },
    });

    assert.equal(ok, false);
    assert.equal(fake.terminateCalls, 1, 'must call ws.terminate() past hardLimitBytes');
    assert.equal(fake.closeCalls, 0, 'must NOT call ws.close() past hardLimitBytes');
    assert.equal(
      fake.ws.readyState,
      WebSocket.CLOSED,
      'terminated socket must not remain in CLOSING state',
    );
    assert.equal(teardownCalls, 1, 'must invoke onTeardown() past hardLimitBytes');
    assert.equal(fake.sent.length, 0);
  });

  it('sendGuardedWsPayload drops droppable frames past softLimitBytes without teardown while delivering critical frames', () => {
    const fake = createFakeWs({ bufferedAmount: 300 * 1024 });
    let teardownCalls = 0;

    const videoSent = sendGuardedWsPayload(
      fake.ws as unknown as WebSocket,
      JSON.stringify({
        type: 'webrtc.dc_send',
        payload: { event_type: 'input.video.append', data: 'abc' },
      }),
      {
        priority: 'droppable',
        softLimitBytes: 256 * 1024,
        hardLimitBytes: 2 * 1024 * 1024,
        sessionId: 'sess_soft_limit',
        isCleanedUp: () => false,
        onTeardown: () => {
          teardownCalls += 1;
        },
      },
    );

    assert.equal(videoSent, false);
    assert.equal(fake.terminateCalls, 0);
    assert.equal(fake.closeCalls, 0);
    assert.equal(teardownCalls, 0);
    assert.equal(fake.sent.length, 0);

    const criticalSent = sendGuardedWsPayload(
      fake.ws as unknown as WebSocket,
      JSON.stringify({
        type: 'webrtc.dc_send',
        payload: { event_type: 'function_result', call_id: 'c1', result: { ok: true } },
      }),
      {
        priority: 'critical',
        softLimitBytes: 256 * 1024,
        hardLimitBytes: 2 * 1024 * 1024,
        sessionId: 'sess_soft_limit',
        isCleanedUp: () => false,
        onTeardown: () => {
          teardownCalls += 1;
        },
      },
    );

    assert.equal(criticalSent, true);
    assert.equal(teardownCalls, 0);
    assert.equal(fake.sent.length, 1);
  });
});

describe('WebRTC backpressure shedding and send status propagation integration tests', () => {
  it('sheds WebRTC input.video.append frames past softLimitBytes without disconnecting or suspending the bridge, and resumes once congestion clears', async () => {
    const baseDir = makeTempDir('rtc-video-shed-data');
    const workspaceDir = makeTempDir('rtc-video-shed-ws');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeWebRtcVideoShedKey01',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      setActive: true,
    });

    // Provide a deterministic stage frame so visionStreamer emits input.video.append frames
    let frameCounter = 0;
    const origGetSnapshot = hub.managedAgentHost.getLiveExecutionSnapshot.bind(hub.managedAgentHost);
    hub.managedAgentHost.getLiveExecutionSnapshot = async (sessionId, options) => {
      const base = await origGetSnapshot(sessionId, options);
      if (!options?.includeStageFrame) return base;
      frameCounter += 1;
      const frameBytes = Buffer.alloc(64, frameCounter % 255);
      return {
        ...(base ?? {
          sessionId,
          isRunning: false,
          recentMessages: [],
        }),
        stageFrame: {
          data: frameBytes.toString('base64'),
          mimeType: 'image/jpeg',
          width: 320,
          height: 180,
          timestamp: Date.now(),
        },
      };
    };

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;
    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      heartbeatIntervalMs: 0,
      stageVisionIntervalMs: 40,
      wsBackpressureSoftBytes: 1_024,
      wsBackpressureHardBytes: 8_192,
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'int_video_shed_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    // Deterministically control server-side bufferedAmount
    let simulatedServerBufferedBytes = 2_048; // Above softLimit (1024), below hardLimit (8192)
    const originalBufferedDescriptor = Object.getOwnPropertyDescriptor(
      WebSocket.prototype,
      'bufferedAmount',
    )!;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get(this: WebSocket & { _isServer?: boolean }) {
        if (this._isServer) {
          return simulatedServerBufferedBytes;
        }
        return originalBufferedDescriptor.get?.call(this) ?? 0;
      },
    });
    closers.push(async () => {
      Object.defineProperty(WebSocket.prototype, 'bufferedAmount', originalBufferedDescriptor);
    });

    const clientMsgs: Record<string, unknown>[] = [];
    let clientClosed = false;
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    clientWs.on('close', () => {
      clientClosed = true;
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    // Complete WebRTC handshake while bufferedAmount > softLimitBytes
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=offer-shed-1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer' && m.handshakeEpoch === 1),
      2_500,
      'webrtc.answer delivered above soft limit',
    );
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 1,
        interactionId: 'int_video_shed_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'live.ready'),
      2_500,
      'live.ready delivered above soft limit',
    );

    // Wait for visionStreamer to poll at least one frame while congested
    await waitForCondition(() => frameCounter >= 2, 2_000, 'visionStreamer polled frames');

    const videoMsgsWhileCongested = clientMsgs.filter(
      (m) =>
        m.type === 'webrtc.dc_send' &&
        (m.payload as Record<string, unknown>)?.event_type === 'input.video.append',
    );
    assert.equal(
      videoMsgsWhileCongested.length,
      0,
      'input.video.append frames must be dropped while bufferedAmount > softLimitBytes',
    );
    assert.equal(clientClosed, false, 'WebSocket session must remain connected during video shedding');

    // Critical input frame must still be delivered immediately (proving bridge was NOT suspended!)
    clientWs.send(
      JSON.stringify({
        type: 'text.input',
        text: 'Voice call continues during congestion',
      }),
    );
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) =>
            m.type === 'webrtc.dc_send' &&
            (m.payload as Record<string, unknown>)?.event_type === 'input' &&
            (((m.payload as Record<string, unknown>).content as Array<{ text?: string }>)?.[0]
              ?.text ?? '') === 'Voice call continues during congestion',
        ),
      2_500,
      'critical webrtc.dc_send input delivered during congestion without bridge suspension',
    );

    // Clear congestion -> subsequent video frames resume flowing without renegotiation
    simulatedServerBufferedBytes = 0;
    await waitForCondition(
      () =>
        clientMsgs.some(
          (m) =>
            m.type === 'webrtc.dc_send' &&
            (m.payload as Record<string, unknown>)?.event_type === 'input.video.append',
        ),
      2_500,
      'input.video.append resumed after congestion cleared',
    );
    assert.equal(clientClosed, false);
  });

  it('retains function_result and input events in pendingWebRtcEvents and suspends bridge when sendClientJson returns false in both sendOrQueueWebRtcPayload and flushWebRtcRenegotiationQueue', async () => {
    const transport = new GeminiLiveTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeQueueRetentionKey01',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      model: 'gemini-live-1',
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'int_queue_retain_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    closers.push(() => transport.detach());

    const prepared = await transport.prepareWebRtcInteraction(
      {
        sessionId: 'sess_queue_retain',
        inputSampleRateHz: 16_000,
        outputSampleRateHz: 24_000,
        voiceName: 'Aoede',
      },
      () => ({
        sessionId: 'sess_queue_retain',
        isRunning: false,
        recentMessages: [],
      }),
    );
    await transport.exchangeWebRtcOffer(
      'v=0\r\ns=offer-retain\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      prepared.interactionId,
      { handshakeEpoch: 1 },
    );

    // Helper mirroring live-session-controller's attachWebRtcDataChannelBridge callback
    const attachBridgeWithSocket = (
      fake: ReturnType<typeof createFakeWs>,
      handshakeEpoch: number,
      emitReady: boolean,
    ) => {
      transport.attachWebRtcDataChannelBridge(
        (payload) =>
          sendGuardedWsPayload(
            fake.ws as unknown as WebSocket,
            JSON.stringify({
              type: 'webrtc.dc_send',
              sessionId: 'sess_queue_retain',
              payload,
            }),
            {
              priority: classifyOutboundJsonPriority({
                type: 'webrtc.dc_send',
                sessionId: 'sess_queue_retain',
                payload,
              }),
              softLimitBytes: 256 * 1024,
              hardLimitBytes: 2 * 1024 * 1024,
              sessionId: 'sess_queue_retain',
              isCleanedUp: () => false,
              onTeardown: () => undefined,
            },
          ),
        { emitReady, handshakeEpoch, maxMessageSize: 65_536 },
      );
    };

    // 1. Attach bridge with a socket whose send fails synchronously (returns false from sendGuardedWsPayload)
    const failingWs1 = createFakeWs({
      sendImpl: () => {
        throw new Error('EPIPE simulated relay failure');
      },
    });
    attachBridgeWithSocket(failingWs1, 1, true);
    assert.equal(transport.connected, true);

    // Trigger a function_call -> produces function_result via sendOrQueueWebRtcPayload ->
    // sender returns false -> bridge suspends & function_result is queued in pendingWebRtcEvents
    transport.handleExternalUpstreamEvent(
      {
        event_type: 'function_call',
        call_id: 'call_retain_1',
        name: 'get_current_time',
        arguments: {},
      },
      { handshakeEpoch: 1, interactionId: prepared.interactionId },
    );
    await waitForCondition(
      () => !transport.connected,
      2_000,
      'bridge suspended after sendClientJson returned false on function_result',
    );
    assert.equal(
      transport.connected,
      false,
      'bridge must be suspended after sendClientJson returns false on function_result',
    );

    // Send a mid-session input while suspended -> also queued in pendingWebRtcEvents
    const inputQueued = transport.sendMidSessionInput('Important follow-up input', 'queue');
    assert.equal(inputQueued, true, 'input must be queued while bridge is suspended');

    // 2. Re-attach bridge with a socket that STILL fails during flushWebRtcRenegotiationQueue:
    //    must retain BOTH events (NOT shift/drop them) and re-suspend the bridge!
    const failingWs2 = createFakeWs({
      sendImpl: () => {
        throw new Error('EPIPE during renegotiation flush');
      },
    });
    attachBridgeWithSocket(failingWs2, 2, false);
    assert.equal(
      transport.connected,
      false,
      'flushWebRtcRenegotiationQueue must suspend bridge when sendClientJson returns false',
    );
    assert.equal(failingWs2.sent.length, 0);

    // 3. Re-attach bridge with a healthy socket -> both retained events flush in FIFO order!
    const healthyWs = createFakeWs();
    attachBridgeWithSocket(healthyWs, 3, false);
    assert.equal(transport.connected, true);

    const flushedPayloads = healthyWs.sent.map(
      (raw) =>
        (JSON.parse(String(raw)) as { payload: Record<string, unknown> }).payload,
    );
    assert.equal(
      flushedPayloads.length,
      2,
      'both function_result and input must be retained and flushed after recovery',
    );
    assert.equal(flushedPayloads[0]?.event_type, 'function_result');
    assert.equal(flushedPayloads[0]?.call_id, 'call_retain_1');
    assert.equal(flushedPayloads[1]?.event_type, 'input');
    assert.deepEqual(flushedPayloads[1]?.content, [
      { type: 'text', text: 'Important follow-up input' },
    ]);
  });

  it('teardownClient forcibly terminates CLOSING sockets instead of leaving them lingering after bridge unregistration', async () => {
    const baseDir = makeTempDir('teardown-closing-data');
    const workspaceDir = makeTempDir('teardown-closing-ws');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeTeardownClosingKey01',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      setActive: true,
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;
    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      heartbeatIntervalMs: 0,
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'int_teardown_closing_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    // Spy on server-side WebSocket.prototype.terminate and simulate a socket stuck in CLOSING
    let serverTerminateCount = 0;
    let forceServerClosing = false;
    const origTerminate = WebSocket.prototype.terminate;
    const origReadyStateDesc = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'readyState')!;
    WebSocket.prototype.terminate = function (this: WebSocket & { _isServer?: boolean }) {
      if (this._isServer) {
        serverTerminateCount += 1;
      }
      return origTerminate.call(this);
    };
    Object.defineProperty(WebSocket.prototype, 'readyState', {
      configurable: true,
      get(this: WebSocket & { _isServer?: boolean }) {
        if (this._isServer && forceServerClosing) {
          return WebSocket.CLOSING;
        }
        return origReadyStateDesc.get?.call(this) ?? WebSocket.CLOSED;
      },
    });
    closers.push(async () => {
      WebSocket.prototype.terminate = origTerminate;
      Object.defineProperty(WebSocket.prototype, 'readyState', origReadyStateDesc);
    });

    const clientMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=offer-closing\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      2_500,
      'webrtc.answer before closing teardown',
    );

    // Put server socket in CLOSING and trigger controller close (invokes teardownClient)
    forceServerClosing = true;
    await ctrl.close();

    assert.ok(
      serverTerminateCount >= 1,
      `expected teardownClient to call terminate() on CLOSING socket, got ${serverTerminateCount}`,
    );
  });

  it('live-session-controller attachWebRtcDataChannelBridge callback propagates sendClientJson false on video shed and hard-limit failure', async () => {
    const baseDir = makeTempDir('rtc-sender-status-data');
    const workspaceDir = makeTempDir('rtc-sender-status-ws');

    const hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      workspaceDir,
      initialControlLocked: false,
      hostBrowser: null,
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyFakeSenderStatusKey01',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      setActive: true,
    });

    // Capture the real sender callback passed by live-session-controller to attachWebRtcDataChannelBridge
    let capturedSender: ((payload: Record<string, unknown>) => boolean) | null = null;
    const origAttach = GeminiLiveTransport.prototype.attachWebRtcDataChannelBridge;
    GeminiLiveTransport.prototype.attachWebRtcDataChannelBridge = function (sender, options) {
      capturedSender = sender;
      return origAttach.call(this, sender, options);
    };
    closers.push(async () => {
      GeminiLiveTransport.prototype.attachWebRtcDataChannelBridge = origAttach;
    });

    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', resolve));
    const port = (testHttp.address() as AddressInfo).port;
    const ctrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => port,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      heartbeatIntervalMs: 0,
      wsBackpressureSoftBytes: 1_024,
      wsBackpressureHardBytes: 8_192,
      fetchImpl: (async (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.endsWith(':webrtc')) {
          return new Response(
            JSON.stringify({
              answer_sdp: 'v=0\r\ns=google-gemini-live\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'int_sender_status_1', status: 'idle' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    testHttp.on('upgrade', (req, socket, head) => {
      ctrl.handleUpgrade(req, socket, head, new URL(req.url ?? '/', `http://127.0.0.1:${port}`));
    });
    closers.push(async () => {
      await ctrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    let simulatedServerBufferedBytes = 0;
    const originalBufferedDescriptor = Object.getOwnPropertyDescriptor(
      WebSocket.prototype,
      'bufferedAmount',
    )!;
    Object.defineProperty(WebSocket.prototype, 'bufferedAmount', {
      configurable: true,
      get(this: WebSocket & { _isServer?: boolean }) {
        if (this._isServer) {
          return simulatedServerBufferedBytes;
        }
        return originalBufferedDescriptor.get?.call(this) ?? 0;
      },
    });
    closers.push(async () => {
      Object.defineProperty(WebSocket.prototype, 'bufferedAmount', originalBufferedDescriptor);
    });

    const clientMsgs: Record<string, unknown>[] = [];
    let closeCode = -1;
    const clientWs = new WebSocket(
      `ws://127.0.0.1:${port}/api/managed/live?transport=webrtc&model=gemini-live-1&voice=Aoede`,
      { headers: { Origin: `http://127.0.0.1:${port}` } },
    );
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (data, isBinary) => {
      if (isBinary) return;
      clientMsgs.push(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
    });
    clientWs.on('close', (code) => {
      closeCode = code;
    });
    await new Promise<void>((resolve) => clientWs.once('open', resolve));

    clientWs.send(
      JSON.stringify({
        type: 'webrtc.offer',
        handshakeEpoch: 1,
        offerSdp: 'v=0\r\ns=offer-sender-status\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
      }),
    );
    await waitForCondition(
      () => clientMsgs.some((m) => m.type === 'webrtc.answer'),
      2_500,
      'webrtc.answer',
    );
    clientWs.send(
      JSON.stringify({
        type: 'webrtc.connected',
        handshakeEpoch: 1,
        interactionId: 'int_sender_status_1',
        maxMessageSize: 65_536,
      }),
    );
    await waitForCondition(() => capturedSender !== null, 2_500, 'attachWebRtcDataChannelBridge called');

    // Above soft limit: video frame returns false (shed), critical input returns true
    simulatedServerBufferedBytes = 2_048;
    assert.equal(
      capturedSender!({
        event_type: 'input.video.append',
        mime_type: 'image/jpeg',
        data: '/9j/4AAQSkZJRg==',
      }),
      false,
      'sender must return false when input.video.append is shed past softLimitBytes',
    );
    assert.equal(
      capturedSender!({
        event_type: 'input',
        content: [{ type: 'text', text: 'critical passes soft limit' }],
        mode: 'queue',
      }),
      true,
      'sender must return true for critical input below hardLimitBytes',
    );

    // Above hard limit: critical function_result returns false and terminates socket (1006)
    simulatedServerBufferedBytes = 16_384;
    assert.equal(
      capturedSender!({
        event_type: 'function_result',
        call_id: 'call_hard_1',
        name: 'test_tool',
        is_error: false,
        result: '{}',
      }),
      false,
      'sender must return false when sendClientJson fails past hardLimitBytes',
    );
    await waitForCondition(() => closeCode === 1006, 2_000, 'client socket terminated with 1006');
    assert.equal(closeCode, 1006);
  });
});
