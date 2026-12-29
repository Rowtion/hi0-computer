import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ManagedDuplexSidecar, ManagedSessionStore } from '@hi0/managed-agent';
import { WebSocket } from 'ws';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { createConnectorSubsystem } from '../src/connectors/index.js';
import { HostEgressProxy } from '../src/egress-proxy.js';
import type { HostBrowserLike } from '../src/host-browser-routes.js';
import {
  CLI_SHUTDOWN_FORCE_EXIT_MS,
  createCliShutdownHandler,
  DEFAULT_INGRESS_TEARDOWN_WAVE_TIMEOUT_MS,
  DEFAULT_PERSISTENCE_TEARDOWN_WAVE_TIMEOUT_MS,
  DEFAULT_SUBSYSTEM_TEARDOWN_WAVE_TIMEOUT_MS,
  runIsolatedTeardown,
  runPhasedTeardown,
  sanitizeDegradedMessage,
} from '../src/lifecycle.js';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';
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
      control: { state: string };
      vmWaylandReady: boolean;
      bootstrap: { phase: string; ready: boolean };
    };
    assert.equal(body1.ok, true);
    assert.equal(typeof body1.appVersion, 'string');
    assert.ok(body1.appVersion.length > 0);
    assert.equal(body1.authRequired, true);
    assert.equal(typeof body1.spaceInitialized, 'boolean');
    assert.equal(typeof body1.control?.state, 'string');
    assert.equal(body1.vmWaylandReady, false);
    assert.equal(body1.bootstrap?.phase, 'starting_vm');
    assert.equal(body1.bootstrap?.ready, false);

    // Flip cached status waylandReady to true and verify /api/health reflects it without calling vm.status()
    cachedWaylandReady = true;
    const res2 = await fetch(`${hub.url}/api/health`);
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as { vmWaylandReady: boolean };
    assert.equal(body2.vmWaylandReady, true);
    assert.equal(statusCalls, 0, 'GET /api/health must still never call options.vm.status()');
  } finally {
    releaseBlockedStatus?.();
    await hub.close();
  }
});

test('runPhasedTeardown runs steps inside a wave concurrently, enforces per-wave timeouts, isolates errors, and runs final persistence wave after earlier timeouts', async () => {
  // Verify default wave budgets fit inside 4,000ms, leaving a 1,000ms margin before CLI force-exit (5,000ms)
  const totalWaveBudgetMs =
    DEFAULT_INGRESS_TEARDOWN_WAVE_TIMEOUT_MS +
    DEFAULT_SUBSYSTEM_TEARDOWN_WAVE_TIMEOUT_MS +
    DEFAULT_PERSISTENCE_TEARDOWN_WAVE_TIMEOUT_MS;
  assert.ok(
    totalWaveBudgetMs <= 4_000,
    `expected wave budgets (${totalWaveBudgetMs}ms) to sum to <= 4,000ms`,
  );
  assert.ok(
    CLI_SHUTDOWN_FORCE_EXIT_MS - totalWaveBudgetMs >= 1_000,
    `expected >= 1,000ms safety margin before CLI_SHUTDOWN_FORCE_EXIT_MS (${CLI_SHUTDOWN_FORCE_EXIT_MS}ms)`,
  );

  const events: string[] = [];
  const logs: string[] = [];
  let activeInWave2 = 0;
  let maxConcurrentInWave2 = 0;

  const startedAt = Date.now();
  await assert.rejects(
    async () => {
      await runPhasedTeardown(
        [
          {
            name: 'wave-1-ingress',
            timeoutMs: 80,
            steps: [
              {
                name: 'ingress-stop',
                run: async () => {
                  events.push('wave1:start');
                  await new Promise((r) => setTimeout(r, 15));
                  events.push('wave1:end');
                },
              },
            ],
          },
          {
            name: 'wave-2-subsystems',
            timeoutMs: 90,
            steps: [
              {
                name: 'parallel-a',
                run: async () => {
                  events.push('wave2:a:start');
                  activeInWave2 += 1;
                  maxConcurrentInWave2 = Math.max(maxConcurrentInWave2, activeInWave2);
                  await new Promise((r) => setTimeout(r, 35));
                  activeInWave2 -= 1;
                  events.push('wave2:a:end');
                },
              },
              {
                name: 'parallel-b',
                run: async () => {
                  events.push('wave2:b:start');
                  activeInWave2 += 1;
                  maxConcurrentInWave2 = Math.max(maxConcurrentInWave2, activeInWave2);
                  await new Promise((r) => setTimeout(r, 35));
                  activeInWave2 -= 1;
                  events.push('wave2:b:end');
                },
              },
              {
                name: 'sync-error-step',
                run: () => {
                  events.push('wave2:sync-err');
                  throw new Error('sync boom');
                },
              },
              {
                name: 'hung-step',
                run: () =>
                  new Promise<void>(() => {
                    events.push('wave2:hung');
                  }),
              },
            ],
          },
          {
            name: 'wave-3-persistence',
            timeoutMs: 80,
            steps: [
              {
                name: 'sqlite-close',
                run: async () => {
                  events.push('wave3:sqlite-close');
                },
              },
            ],
          },
        ],
        { logError: (msg) => logs.push(msg) },
      );
    },
    (err: unknown) => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors.length, 2);
      assert.match(err.message, /sync-error-step/);
      assert.match(err.message, /hung-step/);
      return true;
    },
  );
  const elapsedMs = Date.now() - startedAt;

  // Wave 1 finished strictly before Wave 2 started
  assert.ok(events.indexOf('wave1:end') < events.indexOf('wave2:a:start'));
  assert.ok(events.indexOf('wave1:end') < events.indexOf('wave2:b:start'));
  // Wave 2 ran parallel-a and parallel-b concurrently
  assert.ok(maxConcurrentInWave2 >= 2, `expected concurrent execution in wave 2, got max=${maxConcurrentInWave2}`);
  assert.ok(events.includes('wave2:a:end'));
  assert.ok(events.includes('wave2:b:end'));
  // Wave 3 persistence ALWAYS ran after Wave 2 timed out and threw
  assert.equal(events[events.length - 1], 'wave3:sqlite-close');
  assert.ok(elapsedMs < 400, `expected phased teardown to finish promptly, took ${elapsedMs}ms`);
  assert.equal(logs.length, 2);
  assert.ok(logs.some((l) => /subsystem=sync-error-step.*sync boom/.test(l)));
  assert.ok(logs.some((l) => /subsystem=hung-step.*Timed out after 90ms/.test(l)));
});

