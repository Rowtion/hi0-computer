import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { detectHostBrowser } from '../src/host-browser-launcher.js';
import {
  decodeHostBrowserFrame,
  encodeHostBrowserFrame,
  HostBrowserManager,
  validateHostBrowserNavigationUrl,
  type HostBrowserFrameEvent,
  type HostBrowserInputEvent,
  type HostBrowserStateEvent,
  type HostBrowserTabItem,
  type HostBrowserViewport,
} from '../src/host-browser-manager.js';
import {
  createHostBrowserRouteController,
  normalizeHostBrowserUserUrl,
  shouldCdpMethodClaimActiveSurface,
  shouldRouteAppLaunchToHostBrowser,
  type HostBrowserLike,
} from '../src/host-browser-routes.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import { createHubServer, type VmController } from '../src/server.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
import type { CdpBatchCommand, CdpTarget } from '../src/vm-driver.js';

interface MockHostBrowserHarness {
  browser: HostBrowserLike;
  startedCount: () => number;
  stoppedCount: () => number;
  frameSubscriberCount: () => number;
  getDownloadsDir: () => string;
  downloadsDirHistory: string[];
  dispatchedInputs: HostBrowserInputEvent[];
  cdpCommands: Array<{ method: string; params?: Record<string, unknown>; targetId?: string }>;
  cdpBatches: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string }>;
  emitFrame: (jpegBytes?: Buffer, width?: number, height?: number) => HostBrowserFrameEvent;
  serpOrganicLinks: Map<string, string[]>;
}

function createMockHostBrowser(options?: { available?: boolean }): MockHostBrowserHarness {
  const available = options?.available ?? true;
  const serpOrganicLinks = new Map<string, string[]>();
  let running = false;
  let startCount = 0;
  let stopCount = 0;
  let tabSeq = 0;
  let frameSeq = 0;
  let activeTabId: string | null = null;
  let downloadsDir = '/tmp/initial-downloads';
  const downloadsDirHistory: string[] = [];
  let viewport: HostBrowserViewport = { width: 1280, height: 800, dpr: 1 };
  const tabs = new Map<string, HostBrowserTabItem>();
  const frameSubs = new Set<(frame: HostBrowserFrameEvent) => void>();
  const stateSubs = new Set<(state: HostBrowserStateEvent) => void>();
  const dispatchedInputs: HostBrowserInputEvent[] = [];
  const cdpCommands: Array<{ method: string; params?: Record<string, unknown>; targetId?: string }> =
    [];
  const cdpBatches: Array<{ commands: readonly CdpBatchCommand[]; targetId?: string }> = [];

  const emitState = () => {
    const ev: HostBrowserStateEvent = {
      type: 'state',
      backend: 'host-cdp',
      running,
      tabs: Array.from(tabs.values()),
      activeTabId: running ? activeTabId : null,
      viewport: { ...viewport },
    };
    for (const cb of stateSubs) cb(ev);
  };

  const ensureStarted = async () => {
    if (!available) throw new Error('Host browser unavailable');
    if (running) return;
    running = true;
    startCount += 1;
    if (tabs.size === 0) {
      const id = `tab-${++tabSeq}`;
      tabs.set(id, {
        id,
        appId: `host-browser-${id}`,
        targetId: id,
        title: 'Blank',
        url: 'about:blank',
        canGoBack: false,
        canGoForward: false,
      });
      activeTabId = id;
    }
    emitState();
  };

  const browser: HostBrowserLike = {
    isAvailable: () => available,
    isRunning: () => running,
    getStatus: () => ({
      ok: true,
      backend: 'host-cdp',
      available,
      running,
      activeTabId: running ? activeTabId : null,
      tabCount: running ? tabs.size : 0,
      viewport: { ...viewport },
      binary: available ? { name: 'Mock Chrome', kind: 'chrome', path: '/mock/chrome' } : null,
      pid: running ? 4242 : null,
      debugPort: running ? 9222 : null,
    }),
    ensureStarted,
    stop: async () => {
      stopCount += 1;
      running = false;
      tabs.clear();
      activeTabId = null;
      emitState();
    },
    setDownloadsDir: async (dir: string) => {
      downloadsDir = dir;
      downloadsDirHistory.push(dir);
    },
    listTabs: async () => ({
      ok: true,
      backend: 'host-cdp',
      activeTabId: running ? activeTabId : null,
      tabs: running ? Array.from(tabs.values()) : [],
    }),
    newTab: async (url?: string, options?: { background?: boolean }) => {
      let targetUrl = 'about:blank';
      if (url && url.trim()) {
        const checked = validateHostBrowserNavigationUrl(url);
        if (!checked.ok) {
          return {
            ok: false,
            backend: 'host-cdp',
            activeTabId,
            tabs: Array.from(tabs.values()),
            error: checked.error,
          };
        }
        targetUrl = checked.url;
      }
      const wasRunning = running;
      await ensureStarted();
      let tab: HostBrowserTabItem;
      if (!wasRunning && tabs.size === 1) {
        const existing = Array.from(tabs.values())[0]!;
        existing.url = targetUrl;
        existing.title = targetUrl === 'about:blank' ? 'New Tab' : targetUrl;
        existing.snapshotSeq = 1;
        tab = existing;
      } else {
        const id = `tab-${++tabSeq}`;
        tab = {
          id,
          appId: `host-browser-${id}`,
          targetId: id,
          title: targetUrl === 'about:blank' ? 'New Tab' : targetUrl,
          url: targetUrl,
          canGoBack: false,
          canGoForward: false,
          snapshotSeq: 1,
        };
        tabs.set(id, tab);
      }
      if (!options?.background || !activeTabId) {
        activeTabId = tab.id;
      }
      emitState();
      return {
        ok: true,
        backend: 'host-cdp',
        tab,
        activeTabId,
        tabs: Array.from(tabs.values()),
      };
    },
    getTabSnapshot: async (targetId: string) => {
      if (!running || !tabs.has(targetId)) return null;
      return {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        seq: tabs.get(targetId)?.snapshotSeq ?? 1,
      };
    },
    activateTab: async (targetId: string) => {
      if (!running || !tabs.has(targetId)) {
        return {
          ok: false,
          backend: 'host-cdp',
          activeTabId,
          tabs: Array.from(tabs.values()),
          error: `Tab ${targetId} not found`,
        };
      }
      activeTabId = targetId;
      emitState();
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId,
        tabs: Array.from(tabs.values()),
      };
    },
    closeTab: async (targetId: string) => {
      if (!running) {
        return { ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] };
      }
      tabs.delete(targetId);
      if (tabs.size === 0) {
        running = false;
        activeTabId = null;
      } else if (activeTabId === targetId) {
        activeTabId = tabs.keys().next().value ?? null;
      }
      emitState();
      return {
        ok: true,
        backend: 'host-cdp',
        activeTabId,
        tabs: Array.from(tabs.values()),
      };
    },
    navigate: async (targetId: string, url: string) => {
      const checked = validateHostBrowserNavigationUrl(url);
      if (!checked.ok) {
        return { ok: false, backend: 'host-cdp', tabId: targetId, error: checked.error };
      }
      const tid = targetId && tabs.has(targetId) ? targetId : activeTabId;
      if (!running || !tid || !tabs.has(tid)) {
        return { ok: false, backend: 'host-cdp', tabId: targetId, error: 'Tab not found' };
      }
      const tab = tabs.get(tid)!;
      tab.url = checked.url;
      tab.title = `Title: ${checked.url}`;
      tab.canGoBack = true;
      emitState();
      return { ok: true, backend: 'host-cdp', tabId: tid, url: checked.url };
    },
    history: async (targetId: string, action: 'back' | 'forward' | 'reload' | 'stop') => {
      const tid = targetId && tabs.has(targetId) ? targetId : activeTabId;
      if (!running || !tid || !tabs.has(tid)) {
        return { ok: false, backend: 'host-cdp', action, error: 'Tab not found' };
      }
      emitState();
      return { ok: true, backend: 'host-cdp', action };
    },
    inspectContext: async (_targetId: string, x: number, y: number) => ({
      ok: true,
      linkUrl: x > 100 ? 'https://example.com/link' : undefined,
      selectionText: y > 50 ? 'selected text' : undefined,
      isEditable: false,
    }),
    resizeViewport: async (width: number, height: number, dpr?: number) => {
      viewport = {
        width: Math.round(width),
        height: Math.round(height),
        dpr: typeof dpr === 'number' ? Math.max(1, Math.min(2, dpr)) : viewport.dpr,
      };
      emitState();
      return { ...viewport };
    },
    closeAll: async () => {
      await browser.stop();
      return { ok: true, backend: 'host-cdp', activeTabId: null, tabs: [] };
    },
    captureScreenshot: async (targetId?: string, opts?: { format?: 'png' | 'jpeg' }) => {
      await ensureStarted();
      const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
      return {
        ok: true,
        targetId: targetId ?? activeTabId,
        format: opts?.format ?? 'png',
        data: buf.toString('base64'),
        buffer: buf,
        width: viewport.width,
        height: viewport.height,
      };
    },
    subscribeFrames: (cb) => {
      frameSubs.add(cb);
      return () => {
        frameSubs.delete(cb);
      };
    },
    subscribeState: (cb) => {
      stateSubs.add(cb);
      return () => {
        stateSubs.delete(cb);
      };
    },
    dispatchInput: async (ev) => {
      if (!running) return { ok: false, error: 'Not running' };
      dispatchedInputs.push(ev);
      return { ok: true };
    },
    cdpTargets: async (): Promise<CdpTarget[]> => {
      if (!running) return [];
      return Array.from(tabs.values()).map((t) => ({
        targetId: t.targetId,
        type: 'page',
        title: t.title,
        url: t.url,
        attached: true,
        tabId: t.id,
        appId: t.appId,
      }));
    },
    cdpCommand: async <T = unknown>(
      method: string,
      params?: Record<string, unknown>,
      targetId?: string,
    ) => {
      await ensureStarted();
      cdpCommands.push({ method, params, targetId });
      const resolvedTid = targetId ?? activeTabId ?? 'tab-1';
      if (method === 'Page.getFrameTree') {
        return {
          ok: true,
          targetId: resolvedTid,
          result: { frameTree: { frame: { id: 'frame-1' } } } as T,
        };
      }
      if (method === 'Page.createIsolatedWorld') {
        return {
          ok: true,
          targetId: resolvedTid,
          result: { executionContextId: 11 } as T,
        };
      }
      if (method === 'Page.captureScreenshot') {
        const fakeImg = Buffer.from('HOST_BROWSER_SHOT_BYTES');
        return {
          ok: true,
          targetId: resolvedTid,
          result: { data: fakeImg.toString('base64') } as T,
        };
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('sensitiveRects')) {
          return {
            ok: true,
            targetId: resolvedTid,
            result: {
              result: {
                value: {
                  width: viewport.width,
                  height: viewport.height,
                  dpr: viewport.dpr,
                  sensitiveRects: [],
                },
              },
            } as T,
          };
        }
        if (expr.includes('scrollIntoView')) {
          return {
            ok: true,
            targetId: resolvedTid,
            result: {
              result: {
                value: {
                  x: 320,
                  y: 180,
                  inViewport: true,
                  hitMatches: true,
                  viewport: { width: viewport.width, height: viewport.height },
                },
              },
            } as T,
          };
        }
        if (expr.includes('window.__hi0Refs')) {
          return {
            ok: true,
            targetId: resolvedTid,
            result: {
              result: {
                value: {
                  url: 'https://example.com/',
                  title: 'Host Browser Example',
                  viewport: { width: viewport.width, height: viewport.height },
                  nodes: [
                    {
                      tag: 'button',
                      role: 'button',
                      name: 'Search',
                      text: 'Search',
                      inViewport: true,
                      x: 320,
                      y: 180,
                      width: 80,
                      height: 32,
                    },
                  ],
                },
              },
            } as T,
          };
        }
        if (expr.includes('topItems')) {
          const tab = tabs.get(resolvedTid);
          const tabUrl = tab?.url ?? 'https://example.com/';
          const organicLinks = serpOrganicLinks.get(tabUrl);
          return {
            ok: true,
            targetId: resolvedTid,
            result: {
              result: {
                value: {
                  readyState: 'complete',
                  url: tabUrl,
                  title: `Summary Title: ${tabUrl}`,
                  headings: [`Heading for ${tabUrl}`],
                  topItems: [`Top story on ${tabUrl}`],
                  textPreview: `Body digest for ${tabUrl}`,
                  ...(organicLinks ? { organicLinks } : {}),
                },
              },
            } as T,
          };
        }
        return {
          ok: true,
          targetId: resolvedTid,
          result: {
            result: {
              value: {
                url: 'https://example.com/',
                title: 'Host Browser Example',
                width: viewport.width,
                height: viewport.height,
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: resolvedTid, result: {} as T };
    },
    cdpBatch: async (commands: readonly CdpBatchCommand[], targetId?: string) => {
      await ensureStarted();
      cdpBatches.push({ commands: [...commands], targetId });
      return {
        ok: true,
        targetId: targetId ?? activeTabId ?? 'tab-1',
        results: commands.map(() => ({})),
      };
    },
  };

  const emitFrame = (
    jpegBytes: Buffer = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x01, 0x02, 0xff, 0xd9]),
    width = viewport.width,
    height = viewport.height,
  ): HostBrowserFrameEvent => {
    const seq = ++frameSeq;
    const packet = encodeHostBrowserFrame(width, height, seq, jpegBytes);
    const ev: HostBrowserFrameEvent = {
      targetId: activeTabId ?? 'tab-1',
      width,
      height,
      seq,
      jpeg: jpegBytes,
      packet,
      timestamp: Date.now(),
    };
    for (const cb of frameSubs) cb(ev);
    return ev;
  };

  return {
    browser,
    startedCount: () => startCount,
    stoppedCount: () => stopCount,
    frameSubscriberCount: () => frameSubs.size,
    getDownloadsDir: () => downloadsDir,
    downloadsDirHistory,
    dispatchedInputs,
    cdpCommands,
    cdpBatches,
    emitFrame,
    serpOrganicLinks,
  };
}

