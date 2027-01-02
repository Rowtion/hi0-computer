import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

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

test('OverlayDialog enforces initial focus, Tab wrap (with iframe/select/textarea), nested modal stacking, aria-hidden isolation, and focus restoration in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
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

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-overlay-',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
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

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const baseUrl = vite.baseUrl;

    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${baseUrl}/__overlay_test__.html`,
      prefix: 'hi0-overlay-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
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
    chrome?.cleanup();
    await vite.close();
  }
});
