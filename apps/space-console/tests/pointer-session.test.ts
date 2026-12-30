import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  startPointerSession,
  type PointerCaptureTarget,
  type PointerSessionEndReason,
  type PointerSessionOptions,
  type PointerSessionPoint,
} from '../src/lib/pointer-session';
import {
  computeMultiEdgeResizeRect,
  type MultiEdgeResizeBounds,
  type MultiEdgeResizeOptions,
  type RafScheduler,
  type ResizeEdge,
  type WindowRect,
} from '../src/window-layout';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function createManualRafScheduler() {
  let nextId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  let scheduledCount = 0;
  let canceledCount = 0;

  const scheduler: RafScheduler = {
    requestAnimationFrame(cb) {
      const id = nextId++;
      scheduledCount += 1;
      queued.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (queued.delete(id)) {
        canceledCount += 1;
      }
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
    get scheduledCount() {
      return scheduledCount;
    },
    get canceledCount() {
      return canceledCount;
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
  setCalls: number[] = [];
  releaseCalls: number[] = [];

  setPointerCapture(pointerId: number): void {
    this.setCalls.push(pointerId);
    this.captured.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.captured.has(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.releaseCalls.push(pointerId);
    this.captured.delete(pointerId);
  }
}

test('startPointerSession filters unrelated pointerId events across move, up, cancel, and lostpointercapture', () => {
  const target = new MockCaptureTarget();
  const raf = createManualRafScheduler();
  const moves: PointerSessionPoint[] = [];
  const ends: Array<{ moved: boolean; reason: PointerSessionEndReason }> = [];

  const options: PointerSessionOptions = {
    target,
    captureTarget: target,
    pointerId: 7,
    startX: 100,
    startY: 200,
    rafScheduler: raf.scheduler,
    onMove: (pt) => moves.push(pt),
    onEnd: (info) => ends.push(info),
  };
  startPointerSession(options);

  // Unrelated pointer events must be ignored completely
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 99, clientX: 500, clientY: 600 }));
  target.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 99 }));
  target.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 99 }));
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 99 }));
  raf.stepFrame();

  assert.equal(moves.length, 0);
  assert.equal(ends.length, 0);
  assert.equal(target.captured.has(7), true);

  // Matching pointerId moves and completes cleanly
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 7, clientX: 140, clientY: 260 }));
  raf.stepFrame();
  assert.deepEqual(moves, [{ clientX: 140, clientY: 260, dx: 40, dy: 60 }]);

  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 7, clientX: 140, clientY: 260 }));
  assert.deepEqual(ends, [{ moved: true, reason: 'up' }]);
  assert.deepEqual(target.setCalls, [7]);
  assert.deepEqual(target.releaseCalls, [7]);
  assert.equal(target.captured.size, 0);
});

test('startPointerSession coalesces bursts, flushes trailing frame on pointerup, and cancels pending frame on pointercancel', () => {
  const target = new EventTarget();
  const raf = createManualRafScheduler();
  const moves: PointerSessionPoint[] = [];
  const upEvents: Array<{ moved: boolean }> = [];

  startPointerSession({
    target,
    pointerId: 3,
    startX: 10,
    startY: 20,
    rafScheduler: raf.scheduler,
    onMove: (pt) => moves.push(pt),
    onUp: (info) => upEvents.push(info),
  });

  // 3 moves in one frame coalesce to 1 callback with latest coordinates
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 20, clientY: 30 }));
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 35, clientY: 45 }));
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 50, clientY: 70 }));
  assert.equal(moves.length, 0);
  assert.equal(raf.scheduledCount, 1);

  raf.stepFrame();
  assert.deepEqual(moves, [{ clientX: 50, clientY: 70, dx: 40, dy: 50 }]);

  // Pending trailing move flushes synchronously on pointerup before onUp
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 3, clientX: 90, clientY: 120 }));
  assert.equal(raf.pendingCount, 1);
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 3, clientX: 90, clientY: 120 }));

  assert.equal(raf.pendingCount, 0);
  assert.equal(raf.canceledCount, 1);
  assert.deepEqual(moves, [
    { clientX: 50, clientY: 70, dx: 40, dy: 50 },
    { clientX: 90, clientY: 120, dx: 80, dy: 100 },
  ]);
  assert.deepEqual(upEvents, [{ moved: true }]);

  // Second session: pointercancel drops pending frame without invoking onMove or onUp
  const cancelMoves: PointerSessionPoint[] = [];
  const cancelEvents: Array<{ moved: boolean; reason: string }> = [];
  let upCalled = false;

  startPointerSession({
    target,
    pointerId: 4,
    startX: 0,
    startY: 0,
    rafScheduler: raf.scheduler,
    onMove: (pt) => cancelMoves.push(pt),
    onUp: () => {
      upCalled = true;
    },
    onCancel: (info) => cancelEvents.push(info),
  });

  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 4, clientX: 60, clientY: 80 }));
  assert.equal(raf.pendingCount, 1);
  target.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 4 }));
  raf.stepFrame();

  assert.equal(cancelMoves.length, 0);
  assert.equal(upCalled, false);
  assert.deepEqual(cancelEvents, [{ moved: true, reason: 'cancel' }]);
});

