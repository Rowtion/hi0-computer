import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ActivityEntry, HubServerEvent, ToolResponse } from '@hi0/protocol';
import { InputArbiter } from '../src/arbiter.js';
import { DeclaredOutputsStore } from '../src/declared-outputs.js';
import { createMcpActionRunner } from '../src/mcp-action-runner.js';
import { createMcpRuntime } from '../src/mcp-runtime.js';
import { createHubServer } from '../src/server.js';
import type { ShadowCompositor } from '../src/shadow-compositor.js';
import { ShellRunRegistry } from '../src/shell-stream.js';
import { OsUserManager } from '../src/users.js';
import type { VmStatus } from '../src/vm-driver.js';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSampleVmStatus(overrides: Partial<VmStatus> = {}): VmStatus {
  return {
    runtime: 'docker',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    guestArch: 'amd64',
    vmRunning: true,
    waylandReady: true,
    firewallActive: true,
    blockedCidrs: [],
    resources: {
      cpuCores: 4,
      memoryTotalMb: 4096,
      memoryAvailableMb: 2048,
      diskTotalGb: 100,
      diskFreeGb: 48,
    },
    workspaceDir: '/workspace',
    linkedFolders: [],
    apps: [
      {
        id: 'chromium',
        title: 'Chromium',
        kind: 'desktop',
        installed: true,
        preinstalled: true,
        running: true,
        pid: 1234,
      },
    ],
    ...overrides,
  };
}

function createRunnerHarness(opts: {
  workspaceDir: string;
  executeTool: (tool: string, input: Record<string, unknown>) => Promise<ToolResponse<unknown>>;
  listOutputsWithOwners: () => Promise<
    Array<{
      path: string;
      name: string;
      title?: string;
      area: 'out';
      size: number;
      mtimeMs: number;
      isDirectory: boolean;
    }>
  >;
}) {
  const activityLog: ActivityEntry[] = [];
  const controlEvents: HubServerEvent[] = [];
  const activityEvents: unknown[] = [];
  const outputOwners = new Map<string, { userId: string; displayName: string; color: string }>();

  return createMcpActionRunner({
    autoYieldOnAgentTask: false,
    workspaceDir: opts.workspaceDir,
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    osUsers: new OsUserManager(),
    shellRuns: new ShellRunRegistry(),
    declaredOutputs: new DeclaredOutputsStore({ getSpaceDir: () => opts.workspaceDir }),
    outputOwners,
    activityLog,
    activeCodeModeAborts: new Set(),
    getMcpRuntime: () =>
      ({ executeTool: opts.executeTool }) as unknown as ReturnType<typeof createMcpRuntime>,
    getShadow: () => undefined,
    getSessionTracker: () => null,
    getCurrentSpaceState: () => ({
      initialized: true,
      spaceDir: opts.workspaceDir,
      defaultSpaceDir: opts.workspaceDir,
      linkedFolders: [],
    }),
    getEffectiveSpaceRoots: () => [],
    getNetworkEgressPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    getOrCreateCodeModeDispatcher: () => null,
    recordMcpClient: () => 'test-client',
    listOutputsWithOwners: opts.listOutputsWithOwners,
    findLinkedFolderForHostPath: () => ({ approved: false }),
    requestHostFolderLinkFromMcp: async () => ({ approved: false, reason: 'denied' }),
    isFolderApprovalTakeoverActive: () => false,
    setFolderApprovalTakeoverActive: () => {},
    hasPendingFolderLinkRequests: () => false,
    cancelAllPendingFolderLinkRequests: () => {},
    getLastHumanClientId: () => 'human',
    setLastHumanClientId: () => {},
    clearExternalAgentIdleTimer: () => {},
    incrementActiveExternalAgentTools: () => {},
    decrementActiveExternalAgentTools: () => 0,
    scheduleExternalAgentIdleYield: () => {},
    nextSeq: () => controlEvents.length + 1,
    makeStateEvent: () => ({
      type: 'session.state',
      seq: 1,
      state: 'AGENT_CONTROL',
      epoch: 0,
      controllerClientId: null,
      locked: false,
    }),
    broadcastControlEvent: (ev) => {
      controlEvents.push(ev);
    },
    broadcastActivityEvent: (ev) => {
      activityEvents.push(ev);
    },
    hasActivitySubscribers: () => false,
  });
}

