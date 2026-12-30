import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createWaylandSnapshotCapturer,
  type SnapshotCanvasFactory,
  type SnapshotPixels,
  type SnapshotScheduler,
  type SnapshotSourceWindow,
  type SnapshotUrlApi,
  type SnapshotViewSource,
} from '../src/wayland-snapshot';

function createManualScheduler() {
  let nextId = 1;
  const queued = new Map<number, () => void>();
  let scheduledCount = 0;
  let canceledCount = 0;

  const scheduler: SnapshotScheduler = {
    schedule(cb) {
      const id = nextId++;
      scheduledCount += 1;
      queued.set(id, cb);
      return () => {
        if (queued.delete(id)) {
          canceledCount += 1;
        }
      };
    },
  };

  const stepFrame = () => {
    const callbacks = Array.from(queued.entries());
    queued.clear();
    for (const [, cb] of callbacks) {
      cb();
    }
  };

  return {
    scheduler,
    stepFrame,
    get pendingCount() {
      return queued.size;
    },
    get scheduledCount() {
      return scheduledCount;
    },
    get canceledCount() {
      return canceledCount;
    },
  };
}

function createFakeUrlApi() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const urlApi: SnapshotUrlApi = {
    createObjectURL() {
      seq += 1;
      const url = `blob:hi0-test/${seq}`;
      created.push(url);
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    },
  };
  return { urlApi, created, revoked };
}

interface FakeSourceCanvas {
  width: number;
  height: number;
  pixelAt: (x: number, y: number, targetW: number, targetH: number) => [number, number, number, number];
}

function makeFakeWindow(
  key: string,
  conn: number,
  surface: number,
  srcCanvas: FakeSourceCanvas | null,
): SnapshotSourceWindow {
  return {
    key,
    conn,
    surface,
    element: {
      querySelector(selector: 'canvas') {
        assert.equal(selector, 'canvas');
        return srcCanvas as unknown as HTMLCanvasElement | null;
      },
    },
  };
}

interface FakeCanvasFactoryOptions {
  mode: 'offscreen' | 'html';
  encodeBlob?: (info: {
    width: number;
    height: number;
    mimeType: string;
    quality: number;
    lastPutImageData: ImageData | null;
  }) => Promise<Blob | null> | Blob | null;
}

