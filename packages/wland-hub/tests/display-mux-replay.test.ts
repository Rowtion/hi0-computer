import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DisplayMux,
  DisplayProtocolLedger,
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

const MIB = 1024 * 1024;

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

function encodeCall(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_CALL;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

function encodeSuspend(flag: number): Buffer {
  const p = Buffer.alloc(4);
  p.writeUInt32LE(flag, 0);
  return encodeCall(5, p);
}

function encodeCommit(conn: number, surface: number): Buffer {
  const b = Buffer.alloc(25);
  b[0] = FRAME_COMMIT;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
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
  const b = Buffer.alloc(21 + 16 + 8 + compLen);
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

function encodeSizedFullLz(conn: number, surface: number, totalBytes: number, tag: number): Buffer {
  return encodeRectBufferLz(conn, surface, 1000, 1000, 0, 0, 1000, 1000, Math.max(1, totalBytes - 45), tag);
}

function encodeSizedPatchLz(conn: number, surface: number, totalBytes: number, tag: number): Buffer {
  return encodeRectBufferLz(conn, surface, 1000, 1000, 0, 0, 100, 100, Math.max(1, totalBytes - 45), tag);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

function attachBufferedTracker(ws: WebSocket, initialBuffered: () => number, setBuffered: (v: number) => void): void {
  Object.defineProperty(ws, 'bufferedAmount', {
    get: () => initialBuffered(),
    configurable: true,
  });
  const origSend = ws.send.bind(ws);
  ws.send = ((...args: Parameters<WebSocket['send']>) => {
    const data = args[0];
    const len = Buffer.isBuffer(data) ? data.byteLength : Buffer.byteLength(String(data));
    setBuffered(initialBuffered() + len);
    return origSend(...args);
  }) as WebSocket['send'];
}

test('DisplayProtocolLedger enforces global cross-surface byte cap and accurate accounting on drop and reset', () => {
  const ledger = new DisplayProtocolLedger({
    maxSurfaceBufferBytes: 6 * MIB,
    maxTotalSurfaceBufferBytes: 10 * MIB,
  });

  // 3 surfaces of 4 MiB each -> surface 1 is evicted when surface 3 pushes total to 12 MiB > 10 MiB
  const s1 = encodeSizedFullLz(1, 1, 4 * MIB, 0x11);
  const s2 = encodeSizedFullLz(1, 2, 4 * MIB, 0x22);
  const s3 = encodeSizedFullLz(1, 3, 4 * MIB, 0x33);

  ledger.ingest(s1, { immutable: true });
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 4 * MIB);

  ledger.ingest(s2, { immutable: true });
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 8 * MIB);

  ledger.ingest(s3, { immutable: true });
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 8 * MIB);
  assert.equal(ledger.isSurfacePendingFullResync(1, 1), true, 'Oldest surface must be marked for full resync');
  assert.equal(ledger.isSurfacePendingFullResync(1, 2), false);
  assert.equal(ledger.isSurfacePendingFullResync(1, 3), false);
  assert.deepEqual(
    ledger.buildSurfaceBufferFrames().map((f) => f[45]),
    [0x22, 0x33],
  );

  // Dirty-rect patch on evicted surface 1 must be ignored until a full-replace arrives
  ledger.ingest(encodeSizedPatchLz(1, 1, 256 * 1024, 0x12), { immutable: true });
  assert.equal(ledger.isSurfacePendingFullResync(1, 1), true);
  assert.deepEqual(
    ledger.buildSurfaceBufferFrames().map((f) => f[45]),
    [0x22, 0x33],
  );

  // Full-replace on surface 1 (2 MiB) fits within 10 MiB total (4 + 4 + 2 = 10 MiB) and clears pending resync
  ledger.ingest(encodeSizedFullLz(1, 1, 2 * MIB, 0x13), { immutable: true });
  assert.equal(ledger.isSurfacePendingFullResync(1, 1), false);
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 10 * MIB);

  // Connection close drops all surfaces for conn 1 and zeroes total bytes
  ledger.ingest(encodeConnClose(1));
  assert.equal(ledger.getTotalSurfaceBufferBytes(), 0);
  assert.equal(ledger.buildSurfaceBufferFrames().length, 0);
});

