import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  composeManagedAgentInstructions,
  getActiveManagedPromptOverlay,
} from '@hi0/managed-agent';
import { WebSocket, WebSocketServer } from 'ws';
import { detectHostBrowser } from '../src/host-browser-launcher.js';
import {
  HostBrowserManager,
  type HostBrowserFrameEvent,
  type HostBrowserStateEvent,
  type HostBrowserTabItem,
  type HostBrowserViewport,
} from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  type HostBrowserLike,
} from '../src/host-browser-routes.js';
import { createHubServer } from '../src/server.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-escalator-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalJpegWithSize(width: number, height: number): Buffer {
  const sofPayload = Buffer.alloc(17);
  sofPayload.writeUInt16BE(17, 0);
  sofPayload[2] = 8;
  sofPayload.writeUInt16BE(height, 3);
  sofPayload.writeUInt16BE(width, 5);
  sofPayload[7] = 3;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xc0]),
    sofPayload,
    Buffer.from([0xff, 0xd9]),
  ]);
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  }
});

describe('Worker escalation, browser stability, and Voice<->Text backend continuity', () => {
  it('forwards getLatestScreencastJpeg + getStatus(screencastActive) through HostBrowserRuntimeBridge and keeps static screencast frames fresh', async () => {
    const root = makeTempDir('screencast-bridge');
    const profileDir = join(root, 'profile');
    const downloadsDir = join(root, 'space', 'downloads');
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(downloadsDir, { recursive: true });

    const cdpSent: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let activeSocket: WebSocket | null = null;
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    const cdpPort = (wss.address() as { port: number }).port;
    closers.push(() => new Promise<void>((r) => wss.close(() => r())));

    wss.on('connection', (ws) => {
      activeSocket = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        cdpSent.push({ method: msg.method, params: msg.params });
        if (msg.method === 'Target.createTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
          return;
        }
        if (msg.method === 'Target.attachToTarget') {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
          return;
        }
        if (msg.method === 'Target.getTargets') {
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                targetInfos: [{ targetId: 'T1', type: 'page', title: 'App', url: 'https://example.com/' }],
              },
            }),
          );
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const mgr = new HostBrowserManager({
      profileDir,
      downloadsDir,
      spaceDir: join(root, 'space'),
      egressBrowserPort: 19999,
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      viewport: { width: 1280, height: 800, dpr: 2 },
      launchImpl: async (opts) => ({
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 55111,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as never,
        isAlive: () => true,
        stop: async () => undefined,
        onExit: () => () => undefined,
      }),
    });
    closers.push(() => mgr.stop());

    const routes = createHostBrowserRouteController({
      hostBrowser: mgr,
      canForwardInput: () => true,
      shadowClientId: '__hi0_shadow__',
      isValidShadowAuthToken: () => false,
      readJsonBody: async () => ({}),
      sendJson: () => undefined,
    });
    closers.push(() => routes.close());

    const bridge = routes.getRuntimeBridge();
    await mgr.newTab('https://example.com/');

    assert.equal(bridge.getStatus?.().screencastActive, false);

    const frames: HostBrowserFrameEvent[] = [];
    const unsub = mgr.subscribeFrames((f) => frames.push(f));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(bridge.getStatus?.().screencastActive, true);

    const goodJpeg = makeMinimalJpegWithSize(2560, 1600);
    activeSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: 'S1',
        params: {
          sessionId: 1,
          data: goodJpeg.toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
      }),
    );
    const snapDeadline = Date.now() + 2_000;
    let snap1 = bridge.getLatestScreencastJpeg?.();
    while (!snap1 && Date.now() < snapDeadline) {
      await new Promise((r) => setTimeout(r, 15));
      snap1 = bridge.getLatestScreencastJpeg?.();
    }
    assert.ok(snap1, 'RuntimeBridge must forward getLatestScreencastJpeg');
    assert.deepEqual(snap1.buffer, goodJpeg);
    assert.equal(snap1.live, true);
    const tBefore = snap1.updatedAt;
    await new Promise((r) => setTimeout(r, 30));
    const snap2 = bridge.getLatestScreencastJpeg?.();
    assert.ok(snap2 && snap2.updatedAt >= tBefore, 'Static live screencast frame stays fresh');

    // Post-resize settle guard: stale old-aspect frame immediately after resizeViewport must NOT trigger a premature self-heal restart
    const startsBeforeResize = cdpSent.filter((c) => c.method === 'Page.startScreencast').length;
    await mgr.resizeViewport(1000, 900, 2);
    const staleOldAspectJpeg = makeMinimalJpegWithSize(2560, 1600);
    activeSocket!.send(
      JSON.stringify({
        method: 'Page.screencastFrame',
        sessionId: 'S1',
        params: {
          sessionId: 2,
          data: staleOldAspectJpeg.toString('base64'),
          metadata: { deviceWidth: 1280, deviceHeight: 800 },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    // Only the debounced resize restart (100ms) should fire, NOT an immediate self-heal inside handleScreencastFrame!
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.startScreencast').length,
      startsBeforeResize,
      'In-flight stale aspect frame during post-resize settle must not trigger immediate self-heal restart',
    );
    // Wait for single debounced resize restart
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(
      cdpSent.filter((c) => c.method === 'Page.startScreencast').length,
      startsBeforeResize + 1,
      'Resize must settle into exactly one screencast restart',
    );

    unsub();
    assert.equal(bridge.getStatus?.().screencastActive, false);
  });

  it('prevents multi-viewer resizeViewport ping-pong via leader arbitration and viewer.visibility handoff', async () => {
    const resizeHistory: Array<{ width: number; height: number; dpr?: number }> = [];
    let viewport: HostBrowserViewport = { width: 1280, height: 800, dpr: 2 };
    const stateSubs = new Set<(state: HostBrowserStateEvent) => void>();

    const mockBrowser: HostBrowserLike = {
      isAvailable: () => true,
      isRunning: () => true,
      getStatus: () => ({
        ok: true,
        backend: 'host-cdp',
        available: true,
        running: true,
        screencastActive: true,
        activeTabId: 'T1',
        tabCount: 1,
        viewport: { ...viewport },
        binary: { name: 'Mock', kind: 'chrome', path: '/mock/chrome' },
        pid: 1,
        debugPort: 9222,
      }),
      ensureStarted: async () => undefined,
      stop: async () => undefined,
      setDownloadsDir: async () => undefined,
      listTabs: async () => ({
        ok: true,
        backend: 'host-cdp',
        activeTabId: 'T1',
        tabs: [
          {
            id: 'T1',
            appId: 'host-browser:T1',
            targetId: 'T1',
            title: 'Test',
            url: 'https://example.com/',
            canGoBack: false,
            canGoForward: false,
          } satisfies HostBrowserTabItem,
        ],
      }),
      newTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'T1', tabs: [] }),
      activateTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'T1', tabs: [] }),
      closeTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: 'T1', tabs: [] }),
      navigate: async () => ({ ok: true, backend: 'host-cdp', tabId: 'T1' }),
      history: async (_t, action) => ({ ok: true, backend: 'host-cdp', action }),
      resizeViewport: async (width, height, dpr) => {
        viewport = { width, height, dpr: dpr ?? viewport.dpr };
        resizeHistory.push({ width, height, dpr });
        return { ...viewport };
      },
      closeAll: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
      captureScreenshot: async () => ({
        ok: false,
        targetId: 'T1',
        format: 'jpeg',
        width: viewport.width,
        height: viewport.height,
      }),
      subscribeFrames: () => () => undefined,
      subscribeState: (cb) => {
        stateSubs.add(cb);
        return () => stateSubs.delete(cb);
      },
      dispatchInput: async () => ({ ok: true }),
      cdpTargets: async () => [],
      cdpCommand: async () => ({ ok: true }),
      cdpBatch: async () => ({ ok: true, results: [] }),
    };

    const controller = createHostBrowserRouteController({
      hostBrowser: mockBrowser,
      canForwardInput: () => true,
      shadowClientId: '__hi0_shadow__',
      isValidShadowAuthToken: () => false,
      readJsonBody: async () => ({}),
      sendJson: () => undefined,
    });
    closers.push(() => controller.close());

    const httpServer = createHttpServer();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on('connection', (ws, req) => {
      controller.attachWebSocket(ws, new URL(req.url ?? '/ws/host-browser', 'http://127.0.0.1'));
    });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
    const port = (httpServer.address() as { port: number }).port;
    closers.push(async () => {
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => httpServer.close(() => r()));
    });

    const openViewer = (clientId: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/host-browser?clientId=${clientId}`);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });

    const previewApp = await openViewer('preview-app');
    const chromeTab = await openViewer('chrome-tab');
    closers.push(() => {
      previewApp.close();
      chromeTab.close();
    });

    // 1. Preview app is focused and sets 1440x900
    previewApp.send(JSON.stringify({ type: 'viewer.visibility', visible: true, focused: true }));
    previewApp.send(JSON.stringify({ type: 'resize', width: 1440, height: 900, dpr: 2, visible: true, focused: true }));
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(resizeHistory, [{ width: 1440, height: 900, dpr: 2 }]);

    // 2. Background Chrome tab fires unfocused / unflagged ResizeObserver -> MUST NOT fight!
    chromeTab.send(JSON.stringify({ type: 'resize', width: 1120, height: 700, dpr: 2, visible: true, focused: false }));
    chromeTab.send(JSON.stringify({ type: 'resize', width: 1100, height: 680, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(
      resizeHistory,
      [{ width: 1440, height: 900, dpr: 2 }],
      'Secondary background viewer must NOT hijack resizeViewport from active leader',
    );

    // 3. User clicks inside Chrome tab (without sending a fresh resize) -> leadership transfers AND
    // immediately re-applies Chrome tab's cached viewport (1100x680) to eliminate black letterbox bars!
    chromeTab.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 200, y: 200, button: 'left' }));
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(
      resizeHistory.at(-1),
      { width: 1100, height: 680, dpr: 2 },
      'Clicking inside a secondary viewer must immediately claim leadership and apply its cached viewport',
    );

    // 3b. Subsequent resize from the new leader applies cleanly
    chromeTab.send(JSON.stringify({ type: 'resize', width: 1200, height: 760, dpr: 2, visible: true, focused: true }));
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(resizeHistory.at(-1), { width: 1200, height: 760, dpr: 2 });

    // 4. Hidden viewer sends resize -> always ignored, yields leadership cleanly
    chromeTab.send(JSON.stringify({ type: 'viewer.visibility', visible: false, focused: false }));
    chromeTab.send(JSON.stringify({ type: 'resize', width: 600, height: 400, dpr: 2, visible: false }));
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(resizeHistory.at(-1), { width: 1200, height: 760, dpr: 2 });
  });

  it('Goal 4 (real Chrome E2E): browser_script runs worker-authored JS in V8 sandbox with trusted CDP inputs, inspect snapshot + secret/password redaction, pressAndWait delayed animation sync, Turn-1 Task Desktop auto-snapshot, and immediate HUMAN_IN_CONTROL abort', async (t) => {
    const detected = detectHostBrowser();
    if (!detected) {
      t.skip('No Chromium-family browser binary detected on this host');
      return;
    }

    // Serve an interactive HTML page that ONLY increments score on `e.isTrusted === true` inputs,
    // includes a 75ms delayed animation state counter, structured data-* DOM nodes, and localStorage.
    const gameServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Trusted Input Arena</title></head><body>
        <div id="score" class="score-box" data-metric="score">0</div>
        <div id="delayed" class="delayed-box" data-phase="idle">0</div>
        <div id="anim-phase" class="anim-box">idle</div>
        <div class="board-cell" data-row="0" data-col="0">2</div>
        <div class="board-cell" data-row="0" data-col="1">4</div>
        <div class="board-cell" data-row="0" data-col="2">8</div>
        <button id="boost">Boost +500</button>
        <div style="display:none"><p>HIDDEN_MODAL_TEXT</p></div>
        <div style="visibility:hidden">HIDDEN_VISIBILITY_TEXT</div>
        <template>HIDDEN_TEMPLATE_TEXT</template>
        <select aria-label="Mode"><option>HIDDEN_OPTION_TEXT</option></select>
        <p id="long-copy">${'Arena visible summary text. '.repeat(24)}</p>
        <div id="login-slot"></div>
        <script>
          localStorage.setItem('boardState', JSON.stringify({ cells: [2, 4, 8], score: 128 }));
          localStorage.setItem('authToken', 'sk-secret-must-never-leak-9999');
          window.__state = { score: 0, delayed: 0, trustedKeys: 0, untrustedKeys: 0, lastKeys: [] };
          const scoreEl = document.getElementById('score');
          const delayedEl = document.getElementById('delayed');
          const animEl = document.getElementById('anim-phase');
          window.addEventListener('keydown', (e) => {
            if (!e.isTrusted) { window.__state.untrustedKeys += 1; return; }
            window.__state.trustedKeys += 1;
            window.__state.lastKeys.push(e.key);
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              window.__state.score += 64;
              scoreEl.textContent = String(window.__state.score);
              if (e.key === 'ArrowRight') {
                setTimeout(() => {
                  window.__state.delayed += 1;
                  delayedEl.textContent = String(window.__state.delayed);
                }, 75);
              }
              if (e.key === 'ArrowDown') {
                animEl.textContent = 'mid-animation';
                setTimeout(() => {
                  animEl.textContent = 'settled-' + window.__state.trustedKeys;
                }, 85);
              }
            }
          });
          document.getElementById('boost').addEventListener('click', (e) => {
            if (!e.isTrusted) return;
            window.__state.score += 500;
            scoreEl.textContent = String(window.__state.score);
          });
        </script>
      </body></html>`);
    });
    await new Promise<void>((r) => gameServer.listen(0, '127.0.0.1', () => r()));
    const gamePort = (gameServer.address() as { port: number }).port;
    closers.push(() => new Promise<void>((r) => gameServer.close(() => r())));

    const baseDataDir = makeTempDir('chrome-script-data');
    const workspaceDir = makeTempDir('chrome-script-ws');
    const turnCapturedInstructions: string[] = [];
    const turnCapturedOverlays: string[] = [];
    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir,
      workspaceDir,
      closeStepTimeoutMs: 5_000,
      initialControlState: 'AGENT_CONTROL',
      allowLoopbackEgressForTest: true,
      egressProxyLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
      managedAgentHooks: {
        turnExecutor: async () => {
          turnCapturedInstructions.push(composeManagedAgentInstructions());
          turnCapturedOverlays.push(getActiveManagedPromptOverlay() ?? '');
          return { text: 'ok' };
        },
      },
    });
    closers.push(() => hub.close());

    const authHeaders = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };
    await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        activeProvider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-chrome-e2e-0001',
      }),
    });

    const openRes = await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: `http://arena.example.test:${gamePort}/` }),
    });
    assert.equal(openRes.status, 200);
    await new Promise((r) => setTimeout(r, 500));

    const browserScriptTool = hub.managedAgentHost.tools.find((t) => t.name === 'browser_script');
    assert.ok(browserScriptTool, 'browser_script worker tool must be registered on ManagedAgentHost');

    const toolCtx = {
      sessionId: 'sess_script_test',
      executionId: 'call_script_1',
      signal: new AbortController().signal,
    };

    // 0. Single-shot inspect: true captures structured DOM/data-*/localStorage while filtering secret keys
    const inspectRaw = await browserScriptTool.execute(
      { inspect: true },
      { ...toolCtx, executionId: 'call_script_inspect' },
    );
    const inspectParsed = (
      typeof inspectRaw === 'string' ? JSON.parse(inspectRaw) : inspectRaw
    ) as {
      ok: boolean;
      title?: string;
      hasPasswordField?: boolean;
      localStorage?: Record<string, string>;
      visibleButtons?: Array<{ label: string }>;
      domSummary?: {
        topClasses?: string[];
        dataAttributes?: string[];
        customWindowKeys?: string[];
        elementCounts?: { canvas: number; svg: number; iframe: number; input: number; table: number };
        repeatingGroups?: Array<{
          selector: string;
          count: number;
          samples: Array<{ cls?: string; data?: Record<string, string>; text?: string }>;
        }>;
        sampleElements?: Array<{ cls?: string; data?: Record<string, string>; text?: string }>;
      };
      textSample?: string;
    };
    assert.equal(inspectParsed.ok, true);
    assert.equal(inspectParsed.title, 'Trusted Input Arena');
    assert.equal(inspectParsed.hasPasswordField, false);
    assert.ok(inspectParsed.localStorage?.boardState?.includes('"score":128'));
    assert.equal(
      inspectParsed.localStorage?.authToken,
      undefined,
      'Secret localStorage keys must be excluded from inspect snapshot',
    );
    assert.ok(inspectParsed.visibleButtons?.some((b) => b.label === 'Boost +500'));
    assert.ok(inspectParsed.domSummary?.dataAttributes?.includes('data-row'));
    assert.ok(
      inspectParsed.domSummary?.repeatingGroups?.some(
        (g) => g.selector === 'div.board-cell' && g.count === 3 && g.samples.length === 3,
      ),
      'inspect must summarize repeating DOM element groups with sample attributes and text',
    );
    assert.equal(inspectParsed.domSummary?.elementCounts?.input, 1);
    assert.ok(
      !inspectParsed.domSummary?.customWindowKeys?.some((k) => k.includes('__hi0_inspect_snapshot')),
      'Symbol-cached snapshot helper must never leak into customWindowKeys',
    );
    assert.ok(
      typeof inspectParsed.textSample === 'string' &&
        inspectParsed.textSample.length > 0 &&
        inspectParsed.textSample.length <= 420,
      'textSample must be bounded to <= 420 characters',
    );
    for (const hiddenToken of [
      'HIDDEN_MODAL_TEXT',
      'HIDDEN_VISIBILITY_TEXT',
      'HIDDEN_TEMPLATE_TEXT',
      'HIDDEN_OPTION_TEXT',
    ]) {
      assert.ok(
        !inspectParsed.textSample.includes(hiddenToken),
        `textSample must exclude hidden/non-content text (${hiddenToken})`,
      );
    }

    // 0a. Warm helper reuse & automatic re-installation after context reset
    const wrapRaw = await browserScriptTool.execute(
      {
        expression: `(() => {
          const sym = Symbol.for('__hi0_inspect_snapshot_v1');
          const orig = globalThis[sym];
          if (typeof orig !== 'function') return { installed: false, ownNameLeak: false };
          const ownNameLeak = Object.getOwnPropertyNames(window).some((k) => k.includes('__hi0_inspect_snapshot'));
          globalThis.__hi0SnapWarmHits = 0;
          globalThis[sym] = () => { globalThis.__hi0SnapWarmHits += 1; return orig(); };
          return { installed: true, ownNameLeak };
        })()`,
      },
      { ...toolCtx, executionId: 'call_script_wrap_warm' },
    );
    const wrapParsed = (typeof wrapRaw === 'string' ? JSON.parse(wrapRaw) : wrapRaw) as {
      ok: boolean;
      value?: { installed: boolean; ownNameLeak: boolean };
    };
    assert.equal(wrapParsed.ok, true);
    assert.equal(wrapParsed.value?.installed, true, 'First inspect must cache helper on Symbol.for key');
    assert.equal(wrapParsed.value?.ownNameLeak, false, 'Symbol helper must be invisible to Object.getOwnPropertyNames(window)');

    const warmInspectRaw = await browserScriptTool.execute(
      { inspect: true },
      { ...toolCtx, executionId: 'call_script_inspect_warm' },
    );
    const warmInspectParsed = (
      typeof warmInspectRaw === 'string' ? JSON.parse(warmInspectRaw) : warmInspectRaw
    ) as typeof inspectParsed;
    assert.deepEqual(
      warmInspectParsed,
      inspectParsed,
      'Warm cached snapshot must preserve exact structured field parity with cold snapshot',
    );

    const hitsRaw = await browserScriptTool.execute(
      {
        expression: `(() => {
          const hits = globalThis.__hi0SnapWarmHits;
          delete globalThis.__hi0SnapWarmHits;
          delete globalThis[Symbol.for('__hi0_inspect_snapshot_v1')];
          return hits;
        })()`,
      },
      { ...toolCtx, executionId: 'call_script_check_warm_hits' },
    );
    const hitsParsed = (typeof hitsRaw === 'string' ? JSON.parse(hitsRaw) : hitsRaw) as {
      ok: boolean;
      value?: number;
    };
    assert.equal(hitsParsed.value, 1, 'Second inspect must invoke cached globalThis helper without reinstalling');

    const reinstallInspectRaw = await browserScriptTool.execute(
      { inspect: true },
      { ...toolCtx, executionId: 'call_script_inspect_reinstall' },
    );
    const reinstallInspectParsed = (
      typeof reinstallInspectRaw === 'string' ? JSON.parse(reinstallInspectRaw) : reinstallInspectRaw
    ) as typeof inspectParsed;
    assert.deepEqual(
      reinstallInspectParsed,
      inspectParsed,
      'Clearing cached symbol (navigation/reset) must trigger automatic re-installation with exact parity',
    );

    // 0b. Turn-1 auto-snapshot injection: escalating a heavy task into a new Task Desktop automatically
    // attaches <untrusted_active_browser_page> to the per-turn overlay (keeping system_instruction static for KV cache!).
    const escalateRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        text: '开个新桌面写脚本把这个页面分数刷到最高',
        channel: 'drawer',
        activeSessionId: null,
      }),
    });
    assert.equal(escalateRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(turnCapturedInstructions.length, 1);
    assert.doesNotMatch(
      turnCapturedInstructions[0]!,
      /Trusted Input Arena/,
      'Static system_instruction must stay free of volatile browser page snapshots to preserve KV cache',
    );
    assert.match(
      turnCapturedOverlays[0]!,
      /<untrusted_active_browser_page>[\s\S]*Trusted Input Arena[\s\S]*board-cell[\s\S]*<\/untrusted_active_browser_page>/,
      'Turn 1 of a fresh Task Desktop must auto-receive active page snapshot without exploratory probes',
    );
    assert.doesNotMatch(
      turnCapturedOverlays[0]!,
      /sk-secret-must-never-leak/,
      'Auto-injected page snapshot must never leak secret localStorage keys',
    );

    // 1. Save & run a real solver/automation script via scriptPath + code -> drives 40 trusted key presses + trusted button click
    const rawOut = await browserScriptTool.execute(
      {
        scriptPath: '/workspace/fast_driver.js',
        code: `
          hi0.log('starting high-speed run');
          await hi0.clickText('Boost +500');
          await hi0.pressKeys(
            Array.from({ length: 40 }, (_, i) => ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'][i % 4]),
            { intervalMs: 0 }
          );
          return {
            score: window.__state.score,
            trustedKeys: window.__state.trustedKeys,
            untrustedKeys: window.__state.untrustedKeys,
            domScore: Number(document.getElementById('score').textContent),
          };
        `,
      },
      toolCtx,
    );
    const parsed = (
      typeof rawOut === 'string' ? JSON.parse(rawOut) : rawOut
    ) as {
      ok: boolean;
      inputCount: number;
      elapsedMs: number;
      scriptPath?: string;
      logs: string[];
      value: { score: number; trustedKeys: number; untrustedKeys: number; domScore: number };
    };
    assert.equal(parsed.ok, true, `Expected browser_script ok, got: ${JSON.stringify(parsed)}`);
    assert.equal(parsed.scriptPath, '/workspace/fast_driver.js');
    assert.equal(existsSync(join(workspaceDir, 'fast_driver.js')), true);
    assert.match(readFileSync(join(workspaceDir, 'fast_driver.js'), 'utf8'), /pressKeys/);
    assert.equal(parsed.value.untrustedKeys, 0);
    assert.equal(parsed.value.trustedKeys, 40);
    assert.equal(parsed.value.score, 500 + 40 * 64);
    assert.equal(parsed.value.domScore, 3060);
    assert.ok(parsed.inputCount >= 41);
    assert.ok(parsed.logs.some((l) => l.includes('starting high-speed run')));
    assert.ok(parsed.elapsedMs < 5_000, `Expected blistering speed (<5s), took ${parsed.elapsedMs}ms`);

    // 1b. Quick read-only `expression` shorthand inspects live DOM state in <100ms
    const exprRaw = await browserScriptTool.execute(
      { expression: '({ title: document.title, score: window.__state.score })' },
      { ...toolCtx, executionId: 'call_script_expr' },
    );
    const exprParsed = (
      typeof exprRaw === 'string' ? JSON.parse(exprRaw) : exprRaw
    ) as { ok: boolean; value: { title: string; score: number }; inputCount: number };
    assert.equal(exprParsed.ok, true);
    assert.equal(exprParsed.value.title, 'Trusted Input Arena');
    assert.equal(exprParsed.value.score, 3060);
    assert.equal(exprParsed.inputCount, 0);

    // 1c. hi0.pressAndWait + hi0.waitForChange synchronize cleanly with delayed 75ms DOM animations
    // and re-read final post-settle state when settleMs is provided (never returning mid-animation DOM!)
    await new Promise((r) => setTimeout(r, 120));
    const syncRaw = await browserScriptTool.execute(
      {
        code: `
          const readDelayed = () => Number(document.getElementById('delayed').textContent);
          const readAnim = () => document.getElementById('anim-phase').textContent;
          const step = await hi0.pressAndWait('ArrowRight', readDelayed, { timeoutMs: 350, pollMs: 15 });
          const settled = await hi0.pressAndWait('ArrowDown', readAnim, { timeoutMs: 300, pollMs: 15, settleMs: 125 });
          const unchanged = await hi0.waitForChange(() => 'constant', { timeoutMs: 80, pollMs: 15 });
          return { step, settled, unchanged };
        `,
      },
      { ...toolCtx, executionId: 'call_script_sync' },
    );
    const syncParsed = (
      typeof syncRaw === 'string' ? JSON.parse(syncRaw) : syncRaw
    ) as {
      ok: boolean;
      value: {
        step: { changed: boolean; before: number; after: number; waitedMs: number };
        settled: { changed: boolean; after: string; waitedMs: number };
        unchanged: { changed: boolean };
      };
    };
    assert.equal(syncParsed.ok, true);
    assert.equal(syncParsed.value.step.changed, true);
    assert.equal(syncParsed.value.step.after, syncParsed.value.step.before + 1);
    assert.ok(syncParsed.value.step.waitedMs >= 45, 'pressAndWait must wait for 75ms delayed DOM update');
    assert.equal(syncParsed.value.settled.changed, true);
    assert.match(
      syncParsed.value.settled.after,
      /^settled-\d+$/,
      'pressAndWait with settleMs must re-read post-settle state instead of mid-animation state',
    );
    assert.equal(syncParsed.value.unchanged.changed, false);

    // 1d. Privacy guard: visible password input suppresses localStorage/DOM/text inspection completely
    await browserScriptTool.execute(
      {
        code: `
          const inp = document.createElement('input');
          inp.type = 'password';
          inp.style.width = '120px';
          inp.style.height = '24px';
          document.getElementById('login-slot').appendChild(inp);
          return true;
        `,
      },
      { ...toolCtx, executionId: 'call_script_pw_inject' },
    );
    const pwInspectRaw = await browserScriptTool.execute(
      { inspect: true },
      { ...toolCtx, executionId: 'call_script_pw_inspect' },
    );
    const pwInspect = (
      typeof pwInspectRaw === 'string' ? JSON.parse(pwInspectRaw) : pwInspectRaw
    ) as {
      ok: boolean;
      hasPasswordField?: boolean;
      localStorage?: unknown;
      visibleButtons?: unknown;
      domSummary?: unknown;
      textSample?: unknown;
    };
    assert.equal(pwInspect.ok, true);
    assert.equal(pwInspect.hasPasswordField, true);
    assert.equal(pwInspect.localStorage, undefined);
    assert.equal(pwInspect.visibleButtons, undefined);
    assert.equal(pwInspect.domSummary, undefined);
    assert.equal(pwInspect.textSample, undefined);

    // 2. HUMAN_IN_CONTROL mid-script immediately aborts the loop cleanly (zero renderer hang!)
    setTimeout(() => {
      hub.arbiter.takeover('local-console', { locked: true });
    }, 80);
    const abortRaw = await browserScriptTool.execute(
      {
        code: `
          for (let i = 0; i < 500; i += 1) {
            await hi0.press('ArrowLeft');
            await hi0.sleep(25);
          }
          return { completed: true };
        `,
      },
      { ...toolCtx, executionId: 'call_script_abort' },
    );
    const abortParsed = (
      typeof abortRaw === 'string' ? JSON.parse(abortRaw) : abortRaw
    ) as {
      ok: boolean;
      aborted?: boolean;
      inputCount: number;
    };
    assert.equal(abortParsed.ok, false);
    assert.equal(abortParsed.aborted, true, 'Locked HUMAN_TAKEOVER mid-script must abort immediately');
    assert.ok(abortParsed.inputCount < 200, 'Aborted loop must stop promptly instead of running all 500 steps');
  });

  it('Goal 4 & 5: Voice<->Text backend continuity injects recent voice turns into prompts, dedupes appendLiveMessage, mirrors Task Desktop Q&A, and escalates heavy scripting into new Task Desktops', async () => {
    const baseDataDir = makeTempDir('continuity-data');
    const workspaceDir = makeTempDir('continuity-ws');
    const capturedPrompts: Array<{
      sessionId: string;
      text: string;
      instructions: string;
      overlay: string;
    }> = [];

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      managedAgentHooks: {
        turnExecutor: async (ctx) => {
          // Verify system_instruction stays static (KV cache-safe) while per-turn AsyncLocalStorage overlay carries dynamic context
          const instructions = composeManagedAgentInstructions();
          const overlay = getActiveManagedPromptOverlay() ?? '';
          capturedPrompts.push({ sessionId: ctx.sessionId, text: ctx.text, instructions, overlay });
          return { text: `reply:${ctx.text}` };
        },
        sidecarExecutor: async (ctx) => ({ answer: `status:${ctx.question}` }),
      },
    });
    closers.push(() => hub.close());

    const headers = {
      'X-Hi0-Session-Token': hub.sessionToken,
      'Content-Type': 'application/json',
    };
    await fetch(`${hub.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        activeProvider: 'openai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-continuity-0001',
      }),
    });

    const mainSession = hub.managedAgentHost.getOrCreateMainSession();

    // 1. Voice appends turns to mainSession; identical back-to-back writes are deduplicated
    hub.managedAgentHost.appendLiveMessage?.(mainSession.id, {
      role: 'user',
      text: '打开那个益智小游戏，先帮我热身玩两步',
      channel: 'voice',
    });
    hub.managedAgentHost.appendLiveMessage?.(mainSession.id, {
      role: 'user',
      text: '打开那个益智小游戏，先帮我热身玩两步',
      channel: 'voice',
    });
    hub.managedAgentHost.appendLiveMessage?.(mainSession.id, {
      role: 'assistant',
      text: '已经打开并走了两步，现在分数是 32 分。',
      channel: 'voice',
    });

    const afterVoice = hub.managedAgentHost.getSession(mainSession.id)!;
    assert.equal(afterVoice.messages.length, 2, 'Duplicate voice append within 4s must be deduped');

    // 2. Switch to Text IM on Desktop 0 -> turn sees recent voice context in instructions WITHOUT polluting user bubble
    const imRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: '刚才分数是多少？', channel: 'drawer', activeSessionId: null }),
    });
    assert.equal(imRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(capturedPrompts.length, 1);
    assert.equal(capturedPrompts[0]!.text, '刚才分数是多少？', 'User visible prompt must stay clean');
    assert.doesNotMatch(
      capturedPrompts[0]!.instructions,
      /Recent Cross-Channel Conversation Continuity/,
      'Static system_instruction must stay free of volatile per-turn continuity to preserve KV cache',
    );
    assert.match(
      capturedPrompts[0]!.overlay,
      /Recent Cross-Channel Conversation Continuity/,
      'Text IM turn must receive recent Live Voice turns via AsyncLocalStorage per-turn overlay',
    );
    assert.match(capturedPrompts[0]!.overlay, /现在分数是 32 分/);

    // 3. Heavy breakout scripting request ("全力以最快速度冲击最高分，开个桌面写脚本把分刷爆") spawns a new Task Desktop AND inherits voice/IM context!
    const escalateRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '全力以最快速度冲击最高分，开个桌面写脚本把分刷爆',
        channel: 'drawer',
        activeSessionId: null,
      }),
    });
    assert.equal(escalateRes.status, 200);
    const escalateJson = (await escalateRes.json()) as {
      ok: boolean;
      routedTo: string;
      createdDesktop: boolean;
      desktopSessionId: string;
    };
    assert.equal(escalateJson.ok, true);
    assert.equal(escalateJson.routedTo, 'new_task_desktop');
    assert.equal(escalateJson.createdDesktop, true);
    await new Promise((r) => setTimeout(r, 50));

    const desktopsSnap = hub.managedAgentHost.getDesktopsSnapshot();
    assert.equal(desktopsSnap.taskDesktops.length, 1);
    assert.equal(desktopsSnap.taskDesktops[0]?.id, escalateJson.desktopSessionId);
    assert.equal(capturedPrompts.length, 2);
    assert.equal(capturedPrompts[1]!.sessionId, escalateJson.desktopSessionId);
    assert.match(
      capturedPrompts[1]!.overlay,
      /现在分数是 32 分/,
      'Newly spawned Task Desktop must inherit recent mainSession voice/IM continuity',
    );

    // 4. Sidecar `ask` while viewing an active Task Desktop mirrors Q&A back into mainSession so IM panel stays complete
    const askRes = await fetch(`${hub.url}/api/managed/interact`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: '现在进度怎么样了？',
        channel: 'drawer',
        mode: 'ask',
        activeSessionId: escalateJson.desktopSessionId,
      }),
    });
    assert.equal(askRes.status, 200);

    const finalMain = hub.managedAgentHost.getSession(mainSession.id)!;
    assert.ok(
      finalMain.messages.some(
        (m) =>
          m.role === 'user' &&
          m.linkedSessionId === escalateJson.desktopSessionId &&
          m.text === '现在进度怎么样了？',
      ),
      'Sidecar ask user question on active Task Desktop must mirror into mainSession',
    );
    assert.ok(
      finalMain.messages.some(
        (m) =>
          m.role === 'assistant' &&
          m.linkedSessionId === escalateJson.desktopSessionId &&
          m.text === 'status:现在进度怎么样了？',
      ),
      'Sidecar ask assistant reply on active Task Desktop must mirror into mainSession',
    );
  });
});
