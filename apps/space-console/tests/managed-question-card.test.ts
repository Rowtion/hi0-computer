import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import { DEFAULT_LOCALE, getLocale, setLocale } from '../src/i18n';
import { isTrustedPhysicalEvent } from '../src/lib/trusted-event';
import type { ManagedQuestionRequest } from '../src/managed-agent/types';

register(
  `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default new Proxy({}, { get: (_, prop) => String(prop) });',
    };
  }
  if (/\\.svg(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default "stub.svg";' };
  }
  return nextLoad(url, context);
}
`)}`,
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

const SAMPLE_REQUEST: ManagedQuestionRequest = {
  requestId: 'rq_shared_1',
  sessionId: 'sess_shared_1',
  createdAt: 1700000000000,
  allowPartialAnswers: false,
  questions: [
    {
      id: 'q_env',
      header: 'Target',
      question: 'Which environment should receive the rollout?',
      allowFreeForm: true,
      allowMultiple: false,
      options: [
        { id: 'opt_staging', label: 'Staging' },
        { id: 'opt_prod', label: 'Production' },
      ],
    },
  ],
};

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));

  for (const bin of candidates) {
    if (existsSync(bin)) return bin;
  }

  const playwrightCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    for (const entry of readdirSync(playwrightCache)) {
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

class MinimalCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<MinimalCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error('CDP WebSocket failed')), { once: true });
    });
    return new MinimalCdpClient(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const details = res.exceptionDetails as { text?: string } | undefined;
    if (details) {
      throw new Error(`Runtime.evaluate error: ${details.text || 'unknown'}`);
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  async clickSelectorTrusted(selector: string): Promise<void> {
    const box = await this.evalJson<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(box, `Expected element matching ${selector} to exist for trusted click`);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: box.x,
      y: box.y,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1,
    });
  }

  close() {
    this.ws.close();
  }
}

async function waitForCdpTarget(port: number, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      if (res.ok) {
        const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Chrome still booting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for Chrome CDP target on port ${port}`);
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for condition');
}

test('isTrustedPhysicalEvent is shared from lib/trusted-event and re-exported by NeedsYouTray and agent-island', async () => {
  const trayMod = await import('../src/agent-island/NeedsYouTray.js');
  const islandMod = await import('../src/agent-island/index.js');

  assert.equal(trayMod.isTrustedPhysicalEvent, isTrustedPhysicalEvent);
  assert.equal(islandMod.isTrustedPhysicalEvent, isTrustedPhysicalEvent);
  assert.equal(isTrustedPhysicalEvent({ isTrusted: true }), true);
  assert.equal(isTrustedPhysicalEvent({ isTrusted: false }), false);
  assert.equal(isTrustedPhysicalEvent({ nativeEvent: { isTrusted: true }, isTrusted: false }), true);
  assert.equal(isTrustedPhysicalEvent({ nativeEvent: { isTrusted: false }, isTrusted: true }), false);
});

