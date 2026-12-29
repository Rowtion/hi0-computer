import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArtifactHubRouteHandler } from '../src/artifacts/artifact-hub-routes.js';
import { ArtifactPublicShareManager } from '../src/artifacts/artifact-public-share.js';
import type { ArtifactService } from '../src/artifacts/artifact-service.js';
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

test('ArtifactPublicShareManager blocks non-HTTPS, loopback, private, metadata, credentialed, and rebinding endpoints across all operations', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-ssrf-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'SSRF Guard Test',
      html: '<!doctype html><html><body><h1>Hi</h1></body></html>',
    });

    let outboundHits = 0;
    const fakeFetch: typeof fetch = async () => {
      outboundHits += 1;
      throw new Error('fetch should never be called for blocked endpoints');
    };

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      fetchImpl: fakeFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    const artifactsRoot = store.getArtifactsRootDir()!;
    const shareConfigPath = join(artifactsRoot, '.share-config.json');

    const blockedEndpoints = [
      'http://127.0.0.1:8787',
      'http://localhost:8787',
      'https://127.0.0.1',
      'https://localhost',
      'https://[::1]',
      'https://10.0.0.1',
      'https://172.16.0.1',
      'https://192.168.1.1',
      'https://169.254.169.254',
      'https://127.0.0.1.nip.io',
      'https://user:pass@share.example.com',
      'http://share.example.com',
    ];

    for (const badEndpoint of blockedEndpoints) {
      assert.throws(
        () => mgr.setConfiguredEndpoint(badEndpoint),
        /Invalid share server URL|Blocked share server host/,
        `setConfiguredEndpoint should reject ${badEndpoint}`,
      );
      await assert.rejects(
        () => mgr.publish(pub.artifact.id, { endpoint: badEndpoint }),
        /Invalid share server URL|Blocked share server host/,
        `publish should reject ${badEndpoint}`,
      );
      assert.equal(existsSync(shareConfigPath), false, `.share-config.json must not be created for ${badEndpoint}`);
    }

    // Also verify rename and unpublish refuse a tampered/legacy public-share.json endpoint
    const artDir = store.getArtifactDir(pub.artifact.id)!;
    for (const badEndpoint of ['http://127.0.0.1:8787', 'https://169.254.169.254', 'https://127.0.0.1.nip.io']) {
      writeFileSync(
        join(artDir, 'public-share.json'),
        JSON.stringify({
          slug: 'canary-slug',
          url: 'https://canary-slug.hi0.app/',
          referenceUrl: 'https://canary-slug.hi0.app/agent.md',
          version: 1,
          endpoint: badEndpoint,
          sharedAt: Date.now(),
          updatedAt: Date.now(),
        }),
      );
      await assert.rejects(
        () => mgr.rename(pub.artifact.id, 'next-slug'),
        /Invalid share server URL|Blocked share server host/,
        `rename should reject stored ${badEndpoint}`,
      );
      await assert.rejects(
        () => mgr.unpublish(pub.artifact.id),
        /Invalid share server URL|Blocked share server host/,
        `unpublish should reject stored ${badEndpoint}`,
      );
    }

    assert.equal(outboundHits, 0);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactPublicShareManager fails closed on DNS lookup errors and private/mixed resolved IPs without persisting endpoint', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-dns-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = store.publish({
      title: 'DNS Guard Test',
      html: '<!doctype html><html><body><h1>DNS</h1></body></html>',
    });

    let outboundHits = 0;
    const fakeFetch: typeof fetch = async () => {
      outboundHits += 1;
      throw new Error('fetch should not be called');
    };

    const dnsScenarios: Array<{
      label: string;
      lookupImpl: () => Promise<Array<{ address: string; family: number }>>;
      expectedErr: RegExp;
    }> = [
      {
        label: 'DNS resolves to loopback',
        lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        expectedErr: /Blocked share server target/,
      },
      {
        label: 'DNS resolves to mixed public + private IP',
        lookupImpl: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ],
        expectedErr: /Blocked share server target/,
      },
      {
        label: 'DNS resolves to metadata IP',
        lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
        expectedErr: /Blocked share server target/,
      },
      {
        label: 'DNS lookup throws ENOTFOUND',
        lookupImpl: async () => {
          throw new Error('ENOTFOUND');
        },
        expectedErr: /Failed to resolve share server host/,
      },
      {
        label: 'DNS returns empty array',
        lookupImpl: async () => [],
        expectedErr: /Failed to resolve share server host/,
      },
    ];

    const shareConfigPath = join(store.getArtifactsRootDir()!, '.share-config.json');

    for (const scenario of dnsScenarios) {
      const mgr = new ArtifactPublicShareManager({
        store,
        getAgentReference: () => null,
        fetchImpl: fakeFetch,
        lookupImpl: scenario.lookupImpl,
      });

      await assert.rejects(
        () => mgr.publish(pub.artifact.id, { endpoint: 'https://rebind.example.com' }),
        scenario.expectedErr,
        scenario.label,
      );
      assert.equal(existsSync(shareConfigPath), false, `${scenario.label}: must not persist .share-config.json`);
    }

    assert.equal(outboundHits, 0);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('ArtifactPublicShareManager scopes x-hi0-owner-key per origin, sets redirect:error, and validates remote response URLs', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-scope-'));
  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub1 = store.publish({
      title: 'Default Origin',
      html: '<!doctype html><html><body><h1>Default</h1></body></html>',
    });
    const pub2 = store.publish({
      title: 'Custom Origin',
      html: '<!doctype html><html><body><h1>Custom</h1></body></html>',
    });

    const seenRequests: Array<{
      url: string;
      method: string;
      ownerKey: string;
      redirect: RequestRedirect | undefined;
    }> = [];

    let simulateRedirect = false;
    let badResponseUrl: string | null = null;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const ownerKey = headers.get('x-hi0-owner-key') ?? '';
      seenRequests.push({ url, method, ownerKey, redirect: init?.redirect });

      if (simulateRedirect) {
        assert.equal(init?.redirect, 'error');
        throw new TypeError('fetch failed: redirect mode is set to error');
      }

      if (method === 'POST' || method === 'PATCH') {
        const parsed = new URL(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as { slug?: string };
        const slug = body.slug || 'scoped-slug';
        return new Response(
          JSON.stringify({
            ok: true,
            slug,
            url: badResponseUrl ?? `https://${slug}.${parsed.hostname}/`,
            referenceUrl: `https://${slug}.${parsed.hostname}/agent.md`,
            updatedAt: Date.now(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true, unpublished: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      fetchImpl: fakeFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    // 1. Default https://hi0.app origin receives the raw .share-owner-key
    await mgr.publish(pub1.artifact.id, { slug: 'default-one' });
    const rawOwnerKey = readFileSync(join(store.getArtifactsRootDir()!, '.share-owner-key'), 'utf8').trim();
    assert.equal(seenRequests[0]?.ownerKey, rawOwnerKey);
    assert.equal(seenRequests[0]?.redirect, 'error');

    // 2. Custom https:// origin receives an HMAC-SHA256 key distinct from the default key
    await mgr.publish(pub2.artifact.id, {
      slug: 'custom-one',
      endpoint: 'https://share.example.com',
    });
    const expectedCustomKey = createHmac('sha256', rawOwnerKey)
      .update('hi0-public-share-owner-key:v1:https://share.example.com')
      .digest('hex');
    assert.equal(seenRequests[1]?.ownerKey, expectedCustomKey);
    assert.notEqual(seenRequests[1]?.ownerKey, rawOwnerKey);
    assert.equal(seenRequests[1]?.redirect, 'error');

    // Rename & unpublish on custom origin reuse the same custom origin key and redirect: 'error'
    await mgr.rename(pub2.artifact.id, 'custom-two');
    assert.equal(seenRequests[2]?.ownerKey, expectedCustomKey);
    assert.equal(seenRequests[2]?.redirect, 'error');

    await mgr.unpublish(pub2.artifact.id);
    assert.equal(seenRequests[3]?.ownerKey, expectedCustomKey);
    assert.equal(seenRequests[3]?.redirect, 'error');

    // 3. Redirects fail closed
    simulateRedirect = true;
    await assert.rejects(
      () => mgr.publish(pub2.artifact.id, { endpoint: 'https://redirect.example.com' }),
      /redirect/,
    );
    simulateRedirect = false;

    // 4. Non-HTTPS response url is rejected before writing public-share.json
    badResponseUrl = 'http://evil.example.com/phish';
    await assert.rejects(
      () => mgr.publish(pub2.artifact.id, { endpoint: 'https://share.example.com' }),
      /invalid url.*https:\/\//i,
    );
    assert.equal(mgr.getState(pub2.artifact.id).shared, false);
  } finally {
    rmSync(spaceDir, { recursive: true, force: true });
  }
});

test('POST /api/artifacts/<id>/public-share rejects loopback endpoint with HTTP 400, 0 sink hits, and unchanged .share-config.json', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-route-'));
  let sinkHits = 0;

  const sinkServer = createServer((_req, res) => {
    sinkHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        slug: 'pwned',
        url: 'https://pwned.hi0.app/',
        referenceUrl: 'https://pwned.hi0.app/agent.md',
      }),
    );
  });

  const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
  const pub = store.publish({
    title: 'Route SSRF Test',
    html: '<!doctype html><html><body><h1>Route</h1></body></html>',
  });
  const publicShare = new ArtifactPublicShareManager({
    store,
    getAgentReference: () => null,
  });

  const routeHandler = createArtifactHubRouteHandler({
    service: { publicShare } as unknown as ArtifactService,
    readJsonBody: (req: IncomingMessage) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
          } catch (err) {
            reject(err);
          }
        });
        req.on('error', reject);
      }),
    sendJson: (res: ServerResponse, status: number, payload: unknown) => {
      const body = JSON.stringify(payload);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body);
    },
  });

  const hubServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const handled = await routeHandler(req, res, url, true);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  try {
    await new Promise<void>((resolve) => sinkServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => hubServer.listen(0, '127.0.0.1', resolve));
    const sinkPort = (sinkServer.address() as AddressInfo).port;
    const hubPort = (hubServer.address() as AddressInfo).port;

    const shareConfigPath = join(store.getArtifactsRootDir()!, '.share-config.json');

    // Attempt publish to loopback sink
    const publishResp = await fetch(
      `http://127.0.0.1:${hubPort}/api/artifacts/${encodeURIComponent(pub.artifact.id)}/public-share`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: `http://127.0.0.1:${sinkPort}` }),
      },
    );
    assert.equal(publishResp.status, 400);
    const publishBody = (await publishResp.json()) as { ok?: boolean; error?: string };
    assert.equal(publishBody.ok, false);
    assert.match(publishBody.error ?? '', /https:\/\//i);

    // Attempt set_endpoint to loopback sink
    const setResp = await fetch(
      `http://127.0.0.1:${hubPort}/api/artifacts/${encodeURIComponent(pub.artifact.id)}/public-share`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'set_endpoint', endpoint: `http://127.0.0.1:${sinkPort}` }),
      },
    );
    assert.equal(setResp.status, 400);
    const setBody = (await setResp.json()) as { ok?: boolean; error?: string };
    assert.equal(setBody.ok, false);
    assert.match(setBody.error ?? '', /https:\/\//i);

    assert.equal(sinkHits, 0);
    assert.equal(existsSync(shareConfigPath), false);
  } finally {
    await new Promise<void>((resolve) => hubServer.close(() => resolve()));
    await new Promise<void>((resolve) => sinkServer.close(() => resolve()));
    rmSync(spaceDir, { recursive: true, force: true });
  }
});
