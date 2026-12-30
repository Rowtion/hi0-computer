import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import {
  DisplayMux,
  DisplayProtocolLedger,
  FRAME_BUFFER,
  FRAME_BUFFER_LZ,
  FRAME_CALL,
  FRAME_COMMIT,
  FRAME_CONN_OPEN,
  FRAME_EVENT,
  FRAME_FEATURE,
  FRAME_SURFACE,
  splitStreamV2Frames,
} from '../src/display-mux.ts';
import {
  buildSurfaceKeyframeRequestFrames,
  MAX_SURFACE_BUFFER_BYTES,
  MAX_SURFACE_BUFFER_FRAMES,
  MAX_SURFACE_BUFFER_PATCHES,
} from '../src/display/display-protocol-ledger.ts';
import {
  CALL_OP_SUBSCRIBE_SURFACES,
  encodeSubscribeSurfacesCallFrame,
  extractStreamV2SurfaceKey,
  parseDisplayViewerQueryOptions,
  StreamV2FrameDecoder,
} from '../src/display/display-surface-filter.ts';
import {
  scoreViewportForResizeLeader,
  ViewportSizeLease,
} from '../src/display/viewport-size-lease.ts';
import {
  createHostBrowserRouteController,
  type HostBrowserLike,
} from '../src/host-browser-routes.ts';

function encodeFeature(id = 4): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_FEATURE;
  b.writeUInt32LE(id, 1);
  return b;
}

function encodeConnOpen(conn: number): Buffer {
  const b = Buffer.alloc(5);
  b[0] = FRAME_CONN_OPEN;
  b.writeUInt32LE(conn, 1);
  return b;
}

function encodeSurface(conn: number, surface: number, root = 0): Buffer {
  const b = Buffer.alloc(65);
  b[0] = FRAME_SURFACE;
  b.writeUInt32LE(conn, 1);
  b.writeUInt32LE(surface, 5);
  if (root > 0) b.writeUInt32LE(root, 29);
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

function encodeTitleEvent(conn: number, surface: number, title: string): Buffer {
  const text = Buffer.from(title, 'utf8');
  const payload = Buffer.alloc(12 + text.length);
  payload.writeUInt32LE(conn, 0);
  payload.writeUInt32LE(surface, 4);
  payload.writeUInt32LE(text.length, 8);
  text.copy(payload, 12);
  return encodeEvent(2, payload);
}

function encodeCall(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_CALL;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

function encodeDesktopSize(w: number, h: number): Buffer {
  const p = Buffer.alloc(8);
  p.writeInt32LE(w, 0);
  p.writeInt32LE(h, 4);
  return encodeCall(4, p);
}

function encodeBounds(w: number, h: number, dw: number, dh: number): Buffer {
  const p = Buffer.alloc(16);
  p.writeInt32LE(w, 0);
  p.writeInt32LE(h, 4);
  p.writeInt32LE(dw, 8);
  p.writeInt32LE(dh, 12);
  return encodeCall(30, p);
}

function encodeRectBuffer(
  conn: number, surface: number, w: number, h: number,
  rx: number, ry: number, rw: number, rh: number, fill: number,
): Buffer {
  const b = Buffer.from(new ArrayBuffer(21 + 16 + rw * rh * 4));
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
  conn: number, surface: number, w: number, h: number,
  rx: number, ry: number, rw: number, rh: number, compLen: number, fill: number,
): Buffer {
  const b = Buffer.from(new ArrayBuffer(21 + 16 + 8 + compLen));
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

function applyRawFramesToCanvas(frames: readonly Buffer[], width: number, height: number): Buffer {
  const canvas = Buffer.alloc(width * height * 4, 0);
  const stride = width * 4;
  for (const frame of frames) {
    if (frame[0] !== FRAME_BUFFER) continue;
    const nRects = frame.readUInt32LE(17);
    let pixOff = 21 + nRects * 16;
    for (let i = 0; i < nRects; i++) {
      const r = 21 + i * 16;
      const rx = frame.readInt32LE(r);
      const ry = frame.readInt32LE(r + 4);
      const rw = frame.readInt32LE(r + 8);
      const rh = frame.readInt32LE(r + 12);
      const srcStride = rw * 4;
      for (let y = 0; y < rh; y++) {
        const srcStart = pixOff + y * srcStride;
        frame.copy(canvas, (ry + y) * stride + rx * 4, srcStart, srcStart + srcStride);
      }
      pixOff += rw * rh * 4;
    }
  }
  return canvas;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for hardening test condition`);
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

async function createMuxHarness(opts: {
  onUpstreamConn: (ws: WebSocket, connIndex: number) => void;
  muxOptions?: Partial<ConstructorParameters<typeof DisplayMux>[0]>;
  onServerViewerSocket?: (ws: WebSocket, url: URL) => void;
}) {
  let connIndex = 0;
  const mockUpstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => mockUpstream.once('listening', r));
  const upPort = (mockUpstream.address() as { port: number }).port;
  mockUpstream.on('connection', (ws) => opts.onUpstreamConn(ws, ++connIndex));

  const mux = new DisplayMux({
    upstreamWsUrl: `ws://127.0.0.1:${upPort}/ws`,
    canForwardInput: () => true,
    ...opts.muxOptions,
  });

  const frontWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => frontWss.once('listening', r));
  const frontPort = (frontWss.address() as { port: number }).port;
  frontWss.on('connection', (ws, req) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    opts.onServerViewerSocket?.(ws, u);
    const clientId = u.searchParams.get('clientId') ?? 'local-console';
    mux.attachViewer(ws, clientId, parseDisplayViewerQueryOptions(u.searchParams));
  });

  const openClients: WebSocket[] = [];
  const connectViewer = (qs = 'clientId=local-console', initPayload?: Buffer) =>
    new Promise<{ ws: WebSocket; frames: Buffer[]; rawChunks: Buffer[] }>((resolve) => {
      const frames: Buffer[] = [];
      const rawChunks: Buffer[] = [];
      let synced = false;
      const ws = new WebSocket(`ws://127.0.0.1:${frontPort}/ws/display?${qs}`);
      openClients.push(ws);
      ws.on('open', () => {
        ws.send(initPayload ?? encodeCall(1, Buffer.alloc(12)), { binary: true });
      });
      ws.on('message', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d as ArrayBuffer);
        rawChunks.push(b);
        for (const f of splitStreamV2Frames(b)) {
          frames.push(f);
          if (!synced && f[0] === FRAME_EVENT && f.readUInt16LE(1) === 13) {
            synced = true;
            resolve({ ws, frames, rawChunks });
          }
        }
      });
    });

  const close = async () => {
    for (const c of openClients) c.close();
    mux.close();
    await new Promise<void>((r) => frontWss.close(() => r()));
    await new Promise<void>((r) => mockUpstream.close(() => r()));
  };

  return { mux, connectViewer, close };
}

