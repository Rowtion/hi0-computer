import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as net from 'node:net';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DisplayMux,
  DisplayProtocolLedger,
  FRAME_ACK,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_CALL,
  FRAME_COMMIT,
  FRAME_CONN_CLOSE,
  FRAME_CONN_OPEN,
  FRAME_EVENT,
  FRAME_FEATURE,
  FRAME_HANDLE_CLOSE,
  FRAME_HANDLE_OPEN,
  FRAME_SURFACE,
  splitStreamV2Frames,
} from '../src/display-mux.ts';

function encodeFeature(id = 4): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_FEATURE;
  b.writeUInt32LE(id, 1);
  b.writeUInt32LE(0, 5);
  return b;
}

function encodeConnOpen(conn: number): Buffer {
  const b = Buffer.alloc(5);
  b[0] = FRAME_CONN_OPEN;
  b.writeUInt32LE(conn, 1);
  return b;
}

function encodeConnClose(conn: number): Buffer {
  const b = Buffer.alloc(5);
  b[0] = FRAME_CONN_CLOSE;
  b.writeUInt32LE(conn, 1);
  return b;
}

function encodeSurface(conn: number, surface: number): Buffer {
  const b = Buffer.alloc(65);
  b[0] = FRAME_SURFACE;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  return b;
}

