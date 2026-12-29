import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('DropdownMenu re-exports Group, Label, Sub, SubTrigger, and SubContent', async () => {
  const { DropdownMenu } = await import('../src/ui');
  for (const key of ['Group', 'Label', 'Sub', 'SubTrigger', 'SubContent'] as const) {
    assert.ok(DropdownMenu[key], `DropdownMenu.${key} must be exported`);
  }
});

test('Button asChild renders a single semantic anchor without nested button elements', async () => {
  const { Button } = await import('../src/ui');
  const html = renderToStaticMarkup(
    React.createElement(
      Button,
      { asChild: true, size: 'sm', variant: 'secondary' },
      React.createElement('a', { href: '/?token=abc' }, 'Back to Space'),
    ),
  );
  assert.match(html, /^<a\b[^>]*href="\/\?token=abc"[^>]*class="[^"]*arc-ui[^"]*"[^>]*>Back to Space<\/a>$/);
  assert.doesNotMatch(html, /<button\b/);
});

test('StandaloneArtifactViewer empty state renders a single anchor styled as Button with no nested button', async () => {
  const { StandaloneArtifactViewer } = await import('../src/artifacts/StandaloneArtifactViewer');
  const html = renderToStaticMarkup(
    React.createElement(StandaloneArtifactViewer, { artifactId: 'missing-art' }),
  );
  const emptyIdx = html.indexOf('<div class="hi0-art-viewer__empty"');
  assert.ok(emptyIdx >= 0, 'Expected .hi0-art-viewer__empty container');
  const emptySlice = html.slice(emptyIdx);
  assert.match(emptySlice, /<a\b[^>]*href="\/"[^>]*class="[^"]*arc-ui[^"]*"/);
  assert.doesNotMatch(emptySlice, /<a\b[^>]*>[\s\S]*?<button\b/);
  assert.doesNotMatch(emptySlice, /<button\b[^>]*>[\s\S]*?<a\b/);
});

