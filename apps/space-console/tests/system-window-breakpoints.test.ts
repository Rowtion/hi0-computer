import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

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

function extractSystemWindowMinWidth(relPath: string): number {
  const src = readFileSync(resolve(consoleRoot, relPath), 'utf8');
  const syswinIdx = src.indexOf('<SystemWindow');
  assert.notEqual(syswinIdx, -1, `${relPath} must render <SystemWindow>`);
  const closeIdx = src.indexOf('</SystemWindow>', syswinIdx);
  const block = src.slice(syswinIdx, closeIdx === -1 ? syswinIdx + 2000 : closeIdx);
  const match = block.match(/\bminWidth=\{(\d+)\}/);
  assert.ok(match, `${relPath} must pass numeric minWidth={...} to <SystemWindow>`);
  return Number(match[1]);
}

function extractCssTokenNumber(css: string, tokenName: string): number {
  const escaped = tokenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*:\\s*(\\d+)\\s*;`));
  assert.ok(match, `tokens.css must define numeric ${tokenName}`);
  return Number(match[1]);
}

function extractContainerMaxWidth(css: string, selectorSnippet: string): number {
  const headerRe = /@container\s+hi0-syswin\s*\(max-width:\s*(\d+)px\)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(css)) !== null) {
    const startIdx = match.index + match[0].length;
    let depth = 1;
    let idx = startIdx;
    while (idx < css.length && depth > 0) {
      if (css[idx] === '{') depth += 1;
      else if (css[idx] === '}') depth -= 1;
      idx += 1;
    }
    const blockBody = css.slice(startIdx, idx - 1);
    if (blockBody.includes(selectorSnippet)) {
      return Number(match[1]);
    }
  }
  assert.fail(
    `Expected @container hi0-syswin (max-width: Npx) block containing ${selectorSnippet}`,
  );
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

  async pressKey(key: 'Enter' | 'Escape'): Promise<void> {
    const keyCode = key === 'Enter' ? 13 : 27;
    await this.send('Input.dispatchKeyEvent', {
      type: key === 'Enter' ? 'keyDown' : 'rawKeyDown',
      key,
      code: key,
      text: key === 'Enter' ? '\r' : undefined,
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
      // ignore close errors
    }
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (predicate(lastValue)) return lastValue;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out; last value = ${JSON.stringify(lastValue)}`);
}

test('Every SystemWindow consumer minWidth sits strictly below its compact breakpoint', async () => {
  const { COMPACT_HEADER_BREAKPOINT } = await import('../src/components/SystemWindow');
  assert.equal(COMPACT_HEADER_BREAKPOINT, 680);

  const syswinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');
  const artifactShellCss = readFileSync(resolve(consoleRoot, 'src/artifacts/artifact-shell.css'), 'utf8');
  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  const workbenchTsx = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );

  // Preserve desktop minWidth floors
  const settingsMin = extractSystemWindowMinWidth('src/settings/SettingsModal.tsx');
  const activityMin = extractSystemWindowMinWidth('src/native-apps/NativeAppManager.tsx');
  const workbenchMin = extractSystemWindowMinWidth('src/artifacts/ArtifactWorkbenchOverlay.tsx');
  const artLibMin = extractSystemWindowMinWidth('src/artifacts/ArtifactsLibraryWindow.tsx');
  const quickLookMin = extractSystemWindowMinWidth('src/components/SpaceQuickLookOverlay.tsx');

  assert.equal(settingsMin, 480);
  assert.equal(activityMin, 580);
  assert.equal(workbenchMin, 600);
  assert.equal(artLibMin, 620);
  assert.equal(quickLookMin, 640);

  // Shared titlebar & consumer compact container breakpoints sit strictly above minWidth floors
  const syswinBarCompactBp = extractContainerMaxWidth(syswinCss, '.hi0-syswin__bar');
  const syswinCenterHideBp = extractContainerMaxWidth(syswinCss, '.hi0-syswin__center');
  const workbenchCompactBp = extractContainerMaxWidth(
    artifactShellCss,
    '.hi0-art-workbench-mode-btn',
  );
  const artLibCompactBp = extractContainerMaxWidth(artLibCss, '.hi0-artlib-search');
  const proxyAuthGridBp = extractContainerMaxWidth(settingsCss, '.hi0-macset__proxy-auth-grid');

  assert.equal(syswinBarCompactBp, 680);
  assert.equal(workbenchCompactBp, 680);
  assert.equal(artLibCompactBp, 680);
  assert.equal(syswinCenterHideBp, 660);
  assert.equal(proxyAuthGridBp, 520);

  assert.ok(activityMin < COMPACT_HEADER_BREAKPOINT, 'NativeAppManager minWidth must be < compact breakpoint');
  assert.ok(workbenchMin < COMPACT_HEADER_BREAKPOINT, 'ArtifactWorkbenchOverlay minWidth must be < compact breakpoint');
  assert.ok(workbenchMin < workbenchCompactBp, 'ArtifactWorkbenchOverlay minWidth must be < CSS compact breakpoint');
  assert.ok(artLibMin < artLibCompactBp, 'ArtifactsLibraryWindow minWidth must be < CSS compact breakpoint');
  assert.ok(quickLookMin < syswinCenterHideBp, 'SpaceQuickLookOverlay minWidth must be < center-hide breakpoint');
  assert.ok(settingsMin < proxyAuthGridBp, 'SettingsModal minWidth must be < proxy-auth-grid breakpoint');

  // WorkbenchToolbarActions reads shared COMPACT_HEADER_BREAKPOINT instead of hardcoded 560
  assert.match(workbenchTsx, /windowWidth\s*<\s*COMPACT_HEADER_BREAKPOINT/);
  assert.doesNotMatch(workbenchTsx, /windowWidth\s*<\s*560\b/);
});

