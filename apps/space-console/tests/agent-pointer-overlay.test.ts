import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LiveActivityHighlight } from '../src/types/activity';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

interface Point2D {
  x: number;
  y: number;
}

/** Reference implementation matching the previous per-frame computePolylineProgress helper. */
function computePolylineProgress(
  pts: Point2D[],
  progress: number,
): { visible: Point2D[]; tip: Point2D } {
  if (pts.length === 0) return { visible: [], tip: { x: 0, y: 0 } };
  if (pts.length === 1 || progress <= 0) return { visible: [pts[0]], tip: pts[0] };
  if (progress >= 1) return { visible: pts, tip: pts[pts.length - 1] };

  const segLengths: number[] = [];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    segLengths.push(len);
    totalLen += len;
  }
  if (totalLen <= 0.001) return { visible: [pts[0]], tip: pts[pts.length - 1] };

  const targetDist = totalLen * progress;
  let acc = 0;
  const visible: Point2D[] = [pts[0]];
  for (let i = 0; i < segLengths.length; i += 1) {
    const segLen = segLengths[i];
    if (acc + segLen >= targetDist) {
      const remain = targetDist - acc;
      const frac = segLen > 0 ? remain / segLen : 1;
      const a = pts[i];
      const b = pts[i + 1];
      const tip = {
        x: a.x + (b.x - a.x) * frac,
        y: a.y + (b.y - a.y) * frac,
      };
      visible.push(tip);
      return { visible, tip };
    }
    acc += segLen;
    visible.push(pts[i + 1]);
  }
  return { visible: pts, tip: pts[pts.length - 1] };
}

test('precomputePolyline and samplePrecomputedPolyline match computePolylineProgress at 0, midpoint, and 1', async () => {
  const { precomputePolyline, samplePrecomputedPolyline } = await import(
    '../src/components/AgentPointerOverlay'
  );

  const pts: Point2D[] = [
    { x: 10, y: 20 },
    { x: 110, y: 20 }, // length 100
    { x: 110, y: 120 }, // length 100
    { x: 190, y: 180 }, // length 100 (3-4-5 triangle * 20)
  ];

  const precomputed = precomputePolyline(pts);
  assert.equal(precomputed.totalLength, 300);
  assert.deepEqual(precomputed.segLengths, [100, 100, 100]);
  assert.equal(precomputed.pointsAttr, '10.0,20.0 110.0,20.0 110.0,120.0 190.0,180.0');

  for (const progress of [0, 0.5, 1]) {
    const expected = computePolylineProgress(pts, progress);
    const actual = samplePrecomputedPolyline(precomputed, progress);
    assert.ok(
      Math.abs(actual.tip.x - expected.tip.x) < 1e-6,
      `tip.x mismatch at progress=${progress}: ${actual.tip.x} vs ${expected.tip.x}`,
    );
    assert.ok(
      Math.abs(actual.tip.y - expected.tip.y) < 1e-6,
      `tip.y mismatch at progress=${progress}: ${actual.tip.y} vs ${expected.tip.y}`,
    );
    const expectedDashOffset = precomputed.totalLength * (1 - progress);
    assert.ok(
      Math.abs(actual.dashOffset - expectedDashOffset) < 1e-6,
      `dashOffset mismatch at progress=${progress}: ${actual.dashOffset} vs ${expectedDashOffset}`,
    );
  }
});

test('samplePrecomputedPolyline handles empty, single-point, and zero-length strokes safely', async () => {
  const { precomputePolyline, samplePrecomputedPolyline } = await import(
    '../src/components/AgentPointerOverlay'
  );

  const empty = precomputePolyline([]);
  assert.deepEqual(samplePrecomputedPolyline(empty, 0.5), {
    tip: { x: 0, y: 0 },
    dashOffset: 0,
  });

  const single = precomputePolyline([{ x: 42, y: 84 }]);
  assert.equal(single.pointsAttr, '');
  for (const progress of [0, 0.5, 1]) {
    assert.deepEqual(samplePrecomputedPolyline(single, progress), {
      tip: { x: 42, y: 84 },
      dashOffset: 0,
    });
  }

  const zeroLength = precomputePolyline([
    { x: 50, y: 60 },
    { x: 50, y: 60 },
    { x: 50.0002, y: 60 },
  ]);
  for (const progress of [0, 0.5, 1]) {
    const sampled = samplePrecomputedPolyline(zeroLength, progress);
    assert.equal(sampled.dashOffset, 0);
    assert.deepEqual(sampled.tip, { x: 50.0002, y: 60 });
  }
});