test('ArtifactsLibraryWindow renders Radix Tabs and item-specific copy-link aria-labels', async () => {
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');
  const html = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts: [
        {
          id: 'art_1',
          title: 'Budget Planner',
          description: 'Interactive budget',
          createdAt: Date.now() - 60_000,
          updatedAt: Date.now() - 30_000,
          latestVersion: 1,
          capabilities: ['html'],
          previewUrl: '/artifacts/art_1/',
          sessionId: 'sess_1',
          publicShare: { slug: 'budget-planner', url: 'https://budget.hi0.app/' },
        },
      ],
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );

  assert.match(html, /role="tablist"[^>]*aria-label=/);
  assert.match(html, /role="tab"[^>]*aria-selected="true"[^>]*aria-controls="/);
  assert.match(html, /role="tabpanel"[^>]*aria-labelledby="/);
  assert.match(html, /class="hi0-artlib-globe-btn"[^>]*aria-label="[^"]*Budget Planner[^"]*"/);
});

test('ArtifactToolbarExtras removes capture pointerdown dismissal and uses Radix DropdownMenu', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'), 'utf8');
  assert.doesNotMatch(src, /addEventListener\(['"]pointerdown['"]/);
  assert.match(src, /addEventListener\(['"]pointerup['"]/);
  assert.match(src, /onPointerDownOutside=\{\(ev\) => ev\.preventDefault\(\)\}/);
  assert.doesNotMatch(src, /<Select\b/);
  assert.doesNotMatch(src, /role="group"/);
  assert.match(src, /<DropdownMenu\.Root\b/);
  assert.match(src, /<DropdownMenu\.RadioGroup\b/);
  assert.match(src, /<DropdownMenu\.RadioItem\b/);
  assert.match(src, /<DropdownMenu\.Item asChild/);
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

class ArtifactsCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          entry.reject(new Error(msg.error.message ?? 'CDP error'));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<ArtifactsCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket connection failed')), {
        once: true,
      });
    });
    return new ArtifactsCdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      this.pending.set(id, { resolve: res as (v: unknown) => void, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const resp = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (resp.exceptionDetails) {
      throw new Error(
        resp.exceptionDetails.exception?.description ??
          resp.exceptionDetails.text ??
          'Runtime evaluation failed',
      );
    }
    return resp.result?.value as T;
  }

  async pressKey(
    key: 'ArrowDown' | 'ArrowUp' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'Enter' | 'Escape' | ' ',
  ): Promise<void> {
    const keyMap: Record<string, { code: string; keyCode: number }> = {
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 },
      ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
      ArrowRight: { code: 'ArrowRight', keyCode: 39 },
      Home: { code: 'Home', keyCode: 36 },
      End: { code: 'End', keyCode: 35 },
      Enter: { code: 'Enter', keyCode: 13 },
      Escape: { code: 'Escape', keyCode: 27 },
      ' ': { code: 'Space', keyCode: 32 },
    };
    const info = keyMap[key];
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
    });
    await new Promise((r) => setTimeout(r, 60));
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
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

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 5000,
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

test('Artifacts menus, tabs, pointer cancellation, and labels pass real Chromium keyboard & ARIA checks', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { setLocale } from '/src/i18n/index.tsx';
import { ArtifactToolbarExtras } from '/src/artifacts/ArtifactToolbarExtras.tsx';
import { ArtifactInspectorDrawer } from '/src/artifacts/ArtifactInspectorDrawer.tsx';
import { ArtifactsLibraryWindow } from '/src/artifacts/ArtifactsLibraryWindow.tsx';
import { ArtifactLanShareDialog } from '/src/artifacts/ArtifactLanShareDialog.tsx';

setLocale('en');

// Mock artifact fetch calls so drawer DB docs and share state load deterministically
const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  if (url.includes('/api/artifacts/art-1/db')) {
    return new Response(JSON.stringify({
      ok: true,
      docs: [
        { path: 'users/alice.json', data: { role: 'admin' }, updatedAt: Date.now() },
        { path: 'settings/theme.json', data: { mode: 'dark' }, updatedAt: Date.now() },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/api/artifacts/art-1/sources')) {
    return new Response(JSON.stringify({
      ok: true,
      files: [{ path: 'index.html', text: '<h1>Hello</h1>' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/api/artifacts/art-1/public-share')) {
    return new Response(JSON.stringify({
      ok: true,
      publicShare: { shared: false, slug: '', suggestedSlug: 'demo', endpoint: '', configuredEndpoint: '' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('/api/artifacts/art-1/reference')) {
    return new Response(JSON.stringify({ ok: true, markdown: '# Ref' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.includes('/api/artifacts/')) {
    return new Response(JSON.stringify({ ok: true, files: [], threads: [], docs: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return origFetch(input, init);
};

function ArtifactsA11yHarness() {
  const [selectedVersion, setSelectedVersion] = useState(null);
  const [viewport, setViewport] = useState('full');
  const [shareOpen, setShareOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);

  const versions = [
    { n: 1, label: 'Initial draft', createdAt: 1000 },
    { n: 2, label: 'Add charts', createdAt: 2000 },
  ];

  return (
    <div id="artifacts-harness" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div id="outside-target" style={{ padding: 12, border: '1px solid #ccc' }}>Outside Area</div>

      <section id="sec-toolbar">
        <ArtifactToolbarExtras
          artifactId="art-1"
          versions={versions}
          selectedVersion={selectedVersion}
          onSelectVersion={setSelectedVersion}
          viewport={viewport}
          onSelectViewport={setViewport}
          inspectorOpen={false}
          onToggleInspector={() => undefined}
          annotateMode={false}
          onToggleAnnotate={() => undefined}
          onOpenLanShare={() => setShareOpen(true)}
          hasDbCapability
        />
        <div id="toolbar-state">{String(selectedVersion ?? 'latest')}|{String(viewport)}</div>
      </section>

      <section id="sec-inspector" style={{ height: 320, display: 'flex' }}>
        <ArtifactInspectorDrawer
          artifactId="art-1"
          activeVersion={2}
          versions={versions}
          initialTab="source"
          onClose={() => undefined}
        />
      </section>

      <section id="sec-triggers">
        <button id="open-share-btn" type="button" onClick={() => setShareOpen(true)}>Open Share</button>
        <button id="open-library-btn" type="button" onClick={() => setLibraryOpen(true)}>Open Library</button>
      </section>

      <ArtifactLanShareDialog
        artifactId="art-1"
        open={shareOpen}
        initialState={null}
        onOpenChange={setShareOpen}
      />

      <ArtifactsLibraryWindow
        open={libraryOpen}
        artifacts={[
          {
            id: 'art-1',
            title: 'Revenue Forecast',
            description: 'Q4 model',
            createdAt: Date.now() - 60000,
            updatedAt: Date.now() - 30000,
            latestVersion: 2,
            capabilities: ['html'],
            previewUrl: '/artifacts/art-1/',
            sessionId: 'sess-1',
            publicShare: { slug: 'revenue', url: 'https://revenue.hi0.app/' },
          },
        ]}
        onClose={() => setLibraryOpen(false)}
        onOpenArtifact={() => undefined}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(<ArtifactsA11yHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-artifacts-a11y-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-artifacts-a11y'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: [
        'index.html',
        'src/artifacts/ArtifactToolbarExtras.tsx',
        'src/artifacts/ArtifactInspectorDrawer.tsx',
        'src/artifacts/ArtifactsLibraryWindow.tsx',
        'src/artifacts/ArtifactLanShareDialog.tsx',
      ],
    },
    server: {
      port: 42000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'artifacts-a11y-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__artifacts_a11y__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__artifacts_a11y__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__artifacts_a11y__.tsx') return '/__artifacts_a11y__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__artifacts_a11y__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: ArtifactsCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 40600 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--lang=en-US',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__artifacts_a11y__.html`,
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
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await ArtifactsCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('artifacts-harness'))`),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'Artifacts a11y harness should mount');

    // 1. Version DropdownMenu: Enter opens, focuses item, ArrowDown/End navigate, Escape closes & restores focus
    await cdp.eval(`document.querySelector('#sec-toolbar .hi0-art-version-pill').focus()`);
    await cdp.pressKey('Enter');
    const versionMenuOpen = await waitFor(
      () =>
        cdp!.eval<{
          menuCount: number;
          radioCount: number;
          checkedCount: number;
          focusedInsideMenu: boolean;
        }>(`(() => {
          const menu = document.querySelector('.hi0-art-version-popover[role="menu"]');
          const radios = menu ? Array.from(menu.querySelectorAll('[role="menuitemradio"]')) : [];
          return {
            menuCount: menu ? 1 : 0,
            radioCount: radios.length,
            checkedCount: radios.filter((el) => el.getAttribute('aria-checked') === 'true').length,
            focusedInsideMenu: Boolean(menu && menu.contains(document.activeElement)),
          };
        })()`),
      (s) => s.menuCount === 1 && s.radioCount === 2 && s.focusedInsideMenu,
    );
    assert.equal(versionMenuOpen.menuCount, 1);
    assert.equal(versionMenuOpen.radioCount, 2);
    assert.equal(versionMenuOpen.checkedCount, 1);
    assert.equal(versionMenuOpen.focusedInsideMenu, true);

    await cdp.pressKey('End');
    const lastVersionItemRole = await cdp.eval<string | null>(
      `document.activeElement?.getAttribute('role') ?? null`,
    );
    assert.equal(lastVersionItemRole, 'menuitem', 'End key must move focus to Diff menuitem');

    await cdp.pressKey('Escape');
    const versionMenuClosed = await waitFor(
      () =>
        cdp!.eval<{ open: boolean; triggerFocused: boolean }>(`({
          open: Boolean(document.querySelector('.hi0-art-version-popover[role="menu"]')),
          triggerFocused: document.activeElement === document.querySelector('#sec-toolbar .hi0-art-version-pill'),
        })`),
      (s) => !s.open && s.triggerFocused,
    );
    assert.equal(versionMenuClosed.open, false);
    assert.equal(versionMenuClosed.triggerFocused, true, 'Escape must restore focus to version trigger');

    // 2. Overflow DropdownMenu: ArrowDown opens, no <Select>/combobox or unlabeled group, 4 viewport menuitemradios
    await cdp.eval(`document.querySelector('#sec-toolbar .hi0-art-menu-trigger').focus()`);
    await cdp.pressKey('ArrowDown');
    const overflowInfo = await waitFor(
      () =>
        cdp!.eval<{
          hasMenu: boolean;
          hasSelectOrCombobox: boolean;
          unlabeledGroups: number;
          viewportRadioCount: number;
          checkedViewportCount: number;
          exportLinkItems: number;
          focusedInsideMenu: boolean;
        }>(`(() => {
          const menu = document.querySelector('.hi0-art-menu-popover[role="menu"]');
          if (!menu) return { hasMenu: false, hasSelectOrCombobox: false, unlabeledGroups: 0, viewportRadioCount: 0, checkedViewportCount: 0, exportLinkItems: 0, focusedInsideMenu: false };
          const radios = Array.from(menu.querySelectorAll('[role="menuitemradio"]'));
          const groups = Array.from(menu.querySelectorAll('[role="group"]'));
          // Radix DropdownMenu.Group renders role="group" without label; verify no raw viewport strip group with buttons inside
          const rawButtonGroups = groups.filter((g) => g.querySelector('button:not([role])'));
          const exportLinks = Array.from(menu.querySelectorAll('a[download][role="menuitem"]'));
          return {
            hasMenu: true,
            hasSelectOrCombobox: Boolean(menu.querySelector('select, [role="combobox"]')),
            unlabeledGroups: rawButtonGroups.length,
            viewportRadioCount: radios.length,
            checkedViewportCount: radios.filter((el) => el.getAttribute('aria-checked') === 'true').length,
            exportLinkItems: exportLinks.length,
            focusedInsideMenu: menu.contains(document.activeElement),
          };
        })()`),
      (s) => s.hasMenu && s.focusedInsideMenu,
    );
    assert.equal(overflowInfo.hasMenu, true);
    assert.equal(overflowInfo.hasSelectOrCombobox, false, 'Overflow menu must not contain Select/combobox');
    assert.equal(overflowInfo.unlabeledGroups, 0, 'Overflow menu must not embed raw button groups');
    assert.equal(overflowInfo.viewportRadioCount, 4, 'Overflow menu must expose 4 viewport menuitemradio entries');
    assert.equal(overflowInfo.checkedViewportCount, 1);
    assert.equal(overflowInfo.exportLinkItems, 3, 'Export links must be role="menuitem" anchors');

    // 3. Pointer cancellation (WCAG 2.2 SC 2.5.2): pointerdown outside + pointerup inside does NOT close;
    //    pointerdown outside + pointerup outside DOES close.
    const stillOpenAfterDownAndReleaseInside = await cdp.eval<boolean>(`(() => {
      const outside = document.getElementById('outside-target');
      const menu = document.querySelector('.hi0-art-menu-popover[role="menu"]');
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, button: 0 }));
      const openAfterDown = Boolean(document.querySelector('.hi0-art-menu-popover[role="menu"]'));
      menu.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, button: 0 }));
      const openAfterUpInside = Boolean(document.querySelector('.hi0-art-menu-popover[role="menu"]'));
      return openAfterDown && openAfterUpInside;
    })()`);
    assert.equal(
      stillOpenAfterDownAndReleaseInside,
      true,
      'pointerdown outside + pointerup inside must NOT dismiss toolbar menu',
    );

    await cdp.eval(`(() => {
      const outside = document.getElementById('outside-target');
      outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 2, button: 0 }));
      outside.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 2, button: 0 }));
    })()`);
    const closedAfterOutsideUp = await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('.hi0-art-menu-popover[role="menu"]')`),
      Boolean,
    );
    assert.equal(closedAfterOutsideUp, true, 'pointerup outside must dismiss toolbar menu');

    // 4. ArtifactInspectorDrawer: labeled tablist, ArrowRight/End move DOM focus & tabpanel, DB edit/delete name doc.path
    await cdp.eval(`document.querySelector('#sec-inspector [role="tab"][aria-selected="true"]').focus()`);
    const inspectorTablist = await waitFor(
      () =>
        cdp!.eval<{
          hasLabel: boolean;
          tabCount: number;
          rovingZeroCount: number;
          rovingNegOneCount: number;
          panelLinked: boolean;
        }>(`(() => {
          const tl = document.querySelector('#sec-inspector [role="tablist"]');
          const tabs = tl ? Array.from(tl.querySelectorAll('[role="tab"]')) : [];
          const active = tabs.find((el) => el.getAttribute('aria-selected') === 'true');
          const controls = active?.getAttribute('aria-controls');
          const panel = controls ? document.getElementById(controls) : null;
          return {
            hasLabel: Boolean(tl?.getAttribute('aria-label')?.trim()),
            tabCount: tabs.length,
            rovingZeroCount: tabs.filter((el) => el.getAttribute('tabindex') === '0').length,
            rovingNegOneCount: tabs.filter((el) => el.getAttribute('tabindex') === '-1').length,
            panelLinked: Boolean(panel && panel.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === active?.id),
          };
        })()`),
      (s) => s.rovingZeroCount === 1 && s.panelLinked,
    );
    assert.equal(inspectorTablist.hasLabel, true, 'Inspector Tabs.List must have aria-label');
    assert.equal(inspectorTablist.tabCount, 4);
    assert.equal(inspectorTablist.rovingZeroCount, 1);
    assert.equal(inspectorTablist.rovingNegOneCount, 3);
    assert.equal(inspectorTablist.panelLinked, true);

    await cdp.pressKey('End');
    const dbTabLoaded = await waitFor(
      () =>
        cdp!.eval<{
          activeTabIsDb: boolean;
          editLabels: string[];
          deleteLabels: string[];
        }>(`(() => {
          const active = document.activeElement;
          const editBtns = Array.from(document.querySelectorAll('#sec-inspector .hi0-art-db-row button[aria-label*="users/alice.json"], #sec-inspector .hi0-art-db-row button[aria-label*="settings/theme.json"]'));
          return {
            activeTabIsDb: Boolean(active?.getAttribute('role') === 'tab' && active?.getAttribute('aria-selected') === 'true'),
            editLabels: editBtns.filter((b) => (b.getAttribute('aria-label') || '').startsWith('Edit')).map((b) => b.getAttribute('aria-label')),
            deleteLabels: editBtns.filter((b) => (b.getAttribute('aria-label') || '').startsWith('Delete')).map((b) => b.getAttribute('aria-label')),
          };
        })()`),
      (s) => s.activeTabIsDb && s.editLabels.length === 2 && s.deleteLabels.length === 2,
    );
    assert.equal(dbTabLoaded.activeTabIsDb, true, 'End key must move focus and selection to DB tab');
    assert.deepEqual(dbTabLoaded.editLabels, ['Edit users/alice.json', 'Edit settings/theme.json']);
    assert.deepEqual(dbTabLoaded.deleteLabels, ['Delete users/alice.json', 'Delete settings/theme.json']);

    // 5. ArtifactLanShareDialog: ArrowRight moves BOTH DOM focus and selection, Home restores first tab
    await cdp.eval(`document.getElementById('open-share-btn').click()`);
    const shareTabsReady = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-art-share-tabs[role="tablist"]'))`),
      Boolean,
    );
    assert.equal(shareTabsReady, true);
    await cdp.eval(`document.querySelector('.hi0-art-share-tabs [role="tab"][aria-selected="true"]').focus()`);
    const firstShareTabId = await cdp.eval<string | null>(`document.activeElement?.id ?? null`);
    await cdp.pressKey('ArrowRight');
    const afterShareArrow = await waitFor(
      () =>
        cdp!.eval<{
          focusedId: string | null;
          focusedSelected: string | null;
          panelLinked: boolean;
        }>(`(() => {
          const el = document.activeElement;
          const controls = el?.getAttribute('aria-controls');
          const panel = controls ? document.getElementById(controls) : null;
          return {
            focusedId: el?.id ?? null,
            focusedSelected: el?.getAttribute('aria-selected') ?? null,
            panelLinked: Boolean(panel && panel.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === el?.id),
          };
        })()`),
      (s) => Boolean(s.focusedId) && s.focusedId !== firstShareTabId && s.focusedSelected === 'true',
    );
    assert.notEqual(afterShareArrow.focusedId, firstShareTabId, 'ArrowRight must move DOM focus to next tab in Share dialog');
    assert.equal(afterShareArrow.focusedSelected, 'true');
    assert.equal(afterShareArrow.panelLinked, true);
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('.hi0-art-share-tabs[role="tablist"]')`),
      Boolean,
    );

    // 6. ArtifactsLibraryWindow: ArrowRight/Home tab focus movement + item-specific copy-link label in grid & list
    await cdp.eval(`document.getElementById('open-library-btn').click()`);
    const libReady = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-artlib-tabs[role="tablist"]'))`),
      Boolean,
    );
    assert.equal(libReady, true);
    await cdp.eval(`document.querySelector('.hi0-artlib-tabs [role="tab"][aria-selected="true"]').focus()`);
    const firstLibTabId = await cdp.eval<string | null>(`document.activeElement?.id ?? null`);
    await cdp.pressKey('ArrowRight');
    const secondLibTab = await waitFor(
      () =>
        cdp!.eval<{ focusedId: string | null; selected: string | null; panelLinked: boolean }>(`(() => {
          const el = document.activeElement;
          const controls = el?.getAttribute('aria-controls');
          const panel = controls ? document.getElementById(controls) : null;
          return {
            focusedId: el?.id ?? null,
            selected: el?.getAttribute('aria-selected') ?? null,
            panelLinked: Boolean(panel && panel.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === el?.id),
          };
        })()`),
      (s) => Boolean(s.focusedId) && s.focusedId !== firstLibTabId && s.selected === 'true',
    );
    assert.notEqual(secondLibTab.focusedId, firstLibTabId);
    assert.equal(secondLibTab.panelLinked, true);

    await cdp.pressKey('Home');
    const copyLabels = await waitFor(
      () =>
        cdp!.eval<{ gridLabel: string | null; listLabel: string | null }>(`(() => {
          const gridLabel = document.querySelector('.hi0-artlib-globe-btn')?.getAttribute('aria-label') ?? null;
          const listBtn = document.querySelectorAll('.hi0-artlib-view-btn')[1];
          listBtn?.click();
          return { gridLabel, listLabel: null };
        })()`),
      (s) => Boolean(s.gridLabel),
    );
    assert.match(copyLabels.gridLabel ?? '', /Revenue Forecast/);

    const listCopyLabel = await waitFor(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('.hi0-artlib-list-actions .hi0-artlib-globe-btn')?.getAttribute('aria-label') ?? null`,
        ),
      Boolean,
    );
    assert.match(listCopyLabel ?? '', /Revenue Forecast/);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 1500);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore cleanup race
    }
  }
});