test('startPointerSession cancels pending frames on lostpointercapture and makes cleanup idempotent', () => {
  const windowTarget = new EventTarget();
  const captureEl = new MockCaptureTarget();
  const raf = createManualRafScheduler();
  const moves: PointerSessionPoint[] = [];
  const reasons: PointerSessionEndReason[] = [];
  let upCalled = false;

  const cleanup = startPointerSession({
    target: windowTarget,
    captureTarget: captureEl,
    pointerId: 11,
    startX: 0,
    startY: 0,
    rafScheduler: raf.scheduler,
    onMove: (pt) => moves.push(pt),
    onUp: () => {
      upCalled = true;
    },
    onEnd: ({ reason }) => reasons.push(reason),
  });

  windowTarget.dispatchEvent(makePointerEvent('pointermove', { pointerId: 11, clientX: 100, clientY: 50 }));
  assert.equal(raf.pendingCount, 1);

  // lostpointercapture on captureTarget cancels pending frame and tears down session
  captureEl.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 11 }));
  raf.stepFrame();

  assert.equal(moves.length, 0);
  assert.equal(upCalled, false);
  assert.deepEqual(reasons, ['lostcapture']);
  assert.deepEqual(captureEl.releaseCalls, [11]);

  // Subsequent cleanup() or pointerup calls are no-ops
  cleanup();
  cleanup();
  windowTarget.dispatchEvent(makePointerEvent('pointerup', { pointerId: 11 }));
  assert.deepEqual(reasons, ['lostcapture']);
  assert.deepEqual(captureEl.releaseCalls, [11]);
});

test('startPointerSession enforces dragThreshold before invoking onDragStart and onMove', () => {
  const target = new EventTarget();
  let dragStarts = 0;
  const moves: PointerSessionPoint[] = [];
  const ups: Array<{ moved: boolean }> = [];

  // 1. Movement below threshold stays a click (moved: false)
  startPointerSession({
    target,
    pointerId: 1,
    startX: 100,
    startY: 100,
    dragThreshold: 6,
    coalesceFrames: false,
    onDragStart: () => {
      dragStarts += 1;
    },
    onMove: (pt) => moves.push(pt),
    onUp: (info) => ups.push(info),
  });

  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 103, clientY: 104 })); // hypot(3,4) = 5 < 6
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 103, clientY: 104 }));
  assert.equal(dragStarts, 0);
  assert.equal(moves.length, 0);
  assert.deepEqual(ups, [{ moved: false }]);

  // 2. Movement meeting threshold fires onDragStart once and emits moves
  startPointerSession({
    target,
    pointerId: 2,
    startX: 100,
    startY: 100,
    dragThreshold: 5,
    coalesceFrames: false,
    onDragStart: () => {
      dragStarts += 1;
    },
    onMove: (pt) => moves.push(pt),
    onUp: (info) => ups.push(info),
  });

  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 2, clientX: 103, clientY: 104 })); // hypot(3,4) = 5 >= 5
  target.dispatchEvent(makePointerEvent('pointermove', { pointerId: 2, clientX: 110, clientY: 112 }));
  target.dispatchEvent(makePointerEvent('pointerup', { pointerId: 2, clientX: 110, clientY: 112 }));

  assert.equal(dragStarts, 1);
  assert.deepEqual(moves, [
    { clientX: 103, clientY: 104, dx: 3, dy: 4 },
    { clientX: 110, clientY: 112, dx: 10, dy: 12 },
  ]);
  assert.deepEqual(ups, [{ moved: false }, { moved: true }]);
});