function makeStubVm(overrides?: Partial<VmController> & Record<string, unknown>): VmController {
  return {
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [
        { id: 'chromium', title: 'Chromium', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
        { id: 'libreoffice', title: 'LibreOffice', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
      ],
    }),
    ensureRunning: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    launchApp: async (app: string) => ({ ok: true, app }),
    reset: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    ...overrides,
  };
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: { isBinary: boolean; data: Buffer; json?: Record<string, unknown> }) => boolean,
  timeoutMs = 3_000,
): Promise<{ isBinary: boolean; data: Buffer; json?: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS message after ${timeoutMs}ms`));
    }, timeoutMs);

    const onMsg = (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const data = Buffer.isBuffer(raw)
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw)
          : Buffer.from(raw);
      let json: Record<string, unknown> | undefined;
      if (!isBinary) {
        try {
          json = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        } catch {
          json = undefined;
        }
      }
      const entry = { isBinary, data, json };
      if (predicate(entry)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(entry);
      }
    };
    ws.on('message', onMsg);
  });
}

function expectWsUpgradeRejected(
  url: string,
  headers?: Record<string, string>,
): Promise<{ rejected: boolean; statusCode?: number; closeCode?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    let done = false;
    const finish = (res: { rejected: boolean; statusCode?: number; closeCode?: number }) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    ws.once('unexpected-response', (_req, res) => {
      finish({ rejected: true, statusCode: res.statusCode });
      ws.terminate();
    });
    ws.once('close', (code) => {
      finish({ rejected: code === 1008 || code === 1006, closeCode: code });
    });
    ws.once('error', () => {
      finish({ rejected: true });
    });
    ws.once('open', () => {
      // Wait briefly in case server closes immediately with 1008 after upgrade
      setTimeout(() => {
        if (!done) {
          finish({ rejected: false });
          ws.close();
        }
      }, 150);
    });
  });
}

test('normalizeHostBrowserUserUrl and shouldRouteAppLaunchToHostBrowser enforce scheme and container boundaries', () => {
  assert.deepEqual(normalizeHostBrowserUserUrl('about:blank'), { ok: true, url: 'about:blank' });
  assert.deepEqual(normalizeHostBrowserUserUrl('example.com/docs'), {
    ok: true,
    url: 'https://example.com/docs',
  });
  assert.deepEqual(normalizeHostBrowserUserUrl('https://hi0.ai/path?q=1'), {
    ok: true,
    url: 'https://hi0.ai/path?q=1',
  });

  for (const bad of [
    'file:///etc/hosts',
    'chrome://settings',
    'chrome-extension://abcdef',
    'devtools://devtools/bundled/inspector.html',
    'view-source:https://example.com',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'https://user:pass@example.com/',
    'https://example.com/\nEvil',
  ]) {
    const res = normalizeHostBrowserUserUrl(bad);
    assert.equal(res.ok, false, `Expected ${bad} to be rejected`);
  }

  // Browser launches route to host browser
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('chromium'), { route: true });
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('Chromium', ['https://example.com']), {
    route: true,
    url: 'https://example.com/',
  });
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('https://example.org/news'), {
    route: true,
    url: 'https://example.org/news',
  });

  // Container apps, local files, canvas, and loopback dev URLs stay in container
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('libreoffice'), { route: false });
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('canvas'), { route: false });
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('file:///workspace/out/report.html'), {
    route: false,
  });
  assert.deepEqual(
    shouldRouteAppLaunchToHostBrowser('chromium', ['file:///workspace/out/report.html']),
    { route: false },
  );
  assert.deepEqual(
    shouldRouteAppLaunchToHostBrowser('chromium', ['http://127.0.0.1:48081/apps/canvas']),
    { route: false },
  );
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('http://demo.hi0.localhost:1108/'), {
    route: false,
  });
  assert.deepEqual(shouldRouteAppLaunchToHostBrowser('http://localhost:3000/'), {
    route: false,
  });
});

test('Hub /api/browser/* and /api/apps/launch wire host-cdp lazily, start shared egress browserPort, and fall back to container-wayland', async () => {
  const mock = createMockHostBrowser({ available: true });
  const containerLaunches: Array<{ app: string; args?: string[] }> = [];
  const vm = makeStubVm({
    launchApp: async (app: string, args?: string[]) => {
      containerLaunches.push({ app, args });
      return { ok: true, app };
    },
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    vm,
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. HostEgressProxy starts BOTH main listener and browserPort listener on startup
    const proxyRes = await fetch(`${hub.url}/api/system/egress/proxy`, { headers: authHeaders });
    assert.equal(proxyRes.status, 200);
    const proxyJson = (await proxyRes.json()) as {
      ok: boolean;
      proxy: { running: boolean; port: number | null; browserRunning: boolean; browserPort: number | null };
    };
    assert.equal(proxyJson.ok, true);
    assert.equal(proxyJson.proxy.running, true);
    assert.ok((proxyJson.proxy.port ?? 0) > 0);
    assert.equal(proxyJson.proxy.browserRunning, true);
    assert.ok((proxyJson.proxy.browserPort ?? 0) > 0);
    assert.notEqual(proxyJson.proxy.port, proxyJson.proxy.browserPort);

    // 2. Lazy-start invariant: status & tabs read do NOT start browser
    const statusIdle = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      ok: boolean;
      backend: string;
      available: boolean;
      running: boolean;
      activeTabId: string | null;
      tabCount: number;
      viewport: { width: number; height: number; dpr: number };
    };
    assert.equal(statusIdle.ok, true);
    assert.equal(statusIdle.backend, 'host-cdp');
    assert.equal(statusIdle.available, true);
    assert.equal(statusIdle.running, false);
    assert.equal(statusIdle.tabCount, 0);
    assert.equal(mock.startedCount(), 0);

    const tabsIdle = (
      await (await fetch(`${hub.url}/api/browser/tabs`, { headers: authHeaders })).json()
    ) as {
      ok: boolean;
      backend: string;
      tabs: HostBrowserTabItem[];
    };
    assert.equal(tabsIdle.ok, true);
    assert.equal(tabsIdle.backend, 'host-cdp');
    assert.equal(tabsIdle.tabs.length, 0);
    assert.equal(mock.startedCount(), 0);

    // 3. Create tabs, navigate, history, activate, close, close-all
    const tab1Res = (await (
      await fetch(`${hub.url}/api/browser/tabs/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ url: 'example.com/start' }),
      })
    ).json()) as { ok: boolean; backend: string; tab?: HostBrowserTabItem; activeTabId: string; tabs: HostBrowserTabItem[] };
    assert.equal(tab1Res.ok, true);
    assert.equal(tab1Res.backend, 'host-cdp');
    assert.equal(tab1Res.tab?.url, 'https://example.com/start');
    assert.equal(mock.startedCount(), 1);

    // Disallowed URL schemes rejected with HTTP 400
    const badNav = await fetch(`${hub.url}/api/browser/tabs/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: tab1Res.activeTabId, url: 'file:///etc/hosts' }),
    });
    assert.equal(badNav.status, 400);

    const badNew = await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    assert.equal(badNew.status, 400);

    const goodNav = (await (
      await fetch(`${hub.url}/api/browser/tabs/navigate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: tab1Res.activeTabId, url: 'docs.example.org/guide' }),
      })
    ).json()) as { ok: boolean; url: string; tabs: HostBrowserTabItem[] };
    assert.equal(goodNav.ok, true);
    assert.equal(goodNav.url, 'https://docs.example.org/guide');
    assert.equal(goodNav.tabs.length, 1);

    const tab2Res = (await (
      await fetch(`${hub.url}/api/browser/tabs/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ url: 'https://hi0.ai' }),
      })
    ).json()) as { ok: boolean; activeTabId: string; tabs: HostBrowserTabItem[] };
    assert.equal(tab2Res.ok, true);
    assert.equal(tab2Res.tabs.length, 2);

    const actRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: tab1Res.activeTabId }),
      })
    ).json()) as { ok: boolean; activeTabId: string };
    assert.equal(actRes.ok, true);
    assert.equal(actRes.activeTabId, tab1Res.activeTabId);

    const histRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/history`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: tab1Res.activeTabId, action: 'reload' }),
      })
    ).json()) as { ok: boolean; action: string };
    assert.equal(histRes.ok, true);
    assert.equal(histRes.action, 'reload');

    const badHist = await fetch(`${hub.url}/api/browser/tabs/history`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: tab1Res.activeTabId, action: 'explode' }),
    });
    assert.equal(badHist.status, 400);

    // 4. POST /api/apps/launch routes chromium/public URLs to host browser, keeps container apps on VM
    const launchChrom = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'chromium', args: ['https://example.net/test'] }),
      })
    ).json()) as { ok: boolean; app: string; backend?: string; openedUrl?: string };
    assert.equal(launchChrom.ok, true);
    assert.equal(launchChrom.backend, 'host-cdp');
    assert.equal(launchChrom.openedUrl, 'https://example.net/test');
    assert.equal(containerLaunches.length, 0);

    const launchLinux = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'libreoffice' }),
      })
    ).json()) as { ok: boolean; app: string };
    assert.equal(launchLinux.ok, true);
    assert.equal(containerLaunches.length, 1);
    assert.equal(containerLaunches[0]?.app, 'libreoffice');

    const launchCanvas = (await (
      await fetch(`${hub.url}/api/apps/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ app: 'canvas' }),
      })
    ).json()) as { ok: boolean };
    assert.equal(launchCanvas.ok, true);
    assert.equal(containerLaunches.length, 2);

    const closeRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ id: tab2Res.activeTabId }),
      })
    ).json()) as { ok: boolean; tabs: HostBrowserTabItem[] };
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.tabs.length, 2);

    const closeAllRes = (await (
      await fetch(`${hub.url}/api/browser/close-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: '{}',
      })
    ).json()) as { ok: boolean; tabs: HostBrowserTabItem[] };
    assert.equal(closeAllRes.ok, true);
    assert.equal(closeAllRes.tabs.length, 0);
  } finally {
    await hub.close();
  }
  assert.ok(mock.stoppedCount() >= 1);

  // 5. D7: When hostBrowser is unavailable (null), container browser fallback is removed -> 503 HOST_BROWSER_UNAVAILABLE
  const fallbackVm = makeStubVm();
  const fallbackHub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    vm: fallbackVm,
    hostBrowser: null,
  });
  try {
    const fbAuth = { 'X-Hi0-Session-Token': fallbackHub.sessionToken };
    const st = (
      await (await fetch(`${fallbackHub.url}/api/browser/status`, { headers: fbAuth })).json()
    ) as {
      ok: boolean;
      backend: string;
      available: boolean;
      unavailableReason?: string;
    };
    assert.equal(st.ok, true);
    assert.equal(st.backend, 'host-cdp');
    assert.equal(st.available, false);
    assert.equal(st.unavailableReason, 'disabled');

    const tabsRes = await fetch(`${fallbackHub.url}/api/browser/tabs`, { headers: fbAuth });
    assert.equal(tabsRes.status, 503);
    const tabs = (await tabsRes.json()) as {
      ok: boolean;
      code?: string;
      backend: string;
    };
    assert.equal(tabs.ok, false);
    assert.equal(tabs.code, 'HOST_BROWSER_UNAVAILABLE');
    assert.equal(tabs.backend, 'host-cdp');
  } finally {
    await fallbackHub.close();
  }
});

