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

test('worker decode preserves monotonic ordering, bounds in-flight jobs, and drops stale results on subscriber or tab changes', async () => {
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

    // Stale result drop when subscriber count changes mid-flight
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 310, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 3);
    const subChangeJob = worker.posted.filter((m) => !m.warmup).at(-1)!;
    const framesBeforeSubChange = frames.length;
    const unsub2 = harness.mgr.subscribeFrames(() => undefined);
    worker.completeJob(subChangeJob);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      frames.length,
      framesBeforeSubChange,
      'In-flight worker result must be dropped when subscriber count changes',
    );
    unsub2();

    // Stale result drop when active tab changes mid-flight
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: { sessionId: 311, data: jpegB64, metadata: { deviceWidth: 1280, deviceHeight: 800 } },
      }),
    );
    await waitFor(() => worker.posted.filter((m) => !m.warmup).length >= 4);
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

test('recordTabSnapshot skips eager hashing and getLatestScreencastJpeg computes and caches 16-char hex hashes lazily', async () => {
  const harness = await createMockHostBrowser();
  try {
    await harness.mgr.newTab('https://example.com/');
    const frames: HostBrowserFrameEvent[] = [];
    const unsub = harness.mgr.subscribeFrames((f) => frames.push(f));
    await waitFor(() => harness.cdpSent.some((c) => c.method === 'Page.startScreencast'));

    const activeSid = harness.cdpSent.find((c) => c.method === 'Page.startScreencast')?.sessionId;
    assert.ok(activeSid);
    const ws = harness.getSocket()!;

    const internal = harness.mgr as unknown as {
      computeFastBufferHash: (buf: Buffer) => string;
      tabSnapshots: Map<string, { buffer: Buffer; hash: string | null; seq: number }>;
    };
    const origComputeHash = internal.computeFastBufferHash.bind(harness.mgr);
    let hashCalls = 0;
    internal.computeFastBufferHash = (buf: Buffer) => {
      hashCalls += 1;
      return origComputeHash(buf);
    };

    // 1. Small buffer (<= 4096 bytes, stride = 1): recording screencast frame must NOT hash eagerly
    const frame1 = Buffer.concat([
      makeMinimalJpeg(1280, 800).subarray(0, -2),
      Buffer.alloc(128, 0x11),
      Buffer.from([0xff, 0xd9]),
    ]);
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: {
          sessionId: 601,
          data: frame1.toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
      }),
    );
    await waitFor(() => frames.length >= 1);
    assert.equal(hashCalls, 0, 'recordTabSnapshot must skip eager hashing during screencast delivery');

    const targetId = frames[0]!.targetId;
    assert.ok(targetId, 'Delivered screencast frame must include targetId');
    const snapshotEntry1 = internal.tabSnapshots.get(targetId);
    assert.ok(snapshotEntry1);
    assert.equal(snapshotEntry1.hash, null, 'Stored snapshot hash must start as null before first read');

    // 2. First getLatestScreencastJpeg lazily computes a 16-char lowercase hex hash and caches it
    const latest1a = harness.mgr.getLatestScreencastJpeg(targetId);
    assert.ok(latest1a);
    assert.match(latest1a.hash, /^[0-9a-f]{16}$/);
    assert.equal(hashCalls, 1, 'First getLatestScreencastJpeg call must compute hash once');
    assert.equal(snapshotEntry1.hash, latest1a.hash, 'Computed hash must be cached on snapshot entry');

    // Subsequent read reuses the cached hash without recomputing
    const latest1b = harness.mgr.getLatestScreencastJpeg(targetId);
    assert.ok(latest1b);
    assert.equal(latest1b.hash, latest1a.hash);
    assert.equal(hashCalls, 1, 'Subsequent getLatestScreencastJpeg calls must reuse cached hash');

    // 3. Overwriting snapshot with changed small-buffer bytes resets hash to null and yields a new hash
    const frame2 = Buffer.from(frame1);
    frame2[frame2.length - 3] = 0x22;
    ws.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: activeSid,
        params: {
          sessionId: 602,
          data: frame2.toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
      }),
    );
    await waitFor(() => frames.length >= 2);
    assert.equal(hashCalls, 1, 'New frame must not eagerly compute hash');
    assert.equal(
      internal.tabSnapshots.get(targetId)?.hash,
      null,
      'Overwriting snapshot for same targetId must reset cached hash to null',
    );

    const latest2 = harness.mgr.getLatestScreencastJpeg(targetId);
    assert.ok(latest2);
    assert.match(latest2.hash, /^[0-9a-f]{16}$/);
    assert.notEqual(latest2.hash, latest1a.hash, 'Changed frame bytes must produce a different hash');
    assert.equal(hashCalls, 2);

    // 4. Large buffer (> 4096 bytes, sampled stride > 1): changed sampled bytes produce different hash
    const largeFrameA = Buffer.concat([
      makeMinimalJpeg(1280, 800).subarray(0, -2),
      Buffer.alloc(24_000, 0x33),
      Buffer.from([0xff, 0xd9]),
    ]);
    const largeFrameB = Buffer.from(largeFrameA);
    largeFrameB[0] = 0xfe;
    const largeHashA1 = origComputeHash(largeFrameA);
    const largeHashA2 = origComputeHash(largeFrameA);
    const largeHashB = origComputeHash(largeFrameB);
    assert.match(largeHashA1, /^[0-9a-f]{16}$/);
    assert.equal(largeHashA1, largeHashA2, 'Hash must be deterministic for identical buffers');
    assert.notEqual(largeHashA1, largeHashB, 'Changed sampled bytes in large buffer must change hash');

    unsub();
  } finally {
    await harness.cleanup();
  }
});

