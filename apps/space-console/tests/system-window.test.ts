import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('SystemWindow geometry clears Dynamic Island, Shell Rail, Spirit Orb, and Companion Drawer', async () => {
  const {
    computeSystemWindowWorkArea,
    computeInitialSystemWindowRect,
    clampSystemWindowRect,
  } = await import('../src/components/SystemWindow');

  // 1. Default 1440x900 desktop work area clears top Dynamic Island (>=68px), left rail (>=76px), bottom orb (>=92px)
  const work = computeSystemWindowWorkArea({ viewportWidth: 1440, viewportHeight: 900 });
  assert.equal(work.x, 76);
  assert.equal(work.y, 68);
  assert.equal(work.width, 1440 - 76 - 20);
  assert.equal(work.height, 900 - 68 - 92);

  // 1b. Windows desktop shell adds 36px native caption clearance above Dynamic Island
  const winWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    windowsShell: true,
  });
  assert.equal(winWork.y, 104);
  assert.equal(winWork.height, 900 - 104 - 92);

  // 2. Right Companion Drawer shrinks usable width on the right
  const rightCompanionWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    companionOpen: true,
    companionSide: 'right',
  });
  assert.equal(rightCompanionWork.x, 76);
  assert.equal(rightCompanionWork.width, 1440 - 76 - 432);

  // 3. Left Companion Drawer shifts work area start to the right of the drawer
  const leftCompanionWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    companionOpen: true,
    companionSide: 'left',
  });
  assert.equal(leftCompanionWork.x, 432);
  assert.equal(leftCompanionWork.width, 1440 - 432 - 20);

  // 4. Initial rect centers inside work area and staggers cleanly across cascadeIndex values
  const win0 = computeInitialSystemWindowRect({
    defaultWidth: 1080,
    defaultHeight: 690,
    minWidth: 680,
    minHeight: 460,
    cascadeIndex: 0,
    workArea: work,
  });
  const win1 = computeInitialSystemWindowRect({
    defaultWidth: 700,
    defaultHeight: 620,
    minWidth: 520,
    minHeight: 440,
    cascadeIndex: 1,
    workArea: work,
  });
  assert.ok(win0.y >= work.y, 'Window top must clear top Dynamic Island');
  assert.ok(win0.y + win0.height <= work.y + work.height, 'Window bottom must clear Spirit Orb');
  assert.ok(win1.x > win0.x || win1.y > win0.y, 'Cascaded windows stagger cleanly');

  // 4b. Cascaded tall windows on 1280x800 stay strictly above Spirit Orb (bottom <= work.y + work.height)
  const laptopWork = computeSystemWindowWorkArea({ viewportWidth: 1280, viewportHeight: 800 });
  const win2 = computeInitialSystemWindowRect({
    defaultWidth: 1020,
    defaultHeight: 660,
    minWidth: 620,
    minHeight: 420,
    cascadeIndex: 2,
    workArea: laptopWork,
  });
  assert.ok(
    win2.y + win2.height <= laptopWork.y + laptopWork.height,
    `Cascaded window bottom (${win2.y + win2.height}) must clear Spirit Orb (${laptopWork.y + laptopWork.height})`,
  );

  // 5. Clamping keeps dragged/resized windows clear of Left Shell Rail & Top Dynamic Island
  const clamped = clampSystemWindowRect(
    { x: -2000, y: -500, width: 120, height: 100 },
    work,
    520,
    380,
  );
  assert.equal(clamped.width, 520);
  assert.equal(clamped.height, 380);
  assert.equal(clamped.x, work.x, 'Dragging left must stop cleanly clear of Left Shell Rail');
  assert.equal(clamped.y, work.y, 'Dragging up must stop cleanly below Dynamic Island');
});