test('/ws/host-browser enforces origin/host auth, streams binary JPEG frames, and gates input strictly on AGENT_CONTROL vs HUMAN_TAKEOVER', async () => {
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const wsBase = `ws://127.0.0.1:${hub.port}/ws/host-browser`;
    const sessionQs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;

    // 1. Auth checks: reject cross-origin, wrong localhost port, null origin, bad host, and spoofed shadow clientId
    const evilOrigin = await expectWsUpgradeRejected(`${wsBase}?${sessionQs}`, { Origin: 'https://evil.example' });
    assert.equal(evilOrigin.rejected, true);
    assert.equal(evilOrigin.statusCode, 403);

    const wrongPortOrigin = await expectWsUpgradeRejected(`${wsBase}?${sessionQs}`, {
      Origin: `http://127.0.0.1:${hub.port === 19999 ? 19998 : 19999}`,
    });
    assert.equal(wrongPortOrigin.rejected, true);
    assert.equal(wrongPortOrigin.statusCode, 403);

    const nullOrigin = await expectWsUpgradeRejected(`${wsBase}?${sessionQs}`, { Origin: 'null' });
    assert.equal(nullOrigin.rejected, true);
    assert.equal(nullOrigin.statusCode, 403);

    const badHost = await expectWsUpgradeRejected(`${wsBase}?${sessionQs}`, {
      Host: 'evil.example:80',
      Origin: `http://127.0.0.1:${hub.port}`,
    });
    assert.equal(badHost.rejected, true);
    assert.equal(badHost.statusCode, 403);

    const spoofedShadow = await expectWsUpgradeRejected(
      `${wsBase}?clientId=__hi0_shadow__&${sessionQs}`,
      { Origin: `http://127.0.0.1:${hub.port}` },
    );
    assert.equal(spoofedShadow.rejected, true);
    assert.equal(spoofedShadow.closeCode, 1008);

    // 2. Open a tab so browser is running
    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'https://example.com' }),
    });

    // 3. Connect authorized console-1 client and verify initial state JSON + binary frame streaming
    const ws1 = new WebSocket(`${wsBase}?clientId=console-1&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const initStatePromise = waitForWsMessage(ws1, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', resolve);
      ws1.once('error', reject);
    });
    const initState = await initStatePromise;
    assert.equal(initState.json?.backend, 'host-cdp');
    assert.equal(initState.json?.running, true);
    assert.equal(mock.frameSubscriberCount(), 1);

    const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xff, 0xd9]);
    const framePromise = waitForWsMessage(ws1, (m) => m.isBinary);
    mock.emitFrame(sampleJpeg, 1280, 800);
    const frameMsg = await framePromise;
    const decoded = decodeHostBrowserFrame(frameMsg.data);
    assert.ok(decoded);
    assert.equal(decoded.width, 1280);
    assert.equal(decoded.height, 800);
    assert.equal(decoded.seq, 1);
    assert.deepEqual(decoded.jpeg, sampleJpeg);

    // 4. Late-joining second viewer immediately receives cached last binary frame
    const ws2 = new WebSocket(`${wsBase}?clientId=console-2&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const cachedFramePromise = waitForWsMessage(ws2, (m) => m.isBinary);
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', resolve);
      ws2.once('error', reject);
    });
    const cachedFrame = await cachedFramePromise;
    const decodedCached = decodeHostBrowserFrame(cachedFrame.data);
    assert.ok(decodedCached);
    assert.deepEqual(decodedCached.jpeg, sampleJpeg);

    // 5. AGENT_CONTROL gating: mouse, wheel, key MUST be blocked; narrow (<1024px) resizes from read-only viewers
    //    MUST be rejected while aspect-matched desktop resizes (>=1024px, height clamped [640, 1800]) succeed!
    ws1.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 100, y: 120, button: 'left', clickCount: 1 }));
    ws1.send(JSON.stringify({ type: 'wheel', x: 100, y: 120, deltaX: 0, deltaY: 120 }));
    ws1.send(JSON.stringify({ type: 'key', eventType: 'keyDown', key: 'a', code: 'KeyA', text: 'a' }));
    ws1.send(JSON.stringify({ type: 'resize', width: 50, height: 50, dpr: 1 }));
    ws1.send(JSON.stringify({ type: 'resize', width: 900, height: 600, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.dispatchedInputs.length, 0, 'All human input must be blocked during AGENT_CONTROL');
    assert.equal(mock.browser.getStatus().viewport.width, 1280, 'Narrow (<1024px) resize must be rejected during AGENT_CONTROL');

    ws1.send(JSON.stringify({ type: 'resize', width: 1024, height: 1071, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.browser.getStatus().viewport.width, 1024, 'Desktop-width (>=1024px) resize must succeed during AGENT_CONTROL');
    assert.equal(mock.browser.getStatus().viewport.height, 1071);
    assert.equal(mock.browser.getStatus().viewport.dpr, 2);

    // 6. HUMAN_TAKEOVER by console-1: console-1 input + resize flow, console-2 input AND resize remain blocked!
    hub.arbiter.takeover('console-1', { locked: true });

    ws2.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 10, y: 10, button: 'left' }));
    ws2.send(JSON.stringify({ type: 'resize', width: 640, height: 480, dpr: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.dispatchedInputs.length, 0, 'Non-controller client input must remain blocked during exclusive takeover');
    assert.equal(mock.browser.getStatus().viewport.width, 1024, 'Non-controller client resize must remain blocked during exclusive takeover');

    ws1.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 240, y: 180, button: 'left', clickCount: 1, modifiers: 8 }));
    ws1.send(JSON.stringify({ type: 'wheel', x: 240, y: 180, deltaX: 0, deltaY: 240 }));
    ws1.send(JSON.stringify({ type: 'key', eventType: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }));
    ws1.send(JSON.stringify({ type: 'resize', width: 880, height: 640, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(mock.dispatchedInputs.length, 3);
    assert.equal(mock.dispatchedInputs[0]?.type, 'mouse');
    assert.equal(mock.dispatchedInputs[1]?.type, 'wheel');
    assert.equal(mock.dispatchedInputs[2]?.type, 'key');
    assert.equal(mock.browser.getStatus().viewport.width, 880);
    assert.equal(mock.browser.getStatus().viewport.height, 640);

    // 7. Handback back to AGENT_CONTROL: input immediately blocked again while resize still works, and Agent CDP click broadcasts cursor!
    hub.arbiter.handback('console-1');
    ws1.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 50, y: 50, button: 'left' }));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.dispatchedInputs.length, 3, 'Input must be blocked again after handback to AGENT_CONTROL');

    // Trigger Agent ui_observe + ui_act click via internal Code Mode RPC runner and verify cursor broadcast over /ws/host-browser
    const obsRes = (await hub.runMcpTool(
      'ui_observe',
      { app: 'chromium' },
      { trustedInternalAdmin: true },
    )) as { ok: boolean; data?: { nodes?: Array<{ ref: string }> } };
    assert.equal(obsRes.ok, true);
    const ref = obsRes.data?.nodes?.[0]?.ref;
    assert.ok(ref);

    const cursorPromise = waitForWsMessage(ws1, (m) => !m.isBinary && m.json?.type === 'cursor');
    const actRes = (await hub.runMcpTool(
      'ui_act',
      { action: 'click', ref },
      { trustedInternalAdmin: true },
    )) as { ok: boolean };
    assert.equal(actRes.ok, true);
    const cursorMsg = await cursorPromise;
    assert.equal(cursorMsg.json?.x, 320);
    assert.equal(cursorMsg.json?.y, 180);

    // 8. Disconnect all clients -> frame subscription unsubscribes (0 idle streaming overhead)
    ws1.close();
    ws2.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.frameSubscriberCount(), 0);
  } finally {
    await hub.close();
  }
});