function encodeEvent(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_EVENT;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

function encodeFullBuffer(conn: number, surface: number, w: number, h: number): Buffer {
  const pixels = Buffer.alloc(w * h * 4, 0xaa);
  const b = Buffer.alloc(21 + 16 + pixels.length);
  b[0] = FRAME_BUFFER;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  b.writeInt32LE(w, 9);
  b.writeInt32LE(h, 13);
  b.writeUInt32LE(1, 17);
  b.writeInt32LE(0, 21);
  b.writeInt32LE(0, 25);
  b.writeInt32LE(w, 29);
  b.writeInt32LE(h, 33);
  pixels.copy(b, 37);
  return b;
}

function encodeCall(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_CALL;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

function encodeAck(conn: number, serial: number): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_ACK;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(serial, 5);
  return b;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for DisplayMux condition`);
    }
    await new Promise<void>((r) => setImmediate(r));
  }
}

test('DisplayProtocolLedger replays active state and drops closed connections', () => {
  const ledger = new DisplayProtocolLedger();
  const titlePayload = Buffer.alloc(12 + 5);
  titlePayload.writeUInt32LE(1, 0);
  titlePayload.writeUInt32LE(3, 4);
  titlePayload.writeUInt32LE(5, 8);
  titlePayload.write('hello', 12, 'utf8');

  const initial = Buffer.concat([
    encodeFeature(4),
    encodeConnOpen(1),
    encodeSurface(1, 3),
    encodeEvent(2, titlePayload),
    encodeFullBuffer(1, 3, 2, 2),
    encodeEvent(13),
  ]);

  ledger.ingest(initial);
  assert.equal(ledger.isSynced(), true);
  const snap = ledger.buildSnapshotFrames();
  assert.equal(snap.length, 6);
  assert.equal(snap[0][0], FRAME_FEATURE);
  assert.equal(snap[1][0], FRAME_CONN_OPEN);
  assert.equal(snap[2][0], FRAME_SURFACE);
  assert.equal(snap[3][0], FRAME_EVENT);
  assert.equal(snap[4][0], FRAME_BUFFER);
  assert.equal(snap[5][0], FRAME_EVENT);
  assert.equal(snap[5].readUInt16LE(1), 13);

  ledger.ingest(encodeConnClose(1));
  const afterClose = ledger.buildSnapshotFrames();
  assert.equal(afterClose.length, 2);
});

test('DisplayMux serves two concurrent viewers over one upstream without takenOver or duplicate init', async () => {
  let upstreamConnections = 0;
  const upstreamReceived: Buffer[] = [];
  let upstreamSocket: WebSocket | null = null;

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamConnections += 1;
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      upstreamReceived.push(buf);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(7),
              encodeSurface(7, 2),
              encodeFullBuffer(7, 2, 2, 2),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 500,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  let v1: WebSocket | null = null;
  let v2: WebSocket | null = null;
  try {
    v1 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      v1!.on('open', () => v1!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      v1!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve();
        }
      });
    });

    v2 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    let v1Closed = false;
    v1.on('close', () => {
      v1Closed = true;
    });

    await new Promise<void>((resolve) => {
      v2!.on('open', () => v2!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      v2!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve();
        }
      });
    });

    // Both viewers send identical ACK + a sentinel CALL so we deterministically observe arrival at upstream
    v1.send(encodeAck(7, 42), { binary: true });
    v2.send(Buffer.concat([encodeAck(7, 42), encodeCall(33, Buffer.alloc(4))]), { binary: true });

    const liveEvent = encodeEvent(5, Buffer.alloc(8));
    const gotV1 = new Promise<void>((r) => v1!.once('message', () => r()));
    const gotV2 = new Promise<void>((r) => v2!.once('message', () => r()));
    upstreamSocket!.send(liveEvent, { binary: true });
    await Promise.all([gotV1, gotV2]);

    await waitForCondition(() =>
      upstreamReceived
        .flatMap((b) => splitStreamV2Frames(b))
        .some((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 33),
    );

    assert.equal(upstreamConnections, 1, 'Must reuse single upstream connection');
    assert.equal(v1Closed, false, 'Viewer 1 must never be kicked by Viewer 2');
    const initCallsUpstream = upstreamReceived
      .flatMap((b) => splitStreamV2Frames(b))
      .filter((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 1);
    assert.equal(initCallsUpstream.length, 1, 'Duplicate wland_init must be intercepted');
    const ackCallsUpstream = upstreamReceived
      .flatMap((b) => splitStreamV2Frames(b))
      .filter((f) => f[0] === FRAME_ACK);
    assert.equal(ackCallsUpstream.length, 1, 'Duplicate FRAME_ACK must be deduplicated');
  } finally {
    v1?.close();
    v2?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux isolates per-viewer bounds and replays active viewer bounds before maximize', async () => {
  const upstreamCalls: Array<{ op: number; w?: number; dw?: number }> = [];

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] !== FRAME_CALL) continue;
        const op = f.readUInt16LE(1);
        if (op === 1) {
          ws.send(Buffer.concat([encodeFeature(4), encodeEvent(13)]), { binary: true });
        }
        const entry: { op: number; w?: number; dw?: number } = { op };
        if (op === 4 && f.length >= 15) {
          entry.w = f.readInt32LE(7);
        } else if (op === 30 && f.length >= 23) {
          entry.w = f.readInt32LE(7);
          entry.dw = f.readInt32LE(15);
        }
        upstreamCalls.push(entry);
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 500,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  const encodeDesktopSize = (w: number, h: number) => {
    const p = Buffer.alloc(8);
    p.writeInt32LE(w, 0);
    p.writeInt32LE(h, 4);
    return encodeCall(4, p);
  };
  const encodeBounds = (w: number, h: number, dw: number, dh: number) => {
    const p = Buffer.alloc(16);
    p.writeInt32LE(w, 0);
    p.writeInt32LE(h, 4);
    p.writeInt32LE(dw, 8);
    p.writeInt32LE(dh, 12);
    return encodeCall(30, p);
  };
  const encodeMaximize = () => {
    const p = Buffer.alloc(16);
    p.writeUInt32LE(1, 0);
    p.writeUInt32LE(3, 4);
    p.writeUInt32LE(1, 8);
    p.writeUInt32LE(1, 12);
    return encodeCall(19, p);
  };

  let v1: WebSocket | null = null;
  let v2: WebSocket | null = null;
  try {
    v1 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      v1!.on('open', () => {
        v1!.send(
          Buffer.concat([
            encodeCall(1, Buffer.alloc(12)),
            encodeDesktopSize(1360, 852),
            encodeBounds(1336, 710, 1336, 676),
          ]),
          { binary: true },
        );
      });
      v1!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    v2 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      v2!.on('open', () => {
        v2!.send(
          Buffer.concat([
            encodeCall(1, Buffer.alloc(12)),
            encodeDesktopSize(519, 798),
            encodeBounds(495, 656, 495, 622),
            encodeCall(33, Buffer.alloc(4)),
          ]),
          { binary: true },
        );
      });
      v2!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    await waitForCondition(() => upstreamCalls.some((c) => c.op === 33));

    assert.equal(
      upstreamCalls.some((c) => c.op === 30 && c.dw === 495),
      false,
      'Narrow secondary viewer must not clobber primary viewer bounds',
    );

    v2.send(encodeMaximize(), { binary: true });
    await waitForCondition(() => upstreamCalls.some((c) => c.op === 19));

    const firstMaxIdx = upstreamCalls.findIndex((c) => c.op === 19);
    assert.ok(firstMaxIdx > 0, 'Maximize op=19 must reach upstream');
    assert.equal(upstreamCalls[firstMaxIdx - 1].op, 30);
    assert.equal(upstreamCalls[firstMaxIdx - 1].dw, 495);

    v1.send(encodeMaximize(), { binary: true });
    await waitForCondition(() => upstreamCalls.filter((c) => c.op === 19).length >= 2);

    const secondMaxIdx = upstreamCalls.map((c) => c.op).lastIndexOf(19);
    assert.ok(secondMaxIdx > firstMaxIdx, 'Second maximize op=19 must reach upstream');
    assert.equal(upstreamCalls[secondMaxIdx - 1].op, 30);
    assert.equal(upstreamCalls[secondMaxIdx - 1].dw, 1336);
  } finally {
    v1?.close();
    v2?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux promotes interactive human viewer over passive shadow viewer without 4000 takeover', async () => {
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  let upstreamConnections = 0;
  const upstreamDesktopWidths: number[] = [];

  mockUpstream.on('connection', (ws) => {
    upstreamConnections += 1;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] !== FRAME_CALL || f.length < 7) continue;
        const op = f.readUInt16LE(1);
        if (op === 1) {
          ws.send(encodeEvent(13, Buffer.alloc(0)), { binary: true });
        } else if (op === 4 && f.length >= 15) {
          upstreamDesktopWidths.push(f.readInt32LE(7));
        }
      }
    });
  });

  let controlMode: 'HUMAN_TAKEOVER' | 'AGENT_CONTROL' = 'HUMAN_TAKEOVER';
  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: (clientId) =>
      clientId === '__hi0_shadow__' ? controlMode === 'AGENT_CONTROL' : controlMode === 'HUMAN_TAKEOVER',
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    mux.attachViewer(ws, u.searchParams.get('clientId') ?? 'local-console');
  });

  const encodeDesktopSize = (w: number, h: number) => {
    const p = Buffer.alloc(8);
    p.writeInt32LE(w, 0);
    p.writeInt32LE(h, 4);
    return encodeCall(4, p);
  };

  let shadowWs: WebSocket | null = null;
  let humanWs: WebSocket | null = null;
  try {
    shadowWs = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=__hi0_shadow__`);
    await new Promise<void>((resolve) => {
      shadowWs!.on('open', () => {
        shadowWs!.send(Buffer.concat([encodeCall(1, Buffer.alloc(12)), encodeDesktopSize(1280, 800)]), {
          binary: true,
        });
      });
      shadowWs!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    let shadowClosed = false;
    shadowWs.on('close', () => {
      shadowClosed = true;
    });

    humanWs = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=local-console`);
    await new Promise<void>((resolve) => {
      humanWs!.on('open', () => {
        humanWs!.send(Buffer.concat([encodeCall(1, Buffer.alloc(12)), encodeDesktopSize(1440, 900)]), {
          binary: true,
        });
      });
      humanWs!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    await waitForCondition(() => upstreamDesktopWidths.includes(1440));

    assert.equal(upstreamConnections, 1, 'Shadow and human viewer must share exactly one upstream connection');
    assert.equal(shadowClosed, false, 'Shadow must stay connected without 4000 takeover');
    assert.equal(
      upstreamDesktopWidths[upstreamDesktopWidths.length - 1],
      1440,
      'Active human viewer desktop width must promote over passive shadow viewer',
    );

    controlMode = 'AGENT_CONTROL';
    shadowWs.send(encodeDesktopSize(1280, 800), { binary: true });
    await waitForCondition(() => upstreamDesktopWidths[upstreamDesktopWidths.length - 1] === 1280);
    assert.equal(upstreamDesktopWidths[upstreamDesktopWidths.length - 1], 1280);
  } finally {
    humanWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux paces FRAME_ACK off real UI viewers so shadow viewer cannot flood upstream, and flushes on disconnect', async () => {
  const upstreamAcks: Array<{ conn: number; serial: number }> = [];
  let sentinelCalls = 0;

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([encodeFeature(4), encodeConnOpen(7), encodeSurface(7, 1), encodeEvent(13)]),
            { binary: true },
          );
        } else if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 33) {
          sentinelCalls += 1;
        } else if (f[0] === FRAME_ACK && f.length >= 9) {
          upstreamAcks.push({ conn: f.readUInt32LE(1), serial: f.readUInt32LE(5) });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 500,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    mux.attachViewer(ws, u.searchParams.get('clientId') ?? 'local-console');
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let humanWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    humanWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    // Shadow ACK followed by sentinel CALL 33 proves mux processed the shadow message without forwarding ACK
    shadowWs.send(Buffer.concat([encodeAck(7, 100), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 1);
    assert.equal(upstreamAcks.length, 0, 'Shadow ACK must be deferred while a real UI viewer is attached');

    // Real viewer ACK forwards immediately (once)
    humanWs.send(encodeAck(7, 100), { binary: true });
    await waitForCondition(() => upstreamAcks.length === 1);
    assert.deepEqual(upstreamAcks, [{ conn: 7, serial: 100 }]);

    // Deferred shadow ACK for next serial flushes cleanly when the real viewer disconnects
    shadowWs.send(Buffer.concat([encodeAck(7, 101), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 2);
    assert.equal(upstreamAcks.length, 1);

    humanWs.close();
    await waitForCondition(() => upstreamAcks.length === 2);
    assert.deepEqual(upstreamAcks, [
      { conn: 7, serial: 100 },
      { conn: 7, serial: 101 },
    ]);
  } finally {
    humanWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux allows wland CALL 41 (set_keymap) in read-only mode while stripping interactive touch/DnD/click CALLs', async () => {
  const receivedOps: number[] = [];
  let allowInput = false;

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.length >= 7) {
          const op = f.readUInt16LE(1);
          receivedOps.push(op);
          if (op === 1) {
            ws.send(encodeEvent(13), { binary: true });
          }
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => allowInput,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => {
      viewer.on('open', () => viewer.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      viewer.on('message', () => resolve());
    });

    const setKeymap = encodeCall(41, Buffer.alloc(8));
    const dragBegin = encodeCall(39, Buffer.alloc(4));
    const touchDown = encodeCall(35, Buffer.alloc(4));
    const click = encodeCall(11, Buffer.alloc(16));
    const sentinel = encodeCall(33, Buffer.alloc(4));

    viewer.send(Buffer.concat([dragBegin, touchDown, click, setKeymap, sentinel]), { binary: true });
    await waitForCondition(() => receivedOps.includes(33));
    assert.deepEqual(receivedOps, [1, 41, 33], 'Read-only mode must forward CALL 41 while stripping 39, 35, 11');

    allowInput = true;
    receivedOps.length = 0;
    viewer.send(Buffer.concat([setKeymap, dragBegin, touchDown]), { binary: true });
    await waitForCondition(() => receivedOps.length === 3);
    assert.deepEqual(receivedOps, [41, 39, 35], 'Interactive mode must forward all viewer CALL opcodes');
  } finally {
    viewer.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux releases deferred shadow FRAME_ACK immediately when a real viewer suspends (op=5) and on occluded watchdog deadline', async () => {
  const upstreamAcks: Array<{ conn: number; serial: number }> = [];
  const upstreamSuspendOps: number[] = [];

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        } else if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 5 && f.length >= 11) {
          upstreamSuspendOps.push(f.readUInt32LE(7));
        } else if (f[0] === FRAME_ACK && f.length >= 9) {
          upstreamAcks.push({ conn: f.readUInt32LE(1), serial: f.readUInt32LE(5) });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 30,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    mux.attachViewer(ws, u.searchParams.get('clientId') ?? 'local-console');
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  const encodeSuspend = (flag: number) => {
    const p = Buffer.alloc(4);
    p.writeUInt32LE(flag, 0);
    return encodeCall(5, p);
  };

  let humanWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    humanWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    // 1. Occluded real viewer (neither suspends nor ACKs): watchdog deadline flushes shadow ACK
    const t0 = Date.now();
    shadowWs.send(encodeAck(7, 200), { binary: true });
    await waitForCondition(() => upstreamAcks.some((a) => a.serial === 200), 500);
    assert.ok(Date.now() - t0 >= 20, 'Watchdog should allow foreground window a brief pacing window before flushing');

    // 2. Hidden/suspended real viewer (op=5 suspend=1): shadow ACK flushes immediately & upstream is NOT suspended
    humanWs.send(encodeSuspend(1), { binary: true });
    shadowWs.send(encodeAck(7, 201), { binary: true });
    await waitForCondition(() => upstreamAcks.some((a) => a.serial === 201), 500);
    assert.deepEqual(upstreamSuspendOps, [], 'Background tab suspend must never suspend shared upstream');

    // Subsequent shadow ACKs pass through immediately while real viewer stays suspended
    shadowWs.send(encodeAck(7, 202), { binary: true });
    await waitForCondition(() => upstreamAcks.some((a) => a.serial === 202), 500);
  } finally {
    humanWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('P1-10: DisplayMux resumes suspended upstream when ShadowCompositor or viewer 2 joins before hidden tab closes', async () => {
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  const upstreamSuspendOps: number[] = [];
  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        } else if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 5 && f.length >= 11) {
          upstreamSuspendOps.push(f.readUInt32LE(7));
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    mux.attachViewer(ws, u.searchParams.get('clientId') ?? 'local-console');
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  const encodeSuspend = (flag: number) => {
    const p = Buffer.alloc(4);
    p.writeUInt32LE(flag, 0);
    return encodeCall(5, p);
  };

  let tabWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    // 1. Sole viewer goes hidden and sends set_suspended(1) -> forwarded upstream
    tabWs = await connectAndSync('local-console');
    tabWs.send(encodeSuspend(1), { binary: true });
    await waitForCondition(() => upstreamSuspendOps.length >= 1, 500);
    assert.deepEqual(upstreamSuspendOps, [1]);

    // 2. ShadowCompositor joins before the hidden tab disconnects -> mux MUST synthesize set_suspended(0)!
    shadowWs = await connectAndSync('__hi0_shadow__');
    await waitForCondition(() => upstreamSuspendOps.length >= 2, 500);
    assert.deepEqual(upstreamSuspendOps, [1, 0]);

    // 3. Hidden tab disconnects -> upstream stays connected and unsuspended!
    tabWs.close();
    await waitForCondition(() => mux.viewerCount() === 1, 500);
    assert.equal(mux.hasUpstream(), true);
    assert.deepEqual(upstreamSuspendOps, [1, 0]);
  } finally {
    tabWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

function encodeRectBuffer(
  conn: number,
  surface: number,
  w: number,
  h: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  fill: number,
): Buffer {
  const pixelBytes = rw * rh * 4;
  const total = 21 + 16 + pixelBytes;
  // Allocate an exact unpooled ArrayBuffer so byteOffset === 0 && byteLength === buffer.byteLength
  const b = Buffer.from(new ArrayBuffer(total));
  b[0] = FRAME_BUFFER;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  b.writeInt32LE(w, 9);
  b.writeInt32LE(h, 13);
  b.writeUInt32LE(1, 17);
  b.writeInt32LE(rx, 21);
  b.writeInt32LE(ry, 25);
  b.writeInt32LE(rw, 29);
  b.writeInt32LE(rh, 33);
  b.fill(fill, 37);
  return b;
}

function encodeRectBufferLz(
  conn: number,
  surface: number,
  w: number,
  h: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  compLen: number,
  fill: number,
): Buffer {
  const total = 21 + 16 + 8 + compLen;
  const b = Buffer.from(new ArrayBuffer(total));
  b[0] = FRAME_BUFFER_LZ;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  b.writeInt32LE(w, 9);
  b.writeInt32LE(h, 13);
  b.writeUInt32LE(1, 17);
  b.writeInt32LE(rx, 21);
  b.writeInt32LE(ry, 25);
  b.writeInt32LE(rw, 29);
  b.writeInt32LE(rh, 33);
  b.writeUInt32LE(rw * rh * 4, 37);
  b.writeUInt32LE(compLen, 41);
  b.fill(fill, 45);
  return b;
}

function encodeCommit(conn: number, surface: number): Buffer {
  const b = Buffer.alloc(25);
  b[0] = FRAME_COMMIT;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  return b;
}

test('DisplayProtocolLedger retains high-utilization immutable frames zero-copy and copies mutable, equal-sized bundled, or pooled-slab frames', () => {
  // 1. Immutable full-buffer FRAME_BUFFER retained zero-copy
  const ledger = new DisplayProtocolLedger();
  const fullRaw = encodeRectBuffer(1, 1, 64, 64, 0, 0, 64, 64, 0x11);
  assert.equal(fullRaw.byteOffset, 0);
  assert.equal(fullRaw.byteLength, fullRaw.buffer.byteLength);
  ledger.ingest(fullRaw, { immutable: true });
  const snapFull = ledger.buildSnapshotFrames();
  assert.equal(snapFull.length, 1);
  assert.equal(snapFull[0], fullRaw, 'Immutable full-buffer FRAME_BUFFER must be retained zero-copy');
  assert.equal(snapFull[0].buffer, fullRaw.buffer);

  // 2. Immutable full-buffer FRAME_BUFFER_LZ retained zero-copy
  const lzPatch = encodeRectBufferLz(1, 1, 64, 64, 0, 0, 8, 8, 128, 0x22);
  ledger.ingest(lzPatch, { immutable: true });
  const snapLz = ledger.buildSnapshotFrames();
  assert.equal(snapLz.length, 2);
  assert.equal(snapLz[1], lzPatch, 'Immutable full-buffer FRAME_BUFFER_LZ must be retained zero-copy');
  assert.equal(snapLz[1].buffer, lzPatch.buffer);

  // 3. Coalesced FRAME_BUFFER_LZ + 25-byte FRAME_COMMIT (>=80% utilization) retained zero-copy
  const coalescedLedger = new DisplayProtocolLedger();
  const lzBody = encodeRectBufferLz(1, 5, 1920, 1080, 0, 0, 1920, 1080, 128 * 1024, 0x77);
  const commit = encodeCommit(1, 5);
  const coalesced = Buffer.from(new ArrayBuffer(lzBody.length + commit.length));
  lzBody.copy(coalesced, 0);
  commit.copy(coalesced, lzBody.length);
  coalescedLedger.ingest(coalesced, { immutable: true });
  const snapCoalesced = coalescedLedger.buildSnapshotFrames();
  assert.equal(snapCoalesced.length, 1);
  assert.equal(
    snapCoalesced[0].buffer,
    coalesced.buffer,
    'Coalesced FRAME_BUFFER_LZ + FRAME_COMMIT must be retained zero-copy',
  );
  assert.equal(snapCoalesced[0].byteOffset, 0);
  assert.equal(snapCoalesced[0].byteLength, lzBody.length);
  assert.equal(snapCoalesced[0][45], 0x77);

  // 4. Coalesced leading 65-byte FRAME_SURFACE + FRAME_BUFFER_LZ (non-zero byteOffset, >=80% utilization) retained zero-copy
  const surface = encodeSurface(1, 6);
  const lzAfterSurface = encodeRectBufferLz(1, 6, 1920, 1080, 0, 0, 1920, 1080, 1024, 0x88);
  const surfacePlusLz = Buffer.from(new ArrayBuffer(surface.length + lzAfterSurface.length));
  surface.copy(surfacePlusLz, 0);
  lzAfterSurface.copy(surfacePlusLz, surface.length);
  coalescedLedger.ingest(surfacePlusLz, { immutable: true });
  const snapSurfaceLz = coalescedLedger.buildSnapshotFrames();
  const retainedLzAfterSurface = snapSurfaceLz.find(
    (f) => f[0] === FRAME_BUFFER_LZ && f.readUInt32LE(5) === 6,
  );
  assert.ok(retainedLzAfterSurface, 'Must retain FRAME_BUFFER_LZ after leading FRAME_SURFACE');
  assert.equal(
    retainedLzAfterSurface.buffer,
    surfacePlusLz.buffer,
    'Leading FRAME_SURFACE + dominant FRAME_BUFFER_LZ must be retained zero-copy',
  );
  assert.equal(retainedLzAfterSurface.byteOffset, surface.length);
  assert.equal(retainedLzAfterSurface.byteLength, lzAfterSurface.length);
  assert.equal(retainedLzAfterSurface[45], 0x88);

  // 5. Mutable caller (default immutable: false) defensively copies
  const mutableLedger = new DisplayProtocolLedger();
  const mutableFrame = encodeRectBuffer(1, 2, 16, 16, 0, 0, 16, 16, 0x33);
  mutableLedger.ingest(mutableFrame);
  mutableFrame.fill(0x99, 37);
  const snapMutable = mutableLedger.buildSnapshotFrames();
  assert.equal(snapMutable.length, 1);
  assert.notEqual(snapMutable[0], mutableFrame);
  assert.notEqual(snapMutable[0].buffer, mutableFrame.buffer);
  assert.equal(snapMutable[0][37], 0x33, 'Mutating source buffer after default ingest must not affect ledger');

  // 6. Equal-sized multi-frame bundle (<80% utilization each) with immutable: true copies each sub-frame
  const bundleLedger = new DisplayProtocolLedger();
  const f1 = encodeRectBuffer(1, 3, 16, 16, 0, 0, 16, 16, 0x44);
  const f2 = encodeRectBuffer(1, 4, 16, 16, 0, 0, 16, 16, 0x55);
  assert.equal(f1.length, f2.length);
  const bundle = Buffer.from(new ArrayBuffer(f1.length + f2.length));
  f1.copy(bundle, 0);
  f2.copy(bundle, f1.length);
  bundleLedger.ingest(bundle, { immutable: true });
  const snapBundle = bundleLedger.buildSnapshotFrames();
  assert.equal(snapBundle.length, 2);
  assert.notEqual(snapBundle[0].buffer, bundle.buffer, 'Equal-sized bundled frame 0 must not pin shared bundle buffer');
  assert.notEqual(snapBundle[1].buffer, bundle.buffer, 'Equal-sized bundled frame 1 must not pin shared bundle buffer');
  assert.equal(snapBundle[0][37], 0x44);
  assert.equal(snapBundle[1][37], 0x55);

  // 7. Sub-slice from a larger slab (like Node's 8 KiB Buffer pool) with immutable: true copies defensively
  const slabLedger = new DisplayProtocolLedger();
  const slab = Buffer.alloc(8192);
  const smallFrame = encodeRectBuffer(1, 4, 4, 4, 0, 0, 4, 4, 0x66);
  smallFrame.copy(slab, 32);
  const slabSlice = slab.subarray(32, 32 + smallFrame.length);
  slabLedger.ingest(slabSlice, { immutable: true });
  const snapSlab = slabLedger.buildSnapshotFrames();
  assert.equal(snapSlab.length, 1);
  assert.notEqual(snapSlab[0].buffer, slab.buffer, 'Sub-slice of pooled slab must copy to avoid pinning slab');
  assert.equal(snapSlab[0][37], 0x66);
});

test('DisplayProtocolLedger preserves contiguous patch history and marks overflowed surfaces for full resync under frame and byte limits', () => {
  // 1. MAX_SURFACE_BUFFER_FRAMES (32): base + 31 patches stays contiguous; 32nd patch overflows and awaits full replace
  const ledger = new DisplayProtocolLedger();
  const base = encodeRectBuffer(1, 1, 100, 100, 0, 0, 100, 100, 0);
  ledger.ingest(base, { immutable: true });

  for (let i = 1; i <= 31; i++) {
    const patch = encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, i);
    ledger.ingest(patch, { immutable: true });
  }

  const snapAtCap = ledger.buildSnapshotFrames();
  assert.equal(snapAtCap.length, 32, 'Must retain base + 31 contiguous patches up to MAX_SURFACE_BUFFER_FRAMES (32)');
  assert.equal(snapAtCap[0][37], 0, 'Must preserve base full frame at index 0');
  assert.deepEqual(
    snapAtCap.slice(1).map((f) => f[37]),
    Array.from({ length: 31 }, (_, idx) => idx + 1),
    'Must retain contiguous patches 1..31 in exact chronological order',
  );

  // 32nd patch overflows frame cap -> clears stale base+patches and waits for clean full-replace
  ledger.ingest(encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, 32), { immutable: true });
  assert.equal(ledger.isSurfacePendingFullResync(1, 1), true);
  assert.equal(ledger.buildSnapshotFrames().length, 0, 'Overflowed surface must not emit stale base with missing patches');
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 0);

  // Subsequent dirty-rect patch while pending full resync is ignored
  ledger.ingest(encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, 33), { immutable: true });
  assert.equal(ledger.buildSnapshotFrames().length, 0);

  // Full replace clears overflow state and resets cleanly
  const replacement = encodeRectBuffer(1, 1, 100, 100, 0, 0, 100, 100, 0xfe);
  ledger.ingest(replacement, { immutable: true });
  assert.equal(ledger.isSurfacePendingFullResync(1, 1), false);
  const afterReplace = ledger.buildSnapshotFrames();
  assert.equal(afterReplace.length, 1);
  assert.equal(afterReplace[0], replacement);

  const postReplacePatch = encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, 0xfd);
  ledger.ingest(postReplacePatch, { immutable: true });
  assert.deepEqual(
    ledger.buildSnapshotFrames().map((f) => f[37]),
    [0xfe, 0xfd],
  );

  // 2. MAX_SURFACE_BUFFER_BYTES (6 MiB): exceeding byte cap marks surface for full resync instead of dropping middle patches
  const byteLedger = new DisplayProtocolLedger();
  const mib = 1024 * 1024;
  const base2M = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 1000, 1000, 2 * mib - 45, 0x01);
  byteLedger.ingest(base2M, { immutable: true });
  const p1 = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 100, 100, 1 * mib - 45, 0x02);
  const p2 = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 100, 100, 1 * mib - 45, 0x03);
  const p3 = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 100, 100, 1 * mib - 45, 0x04);
  byteLedger.ingest(p1, { immutable: true });
  byteLedger.ingest(p2, { immutable: true });
  byteLedger.ingest(p3, { immutable: true });
  assert.deepEqual(
    byteLedger.buildSnapshotFrames().map((f) => f[45]),
    [0x01, 0x02, 0x03, 0x04],
  );

  // Add 2.5 MiB patch -> 7.5 MiB > 6 MiB -> clears surface instead of emitting [base2M, p3, p4] with missing p1/p2
  const p4 = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 100, 100, Math.floor(2.5 * mib) - 45, 0x05);
  byteLedger.ingest(p4, { immutable: true });
  assert.equal(byteLedger.isSurfacePendingFullResync(2, 1), true);
  assert.equal(byteLedger.buildSnapshotFrames().length, 0);
  assert.equal(byteLedger.getTotalSurfaceBufferBytes(), 0);

  // 3. MAX_SURFACE_BUFFER_BYTES when base + 1 patch exceeds 6 MiB: clears instead of promoting partial patch to base
  const promoteLedger = new DisplayProtocolLedger();
  const base4M = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 1000, 1000, 4 * mib - 45, 0x10);
  const patch3M = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 500, 500, 3 * mib - 45, 0x20);
  promoteLedger.ingest(base4M, { immutable: true });
  promoteLedger.ingest(patch3M, { immutable: true });
  assert.equal(promoteLedger.isSurfacePendingFullResync(3, 1), true);
  assert.equal(promoteLedger.buildSnapshotFrames().length, 0);

  // Recovering with a full-replace frame restores contiguous tracking
  const recoveryBase = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 1000, 1000, 1 * mib - 45, 0x25);
  const afterPatch = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 100, 100, 1024, 0x30);
  promoteLedger.ingest(recoveryBase, { immutable: true });
  promoteLedger.ingest(afterPatch, { immutable: true });
  assert.deepEqual(
    promoteLedger.buildSnapshotFrames().map((f) => f[45]),
    [0x25, 0x30],
  );
});

test('DisplayMux safely evicts a stalled viewer during direct Map.values() fan-out without skipping active viewers', async () => {
  let upstreamSocket: WebSocket | null = null;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  const serverSockets: WebSocket[] = [];
  frontWss.on('connection', (ws) => {
    serverSockets.push(ws);
    mux.attachViewer(ws, `viewer-${serverSockets.length}`);
  });

  const connectAndSync = () =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let v1: WebSocket | null = null;
  let v2: WebSocket | null = null;
  let v3: WebSocket | null = null;
  try {
    v1 = await connectAndSync();
    v2 = await connectAndSync();
    v3 = await connectAndSync();
    assert.equal(mux.viewerCount(), 3);

    // Simulate middle viewer (v2) exceeding the 32 MiB bufferedAmount cap
    Object.defineProperty(serverSockets[1], 'bufferedAmount', {
      value: 33 * 1024 * 1024,
      configurable: true,
    });

    const v1GotFrame = new Promise<Buffer>((r) => v1!.once('message', (d) => r(Buffer.from(d as Buffer))));
    const v3GotFrame = new Promise<Buffer>((r) => v3!.once('message', (d) => r(Buffer.from(d as Buffer))));
    const v2Closed = new Promise<number>((r) => v2!.once('close', (code) => r(code)));

    const liveFrame = encodeRectBuffer(1, 1, 16, 16, 0, 0, 16, 16, 0xab);
    upstreamSocket!.send(liveFrame, { binary: true });

    const [b1, b3, closeCode] = await Promise.all([v1GotFrame, v3GotFrame, v2Closed]);
    assert.equal(closeCode, 1008, 'Stalled middle viewer must be closed with policy violation 1008');
    assert.equal(b1.equals(liveFrame), true, 'Viewer 1 before stalled viewer must receive live frame');
    assert.equal(b3.equals(liveFrame), true, 'Viewer 3 after stalled viewer must receive live frame');
    assert.equal(mux.viewerCount(), 2, 'Only stalled viewer must be removed from viewers Map');
  } finally {
    v1?.close();
    v2?.close();
    v3?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux streams snapshot frames in order to late viewers and aborts mid-replay on buffer limit or close', async () => {
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  const baseFrame = encodeRectBufferLz(7, 2, 100, 100, 0, 0, 100, 100, 2048, 0x1a);
  const patchFrame = encodeRectBufferLz(7, 2, 100, 100, 0, 0, 10, 10, 256, 0x2b);

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(7),
              encodeSurface(7, 2),
              baseFrame,
              patchFrame,
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let stallNextViewer = false;
  let closeNextViewerMidReplay = false;
  let stalledReplaySendCount = 0;
  let closedReplaySendCount = 0;

  frontWss.on('connection', (ws) => {
    if (stallNextViewer) {
      stallNextViewer = false;
      let buffered = 0;
      Object.defineProperty(ws, 'bufferedAmount', {
        get: () => buffered,
        configurable: true,
      });
      const origSend = ws.send.bind(ws);
      ws.send = ((...args: Parameters<WebSocket['send']>) => {
        stalledReplaySendCount += 1;
        if (stalledReplaySendCount === 2) {
          buffered = 33 * 1024 * 1024;
        }
        return origSend(...args);
      }) as WebSocket['send'];
    } else if (closeNextViewerMidReplay) {
      closeNextViewerMidReplay = false;
      const origSend = ws.send.bind(ws);
      ws.send = ((...args: Parameters<WebSocket['send']>) => {
        closedReplaySendCount += 1;
        const result = origSend(...args);
        if (closedReplaySendCount === 1) {
          ws.close();
        }
        return result;
      }) as WebSocket['send'];
    }
    mux.attachViewer(ws, 'local-console');
  });

  let v1: WebSocket | null = null;
  let v2: WebSocket | null = null;
  let v3: WebSocket | null = null;
  let v4: WebSocket | null = null;
  try {
    // 1. Primary viewer triggers upstream init & sync
    v1 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      v1!.on('open', () => v1!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      v1!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve();
        }
      });
    });

    // 2. Late viewer receives each snapshot frame individually in exact order (no Buffer.concat)
    const lateMessages: Buffer[] = [];
    v2 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      v2!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        lateMessages.push(b);
        if (b[0] === FRAME_EVENT && b.readUInt16LE(1) === 13) {
          resolve();
        }
      });
    });

    assert.equal(lateMessages.length, 6, 'Late viewer must receive 6 individual streamed snapshot frames');
    assert.deepEqual(
      lateMessages.map((m) => m[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_BUFFER_LZ, FRAME_BUFFER_LZ, FRAME_EVENT],
    );
    assert.equal(lateMessages[3].equals(baseFrame), true, 'Base FRAME_BUFFER_LZ must match exactly');
    assert.equal(lateMessages[4].equals(patchFrame), true, 'Patch FRAME_BUFFER_LZ must match exactly');
    assert.equal(lateMessages[5].readUInt16LE(1), 13, 'Final frame must be EVENT_OP_SYNCED');

    // 3. Viewer crossing 32 MiB buffer limit mid-replay stops immediately and is closed with 1008
    stallNextViewer = true;
    v3 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    const v3Messages: Buffer[] = [];
    v3.on('message', (d) => v3Messages.push(Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer)));
    const v3CloseCode = await new Promise<number>((resolve) => v3!.once('close', (code) => resolve(code)));
    assert.equal(v3CloseCode, 1008, 'Stalled replay viewer must be closed with policy violation 1008');
    assert.equal(stalledReplaySendCount, 2, 'Replay must stop immediately once bufferedAmount exceeds 32 MiB');
    assert.equal(
      v3Messages.some((m) => m[0] === FRAME_EVENT && m.readUInt16LE(1) === 13),
      false,
      'Stalled replay viewer must not receive EVENT_OP_SYNCED',
    );

    // 4. Viewer closing mid-replay stops sending remaining frames
    closeNextViewerMidReplay = true;
    v4 = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await waitForCondition(() => closedReplaySendCount === 1);
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.equal(closedReplaySendCount, 1, 'Replay must stop immediately when viewer readyState leaves OPEN');
  } finally {
    v1?.close();
    v2?.close();
    v3?.close();
    v4?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux disables perMessageDeflate on default upstream WebSocket connections', async () => {
  let upstreamExtensions: string | undefined = 'unset';
  const mockUpstream = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    perMessageDeflate: true,
  });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws, req) => {
    upstreamExtensions = req.headers['sec-websocket-extensions'];
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => {
      viewer.on('open', () => viewer.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      viewer.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve();
        }
      });
    });

    assert.equal(
      upstreamExtensions?.includes('permessage-deflate') ?? false,
      false,
      `Default upstream WebSocket must disable perMessageDeflate, got header: ${String(upstreamExtensions)}`,
    );
  } finally {
    viewer.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux enforces handshakeTimeout against a stalled upstream TCP server', async () => {
  const acceptedSockets: net.Socket[] = [];
  const stalledServer = net.createServer((socket) => {
    acceptedSockets.push(socket);
    // Accept TCP connection and intentionally never send an HTTP 101 upgrade response
    socket.resume();
  });
  await new Promise<void>((r) => stalledServer.listen(0, '127.0.0.1', r));
  const stalledPort = (stalledServer.address() as net.AddressInfo).port;

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${stalledPort}/ws`,
    canForwardInput: () => true,
    handshakeTimeoutMs: 80,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as net.AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    const t0 = Date.now();
    const closeCode = await new Promise<number>((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('Viewer did not close after handshakeTimeout')), 2000);
      viewer.once('close', (code) => {
        clearTimeout(guard);
        resolve(code);
      });
      viewer.once('error', (err) => {
        clearTimeout(guard);
        reject(err);
      });
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(closeCode, 1001, 'Viewer should close with 1001 when stalled upstream times out');
    assert.ok(elapsedMs < 1500, `Handshake timeout should abort promptly, took ${elapsedMs}ms`);
    assert.equal(mux.hasUpstream(), false, 'Stalled upstream reference must be cleared after timeout');
    assert.equal(mux.viewerCount(), 0, 'Viewer map must be cleared after upstream timeout');
  } finally {
    viewer.terminate();
    mux.close();
    for (const s of acceptedSockets) s.destroy();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => stalledServer.close(() => r()));
  }
});

