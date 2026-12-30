import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROME_BIN,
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
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          res();
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        (err) => {
          clearTimeout(timer);
          rej(new Error(`CDP WebSocket error: ${String(err)}`));
        },
        { once: true },
      );
    });
    return new CdpSession(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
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

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 25_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      lastValue = await fn();
      if (predicate(lastValue)) return lastValue;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastError) {
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms (last value: ${JSON.stringify(lastValue)})`);
}

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => rej(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rej(err) : res(port)));
    });
  });
}

async function launchHeadlessChrome(chromePath: string) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-activity-a11y-chrome-'));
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
      '--window-size=1120,760',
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

  const httpPort = new URL(wsUrl).port;
  const targetsRes = await fetch(`http://127.0.0.1:${httpPort}/json/list`);
  const targets = (await targetsRes.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!pageTarget?.webSocketDebuggerUrl) {
    proc.kill('SIGKILL');
    rmSync(userDataDir, { recursive: true, force: true });
    throw new Error('Could not find Chrome page target for CDP');
  }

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

test('focusProgrammatically ensures tabindex=-1 when needed and calls focus({ preventScroll: true }) with safe fallback', async () => {
  const { focusProgrammatically } = await import('../src/ui');

  assert.equal(focusProgrammatically(null), false);
  assert.equal(focusProgrammatically(undefined), false);

  // Non-focusable element without tabindex gets tabindex="-1" and preventScroll: true
  const attrs = new Map<string, string>();
  const focusCalls: Array<unknown> = [];
  const divEl = {
    matches: () => false,
    hasAttribute: (k: string) => attrs.has(k),
    setAttribute: (k: string, v: string) => {
      attrs.set(k, v);
    },
    focus: (opts?: FocusOptions) => {
      focusCalls.push(opts ?? 'no-args');
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(divEl), true);
  assert.equal(attrs.get('tabindex'), '-1');
  assert.deepEqual(focusCalls, [{ preventScroll: true }]);

  // Natively focusable element does not get tabindex="-1"
  const btnAttrs = new Map<string, string>();
  const btnCalls: Array<unknown> = [];
  const btnEl = {
    matches: () => true,
    hasAttribute: (k: string) => btnAttrs.has(k),
    setAttribute: (k: string, v: string) => {
      btnAttrs.set(k, v);
    },
    focus: (opts?: FocusOptions) => {
      btnCalls.push(opts ?? 'no-args');
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(btnEl), true);
  assert.equal(btnAttrs.has('tabindex'), false);
  assert.deepEqual(btnCalls, [{ preventScroll: true }]);

  // Fallback to focus() when focus({ preventScroll: true }) throws
  const fallbackCalls: Array<unknown> = [];
  const legacyEl = {
    matches: () => false,
    hasAttribute: () => true,
    setAttribute: () => {},
    focus: (opts?: FocusOptions) => {
      fallbackCalls.push(opts ?? 'no-args');
      if (opts) {
        throw new TypeError('FocusOptions not supported');
      }
    },
  } as unknown as HTMLElement;

  assert.equal(focusProgrammatically(legacyEl), true);
  assert.deepEqual(fallbackCalls, [{ preventScroll: true }, 'no-args']);
});

test('ManagedSessionDetailView renders focusable turn groups with accessible labels and Hi0ActivityApp wires live announcer, aria-current, and 24px clear target', async () => {
  const { ManagedSessionDetailView } = await import('../src/managed-agent/ManagedSessionDetailView');
  const { I18nProvider, setLocale } = await import('../src/i18n');
  await setLocale('en', { persist: false, syncStorage: false });

  const noop = () => {};
  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedSessionDetailView, {
        configured: true,
        session: {
          id: 'sess-a11y-1',
          agentId: 'default',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          title: 'WAL lock fix',
          status: 'idle',
          createdAt: 1_735_000_000_000,
          updatedAt: 1_735_000_060_000,
          messages: [
            {
              id: 'msg-1',
              sessionId: 'sess-a11y-1',
              role: 'user',
              text: 'Check SQLite lock timeout',
              createdAt: 1_735_000_000_000,
            },
            {
              id: 'msg-hit-2',
              sessionId: 'sess-a11y-1',
              role: 'assistant',
              text: 'Enabled WAL mode to resolve the SQLite lock timeout.',
              createdAt: 1_735_000_030_000,
            },
          ],
        },
        streaming: null,
        highlightMessageId: 'msg-hit-2',
        highlightJumpSeq: 1,
        onCreateSession: noop,
        onDeleteSession: noop,
        onSendPrompt: noop,
        onSteer: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
      }),
    ),
  );

  assert.match(
    html,
    /class="hi0-msess__turn-group"[^>]*role="group"[^>]*tabindex="-1"[^>]*aria-label="Message from You"[^>]*data-message-id="msg-1"/,
  );
  assert.match(
    html,
    /class="hi0-msess__turn-group"[^>]*role="group"[^>]*tabindex="-1"[^>]*aria-label="Matched message from Hi0 Agent"[^>]*data-message-id="msg-hit-2"[^>]*data-highlighted="true"/,
  );

  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /useLiveAnnouncer\(\)/);
  assert.match(activitySrc, /dedupeKey:\s*'activity-search:status'/);
  assert.match(activitySrc, /aria-current=\{isMatchActive \? 'true' : undefined\}/);
  assert.match(activitySrc, /className="hi0-act-rail__search-clear hi0-icon-hit-24"/);
  assert.match(activitySrc, /searchInputRef\.current\?\.focus\(\)/);
  assert.match(activitySrc, /highlightJumpSeq=\{highlightJumpSeq\}/);
  assert.doesNotMatch(
    activitySrc,
    /hi0-act-rail__searching[^>]*role="status"|hi0-act-rail__searching[^>]*aria-live=/,
    '.hi0-act-rail__searching must not carry duplicate live-region attributes',
  );
  assert.doesNotMatch(
    activitySrc,
    /hi0-act-rail__empty[^>]*role="status"|hi0-act-rail__empty[^>]*aria-live=/,
    '.hi0-act-rail__empty must not carry duplicate live-region attributes',
  );

  const sessionCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'),
    'utf8',
  );
  assert.match(sessionCss, /\.hi0-msess__turn-group:focus-visible\s*\{[^}]*outline:/);

  const activityCss = readFileSync(
    resolve(consoleRoot, 'src/native-apps/hi0-activity.css'),
    'utf8',
  );
  const clearRuleMatch = activityCss.match(/\.hi0-act-rail__search-clear\s*\{([^}]*)\}/);
  assert.ok(clearRuleMatch, 'hi0-activity.css must define .hi0-act-rail__search-clear');
  assert.doesNotMatch(clearRuleMatch[1], /padding\s*:\s*2px/);
  assert.doesNotMatch(clearRuleMatch[1], /display\s*:\s*inline-flex/);
});

