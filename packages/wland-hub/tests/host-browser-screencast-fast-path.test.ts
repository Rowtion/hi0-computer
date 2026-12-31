import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Worker } from 'node:worker_threads';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  decodeHostBrowserFrame,
  HOST_BROWSER_FRAME_HEADER_BYTES,
  HostBrowserManager,
  type HostBrowserFrameEvent,
} from '../src/host-browser-manager.js';
import {
  decodeScreencastFrameBuffer,
  inspectRawScreencastFrame,
} from '../src/screencast-frame.js';

function makeMinimalJpeg(width: number, height: number): Buffer {
  const wHi = (width >> 8) & 0xff;
  const wLo = width & 0xff;
  const hHi = (height >> 8) & 0xff;
  const hLo = height & 0xff;
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x0b, // length = 11
    0x08, // precision
    hHi, hLo,
    wHi, wLo,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

interface CdpSentRecord {
  id: number;
  method: string;
  sessionId?: string;
  params?: Record<string, unknown>;
}

interface MockCdpHarness {
  root: string;
  wss: WebSocketServer;
  cdpSent: CdpSentRecord[];
  getSocket: () => WsSocket | null;
  mgr: HostBrowserManager;
  cleanup: () => Promise<void>;
}

const nativeJsonParse = JSON.parse;

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 5,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function createMockHostBrowser(options?: {
  viewport?: { width: number; height: number; dpr: number };
  screencastWorkerFactory?: (workerUrl: URL) => Worker;
  onCdpCommand?: (
    msg: CdpSentRecord,
    ws: WsSocket,
    defaultReply: () => void,
  ) => void;
}): Promise<MockCdpHarness> {
  const root = mkdtempSync(join(tmpdir(), 'hi0-hb-sc-fast-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const cdpPort = (wss.address() as AddressInfo).port;

  const cdpSent: CdpSentRecord[] = [];
  let activeSocket: WsSocket | null = null;
  let targetCounter = 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = nativeJsonParse(raw.toString('utf8')) as CdpSentRecord;
      cdpSent.push(msg);

      const defaultReply = () => {
        if (msg.method === 'Target.getTargets') {
          const infos = [];
          for (let i = 1; i <= Math.max(1, targetCounter); i += 1) {
            infos.push({
              targetId: `T${i}`,
              type: 'page',
              title: `Tab ${i}`,
              url: 'https://example.com/',
            });
          }
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: infos } }));
          return;
        }
        if (msg.method === 'Target.createTarget') {
          targetCounter += 1;
          const tid = `T${targetCounter}`;
          const sid = `S${targetCounter}`;
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: tid } }));
          ws.send(
            JSON.stringify({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: sid,
                targetInfo: {
                  targetId: tid,
                  type: 'page',
                  title: `Tab ${targetCounter}`,
                  url: String(msg.params?.url ?? 'https://example.com/'),
                  attached: true,
                },
                waitingForDebugger: false,
              },
            }),
          );
          return;
        }
        if (msg.method === 'Target.attachToTarget') {
          const tid = String(msg.params?.targetId ?? 'T1');
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: `S-${tid}` } }));
          return;
        }
        if (msg.method === 'Page.getNavigationHistory') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                currentIndex: 0,
                entries: [{ id: 1, url: 'https://example.com/', title: 'Tab 1' }],
              },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      };

      if (options?.onCdpCommand) {
        options.onCdpCommand(msg, ws, defaultReply);
      } else {
        defaultReply();
      }
    });
  });

  const mgr = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19999,
    viewport: options?.viewport ?? { width: 1280, height: 800, dpr: 1 },
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    screencastWorkerFactory: options?.screencastWorkerFactory,
    launchImpl: async (opts) => {
      targetCounter = 1;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 42001,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => true,
        stop: async () => undefined,
        onExit: () => () => undefined,
      };
    },
  });

  return {
    root,
    wss,
    cdpSent,
    getSocket: () => activeSocket,
    mgr,
    cleanup: async () => {
      await mgr.stop();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

class ControllableFakeWorker extends EventEmitter {
  public posted: Array<{
    id: number;
    warmup?: boolean;
    buffer?: ArrayBuffer;
    viewportWidth?: number;
    viewportHeight?: number;
    viewportDpr?: number;
    seq?: number;
  }> = [];
  public terminated = 0;
  public autoReply = true;

  postMessage(msg: {
    id: number;
    warmup?: boolean;
    buffer?: ArrayBuffer;
    viewportWidth?: number;
    viewportHeight?: number;
    viewportDpr?: number;
    seq?: number;
  }): void {
    this.posted.push(msg);
    if (msg.warmup) {
      queueMicrotask(() => {
        this.emit('message', { id: msg.id, ok: true, empty: true });
      });
      return;
    }
    if (this.autoReply) {
      this.completeJob(msg);
    }
  }

  completeJob(msg: {
    id: number;
    buffer?: ArrayBuffer;
    viewportWidth?: number;
    viewportHeight?: number;
    viewportDpr?: number;
    seq?: number;
  }): void {
    const decoded = decodeScreencastFrameBuffer(new Uint8Array(msg.buffer!), {
      viewportWidth: msg.viewportWidth ?? 1280,
      viewportHeight: msg.viewportHeight ?? 800,
      viewportDpr: msg.viewportDpr ?? 1,
      seq: msg.seq ?? 1,
    });
    if (!decoded) {
      this.emit('message', { id: msg.id, ok: true, empty: true });
      return;
    }
    this.emit('message', {
      id: msg.id,
      ok: true,
      empty: false,
      packetBuffer: decoded.packetBuffer,
      packetLength: decoded.packetLength,
      width: decoded.width,
      height: decoded.height,
      seq: decoded.seq,
      aspectDrift: decoded.aspectDrift,
    });
  }

  ref(): void {}
  unref(): void {}
  async terminate(): Promise<number> {
    this.terminated += 1;
    return 0;
  }
}

test('inspectRawScreencastFrame screens standard CDP layouts and returns null for non-screencast or unexpected field ordering', () => {
  const jpegB64 = makeMinimalJpeg(1280, 800).toString('base64');

  // Chromium standard ordering: method -> params{data, metadata, sessionId} -> sessionId
  const chromiumPayload = Buffer.from(
    JSON.stringify({
      method: 'Page.screencastFrame',
      params: {
        data: jpegB64,
        metadata: { deviceWidth: 1280, deviceHeight: 800, timestamp: 1234.5 },
        sessionId: 77,
      },
      sessionId: 'SESSION-ABC',
    }),
    'utf8',
  );
  const pre1 = inspectRawScreencastFrame(chromiumPayload);
  assert.ok(pre1);
  assert.equal(pre1.cdpSessionId, 'SESSION-ABC');
  assert.equal(pre1.ackId, 77);

  // Alternate ordering with sessionId before params (used in unit tests)
  const altPayload = Buffer.from(
    JSON.stringify({
      method: 'Page.screencastFrame',
      sessionId: 'S1',
      params: { sessionId: 19, data: jpegB64, metadata: { deviceWidth: 640, deviceHeight: 480 } },
    }),
    'utf8',
  );
  const pre2 = inspectRawScreencastFrame(altPayload);
  assert.ok(pre2);
  assert.equal(pre2.cdpSessionId, 'S1');
  assert.equal(pre2.ackId, 19);

  // Non-screencast CDP response
  assert.equal(
    inspectRawScreencastFrame(Buffer.from(JSON.stringify({ id: 42, result: { ok: true } }))),
    null,
  );
  // Non-screencast CDP event
  assert.equal(
    inspectRawScreencastFrame(
      Buffer.from(JSON.stringify({ method: 'Page.frameNavigated', params: { frame: {} } })),
    ),
    null,
  );
  // Unexpected field ordering: params before method -> must fall back to JSON.parse
  assert.equal(
    inspectRawScreencastFrame(
      Buffer.from(
        JSON.stringify({
          params: { sessionId: 5, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
          method: 'Page.screencastFrame',
          sessionId: 'S1',
        }),
      ),
    ),
    null,
  );
  // Unexpected field ordering: sessionId before method -> must fall back to JSON.parse
  assert.equal(
    inspectRawScreencastFrame(
      Buffer.from(
        JSON.stringify({
          sessionId: 'S1',
          method: 'Page.screencastFrame',
          params: { sessionId: 6, data: jpegB64 },
        }),
      ),
    ),
    null,
  );
});

test('handleWsMessage skips JSON.parse for backpressured, unmatched, and worker-decoded Page.screencastFrame buffers while falling back on unexpected field ordering', async () => {
  const harness = await createMockHostBrowser();
  try {
    await harness.mgr.newTab('https://example.com/');
    let backpressured = false;
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = harness.mgr.subscribeFrames((f) => frames.push(f), {
      isBackpressured: () => backpressured,
    });
    await waitFor(() => harness.cdpSent.some((c) => c.method === 'Page.startScreencast'));

    const startSc = harness.cdpSent.find((c) => c.method === 'Page.startScreencast');
    assert.ok(startSc?.sessionId, 'Expected Page.startScreencast to be sent');
    const activeSid = startSc.sessionId;

    const ws = harness.getSocket()!;
    const jpeg = makeMinimalJpeg(1280, 800);
    const jpegB64 = jpeg.toString('base64');

    const origJsonParse = JSON.parse;
    let screencastMainThreadParseCalls = 0;
    const countParse = (fn: () => Promise<void>) => {
      screencastMainThreadParseCalls = 0;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        if (typeof args[0] === 'string' && args[0].includes('Page.screencastFrame')) {
          screencastMainThreadParseCalls += 1;
        }
        return origJsonParse(...args);
      }) as typeof JSON.parse;
      return fn().finally(() => {
        JSON.parse = origJsonParse;
      });
    };

    // 1. Backpressured screencast frame: zero JSON.parse calls on main thread + deferred ACK
    const backpressuredPayload = Buffer.from(
      JSON.stringify({
        method: 'Page.screencastFrame',
        params: {
          data: jpegB64,
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
          sessionId: 201,
        },
        sessionId: activeSid,
      }),
    );
    backpressured = true;
    await countParse(async () => {
      ws.send(backpressuredPayload);
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(
      screencastMainThreadParseCalls,
      0,
      'Backpressured Page.screencastFrame must skip JSON.parse on main thread',
    );
    assert.equal(frames.length, 0);
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 201)
        .length,
      0,
      'ACK must be deferred while backpressured',
    );

    // Release backpressure -> deferred ACK flushes
    backpressured = false;
    harness.mgr.notifyFrameSubscriberReady();
    await waitFor(
      () =>
        harness.cdpSent.some(
          (c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 201,
        ),
    );
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 201)
        .length,
      1,
      'Deferred ACK must flush when backpressure clears',
    );

    // 2. Non-active session screencast frame: zero JSON.parse + immediate ACK
    const staleSessionPayload = Buffer.from(
      JSON.stringify({
        method: 'Page.screencastFrame',
        params: { data: jpegB64, sessionId: 202 },
        sessionId: 'S-OTHER',
      }),
    );
    await countParse(async () => {
      ws.send(staleSessionPayload);
      await waitFor(
        () =>
          harness.cdpSent.some(
            (c) =>
              c.method === 'Page.screencastFrameAck' &&
              c.sessionId === 'S-OTHER' &&
              c.params?.sessionId === 202,
          ),
      );
    });
    assert.equal(screencastMainThreadParseCalls, 0, 'Unmatched session frame must skip JSON.parse');
    assert.equal(
      harness.cdpSent.filter(
        (c) =>
          c.method === 'Page.screencastFrameAck' &&
          c.sessionId === 'S-OTHER' &&
          c.params?.sessionId === 202,
      ).length,
      1,
      'Unmatched session frame must still receive immediate ACK',
    );

    // 3. Active subscriber frame: zero JSON.parse on main thread (offloaded to worker) + immediate ACK + valid framed packet
    const activePayload = Buffer.from(
      JSON.stringify({
        method: 'Page.screencastFrame',
        params: {
          data: jpegB64,
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
          sessionId: 203,
        },
        sessionId: activeSid,
      }),
    );
    await countParse(async () => {
      ws.send(activePayload);
      await waitFor(
        () =>
          frames.length >= 1 &&
          harness.cdpSent.some(
            (c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 203,
          ),
      );
    });
    assert.equal(
      screencastMainThreadParseCalls,
      0,
      'Active Page.screencastFrame must decode on worker thread without main-thread JSON.parse',
    );
    assert.equal(frames.length, 1);
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 203)
        .length,
      1,
    );
    const decoded = decodeHostBrowserFrame(frames[0]!.packet);
    assert.ok(decoded);
    assert.equal(decoded.width, 1280);
    assert.equal(decoded.height, 800);
    assert.deepEqual(decoded.jpeg, jpeg);
    assert.equal(frames[0]!.jpeg.buffer, frames[0]!.packet.buffer);
    assert.equal(
      frames[0]!.jpeg.byteOffset,
      frames[0]!.packet.byteOffset + HOST_BROWSER_FRAME_HEADER_BYTES,
    );

    // 4. Unexpected field ordering (params before method): falls back cleanly to standard JSON.parse
    const reorderedPayload = Buffer.from(
      JSON.stringify({
        params: {
          data: jpegB64,
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
          sessionId: 204,
        },
        method: 'Page.screencastFrame',
        sessionId: activeSid,
      }),
    );
    await countParse(async () => {
      ws.send(reorderedPayload);
      await waitFor(
        () =>
          frames.length >= 2 &&
          harness.cdpSent.some(
            (c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 204,
          ),
      );
    });
    assert.equal(
      screencastMainThreadParseCalls,
      1,
      'Unexpected field ordering must fall back to standard JSON.parse',
    );
    assert.equal(frames.length, 2, 'Fallback screencast frame must still be delivered');
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 204)
        .length,
      1,
    );

    unsub();
  } finally {
    await harness.cleanup();
  }
});

