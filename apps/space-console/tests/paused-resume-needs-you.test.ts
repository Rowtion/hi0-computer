import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { countNeedsYouDecisions } from '../src/agent-island/needs-you-count';
import { setMcpViewerTokenForTest } from '../src/lib/hub-auth';
import {
  getHubStatusSnapshot,
  resumeAgentControl,
  setHubControlPatch,
} from '../src/stores/hub-status-store';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico|wasm)(\\?.*)?$/i.test(url)) {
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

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

  async clickAt(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'left',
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
  timeoutMs = 5_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('countNeedsYouDecisions accounts for PAUSED controlState alone and alongside other decisions', () => {
  assert.equal(countNeedsYouDecisions({}), 0);
  assert.equal(countNeedsYouDecisions({ paused: false }), 0);
  assert.equal(countNeedsYouDecisions({ paused: true }), 1);
  assert.equal(
    countNeedsYouDecisions({
      paused: true,
      blockedEgressDomain: 'api.example.com',
      pendingApprovals: [
        { id: 'appr-1', connector: 'github', toolName: 'create_issue' },
        { id: 'appr-2', connector: 'slack', toolName: 'post_message' },
      ],
    }),
    4,
  );
  assert.equal(
    countNeedsYouDecisions({
      paused: true,
      awaitingHuman: true,
      blockedNotice: {
        actionId: 'act-1',
        client: 'claude-desktop',
        tool: 'desktop_input',
        summary: 'Click submit',
        at: Date.now(),
      },
      pendingQuestion: {
        requestId: 'req-1',
        sessionId: 'sess-1',
        createdAt: Date.now(),
        questions: [{ id: 'q1', question: 'Continue?' }],
      },
    }),
    4,
  );
});

test('NeedsYouTray renders PAUSED resume card cleanly with consistent count and omits it when not paused', async () => {
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray');

  const pausedHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      paused: true,
      onResumeAgent: () => undefined,
    }),
  );
  assert.match(pausedHtml, /data-needs-you-count="1"/);
  assert.match(pausedHtml, /data-decision-kind="paused"/);
  assert.match(pausedHtml, /data-action="resume-agent"/);
  assert.match(pausedHtml, /Stopped · Unlock to allow new agent runs/);
  assert.match(pausedHtml, /Unlock Agent/);

  const pausedReadOnlyHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      paused: true,
    }),
  );
  assert.match(pausedReadOnlyHtml, /data-needs-you-count="1"/);
  assert.match(pausedReadOnlyHtml, /data-decision-kind="paused"/);
  assert.doesNotMatch(pausedReadOnlyHtml, /data-action="resume-agent"/);

  const activeHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      paused: false,
      onResumeAgent: () => undefined,
    }),
  );
  assert.match(activeHtml, /data-needs-you-count="0"/);
  assert.doesNotMatch(activeHtml, /data-decision-kind="paused"/);
  assert.doesNotMatch(activeHtml, /data-action="resume-agent"/);

  const combinedHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      paused: true,
      onResumeAgent: () => undefined,
      pendingApprovals: [
        {
          id: 'appr-paused-1',
          connector: 'github',
          toolName: 'merge_pull_request',
          summary: 'Merge PR #42',
        },
      ],
      onDecideApproval: () => undefined,
    }),
  );
  assert.match(combinedHtml, /data-needs-you-count="2"/);
  assert.match(combinedHtml, /data-decision-kind="paused"/);
  assert.match(combinedHtml, /data-decision-kind="connector-approval"/);
});