function createFakeCanvasFactory(opts: FakeCanvasFactoryOptions) {
  const createdSurfaces: Array<{
    width: number;
    height: number;
    drawCalls: number;
    clearCalls: number;
    probeCoords: Array<[number, number]>;
    lastPutImageData: ImageData | null;
    encodeArgs: Array<{ mimeType: string; quality: number }>;
  }> = [];

  const canvasFactory: SnapshotCanvasFactory = {
    createSurface(width: number, height: number) {
      const record = {
        width,
        height,
        drawCalls: 0,
        clearCalls: 0,
        probeCoords: [] as Array<[number, number]>,
        lastPutImageData: null as ImageData | null,
        encodeArgs: [] as Array<{ mimeType: string; quality: number }>,
      };
      createdSurfaces.push(record);

      let drawnSource: FakeSourceCanvas | null = null;
      let drawnFromFlipped = false;

      const ctx = {
        drawImage(source: unknown) {
          record.drawCalls += 1;
          if (source && typeof source === 'object' && 'pixelAt' in source) {
            drawnSource = source as FakeSourceCanvas;
          } else {
            drawnFromFlipped = true;
          }
        },
        clearRect() {
          record.clearCalls += 1;
        },
        getImageData(x: number, y: number, w: number, h: number) {
          record.probeCoords.push([x, y]);
          const data = new Uint8ClampedArray(w * h * 4);
          if (drawnFromFlipped) {
            data[0] = 255;
            data[1] = 255;
            data[2] = 255;
            data[3] = 255;
          } else if (drawnSource) {
            const rgba = drawnSource.pixelAt(x, y, width, height);
            data[0] = rgba[0];
            data[1] = rgba[1];
            data[2] = rgba[2];
            data[3] = rgba[3];
          }
          return { data, width: w, height: h } as ImageData;
        },
        putImageData(imageData: ImageData) {
          record.lastPutImageData = imageData;
        },
        createImageData(w: number, h: number) {
          return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h } as ImageData;
        },
      };

      const defaultBlob = () => new Blob(['fake-webp'], { type: 'image/webp' });

      if (opts.mode === 'offscreen') {
        const offscreen = {
          width,
          height,
          getContext(kind: string) {
            assert.equal(kind, '2d');
            return ctx;
          },
          async convertToBlob(options?: { type?: string; quality?: number }) {
            const mimeType = options?.type ?? 'image/png';
            const quality = options?.quality ?? 1;
            record.encodeArgs.push({ mimeType, quality });
            if (opts.encodeBlob) {
              const result = await opts.encodeBlob({
                width,
                height,
                mimeType,
                quality,
                lastPutImageData: record.lastPutImageData,
              });
              return result as Blob;
            }
            return defaultBlob();
          },
        };
        return offscreen as unknown as OffscreenCanvas;
      }

      const htmlCanvas = {
        width,
        height,
        getContext(kind: string) {
          assert.equal(kind, '2d');
          return ctx;
        },
        toBlob(callback: (blob: Blob | null) => void, mimeType?: string, quality?: number) {
          const resolvedMime = mimeType ?? 'image/png';
          const resolvedQuality = quality ?? 1;
          record.encodeArgs.push({ mimeType: resolvedMime, quality: resolvedQuality });
          void Promise.resolve(
            opts.encodeBlob
              ? opts.encodeBlob({
                  width,
                  height,
                  mimeType: resolvedMime,
                  quality: resolvedQuality,
                  lastPutImageData: record.lastPutImageData,
                })
              : defaultBlob(),
          ).then((blob) => callback(blob));
        },
      };
      return htmlCanvas as unknown as HTMLCanvasElement;
    },
  };

  return { canvasFactory, createdSurfaces };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

test('skips readPixels when drawImage produces opaque pixels even with transparent corners', async () => {
  const manual = createManualScheduler();
  const { urlApi, created, revoked } = createFakeUrlApi();
  const { canvasFactory, createdSurfaces } = createFakeCanvasFactory({ mode: 'offscreen' });

  let readPixelsCalls = 0;
  const win = makeFakeWindow('w1', 1, 10, {
    width: 1920,
    height: 1080,
    // Top-left 8x8 corner is transparent (e.g. rounded CSD shadow), center is opaque.
    pixelAt(x, y) {
      if (x < 16 && y < 16) return [0, 0, 0, 0];
      return [40, 80, 120, 255];
    },
  });

  const view: SnapshotViewSource = {
    windows: () => [win],
    readPixels() {
      readPixelsCalls += 1;
      return null;
    },
  };

  let committed: Map<string, string> = new Map();
  const capturer = createWaylandSnapshotCapturer({
    onSnapshotsChange: (next) => {
      committed = next;
    },
    scheduler: manual.scheduler,
    urlApi,
    canvasFactory,
  });

  // capture() must be non-blocking: nothing runs synchronously before the scheduled frame.
  capturer.capture(view);
  assert.equal(readPixelsCalls, 0);
  assert.equal(createdSurfaces.length, 0);
  assert.equal(committed.size, 0);
  assert.equal(manual.pendingCount, 1);

  manual.stepFrame();
  await flushMicrotasks();

  assert.equal(readPixelsCalls, 0, 'readPixels must be skipped when drawImage frame is opaque');
  assert.equal(createdSurfaces.length, 1, 'only downscaled surface should be created');
  assert.equal(createdSurfaces[0]!.width, 560);
  assert.equal(createdSurfaces[0]!.height, 315);
  assert.deepEqual(createdSurfaces[0]!.encodeArgs, [{ mimeType: 'image/webp', quality: 0.86 }]);
  assert.equal(committed.get('w1'), created[0]);
  assert.equal(revoked.length, 0);

  capturer.dispose();
  assert.deepEqual(revoked, created);
});

