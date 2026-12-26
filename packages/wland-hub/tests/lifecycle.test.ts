import assert from 'node:assert/strict';
import test from 'node:test';
import { WebSocket } from 'ws';
import { HostEgressProxy } from '../src/egress-proxy.js';
import type { HostBrowserLike } from '../src/host-browser-routes.js';
import {
  CLI_SHUTDOWN_FORCE_EXIT_MS,
  createCliShutdownHandler,
  runIsolatedTeardown,
  sanitizeDegradedMessage,
} from '../src/lifecycle.js';
import type { ManagedAgentBackend } from '../src/managed-agent-host.js';
import { createHubServer, type VmController } from '../src/server.js';

function createStubHostBrowser(overrides: Partial<HostBrowserLike> = {}): HostBrowserLike {
  return {
    isAvailable: () => true,
    isRunning: () => false,
    getStatus: () => ({
      available: true,
      running: false,
      cdpPort: null,
      tabCount: 0,
      activeTabId: null,
      activeUrl: null,
      activeTitle: null,
      viewportWidth: 1280,
      viewportHeight: 800,
    }),
    ensureStarted: async () => undefined,
    stop: async () => undefined,
    listTabs: async () => [],
    newTab: async () => ({
      id: 'tab-1',
      url: 'about:blank',
      title: 'about:blank',
      active: true,
    }),
    activateTab: async () => undefined,
    closeTab: async () => undefined,
    navigate: async () => ({ url: 'about:blank', title: 'about:blank' }),
    goBack: async () => ({ url: 'about:blank', title: 'about:blank' }),
    goForward: async () => ({ url: 'about:blank', title: 'about:blank' }),
    reload: async () => ({ url: 'about:blank', title: 'about:blank' }),
    captureScreenshot: async () => ({ data: Buffer.alloc(0), width: 1, height: 1 }),
    getPageInfo: async () => ({ url: 'about:blank', title: 'about:blank' }),
    sendCdpCommand: async () => ({}),
    setViewport: async () => undefined,
    clearBrowserData: async () => ({ cleared: true }),
    ...overrides,
  } as unknown as HostBrowserLike;
}

function createStubManagedBackend(closeImpl: () => void | Promise<void>): ManagedAgentBackend {
  return {
    getState: () => ({
      providers: [],
      sessions: [],
      activeSessionId: null,
    }),
    listProviders: () => [],
    updateProvider: async () => {
      throw new Error('not implemented');
    },
    testProvider: async () => ({ ok: true }),
    startOAuth: async () => {
      throw new Error('not implemented');
    },
    completeOAuth: async () => {
      throw new Error('not implemented');
    },
    listSessions: () => [],
    getSession: () => null,
    createSession: async () => {
      throw new Error('not implemented');
    },
    deleteSession: async () => false,
    sendMessage: async () => {
      throw new Error('not implemented');
    },
    abortSession: async () => false,
    answerQuestion: async () => false,
    subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined,
    close: closeImpl,
  } as unknown as ManagedAgentBackend;
}

function createStubVm(overrides: Partial<VmController> = {}): VmController {
  return {
    status: async () => ({
      runtime: 'docker',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      guestArch: 'arm64',
      vmRunning: true,
      waylandReady: true,
      firewallActive: false,
      blockedCidrs: [],
      workspaceDir: '/workspace',
      apps: [],
    }),
    start: async () => ({
      runtime: 'docker',
      vmName: 'hi0-test',
      image: 'hi0-runtime:v1',
      guestArch: 'arm64',
      vmRunning: true,
      waylandReady: true,
      firewallActive: false,
      blockedCidrs: [],
      workspaceDir: '/workspace',
      apps: [],
    }),
    stop: async () => undefined,
    restart: async () => undefined,
    launchApp: async () => ({ ok: true }),
    focusWindow: async () => ({ ok: true }),
    closeWindow: async () => ({ ok: true }),
    listWindows: async () => [],
    ...overrides,
  } as unknown as VmController;
}

