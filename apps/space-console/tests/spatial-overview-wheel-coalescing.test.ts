import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  computeSpatialCanvasLayout,
  panSpatialCamera,
  zoomSpatialCameraAtPoint,
  type SpatialCanvasCamera,
} from '../src/components/spatial-browser-canvas';
import { createRafCoalescer, type RafScheduler } from '../src/window-layout';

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

interface BoundsRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Deterministic harness mirroring Hi0BrowserWindow's coalesced wheel/pinch camera controller
 * and cached track bounds lifecycle.
 */
function createOverviewCameraGestureHarness(options?: {
  initialBounds?: BoundsRect;
  stageSize?: { width: number; height: number };
}) {
  const raf = createManualRafScheduler();
  const stageSize = options?.stageSize ?? { width: 1280, height: 800 };
  const layout = computeSpatialCanvasLayout(['tab-1', 'tab-2', 'tab-3', 'tab-4'], stageSize);

  let currentBounds: BoundsRect = options?.initialBounds ?? {
    left: 40,
    top: 64,
    width: stageSize.width,
    height: stageSize.height,
  };
  let boundsReads = 0;

  const committedCameras: Array<SpatialCanvasCamera | null> = [];
  let manualCamera: SpatialCanvasCamera | null = null;
  let pendingManualCamera: SpatialCanvasCamera | null = null;
  let activeCameraRef: SpatialCanvasCamera = layout.fitCamera;
  let cachedTrackBounds: BoundsRect | null = null;
  let gestureBaseScale: number | null = null;
  let isCanvasPanning = false;
  let wheelSettleCallback: (() => void) | null = null;

  const clearCachedTrackBounds = () => {
    cachedTrackBounds = null;
  };

  const cameraRaf = createRafCoalescer<SpatialCanvasCamera>((next) => {
    pendingManualCamera = null;
    manualCamera = next;
    committedCameras.push(next);
  }, raf.scheduler);

  const cancelQueuedCameraFrame = () => {
    cameraRaf.cancel();
    pendingManualCamera = null;
  };

  const scheduleManualCamera = (next: SpatialCanvasCamera) => {
    pendingManualCamera = next;
    activeCameraRef = next;
    cameraRaf.schedule(next);
  };

  const resetManualCamera = () => {
    cancelQueuedCameraFrame();
    pendingManualCamera = null;
    activeCameraRef = layout.fitCamera;
    manualCamera = null;
    committedCameras.push(null);
  };

  // Mirrors render-time sync in Hi0BrowserWindow:
  // activeCameraRef.current = isNiriStripMode ? fitCamera : (pendingManualCameraRef.current ?? activeCamera)
  const simulateRender = (isNiriStripMode = false) => {
    const activeCamera = isNiriStripMode ? layout.fitCamera : (manualCamera ?? layout.fitCamera);
    activeCameraRef = isNiriStripMode ? layout.fitCamera : (pendingManualCamera ?? activeCamera);
  };

  const markActiveGesture = () => {
    isCanvasPanning = true;
    wheelSettleCallback = () => {
      wheelSettleCallback = null;
      clearCachedTrackBounds();
      isCanvasPanning = false;
    };
  };

  const resolveGestureFocal = (ev: { clientX?: number; clientY?: number }) => {
    if (!cachedTrackBounds) {
      boundsReads += 1;
      cachedTrackBounds = { ...currentBounds };
    }
    const bounds = cachedTrackBounds;
    const hasClientPoint =
      typeof ev.clientX === 'number' &&
      typeof ev.clientY === 'number' &&
      Number.isFinite(ev.clientX) &&
      Number.isFinite(ev.clientY) &&
      (ev.clientX !== 0 || ev.clientY !== 0);
    return hasClientPoint
      ? {
          x: ev.clientX! - bounds.left,
          y: ev.clientY! - bounds.top,
        }
      : {
          x: bounds.width / 2,
          y: bounds.height / 2,
        };
  };

  const dispatchWheel = (ev: {
    deltaX?: number;
    deltaY?: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    clientX?: number;
    clientY?: number;
  }) => {
    const dx = ev.deltaX ?? 0;
    const dy = ev.deltaY ?? 0;
    markActiveGesture();
    const curCam = activeCameraRef;
    if (ev.ctrlKey || ev.metaKey) {
      const focal = resolveGestureFocal(ev);
      const zoomFactor = Math.exp(-dy * 0.0045);
      scheduleManualCamera(zoomSpatialCameraAtPoint(curCam, focal, curCam.scale * zoomFactor));
      return;
    }
    scheduleManualCamera(
      panSpatialCamera(curCam, -dx, -dy, {
        worldWidth: layout.worldWidth,
        worldHeight: layout.worldHeight,
        viewportWidth: stageSize.width,
        viewportHeight: stageSize.height,
      }),
    );
  };

  const dispatchGestureStart = () => {
    gestureBaseScale = activeCameraRef.scale;
    isCanvasPanning = true;
  };

  const dispatchGestureChange = (ev: { scale: number; clientX?: number; clientY?: number }) => {
    const baseScale = gestureBaseScale ?? activeCameraRef.scale;
    const focal = resolveGestureFocal(ev);
    scheduleManualCamera(zoomSpatialCameraAtPoint(activeCameraRef, focal, baseScale * ev.scale));
  };

  const dispatchGestureEnd = () => {
    cameraRaf.flush();
    clearCachedTrackBounds();
    gestureBaseScale = null;
    isCanvasPanning = false;
  };

  const fireWheelSettle = () => {
    wheelSettleCallback?.();
  };

  const resizeTrack = (nextBounds: BoundsRect) => {
    currentBounds = nextBounds;
    clearCachedTrackBounds();
  };

  const cleanup = () => {
    cancelQueuedCameraFrame();
    clearCachedTrackBounds();
    wheelSettleCallback = null;
  };

  return {
    raf,
    layout,
    stageSize,
    dispatchWheel,
    dispatchGestureStart,
    dispatchGestureChange,
    dispatchGestureEnd,
    fireWheelSettle,
    resizeTrack,
    resetManualCamera,
    simulateRender,
    cleanup,
    get committedCameras() {
      return committedCameras;
    },
    get manualCamera() {
      return manualCamera;
    },
    get activeCamera() {
      return activeCameraRef;
    },
    get boundsReads() {
      return boundsReads;
    },
    get isCanvasPanning() {
      return isCanvasPanning;
    },
  };
}

