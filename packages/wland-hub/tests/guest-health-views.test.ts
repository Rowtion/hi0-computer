import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

interface RecordedHealthRequest {
  url: string;
  pathname: string;
  view: string | null;
  token: string | undefined;
}

async function startScopedGuestLauncher(options: {
  legacyMode?: boolean;
  getExpectedToken?: () => string;
  getWaylandReady?: () => boolean;
  getMountIds?: () => { apps?: string; workspace?: string } | undefined;
  shouldReturnLegacyToken403?: () => boolean;
  onRequest?: (req: RecordedHealthRequest) => void;
}): Promise<{
  server: Server;
  port: number;
  requests: RecordedHealthRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedHealthRequest[] = [];
  const server = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const authHeader = req.headers['x-hi0-launcher-token'];
    const token = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    const record: RecordedHealthRequest = {
      url: req.url ?? '/',
      pathname: parsed.pathname,
      view: parsed.searchParams.get('view'),
      token,
    };
    requests.push(record);
    options.onRequest?.(record);

    if (parsed.pathname !== '/health') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }

    if (options.shouldReturnLegacyToken403?.()) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'HI0_LAUNCHER_TOKEN is not configured' }));
      return;
    }

    const expectedToken = options.getExpectedToken?.();
    if (expectedToken && token !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
      return;
    }

    const waylandReady = options.getWaylandReady ? options.getWaylandReady() : true;
    const mountIds = options.getMountIds ? options.getMountIds() : undefined;
    const fullPayload = {
      ok: true,
      waylandReady,
      firewallActive: true,
      blockedCidrs: ['10.0.0.0/8'],
      ...(mountIds ? { mountIds } : {}),
      resources: { cpuCores: 4, memoryTotalMb: 4096 },
      apps: [
        {
          id: 'foot',
          title: 'Terminal',
          kind: 'desktop',
          category: 'system',
          description: 'Terminal',
          installed: true,
          preinstalled: true,
          running: false,
          pid: null,
          pinnedInDock: true,
        },
      ],
    };

    if (options.legacyMode) {
      // Legacy guest ignores ?view=... and always returns full status_payload()
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(fullPayload));
      return;
    }

    const view = record.view;
    if (view === 'live') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (view === 'ready') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, waylandReady }));
      return;
    }
    if (view === 'mounts') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...(mountIds ? { mountIds } : {}) }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(fullPayload));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('waitForGuestReadyUnlocked polls view=ready until ready and fetches full /health only once afterward', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-health-ready-loop-'));
  let readyPolls = 0;
  let activeToken = '';
  const launcher = await startScopedGuestLauncher({
    getExpectedToken: () => activeToken,
    getWaylandReady: () => readyPolls >= 3,
    onRequest: (r) => {
      if (r.view === 'ready') {
        readyPolls += 1;
      }
    },
  });

  class TestReadyDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      activeToken = this.getLauncherToken();
      return { recreated: true };
    }
    protected override async sleep(_ms: number): Promise<void> {}
  }

  try {
    const driver = new TestReadyDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      localMode: false,
    });
    driver.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      blockedCidrs: ['10.0.0.0/8'],
      appliedAt: Date.now(),
    });

    const status = await driver.ensureRunning();
    assert.equal(status.waylandReady, true);
    assert.equal(status.vmRunning, true);
    assert.equal(status.apps.length, 1);
    assert.equal(status.apps[0]?.id, 'foot');

    const readyReqs = launcher.requests.filter((r) => r.view === 'ready');
    const fullReqs = launcher.requests.filter((r) => r.view === null);
    assert.equal(readyReqs.length, 3, 'must poll view=ready until waylandReady turns true');
    assert.equal(fullReqs.length, 1, 'must call full GET /health exactly once after waylandReady turns true');
    assert.equal(launcher.requests[launcher.requests.length - 1]?.view, null);

    // refreshStatus() (via status() with invalidated cache) must stay on full GET /health
    driver.invalidateStatusCache();
    const refreshed = await driver.status();
    assert.equal(refreshed.waylandReady, true);
    assert.equal(launcher.requests[launcher.requests.length - 1]?.url, '/health');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForGuestReadyUnlocked preserves 403 HI0_LAUNCHER_TOKEN legacy upgrade trigger on view=ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-health-legacy-403-'));
  let returnLegacy403 = true;
  let upgradeCalls = 0;
  let activeToken = '';
  const launcher = await startScopedGuestLauncher({
    getExpectedToken: () => activeToken,
    shouldReturnLegacyToken403: () => returnLegacy403,
    getWaylandReady: () => !returnLegacy403,
  });

  class LegacyTokenUpgradeDriver extends AppleContainerVmDriver {
    override async ensureSystemStarted(): Promise<void> {}
    protected override async ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> {
      activeToken = this.getLauncherToken();
      return { recreated: false };
    }
    protected override async sleep(_ms: number): Promise<void> {}
    protected override async upgradeAndRestartLegacyGuestRuntime(): Promise<boolean> {
      upgradeCalls += 1;
      returnLegacy403 = false;
      activeToken = this.getLauncherToken();
      return true;
    }
  }

  try {
    const driver = new LegacyTokenUpgradeDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      localMode: false,
    });
    driver.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      blockedCidrs: ['10.0.0.0/8'],
      appliedAt: Date.now(),
    });

    const status = await driver.ensureRunning();
    assert.equal(status.waylandReady, true);
    assert.equal(upgradeCalls, 1, '403 on view=ready must trigger legacy guest upgrade');
    assert.equal(launcher.requests[0]?.url, '/health?view=ready');
    assert.equal(launcher.requests.filter((r) => r.view === null).length, 1);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host callers use view=live, view=mounts, and view=ready according to their needs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-health-caller-views-'));
  const token = 'b'.repeat(64);
  writeFileSync(join(dir, '.launcher-token'), `${token}\n`, 'utf8');

  let requireToken = false;
  let currentMountIds: { apps?: string; workspace?: string } = {};
  const launcher = await startScopedGuestLauncher({
    getExpectedToken: () => (requireToken ? token : ''),
    getWaylandReady: () => true,
    getMountIds: () => currentMountIds,
  });

  try {
    // 1. AppleContainerVmDriver.inspectContainerState() in localMode -> view=live
    const localOci = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      localMode: true,
    });
    const localState = await localOci.inspectContainerState();
    assert.equal(localState.running, true);
    assert.equal(launcher.requests.at(-1)?.url, '/health?view=live');

    // 2. WslVmDriver.isVmRunning() in localMode -> view=live
    const localWsl = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      localMode: true,
    });
    assert.equal(await localWsl.isVmRunning(), true);
    assert.equal(launcher.requests.at(-1)?.url, '/health?view=live');

    // Non-local drivers send launcher auth token
    requireToken = true;

    // 3. WslVmDriver.inspectRunningMappedPorts() -> view=live (both probeLauncherPort and activeMappedPorts paths)
    const wsl = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: launcher.port,
      audioPort: 18082,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    launcher.requests.length = 0;
    const mapped1 = await wsl.inspectRunningMappedPorts();
    assert.deepEqual(mapped1, {
      displayPort: 18080,
      launcherPort: launcher.port,
      audioPort: 18082,
    });
    assert.equal(launcher.requests.length, 1);
    assert.equal(launcher.requests[0]?.url, '/health?view=live');

    // Now set activeMappedPorts via ensureGuestStartedUnlocked() -> view=ready, then inspectRunningMappedPorts() -> view=live
    launcher.requests.length = 0;
    const wslStart = await (
      wsl as unknown as { ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> }
    ).ensureGuestStartedUnlocked();
    assert.deepEqual(wslStart, { recreated: false });
    assert.equal(launcher.requests.length, 1);
    assert.equal(launcher.requests[0]?.url, '/health?view=ready');

    launcher.requests.length = 0;
    const mapped2 = await wsl.inspectRunningMappedPorts();
    assert.deepEqual(mapped2, {
      displayPort: 18080,
      launcherPort: launcher.port,
      audioPort: 18082,
    });
    assert.equal(launcher.requests.length, 1);
    assert.equal(launcher.requests[0]?.url, '/health?view=live');

    // 4. BaseOciContainerVmDriver.ensureGuestStartedUnlocked() -> view=mounts
    const execCalls: string[][] = [];
    const oci: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        execCalls.push([...args]);
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: 'hi0-computer',
              status: 'running',
              configuration: {
                id: 'hi0-computer',
                publishedPorts: [
                  { hostPort: 48080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                  { hostPort: oci.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        return '';
      },
    });
    mkdirSync(oci.appsDir, { recursive: true });
    mkdirSync(join(oci.workspaceDir, '.hi0'), { recursive: true });
    writeFileSync(join(oci.appsDir, '.hi0-mount-id'), 'apps-mount-123\n', 'utf8');
    writeFileSync(join(oci.workspaceDir, '.hi0', '.hi0-mount-id'), 'ws-mount-456\n', 'utf8');
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: oci.runtime,
        vmName: oci.vmName,
        fingerprint: oci.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );
    currentMountIds = { apps: 'apps-mount-123', workspace: 'ws-mount-456' };

    launcher.requests.length = 0;
    const ociStart = await (
      oci as unknown as { ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> }
    ).ensureGuestStartedUnlocked();
    assert.deepEqual(ociStart, { recreated: false });
    assert.equal(launcher.requests.length, 1);
    assert.equal(launcher.requests[0]?.url, '/health?view=mounts');
    assert.equal(
      execCalls.some((c) => c[0] === 'exec'),
      false,
      'matching mountIds from view=mounts must avoid container exec cat',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy guest ignoring ?view=... works seamlessly with all updated host methods', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-health-legacy-compat-'));
  const token = 'd'.repeat(64);
  writeFileSync(join(dir, '.launcher-token'), `${token}\n`, 'utf8');

  let readyCount = 0;
  let requireToken = true;
  let mountIds: { apps?: string; workspace?: string } = {
    apps: 'legacy-apps-1',
    workspace: 'legacy-ws-2',
  };
  const launcher = await startScopedGuestLauncher({
    legacyMode: true,
    getExpectedToken: () => (requireToken ? token : ''),
    getWaylandReady: () => readyCount >= 2,
    getMountIds: () => mountIds,
    onRequest: (r) => {
      if (r.view === 'ready') {
        readyCount += 1;
      }
    },
  });

  try {
    // 1. OCI driver: inspectContainerState (live), ensureGuestStartedUnlocked (mounts), waitForGuestReadyUnlocked (ready -> full), status (full)
    const oci: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: 'hi0-computer',
              status: 'running',
              configuration: {
                id: 'hi0-computer',
                publishedPorts: [
                  { hostPort: 48080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                  { hostPort: oci.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        return '';
      },
    });
    oci.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      blockedCidrs: ['10.0.0.0/8'],
      appliedAt: Date.now(),
    });
    oci.ensureHostDirs();
    writeFileSync(join(oci.appsDir, '.hi0-mount-id'), `${mountIds.apps}\n`, 'utf8');
    writeFileSync(join(oci.workspaceDir, '.hi0', '.hi0-mount-id'), `${mountIds.workspace}\n`, 'utf8');
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: oci.runtime,
        vmName: oci.vmName,
        fingerprint: oci.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    const status = await oci.ensureRunning();
    assert.equal(status.vmRunning, true);
    assert.equal(status.waylandReady, true);
    assert.equal(status.apps[0]?.id, 'foot');
    assert.ok(launcher.requests.some((r) => r.view === 'mounts'));
    assert.equal(launcher.requests.filter((r) => r.view === 'ready').length, 2);
    assert.equal(launcher.requests.filter((r) => r.view === null).length, 1);

    // 2. WSL driver: inspectRunningMappedPorts (live), ensureGuestStartedUnlocked (ready), isVmRunning localMode (live)
    const wsl = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: launcher.port,
      audioPort: 18082,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    const ports = await wsl.inspectRunningMappedPorts();
    assert.deepEqual(ports, {
      displayPort: 18080,
      launcherPort: launcher.port,
      audioPort: 18082,
    });
    const wslStart = await (
      wsl as unknown as { ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }> }
    ).ensureGuestStartedUnlocked();
    assert.deepEqual(wslStart, { recreated: false });

    requireToken = false;
    const localWsl = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      localMode: true,
    });
    assert.equal(await localWsl.isVmRunning(), true);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