test('worker decode preserves monotonic ordering, bounds in-flight jobs, delivers across second-viewer attach/detach, and drops stale results on tab change or last-subscriber detach', async () => {
  const workers: ControllableFakeWorker[] = [];
  const harness = await createMockHostBrowser({
    screencastWorkerFactory: () => {
      const w = new ControllableFakeWorker();
      w.autoReply = false;
      workers.push(w);
      return w as unknown as Worker;
    },
  });

  try {
    await harness.mgr.newTab('https://example.com/');
    const frames: HostBrowserFrameEvent[] = [];
    const unsub1 = harness.mgr.subscribeFrames((f) => frames.push(f));
    await waitFor(
      () => workers.length >= 1 && harness.cdpSent.some((c) => c.method === 'Page.startScreencast'),
    );

    assert.equal(workers.length, 1);
    const worker = workers[0]!;
    const activeSid = harness.cdpSent.find((c) => c.method === 'Page.startScreencast')?.sessionId!;
    assert.ok(activeSid);
    const ws = harness.getSocket()!;
    const jpegB64 = makeMinimalJpeg(1280, 800).toString('base64');

    // Send 4 frames while worker is stalled -> bounded to at most 2 in-flight decode jobs
    for (let i = 1; i <= 4; i++) {
      ws.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: activeSid,
          params: { sessionId: 300 + i, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        }),
      );
    }
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 2);
    await new Promise((r) => setTimeout(r, 20));

    const decodeJobs = worker.posted.filter((m) => !m.warmup);
    assert.equal(decodeJobs.length, 2, 'In-flight worker decode jobs must be bounded to 2');

    // Resolve job 2 BEFORE job 1 -> monotonic ordering delivers job 2 and drops stale job 1
    worker.completeJob(decodeJobs[1]!);
    worker.completeJob(decodeJobs[0]!);
    await waitFor(() => frames.length >= 1);
    assert.equal(frames.length, 1, 'Out-of-order older worker result must be dropped');
    assert.equal(frames[0]!.seq, decodeJobs[1]!.seq);

    // Adding or removing a second subscriber mid-flight must still deliver the in-flight frame
    const frames2: HostBrowserFrameEvent[] = [];
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 310, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 3);
    const addSubJob = worker.posted.filter((m) => !m.warmup).at(-1)!;
    const framesBeforeAddSub = frames.length;
    const unsub2 = harness.mgr.subscribeFrames((f) => frames2.push(f));
    worker.completeJob(addSubJob);
    await waitFor(() => frames.length >= framesBeforeAddSub + 1 && frames2.length >= 1);
    assert.equal(
      frames.length,
      framesBeforeAddSub + 1,
      'In-flight worker result must still deliver to existing subscriber when a second viewer attaches',
    );
    assert.equal(
      frames2.length,
      1,
      'In-flight worker result must also deliver to the newly attached second viewer',
    );

    // Detaching the second subscriber mid-flight must still deliver to the remaining active subscriber
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 3101, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 4);
    const removeSubJob = worker.posted.filter((m) => !m.warmup).at(-1)!;
    const framesBeforeRemoveSub = frames.length;
    const frames2BeforeRemoveSub = frames2.length;
    unsub2();
    worker.completeJob(removeSubJob);
    await waitFor(() => frames.length >= framesBeforeRemoveSub + 1);
    assert.equal(
      frames.length,
      framesBeforeRemoveSub + 1,
      'In-flight worker result must still deliver to remaining active subscriber when second viewer detaches',
    );
    assert.equal(
      frames2.length,
      frames2BeforeRemoveSub,
      'Detached subscriber must not receive subsequent frames',
    );

    // Stale result drop when active tab changes mid-flight
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 311, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 5);
    const tabChangeJob = worker.posted.filter((m) => !m.warmup).at(-1)!;
    const framesBeforeTabChange = frames.length;
    await harness.mgr.newTab('https://example.org/');
    worker.completeJob(tabChangeJob);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      frames.length,
      framesBeforeTabChange,
      'In-flight worker result must be dropped when active tab changes',
    );

    unsub1();
  } finally {
    await harness.cleanup();
  }
});