test('BLK-03: 1 full base frame + 35 non-overlapping dirty rects composites evicted patches losslessly into base', () => {
  const width = 64;
  const height = 64;
  const keyframeRequests: string[] = [];
  const ledger = new DisplayProtocolLedger({
    onKeyframeNeeded: (req) => keyframeRequests.push(req.key),
  });

  const base = encodeRectBuffer(1, 1, width, height, 0, 0, width, height, 0x11);
  ledger.ingest(base, { immutable: true });

  assert.equal(MAX_SURFACE_BUFFER_PATCHES, 31);
  const rects: Array<{ rx: number; ry: number; fill: number }> = [];
  for (let i = 0; i < 35; i++) {
    const rx = (i % 8) * 8;
    const ry = Math.floor(i / 8) * 8;
    const fill = 0x20 + i;
    rects.push({ rx, ry, fill });
    ledger.ingest(encodeRectBuffer(1, 1, width, height, rx, ry, 4, 4, fill), { immutable: true });
  }

  const snap = ledger.buildSnapshotFrames();
  assert.equal(snap.length, MAX_SURFACE_BUFFER_FRAMES);
  assert.equal(keyframeRequests.length, 0);
  assert.equal(ledger.surfaceNeedsKeyframe('1:1'), false);
  assert.equal(base[37], 0x11, 'Copy-on-write must never mutate caller immutable base buffer');

  const canvas = applyRawFramesToCanvas(snap, width, height);
  for (const { rx, ry, fill } of rects) {
    for (let dy = 0; dy < 4; dy++) {
      for (let dx = 0; dx < 4; dx++) {
        assert.equal(canvas[((ry + dy) * width + (rx + dx)) * 4], fill);
      }
    }
  }
  assert.equal(canvas[(63 * width + 63) * 4], 0x11, 'Untouched base pixels must stay intact');
});