test('lazily invokes readPixels and Y-flips when drawImage produces a blank frame', async () => {
  const manual = createManualScheduler();
  const { urlApi, created } = createFakeUrlApi();
  const { canvasFactory, createdSurfaces } = createFakeCanvasFactory({ mode: 'html' });

  const readPixelsCalls: Array<[number, number]> = [];
  // 2x2 bottom-up GL pixels:
  // row 0 (bottom): red with alpha 0 (should become alpha 255 after flip -> row 1)
  // row 1 (top):    green with alpha 255 (should become row 0 after flip)
  const rawPixels: SnapshotPixels = {
    width: 2,
    height: 2,
    data: new Uint8Array([
      255, 0, 0, 0, 255, 0, 0, 0,
      0, 255, 0, 255, 0, 255, 0, 255,
    ]),
  };

  const win = makeFakeWindow('w-gl', 2, 22, {
    width: 1200,
    height: 600,
    // Simulates WebGL preserveDrawingBuffer: false returning a cleared blank canvas.
    pixelAt() {
      return [0, 0, 0, 0];
    },
  });

  const view: SnapshotViewSource = {
    windows: () => [win],
    readPixels(conn, surface) {
      readPixelsCalls.push([conn, surface]);
      return rawPixels;
    },
  };

  let committed: Map<string, string> = new Map();
  const capturer = createWaylandSnapshotCapturer({
    onSnapshotsChange: (next) => {
      committed = next;
    },
    scheduler: manual.scheduler,
    urlApi,
    canvasFactory,
  });

  capturer.capture(view);
  manual.stepFrame();
  await flushMicrotasks();

  assert.deepEqual(readPixelsCalls, [[2, 22]]);
  // Surface 0 is downscaled target (560x280); surface 1 is full-res 2x2 Y-flip canvas.
  assert.equal(createdSurfaces.length, 2);
  const fullSurface = createdSurfaces[1]!;
  assert.ok(fullSurface.lastPutImageData, 'expected Y-flipped ImageData to be written');
  assert.deepEqual(Array.from(fullSurface.lastPutImageData.data), [
    0, 255, 0, 255, 0, 255, 0, 255,
    255, 0, 0, 255, 255, 0, 0, 255,
  ]);
  assert.equal(createdSurfaces[0]!.clearCalls, 1);
  assert.equal(createdSurfaces[0]!.drawCalls, 2);
  assert.deepEqual(createdSurfaces[0]!.encodeArgs, [{ mimeType: 'image/webp', quality: 0.86 }]);
  assert.equal(committed.get('w-gl'), created[0]);

  capturer.dispose();
});

test('processes one window per animation frame and tolerates null toBlob results', async () => {
  const manual = createManualScheduler();
  const { urlApi } = createFakeUrlApi();
  let encodeCall = 0;
  const { canvasFactory } = createFakeCanvasFactory({
    mode: 'html',
    encodeBlob() {
      encodeCall += 1;
      // Second window simulates toBlob returning null; third window should still capture cleanly.
      if (encodeCall === 2) return null;
      return new Blob([`img-${encodeCall}`], { type: 'image/webp' });
    },
  });

  const makeOpaqueWin = (key: string, surface: number) =>
    makeFakeWindow(key, 1, surface, {
      width: 400,
      height: 300,
      pixelAt: () => [10, 20, 30, 255],
    });

  const windows = [makeOpaqueWin('w1', 1), makeOpaqueWin('w2', 2), makeOpaqueWin('w3', 3)];
  const view: SnapshotViewSource = {
    windows: () => windows,
    readPixels: () => null,
  };

  let committed: Map<string, string> = new Map();
  const capturer = createWaylandSnapshotCapturer({
    onSnapshotsChange: (next) => {
      committed = next;
    },
    scheduler: manual.scheduler,
    urlApi,
    canvasFactory,
  });

  capturer.capture(view);
  assert.equal(committed.size, 0);

  // Frame 1 -> only w1
  manual.stepFrame();
  await flushMicrotasks();
  assert.deepEqual(Array.from(committed.keys()), ['w1']);
  assert.equal(manual.pendingCount, 1);

  // Frame 2 -> w2 (returns null cleanly, schedules w3)
  manual.stepFrame();
  await flushMicrotasks();
  assert.deepEqual(Array.from(committed.keys()), ['w1']);
  assert.equal(manual.pendingCount, 1);

  // Frame 3 -> w3
  manual.stepFrame();
  await flushMicrotasks();
  assert.deepEqual(Array.from(committed.keys()), ['w1', 'w3']);
  assert.equal(manual.pendingCount, 0);

  capturer.dispose();
});