test('Overflow menu uses --z-overlay-popover-portal above subtitles, voice pill, dialogs, and toasts, and settings-macos.css avoids viewport width media queries', () => {
  const syswinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');

  // Overflow menu matches .hi0-syswin__menu on --z-overlay-popover-portal (6100)
  assert.match(
    syswinCss,
    /\.hi0-syswin__overflow-menu\s*\{[^}]*z-index:\s*var\(--z-overlay-popover-portal,\s*6100\);/,
  );
  assert.doesNotMatch(syswinCss, /--z-popover/);

  const zPortal = extractCssTokenNumber(tokensCss, '--z-overlay-popover-portal');
  const zSubtitlesScrim = extractCssTokenNumber(tokensCss, '--z-overlay-subtitles-scrim');
  const zSubtitles = extractCssTokenNumber(tokensCss, '--z-overlay-subtitles');
  const zVoicePill = extractCssTokenNumber(tokensCss, '--z-overlay-voice-pill');
  const zDialog = extractCssTokenNumber(tokensCss, '--z-dialog');
  const zToast = extractCssTokenNumber(tokensCss, '--z-toast');

  assert.equal(zPortal, 6100);
  assert.ok(zPortal > zSubtitlesScrim, 'popover portal must render above subtitles scrim');
  assert.ok(zPortal > zSubtitles, 'popover portal must render above subtitles');
  assert.ok(zPortal > zVoicePill, 'popover portal must render above voice pill');
  assert.ok(zPortal > zDialog, 'popover portal must render above dialogs');
  assert.ok(zPortal > zToast, 'popover portal must render above toasts');

  // settings-macos.css must not use viewport @media (max-width: ...) for window body grids
  assert.doesNotMatch(settingsCss, /@media\s*\([^)]*max-width\s*:/i);
  assert.match(
    settingsCss,
    /@container\s+hi0-syswin\s*\(max-width:\s*520px\)\s*\{\s*\.hi0-macset__proxy-auth-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
  );
});

test('SystemWindow switches headerSecondaryActions to overflow trigger below COMPACT_HEADER_BREAKPOINT', async () => {
  const { I18nProvider } = await import('../src/i18n/index');
  const { COMPACT_HEADER_BREAKPOINT, SystemWindow } = await import('../src/components/SystemWindow');

  const secondaryActions = [
    { id: 'upload', label: 'Upload files', onSelect: () => {} },
    { id: 'finder', label: 'Open in Finder', onSelect: () => {} },
  ];

  const compactHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemWindow, {
        windowId: 'activity-compact-ssr',
        open: true,
        title: 'Historical Tasks',
        defaultWidth: COMPACT_HEADER_BREAKPOINT - 80,
        defaultHeight: 500,
        minWidth: 580,
        minHeight: 440,
        headerSecondaryActions: secondaryActions,
        onClose: () => {},
        children: React.createElement('div', null, 'Body'),
      }),
    ),
  );

  assert.match(compactHtml, /data-syswin-overflow="true"/);
  assert.doesNotMatch(compactHtml, />Upload files</);

  const wideHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SystemWindow, {
        windowId: 'activity-wide-ssr',
        open: true,
        title: 'Historical Tasks',
        defaultWidth: COMPACT_HEADER_BREAKPOINT + 40,
        defaultHeight: 500,
        minWidth: 580,
        minHeight: 440,
        headerSecondaryActions: secondaryActions,
        onClose: () => {},
        children: React.createElement('div', null, 'Body'),
      }),
    ),
  );

  assert.doesNotMatch(wideHtml, /data-syswin-overflow="true"/);
  assert.match(wideHtml, />Upload files</);
  assert.match(wideHtml, />Open in Finder</);
});

