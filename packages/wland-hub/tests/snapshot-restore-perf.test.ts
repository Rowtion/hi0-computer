import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  promises as fsp,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { mock } from 'node:test';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { ensureSpaceSubdirs } from '../src/space-config.js';
import {
  AppleContainerVmDriver,
  copyDirectoryTreeSafe,
  restoreDirectoryTreeStaged,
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

function listRestoreTempDirs(parentDir: string): string[] {
  if (!existsSync(parentDir)) return [];
  return readdirSync(parentDir).filter(
    (name) => name.startsWith('.hi0-restore-stage-') || name.startsWith('.hi0-restore-backup-'),
  );
}

test('copyDirectoryTreeSafe: uses readdir withFileTypes, skips per-file lstat/mkdir on restore, and falls back to lstat on unknown Dirent or byte tracking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-copy-syscalls-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(join(srcDir, 'sub1'), { recursive: true });
    mkdirSync(join(srcDir, 'sub2', 'nested'), { recursive: true });
    writeFileSync(join(srcDir, 'root.txt'), 'root-content', 'utf8');
    writeFileSync(join(srcDir, 'sub1', 'a.txt'), 'alpha', 'utf8');
    writeFileSync(join(srcDir, 'sub1', 'b.txt'), 'bravo', 'utf8');
    writeFileSync(join(srcDir, 'sub2', 'nested', 'c.txt'), 'charlie', 'utf8');
    symlinkSync('./root.txt', join(srcDir, 'rel-link'));
    symlinkSync('../outside', join(srcDir, 'escape-rel-link'));
    symlinkSync('/etc/hosts', join(srcDir, 'escape-abs-link'));

    // 1. Restore path (no maxBytes, no usedBytesRef):
    //    - readdir called with { withFileTypes: true }
    //    - only 1 lstat (on srcDir root), 0 per-file lstat calls
    //    - only 4 mkdir calls (destDir + 3 subdirectories), 0 per-file/per-symlink mkdir calls
    const restoreDest = join(dir, 'restore-dest');
    const readdirSpy = mock.method(fsp, 'readdir');
    const lstatSpy = mock.method(fsp, 'lstat');
    const mkdirSpy = mock.method(fsp, 'mkdir');
    try {
      await copyDirectoryTreeSafe(srcDir, restoreDest);
      const readdirCalls = readdirSpy.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dir));
      const lstatCalls = lstatSpy.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dir));
      const mkdirCalls = mkdirSpy.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dir));
      assert.ok(readdirCalls.length >= 4);
      for (const call of readdirCalls) {
        const opts = call.arguments[1] as { withFileTypes?: boolean } | undefined;
        assert.equal(opts?.withFileTypes, true, 'readdir must be called with { withFileTypes: true }');
      }
      assert.equal(
        lstatCalls.length,
        1,
        `expected only 1 root lstat on restore path, observed ${lstatCalls.length}`,
      );
      assert.equal(
        mkdirCalls.length,
        4,
        `expected exactly 4 mkdir calls (root + 3 subdirs), observed ${mkdirCalls.length}`,
      );
    } finally {
      readdirSpy.mock.restore();
      lstatSpy.mock.restore();
      mkdirSpy.mock.restore();
    }

    assert.equal(readFileSync(join(restoreDest, 'root.txt'), 'utf8'), 'root-content');
    assert.equal(readFileSync(join(restoreDest, 'sub1', 'a.txt'), 'utf8'), 'alpha');
    assert.equal(readFileSync(join(restoreDest, 'sub2', 'nested', 'c.txt'), 'utf8'), 'charlie');
    assert.equal(lstatSync(join(restoreDest, 'rel-link')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(restoreDest, 'rel-link')).replace(/\\/g, '/'), './root.txt');
    assert.equal(existsSync(join(restoreDest, 'escape-rel-link')), false);
    assert.equal(existsSync(join(restoreDest, 'escape-abs-link')), false);

    // 2. Byte-tracking path (usedBytesRef / maxBytes): calls lstat and tracks exact sizes
    const budgetDest = join(dir, 'budget-dest');
    const usedBytesRef = { total: 0 };
    const budgetLstatSpy = mock.method(fsp, 'lstat');
    try {
      await copyDirectoryTreeSafe(srcDir, budgetDest, { usedBytesRef });
      const budgetLstatCalls = budgetLstatSpy.mock.calls.filter((c) =>
        String(c.arguments[0]).startsWith(dir),
      );
      assert.ok(budgetLstatCalls.length > 1, 'byte-tracking path must call lstat for entries');
    } finally {
      budgetLstatSpy.mock.restore();
    }
    const expectedBytes =
      Buffer.byteLength('root-content') +
      Buffer.byteLength('alpha') +
      Buffer.byteLength('bravo') +
      Buffer.byteLength('charlie');
    assert.equal(usedBytesRef.total, expectedBytes);

    await assert.rejects(
      () => copyDirectoryTreeSafe(srcDir, join(dir, 'over-budget'), { maxBytes: 10 }),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_STORAGE_LIMIT_REACHED',
    );

    // 3. Unknown Dirent type (e.g. filesystems returning DT_UNKNOWN): falls back to lstat
    const unknownSrc = join(dir, 'unknown-src');
    const unknownDest = join(dir, 'unknown-dest');
    mkdirSync(unknownSrc, { recursive: true });
    writeFileSync(join(unknownSrc, 'mystery.txt'), 'dt-unknown', 'utf8');

    const origReaddir = fsp.readdir.bind(fsp);
    const unknownReaddirSpy = mock.method(fsp, 'readdir', async (path: Parameters<typeof fsp.readdir>[0], opts?: Parameters<typeof fsp.readdir>[1]) => {
      if (String(path) === unknownSrc && opts && typeof opts === 'object' && 'withFileTypes' in opts) {
        const fakeUnknownDirent = {
          name: 'mystery.txt',
          parentPath: unknownSrc,
          path: unknownSrc,
          isFile: () => false,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
        } as unknown as Dirent;
        return [fakeUnknownDirent];
      }
      return origReaddir(path, opts as never);
    });
    const unknownLstatSpy = mock.method(fsp, 'lstat');
    try {
      await copyDirectoryTreeSafe(unknownSrc, unknownDest);
      const unknownLstatCalls = unknownLstatSpy.mock.calls.filter((c) =>
        String(c.arguments[0]).startsWith(dir),
      );
      assert.equal(
        unknownLstatCalls.length,
        2,
        'unknown Dirent must trigger lstat fallback (1 root + 1 unknown entry)',
      );
      assert.equal(readFileSync(join(unknownDest, 'mystery.txt'), 'utf8'), 'dt-unknown');
    } finally {
      unknownReaddirSpy.mock.restore();
      unknownLstatSpy.mock.restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copyDirectoryTreeSafe: latches COPYFILE_FICLONE fallback to at most 1 attempt per invocation across all fallback errnos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-reflink-latch-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(srcDir, `file-${i}.txt`), `payload-${i}`, 'utf8');
    }

    for (const errnoCode of ['ENOTSUP', 'EXDEV', 'ENOSYS', 'EPERM', 'EINVAL'] as const) {
      const destDir = join(dir, `dest-${errnoCode}`);
      let ficloneAttempts = 0;
      let plainAttempts = 0;
      const mockCopyFile: typeof fsp.copyFile = async (src, dest, mode) => {
        if (mode === fsConstants.COPYFILE_FICLONE) {
          ficloneAttempts += 1;
          await new Promise((resolve) => setTimeout(resolve, 2));
          throw Object.assign(new Error(`unsupported: ${errnoCode}`), { code: errnoCode });
        }
        plainAttempts += 1;
        await fsp.copyFile(src, dest);
      };

      await copyDirectoryTreeSafe(srcDir, destDir, {
        concurrency: 16,
        copyFile: mockCopyFile,
      });

      assert.equal(
        ficloneAttempts,
        1,
        `expected at most 1 COPYFILE_FICLONE attempt for ${errnoCode}, got ${ficloneAttempts}`,
      );
      assert.equal(plainAttempts, 20, `expected 20 plain copies for ${errnoCode}, got ${plainAttempts}`);
      assert.equal(readFileSync(join(destDir, 'file-19.txt'), 'utf8'), 'payload-19');
    }

    // Verify latching is scoped per invocation (next invocation probes COPYFILE_FICLONE again)
    const freshDest = join(dir, 'dest-fresh');
    let freshFicloneAttempts = 0;
    await copyDirectoryTreeSafe(srcDir, freshDest, {
      concurrency: 16,
      copyFile: async (src, dest, mode) => {
        if (mode === fsConstants.COPYFILE_FICLONE) {
          freshFicloneAttempts += 1;
        }
        await fsp.copyFile(src, dest);
      },
    });
    assert.equal(freshFicloneAttempts, 20, 'new invocation must not inherit prior invocation fallback state');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restoreDirectoryTreeStaged: deferSwap supports two-phase prepare/swap and clean pre-swap & post-swap rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-two-phase-stage-'));
  try {
    const srcDir = join(dir, 'snap-src');
    const targetDir = join(dir, 'live-target');
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(srcDir, 'data.txt'), 'snapshot-v1', 'utf8');
    writeFileSync(join(targetDir, 'data.txt'), 'live-v2', 'utf8');

    // 1. Pre-swap rollback leaves targetDir completely untouched and removes .hi0-restore-stage-*
    const prepared1 = await restoreDirectoryTreeStaged(srcDir, targetDir, { deferSwap: true });
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'live-v2');
    assert.equal(
      listRestoreTempDirs(dir).filter((d) => d.startsWith('.hi0-restore-stage-')).length,
      1,
      'staged directory must exist before swap',
    );
    await prepared1.rollback();
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dir), [], 'pre-swap rollback must leave zero temp dirs');

    // 2. Two-phase swap then post-swap rollback restores live-v2 and removes backup
    const prepared2 = await restoreDirectoryTreeStaged(srcDir, targetDir, { deferSwap: true });
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'live-v2');
    prepared2.swap?.();
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'snapshot-v1');
    assert.equal(
      listRestoreTempDirs(dir).filter((d) => d.startsWith('.hi0-restore-backup-')).length,
      1,
    );
    await prepared2.rollback();
    assert.equal(readFileSync(join(targetDir, 'data.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dir), [], 'post-swap rollback must leave zero temp dirs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver: overlaps stop -t 5 with directory staging, swaps only after both finish, and handles staging/teardown/startup failures cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-docker-overlap-'));
  let guestHealthy = true;
  let running = true;
  let exists = true;
  let failRename = false;
  let failRun = false;
  const images = new Set<string>(['hi0-runtime:v1']);
  const events: string[] = [];
  let stopStartedResolve!: () => void;
  const stopStarted = new Promise<void>((r) => { stopStartedResolve = r; });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((r) => { releaseStop = r; });
  let gateStop = false;
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: DockerVmDriver = new DockerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      probeCacheTtlMs: 0,
      execCli: async (args) => {
        if (args[0] === 'info') return 'ok';
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[args.length - 1]!;
          if (images.has(ref)) {
            return args.includes('--format') ? '1024\n' : JSON.stringify([{ Id: ref }]);
          }
          throw new Error(`No such image: ${ref}`);
        }
        if (args[0] === 'commit') {
          images.add(args[2]!);
          return 'sha256:snap\n';
        }
        if (args[0] === 'inspect') {
          if (!exists) throw new Error('No such object');
          return JSON.stringify([
            {
              State: { Running: running, Paused: false, Status: running ? 'running' : 'exited' },
              NetworkSettings: {
                Ports: {
                  '48080/tcp': [{ HostPort: String(vm.displayPort) }],
                  '48081/tcp': [{ HostPort: String(launcher.port) }],
                },
              },
            },
          ]);
        }
        if (args[0] === 'stop') {
          assert.deepEqual(args.slice(0, 3), ['stop', '-t', '5'], 'must preserve stop -t 5 grace timeout');
          events.push('docker-stop-start');
          if (gateStop) {
            stopStartedResolve();
            await stopGate;
          }
          running = false;
          events.push('docker-stop-end');
          return '';
        }
        if (args[0] === 'rename') {
          if (failRename) throw new Error('simulated rename failure');
          events.push(`docker-rename:${args[1]}->${args[2]}`);
          return '';
        }
        if (args[0] === 'run') {
          events.push('docker-run');
          if (failRun) throw new Error('simulated docker run failure');
          exists = true;
          running = true;
          return 'cid-restored\n';
        }
        if (args[0] === 'start') {
          events.push('docker-start');
          running = true;
          return '';
        }
        if (args[0] === 'rm') {
          events.push(`docker-rm:${args[2]}`);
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

    mkdirSync(vm.userStateDir, { recursive: true });
    ensureSpaceSubdirs(vm.workspaceDir);
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":1}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'snap-v1', 'utf8');
    const snap = await vm.createSnapshot({ name: 'Overlap Snap', includeWorkspace: true });

    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'live-v2', 'utf8');

    // 1. Verify stop begins BEFORE staging finishes and live dirs swap ONLY AFTER both complete
    const vmInternal = vm as unknown as {
      stageDirectoryRestore: (
        src: string,
        dest: string,
        options?: { deferSwap?: boolean },
      ) => ReturnType<typeof restoreDirectoryTreeStaged>;
    };
    const origStage = vmInternal.stageDirectoryRestore.bind(vm);
    gateStop = true;
    let sawStopDuringStage = false;
    let liveDirUntouchedDuringOverlap = false;

    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      events.push(`stage-start:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
      const tx = await origStage(src, dest, options);
      if (dest === vm.workspaceDir) {
        await stopStarted;
        sawStopDuringStage = true;
        // Live directories must still hold v2 while both staging and stop are in flight
        liveDirUntouchedDuringOverlap =
          readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8') === '{"v":2}' &&
          readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8') === 'live-v2';
        releaseStop();
      }
      events.push(`stage-end:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
      const origSwap = tx.swap;
      return {
        ...tx,
        swap: () => {
          events.push(`swap:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
          origSwap?.();
        },
      };
    };

    const restored = await vm.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    assert.equal(sawStopDuringStage, true, 'docker stop must start before staging finishes');
    assert.equal(liveDirUntouchedDuringOverlap, true, 'live dirs must not swap before both complete');
    assert.ok(events.indexOf('docker-stop-end') < events.indexOf('swap:state'));
    assert.ok(events.indexOf('stage-end:workspace') < events.indexOf('swap:workspace'));
    assert.ok(events.indexOf('swap:workspace') < events.indexOf('docker-run'));
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":1}');
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'snap-v1');

    // Reset live dirs to v2 for failure-injection tests
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'live-v2', 'utf8');
    gateStop = false;

    // 2. Failure injection: staging fails -> prior container restarted, live dirs untouched, zero leaked dirs
    events.length = 0;
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      if (dest === vm.workspaceDir) throw new Error('injected staging error');
      return origStage(src, dest, options);
    };
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /injected staging error/);
    assert.equal(running, true, 'prior container must be restarted when staging fails');
    assert.ok(events.includes('docker-start'));
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":2}');
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dirname(vm.userStateDir)), []);
    assert.deepEqual(listRestoreTempDirs(dirname(vm.workspaceDir)), []);

    // 3. Failure injection: teardown (rename) fails -> prior container restarted, staging cleaned up, zero leaked dirs
    vmInternal.stageDirectoryRestore = origStage;
    failRename = true;
    events.length = 0;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /simulated rename failure/);
    failRename = false;
    assert.equal(running, true, 'prior container must be restarted when rename fails');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":2}');
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dirname(vm.userStateDir)), []);
    assert.deepEqual(listRestoreTempDirs(dirname(vm.workspaceDir)), []);

    // 4. Failure injection: post-swap container startup fails -> runtime rolled back before dir backups restored
    failRun = true;
    const rollbackOrder: string[] = [];
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      const tx = await origStage(src, dest, options);
      return {
        ...tx,
        rollback: async () => {
          rollbackOrder.push(`dir-rollback:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
          await tx.rollback();
        },
      };
    };
    events.length = 0;
    await assert.rejects(() => vm.restoreSnapshot(snap.id), /simulated docker run failure/);
    failRun = false;
    assert.equal(running, true, 'prior container must be running after post-swap startup failure');
    assert.deepEqual(rollbackOrder, ['dir-rollback:workspace', 'dir-rollback:state']);
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":2}');
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dirname(vm.userStateDir)), []);
    assert.deepEqual(listRestoreTempDirs(dirname(vm.workspaceDir)), []);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver: overlaps stop -t 5 with directory staging, swaps only after both finish, and preserves rollback order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-apple-overlap-'));
  let running = true;
  let guestHealthy = true;
  const images = new Set<string>(['hi0-runtime:v1']);
  const events: string[] = [];
  let stopStartedResolve!: () => void;
  const stopStarted = new Promise<void>((r) => { stopStartedResolve = r; });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((r) => { releaseStop = r; });
  let gateStop = false;
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const vm: AppleContainerVmDriver = new AppleContainerVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      probeCacheTtlMs: 0,
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running';
        if (args[0] === 'list') {
          return JSON.stringify([
            {
              id: vm.getActiveContainerName(),
              status: running ? 'running' : 'stopped',
              configuration: {
                id: vm.getActiveContainerName(),
                publishedPorts: [
                  { hostPort: vm.displayPort, containerPort: 48080 },
                  { hostPort: launcher.port, containerPort: 48081 },
                ],
              },
            },
          ]);
        }
        if (args[0] === 'commit') {
          images.add(args[2]!);
          return '';
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          const ref = args[2]!;
          if (images.has(ref)) return JSON.stringify([{ size: 1024 }]);
          throw new Error(`image not found: ${ref}`);
        }
        if (args[0] === 'stop') {
          assert.deepEqual(args.slice(0, 3), ['stop', '-t', '5']);
          events.push('apple-stop-start');
          if (gateStop) {
            stopStartedResolve();
            await stopGate;
          }
          running = false;
          events.push('apple-stop-end');
          return '';
        }
        if (args[0] === 'run') {
          events.push('apple-run');
          running = true;
          return 'cid-next\n';
        }
        if (args[0] === 'start') {
          events.push('apple-start-prev');
          running = true;
          return '';
        }
        if (args[0] === 'delete') {
          events.push(`apple-delete:${args[2]}`);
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

    mkdirSync(vm.userStateDir, { recursive: true });
    ensureSpaceSubdirs(vm.workspaceDir);
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":1}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'snap-v1', 'utf8');
    const snap = await vm.createSnapshot({ name: 'Apple Overlap', includeWorkspace: true });

    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'live-v2', 'utf8');

    const vmInternal = vm as unknown as {
      stageDirectoryRestore: (
        src: string,
        dest: string,
        options?: { deferSwap?: boolean },
      ) => ReturnType<typeof restoreDirectoryTreeStaged>;
    };
    const origStage = vmInternal.stageDirectoryRestore.bind(vm);
    gateStop = true;
    let sawStopDuringStage = false;
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      const tx = await origStage(src, dest, options);
      if (dest === vm.workspaceDir) {
        await stopStarted;
        sawStopDuringStage = true;
        assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
        releaseStop();
      }
      const origSwap = tx.swap;
      return {
        ...tx,
        swap: () => {
          events.push(`swap:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
          origSwap?.();
        },
      };
    };

    const status = await vm.restoreSnapshot(snap.id);
    assert.equal(status.vmRunning, true);
    assert.equal(sawStopDuringStage, true, 'apple container stop must start before staging finishes');
    assert.ok(events.indexOf('apple-stop-end') < events.indexOf('swap:state'));
    assert.ok(events.indexOf('swap:workspace') < events.indexOf('apple-run'));
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'snap-v1');

    // Post-swap readiness failure: runtime rollback must complete BEFORE directory rollbacks in reverse order
    gateStop = false;
    writeFileSync(join(vm.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(vm.workspaceDir, 'doc.txt'), 'live-v2', 'utf8');
    events.length = 0;
    guestHealthy = false;
    (vm as unknown as { waitForGuestReadyUnlocked: () => Promise<{ vmRunning: boolean; waylandReady: boolean }> }).waitForGuestReadyUnlocked = async () => ({
      vmRunning: true,
      waylandReady: false,
    });
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      const tx = await origStage(src, dest, options);
      return {
        ...tx,
        rollback: async () => {
          events.push(`dir-rollback:${dest === vm.workspaceDir ? 'workspace' : 'state'}`);
          await tx.rollback();
        },
      };
    };

    await assert.rejects(
      () => vm.restoreSnapshot(snap.id),
      (err: unknown) => err instanceof VmLifecycleError && err.code === 'SNAPSHOT_RESTORE_UNHEALTHY',
    );
    const runtimeRollbackIdx = events.indexOf('apple-start-prev');
    const wsRollbackIdx = events.indexOf('dir-rollback:workspace');
    const stateRollbackIdx = events.indexOf('dir-rollback:state');
    assert.ok(runtimeRollbackIdx >= 0 && runtimeRollbackIdx < wsRollbackIdx, 'runtimeTx.rollback() must complete before dir rollbacks');
    assert.ok(wsRollbackIdx < stateRollbackIdx, 'directory rollbacks must run in reverse order');
    assert.equal(readFileSync(join(vm.userStateDir, 'prefs.json'), 'utf8'), '{"v":2}');
    assert.equal(readFileSync(join(vm.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
    assert.deepEqual(listRestoreTempDirs(dirname(vm.userStateDir)), []);
    assert.deepEqual(listRestoreTempDirs(dirname(vm.workspaceDir)), []);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver: overlaps distro import & --terminate with directory staging and rolls back cleanly on staging failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-overlap-'));
  let runningDistro: string | null = null;
  let guestHealthy = true;
  const events: string[] = [];
  let terminateStartedResolve!: () => void;
  const terminateStarted = new Promise<void>((r) => { terminateStartedResolve = r; });
  let releaseTerminate!: () => void;
  const terminateGate = new Promise<void>((r) => { releaseTerminate = r; });
  let gateTerminate = false;
  const launcher = await startFakeGuestLauncher(() => guestHealthy);

  try {
    const driver: WslVmDriver = new WslVmDriver({
      baseDataDir: dir,
      launcherPort: launcher.port,
      execWsl: async (args) => {
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: runningDistro ? `${runningDistro}\n` : '', stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${driver.distroName}\n`, stderr: '' };
        }
        if (args[0] === '--export') {
          writeFileSync(args[2]!, 'fake-wsl-tar', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          events.push('wsl-import');
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'restored-vhdx', 'utf8');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--terminate') {
          events.push('wsl-terminate-start');
          if (gateTerminate) {
            terminateStartedResolve();
            await terminateGate;
          }
          if (args[1] === runningDistro) {
            runningDistro = null;
            guestHealthy = false;
          }
          events.push('wsl-terminate-end');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          events.push(`wsl-unregister:${args[1]}`);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => {
        events.push('wsl-spawn');
        runningDistro = driver.distroName;
        guestHealthy = true;
        const fakeProc = Object.assign(new EventEmitter(), {
          exitCode: null,
          pid: 55111,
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
    writeFileSync(join(driver.wslInstallDir, 'ext4.vhdx'), 'orig-vhdx', 'utf8');
    mkdirSync(driver.userStateDir, { recursive: true });
    ensureSpaceSubdirs(driver.workspaceDir);
    writeFileSync(join(driver.userStateDir, 'prefs.json'), '{"v":1}', 'utf8');
    writeFileSync(join(driver.workspaceDir, 'doc.txt'), 'snap-v1', 'utf8');

    const originalDistro = driver.distroName;
    runningDistro = originalDistro;
    const snap = await driver.createSnapshot({ name: 'WSL Overlap', includeWorkspace: true });

    writeFileSync(join(driver.userStateDir, 'prefs.json'), '{"v":2}', 'utf8');
    writeFileSync(join(driver.workspaceDir, 'doc.txt'), 'live-v2', 'utf8');

    const vmInternal = driver as unknown as {
      stageDirectoryRestore: (
        src: string,
        dest: string,
        options?: { deferSwap?: boolean },
      ) => ReturnType<typeof restoreDirectoryTreeStaged>;
    };
    const origStage = vmInternal.stageDirectoryRestore.bind(driver);
    events.length = 0;
    gateTerminate = true;
    let sawTerminateDuringStage = false;
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      const tx = await origStage(src, dest, options);
      if (dest === driver.workspaceDir) {
        await terminateStarted;
        sawTerminateDuringStage = true;
        assert.equal(readFileSync(join(driver.workspaceDir, 'doc.txt'), 'utf8'), 'live-v2');
        releaseTerminate();
      }
      const origSwap = tx.swap;
      return {
        ...tx,
        swap: () => {
          events.push(`swap:${dest === driver.workspaceDir ? 'workspace' : 'state'}`);
          origSwap?.();
        },
      };
    };

    const restored = await driver.restoreSnapshot(snap.id);
    assert.equal(restored.vmRunning, true);
    assert.equal(sawTerminateDuringStage, true, 'wsl --terminate must start before staging finishes');
    assert.ok(events.indexOf('wsl-terminate-end') < events.indexOf('swap:state'));
    assert.ok(events.indexOf('swap:workspace') < events.indexOf('wsl-spawn'));
    assert.equal(readFileSync(join(driver.workspaceDir, 'doc.txt'), 'utf8'), 'snap-v1');
    await driver.waitForPendingRetirement();

    // Staging failure must roll back distroName, restart prior distro, leave live dirs intact, and leak zero temp dirs
    gateTerminate = false;
    const prevDistroBeforeFail = driver.distroName;
    assert.notEqual(prevDistroBeforeFail, originalDistro);
    writeFileSync(join(driver.userStateDir, 'prefs.json'), '{"v":3}', 'utf8');
    writeFileSync(join(driver.workspaceDir, 'doc.txt'), 'live-v3', 'utf8');
    vmInternal.stageDirectoryRestore = async (src, dest, options) => {
      if (dest === driver.workspaceDir) throw new Error('wsl staging failure');
      return origStage(src, dest, options);
    };
    await assert.rejects(() => driver.restoreSnapshot(snap.id), /wsl staging failure/);
    assert.equal(driver.distroName, prevDistroBeforeFail, 'active distro must roll back when staging fails');
    assert.equal(runningDistro, prevDistroBeforeFail, 'previous distro must be restarted when staging fails');
    assert.equal(readFileSync(join(driver.userStateDir, 'prefs.json'), 'utf8'), '{"v":3}');
    assert.equal(readFileSync(join(driver.workspaceDir, 'doc.txt'), 'utf8'), 'live-v3');
    assert.deepEqual(listRestoreTempDirs(dirname(driver.userStateDir)), []);
    assert.deepEqual(listRestoreTempDirs(dirname(driver.workspaceDir)), []);
  } finally {
    await launcher.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
