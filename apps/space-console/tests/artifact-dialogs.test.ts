import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

  async clickAt(x: number, y: number, clickCount = 1): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
    for (let i = 1; i <= clickCount; i += 1) {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: i,
      });
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: i,
      });
    }
  }

  async pressKey(key: 'Escape'): Promise<void> {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: key,
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: key,
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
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

test('ArtifactDeleteConfirmDialog and ArtifactMoveFolderDialog use shared Dialog, DIALOG_MODAL priority, and no custom backdrop', () => {
  const deleteSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactDeleteConfirmDialog.tsx'),
    'utf8',
  );
  const folderSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactMoveFolderDialog.tsx'),
    'utf8',
  );
  const cssSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );

  for (const [name, src] of [
    ['ArtifactDeleteConfirmDialog.tsx', deleteSrc],
    ['ArtifactMoveFolderDialog.tsx', folderSrc],
  ] as const) {
    assert.match(src, /<Dialog\b/, `${name} must use shared Dialog`);
    assert.match(src, /<DialogContent\b/, `${name} must use shared DialogContent`);
    assert.match(src, /\bhideHeader\b/, `${name} must pass hideHeader to DialogContent`);
    assert.match(
      src,
      /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.DIALOG_MODAL,/,
      `${name} must register useEscapeLayer at ESCAPE_LAYER_PRIORITY.DIALOG_MODAL`,
    );
    assert.doesNotMatch(src, /\bOverlayDialog\b/, `${name} must not use OverlayDialog`);
    assert.doesNotMatch(
      src,
      /hi0-art-dialog-overlay/,
      `${name} must not reference removed .hi0-art-dialog-overlay`,
    );
  }

  assert.doesNotMatch(
    cssSrc,
    /\.hi0-art-dialog-overlay\b/,
    'artifacts-library-window.css must remove unused .hi0-art-dialog-overlay rule',
  );
});

