import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Worker } from 'node:worker_threads';
import type { HeadlessWindow } from 'wland/headless';
import { WebSocketServer, type WebSocket } from 'ws';
import { FRAME_EVENT, FRAME_FEATURE } from '../src/display-mux.js';
import { ShadowCompositor } from '../src/shadow-compositor.js';
import { attachShadowCompositorWorker } from '../src/shadow-compositor-worker.js';
import type {
  ShadowWorkerActiveWindowJpegResult,
  ShadowWorkerInboundMessage,
  ShadowWorkerOutboundMessage,
  ShadowWorkerScreenshotEncodedResult,
  ShadowWorkerStateSync,
} from '../src/shadow-compositor-protocol.js';

function encodeDisplayFeature(id = 4): Buffer {
  const b = Buffer.alloc(9);
  b[0] = FRAME_FEATURE;
  b.writeUInt32LE(id, 1);
  b.writeUInt32LE(0, 5);
  return b;
}

function encodeDisplayEvent(op: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const b = Buffer.alloc(7 + payload.length);
  b[0] = FRAME_EVENT;
  b.writeUInt16LE(op, 1);
  b.writeUInt32LE(payload.length, 3);
  payload.copy(b, 7);
  return b;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 4000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeWindow(overrides: Partial<HeadlessWindow> = {}): HeadlessWindow {
  return {
    key: 'c1s1',
    conn: 1,
    surface: 1,
    title: 'Editor',
    appId: 'code',
    decorated: true,
    minW: 0,
    minH: 0,
    maxW: 0,
    maxH: 0,
    x: 128,
    y: 36,
    width: 1024,
    height: 680,
    originX: 128,
    originY: 36,
    z: 1,
    maximized: false,
    fullscreen: false,
    minimized: false,
    hidden: false,
    tiled: 0,
    acked: null,
    focused: true,
    ...overrides,
  };
}

class MockShadowWorker extends EventEmitter {
  public readonly posted: ShadowWorkerInboundMessage[] = [];
  public terminated = 0;
  public refCount = 0;

  postMessage(msg: ShadowWorkerInboundMessage): void {
    this.posted.push(msg);
    this.emit('outbound', msg);
  }

  emitWorkerMessage(msg: ShadowWorkerOutboundMessage): void {
    this.emit('message', msg);
  }

  ref(): void {
    this.refCount += 1;
  }

  unref(): void {
    this.refCount = Math.max(0, this.refCount - 1);
  }

  async terminate(): Promise<number> {
    this.terminated += 1;
    return 0;
  }
}

test('ShadowCompositor runs real wland headless in a dedicated worker thread, encodes JPEG/PNG off-main-thread, and serves cached digest', async () => {
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    // Send FEATURE + SYNCED (op 13) so wland headless completes sync inside the worker thread
    sock.send(Buffer.concat([encodeDisplayFeature(4), encodeDisplayEvent(13)]));
  });

  const shadow = new ShadowCompositor({
    upstreamWsUrl: `ws://127.0.0.1:${port}/ws`,
    idleDisconnectMs: 0,
  });
  const internals = shadow as unknown as {
    worker: Worker | null;
    headless: unknown;
  };

  try {
    await shadow.ensureConnected(5000);
    assert.equal(shadow.isConnected(), true);
    assert.ok(internals.worker !== null, 'ShadowCompositor must run in dedicated worker thread');
    assert.equal(internals.headless, null, 'Hub main thread must not instantiate wland Headless');
    assert.equal(sockets.size, 1);

    // Cached stage snapshot and frame digest are immediately available synchronously on main thread
    const snap = shadow.getStageSnapshot();
    assert.ok(snap, 'Expected stage snapshot from worker sync');
    assert.deepEqual(snap.viewport, { width: 1280, height: 800 });

    // Frame digest is computed on demand via async worker RPC and then served from main-thread cache
    const digest = await shadow.getDesktopFrameDigestAsync();
    assert.ok(digest, 'Expected on-demand desktop frame digest from worker RPC');
    assert.equal(digest.hash.length, 64);
    assert.deepEqual(shadow.getDesktopFrameDigest(), digest);

    // Off-main-thread JPEG and PNG encoding inside the compositor worker
    const jpegShot = await shadow.screenshotEncoded(undefined, {
      format: 'jpeg',
      quality: 75,
      scale: 0.5,
    });
    assert.equal(jpegShot.mimeType, 'image/jpeg');
    assert.equal(jpegShot.width, 640);
    assert.equal(jpegShot.height, 400);
    assert.equal(jpegShot.data[0], 0xff);
    assert.equal(jpegShot.data[1], 0xd8);
    assert.equal(jpegShot.data[jpegShot.data.length - 2], 0xff);
    assert.equal(jpegShot.data[jpegShot.data.length - 1], 0xd9);

    const pngShot = await shadow.screenshotEncoded(undefined, {
      format: 'png',
      scale: 0.25,
    });
    assert.equal(pngShot.mimeType, 'image/png');
    assert.equal(pngShot.width, 320);
    assert.equal(pngShot.height, 200);
    assert.deepEqual([...pngShot.data.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

    // Viewport resize propagates to worker and updates subsequent captures
    assert.equal(shadow.setViewport(1024, 640), true);
    const resizedShot = await shadow.screenshotEncoded(undefined, {
      format: 'jpeg',
      quality: 70,
      scale: 0.5,
    });
    assert.equal(resizedShot.width, 512);
    assert.equal(resizedShot.height, 320);
  } finally {
    shadow.disconnect();
    for (const sock of sockets) sock.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('ShadowCompositor worker facade handles state handoff, zero-copy buffer transfers, scoped tick toggles, and input RPCs', async () => {
  const mockWorker = new MockShadowWorker();
  const winA = makeWindow({ key: 'c1s1', appId: 'code', title: 'Editor', focused: true });
  const winB = makeWindow({
    key: 'c2s1',
    conn: 2,
    appId: 'chromium',
    title: 'Browser',
    focused: false,
    x: 40,
    y: 40,
    width: 800,
    height: 600,
  });

  const makeState = (wins: HeadlessWindow[], commitSeq: number): ShadowWorkerStateSync => {
    const focused = wins.find((w) => w.focused) ?? wins[0] ?? null;
    return {
      windows: wins,
      focused,
      activeFocusKey: focused?.key ?? null,
      activeFocusAppId: focused?.appId ?? null,
      stageSnapshot: {
        viewport: { width: 1280, height: 800 },
        focusedKey: focused?.key ?? null,
        commitSeq,
        windows: wins.map((w, idx) => ({
          key: w.key,
          appId: w.appId,
          title: w.title,
          x: w.x,
          y: w.y,
          width: w.width,
          height: w.height,
          focused: w.focused,
          minimized: w.minimized,
          maximized: w.maximized,
          order: idx,
          commitSeq,
        })),
      },
      stripSlots: wins.map((w, idx) => ({
        key: w.key,
        order: idx,
        x: w.x,
        y: w.y,
        width: w.width,
        height: w.height,
        focused: w.focused,
      })),
      manualLayouts: [],
      commitSeq,
      digest: { commitSeq, hash: `digest-${commitSeq}` },
    };
  };

  let screenshotRpcCount = 0;
  let activeWinRpcCount = 0;
  const transferredBuffers: ArrayBuffer[] = [];

  mockWorker.on('outbound', (msg: ShadowWorkerInboundMessage) => {
    if (msg.type === 'connect') {
      queueMicrotask(() => {
        mockWorker.emitWorkerMessage({
          type: 'synced',
          state: makeState([winA], 1),
        });
      });
    } else if (msg.type === 'rpc') {
      if (msg.op === 'screenshotEncoded') {
        screenshotRpcCount += 1;
        const buf = new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]).buffer;
        transferredBuffers.push(buf);
        const result: ShadowWorkerScreenshotEncodedResult = {
          buffer: buf,
          mimeType: 'image/jpeg',
          width: 640,
          height: 400,
          fullWidth: 1280,
          fullHeight: 800,
          redactedCount: 0,
          seqAtCapture: 2,
        };
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({ type: 'reply', id: msg.id, ok: true, result });
        });
      } else if (msg.op === 'captureActiveWindowJpeg') {
        activeWinRpcCount += 1;
        const buf = new Uint8Array([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]).buffer;
        transferredBuffers.push(buf);
        const result: ShadowWorkerActiveWindowJpegResult = {
          buffer: buf,
          width: 1024,
          height: 680,
          offsetX: 128,
          offsetY: 36,
          windowId: winA.key,
          title: winA.title,
          appId: winA.appId,
          commitSeq: 2,
        };
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({ type: 'reply', id: msg.id, ok: true, result });
        });
      } else if (msg.op === 'windowAction') {
        const updatedWin = { ...winB, focused: true, x: 10, y: 20 };
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: updatedWin,
            state: makeState([{ ...winA, focused: false }, updatedWin], 2),
          });
        });
      } else if (msg.op === 'pointerAction' || msg.op === 'pasteFromClipboard' || msg.op === 'pressEnter') {
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({ type: 'reply', id: msg.id, ok: true, result: null });
        });
      } else if (msg.op === 'pointerStrokeSingle') {
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({
            type: 'reply',
            id: msg.id,
            ok: true,
            result: { strokeCount: 1, pointCount: msg.stroke.length, eventCount: msg.stroke.length + 2 },
          });
        });
      } else if (msg.op === 'typeLine') {
        queueMicrotask(() => {
          mockWorker.emitWorkerMessage({ type: 'reply', id: msg.id, ok: true, result: { typed: true } });
        });
      }
    }
  });

  const syncedWindowLists: HeadlessWindow[][] = [];
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    workerUrl: new URL('file:///mock-shadow-worker.js'),
    createWorker: () => mockWorker as unknown as Worker,
    onWindowsSync: (wins) => syncedWindowLists.push(wins),
  });

  try {
    await shadow.ensureConnected(2000);
    assert.equal(shadow.isConnected(), true);
    assert.equal(shadow.getCommitSeq(), 1);
    assert.equal(shadow.windows().length, 1);
    assert.equal(shadow.findWindow({ app: 'code' })?.key, 'c1s1');
    assert.equal(shadow.getActiveFocusKey(), 'c1s1');
    assert.deepEqual(shadow.getDesktopFrameDigest(), { commitSeq: 1, hash: 'digest-1' });

    // Commit push advances commitSeq and notifies onCommit listeners + toggles setTickActive
    const commitSeqs: number[] = [];
    const unsub = shadow.onCommit((seq) => commitSeqs.push(seq));
    assert.ok(
      mockWorker.posted.some((m) => m.type === 'setTickActive' && m.active === true),
      'Subscribing to onCommit must enable worker scoped ticks',
    );
    mockWorker.emitWorkerMessage({ type: 'commit', commitSeq: 2, at: Date.now() });
    assert.equal(shadow.getCommitSeq(), 2);
    assert.deepEqual(commitSeqs, [2]);
    unsub();
    assert.ok(
      mockWorker.posted.some((m) => m.type === 'setTickActive' && m.active === false),
      'Unsubscribing from onCommit must disable worker scoped ticks',
    );

    // Zero-copy transferred ArrayBuffer for screenshotEncoded & commitSeq caching
    const shot1 = await shadow.screenshotEncoded(undefined, { format: 'jpeg', quality: 80, scale: 0.5 });
    const shot2 = await shadow.screenshotEncoded(undefined, { format: 'jpeg', quality: 80, scale: 0.5 });
    assert.equal(screenshotRpcCount, 1, 'Second screenshotEncoded at same commitSeq must hit facade cache');
    assert.equal(shot1.data.buffer, transferredBuffers[0], 'Facade must wrap transferred ArrayBuffer zero-copy');
    assert.equal(Buffer.compare(shot1.data, shot2.data), 0);

    // Zero-copy transferred ArrayBuffer for captureActiveWindowJpegAsync & commitSeq caching
    const winShot1 = await shadow.captureActiveWindowJpegAsync({ quality: 85 });
    const winShot2 = await shadow.captureActiveWindowJpegAsync({ quality: 85 });
    assert.ok(winShot1 && winShot2);
    assert.equal(activeWinRpcCount, 1, 'Second captureActiveWindowJpegAsync at same commitSeq must hit cache');
    assert.equal(winShot1.data.buffer, transferredBuffers[1], 'Active window JPEG must wrap transferred ArrayBuffer zero-copy');

    // windowsChange updates facade synchronously and wakes waitForWindow
    const waitWinPromise = shadow.waitForWindow('chromium', 1000);
    queueMicrotask(() => {
      mockWorker.emitWorkerMessage({
        type: 'windowsChange',
        state: makeState([winA, winB], 2),
      });
    });
    const foundWin = await waitWinPromise;
    assert.equal(foundWin?.key, 'c2s1');
    assert.equal(syncedWindowLists.length, 1);

    // windowAction applies returned worker state before resolving
    const focused = await shadow.windowAction({ windowId: 'c2s1' }, 'focus');
    assert.equal(focused.key, 'c2s1');
    assert.equal(shadow.getActiveFocusKey(), 'c2s1');
    assert.equal(shadow.getStageSnapshot()?.focusedKey, 'c2s1');

    // pointerStroke runs onStrokeStart on main thread and forwards stroke RPC
    const strokeStarts: number[] = [];
    const strokeRes = await shadow.pointerStroke(
      [[{ x: 10, y: 10 }, { x: 50, y: 50 }]],
      { stepDelayMs: 0, onStrokeStart: (_s, idx) => strokeStarts.push(idx) },
    );
    assert.deepEqual(strokeStarts, [0]);
    assert.equal(strokeRes.strokeCount, 1);
    assert.equal(strokeRes.pointCount, 2);

    // typeText supports both ASCII wland_type and Unicode clipboardCopy on main thread
    const asciiRes = await shadow.typeText('hello');
    assert.equal(asciiRes.method, 'wland_type');
    const copied: string[] = [];
    const unicodeRes = await shadow.typeText('line1\n你好', {
      clipboardCopy: async (txt) => {
        copied.push(txt);
      },
    });
    assert.equal(unicodeRes.method, 'clipboard_paste');
    assert.deepEqual(copied, ['line1\n你好']);
  } finally {
    shadow.disconnect();
    assert.equal(mockWorker.terminated, 1);
  }
});

