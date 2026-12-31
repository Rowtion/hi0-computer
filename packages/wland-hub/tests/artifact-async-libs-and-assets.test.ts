import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';
import zlib from 'node:zlib';
import { checkArtifactWithBrowser } from '../src/artifacts/artifact-check.js';
import {
  COMPAT_ARTIFACT_LIBS_PREFIX,
  HI0_ARTIFACT_LIBS_PREFIX,
  listArtifactLibsAsync,
  readArtifactLibAsync,
} from '../src/artifacts/artifact-libs.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { createWorkspacePreviewController } from '../src/workspace-preview.js';

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function sendHttp(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: { Connection: 'close', ...(options.headers ?? {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('cold concurrent readArtifactLibAsync(mermaid.js) coalesces into one async gunzip with zero sync disk/zlib calls', async (t) => {
  const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
  const gunzipSyncSpy = t.mock.method(zlib, 'gunzipSync');
  const origReadFile = fsPromises.readFile.bind(fsPromises);
  let mermaidGzReads = 0;
  t.mock.method(
    fsPromises,
    'readFile',
    (...args: Parameters<typeof fsPromises.readFile>) => {
      if (String(args[0]).endsWith('mermaid.js.gz')) {
        mermaidGzReads += 1;
      }
      return origReadFile(...args);
    },
  );
  syncBuiltinESMExports();

  try {
    const monitor = monitorEventLoopDelay({ resolution: 1 });
    monitor.enable();
    const tick = setInterval(() => undefined, 2);

    const results = await Promise.all(
      Array.from({ length: 6 }, () => readArtifactLibAsync('mermaid.js')),
    );

    clearInterval(tick);
    monitor.disable();

    for (const res of results) {
      assert.ok(res && res.ok);
      assert.equal(res.contentType, 'text/javascript; charset=utf-8');
      assert.equal(res.cacheable, true);
      assert.ok(res.data.byteLength > 100_000);
      assert.equal(res.data, results[0]!.data, 'concurrent callers should share the same Buffer');
    }

    assert.equal(mermaidGzReads, 1, 'concurrent cold mermaid.js loads must coalesce to 1 disk read');
    assert.equal(readFileSyncSpy.mock.callCount(), 0, 'must not call fs.readFileSync');
    assert.equal(gunzipSyncSpy.mock.callCount(), 0, 'must not call zlib.gunzipSync');

    if (process.platform !== 'win32') {
      const medianMs = monitor.percentile(50) / 1e6;
      assert.ok(medianMs < 20, `Expected low event-loop delay on cold mermaid.js, got ${medianMs.toFixed(2)}ms`);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('cold concurrent manifest.json coalesces into one directory scan, caches metadata, formats prefixes, and runs zero sync I/O', async (t) => {
  const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
  const readdirSyncSpy = t.mock.method(fs, 'readdirSync');
  const statSyncSpy = t.mock.method(fs, 'statSync');
  const gunzipSyncSpy = t.mock.method(zlib, 'gunzipSync');
  const readdirAsyncSpy = t.mock.method(fsPromises, 'readdir');
  syncBuiltinESMExports();

  try {
    const [m1, m2, mCompat, list1] = await Promise.all([
      readArtifactLibAsync('manifest.json', HI0_ARTIFACT_LIBS_PREFIX),
      readArtifactLibAsync('manifest.json', HI0_ARTIFACT_LIBS_PREFIX),
      readArtifactLibAsync('manifest.json', COMPAT_ARTIFACT_LIBS_PREFIX),
      listArtifactLibsAsync(HI0_ARTIFACT_LIBS_PREFIX),
    ]);

    assert.equal(readdirAsyncSpy.mock.callCount(), 1, 'concurrent cold manifest loads must share one readdir');
    assert.equal(readFileSyncSpy.mock.callCount(), 0);
    assert.equal(readdirSyncSpy.mock.callCount(), 0);
    assert.equal(statSyncSpy.mock.callCount(), 0);
    assert.equal(gunzipSyncSpy.mock.callCount(), 0);

    assert.ok(m1 && m2 && mCompat);
    assert.equal(m1.cacheable, false);
    assert.equal(m1.contentType, 'application/json; charset=utf-8');
    assert.equal(m1.data.toString('utf8'), m2.data.toString('utf8'));

    const parsedHi0 = JSON.parse(m1.data.toString('utf8')) as { libraries: Array<{ name: string; url: string; size: number }> };
    const parsedCompat = JSON.parse(mCompat.data.toString('utf8')) as { libraries: Array<{ name: string; url: string; size: number }> };

    assert.ok(parsedHi0.libraries.length >= 18);
    assert.equal(parsedHi0.libraries.length, list1.length);
    assert.equal(parsedHi0.libraries.length, parsedCompat.libraries.length);
    assert.ok(parsedHi0.libraries.every((l) => l.url === `${HI0_ARTIFACT_LIBS_PREFIX}${l.name}`));
    assert.ok(parsedCompat.libraries.every((l) => l.url === `${COMPAT_ARTIFACT_LIBS_PREFIX}${l.name}`));
    assert.equal(parsedHi0.libraries.some((l) => l.name === 'three-exports.json'), false);

    // Warm manifest requests must not scan disk again and should be sub-millisecond
    const startMs = performance.now();
    const warmManifest = await readArtifactLibAsync('manifest.json', COMPAT_ARTIFACT_LIBS_PREFIX);
    const warmMs = performance.now() - startMs;
    assert.ok(warmManifest);
    assert.equal(readdirAsyncSpy.mock.callCount(), 1, 'warm manifest must reuse cached metadata without readdir');
    assert.equal(warmManifest.data.toString('utf8'), mCompat.data.toString('utf8'));
    if (process.platform !== 'win32') {
      assert.ok(warmMs < 15, `Expected warm manifest to return quickly, took ${warmMs.toFixed(2)}ms`);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('readArtifactLibAsync loads esm-three.mjs asynchronously and enforces path confinement', async (t) => {
  const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
  const gunzipSyncSpy = t.mock.method(zlib, 'gunzipSync');
  syncBuiltinESMExports();

  try {
    const [threeEsm, three188Esm, importMap] = await Promise.all([
      readArtifactLibAsync('esm-three.mjs'),
      readArtifactLibAsync('esm-three-188.mjs'),
      readArtifactLibAsync('importmap.json', COMPAT_ARTIFACT_LIBS_PREFIX),
    ]);
    assert.ok(threeEsm && three188Esm && importMap);
    assert.match(threeEsm.data.toString('utf8'), /export const Scene = __mod\.Scene;/);
    assert.equal(threeEsm.data.toString('utf8'), three188Esm.data.toString('utf8'));
    assert.equal(importMap.cacheable, true);
    assert.match(importMap.data.toString('utf8'), /\/a\/_libs\/esm-three\.mjs/);

    // Path traversal & exclusions
    assert.equal(await readArtifactLibAsync('../package.json'), null);
    assert.equal(await readArtifactLibAsync('foo/bar.js'), null);
    assert.equal(await readArtifactLibAsync('three-exports.json'), null);
    assert.equal(await readArtifactLibAsync('does-not-exist.js'), null);

    assert.equal(readFileSyncSpy.mock.callCount(), 0, 'async esm-three/importmap must not use readFileSync');
    assert.equal(gunzipSyncSpy.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('preview server, LAN share, and checkArtifactWithBrowser serve libs, blobs, and markdown async with exact headers and guards', async (t) => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-routes-'));
  let previewServer: ReturnType<typeof createWorkspacePreviewController> | null = null;
  let service: ArtifactService | null = null;

  try {
    let previewOrigin: string | null = null;
    service = new ArtifactService({
      getSpaceDir: () => wsDir,
      getPreviewOrigin: () => previewOrigin,
      getTheme: () => 'dark',
    });

    previewServer = createWorkspacePreviewController({
      getWorkspaceDir: () => wsDir,
      handleArtifactHttp: (req, res, url) => service!.http.handleHttp(req, res, url),
    });
    const started = await previewServer.start();
    const previewPort = started.port;
    previewOrigin = started.origin;

    // Create artifact with blob + offline library references + agent.md reference
    const pub = await service.store.publishAsync({
      title: 'Async Preview Test',
      html: '<!doctype html><html><head><script src="/__hi0_libs/mermaid.js"></script></head><body><h1>Hi</h1></body></html>',
      reference: '# Async Preview Test\n\nSummary for agents.',
    });
    const artId = pub.artifact.id;

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const blobMeta = service.assets.upload(artId, pngBytes, 'image/png');
    const symlinkBlobMeta = service.assets.upload(artId, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x03]), 'image/png');

    // Replace second blob with a symlink pointing outside artifact dir
    const outsideSecret = join(wsDir, 'outside-secret.txt');
    writeFileSync(outsideSecret, 'TOP-SECRET');
    const symlinkBlobPath = join(service.store.getArtifactDir(artId)!, 'blobs', symlinkBlobMeta.id);
    unlinkSync(symlinkBlobPath);
    symlinkSync(outsideSecret, symlinkBlobPath);

    // Publish v2 referencing valid lib + valid blob
    await service.store.publishAsync({
      id: artId,
      html: `<!doctype html><html><head><script src="/__hi0_libs/mermaid.js"></script></head><body><img src="/_blob/${blobMeta.id}" /></body></html>`,
      reference: '# Async Preview Test v2\n\nUpdated summary.',
    });

    // Start LAN share for the artifact
    const lanState = await service.lanShare.share(artId);
    assert.equal(lanState.shared, true);
    assert.ok(lanState.port && lanState.token);
    const lanPort = lanState.port!;
    const lanToken = lanState.token!;

    // Spy on sync fs/zlib calls across all hot HTTP + check paths
    const readFileSyncSpy = t.mock.method(fs, 'readFileSync');
    const gunzipSyncSpy = t.mock.method(zlib, 'gunzipSync');
    syncBuiltinESMExports();

    try {
      // 1. Preview offline libraries (GET, HEAD, manifest no-store, immutable lib, 404 traversal/excluded, 405 POST)
      const [prevManifestGet, prevManifestHead, prevMermaidGet, prevMermaidHead, prevExcluded, prevTraversal, prevPost] =
        await Promise.all([
          sendHttp({ port: previewPort, path: '/__hi0_libs/manifest.json' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/manifest.json', method: 'HEAD' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/mermaid.js' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/mermaid.js', method: 'HEAD' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/three-exports.json' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/..%2Fpackage.json' }),
          sendHttp({ port: previewPort, path: '/__hi0_libs/mermaid.js', method: 'POST' }),
        ]);

      assert.equal(prevManifestGet.status, 200);
      assert.equal(prevManifestGet.headers['cache-control'], 'no-store');
      assert.equal(prevManifestGet.headers['content-type'], 'application/json; charset=utf-8');
      assert.equal(prevManifestGet.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.ok(prevManifestGet.headers['content-security-policy']);
      assert.equal(prevManifestHead.status, 200);
      assert.equal(prevManifestHead.headers['content-length'], String(prevManifestGet.body.byteLength));
      assert.equal(prevManifestHead.body.byteLength, 0);

      assert.equal(prevMermaidGet.status, 200);
      assert.equal(prevMermaidGet.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(prevMermaidGet.headers['content-type'], 'text/javascript; charset=utf-8');
      assert.equal(prevMermaidHead.status, 200);
      assert.equal(prevMermaidHead.headers['content-length'], String(prevMermaidGet.body.byteLength));
      assert.equal(prevMermaidHead.body.byteLength, 0);

      assert.equal(prevExcluded.status, 404);
      assert.equal(prevTraversal.status, 404);
      assert.equal(prevPost.status, 405);

      // 2. Preview blobs (valid -> 200, symlink -> 404) & Dual-Surface markdown + HTML entry
      const [prevBlobOk, prevBlobSym, prevMdExplicit, prevMdAccept, prevHtml] = await Promise.all([
        sendHttp({ port: previewPort, path: `/_blob/${blobMeta.id}` }),
        sendHttp({ port: previewPort, path: `/_blob/${symlinkBlobMeta.id}` }),
        sendHttp({ port: previewPort, path: `/a/${artId}@2/agent.md` }),
        sendHttp({ port: previewPort, path: `/a/${artId}/`, headers: { Accept: 'text/markdown' } }),
        sendHttp({ port: previewPort, path: `/a/${artId}/` }),
      ]);

      assert.equal(prevBlobOk.status, 200);
      assert.deepEqual(prevBlobOk.body, pngBytes);
      assert.equal(prevBlobSym.status, 404);

      assert.equal(prevMdExplicit.status, 200);
      assert.equal(prevMdExplicit.headers['content-type'], 'text/markdown; charset=utf-8');
      assert.equal(prevMdExplicit.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(prevMdExplicit.headers['etag'], `"${artId}-v2-md"`);
      assert.equal(prevMdExplicit.headers['vary'], 'Accept, Sec-Fetch-Mode');
      assert.match(prevMdExplicit.body.toString('utf8'), /Updated summary/);

      assert.equal(prevMdAccept.status, 200);
      assert.equal(prevMdAccept.headers['cache-control'], 'no-cache');
      assert.equal(prevMdAccept.headers['vary'], 'Accept, Sec-Fetch-Mode');

      assert.equal(prevHtml.status, 200);
      assert.equal(prevHtml.headers['etag'], `"${artId}-v2"`);
      assert.ok(prevHtml.headers['content-security-policy']);
      assert.match(prevHtml.body.toString('utf8'), /agent\.md/);

      // 3. LAN share offline libs, blobs, and markdown routes
      const [lanManifest, lanBlobOk, lanBlobSym, lanMdExplicit, lanMdAccept] = await Promise.all([
        sendHttp({ port: lanPort, path: '/a/_libs/manifest.json' }),
        sendHttp({ port: lanPort, path: `/_blob/${blobMeta.id}` }),
        sendHttp({ port: lanPort, path: `/_blob/${symlinkBlobMeta.id}` }),
        sendHttp({ port: lanPort, path: `/${lanToken}/agent.md` }),
        sendHttp({ port: lanPort, path: `/${lanToken}/`, headers: { Accept: 'text/markdown' } }),
      ]);

      assert.equal(lanManifest.status, 200);
      assert.equal(lanManifest.headers['cache-control'], 'no-store');
      assert.match(lanManifest.body.toString('utf8'), /\/a\/_libs\/mermaid\.js/);
      assert.equal(lanBlobOk.status, 200);
      assert.deepEqual(lanBlobOk.body, pngBytes);
      assert.equal(lanBlobSym.status, 404);
      assert.equal(lanMdExplicit.status, 200);
      assert.equal(lanMdExplicit.headers['content-type'], 'text/markdown; charset=utf-8');
      assert.equal(lanMdAccept.status, 200);
      assert.match(lanMdAccept.body.toString('utf8'), /Updated summary/);

      // 4. checkArtifactWithBrowser static check (verify mode) uses async helpers
      const checkOk = await checkArtifactWithBrowser(
        {
          store: service.store,
          assets: service.assets,
          getArtifactPreviewUrl: (id, ver) => service!.getPreviewUrl(id, ver),
        },
        { id: artId, version: 2, mode: 'verify' },
      );
      assert.equal(checkOk.ok, true, `Expected static check to pass: ${JSON.stringify(checkOk)}`);
      assert.deepEqual(checkOk.staticCheck.errors, []);

      assert.equal(
        readFileSyncSpy.mock.callCount(),
        0,
        'Preview, LAN share, and static check must execute zero fs.readFileSync calls',
      );
      assert.equal(
        gunzipSyncSpy.mock.callCount(),
        0,
        'Preview, LAN share, and static check must execute zero zlib.gunzipSync calls',
      );

      // 5. Static check catches symlinked blob and missing offline library
      await service.store.publishAsync({
        id: artId,
        html: `<!doctype html><html><head><script src="/__hi0_libs/three-exports.json"></script></head><body><img src="/_blob/${symlinkBlobMeta.id}" /></body></html>`,
      });
      const checkBad = await checkArtifactWithBrowser(
        {
          store: service.store,
          assets: service.assets,
          getArtifactPreviewUrl: (id, ver) => service!.getPreviewUrl(id, ver),
        },
        { id: artId, version: 3, mode: 'verify' },
      );
      assert.equal(checkBad.ok, false);
      assert.ok(checkBad.staticCheck.errors.some((e) => e.includes('three-exports.json')));
      assert.ok(checkBad.staticCheck.errors.some((e) => e.includes(symlinkBlobMeta.id)));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  } finally {
    if (service) {
      await service.lanShare.close();
    }
    if (previewServer) {
      await previewServer.close();
    }
    rmSync(wsDir, { recursive: true, force: true });
  }
});
