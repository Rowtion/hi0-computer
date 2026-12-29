import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  clearPooledProxyAgents,
  createProxyAwareFetch,
  createProxyAwareWebSocket,
  DEFAULT_PROXY_BYPASS,
  getRuntimeProxyConfig,
  proxyFetch,
  redactProxyCredentials,
  resolveProxyUrlForTarget,
  setRuntimeProxyConfig,
  testProxyConnection,
  validateProxyUrl,
} from '../src/proxy-fetch.js';
import {
  createSystemRouteHandler,
  normalizeNetworkPrefs,
  type SystemPreferences,
} from '../src/routes/system-routes.js';
import { createHubServer } from '../src/server.js';

function restoreDefaultRuntimeProxy(): void {
  setRuntimeProxyConfig({
    mode: 'system',
    proxyUrl: '',
    bypass: DEFAULT_PROXY_BYPASS,
  });
}

async function startMockProxy(opts: {
  requireAuth?: string;
  hangConnect?: boolean;
  rejectStatus?: number;
  mockConnectOk?: boolean;
} = {}): Promise<{
  proxyUrl: string;
  port: number;
  httpRequests: string[];
  connectTargets: string[];
  close: () => Promise<void>;
}> {
  const httpRequests: string[] = [];
  const connectTargets: string[] = [];
  const openSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const target = req.url ?? '';
    httpRequests.push(`${req.method ?? 'GET'} ${target}`);

    if (opts.hangConnect) {
      return;
    }

    if (opts.requireAuth && req.headers['proxy-authorization'] !== opts.requireAuth) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="corp"' });
      res.end('Proxy Authentication Required');
      return;
    }

    if (opts.rejectStatus) {
      res.writeHead(opts.rejectStatus);
      res.end('Proxy Error');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      res.writeHead(400);
      res.end('Bad proxy request');
      return;
    }

    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const upstream = http.request(
      {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('Upstream error');
    });
    req.pipe(upstream);
  });

  server.on('connect', (req, clientSocket, head) => {
    const authority = req.url ?? '';
    connectTargets.push(authority);
    openSockets.add(clientSocket as net.Socket);
    clientSocket.once('close', () => openSockets.delete(clientSocket as net.Socket));

    if (opts.hangConnect) {
      return;
    }

    if (opts.requireAuth && req.headers['proxy-authorization'] !== opts.requireAuth) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="corp"\r\n\r\n',
      );
      clientSocket.destroy();
      return;
    }

    if (opts.rejectStatus) {
      clientSocket.write(`HTTP/1.1 ${opts.rejectStatus} Proxy Error\r\n\r\n`);
      clientSocket.destroy();
      return;
    }

    if (opts.mockConnectOk) {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      return;
    }

    const [host, portStr] = authority.split(':');
    const port = Number(portStr || 443);
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        upstream.write(head);
      }
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    openSockets.add(upstream);
    upstream.once('close', () => openSockets.delete(upstream));
    upstream.on('error', () => {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      upstream.destroy();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    proxyUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    httpRequests,
    connectTargets,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of openSockets) {
          sock.destroy();
        }
        openSockets.clear();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function getUnusedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

test('normalizeNetworkPrefs persists proxy fields and preserves backward compatibility with followHostProxy', () => {
  const baseFallback: SystemPreferences['network'] = {
    mode: 'all',
    allowedDomains: [],
    followHostProxy: false,
    cnMirror: false,
    proxyMode: 'system',
    proxyUrl: '',
    proxyBypass: DEFAULT_PROXY_BYPASS,
  };

  // Non-object input returns normalized fallback
  const fallbackResult = normalizeNetworkPrefs(null, baseFallback);
  assert.equal(fallbackResult.proxyMode, 'system');
  assert.equal(fallbackResult.proxyUrl, '');
  assert.equal(fallbackResult.proxyBypass, DEFAULT_PROXY_BYPASS);

  // Explicit custom proxy settings trim strings and set followHostProxy=false
  const custom = normalizeNetworkPrefs(
    {
      proxyMode: 'custom',
      proxyUrl: '  http://proxy.corp.internal:8080  ',
      proxyBypass: '  localhost, *.corp.internal  ',
    },
    baseFallback,
  );
  assert.equal(custom.proxyMode, 'custom');
  assert.equal(custom.proxyUrl, 'http://proxy.corp.internal:8080');
  assert.equal(custom.proxyBypass, 'localhost, *.corp.internal');
  assert.equal(custom.followHostProxy, false);

  // Partial update to egress mode preserves existing proxy settings
  const egressOnly = normalizeNetworkPrefs(
    {
      mode: 'allowlist',
      allowedDomains: ['github.com'],
    },
    custom,
  );
  assert.equal(egressOnly.mode, 'allowlist');
  assert.deepEqual(egressOnly.allowedDomains, ['github.com']);
  assert.equal(egressOnly.proxyMode, 'custom');
  assert.equal(egressOnly.proxyUrl, 'http://proxy.corp.internal:8080');
  assert.equal(egressOnly.proxyBypass, 'localhost, *.corp.internal');

  // Legacy followHostProxy without proxyMode maps cleanly when fallback has no proxyMode
  const legacyFallback: SystemPreferences['network'] = {
    mode: 'all',
    allowedDomains: [],
    followHostProxy: false,
    cnMirror: false,
  };
  assert.equal(normalizeNetworkPrefs({ followHostProxy: true }, legacyFallback).proxyMode, 'system');
  assert.equal(normalizeNetworkPrefs({ followHostProxy: false }, legacyFallback).proxyMode, 'off');

  // Switching to system mode sets followHostProxy=true
  const backToSystem = normalizeNetworkPrefs({ proxyMode: 'system' }, custom);
  assert.equal(backToSystem.proxyMode, 'system');
  assert.equal(backToSystem.followHostProxy, true);
  assert.equal(backToSystem.proxyUrl, 'http://proxy.corp.internal:8080');
});

test('validateProxyUrl rejects non-HTTP schemes and redactProxyCredentials strips passwords', () => {
  assert.equal(validateProxyUrl('').ok, false);
  const socks5 = validateProxyUrl('socks5://127.0.0.1:1080');
  assert.equal(socks5.ok, false);
  if (!socks5.ok) {
    assert.equal(socks5.category, 'unsupported_scheme');
  }
  const socks4 = validateProxyUrl('socks4://127.0.0.1:1080');
  assert.equal(socks4.ok, false);
  if (!socks4.ok) {
    assert.equal(socks4.category, 'unsupported_scheme');
  }
  const valid = validateProxyUrl('http://alice:TopSecret123@proxy.corp.internal:8080');
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.proxyHost, 'proxy.corp.internal:8080');
  }

  const redacted = redactProxyCredentials(
    'Failed via http://alice:TopSecret123@proxy.corp.internal:8080/path',
  );
  assert.ok(!redacted.includes('TopSecret123'));
  assert.ok(!redacted.includes('alice:'));
  assert.ok(redacted.includes('http://***@proxy.corp.internal:8080/path'));

  const redactedPassOnly = redactProxyCredentials(
    'http://:TopSecret123@proxy.corp.internal:8080',
  );
  assert.equal(redactedPassOnly, 'http://***@proxy.corp.internal:8080');
});

