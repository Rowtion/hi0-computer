import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createThumbCachePruneScheduler,
  pruneThumbCacheDir,
  pruneThumbCacheDirAsync,
  THUMB_CACHE_MAX_FILES,
} from '../src/routes/space-routes.js';
import { RuntimeBootstrapManager } from '../src/runtime-bootstrap.js';
import { createHubServer } from '../src/server.js';
import {
  resolveSafeSpacePathAsync,
  safeOpenRegularFileNoFollowAsync,
  SpaceConfigManager,
} from '../src/space-config.js';

test('safeOpenRegularFileNoFollowAsync opens regular files and rejects symlinks, directories, and missing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-async-open-'));
  try {
    const filePath = join(dir, 'sample.png');
    const payload = Buffer.from('png-bytes-12345');
    writeFileSync(filePath, payload);

    const opened = await safeOpenRegularFileNoFollowAsync(filePath);
    try {
      assert.equal(opened.stats.size, payload.length);
      assert.equal(opened.stats.isFile(), true);
    } finally {
      closeSync(opened.fd);
    }

    const linkPath = join(dir, 'link.png');
    symlinkSync(filePath, linkPath);
    await assert.rejects(
      () => safeOpenRegularFileNoFollowAsync(linkPath),
      (err: NodeJS.ErrnoException) => err.code === 'ELOOP',
    );

    const subDir = join(dir, 'subdir');
    mkdirSync(subDir);
    await assert.rejects(
      () => safeOpenRegularFileNoFollowAsync(subDir),
      (err: NodeJS.ErrnoException) => err.code === 'EISDIR',
    );

    await assert.rejects(
      () => safeOpenRegularFileNoFollowAsync(join(dir, 'missing.png')),
      (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSafeSpacePathAsync enforces confinement and rejects symlink escapes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-async-resolve-'));
  const outside = mkdtempSync(join(tmpdir(), 'hi0-async-outside-'));
  try {
    const spaceDir = join(root, 'space');
    mkdirSync(join(spaceDir, 'out'), { recursive: true });
    const okFile = join(spaceDir, 'out', 'img.png');
    writeFileSync(okFile, 'ok');
    symlinkSync(outside, join(spaceDir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');

    const resolved = await resolveSafeSpacePathAsync(spaceDir, 'out/img.png');
    assert.equal(resolved.endsWith(join('out', 'img.png')), true);

    await assert.rejects(
      () => resolveSafeSpacePathAsync(spaceDir, '../outside.png'),
      /escapes Space directory/i,
    );
    await assert.rejects(
      () => resolveSafeSpacePathAsync(spaceDir, 'escape/secret.png'),
      /escapes Space directory/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('pruneThumbCacheDirAsync enforces maxFiles and maxBytes while preserving .staging, dotfiles, .tmp, and symlinks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-async-prune-'));
  try {
    const thumbDir = join(dir, 'thumb-cache');
    const stagingDir = join(thumbDir, '.staging');
    mkdirSync(stagingDir, { recursive: true });

    const outsideFile = join(dir, 'outside.png');
    writeFileSync(outsideFile, 'keep-me');
    symlinkSync(outsideFile, join(thumbDir, 'link.png'));

    const stagingFile = join(stagingDir, 'active-in.png');
    const dotFile = join(thumbDir, '.keep');
    const tmpFile = join(thumbDir, 'inflight.png.tmp');
    writeFileSync(stagingFile, Buffer.alloc(512, 1));
    writeFileSync(dotFile, Buffer.alloc(128, 2));
    writeFileSync(tmpFile, Buffer.alloc(512, 3));

    const baseTime = Date.now() - 10_000;
    for (let i = 0; i < 6; i += 1) {
      const p = join(thumbDir, `thumb-${i}.png`);
      writeFileSync(p, Buffer.alloc(100, i));
      const t = new Date(baseTime + i * 1000);
      utimesSync(p, t, t);
    }

    const pruned = await pruneThumbCacheDirAsync(thumbDir, 3, 250);
    assert.equal(pruned.removed, 4);
    assert.equal(pruned.remainingFiles, 2);
    assert.equal(pruned.remainingBytes, 200);
    assert.equal(existsSync(join(thumbDir, 'thumb-4.png')), true);
    assert.equal(existsSync(join(thumbDir, 'thumb-5.png')), true);
    assert.equal(existsSync(join(thumbDir, 'thumb-0.png')), false);
    assert.equal(existsSync(stagingFile), true);
    assert.equal(existsSync(dotFile), true);
    assert.equal(existsSync(tmpFile), true);
    assert.equal(existsSync(outsideFile), true);

    const missingResult = await pruneThumbCacheDirAsync(join(dir, 'does-not-exist'));
    assert.deepEqual(missingResult, { removed: 0, remainingFiles: 0, remainingBytes: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createThumbCachePruneScheduler coalesces bursts, enforces single-flight with one trailing rerun, and cancels on dispose', async () => {
  let activeCount = 0;
  let maxConcurrent = 0;
  let callCount = 0;
  const createDeferred = () => {
    let resolveFn!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
      resolveFn = resolvePromise;
    });
    return { promise, resolve: resolveFn };
  };
  const firstRunStarted = createDeferred();
  const firstRunGate = createDeferred();

  const scheduler = createThumbCachePruneScheduler({
    debounceMs: 25,
    pruneFn: async () => {
      callCount += 1;
      activeCount += 1;
      maxConcurrent = Math.max(maxConcurrent, activeCount);
      try {
        if (callCount === 1) {
          firstRunStarted.resolve();
          await firstRunGate.promise;
        } else {
          await delay(10);
        }
        return { removed: 0, remainingFiles: 0, remainingBytes: 0 };
      } finally {
        activeCount -= 1;
      }
    },
  });

  try {
    // 1. Burst of 25 schedules coalesces into a single initial run
    // (Use a ref'd timeout guard because the scheduler intentionally unrefs its debounce timer.)
    for (let i = 0; i < 25; i += 1) {
      scheduler.schedule('/tmp/hi0-scheduler-dir-a');
    }
    const guardAc = new AbortController();
    try {
      await Promise.race([
        firstRunStarted.promise,
        delay(2_000, undefined, { signal: guardAc.signal }).then(() => {
          throw new Error('Timed out waiting for debounced prune run');
        }),
      ]);
    } finally {
      guardAc.abort();
    }
    assert.equal(callCount, 1);
    assert.equal(activeCount, 1);

    // 2. Burst of 15 schedules arriving mid-sweep coalesces into exactly one trailing rerun
    for (let i = 0; i < 15; i += 1) {
      scheduler.schedule('/tmp/hi0-scheduler-dir-a');
    }
    assert.equal(callCount, 1, 'must not start concurrent sweep while first is active');
    firstRunGate.resolve();

    // Wait for trailing rerun to finish
    for (let i = 0; i < 40 && (callCount < 2 || activeCount > 0); i += 1) {
      await delay(15);
    }
    assert.equal(callCount, 2, 'mid-sweep writes must coalesce into exactly one trailing rerun');
    assert.equal(maxConcurrent, 1, 'pruneFn must never overlap for the same directory');
  } finally {
    scheduler.dispose();
  }

  // 3. dispose() cancels pending timers and ignores subsequent schedules
  let postDisposeCalls = 0;
  const disposableScheduler = createThumbCachePruneScheduler({
    debounceMs: 40,
    pruneFn: async () => {
      postDisposeCalls += 1;
      return { removed: 0, remainingFiles: 0, remainingBytes: 0 };
    },
  });
  disposableScheduler.schedule('/tmp/hi0-scheduler-dir-b');
  disposableScheduler.dispose();
  disposableScheduler.schedule('/tmp/hi0-scheduler-dir-b');
  await delay(80);
  assert.equal(postDisposeCalls, 0, 'dispose() must cancel pending debounce timers');
});

test('GET /api/space/thumb handles 30-request burst asynchronously without blocking event loop and prunes cache in background', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-thumb-burst-'));
  const spaceDir = join(dir, 'space');
  const outDir = join(spaceDir, 'out');
  const thumbDir = join(resolve(dir), 'thumb-cache');
  const spaceConfig = new SpaceConfigManager(dir, spaceDir);
  spaceConfig.selectSpace(spaceDir);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(thumbDir, { recursive: true });

  // Pre-populate thumb-cache with 250 older entries (> THUMB_CACHE_MAX_FILES = 200)
  const seedBaseTime = Date.now() - 600_000;
  for (let i = 0; i < 250; i += 1) {
    const p = join(thumbDir, `seed-${String(i).padStart(3, '0')}.png`);
    writeFileSync(p, Buffer.alloc(1024, i % 251));
    const t = new Date(seedBaseTime + i * 1000);
    utimesSync(p, t, t);
  }

  // Create 30 source images (> 48 KiB so thumbCapable is true)
  const burstCount = 30;
  for (let i = 0; i < burstCount; i += 1) {
    writeFileSync(join(outDir, `img-${i}.png`), Buffer.alloc(52 * 1024, (i + 1) % 251));
  }

  // Measure baseline synchronous prune cost on a comparable populated directory
  const syncBaselineDir = join(dir, 'sync-baseline-cache');
  mkdirSync(syncBaselineDir, { recursive: true });
  for (let i = 0; i < 250; i += 1) {
    const p = join(syncBaselineDir, `seed-${String(i).padStart(3, '0')}.png`);
    writeFileSync(p, Buffer.alloc(1024, i % 251));
  }
  const syncStart = performance.now();
  // Calling pruneThumbCacheDir synchronously on 30 misses would block the event loop consecutively
  for (let i = 0; i < burstCount; i += 1) {
    writeFileSync(join(syncBaselineDir, `miss-${i}.png`), Buffer.alloc(2048, i));
    pruneThumbCacheDir(syncBaselineDir, THUMB_CACHE_MAX_FILES, 64 * 1024 * 1024);
  }
  const syncTotalBlockingMs = performance.now() - syncStart;

  const fakeThumbBytes = Buffer.from('\x89PNG\r\n\x1a\nasync-thumb-ok');
  let sipsCalls = 0;

  const mockBootstrap = new RuntimeBootstrapManager({
    driver: {
      image: 'hi0-runtime:v1',
      async checkContainerCli() { return true; },
      async ensureSystemStarted() {},
      async hasImage() { return true; },
      async loadImageArchive() {},
      async ensureRunning() { return { vmRunning: true, waylandReady: true }; },
    },
    cacheDir: join(dir, 'cache'),
  });

  const hub = await createHubServer({
    port: 0,
    host: '127.0.0.1',
    baseDataDir: dir,
    spaceConfig,
    workspaceDir: spaceDir,
    bootstrap: mockBootstrap,
    runSips: async (args) => {
      sipsCalls += 1;
      const outputPath = args[4];
      await writeFile(outputPath, fakeThumbBytes);
    },
  });

  const loopMonitor = monitorEventLoopDelay({ resolution: 1 });
  try {
    const authHeaders = { 'X-Hi0-Session-Token': hub.sessionToken };

    // 1. Burst of 30 concurrent cache misses
    loopMonitor.enable();
    const missResponses = await Promise.all(
      Array.from({ length: burstCount }, (_, i) =>
        fetch(`${hub.url}/api/space/thumb?path=out/img-${i}.png&w=240`, {
          headers: authHeaders,
        }).then(async (res) => ({
          status: res.status,
          contentType: res.headers.get('content-type'),
          nosniff: res.headers.get('x-content-type-options'),
          csp: res.headers.get('content-security-policy'),
          etag: res.headers.get('etag'),
          cacheControl: res.headers.get('cache-control'),
          body: Buffer.from(await res.arrayBuffer()),
        })),
      ),
    );
    const missMaxLagMs = loopMonitor.max / 1e6;
    const missP99LagMs = loopMonitor.percentile(99) / 1e6;
    loopMonitor.reset();

    assert.equal(sipsCalls, burstCount);
    for (const r of missResponses) {
      assert.equal(r.status, 200);
      assert.equal(r.contentType, 'image/png');
      assert.equal(r.nosniff, 'nosniff');
      assert.equal(r.csp, "default-src 'none'; sandbox");
      assert.ok(r.etag && r.etag.startsWith('"thumb-'));
      assert.equal(r.cacheControl, 'private, max-age=60');
      assert.deepEqual(r.body, fakeThumbBytes);
    }

    // 2. Burst of 30 concurrent cache hits (async open + best-effort async utimes)
    const hitResponses = await Promise.all(
      Array.from({ length: burstCount }, (_, i) =>
        fetch(`${hub.url}/api/space/thumb?path=out/img-${i}.png&w=240`, {
          headers: authHeaders,
        }).then(async (res) => ({
          status: res.status,
          body: Buffer.from(await res.arrayBuffer()),
        })),
      ),
    );
    const hitMaxLagMs = loopMonitor.max / 1e6;
    loopMonitor.disable();

    assert.equal(sipsCalls, burstCount, 'cache hits must not re-invoke sips');
    for (const r of hitResponses) {
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, fakeThumbBytes);
    }

    // 3. Verify background debounced prune enforces THUMB_CACHE_MAX_FILES after debounce window
    let remainingThumbFiles = Infinity;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const entries = readdirSync(thumbDir).filter(
        (name) => name !== '.staging' && !name.startsWith('.') && !name.endsWith('.tmp'),
      );
      remainingThumbFiles = entries.length;
      if (remainingThumbFiles <= THUMB_CACHE_MAX_FILES) break;
      await delay(50);
    }
    assert.ok(
      remainingThumbFiles <= THUMB_CACHE_MAX_FILES,
      `expected thumb-cache to be pruned to <= ${THUMB_CACHE_MAX_FILES} files, got ${remainingThumbFiles}`,
    );

    // Verify event-loop delay remained well bounded (non-blocking) during burst
    assert.ok(
      missP99LagMs < 250,
      `expected p99 event-loop lag during 30-request miss burst to stay low, got ${missP99LagMs.toFixed(2)}ms (max=${missMaxLagMs.toFixed(2)}ms, hitMax=${hitMaxLagMs.toFixed(2)}ms, syncBaseline=${syncTotalBlockingMs.toFixed(2)}ms)`,
    );
  } finally {
    loopMonitor.disable();
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