test('mcp-runtime routes default CDP to HostBrowser, keeps explicit cdpPort on container VM, and captures host browser screenshots', async () => {
  const mock = createMockHostBrowser({ available: true });
  const containerCdpCalls: Array<{ op: string; method?: string; cdpPort?: number }> = [];
  let shadowShotCalls = 0;
  let waylandWindows: Array<{
    key: string;
    conn: number;
    surface: number;
    appId: string;
    title: string;
    x: number;
    y: number;
    width: number;
    height: number;
    z: number;
    focused: boolean;
    maximized: boolean;
    minimized: boolean;
  }> = [];

  const vm: McpVmController = {
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [
        { id: 'chromium', title: 'Chromium', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
        { id: 'libreoffice', title: 'LibreOffice', kind: 'builtin', installed: true, preinstalled: true, running: false, pid: null },
      ],
    }),
    ensureRunning: async () => {
      throw new Error('unused');
    },
    launchApp: async (app: string) => ({ ok: true, app }),
    reset: async () => {
      throw new Error('unused');
    },
    cdpTargets: async (cdpPort?: number) => {
      containerCdpCalls.push({ op: 'targets', cdpPort });
      if (cdpPort === 9223) {
        return [{ targetId: 'vscode-1', type: 'page', title: 'VS Code', url: 'vscode://workspace' }];
      }
      return [];
    },
    cdpCommand: async <T = unknown>(method: string, _params?: Record<string, unknown>, targetId?: string, cdpPort?: number) => {
      containerCdpCalls.push({ op: 'command', method, cdpPort });
      if (method === 'Page.getFrameTree') {
        return { ok: true, targetId: targetId ?? 'vscode-1', result: { frameTree: { frame: { id: 'f-vc' } } } as T };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { ok: true, targetId: targetId ?? 'vscode-1', result: { executionContextId: 99 } as T };
      }
      if (method === 'Runtime.evaluate') {
        return {
          ok: true,
          targetId: targetId ?? 'vscode-1',
          result: {
            result: {
              value: {
                url: 'vscode://workspace',
                title: 'VS Code',
                viewport: { width: 1200, height: 800 },
                nodes: [],
              },
            },
          } as T,
        };
      }
      return { ok: true, targetId: targetId ?? 'vscode-1', result: {} as T };
    },
    cdpBatch: async (commands: readonly CdpBatchCommand[], targetId?: string, cdpPort?: number) => {
      containerCdpCalls.push({ op: 'batch', cdpPort });
      return { ok: true, targetId: targetId ?? 'vscode-1', results: commands.map(() => ({})) };
    },
  };

  const fakeShadow = {
    ensureConnected: async () => undefined,
    windows: () => waylandWindows,
    findWindow: (q: { windowId?: string; app?: string }) =>
      waylandWindows.find(
        (w) =>
          (q.windowId && w.key === q.windowId) ||
          (q.app && w.appId.toLowerCase().includes(q.app.toLowerCase())),
      ),
    windowAction: async (q: { windowId?: string; app?: string }) =>
      waylandWindows.find((w) => w.key === q.windowId) ?? waylandWindows[0],
    screenshotPng: async () => {
      shadowShotCalls += 1;
      return { png: Buffer.from('SHADOW_PNG'), width: 1280, height: 800 };
    },
    screenshotImage: async () => {
      shadowShotCalls += 1;
      return { data: Buffer.from('SHADOW_JPEG'), mimeType: 'image/jpeg' as const, width: 1280, height: 800 };
    },
    getViewport: () => ({ width: 1280, height: 800 }),
    disconnect: () => undefined,
  } as unknown as ShadowCompositor;

  const routes = createHostBrowserRouteController({
    hostBrowser: mock.browser,
    canForwardInput: () => false,
    shadowClientId: '__hi0_shadow__',
    isValidShadowAuthToken: () => false,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  const arbiter = new InputArbiter();
  const runtime = createMcpRuntime({
    arbiter,
    vm,
    shadow: fakeShadow,
    hostBrowser: routes.getRuntimeBridge(),
  });

  try {
    // 1. app_launch('chromium', ['https://example.com']) launches in HostBrowser without waiting on Wayland
    const launchRes = await runtime.executeTool('app_launch', {
      app: 'chromium',
      args: ['https://example.com'],
    });
    assert.equal(launchRes.ok, true);
    assert.equal((launchRes.data as { backend?: string })?.backend, 'host-cdp');
    assert.equal(mock.startedCount(), 1);

    // 2. Default CDP (no cdpPort) routes to HostBrowser
    const obsHost = await runtime.executeTool('ui_observe', { app: 'chromium' });
    assert.equal(obsHost.ok, true);
    assert.equal((obsHost.data as { title?: string })?.title, 'Host Browser Example');
    assert.ok(mock.cdpCommands.some((c) => c.method === 'Runtime.evaluate'));

    // 3. Explicit non-default cdpPort=9223 MUST keep routing to container VM (Electron / VS Code)!
    const beforeHostCmds = mock.cdpCommands.length;
    const obsElectron = await runtime.executeTool('ui_observe', { cdpPort: 9223 });
    assert.equal(obsElectron.ok, true);
    assert.equal((obsElectron.data as { title?: string })?.title, 'VS Code');
    assert.equal(mock.cdpCommands.length, beforeHostCmds, 'Explicit cdpPort must NOT hit HostBrowser');
    assert.ok(containerCdpCalls.some((c) => c.op === 'command' && c.cdpPort === 9223));

    const listElectron = await runtime.executeTool('app_window', { action: 'list', cdpPort: 9223 });
    assert.equal(listElectron.ok, true);
    assert.equal(
      (listElectron.data as { targets?: CdpTarget[] })?.targets?.[0]?.targetId,
      'vscode-1',
    );

    // 4. app_window(navigate) to file:///workspace/x.html is blocked on HostBrowser,
    //    and bridge cdpCommand/cdpBatch reject chrome://, Target.createTarget, Fetch.disable, Browser.setDownloadBehavior!
    const badFileNav = await runtime.executeTool('app_window', {
      action: 'navigate',
      url: 'file:///workspace/secret.html',
    });
    assert.equal(badFileNav.ok, false);
    assert.equal(badFileNav.error?.code, 'ACTION_BLOCKED');

    const bridge = routes.getRuntimeBridge();
    assert.equal((await bridge.cdpCommand('Page.navigate', { url: 'chrome://version' })).ok, false);
    assert.equal((await bridge.cdpCommand('Target.createTarget', { url: 'chrome://version' })).ok, false);
    assert.equal((await bridge.cdpCommand('Fetch.disable', {})).ok, false);
    assert.equal(
      (await bridge.cdpCommand('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/evil' })).ok,
      false,
    );
    assert.equal(
      (await bridge.cdpBatch([{ method: 'Fetch.disable' }])).ok,
      false,
    );

    // 5. ui_screenshot(scope='desktop') and ui_screenshot(scope='window', app='chromium') capture HostBrowser while browsing!
    const desktopShotHost = await runtime.executeTool('ui_screenshot', { scope: 'desktop' });
    assert.equal(desktopShotHost.ok, true);
    assert.equal((desktopShotHost.data as { scope?: string })?.scope, 'cdp');
    assert.equal(
      Buffer.from(String((desktopShotHost.data as { dataBase64?: string })?.dataBase64), 'base64').toString('utf8'),
      'HOST_BROWSER_SHOT_BYTES',
    );
    assert.equal(shadowShotCalls, 0);

    const winShotHost = await runtime.executeTool('ui_screenshot', {
      scope: 'window',
      app: 'chromium',
    });
    assert.equal(winShotHost.ok, true);
    assert.equal((winShotHost.data as { scope?: string })?.scope, 'cdp');
    assert.equal(shadowShotCalls, 0);

    // 6. Once Agent launches a Wayland app (LibreOffice), scope='desktop' switches back to Wayland ShadowCompositor!
    waylandWindows = [
      {
        key: 'c1:s1',
        conn: 1,
        surface: 1,
        appId: 'libreoffice-writer',
        title: 'Untitled 1',
        x: 40,
        y: 40,
        width: 900,
        height: 600,
        z: 1,
        focused: true,
        maximized: false,
        minimized: false,
      },
    ];
    const launchLo = await runtime.executeTool('app_launch', { app: 'libreoffice' });
    assert.equal(launchLo.ok, true);

    const desktopShotWayland = await runtime.executeTool('ui_screenshot', { scope: 'desktop' });
    assert.equal(desktopShotWayland.ok, true);
    assert.equal((desktopShotWayland.data as { scope?: string })?.scope, 'desktop');
    assert.equal(shadowShotCalls, 1);
  } finally {
    runtime.close();
    await routes.close();
  }
});

test('Live Hub + real HostBrowserManager integration (isolated port:0, lazy start, /ws/host-browser JPEG stream, file:// blocked, clean teardown)', async (t) => {
  const detected = detectHostBrowser();
  if (!detected) {
    t.skip('No Chromium-family browser binary detected on this host');
    return;
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-hub-host-browser-e2e-'));
  const baseDataDir = join(tmpRoot, 'data');
  const workspaceDir = join(tmpRoot, 'workspace');
  mkdirSync(join(workspaceDir, 'downloads'), { recursive: true });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    workspaceDir,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    // 1. Idle status reports host-cdp available but NOT running (0 MB idle)
    const statusBefore = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      ok: boolean;
      backend: string;
      available: boolean;
      running: boolean;
      tabCount: number;
    };
    assert.equal(statusBefore.ok, true);
    assert.equal(statusBefore.backend, 'host-cdp');
    assert.equal(statusBefore.available, true);
    assert.equal(statusBefore.running, false);
    assert.equal(statusBefore.tabCount, 0);

    // 2. Connect /ws/host-browser before opening a tab
    const ws = new WebSocket(
      `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=e2e-viewer&sessionToken=${encodeURIComponent(hub.sessionToken)}`,
      {
        headers: { Origin: `http://127.0.0.1:${hub.port}` },
      },
    );
    const initStateP = waitForWsMessage(ws, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const initState = await initStateP;
    assert.equal(initState.json?.running, false);

    // 3. Open about:blank tab -> lazy-starts real headless Chrome + delivers real JPEG binary frame
    const frameP = waitForWsMessage(ws, (m) => m.isBinary, 25_000);
    const newTabRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/new`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ url: 'about:blank' }),
      })
    ).json()) as { ok: boolean; activeTabId: string; tabs: HostBrowserTabItem[] };
    assert.equal(newTabRes.ok, true);
    assert.ok(newTabRes.activeTabId);
    assert.equal(newTabRes.tabs.length, 1);

    // Trigger a DOM paint via MCP ui_observe or resize to guarantee screencast emits a frame on about:blank
    hub.arbiter.takeover('e2e-viewer', { locked: true });
    ws.send(JSON.stringify({ type: 'resize', width: 800, height: 600, dpr: 1 }));
    const frameMsg = await frameP;
    const decoded = decodeHostBrowserFrame(frameMsg.data);
    assert.ok(decoded, 'Expected valid H+0x01 binary frame header');
    assert.equal(decoded.jpeg[0], 0xff);
    assert.equal(decoded.jpeg[1], 0xd8);

    // 4. Reject file:///etc/hosts navigation at REST layer
    const fileRes = await fetch(`${hub.url}/api/browser/tabs/navigate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ id: newTabRes.activeTabId, url: 'file:///etc/hosts' }),
    });
    assert.equal(fileRes.status, 400);

    // 5. Close all tabs cleanly stops Chrome
    const closeAllRes = (await (
      await fetch(`${hub.url}/api/browser/close-all`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: '{}',
      })
    ).json()) as { ok: boolean; tabs: HostBrowserTabItem[] };
    assert.equal(closeAllRes.ok, true);
    assert.equal(closeAllRes.tabs.length, 0);

    const statusAfter = (
      await (await fetch(`${hub.url}/api/browser/status`, { headers: authHeaders })).json()
    ) as {
      running: boolean;
      tabCount: number;
    };
    assert.equal(statusAfter.running, false);
    assert.equal(statusAfter.tabCount, 0);

    ws.close();
  } finally {
    await hub.close();
    if (existsSync(tmpRoot)) {
      try {
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  }
});

