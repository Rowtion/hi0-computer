import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  createPointerDragSessionController,
  type PointerDragCaptureTarget,
  type PointerDragEndInfo,
  type PointerDragMoveInfo,
} from '../src/lib/use-pointer-drag-session';

const here = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(here, '..');

class MockEventHub {
  private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const snapshot = [...(this.listeners.get(type) ?? [])];
    for (const listener of snapshot) {
      if (typeof listener === 'function') {
        listener(event as unknown as Event);
      } else {
        listener.handleEvent(event as unknown as Event);
      }
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  totalListenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) {
      count += set.size;
    }
    return count;
  }
}

class MockCaptureElement extends MockEventHub implements PointerDragCaptureTarget {
  capturedPointers = new Set<number>();
  setCalls: number[] = [];
  releaseCalls: number[] = [];
  throwOnCapture = false;
  throwOnRelease = false;

  setPointerCapture(pointerId: number): void {
    this.setCalls.push(pointerId);
    if (this.throwOnCapture) {
      throw new DOMException('No active pointer', 'NotFoundError');
    }
    this.capturedPointers.add(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointers.has(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.releaseCalls.push(pointerId);
    if (this.throwOnRelease) {
      throw new DOMException('Not captured', 'NotFoundError');
    }
    this.capturedPointers.delete(pointerId);
  }
}

test('createPointerDragSessionController captures pointer, enforces threshold, filters pointerId, and commits on pointerup', () => {
  const win = new MockEventHub();
  const target = new MockCaptureElement();
  const controller = createPointerDragSessionController({ getWindow: () => win });

  const starts: PointerDragMoveInfo[] = [];
  const moves: PointerDragMoveInfo[] = [];
  const commits: PointerDragEndInfo[] = [];
  const cancels: PointerDragEndInfo[] = [];

  const started = controller.start(
    {
      pointerId: 7,
      button: 0,
      buttons: 1,
      clientX: 100,
      clientY: 200,
      currentTarget: target as unknown as EventTarget,
    },
    {
      thresholdPx: 6,
      onDragStart: (info) => starts.push(info),
      onMove: (info) => moves.push(info),
      onCommit: (info) => commits.push(info),
      onCancel: (info) => cancels.push(info),
    },
  );

  assert.equal(started, true);
  assert.equal(controller.isActive(), true);
  assert.equal(controller.hasMoved(), false);
  assert.deepEqual(target.setCalls, [7]);
  assert.equal(target.hasPointerCapture(7), true);

  // Below threshold: does not fire onDragStart or onMove
  win.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 103, clientY: 202 });
  assert.equal(starts.length, 0);
  assert.equal(moves.length, 0);
  assert.equal(controller.hasMoved(), false);

  // Unrelated secondary pointerId is completely ignored
  win.dispatch('pointermove', { pointerId: 99, buttons: 1, clientX: 500, clientY: 500 });
  win.dispatch('pointerup', { pointerId: 99, clientX: 500, clientY: 500 });
  win.dispatch('pointercancel', { pointerId: 99 });
  target.dispatch('lostpointercapture', { pointerId: 99 });
  assert.equal(controller.isActive(), true);
  assert.equal(starts.length, 0);
  assert.equal(commits.length, 0);
  assert.equal(cancels.length, 0);

  // Crossing threshold fires onDragStart once and onMove
  win.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 110, clientY: 200 });
  assert.equal(starts.length, 1);
  assert.equal(moves.length, 1);
  assert.equal(controller.hasMoved(), true);
  assert.equal(moves[0].dx, 10);
  assert.equal(moves[0].dy, 0);

  // Subsequent move fires onMove only
  win.dispatch('pointermove', { pointerId: 7, buttons: 1, clientX: 130, clientY: 215 });
  assert.equal(starts.length, 1);
  assert.equal(moves.length, 2);
  assert.equal(moves[1].dx, 30);
  assert.equal(moves[1].dy, 15);

  // Commit on matching pointerup releases capture and removes all listeners
  win.dispatch('pointerup', { pointerId: 7, clientX: 135, clientY: 220 });
  assert.equal(controller.isActive(), false);
  assert.equal(controller.hasMoved(), false);
  assert.equal(commits.length, 1);
  assert.equal(cancels.length, 0);
  assert.equal(commits[0].reason, 'pointerup');
  assert.equal(commits[0].moved, true);
  assert.equal(commits[0].dx, 35);
  assert.equal(commits[0].dy, 20);
  assert.deepEqual(target.releaseCalls, [7]);
  assert.equal(target.hasPointerCapture(7), false);
  assert.equal(win.totalListenerCount(), 0);
  assert.equal(target.totalListenerCount(), 0);
});

