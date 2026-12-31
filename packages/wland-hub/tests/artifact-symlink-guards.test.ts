import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ArtifactAssetError, ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { ArtifactCommentsManager } from '../src/artifacts/artifact-comments.js';
import { ArtifactDbError, ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import { ArtifactHttpController } from '../src/artifacts/artifact-http.js';
import { ArtifactLanShareManager } from '../src/artifacts/artifact-lan-share.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore, ArtifactStoreError } from '../src/artifacts/artifact-store.js';

interface HttpResponseResult {
  status: number;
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

test('Canary verification: HTTP serving, readVersionFile, readThumbnail, and restoreVersion reject guest-planted symlinks', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'hi0-art-symlink-canary-'));
  const spaceDir = join(rootTmp, 'space');
  const hostOutsideDir = join(rootTmp, 'host-outside');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(hostOutsideDir, { recursive: true });
  const canarySecret = 'HOST-CANARY-SECRET-DO-NOT-DISCLOSE';
  const canaryFile = join(hostOutsideDir, 'canary.txt');
  writeFileSync(canaryFile, canarySecret, 'utf8');

  const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
  const db = new ArtifactDbManager((artId) => store.getArtifactDir(artId));
  const assets = new ArtifactAssetManager({
    getArtifactDir: (artId) => store.getArtifactDir(artId),
    listArtifactIds: () => store.listAllIds(),
  });
  const comments = new ArtifactCommentsManager((artId) => store.getArtifactDir(artId));

  const demoPub = await store.publishAsync({
    title: 'Demo Artifact',
    html: '<!doctype html><html><body>demo</body></html>',
    files: {
      'nested/ok.txt': 'safe-content',
    },
  });
  const demoId = demoPub.artifact.id;
  const demoArtDir = store.getArtifactDir(demoId)!;
  const demoV1 = store.getVersionDir(demoId, 1)!;

  // Artifact for restoreVersion symlink test (v1 has leak.txt, v2 is latest so restoreVersionAsync(id, 1) runs)
  const restorePub1 = await store.publishAsync({
    title: 'Restore Artifact',
    html: '<!doctype html><html><body>v1</body></html>',
    files: {
      'leak.txt': 'benign-v1',
    },
  });
  const restoreId = restorePub1.artifact.id;
  await store.publishAsync({
    id: restoreId,
    html: '<!doctype html><html><body>v2</body></html>',
  });
  const restoreV1 = store.getVersionDir(restoreId, 1)!;

  // Plant guest symlinks inside <spaceDir>/.hi0/artifacts/<id>/
  symlinkSync(hostOutsideDir, join(demoV1, 'sub'));
  symlinkSync(canaryFile, join(demoV1, 'leaf.html'));
  symlinkSync(canaryFile, join(demoV1, 'leaf.tsx'));
  symlinkSync(canaryFile, join(demoArtDir, 'thumb.jpg'));
  rmSync(join(restoreV1, 'leak.txt'), { force: true });
  symlinkSync(canaryFile, join(restoreV1, 'leak.txt'));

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

  const lanManager = new ArtifactLanShareManager({
    store,
    assets,
    comments,
  });

  try {
    // 1. HTTP serving must reject intermediate directory symlink and leaf symlinks with 404
    const leakResp = await sendHttpRequest({
      port,
      path: `/a/${demoId}@1/sub/canary.txt`,
      headers: { Host: `${demoId}.a.localhost:${port}` },
    });
    assert.equal(leakResp.status, 404);
    assert.equal(leakResp.body.toString('utf8').includes(canarySecret), false);

    const htmlLeafResp = await sendHttpRequest({
      port,
      path: `/a/${demoId}@1/leaf.html`,
      headers: { Host: `${demoId}.a.localhost:${port}` },
    });
    assert.equal(htmlLeafResp.status, 404);
    assert.equal(htmlLeafResp.body.toString('utf8').includes(canarySecret), false);

    const tsxLeafResp = await sendHttpRequest({
      port,
      path: `/a/${demoId}@1/leaf.tsx`,
      headers: { Host: `${demoId}.a.localhost:${port}` },
    });
    assert.equal(tsxLeafResp.status, 404);
    assert.equal(tsxLeafResp.body.toString('utf8').includes(canarySecret), false);

    // Valid regular file still serves 200
    const okResp = await sendHttpRequest({
      port,
      path: `/a/${demoId}@1/nested/ok.txt`,
      headers: { Host: `${demoId}.a.localhost:${port}` },
    });
    assert.equal(okResp.status, 200);
    assert.equal(okResp.body.toString('utf8'), 'safe-content');

    // LAN share also rejects intermediate directory symlink
    const share = await lanManager.share(demoId);
    assert.equal(share.shared, true);
    assert.ok(share.port && share.token);
    const lanLeak = await sendHttpRequest({
      port: share.port,
      path: `/${share.token}/app/sub/canary.txt`,
    });
    assert.equal(lanLeak.status, 404);
    assert.equal(lanLeak.body.toString('utf8').includes(canarySecret), false);

    // 2. Sync & async version file reads reject intermediate directory symlinks
    const syncRes = store.readVersionFile(demoId, 1, 'sub/canary.txt');
    assert.equal(syncRes.ok, false);

    const asyncRes = await store.readVersionFileAsync(demoId, 1, 'sub/canary.txt');
    assert.equal(asyncRes.ok, false);

    const resolveRes = await store.resolveVersionFileAsync(demoId, 1, 'sub/canary.txt');
    assert.equal(resolveRes.ok, false);

    // 3. Thumbnail read rejects symlinked thumb.jpg
    assert.equal(store.hasThumbnail(demoId), false);
    assert.equal(store.readThumbnail(demoId), null);

    // 4. restoreVersionAsync rejects symlinked source file and does not create v3
    await assert.rejects(
      () => store.restoreVersionAsync(restoreId, 1),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'invalid_content',
    );
    assert.equal(existsSync(join(store.getArtifactDir(restoreId)!, 'v3')), false);
  } finally {
    await lanManager.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('ArtifactStore rejects symlinks on .hi0, .hi0/artifacts, artifact directory, version directory, and meta.json', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'hi0-art-ancestor-symlinks-'));
  try {
    // Case A: symlinked meta.json and symlinked version directory
    const spaceA = join(rootTmp, 'space-a');
    const outsideA = join(rootTmp, 'outside-a');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(outsideA, { recursive: true });
    writeFileSync(join(outsideA, 'index.html'), '<html>outside</html>', 'utf8');

    const storeA = new ArtifactStore({ getSpaceDir: () => spaceA });
    const pubA = await storeA.publishAsync({
      title: 'Test A',
      html: '<html><body>a</body></html>',
    });
    const idA = pubA.artifact.id;
    const hostMetaA = join(storeA.getHostArtifactStateDir()!, idA, 'meta.json');
    const v1DirA = storeA.getVersionDir(idA, 1)!;

    // Replace v1 with a symlink to outsideA
    rmSync(v1DirA, { recursive: true, force: true });
    symlinkSync(outsideA, v1DirA);
    assert.equal(storeA.readVersionFile(idA, 1, 'index.html').ok, false);
    assert.equal((await storeA.readVersionFileAsync(idA, 1, 'index.html')).ok, false);
    assert.equal((await storeA.resolveVersionFileAsync(idA, 1, 'index.html')).ok, false);

    // Replace authoritative host-state meta.json with a symlink to an external meta.json
    const metaCopy = join(outsideA, 'meta.json');
    writeFileSync(metaCopy, readFileSync(hostMetaA));
    rmSync(hostMetaA, { force: true });
    symlinkSync(metaCopy, hostMetaA);
    storeA.invalidateCache();
    assert.equal(storeA.get(idA), null);
    assert.equal(await storeA.getAsync(idA), null);

    // Case B: symlinked artifact directory
    const spaceB = join(rootTmp, 'space-b');
    const outsideArtDir = join(rootTmp, 'outside-art');
    mkdirSync(spaceB, { recursive: true });
    const storeB = new ArtifactStore({ getSpaceDir: () => spaceB });
    const pubB = await storeB.publishAsync({
      title: 'Test B',
      html: '<html><body>b</body></html>',
    });
    const idB = pubB.artifact.id;
    storeB.writeThumbnail(idB, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.ok(storeB.readThumbnail(idB));

    const artDirB = storeB.getArtifactDir(idB)!;
    const hostMetaB = join(storeB.getHostArtifactStateDir()!, idB, 'meta.json');
    mkdirSync(outsideArtDir, { recursive: true });
    writeFileSync(join(outsideArtDir, 'meta.json'), readFileSync(hostMetaB));
    writeFileSync(join(outsideArtDir, 'thumb.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    rmSync(artDirB, { recursive: true, force: true });
    symlinkSync(outsideArtDir, artDirB);

    assert.equal(storeB.get(idB), null);
    assert.equal(await storeB.getAsync(idB), null);
    assert.equal(storeB.readThumbnail(idB), null);
    assert.equal(storeB.hasThumbnail(idB), false);
    assert.equal(storeB.readVersionFile(idB, 1, 'index.html').ok, false);

    // Case C: symlinked .hi0/artifacts directory
    const spaceC = join(rootTmp, 'space-c');
    const outsideArtifactsRoot = join(rootTmp, 'outside-artifacts-root');
    mkdirSync(join(spaceC, '.hi0'), { recursive: true });
    mkdirSync(outsideArtifactsRoot, { recursive: true });
    const storeSeed = new ArtifactStore({ getSpaceDir: () => join(rootTmp, 'seed') });
    mkdirSync(join(rootTmp, 'seed'), { recursive: true });
    const seedPub = await storeSeed.publishAsync({
      title: 'Seed',
      html: '<html><body>seed</body></html>',
    });
    symlinkSync(storeSeed.getArtifactsRootDir()!, join(spaceC, '.hi0', 'artifacts'));

    const storeC = new ArtifactStore({ getSpaceDir: () => spaceC });
    assert.equal(storeC.get(seedPub.artifact.id), null);
    assert.equal(await storeC.getAsync(seedPub.artifact.id), null);
    assert.equal(storeC.readVersionFile(seedPub.artifact.id, 1, 'index.html').ok, false);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('ArtifactStore validates meta.json versions[].files during get/getAsync and restoreVersion, and preserves normal restore', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'hi0-art-restore-validation-'));
  const spaceDir = join(rootTmp, 'space');
  const outsideFile = join(rootTmp, 'host-secret.txt');
  mkdirSync(spaceDir, { recursive: true });
  writeFileSync(outsideFile, 'host-secret-payload', 'utf8');

  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub1 = await store.publishAsync({
      title: 'Restore Validation',
      html: '<!doctype html><html><body>v1</body></html>',
      files: {
        'nested/data.txt': 'version-1-data',
      },
    });
    const id = pub1.artifact.id;
    await store.publishAsync({
      id,
      html: '<!doctype html><html><body>v2</body></html>',
      files: {
        'nested/data.txt': 'version-2-data',
      },
    });

    // Normal restore works and copies nested regular files
    const restored = await store.restoreVersionAsync(id, 1);
    assert.equal(restored.version.n, 3);
    const v3Read = store.readVersionFile(id, 3, 'nested/data.txt');
    assert.equal(v3Read.ok, true);
    if (v3Read.ok) {
      assert.equal(v3Read.data.toString('utf8'), 'version-1-data');
    }

    // Tamper authoritative host-state meta.json with traversal and absolute paths in versions[0].files
    const artDir = store.getArtifactDir(id)!;
    const metaPath = join(store.getHostArtifactStateDir()!, id, 'meta.json');
    const originalMeta = JSON.parse(readFileSync(metaPath, 'utf8'));

    for (const badEntry of ['../host-secret.txt', '../../host-secret.txt', outsideFile, 'a/../b.txt']) {
      const tampered = structuredClone(originalMeta);
      tampered.versions[0].files = [badEntry];
      writeFileSync(metaPath, JSON.stringify(tampered, null, 2), 'utf8');
      store.invalidateCache();

      assert.equal(store.get(id), null, `get() should reject bad files entry: ${badEntry}`);
      assert.equal(await store.getAsync(id), null, `getAsync() should reject bad files entry: ${badEntry}`);
      await assert.rejects(() => store.restoreVersionAsync(id, 1));
    }

    // Restore valid meta.json and test intermediate directory symlink during restoreVersionAsync
    writeFileSync(metaPath, JSON.stringify(originalMeta, null, 2), 'utf8');
    store.invalidateCache();
    const v1Dir = store.getVersionDir(id, 1)!;
    const hostOutsideDir = join(rootTmp, 'outside-dir');
    mkdirSync(hostOutsideDir, { recursive: true });
    writeFileSync(join(hostOutsideDir, 'data.txt'), 'CANARY-VIA-DIR-SYMLINK', 'utf8');
    rmSync(join(v1Dir, 'nested'), { recursive: true, force: true });
    symlinkSync(hostOutsideDir, join(v1Dir, 'nested'));

    await assert.rejects(
      () => store.restoreVersionAsync(id, 1),
      (err: unknown) => err instanceof ArtifactStoreError && err.code === 'invalid_content',
    );
    assert.equal(existsSync(join(artDir, 'v4')), false);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('ArtifactService blocks all six symlinked <artifactId> directory escapes across db, assets, comments, thumbnails, and delete', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'hi0-art-svc-dir-symlink-'));
  const spaceDir = join(rootTmp, 'space');
  const hostStateDir = join(rootTmp, 'host-state');
  const canaryDir = join(rootTmp, 'canary-dir');
  mkdirSync(join(spaceDir, '.hi0', 'artifacts'), { recursive: true });
  mkdirSync(hostStateDir, { recursive: true });
  mkdirSync(join(canaryDir, 'blobs'), { recursive: true });

  const canaryBlobId = 'a'.repeat(40);
  const canaryBlobPath = join(canaryDir, 'blobs', canaryBlobId);
  const canaryDbPath = join(canaryDir, 'data.db');
  const canaryThumbPath = join(canaryDir, 'thumb.jpg');
  const canaryCommentsPath = join(canaryDir, 'comments.json');
  writeFileSync(canaryBlobPath, 'CANARY-BLOB-SECRET', 'utf8');
  writeFileSync(
    join(canaryDir, 'blobs.json'),
    JSON.stringify({
      assets: [
        {
          id: canaryBlobId,
          contentType: 'text/plain',
          sizeBytes: 18,
          uploadedAt: Date.now(),
          url: `/_blob/${canaryBlobId}`,
        },
      ],
    }),
    'utf8',
  );
  writeFileSync(canaryDbPath, 'CANARY-DB-SENTINEL', 'utf8');
  writeFileSync(canaryThumbPath, 'CANARY-THUMB-SENTINEL', 'utf8');
  writeFileSync(canaryCommentsPath, 'CANARY-COMMENTS-SENTINEL', 'utf8');

  const artifactId = 'aaaaaaaaaaaaaaaaaaaaaaaaaa';
  symlinkSync(canaryDir, join(spaceDir, '.hi0', 'artifacts', artifactId), 'dir');

  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    hostStateDir,
    getPreviewOrigin: () => 'http://127.0.0.1:0',
    getTheme: () => 'dark',
  });

  try {
    // 0. getArtifactDir / getArtifactDirAsync must reject symlinked <artifactId>
    assert.equal(service.store.getArtifactDir(artifactId), null);
    assert.equal(await service.store.getArtifactDirAsync(artifactId), null);

    // 1. ArtifactDbManager.set rejects symlinked dir
    assert.throws(
      () => service.db.set(artifactId, 'items/marker', { marker: 'INERT_DB_MARKER' }),
      (err: unknown) => err instanceof ArtifactDbError && err.code === 'unavailable',
    );
    assert.equal(readFileSync(canaryDbPath, 'utf8'), 'CANARY-DB-SENTINEL');

    // 2. ArtifactDbManager.clearArtifact leaves canaryDir untouched
    service.db.clearArtifact(artifactId);
    assert.equal(existsSync(canaryDbPath), true);
    assert.equal(readFileSync(canaryDbPath, 'utf8'), 'CANARY-DB-SENTINEL');

    // 3. ArtifactAssetManager.resolveBlob & resolveBlobAsync return null
    assert.equal(service.assets.resolveBlob(canaryBlobId, artifactId), null);
    assert.equal(await service.assets.resolveBlobAsync(canaryBlobId, artifactId), null);

    // 4. ArtifactAssetManager.upload rejects symlinked dir
    assert.throws(
      () => service.assets.upload(artifactId, Buffer.from('INERT_UPLOAD_MARKER\n'), 'text/plain'),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );

    // 5. ArtifactAssetManager.delete & clearArtifact leave canaryDir untouched
    assert.deepEqual(service.assets.delete(artifactId, canaryBlobId), { deleted: false });
    service.assets.clearArtifact(artifactId);
    assert.equal(existsSync(canaryBlobPath), true);
    assert.equal(existsSync(join(canaryDir, 'blobs.json')), true);

    // 6. ArtifactCommentsManager.create rejects symlinked dir
    assert.throws(() =>
      service.comments.create(artifactId, {
        version: 1,
        author: 'owner',
        text: 'INERT_COMMENT_MARKER',
      }),
    );
    assert.equal(readFileSync(canaryCommentsPath, 'utf8'), 'CANARY-COMMENTS-SENTINEL');

    // 7. ArtifactStore thumbnail and delete methods leave canaryDir untouched
    assert.equal(service.store.writeThumbnail(artifactId, Buffer.from([0xff, 0xd8, 0xff, 0xd9])), false);
    assert.equal(
      await service.store.writeThumbnailAsync(artifactId, Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
      false,
    );
    service.store.clearThumbnail(artifactId);
    assert.equal(readFileSync(canaryThumbPath, 'utf8'), 'CANARY-THUMB-SENTINEL');
    assert.equal(service.store.delete(artifactId), false);
    assert.equal(existsSync(canaryDir), true);
    assert.equal(existsSync(canaryBlobPath), true);
  } finally {
    await service.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});

test('Artifact managers reject symlinked leaf files (data.db*, blobs, blobs.json, comments.json, visitors.json, thumb.jpg)', async () => {
  const rootTmp = mkdtempSync(join(tmpdir(), 'hi0-art-leaf-symlinks-'));
  const spaceDir = join(rootTmp, 'space');
  const hostStateDir = join(rootTmp, 'host-state');
  const outsideDir = join(rootTmp, 'outside');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(hostStateDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const outsideDb = join(outsideDir, 'target.db');
  const outsideWal = join(outsideDir, 'target.db-wal');
  const outsideShm = join(outsideDir, 'target.db-shm');
  const outsideBlobsDir = join(outsideDir, 'blobs-dir');
  const outsideBlobsJson = join(outsideDir, 'blobs.json');
  const outsideComments = join(outsideDir, 'comments.json');
  const outsideVisitors = join(outsideDir, 'visitors.json');
  const outsideThumb = join(outsideDir, 'thumb.jpg');
  const outsideBlobFile = join(outsideDir, 'secret-blob.txt');
  mkdirSync(outsideBlobsDir, { recursive: true });
  writeFileSync(outsideDb, 'OUTSIDE-DB', 'utf8');
  writeFileSync(outsideWal, 'OUTSIDE-WAL', 'utf8');
  writeFileSync(outsideShm, 'OUTSIDE-SHM', 'utf8');
  writeFileSync(outsideBlobsJson, '{"assets":[]}\n', 'utf8');
  writeFileSync(outsideComments, '{"threads":[]}\n', 'utf8');
  writeFileSync(outsideVisitors, '{"threads":[]}\n', 'utf8');
  writeFileSync(outsideThumb, 'OUTSIDE-THUMB', 'utf8');
  writeFileSync(outsideBlobFile, 'OUTSIDE-BLOB-SECRET', 'utf8');

  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    hostStateDir,
    getPreviewOrigin: () => 'http://127.0.0.1:0',
    getTheme: () => 'dark',
  });

  try {
    const pub = await service.publish({
      title: 'Leaf Guard Artifact',
      html: '<!doctype html><html><body>leaf</body></html>',
    });
    const id = pub.artifact.id;
    const artDir = service.store.getArtifactDir(id)!;
    assert.ok(artDir);

    // 1. Symlinked data.db, data.db-wal, data.db-shm
    for (const [leaf, target] of [
      ['data.db', outsideDb],
      ['data.db-wal', outsideWal],
      ['data.db-shm', outsideShm],
    ] as const) {
      const linkPath = join(artDir, leaf);
      symlinkSync(target, linkPath);
      assert.throws(
        () => service.db.set(id, 'items/a', { ok: true }),
        (err: unknown) => err instanceof ArtifactDbError && err.code === 'unavailable',
      );
      assert.throws(
        () => service.db.clearArtifact(id),
        (err: unknown) => err instanceof ArtifactDbError && err.code === 'unavailable',
      );
      if (leaf === 'data.db') {
        assert.equal(service.db.getDiskSizeBytes(id), 0);
      }
      assert.equal(existsSync(target), true);
      rmSync(linkPath, { force: true });
    }
    assert.equal(readFileSync(outsideDb, 'utf8'), 'OUTSIDE-DB');
    assert.equal(readFileSync(outsideWal, 'utf8'), 'OUTSIDE-WAL');
    assert.equal(readFileSync(outsideShm, 'utf8'), 'OUTSIDE-SHM');

    // 2. Symlinked blobs.json
    const blobsJsonLink = join(artDir, 'blobs.json');
    symlinkSync(outsideBlobsJson, blobsJsonLink);
    assert.throws(
      () => service.assets.upload(id, Buffer.from('hello', 'utf8'), 'text/plain'),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );
    assert.throws(
      () => service.assets.clearArtifact(id),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );
    assert.equal(readFileSync(outsideBlobsJson, 'utf8'), '{"assets":[]}\n');
    rmSync(blobsJsonLink, { force: true });

    // 3. Symlinked blobs directory
    const blobsDirLink = join(artDir, 'blobs');
    symlinkSync(outsideBlobsDir, blobsDirLink, 'dir');
    assert.throws(
      () => service.assets.upload(id, Buffer.from('hello', 'utf8'), 'text/plain'),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );
    assert.throws(
      () => service.assets.clearArtifact(id),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );
    assert.equal(existsSync(outsideBlobsDir), true);
    rmSync(blobsDirLink, { force: true });

    // 4. Symlinked leaf blob file inside real blobs directory
    const uploaded = service.assets.upload(id, Buffer.from('legit', 'utf8'), 'text/plain');
    const uploadedPath = join(artDir, 'blobs', uploaded.id);
    rmSync(uploadedPath, { force: true });
    symlinkSync(outsideBlobFile, uploadedPath);
    assert.equal(service.assets.resolveBlob(uploaded.id, id), null);
    assert.equal(await service.assets.resolveBlobAsync(uploaded.id, id), null);
    assert.throws(
      () => service.assets.delete(id, uploaded.id),
      (err: unknown) => err instanceof ArtifactAssetError && err.code === 'quota_or_state',
    );
    assert.equal(readFileSync(outsideBlobFile, 'utf8'), 'OUTSIDE-BLOB-SECRET');
    rmSync(uploadedPath, { force: true });

    // 5. Symlinked comments.json and visitors.json
    symlinkSync(outsideComments, join(artDir, 'comments.json'));
    symlinkSync(outsideVisitors, join(artDir, 'visitors.json'));
    assert.throws(() =>
      service.comments.create(id, { version: 1, author: 'owner', text: 'owner note' }),
    );
    assert.throws(() =>
      service.comments.create(id, { version: 1, author: 'visitor', text: 'visitor note' }),
    );
    assert.deepEqual(service.comments.list(id, { includeVisitors: true }), []);
    assert.deepEqual(await service.comments.listAsync(id, { includeVisitors: true }), []);
    assert.equal(readFileSync(outsideComments, 'utf8'), '{"threads":[]}\n');
    assert.equal(readFileSync(outsideVisitors, 'utf8'), '{"threads":[]}\n');

    // 6. Symlinked thumb.jpg
    symlinkSync(outsideThumb, join(artDir, 'thumb.jpg'));
    assert.equal(service.store.writeThumbnail(id, Buffer.from([0xff, 0xd8, 0xff, 0xd9])), false);
    assert.equal(
      await service.store.writeThumbnailAsync(id, Buffer.from([0xff, 0xd8, 0xff, 0xd9])),
      false,
    );
    service.store.clearThumbnail(id);
    assert.equal(readFileSync(outsideThumb, 'utf8'), 'OUTSIDE-THUMB');
  } finally {
    await service.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