test('cancels stale passes on new capture and immediately revokes stale in-flight blob URLs', async () => {
  const manual = createManualScheduler();
  const { urlApi, created, revoked } = createFakeUrlApi();

  const resolvers: Array<(blob: Blob | null) => void> = [];
  const { canvasFactory } = createFakeCanvasFactory({
    mode: 'offscreen',
    encodeBlob() {
      return new Promise<Blob | null>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });

  const win = makeFakeWindow('w1', 1, 1, {
    width: 640,
    height: 480,
    pixelAt: () => [200, 200, 200, 255],
  });
  const view: SnapshotViewSource = {
    windows: () => [win],
    readPixels: () => null,
  };

  let committed: Map<string, string> = new Map();
  const capturer = createWaylandSnapshotCapturer({
    onSnapshotsChange: (next) => {
      committed = next;
    },
    scheduler: manual.scheduler,
    urlApi,
    canvasFactory,
  });

  // Pass 1 starts encoding w1 asynchronously.
  capturer.capture(view);
  manual.stepFrame();
  assert.equal(resolvers.length, 1);

  // Pass 2 supersedes pass 1 before pass 1's encode resolves.
  capturer.capture(view);
  manual.stepFrame();
  assert.equal(resolvers.length, 2);

  // Pass 1's stale encode finishes now -> its blob URL must be revoked immediately and not stored.
  resolvers[0]!(new Blob(['stale'], { type: 'image/webp' }));
  await flushMicrotasks();
  assert.equal(created.length, 1);
  assert.deepEqual(revoked, [created[0]]);
  assert.equal(committed.size, 0);

  // Pass 2's fresh encode finishes -> stored in committed map.
  resolvers[1]!(new Blob(['fresh'], { type: 'image/webp' }));
  await flushMicrotasks();
  assert.equal(created.length, 2);
  assert.equal(committed.get('w1'), created[1]);
  assert.deepEqual(revoked, [created[0]]);

  capturer.dispose();
  assert.deepEqual(revoked, [created[0], created[1]]);
});

test('revokes blob URL immediately when window closes during pending encode and revokes replaced/removed URLs', async () => {
  const manual = createManualScheduler();
  const { urlApi, created, revoked } = createFakeUrlApi();

  const deferred: { resolve: ((blob: Blob | null) => void) | null } = { resolve: null };
  let deferNext = false;
  const { canvasFactory } = createFakeCanvasFactory({
    mode: 'offscreen',
    encodeBlob() {
      if (deferNext) {
        deferNext = false;
        return new Promise<Blob | null>((resolve) => {
          deferred.resolve = resolve;
        });
      }
      return new Blob(['ok'], { type: 'image/webp' });
    },
  });

  const w1 = makeFakeWindow('w1', 1, 1, {
    width: 300,
    height: 200,
    pixelAt: () => [50, 50, 50, 255],
  });
  const w2 = makeFakeWindow('w2', 1, 2, {
    width: 300,
    height: 200,
    pixelAt: () => [60, 60, 60, 255],
  });

  let activeWindows: SnapshotSourceWindow[] = [w1, w2];
  const view: SnapshotViewSource = {
    windows: () => activeWindows,
    readPixels: () => null,
  };

  let committed: Map<string, string> = new Map();
  const capturer = createWaylandSnapshotCapturer({
    onSnapshotsChange: (next) => {
      committed = next;
    },
    scheduler: manual.scheduler,
    urlApi,
    canvasFactory,
  });

  // Initial pass captures w1 and w2 across two frames.
  capturer.capture(view);
  manual.stepFrame();
  await flushMicrotasks();
  manual.stepFrame();
  await flushMicrotasks();
  assert.equal(committed.get('w1'), created[0]);
  assert.equal(committed.get('w2'), created[1]);

  // Second pass: w1 is replaced (revoking created[0]), w2 closes while its encode is pending.
  capturer.capture(view);
  manual.stepFrame();
  await flushMicrotasks();
  assert.equal(committed.get('w1'), created[2]);
  assert.deepEqual(revoked, [created[0]]);

  deferNext = true;
  manual.stepFrame();
  assert.ok(deferred.resolve, 'expected deferred encode for w2');

  // Close w2 before its async encode resolves.
  activeWindows = [w1];
  deferred.resolve(new Blob(['closed-w2'], { type: 'image/webp' }));
  await flushMicrotasks();

  // Newly created URL for w2 (created[3]) AND previously stored URL for w2 (created[1]) are revoked.
  assert.equal(committed.has('w2'), false);
  assert.equal(committed.get('w1'), created[2]);
  assert.ok(revoked.includes(created[3]!), 'newly created URL for closed window must be revoked');
  assert.ok(revoked.includes(created[1]!), 'previous URL for closed window must be revoked');

  // Unmount revokes remaining URLs.
  capturer.dispose();
  assert.ok(revoked.includes(created[2]!), 'remaining URL must be revoked on dispose');
});

test('WlandStage.tsx uses async snapshot capturer, disposes on unmount, and commits React state before capturing', () => {
  const srcPath = path.resolve(import.meta.dirname, '../src/WlandStage.tsx');
  const source = readFileSync(srcPath, 'utf8');

  assert.match(source, /createWaylandSnapshotCapturer/);
  assert.match(source, /waylandSnapshotCapturerRef\.current\?\.dispose\(\)/);
  assert.doesNotMatch(
    source,
    /off\.toDataURL\('image\/webp'/,
    'synchronous toDataURL snapshot encoding should be removed from WlandStage.tsx',
  );

  // parkStageToDesktop commits React state before calling captureWaylandSnapshots()
  const parkMatch = source.match(/const parkStageToDesktop = \(\) => \{([\s\S]*?)\n  \};/);
  assert.ok(parkMatch, 'expected parkStageToDesktop in WlandStage.tsx');
  assert.ok(
    parkMatch[1]!.indexOf('setBrowserMinimized(true)') <
      parkMatch[1]!.indexOf('captureWaylandSnapshots()'),
    'parkStageToDesktop must commit React state before scheduling snapshot capture',
  );

  // Stage background overview click commits React state before calling captureWaylandSnapshots()
  const overviewClickMatch = source.match(
    /if \(effectiveBrowserLayout === 'single' && totalCards >= 2\) \{([\s\S]*?)return;\s*\}/,
  );
  assert.ok(overviewClickMatch, 'expected stage background overview click handler');
  assert.ok(
    overviewClickMatch[1]!.indexOf("setBrowserPreferredLayout('overview')") <
      overviewClickMatch[1]!.indexOf('captureWaylandSnapshots()'),
    'overview click handler must commit React state before scheduling snapshot capture',
  );

  // onExitWaylandFocusToOverview commits React state before calling captureWaylandSnapshots()
  const exitFocusMatch = source.match(/onExitWaylandFocusToOverview=\{\(\) => \{([\s\S]*?)\}\}/);
  assert.ok(exitFocusMatch, 'expected onExitWaylandFocusToOverview handler');
  assert.ok(
    exitFocusMatch[1]!.indexOf('setFocusedWaylandKey(null)') <
      exitFocusMatch[1]!.indexOf('captureWaylandSnapshots()'),
    'onExitWaylandFocusToOverview must commit React state before scheduling snapshot capture',
  );
});