test('POST /api/space/select updates HostBrowser downloadsDir while idle, running, and after close-all restart', async (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hi0-space-switch-downloads-'));
  const baseDataDir = join(tmpRoot, 'data');
  const space1 = join(tmpRoot, 'space1');
  const space2 = join(tmpRoot, 'space2');
  const space3 = join(tmpRoot, 'space3');
  mkdirSync(space1, { recursive: true });
  mkdirSync(space2, { recursive: true });
  mkdirSync(space3, { recursive: true });

  // Part A: Deterministic mock verification across idle -> running -> close-all -> switch
  const mock = createMockHostBrowser({ available: true });
  const mockHub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: join(tmpRoot, 'mock-data'),
    workspaceDir: space1,
    hostBrowser: mock.browser,
  });
  try {
    const mockAuth = { 'X-Hi0-Session-Token': mockHub.sessionToken };
    // 1. Space switch while browser is IDLE (never started yet) MUST still call setDownloadsDir
    assert.equal(mock.browser.isRunning(), false);
    const selIdle = await fetch(`${mockHub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mockAuth },
      body: JSON.stringify({ spaceDir: space2 }),
    });
    assert.equal(selIdle.status, 200);
    assert.equal(mock.getDownloadsDir(), join(space2, 'downloads'));

    // 2. Start browser, then switch Space while running -> updates immediately
    await fetch(`${mockHub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mockAuth },
      body: JSON.stringify({ url: 'about:blank' }),
    });
    assert.equal(mock.browser.isRunning(), true);
    const selRunning = await fetch(`${mockHub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mockAuth },
      body: JSON.stringify({ spaceDir: space3 }),
    });
    assert.equal(selRunning.status, 200);
    assert.equal(mock.getDownloadsDir(), join(space3, 'downloads'));

    // 3. Close all, switch back to space2 while idle -> persists for next start
    await fetch(`${mockHub.url}/api/browser/close-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mockAuth },
      body: '{}',
    });
    assert.equal(mock.browser.isRunning(), false);
    const selAfterClose = await fetch(`${mockHub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mockAuth },
      body: JSON.stringify({ spaceDir: space2 }),
    });
    assert.equal(selAfterClose.status, 200);
    assert.equal(mock.getDownloadsDir(), join(space2, 'downloads'));
  } finally {
    await mockHub.close();
  }

  // Part B: Real Chrome E2E download containment proof across idle space-switch and close-all restart
  const detected = detectHostBrowser();
  if (!detected) {
    rmSync(tmpRoot, { recursive: true, force: true });
    t.skip('No Chromium-family browser binary detected on this host');
    return;
  }

  const dlServer = createHttpServer((req, res) => {
    const filename = req.url?.includes('second') ? 'second-space.txt' : 'first-space.txt';
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
    });
    res.end(`payload:${filename}`);
  });
  await new Promise<void>((resolve) => dlServer.listen(0, '127.0.0.1', resolve));
  const dlAddr = dlServer.address();
  const dlPort = typeof dlAddr === 'object' && dlAddr ? dlAddr.port : 0;

  const realHub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir,
    workspaceDir: space1,
    closeStepTimeoutMs: 5_000,
    allowLoopbackEgressForTest: true,
    egressProxyLookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });

  const waitForFile = async (filePath: string, timeoutMs = 20_000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(filePath)) {
        try {
          if (readFileSync(filePath, 'utf8').length > 0) return true;
        } catch {
          // Retry while Chrome finishes writing the download
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return existsSync(filePath);
  };

  try {
    const realAuth = { 'X-Hi0-Session-Token': realHub.sessionToken };
    // Switch from space1 -> space2 BEFORE host browser has ever started (idle)
    const sw1 = await fetch(`${realHub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...realAuth },
      body: JSON.stringify({ spaceDir: space2 }),
    });
    assert.equal(sw1.status, 200);

    // Open tab to download URL -> file MUST land in space2/downloads, NEVER space1/downloads
    await fetch(`${realHub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...realAuth },
      body: JSON.stringify({ url: `http://downloads.example.test:${dlPort}/first` }),
    });
    const space2File = join(space2, 'downloads', 'first-space.txt');
    assert.equal(await waitForFile(space2File), true, 'Expected download to land in space2/downloads');
    assert.equal(readFileSync(space2File, 'utf8'), 'payload:first-space.txt');
    assert.equal(existsSync(join(space1, 'downloads', 'first-space.txt')), false);

    // Close all tabs (stops Chrome), switch to space3 while idle, restart Chrome and download again
    await fetch(`${realHub.url}/api/browser/close-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...realAuth },
      body: '{}',
    });
    const sw2 = await fetch(`${realHub.url}/api/space/select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...realAuth },
      body: JSON.stringify({ spaceDir: space3 }),
    });
    assert.equal(sw2.status, 200);

    await fetch(`${realHub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...realAuth },
      body: JSON.stringify({ url: `http://downloads.example.test:${dlPort}/second` }),
    });
    const space3File = join(space3, 'downloads', 'second-space.txt');
    assert.equal(await waitForFile(space3File), true, 'Expected download after restart to land in space3/downloads');
    assert.equal(readFileSync(space3File, 'utf8'), 'payload:second-space.txt');
    assert.equal(existsSync(join(space1, 'downloads', 'second-space.txt')), false);
    assert.equal(existsSync(join(space2, 'downloads', 'second-space.txt')), false);
  } finally {
    try {
      await realHub.close();
    } finally {
      dlServer.closeAllConnections?.();
      await new Promise<void>((resolve) => dlServer.close(() => resolve()));
      if (existsSync(tmpRoot)) {
        try {
          rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
        }
      }
    }
  }
});

test('Wave 1 routes hardening: read-only CDP does not steal activeSurface, ?stateOnly=1 / ?frames=0 streams state without screencast, and bare *.devport.localhost aliases normalize to http://', async () => {
  // 1. Unit check for shouldCdpMethodClaimActiveSurface
  assert.equal(shouldCdpMethodClaimActiveSurface('Runtime.evaluate'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('Page.captureScreenshot'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('Page.getFrameTree'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('DOM.getDocument'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('Accessibility.getFullAXTree'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('Target.getTargets'), false);
  assert.equal(shouldCdpMethodClaimActiveSurface('Page.navigate'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('Target.createTarget'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('Target.activateTarget'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('Page.bringToFront'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('Input.dispatchMouseEvent'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('Input.dispatchKeyEvent'), true);
  assert.equal(shouldCdpMethodClaimActiveSurface('DOM.focus'), true);

  // 2. Bare named dev-port alias normalizes to http:// (not https://)
  const devAllowOpts = {
    isAllowedLoopbackUrl: (u: URL) =>
      u.protocol === 'http:' && u.hostname.endsWith('.devport.localhost') && u.port === '1108',
  };
  assert.deepEqual(normalizeHostBrowserUserUrl('myapp.devport.localhost:1108/app', devAllowOpts), {
    ok: true,
    url: 'http://myapp.devport.localhost:1108/app',
  });

  // 3. Integration: read-only CDP probes preserve wayland activeSurface while navigation/input claim host-browser;
  //    ?stateOnly=1 and ?frames=0 receive state/tabs updates WITHOUT starting screencast!
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const wsBase = `ws://127.0.0.1:${hub.port}/ws/host-browser`;
    const sessionQs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;

    // Open state-only WS clients (?stateOnly=1 and ?frames=0)
    const wsStateOnly = new WebSocket(`${wsBase}?clientId=console-state&stateOnly=1&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const wsFramesZero = new WebSocket(`${wsBase}?clientId=console-f0&frames=0&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const initState1 = waitForWsMessage(wsStateOnly, (m) => !m.isBinary && m.json?.type === 'state');
    const initState2 = waitForWsMessage(wsFramesZero, (m) => !m.isBinary && m.json?.type === 'state');
    await Promise.all([
      new Promise<void>((r, j) => { wsStateOnly.once('open', r); wsStateOnly.once('error', j); }),
      new Promise<void>((r, j) => { wsFramesZero.once('open', r); wsFramesZero.once('error', j); }),
    ]);
    await Promise.all([initState1, initState2]);

    // ZERO frame subscribers -> Page.startScreencast is NEVER started for stateOnly/frames=0 clients!
    assert.equal(mock.frameSubscriberCount(), 0);

    let binaryCountOnStateOnly = 0;
    wsStateOnly.on('message', (_d, isBin) => {
      if (isBin) binaryCountOnStateOnly += 1;
    });

    // Opening a tab broadcasts live state & tabs to stateOnly client, still with 0 frame subscribers
    const tabStatePromise = waitForWsMessage(
      wsStateOnly,
      (m) => !m.isBinary && m.json?.type === 'state' && m.json?.running === true,
    );
    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    const tabState = await tabStatePromise;
    assert.equal(Array.isArray(tabState.json?.tabs), true);
    assert.equal(mock.frameSubscriberCount(), 0);

    // Connect a full frame client -> frameSubscriberCount becomes 1; emitting a frame goes ONLY to full client
    const wsFull = new WebSocket(`${wsBase}?clientId=console-full&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const fullInit = waitForWsMessage(wsFull, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((r, j) => { wsFull.once('open', r); wsFull.once('error', j); });
    await fullInit;
    assert.equal(mock.frameSubscriberCount(), 1);

    const fullFrameP = waitForWsMessage(wsFull, (m) => m.isBinary);
    mock.emitFrame(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 1280, 800);
    await fullFrameP;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(binaryCountOnStateOnly, 0, 'stateOnly WS client must never receive binary JPEG frames');

    // Closing the full client immediately stops screencast (frameSubscriberCount -> 0) while stateOnly stays alive
    wsFull.close();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.frameSubscriberCount(), 0);

    // 4. Read-only CDP surface isolation via direct controller bridge
    const routes = createHostBrowserRouteController({
      hostBrowser: mock.browser,
      canForwardInput: () => false,
      shadowClientId: '__hi0_shadow__',
      isValidShadowAuthToken: () => false,
      readJsonBody: async () => ({}),
      sendJson: () => undefined,
    });
    const bridge = routes.getRuntimeBridge();
    bridge.markWaylandActive();
    assert.equal(bridge.getActiveSurface(), 'wayland');

    // Read-only introspection commands & batches MUST keep activeSurface === 'wayland'
    await bridge.cdpTargets();
    await bridge.cdpCommand('Runtime.evaluate', { expression: 'document.title' });
    await bridge.cdpCommand('Page.captureScreenshot', { format: 'png' });
    await bridge.cdpCommand('DOM.getDocument', {});
    await bridge.cdpBatch([{ method: 'Page.getFrameTree' }, { method: 'Runtime.evaluate', params: { expression: '1+1' } }]);
    assert.equal(
      bridge.getActiveSurface(),
      'wayland',
      'Read-only CDP probes must NEVER steal activeSurface from Wayland apps',
    );

    // Active navigation / input commands DO claim host-browser
    await bridge.cdpCommand('Page.navigate', { url: 'https://example.org' });
    assert.equal(bridge.getActiveSurface(), 'host-browser');

    bridge.markWaylandActive();
    assert.equal(bridge.getActiveSurface(), 'wayland');
    await bridge.cdpBatch([{ method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 10 } }]);
    assert.equal(bridge.getActiveSurface(), 'host-browser');

    wsStateOnly.close();
    wsFramesZero.close();
    await routes.close();
  } finally {
    await hub.close();
  }
});

test('POST /api/browser/tabs/{history(stop),context} work end-to-end', async () => {
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken, 'Content-Type': 'application/json' };
    const created = (await (
      await fetch(`${hub.url}/api/browser/tabs/new`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: 'https://example.com' }),
      })
    ).json()) as { ok: boolean; activeTabId: string };
    assert.equal(created.ok, true);

    const stopRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/history`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: created.activeTabId, action: 'stop' }),
      })
    ).json()) as { ok: boolean; action: string };
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.action, 'stop');

    const ctxRes = (await (
      await fetch(`${hub.url}/api/browser/tabs/context`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: created.activeTabId, x: 160, y: 90 }),
      })
    ).json()) as { ok: boolean; linkUrl?: string; selectionText?: string };
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.linkUrl, 'https://example.com/link');
    assert.equal(ctxRes.selectionText, 'selected text');
  } finally {
    await hub.close();
  }
});

test('/ws/host-browser delivers a fallback seed JPEG frame on static pages when screencast emits nothing', async () => {
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AWAITING_HUMAN',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken, 'Content-Type': 'application/json' };
    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'https://example.com' }),
    });

    const wsUrl = `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=mcp-console&sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const ws = new WebSocket(wsUrl, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const seedFramePromise = waitForWsMessage(ws, (m) => m.isBinary, 2_000);
    await new Promise<void>((r, j) => {
      ws.once('open', r);
      ws.once('error', j);
    });

    // Do NOT emit any live screencast frame; the 180ms static-page fallback must seed a JPEG frame
    const seedMsg = await seedFramePromise;
    const decoded = decodeHostBrowserFrame(seedMsg.data);
    assert.ok(decoded, 'Expected valid binary host-browser frame packet');
    assert.equal(decoded.seq, 0);
    assert.ok(decoded.jpeg.length > 0);
    ws.close();
  } finally {
    await hub.close();
  }
});

test('/ws/host-browser reports hasDesktopViewer=false for solo MCP side pane and flips live when desktop viewer attaches/detaches', async () => {
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    hostBrowser: mock.browser,
  });

  try {
    const mcpUrl = `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=mcp-console&sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const desktopUrl = `ws://127.0.0.1:${hub.port}/ws/host-browser?clientId=local-console&sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const headers = { Origin: `http://127.0.0.1:${hub.port}` };

    const mcpWs = new WebSocket(mcpUrl, { headers });
    const initialStateP = waitForWsMessage(
      mcpWs,
      (m) => !m.isBinary && m.data.toString().includes('"type":"state"'),
      2_000,
    );
    await new Promise<void>((r, j) => {
      mcpWs.once('open', r);
      mcpWs.once('error', j);
    });
    const initialState = JSON.parse((await initialStateP).data.toString()) as {
      hasDesktopViewer?: boolean;
    };
    assert.equal(initialState.hasDesktopViewer, false);

    // Connecting desktop viewer flips hasDesktopViewer -> true on MCP side pane
    const flippedTrueP = waitForWsMessage(
      mcpWs,
      (m) => !m.isBinary && m.data.toString().includes('"hasDesktopViewer":true'),
      2_000,
    );
    const desktopWs = new WebSocket(desktopUrl, { headers });
    await new Promise<void>((r, j) => {
      desktopWs.once('open', r);
      desktopWs.once('error', j);
    });
    await flippedTrueP;

    // Disconnecting desktop viewer flips hasDesktopViewer -> false again
    const flippedFalseP = waitForWsMessage(
      mcpWs,
      (m) => !m.isBinary && m.data.toString().includes('"hasDesktopViewer":false'),
      2_000,
    );
    desktopWs.close();
    await flippedFalseP;

    mcpWs.close();
  } finally {
    await hub.close();
  }
});