test('runtime proxy resolution honors System, Custom, and Off modes immediately for fetch and WebSocket', async () => {
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  const prevNoProxy = process.env.NO_PROXY;

  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const targetUrl = `http://127.0.0.1:${targetPort}/ping`;

  const wsServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wsServer.once('listening', () => resolve()));
  const wsPort = (wsServer.address() as net.AddressInfo).port;
  wsServer.on('connection', (socket) => {
    socket.send('hello-ws');
    socket.close();
  });

  const envProxy = await startMockProxy();
  const customProxy = await startMockProxy();

  try {
    process.env.HTTP_PROXY = envProxy.proxyUrl;
    process.env.HTTPS_PROXY = envProxy.proxyUrl;
    process.env.NO_PROXY = '';

    // 1. System mode routes through host env proxy
    setRuntimeProxyConfig({ mode: 'system' });
    assert.equal(resolveProxyUrlForTarget(targetUrl), `${envProxy.proxyUrl}/`);
    const sysRes = await proxyFetch(targetUrl);
    assert.equal(await sysRes.text(), 'ok');
    assert.equal(envProxy.httpRequests.length, 1);

    // 2. Custom mode routes through custom proxy and honors bypass list
    setRuntimeProxyConfig({
      mode: 'custom',
      proxyUrl: customProxy.proxyUrl,
      bypass: 'localhost, *.corp.internal',
    });
    assert.equal(resolveProxyUrlForTarget(targetUrl), `${customProxy.proxyUrl}/`);
    assert.equal(resolveProxyUrlForTarget('https://api.corp.internal/v1'), null);
    const customRes = await proxyFetch(targetUrl);
    assert.equal(await customRes.text(), 'ok');
    assert.equal(customProxy.httpRequests.length, 1);
    assert.equal(envProxy.httpRequests.length, 1);

    // WebSocket in Custom mode uses CONNECT through custom proxy
    const wsCustomMsg = await new Promise<string>((resolve, reject) => {
      const ws = createProxyAwareWebSocket(`ws://127.0.0.1:${wsPort}`);
      ws.once('message', (data) => resolve(data.toString()));
      ws.once('error', reject);
    });
    assert.equal(wsCustomMsg, 'hello-ws');
    assert.equal(customProxy.connectTargets.length, 1);

    // 3. Switching to Off mode immediately bypasses host env proxy for both fetch and WebSocket
    setRuntimeProxyConfig({ mode: 'off' });
    assert.equal(resolveProxyUrlForTarget(targetUrl), null);
    assert.equal(resolveProxyUrlForTarget(`ws://127.0.0.1:${wsPort}`), null);

    const offRes = await proxyFetch(targetUrl);
    assert.equal(await offRes.text(), 'ok');
    assert.equal(envProxy.httpRequests.length, 1);
    assert.equal(customProxy.httpRequests.length, 1);

    const wsOffMsg = await new Promise<string>((resolve, reject) => {
      const ws = createProxyAwareWebSocket(`ws://127.0.0.1:${wsPort}`);
      ws.once('message', (data) => resolve(data.toString()));
      ws.once('error', reject);
    });
    assert.equal(wsOffMsg, 'hello-ws');
    assert.equal(envProxy.connectTargets.length, 0);
    assert.equal(customProxy.connectTargets.length, 1);
  } finally {
    restoreDefaultRuntimeProxy();
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    await envProxy.close();
    await customProxy.close();
    await new Promise<void>((resolve) => wsServer.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});

test('setRuntimeProxyConfig invalidates pooled proxy agents when settings change', async () => {
  const proxy = await startMockProxy();
  const tlsServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()));

  try {
    const fetchWithPool = createProxyAwareFetch({
      tlsOptions: { rejectUnauthorized: false },
    });

    setRuntimeProxyConfig({
      mode: 'custom',
      proxyUrl: proxy.proxyUrl,
      bypass: '',
    });

    // Trigger pool clearing explicitly and via setRuntimeProxyConfig
    clearPooledProxyAgents();
    const before = getRuntimeProxyConfig();
    assert.equal(before.mode, 'custom');

    // Change proxy config — must update active config and clear pools without throwing
    setRuntimeProxyConfig({
      mode: 'custom',
      proxyUrl: `${proxy.proxyUrl}/`,
      bypass: 'localhost',
    });
    const after = getRuntimeProxyConfig();
    assert.equal(after.bypass, 'localhost');

    // Verify fetchWithPool switches immediately to direct when set to off
    setRuntimeProxyConfig({ mode: 'off' });
    const targetPort = (tlsServer.address() as net.AddressInfo).port;
    const directRes = await fetchWithPool(`http://127.0.0.1:${targetPort}/`);
    assert.equal(directRes.status, 200);
    assert.equal(proxy.httpRequests.length, 0);
  } finally {
    restoreDefaultRuntimeProxy();
    await proxy.close();
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
  }
});

