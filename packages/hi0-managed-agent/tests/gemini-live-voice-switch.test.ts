import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { after, describe, it } from 'node:test';
import {
  BOOTSTRAP_IDENTITY_TOOL,
  buildLiveVoiceSystemInstruction,
  GeminiLiveDuplexTransport,
  type ManagedDuplexAudioEvent,
} from '../src/index.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface MockWsPeer {
  readonly url: string;
  sendJson(payload: Record<string, unknown>, asBinary?: boolean): void;
  close(code?: number, reason?: string): void;
}

interface MockWsServer {
  readonly baseUrl: string;
  close(): Promise<void>;
}

function encodeServerWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  if (len < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
    return Buffer.concat([header, payload]);
  }
  if (len < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

async function startMockWsServer(
  onConnect: (
    peer: MockWsPeer,
    hooks: {
      onJson: (fn: (msg: Record<string, unknown>) => void) => void;
      onClose: (fn: () => void) => void;
    },
  ) => void,
): Promise<MockWsServer> {
  const sockets = new Set<Duplex>();
  const server = createServer((_req, res) => {
    res.writeHead(426);
    res.end('Upgrade Required');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));

    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    const jsonListeners: Array<(msg: Record<string, unknown>) => void> = [];
    const closeListeners: Array<() => void> = [];
    let rxBuf = Buffer.alloc(0);
    let fragParts: Buffer[] = [];
    let fragOpcode = 0;

    const peer: MockWsPeer = {
      url: req.url ?? '/',
      sendJson(payload, asBinary = true) {
        if (socket.destroyed) return;
        const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
        socket.write(encodeServerWsFrame(asBinary ? 0x02 : 0x01, bytes));
      },
      close(code = 1000, reason = '') {
        if (socket.destroyed) return;
        const reasonBytes = Buffer.from(reason, 'utf8');
        const payload = Buffer.alloc(2 + reasonBytes.length);
        payload.writeUInt16BE(code, 0);
        reasonBytes.copy(payload, 2);
        socket.write(encodeServerWsFrame(0x08, payload));
        socket.end();
      },
    };

    onConnect(peer, {
      onJson: (fn) => jsonListeners.push(fn),
      onClose: (fn) => closeListeners.push(fn),
    });

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      while (rxBuf.length >= 2) {
        const first = rxBuf[0]!;
        const second = rxBuf[1]!;
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = Number(rxBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskBytes = masked ? 4 : 0;
        if (rxBuf.length < offset + maskBytes + payloadLen) return;

        let payload = rxBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
        if (masked) {
          const mask = rxBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i]! ^ mask[i % 4]!;
          }
          payload = unmasked;
        }

        rxBuf = rxBuf.subarray(offset + maskBytes + payloadLen);

        if (opcode === 0x08) {
          for (const fn of closeListeners) fn();
          socket.end();
          return;
        }
        if (opcode === 0x09) {
          socket.write(encodeServerWsFrame(0x0a, payload));
          continue;
        }
        if (opcode === 0x01 || opcode === 0x02) {
          if (!fin) {
            fragOpcode = opcode;
            fragParts = [Buffer.from(payload)];
            continue;
          }
          try {
            const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
            for (const fn of jsonListeners) fn(parsed);
          } catch {
            // Ignore non-JSON test frames
          }
        } else if (opcode === 0x00 && fragOpcode !== 0) {
          fragParts.push(Buffer.from(payload));
          if (fin) {
            const fullPayload = Buffer.concat(fragParts);
            fragParts = [];
            fragOpcode = 0;
            try {
              const parsed = JSON.parse(fullPayload.toString('utf8')) as Record<string, unknown>;
              for (const fn of jsonListeners) fn(parsed);
            } catch {
              // Ignore non-JSON test frames
            }
          }
        }
      }
    });

    socket.on('close', () => {
      for (const fn of closeListeners) fn();
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1beta`,
    async close() {
      for (const sock of sockets) {
        (sock as Socket).destroy();
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition: ${label}`);
}

function hasBootstrapIdentityTool(createMsg: Record<string, unknown>): boolean {
  const tools = createMsg.tools;
  if (!Array.isArray(tools)) return false;
  return tools.some(
    (tool) =>
      tool &&
      typeof tool === 'object' &&
      (tool as { name?: unknown }).name === BOOTSTRAP_IDENTITY_TOOL.name,
  );
}