test('All five first-party system apps render as draggable, resizable desktop SystemWindows without fullscreen takeovers', () => {
  for (const rel of [
    'src/native-apps/NativeAppManager.tsx',
    'src/settings/SettingsModal.tsx',
    'src/artifacts/ArtifactsLibraryWindow.tsx',
    'src/artifacts/ArtifactWorkbenchOverlay.tsx',
    'src/components/SpaceQuickLookOverlay.tsx',
  ]) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /<SystemWindow\b/, `${rel} must render inside shared SystemWindow`);
  }

  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');
  assert.doesNotMatch(activityCss, /\.hi0-act-fullscreen\s*\{/, 'Activity must not render a fullscreen inset:0 takeover');

  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  assert.doesNotMatch(settingsCss, /\.hi0-macset-backdrop\s*\{/, 'Settings must not render a blocking fullscreen scrim backdrop');

  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  assert.doesNotMatch(artLibCss, /\.hi0-artlib-backdrop\s*\{/, 'Artifacts Library must not render a static fullscreen backdrop');

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /id:\s*'__hi0_activity__'/);
  assert.match(appSrc, /id:\s*'__hi0_artifacts__'/);
  assert.match(appSrc, /id:\s*'__hi0_settings__'/);
});

test('ESCAPE_PASS_THROUGH lets non-topmost SystemWindows yield Escape to the topmost open SystemWindow', async () => {
  const { createEscapeStack, ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH } = await import(
    '../src/lib/escape-stack'
  );
  const target = new EventTarget();
  const stack = createEscapeStack(target);
  const closed: string[] = [];
  let quickLookOpen = true;

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (quickLookOpen) return ESCAPE_PASS_THROUGH;
    closed.push('settings');
    unsubSettings();
    return true;
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    quickLookOpen = false;
    closed.push('quick-look');
    unsubQuickLook();
    return true;
  });

  const makeEsc = () => {
    const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
    Object.defineProperty(ev, 'key', { value: 'Escape' });
    return ev;
  };

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look']);

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look', 'settings']);
});