test('hi0_search runs app_list and listOutputsWithOwners concurrently', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-search-parallel-'));
  try {
    const appListDeferred = createDeferred<ToolResponse<unknown>>();
    const outputsDeferred = createDeferred<
      Array<{
        path: string;
        name: string;
        title?: string;
        area: 'out';
        size: number;
        mtimeMs: number;
        isDirectory: boolean;
      }>
    >();
    let appListStarted = false;
    let outputsStarted = false;

    const { runMcpTool } = createRunnerHarness({
      workspaceDir: tmp,
      executeTool: async (tool) => {
        if (tool === 'app_list') {
          appListStarted = true;
          return appListDeferred.promise;
        }
        throw new Error(`unexpected tool ${tool}`);
      },
      listOutputsWithOwners: () => {
        outputsStarted = true;
        return outputsDeferred.promise;
      },
    });

    const searchPromise = runMcpTool(
      'hi0_search',
      { query: 'browser' },
      { userId: 'admin', trustedInternalAdmin: true },
    );
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(appListStarted, true, 'hi0_search must start app_list');
    assert.equal(
      outputsStarted,
      true,
      'hi0_search must start listOutputsWithOwners concurrently before app_list resolves',
    );

    outputsDeferred.resolve([
      {
        path: '/workspace/out/report.md',
        name: 'report.md',
        title: 'Summary Report',
        area: 'out',
        size: 128,
        mtimeMs: Date.now(),
        isDirectory: false,
      },
    ]);
    appListDeferred.resolve({
      ok: true,
      epoch: 1,
      controlState: 'AGENT_CONTROL',
      disposition: { delivery: 'confirmed', retry: 'safe' },
      data: {
        vmRunning: true,
        waylandReady: true,
        apps: [{ id: 'chromium', title: 'Chromium', running: true }],
        windows: [],
      },
    });

    const res = await searchPromise;
    assert.equal(res.ok, true);
    const data = res.data as {
      vmReady: boolean;
      recentDeliverables: Array<{ path: string; title: string }>;
      apps: Array<{ id: string; title?: string; running?: boolean }>;
    };
    assert.equal(data.vmReady, true);
    assert.deepEqual(data.recentDeliverables, [
      { path: '/workspace/out/report.md', title: 'Summary Report' },
    ]);
    assert.deepEqual(data.apps, [{ id: 'chromium', title: 'Chromium', running: true }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hi0_search preserves HUMAN_IN_CONTROL short-circuit without leaking unhandled rejections', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-search-human-control-'));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const outputsDeferred = createDeferred<
      Array<{
        path: string;
        name: string;
        area: 'out';
        size: number;
        mtimeMs: number;
        isDirectory: boolean;
      }>
    >();

    const humanBlockedRes: ToolResponse<unknown> = {
      ok: false,
      epoch: 3,
      controlState: 'HUMAN_TAKEOVER',
      disposition: { delivery: 'not_delivered', retry: 'safe' },
      error: {
        code: 'HUMAN_IN_CONTROL',
        message: 'Human currently holds control',
      },
    };

    const { runMcpTool } = createRunnerHarness({
      workspaceDir: tmp,
      executeTool: async (tool) => {
        assert.equal(tool, 'app_list');
        return humanBlockedRes;
      },
      listOutputsWithOwners: () => outputsDeferred.promise,
    });

    const res = await runMcpTool(
      'hi0_search',
      {},
      { userId: 'admin', trustedInternalAdmin: true },
    );
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'HUMAN_IN_CONTROL');

    // Reject deliverables after hi0_search has already short-circuited
    outputsDeferred.reject(new Error('disk scan failed after short-circuit'));
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(
      unhandled.length,
      0,
      'Short-circuiting on HUMAN_IN_CONTROL must not leak an unhandledRejection',
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('app_list runs shadow.ensureConnected() concurrently inside Promise.all and inspects shadow.windows() afterward', async () => {
  const statusDeferred = createDeferred<VmStatus>();
  const shadowDeferred = createDeferred<unknown>();
  const devPortsDeferred = createDeferred<
    Array<{ port: number; process: string; suggestedName: string; url: string }>
  >();

  let statusStarted = false;
  let shadowStarted = false;
  let devPortsStarted = false;
  let shadowConnected = false;
  let windowsCalls = 0;

  const browserWindow = {
    key: '1:2',
    conn: 1,
    surface: 2,
    appId: 'chromium',
    title: 'Chromium',
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    z: 1,
    focused: true,
    maximized: false,
    minimized: false,
  } as unknown as ReturnType<ShadowCompositor['windows']>[number];

  const fakeShadow = {
    ensureConnected: async () => {
      shadowStarted = true;
      await shadowDeferred.promise;
      shadowConnected = true;
      return {};
    },
    windows: () => {
      windowsCalls += 1;
      return shadowConnected ? [browserWindow] : [];
    },
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    shadow: fakeShadow,
    vm: {
      status: () => {
        statusStarted = true;
        return statusDeferred.promise;
      },
      ensureRunning: async () => makeSampleVmStatus(),
      launchApp: async () => ({ ok: true, launched: false, message: '' }),
      reset: async () => makeSampleVmStatus(),
      cdpTargets: async () => [
        {
          targetId: 'target-1',
          type: 'page',
          title: 'Example',
          url: 'https://example.com',
          wsUrl: 'ws://127.0.0.1:9222/devtools/page/1',
        },
      ],
      atspiApps: async () => [],
    },
    listDevPorts: () => {
      devPortsStarted = true;
      return devPortsDeferred.promise;
    },
  });

  const appListPromise = runtime.executeTool('app_list', {});
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(statusStarted, true, 'app_list must start vm.status()');
  assert.equal(devPortsStarted, true, 'app_list must start listDevPorts()');
  assert.equal(
    shadowStarted,
    true,
    'app_list must start shadow.ensureConnected() concurrently with vm.status()',
  );
  assert.equal(
    windowsCalls,
    0,
    'shadow.windows() must not be inspected until after Promise.all resolves',
  );

  shadowDeferred.resolve({});
  devPortsDeferred.resolve([]);
  statusDeferred.resolve(makeSampleVmStatus());

  const res = await appListPromise;
  assert.equal(res.ok, true);
  assert.equal(windowsCalls, 1, 'shadow.windows() must be read once after Promise.all resolves');
  const data = res.data as {
    vmRunning: boolean;
    windows: Array<{ appId: string; channels: string[] }>;
  };
  assert.equal(data.vmRunning, true);
  assert.equal(data.windows.length, 1);
  assert.equal(data.windows[0]?.appId, 'chromium');
  assert.ok(data.windows[0]?.channels.includes('cdp'));
});

test('app_list isolates shadow.ensureConnected() failures to null', async () => {
  const fakeShadow = {
    ensureConnected: async () => {
      throw new Error('compositor socket closed');
    },
    windows: () => [],
  } as unknown as ShadowCompositor;

  const runtime = createMcpRuntime({
    arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
    shadow: fakeShadow,
    vm: {
      status: async () => makeSampleVmStatus(),
      ensureRunning: async () => makeSampleVmStatus(),
      launchApp: async () => ({ ok: true, launched: false, message: '' }),
      reset: async () => makeSampleVmStatus(),
      cdpTargets: async () => [],
      atspiApps: async () => [],
    },
  });

  const res = await runtime.executeTool('app_list', {});
  assert.equal(res.ok, true);
  const data = res.data as { vmRunning: boolean; waylandReady: boolean; windows: unknown[] };
  assert.equal(data.vmRunning, true);
  assert.equal(data.waylandReady, true);
  assert.deepEqual(data.windows, []);
});

test('POST /api/mcp/resources/read serves warm/stale cached status without blocking and falls back to vm.status() on cold cache', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hi0-stdio-overview-cache-'));
  let liveStatusCalls = 0;
  let backgroundRefreshes = 0;
  let cacheState: 'warm' | 'stale' | 'cold' = 'warm';
  let releaseBlockedStatus = () => {};
  let blockLiveStatus = true;

  const warmStatus = makeSampleVmStatus({
    resources: {
      cpuCores: 8,
      memoryTotalMb: 8192,
      memoryAvailableMb: 4096,
      diskTotalGb: 200,
      diskFreeGb: 95,
    },
  });
  const liveStatus = makeSampleVmStatus({
    resources: {
      cpuCores: 4,
      memoryTotalMb: 4096,
      memoryAvailableMb: 2048,
      diskTotalGb: 100,
      diskFreeGb: 42,
    },
  });

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    workspaceDir: tmp,
    baseDataDir: tmp,
    hostBrowser: null,
    vm: {
      status: async () => {
        liveStatusCalls += 1;
        if (blockLiveStatus) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 4_000);
            timer.unref?.();
            releaseBlockedStatus = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
        return liveStatus;
      },
      ensureRunning: async () => liveStatus,
      launchApp: async () => ({ ok: true, launched: false, message: '' }),
      reset: async () => liveStatus,
      getCachedStatus: () => {
        if (cacheState === 'warm') return warmStatus;
        if (cacheState === 'stale') {
          backgroundRefreshes += 1;
          return null;
        }
        return null;
      },
      peekCachedStatus: () => (cacheState === 'cold' ? null : warmStatus),
    },
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. Warm cache: returns immediately from getCachedStatus() without calling vm.status()
    const warmStart = Date.now();
    const warmRes = await fetch(`${hub.url}/api/mcp/resources/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ uri: 'hi0://space/overview' }),
    });
    assert.equal(warmRes.status, 200);
    assert.ok(Date.now() - warmStart < 500, 'Warm /api/mcp/resources/read must not block');
    assert.equal(liveStatusCalls, 0);
    const warmJson = (await warmRes.json()) as { ok: boolean; contents: Array<{ text: string }> };
    assert.equal(warmJson.ok, true);
    const warmOverview = JSON.parse(warmJson.contents[0]!.text) as {
      vmRunning: boolean;
      waylandReady: boolean;
      resources?: { cpuCores?: number; diskFreeGb?: number };
    };
    assert.equal(warmOverview.vmRunning, true);
    assert.equal(warmOverview.waylandReady, true);
    assert.equal(warmOverview.resources?.cpuCores, 8);
    assert.equal(warmOverview.resources?.diskFreeGb, 95);

    // 2. Stale cache: triggers background refresh via getCachedStatus() and serves stale snapshot immediately
    cacheState = 'stale';
    const staleStart = Date.now();
    const staleRes = await fetch(`${hub.url}/api/mcp/resources/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ uri: 'hi0://space/overview' }),
    });
    assert.equal(staleRes.status, 200);
    assert.ok(Date.now() - staleStart < 500, 'Stale /api/mcp/resources/read must not block');
    assert.equal(backgroundRefreshes, 1, 'Stale read must trigger background refresh');
    assert.equal(liveStatusCalls, 0, 'Stale read must not block on live vm.status()');

    // 3. Cold cache: falls back to awaiting live vm.status()
    cacheState = 'cold';
    blockLiveStatus = false;
    const coldRes = await fetch(`${hub.url}/api/mcp/resources/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ uri: 'hi0://space/overview' }),
    });
    assert.equal(coldRes.status, 200);
    assert.equal(liveStatusCalls, 1, 'Cold /api/mcp/resources/read must fall back to vm.status()');
    const coldJson = (await coldRes.json()) as { ok: boolean; contents: Array<{ text: string }> };
    const coldOverview = JSON.parse(coldJson.contents[0]!.text) as {
      vmRunning: boolean;
      waylandReady: boolean;
      resources?: { cpuCores?: number; diskFreeGb?: number };
    };
    assert.equal(coldOverview.vmRunning, true);
    assert.equal(coldOverview.waylandReady, true);
    assert.equal(coldOverview.resources?.cpuCores, 4);
    assert.equal(coldOverview.resources?.diskFreeGb, 42);

    // 4. Unknown URI preserves HTTP 404
    const notFoundRes = await fetch(`${hub.url}/api/mcp/resources/read`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ uri: 'hi0://space/nonexistent' }),
    });
    assert.equal(notFoundRes.status, 404);
  } finally {
    releaseBlockedStatus();
    await hub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
