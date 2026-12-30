import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { gunzipSync, gzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { DockerVmDriver } from '../src/docker-vm-driver.js';
import { downloadParallelRanges } from '../src/download-manager.js';
import {
  discoverBundledRuntimeImage,
  RUNTIME_IMAGE_STATE_FILENAME,
  RuntimeBootstrapManager,
  STAGED_RUNTIME_UPDATE_FILENAME,
  type RuntimeBootstrapDriver,
} from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import { AppleContainerVmDriver, createZstdDecompressorStream } from '../src/vm-driver.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

async function startFixtureServer(payload: Buffer, opts?: { overrideSha256?: string }): Promise<{
  server: Server;
  baseUrl: string;
  rangeRequests: string[];
}> {
  const rangeRequests: string[] = [];
  const actualSha = createHash('sha256').update(payload).digest('hex');

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/manifest.json') {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          version: '1.0.0',
          url: `http://127.0.0.1:${port}/hi0-runtime-v1-arm64.tar`,
          sizeBytes: payload.byteLength,
          sha256: opts?.overrideSha256 ?? actualSha,
          compression: 'none',
        }),
      );
      return;
    }

    if (url === '/hi0-runtime-v1-arm64.tar') {
      const range = req.headers.range;
      if (typeof range === 'string') {
        rangeRequests.push(range);
        const match = range.match(/^bytes=(\d+)-$/);
        if (match) {
          const start = Number(match[1]);
          if (start >= 0 && start < payload.byteLength) {
            const slice = payload.subarray(start);
            res.writeHead(206, {
              'Content-Type': 'application/x-tar',
              'Content-Length': String(slice.byteLength),
              'Content-Range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
              'Accept-Ranges': 'bytes',
            });
            res.end(slice);
            return;
          }
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/x-tar',
        'Content-Length': String(payload.byteLength),
        'Accept-Ranges': 'bytes',
      });
      res.end(payload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}`, rangeRequests };
}

test('RuntimeBootstrapManager skips download when local image already exists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-fast-'));
  let loadCalled = false;
  let ensureCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {
      loadCalled = true;
    },
    async ensureRunning() {
      ensureCalled = true;
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.imagePresent, true);
    assert.equal(loadCalled, false);
    assert.equal(ensureCalled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager reports need_container_cli when Apple container CLI is missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-nocli-'));
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return false;
    },
    async ensureSystemStarted() {
      throw new Error('should not be called');
    },
    async hasImage() {
      return false;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: false, waylandReady: false };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'need_container_cli');
    assert.equal(snap.ready, false);
    assert.equal(snap.containerCliInstalled, false);
    assert.equal(snap.errorCode, 'CONTAINER_CLI_MISSING');
    assert.equal(snap.canRetry, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager resumes partial downloads via HTTP Range, verifies SHA-256, imports, and cleans temp archive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-resume-'));
  const payload = Buffer.from('hi0-oci-image-fixture-payload-'.repeat(4096), 'utf8');
  const fixture = await startFixtureServer(payload);

  // Seed a partial download to verify HTTP Range resume
  const partPath = join(dir, 'hi0-runtime_v1-arm64.tar.part');
  const splitAt = 16_384;
  writeFileSync(partPath, payload.subarray(0, splitAt));

  let importedBytes: Buffer | null = null;
  let vmStarted = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive(tarPath) {
      importedBytes = readFileSync(tarPath);
    },
    async ensureRunning() {
      vmStarted = true;
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.percent, 100);
    assert.equal(vmStarted, true);
    assert.deepEqual(fixture.rangeRequests, [`bytes=${splitAt}-`]);
    assert.ok(importedBytes);
    assert.equal(Buffer.compare(importedBytes, payload), 0);
    assert.equal(existsSync(partPath), false, 'temporary .part archive should be cleaned after import');
  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager rejects tampered archive on SHA-256 mismatch and removes corrupted cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-badsha-'));
  const payload = Buffer.from('corrupted-or-tampered-payload-123456', 'utf8');
  const fixture = await startFixtureServer(payload, {
    overrideSha256: '0'.repeat(64),
  });

  let loadCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {
      loadCalled = true;
    },
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(snap.canRetry, true);
    assert.equal(loadCalled, false);
    assert.equal(existsSync(join(dir, 'hi0-runtime_v1-arm64.tar.part')), false);
  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hub server exposes GET /api/system/bootstrap and POST /api/system/bootstrap/start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-hub-'));
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };
  const bootstrap = new RuntimeBootstrapManager({ driver, cacheDir: dir });
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    bootstrap,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const before = (await (await fetch(`${hub.url}/api/system/bootstrap`, { headers: authHeaders })).json()) as {
      ok: boolean;
      bootstrap: { phase: string; ready: boolean };
    };
    assert.equal(before.ok, true);
    assert.equal(before.bootstrap.phase, 'idle');

    const startRes = (await (
      await fetch(`${hub.url}/api/system/bootstrap/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ forceRetry: true }),
      })
    ).json()) as { ok: boolean };
    assert.equal(startRes.ok, true);

    // Wait briefly for in-memory fast bootstrap to complete
    await new Promise((r) => setTimeout(r, 40));
    const after = (await (await fetch(`${hub.url}/api/system/bootstrap`, { headers: authHeaders })).json()) as {
      ok: boolean;
      bootstrap: { phase: string; ready: boolean };
    };
    assert.equal(after.ok, true);
    assert.equal(after.bootstrap.phase, 'ready');
    assert.equal(after.bootstrap.ready, true);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager transitions to error phase when getEngineDiagnostics throws and recovers on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-diag-err-'));
  let attempt = 0;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async getEngineDiagnostics() {
      attempt += 1;
      if (attempt === 1) {
        throw 'diagnostics daemon crashed';
      }
      return { available: true };
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'ENGINE_START_FAILED');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error?.includes('diagnostics daemon crashed'));

    const recovered = await mgr.start({ forceRetry: true });
    assert.equal(recovered.phase, 'ready');
    assert.equal(recovered.ready, true);
    assert.equal(recovered.error, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager transitions to error phase when checkContainerCli throws and recovers on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-cli-err-'));
  let attempt = 0;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('EACCES spawning container cli');
      }
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'ENGINE_START_FAILED');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error?.includes('EACCES spawning container cli'));

    const recovered = await mgr.start({ forceRetry: true });
    assert.equal(recovered.phase, 'ready');
    assert.equal(recovered.ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager transitions to error phase when hasImage throws and recovers on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-hasimg-err-'));
  let attempt = 0;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('image store locked');
      }
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'ENGINE_START_FAILED');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error?.includes('image store locked'));

    const recovered = await mgr.start({ forceRetry: true });
    assert.equal(recovered.phase, 'ready');
    assert.equal(recovered.ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager transitions to error phase when mkdirSync fails for cacheDir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-mkdir-err-'));
  const blockerFile = join(dir, 'not-a-directory');
  writeFileSync(blockerFile, 'blocker');
  const blockedCacheDir = join(blockerFile, 'cache');

  const payload = Buffer.from('hi0-mkdir-test-payload', 'utf8');
  const fixture = await startFixtureServer(payload);

  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: blockedCacheDir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
    });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'DOWNLOAD_FAILED');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error && !failed.error.includes('undefined'));
  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager transitions to error phase when computeFileSha256 throws and recovers on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-sha-err-'));
  const payload = Buffer.from('hi0-sha256-throw-payload-'.repeat(256), 'utf8');
  const fixture = await startFixtureServer(payload);
  const partPath = join(dir, 'hi0-runtime_v1-arm64.tar.part');
  let sabotaged = false;

  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
      onChange(snap) {
        if (snap.phase === 'verifying' && !sabotaged) {
          sabotaged = true;
          rmSync(partPath, { force: true });
        }
      },
    });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error && !failed.error.includes('undefined'));

    const recovered = await mgr.start({ forceRetry: true });
    assert.equal(recovered.phase, 'ready');
    assert.equal(recovered.ready, true);
  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager ignores late rejection after cancel() and resetToIdle()', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-stale-err-'));
  let rejectDiag!: (reason?: unknown) => void;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    getEngineDiagnostics() {
      return new Promise((_, reject) => {
        rejectDiag = reject;
      });
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const runPromise = mgr.start();
    assert.equal(mgr.getSnapshot().phase, 'checking');

    // Cancel and reject while stale: state must not transition to 'error'
    mgr.cancel();
    rejectDiag(new Error('late diagnostics error'));
    await runPromise;
    assert.equal(mgr.getSnapshot().phase, 'checking');
    assert.equal(mgr.getSnapshot().error, null);

    // Also verify resetToIdle() prevents stale rejection from overwriting 'idle'
    const runPromise2 = mgr.start();
    mgr.resetToIdle();
    rejectDiag(new Error('late error after reset'));
    await runPromise2;
    assert.equal(mgr.getSnapshot().phase, 'idle');
    assert.equal(mgr.getSnapshot().error, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager top-level fallback catches unexpected non-Error exceptions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-fallback-err-'));
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async getEngineDiagnostics() {
      return {
        get available(): boolean {
          throw undefined;
        },
      };
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const failed = await mgr.start();
    assert.equal(failed.phase, 'error');
    assert.equal(failed.ready, false);
    assert.equal(failed.canRetry, true);
    assert.equal(failed.errorCode, 'ENGINE_START_FAILED');
    assert.equal(failed.speedBps, 0);
    assert.equal(failed.etaSec, null);
    assert.ok(failed.error?.includes('意外错误'));
    assert.ok(!failed.error?.includes('undefined'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager reuses verified cached archive with zero archive fetches on retry after IMPORT_FAILED (fresh install and upgrade)', async () => {
  for (const mode of ['fresh', 'upgrade'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `hi0-bs-retry-${mode}-`));
    try {
      const payload = gzipSync(Buffer.from(`hi0-wsl-rootfs-${mode}-`.repeat(2048), 'utf8'));
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const archiveUrl = `https://dl.hi0.dev/runtime/v1/hi0-runtime-${mode}.tar.gz`;
      const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';

      let archiveFetchCount = 0;
      const fakeFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'amd64',
              format: 'wsl-rootfs',
              version: '1.2.0',
              url: archiveUrl,
              sizeBytes: payload.byteLength,
              sha256,
              compression: 'gzip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === archiveUrl) {
          archiveFetchCount += 1;
          return new Response(payload, {
            status: 200,
            headers: { 'Content-Length': String(payload.byteLength) },
          });
        }
        return new Response(null, { status: 404 });
      };

      let importAttempts = 0;
      const driver: RuntimeBootstrapDriver = {
        image: 'hi0-runtime:v1',
        runtime: 'wsl2',
        guestArch: 'amd64',
        imageFormat: 'wsl-rootfs',
        supportsGzipArchive: true,
        async checkContainerCli() {
          return true;
        },
        async ensureSystemStarted() {},
        async hasImage() {
          return mode === 'upgrade';
        },
        async loadImageArchive() {
          importAttempts += 1;
          if (importAttempts === 1) {
            throw new Error('transient WSL2 import failure');
          }
        },
        async ensureRunning() {
          return { vmRunning: true, waylandReady: true };
        },
        async reset() {
          return { vmRunning: true, waylandReady: true };
        },
      };

      const mgr = new RuntimeBootstrapManager({
        driver,
        cacheDir: dir,
        manifestUrl,
        fetchFn: fakeFetch,
      });

      const partPath = join(dir, 'hi0-runtime_v1-amd64.tar.gz.part');
      const chunksMetaPath = `${partPath}.chunks.json`;
      const stagedPath = join(dir, 'hi0-runtime_v1-amd64.staged.tar.gz');
      const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);

      if (mode === 'fresh') {
        // Attempt 1: downloads archive, verifies SHA-256, then fails during import -> partPath must stay on disk
        const snap1 = await mgr.start();
        assert.equal(snap1.phase, 'error');
        assert.equal(snap1.errorCode, 'IMPORT_FAILED');
        assert.equal(archiveFetchCount, 1);
        assert.equal(existsSync(partPath), true, `partPath must be preserved after IMPORT_FAILED (${mode})`);

        // Simulate parallel chunk metadata file left on disk alongside verified partPath
        writeFileSync(
          chunksMetaPath,
          JSON.stringify({ url: archiveUrl, totalBytes: payload.byteLength, chunkSize: 1024, done: [0], completed: true }),
          'utf8',
        );

        // Attempt 2: retry detects verified partPath -> ZERO archive fetches, imports immediately, then deletes partPath + chunks.json
        const snap2 = await mgr.start({ forceRetry: true });
        assert.equal(snap2.phase, 'ready');
        assert.equal(snap2.ready, true);
        assert.equal(archiveFetchCount, 1, `retry after IMPORT_FAILED must make zero archive fetches (${mode})`);
        assert.equal(importAttempts, 2);
        assert.equal(existsSync(partPath), false, `partPath should be cleaned after import succeeds (${mode})`);
        assert.equal(existsSync(chunksMetaPath), false, `.chunks.json should be cleaned after import succeeds (${mode})`);
      } else {
        // Boot 1 (upgrade): boots existing local image immediately and stages verified archive in background
        const boot1 = await mgr.start();
        assert.equal(boot1.phase, 'ready');
        assert.equal(boot1.ready, true);
        assert.equal(importAttempts, 0);
        await mgr.waitForBackgroundUpdate();
        assert.equal(archiveFetchCount, 1);
        assert.equal(existsSync(stagedPath), true, 'verified staged archive must exist after background stage');
        assert.equal(existsSync(stagedMetaPath), true, 'staged metadata must exist after background stage');

        // Boot 2: applies staged archive, fails during import -> staged archive & metadata must stay on disk
        const mgr2 = new RuntimeBootstrapManager({
          driver,
          cacheDir: dir,
          manifestUrl,
          fetchFn: fakeFetch,
        });
        const snap1 = await mgr2.start();
        assert.equal(snap1.phase, 'error');
        assert.equal(snap1.errorCode, 'IMPORT_FAILED');
        assert.equal(archiveFetchCount, 1, 'applying staged archive must make zero archive fetches');
        assert.equal(existsSync(stagedPath), true, 'staged archive must be preserved after IMPORT_FAILED');
        assert.equal(existsSync(stagedMetaPath), true, 'staged metadata must be preserved after IMPORT_FAILED');

        // Retry: re-verifies staged archive with ZERO archive fetches, imports, then deletes staged files
        const snap2 = await mgr2.start({ forceRetry: true });
        assert.equal(snap2.phase, 'ready');
        assert.equal(snap2.ready, true);
        assert.equal(archiveFetchCount, 1, 'retry after staged IMPORT_FAILED must make zero archive fetches');
        assert.equal(importAttempts, 2);
        assert.equal(existsSync(stagedPath), false, 'staged archive should be cleaned after import succeeds');
        assert.equal(existsSync(stagedMetaPath), false, 'staged metadata should be cleaned after import succeeds');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('RuntimeBootstrapManager passes .tar.gz directly to WslVmDriver.loadImageArchive without creating tarPath on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-direct-gz-'));
  try {
    const rawTar = Buffer.from('fake-wsl-rootfs-tar-content-'.repeat(1024), 'utf8');
    const gzPayload = gzipSync(rawTar);
    const sha256 = createHash('sha256').update(gzPayload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-amd64.tar.gz';

    const tarPath = join(dir, 'hi0-runtime_v1-amd64.tar');
    let importedArchivePath = '';
    let tarExistedDuringImport = true;

    const wslDriver = new WslVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'amd64',
      execWsl: async (args) => {
        if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
        if (args[0] === '--list' && args[1] === '--quiet') return { stdout: '', stderr: '' };
        if (args[0] === '--import') {
          importedArchivePath = args[3]!;
          tarExistedDuringImport = existsSync(tarPath);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    // Stub ensureRunning to avoid spawning real wsl.exe on Linux CI
    wslDriver.ensureRunning = async () => ({
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    });

    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'amd64',
              format: 'wsl-rootfs',
              version: '1.2.0',
              url: archiveUrl,
              sizeBytes: gzPayload.byteLength,
              sha256,
              compression: 'gzip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(gzPayload, {
          status: 200,
          headers: { 'Content-Length': String(gzPayload.byteLength) },
        });
      },
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.match(importedArchivePath, /\.tar\.gz\.part$/);
    assert.equal(tarExistedDuringImport, false, 'uncompressed .tar must never be created for WslVmDriver');
    assert.equal(existsSync(tarPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges preserves completed .chunks.json so retries do not truncate or re-fetch destPath', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dl-parallel-retry-'));
  try {
    const payload = Buffer.alloc(4096, 0x42);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    const destPath = join(dir, 'runtime.tar.gz.part');
    let rangeGets = 0;

    const fakeFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
        });
      }
      rangeGets += 1;
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${payload.length}`,
        },
      });
    };

    const res1 = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/runtime.tar.gz',
      destPath,
      fetchFn: fakeFetch,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
    });
    assert.equal(res1.completed, true);
    assert.equal(res1.downloadedBytes, payload.length);
    assert.equal(res1.sha256, createHash('sha256').update(payload).digest('hex'));
    assert.equal(rangeGets, 4);
    assert.equal(existsSync(`${destPath}.chunks.json`), true, '.chunks.json must be preserved with completed marker');
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);

    // Retry should see completed metadata and perform 0 Range GETs without truncating destPath (and omit inline sha256)
    const res2 = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/runtime.tar.gz',
      destPath,
      fetchFn: fakeFetch,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
    });
    assert.equal(res2.completed, true);
    assert.equal(res2.downloadedBytes, payload.length);
    assert.equal(res2.sha256, undefined);
    assert.equal(rangeGets, 4, 'retry must not re-fetch or truncate completed parallel download');
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager defaults to docker on Linux when driver.runtime is unset and recheck advances past need_container_cli', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-linux-recheck-'));
  let cliReady = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return cliReady;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };
  const bootstrap = new RuntimeBootstrapManager({ driver, cacheDir: dir });
  try {
    const initialSnap = bootstrap.getSnapshot();
    if (process.platform === 'linux') {
      assert.equal(initialSnap.runtimeEngine, 'docker');
    } else if (process.platform === 'win32') {
      assert.equal(initialSnap.runtimeEngine, 'wsl2');
    } else if (process.platform === 'darwin') {
      assert.equal(initialSnap.runtimeEngine, 'apple-container');
    }

    const first = await bootstrap.start();
    assert.equal(first.phase, 'need_container_cli');
    assert.equal(first.ready, false);

    cliReady = true;
    const retried = await bootstrap.start({ forceRetry: true });
    assert.equal(retried.phase, 'ready');
    assert.equal(retried.ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager deletes partial .tar file when gunzip fails mid-stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-gunzip-fail-'));
  // Build a valid gzip payload, then corrupt the trailing bytes so gunzip writes partial
  // decompressed output before failing with a CRC/unexpected-EOF error mid-stream.
  const rawPayload = Buffer.from('A'.repeat(256 * 1024), 'utf8');
  const validGzip = gzipSync(rawPayload);
  const truncatedGzip = validGzip.subarray(0, Math.max(20, validGzip.byteLength - 12));
  const truncatedSha = createHash('sha256').update(truncatedGzip).digest('hex');

  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/manifest.json') {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          version: '1.0.0',
          url: `http://127.0.0.1:${port}/hi0-runtime-v1-arm64.tar.gz`,
          sizeBytes: truncatedGzip.byteLength,
          sha256: truncatedSha,
          compression: 'gzip',
        }),
      );
      return;
    }
    if (url === '/hi0-runtime-v1-arm64.tar.gz') {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(truncatedGzip.byteLength),
      });
      res.end(truncatedGzip);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  let loadCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    supportsGzipArchive: false,
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {
      loadCalled = true;
    },
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: `http://127.0.0.1:${port}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`http://127.0.0.1:${port}/`),
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'IMPORT_FAILED');
    assert.equal(loadCalled, false);
    assert.equal(
      existsSync(join(dir, 'hi0-runtime_v1-arm64.tar')),
      false,
      'partial decompressed .tar file must be removed when gunzip fails',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager aborts AbortSignal passed to ensureSystemStarted and loadImageArchive on resetToIdle and forceRetry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-abort-cli-'));
  const payload = Buffer.from('hi0-abort-test-archive-payload', 'utf8');
  const fixture = await startFixtureServer(payload);

  try {
    // 1. resetToIdle() aborts ensureSystemStarted(signal)
    let engineSignal: AbortSignal | undefined;
    let engineStartedResolve!: () => void;
    const engineStartedPromise = new Promise<void>((resolve) => {
      engineStartedResolve = resolve;
    });

    const engineDriver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted(signal) {
        engineSignal = signal;
        engineStartedResolve();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr1 = new RuntimeBootstrapManager({ driver: engineDriver, cacheDir: dir });
    const run1 = mgr1.start();
    await engineStartedPromise;
    assert.ok(engineSignal, 'ensureSystemStarted must receive an AbortSignal');
    assert.equal(engineSignal.aborted, false);

    mgr1.resetToIdle();
    assert.equal(engineSignal.aborted, true, 'resetToIdle() must abort ensureSystemStarted signal');
    await run1;

    // 2. start({ forceRetry: true }) aborts in-flight loadImageArchive(tarPath, signal)
    let loadCallCount = 0;
    let firstLoadSignal: AbortSignal | undefined;
    let loadEnteredResolve!: () => void;
    const loadEnteredPromise = new Promise<void>((resolve) => {
      loadEnteredResolve = resolve;
    });

    const importDriver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive(_tarPath, signal) {
        loadCallCount += 1;
        if (loadCallCount === 1) {
          firstLoadSignal = signal;
          loadEnteredResolve();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr2 = new RuntimeBootstrapManager({
      driver: importDriver,
      cacheDir: dir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
    });
    const firstRun = mgr2.start();
    await loadEnteredPromise;
    assert.ok(firstLoadSignal, 'loadImageArchive must receive an AbortSignal');
    assert.equal(firstLoadSignal.aborted, false);

    const retrySnap = await mgr2.start({ forceRetry: true });
    await firstRun;
    assert.equal(
      firstLoadSignal.aborted,
      true,
      'start({ forceRetry: true }) must abort in-flight loadImageArchive signal',
    );
    assert.equal(retrySnap.phase, 'ready');
    assert.equal(loadCallCount, 2);
  } finally {
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager serializes concurrent forceRetry calls so the latest retry wins and at most one run executes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-concurrent-retry-'));
  const payload = Buffer.from('hi0-concurrent-retry-archive-payload', 'utf8');
  const sha256 = createHash('sha256').update(payload).digest('hex');

  try {
    const requestedManifests: string[] = [];
    let loadCallCount = 0;
    let activeLoads = 0;
    let maxConcurrentLoads = 0;
    let firstLoadSignal: AbortSignal | undefined;
    let loadEnteredResolve!: () => void;
    const loadEnteredPromise = new Promise<void>((resolve) => {
      loadEnteredResolve = resolve;
    });

    const fetchFn: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/manifest.json')) {
        requestedManifests.push(url);
        const archiveUrl = url.replace(/\/manifest\.json$/, '/hi0-runtime-v1-arm64.tar');
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            version: '1.0.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256,
            compression: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/hi0-runtime-v1-arm64.tar')) {
        return new Response(payload, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-tar',
            'Content-Length': String(payload.byteLength),
          },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      guestArch: 'arm64',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive(_tarPath, signal) {
        loadCallCount += 1;
        activeLoads += 1;
        maxConcurrentLoads = Math.max(maxConcurrentLoads, activeLoads);
        try {
          if (loadCallCount === 1) {
            firstLoadSignal = signal;
            loadEnteredResolve();
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          } else {
            await new Promise<void>((resolve) => setTimeout(resolve, 15));
          }
        } finally {
          activeLoads -= 1;
        }
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: 'https://dl.hi0.dev/runtime/initial/manifest.json',
      fetchFn,
      checkRemoteFreshness: false,
    });

    const firstRun = mgr.start();
    await loadEnteredPromise;
    assert.ok(firstLoadSignal);
    assert.equal(firstLoadSignal.aborted, false);

    // Fire two concurrent forceRetry calls with different manifestUrl options
    const retryA = mgr.start({
      forceRetry: true,
      manifestUrl: 'https://dl.hi0.dev/runtime/retry-a/manifest.json',
    });
    const retryB = mgr.start({
      forceRetry: true,
      manifestUrl: 'https://dl.hi0.dev/runtime/retry-b/manifest.json',
    });

    const [, , snapB] = await Promise.all([firstRun, retryA, retryB]);
    assert.equal(firstLoadSignal.aborted, true, 'initial in-flight run must be aborted');
    assert.equal(maxConcurrentLoads, 1, 'at most one run may execute loadImageArchive concurrently');
    assert.equal(loadCallCount, 2, 'superseded retryA must be coalesced without launching a run');
    assert.equal(
      requestedManifests.includes('https://dl.hi0.dev/runtime/retry-a/manifest.json'),
      false,
      'superseded retryA options must not be used',
    );
    assert.equal(
      requestedManifests.includes('https://dl.hi0.dev/runtime/retry-b/manifest.json'),
      true,
      'latest retryB options must win',
    );
    assert.equal(snapB.phase, 'ready');
    assert.equal(mgr.getSnapshot().phase, 'ready');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager deduplicates concurrent start() calls arriving while backgroundUpdatePromise is settling', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-concurrent-bg-'));
  try {
    let firstBgSignal: AbortSignal | undefined;
    let bgStartedResolve!: () => void;
    const bgStartedPromise = new Promise<void>((resolve) => {
      bgStartedResolve = resolve;
    });

    let ensureRunningCount = 0;
    let activeRuns = 0;
    let maxConcurrentRuns = 0;

    const fetchFn: typeof fetch = async (_input, init) => {
      const signal = init?.signal ?? undefined;
      if (!firstBgSignal) {
        firstBgSignal = signal;
        bgStartedResolve();
      }
      await new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return new Response('', { status: 500 });
    };

    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      guestArch: 'arm64',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        ensureRunningCount += 1;
        activeRuns += 1;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
        try {
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
          return { vmRunning: true, waylandReady: true };
        } finally {
          activeRuns -= 1;
        }
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: 'https://dl.hi0.dev/runtime/bg/manifest.json',
      fetchFn,
      checkRemoteFreshness: true,
    });

    const initialSnap = await mgr.start();
    assert.equal(initialSnap.phase, 'ready');
    await bgStartedPromise;
    assert.ok(firstBgSignal);
    assert.equal(firstBgSignal.aborted, false);

    // Simulate VM dropping to error while backgroundUpdatePromise is still pending
    mgr.reconcileVmStatus({ vmRunning: false, waylandReady: false });
    assert.equal(mgr.getSnapshot().phase, 'error');

    // Two concurrent start() calls should cancel the background update and share a single run()
    const [snap1, snap2] = await Promise.all([mgr.start(), mgr.start()]);
    assert.equal(firstBgSignal.aborted, true, 'background update must be cancelled before starting');
    assert.equal(maxConcurrentRuns, 1, 'concurrent start() calls during background update must not overlap');
    assert.equal(ensureRunningCount, 2, 'only one restart run should execute after initial start');
    assert.equal(snap1.phase, 'ready');
    assert.equal(snap2.phase, 'ready');

    mgr.cancel();
    await mgr.waitForBackgroundUpdate();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager resetToIdle() cancels a pending forceRetry waiting on an in-flight run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-reset-pending-retry-'));
  try {
    let ensureSystemStartedCount = 0;
    let firstRunEnteredResolve!: () => void;
    const firstRunEnteredPromise = new Promise<void>((resolve) => {
      firstRunEnteredResolve = resolve;
    });
    let releaseFirstRunResolve!: () => void;
    const releaseFirstRunPromise = new Promise<void>((resolve) => {
      releaseFirstRunResolve = resolve;
    });

    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      guestArch: 'arm64',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted(signal) {
        ensureSystemStartedCount += 1;
        if (ensureSystemStartedCount === 1) {
          firstRunEnteredResolve();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          // Simulate async teardown before the first run settles
          await releaseFirstRunPromise;
          throw new Error('aborted');
        }
      },
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      checkRemoteFreshness: false,
    });

    const firstRun = mgr.start();
    await firstRunEnteredPromise;

    // Start forceRetry (aborts firstRun and awaits its teardown)
    const pendingRetry = mgr.start({ forceRetry: true });
    // Call resetToIdle() while forceRetry is still waiting for firstRun to settle
    const resetSnap = mgr.resetToIdle();
    assert.equal(resetSnap.phase, 'idle');

    // Now allow firstRun to finish settling
    releaseFirstRunResolve();

    const [retrySnap] = await Promise.all([pendingRetry, firstRun]);
    assert.equal(ensureSystemStartedCount, 1, 'pending forceRetry must not launch a new run after resetToIdle()');
    assert.equal(retrySnap.phase, 'idle');
    assert.equal(mgr.getSnapshot().phase, 'idle');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver sets supportsGzipArchive=true and streams verified .tar.gz via stdin without creating uncompressed .tar on disk, and keeps -i for uncompressed .tar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-docker-gz-'));
  try {
    const rawTar = Buffer.from('fake-docker-oci-tar-payload-'.repeat(1024), 'utf8');
    const gzPayload = gzipSync(rawTar);
    const sha256 = createHash('sha256').update(gzPayload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.tar.gz';

    const tarPath = join(dir, 'hi0-runtime_v1-amd64.tar');
    const capturedPath = join(dir, 'captured-docker-gz-stdin.tar');
    let spawnedArgs: string[] = [];
    let tarExistedDuringImport = true;
    const execCalls: string[][] = [];

    const dockerDriver = new DockerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'amd64',
      execCli: async (args) => {
        execCalls.push(args);
        if (args[0] === 'info') return '27.0.0\n';
        if (args[0] === 'image' && args[1] === 'inspect') {
          throw new Error('No such image');
        }
        return 'Loaded image: hi0-runtime:v1\n';
      },
      spawnCli: (args) => {
        spawnedArgs = args;
        tarExistedDuringImport = existsSync(tarPath);
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedPath,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      },
    });
    assert.equal(dockerDriver.supportsGzipArchive, true);
    dockerDriver.checkContainerCli = async () => true;
    dockerDriver.ensureRunning = async () => ({
      runtime: 'docker',
      vmName: dockerDriver.vmName,
      image: dockerDriver.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: dockerDriver.workspaceDir,
      apps: [],
    });

    const mgr = new RuntimeBootstrapManager({
      driver: dockerDriver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'amd64',
              format: 'oci',
              version: '1.2.0',
              url: archiveUrl,
              sizeBytes: gzPayload.byteLength,
              sha256,
              compression: 'gzip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(gzPayload, {
          status: 200,
          headers: { 'Content-Length': String(gzPayload.byteLength) },
        });
      },
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.deepEqual(spawnedArgs, ['load']);
    assert.equal(tarExistedDuringImport, false, 'uncompressed .tar must never be created for DockerVmDriver');
    assert.equal(existsSync(tarPath), false);
    assert.equal(Buffer.compare(readFileSync(capturedPath), rawTar), 0);

    // Uncompressed .tar still uses `docker load -i <tarPath>`
    const rawTarFile = join(dir, 'plain.tar');
    writeFileSync(rawTarFile, rawTar);
    await dockerDriver.loadImageArchive(rawTarFile);
    assert.ok(execCalls.some((args) => args[0] === 'load' && args[1] === '-i' && args[2] === rawTarFile));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver streams gunzipped .tar.gz via stdin without creating uncompressed .tar on disk, and keeps -i for uncompressed .tar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-apple-gz-'));
  try {
    const rawTar = Buffer.from('fake-apple-oci-tar-payload-'.repeat(1024), 'utf8');
    const gzPayload = gzipSync(rawTar);
    const sha256 = createHash('sha256').update(gzPayload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.gz';

    const tarPath = join(dir, 'hi0-runtime_v1-arm64.tar');
    const capturedPath = join(dir, 'captured-stdin.tar');
    let spawnedArgs: string[] = [];
    let tarExistedDuringImport = true;
    const execCalls: string[][] = [];

    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'arm64',
      execContainer: async (args) => {
        execCalls.push(args);
        if (args[0] === 'system' && args[1] === 'status') return 'running\n';
        if (args[0] === 'image' && args[1] === 'inspect') {
          throw new Error('not found');
        }
        return '';
      },
      spawnContainer: (args) => {
        spawnedArgs = args;
        tarExistedDuringImport = existsSync(tarPath);
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedPath,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      },
    });
    assert.equal(appleDriver.supportsGzipArchive, true);
    appleDriver.checkContainerCli = async () => true;
    appleDriver.ensureRunning = async () => ({
      runtime: 'apple-container',
      vmName: appleDriver.vmName,
      image: appleDriver.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: appleDriver.workspaceDir,
      apps: [],
    });

    const mgr = new RuntimeBootstrapManager({
      driver: appleDriver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              format: 'oci',
              version: '1.2.0',
              url: archiveUrl,
              sizeBytes: gzPayload.byteLength,
              sha256,
              compression: 'gzip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(gzPayload, {
          status: 200,
          headers: { 'Content-Length': String(gzPayload.byteLength) },
        });
      },
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.deepEqual(spawnedArgs, ['image', 'load']);
    assert.equal(tarExistedDuringImport, false, 'uncompressed .tar must never be created for AppleContainerVmDriver');
    assert.equal(existsSync(tarPath), false);
    assert.equal(Buffer.compare(readFileSync(capturedPath), rawTar), 0);

    // Also verify legacy uncompressed .tar archive still invokes `container image load -i <tarPath>`
    const plainTarPath = join(dir, 'legacy.tar');
    writeFileSync(plainTarPath, rawTar);
    await appleDriver.loadImageArchive(plainTarPath);
    assert.deepEqual(execCalls.at(-1), ['image', 'load', '-i', plainTarPath]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.loadImageArchive handles async spawn ENOENT without unhandledRejection and tears down streams', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-apple-spawn-enoent-'));
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    const gzPath = join(dir, 'hi0-runtime-v1-arm64.tar.gz');
    const rawTar = Buffer.from('fake-apple-oci-tar-payload-'.repeat(4096), 'utf8');
    writeFileSync(gzPath, gzipSync(rawTar));

    const spawnErr = Object.assign(new Error('spawn container ENOENT'), {
      code: 'ENOENT',
      errno: -2,
      syscall: 'spawn container',
      path: 'container',
    });

    const captured: { stdin: Writable | null } = { stdin: null };
    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'arm64',
      spawnContainer: () => {
        const fakeChild = new EventEmitter() as EventEmitter & {
          stdin: Writable;
          stdout: PassThrough;
          stderr: PassThrough;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          killed: boolean;
          pid: number | undefined;
          kill: () => boolean;
        };
        let scheduledError = false;
        fakeChild.stdin = new Writable({
          write(_chunk, _encoding, callback) {
            if (!scheduledError) {
              scheduledError = true;
              // Emit async ENOENT while pipeline is actively waiting on stdin backpressure
              setTimeout(() => {
                fakeChild.emit('error', spawnErr);
              }, 10);
            }
            // Intentionally hold callback so pipeline stays active until aborted by child 'error'
            void callback;
          },
        });
        captured.stdin = fakeChild.stdin;
        fakeChild.stdout = new PassThrough();
        fakeChild.stderr = new PassThrough();
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.killed = false;
        fakeChild.pid = undefined;
        fakeChild.kill = () => {
          fakeChild.killed = true;
          return true;
        };
        return fakeChild as unknown as ChildProcess;
      },
    });

    await assert.rejects(
      () => appleDriver.loadImageArchive(gzPath),
      (err: unknown) => {
        assert.equal(err, spawnErr);
        return true;
      },
    );

    // Yield a macrotask so any deferred unhandledRejection would fire before asserting
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
    assert.equal(unhandledRejections.length, 0, 'must not emit process unhandledRejection');
    assert.equal(captured.stdin?.destroyed, true, 'pipeline must destroy child.stdin on early spawn error');
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver.loadImageArchive preserves AbortError when caller signal aborts mid-stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-apple-abort-'));
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    const gzPath = join(dir, 'hi0-runtime-v1-arm64.tar.gz');
    const rawTar = Buffer.from('fake-apple-oci-tar-payload-'.repeat(4096), 'utf8');
    writeFileSync(gzPath, gzipSync(rawTar));

    const ac = new AbortController();
    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'arm64',
      spawnContainer: () => {
        const fakeChild = new EventEmitter() as EventEmitter & {
          stdin: Writable;
          stdout: PassThrough;
          stderr: PassThrough;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          killed: boolean;
          pid: number | undefined;
          kill: () => boolean;
        };
        let aborted = false;
        fakeChild.stdin = new Writable({
          write(_chunk, _encoding, callback) {
            if (!aborted) {
              aborted = true;
              setTimeout(() => ac.abort(), 10);
            }
            void callback;
          },
        });
        fakeChild.stdout = new PassThrough();
        fakeChild.stderr = new PassThrough();
        fakeChild.exitCode = null;
        fakeChild.signalCode = null;
        fakeChild.killed = false;
        fakeChild.pid = undefined;
        fakeChild.kill = () => {
          if (!fakeChild.killed) {
            fakeChild.killed = true;
            fakeChild.signalCode = 'SIGTERM';
            setImmediate(() => fakeChild.emit('close', null, 'SIGTERM'));
          }
          return true;
        };
        return fakeChild as unknown as ChildProcess;
      },
    });

    await assert.rejects(
      () => appleDriver.loadImageArchive(gzPath, ac.signal),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, 'AbortError');
        return true;
      },
    );

    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
    assert.equal(unhandledRejections.length, 0, 'must not emit process unhandledRejection on caller abort');
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager rejects corrupted resumed download with CHECKSUM_MISMATCH before loadImageArchive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-resume-badsha-'));
  const payload = Buffer.from('hi0-oci-resume-corrupt-payload-'.repeat(1024), 'utf8');
  const fixture = await startFixtureServer(payload);

  // Seed a corrupted prefix so HTTP Range resume completes with wrong bytes
  const partPath = join(dir, 'hi0-runtime_v1-arm64.tar.part');
  const splitAt = 4096;
  writeFileSync(partPath, Buffer.alloc(splitAt, 0xff));

  let loadCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {
      loadCalled = true;
    },
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: `${fixture.baseUrl}/manifest.json`,
      validateDownloadUrl: (u) => u.startsWith(`${fixture.baseUrl}/`),
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(loadCalled, false);
    assert.equal(existsSync(partPath), false);
  } finally {
    await new Promise<void>((resolveClose) => fixture.server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scripts/export-runtime-image.sh produces zstd archives by default and supports HI0_OCI_COMPRESSION=gzip', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'hi0-export-oci-test-'));
  try {
    const fakeBin = join(dir, 'bin');
    const outDirZstd = join(dir, 'out-zstd');
    const outDirGzip = join(dir, 'out-gzip');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(outDirZstd, { recursive: true });
    mkdirSync(outDirGzip, { recursive: true });

    const stubDocker = join(fakeBin, 'docker');
    writeFileSync(
      stubDocker,
      `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  save)
    shift
    out=""
    if [[ "\${1:-}" == "-o" ]]; then
      out="$2"
      shift 2
    fi
    if [[ -n "$out" ]]; then
      printf 'fake-oci-tar-stream-payload-1234567890' > "$out"
    else
      printf 'fake-oci-tar-stream-payload-1234567890'
    fi
    exit 0
    ;;
  create)
    printf 'fake-container-id-123\n'
    exit 0
    ;;
  export)
    shift
    if [[ "\${1:-}" == "-o" ]]; then
      printf 'fake-wsl-rootfs-tar-payload-1234567890' > "$2"
    else
      printf 'fake-wsl-rootfs-tar-payload-1234567890'
    fi
    exit 0
    ;;
  rm)
    exit 0
    ;;
esac
exit 1
`,
      'utf8',
    );
    chmodSync(stubDocker, 0o755);

    const zstdArgsLog = join(dir, 'zstd-args.log');
    const stubZstd = join(fakeBin, 'zstd');
    writeFileSync(
      stubZstd,
      `#!${process.execPath}
const fs = require('node:fs');
const zlib = require('node:zlib');
const rawArgs = process.argv.slice(2);
if (process.env.HI0_TEST_ZSTD_ARGS_LOG) {
  fs.appendFileSync(process.env.HI0_TEST_ZSTD_ARGS_LOG, rawArgs.join(' ') + '\\n', 'utf8');
}
const levelArg = rawArgs.find((a) => /^-[0-9]+$/.test(a));
const level = levelArg ? Number(levelArg.slice(1)) : undefined;
const args = rawArgs.filter((a) => !a.startsWith('-'));
const input = args.length > 0 ? fs.createReadStream(args[0]) : process.stdin;
const opts = level !== undefined ? { params: { [zlib.constants.ZSTD_c_compressionLevel]: level } } : undefined;
input.pipe(zlib.createZstdCompress(opts)).pipe(process.stdout);
`,
      'utf8',
    );
    chmodSync(stubZstd, 0o755);

    const scriptPath = resolve(import.meta.dirname, '../../../scripts/export-runtime-image.sh');

    // 1. Default HI0_OCI_COMPRESSION (zstd) produces .tar.zst at default level 6 for both OCI and WSL2 rootfs
    const cleanEnv = { ...process.env };
    delete cleanEnv.HI0_OCI_COMPRESSION;
    delete cleanEnv.HI0_ZSTD_LEVEL;
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HI0_TEST_ZSTD_ARGS_LOG: zstdArgsLog,
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'both',
        HI0_RUNTIME_ARCH: 'amd64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_RELEASE_OUT_DIR: outDirZstd,
      },
      stdio: 'pipe',
    });

    const defaultZstdCalls = readFileSync(zstdArgsLog, 'utf8').trim().split('\n');
    assert.equal(defaultZstdCalls.length, 2, 'expected two zstd invocations for HI0_EXPORT_FORMAT=both');
    for (const call of defaultZstdCalls) {
      assert.match(call, /(?:^|\s)-6(?:\s|$)/, `expected default zstd level -6, got: ${call}`);
    }

    const zstOciPath = join(outDirZstd, 'hi0-runtime-v1-amd64.tar.zst');
    const zstWslPath = join(outDirZstd, 'hi0-runtime-v1-amd64-rootfs.tar.zst');
    const zstManifestPath = join(outDirZstd, 'manifest.json');
    assert.equal(existsSync(zstOciPath), true, 'expected .tar.zst OCI archive');
    assert.equal(existsSync(`${zstOciPath}.sha256`), true, 'expected OCI .sha256 sidecar');
    assert.equal(existsSync(zstWslPath), true, 'expected .tar.zst WSL2 rootfs archive');
    assert.equal(existsSync(`${zstWslPath}.sha256`), true, 'expected WSL2 .sha256 sidecar');
    assert.equal(existsSync(zstManifestPath), true, 'expected manifest.json');

    const zstOciBytes = readFileSync(zstOciPath);
    const zstWslBytes = readFileSync(zstWslPath);
    assert.equal(zstdDecompressSync(zstOciBytes).toString('utf8'), 'fake-oci-tar-stream-payload-1234567890');
    assert.equal(zstdDecompressSync(zstWslBytes).toString('utf8'), 'fake-wsl-rootfs-tar-payload-1234567890');

    const expectedOciSha = createHash('sha256').update(zstOciBytes).digest('hex');
    const expectedWslSha = createHash('sha256').update(zstWslBytes).digest('hex');
    assert.equal(readFileSync(`${zstOciPath}.sha256`, 'utf8').trim(), `${expectedOciSha}  hi0-runtime-v1-amd64.tar.zst`);
    assert.equal(
      readFileSync(`${zstWslPath}.sha256`, 'utf8').trim(),
      `${expectedWslSha}  hi0-runtime-v1-amd64-rootfs.tar.zst`,
    );

    const zstManifest = JSON.parse(readFileSync(zstManifestPath, 'utf8')) as {
      compression?: string;
      url?: string;
      sha256?: string;
      sizeBytes?: number;
      platforms?: Record<string, { compression?: string; url?: string; sha256?: string; sizeBytes?: number }>;
    };
    assert.equal(zstManifest.platforms?.['linux/amd64:oci']?.compression, 'zstd');
    assert.equal(zstManifest.platforms?.['linux/amd64:oci']?.sha256, expectedOciSha);
    assert.match(zstManifest.platforms?.['linux/amd64:oci']?.url ?? '', /hi0-runtime-v1-amd64\.tar\.zst$/);
    assert.equal(zstManifest.platforms?.['linux/amd64:wsl-rootfs']?.compression, 'zstd');
    assert.equal(zstManifest.platforms?.['linux/amd64:wsl-rootfs']?.sha256, expectedWslSha);
    assert.match(
      zstManifest.platforms?.['linux/amd64:wsl-rootfs']?.url ?? '',
      /hi0-runtime-v1-amd64-rootfs\.tar\.zst$/,
    );

    // 2. Explicit HI0_OCI_COMPRESSION=gzip produces backward-compatible .tar.gz archives and manifest
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'oci',
        HI0_OCI_COMPRESSION: 'gzip',
        HI0_RUNTIME_ARCH: 'arm64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_RELEASE_OUT_DIR: outDirGzip,
      },
      stdio: 'pipe',
    });

    const gzPath = join(outDirGzip, 'hi0-runtime-v1-arm64.tar.gz');
    const gzBytes = readFileSync(gzPath);
    assert.equal(gunzipSync(gzBytes).toString('utf8'), 'fake-oci-tar-stream-payload-1234567890');
    const expectedGzSha = createHash('sha256').update(gzBytes).digest('hex');
    assert.equal(readFileSync(`${gzPath}.sha256`, 'utf8').trim(), `${expectedGzSha}  hi0-runtime-v1-arm64.tar.gz`);
    const gzManifest = JSON.parse(readFileSync(join(outDirGzip, 'manifest.json'), 'utf8')) as {
      compression?: string;
      url?: string;
      sha256?: string;
      sizeBytes?: number;
      platforms?: Record<string, { compression?: string; url?: string; sha256?: string; sizeBytes?: number }>;
    };
    assert.equal(gzManifest.compression, 'gzip');
    assert.equal(gzManifest.sha256, expectedGzSha);
    assert.equal(gzManifest.sizeBytes, gzBytes.byteLength);
    assert.match(gzManifest.url ?? '', /hi0-runtime-v1-arm64\.tar\.gz$/);
    assert.equal(gzManifest.platforms?.['linux/arm64:oci']?.compression, 'gzip');
    assert.equal(gzManifest.platforms?.['linux/arm64:oci']?.sha256, expectedGzSha);

    // 3. Explicit HI0_ZSTD_LEVEL=19 passes -19 and preserves SHA-256 sidecar & manifest parity
    const outDirZstd19 = join(dir, 'out-zstd-19');
    const zstd19ArgsLog = join(dir, 'zstd-19-args.log');
    mkdirSync(outDirZstd19, { recursive: true });
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        HI0_TEST_ZSTD_ARGS_LOG: zstd19ArgsLog,
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'both',
        HI0_ZSTD_LEVEL: '19',
        HI0_RUNTIME_ARCH: 'amd64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_RELEASE_OUT_DIR: outDirZstd19,
      },
      stdio: 'pipe',
    });

    const level19Calls = readFileSync(zstd19ArgsLog, 'utf8').trim().split('\n');
    assert.equal(level19Calls.length, 2, 'expected two zstd invocations at level 19');
    for (const call of level19Calls) {
      assert.match(call, /(?:^|\s)-19(?:\s|$)/, `expected zstd level -19, got: ${call}`);
    }

    const zst19OciPath = join(outDirZstd19, 'hi0-runtime-v1-amd64.tar.zst');
    const zst19WslPath = join(outDirZstd19, 'hi0-runtime-v1-amd64-rootfs.tar.zst');
    const zst19OciBytes = readFileSync(zst19OciPath);
    const zst19WslBytes = readFileSync(zst19WslPath);
    assert.equal(zstdDecompressSync(zst19OciBytes).toString('utf8'), 'fake-oci-tar-stream-payload-1234567890');
    assert.equal(zstdDecompressSync(zst19WslBytes).toString('utf8'), 'fake-wsl-rootfs-tar-payload-1234567890');
    const expected19OciSha = createHash('sha256').update(zst19OciBytes).digest('hex');
    const expected19WslSha = createHash('sha256').update(zst19WslBytes).digest('hex');
    assert.equal(
      readFileSync(`${zst19OciPath}.sha256`, 'utf8').trim(),
      `${expected19OciSha}  hi0-runtime-v1-amd64.tar.zst`,
    );
    assert.equal(
      readFileSync(`${zst19WslPath}.sha256`, 'utf8').trim(),
      `${expected19WslSha}  hi0-runtime-v1-amd64-rootfs.tar.zst`,
    );
    const zst19Manifest = JSON.parse(readFileSync(join(outDirZstd19, 'manifest.json'), 'utf8')) as {
      platforms?: Record<string, { compression?: string; sha256?: string; sizeBytes?: number }>;
    };
    assert.equal(zst19Manifest.platforms?.['linux/amd64:oci']?.sha256, expected19OciSha);
    assert.equal(zst19Manifest.platforms?.['linux/amd64:oci']?.sizeBytes, zst19OciBytes.byteLength);
    assert.equal(zst19Manifest.platforms?.['linux/amd64:wsl-rootfs']?.sha256, expected19WslSha);
    assert.equal(zst19Manifest.platforms?.['linux/amd64:wsl-rootfs']?.sizeBytes, zst19WslBytes.byteLength);

    // 4. Invalid HI0_ZSTD_LEVEL values are rejected before exporting
    for (const invalidLevel of ['0', '20', '22', '-1', '08', 'abc']) {
      const badLevelDir = join(dir, `out-bad-${invalidLevel.replace(/[^a-z0-9]/gi, '_')}`);
      mkdirSync(badLevelDir, { recursive: true });
      assert.throws(() => {
        execFileSync('bash', [scriptPath], {
          env: {
            ...cleanEnv,
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            HI0_EXPORT_ENGINE: 'docker',
            HI0_EXPORT_FORMAT: 'oci',
            HI0_ZSTD_LEVEL: invalidLevel,
            HI0_RUNTIME_ARCH: 'amd64',
            HI0_VM_IMAGE: 'hi0-runtime:v1',
            HI0_RELEASE_OUT_DIR: badLevelDir,
          },
          stdio: 'pipe',
        });
      }, /HI0_ZSTD_LEVEL/);
      assert.equal(existsSync(join(badLevelDir, 'hi0-runtime-v1-amd64.tar.zst')), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scripts/export-runtime-image.sh builds wsl-vhdx with ext4 /etc/wsl.conf hardening verification and rejects missing hardening', () => {
  if (process.platform !== 'linux') return;
  const hasE2fsTools =
    (existsSync('/sbin/mke2fs') || existsSync('/usr/sbin/mke2fs') || existsSync('/opt/android-sdk/platform-tools/mke2fs')) &&
    (existsSync('/sbin/debugfs') || existsSync('/usr/sbin/debugfs'));
  if (!hasE2fsTools) return;

  const dir = mkdtempSync(join(tmpdir(), 'hi0-export-vhdx-test-'));
  try {
    const fakeBin = join(dir, 'bin');
    const outDir = join(dir, 'out');
    const rootfsFixture = join(dir, 'fixture-rootfs');
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(join(rootfsFixture, 'etc'), { recursive: true });

    const validWslConf = '[automount]\nenabled = false\n\n[interop]\nenabled = false\nappendWindowsPath = false\n';
    writeFileSync(join(rootfsFixture, 'etc', 'wsl.conf'), validWslConf, 'utf8');

    const stubDocker = join(fakeBin, 'docker');
    writeFileSync(
      stubDocker,
      `#!/usr/bin/env bash
set -euo pipefail
case "\${1:-}" in
  create)
    echo "fake-cid-123"
    ;;
  export)
    tar -cf - -C "$HI0_TEST_ROOTFS_DIR" .
    ;;
  rm)
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
`,
      'utf8',
    );
    chmodSync(stubDocker, 0o755);

    const stubQemuImg = join(fakeBin, 'qemu-img');
    writeFileSync(
      stubQemuImg,
      `#!/usr/bin/env bash
set -euo pipefail
# Verify expected subformat=dynamic flag and copy raw image to destination vhdx
if [[ "$*" != *"convert -f raw -O vhdx -o subformat=dynamic"* ]]; then
  echo "Unexpected qemu-img args: $*" >&2
  exit 1
fi
src="\${@: -2:1}"
dst="\${@: -1:1}"
cp "$src" "$dst"
`,
      'utf8',
    );
    chmodSync(stubQemuImg, 0o755);

    const vhdxZstdArgsLog = join(dir, 'vhdx-zstd-args.log');
    const stubZstd = join(fakeBin, 'zstd');
    writeFileSync(
      stubZstd,
      `#!${process.execPath}
const fs = require('node:fs');
const zlib = require('node:zlib');
const rawArgs = process.argv.slice(2);
if (process.env.HI0_TEST_ZSTD_ARGS_LOG) {
  fs.appendFileSync(process.env.HI0_TEST_ZSTD_ARGS_LOG, rawArgs.join(' ') + '\\n', 'utf8');
}
const args = rawArgs.filter((a) => !a.startsWith('-'));
const input = args.length > 0 ? fs.createReadStream(args[0]) : process.stdin;
input.pipe(zlib.createZstdCompress()).pipe(process.stdout);
`,
      'utf8',
    );
    chmodSync(stubZstd, 0o755);

    const scriptPath = resolve(import.meta.dirname, '../../../scripts/export-runtime-image.sh');
    const cleanVhdxEnv = { ...process.env };
    delete cleanVhdxEnv.HI0_OCI_COMPRESSION;
    delete cleanVhdxEnv.HI0_ZSTD_LEVEL;

    // 1. Default HI0_OCI_COMPRESSION (zstd) produces .vhdx.zst at default level 6 with matching sidecar & manifest
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanVhdxEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin:/sbin:/usr/sbin'}`,
        HI0_TEST_ZSTD_ARGS_LOG: vhdxZstdArgsLog,
        HI0_TEST_ROOTFS_DIR: rootfsFixture,
        HI0_ALLOW_UNPRIVILEGED_VHDX_TEST: '1',
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'wsl-vhdx',
        HI0_RUNTIME_ARCH: 'amd64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_VHDX_SIZE_MB: '8',
        HI0_RELEASE_OUT_DIR: outDir,
      },
      stdio: 'pipe',
    });

    assert.match(readFileSync(vhdxZstdArgsLog, 'utf8').trim(), /(?:^|\s)-6(?:\s|$)/);

    const vhdxZstPath = join(outDir, 'hi0-runtime-v1-amd64.vhdx.zst');
    const shaPath = `${vhdxZstPath}.sha256`;
    const manifestPath = join(outDir, 'manifest.json');
    assert.equal(existsSync(vhdxZstPath), true, 'expected hi0-runtime-v1-amd64.vhdx.zst');
    assert.equal(existsSync(shaPath), true, 'expected .vhdx.zst.sha256 sidecar');
    const zstBytes = readFileSync(vhdxZstPath);
    const expectedSha = createHash('sha256').update(zstBytes).digest('hex');
    assert.equal(readFileSync(shaPath, 'utf8').trim(), `${expectedSha}  hi0-runtime-v1-amd64.vhdx.zst`);

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      platforms?: Record<
        string,
        {
          format?: string;
          compression?: string;
          sha256?: string;
          sizeBytes?: number;
          uncompressedSizeBytes?: number;
          url?: string;
        }
      >;
    };
    const entry = manifest.platforms?.['linux/amd64:wsl-vhdx'];
    assert.ok(entry, 'manifest must contain linux/amd64:wsl-vhdx');
    assert.equal(entry.format, 'wsl-vhdx');
    assert.equal(entry.compression, 'zstd');
    assert.equal(entry.sha256, expectedSha);
    assert.equal(entry.sizeBytes, zstBytes.byteLength);
    assert.ok(typeof entry.uncompressedSizeBytes === 'number' && entry.uncompressedSizeBytes > 0);
    assert.equal(zstdDecompressSync(zstBytes).byteLength, entry.uncompressedSizeBytes);
    assert.match(entry.url ?? '', /hi0-runtime-v1-amd64\.vhdx\.zst$/);

    // 2. Explicit HI0_OCI_COMPRESSION=gzip still produces .vhdx.gz for rollback/backward compatibility
    const gzOutDir = join(dir, 'gz-out');
    mkdirSync(gzOutDir, { recursive: true });
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanVhdxEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin:/sbin:/usr/sbin'}`,
        HI0_TEST_ROOTFS_DIR: rootfsFixture,
        HI0_ALLOW_UNPRIVILEGED_VHDX_TEST: '1',
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'wsl-vhdx',
        HI0_OCI_COMPRESSION: 'gzip',
        HI0_RUNTIME_ARCH: 'amd64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_VHDX_SIZE_MB: '8',
        HI0_RELEASE_OUT_DIR: gzOutDir,
      },
      stdio: 'pipe',
    });
    const vhdxGzPath = join(gzOutDir, 'hi0-runtime-v1-amd64.vhdx.gz');
    assert.equal(existsSync(vhdxGzPath), true, 'expected hi0-runtime-v1-amd64.vhdx.gz');
    const gzManifest = JSON.parse(readFileSync(join(gzOutDir, 'manifest.json'), 'utf8')) as {
      platforms?: Record<string, { compression?: string; url?: string }>;
    };
    assert.equal(gzManifest.platforms?.['linux/amd64:wsl-vhdx']?.compression, 'gzip');
    assert.match(gzManifest.platforms?.['linux/amd64:wsl-vhdx']?.url ?? '', /hi0-runtime-v1-amd64\.vhdx\.gz$/);

    // 2b. Explicit HI0_ZSTD_LEVEL=19 passes -19 for wsl-vhdx and maintains SHA-256 sidecar & manifest parity
    const zst19OutDir = join(dir, 'zst19-out');
    const vhdxZstd19ArgsLog = join(dir, 'vhdx-zstd-19-args.log');
    mkdirSync(zst19OutDir, { recursive: true });
    execFileSync('bash', [scriptPath], {
      env: {
        ...cleanVhdxEnv,
        PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin:/sbin:/usr/sbin'}`,
        HI0_TEST_ZSTD_ARGS_LOG: vhdxZstd19ArgsLog,
        HI0_TEST_ROOTFS_DIR: rootfsFixture,
        HI0_ALLOW_UNPRIVILEGED_VHDX_TEST: '1',
        HI0_EXPORT_ENGINE: 'docker',
        HI0_EXPORT_FORMAT: 'wsl-vhdx',
        HI0_ZSTD_LEVEL: '19',
        HI0_RUNTIME_ARCH: 'amd64',
        HI0_VM_IMAGE: 'hi0-runtime:v1',
        HI0_VHDX_SIZE_MB: '8',
        HI0_RELEASE_OUT_DIR: zst19OutDir,
      },
      stdio: 'pipe',
    });
    assert.match(readFileSync(vhdxZstd19ArgsLog, 'utf8').trim(), /(?:^|\s)-19(?:\s|$)/);
    const vhdxZst19Path = join(zst19OutDir, 'hi0-runtime-v1-amd64.vhdx.zst');
    const vhdxZst19Bytes = readFileSync(vhdxZst19Path);
    const expectedVhdx19Sha = createHash('sha256').update(vhdxZst19Bytes).digest('hex');
    assert.equal(
      readFileSync(`${vhdxZst19Path}.sha256`, 'utf8').trim(),
      `${expectedVhdx19Sha}  hi0-runtime-v1-amd64.vhdx.zst`,
    );
    const zst19VhdxManifest = JSON.parse(readFileSync(join(zst19OutDir, 'manifest.json'), 'utf8')) as {
      platforms?: Record<
        string,
        { compression?: string; sha256?: string; sizeBytes?: number; uncompressedSizeBytes?: number }
      >;
    };
    const entry19 = zst19VhdxManifest.platforms?.['linux/amd64:wsl-vhdx'];
    assert.equal(entry19?.compression, 'zstd');
    assert.equal(entry19?.sha256, expectedVhdx19Sha);
    assert.equal(entry19?.sizeBytes, vhdxZst19Bytes.byteLength);
    assert.equal(zstdDecompressSync(vhdxZst19Bytes).byteLength, entry19?.uncompressedSizeBytes);

    // 2c. Invalid HI0_ZSTD_LEVEL is rejected for wsl-vhdx
    const badVhdxLevelDir = join(dir, 'bad-vhdx-level-out');
    mkdirSync(badVhdxLevelDir, { recursive: true });
    assert.throws(() => {
      execFileSync('bash', [scriptPath], {
        env: {
          ...cleanVhdxEnv,
          PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin:/sbin:/usr/sbin'}`,
          HI0_TEST_ROOTFS_DIR: rootfsFixture,
          HI0_ALLOW_UNPRIVILEGED_VHDX_TEST: '1',
          HI0_EXPORT_ENGINE: 'docker',
          HI0_EXPORT_FORMAT: 'wsl-vhdx',
          HI0_ZSTD_LEVEL: '20',
          HI0_RUNTIME_ARCH: 'amd64',
          HI0_VM_IMAGE: 'hi0-runtime:v1',
          HI0_VHDX_SIZE_MB: '8',
          HI0_RELEASE_OUT_DIR: badVhdxLevelDir,
        },
        stdio: 'pipe',
      });
    }, /HI0_ZSTD_LEVEL/);
    assert.equal(existsSync(join(badVhdxLevelDir, 'hi0-runtime-v1-amd64.vhdx.zst')), false);

    // 3. Tamper /etc/wsl.conf so automount is enabled and verify export fails before publishing
    writeFileSync(
      join(rootfsFixture, 'etc', 'wsl.conf'),
      '[automount]\nenabled = true\n\n[interop]\nenabled = false\nappendWindowsPath = false\n',
      'utf8',
    );
    const badOutDir = join(dir, 'bad-out');
    mkdirSync(badOutDir, { recursive: true });
    assert.throws(() => {
      execFileSync('bash', [scriptPath], {
        env: {
          ...cleanVhdxEnv,
          PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin:/sbin:/usr/sbin'}`,
          HI0_TEST_ROOTFS_DIR: rootfsFixture,
          HI0_ALLOW_UNPRIVILEGED_VHDX_TEST: '1',
          HI0_EXPORT_ENGINE: 'docker',
          HI0_EXPORT_FORMAT: 'wsl-vhdx',
          HI0_RUNTIME_ARCH: 'amd64',
          HI0_VM_IMAGE: 'hi0-runtime:v1',
          HI0_VHDX_SIZE_MB: '8',
          HI0_RELEASE_OUT_DIR: badOutDir,
        },
        stdio: 'pipe',
      });
    }, /automount|enabled/i);
    assert.equal(existsSync(join(badOutDir, 'hi0-runtime-v1-amd64.vhdx.zst')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.github/workflows/build-windows.yml aligns runtime-amd64 jobs with zstd OCI/WSL2 rootfs and VHDX archive filenames', () => {
  const workflowPath = resolve(import.meta.dirname, '../../../.github/workflows/build-windows.yml');
  const workflow = readFileSync(workflowPath, 'utf8').replace(/\r\n/g, '\n');

  const extractJobSection = (jobName: string): string => {
    const startMatch = new RegExp(`^  ${jobName}:\\n`, 'm').exec(workflow);
    assert.ok(startMatch, `expected job '${jobName}' in build-windows.yml`);
    const afterStart = workflow.slice(startMatch.index + startMatch[0].length);
    const nextJobMatch = /^  [a-zA-Z0-9_-]+:\n/m.exec(afterStart);
    return nextJobMatch ? afterStart.slice(0, nextJobMatch.index) : afterStart;
  };

  const buildJob = extractJobSection('build-runtime-amd64');
  const publishJob = extractJobSection('publish-runtime-amd64');

  // Install zstd and pin zstd compression + level 19 + all formats explicitly in the export step
  assert.match(buildJob, /apt-get install -y --no-install-recommends e2fsprogs qemu-utils zstd\b/);
  assert.match(buildJob, /^\s+HI0_EXPORT_FORMAT:\s*all$/m);
  assert.match(buildJob, /^\s+HI0_OCI_COMPRESSION:\s*zstd$/m);
  assert.match(buildJob, /^\s+HI0_ZSTD_LEVEL:\s*['"]?19['"]?$/m);

  // build-runtime-amd64 verifies and uploads .tar.zst, -rootfs.tar.zst, and .vhdx.zst
  assert.match(
    buildJob,
    /sha256sum -c hi0-runtime-v1-amd64\.tar\.zst\.sha256 hi0-runtime-v1-amd64-rootfs\.tar\.zst\.sha256 hi0-runtime-v1-amd64\.vhdx\.zst\.sha256\b/,
  );
  assert.match(buildJob, /"linux\/amd64:oci",\s*"hi0-runtime-v1-amd64\.tar\.zst",\s*"zstd"/);
  assert.match(buildJob, /"linux\/amd64:wsl-rootfs",\s*"hi0-runtime-v1-amd64-rootfs\.tar\.zst",\s*"zstd"/);
  assert.match(buildJob, /"linux\/amd64:wsl-vhdx",\s*"hi0-runtime-v1-amd64\.vhdx\.zst",\s*"zstd"/);

  // publish-runtime-amd64 verifies, attests, and publishes .tar.zst, -rootfs.tar.zst, and .vhdx.zst
  assert.match(publishJob, /"linux\/amd64:oci":\s*"hi0-runtime-v1-amd64\.tar\.zst"/);
  assert.match(publishJob, /"linux\/amd64:wsl-rootfs":\s*"hi0-runtime-v1-amd64-rootfs\.tar\.zst"/);
  assert.match(publishJob, /"linux\/amd64:wsl-vhdx":\s*"hi0-runtime-v1-amd64\.vhdx\.zst"/);

  // Neither job may reference uncompressed hi0-runtime-v1-amd64.tar
  assert.doesNotMatch(
    buildJob,
    /hi0-runtime-v1-amd64\.tar(?!\.zst)/,
    'build-runtime-amd64 must not reference uncompressed hi0-runtime-v1-amd64.tar',
  );
  assert.doesNotMatch(
    publishJob,
    /hi0-runtime-v1-amd64\.tar(?!\.zst)/,
    'publish-runtime-amd64 must not reference uncompressed hi0-runtime-v1-amd64.tar',
  );
});

test('RuntimeBootstrapManager cold boot with existing local image reaches ready immediately without waiting for stalled remote manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-stalled-manifest-'));
  let ensureRunningCalledAt = 0;
  let manifestFetchStarted = false;
  let manifestAborted = false;

  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {
      throw new Error('loadImageArchive must not be called on fast local boot');
    },
    async ensureRunning() {
      ensureRunningCalledAt = Date.now();
      assert.equal(manifestFetchStarted, false, 'driver.ensureRunning must be called before manifest fetch starts');
      return { vmRunning: true, waylandReady: true };
    },
  };

  const stalledFetch: typeof fetch = (_input, init) => {
    manifestFetchStarted = true;
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => {
        manifestAborted = true;
        reject(new Error('Aborted'));
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  try {
    const startMs = Date.now();
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: stalledFetch,
      checkRemoteFreshness: true,
      freshnessCheckTimeoutMs: 5_000,
    });

    const snap = await mgr.start();
    const elapsedMs = Date.now() - startMs;

    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.ok(ensureRunningCalledAt > 0);
    assert.ok(
      elapsedMs < 1_000,
      `cold boot with local image must not wait for 5000ms freshnessCheckTimeoutMs (took ${elapsedMs}ms)`,
    );

    // Cleanly abort the stalled background freshness check via cancel()
    mgr.cancel();
    await mgr.waitForBackgroundUpdate();
    assert.equal(manifestAborted, true, 'cancel() must abort in-flight background manifest check');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager stages verified update in background after ready and applies it on next cold boot with zero network requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bg-stage-'));
  const payloadV2 = Buffer.from('verified-v1.2.0-runtime-image-payload-'.repeat(256), 'utf8');
  const shaV2 = createHash('sha256').update(payloadV2).digest('hex');
  const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
  const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar';

  let manifestFetches = 0;
  let archiveFetches = 0;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === manifestUrl) {
      manifestFetches += 1;
      return new Response(
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          format: 'oci',
          version: '1.2.0',
          url: archiveUrl,
          sizeBytes: payloadV2.byteLength,
          sha256: shaV2,
          compression: 'none',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === archiveUrl) {
      archiveFetches += 1;
      return new Response(payloadV2, {
        status: 200,
        headers: { 'Content-Length': String(payloadV2.byteLength) },
      });
    }
    return new Response(null, { status: 404 });
  };

  let loadCalls = 0;
  let importedBytes: Buffer | null = null;
  let ensureCalls = 0;
  let resetCalls = 0;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive(tarPath) {
      loadCalls += 1;
      importedBytes = readFileSync(tarPath);
    },
    async ensureRunning() {
      ensureCalls += 1;
      return { vmRunning: true, waylandReady: true };
    },
    async reset() {
      resetCalls += 1;
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    // Boot 1: boots local image immediately without calling loadImageArchive or reset
    const observedPhasesAfterReady: string[] = [];
    let sawReady = false;
    const mgr1 = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      onChange(snapshot) {
        if (sawReady) {
          observedPhasesAfterReady.push(snapshot.phase);
        }
        if (snapshot.phase === 'ready') {
          sawReady = true;
        }
      },
    });

    const boot1 = await mgr1.start();
    assert.equal(boot1.phase, 'ready');
    assert.equal(boot1.ready, true);
    assert.equal(ensureCalls, 1);
    assert.equal(loadCalls, 0);
    assert.equal(resetCalls, 0);

    // Wait for background worker to finish staging
    await mgr1.waitForBackgroundUpdate();
    const afterBg = mgr1.getSnapshot();
    assert.equal(afterBg.phase, 'ready', 'background staging must not alter active phase');
    assert.equal(afterBg.ready, true, 'background staging must keep ready=true');
    assert.equal(afterBg.backgroundUpdateStatus, 'staged');
    assert.equal(afterBg.stagedUpdateReady, true);
    assert.equal(afterBg.stagedUpdateVersion, '1.2.0');
    assert.equal(afterBg.stagedUpdateSha256, shaV2);
    assert.equal(loadCalls, 0, 'background worker must never call loadImageArchive');
    assert.equal(resetCalls, 0, 'background worker must never call driver.reset');
    assert.ok(
      observedPhasesAfterReady.every((p) => p === 'ready'),
      `background staging must keep phase=ready (saw: ${observedPhasesAfterReady.join(', ')})`,
    );
    assert.equal(manifestFetches, 1);
    assert.equal(archiveFetches, 1);

    const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    const stagedArchivePath = join(dir, 'hi0-runtime_v1-arm64.staged.tar');
    assert.equal(existsSync(stagedMetaPath), true);
    assert.equal(existsSync(stagedArchivePath), true);

    // Boot 2: applies verified staged archive with ZERO network requests, updates state, deletes staged files, calls reset()
    let boot2NetworkCalls = 0;
    const mgr2 = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async () => {
        boot2NetworkCalls += 1;
        throw new Error('Boot 2 must not make any network requests when applying staged update');
      },
    });
    assert.equal(mgr2.getSnapshot().stagedUpdateReady, true);
    assert.equal(mgr2.getSnapshot().stagedUpdateVersion, '1.2.0');

    const boot2 = await mgr2.start();
    assert.equal(boot2.phase, 'ready');
    assert.equal(boot2.ready, true);
    assert.equal(boot2NetworkCalls, 0, 'cold boot applying staged archive must make zero network requests');
    assert.equal(loadCalls, 1);
    assert.equal(resetCalls, 1);
    assert.equal(ensureCalls, 1);
    assert.ok(importedBytes);
    assert.equal(Buffer.compare(importedBytes, payloadV2), 0);
    assert.equal(boot2.installedImageVersion, '1.2.0');
    assert.equal(boot2.installedImageSha256, shaV2);
    assert.equal(boot2.stagedUpdateReady, false);
    assert.equal(boot2.stagedUpdateVersion, null);
    assert.equal(boot2.stagedUpdateSha256, null);
    assert.equal(existsSync(stagedMetaPath), false, 'staged metadata must be deleted after import');
    assert.equal(existsSync(stagedArchivePath), false, 'staged archive must be deleted after import');
    assert.equal(existsSync(join(dir, RUNTIME_IMAGE_STATE_FILENAME)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager deletes tampered staged archive on cold boot and falls back to booting local image', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-tampered-staged-'));
  const stagedArchiveFilename = 'hi0-runtime_v1-arm64.staged.tar';
  const stagedArchivePath = join(dir, stagedArchiveFilename);
  const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);

  // Write a tampered archive whose SHA-256 does not match the staged metadata
  writeFileSync(stagedArchivePath, Buffer.from('tampered-archive-bytes', 'utf8'));
  writeFileSync(
    stagedMetaPath,
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'arm64',
      format: 'oci',
      version: '1.2.0',
      sha256: 'a'.repeat(64),
      archiveFilename: stagedArchiveFilename,
      sizeBytes: 22,
      compression: 'none',
      stagedAt: new Date().toISOString(),
    }),
    'utf8',
  );

  let loadCalls = 0;
  let ensureCalls = 0;
  let resetCalls = 0;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {
      loadCalls += 1;
    },
    async ensureRunning() {
      ensureCalls += 1;
      return { vmRunning: true, waylandReady: true };
    },
    async reset() {
      resetCalls += 1;
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      checkRemoteFreshness: false,
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.stagedUpdateReady, false);
    assert.equal(snap.stagedUpdateVersion, null);
    assert.equal(snap.stagedUpdateSha256, null);
    assert.equal(loadCalls, 0, 'tampered staged archive must never be imported');
    assert.equal(resetCalls, 0, 'tampered staged archive must not call reset');
    assert.equal(ensureCalls, 1, 'must fall back to booting existing local image via ensureRunning');
    assert.equal(existsSync(stagedArchivePath), false, 'tampered staged archive must be deleted immediately');
    assert.equal(existsSync(stagedMetaPath), false, 'tampered staged metadata must be deleted immediately');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager resetToIdle aborts in-flight background download cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bg-reset-'));
  const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
  const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar';

  let downloadAborted = false;
  let downloadStartedResolve!: () => void;
  const downloadStarted = new Promise<void>((resolve) => {
    downloadStartedResolve = resolve;
  });

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === manifestUrl) {
      return new Response(
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          format: 'oci',
          version: '1.3.0',
          url: archiveUrl,
          sizeBytes: 1024,
          sha256: 'b'.repeat(64),
          compression: 'none',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    downloadStartedResolve();
    return new Promise<Response>((_resolve, reject) => {
      const onAbort = () => {
        downloadAborted = true;
        reject(new Error('Aborted'));
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    await downloadStarted;

    const resetSnap = mgr.resetToIdle();
    await mgr.waitForBackgroundUpdate();
    assert.equal(downloadAborted, true, 'resetToIdle() must abort in-flight background download');
    assert.equal(resetSnap.phase, 'idle');
    assert.equal(mgr.getSnapshot().phase, 'idle');
    assert.equal(mgr.getSnapshot().stagedUpdateReady, false);
    assert.equal(existsSync(join(dir, STAGED_RUNTIME_UPDATE_FILENAME)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager imports bundled offline OCI image with zero network calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bundled-'));
  const bundledDir = join(dir, 'bundled-images');
  mkdirSync(bundledDir, { recursive: true });
  const payload = Buffer.from('hi0-offline-bundled-oci-archive-'.repeat(512), 'utf8');
  const sha = createHash('sha256').update(payload).digest('hex');
  const tarName = 'hi0-runtime-v1-arm64.tar';
  writeFileSync(join(bundledDir, tarName), payload);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'arm64',
      format: 'oci',
      version: '1.2.0',
      url: `https://dl.hi0.dev/runtime/v1/${tarName}`,
      sizeBytes: payload.byteLength,
      sha256: sha,
      compression: 'none',
    }),
  );

  let importedBytes: Buffer | null = null;
  let fetchCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive(tarPath) {
      importedBytes = readFileSync(tarPath);
    },
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const discovered = discoverBundledRuntimeImage({
      image: 'hi0-runtime:v1',
      arch: 'arm64',
      format: 'oci',
      bundledImageDir: bundledDir,
      searchDefaultDirs: false,
    });
    assert.ok(discovered);
    assert.equal(discovered.manifest.version, '1.2.0');

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(dir, 'cache'),
      bundledImageDir: bundledDir,
      fetchFn: (async () => {
        fetchCalled = true;
        throw new Error('network fetch must not be called when bundled image exists');
      }) as typeof fetch,
    });
    assert.equal(mgr.getSnapshot().bundledImageAvailable, true);

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.sourceKind, 'bundled');
    assert.equal(snap.installedImageVersion, '1.2.0');
    assert.equal(fetchCalled, false);
    assert.ok(importedBytes);
    assert.equal(Buffer.compare(importedBytes, payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager decompresses bundled gzip WSL2 rootfs and upgrades outdated local images offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bundled-wsl-'));
  const bundledDir = join(dir, 'bundled-images');
  const cacheDir = join(dir, 'cache');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const rawTar = Buffer.from('hi0-offline-wsl-rootfs-v2-'.repeat(512), 'utf8');
  const gzPayload = gzipSync(rawTar);
  const gzSha = createHash('sha256').update(gzPayload).digest('hex');
  const gzName = 'hi0-runtime-v1-amd64-rootfs.tar.gz';
  writeFileSync(join(bundledDir, gzName), gzPayload);
  writeFileSync(`${join(bundledDir, gzName)}.sha256`, `${gzSha}  ${gzName}\n`);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      platforms: {
        'linux/amd64:wsl-rootfs': {
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-rootfs',
          version: '2.0.0',
          file: gzName,
          sha256: gzSha,
          compression: 'gzip',
        },
      },
    }),
  );

  // Pretend older 1.1.0 image is already installed
  writeFileSync(
    join(cacheDir, 'runtime-image-state.json'),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: 'a'.repeat(64),
      importedAt: new Date(0).toISOString(),
    }),
  );

  let importedTar: Buffer | null = null;
  let ensureRunningCalled = false;
  let resetCalled = false;
  let fetchCalled = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    runtime: 'wsl2',
    guestArch: 'amd64',
    imageFormat: 'wsl-rootfs',
    swapsInstanceOnImport: true,
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive(tarPath) {
      importedTar = readFileSync(tarPath);
    },
    async ensureRunning() {
      ensureRunningCalled = true;
      return { vmRunning: true, waylandReady: true };
    },
    async reset() {
      resetCalled = true;
      throw new Error('reset() must not be called when driver sets swapsInstanceOnImport=true');
    },
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir,
      bundledImageDir: bundledDir,
      fetchFn: (async () => {
        fetchCalled = true;
        throw new Error('network fetch must not be called for bundled offline upgrade');
      }) as typeof fetch,
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.sourceKind, 'bundled');
    assert.equal(snap.installedImageVersion, '2.0.0');
    assert.equal(ensureRunningCalled, true);
    assert.equal(resetCalled, false);
    assert.equal(fetchCalled, false);
    assert.ok(importedTar);
    assert.equal(Buffer.compare(importedTar, rawTar), 0);
    assert.equal(existsSync(join(cacheDir, 'hi0-runtime_v1-amd64.bundled.tar')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager + WslVmDriver: cold-boot staged update deletes staged archive, skips reset(), and boots new distro to ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-staged-'));
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const rawTarV2 = Buffer.from('hi0-wsl-staged-rootfs-v2-'.repeat(512), 'utf8');
  const gzPayloadV2 = gzipSync(rawTarV2);
  const shaV2 = createHash('sha256').update(gzPayloadV2).digest('hex');
  const stagedArchiveFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
  const stagedArchivePath = join(cacheDir, stagedArchiveFilename);
  const stagedMetaPath = join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME);

  // Pretend older 1.1.0 image is installed and 1.2.0 is already staged on disk
  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: 'a'.repeat(64),
      importedAt: new Date(0).toISOString(),
    }),
  );
  writeFileSync(stagedArchivePath, gzPayloadV2);
  writeFileSync(
    stagedMetaPath,
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.2.0',
      sha256: shaV2,
      archiveFilename: stagedArchiveFilename,
      sizeBytes: gzPayloadV2.byteLength,
      compression: 'gzip',
      stagedAt: new Date().toISOString(),
    }),
  );

  const wslCalls: string[][] = [];
  const registeredDistros = new Set<string>();
  let importArchiveExisted = false;
  let ensureCalls = 0;
  let resetCalls = 0;
  let lastVmRunning = false;

  const wslDriver = new WslVmDriver({
    baseDataDir: dataDir,
    guestArch: 'amd64',
    execWsl: async (args) => {
      wslCalls.push([...args]);
      if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
      if (args[0] === '--list' && args[1] === '--quiet') {
        return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
      }
      if (args[0] === '--import') {
        const distroName = args[1]!;
        const archivePath = args[3]!;
        importArchiveExisted = existsSync(archivePath);
        registeredDistros.add(distroName);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const initialDistroName = wslDriver.distroName;
  registeredDistros.add(initialDistroName);

  const origReset = wslDriver.reset.bind(wslDriver);
  wslDriver.reset = async () => {
    resetCalls += 1;
    return origReset();
  };
  wslDriver.ensureRunning = async () => {
    ensureCalls += 1;
    const vmRunning = registeredDistros.has(wslDriver.distroName);
    lastVmRunning = vmRunning;
    return {
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning,
      waylandReady: vmRunning,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    };
  };

  try {
    assert.equal(wslDriver.swapsInstanceOnImport, true);

    let networkCalls = 0;
    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir,
      fetchFn: (async () => {
        networkCalls += 1;
        throw new Error('cold-boot staged update must not make any network requests');
      }) as typeof fetch,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(lastVmRunning, true);
    assert.equal(networkCalls, 0);
    assert.equal(snap.installedImageVersion, '1.2.0');
    assert.equal(snap.installedImageSha256, shaV2);
    assert.equal(snap.stagedUpdateReady, false);
    assert.equal(importArchiveExisted, true);
    assert.equal(existsSync(stagedArchivePath), false, 'staged archive must be deleted after import');
    assert.equal(existsSync(stagedMetaPath), false, 'staged metadata must be deleted after import');
    assert.equal(ensureCalls, 1, 'ensureRunning() must be called after atomic WSL2 import');
    assert.equal(resetCalls, 0, 'reset() must not be called when WslVmDriver swaps distro atomically');
    assert.notEqual(wslDriver.distroName, initialDistroName, 'WslVmDriver must swap to a new timestamped distro slot');

    const importCalls = wslCalls.filter((c) => c[0] === '--import');
    assert.equal(importCalls.length, 1, 'wsl.exe --import must execute exactly once');

    const unregisteredDistros = wslCalls.filter((c) => c[0] === '--unregister').map((c) => c[1]);
    assert.ok(unregisteredDistros.includes(initialDistroName), 'old managed distro should be retired');
    assert.equal(
      unregisteredDistros.includes(wslDriver.distroName),
      false,
      'newly imported active distro must never be unregistered',
    );
    assert.equal(registeredDistros.has(wslDriver.distroName), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager + WslVmDriver: bundled offline upgrade imports once and does not unregister active distro', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-bundled-'));
  const bundledDir = join(dir, 'bundled-images');
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const rawTarV2 = Buffer.from('hi0-wsl-bundled-rootfs-v2-'.repeat(512), 'utf8');
  const gzPayloadV2 = gzipSync(rawTarV2);
  const gzSha = createHash('sha256').update(gzPayloadV2).digest('hex');
  const gzName = 'hi0-runtime-v1-amd64-rootfs.tar.gz';
  writeFileSync(join(bundledDir, gzName), gzPayloadV2);
  writeFileSync(`${join(bundledDir, gzName)}.sha256`, `${gzSha}  ${gzName}\n`);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      platforms: {
        'linux/amd64:wsl-rootfs': {
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-rootfs',
          version: '2.0.0',
          file: gzName,
          sha256: gzSha,
          compression: 'gzip',
        },
      },
    }),
  );

  // Pretend older 1.1.0 image is already installed
  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: 'a'.repeat(64),
      importedAt: new Date(0).toISOString(),
    }),
  );

  const wslCalls: string[][] = [];
  const registeredDistros = new Set<string>();
  let ensureCalls = 0;
  let resetCalls = 0;

  const wslDriver = new WslVmDriver({
    baseDataDir: dataDir,
    guestArch: 'amd64',
    execWsl: async (args) => {
      wslCalls.push([...args]);
      if (args[0] === '--status') return { stdout: 'Default Version: 2\n', stderr: '' };
      if (args[0] === '--list' && args[1] === '--quiet') {
        return { stdout: `${Array.from(registeredDistros).join('\n')}\n`, stderr: '' };
      }
      if (args[0] === '--import') {
        registeredDistros.add(args[1]!);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });

  const initialDistroName = wslDriver.distroName;
  registeredDistros.add(initialDistroName);

  const origReset = wslDriver.reset.bind(wslDriver);
  wslDriver.reset = async () => {
    resetCalls += 1;
    return origReset();
  };
  wslDriver.ensureRunning = async () => {
    ensureCalls += 1;
    const vmRunning = registeredDistros.has(wslDriver.distroName);
    return {
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning,
      waylandReady: vmRunning,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    };
  };

  try {
    let networkCalls = 0;
    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir,
      bundledImageDir: bundledDir,
      fetchFn: (async () => {
        networkCalls += 1;
        throw new Error('bundled offline upgrade must not make any network requests');
      }) as typeof fetch,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.sourceKind, 'bundled');
    assert.equal(snap.installedImageVersion, '2.0.0');
    assert.equal(networkCalls, 0);
    assert.equal(ensureCalls, 1);
    assert.equal(resetCalls, 0);
    assert.notEqual(wslDriver.distroName, initialDistroName);

    const importCalls = wslCalls.filter((c) => c[0] === '--import');
    assert.equal(importCalls.length, 1, 'wsl.exe --import must execute exactly once on bundled upgrade');

    const unregisteredDistros = wslCalls.filter((c) => c[0] === '--unregister').map((c) => c[1]);
    assert.ok(unregisteredDistros.includes(initialDistroName), 'old managed distro should be retired');
    assert.equal(
      unregisteredDistros.includes(wslDriver.distroName),
      false,
      'newly imported active distro must never be unregistered',
    );
    assert.equal(registeredDistros.has(wslDriver.distroName), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Hub persists voiceBootstrapCompletedAt via /api/space/voice-bootstrap/complete and resets via /reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-vb-persist-'));
  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
  });

  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };
    const initial = (await (
      await fetch(`${hub.url}/api/space`, { headers: authHeaders })
    ).json()) as { ok: boolean; voiceBootstrapCompletedAt: string | null };
    assert.equal(initial.ok, true);
    assert.equal(initial.voiceBootstrapCompletedAt, null);

    const stamp = '2026-12-24T12:34:56.000Z';
    const completeRes = (await (
      await fetch(`${hub.url}/api/space/voice-bootstrap/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ completedAt: stamp }),
      })
    ).json()) as { ok: boolean; voiceBootstrapCompletedAt: string | null };
    assert.equal(completeRes.ok, true);
    assert.equal(completeRes.voiceBootstrapCompletedAt, stamp);

    const afterComplete = (await (
      await fetch(`${hub.url}/api/space`, { headers: authHeaders })
    ).json()) as { ok: boolean; voiceBootstrapCompletedAt: string | null };
    assert.equal(afterComplete.voiceBootstrapCompletedAt, stamp);

    const resetRes = (await (
      await fetch(`${hub.url}/api/space/voice-bootstrap/reset`, {
        method: 'POST',
        headers: authHeaders,
      })
    ).json()) as { ok: boolean; voiceBootstrapCompletedAt: string | null };
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.voiceBootstrapCompletedAt, null);

    const afterReset = (await (
      await fetch(`${hub.url}/api/space`, { headers: authHeaders })
    ).json()) as { ok: boolean; voiceBootstrapCompletedAt: string | null };
    assert.equal(afterReset.voiceBootstrapCompletedAt, null);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager rejects untrusted manifest URLs and blocks 302 redirects to loopback probe server or disallowed hosts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-ssrf-guard-'));
  const probeHits: string[] = [];
  const probeServer = createServer((req, res) => {
    probeHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'Content-Length': '32', 'Accept-Ranges': 'bytes' });
    res.end(Buffer.alloc(32, 0x55));
  });
  await new Promise<void>((resolveListen) => probeServer.listen(0, '127.0.0.1', () => resolveListen()));
  const probeAddr = probeServer.address();
  const probePort = typeof probeAddr === 'object' && probeAddr ? probeAddr.port : 0;

  const makeDriver = (): RuntimeBootstrapDriver => ({
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return false;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  });

  try {
    // 1. Untrusted initial URL in remote manifest is rejected before any archive fetch
    const requestedForUntrustedManifest: string[] = [];
    const mgr1 = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: join(dir, 'case1'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input) => {
        const url = String(input);
        requestedForUntrustedManifest.push(url);
        if (url === 'https://dl.hi0.dev/runtime/v1/manifest.json') {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '1.2.0',
              url: `http://127.0.0.1:${probePort}/internal-probe-canary`,
              sizeBytes: 32,
              sha256: '0'.repeat(64),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Should not fetch untrusted manifest archive URL ${url}`);
      },
    });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.errorCode, 'MANIFEST_FETCH_FAILED');
    assert.deepEqual(requestedForUntrustedManifest, ['https://dl.hi0.dev/runtime/v1/manifest.json']);

    // 2. 302 redirect from official archive URL to loopback probe server is blocked with 0 probe hits
    const requestedForRedirect: string[] = [];
    const mgr2 = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: join(dir, 'case2'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input, init) => {
        const url = String(input);
        requestedForRedirect.push(url);
        if (url === 'https://dl.hi0.dev/runtime/v1/manifest.json') {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '1.2.0',
              url: 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar',
              sizeBytes: 32 * 1024 * 1024,
              sha256: '0'.repeat(64),
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        assert.equal(init?.redirect, 'manual');
        if (url === 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar') {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${probePort}/internal-probe-canary` },
          });
        }
        throw new Error(`Should never request redirected target ${url}`);
      },
    });
    const snap2 = await mgr2.start();
    assert.equal(snap2.phase, 'error');
    assert.equal(snap2.errorCode, 'DOWNLOAD_FAILED');
    assert.equal(
      requestedForRedirect.some((u) => u.includes('127.0.0.1')),
      false,
      'Must never follow redirect to loopback probe server',
    );
    assert.equal(probeHits.length, 0, 'Zero requests may reach the loopback probe server');

    // 3. Legitimate GitHub Releases -> objects.githubusercontent.com HTTPS redirect succeeds
    const validPayload = Buffer.from('verified-cdn-runtime-image-payload', 'utf8');
    const validSha = createHash('sha256').update(validPayload).digest('hex');
    const cdnRequested: string[] = [];
    const mgr3 = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: join(dir, 'case3'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input, init) => {
        const url = String(input);
        cdnRequested.push(url);
        if (url === 'https://dl.hi0.dev/runtime/v1/manifest.json') {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '1.2.0',
              url: 'https://github.com/Rowtion/hi0-computer/releases/download/v1.2.0/hi0-runtime-v1-arm64.tar',
              sizeBytes: validPayload.byteLength,
              sha256: validSha,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        assert.equal(init?.redirect, 'manual');
        if (url.startsWith('https://github.com/')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://objects.githubusercontent.com/hi0/runtime.tar' },
          });
        }
        assert.equal(url, 'https://objects.githubusercontent.com/hi0/runtime.tar');
        return new Response(validPayload, {
          status: 200,
          headers: { 'Content-Length': String(validPayload.byteLength) },
        });
      },
    });
    const snap3 = await mgr3.start();
    assert.equal(snap3.phase, 'ready');
    assert.ok(cdnRequested.includes('https://objects.githubusercontent.com/hi0/runtime.tar'));
  } finally {
    await new Promise<void>((resolveClose) => probeServer.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppleContainerVmDriver sets supportsZstdArchive=true and streams zstd-decompressed .tar.zst via stdin without intermediate .tar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-apple-zst-'));
  try {
    const rawTar = Buffer.from('fake-apple-oci-zstd-tar-payload-'.repeat(1024), 'utf8');
    const zstPayload = zstdCompressSync(rawTar);
    const sha256 = createHash('sha256').update(zstPayload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst';

    const tarPath = join(dir, 'hi0-runtime_v1-arm64.tar');
    const capturedPath = join(dir, 'captured-zstd-stdin.tar');
    let spawnedArgs: string[] = [];
    let tarExistedDuringImport = true;

    const appleDriver = new AppleContainerVmDriver({
      baseDataDir: join(dir, 'data'),
      guestArch: 'arm64',
      execContainer: async (args) => {
        if (args[0] === 'system' && args[1] === 'status') return 'running\n';
        if (args[0] === 'image' && args[1] === 'inspect') {
          throw new Error('not found');
        }
        return '';
      },
      spawnContainer: (args) => {
        spawnedArgs = args;
        tarExistedDuringImport = existsSync(tarPath);
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedPath,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      },
    });
    assert.equal(appleDriver.supportsZstdArchive, true);
    appleDriver.checkContainerCli = async () => true;
    appleDriver.ensureRunning = async () => ({
      runtime: 'apple-container',
      vmName: appleDriver.vmName,
      image: appleDriver.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: appleDriver.workspaceDir,
      apps: [],
    });

    const mgr = new RuntimeBootstrapManager({
      driver: appleDriver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              format: 'oci',
              version: '1.3.0',
              url: archiveUrl,
              sizeBytes: zstPayload.byteLength,
              sha256,
              compression: 'zstd',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(zstPayload, {
          status: 200,
          headers: { 'Content-Length': String(zstPayload.byteLength) },
        });
      },
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.deepEqual(spawnedArgs, ['image', 'load']);
    assert.equal(tarExistedDuringImport, false, 'uncompressed .tar must never be created for AppleContainerVmDriver');
    assert.equal(existsSync(tarPath), false);
    assert.equal(Buffer.compare(readFileSync(capturedPath), rawTar), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager rejects corrupted .tar.zst with CHECKSUM_MISMATCH before decompression or loadImageArchive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-zst-badsha-'));
  try {
    const rawTar = Buffer.from('corrupt-zstd-payload-'.repeat(512), 'utf8');
    const zstPayload = zstdCompressSync(rawTar);
    const wrongSha = '0'.repeat(64);
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst';

    let loadCalled = false;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'apple-container',
      guestArch: 'arm64',
      imageFormat: 'oci',
      supportsZstdArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive() {
        loadCalled = true;
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: async (input) => {
        if (String(input) === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              format: 'oci',
              version: '1.3.0',
              url: archiveUrl,
              sizeBytes: zstPayload.byteLength,
              sha256: wrongSha,
              compression: 'zstd',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(zstPayload, {
          status: 200,
          headers: { 'Content-Length': String(zstPayload.byteLength) },
        });
      },
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(loadCalled, false);
    assert.equal(existsSync(join(dir, 'hi0-runtime_v1-arm64.tar.zst.part')), false);
    assert.equal(existsSync(join(dir, 'hi0-runtime_v1-arm64.tar')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DockerVmDriver sets supportsZstdArchive=true and streams .tar.zst and .tar.gz via stdin without intermediate .tar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-docker-zst-'));
  try {
    const rawTar = Buffer.from('fake-docker-zstd-oci-tar-'.repeat(1024), 'utf8');
    const zstPayload = zstdCompressSync(rawTar);
    const sha256 = createHash('sha256').update(zstPayload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-amd64.tar.zst';

    const cacheOk = join(dir, 'cache-ok');
    const tarPathOk = join(cacheOk, 'hi0-runtime_v1-amd64.tar');
    const capturedZstPath = join(dir, 'captured-docker-zst.tar');
    let spawnedArgs: string[] = [];
    let tarExistedDuringImport = true;
    const dockerOk = new DockerVmDriver({
      baseDataDir: join(dir, 'data-ok'),
      guestArch: 'amd64',
      execCli: async (args) => {
        if (args[0] === 'info') return '27.0.0\n';
        if (args[0] === 'image' && args[1] === 'inspect') throw new Error('No such image');
        if (args[0] === 'load') throw new Error('compressed archive must stream via stdin, not load -i');
        return '';
      },
      spawnCli: (args) => {
        spawnedArgs = args;
        tarExistedDuringImport = existsSync(tarPathOk);
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedZstPath,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      },
    });
    assert.equal(dockerOk.supportsZstdArchive, true);
    assert.equal(dockerOk.supportsGzipArchive, true);
    dockerOk.checkContainerCli = async () => true;
    dockerOk.ensureRunning = async () => ({
      runtime: 'docker',
      vmName: dockerOk.vmName,
      image: dockerOk.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: dockerOk.workspaceDir,
      apps: [],
    });

    const fetchZstd: typeof fetch = async (input) => {
      if (String(input) === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'amd64',
            format: 'oci',
            version: '1.3.0',
            url: archiveUrl,
            sizeBytes: zstPayload.byteLength,
            sha256,
            compression: 'zstd',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(zstPayload, {
        status: 200,
        headers: { 'Content-Length': String(zstPayload.byteLength) },
      });
    };

    const mgrOk = new RuntimeBootstrapManager({
      driver: dockerOk,
      cacheDir: cacheOk,
      manifestUrl,
      fetchFn: fetchZstd,
    });
    const snapOk = await mgrOk.start();
    assert.equal(snapOk.phase, 'ready');
    assert.deepEqual(spawnedArgs, ['load']);
    assert.equal(tarExistedDuringImport, false, 'uncompressed .tar must never be created for DockerVmDriver');
    assert.equal(existsSync(tarPathOk), false);
    assert.equal(Buffer.compare(readFileSync(capturedZstPath), rawTar), 0);

    // Gzip streaming via podman load stdin
    const gzArchivePath = join(dir, 'legacy-image.tar.gz');
    writeFileSync(gzArchivePath, gzipSync(rawTar));
    const capturedGzPath = join(dir, 'captured-podman-gz.tar');
    let podmanArgs: string[] = [];
    const podmanDriver = new DockerVmDriver({
      cliBin: 'podman',
      baseDataDir: join(dir, 'data-podman'),
      guestArch: 'amd64',
      spawnCli: (args) => {
        podmanArgs = args;
        return spawn(
          process.execPath,
          [
            '-e',
            'const fs=require("node:fs"); const out=fs.createWriteStream(process.argv[1]); process.stdin.pipe(out); out.on("finish",()=>process.exit(0));',
            capturedGzPath,
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        );
      },
    });
    await podmanDriver.loadImageArchive(gzArchivePath);
    assert.deepEqual(podmanArgs, ['load']);
    assert.equal(Buffer.compare(readFileSync(capturedGzPath), rawTar), 0);

    // Non-zero exit code surfaces stderr cleanly
    const zstFile = join(dir, 'err-image.tar.zst');
    writeFileSync(zstFile, zstPayload);
    const dockerErr = new DockerVmDriver({
      baseDataDir: join(dir, 'data-err'),
      guestArch: 'amd64',
      spawnCli: () =>
        spawn(
          process.execPath,
          ['-e', 'process.stderr.write("simulated docker load failure\\n"); process.exit(2);'],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        ),
    });
    await assert.rejects(
      () => dockerErr.loadImageArchive(zstFile),
      /docker load failed: simulated docker load failure/,
    );

    // AbortSignal cancels streaming load and cleans up child process
    const abortController = new AbortController();
    const dockerAbort = new DockerVmDriver({
      baseDataDir: join(dir, 'data-abort'),
      guestArch: 'amd64',
      spawnCli: () =>
        spawn(
          process.execPath,
          ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        ),
    });
    setTimeout(() => abortController.abort(), 50);
    await assert.rejects(
      () => dockerAbort.loadImageArchive(zstFile, abortController.signal),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    // Timeout terminates hung streaming load cleanly
    const dockerTimeout = new DockerVmDriver({
      baseDataDir: join(dir, 'data-timeout'),
      guestArch: 'amd64',
      imageLoadTimeoutMs: 80,
      spawnCli: () =>
        spawn(
          process.execPath,
          ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000);'],
          { stdio: ['pipe', 'pipe', 'pipe'] },
        ),
    });
    await assert.rejects(
      () => dockerTimeout.loadImageArchive(zstFile),
      /docker load timed out after 80ms/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverBundledRuntimeImage and background staging preserve zstd compression end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bundled-zst-'));
  try {
    const bundledDir = join(dir, 'bundled');
    mkdirSync(bundledDir, { recursive: true });
    const rawTar = Buffer.from('hi0-bundled-zstd-tar-'.repeat(512), 'utf8');
    const zstPayload = zstdCompressSync(rawTar);
    const zstSha = createHash('sha256').update(zstPayload).digest('hex');
    const zstPath = join(bundledDir, 'hi0-runtime-v1-arm64.tar.zst');
    writeFileSync(zstPath, zstPayload);
    writeFileSync(`${zstPath}.sha256`, `${zstSha}  hi0-runtime-v1-arm64.tar.zst\n`);

    const discovered = discoverBundledRuntimeImage({
      image: 'hi0-runtime:v1',
      arch: 'arm64',
      format: 'oci',
      bundledImageDir: bundledDir,
      searchDefaultDirs: false,
    });
    assert.ok(discovered);
    assert.equal(discovered.archivePath, zstPath);
    assert.equal(discovered.manifest.compression, 'zstd');
    assert.equal(discovered.manifest.sha256, zstSha);

    // Background staging preserves compression: 'zstd' in readStagedUpdateState() and decompresses on next boot
    const cacheDir = join(dir, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.1.0',
        sha256: '1'.repeat(64),
        importedAt: new Date().toISOString(),
      }),
    );

    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar.zst';
    let importedBytes: Buffer | null = null;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'docker',
      guestArch: 'arm64',
      imageFormat: 'oci',
      supportsGzipArchive: true,
      supportsZstdArchive: false,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive(tarPath) {
        importedBytes = readFileSync(tarPath);
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
      async reset() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const fetchFn: typeof fetch = async (input) => {
      if (String(input) === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.4.0',
            url: archiveUrl,
            sizeBytes: zstPayload.byteLength,
            sha256: zstSha,
            compression: 'zstd',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(zstPayload, {
        status: 200,
        headers: { 'Content-Length': String(zstPayload.byteLength) },
      });
    };

    const mgr1 = new RuntimeBootstrapManager({
      driver,
      cacheDir,
      manifestUrl,
      checkRemoteFreshness: true,
      fetchFn,
    });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'ready');
    await mgr1.waitForBackgroundUpdate();

    const staged = mgr1.readStagedUpdateState();
    assert.ok(staged);
    assert.equal(staged.compression, 'zstd');
    assert.match(staged.archiveFilename, /\.staged\.tar\.zst$/);
    assert.equal(staged.sha256, zstSha);

    // Boot 2 applies the staged .tar.zst update offline
    const mgr2 = new RuntimeBootstrapManager({
      driver,
      cacheDir,
      manifestUrl,
      checkRemoteFreshness: false,
      fetchFn: async () => {
        throw new Error('network must not be called when applying staged update');
      },
    });
    const snap2 = await mgr2.start();
    assert.equal(snap2.phase, 'ready');
    assert.ok(importedBytes);
    assert.equal(Buffer.compare(importedBytes, rawTar), 0);
    assert.equal(existsSync(join(cacheDir, 'hi0-runtime_v1-arm64.staged.tar')), false);
    assert.equal(existsSync(join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager.subscribe supports multiple listeners, unsubscribe, onChange, error isolation, and vmPaused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-sub-'));
  let failEnsureRunning = false;
  const driver: RuntimeBootstrapDriver = {
    image: 'hi0-runtime:v1',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      if (failEnsureRunning) {
        return { vmRunning: false, waylandReady: false };
      }
      return { vmRunning: true, waylandReady: true };
    },
  };

  try {
    const onChangePhases: string[] = [];
    const listenerAPhases: string[] = [];
    const listenerCPhases: string[] = [];
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      onChange: (snap) => {
        onChangePhases.push(snap.phase);
      },
    });

    const unsubA = mgr.subscribe((snap) => {
      listenerAPhases.push(snap.phase);
    });
    const unsubThrowing = mgr.subscribe(() => {
      throw new Error('subscriber failure should be isolated');
    });
    let unsubC: (() => void) | null = null;
    unsubC = mgr.subscribe((snap) => {
      listenerCPhases.push(snap.phase);
      if (snap.phase === 'checking') {
        unsubC?.();
      }
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.vmPaused, false);
    assert.equal(onChangePhases.at(-1), 'ready');
    assert.deepEqual(listenerAPhases, onChangePhases);
    assert.deepEqual(listenerCPhases, ['checking']);

    unsubA();
    unsubThrowing();

    const countBeforeReset = listenerAPhases.length;
    mgr.resetToIdle();
    assert.equal(listenerAPhases.length, countBeforeReset, 'Unsubscribed listener must not fire');
    assert.equal(onChangePhases.at(-1), 'idle', 'Constructor onChange must continue firing');

    // Verify reconcileVmStatus sets vmPaused=true for paused VM and vmPaused=false for running VM
    failEnsureRunning = true;
    const errSnap = await mgr.start();
    assert.equal(errSnap.phase, 'error');
    assert.equal(errSnap.errorCode, 'VM_START_FAILED');

    const observedPaused: Array<{ phase: string; vmPaused?: boolean }> = [];
    const unsubPaused = mgr.subscribe((s) => {
      observedPaused.push({ phase: s.phase, vmPaused: s.vmPaused });
    });
    mgr.reconcileVmStatus({ vmRunning: false, waylandReady: false, lifecycleState: 'paused' });
    assert.equal(mgr.getSnapshot().phase, 'ready');
    assert.equal(mgr.getSnapshot().vmPaused, true);
    assert.deepEqual(observedPaused, [{ phase: 'ready', vmPaused: true }]);

    // Drop back to error, then reconcile as unpaused running VM
    mgr.reconcileVmStatus({ vmRunning: false, waylandReady: false });
    assert.equal(mgr.getSnapshot().phase, 'error');
    assert.equal(mgr.getSnapshot().vmPaused, false);

    mgr.reconcileVmStatus({ vmRunning: true, waylandReady: true, lifecycleState: 'running' });
    assert.equal(mgr.getSnapshot().phase, 'ready');
    assert.equal(mgr.getSnapshot().vmPaused, false);
    assert.deepEqual(observedPaused.at(-1), { phase: 'ready', vmPaused: false });
    unsubPaused();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager skips computeFileSha256 on fresh foreground and background downloads while rejecting tampered bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-inline-sha-'));
  try {
    const payloadV1 = Buffer.from('runtime-image-v1-inline-sha-payload', 'utf8');
    const shaV1 = createHash('sha256').update(payloadV1).digest('hex');
    const payloadV2 = Buffer.from('runtime-image-v2-bg-inline-sha-payload', 'utf8');
    const shaV2 = createHash('sha256').update(payloadV2).digest('hex');

    const readStreamPaths: string[] = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    t.mock.method(fs, 'createReadStream', (p: Parameters<typeof fs.createReadStream>[0], opts?: Parameters<typeof fs.createReadStream>[1]) => {
      readStreamPaths.push(String(p));
      return realCreateReadStream(p, opts);
    });

    // 1. Fresh foreground download skips computeFileSha256 and imports successfully
    let loadedCount = 0;
    const driver1: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'docker',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return loadedCount > 0;
      },
      async loadImageArchive() {
        loadedCount += 1;
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr1 = new RuntimeBootstrapManager({
      driver: driver1,
      cacheDir: join(dir, 'fg-ok'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '1.0.0',
              url: 'https://dl.hi0.dev/runtime/v1/image.tar',
              sizeBytes: payloadV1.length,
              sha256: shaV1,
              compression: 'none',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(payloadV1, {
          status: 200,
          headers: { 'content-length': String(payloadV1.length) },
        });
      },
    });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'ready');
    assert.equal(loadedCount, 1);
    assert.equal(readStreamPaths.length, 0, 'Foreground fresh download must skip computeFileSha256');

    // 2. Background update skips computeFileSha256 on fresh download and stages the archive
    const bgCacheDir = join(dir, 'bg-ok');
    mkdirSync(bgCacheDir, { recursive: true });
    writeFileSync(
      join(bgCacheDir, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        version: '1.0.0',
        sha256: shaV1,
        installedAt: new Date().toISOString(),
      }),
    );

    const driver2: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'docker',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr2 = new RuntimeBootstrapManager({
      driver: driver2,
      cacheDir: bgCacheDir,
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '2.0.0',
              url: 'https://dl.hi0.dev/runtime/v2/image.tar',
              sizeBytes: payloadV2.length,
              sha256: shaV2,
              compression: 'none',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(payloadV2, {
          status: 200,
          headers: { 'content-length': String(payloadV2.length) },
        });
      },
    });
    const snap2 = await mgr2.start();
    assert.equal(snap2.phase, 'ready');
    // Wait for background update to finish staging
    for (let i = 0; i < 50; i += 1) {
      if (mgr2.getSnapshot().stagedUpdateReady) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(mgr2.getSnapshot().stagedUpdateReady, true);
    assert.equal(mgr2.getSnapshot().stagedUpdateVersion, '2.0.0');
    assert.equal(readStreamPaths.length, 0, 'Background fresh download must skip computeFileSha256');

    // 3. Tampered foreground download must still fail with CHECKSUM_MISMATCH before loadImageArchive
    let loadedTampered = false;
    const mgr3 = new RuntimeBootstrapManager({
      driver: {
        ...driver1,
        async hasImage() {
          return false;
        },
        async loadImageArchive() {
          loadedTampered = true;
        },
      },
      cacheDir: join(dir, 'fg-tampered'),
      manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json',
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'arm64',
              version: '1.0.0',
              url: 'https://dl.hi0.dev/runtime/v1/tampered.tar',
              sizeBytes: payloadV1.length,
              sha256: shaV1,
              compression: 'none',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const tampered = Buffer.from(payloadV1);
        tampered[0] ^= 0xff;
        return new Response(tampered, {
          status: 200,
          headers: { 'content-length': String(tampered.length) },
        });
      },
    });
    const snap3 = await mgr3.start();
    assert.equal(snap3.phase, 'error');
    assert.equal(snap3.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(loadedTampered, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime-bootstrap.ts and archive-stream.ts configure 1 MB highWaterMark on archive read streams', () => {
  const bootstrapSrc = readFileSync(resolve(import.meta.dirname, '../src/runtime-bootstrap.ts'), 'utf8');
  const archiveStreamSrc = readFileSync(resolve(import.meta.dirname, '../src/archive-stream.ts'), 'utf8');
  const wslDriverSrc = readFileSync(resolve(import.meta.dirname, '../src/wsl-vm-driver.ts'), 'utf8');

  assert.match(archiveStreamSrc, /ARCHIVE_STREAM_BUFFER_BYTES\s*=\s*1024\s*\*\s*1024/);
  assert.match(archiveStreamSrc, /createReadStream\(archivePath,\s*\{\s*highWaterMark:\s*ARCHIVE_STREAM_BUFFER_BYTES\s*\}\)/);
  assert.match(archiveStreamSrc, /createReadStream\(archivePath,\s*\{\s*highWaterMark:\s*1024\s*\*\s*1024\s*\}\)/);
  assert.match(bootstrapSrc, /verifyAndDecompressArchiveToFile\(/);
  assert.match(wslDriverSrc, /verifyAndDecompressArchiveToFile\(/);

  // Verify createZstdDecompressorStream and createGunzip call sites pass 1 MiB chunkSize
  const zstdStream = createZstdDecompressorStream() as unknown as { _chunkSize?: number };
  assert.equal(zstdStream._chunkSize, 1024 * 1024);
  assert.match(archiveStreamSrc, /createGunzip\(\{\s*chunkSize:\s*1024\s*\*\s*1024\s*\}\)/);
  assert.match(archiveStreamSrc, /createGunzip\(\{\s*chunkSize:\s*ARCHIVE_STREAM_BUFFER_BYTES\s*\}\)/);
});

test('discoverBundledRuntimeImage prefers .vhdx.zst over .vhdx.gz and verifies SHA-256 before import', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bundled-vhdx-zst-'));
  try {
    const bundledDir = join(dir, 'bundled');
    mkdirSync(bundledDir, { recursive: true });
    const rawVhdx = Buffer.from('vhdx-raw-payload-'.repeat(256), 'utf8');
    const zstPayload = zstdCompressSync(rawVhdx);
    const gzPayload = gzipSync(rawVhdx);
    const zstSha = createHash('sha256').update(zstPayload).digest('hex');

    const zstPath = join(bundledDir, 'hi0-runtime-v1-amd64.vhdx.zst');
    const gzPath = join(bundledDir, 'hi0-runtime-v1-amd64.vhdx.gz');
    writeFileSync(zstPath, zstPayload);
    writeFileSync(`${zstPath}.sha256`, `${zstSha}  hi0-runtime-v1-amd64.vhdx.zst\n`);
    writeFileSync(gzPath, gzPayload);

    const discovered = discoverBundledRuntimeImage({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-vhdx',
      bundledImageDir: bundledDir,
      searchDefaultDirs: false,
    });
    assert.ok(discovered);
    assert.equal(discovered.archivePath, zstPath);
    assert.equal(discovered.compression, 'zstd');
    assert.equal(discovered.manifest.format, 'wsl-vhdx');
    assert.equal(discovered.manifest.sha256, zstSha);

    // Tamper sidecar SHA-256 and confirm RuntimeBootstrapManager rejects before loadImageArchive
    writeFileSync(`${zstPath}.sha256`, `${'0'.repeat(64)}  hi0-runtime-v1-amd64.vhdx.zst\n`);
    let loadCalled = false;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-vhdx',
      supportsGzipArchive: true,
      supportsZstdArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive() {
        loadCalled = true;
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };
    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: join(dir, 'cache'),
      bundledImageDir: bundledDir,
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'error');
    assert.equal(snap.errorCode, 'CHECKSUM_MISMATCH');
    assert.equal(loadCalled, false, 'tampered bundled .vhdx.zst must never reach loadImageArchive');

    // Verify scripts/build-win.ps1 also lists .vhdx.zst ahead of .vhdx.gz
    const ps1Src = readFileSync(resolve(import.meta.dirname, '../../../scripts/build-win.ps1'), 'utf8');
    const zstIdx = ps1Src.indexOf('hi0-runtime-v1-$GuestArch.vhdx.zst');
    const gzIdx = ps1Src.indexOf('hi0-runtime-v1-$GuestArch.vhdx.gz');
    assert.ok(zstIdx !== -1 && gzIdx !== -1 && zstIdx < gzIdx, 'build-win.ps1 must list .vhdx.zst before .vhdx.gz');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBackgroundFreshnessCheck promotes verified .part via renameFileWithRetry and preserves .part on lock exhaustion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-bg-rename-retry-'));
  const payloadV2 = Buffer.from('staged-runtime-v2-payload-bytes', 'utf8');
  const shaV2 = createHash('sha256').update(payloadV2).digest('hex');
  const manifestUrl = 'https://dl.hi0.dev/runtime/manifest.json';
  const archiveUrl = 'https://dl.hi0.dev/runtime/hi0-runtime-v2-arm64.tar';

  const makeFetch = (): typeof fetch => async (input) => {
    const url = String(input);
    if (url === manifestUrl) {
      return new Response(
        JSON.stringify({
          image: 'hi0-runtime:v1',
          arch: 'arm64',
          version: '2.0.0',
          url: archiveUrl,
          sizeBytes: payloadV2.byteLength,
          sha256: shaV2,
          compression: 'none',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(new Uint8Array(payloadV2), {
      status: 200,
      headers: { 'content-length': String(payloadV2.byteLength) },
    });
  };

  const makeDriver = (): RuntimeBootstrapDriver => ({
    image: 'hi0-runtime:v1',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
    async reset() {
      return { vmRunning: true, waylandReady: true };
    },
  });

  try {
    // 1. Transient EBUSY / EPERM / EACCES on rename and EACCES on chunks.json removal both recover
    const dirRecover = join(dir, 'recover');
    mkdirSync(dirRecover, { recursive: true });
    writeFileSync(
      join(dirRecover, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.0.0',
        sha256: '0'.repeat(64),
        installedAt: new Date().toISOString(),
      }),
    );

    const stagedPathRecover = join(dirRecover, 'hi0-runtime_v1-arm64.staged.tar');
    const partPathRecover = `${stagedPathRecover}.part`;
    const chunksMetaRecover = `${partPathRecover}.chunks.json`;
    const realRename = fsPromises.rename.bind(fsPromises);
    const realRm = fsPromises.rm.bind(fsPromises);

    const renameCodes = ['EBUSY', 'EPERM', 'EACCES'] as const;
    let renameAttempts = 0;
    const renameMock = t.mock.method(
      fsPromises,
      'rename',
      async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(oldPath) === partPathRecover && String(newPath) === stagedPathRecover) {
          renameAttempts += 1;
          const code = renameCodes[renameAttempts - 1];
          if (code) {
            const err = new Error(`simulated ${code}`) as NodeJS.ErrnoException;
            err.code = code;
            throw err;
          }
        }
        return realRename(oldPath, newPath);
      },
    );

    let chunksRmAttempts = 0;
    const rmMock = t.mock.method(
      fsPromises,
      'rm',
      async (targetPath: fs.PathLike, opts?: fs.RmOptions) => {
        if (String(targetPath) === chunksMetaRecover) {
          chunksRmAttempts += 1;
          if (chunksRmAttempts === 1) {
            const err = new Error('simulated EACCES') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
        }
        return realRm(targetPath, opts);
      },
    );

    const mgr1 = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: dirRecover,
      manifestUrl,
      fetchFn: makeFetch(),
    });
    const boot1 = await mgr1.start();
    assert.equal(boot1.phase, 'ready');
    await mgr1.waitForBackgroundUpdate();
    renameMock.mock.restore();
    rmMock.mock.restore();

    const snap1 = mgr1.getSnapshot();
    assert.equal(snap1.backgroundUpdateStatus, 'staged');
    assert.equal(snap1.stagedUpdateReady, true);
    assert.equal(renameAttempts, 4);
    assert.equal(chunksRmAttempts, 2);
    assert.equal(existsSync(stagedPathRecover), true);
    assert.deepEqual(readFileSync(stagedPathRecover), payloadV2);
    assert.equal(existsSync(partPathRecover), false);

    // 2. Persistent EBUSY on rename exhausts retries, sets background error, and preserves verified .part
    const dirExhaust = join(dir, 'exhaust');
    mkdirSync(dirExhaust, { recursive: true });
    writeFileSync(
      join(dirExhaust, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'arm64',
        format: 'oci',
        version: '1.0.0',
        sha256: '0'.repeat(64),
        installedAt: new Date().toISOString(),
      }),
    );

    const stagedPathExhaust = join(dirExhaust, 'hi0-runtime_v1-arm64.staged.tar');
    const partPathExhaust = `${stagedPathExhaust}.part`;
    let exhaustAttempts = 0;
    const exhaustMock = t.mock.method(
      fsPromises,
      'rename',
      async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(oldPath) === partPathExhaust && String(newPath) === stagedPathExhaust) {
          exhaustAttempts += 1;
          const err = new Error('persistent EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        return realRename(oldPath, newPath);
      },
    );

    const mgr2 = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: dirExhaust,
      manifestUrl,
      fetchFn: makeFetch(),
    });
    const boot2 = await mgr2.start();
    assert.equal(boot2.phase, 'ready');
    await mgr2.waitForBackgroundUpdate();
    exhaustMock.mock.restore();

    const snap2 = mgr2.getSnapshot();
    assert.equal(snap2.backgroundUpdateStatus, 'error');
    assert.equal(snap2.stagedUpdateReady, false);
    assert.equal(exhaustAttempts, 7);
    assert.equal(existsSync(stagedPathExhaust), false);
    assert.equal(existsSync(partPathExhaust), true, 'Verified background .part must be preserved on lock exhaustion');
    assert.deepEqual(readFileSync(partPathExhaust), payloadV2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBackgroundFreshnessCheck tracks parallel Range chunk progress to auto-resume and stops when zero new chunks finish', async () => {
  const CHUNK_SIZE = 8 * 1024 * 1024;
  // 16 MiB + 1 byte triggers downloadParallelRanges (>= 16 MiB) with 3 chunks: [8 MiB, 8 MiB, 1 byte]
  const payload = Buffer.alloc(16 * 1024 * 1024 + 1, 0x5a);
  payload[0] = 0x11;
  payload[CHUNK_SIZE - 1] = 0x22;
  payload[CHUNK_SIZE] = 0x33;
  payload[2 * CHUNK_SIZE - 1] = 0x44;
  payload[payload.byteLength - 1] = 0x66;
  const sha = createHash('sha256').update(payload).digest('hex');

  const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
  const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v1-arm64.tar';

  const makeDriver = (): RuntimeBootstrapDriver => ({
    image: 'hi0-runtime:v1',
    runtime: 'apple-container',
    guestArch: 'arm64',
    imageFormat: 'oci',
    async checkContainerCli() {
      return true;
    },
    async ensureSystemStarted() {},
    async hasImage() {
      return true;
    },
    async loadImageArchive() {},
    async ensureRunning() {
      return { vmRunning: true, waylandReady: true };
    },
  });

  const waitForByteOnDisk = async (
    filePath: string,
    offset: number,
    expectedByte: number,
    signal?: AbortSignal | null,
  ): Promise<void> => {
    const deadline = Date.now() + 5_000;
    const oneByte = Buffer.alloc(1);
    while (Date.now() < deadline && !signal?.aborted) {
      if (existsSync(filePath)) {
        let fd: number | null = null;
        try {
          fd = fs.openSync(filePath, 'r');
          const n = fs.readSync(fd, oneByte, 0, 1, offset);
          if (n === 1 && oneByte[0] === expectedByte) {
            // Allow downloadOneChunk to finish marking completedSet.add(chunkIdx) after fh.write resolves
            await new Promise((r) => setTimeout(r, 30));
            return;
          }
        } catch {
          // Retry until file/offset is readable
        } finally {
          if (fd !== null) fs.closeSync(fd);
        }
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Scenario 1: Attempt 1 completes chunk 0, Attempt 2 completes chunk 1 (despite pre-allocated partPath size),
  // Attempt 3 completes chunk 2 and stages the verified update.
  const dirSuccess = mkdtempSync(join(tmpdir(), 'hi0-bs-bg-parallel-resume-'));
  try {
    const partPath = join(dirSuccess, 'hi0-runtime_v1-arm64.staged.tar.part');
    let headCount = 0;
    const requestedChunksByAttempt = new Map<number, number[]>();

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.2.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256: sha,
            compression: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrl) {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          headCount += 1;
          requestedChunksByAttempt.set(headCount, []);
          return new Response(null, {
            status: 200,
            headers: {
              'accept-ranges': 'bytes',
              'content-length': String(payload.byteLength),
            },
          });
        }
        const headers = init?.headers as Record<string, string> | undefined;
        const range = headers?.Range ?? headers?.range ?? '';
        const match = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(match, `Expected Range header, got: ${range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        const chunkIdx = Math.floor(start / CHUNK_SIZE);
        const attempt = headCount;
        requestedChunksByAttempt.get(attempt)?.push(chunkIdx);

        // Attempt 1 succeeds only on chunk 0; Attempt 2 succeeds only on chunk 1; Attempt 3 succeeds on chunk 2.
        const allowedChunkForAttempt = attempt - 1;
        if (chunkIdx === allowedChunkForAttempt) {
          const slice = payload.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              'content-length': String(slice.byteLength),
              'content-range': `bytes ${start}-${end}/${payload.byteLength}`,
            },
          });
        }

        // Wait for the allowed chunk of this attempt to finish writing before failing fast via RedirectValidationError
        if (attempt === 1) {
          await waitForByteOnDisk(partPath, CHUNK_SIZE - 1, payload[CHUNK_SIZE - 1]!, init?.signal);
        } else if (attempt === 2) {
          await waitForByteOnDisk(partPath, 2 * CHUNK_SIZE - 1, payload[2 * CHUNK_SIZE - 1]!, init?.signal);
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/disallowed-drop' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const mgr = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: dirSuccess,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });

    const boot = await mgr.start();
    assert.equal(boot.phase, 'ready');
    await mgr.waitForBackgroundUpdate();

    const snap = mgr.getSnapshot();
    assert.equal(headCount, 3, 'Expected 3 parallel download attempts (auto-resuming on attempts 2 and 3)');
    assert.equal(snap.backgroundUpdateStatus, 'staged');
    assert.equal(snap.stagedUpdateReady, true);
    assert.equal(snap.stagedUpdateVersion, '1.2.0');
    assert.equal(snap.stagedUpdateSha256, sha);
    assert.equal(
      requestedChunksByAttempt.get(2)?.includes(0),
      false,
      'Attempt 2 must not re-fetch already completed chunk 0',
    );
    assert.deepEqual(
      requestedChunksByAttempt.get(3),
      [2],
      'Attempt 3 must only fetch remaining chunk 2',
    );
    const stagedPath = join(dirSuccess, 'hi0-runtime_v1-arm64.staged.tar');
    assert.equal(existsSync(stagedPath), true);
    assert.equal(Buffer.compare(readFileSync(stagedPath), payload), 0);
  } finally {
    rmSync(dirSuccess, { recursive: true, force: true });
  }

  // Scenario 2: Attempt 1 completes chunk 0, Attempt 2 completes 0 new chunks -> must stop without Attempt 3.
  const dirStall = mkdtempSync(join(tmpdir(), 'hi0-bs-bg-parallel-stall-'));
  try {
    const partPath = join(dirStall, 'hi0-runtime_v1-arm64.staged.tar.part');
    let headCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'arm64',
            format: 'oci',
            version: '1.2.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256: sha,
            compression: 'none',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrl) {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          headCount += 1;
          return new Response(null, {
            status: 200,
            headers: {
              'accept-ranges': 'bytes',
              'content-length': String(payload.byteLength),
            },
          });
        }
        const headers = init?.headers as Record<string, string> | undefined;
        const range = headers?.Range ?? headers?.range ?? '';
        const match = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(match, `Expected Range header, got: ${range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        const chunkIdx = Math.floor(start / CHUNK_SIZE);

        if (headCount === 1 && chunkIdx === 0) {
          const slice = payload.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              'content-length': String(slice.byteLength),
              'content-range': `bytes ${start}-${end}/${payload.byteLength}`,
            },
          });
        }

        if (headCount === 1) {
          await waitForByteOnDisk(partPath, CHUNK_SIZE - 1, payload[CHUNK_SIZE - 1]!, init?.signal);
        }
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/disallowed-drop' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const mgr = new RuntimeBootstrapManager({
      driver: makeDriver(),
      cacheDir: dirStall,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });

    const boot = await mgr.start();
    assert.equal(boot.phase, 'ready');
    await mgr.waitForBackgroundUpdate();

    const snap = mgr.getSnapshot();
    assert.equal(headCount, 2, 'Must stop retrying after attempt 2 makes zero chunk progress');
    assert.equal(snap.backgroundUpdateStatus, 'error');
    assert.equal(snap.stagedUpdateReady, false);
  } finally {
    rmSync(dirStall, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager.readStagedUpdateState defaults missing or invalid failedImportAttempts to 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-staged-parse-'));
  try {
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {},
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };
    const mgr = new RuntimeBootstrapManager({ driver, cacheDir: dir });
    const metaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    const baseRecord = {
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.2.0',
      sha256: 'a'.repeat(64),
      archiveFilename: 'hi0-runtime_v1-amd64.staged.tar.gz',
      sizeBytes: 1234,
      compression: 'gzip',
      stagedAt: new Date().toISOString(),
    };

    // Missing field -> 0
    writeFileSync(metaPath, JSON.stringify(baseRecord), 'utf8');
    assert.equal(mgr.readStagedUpdateState()?.failedImportAttempts, 0);

    // Invalid values -> 0
    for (const invalid of [-1, 0, 1.5, '2', null, true]) {
      writeFileSync(metaPath, JSON.stringify({ ...baseRecord, failedImportAttempts: invalid }), 'utf8');
      assert.equal(
        mgr.readStagedUpdateState()?.failedImportAttempts,
        0,
        `expected invalid failedImportAttempts=${String(invalid)} to default to 0`,
      );
    }

    // Valid positive integer -> preserved
    writeFileSync(metaPath, JSON.stringify({ ...baseRecord, failedImportAttempts: 1 }), 'utf8');
    assert.equal(mgr.readStagedUpdateState()?.failedImportAttempts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager caps staged import retries, falls back to local image, and skips re-staging failed digest until a newer digest arrives', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-staged-cap-'));
  try {
    const payloadA = gzipSync(Buffer.from('broken-staged-archive-v2-'.repeat(256), 'utf8'));
    const shaA = createHash('sha256').update(payloadA).digest('hex');
    const payloadB = gzipSync(Buffer.from('fixed-staged-archive-v3-'.repeat(256), 'utf8'));
    const shaB = createHash('sha256').update(payloadB).digest('hex');

    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrlA = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v2.tar.gz';
    const archiveUrlB = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v3.tar.gz';

    let activeVersion: 'v2' | 'v3' = 'v2';
    let manifestFetchCount = 0;
    let archiveAFetchCount = 0;
    let archiveBFetchCount = 0;

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === manifestUrl) {
        manifestFetchCount += 1;
        const isV2 = activeVersion === 'v2';
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'amd64',
            format: 'wsl-rootfs',
            version: isV2 ? '1.2.0' : '1.3.0',
            url: isV2 ? archiveUrlA : archiveUrlB,
            sizeBytes: isV2 ? payloadA.byteLength : payloadB.byteLength,
            sha256: isV2 ? shaA : shaB,
            compression: 'gzip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrlA) {
        archiveAFetchCount += 1;
        return new Response(payloadA, {
          status: 200,
          headers: { 'Content-Length': String(payloadA.byteLength) },
        });
      }
      if (url === archiveUrlB) {
        archiveBFetchCount += 1;
        return new Response(payloadB, {
          status: 200,
          headers: { 'Content-Length': String(payloadB.byteLength) },
        });
      }
      return new Response(null, { status: 404 });
    };

    let importAttempts = 0;
    let ensureRunningCount = 0;
    let resetCount = 0;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {
        importAttempts += 1;
        throw new Error('persistent WSL2 import failure');
      },
      async ensureRunning() {
        ensureRunningCount += 1;
        return { vmRunning: true, waylandReady: true };
      },
      async reset() {
        resetCount += 1;
        return { vmRunning: true, waylandReady: true };
      },
    };

    // Seed installed v1 image and pre-stage v2 archive
    const stagedFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
    const stagedPath = join(dir, stagedFilename);
    const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    writeFileSync(
      join(dir, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.1.0',
        sha256: '0'.repeat(64),
        importedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    writeFileSync(stagedPath, payloadA);
    writeFileSync(
      stagedMetaPath,
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.2.0',
        sha256: shaA,
        archiveFilename: stagedFilename,
        sizeBytes: payloadA.byteLength,
        compression: 'gzip',
        stagedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });

    // Attempt 1: fails import -> preserves staged files for 1 retry and records failedImportAttempts: 1
    const snap1 = await mgr.start();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.errorCode, 'IMPORT_FAILED');
    assert.equal(snap1.canRetry, true);
    assert.equal(importAttempts, 1);
    assert.equal(ensureRunningCount, 0);
    assert.equal(existsSync(stagedPath), true);
    assert.equal(existsSync(stagedMetaPath), true);
    assert.equal(mgr.readStagedUpdateState()?.failedImportAttempts, 1);

    // Attempt 2: fails import again -> hits retry cap, clears staged files, boots local image
    const snap2 = await mgr.start({ forceRetry: true });
    assert.equal(snap2.phase, 'ready');
    assert.equal(snap2.ready, true);
    assert.equal(snap2.errorCode, null);
    assert.equal(snap2.stagedUpdateReady, false);
    assert.equal(snap2.stagedUpdateVersion, null);
    assert.equal(snap2.stagedUpdateSha256, null);
    assert.equal(importAttempts, 2);
    assert.equal(ensureRunningCount, 1);
    assert.equal(resetCount, 0);
    assert.equal(existsSync(stagedPath), false, 'staged archive must be cleared after retry cap');
    assert.equal(existsSync(stagedMetaPath), false, 'staged metadata must be cleared after retry cap');

    // Post-boot background freshness check sees same failing digest shaA -> skips re-staging
    await mgr.waitForBackgroundUpdate();
    assert.ok(manifestFetchCount >= 1, 'background freshness check should inspect remote manifest');
    assert.equal(archiveAFetchCount, 0, 'failed digest must not be re-downloaded or re-staged');
    assert.equal(existsSync(stagedPath), false);
    assert.equal(existsSync(stagedMetaPath), false);
    assert.equal(mgr.getSnapshot().backgroundUpdateStatus, 'idle');
    assert.equal(mgr.getSnapshot().stagedUpdateReady, false);

    // When a newer manifest with a different digest (shaB) is published, it stages normally
    activeVersion = 'v3';
    const snap3 = await mgr.start({ forceRetry: true });
    assert.equal(snap3.phase, 'ready');
    await mgr.waitForBackgroundUpdate();
    assert.equal(archiveBFetchCount, 1, 'newer digest must be downloaded and staged normally');
    assert.equal(existsSync(stagedPath), true);
    assert.equal(mgr.readStagedUpdateState()?.sha256, shaB);
    assert.equal(mgr.getSnapshot().backgroundUpdateStatus, 'staged');
    assert.equal(mgr.getSnapshot().stagedUpdateReady, true);
    assert.equal(mgr.getSnapshot().stagedUpdateSha256, shaB);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager enforces staged import retry cap across relaunches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-staged-relaunch-'));
  try {
    const payload = gzipSync(Buffer.from('broken-relaunch-archive-'.repeat(256), 'utf8'));
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-v2.tar.gz';

    let archiveFetchCount = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'amd64',
            format: 'wsl-rootfs',
            version: '1.2.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256,
            compression: 'gzip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrl) {
        archiveFetchCount += 1;
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Length': String(payload.byteLength) },
        });
      }
      return new Response(null, { status: 404 });
    };

    let importAttempts = 0;
    let ensureRunningCount = 0;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {
        importAttempts += 1;
        throw new Error('deterministic import error across relaunch');
      },
      async ensureRunning() {
        ensureRunningCount += 1;
        return { vmRunning: true, waylandReady: true };
      },
    };

    const stagedFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
    const stagedPath = join(dir, stagedFilename);
    const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    writeFileSync(stagedPath, payload);
    writeFileSync(
      stagedMetaPath,
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.2.0',
        sha256,
        archiveFilename: stagedFilename,
        sizeBytes: payload.byteLength,
        compression: 'gzip',
        stagedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    // Launch 1: fails once -> persists failedImportAttempts: 1
    const mgr1 = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });
    const snap1 = await mgr1.start();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.errorCode, 'IMPORT_FAILED');
    assert.equal(mgr1.readStagedUpdateState()?.failedImportAttempts, 1);

    // Relaunch 2 (fresh manager instance): reads persisted failedImportAttempts: 1,
    // fails once more -> clears staged files, boots local image, and skips re-staging
    const mgr2 = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      checkRemoteFreshness: true,
    });
    const snap2 = await mgr2.start();
    assert.equal(snap2.phase, 'ready');
    assert.equal(snap2.ready, true);
    assert.equal(importAttempts, 2);
    assert.equal(ensureRunningCount, 1);
    assert.equal(existsSync(stagedPath), false);
    assert.equal(existsSync(stagedMetaPath), false);

    await mgr2.waitForBackgroundUpdate();
    assert.equal(archiveFetchCount, 0, 'relaunch fallback must skip re-staging the failed digest');
    assert.equal(existsSync(stagedMetaPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager falls back immediately if persisting failedImportAttempts fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-staged-persist-fail-'));
  try {
    const payload = gzipSync(Buffer.from('persist-fail-archive-'.repeat(256), 'utf8'));
    const sha256 = createHash('sha256').update(payload).digest('hex');

    let ensureRunningCount = 0;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive() {
        throw new Error('import error');
      },
      async ensureRunning() {
        ensureRunningCount += 1;
        return { vmRunning: true, waylandReady: true };
      },
    };

    const stagedFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
    const stagedPath = join(dir, stagedFilename);
    const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    writeFileSync(stagedPath, payload);
    writeFileSync(
      stagedMetaPath,
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.2.0',
        sha256,
        archiveFilename: stagedFilename,
        sizeBytes: payload.byteLength,
        compression: 'gzip',
        stagedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      checkRemoteFreshness: false,
    });
    (mgr as unknown as { writeStagedUpdateState: () => void }).writeStagedUpdateState = () => {
      throw new Error('EACCES: read-only filesystem');
    };

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(ensureRunningCount, 1);
    assert.equal(existsSync(stagedPath), false);
    assert.equal(existsSync(stagedMetaPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager does not count an aborted staged import as a failed attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-staged-abort-'));
  try {
    const payload = gzipSync(Buffer.from('abort-staged-archive-'.repeat(256), 'utf8'));
    const sha256 = createHash('sha256').update(payload).digest('hex');

    let notifyImportStarted!: () => void;
    const importStarted = new Promise<void>((resolveStarted) => {
      notifyImportStarted = resolveStarted;
    });

    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return true;
      },
      async loadImageArchive(_tarPath, signal) {
        notifyImportStarted();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const stagedFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
    const stagedPath = join(dir, stagedFilename);
    const stagedMetaPath = join(dir, STAGED_RUNTIME_UPDATE_FILENAME);
    writeFileSync(stagedPath, payload);
    writeFileSync(
      stagedMetaPath,
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.2.0',
        sha256,
        archiveFilename: stagedFilename,
        sizeBytes: payload.byteLength,
        compression: 'gzip',
        stagedAt: new Date().toISOString(),
      }),
      'utf8',
    );

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      checkRemoteFreshness: false,
    });

    const startPromise = mgr.start();
    await importStarted;
    mgr.cancel();
    await startPromise;

    assert.equal(existsSync(stagedPath), true, 'aborted import must keep staged archive on disk');
    assert.equal(existsSync(stagedMetaPath), true, 'aborted import must keep staged metadata on disk');
    assert.equal(
      mgr.readStagedUpdateState()?.failedImportAttempts,
      0,
      'aborted import must not increment failedImportAttempts',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager foreground retry resumes pre-allocated parallel .part with incomplete .chunks.json without hashing or re-fetching completed chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-parallel-resume-'));
  try {
    // 16 MiB + 1 byte triggers tryDownloadParallel() (>= 16 MiB) with 3 chunks: [8 MiB, 8 MiB, 1 byte]
    const chunkSize = 8 * 1024 * 1024;
    const payload = Buffer.alloc(16 * 1024 * 1024 + 1);
    payload.fill(0x21, 0, chunkSize);
    payload.fill(0x42, chunkSize, chunkSize * 2);
    payload[chunkSize * 2] = 0x7f;
    const sha256 = createHash('sha256').update(payload).digest('hex');

    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-amd64.tar.gz';
    const partPath = join(dir, 'hi0-runtime_v1-amd64.tar.gz.part');
    const chunksMetaPath = `${partPath}.chunks.json`;

    // Seed a pre-allocated sparse .part file where only chunk 0 was written before interruption
    const sparsePart = Buffer.alloc(payload.byteLength, 0);
    payload.subarray(0, chunkSize).copy(sparsePart, 0);
    writeFileSync(partPath, sparsePart);
    writeFileSync(
      chunksMetaPath,
      JSON.stringify({
        url: archiveUrl,
        totalBytes: payload.byteLength,
        chunkSize,
        done: [0],
      }),
      'utf8',
    );

    const fetchedRanges: string[] = [];
    let partExistedAtHead = false;
    let metaExistedAtHead = false;
    const observedPhases: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'amd64',
            format: 'wsl-rootfs',
            version: '1.2.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256,
            compression: 'gzip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrl && method === 'HEAD') {
        partExistedAtHead = existsSync(partPath);
        metaExistedAtHead = existsSync(chunksMetaPath);
        return new Response(null, {
          status: 200,
          headers: {
            'Accept-Ranges': 'bytes',
            'Content-Length': String(payload.byteLength),
          },
        });
      }
      if (url === archiveUrl && method === 'GET') {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const range = headers.Range ?? headers.range ?? '';
        fetchedRanges.push(range);
        const match = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(match, `Expected Range header, got: ${range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
            'Accept-Ranges': 'bytes',
          },
        });
      }
      return new Response(null, { status: 404 });
    };

    let importedSize = 0;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive(archivePath) {
        importedSize = readFileSync(archivePath).byteLength;
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
      async reset() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
      onChange: (snap) => {
        if (observedPhases[observedPhases.length - 1] !== snap.phase) {
          observedPhases.push(snap.phase);
        }
      },
    });

    const snap = await mgr.start({ forceRetry: true });
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(partExistedAtHead, true, 'pre-allocated .part must be preserved before parallel resume');
    assert.equal(metaExistedAtHead, true, 'incomplete .chunks.json must be preserved before parallel resume');
    assert.deepEqual(
      [...fetchedRanges].sort(),
      [
        `bytes=${chunkSize}-${chunkSize * 2 - 1}`,
        `bytes=${chunkSize * 2}-${payload.byteLength - 1}`,
      ].sort(),
      'foreground retry must fetch only missing byte ranges and skip completed chunk 0',
    );
    const firstDownloadingIdx = observedPhases.indexOf('downloading');
    const firstVerifyingIdx = observedPhases.indexOf('verifying');
    assert.ok(firstDownloadingIdx >= 0, 'must enter downloading phase to resume missing chunks');
    assert.ok(
      firstVerifyingIdx > firstDownloadingIdx,
      `must not enter verifying phase before downloading resumes (phases: ${observedPhases.join(' -> ')})`,
    );
    assert.equal(importedSize, payload.byteLength);
    assert.equal(existsSync(partPath), false);
    assert.equal(existsSync(chunksMetaPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager foreground retry after IMPORT_FAILED reuses completed single-stream .part without .chunks.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-single-import-retry-'));
  try {
    const payload = Buffer.from('single-stream-completed-archive-'.repeat(256), 'utf8');
    const sha256 = createHash('sha256').update(payload).digest('hex');
    const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-amd64.tar.gz';

    let archiveFetchCount = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === manifestUrl) {
        return new Response(
          JSON.stringify({
            image: 'hi0-runtime:v1',
            arch: 'amd64',
            format: 'wsl-rootfs',
            version: '1.2.0',
            url: archiveUrl,
            sizeBytes: payload.byteLength,
            sha256,
            compression: 'gzip',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === archiveUrl) {
        archiveFetchCount += 1;
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Length': String(payload.byteLength) },
        });
      }
      return new Response(null, { status: 404 });
    };

    let importAttempts = 0;
    const driver: RuntimeBootstrapDriver = {
      image: 'hi0-runtime:v1',
      runtime: 'wsl2',
      guestArch: 'amd64',
      imageFormat: 'wsl-rootfs',
      supportsGzipArchive: true,
      async checkContainerCli() {
        return true;
      },
      async ensureSystemStarted() {},
      async hasImage() {
        return false;
      },
      async loadImageArchive() {
        importAttempts += 1;
        if (importAttempts === 1) {
          throw new Error('transient WSL2 import failure');
        }
      },
      async ensureRunning() {
        return { vmRunning: true, waylandReady: true };
      },
      async reset() {
        return { vmRunning: true, waylandReady: true };
      },
    };

    const mgr = new RuntimeBootstrapManager({
      driver,
      cacheDir: dir,
      manifestUrl,
      fetchFn: fakeFetch,
    });

    const partPath = join(dir, 'hi0-runtime_v1-amd64.tar.gz.part');
    const chunksMetaPath = `${partPath}.chunks.json`;

    const snap1 = await mgr.start();
    assert.equal(snap1.phase, 'error');
    assert.equal(snap1.errorCode, 'IMPORT_FAILED');
    assert.equal(archiveFetchCount, 1);
    assert.equal(existsSync(partPath), true);
    assert.equal(existsSync(chunksMetaPath), false);

    const snap2 = await mgr.start({ forceRetry: true });
    assert.equal(snap2.phase, 'ready');
    assert.equal(snap2.ready, true);
    assert.equal(archiveFetchCount, 1, 'retry after IMPORT_FAILED with single-stream .part must make zero archive fetches');
    assert.equal(importAttempts, 2);
    assert.equal(existsSync(partPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager foreground retry clears corrupt completed .part, malformed .chunks.json, and mismatched totalBytes before re-downloading', async () => {
  const scenarios = [
    'corrupt-completed-parallel',
    'corrupt-completed-single',
    'malformed-chunks-meta',
    'mismatched-total-bytes',
  ] as const;

  for (const scenario of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), `hi0-bs-invalid-part-${scenario}-`));
    try {
      const goodPayload = Buffer.from(`good-archive-${scenario}-`.repeat(256), 'utf8');
      const goodSha = createHash('sha256').update(goodPayload).digest('hex');
      const manifestUrl = 'https://dl.hi0.dev/runtime/v1/manifest.json';
      const archiveUrl = 'https://dl.hi0.dev/runtime/v1/hi0-runtime-amd64.tar.gz';
      const partPath = join(dir, 'hi0-runtime_v1-amd64.tar.gz.part');
      const chunksMetaPath = `${partPath}.chunks.json`;

      if (scenario === 'corrupt-completed-parallel') {
        const corruptPayload = Buffer.alloc(goodPayload.byteLength, 0xee);
        writeFileSync(partPath, corruptPayload);
        writeFileSync(
          chunksMetaPath,
          JSON.stringify({
            url: archiveUrl,
            totalBytes: goodPayload.byteLength,
            chunkSize: goodPayload.byteLength,
            done: [0],
            completed: true,
          }),
          'utf8',
        );
      } else if (scenario === 'corrupt-completed-single') {
        const corruptPayload = Buffer.alloc(goodPayload.byteLength, 0xdd);
        writeFileSync(partPath, corruptPayload);
      } else if (scenario === 'malformed-chunks-meta') {
        writeFileSync(partPath, Buffer.alloc(goodPayload.byteLength, 0x11));
        writeFileSync(chunksMetaPath, '{"totalBytes": truncated', 'utf8');
      } else {
        writeFileSync(partPath, Buffer.alloc(goodPayload.byteLength - 64, 0x22));
        writeFileSync(
          chunksMetaPath,
          JSON.stringify({
            url: archiveUrl,
            totalBytes: goodPayload.byteLength - 64,
            chunkSize: 1024,
            done: [0],
          }),
          'utf8',
        );
      }

      let partExistedAtFirstArchiveFetch = true;
      let metaExistedAtFirstArchiveFetch = true;
      let archiveFetchCount = 0;

      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === manifestUrl) {
          return new Response(
            JSON.stringify({
              image: 'hi0-runtime:v1',
              arch: 'amd64',
              format: 'wsl-rootfs',
              version: '1.2.0',
              url: archiveUrl,
              sizeBytes: goodPayload.byteLength,
              sha256: goodSha,
              compression: 'gzip',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === archiveUrl) {
          if (archiveFetchCount === 0) {
            partExistedAtFirstArchiveFetch = existsSync(partPath);
            metaExistedAtFirstArchiveFetch = existsSync(chunksMetaPath);
          }
          archiveFetchCount += 1;
          if (method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Content-Length': String(goodPayload.byteLength) },
            });
          }
          return new Response(goodPayload, {
            status: 200,
            headers: { 'Content-Length': String(goodPayload.byteLength) },
          });
        }
        return new Response(null, { status: 404 });
      };

      let importedContent: Buffer | null = null;
      const driver: RuntimeBootstrapDriver = {
        image: 'hi0-runtime:v1',
        runtime: 'wsl2',
        guestArch: 'amd64',
        imageFormat: 'wsl-rootfs',
        supportsGzipArchive: true,
        async checkContainerCli() {
          return true;
        },
        async ensureSystemStarted() {},
        async hasImage() {
          return false;
        },
        async loadImageArchive(archivePath) {
          importedContent = readFileSync(archivePath);
        },
        async ensureRunning() {
          return { vmRunning: true, waylandReady: true };
        },
        async reset() {
          return { vmRunning: true, waylandReady: true };
        },
      };

      const mgr = new RuntimeBootstrapManager({
        driver,
        cacheDir: dir,
        manifestUrl,
        fetchFn: fakeFetch,
      });

      const snap = await mgr.start({ forceRetry: true });
      assert.equal(snap.phase, 'ready', `scenario ${scenario} must recover cleanly`);
      assert.equal(snap.ready, true);
      assert.equal(
        partExistedAtFirstArchiveFetch,
        false,
        `scenario ${scenario}: stale .part must be deleted before re-downloading`,
      );
      assert.equal(
        metaExistedAtFirstArchiveFetch,
        false,
        `scenario ${scenario}: stale .chunks.json must be deleted before re-downloading`,
      );
      assert.ok(archiveFetchCount >= 1);
      assert.ok(importedContent && Buffer.compare(importedContent, goodPayload) === 0);
      assert.equal(existsSync(partPath), false);
      assert.equal(existsSync(chunksMetaPath), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('RuntimeBootstrapManager + WslVmDriver: remote upgrade rollback on vmRunning=false, waylandReady=false, or ensureRunning throw preserves prior distro and installed-image-state', async () => {
  const failureModes: Array<{
    name: string;
    ensureRunning: () => Promise<{ vmRunning: boolean; waylandReady: boolean }>;
  }> = [
    {
      name: 'vmRunning=false',
      ensureRunning: async () => ({ vmRunning: false, waylandReady: false }),
    },
    {
      name: 'waylandReady=false',
      ensureRunning: async () => ({ vmRunning: true, waylandReady: false }),
    },
    {
      name: 'ensureRunning throws',
      ensureRunning: async () => {
        throw new Error('WSL2 distro failed to boot');
      },
    },
  ];

  for (const mode of failureModes) {
    const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-remote-rb-'));
    const cacheDir = join(dir, 'cache');
    const dataDir = join(dir, 'data');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const payload = gzipSync(Buffer.from(`remote-broken-${mode.name}-`.repeat(128)));
    const payloadSha = createHash('sha256').update(payload).digest('hex');
    const priorSha = 'b'.repeat(64);
    writeFileSync(
      join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
      JSON.stringify({
        image: 'hi0-runtime:v1',
        arch: 'amd64',
        format: 'wsl-rootfs',
        version: '1.0.0',
        sha256: priorSha,
        importedAt: new Date(0).toISOString(),
      }),
    );

    const prevInstallDir = join(dataDir, 'wsl', 'Hi0Computer');
    mkdirSync(prevInstallDir, { recursive: true });
    const prevVhdx = join(prevInstallDir, 'ext4.vhdx');
    writeFileSync(prevVhdx, 'working-prior-vhdx');

    const registeredDistros = new Set<string>(['Hi0Computer']);
    let lastStagedDir = '';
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
          lastStagedDir = args[2]!;
          mkdirSync(lastStagedDir, { recursive: true });
          writeFileSync(join(lastStagedDir, 'ext4.vhdx'), 'broken-new-vhdx');
          return { stdout: '', stderr: '' };
        }
        if (args[0] === '--unregister') {
          registeredDistros.delete(args[1]!);
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
    });
    // Force remote download path even though prior distro exists on disk
    wslDriver.hasImage = async () => false;
    wslDriver.ensureRunning = async () => {
      const res = await mode.ensureRunning();
      return {
        runtime: 'wsl2',
        vmName: wslDriver.vmName,
        image: wslDriver.image,
        vmRunning: res.vmRunning,
        waylandReady: res.waylandReady,
        workspaceDir: wslDriver.workspaceDir,
        apps: [],
      };
    };

    try {
      const mgr = new RuntimeBootstrapManager({
        driver: wslDriver,
        cacheDir,
        manifestUrl: 'https://releases.hi0.computer/manifest.json',
        fetchFn: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/manifest.json')) {
            return new Response(
              JSON.stringify({
                platforms: {
                  'linux/amd64:wsl-rootfs': {
                    image: 'hi0-runtime:v1',
                    arch: 'amd64',
                    format: 'wsl-rootfs',
                    version: '2.0.0',
                    url: 'https://releases.hi0.computer/hi0-runtime-amd64-rootfs.tar.gz',
                    sizeBytes: payload.byteLength,
                    sha256: payloadSha,
                    compression: 'gzip',
                  },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(payload, {
            status: 200,
            headers: { 'Content-Length': String(payload.byteLength) },
          });
        }) as typeof fetch,
      });

      const snap = await mgr.start();
      assert.equal(snap.phase, 'error', `${mode.name}: expected error phase`);
      assert.equal(snap.errorCode, 'VM_START_FAILED', `${mode.name}: expected VM_START_FAILED`);
      assert.equal(wslDriver.distroName, 'Hi0Computer', `${mode.name}: active distro must roll back`);
      const pointer = JSON.parse(readFileSync(join(dataDir, 'wsl-active-distro.json'), 'utf8')) as {
        distroName: string;
        installDir: string;
      };
      assert.equal(pointer.distroName, 'Hi0Computer', `${mode.name}: active-distro.json must roll back`);
      assert.equal(existsSync(prevVhdx), true, `${mode.name}: prior ext4.vhdx must remain intact`);
      assert.ok(lastStagedDir, `${mode.name}: staged dir should have been created`);
      assert.equal(existsSync(lastStagedDir), false, `${mode.name}: failed staged dir must be deleted`);
      assert.equal(registeredDistros.has('Hi0Computer'), true);
      assert.equal(registeredDistros.size, 1, `${mode.name}: failed staged distro must be unregistered`);
      const installedState = mgr.readInstalledImageState();
      assert.equal(installedState?.version, '1.0.0', `${mode.name}: installed-image-state must remain unchanged`);
      assert.equal(installedState?.sha256, priorSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('RuntimeBootstrapManager + WslVmDriver: bundled upgrade rolls back on Step 7 failure and commits on subsequent success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-bundled-tx-'));
  const bundledDir = join(dir, 'bundled');
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const gzPayload = gzipSync(Buffer.from('bundled-v2-rootfs-'.repeat(128)));
  const gzSha = createHash('sha256').update(gzPayload).digest('hex');
  const gzName = 'hi0-runtime-v1-amd64-rootfs.tar.gz';
  writeFileSync(join(bundledDir, gzName), gzPayload);
  writeFileSync(`${join(bundledDir, gzName)}.sha256`, `${gzSha}  ${gzName}\n`);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      platforms: {
        'linux/amd64:wsl-rootfs': {
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-rootfs',
          version: '2.0.0',
          file: gzName,
          sha256: gzSha,
          compression: 'gzip',
        },
      },
    }),
  );

  const priorSha = 'c'.repeat(64);
  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: priorSha,
      importedAt: new Date(0).toISOString(),
    }),
  );

  const prevInstallDir = join(dataDir, 'wsl', 'Hi0Computer');
  mkdirSync(prevInstallDir, { recursive: true });
  const prevVhdx = join(prevInstallDir, 'ext4.vhdx');
  writeFileSync(prevVhdx, 'prior-bundled-vhdx');

  const registeredDistros = new Set<string>(['Hi0Computer']);
  const stagedDirs: string[] = [];
  let shouldBootSucceed = false;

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
        stagedDirs.push(args[2]!);
        mkdirSync(args[2]!, { recursive: true });
        writeFileSync(join(args[2]!, 'ext4.vhdx'), 'staged-bundled-vhdx');
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });
  wslDriver.ensureRunning = async () => ({
    runtime: 'wsl2',
    vmName: wslDriver.vmName,
    image: wslDriver.image,
    vmRunning: shouldBootSucceed,
    waylandReady: shouldBootSucceed,
    workspaceDir: wslDriver.workspaceDir,
    apps: [],
  });

  try {
    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir,
      bundledImageDir: bundledDir,
      checkRemoteFreshness: false,
    });

    // Attempt 1: boot fails -> rolls back staged distro and preserves 1.1.0 metadata
    const failedSnap = await mgr.start();
    assert.equal(failedSnap.phase, 'error');
    assert.equal(failedSnap.errorCode, 'VM_START_FAILED');
    assert.equal(wslDriver.distroName, 'Hi0Computer');
    assert.equal(existsSync(prevVhdx), true);
    assert.equal(existsSync(stagedDirs[0]!), false, 'failed bundled staged dir must be deleted');
    assert.equal(mgr.readInstalledImageState()?.version, '1.1.0');
    assert.equal(mgr.readInstalledImageState()?.sha256, priorSha);

    // Attempt 2: boot succeeds -> writes 2.0.0 metadata and commits retirement of old distro
    shouldBootSucceed = true;
    const okSnap = await mgr.start({ forceRetry: true });
    assert.equal(okSnap.phase, 'ready');
    assert.equal(okSnap.ready, true);
    assert.equal(okSnap.installedImageVersion, '2.0.0');
    assert.equal(okSnap.installedImageSha256, gzSha);
    assert.equal(mgr.readInstalledImageState()?.version, '2.0.0');
    assert.notEqual(wslDriver.distroName, 'Hi0Computer');
    assert.equal(registeredDistros.has('Hi0Computer'), false, 'commit() must unregister prior distro after Step 7 succeeds');
    assert.equal(registeredDistros.has(wslDriver.distroName), true);
    assert.equal(existsSync(stagedDirs[1]!), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager + WslVmDriver: failed background-staged update rolls back, boots prior distro, clears staged files, and avoids boot loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-staged-rb-'));
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const brokenPayload = gzipSync(Buffer.from('broken-staged-v120-'.repeat(128)));
  const brokenSha = createHash('sha256').update(brokenPayload).digest('hex');
  const priorSha = 'd'.repeat(64);
  const stagedArchiveFilename = 'hi0-runtime_v1-amd64.staged.tar.gz';
  const stagedArchivePath = join(cacheDir, stagedArchiveFilename);
  const stagedMetaPath = join(cacheDir, STAGED_RUNTIME_UPDATE_FILENAME);

  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: priorSha,
      importedAt: new Date(0).toISOString(),
    }),
  );
  writeFileSync(stagedArchivePath, brokenPayload);
  writeFileSync(
    stagedMetaPath,
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.2.0',
      sha256: brokenSha,
      archiveFilename: stagedArchiveFilename,
      sizeBytes: brokenPayload.byteLength,
      compression: 'gzip',
      stagedAt: new Date().toISOString(),
    }),
  );

  const prevInstallDir = join(dataDir, 'wsl', 'Hi0Computer');
  mkdirSync(prevInstallDir, { recursive: true });
  const prevVhdx = join(prevInstallDir, 'ext4.vhdx');
  writeFileSync(prevVhdx, 'working-v110-vhdx');

  const registeredDistros = new Set<string>(['Hi0Computer']);
  let stagedDistroName = '';
  let stagedDirPath = '';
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
        stagedDistroName = args[1]!;
        stagedDirPath = args[2]!;
        registeredDistros.add(stagedDistroName);
        mkdirSync(stagedDirPath, { recursive: true });
        writeFileSync(join(stagedDirPath, 'ext4.vhdx'), 'broken-v120-vhdx');
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });
  wslDriver.ensureRunning = async () => {
    bootedDistros.push(wslDriver.distroName);
    const isPrior = wslDriver.distroName === 'Hi0Computer';
    return {
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning: isPrior,
      waylandReady: isPrior,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    };
  };

  let archiveDownloadAttempts = 0;
  try {
    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir,
      manifestUrl: 'https://releases.hi0.computer/manifest.json',
      checkRemoteFreshness: true,
      fetchFn: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith('/manifest.json')) {
          return new Response(
            JSON.stringify({
              platforms: {
                'linux/amd64:wsl-rootfs': {
                  image: 'hi0-runtime:v1',
                  arch: 'amd64',
                  format: 'wsl-rootfs',
                  version: '1.2.0',
                  url: 'https://releases.hi0.computer/hi0-runtime-amd64-rootfs.tar.gz',
                  sizeBytes: brokenPayload.byteLength,
                  sha256: brokenSha,
                  compression: 'gzip',
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        archiveDownloadAttempts += 1;
        return new Response(brokenPayload, { status: 200 });
      }) as typeof fetch,
    });

    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready', 'should recover by booting restored prior distro');
    assert.equal(snap.ready, true);
    assert.equal(wslDriver.distroName, 'Hi0Computer');
    assert.deepEqual(bootedDistros, [stagedDistroName, 'Hi0Computer']);
    assert.equal(registeredDistros.has(stagedDistroName), false, 'broken staged distro must be unregistered');
    assert.equal(registeredDistros.has('Hi0Computer'), true, 'prior distro must remain registered');
    assert.equal(existsSync(stagedDirPath), false, 'broken staged install dir must be deleted');
    assert.equal(existsSync(prevVhdx), true, 'prior ext4.vhdx must remain intact');
    assert.equal(existsSync(stagedArchivePath), false, 'broken staged archive must be cleared');
    assert.equal(existsSync(stagedMetaPath), false, 'broken staged metadata must be cleared');
    assert.equal(mgr.readInstalledImageState()?.version, '1.1.0');
    assert.equal(mgr.readInstalledImageState()?.sha256, priorSha);

    // Subsequent start with freshness check must NOT re-stage the blacklisted broken digest
    await mgr.start({ forceRetry: true });
    await mgr.waitForBackgroundUpdate();
    assert.equal(archiveDownloadAttempts, 0, 'blacklisted broken digest must not be re-downloaded');
    assert.equal(existsSync(stagedMetaPath), false, 'blacklisted broken digest must not be re-staged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager + WslVmDriver: resetToIdle() during Step 7 rolls back staged distro and preserves installed-image-state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-wsl-reset-rb-'));
  const bundledDir = join(dir, 'bundled');
  const cacheDir = join(dir, 'cache');
  const dataDir = join(dir, 'data');
  mkdirSync(bundledDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const gzPayload = gzipSync(Buffer.from('bundled-reset-v2-'.repeat(128)));
  const gzSha = createHash('sha256').update(gzPayload).digest('hex');
  const gzName = 'hi0-runtime-v1-amd64-rootfs.tar.gz';
  writeFileSync(join(bundledDir, gzName), gzPayload);
  writeFileSync(`${join(bundledDir, gzName)}.sha256`, `${gzSha}  ${gzName}\n`);
  writeFileSync(
    join(bundledDir, 'manifest.json'),
    JSON.stringify({
      platforms: {
        'linux/amd64:wsl-rootfs': {
          image: 'hi0-runtime:v1',
          arch: 'amd64',
          format: 'wsl-rootfs',
          version: '2.0.0',
          file: gzName,
          sha256: gzSha,
          compression: 'gzip',
        },
      },
    }),
  );

  const priorSha = 'e'.repeat(64);
  writeFileSync(
    join(cacheDir, RUNTIME_IMAGE_STATE_FILENAME),
    JSON.stringify({
      image: 'hi0-runtime:v1',
      arch: 'amd64',
      format: 'wsl-rootfs',
      version: '1.1.0',
      sha256: priorSha,
      importedAt: new Date(0).toISOString(),
    }),
  );

  const prevInstallDir = join(dataDir, 'wsl', 'Hi0Computer');
  mkdirSync(prevInstallDir, { recursive: true });
  writeFileSync(join(prevInstallDir, 'ext4.vhdx'), 'prior-vhdx');

  const registeredDistros = new Set<string>(['Hi0Computer']);
  let stagedDirPath = '';
  let releaseEnsureRunning!: () => void;
  let notifyEnsureStarted!: () => void;
  const ensureStarted = new Promise<void>((resolve) => {
    notifyEnsureStarted = resolve;
  });
  const ensureGate = new Promise<void>((resolve) => {
    releaseEnsureRunning = resolve;
  });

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
        stagedDirPath = args[2]!;
        mkdirSync(stagedDirPath, { recursive: true });
        writeFileSync(join(stagedDirPath, 'ext4.vhdx'), 'staged-vhdx');
        return { stdout: '', stderr: '' };
      }
      if (args[0] === '--unregister') {
        registeredDistros.delete(args[1]!);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    },
  });
  wslDriver.ensureRunning = async () => {
    notifyEnsureStarted();
    await ensureGate;
    return {
      runtime: 'wsl2',
      vmName: wslDriver.vmName,
      image: wslDriver.image,
      vmRunning: true,
      waylandReady: true,
      workspaceDir: wslDriver.workspaceDir,
      apps: [],
    };
  };

  try {
    const mgr = new RuntimeBootstrapManager({
      driver: wslDriver,
      cacheDir,
      bundledImageDir: bundledDir,
      checkRemoteFreshness: false,
    });

    const startPromise = mgr.start();
    await ensureStarted;
    assert.ok(stagedDirPath, 'staged dir should exist while Step 7 is in flight');
    assert.equal(existsSync(stagedDirPath), true);

    // Supersede in-flight Step 7 with resetToIdle()
    const resetSnap = mgr.resetToIdle();
    assert.equal(resetSnap.phase, 'idle');

    // Allow ensureRunning() to resolve; stale run must roll back instead of committing
    releaseEnsureRunning();
    await startPromise;

    assert.equal(mgr.getSnapshot().phase, 'idle');
    assert.equal(wslDriver.distroName, 'Hi0Computer', 'stale Step 7 must roll back active distro');
    assert.equal(registeredDistros.has('Hi0Computer'), true);
    assert.equal(registeredDistros.size, 1, 'stale staged distro must be unregistered');
    assert.equal(existsSync(stagedDirPath), false, 'stale staged dir must be deleted');
    assert.equal(mgr.readInstalledImageState()?.version, '1.1.0', 'installed-image-state must not be overwritten');
    assert.equal(mgr.readInstalledImageState()?.sha256, priorSha);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RuntimeBootstrapManager performs single archive read on fused staged, bundled, and cached .part paths', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-bs-single-read-'));
  try {
    const gzBytes = gzipSync(Buffer.from('single-pass-verify-decompress-'.repeat(256), 'utf8'));
    const gzSha = createHash('sha256').update(gzBytes).digest('hex');
    const readCounts = new Map<string, number>(); const realOpen = fs.open.bind(fs);
    t.mock.method(fs, 'open', ((p: fs.PathLike, ...r: unknown[]) => {
      readCounts.set(String(p), (readCounts.get(String(p)) ?? 0) + 1);
      return (realOpen as (...a: unknown[]) => unknown)(p, ...r);
    }) as typeof fs.open);
    const makeDriver = (hasImg = false): RuntimeBootstrapDriver => ({
      image: 'hi0-runtime:v1', runtime: 'apple-container', guestArch: 'arm64', imageFormat: 'oci',
      supportsGzipArchive: false, supportsZstdArchive: false,
      checkContainerCli: async () => true, ensureSystemStarted: async () => {},
      hasImage: async () => hasImg, loadImageArchive: async () => {},
      ensureRunning: async () => ({ vmRunning: true, waylandReady: true }),
    });
    const bundledDir = join(dir, 'b'); mkdirSync(bundledDir, { recursive: true });
    const bundledArchive = join(bundledDir, 'hi0-runtime-v1-arm64.tar.gz'); writeFileSync(bundledArchive, gzBytes);
    writeFileSync(join(bundledDir, 'manifest.json'), JSON.stringify({ image: 'hi0-runtime:v1', arch: 'arm64', format: 'oci', version: '2.0.0', url: 'hi0-runtime-v1-arm64.tar.gz', sha256: gzSha, sizeBytes: gzBytes.byteLength, compression: 'gzip' }));
    assert.equal((await new RuntimeBootstrapManager({ driver: makeDriver(false), cacheDir: join(dir, 'c1'), bundledImageDir: bundledDir, checkRemoteFreshness: false }).start()).ready, true);
    assert.equal(readCounts.get(bundledArchive), 1, 'bundled archive must be read once');
    const c2 = join(dir, 'c2'); mkdirSync(c2, { recursive: true });
    const partPath = join(c2, 'hi0-runtime_v1-arm64.tar.gz.part'); writeFileSync(partPath, gzBytes);
    assert.equal((await new RuntimeBootstrapManager({
      driver: makeDriver(false), cacheDir: c2, manifestUrl: 'https://dl.hi0.dev/runtime/v1/manifest.json', checkRemoteFreshness: false,
      fetchFn: async () => new Response(JSON.stringify({ image: 'hi0-runtime:v1', arch: 'arm64', format: 'oci', version: '2.0.0', url: 'https://dl.hi0.dev/runtime/v1/hi0.tar.gz', sha256: gzSha, sizeBytes: gzBytes.byteLength, compression: 'gzip' }), { status: 200 }),
    }).start()).ready, true);
    assert.equal(readCounts.get(partPath), 1, 'cached .part archive must be read once');
    const c3 = join(dir, 'c3'); mkdirSync(c3, { recursive: true });
    const stagedArchive = join(c3, 'hi0-runtime_v1-arm64.staged.tar.gz'); writeFileSync(stagedArchive, gzBytes);
    writeFileSync(join(c3, 'runtime-staged-update.json'), JSON.stringify({ image: 'hi0-runtime:v1', arch: 'arm64', format: 'oci', version: '2.1.0', sha256: gzSha, archiveFilename: 'hi0-runtime_v1-arm64.staged.tar.gz', sizeBytes: gzBytes.byteLength, compression: 'gzip', stagedAt: new Date().toISOString() }));
    assert.equal((await new RuntimeBootstrapManager({ driver: makeDriver(true), cacheDir: c3, checkRemoteFreshness: false }).start()).ready, true);
    assert.equal(readCounts.get(stagedArchive), 1, 'staged archive must be read once');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
