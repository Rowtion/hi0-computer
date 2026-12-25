import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import type { HostBrowserRuntimeBridge } from '../src/host-browser-routes.js';
import { InputArbiter } from '../src/index.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import { createMcpRuntime, type McpVmController } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';
import { AppleContainerVmDriver, type CdpTarget } from '../src/vm-driver.js';

async function startMockLauncher(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeBaseVm(overrides: Partial<McpVmController> = {}): McpVmController {
  return {
    status: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    ensureRunning: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    launchApp: async (app: string) => ({ ok: true, app, pid: 1001 }),
    reset: async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    }),
    ...overrides,
  };
}

function makeHostBrowser(overrides: Partial<HostBrowserRuntimeBridge> = {}): HostBrowserRuntimeBridge {
  return {
    isEnabled: () => true,
    isRunning: () => true,
    getActiveSurface: () => 'host-browser',
    launchApp: async () => null,
    markWaylandActive: () => {},
    shouldPreferForDesktopScreenshot: () => true,
    shouldRouteDefaultCdp: () => true,
    hasTrackedTarget: () => false,
    cdpTargets: async () => [],
    cdpCommand: async <T = unknown>(_method: string, _params?: Record<string, unknown>, targetId?: string) => ({
      ok: true,
      targetId: targetId ?? 'host-1',
      result: {} as T,
    }),
    cdpBatch: async (commands, targetId) => ({
      ok: true,
      targetId: targetId ?? 'host-1',
      results: commands.map(() => ({})),
    }),
    ...overrides,
  };
}

for (const statusCode of [404, 405, 501] as const) {
  test(`AppleContainerVmDriver.cdpTargets caches HTTP ${statusCode} and sends zero subsequent requests`, async () => {
    let requestCount = 0;
    const launcher = await startMockLauncher((req, res) => {
      if ((req.url ?? '').startsWith('/cdp/targets')) {
        requestCount += 1;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `status ${statusCode}` }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const driver = new AppleContainerVmDriver({ launcherPort: launcher.port });
      assert.equal(driver.isCdpTargetsKnownUnsupported(), false);

      const first = await driver.cdpTargets();
      assert.deepEqual(first, []);
      assert.equal(requestCount, 1);
      assert.equal(driver.isCdpTargetsKnownUnsupported(), true);

      // Repeated calls (default and explicit port) must not issue network requests
      assert.deepEqual(await driver.cdpTargets(), []);
      assert.deepEqual(await driver.cdpTargets(9230), []);
      assert.equal(requestCount, 1);

      // Port validation still runs even when cached as unsupported
      await assert.rejects(() => driver.cdpTargets(80), /Invalid cdpPort/);
      assert.equal(requestCount, 1);
    } finally {
      await launcher.close();
    }
  });
}

test('invalidateProbeCache clears cached unsupported flag and allows re-probing launcher', async () => {
  let requestCount = 0;
  let respondOk = false;
  const launcher = await startMockLauncher((req, res) => {
    if ((req.url ?? '').startsWith('/cdp/targets')) {
      requestCount += 1;
      if (!respondOk) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          targets: [{ targetId: 'guest-1', type: 'page', title: 'Upgraded Guest', url: 'https://example.com' }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const driver = new AppleContainerVmDriver({ launcherPort: launcher.port });
    assert.deepEqual(await driver.cdpTargets(), []);
    assert.equal(requestCount, 1);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), true);

    // Cached before invalidation
    assert.deepEqual(await driver.cdpTargets(), []);
    assert.equal(requestCount, 1);

    // Simulate VM restart/reset invalidating probe cache
    respondOk = true;
    driver.invalidateProbeCache();
    assert.equal(driver.isCdpTargetsKnownUnsupported(), false);

    const targets = await driver.cdpTargets();
    assert.equal(requestCount, 2);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), false);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.targetId, 'guest-1');
  } finally {
    await launcher.close();
  }
});