test('doSyncScreencast(true) overlaps resize and self-heal restarts without dropping gap frames or calling redundant Page.bringToFront', async () => {
  let holdRestartCdp = false;
  const heldReplies: Array<() => void> = [];

  const harness = await createMockHostBrowser({
    viewport: { width: 1280, height: 800, dpr: 2 },
    onCdpCommand: (msg, _ws, defaultReply) => {
      if (
        holdRestartCdp &&
        (msg.method === 'Page.stopScreencast' || msg.method === 'Page.startScreencast')
      ) {
        heldReplies.push(defaultReply);
        return;
      }
      defaultReply();
    },
  });

  try {
    await harness.mgr.newTab('https://example.com/');
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = harness.mgr.subscribeFrames((f) => frames.push(f));
    await waitFor(() => harness.cdpSent.some((c) => c.method === 'Page.startScreencast'));

    const activeSid = harness.cdpSent.find((c) => c.method === 'Page.startScreencast')?.sessionId!;
    assert.ok(activeSid);
    const bringToFrontBefore = harness.cdpSent.filter((c) => c.method === 'Page.bringToFront').length;
    const ws = harness.getSocket()!;

    // 1. Viewport resize restart: hold stop/start CDP replies and emit frames during the transition gap
    holdRestartCdp = true;
    await harness.mgr.resizeViewport(1024, 768, 2);
    // Wait for debounce (100ms) so doSyncScreencast(true) is mid-flight awaiting stop/start
    await waitFor(() => heldReplies.length >= 1);
    assert.ok(heldReplies.length >= 1, 'Expected restart CDP commands to be in flight');

    const gapJpeg = makeMinimalJpeg(2048, 1536).toString('base64');
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: {
          sessionId: 401,
          data: gapJpeg,
          metadata: { deviceWidth: 1024, deviceHeight: 768 },
        },
      }),
    );
    await waitFor(() => frames.length >= 1);
    assert.equal(
      frames.length,
      1,
      'Frames arriving during viewport resize restart must be forwarded without dropping',
    );

    // Release held CDP restart replies
    holdRestartCdp = false;
    while (heldReplies.length > 0) {
      heldReplies.shift()!();
    }
    await new Promise((r) => setTimeout(r, 40));

    // Verify redundant Page.bringToFront was skipped on same-session resize restart
    const bringToFrontAfterResize = harness.cdpSent.filter(
      (c) => c.method === 'Page.bringToFront',
    ).length;
    assert.equal(
      bringToFrontAfterResize,
      bringToFrontBefore,
      'Same-session resize restart must skip redundant Page.bringToFront',
    );

    // 2. Aspect-ratio self-heal restart (after the 450ms post-resize settle window expires):
    //    emit drifted frame, hold restart CDP replies, emit gap frame
    await new Promise((r) => setTimeout(r, 460));
    holdRestartCdp = true;
    const driftedJpeg = makeMinimalJpeg(2048, 2048).toString('base64');
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: {
          sessionId: 402,
          data: driftedJpeg,
          metadata: { deviceWidth: 1024, deviceHeight: 768 },
        },
      }),
    );
    await waitFor(() => frames.length >= 2 && heldReplies.length >= 1);
    assert.equal(frames.length, 2);
    assert.ok(heldReplies.length >= 1, 'Expected self-heal restart CDP commands to be in flight');

    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: {
          sessionId: 403,
          data: gapJpeg,
          metadata: { deviceWidth: 1024, deviceHeight: 768 },
        },
      }),
    );
    await waitFor(() => frames.length >= 3);
    assert.equal(
      frames.length,
      3,
      'Frames arriving during aspect-ratio self-heal restart must be forwarded without dropping',
    );

    holdRestartCdp = false;
    while (heldReplies.length > 0) {
      heldReplies.shift()!();
    }
    await new Promise((r) => setTimeout(r, 30));

    const bringToFrontAfterHeal = harness.cdpSent.filter(
      (c) => c.method === 'Page.bringToFront',
    ).length;
    assert.equal(
      bringToFrontAfterHeal,
      bringToFrontBefore,
      'Same-session self-heal restart must skip redundant Page.bringToFront',
    );

    unsub();
  } finally {
    await harness.cleanup();
  }
});

