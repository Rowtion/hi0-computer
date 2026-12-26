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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
    assert.equal(readlinkSync(binSymlinkPath), '../pkg/cli.js');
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

test('AppleContainerVmDriver: post-restore guest readiness timeout and container run failure roll back VM and host dirs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-tx-rollback-'));
  let guestHealthy = true;
  let containerRunning = true;
  let failNextRunImage: string | null = null;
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
        if (args[0] === 'stop' || args[0] === 'delete') {
          containerRunning = false;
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
        if (args[0] === 'run') {
          const image = args[args.length - 1]!;
          if (failNextRunImage && image === failNextRunImage) {
            throw new Error('apple container run failed');
          }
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

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v1-snapshot', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":1}', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Apple Baseline', includeWorkspace: true });

    // Mutate live host directories after snapshot
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":2}', 'utf8');

    // Case 1: container run fails -> recreates previous VM from hi0-rollback:<token>, deletes temp tag, rolls back host dirs
    calls.length = 0;
    failNextRunImage = `hi0-snapshot:${snap.id.toLowerCase()}`;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    failNextRunImage = null;

    const rollbackCommit1 = calls.find(
      (c) => c[0] === 'commit' && c[2]?.startsWith('hi0-rollback:'),
    );
    assert.ok(rollbackCommit1, 'restore must commit active container to hi0-rollback:<token>');
    const rollbackTag1 = rollbackCommit1[2]!;
    assert.ok(
      calls.some((c) => c[0] === 'run' && c[c.length - 1] === rollbackTag1),
      'run failure must recreate previous VM from hi0-rollback:<token>',
    );
    assert.ok(
      calls.some((c) => c[0] === 'image' && c[1] === 'rm' && c.includes(rollbackTag1)),
      'temporary rollback tag must be deleted after rollback',
    );
    assert.equal(committedImages.has(rollbackTag1), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 2: waitForGuestReadyUnlocked rejects -> rolls back runtime via hi0-rollback:<token> and preserves host dirs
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

    const rollbackCommit2 = calls.find(
      (c) => c[0] === 'commit' && c[2]?.startsWith('hi0-rollback:'),
    );
    assert.ok(rollbackCommit2);
    const rollbackTag2 = rollbackCommit2[2]!;
    assert.ok(
      calls.some((c) => c[0] === 'run' && c[c.length - 1] === rollbackTag2),
      'readiness timeout must recreate previous VM from hi0-rollback:<token>',
    );
    assert.equal(committedImages.has(rollbackTag2), false);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 3: waitForGuestReadyUnlocked resolves with waylandReady:false (non-throwing 30s timeout return) -> throws SNAPSHOT_RESTORE_UNHEALTHY and rolls back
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
    assert.ok(calls.some((c) => c[0] === 'run' && c[c.length - 1]?.startsWith('hi0-rollback:')));
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');

    // Case 4: when previous container was stopped (wasRunning=false), rollback removes hi0-rollback:<token> without starting it
    containerRunning = false;
    calls.length = 0;
    failNextRunImage = `hi0-snapshot:${snap.id.toLowerCase()}`;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    failNextRunImage = null;
    assert.equal(
      calls.some((c) => c[0] === 'run' && c[c.length - 1]?.startsWith('hi0-rollback:')),
      false,
      'rollback must not boot rollback container when VM was previously stopped',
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
      assert.equal(readlinkSync(join(destDir, 'rel-link')), './a.txt');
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

function hasRestoreBackupDir(targetDir: string): boolean {
  const parent = dirname(targetDir);
  if (!existsSync(parent)) return false;
  return readdirSync(parent).some((entry) => entry.startsWith('.hi0-restore-backup-'));
}

function readOptionalText(filePath: string): string | null {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
}

test('AppleContainerVmDriver: two-phase restore enforces stop-before-swap, stop-failed-before-rollback, rollback-before-restart, abortBeforeStart, and untouched state on missing image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-two-phase-'));
  let containerRunning = true;
  let failNextRunImage: string | null = null;
  const committedImages = new Set<string>();
  const timeline: Array<{
    event: string;
    work: string | null;
    state: string | null;
    hasBackup: boolean;
  }> = [];
  const launcher = await startFakeGuestLauncher(() => true);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execContainer: async (args): Promise<string> => {
        const record = (label: string) => {
          timeline.push({
            event: label,
            work: readOptionalText(join(vm.workspaceDir, 'work.txt')),
            state: readOptionalText(join(vm.userStateDir, 'state.json')),
            hasBackup:
              hasRestoreBackupDir(vm.workspaceDir) || hasRestoreBackupDir(vm.userStateDir),
          });
        };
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
          record('cli:stop');
          containerRunning = false;
          return '';
        }
        if (args[0] === 'delete') {
          record('cli:delete');
          containerRunning = false;
          return '';
        }
        if (args[0] === 'commit') {
          record(`cli:commit:${args[2]}`);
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
          const ref = args[args.length - 1]!;
          record(`cli:image-rm:${ref}`);
          committedImages.delete(ref);
          return '';
        }
        if (args[0] === 'run') {
          const image = args[args.length - 1]!;
          record(`cli:run:${image}`);
          if (failNextRunImage && image === failNextRunImage) {
            throw new Error('apple container run failed');
          }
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

    const origEnsureHostDirs = (
      vm as unknown as { ensureHostDirs: () => void }
    ).ensureHostDirs.bind(vm);
    let failNextEnsureHostDirs = false;
    (vm as unknown as { ensureHostDirs: () => void }).ensureHostDirs = () => {
      timeline.push({
        event: 'host:ensureHostDirs',
        work: readOptionalText(join(vm.workspaceDir, 'work.txt')),
        state: readOptionalText(join(vm.userStateDir, 'state.json')),
        hasBackup: hasRestoreBackupDir(vm.workspaceDir) || hasRestoreBackupDir(vm.userStateDir),
      });
      if (failNextEnsureHostDirs) {
        failNextEnsureHostDirs = false;
        throw new Error('host dir setup failed');
      }
      origEnsureHostDirs();
    };

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v1-snapshot', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":1}', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Apple Two-Phase', includeWorkspace: true });
    const snapRef = `hi0-snapshot:${snap.id.toLowerCase()}`;

    // Case 1: Successful restore stops active VM BEFORE host directories are swapped
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":2}', 'utf8');
    timeline.length = 0;

    await vm.restoreSnapshot(snap.id);

    const commitIdx = timeline.findIndex((e) => e.event.startsWith('cli:commit:hi0-rollback:'));
    const stopIdx = timeline.findIndex((e) => e.event === 'cli:stop');
    const deleteIdx = timeline.findIndex((e) => e.event === 'cli:delete');
    const hostSwapIdx = timeline.findIndex((e) => e.event === 'host:ensureHostDirs');
    const runSnapIdx = timeline.findIndex((e) => e.event === `cli:run:${snapRef}`);
    const rmRollbackIdx = timeline.findIndex((e) =>
      e.event.startsWith('cli:image-rm:hi0-rollback:'),
    );

    assert.ok(
      commitIdx >= 0 &&
        stopIdx > commitIdx &&
        deleteIdx > stopIdx &&
        hostSwapIdx > deleteIdx &&
        runSnapIdx > hostSwapIdx &&
        rmRollbackIdx > runSnapIdx,
      `Expected commit < stop < delete < hostSwap < runSnap < rmRollback, got: ${JSON.stringify(timeline)}`,
    );
    assert.equal(timeline[commitIdx]?.work, 'v2-live');
    assert.equal(timeline[commitIdx]?.hasBackup, false);
    assert.equal(timeline[stopIdx]?.work, 'v2-live');
    assert.equal(timeline[stopIdx]?.state, '{"v":2}');
    assert.equal(timeline[stopIdx]?.hasBackup, false);
    assert.equal(timeline[hostSwapIdx]?.work, 'v1-snapshot');
    assert.equal(timeline[hostSwapIdx]?.state, '{"v":1}');
    assert.equal(timeline[hostSwapIdx]?.hasBackup, true);
    assert.equal(timeline[runSnapIdx]?.work, 'v1-snapshot');
    assert.equal(timeline[runSnapIdx]?.state, '{"v":1}');

    // Case 2: Container run failure stops failed restored VM BEFORE host rollback, and restarts previous VM ONLY AFTER host rollback
    writeFileSync(join(vm.workspaceDir, 'work.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'state.json'), '{"v":2}', 'utf8');
    timeline.length = 0;
    failNextRunImage = snapRef;

    await assert.rejects(() => vm.restoreSnapshot(snap.id), /apple container run failed/);
    failNextRunImage = null;

    const runFailIdx = timeline.findIndex((e) => e.event === `cli:run:${snapRef}`);
    const stopFailedIdx = timeline.findIndex((e, i) => i > runFailIdx && e.event === 'cli:stop');
    const restartPrevIdx = timeline.findIndex((e) => e.event.startsWith('cli:run:hi0-rollback:'));
    assert.ok(
      runFailIdx >= 0 && stopFailedIdx > runFailIdx && restartPrevIdx > stopFailedIdx,
      `Expected runFail < stopFailed < restartPrev, got: ${JSON.stringify(timeline)}`,
    );
    // During stopFailedRestored, host dirs must STILL hold the failed snapshot (not rolled back yet)
    assert.equal(timeline[stopFailedIdx]?.work, 'v1-snapshot');
    assert.equal(timeline[stopFailedIdx]?.state, '{"v":1}');
    assert.equal(timeline[stopFailedIdx]?.hasBackup, true);
    // During restorePrevious, host dirs must ALREADY be restored back to live state
    assert.equal(timeline[restartPrevIdx]?.work, 'v2-live');
    assert.equal(timeline[restartPrevIdx]?.state, '{"v":2}');
    assert.equal(timeline[restartPrevIdx]?.hasBackup, false);

    // Case 3: waitForGuestReadyUnlocked failure stops failed restored VM BEFORE host rollback, and restarts previous VM ONLY AFTER host rollback
    timeline.length = 0;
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

    const readyRunIdx = timeline.findIndex((e) => e.event === `cli:run:${snapRef}`);
    const readyStopFailedIdx = timeline.findIndex(
      (e, i) => i > readyRunIdx && e.event === 'cli:stop',
    );
    const readyRestartPrevIdx = timeline.findIndex((e) =>
      e.event.startsWith('cli:run:hi0-rollback:'),
    );
    assert.ok(readyRunIdx >= 0 && readyStopFailedIdx > readyRunIdx && readyRestartPrevIdx > readyStopFailedIdx);
    assert.equal(timeline[readyStopFailedIdx]?.work, 'v1-snapshot');
    assert.equal(timeline[readyStopFailedIdx]?.state, '{"v":1}');
    assert.equal(timeline[readyStopFailedIdx]?.hasBackup, true);
    assert.equal(timeline[readyRestartPrevIdx]?.work, 'v2-live');
    assert.equal(timeline[readyRestartPrevIdx]?.state, '{"v":2}');
    assert.equal(timeline[readyRestartPrevIdx]?.hasBackup, false);

    // Case 4: Host swap / ensureHostDirs failure before startRestored rolls back host dirs BEFORE abortBeforeStart restarts previous VM
    timeline.length = 0;
    failNextEnsureHostDirs = true;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /host dir setup failed/);
    assert.equal(
      timeline.some((e) => e.event === `cli:run:${snapRef}`),
      false,
      'startRestored must not run when host dir setup fails',
    );
    const abortRestartIdx = timeline.findIndex((e) => e.event.startsWith('cli:run:hi0-rollback:'));
    assert.ok(abortRestartIdx >= 0, 'abortBeforeStart must restart previous VM');
    assert.equal(timeline[abortRestartIdx]?.work, 'v2-live');
    assert.equal(timeline[abortRestartIdx]?.state, '{"v":2}');
    assert.equal(timeline[abortRestartIdx]?.hasBackup, false);

    // Case 5: Missing checkpoint image fails during prepare without touching host dirs or stopping running VM
    committedImages.delete(snapRef);
    timeline.length = 0;
    await assert.rejects(
      () => vm.restoreSnapshot(snap.id),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_IMAGE_MISSING',
    );
    assert.equal(timeline.length, 0, 'missing image must not stop VM, commit rollback, or touch host dirs');
    assert.equal(containerRunning, true);
    assert.equal(readFileSync(join(vm.workspaceDir, 'work.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'state.json'), 'utf8'), '{"v":2}');
    assert.equal(hasRestoreBackupDir(vm.workspaceDir), false);
    assert.equal(hasRestoreBackupDir(vm.userStateDir), false);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: two-phase restore enforces stop-before-swap, stop-failed-before-rollback, rollback-before-restart, stopped-VM rollback, and untouched state on missing image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-two-phase-'));
  let containerRunning = true;
  let failNextRunImage: string | null = null;
  const committedImages = new Set<string>();
  const timeline: Array<{
    event: string;
    doc: string | null;
    prefs: string | null;
    hasBackup: boolean;
  }> = [];
  const launcher = await startFakeGuestLauncher(() => true);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        const record = (label: string) => {
          timeline.push({
            event: label,
            doc: readOptionalText(join(vm.workspaceDir, 'doc.txt')),
            prefs: readOptionalText(join(vm.userStateDir, 'prefs.txt')),
            hasBackup:
              hasRestoreBackupDir(vm.workspaceDir) || hasRestoreBackupDir(vm.userStateDir),
          });
        };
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
          record('cli:stop');
          containerRunning = false;
          return '';
        }
        if (args[0] === 'rename') {
          record(`cli:rename:${args[1]}->${args[2]}`);
          return '';
        }
        if (args[0] === 'rm') {
          record(`cli:rm:${args[args.length - 1]}`);
          return '';
        }
        if (args[0] === 'start') {
          record(`cli:start:${args[1]}`);
          containerRunning = true;
          return '';
        }
        if (args[0] === 'run') {
          const image = args[args.length - 1]!;
          record(`cli:run:${image}`);
          if (failNextRunImage && image === failNextRunImage) {
            throw new Error('docker run failed');
          }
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

    const origEnsureHostDirs = (
      vm as unknown as { ensureHostDirs: () => void }
    ).ensureHostDirs.bind(vm);
    (vm as unknown as { ensureHostDirs: () => void }).ensureHostDirs = () => {
      timeline.push({
        event: 'host:ensureHostDirs',
        doc: readOptionalText(join(vm.workspaceDir, 'doc.txt')),
        prefs: readOptionalText(join(vm.userStateDir, 'prefs.txt')),
        hasBackup: hasRestoreBackupDir(vm.workspaceDir) || hasRestoreBackupDir(vm.userStateDir),
      });
      origEnsureHostDirs();
    };

    ensureSpaceSubdirs(vm.workspaceDir);
    mkdirSync(vm.userStateDir, { recursive: true });
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'v1-snap', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.txt'), 'prefs-v1', 'utf8');

    const snap = await vm.createSnapshot({ name: 'Docker Two-Phase', includeWorkspace: true });

    // Case 1: Successful restore stops and renames active container BEFORE host directories swap
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.txt'), 'prefs-v2', 'utf8');
    timeline.length = 0;

    await vm.restoreSnapshot(snap.id);

    const stopIdx = timeline.findIndex((e) => e.event === 'cli:stop');
    const renameToRollbackIdx = timeline.findIndex((e) =>
      e.event.startsWith(`cli:rename:${vm.vmName}->${vm.vmName}-rollback-`),
    );
    const hostSwapIdx = timeline.findIndex((e) => e.event === 'host:ensureHostDirs');
    const runSnapIdx = timeline.findIndex((e) => e.event === `cli:run:${snap.artifactRef}`);
    assert.ok(
      stopIdx >= 0 &&
        renameToRollbackIdx > stopIdx &&
        hostSwapIdx > renameToRollbackIdx &&
        runSnapIdx > hostSwapIdx,
      `Expected stop < rename < hostSwap < run, got: ${JSON.stringify(timeline)}`,
    );
    assert.equal(timeline[stopIdx]?.doc, 'v2-live');
    assert.equal(timeline[stopIdx]?.prefs, 'prefs-v2');
    assert.equal(timeline[stopIdx]?.hasBackup, false);
    assert.equal(timeline[renameToRollbackIdx]?.doc, 'v2-live');
    assert.equal(timeline[renameToRollbackIdx]?.hasBackup, false);
    assert.equal(timeline[hostSwapIdx]?.doc, 'v1-snap');
    assert.equal(timeline[hostSwapIdx]?.prefs, 'prefs-v1');
    assert.equal(timeline[runSnapIdx]?.doc, 'v1-snap');

    // Case 2: docker run failure removes failed container BEFORE host rollback, and renames/restarts previous container ONLY AFTER host rollback
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'v2-live', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.txt'), 'prefs-v2', 'utf8');
    timeline.length = 0;
    failNextRunImage = snap.artifactRef;

    await assert.rejects(() => vm.restoreSnapshot(snap.id), /docker run failed/);
    failNextRunImage = null;

    const rmFailedIdx = timeline.findIndex((e) => e.event === `cli:rm:${vm.vmName}`);
    const renameBackIdx = timeline.findIndex((e) =>
      e.event.endsWith(`->${vm.vmName}`),
    );
    const startPrevIdx = timeline.findIndex((e) => e.event === `cli:start:${vm.vmName}`);
    assert.ok(rmFailedIdx >= 0 && renameBackIdx > rmFailedIdx && startPrevIdx > renameBackIdx);
    assert.equal(timeline[rmFailedIdx]?.doc, 'v1-snap');
    assert.equal(timeline[rmFailedIdx]?.prefs, 'prefs-v1');
    assert.equal(timeline[rmFailedIdx]?.hasBackup, true);
    assert.equal(timeline[renameBackIdx]?.doc, 'v2-live');
    assert.equal(timeline[renameBackIdx]?.hasBackup, false);
    assert.equal(timeline[startPrevIdx]?.doc, 'v2-live');
    assert.equal(timeline[startPrevIdx]?.prefs, 'prefs-v2');
    assert.equal(timeline[startPrevIdx]?.hasBackup, false);

    // Case 3: waitForGuestReadyUnlocked failure follows identical reverse mount order
    timeline.length = 0;
    const origWaitReady = (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked.bind(vm);
    (
      vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('Docker readiness timed out');
    };
    try {
      await assert.rejects(() => vm.restoreSnapshot(snap.id), /Docker readiness timed out/);
    } finally {
      (
        vm as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }
    const readyRmIdx = timeline.findIndex((e) => e.event === `cli:rm:${vm.vmName}`);
    const readyStartIdx = timeline.findIndex((e) => e.event === `cli:start:${vm.vmName}`);
    assert.ok(readyRmIdx >= 0 && readyStartIdx > readyRmIdx);
    assert.equal(timeline[readyRmIdx]?.doc, 'v1-snap');
    assert.equal(timeline[readyRmIdx]?.hasBackup, true);
    assert.equal(timeline[readyStartIdx]?.doc, 'v2-live');
    assert.equal(timeline[readyStartIdx]?.hasBackup, false);

    // Case 4: When previous container was stopped (wasRunning=false), rollback restores host dirs without starting container
    containerRunning = false;
    timeline.length = 0;
    failNextRunImage = snap.artifactRef;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /docker run failed/);
    failNextRunImage = null;
    assert.equal(
      timeline.some((e) => e.event.startsWith('cli:start:')),
      false,
      'rollback must not start previous container when wasRunning=false',
    );
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.txt'), 'utf8'), 'prefs-v2');

    // Case 5: Missing checkpoint image leaves running container and host dirs untouched
    containerRunning = true;
    committedImages.delete(snap.artifactRef);
    timeline.length = 0;
    await assert.rejects(
      () => vm.restoreSnapshot(snap.id),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_IMAGE_MISSING',
    );
    assert.equal(timeline.length, 0);
    assert.equal(containerRunning, true);
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'v2-live');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.txt'), 'utf8'), 'prefs-v2');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: two-phase restore enforces terminate-before-swap, stop-failed-before-rollback, rollback-before-restart, stopped-VM rollback, and untouched state on missing archive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-two-phase-'));
  let runningDistro: string | null = null;
  let guestHealthy = true;
  let failNextSpawnDistro: string | null = null;
  const timeline: Array<{
    event: string;
    file: string | null;
    state: string | null;
    hasBackup: boolean;
  }> = [];
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args) => {
        const record = (label: string) => {
          timeline.push({
            event: label,
            file: readOptionalText(join(driver.workspaceDir, 'file.txt')),
            state: readOptionalText(join(driver.userStateDir, 'state.txt')),
            hasBackup:
              hasRestoreBackupDir(driver.workspaceDir) || hasRestoreBackupDir(driver.userStateDir),
          });
        };
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: runningDistro ? `${runningDistro}\n` : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--terminate') {
          record(`wsl:terminate:${args[1]}`);
          if (runningDistro === args[1]) {
            runningDistro = null;
            guestHealthy = false;
          }
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          record(`wsl:unregister:${args[1]}`);
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--export') {
          writeFileSync(args[2]!, 'fake-wsl-tar', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          record(`wsl:import:${args[1]}`);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'restored-vhdx', 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_bin, args) => {
        const dIdx = args.indexOf('-d');
        const distro = dIdx >= 0 ? (args[dIdx + 1] ?? '') : '';
        timeline.push({
          event: `wsl:spawn:${distro}`,
          file: readOptionalText(join(driver.workspaceDir, 'file.txt')),
          state: readOptionalText(join(driver.userStateDir, 'state.txt')),
          hasBackup:
            hasRestoreBackupDir(driver.workspaceDir) || hasRestoreBackupDir(driver.userStateDir),
        });
        if (failNextSpawnDistro && distro !== failNextSpawnDistro) {
          throw new Error('wsl spawn failed');
        }
        runningDistro = distro;
        guestHealthy = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 54329,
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

    const origEnsureHostDirs = (
      driver as unknown as { ensureHostDirs: () => void }
    ).ensureHostDirs.bind(driver);
    (driver as unknown as { ensureHostDirs: () => void }).ensureHostDirs = () => {
      timeline.push({
        event: 'host:ensureHostDirs',
        file: readOptionalText(join(driver.workspaceDir, 'file.txt')),
        state: readOptionalText(join(driver.userStateDir, 'state.txt')),
        hasBackup:
          hasRestoreBackupDir(driver.workspaceDir) || hasRestoreBackupDir(driver.userStateDir),
      });
      origEnsureHostDirs();
    };

    mkdirSync(driver.wslInstallDir, { recursive: true });
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'original-vhdx', 'utf8');
    ensureSpaceSubdirs(driver.workspaceDir);
    mkdirSync(driver.userStateDir, { recursive: true });
    writeFileSync(join(driver.workspaceDir, 'file.txt'), 'wsl-v1', 'utf8');
    writeFileSync(join(driver.userStateDir, 'state.txt'), 'wsl-state-v1', 'utf8');

    const originalDistro = driver.distroName;
    runningDistro = originalDistro;

    const snap = await driver.createSnapshot({ name: 'WSL Two-Phase', includeWorkspace: true });

    // Case 1: waitForGuestReadyUnlocked failure enforces terminate-before-swap, stopFailed-before-rollback, rollback-before-restart
    writeFileSync(join(driver.workspaceDir, 'file.txt'), 'wsl-v2-live', 'utf8');
    writeFileSync(join(driver.userStateDir, 'state.txt'), 'wsl-state-v2-live', 'utf8');
    timeline.length = 0;

    const origWaitReady = (
      driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked.bind(driver);
    (
      driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
    ).waitForGuestReadyUnlocked = async () => {
      throw new Error('WSL readiness timed out');
    };
    try {
      await assert.rejects(() => driver.restoreSnapshot(snap.id), /WSL readiness timed out/);
    } finally {
      (
        driver as unknown as { waitForGuestReadyUnlocked: () => Promise<unknown> }
      ).waitForGuestReadyUnlocked = origWaitReady;
    }

    const terminatePrevIdx = timeline.findIndex(
      (e) => e.event === `wsl:terminate:${originalDistro}`,
    );
    const hostSwapIdx = timeline.findIndex((e) => e.event === 'host:ensureHostDirs');
    const spawnStagedIdx = timeline.findIndex(
      (e) => e.event.startsWith('wsl:spawn:') && e.event !== `wsl:spawn:${originalDistro}`,
    );
    const unregisterStagedIdx = timeline.findIndex(
      (e) =>
        e.event.startsWith('wsl:unregister:') && e.event !== `wsl:unregister:${originalDistro}`,
    );
    const respawnPrevIdx = timeline.findIndex((e) => e.event === `wsl:spawn:${originalDistro}`);

    assert.ok(
      terminatePrevIdx >= 0 &&
        hostSwapIdx > terminatePrevIdx &&
        spawnStagedIdx > hostSwapIdx &&
        unregisterStagedIdx > spawnStagedIdx &&
        respawnPrevIdx > unregisterStagedIdx,
      `Expected terminatePrev < hostSwap < spawnStaged < unregisterStaged < respawnPrev, got: ${JSON.stringify(timeline)}`,
    );
    // Active distro terminated BEFORE host directories swapped
    assert.equal(timeline[terminatePrevIdx]?.file, 'wsl-v2-live');
    assert.equal(timeline[terminatePrevIdx]?.state, 'wsl-state-v2-live');
    assert.equal(timeline[terminatePrevIdx]?.hasBackup, false);
    // Failed restored distro stopped & unregistered BEFORE host directories rolled back
    assert.equal(timeline[unregisterStagedIdx]?.file, 'wsl-v1');
    assert.equal(timeline[unregisterStagedIdx]?.state, 'wsl-state-v1');
    assert.equal(timeline[unregisterStagedIdx]?.hasBackup, true);
    // Previous distro restarted ONLY AFTER host directories finished rolling back
    assert.equal(timeline[respawnPrevIdx]?.file, 'wsl-v2-live');
    assert.equal(timeline[respawnPrevIdx]?.state, 'wsl-state-v2-live');
    assert.equal(timeline[respawnPrevIdx]?.hasBackup, false);
    assert.equal(driver.distroName, originalDistro);

    // Case 2: startRestored (spawnWsl) failure rolls back in strict reverse mount order
    timeline.length = 0;
    failNextSpawnDistro = originalDistro;
    await assert.rejects(() => driver.restoreSnapshot(snap.id), /wsl spawn failed/);
    failNextSpawnDistro = null;

    const spawnFailUnregIdx = timeline.findIndex(
      (e) =>
        e.event.startsWith('wsl:unregister:') && e.event !== `wsl:unregister:${originalDistro}`,
    );
    const spawnFailRespawnIdx = timeline.findIndex(
      (e) => e.event === `wsl:spawn:${originalDistro}`,
    );
    assert.ok(spawnFailUnregIdx >= 0 && spawnFailRespawnIdx > spawnFailUnregIdx);
    assert.equal(timeline[spawnFailUnregIdx]?.file, 'wsl-v1');
    assert.equal(timeline[spawnFailRespawnIdx]?.file, 'wsl-v2-live');
    assert.equal(timeline[spawnFailRespawnIdx]?.hasBackup, false);

    // Case 3: When previous distro was stopped (wasRunning=false), rollback restores host dirs without restarting distro
    runningDistro = null;
    guestHealthy = false;
    timeline.length = 0;
    failNextSpawnDistro = originalDistro;
    await assert.rejects(() => driver.restoreSnapshot(snap.id), /wsl spawn failed/);
    failNextSpawnDistro = null;
    assert.equal(
      timeline.some((e) => e.event === `wsl:spawn:${originalDistro}`),
      false,
      'rollback must not restart previous WSL distro when wasRunning=false',
    );
    assert.equal(readFileSync(join(driver.workspaceDir, 'file.txt'), 'utf8'), 'wsl-v2-live');
    assert.equal(readFileSync(join(driver.userStateDir, 'state.txt'), 'utf8'), 'wsl-state-v2-live');
    assert.equal(driver.distroName, originalDistro);

    // Case 4: Missing archive leaves running distro and host dirs untouched
    runningDistro = originalDistro;
    guestHealthy = true;
    const archivePath = join(dir, 'snapshots', snap.id, snap.artifactRef);
    rmSync(archivePath, { force: true });
    timeline.length = 0;
    await assert.rejects(
      () => driver.restoreSnapshot(snap.id),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_ARCHIVE_MISSING',
    );
    assert.equal(timeline.length, 0);
    assert.equal(runningDistro, originalDistro);
    assert.equal(readFileSync(join(driver.workspaceDir, 'file.txt'), 'utf8'), 'wsl-v2-live');
    assert.equal(readFileSync(join(driver.userStateDir, 'state.txt'), 'utf8'), 'wsl-state-v2-live');
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PreparedRuntimeSnapshotRestore: repeated rollback and commit calls are idempotent across Apple, Docker, and WSL drivers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-tx-idempotent-'));
  const launcher = await startFakeGuestLauncher(() => true);

  try {
    // 1. AppleContainerVmDriver idempotency
    const appleCalls: string[][] = [];
    const appleImages = new Set<string>(['hi0-snapshot:snap-1']);
    const appleVm = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'apple'),
      launcherPort: launcher.port,
      execContainer: async (args): Promise<string> => {
        appleCalls.push([...args]);
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([{ id: appleVm.vmName, status: 'running', configuration: {} }]);
        }
        if (args[0] === 'commit') {
          appleImages.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          if (appleImages.has(args[2]!)) return JSON.stringify([{ name: args[2], size: 1024 }]);
          throw new Error('not found');
        }
        if (args[0] === 'image' && args[1] === 'rm') {
          appleImages.delete(args[args.length - 1]!);
          return '';
        }
        return '';
      },
    });
    const applePrepared = await (
      appleVm as unknown as {
        prepareRuntimeSnapshotRestoreUnlocked: (
          manifest: unknown,
          snapshotDir: string,
        ) => Promise<{
          startRestored: () => Promise<void>;
          stopFailedRestored: () => Promise<void>;
          restorePrevious: () => Promise<void>;
          commit: () => Promise<void>;
          abortBeforeStart: () => Promise<void>;
        }>;
      }
    ).prepareRuntimeSnapshotRestoreUnlocked(
      {
        id: 'snap-1',
        name: 'Snap 1',
        runtime: 'apple-container',
        artifactType: 'oci-image',
        artifactRef: 'hi0-snapshot:snap-1',
        createdAt: Date.now(),
        includesWorkspace: false,
      },
      join(dir, 'apple', 'snapshots', 'snap-1'),
    );
    appleCalls.length = 0;
    await applePrepared.stopFailedRestored();
    await applePrepared.stopFailedRestored();
    assert.equal(appleCalls.filter((c) => c[0] === 'stop').length, 1);

    await applePrepared.restorePrevious();
    await applePrepared.restorePrevious();
    await applePrepared.commit();
    await applePrepared.abortBeforeStart();
    assert.equal(appleCalls.filter((c) => c[0] === 'run').length, 1);
    assert.equal(appleCalls.filter((c) => c[0] === 'image' && c[1] === 'rm').length, 1);

    // 2. DockerVmDriver idempotency
    const dockerCalls: string[][] = [];
    const dockerVm = new DockerVmDriver({
      baseDataDir: join(dir, 'docker'),
      launcherPort: launcher.port,
      execCli: async (args): Promise<string> => {
        dockerCalls.push([...args]);
        if (args[0] === 'info') return '27.0.0';
        if (args[0] === 'inspect') return JSON.stringify([{ State: { Running: true } }]);
        if (args[0] === 'image' && args[1] === 'inspect') return JSON.stringify([{ Id: 'sha256:1' }]);
        return '';
      },
    });
    const dockerPrepared = await (
      dockerVm as unknown as {
        prepareRuntimeSnapshotRestoreUnlocked: (
          manifest: unknown,
          snapshotDir: string,
        ) => Promise<{
          startRestored: () => Promise<void>;
          stopFailedRestored: () => Promise<void>;
          restorePrevious: () => Promise<void>;
          commit: () => Promise<void>;
          abortBeforeStart: () => Promise<void>;
        }>;
      }
    ).prepareRuntimeSnapshotRestoreUnlocked(
      {
        id: 'snap-2',
        name: 'Snap 2',
        runtime: 'docker',
        artifactType: 'oci-image',
        artifactRef: 'hi0-snapshot:snap-2',
        createdAt: Date.now(),
        includesWorkspace: false,
      },
      join(dir, 'docker', 'snapshots', 'snap-2'),
    );
    dockerCalls.length = 0;
    await dockerPrepared.stopFailedRestored();
    await dockerPrepared.stopFailedRestored();
    assert.equal(dockerCalls.filter((c) => c[0] === 'rm').length, 1);

    await dockerPrepared.restorePrevious();
    await dockerPrepared.restorePrevious();
    await dockerPrepared.commit();
    await dockerPrepared.abortBeforeStart();
    assert.equal(dockerCalls.filter((c) => c[0] === 'rename').length, 1);
    assert.equal(dockerCalls.filter((c) => c[0] === 'start').length, 1);

    // 3. WslVmDriver idempotency
    const wslCalls: string[][] = [];
    let wslSpawnCount = 0;
    let wslHealthy = true;
    const wslLauncher = await startFakeGuestLauncher(() => wslHealthy);
    const wslDir = join(dir, 'wsl');
    const wslSnapDir = join(wslDir, 'snapshots', 'snap-3');
    mkdirSync(wslSnapDir, { recursive: true });
    writeFileSync(join(wslSnapDir, 'rootfs.tar'), 'fake-tar', 'utf8');
    let wslRunning: string | null = null;
    try {
      const wslVm: WslVmDriver = new WslVmDriver({
        baseDataDir: wslDir,
        launcherPort: wslLauncher.port,
        execWsl: async (args) => {
          wslCalls.push([...args]);
          if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
          if (args[0] === '--list' && args[1] === '--running') {
            return { stdout: wslRunning ? `${wslRunning}\n` : '', stderr: '' };
          }
          if (args[0] === '--list' && args[1] === '--quiet') {
            return { stdout: `${wslVm.distroName}\n`, stderr: '' };
          }
          if (args[0] === '--terminate') {
            if (wslRunning === args[1]) {
              wslRunning = null;
              wslHealthy = false;
            }
          }
          if (args[0] === '--import') {
            mkdirSync(args[2]!, { recursive: true });
            writeFileSync(join(args[2]!, 'ext4.vhdx'), 'staged', 'utf8');
          }
          return { stdout: '', stderr: '' };
        },
        spawnWsl: (_bin, args) => {
          wslSpawnCount += 1;
          const dIdx = args.indexOf('-d');
          wslRunning = dIdx >= 0 ? (args[dIdx + 1] ?? null) : null;
          wslHealthy = true;
          const fakeProc = Object.assign(new EventEmitter(), {
            exitCode: null,
            pid: 54330,
            stderr: new EventEmitter(),
            kill: () => true,
          });
          return fakeProc as unknown as ReturnType<
            NonNullable<NonNullable<ConstructorParameters<typeof WslVmDriver>[0]>['spawnWsl']>
          >;
        },
      });
      wslRunning = wslVm.distroName;
      const wslPrepared = await (
        wslVm as unknown as {
          prepareRuntimeSnapshotRestoreUnlocked: (
            manifest: unknown,
            snapshotDir: string,
          ) => Promise<{
            startRestored: () => Promise<void>;
            stopFailedRestored: () => Promise<void>;
            restorePrevious: () => Promise<void>;
            commit: () => Promise<void>;
            abortBeforeStart: () => Promise<void>;
          }>;
        }
      ).prepareRuntimeSnapshotRestoreUnlocked(
        {
          id: 'snap-3',
          name: 'Snap 3',
          runtime: 'wsl',
          artifactType: 'wsl-tar',
          artifactRef: 'rootfs.tar',
          createdAt: Date.now(),
          includesWorkspace: false,
        },
        wslSnapDir,
      );
      wslCalls.length = 0;
      wslSpawnCount = 0;
      await wslPrepared.stopFailedRestored();
      await wslPrepared.stopFailedRestored();
      assert.equal(wslCalls.filter((c) => c[0] === '--unregister').length, 1);

      await wslPrepared.restorePrevious();
      await wslPrepared.restorePrevious();
      await wslPrepared.commit();
      await wslPrepared.abortBeforeStart();
      assert.equal(wslSpawnCount, 1);
    } finally {
      await wslLauncher.close();
    }
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

