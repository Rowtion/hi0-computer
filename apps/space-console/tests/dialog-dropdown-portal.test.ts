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
  const chromeBin = findChromiumBinary();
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

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-dropdown-portal-',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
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

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const baseUrl = vite.baseUrl;

    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      windowSize: '1100,820',
      url: `${baseUrl}/__dropdown_portal_test__.html`,
      prefix: 'hi0-dropdown-portal-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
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
    chrome?.cleanup();
    await vite.close();
  }
});

test('SystemContextMenu supports portalContainer and App.tsx portals Launchpad tile menus with backdrop click guard', () => {
  const ctxMenuSrc = readFileSync(
    resolve(consoleRoot, 'src/SystemContextMenu.tsx'),
    'utf8',
  );
  assert.match(ctxMenuSrc, /portalContainer\?:\s*HTMLElement\s*\|\s*null;/);
  assert.match(ctxMenuSrc, /closest<HTMLElement>\('\[role="dialog"\]\[aria-modal="true"\]'\)/);
  assert.match(ctxMenuSrc, /<DropdownMenu\.Portal\s+container=\{portalContainer\}>/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /const launcherRef\s*=\s*useRef<HTMLDivElement>\(null\)/);
  assert.match(appSrc, /const suppressLauncherBackdropClickRef\s*=\s*useRef\(false\)/);
  assert.match(appSrc, /portalContainer:\s*source\s*===\s*'launcher'\s*\?\s*launcherRef\.current\s*:\s*null/);
  assert.match(
    appSrc,
    /ref=\{launcherRef\}[\s\S]*?className="hi0-launcher"[\s\S]*?onPointerDownCapture=\{\(\)\s*=>\s*\{[\s\S]*?suppressLauncherBackdropClickRef\.current\s*=\s*Boolean\(contextMenu\);/,
  );
  assert.match(
    appSrc,
    /if\s*\(suppressLauncherBackdropClickRef\.current\)\s*\{[\s\S]*?suppressLauncherBackdropClickRef\.current\s*=\s*false;[\s\S]*?return;/,
  );
});

test('Launchpad tile SystemContextMenu portals inside .hi0-launcher, preserves focus navigation, unwinds Escape, and requires two backdrop clicks in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation } from 'motion/react';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import '/src/console.css';
import { OverlayDialog, LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { I18nProvider } from '/src/i18n/index.tsx';
import { SystemContextMenu } from '/src/SystemContextMenu.tsx';
import { ESCAPE_LAYER_PRIORITY, hasHigherEscapeLayer } from '/src/lib/escape-stack.ts';

window.__selectedActions = [];

function LaunchpadContextMenuHarness() {
  const [launcherOpen, setLauncherOpen] = useState(true);
  const [contextMenu, setContextMenu] = useState(null);
  const searchInputRef = useRef(null);
  const launcherRef = useRef(null);
  const suppressLauncherBackdropClickRef = useRef(false);

  const openTileMenu = (ev, useExplicitPortalContainer) => {
    const triggerEl = ev.currentTarget;
    const rect = triggerEl.getBoundingClientRect();
    setContextMenu({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4),
      triggerEl,
      portalContainer: useExplicitPortalContainer ? launcherRef.current : undefined,
      ariaLabel: 'Terminal actions',
      items: [
        {
          type: 'item',
          id: 'open',
          label: 'Open',
          onSelect: () => window.__selectedActions.push('open'),
        },
        {
          type: 'item',
          id: 'pin',
          label: 'Pin to Dock',
          onSelect: () => window.__selectedActions.push('pin'),
        },
        { type: 'separator', id: 'sep-1' },
        {
          type: 'item',
          id: 'uninstall',
          label: 'Uninstall',
          tone: 'danger',
          onSelect: () => window.__selectedActions.push('uninstall'),
        },
      ],
    });
  };

  return (
    <LazyMotion features={domAnimation}>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <div id="desktop-shell">
            <button id="reopen-launcher" type="button" onClick={() => setLauncherOpen(true)}>
              Open Launchpad
            </button>
            <div
              id="launcher-state"
              data-open={String(launcherOpen)}
              data-menu-open={String(Boolean(contextMenu))}
            />

            <OverlayDialog
              open={launcherOpen}
              onOpenChange={setLauncherOpen}
              aria-label="Applications"
              onEscapeKeyDown={(ev) => {
                if (hasHigherEscapeLayer(ESCAPE_LAYER_PRIORITY.LAUNCHER)) {
                  ev.preventDefault();
                }
              }}
              onOpenAutoFocus={(ev) => {
                ev.preventDefault();
                searchInputRef.current?.focus({ preventScroll: true });
              }}
              onPointerDownOutside={(ev) => {
                if (contextMenu) ev.preventDefault();
              }}
              asChild
            >
              <div
                ref={launcherRef}
                className="hi0-launcher"
                onPointerDownCapture={() => {
                  suppressLauncherBackdropClickRef.current = Boolean(contextMenu);
                }}
                onClick={(ev) => {
                  if (suppressLauncherBackdropClickRef.current) {
                    suppressLauncherBackdropClickRef.current = false;
                    return;
                  }
                  if (ev.target === ev.currentTarget) {
                    setLauncherOpen(false);
                  }
                }}
              >
                <div className="hi0-launcher__sheet">
                  <div className="hi0-launcher__header">
                    <div className="hi0-launcher__spotlight-row">
                      <input
                        ref={searchInputRef}
                        type="text"
                        className="hi0-launcher__spotlight-input"
                        aria-label="Search applications"
                        placeholder="Search"
                      />
                    </div>
                  </div>
                  <div className="hi0-launcher__grid-wrap">
                    <div className="hi0-launcher__grid">
                      <div className="hi0-launcher__tile-wrap" data-app="terminal">
                        <button type="button" className="hi0-launcher__tile" data-app="terminal">
                          <span className="hi0-launcher__name">Terminal</span>
                        </button>
                        <button
                          id="tile-menu-explicit"
                          type="button"
                          className="hi0-launcher__tile-menu"
                          aria-label="Manage Terminal"
                          onClick={(ev) => openTileMenu(ev, true)}
                        >
                          ...
                        </button>
                      </div>
                      <div className="hi0-launcher__tile-wrap" data-app="files">
                        <button type="button" className="hi0-launcher__tile" data-app="files">
                          <span className="hi0-launcher__name">Files</span>
                        </button>
                        <button
                          id="tile-menu-fallback"
                          type="button"
                          className="hi0-launcher__tile-menu"
                          aria-label="Manage Files"
                          onClick={(ev) => openTileMenu(ev, false)}
                        >
                          ...
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </OverlayDialog>

            {contextMenu ? (
              <SystemContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
            ) : null}
          </div>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<LaunchpadContextMenuHarness />);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-launchpad-portal-',
    optimizeDeps: {
      entries: ['index.html', 'src/ui/index.tsx'],
    },
    plugins: [
      {
        name: 'launchpad-context-menu-portal-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__launchpad_portal_test__.html') {
              const rawHtml =
                '<!doctype html><html data-theme="light"><body><div id="root"></div><script type="module" src="/__launchpad_portal_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__launchpad_portal_test__.tsx') return '/__launchpad_portal_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__launchpad_portal_test__.tsx') return harnessCode;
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
      windowSize: '1100,820',
      url: `${vite.baseUrl}/__launchpad_portal_test__.html`,
      prefix: 'hi0-launchpad-portal-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const waitForLauncherReady = async () => {
      const ready = await waitFor(
        () =>
          cdp!.eval<boolean>(
            `Boolean(document.querySelector('.hi0-launcher__sheet') && document.getElementById('tile-menu-explicit'))`,
          ),
        Boolean,
        25_000,
      );
      assert.equal(ready, true, 'Launchpad and tile menu trigger must mount');
      const settledTransform = await waitFor(
        () =>
          cdp!.eval<string>(
            `getComputedStyle(document.querySelector('.hi0-launcher__sheet')).transform`,
          ),
        (tr) => tr === 'none',
        3000,
      );
      assert.equal(settledTransform, 'none', 'Launchpad sheet entrance animation must settle');
    };

    await waitForLauncherReady();

    const openTileMenuById = async (triggerId: 'tile-menu-explicit' | 'tile-menu-fallback') => {
      // Focus the tile-menu button so .hi0-launcher__tile-wrap:focus-within enables pointer-events: auto
      await cdp!.eval(`document.getElementById('${triggerId}').focus()`);
      const pointerEvents = await waitFor(
        () =>
          cdp!.eval<string>(
            `getComputedStyle(document.getElementById('${triggerId}')).pointerEvents`,
          ),
        (pe) => pe === 'auto',
      );
      assert.equal(pointerEvents, 'auto', `[${triggerId}] Tile menu button must be clickable`);
      const triggerPos = await cdp!.eval<{ x: number; y: number }>(`(() => {
        const r = document.getElementById('${triggerId}').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      await cdp!.clickPoint(triggerPos.x, triggerPos.y);
      const menuOpened = await waitFor(
        () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-ctx-menu'))`),
        Boolean,
      );
      assert.equal(menuOpened, true, `[${triggerId}] Clicking tile menu button must open .hi0-ctx-menu`);
    };

    const verifyMenuPortalAndKeyboard = async (triggerId: 'tile-menu-explicit' | 'tile-menu-fallback') => {
      await openTileMenuById(triggerId);

      const openState = await waitFor(
        () =>
          cdp!.eval<{
            launcherOpen: boolean;
            menuExists: boolean;
            containedInLauncher: boolean;
            ariaHiddenInLauncher: boolean;
            activeRole: string | null;
            activeLabel: string | null;
            menuWidth: number;
            menuHeight: number;
          }>(`(() => {
            const launcher = document.querySelector('.hi0-launcher');
            const menu = document.querySelector('.hi0-ctx-menu');
            let hidden = false;
            let cur = menu;
            while (cur && cur !== launcher && cur !== document.body) {
              if (cur.getAttribute && cur.getAttribute('aria-hidden') === 'true') hidden = true;
              cur = cur.parentElement;
            }
            const rect = menu?.getBoundingClientRect();
            return {
              launcherOpen: document.getElementById('launcher-state')?.getAttribute('data-open') === 'true',
              menuExists: Boolean(menu),
              containedInLauncher: Boolean(launcher && menu && launcher.contains(menu)),
              ariaHiddenInLauncher: hidden,
              activeRole: document.activeElement?.getAttribute?.('role') ?? null,
              activeLabel: document.activeElement?.textContent?.trim() ?? null,
              menuWidth: rect?.width ?? 0,
              menuHeight: rect?.height ?? 0,
            };
          })()`),
        (s) => s.menuExists && s.activeRole === 'menuitem' && s.activeLabel === 'Open',
      );

      assert.equal(openState.launcherOpen, true, `[${triggerId}] Launchpad must stay open`);
      assert.equal(openState.menuExists, true, `[${triggerId}] Context menu must open`);
      assert.equal(openState.containedInLauncher, true, `[${triggerId}] Context menu must portal inside .hi0-launcher`);
      assert.equal(openState.ariaHiddenInLauncher, false, `[${triggerId}] Context menu must not be aria-hidden`);
      assert.equal(openState.activeRole, 'menuitem', `[${triggerId}] Focus must land on first menuitem`);
      assert.equal(openState.activeLabel, 'Open');
      assert.ok(openState.menuWidth > 80 && openState.menuHeight > 60, `[${triggerId}] Context menu must not be clipped`);

      // ArrowDown -> Pin to Dock, ArrowDown -> Uninstall, ArrowUp -> Pin to Dock
      await cdp!.pressKey('ArrowDown');
      const secondLabel = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.textContent?.trim() ?? null`),
        (label) => label === 'Pin to Dock',
      );
      assert.equal(secondLabel, 'Pin to Dock', `[${triggerId}] ArrowDown must move focus to second item`);

      await cdp!.pressKey('ArrowDown');
      const thirdLabel = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.textContent?.trim() ?? null`),
        (label) => label === 'Uninstall',
      );
      assert.equal(thirdLabel, 'Uninstall', `[${triggerId}] ArrowDown must skip separator to third item`);

      await cdp!.pressKey('ArrowUp');
      const backToSecond = await waitFor(
        () => cdp!.eval<string | null>(`document.activeElement?.textContent?.trim() ?? null`),
        (label) => label === 'Pin to Dock',
      );
      assert.equal(backToSecond, 'Pin to Dock', `[${triggerId}] ArrowUp must move focus back to second item`);

      // Escape closes only context menu, keeps Launchpad open, and restores focus to trigger
      await cdp!.pressKey('Escape');
      const afterEscape = await waitFor(
        () =>
          cdp!.eval<{
            launcherOpen: boolean;
            menuExists: boolean;
            activeId: string | null;
          }>(`({
            launcherOpen: document.getElementById('launcher-state')?.getAttribute('data-open') === 'true',
            menuExists: Boolean(document.querySelector('.hi0-ctx-menu')),
            activeId: document.activeElement?.id ?? null,
          })`),
        (s) => !s.menuExists && s.activeId === triggerId,
      );
      assert.equal(afterEscape.launcherOpen, true, `[${triggerId}] Escape must not close Launchpad`);
      assert.equal(afterEscape.menuExists, false, `[${triggerId}] Escape must close context menu`);
      assert.equal(afterEscape.activeId, triggerId, `[${triggerId}] Escape must restore focus to tile trigger`);
    };

    // 1. Verify explicit portalContainer path and closest modal dialog fallback path
    await verifyMenuPortalAndKeyboard('tile-menu-explicit');
    await verifyMenuPortalAndKeyboard('tile-menu-fallback');

    // 2. Verify two-click backdrop dismissal when context menu is open
    await openTileMenuById('tile-menu-explicit');

    // First click on .hi0-launcher backdrop (top-left outside .hi0-launcher__sheet) closes ONLY context menu
    await cdp.clickPoint(16, 16);
    const afterFirstBackdropClick = await waitFor(
      () =>
        cdp!.eval<{ launcherOpen: boolean; menuExists: boolean }>(`({
          launcherOpen: document.getElementById('launcher-state')?.getAttribute('data-open') === 'true',
          menuExists: Boolean(document.querySelector('.hi0-ctx-menu')),
        })`),
      (s) => !s.menuExists,
    );
    assert.equal(afterFirstBackdropClick.menuExists, false, 'First backdrop click must dismiss context menu');
    assert.equal(afterFirstBackdropClick.launcherOpen, true, 'First backdrop click must keep Launchpad open');

    // Second click on .hi0-launcher backdrop closes Launchpad
    await cdp.clickPoint(16, 16);
    const afterSecondBackdropClick = await waitFor(
      () => cdp!.eval<boolean>(`document.getElementById('launcher-state')?.getAttribute('data-open') === 'true'`),
      (open) => !open,
    );
    assert.equal(afterSecondBackdropClick, false, 'Second backdrop click must close Launchpad');

    // 3. Edge case: press down on backdrop while menu is open and drag onto sheet before releasing,
    // then a subsequent single backdrop click must still close Launchpad.
    await cdp.eval(`document.getElementById('reopen-launcher').click()`);
    await waitForLauncherReady();
    await openTileMenuById('tile-menu-explicit');

    const sheetCenter = await cdp.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.hi0-launcher__sheet').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 16,
      y: 16,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: sheetCenter.x,
      y: sheetCenter.y,
      button: 'left',
    });
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: sheetCenter.x,
      y: sheetCenter.y,
      button: 'left',
      clickCount: 1,
    });

    const afterDragOff = await waitFor(
      () =>
        cdp!.eval<{ launcherOpen: boolean; menuExists: boolean }>(`({
          launcherOpen: document.getElementById('launcher-state')?.getAttribute('data-open') === 'true',
          menuExists: Boolean(document.querySelector('.hi0-ctx-menu')),
        })`),
      (s) => !s.menuExists,
    );
    assert.equal(afterDragOff.menuExists, false, 'Drag-off pointerdown must dismiss context menu');
    assert.equal(afterDragOff.launcherOpen, true, 'Drag-off must keep Launchpad open');

    // Subsequent single backdrop click must close Launchpad (pointerdown resets guard to false)
    await cdp.clickPoint(16, 16);
    const closedAfterDrag = await waitFor(
      () => cdp!.eval<boolean>(`document.getElementById('launcher-state')?.getAttribute('data-open') === 'true'`),
      (open) => !open,
    );
    assert.equal(closedAfterDrag, false, 'Single backdrop click after drag-off must close Launchpad');
  } finally {
    cdp?.close();
    chrome?.cleanup();
    await vite.close();
  }
});