test('HostBrowserManager.stop() terminates the decode worker cleanly and worker errors recover without wedging future frames', async () => {
  const workers: ControllableFakeWorker[] = [];
  const harness = await createMockHostBrowser({
    screencastWorkerFactory: () => {
      const w = new ControllableFakeWorker();
      // First worker holds jobs so we can crash it mid-flight; replacement worker auto-replies.
      w.autoReply = workers.length > 0;
      workers.push(w);
      return w as unknown as Worker;
    },
  });

  try {
    await harness.mgr.newTab('https://example.com/');
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = harness.mgr.subscribeFrames((f) => frames.push(f));
    await waitFor(
      () => workers.length >= 1 && harness.cdpSent.some((c) => c.method === 'Page.startScreencast'),
    );

    assert.equal(workers.length, 1);
    const firstWorker = workers[0]!;
    const activeSid = harness.cdpSent.find((c) => c.method === 'Page.startScreencast')?.sessionId!;
    assert.ok(activeSid);
    const ws = harness.getSocket()!;
    // Pad JPEG beyond Node's 8KB Buffer slab pool so zero-copy transfer detaches the ArrayBuffer
    const largeJpeg = Buffer.concat([
      makeMinimalJpeg(1280, 800).subarray(0, -2),
      Buffer.alloc(10_000, 0x42),
      Buffer.from([0xff, 0xd9]),
    ]);
    const jpegB64 = largeJpeg.toString('base64');

    // Send a frame that goes into worker #1, then simulate worker crash via 'error'
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 501, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => firstWorker.posted.filter((m) => !m.warmup).length >= 1);
    firstWorker.emit('error', new Error('simulated worker crash'));
    await waitFor(() => firstWorker.terminated >= 1);
    assert.equal(firstWorker.terminated, 1, 'Crashed worker must be terminated');

    // Send next frame -> must spawn replacement worker #2 and deliver frame cleanly
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 502, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => workers.length >= 2 && frames.length >= 1);
    assert.equal(workers.length, 2, 'Manager must spawn a fresh worker after a crash');
    const secondWorker = workers[1]!;
    assert.equal(
      secondWorker.posted.filter((m) => !m.warmup).length,
      1,
      'Replacement worker must process subsequent screencast frames without wedging',
    );
    assert.ok(frames.length >= 1, 'Future screencast frames must deliver cleanly after worker crash');

    // HostBrowserManager.stop() must terminate the active worker cleanly
    assert.equal(secondWorker.terminated, 0);
    unsub();
    await harness.mgr.stop();
    assert.equal(secondWorker.terminated, 1, 'HostBrowserManager.stop() must terminate the decode worker');
  } finally {
    await harness.cleanup();
  }
});

