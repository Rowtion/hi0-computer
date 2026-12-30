import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArtifactHubRouteHandler } from '../src/artifacts/artifact-hub-routes.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';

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

const OMITTED_DEFAULT_KEYS = [
  'versions',
  'dbDocs',
  'dbBytes',
  'assetFiles',
  'assetBytes',
  'openComments',
  'lanUrl',
  'publicShared',
  'publicUrl',
] as const;

test('GET /api/artifacts returns slim summary by default without opening SQLite or reading stats/shares', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-artifact-list-slim-'));
  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:41234',
    getTheme: () => 'dark',
  });

  try {
    const pub = await service.publish({
      title: 'Sales Dashboard',
      description: 'Quarterly KPIs',
      html: '<!doctype html><html><body><h1>KPIs</h1></body></html>',
      reference: '# Sales Dashboard\n\nSummary brief.\n',
      sessionId: 'sess-123',
      openOnStage: false,
    });
    const artifactId = pub.artifact.id;
    await service.store.updateMetadataAsync(artifactId, {
      icon: 'chart',
      folder: 'Finance',
      pinned: true,
    });
    // Publish a second version so versions[] has multiple entries
    await service.publish({
      id: artifactId,
      title: 'Sales Dashboard',
      html: '<!doctype html><html><body><h1>KPIs v2</h1></body></html>',
      reference: '# Sales Dashboard v2\n',
      openOnStage: false,
    });
    // Persist DB doc, asset, and comment so data.db / blobs.json / comments.json exist on disk
    service.db.set(artifactId, 'metrics/q1', { revenue: 420 });
    service.assets.upload(artifactId, Buffer.from('hello-asset'), 'text/plain');
    service.comments.create(artifactId, {
      version: 2,
      author: 'owner',
      text: 'Looks great',
    });
    // Close all open SQLite handles so we can assert default list opens zero handles
    service.db.closeAll();

    const dbHandles = (service.db as unknown as { handles: Map<string, unknown> }).handles;
    assert.equal(dbHandles.size, 0);

    let dbStatsCalls = 0;
    let dbStatsAsyncCalls = 0;
    let assetsListCalls = 0;
    let assetsListAsyncCalls = 0;
    let commentsListCalls = 0;
    let commentsListAsyncCalls = 0;
    let publicShareStateCalls = 0;
    let publicShareStateAsyncCalls = 0;
    let lanGetStateCalls = 0;
    let lanIsSharedCalls = 0;

    const origDbStats = service.db.stats.bind(service.db);
    const origDbStatsAsync = service.db.statsAsync.bind(service.db);
    const origAssetsList = service.assets.list.bind(service.assets);
    const origAssetsListAsync = service.assets.listAsync.bind(service.assets);
    const origCommentsList = service.comments.list.bind(service.comments);
    const origCommentsListAsync = service.comments.listAsync.bind(service.comments);
    const origPublicShareState = service.publicShare.getState.bind(service.publicShare);
    const origPublicShareStateAsync = service.publicShare.getStateAsync.bind(service.publicShare);
    const origLanGetState = service.lanShare.getState.bind(service.lanShare);
    const origLanIsShared = service.lanShare.isShared.bind(service.lanShare);

    service.db.stats = (id) => {
      dbStatsCalls += 1;
      return origDbStats(id);
    };
    service.db.statsAsync = (id) => {
      dbStatsAsyncCalls += 1;
      return origDbStatsAsync(id);
    };
    service.assets.list = (id) => {
      assetsListCalls += 1;
      return origAssetsList(id);
    };
    service.assets.listAsync = (id) => {
      assetsListAsyncCalls += 1;
      return origAssetsListAsync(id);
    };
    service.comments.list = (id, opts) => {
      commentsListCalls += 1;
      return origCommentsList(id, opts);
    };
    service.comments.listAsync = (id, opts) => {
      commentsListAsyncCalls += 1;
      return origCommentsListAsync(id, opts);
    };
    service.publicShare.getState = (id) => {
      publicShareStateCalls += 1;
      return origPublicShareState(id);
    };
    service.publicShare.getStateAsync = (id, knownMeta) => {
      publicShareStateAsyncCalls += 1;
      return origPublicShareStateAsync(id, knownMeta);
    };
    service.lanShare.getState = (id) => {
      lanGetStateCalls += 1;
      return origLanGetState(id);
    };
    service.lanShare.isShared = (id) => {
      lanIsSharedCalls += 1;
      return origLanIsShared(id);
    };

    const request = makeTestHandler(service);

    // 1. Default GET /api/artifacts
    const defaultRes = await request('/api/artifacts');
    assert.equal(defaultRes.status, 200);
    const defaultBody = defaultRes.payload as {
      ok: boolean;
      artifacts: Array<Record<string, unknown>>;
    };
    assert.equal(defaultBody.ok, true);
    assert.equal(defaultBody.artifacts.length, 1);

    // Zero expensive enrichment calls and zero SQLite handles opened
    assert.equal(dbStatsCalls, 0, 'Default GET /api/artifacts must not call service.db.stats');
    assert.equal(dbStatsAsyncCalls, 0, 'Default GET /api/artifacts must not call service.db.statsAsync');
    assert.equal(assetsListCalls, 0, 'Default GET /api/artifacts must not call service.assets.list');
    assert.equal(assetsListAsyncCalls, 0, 'Default GET /api/artifacts must not call service.assets.listAsync');
    assert.equal(commentsListCalls, 0, 'Default GET /api/artifacts must not call service.comments.list');
    assert.equal(commentsListAsyncCalls, 0, 'Default GET /api/artifacts must not call service.comments.listAsync');
    assert.equal(publicShareStateCalls, 0, 'Default GET /api/artifacts must not call service.publicShare.getState');
    assert.equal(publicShareStateAsyncCalls, 0, 'Default GET /api/artifacts must not call service.publicShare.getStateAsync');
    assert.equal(lanGetStateCalls, 0, 'Default GET /api/artifacts must not call service.lanShare.getState');
    assert.equal(lanIsSharedCalls, 1, 'Default GET /api/artifacts should check service.lanShare.isShared');
    assert.equal(dbHandles.size, 0, 'Default GET /api/artifacts must not open any SQLite handles');

    const summary = defaultBody.artifacts[0]!;
    // Preserved summary fields
    assert.equal(summary.id, artifactId);
    assert.equal(summary.title, 'Sales Dashboard');
    assert.equal(summary.description, 'Quarterly KPIs');
    assert.equal(summary.icon, 'chart');
    assert.equal(summary.folder, 'Finance');
    assert.equal(summary.sessionId, 'sess-123');
    assert.equal(summary.pinned, true);
    assert.equal(typeof summary.createdAt, 'number');
    assert.equal(typeof summary.updatedAt, 'number');
    assert.equal(summary.latestVersion, 2);
    assert.ok(Array.isArray(summary.capabilities));
    assert.equal(summary.hasReference, true);
    assert.equal(typeof summary.previewUrl, 'string');
    assert.equal(typeof summary.referenceUrl, 'string');
    assert.equal(typeof summary.hasThumbnail, 'boolean');
    assert.equal(summary.lanShared, false);

    // Omitted detail fields
    for (const key of OMITTED_DEFAULT_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(summary, key),
        false,
        `Default GET /api/artifacts must omit "${key}"`,
      );
    }

    // 2. Malformed / unknown include tokens are safely ignored without 500 or DB opens
    const unknownRes = await request('/api/artifacts?include=bogus,,nope&include=invalid');
    assert.equal(unknownRes.status, 200);
    assert.equal(dbHandles.size, 0);
    const unknownItem = (unknownRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    for (const key of OMITTED_DEFAULT_KEYS) {
      assert.equal(Object.prototype.hasOwnProperty.call(unknownItem, key), false);
    }

    // 3. Opt-in ?include=versions only adds versions[] without opening SQLite
    const versionsRes = await request('/api/artifacts?include=versions');
    assert.equal(versionsRes.status, 200);
    assert.equal(dbHandles.size, 0);
    const versionsItem = (versionsRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    assert.ok(Array.isArray(versionsItem.versions));
    assert.equal((versionsItem.versions as unknown[]).length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(versionsItem, 'dbDocs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(versionsItem, 'publicShared'), false);

    // 4. Opt-in ?include=shares only adds share fields without opening SQLite
    const sharesRes = await request('/api/artifacts?include=shares');
    assert.equal(sharesRes.status, 200);
    assert.equal(dbHandles.size, 0);
    assert.equal(lanGetStateCalls, 1);
    assert.equal(publicShareStateCalls, 0);
    assert.equal(publicShareStateAsyncCalls, 1);
    const sharesItem = (sharesRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    assert.equal(sharesItem.lanShared, false);
    assert.equal(sharesItem.publicShared, false);
    assert.equal(Object.prototype.hasOwnProperty.call(sharesItem, 'versions'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sharesItem, 'dbDocs'), false);

    // 5. Opt-in ?include=stats only adds stats fields
    const statsRes = await request('/api/artifacts?include=stats');
    assert.equal(statsRes.status, 200);
    const statsItem = (statsRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    assert.equal(statsItem.dbDocs, 1);
    assert.ok(typeof statsItem.dbBytes === 'number' && statsItem.dbBytes > 0);
    assert.equal(statsItem.assetFiles, 1);
    assert.equal(statsItem.assetBytes, 11);
    assert.equal(statsItem.openComments, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(statsItem, 'versions'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(statsItem, 'publicShared'), false);

    // 6. ?include=stats,versions,shares and ?include=all produce identical enriched payloads matching GET /api/artifacts/:id
    const explicitAllRes = await request('/api/artifacts?include=stats,versions,shares');
    const shorthandAllRes = await request('/api/artifacts?include=all');
    const detailRes = await request(`/api/artifacts/${encodeURIComponent(artifactId)}`);

    assert.equal(explicitAllRes.status, 200);
    assert.equal(shorthandAllRes.status, 200);
    assert.equal(detailRes.status, 200);

    const explicitItem = (explicitAllRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    const shorthandItem = (shorthandAllRes.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
    assert.deepEqual(explicitItem, shorthandItem);

    const detailBody = detailRes.payload as {
      ok: boolean;
      artifact: { versions: unknown[] };
      dbStats: { docs: number; bytes: number };
      assets: { usage: { files: number; bytes: number } };
      comments: Array<{ resolved?: boolean }>;
      lan: { shared: boolean; primaryUrl?: string };
      publicShare: { shared: boolean; url?: string };
      backend: unknown;
    };
    assert.equal(detailBody.ok, true);
    assert.deepEqual(explicitItem.versions, detailBody.artifact.versions);
    assert.equal(explicitItem.dbDocs, detailBody.dbStats.docs);
    assert.equal(explicitItem.dbBytes, detailBody.dbStats.bytes);
    assert.equal(explicitItem.assetFiles, detailBody.assets.usage.files);
    assert.equal(explicitItem.assetBytes, detailBody.assets.usage.bytes);
    assert.equal(
      explicitItem.openComments,
      detailBody.comments.filter((c) => !c.resolved).length,
    );
    assert.equal(explicitItem.lanShared, detailBody.lan.shared);
    assert.equal(explicitItem.lanUrl, detailBody.lan.primaryUrl);
    assert.equal(explicitItem.publicShared, detailBody.publicShare.shared);
    assert.equal(explicitItem.publicUrl, detailBody.publicShare.url);
    assert.ok(detailBody.backend !== undefined);
  } finally {
    await service.close();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactLanShareManager.isShared reflects active LAN share state in O(1)', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-artifact-lan-isshared-'));
  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:41234',
    getTheme: () => 'dark',
  });

  try {
    const pub = await service.publish({
      title: 'LAN Check',
      html: '<!doctype html><html><body>LAN</body></html>',
      openOnStage: false,
    });
    const artifactId = pub.artifact.id;
    assert.equal(service.lanShare.isShared(artifactId), false);

    const state = await service.lanShare.share(artifactId);
    assert.equal(service.lanShare.isShared(artifactId), state.shared);

    if (state.shared) {
      const request = makeTestHandler(service);
      const res = await request('/api/artifacts');
      const item = (res.payload as { artifacts: Array<Record<string, unknown>> }).artifacts[0]!;
      assert.equal(item.lanShared, true);
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'lanUrl'), false);

      await service.lanShare.unshare(artifactId);
      assert.equal(service.lanShare.isShared(artifactId), false);
    }
  } finally {
    await service.close();
    rmSync(spaceDir, { recursive: true, force: true });
  }
});