test('createPointerDragSessionController terminates cleanly on ev.buttons === 0, window.blur, lostpointercapture, pointercancel, and reactive disabled', () => {
  const scenarios: Array<{
    name: string;
    trigger: (win: MockEventHub, target: MockCaptureElement, cancel: () => void) => void;
    expectedReason: PointerDragEndInfo['reason'];
  }> = [
    {
      name: 'pointermove with ev.buttons === 0 (outside release)',
      trigger: (win) => {
        win.dispatch('pointermove', { pointerId: 3, buttons: 0, clientX: 150, clientY: 160 });
      },
      expectedReason: 'buttons-released',
    },
    {
      name: 'window.blur (focus loss)',
      trigger: (win) => {
        win.dispatch('blur', {});
      },
      expectedReason: 'blur',
    },
    {
      name: 'lostpointercapture on capture target',
      trigger: (_win, target) => {
        target.dispatch('lostpointercapture', { pointerId: 3 });
      },
      expectedReason: 'lostpointercapture',
    },
    {
      name: 'pointercancel',
      trigger: (win) => {
        win.dispatch('pointercancel', { pointerId: 3 });
      },
      expectedReason: 'pointercancel',
    },
    {
      name: 'reactive disabled cancellation',
      trigger: (_win, _target, cancel) => {
        cancel();
      },
      expectedReason: 'disabled',
    },
  ];

  for (const scenario of scenarios) {
    const win = new MockEventHub();
    const target = new MockCaptureElement();
    let disabled = false;
    const controller = createPointerDragSessionController({
      getWindow: () => win,
      isDisabled: () => disabled,
    });

    const commits: PointerDragEndInfo[] = [];
    const cancels: PointerDragEndInfo[] = [];
    let moveCount = 0;

    controller.start(
      {
        pointerId: 3,
        button: 0,
        buttons: 1,
        clientX: 50,
        clientY: 50,
        currentTarget: target as unknown as EventTarget,
      },
      {
        onMove: () => {
          moveCount += 1;
        },
        onCommit: (info) => commits.push(info),
        onCancel: (info) => cancels.push(info),
      },
    );

    win.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 80, clientY: 90 });
    assert.equal(moveCount, 1, `${scenario.name}: initial move should register`);

    scenario.trigger(win, target, () => {
      disabled = true;
      controller.cancel('disabled');
    });

    assert.equal(controller.isActive(), false, `${scenario.name}: session must terminate`);
    assert.equal(commits.length, 0, `${scenario.name}: must not commit`);
    assert.equal(cancels.length, 1, `${scenario.name}: must invoke onCancel once`);
    assert.equal(cancels[0].reason, scenario.expectedReason, `${scenario.name}: expected reason`);
    assert.deepEqual(target.releaseCalls, [3], `${scenario.name}: must release pointer capture`);
    assert.equal(win.totalListenerCount(), 0, `${scenario.name}: must detach window listeners`);
    assert.equal(target.totalListenerCount(), 0, `${scenario.name}: must detach target listeners`);

    // Subsequent pointermove/pointerup after termination are ignored
    win.dispatch('pointermove', { pointerId: 3, buttons: 1, clientX: 200, clientY: 200 });
    win.dispatch('pointerup', { pointerId: 3, clientX: 200, clientY: 200 });
    assert.equal(moveCount, 1, `${scenario.name}: moves after teardown must be ignored`);
    assert.equal(commits.length, 0, `${scenario.name}: pointerup after teardown must be ignored`);
  }
});

