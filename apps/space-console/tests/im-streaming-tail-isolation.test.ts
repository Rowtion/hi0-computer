import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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
      returnByValue: true,
      awaitPromise: true,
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
      // ignore
    }
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

test('Hi0ImPanel uses passive scroll tracking and isolates live streaming in Hi0ImStreamingTail', () => {
  const drawerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/RightCompanionDrawer.tsx'),
    'utf8',
  );
  const panelSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/Hi0ImPanel.tsx'),
    'utf8',
  );

  assert.doesNotMatch(
    drawerSrc,
    /\buseManagedSessionStreaming\(/,
    'RightCompanionDrawer must not subscribe directly to useManagedSessionStreaming',
  );
  assert.match(
    panelSrc,
    /addEventListener\(\s*'scroll'\s*,\s*handleScroll\s*,\s*\{\s*passive:\s*true\s*\}\s*\)/,
    'Hi0ImPanel must track near-bottom state with a passive scroll listener',
  );
  assert.doesNotMatch(
    panelSrc,
    /messageTailKey\s*=\s*`[^`]*streamingText\.length/,
    'Hi0ImPanel messageTailKey must not depend on streamingText.length',
  );
});

const benchHarnessCode = `
import '/src/styles/generated-tokens.css';
import '/src/styles/tokens.css';
import '/src/styles/global.css';
import React, { useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n';
import { RightCompanionDrawer } from '/src/managed-agent/RightCompanionDrawer.tsx';
import { applyManagedEventsToStoreForTest, resetManagedAgentStoreForTest } from '/src/managed-agent/useManagedAgent.ts';

window.__IM_BENCH__ = {
  counts: {
    RightCompanionDrawer: 0,
    Hi0ImPanel: 0,
    Hi0ImMessageRow: 0,
    Hi0ImStreamingTail: 0,
  },
  syncLayoutReads: 0,
  inScrollHandler: false,
  inRafCallback: false,
  rafScheduled: 0,
};

// Track rAF callbacks so we distinguish deferred rAF reads from synchronous effect layout reads
const origRaf = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (cb) => {
  window.__IM_BENCH__.rafScheduled += 1;
  return origRaf((ts) => {
    window.__IM_BENCH__.inRafCallback = true;
    try {
      cb(ts);
    } finally {
      window.__IM_BENCH__.inRafCallback = false;
    }
  });
};

function makeLongMessages(count) {
  const out = [];
  const base = 1766000000000;
  for (let i = 0; i < count; i++) {
    out.push({
      id: 'm_' + i,
      sessionId: 'sess_im_bench',
      role: i % 2 === 0 ? 'user' : 'assistant',
      channel: 'text',
      text:
        i % 2 === 0
          ? 'User turn ' + i + ': please review the quarterly metrics and summarize key changes across regions.'
          : 'Assistant turn ' + i + ': summarized regional performance metrics, highlighted anomalies, and prepared follow-up recommendations for review.',
      createdAt: base + i * 30_000,
    });
  }
  return out;
}

resetManagedAgentStoreForTest();
window.__APPLY_EVENTS__ = applyManagedEventsToStoreForTest;

function BenchApp() {
  const [open, setOpen] = useState(true);
  const [session, setSession] = useState(() => ({
    id: 'sess_im_bench',
    agentId: 'default-operator',
    title: 'Hi0',
    sessionKind: 'main',
    desktopSlot: 0,
    status: 'running',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    createdAt: 1766000000000,
    updatedAt: 1766000000000,
    messages: makeLongMessages(12),
    pendingQuestion: null,
  }));

  const onOpenChange = useCallback((next) => setOpen(next), []);
  const onSendPrompt = useCallback(async (text) => {
    setSession((prev) => ({
      ...prev,
      messages: [
        ...prev.messages,
        {
          id: 'sent_' + prev.messages.length,
          sessionId: prev.id,
          role: 'user',
          channel: 'text',
          text,
          createdAt: Date.now(),
        },
      ],
    }));
    return { ok: true };
  }, []);
  const onCancel = useCallback(() => undefined, []);
  const onAnswerQuestion = useCallback(() => undefined, []);

  window.__SET_OPEN__ = setOpen;
  window.__SET_SESSION__ = setSession;
  window.__MAKE_MESSAGES__ = makeLongMessages;

  return (
    <I18nProvider>
      <div
        id="im-bench-root"
        style={{
          position: 'relative',
          width: '100vw',
          height: '460px',
          overflow: 'hidden',
          background: 'var(--md-sys-color-surface)',
        }}
      >
        <RightCompanionDrawer
          visible
          open={open}
          hideHandle
          configured
          session={session}
          onOpenChange={onOpenChange}
          onSendPrompt={onSendPrompt}
          onCancel={onCancel}
          onAnswerQuestion={onAnswerQuestion}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<BenchApp />);
`;

