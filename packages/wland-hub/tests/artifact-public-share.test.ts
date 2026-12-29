import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArtifactHubRouteHandler } from '../src/artifacts/artifact-hub-routes.js';
import {
  ArtifactPublicShareError,
  ArtifactPublicShareManager,
} from '../src/artifacts/artifact-public-share.js';
import { ArtifactService } from '../src/artifacts/artifact-service.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';
import { buildReflexSearchUrl } from '../src/managed-live-reflex.js';

test('ArtifactPublicShareManager publishes, updates, renames, tracks outdated versions, and unpublishes cleanly', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'Pomodoro Timer',
      html: '<!doctype html><html><body><h1>25:00</h1></body></html>',
      reference: '# Pomodoro Timer\n\nFocus timer brief.\n',
    });

    const remoteShares = new Map<string, { slug: string; ownerKey: string; version: number }>();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const ownerKey = headers.get('x-hi0-owner-key') ?? '';

      if (url.pathname === '/api/v1/shares' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          slug?: string;
          referenceMarkdown?: string;
          files?: Array<{ path: string }>;
        };
        assert.ok(body.files?.some((f) => f.path === 'index.html'));
        assert.match(body.referenceMarkdown ?? '', /Focus timer brief/);
        const slug = body.slug || 'pomodoro-auto1';
        const prev = remoteShares.get(slug);
        const version = prev ? prev.version + 1 : 1;
        remoteShares.set(slug, { slug, ownerKey, version });
        return new Response(
          JSON.stringify({
            ok: true,
            slug,
            url: `https://${slug}.hi0.app/`,
            referenceUrl: `https://${slug}.hi0.app/agent.md`,
            version,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname.startsWith('/api/v1/shares/') && method === 'PATCH') {
        const oldSlug = decodeURIComponent(url.pathname.slice('/api/v1/shares/'.length));
        const rec = remoteShares.get(oldSlug);
        assert.ok(rec && rec.ownerKey === ownerKey);
        const body = JSON.parse(String(init?.body ?? '{}')) as { slug: string };
        remoteShares.delete(oldSlug);
        remoteShares.set(body.slug, { ...rec, slug: body.slug });
        return new Response(
          JSON.stringify({
            ok: true,
            slug: body.slug,
            url: `https://${body.slug}.hi0.app/`,
            referenceUrl: `https://${body.slug}.hi0.app/agent.md`,
            version: rec.version,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname.startsWith('/api/v1/shares/') && method === 'DELETE') {
        const slug = decodeURIComponent(url.pathname.slice('/api/v1/shares/'.length));
        remoteShares.delete(slug);
        return new Response(JSON.stringify({ ok: true, slug, unpublished: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 });
    };

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => ({
        markdown: '# Pomodoro Timer\n\nFocus timer brief.\n',
        explicit: true,
        tokens: 12,
        version: 1,
        filename: 'pomodoro-timer.agent.md',
      }),
      fetchImpl: fakeFetch,
    });

    const initial = mgr.getState(pub.artifact.id);
    assert.equal(initial.shared, false);
    assert.equal(initial.configuredEndpoint, 'https://hi0.app');

    const published = await mgr.publish(pub.artifact.id, {
      slug: 'pomodoro-zen',
    });
    assert.equal(published.shared, true);
    assert.equal(published.url, 'https://pomodoro-zen.hi0.app/');
    assert.equal(published.referenceUrl, 'https://pomodoro-zen.hi0.app/agent.md');
    assert.equal(published.outdated, false);

    // Publishing local v2 marks public share as outdated until synced
    store.publish({
      id: pub.artifact.id,
      html: '<!doctype html><html><body><h1>30:00</h1></body></html>',
    });
    assert.equal(mgr.getState(pub.artifact.id).outdated, true);

    // Rename subdomain cleanly
    const renamed = await mgr.rename(pub.artifact.id, 'pomodoro-pro');
    assert.equal(renamed.slug, 'pomodoro-pro');
    assert.equal(renamed.url, 'https://pomodoro-pro.hi0.app/');

    // Unpublish cleans local record & remote state
    const unpub = await mgr.unpublish(pub.artifact.id);
    assert.equal(unpub.shared, false);
    assert.equal(remoteShares.size, 0);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('buildReflexSearchUrl routes canonical hub queries directly to authoritative sites', () => {
  assert.equal(buildReflexSearchUrl('Hacker News top stories today'), 'https://news.ycombinator.com/');
  assert.equal(buildReflexSearchUrl('GitHub trending'), 'https://github.com/trending');
  assert.match(
    buildReflexSearchUrl('latest solid state battery research papers 2026') ?? '',
    /^https:\/\//,
  );
});

test('ArtifactPublicShareManager defaults to proxyFetch and honors HTTP_PROXY when fetchImpl is omitted', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-proxy-'));
  const proxiedUrls: string[] = [];
  const proxyServer = createHttpServer((req, res) => {
    proxiedUrls.push(req.url ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      if ((req.method ?? 'GET').toUpperCase() === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            slug: 'proxied-demo',
            url: 'https://proxied-demo.hi0.app/',
            referenceUrl: 'https://proxied-demo.hi0.app/agent.md',
            updatedAt: Date.now(),
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as AddressInfo).port;

  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.NO_PROXY = '';

  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'Proxied App',
      html: '<!doctype html><html><body><h1>Via Proxy</h1></body></html>',
    });

    // Note: fetchImpl is intentionally omitted to verify proxyFetch default
    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      defaultEndpoint: 'http://share-edge.example.test',
    });
    try {
      const state = await mgr.publish(pub.artifact.id, { slug: 'proxied-demo' });
      assert.equal(state.shared, true);
      assert.equal(state.slug, 'proxied-demo');
      assert.ok(
        proxiedUrls.some((u) => u.includes('http://share-edge.example.test/api/v1/shares')),
        `Expected request to route through HTTP_PROXY, got: ${JSON.stringify(proxiedUrls)}`,
      );
    } finally {
      mgr.close();
    }
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    await new Promise<void>((r) => {
      proxyServer.close(() => r());
      proxyServer.closeAllConnections?.();
    });
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactPublicShareManager aborts stalled publish(), rename(), and unpublish() calls after timeout', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-timeout-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'Timeout App',
      html: '<!doctype html><html><body><h1>Slow</h1></body></html>',
    });

    let stallNext = true;
    const fetchImpl: typeof fetch = async (input, init) => {
      if (stallNext) {
        return await new Promise<Response>((_, reject) => {
          const ioHandle = setTimeout(() => {}, 10_000);
          const onAbort = () => {
            clearTimeout(ioHandle);
            reject(init?.signal?.reason ?? new DOMException('Timed out', 'TimeoutError'));
          };
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/api/v1/shares') {
        return new Response(
          JSON.stringify({
            ok: true,
            slug: 'timeout-slug',
            url: 'https://timeout-slug.hi0.app/',
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      fetchImpl,
      publishTimeoutMs: 60,
      renameTimeoutMs: 60,
      unpublishTimeoutMs: 60,
    });
    try {
      // Stalled publish() aborts with TIMEOUT
      await assert.rejects(
        () => mgr.publish(pub.artifact.id, { slug: 'timeout-slug' }),
        (err: unknown) => err instanceof ArtifactPublicShareError && err.code === 'TIMEOUT',
      );

      // Publish succeeds when worker responds
      stallNext = false;
      const published = await mgr.publish(pub.artifact.id, { slug: 'timeout-slug' });
      assert.equal(published.shared, true);

      // Stalled rename() aborts with TIMEOUT
      stallNext = true;
      await assert.rejects(
        () => mgr.rename(pub.artifact.id, 'timeout-slug-2'),
        (err: unknown) => err instanceof ArtifactPublicShareError && err.code === 'TIMEOUT',
      );

      // Stalled unpublish() aborts with TIMEOUT
      await assert.rejects(
        () => mgr.unpublish(pub.artifact.id),
        (err: unknown) => err instanceof ArtifactPublicShareError && err.code === 'TIMEOUT',
      );
    } finally {
      mgr.close();
    }
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('deleteArtifact() persists failed/timed-out takedowns to 0600 journal without secrets and drains on retry/404/410', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-queue-'));
  try {
    const remoteShares = new Set<string>();
    let deleteMode: 'timeout' | 'server-500' | 'ok' | '404' | '410' = 'ok';
    let deleteAttempts = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.pathname === '/api/v1/shares' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { slug?: string };
        const slug = body.slug || 'queued-share';
        remoteShares.add(slug);
        return new Response(
          JSON.stringify({
            ok: true,
            slug,
            url: `https://${slug}.hi0.app/`,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.pathname.startsWith('/api/v1/shares/') && method === 'DELETE') {
        deleteAttempts += 1;
        const slug = decodeURIComponent(url.pathname.slice('/api/v1/shares/'.length));
        if (deleteMode === 'timeout') {
          return await new Promise<Response>((_, reject) => {
            const ioHandle = setTimeout(() => {}, 10_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(ioHandle);
                reject(init.signal?.reason ?? new DOMException('Timeout', 'TimeoutError'));
              },
              { once: true },
            );
          });
        }
        if (deleteMode === 'server-500') {
          return new Response(JSON.stringify({ ok: false, error: 'Worker overloaded' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          });
        }
        remoteShares.delete(slug);
        if (deleteMode === '404') {
          return new Response(JSON.stringify({ ok: false, error: 'Not found' }), { status: 404 });
        }
        if (deleteMode === '410') {
          return new Response(JSON.stringify({ ok: false, error: 'Gone' }), { status: 410 });
        }
        return new Response(JSON.stringify({ ok: true, slug, unpublished: true }), { status: 200 });
      }

      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    const service = new ArtifactService({
      getSpaceDir: () => spaceDir,
      getPreviewOrigin: () => 'http://127.0.0.1:43210',
      getTheme: () => 'dark',
      publicShare: {
        fetchImpl: fakeFetch,
        unpublishTimeoutMs: 60,
        retryBaseDelayMs: 120,
        retryMaxDelayMs: 300,
      },
    });

    try {
      const pub1 = await service.publish({
        title: 'Offline Delete 1',
        html: '<!doctype html><html><body><h1>1</h1></body></html>',
      });
      await service.publicShare.publish(pub1.artifact.id, { slug: 'offline-del-1' });
      assert.equal(remoteShares.has('offline-del-1'), true);

      // Delete while remote worker times out: local files must be removed within timeout, journal persisted
      deleteMode = 'timeout';
      const delStart = Date.now();
      const delResult = await service.deleteArtifactWithStatus(pub1.artifact.id);
      const delElapsed = Date.now() - delStart;
      assert.equal(delResult.deleted, true);
      assert.equal(delResult.publicShareTakedown, 'queued');
      assert.ok(delResult.pendingTakedown);
      assert.equal(delResult.pendingTakedown?.slug, 'offline-del-1');
      assert.ok(delElapsed < 400, `Expected bounded deleteArtifact, took ${delElapsed}ms`);
      assert.equal(service.store.get(pub1.artifact.id), null, 'Local artifact must be deleted immediately');

      // Inspect journal file permissions and verify no owner key secret is stored
      const rootDir = service.store.getArtifactsRootDir();
      assert.ok(rootDir);
      const journalPath = join(rootDir, '.pending-share-takedowns.json');
      const ownerKey = readFileSync(join(rootDir, '.share-owner-key'), 'utf8').trim();
      assert.equal(existsSync(journalPath), true);
      if (process.platform !== 'win32') {
        const mode = statSync(journalPath).mode & 0o777;
        assert.equal(mode, 0o600, `Expected 0600 permissions on journal, got 0${mode.toString(8)}`);
      }
      const journalRaw = readFileSync(journalPath, 'utf8');
      assert.equal(journalRaw.includes(ownerKey), false, 'Journal must never store owner key secret');

      // Drain while worker returns 500: entry must remain in journal
      deleteMode = 'server-500';
      const failedDrain = await service.publicShare.drainPendingTakedowns();
      assert.equal(failedDrain.drained, 0);
      assert.equal(failedDrain.remaining, 1);
      assert.equal(remoteShares.has('offline-del-1'), true);

      // Drain when worker returns 200: remote share removed and journal cleared
      deleteMode = 'ok';
      const okDrain = await service.publicShare.drainPendingTakedowns();
      assert.equal(okDrain.drained, 1);
      assert.equal(okDrain.remaining, 0);
      assert.equal(remoteShares.has('offline-del-1'), false);
      assert.equal(existsSync(journalPath), false);

      // Verify 404 and 410 also clear pending entries
      for (const statusMode of ['404', '410'] as const) {
        const pubN = await service.publish({
          title: `Gone ${statusMode}`,
          html: '<!doctype html><html><body><h1>Gone</h1></body></html>',
        });
        await service.publicShare.publish(pubN.artifact.id, { slug: `gone-${statusMode}` });
        deleteMode = 'server-500';
        const resN = await service.deleteArtifactWithStatus(pubN.artifact.id);
        assert.equal(resN.publicShareTakedown, 'queued');
        deleteMode = statusMode;
        const drainedN = await service.publicShare.drainPendingTakedowns();
        assert.equal(drainedN.drained, 1);
        assert.equal(drainedN.remaining, 0);
      }

      // Verify background retries stop cleanly after close()
      const pubStop = await service.publish({
        title: 'Stop Retry',
        html: '<!doctype html><html><body><h1>Stop</h1></body></html>',
      });
      await service.publicShare.publish(pubStop.artifact.id, { slug: 'stop-retry' });
      deleteMode = 'server-500';
      await service.deleteArtifact(pubStop.artifact.id);
      await service.close();
      const attemptsAtClose = deleteAttempts;
      await new Promise((r) => setTimeout(r, 260));
      assert.equal(deleteAttempts, attemptsAtClose, 'Background takedown retries must stop after close()');
    } finally {
      await service.close().catch(() => undefined);
    }
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('artifact-hub-routes maps upstream share timeouts to 504, transport failures to 502, and surfaces queued takedown status on DELETE', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-routes-'));
  let mode: 'ok' | 'timeout' | 'transport' = 'ok';

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    if (mode === 'timeout') {
      return await new Promise<Response>((_, reject) => {
        const ioHandle = setTimeout(() => {}, 10_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(ioHandle);
            reject(init.signal?.reason ?? new DOMException('Timeout', 'TimeoutError'));
          },
          { once: true },
        );
      });
    }
    if (mode === 'transport') {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }
    if (url.pathname === '/api/v1/shares' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          slug: 'route-demo',
          url: 'https://route-demo.hi0.app/',
          updatedAt: Date.now(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getPreviewOrigin: () => 'http://127.0.0.1:43210',
    getTheme: () => 'dark',
    publicShare: {
      fetchImpl: fakeFetch,
      publishTimeoutMs: 60,
      unpublishTimeoutMs: 60,
    },
  });

  const routeHandler = createArtifactHubRouteHandler({
    service,
    readJsonBody: async (req: IncomingMessage) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const text = Buffer.concat(chunks).toString('utf8').trim();
      return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    },
    sendJson: (res: ServerResponse, status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
    },
  });

  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void routeHandler(req, res, url, true).then((handled) => {
      if (!handled && !res.writableEnded) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;

  try {
    const pub = await service.publish({
      title: 'Route Test',
      html: '<!doctype html><html><body><h1>Route</h1></body></html>',
    });

    // 1. Upstream timeout -> HTTP 504
    mode = 'timeout';
    const res504 = await fetch(`http://127.0.0.1:${port}/api/artifacts/${pub.artifact.id}/public-share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', slug: 'route-demo' }),
    });
    assert.equal(res504.status, 504);

    // 2. Upstream transport failure -> HTTP 502
    mode = 'transport';
    const res502 = await fetch(`http://127.0.0.1:${port}/api/artifacts/${pub.artifact.id}/public-share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', slug: 'route-demo' }),
    });
    assert.equal(res502.status, 502);

    // 3. Publish succeeds, then DELETE while worker is unreachable surfaces queued takedown status
    mode = 'ok';
    const res200 = await fetch(`http://127.0.0.1:${port}/api/artifacts/${pub.artifact.id}/public-share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', slug: 'route-demo' }),
    });
    assert.equal(res200.status, 200);

    mode = 'transport';
    const delRes = await fetch(`http://127.0.0.1:${port}/api/artifacts/${pub.artifact.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as {
      ok: boolean;
      deleted: boolean;
      publicShareTakedown: string;
      takedownQueued: boolean;
      pendingTakedown?: { slug: string; endpoint: string };
    };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.deleted, true);
    assert.equal(delBody.publicShareTakedown, 'queued');
    assert.equal(delBody.takedownQueued, true);
    assert.equal(delBody.pendingTakedown?.slug, 'route-demo');
  } finally {
    await service.close().catch(() => undefined);
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    rmSync(spaceDir, { recursive: true, force: true });
  }
});
