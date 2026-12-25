import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { createHubServer } from '../src/server.js';
import { ensureSpaceSubdirs } from '../src/space-config.js';
import {
  AppleContainerVmDriver,
  assertSafeSnapshotId,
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

test('AppleContainerVmDriver: pause, resume, create/list/restore/delete snapshots, and staged restore rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-snap-'));
  let guestHealthy = true;
  let containerRunning = true;
  let failNextImageLoad = false;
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
          containerRunning = true;
          guestHealthy = true;
          return '';
        }
        if (args[0] === 'commit') {
          assert.equal(args[1], vm.vmName);
          assert.ok(args[2]?.startsWith('hi0-snapshot:'), 'commit must tag hi0-snapshot:<id>');
          return '';
        }
        if (args[0] === 'image' && args[1] === 'save') {
          const outIdx = args.indexOf('-o');
          const outPath = outIdx >= 0 ? args[outIdx + 1] : '';
          assert.ok(outPath, 'image save must specify -o path');
          writeFileSync(outPath, 'fake-apple-oci-image-tar-payload', 'utf8');
          return '';
        }
        if (args[0] === 'image' && args[1] === 'load') {
          if (failNextImageLoad) {
            throw new Error('corrupt archive load failure');
          }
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

    // 3. Create checkpoint including workspace (via container commit + container image save)
    calls.length = 0;
    const snap = await vm.createSnapshot({ name: 'Before risky edit', includeWorkspace: true });
    assert.equal(snap.name, 'Before risky edit');
    assert.equal(snap.runtime, 'apple-container');
    assert.equal(snap.artifactType, 'oci-image');
    assert.equal(snap.includesWorkspace, true);
    assert.ok(snap.sizeBytes > 0);
    assert.ok(calls.some((c) => c[0] === 'commit' && c[1] === vm.vmName));
    assert.ok(calls.some((c) => c[0] === 'image' && c[1] === 'save'));

    const listed = await vm.listSnapshots();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, snap.id);

    // Mutate workspace and userState after checkpoint
    writeFileSync(join(vm.workspaceDir, 'notes.txt'), 'mutated-v2', 'utf8');
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');

    // 4. Staged restore failure: if image load fails, active container is NOT deleted and host files roll back
    calls.length = 0;
    failNextImageLoad = true;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /corrupt archive load failure/);
    assert.equal(
      calls.some((c) => c[0] === 'delete'),
      false,
      'failed staged load must not destroy active container',
    );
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

    // 5. Successful restore reverts workspace and userState to saved checkpoint, boots from hi0-snapshot:<id>, and preserves internal relative symlinks while stripping outside symlinks
    failNextImageLoad = false;
    calls.length = 0;
    const restoredStatus = await vm.restoreSnapshot(snap.id);
    assert.equal(restoredStatus.vmRunning, true);
    assert.equal(restoredStatus.waylandReady, true);
    assert.equal(restoredStatus.lifecycleState, 'running');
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

    // 6. Delete checkpoint removes metadata and rootfs archive from disk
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
          guestHealthy = false;
          return '';
        }
        if (args[0] === 'start') {
          containerRunning = true;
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

    // Pause & resume
    const paused = await vm.pause();
    assert.equal(paused.lifecycleState, 'paused');
    assert.equal(calls.some((c) => c[0] === 'rm'), false);
    calls.length = 0;
    const resumed = await vm.resume();
    assert.equal(resumed.lifecycleState, 'running');
    assert.ok(calls.some((c) => c[0] === 'start' && c[1] === vm.vmName));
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

    // 3. Create snapshot via wsl --export
    wslCalls.length = 0;
    const snap = await driver.createSnapshot({ name: 'WSL Baseline' });
    assert.equal(snap.artifactType, 'wsl-tar');
    assert.equal(snap.artifactRef, 'distro.tar');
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
        if (args[0] === 'stop') {
          events.push('stop:start');
          await new Promise((r) => setTimeout(r, 25));
          events.push('stop:end');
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
    assert.deepEqual(events, ['stop:start', 'stop:end', 'commit:start', 'commit:end']);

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
        guestHealthy = false;
        return '';
      }
      if (args[0] === 'start' || args[0] === 'run') {
        containerRunning = true;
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
