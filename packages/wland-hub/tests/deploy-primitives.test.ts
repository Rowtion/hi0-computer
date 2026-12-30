import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CODE_MODE_ALLOWED_RPC_TOOLS } from '../src/code-mode-bridge.js';
import { searchCodeModeRecipes } from '../src/code-mode-recipes.js';
import {
  getSdkQuickReference,
  HI0_JS_SDK_SOURCE,
  HI0_PYTHON_SDK_SOURCE,
} from '../src/code-mode-sdk.js';
import { DevPortProxyManager } from '../src/dev-port-proxy.js';
import { HostEgressProxy } from '../src/egress-proxy.js';
import { shouldRouteAppLaunchToHostBrowser } from '../src/host-browser-routes.js';
import { createHubServer, isAllowedDevPortUrl } from '../src/server.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sendProxyHttpRequest(options: {
  proxyPort: number;
  method: string;
  targetUrl: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(options.targetUrl);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.proxyPort,
        method: options.method,
        path: options.targetUrl,
        headers: {
          Host: parsed.host,
          ...(options.body ? { 'Content-Length': String(Buffer.byteLength(options.body)) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

test('DevPortProxyManager OAuth callback allowlist enforces port bounds, TTL clamping/expiry, revocation, and direct-port resolution', async () => {
  const proxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => 1108,
    fetchGuestPorts: async () => [],
  });

  // Reject reserved/invalid ports
  assert.equal(proxy.allowOAuthCallback(80).ok, false);
  assert.equal(proxy.allowOAuthCallback(443).ok, false);
  assert.equal(proxy.allowOAuthCallback(1108).ok, false);
  assert.equal(proxy.allowOAuthCallback(48080).ok, false);
  assert.equal(proxy.allowOAuthCallback(48081).ok, false);
  assert.equal(proxy.allowOAuthCallback(9222).ok, false);
  assert.equal(proxy.allowOAuthCallback(99999).ok, false);

  // Valid port + TTL clamping
  const short = proxy.allowOAuthCallback(8976, 1_000);
  assert.equal(short.ok, true);
  assert.equal(short.port, 8976);
  assert.equal(short.ttlSeconds, 10);
  assert.equal(short.callbackOrigin, 'http://localhost:8976');

  const long = proxy.allowOAuthCallback(8976, 99 * 60_000);
  assert.equal(long.ok, true);
  assert.equal(long.ttlSeconds, 15 * 60);
  assert.equal(proxy.hasActiveOAuthCallback(8976), true);

  // resolvePortForHost immediately resolves active OAuth callback port even before port discovery runs
  const resolved = await proxy.resolvePortForHost({ label: '8976', directPort: 8976 });
  assert.equal(resolved, 8976);

  // Expiry check with future timestamp prunes entry
  const futureNow = (long.expiresAt ?? Date.now()) + 1;
  assert.equal(proxy.hasActiveOAuthCallback(8976, futureNow), false);
  assert.equal(await proxy.resolvePortForHost({ label: '8976', directPort: 8976 }), null);

  // Re-allow & explicit revoke
  assert.equal(proxy.allowOAuthCallback(8977, 60_000).ok, true);
  assert.equal(proxy.listOAuthCallbacks().some((c) => c.port === 8977), true);
  assert.equal(proxy.revokeOAuthCallback(8977), true);
  assert.equal(proxy.hasActiveOAuthCallback(8977), false);

  await proxy.close();
});

test('E2E: HostEgressProxy browser OAuth callback bridge tunnels http://localhost:<port> strictly into container (never host loopback)', async () => {
  // 1. Start a "host trap" server on a real ephemeral port to prove Host Browser NEVER dials host loopback!
  let hostTrapHits = 0;
  const hostTrapServer = createServer((_req, res) => {
    hostTrapHits += 1;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('HOST_TRAP_SECRET');
  });
  await new Promise<void>((r) => hostTrapServer.listen(0, '127.0.0.1', r));
  const sharedPortNumber = (hostTrapServer.address() as { port: number }).port;

  // 2. Start a "guest container OAuth CLI callback server" on a separate port, reachable ONLY via DevPortProxy tunnel
  const guestReceived: Array<{ method: string; url: string; host: string; body: string }> = [];
  const guestOAuthServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      guestReceived.push({
        method: req.method ?? '',
        url: req.url ?? '',
        host: req.headers.host ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, from: 'guest-container-cli', path: req.url }));
    });
  });
  await new Promise<void>((r) => guestOAuthServer.listen(0, '127.0.0.1', r));
  const guestActualPort = (guestOAuthServer.address() as { port: number }).port;

  let hubPortRef = 0;
  const devPortProxy = new DevPortProxyManager({
    getLauncherPort: () => null,
    getHubPort: () => hubPortRef,
    fetchGuestPorts: async () => [],
    openTunnel: async (guestPort) => {
      assert.equal(guestPort, sharedPortNumber);
      const sock = net.createConnection({ host: '127.0.0.1', port: guestActualPort });
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', resolve);
        sock.once('error', reject);
      });
      return { socket: sock, initialData: Buffer.alloc(0) };
    },
  });

  // Minimal HTTP server standing in for Hub's DevPortProxy portless handler
  const devHub = createServer((req, res) => {
    const hostHdr = String(req.headers.host ?? '').toLowerCase();
    const label = hostHdr.split('.devport.localhost')[0];
    const directPort = /^\d+$/.test(label) ? Number(label) : null;
    void devPortProxy.handlePortlessHttp(req, res, { label, directPort });
  });
  await new Promise<void>((r) => devHub.listen(0, '127.0.0.1', r));
  hubPortRef = (devHub.address() as { port: number }).port;

  const egressProxy = new HostEgressProxy({
    getPolicy: () => ({ mode: 'all', allowedDomains: [] }),
    browserLoopbackRewrite: (req) => {
      if (!devPortProxy.hasActiveOAuthCallback(req.port)) return null;
      return {
        dialHost: '127.0.0.1',
        dialPort: hubPortRef,
        forwardHostHeader: `${req.port}.devport.localhost:${hubPortRef}`,
        stripOrigin: true,
        extraHeaders: devPortProxy.buildOAuthCallbackRewriteHeaders(),
      };
    },
  });
  const containerProxy = await egressProxy.start();
  const browserProxy = await egressProxy.startBrowserListener(0);

  try {
    // A. Before allowing OAuth callback: blocked with 403 (anti-SSRF intact)
    const blockedBefore = await sendProxyHttpRequest({
      proxyPort: browserProxy.port,
      method: 'GET',
      targetUrl: `http://localhost:${sharedPortNumber}/oauth/callback?code=pre`,
    });
    assert.equal(blockedBefore.status, 403);
    assert.equal(hostTrapHits, 0);

    // B. Allow OAuth callback for container port `sharedPortNumber`
    assert.equal(devPortProxy.allowOAuthCallback(sharedPortNumber, 60_000).ok, true);

    // C. Cross-origin GET redirect (even with Origin: null!) reaches GUEST container CLI, NEVER host trap!
    const okGet = await sendProxyHttpRequest({
      proxyPort: browserProxy.port,
      method: 'GET',
      targetUrl: `http://localhost:${sharedPortNumber}/oauth/callback?code=abc123&state=s1`,
      headers: { Origin: 'null' },
    });
    assert.equal(okGet.status, 200);
    assert.deepEqual(JSON.parse(okGet.body), {
      ok: true,
      from: 'guest-container-cli',
      path: '/oauth/callback?code=abc123&state=s1',
    });
    assert.equal(hostTrapHits, 0, 'Must NEVER dial host loopback server');
    assert.equal(guestReceived[0]?.host, `localhost:${sharedPortNumber}`);

    // D. POST form_post OAuth callback also reaches guest container cleanly
    const okPost = await sendProxyHttpRequest({
      proxyPort: browserProxy.port,
      method: 'POST',
      targetUrl: `http://127.0.0.1:${sharedPortNumber}/oauth/callback`,
      headers: {
        Origin: 'https://dash.example.com',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'code=post999&state=s2',
    });
    assert.equal(okPost.status, 200);
    assert.equal(guestReceived[1]?.body, 'code=post999&state=s2');
    assert.equal(hostTrapHits, 0);

    // E. Non-OAuth mutating method (DELETE) remains blocked
    const blockedDelete = await sendProxyHttpRequest({
      proxyPort: browserProxy.port,
      method: 'DELETE',
      targetUrl: `http://localhost:${sharedPortNumber}/oauth/callback`,
    });
    assert.equal(blockedDelete.status, 403);

    // F. Container egress listener NEVER receives the browser OAuth loopback rewrite
    const blockedContainer = await sendProxyHttpRequest({
      proxyPort: containerProxy.port,
      method: 'GET',
      targetUrl: `http://localhost:${sharedPortNumber}/oauth/callback?code=from-container`,
    });
    assert.equal(blockedContainer.status, 403);

    // G. After revocation: immediately blocked with 403 again
    assert.equal(devPortProxy.revokeOAuthCallback(sharedPortNumber), true);
    const blockedAfter = await sendProxyHttpRequest({
      proxyPort: browserProxy.port,
      method: 'GET',
      targetUrl: `http://localhost:${sharedPortNumber}/oauth/callback?code=post`,
    });
    assert.equal(blockedAfter.status, 403);
    assert.equal(hostTrapHits, 0);
  } finally {
    await egressProxy.stop();
    await devPortProxy.close();
    devHub.closeAllConnections?.();
    await new Promise<void>((r) => devHub.close(() => r()));
    guestOAuthServer.closeAllConnections?.();
    await new Promise<void>((r) => guestOAuthServer.close(() => r()));
    hostTrapServer.closeAllConnections?.();
    await new Promise<void>((r) => hostTrapServer.close(() => r()));
  }
});