test('ShadowCompositor worker honors idleDisconnectMs and isBusy deferral, then reconnects cleanly', async () => {
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.send(Buffer.concat([encodeDisplayFeature(4), encodeDisplayEvent(13)]));
  });

  let busy = true;
  const shadow = new ShadowCompositor({
    upstreamWsUrl: `ws://127.0.0.1:${port}/ws`,
    idleDisconnectMs: 140,
    isBusy: () => busy,
  });

  try {
    await shadow.ensureConnected(4000);
    assert.equal(shadow.isConnected(), true);
    assert.equal(sockets.size, 1);

    // Busy predicate keeps worker connected past idleDisconnectMs
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(shadow.isConnected(), true);
    assert.equal(sockets.size, 1);

    // Once idle, worker terminates and closes the loopback WebSocket
    busy = false;
    await waitForCondition(() => !shadow.isConnected() && sockets.size === 0, 2000, 'worker idle disconnect');

    // Subsequent ensureConnected recovers cleanly by spawning a fresh worker
    await shadow.ensureConnected(4000);
    assert.equal(shadow.isConnected(), true);
    assert.equal(sockets.size, 1);
  } finally {
    shadow.disconnect();
    for (const sock of sockets) sock.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});

test('ShadowCompositor worker recovers safely from loopback socket close, worker crash during RPC, and sync timeout', async () => {
  // 1. Real loopback socket close + recovery
  const sockets = new Set<WebSocket>();
  let sendSynced = true;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    if (sendSynced) {
      sock.send(Buffer.concat([encodeDisplayFeature(4), encodeDisplayEvent(13)]));
    }
  });

  const realShadow = new ShadowCompositor({
    upstreamWsUrl: `ws://127.0.0.1:${port}/ws`,
    idleDisconnectMs: 0,
  });

  try {
    await realShadow.ensureConnected(4000);
    assert.equal(realShadow.isConnected(), true);

    // Drop the loopback WebSocket from server side
    for (const sock of sockets) sock.close();
    await waitForCondition(() => !realShadow.isConnected(), 2000, 'disconnect on loopback socket close');

    // Reconnect recovers cleanly
    await realShadow.ensureConnected(4000);
    assert.equal(realShadow.isConnected(), true);
    realShadow.disconnect();

    // Sync timeout tears down worker and rejects cleanly
    sendSynced = false;
    await assert.rejects(
      () => realShadow.ensureConnected(200),
      /Timed out waiting for ShadowCompositor sync/,
    );
    assert.equal(realShadow.isConnected(), false);

    // Subsequent connect when server is healthy succeeds
    sendSynced = true;
    await realShadow.ensureConnected(4000);
    assert.equal(realShadow.isConnected(), true);
  } finally {
    realShadow.disconnect();
    for (const sock of sockets) sock.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  // 2. Worker crash during in-flight RPC rejects caller immediately and recycles cleanly
  let spawnCount = 0;
  let activeMock: MockShadowWorker | null = null;
  const crashShadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    workerUrl: new URL('file:///mock-crash-worker.js'),
    createWorker: () => {
      spawnCount += 1;
      const w = new MockShadowWorker();
      activeMock = w;
      w.on('outbound', (msg: ShadowWorkerInboundMessage) => {
        if (msg.type === 'connect') {
          queueMicrotask(() => {
            w.emitWorkerMessage({
              type: 'synced',
              state: {
                windows: [],
                focused: null,
                activeFocusKey: null,
                activeFocusAppId: null,
                stageSnapshot: { viewport: { width: 1280, height: 800 }, focusedKey: null, commitSeq: 1, windows: [] },
                stripSlots: [],
                manualLayouts: [],
                commitSeq: 1,
                digest: { commitSeq: 1, hash: 'ok' },
              },
            });
          });
        } else if (msg.type === 'rpc' && msg.op === 'screenshotEncoded' && spawnCount === 1) {
          queueMicrotask(() => {
            w.emit('error', new Error('simulated worker crash'));
          });
        } else if (msg.type === 'rpc' && msg.op === 'screenshotEncoded' && spawnCount === 2) {
          const buf = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
          queueMicrotask(() => {
            w.emitWorkerMessage({
              type: 'reply',
              id: msg.id,
              ok: true,
              result: {
                buffer: buf,
                mimeType: 'image/jpeg',
                width: 64,
                height: 64,
                fullWidth: 64,
                fullHeight: 64,
                redactedCount: 0,
                seqAtCapture: 1,
              } satisfies ShadowWorkerScreenshotEncodedResult,
            });
          });
        }
      });
      return w as unknown as Worker;
    },
  });

  try {
    await crashShadow.ensureConnected(2000);
    await assert.rejects(
      () => crashShadow.screenshotEncoded(undefined, { format: 'jpeg' }),
      /simulated worker crash/,
    );
    assert.equal(crashShadow.isConnected(), false);
    assert.equal(activeMock!.terminated, 1);

    // Next capture respawns worker and succeeds
    const recovered = await crashShadow.screenshotEncoded(undefined, { format: 'jpeg' });
    assert.equal(spawnCount, 2);
    assert.equal(recovered.mimeType, 'image/jpeg');
    assert.equal(recovered.data[0], 0xff);
  } finally {
    crashShadow.disconnect();
  }
});

