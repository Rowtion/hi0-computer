import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createDimensionDeduplicator,
  startImperativeDragSession,
  startImperativeResizeSession,
  type GeometryStyleTarget,
  type ImperativeGeometryCommitInfo,
} from '../src/lib/pointer-geometry-session';
import type { PointerCaptureTarget, PointerSessionEndReason } from '../src/lib/pointer-session';
import {
  computeMultiEdgeResizeRect,
  type RafScheduler,
  type WindowRect,
} from '../src/window-layout';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function createManualRafScheduler() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();

  const scheduler: RafScheduler = {
    requestAnimationFrame(cb) {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      queued.delete(id);
    },
  };

  const stepFrame = (timestamp = 16.67) => {
    const entries = Array.from(queued.entries());
    queued.clear();
    for (const [, cb] of entries) {
      cb(timestamp);
    }
  };

  return {
    scheduler,
    stepFrame,
    get pendingCount() {
      return queued.size;
    },
  };
}

function makePointerEvent(
  type: 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  init: { pointerId?: number; clientX?: number; clientY?: number } = {},
): Event {
  const ev = new Event(type);
  Object.defineProperties(ev, {
    pointerId: { value: init.pointerId ?? 1 },
    clientX: { value: init.clientX ?? 0 },
    clientY: { value: init.clientY ?? 0 },
  });
  return ev;
}

class MockCaptureTarget extends EventTarget implements PointerCaptureTarget {
  captured = new Set<number>();

  setPointerCapture(pointerId: number): void {
    this.captured.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.captured.has(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.captured.delete(pointerId);
  }
}

function createMockElement(rect: WindowRect): GeometryStyleTarget {
  return {
    style: {
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      transform: '',
    },
  };
}

test('startImperativeDragSession applies translate3d during drag, deduplicates clamped frames, and commits once on pointerup', () => {
  const target = new EventTarget();
  const captureTarget = new MockCaptureTarget();
  const raf = createManualRafScheduler();
  const origin: WindowRect = { x: 100, y: 80, width: 900, height: 600 };
  const el = createMockElement(origin);

  const frames: WindowRect[] = [];
  const commits: Array<{ rect: WindowRect; info: ImperativeGeometryCommitInfo }> = [];

  startImperativeDragSession({
    element: el,
    target,
    captureTarget,
    pointerId: 5,
    startX: 200,
    startY: 150,
    origin,
    rafScheduler: raf.scheduler,
    clampRect: (orig, dx, dy) => ({
      ...orig,
      x: Math.max(16, Math.min(1320, orig.x + dx)),
      y: Math.max(48, Math.min(780, orig.y + dy)),
    }),
    onFrame: (rect) => frames.push(rect),
    onCommit: (rect, info) => commits.push({ rect, info }),
  });

  // Frame 1: normal movement applies translate3d without mutating left/top or committing React state
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 5, clientX: 260, clientY: 190 }));
  raf.stepFrame();
  assert.equal(el.style.transform, 'translate3d(60px, 40px, 0)');
  assert.equal(el.style.left, '100px');
  assert.equal(el.style.top, '80px');
  assert.equal(commits.length, 0);
  assert.equal(frames.length, 1);

  // Frame 2: drag past top-left clamp boundary
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 5, clientX: 0, clientY: 0 }));
  raf.stepFrame();
  assert.equal(el.style.transform, 'translate3d(-84px, -32px, 0)');
  assert.equal(frames.length, 2);

  // Frame 3: drag further past the same clamp boundary -> deduplicated (no extra onFrame)
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 5, clientX: -200, clientY: -200 }));
  raf.stepFrame();
  assert.equal(frames.length, 2);
  assert.equal(commits.length, 0);

  // Pointer up finalizes left/top, clears transform, and commits exactly once
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 5, clientX: -200, clientY: -200 }));
  assert.equal(el.style.left, '16px');
  assert.equal(el.style.top, '48px');
  assert.equal(el.style.transform, '');
  assert.deepEqual(commits, [
    { rect: { x: 16, y: 48, width: 900, height: 600 }, info: { changed: true } },
  ]);
});

