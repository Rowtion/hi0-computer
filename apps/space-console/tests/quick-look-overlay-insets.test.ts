import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createEscapeStack, ESCAPE_LAYER_PRIORITY } from '../src/lib/escape-stack';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return overlapX > 0.5 && overlapY > 0.5;
}

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const playwrightCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    for (const entry of readdirSync(playwrightCache)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ]) {
        const full = join(playwrightCache, entry, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return null;
}

class CdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', (err) => rej(new Error(`CDP WebSocket error: ${String(err)}`)), { once: true });
    });
    return new CdpSession(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: (v) => res(v as T), reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Runtime.evaluate failed',
      );
    }
    return res.result?.value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchHeadlessChrome(chromePath: string) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-ql-insets-chrome-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--no-first-run',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      '--window-size=1280,800',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  const wsUrl = await new Promise<string>((res, rej) => {
    const timeout = setTimeout(() => {
      rej(new Error(`Timed out waiting for headless Chrome DevTools endpoint.\n${stderrBuf}`));
    }, 15_000);
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timeout);
        res(match[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      rej(new Error(`Headless Chrome exited early (code ${String(code)}).\n${stderrBuf}`));
    });
  });

  const debugOrigin = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
  const targets = (await fetch(`${debugOrigin}/json/list`).then((r) => r.json())) as Array<{
    type: string;
    webSocketDebuggerUrl?: string;
  }>;
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected an inspectable page target');

  const cdp = await CdpSession.connect(pageTarget.webSocketDebuggerUrl);

  const cleanup = () => {
    cdp.close();
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };

  return { cdp, cleanup };
}

function buildQuickLookFixtureHtml(): string {
  const generatedTokens = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8').replace(
    /@import\s+["']\.\/tokens\.css["'];?/,
    '',
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const quickLookCss = readFileSync(resolve(consoleRoot, 'src/components/space-quick-look.css'), 'utf8');
  const islandCss = readFileSync(resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'), 'utf8');

  return `<!doctype html>
<html lang="en" data-theme="dark" data-hi0-shell="macos">
  <head>
    <meta charset="utf-8" />
    <style>${generatedTokens}\n${tokensCss}\n${globalCss}\n${consoleCss}\n${quickLookCss}\n${islandCss}</style>
  </head>
  <body>
    <div class="hi0-shell-win-controls" role="group" aria-label="Window controls">
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Minimize"></button>
      <button type="button" class="hi0-shell-win-controls__btn" aria-label="Maximize"></button>
      <button type="button" class="hi0-shell-win-controls__btn hi0-shell-win-controls__btn--close" aria-label="Close"></button>
    </div>

    <div class="hi0-ql-backdrop" role="dialog" aria-label="Quick Look">
      <div class="hi0-overlay-drag-strip" style="z-index: 4321;" aria-hidden="true"></div>
      <button type="button" class="hi0-ql-close" aria-label="Close Quick Look">×</button>
      <div class="hi0-ql-center">
        <div class="hi0-ql-meta-card">
          <div class="hi0-ql-meta-card__name">quarterly-architecture-review.pdf</div>
          <div class="hi0-ql-meta-card__row">
            <span class="hi0-ql-meta-ext">PDF</span>
            <span>2.4 MB</span>
            <span>Updated just now</span>
          </div>
        </div>
        <div class="hi0-ql-stage">
          <div class="hi0-ql-photo" style="width: 720px; height: 480px; background: #1e293b;"></div>
        </div>
      </div>
      <div class="hi0-ql-toolbar" style="transform: translateX(-50%);">
        <button type="button" class="hi0-ql-tool-btn">Download</button>
        <button type="button" class="hi0-ql-tool-btn" data-tone="primary">Open</button>
      </div>
    </div>

    <div class="hi0-di-anchor arc-ui" data-fullscreen-overlay="true" style="display: none; transition: none;">
      <div class="hi0-di-cluster">
        <div class="hi0-di-row">
          <div class="hi0-di-shell" data-hi0-scope="dark-obsidian" style="width: 280px; height: 36px; border-radius: 18px;"></div>
        </div>
      </div>
    </div>

    <div class="hi0-di-toast-tray arc-ui" data-offset="quicklook" style="transition: none;">
      <div class="hi0-di-toast" data-tone="info">
        <span class="hi0-di-toast__dot" data-tone="info"></span>
        <div class="hi0-di-toast__copy">
          <strong class="hi0-di-toast__title">File exported to workspace</strong>
        </div>
      </div>
    </div>
  </body>
</html>`;
}

test('shouldShowAmbientDynamicIsland suppresses non-urgent ambient capsules during Quick Look and preserves open & urgent states', async () => {
  const { AgentActivityDrawer, shouldShowAmbientDynamicIsland } = await import(
    '../src/agent-island/AgentActivityDrawer'
  );

  const base = {
    ambientHidden: false,
    quickLookActive: true,
    open: false,
    needsYouCount: 0,
    hasBlockedDomain: false,
    isBlocked: false,
    isPaused: false,
    isLockedMode: false,
    toastCount: 0,
  };

  // Ambient / embedMode / external MCP / toasts are suppressed during Quick Look
  assert.equal(shouldShowAmbientDynamicIsland(base), false);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, toastCount: 2 }), false);

  // Expanded drawer and all urgent states remain visible during Quick Look
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, open: true }), true);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, needsYouCount: 1 }), true);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, hasBlockedDomain: true }), true);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, isBlocked: true }), true);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, isPaused: true }), true);
  assert.equal(shouldShowAmbientDynamicIsland({ ...base, isLockedMode: true }), true);

  // Component SSR: ambient embedMode capsule does not render during Quick Look
  const suppressedHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      embedMode: true,
      ambientHidden: false,
      fullscreenOverlayActive: true,
      quickLookActive: true,
      open: false,
      onOpenChange: () => undefined,
      controlState: 'AGENT_CONTROL',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onPauseAgent: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.equal(suppressedHtml, '');

  // Component SSR: urgent paused state stays visible during Quick Look
  const urgentHtml = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      embedMode: false,
      ambientHidden: true,
      fullscreenOverlayActive: true,
      quickLookActive: true,
      open: false,
      onOpenChange: () => undefined,
      controlState: 'PAUSED',
      entries: [],
      recentOutputs: [],
      recentClientCount: 0,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onPauseAgent: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(urgentHtml, /class="hi0-di-anchor arc-ui"/);
  assert.match(urgentHtml, /data-fullscreen-overlay="true"/);
});