describe('GeminiLiveTransport WebSocket switchVoice lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanups.reverse()) {
      await fn();
    }
  });

  it('emits audio.ready after WebSocket switchVoice and skips intermediate audio.ready when coalescing a queued voice', async () => {
    let connIndex = 0;
    let releaseSecondHandshake: (() => void) | null = null;
    const seenVoices: string[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      connIndex += 1;
      const idx = connIndex;
      hooks.onJson((msg) => {
        if (msg.event_type !== 'interaction.create') return;
        const speechCfg = (
          msg.generation_config as { speech_config?: Array<{ voice?: string }> } | undefined
        )?.speech_config?.[0];
        if (speechCfg?.voice) seenVoices.push(speechCfg.voice);
        const sendCreated = () =>
          peer.sendJson({ interaction_id: `v1_sw_${idx}`, event_type: 'interaction.created' });
        if (idx === 2) {
          releaseSecondHandshake = sendCreated;
        } else {
          sendCreated();
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeVoiceReadyKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_ready', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_ready', isRunning: false, recentMessages: [] }),
    );
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);

    // Start switching to Puck; while Puck's handshake is in flight, queue Kore.
    const firstSwitchPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => releaseSecondHandshake !== null, 2_000, 'second handshake pending');

    const queuedAccepted = await transport.switchVoice('Kore', { announce: false });
    assert.equal(queuedAccepted, true);
    // No intermediate audio.ready should have fired yet.
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);

    releaseSecondHandshake!();
    const ok = await firstSwitchPromise;
    assert.equal(ok, true);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.currentVoiceName, 'Kore');
    assert.deepEqual(seenVoices, ['Aoede', 'Puck', 'Kore']);

    // Exactly one additional audio.ready emitted for the final settled voice.
    const readyEvents = events.filter((e) => e.type === 'audio.ready');
    assert.equal(readyEvents.length, 2);
    if (readyEvents[1]?.type === 'audio.ready') {
      assert.equal(readyEvents[1].sessionId, 'msess_sw_ready');
      assert.equal(readyEvents[1].transportId, transport.id);
      assert.ok(readyEvents[1].sampleRateHz > 0);
      assert.ok(readyEvents[1].timestamp > 0);
    }
  });

  it('drains concurrent exitBootstrapMode() after WebSocket switchVoice completes', async () => {
    let connIndex = 0;
    let releaseSwitchHandshake: (() => void) | null = null;
    const seenCreates: Record<string, unknown>[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      connIndex += 1;
      const idx = connIndex;
      hooks.onJson((msg) => {
        if (msg.event_type !== 'interaction.create') return;
        seenCreates.push(msg);
        const sendCreated = () =>
          peer.sendJson({ interaction_id: `v1_boot_sw_${idx}`, event_type: 'interaction.created' });
        if (idx === 2) {
          releaseSwitchHandshake = sendCreated;
        } else {
          sendCreated();
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      bootstrapMode: true,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBootSwitchKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_boot_sw', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_boot_sw', isRunning: false, recentMessages: [] }),
    );
    assert.equal(seenCreates.length, 1);
    assert.equal(hasBootstrapIdentityTool(seenCreates[0]!), true);

    // Start WebSocket voice switch while still in bootstrap mode (handshake captures bootstrapMode=true).
    const switchPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => releaseSwitchHandshake !== null, 2_000, 'voice switch handshake in flight');

    // Call exitBootstrapMode() concurrently while switchVoice holds lifecycleState === 'reconnecting'.
    const exitDeferred = await transport.exitBootstrapMode();
    assert.equal(exitDeferred, true);
    assert.equal(seenCreates.length, 2);
    assert.equal(hasBootstrapIdentityTool(seenCreates[1]!), true);

    // Finish the voice switch handshake; switchVoice must emit audio.ready and drain the pending bootstrap exit swap.
    releaseSwitchHandshake!();
    const switched = await switchPromise;
    assert.equal(switched, true);

    await waitForCondition(
      () => seenCreates.length >= 3,
      2_000,
      'pending bootstrap exit swap drained after switchVoice',
    );
    assert.equal(hasBootstrapIdentityTool(seenCreates[2]!), false);
    assert.ok(
      String(seenCreates[2]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction(transport.modelId),
      ),
    );
    assert.ok(events.filter((e) => e.type === 'audio.ready').length >= 2);
  });

  it('recovers from transient upstream errors via bounded exponential backoff and emits audio.ready', async () => {
    const attemptTimestamps: number[] = [];
    let wsAttempts = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_backoff_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      attemptTimestamps.push(Date.now());
      if (wsAttempts <= 3) {
        peer.close(1011, 'Transient upstream overload');
        return;
      }
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          peer.sendJson({ interaction_id: 'v1_backoff_ok', event_type: 'interaction.created' });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 3,
      maxReconnectElapsedMs: 5_000,
      reconnectBaseDelayMs: 60,
      reconnectMaxDelayMs: 300,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBackoffKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_backoff', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_backoff', isRunning: false, recentMessages: [] }),
    );

    const switchStartedAt = Date.now();
    const ok = await transport.switchVoice('Puck', { announce: false });
    assert.equal(ok, true);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.currentVoiceName, 'Puck');
    assert.equal(attemptTimestamps.length, 3);
    // Attempt 1 runs immediately; attempts 2 and 3 observe exponential backoff (120ms and 240ms with jitter=0).
    assert.ok(attemptTimestamps[0]! - switchStartedAt < 250, 'attempt 1 should run immediately');
    assert.ok(attemptTimestamps[1]! - attemptTimestamps[0]! >= 90, 'attempt 2 should wait for backoff');
    assert.ok(attemptTimestamps[2]! - attemptTimestamps[1]! >= 180, 'attempt 3 should wait for exponential backoff');
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 0);
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 2);
  });

  it('stops retrying immediately on non-retryable errors during WebSocket switchVoice', async () => {
    let wsAttempts = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_nonretry_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      peer.close(1008, 'API key not valid. Please pass a valid API key.');
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 4,
      reconnectBaseDelayMs: 100,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeNonRetryKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_nonretry', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_nonretry', isRunning: false, recentMessages: [] }),
    );

    const ok = await transport.switchVoice('Puck', { announce: false });
    assert.equal(ok, false);
    assert.equal(wsAttempts, 2, 'must not retry after a non-retryable auth error');
    assert.equal(transport.state, 'closed');
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 1);
    const closed = events.filter((e) => e.type === 'audio.closed');
    assert.equal(closed.length, 1);
    if (closed[0]?.type === 'audio.closed') {
      assert.equal(closed[0].closeKind, 'abnormal');
      assert.equal(closed[0].code, 1011);
    }
  });

  it('exits cleanly without emitting audio.error or audio.ready when detach() interrupts switchVoice backoff', async () => {
    let wsAttempts = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_detach_sw_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      peer.close(1011, 'Transient upstream error');
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 3,
      maxReconnectElapsedMs: 10_000,
      reconnectBaseDelayMs: 2_000,
      reconnectMaxDelayMs: 4_000,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeDetachBackoffKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_detach_wait', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_detach_wait', isRunning: false, recentMessages: [] }),
    );
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);

    const switchPromise = transport.switchVoice('Puck', { announce: false });
    await waitForCondition(() => wsAttempts >= 2, 2_000, 'first voice switch attempt failed and entered backoff');
    await new Promise((r) => setTimeout(r, 30));

    const detachStartedAt = Date.now();
    await transport.detach();
    const ok = await switchPromise;
    assert.equal(ok, false);
    assert.ok(Date.now() - detachStartedAt < 1_000, 'detach should interrupt backoff wait immediately');
    assert.equal(transport.state, 'closed');
    assert.equal(events.filter((e) => e.type === 'audio.error').length, 0);
    assert.equal(events.filter((e) => e.type === 'audio.ready').length, 1);
  });

  it('stops retrying when maxReconnectElapsedMs time budget is exhausted during WebSocket switchVoice', async () => {
    let wsAttempts = 0;

    const mockServer = await startMockWsServer((peer, hooks) => {
      wsAttempts += 1;
      if (wsAttempts === 1) {
        hooks.onJson((msg) => {
          if (msg.event_type === 'interaction.create') {
            peer.sendJson({ interaction_id: 'v1_budget_1', event_type: 'interaction.created' });
          }
        });
        return;
      }
      // Keep the socket open without sending interaction.created so the handshake consumes the remaining budget.
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveDuplexTransport({
      maxReconnectAttempts: 4,
      maxReconnectElapsedMs: 150,
      reconnectBaseDelayMs: 40,
      reconnectJitterRatio: 0,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeBudgetKey',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach(
      { sessionId: 'msess_sw_budget', voiceName: 'Aoede' },
      () => ({ sessionId: 'msess_sw_budget', isRunning: false, recentMessages: [] }),
    );

    const startedAt = Date.now();
    const ok = await transport.switchVoice('Puck', { announce: false });
    assert.equal(ok, false);
    assert.equal(wsAttempts, 2, 'budget exhaustion should stop after attempt 1 consumes the handshake budget');
    assert.ok(Date.now() - startedAt < 1_000, 'handshake timeout should be bounded by maxReconnectElapsedMs');
    assert.equal(transport.state, 'closed');
    const errors = events.filter((e) => e.type === 'audio.error');
    assert.equal(errors.length, 1);
    const closed = events.filter((e) => e.type === 'audio.closed');
    assert.equal(closed.length, 1);
    if (closed[0]?.type === 'audio.closed') {
      assert.equal(closed[0].closeKind, 'abnormal');
      assert.equal(closed[0].code, 1011);
    }
  });
});