test('startImperativeDragSession reports changed: false when released without net movement', () => {
  const target = new EventTarget();
  const raf = createManualRafScheduler();
  const origin: WindowRect = { x: 120, y: 90, width: 800, height: 500 };
  const el = createMockElement(origin);
  const commits: Array<{ rect: WindowRect; info: ImperativeGeometryCommitInfo }> = [];

  startImperativeDragSession({
    element: el,
    target,
    pointerId: 1,
    startX: 150,
    startY: 110,
    origin,
    rafScheduler: raf.scheduler,
    clampRect: (orig, dx, dy) => ({ ...orig, x: orig.x + dx, y: orig.y + dy }),
    onCommit: (rect, info) => commits.push({ rect, info }),
  });

  // Move away then back to origin before pointerup
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 200, clientY: 140 }));
  raf.stepFrame();
  assert.equal(el.style.transform, 'translate3d(50px, 30px, 0)');

  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 110 }));
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 110 }));

  assert.equal(el.style.transform, '');
  assert.equal(el.style.left, '120px');
  assert.equal(el.style.top, '90px');
  assert.deepEqual(commits, [{ rect: origin, info: { changed: false } }]);
});

test('startImperativeDragSession restores pre-session styles and clears transform on cancel, lostpointercapture, and cleanup', () => {
  const cases: Array<'cancel' | 'lostcapture' | 'cleanup'> = ['cancel', 'lostcapture', 'cleanup'];

  for (const mode of cases) {
    const target = new EventTarget();
    const captureTarget = new MockCaptureTarget();
    const raf = createManualRafScheduler();
    const origin: WindowRect = { x: 140, y: 100, width: 820, height: 540 };
    const el = createMockElement(origin);

    let commitCount = 0;
    const cancelReasons: Array<Exclude<PointerSessionEndReason, 'up'>> = [];

    const cleanup = startImperativeDragSession({
      element: el,
      target,
      captureTarget,
      pointerId: 9,
      startX: 300,
      startY: 200,
      origin,
      rafScheduler: raf.scheduler,
      clampRect: (orig, dx, dy) => ({ ...orig, x: orig.x + dx, y: orig.y + dy }),
      onCommit: () => {
        commitCount += 1;
      },
      onCancel: (_orig, reason) => {
        cancelReasons.push(reason);
      },
    });

    target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 9, clientX: 420, clientY: 280 }));
    raf.stepFrame();
    assert.equal(el.style.transform, 'translate3d(120px, 80px, 0)');

    if (mode === 'cancel') {
      target.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 9 }));
    } else if (mode === 'lostcapture') {
      captureTarget.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 9 }));
    } else {
      cleanup();
    }

    assert.equal(commitCount, 0, `drag ${mode} must not commit`);
    assert.deepEqual(cancelReasons, [mode]);
    assert.equal(el.style.left, '140px');
    assert.equal(el.style.top, '100px');
    assert.equal(el.style.width, '820px');
    assert.equal(el.style.height, '540px');
    assert.equal(el.style.transform, '');
  }
});

test('startImperativeResizeSession mutates DOM inline geometry directly, deduplicates clamped rects, and commits once on pointerup', () => {
  const target = new EventTarget();
  const captureTarget = new MockCaptureTarget();
  const raf = createManualRafScheduler();
  const origin: WindowRect = { x: 200, y: 120, width: 640, height: 420 };
  const el = createMockElement(origin);

  const frames: WindowRect[] = [];
  const commits: Array<{ rect: WindowRect; info: ImperativeGeometryCommitInfo }> = [];

  startImperativeResizeSession({
    element: el,
    target,
    captureTarget,
    pointerId: 3,
    startX: 200,
    startY: 540,
    origin,
    rafScheduler: raf.scheduler,
    computeRect: (orig, dx, dy) =>
      computeMultiEdgeResizeRect(orig, 'sw', dx, dy, {
        minWidth: 320,
        minHeight: 300,
        bounds: { minX: 76, maxBottom: 800 },
        round: true,
      }),
    onFrame: (rect) => frames.push(rect),
    onCommit: (rect, info) => commits.push({ rect, info }),
  });

  // Frame 1: resize southwest -> mutates left/width/height imperatively, zero commits
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 160, clientY: 600 }));
  raf.stepFrame();
  assert.equal(el.style.left, '160px');
  assert.equal(el.style.top, '120px');
  assert.equal(el.style.width, '680px');
  assert.equal(el.style.height, '480px');
  assert.equal(frames.length, 1);
  assert.equal(commits.length, 0);

  // Frame 2: push past minWidth and minHeight
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 700, clientY: 200 }));
  raf.stepFrame();
  assert.equal(el.style.left, '520px');
  assert.equal(el.style.width, '320px');
  assert.equal(el.style.height, '300px');
  assert.equal(frames.length, 2);

  // Frame 3: push further past the same clamp -> deduplicated (no redundant DOM write or onFrame)
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 900, clientY: 50 }));
  raf.stepFrame();
  assert.equal(frames.length, 2);
  assert.equal(commits.length, 0);

  // Pointer up commits final rect exactly once
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 3, clientX: 900, clientY: 50 }));
  assert.deepEqual(commits, [
    { rect: { x: 520, y: 120, width: 320, height: 300 }, info: { changed: true } },
  ]);
});