test('resolveDesktopToastOffset returns quicklook during Quick Look (including over Activity) and yields to higher modals', async () => {
  const { DesktopToastLayer, resolveDesktopToastOffset } = await import(
    '../src/agent-island/DesktopToastLayer'
  );

  const base = {
    settingsOpen: false,
    launcherOpen: false,
    quickLookOpen: false,
    activityFullscreenOpen: false,
    confirmUninstallOpen: false,
    handoffVisible: false,
    folderApprovalVisible: false,
    islandVisible: false,
  };

  assert.equal(resolveDesktopToastOffset({ ...base, quickLookOpen: true }), 'quicklook');
  assert.equal(
    resolveDesktopToastOffset({ ...base, quickLookOpen: true, activityFullscreenOpen: true }),
    'quicklook',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, quickLookOpen: true, islandVisible: true }),
    'quicklook',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, quickLookOpen: true, settingsOpen: true }),
    'none',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, quickLookOpen: true, launcherOpen: true }),
    'none',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, quickLookOpen: true, confirmUninstallOpen: true }),
    'none',
  );
  assert.equal(resolveDesktopToastOffset({ ...base, activityFullscreenOpen: true }), 'none');
  assert.equal(resolveDesktopToastOffset({ ...base, handoffVisible: true }), 'handoff');
  assert.equal(resolveDesktopToastOffset({ ...base, islandVisible: true }), 'island');

  const html = renderToStaticMarkup(
    React.createElement(DesktopToastLayer, {
      topBarOffset: 'quicklook',
      toasts: [{ id: 'ql-1', title: 'Saved copy', tone: 'success' }],
      onDismissToast: () => undefined,
    }),
  );
  assert.match(html, /class="hi0-di-toast-tray arc-ui"[^>]*data-offset="quicklook"/);
});

test('Escape stack dismisses expanded Dynamic Island drawer before Quick Look', () => {
  const target = new EventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  let unregisterDrawer: (() => void) | null = null;
  let unregisterQuickLook: (() => void) | null = null;

  unregisterQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    dismissed.push('quick-look');
    unregisterQuickLook?.();
  });
  unregisterDrawer = stack.register(ESCAPE_LAYER_PRIORITY.AGENT_ACTIVITY_DRAWER, () => {
    dismissed.push('drawer');
    unregisterDrawer?.();
  });

  const makeEscapeEvent = () => {
    const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
    Object.defineProperty(ev, 'key', { value: 'Escape' });
    return ev;
  };

  target.dispatchEvent(makeEscapeEvent());
  assert.deepEqual(dismissed, ['drawer']);

  target.dispatchEvent(makeEscapeEvent());
  assert.deepEqual(dismissed, ['drawer', 'quick-look']);
});

