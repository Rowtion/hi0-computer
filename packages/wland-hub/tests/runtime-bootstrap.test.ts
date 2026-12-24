import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  RuntimeBootstrapManager,
  type RuntimeBootstrapDriver,
} from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';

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