test('createPointerDragSessionController guards throwing capture APIs, supports middle-button drags, and cancels replaced sessions', () => {
  const win = new MockEventHub();
  const throwingTarget = new MockCaptureElement();
  throwingTarget.throwOnCapture = true;
  throwingTarget.throwOnRelease = true;

  const controller = createPointerDragSessionController({ getWindow: () => win });

  // Middle button rejected when allowedButtons defaults to [0]
  assert.equal(
    controller.start({ pointerId: 1, button: 1, buttons: 4, clientX: 0, clientY: 0 }),
    false,
  );

  // Middle button accepted when allowedButtons includes 1; throwing setPointerCapture does not throw
  const cancelledReasons: string[] = [];
  assert.equal(
    controller.start(
      {
        pointerId: 1,
        button: 1,
        buttons: 4,
        clientX: 10,
        clientY: 20,
        currentTarget: throwingTarget as unknown as EventTarget,
      },
      {
        allowedButtons: [0, 1],
        onCancel: ({ reason }) => cancelledReasons.push(reason),
      },
    ),
    true,
  );
  assert.deepEqual(throwingTarget.setCalls, [1]);

  // Starting a second session cancels the first with reason 'replaced'
  let secondCommitted = false;
  assert.equal(
    controller.start(
      {
        pointerId: 2,
        button: 0,
        buttons: 1,
        clientX: 30,
        clientY: 40,
        currentTarget: throwingTarget as unknown as EventTarget,
      },
      {
        onCommit: () => {
          secondCommitted = true;
        },
      },
    ),
    true,
  );
  assert.deepEqual(cancelledReasons, ['replaced']);

  win.dispatch('pointerup', { pointerId: 2, clientX: 30, clientY: 40 });
  assert.equal(secondCommitted, true);
  assert.equal(win.totalListenerCount(), 0);
});

