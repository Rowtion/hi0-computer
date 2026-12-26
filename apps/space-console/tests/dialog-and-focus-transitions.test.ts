import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { ESCAPE_LAYER_PRIORITY } from '../src/lib/escape-stack';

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

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => rej(new Error('Failed to allocate ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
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

  async captureScreenshot(filePath: string): Promise<void> {
    const res = await this.send<{ data?: string }>('Page.captureScreenshot', { format: 'png' });
    if (res.data) {
      writeFileSync(filePath, Buffer.from(res.data, 'base64'));
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 6000,
): Promise<T> {
  const start = Date.now();
  let last: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('Source wiring verifies unified OverlayDialog, ConfirmAlertDialog, useViewFocusTransition, InertLayer, and Launchpad menu contracts', () => {
  assert.equal(ESCAPE_LAYER_PRIORITY.OVERLAY_ERROR_RECOVERY, 6050);
  assert.ok(
    ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.OVERLAY_ERROR_RECOVERY &&
      ESCAPE_LAYER_PRIORITY.OVERLAY_ERROR_RECOVERY > ESCAPE_LAYER_PRIORITY.ONBOARDING,
  );

  const boundarySrc = readFileSync(
    resolve(consoleRoot, 'src/components/SurfaceErrorBoundary.tsx'),
    'utf8',
  );
  assert.match(boundarySrc, /import \{ OverlayDialog \} from '\.\/arc\/dialog\/overlay-dialog'/);
  assert.match(boundarySrc, /ESCAPE_LAYER_PRIORITY\.OVERLAY_ERROR_RECOVERY/);
  assert.match(boundarySrc, /class OverlayDialogFallbackBoundary/);
  assert.match(boundarySrc, /aria-labelledby=/);
  assert.match(boundarySrc, /aria-describedby=/);

  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.match(settingsSrc, /ConfirmAlertDialog/);
  assert.match(settingsSrc, /useViewFocusTransition/);
  assert.match(
    settingsSrc,
    /data-action="restore-checkpoint"[\s\S]*?aria-haspopup="dialog"[\s\S]*?aria-expanded=\{confirmingRestore\}/,
  );
  assert.match(settingsSrc, /<ConfirmAlertDialog[\s\S]*?returnFocusRef=\{restoreTriggerRef\}/);
  assert.match(settingsSrc, /viewFocus\.markBackNavigation\(\)/);

  const agentModelsSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/AgentModelsSettingsSection.tsx'),
    'utf8',
  );
  assert.match(
    agentModelsSrc,
    /data-action="remove-gemini-voice-key"[\s\S]*?aria-haspopup="dialog"[\s\S]*?aria-expanded=/,
  );
  assert.match(
    agentModelsSrc,
    /data-action="remove-provider"[\s\S]*?aria-haspopup="dialog"[\s\S]*?aria-expanded=\{isConfirmingRemove\}/,
  );
  assert.match(agentModelsSrc, /<ConfirmAlertDialog[\s\S]*?returnFocusRef=\{voiceRemoveTriggerRef\}/);
  assert.match(
    agentModelsSrc,
    /<ConfirmAlertDialog[\s\S]*?returnFocusRef=\{providerRemoveTriggerRef\}/,
  );
  assert.doesNotMatch(agentModelsSrc, /className="hi0-macset__inline-confirm-wrap"/);

  const onboardingSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'),
    'utf8',
  );
  assert.match(onboardingSrc, /useViewFocusTransition/);
  assert.match(
    onboardingSrc,
    /<InertLayer[\s\S]*?active=\{!needsEngineRecovery\}[\s\S]*?className="hi0-os-ob__inline-wrap"/,
  );

  const spiritOrbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.match(
    spiritOrbSrc,
    /<InertLayer[\s\S]*?active=\{bootstrapPhase === 'revealing'\}[\s\S]*?className="hi0-spirit-dock hi0-spirit-dock--abyss-capsule"/,
  );

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /className="hi0-launcher__tile-menu"[\s\S]*?aria-haspopup="menu"[\s\S]*?aria-expanded=\{[\s\S]*?openAppContextMenu\([\s\S]*?ev\.currentTarget/,
  );
});

test('SurfaceErrorBoundary overlay, ConfirmAlertDialog, useViewFocusTransition, InertLayer, and SystemContextMenu enforce WCAG keyboard/focus behavior in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { SurfaceErrorBoundary } from '/src/components/SurfaceErrorBoundary.tsx';
import { SystemContextMenu } from '/src/SystemContextMenu.tsx';
import { ConfirmAlertDialog, InertLayer, useViewFocusTransition } from '/src/ui/index.tsx';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '/src/lib/escape-stack.ts';
import { I18nProvider } from '/src/i18n/index.tsx';

function CrashingChild({ shouldCrash }) {
  if (shouldCrash) {
    throw new Error('Simulated overlay surface failure');
  }
  return <div id="healthy-overlay">Healthy overlay</div>;
}

function TestHarness() {
  // 1. SurfaceErrorBoundary overlay state
  const [overlayOpen, setOverlayOpen] = useState(false);
  const [overlayDismissible, setOverlayDismissible] = useState(true);

  // 2. ConfirmAlertDialog nested inside outer SETTINGS_MODAL Escape layer
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const confirmTriggerRef = useRef(null);
  useEscapeLayer(settingsOpen, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    setSettingsOpen(false);
    return true;
  });

  // 3. useViewFocusTransition with keyed remounting routes
  const [route, setRoute] = useState('general');
  const routeHeadingRef = useRef(null);
  const routeContainerRef = useRef(null);
  const viewFocus = useViewFocusTransition({
    active: true,
    viewKey: route,
    targetRef: routeHeadingRef,
    fallbackRef: routeContainerRef,
    resolveBackTarget: (fromRoute) =>
      routeContainerRef.current?.querySelector(\`[data-route-link="\${fromRoute}"]\`) ?? null,
  });

  // 4. InertLayer
  const [layerInert, setLayerInert] = useState(false);

  // 5. Launchpad tile menu -> SystemContextMenu with triggerEl
  const [contextMenu, setContextMenu] = useState(null);

  return (
    <I18nProvider>
      <LazyMotion features={domAnimation}>
        <MotionConfig reducedMotion="always">
          <div id="harness-root" style={{ padding: 24 }}>
            <button id="bg-btn" type="button">Background Button</button>

            <button
              id="open-crash-dismissible"
              type="button"
              onClick={() => {
                setOverlayDismissible(true);
                setOverlayOpen(true);
              }}
            >
              Trigger Dismissible Crash
            </button>
            <button
              id="open-crash-nodismiss"
              type="button"
              onClick={() => {
                setOverlayDismissible(false);
                setOverlayOpen(true);
              }}
            >
              Trigger Non-Dismissible Crash
            </button>

            {overlayOpen ? (
              <SurfaceErrorBoundary
                surfaceName="Settings"
                presentation="overlay"
                onClose={overlayDismissible ? () => setOverlayOpen(false) : undefined}
              >
                <CrashingChild shouldCrash={true} />
              </SurfaceErrorBoundary>
            ) : null}

            <div id="settings-zone" data-open={String(settingsOpen)}>
              <button
                id="open-settings-layer"
                type="button"
                onClick={() => setSettingsOpen(true)}
              >
                Open Settings Layer
              </button>
              <button
                ref={confirmTriggerRef}
                id="open-confirm-dialog"
                type="button"
                aria-haspopup="dialog"
                aria-expanded={confirmOpen}
                onClick={() => setConfirmOpen(true)}
              >
                Restore Checkpoint
              </button>
              <ConfirmAlertDialog
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                returnFocusRef={confirmTriggerRef}
                title="Restore checkpoint?"
                description="This replaces the current workspace state."
                cancelLabel="Cancel"
                confirmLabel="Restore"
                confirmDataAction="confirm-restore-checkpoint"
                onConfirm={() => setConfirmOpen(false)}
              />
            </div>

            <section id="route-zone" ref={routeContainerRef}>
              <h2 id="route-heading" ref={routeHeadingRef} tabIndex={-1}>
                {route === 'general' ? 'General Settings' : 'Appearance'}
              </h2>
              {route !== 'general' ? (
                <button
                  id="route-back-btn"
                  type="button"
                  onClick={() => {
                    viewFocus.markBackNavigation();
                    setRoute('general');
                  }}
                >
                  Back
                </button>
              ) : null}
              <div key={route}>
                {route === 'general' ? (
                  <button
                    id="route-appearance-trigger"
                    type="button"
                    data-route-link="appearance"
                    onClick={() => {
                      viewFocus.captureTrigger();
                      setRoute('appearance');
                    }}
                  >
                    Appearance
                  </button>
                ) : (
                  <button id="detail-action" type="button">Theme Control</button>
                )}
              </div>
            </section>

            <div id="inert-zone">
              <button id="toggle-inert" type="button" onClick={() => setLayerInert((v) => !v)}>
                Toggle Inert
              </button>
              <InertLayer active={layerInert} id="inert-wrap">
                <button id="inside-inert-btn" type="button">Hidden Control</button>
              </InertLayer>
            </div>

            <div id="launchpad-zone" data-app="terminal">
              <button
                id="launchpad-tile-menu"
                type="button"
                className="hi0-launcher__tile-menu"
                aria-haspopup="menu"
                aria-expanded={Boolean(
                  contextMenu &&
                    contextMenu.triggerEl?.classList?.contains('hi0-launcher__tile-menu') &&
                    contextMenu.triggerEl?.closest?.('[data-app]')?.getAttribute('data-app') === 'terminal',
                )}
                onClick={(ev) => {
                  const rect = ev.currentTarget.getBoundingClientRect();
                  setContextMenu({
                    x: Math.round(rect.left),
                    y: Math.round(rect.bottom + 4),
                    triggerEl: ev.currentTarget,
                    ariaLabel: 'Terminal actions',
                    items: [
                      { type: 'item', id: 'open', label: 'Open', onSelect: () => {} },
                      { type: 'item', id: 'pin', label: 'Pin to Dock', onSelect: () => {} },
                    ],
                  });
                }}
              >
                Tile Menu
              </button>
              <SystemContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
            </div>
          </div>
        </MotionConfig>
      </LazyMotion>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<TestHarness />);
`;

  const port = await allocateFreePort();
  const viteServer = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-focus'),
    server: { host: '127.0.0.1', port, strictPort: false },
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    plugins: [
      {
        name: 'dialog-and-focus-transitions-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__focus_harness.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__focus_harness.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.statusCode = 200;
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__focus_harness.tsx') return '/__focus_harness.tsx';
          return null;
        },
        load(id) {
          if (id === '/__focus_harness.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  await viteServer.listen();
  const cdpPort = await allocateFreePort();
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-focus-test-'));
  let chromeProc: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1280,800',
        `http://127.0.0.1:${port}/__focus_harness.html`,
      ],
      { stdio: 'ignore' },
    );

    const wsUrl = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (!res.ok) return '';
          const targets = (await res.json()) as Array<{
            type?: string;
            url?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const page = targets.find(
            (target) => target.type === 'page' && target.url?.includes('__focus_harness.html'),
          );
          return page?.webSocketDebuggerUrl ?? '';
        } catch {
          return '';
        }
      },
      (u) => Boolean(u),
      10_000,
    );
    assert.ok(wsUrl, 'Failed to attach to headless Chrome CDP target');

    cdp = await SimpleCdpClient.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const mounted = await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.getElementById("harness-root"))'),
      Boolean,
      8_000,
    );
    assert.equal(mounted, true, 'Test harness should mount');

    const captureScreenshots = process.env.HI0_CAPTURE_SCREENSHOTS === '1';

    // 1. SurfaceErrorBoundary overlay mode: role="alertdialog", aria-modal="true", labelledby/describedby, Tab trap, Escape dismiss + focus return
    await cdp.eval(`
      const btn = document.getElementById('open-crash-dismissible');
      btn.focus();
      btn.click();
    `);

    const errDialog = await waitFor(
      () =>
        cdp!.eval<{
          exists: boolean;
          ariaModal: string | null;
          titleText: string;
          descText: string;
          activeInside: boolean;
        }>(`(() => {
          const dlg = document.querySelector('[role="alertdialog"]');
          if (!dlg) return { exists: false, ariaModal: null, titleText: '', descText: '', activeInside: false };
          const titleId = dlg.getAttribute('aria-labelledby');
          const descId = dlg.getAttribute('aria-describedby');
          return {
            exists: true,
            ariaModal: dlg.getAttribute('aria-modal'),
            titleText: titleId ? (document.getElementById(titleId)?.textContent ?? '').trim() : '',
            descText: descId ? (document.getElementById(descId)?.textContent ?? '').trim() : '',
            activeInside: dlg.contains(document.activeElement),
          };
        })()`),
      (v) => v.exists && v.activeInside,
    );
    assert.equal(errDialog.exists, true);
    assert.equal(errDialog.ariaModal, 'true');
    assert.ok(errDialog.titleText.length > 0, 'aria-labelledby must resolve to error title');
    assert.ok(errDialog.descText.length > 0, 'aria-describedby must resolve to error hint');
    assert.equal(errDialog.activeInside, true, 'Focus must move inside overlay alertdialog');

    if (captureScreenshots) {
      await cdp.captureScreenshot('/tmp/surface-error-overlay.png');
    }

    // Tab multiple times and verify focus stays trapped inside the alertdialog
    for (let i = 0; i < 6; i++) {
      await cdp.pressKey('Tab');
      const stillInside: boolean = await cdp.eval<boolean>(
        'Boolean(document.querySelector(\'[role="alertdialog"]\')?.contains(document.activeElement))',
      );
      assert.equal(stillInside, true, `Tab step ${i + 1} must stay trapped inside overlay alertdialog`);
    }

    // Press Escape -> closes overlay and restores focus to trigger
    await cdp.pressKey('Escape');
    const afterErrEsc = await waitFor(
      () =>
        cdp!.eval<{ open: boolean; activeId: string }>(`({
          open: Boolean(document.querySelector('[role="alertdialog"]')),
          activeId: document.activeElement?.id ?? '',
        })`),
      (v) => !v.open && v.activeId === 'open-crash-dismissible',
    );
    assert.equal(afterErrEsc.open, false, 'Escape should dismiss dismissible SurfaceErrorBoundary overlay');
    assert.equal(
      afterErrEsc.activeId,
      'open-crash-dismissible',
      'Focus should return to workspace trigger after Escape',
    );

    // 2. ConfirmAlertDialog: role="alertdialog", focus Cancel, Tab trap, Escape closes ONLY confirm (not SETTINGS_MODAL), focus returns
    await cdp.eval(`
      document.getElementById('open-settings-layer').click();
      const trigger = document.getElementById('open-confirm-dialog');
      trigger.focus();
      trigger.click();
    `);

    const confirmState = await waitFor(
      () =>
        cdp!.eval<{
          exists: boolean;
          ariaModal: string | null;
          triggerExpanded: string | null;
          activeText: string;
        }>(`(() => {
          const dlg = document.querySelector('[role="alertdialog"]');
          return {
            exists: Boolean(dlg),
            ariaModal: dlg?.getAttribute('aria-modal') ?? null,
            triggerExpanded: document.getElementById('open-confirm-dialog')?.getAttribute('aria-expanded') ?? null,
            activeText: (document.activeElement?.textContent ?? '').trim(),
          };
        })()`),
      (v) => v.exists && v.activeText === 'Cancel',
    );
    assert.equal(confirmState.exists, true);
    assert.equal(confirmState.ariaModal, 'true');
    assert.equal(confirmState.triggerExpanded, 'true');
    assert.equal(confirmState.activeText, 'Cancel', 'ConfirmAlertDialog must place initial focus on Cancel');

    if (captureScreenshots) {
      await cdp.captureScreenshot('/tmp/confirm-alert-dialog.png');
    }

    // Tab trap across Cancel <-> Restore
    await cdp.pressKey('Tab');
    const secondFocus = await cdp.eval<string>('(document.activeElement?.textContent ?? "").trim()');
    assert.equal(secondFocus, 'Restore');
    await cdp.pressKey('Tab');
    const wrappedFocus = await cdp.eval<string>('(document.activeElement?.textContent ?? "").trim()');
    assert.equal(wrappedFocus, 'Cancel', 'Tab must wrap back to Cancel inside ConfirmAlertDialog');

    // Escape closes ConfirmAlertDialog (SETTINGS_CONFIRM) without closing outer SETTINGS_MODAL layer
    await cdp.pressKey('Escape');
    const afterConfirmEsc = await waitFor(
      () =>
        cdp!.eval<{
          confirmOpen: boolean;
          settingsStillOpen: boolean;
          activeId: string;
          triggerExpanded: string | null;
        }>(`({
          confirmOpen: Boolean(document.querySelector('[role="alertdialog"]')),
          settingsStillOpen: document.getElementById('settings-zone')?.getAttribute('data-open') === 'true',
          activeId: document.activeElement?.id ?? '',
          triggerExpanded: document.getElementById('open-confirm-dialog')?.getAttribute('aria-expanded') ?? null,
        })`),
      (v) => !v.confirmOpen && v.activeId === 'open-confirm-dialog',
    );
    assert.equal(afterConfirmEsc.confirmOpen, false);
    assert.equal(afterConfirmEsc.settingsStillOpen, true, 'Escape must not leak to outer SETTINGS_MODAL');
    assert.equal(afterConfirmEsc.triggerExpanded, 'false');
    assert.equal(
      afterConfirmEsc.activeId,
      'open-confirm-dialog',
      'Focus must return to confirm trigger after Escape',
    );

    // 3. useViewFocusTransition: forward moves focus to heading, back restores focus to remounted row trigger
    await cdp.eval(`
      const rowBtn = document.getElementById('route-appearance-trigger');
      rowBtn.focus();
      rowBtn.click();
    `);
    const forwardActiveId = await waitFor(
      () => cdp!.eval<string>('document.activeElement?.id ?? ""'),
      (id) => id === 'route-heading',
    );
    assert.equal(forwardActiveId, 'route-heading', 'Forward route transition must focus detail heading');

    await cdp.eval(`document.getElementById('route-back-btn').click()`);
    const backActiveId = await waitFor(
      () => cdp!.eval<string>('document.activeElement?.id ?? ""'),
      (id) => id === 'route-appearance-trigger',
    );
    assert.equal(
      backActiveId,
      'route-appearance-trigger',
      'Back navigation must restore focus to the remounted originating row trigger',
    );

    // 4. InertLayer: ejects focus safely and marks subtree inert + aria-hidden
    await cdp.eval(`
      document.getElementById('inside-inert-btn').focus();
      document.getElementById('toggle-inert').click();
    `);
    const inertState = await waitFor(
      () =>
        cdp!.eval<{
          inert: boolean;
          ariaHidden: string | null;
          stillInside: boolean;
        }>(`(() => {
          const wrap = document.getElementById('inert-wrap');
          return {
            inert: Boolean(wrap?.hasAttribute('inert')),
            ariaHidden: wrap?.getAttribute('aria-hidden') ?? null,
            stillInside: Boolean(wrap?.contains(document.activeElement)),
          };
        })()`),
      (v) => v.inert && v.ariaHidden === 'true' && !v.stillInside,
    );
    assert.equal(inertState.inert, true);
    assert.equal(inertState.ariaHidden, 'true');
    assert.equal(inertState.stillInside, false);

    // 5. Launchpad tile menu -> SystemContextMenu restores focus to triggerEl on Escape
    await cdp.eval(`
      const menuBtn = document.getElementById('launchpad-tile-menu');
      menuBtn.focus();
      menuBtn.click();
    `);
    const menuOpenState = await waitFor(
      () =>
        cdp!.eval<{ hasMenu: boolean; expanded: string | null; haspopup: string | null }>(`({
          hasMenu: Boolean(document.querySelector('[role="menu"]')),
          expanded: document.getElementById('launchpad-tile-menu')?.getAttribute('aria-expanded') ?? null,
          haspopup: document.getElementById('launchpad-tile-menu')?.getAttribute('aria-haspopup') ?? null,
        })`),
      (v) => v.hasMenu && v.expanded === 'true',
    );
    assert.equal(menuOpenState.hasMenu, true);
    assert.equal(menuOpenState.haspopup, 'menu');
    assert.equal(menuOpenState.expanded, 'true');

    await cdp.pressKey('Escape');
    const afterMenuEsc = await waitFor(
      () =>
        cdp!.eval<{ hasMenu: boolean; activeId: string; expanded: string | null }>(`({
          hasMenu: Boolean(document.querySelector('[role="menu"]')),
          activeId: document.activeElement?.id ?? '',
          expanded: document.getElementById('launchpad-tile-menu')?.getAttribute('aria-expanded') ?? null,
        })`),
      (v) => !v.hasMenu && v.activeId === 'launchpad-tile-menu',
    );
    assert.equal(afterMenuEsc.hasMenu, false);
    assert.equal(afterMenuEsc.expanded, 'false');
    assert.equal(
      afterMenuEsc.activeId,
      'launchpad-tile-menu',
      'Dismissing Launchpad tile menu must return focus to tile menu button',
    );
  } finally {
    cdp?.close();
    if (chromeProc) {
      chromeProc.kill('SIGKILL');
      await new Promise<void>((res) => chromeProc!.once('exit', () => res()));
    }
    await viteServer.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome profile flush races on temp cleanup
    }
  }
});
