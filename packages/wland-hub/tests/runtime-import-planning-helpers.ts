import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  RUNTIME_IMAGE_STATE_FILENAME,
  RuntimeBootstrapManager,
  STAGED_RUNTIME_UPDATE_FILENAME,
  type RuntimeBootstrapDriver,
} from '../src/runtime-bootstrap.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

interface CollisionFixture {
  dir: string;
  bundledDir: string;
  cacheDir: string;
  dataDir: string;
  priorSha: string;
  bundledSha: string;
  bundledArchivePath: string;
  stagedSha: string;
  stagedArchivePath: string;
  stagedMetaPath: string;
  prevVhdx: string;
  registeredDistros: Set<string>;
  importedArchives: string[];
  bootedDistros: string[];
  wslDriver: WslVmDriver;
  getActiveStagingSlotCount: () => number;
  cleanup: () => void;
}

function createWslCollisionFixture(opts: {
  installedVersion: string;
  bundledVersion: string;
  stagedVersion: string;
  tamperStagedArchive?: boolean;
  failEnsureRunningForNonPrior?: boolean;
}): CollisionFixture {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-import-plan-'));
  const bundledDir = join(dir, 'bundled');
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const priorSha = '1'.repeat(64);
  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: opts.installedVersion,
      sha256: priorSha,
      importedAt: new Date(0).toISOString(),
    }),
  );

  const bundledPayload = gzipSync(Buffer.from(`bundled-${opts.bundledVersion}-`.repeat(64)));
  const bundledSha = createHash('sha256').update(bundledPayload).digest('hex');
  const bundledName = 'hi0-runtime-v1-amd64-rootfs.tar.gz';
  const bundledArchivePath = join(bundledDir, bundledName);
  writeFileSync(bundledArchivePath, bundledPayload);
  writeFileSync(`${bundledArchivePath}.sha256`, `${bundledSha}  ${bundledName}\n`);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      platforms: {
        'linux/amd64:wsl-rootfs': {
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-rootfs',
          version: opts.bundledVersion,
          file: bundledName,
          sha256: bundledSha,
          compression: 'gzip',
        },
      },
    }),
  );

  const stagedPayload = gzipSync(Buffer.from(`staged-${opts.stagedVersion}-`.repeat(64)));
  const stagedSha = createHash('sha256').update(stagedPayload).digest('hex');
  const stagedFilename = 'hi0-runtime-v1-amd64.staged.tar.gz';
  const stagedArchivePath = join(cacheDir, stagedFilename);
  const stagedMetaPath = join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME);
  writeFileSync(
    stagedArchivePath,
    opts.tamperStagedArchive ? Buffer.from('corrupted-staged-bytes') : stagedPayload,
  );
  writeFileSync(
    stagedMetaPath,
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: opts.stagedVersion,
      sha256: stagedSha,
      archiveFilename: stagedFilename,
      sizeBytes: stagedPayload.byteLength,
      compression: 'gzip',
      stagedAt: new Date().toISOString(),
    }),
  );

  const prevInstallDir = join(dataDir, 'wsl', 'Hi0Computer');
  mkdirSync(prevInstallDir, { recursive: true });
  const prevVhdx = join(prevInstallDir, 'ext4.vhdx');
  writeFileSync(prevVhdx, 'prior-working-vhdx');

  const registeredDistros = new Set<string>(['Hi0Computer']);
  const importedArchives: string[] = [];
  const bootedDistros: string[] = [];

  const wslDriver = new WslVmDriver({
    baseDataDir: dataDir,
    guestArch: 'amd64',
    execWsl: async (args) => {
      if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
      if (args[0] === '--list' && args[1] === '--quiet') {
        return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
      }
      if (args[0] === '--list' && args[1] === '--running') {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--import') {
        registeredDistros.add(args[1]!);
        mkdirSync(args[2]!, { recursive: true });
        writeFileSync(join(args[2]!, 'ext4.vhdx'), `imported-${args[3]}`);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const origStage = wslDriver.stageImageArchive.bind(wslDriver);
  wslDriver.stageImageArchive = async (archivePath, signal) => {
    importedArchives.push(archivePath);
    return origStage(archivePath, signal);
  };

  wslDriver.ensureRunning = async () => {
    bootedDistros.push(wslDriver.distroName);
    const shouldSucceed =
      !opts.failEnsureRunningForNonPrior || wslDriver.distroName === 'Hi0Computer';
    return {
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning: shouldSucceed,
      waylandReady: shouldSucceed,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    };
  };

  const getActiveStagingSlotCount = (): number =>
    (wslDriver as unknown as { activeStagingSlots: Set<unknown> }).activeStagingSlots.size;

  return {
    dir,
    bundledDir,
    cacheDir,
    dataDir,
    priorSha,
    bundledSha,
    bundledArchivePath,
    stagedSha,
    stagedArchivePath,
    stagedMetaPath,
    prevVhdx,
    registeredDistros,
    importedArchives,
    bootedDistros,
    wslDriver,
    getActiveStagingSlotCount,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function testBundledSupersedesOlderStagedAndNextLaunchHasZeroImports(): Promise<void> {
  const fx = createWslCollisionFixture({
    installedVersion: '1.1.0',
    bundledVersion: '2.0.0',
    stagedVersion: '1.2.0',
  });
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(fx.importedArchives.length, 1, 'stageImageArchive must run exactly once');
    assert.equal(fx.importedArchives[0], fx.bundledArchivePath, 'must import bundled archive only');
    assert.equal(fx.getActiveStagingSlotCount(), 0, 'activeStagingSlots must be empty after commit');
    assert.equal(fx.registeredDistros.has('Hi0Computer'), false, 'prior distro must be retired');
    assert.equal(fx.registeredDistros.size, 1, 'only committed distro should remain registered');
    assert.equal(existsSync(fx.stagedArchivePath), false, 'superseded staged archive must be removed');
    assert.equal(existsSync(fx.stagedMetaPath), false, 'superseded staged metadata must be removed');
    assert.equal(snap.installedImageVersion, '2.0.0');
    assert.equal(snap.installedImageSha256, fx.bundledSha);
    assert.equal(snap.backgroundUpdateStatus, 'idle');
    assert.equal(snap.stagedUpdateReady, false);
    assert.equal(snap.stagedUpdateVersion, null);
    assert.equal(snap.stagedUpdateSha256, null);

    // Subsequent app launch boots directly into committed 2.0.0 with zero imports
    const mgrNext = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });
    const nextSnap = await mgrNext.start();
    assert.equal(nextSnap.phase, 'ready');
    assert.equal(fx.importedArchives.length, 1, 'subsequent launch must perform zero imports');
    assert.equal(nextSnap.installedImageVersion, '2.0.0');
    assert.equal(nextSnap.installedImageSha256, fx.bundledSha);
  } finally {
    fx.cleanup();
  }
}

export async function testStrictlyNewerStagedSkipsBundledImport(): Promise<void> {
  const fx = createWslCollisionFixture({
    installedVersion: '1.1.0',
    bundledVersion: '1.2.0',
    stagedVersion: '1.3.0',
  });
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(fx.importedArchives.length, 1, 'stageImageArchive must run exactly once');
    assert.equal(fx.importedArchives[0], fx.stagedArchivePath, 'must import strictly newer staged archive');
    assert.equal(fx.getActiveStagingSlotCount(), 0, 'activeStagingSlots must be empty after commit');
    assert.equal(fx.registeredDistros.has('Hi0Computer'), false, 'prior distro must be retired');
    assert.equal(existsSync(fx.stagedArchivePath), false, 'committed staged archive must be removed');
    assert.equal(existsSync(fx.stagedMetaPath), false, 'committed staged metadata must be removed');
    assert.equal(snap.installedImageVersion, '1.3.0');
    assert.equal(snap.installedImageSha256, fx.stagedSha);

    // Next launch must not downgrade back to bundled 1.2.0
    const mgrNext = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });
    const nextSnap = await mgrNext.start();
    assert.equal(nextSnap.phase, 'ready');
    assert.equal(fx.importedArchives.length, 1, 'subsequent launch must not downgrade to bundled 1.2.0');
    assert.equal(nextSnap.installedImageVersion, '1.3.0');
  } finally {
    fx.cleanup();
  }
}

