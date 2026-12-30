import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import { ensureSpaceSubdirs } from '../src/space-config.js';
import {
  AppleContainerVmDriver,
  assertSafeSnapshotId,
  copyDirectoryTreeSafe,
  restoreDirectoryTreeStaged,
  sanitizeSnapshotName,
  VmLifecycleError,
} from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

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

test('AppleContainerVmDriver: pause, resume, local OCI create/list/restore/delete snapshots without image save/load, and staged restore rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-snap-'));
  let guestHealthy = true;
  let containerRunning = true;
  let failNextRun = false;
  const committedImages = new Set<string>();
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          containerRunning = true;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'run') {
          if (failNextRun) {
            throw new Error('apple container run failed');
          }
          containerRunning = true;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'commit') {
          assert.equal(args[1], vm.vmName);
          assert.ok(
            args[2]?.startsWith('hi0-snapshot:') || args[2]?.startsWith('hi0-rollback:'),
            'commit must tag hi0-snapshot:<id> or hi0-rollback:<token>',
          );
          committedImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[2]!;
          if (committedImages.has(ref)) {
            return JSON.stringify([{ name: ref, size: 8192 }]);
          }
          throw new Error('image not found');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          committedImages.delete(args[args.length - 1]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'save') {
          throw new Error('image save must not be called for local OCI snapshots');
        }
        if (args[0] === 'image' && args[1] === 'load') {
          throw new Error('image load must not be called when local OCI image exists');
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
    vm.loadImageArchive = async () => {
      throw new Error('loadImageArchive must not be called when hasImage is true');
    };

    // Seed initialized Hi0 workspace and userState files (including relative internal symlink & outside-escaping symlink)
    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.appsDir, { recursive: true });
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'notes.txt'), 'clean-v1', 'utf8');
    mkdirSync(join(vm.workspaceDir, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(vm.workspaceDir, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'node_modules', 'pkg', 'cli.js'), '#!/usr/bin/env node\n', 'utf8');
    symlinkSync('../pkg/cli.js', join(vm.workspaceDir, 'node_modules', '.bin', 'pkg-cli'));
    symlinkSync('../../outside-escape', join(vm.workspaceDir, 'escape-link'));
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":1}', 'utf8');

    // 1. Pause VM -> stops container without deleting, sets lifecycleState='paused', keeps mounts intact
    const pausedStatus = await vm.pause();
    assert.equal(pausedStatus.vmRunning, false);
    assert.equal(pausedStatus.waylandReady, false);
    assert.equal(pausedStatus.lifecycleState, 'paused');
    assert.ok(calls.some((c) => c[0] === 'stop' && c.includes(vm.vmName)));
    assert.equal(calls.some((c) => c[0] === 'delete'), false, 'pause must not delete container');
    assert.equal(readFileSync(join(vm.workspaceDir, 'notes.txt'), 'utf8'), 'clean-v1');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":1}');

    const statusWhilePaused = await vm.status();
    assert.equal(statusWhilePaused.lifecycleState, 'paused');

    // 2. Resume VM -> starts existing container in-place without recreating from hi0-runtime:v1
    calls.length = 0;
    const resumedStatus = await vm.resume();
    assert.equal(resumedStatus.vmRunning, true);
    assert.equal(resumedStatus.waylandReady, true);
    assert.equal(resumedStatus.lifecycleState, 'running');
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'run'), false, 'resume must not recreate container');
    assert.equal(calls.some((c) => c[0] === 'delete'), false, 'resume must not delete container');

    // 3. Create checkpoint including workspace (via container commit only, no container image save)
    calls.length = 0;
    const snap = await vm.createSnapshot({ name: 'Before risky edit', includeWorkspace: true });
    assert.equal(snap.name, 'Before risky edit');
    assert.equal(snap.runtime, 'apple-container');
    assert.equal(snap.artifactType, 'oci-image');
    assert.equal(snap.artifactRef, `hi0-snapshot:${snap.id.toLowerCase()}`);
    assert.equal(snap.includesWorkspace, true);
    const snapDirForSize = join(vm.getSnapshotsRootDir(), snap.id);
    const sumRegularFiles = (root: string): number => {
      if (!existsSync(root)) return 0;
      let total = 0;
      const walk = (p: string): void => {
        for (const entry of readdirSync(p)) {
          const full = join(p, entry);
          const st = lstatSync(full);
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) walk(full);
          else if (st.isFile()) total += st.size;
        }
      };
      walk(root);
      return total;
    };
    const expectedHostBytes =
      sumRegularFiles(join(snapDirForSize, 'user-state')) +
      sumRegularFiles(join(snapDirForSize, 'workspace'));
    assert.ok(expectedHostBytes > 0);
    assert.equal(snap.sizeBytes, expectedHostBytes + 8192);
    assert.ok(
      calls.some(
        (c) => c[0] === 'commit' && c[1] === vm.vmName && c[2]?.startsWith('hi0-snapshot:'),
      ),
    );
    assert.equal(
      calls.some((c) => c[0] === 'image' && c[1] === 'save'),
      false,
      'createSnapshot must not call container image save',
    );
    assert.equal(
      existsSync(join(vm.getSnapshotsRootDir(), snap.id, 'image.oci.tar')),
      false,
      'no image.oci.tar archive should be created',
    );

    const listed = await vm.listSnapshots();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, snap.id);

    // Mutate workspace and userState after checkpoint
    writeFileSync(join(vm.workspaceDir, 'notes.txt'), 'mutated-v2', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');

    // 4. Staged restore failure: if container run fails, host files roll back
    calls.length = 0;
    failNextRun = true;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    assert.equal(
      readFileSync(join(vm.workspaceDir, 'notes.txt'), 'utf8'),
      'mutated-v2',
      'failed restore must roll back workspaceDir',
    );
    assert.equal(
      readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'),
      '{"v":2}',
      'failed restore must roll back userStateDir',
    );

    // 5. Successful restore checks hasImage(imageRef), skips loadImageArchive, boots from hi0-snapshot:<id>, and preserves internal relative symlinks while stripping outside symlinks
    failNextRun = false;
    calls.length = 0;
    const restoredStatus = await vm.restoreSnapshot(snap.id);
    assert.equal(restoredStatus.vmRunning, true);
    assert.equal(restoredStatus.waylandReady, true);
    assert.equal(restoredStatus.lifecycleState, 'running');
    assert.ok(
      calls.some((c) => c[0] === 'image' && c[1] === 'inspect' && c[2] === snap.artifactRef),
      'restore must check hasImage(imageRef)',
    );
    assert.equal(
      calls.some((c) => c[0] === 'image' && c[1] === 'load'),
      false,
      'restore must not call image load when local image exists',
    );
    const appleRunCall = calls.find((c) => c[0] === 'run');
    assert.ok(appleRunCall, 'restore must run restored container');
    assert.equal(
      appleRunCall[appleRunCall.length - 1],
      `hi0-snapshot:${snap.id.toLowerCase()}`,
      'AppleContainerVmDriver restore must boot from committed snapshot image, not base hi0-runtime:v1',
    );
    assert.equal(readFileSync(join(vm.workspaceDir, 'notes.txt'), 'utf8'), 'clean-v1');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":1}');
    const binSymlinkPath = join(vm.workspaceDir, 'node_modules', '.bin', 'pkg-cli');
    assert.equal(lstatSync(binSymlinkPath).isSymbolicLink(), true);
    assert.equal(readlinkSync(binSymlinkPath).replace(/\\/g, '/'), '../pkg/cli.js');
    assert.equal(existsSync(join(vm.workspaceDir, 'escape-link')), false);

    // 6. Delete checkpoint removes metadata from disk
    const snapDir = join(vm.getSnapshotsRootDir(), snap.id);
    assert.equal(existsSync(snapDir), true);
    const delRes = await vm.deleteSnapshot(snap.id);
    assert.equal(delRes.deleted, true);
    assert.equal(existsSync(snapDir), false);
    assert.equal((await vm.listSnapshots()).length, 0);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: pause/resume, commit snapshot, staged rename-swap restore with rollback, and delete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-snap-'));
  let guestHealthy = true;
  let containerRunning = true;
  let containerPaused = false;
  let failNextRun = false;
  const committedImages = new Set<string>();
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') {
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
                  '48082/tcp': [{ HostPort: String(vm.audioPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'unpause') {
          containerPaused = false;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          containerPaused = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          containerRunning = true;
          containerPaused = false;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'commit') {
          committedImages.add(args[2]!);
          return 'sha256:abc';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[args.length - 1]!;
          if (args.includes('--format')) {
            return '4096';
          }
          if (committedImages.has(ref)) {
            return JSON.stringify([{ Id: 'sha256:abc' }]);
          }
          throw new Error('No such image');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          committedImages.delete(args[args.length - 1]!);
          return '';
        }
        if (args[0] === 'run') {
          if (failNextRun) {
            throw new Error('docker run failed');
          }
          containerRunning = true;
          containerPaused = false;
          guestHealthy = true;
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

    mkdirSync(vm.workspaceDir, { recursive: true });
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.userStateDir, 'state.txt'), 'state-v1', 'utf8');

    // Pause & resume via native cgroup pause/unpause
    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.ok(calls.some((c) => c[0] === 'pause' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'rm'), false);
    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.lifecycleState, 'running');
    assert.ok(calls.some((c) => c[0] === 'unpause' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'start'), false);
    assert.equal(calls.some((c) => c[0] === 'run'), false);

    // Create snapshot via docker commit
    calls.length = 0;
    const snap = await vm.createSnapshot({ name: 'Docker Clean' });
    assert.equal(snap.artifactType, 'oci-image');
    assert.ok(snap.artifactRef.startsWith('hi0-snapshot:'));
    assert.ok(snap.sizeBytes >= 4096);
    assert.ok(committedImages.has(snap.artifactRef));

    // Mutate state
    writeFileSync(join(vm.userStateDir, 'state.txt'), 'state-v2', 'utf8');

    // Failed restore -> rolls back rename and userStateDir
    calls.length = 0;
    failNextRun = true;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /docker run failed/);
    const renameCalls = calls.filter((c) => c[0] === 'rename');
    assert.equal(renameCalls.length, 2, 'failed docker restore must rename back rollback container');
    assert.equal(renameCalls[1]?.[2], vm.vmName);
    assert.equal(readFileSync(join(vm.userStateDir, 'state.txt'), 'utf8'), 'state-v2');

    // Successful restore -> runs from committed image and removes rollback container
    failNextRun = false;
    calls.length = 0;
    const restored = await vm.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    const runCall = calls.find((c) => c[0] === 'run');
    assert.ok(runCall);
    assert.equal(runCall[runCall.length - 1], snap.artifactRef);
    assert.equal(readFileSync(join(vm.userStateDir, 'state.txt'), 'utf8'), 'state-v1');

    // Delete removes image and metadata
    await vm.deleteSnapshot(snap.id);
    assert.equal(committedImages.has(snap.artifactRef), false);
    assert.equal((await vm.listSnapshots()).length, 0);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: pause/resume without unregistering, wsl --export snapshot, and staged --import restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-snap-'));
  let guestHealthy = true;
  let running = true;
  let failNextImport = false;
  const wslCalls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args) => {
        wslCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? `${driver.distroName}\n` : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--terminate') {
          running = false;
          guestHealthy = false;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--export') {
          writeFileSync(args[2]!, 'fake-wsl-distro-tar', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          if (failNextImport) {
            throw new Error('wsl import failed');
          }
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'restored-vhdx', 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        running = true;
        guestHealthy = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 54321,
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

    mkdirSync(driver.wslInstallDir, { recursive: true });
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'original-vhdx', 'utf8');
    const originalDistro = driver.distroName;

    // 1. Pause terminates distro without unregistering VHDX
    const paused = await driver.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.ok(wslCalls.some((c) => c[0] === '--terminate' && c[1] === originalDistro));
    assert.equal(wslCalls.some((c) => c[0] === '--unregister'), false);
    assert.equal(existsSync(join(driver.wslInstallDir, 'ext4.vhdx')), true);

    // 2. Resume restarts existing distro without re-importing
    wslCalls.length = 0;
    const resumed = await driver.resume();
    assert.equal(resumed.vmRunning, true);
    assert.equal(resumed.lifecycleState, 'running');
    assert.equal(wslCalls.some((c) => c[0] === '--import'), false);

    // 3. Create snapshot via wsl --export and verify sizeBytes does not double-count distro.tar
    mkdirSync(driver.userStateDir, { recursive: true });
    writeFileSync(join(driver.userStateDir, 'wsl-state.txt'), 'abcde', 'utf8');
    wslCalls.length = 0;
    const snap = await driver.createSnapshot({ name: 'WSL Baseline' });
    assert.equal(snap.artifactType, 'wsl-tar');
    assert.equal(snap.artifactRef, 'distro.tar');
    assert.equal(
      snap.sizeBytes,
      Buffer.byteLength('abcde') + Buffer.byteLength('fake-wsl-distro-tar'),
      'WslVmDriver snapshot sizeBytes must sum host bytes + distro.tar without double-counting',
    );
    assert.ok(wslCalls.some((c) => c[0] === '--export' && c[1] === driver.distroName));

    // 4. Failed staged --import preserves active distro name & VHDX
    failNextImport = true;
    await assert.rejects(() => driver.restoreSnapshot(snap.id), /wsl import failed/);
    assert.equal(driver.distroName, originalDistro);

    // 5. Successful staged --import swaps to new staged distro cleanly
    failNextImport = false;
    wslCalls.length = 0;
    const restored = await driver.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    assert.ok(wslCalls.some((c) => c[0] === '--import' && c.includes('--version')));
    assert.notEqual(driver.distroName, originalDistro);

    // 6. Delete removes archive and metadata
    await driver.deleteSnapshot(snap.id);
    assert.equal((await driver.listSnapshots()).length, 0);
    await driver.waitForPendingRetirement();
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: localMode guards, snapshot ID/name sanitization, retention caps, and lifecycleTail serialization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-snap-guards-'));
  try {
    // Sanitization checks
    assert.equal(sanitizeSnapshotName('  ../../bad\nname\\here  '), '.. .. bad name here');
    assert.equal(sanitizeSnapshotName('   '), 'Checkpoint');
    assert.throws(() => assertSafeSnapshotId('../escape'), VmLifecycleError);
    assert.throws(() => assertSafeSnapshotId('a/b'), VmLifecycleError);
    assert.throws(() => assertSafeSnapshotId('..'), VmLifecycleError);

    // localMode rejects pause, resume, create, restore, delete
    const localVm = new DockerVmDriver({ baseDataDir: dir, localMode: true });
    await assert.rejects(() => localVm.pause(), /cloud local mode/i);
    await assert.rejects(() => localVm.resume(), /cloud local mode/i);
    await assert.rejects(() => localVm.createSnapshot({ name: 'x' }), /cloud local mode/i);
    await assert.rejects(() => localVm.restoreSnapshot('snap-1'), /cloud local mode/i);
    await assert.rejects(() => localVm.deleteSnapshot('snap-1'), /cloud local mode/i);

    // Retention limit enforcement (maxSnapshots: 1) + lifecycleTail serialization
    const events: string[] = [];
    const vm = new DockerVmDriver({
      baseDataDir: dir,
      maxSnapshots: 1,
      execCli: async (args) => {
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'pause') {
          events.push('pause:start');
          await new Promise((r) => setTimeout(r, 25));
          events.push('pause:end');
          return '';
        }
        if (args[0] === 'commit') {
          events.push('commit:start');
          await new Promise((r) => setTimeout(r, 10));
          events.push('commit:end');
          return 'sha256:1';
        }
        if (args[0] === 'image' && args[1] === 'inspect') return '1024';
        return '';
      },
    });

    const [pauseRes, snap1] = await Promise.all([
      vm.pause(),
      vm.createSnapshot({ name: 'First' }),
    ]);
    assert.equal(pauseRes.lifecycleState, 'paused');
    assert.equal(snap1.name, 'First');
    assert.deepEqual(events, ['pause:start', 'pause:end', 'commit:start', 'commit:end']);

    // Second snapshot rejected by maxSnapshots=1 cap
    await assert.rejects(
      () => vm.createSnapshot({ name: 'Second' }),
      (err: unknown) =>
        err instanceof VmLifecycleError && err.code === 'SNAPSHOT_LIMIT_REACHED',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hub server: authenticated pause, resume, and snapshot HTTP routes enforce auth, setVmReconfiguring, and heal relays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-hub-snap-routes-'));
  const sessionToken = 'b'.repeat(64);
  let guestHealthy = true;
  let containerRunning = true;
  let containerPaused = false;
  const committedImages = new Set<string>();
  const reconfiguringEvents: boolean[] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  const vm: DockerVmDriver = new DockerVmDriver({
    baseDataDir: dir,
    launcherPort: launcher.port,
    execCli: async (args): Promise<string> => {
      if (args[0] === 'info') return '27.0.0';
      if (args[0] === 'inspect') {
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
              },
            },
          },
        ]);
      }
      if (args[0] === 'pause') {
        containerPaused = true;
        guestHealthy = false;
        return '';
      }
      if (args[0] === 'unpause') {
        containerPaused = false;
        guestHealthy = true;
        return '';
      }
      if (args[0] === 'stop') {
        containerRunning = false;
        containerPaused = false;
        guestHealthy = false;
        return '';
      }
      if (args[0] === 'start' || args[0] === 'run') {
        containerRunning = true;
        containerPaused = false;
        guestHealthy = true;
        return '';
      }
      if (args[0] === 'commit') {
        committedImages.add(args[2]!);
        return 'sha256:ok';
      }
      if (args[0] === 'image' && args[1] === 'inspect') {
        const ref = args[args.length - 1]!;
        if (args.includes('--format')) return '2048';
        if (committedImages.has(ref)) return JSON.stringify([{ Id: 'sha256:ok' }]);
        throw new Error('not found');
      }
      if (args[0] === 'image' && args[1] === 'rm') {
        committedImages.delete(args[args.length - 1]!);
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

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    workspaceDir: vm.workspaceDir,
    sessionToken,
    vm,
    bootstrap: {
      getSnapshot: () => ({
        phase: 'ready',
        image: vm.image,
        ready: true,
        hostPlatform: process.platform,
        hostArch: process.arch,
        runtimeEngine: 'docker',
        runtimeImageFormat: 'oci',
        guestArch: vm.guestArch,
        needsReboot: false,
        containerCliInstalled: true,
        imagePresent: true,
        bundledImageAvailable: false,
        sourceKind: 'local',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 100,
        speedBps: 0,
        etaSec: null,
        sourceUrl: null,
        containerDownloadUrl: '',
        error: null,
      }),
      setVmReconfiguring: (v: boolean) => {
        reconfiguringEvents.push(v);
      },
    } as unknown as NonNullable<NonNullable<Parameters<typeof createHubServer>[0]>['bootstrap']>,
  });

  const baseUrl = `http://127.0.0.1:${hub.port}`;
  const authHeaders = {
    'x-hi0-session-token': sessionToken,
    'Content-Type': 'application/json',
  };

  try {
    // Unauthenticated pause must be rejected
    const unauthRes = await fetch(`${baseUrl}/api/session/pause`, { method: 'POST' });
    assert.equal(unauthRes.status, 401);

    // Pause
    const pauseRes = await fetch(`${baseUrl}/api/session/pause`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(pauseRes.status, 200);
    const pauseBody = (await pauseRes.json()) as { ok: boolean; vm: { lifecycleState: string } };
    assert.equal(pauseBody.ok, true);
    assert.equal(pauseBody.vm.lifecycleState, 'paused');

    // Resume
    const resumeRes = await fetch(`${baseUrl}/api/session/resume`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(resumeRes.status, 200);
    const resumeBody = (await resumeRes.json()) as { ok: boolean; vm: { lifecycleState: string } };
    assert.equal(resumeBody.ok, true);
    assert.equal(resumeBody.vm.lifecycleState, 'running');

    // Create snapshot
    const createRes = await fetch(`${baseUrl}/api/session/snapshots`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Pre-agent checkpoint', includeWorkspace: true }),
    });
    assert.equal(createRes.status, 201);
    const createBody = (await createRes.json()) as {
      ok: boolean;
      snapshot: { id: string; name: string };
      snapshots: Array<{ id: string }>;
    };
    assert.equal(createBody.ok, true);
    assert.equal(createBody.snapshot.name, 'Pre-agent checkpoint');
    assert.equal(createBody.snapshots.length, 1);
    const snapId = createBody.snapshot.id;

    // List snapshots
    const listRes = await fetch(`${baseUrl}/api/session/snapshots`, { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { ok: boolean; snapshots: Array<{ id: string }> };
    assert.equal(listBody.ok, true);
    assert.equal(listBody.snapshots[0]?.id, snapId);

    // Reject traversal ID on restore
    const badRestoreRes = await fetch(`${baseUrl}/api/session/snapshots/..%2Fetc/restore`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(badRestoreRes.status, 400);

    // Restore snapshot
    const restoreRes = await fetch(
      `${baseUrl}/api/session/snapshots/${encodeURIComponent(snapId)}/restore`,
      { method: 'POST', headers: authHeaders },
    );
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as {
      ok: boolean;
      restoredSnapshotId: string;
      vm: { vmRunning: boolean };
    };
    assert.equal(restoreBody.ok, true);
    assert.equal(restoreBody.restoredSnapshotId, snapId);
    assert.equal(restoreBody.vm.vmRunning, true);

    // Delete snapshot
    const delRes = await fetch(`${baseUrl}/api/session/snapshots/${encodeURIComponent(snapId)}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { ok: boolean; deleted: boolean; snapshots: unknown[] };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.snapshots.length, 0);

    // setVmReconfiguring toggled true/false around pause, resume, create, restore
    assert.ok(reconfiguringEvents.filter((v) => v).length >= 4);
    assert.equal(reconfiguringEvents[reconfiguringEvents.length - 1], false);
  } finally {
    await hub.close();
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreDirectoryTreeStaged: rollback after commit or missing backupDir leaves resolvedTarget untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-staged-dir-tx-'));
  try {
    const srcDir = join(dir, 'src');
    const targetDir = join(dir, 'target');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(srcDir, 'data.txt'), 'restored-v1', 'utf8');
    writeFileSync(join(targetDir, 'data.txt'), 'live-v2', 'utf8');

    // 1. Calling rollback() after commit() must be a safe no-op and leave resolvedTarget untouched
    const tx1 = await restoreDirectoryTreeStaged(srcDir, targetDir);
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'restored-v1');
    await tx1.commit();
    await tx1.rollback();
    await tx1.commit();
    assert.equal(existsSync(targetDir), true);
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'restored-v1');

    // 2. Calling rollback() when hadExisting=true and backupDir was externally removed must leave resolvedTarget untouched
    writeFileSync(join(targetDir, 'data.txt'), 'live-v3', 'utf8');
    const tx2 = await restoreDirectoryTreeStaged(srcDir, targetDir);
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'restored-v1');
    // Remove any .hi0-restore-backup-* directory in parent to simulate missing backupDir
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (entry.startsWith('.hi0-restore-backup-')) {
        rmSync(join(dir, entry), { recursive: true, force: true });
      }
    }
    await tx2.rollback();
    assert.equal(existsSync(targetDir), true);
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'restored-v1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: post-restore guest readiness timeout and container run failure roll back VM and host dirs via slot swap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-tx-rollback-'));
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');
  const slotPointerFile = join(dir, '.active-container-slot.json');
  const launcherSecretDir = join(dir, '.launcher-secrets');
  const launcherSecretFile = join(launcherSecretDir, 'token');
  let guestHealthy = true;
  let failNextRunImage: string | null = null;
  const containers = new Map<string, { running: boolean; image: string }>([
    ['hi0-computer', { running: true, image: 'hi0-runtime:v1' }],
  ]);
  const committedImages = new Set<string>();
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  const createExecContainer =
    (getVm: () => AppleContainerVmDriver) =>
    async (args: string[]): Promise<string> => {
      const vm = getVm();
      calls.push([...args]);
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
      if (args[0] === 'stop') {
        const name = args[args.length - 1]!;
        const entry = containers.get(name);
        if (entry) entry.running = false;
        return '';
      }
      if (args[0] === 'delete') {
        const name = args[args.length - 1]!;
        containers.delete(name);
        return '';
      }
      if (args[0] === 'commit') {
        committedImages.add(args[2]!);
        return '';
      }
      if (args[0] === 'image' && args[1] === 'inspect') {
        const ref = args[2]!;
        if (committedImages.has(ref)) {
          return JSON.stringify([{ name: ref, size: 4096 }]);
        }
        throw new Error('image not found');
      }
      if (args[0] === 'image' && args[1] === 'rm') {
        committedImages.delete(args[args.length - 1]!);
        return '';
      }
      if (args[0] === 'start') {
        const name = args[args.length - 1]!;
        const entry = containers.get(name);
        if (!entry) {
          throw new Error('container not found');
        }
        entry.running = true;
        return '';
      }
      if (args[0] === 'run') {
        const image = args[args.length - 1]!;
        const nameIdx = args.indexOf('--name');
        const name = nameIdx >= 0 ? args[nameIdx + 1]! : vm.vmName;
        if (failNextRunImage && image === failNextRunImage) {
          throw new Error('apple container run failed');
        }
        containers.set(name, { running: true, image });
        return '';
      }
      return '';
    };

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: createExecContainer(() => vm),
    });
    vm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });

    // Verify buildContainerCreateArgs matches buildContainerRunArgs without detached start flags
    const runArgs = vm.buildContainerRunArgs('hi0-snapshot:test', 'hi0-computer-slot-1');
    const createArgs = vm.buildContainerCreateArgs('hi0-snapshot:test', 'hi0-computer-slot-1');
    assert.deepEqual(runArgs.slice(0, 2), ['run', '-d']);
    assert.deepEqual(createArgs, ['create', ...runArgs.slice(2)]);
    assert.equal(runArgs[runArgs.indexOf('--name') + 1], 'hi0-computer-slot-1');

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v1-snapshot', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":1}', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Apple Baseline', includeWorkspace: true });

    // Mutate live host directories after snapshot
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":2}', 'utf8');

    // Case 1: container run fails -> no rollback commit, deletes failed slot, restarts previous slot via start, rolls back host dirs
    calls.length = 0;
    failNextRunImage = `hi0-snapshot:${snap.id.toLowerCase()}`;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    failNextRunImage = null;

    assert.equal(
      calls.some((c) => c[0] === 'commit'),
      false,
      'restore must not run container commit for rollback',
    );
    const failedRun1 = calls.find((c) => c[0] === 'run');
    assert.ok(failedRun1);
    const failedSlot1 = failedRun1[failedRun1.indexOf('--name') + 1]!;
    assert.ok(
      failedSlot1.startsWith(`${vm.vmName}-slot-`),
      'restore must launch a new container slot',
    );
    assert.ok(
      calls.some((c) => c[0] === 'delete' && c.includes(failedSlot1)),
      'rollback must delete failed new slot container',
    );
    assert.ok(
      calls.some((c) => c[0] === 'start' && c[1] === vm.vmName),
      'run failure must restart previous slot via container start',
    );
    assert.equal(vm.getActiveContainerName(), vm.vmName);
    assert.equal(existsSync(slotPointerFile), false);
    assert.equal(containers.get(vm.vmName)?.running, true);
    assert.equal(containers.has(failedSlot1), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 2: waitForGuestReadyUnlocked rejects -> deletes new slot, restarts previous slot, preserves host dirs
    calls.length = 0;
    const origWaitReady = (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked.bind(vm);
    (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('Guest readiness timed out');
    };
    try {
      await assert.rejects(() => vm.restoreSnapshot(snap.id), /Guest readiness timed out/);
    } finally {
      (
        vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }

    assert.equal(calls.some((c) => c[0] === 'commit'), false);
    const failedRun2 = calls.find((c) => c[0] === 'run');
    assert.ok(failedRun2);
    const failedSlot2 = failedRun2[failedRun2.indexOf('--name') + 1]!;
    assert.ok(calls.some((c) => c[0] === 'delete' && c.includes(failedSlot2)));
    assert.ok(
      calls.some((c) => c[0] === 'start' && c[1] === vm.vmName),
      'readiness timeout must restart previous slot via container start',
    );
    assert.equal(vm.getActiveContainerName(), vm.vmName);
    assert.equal(containers.get(vm.vmName)?.running, true);
    assert.equal(containers.has(failedSlot2), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 3: waitForGuestReadyUnlocked resolves with waylandReady:false -> throws SNAPSHOT_RESTORE_UNHEALTHY and rolls back
    calls.length = 0;
    (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => ({
      runtime: 'apple-container',
      vmName: vm.vmName,
      image: vm.image,
      vmRunning: true,
      waylandReady: false,
      lifecycleState: 'running',
      workspaceDir: vm.workspaceDir,
      apps: [],
    });
    try {
      await assert.rejects(
        () => vm.restoreSnapshot(snap.id),
        (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_RESTORE_UNHEALTHY',
      );
    } finally {
      (
        vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }
    assert.equal(calls.some((c) => c[0] === 'commit'), false);
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(vm.getActiveContainerName(), vm.vmName);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 4a: when previous container was paused (wasRunning=false) and container run fails,
    // rollback deletes failed slot, leaves previous slot stopped without starting it,
    // preserves config fingerprint, and cleans launcher secret.
    await vm.pause();
    calls.length = 0;
    failNextRunImage = `hi0-snapshot:${snap.id.toLowerCase()}`;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    failNextRunImage = null;

    assert.equal(calls.some((c) => c[0] === 'commit'), false);
    assert.equal(
      calls.some((c) => c[0] === 'start'),
      false,
      'rollback must not start previous container when VM was previously paused',
    );
    assert.equal(
      existsSync(launcherSecretFile),
      false,
      'rollback must not leave a live launcher token file on disk while paused',
    );
    const stateAfter4a = await vm.inspectContainerState({ bypassCache: true });
    assert.equal(stateAfter4a.exists, true);
    assert.equal(stateAfter4a.running, false);
    assert.equal(existsSync(fingerprintFile), true);
    const parsedFp4a = JSON.parse(readFileSync(fingerprintFile, 'utf8')) as {
      fingerprint?: string;
    };
    assert.equal(parsedFp4a.fingerprint, vm.computeContainerConfigFingerprint());
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 4b: when previous container was paused and waitForGuestReadyUnlocked fails,
    // rollback deletes failed new slot and keeps previous slot stopped for in-place resume.
    calls.length = 0;
    (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('Paused restore readiness timed out');
    };
    try {
      await assert.rejects(
        () => vm.restoreSnapshot(snap.id),
        /Paused restore readiness timed out/,
      );
    } finally {
      (
        vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }
    assert.equal(calls.some((c) => c[0] === 'commit'), false);
    assert.equal(calls.some((c) => c[0] === 'start'), false);
    const stateAfter4b = await vm.inspectContainerState({ bypassCache: true });
    assert.equal(stateAfter4b.exists, true);
    assert.equal(stateAfter4b.running, false);

    // Resuming (even from a fresh driver instance simulating a hub restart) starts the intact previous slot in place.
    const restartedVm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: createExecContainer(() => restartedVm),
    });
    restartedVm.applyNetworkEgressPolicy = async (policy) => ({
      ok: true,
      firewallActive: true,
      mode: policy.mode,
      allowedDomains: policy.allowedDomains,
      appliedAt: Date.now(),
    });
    calls.length = 0;
    await restartedVm.resume();
    assert.ok(
      calls.some((c) => c[0] === 'start' && c[1] === restartedVm.getActiveContainerName()),
      'resume after failed restore on paused container must start previous slot in place',
    );
    assert.equal(
      calls.some((c) => c[0] === 'run'),
      false,
      'resume must not boot a fresh base image when stopped slot is intact',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: post-restore guest readiness timeout rolls back container, restarts it, and preserves host dirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-tx-rollback-'));
  let containerRunning = true;
  const committedImages = new Set<string>();
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => true);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') {
          return JSON.stringify([
            {
              State: { Running: containerRunning },
              NetworkSettings: {
                Ports: {
                  '48080/tcp': [{ HostPort: String(vm.displayPort) }],
                  '48081/tcp': [{ HostPort: String(vm.launcherPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          return '';
        }
        if (args[0] === 'start' || args[0] === 'run') {
          containerRunning = true;
          return '';
        }
        if (args[0] === 'commit') {
          committedImages.add(args[2]!);
          return 'sha256:snap';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[args.length - 1]!;
          if (args.includes('--format')) return '1024';
          if (committedImages.has(ref)) return JSON.stringify([{ Id: 'sha256:snap' }]);
          throw new Error('No such image');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          committedImages.delete(args[args.length - 1]!);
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

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'v1-snap', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.txt'), 'prefs-v1', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Docker Baseline', includeWorkspace: true });

    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.txt'), 'prefs-v2', 'utf8');

    calls.length = 0;
    const origWaitReady = (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked.bind(vm);
    (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('Docker guest readiness timed out');
    };
    try {
      await assert.rejects(() => vm.restoreSnapshot(snap.id), /Docker guest readiness timed out/);
    } finally {
      (
        vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }

    // Rollback container was NOT deleted before readiness; instead failed container removed, rollback renamed back, and restarted
    const renameCalls = calls.filter((c) => c[0] === 'rename');
    assert.equal(renameCalls.length, 2, 'must rename active container to rollback and back');
    const rollbackName = renameCalls[0]?.[2];
    assert.ok(rollbackName?.startsWith(`${vm.vmName}-rollback-`));
    assert.equal(renameCalls[1]?.[1], rollbackName);
    assert.equal(renameCalls[1]?.[2], vm.vmName);
    assert.equal(
      calls.some((c) => c[0] === 'rm' && c.includes(rollbackName)),
      false,
      'rollback container must not be deleted on failed readiness',
    );
    assert.ok(
      calls.some((c) => c[0] === 'rm' && c.includes(vm.vmName)),
      'failed restored container must be removed',
    );
    assert.ok(
      calls.some((c) => c[0] === 'start' && c[1] === vm.vmName),
      'previous running container must be restarted on rollback',
    );
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.txt'), 'utf8'), 'prefs-v2');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: post-restore guest readiness timeout reverts distroName, restarts previous distro, and preserves host dirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-tx-rollback-'));
  let runningDistro: string | null = null;
  let guestHealthy = true;
  const wslCalls: string[][] = [];
  const spawnedDistros: string[] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args) => {
        wslCalls.push([...args]);
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: runningDistro ? `${runningDistro}\n` : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--terminate') {
          if (runningDistro === args[1]) {
            runningDistro = null;
            guestHealthy = false;
          }
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--export') {
          writeFileSync(args[2]!, 'fake-wsl-tar', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'restored-vhdx', 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_bin, args) => {
        const dIdx = args.indexOf('-d');
        const distro = dIdx >= 0 ? (args[dIdx + 1] ?? '') : '';
        spawnedDistros.push(distro);
        runningDistro = distro;
        guestHealthy = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 54322,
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

    mkdirSync(driver.wslInstallDir, { recursive: true });
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'original-vhdx', 'utf8');
    ensureSpaceSubdirs(driver.workspaceDir);
    mkdirSync(driver.userStateDir, { recursive: true });
    writeFileSync(join(driver.workspaceDir, 'file.txt'), 'wsl-v1', 'utf8');
    writeFileSync(join(driver.userStateDir, 'state.txt'), 'wsl-state-v1', 'utf8');

    const originalDistro = driver.distroName;
    runningDistro = originalDistro;

    const snap = await driver.createSnapshot({ name: 'WSL Tx Baseline', includeWorkspace: true });

    writeFileSync(join(driver.workspaceDir, 'file.txt'), 'wsl-v2-live', 'utf8');
    writeFileSync(join(driver.userStateDir, 'state.txt'), 'wsl-state-v2-live', 'utf8');

    wslCalls.length = 0;
    spawnedDistros.length = 0;
    const origWaitReady = (
      driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked.bind(driver);
    (
      driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('WSL guest readiness timed out');
    };
    try {
      await assert.rejects(() => driver.restoreSnapshot(snap.id), /WSL guest readiness timed out/);
    } finally {
      (
        driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }

    // Original distro was NEVER unregistered, driver reverted to originalDistro, and originalDistro was restarted
    assert.equal(driver.distroName, originalDistro);
    assert.equal(
      wslCalls.some((c) => c[0] === '--unregister' && c[1] === originalDistro),
      false,
      'previous WSL distro must not be unregistered on failed restore',
    );
    const importCall = wslCalls.find((c) => c[0] === '--import');
    assert.ok(importCall);
    const stagedDistro = importCall[1]!;
    assert.ok(
      wslCalls.some((c) => c[0] === '--unregister' && c[1] === stagedDistro),
      'failed staged WSL distro must be unregistered on rollback',
    );
    assert.equal(
      spawnedDistros[spawnedDistros.length - 1],
      originalDistro,
      'previous running WSL distro must be restarted on rollback',
    );
    assert.equal(readFileSync(join(driver.workspaceDir, 'file.txt'), 'utf8'), 'wsl-v2-live');
    assert.equal(readFileSync(join(driver.userStateDir, 'state.txt'), 'utf8'), 'wsl-state-v2-live');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createSnapshot error cleanup: removes committed OCI image and snapshotDir on budget overflow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-snap-create-cleanup-'));
  try {
    // 1. Docker: copyDirectoryTreeSafe throws SNAPSHOT_STORAGE_LIMIT_REACHED -> removes committed hi0-snapshot:<id> and snapshotDir
    const dockerImages = new Set<string>();
    const dockerVm = new DockerVmDriver({
      baseDataDir: join(dir, 'docker'),
      maxSnapshotTotalBytes: 2048,
      execCli: async (args) => {
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'commit') {
          dockerImages.add(args[2]!);
          return 'sha256:dock';
        }
        if (args[0] === 'image' && args[1] === 'inspect' && args.includes('--format')) {
          return '1024';
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          dockerImages.delete(args[args.length - 1]!);
          return '';
        }
        return '';
      },
    });
    mkdirSync(dockerVm.userStateDir, { recursive: true });
    writeFileSync(join(dockerVm.userStateDir, 'big.bin'), Buffer.alloc(4096, 0x41));

    await assert.rejects(
      () => dockerVm.createSnapshot({ name: 'Too Large' }),
      (err: unknown) =>
        err instanceof VmLifecycleError && err.code === 'SNAPSHOT_STORAGE_LIMIT_REACHED',
    );
    assert.equal(dockerImages.size, 0, 'committed Docker snapshot image must be deleted on budget error');
    assert.equal(
      existsSync(dockerVm.getSnapshotsRootDir())
        ? readdirSync(dockerVm.getSnapshotsRootDir()).length
        : 0,
      0,
      'partial snapshotDir must be removed on budget error',
    );

    // 2. Apple Container: copyDirectoryTreeSafe throws SNAPSHOT_STORAGE_LIMIT_REACHED -> removes committed hi0-snapshot:<id> and snapshotDir
    const appleImages = new Set<string>();
    const appleVm = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'apple'),
      maxSnapshotTotalBytes: 2048,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'commit') {
          appleImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          return JSON.stringify([{ name: args[2], size: 1024 }]);
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          appleImages.delete(args[args.length - 1]!);
          return '';
        }
        return '';
      },
    });
    mkdirSync(appleVm.userStateDir, { recursive: true });
    writeFileSync(join(appleVm.userStateDir, 'big.bin'), Buffer.alloc(4096, 0x41));

    await assert.rejects(
      () => appleVm.createSnapshot({ name: 'Apple Too Large' }),
      (err: unknown) =>
        err instanceof VmLifecycleError && err.code === 'SNAPSHOT_STORAGE_LIMIT_REACHED',
    );
    assert.equal(
      appleImages.size,
      0,
      'committed Apple Container snapshot image must be deleted on budget error',
    );
    assert.equal(
      existsSync(appleVm.getSnapshotsRootDir())
        ? readdirSync(appleVm.getSnapshotsRootDir()).length
        : 0,
      0,
      'partial snapshotDir must be removed on budget error',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Orphan OCI image sweep prunes untracked hi0-snapshot:* and hi0-rollback:* without removing tracked or active images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-orphan-sweep-'));
  try {
    // 1. Apple Container orphan sweep
    const appleRemoved: string[] = [];
    const appleVm = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'apple'),
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'image' && args[1] === 'ls') {
          return [
            'NAME          TAG            DIGEST',
            'hi0-runtime   v1             sha256:base',
            'hi0-snapshot  tracked-1      sha256:1',
            'hi0-snapshot  active-img     sha256:2',
            'hi0-snapshot  orphan-snap    sha256:3',
            'hi0-rollback  stale-token    sha256:4',
          ].join('\n');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          appleRemoved.push(args[args.length - 1]!);
          return '';
        }
        return '';
      },
    });
    // Create a tracked manifest.json for tracked-1 and set activeImageOverride to active-img
    const appleTrackedDir = join(appleVm.getSnapshotsRootDir(), 'tracked-1');
    mkdirSync(appleTrackedDir, { recursive: true });
    writeFileSync(
      join(appleTrackedDir, 'manifest.json'),
      JSON.stringify({
        id: 'tracked-1',
        name: 'Tracked',
        runtime: 'apple-container',
        vmName: appleVm.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 100,
        includesWorkspace: false,
        artifactType: 'oci-image',
        artifactRef: 'hi0-snapshot:tracked-1',
      }),
      'utf8',
    );
    (appleVm as unknown as { activeImageOverride: string | null }).activeImageOverride =
      'hi0-snapshot:active-img';

    const prunedApple = await appleVm.pruneOrphanSnapshotImages();
    assert.deepEqual(prunedApple.sort(), ['hi0-rollback:stale-token', 'hi0-snapshot:orphan-snap']);
    assert.deepEqual(appleRemoved.sort(), ['hi0-rollback:stale-token', 'hi0-snapshot:orphan-snap']);

    // 2. Docker / Podman orphan sweep (including localhost/ prefix)
    const podmanRemoved: string[] = [];
    const podmanRmCalls: string[][] = [];
    const podmanVm = new DockerVmDriver({
      baseDataDir: join(dir, 'podman'),
      cliBin: 'podman',
      execCli: async (args) => {
        if (args[0] === 'images') {
          return [
            'localhost/hi0-runtime:v1',
            'localhost/hi0-snapshot:tracked-2',
            'localhost/hi0-snapshot:active-podman',
            'localhost/hi0-snapshot:orphan-podman',
            'hi0-rollback:orphan-rb',
          ].join('\n');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          podmanRmCalls.push([...args]);
          podmanRemoved.push(args[args.length - 1]!);
          return '';
        }
        return '';
      },
    });
    const podmanTrackedDir = join(podmanVm.getSnapshotsRootDir(), 'tracked-2');
    mkdirSync(podmanTrackedDir, { recursive: true });
    writeFileSync(
      join(podmanTrackedDir, 'manifest.json'),
      JSON.stringify({
        id: 'tracked-2',
        name: 'Tracked Podman',
        runtime: 'podman',
        vmName: podmanVm.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 100,
        includesWorkspace: false,
        artifactType: 'oci-image',
        artifactRef: 'hi0-snapshot:tracked-2',
      }),
      'utf8',
    );
    (podmanVm as unknown as { activeImageOverride: string | null }).activeImageOverride =
      'hi0-snapshot:active-podman';

    const prunedPodman = await podmanVm.pruneOrphanSnapshotImages();
    assert.deepEqual(prunedPodman.sort(), [
      'hi0-rollback:orphan-rb',
      'localhost/hi0-snapshot:orphan-podman',
    ]);
    assert.deepEqual(podmanRemoved.sort(), [
      'hi0-rollback:orphan-rb',
      'localhost/hi0-snapshot:orphan-podman',
    ]);
    // Podman image rm must not use -f
    for (const rmCall of podmanRmCalls) {
      assert.equal(rmCall.includes('-f'), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: legacy archive fallback when local image tag is absent, and SNAPSHOT_IMAGE_MISSING / SNAPSHOT_ARCHIVE_MISSING rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-legacy-snap-'));
  let guestHealthy = true;
  let containerRunning = true;
  let failNextImageLoad = false;
  const localImages = new Set<string>();
  const calls: string[][] = [];
  const loadedArchives: string[] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: vm.vmName,
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[2]!;
          if (localImages.has(ref)) {
            return JSON.stringify([{ name: ref, size: 4096 }]);
          }
          throw new Error('image not found');
        }
        if (args[0] === 'run') {
          containerRunning = true;
          guestHealthy = true;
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
    vm.loadImageArchive = async (tarPath) => {
      loadedArchives.push(tarPath);
      if (failNextImageLoad) {
        throw new Error('corrupt legacy archive');
      }
    };

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.appsDir, { recursive: true });
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'live-workspace', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"live":true}', 'utf8');

    // 1. Local OCI manifest whose image tag was pruned and has no archive -> SNAPSHOT_IMAGE_MISSING without touching active container or host dirs
    const missingLocalId = 'snap-missing-local';
    const missingLocalDir = join(vm.getSnapshotsRootDir(), missingLocalId);
    mkdirSync(join(missingLocalDir, 'user-state'), { recursive: true });
    ensureSpaceSubdirs(join(missingLocalDir, 'workspace'));
    writeFileSync(join(missingLocalDir, 'user-state', 'prefs.json'), '{"old":true}', 'utf8');
    writeFileSync(join(missingLocalDir, 'workspace', 'doc.txt'), 'old-workspace', 'utf8');
    writeFileSync(
      join(missingLocalDir, 'manifest.json'),
      JSON.stringify({
        id: missingLocalId,
        name: 'Pruned Local',
        runtime: 'apple-container',
        vmName: vm.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 100,
        includesWorkspace: true,
        artifactType: 'oci-image',
        artifactRef: `hi0-snapshot:${missingLocalId}`,
        stateDir: 'user-state',
        workspaceDir: 'workspace',
      }),
      'utf8',
    );

    calls.length = 0;
    await assert.rejects(
      () => vm.restoreSnapshot(missingLocalId),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_IMAGE_MISSING',
    );
    assert.equal(calls.some((c) => c[0] === 'delete' || c[0] === 'stop'), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-workspace');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"live":true}');

    // 2. Legacy manifest (artifactRef: 'image.oci.tar') with neither local tag nor archive -> SNAPSHOT_ARCHIVE_MISSING without touching active container or host dirs
    const missingArchiveId = 'snap-missing-archive';
    const missingArchiveDir = join(vm.getSnapshotsRootDir(), missingArchiveId);
    mkdirSync(join(missingArchiveDir, 'user-state'), { recursive: true });
    writeFileSync(join(missingArchiveDir, 'user-state', 'prefs.json'), '{"old":true}', 'utf8');
    writeFileSync(
      join(missingArchiveDir, 'manifest.json'),
      JSON.stringify({
        id: missingArchiveId,
        name: 'Missing Legacy Archive',
        runtime: 'apple-container',
        vmName: vm.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 100,
        includesWorkspace: false,
        artifactType: 'oci-image',
        artifactRef: 'image.oci.tar',
        stateDir: 'user-state',
      }),
      'utf8',
    );

    calls.length = 0;
    await assert.rejects(
      () => vm.restoreSnapshot(missingArchiveId),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_ARCHIVE_MISSING',
    );
    assert.equal(calls.some((c) => c[0] === 'delete' || c[0] === 'stop'), false);
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"live":true}');

    // 3. Legacy manifest with local tag pruned and image.oci.tar present:
    //    a) failed loadImageArchive rolls back host dirs without destroying container
    //    b) successful loadImageArchive restores snapshot cleanly
    const legacyId = 'snap-legacy-tar';
    const legacyDir = join(vm.getSnapshotsRootDir(), legacyId);
    mkdirSync(join(legacyDir, 'user-state'), { recursive: true });
    ensureSpaceSubdirs(join(legacyDir, 'workspace'));
    writeFileSync(join(legacyDir, 'user-state', 'prefs.json'), '{"legacy":1}', 'utf8');
    writeFileSync(join(legacyDir, 'workspace', 'doc.txt'), 'legacy-workspace', 'utf8');
    writeFileSync(join(legacyDir, 'image.oci.tar'), 'fake-legacy-oci-tar', 'utf8');
    writeFileSync(
      join(legacyDir, 'manifest.json'),
      JSON.stringify({
        id: legacyId,
        name: 'Legacy Tar Snapshot',
        runtime: 'apple-container',
        vmName: vm.vmName,
        createdAt: new Date().toISOString(),
        sizeBytes: 200,
        includesWorkspace: true,
        artifactType: 'oci-image',
        artifactRef: 'image.oci.tar',
        stateDir: 'user-state',
        workspaceDir: 'workspace',
      }),
      'utf8',
    );

    calls.length = 0;
    loadedArchives.length = 0;
    failNextImageLoad = true;
    await assert.rejects(() => vm.restoreSnapshot(legacyId), /corrupt legacy archive/);
    assert.equal(loadedArchives.length, 1);
    assert.equal(calls.some((c) => c[0] === 'delete' || c[0] === 'stop'), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-workspace');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"live":true}');

    failNextImageLoad = false;
    calls.length = 0;
    loadedArchives.length = 0;
    const restored = await vm.restoreSnapshot(legacyId);
    assert.equal(restored.vmRunning, true);
    assert.equal(loadedArchives.length, 1);
    assert.equal(loadedArchives[0], join(legacyDir, 'image.oci.tar'));
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'legacy-workspace');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"legacy":1}');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copyDirectoryTreeSafe & restoreDirectoryTreeStaged: uses COPYFILE_FICLONE with fallback, enforces symlink/skipPaths/maxBytes guards, and stays non-blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-reflink-async-'));
  try {
    const srcDir = join(dir, 'src');
    const skipDir = join(srcDir, 'skipped');
    mkdirSync(join(srcDir, 'nested'), { recursive: true });
    mkdirSync(skipDir, { recursive: true });
    writeFileSync(join(srcDir, 'a.txt'), 'alpha', 'utf8');
    writeFileSync(join(srcDir, 'nested', 'b.txt'), 'bravo', 'utf8');
    writeFileSync(join(skipDir, 'ignored.txt'), 'do-not-copy', 'utf8');
    symlinkSync('./a.txt', join(srcDir, 'rel-link'));
    symlinkSync('../outside-target', join(srcDir, 'escape-rel-link'));
    symlinkSync('/etc/hosts', join(srcDir, 'escape-abs-link'));

    // 1. Verify COPYFILE_FICLONE is passed and every unsupported reflink errno falls back transparently
    for (const errnoCode of ['ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM', 'EINVAL'] as const) {
      const destDir = join(dir, `dest-${errnoCode}`);
      const copyCalls: Array<{ mode: number | undefined }> = [];
      const usedBytesRef = { total: 0 };

      const mockCopyFile: typeof fsp.copyFile = async (src, dest, mode) => {
        copyCalls.push({ mode });
        if (mode === fsConstants.COPYFILE_FICLONE) {
          throw Object.assign(new Error(`reflink unsupported: ${errnoCode}`), { code: errnoCode });
        }
        await fsp.copyFile(src, dest);
      };

      await copyDirectoryTreeSafe(srcDir, destDir, {
        skipPaths: [skipDir],
        usedBytesRef,
        copyFile: mockCopyFile,
      });

      assert.equal(readFileSync(join(destDir, 'a.txt'), 'utf8'), 'alpha');
      assert.equal(readFileSync(join(destDir, 'nested', 'b.txt'), 'utf8'), 'bravo');
      assert.equal(existsSync(join(destDir, 'skipped')), false);
      assert.equal(lstatSync(join(destDir, 'rel-link')).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(destDir, 'rel-link')).replace(/\\/g, '/'), './a.txt');
      assert.equal(existsSync(join(destDir, 'escape-rel-link')), false);
      assert.equal(existsSync(join(destDir, 'escape-abs-link')), false);
      assert.equal(usedBytesRef.total, Buffer.byteLength('alpha') + Buffer.byteLength('bravo'));
      assert.ok(
        copyCalls.some((c) => c.mode === fsConstants.COPYFILE_FICLONE),
        `must attempt COPYFILE_FICLONE before ${errnoCode} fallback`,
      );
      assert.ok(
        copyCalls.some((c) => c.mode === undefined),
        `must fall back to standard async copyFile on ${errnoCode}`,
      );
    }

    // 2. Verify maxBytes budget enforcement throws SNAPSHOT_STORAGE_LIMIT_REACHED
    await assert.rejects(
      () =>
        copyDirectoryTreeSafe(srcDir, join(dir, 'dest-over-budget'), {
          skipPaths: [skipDir],
          maxBytes: 4,
        }),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_STORAGE_LIMIT_REACHED',
    );

    // 3. Verify event-loop responsiveness while restoreDirectoryTreeStaged copies many files asynchronously
    const bulkSrc = join(dir, 'bulk-src');
    const bulkTarget = join(dir, 'bulk-target');
    mkdirSync(bulkSrc, { recursive: true });
    mkdirSync(bulkTarget, { recursive: true });
    writeFileSync(join(bulkTarget, 'existing.txt'), 'before-restore', 'utf8');
    for (let i = 0; i < 40; i += 1) {
      writeFileSync(join(bulkSrc, `file-${i}.bin`), Buffer.alloc(1024, i % 256));
    }

    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks += 1;
    }, 5);
    const slowAsyncCopy: typeof fsp.copyFile = async (src, dest, mode) => {
      await new Promise((resolve) => setTimeout(resolve, 6));
      await fsp.copyFile(src, dest, mode);
    };

    try {
      const staged = await restoreDirectoryTreeStaged(bulkSrc, bulkTarget, {
        concurrency: 4,
        copyFile: slowAsyncCopy,
      });
      assert.ok(
        timerTicks >= 2,
        `expected event loop timers to fire during async staged restore (observed ${timerTicks} ticks)`,
      );
      assert.equal(existsSync(join(bulkTarget, 'file-39.bin')), true);
      assert.equal(existsSync(join(bulkTarget, 'existing.txt')), false);

      // Verify async rollback restores pre-existing target directory
      await staged.rollback();
      assert.equal(readFileSync(join(bulkTarget, 'existing.txt'), 'utf8'), 'before-restore');
      assert.equal(existsSync(join(bulkTarget, 'file-0.bin')), false);
    } finally {
      clearInterval(timer);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: inspectContainerState reports paused=true, running=false and syncs status() across Hub restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-inspect-paused-'));
  const launcher = await startFakeGuestLauncher(() => false);
  let inspectPayload = JSON.stringify([
    {
      State: { Running: true, Paused: true, Status: 'paused' },
      NetworkSettings: {
        Ports: {
          '48080/tcp': [{ HostPort: '48080' }],
          '48081/tcp': [{ HostPort: String(launcher.port) }],
        },
      },
    },
  ]);

  try {
    const vm = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      probeCacheTtlMs: 0,
      execCli: async (args) => {
        if (args[0] === 'inspect') return inspectPayload;
        return '';
      },
    });

    // Docker reports State.Running: true alongside State.Paused: true (host ports stay bound)
    const dockerPausedState = await vm.inspectContainerState({ bypassCache: true });
    assert.deepEqual(dockerPausedState, {
      exists: true,
      running: false,
      paused: true,
      mappedPorts: {
        displayPort: 48080,
        launcherPort: launcher.port,
      },
    });

    // Fresh driver instance without .vm-paused marker (simulating Hub restart) still reports lifecycleState='paused'
    const statusAfterRestart = await vm.status();
    assert.equal(statusAfterRestart.vmRunning, false);
    assert.equal(statusAfterRestart.lifecycleState, 'paused');
    assert.equal(vm.isPaused(), true);

    // Podman / Status-only paused JSON also reports exists: true, running: false, paused: true
    inspectPayload = JSON.stringify([
      {
        State: { Running: false, Status: 'paused' },
      },
    ]);
    const statusOnlyPaused = await vm.inspectContainerState({ bypassCache: true });
    assert.equal(statusOnlyPaused.exists, true);
    assert.equal(statusOnlyPaused.running, false);
    assert.equal(statusOnlyPaused.paused, true);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function getLauncherToken(vm: DockerVmDriver): string {
  return (vm as unknown as { launcherToken: string }).launcherToken;
}

test('DockerVmDriver: native pause/unpause preserves launcherToken and enforces host-authoritative egress policy on resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-cgroup-pause-'));
  let guestHealthy = true;
  let containerPaused = false;
  const calls: string[][] = [];
  const egressCalls: Array<{ refreshIfChanged?: boolean; skipRunningCheck?: boolean }> = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') {
          return JSON.stringify([
            {
              State: {
                Running: true,
                Paused: containerPaused,
                Status: containerPaused ? 'paused' : 'running',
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
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'unpause') {
          containerPaused = false;
          guestHealthy = true;
          return '';
        }
        return '';
      },
    });
    vm.applyNetworkEgressPolicy = async (policy, opts) => {
      egressCalls.push({
        ...(opts?.refreshIfChanged !== undefined ? { refreshIfChanged: opts.refreshIfChanged } : {}),
        ...(opts?.skipRunningCheck !== undefined ? { skipRunningCheck: opts.skipRunningCheck } : {}),
      });
      return {
        ok: true,
        firewallActive: true,
        mode: policy.mode,
        allowedDomains: policy.allowedDomains,
        appliedAt: Date.now(),
      };
    };

    const tokenBeforePause = getLauncherToken(vm);
    assert.ok(tokenBeforePause, 'driver must initialize launcherToken');

    const pausedStatus = await vm.pause();
    assert.equal(pausedStatus.lifecycleState, 'paused');
    assert.deepEqual(
      calls.filter((c) => c[0] === 'pause'),
      [['pause', vm.vmName]],
    );
    assert.equal(calls.some((c) => c[0] === 'stop'), false, 'native pause must not call stop');
    assert.equal(getLauncherToken(vm), tokenBeforePause, 'native pause must preserve launcherToken');

    calls.length = 0;
    const resumedStatus = await vm.resume();
    assert.equal(resumedStatus.lifecycleState, 'running');
    assert.equal(resumedStatus.vmRunning, true);
    assert.equal(resumedStatus.firewallActive, true);
    assert.deepEqual(
      calls.filter((c) => c[0] === 'unpause'),
      [['unpause', vm.vmName]],
    );
    assert.equal(calls.some((c) => c[0] === 'start'), false, 'native resume must not call start');
    assert.equal(calls.some((c) => c[0] === 'run'), false, 'native resume must not recreate container');
    assert.equal(getLauncherToken(vm), tokenBeforePause, 'native unpause must preserve launcherToken');
    assert.equal(egressCalls.length, 1, 'resume must run host-authoritative applyNetworkEgressPolicy');
    assert.equal(egressCalls[0]?.refreshIfChanged, true);
    assert.equal(egressCalls[0]?.skipRunningCheck, true);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: falls back to stop -t 5 on cgroup freezer error, remembers capability, and resumes via token rotation + start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-freezer-fallback-'));
  let guestHealthy = true;
  let containerRunning = true;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      cliBin: 'podman',
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'info') return '5.0.0';
        if (args[0] === 'inspect') {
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
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          throw Object.assign(new Error('Command failed'), {
            stderr: 'Error: pausing containers is not supported with cgroups v1: freezer not available',
          });
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          containerRunning = true;
          guestHealthy = true;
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

    const tokenBeforeFallback = getLauncherToken(vm);
    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.ok(calls.some((c) => c[0] === 'pause' && c[1] === vm.vmName));
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));

    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.lifecycleState, 'running');
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'unpause'), false);
    assert.notEqual(
      getLauncherToken(vm),
      tokenBeforeFallback,
      'cold-stop resume must rotate launcherToken before start',
    );

    // Subsequent pause remembers unsupported capability and skips `pause` directly to `stop -t 5`
    calls.length = 0;
    const pausedAgain = await vm.pause();
    assert.equal(pausedAgain.lifecycleState, 'paused');
    assert.equal(
      calls.some((c) => c[0] === 'pause'),
      false,
      'subsequent pause must remember cgroup freezer is unsupported and skip pause CLI call',
    );
    assert.ok(calls.some((c) => c.join(' ') === `stop -t 5 ${vm.vmName}`));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: pending quota change while paused recreates container on resume instead of unpause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-paused-quota-'));
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  let containerPaused = false;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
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
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerRunning = false;
          containerPaused = false;
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          containerPaused = false;
          guestHealthy = true;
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

    await vm.pause();
    vm.setResourceQuota({ cpus: 8, memoryGb: 12 });

    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.lifecycleState, 'running');
    assert.equal(calls.some((c) => c[0] === 'unpause'), false, 'quota change must not unpause');
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`), 'quota change must rm -f paused container');
    const runCall = calls.find((c) => c[0] === 'run');
    assert.ok(runCall, 'quota change must recreate container with run');
    assert.equal(runCall[runCall.indexOf('--cpus') + 1], '8');
    assert.equal(runCall[runCall.indexOf('--memory') + 1], '12G');

    // Config drift (egress proxy endpoint / port change) while still paused recreates container on resume instead of unpause
    await vm.pause();
    vm.setEgressProxyEndpointResolver(async () => ({
      host: 'host.docker.internal',
      hostGatewayIp: '192.168.64.1',
      port: 59123,
      url: 'http://host.docker.internal:59123',
    }));
    calls.length = 0;
    const resumedAfterConfigDrift = await vm.resume();
    assert.equal(resumedAfterConfigDrift.lifecycleState, 'running');
    assert.equal(
      calls.some((c) => c[0] === 'unpause'),
      false,
      'config fingerprint drift while paused must recreate instead of unpause',
    );
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));

    // Linked-folder update while paused also removes paused container and recreates cleanly on resume
    await vm.pause();
    const linkedDir = join(dir, 'extra-share');
    mkdirSync(linkedDir, { recursive: true });
    await vm.setLinkedFolders([
      {
        id: 'lf-1',
        name: 'extra',
        mountName: 'extra',
        hostPath: linkedDir,
        addedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    calls.length = 0;
    const resumedAfterMountChange = await vm.resume();
    assert.equal(resumedAfterMountChange.lifecycleState, 'running');
    assert.equal(calls.some((c) => c[0] === 'unpause'), false);
    assert.ok(calls.some((c) => c[0] === 'run'));
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: failed unpause on resume logs warning and falls back to cold restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-unpause-fallback-'));
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  let containerPaused = false;
  const calls: string[][] = [];
  const warnings: string[] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  t.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  });

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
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
                  '48082/tcp': [{ HostPort: String(vm.audioPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'unpause') {
          throw Object.assign(new Error('Command failed'), {
            stderr: 'Error response from daemon: cannot unpause container: cgroup freezer error',
          });
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerRunning = false;
          containerPaused = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          containerPaused = false;
          guestHealthy = true;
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

    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');

    calls.length = 0;
    warnings.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.lifecycleState, 'running');
    assert.equal(
      calls.filter((c) => c[0] === 'unpause').length,
      1,
      'failed unpause must be attempted once without retrying inside ensureGuestStartedUnlocked',
    );
    const unpauseIdx = calls.findIndex((c) => c[0] === 'unpause' && c[1] === vm.vmName);
    const rmIdx = calls.findIndex((c) => c.join(' ') === `rm -f ${vm.vmName}`);
    const runIdx = calls.findIndex((c) => c[0] === 'run');
    assert.ok(unpauseIdx >= 0, 'unpause must be attempted first');
    assert.ok(rmIdx > unpauseIdx, 'fallback must rm -f the paused container after unpause fails');
    assert.ok(runIdx > rmIdx, 'fallback must recreate the container with run after rm -f');
    assert.ok(
      warnings.some(
        (w) => w.includes('[hi0-vm]') && w.includes('unpause') && w.includes('cgroup freezer error'),
      ),
      'failed unpause must log a [hi0-vm] warning with the CLI error detail',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: failed unpause propagates error when cold restart fallback also fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-unpause-fallback-fail-'));
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  let containerPaused = false;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  t.mock.method(console, 'warn', () => {});

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: 4,
      memory: '4G',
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
                  '48082/tcp': [{ HostPort: String(vm.audioPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'unpause') {
          throw Object.assign(new Error('unpause failed'), {
            stderr: 'Error response from daemon: cannot unpause container',
          });
        }
        if (args[0] === 'rm') {
          containerExists = false;
          containerRunning = false;
          containerPaused = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'run') {
          throw Object.assign(new Error('docker run failed'), {
            stderr: 'Error response from daemon: unable to start container',
          });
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

    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');

    calls.length = 0;
    await assert.rejects(() => vm.resume(), /docker run failed/);
    assert.equal(calls.filter((c) => c[0] === 'unpause').length, 1);
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));
    assert.equal((await vm.status()).lifecycleState, 'paused');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: restart, stopAndRemove, ensureRunning, and restoreSnapshot succeed while paused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-paused-ops-'));
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  let containerPaused = false;
  const committedImages = new Set<string>();
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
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
                  '48082/tcp': [{ HostPort: String(vm.audioPort) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'pause') {
          containerPaused = true;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'unpause') {
          containerPaused = false;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'stop') {
          assert.equal(containerPaused, false, 'stop must not be called on a still-paused container');
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          assert.equal(containerPaused, false, 'start must not be called on a paused container');
          containerRunning = true;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'rm') {
          if (args[args.length - 1] === vm.vmName) {
            containerExists = false;
            containerRunning = false;
            containerPaused = false;
            guestHealthy = false;
          }
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          containerPaused = false;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'commit') {
          committedImages.add(args[2]!);
          return 'sha256:snap';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[args.length - 1]!;
          if (args.includes('--format')) return '2048';
          if (committedImages.has(ref)) return JSON.stringify([{ Id: 'sha256:snap' }]);
          throw new Error('No such image');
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

    // 1. restart() while paused unpauses before stop + start
    await vm.pause();
    calls.length = 0;
    const restarted = await vm.restart();
    assert.equal(restarted.lifecycleState, 'running');
    const unpauseIdx = calls.findIndex((c) => c[0] === 'unpause' && c[1] === vm.vmName);
    const stopIdx = calls.findIndex((c) => c[0] === 'stop' && c.includes(vm.vmName));
    const startIdx = calls.findIndex((c) => c[0] === 'start' && c[1] === vm.vmName);
    assert.ok(unpauseIdx >= 0 && stopIdx > unpauseIdx && startIdx > stopIdx);

    // 2. stopAndRemoveGuestUnlocked() while paused removes directly with rm -f without stop
    await vm.pause();
    calls.length = 0;
    await (vm as unknown as { stopAndRemoveGuestUnlocked(): Promise<void> }).stopAndRemoveGuestUnlocked();
    assert.equal(calls.some((c) => c[0] === 'stop'), false, 'stopAndRemove on paused container skips stop');
    assert.ok(calls.some((c) => c.join(' ') === `rm -f ${vm.vmName}`));

    // 3. ensureRunning() recreates cleanly when missing, then unpauses in-place if paused with matching fingerprint
    await vm.ensureRunning();
    const tokenAfterCreate = getLauncherToken(vm);
    await vm.pause();
    calls.length = 0;
    const ensured = await vm.ensureRunning();
    assert.equal(ensured.lifecycleState, 'running');
    assert.ok(calls.some((c) => c[0] === 'unpause' && c[1] === vm.vmName));
    assert.equal(calls.some((c) => c[0] === 'run'), false);
    assert.equal(getLauncherToken(vm), tokenAfterCreate);

    // 4. restoreSnapshot() while paused unpauses before stop + rename + run
    const snap = await vm.createSnapshot({ name: 'Before Pause Restore' });
    await vm.pause();
    calls.length = 0;
    const restored = await vm.restoreSnapshot(snap.id);
    assert.equal(restored.lifecycleState, 'running');
    const snapUnpauseIdx = calls.findIndex((c) => c[0] === 'unpause' && c[1] === vm.vmName);
    const snapStopIdx = calls.findIndex((c) => c[0] === 'stop' && c.includes(vm.vmName));
    const snapRenameIdx = calls.findIndex((c) => c[0] === 'rename' && c[1] === vm.vmName);
    assert.ok(snapUnpauseIdx >= 0 && snapStopIdx > snapUnpauseIdx && snapRenameIdx > snapStopIdx);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: resume falls back to delete --force and run when container start fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-resume-start-fail-'));
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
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
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          throw new Error('container start failed: stale runtime state');
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          guestHealthy = true;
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

    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.equal(existsSync(fingerprintFile), true, 'pause should persist missing config fingerprint');

    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.vmRunning, true);
    assert.equal(resumed.waylandReady, true);
    assert.equal(resumed.lifecycleState, 'running');

    const startIdx = calls.findIndex((c) => c[0] === 'start' && c[1] === vm.vmName);
    const deleteIdx = calls.findIndex((c) => c.join(' ') === `delete --force ${vm.vmName}`);
    const runIdx = calls.findIndex((c) => c[0] === 'run');
    assert.ok(startIdx >= 0, 'resume should attempt start first when fingerprint matches');
    assert.ok(deleteIdx > startIdx, 'resume should fall back to delete --force after start fails');
    assert.ok(runIdx > deleteIdx, 'resume should recreate container with run after delete --force');
    assert.equal(
      calls.filter((c) => c[0] === 'start').length,
      1,
      'ensureGuestStartedUnlocked must not retry start after fingerprint was cleared',
    );
    assert.equal(existsSync(fingerprintFile), true, 'recreation should persist fresh config fingerprint');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: resume recreates stopped container when config fingerprint is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-resume-no-fp-'));
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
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
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'run') {
          containerExists = true;
          containerRunning = true;
          guestHealthy = true;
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

    await vm.pause();
    rmSync(fingerprintFile, { force: true });
    assert.equal(existsSync(fingerprintFile), false);

    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.vmRunning, true);
    assert.equal(resumed.waylandReady, true);
    assert.equal(resumed.lifecycleState, 'running');
    assert.equal(
      calls.some((c) => c[0] === 'start'),
      false,
      'resume must not start stopped container in-place when persisted fingerprint is missing',
    );
    const deleteIdx = calls.findIndex((c) => c.join(' ') === `delete --force ${vm.vmName}`);
    const runIdx = calls.findIndex((c) => c[0] === 'run');
    assert.ok(deleteIdx >= 0, 'resume must remove stopped container when fingerprint is missing');
    assert.ok(runIdx > deleteIdx, 'resume must recreate container with run when fingerprint is missing');
    assert.equal(existsSync(fingerprintFile), true, 'recreation should persist fresh config fingerprint');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: dual start and run failure on resume keeps lifecycleState paused and cleans launcher secret', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-resume-dual-fail-'));
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');
  const secretFile = join(dir, '.launcher-secrets', 'token');
  let guestHealthy = true;
  let containerExists = true;
  let containerRunning = true;
  const calls: string[][] = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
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
                ],
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          throw new Error('container start failed');
        }
        if (args[0] === 'delete') {
          containerExists = false;
          containerRunning = false;
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'run') {
          throw new Error('container run failed');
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

    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');

    calls.length = 0;
    await assert.rejects(() => vm.resume(), /container run failed/);

    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
    assert.ok(calls.some((c) => c.join(' ') === `delete --force ${vm.vmName}`));
    assert.ok(calls.some((c) => c[0] === 'run'));
    assert.equal(existsSync(secretFile), false, 'launcher secret file must be cleaned up when fallback run fails');
    assert.equal(existsSync(fingerprintFile), false, 'fingerprint must remain cleared when fallback run fails');

    const statusAfterFailure = await vm.status();
    assert.equal(statusAfterFailure.lifecycleState, 'paused');
    assert.equal(statusAfterFailure.vmRunning, false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: pause does not write config fingerprint when stop reports container not found', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-pause-not-found-'));
  const fingerprintFile = join(dir, '.container-config-fingerprint.json');
  const launcher = await startFakeGuestLauncher(() => false);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args): Promise<string> => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') return '[]';
        if (args[0] === 'stop') {
          throw Object.assign(new Error('Command failed'), {
            stderr: `Error: container "${vm.vmName}" not found`,
          });
        }
        return '';
      },
    });

    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.equal(
      existsSync(fingerprintFile),
      false,
      'pause must not persist a fingerprint when stop fails with container-not-found',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: activeImageOverride persists across Hub restart with 0o600 mode, protects active image from pruning & deletion, preserves image on recreation, and clears on reset()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-active-img-persist-'));
  const markerPath = join(dir, '.active-image-override');
  const launcher = await startFakeGuestLauncher(() => true);
  const localImages = new Set<string>(['hi0-runtime:v1']);
  let containerRunning = true;
  const calls: string[][] = [];

  const createDriver = (extraOpts?: { cpus?: number; memory?: string }) => {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      cpus: extraOpts?.cpus ?? 4,
      memory: extraOpts?.memory ?? '4G',
      execContainer: async (args): Promise<string> => {
        calls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              status: containerRunning ? 'running' : 'stopped',
              configuration: {
                id: vm.vmName,
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: vm.launcherPort, containerPort: 48081 },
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
          if (!localImages.has(args[2]!)) {
            throw new Error(`No such image: ${args[2]}`);
          }
          return JSON.stringify([{ size: 2048 }]);
        }
        if (args[0] === 'image' && args[1] === 'ls') {
          return [
            'NAME TAG DIGEST',
            ...Array.from(localImages).map((ref) => {
              const [name, tag] = ref.split(':');
              return `${name} ${tag ?? 'latest'} sha256:abc`;
            }),
          ].join('\n');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          localImages.delete(args[args.length - 1]!);
          return '';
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
    // 1. Create and restore a checkpoint on driver #1
    const vm1 = createDriver();
    const baseFingerprint = vm1.computeContainerConfigFingerprint();
    const snap = await vm1.createSnapshot({ name: 'Checkpoint A', includeWorkspace: false });
    const restored = await vm1.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    assert.equal(existsSync(markerPath), true, 'restoreSnapshot must persist .active-image-override');
    if (process.platform !== 'win32') {
      assert.equal(statSync(markerPath).mode & 0o777, 0o600, '.active-image-override must have 0o600 permissions');
    }
    const restoredFingerprint = vm1.computeContainerConfigFingerprint();
    assert.notEqual(
      restoredFingerprint,
      baseFingerprint,
      'computeContainerConfigFingerprint must include the effective active checkpoint image',
    );

    // 2. Simulate Hub restart -> new driver instance pointed at the same baseDataDir
    calls.length = 0;
    const vm2 = createDriver();
    assert.equal(
      vm2.buildContainerRunArgs().at(-1),
      snap.artifactRef,
      'new driver instance must load persisted activeImageOverride on startup',
    );
    assert.equal(
      vm2.computeContainerConfigFingerprint(),
      restoredFingerprint,
      'new driver instance must compute matching fingerprint from persisted activeImageOverride',
    );

    // 3. Post-restart orphan image pruning must protect the active checkpoint image
    localImages.add('hi0-snapshot:orphan-stale');
    localImages.add('hi0-rollback:stale-rb');
    const pruned = await vm2.pruneOrphanSnapshotImages();
    assert.deepEqual(pruned.sort(), ['hi0-rollback:stale-rb', 'hi0-snapshot:orphan-stale']);
    assert.equal(localImages.has(snap.artifactRef), true, 'active checkpoint image must survive orphan pruning');

    // 4. Post-restart snapshot deletion must skip `image rm --force` for the active checkpoint image
    calls.length = 0;
    await vm2.deleteSnapshot(snap.id);
    assert.equal(
      calls.some((c) => c[0] === 'image' && c[1] === 'rm' && c.includes(snap.artifactRef)),
      false,
      'deleteSnapshot after Hub restart must not force-remove the active checkpoint image',
    );
    assert.equal(localImages.has(snap.artifactRef), true);

    // Even after deleting snapshot metadata, orphan pruning must still protect the active image
    const prunedAfterDelete = await vm2.pruneOrphanSnapshotImages();
    assert.deepEqual(prunedAfterDelete, []);
    assert.equal(localImages.has(snap.artifactRef), true);

    // 5. Post-restart container recreation (e.g. quota change) must pass the restored checkpoint image
    calls.length = 0;
    vm2.setResourceQuota({ cpus: 6, memoryGb: 8 });
    await vm2.restart();
    const recreateRun = calls.find((c) => c[0] === 'run');
    assert.ok(recreateRun, 'quota change must recreate the container');
    assert.equal(
      recreateRun.at(-1),
      snap.artifactRef,
      'post-restart container recreation must keep the restored checkpoint image',
    );

    // 6. reset() must remove the persisted marker and recreate from the base image
    calls.length = 0;
    await vm2.reset();
    assert.equal(existsSync(markerPath), false, 'reset() must remove .active-image-override');
    const resetRun = calls.find((c) => c[0] === 'run');
    assert.ok(resetRun);
    assert.equal(resetRun.at(-1), vm2.image, 'reset() must recreate the container from the base image');

    // 7. A driver constructed after reset() starts on the base image again
    const vm3 = createDriver();
    assert.equal(vm3.buildContainerRunArgs().at(-1), vm3.image);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver (docker & podman): activeImageOverride persists across Hub restart, updates fingerprint, protects active image, and preserves image on recreation', async () => {
  for (const cliBin of ['docker', 'podman'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `hi0-${cliBin}-active-img-persist-`));
    const markerPath = join(dir, '.active-image-override');
    const launcher = await startFakeGuestLauncher(() => true);
    const localImages = new Set<string>(['hi0-runtime:v1']);
    let containerRunning = true;
    const calls: string[][] = [];

    const createDriver = () => {
      const vm: DockerVmDriver = new DockerVmDriver({
        baseDataDir: dir,
        cliBin,
        launcherPort: launcher.port,
        cpus: 4,
        memory: '4G',
        execCli: async (args): Promise<string> => {
          calls.push([...args]);
          if (args[0] === 'info') return '27.0.0';
          if (args[0] === 'inspect') {
            return JSON.stringify([
              {
                State: { Running: containerRunning, Paused: false },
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
          if (args[0] === 'commit') {
            localImages.add(args[2]!);
            return 'sha256:committed\n';
          }
          if (args[0] === 'image' && args[1] === 'inspect') {
            const ref = args[args.length - 1]!;
            if (!localImages.has(ref)) {
              throw new Error(`No such image: ${ref}`);
            }
            return args.includes('--format') ? '4096\n' : JSON.stringify([{ Size: 4096 }]);
          }
          if (args[0] === 'images') {
            return Array.from(localImages)
              .map((ref) => (cliBin === 'podman' ? `localhost/${ref}` : ref))
              .join('\n');
          }
          if (args[0] === 'image' && args[1] === 'rm') {
            const target = args[args.length - 1]!.replace(/^localhost\//i, '');
            localImages.delete(target);
            return '';
          }
          if (args[0] === 'stop' || args[0] === 'rm') {
            containerRunning = false;
            return '';
          }
          if (args[0] === 'run' || args[0] === 'start') {
            containerRunning = true;
            return 'cid\n';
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
      const vm1 = createDriver();
      const snap = await vm1.createSnapshot({ name: `Snap ${cliBin}`, includeWorkspace: false });
      await vm1.restoreSnapshot(snap.id);
      assert.equal(existsSync(markerPath), true);

      // Fingerprint persisted on disk must match the restored checkpoint image (not the old base image)
      const fpFile = JSON.parse(
        readFileSync(join(dir, '.container-config-fingerprint.json'), 'utf8'),
      ) as { fingerprint: string };
      assert.equal(fpFile.fingerprint, vm1.computeContainerConfigFingerprint());

      // Simulate Hub restart
      calls.length = 0;
      const vm2 = createDriver();
      assert.equal(vm2.buildContainerRunArgs().at(-1), snap.artifactRef);
      assert.equal(vm2.computeContainerConfigFingerprint(), fpFile.fingerprint);

      // Orphan pruning skips active image
      localImages.add('hi0-snapshot:orphan-1');
      const pruned = await vm2.pruneOrphanSnapshotImages();
      assert.equal(pruned.length, 1);
      assert.equal(localImages.has(snap.artifactRef), true);

      // Post-restart snapshot deletion never passes `-f` for the active image
      calls.length = 0;
      await vm2.deleteSnapshot(snap.id);
      const forceRmCall = calls.find(
        (c) => c[0] === 'image' && c[1] === 'rm' && c.includes('-f') && c.includes(snap.artifactRef),
      );
      assert.equal(forceRmCall, undefined, `${cliBin}: deleteSnapshot must not force-remove active image`);
      if (cliBin === 'podman') {
        assert.equal(
          calls.some((c) => c[0] === 'image' && c[1] === 'rm' && c.includes(snap.artifactRef)),
          false,
          'podman deleteSnapshot must skip image rm entirely for active image',
        );
      }

      // Post-restart recreation via quota change preserves active checkpoint image
      calls.length = 0;
      vm2.setResourceQuota({ cpus: 6, memoryGb: 8 });
      await vm2.restart();
      const runCall = calls.find((c) => c[0] === 'run');
      assert.ok(runCall);
      assert.equal(runCall.at(-1), snap.artifactRef);

      // reset() removes marker and reverts to base image
      calls.length = 0;
      await vm2.reset();
      assert.equal(existsSync(markerPath), false);
      const resetRun = calls.find((c) => c[0] === 'run');
      assert.ok(resetRun);
      assert.equal(resetRun.at(-1), vm2.image);
    } finally {
      await launcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('AppleContainerVmDriver & DockerVmDriver: failed checkpoint restore rollback restores prior persisted activeImageOverride marker', async () => {
  // 1. AppleContainerVmDriver rollback (from null -> stays null; from snap1 -> restores snap1)
  {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-rollback-marker-'));
    const markerPath = join(dir, '.active-image-override');
    let guestHealthy = true;
    let failNextRun = false;
    const localImages = new Set<string>(['hi0-runtime:v1']);
    const launcher = await startFakeGuestLauncher(() => guestHealthy);

    try {
      const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
        baseDataDir: dir,
        launcherPort: launcher.port,
        execContainer: async (args) => {
          if (args[0] === 'system' && args[1] === 'status') return 'running';
          if (args[0] === 'list') {
            return JSON.stringify([
              {
                status: 'running',
                configuration: {
                  id: vm.vmName,
                  publishedPorts: [
                    { hostPort: vm.displayPort, containerPort: 48080 },
                    { hostPort: vm.launcherPort, containerPort: 48081 },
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
            return JSON.stringify([{ size: 1024 }]);
          }
          if (args[0] === 'run' && failNextRun) {
            failNextRun = false;
            throw new Error('simulated apple run failure');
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

      const snap1 = await vm.createSnapshot({ name: 'Snap 1', includeWorkspace: false });
      const snap2 = await vm.createSnapshot({ name: 'Snap 2', includeWorkspace: false });

      // Failed restore from base image -> marker must remain absent
      failNextRun = true;
      await assert.rejects(() => vm.restoreSnapshot(snap1.id), /simulated apple run failure/);
      assert.equal(existsSync(markerPath), false);
      assert.equal(vm.buildContainerRunArgs().at(-1), vm.image);

      // Successful restore of snap1 -> marker holds snap1
      await vm.restoreSnapshot(snap1.id);
      assert.equal(existsSync(markerPath), true);
      assert.equal(
        (JSON.parse(readFileSync(markerPath, 'utf8')) as { image: string }).image,
        snap1.artifactRef,
      );

      // Failed restore of snap2 (during waitForGuestReadyUnlocked) -> rollback restores snap1 on disk!
      guestHealthy = false;
      const vmInternal = vm as unknown as {
        waitForGuestReadyUnlocked: () => Promise<{ vmRunning: boolean; waylandReady: boolean }>;
      };
      const origWait = vmInternal.waitForGuestReadyUnlocked.bind(vm);
      vmInternal.waitForGuestReadyUnlocked = async () => ({
        vmRunning: true,
        waylandReady: false,
      });
      await assert.rejects(() => vm.restoreSnapshot(snap2.id), /failed to reach Wayland readiness/);
      vmInternal.waitForGuestReadyUnlocked = origWait;
      guestHealthy = true;

      assert.equal(existsSync(markerPath), true);
      assert.equal(
        (JSON.parse(readFileSync(markerPath, 'utf8')) as { image: string }).image,
        snap1.artifactRef,
        'rollback after failed readiness must restore prior persisted activeImageOverride',
      );
      const restartedVm = new AppleContainerVmDriver({ baseDataDir: dir });
      assert.equal(restartedVm.buildContainerRunArgs().at(-1), snap1.artifactRef);
    } finally {
      await launcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. DockerVmDriver rollback restores prior persisted marker
  {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-rollback-marker-'));
    const markerPath = join(dir, '.active-image-override');
    let failNextRun = false;
    const localImages = new Set<string>(['hi0-runtime:v1']);
    const launcher = await startFakeGuestLauncher(() => true);

    try {
      const vm = new DockerVmDriver({
        baseDataDir: dir,
        launcherPort: launcher.port,
        execCli: async (args) => {
          if (args[0] === 'info') return '27.0.0';
          if (args[0] === 'inspect') {
            return JSON.stringify([{ State: { Running: true, Paused: false }, NetworkSettings: { Ports: {} } }]);
          }
          if (args[0] === 'commit') {
            localImages.add(args[2]!);
            return 'sha256:ok\n';
          }
          if (args[0] === 'image' && args[1] === 'inspect') {
            const ref = args[args.length - 1]!;
            if (!localImages.has(ref)) throw new Error('missing');
            return args.includes('--format') ? '1024\n' : JSON.stringify([{ Size: 1024 }]);
          }
          if (args[0] === 'run' && failNextRun) {
            failNextRun = false;
            throw new Error('simulated docker run failure');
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

      const snap1 = await vm.createSnapshot({ name: 'Docker Snap 1', includeWorkspace: false });
      const snap2 = await vm.createSnapshot({ name: 'Docker Snap 2', includeWorkspace: false });

      await vm.restoreSnapshot(snap1.id);
      assert.equal(
        (JSON.parse(readFileSync(markerPath, 'utf8')) as { image: string }).image,
        snap1.artifactRef,
      );

      failNextRun = true;
      await assert.rejects(() => vm.restoreSnapshot(snap2.id), /simulated docker run failure/);
      assert.equal(
        (JSON.parse(readFileSync(markerPath, 'utf8')) as { image: string }).image,
        snap1.artifactRef,
        'docker rollback must preserve prior persisted activeImageOverride',
      );
      const restartedVm = new DockerVmDriver({ baseDataDir: dir });
      assert.equal(restartedVm.buildContainerRunArgs().at(-1), snap1.artifactRef);
    } finally {
      await launcher.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('BaseHttpGuestVmDriver: activeImageOverride marker handles localMode and corrupt/missing marker files gracefully', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-active-img-guardrails-'));
  const markerPath = join(dir, '.active-image-override');
  try {
    // Corrupt JSON must not fail construction
    writeFileSync(markerPath, '{not valid json', 'utf8');
    const vmCorrupt = new AppleContainerVmDriver({ baseDataDir: dir });
    assert.equal(vmCorrupt.buildContainerRunArgs().at(-1), vmCorrupt.image);

    // Valid marker must be ignored in localMode and localMode must not write marker files
    writeFileSync(
      markerPath,
      JSON.stringify({ version: 1, vmName: 'hi0-computer', image: 'hi0-snapshot:snap-local' }),
      'utf8',
    );
    const localVm = new AppleContainerVmDriver({ baseDataDir: dir, localMode: true });
    assert.equal(localVm.buildContainerRunArgs().at(-1), localVm.image);

    const freshLocalDir = join(dir, 'fresh-local');
    const localVm2 = new AppleContainerVmDriver({ baseDataDir: freshLocalDir, localMode: true });
    (localVm2 as unknown as { setActiveImageOverride: (ref: string | null) => void }).setActiveImageOverride(
      'hi0-snapshot:should-not-write',
    );
    assert.equal(
      existsSync(join(freshLocalDir, '.active-image-override')),
      false,
      'localMode must not create host state files',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: slot-swap restore persists slot pointer, defers retired slot & backup cleanup off return path, and routes CLI calls through active slot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-slot-swap-'));
  const slotPointerFile = join(dir, '.active-container-slot.json');
  const launcher = await startFakeGuestLauncher(() => true);
  const containers = new Map<string, { running: boolean; image: string }>([
    ['hi0-computer', { running: true, image: 'hi0-runtime:v1' }],
  ]);
  const localImages = new Set<string>(['hi0-runtime:v1']);
  const calls: string[][] = [];
  let releaseDeleteGate: (() => void) | null = null;
  let deleteGateStarted = false;
  let blockNextDelete = false;

  const createDriver = () => {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args) => {
        calls.push([...args]);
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
        if (args[0] === 'commit') {
          localImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (!localImages.has(args[2]!)) throw new Error('missing');
          return JSON.stringify([{ size: 1024 }]);
        }
        if (args[0] === 'stop') {
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = false;
          return '';
        }
        if (args[0] === 'start') {
          const name = args[args.length - 1]!;
          const entry = containers.get(name);
          if (entry) entry.running = true;
          return '';
        }
        if (args[0] === 'run') {
          const name = args[args.indexOf('--name') + 1]!;
          const image = args[args.length - 1]!;
          containers.set(name, { running: true, image });
          return '';
        }
        if (args[0] === 'delete') {
          const name = args[args.length - 1]!;
          if (blockNextDelete) {
            blockNextDelete = false;
            deleteGateStarted = true;
            await new Promise<void>((resolve) => {
              releaseDeleteGate = resolve;
            });
          }
          containers.delete(name);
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
    const vm1 = createDriver();
    ensureSpaceSubdirs(vm1.workspaceDir);
    mkdirSync(vm1.userStateDir, { recursive: true });
    writeFileSync(join(vm1.userStateDir, 's.txt'), 'snap1-state', 'utf8');
    writeFileSync(join(vm1.workspaceDir, 'w.txt'), 'snap1-work', 'utf8');
    const snap1 = await vm1.createSnapshot({ name: 'Snap 1', includeWorkspace: true });

    writeFileSync(join(vm1.userStateDir, 's.txt'), 'snap2-state', 'utf8');
    writeFileSync(join(vm1.workspaceDir, 'w.txt'), 'snap2-work', 'utf8');
    const snap2 = await vm1.createSnapshot({ name: 'Snap 2', includeWorkspace: true });

    // Restore snap1 with retired-slot deletion blocked to verify restoreSnapshot returns VmStatus immediately
    calls.length = 0;
    blockNextDelete = true;
    const restored1 = await vm1.restoreSnapshot(snap1.id);
    assert.equal(restored1.vmRunning, true);
    assert.equal(restored1.waylandReady, true);
    const slot1 = vm1.getActiveContainerName();
    assert.ok(slot1.startsWith('hi0-computer-slot-'), `expected slot name, got ${slot1}`);
    assert.equal(existsSync(slotPointerFile), true, 'slot pointer must be persisted synchronously');
    if (process.platform !== 'win32') {
      assert.equal(statSync(slotPointerFile).mode & 0o777, 0o600);
    }
    assert.equal(
      (JSON.parse(readFileSync(slotPointerFile, 'utf8')) as { containerName: string }).containerName,
      slot1,
    );
    // Retired slot is still present until background cleanup finishes
    assert.equal(containers.has('hi0-computer'), true);
    assert.equal(calls.some((c) => c[0] === 'commit'), false);

    // Release deferred deletion and flush background cleanups
    if (!deleteGateStarted) {
      await new Promise((r) => setTimeout(r, 10));
    }
    (releaseDeleteGate as (() => void) | null)?.();
    await vm1.flushBackgroundCleanups();
    assert.equal(containers.has('hi0-computer'), false, 'retired slot must be deleted in background');
    const leftoverBackups = readdirSync(dir).filter((name) =>
      name.startsWith('.hi0-restore-backup-'),
    );
    assert.deepEqual(leftoverBackups, [], 'background cleanup must delete .hi0-restore-backup-* dirs');

    // Hub restart loads persisted active slot and routes exec / commit / pause / resume through it
    const vm2 = createDriver();
    assert.equal(vm2.getActiveContainerName(), slot1);
    const spawnSpec = vm2.buildGuestRootSpawnSpec(['echo', 'hi']);
    assert.ok(spawnSpec.args.includes(slot1));

    calls.length = 0;
    await vm2.pause();
    assert.ok(calls.some((c) => c[0] === 'stop' && c.includes(slot1)));
    calls.length = 0;
    await vm2.resume();
    assert.ok(calls.some((c) => c[0] === 'start' && c.includes(slot1)));

    // Back-to-back restore uses a distinct unique slot name and retires slot1
    calls.length = 0;
    await vm2.restoreSnapshot(snap2.id);
    const slot2 = vm2.getActiveContainerName();
    assert.ok(slot2.startsWith('hi0-computer-slot-'));
    assert.notEqual(slot2, slot1);
    await vm2.flushBackgroundCleanups();
    assert.equal(containers.has(slot1), false);
    assert.equal(containers.has(slot2), true);

    // reset() removes active slot and resets pointer back to vmName
    await vm2.reset();
    assert.equal(vm2.getActiveContainerName(), vm2.vmName);
    assert.equal(existsSync(slotPointerFile), false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BaseHttpGuestVmDriver: restoreSnapshot stages userStateDir and workspaceDir concurrently and rolls back succeeded stage on partial failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-parallel-stage-'));
  const launcher = await startFakeGuestLauncher(() => true);
  const localImages = new Set<string>(['hi0-runtime:v1']);
  const containers = new Map<string, { running: boolean; image: string }>([
    ['hi0-computer', { running: true, image: 'hi0-runtime:v1' }],
  ]);

  try {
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
        if (args[0] === 'commit') {
          localImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (!localImages.has(args[2]!)) throw new Error('missing');
          return JSON.stringify([{ size: 1024 }]);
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

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":1}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'file.txt'), 'snap-v1', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Parallel Stage', includeWorkspace: true });

    // Mutate live directories
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'file.txt'), 'live-v2', 'utf8');

    // Verify userStateDir and workspaceDir staging run concurrently (maxInFlight === 2)
    // and that a failure in workspaceDir rolls back the already-succeeded userStateDir stage.
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseBarrier!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const vmInternal = vm as unknown as {
      stageDirectoryRestore: (
        src: string,
        dest: string,
      ) => ReturnType<typeof restoreDirectoryTreeStaged>;
    };
    const origStage = vmInternal.stageDirectoryRestore.bind(vm);
    vmInternal.stageDirectoryRestore = async (src, dest) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (inFlight === 2) {
        releaseBarrier();
      }
      await bothStarted;
      try {
        if (dest === vm.workspaceDir) {
          throw new Error('simulated workspace staging failure');
        }
        return await origStage(src, dest);
      } finally {
        inFlight -= 1;
      }
    };

    await assert.rejects(
      () => vm.restoreSnapshot(snap.id),
      /simulated workspace staging failure/,
    );
    assert.equal(
      maxInFlight,
      2,
      'userStateDir and workspaceDir staging must run concurrently',
    );
    assert.equal(
      readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'),
      '{"v":2}',
      'userStateDir must roll back when concurrent workspaceDir staging fails',
    );
    assert.equal(
      readFileSync(join(vm.workspaceDir, 'file.txt'), 'utf8'),
      'live-v2',
      'workspaceDir must remain intact after failed staging',
    );
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: startup reconciliation and orphan sweep prune stopped slot containers and stale restore dirs, and fall back on missing slot pointer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-orphan-slots-'));
  const slotPointerFile = join(dir, '.active-container-slot.json');
  const launcher = await startFakeGuestLauncher(() => true);
  const containers = new Map<string, { running: boolean }>([
    ['hi0-computer', { running: false }],
    ['hi0-computer-slot-stale-1', { running: false }],
    ['hi0-computer-slot-stale-2', { running: false }],
    ['hi0-computer-slot-running-other', { running: true }],
  ]);
  const deletedContainers: string[] = [];

  try {
    // Seed a stale slot pointer referencing a missing crashed slot, plus stale restore backup/stage dirs
    writeFileSync(
      slotPointerFile,
      JSON.stringify({
        version: 1,
        runtime: 'apple-container',
        vmName: 'hi0-computer',
        containerName: 'hi0-computer-slot-crashed-missing',
      }),
      'utf8',
    );
    const staleBackupDir = join(dir, '.hi0-restore-backup-12345-deadbeef');
    const staleStageDir = join(dir, '.hi0-restore-stage-12345-cafebabe');
    mkdirSync(staleBackupDir, { recursive: true });
    mkdirSync(staleStageDir, { recursive: true });
    writeFileSync(join(staleBackupDir, 'old.txt'), 'old', 'utf8');

    let releaseDeleteGate: (() => void) | null = null;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDeleteGate = resolve;
    });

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
          if (releaseDeleteGate) await deleteGate;
          const name = args[args.length - 1]!;
          deletedContainers.push(name);
          containers.delete(name);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'ls') {
          return 'NAME TAG DIGEST\nhi0-runtime v1 sha256:base\n';
        }
        return '';
      },
    });
    // Persist matching config fingerprint so ensureRunning starts hi0-computer in place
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

    await vm.ensureRunning();
    assert.equal(
      vm.getActiveContainerName(),
      'hi0-computer',
      'startup reconciliation must fall back to base vmName when pointer slot is missing',
    );
    assert.equal(existsSync(slotPointerFile), false);
    assert.deepEqual(
      deletedContainers,
      [],
      'ensureRunning() must resolve before background orphan container deletion finishes',
    );
    (releaseDeleteGate as (() => void) | null)?.();
    releaseDeleteGate = null;
    await vm.flushBackgroundCleanups();
    assert.deepEqual(
      deletedContainers.sort(),
      ['hi0-computer-slot-stale-1', 'hi0-computer-slot-stale-2'],
      'startup must prune stopped orphan slot containers without deleting running containers',
    );
    assert.equal(containers.has('hi0-computer-slot-running-other'), true);
    assert.equal(existsSync(staleBackupDir), false, 'startup must prune stale .hi0-restore-backup-* dirs');
    assert.equal(existsSync(staleStageDir), false, 'startup must prune stale .hi0-restore-stage-* dirs');

    // Also verify pruneOrphanSnapshotImages() sweeps newly created stopped orphan slots & restore dirs
    containers.set('hi0-computer-slot-stale-3', { running: false });
    const staleBackupDir2 = join(dir, '.hi0-restore-backup-99999-abcdef01');
    mkdirSync(staleBackupDir2, { recursive: true });
    deletedContainers.length = 0;

    await vm.pruneOrphanSnapshotImages();
    assert.deepEqual(deletedContainers, ['hi0-computer-slot-stale-3']);
    assert.equal(existsSync(staleBackupDir2), false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.restoreSnapshot returns immediately after guest readiness while retiring previous distro asynchronously', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-snap-async-retire-'));
  let guestHealthy = true;
  let running = true;
  let unregisterFinished = false;
  let releaseUnregister!: () => void;
  const unregisterGate = new Promise<void>((resolve) => {
    releaseUnregister = resolve;
  });
  let unregisterEntered!: () => void;
  const unregisterStarted = new Promise<void>((resolve) => {
    unregisterEntered = resolve;
  });
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args) => {
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: running ? `${driver.distroName}\n` : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--terminate') {
          if (args[1] === driver.distroName) {
            running = false;
            guestHealthy = false;
          }
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          unregisterEntered();
          await unregisterGate;
          unregisterFinished = true;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--export') {
          writeFileSync(args[2]!, 'fake-wsl-distro-tar', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'restored-vhdx', 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        running = true;
        guestHealthy = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 54323,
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

    mkdirSync(driver.wslInstallDir, { recursive: true });
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'original-vhdx', 'utf8');
    const originalDistro = driver.distroName;
    const originalDir = driver.wslInstallDir;

    const snap = await driver.createSnapshot({ name: 'Async Commit Baseline' });

    // Restore must resolve immediately after guest readiness even while --unregister is blocked
    const restored = await driver.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    assert.notEqual(driver.distroName, originalDistro);
    assert.equal(unregisterFinished, false, 'restoreSnapshot commit must not block on old distro unregistration');

    await unregisterStarted;
    releaseUnregister();
    await driver.waitForPendingRetirement();

    assert.equal(unregisterFinished, true);
    assert.equal(existsSync(originalDir), false, 'previous distro directory must be removed asynchronously');
    assert.equal(existsSync(driver.wslInstallDir), true, 'restored distro directory must remain intact');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