test('DesktopEntryLayer and Hi0BrowserWindow adopt usePointerDragSession without bespoke window pointer listener setups', () => {
  const desktopSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopEntryLayer.tsx'),
    'utf8',
  );
  const browserSrc = readFileSync(
    resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'),
    'utf8',
  );

  // DesktopEntryLayer adopts usePointerDragSession({ disabled: receded }) and removes dragSessionRef + manual listeners
  assert.match(desktopSrc, /usePointerDragSession\(\{\s*disabled:\s*receded\s*\}\)/);
  assert.doesNotMatch(desktopSrc, /\bdragSessionRef\b/);
  assert.doesNotMatch(desktopSrc, /window\.addEventListener\(\s*['"]pointermove['"]/);
  assert.doesNotMatch(desktopSrc, /window\.addEventListener\(\s*['"]pointerup['"]/);

  // Hi0BrowserWindow adopts usePointerDragSession across all 4 interaction paths and removes activePointerCleanupRef
  assert.match(browserSrc, /const pointerDrag = usePointerDragSession\(\)/);
  const startCalls = browserSrc.match(/pointerDrag\.start\(/g) ?? [];
  assert.equal(
    startCalls.length,
    4,
    `Hi0BrowserWindow must use pointerDrag.start() in all 4 pointer paths, found ${startCalls.length}`,
  );
  assert.doesNotMatch(browserSrc, /\bactivePointerCleanupRef\b/);
  assert.doesNotMatch(browserSrc, /window\.addEventListener\(\s*['"]pointermove['"]/);
  assert.doesNotMatch(browserSrc, /window\.addEventListener\(\s*['"]pointerup['"]/);
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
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

  static connect(wsUrl: string): Promise<SimpleCdpClient> {
    return new Promise((resolveClient, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('CDP WebSocket connect timeout'));
      }, 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolveClient(new SimpleCdpClient(ws));
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolveReq, reject) => {
      this.pending.set(id, { resolve: resolveReq, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

test('DesktopEntryLayer and Hi0BrowserWindow pointer drag sessions cancel cleanly on receded, window.blur, lostpointercapture, and ev.buttons === 0 in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n';
import { DesktopEntryLayer } from '/src/managed-agent/DesktopEntryLayer';
import { Hi0BrowserWindow } from '/src/components/Hi0BrowserWindow';

function PointerSessionHarness() {
  const [receded, setReceded] = useState(false);
  const [rect, setRect] = useState({ x: 420, y: 120, width: 640, height: 420 });
  const viewportRef = useRef(null);

  window.__setReceded = setReceded;
  window.__getBrowserRect = () => rect;

  return (
    <I18nProvider>
      <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#0f172a' }}>
        <DesktopEntryLayer
          visible={true}
          receded={receded}
          wallpaperTone="dark"
          sessions={[]}
          outputs={[]}
          unseenOutputsCount={0}
          apps={[]}
          onOpenTaskHistory={() => undefined}
          onOpenLaunchpad={() => undefined}
        />
        <Hi0BrowserWindow
          tabs={[
            {
              id: 'tab-1',
              appId: 'chromium',
              title: 'Example',
              url: 'https://example.com',
              canGoBack: false,
              canGoForward: false,
            },
          ]}
          activeTabId="tab-1"
          rect={rect}
          maximized={false}
          focused={true}
          zIndex={40}
          viewportRef={viewportRef}
          viewportSlot={<div style={{ width: '100%', height: '100%' }} />}
          onFocus={() => undefined}
          onMinimize={() => undefined}
          onCloseAll={() => undefined}
          onToggleMaximize={() => undefined}
          onRectChange={setRect}
          onSelectTab={() => undefined}
          onNewTab={() => undefined}
          onCloseTab={() => undefined}
          onNavigate={() => undefined}
          onHistory={() => undefined}
        />
      </div>
    </I18nProvider>
  );
}

localStorage.removeItem('hi0.desktopCards.layout.v1');
createRoot(document.getElementById('root')).render(<PointerSessionHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-pointer-drag-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-pointer-drag'),
    logLevel: 'silent',
    server: {
      port: 43000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'pointer-drag-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__pointer_drag_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__pointer_drag_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__pointer_drag_test__.tsx') return '/__pointer_drag_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__pointer_drag_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 41200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1440,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__pointer_drag_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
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

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('[data-card-id="tasks"]') && document.querySelector('.hi0-browser-navbar') && document.querySelector('.hi0-browser-resize--e'))`,
        ),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'DesktopEntryLayer and Hi0BrowserWindow should mount');

    const result = await cdp.eval<{
      cardCaptureSet: number[];
      cardCaptureRelease: number[];
      cardTransformBeforeRecede: string;
      cardDraggingBeforeRecede: string | null;
      cardTransformAfterRecede: string;
      cardDraggingAfterRecede: string | null;
      cardTransformAfterBlur: string;
      cardDraggingAfterBlur: string | null;
      cardTransformAfterZeroButtons: string;
      cardDraggingAfterZeroButtons: string | null;
      cardTransformAfterLostCapture: string;
      cardDraggingAfterLostCapture: string | null;
      browserDragCaptureSet: number[];
      browserDragCaptureRelease: number[];
      browserRectAfterDragMove: { x: number; y: number; width: number; height: number };
      browserRectAfterBlurMove: { x: number; y: number; width: number; height: number };
      browserResizeCaptureSet: number[];
      browserResizeCaptureRelease: number[];
      browserWidthAfterResizeMove: number;
      browserWidthAfterLostCaptureMove: number;
    }>(`(async () => {
      const waitFrames = (n = 2) => new Promise((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      const instrumentCapture = (el) => {
        const set = [];
        const release = [];
        const captured = new Set();
        el.setPointerCapture = (id) => { set.push(id); captured.add(id); };
        el.hasPointerCapture = (id) => captured.has(id);
        el.releasePointerCapture = (id) => { release.push(id); captured.delete(id); };
        return { set, release };
      };

      const tasksEl = document.querySelector('[data-card-id="tasks"]');
      const cardCap = instrumentCapture(tasksEl);

      // 1. DesktopEntryLayer: receded=true mid-drag clears transform & draggingId and releases capture
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 10, clientX: 100, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 10, buttons: 1, clientX: 180, clientY: 160 }));
      await waitFrames(2);
      const cardTransformBeforeRecede = tasksEl.style.transform;
      const cardDraggingBeforeRecede = tasksEl.getAttribute('data-dragging');

      window.__setReceded(true);
      await waitFrames(2);
      const cardTransformAfterRecede = tasksEl.style.transform;
      const cardDraggingAfterRecede = tasksEl.getAttribute('data-dragging');

      window.__setReceded(false);
      await waitFrames(2);

      // 2. DesktopEntryLayer: window.blur cancels active drag
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 11, clientX: 100, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 11, buttons: 1, clientX: 190, clientY: 150 }));
      await waitFrames(2);
      window.dispatchEvent(new Event('blur'));
      await waitFrames(2);
      const cardTransformAfterBlur = tasksEl.style.transform;
      const cardDraggingAfterBlur = tasksEl.getAttribute('data-dragging');

      // 3. DesktopEntryLayer: pointermove with ev.buttons === 0 terminates active drag
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 12, clientX: 100, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, buttons: 1, clientX: 190, clientY: 150 }));
      await waitFrames(2);
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, buttons: 0, clientX: 210, clientY: 170 }));
      await waitFrames(2);
      const cardTransformAfterZeroButtons = tasksEl.style.transform;
      const cardDraggingAfterZeroButtons = tasksEl.getAttribute('data-dragging');

      // 4. DesktopEntryLayer: lostpointercapture cancels active drag
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 13, clientX: 100, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13, buttons: 1, clientX: 190, clientY: 150 }));
      await waitFrames(2);
      tasksEl.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 13 }));
      await waitFrames(2);
      const cardTransformAfterLostCapture = tasksEl.style.transform;
      const cardDraggingAfterLostCapture = tasksEl.getAttribute('data-dragging');

      // 5. Hi0BrowserWindow: startDrag captures pointer and terminates on window.blur
      const chromeBar = document.querySelector('.hi0-browser-navbar');
      const dragCap = instrumentCapture(chromeBar);
      chromeBar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 20, clientX: 500, clientY: 140 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 20, buttons: 1, clientX: 560, clientY: 180 }));
      await waitFrames(2);
      const browserRectAfterDragMove = window.__getBrowserRect();

      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 20, buttons: 1, clientX: 700, clientY: 300 }));
      await waitFrames(2);
      const browserRectAfterBlurMove = window.__getBrowserRect();

      // 6. Hi0BrowserWindow: startResize captures pointer and terminates on lostpointercapture
      const resizeEast = document.querySelector('.hi0-browser-resize--e');
      const resizeCap = instrumentCapture(resizeEast);
      resizeEast.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, buttons: 1, pointerId: 21, clientX: 1120, clientY: 250 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, buttons: 1, clientX: 1180, clientY: 250 }));
      await waitFrames(2);
      const browserWidthAfterResizeMove = window.__getBrowserRect().width;

      resizeEast.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 21 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, buttons: 1, clientX: 1300, clientY: 250 }));
      await waitFrames(2);
      const browserWidthAfterLostCaptureMove = window.__getBrowserRect().width;

      return {
        cardCaptureSet: cardCap.set,
        cardCaptureRelease: cardCap.release,
        cardTransformBeforeRecede,
        cardDraggingBeforeRecede,
        cardTransformAfterRecede,
        cardDraggingAfterRecede,
        cardTransformAfterBlur,
        cardDraggingAfterBlur,
        cardTransformAfterZeroButtons,
        cardDraggingAfterZeroButtons,
        cardTransformAfterLostCapture,
        cardDraggingAfterLostCapture,
        browserDragCaptureSet: dragCap.set,
        browserDragCaptureRelease: dragCap.release,
        browserRectAfterDragMove,
        browserRectAfterBlurMove,
        browserResizeCaptureSet: resizeCap.set,
        browserResizeCaptureRelease: resizeCap.release,
        browserWidthAfterResizeMove,
        browserWidthAfterLostCaptureMove,
      };
    })()`);

    // DesktopEntryLayer assertions
    assert.deepEqual(result.cardCaptureSet, [10, 11, 12, 13]);
    assert.deepEqual(result.cardCaptureRelease, [10, 11, 12, 13]);
    assert.match(result.cardTransformBeforeRecede, /^translate3d\(/);
    assert.equal(result.cardDraggingBeforeRecede, 'true');
    assert.equal(result.cardTransformAfterRecede, '', 'receded=true must clear inline transform immediately');
    assert.equal(result.cardDraggingAfterRecede, null, 'receded=true must reset draggingId immediately');
    assert.equal(result.cardTransformAfterBlur, '', 'window.blur must clear inline transform');
    assert.equal(result.cardDraggingAfterBlur, null, 'window.blur must reset draggingId');
    assert.equal(result.cardTransformAfterZeroButtons, '', 'ev.buttons === 0 must clear inline transform');
    assert.equal(result.cardDraggingAfterZeroButtons, null, 'ev.buttons === 0 must reset draggingId');
    assert.equal(result.cardTransformAfterLostCapture, '', 'lostpointercapture must clear inline transform');
    assert.equal(result.cardDraggingAfterLostCapture, null, 'lostpointercapture must reset draggingId');

    // Hi0BrowserWindow assertions
    assert.deepEqual(result.browserDragCaptureSet, [20]);
    assert.deepEqual(result.browserDragCaptureRelease, [20]);
    assert.equal(result.browserRectAfterDragMove.x, 480);
    assert.equal(result.browserRectAfterDragMove.y, 160);
    assert.deepEqual(
      result.browserRectAfterBlurMove,
      result.browserRectAfterDragMove,
      'moves after window.blur must not move browser window',
    );

    assert.deepEqual(result.browserResizeCaptureSet, [21]);
    assert.deepEqual(result.browserResizeCaptureRelease, [21]);
    assert.equal(result.browserWidthAfterResizeMove, 700);
    assert.equal(
      result.browserWidthAfterLostCaptureMove,
      700,
      'moves after lostpointercapture must not resize browser window',
    );
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        chrome!.once('exit', () => resolveExit());
        chrome!.kill('SIGTERM');
        setTimeout(() => {
          if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
          resolveExit();
        }, 3000);
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome helper cleanup race on temp profile dir
    }
  }
});
