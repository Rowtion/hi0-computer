import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import {
  ArchiveChecksumMismatchError,
  verifyAndDecompressArchiveToFile,
} from '../src/archive-stream.js';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import {
  RuntimeBootstrapManager,
  STAGED_RUNTIME_UPDATE_FILENAME,
  type RuntimeBootstrapDriver,
} from '../src/runtime-bootstrap.js';
import { AppleContainerVmDriver } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase();
}

function flipLastByte(buf: Buffer): Buffer {
  const copy = Buffer.from(buf);
  copy[copy.length - 1] = copy[copy.length - 1]! ^ 0xff;
  return copy;
}

function createFakeSinkChild(onWrite?: (chunk: Buffer) => void): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: number | null;
    killed: boolean;
  };
  child.stdin = new Writable({
    write(chunk, _enc, cb) {
      onWrite?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
    final(cb) {
      cb();
      setImmediate(() => {
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
    },
  });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

test('verifyAndDecompressArchiveToFile verifies gzip, zstd, and raw archives in one pass and cleans output on mismatch or corruption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-fuse-helper-'));
  try {
    const raw = Buffer.from('fused-verify-decompress-payload-'.repeat(512), 'utf8');
    const gz = gzipSync(raw);
    const zst = zstdCompressSync(raw);
    const gzPath = join(dir, 'a.tar.gz');
    const zstPath = join(dir, 'a.tar.zst');
    const rawPath = join(dir, 'a.vhdx');
    writeFileSync(gzPath, gz);
    writeFileSync(zstPath, zst);
    writeFileSync(rawPath, raw);

    // Happy paths
    const outGz = join(dir, 'out-gz.tar');
    const gzRes = await verifyAndDecompressArchiveToFile({
      archivePath: gzPath,
      outputPath: outGz,
      compression: 'gzip',
      expectedSha256: sha256Hex(gz),
    });
    assert.equal(gzRes.sha256, sha256Hex(gz));
    assert.equal(Buffer.compare(readFileSync(outGz), raw), 0);

    const outZst = join(dir, 'out-zst.tar');
    const zstRes = await verifyAndDecompressArchiveToFile({
      archivePath: zstPath,
      outputPath: outZst,
      compression: 'zstd',
      expectedSha256: sha256Hex(zst),
    });
    assert.equal(zstRes.sha256, sha256Hex(zst));
    assert.equal(Buffer.compare(readFileSync(outZst), raw), 0);

    const outRaw = join(dir, 'out-raw.vhdx');
    const rawRes = await verifyAndDecompressArchiveToFile({
      archivePath: rawPath,
      outputPath: outRaw,
      compression: 'none',
      expectedSha256: sha256Hex(raw),
    });
    assert.equal(rawRes.sha256, sha256Hex(raw));
    assert.equal(Buffer.compare(readFileSync(outRaw), raw), 0);

    // Tampered valid gzip (wrong digest) deletes output immediately
    const outBadDigest = join(dir, 'out-bad-digest.tar');
    await assert.rejects(
      () =>
        verifyAndDecompressArchiveToFile({
          archivePath: gzPath,
          outputPath: outBadDigest,
          compression: 'gzip',
          expectedSha256: '0'.repeat(64),
        }),
      (err: unknown) => err instanceof ArchiveChecksumMismatchError && err.code === 'CHECKSUM_MISMATCH',
    );
    assert.equal(existsSync(outBadDigest), false, 'mismatched output must be deleted');

    // Corrupted compressed byte (breaks zstd/gzip stream before EOF) surfaces ArchiveChecksumMismatchError and deletes output
    const corruptZstPath = join(dir, 'corrupt.tar.zst');
    writeFileSync(corruptZstPath, flipLastByte(zst));
    const outCorruptZst = join(dir, 'out-corrupt.tar');
    await assert.rejects(
      () =>
        verifyAndDecompressArchiveToFile({
          archivePath: corruptZstPath,
          outputPath: outCorruptZst,
          compression: 'zstd',
          expectedSha256: sha256Hex(zst),
        }),
      (err: unknown) => err instanceof ArchiveChecksumMismatchError && err.code === 'CHECKSUM_MISMATCH',
    );
    assert.equal(existsSync(outCorruptZst), false, 'corrupted output must be deleted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WslVmDriver.stageImageArchive fuses SHA-256 verification into prepareStagedVhdx and never runs --import-in-place on mismatch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-wsl-fused-vhdx-'));
  try {
    const rawVhdx = Buffer.from('wsl-vhdx-image-bytes-'.repeat(512), 'utf8');
    const zstVhdx = zstdCompressSync(rawVhdx);
    const zstSha = sha256Hex(zstVhdx);
    const validArchive = join(dir, 'runtime.vhdx.zst');
    const corruptArchive = join(dir, 'corrupt.vhdx.zst');
    writeFileSync(validArchive, zstVhdx);
    writeFileSync(corruptArchive, flipLastByte(zstVhdx));

    const wslCalls: string[][] = [];
    const dataDir = join(dir, 'wsl-data');
    const driver = new WslVmDriver({
      baseDataDir: dataDir,
      execWsl: async (args) => {
        wslCalls.push(args);
        if (args[0] === '--list' && args[1] === '--quiet') {
          return { stdout: 'Hi0Computer\r\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });

    // Count fs.open calls on validArchive to prove single-pass read
    let validArchiveOpens = 0;
    const realOpen = fs.open.bind(fs);
    t.mock.method(fs, 'open', ((p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === validArchive) validArchiveOpens += 1;
      return (realOpen as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.open);

    // 1. Corrupted archive fails fused verification before --import-in-place and deletes staging dir
    await assert.rejects(
      () => driver.stageImageArchive(corruptArchive, undefined, { expectedSha256: zstSha }),
      (err: unknown) => err instanceof ArchiveChecksumMismatchError,
    );
    assert.equal(
      wslCalls.some((args) => args[0] === '--import-in-place'),
      false,
      'wsl --import-in-place must never be called when fused SHA-256 verification fails',
    );
    assert.equal(driver.distroName, 'Hi0Computer', 'active distro must remain unchanged on mismatch');
    const wslDir = join(dataDir, 'wsl');
    if (existsSync(wslDir)) {
      const leftoverStagedDirs = readdirSync(wslDir).filter((name) => name.startsWith('Hi0Computer-'));
      assert.deepEqual(leftoverStagedDirs, [], 'failed staging slot directory must be cleaned up');
    }

    // 2. Valid archive reads once, decompresses ext4.vhdx, and runs --import-in-place
    const tx = await driver.stageImageArchive(validArchive, undefined, { expectedSha256: zstSha });
    assert.equal(validArchiveOpens, 1, 'prepareStagedVhdx must read .vhdx.zst only once');
    assert.equal(
      wslCalls.some((args) => args[0] === '--import-in-place'),
      true,
      'wsl --import-in-place must run after fused SHA-256 matches',
    );
    await tx.commit();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager negative tests: corrupted staged, bundled, and cached archives fail fused verification without activating or calling loadImageArchive / wsl --import-in-place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-fuse-negative-'));
  try {
    const rawPayload = Buffer.from('corrupt-negative-test-payload-'.repeat(256), 'utf8');
    const goodZst = zstdCompressSync(rawPayload);
    const goodSha = sha256Hex(goodZst);
    const badZst = flipLastByte(goodZst);

    // A. Corrupted staged update on pre-decompression path: clears staged files, deletes temp file, never calls loadImageArchive, falls back to local image
    {
      const cacheDir = join(dir, 'staged-predecomp');
      mkdirSync(cacheDir, { recursive: true });
      const stagedName = 'hi0-runtime_v1-arm64.staged.tar.zst';
      const stagedPath = join(cacheDir, stagedName);
      writeFileSync(stagedPath, badZst);
      writeFileSync(
        join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME),
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          format: 'oci',
          version: '2.0.0',
          sha256: goodSha,
          archiveFilename: stagedName,
          sizeBytes: badZst.byteLength,
          compression: 'zstd',
          stagedAt: new Date().toISOString(),
        }),
      );
      let loadCalled = false;
      const driver: RuntimeBootstrapDriver = {
        image: 'hi0-runtime:v1',
        runtime: 'apple-container',
        guestArch: 'arm64',
        imageFormat: 'oci',
        supportsGzipArchive: false,
        supportsZstdArchive: false,
        async checkContainerCli() { return true; },
        async ensureSystemStarted() {},
        async hasImage() { return true; },
        async loadImageArchive() { loadCalled = true; },
        async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
      };
      const snap = await new RuntimeBootstrapManager({
        driver,
        cacheDir,
        checkRemoteFreshness: false,
      }).start();
      assert.equal(snap.ready, true, 'corrupted staged update must fall back to local image');
      assert.equal(loadCalled, false, 'loadImageArchive must never be called on corrupted staged archive');
      assert.equal(existsSync(stagedPath), false, 'corrupted staged archive must be deleted');
      assert.equal(existsSync(join(cacheDir, 'hi0-runtime_v1-arm64.staged.tar')), false, 'temp decompressed file must be deleted');
    }

    // B. Corrupted bundled .vhdx.zst on WslVmDriver.stageImageArchive path: returns CHECKSUM_MISMATCH, deletes staging slot, never runs wsl --import-in-place
    {
      const cacheDir = join(dir, 'bundled-wsl-cache');
      const bundledDir = join(dir, 'bundled-wsl-dir');
      const dataDir = join(dir, 'bundled-wsl-data');
      mkdirSync(bundledDir, { recursive: true });
      writeFileSync(join(bundledDir, 'hi0-runtime-v1-amd64.vhdx.zst'), badZst);
      writeFileSync(
        join(bundledDir, 'manifest.json'),
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-vhdx',
          version: '2.0.0',
          url: 'hi0-runtime-v1-amd64.vhdx.zst',
          sha256: goodSha,
          sizeBytes: badZst.byteLength,
          compression: 'zstd',
        }),
      );
      const wslCalls: string[][] = [];
      const wslDriver = new WslVmDriver({
        baseDataDir: dataDir,
        guestArch: 'amd64',
        execWsl: async (args) => {
          wslCalls.push(args);
          return { stdout: '', stderr: '' };
        },
      });
      wslDriver.supportsVhdxImport = () => true;
      wslDriver.checkContainerCli = async () => true;
      wslDriver.ensureSystemStarted = async () => {};
      wslDriver.hasImage = async () => false;

      const snap = await new RuntimeBootstrapManager({
        driver: wslDriver,
        cacheDir,
        bundledImageDir: bundledDir,
        checkRemoteFreshness: false,
      }).start();
      assert.equal(snap.phase, 'error');
      assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
      assert.equal(
        wslCalls.some((a) => a[0] === '--import-in-place'),
        false,
        'wsl --import-in-place must never be called for corrupted bundled archive',
      );
      const wslDir = join(dataDir, 'wsl');
      if (existsSync(wslDir)) {
        assert.deepEqual(
          readdirSync(wslDir).filter((n) => n.startsWith('Hi0Computer-')),
          [],
          'failed WSL staging slot must be removed',
        );
      }
    }

    // C. Corrupted cached .part retry on pre-decompression path: returns CHECKSUM_MISMATCH, deletes .part + temp file, never calls loadImageArchive
    {
      const cacheDir = join(dir, 'cached-part-bad');
      mkdirSync(cacheDir, { recursive: true });
      const partPath = join(cacheDir, 'hi0-runtime_v1-arm64.tar.zst.part');
      const metaPath = `${partPath}.chunks.json`;
      writeFileSync(partPath, badZst);
      writeFileSync(
        metaPath,
        JSON.stringify({
          url: 'https://dl.hi0.dev/runtime/v1/hi0.tar.zst',
          totalBytes: badZst.byteLength,
          chunkSize: badZst.byteLength,
          done: [0],
          completed: true,
        }),
      );
      let loadCalled = false;
      const driver: RuntimeBootstrapDriver = {
        image: 'hi0-runtime:v1',
        runtime: 'apple-container',
        guestArch: 'arm64',
        imageFormat: 'oci',
        supportsGzipArchive: false,
        supportsZstdArchive: false,
        async checkContainerCli() { return true; },
        async ensureSystemStarted() {},
        async hasImage() { return false; },
        async loadImageArchive() { loadCalled = true; },
        async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
      };
      const snap = await new RuntimeBootstrapManager({
        driver,
        cacheDir,
        manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
        checkRemoteFreshness: false,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              format: 'oci',
              version: '2.0.0',
              url: 'https://dl.hi0.dev/runtime/v1/hi0.tar.zst',
              sha256: goodSha,
              sizeBytes: badZst.byteLength,
              compression: 'zstd',
            }),
            { status: 200 },
          ),
      }).start();
      assert.equal(snap.phase, 'error');
      assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
      assert.equal(loadCalled, false, 'loadImageArchive must never be called for corrupted cached .part');
      assert.equal(existsSync(partPath), false, 'corrupted .part must be removed');
      assert.equal(existsSync(metaPath), false, 'corrupted .chunks.json must be removed');
      assert.equal(existsSync(join(cacheDir, 'hi0-runtime_v1-arm64.tar')), false, 'temp decompressed file must be removed');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver and AppleContainerVmDriver direct compressed loadImageArchive paths verify SHA-256 before spawning import process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-direct-load-verify-'));
  try {
    const rawTar = Buffer.from('direct-oci-tar-payload-'.repeat(256), 'utf8');
    const goodZst = zstdCompressSync(rawTar);
    const goodSha = sha256Hex(goodZst);
    const badZst = flipLastByte(goodZst);

    // 1. DockerVmDriver: corrupted bundled .tar.zst fails standalone SHA-256 check BEFORE spawning `docker load`
    {
      const bundledDir = join(dir, 'docker-bad-bundled');
      mkdirSync(bundledDir, { recursive: true });
      writeFileSync(join(bundledDir, 'hi0-runtime-v1-amd64.tar.zst'), badZst);
      writeFileSync(
        join(bundledDir, 'manifest.json'),
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'oci',
          version: '2.0.0',
          url: 'hi0-runtime-v1-amd64.tar.zst',
          sha256: goodSha,
          sizeBytes: badZst.byteLength,
          compression: 'zstd',
        }),
      );
      let dockerSpawnCount = 0;
      const dockerDriver = new DockerVmDriver({
        baseDataDir: join(dir, 'docker-data-bad'),
        guestArch: 'amd64',
        spawnCli: () => {
          dockerSpawnCount += 1;
          return createFakeSinkChild();
        },
      });
      dockerDriver.checkContainerCli = async () => true;
      dockerDriver.ensureSystemStarted = async () => {};
      dockerDriver.hasImage = async () => false;

      const snap = await new RuntimeBootstrapManager({
        driver: dockerDriver,
        cacheDir: join(dir, 'docker-cache-bad'),
        bundledImageDir: bundledDir,
        checkRemoteFreshness: false,
      }).start();
      assert.equal(snap.phase, 'error');
      assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
      assert.equal(dockerSpawnCount, 0, 'docker load must never spawn on checksum mismatch');
    }

    // 2. AppleContainerVmDriver: valid bundled .tar.zst verifies SHA-256 then spawns `container image load`; corrupted one never spawns
    {
      const bundledBadDir = join(dir, 'apple-bad-bundled');
      mkdirSync(bundledBadDir, { recursive: true });
      writeFileSync(join(bundledBadDir, 'hi0-runtime-v1-arm64.tar.zst'), badZst);
      writeFileSync(
        join(bundledBadDir, 'manifest.json'),
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          format: 'oci',
          version: '2.0.0',
          url: 'hi0-runtime-v1-arm64.tar.zst',
          sha256: goodSha,
          sizeBytes: badZst.byteLength,
          compression: 'zstd',
        }),
      );
      let appleBadSpawns = 0;
      const appleBadDriver = new AppleContainerVmDriver({
        baseDataDir: join(dir, 'apple-data-bad'),
        guestArch: 'arm64',
        spawnContainer: () => {
          appleBadSpawns += 1;
          return createFakeSinkChild();
        },
      });
      appleBadDriver.checkContainerCli = async () => true;
      appleBadDriver.ensureSystemStarted = async () => {};
      appleBadDriver.hasImage = async () => false;

      const badSnap = await new RuntimeBootstrapManager({
        driver: appleBadDriver,
        cacheDir: join(dir, 'apple-cache-bad'),
        bundledImageDir: bundledBadDir,
        checkRemoteFreshness: false,
      }).start();
      assert.equal(badSnap.phase, 'error');
      assert.equal(badSnap.errorCode, 'CHECKSUM_MISMATCH');
      assert.equal(appleBadSpawns, 0, 'container image load must never spawn on checksum mismatch');

      // Valid bundled .tar.zst completes verification and streams to container image load
      const bundledGoodDir = join(dir, 'apple-good-bundled');
      mkdirSync(bundledGoodDir, { recursive: true });
      writeFileSync(join(bundledGoodDir, 'hi0-runtime-v1-arm64.tar.zst'), goodZst);
      writeFileSync(
        join(bundledGoodDir, 'manifest.json'),
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          format: 'oci',
          version: '2.0.0',
          url: 'hi0-runtime-v1-arm64.tar.zst',
          sha256: goodSha,
          sizeBytes: goodZst.byteLength,
          compression: 'zstd',
        }),
      );
      let appleGoodSpawns = 0;
      const received: Buffer[] = [];
      const appleGoodDriver = new AppleContainerVmDriver({
        baseDataDir: join(dir, 'apple-data-good'),
        guestArch: 'arm64',
        spawnContainer: () => {
          appleGoodSpawns += 1;
          return createFakeSinkChild((chunk) => received.push(chunk));
        },
      });
      appleGoodDriver.checkContainerCli = async () => true;
      appleGoodDriver.ensureSystemStarted = async () => {};
      appleGoodDriver.hasImage = async () => false;
      appleGoodDriver.ensureRunning = async () => ({
        runtime: 'apple-container',
        vmName: appleGoodDriver.vmName,
        image: appleGoodDriver.image,
        vmRunning: true,
        waylandReady: true,
        workspaceDir: appleGoodDriver.workspaceDir,
        apps: [],
      });

      const goodSnap = await new RuntimeBootstrapManager({
        driver: appleGoodDriver,
        cacheDir: join(dir, 'apple-cache-good'),
        bundledImageDir: bundledGoodDir,
        checkRemoteFreshness: false,
      }).start();
      assert.equal(goodSnap.ready, true);
      assert.equal(appleGoodSpawns, 1, 'container image load must spawn once after SHA-256 verification');
      assert.equal(Buffer.compare(Buffer.concat(received), rawTar), 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