test('startImperativeResizeSession restores pre-session inline position, size, and empty transform on cancel, lostpointercapture, and cleanup', () => {
  const cases: Array<'cancel' | 'lostcapture' | 'cleanup'> = ['cancel', 'lostcapture', 'cleanup'];

  for (const mode of cases) {
    const target = new EventTarget();
    const captureTarget = new MockCaptureTarget();
    const raf = createManualRafScheduler();
    const origin: WindowRect = { x: 180, y: 100, width: 700, height: 480 };
    const el = createMockElement(origin);

    let commitCount = 0;
    const cancelReasons: Array<Exclude<PointerSessionEndReason, 'up'>> = [];

    const cleanup = startImperativeResizeSession({
      element: el,
      target,
      captureTarget,
      pointerId: 12,
      startX: 880,
      startY: 580,
      origin,
      rafScheduler: raf.scheduler,
      computeRect: (orig, dx, dy) =>
        computeMultiEdgeResizeRect(orig, 'se', dx, dy, {
          minWidth: 320,
          minHeight: 300,
          round: true,
        }),
      onCommit: () => {
        commitCount += 1;
      },
      onCancel: (_orig, reason) => {
        cancelReasons.push(reason);
      },
    });

    target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 12, clientX: 980, clientY: 660 }));
    raf.stepFrame();
    assert.equal(el.style.width, '800px');
    assert.equal(el.style.height, '560px');

    if (mode === 'cancel') {
      target.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 12 }));
    } else if (mode === 'lostcapture') {
      captureTarget.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 12 }));
    } else {
      cleanup();
    }

    assert.equal(commitCount, 0, `resize ${mode} must not commit`);
    assert.deepEqual(cancelReasons, [mode]);
    assert.equal(el.style.left, '180px');
    assert.equal(el.style.top, '100px');
    assert.equal(el.style.width, '700px');
    assert.equal(el.style.height, '480px');
    assert.equal(el.style.transform, '');
  }
});

test('createDimensionDeduplicator skips unchanged integer (width, height) pairs for Wayland resize streams', () => {
  const dedupe = createDimensionDeduplicator(500, 400);

  // Unchanged initial dimensions or subpixel deltas that round to initial dimensions are skipped
  assert.equal(dedupe(500, 400), null);
  assert.equal(dedupe(500.4, 399.6), null);

  // Shrinking toward minimum emits each new integer size once
  assert.deepEqual(dedupe(420, 400), { width: 420, height: 400 });
  assert.equal(dedupe(420, 400), null);

  // Clamping at minimum dimensions (320x220) emits once then skips all subsequent identical frames
  assert.deepEqual(dedupe(320, 220), { width: 320, height: 220 });
  assert.equal(dedupe(320, 220), null);
  assert.equal(dedupe(320.2, 219.8), null);
  assert.equal(dedupe(320, 220), null);

  // Changing only one axis emits again
  assert.deepEqual(dedupe(320, 221), { width: 320, height: 221 });
  assert.equal(dedupe(320, 221), null);
});

test('Hi0BrowserWindow, SystemWindow, and WlandStage wire imperative geometry sessions and Wayland resize deduplication', () => {
  const browserSrc = readFileSync(resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'), 'utf8');
  assert.match(browserSrc, /startImperativeDragSession\(/);
  assert.match(browserSrc, /startImperativeResizeSession\(/);

  const sysWinSrc = readFileSync(resolve(consoleRoot, 'src/components/SystemWindow.tsx'), 'utf8');
  assert.match(sysWinSrc, /startImperativeResizeSession\(/);

  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(stageSrc, /createDimensionDeduplicator\(/);
});