test('DisplayMux aborts stalled CONNECTING upstream when pendingUpstream exceeds frame or byte cap', async () => {
  const createFakeConnectingUpstream = () => {
    const emitter = new EventEmitter() as EventEmitter & {
      readyState: number;
      terminateCalls: number;
      closeCalls: number;
      send: (data: Buffer) => void;
      terminate: () => void;
      close: () => void;
    };
    emitter.readyState = WebSocket.CONNECTING;
    emitter.terminateCalls = 0;
    emitter.closeCalls = 0;
    emitter.send = () => {};
    emitter.terminate = () => {
      emitter.terminateCalls += 1;
      emitter.readyState = WebSocket.CLOSED;
    };
    emitter.close = () => {
      emitter.closeCalls += 1;
      emitter.readyState = WebSocket.CLOSED;
    };
    return emitter;
  };

  // 1. Frame count cap
  {
    const fakeUp = createFakeConnectingUpstream();
    const mux = new DisplayMux({
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      canForwardInput: () => true,
      createUpstream: () => fakeUp as unknown as WebSocket,
      maxPendingUpstreamFrames: 3,
      maxPendingUpstreamBytes: 1024 * 1024,
    });

    const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => frontWss.once('listening', r));
    const frontPort = (frontWss.address() as net.AddressInfo).port;
    frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

    const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    try {
      await new Promise<void>((resolve) => viewer.once('open', resolve));
      const closeCodePromise = new Promise<number>((resolve) => viewer.once('close', (code) => resolve(code)));

      // Send 3 frames (within cap), then a 4th frame that exceeds maxPendingUpstreamFrames=3
      for (let i = 0; i < 4; i++) {
        viewer.send(encodeCall(33, Buffer.alloc(4)), { binary: true });
      }

      const closeCode = await Promise.race([
        closeCodePromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Viewer did not close on frame cap')), 2000)),
      ]);
      assert.equal(closeCode, 1001);
      assert.equal(fakeUp.terminateCalls, 1, 'Stalled upstream must be terminated on frame cap overflow');
      assert.equal(mux.hasUpstream(), false);
      assert.equal(mux.viewerCount(), 0);
    } finally {
      viewer.terminate();
      mux.close();
      await new Promise<void>((r) => frontWss.close(() => r()));
    }
  }

  // 2. Byte cap
  {
    const fakeUp = createFakeConnectingUpstream();
    const mux = new DisplayMux({
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      canForwardInput: () => true,
      createUpstream: () => fakeUp as unknown as WebSocket,
      maxPendingUpstreamFrames: 256,
      maxPendingUpstreamBytes: 64,
    });

    const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => frontWss.once('listening', r));
    const frontPort = (frontWss.address() as net.AddressInfo).port;
    frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

    const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    try {
      await new Promise<void>((resolve) => viewer.once('open', resolve));
      const closeCodePromise = new Promise<number>((resolve) => viewer.once('close', (code) => resolve(code)));

      // Single 80-byte payload exceeds maxPendingUpstreamBytes=64
      viewer.send(encodeCall(33, Buffer.alloc(80)), { binary: true });

      const closeCode = await Promise.race([
        closeCodePromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Viewer did not close on byte cap')), 2000)),
      ]);
      assert.equal(closeCode, 1001);
      assert.equal(fakeUp.terminateCalls, 1, 'Stalled upstream must be terminated on byte cap overflow');
      assert.equal(mux.hasUpstream(), false);
      assert.equal(mux.viewerCount(), 0);
    } finally {
      viewer.terminate();
      mux.close();
      await new Promise<void>((r) => frontWss.close(() => r()));
    }
  }
});

