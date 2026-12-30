import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import { createArtifactHubRouteHandler } from '../src/artifacts/artifact-hub-routes.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';

interface RouteResponse {
  status: number;
  payload: unknown;
}

function makeTestHandler(service: ArtifactService) {
  let last: RouteResponse | null = null;
  const handler = createArtifactHubRouteHandler({
    service,
    readJsonBody: async () => ({}),
    sendJson: (_res, status, payload) => {
      last = { status, payload: JSON.parse(JSON.stringify(payload)) };
    },
  });
  return async (pathAndQuery: string, method = 'GET'): Promise<RouteResponse> => {
    last = null;
    const req = { method } as IncomingMessage;
    const res = {} as ServerResponse;
    const url = new URL(`http://127.0.0.1${pathAndQuery}`);
    const handled = await handler(req, res, url, true);
    assert.equal(handled, true, `Expected route handler to handle ${method} ${pathAndQuery}`);
    assert.ok(last !== null, 'Expected sendJson to be called');
    return last;
  };
}

test('Artifact HTTP read routes use async store, asset, comment, share, and DB stats methods and preserve exact payloads', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-async-routes-'));
  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:41234',
    getTheme: () => 'dark',
  });

  try {
    const pub1 = await service.publish({
      title: 'Async Route Check',
      description: 'Verifies async readers',
      html: '<!doctype html><html><body><h1>v1</h1></body></html>',
      reference: '# Async Route Check\n\nVersion 1 brief.\n',
      openOnStage: false,
    });
    const id = pub1.artifact.id;
    await service.publish({
      id,
      title: 'Async Route Check',
      html: '<!doctype html><html><body><h1>v2</h1></body></html>',
      reference: '# Async Route Check\n\nVersion 2 brief.\n',
      openOnStage: false,
    });
    await service.store.writeThumbnailAsync(id, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    service.db.set(id, 'items/a', { count: 7 });
    service.assets.upload(id, Buffer.from('asset-body'), 'text/plain');
    service.comments.create(id, { version: 2, author: 'owner', text: 'Ship it' });

    // Capture sync baselines before spying
    const syncSources = service.store.listVersionSources(id, 2);
    const syncDiffs = service.store.diffVersions(id, 1, 2);
    const syncRef = service.getAgentReference(id, 2);
    const syncPublicShare = service.publicShare.getState(id);
    const syncComments = service.comments.list(id, { includeVisitors: true });
    const syncAssets = service.assets.list(id);
    const syncDbStats = service.db.stats(id);
    const syncHasThumb = service.store.hasThumbnail(id);

    // Track sync vs async calls
    const syncCalls: string[] = [];
    const asyncCalls: string[] = [];

    const origList = service.list.bind(service);
    service.list = (...args) => { syncCalls.push('service.list'); return origList(...args); };
    const origListAsync = service.listAsync.bind(service);
    service.listAsync = (...args) => { asyncCalls.push('service.listAsync'); return origListAsync(...args); };

    const origGet = service.store.get.bind(service.store);
    service.store.get = (...args) => { syncCalls.push('store.get'); return origGet(...args); };
    const origGetAsync = service.store.getAsync.bind(service.store);
    service.store.getAsync = (...args) => { asyncCalls.push('store.getAsync'); return origGetAsync(...args); };

    const origHasThumb = service.store.hasThumbnail.bind(service.store);
    service.store.hasThumbnail = (...args) => { syncCalls.push('store.hasThumbnail'); return origHasThumb(...args); };
    const origHasThumbAsync = service.store.hasThumbnailAsync.bind(service.store);
    service.store.hasThumbnailAsync = (...args) => { asyncCalls.push('store.hasThumbnailAsync'); return origHasThumbAsync(...args); };

    const origSources = service.store.listVersionSources.bind(service.store);
    service.store.listVersionSources = (...args) => { syncCalls.push('store.listVersionSources'); return origSources(...args); };
    const origSourcesAsync = service.store.listVersionSourcesAsync.bind(service.store);
    service.store.listVersionSourcesAsync = (...args) => { asyncCalls.push('store.listVersionSourcesAsync'); return origSourcesAsync(...args); };

    const origDiff = service.store.diffVersions.bind(service.store);
    service.store.diffVersions = (...args) => { syncCalls.push('store.diffVersions'); return origDiff(...args); };
    const origDiffAsync = service.store.diffVersionsAsync.bind(service.store);
    service.store.diffVersionsAsync = (...args) => { asyncCalls.push('store.diffVersionsAsync'); return origDiffAsync(...args); };

    const origRef = service.getAgentReference.bind(service);
    service.getAgentReference = (...args) => { syncCalls.push('service.getAgentReference'); return origRef(...args); };
    const origRefAsync = service.getAgentReferenceAsync.bind(service);
    service.getAgentReferenceAsync = (...args) => { asyncCalls.push('service.getAgentReferenceAsync'); return origRefAsync(...args); };

    const origDbStats = service.db.stats.bind(service.db);
    service.db.stats = (...args) => { syncCalls.push('db.stats'); return origDbStats(...args); };
    const origDbStatsAsync = service.db.statsAsync.bind(service.db);
    service.db.statsAsync = (...args) => { asyncCalls.push('db.statsAsync'); return origDbStatsAsync(...args); };

    const origAssetsList = service.assets.list.bind(service.assets);
    service.assets.list = (...args) => { syncCalls.push('assets.list'); return origAssetsList(...args); };
    const origAssetsListAsync = service.assets.listAsync.bind(service.assets);
    service.assets.listAsync = (...args) => { asyncCalls.push('assets.listAsync'); return origAssetsListAsync(...args); };

    const origCommentsList = service.comments.list.bind(service.comments);
    service.comments.list = (...args) => { syncCalls.push('comments.list'); return origCommentsList(...args); };
    const origCommentsListAsync = service.comments.listAsync.bind(service.comments);
    service.comments.listAsync = (...args) => { asyncCalls.push('comments.listAsync'); return origCommentsListAsync(...args); };

    const origShareState = service.publicShare.getState.bind(service.publicShare);
    service.publicShare.getState = (...args) => { syncCalls.push('publicShare.getState'); return origShareState(...args); };
    const origShareStateAsync = service.publicShare.getStateAsync.bind(service.publicShare);
    service.publicShare.getStateAsync = (...args) => { asyncCalls.push('publicShare.getStateAsync'); return origShareStateAsync(...args); };

    const request = makeTestHandler(service);

    // 1. GET /api/artifacts?include=all
    const listRes = await request('/api/artifacts?include=all');
    assert.equal(listRes.status, 200);
    const listItem = (listRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    assert.equal(listItem.hasThumbnail, syncHasThumb);
    assert.equal(listItem.dbDocs, syncDbStats.docs);
    assert.equal(listItem.dbBytes, syncDbStats.bytes);
    assert.equal(listItem.assetFiles, syncAssets.usage.files);
    assert.equal(listItem.assetBytes, syncAssets.usage.bytes);
    assert.equal(listItem.openComments, syncComments.filter((c) => !c.resolved).length);
    assert.equal(listItem.publicShared, syncPublicShare.shared);

    // 2. GET /api/artifacts/:id
    const detailRes = await request(`/api/artifacts/${encodeURIComponent(id)}`);
    assert.equal(detailRes.status, 200);
    const detailBody = detailRes.payload as Record<string, unknown>;
    assert.deepEqual(detailBody.dbStats, syncDbStats);
    assert.deepEqual(detailBody.assets, syncAssets);
    assert.deepEqual(detailBody.comments, syncComments);
    assert.deepEqual(detailBody.publicShare, syncPublicShare);

    // 3. GET /api/artifacts/:id/reference
    const refRes = await request(`/api/artifacts/${encodeURIComponent(id)}/reference?version=2`);
    assert.equal(refRes.status, 200);
    assert.equal((refRes.payload as { markdown: string }).markdown, syncRef?.markdown);

    // 4. GET /api/artifacts/:id/source
    const srcRes = await request(`/api/artifacts/${encodeURIComponent(id)}/source?version=2`);
    assert.equal(srcRes.status, 200);
    const srcFiles = (srcRes.payload as { files: Array<{ path: string; content?: string }> }).files;
    assert.equal(srcFiles.length, syncSources.length);
    assert.equal(srcFiles.find((f) => f.path === 'index.html')?.content, syncSources.find((f) => f.path === 'index.html')?.content);

    // 5. GET /api/artifacts/:id/diff
    const diffRes = await request(`/api/artifacts/${encodeURIComponent(id)}/diff?from=1&to=2`);
    assert.equal(diffRes.status, 200);
    assert.deepEqual((diffRes.payload as { diffs: unknown }).diffs, syncDiffs);

    // 6. GET /api/artifacts/:id/comments
    const commentsRes = await request(`/api/artifacts/${encodeURIComponent(id)}/comments`);
    assert.equal(commentsRes.status, 200);
    assert.deepEqual((commentsRes.payload as { threads: unknown }).threads, syncComments);

    // 7. GET /api/artifacts/:id/public-share
    const shareRes = await request(`/api/artifacts/${encodeURIComponent(id)}/public-share`);
    assert.equal(shareRes.status, 200);
    assert.deepEqual((shareRes.payload as { publicShare: unknown }).publicShare, syncPublicShare);

    // Assert zero sync reader calls were made across all 7 routes
    assert.deepEqual(syncCalls, [], `Expected zero sync calls, got: ${syncCalls.join(', ')}`);
    for (const expectedAsync of [
      'service.listAsync',
      'store.getAsync',
      'store.hasThumbnailAsync',
      'store.listVersionSourcesAsync',
      'store.diffVersionsAsync',
      'service.getAgentReferenceAsync',
      'db.statsAsync',
      'assets.listAsync',
      'comments.listAsync',
      'publicShare.getStateAsync',
    ]) {
      assert.ok(asyncCalls.includes(expectedAsync), `Expected ${expectedAsync} to be called`);
    }
  } finally {
    service.db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('GET /api/artifacts?include=stats across 40 DB-backed artifacts keeps handles <= 32 with zero evictions and exact stats', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-40-stats-'));
  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:41234',
    getTheme: () => 'dark',
  });

  try {
    const expected = new Map<string, { docs: number; bytes: number }>();
    for (let i = 0; i < 40; i += 1) {
      const pub = await service.publish({
        title: `DB Artifact ${i}`,
        html: `<!doctype html><html><body><h1>${i}</h1></body></html>`,
        capabilities: { db: {} },
        openOnStage: false,
      });
      const id = pub.artifact.id;
      const docCount = (i % 3) + 1;
      let totalBytes = 0;
      for (let d = 0; d < docCount; d += 1) {
        const payload = { idx: i, doc: d, label: `item-${i}-${d}` };
        service.db.set(id, `items/doc-${d}`, payload);
        totalBytes += Buffer.byteLength(JSON.stringify(payload), 'utf8');
      }
      expected.set(id, { docs: docCount, bytes: totalBytes });
    }

    const handles = (service.db as unknown as { handles: Map<string, unknown> }).handles;
    assert.ok(handles.size <= 32, `Expected handles.size <= 32 after setup, got ${handles.size}`);

    // Spy on closeArtifact to count any LRU evictions during the two scans
    let evictions = 0;
    const origCloseArtifact = service.db.closeArtifact.bind(service.db);
    service.db.closeArtifact = (id) => {
      evictions += 1;
      return origCloseArtifact(id);
    };

    const request = makeTestHandler(service);

    // Scan 1 and Scan 2
    for (const scanNum of [1, 2]) {
      const res = await request('/api/artifacts?include=stats');
      assert.equal(res.status, 200);
      const body = res.payload as { ok: boolean; artifacts: Array<Record<string, unknown>> };
      assert.equal(body.ok, true);
      assert.equal(body.artifacts.length, 40);
      assert.ok(
        handles.size <= 32,
        `Scan ${scanNum}: expected handles.size <= 32, got ${handles.size}`,
      );
      assert.equal(evictions, 0, `Scan ${scanNum}: expected zero handle evictions`);
      for (const item of body.artifacts) {
        const exp = expected.get(String(item.id));
        assert.ok(exp, `Unexpected artifact id ${String(item.id)}`);
        assert.equal(item.dbDocs, exp.docs, `Scan ${scanNum}: dbDocs mismatch for ${String(item.id)}`);
        assert.equal(item.dbBytes, exp.bytes, `Scan ${scanNum}: dbBytes mismatch for ${String(item.id)}`);
      }
    }
  } finally {
    service.db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactDbManager.statsAsync reflects set, update, delete, batch, clearArtifact, and external disk mutations immediately', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-db-cache-inv-'));
  const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
  const db = new ArtifactDbManager((id) => store.getArtifactDir(id));

  try {
    const pub = await store.publishAsync({
      title: 'Cache Invalidation',
      html: '<html><body>ok</body></html>',
      capabilities: { db: {} },
    });
    const id = pub.artifact.id;

    // 0. Before any DB exists
    assert.deepEqual(await db.statsAsync(id), {
      docs: 0,
      bytes: 0,
      maxDocs: 10_000,
      maxBytes: 128 * 1024 * 1024,
    });

    // 1. set
    const d1 = { name: 'alpha' };
    db.set(id, 'items/a', d1);
    const b1 = Buffer.byteLength(JSON.stringify(d1), 'utf8');
    let st = await db.statsAsync(id);
    assert.equal(st.docs, 1);
    assert.equal(st.bytes, b1);

    // 2. update
    db.update(id, 'items/a', { name: 'alpha-updated', extra: 12345 });
    const d1Updated = { name: 'alpha-updated', extra: 12345 };
    const b1Updated = Buffer.byteLength(JSON.stringify(d1Updated), 'utf8');
    st = await db.statsAsync(id);
    assert.equal(st.docs, 1);
    assert.equal(st.bytes, b1Updated);

    // 3. batch (set + set + delete)
    const d2 = { name: 'beta' };
    const d3 = { name: 'gamma' };
    db.batch(id, [
      { op: 'set', path: 'items/b', data: d2 },
      { op: 'set', path: 'items/c', data: d3 },
      { op: 'delete', path: 'items/a' },
    ]);
    const b23 =
      Buffer.byteLength(JSON.stringify(d2), 'utf8') +
      Buffer.byteLength(JSON.stringify(d3), 'utf8');
    st = await db.statsAsync(id);
    assert.equal(st.docs, 2);
    assert.equal(st.bytes, b23);

    // 4. delete
    db.delete(id, 'items/b');
    const b3 = Buffer.byteLength(JSON.stringify(d3), 'utf8');
    st = await db.statsAsync(id);
    assert.equal(st.docs, 1);
    assert.equal(st.bytes, b3);

    // 5. External out-of-band SQLite write invalidates cache via mtime/size check
    db.closeAll();
    const artDir = store.getArtifactDir(id)!;
    const ext = new DatabaseSync(join(artDir, 'data.db'));
    const extPayload = JSON.stringify({ external: true, value: 'from-disk' });
    const extBytes = Buffer.byteLength(extPayload, 'utf8');
    ext
      .prepare(
        'INSERT INTO docs (path, collection, doc_id, data, bytes, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('items/ext', 'items', 'ext', extPayload, extBytes, 1, Date.now());
    ext.close();

    st = await db.statsAsync(id);
    assert.equal(st.docs, 2);
    assert.equal(st.bytes, b3 + extBytes);
    // And read-only miss probe must NOT have inserted into handles pool
    const handles = (db as unknown as { handles: Map<string, unknown> }).handles;
    assert.equal(handles.size, 0, 'Read-only statsAsync probe must not insert into handles pool');

    // 6. clearArtifact
    db.clearArtifact(id);
    st = await db.statsAsync(id);
    assert.equal(st.docs, 0);
    assert.equal(st.bytes, 0);
  } finally {
    db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactDbManager skips PRAGMA wal_checkpoint(TRUNCATE) when evicting clean read-only handles', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-art-db-clean-evict-'));
  const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
  const db = new ArtifactDbManager((id) => store.getArtifactDir(id));

  try {
    const pub = await store.publishAsync({
      title: 'Clean Handle',
      html: '<html><body>ok</body></html>',
      capabilities: { db: {} },
    });
    const id = pub.artifact.id;
    db.set(id, 'items/a', { x: 1 });
    db.closeAll();

    // Reopen read-only via get() -> handle should be clean (dirty === false)
    const doc = db.get(id, 'items/a');
    assert.ok(doc);
    const handles = (
      db as unknown as {
        handles: Map<string, { db: DatabaseSync; dirty: boolean }>;
      }
    ).handles;
    const entry = handles.get(id);
    assert.ok(entry);
    assert.equal(entry.dirty, false);

    let checkpointCalls = 0;
    const origExec = entry.db.exec.bind(entry.db);
    entry.db.exec = (sql: string) => {
      if (sql.includes('wal_checkpoint')) checkpointCalls += 1;
      return origExec(sql);
    };

    db.closeArtifact(id);
    assert.equal(checkpointCalls, 0, 'Clean handle must skip PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.closeAll();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});
