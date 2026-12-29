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

  async pressKey(key: 'Enter' | ' ' | 'ArrowDown' | 'ArrowUp' | 'Escape'): Promise<void> {
    const meta: Record<
      'Enter' | ' ' | 'ArrowDown' | 'ArrowUp' | 'Escape',
      { code: string; keyCode: number; text?: string }
    > = {
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      ' ': { code: 'Space', keyCode: 32, text: ' ' },
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 },
      Escape: { code: 'Escape', keyCode: 27 },
    };
    const { code, keyCode, text } = meta[key];
    await this.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      text,
      unmodifiedText: text,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
  }

  async clickPoint(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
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

function parseRgb(color: string): [number, number, number] | null {
  const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('DialogContent exposes shared portal container context used by DropdownMenu.Portal and menuitem focus rings are defined', () => {
  const dialogSrc = readFileSync(
    resolve(consoleRoot, 'src/components/arc/dialog/dialog.tsx'),
    'utf8',
  );
  assert.match(dialogSrc, /DialogPortalContainerContext\s*=\s*createContext<HTMLElement \| null>\(null\)/);
  assert.match(dialogSrc, /export function useDialogPortalContainer\(\): HTMLElement \| null/);
  assert.match(dialogSrc, /<DialogPortalContainerContext\.Provider value=\{portalContainer\}>/);

  const dropdownSrc = readFileSync(
    resolve(consoleRoot, 'src/components/arc/dropdown-menu/dropdown-menu.tsx'),
    'utf8',
  );
  assert.match(dropdownSrc, /useDialogPortalContainer/);
  assert.match(dropdownSrc, /function DropdownMenuPortal\(/);
  assert.match(dropdownSrc, /Portal:\s*DropdownMenuPortal/);

  const arcCss = readFileSync(resolve(consoleRoot, 'src/ui/arc.css'), 'utf8');
  assert.match(
    arcCss,
    /\[role="menuitem"\]\[data-highlighted\]:not\(\[data-disabled\]\)\s*\{[\s\S]*?outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+var\(--hi0-focus-ring,\s*var\(--hi0-accent\)\);[\s\S]*?outline-offset:\s*-2px;/,
  );
  assert.match(
    arcCss,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\[role="menuitem"\]\[data-highlighted\]:not\(\[data-disabled\]\)\s*\{[\s\S]*?outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+Highlight;[\s\S]*?outline-offset:\s*-2px;/,
  );

  const settingsCss = readFileSync(
    resolve(consoleRoot, 'src/settings/settings-macos.css'),
    'utf8',
  );
  const copyItemBlock = settingsCss.match(/\.hi0-macset__copy-item\s*\{[\s\S]*?\}/);
  assert.ok(copyItemBlock, 'Expected .hi0-macset__copy-item rule');
  assert.doesNotMatch(copyItemBlock[0], /outline:\s*none/, '.hi0-macset__copy-item must not suppress outline');
  assert.match(
    settingsCss,
    /\.hi0-macset__copy-item\[data-highlighted\]:not\(\[data-disabled\]\)\s*\{[\s\S]*?outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+var\(--hi0-focus-ring,\s*var\(--hi0-accent\)\);[\s\S]*?outline-offset:\s*-2px;/,
  );
  assert.match(
    settingsCss,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.hi0-macset__copy-item\[data-highlighted\]:not\(\[data-disabled\]\)\s*\{[\s\S]*?outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+Highlight;[\s\S]*?outline-offset:\s*-2px;/,
  );
});

test('ExternalAgentAccessRow dropdown portals inside DialogContent with keyboard, pointer, Escape, aria-hidden, and forced-colors compliance in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { Dialog, DialogContent, LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { I18nProvider } from '/src/i18n/index.tsx';
import { ExternalAgentAccessRow } from '/src/settings/ExternalAgentAccessRow.tsx';
import { ESCAPE_LAYER_PRIORITY, useEscapeLayer } from '/src/lib/escape-stack.ts';

// Mock clipboard and hub fetch so copy actions are deterministic offline
window.__copiedPayloads = [];
Object.defineProperty(navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (text) => {
      window.__copiedPayloads.push(text);
    },
  },
});

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  if (url.includes('/api/system/external-agent-access')) {
    return new Response(JSON.stringify({ ok: true, enabled: true, endpoint: 'http://127.0.0.1:1108/mcp' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (url.includes('/api/users')) {
    return new Response(
      JSON.stringify({
        ok: true,
        user: { id: 'settings-mcp', enabled: true, lastSeenAt: null },
        token: 'hi0_test_token_123',
        users: [{ id: 'settings-mcp', displayName: 'Manual MCP Client', enabled: true, lastSeenAt: null }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return origFetch(input, init);
};

function SettingsDropdownHarness() {
  const [open, setOpen] = useState(true);
  const [route, setRoute] = useState('root'); // 'root' | 'mcp'

  useEscapeLayer(open, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    setOpen(false);
  });

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <div id="desktop-shell">
            <button id="reopen-settings" type="button" onClick={() => setOpen(true)}>
              Open Settings
            </button>
            <button id="switch-root" type="button" onClick={() => setRoute('root')}>
              Root
            </button>
            <button id="switch-mcp" type="button" onClick={() => setRoute('mcp')}>
              MCP Subpage
            </button>
            <div id="settings-state" data-open={String(open)} data-route={route} />

            <Dialog open={open} onOpenChange={setOpen}>
              <DialogContent
                layout="sheet"
                hideHeader
                title="Settings"
                aria-label="Settings"
                overlayClassName="hi0-macset-backdrop"
                dragStripZIndex={4452}
                className="hi0-macset-shell"
                onEscapeKeyDown={(ev) => ev.preventDefault()}
                onPointerDownOutside={(ev) => {
                  const target = ev.detail?.originalEvent?.target ?? ev.target;
                  if (target?.closest?.('.hi0-stmp__popover')) {
                    ev.preventDefault();
                  }
                }}
                onInteractOutside={(ev) => {
                  const target = ev.detail?.originalEvent?.target ?? ev.target;
                  if (target?.closest?.('.hi0-stmp__popover')) {
                    ev.preventDefault();
                  }
                }}
              >
                <div className="hi0-macset">
                  <div className="hi0-macset__main">
                    <header className="hi0-macset__topbar">
                      <h2 className="hi0-macset__title">
                        {route === 'root' ? 'Settings' : 'External AI Apps'}
                      </h2>
                      <button
                        id="route-toggle"
                        type="button"
                        onClick={() => setRoute((r) => (r === 'root' ? 'mcp' : 'root'))}
                      >
                        Switch Route
                      </button>
                    </header>
                    <div className="hi0-macset__scroll">
                      <div className="hi0-macset__stack">
                        <section className="hi0-macset__section">
                          <div className="hi0-macset__group">
                            {route === 'root' ? (
                              <ExternalAgentAccessRow
                                active={open}
                                onOpenConnectApps={() => setRoute('mcp')}
                              />
                            ) : (
                              <ExternalAgentAccessRow active={open} />
                            )}
                          </div>
                        </section>
                      </div>
                    </div>
                  </div>
                </div>
              </DialogContent>
            </Dialog>
          </div>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<SettingsDropdownHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-dropdown-portal-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-dropdown-portal'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    server: {
      port: 41500 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'dropdown-portal-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__dropdown_portal_test__.html') {
              const rawHtml =
                '<!doctype html><html data-theme="light"><body><div id="root"></div><script type="module" src="/__dropdown_portal_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__dropdown_portal_test__.tsx') return '/__dropdown_portal_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__dropdown_portal_test__.tsx') return harnessCode;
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

    const cdpPort = 39600 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1100,820',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__dropdown_portal_test__.html`,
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

    // Wait for Settings dialog and copy trigger to mount and entrance animation to settle
    const ready = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('.hi0-macset-shell') && document.querySelector('.hi0-macset__copy-trigger'))`,
        ),
      Boolean,
      25_000,
    );
    assert.equal(ready, true, 'Settings dialog and copy trigger must mount');

    const settledTransform = await waitFor(
      () =>
        cdp!.eval<string>(
          `getComputedStyle(document.querySelector('.hi0-macset-shell')).transform`,
        ),
      (tr) => tr === 'none',
      3000,
    );
    assert.equal(settledTransform, 'none', 'DialogContent must settle to transform: none so fixed popper is not clipped');

    async function verifyRouteFlow(routeName: 'root' | 'mcp', expectedItemCount: number) {
      // 1. Open via Enter, Space, and ArrowDown — each must open menu inside DialogContent and focus first item
      for (const triggerKey of ['Enter', ' ', 'ArrowDown'] as const) {
        await cdp!.eval(`document.querySelector('.hi0-macset__copy-trigger').focus()`);
        await cdp!.pressKey(triggerKey);

        const openState = await waitFor(
          () =>
            cdp!.eval<{
              dialogOpen: boolean;
              menuExists: boolean;
              containedInDialog: boolean;
              ariaHiddenOnMenuOrAncestorInDialog: boolean;
              itemCount: number;
              activeAction: string | null;
              firstHighlighted: boolean;
              menuWidth: number;
              menuHeight: number;
            }>(`(() => {
              const dialog = document.querySelector('.hi0-macset-shell');
              const menu = document.querySelector('.hi0-macset__copy-menu');
              const items = Array.from(document.querySelectorAll('.hi0-macset__copy-item'));
              let hidden = false;
              let cur = menu;
              while (cur && cur !== dialog && cur !== document.body) {
                if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') hidden = true;
                cur = cur.parentElement;
              }
              const rect = menu?.getBoundingClientRect();
              return {
                dialogOpen: document.getElementById('settings-state')?.getAttribute('data-open') === 'true',
                menuExists: Boolean(menu),
                containedInDialog: Boolean(dialog && menu && dialog.contains(menu)),
                ariaHiddenOnMenuOrAncestorInDialog: hidden,
                itemCount: items.length,
                activeAction: document.activeElement?.getAttribute?.('data-action') ?? null,
                firstHighlighted: items[0]?.hasAttribute('data-highlighted') ?? false,
                menuWidth: rect?.width ?? 0,
                menuHeight: rect?.height ?? 0,
              };
            })()`),
          (s) => s.menuExists && s.activeAction === 'copy-mcp-standard' && s.firstHighlighted,
        );

        assert.equal(openState.dialogOpen, true, `[${routeName}/${triggerKey}] SettingsModal must stay open`);
        assert.equal(openState.menuExists, true, `[${routeName}/${triggerKey}] Copy menu must open`);
        assert.equal(
          openState.containedInDialog,
          true,
          `[${routeName}/${triggerKey}] Copy menu must portal inside DialogContent`,
        );
        assert.equal(
          openState.ariaHiddenOnMenuOrAncestorInDialog,
          false,
          `[${routeName}/${triggerKey}] Copy menu must not be aria-hidden`,
        );
        assert.equal(openState.itemCount, expectedItemCount);
        assert.equal(openState.activeAction, 'copy-mcp-standard');
        assert.ok(openState.menuWidth > 150 && openState.menuHeight > 80, 'Menu must not be clipped');

        // Escape must close ONLY the menu and return focus to .hi0-macset__copy-trigger
        await cdp!.pressKey('Escape');
        const afterEscape = await waitFor(
          () =>
            cdp!.eval<{
              dialogOpen: boolean;
              menuExists: boolean;
              activeIsTrigger: boolean;
            }>(`({
              dialogOpen: document.getElementById('settings-state')?.getAttribute('data-open') === 'true',
              menuExists: Boolean(document.querySelector('.hi0-macset__copy-menu')),
              activeIsTrigger: document.activeElement === document.querySelector('.hi0-macset__copy-trigger'),
            })`),
          (s) => !s.menuExists && s.activeIsTrigger,
        );
        assert.equal(afterEscape.dialogOpen, true, `[${routeName}/${triggerKey}] Escape must not close SettingsModal`);
        assert.equal(afterEscape.menuExists, false, `[${routeName}/${triggerKey}] Escape must close copy menu`);
        assert.equal(
          afterEscape.activeIsTrigger,
          true,
          `[${routeName}/${triggerKey}] Escape must restore focus to .hi0-macset__copy-trigger`,
        );
      }

      // 2. ArrowDown / ArrowUp navigation + focus ring contrast + forced-colors + Enter copy + live announcement
      await cdp!.eval(`document.querySelector('.hi0-macset__copy-trigger').focus()`);
      await cdp!.pressKey('Enter');
      await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.getAttribute?.('data-action') ?? null`),
        (a) => a === 'copy-mcp-standard',
      );

      // Check standard light theme focus ring on highlighted item
      const focusRingStyle = await cdp!.eval<{
        outlineStyle: string;
        outlineWidth: string;
        outlineOffset: string;
        outlineColor: string;
        bgColor: string;
      }>(`(() => {
        const item = document.querySelector('.hi0-macset__copy-item[data-highlighted]');
        const cs = getComputedStyle(item);
        return {
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
          outlineOffset: cs.outlineOffset,
          outlineColor: cs.outlineColor,
          bgColor: cs.backgroundColor,
        };
      })()`);
      assert.equal(focusRingStyle.outlineStyle, 'solid', `[${routeName}] Highlighted menuitem must have solid outline`);
      assert.equal(focusRingStyle.outlineWidth, '2px', `[${routeName}] Highlighted menuitem must have 2px outline`);
      assert.equal(focusRingStyle.outlineOffset, '-2px', `[${routeName}] Highlighted menuitem must have -2px outline-offset`);
      const ringRgb = parseRgb(focusRingStyle.outlineColor);
      const bgRgb = parseRgb(focusRingStyle.bgColor);
      assert.ok(ringRgb && bgRgb, `Expected RGB values for ring (${focusRingStyle.outlineColor}) and bg (${focusRingStyle.bgColor})`);
      const ratio = contrastRatio(ringRgb, bgRgb);
      assert.ok(
        ratio >= 3.0,
        `[${routeName}] Focus ring contrast ${ratio.toFixed(2)}:1 must be >= 3:1 (ring=${focusRingStyle.outlineColor}, bg=${focusRingStyle.bgColor})`,
      );

      // Check emulated forced-colors: active
      await cdp!.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'forced-colors', value: 'active' }],
      });
      const forcedStyle = await cdp!.eval<{
        matchesForcedColors: boolean;
        outlineStyle: string;
        outlineWidth: string;
        outlineOffset: string;
      }>(`(() => {
        const item = document.querySelector('.hi0-macset__copy-item[data-highlighted]');
        const cs = getComputedStyle(item);
        return {
          matchesForcedColors: window.matchMedia('(forced-colors: active)').matches,
          outlineStyle: cs.outlineStyle,
          outlineWidth: cs.outlineWidth,
          outlineOffset: cs.outlineOffset,
        };
      })()`);
      assert.equal(forcedStyle.matchesForcedColors, true);
      assert.equal(forcedStyle.outlineStyle, 'solid', `[${routeName}] forced-colors must keep solid Highlight outline`);
      assert.equal(forcedStyle.outlineWidth, '2px');
      assert.equal(forcedStyle.outlineOffset, '-2px');
      await cdp!.send('Emulation.setEmulatedMedia', { features: [] });

      // ArrowDown twice -> copy-mcp-vscode -> copy-mcp-bare-url, then ArrowUp -> copy-mcp-vscode, then ArrowDown -> copy-mcp-bare-url
      await cdp!.pressKey('ArrowDown');
      const secondAction = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.getAttribute?.('data-action') ?? null`),
        (a) => a === 'copy-mcp-vscode',
      );
      assert.equal(secondAction, 'copy-mcp-vscode');

      await cdp!.pressKey('ArrowDown');
      const thirdAction = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.getAttribute?.('data-action') ?? null`),
        (a) => a === 'copy-mcp-bare-url',
      );
      assert.equal(thirdAction, 'copy-mcp-bare-url');

      await cdp!.pressKey('ArrowUp');
      const backToSecond = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.getAttribute?.('data-action') ?? null`),
        (a) => a === 'copy-mcp-vscode',
      );
      assert.equal(backToSecond, 'copy-mcp-vscode');

      await cdp!.pressKey('ArrowDown');
      await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.getAttribute?.('data-action') ?? null`),
        (a) => a === 'copy-mcp-bare-url',
      );

      // Press Enter to copy bare URL and verify live announcement + SettingsModal remains open
      const countBeforeEnter = await cdp!.eval<number>(`window.__copiedPayloads.length`);
      await cdp!.pressKey('Enter');
      const afterEnterCopy = await waitFor(
        () =>
          cdp!.eval<{
            dialogOpen: boolean;
            menuExists: boolean;
            copiedCount: number;
            lastPayload: string | null;
            politeText: string;
          }>(`({
            dialogOpen: document.getElementById('settings-state')?.getAttribute('data-open') === 'true',
            menuExists: Boolean(document.querySelector('.hi0-macset__copy-menu')),
            copiedCount: window.__copiedPayloads.length,
            lastPayload: window.__copiedPayloads[window.__copiedPayloads.length - 1] ?? null,
            politeText: Array.from(document.querySelectorAll('[aria-live="polite"]')).map((n) => n.textContent || '').join(' ').trim(),
          })`),
        (s) => s.copiedCount > countBeforeEnter && !s.menuExists && s.politeText.length > 0,
      );
      assert.equal(afterEnterCopy.dialogOpen, true, `[${routeName}] Enter copy must keep SettingsModal open`);
      assert.equal(afterEnterCopy.lastPayload, 'http://127.0.0.1:1108/mcp');
      assert.ok(afterEnterCopy.politeText.length > 0, `[${routeName}] Copy must announce confirmation via useLiveAnnouncer`);

      // 3. Pointer click on trigger + pointer click on a copy menu item must execute copy without closing SettingsModal
      const triggerRect = await cdp!.eval<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('.hi0-macset__copy-trigger').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await cdp!.clickPoint(triggerRect.x, triggerRect.y);
      await waitFor(
        () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-macset__copy-item[data-action="copy-mcp-bare-url"]'))`),
        Boolean,
      );

      const itemRect = await cdp!.eval<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('.hi0-macset__copy-item[data-action="copy-mcp-bare-url"]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      const countBeforeClick = await cdp!.eval<number>(`window.__copiedPayloads.length`);
      await cdp!.clickPoint(itemRect.x, itemRect.y);

      const afterPointerClick = await waitFor(
        () =>
          cdp!.eval<{
            dialogOpen: boolean;
            menuExists: boolean;
            copiedCount: number;
          }>(`({
            dialogOpen: document.getElementById('settings-state')?.getAttribute('data-open') === 'true',
            menuExists: Boolean(document.querySelector('.hi0-macset__copy-menu')),
            copiedCount: window.__copiedPayloads.length,
          })`),
        (s) => s.copiedCount > countBeforeClick && !s.menuExists,
      );
      assert.equal(
        afterPointerClick.dialogOpen,
        true,
        `[${routeName}] Clicking a copy menu item must NOT dismiss SettingsModal`,
      );
      assert.equal(afterPointerClick.copiedCount, countBeforeClick + 1);
    }

    // Verify Root Settings route (4 items: standard, vscode, bare-url, open-connect-ai-apps)
    await verifyRouteFlow('root', 4);

    // Switch to External AI Apps subpage route (3 items: standard, vscode, bare-url)
    await cdp.eval(`document.getElementById('route-toggle').click()`);
    await waitFor(
      () => cdp!.eval<string | null>(`document.getElementById('settings-state')?.getAttribute('data-route') ?? null`),
      (r) => r === 'mcp',
    );
    await verifyRouteFlow('mcp', 3);
  } finally {
    cdp?.close();
    if (chrome && !chrome.killed) {
      chrome.kill('SIGKILL');
    }
    await vite.close();
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
});