test('AgentPointerOverlay renders transform-based cursor positioning, highlights, ripples, and stroke dasharray', async () => {
  const { AgentPointerOverlay } = await import('../src/components/AgentPointerOverlay');
  const win = { x: 100, y: 50, width: 1000, height: 500 };

  // 1. Element highlight with edge-aware pill flip
  const elemHighlight: LiveActivityHighlight = {
    actionId: 'act-elem',
    space: 'viewport_logical',
    kind: 'element',
    x: 850,
    y: 480,
    width: 100,
    height: 40,
    summary: 'Click Submit',
    userDisplayName: 'Agent',
  };
  const elemHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, { highlight: elemHighlight, win }),
  );
  assert.match(elemHtml, /class="hi0-action-highlight"/);
  assert.match(
    elemHtml,
    /class="hi0-agent-cursor"[^>]*style="transform:translate3d\(80cqw, 90cqh, 0\)"/,
  );
  assert.doesNotMatch(
    elemHtml,
    /class="hi0-agent-cursor"[^>]*style="[^"]*(?:left|top):/,
    'Cursor must be positioned via CSS transform rather than inline left/top',
  );
  assert.match(elemHtml, /data-flip-left="true"/);
  assert.match(elemHtml, /data-flip-up="true"/);

  // 2. Click ripple
  const clickHighlight: LiveActivityHighlight = {
    actionId: 'act-click',
    space: 'viewport_logical',
    kind: 'click',
    x: 300,
    y: 150,
    width: 0,
    height: 0,
  };
  const clickHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, { highlight: clickHighlight, win }),
  );
  assert.match(clickHtml, /class="hi0-agent-pointer-ripple"/);

  // 3. Animated stroke uses precomputed full points + stroke-dasharray / stroke-dashoffset
  const strokeHighlight: LiveActivityHighlight = {
    actionId: 'act-stroke',
    space: 'viewport_logical',
    kind: 'stroke',
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    points: [
      { x: 100, y: 50 },
      { x: 200, y: 50 },
      { x: 200, y: 150 },
    ],
  };
  const strokeHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, { highlight: strokeHighlight, win }),
  );
  assert.match(strokeHtml, /points="0\.0,0\.0 100\.0,0\.0 100\.0,100\.0"/);
  assert.match(strokeHtml, /stroke-dasharray="200"/);
  assert.match(strokeHtml, /stroke-dashoffset="200"/);

  // 4. Zero-length stroke sets stroke-dashoffset="0" and places cursor at final point
  const zeroStrokeHighlight: LiveActivityHighlight = {
    actionId: 'act-zero-stroke',
    space: 'viewport_logical',
    kind: 'stroke',
    x: 200,
    y: 100,
    width: 0,
    height: 0,
    points: [
      { x: 200, y: 100 },
      { x: 200, y: 100 },
    ],
  };
  const zeroStrokeHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, { highlight: zeroStrokeHighlight, win }),
  );
  assert.match(zeroStrokeHtml, /stroke-dashoffset="0"/);
  assert.match(
    zeroStrokeHtml,
    /class="hi0-agent-cursor"[^>]*style="transform:translate3d\(10cqw, 10cqh, 0\)"/,
  );
});