test('invalidateProbeCache prevents in-flight 404 from poisoning the next cache generation', async () => {
  let releaseFirstRequest: (() => void) | null = null;
  let requestCount = 0;
  const launcher = await startMockLauncher((req, res) => {
    if ((req.url ?? '').startsWith('/cdp/targets')) {
      requestCount += 1;
      if (requestCount === 1) {
        releaseFirstRequest = () => {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          targets: [{ targetId: 'post-restart', type: 'page', title: 'Fresh', url: 'https://example.org' }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const driver = new AppleContainerVmDriver({ launcherPort: launcher.port });
    const firstProbe = driver.cdpTargets();

    // Wait until the first request has reached the server
    const deadline = Date.now() + 2_000;
    while (!releaseFirstRequest && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseFirstRequest, 'first request should reach mock launcher');

    // Invalidate cache while the first 404 is still in flight
    driver.invalidateProbeCache();
    (releaseFirstRequest as () => void)();
    assert.deepEqual(await firstProbe, []);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), false);

    // Subsequent call must re-probe and receive the new 200 response
    const targets = await driver.cdpTargets();
    assert.equal(requestCount, 2);
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.targetId, 'post-restart');
  } finally {
    await launcher.close();
  }
});

test('transient network errors and HTTP 500 responses do not latch the unsupported cache', async () => {
  // 1. Transient connection refused error (closed port)
  const closedServer = await startMockLauncher((_req, res) => {
    res.writeHead(200);
    res.end();
  });
  const deadPort = closedServer.port;
  await closedServer.close();

  const driver = new AppleContainerVmDriver({ launcherPort: deadPort });
  await assert.rejects(() => driver.cdpTargets());
  assert.equal(driver.isCdpTargetsKnownUnsupported(), false);

  // 2. HTTP 500 followed by recovery to HTTP 200
  let attempt = 0;
  const launcher = await startMockLauncher((req, res) => {
    if ((req.url ?? '').startsWith('/cdp/targets')) {
      attempt += 1;
      if (attempt === 1) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'temporary internal error' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          targets: [{ targetId: 'recovered-1', type: 'page', title: 'Recovered', url: 'https://example.com' }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    driver.launcherPort = launcher.port;
    const first = await driver.cdpTargets();
    assert.deepEqual(first, []);
    assert.equal(attempt, 1);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), false);

    const second = await driver.cdpTargets();
    assert.equal(attempt, 2);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), false);
    assert.equal(second.length, 1);
    assert.equal(second[0]?.targetId, 'recovered-1');
  } finally {
    await launcher.close();
  }
});

test('listCdpTargets executes hostBrowser.cdpTargets and vm.cdpTargets concurrently and preserves deduplication order', async () => {
  // Use a two-party barrier: neither hostBrowser nor vm can resolve until BOTH have started.
  // If listCdpTargets awaited them sequentially, this would time out instead of completing immediately.
  let hostStarted = false;
  let vmStarted = false;
  let releaseBoth!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    releaseBoth = resolve;
  });

  const checkBarrier = () => {
    if (hostStarted && vmStarted) {
      releaseBoth();
    }
  };

  const hostTargets: CdpTarget[] = [
    { targetId: 'shared-1', type: 'page', title: 'Host Shared', url: 'https://host.example/shared' },
    { targetId: 'host-only', type: 'page', title: 'Host Only', url: 'https://host.example/only' },
  ];
  const vmTargets: CdpTarget[] = [
    { targetId: 'shared-1', type: 'page', title: 'VM Duplicate', url: 'https://vm.example/shared' },
    { targetId: 'vm-only', type: 'page', title: 'VM Only', url: 'https://vm.example/only' },
  ];

  const hostBrowser = makeHostBrowser({
    cdpTargets: async () => {
      hostStarted = true;
      checkBarrier();
      await Promise.race([
        bothStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('hostBrowser.cdpTargets waited sequentially for vm.cdpTargets')), 500),
        ),
      ]);
      return hostTargets;
    },
  });

  const vm = makeBaseVm({
    cdpTargets: async () => {
      vmStarted = true;
      checkBarrier();
      await Promise.race([
        bothStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('vm.cdpTargets was not started concurrently with hostBrowser.cdpTargets')), 500),
        ),
      ]);
      return vmTargets;
    },
  });

  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const runtime = createMcpRuntime({ arbiter, vm, hostBrowser });

  const res = await runtime.executeTool('app_list', {});
  assert.equal(res.ok, true);
  assert.equal(hostStarted, true);
  assert.equal(vmStarted, true);

  const cdpTargets = (res.data as { cdpTargets: CdpTarget[] }).cdpTargets;
  assert.deepEqual(
    cdpTargets.map((t) => ({ targetId: t.targetId, title: t.title })),
    [
      { targetId: 'shared-1', title: 'Host Shared' },
      { targetId: 'host-only', title: 'Host Only' },
      { targetId: 'vm-only', title: 'VM Only' },
    ],
  );
});