test('DisplayMux calls up.terminate() instead of up.close() on upstream error', async () => {
  const fakeUp = new EventEmitter() as EventEmitter & {
    readyState: number;
    terminateCalls: number;
    closeCalls: number;
    send: (data: Buffer) => void;
    terminate: () => void;
    close: () => void;
  };
  fakeUp.readyState = WebSocket.CONNECTING;
  fakeUp.terminateCalls = 0;
  fakeUp.closeCalls = 0;
  fakeUp.send = () => {};
  fakeUp.terminate = () => {
    fakeUp.terminateCalls += 1;
    fakeUp.readyState = WebSocket.CLOSED;
  };
  fakeUp.close = () => {
    fakeUp.closeCalls += 1;
    fakeUp.readyState = WebSocket.CLOSED;
  };

  const mux = new DisplayMux({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    canForwardInput: () => true,
    createUpstream: () => fakeUp as unknown as WebSocket,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as net.AddressInfo).port;
  frontWss.on('connection', (ws) => mux.attachViewer(ws, 'local-console'));

  const viewer = new WebSocket(`ws://127.0.0.1:${frontPort}`);
  try {
    await new Promise<void>((resolve) => viewer.once('open', resolve));
    await waitForCondition(() => mux.hasUpstream());

    fakeUp.emit('error', new Error('simulated stalled handshake error'));
    assert.equal(fakeUp.terminateCalls, 1, 'up.on("error") must call up.terminate()');
    assert.equal(fakeUp.closeCalls, 0, 'up.on("error") must not call up.close()');
  } finally {
    viewer.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
  }
});

test('DisplayMux clears all deferred shadow ACK and backpressure timers on upstream close', async () => {
  let upstreamServerSocket: WebSocket | null = null;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamServerSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 10_000,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'local-console';
    if (clientId === 'local-console') {
      // Simulate a backed-up viewer outbound buffer (>4 MiB) so FRAME_ACK schedules a backpressure timer
      Object.defineProperty(ws, 'bufferedAmount', {
        configurable: true,
        get: () => 5 * 1024 * 1024,
      });
    }
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let humanWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    humanWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    // Trigger a deferred shadow ACK timer and a backpressured real-viewer ACK timer
    shadowWs.send(encodeAck(7, 501), { binary: true });
    humanWs.send(encodeAck(7, 502), { binary: true });

    const internals = mux as unknown as {
      deferredShadowAckTimers: Map<string, ReturnType<typeof setTimeout>>;
      deferredShadowAcks: Map<string, Buffer>;
      pendingBackpressureAcks: Array<{ timer: ReturnType<typeof setTimeout>; viewerId: number }>;
      ackedSerials: Set<string>;
    };

    await waitForCondition(
      () => internals.deferredShadowAckTimers.size === 1 && internals.pendingBackpressureAcks.length === 1,
    );

    // Close upstream abruptly -> up.on('close') must clear both timer collections via resetUpstreamState
    upstreamServerSocket!.close(1011, 'upstream crashed');
    await waitForCondition(() => !mux.hasUpstream());

    assert.equal(internals.deferredShadowAckTimers.size, 0, 'deferredShadowAckTimers must be empty after upstream close');
    assert.equal(internals.deferredShadowAcks.size, 0, 'deferredShadowAcks must be empty after upstream close');
    assert.equal(internals.pendingBackpressureAcks.length, 0, 'pendingBackpressureAcks must be empty after upstream close');
    assert.equal(internals.ackedSerials.size, 0, 'ackedSerials must be empty after upstream close');
  } finally {
    humanWs?.terminate();
    shadowWs?.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

function encodeHandleOpen(conn: number, handle: number, name = 'h'): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const b = Buffer.alloc(17 + nameBuf.length);
  b[0] = FRAME_HANDLE_OPEN;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(handle, 5);
  b.writeUInt32LE(0, 9);
  b.writeUInt32LE(nameBuf.length, 13);
  nameBuf.copy(b, 17);
  return b;
}

function encodeHandleClose(conn: number, handle: number): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_HANDLE_CLOSE;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(handle, 5);
  return b;
}

function encodeSurfaceDestroyed(conn: number, surface: number): Buffer {
  const payload = Buffer.alloc(12);
  payload.writeUInt32LE(conn, 0);
  payload.writeUInt32LE(surface, 4);
  payload.writeUInt32LE(0xffffffff, 8);
  return encodeEvent(3, payload);
}

test('DisplayMux gates video frames for suspended viewers, forwards lifecycle metadata, and replays live surface buffers on resume', async () => {
  let upstreamSocket: WebSocket | null = null;
  let sentinelCalls = 0;

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x11),
              encodeConnOpen(2),
              encodeSurface(2, 20),
              encodeRectBuffer(2, 20, 4, 4, 0, 0, 4, 4, 0x22),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        } else if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 33) {
          sentinelCalls += 1;
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    mux.attachViewer(ws, u.searchParams.get('clientId') ?? 'local-console');
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  const encodeSuspend = (flag: number) => {
    const p = Buffer.alloc(4);
    p.writeUInt32LE(flag, 0);
    return encodeCall(5, p);
  };

  let tabWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    tabWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    const tabFrames: Buffer[] = [];
    const shadowFrames: Buffer[] = [];
    tabWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      tabFrames.push(...splitStreamV2Frames(b));
    });
    shadowWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      shadowFrames.push(...splitStreamV2Frames(b));
    });

    // Suspend the browser tab while ShadowCompositor remains active
    tabWs.send(Buffer.concat([encodeSuspend(1), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 1);

    // 1. Pure video frames while suspended: shadow receives all, suspended tab receives zero
    const bufFrame = encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x33);
    const lzFrame = encodeRectBufferLz(1, 10, 4, 4, 0, 0, 4, 4, 64, 0x44);
    const commitFrame = encodeCommit(1, 10);
    upstreamSocket!.send(bufFrame, { binary: true });
    upstreamSocket!.send(Buffer.concat([lzFrame, commitFrame]), { binary: true });

    // 2. Coalesced mixed lifecycle + video frames while suspended
    const liveSurfaceBuf = encodeRectBufferLz(3, 30, 8, 8, 0, 0, 8, 8, 96, 0x55);
    upstreamSocket!.send(
      Buffer.concat([
        encodeConnOpen(3),
        encodeSurface(3, 30),
        liveSurfaceBuf,
        encodeCommit(3, 30),
        encodeHandleOpen(3, 99, 'clip'),
        encodeHandleClose(3, 99),
        encodeSurfaceDestroyed(1, 10),
        encodeConnClose(2),
      ]),
      { binary: true },
    );

    await waitForCondition(
      () =>
        shadowFrames.some((f) => f[0] === FRAME_CONN_CLOSE && f.readUInt32LE(1) === 2) &&
        tabFrames.some((f) => f[0] === FRAME_CONN_CLOSE && f.readUInt32LE(1) === 2),
    );

    // ShadowCompositor must receive all video frames
    assert.equal(shadowFrames.filter((f) => f[0] === FRAME_BUFFER).length, 1);
    assert.equal(shadowFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).length, 2);
    assert.equal(shadowFrames.filter((f) => f[0] === FRAME_COMMIT).length, 2);

    // Suspended tab must receive ZERO video frames
    assert.equal(
      tabFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ || f[0] === FRAME_COMMIT),
      false,
      'Suspended viewer must receive zero FRAME_BUFFER, FRAME_BUFFER_LZ, or FRAME_COMMIT frames',
    );

    // Suspended tab must still receive lifecycle and metadata frames
    assert.ok(tabFrames.some((f) => f[0] === FRAME_CONN_OPEN && f.readUInt32LE(1) === 3));
    assert.ok(
      tabFrames.some((f) => f[0] === FRAME_SURFACE && f.readUInt32LE(1) === 3 && f.readUInt32LE(5) === 30),
    );
    assert.ok(tabFrames.some((f) => f[0] === FRAME_HANDLE_OPEN));
    assert.ok(tabFrames.some((f) => f[0] === FRAME_HANDLE_CLOSE));
    assert.ok(
      tabFrames.some(
        (f) =>
          f[0] === FRAME_EVENT &&
          f.readUInt16LE(1) === 3 &&
          f.readUInt32LE(7) === 1 &&
          f.readUInt32LE(11) === 10 &&
          f.readUInt32LE(15) === 0xffffffff,
      ),
      'Suspended viewer must receive SURFACE_DESTROYED event',
    );
    assert.ok(
      tabFrames.some((f) => f[0] === FRAME_CONN_CLOSE && f.readUInt32LE(1) === 2),
      'Suspended viewer must receive FRAME_CONN_CLOSE',
    );

    // 3. Resume (set_suspended(0)): immediately replays live surface buffers only (no FEATURE or SYNCED)
    tabFrames.length = 0;
    tabWs.send(encodeSuspend(0), { binary: true });
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_BUFFER_LZ && f.readUInt32LE(5) === 30));

    assert.equal(
      tabFrames.length,
      1,
      'Resume must replay only the latest buffer for the single remaining live surface (3:30)',
    );
    assert.equal(tabFrames[0].equals(liveSurfaceBuf), true, 'Replayed buffer must match latest live surface buffer');
    assert.equal(
      tabFrames.some((f) => f[0] === FRAME_FEATURE || (f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)),
      false,
      'Resume must not re-send FRAME_FEATURE or EVENT_OP_SYNCED',
    );

    // 4. Normal video fanout resumes after set_suspended(0)
    tabFrames.length = 0;
    const postResumeBuf = encodeRectBuffer(3, 30, 8, 8, 0, 0, 8, 8, 0x66);
    const postResumeCommit = encodeCommit(3, 30);
    upstreamSocket!.send(Buffer.concat([postResumeBuf, postResumeCommit]), { binary: true });
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_COMMIT && f.readUInt32LE(5) === 30));
    assert.equal(tabFrames.filter((f) => f[0] === FRAME_BUFFER).length, 1);
    assert.equal(tabFrames.filter((f) => f[0] === FRAME_COMMIT).length, 1);
  } finally {
    tabWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux backpressure-checks deferred shadow FRAME_ACK up to 320ms ceiling and releases promptly when congestion clears', async () => {
  const upstreamAcks: Array<{ conn: number; serial: number; at: number }> = [];

  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(encodeEvent(13), { binary: true });
        } else if (f[0] === FRAME_ACK && f.length >= 9) {
          upstreamAcks.push({ conn: f.readUInt32LE(1), serial: f.readUInt32LE(5), at: Date.now() });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    deferredShadowAckDeadlineMs: 32,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let humanBufferedAmount = 0;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'local-console';
    if (clientId === 'local-console') {
      Object.defineProperty(ws, 'bufferedAmount', {
        get: () => humanBufferedAmount,
        configurable: true,
      });
    }
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let humanWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    humanWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    // 1. Sustained congestion (> 4 MiB): shadow ACK fallback holds back through the 10-retry / ~320ms ceiling
    humanBufferedAmount = 5 * 1024 * 1024;
    const t0 = Date.now();
    shadowWs.send(encodeAck(7, 300), { binary: true });

    await new Promise<void>((r) => setTimeout(r, 100));
    assert.equal(
      upstreamAcks.some((a) => a.serial === 300),
      false,
      'Shadow ACK fallback must NOT flush at 32ms while real viewer is backpressured',
    );

    await waitForCondition(() => upstreamAcks.some((a) => a.serial === 300), 1000);
    const ack300 = upstreamAcks.find((a) => a.serial === 300)!;
    assert.ok(
      ack300.at - t0 >= 280,
      `Expected shadow ACK fallback to hold back up to ~320ms pacing ceiling, flushed in ${ack300.at - t0}ms`,
    );

    // 2. Transient congestion clears early: shadow ACK releases on the next tick well before 320ms
    const t1 = Date.now();
    shadowWs.send(encodeAck(7, 301), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 70));
    assert.equal(
      upstreamAcks.some((a) => a.serial === 301),
      false,
      'Shadow ACK fallback must remain held while real viewer is still congested',
    );

    humanBufferedAmount = 0;
    await waitForCondition(() => upstreamAcks.some((a) => a.serial === 301), 500);
    const ack301 = upstreamAcks.find((a) => a.serial === 301)!;
    assert.ok(
      ack301.at - t1 < 250,
      `Expected shadow ACK fallback to release promptly once congestion cleared, took ${ack301.at - t1}ms`,
    );
  } finally {
    humanWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux sheds pixel frames per slow viewer above 4 MiB while delivering full frames to fast peers and metadata to slow peers', async () => {
  let upstreamSocket: WebSocket | null = null;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x10),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 25,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let slowBufferedAmount = 0;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'fast-viewer';
    if (clientId === 'slow-viewer') {
      Object.defineProperty(ws, 'bufferedAmount', {
        get: () => slowBufferedAmount,
        configurable: true,
      });
    }
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let fastWs: WebSocket | null = null;
  let slowWs: WebSocket | null = null;
  try {
    fastWs = await connectAndSync('fast-viewer');
    slowWs = await connectAndSync('slow-viewer');

    const fastFrames: Buffer[] = [];
    const slowFrames: Buffer[] = [];
    let slowCloseCode: number | null = null;
    fastWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      fastFrames.push(...splitStreamV2Frames(b));
    });
    slowWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      slowFrames.push(...splitStreamV2Frames(b));
    });
    slowWs.on('close', (code) => {
      slowCloseCode = code;
    });

    // Hold slow viewer above the 4 MiB high-water shedding threshold
    slowBufferedAmount = 5 * 1024 * 1024;

    const totalPixelFrames = 110;
    for (let i = 0; i < totalPixelFrames; i++) {
      const fill = (i % 250) + 1;
      const pixelFrame =
        i % 2 === 0
          ? encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 128, fill)
          : encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, fill);
      upstreamSocket!.send(Buffer.concat([pixelFrame, encodeCommit(1, 10)]), { binary: true });
    }

    // Send surface creation + geometry/title FRAME_EVENT coalesced with a pixel frame
    const titlePayload = Buffer.alloc(12 + 4);
    titlePayload.writeUInt32LE(2, 0);
    titlePayload.writeUInt32LE(20, 4);
    titlePayload.writeUInt32LE(4, 8);
    titlePayload.write('term', 12, 'utf8');
    const titleEvent = encodeEvent(2, titlePayload);
    const sentinelEvent = encodeEvent(99, Buffer.from([1, 2, 3, 4]));
    upstreamSocket!.send(
      Buffer.concat([
        encodeConnOpen(2),
        encodeSurface(2, 20),
        titleEvent,
        encodeRectBufferLz(2, 20, 8, 8, 0, 0, 8, 8, 96, 0x77),
        encodeCommit(2, 20),
        sentinelEvent,
      ]),
      { binary: true },
    );

    await waitForCondition(
      () =>
        fastFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 99) &&
        slowFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 99),
    );

    // Fast viewer must receive every pixel frame and commit
    const fastPixelCount = fastFrames.filter((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ).length;
    const fastCommitCount = fastFrames.filter((f) => f[0] === FRAME_COMMIT).length;
    assert.equal(fastPixelCount, totalPixelFrames + 1, 'Fast viewer must receive all pixel frames');
    assert.equal(fastCommitCount, totalPixelFrames + 1, 'Fast viewer must receive all commit frames');

    // Slow viewer must stay connected beyond 100 frames without code 1008 eviction
    assert.equal(slowCloseCode, null, 'Slow viewer must remain connected without code 1008 eviction');
    assert.equal(mux.viewerCount(), 2, 'Both fast and slow viewers must remain attached');

    // Slow viewer must skip all pixel/commit frames while keeping surface and control frames
    assert.equal(
      slowFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ || f[0] === FRAME_COMMIT),
      false,
      'Slow viewer must skip FRAME_BUFFER, FRAME_BUFFER_LZ, and FRAME_COMMIT while shedding',
    );
    assert.ok(
      slowFrames.some((f) => f[0] === FRAME_CONN_OPEN && f.readUInt32LE(1) === 2),
      'Slow viewer must still receive FRAME_CONN_OPEN while shedding',
    );
    assert.ok(
      slowFrames.some((f) => f[0] === FRAME_SURFACE && f.readUInt32LE(1) === 2 && f.readUInt32LE(5) === 20),
      'Slow viewer must still receive FRAME_SURFACE while shedding',
    );
    assert.ok(
      slowFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 2),
      'Slow viewer must still receive FRAME_EVENT control frames while shedding',
    );
  } finally {
    fastWs?.close();
    slowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux maintains pixel-shedding hysteresis between 1 MiB and 4 MiB and resyncs via drain check when upstream is idle', async () => {
  let upstreamSocket: WebSocket | null = null;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x11),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 25,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let slowBufferedAmount = 0;
  frontWss.on('connection', (ws) => {
    Object.defineProperty(ws, 'bufferedAmount', {
      get: () => slowBufferedAmount,
      configurable: true,
    });
    mux.attachViewer(ws, 'slow-viewer');
  });

  const connectAndSync = () =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let slowWs: WebSocket | null = null;
  try {
    slowWs = await connectAndSync();
    const slowFrames: Buffer[] = [];
    slowWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      slowFrames.push(...splitStreamV2Frames(b));
    });

    // 1. Cross high-water (> 4 MiB) -> enter shedding mode
    slowBufferedAmount = 5 * 1024 * 1024;
    const frameWhileHigh = encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 64, 0x22);
    upstreamSocket!.send(Buffer.concat([frameWhileHigh, encodeEvent(91)]), { binary: true });
    await waitForCondition(() => slowFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 91));
    assert.equal(
      slowFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ),
      false,
      'Must shed pixel frame above 4 MiB high-water threshold',
    );

    // 2. Drop to 2 MiB (between 1 MiB low-water and 4 MiB high-water) -> must remain shedding due to hysteresis
    slowFrames.length = 0;
    slowBufferedAmount = 2 * 1024 * 1024;
    const latestSurfaceBuf = encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 64, 0x33);
    upstreamSocket!.send(Buffer.concat([latestSurfaceBuf, encodeCommit(1, 10), encodeEvent(92)]), { binary: true });
    await waitForCondition(() => slowFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 92));
    assert.equal(
      slowFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ || f[0] === FRAME_COMMIT),
      false,
      'Must remain in shedding mode while bufferedAmount stays between 1 MiB and 4 MiB',
    );

    // 3. Drop to <= 1 MiB while upstream sends NO new frames -> periodic drain check must resync from ledger
    slowFrames.length = 0;
    slowBufferedAmount = 1 * 1024 * 1024;
    await waitForCondition(() => slowFrames.some((f) => f[0] === FRAME_BUFFER_LZ), 1000);
    assert.equal(slowFrames.length, 1, 'Idle drain resync must replay the latest surface buffer');
    assert.equal(
      slowFrames[0].equals(latestSurfaceBuf),
      true,
      'Replayed buffer must match latest surface buffer in DisplayProtocolLedger',
    );

    // 4. Subsequent live pixel frames flow normally
    slowFrames.length = 0;
    const postRecoveryBuf = encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x44);
    const postRecoveryCommit = encodeCommit(1, 10);
    upstreamSocket!.send(Buffer.concat([postRecoveryBuf, postRecoveryCommit]), { binary: true });
    await waitForCondition(() => slowFrames.some((f) => f[0] === FRAME_COMMIT));
    assert.equal(slowFrames.filter((f) => f[0] === FRAME_BUFFER).length, 1);
    assert.equal(slowFrames.filter((f) => f[0] === FRAME_COMMIT).length, 1);
  } finally {
    slowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux keeps explicit suspend independent from pixel shedding until resume and drain below low-water', async () => {
  let upstreamSocket: WebSocket | null = null;
  let sentinelCalls = 0;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x10),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        } else if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 33) {
          sentinelCalls += 1;
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 25,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let tabBufferedAmount = 0;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'local-console';
    if (clientId === 'local-console') {
      Object.defineProperty(ws, 'bufferedAmount', {
        get: () => tabBufferedAmount,
        configurable: true,
      });
    }
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  const encodeSuspend = (flag: number) => {
    const p = Buffer.alloc(4);
    p.writeUInt32LE(flag, 0);
    return encodeCall(5, p);
  };

  let tabWs: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  try {
    tabWs = await connectAndSync('local-console');
    shadowWs = await connectAndSync('__hi0_shadow__');

    const tabFrames: Buffer[] = [];
    tabWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      tabFrames.push(...splitStreamV2Frames(b));
    });

    // Part A: Enter pixel shedding, then explicitly suspend -> draining while suspended must NOT replay
    tabBufferedAmount = 5 * 1024 * 1024;
    const bufA = encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 64, 0x51);
    upstreamSocket!.send(Buffer.concat([bufA, encodeEvent(93)]), { binary: true });
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 93));

    tabFrames.length = 0;
    tabWs.send(Buffer.concat([encodeSuspend(1), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 1);

    // Drain to 0 while still suspended -> must NOT replay until set_suspended(0)
    tabBufferedAmount = 0;
    await new Promise<void>((r) => setTimeout(r, 80));
    assert.equal(
      tabFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ),
      false,
      'Explicitly suspended viewer must not receive buffer replay when socket drains',
    );

    // Resume (set_suspended(0)) while already drained -> replays immediately
    tabWs.send(encodeSuspend(0), { binary: true });
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_BUFFER_LZ));
    assert.equal(tabFrames[0].equals(bufA), true, 'Resume after drain must replay latest surface buffer');

    // Part B: Suspend, become backpressured (> 4 MiB), then send set_suspended(0) while still backpressured
    tabFrames.length = 0;
    tabWs.send(Buffer.concat([encodeSuspend(1), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 2);

    tabBufferedAmount = 5 * 1024 * 1024;
    const bufB = encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 64, 0x62);
    upstreamSocket!.send(Buffer.concat([bufB, encodeEvent(94)]), { binary: true });
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 94));
    tabFrames.length = 0;

    // Send set_suspended(0) while bufferedAmount is still 5 MiB -> must defer replay until drained <= 1 MiB
    tabWs.send(Buffer.concat([encodeSuspend(0), encodeCall(33, Buffer.alloc(4))]), { binary: true });
    await waitForCondition(() => sentinelCalls === 3);
    await new Promise<void>((r) => setTimeout(r, 60));
    assert.equal(
      tabFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ),
      false,
      'Backpressured viewer must not receive replay immediately on set_suspended(0) while above high-water',
    );

    // Drop to 2 MiB (still above 1 MiB low-water) -> still no replay
    tabBufferedAmount = 2 * 1024 * 1024;
    await new Promise<void>((r) => setTimeout(r, 60));
    assert.equal(
      tabFrames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_BUFFER_LZ),
      false,
      'Backpressured viewer must not receive replay while still above 1 MiB low-water',
    );

    // Drain below 1 MiB low-water -> drain check replays latest buffer
    tabBufferedAmount = 512 * 1024;
    await waitForCondition(() => tabFrames.some((f) => f[0] === FRAME_BUFFER_LZ), 1000);
    assert.equal(tabFrames[0].equals(bufB), true, 'Viewer must receive replay once resumed and drained <= 1 MiB');
  } finally {
    tabWs?.close();
    shadowWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('DisplayMux never sheds pixels for shadow viewer and clears drain check timers on viewer disconnect and upstream close', async () => {
  let upstreamServerSocket: WebSocket | null = null;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    upstreamServerSocket = ws;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 10_000,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'slow-a';
    // Hold ALL viewers (including shadow) above 4 MiB
    Object.defineProperty(ws, 'bufferedAmount', {
      get: () => 5 * 1024 * 1024,
      configurable: true,
    });
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) {
          resolve(ws);
        }
      });
    });

  let shadowWs: WebSocket | null = null;
  let slowA: WebSocket | null = null;
  let slowB: WebSocket | null = null;
  try {
    shadowWs = await connectAndSync('__hi0_shadow__');
    slowA = await connectAndSync('slow-a');
    slowB = await connectAndSync('slow-b');

    const shadowFrames: Buffer[] = [];
    shadowWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      shadowFrames.push(...splitStreamV2Frames(b));
    });

    const pixelFrame = encodeRectBufferLz(1, 10, 8, 8, 0, 0, 8, 8, 64, 0x88);
    upstreamServerSocket!.send(Buffer.concat([pixelFrame, encodeCommit(1, 10)]), { binary: true });

    await waitForCondition(() => shadowFrames.some((f) => f[0] === FRAME_COMMIT));
    assert.equal(
      shadowFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).length,
      1,
      'Shadow viewer must never shed pixel frames even when bufferedAmount > 4 MiB',
    );

    const internals = mux as unknown as {
      sheddingDrainTimers: Map<number, ReturnType<typeof setTimeout>>;
    };
    await waitForCondition(() => internals.sheddingDrainTimers.size === 2);
    assert.equal(
      internals.sheddingDrainTimers.size,
      2,
      'Only the two non-shadow slow viewers must have drain check timers',
    );

    // Disconnect one slow viewer -> removeViewer must clear its drain check timer
    slowA.close();
    await waitForCondition(() => internals.sheddingDrainTimers.size === 1);

    // Close upstream -> resetUpstreamState must clear remaining drain check timers
    upstreamServerSocket!.close(1011, 'upstream closed');
    await waitForCondition(() => !mux.hasUpstream());
    assert.equal(
      internals.sheddingDrainTimers.size,
      0,
      'All shedding drain check timers must be cleared on upstream close',
    );
  } finally {
    shadowWs?.terminate();
    slowA?.terminate();
    slowB?.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});