test('SpatialTaskWindowCard surfaces embedded PAUSED resume card when controlState is PAUSED', async () => {
  const { SpatialTaskWindowCard } = await import('../src/components/SpatialTaskWindowCard');

  const basePlacement = {
    tabId: '__hi0_task__:active',
    index: 0,
    row: 0,
    col: 0,
    x: 0,
    y: 0,
    width: 720,
    height: 640,
    headerHeight: 44,
    bodyY: 44,
    bodyWidth: 720,
    bodyHeight: 596,
  };

  const pausedHtml = renderToStaticMarkup(
    React.createElement(SpatialTaskWindowCard, {
      task: {
        runId: 'run-paused',
        title: 'Paused MCP run',
        running: false,
        startedAt: Date.now() - 15_000,
        controlState: 'PAUSED',
        blockedNotice: {
          actionId: 'stale-blocked-1',
          client: 'claude-desktop',
          tool: 'desktop_input',
          summary: 'Stale blocked action',
          at: Date.now() - 10_000,
        },
        entries: [],
        liveHierarchies: [],
        recentOutputs: [],
        onResumeAgent: () => undefined,
        onOpenOutput: () => undefined,
        onMinimize: () => undefined,
        onClose: () => undefined,
      },
      placement: basePlacement,
      stripFocused: true,
      onFocusCard: () => undefined,
    }),
  );
  assert.match(pausedHtml, /data-needs-you-count="1"/);
  assert.match(pausedHtml, /data-decision-kind="paused"/);
  assert.match(pausedHtml, /data-action="resume-agent"/);
  assert.doesNotMatch(pausedHtml, /data-decision-kind="blocked-notice"/);

  const runningHtml = renderToStaticMarkup(
    React.createElement(SpatialTaskWindowCard, {
      task: {
        runId: 'run-active',
        title: 'Active run',
        running: true,
        startedAt: Date.now() - 5_000,
        controlState: 'AGENT_CONTROL',
        entries: [],
        liveHierarchies: [],
        recentOutputs: [],
        onResumeAgent: () => undefined,
        onOpenOutput: () => undefined,
        onMinimize: () => undefined,
        onClose: () => undefined,
      },
      placement: basePlacement,
      stripFocused: true,
      onFocusCard: () => undefined,
    }),
  );
  assert.doesNotMatch(runningHtml, /data-decision-kind="paused"/);
  assert.doesNotMatch(runningHtml, /hi0-spatial-task-window__needs-you/);
});