test('Single-surface 5.52 MiB shedding exit at 0.50 MiB paces replay under 4 MiB without re-entering shedding', async () => {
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
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 10), encodeEvent(13)]), {
            binary: true,
          });
        }
      }
    });
  });

  const logs: string[] = [];
  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 15,
    log: (m) => logs.push(m),
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let buffered = 0;
  let peakBufferedDuringRecovery = 0;
  let trackingRecovery = false;
  frontWss.on('connection', (ws) => {
    attachBufferedTracker(
      ws,
      () => buffered,
      (v) => {
        buffered = v;
        if (trackingRecovery && v > peakBufferedDuringRecovery) {
          peakBufferedDuringRecovery = v;
        }
      },
    );
    mux.attachViewer(ws, 'slow-viewer');
  });

  let viewerWs: WebSocket | null = null;
  try {
    viewerWs = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      viewerWs!.on('open', () => viewerWs!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      viewerWs!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    const received: Buffer[] = [];
    viewerWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      received.push(...splitStreamV2Frames(b));
    });

    // Enter pixel shedding (> 4 MiB) and accumulate 5.52 MiB on a single surface (2.0 + 1.2 + 1.2 + 1.12 MiB)
    buffered = 5 * MIB;
    const base = encodeSizedFullLz(1, 10, Math.round(2.0 * MIB), 0x01);
    const p1 = encodeSizedPatchLz(1, 10, Math.round(1.2 * MIB), 0x02);
    const p2 = encodeSizedPatchLz(1, 10, Math.round(1.2 * MIB), 0x03);
    const p3 = encodeSizedPatchLz(1, 10, Math.round(1.12 * MIB), 0x04);
    upstreamSocket!.send(base, { binary: true });
    upstreamSocket!.send(p1, { binary: true });
    upstreamSocket!.send(p2, { binary: true });
    upstreamSocket!.send(Buffer.concat([p3, encodeEvent(91)]), { binary: true });
    await waitForCondition(() => received.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 91));
    assert.equal(received.filter((f) => f[0] === FRAME_BUFFER_LZ).length, 0);

    const sheddingEntriesBefore = logs.filter((l) => l.includes('pixel shedding entered')).length;
    assert.equal(sheddingEntriesBefore, 1);

    // Drain to 0.50 MiB and simulate steady socket draining on each step
    received.length = 0;
    buffered = Math.round(0.5 * MIB);
    trackingRecovery = true;

    // Wait for first paced chunk (must NOT send all 4 frames at once)
    await waitForCondition(() => received.filter((f) => f[0] === FRAME_BUFFER_LZ).length >= 1);
    assert.ok(
      received.filter((f) => f[0] === FRAME_BUFFER_LZ).length < 4,
      'First paced replay chunk must not dump all 5.52 MiB synchronously',
    );
    assert.ok(peakBufferedDuringRecovery < 4 * MIB, `Peak buffered (${peakBufferedDuringRecovery}) must stay below 4 MiB`);

    // Simulate socket draining to 0.50 MiB repeatedly until all 4 frames arrive
    const drainInterval = setInterval(() => {
      if (buffered > Math.round(0.5 * MIB)) {
        buffered = Math.round(0.5 * MIB);
      }
    }, 20);
    try {
      await waitForCondition(() => received.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 4);
    } finally {
      clearInterval(drainInterval);
    }

    assert.deepEqual(
      received.filter((f) => f[0] === FRAME_BUFFER_LZ).map((f) => f[45]),
      [0x01, 0x02, 0x03, 0x04],
      'All 4 contiguous frames must arrive in order',
    );
    assert.ok(
      peakBufferedDuringRecovery <= 3 * MIB,
      `Peak buffered during recovery (${peakBufferedDuringRecovery}) must stay within 3 MiB replay budget`,
    );

    // Send a subsequent live frame -> must NOT re-enter pixel shedding!
    const liveFrame = encodeSizedPatchLz(1, 10, 128 * 1024, 0x05);
    upstreamSocket!.send(liveFrame, { binary: true });
    await waitForCondition(() => received.some((f) => f[0] === FRAME_BUFFER_LZ && f[45] === 0x05));
    const sheddingEntriesAfter = logs.filter((l) => l.includes('pixel shedding entered')).length;
    assert.equal(sheddingEntriesAfter, 1, 'Recovery must not re-enter pixel shedding on next upstream frame');
  } finally {
    viewerWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('Six-surface 5.52 MiB shedding exit keeps bufferedAmount well below 32 MiB and never disconnects with 1008', async () => {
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
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeEvent(13)]), { binary: true });
        }
      }
    });
  });

  // Allow all 6 surfaces (33.12 MiB) in ledger to specifically stress-test multi-surface paced replay
  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 10,
    maxTotalSurfaceBufferBytes: 40 * MIB,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let buffered = 0;
  let peakBufferedDuringRecovery = 0;
  let trackingRecovery = false;
  frontWss.on('connection', (ws) => {
    attachBufferedTracker(
      ws,
      () => buffered,
      (v) => {
        buffered = v;
        if (trackingRecovery && v > peakBufferedDuringRecovery) {
          peakBufferedDuringRecovery = v;
        }
      },
    );
    mux.attachViewer(ws, 'multi-surface-viewer');
  });

  let viewerWs: WebSocket | null = null;
  let closeCode: number | null = null;
  try {
    viewerWs = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    viewerWs.on('close', (code) => {
      closeCode = code;
    });
    await new Promise<void>((resolve) => {
      viewerWs!.on('open', () => viewerWs!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      viewerWs!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    const received: Buffer[] = [];
    viewerWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      received.push(...splitStreamV2Frames(b));
    });

    // Enter shedding and populate 6 surfaces × 5.52 MiB (each: 2.0 + 1.76 + 1.76 MiB = 33.12 MiB total)
    buffered = 5 * MIB;
    for (let s = 1; s <= 6; s++) {
      upstreamSocket!.send(encodeSurface(1, s), { binary: true });
      upstreamSocket!.send(encodeSizedFullLz(1, s, Math.round(2.0 * MIB), s * 10 + 1), { binary: true });
      upstreamSocket!.send(encodeSizedPatchLz(1, s, Math.round(1.76 * MIB), s * 10 + 2), { binary: true });
      upstreamSocket!.send(encodeSizedPatchLz(1, s, Math.round(1.76 * MIB), s * 10 + 3), { binary: true });
    }
    upstreamSocket!.send(encodeEvent(92), { binary: true });
    await waitForCondition(() => received.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 92));

    // Exit shedding at 0.50 MiB and drain smoothly
    received.length = 0;
    buffered = Math.round(0.5 * MIB);
    trackingRecovery = true;

    const drainInterval = setInterval(() => {
      if (buffered > Math.round(0.5 * MIB)) {
        buffered = Math.round(0.5 * MIB);
      }
    }, 12);
    try {
      await waitForCondition(() => received.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 18, 5000);
    } finally {
      clearInterval(drainInterval);
    }

    assert.equal(closeCode, null, 'Viewer must never disconnect with code 1008');
    assert.equal(mux.viewerCount(), 1);
    assert.ok(
      peakBufferedDuringRecovery <= 3 * MIB,
      `Peak buffered (${peakBufferedDuringRecovery}) must stay well below 32 MiB and within 3 MiB budget`,
    );
  } finally {
    viewerWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('Paced replay allows at most one oversized frame at or below 1 MiB low-water then pauses until drained', async () => {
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
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 1), encodeEvent(13)]), {
            binary: true,
          });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 15,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  let buffered = 0;
  frontWss.on('connection', (ws) => {
    attachBufferedTracker(ws, () => buffered, (v) => {
      buffered = v;
    });
    mux.attachViewer(ws, 'oversized-viewer');
  });

  let viewerWs: WebSocket | null = null;
  try {
    viewerWs = new WebSocket(`ws://127.0.0.1:${frontPort}`);
    await new Promise<void>((resolve) => {
      viewerWs!.on('open', () => viewerWs!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      viewerWs!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    const received: Buffer[] = [];
    viewerWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      received.push(...splitStreamV2Frames(b));
    });

    // Enter shedding and enqueue a 3.5 MiB oversized base frame + 512 KiB patch (total 4.0 MiB <= 6 MiB)
    buffered = 5 * MIB;
    upstreamSocket!.send(encodeSizedFullLz(1, 1, Math.round(3.5 * MIB), 0x41), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(0.5 * MIB), 0x42), { binary: true });
    upstreamSocket!.send(encodeEvent(93), { binary: true });
    await waitForCondition(() => received.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 93));

    // Drain to 0.50 MiB (<= 1 MiB low-water): oversized 3.5 MiB frame is sent, then replay MUST pause
    received.length = 0;
    buffered = Math.round(0.5 * MIB);
    await waitForCondition(() => received.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 1);
    assert.equal(received.filter((f) => f[0] === FRAME_BUFFER_LZ)[0][45], 0x41);

    // Hold buffered at 4.0 MiB (above budget) -> second frame must NOT be sent yet
    await new Promise<void>((r) => setTimeout(r, 50));
    assert.equal(
      received.filter((f) => f[0] === FRAME_BUFFER_LZ).length,
      1,
      'Must pause after sending one oversized frame until socket drains again',
    );

    // Now drain socket to 0.50 MiB -> second frame arrives
    buffered = Math.round(0.5 * MIB);
    await waitForCondition(() => received.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 2);
    assert.equal(received.filter((f) => f[0] === FRAME_BUFFER_LZ)[1][45], 0x42);
  } finally {
    viewerWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('Paced replay forwards control/metadata immediately, holds/coalesces live pixels until complete, and routes all exit paths through scheduler', async () => {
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
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 1), encodeEvent(13)]), {
            binary: true,
          });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 20,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  const bufferedByClient = new Map<string, number>();
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'v1';
    bufferedByClient.set(clientId, 0);
    attachBufferedTracker(
      ws,
      () => bufferedByClient.get(clientId) ?? 0,
      (v) => bufferedByClient.set(clientId, v),
    );
    mux.attachViewer(ws, clientId);
  });

  const connectAndSync = (clientId: string) =>
    new Promise<WebSocket>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=${clientId}`);
      ws.on('open', () => ws.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve(ws);
      });
    });

  let v1: WebSocket | null = null;
  let shadowWs: WebSocket | null = null;
  let lateWs: WebSocket | null = null;
  try {
    v1 = await connectAndSync('v1');
    shadowWs = await connectAndSync('__hi0_shadow__');

    const v1Frames: Buffer[] = [];
    v1.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      v1Frames.push(...splitStreamV2Frames(b));
    });

    // Populate 4.5 MiB on surface 1:1 while v1 is shedding
    bufferedByClient.set('v1', 5 * MIB);
    bufferedByClient.set('__hi0_shadow__', 5 * MIB);
    upstreamSocket!.send(encodeSizedFullLz(1, 1, Math.round(2.0 * MIB), 0x10), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(1.5 * MIB), 0x11), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(1.0 * MIB), 0x12), { binary: true });
    upstreamSocket!.send(encodeEvent(94), { binary: true });
    await waitForCondition(() => v1Frames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 94));

    // Path 2 (upstream message handler shedding exit): drop v1 to 0.50 MiB and send a metadata event
    v1Frames.length = 0;
    bufferedByClient.set('v1', Math.round(0.5 * MIB));
    upstreamSocket!.send(encodeEvent(95), { binary: true });

    // First chunk (0x10 = 2.0 MiB -> buffered=2.5 MiB) arrives; 0x11 and 0x12 stay paused in replay queue
    await waitForCondition(() => v1Frames.some((f) => f[0] === FRAME_BUFFER_LZ && f[45] === 0x10));
    assert.equal(v1Frames.filter((f) => f[0] === FRAME_BUFFER_LZ).length, 1);

    // While paused mid-replay, send a live pixel patch (0x13) + commit + control event (96)
    upstreamSocket!.send(
      Buffer.concat([encodeSizedPatchLz(1, 1, 64 * 1024, 0x13), encodeCommit(1, 1), encodeEvent(96)]),
      { binary: true },
    );

    // Control event 96 MUST arrive immediately while live pixel 0x13 is held until replay finishes!
    await waitForCondition(() => v1Frames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 96));
    assert.equal(
      v1Frames.some((f) => f[0] === FRAME_BUFFER_LZ && f[45] === 0x13),
      false,
      'Live pixel frame must be held while paced replay queue is draining',
    );

    // Drain socket step by step -> remaining replay frames (0x11, 0x12) + held live frame (0x13) + commit arrive in order
    const drainInterval = setInterval(() => {
      if ((bufferedByClient.get('v1') ?? 0) > Math.round(0.5 * MIB)) {
        bufferedByClient.set('v1', Math.round(0.5 * MIB));
      }
    }, 15);
    try {
      await waitForCondition(() => v1Frames.some((f) => f[0] === FRAME_COMMIT));
    } finally {
      clearInterval(drainInterval);
    }

    assert.deepEqual(
      v1Frames.filter((f) => f[0] === FRAME_BUFFER_LZ).map((f) => f[45]),
      [0x10, 0x11, 0x12, 0x13],
      'Held live pixel frame must follow replayed frames in exact order',
    );

    // Path 3 (explicit resume set_suspended(0)) also paces replay
    v1Frames.length = 0;
    v1.send(encodeSuspend(1), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 25));
    bufferedByClient.set('v1', Math.round(0.5 * MIB));
    v1.send(encodeSuspend(0), { binary: true });
    await waitForCondition(() => v1Frames.filter((f) => f[0] === FRAME_BUFFER_LZ).length >= 1);
    assert.ok(
      v1Frames.filter((f) => f[0] === FRAME_BUFFER_LZ).length < 4,
      'Explicit resume must pace replay under budget',
    );

    // Explicit suspend mid-replay must cancel replay timer cleanly
    const internals = mux as unknown as { replayTimers: Map<number, ReturnType<typeof setTimeout>> };
    await waitForCondition(() => internals.replayTimers.size === 1);
    v1.send(encodeSuspend(1), { binary: true });
    await waitForCondition(() => internals.replayTimers.size === 0);

    // Late join also routes through paced replay scheduler and cleans up replay timer on disconnect
    lateWs = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=late-viewer`);
    const lateFrames: Buffer[] = [];
    lateWs.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      lateFrames.push(...splitStreamV2Frames(b));
    });
    await waitForCondition(() => lateFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 1);
    assert.equal(internals.replayTimers.size, 1, 'Late join exceeding budget must schedule paced replay timer');
    lateWs.close();
    await waitForCondition(() => internals.replayTimers.size === 0);
  } finally {
    v1?.close();
    shadowWs?.close();
    lateWs?.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});

