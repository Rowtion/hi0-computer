import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAppleListOutput(vmName: string, status: 'running' | 'stopped', displayPort: number, launcherPort: number): string {
  return JSON.stringify([
    {
      id: vmName,
      status,
      configuration: {
        id: vmName,
        publishedPorts: [
          { hostPort: displayPort, containerPort: 48080 },
          { hostPort: launcherPort, containerPort: 48081 },
        ],
      },
    },
  ]);
}

function makeDockerInspectOutput(running: boolean, paused: boolean, displayPort: number, launcherPort: number): string {
  return JSON.stringify([
    {
      State: { Running: running, Paused: paused },
      NetworkSettings: {
        Ports: {
          '48080/tcp': [{ HostPort: String(displayPort) }],
          '48081/tcp': [{ HostPort: String(launcherPort) }],
        },
      },
    },
  ]);
}

test('AppleContainerVmDriver: full invalidateProbeCache blocks in-flight inspectContainerState from writing caches or marking engine ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-apple-full-'));
  try {
    let listCalls = 0;
    const firstListGate = createDeferred<string>();
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: 18081,
      probeCacheTtlMs: 5_000,
      execContainer: async (args): Promise<string> => {
        if (args[0] === 'list') {
          listCalls += 1;
          if (listCalls === 1) {
            return firstListGate.promise;
          }
          return makeAppleListOutput(vm.vmName, 'stopped', 18080, 18081);
        }
        return '';
      },
    });

    const staleProbe = vm.inspectContainerState();
    assert.equal(listCalls, 1);

    // Full invalidation runs while the probe is still in flight
    vm.invalidateProbeCache();

    // Older in-flight probe resolves with running: true
    firstListGate.resolve(makeAppleListOutput(vm.vmName, 'running', 18080, 18081));
    const staleResult = await staleProbe;
    assert.equal(staleResult.running, true);

    // Neither vmRunningCache nor engine readiness should be populated by the superseded probe
    assert.equal(vm.getCachedVmRunning(), undefined);
    assert.equal(vm.isEngineKnownActive(), false);

    // Next inspectContainerState must re-probe live state instead of reading stale running: true
    const freshResult = await vm.inspectContainerState();
    assert.equal(listCalls, 2);
    assert.equal(freshResult.running, false);
    assert.equal(vm.getCachedVmRunning(), false);
    assert.equal(vm.isEngineKnownActive(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: keepEngine invalidation blocks container/vmRunning cache writes while still marking engine ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-docker-keep-engine-'));
  try {
    let inspectCalls = 0;
    const firstInspectGate = createDeferred<string>();
    const vm = new DockerVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: 18081,
      probeCacheTtlMs: 5_000,
      execCli: async (args) => {
        if (args[0] === 'inspect') {
          inspectCalls += 1;
          if (inspectCalls === 1) {
            return firstInspectGate.promise;
          }
          return makeDockerInspectOutput(false, false, 18080, 18081);
        }
        return '';
      },
    });

    const staleProbe = vm.inspectContainerState();
    assert.equal(inspectCalls, 1);

    // Container-only invalidation (same path as invalidateContainerStateCache)
    vm.invalidateProbeCache({ keepEngine: true });

    firstInspectGate.resolve(makeDockerInspectOutput(true, false, 18080, 18081));
    const staleResult = await staleProbe;
    assert.equal(staleResult.running, true);

    // Container/vmRunning caches must not be repopulated, but engine readiness may still be marked
    assert.equal(vm.getCachedVmRunning(), undefined);
    assert.equal(vm.isEngineKnownActive(), true);

    // Next inspectContainerState must re-probe live state
    const freshResult = await vm.inspectContainerState();
    assert.equal(inspectCalls, 2);
    assert.equal(freshResult.running, false);
    assert.equal(vm.getCachedVmRunning(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: getEngineDiagnostics guards resolution writes and rejection invalidations with engineProbeCacheGeneration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-diag-'));
  try {
    let diagCalls = 0;
    let statusCalls = 0;
    const firstDiagGate = createDeferred<{ available: boolean }>();
    const secondDiagGate = createDeferred<{ available: boolean }>();
    const thirdDiagGate = createDeferred<{ available: boolean }>();

    class TestEngineDiagDriver extends AppleContainerVmDriver {
      protected override probeEngineDiagnostics(): Promise<{ available: boolean }> {
        diagCalls += 1;
        if (diagCalls === 1) return firstDiagGate.promise;
        if (diagCalls === 2) return secondDiagGate.promise;
        if (diagCalls === 3) return thirdDiagGate.promise;
        return Promise.resolve({ available: true });
      }

      protected override async ensureSystemStartedUncached(): Promise<void> {
        statusCalls += 1;
      }
    }

    const vm = new TestEngineDiagDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
    });

    // 1. Resolution after full invalidation must NOT write engineDiagnosticsCache
    const staleDiagPromise = vm.getEngineDiagnostics();
    assert.equal(diagCalls, 1);
    vm.invalidateProbeCache();
    firstDiagGate.resolve({ available: true });
    const staleDiag = await staleDiagPromise;
    assert.equal(staleDiag.available, true);

    // Next call must trigger a fresh probe rather than hitting cache
    const failingOldPromise = vm.getEngineDiagnostics();
    assert.equal(diagCalls, 2);

    // 2. Rejection of a superseded probe must NOT invalidate newer cache entries
    vm.invalidateProbeCache();

    // Newer probe succeeds and populates engineDiagnosticsCache; ensureSystemStarted populates systemStartedCache
    const freshDiagPromise = vm.getEngineDiagnostics();
    assert.equal(diagCalls, 3);
    thirdDiagGate.resolve({ available: true });
    assert.equal((await freshDiagPromise).available, true);
    await vm.ensureSystemStarted();
    assert.equal(statusCalls, 1);
    assert.equal(vm.isEngineKnownActive(), true);

    // Now the superseded probe #2 fails (probeEngineDiagnostics rejects)
    secondDiagGate.reject(new Error('stale probe crashed'));
    await assert.rejects(() => failingOldPromise, /stale probe crashed/);

    // Newer engine caches must remain intact
    assert.equal(vm.isEngineKnownActive(), true);
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    assert.equal(diagCalls, 3, 'newer engineDiagnosticsCache should remain cached');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: ensureSystemStarted guards resolution writes and rejection invalidations with engineProbeCacheGeneration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-sys-'));
  try {
    let statusCalls = 0;
    let diagCalls = 0;
    const firstStatusGate = createDeferred<void>();
    const secondStatusGate = createDeferred<void>();
    const thirdStatusGate = createDeferred<void>();

    class TestSystemStartDriver extends AppleContainerVmDriver {
      protected override ensureSystemStartedUncached(): Promise<void> {
        statusCalls += 1;
        if (statusCalls === 1) return firstStatusGate.promise;
        if (statusCalls === 2) return secondStatusGate.promise;
        if (statusCalls === 3) return thirdStatusGate.promise;
        return Promise.resolve();
      }

      protected override async probeEngineDiagnostics(): Promise<{ available: boolean }> {
        diagCalls += 1;
        return { available: true };
      }
    }

    const vm = new TestSystemStartDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
    });

    // 1. Resolution after full invalidation must NOT write systemStartedCache
    const staleStart = vm.ensureSystemStarted();
    assert.equal(statusCalls, 1);
    vm.invalidateProbeCache();
    firstStatusGate.resolve(undefined);
    await staleStart;
    assert.equal(vm.isEngineKnownActive(), false);

    // 2. Rejection of a superseded probe must NOT invalidate newer cache entries
    const supersededFailingStart = vm.ensureSystemStarted();
    assert.equal(statusCalls, 2);
    vm.invalidateProbeCache();

    // Newer probes succeed and populate caches
    const freshStart = vm.ensureSystemStarted();
    assert.equal(statusCalls, 3);
    thirdStatusGate.resolve(undefined);
    await freshStart;
    assert.equal(vm.isEngineKnownActive(), true);
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    assert.equal(diagCalls, 1);

    // Superseded probe #2 now rejects
    secondStatusGate.reject(new Error('stale system start failed'));
    await assert.rejects(() => supersededFailingStart, /stale system start failed/);

    // Newer caches must still be valid
    assert.equal(vm.isEngineKnownActive(), true);
    await vm.ensureSystemStarted();
    assert.equal(statusCalls, 3, 'newer systemStartedCache should remain cached');
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    assert.equal(diagCalls, 1, 'newer engineDiagnosticsCache should remain cached');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseOciContainerVmDriver.ensureGuestStartedUnlocked bypasses cached container state and avoids spurious exec, health, and stop commands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-startup-bypass-'));
  let healthRequestsBeforeStart = 0;
  let started = false;
  const server = createServer((_req, res) => {
    if (!started) {
      healthRequestsBeforeStart += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        waylandReady: true,
        firewallActive: true,
        blockedCidrs: [],
        apps: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const launcherPort = (server.address() as AddressInfo).port;

  try {
    let containerRunning = true;
    const cliCalls: string[][] = [];
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort,
      probeCacheTtlMs: 5_000,
      execContainer: async (args): Promise<string> => {
        cliCalls.push([...args]);
        if (args[0] === '--version') return 'container 0.3.0\n';
        if (args[0] === 'system' && args[1] === 'status') return 'running\n';
        if (args[0] === 'image' && args[1] === 'inspect') return '[{"id":"hi0-runtime:v1"}]';
        if (args[0] === 'list') {
          return makeAppleListOutput(
            vm.vmName,
            containerRunning ? 'running' : 'stopped',
            18080,
            launcherPort,
          );
        }
        if (args[0] === 'delete') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run' || args[0] === 'start') {
          containerRunning = true;
          started = true;
          return 'cid-restarted\n';
        }
        return '';
      },
    });

    // Write a mount-id file so a stale wasRunning=true would have triggered `exec ... cat /opt/hi0-apps/.hi0-mount-id`
    mkdirSync(vm.appsDir, { recursive: true });
    writeFileSync(join(vm.appsDir, '.hi0-mount-id'), 'mount-id-123\n', 'utf8');

    // Prime containerStateCache with running: true
    const cached = await vm.inspectContainerState();
    assert.equal(cached.running, true);
    assert.equal(vm.getCachedVmRunning(), true);

    // Container stops out-of-band without cache invalidation
    containerRunning = false;
    cliCalls.length = 0;

    // Trigger startup; ensureGuestStartedUnlocked must bypass cache and see stopped state immediately
    const status = await vm.ensureRunning();
    assert.equal(status.vmRunning, true);
    assert.equal(status.waylandReady, true);

    assert.equal(
      cliCalls.some((c) => c[0] === 'list'),
      true,
      'ensureGuestStartedUnlocked must issue a fresh container list probe',
    );
    assert.equal(
      cliCalls.some((c) => c[0] === 'exec'),
      false,
      'must not run mount-id exec when live container state is stopped',
    );
    assert.equal(
      cliCalls.some((c) => c[0] === 'stop'),
      false,
      'must not run stop command when live container state is already stopped',
    );
    assert.equal(
      healthRequestsBeforeStart,
      0,
      'must not probe guest health before starting when live container state is stopped',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Steady-state caching and single-flight deduplication remain intact without invalidation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-gen-steady-'));
  try {
    let listCalls = 0;
    let versionCalls = 0;
    let statusCalls = 0;
    const listGate = createDeferred<string>();
    const versionGate = createDeferred<string>();
    const statusGate = createDeferred<string>();

    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: 18081,
      probeCacheTtlMs: 5_000,
      execContainer: async (args): Promise<string> => {
        if (args[0] === 'list') {
          listCalls += 1;
          return listGate.promise;
        }
        if (args[0] === '--version') {
          versionCalls += 1;
          return versionGate.promise;
        }
        if (args[0] === 'system' && args[1] === 'status') {
          statusCalls += 1;
          return statusGate.promise;
        }
        return '';
      },
    });

    // Single-flight deduplication for concurrent callers
    const [p1, p2] = [vm.inspectContainerState(), vm.inspectContainerState()];
    const [d1, d2] = [vm.getEngineDiagnostics(), vm.getEngineDiagnostics()];
    const [s1, s2] = [vm.ensureSystemStarted(), vm.ensureSystemStarted()];

    assert.equal(listCalls, 1);
    assert.equal(versionCalls, 1);
    assert.equal(statusCalls, 1);

    listGate.resolve(makeAppleListOutput(vm.vmName, 'running', 18080, 18081));
    versionGate.resolve('container 0.3.0\n');
    statusGate.resolve('running\n');

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.running, true);
    assert.equal(r2.running, true);
    const [dr1, dr2] = await Promise.all([d1, d2]);
    assert.equal(dr1.available, true);
    assert.equal(dr2.available, true);
    await Promise.all([s1, s2]);

    // Subsequent reads within TTL hit cache
    assert.equal((await vm.inspectContainerState()).running, true);
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    await vm.ensureSystemStarted();

    assert.equal(listCalls, 1);
    assert.equal(versionCalls, 1);
    assert.equal(statusCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