test('POST /api/system/network/proxy-test strips client-supplied body.targetUrl across all modes', async () => {
  const capturedCalls: Array<Record<string, unknown>> = [];
  const handler = createSystemRouteHandler({
    wallpaperDir: null,
    preferencesStorePath: null,
    hostCpuCores: 4,
    hostMemoryGb: 16,
    appUpdater: { canSelfUpdate: () => false, getSnapshot: () => ({ state: 'idle' }) } as never,
    egressProxy: null,
    spaceConfig: null,
    devPortProxy: { close: async () => undefined } as never,
    recentMcpClients: new Map(),
    getSystemPreferences: () => ({
      language: 'en',
      resourceQuota: { cpuCores: 2, memoryGb: 4 },
      network: {
        mode: 'all',
        allowedDomains: [],
        followHostProxy: true,
        cnMirror: false,
        proxyMode: 'system',
        proxyUrl: '',
        proxyBypass: DEFAULT_PROXY_BYPASS,
      },
      scenes: [],
    }),
    saveSystemPreferences: () => undefined,
    normalizeLanguage: (_v, fallback) => fallback,
    normalizeNetworkPrefs,
    normalizeScenes: (_v, fallback) => fallback,
    getAppliedQuota: () => ({ cpuCores: 2, memoryGb: 4 }),
    getLastEgressStatus: () => ({ ok: true, firewallActive: false, mode: 'all', allowedDomains: [] }),
    isQuotaRestartRequired: () => false,
    applyAndRecordEgressPolicy: async () => ({
      ok: true,
      firewallActive: false,
      mode: 'all',
      allowedDomains: [],
    }),
    testProxyConnection: async (opts) => {
      capturedCalls.push({ ...opts });
      return {
        ok: true,
        mode: opts.mode,
        usedProxy: false,
        latencyMs: 1,
        proxyHost: null,
      };
    },
    buildUninstallerDeps: () => ({}) as never,
    abortActiveCodeModeRuns: () => undefined,
    setCurrentSpaceState: () => undefined,
    readJsonBody: async () => ({
      proxyMode: 'off',
      targetUrl: 'http://127.0.0.1:6379/internal-probe',
    }),
    sendJson: () => undefined,
  });

  const handled = await handler(
    { method: 'POST' } as http.IncomingMessage,
    {} as http.ServerResponse,
    new URL('http://127.0.0.1/api/system/network/proxy-test'),
  );
  assert.equal(handled, true);
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0]?.mode, 'off');
  assert.equal(capturedCalls[0]?.targetUrl, undefined);
  assert.equal('targetUrl' in (capturedCalls[0] ?? {}), false);
});

