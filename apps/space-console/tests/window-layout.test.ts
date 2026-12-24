import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_STAGE_FIT_INSETS,
  computeAgentStageWindowFits,
  computeAutoTileRects,
  computeSnapRect,
  computeWaylandDragFrame,
  createRafCoalescer,
  LAYOUT_INSETS,
  type AgentStageWindowFit,
  type RafScheduler,
  type WindowRect,
} from '../src/window-layout';

function rectsOverlap(a: WindowRect, b: WindowRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function assertInsideWorkArea(rect: WindowRect, viewport: { width: number; height: number }): void {
  assert.ok(rect.width > 0, `expected positive width, got ${rect.width}`);
  assert.ok(rect.height > 0, `expected positive height, got ${rect.height}`);
  assert.ok(rect.x >= LAYOUT_INSETS.gutter, `expected x >= ${LAYOUT_INSETS.gutter}, got ${rect.x}`);
  assert.ok(rect.y >= LAYOUT_INSETS.top, `expected y >= ${LAYOUT_INSETS.top}, got ${rect.y}`);
  assert.ok(
    rect.x + rect.width <= viewport.width - LAYOUT_INSETS.gutter,
    `expected right edge <= ${viewport.width - LAYOUT_INSETS.gutter}, got ${rect.x + rect.width}`,
  );
  assert.ok(
    rect.y + rect.height <= viewport.height - LAYOUT_INSETS.bottom,
    `expected bottom edge <= ${viewport.height - LAYOUT_INSETS.bottom}, got ${rect.y + rect.height}`,
  );
}

test('computeSnapRect left and right split cleanly with exact insets and gap', () => {
  const viewport = { width: 1280, height: 800 };
  const left = computeSnapRect('left', viewport);
  const right = computeSnapRect('right', viewport);

  assertInsideWorkArea(left, viewport);
  assertInsideWorkArea(right, viewport);
  assert.equal(left.x, LAYOUT_INSETS.gutter);
  assert.equal(left.y, LAYOUT_INSETS.top);
  assert.equal(right.x - (left.x + left.width), LAYOUT_INSETS.gap);
  assert.equal(right.x + right.width, 1280 - LAYOUT_INSETS.gutter);
  assert.equal(left.y + left.height, 800 - LAYOUT_INSETS.bottom);
  assert.equal(right.y + right.height, 800 - LAYOUT_INSETS.bottom);
  assert.equal(rectsOverlap(left, right), false);
});

test('computeSnapRect handles odd viewport width without losing outer gutter', () => {
  const viewport = { width: 1281, height: 801 };
  const left = computeSnapRect('left', viewport);
  const right = computeSnapRect('right', viewport);

  assert.equal(left.x, LAYOUT_INSETS.gutter);
  assert.equal(right.x - (left.x + left.width), LAYOUT_INSETS.gap);
  assert.equal(right.x + right.width, 1281 - LAYOUT_INSETS.gutter);
  assert.equal(left.height, 801 - LAYOUT_INSETS.top - LAYOUT_INSETS.bottom);
});

test('computeSnapRect center stays centered and clear of Dock and top bar', () => {
  const viewport = { width: 1440, height: 900 };
  const center = computeSnapRect('center', viewport);

  assertInsideWorkArea(center, viewport);
  const leftMargin = center.x;
  const rightMargin = viewport.width - (center.x + center.width);
  assert.ok(Math.abs(leftMargin - rightMargin) <= 1);
});

test('computeAutoTileRects arranges 1, 2, 3, 4, and 5 windows cleanly without overlap', () => {
  const viewport = { width: 1440, height: 900 };

  assert.deepEqual(computeAutoTileRects(0, viewport), []);

  const one = computeAutoTileRects(1, viewport);
  assert.equal(one.length, 1);
  assertInsideWorkArea(one[0], viewport);

  const two = computeAutoTileRects(2, viewport);
  assert.deepEqual(two, [computeSnapRect('left', viewport), computeSnapRect('right', viewport)]);

  for (const count of [3, 4, 5, 6]) {
    const rects = computeAutoTileRects(count, viewport);
    assert.equal(rects.length, count);
    for (let i = 0; i < rects.length; i++) {
      assertInsideWorkArea(rects[i], viewport);
      for (let j = i + 1; j < rects.length; j++) {
        assert.equal(
          rectsOverlap(rects[i], rects[j]),
          false,
          `expected rect ${i} and ${j} for count=${count} not to overlap`,
        );
      }
    }
  }

  const three = computeAutoTileRects(3, viewport);
  assert.equal(three[1].x - (three[0].x + three[0].width), 12);
  assert.equal(three[2].y - (three[1].y + three[1].height), 12);
});

test('layout helpers remain positive on constrained viewports', () => {
  const tiny = { width: 240, height: 220 };
  const snap = computeSnapRect('left', tiny);
  const grid = computeAutoTileRects(3, tiny);
  assert.ok(snap.width >= 1 && snap.height >= 1);
  assert.equal(grid.length, 3);
  for (const r of grid) {
    assert.ok(r.width >= 1 && r.height >= 1);
  }
});

function fitRect(fit: AgentStageWindowFit): WindowRect {
  return {
    x: fit.renderedX,
    y: fit.renderedVisualTop,
    width: fit.renderedWidth,
    height: fit.renderedY + fit.renderedHeight - fit.renderedVisualTop,
  };
}

test('computeAgentStageWindowFits preserves left/right split-screen separation during AGENT_CONTROL (desktop and narrow MCP sidebar)', () => {
  // Exact shadow-compositor split-screen coordinates for layout="left" and layout="right" on 1280x800
  const splitWindows = [
    { key: 'win-left', x: 8, y: 36, width: 628, height: 688, titlebarHeight: 34 },
    { key: 'win-right', x: 644, y: 36, width: 628, height: 688, titlebarHeight: 34 },
  ];

  // 1. Desktop 1280x800 stage: must scale uniformly and preserve left/right split with zero overlap
  const desktopFits = computeAgentStageWindowFits(splitWindows, { width: 1280, height: 800 });
  const leftDesk = desktopFits.get('win-left');
  const rightDesk = desktopFits.get('win-right');
  assert.ok(leftDesk && rightDesk);
  assert.equal(leftDesk.scale, rightDesk.scale, 'both split windows must share a uniform scale');
  assert.ok(leftDesk.scale > 0 && leftDesk.scale <= 1);
  assert.equal(leftDesk.needsTransform, true);
  assert.ok(
    rightDesk.renderedX > leftDesk.renderedX + leftDesk.renderedWidth + 1,
    `right window (${rightDesk.renderedX}) must stay cleanly right of left window (${leftDesk.renderedX + leftDesk.renderedWidth})`,
  );
  assert.equal(rectsOverlap(fitRect(leftDesk), fitRect(rightDesk)), false);
  assert.ok(leftDesk.renderedVisualTop >= AGENT_STAGE_FIT_INSETS.top - 0.5);
  assert.ok(rightDesk.renderedVisualTop >= AGENT_STAGE_FIT_INSETS.top - 0.5);
  assert.ok(leftDesk.renderedY + leftDesk.renderedHeight <= 800 - AGENT_STAGE_FIT_INSETS.bottom + 0.5);
  assert.ok(rightDesk.renderedX + rightDesk.renderedWidth <= 1280 - AGENT_STAGE_FIT_INSETS.side + 0.5);

  // 2. Narrow 360x700 Antigravity MCP sidebar: must shrink uniformly while keeping left & right side-by-side
  const narrowFits = computeAgentStageWindowFits(splitWindows, { width: 360, height: 700 });
  const leftNarrow = narrowFits.get('win-left');
  const rightNarrow = narrowFits.get('win-right');
  assert.ok(leftNarrow && rightNarrow);
  assert.equal(leftNarrow.scale, rightNarrow.scale);
  assert.ok(leftNarrow.scale < 0.35);
  assert.ok(leftNarrow.renderedX >= AGENT_STAGE_FIT_INSETS.side - 0.5);
  assert.ok(rightNarrow.renderedX > leftNarrow.renderedX + leftNarrow.renderedWidth);
  assert.ok(rightNarrow.renderedX + rightNarrow.renderedWidth <= 360 - AGENT_STAGE_FIT_INSETS.side + 0.5);
  assert.equal(rectsOverlap(fitRect(leftNarrow), fitRect(rightNarrow)), false);

  // 3. Spacious 1600x1000 stage: y=36 with 34px titlebar only shifts downward at 1:1 scale (no blur/shrinking)
  const wideFits = computeAgentStageWindowFits(splitWindows, { width: 1600, height: 1000 });
  const leftWide = wideFits.get('win-left');
  const rightWide = wideFits.get('win-right');
  assert.ok(leftWide && rightWide);
  assert.equal(leftWide.scale, 1);
  assert.equal(rightWide.scale, 1);
  assert.ok(Math.abs(rightWide.renderedX - (leftWide.renderedX + leftWide.renderedWidth) - 8) < 0.05);
  assert.ok(leftWide.renderedVisualTop >= AGENT_STAGE_FIT_INSETS.top - 0.5);
});

test('computeAgentStageWindowFits preserves 3-window L+TR+BR tiled layout and skips transform when already inside safe bounds', () => {
  const threeWindows = [
    { key: 'left', x: 8, y: 36, width: 620, height: 688, titlebarHeight: 34 },
    { key: 'top-right', x: 640, y: 36, width: 620, height: 320, titlebarHeight: 34 },
    { key: 'bottom-right', x: 640, y: 404, width: 620, height: 320, titlebarHeight: 34 },
  ];
  const fits = computeAgentStageWindowFits(threeWindows, { width: 420, height: 640 });
  const left = fits.get('left')!;
  const topRight = fits.get('top-right')!;
  const bottomRight = fits.get('bottom-right')!;
  assert.ok(left && topRight && bottomRight);
  assert.equal(left.scale, topRight.scale);
  assert.equal(topRight.scale, bottomRight.scale);
  assert.ok(topRight.renderedX > left.renderedX + left.renderedWidth);
  assert.ok(bottomRight.renderedX > left.renderedX + left.renderedWidth);
  assert.ok(bottomRight.renderedVisualTop > topRight.renderedY + topRight.renderedHeight);
  assert.equal(rectsOverlap(fitRect(left), fitRect(topRight)), false);
  assert.equal(rectsOverlap(fitRect(left), fitRect(bottomRight)), false);
  assert.equal(rectsOverlap(fitRect(topRight), fitRect(bottomRight)), false);

  // Already inside safe bounds -> zero transform (pixel-sharp 1:1)
  const cleanWindows = [
    { key: 'a', x: 24, y: 110, width: 460, height: 480, titlebarHeight: 34 },
    { key: 'b', x: 504, y: 110, width: 460, height: 480, titlebarHeight: 34 },
  ];
  const noopFits = computeAgentStageWindowFits(cleanWindows, { width: 1280, height: 800 });
  assert.equal(noopFits.get('a')?.needsTransform, false);
  assert.equal(noopFits.get('b')?.needsTransform, false);
  assert.equal(noopFits.get('a')?.translateX, 0);
  assert.equal(noopFits.get('b')?.translateY, 0);

  // Degenerate / empty inputs are ignored cleanly
  assert.equal(computeAgentStageWindowFits([], { width: 1280, height: 800 }).size, 0);
  assert.equal(
    computeAgentStageWindowFits([{ key: 'zero', x: 0, y: 0, width: 0, height: 100 }], {
      width: 1280,
      height: 800,
    }).size,
    0,
  );
});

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

test('createRafCoalescer batches pointermove bursts to one callback per frame with latest coordinates', () => {
  const raf = createManualRafScheduler();
  const applied: Array<{ x: number; y: number }> = [];
  const coalescer = createRafCoalescer<{ x: number; y: number }>((pt) => {
    applied.push(pt);
  }, raf.scheduler);

  coalescer.schedule({ x: 10, y: 20 });
  coalescer.schedule({ x: 25, y: 40 });
  coalescer.schedule({ x: 50, y: 80 });

  assert.equal(applied.length, 0);
  assert.equal(raf.scheduledCount, 1);
  assert.equal(raf.pendingCount, 1);

  raf.stepFrame(16.67);
  assert.deepEqual(applied, [{ x: 50, y: 80 }]);
  assert.equal(raf.pendingCount, 0);

  // Subsequent burst schedules a fresh frame
  coalescer.schedule({ x: 60, y: 90 });
  coalescer.schedule({ x: 75, y: 110 });
  assert.equal(raf.scheduledCount, 2);
  raf.stepFrame(33.33);
  assert.deepEqual(applied, [
    { x: 50, y: 80 },
    { x: 75, y: 110 },
  ]);
});

test('createRafCoalescer flushes trailing coordinates synchronously on pointerup and cancels pending frame', () => {
  const raf = createManualRafScheduler();
  const applied: Array<{ x: number; y: number }> = [];
  const coalescer = createRafCoalescer<{ x: number; y: number }>((pt) => {
    applied.push(pt);
  }, raf.scheduler);

  coalescer.schedule({ x: 100, y: 120 });
  coalescer.schedule({ x: 145, y: 190 });

  assert.equal(coalescer.flush(), true);
  assert.deepEqual(applied, [{ x: 145, y: 190 }]);
  assert.equal(raf.canceledCount, 1);
  assert.equal(raf.pendingCount, 0);

  // Second flush with no pending input is a no-op
  assert.equal(coalescer.flush(), false);
  raf.stepFrame(16.67);
  assert.equal(applied.length, 1);
});

test('createRafCoalescer drops pending work cleanly on pointercancel without invoking callback', () => {
  const raf = createManualRafScheduler();
  const applied: Array<{ x: number; y: number }> = [];
  const coalescer = createRafCoalescer<{ x: number; y: number }>((pt) => {
    applied.push(pt);
  }, raf.scheduler);

  coalescer.schedule({ x: 200, y: 240 });
  coalescer.schedule({ x: 260, y: 300 });
  coalescer.cancel();

  assert.equal(raf.canceledCount, 1);
  assert.equal(raf.pendingCount, 0);
  raf.stepFrame(16.67);
  assert.equal(applied.length, 0);
  assert.equal(coalescer.flush(), false);
});

test('createRafCoalescer reduces 1000 Hz pointermove burst to display refresh rate (60 Hz)', () => {
  const raf = createManualRafScheduler();
  const totalEvents = 1000;
  const frameIntervalMs = 1000 / 60;

  let unbatchedCalls = 0;
  let batchedCalls = 0;
  let lastBatchedX = -1;

  const coalescer = createRafCoalescer<number>((x) => {
    batchedCalls += 1;
    lastBatchedX = x;
  }, raf.scheduler);

  let nextFrameTime = frameIntervalMs;
  for (let ms = 1; ms <= totalEvents; ms++) {
    unbatchedCalls += 1;
    coalescer.schedule(ms);
    if (ms >= nextFrameTime) {
      raf.stepFrame(ms);
      nextFrameTime += frameIntervalMs;
    }
  }
  coalescer.flush();

  assert.equal(unbatchedCalls, 1000);
  assert.ok(
    batchedCalls <= 61 && batchedCalls >= 59,
    `expected ~60 frame callbacks for 1s @ 60 Hz, got ${batchedCalls}`,
  );
  assert.equal(lastBatchedX, totalEvents);
});

test('computeWaylandDragFrame clamps window bounds and resolves left, right, maximize, and null snap zones', () => {
  const snapshot = {
    startX: 400,
    startY: 200,
    startLeft: 300,
    startTop: 150,
    elWidth: 600,
    hostWidth: 1280,
    hostHeight: 800,
    viewportWidth: 1280,
    minContentTop: 94,
  };

  // Normal interior drag
  const mid = computeWaylandDragFrame(snapshot, 520, 260);
  assert.equal(mid.left, 420);
  assert.equal(mid.top, 210);
  assert.equal(mid.translateX, 120);
  assert.equal(mid.translateY, 60);
  assert.equal(mid.snapZone, null);

  // Left edge snap + left clamping (x >= 16 prevents half-clipped offscreen stage cards)
  const leftEdge = computeWaylandDragFrame(snapshot, 10, 260);
  assert.equal(leftEdge.snapZone, 'left');
  assert.equal(leftEdge.left, 16);
  const farLeft = computeWaylandDragFrame(snapshot, -900, 260);
  assert.equal(farLeft.left, 16);
  assert.equal(farLeft.snapZone, 'left');

  // Right edge snap + right clamping (hostWidth - 80 = 1200)
  const rightEdge = computeWaylandDragFrame(snapshot, 1270, 260);
  assert.equal(rightEdge.snapZone, 'right');
  assert.equal(rightEdge.left, 1170);
  const farRight = computeWaylandDragFrame(snapshot, 1800, 260);
  assert.equal(farRight.left, 1200);
  assert.equal(farRight.snapZone, 'right');

  // Top edge maximize snap + minContentTop clamping
  const topEdge = computeWaylandDragFrame(snapshot, 500, 10);
  assert.equal(topEdge.snapZone, 'maximize');
  assert.equal(topEdge.top, snapshot.minContentTop);

  // Bottom clamping (hostHeight - 40 = 760)
  const farBottom = computeWaylandDragFrame(snapshot, 500, 1400);
  assert.equal(farBottom.top, 760);
  assert.equal(farBottom.snapZone, null);

  // Null host falls back to unclamped maxLeft/maxTop while still clamping min bounds
  const noHost = computeWaylandDragFrame(
    { ...snapshot, hostWidth: null, hostHeight: null },
    2000,
    1500,
  );
  assert.equal(noHost.left, 1900);
  assert.equal(noHost.top, 1450);
  assert.equal(noHost.snapZone, 'right');
});
