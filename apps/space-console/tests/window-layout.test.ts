import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_STAGE_FIT_INSETS,
  computeAgentStageWindowFits,
  computeAutoTileRects,
  computeSnapRect,
  LAYOUT_INSETS,
  type AgentStageWindowFit,
  type WindowRect,
} from '../src/window-layout';

function rectsOverlap(a: WindowRect, b: WindowRect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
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
  assert.ok(
    leftDesk.renderedY + leftDesk.renderedHeight <= 800 - AGENT_STAGE_FIT_INSETS.bottom + 0.5,
  );
  assert.ok(
    rightDesk.renderedX + rightDesk.renderedWidth <= 1280 - AGENT_STAGE_FIT_INSETS.side + 0.5,
  );

  // 2. Narrow 360x700 Antigravity MCP sidebar: must shrink uniformly while keeping left & right side-by-side
  const narrowFits = computeAgentStageWindowFits(splitWindows, { width: 360, height: 700 });
  const leftNarrow = narrowFits.get('win-left');
  const rightNarrow = narrowFits.get('win-right');
  assert.ok(leftNarrow && rightNarrow);
  assert.equal(leftNarrow.scale, rightNarrow.scale);
  assert.ok(leftNarrow.scale < 0.35);
  assert.ok(leftNarrow.renderedX >= AGENT_STAGE_FIT_INSETS.side - 0.5);
  assert.ok(rightNarrow.renderedX > leftNarrow.renderedX + leftNarrow.renderedWidth);
  assert.ok(
    rightNarrow.renderedX + rightNarrow.renderedWidth <= 360 - AGENT_STAGE_FIT_INSETS.side + 0.5,
  );
  assert.equal(rectsOverlap(fitRect(leftNarrow), fitRect(rightNarrow)), false);

  // 3. Spacious 1600x1000 stage: y=36 with 34px titlebar only shifts downward at 1:1 scale (no blur/shrinking)
  const wideFits = computeAgentStageWindowFits(splitWindows, { width: 1600, height: 1000 });
  const leftWide = wideFits.get('win-left');
  const rightWide = wideFits.get('win-right');
  assert.ok(leftWide && rightWide);
  assert.equal(leftWide.scale, 1);
  assert.equal(rightWide.scale, 1);
  assert.ok(
    Math.abs(rightWide.renderedX - (leftWide.renderedX + leftWide.renderedWidth) - 8) < 0.05,
  );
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
