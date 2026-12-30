import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { DesktopEventsPayload } from '@hi0/protocol';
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
  FRAME_SURFACE,
  splitStreamV2Frames,
} from '../src/display-mux.ts';
import { createHubServer } from '../src/server.ts';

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

test('DisplayProtocolLedger ring buffer evicts incremental patches in exact O(1) order under frame and byte limits', () => {
  // 1. MAX_SURFACE_BUFFER_FRAMES (32): base + 40 patches -> keeps base + patches 10..40 in order
  const ledger = new DisplayProtocolLedger();
  const base = encodeRectBuffer(1, 1, 100, 100, 0, 0, 100, 100, 0);
  ledger.ingest(base, { immutable: true });

  for (let i = 1; i <= 40; i++) {
    const patch = encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, i);
    ledger.ingest(patch, { immutable: true });
  }

  const snap = ledger.buildSnapshotFrames();
  assert.equal(snap.length, 32, 'Must cap retained frames at MAX_SURFACE_BUFFER_FRAMES (32)');
  assert.equal(snap[0][37], 0, 'Must preserve base full frame at index 0');
  const patchTags = snap.slice(1).map((f) => f[37]);
  const expectedTags = Array.from({ length: 31 }, (_, idx) => idx + 10);
  assert.deepEqual(patchTags, expectedTags, 'Must retain the 31 newest patches in exact chronological order');

  // Full replace clears patch ring and resets cleanly
  const replacement = encodeRectBuffer(1, 1, 100, 100, 0, 0, 100, 100, 0xfe);
  ledger.ingest(replacement, { immutable: true });
  const afterReplace = ledger.buildSnapshotFrames();
  assert.equal(afterReplace.length, 1);
  assert.equal(afterReplace[0], replacement);

  const postReplacePatch = encodeRectBuffer(1, 1, 100, 100, 0, 0, 4, 4, 0xfd);
  ledger.ingest(postReplacePatch, { immutable: true });
  assert.deepEqual(
    ledger.buildSnapshotFrames().map((f) => f[37]),
    [0xfe, 0xfd],
  );

  // 2. MAX_SURFACE_BUFFER_BYTES (6 MiB): drops oldest patches while preserving base when possible
  const byteLedger = new DisplayProtocolLedger();
  const mib = 1024 * 1024;
  // Base = 2 MiB (full replace)
  const base2M = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 1000, 1000, 2 * mib - 45, 0x01);
  byteLedger.ingest(base2M, { immutable: true });
  // 3 patches of 1 MiB each -> total 5 MiB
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

  // Add 2.5 MiB patch -> 7.5 MiB > 6 MiB -> evicts p1 (6.5) and p2 (5.5 <= 6 MiB), keeps [base2M, p3, p4]
  const p4 = encodeRectBufferLz(2, 1, 1000, 1000, 0, 0, 100, 100, Math.floor(2.5 * mib) - 45, 0x05);
  byteLedger.ingest(p4, { immutable: true });
  assert.deepEqual(
    byteLedger.buildSnapshotFrames().map((f) => f[45]),
    [0x01, 0x04, 0x05],
    'Byte-limit eviction must drop oldest patches while preserving base when <= 6 MiB',
  );

  // 3. MAX_SURFACE_BUFFER_BYTES when only 2 frames remain: drops base and promotes patch to base
  const promoteLedger = new DisplayProtocolLedger();
  const base4M = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 1000, 1000, 4 * mib - 45, 0x10);
  const patch3M = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 500, 500, 3 * mib - 45, 0x20);
  promoteLedger.ingest(base4M, { immutable: true });
  promoteLedger.ingest(patch3M, { immutable: true });
  const afterPromote = promoteLedger.buildSnapshotFrames();
  assert.equal(afterPromote.length, 1, 'Must drop base and promote single remaining patch when 2 frames exceed 6 MiB');
  assert.equal(afterPromote[0], patch3M);

  // Appending another small patch after promotion keeps [promotedBase, nextPatch]
  const afterPatch = encodeRectBufferLz(3, 1, 1000, 1000, 0, 0, 100, 100, 1024, 0x30);
  promoteLedger.ingest(afterPatch, { immutable: true });
  assert.deepEqual(
    promoteLedger.buildSnapshotFrames().map((f) => f[45]),
    [0x20, 0x30],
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

function encodeSurfaceTextEvent(op: number, conn: number, surface: number, text: string): Buffer {
  const textBuf = Buffer.from(text, 'utf8');
  const payload = Buffer.alloc(12 + textBuf.length);
  payload.writeUInt32LE(conn, 0);
  payload.writeUInt32LE(surface, 4);
  payload.writeUInt32LE(textBuf.length, 8);
  textBuf.copy(payload, 12);
  return encodeEvent(op, payload);
}

function encodeSurfaceConfigureEvent(conn: number, surface: number, serial: number, w: number, h: number): Buffer {
  const payload = Buffer.alloc(28);
  payload.writeUInt32LE(conn, 0);
  payload.writeUInt32LE(surface, 4);
  payload.writeUInt32LE(serial, 8);
  payload.writeInt32LE(w, 12);
  payload.writeInt32LE(h, 16);
  payload.writeUInt32LE(0, 20);
  payload.writeUInt32LE(0, 24);
  return encodeEvent(17, payload);
}

test('DisplayProtocolLedger.buildSnapshotFrames filters strictly by surfaceFilter and rejects malformed keys', () => {
  const ledger = new DisplayProtocolLedger();
  ledger.ingest(
    Buffer.concat([
      encodeFeature(4),
      encodeConnOpen(1),
      encodeConnOpen(2),
      encodeSurface(1, 3),
      encodeSurface(1, 4),
      encodeSurface(2, 9),
      encodeSurfaceTextEvent(14, 1, 3, 'app-a'),
      encodeSurfaceTextEvent(2, 1, 3, 'Title A'),
      encodeSurfaceTextEvent(2, 1, 4, 'Title B'),
      encodeSurfaceTextEvent(2, 2, 9, 'Title C'),
      encodeRectBuffer(1, 3, 4, 4, 0, 0, 4, 4, 0x11),
      encodeRectBuffer(1, 4, 4, 4, 0, 0, 4, 4, 0x22),
      encodeRectBuffer(2, 9, 4, 4, 0, 0, 4, 4, 0x33),
      encodeEvent(13),
    ]),
  );

  // Unfiltered preserves full snapshot
  assert.equal(ledger.buildSnapshotFrames().length, 14);

  // Filtered to 1:3 excludes conn 2 and surface 1:4
  const snap13 = ledger.buildSnapshotFrames('1:3');
  assert.deepEqual(
    snap13.map((f) => f[0]),
    [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_EVENT, FRAME_EVENT, FRAME_BUFFER, FRAME_EVENT],
  );
  assert.equal(snap13[1].readUInt32LE(1), 1);
  assert.equal(snap13[2].readUInt32LE(1), 1);
  assert.equal(snap13[2].readUInt32LE(5), 3);
  assert.equal(snap13[3].readUInt16LE(1), 14);
  assert.equal(snap13[4].readUInt16LE(1), 2);
  assert.equal(snap13[5].readUInt32LE(5), 3);
  assert.equal(snap13[5][37], 0x11);
  assert.equal(snap13[6].readUInt16LE(1), 13);

  // Filtered to 2:9 excludes conn 1 and its surfaces
  const snap29 = ledger.buildSnapshotFrames('2:9');
  assert.deepEqual(
    snap29.map((f) => f[0]),
    [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_EVENT, FRAME_BUFFER, FRAME_EVENT],
  );
  assert.equal(snap29[1].readUInt32LE(1), 2);
  assert.equal(snap29[2].readUInt32LE(1), 2);
  assert.equal(snap29[2].readUInt32LE(5), 9);
  assert.equal(snap29[4][37], 0x33);

  // Malformed filter strings return [] without leaking unfiltered state
  assert.deepEqual(ledger.buildSnapshotFrames(''), []);
  assert.deepEqual(ledger.buildSnapshotFrames('invalid'), []);
  assert.deepEqual(ledger.buildSnapshotFrames('-1:3'), []);
  assert.deepEqual(ledger.buildSnapshotFrames('1:2:3'), []);
});

test('DisplayMux rejects malformed surfaceFilter values cleanly without opening upstream', async () => {
  const mux = new DisplayMux({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    canForwardInput: () => true,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  const badFilters: Array<{ surfaceFilter: { conn: number; surface: number } | string }> = [
    { surfaceFilter: 'not-a-key' },
    { surfaceFilter: '' },
    { surfaceFilter: '-1:2' },
    { surfaceFilter: '1:2:3' },
    { surfaceFilter: { conn: -1, surface: 2 } },
    { surfaceFilter: { conn: 1.5, surface: 2 } },
  ];
  let idx = 0;
  frontWss.on('connection', (ws) => {
    const opt = badFilters[idx++];
    mux.attachViewer(ws, 'local-console', opt);
  });

  try {
    for (let i = 0; i < badFilters.length; i += 1) {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}`);
      const code = await new Promise<number>((resolve) => ws.once('close', (c) => resolve(c)));
      assert.equal(code, 1008, `Malformed surfaceFilter #${i} must close with 1008`);
    }
    assert.equal(mux.viewerCount(), 0);
    assert.equal(mux.hasUpstream(), false);
  } finally {
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
  }
});

test('DisplayMux isolates single-window surfaceFilter across initial stream, incremental broadcast, reconnect replay, and disconnect cleanup', async () => {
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
              encodeConnOpen(7),
              encodeConnOpen(8),
              encodeSurface(7, 2),
              encodeSurface(7, 9),
              encodeSurface(8, 5),
              encodeSurfaceTextEvent(2, 7, 2, 'Window 7:2'),
              encodeSurfaceTextEvent(2, 7, 9, 'Window 7:9'),
              encodeSurfaceTextEvent(2, 8, 5, 'Window 8:5'),
              encodeRectBuffer(7, 2, 4, 4, 0, 0, 4, 4, 0x11),
              encodeRectBuffer(7, 9, 4, 4, 0, 0, 4, 4, 0x22),
              encodeRectBuffer(8, 5, 4, 4, 0, 0, 4, 4, 0x33),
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

  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const mode = u.searchParams.get('mode');
    if (mode === 'obj-7-2') {
      mux.attachViewer(ws, 'viewer-a', { surfaceFilter: { conn: 7, surface: 2 } });
    } else if (mode === 'str-8-5') {
      mux.attachViewer(ws, 'viewer-b', { surfaceFilter: '8:5' });
    } else if (mode === 'str-7-2') {
      mux.attachViewer(ws, 'viewer-a-reconnect', { surfaceFilter: '7:2' });
    } else {
      mux.attachViewer(ws, 'viewer-all');
    }
  });

  const collectFrames = (ws: WebSocket): Buffer[] => {
    const frames: Buffer[] = [];
    ws.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      frames.push(...splitStreamV2Frames(b));
    });
    return frames;
  };

  let vA: WebSocket | null = null;
  let vB: WebSocket | null = null;
  let vAReconnect: WebSocket | null = null;
  try {
    vA = new WebSocket(`ws://127.0.0.1:${frontPort}/?mode=obj-7-2`);
    const framesA = collectFrames(vA);
    await new Promise<void>((r) => vA!.once('open', r));

    vB = new WebSocket(`ws://127.0.0.1:${frontPort}/?mode=str-8-5`);
    const framesB = collectFrames(vB);
    await new Promise<void>((r) => vB!.once('open', r));

    // Trigger upstream init from Viewer A
    vA.send(encodeCall(1, Buffer.alloc(12)), { binary: true });

    await waitForCondition(
      () =>
        framesA.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13) &&
        framesB.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13),
    );

    // 1. Initial stream filtering
    assert.deepEqual(
      framesA.map((f) => f[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_EVENT, FRAME_BUFFER, FRAME_EVENT],
    );
    assert.equal(framesA[1].readUInt32LE(1), 7);
    assert.equal(framesA[2].readUInt32LE(5), 2);
    assert.equal(framesA[4][37], 0x11);

    assert.deepEqual(
      framesB.map((f) => f[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_EVENT, FRAME_BUFFER, FRAME_EVENT],
    );
    assert.equal(framesB[1].readUInt32LE(1), 8);
    assert.equal(framesB[2].readUInt32LE(5), 5);
    assert.equal(framesB[4][37], 0x33);

    // 2. Incremental broadcast isolation across 2 concurrent filtered viewers + skip empty send
    framesA.length = 0;
    framesB.length = 0;

    // First send a foreign-only batch for 7:9 + non-surface event op=5 -> neither A nor B should receive anything
    let sentWhileZeroA = false;
    let sentWhileZeroB = false;
    const onMsgA = () => {
      sentWhileZeroA = true;
    };
    const onMsgB = () => {
      sentWhileZeroB = true;
    };
    vA.once('message', onMsgA);
    vB.once('message', onMsgB);

    upstreamSocket!.send(
      Buffer.concat([
        encodeSurface(7, 9),
        encodeRectBuffer(7, 9, 4, 4, 0, 0, 4, 4, 0x44),
        encodeCommit(7, 9),
        encodeEvent(5, Buffer.alloc(8)),
      ]),
      { binary: true },
    );
    await new Promise<void>((r) => setTimeout(r, 25));
    assert.equal(sentWhileZeroA, false, 'Viewer A must not receive a message when 0 frames match');
    assert.equal(sentWhileZeroB, false, 'Viewer B must not receive a message when 0 frames match');
    vA.off('message', onMsgA);
    vB.off('message', onMsgB);

    // Now send a mixed batch targeting 7:2, 8:5, and 7:9 simultaneously
    upstreamSocket!.send(
      Buffer.concat([
        encodeRectBuffer(7, 2, 4, 4, 0, 0, 4, 4, 0x55),
        encodeCommit(7, 2),
        encodeSurfaceConfigureEvent(7, 2, 10, 800, 600),
        encodeRectBufferLz(8, 5, 4, 4, 0, 0, 4, 4, 16, 0x66),
        encodeCommit(8, 5),
        encodeSurfaceConfigureEvent(7, 9, 11, 400, 300),
        encodeConnClose(8),
      ]),
      { binary: true },
    );

    await waitForCondition(() => framesA.length >= 3 && framesB.length >= 3);
    assert.deepEqual(
      framesA.map((f) => f[0]),
      [FRAME_BUFFER, FRAME_COMMIT, FRAME_EVENT],
    );
    assert.equal(framesA[0][37], 0x55);
    assert.equal(framesA[1].readUInt32LE(5), 2);
    assert.equal(framesA[2].readUInt16LE(1), 17);
    assert.equal(framesA[2].readUInt32LE(11), 2);

    assert.deepEqual(
      framesB.map((f) => f[0]),
      [FRAME_BUFFER_LZ, FRAME_COMMIT, FRAME_CONN_CLOSE],
    );
    assert.equal(framesB[0].readUInt32LE(5), 5);
    assert.equal(framesB[1].readUInt32LE(5), 5);
    assert.equal(framesB[2].readUInt32LE(1), 8);

    // 3. Reconnect replay excludes foreign surfaces and closed connections
    vAReconnect = new WebSocket(`ws://127.0.0.1:${frontPort}/?mode=str-7-2`);
    const framesAReconnect = collectFrames(vAReconnect);
    await waitForCondition(() =>
      framesAReconnect.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13),
    );
    assert.deepEqual(
      framesAReconnect.map((f) => f[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_EVENT, FRAME_EVENT, FRAME_BUFFER, FRAME_EVENT],
    );
    assert.equal(framesAReconnect[1].readUInt32LE(1), 7);
    assert.equal(framesAReconnect[2].readUInt32LE(5), 2);
    assert.equal(framesAReconnect[3].readUInt16LE(1), 2);
    assert.equal(framesAReconnect[4].readUInt16LE(1), 17);
    assert.equal(framesAReconnect[5][37], 0x55);
    assert.equal(framesAReconnect[6].readUInt16LE(1), 13);

    // 4. Viewer disconnect cleanup
    assert.equal(mux.viewerCount(), 3);
    vA.close();
    await waitForCondition(() => mux.viewerCount() === 2);
    assert.equal(mux.hasUpstream(), true);

    vB.close();
    vAReconnect.close();
    await waitForCondition(() => mux.viewerCount() === 0);
    assert.equal(mux.hasUpstream(), false);
  } finally {
    vA?.close();
    vB?.close();
    vAReconnect?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('server.ts wires /ws/display surfaceFilter & surfaceKey, arbiter attention sync, and outputs deliverable SSE notifications', async () => {
  const baseDataDir = mkdtempSync(join(tmpdir(), 'hi0-m3a-server-data-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'hi0-m3a-server-ws-'));
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;

  mockUpstream.on('connection', (ws) => {
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const f of splitStreamV2Frames(buf)) {
        if (f[0] === FRAME_CALL && f.readUInt16LE(1) === 1) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(3),
              encodeConnOpen(4),
              encodeSurface(3, 1),
              encodeSurface(4, 2),
              encodeRectBuffer(3, 1, 2, 2, 0, 0, 2, 2, 0x71),
              encodeRectBuffer(4, 2, 2, 2, 0, 0, 2, 2, 0x82),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      }
    });
  });

  const refs: {
    releaseTurn: (() => void) | null;
    sseReq: ReturnType<typeof httpRequest> | null;
  } = {
    releaseTurn: null,
    sseReq: null,
  };
  const hub = await createHubServer({
    port: 0,
    baseDataDir,
    workspaceDir,
    hostBrowser: null,
    upstreamDisplayWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    managedAgentHooks: {
      turnExecutor: (ctx) =>
        new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
          refs.releaseTurn = () => resolve({ text: 'Done', stopReason: 'end_turn' });
        }),
    },
  });

  const ssePayloads: DesktopEventsPayload[] = [];
  let sseBuffer = '';
  let ws31: WebSocket | null = null;
  let ws42: WebSocket | null = null;

  try {
    // 1. /ws/display?surfaceFilter=3:1 and /ws/display?surfaceKey=4:2
    ws31 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/display?sessionToken=${encodeURIComponent(hub.sessionToken)}&surfaceFilter=3:1`,
    );
    const frames31: Buffer[] = [];
    ws31.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      frames31.push(...splitStreamV2Frames(b));
    });
    await new Promise<void>((r) => ws31!.once('open', r));
    ws31.send(encodeCall(1, Buffer.alloc(12)), { binary: true });
    await waitForCondition(() =>
      frames31.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13),
    );

    assert.deepEqual(
      frames31.map((f) => f[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_BUFFER, FRAME_EVENT],
    );
    assert.equal(frames31[1].readUInt32LE(1), 3);
    assert.equal(frames31[2].readUInt32LE(5), 1);
    assert.equal(frames31[3][37], 0x71);

    ws42 = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/display?sessionToken=${encodeURIComponent(hub.sessionToken)}&surfaceKey=4:2`,
    );
    const frames42: Buffer[] = [];
    ws42.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      frames42.push(...splitStreamV2Frames(b));
    });
    await waitForCondition(() =>
      frames42.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13),
    );
    assert.deepEqual(
      frames42.map((f) => f[0]),
      [FRAME_FEATURE, FRAME_CONN_OPEN, FRAME_SURFACE, FRAME_BUFFER, FRAME_EVENT],
    );
    assert.equal(frames42[1].readUInt32LE(1), 4);
    assert.equal(frames42[2].readUInt32LE(5), 2);
    assert.equal(frames42[3][37], 0x82);

    // 2. Desktop SSE receives L3 needs_you on /api/control/takeover & clears on /api/control/handback,
    //    and receives deliverableUpdated on POST /api/outputs
    await new Promise<void>((resolveSse, rejectSse) => {
      const req = httpRequest(
        `${hub.url}/api/managed/desktop/events`,
        {
          method: 'GET',
          headers: { 'X-Hi0-Session-Token': hub.sessionToken },
        },
        (res) => {
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            sseBuffer += chunk;
            let idx: number;
            while ((idx = sseBuffer.indexOf('\n\n')) !== -1) {
              const frame = sseBuffer.slice(0, idx);
              sseBuffer = sseBuffer.slice(idx + 2);
              for (const line of frame.split('\n')) {
                if (line.startsWith('data:')) {
                  const raw = line.slice(5).trim();
                  if (raw) ssePayloads.push(JSON.parse(raw) as DesktopEventsPayload);
                }
              }
            }
          });
          resolveSse();
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') rejectSse(err);
      });
      req.end();
      refs.sseReq = req;
    });

    await waitForCondition(() => ssePayloads.length >= 1);

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };
    const createRes = await fetch(`${hub.url}/api/managed/sessions`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: { text: 'Active background task' } }),
    });
    assert.equal(createRes.status, 201);
    await waitForCondition(() => ssePayloads.some((p) => p.tasks.some((t) => t.status === 'running')));

    const takeoverRes = await fetch(`${hub.url}/api/control/takeover`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ clientId: 'hi0-fusion-shell', locked: true }),
    });
    assert.equal(takeoverRes.status, 200);
    await waitForCondition(() => ssePayloads.some((p) => p.attention?.kind === 'needs_you'));

    const handbackRes = await fetch(`${hub.url}/api/control/handback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(handbackRes.status, 200);
    await waitForCondition(
      () => ssePayloads[ssePayloads.length - 1]?.attention === null,
    );

    const outRes = await fetch(`${hub.url}/api/outputs`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Live Report',
        filename: 'live-report.html',
        content: '<!doctype html><html><body><h1>Hi0</h1></body></html>',
      }),
    });
    assert.equal(outRes.status, 200);
    await waitForCondition(() =>
      ssePayloads.some(
        (p) =>
          p.deliverableUpdated?.title === 'Live Report' &&
          typeof p.deliverableUpdated.previewUrl === 'string' &&
          p.deliverableUpdated.previewUrl.includes('/preview/'),
      ),
    );
  } finally {
    refs.releaseTurn?.();
    refs.sseReq?.destroy();
    ws31?.close();
    ws42?.close();
    await hub.close();
    await new Promise<void>((r) => mockUpstream.close(() => r()));
    rmSync(baseDataDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});
