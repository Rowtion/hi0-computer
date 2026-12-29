import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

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

  async pressKey(key: 'Tab' | 'Escape', shiftKey = false): Promise<void> {
    const code = key === 'Tab' ? 'Tab' : 'Escape';
    const keyCode = key === 'Tab' ? 9 : 27;
    const modifiers = shiftKey ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
    });
  }

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
      buttons: 0,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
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
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rect.x,
      y: rect.y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rect.x,
      y: rect.y,
      button: 'left',
      clickCount: 1,
    });
  }

  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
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
  let last: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('OverlayDialog primitive is exported from src/ui and adopted by all Space Console overlays', () => {
  const dialogSrc = readFileSync(resolve(consoleRoot, 'src/components/arc/dialog/dialog.tsx'), 'utf8');
  assert.match(dialogSrc, /export function OverlayDialog\(/);
  assert.match(dialogSrc, /DialogPrimitive\.Root/);
  assert.match(dialogSrc, /DialogPrimitive\.Portal/);
  assert.match(dialogSrc, /DialogPrimitive\.Content/);
  assert.match(dialogSrc, /aria-modal=\{modal \? true : undefined\}/);
  assert.match(dialogSrc, /forceMount/);
  assert.match(dialogSrc, /asChild/);

  const uiIndexSrc = readFileSync(resolve(consoleRoot, 'src/ui/index.tsx'), 'utf8');
  assert.match(uiIndexSrc, /export function OverlayDialog\(/);

  const migratedFiles = [
    'src/App.tsx',
    'src/onboarding/Hi0Onboarding.tsx',
    'src/settings/SettingsModal.tsx',
    'src/settings/UninstallSection.tsx',
  ];
  for (const rel of migratedFiles) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /<OverlayDialog\b/, `${rel} must render OverlayDialog`);
  }

  // First-party system apps run inside the non-blocking desktop SystemWindow frame
  for (const rel of [
    'src/native-apps/NativeAppManager.tsx',
    'src/components/SpaceQuickLookOverlay.tsx',
  ]) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /<SystemWindow\b/, `${rel} must render inside SystemWindow`);
  }

  // SettingsModal and UninstallSection destructive confirmations use OverlayDialog with role="alertdialog"
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /<OverlayDialog[\s\S]*?role="alertdialog"/);
  assert.match(settingsSrc, /returnFocusRef=\{clearBrowserTriggerRef\}/);
  assert.match(settingsSrc, /returnFocusRef=\{resetTriggerRef\}/);
  assert.doesNotMatch(settingsSrc, /<div[^>]*hi0-settings-confirm-box[^>]*role="alertdialog"/);

  const uninstallSrc = readFileSync(resolve(consoleRoot, 'src/settings/UninstallSection.tsx'), 'utf8');
  assert.match(uninstallSrc, /<OverlayDialog[\s\S]*?role="alertdialog"/);
  assert.match(uninstallSrc, /returnFocusRef=\{triggerRef\}/);
  assert.doesNotMatch(uninstallSrc, /<div[^>]*hi0-settings-confirm-box[^>]*role="alertdialog"/);

  // Launchpad keeps initial focus on searchInputRef via onOpenAutoFocus
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /onOpenAutoFocus=\{\(ev\) => \{[\s\S]*?searchInputRef\.current\?\.focus/);

  // Hi0Onboarding prevents Escape dismissal during mandatory setup steps
  const onboardingSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');
  assert.match(onboardingSrc, /onEscapeKeyDown=\{\(ev\) => \{[\s\S]*?!spaceInitialized \|\| !isReady/);
  assert.match(onboardingSrc, /hi0-os-ob__drag-strip/);

  // SpaceQuickLookOverlay removes manual querySelectorAll Tab focus trap while preserving ArrowLeft/ArrowRight
  const qlSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  assert.doesNotMatch(qlSrc, /querySelectorAll<HTMLElement>/, 'Manual Tab focus trap must be removed');
  assert.match(qlSrc, /ev\.key === 'ArrowLeft'/);
  assert.match(qlSrc, /ev\.key === 'ArrowRight'/);
});

test('OverlayDialog enforces initial focus, Tab wrap (with iframe/select/textarea), nested modal stacking, aria-hidden isolation, and focus restoration in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { motion } from 'motion/react';
import { OverlayDialog } from '/src/ui/index.tsx';

function TestHarness() {
  const [launchpadOpen, setLaunchpadOpen] = useState(false);
  const searchInputRef = useRef(null);

  const [boardOpen, setBoardOpen] = useState(false);
  const [activeFolder, setActiveFolder] = useState('reports');
  const [quickLookOpen, setQuickLookOpen] = useState(false);

  const [mandatoryOpen, setMandatoryOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pillRef = useRef(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const confirmTriggerRef = useRef(null);

  return (
    <div id="desktop-shell">
      <button id="bg-control" type="button">Background Desktop Control</button>
      <button id="open-launchpad" type="button" onClick={() => setLaunchpadOpen(true)}>Open Launchpad</button>
      <button id="open-board" type="button" onClick={() => { setActiveFolder('reports'); setBoardOpen(true); }}>Open Outputs Board</button>
      <button id="open-mandatory" type="button" onClick={() => setMandatoryOpen(true)}>Open Onboarding</button>
      <button id="open-settings" type="button" onClick={() => setSettingsOpen(true)}>Open Settings</button>
      <button
        id="open-drawer"
        ref={pillRef}
        type="button"
        style={drawerOpen ? { visibility: 'hidden' } : undefined}
        onClick={() => setDrawerOpen(true)}
      >
        Dynamic Island Pill
      </button>

      <OverlayDialog
        open={launchpadOpen}
        onOpenChange={setLaunchpadOpen}
        aria-label="Launchpad"
        onOpenAutoFocus={(ev) => {
          ev.preventDefault();
          searchInputRef.current?.focus({ preventScroll: true });
        }}
        asChild
      >
        <div id="launchpad-dialog">
          <input id="launchpad-search" ref={searchInputRef} type="text" placeholder="Search" />
          <button id="launchpad-item" type="button">Terminal</button>
        </div>
      </OverlayDialog>

      <OverlayDialog
        open={boardOpen}
        onOpenChange={setBoardOpen}
        aria-label="Outputs Board"
        onEscapeKeyDown={(ev) => {
          if (quickLookOpen) {
            ev.preventDefault();
            return;
          }
          if (activeFolder) {
            ev.preventDefault();
            setActiveFolder(null);
          }
        }}
        asChild
      >
        <motion.div
          id="board-dialog"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.02 }}
        >
          <div id="board-folder-state">{activeFolder ?? 'overview'}</div>
          <button id="board-open-ql" type="button" onClick={() => setQuickLookOpen(true)}>Preview Report</button>
          <button id="board-close" type="button" onClick={() => setBoardOpen(false)}>Close Board</button>
        </motion.div>
      </OverlayDialog>

      <OverlayDialog
        open={quickLookOpen}
        onOpenChange={setQuickLookOpen}
        aria-label="Quick Look Preview"
        asChild
      >
        <motion.div
          id="ql-dialog"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.02 }}
        >
          <button id="ql-close" type="button" onClick={() => setQuickLookOpen(false)}>Close</button>
          <select id="ql-select" aria-label="View mode">
            <option value="fit">Fit</option>
            <option value="full">Full</option>
          </select>
          <textarea id="ql-notes" aria-label="Notes" defaultValue="hello" />
          <iframe id="ql-iframe" title="Preview Frame" srcDoc="<!doctype html><html><body><p>Preview</p></body></html>" />
          <button id="ql-download" type="button">Download</button>
        </motion.div>
      </OverlayDialog>

      <OverlayDialog
        open={mandatoryOpen}
        onOpenChange={setMandatoryOpen}
        aria-label="Hi0 Onboarding"
        onEscapeKeyDown={(ev) => ev.preventDefault()}
        asChild
      >
        <div id="mandatory-dialog">
          <button id="mandatory-finish" type="button" onClick={() => setMandatoryOpen(false)}>Finish</button>
        </div>
      </OverlayDialog>

      <OverlayDialog
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        aria-label="Agent Activity"
        returnFocusRef={pillRef}
        asChild
      >
        <div id="drawer-dialog">
          <button id="drawer-tab" type="button">Activity</button>
          <button id="drawer-close" type="button" onClick={() => setDrawerOpen(false)}>Close</button>
        </div>
      </OverlayDialog>

      <OverlayDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        aria-label="Settings"
        onEscapeKeyDown={(ev) => {
          if (confirmOpen) ev.preventDefault();
        }}
        asChild
      >
        <div id="settings-dialog">
          <button
            id="settings-open-confirm"
            ref={confirmTriggerRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={confirmOpen}
            onClick={() => setConfirmOpen(true)}
          >
            Reset Container
          </button>
          <button id="settings-close" type="button" onClick={() => setSettingsOpen(false)}>Close Settings</button>
        </div>
      </OverlayDialog>

      <OverlayDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        role="alertdialog"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-desc"
        returnFocusRef={confirmTriggerRef}
        asChild
      >
        <div id="confirm-alertdialog">
          <h2 id="confirm-title">Reset container?</h2>
          <p id="confirm-desc">This action cannot be undone.</p>
          <button id="confirm-cancel" type="button" onClick={() => setConfirmOpen(false)}>Cancel</button>
          <button id="confirm-ok" type="button" onClick={() => setConfirmOpen(false)}>Confirm Reset</button>
        </div>
      </OverlayDialog>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<TestHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-overlay-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-overlay'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    server: {
      port: 41000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'overlay-dialog-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__overlay_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__overlay_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__overlay_test__.tsx') return '/__overlay_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__overlay_test__.tsx') return harnessCode;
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

    const cdpPort = 39200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__overlay_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string; url?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // Wait for React harness mount (allow cold Vite dep pre-bundling under parallel test load)
    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('open-launchpad'))`),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'Test harness should mount');

    // 1. Launchpad: onOpenAutoFocus focuses searchInputRef, ARIA attributes + aria-hidden on #root, Escape restores focus
    await cdp.eval(`(() => { const btn = document.getElementById('open-launchpad'); btn.focus(); btn.click(); })()`);
    const launchpadFocus = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'launchpad-search',
    );
    assert.equal(launchpadFocus, 'launchpad-search', 'Launchpad must focus searchInputRef on open');

    const launchpadAria = await cdp.eval<{
      role: string | null;
      ariaModal: string | null;
      ariaLabel: string | null;
      rootHidden: string | null;
    }>(`(() => {
      const dlg = document.getElementById('launchpad-dialog');
      const root = document.getElementById('root');
      return {
        role: dlg?.getAttribute('role') ?? null,
        ariaModal: dlg?.getAttribute('aria-modal') ?? null,
        ariaLabel: dlg?.getAttribute('aria-label') ?? null,
        rootHidden: root?.getAttribute('aria-hidden') ?? null,
      };
    })()`);
    assert.equal(launchpadAria.role, 'dialog');
    assert.equal(launchpadAria.ariaModal, 'true');
    assert.equal(launchpadAria.ariaLabel, 'Launchpad');
    assert.equal(launchpadAria.rootHidden, 'true', 'Background #root must be aria-hidden while modal is open');

    await cdp.pressKey('Escape');
    const afterLaunchpadEscape = await waitFor(
      () =>
        cdp!.eval<{ activeId: string | null; open: boolean; rootHidden: string | null }>(`({
          activeId: document.activeElement?.id ?? null,
          open: Boolean(document.getElementById('launchpad-dialog')),
          rootHidden: document.getElementById('root')?.getAttribute('aria-hidden') ?? null,
        })`),
      (s) => !s.open && s.activeId === 'open-launchpad',
    );
    assert.equal(afterLaunchpadEscape.open, false);
    assert.equal(afterLaunchpadEscape.activeId, 'open-launchpad', 'Escape must restore focus to opener');
    assert.equal(afterLaunchpadEscape.rootHidden, null, 'Closing dialog must remove aria-hidden from #root');

    // 2. Nested modal stacking (Outputs Board + Quick Look) + Tab wrap including select/textarea/iframe + folder-aware Escape
    await cdp.eval(`(() => { const btn = document.getElementById('open-board'); btn.focus(); btn.click(); })()`);
    const boardInitial = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'board-open-ql',
    );
    assert.equal(boardInitial, 'board-open-ql', 'Opening Outputs Board moves focus inside dialog');

    // Open nested Quick Look from inside Outputs Board
    await cdp.eval(`document.getElementById('board-open-ql').click()`);
    const qlInitial = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'ql-close',
    );
    assert.equal(qlInitial, 'ql-close', 'Opening Quick Look moves focus into nested dialog');

    // Verify parent board is aria-hidden while Quick Look is on top
    const nestedAria = await cdp.eval<{
      qlRole: string | null;
      qlModal: string | null;
      boardHidden: string | null;
    }>(`({
      qlRole: document.getElementById('ql-dialog')?.getAttribute('role') ?? null,
      qlModal: document.getElementById('ql-dialog')?.getAttribute('aria-modal') ?? null,
      boardHidden: document.getElementById('board-dialog')?.getAttribute('aria-hidden') ?? null,
    })`);
    assert.equal(nestedAria.qlRole, 'dialog');
    assert.equal(nestedAria.qlModal, 'true');
    assert.equal(nestedAria.boardHidden, 'true', 'Parent overlay must be aria-hidden while nested Quick Look is open');

    // Tab forward through all Quick Look controls: ql-close -> ql-select -> ql-notes -> ql-iframe -> ql-download -> wraps to ql-close
    const tabSequence: Array<string | null> = [];
    for (let i = 0; i < 5; i++) {
      await cdp.pressKey('Tab');
      await new Promise((r) => setTimeout(r, 30));
      tabSequence.push(await cdp.eval<string | null>(`document.activeElement?.id ?? null`));
    }
    assert.deepEqual(
      tabSequence,
      ['ql-select', 'ql-notes', 'ql-iframe', 'ql-download', 'ql-close'],
      'Tab must visit select, textarea, and iframe and wrap back to first control inside Quick Look',
    );

    // Shift+Tab from first control wraps backward to last focusable control
    await cdp.pressKey('Tab', true);
    await new Promise((r) => setTimeout(r, 30));
    const shiftTabId = await cdp.eval<string | null>(`document.activeElement?.id ?? null`);
    assert.equal(shiftTabId, 'ql-download', 'Shift+Tab from first control must wrap to last focusable control');

    // Escape closes ONLY Quick Look and restores focus to triggering button inside Outputs Board
    await cdp.pressKey('Escape');
    const afterQlClose = await waitFor(
      () =>
        cdp!.eval<{ qlOpen: boolean; boardOpen: boolean; activeId: string | null }>(`({
          qlOpen: Boolean(document.getElementById('ql-dialog')),
          boardOpen: Boolean(document.getElementById('board-dialog')),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => !s.qlOpen && s.activeId === 'board-open-ql',
    );
    assert.equal(afterQlClose.qlOpen, false);
    assert.equal(afterQlClose.boardOpen, true, 'Closing nested Quick Look must keep parent Outputs Board open');
    assert.equal(afterQlClose.activeId, 'board-open-ql', 'Closing Quick Look must return focus to parent trigger');

    // First Escape on Outputs Board exits folder without closing board
    await cdp.pressKey('Escape');
    const afterFolderEsc = await waitFor(
      () =>
        cdp!.eval<{ folder: string | null; boardOpen: boolean }>(`({
          folder: document.getElementById('board-folder-state')?.textContent ?? null,
          boardOpen: Boolean(document.getElementById('board-dialog')),
        })`),
      (s) => s.folder === 'overview',
    );
    assert.equal(afterFolderEsc.folder, 'overview', 'First Escape must exit open folder');
    assert.equal(afterFolderEsc.boardOpen, true, 'First Escape must keep Outputs Board open');

    // Second Escape closes Outputs Board and restores focus to opener
    await cdp.pressKey('Escape');
    const afterBoardClose = await waitFor(
      () =>
        cdp!.eval<{ boardOpen: boolean; activeId: string | null }>(`({
          boardOpen: Boolean(document.getElementById('board-dialog')),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => !s.boardOpen && s.activeId === 'open-board',
    );
    assert.equal(afterBoardClose.boardOpen, false);
    assert.equal(afterBoardClose.activeId, 'open-board', 'Second Escape must close board and restore opener focus');

    // 3. Mandatory setup Escape prevention (Hi0Onboarding pattern)
    await cdp.eval(`(() => { const btn = document.getElementById('open-mandatory'); btn.focus(); btn.click(); })()`);
    await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'mandatory-finish',
    );
    await cdp.pressKey('Escape');
    await new Promise((r) => setTimeout(r, 80));
    const stillOpen = await cdp.eval<boolean>(`Boolean(document.getElementById('mandatory-dialog'))`);
    assert.equal(stillOpen, true, 'Mandatory onboarding step must ignore Escape');
    await cdp.eval(`document.getElementById('mandatory-finish').click()`);
    const afterMandatoryClose = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'open-mandatory',
    );
    assert.equal(afterMandatoryClose, 'open-mandatory');

    // 4. Dynamic Island drawer: focus restoration to pill via returnFocusRef
    await cdp.eval(`(() => { const btn = document.getElementById('open-drawer'); btn.focus(); btn.click(); })()`);
    const drawerInitial = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'drawer-tab',
    );
    assert.equal(drawerInitial, 'drawer-tab', 'Expanded Dynamic Island moves focus inside drawer');
    await cdp.pressKey('Escape');
    const afterDrawerClose = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'open-drawer',
    );
    assert.equal(afterDrawerClose, 'open-drawer', 'Closing Dynamic Island restores focus to pill trigger');

    // 5. Destructive confirmation alertdialog nested inside Settings dialog
    await cdp.eval(`(() => { const btn = document.getElementById('open-settings'); btn.focus(); btn.click(); })()`);
    const settingsInitial = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'settings-open-confirm',
    );
    assert.equal(settingsInitial, 'settings-open-confirm', 'Opening Settings focuses confirm trigger');

    await cdp.eval(`document.getElementById('settings-open-confirm').click()`);
    const confirmInitial = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.id ?? null`),
      (id) => id === 'confirm-cancel',
    );
    assert.equal(confirmInitial, 'confirm-cancel', 'Opening alertdialog moves focus into alertdialog');

    const confirmAria = await cdp.eval<{
      role: string | null;
      ariaModal: string | null;
      labelledBy: string | null;
      describedBy: string | null;
      triggerExpanded: string | null;
    }>(`({
      role: document.getElementById('confirm-alertdialog')?.getAttribute('role') ?? null,
      ariaModal: document.getElementById('confirm-alertdialog')?.getAttribute('aria-modal') ?? null,
      labelledBy: document.getElementById('confirm-alertdialog')?.getAttribute('aria-labelledby') ?? null,
      describedBy: document.getElementById('confirm-alertdialog')?.getAttribute('aria-describedby') ?? null,
      triggerExpanded: document.getElementById('settings-open-confirm')?.getAttribute('aria-expanded') ?? null,
    })`);
    assert.equal(confirmAria.role, 'alertdialog');
    assert.equal(confirmAria.ariaModal, 'true');
    assert.equal(confirmAria.labelledBy, 'confirm-title');
    assert.equal(confirmAria.describedBy, 'confirm-desc');
    assert.equal(confirmAria.triggerExpanded, 'true');

    // Tab wraps within alertdialog
    await cdp.pressKey('Tab');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await cdp.eval<string | null>(`document.activeElement?.id ?? null`), 'confirm-ok');
    await cdp.pressKey('Tab');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await cdp.eval<string | null>(`document.activeElement?.id ?? null`), 'confirm-cancel');

    // Escape closes alertdialog only, keeps Settings open, and restores focus to trigger
    await cdp.pressKey('Escape');
    const afterConfirmEsc = await waitFor(
      () =>
        cdp!.eval<{ confirmOpen: boolean; settingsOpen: boolean; activeId: string | null }>(`({
          confirmOpen: Boolean(document.getElementById('confirm-alertdialog')),
          settingsOpen: Boolean(document.getElementById('settings-dialog')),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => !s.confirmOpen && s.activeId === 'settings-open-confirm',
    );
    assert.equal(afterConfirmEsc.confirmOpen, false);
    assert.equal(afterConfirmEsc.settingsOpen, true, 'Escape on alertdialog must keep parent Settings dialog open');
    assert.equal(afterConfirmEsc.activeId, 'settings-open-confirm', 'Escape on alertdialog must restore focus to trigger');

    // Close Settings dialog cleanly
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.getElementById('settings-dialog')`),
      Boolean,
    );
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 1500);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
      }
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore best-effort temp dir cleanup race
    }
  }
});