test('runIsolatedTeardown executes all remaining steps after sync throw, async rejection, and timeout', async () => {
  const executed: string[] = [];
  const logs: string[] = [];

  await assert.rejects(
    async () => {
      await runIsolatedTeardown(
        [
          {
            name: 'sync-boom',
            run: () => {
              executed.push('sync-boom');
              throw new Error('sync failure');
            },
          },
          {
            name: 'async-boom',
            run: async () => {
              executed.push('async-boom');
              throw new Error('async rejection');
            },
          },
          {
            name: 'hung-step',
            run: () =>
              new Promise<void>(() => {
                executed.push('hung-step');
              }),
          },
          {
            name: 'final-cleanup',
            run: async () => {
              executed.push('final-cleanup');
            },
          },
        ],
        {
          stepTimeoutMs: 40,
          logError: (msg) => logs.push(msg),
        },
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors.length, 3);
      assert.match(err.message, /sync-boom/);
      assert.match(err.message, /async-boom/);
      assert.match(err.message, /hung-step/);
      return true;
    },
  );

  assert.deepEqual(executed, ['sync-boom', 'async-boom', 'hung-step', 'final-cleanup']);
  assert.equal(logs.length, 3);
  assert.match(logs[0]!, /subsystem=sync-boom.*sync failure/);
  assert.match(logs[1]!, /subsystem=async-boom.*async rejection/);
  assert.match(logs[2]!, /subsystem=hung-step.*Timed out after 40ms/);
});

test('createHubServer().close() isolates sync throw and async rejection, closes egressProxy/WS/httpServer, and is idempotent', async () => {
  let backendCloseCalls = 0;
  let devPortCloseCalls = 0;
  let egressStopCalls = 0;

  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  const origStop = egressProxy.stop.bind(egressProxy);
  egressProxy.stop = async () => {
    egressStopCalls += 1;
    await origStop();
  };

  const devPortProxy = {
    close: async () => {
      devPortCloseCalls += 1;
      throw new Error('async devPortProxy close error');
    },
    hasActiveOAuthCallback: () => false,
    listMappings: () => [],
  };

  const hub = await createHubServer({
    port: 0,
    hostBrowser: null,
    egressProxy,
    devPortProxy: devPortProxy as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['devPortProxy'],
    managedAgentBackend: createStubManagedBackend(() => {
      backendCloseCalls += 1;
      throw new Error('sync managed backend close error');
    }),
  });

  // Connect a WebSocket client to verify WS servers still close cleanly
  const ws = new WebSocket(
    `${hub.url.replace('http', 'ws')}/ws/control?sessionToken=${encodeURIComponent(hub.sessionToken)}`,
  );
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  const wsClosed = new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
  });

  const errorLogs: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    errorLogs.push(args.map(String).join(' '));
  };

  try {
    // Concurrent close() calls must share the exact same promise (idempotent)
    const p1 = hub.close();
    const p2 = hub.close();
    assert.strictEqual(p1, p2);

    await assert.rejects(
      async () => p1,
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /managedAgentHost\.close/);
        assert.match(err.message, /devPortProxy\.close/);
        return true;
      },
    );
  } finally {
    console.error = origConsoleError;
  }

  // Cleanup ran exactly once despite concurrent close() calls
  assert.equal(backendCloseCalls, 1);
  assert.equal(devPortCloseCalls, 1);
  assert.equal(egressStopCalls, 1);

  // WebSocket client was closed
  await wsClosed;

  // HTTP server is closed (requests fail with connection error)
  await assert.rejects(async () => {
    await fetch(`${hub.url}/api/health`);
  });

  assert.ok(errorLogs.some((line) => line.includes('managedAgentHost.close')));
  assert.ok(errorLogs.some((line) => line.includes('devPortProxy.close')));
});

test('createHubServer().close() times out hung teardown step so remaining steps finish before CLI force-exit budget', async () => {
  let egressStopCalls = 0;
  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  const origStop = egressProxy.stop.bind(egressProxy);
  egressProxy.stop = async () => {
    egressStopCalls += 1;
    await origStop();
  };

  const hub = await createHubServer({
    port: 0,
    egressProxy,
    closeStepTimeoutMs: 60,
    hostBrowser: createStubHostBrowser({
      stop: () => new Promise<void>(() => {}), // hangs forever
    }),
  });

  const origConsoleError = console.error;
  console.error = () => undefined;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      async () => hub.close(),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /hostBrowserRoutes\.close/);
        return true;
      },
    );
  } finally {
    console.error = origConsoleError;
  }
  const elapsedMs = Date.now() - startedAt;

  assert.ok(
    elapsedMs < CLI_SHUTDOWN_FORCE_EXIT_MS,
    `expected close() (${elapsedMs}ms) to finish well before CLI force-exit (${CLI_SHUTDOWN_FORCE_EXIT_MS}ms)`,
  );
  assert.equal(egressStopCalls, 1);
  await assert.rejects(async () => {
    await fetch(`${hub.url}/api/health`);
  });
});