test('AgentPointerOverlay avoids per-frame setProgress state updates and uses transform CSS container units', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/components/AgentPointerOverlay.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    src,
    /\bsetProgress\b/,
    'AgentPointerOverlay must not call setProgress on requestAnimationFrame',
  );
  assert.match(
    src,
    /usePrefersReducedMotion/,
    'AgentPointerOverlay must subscribe to prefers-reduced-motion via a stateful effect',
  );
  assert.match(
    src,
    /mql\.addEventListener\('change'/,
    'Reduced motion hook must subscribe to MediaQueryList change events',
  );
  assert.match(
    src,
    /useMemo\([\s\S]*formatActivitySummary\(highlight,\s*locale\)/,
    'formatActivitySummary and shortSummary must be memoized by highlight and locale',
  );
  assert.match(
    src,
    /translate3d\(\$\{xPct\}cqw, \$\{yPct\}cqh, 0\)/,
    'Cursor positioning must use translate3d with cqw/cqh container units',
  );

  const css = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(
    css,
    /\.hi0-agent-pointer-layer\s*\{[^}]*container-type:\s*size;/s,
    '.hi0-agent-pointer-layer must declare container-type: size',
  );
  assert.match(
    css,
    /\.hi0-agent-cursor\s*\{[^}]*left:\s*0;[^}]*top:\s*0;[^}]*will-change:\s*transform;[^}]*transition:\s*transform\s+180ms/s,
    '.hi0-agent-cursor must anchor at left: 0; top: 0 and transition transform',
  );
  assert.doesNotMatch(
    css,
    /\.hi0-agent-cursor\s*\{[^}]*will-change:\s*left,\s*top/s,
    '.hi0-agent-cursor must not declare will-change: left, top',
  );
});

test('resolveCursorTaskIntent and opt-in cursorMorphMode map all 9 task states cleanly', async () => {
  const { resolveCursorTaskIntent } = await import('../src/components/agent-cursor-morph');
  const { AgentPointerOverlay, loadAgentCursorMorphModule } = await import(
    '../src/components/AgentPointerOverlay'
  );
  await loadAgentCursorMorphModule();
  const win = { x: 0, y: 0, width: 1280, height: 800 };
  const base: LiveActivityHighlight = {
    actionId: 'morph-test',
    space: 'viewport_logical',
    x: 640,
    y: 400,
    width: 0,
    height: 0,
    userDisplayName: 'Hi0',
    summary: '测试状态',
  };

  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'move', tool: 'ui_pointer' }), 'move');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'click', tool: 'ui_act' }), 'click');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'drag', tool: 'ui_pointer' }), 'drag');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'stroke', tool: 'ui_pointer' }), 'stroke');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'move', tool: 'ui_type' }), 'type');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'move', tool: 'ui_observe' }), 'inspect');
  assert.equal(resolveCursorTaskIntent({ ...base, kind: 'move', tool: 'shell_exec' }), 'code');
  assert.equal(
    resolveCursorTaskIntent({ ...base, kind: 'move', windowKey: 'stage' }),
    'thinking',
  );
  assert.equal(
    resolveCursorTaskIntent({ ...base, kind: 'move', tool: 'human_takeover' }),
    'takeover',
  );

  // Hybrid mode: spatial intent renders morph glyph; non-spatial intent collapses to arrowless beacon
  const inspectHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: { ...base, kind: 'move', tool: 'ui_observe' },
      win,
      cursorMorphMode: 'hybrid',
    }),
  );
  assert.match(inspectHtml, /data-morph-mode="hybrid"/);
  assert.match(inspectHtml, /data-task-intent="inspect"/);
  assert.match(inspectHtml, /hi0-cursor-glyph--inspect/);
  assert.doesNotMatch(inspectHtml, /data-beacon-only="true"/);

  const thinkingHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: { ...base, kind: 'move', tool: 'thinking', windowKey: 'stage' },
      win,
      cursorMorphMode: 'hybrid',
    }),
  );
  assert.match(thinkingHtml, /data-beacon-only="true"/);
  assert.match(thinkingHtml, /hi0-cursor-pill-emblem/);
  assert.doesNotMatch(thinkingHtml, /hi0-agent-cursor__arrow/);

  // Anchor-badge mode keeps stylized pointer + micro state badge
  const anchorHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: { ...base, kind: 'move', tool: 'shell_exec' },
      win,
      cursorMorphMode: 'anchor-badge',
      cursorStyleFamily: 'bibata-drop',
    }),
  );
  assert.match(anchorHtml, /hi0-cursor-glyph--bibata/);
  assert.match(anchorHtml, /hi0-cursor-anchor-badge/);

  // All 6 stylized cursor families render distinct silhouettes cleanly
  const families = [
    ['bibata-drop', /hi0-cursor-glyph--bibata/],
    ['volantes-aero', /hi0-cursor-glyph--volantes/],
    ['hi0-spirit', /hi0-cursor-glyph--spirit/],
    ['googledot-geo', /hi0-cursor-glyph--googledot/],
    ['future-cyber', /hi0-cursor-glyph--future/],
    ['catppuccin-kite', /hi0-cursor-glyph--catppuccin/],
  ] as const;
  for (const [family, pattern] of families) {
    const html = renderToStaticMarkup(
      React.createElement(AgentPointerOverlay, {
        highlight: { ...base, kind: 'move', tool: 'ui_pointer' },
        win,
        cursorMorphMode: 'hybrid',
        cursorStyleFamily: family,
      }),
    );
    assert.match(html, pattern, `Expected family ${family} silhouette`);
  }
});