test('multi-event wheel pan burst accumulates all deltas accurately and commits once per animation frame', () => {
  const harness = createOverviewCameraGestureHarness();
  const panBounds = {
    worldWidth: harness.layout.worldWidth,
    worldHeight: harness.layout.worldHeight,
    viewportWidth: harness.stageSize.width,
    viewportHeight: harness.stageSize.height,
  };

  const deltas = [
    { deltaX: 12, deltaY: -8 },
    { deltaX: 18, deltaY: -14 },
    { deltaX: 25, deltaY: 6 },
    { deltaX: -5, deltaY: 20 },
  ];

  // Expected synchronous accumulation
  let expected = harness.layout.fitCamera;
  for (const d of deltas) {
    expected = panSpatialCamera(expected, -d.deltaX, -d.deltaY, panBounds);
  }

  // Dispatch first event and simulate an intermediate React re-render (e.g. setIsCanvasPanning(true))
  harness.dispatchWheel(deltas[0]!);
  harness.simulateRender(false);

  for (const d of deltas.slice(1)) {
    harness.dispatchWheel(d);
  }

  assert.equal(harness.committedCameras.length, 0, 'no React camera commit before RAF fires');
  assert.equal(harness.raf.scheduledCount, 1, 'burst schedules exactly one animation frame');

  harness.raf.stepFrame(16.67);

  assert.equal(harness.committedCameras.length, 1, 'burst commits once on animation frame');
  assert.deepEqual(harness.manualCamera, expected, 'accumulated pan deltas match exact sequential pan');
});

test('multi-event wheel zoom burst caches track bounds to one read, accumulates zoom deltas, and commits once per frame', () => {
  const harness = createOverviewCameraGestureHarness({
    initialBounds: { left: 100, top: 80, width: 1280, height: 800 },
  });

  const zoomEvents = [
    { deltaY: -40, clientX: 500, clientY: 380, ctrlKey: true },
    { deltaY: -35, clientX: 520, clientY: 390, ctrlKey: true },
    { deltaY: -25, clientX: 540, clientY: 400, ctrlKey: true },
  ];

  let expected = harness.layout.fitCamera;
  for (const ev of zoomEvents) {
    const focal = { x: ev.clientX - 100, y: ev.clientY - 80 };
    expected = zoomSpatialCameraAtPoint(expected, focal, expected.scale * Math.exp(-ev.deltaY * 0.0045));
  }

  for (const ev of zoomEvents) {
    harness.dispatchWheel(ev);
  }

  assert.equal(harness.boundsReads, 1, 'track.getBoundingClientRect() is cached across the zoom burst');
  assert.equal(harness.committedCameras.length, 0);
  assert.equal(harness.raf.scheduledCount, 1);

  harness.raf.stepFrame(16.67);

  assert.equal(harness.committedCameras.length, 1);
  assert.ok(harness.manualCamera);
  assert.ok(Math.abs(harness.manualCamera.scale - expected.scale) < 1e-9);
  assert.ok(Math.abs(harness.manualCamera.translateX - expected.translateX) < 1e-9);
  assert.ok(Math.abs(harness.manualCamera.translateY - expected.translateY) < 1e-9);

  // Settle timer invalidates cached track bounds so the next burst re-measures
  harness.fireWheelSettle();
  assert.equal(harness.isCanvasPanning, false);

  harness.dispatchWheel({ deltaY: -20, clientX: 500, clientY: 380, ctrlKey: true });
  assert.equal(harness.boundsReads, 2, 'track bounds re-read after wheelSettleTimer clears cache');
});