test('createCliShutdownHandler exits 0 on clean teardown and 1 with logged error on close() rejection', async () => {
  // Case 1: clean teardown -> exit(0)
  const cleanExits: number[] = [];
  const cleanLogs: string[] = [];
  let cleanCloseCalls = 0;
  const cleanShutdown = createCliShutdownHandler({
    close: async () => {
      cleanCloseCalls += 1;
    },
    exit: (code) => cleanExits.push(code),
    logError: (msg) => cleanLogs.push(msg),
    forceExitMs: 5_000,
  });

  await Promise.all([cleanShutdown(), cleanShutdown()]);
  assert.equal(cleanCloseCalls, 1);
  assert.deepEqual(cleanExits, [0]);
  assert.equal(cleanLogs.length, 0);

  // Case 2: failing teardown -> exit(1) + logged summary
  const failExits: number[] = [];
  const failLogs: string[] = [];
  const failShutdown = createCliShutdownHandler({
    close: async () => {
      throw new AggregateError(
        [new Error('[egressProxy.stop] EBUSY')],
        'Hub shutdown failed in 1 subsystem(s): egressProxy.stop',
      );
    },
    exit: (code) => failExits.push(code),
    logError: (msg) => failLogs.push(msg),
    forceExitMs: 5_000,
  });

  await failShutdown();
  assert.deepEqual(failExits, [1]);
  assert.equal(failLogs.length, 1);
  assert.match(failLogs[0]!, /egressProxy\.stop/);
  assert.match(failLogs[0]!, /EBUSY/);
});

test('sanitizeDegradedMessage redacts secrets and strips raw host file paths', () => {
  const msg = sanitizeDegradedMessage(
    new Error(
      'Failed loading /Users/alice/Library/Application Support/hi0/config.json and C:\\Users\\bob\\secret.key with Bearer sk-ant-api03-1234567890abcdefghij',
    ),
  );
  assert.ok(!msg.includes('/Users/alice'), `should strip Unix path: ${msg}`);
  assert.ok(!msg.includes('C:\\Users\\bob'), `should strip Windows path: ${msg}`);
  assert.ok(!msg.includes('sk-ant-api03-'), `should redact secret token: ${msg}`);
  assert.ok(msg.includes('[path]'));
  assert.ok(msg.includes('[redacted]'));
});