class MockWorkerPort extends EventEmitter {
  public readonly outbound: ShadowWorkerOutboundMessage[] = [];
  public closedCount = 0;
  public postedAfterClose = 0;

  postMessage(msg: ShadowWorkerOutboundMessage): void {
    if (this.closedCount > 0) {
      this.postedAfterClose += 1;
      throw new Error('Cannot postMessage after port.close()');
    }
    this.outbound.push(msg);
  }

  close(): void {
    this.closedCount += 1;
  }

  deliver(msg: ShadowWorkerInboundMessage): void {
    this.emit('message', msg);
  }
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSyncState(commitSeq: number, focusKey: string | null = null): ShadowWorkerStateSync {
  return {
    windows: [],
    focused: null,
    activeFocusKey: focusKey,
    activeFocusAppId: null,
    stageSnapshot: { viewport: { width: 1280, height: 800 }, focusedKey: focusKey, commitSeq, windows: [] },
    stripSlots: [],
    manualLayouts: [],
    commitSeq,
    digest: { commitSeq, hash: `digest-${commitSeq}` },
  };
}

test('shadow-compositor-worker catches non-RPC handler errors without unhandled rejections and keeps disconnect idempotent', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const port = new MockWorkerPort();
    let disconnectCalls = 0;
    let shouldThrowSetViewport = false;
    let shouldThrowSetTickActive = false;
    let shouldThrowArrangeStrip = false;
    let shouldThrowDisconnect = false;

    const fakeEngine = {
      setViewport: () => {
        if (shouldThrowSetViewport) throw new Error('setViewport exploded');
      },
      setExternalTickActive: () => {
        if (shouldThrowSetTickActive) throw new Error('setTickActive exploded');
      },
      arrangeStrip: () => {
        if (shouldThrowArrangeStrip) throw new Error('arrangeStrip exploded');
      },
      ensureConnected: async () => undefined,
      isConnected: () => true,
      exportWorkerState: () => makeSyncState(1),
      workerTypeLine: () => true,
      disconnect: () => {
        disconnectCalls += 1;
        if (shouldThrowDisconnect) throw new Error('disconnect exploded');
      },
    };

    attachShadowCompositorWorker(port, () => fakeEngine as unknown as ShadowCompositor);

    port.deliver({
      type: 'connect',
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      viewport: { width: 1280, height: 800 },
      frameIntervalMs: 33,
      timeoutMs: 1000,
      tickActive: false,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(port.outbound[0]?.type, 'synced');

    shouldThrowSetViewport = true;
    port.deliver({ type: 'setViewport', width: 800, height: 600 });
    shouldThrowSetTickActive = true;
    port.deliver({ type: 'setTickActive', active: true });
    shouldThrowArrangeStrip = true;
    port.deliver({ type: 'arrangeStrip', preferredFocusKey: 'c1s1' });
    await new Promise((r) => setImmediate(r));

    const errors = port.outbound
      .filter((m): m is { type: 'error'; detail: string } => m.type === 'error')
      .map((m) => m.detail);
    assert.deepEqual(errors, [
      'setViewport exploded',
      'setTickActive exploded',
      'arrangeStrip exploded',
    ]);

    // Worker remains healthy for subsequent RPCs after non-RPC throws
    port.deliver({ type: 'rpc', id: 10, op: 'typeLine', text: 'still alive' });
    await new Promise((r) => setImmediate(r));
    assert.ok(
      port.outbound.some((m) => m.type === 'reply' && m.id === 10 && m.ok === true),
      'Worker must stay healthy after non-RPC handler errors',
    );

    // Throwing inside disconnect emits error event before closing port, and repeated disconnect is idempotent
    shouldThrowDisconnect = true;
    port.deliver({ type: 'disconnect' });
    port.deliver({ type: 'disconnect' });
    await new Promise((r) => setImmediate(r));

    assert.equal(disconnectCalls, 1);
    assert.equal(port.closedCount, 1);
    assert.equal(port.postedAfterClose, 0);
    assert.ok(
      port.outbound.some((m) => m.type === 'error' && m.detail === 'disconnect exploded'),
      'disconnect throw must emit error event before port.close()',
    );
    assert.equal(unhandled.length, 0, 'Zero unhandledRejection events may occur');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('shadow-compositor-worker guards in-flight async RPCs against concurrent disconnect without null deref or post after close', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const port = new MockWorkerPort();
    const shotDeferred = makeDeferred<{
      data: Buffer;
      mimeType: 'image/jpeg';
      width: number;
      height: number;
      fullWidth: number;
      fullHeight: number;
      redactedCount: number;
    }>();
    const winActionDeferred = makeDeferred<HeadlessWindow>();
    const pointerDeferred = makeDeferred<void>();
    let getCommitSeqCalls = 0;
    let exportStateCalls = 0;
    let disconnected = false;

    const fakeEngine = {
      setViewport: () => undefined,
      setExternalTickActive: () => undefined,
      ensureConnected: async () => undefined,
      isConnected: () => !disconnected,
      exportWorkerState: () => {
        exportStateCalls += 1;
        return makeSyncState(5, 'c1s1');
      },
      getCommitSeq: () => {
        getCommitSeqCalls += 1;
        return 5;
      },
      screenshotEncoded: () => shotDeferred.promise,
      windowAction: () => winActionDeferred.promise,
      pointerAction: () => pointerDeferred.promise,
      disconnect: () => {
        disconnected = true;
      },
    };

    attachShadowCompositorWorker(port, () => fakeEngine as unknown as ShadowCompositor);

    port.deliver({
      type: 'connect',
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      viewport: { width: 1280, height: 800 },
      frameIntervalMs: 33,
      timeoutMs: 1000,
      tickActive: false,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(exportStateCalls, 1);

    // Launch 3 concurrent async RPCs
    port.deliver({
      type: 'rpc',
      id: 1,
      op: 'screenshotEncoded',
      scale: 0.5,
      format: 'jpeg',
      quality: 75,
      redactPad: 0,
    });
    port.deliver({
      type: 'rpc',
      id: 2,
      op: 'windowAction',
      query: { windowId: 'c1s1' },
      action: 'focus',
      params: {},
    });
    port.deliver({
      type: 'rpc',
      id: 3,
      op: 'pointerAction',
      params: { action: 'click', x: 10, y: 20 },
    });

    // Disconnect arrives while all three RPCs are awaiting
    port.deliver({ type: 'disconnect' });
    await new Promise((r) => setImmediate(r));
    assert.equal(disconnected, true);
    assert.equal(port.closedCount, 1);

    // Resolve all three deferred RPCs after disconnect
    shotDeferred.resolve({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width: 64,
      height: 64,
      fullWidth: 128,
      fullHeight: 128,
      redactedCount: 0,
    });
    winActionDeferred.resolve(makeWindow());
    pointerDeferred.resolve();
    await new Promise((r) => setImmediate(r));

    assert.equal(port.postedAfterClose, 0, 'Worker must never call port.postMessage after port.close()');
    assert.equal(getCommitSeqCalls, 0, 'Stale screenshotEncoded must not read getCommitSeq after disconnect');
    assert.equal(exportStateCalls, 1, 'Stale RPCs must not call buildState after disconnect');
    assert.equal(
      port.outbound.filter((m) => m.type === 'reply').length,
      0,
      'No replies should be posted after port.close()',
    );
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('shadow-compositor-worker rejects stale in-flight RPCs without leaking cross-session state when connect swaps engine', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const port = new MockWorkerPort();
    const shot1Deferred = makeDeferred<{
      data: Buffer;
      mimeType: 'image/jpeg';
      width: number;
      height: number;
      fullWidth: number;
      fullHeight: number;
      redactedCount: number;
    }>();
    const winAction1Deferred = makeDeferred<HeadlessWindow>();
    const pointer1Deferred = makeDeferred<void>();
    let engine1CommitSeqCalls = 0;
    let engine2StateCalls = 0;
    let engine2CommitSeqCalls = 0;
    let createCount = 0;

    const engine1 = {
      setViewport: () => undefined,
      setExternalTickActive: () => undefined,
      ensureConnected: async () => undefined,
      isConnected: () => true,
      exportWorkerState: () => makeSyncState(10, 'session-1'),
      getCommitSeq: () => {
        engine1CommitSeqCalls += 1;
        return 10;
      },
      screenshotEncoded: () => shot1Deferred.promise,
      windowAction: () => winAction1Deferred.promise,
      pointerAction: () => pointer1Deferred.promise,
      disconnect: () => undefined,
    };

    const engine2 = {
      setViewport: () => undefined,
      setExternalTickActive: () => undefined,
      ensureConnected: async () => undefined,
      isConnected: () => true,
      exportWorkerState: () => {
        engine2StateCalls += 1;
        return makeSyncState(99, 'session-2');
      },
      getCommitSeq: () => {
        engine2CommitSeqCalls += 1;
        return 99;
      },
      screenshotEncoded: async () => ({
        data: Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]),
        mimeType: 'image/jpeg' as const,
        width: 32,
        height: 32,
        fullWidth: 64,
        fullHeight: 64,
        redactedCount: 0,
      }),
      windowAction: async () => makeWindow({ key: 'session-2' }),
      pointerAction: async () => undefined,
      disconnect: () => undefined,
    };

    attachShadowCompositorWorker(port, () => {
      createCount += 1;
      return (createCount === 1 ? engine1 : engine2) as unknown as ShadowCompositor;
    });

    // Session 1 connects
    port.deliver({
      type: 'connect',
      upstreamWsUrl: 'ws://127.0.0.1:1/ws',
      viewport: { width: 1280, height: 800 },
      frameIntervalMs: 33,
      timeoutMs: 1000,
      tickActive: false,
    });
    await new Promise((r) => setImmediate(r));

    // Launch in-flight RPCs on session 1
    port.deliver({
      type: 'rpc',
      id: 101,
      op: 'screenshotEncoded',
      scale: 0.5,
      format: 'jpeg',
      quality: 75,
      redactPad: 0,
    });
    port.deliver({
      type: 'rpc',
      id: 102,
      op: 'windowAction',
      query: { windowId: 'session-1' },
      action: 'focus',
      params: {},
    });
    port.deliver({
      type: 'rpc',
      id: 103,
      op: 'pointerAction',
      params: { action: 'click', x: 5, y: 5 },
    });

    // Session 2 connects while session 1 RPCs are still awaiting
    port.deliver({
      type: 'connect',
      upstreamWsUrl: 'ws://127.0.0.1:2/ws',
      viewport: { width: 1280, height: 800 },
      frameIntervalMs: 33,
      timeoutMs: 1000,
      tickActive: false,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(engine2StateCalls, 1, 'Session 2 initial sync emits state once');

    // Now resolve session 1 deferred RPCs
    shot1Deferred.resolve({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      mimeType: 'image/jpeg',
      width: 64,
      height: 64,
      fullWidth: 128,
      fullHeight: 128,
      redactedCount: 0,
    });
    winAction1Deferred.resolve(makeWindow({ key: 'session-1' }));
    pointer1Deferred.resolve();
    await new Promise((r) => setImmediate(r));

    const staleReplies = port.outbound.filter(
      (m): m is Extract<ShadowWorkerOutboundMessage, { type: 'reply' }> =>
        m.type === 'reply' && (m.id === 101 || m.id === 102 || m.id === 103),
    );
    assert.equal(staleReplies.length, 3);
    for (const reply of staleReplies) {
      assert.equal(reply.ok, false, `Stale RPC ${reply.id} must fail with error reply`);
      if (!reply.ok) {
        assert.match(reply.error, /session changed/i);
      }
    }
    assert.equal(engine1CommitSeqCalls, 0, 'Stale screenshotEncoded must not read engine1.getCommitSeq');
    assert.equal(engine2CommitSeqCalls, 0, 'Stale screenshotEncoded must not read engine2.getCommitSeq');
    assert.equal(engine2StateCalls, 1, 'Stale RPCs must never emit engine2 state via buildState');

    // New RPC on session 2 succeeds cleanly
    port.deliver({
      type: 'rpc',
      id: 201,
      op: 'screenshotEncoded',
      scale: 0.5,
      format: 'jpeg',
      quality: 75,
      redactPad: 0,
    });
    await new Promise((r) => setImmediate(r));
    const freshReply = port.outbound.find(
      (m): m is Extract<ShadowWorkerOutboundMessage, { type: 'reply' }> => m.type === 'reply' && m.id === 201,
    );
    assert.ok(freshReply && freshReply.ok, 'Fresh RPC on session 2 must succeed');
    assert.equal(engine2CommitSeqCalls, 1);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('ShadowCompositor.ensureWorkerConnected tears down cleanly with zero unhandledRejection when w.postMessage throws', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  class ThrowingPostMessageWorker extends MockShadowWorker {
    override postMessage(msg: ShadowWorkerInboundMessage): void {
      if (msg.type === 'connect') {
        throw new Error('simulated postMessage failure');
      }
      super.postMessage(msg);
    }
  }

  const mockWorker = new ThrowingPostMessageWorker();
  const shadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    workerUrl: new URL('file:///mock-throwing-postmessage-worker.js'),
    createWorker: () => mockWorker as unknown as Worker,
  });

  try {
    await assert.rejects(() => shadow.ensureConnected(2000), /simulated postMessage failure/);
    // Allow any leaked rejection to surface on next tick
    await new Promise((r) => setImmediate(r));

    assert.equal(shadow.isConnected(), false);
    assert.equal(mockWorker.terminated, 1);
    assert.equal(unhandled.length, 0, 'Throwing from w.postMessage must not leak an unhandledRejection');
  } finally {
    shadow.disconnect();
    process.off('unhandledRejection', onUnhandled);
  }
});

test('ShadowCompositor.ensureConnected rejects immediately on pre-sync non-takeover close in both in-process and worker modes', async () => {
  // 1. In-process mode: non-takeover close before synced rejects fast instead of waiting timeoutMs
  let closeReasonCount = 0;
  const inProcessShadow = new ShadowCompositor({
    upstreamWsUrl: 'ws://127.0.0.1:1/ws',
    idleDisconnectMs: 0,
    disableWorker: true,
    onLinkClose: () => {
      closeReasonCount += 1;
    },
    createHeadlessFn: async (opts) => {
      queueMicrotask(() => {
        opts.onEvent?.({ type: 'close', takenOver: false } as Parameters<NonNullable<typeof opts.onEvent>>[0]);
      });
      return {
        windows: () => [],
        tick: () => undefined,
        dispose: () => undefined,
      } as unknown as Awaited<ReturnType<NonNullable<ConstructorParameters<typeof ShadowCompositor>[0]['createHeadlessFn']>>>;
    },
  });

  const t0 = Date.now();
  await assert.rejects(() => inProcessShadow.ensureConnected(5000), /link closed before sync/i);
  const inProcessElapsed = Date.now() - t0;
  assert.ok(
    inProcessElapsed < 1500,
    `Expected fast rejection on pre-sync close, but took ${inProcessElapsed}ms`,
  );
  assert.equal(closeReasonCount, 1);
  assert.equal(inProcessShadow.isConnected(), false);
  inProcessShadow.disconnect();

  // 2. Real worker thread mode: upstream WebSocket closes before sending SYNCED
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (sock) => {
    // Send feature frame then immediately close without sending SYNCED (op 13)
    sock.send(encodeDisplayFeature(4));
    sock.close();
  });

  const workerShadow = new ShadowCompositor({
    upstreamWsUrl: `ws://127.0.0.1:${port}/ws`,
    idleDisconnectMs: 0,
  });

  try {
    const t1 = Date.now();
    await assert.rejects(() => workerShadow.ensureConnected(5000), /closed/i);
    const workerElapsed = Date.now() - t1;
    assert.ok(
      workerElapsed < 2500,
      `Expected fast rejection in worker mode on pre-sync close, but took ${workerElapsed}ms`,
    );
    assert.equal(workerShadow.isConnected(), false);
  } finally {
    workerShadow.disconnect();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
});