test('Niri multi-column routes: background POST /api/browser/tabs/new, GET /api/browser/tabs/snapshot JPEG preview, and multi-URL app_launch', async () => {
  const mock = createMockHostBrowser({ available: true });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. Missing id on /api/browser/tabs/snapshot -> 400
    const missingIdRes = await fetch(`http://127.0.0.1:${hub.port}/api/browser/tabs/snapshot`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(missingIdRes.status, 400);

    // 2. Open Column 1 in foreground, then Column 2 with background: true -> activeTabId stays Column 1!
    const col1Res = await fetch(`http://127.0.0.1:${hub.port}/api/browser/tabs/new`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'https://arxiv.org' }),
    });
    assert.equal(col1Res.status, 200);
    const col1Json = (await col1Res.json()) as { activeTabId: string; tabs: Array<{ id: string }> };
    const firstTabId = col1Json.activeTabId;
    assert.equal(col1Json.tabs.length, 1);

    const col2Res = await fetch(`http://127.0.0.1:${hub.port}/api/browser/tabs/new`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ url: 'https://huggingface.co', background: true }),
    });
    assert.equal(col2Res.status, 200);
    const col2Json = (await col2Res.json()) as {
      activeTabId: string;
      tab: { id: string; url: string };
      tabs: Array<{ id: string; url: string }>;
    };
    assert.equal(col2Json.tabs.length, 2);
    assert.equal(col2Json.activeTabId, firstTabId, 'Background tab must not steal activeTabId');
    assert.equal(col2Json.tab.url, 'https://huggingface.co/');

    // 3. GET /api/browser/tabs/snapshot returns image/jpeg for open background column and 404 for unknown tab
    const snapRes = await fetch(
      `http://127.0.0.1:${hub.port}/api/browser/tabs/snapshot?id=${encodeURIComponent(col2Json.tab.id)}`,
      { headers: { 'X-Hi0-Session-Token': hub.sessionToken } },
    );
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get('content-type'), 'image/jpeg');
    const snapBytes = new Uint8Array(await snapRes.arrayBuffer());
    assert.equal(snapBytes[0], 0xff);
    assert.equal(snapBytes[1], 0xd8);

    const unknownSnapRes = await fetch(
      `http://127.0.0.1:${hub.port}/api/browser/tabs/snapshot?id=tab-nonexistent`,
      { headers: { 'X-Hi0-Session-Token': hub.sessionToken } },
    );
    assert.equal(unknownSnapRes.status, 404);

    // 4. POST /api/apps/launch with multiple URLs grows multiple right-hand tabs without overwriting
    const multiLaunchRes = await fetch(`http://127.0.0.1:${hub.port}/api/apps/launch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        app: 'chromium',
        args: ['https://techcrunch.com', 'https://simonwillison.net'],
      }),
    });
    assert.equal(multiLaunchRes.status, 200);
    const tabsAfter = await mock.browser.listTabs();
    assert.equal(tabsAfter.tabs.length, 4);
  } finally {
    await hub.close();
  }
});

test('Code Mode hi0.app.open_sources (__hi0_browser_open_sources__) claims host-browser surface, deduplicates & reuses tabs, extracts parallel DOM summaries, and blocks unsafe schemes', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-open-sources-'));
  const mock = createMockHostBrowser({ available: true });
  const vm = makeStubVm();
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: wsDir,
    initialControlState: 'AGENT_CONTROL',
    vm,
    hostBrowser: mock.browser,
    codeModeSpawnSpec: (runnerPyCode: string) => ({
      command: process.platform === 'win32' ? 'python' : 'python3',
      args: ['-u', '-c', runnerPyCode],
      env: process.env,
    }),
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. Launch Wayland app `foot` first so activeSurface becomes 'wayland'
    const footRes = await fetch(`http://127.0.0.1:${hub.port}/api/apps/launch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ app: 'foot' }),
    });
    assert.equal(footRes.status, 200);

    // 2. Register MCP client and call hi0_execute with Python hi0.app.open_sources([...]) + includeScreenshot: true
    const regRes = await fetch(`http://127.0.0.1:${hub.port}/api/users`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ id: 'research-agent', displayName: 'Research Agent' }),
    });
    const regJson = (await regRes.json()) as { token: string };
    const mcpHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${regJson.token}`,
    };

    const callExecute = async (code: string, includeScreenshot = false) => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/mcp?user=research-agent`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: {
            name: 'hi0_execute',
            arguments: {
              language: 'python',
              includeScreenshot,
              code,
            },
          },
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
    };

    const firstExec = await callExecute(
      `
res = hi0.app.open_sources([
    "https://arxiv.org/list/cs.AI/recent",
    "https://huggingface.co/papers",
    "https://arxiv.org/list/cs.AI/recent/",
])
hi0.result(res)
`,
      true,
    );
    const firstTextBlock = firstExec.result.content.find((c) => c.type === 'text');
    const firstPayload = JSON.parse(firstTextBlock?.text ?? '{}') as {
      ok: boolean;
      data?: {
        result?: {
          mode: string;
          sources: Array<{
            targetId: string;
            url: string;
            mode: string;
            pageTitle: string;
            headings: string[];
            topItems: string[];
            topHeadlinesOrTextPreview: string[];
          }>;
        };
      };
    };
    assert.equal(firstPayload.ok, true, `Expected ok, got ${firstTextBlock?.text}`);
    assert.equal(firstPayload.data?.result?.mode, 'multi_source_parallel');
    const openedSources = firstPayload.data?.result?.sources ?? [];
    assert.equal(openedSources.length, 2, 'Trailing-slash duplicate URL must be deduplicated');
    assert.equal(openedSources[0]?.url, 'https://arxiv.org/list/cs.AI/recent');
    assert.equal(openedSources[1]?.url, 'https://huggingface.co/papers');
    assert.match(openedSources[0]?.pageTitle ?? '', /Summary Title: https:\/\/arxiv\.org/);
    assert.match(
      (openedSources[1]?.topHeadlinesOrTextPreview ?? []).join(' '),
      /Top story on https:\/\/huggingface\.co\/papers/,
    );

    // First column stays active (`tab-1`) while 2nd column opened in background (`tab-2`)
    const tabsState = await mock.browser.listTabs();
    assert.equal(tabsState.tabs.length, 2);
    assert.equal(tabsState.activeTabId, tabsState.tabs[0]?.id);

    // Confirm activeSurface switched from 'wayland' back to 'host-browser' (screenshot comes from mock host browser!)
    const imageBlock = firstExec.result.content.find((c) => c.type === 'image');
    assert.ok(imageBlock?.data, 'Expected post-execution screenshot content block');

    // 3. Re-opening an already-open URL via hi0.app.open_sources reuses & activates tab-2 without spawning tab-3
    const reuseExec = await callExecute(`
reused = hi0.app.open_sources(["https://huggingface.co/papers/"])
hi0.result(reused)
`);
    const reusePayload = JSON.parse(reuseExec.result.content[0]?.text ?? '{}') as {
      ok: boolean;
      data?: {
        result?: {
          mode: string;
          sources: Array<{ mode: string; targetId: string }>;
        };
      };
    };
    assert.equal(reusePayload.ok, true);
    assert.equal(reusePayload.data?.result?.mode, 'reuse_tab');
    assert.equal(reusePayload.data?.result?.sources[0]?.mode, 'reuse_tab');
    const tabsAfterReuse = await mock.browser.listTabs();
    assert.equal(tabsAfterReuse.tabs.length, 2, 'Must reuse existing tab without spawning duplicate');
    assert.equal(tabsAfterReuse.activeTabId, tabsAfterReuse.tabs[1]?.id, 'Must activate reused tab-2');

    // 4. Search discovery via hi0.app.open_sources(queries=[...]) opens parallel search columns cleanly
    const searchExec = await callExecute(`
searched = hi0.app.open_sources(queries=["Wayland HDR protocol", "Niri scrollable tiling"])
hi0.result(searched)
`);
    const searchPayload = JSON.parse(searchExec.result.content[0]?.text ?? '{}') as {
      ok: boolean;
      data?: {
        result?: {
          mode: string;
          queries?: string[];
          sources: Array<{ url: string }>;
        };
      };
    };
    assert.equal(searchPayload.ok, true);
    assert.equal(searchPayload.data?.result?.mode, 'multi_source_parallel');
    assert.deepEqual(searchPayload.data?.result?.queries, [
      'Wayland HDR protocol',
      'Niri scrollable tiling',
    ]);
    assert.equal(
      searchPayload.data?.result?.sources[0]?.url,
      'https://duckduckgo.com/?q=Wayland%20HDR%20protocol',
    );
    assert.equal(
      searchPayload.data?.result?.sources[1]?.url,
      'https://duckduckgo.com/?q=Niri%20scrollable%20tiling',
    );

    // 4b. Multi-query + mixed-URL search penetration replaces SERP tabs in-place into real destination sites
    // and closes any unpenetrated leftover SERP tab so zero raw DuckDuckGo cards linger on the canvas
    mock.serpOrganicLinks.set('https://duckduckgo.com/?q=Twitter%20X%20trending%20today', [
      'https://peakoai.com/reports/x-trending-topics',
      'https://trends24.in/',
    ]);
    mock.serpOrganicLinks.set('https://duckduckgo.com/?q=unmatched%20serp%20fallback', []);
    const penetratedExec = await callExecute(`
penetrated = hi0.app.open_sources(
    urls=["https://trends24.in/"],
    queries=["Twitter X trending today", "unmatched serp fallback"],
)
hi0.result(penetrated)
`);
    const penetratedPayload = JSON.parse(penetratedExec.result.content[0]?.text ?? '{}') as {
      ok: boolean;
      data?: {
        result?: {
          mode: string;
          discoveredUrls?: string[];
          sources: Array<{ url: string; targetId: string }>;
        };
      };
    };
    assert.equal(penetratedPayload.ok, true);
    assert.deepEqual(penetratedPayload.data?.result?.discoveredUrls, [
      'https://peakoai.com/reports/x-trending-topics',
    ]);
    const penUrls = (penetratedPayload.data?.result?.sources ?? []).map((s) => s.url);
    assert.deepEqual(penUrls, [
      'https://peakoai.com/reports/x-trending-topics',
      'https://trends24.in/',
    ]);
    const openTabsAfterPen = (await mock.browser.listTabs()).tabs.map((t) => t.url);
    assert.ok(
      !openTabsAfterPen.includes('https://duckduckgo.com/?q=Twitter%20X%20trending%20today'),
      'Penetrated SERP tab must navigate in-place to peakoai.com',
    );
    assert.ok(
      !openTabsAfterPen.includes('https://duckduckgo.com/?q=unmatched%20serp%20fallback'),
      'Unpenetrated leftover SERP tab must be closed when real destination tabs exist',
    );

    // 5. Disallowed scheme fails closed with ACTION_BLOCKED
    const blockedExec = await callExecute(`
hi0.app.open_sources(["javascript:alert(1)"])
`);
    const blockedPayload = JSON.parse(blockedExec.result.content[0]?.text ?? '{}') as {
      ok: boolean;
      data?: { stderrTail?: string };
    };
    assert.equal(blockedPayload.ok, false);
    assert.match(
      blockedPayload.data?.stderrTail ?? '',
      /Disallowed URL scheme|ACTION_BLOCKED|Unsupported|Blocked/i,
    );
  } finally {
    await hub.close();
    rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Host Browser WebSocket input queue pipelines bounded dispatchInput, coalesces wheel/mouseMoved bursts when full, preserves click/key order, and clears on close', async () => {
  const mock = createMockHostBrowser();

  let inFlight = 0;
  let maxInFlight = 0;
  const releaseGated: Array<() => void> = [];
  let gateDispatch = false;
  const originalDispatchInput = mock.browser.dispatchInput.bind(mock.browser);

  mock.browser.dispatchInput = async (ev, targetId) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (gateDispatch) {
        await new Promise<void>((resolve) => {
          releaseGated.push(resolve);
        });
      } else {
        await new Promise((r) => setTimeout(r, 15));
      }
      return await originalDispatchInput(ev, targetId);
    } finally {
      inFlight -= 1;
    }
  };

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const sessionQs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const wsBase = `ws://127.0.0.1:${hub.port}/ws/host-browser`;

    // Start browser so dispatchInput records events
    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    hub.arbiter.takeover('console-1', { locked: true });

    const ws = new WebSocket(`${wsBase}?clientId=console-1&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const initState = waitForWsMessage(ws, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await initState;

    // 1. Rapid wheel burst + modifier change + mouseMoved burst + discrete click/key sequence
    //    Send 6 rapid wheel ticks (mod=0), 2 zoom wheel ticks (mod=2), 3 mouseMoved, mousePressed, mouseReleased, keyDown
    const expectedMod0DeltaX = 12;
    const expectedMod0DeltaY = 180;
    for (let i = 0; i < 6; i++) {
      ws.send(
        JSON.stringify({
          type: 'wheel',
          x: 200 + i,
          y: 300 + i,
          deltaX: 2,
          deltaY: 30,
          modifiers: 0,
        }),
      );
    }
    ws.send(JSON.stringify({ type: 'wheel', x: 220, y: 320, deltaX: 0, deltaY: -25, modifiers: 2 }));
    ws.send(JSON.stringify({ type: 'wheel', x: 225, y: 325, deltaX: 0, deltaY: -35, modifiers: 2 }));
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseMoved', x: 10, y: 10, modifiers: 0 }));
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseMoved', x: 50, y: 60, modifiers: 0 }));
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseMoved', x: 120, y: 140, modifiers: 0 }));
    ws.send(
      JSON.stringify({
        type: 'mouse',
        eventType: 'mousePressed',
        x: 120,
        y: 140,
        button: 'left',
        clickCount: 1,
        modifiers: 0,
      }),
    );
    ws.send(
      JSON.stringify({
        type: 'mouse',
        eventType: 'mouseReleased',
        x: 120,
        y: 140,
        button: 'left',
        clickCount: 1,
        modifiers: 0,
      }),
    );
    ws.send(
      JSON.stringify({
        type: 'key',
        eventType: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      }),
    );

    // Wait until the final keyDown has been dispatched
    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline &&
      !mock.dispatchedInputs.some((ev) => ev.type === 'key' && ev.eventType === 'keyDown')
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.ok(
      maxInFlight > 1 && maxInFlight <= 4,
      `Expected bounded pipelining (2..4 in-flight dispatchInput calls), got ${maxInFlight}`,
    );

    const mod0Wheels = mock.dispatchedInputs.filter(
      (ev) => ev.type === 'wheel' && (ev.modifiers ?? 0) === 0,
    );
    const mod2Wheels = mock.dispatchedInputs.filter(
      (ev) => ev.type === 'wheel' && ev.modifiers === 2,
    );
    assert.ok(mod0Wheels.length >= 1 && mod0Wheels.length < 6, `Expected coalesced mod=0 wheel bursts, got ${mod0Wheels.length}`);
    assert.equal(
      mod0Wheels.reduce((sum, ev) => sum + (ev.type === 'wheel' ? ev.deltaX : 0), 0),
      expectedMod0DeltaX,
      'Total deltaX must be preserved across coalesced wheel frames',
    );
    assert.equal(
      mod0Wheels.reduce((sum, ev) => sum + (ev.type === 'wheel' ? ev.deltaY : 0), 0),
      expectedMod0DeltaY,
      'Total deltaY must be preserved across coalesced wheel frames',
    );
    assert.equal(mod2Wheels.length, 1, 'Consecutive same-modifier queued wheel ticks must merge');
    assert.equal(mod2Wheels[0]?.type === 'wheel' ? mod2Wheels[0].deltaY : 0, -60);

    // Coalesced mouseMoved must deliver the latest coordinates (120, 140) before mousePressed -> mouseReleased -> keyDown
    const tail = mock.dispatchedInputs.slice(-4);
    assert.equal(tail[0]?.type, 'mouse');
    assert.equal(tail[0]?.type === 'mouse' ? tail[0].eventType : '', 'mouseMoved');
    assert.equal(tail[0]?.type === 'mouse' ? tail[0].x : -1, 120);
    assert.equal(tail[0]?.type === 'mouse' ? tail[0].y : -1, 140);
    assert.equal(tail[1]?.type === 'mouse' ? tail[1].eventType : '', 'mousePressed');
    assert.equal(tail[2]?.type === 'mouse' ? tail[2].eventType : '', 'mouseReleased');
    assert.equal(tail[3]?.type === 'key' ? tail[3].eventType : '', 'keyDown');

    // 2. Closing the WebSocket clears queued entries behind a full in-flight window so they are never dispatched
    const countBeforeCloseTest = mock.dispatchedInputs.length;
    gateDispatch = true;
    // Fill the 4-slot pipeline window, then queue mousePressed & keyDown behind it
    for (let i = 0; i < 4; i++) {
      ws.send(JSON.stringify({ type: 'wheel', x: 100 + i, y: 100, deltaX: 0, deltaY: 10, modifiers: 0 }));
    }
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 100, y: 100, button: 'left' }));
    ws.send(JSON.stringify({ type: 'key', eventType: 'keyDown', key: 'x', code: 'KeyX' }));

    // Wait for all 4 pipeline slots to enter flight
    const gateDeadline = Date.now() + 1000;
    while (Date.now() < gateDeadline && releaseGated.length < 4) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(releaseGated.length, 4, 'First 4 inputs should fill the bounded pipeline window');
    // Give remaining messages a tick to enqueue behind the full window, then close socket
    await new Promise((r) => setTimeout(r, 30));
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await new Promise((r) => setTimeout(r, 20));

    // Release the 4 in-flight items; queued mousePressed & keyDown must have been cleared on close
    while (releaseGated.length > 0) {
      releaseGated.shift()?.();
    }
    await new Promise((r) => setTimeout(r, 50));

    const dispatchedAfter = mock.dispatchedInputs.slice(countBeforeCloseTest);
    assert.equal(
      dispatchedAfter.length,
      4,
      'Queued inputs behind the full in-flight window must be cleared on socket close',
    );
    assert.ok(dispatchedAfter.every((ev) => ev.type === 'wheel'));
  } finally {
    await hub.close();
  }
});

test('host-browser-routes: signals notifyFrameSubscriberReady on send completion, send error, and frame client attach/detach', async () => {
  const mock = createMockHostBrowser();
  await mock.browser.ensureStarted();

  let readyNotifications = 0;
  let lastBackpressuredProbe: (() => boolean) | undefined;
  const origSubscribeFrames = mock.browser.subscribeFrames.bind(mock.browser);
  mock.browser.subscribeFrames = (cb, opts) => {
    lastBackpressuredProbe = opts?.isBackpressured;
    return origSubscribeFrames(cb, opts);
  };
  mock.browser.notifyFrameSubscriberReady = () => {
    readyNotifications += 1;
  };

  const controller = createHostBrowserRouteController({
    hostBrowser: mock.browser,
    canForwardInput: () => true,
    shadowClientId: '__hi0_shadow__',
    isValidShadowAuthToken: () => false,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  const { WebSocketServer } = await import('ws');
  const httpServer = createHttpServer();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on('connection', (ws, req) => {
    const reqUrl = new URL(req.url ?? '/ws/host-browser', 'http://127.0.0.1');
    controller.attachWebSocket(ws, reqUrl, { readOnly: false });
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
  const port = (httpServer.address() as { port: number }).port;

  try {
    // 1. stateOnly client attach/detach must NOT trigger notifyFrameSubscriberReady
    const stateWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host-browser?stateOnly=1`);
    await new Promise<void>((r) => stateWs.once('open', () => r()));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(readyNotifications, 0, 'stateOnly client attach must not wake frame backpressure');
    stateWs.close();
    await new Promise<void>((r) => stateWs.once('close', () => r()));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(readyNotifications, 0, 'stateOnly client detach must not wake frame backpressure');

    // 2. Real frame client attach triggers notifyFrameSubscriberReady
    const frameWs = new WebSocket(`ws://127.0.0.1:${port}/ws/host-browser`);
    const binaryFrames: Buffer[] = [];
    frameWs.on('message', (data, isBinary) => {
      if (isBinary) {
        binaryFrames.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      }
    });
    await new Promise<void>((r) => frameWs.once('open', () => r()));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(readyNotifications, 1, 'Frame client attach must signal notifyFrameSubscriberReady');
    assert.equal(typeof lastBackpressuredProbe, 'function');
    assert.equal(lastBackpressuredProbe!(), false);

    // 3. Sending a frame via real WebSocket triggers notifyFrameSubscriberReady in client.send callback
    const beforeSend = readyNotifications;
    const sampleJpeg = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0x03, 0xff, 0xd9]);
    mock.emitFrame(sampleJpeg, 800, 600);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(binaryFrames.length, 1, 'Frame client should receive binary packet');
    assert.ok(
      readyNotifications > beforeSend,
      `Expected notifyFrameSubscriberReady after client.send completion (before=${beforeSend}, after=${readyNotifications})`,
    );
    assert.equal(lastBackpressuredProbe!(), false, 'framesInFlight must decrement back to 0');

    // 4. Synchronous client.send throw also triggers notifyFrameSubscriberReady
    const throwingSocketHandlers = new Map<string, (...args: unknown[]) => void>();
    const throwingSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (payload: unknown) => {
        if (Buffer.isBuffer(payload)) {
          throw new Error('simulated send failure');
        }
      },
      on: (ev: string, fn: (...args: unknown[]) => void) => {
        throwingSocketHandlers.set(ev, fn);
      },
      close: () => undefined,
    } as unknown as WebSocket;
    controller.attachWebSocket(throwingSocket, new URL('http://127.0.0.1/ws/host-browser'), {
      readOnly: false,
    });
    const beforeThrow = readyNotifications;
    mock.emitFrame(sampleJpeg, 800, 600);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      readyNotifications >= beforeThrow + 2,
      'Both real WS send callback and throwing socket catch block must signal notifyFrameSubscriberReady',
    );
    throwingSocketHandlers.get('close')?.();

    // 5. Frame client detach triggers notifyFrameSubscriberReady
    const beforeDetach = readyNotifications;
    frameWs.close();
    await new Promise<void>((r) => frameWs.once('close', () => r()));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(
      readyNotifications > beforeDetach,
      'Frame client detach must signal notifyFrameSubscriberReady',
    );
  } finally {
    controller.close();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => httpServer.close(() => r()));
  }
});