test('computeMultiEdgeResizeRect clamps all eight edges against min dimensions and work-area bounds', () => {
  const origin: WindowRect = { x: 200, y: 150, width: 600, height: 400 };
  const bounds: MultiEdgeResizeBounds = {
    minX: 76,
    minY: 68,
    maxRight: 1420,
    maxBottom: 808,
  };
  const opts: MultiEdgeResizeOptions = {
    minWidth: 520,
    minHeight: 380,
    bounds,
    round: true,
  };

  const cases: Array<{ edge: ResizeEdge; dx: number; dy: number; expected: WindowRect }> = [
    // East: grow past maxRight -> clamped to maxRight - origin.x (1220)
    { edge: 'e', dx: 900, dy: 0, expected: { x: 200, y: 150, width: 1220, height: 400 } },
    // East: shrink below minWidth -> clamped to 520
    { edge: 'e', dx: -400, dy: 0, expected: { x: 200, y: 150, width: 520, height: 400 } },
    // South: grow past maxBottom -> clamped to maxBottom - origin.y (658)
    { edge: 's', dx: 0, dy: 600, expected: { x: 200, y: 150, width: 600, height: 658 } },
    // West: pull left past minX -> x stops at 76, right edge stays anchored at 800
    { edge: 'w', dx: -500, dy: 0, expected: { x: 76, y: 150, width: 724, height: 400 } },
    // West: push right past minWidth -> width clamps to 520, right edge anchored at 800 -> x = 280
    { edge: 'w', dx: 400, dy: 0, expected: { x: 280, y: 150, width: 520, height: 400 } },
    // North: pull up past minY -> y stops at 68, bottom edge stays anchored at 550
    { edge: 'n', dx: 0, dy: -500, expected: { x: 200, y: 68, width: 600, height: 482 } },
    // North: push down past minHeight -> height clamps to 380, bottom edge anchored at 550 -> y = 170
    { edge: 'n', dx: 0, dy: 300, expected: { x: 200, y: 170, width: 600, height: 380 } },
    // Corner NW: pulls both north and west with fractional deltas rounded
    { edge: 'nw', dx: -50.4, dy: -30.6, expected: { x: 150, y: 119, width: 650, height: 431 } },
    // Corner SE: grows east and south
    { edge: 'se', dx: 100, dy: 50, expected: { x: 200, y: 150, width: 700, height: 450 } },
    // Corner NE: pulls north and shrinks east
    { edge: 'ne', dx: -40, dy: -20, expected: { x: 200, y: 130, width: 560, height: 420 } },
    // Corner SW: pulls west and grows south
    { edge: 'sw', dx: -40, dy: 20, expected: { x: 160, y: 150, width: 640, height: 420 } },
  ];

  for (const c of cases) {
    assert.deepEqual(
      computeMultiEdgeResizeRect(origin, c.edge, c.dx, c.dy, opts),
      c.expected,
      `Mismatch for edge=${c.edge} dx=${c.dx} dy=${c.dy}`,
    );
  }

  // Unbounded resize (e.g. WlandStage resize handles) clamps only to minWidth/minHeight
  assert.deepEqual(
    computeMultiEdgeResizeRect(
      { x: 0, y: 0, width: 500, height: 300 },
      'se',
      -400,
      -200,
      { minWidth: 320, minHeight: 220 },
    ),
    { x: 0, y: 0, width: 320, height: 220 },
  );
});

test('Hi0BrowserWindow, SystemWindow, and WlandStage delegate pointer drag/pan/resize sessions to startPointerSession', () => {
  for (const rel of [
    'src/components/Hi0BrowserWindow.tsx',
    'src/components/SystemWindow.tsx',
    'src/WlandStage.tsx',
  ]) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(
      src,
      /import\s*\{\s*startPointerSession\s*\}\s*from\s*['"]\.\.?\/lib\/pointer-session['"]/,
    );
    assert.match(src, /computeMultiEdgeResizeRect/);
    assert.doesNotMatch(
      src,
      /addEventListener\(\s*['"]pointermove['"]/,
      `${rel} must not hand-roll pointermove listeners`,
    );
    assert.doesNotMatch(
      src,
      /addEventListener\(\s*['"]pointerup['"]/,
      `${rel} must not hand-roll pointerup listeners`,
    );
    assert.doesNotMatch(
      src,
      /addEventListener\(\s*['"]pointercancel['"]/,
      `${rel} must not hand-roll pointercancel listeners`,
    );
  }
});
