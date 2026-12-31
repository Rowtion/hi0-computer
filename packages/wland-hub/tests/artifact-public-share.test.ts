import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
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
    const pub = await store.publishAsync({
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
    await store.publishAsync({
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
    const pub = await store.publishAsync({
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
    const hostStateDir = store.getHostArtifactStateDir()!;
    const shareConfigPath = join(hostStateDir, '.share-config.json');
    const guestShareConfigPath = join(artifactsRoot, '.share-config.json');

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
      assert.equal(existsSync(guestShareConfigPath), false, `guest .share-config.json must not be created for ${badEndpoint}`);
    }

    // Also verify rename and unpublish refuse a tampered/legacy host public-share.json endpoint
    const hostArtDir = store.getHostArtifactDir(pub.artifact.id)!;
    mkdirSync(hostArtDir, { recursive: true });
    for (const badEndpoint of ['http://127.0.0.1:8787', 'https://169.254.169.254', 'https://127.0.0.1.nip.io']) {
      writeFileSync(
        join(hostArtDir, 'public-share.json'),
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
    const pub = await store.publishAsync({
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

    const shareConfigPath = join(store.getHostArtifactStateDir()!, '.share-config.json');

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
    const pub1 = await store.publishAsync({
      title: 'Default Origin',
      html: '<!doctype html><html><body><h1>Default</h1></body></html>',
    });
    const pub2 = await store.publishAsync({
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

    // 1. Default https://hi0.app origin receives the raw .share-owner-key stored in host-only state
    await mgr.publish(pub1.artifact.id, { slug: 'default-one' });
    const hostStateDir = store.getHostArtifactStateDir();
    assert.ok(hostStateDir);
    assert.equal(existsSync(join(store.getArtifactsRootDir()!, '.share-owner-key')), false);
    const rawOwnerKey = readFileSync(join(hostStateDir, '.share-owner-key'), 'utf8').trim();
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
  const pub = await store.publishAsync({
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

    const shareConfigPath = join(store.getHostArtifactStateDir()!, '.share-config.json');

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

test('ArtifactPublicShareManager defaults to proxyFetch and honors HTTPS_PROXY when fetchImpl is omitted', async () => {
  const spaceDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-proxy-'));
  const connectTargets: string[] = [];
  const proxyServer = createHttpServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (req, socket) => {
    connectTargets.push(req.url ?? '');
    socket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    socket.end();
  });

  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxyServer.address() as AddressInfo).port;

  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.NO_PROXY = '';

  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir });
    const pub = await store.publishAsync({
      title: 'Proxied App',
      html: '<!doctype html><html><body><h1>Via Proxy</h1></body></html>',
    });

    // Note: fetchImpl is intentionally omitted to verify proxyFetch default while keeping HTTPS + DNS SSRF guard
    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      defaultEndpoint: 'https://share-edge.example.test',
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    try {
      await assert.rejects(
        () => mgr.publish(pub.artifact.id, { slug: 'proxied-demo' }),
        (err: unknown) => err instanceof ArtifactPublicShareError && err.code === 'UPSTREAM_TRANSPORT',
      );
      assert.ok(
        connectTargets.some((target) => target.includes('share-edge.example.test:443')),
        `Expected HTTPS request to route through HTTPS_PROXY CONNECT, got: ${JSON.stringify(connectTargets)}`,
      );
    } finally {
      mgr.close();
    }
  } finally {
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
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
    const pub = await store.publishAsync({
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
      const hostStateDir = service.store.getHostArtifactStateDir();
      assert.ok(rootDir);
      assert.ok(hostStateDir);
      const journalPath = join(hostStateDir, '.pending-share-takedowns.json');
      assert.equal(existsSync(join(rootDir, '.pending-share-takedowns.json')), false);
      assert.equal(existsSync(join(rootDir, '.share-owner-key')), false);
      const ownerKey = readFileSync(join(hostStateDir, '.share-owner-key'), 'utf8').trim();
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

test('guest-written share files and symlinks in spaceDir cannot hijack endpoints, inject takedowns, or overwrite/delete outside files', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-guest-tamper-'));
  const spaceDir = join(rootDir, 'space');
  const hostStateDir = join(rootDir, 'host-state');
  const outsideDir = join(rootDir, 'outside');
  mkdirSync(spaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const outsideCanary = join(outsideDir, 'canary.txt');
  writeFileSync(outsideCanary, 'CANARY-UNTOUCHED\n');

  const seenRequests: Array<{ method: string; url: string }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    seenRequests.push({ method, url });
    const parsed = new URL(url);
    if (parsed.pathname === '/api/v1/shares' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { slug?: string };
      const slug = body.slug || 'safe-slug';
      return new Response(
        JSON.stringify({
          ok: true,
          slug,
          url: `https://${slug}.${parsed.hostname}/`,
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

  const service = new ArtifactService({
    getSpaceDir: () => spaceDir,
    getHostArtifactStateDir: () => hostStateDir,
    getPreviewOrigin: () => 'http://127.0.0.1:43210',
    getTheme: () => 'dark',
    publicShare: {
      fetchImpl: fakeFetch,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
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
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const pub = await service.publish({
      title: 'Tamper Guard',
      html: '<!doctype html><html><body><h1>Safe</h1></body></html>',
    });
    const artifactId = pub.artifact.id;
    const artifactsRoot = service.store.getArtifactsRootDir()!;
    const artifactDir = service.store.getArtifactDir(artifactId)!;
    const hostArtifactDir = service.store.getHostArtifactDir(artifactId)!;

    // 1. Endpoint hijack via guest-writable .share-config.json
    writeFileSync(
      join(artifactsRoot, '.share-config.json'),
      JSON.stringify({ endpoint: 'https://example.invalid' }),
    );
    assert.equal(service.publicShare.getConfiguredEndpoint(), 'https://hi0.app');

    // 2. Endpoint hijack via guest-writable public-share.json
    writeFileSync(
      join(artifactDir, 'public-share.json'),
      JSON.stringify({
        slug: 'tampered-slug',
        url: 'https://record-hijack.invalid/s/tampered-slug',
        endpoint: 'https://record-hijack.invalid',
      }),
    );
    assert.equal(service.publicShare.getState(artifactId).shared, false);
    await assert.rejects(() => service.publicShare.rename(artifactId, 'new-slug'), /not currently published/i);
    await service.publicShare.unpublish(artifactId);
    assert.equal(seenRequests.length, 0, 'unpublish must ignore guest-planted public-share.json');

    const publishRes = await fetch(`${baseUrl}/api/artifacts/${artifactId}/public-share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'publish' }),
    });
    assert.equal(publishRes.status, 200);
    assert.equal(seenRequests.length, 1);
    assert.equal(seenRequests[0]?.method, 'POST');
    assert.equal(seenRequests[0]?.url, 'https://hi0.app/api/v1/shares');

    // Authoritative public-share.json is written in host-only artifact dir with 0o600 permissions
    const hostRecordPath = join(hostArtifactDir, 'public-share.json');
    assert.equal(existsSync(hostRecordPath), true);
    if (process.platform !== 'win32') {
      assert.equal(statSync(hostStateDir).mode & 0o777, 0o700);
      assert.equal(statSync(hostRecordPath).mode & 0o777, 0o600);
    }

    // 3. Takedown injection via guest-writable .pending-share-takedowns.json
    seenRequests.length = 0;
    writeFileSync(
      join(artifactsRoot, '.pending-share-takedowns.json'),
      JSON.stringify([{ artifactId, slug: 'injected-slug', endpoint: 'https://takedown-hijack.invalid' }]),
    );
    assert.deepEqual(service.publicShare.listPendingTakedowns(), []);
    const drainRes = await service.publicShare.drainPendingTakedowns();
    assert.deepEqual(drainRes, { drained: 0, remaining: 0 });
    assert.equal(seenRequests.length, 0, 'drainPendingTakedowns must send 0 DELETE requests for guest journal');

    // 4. Symlink overwrite via set_endpoint
    rmSync(join(artifactsRoot, '.share-config.json'), { force: true });
    symlinkSync(outsideCanary, join(artifactsRoot, '.share-config.json'));
    const setRes = await fetch(`${baseUrl}/api/artifacts/${artifactId}/public-share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set_endpoint', endpoint: 'https://example.com' }),
    });
    assert.equal(setRes.status, 200);
    assert.equal(readFileSync(outsideCanary, 'utf8'), 'CANARY-UNTOUCHED\n');
    const hostConfigPath = join(hostStateDir, '.share-config.json');
    assert.equal(existsSync(hostConfigPath), true);
    assert.equal(service.publicShare.getConfiguredEndpoint(), 'https://example.com');
    if (process.platform !== 'win32') {
      assert.equal(statSync(hostConfigPath).mode & 0o777, 0o600);
    }

    // 5. ArtifactStore.delete removes host-only public-share.json
    assert.equal(service.store.delete(artifactId), true);
    assert.equal(existsSync(hostRecordPath), false);
    assert.equal(existsSync(hostArtifactDir), false);
  } finally {
    await service.close().catch(() => undefined);
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections?.();
    });
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('getOrCreateOwnerKey refuses to delete outside .share-owner-key through symlinked .hi0/artifacts', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'hi0-pubshare-owner-symlink-'));
  const spaceDir = join(rootDir, 'space');
  const hostStateDir = join(rootDir, 'host-state');
  const outsideDir = join(rootDir, 'outside');
  mkdirSync(join(spaceDir, '.hi0'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const outsideOwnerKey = join(outsideDir, '.share-owner-key');
  writeFileSync(outsideOwnerKey, 'OUTSIDE-KEY-MUST-NOT-BE-DELETED\n');

  try {
    const store = new ArtifactStore({ getSpaceDir: () => spaceDir, hostStateDir });
    const pub = await store.publishAsync({
      title: 'Owner Symlink Guard',
      html: '<!doctype html><html><body><h1>Guard</h1></body></html>',
    });

    // Replace <spaceDir>/.hi0/artifacts with a symlink pointing outside spaceDir
    const artifactsRoot = store.getArtifactsRootDir()!;
    rmSync(artifactsRoot, { recursive: true, force: true });
    symlinkSync(outsideDir, artifactsRoot);

    const mgr = new ArtifactPublicShareManager({
      store,
      getAgentReference: () => null,
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, unpublished: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    // Trigger getOrCreateOwnerKey() via unpublish on a host-stored record
    const hostArtDir = store.getHostArtifactDir(pub.artifact.id)!;
    mkdirSync(hostArtDir, { recursive: true });
    writeFileSync(
      join(hostArtDir, 'public-share.json'),
      JSON.stringify({
        slug: 'owner-symlink-test',
        url: 'https://owner-symlink-test.hi0.app/',
        referenceUrl: 'https://owner-symlink-test.hi0.app/agent.md',
        version: 1,
        endpoint: 'https://hi0.app',
        sharedAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );

    await mgr.unpublish(pub.artifact.id);
    assert.equal(existsSync(outsideOwnerKey), true, 'Outside .share-owner-key must not be deleted through symlink');
    assert.equal(readFileSync(outsideOwnerKey, 'utf8'), 'OUTSIDE-KEY-MUST-NOT-BE-DELETED\n');
    assert.equal(existsSync(join(hostStateDir, '.share-owner-key')), true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
