import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ChildProcess } from 'node:child_process';
import { RuntimeBootstrapManager } from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import { SpaceConfigManager, type LinkedHostFolder } from '../src/space-config.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

interface FakeContainerSlot {
  name: string;
  running: boolean;
  runArgs: string[];
}

async function startToggleableGuestLauncher(initialReady = true): Promise<{
  server: Server;
  port: number;
  setReady: (ready: boolean) => void;
  setOnline: (online: boolean) => void;
  close: () => Promise<void>;
}> {
  let waylandReady = initialReady;
  let online = true;
  const server = createServer((_req, res) => {
    if (!online) {
      res.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        waylandReady,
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
    setReady: (next) => {
      waylandReady = next;
    },
    setOnline: (next) => {
      online = next;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createFakeOciHarness(opts: {
  dir: string;
  workspaceDir: string;
  vmName?: string;
  displayPort?: number;
  launcherPort: number;
  initialRunning?: boolean;
  onRunningChange?: (anyRunning: boolean) => void;
}) {
  const vmName = opts.vmName ?? 'hi0-slot-test';
  const displayPort = opts.displayPort ?? 48480;
  const launcherPort = opts.launcherPort;
  const slots = new Map<string, FakeContainerSlot>();
  if (opts.initialRunning !== false) {
    slots.set(vmName, { name: vmName, running: true, runArgs: [] });
  }
  const syncRunning = () => {
    opts.onRunningChange?.([...slots.values()].some((s) => s.running));
  };

  const calls: string[][] = [];
  let failRun = false;
  let failStartSlot: string | null = null;
  let onRunHook: ((slotName: string, args: string[]) => void) | null = null;

  const vm = new AppleContainerVmDriver({
    baseDataDir: opts.dir,
    workspaceDir: opts.workspaceDir,
    vmName,
    displayPort,
    launcherPort,
    execContainer: async (args) => {
      calls.push([...args]);
      if (args[0] === 'system' && args[1] === 'status') return 'running';
      if (args[0] === 'list') {
        const list = [...slots.values()].map((slot) => ({
          id: slot.name,
          status: slot.running ? 'running' : 'stopped',
          configuration: {
            id: slot.name,
            publishedPorts: slot.running
              ? [
                  { hostPort: displayPort, containerPort: 48080 },
                  { hostPort: launcherPort, containerPort: 48081 },
                ]
              : [],
          },
        }));
        return JSON.stringify(list);
      }
      if (args[0] === 'stop') {
        const target = args[args.length - 1];
        const slot = slots.get(target);
        if (slot) slot.running = false;
        syncRunning();
        return '';
      }
      if (args[0] === 'delete') {
        const target = args[args.length - 1];
        slots.delete(target);
        syncRunning();
        return '';
      }
      if (args[0] === 'start') {
        const target = args[args.length - 1];
        if (failStartSlot && (failStartSlot === '*' || failStartSlot === target)) {
          throw new Error(`failed to restart slot ${target}`);
        }
        const slot = slots.get(target);
        if (!slot) throw new Error(`container not found: ${target}`);
        slot.running = true;
        syncRunning();
        return '';
      }
      if (args[0] === 'run') {
        const nameIdx = args.indexOf('--name');
        const target = nameIdx >= 0 ? args[nameIdx + 1] : vmName;
        if (failRun) {
          throw new Error('virtiofs mount failed');
        }
        slots.set(target, { name: target, running: true, runArgs: [...args] });
        syncRunning();
        onRunHook?.(target, args);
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

  return {
    vm,
    vmName,
    slots,
    calls,
    setFailRun: (v: boolean) => {
      failRun = v;
    },
    setFailStartSlot: (slotName: string | null) => {
      failStartSlot = slotName;
    },
    setOnRunHook: (fn: ((slotName: string, args: string[]) => void) | null) => {
      onRunHook = fn;
    },
  };
}

function makeFakeSpawnChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write: () => true,
      end: () => {},
    }),
    exitCode: null as number | null,
    killed: false,
    kill: () => {
      child.killed = true;
      child.exitCode = 0;
      return true;
    },
  });
  return child as unknown as ChildProcess;
}

test('OCI setLinkedFolders: failed container run deletes failed slot, restarts previous slot, and restores linkedFolders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-oci-link-fail-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const spaceA = join(dir, 'space-a');
    const folderA = join(dir, 'folder-a');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(folderA, { recursive: true });

    const harness = createFakeOciHarness({
      dir,
      workspaceDir: spaceA,
      launcherPort: launcher.port,
    });
    harness.setFailRun(true);

    const linked: LinkedHostFolder[] = [
      {
        id: 'folder-a',
        name: 'folder-a',
        hostPath: folderA,
        mountName: 'folder-a',
        addedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    await assert.rejects(() => harness.vm.setLinkedFolders(linked), /virtiofs mount failed/);

    // Previous slot was stopped (not deleted), replacement slot was removed, and previous slot was restarted
    assert.equal(harness.vm.getActiveContainerName(), harness.vmName);
    assert.equal(harness.slots.size, 1);
    assert.equal(harness.slots.get(harness.vmName)?.running, true);
    assert.equal(
      harness.calls.some((c) => c[0] === 'delete' && c[c.length - 1] === harness.vmName),
      false,
      'previous container slot must never be deleted on failed reconfiguration',
    );
    assert.equal(
      harness.calls.some((c) => c[0] === 'start' && c[c.length - 1] === harness.vmName),
      true,
      'previous container slot must be restarted on rollback',
    );
    assert.equal(
      harness.calls.some(
        (c) => c[0] === 'delete' && c[c.length - 1].startsWith(`${harness.vmName}-slot-`),
      ),
      true,
      'failed replacement slot must be cleaned up',
    );
    assert.equal(
      harness.vm.buildContainerRunArgs().some((arg) => arg.includes('/projects/folder-a')),
      false,
      'this.linkedFolders must be restored after failed slot swap',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OCI setLinkedFolders: readiness failure stops and removes replacement slot and restarts preserved previous slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-oci-ready-fail-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const spaceA = join(dir, 'space-a');
    const folderA = join(dir, 'folder-a');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(folderA, { recursive: true });

    const harness = createFakeOciHarness({
      dir,
      workspaceDir: spaceA,
      launcherPort: launcher.port,
    });

    // Make readiness check fail immediately on the new slot, then succeed when previous slot restarts
    let readyCalls = 0;
    (harness.vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }).waitForGuestReadyUnlocked =
      async () => {
        readyCalls += 1;
        if (readyCalls === 1) {
          return {
            runtime: 'apple-container',
            vmName: harness.vmName,
            image: 'hi0-runtime:v1',
            vmRunning: true,
            waylandReady: false,
            workspaceDir: harness.vm.workspaceDir,
            apps: [],
          };
        }
        return {
          runtime: 'apple-container',
          vmName: harness.vmName,
          image: 'hi0-runtime:v1',
          vmRunning: true,
          waylandReady: true,
          workspaceDir: harness.vm.workspaceDir,
          apps: [],
        };
      };

    const linked: LinkedHostFolder[] = [
      {
        id: 'folder-a',
        name: 'folder-a',
        hostPath: folderA,
        mountName: 'folder-a',
        addedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    await assert.rejects(
      () => harness.vm.setLinkedFolders(linked),
      /failed to reach Wayland readiness/,
    );

    assert.equal(readyCalls, 2, 'readiness check must run for new slot and rolled-back previous slot');
    assert.equal(harness.vm.getActiveContainerName(), harness.vmName);
    assert.equal(harness.slots.size, 1);
    assert.equal(harness.slots.get(harness.vmName)?.running, true);
    assert.equal(
      harness.vm.buildContainerRunArgs().some((arg) => arg.includes('/projects/folder-a')),
      false,
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OCI setWorkspaceDir({ staged: true }): holds serialized lock until commit/rollback and retires previous slot only on commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-oci-staged-tx-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    const folderB = join(dir, 'folder-b');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });
    mkdirSync(folderB, { recursive: true });

    const harness = createFakeOciHarness({
      dir,
      workspaceDir: spaceA,
      launcherPort: launcher.port,
    });

    // 1. Stage switch to spaceB
    const tx = await harness.vm.setWorkspaceDir(spaceB, { staged: true });
    assert.equal(tx.changed, true);
    assert.equal(tx.recreated, true);
    const stagedSlotName = harness.vm.getActiveContainerName();
    assert.ok(stagedSlotName.startsWith(`${harness.vmName}-slot-`));
    // Both previous (stopped) and staged (running) slots exist until commit or rollback
    assert.equal(harness.slots.size, 2);
    assert.equal(harness.slots.get(harness.vmName)?.running, false);
    assert.equal(harness.slots.get(stagedSlotName)?.running, true);

    // 2. Concurrent lifecycle call must wait behind serialized lock until tx finalizes
    let concurrentDone = false;
    const concurrentPromise = harness.vm
      .setLinkedFolders([
        {
          id: 'folder-b',
          name: 'folder-b',
          hostPath: folderB,
          mountName: 'folder-b',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
      ])
      .then((res) => {
        concurrentDone = true;
        return res;
      });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      concurrentDone,
      false,
      'concurrent mount change must wait while staged workspace transaction holds lifecycle lock',
    );

    // 3. Roll back staged transaction -> previous slot restarts, staged slot removed, workspaceDir restored
    await tx.rollback();
    await concurrentPromise;
    assert.equal(concurrentDone, true);
    assert.equal(harness.vm.workspaceDir, spaceA);
    assert.equal(harness.slots.has(stagedSlotName), false);
    // After concurrent setLinkedFolders committed, only its new slot remains running
    assert.equal(harness.slots.size, 1);
    const activeAfterLink = harness.vm.getActiveContainerName();
    assert.equal(harness.slots.get(activeAfterLink)?.running, true);

    // 4. Stage again and commit -> retired slot is deleted only after commit()
    const tx2 = await harness.vm.setWorkspaceDir(spaceB, { staged: true });
    const committedSlotName = harness.vm.getActiveContainerName();
    assert.equal(harness.slots.size, 2);
    await tx2.commit();
    assert.equal(harness.slots.size, 1);
    assert.equal(harness.slots.has(activeAfterLink), false);
    assert.equal(harness.slots.get(committedSlotName)?.running, true);
    assert.equal(harness.vm.workspaceDir, spaceB);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: failed setLinkedFolders and staged setWorkspaceDir rollback restore config and restart WSL guest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-rollback-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    const folderA = join(dir, 'folder-a');
    const folderB = join(dir, 'folder-b');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });
    mkdirSync(folderA, { recursive: true });
    mkdirSync(folderB, { recursive: true });

    const prevFolder: LinkedHostFolder = {
      id: 'folder-a',
      name: 'folder-a',
      hostPath: folderA,
      mountName: 'folder-a',
      addedAt: '2026-01-01T00:00:00.000Z',
    };
    const nextFolder: LinkedHostFolder = {
      id: 'folder-b',
      name: 'folder-b',
      hostPath: folderB,
      mountName: 'folder-b',
      addedAt: '2026-01-01T00:00:00.000Z',
    };

    const spawnRecords: Array<{ workspaceDir: string; linkedCount: number; args: string[] }> = [];
    let running = true;
    let failNextStart = false;

    const vm = new WslVmDriver({
      baseDataDir: dir,
      workspaceDir: spaceA,
      linkedFolders: [prevFolder],
      displayPort: 48580,
      launcherPort: launcher.port,
      precheckWslRuntime: async () => ({
        ok: true,
        wslBin: 'wsl.exe',
        hasModernWsl: true,
        hasLegacyWin10Kernel: false,
        version: '2.4.0',
      }),
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? 'Hi0Computer\n' : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Hi0Computer\n', stderr: '' };
        }
        if (args[0] === '--terminate') {
          running = false;
          launcher.setReady(false);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_cmd, args) => {
        spawnRecords.push({
          workspaceDir: vm.workspaceDir,
          linkedCount: vm.linkedFolders.length,
          args: [...args],
        });
        if (failNextStart) {
          failNextStart = false;
          throw new Error('wsl drvfs mount failed');
        }
        running = true;
        launcher.setReady(true);
        return makeFakeSpawnChild();
      },
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // 1. Failing setLinkedFolders restores linkedFolders and restarts WSL guest with prevFolder
    failNextStart = true;
    await assert.rejects(
      () => vm.setLinkedFolders([prevFolder, nextFolder]),
      /wsl drvfs mount failed/,
    );
    assert.deepEqual(
      vm.linkedFolders.map((f) => f.id),
      ['folder-a'],
      'WslVmDriver must restore previous linkedFolders on failure',
    );
    assert.equal(running, true, 'WslVmDriver fallback rollback must restart guest');
    assert.equal(spawnRecords.length, 2);
    assert.equal(spawnRecords[0].linkedCount, 2);
    assert.equal(spawnRecords[1].linkedCount, 1);

    // 2. Staged setWorkspaceDir rollback restarts WSL guest with spaceA
    const tx = await vm.setWorkspaceDir(spaceB, { staged: true });
    assert.equal(vm.workspaceDir, spaceB);
    assert.equal(spawnRecords.length, 3);
    assert.equal(spawnRecords[2].workspaceDir, spaceB);

    await tx.rollback();
    assert.equal(vm.workspaceDir, spaceA);
    assert.equal(running, true);
    assert.equal(spawnRecords.length, 4);
    assert.equal(spawnRecords[3].workspaceDir, spaceA);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/space/select rolls back VM slot and Hub state when spaceConfig.selectSpace or onSpaceSelected throws', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-space-select-tx-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const baseDataDir = join(dir, 'app-support');
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceA);

    const harness = createFakeOciHarness({
      dir: baseDataDir,
      workspaceDir: spaceA,
      launcherPort: launcher.port,
    });

    const bootstrap = new RuntimeBootstrapManager({
      driver: harness.vm,
      cacheDir: baseDataDir,
    });
    // Seed bootstrap to ready state
    (bootstrap as unknown as { state: Record<string, unknown> }).state.phase = 'ready';
    (bootstrap as unknown as { state: Record<string, unknown> }).state.ready = true;

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: spaceA,
      vm: harness.vm,
      bootstrap,
      hostBrowser: null,
    });

    try {
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };

      // Case 1: spaceConfig.selectSpace throws -> VM rolls back staged slot and restarts previous slot
      const origSelectSpace = spaceConfig.selectSpace.bind(spaceConfig);
      spaceConfig.selectSpace = () => {
        throw new Error('disk full while persisting space.json');
      };

      const res1 = await fetch(`${hub.url}/api/space/select`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceDir: spaceB }),
      });
      assert.equal(res1.status, 400);
      assert.match(
        ((await res1.json()) as { error?: string }).error ?? '',
        /disk full while persisting space\.json/,
      );
      assert.equal(harness.vm.workspaceDir, spaceA);
      assert.equal(harness.vm.getActiveContainerName(), harness.vmName);
      assert.equal(harness.slots.size, 1);
      assert.equal(harness.slots.get(harness.vmName)?.running, true);
      assert.equal(spaceConfig.getState().spaceDir, spaceA);
      assert.equal(bootstrap.getSnapshot().phase, 'ready');

      spaceConfig.selectSpace = origSelectSpace;

      // Case 2: onSpaceSelected throws (simulated via hostBrowser switchProfileDir failure? Or spaceConfig + custom error)
      // Trigger onSpaceSelected failure by making spaceConfig.selectSpace succeed, then failing inside onSpaceSelected
      // via a read-only/file blocker on spaceB/.hi0 or by overriding spaceConfig.selectSpace to return a path that fails seeding.
      // Even cleaner: verify via Hub's space-routes when onSpaceSelected throws directly:
      const { createSpaceRouteHandler } = await import('../src/routes/space-routes.js');
      const { InputArbiter } = await import('../src/arbiter.js');
      let currentState = spaceConfig.getState();
      let sentStatus = 0;
      let sentPayload: unknown = null;
      const route = createSpaceRouteHandler({
        baseDataDir,
        workspaceDir: spaceA,
        frameAncestorsHeader: null,
        spaceConfig,
        arbiter: new InputArbiter({ initialState: 'AGENT_CONTROL' }),
        bootstrap,
        vm: harness.vm,
        issueFilePreviewUrl: () => null,
        pendingFolderLinkRequests: new Map(),
        getCurrentSpaceState: () => currentState,
        setCurrentSpaceState: (next) => {
          currentState = next;
        },
        getEffectiveSpaceRoots: () => currentState.linkedFolders,
        listPendingFolderLinkRequests: () => [],
        linkHostFolderAndSync: async () => {
          throw new Error('unused');
        },
        unlinkHostFolderAndSync: async () => {
          throw new Error('unused');
        },
        isFolderApprovalTakeoverActive: () => false,
        setFolderApprovalTakeoverActive: () => {},
        hasWaitingExternalTakeover: () => false,
        resolveHandbackWaiters: () => {},
        performHumanHandback: async () => ({ clipboardCleared: false }),
        getLastHumanClientId: () => 'human-1',
        onSpaceSelected: async () => {
          throw new Error('browser profile switch failed');
        },
        openInFinder: async () => {},
        makeStateEvent: () => ({ type: 'control.state', state: 'AGENT_CONTROL' }) as never,
        broadcastControlEvent: () => {},
        broadcastActivityEvent: () => {},
        readJsonBody: async () => ({ spaceDir: spaceB }),
        sendJson: (_res, status, payload) => {
          sentStatus = status;
          sentPayload = payload;
        },
      });

      const handled = await route(
        { method: 'POST' } as never,
        {} as never,
        new URL('http://127.0.0.1/api/space/select'),
      );
      assert.equal(handled, true);
      assert.equal(sentStatus, 400);
      assert.match(
        ((sentPayload as { error?: string })?.error ?? ''),
        /browser profile switch failed/,
      );
      assert.equal(harness.vm.workspaceDir, spaceA);
      assert.equal(harness.vm.getActiveContainerName(), harness.vmName);
      assert.equal(harness.slots.size, 1);
      assert.equal(harness.slots.get(harness.vmName)?.running, true);
      assert.equal(spaceConfig.getState().spaceDir, spaceA);
      assert.equal(currentState.spaceDir, spaceA);
      assert.equal(bootstrap.getSnapshot().phase, 'ready');
    } finally {
      await hub.close();
    }
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Double-failure status reconciliation: link, unlink, and space/select reconcile stopped VM state via bootstrap.reconcileVmStatus', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-double-fail-reconcile-'));
  const launcher = await startToggleableGuestLauncher(true);
  try {
    const baseDataDir = join(dir, 'app-support');
    const spaceA = join(dir, 'space-a');
    const spaceB = join(dir, 'space-b');
    const projA = join(dir, 'proj-a');
    const projB = join(dir, 'proj-b');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const spaceConfig = new SpaceConfigManager(baseDataDir);
    spaceConfig.selectSpace(spaceA);

    const harness = createFakeOciHarness({
      dir: baseDataDir,
      workspaceDir: spaceA,
      launcherPort: launcher.port,
      onRunningChange: (anyRunning) => launcher.setOnline(anyRunning),
    });

    const bootstrap = new RuntimeBootstrapManager({
      driver: harness.vm,
      cacheDir: baseDataDir,
    });
    const resetBootstrapReady = () => {
      launcher.setOnline(true);
      (bootstrap as unknown as { state: Record<string, unknown> }).state.phase = 'ready';
      (bootstrap as unknown as { state: Record<string, unknown> }).state.ready = true;
      (bootstrap as unknown as { state: Record<string, unknown> }).state.error = null;
      (bootstrap as unknown as { state: Record<string, unknown> }).state.errorCode = null;
    };
    resetBootstrapReady();

    const hub = await createHubServer({
      port: 0,
      baseDataDir,
      spaceConfig,
      workspaceDir: spaceA,
      vm: harness.vm,
      bootstrap,
      hostBrowser: null,
    });

    try {
      const authHeaders = {
        'Content-Type': 'application/json',
        'X-Hi0-Session-Token': hub.sessionToken,
      };

      // 1. Link succeeds first so we can also test unlink double-failure
      const okLink = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ hostPath: projA }),
      });
      assert.equal(okLink.status, 200);
      const activeSlotAfterLink = harness.vm.getActiveContainerName();
      assert.equal(bootstrap.getSnapshot().phase, 'ready');

      // 2. Link double-failure: new slot run fails AND restarting previous slot also fails
      harness.setFailRun(true);
      harness.setFailStartSlot('*');
      const failLink = await fetch(`${hub.url}/api/space/linked-folders`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ hostPath: projB }),
      });
      assert.equal(failLink.status, 400);
      assert.equal(spaceConfig.getState().linkedFolders.length, 1);
      assert.equal(spaceConfig.getState().linkedFolders[0].mountName, 'proj-a');
      assert.equal(harness.slots.get(activeSlotAfterLink)?.running, false);
      assert.equal(
        bootstrap.getSnapshot().phase,
        'error',
        'double-failure on linkHostFolderAndSync must reconcile stopped VM into bootstrap error state',
      );
      assert.equal(bootstrap.getSnapshot().errorCode, 'VM_START_FAILED');

      // Restore running state for unlink double-failure test
      harness.slots.get(activeSlotAfterLink)!.running = true;
      resetBootstrapReady();

      // 3. Unlink double-failure: new slot run fails AND restarting previous slot also fails
      const failUnlink = await fetch(
        `${hub.url}/api/space/linked-folders/${encodeURIComponent(spaceConfig.getState().linkedFolders[0].id)}`,
        { method: 'DELETE', headers: { 'X-Hi0-Session-Token': hub.sessionToken } },
      );
      assert.equal(failUnlink.status, 400);
      assert.equal(spaceConfig.getState().linkedFolders.length, 1);
      assert.equal(
        bootstrap.getSnapshot().phase,
        'error',
        'double-failure on unlinkHostFolderAndSync must reconcile stopped VM into bootstrap error state',
      );
      assert.equal(bootstrap.getSnapshot().errorCode, 'VM_START_FAILED');

      // Restore running state for space/select double-failure test
      harness.slots.get(activeSlotAfterLink)!.running = true;
      resetBootstrapReady();

      // 4. POST /api/space/select double-failure -> reconciles stopped VM into bootstrap error state
      const failSelect = await fetch(`${hub.url}/api/space/select`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ spaceDir: spaceB }),
      });
      assert.equal(failSelect.status, 400);
      assert.equal(spaceConfig.getState().spaceDir, spaceA);
      assert.equal(
        bootstrap.getSnapshot().phase,
        'error',
        'double-failure on POST /api/space/select must reconcile stopped VM into bootstrap error state',
      );
      assert.equal(bootstrap.getSnapshot().errorCode, 'VM_START_FAILED');
    } finally {
      await hub.close();
    }
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
