import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  getClockSnapshot,
  resetClockStore,
  subscribeClock,
  type ClockIntervalMs,
} from '../src/stores/clock-store';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const consoleRoot = resolve(__dirname, '..');

interface FakeTimerEntry {
  id: number;
  intervalMs: number;
  callback: () => void;
}

function installFakeBrowserClockEnv(initialNow = 1_700_000_000_000) {
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const origDateNow = Date.now;

  let currentNow = initialNow;
  let nextTimerId = 1;
  const activeTimers = new Map<number, FakeTimerEntry>();
  const createdTimers: Array<{ id: number; intervalMs: number }> = [];
  const clearedTimerIds: number[] = [];
  let visibilityState: 'visible' | 'hidden' = 'visible';
  const visibilityListeners = new Set<() => void>();

  Date.now = () => currentNow;

  const fakeWindow = {
    setInterval(cb: () => void, ms: number): number {
      const id = nextTimerId++;
      activeTimers.set(id, { id, intervalMs: ms, callback: cb });
      createdTimers.push({ id, intervalMs: ms });
      return id;
    },
    clearInterval(id: number): void {
      activeTimers.delete(id);
      clearedTimerIds.push(id);
    },
  };

  const fakeDocument = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(event: string, listener: () => void) {
      if (event === 'visibilitychange') {
        visibilityListeners.add(listener);
      }
    },
    removeEventListener(event: string, listener: () => void) {
      if (event === 'visibilitychange') {
        visibilityListeners.delete(listener);
      }
    },
  };

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: fakeDocument,
  });

  return {
    get now() {
      return currentNow;
    },
    activeTimers,
    createdTimers,
    clearedTimerIds,
    visibilityListeners,
    advance(ms: number) {
      currentNow += ms;
    },
    fireInterval(intervalMs: ClockIntervalMs, advanceMs = intervalMs) {
      currentNow += advanceMs;
      const snapshot = Array.from(activeTimers.values()).filter(
        (entry) => entry.intervalMs === intervalMs,
      );
      for (const entry of snapshot) {
        if (activeTimers.has(entry.id)) {
          entry.callback();
        }
      }
    },
    setVisibility(next: 'visible' | 'hidden') {
      visibilityState = next;
      for (const listener of Array.from(visibilityListeners)) {
        listener();
      }
    },
    restore() {
      resetClockStore();
      Date.now = origDateNow;
      if (origWindow) {
        Object.defineProperty(globalThis, 'window', origWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      if (origDocument) {
        Object.defineProperty(globalThis, 'document', origDocument);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    },
  };
}

test('clock-store deduplicates subscribers per bucket and reference-counts 500ms, 1000ms, and 15000ms timers', () => {
  const env = installFakeBrowserClockEnv(1_700_000_000_000);
  try {
    resetClockStore();

    let count1000A = 0;
    let count1000B = 0;
    let count1000C = 0;
    let count500 = 0;
    let count15000 = 0;

    const unsub1000A = subscribeClock(1000, () => {
      count1000A += 1;
    });
    const unsub1000B = subscribeClock(1000, () => {
      count1000B += 1;
    });
    const unsub1000C = subscribeClock(1000, () => {
      count1000C += 1;
    });

    assert.equal(env.activeTimers.size, 1, 'three 1000ms subscribers must share one interval');
    assert.equal(
      env.visibilityListeners.size,
      1,
      'clock store must attach exactly one document.visibilitychange listener',
    );

    const unsub500 = subscribeClock(500, () => {
      count500 += 1;
    });
    const unsub15000 = subscribeClock(15000, () => {
      count15000 += 1;
    });

    assert.equal(env.activeTimers.size, 3, 'each active cadence bucket owns one interval');
    assert.equal(
      env.visibilityListeners.size,
      1,
      'adding buckets must still keep a single document.visibilitychange listener',
    );

    env.fireInterval(1000);
    assert.equal(count1000A, 1);
    assert.equal(count1000B, 1);
    assert.equal(count1000C, 1);
    assert.equal(count500, 0);
    assert.equal(count15000, 0);
    assert.equal(getClockSnapshot(1000), 1_700_000_001_000);

    unsub1000A();
    unsub1000B();
    assert.equal(env.activeTimers.size, 3, '1000ms timer must stay active while one subscriber remains');

    unsub1000C();
    assert.equal(env.activeTimers.size, 2, '1000ms timer must clear when last subscriber leaves');
    assert.equal(
      Array.from(env.activeTimers.values()).some((t) => t.intervalMs === 1000),
      false,
    );
    assert.equal(env.visibilityListeners.size, 1);

    unsub500();
    unsub15000();
    assert.equal(env.activeTimers.size, 0, 'all timers must clear when all subscribers unsubscribe');
    assert.equal(
      env.visibilityListeners.size,
      0,
      'visibilitychange listener must detach when subscriber count drops to zero',
    );
  } finally {
    env.restore();
  }
});

test('clock-store clears all intervals when document.visibilityState is hidden and snaps immediately on visible', () => {
  const env = installFakeBrowserClockEnv(1_700_000_000_000);
  try {
    resetClockStore();

    const seen500: number[] = [];
    const seen1000: number[] = [];
    const seen15000: number[] = [];

    const unsub500 = subscribeClock(500, () => seen500.push(getClockSnapshot(500)));
    const unsub1000 = subscribeClock(1000, () => seen1000.push(getClockSnapshot(1000)));
    const unsub15000 = subscribeClock(15000, () => seen15000.push(getClockSnapshot(15000)));

    assert.equal(env.activeTimers.size, 3);

    // Hide browser tab -> all active timers must be cleared immediately
    env.setVisibility('hidden');
    assert.equal(env.activeTimers.size, 0, 'hidden document must clear all active clock intervals');

    // Time passes while hidden, and a new subscriber joins while hidden -> still zero timers and zero ticks
    env.advance(30_000);
    const seenLate: number[] = [];
    const unsubLate = subscribeClock(1000, () => seenLate.push(getClockSnapshot(1000)));
    assert.equal(env.activeTimers.size, 0, 'subscribing while hidden must not start any timer');
    assert.equal(seen500.length, 0);
    assert.equal(seen1000.length, 0);
    assert.equal(seen15000.length, 0);
    assert.equal(seenLate.length, 0);

    // Return to visible -> immediate fresh snapshot emission + intervals restarted
    env.advance(5_000);
    env.setVisibility('visible');
    assert.equal(env.activeTimers.size, 3, 'visible document must restart active bucket intervals');
    assert.deepEqual(seen500, [1_700_000_035_000]);
    assert.deepEqual(seen1000, [1_700_000_035_000]);
    assert.deepEqual(seen15000, [1_700_000_035_000]);
    assert.deepEqual(seenLate, [1_700_000_035_000]);

    unsub500();
    unsub1000();
    unsub15000();
    unsubLate();
    assert.equal(env.activeTimers.size, 0);
    assert.equal(env.visibilityListeners.size, 0);
  } finally {
    env.restore();
  }
});

test('clock-store is safe in SSR and non-DOM environments without window or document', () => {
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

  try {
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;

    resetClockStore();
    assert.equal(Number.isFinite(getClockSnapshot(500)), true);
    assert.equal(Number.isFinite(getClockSnapshot(1000)), true);
    assert.equal(Number.isFinite(getClockSnapshot(15000)), true);

    const unsub = subscribeClock(1000, () => {});
    unsub();
    resetClockStore();
  } finally {
    if (origWindow) {
      Object.defineProperty(globalThis, 'window', origWindow);
    }
    if (origDocument) {
      Object.defineProperty(globalThis, 'document', origDocument);
    }
  }
});

test('all six parent views remove top-level clock state and raw window.setInterval clock effects', () => {
  const activityAppSrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.doesNotMatch(activityAppSrc, /useState\(\(\) => Date\.now\(\)\)/);
  assert.doesNotMatch(activityAppSrc, /setInterval\(\(\) => setNowTick/);
  assert.match(activityAppSrc, /useClockNow\(cadenceMs,\s*isRunning\)/);
  assert.match(activityAppSrc, /<\s*60_000\s*\?\s*500\s*:\s*1000/);

  const timelineSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/ActivityTimeline.tsx'),
    'utf8',
  );
  assert.doesNotMatch(timelineSrc, /setInterval\(\(\) => setNowTick/);
  assert.match(timelineSrc, /useClockNow\(1000,\s*isRunning\)/);

  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.doesNotMatch(orbSrc, /thinkingClockMs/);
  assert.doesNotMatch(orbSrc, /setInterval\(\(\) => setThinkingClockMs/);
  assert.match(orbSrc, /useClockNow\(1000,\s*Boolean\(startedAt\)\)/);

  const browserSrc = readFileSync(
    resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'),
    'utf8',
  );
  assert.doesNotMatch(browserSrc, /switcherClockMs/);
  assert.doesNotMatch(browserSrc, /setInterval\(\(\) => setSwitcherClockMs/);
  assert.match(browserSrc, /useClockNow\(1000,\s*true\)/);

  const widgetSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'),
    'utf8',
  );
  assert.doesNotMatch(widgetSrc, /const \[now, setNow\] = useState/);
  assert.doesNotMatch(widgetSrc, /setInterval\(\(\) => setNow\(new Date\(\)\)/);
  assert.match(widgetSrc, /useClockNow\(15000,\s*true\)/);

  const cardSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpatialDeliverableCard.tsx'),
    'utf8',
  );
  assert.doesNotMatch(cardSrc, /setSynthElapsedSec/);
  assert.doesNotMatch(cardSrc, /window\.setInterval\(updateElapsed,\s*1000\)/);
  assert.match(cardSrc, /useClockNow\(1000,\s*isSynthesizingUnfinished\)/);
});

function findChromeBinaryForTest(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function allocateFreePortForTest(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.unref();
    server.on('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close(() => rejectPort(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

async function waitForCondition<T>(
  fn: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastVal!: T;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (predicate(lastVal)) return lastVal;
    await new Promise((r) => setTimeout(r, 80));
  }
  return lastVal;
}

test('render-count benchmark: 10 simulated clock ticks trigger 0 parent re-renders across all six views while leaf clocks update and pause when hidden', async (t) => {
  const chromeBin = findChromeBinaryForTest();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available for browser render-count benchmark');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import { I18nProvider } from '/src/i18n/index.tsx';
import { Hi0ActivityApp } from '/src/native-apps/Hi0ActivityApp.tsx';
import { ActivityTimeline } from '/src/agent-island/ActivityTimeline.tsx';
import { SpiritOrbDock } from '/src/managed-agent/SpiritOrbDock.tsx';
import { Hi0BrowserWindow } from '/src/components/Hi0BrowserWindow.tsx';
import { DesktopWidgetLayer } from '/src/managed-agent/DesktopWidgetLayer.tsx';
import { SpatialDeliverableCard } from '/src/components/SpatialDeliverableCard.tsx';

// Controlled virtual clock & visibility harness installed before mounting views
const BASE_NOW = Date.UTC(2026, 5, 15, 10, 0, 0);
let virtualNow = BASE_NOW;
let virtualVisibility = 'visible';
const origSetInterval = window.setInterval.bind(window);
const origClearInterval = window.clearInterval.bind(window);
const managedClockTimers = new Map();
const CLOCK_INTERVAL_SET = new Set([500, 1000, 15000]);
let nextFakeTimerId = 900000;

Date.now = () => virtualNow;
Object.defineProperty(document, 'visibilityState', {
  configurable: true,
  get: () => virtualVisibility,
});

window.setInterval = (cb, ms, ...args) => {
  const stack = new Error().stack || '';
  if (CLOCK_INTERVAL_SET.has(ms) && stack.includes('clock-store')) {
    const id = nextFakeTimerId++;
    managedClockTimers.set(id, { id, ms, cb: () => cb(...args) });
    return id;
  }
  return origSetInterval(cb, ms, ...args);
};

window.clearInterval = (id) => {
  if (managedClockTimers.has(id)) {
    managedClockTimers.delete(id);
    return;
  }
  return origClearInterval(id);
};

const parentRenderCounts = {
  Hi0ActivityApp: 0,
  CompactActivityTimeline: 0,
  SpiritOrbDock: 0,
  Hi0BrowserWindow: 0,
  DesktopWidgetLayer: 0,
  SpatialDeliverableCard: 0,
};

function TrackedHi0ActivityApp(props) {
  parentRenderCounts.Hi0ActivityApp += 1;
  return Hi0ActivityApp(props);
}
function TrackedCompactActivityTimeline(props) {
  parentRenderCounts.CompactActivityTimeline += 1;
  return ActivityTimeline(props);
}
function TrackedSpiritOrbDock(props) {
  parentRenderCounts.SpiritOrbDock += 1;
  return SpiritOrbDock(props);
}
function TrackedHi0BrowserWindow(props) {
  parentRenderCounts.Hi0BrowserWindow += 1;
  return Hi0BrowserWindow(props);
}
function TrackedDesktopWidgetLayer(props) {
  parentRenderCounts.DesktopWidgetLayer += 1;
  return DesktopWidgetLayer(props);
}
function TrackedSpatialDeliverableCard(props) {
  parentRenderCounts.SpatialDeliverableCard += 1;
  return SpatialDeliverableCard(props);
}

const noop = () => undefined;
const asyncNoop = async () => undefined;

const runningEntry = {
  actionId: 'act-1',
  client: 'claude-code',
  userId: 'claude-code',
  userDisplayName: 'Claude Code',
  traceId: 'trace-1',
  turnId: 'turn-1',
  phaseId: 'phase-1',
  tier: 'T3',
  tool: 'shell_exec',
  summary: 'Build project',
  command: 'pnpm build',
  status: 'running',
  startedAt: BASE_NOW,
  outputTail: 'Compiling...',
};

const runningHierarchy = {
  client: 'claude-code',
  userId: 'claude-code',
  userDisplayName: 'Claude Code',
  traceId: 'trace-1',
  traceTitle: 'Build workspace',
  traceSource: 'explicit',
  turnId: 'turn-1',
  turnIndex: 1,
  turnTitle: 'Run build',
  turnStartedAt: BASE_NOW,
  turnElapsedMs: 0,
  turnStatus: 'running',
  activePhaseId: 'phase-1',
  stepCount: 1,
  phases: [
    {
      id: 'phase-1',
      index: 0,
      kind: 'run',
      title: 'Run build',
      groupKey: 'run',
      source: 'declared',
      status: 'running',
      startedAt: BASE_NOW,
      finishedAt: 0,
      elapsedMs: 0,
      stepCount: 1,
      stepSeqs: [1],
      targets: [],
      outputs: [],
    },
  ],
};

const buildingDeliverable = {
  outputId: 'deliv-1',
  kind: 'html',
  title: 'Interactive Report',
  prompt: 'Build interactive report',
  rawText: '',
  markdown: '',
  html: '',
  synthesizing: true,
  streaming: false,
  synthesisPhase: 'generating',
  synthesisMilestone: 'markup',
  synthesisChars: 420,
  startedAt: BASE_NOW,
  updatedAt: BASE_NOW,
  sources: [],
};

const clockWidgets = [
  {
    id: 'clk-1',
    kind: 'clock-card',
    slot: 'top-right',
    tone: 'dark',
    subtitle: 'Local Time',
    updatedAt: BASE_NOW,
  },
];

const orbSession = {
  id: 'sess-1',
  title: 'Test Session',
  status: 'running',
  createdAt: BASE_NOW,
  updatedAt: BASE_NOW,
  messages: [],
};

const orbStreaming = {
  turnId: 'turn-orb-1',
  startedAt: BASE_NOW - 2000,
  text: '',
  toolCalls: [],
};

const orbHeartbeat = {
  sessionId: 'sess-1',
  turnId: 'turn-orb-1',
  status: 'running',
  activeToolName: 'shell_exec',
  updatedAt: BASE_NOW,
};

const browserViewportRef = React.createRef();
const browserTabs = [
  { id: 'tab-1', title: 'Workspace', url: 'https://example.com', loading: false },
];

function BenchApp() {
  return (
    <I18nProvider initialLocale="en">
      <LazyMotion features={domAnimation}>
        <div id="bench-root" style={{ display: 'grid', gap: 16, padding: 16 }}>
          <section id="view-activity">
            <TrackedHi0ActivityApp
              entries={[runningEntry]}
              liveHierarchies={[runningHierarchy]}
              recentOutputs={[]}
              onOpenOutput={noop}
            />
          </section>
          <section id="view-timeline">
            <TrackedCompactActivityTimeline
              variant="compact"
              hierarchies={[runningHierarchy]}
              entries={[runningEntry]}
            />
          </section>
          <section id="view-orb">
            <TrackedSpiritOrbDock
              visible
              configured
              session={orbSession}
              streaming={orbStreaming}
              heartbeat={orbHeartbeat}
              lastError={null}
              initialStage="orb"
              onSendPrompt={asyncNoop}
              onCancel={asyncNoop}
              onAnswerQuestion={asyncNoop}
              onCreateNewSession={asyncNoop}
              onOpenFullActivitySession={noop}
              onOpenAgentSettings={noop}
            />
          </section>
          <section id="view-browser">
            <TrackedHi0BrowserWindow
              tabs={browserTabs}
              activeTabId="tab-1"
              rect={{ x: 0, y: 0, width: 960, height: 600 }}
              maximized={false}
              focused
              zIndex={1}
              viewportRef={browserViewportRef}
              spatialDeliverables={[buildingDeliverable]}
              onFocus={noop}
              onRectChange={noop}
              onToggleMaximize={noop}
              onMinimize={noop}
              onCloseAll={noop}
              onSelectTab={noop}
              onNewTab={noop}
              onCloseTab={noop}
              onNavigate={noop}
              onHistory={noop}
            />
          </section>
          <section id="view-widgets" style={{ position: 'relative', width: 640, height: 240 }}>
            <TrackedDesktopWidgetLayer
              widgets={clockWidgets}
              waylandReady
              openWindowCount={1}
              outputsCount={0}
              onRemoveWidget={noop}
              onClearWidgets={noop}
              onLaunchBrowser={noop}
              onLaunchTerminal={noop}
              onOpenOutputs={noop}
              onOpenWallpapers={noop}
              onOpenSettings={noop}
              onOpenAllApps={noop}
              onLaunchAppById={noop}
              onOpenUrl={noop}
            />
          </section>
          <section id="view-card">
            <TrackedSpatialDeliverableCard
              deliverable={buildingDeliverable}
              mode="focused"
              onToggleFocus={noop}
              onDismiss={noop}
            />
          </section>
        </div>
      </LazyMotion>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<BenchApp />);

function fireBucket(ms, stepMs = ms) {
  virtualNow += stepMs;
  for (const timer of Array.from(managedClockTimers.values())) {
    if (timer.ms === ms && managedClockTimers.has(timer.id)) {
      timer.cb();
    }
  }
}

window.__clockBench = {
  getCounts: () => ({ ...parentRenderCounts }),
  getActiveTimerIntervals: () => Array.from(managedClockTimers.values()).map((t) => t.ms).sort((a, b) => a - b),
  tickAllOnce: () => {
    fireBucket(500, 500);
    fireBucket(1000, 500);
    fireBucket(15000, 0);
  },
  advanceAndFire: (ms, stepMs) => fireBucket(ms, stepMs),
  setHidden: (hidden) => {
    virtualVisibility = hidden ? 'hidden' : 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  },
  advanceNowOnly: (ms) => {
    virtualNow += ms;
  },
  readDisplays: () => ({
    activityElapsed:
      document.querySelector('#view-activity .hi0-act-primary__elapsed .hi0-roll-num')?.getAttribute('aria-label') ||
      document.querySelector('#view-activity .hi0-act-primary__elapsed')?.textContent?.trim() ||
      '',
    timelineClock:
      document.querySelector('#view-timeline .hi0-hier__clock')?.getAttribute('aria-label') ||
      document.querySelector('#view-timeline .hi0-hier__clock')?.textContent?.trim() ||
      '',
    orbClock: document.querySelector('#view-orb .hi0-spirit-thinking-pill__clock')?.textContent?.trim() || '',
    widgetClock: document.querySelector('#view-widgets .hi0-dwidget__clock-time')?.textContent?.trim() || '',
    cardPill: document.querySelector('#view-card .hi0-spatial-deliverable__live-pill')?.textContent?.trim() || '',
    cardStatus: document.querySelector('#view-card .hi0-spatial-deliverable__building-status')?.textContent?.trim() || '',
  }),
};
window.__clockBenchReady = true;
`;

  const vitePort = await allocateFreePortForTest();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-clock-bench'),
    logLevel: 'silent',
    server: { port: vitePort, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'clock-bench-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__clock_bench__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0;background:#111318;color:#eef2f7"><script>window.__clockBenchErrors=[];window.addEventListener("error",e=>window.__clockBenchErrors.push(String((e.error&&e.error.stack)||e.error||e.message)));window.addEventListener("unhandledrejection",e=>window.__clockBenchErrors.push(String(e.reason)));</script><div id="root"></div><script type="module" src="/__clock_bench__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__clock_bench__.tsx') return '/__clock_bench__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__clock_bench__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-clock-bench-'));
  let chrome: ChildProcess | null = null;
  let ws: WebSocket | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = await allocateFreePortForTest();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__clock_bench__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitForCondition(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      15_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
    await new Promise<void>((res, rej) => {
      ws!.addEventListener('open', () => res(), { once: true });
      ws!.addEventListener('error', (err) => rej(err), { once: true });
    });

    const cdpEval = async <T,>(expression: string): Promise<T> => {
      const id = nextId++;
      const p = new Promise<unknown>((resolveCmd, rejectCmd) => {
        pending.set(id, { resolve: resolveCmd, reject: rejectCmd });
      });
      ws!.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true },
        }),
      );
      const res = (await p) as {
        result?: { value?: T };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      };
      if (res.exceptionDetails) {
        throw new Error(
          res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error',
        );
      }
      return res.result?.value as T;
    };

    const ready = await waitForCondition(
      () => cdpEval<boolean>('Boolean(window.__clockBenchReady && document.querySelector("#view-card .hi0-spatial-deliverable__building-status"))'),
      (v) => v === true,
      12_000,
    );
    if (!ready) {
      const diag = await cdpEval<unknown>(`({
        ready: Boolean(window.__clockBenchReady),
        errors: window.__clockBenchErrors || [],
        rootHtmlLen: (document.getElementById('root')?.innerHTML || '').length,
        hasCardStatus: Boolean(document.querySelector('#view-card .hi0-spatial-deliverable__building-status')),
      })`);
      assert.fail(`Clock benchmark harness failed to mount: ${JSON.stringify(diag)}`);
    }

    // Allow initial mount effects to settle
    await new Promise((r) => setTimeout(r, 300));

    const result = await cdpEval<{
      timersBeforeHide: number[];
      countsBeforeTicks: Record<string, number>;
      countsAfter10Ticks: Record<string, number>;
      displaysBefore: Record<string, string>;
      displaysAfter10Ticks: Record<string, string>;
      timersWhileHidden: number[];
      timersAfterVisible: number[];
      displaysAfterVisibleSnap: Record<string, string>;
      countsAfterVisibleSnap: Record<string, number>;
    }>(`(async () => {
      const b = window.__clockBench;
      const timersBeforeHide = b.getActiveTimerIntervals();
      const countsBeforeTicks = b.getCounts();
      const displaysBefore = b.readDisplays();

      for (let i = 0; i < 10; i++) {
        b.tickAllOnce();
        await new Promise((r) => setTimeout(r, 15));
      }

      const countsAfter10Ticks = b.getCounts();
      const displaysAfter10Ticks = b.readDisplays();

      // Hide tab -> zero timers
      b.setHidden(true);
      await new Promise((r) => setTimeout(r, 20));
      const timersWhileHidden = b.getActiveTimerIntervals();

      // Advance 65s while hidden, then return to visible -> immediate snap
      b.advanceNowOnly(65000);
      b.setHidden(false);
      await new Promise((r) => setTimeout(r, 30));
      const timersAfterVisible = b.getActiveTimerIntervals();
      const displaysAfterVisibleSnap = b.readDisplays();
      const countsAfterVisibleSnap = b.getCounts();

      return {
        timersBeforeHide,
        countsBeforeTicks,
        countsAfter10Ticks,
        displaysBefore,
        displaysAfter10Ticks,
        timersWhileHidden,
        timersAfterVisible,
        displaysAfterVisibleSnap,
        countsAfterVisibleSnap,
      };
    })()`);

    // 1) Deduplicated buckets: at most one 500ms, one 1000ms, and one 15000ms timer across all 6 views
    assert.deepEqual(
      result.timersBeforeHide,
      [500, 1000, 15000],
      'all six views must share at most one timer per cadence bucket (500, 1000, 15000)',
    );

    // 2) Zero parent re-renders across 10 simulated clock ticks in every affected view
    for (const viewName of Object.keys(result.countsBeforeTicks)) {
      const delta = result.countsAfter10Ticks[viewName] - result.countsBeforeTicks[viewName];
      assert.equal(
        delta,
        0,
        `${viewName} must trigger 0 parent re-renders across 10 clock ticks (baseline: 10, got: ${delta})`,
      );
    }

    // 3) Leaf displays actually updated across the 10 ticks
    assert.notEqual(
      result.displaysAfter10Ticks.activityElapsed,
      result.displaysBefore.activityElapsed,
      'Hi0ActivityApp leaf display must update across ticks',
    );
    assert.notEqual(
      result.displaysAfter10Ticks.timelineClock,
      result.displaysBefore.timelineClock,
      'CompactActivityTimeline leaf clock must update across ticks',
    );
    assert.notEqual(
      result.displaysAfter10Ticks.orbClock,
      result.displaysBefore.orbClock,
      'SpiritOrbDock leaf thinking clock must update across ticks',
    );
    assert.notEqual(
      result.displaysAfter10Ticks.cardStatus,
      result.displaysBefore.cardStatus,
      'SpatialDeliverableCard leaf status timer must update across ticks',
    );

    // 4) Hidden tab clears ALL clock intervals
    assert.deepEqual(
      result.timersWhileHidden,
      [],
      'hidden tab must have 0 active clock intervals',
    );

    // 5) Returning to visible snaps all leaf clocks immediately (>60s) with 0 parent re-renders
    assert.match(
      result.displaysAfterVisibleSnap.timelineClock,
      /^1:15$/,
      'CompactActivityTimeline leaf clock must snap immediately to 1:15 on visible',
    );
    assert.match(
      result.displaysAfterVisibleSnap.cardStatus,
      /1:15/,
      'SpatialDeliverableCard leaf status must snap immediately to 1:15 on visible',
    );
    // Views without their own non-clock visibilitychange listeners must also trigger 0 parent re-renders on snap
    for (const viewName of [
      'CompactActivityTimeline',
      'Hi0BrowserWindow',
      'DesktopWidgetLayer',
      'SpatialDeliverableCard',
    ]) {
      const delta = result.countsAfterVisibleSnap[viewName] - result.countsAfter10Ticks[viewName];
      assert.equal(
        delta,
        0,
        `${viewName} must trigger 0 parent re-renders on visibilitychange snap`,
      );
    }
    // After crossing 60s, Hi0ActivityApp leaf stepped down from 500ms to 1000ms bucket!
    assert.deepEqual(
      result.timersAfterVisible,
      [1000, 15000],
      'Hi0ActivityApp leaf must step down from 500ms to 1000ms once elapsed >= 60s',
    );
  } finally {
    ws?.close();
    if (chrome && chrome.exitCode === null) {
      const exitPromise = new Promise<void>((resolveExit) => {
        chrome!.once('exit', () => resolveExit());
        setTimeout(resolveExit, 2000);
      });
      chrome.kill('SIGKILL');
      await exitPromise;
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome profile flush races on temp dir cleanup
    }
  }
});
