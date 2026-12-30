import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import { AppleContainerVmDriver, type VmStatus } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

async function startFakeGuestLauncher(
  token: string | (() => string),
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const auth = req.headers['x-hi0-launcher-token'];
    const actual = Array.isArray(auth) ? auth[0] : auth;
    const expected = typeof token === 'function' ? token() : token;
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
        blockedCidrs: [],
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

test('AppleContainerVmDriver: restart() preserves container when quota unchanged, recreates with /var/lib/hi0-state when quota changes, and reset() wipes & rebuilds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-restart-'));
  const launcher = await startFakeGuestLauncher('');
  const calls: string[][] = [];
  let secretPresentAtStart = false;
  const secretFile = join(dir, '.launcher-secrets', 'token');

  try {
    let containerExists = true;
    let containerRunning = true;
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      execContainer: async (args) => {
        calls.push([...args]);
        if (args[0] === 'start') {
          secretPresentAtStart = existsSync(secretFile);
          containerRunning = true;
        }
        if (args[0] === 'stop') {
          containerRunning = false;
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
        }
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                  { hostPort: vm.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        return '';
      },
    });
    // Stub applyNetworkEgressPolicy so root exec is not spawned in unit test
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    const initialRunArgs = vm.buildContainerRunArgs();
    assert.ok(
      initialRunArgs.includes(`type=virtiofs,source=${vm.userStateDir},target=/var/lib/hi0-state`),
      'AppleContainerVmDriver must mount userStateDir at /var/lib/hi0-state',
    );
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vm.runtime,
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    // 1. Soft restart with unchanged quota & matching fingerprint -> stop + rotate token + start in-place, NO delete, NO run
    const tokenBeforeRestart = vm.getLauncherToken();
    const softStatus = await vm.restart();
    assert.equal(softStatus.vmRunning, true);
    assert.equal(softStatus.waylandReady, true);
    assert.ok(existsSync(vm.userStateDir), 'ensureHostDirs must create userStateDir');
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'delete'), false, 'Soft restart without quota change must not delete container');
    assert.equal(calls.some((c) => c[0] === 'run'), false, 'Soft restart without quota change must not recreate container');
    assert.notEqual(vm.getLauncherToken(), tokenBeforeRestart, 'In-place soft restart must rotate launcher token before start');
    assert.equal(secretPresentAtStart, true, 'In-place soft restart must stage launcher secret file before container start');
    assert.equal(existsSync(secretFile), false, 'Launcher secret file must be cleaned up once guest is ready');

    // 2. Soft restart after quota change -> stop -t 5 + delete --force + run with updated -c/-m and /var/lib/hi0-state mount
    calls.length = 0;
    vm.setResourceQuota({ cpus: 6, memoryGb: 8 });
    const quotaStatus = await vm.restart();
    assert.equal(quotaStatus.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    const quotaRunCall = calls.find((c) => c[0] === 'run');
    assert.ok(quotaRunCall, 'Quota change restart must recreate container with updated resource flags');
    assert.equal(quotaRunCall[quotaRunCall.indexOf('-c') + 1], '6');
    assert.equal(quotaRunCall[quotaRunCall.indexOf('-m') + 1], '8G');
    assert.ok(quotaRunCall.includes(`type=virtiofs,source=${vm.userStateDir},target=/var/lib/hi0-state`));

    // 3. Subsequent soft restart (quota now applied) -> back to in-place stop + start
    calls.length = 0;
    await vm.restart();
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'delete'), false);

    // 4. Factory reset -> always stops with -t 5, force-deletes, and runs fresh container
    calls.length = 0;
    const resetStatus = await vm.reset();
    assert.equal(resetStatus.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: restart() preserves container when quota unchanged, recreates with /var/lib/hi0-state when quota changes, and reset() removes & rebuilds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-restart-'));
  const launcher = await startFakeGuestLauncher('');
  const calls: string[][] = [];
  let secretPresentAtStart = false;
  const secretFile = join(dir, '.launcher-secrets', 'token');

  try {
    let containerExists = true;
    let containerRunning = true;
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      execCli: async (args) => {
        calls.push([...args]);
        if (args[0] === 'start') {
          secretPresentAtStart = existsSync(secretFile);
          containerRunning = true;
        }
        if (args[0] === 'stop') {
          containerRunning = false;
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerRunning = false;
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
        }
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') {
          if (!containerExists) return 'false';
          return JSON.stringify([
            {
              State: {
                Running: containerRunning,
                Paused: false,
                Status: containerRunning ? 'running' : 'exited',
              },
              NetworkSettings: {
                Ports: {
                  '48080/tcp': [{ HostPort: String(vm.displayPort) }],
                  '48081/tcp': [{ HostPort: String(vm.launcherPort) }],
                  '48082/tcp': [{ HostPort: String(vm.audioPort) }],
                },
              },
            },
          ]);
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    const initialRunArgs = vm.buildContainerRunArgs();
    assert.ok(
      initialRunArgs.includes(`${vm.userStateDir}:/var/lib/hi0-state`),
      'DockerVmDriver must mount userStateDir at /var/lib/hi0-state',
    );
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vm.runtime,
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    // 1. Soft restart with unchanged quota & matching fingerprint -> stop + rotate token + start, NO rm, NO run
    const tokenBeforeRestart = vm.getLauncherToken();
    const softStatus = await vm.restart();
    assert.equal(softStatus.vmRunning, true);
    assert.ok(calls.some((c) => c[0] === 'stop' && c.includes(vm.vmName)));
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'rm'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);
    assert.notEqual(vm.getLauncherToken(), tokenBeforeRestart, 'Docker in-place soft restart must rotate launcher token before start');
    assert.equal(secretPresentAtStart, true, 'Docker in-place soft restart must stage launcher secret file before start');
    assert.equal(existsSync(secretFile), false, 'Docker launcher secret file must be cleaned up once guest is ready');

    // 2. Soft restart after quota change -> stop + rm + run with new --cpus/--memory and /var/lib/hi0-state
    calls.length = 0;
    vm.setResourceQuota({ cpus: 8, memoryGb: 12 });
    await vm.restart();
    assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(vm.vmName)));
    const quotaRunCall = calls.find((c) => c[0] === 'run');
    assert.ok(quotaRunCall);
    assert.equal(quotaRunCall[quotaRunCall.indexOf('--cpus') + 1], '8');
    assert.equal(quotaRunCall[quotaRunCall.indexOf('--memory') + 1], '12G');
    assert.ok(quotaRunCall.includes(`${vm.userStateDir}:/var/lib/hi0-state`));

    // 3. Factory reset -> stop + rm + run
    calls.length = 0;
    await vm.reset();
    assert.ok(calls.some((c) => c[0] === 'stop' && c.includes(vm.vmName)));
    assert.ok(calls.some((c) => c[0] === 'rm' && c.includes(vm.vmName)));
    assert.ok(calls.some((c) => c[0] === 'run'));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: restart() terminates and re-enters without unregistering VHDX, while reset() invokes factory unregisterDistro()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-restart-'));
  const launcher = await startFakeGuestLauncher('');
  const wslCalls: string[][] = [];
  const spawnCalls: string[][] = [];
  let running = true;

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args): Promise<{ stdout: string; stderr: string }> => {
        wslCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? `${driver.distroName}\n` : '', stderr: '' };
        }
        if (args[0] === '--terminate') {
          running = false;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          running = false;
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_cmd, args) => {
        spawnCalls.push([...args]);
        running = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 12345,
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

    // Seed fake VHDX dir so we can verify restart keeps it and reset removes it
    mkdirSync(driver.wslInstallDir, { recursive: true });
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'fake-vhdx', 'utf8');

    // Make fetchGuestHealth return null on the first check inside ensureGuestStartedUnlocked so spawnWsl runs,
    // then healthy during waitForGuestReadyUnlocked.
    let healthChecks = 0;
    const origFetchHealth = (driver as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth.bind(driver);
    (driver as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () => {
      healthChecks += 1;
      if (healthChecks === 1) return null;
      return origFetchHealth();
    };

    // 1. Soft restart: terminates + re-enters, NEVER calls --unregister, VHDX stays intact
    const softStatus = await driver.restart();
    assert.equal(softStatus.vmRunning, true);
    assert.ok(wslCalls.some((c) => c[0] === '--terminate' && c[1] === driver.distroName));
    assert.equal(wslCalls.some((c) => c[0] === '--unregister'), false, 'WslVmDriver.restart() must not unregister distro');
    assert.equal(spawnCalls.length, 1, 'WslVmDriver.restart() must re-enter distro entrypoint');
    assert.equal(existsSync(join(driver.wslInstallDir, 'ext4.vhdx')), true, 'ext4 VHDX must persist across soft restart');

    // 2. Factory reset: calls --unregister and removes VHDX install dir
    wslCalls.length = 0;
    spawnCalls.length = 0;
    await driver.reset();
    assert.ok(wslCalls.some((c) => c[0] === '--terminate' && c[1] === driver.distroName));
    assert.ok(wslCalls.some((c) => c[0] === '--unregister' && c[1] === driver.distroName));
    assert.equal(existsSync(join(driver.wslInstallDir, 'ext4.vhdx')), false, 'Factory reset must remove ext4 VHDX');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: localMode rejects restart() and reset(), and concurrent restart/reset calls are serialized', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-local-serial-'));
  const launcher = await startFakeGuestLauncher('');

  try {
    const localVm = new AppleContainerVmDriver({
      baseDataDir: dir,
      localMode: true,
    });
    await assert.rejects(() => localVm.restart(), /Container restart is disabled in cloud local mode/);
    await assert.rejects(() => localVm.reset(), /Container reset is disabled in cloud local mode/);

    // Verify lifecycle serialization between concurrent restart() and reset()
    const events: string[] = [];
    let releaseFirstStop!: () => void;
    const firstStopGate = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    let stopCount = 0;

    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: vm.vmName,
              status: 'running',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                  { hostPort: vm.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          stopCount += 1;
          const idx = stopCount;
          events.push(`stop-start-${idx}`);
          if (idx === 1) {
            await firstStopGate;
          }
          events.push(`stop-end-${idx}`);
          return '';
        }
        if (args[0] === 'start') {
          events.push('start');
          return '';
        }
        if (args[0] === 'delete') {
          events.push('delete');
          return '';
        }
        if (args[0] === 'run') {
          events.push('run');
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vm.runtime,
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    const pRestart = vm.restart();
    const pReset = vm.reset();
    // Yield briefly so pRestart reaches stop-start-1 while pReset must wait in runSerializedLifecycle
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(events, ['stop-start-1'], 'Second lifecycle op must not interleave before first finishes');
    releaseFirstStop();

    await Promise.all([pRestart, pReset]);
    const restartStartIdx = events.indexOf('start');
    const resetStopIdx = events.indexOf('stop-start-2');
    assert.ok(restartStartIdx !== -1 && resetStopIdx !== -1);
    assert.ok(restartStartIdx < resetStopIdx, 'restart() must complete before serialized reset() starts');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hub server: POST /api/session/restart invokes vm.restart(), updates appliedQuota, and preserves POST /api/session/reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-restart-route-'));
  const baseDataDir = join(dir, 'app-support');
  const agentDir = join(baseDataDir, 'agent');
  const spaceConfig = new SpaceConfigManager(baseDataDir);

  let restartCalls = 0;
  let resetCalls = 0;
  const makeStatus = (): VmStatus => ({
    runtime: 'apple-container',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    workspaceDir: spaceConfig.getState().spaceDir,
    apps: [],
  });

  const hub = await createHubServer({
    port: 0,
    baseDataDir,
    spaceConfig,
    agentDir,
    workspaceDir: spaceConfig.getState().spaceDir,
    vm: {
      status: async () => makeStatus(),
      ensureRunning: async () => makeStatus(),
      launchApp: async () => ({ ok: true }),
      restart: async () => {
        restartCalls += 1;
        return makeStatus();
      },
      reset: async () => {
        resetCalls += 1;
        return makeStatus();
      },
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${hub.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // 1. Change resource quota -> restartRequired becomes true
    const initPrefsRes = await fetch(`${baseUrl}/api/system/preferences`, { headers: authHeaders });
    const initPrefs = (await initPrefsRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      preferences: { resourceQuota: { cpuCores: number; memoryGb: number } };
    };
    assert.equal(initPrefs.ok, true);
    assert.equal(initPrefs.restartRequired, false);

    const origCpu = initPrefs.preferences.resourceQuota.cpuCores;
    const nextCpu = origCpu > 1 ? origCpu - 1 : 2;
    const putPrefsRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        language: 'en-US',
        resourceQuota: {
          cpuCores: nextCpu,
          memoryGb: initPrefs.preferences.resourceQuota.memoryGb,
        },
      }),
    });
    const putPrefs = (await putPrefsRes.json()) as { ok: boolean; restartRequired: boolean };
    assert.equal(putPrefs.ok, true);
    assert.equal(putPrefs.restartRequired, true);

    // 2. Call POST /api/session/restart -> invokes vm.restart(), NOT vm.reset(), and clears restartRequired
    const restartRes = await fetch(`${baseUrl}/api/session/restart`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(restartRes.status, 200);
    const restartJson = (await restartRes.json()) as { ok: boolean; vm: VmStatus; control: Record<string, unknown> };
    assert.equal(restartJson.ok, true);
    assert.equal(restartJson.vm.vmRunning, true);
    assert.ok(restartJson.control);
    assert.equal(restartCalls, 1);
    assert.equal(resetCalls, 0);

    const afterRestartPrefsRes = await fetch(`${baseUrl}/api/system/preferences`, { headers: authHeaders });
    const afterRestartPrefs = (await afterRestartPrefsRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      appliedQuota: { cpuCores: number; memoryGb: number };
    };
    assert.equal(afterRestartPrefs.restartRequired, false, 'POST /api/session/restart must update appliedQuota');
    assert.equal(afterRestartPrefs.appliedQuota.cpuCores, nextCpu);

    // 3. Call POST /api/session/reset -> invokes vm.reset(), NOT vm.restart()
    const resetRes = await fetch(`${baseUrl}/api/session/reset`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as { ok: boolean };
    assert.equal(resetJson.ok, true);
    assert.equal(restartCalls, 1);
    assert.equal(resetCalls, 1);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: teardown uses stop -t 5 and delete --force during recovery and stop-and-remove, and surfaces non-not-found delete failures before container run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-teardown-'));
  const launcher = await startFakeGuestLauncher('');
  const calls: string[][] = [];
  let deleteError: Error | null = null;
  let running = true;
  let healthCalls = 0;

  try {
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!running) return '[]';
          return JSON.stringify([
            {
              id: 'hi0-computer',
              status: 'running',
              configuration: {
                id: 'hi0-computer',
                publishedPorts: [
                  { hostPort: 48080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'exec' && args[2] === 'cat') {
          return 'mismatch';
        }
        if (args[0] === 'delete') {
          if (deleteError) throw deleteError;
          running = false;
          return '';
        }
        if (args[0] === 'run') {
          running = true;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // 1. Non-not-found delete failure during recovery must abort BEFORE container run --name
    deleteError = Object.assign(new Error('Command failed'), { stderr: 'container daemon wedged: resource busy' });
    await assert.rejects(
      () => vm.ensureRunning(),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to remove apple-container container "hi0-computer"/);
        assert.match(err.message, /delete --force/);
        assert.match(err.message, /resource busy/);
        return true;
      },
    );
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`), 'Recovery must call stop -t 5');
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`), 'Recovery must call delete --force');
    assert.equal(
      calls.some((c) => c[0] === 'run'),
      false,
      'Non-not-found delete failure must abort before container run --name',
    );

    // 2. Explicit not-found error during delete is treated as benign and proceeds to container run
    calls.length = 0;
    deleteError = new Error('notFound: container "hi0-computer" not found');
    const origFetchHealth = (vm as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth.bind(vm);
    (vm as unknown as { fetchGuestHealth: () => Promise<unknown> }).fetchGuestHealth = async () => {
      healthCalls += 1;
      if (healthCalls === 1) return null;
      return origFetchHealth();
    };
    const recoveredStatus = await vm.ensureRunning();
    assert.equal(recoveredStatus.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run' && c.includes('--name') && c.includes(vm.vmName)));

    // 3. stopAndRemoveGuestUnlocked invokes stop -t 5 and delete --force, and surfaces non-not-found errors
    calls.length = 0;
    deleteError = null;
    await (vm as unknown as { stopAndRemoveGuestUnlocked(): Promise<void> }).stopAndRemoveGuestUnlocked();
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));

    calls.length = 0;
    deleteError = new Error('permission denied while removing container');
    await assert.rejects(
      () => (vm as unknown as { stopAndRemoveGuestUnlocked(): Promise<void> }).stopAndRemoveGuestUnlocked(),
      /Failed to remove apple-container container "hi0-computer".*permission denied/,
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: ensureRunning() reconnects healthy running container, probes fetchGuestHealth(), and reconciles pending quota changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-reconnect-'));
  const persistedToken = 'a'.repeat(64);
  writeFileSync(join(dir, '.launcher-token'), `${persistedToken}\n`, 'utf8');
  let activeToken = persistedToken;
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const calls: string[][] = [];
  let running = true;
  let healthProbeCount = 0;
  let failInitialHealthProbe = false;

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!running) return '[]';
          return JSON.stringify([
            {
              id: 'hi0-computer',
              status: 'running',
              configuration: {
                id: 'hi0-computer',
                publishedPorts: [
                  { hostPort: 48080, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                  { hostPort: vm.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/opt/hi0-apps/.hi0-mount-id') {
          const { readFileSync } = await import('node:fs');
          return readFileSync(join(vm.appsDir, '.hi0-mount-id'), 'utf8');
        }
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/workspace/.hi0/.hi0-mount-id') {
          const { readFileSync } = await import('node:fs');
          return readFileSync(join(vm.workspaceDir, '.hi0', '.hi0-mount-id'), 'utf8');
        }
        if (args[0] === 'delete') {
          running = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = vm.getLauncherToken();
          running = true;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    const vmInternal = vm as unknown as {
      hasPersistedLauncherToken: boolean;
      hasPendingQuotaChange(): boolean;
      fetchGuestHealth(): Promise<unknown>;
      ensureGuestStartedUnlocked(): Promise<{ recreated: boolean }>;
    };
    assert.equal(vmInternal.hasPersistedLauncherToken, true, 'Persisted token file must set hasPersistedLauncherToken');

    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vm.runtime,
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    const origFetchHealth = vmInternal.fetchGuestHealth.bind(vm);
    vmInternal.fetchGuestHealth = async () => {
      healthProbeCount += 1;
      if (failInitialHealthProbe && healthProbeCount === 1) {
        return null;
      }
      return origFetchHealth();
    };

    // 1. Healthy running container with matching fingerprint & ports reconnects without recreating and probes fetchGuestHealth()
    const reconnected = await vm.ensureRunning();
    assert.equal(reconnected.vmRunning, true);
    assert.equal(calls.some((c) => c[0] === 'run'), false, 'Healthy running container must be reconnected without recreation');
    assert.ok(
      healthProbeCount >= 2,
      'ensureGuestStartedUnlocked() must call fetchGuestHealth() even when hasPersistedLauncherToken is true',
    );

    // 2. When fetchGuestHealth() returns null despite hasPersistedLauncherToken === true, ensureGuestStartedUnlocked() must recreate
    calls.length = 0;
    healthProbeCount = 0;
    failInitialHealthProbe = true;
    const result = await vmInternal.ensureGuestStartedUnlocked();
    assert.deepEqual(result, { recreated: true });
    assert.equal(healthProbeCount, 1, 'ensureGuestStartedUnlocked() must have probed fetchGuestHealth() once');
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));

    // 3. Pending quota change on a running container must trigger stop + delete + recreate on ensureRunning()
    calls.length = 0;
    failInitialHealthProbe = false;
    vm.setResourceQuota({ cpus: 6, memoryGb: 8 });
    assert.equal(vmInternal.hasPendingQuotaChange(), true);
    const reconciled = await vm.ensureRunning();
    assert.equal(reconciled.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    const quotaRun = calls.find((c) => c[0] === 'run');
    assert.ok(quotaRun, 'Pending quota change must recreate running container on ensureRunning()');
    assert.equal(quotaRun[quotaRun.indexOf('-c') + 1], '6');
    assert.equal(quotaRun[quotaRun.indexOf('-m') + 1], '8G');
    assert.equal(
      vmInternal.hasPendingQuotaChange(),
      false,
      'hasPendingQuotaChange() must be cleared after ensureRunning() recreates the container',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: waitForGuestReadyUnlocked() deletes launcher secret file when 30-second readiness loop times out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-secret-timeout-'));
  const secretFile = join(dir, '.launcher-secrets', 'token');
  const origDateNow = Date.now;
  let fakeNow = 1_000_000;

  try {
    const vm = new AppleContainerVmDriver({
      baseDataDir: dir,
      execContainer: async (args) => {
        if (args[0] === 'list') return '[]';
        return '';
      },
    });
    const vmInternal = vm as unknown as {
      writeLauncherSecretFile(): string;
      fetchGuestHealth(): Promise<unknown>;
      waitForGuestReadyUnlocked(): Promise<VmStatus>;
    };

    vmInternal.writeLauncherSecretFile();
    assert.equal(existsSync(secretFile), true, 'Launcher secret file must exist before readiness wait');

    let probeAttempts = 0;
    vmInternal.fetchGuestHealth = async () => {
      probeAttempts += 1;
      // Advance virtual clock past the 30-second deadline on the first probe
      fakeNow += 31_000;
      return null;
    };

    Date.now = () => fakeNow;
    const status = await vmInternal.waitForGuestReadyUnlocked();
    assert.equal(status.waylandReady, false);
    assert.ok(probeAttempts >= 1);
    assert.equal(
      existsSync(secretFile),
      false,
      '<baseDataDir>/.launcher-secrets/token must be deleted when waitForGuestReadyUnlocked() times out',
    );
  } finally {
    Date.now = origDateNow;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseOciContainerVmDriver: restart() reconciles non-quota config drift (linked folders and egress proxy) while preserving persisted active checkpoint image across Hub restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-restart-config-drift-'));
  const linkedA = join(dir, 'linked-a');
  const linkedB = join(dir, 'linked-b');
  mkdirSync(linkedA, { recursive: true });
  mkdirSync(linkedB, { recursive: true });
  const launcher = await startFakeGuestLauncher('');
  const calls: string[][] = [];
  const localImages = new Set<string>(['hi0-runtime:v1']);
  let containerRunning = true;
  let proxyPort = 49100;

  const createAppleDriver = (opts?: {
    linkedFolders?: Array<{
      id: string;
      name: string;
      hostPath: string;
      mountName: string;
      readOnly: boolean;
      addedAt: string;
    }>;
  }) => {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
      linkedFolders: opts?.linkedFolders ?? [
        {
          id: 'linked-a',
          name: 'linked-a',
          hostPath: linkedA,
          mountName: 'linked-a',
          readOnly: false,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
      resolveEgressProxyEndpoint: async () => ({
        url: `http://192.168.64.1:${proxyPort}`,
        hostGatewayIp: '192.168.64.1',
        port: proxyPort,
      }),
      execContainer: async (args) => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.getActiveContainerName(),
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                  { hostPort: vm.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'commit') {
          localImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (!localImages.has(args[2]!)) throw new Error('missing');
          return JSON.stringify([{ size: 2048 }]);
        }
        if (args[0] === 'stop' || args[0] === 'delete') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run' || args[0] === 'start') {
          containerRunning = true;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });
    return vm;
  };

  try {
    // 1. Restore a checkpoint on driver #1
    const vm1 = createAppleDriver();
    const snap = await vm1.createSnapshot({ name: 'Drift Snap', includeWorkspace: false });
    await vm1.restoreSnapshot(snap.id);
    await vm1.flushBackgroundCleanups();
    const restoredSlotName = vm1.getActiveContainerName();

    // 2. Simulate Hub restart with unchanged config -> restart() stays in-place (stop + start, no delete/run)
    calls.length = 0;
    const vmSame = createAppleDriver();
    assert.equal(vmSame.getActiveContainerName(), restoredSlotName);
    await vmSame.restart();
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === restoredSlotName));
    assert.equal(calls.some((c) => c[0] === 'delete'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);

    // 3. Linked folder drift (non-quota) after Hub restart -> restart() recreates with new mount AND active checkpoint image
    calls.length = 0;
    const vmLinkedDrift = createAppleDriver({
      linkedFolders: [
        {
          id: 'linked-b',
          name: 'linked-b',
          hostPath: linkedB,
          mountName: 'linked-b',
          readOnly: true,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    await vmLinkedDrift.restart();
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${restoredSlotName}`));
    const linkedRun = calls.find((c) => c[0] === 'run');
    assert.ok(linkedRun, 'linked folder drift must recreate container on restart()');
    assert.ok(
      linkedRun.includes(`type=virtiofs,source=${linkedB},target=/projects/linked-b,readonly`),
      'recreated container must include updated linked folder mount',
    );
    assert.equal(
      linkedRun.at(-1),
      snap.artifactRef,
      'recreated container must preserve the restored checkpoint image',
    );

    // 4. Egress proxy endpoint drift (non-quota) -> restart() recreates with updated proxy env AND active checkpoint image
    calls.length = 0;
    proxyPort = 49222;
    await vmLinkedDrift.restart();
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vmLinkedDrift.vmName}`));
    const proxyRun = calls.find((c) => c[0] === 'run');
    assert.ok(proxyRun, 'egress proxy endpoint drift must recreate container on restart()');
    assert.ok(
      proxyRun.includes('HI0_EGRESS_PROXY_URL=http://192.168.64.1:49222'),
      'recreated container must include updated egress proxy endpoint env',
    );
    assert.equal(
      proxyRun.at(-1),
      snap.artifactRef,
      'recreated container must preserve the restored checkpoint image after egress proxy drift',
    );

    // 5. Subsequent restart with no further drift -> back to in-place stop + start
    calls.length = 0;
    await vmLinkedDrift.restart();
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vmLinkedDrift.vmName));
    assert.equal(calls.some((c) => c[0] === 'delete'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: ensureRunning() reconciles running container drift across egress proxy, linked folders, quota, audioPort, and missing fingerprint while preserving persistent mounts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-running-drift-reconcile-'));
  const linkedA = join(dir, 'linked-a');
  const linkedB = join(dir, 'linked-b');
  mkdirSync(linkedA, { recursive: true });
  mkdirSync(linkedB, { recursive: true });
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const calls: string[][] = [];
  const fingerprintPath = join(dir, '.container-config-fingerprint.json');
  let containerExists = true;
  let containerRunning = true;
  let proxyPort = 49100;
  let publishedAudioPort = 18082;
  let failDeleteOnce = false;

  const createDriver = (opts?: {
    linkedFolders?: Array<{
      id: string;
      name: string;
      hostPath: string;
      mountName: string;
      readOnly: boolean;
      addedAt: string;
    }>;
  }): AppleContainerVmDriver => {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      audioPort: 18082,
      cpus: 4,
      memory: '4G',
      linkedFolders: opts?.linkedFolders ?? [
        {
          id: 'linked-a',
          name: 'linked-a',
          hostPath: linkedA,
          mountName: 'linked-a',
          readOnly: false,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
      resolveEgressProxyEndpoint: async () => ({
        url: `http://192.168.64.1:${proxyPort}`,
        hostGatewayIp: '192.168.64.1',
        port: proxyPort,
      }),
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                  { hostPort: publishedAudioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/opt/hi0-apps/.hi0-mount-id') {
          return readFileSync(join(vm.appsDir, '.hi0-mount-id'), 'utf8');
        }
        if (args[0] === 'exec' && args[2] === 'cat' && args[3] === '/workspace/.hi0/.hi0-mount-id') {
          return readFileSync(join(vm.workspaceDir, '.hi0', '.hi0-mount-id'), 'utf8');
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'delete') {
          if (failDeleteOnce) {
            failDeleteOnce = false;
            throw new Error('delete failed: busy');
          }
          containerExists = false;
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = vm.getLauncherToken();
          containerExists = true;
          containerRunning = true;
          publishedAudioPort = vm.audioPort;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });
    return vm;
  };

  try {
    // 1. Running container with missing fingerprint -> stopped, deleted, recreated, and fresh fingerprint persisted
    const vm1 = createDriver();
    vm1.ensureHostDirs();
    writeFileSync(join(vm1.workspaceDir, 'keep.txt'), 'workspace-state', 'utf8');
    writeFileSync(join(vm1.appsDir, 'keep-app.txt'), 'apps-state', 'utf8');
    writeFileSync(join(vm1.userStateDir, 'keep-user.txt'), 'user-state', 'utf8');

    const res1 = await vm1.ensureRunning();
    assert.equal(res1.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm1.vmName}`));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm1.vmName}`));
    const run1 = calls.find((c) => c[0] === 'run');
    assert.ok(run1, 'missing fingerprint on running container must trigger recreation');
    assert.ok(run1.includes(`type=virtiofs,source=${vm1.workspaceDir},target=/workspace`));
    assert.ok(run1.includes(`type=virtiofs,source=${vm1.appsDir},target=/opt/hi0-apps`));
    assert.ok(run1.includes(`type=virtiofs,source=${vm1.userStateDir},target=/var/lib/hi0-state`));
    assert.equal(existsSync(fingerprintPath), true);
    assert.equal(readFileSync(join(vm1.workspaceDir, 'keep.txt'), 'utf8'), 'workspace-state');
    assert.equal(readFileSync(join(vm1.appsDir, 'keep-app.txt'), 'utf8'), 'apps-state');
    assert.equal(readFileSync(join(vm1.userStateDir, 'keep-user.txt'), 'utf8'), 'user-state');

    // 2. Unchanged running container -> reused in place without stop/delete/run
    calls.length = 0;
    const resReuse = await vm1.ensureRunning();
    assert.equal(resReuse.vmRunning, true);
    assert.equal(calls.some((c) => c[0] === 'stop'), false);
    assert.equal(calls.some((c) => c[0] === 'delete'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);

    // 3. Changed egress proxy endpoint -> running container recreated with updated proxy URL
    calls.length = 0;
    proxyPort = 49333;
    const resProxy = await vm1.ensureRunning();
    assert.equal(resProxy.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm1.vmName}`));
    const runProxy = calls.find((c) => c[0] === 'run');
    assert.ok(runProxy, 'changed egress proxy endpoint must recreate running container');
    assert.ok(runProxy.includes('HI0_EGRESS_PROXY_URL=http://192.168.64.1:49333'));

    // 4. Changed linked folders after Hub restart -> running container recreated with new linked folder
    calls.length = 0;
    const vmLinked = createDriver({
      linkedFolders: [
        {
          id: 'linked-b',
          name: 'linked-b',
          hostPath: linkedB,
          mountName: 'linked-b',
          readOnly: true,
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });
    const resLinked = await vmLinked.ensureRunning();
    assert.equal(resLinked.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vmLinked.vmName}`));
    const runLinked = calls.find((c) => c[0] === 'run');
    assert.ok(runLinked, 'changed linked folders must recreate running container');
    assert.ok(runLinked.includes(`type=virtiofs,source=${linkedB},target=/projects/linked-b,readonly`));

    // 5. Mismatched published audioPort on running container -> stopped and recreated
    calls.length = 0;
    publishedAudioPort = 19999;
    const resAudio = await vmLinked.ensureRunning();
    assert.equal(resAudio.vmRunning, true);
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vmLinked.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'), 'mismatched audioPort on running container must trigger recreation');

    // 6. Failed container removal clears persisted config fingerprint
    calls.length = 0;
    publishedAudioPort = 19999;
    failDeleteOnce = true;
    await assert.rejects(() => vmLinked.ensureRunning(), /Failed to remove apple-container container/);
    assert.equal(
      existsSync(fingerprintPath),
      false,
      'failed container removal must clear persisted config fingerprint',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: paused container with mismatched audioPort is recreated instead of unpaused on ensureRunning() and resume()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-paused-audio-drift-'));
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const calls: string[][] = [];
  let containerExists = true;
  let containerPaused = true;
  let containerRunning = false;
  let publishedAudioPort = 19999;

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      audioPort: 18082,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') {
          if (!containerExists) {
            throw Object.assign(new Error('Command failed'), {
              stderr: `Error: No such object: ${vm.vmName}`,
            });
          }
          return JSON.stringify([
            {
              State: {
                Running: containerRunning,
                Paused: containerPaused,
                Status: containerPaused ? 'paused' : containerRunning ? 'running' : 'exited',
              },
              NetworkSettings: {
                Ports: {
                  '48080/tcp': [{ HostPort: String(vm.displayPort) }],
                  '48081/tcp': [{ HostPort: String(vm.launcherPort) }],
                  '48082/tcp': [{ HostPort: String(publishedAudioPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerPaused = false;
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = vm.getLauncherToken();
          containerExists = true;
          containerPaused = false;
          containerRunning = true;
          publishedAudioPort = vm.audioPort;
          return '';
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          containerRunning = false;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // Write matching fingerprint so the ONLY drift is the mismatched audioPort on the paused container
    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: vm.runtime,
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );

    // 1. ensureRunning() must recreate instead of unpausing when audioPort mismatches
    const ensured = await vm.ensureRunning();
    assert.equal(ensured.vmRunning, true);
    assert.equal(calls.some((c) => c[0] === 'unpause'), false, 'paused container with mismatched audioPort must not unpause on ensureRunning()');
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));

    // 2. resume() must also recreate instead of unpausing when audioPort mismatches
    await vm.pause();
    publishedAudioPort = 19998;
    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.vmRunning, true);
    assert.equal(calls.some((c) => c[0] === 'unpause'), false, 'paused container with mismatched audioPort must not unpause on resume()');
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseOciContainerVmDriver: restart() recreates when fingerprint is absent or stale, and rotates launcher token on in-place restart when fingerprint matches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-restart-missing-fp-'));
  const fingerprintPath = join(dir, '.container-config-fingerprint.json');
  const secretFile = join(dir, '.launcher-secrets', 'token');
  let activeToken = '';
  const launcher = await startFakeGuestLauncher(() => activeToken);
  const calls: string[][] = [];
  let containerExists = true;
  let containerRunning = true;
  let stagedSecretAtStart = '';

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      displayPort: 48080,
      launcherPort: launcher.port,
      audioPort: 18082,
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          if (!containerExists) return '[]';
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                  { hostPort: vm.audioPort, containerPort: 48082 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          return '';
        }
        if (args[0] === 'run') {
          activeToken = vm.getLauncherToken();
          containerExists = true;
          containerRunning = true;
          return '';
        }
        if (args[0] === 'start') {
          stagedSecretAtStart = existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '';
          activeToken = vm.getLauncherToken();
          containerRunning = true;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // 1. Absent fingerprint -> restart() must stop, remove, recreate, and write fresh fingerprint
    assert.equal(existsSync(fingerprintPath), false);
    await vm.restart();
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`), 'missing fingerprint on restart() must remove container');
    assert.ok(calls.some((c) => c[0] === 'run'), 'missing fingerprint on restart() must recreate container');
    assert.equal(calls.some((c) => c[0] === 'start'), false);
    assert.equal(existsSync(fingerprintPath), true, 'recreation during restart() must write fresh fingerprint');
    const writtenFp = JSON.parse(readFileSync(fingerprintPath, 'utf8')) as { fingerprint: string };
    assert.equal(writtenFp.fingerprint, vm.computeContainerConfigFingerprint());

    // 2. Stale fingerprint -> restart() must remove, recreate, and update fingerprint
    calls.length = 0;
    writeFileSync(
      fingerprintPath,
      JSON.stringify({ version: 1, runtime: vm.runtime, vmName: vm.vmName, fingerprint: '0'.repeat(64) }),
      'utf8',
    );
    await vm.restart();
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));
    const updatedFp = JSON.parse(readFileSync(fingerprintPath, 'utf8')) as { fingerprint: string };
    assert.equal(updatedFp.fingerprint, vm.computeContainerConfigFingerprint());

    // 3. Matching fingerprint -> restart() rotates launcher token, stages fresh secret file, and starts in-place
    calls.length = 0;
    const tokenBeforeInPlaceRestart = vm.getLauncherToken();
    await vm.restart();
    assert.equal(calls.some((c) => c[0] === 'delete'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    const tokenAfterInPlaceRestart = vm.getLauncherToken();
    assert.notEqual(
      tokenAfterInPlaceRestart,
      tokenBeforeInPlaceRestart,
      'in-place restart() must rotate launcher token before start',
    );
    assert.equal(
      stagedSecretAtStart,
      tokenAfterInPlaceRestart,
      'in-place restart() must stage rotated launcher token in secret file before start',
    );
    assert.equal(existsSync(secretFile), false, 'launcher secret file must be cleaned up after readiness');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