test('testProxyConnection and POST /api/system/network/proxy-test classify healthy, 407, unreachable, timeout, strip targetUrl, and redact passwords', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hi0-proxy-settings-test-'));
  let targetServerHits = 0;
  const targetServer = http.createServer((_req, res) => {
    targetServerHits += 1;
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const targetHttpUrl = `http://127.0.0.1:${targetPort}/generate_204`;

  const healthyProxy = await startMockProxy({ mockConnectOk: true });
  const authProxy = await startMockProxy({
    requireAuth: `Basic ${Buffer.from('corpuser:ValidPass99').toString('base64')}`,
    mockConnectOk: true,
  });
  const hangingProxy = await startMockProxy({ hangConnect: true });
  const unusedPort = await getUnusedPort();

  const hub = await createHubServer({
    host: '127.0.0.1',
    port: 0,
    baseDataDir: tmpDir,
    hostBrowser: null,
    vm: {
      status: async () => ({
        running: false,
        backend: 'docker',
        containerName: 'test',
        state: 'stopped',
      }),
      start: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      restart: async () => ({ ok: true }),
      exec: async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }),
    } as never,
  });

  const authHeaders = {
    Authorization: `Bearer ${hub.sessionToken}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Healthy proxy via POST /api/system/network/proxy-test ignores client-supplied targetUrl
    //    and does not mutate saved prefs
    const okRes = await fetch(`${hub.url}/api/system/network/proxy-test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proxyMode: 'custom',
        proxyUrl: healthyProxy.proxyUrl,
        proxyBypass: DEFAULT_PROXY_BYPASS,
        targetUrl: targetHttpUrl,
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as Record<string, unknown>;
    assert.equal(okBody.ok, true);
    assert.equal(okBody.usedProxy, true);
    assert.equal(typeof okBody.latencyMs, 'number');
    assert.equal(targetServerHits, 0, 'Client-supplied targetUrl must never be probed');
    assert.equal(healthyProxy.httpRequests.length, 0);
    assert.deepEqual(healthyProxy.connectTargets, ['www.gstatic.com:443']);

    // Saved preferences must remain unchanged (still system mode, empty proxyUrl)
    const prefsAfterTest = (await (
      await fetch(`${hub.url}/api/system/preferences`, { headers: authHeaders })
    ).json()) as { preferences: SystemPreferences };
    assert.equal(prefsAfterTest.preferences.network.proxyMode, 'system');
    assert.equal(prefsAfterTest.preferences.network.proxyUrl, '');

    // 2. HTTP 407 proxy with wrong password must return auth_failed and NEVER echo raw password
    const secretPassword = 'UltraSecretPassword!98765';
    const authRes = await fetch(`${hub.url}/api/system/network/proxy-test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proxyMode: 'custom',
        proxyUrl: `http://corpuser:${secretPassword}@127.0.0.1:${authProxy.port}`,
      }),
    });
    assert.equal(authRes.status, 200);
    const authRawText = await authRes.text();
    assert.ok(!authRawText.includes(secretPassword), 'Raw proxy password must never appear in response');
    const authBody = JSON.parse(authRawText) as Record<string, unknown>;
    assert.equal(authBody.ok, false);
    assert.equal(authBody.category, 'auth_failed');
    assert.equal(authBody.statusCode, 407);

    // 3. Unreachable proxy returns unreachable category and redacts password
    const unreachRes = await fetch(`${hub.url}/api/system/network/proxy-test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proxyMode: 'custom',
        proxyUrl: `http://corpuser:${secretPassword}@127.0.0.1:${unusedPort}`,
      }),
    });
    const unreachRawText = await unreachRes.text();
    assert.ok(!unreachRawText.includes(secretPassword));
    const unreachBody = JSON.parse(unreachRawText) as Record<string, unknown>;
    assert.equal(unreachBody.ok, false);
    assert.equal(unreachBody.category, 'unreachable');

    // 4. Unsupported socks5:// scheme returns unsupported_scheme
    const socksRes = await fetch(`${hub.url}/api/system/network/proxy-test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proxyMode: 'custom',
        proxyUrl: 'socks5://127.0.0.1:1080',
      }),
    });
    const socksBody = (await socksRes.json()) as Record<string, unknown>;
    assert.equal(socksBody.ok, false);
    assert.equal(socksBody.category, 'unsupported_scheme');

    // 5. Timeout classification via testProxyConnection with short timeoutMs
    const timeoutResult = await testProxyConnection({
      mode: 'custom',
      proxyUrl: hangingProxy.proxyUrl,
      targetUrl: targetHttpUrl,
      timeoutMs: 120,
    });
    assert.equal(timeoutResult.ok, false);
    assert.equal(timeoutResult.category, 'timeout');

    // 6. PUT /api/system/preferences rejects socks5:// with HTTP 400
    const badPut = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        network: {
          proxyMode: 'custom',
          proxyUrl: 'socks5://127.0.0.1:1080',
        },
      }),
    });
    assert.equal(badPut.status, 400);

    // 7. PUT & GET /api/system/preferences redact user:pass@ in HTTP responses while keeping
    //    real credentials in runtime config, round-trip updates, proxy-test, and across restart
    const authenticatedProxyUrl = `http://corpuser:ValidPass99@127.0.0.1:${authProxy.port}`;
    const expectedRedactedProxyUrl = `http://***@127.0.0.1:${authProxy.port}`;

    const goodPut = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        network: {
          proxyMode: 'custom',
          proxyUrl: authenticatedProxyUrl,
          proxyBypass: 'localhost, 127.0.0.1, ::1',
        },
      }),
    });
    assert.equal(goodPut.status, 200);
    const goodPutRaw = await goodPut.text();
    assert.ok(!goodPutRaw.includes('ValidPass99'), 'PUT response must not leak proxy password');
    assert.ok(!goodPutRaw.includes('corpuser:'), 'PUT response must not leak proxy username');
    const goodPutJson = JSON.parse(goodPutRaw) as { preferences: SystemPreferences };
    assert.equal(goodPutJson.preferences.network.proxyUrl, expectedRedactedProxyUrl);
    assert.equal(getRuntimeProxyConfig().mode, 'custom');
    assert.equal(getRuntimeProxyConfig().proxyUrl, authenticatedProxyUrl);

    // GET /api/system/preferences also redacts credentials
    const getPrefsRes = await fetch(`${hub.url}/api/system/preferences`, { headers: authHeaders });
    const getPrefsRaw = await getPrefsRes.text();
    assert.ok(!getPrefsRaw.includes('ValidPass99'), 'GET /api/system/preferences must redact password');
    assert.ok(!getPrefsRaw.includes('corpuser:'), 'GET /api/system/preferences must redact username');
    const getPrefsJson = JSON.parse(getPrefsRaw) as { preferences: SystemPreferences };
    assert.equal(getPrefsJson.preferences.network.proxyUrl, expectedRedactedProxyUrl);

    // Clicking Test Connection with the redacted URL uses the saved credentials
    const redactedTestRes = await fetch(`${hub.url}/api/system/network/proxy-test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        proxyMode: 'custom',
        proxyUrl: expectedRedactedProxyUrl,
        proxyBypass: 'localhost, 127.0.0.1, ::1',
      }),
    });
    const redactedTestJson = (await redactedTestRes.json()) as Record<string, unknown>;
    assert.equal(redactedTestJson.ok, true);
    assert.equal(redactedTestJson.usedProxy, true);

    // Updating proxyBypass while submitting back the redacted proxyUrl preserves stored credentials
    const bypassPut = await fetch(`${hub.url}/api/system/preferences`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        network: {
          proxyMode: 'custom',
          proxyUrl: expectedRedactedProxyUrl,
          proxyBypass: 'localhost, 127.0.0.1, ::1, *.corp.internal',
        },
      }),
    });
    assert.equal(bypassPut.status, 200);
    assert.equal(getRuntimeProxyConfig().proxyUrl, authenticatedProxyUrl);

    await hub.close();

    // Restart hub with same baseDataDir and verify persisted preferences survive & stay redacted on GET
    const restartedHub = await createHubServer({
      host: '127.0.0.1',
      port: 0,
      baseDataDir: tmpDir,
      hostBrowser: null,
      vm: {
        status: async () => ({
          running: false,
          backend: 'docker',
          containerName: 'test',
          state: 'stopped',
        }),
        start: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        restart: async () => ({ ok: true }),
        exec: async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }),
      } as never,
    });
    try {
      const reloadedRes = await fetch(`${restartedHub.url}/api/system/preferences`, {
        headers: {
          Authorization: `Bearer ${restartedHub.sessionToken}`,
        },
      });
      const reloadedRaw = await reloadedRes.text();
      assert.ok(!reloadedRaw.includes('ValidPass99'));
      assert.ok(!reloadedRaw.includes('corpuser:'));
      const reloaded = JSON.parse(reloadedRaw) as { preferences: SystemPreferences };
      assert.equal(reloaded.preferences.network.proxyMode, 'custom');
      assert.equal(reloaded.preferences.network.proxyUrl, expectedRedactedProxyUrl);
      assert.equal(
        reloaded.preferences.network.proxyBypass,
        'localhost, 127.0.0.1, ::1, *.corp.internal',
      );
      assert.equal(getRuntimeProxyConfig().mode, 'custom');
      assert.equal(getRuntimeProxyConfig().proxyUrl, authenticatedProxyUrl);
    } finally {
      await restartedHub.close();
    }
  } finally {
    restoreDefaultRuntimeProxy();
    await hub.close().catch(() => undefined);
    await healthyProxy.close();
    await authProxy.close();
    await hangingProxy.close();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
