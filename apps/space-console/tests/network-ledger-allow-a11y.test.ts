import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function findChromeBinary(): string | null {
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

class SimpleCdpClient {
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

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 6000): Promise<T> {
  const start = Date.now();
  let last: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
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

test('settings locales define host-scoped ledgerAllowDomainAria prefixed with visible ledgerAllowDomain text and ledgerAllowDomainSuccess', () => {
  for (const locale of ['en', 'zh-Hans'] as const) {
    const path = resolve(consoleRoot, 'src/i18n/locales', locale, 'settings.json');
    const strings = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;

    const visibleLabel = strings['settings.network.ledgerAllowDomain'];
    const ariaLabel = strings['settings.network.ledgerAllowDomainAria'];
    const successLabel = strings['settings.network.ledgerAllowDomainSuccess'];

    assert.ok(visibleLabel, `${locale}: missing settings.network.ledgerAllowDomain`);
    assert.ok(ariaLabel, `${locale}: missing settings.network.ledgerAllowDomainAria`);
    assert.ok(successLabel, `${locale}: missing settings.network.ledgerAllowDomainSuccess`);
    assert.ok(
      ariaLabel.startsWith(visibleLabel),
      `${locale}: ledgerAllowDomainAria (${JSON.stringify(ariaLabel)}) must start with ledgerAllowDomain (${JSON.stringify(visibleLabel)}) for WCAG SC 2.5.3`,
    );
    assert.match(
      ariaLabel,
      /\{\{domain\}\}/,
      `${locale}: ledgerAllowDomainAria must include {{domain}} placeholder`,
    );
    assert.match(
      successLabel,
      /\{\{domain\}\}/,
      `${locale}: ledgerAllowDomainSuccess must include {{domain}} placeholder`,
    );
  }
});

test('settings-macos.css enforces --hi0-target-min (24px) minimum height and inline-flex alignment on .hi0-net-ledger__allow-btn', () => {
  const css = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  const ruleMatch = css.match(/\.hi0-net-ledger__allow-btn\s*\{([^}]*)\}/s);
  assert.ok(ruleMatch, 'Expected .hi0-net-ledger__allow-btn rule in settings-macos.css');
  const body = ruleMatch[1];
  assert.match(body, /min-height:\s*var\(--hi0-target-min,\s*24px\)/);
  assert.match(body, /display:\s*inline-flex/);
  assert.match(body, /align-items:\s*center/);
});

test('NetworkSettingsSection renders host-scoped aria-labels, 24px allow buttons, polite announcements, and predictable focus handoff', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { I18nProvider, loadI18nNamespace, setLocale } from '/src/i18n/index.tsx';
import { ActionFeedbackProvider } from '/src/lib/action-feedback.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { NetworkSettingsSection } from '/src/settings/NetworkSettingsSection.tsx';

window.__HARNESS_ERRORS__ = [];
window.addEventListener('error', (e) => window.__HARNESS_ERRORS__.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__HARNESS_ERRORS__.push(String(e.reason)));

const now = Date.now();
let currentAllowedDomains = ['github.com'];
let nextPutMode = 'resolve'; // 'resolve' | 'defer' | 'fail'
let deferredPut = null;

const ledgerEntries = [
  {
    id: 101,
    timestamp: now - 4000,
    action: 'blocked',
    method: 'CONNECT',
    host: 'api.example.com',
    port: 443,
    source: 'container',
    reason: 'domain_not_allowlisted',
  },
  {
    id: 102,
    timestamp: now - 3000,
    action: 'blocked',
    method: 'CONNECT',
    host: 'api.example.com',
    port: 443,
    source: 'browser',
    reason: 'domain_not_allowlisted',
  },
  {
    id: 103,
    timestamp: now - 2000,
    action: 'blocked',
    method: 'CONNECT',
    host: 'cdn.example.net',
    port: 443,
    source: 'container',
    reason: 'domain_not_allowlisted',
  },
  {
    id: 104,
    timestamp: now - 1000,
    action: 'blocked',
    method: 'CONNECT',
    host: 'metrics.example.org',
    port: 443,
    source: 'container',
    reason: 'domain_not_allowlisted',
  },
];

window.__TEST_CTRL__ = {
  setPutMode(mode) {
    nextPutMode = mode;
  },
  releaseDeferredPut(ok = true) {
    if (!deferredPut) return false;
    const fn = deferredPut;
    deferredPut = null;
    fn(ok);
    return true;
  },
  hasDeferredPut() {
    return Boolean(deferredPut);
  },
};

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method || 'GET').toUpperCase();

  if (url.startsWith('/api/system/preferences') && method === 'GET') {
    return new Response(
      JSON.stringify({
        ok: true,
        preferences: {
          language: 'en',
          network: {
            mode: 'allowlist',
            allowedDomains: currentAllowedDomains,
            proxyMode: 'system',
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (url.startsWith('/api/system/egress/ledger') && method === 'GET') {
    return new Response(
      JSON.stringify({
        ok: true,
        entries: ledgerEntries,
        counts: { total: ledgerEntries.length, allowed: 0, blocked: ledgerEntries.length },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (url.startsWith('/api/system/preferences') && method === 'PUT') {
    const body = JSON.parse(String(init?.body || '{}'));
    const requestedDomains = Array.isArray(body?.network?.allowedDomains)
      ? body.network.allowedDomains
      : currentAllowedDomains;

    const buildResponse = (ok) => {
      if (!ok) {
        return new Response(
          JSON.stringify({ ok: false, error: 'Simulated policy apply failure' }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      currentAllowedDomains = requestedDomains;
      return new Response(
        JSON.stringify({
          ok: true,
          preferences: {
            language: 'en',
            network: {
              mode: 'allowlist',
              allowedDomains: currentAllowedDomains,
              proxyMode: 'system',
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    if (nextPutMode === 'fail') {
      nextPutMode = 'resolve';
      return buildResponse(false);
    }

    if (nextPutMode === 'defer') {
      nextPutMode = 'resolve';
      return await new Promise((resolveResponse) => {
        deferredPut = (ok) => resolveResponse(buildResponse(ok));
      });
    }

    return buildResponse(true);
  }

  return originalFetch(input, init);
};

setLocale('en');
document.documentElement.dataset.theme = 'dark';

function Harness() {
  return (
    <I18nProvider>
      <LazyMotion features={domAnimation}>
        <MotionConfig reducedMotion="always">
          <LiveAnnouncerProvider>
            <ActionFeedbackProvider>
              <div style={{ maxWidth: 760, margin: '24px auto', padding: 20 }}>
                <button id="external-focus-target" type="button">
                  External control
                </button>
                <NetworkSettingsSection active={true} />
              </div>
            </ActionFeedbackProvider>
          </LiveAnnouncerProvider>
        </MotionConfig>
      </LazyMotion>
    </I18nProvider>
  );
}

loadI18nNamespace('settings').then(() => {
  createRoot(document.getElementById('root')).render(<Harness />);
});
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-ledger-allow-a11y-'));
  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-ledger-allow-a11y'),
    logLevel: 'silent',
    server: {
      port: vitePort,
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'ledger-allow-a11y-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__ledger_allow_a11y__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__ledger_allow_a11y__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__ledger_allow_a11y__.tsx') return '/__ledger_allow_a11y__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__ledger_allow_a11y__.tsx') return harnessCode;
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

    const cdpPort = await allocateFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1100,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__ledger_allow_a11y__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
          if (!res.ok) return [];
          return (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string; url?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );

    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Expected Chrome page CDP target');
    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    // Wait for initial 4 quick-allow buttons to render
    const initialButtons = await waitFor(
      () =>
        cdp!.eval<Array<{ text: string; ariaLabel: string | null; height: number }>>(`
          Array.from(document.querySelectorAll('.hi0-net-ledger__allow-btn')).map((btn) => ({
            text: (btn.textContent || '').trim(),
            ariaLabel: btn.getAttribute('aria-label'),
            height: btn.getBoundingClientRect().height,
          }))
        `),
      (btns) => btns.length === 4,
      8_000,
    );

    assert.deepEqual(
      initialButtons.map((b) => b.ariaLabel),
      [
        'Allow api.example.com',
        'Allow api.example.com',
        'Allow cdn.example.net',
        'Allow metrics.example.org',
      ],
      'Each quick-allow button must expose a host-scoped aria-label',
    );
    for (const btn of initialButtons) {
      assert.equal(btn.text, 'Allow');
      assert.ok(
        btn.ariaLabel?.startsWith(btn.text),
        `aria-label (${btn.ariaLabel}) must start with visible label (${btn.text})`,
      );
      assert.ok(
        btn.height >= 24,
        `Quick-allow button height (${btn.height}px) must meet WCAG 2.5.8 24px minimum`,
      );
    }

    // 1. Focus first api.example.com button and activate with deferred save:
    //    - While savingNetwork is true, focus must stay on the ledger region (not document.body).
    //    - When save resolves, both duplicate api.example.com buttons unmount and focus hands off to cdn.example.net.
    await cdp.eval(`(() => {
      window.__TEST_CTRL__.setPutMode('defer');
      const firstBtn = document.querySelector('.hi0-net-ledger__allow-btn');
      firstBtn.focus();
      firstBtn.click();
    })()`);

    const inFlightState = await waitFor(
      () =>
        cdp!.eval<{ hasDeferred: boolean; activeRole: string | null; activeTag: string }>(`({
          hasDeferred: window.__TEST_CTRL__.hasDeferredPut(),
          activeRole: document.activeElement?.getAttribute('role') ?? null,
          activeTag: document.activeElement?.tagName ?? '',
        })`),
      (s) => s.hasDeferred,
      5_000,
    );
    assert.equal(
      inFlightState.activeRole,
      'region',
      'Focus must be staged on the ledger role="region" while savingNetwork is true',
    );

    await cdp.eval(`window.__TEST_CTRL__.releaseDeferredPut(true)`);

    const afterDuplicateAllow = await waitFor(
      () =>
        cdp!.eval<{
          remainingCount: number;
          activeAria: string | null;
          politeText: string;
        }>(`({
          remainingCount: document.querySelectorAll('.hi0-net-ledger__allow-btn').length,
          activeAria: document.activeElement?.getAttribute('aria-label') ?? null,
          politeText: document.querySelector('[aria-live="polite"]')?.textContent?.trim() ?? '',
        })`),
      (s) => s.remainingCount === 2 && s.activeAria === 'Allow cdn.example.net',
      5_000,
    );
    assert.equal(afterDuplicateAllow.remainingCount, 2);
    assert.equal(
      afterDuplicateAllow.activeAria,
      'Allow cdn.example.net',
      'Focus must skip the unmounted duplicate-host row and land on the next remaining quick-allow button',
    );
    assert.equal(
      afterDuplicateAllow.politeText,
      'Allowed api.example.com',
      'Polite live region must announce the allowlisted host',
    );

    // 2. Rollback case: failing save on metrics.example.org must restore focus to metrics.example.org button
    await cdp.eval(`(() => {
      window.__TEST_CTRL__.setPutMode('fail');
      const btns = document.querySelectorAll('.hi0-net-ledger__allow-btn');
      btns[1].focus();
      btns[1].click();
    })()`);

    const afterRollback = await waitFor(
      () =>
        cdp!.eval<{
          remainingCount: number;
          activeAria: string | null;
          activeDisabled: boolean;
        }>(`({
          remainingCount: document.querySelectorAll('.hi0-net-ledger__allow-btn').length,
          activeAria: document.activeElement?.getAttribute('aria-label') ?? null,
          activeDisabled: Boolean(document.activeElement?.disabled),
        })`),
      (s) => s.remainingCount === 2 && s.activeAria === 'Allow metrics.example.org' && !s.activeDisabled,
      5_000,
    );
    assert.equal(
      afterRollback.activeAria,
      'Allow metrics.example.org',
      'Failed save rollback must restore focus to the original quick-allow button',
    );
    assert.equal(afterRollback.activeDisabled, false);

    // 3. Last-row allow: allowing metrics.example.org must transfer focus to previous remaining button (cdn.example.net)
    await cdp.eval(`(() => {
      const btns = document.querySelectorAll('.hi0-net-ledger__allow-btn');
      btns[1].focus();
      btns[1].click();
    })()`);

    const afterLastRowAllow = await waitFor(
      () =>
        cdp!.eval<{ remainingCount: number; activeAria: string | null }>(`({
          remainingCount: document.querySelectorAll('.hi0-net-ledger__allow-btn').length,
          activeAria: document.activeElement?.getAttribute('aria-label') ?? null,
        })`),
      (s) => s.remainingCount === 1 && s.activeAria === 'Allow cdn.example.net',
      5_000,
    );
    assert.equal(
      afterLastRowAllow.activeAria,
      'Allow cdn.example.net',
      'Allowing the last quick-allow row must transfer focus to the previous remaining quick-allow button',
    );

    // 4. External blur guard: if user moves focus outside the ledger while save is in flight, do not steal focus
    await cdp.eval(`(() => {
      window.__TEST_CTRL__.setPutMode('defer');
      const lastBtn = document.querySelector('.hi0-net-ledger__allow-btn');
      lastBtn.focus();
      lastBtn.click();
    })()`);

    await waitFor(
      () => cdp!.eval<boolean>(`window.__TEST_CTRL__.hasDeferredPut()`),
      (v) => v === true,
      5_000,
    );

    await cdp.eval(`
      document.getElementById('external-focus-target').focus();
      window.__TEST_CTRL__.releaseDeferredPut(true);
    `);

    const afterExternalBlur = await waitFor(
      () =>
        cdp!.eval<{ remainingCount: number; activeId: string }>(`({
          remainingCount: document.querySelectorAll('.hi0-net-ledger__allow-btn').length,
          activeId: document.activeElement?.id ?? '',
        })`),
      (s) => s.remainingCount === 0,
      5_000,
    );
    assert.equal(
      afterExternalBlur.activeId,
      'external-focus-target',
      'Post-save handoff must not steal focus if the user moved focus outside the ledger',
    );

    const harnessErrors = await cdp.eval<string[]>(`window.__HARNESS_ERRORS__`);
    assert.deepEqual(harnessErrors, [], 'Expected zero uncaught runtime errors in browser harness');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => chrome!.once('exit', () => res()));
      chrome.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((res) => setTimeout(res, 1_500))]);
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
      }
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore transient Chrome profile cleanup errors
    }
  }
});

test('NetworkSettingsSection keeps focus on ledger role="region" when the final quick-allow button is allowed', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import '/src/styles/global.css';
import '/src/settings/settings-macos.css';
import { I18nProvider, loadI18nNamespace, setLocale } from '/src/i18n/index.tsx';
import { ActionFeedbackProvider } from '/src/lib/action-feedback.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { NetworkSettingsSection } from '/src/settings/NetworkSettingsSection.tsx';

let currentAllowedDomains = [];
const ledgerEntries = [
  {
    id: 201,
    timestamp: Date.now(),
    action: 'blocked',
    method: 'CONNECT',
    host: 'solo.example.io',
    port: 443,
    source: 'container',
    reason: 'domain_not_allowlisted',
  },
];

const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method || 'GET').toUpperCase();
  if (url.startsWith('/api/system/preferences') && method === 'GET') {
    return new Response(
      JSON.stringify({
        ok: true,
        preferences: {
          language: 'en',
          network: { mode: 'allowlist', allowedDomains: currentAllowedDomains, proxyMode: 'system' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.startsWith('/api/system/egress/ledger') && method === 'GET') {
    return new Response(
      JSON.stringify({
        ok: true,
        entries: ledgerEntries,
        counts: { total: 1, allowed: 0, blocked: 1 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  if (url.startsWith('/api/system/preferences') && method === 'PUT') {
    const body = JSON.parse(String(init?.body || '{}'));
    currentAllowedDomains = body?.network?.allowedDomains ?? currentAllowedDomains;
    return new Response(
      JSON.stringify({
        ok: true,
        preferences: {
          language: 'en',
          network: { mode: 'allowlist', allowedDomains: currentAllowedDomains, proxyMode: 'system' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return originalFetch(input, init);
};

setLocale('en');
document.documentElement.dataset.theme = 'dark';
loadI18nNamespace('settings').then(() => {
  createRoot(document.getElementById('root')).render(
    <I18nProvider>
      <LazyMotion features={domAnimation}>
        <MotionConfig reducedMotion="always">
          <LiveAnnouncerProvider>
            <ActionFeedbackProvider>
              <div style={{ maxWidth: 760, margin: '24px auto', padding: 20 }}>
                <NetworkSettingsSection active={true} />
              </div>
            </ActionFeedbackProvider>
          </LiveAnnouncerProvider>
        </MotionConfig>
      </LazyMotion>
    </I18nProvider>,
  );
});
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-ledger-allow-last-'));
  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-ledger-allow-last'),
    logLevel: 'silent',
    server: {
      port: vitePort,
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'ledger-allow-last-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__ledger_allow_last__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__ledger_allow_last__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__ledger_allow_last__.tsx') return '/__ledger_allow_last__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__ledger_allow_last__.tsx') return harnessCode;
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

    const cdpPort = await allocateFreePort();
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1100,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__ledger_allow_last__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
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
    assert.ok(pageTarget?.webSocketDebuggerUrl);
    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');

    await waitFor(
      () => cdp!.eval<number>(`document.querySelectorAll('.hi0-net-ledger__allow-btn').length`),
      (count) => count === 1,
      8_000,
    );

    await cdp.eval(`
      const btn = document.querySelector('.hi0-net-ledger__allow-btn');
      btn.focus();
      btn.click();
    `);

    const finalState = await waitFor(
      () =>
        cdp!.eval<{ remainingCount: number; activeRole: string | null; activeClass: string }>(`({
          remainingCount: document.querySelectorAll('.hi0-net-ledger__allow-btn').length,
          activeRole: document.activeElement?.getAttribute('role') ?? null,
          activeClass: document.activeElement?.className ?? '',
        })`),
      (s) => s.remainingCount === 0,
      5_000,
    );

    assert.equal(finalState.remainingCount, 0);
    assert.equal(
      finalState.activeRole,
      'region',
      'Focus must remain on the ledger role="region" when no quick-allow buttons remain',
    );
    assert.match(finalState.activeClass, /hi0-net-ledger__table-wrap/);
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => chrome!.once('exit', () => res()));
      chrome.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((res) => setTimeout(res, 1_500))]);
      if (chrome.exitCode === null) {
        chrome.kill('SIGKILL');
      }
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore transient Chrome profile cleanup errors
    }
  }
});
