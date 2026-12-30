import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEscapeStack, ESCAPE_LAYER_PRIORITY } from '../src/lib/escape-stack';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('ArtifactWorkbenchOverlay routes iframe Escape through dispatchEscape and registers ArtifactLanShareDialog at DIALOG_MODAL', () => {
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const shareDialogSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactLanShareDialog.tsx'),
    'utf8',
  );
  const hostSessionSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/useArtifactHostSession.ts'),
    'utf8',
  );
  const dialogCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/dialog/dialog.module.css'),
    'utf8',
  );

  // ArtifactWorkbenchOverlay routes onEscapeFromIframe through dispatchEscape
  assert.match(workbenchSrc, /import\s*\{[^}]*\bdispatchEscape\b[^}]*\}\s*from\s*['"]\.\.\/lib\/escape-stack['"]/);
  assert.match(workbenchSrc, /const\s+handleEscapeFromIframe\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*dispatchEscape\(\);\s*\},\s*\[\]\);/);
  assert.match(workbenchSrc, /onEscapeFromIframe:\s*handleEscapeFromIframe/);
  assert.doesNotMatch(workbenchSrc, /handleEscapeRequest/);

  // Existing single step-down handler in useEscapeLayer remains intact
  assert.match(
    workbenchSrc,
    /useEscapeLayer\(\s*true,\s*ESCAPE_LAYER_PRIORITY\.ARTIFACT_WORKBENCH,[\s\S]*?if\s*\(session\.annotateMode\)\s*\{\s*session\.setAnnotateMode\(false\);\s*return true;\s*\}[\s\S]*?if\s*\(session\.inspectorOpen\)\s*\{\s*session\.setInspectorOpen\(false\);\s*return true;\s*\}[\s\S]*?onClose\(\);\s*return true;/,
  );

  // ArtifactLanShareDialog registers in escape-stack at DIALOG_MODAL (5000) and keeps Radix Dialog intact
  assert.match(
    shareDialogSrc,
    /useEscapeLayer\(\s*open,\s*ESCAPE_LAYER_PRIORITY\.DIALOG_MODAL,\s*\(\)\s*=>\s*\{\s*onOpenChange\(false\);\s*return true;\s*\},?\s*\)/,
  );
  assert.match(shareDialogSrc, /<Dialog\s+open=\{open\}\s+onOpenChange=\{onOpenChange\}>/);
  assert.match(dialogCss, /--z-dialog,\s*5000/);

  // useArtifactHostSession preserves frameWin source verification before forwarding hi0-quicklook-escape
  assert.match(hostSessionSrc, /if\s*\(!frameWin\s*\|\|\s*ev\.source\s*!==\s*frameWin\)\s*return;/);
  assert.match(
    hostSessionSrc,
    /if\s*\(data\.type\s*===\s*'hi0-quicklook-escape'\)\s*\{\s*onEscapeFromIframe\?\.\(\);\s*return;\s*\}/,
  );
});