test('Shadow viewer is exempt from replay pacing, live full-replace supersedes queued patches, and upstream close clears replay timers', async () => {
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
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 1), encodeEvent(13)]), {
            binary: true,
          });
        }
      }
    });
  });

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    pixelShedDrainCheckMs: 50,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;

  const bufferedByClient = new Map<string, number>();
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const clientId = u.searchParams.get('clientId') ?? 'v1';
    bufferedByClient.set(clientId, clientId === '__hi0_shadow__' ? 6 * MIB : 0);
    attachBufferedTracker(
      ws,
      () => bufferedByClient.get(clientId) ?? 0,
      (v) => bufferedByClient.set(clientId, v),
    );
    mux.attachViewer(ws, clientId);
  });

  let v1: WebSocket | null = null;
  let shadowLate: WebSocket | null = null;
  let realLate: WebSocket | null = null;
  try {
    v1 = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=v1`);
    await new Promise<void>((resolve) => {
      v1!.on('open', () => v1!.send(encodeCall(1, Buffer.alloc(12)), { binary: true }));
      v1!.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        if (splitStreamV2Frames(b).some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13)) resolve();
      });
    });

    // Populate 4.5 MiB on surface 1:1
    upstreamSocket!.send(encodeSizedFullLz(1, 1, Math.round(2.0 * MIB), 0x71), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(1.5 * MIB), 0x72), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(1.0 * MIB), 0x73), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 30));

    // Late-joining shadow viewer with bufferedAmount = 6 MiB must receive ALL 3 frames + SYNCED immediately without pacing
    const shadowFrames: Buffer[] = [];
    shadowLate = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=__hi0_shadow__`);
    shadowLate.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      shadowFrames.push(...splitStreamV2Frames(b));
    });
    await waitForCondition(() => shadowFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13));
    assert.deepEqual(
      shadowFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).map((f) => f[45]),
      [0x71, 0x72, 0x73],
      'Shadow viewer must be exempt from replay pacing',
    );

    // Real late viewer pauses after first 2.0 MiB frame; a live full-replace (0x79) supersedes stale patches 0x72/0x73
    const lateFrames: Buffer[] = [];
    realLate = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?clientId=real-late`);
    realLate.on('message', (d) => {
      const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
      lateFrames.push(...splitStreamV2Frames(b));
    });
    await waitForCondition(() => lateFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).length === 1);

    upstreamSocket!.send(encodeSizedFullLz(1, 1, Math.round(1.5 * MIB), 0x79), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 10));
    bufferedByClient.set('real-late', 0);
    await waitForCondition(() => lateFrames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13));
    assert.deepEqual(
      lateFrames.filter((f) => f[0] === FRAME_BUFFER_LZ).map((f) => f[45]),
      [0x71, 0x79],
      'Live full-replace during replay must supersede stale queued patches',
    );

    // Trigger another paused replay on real-late and verify upstream close clears replay timers
    bufferedByClient.set('real-late', 5 * MIB);
    upstreamSocket!.send(encodeSizedFullLz(1, 1, Math.round(2.0 * MIB), 0x81), { binary: true });
    upstreamSocket!.send(encodeSizedPatchLz(1, 1, Math.round(1.5 * MIB), 0x82), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 20));
    bufferedByClient.set('real-late', Math.round(0.5 * MIB));
    upstreamSocket!.send(encodeEvent(98), { binary: true });

    const internals = mux as unknown as { replayTimers: Map<number, ReturnType<typeof setTimeout>> };
    await waitForCondition(() => internals.replayTimers.size === 1);

    upstreamSocket!.close(1011, 'upstream closed');
    await waitForCondition(() => !mux.hasUpstream());
    assert.equal(internals.replayTimers.size, 0, 'Upstream close must clear all replay timers');
  } finally {
    v1?.terminate();
    shadowLate?.terminate();
    realLate?.terminate();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  }
});
