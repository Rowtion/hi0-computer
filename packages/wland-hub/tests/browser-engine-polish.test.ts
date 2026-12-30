import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  buildCftBinaryPath,
  buildCftDownloadUrls,
  CFT_EXPECTED_SHA256,
  CFT_FALLBACK_MIRROR_BASE_URL,
  CFT_PINNED_VERSION,
  CFT_UPSTREAM_BASE_URL,
  CftInstaller,
  resolveCftPlatform,
  resolveCftRelativeBinaryPath,
  resolveInstalledCftBinary,
  resolveWindowsTarExecutable,
  type CftInstallerLike,
} from '../src/cft-installer.js';
import { CODE_MODE_ALLOWED_RPC_TOOLS } from '../src/code-mode-bridge.js';
import { getSdkQuickReference } from '../src/code-mode-sdk.js';
import { HostEgressProxy } from '../src/egress-proxy.js';
import {
  HostBrowserDiagnosticsStore,
  sanitizeDiagnosticUrl,
} from '../src/host-browser-diagnostics.js';
import {
  buildHostBrowserLaunchArgs,
  detectHostBrowser,
  HOST_BROWSER_DISABLED_FEATURES,
  type HostBrowserBinary,
  type LaunchedHostBrowser,
} from '../src/host-browser-launcher.js';
import { HostBrowserManager } from '../src/host-browser-manager.js';
import { createHostBrowserRouteController } from '../src/host-browser-routes.js';
import { proxyFetch } from '../src/proxy-fetch.js';
import {
  CDP_WAIT_CONDITION_EXPRESSION,
  OBSERVE_EXPRESSION,
  SCROLL_REF_INTO_VIEW_EXPRESSION,
  SENSITIVE_RECTS_PROBE_EXPRESSION,
} from '../src/runtime/cdp-dom-engine.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function createMockCdpServer(): Promise<{
  wsUrl: string;
  port: number;
  sentCommands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }>;
  pushEvent: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
  close: () => Promise<void>;
}> {
  const sentCommands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  let activeSocket: import('ws').WebSocket | null = null;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  wss.on('connection', (ws) => {
    activeSocket = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      sentCommands.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });
      let result: Record<string, unknown> = {};
      if (msg.method === 'Browser.getVersion') {
        result = { userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0 Safari/537.36' };
      } else if (msg.method === 'Target.getTargets') {
        result = {
          targetInfos: [
            { targetId: 'tab-1', type: 'page', title: 'Test App', url: 'https://example.test/' },
          ],
        };
      } else if (msg.method === 'Target.attachToTarget') {
        result = { sessionId: 'sess-1' };
      } else if (msg.method === 'Page.getNavigationHistory') {
        result = { currentIndex: 0, entries: [{ id: 1, url: 'https://example.test/', title: 'Test App' }] };
      }
      ws.send(JSON.stringify({ id: msg.id, result }));
      if (msg.method === 'Target.attachToTarget') {
        ws.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'sess-1',
              waitingForDebugger: false,
              targetInfo: {
                targetId: 'tab-1',
                type: 'page',
                title: 'Test App',
                url: 'https://example.test/',
              },
            },
          }),
        );
      }
    });
  });

  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    port,
    sentCommands,
    pushEvent: (method, params, sessionId) => {
      if (activeSocket && activeSocket.readyState === activeSocket.OPEN) {
        activeSocket.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
      }
    },
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function createFakeLaunchedBrowser(wsUrl: string, port: number, binary: HostBrowserBinary): LaunchedHostBrowser {
  let alive = true;
  return {
    binary,
    pid: 42424,
    wsUrl,
    debugPort: port,
    profileDir: '/tmp/mock-profile',
    process: {} as LaunchedHostBrowser['process'],
    isAlive: () => alive,
    stop: async () => {
      alive = false;
    },
    onExit: () => () => undefined,
  };
}