test('ManagedQuestionCard renders floating, inline, and tray variants with exact classes, badge tones, and data attributes', async () => {
  const { ManagedQuestionCard } = await import('../src/managed-agent/ManagedQuestionCard.js');
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray.js');
  const prevLocale = getLocale();
  try {
    await setLocale('en', { persist: false });

    const floatingHtml = renderToStaticMarkup(
      React.createElement(ManagedQuestionCard, {
        request: SAMPLE_REQUEST,
        onAnswer: () => undefined,
        onDecline: () => undefined,
      }),
    );
    assert.match(floatingHtml, /<section class="hi0-mqcard" aria-label="/);
    assert.ok(!floatingHtml.includes('hi0-mqcard--inline'));
    assert.ok(!floatingHtml.includes('data-decision-kind="question"'));
    assert.ok(floatingHtml.includes('hi0-mqcard__list'));
    assert.ok(floatingHtml.includes('hi0-mqcard__item'));
    assert.ok(floatingHtml.includes('hi0-mqcard__qhead'));
    assert.ok(floatingHtml.includes('<p class="hi0-mqcard__question">'));
    assert.ok(floatingHtml.includes('hi0-mqcard__options'));
    assert.ok(floatingHtml.includes('hi0-mqcard__footer'));
    assert.ok(floatingHtml.includes('class="badge info sm arc-ui"'));
    assert.ok(!floatingHtml.includes('class="badge warning sm arc-ui"'));
    assert.ok(!floatingHtml.includes('data-action="decline-question"'));
    assert.ok(!floatingHtml.includes('data-action="answer-question"'));

    const inlineHtml = renderToStaticMarkup(
      React.createElement(ManagedQuestionCard, {
        request: SAMPLE_REQUEST,
        inline: true,
        onAnswer: () => undefined,
        onDecline: () => undefined,
      }),
    );
    assert.match(inlineHtml, /<section class="hi0-mqcard hi0-mqcard--inline" aria-label="/);
    assert.ok(inlineHtml.includes('class="badge info sm arc-ui"'));

    const trayHtml = renderToStaticMarkup(
      React.createElement(ManagedQuestionCard, {
        request: SAMPLE_REQUEST,
        variant: 'tray',
        onAnswer: () => undefined,
        onDecline: () => undefined,
      }),
    );
    assert.match(
      trayHtml,
      /<section class="hi0-di-decision-card" data-decision-kind="question" aria-label="/,
    );
    assert.ok(trayHtml.includes('hi0-di-decision-card__questions'));
    assert.ok(trayHtml.includes('hi0-di-decision-card__qitem'));
    assert.ok(trayHtml.includes('hi0-di-decision-card__qhead'));
    assert.ok(trayHtml.includes('<span class="hi0-di-decision-card__qtext">'));
    assert.ok(trayHtml.includes('hi0-di-decision-card__opts'));
    assert.ok(trayHtml.includes('hi0-di-decision-card__actions'));
    assert.ok(trayHtml.includes('class="badge warning sm arc-ui"'));
    assert.ok(!trayHtml.includes('class="badge info sm arc-ui"'));
    assert.ok(trayHtml.includes('data-action="decline-question"'));
    assert.ok(trayHtml.includes('data-action="answer-question"'));

    const needsYouHtml = renderToStaticMarkup(
      React.createElement(NeedsYouTray, {
        pendingQuestion: SAMPLE_REQUEST,
        onAnswerQuestion: () => undefined,
      }),
    );
    const normalizeReactIds = (markup: string) =>
      markup.replace(/\b(id|for)="[^"]*"/g, '$1="__id__"');
    assert.ok(
      normalizeReactIds(needsYouHtml).includes(normalizeReactIds(trayHtml)),
      'Expected NeedsYouTray to delegate pendingQuestion rendering directly to ManagedQuestionCard variant="tray"',
    );
  } finally {
    await setLocale(prevLocale || DEFAULT_LOCALE, { persist: false });
  }
});

test('NeedsYouTray + ManagedQuestionCard enforce trusted events, rollback on error, and reset state on success or requestId change in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { NeedsYouTray } from '/src/agent-island/NeedsYouTray.tsx';

const REQ_1 = {
  requestId: 'rq_1',
  allowPartialAnswers: false,
  questions: [
    {
      id: 'q1',
      header: 'Deploy',
      question: 'Which target?',
      allowFreeForm: true,
      allowMultiple: false,
      options: [
        { id: 'opt_staging', label: 'Staging' },
        { id: 'opt_prod', label: 'Production' },
      ],
    },
  ],
};

const REQ_2 = {
  requestId: 'rq_2',
  allowPartialAnswers: false,
  questions: [
    {
      id: 'q1',
      header: 'Confirm',
      question: 'Proceed with rollout?',
      allowFreeForm: true,
      allowMultiple: false,
      options: [
        { id: 'opt_yes', label: 'Yes' },
        { id: 'opt_no', label: 'No' },
      ],
    },
  ],
};

window.__qCalls = [];
window.__nextOutcome = { ok: false, error: 'Hub rejected answer' };

function Harness() {
  const [req, setReq] = useState(REQ_1);
  window.__switchToReq2 = () => setReq(REQ_2);

  return (
    <I18nProvider initialLocale="en">
      <LiveAnnouncerProvider>
        <div id="tray-wrap" style={{ width: '420px', padding: '16px' }}>
          <NeedsYouTray
            pendingQuestion={req}
            onAnswerQuestion={async (requestId, answers, action) => {
              window.__qCalls.push({ requestId, answers, action });
              return window.__nextOutcome;
            }}
          />
        </div>
      </LiveAnnouncerProvider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-mqcard-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-mqcard'),
    logLevel: 'silent',
    server: {
      port: 42000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'mqcard-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__mqcard_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__mqcard_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__mqcard_test__.tsx') return '/__mqcard_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__mqcard_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: MinimalCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 40500 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const wsUrl = await waitForCdpTarget(cdpPort);
    cdp = await MinimalCdpClient.connect(wsUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `${baseUrl}/__mqcard_test__.html` });

    await waitUntil(async () =>
      Boolean(
        await cdp!.evalJson(
          `Boolean(document.querySelector('[data-decision-kind="question"] [data-action="answer-question"]'))`,
        ),
      ),
    );

    // 1. Untrusted synthetic click on option must be rejected
    await cdp.evalJson(`document.querySelector('.hi0-di-decision-card__opts button').click()`);
    const pressedAfterUntrusted = await cdp.evalJson<string>(
      `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
    );
    assert.equal(pressedAfterUntrusted, 'false');

    // 2. Trusted physical click selects option & enables submit
    await cdp.clickSelectorTrusted('.hi0-di-decision-card__opts button');
    await waitUntil(async () =>
      (await cdp!.evalJson<string>(
        `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
      )) === 'true',
    );

    // 3. Untrusted synthetic click on submit must NOT call onAnswerQuestion
    await cdp.evalJson(`document.querySelector('[data-action="answer-question"]').click()`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await cdp.evalJson<number>(`window.__qCalls.length`), 0);

    // 4. Trusted submit returning { ok: false, error } renders Alert AND preserves selection for retry
    await cdp.clickSelectorTrusted('[data-action="answer-question"]');
    await waitUntil(async () =>
      Boolean(
        await cdp!.evalJson<boolean>(
          `document.body.innerText.includes('Hub rejected answer')`,
        ),
      ),
    );
    const pressedAfterFailure = await cdp.evalJson<string>(
      `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
    );
    assert.equal(pressedAfterFailure, 'true');
    assert.equal(await cdp.evalJson<number>(`window.__qCalls.length`), 1);

    // 5. Retry with { ok: true } clears error Alert and resets selected option
    await cdp.evalJson(`window.__nextOutcome = { ok: true };`);
    await cdp.clickSelectorTrusted('[data-action="answer-question"]');
    await waitUntil(async () =>
      (await cdp!.evalJson<string>(
        `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
      )) === 'false',
    );
    const alertGoneAfterSuccess = await cdp.evalJson<boolean>(
      `!document.body.innerText.includes('Hub rejected answer')`,
    );
    assert.equal(alertGoneAfterSuccess, true);
    assert.equal(await cdp.evalJson<number>(`window.__qCalls.length`), 2);

    // 6. Switching request.requestId resets any active selection
    await cdp.clickSelectorTrusted('.hi0-di-decision-card__opts button');
    await waitUntil(async () =>
      (await cdp!.evalJson<string>(
        `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
      )) === 'true',
    );
    await cdp.evalJson(`window.__switchToReq2();`);
    await waitUntil(async () =>
      (await cdp!.evalJson<boolean>(
        `document.body.innerText.includes('Proceed with rollout?')`,
      )),
    );
    const pressedAfterRequestSwitch = await cdp.evalJson<string>(
      `document.querySelector('.hi0-di-decision-card__opts button').getAttribute('aria-pressed')`,
    );
    assert.equal(pressedAfterRequestSwitch, 'false');
  } finally {
    if (cdp) {
      try {
        cdp.close();
      } catch {
        // ignore
      }
    }
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 2000);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort temp profile cleanup if a Chrome helper process flushes late
    }
  }
});