test('healthy startup reports degraded: false on /api/health and /api/status and ok: true on egressStatus', async () => {
  const hub = await createHubServer({ port: 0, hostBrowser: null });
  try {
    const healthRes = await fetch(`${hub.url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.ok, true);
    const healthBody = (await healthRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.degraded, false);
    assert.deepEqual(healthBody.degradedSubsystems, []);

    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.degraded, false);
    assert.deepEqual(statusBody.degradedSubsystems, []);

    const prefsRes = await fetch(`${hub.url}/api/system/preferences`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(prefsRes.status, 200);
    const prefsBody = (await prefsRes.json()) as {
      egressStatus: { ok: boolean; error?: string };
    };
    assert.equal(prefsBody.egressStatus.ok, true);
    assert.equal(prefsBody.egressStatus.error, undefined);
  } finally {
    await hub.close();
  }
});

test('startup failures in egressProxy.start, startBrowserListener, and applyAndRecordEgressPolicy emit structured logs and report degraded state without breaking liveness', async () => {
  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  egressProxy.start = async () => {
    throw new Error('listen EADDRINUSE /Users/alice/private/egress.sock Bearer sk-proj-secret1234567890abcdef');
  };
  egressProxy.startBrowserListener = async () => {
    throw new Error('browser listener bind failed on C:\\Users\\bob\\hi0\\proxy.conf');
  };

  const vm = createStubVm({
    applyNetworkEgressPolicy: async () => {
      throw new Error('iptables apply denied');
    },
  });

  const warnLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map(String).join(' '));
  };

  let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  try {
    hub = await createHubServer({
      port: 0,
      egressProxy,
      vm,
      reapOrphanedHostBrowserImpl: async () => {
        throw new Error('reap failed at /tmp/orphan-profile/lock');
      },
    });
  } finally {
    console.warn = origWarn;
  }

  try {
    // Structured warning logs emitted for each failing startup subsystem
    const structuredLogs = warnLogs.filter((l) => l.includes('startup_subsystem_degraded'));
    assert.ok(structuredLogs.some((l) => l.includes('"subsystem":"reapOrphanedHostBrowser"')));
    assert.ok(structuredLogs.some((l) => l.includes('"subsystem":"egressProxy.start"')));
    assert.ok(structuredLogs.some((l) => l.includes('"subsystem":"egressProxy.startBrowserListener"')));
    assert.ok(structuredLogs.some((l) => l.includes('"subsystem":"applyAndRecordEgressPolicy"')));

    // GET /api/health preserves HTTP 200 and ok: true (space console liveness), while surfacing degraded state
    const healthRes = await fetch(`${hub.url}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.ok, true);
    const healthBody = (await healthRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.degraded, true);

    const byName = new Map(healthBody.degradedSubsystems.map((e) => [e.subsystem, e.message]));
    assert.ok(byName.has('reapOrphanedHostBrowser'));
    assert.ok(byName.has('egressProxy.start'));
    assert.ok(byName.has('egressProxy.startBrowserListener'));
    assert.ok(byName.has('applyAndRecordEgressPolicy'));

    // Ensure zero secrets or raw host file paths leak into /api/health
    const healthRaw = JSON.stringify(healthBody);
    assert.ok(!healthRaw.includes('sk-proj-secret'), 'health payload must not leak secrets');
    assert.ok(!healthRaw.includes('/Users/alice'), 'health payload must not leak Unix paths');
    assert.ok(!healthRaw.includes('C:\\\\Users\\\\bob'), 'health payload must not leak Windows paths');
    assert.ok(!healthRaw.includes('/tmp/orphan-profile'), 'health payload must not leak tmp paths');

    // GET /api/status also reports ok: true, degraded: true, and the same degradedSubsystems
    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.ok, true);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.degraded, true);
    assert.deepEqual(statusBody.degradedSubsystems, healthBody.degradedSubsystems);

    // lastEgressStatus reflects ok: false with sanitized error reason
    const prefsRes = await fetch(`${hub.url}/api/system/preferences`, {
      headers: { 'X-Hi0-Session-Token': hub.sessionToken },
    });
    assert.equal(prefsRes.status, 200);
    const prefsBody = (await prefsRes.json()) as {
      egressStatus: { ok: boolean; error?: string };
    };
    assert.equal(prefsBody.egressStatus.ok, false);
    assert.ok(typeof prefsBody.egressStatus.error === 'string' && prefsBody.egressStatus.error.length > 0);
    assert.ok(!prefsBody.egressStatus.error.includes('sk-proj-secret'));
  } finally {
    await hub.close();
  }
});

test('startup failures in resolveContainerEgressEndpoint and options.vm.status are recorded in degradedSubsystems', async () => {
  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  egressProxy.getContainerGatewayEndpoint = () => {
    throw new Error('gateway endpoint resolution failed');
  };
  egressProxy.ensureContainerGatewayListener = async () => {
    throw new Error('gateway listener failed');
  };

  let statusCallCount = 0;
  const vm = createStubVm({
    applyNetworkEgressPolicy: async () => ({
      ok: true,
      firewallActive: true,
      mode: 'all',
      allowedDomains: [],
    }),
    status: async () => {
      statusCallCount += 1;
      if (statusCallCount === 1) {
        throw new Error('vm daemon unreachable');
      }
      return {
        runtime: 'docker',
        vmName: 'hi0-test',
        image: 'hi0-runtime:v1',
        guestArch: 'arm64',
        vmRunning: false,
        waylandReady: false,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: '/workspace',
        apps: [],
      };
    },
  });

  const warnLogs: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map(String).join(' '));
  };

  let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  try {
    hub = await createHubServer({
      port: 0,
      hostBrowser: null,
      egressProxy,
      vm,
    });
  } finally {
    console.warn = origWarn;
  }

  try {
    assert.ok(warnLogs.some((l) => l.includes('"subsystem":"resolveContainerEgressEndpoint"')));
    assert.ok(warnLogs.some((l) => l.includes('"subsystem":"options.vm.status"')));

    const healthRes = await fetch(`${hub.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.degraded, true);
    const names = healthBody.degradedSubsystems.map((e) => e.subsystem);
    assert.ok(names.includes('resolveContainerEgressEndpoint'));
    assert.ok(names.includes('options.vm.status'));

    const statusRes = await fetch(`${hub.url}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      degraded: boolean;
      degradedSubsystems: Array<{ subsystem: string; message: string }>;
    };
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.degraded, true);
    assert.deepEqual(statusBody.degradedSubsystems, healthBody.degradedSubsystems);
  } finally {
    await hub.close();
  }
});