test('pinch gesture burst coalesces gesturechange events, flushes synchronously on gestureend, and clears cached bounds', () => {
  const harness = createOverviewCameraGestureHarness({
    initialBounds: { left: 60, top: 40, width: 1280, height: 800 },
  });

  const baseScale = harness.layout.fitCamera.scale;
  const focal1 = { x: 400 - 60, y: 300 - 40 };
  const focal2 = { x: 420 - 60, y: 310 - 40 };

  let expected = zoomSpatialCameraAtPoint(harness.layout.fitCamera, focal1, baseScale * 1.15);
  expected = zoomSpatialCameraAtPoint(expected, focal2, baseScale * 1.35);

  harness.dispatchGestureStart();
  harness.dispatchGestureChange({ scale: 1.15, clientX: 400, clientY: 300 });
  harness.dispatchGestureChange({ scale: 1.35, clientX: 420, clientY: 310 });

  assert.equal(harness.boundsReads, 1, 'pinch burst reads track bounds once');
  assert.equal(harness.committedCameras.length, 0, 'no commit before frame or gestureend');
  assert.equal(harness.raf.pendingCount, 1);

  // gestureend flushes pending frame synchronously and cancels scheduled RAF
  harness.dispatchGestureEnd();
  assert.equal(harness.raf.pendingCount, 0);
  assert.equal(harness.raf.canceledCount, 1);
  assert.equal(harness.committedCameras.length, 1);
  assert.equal(harness.isCanvasPanning, false);
  assert.ok(harness.manualCamera);
  assert.ok(Math.abs(harness.manualCamera.scale - expected.scale) < 1e-9);
  assert.ok(Math.abs(harness.manualCamera.translateX - expected.translateX) < 1e-9);
  assert.ok(Math.abs(harness.manualCamera.translateY - expected.translateY) < 1e-9);

  // Subsequent RAF step should not emit a duplicate commit
  harness.raf.stepFrame(16.67);
  assert.equal(harness.committedCameras.length, 1);

  // Next gesture re-reads bounds because gestureend cleared the cache
  harness.dispatchGestureStart();
  harness.dispatchGestureChange({ scale: 1.05, clientX: 400, clientY: 300 });
  assert.equal(harness.boundsReads, 2);
});

test('cleanup and fit-all reset cancel pending animation frames so stale frames never overwrite reset state', () => {
  const harness = createOverviewCameraGestureHarness();

  // Queue a wheel pan then immediately reset to Fit All (null)
  harness.dispatchWheel({ deltaX: 80, deltaY: 40 });
  assert.equal(harness.raf.pendingCount, 1);

  harness.resetManualCamera();
  assert.equal(harness.raf.pendingCount, 0);
  assert.equal(harness.raf.canceledCount, 1);
  assert.equal(harness.manualCamera, null);

  // Stepping RAF must not overwrite the null reset
  harness.raf.stepFrame(16.67);
  assert.equal(harness.manualCamera, null);
  assert.deepEqual(harness.committedCameras, [null]);

  // Queue another burst then run effect cleanup (unmount / mode switch)
  harness.dispatchWheel({ deltaX: 50, deltaY: 30 });
  assert.equal(harness.raf.pendingCount, 1);

  harness.cleanup();
  assert.equal(harness.raf.pendingCount, 0);
  assert.equal(harness.raf.canceledCount, 2);

  harness.raf.stepFrame(33.33);
  assert.deepEqual(harness.committedCameras, [null], 'cleanup drops queued frame without committing');
});

test('cached track bounds invalidate when window or track resizes mid-burst', () => {
  const harness = createOverviewCameraGestureHarness({
    initialBounds: { left: 20, top: 50, width: 1280, height: 800 },
  });

  harness.dispatchWheel({ deltaY: -30, clientX: 320, clientY: 250, ctrlKey: true });
  assert.equal(harness.boundsReads, 1);

  // Window/track resize invalidates cached bounds
  harness.resizeTrack({ left: 120, top: 90, width: 1440, height: 900 });
  harness.dispatchWheel({ deltaY: -30, clientX: 320, clientY: 250, ctrlKey: true });
  assert.equal(harness.boundsReads, 2, 'track bounds re-measured after resize invalidation');
});