test('ArtifactDeleteConfirmDialog and ArtifactMoveFolderDialog protect drag strip, enforce busy guards, handle dispatchEscape, and manage focus in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/console.css';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { ArtifactDeleteConfirmDialog } from '/src/artifacts/ArtifactDeleteConfirmDialog.tsx';
import { ArtifactMoveFolderDialog } from '/src/artifacts/ArtifactMoveFolderDialog.tsx';
import { dispatchEscape, ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '/src/lib/escape-stack.ts';

document.documentElement.setAttribute('data-hi0-shell', 'macos');
setLocale('en');

window.__nativeCalls = { drag: 0, zoom: 0 };
window.hi0Native = {
  startWindowDrag: () => { window.__nativeCalls.drag += 1; },
  toggleWindowZoom: () => { window.__nativeCalls.zoom += 1; },
};
window.__dispatchEscape = () => dispatchEscape();

function Harness() {
  const [bgOpen, setBgOpen] = useState(true);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  window.__setDeleting = setDeleting;
  window.__setSaving = setSaving;

  useEscapeLayer(bgOpen, ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    setBgOpen(false);
    return true;
  });

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider initialLocale="en">
        <div id="app-shell" data-bg-open={bgOpen ? 'true' : 'false'} style={{ padding: 60 }}>
          <button id="open-delete-btn" type="button" onClick={() => setDeleteOpen(true)}>
            Open Delete Dialog
          </button>
          <button id="open-folder-btn" type="button" onClick={() => setFolderOpen(true)}>
            Open Move Folder Dialog
          </button>

          <ArtifactDeleteConfirmDialog
            open={deleteOpen}
            artifactTitle="Quarterly Revenue Explorer"
            lanShared={true}
            deleting={deleting}
            onCancel={() => {
              if (!deleting) setDeleteOpen(false);
            }}
            onConfirm={() => setDeleting(true)}
          />

          <ArtifactMoveFolderDialog
            open={folderOpen}
            artifactTitle="Quarterly Revenue Explorer"
            currentFolder="Finance"
            existingFolders={['Finance', 'Client Demos']}
            saving={saving}
            onClose={() => {
              if (!saving) setFolderOpen(false);
            }}
            onSave={() => setSaving(true)}
          />
        </div>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-artifact-dialogs-',
    plugins: [
      {
        name: 'artifact-dialogs-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__artifact_dialogs.html') {
              const rawHtml =
                '<!doctype html><html><head><meta charset="utf-8"><title>Artifact Dialogs Harness</title></head><body><div id="root"></div><script type="module" src="/__artifact_dialogs.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.statusCode = 200;
              res.setHeader('content-type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__artifact_dialogs.tsx') return '/__artifact_dialogs.tsx';
          return null;
        },
        load(id) {
          if (id === '/__artifact_dialogs.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let cdp: SimpleCdpClient | null = null;
  try {
    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      lang: 'en-US',
      windowSize: '1024,768',
      prefix: 'hi0-artifact-dialogs-',
    });
    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${vite.baseUrl}/__artifact_dialogs.html` });

    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('open-delete-btn'))`),
      Boolean,
      15_000,
    );

    // ── 1. ArtifactDeleteConfirmDialog ──
    await cdp.eval(`(() => { const b = document.getElementById('open-delete-btn'); b.focus(); b.click(); })()`);
    const delInfo = await waitFor(
      () =>
        cdp!.eval<{
          present: boolean;
          role: string | null;
          hasConfirmAction: boolean;
          hasDragStrip: boolean;
          dragStripZ: string | null;
          contentZ: string | null;
          width: number;
        }>(`(() => {
          const dlg = document.querySelector('[data-artifact-delete-dialog="true"]');
          const strip = document.querySelector('.hi0-overlay-drag-strip');
          if (!dlg) return { present: false, role: null, hasConfirmAction: false, hasDragStrip: false, dragStripZ: null, contentZ: null, width: 0 };
          return {
            present: true,
            role: dlg.getAttribute('role'),
            hasConfirmAction: Boolean(dlg.querySelector('[data-action="artifact-confirm-delete"]')),
            hasDragStrip: Boolean(strip),
            dragStripZ: strip ? getComputedStyle(strip).zIndex : null,
            contentZ: getComputedStyle(dlg).zIndex,
            width: Math.round(dlg.getBoundingClientRect().width),
          };
        })()`),
      (info) => info.present && info.hasDragStrip && info.width > 0,
    );
    assert.equal(delInfo.role, 'alertdialog');
    assert.equal(delInfo.hasConfirmAction, true);
    assert.equal(delInfo.hasDragStrip, true);
    assert.equal(delInfo.contentZ, '5001');
    assert.equal(delInfo.dragStripZ, '5002');
    assert.ok(delInfo.width <= 420 && delInfo.width >= 360, `Expected ~420px card width, got ${delInfo.width}`);

    // Drag & double-click on top drag strip must trigger native handlers without closing dialog
    await cdp.clickAt(300, 18, 1);
    await cdp.clickAt(300, 18, 2);
    const delDragState = await cdp.eval<{ drag: number; zoom: number; open: boolean }>(`({
      drag: window.__nativeCalls.drag,
      zoom: window.__nativeCalls.zoom,
      open: Boolean(document.querySelector('[data-artifact-delete-dialog="true"]')),
    })`);
    assert.ok(delDragState.drag >= 1, 'Clicking drag strip must call startWindowDrag');
    assert.ok(delDragState.zoom >= 1, 'Double-clicking drag strip must call toggleWindowZoom');
    assert.equal(delDragState.open, true, 'Interacting with drag strip must not close delete dialog');

    // Busy state (deleting=true): backdrop click and dispatchEscape must not close dialog or bg layer
    await cdp.eval(`window.__setDeleting(true)`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await cdp.clickAt(40, 400, 1);
    const delBusyEscConsumed = await cdp.eval<boolean>(`window.__dispatchEscape()`);
    assert.equal(delBusyEscConsumed, true, 'dispatchEscape while deleting must consume Escape');
    await cdp.pressKey('Escape');
    const delBusyState = await cdp.eval<{ open: boolean; bgOpen: boolean }>(`({
      open: Boolean(document.querySelector('[data-artifact-delete-dialog="true"]')),
      bgOpen: document.getElementById('app-shell')?.getAttribute('data-bg-open') === 'true',
    })`);
    assert.equal(delBusyState.open, true, 'Delete dialog must stay open while deleting');
    assert.equal(delBusyState.bgOpen, true, 'Background layer must stay open when Escape is consumed while deleting');

    // Idle state (deleting=false): dispatchEscape closes dialog and restores focus to trigger
    await cdp.eval(`window.__setDeleting(false)`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const delIdleEscConsumed = await cdp.eval<boolean>(`window.__dispatchEscape()`);
    assert.equal(delIdleEscConsumed, true, 'dispatchEscape while idle must close delete dialog');
    const delAfterEsc = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; bgOpen: boolean; activeId: string | null }>(`({
          closed: !document.querySelector('[data-artifact-delete-dialog="true"]'),
          bgOpen: document.getElementById('app-shell')?.getAttribute('data-bg-open') === 'true',
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => s.closed && s.activeId === 'open-delete-btn',
    );
    assert.equal(delAfterEsc.closed, true);
    assert.equal(delAfterEsc.bgOpen, true, 'Closing delete dialog via dispatchEscape must not close background layer');
    assert.equal(delAfterEsc.activeId, 'open-delete-btn', 'Focus must return to trigger button on delete dialog close');

    // Re-open and verify backdrop click outside drag strip closes when idle
    await cdp.eval(`(() => { const b = document.getElementById('open-delete-btn'); b.focus(); b.click(); })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-artifact-delete-dialog="true"]'))`),
      Boolean,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await cdp.clickAt(40, 400, 1);
    const delAfterBackdrop = await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-artifact-delete-dialog="true"]')`),
      Boolean,
    );
    assert.equal(delAfterBackdrop, true, 'Clicking backdrop outside drag strip must close delete dialog when idle');

    // ── 2. ArtifactMoveFolderDialog ──
    await cdp.eval(`window.__nativeCalls = { drag: 0, zoom: 0 }`);
    await cdp.eval(`(() => { const b = document.getElementById('open-folder-btn'); b.focus(); b.click(); })()`);
    const folderInfo = await waitFor(
      () =>
        cdp!.eval<{
          present: boolean;
          role: string | null;
          hasSaveAction: boolean;
          hasDragStrip: boolean;
          dragStripZ: string | null;
          contentZ: string | null;
          inputFocused: boolean;
          width: number;
        }>(`(() => {
          const dlg = document.querySelector('[data-artifact-folder-dialog="true"]');
          const strip = document.querySelector('.hi0-overlay-drag-strip');
          if (!dlg) return { present: false, role: null, hasSaveAction: false, hasDragStrip: false, dragStripZ: null, contentZ: null, inputFocused: false, width: 0 };
          const input = dlg.querySelector('input');
          return {
            present: true,
            role: dlg.getAttribute('role'),
            hasSaveAction: Boolean(dlg.querySelector('[data-action="artifact-save-folder"]')),
            hasDragStrip: Boolean(strip),
            dragStripZ: strip ? getComputedStyle(strip).zIndex : null,
            contentZ: getComputedStyle(dlg).zIndex,
            inputFocused: Boolean(input && document.activeElement === input),
            width: Math.round(dlg.getBoundingClientRect().width),
          };
        })()`),
      (info) => info.present && info.hasDragStrip && info.inputFocused,
    );
    assert.equal(folderInfo.role, 'dialog');
    assert.equal(folderInfo.hasSaveAction, true);
    assert.equal(folderInfo.hasDragStrip, true);
    assert.equal(folderInfo.contentZ, '5001');
    assert.equal(folderInfo.dragStripZ, '5002');
    assert.equal(folderInfo.inputFocused, true, 'Focus must move into folder input when dialog opens');
    assert.ok(folderInfo.width <= 420 && folderInfo.width >= 360, `Expected ~420px card width, got ${folderInfo.width}`);

    // Drag & double-click on top drag strip must trigger native handlers without closing dialog
    await cdp.clickAt(300, 18, 1);
    await cdp.clickAt(300, 18, 2);
    const folderDragState = await cdp.eval<{ drag: number; zoom: number; open: boolean }>(`({
      drag: window.__nativeCalls.drag,
      zoom: window.__nativeCalls.zoom,
      open: Boolean(document.querySelector('[data-artifact-folder-dialog="true"]')),
    })`);
    assert.ok(folderDragState.drag >= 1, 'Clicking drag strip must call startWindowDrag');
    assert.ok(folderDragState.zoom >= 1, 'Double-clicking drag strip must call toggleWindowZoom');
    assert.equal(folderDragState.open, true, 'Interacting with drag strip must not close move-folder dialog');

    // Busy state (saving=true): backdrop click and dispatchEscape must not close dialog or bg layer
    await cdp.eval(`window.__setSaving(true)`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await cdp.clickAt(40, 400, 1);
    const folderBusyEscConsumed = await cdp.eval<boolean>(`window.__dispatchEscape()`);
    assert.equal(folderBusyEscConsumed, true, 'dispatchEscape while saving must consume Escape');
    await cdp.pressKey('Escape');
    const folderBusyState = await cdp.eval<{ open: boolean; bgOpen: boolean }>(`({
      open: Boolean(document.querySelector('[data-artifact-folder-dialog="true"]')),
      bgOpen: document.getElementById('app-shell')?.getAttribute('data-bg-open') === 'true',
    })`);
    assert.equal(folderBusyState.open, true, 'Move-folder dialog must stay open while saving');
    assert.equal(folderBusyState.bgOpen, true, 'Background layer must stay open when Escape is consumed while saving');

    // Idle state (saving=false): dispatchEscape closes dialog and restores focus to trigger
    await cdp.eval(`window.__setSaving(false)`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const folderIdleEscConsumed = await cdp.eval<boolean>(`window.__dispatchEscape()`);
    assert.equal(folderIdleEscConsumed, true, 'dispatchEscape while idle must close move-folder dialog');
    const folderAfterEsc = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; bgOpen: boolean; activeId: string | null }>(`({
          closed: !document.querySelector('[data-artifact-folder-dialog="true"]'),
          bgOpen: document.getElementById('app-shell')?.getAttribute('data-bg-open') === 'true',
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => s.closed && s.activeId === 'open-folder-btn',
    );
    assert.equal(folderAfterEsc.closed, true);
    assert.equal(folderAfterEsc.bgOpen, true, 'Closing move-folder dialog via dispatchEscape must not close background layer');
    assert.equal(folderAfterEsc.activeId, 'open-folder-btn', 'Focus must return to trigger button on move-folder dialog close');

    // Re-open and verify backdrop click outside drag strip closes when idle
    await cdp.eval(`(() => { const b = document.getElementById('open-folder-btn'); b.focus(); b.click(); })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-artifact-folder-dialog="true"]'))`),
      Boolean,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    await cdp.clickAt(40, 400, 1);
    const folderAfterBackdrop = await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-artifact-folder-dialog="true"]')`),
      Boolean,
    );
    assert.equal(folderAfterBackdrop, true, 'Clicking backdrop outside drag strip must close move-folder dialog when idle');
  } finally {
    cdp?.close();
    chrome?.cleanup();
    await vite.close();
  }
});
