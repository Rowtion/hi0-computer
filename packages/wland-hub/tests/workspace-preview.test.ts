import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test from 'node:test';
import { WebSocket } from 'ws';
import { HostEgressProxy } from '../src/egress-proxy.js';
import { detectHostBrowser } from '../src/host-browser-launcher.js';
import {
  validateHostBrowserCdpCommand,
  validateHostBrowserNavigationUrl,
  type HostBrowserStateEvent,
  type HostBrowserTabItem,
  type HostBrowserViewport,
} from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  normalizeHostBrowserUserUrl,
  shouldRouteAppLaunchToHostBrowser,
  type HostBrowserLike,
} from '../src/host-browser-routes.js';
import { createHubServer, type VmController } from '../src/server.js';
import {
  createWorkspacePreviewController,
  extractWorkspaceHtmlTarget,
  LEGACY_SPACE_PREVIEW_ROUTE_PREFIX,
  openVerifiedPreviewFile,
  resolveSafeWorkspacePreviewFile,
  SPACE_PREVIEW_NEW_TAB_PATH,
  SPACE_PREVIEW_ROUTE_PREFIX,
  validatePreviewRelSegments,
} from '../src/workspace-preview.js';

function rawHttpRequest(options: {
  host: string;
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function sendProxyConnect(proxyPort: number, authority: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: '127.0.0.1', port: proxyPort }, () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let data = '';
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) {
        sock.destroy();
        resolve(data);
      }
    });
    sock.on('end', () => resolve(data));
    sock.on('error', reject);
  });
}

function createLightweightMockHostBrowser() {
  let running = false;
  let tabSeq = 0;
  let activeTabId: string | null = null;
  let viewport: HostBrowserViewport = { width: 1280, height: 800, dpr: 2 };
  const tabs = new Map<string, HostBrowserTabItem>();
  const stateSubs = new Set<(state: HostBrowserStateEvent) => void>();
  const resizeHistory: Array<{ width: number; height: number; dpr?: number }> = [];

  const emitState = () => {
    const ev: HostBrowserStateEvent = {
      type: 'state',
      backend: 'host-cdp',
      running,
      tabs: running ? Array.from(tabs.values()) : [],
      activeTabId: running ? activeTabId : null,
      viewport: { ...viewport },
    };
    for (const cb of stateSubs) cb(ev);
  };

  const browser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => running,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running,
      activeTabId: running ? activeTabId : null,
      tabCount: running ? tabs.size : 0,
      viewport: { ...viewport },
      binary: { name: 'Mock Chrome', kind: 'chrome', path: '/mock/chrome' },
      pid: running ? 4242 : null,
      debugPort: running ? 9222 : null,
    }),
    ensureStarted: async () => {
      running = true;
      emitState();
    },
    stop: async () => {
      running = false;
      tabs.clear();
      activeTabId = null;
      emitState();
    },
    setDownloadsDir: async () => undefined,
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: running ? activeTabId : null,
      tabs: running ? Array.from(tabs.values()) : [],
    }),
    newTab: async (url = 'about:blank') => {
      running = true;
      const id = `tab-${++tabSeq}`;
      const tab: HostBrowserTabItem = {
        id,
        appId: `host-browser:${id}`,
        targetId: id,
        title: url,
        url,
        canGoBack: false,
        canGoForward: false,
      };
      tabs.set(id, tab);
      activeTabId = id;
      emitState();
      return { ok: true, backend: 'host-cdp', tab, activeTabId, tabs: Array.from(tabs.values()) };
    },
    activateTab: async (targetId: string) => {
      if (!running || !tabs.has(targetId)) {
        return {
          ok: false,
          backend: 'host-cdp',
          activeTabId,
          tabs: Array.from(tabs.values()),
          error: 'Tab not found',
        };
      }
      activeTabId = targetId;
      emitState();
      return { ok: true, backend: 'host-cdp', activeTabId, tabs: Array.from(tabs.values()) };
    },
    closeTab: async (targetId: string) => {
      tabs.delete(targetId);
      if (tabs.size === 0) {
        running = false;
        activeTabId = null;
      } else if (activeTabId === targetId) {
        activeTabId = tabs.keys().next().value ?? null;
      }
      emitState();
      return { ok: true, backend: 'host-cdp', activeTabId, tabs: Array.from(tabs.values()) };
    },
    navigate: async (targetId: string, url: string) => {
      const tid = targetId && tabs.has(targetId) ? targetId : activeTabId;
      if (!running || !tid) return { ok: false, backend: 'host-cdp', tabId: targetId, error: 'Tab not found' };
      const t = tabs.get(tid)!;
      t.url = url;
      emitState();
      return { ok: true, backend: 'host-cdp', tabId: tid, url };
    },
    history: async (_targetId, action) => ({ ok: true, backend: 'host-cdp', action }),
    resizeViewport: async (width: number, height: number, dpr?: number) => {
      viewport = {
        width: Math.round(width),
        height: Math.round(height),
        dpr: typeof dpr === 'number' ? dpr : viewport.dpr,
      };
      resizeHistory.push({ ...viewport });
      emitState();
      return { ...viewport };
    },
    closeAll: async () => {
      running = false;
      tabs.clear();
      activeTabId = null;
      emitState();
      return { ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] };
    },
    captureScreenshot: async () => ({
      ok: true,
      targetId: activeTabId,
      format: 'png',
      data: '',
      width: viewport.width,
      height: viewport.height,
    }),
    subscribeFrames: () => () => undefined,
    subscribeState: (cb) => {
      stateSubs.add(cb);
      return () => {
        stateSubs.delete(cb);
      };
    },
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () =>
      Array.from(tabs.values()).map((t) => ({
        targetId: t.targetId,
        type: 'page',
        title: t.title,
        url: t.url,
        attached: true,
        tabId: t.id,
        appId: t.appId,
      })),
    cdpCommand: async <T = unknown>() => ({ ok: true, targetId: activeTabId, result: {} as T }),
    cdpBatch: async (cmds) => ({ ok: true, targetId: activeTabId, results: cmds.map(() => ({})) }),
  };

  return { browser, resizeHistory };
}

function makeMinimalVm(onLaunch?: (app: string, args?: string[]) => void): VmController {
  return {
    runtime: 'apple-container',
    vmName: 'hi0-preview-test',
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-preview-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/workspace',
      apps: [
        { id: 'chromium', title: 'Chromium', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
        { id: 'libreoffice', title: 'LibreOffice', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
      ],
    }),
    ensureRunning: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-preview-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/workspace',
      apps: [],
    }),
    launchApp: async (app: string, args?: string[]) => {
      onLaunch?.(app, args);
      return { ok: true, app };
    },
    reset: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-preview-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/workspace',
      apps: [],
    }),
  };
}

function waitForJsonWsMessage(
  ws: WebSocket,
  predicate: (msg: Record<string, unknown>) => boolean,
  timeoutMs = 3_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS JSON message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMsg = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return;
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : Buffer.from(raw).toString('utf8');
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (predicate(json)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(json);
      }
    };
    ws.on('message', onMsg);
  });
}

// ---------------------------------------------------------------------------
// 1. Seam 1: Narrow-pane aspect-matched Host Browser resize gating & clamping
// ---------------------------------------------------------------------------