test('Wayland projection offset cache performs zero layout reads on camera-only updates and refreshes on geometry change or ResizeObserver', () => {
  let hostReads = 0;
  let trackReads = 0;
  let hostLeft = 10;
  let hostTop = 20;
  let trackLeft = 34;
  let trackTop = 76;

  const hostParent = {
    getBoundingClientRect() {
      hostReads += 1;
      return { left: hostLeft, top: hostTop };
    },
  };
  const trackEl = {
    getBoundingClientRect() {
      trackReads += 1;
      return { left: trackLeft, top: trackTop };
    },
  };

  let cachedOffset: {
    offsetX: number;
    offsetY: number;
    hostParent: typeof hostParent;
    trackEl: typeof trackEl;
    geometryKey: string;
  } | null = null;

  const resolveOffsets = (geometryKey: string, forceMeasure = false) => {
    if (
      !forceMeasure &&
      cachedOffset &&
      cachedOffset.hostParent === hostParent &&
      cachedOffset.trackEl === trackEl &&
      cachedOffset.geometryKey === geometryKey
    ) {
      return { offsetX: cachedOffset.offsetX, offsetY: cachedOffset.offsetY };
    }
    const hostRect = hostParent.getBoundingClientRect();
    const trackRect = trackEl.getBoundingClientRect();
    const offsetX = trackRect.left - hostRect.left;
    const offsetY = trackRect.top - hostRect.top;
    cachedOffset = { offsetX, offsetY, hostParent, trackEl, geometryKey };
    return { offsetX, offsetY };
  };

  // Initial mount measures once
  assert.deepEqual(resolveOffsets('overview:0:0:0:0:1280:800'), { offsetX: 24, offsetY: 56 });
  assert.equal(hostReads, 1);
  assert.equal(trackReads, 1);

  // 10 consecutive camera-only pan/zoom commits perform zero layout reads
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(resolveOffsets('overview:0:0:0:0:1280:800'), { offsetX: 24, offsetY: 56 });
  }
  assert.equal(hostReads, 1);
  assert.equal(trackReads, 1);

  // Geometry prop change (e.g. layout switch or rect change) triggers re-measure
  trackTop = 104;
  assert.deepEqual(resolveOffsets('single:0:0:0:0:1280:800'), { offsetX: 24, offsetY: 84 });
  assert.equal(hostReads, 2);
  assert.equal(trackReads, 2);

  // ResizeObserver callback (e.g. hostParent resized) clears cache and forces re-measure
  hostLeft = 0;
  trackLeft = 48;
  cachedOffset = null;
  assert.deepEqual(resolveOffsets('single:0:0:0:0:1280:800', true), { offsetX: 48, offsetY: 84 });
  assert.equal(hostReads, 3);
  assert.equal(trackReads, 3);
});

test('Hi0BrowserWindow.tsx wires wheel/pinch camera coalescing, cached track bounds, and cached Wayland projection offsets', () => {
  const srcPath = path.resolve(import.meta.dirname, '../src/components/Hi0BrowserWindow.tsx');
  const source = readFileSync(srcPath, 'utf8');

  // Coalesced wheel/pinch camera commits with flush on gestureend and cancel on cleanup/reset
  assert.match(source, /const cameraRaf = createRafCoalescer<SpatialCanvasCamera>\(/);
  assert.match(source, /scheduleManualCamera\(zoomSpatialCameraAtPoint\(/);
  assert.match(source, /scheduleManualCamera\(\s*panSpatialCamera\(/);
  assert.match(source, /cameraRaf\.flush\(\);/);
  assert.match(source, /cameraRaf\.cancel\(\);/);
  assert.match(source, /cancelQueuedCameraFrameRef\.current\?\.\(\);/);
  assert.doesNotMatch(source, /\bcommitManualCamera\b/);

  // Cached track bounds in resolveGestureFocal with invalidation on settle, gestureend, and resize
  assert.match(source, /const bounds = cachedTrackBounds \?\? \(cachedTrackBounds = track\.getBoundingClientRect\(\)\);/);
  assert.match(source, /window\.addEventListener\('resize',\s*clearCachedTrackBounds\);/);
  assert.match(source, /window\.removeEventListener\('resize',\s*clearCachedTrackBounds\);/);
  assert.match(source, /invalidateGestureTrackBoundsRef\.current\?\.\(\);/);

  // Cached Wayland projection offsets and hostParent ResizeObserver observation
  assert.match(source, /const cachedProjectionOffsetRef = useRef</);
  assert.match(source, /cached\.geometryKey === projectionGeometryKey/);
  assert.match(source, /if \(hostParent\) ro\.observe\(hostParent\);/);
});
