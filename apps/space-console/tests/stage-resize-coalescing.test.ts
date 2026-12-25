import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createRafCoalescer,
  createStageBoundsGuard,
  resolveNextViewportSize,
  type RafScheduler,
  type ViewportSize,
} from '../src/window-layout';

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
    const callbacks = Array.from(queued.entries());
    queued.clear();
    for (const [, cb] of callbacks) {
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

test('resolveNextViewportSize returns previous reference when dimensions match and next when changed', () => {
  const prev: ViewportSize = { width: 1280, height: 800 };

  const same = resolveNextViewportSize(prev, { width: 1280, height: 800 });
  assert.equal(same, prev, 'expected exact previous reference for identical viewport dimensions');

  const wider = resolveNextViewportSize(prev, { width: 1440, height: 800 });
  assert.notEqual(wider, prev);
  assert.deepEqual(wider, { width: 1440, height: 800 });

  const taller = resolveNextViewportSize(prev, { width: 1280, height: 900 });
  assert.notEqual(taller, prev);
  assert.deepEqual(taller, { width: 1280, height: 900 });
});

test('coalesced stage resize collapses mixed window.resize and ResizeObserver bursts to one measurement per frame and bails out on unchanged dimensions', () => {
  const raf = createManualRafScheduler();
  let currentHostSize: ViewportSize = { width: 1280, height: 800 };
  let stageViewport: ViewportSize = { width: 1280, height: 800 };
  let measurements = 0;
  let stateTransitions = 0;

  const updateSize = () => {
    measurements += 1;
    const next = { width: currentHostSize.width, height: currentHostSize.height };
    const resolved = resolveNextViewportSize(stageViewport, next);
    if (resolved !== stageViewport) {
      stageViewport = resolved;
      stateTransitions += 1;
    }
  };

  const coalescer = createRafCoalescer<void>(() => {
    updateSize();
  }, raf.scheduler);

  // Initial synchronous mount measurement with identical dimensions should bail out
  updateSize();
  assert.equal(measurements, 1);
  assert.equal(stateTransitions, 0);

  // Burst of window.resize + ResizeObserver ticks in a single frame
  currentHostSize = { width: 1300, height: 810 };
  coalescer.schedule(undefined);
  currentHostSize = { width: 1360, height: 840 };
  coalescer.schedule(undefined);
  currentHostSize = { width: 1440, height: 900 };
  coalescer.schedule(undefined);

  assert.equal(measurements, 1);
  assert.equal(raf.scheduledCount, 1);

  raf.stepFrame(16.67);
  assert.equal(measurements, 2);
  assert.equal(stateTransitions, 1);
  assert.deepEqual(stageViewport, { width: 1440, height: 900 });

  // No-op resize burst with same final dimensions measures once and skips state update
  coalescer.schedule(undefined);
  coalescer.schedule(undefined);
  raf.stepFrame(33.33);
  assert.equal(measurements, 3);
  assert.equal(stateTransitions, 1);
});

test('unmount cancellation drops pending stage resize animation frame without invoking callback', () => {
  const raf = createManualRafScheduler();
  let callbackRuns = 0;

  const coalescer = createRafCoalescer<void>(() => {
    callbackRuns += 1;
  }, raf.scheduler);

  coalescer.schedule(undefined);
  coalescer.schedule(undefined);
  assert.equal(raf.pendingCount, 1);

  coalescer.cancel();
  assert.equal(raf.canceledCount, 1);
  assert.equal(raf.pendingCount, 0);

  raf.stepFrame(16.67);
  assert.equal(callbackRuns, 0);
});

test('createStageBoundsGuard deduplicates identical bounds per Wland instance and applies initial bounds on reconnect', () => {
  const applyBounds = createStageBoundsGuard();

  const createMockWland = () => {
    const calls: Array<[number, number, number, number]> = [];
    return {
      calls,
      engine: {
        setBounds(w: number, h: number, dw: number, dh: number) {
          calls.push([w, h, dw, dh]);
        },
      },
    };
  };

  const firstInstance = createMockWland();

  // First call applies bounds
  assert.equal(applyBounds(firstInstance, 1256, 630), true);
  assert.deepEqual(firstInstance.calls, [[1256, 630, 1256, 630]]);

  // Duplicate bounds on the same instance are skipped
  assert.equal(applyBounds(firstInstance, 1256, 630), false);
  assert.equal(firstInstance.calls.length, 1);

  // Changed width or height applies again
  assert.equal(applyBounds(firstInstance, 1416, 630), true);
  assert.equal(applyBounds(firstInstance, 1416, 730), true);
  assert.deepEqual(firstInstance.calls, [
    [1256, 630, 1256, 630],
    [1416, 630, 1416, 630],
    [1416, 730, 1416, 730],
  ]);

  // Duplicate after change is skipped
  assert.equal(applyBounds(firstInstance, 1416, 730), false);
  assert.equal(firstInstance.calls.length, 3);

  // Reconnecting with a brand-new Wland instance always applies initial bounds even if unchanged
  const reconnectedInstance = createMockWland();
  assert.equal(applyBounds(reconnectedInstance, 1416, 730), true);
  assert.deepEqual(reconnectedInstance.calls, [[1416, 730, 1416, 730]]);
  assert.equal(applyBounds(reconnectedInstance, 1416, 730), false);
  assert.equal(reconnectedInstance.calls.length, 1);
});

test('WlandStage.tsx wires both stage resize listeners through createRafCoalescer, bails out unchanged viewports, and guards engine setBounds', () => {
  const srcPath = path.resolve(import.meta.dirname, '../src/WlandStage.tsx');
  const source = readFileSync(srcPath, 'utf8');

  assert.match(source, /const applyStageEngineBounds = createStageBoundsGuard<Wland>\(\);/);
  assert.match(source, /applyStageEngineBounds\(wl,\s*workW,\s*decoratedWorkH\);/);
  assert.match(source, /setStageViewport\(\(prev\)\s*=>\s*resolveNextViewportSize\(prev,\s*next\)\)/);
  assert.match(source, /const resizeCoalescer = createRafCoalescer<void>\(/);
  assert.match(source, /window\.addEventListener\('resize',\s*scheduleUpdateSize\)/);
  assert.match(source, /resizeCoalescer\.cancel\(\);/);
  assert.match(source, /const boundsResizeCoalescer = createRafCoalescer<void>\(/);
  assert.match(source, /boundsResizeCoalescer\.schedule\(undefined\);/);
  assert.match(source, /boundsResizeCoalescer\.cancel\(\);/);
});