test('Salt Lake 8-state production cursor maps all spatial kinds and renders ref/scroll/key telemetry cleanly', async () => {
  const { AgentPointerOverlay, resolveSaltLakeCursorState } = await import(
    '../src/components/AgentPointerOverlay'
  );
  const win = { x: 0, y: 0, width: 1280, height: 800 };
  const base: LiveActivityHighlight = {
    actionId: 'saltlake-test',
    space: 'viewport_logical',
    x: 400,
    y: 300,
    width: 120,
    height: 36,
    userId: 'hi0-builtin',
    userDisplayName: 'Hi0',
    summary: 'Clicking New Game',
  };

  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'move', tool: 'ui_pointer' }), 'pointer');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'click', tool: 'ui_act' }), 'click');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'move', tool: 'ui_wait' }), 'wait');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'inspect', tool: 'ui_observe' }), 'inspect');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'type', tool: 'ui_type' }), 'type');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'drag', tool: 'ui_pointer' }), 'drag');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'scroll', tool: 'ui_act' }), 'scroll');
  assert.equal(resolveSaltLakeCursorState({ ...base, kind: 'move', tool: 'human_takeover' }), 'takeover');

  const elemHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: { ...base, kind: 'element', tool: 'ui_act', refLabel: '@e0:s1:n4' },
      win,
    }),
  );
  assert.match(elemHtml, /hi0-action-highlight__corner--tl/);
  assert.match(elemHtml, /hi0-action-highlight__ref">@e0:s1:n4<\/span>/);
  assert.match(elemHtml, /hi0-agent-cursor__saltlake/);
  assert.match(elemHtml, /data-hotspot="tip"/);

  const scrollHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: { ...base, kind: 'scroll', tool: 'ui_act', deltaY: 520, keyLabel: 'PageDown' },
      win,
    }),
  );
  assert.match(scrollHtml, /data-saltlake-state="scroll"/);
  assert.match(scrollHtml, /data-hotspot="center"/);
  assert.match(scrollHtml, /hi0-agent-cursor__telemetry">\+520px<\/span>/);
  assert.match(scrollHtml, /hi0-agent-cursor__key">PageDown<\/kbd>/);
});

test('Agent cursor style preference defaults to saltlake-teal (A1), persists switches, and switches hotspot for minimal-dot', async () => {
  const {
    DEFAULT_AGENT_CURSOR_STYLE,
    normalizeAgentCursorStyle,
    setAgentCursorStyle,
    USER_AGENT_CURSOR_STYLES,
  } = await import('../src/lib/agent-cursor-style');
  const { AgentPointerOverlay } = await import('../src/components/AgentPointerOverlay');

  assert.equal(DEFAULT_AGENT_CURSOR_STYLE, 'saltlake-teal');
  assert.equal(normalizeAgentCursorStyle('unknown'), 'saltlake-teal');
  assert.equal(normalizeAgentCursorStyle('full-chroma-blunt'), 'saltlake-teal');
  assert.equal(USER_AGENT_CURSOR_STYLES[0], 'saltlake-teal');

  const win = { x: 0, y: 0, width: 1280, height: 800 };
  const base: LiveActivityHighlight = {
    actionId: 'cursor-style-test',
    space: 'viewport_logical',
    x: 400,
    y: 300,
    width: 120,
    height: 36,
    kind: 'click',
    tool: 'ui_act',
    userId: 'hi0-builtin',
    userDisplayName: 'Hi0',
    summary: 'Clicking button',
  };

  try {
    setAgentCursorStyle('saltlake-teal');
    const a1Html = renderToStaticMarkup(
      React.createElement(AgentPointerOverlay, { highlight: base, win }),
    );
    assert.match(a1Html, /data-cursor-style="saltlake-teal"/);
    assert.match(a1Html, /data-hotspot="tip"/);

    setAgentCursorStyle('minimal-dot');
    const dotHtml = renderToStaticMarkup(
      React.createElement(AgentPointerOverlay, { highlight: base, win }),
    );
    assert.match(dotHtml, /data-cursor-style="minimal-dot"/);
    assert.match(dotHtml, /data-hotspot="center"/);
  } finally {
    setAgentCursorStyle(DEFAULT_AGENT_CURSOR_STYLE);
  }
});

