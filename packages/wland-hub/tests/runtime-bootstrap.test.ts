import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { downloadParallelRanges } from '../src/download-manager.js';
import { RuntimeBootstrapManager, type RuntimeBootstrapDriver } from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import { WslVmDriver } from '../src/wsl-vm-driver.js';

async function startFixtureServer(
  payload: Buffer,
  opts?: { overrideSha256?: string },
): Promise<{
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
    });
    const snap = await mgr.start();
    assert.equal(snap.phase, 'ready');
    assert.equal(snap.ready, true);
    assert.equal(snap.percent, 100);
    assert.equal(vmStarted, true);
    assert.deepEqual(fixture.rangeRequests, [`bytes=${splitAt}-`]);
    assert.ok(importedBytes);
    assert.equal(Buffer.compare(importedBytes, payload), 0);
    assert.equal(
      existsSync(partPath),
      false,
      'temporary .part archive should be cleaned after import',
    );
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
    const before = (await (
      await fetch(`${hub.url}/api/system/bootstrap`, { headers: authHeaders })
    ).json()) as {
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
    const after = (await (
      await fetch(`${hub.url}/api/system/bootstrap`, { headers: authHeaders })
    ).json()) as {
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
      const archiveUrl = `https://dl.hi0.app/runtime/v1/hi0-runtime-${mode}.tar.gz`;
      const manifestUrl = 'https://dl.hi0.app/runtime/v1/manifest.json';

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

      // Attempt 1: downloads archive, verifies SHA-256, then fails during import -> partPath must stay on disk
      const snap1 = await mgr.start();
      assert.equal(snap1.phase, 'error');
      assert.equal(snap1.errorCode, 'IMPORT_FAILED');
      assert.equal(archiveFetchCount, 1);
      assert.equal(
        existsSync(partPath),
        true,
        `partPath must be preserved after IMPORT_FAILED (${mode})`,
      );

      // Simulate parallel chunk metadata file left on disk alongside verified partPath
      writeFileSync(
        chunksMetaPath,
        JSON.stringify({
          url: archiveUrl,
          totalBytes: payload.byteLength,
          chunkSize: 1024,
          done: [0],
          completed: true,
        }),
        'utf8',
      );

      // Attempt 2: retry detects verified partPath -> ZERO archive fetches, imports immediately, then deletes partPath + chunks.json
      const snap2 = await mgr.start({ forceRetry: true });
      assert.equal(snap2.phase, 'ready');
      assert.equal(snap2.ready, true);
      assert.equal(
        archiveFetchCount,
        1,
        `retry after IMPORT_FAILED must make zero archive fetches (${mode})`,
      );
      assert.equal(importAttempts, 2);
      assert.equal(
        existsSync(partPath),
        false,
        `partPath should be cleaned after import succeeds (${mode})`,
      );
      assert.equal(
        existsSync(chunksMetaPath),
        false,
        `.chunks.json should be cleaned after import succeeds (${mode})`,
      );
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
    const manifestUrl = 'https://dl.hi0.app/runtime/v1/manifest.json';
    const archiveUrl = 'https://dl.hi0.app/runtime/v1/hi0-runtime-amd64.tar.gz';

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
    assert.equal(
      tarExistedDuringImport,
      false,
      'uncompressed .tar must never be created for WslVmDriver',
    );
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

    const ok1 = await downloadParallelRanges({
      url: 'https://dl.hi0.app/runtime.tar.gz',
      destPath,
      fetchFn: fakeFetch,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
    });
    assert.equal(ok1, true);
    assert.equal(rangeGets, 4);
    assert.equal(
      existsSync(`${destPath}.chunks.json`),
      true,
      '.chunks.json must be preserved with completed marker',
    );
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);

    // Retry should see completed metadata and perform 0 Range GETs without truncating destPath
    const ok2 = await downloadParallelRanges({
      url: 'https://dl.hi0.app/runtime.tar.gz',
      destPath,
      fetchFn: fakeFetch,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
    });
    assert.equal(ok2, true);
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
