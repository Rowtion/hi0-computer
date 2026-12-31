import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import {
  BOOTSTRAP_IDENTITY_TOOL,
  buildBootstrapSystemInstruction,
  buildLiveVoiceSystemInstruction,
  GeminiLiveTransport,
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
        if (rxBuf.length < offset + maskBytes + payloadLen) {
          return;
        }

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
          try {
            const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
            for (const fn of jsonListeners) fn(parsed);
          } catch {
            // Ignore non-JSON test frames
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
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition: ${description}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('GeminiLiveTransport WebSocket bootstrap exit retry and backoff', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  after(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        await fn?.();
      } catch {
        // Ignore teardown errors in test cleanup
      }
    }
  });

  it('re-arms WebSocket bootstrap exit swap after transient failure, skips active speech, and promotes desktop session on next idle turn', async () => {
    const seenCreates: Record<string, unknown>[] = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          if (seenCreates.length === 2) {
            // Simulate transient upstream failure on the first bootstrap exit attempt
            peer.close(1011, 'transient_503');
            return;
          }
          peer.sendJson({
            event_type: 'interaction.created',
            interaction_id: `int_ws_retry_${seenCreates.length}`,
          });
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWsBootRetryTest',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const events: ManagedDuplexAudioEvent[] = [];
    transport.subscribe((ev) => events.push(ev));

    await transport.attach({ sessionId: 'ws_boot_retry_1', voiceName: 'Aoede' }, () => ({
      sessionId: 'ws_boot_retry_1',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(seenCreates.length, 1);
    assert.equal(transport.currentInteractionId, 'int_ws_retry_1');
    assert.ok(
      String(seenCreates[0]!.system_instruction).startsWith(buildBootstrapSystemInstruction('en')),
    );

    // First bootstrap exit swap fails -> active socket stays open and retry is armed
    const firstExit = await transport.exitBootstrapMode();
    assert.equal(firstExit, false);
    assert.equal(transport.state, 'connected');
    assert.equal(transport.connected, true);
    assert.equal(transport.currentInteractionId, 'int_ws_retry_1');
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);
    assert.equal(seenCreates.length, 2);

    // Active speech must NOT trigger a retry
    peers[0]!.sendJson({
      event_type: 'output.audio.start',
      mime_type: 'audio/pcm;rate=24000',
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenCreates.length, 2, 'must not retry while assistant is actively speaking');

    // Next idle turn boundary (output.audio.stop) automatically retries and promotes desktop session
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitForCondition(
      () => transport.currentInteractionId === 'int_ws_retry_3',
      1_500,
      'WebSocket bootstrap exit retry promoted desktop session at next idle turn',
    );
    assert.equal(seenCreates.length, 3);
    assert.equal(events.some((e) => e.type === 'audio.closed'), false);

    const promotedTools = Array.isArray(seenCreates[2]!.tools)
      ? (seenCreates[2]!.tools as Array<{ name?: string }>)
      : [];
    assert.equal(
      promotedTools.some((t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name),
      false,
      'promoted desktop session must not register BOOTSTRAP_IDENTITY_TOOL',
    );
    assert.ok(
      String(seenCreates[2]!.system_instruction).startsWith(
        buildLiveVoiceSystemInstruction('gemini-live-1'),
      ),
      'promoted desktop session must use desktop system instruction',
    );

    await transport.detach();
  });

  it('bounds repeated WebSocket bootstrap exit retries with exponential backoff and stops after MAX_BOOTSTRAP_EXIT_RETRY_ATTEMPTS', async (t) => {
    let nowMs = 1_700_000_000_000;
    const realDateNow = Date.now;
    t.mock.method(Date, 'now', () => nowMs);

    const seenCreates: Record<string, unknown>[] = [];
    const peers: MockWsPeer[] = [];

    const mockServer = await startMockWsServer((peer, hooks) => {
      peers.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          seenCreates.push(msg);
          if (seenCreates.length === 1) {
            peer.sendJson({
              event_type: 'interaction.created',
              interaction_id: 'int_ws_backoff_1',
            });
            return;
          }
          // Fail every bootstrap exit draft socket
          peer.close(1011, 'still_503');
        }
      });
    });
    cleanups.push(() => mockServer.close());

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWsBootBackoffTest',
        baseUrl: mockServer.baseUrl,
      }),
    });
    cleanups.push(() => transport.detach());

    const waitReal = async (predicate: () => boolean, timeoutMs: number, desc: string) => {
      const deadline = realDateNow() + timeoutMs;
      while (!predicate()) {
        if (realDateNow() >= deadline) {
          throw new Error(`Timed out waiting for condition: ${desc}`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const internal = transport as unknown as {
      bootstrapExitSwapInFlight: boolean;
      bootstrapExitRetryCount: number;
      bootstrapExitNextRetryAt: number;
    };

    await transport.attach({ sessionId: 'ws_boot_backoff_1', voiceName: 'Aoede' }, () => ({
      sessionId: 'ws_boot_backoff_1',
      isRunning: false,
      recentMessages: [],
    }));
    assert.equal(seenCreates.length, 1);

    // Attempt 1 fails -> retryCount=1, nextRetryAt=0 (eligible on next idle turn)
    assert.equal(await transport.exitBootstrapMode(), false);
    assert.equal(seenCreates.length, 2);
    assert.equal(internal.bootstrapExitRetryCount, 1);
    assert.equal(internal.bootstrapExitNextRetryAt, 0);

    // Attempt 2 runs immediately on next idle turn -> fails -> retryCount=2, 500ms backoff
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitReal(
      () => seenCreates.length === 3 && !internal.bootstrapExitSwapInFlight,
      1_500,
      '2nd bootstrap exit attempt completed',
    );
    assert.equal(internal.bootstrapExitRetryCount, 2);
    assert.equal(internal.bootstrapExitNextRetryAt, nowMs + 500);

    // Rapid idle turn boundaries during backoff cooldown must NOT trigger retries
    for (let i = 0; i < 4; i += 1) {
      peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenCreates.length, 3, 'backoff cooldown must block tight retry loops');

    // Advance 500ms -> Attempt 3 fails -> retryCount=3, 1000ms backoff
    nowMs += 500;
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitReal(
      () => seenCreates.length === 4 && !internal.bootstrapExitSwapInFlight,
      1_500,
      '3rd bootstrap exit attempt completed',
    );
    assert.equal(internal.bootstrapExitRetryCount, 3);
    assert.equal(internal.bootstrapExitNextRetryAt, nowMs + 1_000);

    // 1ms before cooldown expiry must still be blocked
    nowMs += 999;
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(seenCreates.length, 4);

    // Advance 1ms -> Attempt 4 fails -> retryCount=4, 2000ms backoff
    nowMs += 1;
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitReal(
      () => seenCreates.length === 5 && !internal.bootstrapExitSwapInFlight,
      1_500,
      '4th bootstrap exit attempt completed',
    );
    assert.equal(internal.bootstrapExitRetryCount, 4);
    assert.equal(internal.bootstrapExitNextRetryAt, nowMs + 2_000);

    // Advance 2000ms -> Attempt 5 fails -> retryCount=5 (MAX_BOOTSTRAP_EXIT_RETRY_ATTEMPTS)
    nowMs += 2_000;
    peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitReal(
      () => seenCreates.length === 6 && !internal.bootstrapExitSwapInFlight,
      1_500,
      '5th bootstrap exit attempt completed',
    );
    assert.equal(internal.bootstrapExitRetryCount, 5);

    // Even well past max backoff, no 6th attempt may run once retry cap is reached
    nowMs += 60_000;
    for (let i = 0; i < 3; i += 1) {
      peers[0]!.sendJson({ event_type: 'output.audio.stop' });
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seenCreates.length, 6, 'must stop retrying after MAX_BOOTSTRAP_EXIT_RETRY_ATTEMPTS');

    await transport.detach();
  });

  it('does not re-arm retries during teardown and does not spin when pendingSilentRefresh drains after a failed bootstrap exit swap', async () => {
    // Part A: teardown mid-swap must not re-arm pendingBootstrapExitSwap
    let releaseDraftSwap: (() => void) | null = null;
    let partACreates = 0;
    const serverA = await startMockWsServer((peer, hooks) => {
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          partACreates += 1;
          if (partACreates === 1) {
            peer.sendJson({ event_type: 'interaction.created', interaction_id: 'int_teardown_1' });
            return;
          }
          // Stall draft socket until detach() aborts it
          releaseDraftSwap?.();
        }
      });
    });
    cleanups.push(() => serverA.close());

    const transportA = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWsBootTeardownTest',
        baseUrl: serverA.baseUrl,
      }),
    });
    cleanups.push(() => transportA.detach());

    await transportA.attach({ sessionId: 'ws_boot_teardown', voiceName: 'Aoede' }, () => ({
      sessionId: 'ws_boot_teardown',
      isRunning: false,
      recentMessages: [],
    }));

    const draftStarted = new Promise<void>((resolve) => {
      releaseDraftSwap = resolve;
    });
    const exitPromise = transportA.exitBootstrapMode();
    await draftStarted;
    await transportA.detach();
    assert.equal(await exitPromise, false);

    const internalA = transportA as unknown as {
      pendingBootstrapExitSwap: boolean;
      bootstrapExitRetryCount: number;
    };
    assert.equal(internalA.pendingBootstrapExitSwap, false);
    assert.equal(internalA.bootstrapExitRetryCount, 0);

    // Part B: pendingSilentRefresh draining after a failed bootstrap exit swap respects backoff
    let partBCreates = 0;
    let secondAttemptPeer: MockWsPeer | null = null;
    const peersB: MockWsPeer[] = [];
    const serverB = await startMockWsServer((peer, hooks) => {
      peersB.push(peer);
      hooks.onJson((msg) => {
        if (msg.event_type === 'interaction.create') {
          partBCreates += 1;
          if (partBCreates === 1) {
            peer.sendJson({ event_type: 'interaction.created', interaction_id: 'int_drain_1' });
            return;
          }
          if (partBCreates === 3) {
            secondAttemptPeer = peer;
            return;
          }
          peer.close(1011, 'transient_fail');
        }
      });
    });
    cleanups.push(() => serverB.close());

    const transportB = new GeminiLiveTransport({
      model: 'gemini-live-duplex-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      resolveCredentials: () => ({
        apiKey: 'AIzaSyWsBootDrainTest',
        baseUrl: serverB.baseUrl,
      }),
    });
    cleanups.push(() => transportB.detach());

    await transportB.attach({ sessionId: 'ws_boot_drain', voiceName: 'Aoede' }, () => ({
      sessionId: 'ws_boot_drain',
      isRunning: false,
      recentMessages: [],
    }));

    // 1st failure -> retryCount=1, nextRetryAt=0
    assert.equal(await transportB.exitBootstrapMode(), false);
    assert.equal(partBCreates, 2);

    // 2nd attempt starts on idle turn boundary and stalls while a silent refresh queues behind it
    peersB[0]!.sendJson({ event_type: 'output.audio.stop' });
    await waitForCondition(() => secondAttemptPeer !== null, 1_500, '2nd attempt reached server');

    // Queue pendingSilentRefresh while 2nd bootstrap exit swap is in flight
    assert.equal(await transportB.refreshSilentContext(), true);

    // Fail the 2nd bootstrap exit swap -> enters backoff (retryCount=2), then drains pendingSilentRefresh once
    secondAttemptPeer!.close(1011, 'transient_fail');
    await waitForCondition(
      () => partBCreates === 4,
      1_500,
      'pendingSilentRefresh drained once after failed swap',
    );
    await new Promise((r) => setTimeout(r, 50));

    // Must not spin in a tight loop after the drained silent refresh fails
    assert.equal(partBCreates, 4, 'drained silent refresh must not spin bootstrap exit retries');
    await transportB.detach();
  });
});