test('BLK-03: >6 MiB overflow never overwrites log.base with partial patch and requests upstream keyframe for LZ4', async () => {
  // 1. Raw RGBA > 6 MiB overflow composites losslessly into base and stays <= 6 MiB
  const rawLedger = new DisplayProtocolLedger();
  const baseRaw = encodeRectBuffer(2, 1, 1024, 1024, 0, 0, 1024, 1024, 0x10);
  const partialRaw = encodeRectBuffer(2, 1, 1024, 1024, 0, 0, 800, 1024, 0x77);
  assert.ok(baseRaw.length + partialRaw.length > MAX_SURFACE_BUFFER_BYTES);
  rawLedger.ingest(baseRaw, { immutable: true });
  rawLedger.ingest(partialRaw, { immutable: true });
  const rawSnap = rawLedger.buildSnapshotFrames();
  assert.equal(rawSnap.length, 1);
  assert.ok(rawSnap[0].length <= MAX_SURFACE_BUFFER_BYTES);
  assert.equal(rawSnap[0].readInt32LE(29), 1024);
  assert.equal(rawSnap[0][37], 0x77);
  assert.equal(rawSnap[0][37 + 900 * 4], 0x10);
  assert.equal(rawLedger.surfaceNeedsKeyframe('2:1'), false);

  // 2. Partial patch arriving before any full base NEVER becomes log.base and flags needsKeyframe
  const noBaseReqs: string[] = [];
  const noBaseLedger = new DisplayProtocolLedger({
    onKeyframeNeeded: (req) => noBaseReqs.push(req.key),
  });
  noBaseLedger.ingest(encodeRectBuffer(1, 9, 64, 64, 4, 4, 8, 8, 0x44));
  assert.equal(noBaseLedger.surfaceNeedsKeyframe('1:9'), true);
  assert.deepEqual(noBaseLedger.getSurfacesNeedingKeyframe(), ['1:9']);
  assert.deepEqual(noBaseReqs, ['1:9']);

  // 3. LZ4 > 6 MiB overflow on DisplayMux preserves intact base and sends keyframe refresh upstream
  const mib = 1024 * 1024;
  const fullBase4M = encodeRectBufferLz(7, 2, 1000, 1000, 0, 0, 1000, 1000, 4 * mib - 45, 0xaa);
  const partialPatch3M = encodeRectBufferLz(7, 2, 1000, 1000, 0, 0, 400, 400, 3 * mib - 45, 0xbb);
  const expectedRefresh = buildSurfaceKeyframeRequestFrames(7, 2);

  let upstreamSocket: WebSocket | null = null;
  const upstreamCalls: Buffer[] = [];
  const h = await createMuxHarness({
    onUpstreamConn: (ws) => {
      upstreamSocket = ws;
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        upstreamCalls.push(buf);
        if (splitStreamV2Frames(buf).some((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 1)) {
          ws.send(
            Buffer.concat([encodeFeature(4), encodeConnOpen(7), encodeSurface(7, 2), fullBase4M, encodeEvent(13)]),
            { binary: true },
          );
        }
      });
    },
  });

  try {
    await h.connectViewer('clientId=v1');
    upstreamSocket!.send(partialPatch3M, { binary: true });
    await waitForCondition(() => upstreamCalls.some((c) => c.equals(expectedRefresh)));

    const v2 = await h.connectViewer('clientId=v2');
    const v2Buffers = v2.frames.filter((f) => f[0] === FRAME_BUFFER_LZ);
    assert.equal(v2Buffers.length, 1);
    assert.equal(v2Buffers[0][45], 0xaa, 'Late viewer must receive full base frame, never partial patch');
  } finally {
    await h.close();
  }
});

