import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager } from '../src/space-config.js';
import {
  AppleContainerVmDriver,
  type DisplayScalingMode,
  type VmStatus,
} from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function makeStatus(workspaceDir: string): VmStatus {
  return {
    runtime: 'apple-container',
    vmName: 'hi0-computer',
    image: 'hi0-runtime:v1',
    vmRunning: true,
    waylandReady: true,
    workspaceDir,
    apps: [],
  };
}

test('Hub preferences API: clamps quotas, switches back to auto, persists displayScaling across restarts, and tracks restartRequired', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-resources-prefs-'));
  const baseDataDir = join(dir, 'app-support');
  const agentDir = join(baseDataDir, 'agent');
  const spaceConfig = new SpaceConfigManager(baseDataDir);
  const scalingUpdates: DisplayScalingMode[] = [];
  let restartCalls = 0;

  const createTestHub = () =>
    createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      agentDir,
      workspaceDir: spaceConfig.getState().spaceDir,
      vm: {
        status: async () => makeStatus(spaceConfig.getState().spaceDir),
        ensureRunning: async () => makeStatus(spaceConfig.getState().spaceDir),
        launchApp: async () => ({ ok: true }),
        setDisplayScaling: (mode) => {
          scalingUpdates.push(mode);
        },
        restart: async () => {
          restartCalls += 1;
          return makeStatus(spaceConfig.getState().spaceDir);
        },
        reset: async () => makeStatus(spaceConfig.getState().spaceDir),
      },
    });

  const hub1 = await createTestHub();
  try {
    const baseUrl = `http://127.0.0.1:${hub1.port}`;
    const headers = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub1.sessionToken,
    };

    const initRes = await fetch(`${baseUrl}/api/system/preferences`, { headers });
    const init = (await initRes.json()) as {
      ok: boolean;
      restartRequired: boolean;
      appliedDisplayScaling: DisplayScalingMode;
      defaultQuota: { cpuCores: number; memoryGb: number };
      limits: { maxCpuCores: number; maxMemoryGb: number; hostCpuCores: number; hostMemoryGb: number };
      preferences: {
        resourceQuotaMode: 'auto' | 'manual';
        resourceQuota: { cpuCores: number; memoryGb: number };
        displayScaling: DisplayScalingMode;
      };
    };
    assert.equal(init.ok, true);
    assert.equal(init.restartRequired, false);
    assert.equal(init.preferences.resourceQuotaMode, 'auto');
    assert.equal(init.preferences.displayScaling, 'auto');
    assert.equal(init.appliedDisplayScaling, 'auto');

    // Clamp below minimum (0 CPU, 1 GB RAM -> 1 CPU, 2 GB RAM)
    const lowRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        resourceQuotaMode: 'manual',
        resourceQuota: { cpuCores: 0, memoryGb: 1 },
      }),
    });
    const low = (await lowRes.json()) as typeof init;
    assert.equal(low.ok, true);
    assert.equal(low.preferences.resourceQuotaMode, 'manual');
    assert.equal(low.preferences.resourceQuota.cpuCores, 1);
    assert.equal(low.preferences.resourceQuota.memoryGb, 2);

    // Clamp above host ceiling
    const highRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        resourceQuotaMode: 'manual',
        resourceQuota: { cpuCores: 9999, memoryGb: 9999 },
      }),
    });
    const high = (await highRes.json()) as typeof init;
    assert.equal(high.preferences.resourceQuota.cpuCores, init.limits.maxCpuCores);
    assert.equal(high.preferences.resourceQuota.memoryGb, init.limits.maxMemoryGb);

    // Switch back to Auto -> restores host-derived default budget
    const autoRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ resourceQuotaMode: 'auto' }),
    });
    const auto = (await autoRes.json()) as typeof init;
    assert.equal(auto.preferences.resourceQuotaMode, 'auto');
    assert.deepEqual(auto.preferences.resourceQuota, init.defaultQuota);
    assert.equal(auto.restartRequired, false);

    // Change displayScaling to hidpi -> restartRequired becomes true and vm.setDisplayScaling is called
    const dpiRes = await fetch(`${baseUrl}/api/system/preferences`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ displayScaling: 'hidpi' }),
    });
    const dpi = (await dpiRes.json()) as typeof init;
    assert.equal(dpi.preferences.displayScaling, 'hidpi');
    assert.equal(dpi.appliedDisplayScaling, 'auto');
    assert.equal(dpi.restartRequired, true);
    assert.equal(scalingUpdates.at(-1), 'hidpi');

    // Restart clears restartRequired and updates appliedDisplayScaling
    const restartRes = await fetch(`${baseUrl}/api/session/restart`, {
      method: 'POST',
      headers,
    });
    assert.equal(restartRes.status, 200);
    assert.equal(restartCalls, 1);

    const afterRestartRes = await fetch(`${baseUrl}/api/system/preferences`, { headers });
    const afterRestart = (await afterRestartRes.json()) as typeof init;
    assert.equal(afterRestart.restartRequired, false);
    assert.equal(afterRestart.appliedDisplayScaling, 'hidpi');
  } finally {
    await hub1.close();
  }

  // Reopen a fresh Hub server against the same baseDataDir -> displayScaling persists
  const hub2 = await createTestHub();
  try {
    const res = await fetch(`http://127.0.0.1:${hub2.port}/api/system/preferences`, {
      headers: { 'X-Hi0-Session-Token': hub2.sessionToken },
    });
    const persisted = (await res.json()) as {
      preferences: { displayScaling: DisplayScalingMode };
      appliedDisplayScaling: DisplayScalingMode;
      restartRequired: boolean;
    };
    assert.equal(persisted.preferences.displayScaling, 'hidpi');
    assert.equal(persisted.appliedDisplayScaling, 'hidpi');
    assert.equal(persisted.restartRequired, false);
    assert.equal(scalingUpdates.at(-1), 'hidpi');
  } finally {
    await hub2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('VM drivers (Apple Container, Docker, WSL): pass HI0_CHROMIUM_LODPI from displayScaling with env var precedence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-driver-dpi-'));
  const prevEnv = process.env.HI0_CHROMIUM_LODPI;
  try {
    delete process.env.HI0_CHROMIUM_LODPI;

    const apple = new AppleContainerVmDriver({ baseDataDir: dir, workspaceDir: dir });
    const docker = new DockerVmDriver({ baseDataDir: dir, workspaceDir: dir });
    const wsl = new WslVmDriver({ baseDataDir: dir, workspaceDir: dir });

    // Auto defaults: Apple Container defaults to '1', Docker & WSL default to 'auto'
    assert.ok(apple.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=1'));
    assert.ok(docker.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=auto'));
    assert.ok(wsl.buildEntrypointCommandArgs().includes('HI0_CHROMIUM_LODPI=auto'));

    const fpAuto = apple.computeContainerConfigFingerprint();

    // HiDPI -> '0' across all drivers
    apple.setDisplayScaling('hidpi');
    docker.setDisplayScaling('hidpi');
    wsl.setDisplayScaling('hidpi');
    assert.ok(apple.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=0'));
    assert.ok(docker.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=0'));
    assert.ok(wsl.buildEntrypointCommandArgs().includes('HI0_CHROMIUM_LODPI=0'));
    assert.notEqual(
      apple.computeContainerConfigFingerprint(),
      fpAuto,
      'changing displayScaling must update container config fingerprint',
    );

    // LoDPI -> '1' across all drivers
    apple.setDisplayScaling('lodpi');
    docker.setDisplayScaling('lodpi');
    wsl.setDisplayScaling('lodpi');
    assert.ok(apple.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=1'));
    assert.ok(docker.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=1'));
    assert.ok(wsl.buildEntrypointCommandArgs().includes('HI0_CHROMIUM_LODPI=1'));

    // Explicit process.env.HI0_CHROMIUM_LODPI takes precedence over saved displayScaling
    process.env.HI0_CHROMIUM_LODPI = '0';
    assert.ok(apple.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=0'));
    assert.ok(docker.buildContainerRunArgs().includes('HI0_CHROMIUM_LODPI=0'));
    assert.ok(wsl.buildEntrypointCommandArgs().includes('HI0_CHROMIUM_LODPI=0'));
  } finally {
    if (prevEnv === undefined) {
      delete process.env.HI0_CHROMIUM_LODPI;
    } else {
      process.env.HI0_CHROMIUM_LODPI = prevEnv;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