test('Hi0ActivityApp browser a11y: turn focus, repeat jump, polite live announcer, aria-current, and >=24px clear button with focus return', async (t) => {
  const chromePath = findChromiumBinary();
  if (!chromePath) {
    t.skip('No local Chromium binary found');
    return;
  }

  const { createServer: createViteServer } = await import('vite');

  const harnessCode = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domAnimation, MotionConfig } from 'motion/react';
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { Hi0ActivityApp } from '/src/native-apps/Hi0ActivityApp.tsx';

const NOW = Date.now();
const SESSIONS = [
  {
    id: 'sess-alpha',
    agentId: 'default',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    title: 'Initial workspace setup',
    status: 'idle',
    createdAt: NOW - 120000,
    updatedAt: NOW - 60000,
    messageCount: 2,
    lastMessagePreview: 'Workspace initialized cleanly.',
  },
  {
    id: 'sess-wal',
    agentId: 'default',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    title: 'Fix SQLite WAL lock timeout',
    status: 'idle',
    createdAt: NOW - 60000,
    updatedAt: NOW - 10000,
    messageCount: 2,
    lastMessagePreview: 'Enabled WAL mode to resolve lock contention.',
  },
];

const DETAILS = {
  'sess-alpha': {
    ...SESSIONS[0],
    messages: [
      { id: 'alpha-1', role: 'user', text: 'Set up the project workspace.', createdAt: NOW - 120000 },
      { id: 'alpha-2', role: 'assistant', text: 'Workspace initialized cleanly.', createdAt: NOW - 60000 },
    ],
  },
  'sess-wal': {
    ...SESSIONS[1],
    messages: [
      { id: 'msg-wal-1', role: 'user', text: 'Can you fix the SQLite lock timeout?', createdAt: NOW - 60000 },
      { id: 'msg-wal-2', role: 'assistant', text: 'Enabled SQLite WAL mode and busy_timeout to eliminate lock timeouts.', createdAt: NOW - 10000 },
    ],
  },
};

const SEARCH_HITS = [
  {
    sessionId: 'sess-wal',
    sessionTitle: 'Fix SQLite WAL lock timeout',
    messageId: 'msg-wal-2',
    role: 'assistant',
    seq: 2,
    snippet: 'Enabled SQLite WAL mode and busy_timeout to eliminate lock timeouts.',
    createdAt: NOW - 10000,
  },
  {
    sessionId: 'sess-wal',
    sessionTitle: 'Fix SQLite WAL lock timeout',
    messageId: 'msg-wal-1',
    role: 'user',
    seq: 1,
    snippet: 'Can you fix the SQLite lock timeout?',
    createdAt: NOW - 60000,
  },
];

// Mock EventSource so SSE does not hit a live hub
class MockEventSource {
  constructor() {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}
window.EventSource = MockEventSource;

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
  const parsed = new URL(url, window.location.origin);
  const path = parsed.pathname;

  const jsonRes = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  if (path === '/api/managed/status') {
    return jsonRes({ ok: true, configured: true, recentSessions: SESSIONS, activeSession: SESSIONS[0] });
  }
  if (path === '/api/managed/sessions/search') {
    const q = (parsed.searchParams.get('q') || '').toLowerCase();
    await new Promise((r) => setTimeout(r, 40));
    if (q.includes('wal')) {
      return jsonRes({ ok: true, items: SEARCH_HITS });
    }
    return jsonRes({ ok: true, items: [] });
  }
  if (path === '/api/managed/sessions') {
    return jsonRes({ ok: true, sessions: SESSIONS });
  }
  if (path.startsWith('/api/managed/sessions/')) {
    const id = decodeURIComponent(path.slice('/api/managed/sessions/'.length));
    await new Promise((r) => setTimeout(r, 30));
    const detail = DETAILS[id];
    return jsonRes({ ok: true, session: detail || SESSIONS[0] });
  }
  if (path === '/api/managed/queue') {
    return jsonRes({ ok: true, tasks: [], blockedByHumanLock: false });
  }
  if (path === '/api/managed/schedules') {
    return jsonRes({ ok: true, schedules: [] });
  }
  if (path === '/api/managed/desktops') {
    return jsonRes({ ok: true, desktops: [] });
  }
  if (path === '/api/mcp/clients' || path === '/api/artifacts') {
    return jsonRes({ ok: true, clients: [], users: [], artifacts: [] });
  }
  return origFetch(input, init);
};

window.__announcements = [];

function AppHarness() {
  return (
    <I18nProvider>
      <LiveAnnouncerProvider>
        <LazyMotion features={domAnimation}>
          <MotionConfig reducedMotion="user">
            <div style={{ width: '1080px', height: '700px', display: 'flex' }}>
              <Hi0ActivityApp
                entries={[]}
                liveHierarchies={[]}
                recentOutputs={[
                  {
                    path: '/workspace/wal-report.md',
                    name: 'wal-report.md',
                    title: 'SQLite WAL Benchmark',
                    size: 1024,
                    isDirectory: false,
                    sessionId: 'sess-wal',
                  },
                ]}
                initialManagedSessionId="sess-alpha"
                onOpenOutput={() => {}}
              />
            </div>
          </MotionConfig>
        </LazyMotion>
      </LiveAnnouncerProvider>
    </I18nProvider>
  );
}

void setLocale('en', { persist: false, syncStorage: false }).then(() => {
  const root = document.getElementById('root');
  createRoot(root).render(<AppHarness />);
  const obs = new MutationObserver(() => {
    const polite = document.querySelector('[data-live-announcer="polite"]');
    if (polite && polite.textContent && polite.textContent.trim()) {
      const text = polite.textContent.trim();
      if (window.__announcements[window.__announcements.length - 1] !== text) {
        window.__announcements.push(text);
      }
    }
  });
  obs.observe(document.body, { childList: true, subtree: true, characterData: true });
});
`;

  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-activity-a11y'),
    logLevel: 'silent',
    server: { port: vitePort, strictPort: false, host: '127.0.0.1' },
    plugins: [
      {
        name: 'activity-a11y-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__activity_a11y__.html') {
              const rawHtml =
                '<!doctype html><html lang="en" data-theme="light"><head><meta charset="utf-8" /></head><body style="margin:0;background:#f5f6f8;"><div id="root"></div><script type="module" src="/__activity_a11y__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__activity_a11y__.tsx') return '/__activity_a11y__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__activity_a11y__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  await vite.listen();
  const address = vite.httpServer?.address();
  const port = address && typeof address === 'object' ? address.port : vitePort;
  const url = `http://127.0.0.1:${port}/__activity_a11y__.html`;

  const { cdp, cleanup } = await launchHeadlessChrome(chromePath);
  try {
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1120,
      height: 760,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.send('Page.navigate', { url });

    // Wait for search input and initial task list to mount (Node-side polling survives cold Vite dep optimization & reloads)
    const mounted = await waitFor(
      () =>
        cdp.evaluate<boolean>(`Boolean(
          document.querySelector('.hi0-act-rail__search-input') &&
          document.querySelectorAll('.hi0-act-task-row').length >= 2 &&
          Array.isArray(window.__announcements)
        )`),
      Boolean,
      25_000,
      100,
    );
    assert.equal(mounted, true, 'Hi0ActivityApp search input and task list must mount');

    // 1. Type "wal" into the search input and verify live announcer + clear button geometry
    const searchResult = await cdp.evaluate<{
      announcements: string[];
      matchCount: number;
      clearHasHit24: boolean;
      clearWidth: number;
      clearHeight: number;
      inputRight: number;
      clearLeft: number;
    }>(`(async () => {
      const input = document.querySelector('.hi0-act-rail__search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      input.focus();
      setter.call(input, 'wal');
      input.dispatchEvent(new Event('input', { bubbles: true }));

      for (let i = 0; i < 200; i++) {
        if (document.querySelectorAll('.hi0-act-match-row').length === 2) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 80));

      const clearBtn = document.querySelector('.hi0-act-rail__search-clear');
      const clearRect = clearBtn.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      return {
        announcements: [...window.__announcements],
        matchCount: document.querySelectorAll('.hi0-act-match-row').length,
        clearHasHit24: clearBtn.classList.contains('hi0-icon-hit-24'),
        clearWidth: clearRect.width,
        clearHeight: clearRect.height,
        inputRight: inputRect.right,
        clearLeft: clearRect.left,
      };
    })()`);

    assert.equal(searchResult.matchCount, 2, 'Should render 2 FTS5 message match rows');
    assert.equal(searchResult.clearHasHit24, true, 'Clear button must carry .hi0-icon-hit-24');
    assert.ok(searchResult.clearWidth >= 24, `Clear button width (${searchResult.clearWidth}px) must be >= 24px`);
    assert.ok(searchResult.clearHeight >= 24, `Clear button height (${searchResult.clearHeight}px) must be >= 24px`);
    assert.ok(
      searchResult.clearLeft >= searchResult.inputRight - 0.5,
      'Clear button must not overlap the search input',
    );
    assert.ok(
      searchResult.announcements.some((m) => m.includes('Searching messages')),
      `Expected searching status announcement, got: ${JSON.stringify(searchResult.announcements)}`,
    );
    assert.ok(
      searchResult.announcements.some((m) => m.includes('2 message matches') && m.includes('1 matching task')),
      `Expected settled combined count announcement, got: ${JSON.stringify(searchResult.announcements)}`,
    );

    // 2. Activate the first match row via keyboard Enter so :focus-visible activates, verify aria-current & turn focus
    await cdp.evaluate<void>(`(() => {
      const rows = Array.from(document.querySelectorAll('.hi0-act-match-row'));
      rows[0].focus();
    })()`);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      unmodifiedText: '\r',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });

    const firstJump = await cdp.evaluate<{
      activeMatchAriaCurrent: string | null;
      inactiveMatchAriaCurrent: string | null;
      focusedClass: string;
      focusedMessageId: string | null;
      focusedTabIndex: string | null;
      focusedAriaLabel: string | null;
      focusedMatchesFocusVisible: boolean;
    }>(`(async () => {
      for (let i = 0; i < 200; i++) {
        const ae = document.activeElement;
        if (ae && ae.classList.contains('hi0-msess__turn-group') && ae.getAttribute('data-message-id') === 'msg-wal-2') {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      const updatedRows = Array.from(document.querySelectorAll('.hi0-act-match-row'));
      const ae = document.activeElement;
      return {
        activeMatchAriaCurrent: updatedRows[0]?.getAttribute('aria-current') ?? null,
        inactiveMatchAriaCurrent: updatedRows[1]?.getAttribute('aria-current') ?? null,
        focusedClass: ae?.className ?? '',
        focusedMessageId: ae?.getAttribute('data-message-id') ?? null,
        focusedTabIndex: ae?.getAttribute('tabindex') ?? null,
        focusedAriaLabel: ae?.getAttribute('aria-label') ?? null,
        focusedMatchesFocusVisible: Boolean(ae && ae.matches(':focus-visible')),
      };
    })()`);

    assert.equal(firstJump.activeMatchAriaCurrent, 'true', 'Active match row must set aria-current="true"');
    assert.equal(firstJump.inactiveMatchAriaCurrent, null, 'Inactive match row must omit aria-current');
    assert.equal(firstJump.focusedClass, 'hi0-msess__turn-group');
    assert.equal(firstJump.focusedMessageId, 'msg-wal-2', 'Focus must move to matched turn group');
    assert.equal(firstJump.focusedTabIndex, '-1');
    assert.match(firstJump.focusedAriaLabel ?? '', /Matched message from Hi0 Agent/);
    assert.equal(
      firstJump.focusedMatchesFocusVisible,
      true,
      'Keyboard-activated match jump must trigger :focus-visible on the matched turn group',
    );

    // Optional verification screenshot while search bar, active match row, and focused matched turn are visible
    if (process.env.HI0_ACTIVITY_A11Y_SCREENSHOT) {
      await new Promise((r) => setTimeout(r, 250));
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.HI0_ACTIVITY_A11Y_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }

    // 3. Re-activate the ALREADY highlighted match row and verify focus STILL moves back to the matched turn
    const repeatJump = await cdp.evaluate<{
      activeBefore: string | null;
      activeAfter: string | null;
    }>(`(async () => {
      const firstRow = document.querySelector('.hi0-act-match-row');
      firstRow.focus();
      const activeBefore = document.activeElement?.className ?? null;
      firstRow.click();

      for (let i = 0; i < 200; i++) {
        const ae = document.activeElement;
        if (ae && ae.classList.contains('hi0-msess__turn-group') && ae.getAttribute('data-message-id') === 'msg-wal-2') {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return {
        activeBefore,
        activeAfter: document.activeElement?.getAttribute('data-message-id') ?? null,
      };
    })()`);

    assert.match(repeatJump.activeBefore ?? '', /hi0-act-match-row/);
    assert.equal(repeatJump.activeAfter, 'msg-wal-2', 'Repeat activation must re-focus the matched turn');

    // 4. Search with empty results -> polite empty announcement; then click clear -> focus returns to search input
    const emptyAndClear = await cdp.evaluate<{
      announcements: string[];
      emptyHasLiveAttr: boolean;
      queryAfterClear: string;
      activeElementIsSearchInput: boolean;
    }>(`(async () => {
      const input = document.querySelector('.hi0-act-rail__search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'nomatchxyz');
      input.dispatchEvent(new Event('input', { bubbles: true }));

      for (let i = 0; i < 200; i++) {
        if (document.querySelector('.hi0-act-rail__empty')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 60));

      const emptyEl = document.querySelector('.hi0-act-rail__empty');
      const emptyHasLiveAttr = Boolean(
        emptyEl && (emptyEl.hasAttribute('role') || emptyEl.hasAttribute('aria-live')),
      );

      const clearBtn = document.querySelector('.hi0-act-rail__search-clear');
      clearBtn.focus();
      clearBtn.click();
      await new Promise((r) => setTimeout(r, 40));

      return {
        announcements: [...window.__announcements],
        emptyHasLiveAttr,
        queryAfterClear: input.value,
        activeElementIsSearchInput: document.activeElement === input,
      };
    })()`);

    assert.equal(emptyAndClear.emptyHasLiveAttr, false, '.hi0-act-rail__empty must not have duplicate live attributes');
    assert.ok(
      emptyAndClear.announcements.some((m) => m.includes('No matching tasks')),
      `Expected empty search announcement, got: ${JSON.stringify(emptyAndClear.announcements)}`,
    );
    assert.equal(emptyAndClear.queryAfterClear, '');
    assert.equal(
      emptyAndClear.activeElementIsSearchInput,
      true,
      'Activating search clear button must return focus to search input',
    );
  } finally {
    cleanup();
    await vite.close();
  }
});
