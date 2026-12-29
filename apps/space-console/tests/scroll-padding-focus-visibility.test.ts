import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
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

  async pressTab(shiftKey = false): Promise<void> {
    const modifiers = shiftKey ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
      modifiers,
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

test('MacScrollArea and sticky scroll containers declare WCAG C43 scroll-padding offsets', () => {
  const macScrollSrc = readFileSync(resolve(consoleRoot, 'src/components/MacScrollArea.tsx'), 'utf8');
  assert.match(macScrollSrc, /scrollPaddingBlockStart\?:\s*string/);
  assert.match(macScrollSrc, /scrollPaddingBlockEnd\?:\s*string/);
  assert.match(macScrollSrc, /scroll-padding-block-start/);
  assert.match(macScrollSrc, /scroll-padding-block-end/);
  assert.match(macScrollSrc, /--hi0-scroll-padding-start/);
  assert.match(macScrollSrc, /--hi0-scroll-padding-end/);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(consoleCss, /\[data-overlayscrollbars-viewport\]/);
  assert.match(consoleCss, /scroll-padding-block-end:\s*var\(--hi0-scroll-padding-end,\s*0px\)/);

  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');
  assert.match(activityCss, /scroll-padding-block-end:\s*var\(--hi0-sheet-scroll-pad-end,\s*0px\)/);

  const msessCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'), 'utf8');
  assert.match(msessCss, /\.hi0-msess__scroll\s*\{[^}]*overflow-y:\s*auto;/s);
  assert.match(msessCss, /\.hi0-msess__composer-dock\s*\{[^}]*flex-shrink:\s*0;/s);

  const msessSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx'), 'utf8');
  assert.match(msessSrc, /ResizeObserver/);
  assert.match(msessSrc, /--hi0-sheet-scroll-pad-end/);

  const iuiCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/intelligent-ui.css'), 'utf8');
  assert.match(iuiCss, /scroll-padding-block-start:\s*44px/);
});

test('Keyboard Tab and Shift+Tab traversal keeps focused controls unobstructed by sticky overlays across all three scroll containers', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, MotionConfig, domAnimation } from 'motion/react';
import '/src/styles/global.css';
import '/src/console.css';
import '/src/native-apps/hi0-activity.css';
import '/src/managed-agent/managed-session-view.css';
import '/src/agent-island/activity-hierarchy.css';
import '/src/managed-agent/intelligent-ui.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import { ActionFeedbackProvider } from '/src/lib/action-feedback.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { MacScrollArea } from '/src/components/MacScrollArea.tsx';
import { ActivityTimeline } from '/src/agent-island/ActivityTimeline.tsx';
import { ManagedSessionDetailView } from '/src/managed-agent/ManagedSessionDetailView.tsx';
import { IntelligentUiRenderer } from '/src/managed-agent/IntelligentUiRenderer.tsx';

window.__HARNESS_ERRORS__ = [];
window.addEventListener('error', (e) => window.__HARNESS_ERRORS__.push(String(e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => window.__HARNESS_ERRORS__.push(String(e.reason)));

const now = Date.now();

const managedSession = {
  id: 'sess-scroll-pad-1',
  title: 'WCAG Scroll Padding Verification',
  status: 'idle',
  createdAt: now - 60000,
  updatedAt: now,
  messages: Array.from({ length: 6 }, (_, idx) => ({
    id: 'msg-' + idx,
    role: 'assistant',
    createdAt: now - (6 - idx) * 5000,
    thought: 'Step ' + (idx + 1) + ' reasoning trace for scroll-padding verification.',
    text: 'Completed step ' + (idx + 1) + ' with generated deliverable output.',
    toolTraces: [
      {
        id: 'trace-' + idx,
        toolName: 'shell_exec',
        status: 'ok',
        durationMs: 420 + idx * 10,
        inputPreview: JSON.stringify({ command: 'echo "verification step ' + (idx + 1) + '"' }),
        outputPreview: JSON.stringify({ exitCode: 0, stdout: 'step ' + (idx + 1) + ' ok' }),
      },
    ],
  })),
};

const timelineEntries = Array.from({ length: 10 }, (_, idx) => ({
  id: 'entry-' + idx,
  traceId: 'trace-run-1',
  phaseId: 'phase-1',
  kind: 'shell',
  tool: 'shell_exec',
  summary: 'Run verification command #' + (idx + 1),
  command: 'pnpm --filter @hi0/space-console test -- step-' + (idx + 1),
  status: 'ok',
  startedAt: now - 20000 + idx * 1000,
  elapsedMs: 180 + idx * 20,
  workspaceDiff: ['+ reports/artifact-' + (idx + 1) + '.md'],
}));

const timelineHierarchies = [
  {
    traceId: 'trace-run-1',
    title: 'Verify sticky footer scroll padding',
    status: 'done',
    startedAt: now - 25000,
    updatedAt: now,
    elapsedMs: 12000,
    stepCount: timelineEntries.length,
    phases: [
      {
        id: 'phase-1',
        kind: 'shell',
        title: 'Run shell checks',
        status: 'done',
        stepCount: timelineEntries.length,
        startedAt: now - 20000,
        elapsedMs: 9000,
        targets: ['reports/artifact-1.md'],
        stepIds: timelineEntries.map((e) => e.id),
      },
    ],
  },
];

const tableDocument = {
  version: 1,
  title: 'Accessible Metrics Table',
  root: {
    type: 'table',
    columns: [
      { key: 'name', label: 'Metric' },
      { key: 'owner', label: 'Owner' },
      { key: 'score', label: 'Score', numeric: true },
    ],
    rows: Array.from({ length: 24 }, (_, idx) => ({
      name: 'Row Item ' + String(idx + 1).padStart(2, '0'),
      owner: 'Team ' + ((idx % 4) + 1),
      score: 80 + (idx % 20),
      __sourceUrl: 'https://example.com/item/' + (idx + 1),
    })),
  },
};

function TestHarness() {
  const [surface, setSurface] = useState('managed');

  return (
    <I18nProvider>
      <LazyMotion features={domAnimation}>
        <MotionConfig reducedMotion="user">
          <LiveAnnouncerProvider>
            <ActionFeedbackProvider>
              <div style={{ padding: 16, background: 'var(--hi0-canvas, #0f1117)', minHeight: '100vh' }}>
              <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                <button id="switch-managed" type="button" onClick={() => setSurface('managed')}>Managed</button>
                <button id="switch-timeline" type="button" onClick={() => setSurface('timeline')}>Timeline</button>
                <button id="switch-table" type="button" onClick={() => setSurface('table')}>Table</button>
              </div>

              {surface === 'managed' && (
                <div
                  id="managed-scroll-host"
                  className="hi0-act-sheet__scroll"
                  style={{ height: 380, border: '1px solid rgba(128,128,128,0.3)', borderRadius: 12 }}
                >
                  <div className="hi0-act-flow">
                    <ManagedSessionDetailView
                      configured
                      session={managedSession}
                      streaming={null}
                      taskOutputs={[
                        {
                          path: 'reports/summary.md',
                          name: 'summary.md',
                          size: 1024,
                          mtimeMs: now,
                          isDirectory: false,
                        },
                      ]}
                      onCreateSession={async () => {}}
                      onDeleteSession={async () => {}}
                      onRerunSession={async () => {}}
                      onOpenOutput={() => {}}
                      onSendPrompt={async () => {}}
                      onSteer={async () => {}}
                      onCancel={async () => {}}
                      onAnswerQuestion={async () => true}
                    />
                  </div>
                </div>
              )}

              {surface === 'timeline' && (
                <div id="timeline-host" style={{ width: 380, background: '#090b0f', padding: 10, borderRadius: 12 }}>
                  <MacScrollArea
                    scrollPaddingBlockEnd="var(--hi0-scroll-padding-end, 56px)"
                    style={{ maxHeight: 240 }}
                  >
                    <ActivityTimeline
                      variant="compact"
                      hierarchies={timelineHierarchies}
                      entries={timelineEntries}
                      onOpenRun={() => {}}
                      onOpenOutput={() => {}}
                    />
                  </MacScrollArea>
                </div>
              )}

              {surface === 'table' && (
                <div id="table-host" style={{ width: 640 }}>
                  <IntelligentUiRenderer
                    document={tableDocument}
                    scopeKey="test-scroll-pad-table"
                    hidePinAction
                  />
                </div>
              )}
            </div>
            </ActionFeedbackProvider>
          </LiveAnnouncerProvider>
        </MotionConfig>
      </LazyMotion>
    </I18nProvider>
  );
}

document.documentElement.dataset.theme = 'dark';
createRoot(document.getElementById('root')).render(<TestHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-scroll-pad-test-'));
  const vitePort = await allocateFreePort();
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-scroll-pad'),
    logLevel: 'silent',
    server: {
      port: vitePort,
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'scroll-padding-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__scroll_pad_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__scroll_pad_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__scroll_pad_test__.tsx') return '/__scroll_pad_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__scroll_pad_test__.tsx') return harnessCode;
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
        '--window-size=1280,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__scroll_pad_test__.html`,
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

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('.hi0-msess__composer'))`),
      Boolean,
      25_000,
    );
    if (!mounted) {
      const diag = await cdp.eval<string>(
        `JSON.stringify({ errors: window.__HARNESS_ERRORS__ ?? [], html: document.getElementById('root')?.innerHTML?.slice(0, 400) ?? '' })`,
      );
      assert.fail(`ManagedSessionDetailView harness failed to mount: ${diag}`);
    }

    // ── Surface 1: ManagedSessionDetailView (.hi0-msess__scroll above non-overlapping .hi0-msess__composer-dock)
    const initialComposerPad = await waitFor(
      () =>
        cdp!.eval<{ scrollBottom: number; composerTop: number; composerHeight: number; scrollHeight: number; clientHeight: number }>(`(() => {
          const sc = document.querySelector('.hi0-msess__scroll');
          const comp = document.querySelector('.hi0-msess__composer-dock');
          const sr = sc ? sc.getBoundingClientRect() : null;
          const cr = comp ? comp.getBoundingClientRect() : null;
          return {
            scrollBottom: sr ? Math.round(sr.bottom) : 0,
            composerTop: cr ? Math.round(cr.top) : 0,
            composerHeight: cr ? Math.ceil(cr.height) : 0,
            scrollHeight: sc ? sc.scrollHeight : 0,
            clientHeight: sc ? sc.clientHeight : 0,
          };
        })()`),
      (s) => s.composerHeight > 0 && s.scrollHeight > s.clientHeight,
    );
    assert.ok(
      initialComposerPad.scrollHeight > initialComposerPad.clientHeight,
      'ManagedSessionDetailView scroll container must overflow for test validity',
    );
    assert.ok(
      initialComposerPad.scrollBottom <= initialComposerPad.composerTop + 1,
      `Message scroll viewport bottom (${initialComposerPad.scrollBottom}) must sit strictly above docked composer top (${initialComposerPad.composerTop})`,
    );

    const checkManagedTraversal = async (label: string) => {
      await cdp!.eval(`(() => {
        const sc = document.querySelector('.hi0-msess__scroll');
        if (sc) sc.scrollTop = 0;
        const first = sc?.querySelector('.hi0-msess__header button, .hi0-msess__stream button');
        first?.focus();
      })()`);

      let checkedControls = 0;
      for (let i = 0; i < 40; i++) {
        await cdp!.pressTab(false);
        const state = await cdp!.eval<{
          inStream: boolean;
          inComposer: boolean;
          overlap: number;
          tag: string;
          cls: string;
        }>(`(() => {
          const el = document.activeElement;
          const stream = document.querySelector('.hi0-msess__stream');
          const comp = document.querySelector('.hi0-msess__composer-dock');
          const inStream = Boolean(el && stream && stream.contains(el));
          const inComposer = Boolean(el && comp && comp.contains(el));
          if (!inStream || !comp) return { inStream, inComposer, overlap: 0, tag: el?.tagName ?? '', cls: el?.className ?? '' };
          const er = el.getBoundingClientRect();
          const cr = comp.getBoundingClientRect();
          const overlap = Math.max(0, er.bottom - cr.top);
          return { inStream, inComposer, overlap, tag: el.tagName, cls: String(el.className || '') };
        })()`);

        if (state.inComposer) break;
        if (state.inStream) {
          checkedControls++;
          assert.equal(
            state.overlap,
            0,
            `${label}: focused ${state.tag}.${state.cls} overlapped docked composer by ${state.overlap}px`,
          );
        }
      }
      assert.ok(checkedControls >= 6, `${label}: expected to traverse at least 6 controls in .hi0-msess__stream, got ${checkedControls}`);
    };

    await checkManagedTraversal('ManagedSessionDetailView initial composer');

    // Grow composer dynamically with multi-line text and verify message scroll viewport shrinks cleanly without overlapping
    const expandedPad = await waitFor(
      async () => {
        await cdp!.eval(`(() => {
          const ta = document.querySelector('.hi0-msess__composer textarea');
          if (!ta) return;
          ta.style.height = '180px';
          ta.value = 'Line 1\\nLine 2\\nLine 3\\nLine 4\\nLine 5\\nLine 6';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        return cdp!.eval<{ scrollBottom: number; composerTop: number; composerHeight: number }>(`(() => {
          const sc = document.querySelector('.hi0-msess__scroll');
          const comp = document.querySelector('.hi0-msess__composer-dock');
          const sr = sc ? sc.getBoundingClientRect() : null;
          const cr = comp ? comp.getBoundingClientRect() : null;
          return {
            scrollBottom: sr ? Math.round(sr.bottom) : 0,
            composerTop: cr ? Math.round(cr.top) : 0,
            composerHeight: cr ? Math.ceil(cr.height) : 0,
          };
        })()`);
      },
      (s) => s.composerHeight > initialComposerPad.composerHeight + 40 && s.scrollBottom <= s.composerTop + 1,
    );
    assert.ok(
      expandedPad.scrollBottom <= expandedPad.composerTop + 1,
      `Message scroll viewport bottom (${expandedPad.scrollBottom}) must remain above expanded composer top (${expandedPad.composerTop})`,
    );
    await checkManagedTraversal('ManagedSessionDetailView expanded multi-line composer');

    // ── Surface 2: ActivityTimeline inside MacScrollArea (#timeline-host + .hi0-hier__footer)
    await cdp.eval(`document.getElementById('switch-timeline').click()`);
    const timelineReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('#timeline-host [data-overlayscrollbars-viewport]') && document.querySelector('.hi0-hier__phase-btn'))`,
        ),
      Boolean,
    );
    assert.equal(timelineReady, true, 'ActivityTimeline inside MacScrollArea should mount');

    // Expand phase so copy buttons and file buttons overflow behind sticky footer
    await cdp.eval(`document.querySelector('.hi0-hier__phase-btn')?.click()`);
    const timelineMetrics = await waitFor(
      () =>
        cdp!.eval<{ padEnd: number; copyCount: number; fileCount: number; overflows: boolean; settled: boolean }>(`(() => {
          const vp = document.querySelector('#timeline-host [data-overlayscrollbars-viewport]');
          const wrap = document.querySelector('.hi0-hier__l4-wrap');
          const rows = Array.from(document.querySelectorAll('.hi0-hier__l4-row'));
          const copyCount = document.querySelectorAll('.hi0-hier__copy-btn').length;
          const fileCount = document.querySelectorAll('.hi0-hier__l4-file').length;
          const wrapSettled = Boolean(
            wrap &&
              (wrap.style.height === 'auto' || wrap.style.height === '') &&
              Math.abs(wrap.getBoundingClientRect().height - wrap.scrollHeight) <= 1,
          );
          const rowsSettled =
            rows.length >= 6 &&
            rows.every((r) => {
              const cs = getComputedStyle(r);
              return cs.opacity === '1' && (cs.transform === 'none' || cs.transform === 'matrix(1, 0, 0, 1, 0, 0)');
            });
          return {
            padEnd: vp ? parseFloat(getComputedStyle(vp).scrollPaddingBlockEnd) || 0 : 0,
            copyCount,
            fileCount,
            overflows: Boolean(vp && vp.scrollHeight > vp.clientHeight),
            settled: wrapSettled && rowsSettled,
          };
        })()`),
      (m) => m.copyCount >= 6 && m.fileCount >= 6 && m.overflows && m.padEnd >= 52 && m.settled,
    );
    assert.ok(timelineMetrics.settled, 'ActivityTimeline L4 expand animation should settle before keyboard traversal');
    assert.ok(timelineMetrics.padEnd >= 52, `MacScrollArea viewport scroll-padding-block-end must be >= 52px, got ${timelineMetrics.padEnd}`);

    await cdp.eval(`(() => {
      const vp = document.querySelector('#timeline-host [data-overlayscrollbars-viewport]');
      vp.scrollTop = 0;
      document.querySelector('.hi0-hier__phase-btn')?.focus();
    })()`);

    let checkedTimelineBtns = 0;
    for (let i = 0; i < 30; i++) {
      await cdp.pressTab(false);
      const state: {
        isTimelineControl: boolean;
        inFooter: boolean;
        overlap: number;
        cls: string;
      } = await cdp.eval(`(() => {
        const el = document.activeElement;
        const footer = document.querySelector('.hi0-hier__footer');
        const inFooter = Boolean(el && footer && footer.contains(el));
        const isTimelineControl = Boolean(el && (el.classList.contains('hi0-hier__copy-btn') || el.classList.contains('hi0-hier__l4-file')));
        if (!isTimelineControl || !footer) return { isTimelineControl, inFooter, overlap: 0, cls: String(el?.className || '') };
        const er = el.getBoundingClientRect();
        const fr = footer.getBoundingClientRect();
        return { isTimelineControl, inFooter, overlap: Math.max(0, er.bottom - fr.top), cls: String(el.className || '') };
      })()`);
      if (state.inFooter) break;
      if (state.isTimelineControl) {
        checkedTimelineBtns++;
        assert.equal(
          state.overlap,
          0,
          `ActivityTimeline focused .${state.cls} overlapped sticky .hi0-hier__footer by ${state.overlap}px`,
        );
      }
    }
    assert.ok(checkedTimelineBtns >= 10, `Expected to traverse >= 10 timeline copy/file buttons, got ${checkedTimelineBtns}`);

    // ── Surface 3: IntelligentUiRenderer table (.hi0-iui__table-wrap + sticky .hi0-iui__table thead)
    await cdp.eval(`document.getElementById('switch-table').click()`);
    const tableMetrics = await waitFor(
      () =>
        cdp!.eval<{ padStart: number; linkCount: number; overflows: boolean }>(`(() => {
          const wrap = document.querySelector('.hi0-iui__table-wrap');
          const links = document.querySelectorAll('.hi0-iui__table-row-link');
          return {
            padStart: wrap ? parseFloat(getComputedStyle(wrap).scrollPaddingBlockStart) || 0 : 0,
            linkCount: links.length,
            overflows: Boolean(wrap && wrap.scrollHeight > wrap.clientHeight),
          };
        })()`),
      (m) => m.linkCount >= 20 && m.overflows,
    );
    assert.equal(tableMetrics.padStart, 44, 'Expected .hi0-iui__table-wrap scroll-padding-block-start to be 44px');

    // Focus the last row link at the bottom of the table, then Shift+Tab backward all the way up
    await cdp.eval(`(() => {
      const links = Array.from(document.querySelectorAll('.hi0-iui__table-row-link'));
      const last = links[links.length - 1];
      last.scrollIntoView({ block: 'end' });
      last.focus();
    })()`);

    let checkedTableLinks = 0;
    for (let i = 0; i < 24; i++) {
      await cdp.pressTab(true);
      const state: {
        isRowLink: boolean;
        overlap: number;
        text: string;
      } = await cdp.eval(`(() => {
        const el = document.activeElement;
        const thead = document.querySelector('.hi0-iui__table thead');
        const isRowLink = Boolean(el && el.classList.contains('hi0-iui__table-row-link'));
        if (!isRowLink || !thead) return { isRowLink, overlap: 0, text: '' };
        const er = el.getBoundingClientRect();
        const hr = thead.getBoundingClientRect();
        return { isRowLink, overlap: Math.max(0, hr.bottom - er.top), text: el.textContent || '' };
      })()`);
      if (!state.isRowLink) break;
      checkedTableLinks++;
      assert.equal(
        state.overlap,
        0,
        `IntelligentUiRenderer Shift+Tab focused "${state.text}" overlapped sticky thead by ${state.overlap}px`,
      );
    }
    assert.ok(checkedTableLinks >= 20, `Expected to traverse >= 20 table row links with Shift+Tab, got ${checkedTableLinks}`);

    // Negative control: removing scroll-padding-block-start on .hi0-iui__table-wrap must cause thead overlap
    const negativeControlOverlap = await cdp.eval<number>(`(() => {
      const wrap = document.querySelector('.hi0-iui__table-wrap');
      const links = Array.from(document.querySelectorAll('.hi0-iui__table-row-link'));
      const thead = document.querySelector('.hi0-iui__table thead');
      wrap.style.scrollPaddingBlockStart = '0px';
      const last = links[links.length - 1];
      last.scrollIntoView({ block: 'end' });
      last.focus();
      let maxOverlap = 0;
      for (let i = links.length - 2; i >= 0; i--) {
        links[i].focus();
        const er = links[i].getBoundingClientRect();
        const hr = thead.getBoundingClientRect();
        maxOverlap = Math.max(maxOverlap, hr.bottom - er.top);
      }
      return maxOverlap;
    })()`);
    assert.ok(
      negativeControlOverlap > 0,
      `Negative control expected overlap > 0 when scroll-padding is removed, got ${negativeControlOverlap}`,
    );

    // Negative control for ActivityTimeline MacScrollArea: clearing scroll-padding-block-end must cause sticky footer overlap
    await cdp.eval(`document.getElementById('switch-timeline').click()`);
    const negTimelineReady = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('#timeline-host [data-overlayscrollbars-viewport]') && document.querySelector('.hi0-hier__phase-btn'))`,
        ),
      Boolean,
    );
    assert.equal(negTimelineReady, true, 'ActivityTimeline inside MacScrollArea should remount for negative control');
    await cdp.eval(`document.querySelector('.hi0-hier__phase-btn')?.click()`);
    const negTimelineMetrics = await waitFor(
      () =>
        cdp!.eval<{ padEnd: number; copyCount: number; fileCount: number; overflows: boolean; hasFooter: boolean; settled: boolean }>(`(() => {
          const vp = document.querySelector('#timeline-host [data-overlayscrollbars-viewport]');
          const wrap = document.querySelector('.hi0-hier__l4-wrap');
          const rows = Array.from(document.querySelectorAll('.hi0-hier__l4-row'));
          const footer = document.querySelector('.hi0-hier__footer');
          const copyCount = document.querySelectorAll('.hi0-hier__copy-btn').length;
          const fileCount = document.querySelectorAll('.hi0-hier__l4-file').length;
          const wrapSettled = Boolean(
            wrap &&
              (wrap.style.height === 'auto' || wrap.style.height === '') &&
              Math.abs(wrap.getBoundingClientRect().height - wrap.scrollHeight) <= 1,
          );
          const rowsSettled =
            rows.length >= 6 &&
            rows.every((r) => {
              const cs = getComputedStyle(r);
              return cs.opacity === '1' && (cs.transform === 'none' || cs.transform === 'matrix(1, 0, 0, 1, 0, 0)');
            });
          return {
            padEnd: vp ? parseFloat(getComputedStyle(vp).scrollPaddingBlockEnd) || 0 : 0,
            copyCount,
            fileCount,
            overflows: Boolean(vp && vp.scrollHeight > vp.clientHeight),
            hasFooter: Boolean(footer),
            settled: wrapSettled && rowsSettled,
          };
        })()`),
      (m) => m.copyCount >= 6 && m.fileCount >= 6 && m.overflows && m.hasFooter && m.padEnd >= 52 && m.settled,
    );
    assert.ok(
      negTimelineMetrics.overflows && negTimelineMetrics.hasFooter && negTimelineMetrics.settled,
      'ActivityTimeline negative control must settle and overflow with sticky footer mounted',
    );
    const timelineNegativeOverlap = await cdp.eval<number>(`(() => {
      const vp = document.querySelector('#timeline-host [data-overlayscrollbars-viewport]');
      const footer = document.querySelector('.hi0-hier__footer');
      const btns = Array.from(document.querySelectorAll('.hi0-hier__copy-btn, .hi0-hier__l4-file'));
      vp.style.setProperty('scroll-padding-block-end', '0px', 'important');
      vp.scrollTop = 0;
      let maxOverlap = 0;
      for (const btn of btns) {
        btn.focus();
        const er = btn.getBoundingClientRect();
        const fr = footer.getBoundingClientRect();
        maxOverlap = Math.max(maxOverlap, er.bottom - fr.top);
      }
      return maxOverlap;
    })()`);
    assert.ok(
      timelineNegativeOverlap > 0,
      `ActivityTimeline negative control expected overlap > 0 when scroll-padding is removed, got ${timelineNegativeOverlap}`,
    );
  } finally {
    try {
      await cdp?.send('Browser.close');
    } catch {
      // Ignore CDP close errors
    }
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          if (chrome && chrome.exitCode === null) {
            try {
              chrome.kill('SIGKILL');
            } catch {
              // Ignore kill errors
            }
          }
          resolveExit();
        }, 1500);
        chrome!.once('exit', () => {
          clearTimeout(timer);
          resolveExit();
        });
        try {
          chrome!.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolveExit();
        }
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome profile directory cleanup race on exit
    }
  }
});
