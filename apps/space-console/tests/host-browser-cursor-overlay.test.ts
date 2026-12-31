import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HostBrowserCursorMessage } from '../src/components/host-browser-helpers';
import {
  createHostBrowserCursorStore,
  HOST_BROWSER_CURSOR_INACTIVITY_MS,
} from '../src/stores/host-browser-cursor-store';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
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
const REACT_MEMO_TYPE = Symbol.for('react.memo');

function createDeterministicClock() {
  let now = 0;
  let nextTimerId = 1;
  let nextRafId = 1;
  const timers = new Map<number, { dueAt: number; cb: () => void }>();
  const rafs = new Map<number, FrameRequestCallback>();

  const setTimeoutFake = (cb: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> => {
    const id = nextTimerId++;
    timers.set(id, { dueAt: now + ms, cb });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  };

  const clearTimeoutFake = (id: ReturnType<typeof globalThis.setTimeout>): void => {
    timers.delete(id as unknown as number);
  };

  const requestAnimationFrameFake = (cb: FrameRequestCallback): number => {
    const id = nextRafId++;
    rafs.set(id, cb);
    return id;
  };

  const cancelAnimationFrameFake = (id: number): void => {
    rafs.delete(id);
  };

  const stepFrame = (timestamp = now): void => {
    const entries = Array.from(rafs.entries());
    rafs.clear();
    for (const [, cb] of entries) {
      cb(timestamp);
    }
  };

  const advanceTime = (ms: number): void => {
    const target = now + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of timers.entries()) {
        if (entry.dueAt <= target && entry.dueAt < earliestDue) {
          earliestDue = entry.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      now = earliestDue;
      entry?.cb();
    }
    now = target;
  };

  return {
    get now() {
      return now;
    },
    get pendingTimerCount() {
      return timers.size;
    },
    get pendingRafCount() {
      return rafs.size;
    },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    requestAnimationFrame: requestAnimationFrameFake,
    cancelAnimationFrame: cancelAnimationFrameFake,
    stepFrame,
    advanceTime,
  };
}

function makeCursor(
  x: number,
  y: number,
  ts: number,
  action?: string,
): HostBrowserCursorMessage {
  return {
    type: 'cursor',
    x,
    y,
    ts,
    ...(action ? { action } : {}),
  };
}

test('host-browser-cursor-store coalesces 14 cursor messages at 12ms (~83Hz) to at most one notification per animation frame', () => {
  const clock = createDeterministicClock();
  const store = createHostBrowserCursorStore({
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const observed: Array<HostBrowserCursorMessage | null> = [];
  let frameNotifications = 0;
  let maxNotificationsInSingleFrame = 0;
  const unsub = store.subscribe(() => {
    frameNotifications += 1;
    observed.push(store.getSnapshot());
  });

  // Simulate 14 cursor messages spaced 12 ms apart (~83 Hz) with 16.67 ms animation frames
  const frameIntervalMs = 16.67;
  let nextFrameAt = frameIntervalMs;
  let framesStepped = 0;

  for (let i = 0; i < 14; i += 1) {
    const msgTime = i * 12;
    while (nextFrameAt <= msgTime) {
      clock.advanceTime(nextFrameAt - clock.now);
      frameNotifications = 0;
      clock.stepFrame(nextFrameAt);
      maxNotificationsInSingleFrame = Math.max(maxNotificationsInSingleFrame, frameNotifications);
      framesStepped += 1;
      nextFrameAt += frameIntervalMs;
    }
    clock.advanceTime(msgTime - clock.now);
    store.publish(makeCursor(100 + i * 20, 200 + i * 10, 1000 + msgTime, 'move'));
  }

  // Flush final animation frame
  clock.advanceTime(nextFrameAt - clock.now);
  frameNotifications = 0;
  clock.stepFrame(nextFrameAt);
  maxNotificationsInSingleFrame = Math.max(maxNotificationsInSingleFrame, frameNotifications);
  framesStepped += 1;

  assert.equal(
    maxNotificationsInSingleFrame,
    1,
    'store must emit at most one notification per animation frame',
  );
  assert.ok(
    observed.length <= framesStepped && observed.length < 14,
    `expected coalesced notifications (< 14), got ${observed.length} across ${framesStepped} frames`,
  );
  const last = store.getSnapshot();
  assert.ok(last);
  assert.equal(last.x, 100 + 13 * 20);
  assert.equal(last.y, 200 + 13 * 10);

  unsub();
  store.dispose();
});

test('host-browser-cursor-store preserves discrete click, mousePressed, and scroll events followed immediately by move in the same frame', () => {
  for (const discreteAction of ['click', 'mousePressed', 'scroll'] as const) {
    const clock = createDeterministicClock();
    const store = createHostBrowserCursorStore({
      requestAnimationFrame: clock.requestAnimationFrame,
      cancelAnimationFrame: clock.cancelAnimationFrame,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    const delivered: Array<HostBrowserCursorMessage | null> = [];
    store.subscribe(() => {
      delivered.push(store.getSnapshot());
    });

    // Earlier move, then discrete event, then two trailing moves — all within one frame
    store.publish(makeCursor(10, 10, 1, 'move'));
    store.publish(makeCursor(120, 240, 2, discreteAction));
    store.publish(makeCursor(130, 250, 3, 'move'));
    store.publish(makeCursor(145, 265, 4, 'move'));

    assert.equal(delivered.length, 0, 'no synchronous notification before animation frame');
    assert.equal(clock.pendingRafCount, 1, 'only one animation frame scheduled');

    // Frame 1 delivers the discrete event (not overwritten by trailing moves)
    clock.stepFrame(16.67);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.action, discreteAction);
    assert.equal(delivered[0]?.x, 120);
    assert.equal(delivered[0]?.y, 240);
    assert.equal(clock.pendingRafCount, 1, 'follow-up frame scheduled for trailing move');

    // Frame 2 delivers the latest coalesced trailing move
    clock.stepFrame(33.34);
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]?.action, 'move');
    assert.equal(delivered[1]?.x, 145);
    assert.equal(delivered[1]?.y, 265);
    assert.equal(clock.pendingRafCount, 0);

    store.dispose();
  }
});

test('host-browser-cursor-store clears automatically after 2200 ms inactivity and cancels pending timers on clear/dispose', () => {
  const clock = createDeterministicClock();
  const store = createHostBrowserCursorStore({
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const snapshots: Array<HostBrowserCursorMessage | null> = [];
  store.subscribe(() => {
    snapshots.push(store.getSnapshot());
  });

  store.publish(makeCursor(320, 180, 100, 'move'));
  clock.stepFrame(16.67);
  assert.equal(store.getSnapshot()?.x, 320);

  // Just before 2200 ms: still active
  clock.advanceTime(HOST_BROWSER_CURSOR_INACTIVITY_MS - 1);
  assert.equal(store.getSnapshot()?.x, 320);

  // Exactly at 2200 ms: cleared to null
  clock.advanceTime(1);
  assert.equal(store.getSnapshot(), null);
  assert.equal(snapshots[snapshots.length - 1], null);
  assert.equal(clock.pendingTimerCount, 0);

  // Subsequent cursor resets the 2200 ms timer
  store.publish(makeCursor(400, 220, 200, 'move'));
  clock.stepFrame(2216.67);
  clock.advanceTime(1500);
  store.publish(makeCursor(420, 240, 1700, 'move'));
  clock.stepFrame(3716.67);
  clock.advanceTime(1500);
  assert.equal(store.getSnapshot()?.x, 420, 'timer must reset on subsequent cursor message');

  // Clear cancels both pending inactivity timer and pending rAF
  store.publish(makeCursor(450, 260, 3200, 'move'));
  assert.equal(clock.pendingRafCount, 1);
  assert.equal(clock.pendingTimerCount, 1);

  store.clear();
  assert.equal(clock.pendingRafCount, 0, 'clear() must cancel pending rAF');
  assert.equal(clock.pendingTimerCount, 0, 'clear() must cancel pending inactivity timer');
  assert.equal(store.getSnapshot(), null);

  store.dispose();
});

test('HostBrowserPointerOverlayHost and StagePointerOverlayHost are memoized and perform zero render-time DOM reads', async () => {
  const { HostBrowserPointerOverlayHost, StagePointerOverlayHost } = await import(
    '../src/components/AgentPointerOverlayHost'
  );

  assert.equal(
    (HostBrowserPointerOverlayHost as unknown as { $$typeof?: symbol }).$$typeof,
    REACT_MEMO_TYPE,
    'HostBrowserPointerOverlayHost must be wrapped in React.memo',
  );
  assert.equal(
    (StagePointerOverlayHost as unknown as { $$typeof?: symbol }).$$typeof,
    REACT_MEMO_TYPE,
    'StagePointerOverlayHost must be wrapped in React.memo',
  );

  // Proxy DOM refs that throw if ANY synchronous layout property or query is read during render
  const forbiddenDomRead = (prop: string | symbol) => {
    throw new Error(`Forbidden synchronous DOM read during render: ${String(prop)}`);
  };
  const trapElement = new Proxy({} as HTMLDivElement, {
    get(_target, prop) {
      forbiddenDomRead(prop);
    },
  });

  const browserHtml = renderToStaticMarkup(
    React.createElement(HostBrowserPointerOverlayHost, {
      isHostBrowserMode: true,
      browserVisible: true,
      isAgentControl: true,
      actionHighlight: null,
      targetsNonBrowserWayland: false,
      viewportRef: { current: trapElement },
      remoteViewport: { width: 1280, height: 800, dpr: 2 },
      agentLabel: 'Agent',
    }),
  );
  assert.equal(browserHtml, '', 'renders null before effect populates cached bounds without reading DOM');

  const stageHtml = renderToStaticMarkup(
    React.createElement(StagePointerOverlayHost, {
      actionHighlight: {
        actionId: 'stage-act-1',
        x: 500,
        y: 300,
        width: 0,
        height: 0,
        space: 'viewport_logical',
        kind: 'move',
        windowKey: 'stage',
      },
      suppressedByBrowserOverlay: false,
      stageRef: { current: trapElement },
      stageViewport: { width: 1440, height: 900 },
      wlandRef: { current: null },
      agentWindowGeoms: {},
    }),
  );
  assert.match(stageHtml, /width:1440px/, 'stage highlight uses cached stageViewport without reading stageRef DOM');
  assert.match(stageHtml, /height:900px/);

  const waylandHtml = renderToStaticMarkup(
    React.createElement(StagePointerOverlayHost, {
      actionHighlight: {
        actionId: 'wl-act-1',
        x: 120,
        y: 80,
        width: 40,
        height: 24,
        space: 'viewport_logical',
        kind: 'click',
        windowKey: 'wayland-win-1',
      },
      suppressedByBrowserOverlay: false,
      stageRef: { current: trapElement },
      stageViewport: { width: 1440, height: 900 },
      wlandRef: {
        current: {
          view: {
            windows: () => [{ key: 'wayland-win-1', element: trapElement }],
          },
        },
      },
      agentWindowGeoms: {},
    }),
  );
  assert.equal(
    waylandHtml,
    '',
    'Wayland target highlight waits for effect-cached bounds instead of reading DOM during render',
  );
});

test('WlandStage, host-browser-helpers, and HostBrowserViewport isolate cursor state and remove render-time pointer DOM reads', () => {
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  const helpersSrc = readFileSync(
    resolve(consoleRoot, 'src/components/host-browser-helpers.ts'),
    'utf8',
  );
  const viewportSrc = readFileSync(
    resolve(consoleRoot, 'src/components/HostBrowserViewport.tsx'),
    'utf8',
  );

  assert.doesNotMatch(
    stageSrc,
    /\blivePointerPlacement\b/,
    'WlandStage.tsx must not compute synchronous render-time livePointerPlacement',
  );
  assert.doesNotMatch(
    stageSrc,
    /hostBrowser\.cursor/,
    'WlandStage.tsx must not subscribe to hostBrowser.cursor state',
  );
  assert.doesNotMatch(
    stageSrc,
    /onAgentCursor=/,
    'WlandStage.tsx must not wire cursor frames back into parent state via onAgentCursor',
  );
  assert.doesNotMatch(
    stageSrc,
    /querySelector<HTMLCanvasElement>\(\s*'\.hi0-host-browser-canvas'/,
    'WlandStage.tsx must not query .hi0-host-browser-canvas during render',
  );
  assert.match(
    stageSrc,
    /const browserViewportOverlay = useMemo\(\s*\(\) => \(\s*<HostBrowserPointerOverlayHost/,
    'WlandStage.tsx must pass a memoized HostBrowserPointerOverlayHost to Hi0BrowserWindow',
  );
  assert.match(
    stageSrc,
    /<StagePointerOverlayHost/,
    'WlandStage.tsx must delegate stage/Wayland pointer overlay placement to StagePointerOverlayHost',
  );

  assert.doesNotMatch(
    helpersSrc,
    /\bhandleAgentCursor\b/,
    'useHostBrowserController must not keep handleAgentCursor React state',
  );
  assert.doesNotMatch(
    helpersSrc,
    /const \[cursor,\s*setCursor\]/,
    'useHostBrowserController must not declare cursor React state',
  );

  assert.match(
    viewportSrc,
    /publishHostBrowserCursor\(/,
    'HostBrowserViewport.tsx must route incoming cursor frames directly into the external cursor store',
  );
  assert.doesNotMatch(
    viewportSrc,
    /\bonAgentCursor\b/,
    'HostBrowserViewport.tsx must not expose parent onAgentCursor callback prop',
  );
});

test('observeBrowserViewportBounds and observeWaylandTargetBounds update cached bounds via observers and bail out when unchanged', async () => {
  const {
    observeBrowserViewportBounds,
    observeWaylandTargetBounds,
  } = await import('../src/components/pointer-overlay-bounds');

  const clock = createDeterministicClock();

  // Fake ResizeObserver & MutationObserver harnesses
  const roInstances: Array<{
    cb: () => void;
    observed: Set<Element>;
    disconnected: boolean;
  }> = [];
  const moInstances: Array<{
    cb: () => void;
    observed: Set<Node>;
    disconnected: boolean;
  }> = [];

  const env = {
    rafScheduler: {
      requestAnimationFrame: clock.requestAnimationFrame,
      cancelAnimationFrame: clock.cancelAnimationFrame,
    },
    createResizeObserver: (cb: () => void) => {
      const inst = { cb, observed: new Set<Element>(), disconnected: false };
      roInstances.push(inst);
      return {
        observe: (el: Element) => inst.observed.add(el),
        unobserve: (el: Element) => inst.observed.delete(el),
        disconnect: () => {
          inst.disconnected = true;
          inst.observed.clear();
        },
      };
    },
    createMutationObserver: (cb: () => void) => {
      const inst = { cb, observed: new Set<Node>(), disconnected: false };
      moInstances.push(inst);
      return {
        observe: (el: Node) => inst.observed.add(el),
        disconnect: () => {
          inst.disconnected = true;
          inst.observed.clear();
        },
      };
    },
    addWindowResizeListener: () => () => {},
  };

  // 1. Browser viewport & canvas resize/mutation tracking
  const fakeCanvas = {
    offsetLeft: 20,
    offsetTop: 10,
    offsetWidth: 960,
    offsetHeight: 600,
  };
  let canvasMounted = false;
  const fakeViewport = {
    clientWidth: 1000,
    clientHeight: 620,
    querySelector: (selector: string) =>
      selector === '.hi0-host-browser-canvas' && canvasMounted
        ? (fakeCanvas as unknown as HTMLCanvasElement)
        : null,
  } as unknown as HTMLDivElement;

  const browserUpdates: Array<unknown> = [];
  const stopBrowser = observeBrowserViewportBounds({
    getViewportEl: () => fakeViewport,
    onChange: (next) => browserUpdates.push(next),
    env,
  });

  assert.equal(browserUpdates.length, 1);
  assert.deepEqual(browserUpdates[0], {
    viewportWidth: 1000,
    viewportHeight: 620,
    canvasBox: null,
  });

  // Canvas mounts asynchronously -> MutationObserver triggers coalesced update and starts observing canvas
  canvasMounted = true;
  moInstances[0].cb();
  moInstances[0].cb(); // coalesced to single rAF
  assert.equal(clock.pendingRafCount, 1);
  clock.stepFrame(16.67);

  assert.equal(browserUpdates.length, 2);
  assert.deepEqual(browserUpdates[1], {
    viewportWidth: 1000,
    viewportHeight: 620,
    canvasBox: { left: 20, top: 10, width: 960, height: 600 },
  });
  assert.equal(
    roInstances[0].observed.has(fakeCanvas as unknown as Element),
    true,
    'ResizeObserver must observe newly mounted canvas element',
  );

  // Unchanged resize notification bails out with zero extra updates
  roInstances[0].cb();
  clock.stepFrame(33.34);
  assert.equal(browserUpdates.length, 2);

  // Resizing browser viewport & canvas updates cached bounds
  (fakeViewport as unknown as { clientWidth: number; clientHeight: number }).clientWidth = 1280;
  (fakeViewport as unknown as { clientWidth: number; clientHeight: number }).clientHeight = 800;
  fakeCanvas.offsetLeft = 0;
  fakeCanvas.offsetTop = 0;
  fakeCanvas.offsetWidth = 1280;
  fakeCanvas.offsetHeight = 800;
  roInstances[0].cb();
  clock.stepFrame(50);

  assert.equal(browserUpdates.length, 3);
  assert.deepEqual(browserUpdates[2], {
    viewportWidth: 1280,
    viewportHeight: 800,
    canvasBox: { left: 0, top: 0, width: 1280, height: 800 },
  });

  stopBrowser();
  assert.equal(roInstances[0].disconnected, true);
  assert.equal(moInstances[0].disconnected, true);

  // 2. Wayland target window move/resize tracking
  const stageRect = { left: 10, top: 20, width: 1440, height: 900 };
  const winRect = { left: 110, top: 120, width: 640, height: 480 };
  const fakeStage = {
    clientWidth: 1440,
    clientHeight: 900,
    getBoundingClientRect: () => stageRect,
  } as unknown as HTMLDivElement;
  const fakeWaylandEl = {
    style: { display: 'block' },
    offsetLeft: 100,
    offsetTop: 100,
    offsetWidth: 640,
    offsetHeight: 480,
    getBoundingClientRect: () => winRect,
  } as unknown as HTMLElement;

  const waylandUpdates: Array<unknown> = [];
  const stopWayland = observeWaylandTargetBounds({
    getStageEl: () => fakeStage,
    getWland: () => ({
      view: {
        windows: () => [{ key: 'wayland-app-1', element: fakeWaylandEl }],
      },
    }),
    targetKey: 'wayland-app-1',
    stageViewport: { width: 1440, height: 900 },
    onChange: (next) => waylandUpdates.push(next),
    env,
  });

  assert.equal(waylandUpdates.length, 1);
  assert.deepEqual(waylandUpdates[0], {
    kind: 'window',
    windowKey: 'wayland-app-1',
    box: { left: 100, top: 100, width: 640, height: 480 },
    fallbackLogicalWin: { x: 100, y: 100, width: 640, height: 480 },
  });

  // Moving the Wayland window updates cached bounds via MutationObserver
  winRect.left = 260;
  winRect.top = 180;
  (fakeWaylandEl as unknown as { offsetLeft: number; offsetTop: number }).offsetLeft = 250;
  (fakeWaylandEl as unknown as { offsetLeft: number; offsetTop: number }).offsetTop = 160;
  moInstances[1].cb();
  clock.stepFrame(66.67);

  assert.equal(waylandUpdates.length, 2);
  assert.deepEqual(waylandUpdates[1], {
    kind: 'window',
    windowKey: 'wayland-app-1',
    box: { left: 250, top: 160, width: 640, height: 480 },
    fallbackLogicalWin: { x: 250, y: 160, width: 640, height: 480 },
  });

  stopWayland();
  assert.equal(roInstances[1].disconnected, true);
  assert.equal(moInstances[1].disconnected, true);
});
