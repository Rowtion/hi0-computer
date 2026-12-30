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

  async pressKey(key: 'Tab' | 'Escape' | 'Enter', shiftKey = false): Promise<void> {
    const code = key === 'Tab' ? 'Tab' : key === 'Escape' ? 'Escape' : 'Enter';
    const keyCode = key === 'Tab' ? 9 : key === 'Escape' ? 27 : 13;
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

test('Artifacts overlays adopt OverlayDialog, InertLayer, .hi0-focus-ring-within, and escape-stack selectors', () => {
  const librarySrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );
  const libraryCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const inspectorSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  const escapeStackSrc = readFileSync(resolve(consoleRoot, 'src/lib/escape-stack.ts'), 'utf8');
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  // 1. ArtifactsLibraryWindow: SystemWindow desktop window, ariaLabelledBy, Escape layer, hi0-focus-ring-within
  assert.match(librarySrc, /<SystemWindow[\s\S]*?windowId="artifacts-library"/);
  assert.match(librarySrc, /ariaLabelledBy=\{titleId\}/);
  assert.match(librarySrc, /useEscapeLayer\(open,\s*ESCAPE_LAYER_PRIORITY\.ARTIFACTS_LIBRARY/);
  assert.match(librarySrc, /hi0-artlib-search hi0-focus-ring-within/);
  assert.doesNotMatch(
    libraryCss,
    /\.hi0-artlib-search\s+input:focus-visible[^{]*\{[^}]*outline:\s*none/,
    'artifacts-library-window.css must not strip outline on input:focus-visible',
  );
  assert.doesNotMatch(
    libraryCss,
    /\.hi0-artlib-search\s+input:focus-visible[^{]*\{[^}]*box-shadow:\s*none/,
    'artifacts-library-window.css must not strip box-shadow on input:focus-visible',
  );

  // 2. ArtifactWorkbenchOverlay: SystemWindow desktop window, ariaLabelledBy, InertLayer on canvas when overlay inspector opens
  assert.match(workbenchSrc, /<SystemWindow[\s\S]*?windowId=\{`artifact-workbench:\$\{artifactId\}`\}/);
  assert.match(workbenchSrc, /ariaLabelledBy=\{titleId\}/);
  assert.match(workbenchSrc, /ESCAPE_LAYER_PRIORITY\.ARTIFACT_WORKBENCH/);
  assert.match(workbenchSrc, /<InertLayer[\s\S]*?active=\{session\.inspectorOpen && useOverlayInspector\}/);

  // 3. ArtifactInspectorDrawer: modal OverlayDialog in overlayMode + focus management
  assert.match(inspectorSrc, /<OverlayDialog[\s\S]*?modal=\{true\}[\s\S]*?asChild/);
  assert.match(inspectorSrc, /hasHigherEscapeLayer\(ESCAPE_LAYER_PRIORITY\.ARTIFACT_INSPECTOR\)/);

  // 4. escape-stack.ts registers Artifacts drawer dialog selector
  assert.match(escapeStackSrc, /:not\(\.hi0-art-drawer\)/);

  // 5. App.tsx mounts ArtifactsLibraryWindow & ArtifactWorkbenchOverlay as non-blocking desktop windows
  assert.match(appSrc, /<ArtifactsLibraryWindow/);
  assert.match(appSrc, /<ArtifactWorkbenchOverlay/);
  assert.doesNotMatch(
    appSrc,
    /<InertLayer\s+active=\{Boolean\(activeArtifactWorkbench\)\}/,
    'Desktop stage must remain interactive behind windowed ArtifactWorkbenchOverlay',
  );
});

test('ArtifactsLibraryWindow, ArtifactWorkbenchOverlay, and ArtifactInspectorDrawer enforce WCAG 2.2 focus, inert isolation, focus rings, and Escape stacking in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { InertLayer } from '/src/ui/index.tsx';
import { ArtifactsLibraryWindow } from '/src/artifacts/ArtifactsLibraryWindow.tsx';
import { ArtifactWorkbenchOverlay } from '/src/artifacts/ArtifactWorkbenchOverlay.tsx';
import { ArtifactInspectorDrawer } from '/src/artifacts/ArtifactInspectorDrawer.tsx';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '/src/lib/escape-stack.ts';

setLocale('en');

// Stub hub API fetches used by ArtifactWorkbenchOverlay / ArtifactInspectorDrawer / ArtifactLanShareDialog
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  if (url.includes('/api/artifacts/')) {
    if (url.includes('/sources')) {
      return new Response(JSON.stringify({ ok: true, files: [{ path: 'index.html', text: '<h1>Demo</h1>' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/comments')) {
      return new Response(JSON.stringify({ ok: true, threads: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.includes('/db')) {
      return new Response(JSON.stringify({ ok: true, docs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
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
    if (url.includes('/reference')) {
      return new Response(JSON.stringify({ ok: true, markdown: '# Demo' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        artifact: {
          id: 'art-demo-1',
          title: 'Quarterly Revenue Explorer',
          description: 'Interactive chart',
          pinned: false,
          updatedAt: Date.now(),
          latestVersion: 2,
          previewUrl: 'about:blank',
        },
        version: { n: 2, capabilities: { db: true } },
        versions: [
          { n: 1, label: 'Initial', createdAt: Date.now() - 60000 },
          { n: 2, label: 'Refined', createdAt: Date.now() },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  return origFetch(input, init);
};

const DEMO_ARTIFACTS = [
  {
    id: 'art-demo-1',
    title: 'Quarterly Revenue Explorer',
    description: 'Interactive chart',
    updatedAt: Date.now() - 120_000,
    latestVersion: 2,
    previewUrl: 'about:blank',
  },
  {
    id: 'art-demo-2',
    title: 'Pomodoro Focus Timer',
    description: 'Minimal utility',
    updatedAt: Date.now() - 3600_000,
    latestVersion: 1,
    previewUrl: 'about:blank',
  },
];

function Harness() {
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [workbenchId, setWorkbenchId] = useState(null);
  const workbenchReturnRef = useRef(null);
  const [orbExpanded, setOrbExpanded] = useState(false);
  const [dockedInspectorOpen, setDockedInspectorOpen] = useState(false);
  const dockedTriggerRef = useRef(null);

  useEscapeLayer(orbExpanded, ESCAPE_LAYER_PRIORITY.SPIRIT_ORB_DOCK, () => {
    setOrbExpanded(false);
    return true;
  });

  const openWorkbench = (id) => {
    const active = document.activeElement;
    workbenchReturnRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    setWorkbenchId(id);
  };

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider initialLocale="en">
        <div id="app-shell" style={{ padding: 24 }}>
          <nav id="shell-rail" style={{ position: 'relative', zIndex: 4240 }}>
            <button id="open-library-btn" type="button" onClick={() => setLibraryOpen(true)}>
              Open Artifacts Library
            </button>
            <button id="shell-rail-btn" type="button">
              Shell Rail Action
            </button>
          </nav>

          <div id="desktop-stage-layer">
            <button id="desktop-card-btn" type="button" onClick={() => openWorkbench('art-demo-1')}>
              Desktop Artifact Card
            </button>
            <button id="desktop-other-btn" type="button">
              Other Desktop Card
            </button>
          </div>

          <div id="spirit-orb-dock" style={{ position: 'fixed', bottom: 16, left: '50%', zIndex: 4260 }}>
            <button
              id="spirit-orb-btn"
              type="button"
              data-expanded={orbExpanded ? 'true' : 'false'}
              onClick={() => setOrbExpanded((v) => !v)}
            >
              Spirit Orb
            </button>
          </div>

          <div id="docked-host" style={{ marginTop: 16 }}>
            <button
              id="docked-inspector-btn"
              ref={dockedTriggerRef}
              type="button"
              onClick={() => setDockedInspectorOpen((v) => !v)}
            >
              Toggle Docked Inspector
            </button>
            <ArtifactInspectorDrawer
              open={dockedInspectorOpen}
              artifactId="art-demo-1"
              activeVersion={2}
              versions={[{ n: 1 }, { n: 2 }]}
              overlayMode={false}
              returnFocusRef={dockedTriggerRef}
              onClose={() => setDockedInspectorOpen(false)}
            />
          </div>

          <ArtifactsLibraryWindow
            open={libraryOpen}
            artifacts={DEMO_ARTIFACTS}
            onClose={() => setLibraryOpen(false)}
            onOpenArtifact={(item) => openWorkbench(item.id)}
          />

          <ArtifactWorkbenchOverlay
            open={Boolean(workbenchId)}
            artifactId={workbenchId}
            initialTitle="Quarterly Revenue Explorer"
            initialPreviewUrl="about:blank"
            returnFocusRef={workbenchReturnRef}
            onClose={() => setWorkbenchId(null)}
          />
        </div>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-artifacts-a11y-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-artifacts-a11y'),
    logLevel: 'silent',
    server: {
      port: 46000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'artifacts-a11y-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__artifacts_a11y.html') {
              const rawHtml =
                '<!doctype html><html><head><meta charset="utf-8"><title>Artifacts A11y Harness</title></head><body><div id="root"></div><script type="module" src="/__artifacts_a11y.tsx"></script></body></html>';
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
          if (id === '/__artifacts_a11y.tsx') return '/__artifacts_a11y.tsx';
          return null;
        },
        load(id) {
          if (id === '/__artifacts_a11y.tsx') return harnessCode;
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

    const debugPort = 47000 + Math.floor(Math.random() * 2000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--lang=en-US',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${userDataDir}`,
        '--window-size=1024,768',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
          if (!res.ok) return [];
          return (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Failed to connect to headless Chrome page target');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 768,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url: `${baseUrl}/__artifacts_a11y.html` });

    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('open-library-btn'))`),
      Boolean,
      15_000,
    );

    // ── 1. ArtifactsLibraryWindow: SystemWindow region semantics, 2px search focus ring, Escape restore ──
    await cdp.eval(`(() => { const b = document.getElementById('open-library-btn'); b.focus(); b.click(); })()`);

    const libInfo = await waitFor(
      () =>
        cdp!.eval<{
          present: boolean;
          role: string | null;
          ariaModal: string | null;
          labelledByMatchesTitle: boolean;
          focusInside: boolean;
        }>(`(() => {
          const el = document.querySelector('[data-artifacts-library="true"]');
          if (!el) return { present: false, role: null, ariaModal: null, labelledByMatchesTitle: false, focusInside: false };
          const labelledBy = el.getAttribute('aria-labelledby');
          const titleEl = labelledBy ? document.getElementById(labelledBy) : null;
          return {
            present: true,
            role: el.getAttribute('role'),
            ariaModal: el.getAttribute('aria-modal'),
            labelledByMatchesTitle: Boolean(titleEl && titleEl.tagName === 'H2' && titleEl.textContent.trim().length > 0),
            focusInside: el.contains(document.activeElement),
          };
        })()`),
      (info) => info.present && info.focusInside,
    );
    assert.equal(libInfo.role, 'region');
    assert.equal(libInfo.ariaModal, null);
    assert.equal(libInfo.labelledByMatchesTitle, true);
    assert.equal(libInfo.focusInside, true);

    // Focus the search input via Tab until activeElement is .hi0-artlib-search input
    for (let i = 0; i < 15; i += 1) {
      const onSearch: boolean = await cdp.eval<boolean>(
        `Boolean(document.activeElement?.closest?.('.hi0-artlib-search') && document.activeElement?.tagName === 'INPUT')`,
      );
      if (onSearch) break;
      await cdp.pressKey('Tab');
    }
    const isOnSearch: boolean = await cdp.eval<boolean>(
      `Boolean(document.activeElement?.closest?.('.hi0-artlib-search') && document.activeElement?.tagName === 'INPUT')`,
    );
    assert.equal(isOnSearch, true, 'Search input must be reachable via Tab');

    // Verify 2px focus ring in light mode
    const lightRing = await cdp.eval<{ width: string; style: string }>(
      `(() => {
        const s = getComputedStyle(document.querySelector('.hi0-artlib-search'));
        return { width: s.outlineWidth, style: s.outlineStyle };
      })()`,
    );
    assert.equal(lightRing.width, '2px', 'Light mode search container must show 2px focus ring');
    assert.equal(lightRing.style, 'solid');

    // Verify 2px focus ring in dark mode
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    const darkRing = await cdp.eval<{ width: string; style: string }>(
      `(() => {
        const s = getComputedStyle(document.querySelector('.hi0-artlib-search'));
        return { width: s.outlineWidth, style: s.outlineStyle };
      })()`,
    );
    assert.equal(darkRing.width, '2px', 'Dark mode search container must show 2px focus ring');
    assert.equal(darkRing.style, 'solid');
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);

    // Verify 2px focus ring in forced-colors mode
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }],
    });
    const forcedRing = await cdp.eval<{ width: string; style: string }>(
      `(() => {
        const s = getComputedStyle(document.querySelector('.hi0-artlib-search'));
        return { width: s.outlineWidth, style: s.outlineStyle };
      })()`,
    );
    assert.equal(forcedRing.width, '2px', 'Forced-colors mode search container must show 2px outline');
    assert.equal(forcedRing.style, 'solid');
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // ── 1b. Library Grid & List inline rename focus restoration (Enter/Escape) & pointer blur preservation ──
    const openFirstLibraryRename = async () => {
      await cdp!.eval(`(() => {
        const trigger = document.querySelector('[data-action="artifact-card-menu-trigger"]');
        trigger?.focus();
      })()`);
      await cdp!.pressKey('Enter');
      await waitFor(
        () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="artifact-menu-rename"]'))`),
        Boolean,
      );
      await cdp!.eval(`document.querySelector('[data-action="artifact-menu-rename"]')?.click()`);
      const inputFocused = await waitFor(
        () =>
          cdp!.eval<boolean>(
            `Boolean(document.activeElement?.closest?.('.hi0-artlib-rename-wrap') && document.activeElement?.tagName === 'INPUT')`,
          ),
        Boolean,
      );
      assert.equal(inputFocused, true, 'Library inline rename input must receive focus');
    };

    // Grid view: Escape restores focus to card title button
    await openFirstLibraryRename();
    await cdp.pressKey('Escape');
    const gridEscapeFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onTitleBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onTitleBtn: Boolean(document.activeElement?.classList?.contains('hi0-artlib-card__title-btn')),
        })`),
      (s) => s.closed && s.onTitleBtn,
    );
    assert.equal(gridEscapeFocus.closed, true);
    assert.equal(gridEscapeFocus.onTitleBtn, true, 'Escape in grid inline rename must restore focus to card title button');

    // Grid view: Enter restores focus to card title button
    await openFirstLibraryRename();
    await cdp.pressKey('Enter');
    const gridEnterFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onTitleBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onTitleBtn: Boolean(document.activeElement?.classList?.contains('hi0-artlib-card__title-btn')),
        })`),
      (s) => s.closed && s.onTitleBtn,
    );
    assert.equal(gridEnterFocus.closed, true);
    assert.equal(gridEnterFocus.onTitleBtn, true, 'Enter in grid inline rename must restore focus to card title button');

    // Grid view: pointer blur to another control (search input) does not steal focus
    await openFirstLibraryRename();
    await cdp.eval(`document.querySelector('.hi0-artlib-search input')?.focus()`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const gridBlurFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onSearch: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onSearch: Boolean(document.activeElement?.closest?.('.hi0-artlib-search')),
        })`),
      (s) => s.closed && s.onSearch,
    );
    assert.equal(gridBlurFocus.closed, true);
    assert.equal(gridBlurFocus.onSearch, true, 'Blurring grid inline rename to search input must keep focus on search input');

    // Switch to List view
    await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('.hi0-artlib-view-btn'));
      btns[1]?.click();
    })()`);
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-artlib-list-row__main'))`),
      Boolean,
    );

    // List view: Escape restores focus to row title button
    await openFirstLibraryRename();
    await cdp.pressKey('Escape');
    const listEscapeFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onRowBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onRowBtn: Boolean(document.activeElement?.classList?.contains('hi0-artlib-list-row__main')),
        })`),
      (s) => s.closed && s.onRowBtn,
    );
    assert.equal(listEscapeFocus.closed, true);
    assert.equal(listEscapeFocus.onRowBtn, true, 'Escape in list inline rename must restore focus to row title button');

    // List view: Enter restores focus to row title button
    await openFirstLibraryRename();
    await cdp.pressKey('Enter');
    const listEnterFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onRowBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onRowBtn: Boolean(document.activeElement?.classList?.contains('hi0-artlib-list-row__main')),
        })`),
      (s) => s.closed && s.onRowBtn,
    );
    assert.equal(listEnterFocus.closed, true);
    assert.equal(listEnterFocus.onRowBtn, true, 'Enter in list inline rename must restore focus to row title button');

    // List view: pointer blur to search input does not steal focus
    await openFirstLibraryRename();
    await cdp.eval(`document.querySelector('.hi0-artlib-search input')?.focus()`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const listBlurFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onSearch: boolean }>(`({
          closed: !document.querySelector('.hi0-artlib-rename-wrap'),
          onSearch: Boolean(document.activeElement?.closest?.('.hi0-artlib-search')),
        })`),
      (s) => s.closed && s.onSearch,
    );
    assert.equal(listBlurFocus.closed, true);
    assert.equal(listBlurFocus.onSearch, true, 'Blurring list inline rename to search input must keep focus on search input');

    // Escape closes ArtifactsLibraryWindow and restores focus to #open-library-btn
    await cdp.pressKey('Escape');
    const restoredAfterLib = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; activeId: string | null }>(`({
          closed: !document.querySelector('[data-artifacts-library="true"]'),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => s.closed && s.activeId === 'open-library-btn',
    );
    assert.equal(restoredAfterLib.closed, true);
    assert.equal(restoredAfterLib.activeId, 'open-library-btn');

    // ── 2. Docked ArtifactInspectorDrawer focus move & restore ──
    await cdp.eval(`(() => { const b = document.getElementById('docked-inspector-btn'); b.focus(); b.click(); })()`);
    const dockedOpen = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-art-drawer:not([data-overlay="true"])')?.contains(document.activeElement))`,
        ),
      Boolean,
    );
    assert.equal(dockedOpen, true, 'Docked ArtifactInspectorDrawer must move focus inside on open');

    await cdp.pressKey('Escape');
    const dockedRestored = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; activeId: string | null }>(`({
          closed: !document.querySelector('.hi0-art-drawer'),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => s.closed && s.activeId === 'docked-inspector-btn',
    );
    assert.equal(dockedRestored.closed, true);
    assert.equal(dockedRestored.activeId, 'docked-inspector-btn');

    // ── 3. ArtifactWorkbenchOverlay: non-blocking SystemWindow region, live desktop stage & Spirit Orb access ──
    await cdp.eval(`(() => { const b = document.getElementById('desktop-card-btn'); b.focus(); b.click(); })()`);

    const wbInfo = await waitFor(
      () =>
        cdp!.eval<{
          present: boolean;
          role: string | null;
          ariaModal: string | null;
          labelledByOk: boolean;
          focusInside: boolean;
          stageInert: boolean;
          orbInert: boolean;
        }>(`(() => {
          const el = document.querySelector('[data-artifact-workbench="true"]');
          const stage = document.getElementById('desktop-stage-layer');
          const orb = document.getElementById('spirit-orb-btn');
          if (!el) return { present: false, role: null, ariaModal: null, labelledByOk: false, focusInside: false, stageInert: false, orbInert: false };
          const lid = el.getAttribute('aria-labelledby');
          const h2 = lid ? document.getElementById(lid) : null;
          return {
            present: true,
            role: el.getAttribute('role'),
            ariaModal: el.getAttribute('aria-modal'),
            labelledByOk: Boolean(h2 && h2.tagName === 'H2' && h2.textContent.includes('Quarterly Revenue Explorer')),
            focusInside: el.contains(document.activeElement),
            stageInert: Boolean(stage?.inert),
            orbInert: Boolean(orb?.closest('[inert], [aria-hidden="true"]')),
          };
        })()`),
      (info) => info.present && info.focusInside,
    );
    assert.equal(wbInfo.role, 'region');
    assert.equal(wbInfo.ariaModal, null, 'Workbench must be a non-modal SystemWindow so desktop & Spirit Orb stay reachable');
    assert.equal(wbInfo.labelledByOk, true);
    assert.equal(wbInfo.stageInert, false, 'Desktop stage behind windowed workbench must remain interactive');
    assert.equal(wbInfo.orbInert, false, 'Spirit Orb must remain interactive');

    // Clicking Spirit Orb expands it without closing ArtifactWorkbenchOverlay; Escape dismisses Spirit Orb first
    await cdp.eval(`document.getElementById('spirit-orb-btn').click()`);
    const orbAndWb = await waitFor(
      () =>
        cdp!.eval<{ wbOpen: boolean; orbExpanded: boolean }>(`({
          wbOpen: Boolean(document.querySelector('[data-artifact-workbench="true"]')),
          orbExpanded: document.getElementById('spirit-orb-btn')?.getAttribute('data-expanded') === 'true',
        })`),
      (s) => s.wbOpen && s.orbExpanded,
    );
    assert.equal(orbAndWb.wbOpen, true, 'Interacting with Spirit Orb must not dismiss Workbench');
    assert.equal(orbAndWb.orbExpanded, true);

    await cdp.pressKey('Escape');
    const afterOrbEscape = await waitFor(
      () =>
        cdp!.eval<{ wbOpen: boolean; orbExpanded: boolean }>(`({
          wbOpen: Boolean(document.querySelector('[data-artifact-workbench="true"]')),
          orbExpanded: document.getElementById('spirit-orb-btn')?.getAttribute('data-expanded') === 'true',
        })`),
      (s) => s.wbOpen && !s.orbExpanded,
    );
    assert.equal(afterOrbEscape.wbOpen, true, 'Escape must dismiss Spirit Orb before Workbench');
    assert.equal(afterOrbEscape.orbExpanded, false);

    // ── 4. Overlay-mode ArtifactInspectorDrawer + InertLayer on .hi0-art-viewport-canvas ──
    await cdp.eval(`document.querySelector('.hi0-art-menu-trigger').focus()`);
    await cdp.pressKey('Enter');
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-art-menu-popover'))`),
      Boolean,
    );
    // Open Source inspector tab from menu popover
    await cdp.eval(`(() => {
      const items = Array.from(document.querySelectorAll('.hi0-art-menu-popover [role="menuitem"]'));
      const sourceItem = items.find((el) => /source/i.test(el.textContent || ''));
      sourceItem?.click();
    })()`);

    const overlayInspector = await waitFor(
      () =>
        cdp!.eval<{
          present: boolean;
          role: string | null;
          ariaModal: string | null;
          focusInsideDrawer: boolean;
          canvasInert: boolean;
          canvasAriaHidden: string | null;
        }>(`(() => {
          const drawer = document.querySelector('.hi0-art-drawer[data-overlay="true"]');
          const canvas = document.querySelector('.hi0-art-viewport-canvas');
          if (!drawer) return { present: false, role: null, ariaModal: null, focusInsideDrawer: false, canvasInert: false, canvasAriaHidden: null };
          return {
            present: true,
            role: drawer.getAttribute('role'),
            ariaModal: drawer.getAttribute('aria-modal'),
            focusInsideDrawer: drawer.contains(document.activeElement),
            canvasInert: Boolean(canvas?.inert),
            canvasAriaHidden: canvas?.getAttribute('aria-hidden') ?? null,
          };
        })()`),
      (info) => info.present && info.focusInsideDrawer && info.canvasInert,
    );
    assert.equal(overlayInspector.role, 'dialog');
    assert.equal(overlayInspector.ariaModal, 'true');
    assert.equal(overlayInspector.focusInsideDrawer, true);
    assert.equal(overlayInspector.canvasInert, true, '.hi0-art-viewport-canvas must be inert in overlay mode');
    assert.equal(overlayInspector.canvasAriaHidden, 'true');

    // Escape closes ONLY overlay inspector and restores focus to .hi0-art-menu-trigger
    await cdp.pressKey('Escape');
    const afterInspectorEscape = await waitFor(
      () =>
        cdp!.eval<{
          drawerGone: boolean;
          wbOpen: boolean;
          canvasInert: boolean;
          focusOnMenuTrigger: boolean;
        }>(`({
          drawerGone: !document.querySelector('.hi0-art-drawer[data-overlay="true"]'),
          wbOpen: Boolean(document.querySelector('[data-artifact-workbench="true"]')),
          canvasInert: Boolean(document.querySelector('.hi0-art-viewport-canvas')?.inert),
          focusOnMenuTrigger: Boolean(document.activeElement?.classList?.contains('hi0-art-menu-trigger')),
        })`),
      (s) => s.drawerGone && s.wbOpen && !s.canvasInert && s.focusOnMenuTrigger,
    );
    assert.equal(afterInspectorEscape.drawerGone, true);
    assert.equal(afterInspectorEscape.wbOpen, true);
    assert.equal(afterInspectorEscape.canvasInert, false);
    assert.equal(afterInspectorEscape.focusOnMenuTrigger, true);

    // ── 5. Nested ArtifactLanShareDialog dismisses before Workbench without dropping focus to body ──
    await cdp.eval(`document.querySelector('.hi0-art-menu-trigger').focus()`);
    await cdp.pressKey('Enter');
    await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-art-menu-popover'))`),
      Boolean,
    );
    await cdp.eval(`(() => {
      const items = Array.from(document.querySelectorAll('.hi0-art-menu-popover [role="menuitem"]'));
      const shareItem = items.find((el) => /share/i.test(el.textContent || ''));
      shareItem?.click();
    })()`);
    const shareOpened = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `(() => {
            const dialog = document.querySelector('[role="dialog"]:not([data-artifact-workbench="true"])');
            return Boolean(
              dialog &&
                dialog.contains(document.activeElement) &&
                document.body.style.pointerEvents === 'none',
            );
          })()`,
        ),
      Boolean,
    );
    assert.equal(shareOpened, true, 'ArtifactLanShareDialog must open and receive focus');
    // Allow Radix DismissableLayer's CONTEXT_UPDATE re-render + keydown listener effect to commit.
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    await cdp.pressKey('Escape');
    const afterShareEscape = await waitFor(
      () =>
        cdp!.eval<{ shareClosed: boolean; wbOpen: boolean; notBody: boolean; activeDesc: string }>(`({
          shareClosed: !document.querySelector('[role="dialog"]:not([data-artifact-workbench="true"])'),
          wbOpen: Boolean(document.querySelector('[data-artifact-workbench="true"]')),
          notBody: document.activeElement !== document.body && document.activeElement !== document.documentElement,
          activeDesc: document.activeElement ? (document.activeElement.tagName + '#' + document.activeElement.id + '.' + document.activeElement.className) : 'null',
        })`),
      (s) => s.shareClosed && s.wbOpen && s.notBody,
    );
    assert.equal(afterShareEscape.shareClosed, true);
    assert.equal(afterShareEscape.wbOpen, true);
    assert.equal(
      afterShareEscape.notBody,
      true,
      `Closing ArtifactLanShareDialog must not drop focus to document.body (got ${afterShareEscape.activeDesc})`,
    );

    // ── 5b. Workbench header heading hierarchy, Label in Name, and inline rename focus restoration ──
    const wbTitleSemantics = await cdp.eval<{
      h2WrapsBtn: boolean;
      ariaLabel: string | null;
      visibleText: string;
    }>(`(() => {
      const btn = document.querySelector('[data-action="artifact-workbench-rename"]');
      const h2 = btn?.closest('h2');
      return {
        h2WrapsBtn: Boolean(btn && h2 && !btn.querySelector('h2')),
        ariaLabel: btn?.getAttribute('aria-label') ?? null,
        visibleText: btn?.textContent?.trim() ?? '',
      };
    })()`);
    assert.equal(wbTitleSemantics.h2WrapsBtn, true, 'Workbench <h2> must wrap rename button, not vice versa');
    assert.ok(
      wbTitleSemantics.ariaLabel?.startsWith(wbTitleSemantics.visibleText),
      `Workbench rename button aria-label (${wbTitleSemantics.ariaLabel}) must start with visible title (${wbTitleSemantics.visibleText})`,
    );

    const openWorkbenchRename = async () => {
      await cdp!.eval(`document.querySelector('[data-action="artifact-workbench-rename"]')?.click()`);
      const focused = await waitFor(
        () =>
          cdp!.eval<boolean>(
            `Boolean(document.activeElement?.closest?.('.hi0-art-workbench-bar__title-edit') && document.activeElement?.tagName === 'INPUT')`,
          ),
        Boolean,
      );
      assert.equal(focused, true, 'Workbench inline rename input must receive focus');
    };

    // Workbench Escape restores focus to title rename button without closing workbench
    await openWorkbenchRename();
    await cdp.pressKey('Escape');
    const wbEscapeFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; wbOpen: boolean; onTitleBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-art-workbench-bar__title-edit'),
          wbOpen: Boolean(document.querySelector('[data-artifact-workbench="true"]')),
          onTitleBtn: document.activeElement?.getAttribute?.('data-action') === 'artifact-workbench-rename',
        })`),
      (s) => s.closed && s.wbOpen && s.onTitleBtn,
    );
    assert.equal(wbEscapeFocus.closed, true);
    assert.equal(wbEscapeFocus.wbOpen, true);
    assert.equal(wbEscapeFocus.onTitleBtn, true, 'Escape in workbench rename must restore focus to title trigger button');

    // Workbench Enter restores focus to title rename button
    await openWorkbenchRename();
    await cdp.pressKey('Enter');
    const wbEnterFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onTitleBtn: boolean }>(`({
          closed: !document.querySelector('.hi0-art-workbench-bar__title-edit'),
          onTitleBtn: document.activeElement?.getAttribute?.('data-action') === 'artifact-workbench-rename',
        })`),
      (s) => s.closed && s.onTitleBtn,
    );
    assert.equal(wbEnterFocus.closed, true);
    assert.equal(wbEnterFocus.onTitleBtn, true, 'Enter in workbench rename must restore focus to title trigger button');

    // Workbench pointer blur to another control keeps focus on the clicked control
    await openWorkbenchRename();
    await cdp.eval(`document.querySelector('.hi0-art-menu-trigger')?.focus()`);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const wbBlurFocus = await waitFor(
      () =>
        cdp!.eval<{ closed: boolean; onMenuTrigger: boolean }>(`({
          closed: !document.querySelector('.hi0-art-workbench-bar__title-edit'),
          onMenuTrigger: Boolean(document.activeElement?.classList?.contains('hi0-art-menu-trigger')),
        })`),
      (s) => s.closed && s.onMenuTrigger,
    );
    assert.equal(wbBlurFocus.closed, true);
    assert.equal(wbBlurFocus.onMenuTrigger, true, 'Blurring workbench rename to menu trigger must keep focus on menu trigger');

    // ── 6. Final Escape closes ArtifactWorkbenchOverlay and restores focus to #desktop-card-btn ──
    await cdp.pressKey('Escape');
    const afterWbEscape = await waitFor(
      () =>
        cdp!.eval<{ wbClosed: boolean; stageInert: boolean; activeId: string | null }>(`({
          wbClosed: !document.querySelector('[data-artifact-workbench="true"]'),
          stageInert: Boolean(document.getElementById('desktop-stage-layer')?.inert),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => s.wbClosed && !s.stageInert && s.activeId === 'desktop-card-btn',
    );
    assert.equal(afterWbEscape.wbClosed, true);
    assert.equal(afterWbEscape.stageInert, false);
    assert.equal(afterWbEscape.activeId, 'desktop-card-btn');
  } finally {
    cdp?.close();
    if (chrome) {
      chrome.kill('SIGKILL');
    }
    await vite.close();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});