export async function testBundledRollbackRestoresOriginalDistroAndPreservesStagedUntilCommit(): Promise<void> {
  const fx = createWslCollisionFixture({
    installedVersion: '1.1.0',
    bundledVersion: '2.0.0',
    stagedVersion: '1.2.0',
    failEnsureRunningForNonPrior: true,
  });
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'VM_START_FAILED');
    assert.equal(fx.importedArchives.length, 1, 'only bundled image should be staged');
    assert.equal(fx.wslDriver.distroName, 'Hi0Computer', 'rollback must restore original pre-upgrade distro');
    assert.equal(fx.getActiveStagingSlotCount(), 0, 'rollback must clear activeStagingSlots');
    assert.equal(fx.registeredDistros.has('Hi0Computer'), true, 'original distro must remain registered');
    assert.equal(fx.registeredDistros.size, 1, 'failed staged distro must be unregistered');
    assert.equal(existsSync(fx.prevVhdx), true, 'original ext4.vhdx must remain intact');
    assert.equal(existsSync(fx.stagedArchivePath), true, 'staged archive must not be deleted before bundled commits');
    assert.equal(existsSync(fx.stagedMetaPath), true, 'staged metadata must not be deleted before bundled commits');
    assert.equal(mgr.readInstalledImageState()?.version, '1.1.0');
    assert.equal(mgr.readInstalledImageState()?.sha256, fx.priorSha);
  } finally {
    fx.cleanup();
  }
}