test('stage agent pointer z-index token sits below dock and shell overlays without adding a stacking context to .hi0-live-stage', () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');

  const ptrMatch = tokensCss.match(/--hi0-z-agent-pointer:\s*(\d+);/);
  const dockMatch = tokensCss.match(/--hi0-z-dock:\s*(\d+);/);
  assert.ok(ptrMatch, 'tokens.css must define --hi0-z-agent-pointer');
  assert.ok(dockMatch, 'tokens.css must define --hi0-z-dock');
  const ptrZ = Number(ptrMatch[1]);
  const dockZ = Number(dockMatch[1]);
  assert.equal(ptrZ, 3950, '--hi0-z-agent-pointer must be 3950');
  assert.ok(ptrZ > 3799 && ptrZ < dockZ, 'agent pointer z-index must sit above pinned windows and below dock');

  // Verify shell overlay tokens all sit strictly above --hi0-z-agent-pointer
  for (const token of [
    '--z-activity-sheet',
    '--hi0-z-workspace-strip',
    '--hi0-z-fullscreen-activity',
    '--hi0-z-fullscreen-outputs',
  ]) {
    const m = tokensCss.match(new RegExp(`${token}:\\s*(\\d+);`));
    assert.ok(m, `tokens.css must define ${token}`);
    assert.ok(Number(m[1]) > ptrZ, `${token} (${m[1]}) must paint above --hi0-z-agent-pointer (${ptrZ})`);
  }

  assert.match(
    stageSrc,
    /zIndex:\s*'var\(--hi0-z-agent-pointer\)'/,
    'WlandStage.tsx must use var(--hi0-z-agent-pointer) on the stage pointer wrapper',
  );
  assert.doesNotMatch(
    stageSrc,
    /zIndex:\s*4300/,
    'WlandStage.tsx must not hardcode zIndex: 4300',
  );

  const liveStageRule = consoleCss.match(/\.hi0-live-stage\s*\{([^}]*)\}/);
  assert.ok(liveStageRule, '.hi0-live-stage rule must exist in console.css');
  assert.doesNotMatch(
    liveStageRule[1],
    /\bz-index\s*:/,
    '.hi0-live-stage must not declare z-index so unified window interleaving stays intact',
  );
});