test('canSystemWindowHandleEscape respects activeElement owner and system-window.css defines :focus-visible outline', async () => {
  const { canSystemWindowHandleEscape } = await import('../src/components/SystemWindow');
  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    const body = { nodeName: 'BODY' };
    const docEl = { nodeName: 'HTML' };
    const makeNode = (ownerId: string | null) => ({
      closest(sel: string) {
        if (sel === '[data-system-window]' && ownerId) {
          return {
            getAttribute(attr: string) {
              return attr === 'data-system-window' ? ownerId : null;
            },
          };
        }
        return null;
      },
    });

    let activeElement: unknown = body;
    (globalThis as { document?: unknown }).document = {
      body,
      documentElement: docEl,
      get activeElement() {
        return activeElement;
      },
    };

    // Body focus falls back to topmost open window (vacuously true when <= 1 tracked)
    assert.equal(canSystemWindowHandleEscape('settings'), true);

    // Focus inside settings lets only settings handle Escape
    activeElement = makeNode('settings');
    assert.equal(canSystemWindowHandleEscape('settings'), true);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);

    // Focus inside guest surface or shell rail blocks all SystemWindows from consuming Escape
    activeElement = makeNode(null);
    assert.equal(canSystemWindowHandleEscape('settings'), false);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }

  const syswinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');
  assert.match(syswinCss, /\.hi0-syswin:focus-visible\s*\{[\s\S]*?outline:/);
  assert.match(syswinCss, /\.hi0-syswin:focus:not\(:focus-visible\)\s*\{[\s\S]*?outline:\s*none;/);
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
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value as T;
  }

  async pressKey(key: 'Tab' | 'Escape' | 'Enter' | ' ', shiftKey = false): Promise<void> {
    const keyMap: Record<'Tab' | 'Escape' | 'Enter' | ' ', { code: string; keyCode: number; text?: string }> = {
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 },
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      ' ': { code: 'Space', keyCode: 32, text: ' ' },
    };
    const info = keyMap[key];
    const modifiers = shiftKey ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: key === 'Enter' || key === ' ' ? 'keyDown' : 'rawKeyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers,
      text: info.text,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers,
    });
  }

  async clickCenter(selector: string): Promise<void> {
    const rect = await this.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(rect, `Expected visible element matching ${selector}`);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: rect.x,
      y: rect.y,
      button: 'none',
      buttons: 0,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('SystemWindow syncs z-order on focus capture, transfers focus on shell-rail reactivation, preserves pointer clicks, and routes Escape cleanly in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/tokens.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import { SystemWindow, canSystemWindowHandleEscape } from '/src/components/SystemWindow.tsx';
import { ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH, useEscapeLayer } from '/src/lib/escape-stack.ts';

function Harness() {
  const zCounter = useRef(104);
  const focusCounts = useRef({ settings: 0, artifacts: 0 });
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [artifactsOpen, setArtifactsOpen] = useState(true);
  const [focusedWindow, setFocusedWindow] = useState('artifacts-library');
  const [zMap, setZMap] = useState({ settings: 102, artifacts: 104 });

  const focusWindow = useCallback((id) => {
    zCounter.current += 2;
    const nextZ = zCounter.current;
    setFocusedWindow(id);
    if (id === 'settings') {
      focusCounts.current.settings += 1;
      setZMap((prev) => ({ ...prev, settings: nextZ }));
    } else {
      focusCounts.current.artifacts += 1;
      setZMap((prev) => ({ ...prev, artifacts: nextZ }));
    }
  }, []);

  useEscapeLayer(settingsOpen, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (!canSystemWindowHandleEscape('settings')) return ESCAPE_PASS_THROUGH;
    setSettingsOpen(false);
    return true;
  });

  useEscapeLayer(artifactsOpen, ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    if (!canSystemWindowHandleEscape('artifacts-library')) return ESCAPE_PASS_THROUGH;
    setArtifactsOpen(false);
    return true;
  });

  window.__syswinTest = {
    getState: () => ({
      settingsOpen,
      artifactsOpen,
      focusedWindow,
      zMap,
      focusCounts: { ...focusCounts.current },
      canHandleSettings: canSystemWindowHandleEscape('settings'),
      canHandleArtifacts: canSystemWindowHandleEscape('artifacts-library'),
    }),
    reopenSettings: () => {
      setSettingsOpen(true);
      focusWindow('settings');
    },
  };

  return (
    <div style={{ padding: 16 }}>
      <div id="shell-rail" style={{ position: 'fixed', left: 8, top: 80, zIndex: 4000, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button
          id="rail-settings"
          type="button"
          onClick={() => {
            if (settingsOpen && focusedWindow !== 'settings') {
              focusWindow('settings');
              return;
            }
            const next = !settingsOpen;
            setSettingsOpen(next);
            if (next) focusWindow('settings');
          }}
        >
          Rail Settings
        </button>
        <button
          id="rail-artifacts"
          type="button"
          onClick={() => {
            if (artifactsOpen && focusedWindow !== 'artifacts-library') {
              focusWindow('artifacts-library');
              return;
            }
            const next = !artifactsOpen;
            setArtifactsOpen(next);
            if (next) focusWindow('artifacts-library');
          }}
        >
          Rail Artifacts
        </button>
      </div>

      <div id="guest-surface" style={{ position: 'fixed', right: 24, bottom: 24, zIndex: 50 }}>
        <input id="guest-input" type="text" placeholder="Guest surface input" />
      </div>

      <SystemWindow
        windowId="settings"
        open={settingsOpen}
        title="Settings"
        defaultWidth={520}
        defaultHeight={380}
        minWidth={320}
        minHeight={240}
        cascadeIndex={0}
        zIndex={zMap.settings}
        focused={focusedWindow === 'settings'}
        onFocus={() => focusWindow('settings')}
        onClose={() => setSettingsOpen(false)}
      >
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input id="settings-input" type="text" placeholder="Settings field" />
          <button id="settings-btn" type="button">Settings Action</button>
        </div>
      </SystemWindow>

      <SystemWindow
        windowId="artifacts-library"
        open={artifactsOpen}
        title="Artifacts Library"
        defaultWidth={520}
        defaultHeight={380}
        minWidth={320}
        minHeight={240}
        cascadeIndex={1}
        zIndex={zMap.artifacts}
        focused={focusedWindow === 'artifacts-library'}
        onFocus={() => focusWindow('artifacts-library')}
        onClose={() => setArtifactsOpen(false)}
      >
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input id="artifacts-input" type="text" placeholder="Artifacts field" />
          <button id="artifacts-btn" type="button">Artifacts Action</button>
        </div>
      </SystemWindow>
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <I18nProvider>
    <Harness />
  </I18nProvider>,
);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-syswin-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-syswin'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/components/SystemWindow.tsx'],
    },
    server: {
      port: 42000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'syswin-focus-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__syswin_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__syswin_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__syswin_test__.tsx') return '/__syswin_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__syswin_test__.tsx') return harnessCode;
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

    const cdpPort = 40200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__syswin_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (!res.ok) return [];
          return (await res.json()) as Array<{ type: string; url: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((entry) => entry.type === 'page' && entry.url.includes('__syswin_test__')),
      10_000,
    );
    const pageTarget = targets.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected Chrome page target');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.getElementById("settings-input") && document.getElementById("artifacts-input"))'),
      (ready) => ready === true,
      10_000,
    );

    // 1. Tabbing into background Settings window raises it above Artifacts Library without stealing focus
    await cdp.eval('document.getElementById("guest-input").focus()');
    let enteredSettings = false;
    for (let i = 0; i < 12; i += 1) {
      await cdp.pressKey('Tab');
      const activeId = await cdp.eval<string>('document.activeElement?.id || ""');
      const activeOwner = await cdp.eval<string>('document.activeElement?.closest("[data-system-window]")?.getAttribute("data-system-window") || ""');
      if (activeOwner === 'settings') {
        enteredSettings = true;
        // Must stay on the tabbed descendant control, not get forced back to <section>
        assert.notEqual(
          await cdp.eval<string>('document.activeElement?.tagName'),
          'SECTION',
          `Tabbing into background window must keep focus on descendant (got id=${activeId})`,
        );
        break;
      }
    }
    assert.equal(enteredSettings, true, 'Tab navigation must reach background Settings window');

    const afterTabState = await waitFor(
      () => cdp!.eval<{ focusedWindow: string; zMap: { settings: number; artifacts: number }; focusCounts: { settings: number; artifacts: number } }>('window.__syswinTest.getState()'),
      (s) => s.focusedWindow === 'settings' && s.zMap.settings > s.zMap.artifacts,
    );
    assert.equal(afterTabState.focusedWindow, 'settings');
    assert.ok(afterTabState.zMap.settings > afterTabState.zMap.artifacts, 'Settings zIndex must rise above Artifacts');

    // 2. Internal focus changes inside already-focused Settings must not burn z-index values
    const countBeforeInternalTab = afterTabState.focusCounts.settings;
    await cdp.eval('document.getElementById("settings-input").focus()');
    await cdp.pressKey('Tab');
    assert.equal(await cdp.eval<string>('document.activeElement?.id'), 'settings-btn');
    const afterInternalTabState = await cdp.eval<{ focusCounts: { settings: number } }>('window.__syswinTest.getState()');
    assert.equal(
      afterInternalTabState.focusCounts.settings,
      countBeforeInternalTab,
      'Internal focus changes in an already-focused window must not re-call onFocus',
    );

    // 3. Clicking an input inside unfocused Artifacts Library raises it and keeps focus on the clicked input
    // Shift Settings slightly out of the way so Artifacts input is clickable directly
    await cdp.eval(`(() => {
      const s = document.querySelector('[data-system-window="settings"]');
      if (s) s.style.left = '80px';
      const a = document.querySelector('[data-system-window="artifacts-library"]');
      if (a) a.style.left = '640px';
    })()`);
    await cdp.clickCenter('#artifacts-input');
    const afterPointerState = await waitFor(
      () => cdp!.eval<{ focusedWindow: string; zMap: { settings: number; artifacts: number }; activeId: string }>('({ ...window.__syswinTest.getState(), activeId: document.activeElement?.id || "" })'),
      (s) => s.focusedWindow === 'artifacts-library' && s.zMap.artifacts > s.zMap.settings,
    );
    assert.equal(afterPointerState.focusedWindow, 'artifacts-library');
    assert.ok(afterPointerState.zMap.artifacts > afterPointerState.zMap.settings);
    // Wait two frames to ensure reactivation effect did not clobber focus back to <section>
    await cdp.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    assert.equal(
      await cdp.eval<string>('document.activeElement?.id'),
      'artifacts-input',
      'Clicking an input in an unfocused window must keep focus on that input',
    );

    // 4. Reactivating already-open unfocused Settings from Shell Rail via Enter moves focus into Settings,
    // raises its zIndex, shows :focus-visible, and allows immediate Escape dismissal with focus restoration
    await cdp.eval('document.getElementById("rail-settings").focus()');
    await cdp.pressKey('Enter');
    const afterReactivate = await waitFor(
      () => cdp!.eval<{
        focusedWindow: string;
        zMap: { settings: number; artifacts: number };
        activeWindow: string;
        matchesFocusVisible: boolean;
        outlineStyle: string;
      }>(`(() => {
        const st = window.__syswinTest.getState();
        const el = document.activeElement;
        return {
          focusedWindow: st.focusedWindow,
          zMap: st.zMap,
          activeWindow: el?.getAttribute?.('data-system-window') || '',
          matchesFocusVisible: Boolean(el && el.matches && el.matches(':focus-visible')),
          outlineStyle: el ? getComputedStyle(el).outlineStyle : '',
        };
      })()`),
      (s) => s.focusedWindow === 'settings' && s.activeWindow === 'settings',
    );
    assert.equal(afterReactivate.focusedWindow, 'settings');
    assert.ok(afterReactivate.zMap.settings > afterReactivate.zMap.artifacts);
    assert.equal(afterReactivate.activeWindow, 'settings');
    assert.equal(afterReactivate.matchesFocusVisible, true, 'Reactivated window frame must match :focus-visible');
    assert.notEqual(afterReactivate.outlineStyle, 'none', 'Reactivated window frame must render a visible focus outline');

    // Immediate Escape closes Settings and restores focus to the shell rail trigger button
    await cdp.pressKey('Escape');
    const afterEscape = await waitFor(
      () => cdp!.eval<{ settingsOpen: boolean; artifactsOpen: boolean; activeId: string }>('({ ...window.__syswinTest.getState(), activeId: document.activeElement?.id || "" })'),
      (s) => !s.settingsOpen && s.activeId === 'rail-settings',
    );
    assert.equal(afterEscape.settingsOpen, false, 'Escape must dismiss reactivated foreground Settings window');
    assert.equal(afterEscape.artifactsOpen, true, 'Escape must not dismiss background Artifacts Library');
    assert.equal(afterEscape.activeId, 'rail-settings', 'Closing reactivated window must restore focus to rail trigger');

    // 5. Escape while focus is in a guest surface must NOT close any open SystemWindow
    await cdp.eval('window.__syswinTest.reopenSettings()');
    await waitFor(
      () => cdp!.eval<boolean>('window.__syswinTest.getState().settingsOpen'),
      (open) => open === true,
    );
    await cdp.eval('document.getElementById("guest-input").focus()');
    await cdp.pressKey('Escape');
    const afterGuestEscape = await cdp.eval<{ settingsOpen: boolean; artifactsOpen: boolean }>('window.__syswinTest.getState()');
    assert.equal(afterGuestEscape.settingsOpen, true, 'Guest surface Escape must not close Settings');
    assert.equal(afterGuestEscape.artifactsOpen, true, 'Guest surface Escape must not close Artifacts Library');

    // 6. canSystemWindowHandleEscape returns false for non-topmost background window even if activeElement is checked
    const escapeCheck = await cdp.eval<{ canHandleSettings: boolean; canHandleArtifacts: boolean }>(`(() => {
      // Settings is currently topmost; focus is in guest-input (neither should handle)
      return window.__syswinTest.getState();
    })()`);
    assert.equal(escapeCheck.canHandleSettings, false);
    assert.equal(escapeCheck.canHandleArtifacts, false);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(resolveExit, 1500);
        chrome!.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        chrome!.kill('SIGKILL');
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort temp dir cleanup
    }
  }
});