export async function testCorruptNewerStagedFallsBackToBundledInSingleStage(): Promise<void> {
  const fx = createWslCollisionFixture({
    installedVersion: '1.1.0',
    bundledVersion: '1.2.0',
    stagedVersion: '1.3.0',
    tamperStagedArchive: true,
  });
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(fx.importedArchives.length, 1, 'stageImageArchive must run once for bundled fallback');
    assert.equal(fx.importedArchives[0], fx.bundledArchivePath);
    assert.equal(fx.getActiveStagingSlotCount(), 0);
    assert.equal(existsSync(fx.stagedArchivePath), false, 'tampered staged archive must be deleted');
    assert.equal(existsSync(fx.stagedMetaPath), false, 'tampered staged metadata must be deleted');
    assert.equal(snap.installedImageVersion, '1.2.0');
    assert.equal(snap.installedImageSha256, fx.bundledSha);
  } finally {
    fx.cleanup();
  }
}

export async function testFailedNewerStagedBootRollsBackAndBootsOriginalDistro(): Promise<void> {
  const fx = createWslCollisionFixture({
    installedVersion: '1.1.0',
    bundledVersion: '1.2.0',
    stagedVersion: '1.3.0',
    failEnsureRunningForNonPrior: true,
  });
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: fx.wslDriver,
      cacheDir: fx.cacheDir,
      bundledImageDir: fx.bundledDir,
      checkRemoteFreshness: false,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready', 'should recover by booting restored prior local distro');
    assert.equal(fx.importedArchives.length, 1, 'stageImageArchive must run once');
    assert.equal(fx.importedArchives[0], fx.stagedArchivePath);
    assert.equal(fx.wslDriver.distroName, 'Hi0Computer');
    assert.equal(fx.getActiveStagingSlotCount(), 0, 'rollback must clear activeStagingSlots');
    assert.equal(existsSync(fx.stagedArchivePath), false, 'failed staged archive must be cleared');
    assert.equal(existsSync(fx.stagedMetaPath), false, 'failed staged metadata must be cleared');
    assert.equal(mgr.readInstalledImageState()?.version, '1.1.0');
    assert.equal(snap.backgroundUpdateStatus, 'idle');
    assert.equal(snap.stagedUpdateReady, false);
  } finally {
    fx.cleanup();
  }
}