test('Quick Look overlay insets, urgent Dynamic Island clearance, and quicklook toast tray have zero pixel overlap across macOS, Windows, web, fullscreen, and narrow viewports', async (t) => {
  const chromePath = findChromiumBinary();
  if (!chromePath) {
    t.skip('No headless Chromium/Chrome binary available in this environment');
    return;
  }

  const html = buildQuickLookFixtureHtml();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/`;

  const { cdp, cleanup } = await launchHeadlessChrome(chromePath);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url });
    await cdp.evaluate(`new Promise((r) => {
      if (document.readyState === 'complete') r(true);
      else window.addEventListener('load', () => r(true), { once: true });
    })`);

    const readLayout = async () =>
      cdp.evaluate<{
        dragStrip: Rect;
        winControls: Rect;
        closeBtn: Rect;
        metaCard: Rect;
        stage: Rect;
        toolbar: Rect;
        diAnchor: Rect;
        toastTray: Rect;
        metaTopHitClass: string;
        closeHitClass: string;
      }>(`(() => {
        const toRect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        const metaCardEl = document.querySelector('.hi0-ql-meta-card');
        const closeBtnEl = document.querySelector('.hi0-ql-close');
        const metaRect = metaCardEl.getBoundingClientRect();
        const closeRect = closeBtnEl.getBoundingClientRect();
        const metaTopHit = document.elementFromPoint(metaRect.left + metaRect.width / 2, metaRect.top + 2);
        const closeHit = document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2);
        return {
          dragStrip: toRect(document.querySelector('.hi0-overlay-drag-strip')),
          winControls: toRect(document.querySelector('.hi0-shell-win-controls')),
          closeBtn: toRect(closeBtnEl),
          metaCard: toRect(metaCardEl),
          stage: toRect(document.querySelector('.hi0-ql-stage')),
          toolbar: toRect(document.querySelector('.hi0-ql-toolbar')),
          diAnchor: toRect(document.querySelector('.hi0-di-anchor')),
          toastTray: toRect(document.querySelector('.hi0-di-toast-tray')),
          metaTopHitClass: metaTopHit ? String(metaTopHit.className) : '',
          closeHitClass: closeHit ? String(closeHit.className) : '',
        };
      })()`);

    // 1. macOS desktop: meta card clears 36px drag strip (>= 44px), clicks never hit drag strip, toast clears close & meta card
    const mac = await readLayout();
    assert.ok(mac.metaCard.top >= 44, `macOS metaCard.top (${mac.metaCard.top}) must be >= 44px`);
    assert.equal(rectsOverlap(mac.metaCard, mac.dragStrip), false, 'macOS metaCard must not overlap dragStrip');
    assert.equal(rectsOverlap(mac.toastTray, mac.closeBtn), false, 'macOS toastTray must not overlap closeBtn');
    assert.equal(rectsOverlap(mac.toastTray, mac.metaCard), false, 'macOS toastTray must not overlap metaCard');
    assert.equal(rectsOverlap(mac.toastTray, mac.dragStrip), false, 'macOS toastTray must not overlap dragStrip');
    assert.doesNotMatch(mac.metaTopHitClass, /hi0-overlay-drag-strip/, 'Clicking top edge of metaCard must not hit dragStrip');
    assert.match(mac.closeHitClass, /hi0-ql-close/, 'Clicking close button must hit .hi0-ql-close');

    // 2. macOS desktop with urgent collapsed Dynamic Island pill
    await cdp.evaluate(`(() => {
      document.documentElement.dataset.hi0QlIsland = 'visible';
      document.querySelector('.hi0-di-anchor').style.display = 'flex';
    })()`);
    const macUrgent = await readLayout();
    assert.equal(rectsOverlap(macUrgent.metaCard, macUrgent.diAnchor), false, 'macOS urgent island must not overlap metaCard');
    assert.ok(
      macUrgent.metaCard.top >= macUrgent.diAnchor.bottom + 10,
      `macOS metaCard.top (${macUrgent.metaCard.top}) must clear urgent island bottom (${macUrgent.diAnchor.bottom})`,
    );
    assert.equal(rectsOverlap(macUrgent.toastTray, macUrgent.diAnchor), false, 'macOS toastTray must not overlap urgent island');
    assert.equal(rectsOverlap(macUrgent.toastTray, macUrgent.metaCard), false, 'macOS toastTray must not overlap shifted metaCard');

    // 3. Windows desktop (no urgent island)
    await cdp.evaluate(`(() => {
      delete document.documentElement.dataset.hi0QlIsland;
      document.documentElement.dataset.hi0Shell = 'windows';
      document.querySelector('.hi0-di-anchor').style.display = 'none';
    })()`);
    const win = await readLayout();
    assert.ok(win.metaCard.top >= 52, `Windows metaCard.top (${win.metaCard.top}) must be >= 52px (36 + 16)`);
    assert.ok(win.closeBtn.top >= 44, `Windows closeBtn.top (${win.closeBtn.top}) must be >= 44px`);
    assert.equal(rectsOverlap(win.metaCard, win.dragStrip), false, 'Windows metaCard must not overlap dragStrip');
    assert.equal(rectsOverlap(win.metaCard, win.winControls), false, 'Windows metaCard must not overlap winControls');
    assert.equal(rectsOverlap(win.closeBtn, win.winControls), false, 'Windows closeBtn must not overlap winControls');
    assert.equal(rectsOverlap(win.toastTray, win.winControls), false, 'Windows toastTray must not overlap winControls');
    assert.equal(rectsOverlap(win.toastTray, win.closeBtn), false, 'Windows toastTray must not overlap closeBtn');
    assert.equal(rectsOverlap(win.toastTray, win.metaCard), false, 'Windows toastTray must not overlap metaCard');

    // 4. Windows desktop with urgent collapsed Dynamic Island pill
    await cdp.evaluate(`(() => {
      document.documentElement.dataset.hi0QlIsland = 'visible';
      document.querySelector('.hi0-di-anchor').style.display = 'flex';
    })()`);
    const winUrgent = await readLayout();
    assert.equal(rectsOverlap(winUrgent.metaCard, winUrgent.diAnchor), false, 'Windows urgent island must not overlap metaCard');
    assert.ok(
      winUrgent.metaCard.top >= winUrgent.diAnchor.bottom + 10,
      `Windows metaCard.top (${winUrgent.metaCard.top}) must clear urgent island bottom (${winUrgent.diAnchor.bottom})`,
    );
    assert.equal(rectsOverlap(winUrgent.toastTray, winUrgent.diAnchor), false, 'Windows toastTray must not overlap urgent island');
    assert.equal(rectsOverlap(winUrgent.toastTray, winUrgent.winControls), false, 'Windows toastTray must not overlap winControls');

    // 5. Variable-height NeedsYouTray card with --hi0-ql-island-measured-inset
    await cdp.evaluate(`(() => {
      const shell = document.querySelector('.hi0-di-shell');
      shell.style.height = '180px';
      const rect = shell.getBoundingClientRect();
      document.documentElement.style.setProperty('--hi0-ql-island-measured-inset', Math.ceil(rect.bottom + 12) + 'px');
    })()`);
    const winNeedsYou = await readLayout();
    assert.equal(rectsOverlap(winNeedsYou.metaCard, winNeedsYou.diAnchor), false, 'Tall NeedsYouTray must not overlap metaCard');
    assert.ok(
      winNeedsYou.metaCard.top >= winNeedsYou.diAnchor.bottom + 10,
      `metaCard.top (${winNeedsYou.metaCard.top}) must clear tall NeedsYouTray bottom (${winNeedsYou.diAnchor.bottom})`,
    );

    // 6. Native fullscreen & web mode keep compact 28px top padding
    await cdp.evaluate(`(() => {
      delete document.documentElement.dataset.hi0QlIsland;
      document.documentElement.style.removeProperty('--hi0-ql-island-measured-inset');
      document.querySelector('.hi0-di-anchor').style.display = 'none';
      document.querySelector('.hi0-di-shell').style.height = '36px';
      document.documentElement.dataset.hi0Shell = 'macos';
      document.documentElement.dataset.hi0Fullscreen = 'true';
    })()`);
    const macFullscreen = await readLayout();
    assert.equal(Math.round(macFullscreen.metaCard.top), 28, 'macOS fullscreen must keep compact 28px top inset');

    await cdp.evaluate(`(() => {
      delete document.documentElement.dataset.hi0Shell;
      delete document.documentElement.dataset.hi0Fullscreen;
    })()`);
    const webMode = await readLayout();
    assert.equal(Math.round(webMode.metaCard.top), 28, 'Web mode must keep compact 28px top inset');

    // 7. Narrow viewport (640x640, Windows): toast moves to bottom-right above toolbar with zero overlap
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 640,
      height: 640,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evaluate(`(() => {
      document.documentElement.dataset.hi0Shell = 'windows';
      document.documentElement.dataset.hi0QlIsland = 'visible';
      document.querySelector('.hi0-di-anchor').style.display = 'flex';
    })()`);
    const narrow = await readLayout();
    assert.equal(rectsOverlap(narrow.toastTray, narrow.winControls), false, 'Narrow toastTray must not overlap winControls');
    assert.equal(rectsOverlap(narrow.toastTray, narrow.closeBtn), false, 'Narrow toastTray must not overlap closeBtn');
    assert.equal(rectsOverlap(narrow.toastTray, narrow.metaCard), false, 'Narrow toastTray must not overlap metaCard');
    assert.equal(rectsOverlap(narrow.toastTray, narrow.diAnchor), false, 'Narrow toastTray must not overlap diAnchor');
    assert.equal(rectsOverlap(narrow.toastTray, narrow.toolbar), false, 'Narrow toastTray must not overlap toolbar');
  } finally {
    cleanup();
    server.close();
  }
});