test('GET /api/browser/tabs/snapshot captures valid image/jpeg on demand for a tab loaded while headless', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-route-headless-snap-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'space', 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const sampleJpegB64 = sampleJpeg.toString('base64');
  let captureCount = 0;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const cdpPort = (wss.address() as { port: number }).port;
  let activeCdpSocket: WebSocket | null = null;
  let targetUrl = 'about:blank';

  wss.on('connection', (ws) => {
    activeCdpSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      if (msg.method === 'Page.captureScreenshot') {
        captureCount += 1;
        ws.send(JSON.stringify({ id: msg.id, result: { data: sampleJpegB64 } }));
        return;
      }
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              targetInfos: [{ targetId: 'T1', type: 'page', title: 'Example', url: targetUrl }],
            },
          }),
        );
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        return;
      }
      if (msg.method === 'Page.navigate') {
        targetUrl = typeof msg.params?.url === 'string' ? msg.params.url : targetUrl;
        ws.send(JSON.stringify({ id: msg.id, result: { frameId: 'F1' } }));
        return;
      }
      if (msg.method === 'Page.getNavigationHistory') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { currentIndex: 0, entries: [{ id: 1, url: targetUrl, title: 'Example' }] },
          }),
        );
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });

  let fakeAlive = true;
  const manager = new HostBrowserManager({
    profileDir,
    downloadsDir,
    spaceDir: join(root, 'space'),
    egressBrowserPort: 19998,
    binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
    viewport: { width: 1280, height: 800, dpr: 1 },
    launchImpl: async (opts) => {
      fakeAlive = true;
      return {
        binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
        pid: 33447,
        wsUrl: `ws://127.0.0.1:${cdpPort}`,
        debugPort: cdpPort,
        profileDir: opts.profileDir,
        process: {} as unknown as import('node:child_process').ChildProcess,
        isAlive: () => fakeAlive,
        stop: async () => {
          fakeAlive = false;
        },
        onExit: () => () => undefined,
      };
    },
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    hostBrowser: manager,
  });

  try {
    // Load tab while headless (zero UI subscribers attached)
    const tabRes = await manager.newTab('https://example.com');
    const targetId = tabRes.tab!.id;
    const cdpSocket = activeCdpSocket as WebSocket | null;
    assert.ok(cdpSocket, 'Expected mock CDP connection');
    cdpSocket.send(
      JSON.stringify({
        method: 'Page.frameNavigated',
        sessionId: 'S1',
        params: { frame: { id: 'F1', url: 'https://example.com/' } },
      }),
    );
    cdpSocket.send(
      JSON.stringify({
        method: 'Page.loadEventFired',
        sessionId: 'S1',
        params: { timestamp: Date.now() / 1000 },
      }),
    );
    cdpSocket.send(
      JSON.stringify({
        method: 'Page.frameStoppedLoading',
        sessionId: 'S1',
        params: { frameId: 'F1' },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(captureCount, 0, 'Headless load must not trigger background Page.captureScreenshot');

    // Late-joining UI or HTTP caller requests GET /api/browser/tabs/snapshot on demand
    const snapRes = await fetch(
      `http://127.0.0.1:${hub.port}/api/browser/tabs/snapshot?id=${encodeURIComponent(targetId)}`,
      { headers: { 'X-Hi0-Session-Token': hub.sessionToken } },
    );
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers.get('content-type'), 'image/jpeg');
    const body = Buffer.from(await snapRes.arrayBuffer());
    assert.deepEqual(body, sampleJpeg);
    assert.equal(captureCount, 1, 'On-demand HTTP snapshot must capture once via Page.captureScreenshot');
  } finally {
    await hub.close();
    await manager.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Host Browser WebSocket coalesces a burst of 20 resize messages into at most 2 resizeViewport calls and 1 screencast restart, and cancels pending timers on disconnect', async () => {
  const { HostBrowserManager } = await import('../src/host-browser-manager.js');
  const { WebSocketServer } = await import('ws');

  const root = mkdtempSync(join(tmpdir(), 'hi0-ws-resize-coalesce-'));
  const profileDir = join(root, 'profile');
  const downloadsDir = join(root, 'downloads');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(downloadsDir, { recursive: true });

  const cdpSent: Array<{ method: string; sessionId?: string; params?: Record<string, unknown> }> = [];
  const cdpWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => cdpWss.once('listening', () => resolve()));
  const cdpPort = (cdpWss.address() as { port: number }).port;

  cdpWss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: Record<string, unknown>;
      };
      cdpSent.push({ method: msg.method, sessionId: msg.sessionId, params: msg.params });
      if (msg.method === 'Target.getTargets') {
        ws.send(
          JSON.stringify({
            id: msg.id,
            result: { targetInfos: [{ targetId: 'T1', type: 'page', title: 'New Tab', url: 'about:blank' }] },
          }),
        );
        return;
      }
      if (msg.method === 'Target.createTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetId: 'T1' } }));
        return;
      }
      if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'S1',
              targetInfo: { targetId: 'T1', type: 'page', title: 'Resize', url: 'https://example.com/' },
              waitingForDebugger: false,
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
    viewport: { width: 800, height: 600, dpr: 1 },
    launchImpl: async (opts) => ({
      binary: { path: '/mock/chrome', name: 'Mock Chrome', kind: 'chrome', source: 'env' },
      pid: 42001,
      wsUrl: `ws://127.0.0.1:${cdpPort}`,
      debugPort: cdpPort,
      profileDir: opts.profileDir,
      process: {} as unknown as import('node:child_process').ChildProcess,
      isAlive: () => true,
      stop: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  const resizeCalls: Array<{ width: number; height: number; dpr?: number }> = [];
  const origResize = mgr.resizeViewport.bind(mgr);
  mgr.resizeViewport = async (w, h, dpr) => {
    resizeCalls.push({ width: w, height: h, dpr });
    return await origResize(w, h, dpr);
  };

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mgr,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const sessionQs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const wsBase = `ws://127.0.0.1:${hub.port}/ws/host-browser`;

    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'https://example.com/' }),
    });
    hub.arbiter.takeover('console-resize', { locked: true });

    const ws = new WebSocket(`${wsBase}?clientId=console-resize&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const initState = waitForWsMessage(ws, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await initState;
    await new Promise((r) => setTimeout(r, 40));

    const startsBefore = cdpSent.filter((c) => c.method === 'Page.startScreencast').length;
    assert.equal(startsBefore, 1, 'Initial screencast should be active');

    // 1. Send a burst of 20 WebSocket resize messages
    for (let i = 1; i <= 20; i++) {
      ws.send(JSON.stringify({ type: 'resize', width: 800 + i * 20, height: 600 + i * 10, dpr: 2 }));
    }

    // Wait for both resize debounce (50ms) and screencast restart debounce (100ms) to settle
    await new Promise((r) => setTimeout(r, 260));

    assert.ok(
      resizeCalls.length >= 1 && resizeCalls.length <= 2,
      `Expected at most 2 resizeViewport calls (leading + final), got ${resizeCalls.length}`,
    );
    assert.deepEqual(
      resizeCalls.at(-1),
      { width: 1200, height: 800, dpr: 2 },
      'Final settled resize target must match the 20th message',
    );
    const startsAfter = cdpSent.filter((c) => c.method === 'Page.startScreencast').slice(startsBefore);
    assert.equal(
      startsAfter.length,
      1,
      `Burst of 20 resizes must trigger at most 1 screencast restart, got ${startsAfter.length}`,
    );
    assert.equal(startsAfter[0]!.params?.maxWidth, 2400);
    assert.equal(startsAfter[0]!.params?.maxHeight, 1600);

    // 2. Disconnecting while a trailing resize timer is pending must cancel it cleanly
    const callsBeforeDisconnect = resizeCalls.length;
    ws.send(JSON.stringify({ type: 'resize', width: 1220, height: 810, dpr: 2 }));
    ws.send(JSON.stringify({ type: 'resize', width: 1300, height: 860, dpr: 2 }));
    await new Promise((r) => setTimeout(r, 10));
    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
    await new Promise((r) => setTimeout(r, 120));

    assert.equal(
      resizeCalls.slice(callsBeforeDisconnect).some((c) => c.width === 1300),
      false,
      'Pending trailing resize timer must be cancelled on WebSocket disconnect',
    );
  } finally {
    await hub.close();
    await new Promise<void>((r) => cdpWss.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Host Browser WebSocket pipelines rapid keyDown, keyUp, and mousePressed events in FIFO order while first CDP response is delayed', async () => {
  const mock = createMockHostBrowser();
  const startedOrder: HostBrowserInputEvent[] = [];
  const resolvers: Array<() => void> = [];
  const originalDispatchInput = mock.browser.dispatchInput.bind(mock.browser);

  mock.browser.dispatchInput = async (ev, targetId) => {
    startedOrder.push(ev);
    await new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
    return await originalDispatchInput(ev, targetId);
  };

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    initialControlState: 'AGENT_CONTROL',
    hostBrowser: mock.browser,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const sessionQs = `sessionToken=${encodeURIComponent(hub.sessionToken)}`;
    const wsBase = `ws://127.0.0.1:${hub.port}/ws/host-browser`;

    await fetch(`${hub.url}/api/browser/tabs/new`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ url: 'https://example.com' }),
    });
    hub.arbiter.takeover('console-pipeline', { locked: true });

    const ws = new WebSocket(`${wsBase}?clientId=console-pipeline&${sessionQs}`, {
      headers: { Origin: `http://127.0.0.1:${hub.port}` },
    });
    const initState = waitForWsMessage(ws, (m) => !m.isBinary && m.json?.type === 'state');
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    await initState;

    // Send 6 rapid discrete events while the first response is held open
    ws.send(JSON.stringify({ type: 'key', eventType: 'keyDown', key: 'a', code: 'KeyA' }));
    ws.send(JSON.stringify({ type: 'key', eventType: 'keyUp', key: 'a', code: 'KeyA' }));
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mousePressed', x: 40, y: 50, button: 'left' }));
    ws.send(JSON.stringify({ type: 'mouse', eventType: 'mouseReleased', x: 40, y: 50, button: 'left' }));
    ws.send(JSON.stringify({ type: 'key', eventType: 'keyDown', key: 'b', code: 'KeyB' }));
    ws.send(JSON.stringify({ type: 'key', eventType: 'keyUp', key: 'b', code: 'KeyB' }));

    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && startedOrder.length < 4) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));

    // Exactly 4 should be dispatched concurrently while event #1 has not resolved yet
    assert.equal(startedOrder.length, 4, 'Should pipeline up to concurrency limit (4) without waiting on #1');
    assert.deepEqual(
      startedOrder.map((ev) => (ev.type === 'key' ? `${ev.eventType}:${ev.key}` : ev.type === 'mouse' ? ev.eventType : ev.type)),
      ['keyDown:a', 'keyUp:a', 'mousePressed', 'mouseReleased'],
      'Pipelined events must dispatch in strict FIFO order',
    );

    // Release #1 -> #5 dispatches immediately; release #2 -> #6 dispatches
    resolvers[0]!();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(startedOrder.length, 5);
    assert.equal(startedOrder[4]?.type === 'key' ? `${startedOrder[4].eventType}:${startedOrder[4].key}` : '', 'keyDown:b');

    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(startedOrder.length, 6);
    assert.equal(startedOrder[5]?.type === 'key' ? `${startedOrder[5].eventType}:${startedOrder[5].key}` : '', 'keyUp:b');

    ws.close();
    await new Promise<void>((resolve) => ws.once('close', () => resolve()));
  } finally {
    await hub.close();
  }
});

test('hostBrowserRoutes.close() passes explicit fast graceMs budget (200ms) to hostBrowser.stop()', async () => {
  const mock = createMockHostBrowser();
  const stopGraceArgs: Array<number | undefined> = [];
  const origStop = mock.browser.stop.bind(mock.browser);
  mock.browser.stop = async (graceMs?: number) => {
    stopGraceArgs.push(graceMs);
    await origStop(graceMs);
  };

  const controller = createHostBrowserRouteController({
    hostBrowser: mock.browser,
    canForwardInput: () => false,
    shadowClientId: '__hi0_shadow__',
    isValidShadowAuthToken: () => false,
    readJsonBody: async () => ({}),
    sendJson: () => undefined,
  });

  await controller.close();
  assert.deepEqual(
    stopGraceArgs,
    [200],
    'hostBrowserRoutes.close() must pass explicit 200ms graceMs budget to hostBrowser.stop()',
  );
});