test('BLK-04: two viewers subscribed to different surfaceKeys receive 0 cross-window bytes and support runtime subscribe', async () => {
  let upstreamSocket: WebSocket | null = null;
  const upstreamOps: number[] = [];

  const h = await createMuxHarness({
    onUpstreamConn: (ws) => {
      upstreamSocket = ws;
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        for (const f of splitStreamV2Frames(buf)) {
          if (f[0] !== FRAME_CALL) continue;
          const op = f.readUInt16LE(1);
          upstreamOps.push(op);
          if (op === 1) {
            ws.send(
              Buffer.concat([
                encodeFeature(4),
                encodeConnOpen(1),
                encodeSurface(1, 10),
                encodeTitleEvent(1, 10, 'Window A'),
                encodeRectBuffer(1, 10, 8, 8, 0, 0, 8, 8, 0x1a),
                encodeConnOpen(2),
                encodeSurface(2, 20),
                encodeTitleEvent(2, 20, 'Window B'),
                encodeRectBuffer(2, 20, 8, 8, 0, 0, 8, 8, 0x2b),
                encodeEvent(13),
              ]),
              { binary: true },
            );
          }
        }
      });
    },
  });

  try {
    const vA = await h.connectViewer('clientId=win-a&surface=1:10');
    const vB = await h.connectViewer('clientId=win-b&surface=2:20');

    assert.equal(vA.frames.some((f) => extractStreamV2SurfaceKey(f) === '2:20'), false);
    assert.equal(vB.frames.some((f) => extractStreamV2SurfaceKey(f) === '1:10'), false);
    assert.ok(vA.frames.some((f) => f[0] === FRAME_BUFFER && extractStreamV2SurfaceKey(f) === '1:10'));
    assert.ok(vB.frames.some((f) => f[0] === FRAME_BUFFER && extractStreamV2SurfaceKey(f) === '2:20'));

    vA.frames.length = 0;
    vB.frames.length = 0;
    upstreamSocket!.send(
      Buffer.concat([
        encodeRectBuffer(1, 10, 8, 8, 0, 0, 8, 8, 0x31),
        encodeCommit(1, 10),
        encodeRectBuffer(2, 20, 8, 8, 0, 0, 8, 8, 0x42),
        encodeCommit(2, 20),
        encodeSurface(1, 11, 10),
        encodeRectBuffer(1, 11, 4, 4, 0, 0, 4, 4, 0x53),
        encodeEvent(99, Buffer.from([1, 2, 3, 4])),
      ]),
      { binary: true },
    );

    await waitForCondition(
      () =>
        vA.frames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 99) &&
        vB.frames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 99),
    );

    const aCrossBytes = vA.frames
      .filter((f) => extractStreamV2SurfaceKey(f) === '2:20')
      .reduce((acc, f) => acc + f.length, 0);
    const bCrossBytes = vB.frames
      .filter((f) => {
        const key = extractStreamV2SurfaceKey(f);
        return key === '1:10' || key === '1:11';
      })
      .reduce((acc, f) => acc + f.length, 0);
    assert.equal(aCrossBytes, 0, 'Viewer A must receive 0 cross-window bytes from 2:20');
    assert.equal(bCrossBytes, 0, 'Viewer B must receive 0 cross-window bytes from 1:10 or its popup 1:11');
    assert.ok(vA.frames.some((f) => extractStreamV2SurfaceKey(f) === '1:11'));

    // Runtime binary subscribe control frame switches Viewer A -> 2:20 without hitting upstream
    vA.frames.length = 0;
    vA.ws.send(encodeSubscribeSurfacesCallFrame(['2:20']), { binary: true });
    await waitForCondition(() => vA.frames.some((f) => f[0] === FRAME_BUFFER && extractStreamV2SurfaceKey(f) === '2:20'));
    assert.equal(upstreamOps.includes(CALL_OP_SUBSCRIBE_SURFACES), false);

    // Runtime JSON subscribe switches Viewer A back to 1:10
    vA.frames.length = 0;
    vA.ws.send(JSON.stringify({ type: 'display.subscribe', surfaces: ['1:10'] }));
    await waitForCondition(() => vA.frames.some((f) => f[0] === FRAME_BUFFER && extractStreamV2SurfaceKey(f) === '1:10'));
  } finally {
    await h.close();
  }
});