test('Iframe hi0-quicklook-escape dismisses higher overlays (popover, drawer, Settings, share dialog) before mutating workbench state', () => {
  const stack = createEscapeStack(null);
  const events: string[] = [];

  const session = {
    annotateMode: true,
    inspectorOpen: true,
    lanDialogOpen: false,
    workbenchOpen: true,
  };

  let toolbarPopoverOpen = true;
  let companionDrawerOpen = true;
  let settingsModalOpen = true;

  // Register ArtifactWorkbenchOverlay step-down layer (4245)
  const unsubWorkbench = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    if (session.annotateMode) {
      session.annotateMode = false;
      events.push('workbench:exit-annotate');
      return true;
    }
    if (session.inspectorOpen) {
      session.inspectorOpen = false;
      events.push('workbench:close-inspector');
      return true;
    }
    session.workbenchOpen = false;
    events.push('workbench:close');
    unsubWorkbench();
    return true;
  });

  // Register higher overlays matching production priorities
  const unsubToolbarPopover = stack.register(ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2, () => {
    toolbarPopoverOpen = false;
    events.push('toolbar-popover:close');
    unsubToolbarPopover();
    return true;
  });
  const unsubCompanionDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    companionDrawerOpen = false;
    events.push('companion-drawer:close');
    unsubCompanionDrawer();
    return true;
  });
  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    settingsModalOpen = false;
    events.push('settings-modal:close');
    unsubSettings();
    return true;
  });

  // Simulate iframe posting hi0-quicklook-escape -> onEscapeFromIframe -> dispatchEscape()
  const postIframeEscape = () => stack.dispatch();

  // 1. SettingsModal (4450) dismisses first; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(settingsModalOpen, false);
  assert.equal(companionDrawerOpen, true);
  assert.equal(toolbarPopoverOpen, true);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 2. RightCompanionDrawer (4380) dismisses next; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(companionDrawerOpen, false);
  assert.equal(toolbarPopoverOpen, true);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 3. Toolbar popover (4250) dismisses next; workbench annotate/inspector stay intact
  assert.equal(postIframeEscape(), true);
  assert.equal(toolbarPopoverOpen, false);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 4. Open ArtifactLanShareDialog (5000): iframe Escape closes only share dialog
  session.lanDialogOpen = true;
  const unsubShareDialog = stack.register(ESCAPE_LAYER_PRIORITY.DIALOG_MODAL, () => {
    session.lanDialogOpen = false;
    events.push('share-dialog:close');
    unsubShareDialog();
    return true;
  });

  assert.equal(postIframeEscape(), true);
  assert.equal(session.lanDialogOpen, false);
  assert.equal(session.annotateMode, true);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  // 5. With no higher overlay open, iframe Escape steps down annotateMode -> inspectorOpen -> close
  assert.equal(postIframeEscape(), true);
  assert.equal(session.annotateMode, false);
  assert.equal(session.inspectorOpen, true);
  assert.equal(session.workbenchOpen, true);

  assert.equal(postIframeEscape(), true);
  assert.equal(session.inspectorOpen, false);
  assert.equal(session.workbenchOpen, true);

  assert.equal(postIframeEscape(), true);
  assert.equal(session.workbenchOpen, false);

  assert.deepEqual(events, [
    'settings-modal:close',
    'companion-drawer:close',
    'toolbar-popover:close',
    'share-dialog:close',
    'workbench:exit-annotate',
    'workbench:close-inspector',
    'workbench:close',
  ]);
});