test('Onboarding header stacks above center stage, stays below drag strip, and allows clicking lower locale options on compact viewports', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OverlayDialog, Select } from '/src/ui/index.tsx';
import { SUPPORTED_LOCALES } from '/src/i18n/index.tsx';
import '/src/onboarding/onboarding.css';

function OnboardingStackingHarness() {
  const [langPortalContainer, setLangPortalContainer] = useState(null);
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [locale, setLocale] = useState('en');
  const [waking, setWaking] = useState(false);

  const currentLocaleObj = SUPPORTED_LOCALES.find((opt) => opt.id === locale) ?? SUPPORTED_LOCALES[0];

  return (
    <OverlayDialog open aria-label="Hi0 Onboarding" asChild>
      <div
        className="hi0-os-ob"
        data-waking={waking ? 'true' : undefined}
        data-selected-locale={locale}
      >
        <div className="hi0-os-ob__drag-strip" aria-hidden="true" />
        <header className="hi0-os-ob__top">
          <div className="hi0-os-ob__mark">Hi0 Computer</div>
          <div className="hi0-os-ob__top-actions">
            <div className="hi0-os-ob__lang-wrap" ref={setLangPortalContainer}>
              <Select.Root
                open={langMenuOpen}
                onOpenChange={setLangMenuOpen}
                value={locale}
                onValueChange={setLocale}
              >
                <Select.Trigger className="hi0-os-ob__lang-btn" aria-label="Language">
                  <Select.Value>{currentLocaleObj.autonym}</Select.Value>
                </Select.Trigger>
                <Select.Portal container={langPortalContainer ?? undefined}>
                  <Select.Content
                    className="hi0-os-ob__lang-menu"
                    position="popper"
                    align="end"
                    sideOffset={8}
                    aria-label="Language"
                  >
                    <Select.Viewport>
                      {SUPPORTED_LOCALES.map((opt) => (
                        <Select.Item
                          key={opt.id}
                          value={opt.id}
                          className="hi0-os-ob__lang-opt"
                          data-locale-id={opt.id}
                        >
                          <Select.ItemText>{opt.autonym}</Select.ItemText>
                        </Select.Item>
                      ))}
                    </Select.Viewport>
                  </Select.Content>
                </Select.Portal>
              </Select.Root>
            </div>
          </div>
        </header>

        <main id="hi0-onboarding-main" className="hi0-os-ob__center" tabIndex={-1}>
          <h1 className="hi0-os-ob__title">Meet your Hi0 Computer</h1>
          <p className="hi0-os-ob__subtitle">Compact viewport tall step content overlapping the language menu.</p>
          <div className="hi0-os-ob__mount" data-shown="true">
            <div style={{ minHeight: '280px', width: '100%', background: 'var(--ob-card-bg)', borderRadius: '16px' }}>
              <button id="toggle-waking" type="button" onClick={() => setWaking((v) => !v)}>Toggle Waking</button>
            </div>
          </div>
        </main>
      </div>
    </OverlayDialog>
  );
}

