import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type {
  NetworkEgressApplyOptions,
  NetworkEgressApplyStatus,
  NetworkEgressPolicy,
} from '../src/network-egress.js';
import { RuntimeBootstrapManager } from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startFakeGuestLauncher(
  getExpectedToken: () => string,
  options?: {
    firewallActive?: boolean;
    blockedCidrs?: string[];
  },
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const auth = req.headers['x-hi0-launcher-token'];
    const actual = Array.isArray(auth) ? auth[0] : auth;
    const expected = getExpectedToken();
    if (expected && actual !== expected) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        waylandReady: true,
        firewallActive: options?.firewallActive ?? true,
        blockedCidrs: options?.blockedCidrs ?? ['10.0.0.0/8'],
        apps: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('waitForGuestReadyUnlocked overlaps applyNetworkEgressPolicy with health polling and awaits completion before returning ready', async () => {
  const baseDir = makeTmpDir('hi0-fw-overlap-ok-');
  const events: string[] = [];
  let healthPolls = 0;
  let releaseFirewallPush!: () => void;
  const firewallPushGate = new Promise<void>((resolve) => {
    releaseFirewallPush = resolve;
  });
  let signalWaylandReadyPolled!: () => void;
  const waylandReadyPolled = new Promise<void>((resolve) => {
    signalWaylandReadyPolled = resolve;
  });

  class OverlappedPushDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {}

    protected override async fetchGuestHealth() {
      healthPolls += 1;
      events.push(`health:${healthPolls}`);
      if (healthPolls < 3) {
        return null;
      }
      signalWaylandReadyPolled();
      return {
        waylandReady: true,
        firewallActive: false,
        blockedCidrs: [],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
      applyOptions?: NetworkEgressApplyOptions,
    ): Promise<NetworkEgressApplyStatus> {
      events.push('fw:start');
      assert.deepEqual(applyOptions, { refreshIfChanged: true, skipRunningCheck: true });
      await firewallPushGate;
      events.push('fw:done');
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        blockedCidrs: ['10.0.0.0/8', '169.254.0.0/16'],
        applyMethod: 'restore',
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new OverlappedPushDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const readyPromise = driver.ensureRunning();
    let settled = false;
    void readyPromise.then(() => {
      settled = true;
    });

    // Wait until health polling reaches waylandReady while firewall push is still in flight
    await waylandReadyPolled;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events[0], 'fw:start', 'firewall push must start before/alongside first health poll');
    assert.ok(events.includes('health:3'), 'health polling must progress concurrently while firewall push is in flight');
    assert.equal(settled, false, 'waitForGuestReadyUnlocked must await in-flight firewall push before returning ready');

    releaseFirewallPush();
    const status = await readyPromise;
    assert.equal(status.waylandReady, true);
    assert.equal(status.firewallActive, true);
    assert.deepEqual(status.blockedCidrs, ['10.0.0.0/8', '169.254.0.0/16']);
    assert.equal(events[events.length - 1], 'fw:done');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked retries overlapped firewall push with short backoff during early boot', async () => {
  const baseDir = makeTmpDir('hi0-fw-overlap-retry-');
  let healthPolls = 0;
  let fwAttempts = 0;
  const retrySleeps: number[] = [];

  class EarlyBootRetryDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {
      await new Promise((r) => setTimeout(r, 5));
    }
    protected override async sleepFirewallRetry(ms: number): Promise<void> {
      retrySleeps.push(ms);
    }

    protected override async fetchGuestHealth() {
      healthPolls += 1;
      if (healthPolls < 4) {
        return null;
      }
      return {
        waylandReady: true,
        firewallActive: false,
        blockedCidrs: [],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
    ): Promise<NetworkEgressApplyStatus> {
      fwAttempts += 1;
      if (fwAttempts <= 2) {
        return {
          ok: false,
          firewallActive: false,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          error: 'container exec failed: container not running yet',
          appliedAt: Date.now(),
        };
      }
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        blockedCidrs: ['10.0.0.0/8', '169.254.169.254/32'],
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new EarlyBootRetryDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const status = await driver.ensureRunning();
    assert.equal(status.waylandReady, true);
    assert.equal(status.firewallActive, true);
    assert.deepEqual(status.blockedCidrs, ['10.0.0.0/8', '169.254.169.254/32']);
    assert.equal(fwAttempts, 3, 'firewall push must retry early-boot exec failures until succeeding');
    assert.deepEqual(retrySleeps, [100, 200], 'early-boot firewall retry must use short exponential backoff');
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked supersedes in-flight firewall push when upgradeAndRestartLegacyGuestRuntime restarts the container', async () => {
  const baseDir = makeTmpDir('hi0-fw-legacy-upgrade-');
  let healthPolls = 0;
  let upgradeCalls = 0;
  let fwCalls = 0;
  let releaseFirstPush!: () => void;
  const firstPushGate = new Promise<void>((resolve) => {
    releaseFirstPush = resolve;
  });

  class LegacyUpgradeDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: false };
    }
    protected override async sleep(_ms: number): Promise<void> {}

    protected override async fetchGuestHealth() {
      healthPolls += 1;
      if (healthPolls === 1) {
        this.legacyLauncherTokenMissing = true;
        return null;
      }
      return {
        waylandReady: true,
        firewallActive: false,
        blockedCidrs: [],
        apps: [],
      };
    }

    protected override async upgradeAndRestartLegacyGuestRuntime(): Promise<boolean> {
      upgradeCalls += 1;
      return true;
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
    ): Promise<NetworkEgressApplyStatus> {
      fwCalls += 1;
      const callNum = fwCalls;
      if (callNum === 1) {
        // Pre-upgrade container push hangs until after upgrade completes
        await firstPushGate;
        return {
          ok: true,
          firewallActive: true,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          blockedCidrs: ['192.0.2.1/32'], // stale pre-upgrade marker
          appliedAt: Date.now(),
        };
      }
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        blockedCidrs: ['10.0.0.0/8', '172.16.0.0/12'],
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new LegacyUpgradeDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const status = await driver.ensureRunning();
    // Release the superseded pre-upgrade push afterwards to ensure no unhandled rejection or state leak
    releaseFirstPush();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(upgradeCalls, 1);
    assert.equal(fwCalls, 2, 'must launch a fresh firewall push against the upgraded container');
    assert.equal(status.waylandReady, true);
    assert.equal(status.firewallActive, true);
    assert.deepEqual(
      status.blockedCidrs,
      ['10.0.0.0/8', '172.16.0.0/12'],
      'must await and use the post-upgrade firewall push result rather than the superseded pre-upgrade push',
    );
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked logs warning and reports firewallActive=false when overlapped push fails or throws', async () => {
  const baseDir = makeTmpDir('hi0-fw-overlap-fail-');
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(' '));
  };

  let shouldThrow = false;

  class FailingFirewallDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {}
    protected override async sleepFirewallRetry(_ms: number): Promise<void> {}

    protected override async fetchGuestHealth() {
      return {
        waylandReady: true,
        // Guest health claims firewallActive: true, but host-authoritative push MUST override fail-closed
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
    ): Promise<NetworkEgressApplyStatus> {
      if (shouldThrow) {
        throw new Error('root exec timed out');
      }
      return {
        ok: false,
        firewallActive: false,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        error: 'iptables-restore failed',
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new FailingFirewallDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const st1 = await driver.ensureRunning();
    assert.equal(st1.waylandReady, true);
    assert.equal(st1.firewallActive, false, 'failed firewall push must set firewallActive=false');
    assert.ok(
      warnings.some((w) => w.includes('iptables-restore failed')),
      'failed firewall push must log a warning',
    );

    warnings.length = 0;
    shouldThrow = true;
    const st2 = await driver.ensureRunning();
    assert.equal(st2.waylandReady, true);
    assert.equal(st2.firewallActive, false, 'thrown firewall push error must set firewallActive=false');
    assert.ok(
      warnings.some((w) => w.includes('root exec timed out')),
      'thrown firewall push error must log a warning',
    );
  } finally {
    console.warn = origWarn;
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('Hub reconnect deduplicates firewall push between createHubServer() and bootstrap.start(), passes refreshIfChanged+skipRunningCheck, and invalidates on mutations/lifecycle', async () => {
  const baseDir = makeTmpDir('hi0-fw-reconnect-dedup-');
  let activeToken = 'c'.repeat(64);
  const launcher = await startFakeGuestLauncher(() => activeToken, {
    firewallActive: true,
    blockedCidrs: ['10.0.0.0/8'],
  });

  const rootExecPayloads: Array<Record<string, unknown>> = [];
  let containerRunning = true;
  let containerPaused = false;
  let containerExists = true;

  class ReconnectDedupDriver extends AppleContainerVmDriver {
    override async execGuestRootCommand(
      argv: readonly string[],
    ): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
      const payload = JSON.parse(argv[3] ?? '{}') as Record<string, unknown>;
      rootExecPayloads.push(payload);
      return {
        ok: true,
        exitCode: 0,
        stdout: `${JSON.stringify({
          ok: true,
          firewallActive: true,
          mode: payload.mode ?? 'all',
          allowedDomains: payload.allowedDomains ?? [],
          blockedCidrs: ['10.0.0.0/8', '169.254.0.0/16'],
          applyMethod: payload.refreshIfChanged ? 'unchanged' : 'restore',
          unchanged: Boolean(payload.refreshIfChanged),
        })}\n`,
        stderr: '',
      };
    }

    protected override async restoreRuntimeSnapshotUnlocked() {
      return {
        commit: async () => undefined,
        rollback: async () => undefined,
      };
    }
  }

  let hub: Awaited<ReturnType<typeof createHubServer>> | null = null;
  try {
    const driver: ReconnectDedupDriver = new ReconnectDedupDriver({
      baseDataDir: baseDir,
      displayPort: 18080,
      launcherPort: launcher.port,
      launcherToken: activeToken,
      execContainer: async (args): Promise<string> => {
        if (args[0] === '--version') return 'container 0.3.0\n';
        if (args[0] === 'system' && args[1] === 'status') return 'running\n';
        if (args[0] === 'image' && args[1] === 'inspect') return '[{"id":"hi0-runtime:v1"}]';
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/opt/hi0-apps/.hi0-mount-id') {
          const { readFileSync } = await import('node:fs');
          return `${readFileSync(join(baseDir, 'apps', '.hi0-mount-id'), 'utf8').trim()}\n`;
        }
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/workspace/.hi0/.hi0-mount-id') {
          const { readFileSync } = await import('node:fs');
          return `${readFileSync(join(driver.workspaceDir, '.hi0', '.hi0-mount-id'), 'utf8').trim()}\n`;
        }
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: driver.vmName,
              status: containerRunning ? 'running' : containerPaused ? 'paused' : 'stopped',
              configuration: {
                id: driver.vmName,
                publishedPorts: [
                  { hostPort: 18080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                  { hostPort: driver.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'start') {
          activeToken = driver.getLauncherToken();
          containerRunning = true;
          containerPaused = false;
          return '';
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = driver.getLauncherToken();
          containerExists = true;
          containerRunning = true;
          return 'cid-recreated\n';
        }
        return '';
      },
    });

    const recordedApplyOptions: Array<NetworkEgressApplyOptions | undefined> = [];
    const origApply = driver.applyNetworkEgressPolicy.bind(driver);
    driver.applyNetworkEgressPolicy = async (policy, applyOptions) => {
      recordedApplyOptions.push(applyOptions);
      return origApply(policy, applyOptions);
    };

    const spaceConfig = new SpaceConfigManager(baseDir);
    hub = await createHubServer({
      port: 0,
      baseDataDir: baseDir,
      spaceConfig,
      workspaceDir: spaceConfig.getState().spaceDir,
      initialVmRunning: true,
      vm: driver,
    });

    // 1. createHubServer() verified the already-running VM with refreshIfChanged + skipRunningCheck
    assert.equal(recordedApplyOptions.length, 1);
    assert.deepEqual(recordedApplyOptions[0], {
      refreshIfChanged: true,
      skipRunningCheck: true,
    });
    assert.equal(rootExecPayloads.length, 1);
    assert.equal(rootExecPayloads[0]?.refreshIfChanged, true);

    // Persist the matching config fingerprint for the simulated already-running container
    writeFileSync(
      join(baseDir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: driver.runtime,
        vmName: driver.vmName,
        fingerprint: driver.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    // 2. Follow-up bootstrap.start() -> driver.ensureRunning() reuses that verified state (no duplicate push)
    const bootstrap = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(baseDir, 'runtime-cache'),
      checkRemoteFreshness: false,
    });
    const snap = await bootstrap.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(
      rootExecPayloads.length,
      1,
      'bootstrap.start() must not execute a duplicate firewall push after createHubServer() verified the running VM',
    );
    const cached = driver.peekCachedStatus();
    assert.equal(cached?.firewallActive, true);
    assert.deepEqual(cached?.blockedCidrs, ['10.0.0.0/8', '169.254.0.0/16']);

    // 3. Policy update invalidates deduplication state
    await driver.applyNetworkEgressPolicy(
      { mode: 'all', allowedDomains: [] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 2);
    driver.setEgressPolicy({ mode: 'allowlist', allowedDomains: ['example.com'] });
    await driver.ensureRunning();
    assert.equal(rootExecPayloads.length, 3, 'policy update must invalidate verified egress deduplication');

    // 4. Proxy endpoint change invalidates deduplication state
    await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['example.com'] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 4);
    driver.setEgressProxyEndpoint({
      hostGatewayIp: '192.168.64.1',
      port: 49999,
      url: 'http://192.168.64.1:49999',
    });
    await driver.ensureRunning();
    assert.equal(rootExecPayloads.length, 5, 'proxy endpoint change must invalidate verified egress deduplication');

    // 5. restart() invalidates deduplication state
    await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['example.com'] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 6);
    await driver.restart();
    assert.equal(rootExecPayloads.length, 7, 'restart() must invalidate verified egress deduplication');

    // 6. pause() + resume() invalidates deduplication state
    await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['example.com'] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 8);
    await driver.pause();
    await driver.resume();
    assert.equal(rootExecPayloads.length, 9, 'pause/resume must invalidate verified egress deduplication');

    // 7. restoreSnapshot() invalidates deduplication state
    const snapId = 'snap-dedup-test';
    const snapDir = join(driver.getSnapshotsRootDir(), snapId);
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, 'manifest.json'),
      JSON.stringify({
        id: snapId,
        name: 'dedup-test',
        runtime: driver.runtime,
        vmName: driver.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 1024,
        includesWorkspace: false,
        artifactType: 'oci-image',
        artifactRef: 'hi0-snapshot:test',
      }),
      'utf8',
    );
    await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['example.com'] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 10);
    await driver.restoreSnapshot(snapId);
    assert.equal(rootExecPayloads.length, 11, 'restoreSnapshot() must invalidate verified egress deduplication');

    // 8. reset() invalidates deduplication state
    await driver.applyNetworkEgressPolicy(
      { mode: 'allowlist', allowedDomains: ['example.com'] },
      { refreshIfChanged: true, skipRunningCheck: true },
    );
    assert.equal(rootExecPayloads.length, 12);
    await driver.reset();
    assert.equal(rootExecPayloads.length, 13, 'reset() must invalidate verified egress deduplication');
  } finally {
    if (hub) await hub.close();
    await launcher.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked aborts sleepFirewallRetry immediately on waylandReady before fetchGuestHealth resolves', async () => {
  const baseDir = makeTmpDir('hi0-fw-wake-concurrent-');
  const events: string[] = [];
  let fwAttempts = 0;

  let signalRetrySleepEntered!: () => void;
  const retrySleepEntered = new Promise<void>((resolve) => {
    signalRetrySleepEntered = resolve;
  });

  let signalSecondAttemptStarted!: () => void;
  const secondAttemptStarted = new Promise<void>((resolve) => {
    signalSecondAttemptStarted = resolve;
  });

  let releaseHealth!: () => void;
  const healthGate = new Promise<void>((resolve) => {
    releaseHealth = resolve;
  });

  let signalHealthDone!: () => void;
  const healthDone = new Promise<void>((resolve) => {
    signalHealthDone = resolve;
  });

  let releaseSecondAttempt!: () => void;
  const secondAttemptGate = new Promise<void>((resolve) => {
    releaseSecondAttempt = resolve;
  });

  class WakeConcurrentDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {}

    protected override async sleepFirewallRetry(ms: number, signal?: AbortSignal): Promise<void> {
      events.push(`fw:sleep-start:${ms}`);
      signalRetrySleepEntered();
      await super.sleepFirewallRetry(ms, signal);
      if (signal?.aborted) {
        events.push('fw:sleep-aborted');
      }
    }

    protected override async probeGuestReady(): Promise<{ waylandReady: boolean } | null> {
      await retrySleepEntered;
      events.push('probe:ready');
      return { waylandReady: true };
    }

    protected override async fetchGuestHealth() {
      events.push('health:start');
      await healthGate;
      events.push('health:done');
      signalHealthDone();
      return {
        waylandReady: true,
        firewallActive: false,
        blockedCidrs: [],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
    ): Promise<NetworkEgressApplyStatus> {
      fwAttempts += 1;
      events.push(`fw:attempt:${fwAttempts}`);
      if (fwAttempts === 1) {
        return {
          ok: false,
          firewallActive: false,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          error: 'container not ready yet',
          appliedAt: Date.now(),
        };
      }
      signalSecondAttemptStarted();
      await secondAttemptGate;
      events.push('fw:done');
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        blockedCidrs: ['10.0.0.0/8', '169.254.0.0/16'],
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new WakeConcurrentDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const readyPromise = driver.ensureRunning();
    let settled = false;
    void readyPromise.then(() => {
      settled = true;
    });

    // Firewall retry sleep must be aborted and the final attempt must start
    // BEFORE fetchGuestHealth() resolves.
    await secondAttemptStarted;
    assert.ok(
      events.includes('fw:sleep-aborted'),
      'markWaylandReady() must abort sleepFirewallRetry before fetchGuestHealth() resolves',
    );
    assert.ok(
      events.includes('health:start'),
      'fetchGuestHealth() must run concurrently with the woken firewall push',
    );
    assert.ok(
      !events.includes('health:done'),
      'second firewall attempt must start while fetchGuestHealth() is still pending',
    );
    assert.equal(settled, false);

    // Even after fetchGuestHealth() resolves, waitForGuestReadyUnlocked must still
    // block until activeFirewallPush.promise settles.
    releaseHealth();
    await healthDone;
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(events.includes('health:done'));
    assert.equal(
      settled,
      false,
      'waitForGuestReadyUnlocked must remain blocked until activeFirewallPush.promise settles',
    );

    releaseSecondAttempt();
    const status = await readyPromise;
    assert.equal(status.waylandReady, true);
    assert.equal(status.firewallActive, true);
    assert.deepEqual(status.blockedCidrs, ['10.0.0.0/8', '169.254.0.0/16']);
    assert.ok(events.indexOf('fw:sleep-aborted') < events.indexOf('health:done'));
    assert.ok(events.indexOf('fw:attempt:2') < events.indexOf('health:done'));
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked blocks until woken firewall push settles and reports firewallActive=false on failure', async () => {
  const baseDir = makeTmpDir('hi0-fw-wake-fail-closed-');
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((a) => String(a)).join(' '));
  };

  let fwAttempts = 0;
  let signalRetrySleepEntered!: () => void;
  const retrySleepEntered = new Promise<void>((resolve) => {
    signalRetrySleepEntered = resolve;
  });

  let signalSecondAttemptStarted!: () => void;
  const secondAttemptStarted = new Promise<void>((resolve) => {
    signalSecondAttemptStarted = resolve;
  });

  let releaseSecondAttempt!: () => void;
  const secondAttemptGate = new Promise<void>((resolve) => {
    releaseSecondAttempt = resolve;
  });

  let healthResolved = false;

  class WakeFailClosedDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {}

    protected override async sleepFirewallRetry(ms: number, signal?: AbortSignal): Promise<void> {
      signalRetrySleepEntered();
      await super.sleepFirewallRetry(ms, signal);
    }

    protected override async probeGuestReady(): Promise<{ waylandReady: boolean } | null> {
      await retrySleepEntered;
      return { waylandReady: true };
    }

    protected override async fetchGuestHealth() {
      healthResolved = true;
      return {
        waylandReady: true,
        // Guest claims active, but host-authoritative push failure must override fail-closed.
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
        apps: [],
      };
    }

    override async applyNetworkEgressPolicy(
      policy: NetworkEgressPolicy,
    ): Promise<NetworkEgressApplyStatus> {
      fwAttempts += 1;
      if (fwAttempts === 1) {
        return {
          ok: false,
          firewallActive: false,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          error: 'early boot failure',
          appliedAt: Date.now(),
        };
      }
      signalSecondAttemptStarted();
      await secondAttemptGate;
      return {
        ok: false,
        firewallActive: false,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        error: 'post-ready iptables-restore failed',
        appliedAt: Date.now(),
      };
    }
  }

  try {
    const driver = new WakeFailClosedDriver({
      baseDataDir: baseDir,
      workspaceDir: join(baseDir, 'space'),
      localMode: false,
    });

    const readyPromise = driver.ensureRunning();
    let settled = false;
    void readyPromise.then(() => {
      settled = true;
    });

    await secondAttemptStarted;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(healthResolved, true, 'fetchGuestHealth() should already have resolved');
    assert.equal(
      settled,
      false,
      'waitForGuestReadyUnlocked must wait for activeFirewallPush.promise before reporting ready',
    );

    releaseSecondAttempt();
    const status = await readyPromise;
    assert.equal(status.waylandReady, true);
    assert.equal(
      status.firewallActive,
      false,
      'failed woken firewall push must fail closed with firewallActive=false',
    );
    assert.ok(
      warnings.some((w) => w.includes('post-ready iptables-restore failed')),
      'failed woken firewall push must log a warning',
    );
  } finally {
    console.warn = origWarn;
    rmSync(baseDir, { recursive: true, force: true });
  }
});