test('Chromium verifies compact overflow menu z-index layering, Quick Look center-badge hiding, and narrow Settings proxy-auth stacking on a 1280px desktop viewport', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/tokens.css';
import '/src/settings/settings-macos.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import { SystemWindow } from '/src/components/SystemWindow.tsx';

function Harness() {
  const [qlWidth, setQlWidth] = useState(640);
  const [activityOpen, setActivityOpen] = useState(true);

  window.__bpTest = {
    setQuickLookWidth: (w) => setQlWidth(w),
    isActivityOpen: () => activityOpen,
  };

  return (
    <div style={{ width: '100vw', height: '100vh', position: 'relative' }}>
      <div
        id="toast-overlay"
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 'var(--z-toast, 6025)',
          pointerEvents: 'auto',
          background: 'transparent',
        }}
      />

      <SystemWindow
        windowId="bp-activity"
        open={activityOpen}
        title="Historical Tasks"
        defaultWidth={600}
        defaultHeight={380}
        minWidth={580}
        minHeight={320}
        cascadeIndex={0}
        zIndex={110}
        focused={true}
        headerSecondaryActions={[
          { id: 'upload', label: 'Upload files', onSelect: () => {} },
          { id: 'finder', label: 'Open in Finder', onSelect: () => {} },
        ]}
        onClose={() => setActivityOpen(false)}
      >
        <div style={{ padding: 12 }}>Activity body</div>
      </SystemWindow>

      <SystemWindow
        windowId="bp-settings"
        open={true}
        title="Settings"
        className="hi0-macset-window"
        bodyClassName="hi0-macset-window__body"
        defaultWidth={500}
        defaultHeight={380}
        minWidth={480}
        minHeight={320}
        cascadeIndex={1}
        zIndex={104}
        focused={false}
        onClose={() => {}}
      >
        <div style={{ padding: 16 }}>
          <div className="hi0-macset__proxy-auth-grid" id="proxy-auth-grid">
            <div className="hi0-macset__proxy-auth-field" id="proxy-user-field">
              <label htmlFor="proxy-user">Username</label>
              <input id="proxy-user" type="text" defaultValue="alex.mercer@workspace.local" />
            </div>
            <div className="hi0-macset__proxy-auth-field" id="proxy-pass-field">
              <label htmlFor="proxy-pass">Password</label>
              <input id="proxy-pass" type="password" defaultValue="secret" />
            </div>
          </div>
        </div>
      </SystemWindow>

      <SystemWindow
        key={'ql-' + qlWidth}
        windowId={'bp-quicklook-' + qlWidth}
        open={true}
        title="preview.png"
        headerCenter={<span id="ql-center-badge">1920 x 1080</span>}
        defaultWidth={qlWidth}
        defaultHeight={320}
        minWidth={640}
        minHeight={300}
        cascadeIndex={2}
        zIndex={102}
        focused={false}
        onClose={() => {}}
      >
        <div style={{ padding: 12 }}>Quick Look body</div>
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

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-syswin-bp-',
    optimizeDeps: {
      entries: ['index.html', 'src/components/SystemWindow.tsx'],
    },
    plugins: [
      {
        name: 'syswin-bp-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__syswin_bp__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__syswin_bp__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__syswin_bp__.tsx') return '/__syswin_bp__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__syswin_bp__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let cleanupChrome: (() => void) | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const launched = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${vite.baseUrl}/__syswin_bp__.html`,
      windowSize: '1280,800',
      prefix: 'hi0-syswin-bp-test-',
    });
    cleanupChrome = launched.cleanup;
    cdp = await SimpleCdpClient.connect(launched.pageWebSocketUrl);
    await cdp.send('Runtime.enable');

    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean(document.querySelector("[data-syswin-overflow=\\"true\\"]") && document.getElementById("proxy-auth-grid") && document.getElementById("ql-center-badge"))',
        ),
      (ready) => ready === true,
      25_000,
    );

    // 1. Settings proxy-auth-grid stacks into a single column at 500px container width on a 1280px desktop viewport
    const settingsLayout = await cdp.eval<{
      viewportWidth: number;
      gridTracks: number;
      userBottom: number;
      passTop: number;
    }>(`(() => {
      const grid = document.getElementById('proxy-auth-grid');
      const user = document.getElementById('proxy-user-field').getBoundingClientRect();
      const pass = document.getElementById('proxy-pass-field').getBoundingClientRect();
      const tracks = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length;
      return {
        viewportWidth: window.innerWidth,
        gridTracks: tracks,
        userBottom: user.bottom,
        passTop: pass.top,
      };
    })()`);

    assert.ok(settingsLayout.viewportWidth >= 1200, 'Test must run on a wide desktop viewport');
    assert.equal(settingsLayout.gridTracks, 1, 'Proxy auth grid must stack into 1 column at 500px window width');
    assert.ok(
      settingsLayout.passTop >= settingsLayout.userBottom - 1,
      'Password field must stack vertically below Username field',
    );

    // 2. Quick Look hides .hi0-syswin__center at 640px and shows it at 700px
    const qlDisplayAt640 = await cdp.eval<string>(
      'getComputedStyle(document.getElementById("ql-center-badge").closest(".hi0-syswin__center")).display',
    );
    assert.equal(qlDisplayAt640, 'none', 'Quick Look center badge must hide below 660px');

    await cdp.eval('window.__bpTest.setQuickLookWidth(700)');
    await waitFor(
      () =>
        cdp!.eval<string>(
          'getComputedStyle(document.getElementById("ql-center-badge").closest(".hi0-syswin__center")).display',
        ),
      (display) => display !== 'none',
    );

    // 3. Opening compact overflow menu renders at z-index 6100 above the 6025 toast overlay and restores focus on Escape
    await cdp.eval(`(() => {
      const trigger = document.querySelector('[data-syswin-overflow="true"]');
      trigger.focus();
    })()`);
    await cdp.pressKey('Enter');

    await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.querySelector(".hi0-syswin__overflow-menu"))'),
      (open) => open === true,
    );

    const menuLayering = await cdp.eval<{
      zIndex: string;
      hitsMenuAboveToast: boolean;
    }>(`(() => {
      const menu = document.querySelector('.hi0-syswin__overflow-menu');
      const rect = menu.getBoundingClientRect();
      const topEl = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        zIndex: getComputedStyle(menu).zIndex,
        hitsMenuAboveToast: Boolean(topEl && menu.contains(topEl)),
      };
    })()`);

    assert.equal(menuLayering.zIndex, '6100');
    assert.equal(
      menuLayering.hitsMenuAboveToast,
      true,
      'Overflow menu must stack above toast overlay (z-index 6025)',
    );

    // Pressing Escape closes the overflow menu and returns focus to trigger without closing the window
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>('!document.querySelector(".hi0-syswin__overflow-menu")'),
      (closed) => closed === true,
    );
    const afterEscape = await cdp.eval<{ activityOpen: boolean; triggerFocused: boolean }>(`(() => ({
      activityOpen: window.__bpTest.isActivityOpen(),
      triggerFocused: document.activeElement === document.querySelector('[data-syswin-overflow="true"]'),
    }))()`);
    assert.equal(afterEscape.activityOpen, true, 'Escape must only dismiss overflow menu, not the window');
    assert.equal(afterEscape.triggerFocused, true, 'Escape must restore focus to overflow trigger');
  } finally {
    cdp?.close();
    cleanupChrome?.();
    await vite.close();
  }
});
