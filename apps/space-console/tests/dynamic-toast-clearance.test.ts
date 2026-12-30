import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findChromiumBinary, launchHeadlessChromium } from './chromium-harness';
import {
  computeTopChromeInset,
  TOP_CHROME_INSET_CSS_VAR,
  TOP_CHROME_MAX_VIEWPORT_RATIO,
  TOP_CHROME_SELECTORS,
  TOP_CHROME_TOAST_GAP_PX,
} from '../src/agent-island/top-chrome-inset';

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
      ws.addEventListener('error', (err) => rej(new Error(`CDP WebSocket error: ${String(err)}`)), {
        once: true,
      });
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
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          'Runtime.evaluate failed',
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

test('resolveDesktopToastOffset prioritizes handoff banners and preserves island offset with floating Settings/Activity', async () => {
  const { resolveDesktopToastOffset } = await import('../src/agent-island/DesktopToastLayer');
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

  // Floating Settings / Task History do not hide handoff or folder-approval banners
  assert.equal(
    resolveDesktopToastOffset({ ...base, settingsOpen: true, handoffVisible: true }),
    'handoff',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, activityFullscreenOpen: true, handoffVisible: true }),
    'handoff',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, settingsOpen: true, folderApprovalVisible: true }),
    'handoff',
  );
  assert.equal(
    resolveDesktopToastOffset({
      ...base,
      activityFullscreenOpen: true,
      folderApprovalVisible: true,
    }),
    'handoff',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, launcherOpen: true, handoffVisible: true }),
    'handoff',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, confirmUninstallOpen: true, folderApprovalVisible: true }),
    'handoff',
  );

  // Floating Settings / Task History keep island offset when workspace strip or Needs-You is visible
  assert.equal(
    resolveDesktopToastOffset({ ...base, settingsOpen: true, islandVisible: true }),
    'island',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, activityFullscreenOpen: true, islandVisible: true }),
    'island',
  );

  // Full-screen launcher and confirm-uninstall modal still yield to 'none' when no handoff is active
  assert.equal(
    resolveDesktopToastOffset({ ...base, launcherOpen: true, islandVisible: true }),
    'none',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, confirmUninstallOpen: true, islandVisible: true }),
    'none',
  );

  // Overflow threshold routes to top-right corner lane ('quicklook')
  assert.equal(
    resolveDesktopToastOffset({ ...base, islandVisible: true, topChromeOverflow: true }),
    'quicklook',
  );
  assert.equal(
    resolveDesktopToastOffset({ ...base, handoffVisible: true, topChromeOverflow: true }),
    'quicklook',
  );
});

test('computeTopChromeInset computes max bottom + 12px gap and flags viewport threshold overflow', () => {
  assert.deepEqual(computeTopChromeInset([], 900), {
    insetPx: null,
    overflowsViewport: false,
  });

  // Ignores hidden/zero-size rects
  assert.deepEqual(
    computeTopChromeInset(
      [
        { width: 0, height: 36, bottom: 54 },
        { width: 200, height: 0, bottom: 54 },
      ],
      900,
    ),
    { insetPx: null, overflowsViewport: false },
  );

  // Takes maximum bottom across multiple active chrome elements + 12px gap (ceiled)
  assert.deepEqual(
    computeTopChromeInset(
      [
        { width: 240, height: 36, bottom: 54.2 },
        { width: 420, height: 112, bottom: 176.3 },
      ],
      900,
    ),
    {
      insetPx: Math.ceil(176.3 + TOP_CHROME_TOAST_GAP_PX),
      overflowsViewport: false,
    },
  );

  // Triggers overflow fallback when inset exceeds 40% of viewport height
  const viewportHeight = 800;
  const maxSafe = Math.floor(viewportHeight * TOP_CHROME_MAX_VIEWPORT_RATIO); // 320px
  assert.deepEqual(
    computeTopChromeInset([{ width: 420, height: 290, bottom: maxSafe - TOP_CHROME_TOAST_GAP_PX }], viewportHeight),
    { insetPx: maxSafe, overflowsViewport: false },
  );
  assert.deepEqual(
    computeTopChromeInset(
      [{ width: 420, height: 292, bottom: maxSafe - TOP_CHROME_TOAST_GAP_PX + 1 }],
      viewportHeight,
    ),
    { insetPx: maxSafe + 1, overflowsViewport: true },
  );
});

