import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { WslVmDriver, WSL_ACTIVE_DISTRO_FILENAME } from '../src/wsl-vm-driver.js';

function createFakeSpawnChild(pid = 42001): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {
    pid,
    exitCode: null,
    stdin: Object.assign(new EventEmitter(), { end: () => undefined }),
    stdout: null,
    stderr: new EventEmitter(),
    kill: () => true,
  });
  return child;
}

function createDeferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('WslVmDriver.stageImageArchive leaves wsl-active-distro.json untouched until commit(), and simulated Hub restart boots previousDistro', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-defer-pointer-'));
  try {
    const wslRoot = join(dir, 'wsl');
    const prevDistro = 'Hi0Computer-1000';
    const prevInstallDir = join(wslRoot, prevDistro);
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'verified-v1-vhdx');

    const pointerPath = join(dir, WSL_ACTIVE_DISTRO_FILENAME);
    const initialUpdatedAt = '2026-01-01T00:00:00.000Z';
    writeFileSync(
      pointerPath,
      `${JSON.stringify({ distroName: prevDistro, installDir: prevInstallDir, updatedAt: initialUpdatedAt }, null, 2)}\n`,
      'utf8',
    );

    const archivePath = join(dir, 'upgrade-v2.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('wsl-v2-archive')));

    const registeredDistros = new Set<string>([prevDistro, 'Ubuntu']);
    let pointerAtUnregister: { distroName: string; installDir: string } | null = null;

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'staged-v2-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          if (args[1] === prevDistro) {
            pointerAtUnregister = JSON.parse(readFileSync(pointerPath, 'utf8')) as {
              distroName: string;
              installDir: string;
            };
          }
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(driver.distroName, prevDistro);

    const tx = await driver.stageImageArchive(archivePath);
    const stagedDistro = driver.distroName;
    const stagedDir = driver.wslInstallDir;
    assert.notEqual(stagedDistro, prevDistro);
    assert.equal(existsSync(stagedDir), true);

    // On-disk pointer MUST NOT be modified before commit()
    const pointerBeforeCommit = JSON.parse(readFileSync(pointerPath, 'utf8')) as {
      distroName: string;
      installDir: string;
      updatedAt: string;
    };
    assert.equal(pointerBeforeCommit.distroName, prevDistro);
    assert.equal(pointerBeforeCommit.installDir, prevInstallDir);
    assert.equal(pointerBeforeCommit.updatedAt, initialUpdatedAt);

    // Simulated Hub crash/restart between stageImageArchive() and tx.commit()
    const restartedDriver = new WslVmDriver({ baseDataDir: dir });
    assert.equal(
      restartedDriver.distroName,
      prevDistro,
      'restarted WslVmDriver must boot previous verified distro when crash happens before commit()',
    );
    assert.equal(restartedDriver.wslInstallDir, prevInstallDir);

    // tx.commit() must atomically persist stagedDistro BEFORE unregistering previousDistro
    await tx.commit();
    assert.ok(pointerAtUnregister, 'commit() must unregister previousDistro');
    assert.equal(
      (pointerAtUnregister as { distroName: string }).distroName,
      stagedDistro,
      'wsl-active-distro.json must already point to stagedDistro before unregistering previousDistro',
    );
    assert.equal(
      (pointerAtUnregister as { installDir: string }).installDir,
      stagedDir,
      'wsl-active-distro.json must already point to stagedInstallDir before unregistering previousDistro',
    );

    const afterCommitRestart = new WslVmDriver({ baseDataDir: dir });
    assert.equal(afterCommitRestart.distroName, stagedDistro);
    assert.equal(afterCommitRestart.wslInstallDir, stagedDir);
    assert.equal(registeredDistros.has(prevDistro), false);
    assert.equal(registeredDistros.has('Ubuntu'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.stageImageArchive does not create wsl-active-distro.json on default base distro before commit(), and loadImageArchive still persists immediately', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-default-pointer-'));
  try {
    const prevInstallDir = join(dir, 'wsl', 'Hi0Computer');
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'base-vhdx');

    const archivePath = join(dir, 'upgrade.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('wsl-upgrade')));

    const pointerPath = join(dir, WSL_ACTIVE_DISTRO_FILENAME);
    const registeredDistros = new Set<string>(['Hi0Computer']);

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'new-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const tx = await driver.stageImageArchive(archivePath);
    assert.equal(existsSync(pointerPath), false, 'wsl-active-distro.json must not be created before commit()');

    // Crash before commit -> fresh driver falls back to Hi0Computer
    const restarted = new WslVmDriver({ baseDataDir: dir });
    assert.equal(restarted.distroName, 'Hi0Computer');

    await tx.rollback();
    assert.equal(driver.distroName, 'Hi0Computer');

    // One-phase loadImageArchive must still persist wsl-active-distro.json before retiring old distros
    await driver.loadImageArchive(archivePath);
    assert.equal(existsSync(pointerPath), true, 'loadImageArchive must persist wsl-active-distro.json immediately');
    const persisted = JSON.parse(readFileSync(pointerPath, 'utf8')) as {
      distroName: string;
      installDir: string;
    };
    assert.equal(persisted.distroName, driver.distroName);
    assert.equal(persisted.installDir, driver.wslInstallDir);
    await driver.waitForPendingRetirement();
    assert.equal(registeredDistros.has('Hi0Computer'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver serializes stageImageArchive teardown, commit(), rollback(), and ensureRunning() under runSerializedLifecycle without holding the lock during wsl --import', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-lifecycle-lock-'));
  try {
    const prevDistro = 'Hi0Computer-1000';
    const prevInstallDir = join(dir, 'wsl', prevDistro);
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'v1-vhdx');
    writeFileSync(
      join(dir, WSL_ACTIVE_DISTRO_FILENAME),
      `${JSON.stringify({ distroName: prevDistro, installDir: prevInstallDir, updatedAt: new Date(0).toISOString() }, null, 2)}\n`,
      'utf8',
    );

    const archivePath = join(dir, 'v2.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('v2-archive')));

    const events: string[] = [];
    const registeredDistros = new Set<string>([prevDistro]);

    const importEntered = createDeferred();
    const releaseImport = createDeferred();
    const terminateEntered = createDeferred();
    const releaseTerminate = createDeferred();
    const unregisterEntered = createDeferred();
    const releaseUnregister = createDeferred();
    let blockNextImport = true;
    let blockNextTerminate = true;
    let blockNextUnregister = true;

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          events.push('import:start');
          if (blockNextImport) {
            blockNextImport = false;
            importEntered.resolve();
            await releaseImport.promise;
          }
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'v2-vhdx');
          events.push('import:end');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--terminate' && args[1] === prevDistro) {
          events.push('teardown-terminate:start');
          if (blockNextTerminate) {
            blockNextTerminate = false;
            terminateEntered.resolve();
            await releaseTerminate.promise;
          }
          events.push('teardown-terminate:end');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister' && args[1] === prevDistro) {
          events.push('commit-unregister:start');
          if (blockNextUnregister) {
            blockNextUnregister = false;
            unregisterEntered.resolve();
            await releaseUnregister.promise;
          }
          registeredDistros.delete(args[1]!);
          events.push('commit-unregister:end');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => createFakeSpawnChild(),
    });

    const driverInternal = driver as unknown as {
      runSerializedLifecycle: <T>(task: () => Promise<T>) => Promise<T>;
      ensureGuestStartedUnlocked: () => Promise<{ recreated: boolean }>;
      ensureRunningUnlocked: () => Promise<{
        runtime: 'wsl2';
        vmName: string;
        image: string;
        vmRunning: boolean;
        waylandReady: boolean;
        workspaceDir: string;
        apps: [];
      }>;
    };

    driverInternal.ensureRunningUnlocked = async () => {
      events.push(`ensureRunning:start:${driver.distroName}`);
      await new Promise((r) => setTimeout(r, 10));
      events.push(`ensureRunning:end:${driver.distroName}`);
      return {
        runtime: 'wsl2',
        vmName: driver.vmName,
        image: driver.image,
        vmRunning: true,
        waylandReady: true,
        workspaceDir: driver.workspaceDir,
        apps: [],
      };
    };

    // 1. Start stageImageArchive — blocks inside wsl --import (OUTSIDE lifecycle lock)
    const stagePromise = driver.stageImageArchive(archivePath);
    await importEntered.promise;

    // 2. While wsl --import is running, runSerializedLifecycle MUST NOT be blocked
    const probeDuringImport = await driverInternal.runSerializedLifecycle(async () => {
      events.push('lifecycle-during-import');
      return driver.distroName;
    });
    assert.equal(
      probeDuringImport,
      prevDistro,
      'runSerializedLifecycle must remain responsive during slow wsl --import and see previousDistro',
    );

    // 3. Release import -> stageImageArchive enters runSerializedLifecycle and blocks in --terminate
    releaseImport.resolve();
    await terminateEntered.promise;

    // 4. Start overlapping ensureRunning() while teardown holds runSerializedLifecycle
    const ensureDuringTeardown = driver.ensureRunning();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      events.some((e) => e.startsWith('ensureRunning:start:')),
      false,
      'ensureRunning() must wait for stageImageArchive teardown to release runSerializedLifecycle',
    );

    // Release teardown -> stageImageArchive finishes switching to stagedDistro, then ensureRunning runs on stagedDistro
    releaseTerminate.resolve();
    const tx = await stagePromise;
    const stagedDistro = driver.distroName;
    await ensureDuringTeardown;
    assert.ok(
      events.indexOf('teardown-terminate:end') < events.indexOf(`ensureRunning:start:${stagedDistro}`),
      'ensureRunning() must run strictly after stageImageArchive teardown finishes',
    );

    // 5. Start tx.commit() and block inside unregister; overlapping ensureRunning() must wait for commit()
    const commitPromise = tx.commit();
    await unregisterEntered.promise;

    const ensureDuringCommit = driver.ensureRunning();
    await new Promise((r) => setTimeout(r, 15));
    const ensureStartsBeforeRelease = events.filter((e) => e.startsWith('ensureRunning:start:')).length;
    assert.equal(
      ensureStartsBeforeRelease,
      1,
      'ensureRunning() must wait for commit() to release runSerializedLifecycle',
    );

    releaseUnregister.resolve();
    await Promise.all([commitPromise, ensureDuringCommit]);

    const commitEndIdx = events.indexOf('commit-unregister:end');
    const lastEnsureStartIdx = events.lastIndexOf(`ensureRunning:start:${stagedDistro}`);
    assert.ok(
      commitEndIdx >= 0 && lastEnsureStartIdx > commitEndIdx,
      'overlapping ensureRunning() must execute strictly after commit() releases runSerializedLifecycle',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.stageImageArchive aborts cleanly when cancelled while waiting for runSerializedLifecycle without disturbing previousDistro', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-abort-lock-'));
  try {
    const prevDistro = 'Hi0Computer-1000';
    const prevInstallDir = join(dir, 'wsl', prevDistro);
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'v1-vhdx');
    const pointerPath = join(dir, WSL_ACTIVE_DISTRO_FILENAME);
    writeFileSync(
      pointerPath,
      `${JSON.stringify({ distroName: prevDistro, installDir: prevInstallDir, updatedAt: '2026-01-01T00:00:00.000Z' }, null, 2)}\n`,
      'utf8',
    );

    const archivePath = join(dir, 'v2.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('v2-archive')));

    const registeredDistros = new Set<string>([prevDistro]);
    let stagedDistroName = '';
    let stagedInstallDir = '';
    let terminatedPrev = false;

    const lockEntered = createDeferred();
    const releaseLock = createDeferred();

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          stagedDistroName = args[1]!;
          stagedInstallDir = args[2]!;
          registeredDistros.add(stagedDistroName);
          mkdirSync(stagedInstallDir, { recursive: true });
          writeFileSync(join(stagedInstallDir, 'ext4.vhdx'), 'v2-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--terminate' && args[1] === prevDistro) {
          terminatedPrev = true;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    const driverInternal = driver as unknown as {
      runSerializedLifecycle: <T>(task: () => Promise<T>) => Promise<T>;
    };

    // Hold the lifecycle lock before starting stageImageArchive
    const heldLock = driverInternal.runSerializedLifecycle(async () => {
      lockEntered.resolve();
      await releaseLock.promise;
    });
    await lockEntered.promise;

    const controller = new AbortController();
    const stagePromise = driver.stageImageArchive(archivePath, controller.signal);

    // Wait until import has completed and stageImageArchive is queued on runSerializedLifecycle
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(stagedDistroName, 'import should have completed while lock was held');

    // Abort before releasing lock
    controller.abort(new Error('user cancelled retry'));
    releaseLock.resolve();
    await heldLock;

    await assert.rejects(stagePromise, /user cancelled retry/);
    assert.equal(terminatedPrev, false, 'aborted staging before lock must not terminate previousDistro');
    assert.equal(driver.distroName, prevDistro, 'active distro must remain previousDistro');
    assert.equal(registeredDistros.has(stagedDistroName), false, 'aborted staged distro must be unregistered');
    assert.equal(existsSync(stagedInstallDir), false, 'aborted staged dir must be removed');
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as { distroName: string };
    assert.equal(pointer.distroName, prevDistro);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver serializes overlapping rollback() and ensureRunning() under runSerializedLifecycle and leaves pointer on previousDistro', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-rollback-lock-'));
  try {
    const prevDistro = 'Hi0Computer-1000';
    const prevInstallDir = join(dir, 'wsl', prevDistro);
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'v1-vhdx');
    const pointerPath = join(dir, WSL_ACTIVE_DISTRO_FILENAME);
    writeFileSync(
      pointerPath,
      `${JSON.stringify({ distroName: prevDistro, installDir: prevInstallDir, updatedAt: new Date(0).toISOString() }, null, 2)}\n`,
      'utf8',
    );

    const archivePath = join(dir, 'broken.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('broken-archive')));

    const registeredDistros = new Set<string>([prevDistro]);
    const events: string[] = [];
    const rollbackUnregisterEntered = createDeferred();
    const releaseRollbackUnregister = createDeferred();

    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: `${prevDistro}\n`, stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'broken-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          events.push(`rollback-unregister:start:${args[1]}`);
          rollbackUnregisterEntered.resolve();
          await releaseRollbackUnregister.promise;
          registeredDistros.delete(args[1]!);
          events.push(`rollback-unregister:end:${args[1]}`);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: (_cmd, args) => {
        const dIdx = args.indexOf('-d');
        events.push(`spawn:${dIdx >= 0 ? args[dIdx + 1] : 'unknown'}`);
        return createFakeSpawnChild();
      },
    });

    const driverInternal = driver as unknown as {
      fetchGuestHealth: () => Promise<unknown>;
      ensureRunningUnlocked: () => Promise<{
        runtime: 'wsl2';
        vmName: string;
        image: string;
        vmRunning: boolean;
        waylandReady: boolean;
        workspaceDir: string;
        apps: [];
      }>;
    };
    driverInternal.fetchGuestHealth = async () => null;
    driverInternal.ensureRunningUnlocked = async () => {
      events.push(`ensureRunning:start:${driver.distroName}`);
      return {
        runtime: 'wsl2',
        vmName: driver.vmName,
        image: driver.image,
        vmRunning: true,
        waylandReady: true,
        workspaceDir: driver.workspaceDir,
        apps: [],
      };
    };

    const tx = await driver.stageImageArchive(archivePath);
    const stagedDistro = driver.distroName;
    assert.notEqual(stagedDistro, prevDistro);

    // Start rollback() and pause inside --unregister; start overlapping ensureRunning()
    const rollbackPromise = tx.rollback();
    await rollbackUnregisterEntered.promise;

    const ensureDuringRollback = driver.ensureRunning();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      events.some((e) => e.startsWith('ensureRunning:start:')),
      false,
      'ensureRunning() must wait for rollback() to release runSerializedLifecycle',
    );

    releaseRollbackUnregister.resolve();
    await Promise.all([rollbackPromise, ensureDuringRollback]);

    const unregEndIdx = events.indexOf(`rollback-unregister:end:${stagedDistro}`);
    const ensureStartIdx = events.indexOf(`ensureRunning:start:${prevDistro}`);
    assert.ok(unregEndIdx >= 0, 'rollback must unregister staged distro');
    assert.ok(
      ensureStartIdx > unregEndIdx,
      'overlapping ensureRunning() must run strictly after rollback() restores previousDistro',
    );
    assert.ok(
      events.includes(`spawn:${prevDistro}`),
      'rollback must restart previousDistro when it was running',
    );
    assert.equal(driver.distroName, prevDistro);
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8')) as {
      distroName: string;
      installDir: string;
    };
    assert.equal(pointer.distroName, prevDistro);
    assert.equal(pointer.installDir, prevInstallDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver reaps orphaned staged distros and directories on startup cleanup and on next retirement without touching persisted active distro or Ubuntu', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-orphan-reap-'));
  try {
    const wslRoot = join(dir, 'wsl');
    const activeDistro = 'Hi0Computer-1000';
    const activeDir = join(wslRoot, activeDistro);
    const orphanDistro1 = 'Hi0Computer-2000';
    const orphanDir1 = join(wslRoot, orphanDistro1);
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(orphanDir1, { recursive: true });
    writeFileSync(join(activeDir, 'ext4.vhdx'), 'verified-active-vhdx');
    writeFileSync(join(orphanDir1, 'ext4.vhdx'), 'crashed-staged-vhdx');

    const pointerPath = join(dir, WSL_ACTIVE_DISTRO_FILENAME);
    writeFileSync(
      pointerPath,
      `${JSON.stringify({ distroName: activeDistro, installDir: activeDir, updatedAt: new Date(0).toISOString() }, null, 2)}\n`,
      'utf8',
    );

    const registeredDistros = new Set<string>([activeDistro, orphanDistro1, 'Ubuntu']);
    let listQuietCalls = 0;

    // Part 1: Startup cleanup via hasImage() + ensureGuestStartedUnlocked() reaps crashed orphan
    // while reusing the distro list from hasImage() (single wsl --list --quiet call)
    const driver = new WslVmDriver({
      baseDataDir: dir,
      execWsl: async (args) => {
        if (args[0] === '--list' && args[1] === '--quiet') {
          listQuietCalls += 1;
          return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
        }
        if (args[0] === '--list' && args[1] === '--running') {
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--import') {
          registeredDistros.add(args[1]!);
          mkdirSync(args[2]!, { recursive: true });
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'new-staged-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      spawnWsl: () => createFakeSpawnChild(),
    });

    const driverInternal = driver as unknown as {
      ensureGuestStartedUnlocked: () => Promise<{ recreated: boolean }>;
      fetchGuestHealth: () => Promise<unknown>;
    };
    driverInternal.fetchGuestHealth = async () => null;

    assert.equal(await driver.hasImage(), true);
    await driverInternal.ensureGuestStartedUnlocked();
    await driver.waitForPendingRetirement();

    assert.equal(
      listQuietCalls,
      1,
      'startup orphan cleanup must reuse hasImage() distro list instead of running a duplicate wsl --list --quiet',
    );
    assert.equal(registeredDistros.has(orphanDistro1), false, 'startup cleanup must unregister crashed orphan distro');
    assert.equal(existsSync(orphanDir1), false, 'startup cleanup must remove crashed orphan dir');
    assert.equal(registeredDistros.has(activeDistro), true, 'startup cleanup must preserve persisted active distro');
    assert.equal(existsSync(activeDir), true, 'startup cleanup must preserve persisted active dir');
    assert.equal(registeredDistros.has('Ubuntu'), true, 'startup cleanup must never touch unrelated Ubuntu distro');

    // Part 2: Another orphan left before a subsequent upgrade is reaped on tx.commit()
    const orphanDistro2 = 'Hi0Computer-3000';
    const orphanDir2 = join(wslRoot, orphanDistro2);
    mkdirSync(orphanDir2, { recursive: true });
    writeFileSync(join(orphanDir2, 'ext4.vhdx'), 'second-crashed-vhdx');
    registeredDistros.add(orphanDistro2);

    const archivePath = join(dir, 'v3.tar.gz');
    writeFileSync(archivePath, gzipSync(Buffer.from('v3-archive')));

    const tx = await driver.stageImageArchive(archivePath);
    const nextDistro = driver.distroName;
    const nextDir = driver.wslInstallDir;

    // Even if cleanupOrphanedStagedDistros() runs before commit(), it must protect BOTH
    // the in-memory staged distro AND the persisted active distro on disk!
    await driver.cleanupOrphanedStagedDistros();
    assert.equal(registeredDistros.has(activeDistro), true, 'cleanup must never touch persisted active distro');
    assert.equal(existsSync(activeDir), true, 'cleanup must never remove persisted active dir');
    assert.equal(registeredDistros.has(nextDistro), true, 'cleanup must preserve active staged distro');
    assert.equal(existsSync(nextDir), true, 'cleanup must preserve active staged dir');
    assert.equal(registeredDistros.has(orphanDistro2), false, 'cleanup must reap orphaned staged distro');
    assert.equal(existsSync(orphanDir2), false, 'cleanup must remove orphaned staged dir');

    // Commit retires previous activeDistro and keeps nextDistro + Ubuntu
    await tx.commit();
    assert.equal(registeredDistros.has(activeDistro), false);
    assert.equal(registeredDistros.has(nextDistro), true);
    assert.equal(registeredDistros.has('Ubuntu'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