test('ArtifactService.close() runs share and backend stops concurrently and still closes artifactDb when artifactBackend.stopAll() stalls', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'hi0-artifact-teardown-'));
  const service = new ArtifactService({
    getSpaceDir: () => tempDir,
    getPreviewOrigin: () => 'http://127.0.0.1:0',
    getTheme: () => 'dark',
  });

  let activeStops = 0;
  let maxConcurrentStops = 0;
  let publicShareCalls = 0;
  let lanShareCalls = 0;
  let dbCloseAllCalls = 0;

  service.publicShare.close = (async () => {
    publicShareCalls += 1;
    activeStops += 1;
    maxConcurrentStops = Math.max(maxConcurrentStops, activeStops);
    await new Promise((r) => setTimeout(r, 30));
    activeStops -= 1;
  }) as unknown as typeof service.publicShare.close;

  service.lanShare.close = async () => {
    lanShareCalls += 1;
    activeStops += 1;
    maxConcurrentStops = Math.max(maxConcurrentStops, activeStops);
    await new Promise((r) => setTimeout(r, 30));
    activeStops -= 1;
  };

  service.backend.stopAll = () => new Promise<void>(() => {}); // stalls forever

  const origCloseAll = service.db.closeAll.bind(service.db);
  service.db.closeAll = () => {
    dbCloseAllCalls += 1;
    origCloseAll();
  };

  const origConsoleError = console.error;
  console.error = () => undefined;
  try {
    await assert.rejects(
      async () => service.close({ timeoutMs: 80 }),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /artifactBackend\.stopAll/);
        return true;
      },
    );
    // Repeated close() is idempotent and does not double-close handles
    await assert.rejects(async () => service.close({ timeoutMs: 80 }));
  } finally {
    console.error = origConsoleError;
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(publicShareCalls, 1);
  assert.equal(lanShareCalls, 1);
  assert.ok(maxConcurrentStops >= 2, `expected concurrent share stops, got max=${maxConcurrentStops}`);
  assert.equal(dbCloseAllCalls, 1, 'artifactDb.closeAll() must run once even when artifactBackend.stopAll() stalls');
});

test('managedAgentDurableBackend closes SQLite store and db even when duplexSidecar.close() stalls', async (t) => {
  let storeCloseCalls = 0;
  let dbCloseCalls = 0;

  t.mock.method(ManagedDuplexSidecar.prototype, 'close', () => new Promise<void>(() => {}));
  const origStoreClose = ManagedSessionStore.prototype.close;
  t.mock.method(ManagedSessionStore.prototype, 'close', function (this: ManagedSessionStore) {
    storeCloseCalls += 1;
    return origStoreClose.call(this);
  });
  const origDbClose = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'close', function (this: DatabaseSync) {
    dbCloseCalls += 1;
    return origDbClose.call(this);
  });

  const backend = createDurableManagedAgentBackend(
    {
      tools: [],
      getSpaceDir: () => undefined,
      onTurnStarted: () => undefined,
      onTurnFinished: () => undefined,
    },
    { dbPath: ':memory:' },
  );

  const origConsoleError = console.error;
  console.error = () => undefined;
  try {
    await assert.rejects(
      async () => backend.closeRuntime?.({ timeoutMs: 60 }),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /duplexSidecar\.close/);
        return true;
      },
    );
    // Persistence wave still runs and closes SQLite store & db
    backend.closePersistence?.();
    // Repeated closePersistence() is idempotent
    backend.closePersistence?.();
  } finally {
    console.error = origConsoleError;
  }

  assert.equal(storeCloseCalls, 1, 'store.close() must run even when duplexSidecar.close() stalls');
  assert.equal(dbCloseCalls, 1, 'db.close() must run even when duplexSidecar.close() stalls');
});