test('ArtifactWorkbenchOverlay constrains inner viewport stage and preserves compact layout and overlay inspector', () => {
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const shellCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-shell.css'),
    'utf8',
  );

  // Inner viewport wrapper sets data-constrained and inline width when session.viewport !== 'full'
  assert.match(
    workbenchSrc,
    /<div\s+className="hi0-art-viewport-frame-wrap"\s+data-constrained=\{session\.viewport !== 'full' \? 'true' : 'false'\}\s+style=\{\s*session\.viewport !== 'full'\s*\?\s*\{\s*width:\s*`\$\{session\.viewport\}px`\s*\}\s*:\s*undefined\s*\}\s*>/,
  );

  // shellMaxWidth keeps isCompactLayout sizing and removes viewport preset branches
  assert.match(
    workbenchSrc,
    /const\s+shellMaxWidth\s*=\s*isCompactLayout\s*\?[\s\S]*?:\s*1240;/,
  );
  assert.doesNotMatch(workbenchSrc, /session\.viewport\s*===\s*(400|768|1280)/);

  // Inspector drawer continues to open in overlay mode when a viewport preset is active
  assert.match(
    workbenchSrc,
    /const\s+useOverlayInspector\s*=\s*bodyWidth\s*<\s*1180\s*\|\|\s*session\.viewport\s*!==\s*'full';/,
  );

  // CSS rules for non-shrinking constrained frame, left-aligned overflow scrolling, and reduced motion
  assert.match(
    shellCss,
    /\.hi0-art-viewport-canvas\s*\{[^}]*justify-content:\s*flex-start;/,
  );
  assert.match(
    shellCss,
    /\.hi0-art-viewport-frame-wrap\[data-constrained="true"\]\s*\{[^}]*flex-shrink:\s*0;[^}]*max-width:\s*none;/,
  );
  assert.match(
    shellCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.hi0-art-viewport-frame-wrap\s*\{\s*transition:\s*none;\s*\}/,
  );
});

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

  async pressKey(key: 'Enter' | 'Escape'): Promise<void> {
    const keyCode = key === 'Escape' ? 27 : 13;
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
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

test('ArtifactWorkbenchOverlay constrains inner viewport presets without altering SystemWindow geometry in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chromium/Chrome binary available for viewport stage test');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { ArtifactWorkbenchOverlay } from '/src/artifacts/ArtifactWorkbenchOverlay.tsx';

setLocale('en');

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  if (url.includes('/api/artifacts/')) {
    if (url.includes('/lan-share')) {
      return new Response(JSON.stringify({ ok: true, shared: false, urls: [], primaryUrl: null }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/public-share')) {
      return new Response(JSON.stringify({ ok: true, shared: false, url: null, slug: '', suggestedSlug: 'demo', endpoint: '' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        artifact: {
          id: 'art-vp-1',
          title: 'Responsive Dashboard Demo',
          description: 'Viewport preset test artifact',
          pinned: false,
          updatedAt: Date.now(),
          latestVersion: 1,
          previewUrl: 'about:blank',
        },
        version: { n: 1, capabilities: {} },
        versions: [{ n: 1, label: 'Initial', createdAt: Date.now() }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  return origFetch(input, init);
};

function Harness() {
  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider initialLocale="en">
        <ArtifactWorkbenchOverlay
          open
          artifactId="art-vp-1"
          initialTitle="Responsive Dashboard Demo"
          initialPreviewUrl="about:blank"
          onClose={() => {}}
        />
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-workbench-viewport-',
    plugins: [
      {
        name: 'workbench-viewport-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__workbench_viewport.html') {
              const rawHtml =
                '<!doctype html><html><head><meta charset="utf-8"><title>Workbench Viewport Harness</title></head><body><div id="root"></div><script type="module" src="/__workbench_viewport.tsx"></script></body></html>';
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
          if (id === '/__workbench_viewport.tsx') return '/__workbench_viewport.tsx';
          return null;
        },
        load(id) {
          if (id === '/__workbench_viewport.tsx') return harnessCode;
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
      windowSize: '1440,900',
      prefix: 'hi0-workbench-viewport-',
    });
    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // Disable CSS transitions via prefers-reduced-motion so width assertions are deterministic and instant
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await cdp.send('Page.navigate', { url: `${vite.baseUrl}/__workbench_viewport.html` });

    type StageMetrics = {
      winRect: { left: number; top: number; width: number; height: number };
      canvasRect: { left: number; right: number; width: number };
      canvasScrollWidth: number;
      canvasClientWidth: number;
      canvasScrollLeft: number;
      wrapConstrained: string | null;
      wrapStyleWidth: string;
      wrapRect: { left: number; right: number; width: number };
      iframeWidth: number;
      transitionProperty: string;
    };

    const readMetrics = () =>
      cdp!.eval<StageMetrics | null>(`(() => {
        const win = document.querySelector('[data-artifact-workbench="true"]');
        const canvas = document.querySelector('.hi0-art-viewport-canvas');
        const wrap = document.querySelector('.hi0-art-viewport-frame-wrap');
        const iframe = document.querySelector('.hi0-art-workbench-iframe');
        if (!win || !canvas || !wrap || !iframe) return null;
        const wr = win.getBoundingClientRect();
        const cr = canvas.getBoundingClientRect();
        const fr = wrap.getBoundingClientRect();
        const ir = iframe.getBoundingClientRect();
        return {
          winRect: { left: Math.round(wr.left), top: Math.round(wr.top), width: Math.round(wr.width), height: Math.round(wr.height) },
          canvasRect: { left: Math.round(cr.left), right: Math.round(cr.right), width: Math.round(cr.width) },
          canvasScrollWidth: canvas.scrollWidth,
          canvasClientWidth: canvas.clientWidth,
          canvasScrollLeft: canvas.scrollLeft,
          wrapConstrained: wrap.getAttribute('data-constrained'),
          wrapStyleWidth: wrap.style.width,
          wrapRect: { left: Math.round(fr.left), right: Math.round(fr.right), width: Math.round(fr.width) },
          iframeWidth: Math.round(ir.width),
          transitionProperty: getComputedStyle(wrap).transitionProperty,
        };
      })()`);

    const selectViewport = async (labelPattern: string) => {
      await cdp!.eval(`document.querySelector('.hi0-art-menu-trigger')?.focus()`);
      await cdp!.pressKey('Enter');
      await waitFor(
        () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-art-menu-popover'))`),
        Boolean,
      );
      await cdp!.eval(`(() => {
        const re = new RegExp(${JSON.stringify(labelPattern)}, 'i');
        const items = Array.from(document.querySelectorAll('.hi0-art-menu-popover [role="menuitemradio"]'));
        const target = items.find((el) => re.test(el.textContent || ''));
        if (!target) throw new Error('Viewport menu item not found for ' + ${JSON.stringify(labelPattern)});
        target.click();
      })()`);
    };

    const initial = await waitFor(readMetrics, (m) => Boolean(m && m.canvasRect.width > 0), 15_000);
    assert.ok(initial, 'Workbench stage metrics should be available');
    assert.equal(initial.wrapConstrained, 'false');
    assert.equal(initial.wrapStyleWidth, '');
    assert.equal(initial.wrapRect.width, initial.canvasRect.width, 'Full mode must fill 100% of canvas width');
    assert.equal(initial.transitionProperty, 'none', 'prefers-reduced-motion: reduce must disable frame width transition');
    const initialWinRect = initial.winRect;

    // Mobile (400px): centered, constrained, window geometry unchanged
    await selectViewport('mobile');
    const mobile = await waitFor(readMetrics, (m) => m?.wrapStyleWidth === '400px');
    assert.ok(mobile);
    assert.equal(mobile.wrapConstrained, 'true');
    assert.equal(mobile.wrapRect.width, 400);
    assert.ok(mobile.iframeWidth >= 398 && mobile.iframeWidth <= 400, `Expected mobile iframe ~400px, got ${mobile.iframeWidth}`);
    const mobileLeftGap = mobile.wrapRect.left - mobile.canvasRect.left;
    const mobileRightGap = mobile.canvasRect.right - mobile.wrapRect.right;
    assert.ok(Math.abs(mobileLeftGap - mobileRightGap) <= 2, `Mobile frame must be centered (left=${mobileLeftGap}, right=${mobileRightGap})`);
    assert.deepEqual(mobile.winRect, initialWinRect, 'SystemWindow rect must not change when switching to Mobile');

    // Tablet (768px): centered, constrained, window geometry unchanged
    await selectViewport('tablet');
    const tablet = await waitFor(readMetrics, (m) => m?.wrapStyleWidth === '768px');
    assert.ok(tablet);
    assert.equal(tablet.wrapConstrained, 'true');
    assert.equal(tablet.wrapRect.width, 768);
    assert.ok(tablet.iframeWidth >= 766 && tablet.iframeWidth <= 768, `Expected tablet iframe ~768px, got ${tablet.iframeWidth}`);
    const tabletLeftGap = tablet.wrapRect.left - tablet.canvasRect.left;
    const tabletRightGap = tablet.canvasRect.right - tablet.wrapRect.right;
    assert.ok(Math.abs(tabletLeftGap - tabletRightGap) <= 2, `Tablet frame must be centered (left=${tabletLeftGap}, right=${tabletRightGap})`);
    assert.deepEqual(tablet.winRect, initialWinRect, 'SystemWindow rect must not change when switching to Tablet');

    // Desktop (1280px) inside 1120px SystemWindow: true 1280px width, horizontal scroll, no left-edge clipping
    await selectViewport('desktop');
    const desktop = await waitFor(readMetrics, (m) => m?.wrapStyleWidth === '1280px');
    assert.ok(desktop);
    assert.equal(desktop.wrapConstrained, 'true');
    assert.equal(desktop.wrapRect.width, 1280, 'Desktop preset must render at true 1280px without clamping');
    assert.ok(desktop.iframeWidth >= 1278 && desktop.iframeWidth <= 1280, `Expected desktop iframe ~1280px, got ${desktop.iframeWidth}`);
    assert.ok(desktop.canvasClientWidth < 1280, 'Default workbench window should be narrower than 1280px');
    assert.ok(desktop.canvasScrollWidth >= 1280, `Canvas scrollWidth (${desktop.canvasScrollWidth}) must accommodate 1280px frame`);
    assert.ok(desktop.wrapRect.left >= desktop.canvasRect.left - 1, `Desktop frame left edge (${desktop.wrapRect.left}) must not clip past canvas left (${desktop.canvasRect.left})`);
    assert.deepEqual(desktop.winRect, initialWinRect, 'SystemWindow rect must not change when switching to Desktop');

    // Verify horizontal scrolling works cleanly
    const scrolledLeft = await cdp.eval<number>(`(() => {
      const canvas = document.querySelector('.hi0-art-viewport-canvas');
      canvas.scrollLeft = 120;
      return canvas.scrollLeft;
    })()`);
    assert.ok(scrolledLeft > 0, 'Canvas must scroll horizontally when 1280px frame exceeds window width');

    // Full: clears data-constrained and inline width, fills 100% of canvas
    await selectViewport('full');
    const backToFull = await waitFor(readMetrics, (m) => m?.wrapConstrained === 'false');
    assert.ok(backToFull);
    assert.equal(backToFull.wrapStyleWidth, '');
    assert.equal(backToFull.wrapRect.width, backToFull.canvasRect.width, 'Returning to Full must fill 100% of canvas');
    assert.deepEqual(backToFull.winRect, initialWinRect, 'SystemWindow rect must not change when returning to Full');
  } finally {
    cdp?.close();
    chrome?.cleanup();
    await vite.close();
  }
});