export async function testWslStageImageArchiveRejectsUnfinalizedSecondTransaction(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-tx-guard-'));
  try {
    const prevInstallDir = join(dir, 'wsl', 'Hi0Computer');
    mkdirSync(prevInstallDir, { recursive: true });
    writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'prior-vhdx');
    const archive1 = join(dir, 'v1.tar.gz');
    const archive2 = join(dir, 'v2.tar.gz');
    writeFileSync(archive1, gzipSync(Buffer.from('archive-v1')));
    writeFileSync(archive2, gzipSync(Buffer.from('archive-v2')));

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
          writeFileSync(join(args[2]!, 'ext4.vhdx'), 'staged-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    const slots = (driver as unknown as { activeStagingSlots: Set<unknown> }).activeStagingSlots;

    const tx1 = await driver.stageImageArchive(archive1);
    assert.equal(slots.size, 1);

    await assert.rejects(
      () => driver.stageImageArchive(archive2),
      /staging transaction is active/i,
      'second stageImageArchive while prior tx is unfinalized must throw',
    );
    assert.equal(slots.size, 1, 'rejected call must not leak a second rollback slot');

    await tx1.rollback();
    assert.equal(slots.size, 0, 'rollback must clear activeStagingSlots');

    // After rollback, starting a new transaction succeeds
    const tx2 = await driver.stageImageArchive(archive2);
    assert.equal(slots.size, 1);
    await tx2.commit();
    assert.equal(slots.size, 0, 'commit must clear activeStagingSlots');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function testLoadImageArchiveBundledUpgradeClearsSupersededStagedFiles(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-load-clear-staged-'));
  const bundledDir = join(dir, 'bundled');
  const cacheDir = join(dir, 'cache');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  try {
    const priorSha = '2'.repeat(64);
    writeFileSync(
      join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.1.0',
        sha256: priorSha,
        importedAt: new Date(0).toISOString(),
      }),
    );

    const bundledPayload = Buffer.from('bundled-oci-2.0.0');
    const bundledSha = createHash('sha256').update(bundledPayload).digest('hex');
    const bundledName = 'hi0-runtime-v1-arm64.tar';
    writeFileSync(join(bundledDir, bundledName), bundledPayload);
    writeFileSync(
      join(bundledDir, 'manifest.json'),
      JSON.stringify({
        platforms: {
          'linux/arm64:oci': {
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '2.0.0',
            file: bundledName,
            sha256: bundledSha,
            compression: 'none',
          },
        },
      }),
    );

    const stagedPayload = Buffer.from('staged-oci-1.2.0');
    const stagedSha = createHash('sha256').update(stagedPayload).digest('hex');
    const stagedFilename = 'hi0-runtime-v1-arm64.staged.tar';
    const stagedArchivePath = join(cacheDir, stagedFilename);
    const stagedMetaPath = join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME);
    writeFileSync(stagedArchivePath, stagedPayload);
    writeFileSync(
      stagedMetaPath,
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.2.0',
        sha256: stagedSha,
        archiveFilename: stagedFilename,
        sizeBytes: stagedPayload.byteLength,
        compression: 'none',
        stagedAt: new Date().toISOString(),
      }),
    );

    const loadedArchives: string[] = [];
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'docker',
      imageFormat: 'oci',
      guestArch: 'arm64',
      checkContainerCli: async () => true,
      ensureSystemStarted: async () => {},
      hasImage: async () => true,
      loadImageArchive: async (archivePath) => {
        loadedArchives.push(archivePath);
      },
      ensureRunning: async () => ({ vmRunning: true, waylandReady: true }),
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir,
      bundledImageDir: bundledDir,
      checkRemoteFreshness: false,
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(loadedArchives.length, 1);
    assert.equal(loadedArchives[0], join(bundledDir, bundledName));
    assert.equal(existsSync(stagedArchivePath), false, 'superseded staged archive must be removed');
    assert.equal(existsSync(stagedMetaPath), false, 'superseded staged metadata must be removed');
    assert.equal(snap.backgroundUpdateStatus, 'idle');
    assert.equal(snap.stagedUpdateReady, false);
    assert.equal(snap.stagedUpdateVersion, null);
    assert.equal(snap.stagedUpdateSha256, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