test('resumeAgentControl always invokes POST /api/control/resume with viewer token, patches store, and rolls back on errors', async () => {
  const prev = getHubStatusSnapshot();
  setMcpViewerTokenForTest('viewer-tok-paused-resume');

  try {
    // 1. Authoritative POST /api/control/resume with viewer token + patches store out of PAUSED and clears stale handoff deadline
    setHubControlPatch({
      controlState: 'PAUSED',
      controlLocked: false,
      waitingExternalTakeover: true,
      externalTakeoverDeadlineAt: Date.now() + 60_000,
    });
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedToken: string | null = null;
    const httpOk = await resumeAgentControl({
      fallbackError: 'Service unavailable',
      fetchImpl: (async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? 'GET';
        capturedToken = new Headers(init?.headers).get('X-Hi0-Viewer-Token');
        return new Response(
          JSON.stringify({
            ok: true,
            control: { state: 'HUMAN_TAKEOVER', locked: false, epoch: 7 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });
    assert.deepEqual(httpOk, { ok: true });
    assert.equal(capturedUrl, '/api/control/resume');
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedToken, 'viewer-tok-paused-resume');
    assert.equal(getHubStatusSnapshot().controlState, 'HUMAN_TAKEOVER');
    assert.equal(getHubStatusSnapshot().controlLocked, false);
    assert.equal(getHubStatusSnapshot().waitingExternalTakeover, false);
    assert.equal(getHubStatusSnapshot().externalTakeoverDeadlineAt, null);

    // 2. HTTP 403 (read-only viewer) preserves PAUSED state and surfaces server error message
    setHubControlPatch({ controlState: 'PAUSED', controlLocked: false });
    const http403 = await resumeAgentControl({
      fallbackError: 'Service unavailable',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            code: 'FORBIDDEN',
            error: 'Read-only MCP viewer cannot perform mutating operations',
          }),
          {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          },
        )) as typeof fetch,
    });
    assert.deepEqual(http403, {
      ok: false,
      error: 'Read-only MCP viewer cannot perform mutating operations',
    });
    assert.equal(getHubStatusSnapshot().controlState, 'PAUSED');

    // 3. HTTP 200 { ok: false } preserves PAUSED state
    const okFalse = await resumeAgentControl({
      fallbackError: 'Service unavailable',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert.deepEqual(okFalse, { ok: false, error: 'Service unavailable' });
    assert.equal(getHubStatusSnapshot().controlState, 'PAUSED');

    // 4. Network throw preserves PAUSED state
    const netErr = await resumeAgentControl({
      fallbackError: 'Service unavailable',
      fetchImpl: (async () => {
        throw new Error('Hub disconnected');
      }) as typeof fetch,
    });
    assert.deepEqual(netErr, { ok: false, error: 'Hub disconnected' });
    assert.equal(getHubStatusSnapshot().controlState, 'PAUSED');
  } finally {
    setMcpViewerTokenForTest(null);
    setHubControlPatch({
      controlState: prev.controlState,
      controlLocked: prev.controlLocked,
      waitingExternalTakeover: prev.waitingExternalTakeover,
      externalTakeoverDeadlineAt: prev.externalTakeoverDeadlineAt,
    });
  }
});

test('App.tsx and NeedsYouTray.tsx keep PAUSED resume, abyss suppression, parked-stage floatingNeedsYouVisible, countNeedsYouDecisions, and trusted-click gate consistent', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const traySrc = readFileSync(resolve(consoleRoot, 'src/agent-island/NeedsYouTray.tsx'), 'utf8');

  // App.tsx wires handleResumeAgent -> resumeAgentControl (/api/control/resume)
  assert.match(appSrc, /const handleResumeAgent = useCallback\(async \(\) => \{[\s\S]*?resumeAgentControl\(/);
  // Both fallbackNeedsYouCount and floatingNeedsYouCount include paused: controlState === 'PAUSED'
  assert.match(
    appSrc,
    /const fallbackNeedsYouCount = countNeedsYouDecisions\(\{[\s\S]*?paused:\s*controlState === 'PAUSED'/,
  );
  assert.match(
    appSrc,
    /const floatingNeedsYouCount = countNeedsYouDecisions\(\{[\s\S]*?paused:\s*controlState === 'PAUSED'/,
  );
  // spatialTaskWindowVisible only suppresses floating NeedsYouTray when the spatial stage is actually visible (not parked)
  assert.match(
    appSrc,
    /const spatialTaskWindowVisible = Boolean\(\s*spatialTaskWindowData && browserCanvasSummary\.stageVisible,\s*\);/,
  );
  // floatingNeedsYouVisible stays suppressed during abyss bootstrap and derives visibility from floatingNeedsYouCount > 0
  assert.match(
    appSrc,
    /const floatingNeedsYouVisible =\s*voiceBootstrapPhase !== 'abyss' &&\s*!handoffVisible &&\s*!folderApprovalVisible &&\s*!fullscreenWindow &&\s*!setupModalOpen &&\s*!spatialTaskWindowVisible &&\s*floatingNeedsYouCount > 0;/,
  );
  // Floating NeedsYouTray and spatialTaskWindowData both forward PAUSED resume props
  assert.match(appSrc, /<NeedsYouTray[\s\S]*?paused=\{controlState === 'PAUSED'\}[\s\S]*?onResumeAgent=\{handleResumeAgent\}/);
  assert.match(appSrc, /onResumeAgent:\s*handleResumeAgent/);

  // NeedsYouTray enforces physical click gate and assertive live announcement for PAUSED
  assert.match(
    traySrc,
    /const resumeAgentTrusted = async \(ev: React\.MouseEvent\) => \{\s*if \(!isTrustedPhysicalEvent\(ev\) \|\| !onResumeAgent \|\| resumingAgent\)/,
  );
  assert.match(traySrc, /prevPausedRef/);
  assert.match(traySrc, /dedupeKey:\s*'needs-you:paused'/);
});

test('NeedsYouTray PAUSED resume button rejects untrusted synthetic clicks and completes /api/control/resume on trusted physical clicks in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LazyMotion, domMax } from 'motion/react';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { LiveAnnouncerProvider } from '/src/ui/index.tsx';
import { NeedsYouTray } from '/src/agent-island/NeedsYouTray.tsx';
import {
  resumeAgentControl,
  setHubControlPatch,
  useHubStatusAppSlice,
} from '/src/stores/hub-status-store.ts';

setLocale('en');
setHubControlPatch({ controlState: 'PAUSED', controlLocked: false });

const stateLog = {
  resumeAttempts: 0,
  httpRequests: [],
  failNext: true,
};
window.__PAUSED_HARNESS__ = stateLog;

function PausedHarness() {
  const hub = useHubStatusAppSlice();
  const [abyss, setAbyss] = useState(false);

  window.__SET_ABYSS__ = setAbyss;

  const floatingVisible = !abyss && hub.controlState === 'PAUSED';

  const handleResume = async () => {
    stateLog.resumeAttempts += 1;
    return resumeAgentControl({
      fallbackError: 'Resume service unavailable',
      fetchImpl: async (input, init) => {
        stateLog.httpRequests.push({ url: String(input), method: init?.method ?? 'GET' });
        if (stateLog.failNext) {
          stateLog.failNext = false;
          return new Response(
            JSON.stringify({ ok: false, error: 'Read-only MCP viewer cannot perform mutating operations' }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            control: { state: 'HUMAN_TAKEOVER', locked: false, epoch: 9 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
  };

  return (
    <LazyMotion features={domMax}>
      <I18nProvider>
        <LiveAnnouncerProvider>
          <div id="stage" data-control-state={hub.controlState} style={{ padding: 24 }}>
            {floatingVisible ? (
              <div className="hi0-di-anchor" data-needs-you-overlay="true">
                <div className="hi0-di-card" data-open="true">
                  <NeedsYouTray
                    paused={hub.controlState === 'PAUSED'}
                    onResumeAgent={handleResume}
                  />
                </div>
              </div>
            ) : null}
          </div>
        </LiveAnnouncerProvider>
      </I18nProvider>
    </LazyMotion>
  );
}

createRoot(document.getElementById('root')).render(<PausedHarness />);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-paused-resume-',
    optimizeDeps: {
      entries: ['index.html', 'src/agent-island/NeedsYouTray.tsx'],
    },
    plugins: [
      {
        name: 'paused-resume-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__paused_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__paused_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__paused_test__.tsx') return '/__paused_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__paused_test__.tsx') return harnessCode;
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
      windowSize: '1280,800',
      url: `${baseUrl}/__paused_test__.html`,
      prefix: 'hi0-paused-resume-test-',
    });

    cdp = await SimpleCdpClient.connect(chrome.pageWebSocketUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="resume-agent"]'))`),
      (ok) => ok === true,
      15_000,
    );
    assert.equal(mounted, true, 'PAUSED resume button must render inside NeedsYouTray');

    // 0. Abyss bootstrap suppresses the floating Needs-You overlay while PAUSED and restores it on exit
    await cdp.eval(`window.__SET_ABYSS__(true)`);
    const hiddenInAbyss = await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('[data-needs-you-overlay="true"]')`),
      (ok) => ok === true,
      3_000,
    );
    assert.equal(hiddenInAbyss, true, 'PAUSED overlay must stay suppressed during abyss bootstrap');
    await cdp.eval(`window.__SET_ABYSS__(false)`);
    const restoredAfterAbyss = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[data-action="resume-agent"]'))`),
      (ok) => ok === true,
      3_000,
    );
    assert.equal(restoredAfterAbyss, true, 'PAUSED overlay must reappear after exiting abyss bootstrap');

    // 1. Untrusted synthetic click (isTrusted === false) must be blocked
    await cdp.eval(`
      (() => {
        const btn = document.querySelector('[data-action="resume-agent"]');
        btn.click();
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      })()
    `);
    await new Promise((r) => setTimeout(r, 80));
    const afterSynthetic = await cdp.eval<{ resumeAttempts: number; httpCount: number; state: string }>(`
      ({
        resumeAttempts: window.__PAUSED_HARNESS__.resumeAttempts,
        httpCount: window.__PAUSED_HARNESS__.httpRequests.length,
        state: document.getElementById('stage').dataset.controlState,
      })
    `);
    assert.equal(afterSynthetic.resumeAttempts, 0, 'Synthetic untrusted click must NOT invoke onResumeAgent');
    assert.equal(afterSynthetic.httpCount, 0, 'Synthetic untrusted click must NOT POST /api/control/resume');
    assert.equal(afterSynthetic.state, 'PAUSED');

    // 2. Trusted physical click (CDP Input.dispatchMouseEvent, isTrusted === true) on 503 failure surfaces inline error
    const rect1 = await cdp.eval<{ x: number; y: number }>(`
      (() => {
        const r = document.querySelector('[data-action="resume-agent"]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
    `);
    await cdp.clickAt(rect1.x, rect1.y);

    const errVisible = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('[data-decision-kind="paused"] [role="alert"]')?.textContent?.includes('Read-only MCP viewer cannot perform mutating operations'))`,
        ),
      (ok) => ok === true,
      5_000,
    );
    assert.equal(errVisible, true, 'Failed /api/control/resume (403 read-only) must surface inline alert in paused card');

    // 3. Second trusted physical click succeeds, calls POST /api/control/resume, transitions state out of PAUSED, and unmounts card
    const rect2 = await cdp.eval<{ x: number; y: number }>(`
      (() => {
        const r = document.querySelector('[data-action="resume-agent"]').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()
    `);
    await cdp.clickAt(rect2.x, rect2.y);

    const resumed = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `document.getElementById('stage')?.dataset.controlState === 'HUMAN_TAKEOVER' && !document.querySelector('[data-decision-kind="paused"]')`,
        ),
      (ok) => ok === true,
      5_000,
    );
    assert.equal(resumed, true, 'Trusted physical click must transition out of PAUSED and hide card');

    const finalLog = await cdp.eval<{
      resumeAttempts: number;
      httpRequests: Array<{ url: string; method: string }>;
    }>(`({
      resumeAttempts: window.__PAUSED_HARNESS__.resumeAttempts,
      httpRequests: window.__PAUSED_HARNESS__.httpRequests,
    })`);
    assert.equal(finalLog.resumeAttempts, 2);
    assert.deepEqual(finalLog.httpRequests, [
      { url: '/api/control/resume', method: 'POST' },
      { url: '/api/control/resume', method: 'POST' },
    ]);
  } finally {
    cdp?.close();
    chrome?.cleanup();
    await vite.close();
  }
});