createRoot(document.getElementById('root')).render(<OnboardingStackingHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-ob-stacking-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-overlay'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    server: {
      port: 41000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'onboarding-stacking-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__onboarding_stacking_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__onboarding_stacking_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__onboarding_stacking_test__.tsx') return '/__onboarding_stacking_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__onboarding_stacking_test__.tsx') return harnessCode;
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

    const cdpPort = 39200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__onboarding_stacking_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string; url?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 760,
      height: 480,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-os-ob__lang-btn'))`),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'Onboarding stacking harness should mount');

    // 1. Verify explicit stacking context ordering: drag-strip (10) > top (2) > center (1)
    const stacking = await cdp.eval<{
      dragZ: number;
      topPosition: string;
      topZ: number;
      centerPosition: string;
      centerZ: number;
    }>(`(() => {
      const drag = getComputedStyle(document.querySelector('.hi0-os-ob__drag-strip'));
      const top = getComputedStyle(document.querySelector('.hi0-os-ob__top'));
      const center = getComputedStyle(document.querySelector('.hi0-os-ob__center'));
      return {
        dragZ: Number(drag.zIndex),
        topPosition: top.position,
        topZ: Number(top.zIndex),
        centerPosition: center.position,
        centerZ: Number(center.zIndex),
      };
    })()`);
    assert.equal(stacking.dragZ, 10, '.hi0-os-ob__drag-strip must remain at z-index 10');
    assert.equal(stacking.topPosition, 'relative', '.hi0-os-ob__top must declare position: relative');
    assert.equal(stacking.topZ, 2, '.hi0-os-ob__top must declare z-index: 2');
    assert.equal(stacking.centerPosition, 'relative', '.hi0-os-ob__center must declare position: relative');
    assert.equal(stacking.centerZ, 1, '.hi0-os-ob__center must declare z-index: 1');
    assert.ok(
      stacking.dragZ > stacking.topZ && stacking.topZ > stacking.centerZ,
      'Stacking order must satisfy drag-strip > top > center',
    );

    // 2. Open language menu and verify lower locale option overlaps center stage and receives pointer clicks
    const btnRect = await cdp.eval<{ x: number; y: number }>(`(() => {
      const rect = document.querySelector('.hi0-os-ob__lang-btn').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    await cdp.clickPoint(btnRect.x, btnRect.y);

    const menuOpen = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-os-ob__lang-menu'))`),
      Boolean,
      5000,
    );
    assert.equal(menuOpen, true, 'Language menu should open');

    // Wait briefly for pop-in animation to settle
    await new Promise((r) => setTimeout(r, 220));

    const targetOption = await cdp.eval<{
      localeId: string;
      cx: number;
      cy: number;
      overlapsCenter: boolean;
      hitLocaleId: string | null;
      hitClassName: string;
    }>(`(() => {
      const menu = document.querySelector('.hi0-os-ob__lang-menu');
      const menuRect = menu.getBoundingClientRect();
      const centerRect = document.querySelector('.hi0-os-ob__center').getBoundingClientRect();
      const opts = Array.from(document.querySelectorAll('.hi0-os-ob__lang-opt'));
      // Pick the lowest option visible inside the menu viewport that overlaps .hi0-os-ob__center
      let chosen = null;
      for (const opt of opts) {
        const r = opt.getBoundingClientRect();
        const cy = r.top + r.height / 2;
        const cx = r.left + r.width / 2;
        if (
          r.height > 0 &&
          cy >= menuRect.top + 4 &&
          cy <= menuRect.bottom - 4 &&
          cy >= centerRect.top + 4 &&
          cy <= centerRect.bottom - 4 &&
          opt.getAttribute('data-locale-id') !== 'en'
        ) {
          chosen = { opt, cx, cy, overlapsCenter: true };
        }
      }
      if (!chosen) return { localeId: '', cx: 0, cy: 0, overlapsCenter: false, hitLocaleId: null, hitClassName: '' };
      const hitEl = document.elementFromPoint(chosen.cx, chosen.cy);
      const hitOpt = hitEl?.closest('.hi0-os-ob__lang-opt') ?? null;
      return {
        localeId: chosen.opt.getAttribute('data-locale-id') ?? '',
        cx: chosen.cx,
        cy: chosen.cy,
        overlapsCenter: chosen.overlapsCenter,
        hitLocaleId: hitOpt?.getAttribute('data-locale-id') ?? null,
        hitClassName: hitEl ? String(hitEl.className || hitEl.tagName) : '',
      };
    })()`);

    assert.equal(targetOption.overlapsCenter, true, 'Lower locale option must overlap .hi0-os-ob__center on compact viewport');
    assert.ok(targetOption.localeId, 'Target lower locale option must exist');
    assert.equal(
      targetOption.hitLocaleId,
      targetOption.localeId,
      `Hit-testing lower locale option must hit .hi0-os-ob__lang-opt instead of "${targetOption.hitClassName}"`,
    );

    await cdp.clickPoint(targetOption.cx, targetOption.cy);
    const selectedLocale = await waitFor(
      () => cdp!.eval<string | null>(`document.querySelector('.hi0-os-ob')?.getAttribute('data-selected-locale') ?? null`),
      (val) => val === targetOption.localeId,
      4000,
    );
    assert.equal(
      selectedLocale,
      targetOption.localeId,
      'Clicking lower locale option overlapping center stage must select that locale',
    );

    // 3. Edge case: drag-strip remains above header on macOS and Windows shells
    for (const shell of ['macos', 'windows'] as const) {
      const dragHit: boolean = await cdp.eval<boolean>(`(() => {
        document.documentElement.setAttribute('data-hi0-shell', '${shell}');
        const hit = document.elementFromPoint(200, 18);
        return Boolean(hit?.classList.contains('hi0-os-ob__drag-strip'));
      })()`);
      assert.equal(dragHit, true, `.hi0-os-ob__drag-strip must receive pointer hit-tests on ${shell} shell`);
    }
    await cdp.eval(`document.documentElement.removeAttribute('data-hi0-shell')`);

    // 4. Edge case: data-waking="true" keeps both header and center non-interactive
    await cdp.eval(`document.getElementById('toggle-waking').click()`);
    const wakingPointerEvents = await waitFor(
      () =>
        cdp!.eval<{ top: string; center: string }>(`({
          top: getComputedStyle(document.querySelector('.hi0-os-ob__top')).pointerEvents,
          center: getComputedStyle(document.querySelector('.hi0-os-ob__center')).pointerEvents,
        })`),
      (s) => s.top === 'none' && s.center === 'none',
      3000,
    );
    assert.equal(wakingPointerEvents.top, 'none', '.hi0-os-ob__top must be pointer-events: none when waking');
    assert.equal(wakingPointerEvents.center, 'none', '.hi0-os-ob__center must be pointer-events: none when waking');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 1500);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
      }
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore best-effort temp dir cleanup race
    }
  }
});