test('HostBrowserDiagnosticsStore records console, exceptions, network failures, dialogs, and redacts secrets', () => {
  const store = new HostBrowserDiagnosticsStore();

  assert.equal(
    sanitizeDiagnosticUrl('https://user:pass@api.example.com/v1/items?api_key=sk-12345&page=2'),
    'https://api.example.com/v1/items?api_key=[redacted]&page=2',
  );

  store.recordConsoleApiCalled('t1', {
    type: 'log',
    args: [{ value: 'hello' }, { value: 'world' }],
  });
  store.recordConsoleApiCalled('t1', {
    type: 'error',
    args: [{ value: 'API failed with ghp_1234567890abcdefghijklmnopqrstuvwxyz1234' }],
    stackTrace: {
      callFrames: [
        { functionName: 'submitForm', url: 'https://app.test/main.js?token=abc', lineNumber: 41, columnNumber: 9 },
      ],
    },
  });
  store.recordExceptionThrown('t1', {
    exceptionDetails: {
      text: 'Uncaught',
      url: 'https://app.test/main.js',
      lineNumber: 99,
      columnNumber: 3,
      exception: { description: 'TypeError: Cannot read properties of undefined' },
    },
  });

  const allConsole = store.getConsoleLogs('t1');
  assert.equal(allConsole.entries.length, 3);
  assert.equal(allConsole.errorCount, 2);
  assert.equal(allConsole.entries[1]?.level, 'error');
  assert.ok(!allConsole.entries[1]?.text.includes('ghp_1234567890'));
  assert.equal(allConsole.entries[1]?.line, 42);
  assert.equal(allConsole.entries[2]?.level, 'exception');

  const errorsOnly = store.getConsoleLogs('t1', { level: 'error' });
  assert.equal(errorsOnly.entries.length, 2);

  // Network lifecycle: 200 ok, 500 failed, and net failure
  store.recordRequestWillBeSent('t1', {
    requestId: 'r1',
    type: 'Fetch',
    request: { method: 'GET', url: 'https://app.test/api/ok' },
  });
  store.recordResponseReceived('t1', {
    requestId: 'r1',
    response: { url: 'https://app.test/api/ok', status: 200, statusText: 'OK' },
  });
  store.recordRequestWillBeSent('t1', {
    requestId: 'r2',
    type: 'Fetch',
    request: { method: 'POST', url: 'https://app.test/api/save?access_token=secret123' },
  });
  store.recordResponseReceived('t1', {
    requestId: 'r2',
    response: { url: 'https://app.test/api/save?access_token=secret123', status: 500, statusText: 'Server Error' },
  });
  store.recordRequestWillBeSent('t1', {
    requestId: 'r3',
    type: 'XHR',
    request: { method: 'GET', url: 'https://down.test/api' },
  });
  store.recordLoadingFailed('t1', {
    requestId: 'r3',
    errorText: 'net::ERR_CONNECTION_REFUSED',
  });

  const netAll = store.getNetworkLogs('t1');
  assert.equal(netAll.entries.length, 3);
  assert.equal(netAll.failedCount, 2);
  assert.ok(netAll.entries[1]?.url.includes('[redacted]'));

  const netFailed = store.getNetworkLogs('t1', { failedOnly: true });
  assert.equal(netFailed.entries.length, 2);
  assert.equal(netFailed.entries[0]?.status, 500);
  assert.equal(netFailed.entries[1]?.errorText, 'net::ERR_CONNECTION_REFUSED');

  // Dialog logging + policy
  store.setDialogPolicy({ action: 'accept', promptText: 'confirmed' });
  const { entry, policy } = store.recordDialogOpening('t1', {
    type: 'prompt',
    message: 'Enter code',
    defaultPrompt: '0000',
  });
  assert.equal(policy.action, 'accept');
  assert.equal(entry.action, 'accept');
  assert.equal(entry.promptText, 'confirmed');
  const dialogs = store.getDialogLogs('t1', { clear: true });
  assert.equal(dialogs.entries.length, 1);
  assert.equal(store.getDialogLogs('t1').entries.length, 0);
});