test('HIGH-03: split multi-chunk STREAM v2 frames reassemble losslessly with zero truncated broadcasts', async () => {
  const decoder = new StreamV2FrameDecoder();
  const f1 = encodeSurface(1, 10);
  const f2 = encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0xcd);
  const f3 = encodeCommit(1, 10);
  const combined = Buffer.concat([f1, f2, f3]);

  const collected: Buffer[] = [];
  for (let i = 0; i < combined.length; i += 7) {
    collected.push(...decoder.push(combined.subarray(i, Math.min(combined.length, i + 7))).frames);
  }
  assert.equal(decoder.pendingBytes(), 0);
  assert.equal(decoder.getMalformedCount(), 0);
  assert.equal(collected.length, 3);
  assert.equal(collected[0].equals(f1), true);
  assert.equal(collected[1].equals(f2), true);
  assert.equal(collected[2].equals(f3), true);

  let upstreamSocket: WebSocket | null = null;
  const h = await createMuxHarness({
    onUpstreamConn: (ws) => {
      upstreamSocket = ws;
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (splitStreamV2Frames(buf).some((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 1)) {
          ws.send(Buffer.concat([encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 10), encodeEvent(13)]), {
            binary: true,
          });
        }
      });
    },
  });

  try {
    const viewer = await h.connectViewer();
    viewer.rawChunks.length = 0;
    viewer.frames.length = 0;

    const bigFrame = encodeRectBuffer(1, 10, 16, 16, 0, 0, 16, 16, 0xef);
    const tailCommit = encodeCommit(1, 10);
    const wire = Buffer.concat([bigFrame, tailCommit]);

    // Split mid-header (9B) and mid-pixel payload (400B)
    upstreamSocket!.send(wire.subarray(0, 9), { binary: true });
    upstreamSocket!.send(wire.subarray(9, 400), { binary: true });
    await new Promise<void>((r) => setTimeout(r, 30));
    assert.equal(viewer.rawChunks.length, 0, 'Must broadcast 0 truncated bytes before frame completes');

    upstreamSocket!.send(wire.subarray(400), { binary: true });
    await waitForCondition(() => viewer.frames.length >= 2);
    assert.equal(viewer.frames[0].equals(bigFrame), true);
    assert.equal(viewer.frames[1].equals(tailCommit), true);
  } finally {
    await h.close();
  }
});

test('HIGH-03: upstream disconnect reconnects internally with exponential backoff without kicking viewers', async () => {
  let upstreamConnections = 0;
  let currentUpstream: WebSocket | null = null;
  const connectTimes: number[] = [];

  const h = await createMuxHarness({
    muxOptions: {
      upstreamReconnectBaseDelayMs: 25,
      upstreamReconnectMaxDelayMs: 120,
      maxUpstreamReconnectAttempts: 5,
    },
    onUpstreamConn: (ws, connIdx) => {
      upstreamConnections = connIdx;
      connectTimes.push(Date.now());
      currentUpstream = ws;
      if (connIdx === 2) {
        ws.close(1011, 'still restarting');
        return;
      }
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (splitStreamV2Frames(buf).some((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 1)) {
          ws.send(
            Buffer.concat([
              encodeFeature(4), encodeConnOpen(1), encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, connIdx === 1 ? 0x11 : 0x99),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      });
    },
  });

  try {
    const v1 = await h.connectViewer('clientId=win-1');
    const v2 = await h.connectViewer('clientId=win-2');
    let v1Closed = false;
    let v2Closed = false;
    v1.ws.on('close', () => { v1Closed = true; });
    v2.ws.on('close', () => { v2Closed = true; });
    v1.frames.length = 0;
    v2.frames.length = 0;

    currentUpstream!.close(1011, 'wlandr restarted');

    await waitForCondition(
      () =>
        upstreamConnections === 3 &&
        v1.frames.some((f) => f[0] === FRAME_BUFFER && f[37] === 0x99) &&
        v2.frames.some((f) => f[0] === FRAME_BUFFER && f[37] === 0x99),
      1500,
    );

    assert.equal(v1Closed, false, 'Viewer 1 must stay open across upstream reconnect');
    assert.equal(v2Closed, false, 'Viewer 2 must stay open across upstream reconnect');
    assert.equal(h.mux.viewerCount(), 2);
    const delay1 = connectTimes[1] - connectTimes[0];
    const delay2 = connectTimes[2] - connectTimes[1];
    assert.ok(delay1 >= 15 && delay2 >= 35, `Expected exponential backoff, got ${delay1}ms then ${delay2}ms`);
  } finally {
    await h.close();
  }
});

test('HIGH-03: SHADOW_VIEWER_CLIENT_ID enforces 64 MiB hard drop-old-frames cap and resyncs latest frame', async () => {
  let upstreamSocket: WebSocket | null = null;
  let shadowBufferedBytes = 0;

  const h = await createMuxHarness({
    muxOptions: { pixelShedDrainCheckMs: 20 },
    onServerViewerSocket: (ws) => {
      Object.defineProperty(ws, 'bufferedAmount', {
        get: () => shadowBufferedBytes,
        configurable: true,
      });
    },
    onUpstreamConn: (ws) => {
      upstreamSocket = ws;
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (splitStreamV2Frames(buf).some((f) => f[0] === FRAME_CALL && f.readUInt16LE(1) === 1)) {
          ws.send(
            Buffer.concat([
              encodeFeature(4),
              encodeConnOpen(1),
              encodeSurface(1, 10),
              encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x01),
              encodeEvent(13),
            ]),
            { binary: true },
          );
        }
      });
    },
  });

  try {
    const shadow = await h.connectViewer('clientId=__hi0_shadow__');
    shadow.frames.length = 0;

    shadowBufferedBytes = 65 * 1024 * 1024;
    upstreamSocket!.send(
      Buffer.concat([
        encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x11),
        encodeCommit(1, 10),
        encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x22),
        encodeCommit(1, 10),
        encodeRectBuffer(1, 10, 4, 4, 0, 0, 4, 4, 0x33),
        encodeCommit(1, 10),
        encodeEvent(95),
      ]),
      { binary: true },
    );

    await waitForCondition(() => shadow.frames.some((f) => f[0] === FRAME_EVENT && f.readUInt16LE(1) === 95));
    assert.equal(
      shadow.frames.some((f) => f[0] === FRAME_BUFFER || f[0] === FRAME_COMMIT),
      false,
      'Shadow viewer above 64 MiB must drop old pixel frames',
    );

    shadow.frames.length = 0;
    shadowBufferedBytes = 0;
    await waitForCondition(() => shadow.frames.some((f) => f[0] === FRAME_BUFFER));
    const replayed = shadow.frames.filter((f) => f[0] === FRAME_BUFFER);
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0][37], 0x33, 'Resync after 64 MiB shed must deliver only latest frame');
  } finally {
    await h.close();
  }
});