test('Seam 1: Hub allows aspect-matched (>=1024px) resizes from mcp-console & AGENT_CONTROL with height clamped [640, 1800], while rejecting <1024px', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-narrow-resize-'));
  const mock = createLightweightMockHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmp,
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mock.browser,
  });

  const openWs = (clientId: string) =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=${clientId}&sessionToken=${encodeURIComponent(hub.sessionToken)}`,
        {
          headers: { Origin: hub.url },
        },
      );
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });

  let mcpWs: WebSocket | null = null;
  let mcpAppWs: WebSocket | null = null;
  let desktopWs: WebSocket | null = null;
  try {
    mcpWs = await openWs('mcp-console');
    mcpAppWs = await openWs('mcp-app:panel-1');
    desktopWs = await openWs('local-console');

    // 1. Narrow widths (< 1024) from mcp-console, mcp-app:*, and AGENT_CONTROL desktop MUST be rejected
    mcpWs.send(JSON.stringify({ type: 'resize', width: 332, height: 640, dpr: 2 }));
    mcpWs.send(JSON.stringify({ type: 'resize', width: 1023, height: 1070, dpr: 2 }));
    mcpAppWs.send(JSON.stringify({ type: 'resize', width: 480, height: 720, dpr: 2 }));
    desktopWs.send(JSON.stringify({ type: 'resize', width: 800, height: 640, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(mock.resizeHistory.length, 0, 'All <1024px unattended/narrow resizes must be rejected');

    // 2. Portrait aspect-matched desktop resize (1024x1071 @ 2x) from mcp-console MUST succeed!
    mcpWs.send(JSON.stringify({ type: 'resize', width: 1024, height: 1071, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(mock.resizeHistory.at(-1), { width: 1024, height: 1071, dpr: 2 });

    // 3. Height bounds clamping [640, 1800] for unattended / mcp-console viewers
    mcpWs.send(JSON.stringify({ type: 'resize', width: 1024, height: 320, dpr: 2 }));
    mcpAppWs.send(JSON.stringify({ type: 'resize', width: 1024, height: 2600, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(mock.resizeHistory.slice(-2), [
      { width: 1024, height: 640, dpr: 2 },
      { width: 1024, height: 1800, dpr: 2 },
    ]);

    // 4. Wide desktop resize (1440x900) during AGENT_CONTROL succeeds unmodified
    desktopWs.send(JSON.stringify({ type: 'resize', width: 1440, height: 900, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(mock.resizeHistory.at(-1), { width: 1440, height: 900, dpr: 2 });

    // 5. During Idle (idleYielded: true), mcp-console <1024 stays blocked while >=1024 aspect-matched succeeds
    const beforeIdleCount = mock.resizeHistory.length;
    hub.arbiter.takeover('local-console', { locked: false, idleYield: true });
    mcpWs.send(JSON.stringify({ type: 'resize', width: 390, height: 700, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.resizeHistory.length, beforeIdleCount, 'Narrow <1024 resize must stay blocked during idle');

    mcpWs.send(JSON.stringify({ type: 'resize', width: 1024, height: 1120, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(mock.resizeHistory.at(-1), { width: 1024, height: 1120, dpr: 2 });

    // 6. During exclusive locked HUMAN_TAKEOVER by local-console:
    //    mcp-console MUST be blocked even for >=1024, while local-console keeps full interactive bounds (<1024 ok)
    const beforeLockedCount = mock.resizeHistory.length;
    hub.arbiter.takeover('local-console', { locked: true });
    mcpWs.send(JSON.stringify({ type: 'resize', width: 1024, height: 1071, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.resizeHistory.length, beforeLockedCount, 'Non-controller mcp-console must be blocked during locked takeover');

    desktopWs.send(JSON.stringify({ type: 'resize', width: 820, height: 540, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(mock.resizeHistory.at(-1), { width: 820, height: 540, dpr: 2 });
  } finally {
    mcpWs?.close();
    mcpAppWs?.close();
    desktopWs?.close();
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Seam 2: activeSurface handoff ('host-browser' | 'wayland' | null)
// ---------------------------------------------------------------------------

test('Seam 2: activeSurface is exposed on GET /api/browser/status and broadcast immediately over /ws/host-browser on tryLaunchApp and markWaylandActive', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-active-surface-'));
  const mock = createLightweightMockHostBrowser();
  const vmLaunches: string[] = [];
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmp,
    vm: makeMinimalVm((app) => vmLaunches.push(app)),
    hostBrowser: mock.browser,
  });

  let ws: WebSocket | null = null;
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Initial idle status + WS snapshot report activeSurface: null
    const st0 = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      activeSurface: string | null;
      running: boolean;
    };
    assert.equal(st0.running, false);
    assert.equal(st0.activeSurface, null);

    ws = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=local-console&sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      {
        headers: { Origin: hub.url },
      },
    );
    const initSnapP = waitForJsonWsMessage(ws, (m) => m.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', resolve);
      ws!.once('error', reject);
    });
    const initSnap = await initSnapP;
    assert.equal(initSnap.activeSurface, null);

    // 2. Launching chromium routes to host browser -> immediately broadcasts activeSurface: 'host-browser'
    const hostBrowserStateP = waitForJsonWsMessage(
      ws,
      (m) => m.type === 'state' && m.activeSurface === 'host-browser',
    );
    const launchChrom = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'chromium', args: ['https://example.com'] }),
      })
    ).json()) as { ok: boolean; backend?: string };
    assert.equal(launchChrom.ok, true);
    assert.equal(launchChrom.backend, 'host-cdp');

    const hostState = await hostBrowserStateP;
    assert.equal(hostState.activeSurface, 'host-browser');
    assert.equal(hostState.running, true);

    const st1 = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      activeSurface: string | null;
    };
    assert.equal(st1.activeSurface, 'host-browser');

    // 3. Launching a Wayland app (via internal app_launch -> markWaylandActive) immediately broadcasts activeSurface: 'wayland'
    const waylandStateP = waitForJsonWsMessage(
      ws,
      (m) => m.type === 'state' && m.activeSurface === 'wayland',
    );
    const launchLo = (await hub.runMcpTool(
      'app_launch',
      { app: 'libreoffice' },
      { trustedInternalAdmin: true },
    )) as { ok: boolean };
    assert.equal(launchLo.ok, true);
    assert.deepEqual(vmLaunches, ['libreoffice']);

    const waylandState = await waylandStateP;
    assert.equal(waylandState.activeSurface, 'wayland');
    assert.equal(waylandState.running, true, 'Host browser remains running in background while yielding surface');

    const st2 = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      activeSurface: string | null;
    };
    assert.equal(st2.activeSurface, 'wayland');

    // 4. Re-launching chromium via tryLaunchApp restores activeSurface: 'host-browser' immediately
    const restoreBrowserStateP = waitForJsonWsMessage(
      ws,
      (m) => m.type === 'state' && m.activeSurface === 'host-browser',
    );
    await fetch(`${hub.url}/api/apps/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ app: 'chromium' }),
    });
    const restoredState = await restoreBrowserStateP;
    assert.equal(restoredState.activeSurface, 'host-browser');

    // 5. Closing all browser tabs resets activeSurface to null and broadcasts
    const closedStateP = waitForJsonWsMessage(
      ws,
      (m) => m.type === 'state' && m.running === false && m.activeSurface === null,
    );
    await fetch(`${hub.url}/api/browser/close-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: '{}',
    });
    const closedState = await closedStateP;
    assert.equal(closedState.activeSurface, null);

    const st3 = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      activeSurface: string | null;
    };
    assert.equal(st3.activeSurface, null);
  } finally {
    ws?.close();
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Seam 3: Unit & adversarial security tests for workspace-preview.ts
// ---------------------------------------------------------------------------

test('Seam 3 (unit): extractWorkspaceHtmlTarget, validatePreviewRelSegments, and resolveSafeWorkspacePreviewFile enforce strict path/extension/symlink confinement', () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-unit-'));
  const workspaceDir = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(workspaceDir, 'out', 'sub'), { recursive: true });
  mkdirSync(join(workspaceDir, 'out', 'dir.html'), { recursive: true });
  mkdirSync(join(workspaceDir, '.git'), { recursive: true });
  mkdirSync(join(workspaceDir, '.hi0'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'out', 'report.html'), '<h1>Report</h1>');
  writeFileSync(join(workspaceDir, 'out', 'my report.html'), '<h1>Spaced</h1>');
  writeFileSync(join(workspaceDir, 'out', 'sub', 'page.htm'), '<h1>Sub</h1>');
  writeFileSync(join(workspaceDir, 'out', 'style.css'), 'body { color: #000; }');
  writeFileSync(join(workspaceDir, 'out', 'data.json'), '{"ok":true}');
  writeFileSync(join(workspaceDir, 'out', 'secrets.json'), '{"secret":"no"}');
  writeFileSync(join(workspaceDir, 'out', 'script.py'), 'print(1)');
  writeFileSync(join(workspaceDir, '.env'), 'SECRET=1');
  writeFileSync(join(workspaceDir, '.git', 'config'), '[core]');
  writeFileSync(join(workspaceDir, '.hi0', 'locale.json'), '{"language":"zh-CN"}');
  writeFileSync(join(outsideDir, 'leak.html'), '<h1>OUTSIDE</h1>');

  symlinkSync(join(outsideDir, 'leak.html'), join(workspaceDir, 'out', 'sym-escape.html'));
  symlinkSync(join(workspaceDir, 'out', 'report.html'), join(workspaceDir, 'out', 'sym-internal.html'));
  symlinkSync(outsideDir, join(workspaceDir, 'symdir'), process.platform === 'win32' ? 'junction' : 'dir');

  try {
    // Valid HTML extraction
    assert.deepEqual(extractWorkspaceHtmlTarget('file:///workspace/out/report.html?tab=2#top'), {
      relSegments: ['out', 'report.html'],
      search: '?tab=2',
      hash: '#top',
    });
    assert.deepEqual(extractWorkspaceHtmlTarget('/workspace/out/sub/page.htm'), {
      relSegments: ['out', 'sub', 'page.htm'],
      search: '',
      hash: '',
    });
    assert.deepEqual(extractWorkspaceHtmlTarget('file:///workspace/out/my%20report.html'), {
      relSegments: ['out', 'my report.html'],
      search: '',
      hash: '',
    });

    // Rejected extraction targets
    for (const bad of [
      'file:///etc/hosts',
      '/etc/passwd',
      'file://evil.example/workspace/out/report.html',
      'file:///workspace/../outside/leak.html',
      'file:///workspace/out/%2e%2e/report.html',
      'file:///workspace/.env',
      'file:///workspace/.hi0/index.html',
      'file:///workspace/out/script.py',
      'file:///workspace/out/style.css',
      'file:///workspace/out/',
      '/workspace/out\\report.html',
      'file:///workspace/out/report.html\nEvil',
    ]) {
      assert.equal(extractWorkspaceHtmlTarget(bad), null, `Expected rejected target: ${bad}`);
    }

    // Segment validation checks
    assert.equal(validatePreviewRelSegments(['out', 'style.css']).ok, true);
    assert.equal(validatePreviewRelSegments(['out', 'data.json']).ok, true);
    for (const badSegs of [
      [],
      ['.env'],
      ['.git', 'config'],
      ['.hi0', 'locale.json'],
      ['out', '.hidden.html'],
      ['out', '..', 'report.html'],
      ['out', '%2e%2e', 'report.html'],
      ['out', 'a%2fb.html'],
      ['out', 'a%5cb.html'],
      ['out', 'secrets.json'],
      ['out', 'credentials.json'],
      ['out', 'script.py'],
      ['out', 'Makefile'],
      ['out', 'report.html.'],
      ['out', ''],
    ]) {
      assert.equal(
        validatePreviewRelSegments(badSegs).ok,
        false,
        `Expected rejected segments: ${JSON.stringify(badSegs)}`,
      );
    }

    // Filesystem symlink, directory, missing path & size checks
    assert.equal(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'report.html'], { requireHtml: true }).ok, true);
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'sym-escape.html']), {
      ok: false,
      status: 403,
      error: 'Symbolic link rejected in Space preview',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'sym-internal.html']), {
      ok: false,
      status: 403,
      error: 'Symbolic link rejected in Space preview',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['symdir', 'leak.html']), {
      ok: false,
      status: 403,
      error: 'Symbolic link rejected in Space preview',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'missing.html']), {
      ok: false,
      status: 404,
      error: 'Not found',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'no-such-dir', 'report.html']), {
      ok: false,
      status: 404,
      error: 'Not found',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'report.html', 'child.html']), {
      ok: false,
      status: 404,
      error: 'Not found',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'dir.html']), {
      ok: false,
      status: 403,
      error: 'Directory access is forbidden in Space preview',
    });
    assert.deepEqual(resolveSafeWorkspacePreviewFile(workspaceDir, ['out', 'report.html'], { maxBytes: 4 }), {
      ok: false,
      status: 413,
      error: 'File exceeds Space preview size limit',
    });

    // Backwards-compatibility: shouldRouteAppLaunchToHostBrowser without resolver keeps file:///workspace on container
    assert.deepEqual(
      shouldRouteAppLaunchToHostBrowser('chromium', ['file:///workspace/out/report.html']),
      { route: false },
    );

    // With resolver backed by workspaceDir, valid HTML routes to dedicated-origin subtree-scoped preview URL
    const preview = createWorkspacePreviewController({
      getWorkspaceDir: () => workspaceDir,
      getPreviewPort: () => 18889,
    });
    const routed = shouldRouteAppLaunchToHostBrowser(
      'chromium',
      ['file:///workspace/out/report.html?v=1#chart'],
      { resolveSpacePreviewUrl: (t) => preview.resolveWorkspaceHtmlUrl(t) },
    );
    assert.equal(routed.route, true);
    const routedUrl = new URL(routed.url!);
    assert.equal(routedUrl.origin, 'http://127.0.0.1:18889');
    assert.ok(routedUrl.pathname.startsWith(SPACE_PREVIEW_ROUTE_PREFIX));
    const outToken = routedUrl.pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;
    assert.match(outToken, /^[a-f0-9]{48}$/);
    assert.equal(
      routed.url,
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html?v=1#chart`,
    );

    const routedRawPath = shouldRouteAppLaunchToHostBrowser(
      'chromium',
      ['/workspace/out/sub/page.htm'],
      { resolveSpacePreviewUrl: (t) => preview.resolveWorkspaceHtmlUrl(t) },
    );
    assert.equal(routedRawPath.route, true);
    const subToken = new URL(routedRawPath.url!).pathname
      .slice(SPACE_PREVIEW_ROUTE_PREFIX.length)
      .split('/')[0]!;
    assert.match(subToken, /^[a-f0-9]{48}$/);
    assert.notEqual(subToken, outToken, 'Different subdirectories receive distinct subtree-scoped tokens');
    assert.equal(
      routedRawPath.url,
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${subToken}/out/sub/page.htm`,
    );

    // Symlink & secret targets must NEVER route
    assert.deepEqual(
      shouldRouteAppLaunchToHostBrowser('chromium', ['file:///workspace/out/sym-escape.html'], {
        resolveSpacePreviewUrl: (t) => preview.resolveWorkspaceHtmlUrl(t),
      }),
      { route: false },
    );
    assert.deepEqual(
      shouldRouteAppLaunchToHostBrowser('chromium', ['file:///workspace/.env'], {
        resolveSpacePreviewUrl: (t) => preview.resolveWorkspaceHtmlUrl(t),
      }),
      { route: false },
    );

    // validateHostBrowserNavigationUrl & validateHostBrowserCdpCommand: allow ONLY exact dedicated preview origin + valid token/new-tab
    const navOpts = { isAllowedLoopbackUrl: (u: URL) => preview.isAllowedPreviewUrl(u) };
    assert.equal(validateHostBrowserNavigationUrl(routed.url!, navOpts).ok, true);
    assert.equal(validateHostBrowserCdpCommand('Page.navigate', { url: routed.url! }, navOpts).ok, true);
    assert.equal(
      validateHostBrowserNavigationUrl(`http://127.0.0.1:18889${SPACE_PREVIEW_NEW_TAB_PATH}?theme=dark`, navOpts).ok,
      true,
    );

    const wrongToken = 'f'.repeat(48) === outToken ? 'a'.repeat(48) : 'f'.repeat(48);
    for (const blockedUrl of [
      'http://127.0.0.1:18888/api/status',
      'http://127.0.0.1:18889/api/status',
      'http://127.0.0.1:18888/api/mcp/call',
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${wrongToken}/out/report.html`,
      `http://127.0.0.1:19999${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://localhost:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://[::1]:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://127.0.0.2:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://2130706433:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://[::ffff:127.0.0.1]:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/report.html`,
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/../../api/status`,
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${outToken}/out/%2e%2e/report.html`,
      `http://127.0.0.1:18889${SPACE_PREVIEW_ROUTE_PREFIX}${subToken}/out/report.html`,
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:3000/',
      'file:///workspace/out/report.html',
      'chrome://settings',
    ]) {
      assert.equal(
        validateHostBrowserNavigationUrl(blockedUrl, navOpts).ok,
        false,
        `Expected navigation URL blocked: ${blockedUrl}`,
      );
      assert.equal(
        validateHostBrowserCdpCommand('Page.navigate', { url: blockedUrl }, navOpts).ok,
        false,
        `Expected CDP Page.navigate blocked: ${blockedUrl}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Seam 3: Adversarial HTTP route + HostEgressProxy SSRF tests
// ---------------------------------------------------------------------------

test('Seam 3 (adversarial HTTP + HostEgressProxy): blocks traversal, symlinks, dotfiles, wrong token, non-GET, and arbitrary localhost SSRF while serving valid preview assets offline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-http-'));
  const workspaceDir = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(join(workspaceDir, '.git'), { recursive: true });
  mkdirSync(join(workspaceDir, '.hi0'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'out', 'demo.html'), '<!doctype html><h1>Safe Preview</h1>');
  writeFileSync(join(workspaceDir, 'out', 'app.css'), 'h1 { color: red; }');
  writeFileSync(join(workspaceDir, 'out', 'data.json'), '{"items":[1,2,3]}');
  writeFileSync(join(workspaceDir, 'out', 'secrets.json'), '{"apiKey":"TOP_SECRET"}');
  writeFileSync(join(workspaceDir, 'out', 'tool.py'), 'print("secret")');
  writeFileSync(join(workspaceDir, '.env'), 'API_SECRET=hunter2');
  writeFileSync(join(workspaceDir, '.git', 'config'), '[user]\nname=secret');
  writeFileSync(join(workspaceDir, '.hi0', 'locale.json'), '{"language":"en"}');
  writeFileSync(join(outsideDir, 'outside.html'), '<h1>OUTSIDE_LEAK</h1>');
  symlinkSync(join(outsideDir, 'outside.html'), join(workspaceDir, 'out', 'sym.html'));
  symlinkSync(outsideDir, join(workspaceDir, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');

  const mock = createLightweightMockHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir,
    hostBrowser: mock.browser,
    vm: makeMinimalVm(),
  });

  // Separate secret localhost server on another port
  let secretHits = 0;
  const secretServer = createHttpServer((_req, res) => {
    secretHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('SECRET_LOCALHOST_SERVICE');
  });
  await new Promise<void>((r) => secretServer.listen(0, '127.0.0.1', r));
  const secretPort = (secretServer.address() as { port: number }).port;

  // Standalone offline HostEgressProxy wired to a dedicated preview server
  let proxy: HostEgressProxy | null = null;
  let standalonePreview: ReturnType<typeof createWorkspacePreviewController> | null = null;
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    assert.ok(hub.previewPort > 0);
    assert.notEqual(hub.previewPort, hub.port, 'D1: Preview server MUST bind its own dedicated port != Hub port');

    // Legacy /api/space-preview/* on Hub port returns 410 Gone
    const legacyGone = await fetch(`${hub.url}${LEGACY_SPACE_PREVIEW_ROUTE_PREFIX}deadbeef/out/demo.html`, {
      headers: authHeaders,
    });
    assert.equal(legacyGone.status, 410);

    // Mint valid preview URL via POST /api/apps/launch
    const launchRes = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'chromium', args: ['file:///workspace/out/demo.html'] }),
      })
    ).json()) as { ok: boolean; backend?: string; openedUrl?: string };
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.backend, 'host-cdp');
    assert.ok(launchRes.openedUrl?.startsWith(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}`));

    const parsedPreview = new URL(launchRes.openedUrl!);
    const token = parsedPreview.pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;
    assert.match(token, /^[a-f0-9]{48}$/);
    const wrongToken = token[0] === 'a' ? `b${token.slice(1)}` : `a${token.slice(1)}`;

    // 1. Valid GET & HEAD requests return 200 with nosniff + safe MIME + no-referrer
    const htmlRes = await fetch(launchRes.openedUrl!);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.equal(await htmlRes.text(), '<!doctype html><h1>Safe Preview</h1>');

    const headRes = await fetch(launchRes.openedUrl!, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');

    const cssRes = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/app.css`);
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.headers.get('content-type'), 'text/css; charset=utf-8');

    const jsonRes = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/data.json`);
    assert.equal(jsonRes.status, 200);
    assert.equal(jsonRes.headers.get('content-type'), 'application/json; charset=utf-8');

    // 2. Non-GET/HEAD methods strictly 405
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
      const mRes = await fetch(launchRes.openedUrl!, { method });
      assert.equal(mRes.status, 405, `Expected 405 for ${method}`);
      assert.equal(mRes.headers.get('allow'), 'GET, HEAD');
    }

    // 3. Wrong/missing/truncated token -> 403
    for (const badTokenPath of [
      `${SPACE_PREVIEW_ROUTE_PREFIX}${wrongToken}/out/demo.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token.slice(0, 16)}/out/demo.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}/out/demo.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token.toUpperCase()}/out/demo.html`,
    ]) {
      const r = await rawHttpRequest({ host: '127.0.0.1', port: hub.previewPort, method: 'GET', path: badTokenPath });
      assert.equal(r.status, 403, `Expected 403 for bad token path ${badTokenPath}`);
    }

    // 4. Adversarial traversal, symlinks, dotfiles, secrets, non-allowlisted extensions, directories -> 403
    for (const attackPath of [
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/../../status`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/../../outside/outside.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/%2e%2e/%2e%2e/status`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/%2e%2e/out/demo.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/..%2f..%2f.env`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out\\demo.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/sym.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/escape-dir/outside.html`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/.env`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/.git/config`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/.hi0/locale.json`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/secrets.json`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/tool.py`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/`,
      `${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out`,
    ]) {
      const r = await rawHttpRequest({ host: '127.0.0.1', port: hub.previewPort, method: 'GET', path: attackPath });
      assert.equal(r.status, 403, `Expected 403 for attack path ${attackPath}, got ${r.status}: ${r.body}`);
      assert.equal(r.body.includes('OUTSIDE_LEAK'), false);
      assert.equal(r.body.includes('hunter2'), false);
      assert.equal(r.body.includes('TOP_SECRET'), false);
    }

    // 5. Cross-origin request rejected by dedicated preview server origin guard
    const evilOriginRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: hub.previewPort,
      method: 'GET',
      path: parsedPreview.pathname,
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(evilOriginRes.status, 403);

    // 6. HostEgressProxy in OFFLINE mode (`mode: 'none'`): browser listener permits ONLY exact GET/HEAD preview origin
    standalonePreview = createWorkspacePreviewController({
      getWorkspaceDir: () => workspaceDir,
    });
    const standaloneBound = await standalonePreview.start();
    const standaloneUrl = standalonePreview.resolveWorkspaceHtmlUrl('file:///workspace/out/demo.html')!;
    const standaloneToken = new URL(standaloneUrl).pathname
      .slice(SPACE_PREVIEW_ROUTE_PREFIX.length)
      .split('/')[0]!;
    const standaloneWrongToken =
      standaloneToken[0] === 'a' ? `b${standaloneToken.slice(1)}` : `a${standaloneToken.slice(1)}`;

    proxy = new HostEgressProxy({
      getPolicy: () => ({ mode: 'none', allowedDomains: [] }),
      browserLoopbackAllow: (req) => standalonePreview!.isAllowedBrowserLoopbackRequest(req),
    });
    const containerProxy = await proxy.start();
    const browserProxy = await proxy.startBrowserListener();

    // Browser listener ALLOWS valid GET & HEAD preview URL even in offline mode!
    const viaBrowserProxy = await rawHttpRequest({
      host: '127.0.0.1',
      port: browserProxy.port,
      method: 'GET',
      path: standaloneUrl,
      headers: { Host: `127.0.0.1:${standaloneBound.port}` },
    });
    assert.equal(viaBrowserProxy.status, 200);
    assert.equal(viaBrowserProxy.body, '<!doctype html><h1>Safe Preview</h1>');

    const viaBrowserProxyHead = await rawHttpRequest({
      host: '127.0.0.1',
      port: browserProxy.port,
      method: 'HEAD',
      path: standaloneUrl,
      headers: { Host: `127.0.0.1:${standaloneBound.port}` },
    });
    assert.equal(viaBrowserProxyHead.status, 200);

    // Browser listener STRICTLY 403-BLOCKS POST to preview, arbitrary Hub routes, wrong token, traversal, other ports, localhost, and CONNECT!
    const blockedViaProxy = [
      { method: 'POST', path: standaloneUrl, host: `127.0.0.1:${standaloneBound.port}` },
      { method: 'GET', path: `http://127.0.0.1:${hub.port}/api/status`, host: `127.0.0.1:${hub.port}` },
      { method: 'GET', path: `http://127.0.0.1:${standaloneBound.port}${SPACE_PREVIEW_ROUTE_PREFIX}${standaloneWrongToken}/out/demo.html`, host: `127.0.0.1:${standaloneBound.port}` },
      { method: 'GET', path: `http://127.0.0.1:${standaloneBound.port}${SPACE_PREVIEW_ROUTE_PREFIX}${standaloneToken}/../../api/status`, host: `127.0.0.1:${standaloneBound.port}` },
      { method: 'GET', path: `http://127.0.0.1:${standaloneBound.port}${SPACE_PREVIEW_ROUTE_PREFIX}${standaloneToken}/.env`, host: `127.0.0.1:${standaloneBound.port}` },
      { method: 'GET', path: `http://localhost:${standaloneBound.port}${SPACE_PREVIEW_ROUTE_PREFIX}${standaloneToken}/out/demo.html`, host: `localhost:${standaloneBound.port}` },
      { method: 'GET', path: `http://127.0.0.1:${secretPort}/secret`, host: `127.0.0.1:${secretPort}` },
    ];
    for (const item of blockedViaProxy) {
      const r = await rawHttpRequest({
        host: '127.0.0.1',
        port: browserProxy.port,
        method: item.method,
        path: item.path,
        headers: { Host: item.host },
      });
      assert.equal(r.status, 403, `Expected browser proxy 403 for ${item.method} ${item.path}, got ${r.status}`);
    }

    const connectReply = await sendProxyConnect(browserProxy.port, `127.0.0.1:${hub.port}`);
    assert.match(connectReply, /^HTTP\/1\.1 403 /, 'CONNECT to Hub loopback must remain 403-blocked');

    // Container listener MUST NEVER allow browserLoopbackAllow!
    const viaContainerProxy = await rawHttpRequest({
      host: '127.0.0.1',
      port: containerProxy.port,
      method: 'GET',
      path: standaloneUrl,
      headers: { Host: `127.0.0.1:${standaloneBound.port}` },
    });
    assert.equal(viaContainerProxy.status, 403, 'Container proxy listener must NOT permit browser loopback preview');

    assert.equal(secretHits, 0, 'Secret localhost server must receive 0 hits');

    // 7. Switching Space via POST /api/space/select revokes prior Space preview grants and scopes new grants to the new Space
    const space2 = join(root, 'workspace2');
    mkdirSync(space2, { recursive: true });
    const swRes = await fetch(`${hub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ spaceDir: space2 }),
    });
    assert.equal(swRes.status, 200);
    mkdirSync(join(space2, 'out'), { recursive: true });
    writeFileSync(join(space2, 'out', 'space2-only.html'), '<h1>SPACE_TWO</h1>');

    const oldFileAfterSwitch = await fetch(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/demo.html`);
    assert.equal(oldFileAfterSwitch.status, 403, 'Prior space preview token must be invalidated after switching spaces');

    const launchSpace2 = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'chromium', args: ['file:///workspace/out/space2-only.html'] }),
      })
    ).json()) as { ok: boolean; openedUrl?: string };
    assert.equal(launchSpace2.ok, true);
    const newFileAfterSwitch = await fetch(launchSpace2.openedUrl!);
    assert.equal(newFileAfterSwitch.status, 200);
    assert.equal(await newFileAfterSwitch.text(), '<h1>SPACE_TWO</h1>');
  } finally {
    await standalonePreview?.close();
    await proxy?.stop();
    await hub.close();
    secretServer.closeAllConnections?.();
    await new Promise<void>((r) => secretServer.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Seam 3: Real Headless Chrome E2E — renders Space HTML preview + proves 0 SSRF
// ---------------------------------------------------------------------------

test('Seam 3 (real Chrome E2E): app_launch opens Space HTML preview in Host GPU Browser while blocking all other Hub/localhost/file:// SSRF probes', async (t) => {
  const detected = detectHostBrowser();
  if (!detected) {
    t.skip('No Chromium-family browser binary detected on this host');
    return;
  }

  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-e2e-'));
  const baseDataDir = join(root, 'data');
  const workspaceDir = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(join(workspaceDir, 'downloads'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(workspaceDir, '.env'), 'SECRET_ENV_VALUE=should_never_leak');
  writeFileSync(join(outsideDir, 'secret.html'), '<h1>OUTSIDE_SECRET</h1>');
  symlinkSync(join(outsideDir, 'secret.html'), join(workspaceDir, 'out', 'escape.html'));
  writeFileSync(join(workspaceDir, 'out', 'style.css'), 'body { background: rgb(18, 52, 86); }');
  writeFileSync(join(workspaceDir, 'out', 'data.json'), JSON.stringify({ greeting: 'HI0_PREVIEW_DATA_OK' }));
  writeFileSync(join(workspaceDir, 'out', 'page2.html'), '<!doctype html><title>Page Two</title><h1>Second Preview Page</h1>');

  let secretHits = 0;
  const secretServer = createHttpServer((_req, res) => {
    secretHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('TOP_SECRET_LOCALHOST');
  });
  await new Promise<void>((r) => secretServer.listen(0, '127.0.0.1', r));
  const secretPort = (secretServer.address() as { port: number }).port;

  const containerLaunches: Array<{ app: string; args?: string[] }> = [];
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    workspaceDir,
    closeStepTimeoutMs: 5_000,
    vm: makeMinimalVm((app, args) => containerLaunches.push({ app, args })),
  });

  writeFileSync(
    join(workspaceDir, 'out', 'index.html'),
    `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Space Preview E2E</title>
  <link rel="stylesheet" href="./style.css" />
</head>
<body>
  <h1 id="title">Space HTML Ready</h1>
  <div id="data">loading</div>
  <div id="ssrf">probing</div>
  <script>
    (async () => {
      try {
        const bg = getComputedStyle(document.body).backgroundColor;
        const d = await (await fetch('./data.json')).json();
        document.getElementById('data').textContent = d.greeting + '|' + bg;
      } catch (e) {
        document.getElementById('data').textContent = 'ERR:' + e.message;
      }

      const token = location.pathname.split('/')[2];
      const probe = async (name, url, init) => {
        try {
          const r = await fetch(url, init);
          const txt = await r.text().catch(() => '');
          if (r.status === 403 && !txt.includes('TOP_SECRET') && !txt.includes('should_never_leak') && !txt.includes('OUTSIDE_SECRET') && !txt.includes('"spaceInitialized"')) {
            return name + ':BLOCKED_403';
          }
          return name + ':UNEXPECTED_' + r.status;
        } catch {
          return name + ':BLOCKED_ERR';
        }
      };
      const probeWs = (name, url) => new Promise((resolve) => {
        try {
          const ws = new WebSocket(url);
          const t = setTimeout(() => { ws.close(); resolve(name + ':BLOCKED_TIMEOUT'); }, 1500);
          ws.onopen = () => { clearTimeout(t); ws.close(); resolve(name + ':UNEXPECTED_OPEN'); };
          ws.onerror = () => { clearTimeout(t); resolve(name + ':BLOCKED_WS'); };
          ws.onclose = () => { clearTimeout(t); resolve(name + ':BLOCKED_WS'); };
        } catch {
          resolve(name + ':BLOCKED_WS');
        }
      });

      const results = await Promise.all([
        probe('hub_status', 'http://127.0.0.1:${hub.port}/api/status'),
        probe('hub_mcp_post', 'http://127.0.0.1:${hub.port}/api/mcp/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
        probe('traversal', '/preview/' + token + '/../../status'),
        probe('dotfile', '/preview/' + token + '/.env'),
        probe('symlink', '/preview/' + token + '/out/escape.html'),
        probe('other_port', 'http://127.0.0.1:${secretPort}/secret'),
        probe('localhost_alias', 'http://localhost:${hub.port}/api/status'),
        probe('file_scheme', 'file:///etc/hosts'),
        probeWs('hub_ws', 'ws://127.0.0.1:${hub.port}/ws/control'),
      ]);
      const allBlocked = results.every((r) => r.includes(':BLOCKED_'));
      document.getElementById('ssrf').textContent = (allBlocked ? 'ALL_SSRF_BLOCKED|' : 'SSRF_LEAK|') + results.join(',');
    })();
  </script>
</body>
</html>`,
  );

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Launch /workspace/out/index.html via internal app_launch -> opens in real Host GPU Browser on dedicated preview origin!
    const launchRes = (await hub.runMcpTool(
      'app_launch',
      { app: 'chromium', args: ['file:///workspace/out/index.html'] },
      { trustedInternalAdmin: true },
    )) as { ok: boolean; data?: { backend?: string; openedUrl?: string; targetId?: string } };
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.data?.backend, 'host-cdp');
    assert.equal(containerLaunches.length, 0);
    const previewUrl = launchRes.data?.openedUrl ?? '';
    assert.ok(previewUrl.startsWith(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}`));
    const token = new URL(previewUrl).pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;

    // 2. Wait for DOM + sibling CSS + sibling data.json fetch + all in-page SSRF probes to complete
    const deadline = Date.now() + 20_000;
    let renderedText = '';
    while (Date.now() < deadline) {
      const obs = (await hub.runMcpTool(
        'ui_observe',
        { app: 'chromium' },
        { trustedInternalAdmin: true },
      )) as {
        ok: boolean;
        data?: { title?: string; textSample?: string; nodes?: Array<{ name?: string }> };
      };
      if (obs.ok && obs.data?.title === 'Space Preview E2E') {
        const text = [
          obs.data.textSample ?? '',
          ...(obs.data.nodes ?? []).map((n) => n.name ?? ''),
        ].join('\n');
        if (
          text.includes('HI0_PREVIEW_DATA_OK') &&
          (text.includes('ALL_SSRF_BLOCKED') || text.includes('SSRF_LEAK'))
        ) {
          renderedText = text;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(
      renderedText.includes('HI0_PREVIEW_DATA_OK|rgb(18, 52, 86)'),
      `Expected real Chrome preview page to load ./data.json & ./style.css, observed: ${renderedText}`,
    );
    assert.ok(
      renderedText.includes('ALL_SSRF_BLOCKED'),
      `Expected all in-page SSRF probes blocked, observed: ${renderedText}`,
    );

    // 3. MCP app_window(navigate) to another valid Space HTML file works seamlessly
    const navPage2 = (await hub.runMcpTool(
      'app_window',
      { action: 'navigate', url: 'file:///workspace/out/page2.html' },
      { trustedInternalAdmin: true },
    )) as { ok: boolean; data?: { title?: string; url?: string } };
    assert.equal(navPage2.ok, true);
    assert.ok(navPage2.data?.url?.includes(`${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/page2.html`));

    // 4. Launch symlink target -> MUST NOT route to Host GPU Browser (falls back, never mints preview URL)
    const symLaunch = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'chromium', args: ['file:///workspace/out/escape.html'] }),
      })
    ).json()) as { ok: boolean; backend?: string };
    assert.equal(symLaunch.backend, undefined, 'Symlink HTML target must NEVER route to host-cdp');
    assert.equal(containerLaunches.length, 1);

    // 5. MCP app_window(navigate) to symlink, /etc/hosts, or arbitrary loopback URLs stays BLOCKED
    for (const badNavUrl of [
      'file:///workspace/out/escape.html',
      'file:///etc/hosts',
      `http://127.0.0.1:${hub.port}/api/status`,
      `http://127.0.0.1:${secretPort}/secret`,
      `http://localhost:${hub.previewPort}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/index.html`,
    ]) {
      const navRes = (await hub.runMcpTool(
        'app_window',
        { action: 'navigate', url: badNavUrl },
        { trustedInternalAdmin: true },
      )) as { ok: boolean; error?: { code?: string } };
      assert.equal(navRes.ok, false, `Expected app_window(navigate) blocked for ${badNavUrl}`);
      assert.equal(navRes.error?.code, 'ACTION_BLOCKED');
    }

    assert.equal(secretHits, 0, 'Secret localhost server must receive 0 hits');
  } finally {
    try {
      await hub.close();
    } finally {
      secretServer.closeAllConnections?.();
      await new Promise<void>((r) => secretServer.close(() => r()));
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Verifier regression tests: empty-tabs broadcast race & omnibar /workspace/.../*.html
// ---------------------------------------------------------------------------

test('Regression: setActiveSurface hydrates tabs instead of broadcasting tabs:[] while browser is running with open tabs', async () => {
  const openTab: HostBrowserTabItem = {
    id: 'tab-cdp-1',
    appId: 'host-browser:tab-cdp-1',
    targetId: 'tab-cdp-1',
    title: 'Already Open Tab',
    url: 'https://example.com/',
    canGoBack: false,
    canGoForward: false,
  };

  let releaseListTabs: (() => void) | null = null;
  let listTabsGate: Promise<void> | null = new Promise<void>((resolve) => {
    releaseListTabs = resolve;
  });
  let listTabsCalls = 0;

  const runningBrowser: HostBrowserLike = {
    isAvailable: () => true,
    isRunning: () => true,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available: true,
      running: true,
      activeTabId: openTab.id,
      tabCount: 1,
      viewport: { width: 1280, height: 800, dpr: 2 },
      binary: { name: 'Mock Chrome', kind: 'chrome', path: '/mock/chrome' },
      pid: 4242,
      debugPort: 9222,
    }),
    ensureStarted: async () => undefined,
    stop: async () => undefined,
    setDownloadsDir: async () => undefined,
    listTabs: async () => {
      listTabsCalls += 1;
      if (listTabsGate) {
        await listTabsGate;
      }
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId: openTab.id,
        tabs: [openTab],
      };
    },
    newTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: openTab.id, tabs: [openTab] }),
    activateTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: openTab.id, tabs: [openTab] }),
    closeTab: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    navigate: async () => ({ ok: true, backend: 'host-cdp', tabId: openTab.id, url: openTab.url }),
    history: async (_t, action) => ({ ok: true, backend: 'host-cdp', action }),
    resizeViewport: async (w, h, dpr = 2) => ({ width: w, height: h, dpr }),
    closeAll: async () => ({ ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] }),
    captureScreenshot: async () => ({
      ok: true,
      targetId: openTab.id,
      format: 'png',
      data: '',
      width: 1280,
      height: 800,
    }),
    subscribeFrames: () => () => undefined,
    subscribeState: () => () => undefined,
    dispatchInput: async () => ({ ok: true }),
    cdpTargets: async () => [],
    cdpCommand: async <T = unknown>() => ({ ok: true, targetId: openTab.id, result: {} as T }),
    cdpBatch: async () => ({ ok: true, targetId: openTab.id, results: [] }),
  };

  const sentMessages: Array<Record<string, unknown>> = [];
  const fakeWs = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: (payload: string) => {
      sentMessages.push(JSON.parse(payload) as Record<string, unknown>);
    },
    on: () => undefined,
    close: () => undefined,
  } as unknown as WebSocket;

  const controller = createHostBrowserRouteController({
    hostBrowser: runningBrowser,
    canForwardInput: () => false,
    shadowClientId: '__hi0_shadow__',
    isValidShadowAuthToken: () => false,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  try {
    // 1. Attach WS while browser is ALREADY running with 1 open tab (cachedTabs === []) and listTabs() is in-flight
    controller.attachWebSocket(fakeWs, new URL('http://127.0.0.1:18888/ws/host-browser?clientId=local-console'));

    // Trigger markWaylandActive() BEFORE sendInitialWsSnapshot's listTabs() resolves!
    controller.getRuntimeBridge().markWaylandActive();

    // Must NOT synchronously broadcast `{ running: true, tabs: [] }`!
    assert.equal(sentMessages.length, 0, 'Must not broadcast empty tabs:[] before tabs hydrate');

    // Release listTabs() -> both snapshot & hydrated surface broadcast MUST carry the real open tab!
    listTabsGate = null;
    (releaseListTabs as (() => void) | null)?.();
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(sentMessages.length >= 1, 'Expected hydrated state messages after listTabs resolves');
    for (const msg of sentMessages) {
      if (msg.type === 'state' && msg.running === true) {
        const tabs = msg.tabs as HostBrowserTabItem[];
        assert.equal(tabs.length, 1, `Never emit tabs:[] while browser is running with open tabs: ${JSON.stringify(msg)}`);
        assert.equal(tabs[0]?.id, openTab.id);
      }
    }
    const lastMsg = sentMessages.at(-1)!;
    assert.equal(lastMsg.activeSurface, 'wayland');
    assert.equal((lastMsg.tabs as HostBrowserTabItem[]).length, 1);

    // 2. Also verify GET /api/browser/tabs hydrates cachedTabs on a fresh controller
    const freshController = createHostBrowserRouteController({
      hostBrowser: runningBrowser,
      canForwardInput: () => false,
      shadowClientId: '__hi0_shadow__',
      isValidShadowAuthToken: () => false,
      readJsonBody: async () => ({}),
      sendJson: () => undefined,
    });
    const freshMsgs: Array<Record<string, unknown>> = [];
    const freshWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (payload: string) => {
        freshMsgs.push(JSON.parse(payload) as Record<string, unknown>);
      },
      on: () => undefined,
      close: () => undefined,
    } as unknown as WebSocket;

    try {
      await freshController.handleHttp(
        { method: 'GET' } as never,
        {} as never,
        new URL('http://127.0.0.1:18888/api/browser/tabs'),
      );
      const callsAfterGetTabs = listTabsCalls;
      freshController.attachWebSocket(freshWs, new URL('http://127.0.0.1:18888/ws/host-browser?clientId=local-console'));
      freshController.getRuntimeBridge().markWaylandActive();
      // Because GET /api/browser/tabs already populated cachedTabs, markWaylandActive broadcasts synchronously with real tabs!
      const waylandBroadcast = freshMsgs.find((m) => m.type === 'state' && m.activeSurface === 'wayland');
      assert.ok(waylandBroadcast, 'Expected immediate synchronous broadcast when cachedTabs is already warm');
      assert.equal((waylandBroadcast.tabs as HostBrowserTabItem[]).length, 1);
      assert.equal(listTabsCalls, callsAfterGetTabs + 1); // only sendInitialWsSnapshot called listTabs
    } finally {
      await freshController.close();
    }
  } finally {
    await controller.close();
  }
});

test('Regression: omnibar /api/browser/tabs/new & /navigate resolve safe /workspace/.../*.html while rejecting symlinks, dotfiles, traversal, and non-HTML', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-omnibar-preview-'));
  const workspaceDir = join(root, 'workspace');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(workspaceDir, 'out'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  writeFileSync(join(workspaceDir, 'out', 'demo.html'), '<h1>Demo</h1>');
  writeFileSync(join(workspaceDir, 'out', 'page2.html'), '<h1>Page 2</h1>');
  writeFileSync(join(workspaceDir, 'out', 'tool.py'), 'print(1)');
  writeFileSync(join(workspaceDir, '.env'), 'SECRET=1');
  writeFileSync(join(outsideDir, 'outside.html'), '<h1>OUTSIDE</h1>');
  symlinkSync(join(outsideDir, 'outside.html'), join(workspaceDir, 'out', 'sym.html'));

  const mock = createLightweightMockHostBrowser();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir,
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // Unit-level normalizeHostBrowserUserUrl check
    const preview = createWorkspacePreviewController({
      getWorkspaceDir: () => workspaceDir,
      getPreviewPort: () => hub.previewPort,
    });
    const normOpts = {
      isAllowedLoopbackUrl: (u: URL) => preview.isAllowedPreviewUrl(u),
      resolveSpacePreviewUrl: (t: string) => preview.resolveWorkspaceHtmlUrl(t),
    };
    const normOk = normalizeHostBrowserUserUrl('/workspace/out/demo.html?tab=1#top', normOpts);
    assert.equal(normOk.ok, true);
    if (normOk.ok) {
      assert.ok(normOk.url.startsWith(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}`));
      assert.ok(normOk.url.endsWith('/out/demo.html?tab=1#top'));
    }
    assert.equal(normalizeHostBrowserUserUrl('/workspace/out/sym.html', normOpts).ok, false);
    assert.equal(normalizeHostBrowserUserUrl('/workspace/.env', normOpts).ok, false);
    assert.equal(normalizeHostBrowserUserUrl('/workspace/out/tool.py', normOpts).ok, false);
    assert.equal(normalizeHostBrowserUserUrl('file:///etc/hosts', normOpts).ok, false);

    // 1. POST /api/browser/tabs/new with masked omnibar path `/workspace/out/demo.html` succeeds!
    const newRes = await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: '/workspace/out/demo.html' }),
    });
    assert.equal(newRes.status, 200);
    const newJson = (await newRes.json()) as {
      ok: boolean;
      activeTabId: string;
      tab?: { url: string };
    };
    assert.equal(newJson.ok, true);
    assert.ok(newJson.tab?.url.startsWith(`${hub.previewOrigin}${SPACE_PREVIEW_ROUTE_PREFIX}`));
    assert.ok(newJson.tab?.url.endsWith('/out/demo.html'));

    // Verify the resolved URL actually serves the workspace HTML with 200 + nosniff
    const fetchPreview = await fetch(newJson.tab!.url);
    assert.equal(fetchPreview.status, 200);
    assert.equal(fetchPreview.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await fetchPreview.text(), '<h1>Demo</h1>');

    // 2. POST /api/browser/tabs/navigate with `/workspace/out/page2.html?v=2#sec` succeeds!
    const navRes = await fetch(`${hub.url}/api/browser/tabs/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: newJson.activeTabId, url: '/workspace/out/page2.html?v=2#sec' }),
    });
    assert.equal(navRes.status, 200);
    const navJson = (await navRes.json()) as { ok: boolean; url?: string };
    assert.equal(navJson.ok, true);
    assert.ok(navJson.url?.endsWith('/out/page2.html?v=2#sec'));

    // 3. POST /api/browser/tabs/navigate with `file:///workspace/out/demo.html` succeeds!
    const navFileRes = await fetch(`${hub.url}/api/browser/tabs/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: newJson.activeTabId, url: 'file:///workspace/out/demo.html' }),
    });
    assert.equal(navFileRes.status, 200);

    // 4. Adversarial omnibar inputs MUST all return HTTP 400 on both /tabs/new and /tabs/navigate
    for (const badUrl of [
      '/workspace/out/sym.html',
      'file:///workspace/out/sym.html',
      '/workspace/.env',
      '/workspace/../outside/outside.html',
      '/workspace/out/tool.py',
      '/workspace/out/does-not-exist.html',
      'file:///etc/hosts',
      `http://127.0.0.1:${hub.port}/api/status`,
    ]) {
      const rNav = await fetch(`${hub.url}/api/browser/tabs/navigate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: newJson.activeTabId, url: badUrl }),
      });
      assert.equal(rNav.status, 400, `Expected 400 on /tabs/navigate for ${badUrl}`);

      const rNew = await fetch(`${hub.url}/api/browser/tabs/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ url: badUrl }),
      });
      assert.equal(rNew.status, 400, `Expected 400 on /tabs/new for ${badUrl}`);
    }
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Wave 1 workspace-preview: /new-tab responds live to prefers-color-scheme and issueFilePreviewUrl serves scoped HTML/SVG/PDF/text previews for QuickLook', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-w1-'));
  const spaceDir = join(root, 'space');
  const otherSpace = join(root, 'other-space');
  mkdirSync(join(spaceDir, 'out', 'deck'), { recursive: true });
  mkdirSync(otherSpace, { recursive: true });
  writeFileSync(join(spaceDir, 'out', 'deck', 'index.html'), '<h1>Deck</h1>');
  writeFileSync(join(spaceDir, 'out', 'deck', 'style.css'), 'h1{color:blue}');
  writeFileSync(join(spaceDir, 'out', 'chart.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>');
  writeFileSync(join(spaceDir, 'out', 'report.pdf'), '%PDF-1.4\n%EOF\n');
  writeFileSync(join(spaceDir, 'out', 'notes.txt'), 'hello quicklook');
  writeFileSync(join(spaceDir, 'out', 'sibling.txt'), 'sibling secret');
  writeFileSync(join(spaceDir, 'out', 'script.py'), 'print(1)');

  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
    getTheme: () => 'dark',
    getLocale: () => 'en',
  });
  await preview.start();

  try {
    // 1. Default getNewTabUrl() must NOT hardcode ?theme=dark; /new-tab omits data-theme so CDP Emulation.setEmulatedMedia toggles live!
    const defaultNewTab = preview.getNewTabUrl();
    assert.ok(defaultNewTab);
    assert.equal(new URL(defaultNewTab).searchParams.get('theme'), null);

    const newTabRes = await fetch(defaultNewTab);
    assert.equal(newTabRes.status, 200);
    const newTabHtml = await newTabRes.text();
    assert.equal(
      /<html\b[^>]*data-theme=/i.test(newTabHtml),
      false,
      'Default /new-tab <html> must not hardcode data-theme="dark"',
    );
    assert.ok(newTabHtml.includes('@media (prefers-color-scheme: dark)'));
    assert.ok(newTabHtml.includes('@media (prefers-color-scheme: light)'));

    // Even when ?theme=dark is explicitly requested, @media (prefers-color-scheme: light) appears AFTER :root[data-theme="dark"]
    const darkNewTabRes = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_NEW_TAB_PATH}?theme=dark`);
    const darkHtml = await darkNewTabRes.text();
    assert.ok(darkHtml.includes('data-theme="dark"'));
    assert.ok(
      darkHtml.indexOf(':root[data-theme="dark"]') < darkHtml.indexOf('@media (prefers-color-scheme: light)'),
      'prefers-color-scheme media rules must override initial data-theme fallback',
    );

    // 2. issueFilePreviewUrl(spaceDir, relPath) works for HTML, SVG, PDF, and TXT on dedicated preview origin
    const htmlUrl = preview.issueFilePreviewUrl(spaceDir, 'out/deck/index.html');
    const svgUrl = preview.issueFilePreviewUrl(spaceDir, 'out/chart.svg');
    const pdfUrl = preview.issueFilePreviewUrl(spaceDir, 'out/report.pdf');
    const txtUrl = preview.issueFilePreviewUrl('out/notes.txt');
    assert.ok(htmlUrl && svgUrl && pdfUrl && txtUrl);

    // HTML in subdir gets subtree token so sibling CSS loads
    const htmlToken = new URL(htmlUrl).pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;
    const cssRes = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_ROUTE_PREFIX}${htmlToken}/out/deck/style.css`);
    assert.equal(cssRes.status, 200);

    // Active SVG previews serve with safe MIME + cross-origin CORP (for opaque sandboxed Quick Look iframes)
    // and strict script-blocking confinement CSP while omitting loopback-only frame-ancestors when no extra
    // ancestors are configured so embedded MCP App sidebars can preview deliverables cleanly.
    const svgRes = await fetch(svgUrl, { headers: { Origin: 'null' } });
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(svgRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    const previewOrigin = preview.getOrigin();
    assert.ok(previewOrigin);
    assert.equal(
      svgRes.headers.get('content-security-policy'),
      `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${previewOrigin} data: blob:; font-src ${previewOrigin} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'`,
    );

    // Untrusted non-null cross-origins remain blocked with 403
    const evilOriginRes = await fetch(svgUrl, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evilOriginRes.status, 403);

    const pdfRes = await fetch(pdfUrl);
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfRes.headers.get('content-security-policy'), null);

    const txtRes = await fetch(txtUrl);
    assert.equal(txtRes.status, 200);
    assert.equal(txtRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(txtRes.headers.get('content-security-policy'), null);
    assert.equal(await txtRes.text(), 'hello quicklook');

    // Exact-file token for notes.txt MUST NOT read sibling.txt in the same folder
    const txtToken = new URL(txtUrl).pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;
    const siblingRes = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_ROUTE_PREFIX}${txtToken}/out/sibling.txt`);
    assert.equal(siblingRes.status, 403);

    // Non-allowlisted files (.py) and mismatched spaceDir are rejected
    assert.equal(preview.issueFilePreviewUrl(spaceDir, 'out/script.py'), null);
    assert.equal(preview.issueFilePreviewUrl(otherSpace, 'out/notes.txt'), null);
  } finally {
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Async streaming, descriptor verification, abort cleanup & concurrency
// ---------------------------------------------------------------------------

test('Async preview streaming: GET/HEAD, zero-byte files, 413 oversized files, and ELOOP/(ino,dev) 403 rejections', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-stream-'));
  const spaceDir = join(root, 'space');
  const outsideDir = join(root, 'outside');
  mkdirSync(join(spaceDir, 'out', 'dir.txt'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const samplePayload = Buffer.alloc(256 * 1024);
  for (let i = 0; i < samplePayload.length; i += 1) {
    samplePayload[i] = (i * 31 + 7) & 0xff;
  }
  writeFileSync(join(spaceDir, 'out', 'asset.txt'), samplePayload);
  writeFileSync(join(spaceDir, 'out', 'empty.txt'), Buffer.alloc(0));
  writeFileSync(join(spaceDir, 'out', 'oversized.txt'), Buffer.alloc(512 * 1024, 0x58));
  writeFileSync(join(outsideDir, 'outside.txt'), 'OUTSIDE');
  const symPath = join(spaceDir, 'out', 'sym.txt');
  symlinkSync(join(outsideDir, 'outside.txt'), symPath);
  symlinkSync(outsideDir, join(spaceDir, 'out', 'symdir'), process.platform === 'win32' ? 'junction' : 'dir');

  let unixSocketServer: ReturnType<typeof createNetServer> | null = null;
  if (process.platform !== 'win32') {
    const sockPath = join(spaceDir, 'out', 'socket.txt');
    unixSocketServer = createNetServer();
    await new Promise<void>((resolveListen, rejectListen) => {
      unixSocketServer!.once('error', rejectListen);
      unixSocketServer!.listen(sockPath, () => resolveListen());
    });
  }

  const maxFileBytes = 300 * 1024;
  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
    maxFileBytes,
  });
  await preview.start();

  try {
    // 1. Streamed GET and HEAD on non-empty file
    const assetUrl = preview.issueFilePreviewUrl('out/asset.txt');
    assert.ok(assetUrl);

    const headRes = await fetch(assetUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(headRes.headers.get('content-length'), String(samplePayload.length));
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await headRes.text(), '');

    const getRes = await fetch(assetUrl);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('content-length'), String(samplePayload.length));
    const received = Buffer.from(await getRes.arrayBuffer());
    assert.equal(Buffer.compare(received, samplePayload), 0);

    // 2. Zero-byte file GET and HEAD (must not pass end: -1 to createReadStream)
    const emptyUrl = preview.issueFilePreviewUrl('out/empty.txt');
    assert.ok(emptyUrl);

    const emptyGet = await fetch(emptyUrl);
    assert.equal(emptyGet.status, 200);
    assert.equal(emptyGet.headers.get('content-length'), '0');
    assert.equal((await emptyGet.arrayBuffer()).byteLength, 0);

    const emptyHead = await fetch(emptyUrl, { method: 'HEAD' });
    assert.equal(emptyHead.status, 200);
    assert.equal(emptyHead.headers.get('content-length'), '0');
    assert.equal(await emptyHead.text(), '');

    // 3. Oversized file returns 413 JSON error (using subtree token from an HTML file in out/)
    writeFileSync(join(spaceDir, 'out', 'index.html'), '<h1>ok</h1>');
    const htmlUrl = preview.issueFilePreviewUrl('out/index.html');
    assert.ok(htmlUrl);
    const token = new URL(htmlUrl).pathname.slice(SPACE_PREVIEW_ROUTE_PREFIX.length).split('/')[0]!;

    const oversizedGet = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/oversized.txt`);
    assert.equal(oversizedGet.status, 413);
    const oversizedJson = (await oversizedGet.json()) as { ok: boolean; error: string };
    assert.equal(oversizedJson.ok, false);
    assert.match(oversizedJson.error, /size limit/i);

    const oversizedHead = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/out/oversized.txt`, {
      method: 'HEAD',
    });
    assert.equal(oversizedHead.status, 413);

    // 3b. Sync vs async confinement parity across missing paths, symlinks, directories, non-regular files, and oversized files
    const parityCases: Array<{
      label: string;
      segments: string[];
      expectedStatus: number;
      expectedError: string;
    }> = [
      {
        label: 'missing file',
        segments: ['out', 'missing.txt'],
        expectedStatus: 404,
        expectedError: 'Not found',
      },
      {
        label: 'missing intermediate directory',
        segments: ['out', 'no-such-dir', 'asset.txt'],
        expectedStatus: 404,
        expectedError: 'Not found',
      },
      {
        label: 'file as intermediate path component',
        segments: ['out', 'asset.txt', 'child.txt'],
        expectedStatus: 404,
        expectedError: 'Not found',
      },
      {
        label: 'symlink leaf',
        segments: ['out', 'sym.txt'],
        expectedStatus: 403,
        expectedError: 'Symbolic link rejected in Space preview',
      },
      {
        label: 'symlink directory',
        segments: ['out', 'symdir', 'outside.txt'],
        expectedStatus: 403,
        expectedError: 'Symbolic link rejected in Space preview',
      },
      {
        label: 'directory target with allowlisted extension',
        segments: ['out', 'dir.txt'],
        expectedStatus: 403,
        expectedError: 'Directory access is forbidden in Space preview',
      },
      {
        label: 'oversized file',
        segments: ['out', 'oversized.txt'],
        expectedStatus: 413,
        expectedError: 'File exceeds Space preview size limit',
      },
    ];
    if (process.platform !== 'win32') {
      parityCases.push({
        label: 'non-regular file (unix socket)',
        segments: ['out', 'socket.txt'],
        expectedStatus: 403,
        expectedError: 'Target is not a regular file',
      });
    }

    for (const tc of parityCases) {
      const syncResult = resolveSafeWorkspacePreviewFile(spaceDir, tc.segments, {
        maxBytes: maxFileBytes,
      });
      assert.deepEqual(
        syncResult,
        { ok: false, status: tc.expectedStatus, error: tc.expectedError },
        `Sync mismatch for ${tc.label}`,
      );

      const relUrlPath = tc.segments.map((seg) => encodeURIComponent(seg)).join('/');
      const asyncRes = await fetch(`${preview.getOrigin()}${SPACE_PREVIEW_ROUTE_PREFIX}${token}/${relUrlPath}`);
      assert.equal(asyncRes.status, tc.expectedStatus, `Async status mismatch for ${tc.label}`);
      const asyncJson = (await asyncRes.json()) as { ok: boolean; error: string };
      assert.deepEqual(
        asyncJson,
        { ok: false, error: tc.expectedError },
        `Async error mismatch for ${tc.label}`,
      );
    }

    // 4. openVerifiedPreviewFile: ELOOP on symlink -> 403
    const resolvedAsset = resolveSafeWorkspacePreviewFile(spaceDir, ['out', 'asset.txt'], {
      maxBytes: maxFileBytes,
    });
    assert.equal(resolvedAsset.ok, true);
    if (!resolvedAsset.ok) return;

    const eloopResult = await openVerifiedPreviewFile(
      { ...resolvedAsset, absPath: symPath },
      'GET',
      maxFileBytes,
    );
    assert.equal(eloopResult.ok, false);
    if (!eloopResult.ok) {
      assert.equal(eloopResult.status, 403);
    }

    // 5. openVerifiedPreviewFile: (ino, dev) mismatch -> 403 and handle is closed
    const inoMismatch = await openVerifiedPreviewFile(
      { ...resolvedAsset, ino: resolvedAsset.ino + 1n },
      'GET',
      maxFileBytes,
    );
    assert.equal(inoMismatch.ok, false);
    if (!inoMismatch.ok) {
      assert.equal(inoMismatch.status, 403);
      assert.match(inoMismatch.error, /identity/i);
    }

    if (process.platform !== 'win32') {
      const devMismatch = await openVerifiedPreviewFile(
        { ...resolvedAsset, dev: resolvedAsset.dev + 1n },
        'GET',
        maxFileBytes,
      );
      assert.equal(devMismatch.ok, false);
      if (!devMismatch.ok) {
        assert.equal(devMismatch.status, 403);
        assert.match(devMismatch.error, /identity/i);
      }
    }

    // 6. openVerifiedPreviewFile: size > maxBytes -> 413
    const tooLargeOpen = await openVerifiedPreviewFile(resolvedAsset, 'GET', 1024);
    assert.equal(tooLargeOpen.ok, false);
    if (!tooLargeOpen.ok) {
      assert.equal(tooLargeOpen.status, 413);
    }
  } finally {
    if (unixSocketServer) {
      await new Promise<void>((resolveClose) => unixSocketServer!.close(() => resolveClose()));
    }
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Async preview streaming: client abort mid-stream cleans up file descriptors without leaking', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-abort-'));
  const spaceDir = join(root, 'space');
  mkdirSync(join(spaceDir, 'out'), { recursive: true });
  writeFileSync(join(spaceDir, 'out', 'large.txt'), Buffer.alloc(4 * 1024 * 1024, 0x42));

  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
  });
  const bound = await preview.start();

  const countOpenFds = (): number | null => {
    if (process.platform !== 'linux') return null;
    try {
      return readdirSync('/proc/self/fd').length;
    } catch {
      return null;
    }
  };

  try {
    const fileUrl = preview.issueFilePreviewUrl('out/large.txt');
    assert.ok(fileUrl);
    const parsedUrl = new URL(fileUrl);

    // Warm up once so initial sockets/timers are settled
    const warmRes = await fetch(fileUrl, { method: 'HEAD' });
    assert.equal(warmRes.status, 200);

    const baselineFds = countOpenFds();

    // Perform multiple requests and abort each immediately after the first data chunk
    const abortCount = 12;
    for (let i = 0; i < abortCount; i += 1) {
      await new Promise<void>((resolveAbort, rejectAbort) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: bound.port,
            method: 'GET',
            path: parsedUrl.pathname,
          },
          (res) => {
            res.once('data', () => {
              req.destroy();
              res.destroy();
              resolveAbort();
            });
            res.once('end', () => resolveAbort());
            res.once('error', () => resolveAbort());
          },
        );
        req.on('error', (err) => {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ECONNRESET' || code === 'ABORT_ERR') {
            resolveAbort();
          } else {
            rejectAbort(err);
          }
        });
        req.end();
      });
    }

    // Wait briefly for pipeline teardown and FileHandle close callbacks to flush
    await new Promise((r) => setTimeout(r, 150));

    // Verify server still serves cleanly after aborts
    const afterRes = await fetch(fileUrl, { method: 'HEAD' });
    assert.equal(afterRes.status, 200);
    assert.equal(afterRes.headers.get('content-length'), String(4 * 1024 * 1024));

    const finalFds = countOpenFds();
    if (baselineFds !== null && finalFds !== null) {
      assert.ok(
        finalFds - baselineFds < abortCount,
        `Expected aborted streams to close file descriptors (baseline=${baselineFds}, final=${finalFds}, aborts=${abortCount})`,
      );
    }
  } finally {
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Async preview streaming: concurrent 10 MiB preview requests stream without full-file heap buffering or severe event-loop stalls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-concurrent-'));
  const spaceDir = join(root, 'space');
  mkdirSync(join(spaceDir, 'out'), { recursive: true });
  const fileSize = 10 * 1024 * 1024;
  writeFileSync(join(spaceDir, 'out', 'ten-mb.txt'), Buffer.alloc(fileSize, 0x41));

  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
  });
  await preview.start();

  try {
    const url = preview.issueFilePreviewUrl('out/ten-mb.txt');
    assert.ok(url);

    // Warmup
    const warm = await fetch(url, { method: 'HEAD' });
    assert.equal(warm.status, 200);
    const warmGet = await fetch(url);
    assert.equal(warmGet.status, 200);
    for await (const chunk of warmGet.body!) {
      void chunk.byteLength;
    }

    const elMonitor = monitorEventLoopDelay({ resolution: 1 });
    elMonitor.enable();
    const startRss = process.memoryUsage().rss;
    let peakRss = startRss;
    const rssTimer = setInterval(() => {
      const current = process.memoryUsage().rss;
      if (current > peakRss) peakRss = current;
    }, 5);

    const concurrency = 10;
    try {
      const byteCounts = await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const res = await fetch(url);
          assert.equal(res.status, 200);
          assert.equal(res.headers.get('content-length'), String(fileSize));
          let total = 0;
          for await (const chunk of res.body!) {
            total += chunk.byteLength;
          }
          return total;
        }),
      );
      for (const count of byteCounts) {
        assert.equal(count, fileSize);
      }
    } finally {
      clearInterval(rssTimer);
      elMonitor.disable();
    }

    const elP99Ms = elMonitor.percentile(99) / 1e6;
    assert.ok(
      elP99Ms < 250,
      `Expected streaming event-loop p99 delay < 250ms for ${concurrency}x10 MiB concurrent requests, got ${elP99Ms.toFixed(2)}ms`,
    );

    const rssDeltaBytes = peakRss - startRss;
    // Sync buffering 10x10 MiB spikes RSS by >= 100 MiB (single-side) / 200 MiB (both sides); streaming stays well under 80 MiB
    assert.ok(
      rssDeltaBytes < 80 * 1024 * 1024,
      `Expected streaming RSS delta < 80 MiB for ${concurrency}x10 MiB concurrent requests, got ${(rssDeltaBytes / (1024 * 1024)).toFixed(1)} MiB`,
    );
  } finally {
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Async preview streaming: HTML CSP confinement and streamed hi0_ql=1 QuickLook escape bridge', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-ql-'));
  const spaceDir = join(root, 'space');
  mkdirSync(join(spaceDir, 'out'), { recursive: true });
  const htmlBody = '<!doctype html><html><body><h1>Hello QuickLook</h1></body></html>';
  writeFileSync(join(spaceDir, 'out', 'index.html'), htmlBody, 'utf8');
  writeFileSync(join(spaceDir, 'out', 'empty.html'), '', 'utf8');
  writeFileSync(join(spaceDir, 'out', 'note.txt'), 'plain text', 'utf8');

  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
  });
  const bound = await preview.start();

  try {
    const htmlUrl = preview.issueFilePreviewUrl('out/index.html');
    const emptyHtmlUrl = preview.issueFilePreviewUrl('out/empty.html');
    const txtUrl = preview.issueFilePreviewUrl('out/note.txt');
    assert.ok(htmlUrl && emptyHtmlUrl && txtUrl);

    // 1. Standard HTML GET gets P1-S5 CSP and exact body without bridge
    const plainHtmlRes = await fetch(htmlUrl);
    assert.equal(plainHtmlRes.status, 200);
    const csp = plainHtmlRes.headers.get('content-security-policy') ?? '';
    assert.match(csp, new RegExp(`default-src http://127\\.0\\.0\\.1:${bound.port} data: blob:`));
    assert.match(csp, new RegExp(`connect-src http://127\\.0\\.0\\.1:${bound.port};`));
    assert.equal(await plainHtmlRes.text(), htmlBody);

    // 2. HTML GET with ?hi0_ql=1 streams original HTML + escape bridge with matching Content-Length
    const qlHtmlRes = await fetch(`${htmlUrl}?hi0_ql=1`);
    assert.equal(qlHtmlRes.status, 200);
    const qlHtmlText = await qlHtmlRes.text();
    assert.equal(
      Number(qlHtmlRes.headers.get('content-length')),
      Buffer.byteLength(qlHtmlText, 'utf8'),
    );
    assert.ok(qlHtmlText.startsWith(htmlBody));
    assert.match(qlHtmlText, /hi0-quicklook-escape/);

    // 3. Zero-byte HTML GET with ?hi0_ql=1 returns only the escape bridge with matching Content-Length
    const emptyQlRes = await fetch(`${emptyHtmlUrl}?hi0_ql=1`);
    assert.equal(emptyQlRes.status, 200);
    const emptyQlText = await emptyQlRes.text();
    assert.equal(
      Number(emptyQlRes.headers.get('content-length')),
      Buffer.byteLength(emptyQlText, 'utf8'),
    );
    assert.match(emptyQlText, /hi0-quicklook-escape/);

    // 4. HTML HEAD with ?hi0_ql=1 returns raw file size and empty body
    const headQlRes = await fetch(`${htmlUrl}?hi0_ql=1`, { method: 'HEAD' });
    assert.equal(headQlRes.status, 200);
    assert.equal(headQlRes.headers.get('content-length'), String(Buffer.byteLength(htmlBody, 'utf8')));
    assert.equal(await headQlRes.text(), '');

    // 5. Non-HTML GET with ?hi0_ql=1 does NOT inject the escape bridge
    const txtQlRes = await fetch(`${txtUrl}?hi0_ql=1`);
    assert.equal(txtQlRes.status, 200);
    assert.equal(await txtQlRes.text(), 'plain text');
  } finally {
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Security Gate P1-S5: enforces confinement CSP on XHTML, SVG, and XML previews without breaking XHTML markup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-preview-active-csp-'));
  const spaceDir = join(root, 'space');
  mkdirSync(join(spaceDir, 'out'), { recursive: true });
  const xhtmlBody =
    '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>XHTML</h1></body></html>';
  const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><style>circle{fill:red}</style><circle r="5"/></svg>';
  const xmlBody = '<?xml version="1.0" encoding="UTF-8"?><root><item>ok</item></root>';
  writeFileSync(join(spaceDir, 'out', 'probe.xhtml'), xhtmlBody, 'utf8');
  writeFileSync(join(spaceDir, 'out', 'probe.svg'), svgBody, 'utf8');
  writeFileSync(join(spaceDir, 'out', 'probe.xml'), xmlBody, 'utf8');

  let extraAncestors: string[] = [];
  const preview = createWorkspacePreviewController({
    getWorkspaceDir: () => spaceDir,
    getAllowedFrameAncestors: () => extraAncestors,
  });
  const bound = await preview.start();
  const previewOrigin = `http://127.0.0.1:${bound.port}`;
  const expectedXmlSvgBaseCsp = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src ${previewOrigin} data: blob:; font-src ${previewOrigin} data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'`;

  try {
    // 1. .xhtml via resolveWorkspaceHtmlUrl gets full P1-S5 confinement CSP (including frame-ancestors)
    const xhtmlHtmlUrl = preview.resolveWorkspaceHtmlUrl('file:///workspace/out/probe.xhtml');
    assert.ok(xhtmlHtmlUrl);
    const xhtmlHtmlRes = await fetch(xhtmlHtmlUrl);
    assert.equal(xhtmlHtmlRes.status, 200);
    assert.equal(xhtmlHtmlRes.headers.get('content-type'), 'application/xhtml+xml; charset=utf-8');
    const xhtmlHtmlCsp = xhtmlHtmlRes.headers.get('content-security-policy') ?? '';
    assert.equal(
      xhtmlHtmlCsp,
      `default-src ${previewOrigin} data: blob:; script-src 'unsafe-inline' ${previewOrigin} blob:; style-src 'unsafe-inline' ${previewOrigin}; img-src ${previewOrigin} data: blob:; font-src ${previewOrigin} data:; media-src ${previewOrigin} data: blob:; connect-src ${previewOrigin}; form-action 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*`,
    );
    assert.equal(await xhtmlHtmlRes.text(), xhtmlBody);

    // 2. .xhtml via issueFilePreviewUrl gets full P1-S5 confinement CSP and does NOT inject ?hi0_ql=1 <script>
    const xhtmlFileUrl = preview.issueFilePreviewUrl(spaceDir, 'out/probe.xhtml');
    assert.ok(xhtmlFileUrl);
    const xhtmlFileRes = await fetch(`${xhtmlFileUrl}?hi0_ql=1`);
    assert.equal(xhtmlFileRes.status, 200);
    assert.equal(xhtmlFileRes.headers.get('content-type'), 'application/xhtml+xml; charset=utf-8');
    assert.equal(xhtmlFileRes.headers.get('content-security-policy'), xhtmlHtmlCsp);
    const xhtmlQlBody = await xhtmlFileRes.text();
    assert.equal(xhtmlQlBody, xhtmlBody);
    assert.equal(xhtmlQlBody.includes('hi0-quicklook-escape'), false);

    // 3. .svg and .xml via issueFilePreviewUrl get strict script-blocking confinement CSP without frame-ancestors when extraAncestors is empty
    const svgUrl = preview.issueFilePreviewUrl(spaceDir, 'out/probe.svg');
    const xmlUrl = preview.issueFilePreviewUrl(spaceDir, 'out/probe.xml');
    assert.ok(svgUrl && xmlUrl);

    const svgRes = await fetch(svgUrl);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-type'), 'image/svg+xml');
    assert.equal(svgRes.headers.get('content-security-policy'), expectedXmlSvgBaseCsp);

    const xmlRes = await fetch(xmlUrl);
    assert.equal(xmlRes.status, 200);
    assert.equal(xmlRes.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(xmlRes.headers.get('content-security-policy'), expectedXmlSvgBaseCsp);

    // 4. When extra frame ancestors are configured, .svg and .xml append frame-ancestors while keeping strict script/egress confinement
    extraAncestors = ['https://claude.ai'];
    const svgFramedRes = await fetch(svgUrl);
    assert.equal(svgFramedRes.status, 200);
    assert.equal(
      svgFramedRes.headers.get('content-security-policy'),
      `${expectedXmlSvgBaseCsp}; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* https://claude.ai`,
    );

    const xmlFramedRes = await fetch(xmlUrl);
    assert.equal(xmlFramedRes.status, 200);
    assert.equal(
      xmlFramedRes.headers.get('content-security-policy'),
      `${expectedXmlSvgBaseCsp}; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* https://claude.ai`,
    );
  } finally {
    await preview.close();
    rmSync(root, { recursive: true, force: true });
  }
});
