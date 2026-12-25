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
          assert.ok(args[2]?.startsWith('hi0-snapshot:'), 'commit must tag hi0-snapshot:<id>');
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
    assert.ok(calls.some((c) => c[0] === 'commit' && c[1] === vm.vmName));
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
    await vm.setLinkedFolders([{ mountName: 'extra', hostPath: linkedDir }]);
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
