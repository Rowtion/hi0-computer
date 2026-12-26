import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { RuntimeBootstrapManager } from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

async function startFakeGuestLauncher(
  getExpectedToken: () => string,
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
        firewallActive: true,
        blockedCidrs: ['10.0.0.0/8'],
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

test('AppleContainerVmDriver: cold start deduplicates probes, persists fingerprint, and reuses stopped container via start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-cold-reuse-'));
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const secretFile = join(dir, '.launcher-secrets', 'token');
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');

  let containerExists = false;
  let containerRunning = false;
  const calls: string[][] = [];
  let secretPresentAtRun = false;
  let secretPresentAtStart = false;
  let egressAppliedCount = 0;

  const makeDriver = (): AppleContainerVmDriver => {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === '--version') return 'container 0.3.0\n';
        if (args[0] === 'system' && args[1] === 'status') return 'running\n';
        if (args[0] === 'image' && args[1] === 'inspect') return '[{"id":"hi0-runtime:v1"}]';
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: 18080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'run') {
          secretPresentAtRun = existsSync(secretFile);
          activeToken = vm.getLauncherToken();
          containerExists = true;
          containerRunning = true;
          return 'cid-1\n';
        }
        if (args[0] === 'start') {
          secretPresentAtStart = existsSync(secretFile);
          activeToken = vm.getLauncherToken();
          containerRunning = true;
          return '';
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => {
      egressAppliedCount += 1;
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        appliedAt: Date.now(),
      };
    };
    return vm;
  };

  try {
    // 1. First cold start: container does not exist yet -> creates via `run -d` and persists fingerprint
    const vm1 = makeDriver();
    const live1 = await vm1.inspectRunningMappedPorts();
    assert.equal(live1, null);
    assert.equal(vm1.getCachedVmRunning(), false);

    const bs1 = new RuntimeBootstrapManager({
      driver: vm1,
      cacheDir: join(dir, 'runtime-cache'),
      checkRemoteFreshness: false,
    });
    const snap1 = await bs1.start();
    assert.equal(snap1.phase, 'ready');
    assert.equal(snap1.ready, true);
    assert.equal(secretPresentAtRun, true, 'secret file must be staged before run -d');
    assert.equal(existsSync(secretFile), false, 'secret file must be cleaned up after waylandReady');
    assert.equal(existsSync(fingerprintFile), true, 'config fingerprint must be persisted after run -d');
    assert.equal(egressAppliedCount, 1, 'host-authoritative egress firewall must be pushed on boot');

    // Verify no duplicate list/engine/image subprocesses during boot 1
    assert.equal(calls.filter((c) => c[0] === 'list').length, 1, 'container list must run once per boot');
    assert.equal(
      calls.filter((c) => c[0] === 'image' && c[1] === 'inspect').length,
      1,
      'image inspect must run once per boot',
    );
    assert.ok(
      calls.filter((c) => c[0] === 'system' && c[1] === 'status').length <= 1,
      'system status must run at most once per boot',
    );
    assert.equal(calls.filter((c) => c[0] === 'delete').length, 0, 'clean cold start must not call delete when container does not exist');
    assert.equal(calls.filter((c) => c[0] === 'run').length, 1);

    // 2. Simulate container stopped between Hub sessions, then second cold start with unchanged config
    containerRunning = false;
    calls.length = 0;
    const tokenBeforeReuse = activeToken;

    const vm2 = makeDriver();
    const live2 = await vm2.inspectRunningMappedPorts();
    assert.equal(live2, null);
    assert.equal(vm2.getCachedVmRunning(), false);

    const bs2 = new RuntimeBootstrapManager({
      driver: vm2,
      cacheDir: join(dir, 'runtime-cache'),
      checkRemoteFreshness: false,
    });
    const snap2 = await bs2.start();
    assert.equal(snap2.phase, 'ready');
    assert.equal(snap2.ready, true);

    assert.equal(calls.filter((c) => c[0] === 'list').length, 1, 'second cold start must list containers once');
    assert.equal(calls.filter((c) => c[0] === 'start').length, 1, 'matching stopped container must resume via start');
    assert.equal(calls.filter((c) => c[0] === 'delete').length, 0, 'matching stopped container must not be deleted');
    assert.equal(calls.filter((c) => c[0] === 'run').length, 0, 'matching stopped container must not run -d');
    assert.equal(secretPresentAtStart, true, 'secret file must be staged before in-place start');
    assert.equal(existsSync(secretFile), false, 'secret file must be cleaned up after in-place start');
    assert.notEqual(activeToken, tokenBeforeReuse, 'launcher token must be rotated on in-place start');
    assert.equal(egressAppliedCount, 2, 'host-authoritative egress firewall must be pushed after in-place start');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: reuses stopped container when fingerprint matches, recreates on any config change, and recovers if start fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-reuse-'));
  const linkedA = join(dir, 'linked-a');
  const linkedB = join(dir, 'linked-b');
  mkdirSync(linkedA, { recursive: true });
  mkdirSync(linkedB, { recursive: true });

  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const secretFile = join(dir, '.launcher-secrets', 'token');

  let containerExists = false;
  let containerRunning = false;
  let containerPaused = false;
  let failNextStart = false;
  let secretPresentAtStart = false;
  const appliedEgressModes: string[] = [];
  const calls: string[][] = [];

  const createDriver = (
    overrides: Partial<ConstructorParameters<typeof DockerVmDriver>[0]> = {},
  ): DockerVmDriver => {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      displayPort: 19080,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      shmSize: '512M',
      egressPolicy: { mode: 'none', allowedDomains: [] },
      egressProxyEndpoint: {
        url: 'http://172.17.0.1:41234',
        hostGatewayIp: '172.17.0.1',
        port: 41234,
      },
      linkedFolders: [
        {
          id: 'linked-a',
          name: 'linked-a',
          hostPath: linkedA,
          mountName: 'linked-a',
          readOnly: false,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
      ...overrides,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === '--version') return 'Docker version 27.0.0\n';
        if (args[0] === 'info') return '27.0.0\n';
        if (args[0] === 'image' && args[1] === 'inspect') return '[{"Id":"sha256:abc"}]';
        if (args[0] === 'inspect') {
          if (!containerExists) {
            throw Object.assign(new Error(`Error: No such object: ${vm.vmName}`), {
              stderr: `Error: No such object: ${vm.vmName}`,
            });
          }
          return JSON.stringify([
            {
              State: { Running: containerRunning, Paused: containerPaused },
              NetworkSettings: {
                Ports:
                  containerRunning || containerPaused
                    ? {
                        '48080/tcp': [{ HostPort: String(vm.displayPort) }],
                        '48081/tcp': [{ HostPort: String(vm.launcherPort) }],
                      }
                    : {},
              },
            },
          ]);
        }
        if (args[0] === 'start') {
          secretPresentAtStart = existsSync(secretFile);
          if (failNextStart) {
            failNextStart = false;
            throw new Error('container rootfs corrupted');
          }
          activeToken = vm.getLauncherToken();
          containerRunning = true;
          containerPaused = false;
          return '';
        }
        if (args[0] === 'unpause') {
          containerRunning = true;
          containerPaused = false;
          return '';
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerRunning = false;
          containerPaused = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = vm.getLauncherToken();
          containerExists = true;
          containerRunning = true;
          containerPaused = false;
          return 'cid-docker\n';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => {
      appliedEgressModes.push(policy.mode);
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        appliedAt: Date.now(),
      };
    };
    return vm;
  };

  try {
    // 1. Initial cold boot creates container via run -d
    const vmBase = createDriver();
    assert.equal(await vmBase.inspectRunningMappedPorts(), null);
    const st1 = await vmBase.ensureRunning();
    assert.equal(st1.waylandReady, true);
    assert.equal(calls.filter((c) => c[0] === 'inspect').length, 1);
    assert.equal(calls.filter((c) => c[0] === 'info').length, 0, 'daemon-responded inspect avoids duplicate docker info');
    assert.equal(calls.filter((c) => c[0] === 'rm').length, 0, 'clean cold start must not call rm when container does not exist');
    assert.equal(calls.filter((c) => c[0] === 'run').length, 1);
    const initialRunArgs = calls.find((c) => c[0] === 'run') ?? [];
    assert.ok(initialRunArgs.includes('HI0_EGRESS_MODE=none'), 'fresh container run args must still include HI0_EGRESS_MODE');
    assert.ok(
      initialRunArgs.includes('HI0_EGRESS_PROXY_URL=http://172.17.0.1:41234'),
      'fresh container run args must still include egress proxy URL',
    );
    assert.ok(
      initialRunArgs.includes('HI0_HOST_GATEWAY_IP=172.17.0.1'),
      'fresh container run args must still include host gateway IP',
    );

    // Verify every security-relevant dimension changes the canonical fingerprint
    const baseFp = vmBase.computeContainerConfigFingerprint();
    const mutations: Array<{ label: string; driver: DockerVmDriver }> = [
      { label: 'image', driver: createDriver({ image: 'hi0-runtime:v2' }) },
      { label: 'cpus', driver: createDriver({ cpus: 6 }) },
      { label: 'memory', driver: createDriver({ memory: '8G' }) },
      { label: 'shmSize', driver: createDriver({ shmSize: '1G' }) },
      { label: 'displayPort', driver: createDriver({ displayPort: 19999 }) },
      { label: 'workspaceDir', driver: createDriver({ workspaceDir: join(dir, 'other-ws') }) },
      {
        label: 'linkedFolder readOnly',
        driver: createDriver({
          linkedFolders: [
            {
              id: 'linked-a',
              name: 'linked-a',
              hostPath: linkedA,
              mountName: 'linked-a',
              readOnly: true,
              addedAt: '2026-01-01T00:00:00Z',
            },
          ],
        }),
      },
      {
        label: 'linkedFolder path',
        driver: createDriver({
          linkedFolders: [
            {
              id: 'linked-b',
              name: 'linked-b',
              hostPath: linkedB,
              mountName: 'linked-b',
              readOnly: false,
              addedAt: '2026-01-01T00:00:00Z',
            },
          ],
        }),
      },
    ];
    for (const m of mutations) {
      assert.notEqual(
        m.driver.computeContainerConfigFingerprint(),
        baseFp,
        `Changing ${m.label} must invalidate container config fingerprint`,
      );
    }

    // Volatile egress policy and proxy endpoint variables are reconciled in-place via firewall.sh
    // on start/resume and must preserve the canonical container config fingerprint.
    const volatileMutations: Array<{ label: string; driver: DockerVmDriver }> = [
      {
        label: 'egressPolicy',
        driver: createDriver({ egressPolicy: { mode: 'allowlist', allowedDomains: ['example.com'] } }),
      },
      {
        label: 'egressProxyEndpoint',
        driver: createDriver({
          egressProxyEndpoint: {
            url: 'http://172.17.0.1:49999',
            hostGatewayIp: '172.17.0.1',
            port: 49999,
          },
        }),
      },
      {
        label: 'unset egressProxyEndpoint',
        driver: createDriver({ egressProxyEndpoint: undefined }),
      },
    ];
    for (const m of volatileMutations) {
      assert.equal(
        m.driver.computeContainerConfigFingerprint(),
        baseFp,
        `Changing ${m.label} must preserve container config fingerprint`,
      );
    }

    // 2. Stopped container with updated egress policy + proxy endpoint still reuses via `start`
    containerRunning = false;
    containerPaused = false;
    calls.length = 0;
    appliedEgressModes.length = 0;
    const vmReuse = createDriver({
      egressPolicy: { mode: 'allowlist', allowedDomains: ['example.com'] },
      egressProxyEndpoint: {
        url: 'http://172.17.0.1:49999',
        hostGatewayIp: '172.17.0.1',
        port: 49999,
      },
    });
    const st2 = await vmReuse.ensureRunning();
    assert.equal(st2.waylandReady, true);
    assert.equal(secretPresentAtStart, true);
    assert.equal(existsSync(secretFile), false);
    assert.equal(calls.filter((c) => c[0] === 'start').length, 1);
    assert.equal(calls.filter((c) => c[0] === 'rm').length, 0);
    assert.equal(calls.filter((c) => c[0] === 'run').length, 0);
    assert.deepEqual(appliedEgressModes, ['allowlist']);

    // 2b. Paused container with updated egress policy + proxy endpoint resumes via `unpause`
    containerRunning = false;
    containerPaused = true;
    calls.length = 0;
    appliedEgressModes.length = 0;
    const vmResumePaused = createDriver({
      egressPolicy: { mode: 'all', allowedDomains: [] },
      egressProxyEndpoint: {
        url: 'http://172.17.0.1:51111',
        hostGatewayIp: '172.17.0.1',
        port: 51111,
      },
    });
    const stPausedResume = await vmResumePaused.resume();
    assert.equal(stPausedResume.waylandReady, true);
    assert.equal(calls.filter((c) => c[0] === 'unpause').length, 1, 'paused container with egress/proxy change must resume via unpause');
    assert.equal(calls.filter((c) => c[0] === 'rm').length, 0);
    assert.equal(calls.filter((c) => c[0] === 'run').length, 0);
    assert.deepEqual(appliedEgressModes, ['all']);

    // 3. Changed linked folder readOnly flag -> must rm -f and run -d (never `start`)
    containerRunning = false;
    calls.length = 0;
    const vmChanged = createDriver({
      linkedFolders: [
        {
          id: 'linked-a',
          name: 'linked-a',
          hostPath: linkedA,
          mountName: 'linked-a',
          readOnly: true,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const st3 = await vmChanged.ensureRunning();
    assert.equal(st3.waylandReady, true);
    assert.equal(calls.filter((c) => c[0] === 'start').length, 0, 'mismatched fingerprint must not call start');
    assert.equal(calls.filter((c) => c[0] === 'rm').length, 1);
    const runCall = calls.find((c) => c[0] === 'run');
    assert.ok(runCall && runCall.includes(`${linkedA}:/projects/linked-a:ro`));

    // 4. In-place `start` failure -> cleans up secret file and automatically recovers via rm -f + run -d
    containerRunning = false;
    failNextStart = true;
    calls.length = 0;
    const vmRecover = createDriver({
      linkedFolders: [
        {
          id: 'linked-a',
          name: 'linked-a',
          hostPath: linkedA,
          mountName: 'linked-a',
          readOnly: true,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const st4 = await vmRecover.ensureRunning();
    assert.equal(st4.waylandReady, true);
    assert.equal(existsSync(secretFile), false, 'secret file must be cleaned up after recovery');
    assert.equal(calls.filter((c) => c[0] === 'start').length, 1);
    assert.equal(calls.filter((c) => c[0] === 'rm').length, 1);
    assert.equal(calls.filter((c) => c[0] === 'run').length, 1);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: probe cache deduplicates ensureSystemStarted and invalidates on error, mutation, or TTL expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-probe-cache-'));
  let infoCalls = 0;
  let versionCalls = 0;
  let failInfo = false;

  try {
    const vm = new DockerVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 40,
      execCli: async (args) => {
        if (args[0] === '--version') {
          versionCalls += 1;
          return 'Docker version 27.0.0\n';
        }
        if (args[0] === 'info') {
          infoCalls += 1;
          if (failInfo) throw new Error('daemon offline');
          return '27.0.0\n';
        }
        if (args[0] === 'inspect') {
          throw Object.assign(new Error('Error: No such object: hi0-computer'), {
            stderr: 'Error: No such object: hi0-computer',
          });
        }
        return '';
      },
    });

    // Cached within TTL
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    assert.equal((await vm.getEngineDiagnostics()).available, true);
    assert.equal(versionCalls, 1);

    await vm.ensureSystemStarted();
    await vm.ensureSystemStarted();
    assert.equal(infoCalls, 1);

    // Invalidated by TTL expiry
    await new Promise((r) => setTimeout(r, 55));
    await vm.ensureSystemStarted();
    assert.equal(infoCalls, 2);

    // Invalidated by mutation (setLinkedFolders)
    const linked = join(dir, 'proj');
    mkdirSync(linked, { recursive: true });
    await vm.setLinkedFolders([
      {
        id: 'proj',
        name: 'proj',
        hostPath: linked,
        mountName: 'proj',
        readOnly: true,
        addedAt: '2026-01-01T00:00:00Z',
      },
    ]);
    // setLinkedFolders calls isVmRunning() which hits daemon-responded inspect (marks engine active),
    // so invalidate explicitly and verify failure is never cached:
    vm.invalidateProbeCache();
    failInfo = true;
    await assert.rejects(() => vm.ensureSystemStarted(), /daemon offline/);
    assert.equal(infoCalls, 3);
    failInfo = false;
    await vm.ensureSystemStarted();
    assert.equal(infoCalls, 4, 'failed ensureSystemStarted must not be cached');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createHubServer: skips vm.status() when initialVmRunning is known false or true', async () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'hi0-hub-skip-stopped-'));
  const dir2 = mkdtempSync(join(tmpdir(), 'hi0-hub-skip-running-'));

  let statusCallsStopped = 0;
  let egressCallsStopped = 0;
  const spaceConfig1 = new SpaceConfigManager(dir1);
  const hubStopped = await createHubServer({
    port: 0,
    baseDataDir: dir1,
    spaceConfig: spaceConfig1,
    workspaceDir: spaceConfig1.getState().spaceDir,
    initialVmRunning: false,
    vm: {
      status: async () => {
        statusCallsStopped += 1;
        return {
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: false,
          waylandReady: false,
          workspaceDir: spaceConfig1.getState().spaceDir,
          apps: [],
        };
      },
      ensureRunning: async () => {
        throw new Error('not expected');
      },
      reset: async () => {
        throw new Error('not expected');
      },
      launchApp: async () => ({ ok: true }),
      applyNetworkEgressPolicy: async (policy) => {
        egressCallsStopped += 1;
        return {
          ok: true,
          firewallActive: true,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          appliedAt: Date.now(),
        };
      },
    },
  });

  let statusCallsRunning = 0;
  let egressCallsRunning = 0;
  const spaceConfig2 = new SpaceConfigManager(dir2);
  const hubRunning = await createHubServer({
    port: 0,
    baseDataDir: dir2,
    spaceConfig: spaceConfig2,
    workspaceDir: spaceConfig2.getState().spaceDir,
    initialVmRunning: true,
    vm: {
      status: async () => {
        statusCallsRunning += 1;
        return {
          runtime: 'apple-container',
          vmName: 'hi0-computer',
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: spaceConfig2.getState().spaceDir,
          apps: [],
        };
      },
      ensureRunning: async () => {
        throw new Error('not expected');
      },
      reset: async () => {
        throw new Error('not expected');
      },
      launchApp: async () => ({ ok: true }),
      applyNetworkEgressPolicy: async (policy) => {
        egressCallsRunning += 1;
        return {
          ok: true,
          firewallActive: true,
          mode: policy.mode,
          allowedDomains: policy.allowedDomains,
          appliedAt: Date.now(),
        };
      },
    },
  });

  try {
    assert.equal(statusCallsStopped, 0, 'createHubServer must skip vm.status() when initialVmRunning is false');
    assert.equal(egressCallsStopped, 0, 'egress policy must wait for guest boot when VM is stopped');

    assert.equal(statusCallsRunning, 0, 'createHubServer must skip vm.status() when initialVmRunning is true');
    assert.equal(egressCallsRunning, 1, 'reconnect to running VM must immediately apply egress policy');
  } finally {
    await hubStopped.close();
    await hubRunning.close();
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('WslVmDriver: cold boot via RuntimeBootstrapManager runs wsl --status once and skips --set-default-version 2', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-single-probe-'));
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const wslCalls: string[][] = [];
  let running = false;

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args): Promise<{ stdout: string; stderr: string }> => {
        wslCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--set-default-version') return { stdout: '', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? `${driver.distroName}\n` : '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        running = true;
        activeToken = driver.getLauncherToken();
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 54321,
          stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        return fakeProc as unknown as ReturnType<
          NonNullable<NonNullable<ConstructorParameters<typeof WslVmDriver>[0]>['spawnWsl']>
        >;
      },
    });
    driver.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // Make first health check return null (guest not started yet), then healthy after spawnWsl
    const origFetchHealth = (
      driver as unknown as { fetchGuestHealth: () => Promise<unknown> }
    ).fetchGuestHealth.bind(driver);
    (driver as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () => {
      if (!running) return null;
      return origFetchHealth();
    };

    const bootstrap = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(dir, 'runtime-cache'),
      checkRemoteFreshness: false,
    });
    const snap = await bootstrap.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);

    assert.equal(
      wslCalls.filter((c) => c[0] === '--status').length,
      1,
      'WSL2 cold start must run wsl --status exactly once',
    );
    assert.equal(
      wslCalls.filter((c) => c[0] === '--set-default-version').length,
      0,
      'WSL2 cold start must NOT run wsl --set-default-version 2 (loadImageArchive already uses --version 2)',
    );
    assert.equal(
      wslCalls.filter((c) => c[0] === '--list' && c[1] === '--quiet').length,
      1,
      'WSL2 cold start must run wsl --list --quiet once',
    );
    assert.equal(
      wslCalls.filter((c) => c[0] === '--list' && c[1] === '--running').length,
      1,
      'WSL2 cold start must run wsl --list --running --quiet once when cache is empty',
    );

    // Negative diagnostics must NOT be cached across retries
    let failStatusCalls = 0;
    const failingDriver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--status') {
          failStatusCalls += 1;
          if (failStatusCalls === 1) {
            return { stdout: 'WSL 2 requires an update to its kernel component.', stderr: '' };
          }
          return { stdout: 'Default Version: 2\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    const d1 = await failingDriver.getEngineDiagnostics();
    assert.equal(d1.available, false);
    assert.equal(d1.needsKernelUpdate, true);
    const d2 = await failingDriver.getEngineDiagnostics();
    assert.equal(d2.available, true);
    assert.equal(failStatusCalls, 2, 'unavailable WSL diagnostics must not be cached');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.isVmRunning(): caches within probeCacheTtlMs, deduplicates inflight calls, respects bypassCache and probeCacheTtlMs=0, and invalidates on lifecycle transitions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-isvmrunning-cache-'));
  let running = true;
  let runningListCalls = 0;
  let releaseFirstProbe: () => void = () => undefined;
  let gateNextProbe = false;

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 5_000,
      execWsl: async (args): Promise<{ stdout: string; stderr: string }> => {
        if (args[0] === '--list' && args[1] === '--running') {
          runningListCalls += 1;
          const observedRunning = running;
          if (gateNextProbe) {
            gateNextProbe = false;
            await new Promise<void>((resolve) => {
              releaseFirstProbe = resolve;
            });
          }
          return { stdout: observedRunning ? `${driver.distroName}\n` : '', stderr: '' };
        }
        if (args[0] === '--terminate') {
          running = false;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          running = false;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        running = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 65432,
          stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        return fakeProc as unknown as ReturnType<
          NonNullable<NonNullable<ConstructorParameters<typeof WslVmDriver>[0]>['spawnWsl']>
        >;
      },
    });

    // 1. Concurrent calls share a single inflight wsl.exe --list --running --quiet execution
    gateNextProbe = true;
    const p1 = driver.isVmRunning();
    const p2 = driver.isVmRunning();
    const p3 = driver.isVmRunning();
    assert.equal(runningListCalls, 1, 'concurrent isVmRunning() calls must share one inflight wsl.exe call');
    releaseFirstProbe();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual([r1, r2, r3], [true, true, true]);
    assert.equal(runningListCalls, 1);

    // 2. Repeated calls within probeCacheTtlMs return cached boolean without spawning wsl.exe
    running = false; // mutate underlying state; cache should still return true within TTL
    assert.equal(await driver.isVmRunning(), true);
    assert.equal(runningListCalls, 1, 'repeated call within TTL must hit cache');

    // 3. bypassCache: true forces a fresh wsl.exe probe and updates cache
    assert.equal(await driver.isVmRunning({ bypassCache: true }), false);
    assert.equal(runningListCalls, 2, 'bypassCache: true must spawn a fresh wsl.exe probe');
    assert.equal(await driver.isVmRunning(), false);
    assert.equal(runningListCalls, 2, 'fresh bypassCache result must populate cache');

    // 4. Lifecycle invalidation (invalidateProbeCache / pause / unregisterDistro) clears cache and pending promise
    running = true;
    driver.invalidateProbeCache({ keepEngine: true });
    assert.equal(await driver.isVmRunning(), true);
    assert.equal(runningListCalls, 3, 'invalidateProbeCache must force a fresh probe');

    // Inflight probe invalidated mid-flight must not poison cache with stale true result
    gateNextProbe = true;
    const staleInflight = driver.isVmRunning({ bypassCache: true });
    assert.equal(runningListCalls, 4);
    driver.invalidateProbeCache({ keepEngine: true });
    releaseFirstProbe();
    assert.equal(await staleInflight, true);
    assert.equal(driver.getCachedVmRunning(), undefined, 'invalidated inflight probe must not repopulate cache');

    // pause() terminates distro and invalidates cache so subsequent probes observe stopped state
    gateNextProbe = true;
    const prePauseInflight = driver.isVmRunning();
    assert.equal(runningListCalls, 5);
    await driver.pause();
    releaseFirstProbe();
    assert.equal(await prePauseInflight, true);
    assert.equal(await driver.isVmRunning(), false, 'post-pause probe must observe stopped distro, not stale inflight true');

    // Distro retirement via unregisterDistro() invalidates cache
    running = true;
    const callsBeforeUnreg = runningListCalls;
    await driver.unregisterDistro();
    assert.equal(driver.getCachedVmRunning(), undefined, 'unregisterDistro must invalidate probe cache');
    assert.equal(await driver.isVmRunning(), false);
    assert.equal(runningListCalls, callsBeforeUnreg + 1);

    // 5. probeCacheTtlMs: 0 disables caching cleanly
    let uncachedCalls = 0;
    const uncachedDriver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      probeCacheTtlMs: 0,
      execWsl: async (args): Promise<{ stdout: string; stderr: string }> => {
        if (args[0] === '--list' && args[1] === '--running') {
          uncachedCalls += 1;
          return { stdout: `${uncachedDriver.distroName}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(await uncachedDriver.isVmRunning(), true);
    assert.equal(await uncachedDriver.isVmRunning(), true);
    assert.equal(uncachedCalls, 2, 'probeCacheTtlMs: 0 must disable caching cleanly');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.inspectRunningMappedPorts: deduplicates identical closed port, probes distinct ports concurrently, caches negative vmRunning on closed port, and reattaches when open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-inspect-ports-'));
  const origFetch = globalThis.fetch;

  try {
    // 1. Identical persisted and current launcherPort on a closed port -> only ONE HTTP probe, caches vmRunning=false
    const driverSame = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: 18081,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    const portStatePath = join(dir, `wsl-ports-${driverSame.distroName}.json`);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      portStatePath,
      JSON.stringify({ displayPort: 18080, launcherPort: 18081, audioPort: 18082 }),
      'utf8',
    );

    const probedUrlsSame: string[] = [];
    let fallbackFetchHealthCalls = 0;
    (driverSame as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () => {
      fallbackFetchHealthCalls += 1;
      return null;
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      probedUrlsSame.push(String(input));
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    const resSame = await driverSame.inspectRunningMappedPorts();
    assert.equal(resSame, null);
    assert.equal(probedUrlsSame.length, 1, 'identical persisted and current launcherPort must be probed only once');
    assert.equal(probedUrlsSame[0], 'http://127.0.0.1:18081/health');
    assert.equal(fallbackFetchHealthCalls, 0, 'must skip fallback fetchGuestHealth when persisted.launcherPort === this.launcherPort');
    assert.equal(
      driverSame.getCachedVmRunning(),
      false,
      'closed HTTP port with no active guest process must cache vmRunning=false within probeCacheTtlMs',
    );

    // 2. Live reattachment when persisted.launcherPort === this.launcherPort and port is open
    const probedUrlsOpen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      probedUrlsOpen.push(String(input));
      return new Response(JSON.stringify({ ok: true, waylandReady: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const driverOpen = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: 18081,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    const resOpen = await driverOpen.inspectRunningMappedPorts();
    assert.deepEqual(resOpen, { displayPort: 18080, launcherPort: 18081, audioPort: 18082 });
    assert.equal(probedUrlsOpen.length, 1, 'live reattachment must succeed on first probe');
    assert.equal(driverOpen.getCachedVmRunning(), true);

    // 3. Distinct persisted vs current launcherPort -> probed concurrently, not sequentially
    let inFlight = 0;
    let maxInFlight = 0;
    const probedUrlsDiff: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      probedUrlsDiff.push(String(input));
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;

    const driverDiff = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 19080,
      launcherPort: 19081,
      execWsl: async () => ({ stdout: '', stderr: '' }),
    });
    const resDiff = await driverDiff.inspectRunningMappedPorts();
    assert.equal(resDiff, null);
    assert.equal(probedUrlsDiff.length, 2);
    assert.equal(maxInFlight, 2, 'distinct persisted and current launcherPorts must be probed concurrently');
    assert.equal(driverDiff.getCachedVmRunning(), false);
  } finally {
    globalThis.fetch = origFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: cold start skips duplicate fetchGuestHealth and redundant wsl --list --running after closed port probe, and lifecycle mutations invalidate vmRunningCache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-cold-shortcircuit-'));
  const origFetch = globalThis.fetch;
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);

  try {
    const wslCalls: string[][] = [];
    let running = false;
    let spawnedProc: EventEmitter | null = null;
    let fetchHealthCountBeforeSpawn = 0;

    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      displayPort: 18080,
      launcherPort: launcher.port,
      probeCacheTtlMs: 30_000,
      execWsl: async (args) => {
        wslCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: `${driver.distroName}\n`, stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? `${driver.distroName}\n` : '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        running = true;
        activeToken = driver.getLauncherToken();
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          pid: 65432,
          stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
          stderr: new EventEmitter(),
          kill: () => true,
        });
        spawnedProc = fakeProc;
        return fakeProc as unknown as ReturnType<
          NonNullable<NonNullable<ConstructorParameters<typeof WslVmDriver>[0]>['spawnWsl']>
        >;
      },
    });
    driver.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // Simulate cold Hub boot: inspectRunningMappedPorts sees closed port -> caches vmRunning=false
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    assert.equal(await driver.inspectRunningMappedPorts(), null);
    assert.equal(driver.getCachedVmRunning(), false);

    // Restore real fetch for post-spawn waitForGuestReady, and count any fetchGuestHealth before spawnWsl
    globalThis.fetch = origFetch;
    const origFetchHealth = (
      driver as unknown as { fetchGuestHealth: () => Promise<unknown> }
    ).fetchGuestHealth.bind(driver);
    (driver as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () => {
      if (!running) {
        fetchHealthCountBeforeSpawn += 1;
        return null;
      }
      return origFetchHealth();
    };

    const bootstrap = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(dir, 'runtime-cache'),
      checkRemoteFreshness: false,
    });
    const snap = await bootstrap.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(fetchHealthCountBeforeSpawn, 0, 'cold ensureGuestStartedUnlocked must skip pre-launch fetchGuestHealth');
    assert.equal(
      wslCalls.filter((c) => c[0] === '--list' && c[1] === '--running').length,
      0,
      'cold ensureGuestStartedUnlocked must skip redundant wsl --list --running --quiet when vmRunning is cached false',
    );
    assert.equal(
      wslCalls.filter((c) => c[0] === '--set-default-version').length,
      0,
      'cold boot must not call wsl --set-default-version 2',
    );
    // vmRunningCache must have been invalidated on spawn so isVmRunning() probes live state
    assert.equal(driver.getCachedVmRunning(), undefined);
    assert.equal(await driver.isVmRunning(), true);
    assert.equal(wslCalls.filter((c) => c[0] === '--list' && c[1] === '--running').length, 1);

    // Warm start: calling ensureRunning() while guest is healthy must reuse it without respawning
    const spawnCountBeforeWarm = spawnedProc ? 1 : 0;
    const warmStatus = await driver.ensureRunning();
    assert.equal(warmStatus.waylandReady, true);
    assert.equal(spawnCountBeforeWarm, 1);
    assert.equal(driver.getCachedVmRunning(), true);

    // Guest process exit must invalidate vmRunningCache
    assert.ok(spawnedProc);
    (spawnedProc as EventEmitter).emit('exit', 0);
    assert.equal(driver.getCachedVmRunning(), undefined, 'guest process exit must invalidate vmRunningCache');
  } finally {
    globalThis.fetch = origFetch;
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