test('streaming regression benchmark: RightCompanionDrawer and historical Hi0ImMessageRow stay at 0 re-renders with 0 synchronous scroll layout reads', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-im-tail-bench-',
    plugins: [
      {
        name: 'im-tail-bench-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url?.startsWith('/__im_tail_bench__.html')) {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__im_tail_bench__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            if (req.url?.startsWith('/api/')) {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ ok: true }));
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__im_tail_bench__.tsx') return '/__im_tail_bench__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__im_tail_bench__.tsx') return benchHarnessCode;
          return null;
        },
        transform(code, id) {
          const cleanId = id.split('?')[0] ?? id;
          if (cleanId.endsWith('/RightCompanionDrawer.tsx')) {
            return code.replace(
              'const handleRef = useRef<HTMLButtonElement | null>(null);',
              'if (globalThis.__IM_BENCH__) globalThis.__IM_BENCH__.counts.RightCompanionDrawer += 1;\n  const handleRef = useRef<HTMLButtonElement | null>(null);',
            );
          }
          if (cleanId.endsWith('/Hi0ImMessageRow.tsx')) {
            return code.replace(
              'const { t, locale } = useI18n();',
              'if (globalThis.__IM_BENCH__) globalThis.__IM_BENCH__.counts.Hi0ImMessageRow += 1;\n  const { t, locale } = useI18n();',
            );
          }
          if (cleanId.endsWith('/Hi0ImPanel.tsx')) {
            return code
              .replace(
                'const liveStreaming = useManagedSessionStreaming(',
                'if (globalThis.__IM_BENCH__) globalThis.__IM_BENCH__.counts.Hi0ImStreamingTail += 1;\n  const liveStreaming = useManagedSessionStreaming(',
              )
              .replace(
                'const scrollRef = useRef<HTMLDivElement | null>(null);',
                'if (globalThis.__IM_BENCH__) globalThis.__IM_BENCH__.counts.Hi0ImPanel += 1;\n  const scrollRef = useRef<HTMLDivElement | null>(null);',
              );
          }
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
      url: `${vite.baseUrl}/__im_tail_bench__.html`,
      windowSize: '1280,520',
      prefix: 'hi0-im-tail-bench-',
    });
    cleanupChrome = launched.cleanup;

    cdp = await SimpleCdpClient.connect(launched.pageWebSocketUrl);
    await cdp.send('Runtime.enable');

    const mounted = await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean(document.querySelector(".hi0-im__scroll") && window.__APPLY_EVENTS__)',
        ),
      (ok) => ok === true,
      25_000,
    );
    assert.equal(mounted, true, 'IM benchmark harness must mount cleanly');

    // Wait for initial mount rAF scroll to settle at bottom
    await waitFor(
      () =>
        cdp!.eval<boolean>(`(() => {
          const el = document.querySelector('.hi0-im__scroll');
          return Boolean(el && el.scrollHeight > el.clientHeight + 200 && el.scrollHeight - el.scrollTop - el.clientHeight < 20);
        })()`),
      (ok) => ok === true,
      5_000,
    );

    // Instrument scroll container layout metric getters to detect any synchronous layout reads during streaming commits
    await cdp.eval(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      for (const prop of ['scrollHeight', 'scrollTop', 'clientHeight']) {
        const desc = Object.getOwnPropertyDescriptor(proto, prop);
        Object.defineProperty(el, prop, {
          configurable: true,
          get() {
            if (!window.__IM_BENCH__.inScrollHandler && !window.__IM_BENCH__.inRafCallback) {
              window.__IM_BENCH__.syncLayoutReads += 1;
            }
            return desc.get.call(this);
          },
          set: desc.set
            ? function (val) {
                return desc.set.call(this, val);
              }
            : undefined,
        });
      }
      window.addEventListener('scroll', (ev) => {
        if (ev.target !== el) return;
        window.__IM_BENCH__.inScrollHandler = true;
      }, { capture: true, passive: true });
      el.addEventListener('scroll', () => {
        window.__IM_BENCH__.inScrollHandler = false;
      }, { passive: true });
    })()`);

    // Start streaming turn
    await cdp.eval(`
      window.__APPLY_EVENTS__([
        {
          seq: 1,
          sessionId: 'sess_im_bench',
          timestamp: 1766001000000,
          type: 'turn.started',
          turnId: 'turn_1',
        }
      ]);
    `);

    await new Promise((r) => setTimeout(r, 120));

    const beforeBurst = await cdp.eval<{
      counts: Record<string, number>;
    }>(`(() => {
      window.__IM_BENCH__.syncLayoutReads = 0;
      window.__IM_BENCH__.rafScheduled = 0;
      return { counts: { ...window.__IM_BENCH__.counts } };
    })()`);

    // Burst 30 text.delta chunks
    await cdp.eval(`
      for (let i = 0; i < 30; i++) {
        window.__APPLY_EVENTS__([
          {
            seq: 10 + i,
            sessionId: 'sess_im_bench',
            timestamp: 1766001001000 + i,
            type: 'text.delta',
            delta: 'chunk-' + i + ' streaming token output line.\\n\\n',
          }
        ]);
      }
    `);

    const tailRendered = await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean((document.querySelector(".hi0-im__scroll")?.textContent || "").includes("chunk-29"))',
        ),
      (ok) => ok === true,
      5_000,
    );
    assert.equal(tailRendered, true, 'Hi0ImStreamingTail must render live streamed text');

    // Wait two animation frames for coalesced rAF auto-scroll
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const afterBurst = await cdp.eval<{
      counts: Record<string, number>;
      syncLayoutReads: number;
      distanceFromBottom: number;
    }>(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      const sh = Object.getOwnPropertyDescriptor(proto, 'scrollHeight').get.call(el);
      const st = Object.getOwnPropertyDescriptor(proto, 'scrollTop').get.call(el);
      const ch = Object.getOwnPropertyDescriptor(proto, 'clientHeight').get.call(el);
      return {
        counts: { ...window.__IM_BENCH__.counts },
        syncLayoutReads: window.__IM_BENCH__.syncLayoutReads,
        distanceFromBottom: sh - st - ch,
      };
    })()`);

    assert.equal(
      afterBurst.counts.RightCompanionDrawer - beforeBurst.counts.RightCompanionDrawer,
      0,
      'RightCompanionDrawer must have 0 re-renders across 30 text.delta updates',
    );
    assert.equal(
      afterBurst.counts.Hi0ImPanel - beforeBurst.counts.Hi0ImPanel,
      0,
      'Hi0ImPanel must have 0 re-renders across 30 text.delta updates',
    );
    assert.equal(
      afterBurst.counts.Hi0ImMessageRow - beforeBurst.counts.Hi0ImMessageRow,
      0,
      'Historical Hi0ImMessageRow instances must have 0 re-renders across 30 text.delta updates',
    );
    assert.ok(
      afterBurst.counts.Hi0ImStreamingTail > beforeBurst.counts.Hi0ImStreamingTail,
      'Hi0ImStreamingTail leaf must re-render to display streamed chunks',
    );
    assert.equal(
      afterBurst.syncLayoutReads,
      0,
      'Streaming commits must perform 0 synchronous reads of scrollHeight, scrollTop, or clientHeight',
    );
    assert.ok(
      afterBurst.distanceFromBottom < 20,
      `Viewport should stay pinned to bottom during streaming (distance=${afterBurst.distanceFromBottom})`,
    );

    if (process.env.HI0_CAPTURE_SCREENSHOT) {
      const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      writeFileSync(process.env.HI0_CAPTURE_SCREENSHOT, Buffer.from(shot.data, 'base64'));
    }

    // Scenario B: Scroll up > 140px pauses auto-scroll; scrolling back near bottom resumes
    await cdp.eval(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    })()`);

    await cdp.eval(`
      for (let i = 0; i < 10; i++) {
        window.__APPLY_EVENTS__([
          {
            seq: 100 + i,
            sessionId: 'sess_im_bench',
            timestamp: 1766001005000 + i,
            type: 'text.delta',
            delta: 'paused-' + i + ' extra line.\\n\\n',
          }
        ]);
      }
    `);

    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean((document.querySelector(".hi0-im__scroll")?.textContent || "").includes("paused-9"))',
        ),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const scrollTopWhilePaused = await cdp.eval<number>(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      return Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop').get.call(el);
    })()`);
    assert.equal(
      scrollTopWhilePaused,
      0,
      'Scrolling up > 140px must pause auto-scroll while streaming continues',
    );

    // Scroll back within 140px of bottom and emit another chunk -> auto-scroll resumes
    await cdp.eval(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      const sh = Object.getOwnPropertyDescriptor(proto, 'scrollHeight').get.call(el);
      const ch = Object.getOwnPropertyDescriptor(proto, 'clientHeight').get.call(el);
      el.scrollTop = Math.max(0, sh - ch - 40);
      el.dispatchEvent(new Event('scroll'));
      window.__APPLY_EVENTS__([
        {
          seq: 150,
          sessionId: 'sess_im_bench',
          timestamp: 1766001009000,
          type: 'text.delta',
          delta: 'resumed-final-token\\n\\n',
        }
      ]);
    })()`);

    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean((document.querySelector(".hi0-im__scroll")?.textContent || "").includes("resumed-final-token"))',
        ),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const distanceAfterResume = await cdp.eval<number>(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      const sh = Object.getOwnPropertyDescriptor(proto, 'scrollHeight').get.call(el);
      const st = Object.getOwnPropertyDescriptor(proto, 'scrollTop').get.call(el);
      const ch = Object.getOwnPropertyDescriptor(proto, 'clientHeight').get.call(el);
      return sh - st - ch;
    })()`);
    assert.ok(
      distanceAfterResume < 20,
      `Auto-scroll must resume after returning near bottom (distance=${distanceAfterResume})`,
    );

    // Scenario C: New pendingQuestion scrolls into view even when user had scrolled up
    await cdp.eval(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      window.__SET_SESSION__((prev) => ({
        ...prev,
        status: 'waiting_question',
        pendingQuestion: {
          requestId: 'req_scroll_1',
          sessionId: prev.id,
          createdAt: 1766001010000,
          allowPartialAnswers: false,
          questions: [
            {
              id: 'confirm',
              header: 'Confirm',
              question: 'Proceed with deployment?',
              options: [
                { id: 'yes', label: 'Yes' },
                { id: 'no', label: 'No' },
              ],
            },
          ],
        },
      }));
    })()`);

    await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.querySelector(".hi0-mqcard"))'),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const distanceAfterQuestion = await cdp.eval<number>(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      const sh = Object.getOwnPropertyDescriptor(proto, 'scrollHeight').get.call(el);
      const st = Object.getOwnPropertyDescriptor(proto, 'scrollTop').get.call(el);
      const ch = Object.getOwnPropertyDescriptor(proto, 'clientHeight').get.call(el);
      return sh - st - ch;
    })()`);
    assert.ok(
      distanceAfterQuestion < 20,
      `New pendingQuestion must scroll into view (distance=${distanceAfterQuestion})`,
    );

    // Scenario D: Sending a prompt scrolls back to bottom even when user had scrolled up
    await cdp.eval(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      const ta = document.querySelector('textarea');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      nativeSetter.call(ta, 'Follow-up prompt from user');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean(document.querySelector(".hi0-im__send-btn[data-ready=\\"true\\"]"))',
        ),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`document.querySelector('.hi0-im__send-btn').click()`);

    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'Boolean((document.querySelector(".hi0-im__scroll")?.textContent || "").includes("Follow-up prompt from user"))',
        ),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const distanceAfterSend = await cdp.eval<number>(`(() => {
      const el = document.querySelector('.hi0-im__scroll');
      const proto = Element.prototype;
      const sh = Object.getOwnPropertyDescriptor(proto, 'scrollHeight').get.call(el);
      const st = Object.getOwnPropertyDescriptor(proto, 'scrollTop').get.call(el);
      const ch = Object.getOwnPropertyDescriptor(proto, 'clientHeight').get.call(el);
      return sh - st - ch;
    })()`);
    assert.ok(
      distanceAfterSend < 20,
      `Sending a prompt must scroll latest message into view (distance=${distanceAfterSend})`,
    );

    // Scenario E: Closed drawer never subscribes to live text.delta updates
    await cdp.eval(`window.__SET_OPEN__(false)`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          'document.querySelector("[data-companion-drawer]")?.getAttribute("data-open") === "false"',
        ),
      (ok) => ok === true,
      5_000,
    );
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const beforeClosedBurst = await cdp.eval<Record<string, number>>(
      '({ ...window.__IM_BENCH__.counts })',
    );

    await cdp.eval(`
      for (let i = 0; i < 15; i++) {
        window.__APPLY_EVENTS__([
          {
            seq: 200 + i,
            sessionId: 'sess_im_bench',
            timestamp: 1766001020000 + i,
            type: 'text.delta',
            delta: 'closed-' + i + ' ',
          }
        ]);
      }
    `);
    await cdp.eval(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const afterClosedBurst = await cdp.eval<Record<string, number>>(
      '({ ...window.__IM_BENCH__.counts })',
    );

    assert.equal(
      afterClosedBurst.Hi0ImStreamingTail - beforeClosedBurst.Hi0ImStreamingTail,
      0,
      'Closed drawer must not subscribe to live text.delta updates',
    );
    assert.equal(
      afterClosedBurst.Hi0ImPanel - beforeClosedBurst.Hi0ImPanel,
      0,
      'Closed drawer Hi0ImPanel must have 0 re-renders on text.delta updates',
    );
    assert.equal(
      afterClosedBurst.RightCompanionDrawer - beforeClosedBurst.RightCompanionDrawer,
      0,
      'Closed RightCompanionDrawer must have 0 re-renders on text.delta updates',
    );
  } finally {
    cdp?.close();
    cleanupChrome?.();
    await vite.close();
  }
});
