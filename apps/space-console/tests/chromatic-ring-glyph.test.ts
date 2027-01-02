import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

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

function findChromeBinary(): string | null {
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

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP WebSocket error: ${String(err)}`));
      });
    });
    return new SimpleCdpClient(ws);
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error',
      );
    }
    return res.result?.value as T;
  }

  close() {
    this.ws.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastVal: T | undefined;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      lastVal = await fn();
      if (predicate(lastVal)) return lastVal;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `waitFor timed out after ${timeoutMs}ms (lastVal=${JSON.stringify(lastVal)}, lastErr=${String(lastErr)})`,
  );
}

test('shouldContinueGlyphAnimation stops only when settled in static states with zero spin', async () => {
  const { shouldContinueGlyphAnimation } = await import('../src/components/ChromaticRingGlyph');

  const staticStates = ['pointer', 'drag'] as const;
  const ambientStates = ['scroll', 'click', 'inspect', 'type', 'takeover'] as const;

  for (const state of staticStates) {
    assert.equal(
      shouldContinueGlyphAnimation({ morphSettled: true, spinSettled: true, spinSpeed: 0, state }),
      false,
      `expected settled static state "${state}" to stop`,
    );
    assert.equal(
      shouldContinueGlyphAnimation({ morphSettled: false, spinSettled: true, spinSpeed: 0, state }),
      true,
      `expected unsettled morph in "${state}" to continue`,
    );
    assert.equal(
      shouldContinueGlyphAnimation({ morphSettled: true, spinSettled: false, spinSpeed: 0, state }),
      true,
      `expected unsettled spin return in "${state}" to continue`,
    );
    assert.equal(
      shouldContinueGlyphAnimation({ morphSettled: true, spinSettled: true, spinSpeed: 310, state }),
      true,
      `expected active spinSpeed in "${state}" to continue`,
    );
  }

  assert.equal(
    shouldContinueGlyphAnimation({
      morphSettled: true,
      spinSettled: true,
      spinSpeed: 310,
      state: 'wait',
    }),
    true,
    'expected wait state with spinSpeed > 0.1 to continue',
  );

  for (const state of ambientStates) {
    assert.equal(
      shouldContinueGlyphAnimation({ morphSettled: true, spinSettled: true, spinSpeed: 0, state }),
      true,
      `expected ambient state "${state}" to continue`,
    );
  }
});

test('ChromaticRingGlyph demand-driven rAF, visibility pause/resume, and dirty-checked DOM writes in browser', async (t) => {
  const chromeBinary = findChromeBinary();
  if (!chromeBinary) {
    t.skip('Chrome binary not available in this environment');
    return;
  }

  const harnessHtml = `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body>
    <div id="root"></div>
    <script type="module" src="/__chromatic-ring-harness.tsx"></script>
  </body>
</html>`;

  const harnessEntry = `
import React, { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ChromaticRingGlyph,
  type ChromaticCursorVariant,
  type ChromaticRingState,
} from '/src/components/ChromaticRingGlyph.tsx';

declare global {
  interface Window {
    __rafQueue: Map<number, FrameRequestCallback>;
    __rafStats: { scheduled: number; canceled: number; framesRun: number };
    __now: number;
    __hidden: boolean;
    __reducedMotion: boolean;
    __domWrites: {
      geometry: number;
      burst: number;
      transform: number;
      byTag: Record<string, number>;
    };
    __resetDomWrites: () => void;
    __stepFrame: (dtMs?: number) => boolean;
    __stepUntilIdle: (maxFrames?: number, dtMs?: number) => number;
    __setHidden: (hidden: boolean) => void;
    __mountGlyph: (opts: {
      state: ChromaticRingState;
      variant?: ChromaticCursorVariant;
      burstSeq?: number;
      hidden?: boolean;
      reducedMotion?: boolean;
    }) => Promise<void>;
    __updateGlyph: (opts: {
      state?: ChromaticRingState;
      variant?: ChromaticCursorVariant;
      burstSeq?: number;
    }) => Promise<void>;
    __unmountGlyph: () => Promise<void>;
    __getSnapshot: () => {
      pendingRafs: number;
      rafStats: { scheduled: number; canceled: number; framesRun: number };
      domWrites: { geometry: number; burst: number; transform: number; byTag: Record<string, number> };
      transform: string | null;
      clickRingOpacity: string | null;
      ringDiscR: string | null;
      sharpHaloOpacity: string | null;
    };
  }
}

window.__rafQueue = new Map();
window.__rafStats = { scheduled: 0, canceled: 0, framesRun: 0 };
window.__now = 1000;
window.__hidden = false;
window.__reducedMotion = false;
window.__domWrites = { geometry: 0, burst: 0, transform: 0, byTag: {} };

let nextRafId = 1;
const origSetAttribute = SVGElement.prototype.setAttribute;
const origRemoveAttribute = SVGElement.prototype.removeAttribute;

Object.defineProperty(document, 'hidden', {
  configurable: true,
  get: () => window.__hidden,
});

Object.defineProperty(performance, 'now', {
  configurable: true,
  value: () => window.__now,
});

window.matchMedia = ((query: string) => ({
  matches: query.includes('prefers-reduced-motion') ? window.__reducedMotion : false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

window.requestAnimationFrame = (cb: FrameRequestCallback) => {
  const id = nextRafId++;
  window.__rafStats.scheduled += 1;
  window.__rafQueue.set(id, cb);
  return id;
};

window.cancelAnimationFrame = (id: number) => {
  if (window.__rafQueue.delete(id)) {
    window.__rafStats.canceled += 1;
  }
};

function classifySvgNode(el: Element): 'geometry' | 'burst' | 'transform' | null {
  const tag = el.tagName.toLowerCase();
  if (tag === 'g') return 'transform';
  if (tag === 'path') return 'geometry';
  if (tag === 'line') return 'burst';
  if (tag === 'circle') {
    return el.parentElement?.tagName.toLowerCase() === 'g' ? 'geometry' : 'burst';
  }
  return null;
}

SVGElement.prototype.setAttribute = function (name: string, value: string) {
  const bucket = classifySvgNode(this);
  if (bucket) {
    window.__domWrites[bucket] += 1;
    const key = this.tagName.toLowerCase() + ':' + name;
    window.__domWrites.byTag[key] = (window.__domWrites.byTag[key] || 0) + 1;
  }
  return origSetAttribute.call(this, name, value);
};

SVGElement.prototype.removeAttribute = function (name: string) {
  const bucket = classifySvgNode(this);
  if (bucket) {
    window.__domWrites[bucket] += 1;
    const key = this.tagName.toLowerCase() + ':remove:' + name;
    window.__domWrites.byTag[key] = (window.__domWrites.byTag[key] || 0) + 1;
  }
  return origRemoveAttribute.call(this, name);
};

window.__resetDomWrites = () => {
  window.__domWrites = { geometry: 0, burst: 0, transform: 0, byTag: {} };
};

window.__stepFrame = (dtMs = 16) => {
  if (window.__rafQueue.size === 0) return false;
  window.__now += dtMs;
  const entries = Array.from(window.__rafQueue.entries());
  window.__rafQueue.clear();
  for (const [, cb] of entries) {
    window.__rafStats.framesRun += 1;
    cb(window.__now);
  }
  return true;
};

window.__stepUntilIdle = (maxFrames = 240, dtMs = 16) => {
  let ran = 0;
  while (ran < maxFrames && window.__rafQueue.size > 0) {
    window.__stepFrame(dtMs);
    ran += 1;
  }
  return ran;
};

window.__setHidden = (hidden: boolean) => {
  window.__hidden = hidden;
  document.dispatchEvent(new Event('visibilitychange'));
};

let root: Root | null = null;
let setPropsExternal: React.Dispatch<
  React.SetStateAction<{
    state: ChromaticRingState;
    variant: ChromaticCursorVariant;
    burstSeq: number;
  }>
> | null = null;

function Harness({
  initialState,
  initialVariant,
  initialBurstSeq,
}: {
  initialState: ChromaticRingState;
  initialVariant: ChromaticCursorVariant;
  initialBurstSeq: number;
}) {
  const [props, setProps] = useState({
    state: initialState,
    variant: initialVariant,
    burstSeq: initialBurstSeq,
  });
  setPropsExternal = setProps;
  return (
    <ChromaticRingGlyph
      state={props.state}
      variant={props.variant}
      burstSeq={props.burstSeq}
    />
  );
}

const flush = () => new Promise<void>((r) => setTimeout(r, 20));

window.__mountGlyph = async ({
  state,
  variant = 'saltlake-teal',
  burstSeq = 0,
  hidden = false,
  reducedMotion = false,
}) => {
  if (root) {
    root.unmount();
    root = null;
    await flush();
  }
  window.__rafQueue.clear();
  window.__rafStats = { scheduled: 0, canceled: 0, framesRun: 0 };
  window.__hidden = hidden;
  window.__reducedMotion = reducedMotion;
  window.__resetDomWrites();
  const container = document.getElementById('root')!;
  root = createRoot(container);
  root.render(
    <Harness
      initialState={state}
      initialVariant={variant}
      initialBurstSeq={burstSeq}
    />,
  );
  await flush();
};

window.__updateGlyph = async (next) => {
  if (!setPropsExternal) throw new Error('Harness not mounted');
  setPropsExternal((prev) => ({
    state: next.state ?? prev.state,
    variant: next.variant ?? prev.variant,
    burstSeq: next.burstSeq ?? prev.burstSeq,
  }));
  await flush();
};

window.__unmountGlyph = async () => {
  if (root) {
    root.unmount();
    root = null;
    await flush();
  }
};

window.__getSnapshot = () => {
  const svg = document.querySelector('svg.hi0-cring__svg');
  const g = svg?.querySelector('g');
  const clickRing = svg?.querySelector(':scope > circle');
  const ringDisc = g?.querySelector('circle');
  const sharpHalo = g?.querySelector('path');
  return {
    pendingRafs: window.__rafQueue.size,
    rafStats: { ...window.__rafStats },
    domWrites: {
      geometry: window.__domWrites.geometry,
      burst: window.__domWrites.burst,
      transform: window.__domWrites.transform,
      byTag: { ...window.__domWrites.byTag },
    },
    transform: g?.getAttribute('transform') ?? null,
    clickRingOpacity: clickRing?.getAttribute('opacity') ?? null,
    ringDiscR: ringDisc?.getAttribute('r') ?? null,
    sharpHaloOpacity: sharpHalo?.getAttribute('opacity') ?? null,
  };
};
`;

  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-chromatic-ring'),
    logLevel: 'silent',
    server: { port: 0, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'chromatic-ring-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__chromatic-ring-harness.html')) {
              const html = await server.transformIndexHtml(req.url, harnessHtml);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__chromatic-ring-harness.tsx') return id;
          return null;
        },
        load(id) {
          if (id === '/__chromatic-ring-harness.tsx') return harnessEntry;
          return null;
        },
      },
    ],
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  assert.ok(address && typeof address === 'object', 'Vite server failed to bind');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-cring-test-'));
  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    chrome = spawn(
      chromeBinary,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let wsUrl = '';
    chrome.stderr?.on('data', (chunk: Buffer) => {
      const m = chunk.toString('utf8').match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) wsUrl = m[1];
    });

    await waitFor(async () => wsUrl, (v) => Boolean(v), 15_000, 30);

    const browserCdp = await SimpleCdpClient.connect(wsUrl);
    try {
      const targets = await browserCdp.send<{
        targetInfos: Array<{ targetId: string; type: string }>;
      }>('Target.getTargets');
      const pageTarget = targets.targetInfos.find((ti) => ti.type === 'page');
      assert.ok(pageTarget, 'Expected a Chrome page target');
      const pageWsUrl = wsUrl.replace(/\/devtools\/browser\/.*$/, `/devtools/page/${pageTarget.targetId}`);
      cdp = await SimpleCdpClient.connect(pageWsUrl);
    } finally {
      browserCdp.close();
    }

    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: `${baseUrl}/__chromatic-ring-harness.html` });
    await waitFor(
      () => cdp!.eval<boolean>(`typeof window.__mountGlyph === 'function'`),
      (v) => v === true,
    );

    // 1. Static states ('pointer', 'drag') do NOT start rAF on initial mount
    for (const staticState of ['pointer', 'drag'] as const) {
      await cdp.eval(`window.__mountGlyph({ state: '${staticState}' })`);
      const snap: { pendingRafs: number; rafStats: { scheduled: number } } = await cdp.eval(
        `window.__getSnapshot()`,
      );
      assert.equal(snap.pendingRafs, 0, `${staticState} mount must have 0 pending rAFs`);
      assert.equal(snap.rafStats.scheduled, 0, `${staticState} mount must schedule 0 rAFs`);
    }

    // 2. Wake-on-prop-change + settle detection: pointer -> drag wakes, morphs, then stops
    await cdp.eval(`window.__mountGlyph({ state: 'pointer' })`);
    await cdp.eval(`window.__updateGlyph({ state: 'drag' })`);
    const afterTransition = await cdp.eval<{ pendingRafs: number }>(`window.__getSnapshot()`);
    assert.equal(afterTransition.pendingRafs, 1, 'pointer -> drag must wake rAF');

    const framesToSettle = await cdp.eval<number>(`window.__stepUntilIdle(240, 16)`);
    assert.ok(framesToSettle > 1 && framesToSettle < 240, `expected morph to settle, ran ${framesToSettle} frames`);
    const afterSettle = await cdp.eval<{ pendingRafs: number; transform: string | null }>(
      `window.__getSnapshot()`,
    );
    assert.equal(afterSettle.pendingRafs, 0, 'settled drag state must stop rescheduling rAF');
    assert.equal(afterSettle.transform, null, 'settled drag state must have no transform');

    // 3. Settled ambient state ('wait') updates only spinGroupRef transform; 0 geometry & 0 burst writes
    await cdp.eval(`window.__mountGlyph({ state: 'wait' })`);
    const waitMount = await cdp.eval<{ pendingRafs: number }>(`window.__getSnapshot()`);
    assert.equal(waitMount.pendingRafs, 1, 'wait mount must schedule rAF');
    await cdp.eval(`window.__resetDomWrites()`);
    for (let i = 0; i < 5; i += 1) {
      await cdp.eval(`window.__stepFrame(16)`);
    }
    const waitSnap = await cdp.eval<{
      pendingRafs: number;
      domWrites: { geometry: number; burst: number; transform: number };
      transform: string | null;
    }>(`window.__getSnapshot()`);
    assert.equal(waitSnap.pendingRafs, 1, 'wait state must continue animating');
    assert.equal(waitSnap.domWrites.transform, 5, 'wait state must update spinGroupRef transform each frame');
    assert.equal(waitSnap.domWrites.geometry, 0, 'settled wait state must skip all SVG geometry writes');
    assert.equal(waitSnap.domWrites.burst, 0, 'settled wait state must skip all click-burst writes');
    assert.ok(waitSnap.transform?.includes('rotate('), 'wait state must apply rotation transform');

    // 4. Transitioning wait -> pointer springs spin back to 0 and stops rAF
    await cdp.eval(`window.__updateGlyph({ state: 'pointer' })`);
    const returnFrames = await cdp.eval<number>(`window.__stepUntilIdle(240, 16)`);
    assert.ok(returnFrames > 1 && returnFrames < 240, `expected wait -> pointer to settle, ran ${returnFrames}`);
    const returnedSnap = await cdp.eval<{ pendingRafs: number; transform: string | null }>(
      `window.__getSnapshot()`,
    );
    assert.equal(returnedSnap.pendingRafs, 0, 'wait -> pointer must stop rAF after spin + morph settle');
    assert.equal(returnedSnap.transform, null, 'wait -> pointer must clear transform once spin settles');

    // 5. Click-burst write skipping and burstSeq replay
    await cdp.eval(`window.__mountGlyph({ state: 'click', burstSeq: 1 })`);
    // Step into the active click burst window (u >= 0.08 => phase >= 0.096s => 7 frames * 16ms = 112ms)
    for (let i = 0; i < 8; i += 1) {
      await cdp.eval(`window.__stepFrame(16)`);
    }
    const clickActive = await cdp.eval<{ clickRingOpacity: string | null }>(`window.__getSnapshot()`);
    assert.notEqual(clickActive.clickRingOpacity, '0', 'click burst ring should be visible during active window');

    // Increment burstSeq while staying in click -> resets phaseRef to 0 so u drops below 0.08
    await cdp.eval(`window.__updateGlyph({ state: 'click', burstSeq: 2 })`);
    await cdp.eval(`window.__stepFrame(16)`);
    const clickReplayed = await cdp.eval<{ clickRingOpacity: string | null; pendingRafs: number }>(
      `window.__getSnapshot()`,
    );
    assert.equal(clickReplayed.pendingRafs, 1, 'click burstSeq increment must keep rAF running');
    assert.equal(clickReplayed.clickRingOpacity, '0', 'burstSeq increment must reset click phase to start of burst');

    // Leave click -> scroll: first frame hides burst (9 writes), subsequent frames do 0 burst writes & 0 geometry writes
    await cdp.eval(`window.__updateGlyph({ state: 'scroll' })`);
    await cdp.eval(`window.__resetDomWrites()`);
    await cdp.eval(`window.__stepFrame(16)`);
    const firstScrollFrame = await cdp.eval<{
      domWrites: { burst: number };
      clickRingOpacity: string | null;
    }>(`window.__getSnapshot()`);
    assert.equal(firstScrollFrame.domWrites.burst, 9, 'leaving click must hide all 9 burst SVG nodes once');
    assert.equal(firstScrollFrame.clickRingOpacity, '0');

    // Step enough frames for pointer -> scroll morph to settle
    await cdp.eval(`window.__stepUntilIdle(180, 16)`);
    await cdp.eval(`window.__resetDomWrites()`);
    for (let i = 0; i < 5; i += 1) {
      await cdp.eval(`window.__stepFrame(16)`);
    }
    const scrollSettled = await cdp.eval<{
      domWrites: { geometry: number; burst: number; transform: number };
    }>(`window.__getSnapshot()`);
    assert.equal(scrollSettled.domWrites.burst, 0, 'inactive click-burst must write 0 times once hidden');
    assert.equal(scrollSettled.domWrites.geometry, 0, 'settled scroll state must skip all geometry writes');
    assert.equal(scrollSettled.domWrites.transform, 5, 'settled scroll state must still update transform');

    // 6. document.hidden pause & resume
    // 6a. Mount while hidden in ambient state -> 0 rAFs until visible
    await cdp.eval(`window.__mountGlyph({ state: 'wait', hidden: true })`);
    const hiddenMount = await cdp.eval<{ pendingRafs: number; rafStats: { scheduled: number } }>(
      `window.__getSnapshot()`,
    );
    assert.equal(hiddenMount.pendingRafs, 0, 'mounting while document.hidden must not schedule rAF');
    assert.equal(hiddenMount.rafStats.scheduled, 0);

    // Unhide -> starts rAF
    await cdp.eval(`window.__setHidden(false)`);
    const afterUnhide = await cdp.eval<{ pendingRafs: number }>(`window.__getSnapshot()`);
    assert.equal(afterUnhide.pendingRafs, 1, 'becoming visible must start rAF for wait state');

    // Hide again -> cancels pending rAF
    await cdp.eval(`window.__setHidden(true)`);
    const afterHide = await cdp.eval<{ pendingRafs: number; rafStats: { canceled: number } }>(
      `window.__getSnapshot()`,
    );
    assert.equal(afterHide.pendingRafs, 0, 'becoming hidden must cancel pending rAF');
    assert.equal(afterHide.rafStats.canceled, 1);

    // Advance clock significantly while hidden, then unhide -> resumes cleanly
    await cdp.eval(`window.__now += 60000; window.__setHidden(false)`);
    const afterResume = await cdp.eval<{ pendingRafs: number }>(`window.__getSnapshot()`);
    assert.equal(afterResume.pendingRafs, 1, 'becoming visible again must resume rAF');

    // 6b. Settled static state does NOT start rAF when tab becomes visible
    await cdp.eval(`window.__mountGlyph({ state: 'pointer', hidden: true })`);
    await cdp.eval(`window.__setHidden(false)`);
    const staticUnhide = await cdp.eval<{ pendingRafs: number; rafStats: { scheduled: number } }>(
      `window.__getSnapshot()`,
    );
    assert.equal(staticUnhide.pendingRafs, 0, 'unhiding a settled pointer glyph must not start rAF');
    assert.equal(staticUnhide.rafStats.scheduled, 0);

    // 7. prefers-reduced-motion: reduce applies prop updates immediately with 0 rAF calls
    await cdp.eval(`window.__mountGlyph({ state: 'pointer', reducedMotion: true })`);
    await cdp.eval(`window.__updateGlyph({ state: 'wait' })`);
    const reducedWait = await cdp.eval<{
      pendingRafs: number;
      rafStats: { scheduled: number };
      ringDiscR: string | null;
    }>(`window.__getSnapshot()`);
    assert.equal(reducedWait.pendingRafs, 0);
    assert.equal(reducedWait.rafStats.scheduled, 0, 'reduced-motion must never schedule rAF');
    assert.equal(reducedWait.ringDiscR, '43.75', 'reduced-motion must apply wait target pose immediately');

    await cdp.eval(`window.__updateGlyph({ state: 'click', variant: 'minimal-dot' })`);
    const reducedClick = await cdp.eval<{
      rafStats: { scheduled: number };
      clickRingOpacity: string | null;
      ringDiscR: string | null;
    }>(`window.__getSnapshot()`);
    assert.equal(reducedClick.rafStats.scheduled, 0, 'reduced-motion prop changes must not schedule rAF');
    assert.equal(reducedClick.ringDiscR, '25.70', 'reduced-motion must apply minimal-dot pose immediately');
    assert.equal(reducedClick.clickRingOpacity, '0.94', 'reduced-motion must apply click burst immediately');

    await cdp.eval(`window.__unmountGlyph()`);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
      });
      chrome.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((res) => setTimeout(res, 2000))]);
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
        await Promise.race([exited, new Promise<void>((res) => setTimeout(res, 1000))]);
      }
    }
    await vite.close();
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
