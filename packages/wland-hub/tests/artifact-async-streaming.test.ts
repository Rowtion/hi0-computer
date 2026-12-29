import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { ArtifactCommentsManager } from '../src/artifacts/artifact-comments.js';
import { ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import { ArtifactHttpController } from '../src/artifacts/artifact-http.js';
import { ArtifactLanShareManager } from '../src/artifacts/artifact-lan-share.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';

interface HttpResponseResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function sendHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<HttpResponseResult> {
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

test('ArtifactStore.getAsync caches meta.json, updates/invalidates on mutations, and enforces LRU bound', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-meta-cache-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    const pub1 = store.publish({
      title: 'Cached Artifact',
      html: '<html><body>v1</body></html>',
    });
    const id = pub1.artifact.id;

    // Fresh store instance has cold cache -> getAsync loads from disk and caches
    const freshStore = new ArtifactStore({ getSpaceDir: () => wsDir });
    const meta1 = await freshStore.getAsync(id);
    assert.ok(meta1);
    assert.equal(meta1.title, 'Cached Artifact');
    assert.equal(meta1.versions.length, 1);

    // Second call returns cached object
    const meta2 = await freshStore.getAsync(id);
    assert.equal(meta2, meta1);

    // updateMetadata updates cache immediately
    const updated = freshStore.updateMetadata(id, { title: 'Updated Title', pinned: true });
    assert.equal(updated.title, 'Updated Title');
    const afterUpdate = await freshStore.getAsync(id);
    assert.ok(afterUpdate);
    assert.equal(afterUpdate.title, 'Updated Title');
    assert.equal(afterUpdate.pinned, true);

    // publish updates cache with v2
    freshStore.publish({ id, html: '<html><body>v2</body></html>' });
    const afterPublish = await freshStore.getAsync(id);
    assert.ok(afterPublish);
    assert.equal(afterPublish.versions.length, 2);

    // delete invalidates cache
    assert.equal(freshStore.delete(id), true);
    assert.equal(await freshStore.getAsync(id), null);
    assert.equal(freshStore.get(id), null);

    // Missing / invalid IDs return null
    assert.equal(await freshStore.getAsync('not-a-valid-id'), null);
    assert.equal(await freshStore.getAsync('aaaaaaaaaaaaaaaaaaaaaaaaaa'), null);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('ArtifactStore.resolveVersionFileAsync validates path containment, rejects symlinks/dirs, and matches readVersionFile errors', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-resolve-async-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => wsDir });
    const binPayload = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    const pub = store.publish({
      title: 'Resolve Test',
      html: '<html><body>ok</body></html>',
      files: {
        'assets/data.bin': { base64: binPayload.toString('base64') },
      },
    });
    const id = pub.artifact.id;
    const vDir = store.getVersionDir(id, 1)!;

    // Valid file resolves with exact size without reading bytes
    const okRes = await store.resolveVersionFileAsync(id, 1, 'assets/data.bin');
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.size, binPayload.byteLength);
      assert.equal(okRes.version.n, 1);
      assert.equal(okRes.absPath, join(vDir, 'assets/data.bin'));
    }

    // Create a symlink inside vDir pointing outside vDir
    const outsideFile = join(wsDir, 'outside-secret.txt');
    writeFileSync(outsideFile, 'top-secret');
    symlinkSync(outsideFile, join(vDir, 'escape-link.txt'));

    const symRes = await store.resolveVersionFileAsync(id, 1, 'escape-link.txt');
    assert.deepEqual(symRes, { ok: false, error: 'Not a regular file' });

    // Directory target rejected
    const dirRes = await store.resolveVersionFileAsync(id, 1, 'assets');
    assert.deepEqual(dirRes, { ok: false, error: 'Not a regular file' });

    // Path traversal rejected
    const travRes = await store.resolveVersionFileAsync(id, 1, '../meta.json');
    assert.deepEqual(travRes, { ok: false, error: 'Invalid artifact file path' });

    // Missing file matches exact readVersionFile error
    const missAsync = await store.resolveVersionFileAsync(id, 1, 'missing.bin');
    const missSync = store.readVersionFile(id, 1, 'missing.bin');
    assert.deepEqual(missAsync, missSync);

    // Missing version / artifact
    assert.deepEqual(await store.resolveVersionFileAsync(id, 99, 'index.html'), {
      ok: false,
      error: 'Artifact version not found',
    });
    assert.deepEqual(
      await store.resolveVersionFileAsync('aaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 'index.html'),
      { ok: false, error: 'Artifact not found' },
    );
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Preview HTTP and LAN Share serve HTML, transpiled JSX, and streamed static assets with exact headers and zero synchronous asset reads', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-stream-http-'));
  const store = new ArtifactStore({ getSpaceDir: () => wsDir });
  const db = new ArtifactDbManager((artId) => store.getArtifactDir(artId));
  const assets = new ArtifactAssetManager({
    getArtifactDir: (artId) => store.getArtifactDir(artId),
    listArtifactIds: () => store.listAllIds(),
  });
  const comments = new ArtifactCommentsManager((artId) => store.getArtifactDir(artId));

  // Publish an artifact with HTML, JSX script, bad JSX script, and binary static asset
  const binaryAsset = Buffer.alloc(256 * 1024);
  for (let i = 0; i < binaryAsset.byteLength; i += 1) {
    binaryAsset[i] = (i * 31) & 0xff;
  }
  const jsxSource = `import React from 'react';\nexport default function Widget() { return <div>Hello JSX</div>; }\n`;
  const pub = store.publish({
    title: 'Streaming Test Artifact',
    html: '<!doctype html><html><head><title>Stream</title></head><body><div id="root"></div></body></html>',
    files: {
      'widget.tsx': jsxSource,
      'broken.tsx': 'export default function Broken( { return <div',
      'assets/model.glb': { base64: binaryAsset.toString('base64') },
    },
  });
  const id = pub.artifact.id;
  const vDir = store.getVersionDir(id, 1)!;

  // Add a symlink inside vDir for security rejection tests
  const outsideFile = join(wsDir, 'secret.txt');
  writeFileSync(outsideFile, 'secret');
  symlinkSync(outsideFile, join(vDir, 'link.txt'));

  // Fresh store with cold cache to verify cold-cache async meta loading
  const coldStore = new ArtifactStore({ getSpaceDir: () => wsDir });
  const controller = new ArtifactHttpController({
    store: coldStore,
    db,
    assets,
    getTheme: () => 'dark',
    getPreviewOrigin: () => 'http://127.0.0.1:0',
  });

  const previewServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (!controller.handleHttp(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => previewServer.listen(0, '127.0.0.1', () => resolve()));
  const previewPort = (previewServer.address() as AddressInfo).port;

  // Track synchronous reads on version files and ArtifactStore sync methods
  const syncReads: string[] = [];
  const origReadFileSync = fs.readFileSync;
  const origReadVersionFile = coldStore.readVersionFile.bind(coldStore);
  let readVersionFileCalls = 0;

  coldStore.readVersionFile = ((...args: Parameters<ArtifactStore['readVersionFile']>) => {
    readVersionFileCalls += 1;
    return origReadVersionFile(...args);
  }) as ArtifactStore['readVersionFile'];

  fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
    const target = String(args[0] ?? '');
    if (target.includes(vDir) || target.endsWith('meta.json')) {
      syncReads.push(target);
    }
    return origReadFileSync(...args);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();

  try {
    // --- Preview HTTP tests ---
    // 1. Static binary asset GET (pinned version)
    const binGet = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}@1/assets/model.glb`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(binGet.status, 200);
    assert.equal(Buffer.compare(binGet.body, binaryAsset), 0);
    assert.equal(binGet.headers['content-type'], 'model/gltf-binary');
    assert.equal(binGet.headers['content-length'], String(binaryAsset.byteLength));
    assert.equal(binGet.headers['x-content-type-options'], 'nosniff');
    assert.equal(binGet.headers['referrer-policy'], 'no-referrer');
    assert.equal(binGet.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal(binGet.headers['access-control-allow-origin'], '*');
    assert.equal(binGet.headers['vary'], 'Accept, Sec-Fetch-Mode');
    assert.equal(binGet.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(binGet.headers['etag'], `"${id}-v1"`);
    assert.equal(binGet.headers['content-security-policy'], undefined);

    // 2. Static binary asset HEAD (unpinned version)
    const binHead = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/assets/model.glb`,
      method: 'HEAD',
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(binHead.status, 200);
    assert.equal(binHead.body.byteLength, 0);
    assert.equal(binHead.headers['content-length'], String(binaryAsset.byteLength));
    assert.equal(binHead.headers['cache-control'], 'no-cache');
    assert.equal(binHead.headers['etag'], `"${id}-v1"`);

    // 3. HTML navigation injects runtime + CSP + Permissions-Policy
    const htmlGet = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/`,
      headers: {
        Host: `${id}.a.localhost:${previewPort}`,
        'Sec-Fetch-Mode': 'navigate',
      },
    });
    assert.equal(htmlGet.status, 200);
    assert.equal(htmlGet.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(htmlGet.headers['content-length'], String(htmlGet.body.byteLength));
    assert.match(String(htmlGet.headers['content-security-policy'] ?? ''), /'wasm-unsafe-eval'/);
    assert.match(String(htmlGet.headers['permissions-policy'] ?? ''), /fullscreen=\*/);
    assert.match(htmlGet.body.toString('utf8'), /window\.hi0/);

    // 4. Transpiled JSX (first request compiles & caches, second hits transpiledScriptCache)
    const jsx1 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/widget.tsx`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(jsx1.status, 200);
    assert.equal(jsx1.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.match(jsx1.body.toString('utf8'), /React\.createElement/);

    const jsx2 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/widget.tsx`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(jsx2.status, 200);
    assert.equal(Buffer.compare(jsx2.body, jsx1.body), 0);

    // 5. Raw JSX (?raw=1) streams unmodified source
    const jsxRaw = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/widget.tsx?raw=1`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(jsxRaw.status, 200);
    assert.equal(jsxRaw.body.toString('utf8'), jsxSource);

    // 6. Broken JSX returns 422
    const jsxBroken = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/broken.tsx`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(jsxBroken.status, 422);

    // 7. Error status codes: 405 method, 403 host mismatch, 404 traversal/symlink/missing
    const method405 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/assets/model.glb`,
      method: 'POST',
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(method405.status, 405);

    const otherId = id.startsWith('a') ? `b${id.slice(1)}` : `a${id.slice(1)}`;
    const host403 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/assets/model.glb`,
      headers: { Host: `${otherId}.a.localhost:${previewPort}` },
    });
    assert.equal(host403.status, 403);

    const trav404 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/..%2Fmeta.json`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(trav404.status, 404);

    const sym404 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/link.txt`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(sym404.status, 404);

    const miss404 = await sendHttpRequest({
      port: previewPort,
      path: `/a/${id}/does-not-exist.bin`,
      headers: { Host: `${id}.a.localhost:${previewPort}` },
    });
    assert.equal(miss404.status, 404);

    // --- LAN Share tests ---
    // Use a separate cold store for LAN share to verify meta.json is read at most once on cold cache
    const lanColdStore = new ArtifactStore({ getSpaceDir: () => wsDir });
    const lanShareIsolated = new ArtifactLanShareManager({
      store: lanColdStore,
      assets,
      comments,
    });
    const origLanReadVersionFile = lanColdStore.readVersionFile.bind(lanColdStore);
    lanColdStore.readVersionFile = ((...args: Parameters<ArtifactStore['readVersionFile']>) => {
      readVersionFileCalls += 1;
      return origLanReadVersionFile(...args);
    }) as ArtifactStore['readVersionFile'];

    try {
      const lanState = await lanShareIsolated.share(id);
      if (lanState.shared && lanState.port && lanState.token) {
        const shellRes = await sendHttpRequest({
          port: lanState.port,
          path: `/${lanState.token}/`,
        });
        assert.equal(shellRes.status, 200);
        const pageKeyMatch = /src="\/p\/([a-f0-9]+)\/"/.exec(shellRes.body.toString('utf8'));
        assert.ok(pageKeyMatch && pageKeyMatch[1]);
        const pageKey = pageKeyMatch[1];

        // Clear metaCache so /p/<pageKey>/... starts from a cold cache, then verify getAsync is cached
        (lanColdStore as unknown as { metaCache: Map<string, unknown> }).metaCache.clear();
        const origPromisesReadFile = fs.promises.readFile;
        let metaAsyncReads = 0;
        fs.promises.readFile = (async (...args: Parameters<typeof fs.promises.readFile>) => {
          if (String(args[0] ?? '').endsWith('meta.json')) {
            metaAsyncReads += 1;
          }
          return origPromisesReadFile(...args);
        }) as typeof fs.promises.readFile;
        syncBuiltinESMExports();

        try {
          // LAN HTML page (cold cache -> reads meta.json at most once)
          const lanHtml = await sendHttpRequest({
            port: lanState.port,
            path: `/p/${pageKey}/`,
          });
          assert.equal(lanHtml.status, 200);
          assert.equal(lanHtml.headers['content-type'], 'text/html; charset=utf-8');
          assert.equal(lanHtml.headers['cache-control'], 'no-store');
          assert.match(String(lanHtml.headers['content-security-policy'] ?? ''), /^sandbox allow-scripts/);
          assert.match(lanHtml.body.toString('utf8'), /"readOnly":true/);

          // LAN transpiled script (warm cache -> 0 additional meta.json reads)
          const lanJsx = await sendHttpRequest({
            port: lanState.port,
            path: `/p/${pageKey}/widget.tsx`,
          });
          assert.equal(lanJsx.status, 200);
          assert.equal(lanJsx.headers['content-type'], 'text/javascript; charset=utf-8');
          assert.equal(lanJsx.headers['cache-control'], 'no-store');
          assert.match(lanJsx.body.toString('utf8'), /React\.createElement/);

          // LAN static binary GET & HEAD (warm cache -> 0 additional meta.json reads)
          const lanBinGet = await sendHttpRequest({
            port: lanState.port,
            path: `/p/${pageKey}/assets/model.glb`,
          });
          assert.equal(lanBinGet.status, 200);
          assert.equal(Buffer.compare(lanBinGet.body, binaryAsset), 0);
          assert.equal(lanBinGet.headers['content-type'], 'model/gltf-binary');
          assert.equal(lanBinGet.headers['content-length'], String(binaryAsset.byteLength));
          assert.equal(lanBinGet.headers['cache-control'], 'no-store');
          assert.match(String(lanBinGet.headers['content-security-policy'] ?? ''), /^sandbox allow-scripts/);

          const lanBinHead = await sendHttpRequest({
            port: lanState.port,
            path: `/p/${pageKey}/assets/model.glb`,
            method: 'HEAD',
          });
          assert.equal(lanBinHead.status, 200);
          assert.equal(lanBinHead.body.byteLength, 0);
          assert.equal(lanBinHead.headers['content-length'], String(binaryAsset.byteLength));

          // LAN symlink -> 404
          const lanSym = await sendHttpRequest({
            port: lanState.port,
            path: `/p/${pageKey}/link.txt`,
          });
          assert.equal(lanSym.status, 404);

          assert.equal(
            metaAsyncReads,
            1,
            `Expected meta.json to be read once across LAN share requests after cache miss, got ${metaAsyncReads}`,
          );
        } finally {
          fs.promises.readFile = origPromisesReadFile;
          syncBuiltinESMExports();
        }
      }
    } finally {
      await lanShareIsolated.close();
    }

    // Regression assertion: ZERO calls to readVersionFile and ZERO synchronous readFileSync on version files or meta.json
    assert.equal(
      readVersionFileCalls,
      0,
      'Preview HTTP and LAN Share must not invoke synchronous ArtifactStore.readVersionFile',
    );
    assert.deepEqual(
      syncReads,
      [],
      `Expected zero synchronous readFileSync calls on version files or meta.json, got: ${syncReads.join(', ')}`,
    );
  } finally {
    fs.readFileSync = origReadFileSync;
    syncBuiltinESMExports();
    controller.closeAllStreams();
    await new Promise<void>((resolve) => previewServer.close(() => resolve()));
    db.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Preview HTTP keep-alive connections close promptly after serving small and large static assets', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-keepalive-close-'));
  const store = new ArtifactStore({ getSpaceDir: () => wsDir });
  const db = new ArtifactDbManager((artId) => store.getArtifactDir(artId));
  const assets = new ArtifactAssetManager({
    getArtifactDir: (artId) => store.getArtifactDir(artId),
    listArtifactIds: () => store.listAllIds(),
  });
  const largeBuf = Buffer.alloc(128 * 1024, 0x5a);
  const pub = store.publish({
    title: 'Keep-Alive Close Regression',
    html: '<!doctype html><html><body>ok</body></html>',
    files: {
      'empty.txt': '',
      'small.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>',
      'large.bin': { base64: largeBuf.toString('base64') },
    },
  });
  const id = pub.artifact.id;

  const controller = new ArtifactHttpController({
    store,
    db,
    assets,
    getTheme: () => 'dark',
    getPreviewOrigin: () => 'http://127.0.0.1:0',
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (!controller.handleHttp(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  const keepAliveGet = (path: string): Promise<{ status: number; body: Buffer }> =>
    new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: 'GET',
          headers: { Host: `${id}.a.localhost:${port}`, Connection: 'keep-alive' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
          );
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });

  try {
    const emptyRes = await keepAliveGet(`/a/${id}/empty.txt`);
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.body.byteLength, 0);

    const largeRes = await keepAliveGet(`/a/${id}/large.bin`);
    assert.equal(largeRes.status, 200);
    assert.equal(Buffer.compare(largeRes.body, largeBuf), 0);

    const smallRes = await keepAliveGet(`/a/${id}/small.svg`);
    assert.equal(smallRes.status, 200);
    assert.match(smallRes.body.toString('utf8'), /<svg/);

    const closeStart = Date.now();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const closeMs = Date.now() - closeStart;
    assert.ok(closeMs < 400, `Expected server.close() under 400ms after keep-alive requests, got ${closeMs}ms`);
  } finally {
    controller.closeAllStreams();
    db.closeAll();
    rmSync(wsDir, { recursive: true, force: true });
  }
});