test('mcp-runtime skips guest CDP probes in listCdpTargets and resolveUseHostBrowserForCdp once unsupported is cached', async () => {
  let launcherRequests = 0;
  const launcher = await startMockLauncher((req, res) => {
    if ((req.url ?? '').startsWith('/cdp/targets')) {
      launcherRequests += 1;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'removed' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, apps: [] }));
  });

  try {
    const driver = new AppleContainerVmDriver({ launcherPort: launcher.port });
    driver.status = async () => ({
      runtime: 'apple-container',
      vmName: 'test-vm',
      image: 'hi0-runtime:test',
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/tmp/hi0-test',
      apps: [],
    });

    let hostCdpTargetsCalls = 0;
    const hostBatchTargets: string[] = [];
    const hostBrowser = makeHostBrowser({
      hasTrackedTarget: () => false,
      cdpTargets: async () => {
        hostCdpTargetsCalls += 1;
        return [{ targetId: 'host-1', type: 'page', title: 'Host Tab', url: 'https://example.com' }];
      },
      cdpBatch: async (commands, targetId) => {
        hostBatchTargets.push(targetId ?? '');
        return { ok: true, targetId: targetId ?? 'host-1', results: commands.map(() => ({})) };
      },
    });

    const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
    const runtime = createMcpRuntime({ arbiter, vm: driver, hostBrowser });

    // First app_list probes launcher once and caches 404
    const firstList = await runtime.executeTool('app_list', {});
    assert.equal(firstList.ok, true);
    assert.equal(launcherRequests, 1);
    assert.equal(driver.isCdpTargetsKnownUnsupported(), true);

    // Steady-state app_list calls send zero HTTP requests to /cdp/targets
    for (let i = 0; i < 4; i++) {
      const nextList = await runtime.executeTool('app_list', {});
      assert.equal(nextList.ok, true);
    }
    assert.equal(launcherRequests, 1);

    // resolveUseHostBrowserForCdp skips both hostBrowser.cdpTargets and vm.cdpTargets when guest CDP is unsupported
    hostCdpTargetsCalls = 0;
    const click = await runtime.executeTool('ui_pointer', {
      action: 'click',
      channel: 'cdp',
      targetId: 'untracked-host-popup',
      x: 40,
      y: 40,
    });
    assert.equal(click.ok, true);
    assert.equal(hostCdpTargetsCalls, 0);
    assert.equal(launcherRequests, 1);
    assert.deepEqual(hostBatchTargets, ['untracked-host-popup']);
  } finally {
    await launcher.close();
  }
});