test('App.tsx and CSS wire workspaceStripVisible, shared ResizeObserver coordinator, and reduced-motion guard', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const diCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');

  assert.match(
    appSrc,
    /workspaceStripVisible\s*&&\s*!workspaceStripReceded/,
    'App.tsx must include active non-receded workspace strip visibility in islandVisible',
  );
  assert.match(
    appSrc,
    /createTopChromeInsetCoordinator\(/,
    'App.tsx must mount createTopChromeInsetCoordinator for live top-center chrome bounds',
  );
  assert.match(
    diCss,
    new RegExp(`var\\(${TOP_CHROME_INSET_CSS_VAR},\\s*66px\\)`),
    'dynamic-island-morph.css must apply --hi0-top-chrome-bottom-inset with 66px island fallback',
  );
  assert.match(
    diCss,
    new RegExp(`var\\(${TOP_CHROME_INSET_CSS_VAR},\\s*72px\\)`),
    'dynamic-island-morph.css must apply --hi0-top-chrome-bottom-inset with 72px handoff fallback',
  );
  assert.match(
    diCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.hi0-di-toast-tray\s*\{[^}]*transition:\s*none;/s,
    'dynamic-island-morph.css must disable top transition on .hi0-di-toast-tray under prefers-reduced-motion: reduce',
  );
  assert.match(tokensCss, /--z-toast:\s*6025;/);
  assert.match(tokensCss, /--z-overlay-handoff:\s*6150;/);
  assert.match(tokensCss, /--z-win-caption-controls:\s*6200;/);
});