test('Hub Code Mode SDK + RPC expose hi0.app.expose, unexpose, allow_oauth_callback, and REST /api/dev-ports/oauth-callback', async () => {
  assert.equal(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_dev_port_expose__'), true);
  assert.equal(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_dev_port_unexpose__'), true);
  assert.equal(CODE_MODE_ALLOWED_RPC_TOOLS.has('__hi0_oauth_callback__'), true);
  assert.ok(HI0_PYTHON_SDK_SOURCE.includes('def expose('));
  assert.ok(HI0_PYTHON_SDK_SOURCE.includes('def unexpose('));
  assert.ok(HI0_PYTHON_SDK_SOURCE.includes('def allow_oauth_callback('));
  assert.ok(HI0_PYTHON_SDK_SOURCE.includes('def revoke_oauth_callback('));
  assert.ok(HI0_JS_SDK_SOURCE.includes('expose:'));
  assert.ok(HI0_JS_SDK_SOURCE.includes('unexpose:'));
  assert.ok(HI0_JS_SDK_SOURCE.includes('allowOAuthCallback:'));
  assert.ok(HI0_JS_SDK_SOURCE.includes('revokeOAuthCallback:'));
  assert.ok(getSdkQuickReference().includes('hi0.app.expose'));
  assert.ok(getSdkQuickReference().includes('hi0.app.allow_oauth_callback'));

  const baseDir = makeTempDir('hi0-deploy-hub-');
  const spaceDir = join(baseDir, 'space');
  const hub = await createHubServer({
    port: 0,
    baseDataDir: baseDir,
    workspaceDir: spaceDir,
    initialControlState: 'AGENT_CONTROL',
    codeModeSpawnSpec: (runnerPyCode: string) => ({
      command: process.platform === 'win32' ? 'python' : 'python3',
      args: ['-u', '-c', runnerPyCode],
      env: process.env,
    }),
    hostBrowser: null,
  });

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'X-Hi0-Session-Token': hub.sessionToken,
    };

    // REST /api/dev-ports/oauth-callback
    const allowRes = await fetch(`${hub.url}/api/dev-ports/oauth-callback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ port: 8976, ttlSeconds: 180 }),
    });
    assert.equal(allowRes.status, 200);
    const allowJson = (await allowRes.json()) as { ok: boolean; port: number; callbackOrigin: string };
    assert.equal(allowJson.ok, true);
    assert.equal(allowJson.port, 8976);
    assert.equal(allowJson.callbackOrigin, 'http://localhost:8976');

    const listRes = await fetch(`${hub.url}/api/dev-ports`, { headers: authHeaders });
    const listJson = (await listRes.json()) as {
      ok: boolean;
      oauthCallbacks: Array<{ port: number; expiresAt: number }>;
    };
    assert.equal(listJson.oauthCallbacks.some((c) => c.port === 8976), true);

    const delRes = await fetch(`${hub.url}/api/dev-ports/oauth-callback?port=8976`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { ok: boolean; revoked: boolean };
    assert.equal(delJson.revoked, true);

    // Execute real Python Code Mode script calling hi0.app.expose / allow_oauth_callback / revoke / unexpose
    const execRes = await fetch(`${hub.url}/api/mcp/call`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        tool: 'hi0_execute',
        input: {
          language: 'python',
          code: `
exposed = hi0.app.expose("my-repo", 5173)
oauth = hi0.app.allow_oauth_callback(8980, ttl_sec=120)
revoked = hi0.app.revoke_oauth_callback(8980)
unexposed = hi0.app.unexpose("my-repo")
hi0.result({"exposed": exposed, "oauth": oauth, "revoked": revoked, "unexposed": unexposed})
`,
        },
      }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as {
      ok: boolean;
      data?: {
        exitCode: number | null;
        result?: {
          exposed?: { ok: boolean; alias: string; port: number; url: string };
          oauth?: { ok: boolean; port: number; ttlSeconds: number; callbackOrigin: string };
          revoked?: { ok: boolean; revoked: boolean };
          unexposed?: { ok: boolean; removed: boolean };
        };
      };
    };
    assert.equal(execJson.ok, true, `Expected hi0_execute ok, got: ${JSON.stringify(execJson)}`);
    assert.equal(execJson.data?.exitCode, 0);
    assert.equal(execJson.data?.result?.exposed?.alias, 'my-repo');
    assert.equal(execJson.data?.result?.exposed?.port, 5173);
    assert.equal(execJson.data?.result?.exposed?.url, `http://my-repo.devport.localhost:${hub.port}`);
    assert.equal(execJson.data?.result?.oauth?.port, 8980);
    assert.equal(execJson.data?.result?.oauth?.ttlSeconds, 120);
    assert.equal(execJson.data?.result?.oauth?.callbackOrigin, 'http://localhost:8980');
    assert.equal(execJson.data?.result?.revoked?.revoked, true);
    assert.equal(execJson.data?.result?.unexposed?.removed, true);
  } finally {
    await hub.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('shouldRouteAppLaunchToHostBrowser routes named *.devport.localhost URLs returned by hi0.app.expose to Host GPU Browser', () => {
  const allow = (u: URL) => isAllowedDevPortUrl(u, 1108);
  const byApp = shouldRouteAppLaunchToHostBrowser(
    'chromium',
    ['http://demo-app.devport.localhost:1108/dashboard'],
    { isAllowedLoopbackUrl: allow },
  );
  assert.deepEqual(byApp, {
    route: true,
    url: 'http://demo-app.devport.localhost:1108/dashboard',
  });

  const direct = shouldRouteAppLaunchToHostBrowser('http://demo-app.devport.localhost:1108', [], {
    isAllowedLoopbackUrl: allow,
  });
  assert.deepEqual(direct, {
    route: true,
    url: 'http://demo-app.devport.localhost:1108/',
  });

  // Unrelated loopback or wrong port still refused
  const wrongPort = shouldRouteAppLaunchToHostBrowser(
    'chromium',
    ['http://demo-app.devport.localhost:19999/'],
    { isAllowedLoopbackUrl: allow },
  );
  assert.equal(wrongPort.route, false);
});

test('searchCodeModeRecipes returns vendor-neutral deploy_run_project recipe for EN and ZH deployment queries', () => {
  for (const query of ['deploy', '部署 github 仓库', 'oauth localhost', '本地 预览 服务']) {
    const hits = searchCodeModeRecipes(query, 3);
    assert.equal(hits[0]?.id, 'deploy_run_project', `Expected deploy_run_project first for query "${query}"`);
    assert.ok(hits[0]?.summary.includes('hi0.app.expose'));
    assert.ok(hits[0]?.summary.includes('hi0.app.allow_oauth_callback'));
  }
});
