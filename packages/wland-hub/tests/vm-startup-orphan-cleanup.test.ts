import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppleContainerVmDriver } from '../src/vm-driver.js';

async function startFakeGuestLauncher(
  onProbe?: () => void,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    onProbe?.();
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

class TestableAppleContainerVmDriver extends AppleContainerVmDriver {
  onBeforeRemoveOrphanRestoreDirs?: (paths: readonly string[]) => Promise<void>;
  onBeforeStageDirectoryRestore?: () => void;

  protected override async removeOrphanRestoreDirs(paths: readonly string[]): Promise<string[]> {
    await this.onBeforeRemoveOrphanRestoreDirs?.(paths);
    return super.removeOrphanRestoreDirs(paths);
  }

  protected override stageDirectoryRestore(snapshotSourceDir: string, targetDir: string) {
    this.onBeforeStageDirectoryRestore?.();
    return super.stageDirectoryRestore(snapshotSourceDir, targetDir);
  }
}

test('AppleContainerVmDriver: ensureRunning starts readiness/firewall before orphan cleanup and resolves before background deletion finishes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-startup-orphan-bg-'));
  const events: string[] = [];
  const launcher = await startFakeGuestLauncher(() => {
    if (!events.includes('probe')) events.push('probe');
  });

  try {
    const containers = new Map<string, { running: boolean }>([
      ['hi0-computer', { running: false }],
      ['hi0-computer-slot-stale-1', { running: false }],
      ['hi0-computer-slot-running-other', { running: true }],
    ]);
    const deletedContainers: string[] = [];
    const staleBackupDir = join(dir, '.hi0-restore-backup-11111-aaaaaaaa');
    const staleStageDir = join(dir, '.hi0-restore-stage-11111-bbbbbbbb');
    mkdirSync(staleBackupDir, { recursive: true });
    mkdirSync(staleStageDir, { recursive: true });
    writeFileSync(join(staleBackupDir, 'old.txt'), 'old', 'utf8');

    let releaseSlotDelete!: () => void;
    const slotDeleteGate = new Promise<void>((resolve) => {
      releaseSlotDelete = resolve;
    });
    let releaseDirDelete!: () => void;
    const dirDeleteGate = new Promise<void>((resolve) => {
      releaseDirDelete = resolve;
    });

    const vm: TestableAppleContainerVmDriver = new TestableAppleContainerVmDriver({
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
          events.push('start');
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = true;
          return '';
        }
        if (args[0] === 'delete') {
          const name = args[args.length - 1]!;
          events.push(`delete-enter:${name}`);
          await slotDeleteGate;
          deletedContainers.push(name);
          containers.delete(name);
          events.push(`delete-done:${name}`);
          return '';
        }
        return '';
      },
    });
    vm.onBeforeRemoveOrphanRestoreDirs = async () => {
      events.push('rm-dir-enter');
      await dirDeleteGate;
      events.push('rm-dir-done');
    };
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
      if (!events.includes('firewall')) events.push('firewall');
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

    // Readiness probe and overlapped firewall push must run before any orphan deletion starts
    const probeIdx = events.indexOf('probe');
    const firewallIdx = events.indexOf('firewall');
    assert.ok(probeIdx >= 0, 'guest readiness probe must have run');
    assert.ok(firewallIdx >= 0, 'overlapped firewall push must have run');
    const deleteEnterIdx = events.findIndex((e) => e.startsWith('delete-enter:'));
    const rmDirEnterIdx = events.indexOf('rm-dir-enter');
    if (deleteEnterIdx >= 0) {
      assert.ok(probeIdx < deleteEnterIdx, 'readiness probe must precede orphan slot deletion');
      assert.ok(firewallIdx < deleteEnterIdx, 'firewall push must precede orphan slot deletion');
    }
    if (rmDirEnterIdx >= 0) {
      assert.ok(probeIdx < rmDirEnterIdx, 'readiness probe must precede orphan dir deletion');
      assert.ok(firewallIdx < rmDirEnterIdx, 'firewall push must precede orphan dir deletion');
    }

    // Both deletions are gated, so ensureRunning() resolved before either completed
    assert.deepEqual(deletedContainers, []);
    assert.equal(existsSync(staleBackupDir), true);
    assert.equal(existsSync(staleStageDir), true);

    releaseSlotDelete();
    releaseDirDelete();
    await vm.flushBackgroundCleanups();

    assert.deepEqual(deletedContainers, ['hi0-computer-slot-stale-1']);
    assert.equal(containers.has('hi0-computer-slot-running-other'), true);
    assert.equal(existsSync(staleBackupDir), false);
    assert.equal(existsSync(staleStageDir), false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: restoreSnapshot flushes pending startup background cleanup before staging new restore dirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-restore-flush-bg-'));
  const launcher = await startFakeGuestLauncher();

  try {
    const containers = new Map<string, { running: boolean; image: string }>([
      ['hi0-computer', { running: true, image: 'hi0-runtime:v1' }],
    ]);
    const localImages = new Set<string>(['hi0-runtime:v1']);
    const events: string[] = [];

    let releaseBgDirDelete!: () => void;
    const bgDirDeleteGate = new Promise<void>((resolve) => {
      releaseBgDirDelete = resolve;
    });
    let bgDirDeleteEntered!: () => void;
    const bgDirDeleteStarted = new Promise<void>((resolve) => {
      bgDirDeleteEntered = resolve;
    });

    const vm: TestableAppleContainerVmDriver = new TestableAppleContainerVmDriver({
      baseDataDir: dir,
      image: 'hi0-runtime:v1',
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
                image: { reference: info.image },
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                ],
              },
            })),
          );
        }
        if (args[0] === 'commit') {
          localImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'ls') {
          const lines = ['NAME TAG DIGEST'];
          for (const ref of localImages) {
            const [name, tag = 'latest'] = ref.split(':');
            lines.push(`${name} ${tag} sha256:mock`);
          }
          return `${lines.join('\n')}\n`;
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (!localImages.has(args[2]!)) throw new Error('not found');
          return '[{"size": 1024}]';
        }
        if (args[0] === 'run') {
          const nameIdx = args.indexOf('--name');
          const name = nameIdx >= 0 ? args[nameIdx + 1]! : 'hi0-computer';
          const image = args[args.length - 1]!;
          containers.set(name, { running: true, image });
          return '';
        }
        if (args[0] === 'stop') {
          const entry = containers.get(args[args.length - 1]!);
          if (entry) entry.running = false;
          return '';
        }
        if (args[0] === 'start') {
          const entry = containers.get(args[args.length - 1]!);
          if (entry) entry.running = true;
          return '';
        }
        if (args[0] === 'delete') {
          containers.delete(args[args.length - 1]!);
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

    // Create a snapshot first
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.userStateDir, 'marker.txt'), 'snap-v1', 'utf8');
    const snap = await vm.createSnapshot({ name: 'baseline' });

    // Create a stale restore dir and gate its background cleanup during ensureRunning()
    const staleBackupDir = join(dir, '.hi0-restore-backup-22222-cccccccc');
    mkdirSync(staleBackupDir, { recursive: true });
    vm.onBeforeRemoveOrphanRestoreDirs = async () => {
      events.push('bg-cleanup-enter');
      bgDirDeleteEntered();
      await bgDirDeleteGate;
      events.push('bg-cleanup-done');
    };
    vm.onBeforeStageDirectoryRestore = () => {
      events.push('stage-dir-restore');
    };

    await vm.ensureRunning();
    await bgDirDeleteStarted;

    // Immediately start restoreSnapshot() while background startup cleanup is still in flight
    const restorePromise = vm.restoreSnapshot(snap.id);
    // Give restoreSnapshot() a tick to reach flushBackgroundCleanups()
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(
      events.includes('stage-dir-restore'),
      false,
      'restoreSnapshot() must wait for pending background cleanups before staging restore directories',
    );

    releaseBgDirDelete();
    await restorePromise;
    await vm.flushBackgroundCleanups();

    const cleanupDoneIdx = events.indexOf('bg-cleanup-done');
    const stageIdx = events.indexOf('stage-dir-restore');
    assert.ok(cleanupDoneIdx >= 0, 'background cleanup must have completed');
    assert.ok(stageIdx > cleanupDoneIdx, 'staging must happen after background cleanup completes');
    assert.equal(existsSync(staleBackupDir), false);
    assert.equal(existsSync(join(vm.userStateDir, 'marker.txt')), true);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