test('third screencast frame defers Page.screencastFrameAck while 2 decodes are in flight and flushes immediately when a decode slot opens', async () => {
  const workers: ControllableFakeWorker[] = [];
  const harness = await createMockHostBrowser({
    screencastWorkerFactory: () => {
      const w = new ControllableFakeWorker();
      w.autoReply = false;
      workers.push(w);
      return w as unknown as Worker;
    },
  });

  try {
    await harness.mgr.newTab('https://example.com/');
    let backpressured = false;
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = harness.mgr.subscribeFrames((f) => frames.push(f), {
      isBackpressured: () => backpressured,
    });
    await waitFor(
      () => workers.length >= 1 && harness.cdpSent.some((c) => c.method === 'Page.startScreencast'),
    );

    const worker = workers[0]!;
    const activeSid = harness.cdpSent.find((c) => c.method === 'Page.startScreencast')?.sessionId!;
    assert.ok(activeSid);
    const ws = harness.getSocket()!;
    const jpegB64 = makeMinimalJpeg(1280, 800).toString('base64');

    // Send 3 frames while the worker holds decodes in flight.
    for (const ackId of [601, 602, 603]) {
      ws.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: activeSid,
          params: { sessionId: ackId, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        }),
      );
    }
    await waitFor(
      () =>
        worker.posted.filter((m) => !m.warmup).length >= 2 &&
        harness.cdpSent.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 602),
    );
    await new Promise((r) => setTimeout(r, 20));

    const decodeJobs = worker.posted.filter((m) => !m.warmup);
    assert.equal(decodeJobs.length, 2, 'Only 2 decode jobs may be in flight simultaneously');
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 601).length,
      1,
      'Frame 1 must be ACKed immediately',
    );
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 602).length,
      1,
      'Frame 2 must be ACKed immediately',
    );
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 603).length,
      0,
      'Frame 3 ACK must be deferred while 2 decodes are in flight',
    );

    // Calling notifyFrameSubscriberReady while decode queue is still full must NOT flush ACK 603
    harness.mgr.notifyFrameSubscriberReady();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 603).length,
      0,
      'Deferred ACK must not flush while decode queue is still at capacity',
    );

    // Complete 1st decode -> slot opens -> ACK 603 flushes immediately (< 20ms, faster than 35ms poll)
    const wakeStart = performance.now();
    worker.completeJob(decodeJobs[0]!);
    await waitFor(() =>
      harness.cdpSent.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 603),
    );
    const wakeLatencyMs = performance.now() - wakeStart;
    assert.ok(
      wakeLatencyMs < 30,
      `Expected immediate ACK flush on decode completion (<30ms), got ${wakeLatencyMs.toFixed(2)}ms`,
    );
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 603).length,
      1,
      'Deferred ACK 603 must be sent exactly once',
    );

    // Complete remaining job so queue is empty, then test combined decode-load + subscriber backpressure
    worker.completeJob(decodeJobs[1]!);
    await waitFor(() => frames.length >= 2);

    for (const ackId of [604, 605, 606]) {
      ws.send(
        JSON.stringify({
          method: 'Page.screencastFrame',
          sessionId: activeSid,
          params: { sessionId: ackId, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        }),
      );
    }
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 4);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 606).length,
      0,
      'Frame 606 ACK must be deferred while decode queue is full',
    );

    // Subscriber becomes backpressured before decode finishes -> completing decode must NOT flush ACK 606 yet
    backpressured = true;
    const secondBatchJobs = worker.posted.filter((m) => !m.warmup).slice(2);
    worker.completeJob(secondBatchJobs[0]!);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 606).length,
      0,
      'Deferred ACK must remain held after decode completes if all subscribers are backpressured',
    );

    // Clearing subscriber backpressure now flushes ACK 606 immediately
    backpressured = false;
    harness.mgr.notifyFrameSubscriberReady();
    await waitFor(() =>
      harness.cdpSent.some((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 606),
    );
    assert.equal(
      harness.cdpSent.filter((c) => c.method === 'Page.screencastFrameAck' && c.params?.sessionId === 606).length,
      1,
      'Deferred ACK 606 must flush once both decode capacity and subscriber readiness are satisfied',
    );

    worker.completeJob(secondBatchJobs[1]!);
    unsub();
  } finally {
    await harness.cleanup();
  }
});