test('HostBrowserManager enables Runtime/Network, auto-handles JS dialogs, and exposes REST diagnostic endpoints', async () => {
  const dir = makeTempDir('hi0-diag-mgr-');
  const mockCdp = await createMockCdpServer();
  const binary: HostBrowserBinary = {
    path: '/mock/cft',
    name: 'Chrome for Testing',
    kind: 'cft',
    source: 'cft',
  };

  try {
    const mgr = new HostBrowserManager({
      profileDir: join(dir, 'profile'),
      downloadsDir: join(dir, 'downloads'),
      spaceDir: dir,
      egressBrowserPort: 18999,
      binary,
      launchImpl: async () => createFakeLaunchedBrowser(mockCdp.wsUrl, mockCdp.port, binary),
    });

    await mgr.ensureStarted();
    // Wait a tick for Target.attachedToTarget fence install
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(mockCdp.sentCommands.some((c) => c.method === 'Runtime.enable' && c.sessionId === 'sess-1'));
    assert.ok(mockCdp.sentCommands.some((c) => c.method === 'Network.enable' && c.sessionId === 'sess-1'));

    // Push console, network, and JS alert dialog events from mock CDP
    mockCdp.pushEvent(
      'Runtime.consoleAPICalled',
      { type: 'error', args: [{ value: 'Hydration mismatch' }] },
      'sess-1',
    );
    mockCdp.pushEvent(
      'Network.requestWillBeSent',
      { requestId: 'req-404', type: 'Fetch', request: { method: 'GET', url: 'https://example.test/missing' } },
      'sess-1',
    );
    mockCdp.pushEvent(
      'Network.responseReceived',
      { requestId: 'req-404', response: { url: 'https://example.test/missing', status: 404, statusText: 'Not Found' } },
      'sess-1',
    );
    mockCdp.pushEvent(
      'Page.javascriptDialogOpening',
      { type: 'alert', message: 'Blocking popup!', url: 'https://example.test/' },
      'sess-1',
    );

    await new Promise((r) => setTimeout(r, 60));

    // Verify immediate auto-dismiss was dispatched back over CDP so evaluations cannot deadlock
    const dialogHandle = mockCdp.sentCommands.find((c) => c.method === 'Page.handleJavaScriptDialog');
    assert.ok(dialogHandle, 'Page.handleJavaScriptDialog must be sent immediately');
    assert.equal(dialogHandle.sessionId, 'sess-1');
    assert.equal(dialogHandle.params?.accept, false);

    assert.equal(mgr.getConsoleLogs({ level: 'error' }).entries[0]?.text, 'Hydration mismatch');
    assert.equal(mgr.getNetworkLogs({ failedOnly: true }).entries[0]?.status, 404);
    assert.equal(mgr.getDialogLogs().entries[0]?.message, 'Blocking popup!');

    // Verify REST routes expose console/network/dialogs + policy update
    const controller = createHostBrowserRouteController({
      hostBrowser: mgr,
      canForwardInput: () => true,
      shadowClientId: 'local-console',
      isValidShadowAuthToken: () => true,
      readJsonBody: async () => ({ action: 'accept', promptText: 'yes' }),
      sendJson: (res, status, payload) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      },
    });

    const invokeRoute = async (method: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      let status = 200;
      let raw = '';
      const res = {
        statusCode: 200,
        setHeader: () => undefined,
        end: (chunk?: string) => {
          status = res.statusCode;
          raw = chunk ?? '';
        },
      } as unknown as http.ServerResponse;
      const handled = await controller.handleHttp(
        { method } as http.IncomingMessage,
        res,
        new URL(`http://127.0.0.1:1108${path}`),
      );
      assert.equal(handled, true);
      return { status, body: JSON.parse(raw) as Record<string, unknown> };
    };

    const consoleRes = await invokeRoute('GET', '/api/browser/console?level=error');
    assert.equal(consoleRes.status, 200);
    assert.equal((consoleRes.body.entries as unknown[]).length, 1);

    const netRes = await invokeRoute('GET', '/api/browser/network?failedOnly=1');
    assert.equal(netRes.status, 200);
    assert.equal((netRes.body.entries as unknown[]).length, 1);

    const policyRes = await invokeRoute('POST', '/api/browser/dialogs/policy');
    assert.equal(policyRes.status, 200);
    assert.deepEqual(policyRes.body.policy, { action: 'accept', promptText: 'yes' });

    const dialogsRes = await invokeRoute('GET', '/api/browser/dialogs');
    assert.equal(dialogsRes.status, 200);
    assert.equal((dialogsRes.body.entries as unknown[]).length, 1);

    await mgr.stop();
  } finally {
    await mockCdp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CftInstaller prefers official Google upstream, falls back to SHA-256-verified npmmirror, refuses tampered/unverified mirror archives, and detects installed CfT', async () => {
  assert.equal(resolveCftPlatform('darwin', 'arm64'), 'mac-arm64');
  assert.equal(resolveCftPlatform('darwin', 'x64'), 'mac-x64');
  assert.equal(resolveCftPlatform('win32', 'x64'), 'win64');
  assert.equal(resolveCftPlatform('linux', 'arm64'), 'linux-arm64');

  // All 6 platforms must carry pinned 64-hex official Google SHA-256 digests
  for (const plat of ['mac-arm64', 'mac-x64', 'win64', 'win32', 'linux64', 'linux-arm64'] as const) {
    assert.match(CFT_EXPECTED_SHA256[plat], /^[0-9a-f]{64}$/, `Pinned SHA-256 required for ${plat}`);
  }

  // Default order: Google official first, public npmmirror fallback second (zero Hi0 self-hosted binary mirror)
  const defaultUrls = buildCftDownloadUrls({
    version: CFT_PINNED_VERSION,
    cftPlatform: 'mac-arm64',
  });
  assert.deepEqual(defaultUrls, [
    `${CFT_UPSTREAM_BASE_URL}/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`,
    `${CFT_FALLBACK_MIRROR_BASE_URL}/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`,
  ]);

  // Enterprise custom mirror override goes first when explicitly configured
  const customUrls = buildCftDownloadUrls({
    version: CFT_PINNED_VERSION,
    cftPlatform: 'mac-arm64',
    customMirrorBaseUrl: 'https://artifacts.corp.example/cft',
  });
  assert.deepEqual(customUrls, [
    `https://artifacts.corp.example/cft/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`,
    `${CFT_UPSTREAM_BASE_URL}/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`,
    `${CFT_FALLBACK_MIRROR_BASE_URL}/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`,
  ]);

  // Passing fallbackMirrorBaseUrl: null disables public fallback mirror
  assert.deepEqual(
    buildCftDownloadUrls({
      version: CFT_PINNED_VERSION,
      cftPlatform: 'mac-arm64',
      fallbackMirrorBaseUrl: null,
    }),
    [`${CFT_UPSTREAM_BASE_URL}/${CFT_PINNED_VERSION}/mac-arm64/chrome-mac-arm64.zip`],
  );

  const cacheDir = makeTempDir('hi0-cft-cache-');
  const staleDir = join(cacheDir, '140.0.0.0');
  mkdirSync(staleDir, { recursive: true });
  const goodZip = Buffer.from('PK\x03\x04mock-cft-archive-good');
  const badZip = Buffer.from('PK\x03\x04mock-cft-archive-corrupt');
  const goodSha = sha256Buf(goodZip);

  const requestedUrls: string[] = [];
  const fakeFetchFallbackSuccess: typeof fetch = async (input, init) => {
    const url = String(input);
    if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
      requestedUrls.push(url);
    }
    if (url.startsWith(CFT_UPSTREAM_BASE_URL)) {
      // Simulate Google official storage unreachable (e.g., Mainland China without proxy)
      return new Response('unavailable', { status: 503 });
    }
    return new Response(goodZip, { status: 200, headers: { 'content-length': String(goodZip.length) } });
  };

  try {
    // 1. Official upstream fails -> falls back to npmmirror -> passes SHA-256 verification -> extracts
    const installer = new CftInstaller({
      cacheDir,
      version: CFT_PINNED_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      expectedSha256ByPlatform: { 'mac-arm64': goodSha },
      fetchFn: fakeFetchFallbackSuccess,
      extractZipFn: async (_zipPath, destDir) => {
        const rel = resolveCftRelativeBinaryPath('mac-arm64');
        const target = join(destDir, ...rel);
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, '#!/bin/sh\necho cft\n', { mode: 0o755 });
      },
    });

    const snap = await installer.ensureInstalled();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.percent, 100);
    assert.ok(snap.binaryPath && existsSync(snap.binaryPath));
    assert.equal(requestedUrls.length, 2);
    assert.ok(requestedUrls[0]?.startsWith(CFT_UPSTREAM_BASE_URL));
    assert.ok(requestedUrls[1]?.startsWith(CFT_FALLBACK_MIRROR_BASE_URL));
    assert.equal(existsSync(staleDir), false, 'Old CfT version directory should be pruned');

    // 2. Tampered npmmirror payload must be rejected by SHA-256 and never extracted
    const tamperCache = makeTempDir('hi0-cft-tamper-');
    let extractedTamper = false;
    try {
      const tamperInstaller = new CftInstaller({
        cacheDir: tamperCache,
        version: CFT_PINNED_VERSION,
        platform: 'darwin',
        arch: 'arm64',
        expectedSha256ByPlatform: { 'mac-arm64': goodSha },
        fetchFn: async (input) => {
          const url = String(input);
          if (url.startsWith(CFT_UPSTREAM_BASE_URL)) return new Response('down', { status: 503 });
          return new Response(badZip, { status: 200, headers: { 'content-length': String(badZip.length) } });
        },
        extractZipFn: async () => {
          extractedTamper = true;
        },
      });
      const failSnap = await tamperInstaller.ensureInstalled();
      assert.equal(failSnap.phase, 'error');
      assert.match(failSnap.error || '', /SHA-256 mismatch/i);
      assert.equal(extractedTamper, false);
    } finally {
      rmSync(tamperCache, { recursive: true, force: true });
    }

    // 3. Custom unpinned version without SHA-256 refuses third-party public fallback mirror
    const unpinnedCache = makeTempDir('hi0-cft-unpinned-');
    const unpinnedReqs: string[] = [];
    try {
      const unpinnedInstaller = new CftInstaller({
        cacheDir: unpinnedCache,
        version: '999.0.0.0',
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: async (input) => {
          unpinnedReqs.push(String(input));
          return new Response('down', { status: 503 });
        },
      });
      const unpinnedSnap = await unpinnedInstaller.ensureInstalled();
      assert.equal(unpinnedSnap.phase, 'error');
      const uniqueUnpinnedUrls = Array.from(new Set(unpinnedReqs));
      assert.equal(uniqueUnpinnedUrls.length, 1, 'Must never hit unverified public fallback mirror without SHA-256');
      assert.ok(uniqueUnpinnedUrls[0]?.startsWith(CFT_UPSTREAM_BASE_URL));
    } finally {
      rmSync(unpinnedCache, { recursive: true, force: true });
    }

    // detectHostBrowser must pick installed CfT ahead of system Chrome/Edge
    const expectedCftBin = buildCftBinaryPath(cacheDir, CFT_PINNED_VERSION, 'mac-arm64', 'darwin');
    const resolved = resolveInstalledCftBinary({
      cacheDir,
      version: CFT_PINNED_VERSION,
      platform: 'darwin',
      arch: 'arm64',
    });
    assert.equal(resolved?.path, expectedCftBin);

    const detected = detectHostBrowser({
      platform: 'darwin',
      arch: 'arm64',
      cftCacheDir: cacheDir,
      env: {},
      existsSyncImpl: (p) =>
        p === expectedCftBin || p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    assert.equal(detected?.kind, 'cft');
    assert.equal(detected?.source, 'cft');

    // HI0_HOST_BROWSER_PREFER_SYSTEM=1 skips CfT cache cleanly
    const detectedSys = detectHostBrowser({
      platform: 'darwin',
      arch: 'arm64',
      cftCacheDir: cacheDir,
      env: { HI0_HOST_BROWSER_PREFER_SYSTEM: '1' },
      existsSyncImpl: (p) =>
        p === expectedCftBin || p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
    assert.equal(detectedSys?.kind, 'chrome');
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('HostBrowserManager prefers CftInstaller binary and falls back gracefully to system browser when CfT fails offline', async () => {
  const dir = makeTempDir('hi0-cft-mgr-');
  const mockCdp = await createMockCdpServer();
  const launchedBinaries: HostBrowserBinary[] = [];
  const systemBin: HostBrowserBinary = {
    path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    name: 'Google Chrome',
    kind: 'chrome',
    source: 'platform',
  };

  try {
    // Case 1: CfT succeeds -> launches CfT
    const okCft: CftInstallerLike = {
      getSnapshot: () => ({
        phase: 'ready',
        version: CFT_PINNED_VERSION,
        cftPlatform: 'mac-arm64',
        downloadedBytes: 100,
        totalBytes: 100,
        percent: 100,
        speedBps: 0,
        sourceUrl: `${CFT_UPSTREAM_BASE_URL}/mock.zip`,
        binaryPath: '/cache/cft/Google Chrome for Testing',
        error: null,
        updatedAt: Date.now(),
      }),
      getInstalledBinaryPath: () => '/cache/cft/Google Chrome for Testing',
      ensureInstalled: async () => okCft.getSnapshot(),
    };

    const mgr1 = new HostBrowserManager({
      profileDir: join(dir, 'p1'),
      downloadsDir: join(dir, 'd1'),
      spaceDir: dir,
      egressBrowserPort: 18999,
      cftInstaller: okCft,
      launchImpl: async (opts) => {
        launchedBinaries.push(opts.binary!);
        return createFakeLaunchedBrowser(mockCdp.wsUrl, mockCdp.port, opts.binary!);
      },
    });
    await mgr1.ensureStarted();
    assert.equal(launchedBinaries[0]?.kind, 'cft');
    assert.equal(launchedBinaries[0]?.source, 'cft');
    await mgr1.stop();

    // Case 2: CfT fails offline -> falls back cleanly to system binary
    const failingCft: CftInstallerLike = {
      getSnapshot: () => ({
        phase: 'error',
        version: CFT_PINNED_VERSION,
        cftPlatform: 'mac-arm64',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        speedBps: 0,
        sourceUrl: null,
        binaryPath: null,
        error: 'offline',
        updatedAt: Date.now(),
      }),
      getInstalledBinaryPath: () => null,
      ensureInstalled: async () => failingCft.getSnapshot(),
    };

    const mgr2 = new HostBrowserManager({
      profileDir: join(dir, 'p2'),
      downloadsDir: join(dir, 'd2'),
      spaceDir: dir,
      egressBrowserPort: 18999,
      cftInstaller: failingCft,
      env: { HI0_HOST_BROWSER_BIN: systemBin.path },
      launchImpl: async (opts) => {
        launchedBinaries.push(opts.binary!);
        return createFakeLaunchedBrowser(mockCdp.wsUrl, mockCdp.port, opts.binary ?? systemBin);
      },
    });
    // Force offline fallback path when explicit env isn't set by injecting detectedBinary check
    const mgr3 = new HostBrowserManager({
      profileDir: join(dir, 'p3'),
      downloadsDir: join(dir, 'd3'),
      spaceDir: dir,
      egressBrowserPort: 18999,
      cftInstaller: failingCft,
      binary: undefined,
      launchImpl: async (opts) => {
        launchedBinaries.push(opts.binary!);
        return createFakeLaunchedBrowser(mockCdp.wsUrl, mockCdp.port, opts.binary!);
      },
    });
    assert.equal(mgr2.isAvailable(), true);
    if (detectHostBrowser()) {
      await mgr3.ensureStarted();
      assert.notEqual(launchedBinaries[launchedBinaries.length - 1]?.source, 'cft');
      await mgr3.stop();
    }
  } finally {
    await mockCdp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildHostBrowserLaunchArgs disables Edge Sleeping Tabs and background JS throttling, and Code Mode SDK exposes diagnostics RPCs', () => {
  assert.ok(HOST_BROWSER_DISABLED_FEATURES.includes('msEdgeSleepingTabs'));
  assert.ok(HOST_BROWSER_DISABLED_FEATURES.includes('CalculateNativeWinOcclusion'));
  const args = buildHostBrowserLaunchArgs({ profileDir: '/tmp/hi0-test-prof', egressBrowserPort: 19999 });
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));

  assert.ok(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_browser_console__'));
  assert.ok(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_browser_network__'));
  assert.ok(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_browser_dialogs__'));
  const ref = getSdkQuickReference();
  assert.ok(ref.includes('hi0.ui.console('));
  assert.ok(ref.includes('hi0.ui.network('));
  assert.ok(ref.includes('hi0.ui.dialogs('));
});

const LIVE_BROWSER = detectHostBrowser();

test(
  'Live headless Chromium E2E: Shadow DOM + same-origin iframe piercing, alert() anti-deadlock, console & network capture',
  { skip: !LIVE_BROWSER },
  async () => {
    const dir = makeTempDir('hi0-live-e2e-');
    const server = http.createServer((req, res) => {
      if (req.url === '/frame.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body style="margin:0;padding:12px">
          <button id="iframe-btn" onclick="console.error('iframe-btn-clicked')">Inside Iframe</button>
          <input id="iframe-pw" type="password" value="s3cr3t" />
        </body></html>`);
        return;
      }
      if (req.url === '/api/fail') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end('{"error":"bad gateway"}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="margin:0;padding:16px">
        <div id="shadow-host"></div>
        <iframe id="child-frame" src="/frame.html" style="margin-top:24px;border:2px solid #ccc;padding:4px;width:300px;height:140px"></iframe>
        <script>
          const host = document.getElementById('shadow-host');
          const sr = host.attachShadow({ mode: 'open' });
          sr.innerHTML = '<button id="shadow-btn">Shadow Action</button><input id="shadow-pw" type="password" value="topsecret" />';
          sr.getElementById('shadow-btn').addEventListener('click', () => {
            console.warn('shadow-clicked');
            fetch('/api/fail').catch(() => {});
          });
          window.triggerAlert = () => { alert('Do not deadlock CDP'); return 'survived'; };
        </script>
      </body></html>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const egress = new HostEgressProxy({
      getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
      allowLoopbackForTest: true,
    });
    await egress.startBrowserListener(0);

    const mgr = new HostBrowserManager({
      profileDir: join(dir, 'profile'),
      downloadsDir: join(dir, 'downloads'),
      spaceDir: dir,
      egressProxy: egress,
      startupTimeoutMs: process.platform === 'win32' ? 60_000 : 30_000,
      isAllowedLoopbackUrl: (u) => u.hostname === '127.0.0.1' && Number(u.port) === port,
    });

    try {
      await mgr.ensureStarted();
      const tabs = await mgr.listTabs();
      const tabId = tabs.activeTabId ?? tabs.tabs[0]!.targetId;
      const nav = await mgr.navigate(tabId, `${baseUrl}/`);
      assert.equal(nav.ok, true);

      // Wait for iframe + shadow button using CDP_WAIT_CONDITION_EXPRESSION
      const waitRes = await mgr.cdpCommand<{ result?: { value?: { matched?: boolean } } }>(
        'Runtime.evaluate',
        {
          expression: `(${CDP_WAIT_CONDITION_EXPRESSION})('Inside Iframe', '#shadow-btn', '', 2500)`,
          awaitPromise: true,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(waitRes.ok, true);
      assert.equal(waitRes.result?.result?.value?.matched, true);

      // Observe DOM across both Shadow DOM and same-origin iframe
      const obsRes = await mgr.cdpCommand<{
        result?: {
          value?: {
            nodes: Array<{ role: string; name: string; x: number; y: number }>;
            textSample: string;
          };
        };
      }>(
        'Runtime.evaluate',
        {
          expression: `(${OBSERVE_EXPRESSION})('snap-1', 60, '')`,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(obsRes.ok, true);
      const obsVal = obsRes.result?.result?.value;
      assert.ok(obsVal, 'OBSERVE_EXPRESSION should return snapshot');
      const shadowIdx = obsVal.nodes.findIndex((n) => n.name === 'Shadow Action');
      const iframeIdx = obsVal.nodes.findIndex((n) => n.name === 'Inside Iframe');
      assert.ok(shadowIdx >= 0, `Expected Shadow Action button in nodes: ${JSON.stringify(obsVal.nodes)}`);
      assert.ok(iframeIdx >= 0, `Expected Inside Iframe button in nodes: ${JSON.stringify(obsVal.nodes)}`);
      assert.ok(obsVal.textSample.includes('Inside Iframe'));

      // Verify SCROLL_REF_INTO_VIEW_EXPRESSION resolves hitMatches=true for BOTH Shadow DOM and iframe nodes
      const shadowScroll = await mgr.cdpCommand<{
        result?: { value?: { x: number; y: number; inViewport: boolean; hitMatches: boolean } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(${SCROLL_REF_INTO_VIEW_EXPRESSION})('snap-1', 'n${shadowIdx + 1}', 'button', 'Shadow Action')`,
          awaitPromise: true,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(shadowScroll.result?.result?.value?.hitMatches, true);

      const iframeScroll = await mgr.cdpCommand<{
        result?: { value?: { x: number; y: number; inViewport: boolean; hitMatches: boolean } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(${SCROLL_REF_INTO_VIEW_EXPRESSION})('snap-1', 'n${iframeIdx + 1}', 'button', 'Inside Iframe')`,
          awaitPromise: true,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(iframeScroll.result?.result?.value?.hitMatches, true);

      // Click Shadow button via real CDP mouse events -> triggers console.warn + 502 fetch
      const sx = shadowScroll.result!.result!.value!.x;
      const sy = shadowScroll.result!.result!.value!.y;
      await mgr.dispatchInput({ type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1 }, tabId);
      await mgr.dispatchInput({ type: 'mouseReleased', x: sx, y: sy, button: 'left', clickCount: 1 }, tabId);

      // Click Iframe button via translated top-level coordinates -> triggers console.error
      const ix = iframeScroll.result!.result!.value!.x;
      const iy = iframeScroll.result!.result!.value!.y;
      await mgr.dispatchInput({ type: 'mousePressed', x: ix, y: iy, button: 'left', clickCount: 1 }, tabId);
      await mgr.dispatchInput({ type: 'mouseReleased', x: ix, y: iy, button: 'left', clickCount: 1 }, tabId);

      await new Promise((r) => setTimeout(r, 250));

      const cLogs = mgr.getConsoleLogs({ targetId: tabId });
      assert.ok(
        cLogs.entries.some((e) => e.level === 'warning' && e.text.includes('shadow-clicked')),
        `Expected shadow-clicked warning, got: ${JSON.stringify(cLogs.entries)}`,
      );
      assert.ok(
        cLogs.entries.some((e) => e.level === 'error' && e.text.includes('iframe-btn-clicked')),
        `Expected iframe-btn-clicked error, got: ${JSON.stringify(cLogs.entries)}`,
      );

      const nLogs = mgr.getNetworkLogs({ targetId: tabId, failedOnly: true });
      assert.ok(
        nLogs.entries.some((e) => e.status === 502 && e.url.includes('/api/fail')),
        `Expected 502 /api/fail entry, got: ${JSON.stringify(nLogs.entries)}`,
      );

      // Verify sensitive password inputs inside BOTH Shadow DOM and iframe are captured for screenshot redaction
      const sensRes = await mgr.cdpCommand<{
        result?: { value?: { sensitiveRects: Array<{ x: number; y: number; width: number; height: number }> } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(${SENSITIVE_RECTS_PROBE_EXPRESSION})(false)`,
          returnByValue: true,
        },
        tabId,
      );
      assert.equal(sensRes.result?.result?.value?.sensitiveRects.length, 2);

      // Verify alert() does NOT deadlock Runtime.evaluate!
      const alertRes = await mgr.cdpCommand<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        { expression: 'window.triggerAlert()', returnByValue: true },
        tabId,
      );
      assert.equal(alertRes.ok, true);
      assert.equal(alertRes.result?.result?.value, 'survived');
      const dLogs = mgr.getDialogLogs({ targetId: tabId });
      assert.ok(dLogs.entries.some((d) => d.message === 'Do not deadlock CDP'));
    } finally {
      await mgr.stop();
      await egress.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      }
    }
  },
);

test('CftInstaller uses parallel range downloads when supported, falls back to single-stream otherwise, skips computeFileSha256 on fresh downloads, and rejects tampered archives', async (t) => {
  const parallelCache = makeTempDir('hi0-cft-parallel-');
  const fallbackCache = makeTempDir('hi0-cft-fallback-single-');
  const tamperCache = makeTempDir('hi0-cft-parallel-tamper-');
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 29 + 1) & 0xff;
    const expectedSha = sha256Buf(payload);

    const readStreamPaths: string[] = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    t.mock.method(fs, 'createReadStream', (p: Parameters<typeof fs.createReadStream>[0], opts?: Parameters<typeof fs.createReadStream>[1]) => {
      readStreamPaths.push(String(p));
      return realCreateReadStream(p, opts);
    });

    const extractStub = async (_zipPath: string, destDir: string) => {
      const rel = resolveCftRelativeBinaryPath('mac-arm64');
      const target = join(destDir, ...rel);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, '#!/bin/sh\necho cft\n', { mode: 0o755 });
    };

    // 1. Server supports Accept-Ranges: bytes -> parallel range download + inline SHA-256 (0 computeFileSha256 reads)
    const rangeHeaders: string[] = [];
    let headCalls = 0;
    const parallelInstaller = new CftInstaller({
      cacheDir: parallelCache,
      version: CFT_PINNED_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      fallbackMirrorBaseUrl: null,
      expectedSha256ByPlatform: { 'mac-arm64': expectedSha },
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      parallelConcurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          headCalls += 1;
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        rangeHeaders.push(range);
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m, `Expected Range header, got: ${range}`);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
      extractZipFn: extractStub,
    });

    const snap = await parallelInstaller.ensureInstalled();
    assert.equal(snap.phase, 'ready');
    assert.equal(headCalls, 1);
    assert.equal(rangeHeaders.length, 4);
    assert.equal(readStreamPaths.length, 0, 'Fresh parallel CfT download must skip computeFileSha256');
    assert.equal(
      existsSync(join(parallelCache, CFT_PINNED_VERSION, 'chrome-mac-arm64.zip.chunks.json')),
      false,
      'Chunk metadata must be cleaned up after verification',
    );

    // 2. Server does NOT support Accept-Ranges: bytes -> falls back cleanly to single-stream + inline SHA-256
    let fallbackHeadCalls = 0;
    let fallbackGetCalls = 0;
    const fallbackInstaller = new CftInstaller({
      cacheDir: fallbackCache,
      version: CFT_PINNED_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      fallbackMirrorBaseUrl: null,
      expectedSha256ByPlatform: { 'mac-arm64': expectedSha },
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      parallelConcurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          fallbackHeadCalls += 1;
          return new Response(null, {
            status: 200,
            headers: { 'content-length': String(payload.length) },
          });
        }
        fallbackGetCalls += 1;
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        });
      },
      extractZipFn: extractStub,
    });

    const snap2 = await fallbackInstaller.ensureInstalled();
    assert.equal(snap2.phase, 'ready');
    assert.equal(fallbackHeadCalls, 1);
    assert.equal(fallbackGetCalls, 1);
    assert.equal(readStreamPaths.length, 0, 'Fresh single-stream fallback CfT download must skip computeFileSha256');

    // 3. Tampered parallel payload must be rejected before extraction and clean up zip + chunks metadata
    const tampered = Buffer.from(payload);
    tampered[2048] ^= 0xff;
    let extractedTampered = false;
    const tamperInstaller = new CftInstaller({
      cacheDir: tamperCache,
      version: CFT_PINNED_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      fallbackMirrorBaseUrl: null,
      expectedSha256ByPlatform: { 'mac-arm64': expectedSha },
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      parallelConcurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(tampered.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = tampered.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${tampered.length}`,
          },
        });
      },
      extractZipFn: async () => {
        extractedTampered = true;
      },
    });

    const snap3 = await tamperInstaller.ensureInstalled();
    assert.equal(snap3.phase, 'error');
    assert.match(snap3.error ?? '', /SHA-256 mismatch/i);
    assert.equal(extractedTampered, false);
    assert.equal(existsSync(join(tamperCache, CFT_PINNED_VERSION, 'chrome-mac-arm64.zip')), false);
    assert.equal(existsSync(join(tamperCache, CFT_PINNED_VERSION, 'chrome-mac-arm64.zip.chunks.json')), false);
  } finally {
    rmSync(parallelCache, { recursive: true, force: true });
    rmSync(fallbackCache, { recursive: true, force: true });
    rmSync(tamperCache, { recursive: true, force: true });
  }
});

test('resolveWindowsTarExecutable prefers SystemRoot/WINDIR System32 tar.exe and falls back to bare tar when absent', () => {
  const seenPaths: string[] = [];
  const existsAlways = (p: string): boolean => {
    seenPaths.push(p);
    return true;
  };

  assert.equal(
    resolveWindowsTarExecutable({ SystemRoot: 'D:\\Windows', WINDIR: 'E:\\Windows' }, existsAlways),
    'D:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsTarExecutable({ SYSTEMROOT: 'E:\\WinNT' }, existsAlways),
    'E:\\WinNT\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsTarExecutable({ WINDIR: 'F:\\Windows' }, existsAlways),
    'F:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsTarExecutable({ windir: 'G:\\Windows' }, existsAlways),
    'G:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveWindowsTarExecutable({ SystemRoot: '   ' }, existsAlways),
    'C:\\Windows\\System32\\tar.exe',
  );
  assert.equal(resolveWindowsTarExecutable({}, existsAlways), 'C:\\Windows\\System32\\tar.exe');
  assert.deepEqual(seenPaths, [
    'D:\\Windows\\System32\\tar.exe',
    'E:\\WinNT\\System32\\tar.exe',
    'F:\\Windows\\System32\\tar.exe',
    'G:\\Windows\\System32\\tar.exe',
    'C:\\Windows\\System32\\tar.exe',
    'C:\\Windows\\System32\\tar.exe',
  ]);

  // Missing tar.exe (e.g., older Windows builds before 1803) falls back safely to bare `tar`
  assert.equal(resolveWindowsTarExecutable({ SystemRoot: 'C:\\Windows' }, () => false), 'tar');
});

test('CftInstaller defaults fetchFn to proxyFetch when omitted and preserves explicit overrides', () => {
  const cacheDir = makeTempDir('hi0-cft-proxy-default-');
  try {
    const defaultInstaller = new CftInstaller({
      cacheDir,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(
      (defaultInstaller as unknown as { fetchFn: typeof fetch }).fetchFn,
      proxyFetch,
      'CftInstaller must default fetchFn to proxyFetch',
    );

    const customFetch: typeof fetch = async () => new Response('ok', { status: 200 });
    const customInstaller = new CftInstaller({
      cacheDir,
      platform: 'win32',
      arch: 'x64',
      fetchFn: customFetch,
    });
    assert.equal(
      (customInstaller as unknown as { fetchFn: typeof fetch }).fetchFn,
      customFetch,
      'CftInstaller must preserve explicit fetchFn override',
    );
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