test('GET /api/health returns non-blocking readiness metadata without calling options.vm.status()', async () => {
  let statusCalls = 0;
  let cachedWaylandReady = false;
  let releaseBlockedStatus: () => void = () => undefined;

  const vm = createStubVm({
    status: async () => {
      statusCalls += 1;
      // Simulate a cold-boot VM status probe that blocks until released
      await new Promise<void>((resolve) => {
        releaseBlockedStatus = resolve;
      });
      return {
        runtime: 'wsl2',
        vmName: 'hi0-computer',
        image: 'hi0-runtime:v1',
        guestArch: 'amd64',
        vmRunning: false,
        waylandReady: cachedWaylandReady,
        firewallActive: false,
        blockedCidrs: [],
        workspaceDir: '/workspace',
        apps: [],
      };
    },
    getCachedStatus: () => {
      throw new Error('GET /api/health must use side-effect-free peekCachedStatus() instead of getCachedStatus()');
    },
    peekCachedStatus: () => ({
      runtime: 'wsl2',
      vmName: 'hi0-computer',
      image: 'hi0-runtime:v1',
      guestArch: 'amd64',
      vmRunning: cachedWaylandReady,
      waylandReady: cachedWaylandReady,
      firewallActive: false,
      blockedCidrs: [],
      workspaceDir: '/workspace',
      apps: [],
    }),
  });

  const bootstrapSnap = {
    phase: 'starting_vm',
    ready: false,
    message: 'Starting runtime...',
    progress: 40,
  };
  const fakeBootstrap = {
    getSnapshot: () => ({ ...bootstrapSnap }),
  } as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['bootstrap'];

  const hub = await createHubServer({
    port: 0,
    hostBrowser: null,
    vm,
    initialVmRunning: false,
    bootstrap: fakeBootstrap,
  });

  try {
    assert.equal(statusCalls, 0, 'startup with initialVmRunning must not call vm.status()');

    const startedAt = Date.now();
    const res1 = await fetch(`${hub.url}/api/health`);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(res1.status, 200);
    assert.ok(elapsedMs < 500, `GET /api/health should respond immediately, took ${elapsedMs}ms`);
    assert.equal(statusCalls, 0, 'GET /api/health must never call options.vm.status()');

    const body1 = (await res1.json()) as {
      ok: boolean;
      appVersion: string;
      authRequired: boolean;
      spaceInitialized: boolean;
      agentConfigured: boolean;
      onboardingCompleted: boolean;
      control: { state: string };
      vmRunning: boolean;
      vmWaylandReady: boolean;
      bootstrap: { phase: string; ready: boolean };
    };
    assert.equal(body1.ok, true);
    assert.equal(typeof body1.appVersion, 'string');
    assert.ok(body1.appVersion.length > 0);
    assert.equal(body1.authRequired, true);
    assert.equal(typeof body1.spaceInitialized, 'boolean');
    assert.equal(typeof body1.agentConfigured, 'boolean');
    assert.equal(typeof body1.onboardingCompleted, 'boolean');
    assert.equal(typeof body1.control?.state, 'string');
    assert.equal(body1.vmRunning, false);
    assert.equal(body1.vmWaylandReady, false);
    assert.equal(body1.bootstrap?.phase, 'starting_vm');
    assert.equal(body1.bootstrap?.ready, false);

    // Flip cached status waylandReady/vmRunning to true and verify /api/health reflects them without calling vm.status()
    cachedWaylandReady = true;
    const res2 = await fetch(`${hub.url}/api/health`);
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { vmRunning: boolean; vmWaylandReady: boolean };
    assert.equal(body2.vmRunning, true);
    assert.equal(body2.vmWaylandReady, true);
    assert.equal(statusCalls, 0, 'GET /api/health must still never call options.vm.status()');
  } finally {
    releaseBlockedStatus?.();
    await hub.close();
  }
});