function buildDynamicToastFixtureHtml(): string {
  const generatedTokens = readFileSync(
    resolve(consoleRoot, 'src/styles/generated-tokens.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8').replace(
    /@import\s+["']\.\/tokens\.css["'];?/,
    '',
  );
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const islandCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );
  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const handoffCss = readFileSync(resolve(consoleRoot, 'src/security/handoff.css'), 'utf8');

  const combinedSelector = JSON.stringify(TOP_CHROME_SELECTORS.join(', '));
  const cssVarName = JSON.stringify(TOP_CHROME_INSET_CSS_VAR);

  return `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <style>
      ${generatedTokens}
      ${tokensCss}
      ${globalCss}
      ${consoleCss}
      ${islandCss}
      ${stripCss}
      ${handoffCss}
      body { margin: 0; width: 100vw; height: 100vh; background: #0b0f17; overflow: hidden; }
      *, *::before, *::after { transition: none !important; animation: none !important; }
    </style>
  </head>
  <body>
    <div class="hi0-shell-win-controls" role="group" aria-label="Window controls">
      <button type="button" class="hi0-shell-win-controls__btn"></button>
      <button type="button" class="hi0-shell-win-controls__btn"></button>
      <button type="button" class="hi0-shell-win-controls__btn"></button>
    </div>

    <div class="hi0-workspace-strip-host" data-workspace-strip="true">
      <div class="hi0-workspace-strip-shell">
        <div class="hi0-workspace-strip-row" role="toolbar">
          <button type="button" class="hi0-workspace-strip__spaces-orb" data-hi0-scope="dark-obsidian">2</button>
          <div class="hi0-workspace-strip" data-hi0-scope="dark-obsidian" data-state="working">
            <div class="hi0-di-island__pill-row" style="height: 36px; padding: 0 14px; display: inline-flex; align-items: center;">
              Running background research task
            </div>
            <div id="expanded-panel" style="display: none; width: 380px; height: 140px; padding: 12px;">
              Expanded Dynamic Island flow details and controls
            </div>
          </div>
        </div>
        <div id="confirm-popover" class="hi0-workspace-confirm-popover" data-hi0-scope="dark-obsidian" style="display: none;">
          <span class="hi0-workspace-confirm-popover__text">Stop running task and close space?</span>
          <div class="hi0-workspace-confirm-popover__actions">
            <button type="button">Cancel</button>
            <button type="button">Stop &amp; Close</button>
          </div>
        </div>
      </div>
    </div>

    <div id="needs-you" class="hi0-di-anchor" data-needs-you-overlay="true" data-strip-visible="true" style="display: none;">
      <div class="hi0-di-card" style="padding: 14px; height: 124px;">
        <strong>Needs Your Decision</strong>
        <p>Approve outbound request to api.example.com?</p>
      </div>
    </div>

    <div id="handoff" class="hi0-handoff-cluster" role="status" style="display: none;">
      <div class="hi0-handoff-bar">
        <div class="hi0-handoff-bar__content">
          <div class="hi0-handoff-bar__body">
            <span class="hi0-handoff-bar__reason">Complete two-factor verification in the browser window before the agent resumes this task</span>
          </div>
        </div>
        <div class="hi0-handoff-bar__actions">
          <button type="button">Resume</button>
        </div>
      </div>
    </div>

    <div class="hi0-di-toast-tray arc-ui" data-offset="island" role="region" aria-live="polite">
      <div class="hi0-di-toast" data-tone="info">
        <span class="hi0-di-toast__dot" data-tone="info"></span>
        <div class="hi0-di-toast__copy">
          <strong class="hi0-di-toast__title">Workspace saved</strong>
          <span class="hi0-di-toast__body">Your settings were updated.</span>
        </div>
      </div>
    </div>

    <script>
      window.__syncTopChrome = (baseOffset) => {
        const nodes = Array.from(document.querySelectorAll(${combinedSelector}));
        let maxBottom = 0;
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && r.bottom > maxBottom) {
            maxBottom = r.bottom;
          }
        }
        const root = document.documentElement;
        const tray = document.querySelector('.hi0-di-toast-tray');
        if (maxBottom <= 0) {
          root.style.removeProperty(${cssVarName});
          tray.setAttribute('data-offset', baseOffset);
          return { insetPx: null, overflowsViewport: false };
        }
        const insetPx = Math.ceil(maxBottom + ${TOP_CHROME_TOAST_GAP_PX});
        const overflowsViewport = insetPx > Math.floor(window.innerHeight * ${TOP_CHROME_MAX_VIEWPORT_RATIO});
        root.style.setProperty(${cssVarName}, insetPx + 'px');
        tray.setAttribute('data-offset', overflowsViewport ? 'quicklook' : baseOffset);
        return { insetPx, overflowsViewport };
      };
    </script>
  </body>
</html>`;
}

const chromeBinary = findChromiumBinary();

test(
  'browser geometry: .hi0-di-toast-tray clears collapsed/expanded strip, confirm popover, Needs-You card, wrapped handoff, and falls back on tall popovers (macOS & Windows)',
  { skip: !chromeBinary && 'No local Chromium/Chrome binary available for browser geometry test' },
  async () => {
    const html = buildDynamicToastFixtureHtml();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind dynamic toast fixture server');
    }

    const chrome = await launchHeadlessChromium({
      chromePath: chromeBinary!,
      windowSize: '1280,720',
      prefix: 'hi0-dynamic-toast-chrome-',
    });
    const cdp = await CdpSession.connect(chrome.pageWebSocketUrl);

    try {
      await cdp.send('Page.enable');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${address.port}/` });
      await new Promise((r) => setTimeout(r, 250));

      const measure = () =>
        cdp.evaluate<{
          stripHost: Rect;
          stripShell: Rect;
          confirmPopover: Rect;
          needsYou: Rect;
          handoff: Rect;
          winControls: Rect;
          toastTray: Rect;
          toastOffset: string | null;
          publishedInset: string;
        }>(`(() => {
          const toRect = (el) => {
            if (!el) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
          };
          const tray = document.querySelector('.hi0-di-toast-tray');
          return {
            stripHost: toRect(document.querySelector('.hi0-workspace-strip-host')),
            stripShell: toRect(document.querySelector('.hi0-workspace-strip-shell')),
            confirmPopover: toRect(document.querySelector('#confirm-popover')),
            needsYou: toRect(document.querySelector('#needs-you')),
            handoff: toRect(document.querySelector('#handoff')),
            winControls: toRect(document.querySelector('.hi0-shell-win-controls')),
            toastTray: toRect(tray),
            toastOffset: tray?.getAttribute('data-offset') ?? null,
            publishedInset: document.documentElement.style.getPropertyValue('${TOP_CHROME_INSET_CSS_VAR}'),
          };
        })()`);

      // 1. Collapsed workspace strip on macOS
      await cdp.evaluate(`window.__syncTopChrome('island')`);
      const collapsed = await measure();
      assert.equal(collapsed.toastOffset, 'island');
      assert.equal(rectsOverlap(collapsed.stripHost, collapsed.toastTray), false);
      assert.ok(
        collapsed.toastTray.top >= Math.ceil(collapsed.stripHost.bottom + 12),
        `Collapsed strip bottom=${collapsed.stripHost.bottom}, toast top=${collapsed.toastTray.top}`,
      );

      // 2. Expanded Dynamic Island panel + confirm popover
      await cdp.evaluate(`(() => {
        document.querySelector('.hi0-workspace-strip').setAttribute('data-open', 'true');
        document.querySelector('#expanded-panel').style.display = 'block';
        document.querySelector('#confirm-popover').style.display = 'flex';
        window.__syncTopChrome('island');
      })()`);
      const expanded = await measure();
      assert.equal(expanded.toastOffset, 'island');
      assert.equal(rectsOverlap(expanded.stripHost, expanded.toastTray), false);
      assert.equal(rectsOverlap(expanded.confirmPopover, expanded.toastTray), false);
      assert.ok(
        expanded.toastTray.top >= Math.ceil(expanded.confirmPopover.bottom + 12),
        `Confirm popover bottom=${expanded.confirmPopover.bottom}, toast top=${expanded.toastTray.top}`,
      );

      // 3. Tall expanded popover exceeding 40% viewport height (>288px at 720px height) -> corner fallback
      await cdp.evaluate(`(() => {
        document.querySelector('#expanded-panel').style.height = '320px';
        window.__syncTopChrome('island');
      })()`);
      const tallFallback = await measure();
      assert.equal(tallFallback.toastOffset, 'quicklook');
      assert.equal(rectsOverlap(tallFallback.stripShell, tallFallback.toastTray), false);
      assert.equal(rectsOverlap(tallFallback.confirmPopover, tallFallback.toastTray), false);
      assert.ok(tallFallback.toastTray.top >= 0 && tallFallback.toastTray.bottom <= 720);
      assert.ok(tallFallback.toastTray.left >= tallFallback.stripShell.right);

      // 4. Floating Needs-You overlay card with visible collapsed strip
      await cdp.evaluate(`(() => {
        document.querySelector('.hi0-workspace-strip').removeAttribute('data-open');
        document.querySelector('#expanded-panel').style.display = 'none';
        document.querySelector('#expanded-panel').style.height = '140px';
        document.querySelector('#confirm-popover').style.display = 'none';
        document.querySelector('#needs-you').style.display = 'flex';
        window.__syncTopChrome('island');
      })()`);
      const needsYouState = await measure();
      assert.equal(needsYouState.toastOffset, 'island');
      assert.equal(rectsOverlap(needsYouState.stripHost, needsYouState.toastTray), false);
      assert.equal(rectsOverlap(needsYouState.needsYou, needsYouState.toastTray), false);
      assert.ok(
        needsYouState.toastTray.top >= Math.ceil(needsYouState.needsYou.bottom + 12),
        `Needs-You bottom=${needsYouState.needsYou.bottom}, toast top=${needsYouState.toastTray.top}`,
      );

      // 5. Wrapped handoff banner on macOS and Windows (narrow 640px viewport)
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 640,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.evaluate(`(() => {
        document.querySelector('#needs-you').style.display = 'none';
        document.querySelector('.hi0-workspace-strip-host').setAttribute('data-receded', 'true');
        document.querySelector('#handoff').style.display = 'inline-flex';
        window.__syncTopChrome('handoff');
      })()`);
      const macHandoff = await measure();
      assert.equal(macHandoff.toastOffset, 'handoff');
      assert.equal(rectsOverlap(macHandoff.handoff, macHandoff.toastTray), false);
      assert.ok(
        macHandoff.toastTray.top >= Math.ceil(macHandoff.handoff.bottom + 12),
        `macOS handoff bottom=${macHandoff.handoff.bottom}, toast top=${macHandoff.toastTray.top}`,
      );

      await cdp.evaluate(`(() => {
        document.documentElement.setAttribute('data-hi0-shell', 'windows');
        window.__syncTopChrome('handoff');
      })()`);
      const winHandoff = await measure();
      assert.equal(winHandoff.toastOffset, 'handoff');
      assert.equal(rectsOverlap(winHandoff.handoff, winHandoff.toastTray), false);
      assert.equal(rectsOverlap(winHandoff.winControls, winHandoff.toastTray), false);
      assert.ok(
        winHandoff.toastTray.top >= Math.ceil(winHandoff.handoff.bottom + 12),
        `Windows handoff bottom=${winHandoff.handoff.bottom}, toast top=${winHandoff.toastTray.top}`,
      );
    } finally {
      cdp.close();
      chrome.cleanup();
      await new Promise<void>((res) => server.close(() => res()));
    }
  },
);
