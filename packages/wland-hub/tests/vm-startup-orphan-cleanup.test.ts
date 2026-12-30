import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

async function startFakeGuestLauncher(
  isHealthy: () => boolean = () => true,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    if (!isHealthy()) {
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
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    server,
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('AppleContainerVmDriver.ensureRunning resolves before background startup orphan deletion finishes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-orphan-bg-'));
  const launcher = await startFakeGuestLauncher(() => true);
  const containers = new Map<string, { running: boolean }>([
    ['hi0-computer', { running: false }],
    ['hi0-computer-slot-stale-1', { running: false }],
    ['hi0-computer-slot-stale-2', { running: false }],
    ['hi0-computer-slot-running-other', { running: true }],
  ]);
  const deletedContainers: string[] = [];
  let deleteFinished = false;
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  let markDeleteEntered!: () => void;
  const deleteEntered = new Promise<void>((resolve) => {
    markDeleteEntered = resolve;
  });
  let firewallPushCalls = 0;

  try {
    const staleBackupDir = join(dir, '.hi0-restore-backup-11111-deadbeef');
    const staleStageDir = join(dir, '.hi0-restore-stage-11111-cafebabe');
    mkdirSync(staleBackupDir, { recursive: true });
    mkdirSync(staleStageDir, { recursive: true });
    writeFileSync(join(staleBackupDir, 'old.txt'), 'old', 'utf8');

    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify(
            Array.from(containers.entries()).map(([id, info]) => ({
              id,
              status: info.running ? 'running' : 'stopped',
              configuration: {
                id,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                ],
              },
            })),
          );
        }
        if (args[0] === 'start') {
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = true;
          return '';
        }
        if (args[0] === 'delete') {
          markDeleteEntered();
          await deleteGate;
          const name = args[args.length - 1]!;
          deletedContainers.push(name);
          containers.delete(name);
          deleteFinished = true;
          return '';
        }
        return '';
      },
    });

    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: 'apple-container',
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );
    vm.applyNetworkEgressPolicy = async (policy) => {
      firewallPushCalls += 1;
      assert.equal(
        deletedContainers.length,
        0,
        'firewall push must not wait behind startup orphan deletion',
      );
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        appliedAt: Date.now(),
      };
    };

    const status = await vm.ensureRunning();
    assert.equal(status.vmRunning, true);
    assert.equal(status.waylandReady, true);
    assert.equal(firewallPushCalls >= 1, true);
    assert.equal(
      deleteFinished,
      false,
      'ensureRunning() must resolve before gated background orphan deletion finishes',
    );

    // A new restore staging dir created after ensureRunning() returns must not be deleted
    // by the already-snapshotted startup cleanup job.
    const postStartupStageDir = join(dir, '.hi0-restore-stage-22222-newstage');
    mkdirSync(postStartupStageDir, { recursive: true });

    await deleteEntered;
    releaseDelete();
    await vm.flushBackgroundCleanups();

    assert.equal(deleteFinished, true);
    assert.deepEqual(
      deletedContainers.sort(),
      ['hi0-computer-slot-stale-1', 'hi0-computer-slot-stale-2'],
      'background startup cleanup must delete snapshotted stopped orphan slots only',
    );
    assert.equal(containers.has('hi0-computer'), true);
    assert.equal(containers.has('hi0-computer-slot-running-other'), true);
    assert.equal(existsSync(staleBackupDir), false);
    assert.equal(existsSync(staleStageDir), false);
    assert.equal(
      existsSync(postStartupStageDir),
      true,
      'background startup cleanup must only delete restore dirs snapshotted under the lifecycle lock',
    );
  } finally {
    releaseDelete();
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.restoreSnapshot flushes pending background startup cleanups before staging restore dirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-orphan-restore-flush-'));
  const launcher = await startFakeGuestLauncher(() => true);
  const containers = new Map<string, { running: boolean }>([
    ['hi0-computer', { running: true }],
  ]);
  const committedImages = new Set<string>();
  const events: string[] = [];
  let gateDelete = false;
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });
  let markDeleteEntered!: () => void;
  const deleteEntered = new Promise<void>((resolve) => {
    markDeleteEntered = resolve;
  });

  try {
    class TestAppleContainerVmDriver extends AppleContainerVmDriver {
      protected override stageDirectoryRestore(
        snapshotSourceDir: string,
        targetDir: string,
      ): ReturnType<AppleContainerVmDriver['stageDirectoryRestore']> {
        events.push(`stage:${targetDir}`);
        return super.stageDirectoryRestore(snapshotSourceDir, targetDir);
      }
    }

    const vm: TestAppleContainerVmDriver = new TestAppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify(
            Array.from(containers.entries()).map(([id, info]) => ({
              id,
              status: info.running ? 'running' : 'stopped',
              configuration: {
                id,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                ],
              },
            })),
          );
        }
        if (args[0] === 'start') {
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = true;
          return '';
        }
        if (args[0] === 'stop') {
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = false;
          return '';
        }
        if (args[0] === 'run') {
          const nameIdx = args.indexOf('--name');
          const name = nameIdx >= 0 ? args[nameIdx + 1]! : vm.vmName;
          containers.set(name, { running: true });
          return '';
        }
        if (args[0] === 'commit') {
          if (args[2]) committedImages.add(args[2]);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[2]!;
          if (committedImages.has(ref)) {
            return JSON.stringify([{ name: ref, size: 8192 }]);
          }
          throw new Error('image not found');
        }
        if (args[0] === 'delete') {
          const name = args[args.length - 1]!;
          if (gateDelete && name === 'hi0-computer-slot-stale-1') {
            markDeleteEntered();
            await deleteGate;
            events.push('orphan-delete-done');
          }
          containers.delete(name);
          return '';
        }
        return '';
      },
    });

    writeFileSync(
      join(dir, '.container-config-fingerprint.json'),
      JSON.stringify({
        version: 1,
        runtime: 'apple-container',
        vmName: vm.vmName,
        fingerprint: vm.computeContainerConfigFingerprint(),
      }),
      'utf8',
    );
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // 1. Create a checkpoint first while no orphan deletion is gated.
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.userStateDir, 'state.txt'), 'v1', 'utf8');
    const snap = await vm.createSnapshot({ name: 'before-restore' });

    // 2. Simulate a restart with a stopped orphan slot whose background deletion is gated.
    containers.set('hi0-computer', { running: false });
    containers.set('hi0-computer-slot-stale-1', { running: false });
    gateDelete = true;
    await vm.ensureRunning();
    await deleteEntered;

    // 3. Begin restoreSnapshot() while the startup orphan deletion is still pending.
    const restorePromise = vm.restoreSnapshot(snap.id);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      events.some((e) => e.startsWith('stage:')),
      false,
      'restoreSnapshot() must flush background cleanups before staging new .hi0-restore-* dirs',
    );

    // 4. Release the gate and verify orphan cleanup completed strictly before staging began.
    releaseDelete();
    const restoredStatus = await restorePromise;
    await vm.flushBackgroundCleanups();

    assert.equal(restoredStatus.vmRunning, true);
    assert.equal(restoredStatus.waylandReady, true);
    const orphanDoneIdx = events.indexOf('orphan-delete-done');
    const firstStageIdx = events.findIndex((e) => e.startsWith('stage:'));
    assert.ok(orphanDoneIdx >= 0, 'expected orphan-delete-done event');
    assert.ok(firstStageIdx > orphanDoneIdx, `expected staging after orphan cleanup, got: ${JSON.stringify(events)}`);
  } finally {
    releaseDelete();
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