test('decodeScreencastFrameBuffer produces byte-for-byte identical packets across padding modes, multi-chunk payloads, and backslashes', () => {
  const makeSizedJpeg = (targetBytes: number): Buffer => {
    const header = makeMinimalJpeg(1280, 800).subarray(0, -2);
    const footer = Buffer.from([0xff, 0xd9]);
    const bodyLen = Math.max(0, targetBytes - header.length - footer.length);
    const body = Buffer.allocUnsafe(bodyLen);
    for (let i = 0; i < bodyLen; i += 1) {
      body[i] = (i * 131 + 17) & 0xff;
    }
    return Buffer.concat([header, body, footer]);
  };

  // 1. Padding variants: no padding (len % 3 === 0), single '=' (len % 3 === 2), double '==' (len % 3 === 1)
  for (const [label, targetLen, expectedSuffix] of [
    ['no-padding', 300, ''],
    ['single-pad', 302, '='],
    ['double-pad', 301, '=='],
  ] as const) {
    const jpeg = makeSizedJpeg(targetLen);
    const b64 = jpeg.toString('base64');
    if (expectedSuffix === '') {
      assert.ok(!b64.endsWith('='), `${label}: expected no '=' padding`);
    } else if (expectedSuffix === '=') {
      assert.ok(b64.endsWith('=') && !b64.endsWith('=='), `${label}: expected single '=' padding`);
    } else {
      assert.ok(b64.endsWith('=='), `${label}: expected double '==' padding`);
    }
    const payload = Buffer.from(
      JSON.stringify({
        method: 'Page.screencastFrame',
        params: { data: b64, metadata: { deviceWidth: 1280, deviceHeight: 800 }, sessionId: 1 },
        sessionId: 'S1',
      }),
      'utf8',
    );
    const decoded = decodeScreencastFrameBuffer(payload, {
      viewportWidth: 1280,
      viewportHeight: 800,
      viewportDpr: 1,
      seq: 42,
    });
    assert.ok(decoded, `${label}: expected non-null decoded packet`);
    const packet = Buffer.from(decoded.packetBuffer, 0, decoded.packetLength);
    const parsed = decodeHostBrowserFrame(packet);
    assert.ok(parsed, `${label}: expected valid framed header`);
    assert.equal(parsed.seq, 42);
    assert.equal(parsed.width, 1280);
    assert.equal(parsed.height, 800);
    assert.deepEqual(parsed.jpeg, jpeg, `${label}: decoded JPEG bytes must match byte-for-byte`);
  }

  // 2. Multi-chunk payloads spanning 200 KiB to 1200 KiB across multiple 64 KiB base64 chunks
  for (const byteSize of [200 * 1024, 500 * 1024 + 1, 1200 * 1024 + 2]) {
    const jpeg = makeSizedJpeg(byteSize);
    const b64 = jpeg.toString('base64');
    const payload = Buffer.from(
      JSON.stringify({
        method: 'Page.screencastFrame',
        params: { data: b64, metadata: { deviceWidth: 1280, deviceHeight: 800 }, sessionId: 2 },
        sessionId: 'S1',
      }),
      'utf8',
    );
    const decoded = decodeScreencastFrameBuffer(payload, {
      viewportWidth: 1280,
      viewportHeight: 800,
      viewportDpr: 1,
      seq: 99,
    });
    assert.ok(decoded, `multi-chunk ${byteSize}: expected non-null decoded packet`);
    assert.equal(decoded.packetLength, HOST_BROWSER_FRAME_HEADER_BYTES + jpeg.length);
    const outJpeg = Buffer.from(
      decoded.packetBuffer,
      HOST_BROWSER_FRAME_HEADER_BYTES,
      decoded.packetLength - HOST_BROWSER_FRAME_HEADER_BYTES,
    );
    assert.equal(Buffer.compare(outJpeg, jpeg), 0, `multi-chunk ${byteSize}: JPEG bytes must match byte-for-byte`);
  }

  // 3. Backslash AFTER "data" field (e.g. in trailing metadata) must stay on fast path (no JSON.parse)
  const jpegWithTrailingBackslash = makeSizedJpeg(210 * 1024);
  const trailingBackslashPayload = Buffer.from(
    JSON.stringify({
      method: 'Page.screencastFrame',
      params: {
        data: jpegWithTrailingBackslash.toString('base64'),
        metadata: { deviceWidth: 1280, deviceHeight: 800, note: 'C:\\Users\\hi0\\frame.jpg' },
        sessionId: 3,
      },
      sessionId: 'S1',
    }),
    'utf8',
  );
  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    const decoded = decodeScreencastFrameBuffer(trailingBackslashPayload, {
      viewportWidth: 1280,
      viewportHeight: 800,
      viewportDpr: 1,
      seq: 100,
    });
    assert.ok(decoded);
    assert.equal(parseCalls, 0, 'Backslash after "data" field must not trigger JSON.parse fallback');
    const outJpeg = Buffer.from(
      decoded.packetBuffer,
      HOST_BROWSER_FRAME_HEADER_BYTES,
      decoded.packetLength - HOST_BROWSER_FRAME_HEADER_BYTES,
    );
    assert.equal(Buffer.compare(outJpeg, jpegWithTrailingBackslash), 0);
  } finally {
    JSON.parse = origParse;
  }

  // 4. Backslash INSIDE "data" field (escaped '\/' in base64) must fall back to JSON.parse and decode identically
  const jpegWithSlash = makeSizedJpeg(1024);
  const rawB64 = jpegWithSlash.toString('base64');
  assert.ok(rawB64.includes('/'), 'Test JPEG base64 must contain "/" so we can escape it as "\\/"');
  const escapedB64 = rawB64.replace(/\//g, '\\/');
  const escapedPayload = Buffer.from(
    `{"method":"Page.screencastFrame","params":{"data":"${escapedB64}","metadata":{"deviceWidth":1280,"deviceHeight":800},"sessionId":4},"sessionId":"S1"}`,
    'utf8',
  );
  parseCalls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return origParse(...args);
  }) as typeof JSON.parse;
  try {
    const decoded = decodeScreencastFrameBuffer(escapedPayload, {
      viewportWidth: 1280,
      viewportHeight: 800,
      viewportDpr: 1,
      seq: 101,
    });
    assert.ok(decoded);
    assert.equal(parseCalls, 1, 'Backslash inside "data" field must fall back to JSON.parse');
    const outJpeg = Buffer.from(
      decoded.packetBuffer,
      HOST_BROWSER_FRAME_HEADER_BYTES,
      decoded.packetLength - HOST_BROWSER_FRAME_HEADER_BYTES,
    );
    assert.equal(Buffer.compare(outJpeg, jpegWithSlash), 0);
  } finally {
    JSON.parse = origParse;
  }
});