test('HIGH-04: ViewportSizeLease preserves scoreViewportForResizeLeader and blocks passivePreview clicks across DisplayMux and host-browser-routes', async () => {
  // 1. Unit check: scoreViewportForResizeLeader + ViewportSizeLease monotonicity & passivePreview lock
  assert.ok(
    scoreViewportForResizeLeader({ width: 1280, height: 700 }) >
      scoreViewportForResizeLeader({ width: 1267, height: 454 }) * 1.15,
  );
  const lease = new ViewportSizeLease<string>();
  lease.register('squashed', { eligible: true, visible: true, focused: null, isDesktopViewer: true, viewport: { width: 1267, height: 454 } });
  assert.equal(lease.canLeadResize('squashed'), true);
  lease.markResizeApplied('squashed');
  lease.register('full', { eligible: true, visible: true, focused: null, isDesktopViewer: true, viewport: { width: 1280, height: 700 } });
  assert.equal(lease.canLeadResize('full'), true);
  lease.markResizeApplied('full');
  assert.equal(lease.canLeadResize('squashed'), false);
  lease.register('mini', { passivePreview: true, eligible: false, visible: true, focused: true, isDesktopViewer: false, viewport: { width: 400, height: 260 } });
  assert.equal(lease.canLeadResize('mini', { explicitFocused: true }), false);
  assert.equal(lease.promoteOnInteraction('mini').promoted, false);
  assert.equal(lease.getLeaderKey(), 'full');

  // 2. DisplayMux: clicking inside passivePreview:true mini viewer NEVER sends 400x260 override
  const upstreamDesktopSizes: Array<{ w: number; h: number }> = [];
  const upstreamOps: number[] = [];
  const h = await createMuxHarness({
    onUpstreamConn: (ws) => {
      ws.on('message', (data) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        for (const f of splitStreamV2Frames(buf)) {
          if (f[0] !== FRAME_CALL) continue;
          const op = f.readUInt16LE(1);
          upstreamOps.push(op);
          if (op === 1) ws.send(encodeEvent(13), { binary: true });
          if (op === 4 && f.length >= 15) {
            upstreamDesktopSizes.push({ w: f.readInt32LE(7), h: f.readInt32LE(11) });
          }
        }
      });
    },
  });

  try {
    await h.connectViewer(
      'clientId=main-desktop',
      Buffer.concat([
        encodeCall(1, Buffer.alloc(12)),
        encodeDesktopSize(1440, 900),
        encodeBounds(1440, 900, 1440, 866),
      ]),
    );
    await h.connectViewer(
      'clientId=mini-orb&passivePreview=1',
      Buffer.concat([
        encodeCall(1, Buffer.alloc(12)),
        encodeDesktopSize(400, 260),
        encodeBounds(400, 260, 400, 226),
        encodeCall(11, Buffer.alloc(16)),
        encodeCall(33, Buffer.alloc(4)),
      ]),
    );
    await waitForCondition(() => upstreamOps.includes(33));
    assert.deepEqual(upstreamDesktopSizes, [{ w: 1440, h: 900 }]);
  } finally {
    await h.close();
  }

  // 3. host-browser-routes: passivePreview mini viewer NEVER overwrites active desktop browser viewport
  const browserResizes: Array<{ width: number; height: number; dpr?: number }> = [];
  let currentVp = { width: 1280, height: 800, dpr: 2 };
  const fakeBrowser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running: true,
      binary: null,
      pid: 1234,
      debugPort: 9222,
      activeTabId: 'tab-1',
      tabCount: 1,
      viewport: currentVp,
    }),
    ensureStarted: async () => {},
    stop: async () => {},
    setDownloadsDir: async () => {},
    listTabs: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'tab-1', tabs: [] }),
    newTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'tab-1', tabs: [] }),
    activateTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'tab-1', tabs: [] }),
    closeTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    navigate: async () => ({ ok: true, backend: 'host-cdp', tabId: 'tab-1', url: 'https://example.com' }),
    history: async () => ({ ok: true, backend: 'host-cdp', action: 'reload' }),
    resizeViewport: async (width, height, dpr) => {
      browserResizes.push({ width, height, dpr });
      currentVp = { width, height, dpr: dpr ?? 2 };
      return currentVp;
    },
    closeAll: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    captureScreenshot: async () => ({ ok: false, targetId: null, width: 0, height: 0, format: 'jpeg', error: 'unused' }),
    subscribeFrames: () => () => {},
    subscribeState: () => () => {},
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async () => ({ ok: true }),
    cdpBatch: async () => ({ ok: true, results: [] }),
  };

  const controller = createHostBrowserRouteController({
    hostBrowser: fakeBrowser,
    canForwardInput: () => true,
    shadowClientId: '__hi0_shadow__',
    isValidShadowAuthToken: () => true,
    readJsonBody: async () => ({}),
    sendJson: () => {},
  });

  const hbWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => hbWss.once('listening', r));
  const hbPort = (hbWss.address() as { port: number }).port;
  hbWss.on('connection', (ws, req) => {
    controller.attachWebSocket(ws, new URL(req.url ?? '/ws/host-browser', `http://127.0.0.1:${hbPort}`));
  });

  let hbMain: WebSocket | null = null;
  let hbMini: WebSocket | null = null;
  try {
    hbMain = new WebSocket(`ws://127.0.0.1:${hbPort}/ws/host-browser?clientId=local-console`);
    await new Promise<void>((r) => hbMain!.once('open', r));
    hbMain.send(JSON.stringify({ type: 'resize', width: 1440, height: 900, dpr: 2, focused: true }));
    await waitForCondition(() => browserResizes.length === 1);

    hbMini = new WebSocket(`ws://127.0.0.1:${hbPort}/ws/host-browser?clientId=mini-orb&passivePreview=1`);
    await new Promise<void>((r) => hbMini!.once('open', r));
    hbMini.send(JSON.stringify({ type: 'resize', width: 400, height: 260, dpr: 2, focused: true }));
    hbMini.send(JSON.stringify({ type: 'viewer.focus', ownerKey: 'mini' }));
    hbMini.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 40, y: 40, button: 'left' }));
    await new Promise<void>((r) => setTimeout(r, 80));

    assert.deepEqual(browserResizes, [{ width: 1440, height: 900, dpr: 2 }]);
  } finally {
    hbMain?.close();
    hbMini?.close();
    await controller.close();
    await new Promise<void>((r) => hbWss.close(() => r()));
  }
});