test('ModelPickerCombobox portals inside OverlayDialog, retains search focus, accepts pointer clicks, handles Escape, and falls back to document.body outside modals in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n/index.tsx';
import { OverlayDialog } from '/src/ui/index.tsx';
import { ModelPickerCombobox } from '/src/settings/ModelPickerCombobox.tsx';
import '/src/settings/agent-models.css';

const MODELS = [
  { id: 'gemini-3-flash', name: 'Gemini 3 Flash', source: 'catalog', contextWindow: 1000000, vision: true, reasoning: true },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', source: 'live', contextWindow: 200000, vision: true, reasoning: true },
  { id: 'gpt-5-mini', name: 'GPT-5 Mini', source: 'catalog', contextWindow: 128000, vision: false, reasoning: true },
];

function ComboboxHarness() {
  const [modalOpen, setModalOpen] = useState(false);
  const [modalModel, setModalModel] = useState('gemini-3-flash');
  const [fetchCount, setFetchCount] = useState(0);
  const [outsideInteractCount, setOutsideInteractCount] = useState(0);

  const [transformedOpen, setTransformedOpen] = useState(false);
  const [transformedModel, setTransformedModel] = useState('gemini-3-flash');

  const [standaloneModel, setStandaloneModel] = useState('gemini-3-flash');

  return (
    <I18nProvider>
      <div id="combobox-harness" style={{ padding: 24, fontFamily: 'sans-serif' }}>
        <button id="open-modal-picker" type="button" onClick={() => setModalOpen(true)}>
          Open Onboarding Modal
        </button>
        <button id="open-transformed-picker" type="button" onClick={() => setTransformedOpen(true)}>
          Open Transformed Modal
        </button>
        <div id="modal-selected">{modalModel}</div>
        <div id="fetch-count">{fetchCount}</div>
        <div id="outside-interact-count">{outsideInteractCount}</div>

        <div id="standalone-picker-wrap" style={{ marginTop: 24, width: 340 }}>
          <div id="standalone-selected">{standaloneModel}</div>
          <ModelPickerCombobox
            label="Standalone Model"
            value={standaloneModel}
            onChange={setStandaloneModel}
            models={MODELS}
          />
        </div>

        <OverlayDialog
          open={modalOpen}
          onOpenChange={setModalOpen}
          aria-label="Onboarding Model Setup"
          onPointerDownOutside={() => setOutsideInteractCount((c) => c + 1)}
          onInteractOutside={() => setOutsideInteractCount((c) => c + 1)}
          asChild
        >
          <div
            id="modal-picker-dialog"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 6000,
              background: '#f9f9fa',
              padding: 40,
              overflowY: 'auto',
              transform: 'scale(1)',
              willChange: 'opacity, transform',
            }}
          >
            <h2>Choose Execution Model</h2>
            <div style={{ width: 360 }}>
              <ModelPickerCombobox
                label="Execution Model"
                value={modalModel}
                onChange={setModalModel}
                models={MODELS}
                onFetchModels={() => setFetchCount((c) => c + 1)}
              />
            </div>
          </div>
        </OverlayDialog>

        <OverlayDialog
          open={transformedOpen}
          onOpenChange={setTransformedOpen}
          aria-label="Transformed Scrollable Dialog"
          asChild
        >
          <div
            id="transformed-dialog"
            style={{
              position: 'fixed',
              top: 80,
              left: 100,
              width: 520,
              height: 420,
              zIndex: 6000,
              background: '#ffffff',
              border: '2px solid #cbd5e1',
              borderRadius: 12,
              padding: 24,
              overflowY: 'auto',
              transform: 'translateY(0) scale(1)',
            }}
          >
            <div style={{ height: 180 }}>Spacer top</div>
            <div style={{ width: 340 }}>
              <ModelPickerCombobox
                label="Transformed Model"
                value={transformedModel}
                onChange={setTransformedModel}
                models={MODELS}
              />
            </div>
            <div style={{ height: 420 }}>Spacer bottom</div>
          </div>
        </OverlayDialog>
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<ComboboxHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-overlay-combobox-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-overlay-combobox'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    server: {
      port: 41000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'overlay-combobox-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__combobox_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__combobox_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__combobox_test__.tsx') return '/__combobox_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__combobox_test__.tsx') return harnessCode;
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

    const cdpPort = 39300 + Math.floor(Math.random() * 1000);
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
        `${baseUrl}/__combobox_test__.html`,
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
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('open-modal-picker'))`),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'Combobox test harness should mount');

    // 1. Open modal OverlayDialog and open ModelPickerCombobox inside it
    await cdp.clickCenter('#open-modal-picker');
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('modal-picker-dialog'))`),
      Boolean,
    );

    await cdp.clickCenter('#modal-picker-dialog .hi0-mpick__trigger');
    const openedState = await waitFor(
      () =>
        cdp!.eval<{
          popoverExists: boolean;
          insideDialog: boolean;
          hasAriaHiddenAncestor: boolean;
          activeIsSearch: boolean;
          pointerEvents: string | null;
          bodyPointerEvents: string | null;
        }>(`(() => {
          const dlg = document.getElementById('modal-picker-dialog');
          const pop = document.querySelector('.hi0-mpick__popover');
          const search = document.querySelector('.hi0-mpick__search-input');
          let hiddenAncestor = false;
          let cur = pop;
          while (cur) {
            if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') {
              hiddenAncestor = true;
              break;
            }
            cur = cur.parentElement;
          }
          return {
            popoverExists: Boolean(pop),
            insideDialog: Boolean(dlg && pop && dlg.contains(pop)),
            hasAriaHiddenAncestor: hiddenAncestor,
            activeIsSearch: Boolean(search && document.activeElement === search),
            pointerEvents: pop ? getComputedStyle(pop).pointerEvents : null,
            bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
          };
        })()`),
      (s) => s.popoverExists && s.activeIsSearch,
    );
    assert.equal(openedState.insideDialog, true, 'Popover must reside inside DialogPrimitive.Content');
    assert.equal(openedState.hasAriaHiddenAncestor, false, 'Popover must have no aria-hidden="true" ancestor');
    assert.equal(openedState.activeIsSearch, true, 'Opening combobox must focus searchInputRef');
    assert.equal(openedState.pointerEvents, 'auto', 'Portaled popover must have pointer-events: auto');

    // Confirm focus stays on search input after async timers (Radix FocusScope does not steal it)
    await new Promise((r) => setTimeout(r, 120));
    const stillFocused = await cdp.eval<boolean>(
      `document.activeElement === document.querySelector('.hi0-mpick__search-input')`,
    );
    assert.equal(stillFocused, true, 'document.activeElement must stay on search input inside modal OverlayDialog');

    // 2. Type query, click Clear search button via real pointer click, and click Fetch models via real pointer click
    await cdp.insertText('claude');
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-mpick__clear'))`),
      Boolean,
    );
    await cdp.clickCenter('.hi0-mpick__clear');
    const afterClear = await waitFor(
      () =>
        cdp!.eval<{ value: string; activeIsSearch: boolean }>(`({
          value: document.querySelector('.hi0-mpick__search-input')?.value ?? '',
          activeIsSearch: document.activeElement === document.querySelector('.hi0-mpick__search-input'),
        })`),
      (s) => s.value === '' && s.activeIsSearch,
    );
    assert.equal(afterClear.value, '', 'Clear button click must clear search input');
    assert.equal(afterClear.activeIsSearch, true, 'Clear button click must keep focus on search input');

    await cdp.clickCenter('[data-action="fetch-models"]');
    const fetchCount = await waitFor(
      () => cdp!.eval<string>(`document.getElementById('fetch-count')?.textContent ?? '0'`),
      (v) => v === '1',
    );
    assert.equal(fetchCount, '1', 'Fetch models button click must fire onFetchModels');

    // 3. Click a model option via real pointer click without triggering outside dismissal
    await cdp.clickCenter('.hi0-mpick__option:nth-of-type(2)');
    const afterSelect = await waitFor(
      () =>
        cdp!.eval<{
          selected: string;
          popoverOpen: boolean;
          dialogOpen: boolean;
          outsideCount: string;
        }>(`({
          selected: document.getElementById('modal-selected')?.textContent ?? '',
          popoverOpen: Boolean(document.querySelector('.hi0-mpick__popover')),
          dialogOpen: Boolean(document.getElementById('modal-picker-dialog')),
          outsideCount: document.getElementById('outside-interact-count')?.textContent ?? '0',
        })`),
      (s) => s.selected === 'claude-sonnet-5-5' && !s.popoverOpen,
    );
    assert.equal(afterSelect.selected, 'claude-sonnet-5-5', 'Clicking model option must select it');
    assert.equal(afterSelect.popoverOpen, false, 'Selecting model must close popover');
    assert.equal(afterSelect.dialogOpen, true, 'Selecting model must keep OverlayDialog open');
    assert.equal(afterSelect.outsideCount, '0', 'Clicking inside portaled popover must not trigger outside-interaction events');

    // 4. Re-open combobox and press Escape: closes ONLY popover and returns focus to trigger without dismissing dialog
    await cdp.clickCenter('#modal-picker-dialog .hi0-mpick__trigger');
    await waitFor(
      () => cdp!.eval<boolean>(`document.activeElement === document.querySelector('.hi0-mpick__search-input')`),
      Boolean,
    );
    await cdp.pressKey('Escape');
    const afterEscPopover = await waitFor(
      () =>
        cdp!.eval<{
          popoverOpen: boolean;
          dialogOpen: boolean;
          activeIsTrigger: boolean;
        }>(`({
          popoverOpen: Boolean(document.querySelector('.hi0-mpick__popover')),
          dialogOpen: Boolean(document.getElementById('modal-picker-dialog')),
          activeIsTrigger: document.activeElement === document.querySelector('#modal-picker-dialog .hi0-mpick__trigger'),
        })`),
      (s) => !s.popoverOpen && s.activeIsTrigger,
    );
    assert.equal(afterEscPopover.popoverOpen, false, 'Escape must close combobox popover');
    assert.equal(afterEscPopover.dialogOpen, true, 'Escape on open combobox must not dismiss enclosing OverlayDialog');
    assert.equal(afterEscPopover.activeIsTrigger, true, 'Escape must restore focus to combobox trigger');

    // Second Escape closes the enclosing OverlayDialog
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.getElementById('modal-picker-dialog')`),
      Boolean,
    );

    // 5. Transformed & scrolled OverlayDialog keeps fixed popover aligned to trigger
    await cdp.clickCenter('#open-transformed-picker');
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('transformed-dialog'))`),
      Boolean,
    );
    await cdp.eval(`(() => { const d = document.getElementById('transformed-dialog'); d.scrollTop = 120; })()`);
    await cdp.clickCenter('#transformed-dialog .hi0-mpick__trigger');
    const alignment = await waitFor(
      () =>
        cdp!.eval<{
          popoverExists: boolean;
          deltaTop: number;
          deltaLeft: number;
        }>(`(() => {
          const trigger = document.querySelector('#transformed-dialog .hi0-mpick__trigger');
          const pop = document.querySelector('.hi0-mpick__popover');
          if (!trigger || !pop) return { popoverExists: false, deltaTop: 999, deltaLeft: 999 };
          const tr = trigger.getBoundingClientRect();
          const pr = pop.getBoundingClientRect();
          const placement = pop.getAttribute('data-placement');
          const expectedEdge = placement === 'top' ? tr.top - 6 : tr.bottom + 6;
          const actualEdge = placement === 'top' ? pr.bottom : pr.top;
          return {
            popoverExists: true,
            deltaTop: Math.abs(actualEdge - expectedEdge),
            deltaLeft: Math.abs(pr.left - Math.max(12, tr.left)),
          };
        })()`),
      (s) => s.popoverExists && s.deltaTop < 10,
    );
    assert.ok(alignment.deltaTop <= 4, `Popover vertical alignment inside transformed dialog drifted by ${alignment.deltaTop}px`);
    assert.ok(alignment.deltaLeft <= 4, `Popover horizontal alignment inside transformed dialog drifted by ${alignment.deltaLeft}px`);

    await cdp.pressKey('Escape');
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.getElementById('transformed-dialog')`),
      Boolean,
    );

    // 6. Outside any OverlayDialog, ModelPickerCombobox falls back to document.body
    await cdp.clickCenter('#standalone-picker-wrap .hi0-mpick__trigger');
    const standaloneParentIsBody = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.querySelector('.hi0-mpick__popover')?.parentElement === document.body`,
        ),
      Boolean,
    );
    assert.equal(standaloneParentIsBody, true, 'Non-modal ModelPickerCombobox must fall back to document.body');
    await cdp.clickCenter('.hi0-mpick__option:nth-of-type(3)');
    const standaloneSelected = await waitFor(
      () => cdp!.eval<string>(`document.getElementById('standalone-selected')?.textContent ?? ''`),
      (v) => v === 'gpt-5-mini',
    );
    assert.equal(standaloneSelected, 'gpt-5-mini', 'Standalone combobox option click must select model');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 1500);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
      }
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore best-effort temp dir cleanup race
    }
  }
});