test('managed-live-ws skips vm.cdpTargets fallback when vm.isCdpTargetsKnownUnsupported() is true', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-live-cdp-unsupported-'));
  const closers: Array<() => Promise<void> | void> = [];

  try {
    let upstreamClient: WebSocket | null = null;
    const upstreamWss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => upstreamWss.once('listening', resolve));
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate();
      await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
    });

    upstreamWss.on('connection', (ws) => {
      upstreamClient = ws;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.event_type === 'interaction.create') {
          ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_unsup_1' }));
        }
      });
    });

    const hub = await createHubServer({
      port: 0,
      host: '127.0.0.1',
      baseDataDir: join(tmpDir, 'data'),
      workspaceDir: join(tmpDir, 'workspace'),
      initialControlState: 'AGENT_CONTROL',
    });
    closers.push(() => hub.close());

    await hub.managedAgentHost.updateProviderConfig({
      provider: 'gemini',
      apiKey: 'AIzaSyVmUnsupportedTest000000001',
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1beta`,
      setActive: true,
    });

    let synthCalled = false;
    hub.managedAgentHost.synthesizeIntelligentUi = async (sid, opts) => {
      synthCalled = true;
      return {
        ok: true,
        outputId: opts.outputId ?? 'iui_unsup',
        sessionId: sid,
        mode: 'dashboard',
        rawText: JSON.stringify({
          type: 'dashboard',
          title: 'Unsupported Guest CDP Digest',
          summary: 'Done.',
          sections: [],
        }),
        durationMs: 2,
        model: 'gemini-3.1-pro',
      };
    };

    let vmTargetsCalls = 0;
    const testHttp = createServer();
    await new Promise<void>((resolve) => testHttp.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (testHttp.address() as AddressInfo).port;
    const liveCtrl = createManagedLiveWebSocketController({
      host: hub.managedAgentHost,
      getServerPort: () => livePort,
      authenticateRequest: () => ({ kind: 'session', canControl: true }),
      arbiter: hub.arbiter,
      stageVisionIntervalMs: 60_000,
      hostBrowser: {
        isEnabled: () => true,
        isRunning: () => false,
        launchApp: async () => ({ ok: true, app: 'chromium', pid: 1234 }),
        cdpTargets: async () => [],
        cdpCommand: async () => ({ ok: false, error: 'not running' }),
      },
      vm: {
        launchApp: async (app) => ({ ok: true, app, pid: 5678 }),
        isCdpTargetsKnownUnsupported: () => true,
        cdpTargets: async () => {
          vmTargetsCalls += 1;
          return [];
        },
        cdpCommand: (async () => ({ ok: false, error: 'unsupported' })) as never,
      },
    });
    testHttp.on('upgrade', (req, socket, head) => {
      const u = new URL(req.url ?? '/', `http://127.0.0.1:${livePort}`);
      liveCtrl.handleUpgrade(req, socket, head, u);
    });
    closers.push(async () => {
      await liveCtrl.close();
      await new Promise<void>((resolve) => testHttp.close(() => resolve()));
    });

    const browserMsgs: Record<string, unknown>[] = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${livePort}/api/managed/live`, {
      headers: { Origin: `http://127.0.0.1:${livePort}` },
    });
    closers.push(async () => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (raw) => {
      browserMsgs.push(JSON.parse(String(raw)) as Record<string, unknown>);
    });

    const waitUntil = async (pred: () => boolean, label: string) => {
      const deadline = Date.now() + 3_000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await waitUntil(
      () => browserMsgs.some((m) => m.type === 'live.ready') && Boolean(upstreamClient),
      'live.ready',
    );

    (upstreamClient as unknown as WebSocket).send(
      JSON.stringify({
        event_type: 'function_call',
        call_id: 'fc_unsup_1',
        name: 'synthesize_intelligent_ui',
        arguments: {
          goal: 'Summarize current work',
          title: 'Unsupported Guest CDP Digest',
          kind: 'dashboard',
        },
      }),
    );

    await waitUntil(
      () => synthCalled && browserMsgs.some((m) => m.type === 'live.output' && m.final === true),
      'live.output completion',
    );

    assert.equal(vmTargetsCalls, 0, 'must skip vm.cdpTargets when isCdpTargetsKnownUnsupported() is true');
    clientWs.close();
  } finally {
    for (const close of closers.reverse()) {
      await close();
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