test('connectorSubsystem.close() closes slack and telegram concurrently and always calls broker.close() when slack.close() stalls', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'hi0-connector-teardown-'));
  const connectors = createConnectorSubsystem({
    dataDir: tempDir,
    autoConnectSlackOnBoot: false,
    autoConnectTelegramOnBoot: false,
  });

  let telegramCloseCalls = 0;
  let brokerCloseCalls = 0;

  connectors.slack.close = () => new Promise<void>(() => {}); // stalls forever
  const origTelegramClose = connectors.telegram.close.bind(connectors.telegram);
  connectors.telegram.close = async () => {
    telegramCloseCalls += 1;
    await new Promise((r) => setTimeout(r, 20));
    await origTelegramClose();
  };
  const origBrokerClose = connectors.broker.close.bind(connectors.broker);
  connectors.broker.close = () => {
    brokerCloseCalls += 1;
    origBrokerClose();
  };

  const origConsoleError = console.error;
  console.error = () => undefined;
  try {
    const p1 = connectors.close({ timeoutMs: 80 });
    const p2 = connectors.close({ timeoutMs: 80 });
    assert.strictEqual(p1, p2, 'connectorSubsystem.close() must be idempotent');

    await assert.rejects(
      async () => p1,
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /slack\.close/);
        return true;
      },
    );
  } finally {
    console.error = origConsoleError;
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.equal(telegramCloseCalls, 1, 'telegram.close() must run concurrently even when slack.close() stalls');
  assert.equal(brokerCloseCalls, 1, 'broker.close() must always run even when slack.close() stalls');
});

test('createHubServer().close() with multiple hanging async subsystems finishes within 4,000ms, runs persistence wave, and clears CLI force-exit timer', async () => {
  let managedPersistenceClosed = 0;
  let telegramClosed = 0;
  let brokerClosed = 0;

  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
  });
  const origEgressStop = egressProxy.stop.bind(egressProxy);
  egressProxy.stop = () => new Promise<void>(() => {}); // hangs forever

  const devPortProxy = {
    close: () => new Promise<void>(() => {}), // hangs forever
    hasActiveOAuthCallback: () => false,
    listMappings: () => [],
  };

  const stubBackend: ManagedAgentBackend = {
    ...createStubManagedBackend(() => new Promise<void>(() => {})),
    closeRuntime: () => new Promise<void>(() => {}), // hangs forever
    closePersistence: () => {
      managedPersistenceClosed += 1;
    },
  };

  const hub = await createHubServer({
    port: 0,
    egressProxy,
    devPortProxy: devPortProxy as unknown as NonNullable<Parameters<typeof createHubServer>[0]>['devPortProxy'],
    hostBrowser: createStubHostBrowser({
      stop: () => new Promise<void>(() => {}), // hangs forever
    }),
    managedAgentBackend: stubBackend,
  });

  // Also stall Slack connector while verifying Telegram & broker still close
  hub.connectors.slack.close = () => new Promise<void>(() => {});
  const origTelegramClose = hub.connectors.telegram.close.bind(hub.connectors.telegram);
  hub.connectors.telegram.close = async () => {
    telegramClosed += 1;
    await origTelegramClose();
  };
  const origBrokerClose = hub.connectors.broker.close.bind(hub.connectors.broker);
  hub.connectors.broker.close = () => {
    brokerClosed += 1;
    origBrokerClose();
  };

  const exits: number[] = [];
  const logs: string[] = [];
  const shutdown = createCliShutdownHandler({
    close: () => hub.close(),
    exit: (code) => exits.push(code),
    logError: (msg) => logs.push(msg),
    forceExitMs: CLI_SHUTDOWN_FORCE_EXIT_MS,
  });

  const origConsoleError = console.error;
  console.error = () => undefined;
  const startedAt = Date.now();
  try {
    await shutdown(0);
  } finally {
    console.error = origConsoleError;
    await origEgressStop();
  }
  const elapsedMs = Date.now() - startedAt;

  assert.ok(
    elapsedMs < 4_000,
    `expected full Hub shutdown with 5 hanging subsystems (${elapsedMs}ms) to finish within 4,000ms`,
  );
  assert.deepEqual(exits, [1], 'should exit cleanly via handler finally (not force-exit timer) with code 1 for failed steps');
  assert.ok(
    !logs.some((l) => l.includes('forcing exit')),
    `5,000ms CLI force-exit timer must be cleared, got logs: ${logs.join(' | ')}`,
  );
  assert.equal(managedPersistenceClosed, 1, 'managedAgentHost persistence close must run in Wave 3');
  assert.equal(telegramClosed, 1, 'telegram.close() must run despite stalled slack.close()');
  assert.ok(brokerClosed >= 1, 'broker.close() must run despite stalled slack.close()');

  // HTTP server is closed
  await assert.rejects(async () => {
    await fetch(`${hub.url}/api/health`);
  });
});