test('AgentPointerOverlay uses overflow: visible, flips top-edge @e ref chip inside, and clamps 210px pill on narrow windows', async () => {
  const { AgentPointerOverlay, computeAgentPillPlacement } = await import(
    '../src/components/AgentPointerOverlay'
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const overlaySrc = readFileSync(resolve(consoleRoot, 'src/components/AgentPointerOverlay.tsx'), 'utf8');

  assert.match(
    consoleCss,
    /\.hi0-agent-pointer-layer\s*\{[^}]*overflow:\s*visible;/s,
    '.hi0-agent-pointer-layer must use overflow: visible',
  );
  assert.match(
    consoleCss,
    /\.hi0-agent-pointer-svg\s*\{[^}]*overflow:\s*hidden;/s,
    '.hi0-agent-pointer-svg must keep SVG trajectories clipped inside viewBox',
  );
  assert.match(
    consoleCss,
    /\.hi0-action-highlight__ref\[data-flip-inside='true'\]\s*\{[^}]*top:\s*2px;/s,
    '.hi0-action-highlight__ref[data-flip-inside="true"] must anchor inside the top border',
  );
  assert.match(
    overlaySrc,
    /new ResizeObserver\(/,
    'AgentPointerOverlay must observe container dimensions via ResizeObserver outside rAF',
  );

  // Top-edge element at y = 0 flips @e ref badge inside
  const win = { x: 0, y: 0, width: 320, height: 240 };
  const topElemHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: {
        actionId: 'top-ref',
        space: 'viewport_logical',
        kind: 'element',
        x: 12,
        y: 0,
        width: 120,
        height: 32,
        refLabel: '@e0:s1:n1',
        userId: 'hi0-builtin',
        userDisplayName: 'Hi0',
        summary: 'Clicking top bar',
      },
      win,
    }),
  );
  assert.match(
    topElemHtml,
    /class="hi0-action-highlight__ref"[^>]*data-flip-inside="true">@e0:s1:n1<\/span>/,
  );

  // Pixel-space placement on a 320x240 narrow window with 210px pill keeps pill inside [8, 312] x [8, 232]
  for (const [xPct, yPct] of [
    [0, 0],
    [50, 50],
    [100, 0],
    [100, 100],
    [0, 100],
  ] as const) {
    const p = computeAgentPillPlacement({
      cursorXPct: xPct,
      cursorYPct: yPct,
      containerWidth: 320,
      containerHeight: 240,
      pillWidth: 210,
      pillHeight: 28,
    });
    const cursorX = (xPct / 100) * 320;
    const cursorY = (yPct / 100) * 240;
    const finalLeft = (p.flipLeft ? cursorX + 32 - 8 - 210 : cursorX + 14) + p.shiftX;
    const finalRight = finalLeft + 210;
    const finalTop = (p.flipUp ? cursorY + 32 - 22 - 28 : cursorY + 15) + p.shiftY;
    const finalBottom = finalTop + 28;
    assert.ok(
      finalLeft >= 8 && finalRight <= 312,
      `Pill horizontally out of bounds at (${xPct}%, ${yPct}%): [${finalLeft}, ${finalRight}]`,
    );
    assert.ok(
      finalTop >= 8 && finalBottom <= 232,
      `Pill vertically out of bounds at (${xPct}%, ${yPct}%): [${finalTop}, ${finalBottom}]`,
    );
  }
});

test('Salt Lake Teal pill uses AA pillBg oklch(0.50 0.085 212), custom user colors darken via color-mix, and summary opacity is 0.94', async () => {
  const { CHROMA_PALETTES } = await import('../src/components/ChromaticRingGlyph');
  const { AgentPointerOverlay } = await import('../src/components/AgentPointerOverlay');
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');

  assert.equal(CHROMA_PALETTES.saltlake.accent, 'oklch(0.60 0.120 212)');
  assert.equal(CHROMA_PALETTES.saltlake.pillBg, 'oklch(0.50 0.085 212)');
  assert.match(
    consoleCss,
    /\.hi0-agent-cursor__summary\s*\{[^}]*opacity:\s*0\.94;/s,
    '.hi0-agent-cursor__summary must raise opacity to 0.94 for WCAG AA contrast',
  );

  const win = { x: 0, y: 0, width: 1000, height: 600 };
  const saltLakeHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: {
        actionId: 'aa-saltlake',
        space: 'viewport_logical',
        kind: 'click',
        x: 300,
        y: 200,
        width: 40,
        height: 40,
        userId: 'hi0-builtin',
        userDisplayName: 'Hi0',
        summary: 'Clicking Submit',
      },
      win,
    }),
  );
  assert.match(
    saltLakeHtml,
    /class="hi0-agent-cursor__pill"[^>]*style="[^"]*background-color:oklch\(0\.50 0\.085 212\)/,
    'Default Salt Lake pill must use AA pillBg',
  );

  const customColorHtml = renderToStaticMarkup(
    React.createElement(AgentPointerOverlay, {
      highlight: {
        actionId: 'aa-custom',
        space: 'viewport_logical',
        kind: 'click',
        x: 300,
        y: 200,
        width: 40,
        height: 40,
        userId: 'external-agent',
        userColor: 'oklch(0.65 0.16 145)',
        userDisplayName: 'External',
        summary: 'Running step',
      },
      win,
    }),
  );
  assert.match(
    customColorHtml,
    /class="hi0-agent-cursor__pill"[^>]*style="[^"]*background-color:color-mix\(in oklch, oklch\(0\.65 0\.16 145\) 78%/,
    'Custom rawUserColor pill must darken via CSS color-mix',
  );
});
