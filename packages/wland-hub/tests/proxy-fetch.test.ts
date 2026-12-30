import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fetchProviderModels, probeProviderConnection } from '@hi0/managed-agent';
import { WebSocketServer } from 'ws';
import { downloadParallelRanges, downloadSingleStream } from '../src/download-manager.js';
import { validateGeminiApiKey } from '../src/gemini-key-vault.js';
import {
  createProxyAwareFetch,
  createProxyAwareWebSocket,
  createProxyWebSocketAgent,
  isNoProxyMatch,
  parseWindowsRegQueryOutput,
  resolveProxyUrlForTarget,
  setWindowsWinInetProxyReaderForTests,
  testProxyConnection,
  translateWindowsProxyOverride,
  type WindowsWinInetProxySettings,
  type WindowsWinInetReaderOverrides,
} from '../src/proxy-fetch.js';
import { checkForHi0Update, clearUpdateCheckCache } from '../src/update-checker.js';

function createSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = join(dir, 'server.key');
  const certPath = join(dir, 'server.crt');
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ],
    { stdio: 'pipe' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

async function startTestProxy(): Promise<{
  proxyUrl: string;
  httpRequests: string[];
  connectTargets: string[];
  connectAuthHeaders: Array<string | undefined>;
  close: () => Promise<void>;
}> {
  const httpRequests: string[] = [];
  const connectTargets: string[] = [];
  const connectAuthHeaders: Array<string | undefined> = [];
  const openSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const target = req.url ?? '';
    httpRequests.push(`${req.method ?? 'GET'} ${target}`);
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
    connectAuthHeaders.push(
      typeof req.headers['proxy-authorization'] === 'string'
        ? req.headers['proxy-authorization']
        : undefined,
    );
    openSockets.add(clientSocket as net.Socket);
    clientSocket.once('close', () => openSockets.delete(clientSocket as net.Socket));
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
    httpRequests,
    connectTargets,
    connectAuthHeaders,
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

function createTargetHandler(payload: Buffer, manifestJson: string) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    const urlPath = req.url ?? '/';
    if (urlPath === '/latest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(manifestJson);
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.byteLength),
      });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(payload.byteLength - 1, Number(m[2])) : payload.byteLength - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.byteLength}`,
          'Content-Length': String(slice.byteLength),
        });
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(payload.byteLength),
    });
    res.end(payload);
  };
}

test('isNoProxyMatch and resolveProxyUrlForTarget honor HTTP_PROXY, HTTPS_PROXY, and NO_PROXY rules', () => {
  assert.equal(isNoProxyMatch('dl.hi0.dev', '443', 'hi0.dev'), true);
  assert.equal(isNoProxyMatch('dl.hi0.dev', '443', '.hi0.dev'), true);
  assert.equal(isNoProxyMatch('evilhi0.dev', '443', '.hi0.dev'), false);
  assert.equal(isNoProxyMatch('127.0.0.1', '8080', '127.0.0.1:8080'), true);
  assert.equal(isNoProxyMatch('127.0.0.1', '9090', '127.0.0.1:8080'), false);
  assert.equal(isNoProxyMatch('any.host', '443', '*'), true);

  const env: NodeJS.ProcessEnv = {
    HTTP_PROXY: 'http://proxy.internal:8080',
    HTTPS_PROXY: 'http://secure-proxy.internal:8443',
    NO_PROXY: 'localhost, .corp.local',
  };
  assert.equal(resolveProxyUrlForTarget('http://example.com/file', env), 'http://proxy.internal:8080/');
  assert.equal(
    resolveProxyUrlForTarget('https://dl.hi0.dev/releases/latest.json', env),
    'http://secure-proxy.internal:8443/',
  );
  assert.equal(resolveProxyUrlForTarget('https://mirror.corp.local/file', env), null);
  assert.equal(resolveProxyUrlForTarget('http://localhost:3000/file', env), null);
  assert.equal(resolveProxyUrlForTarget('ws://example.com/socket', env), 'http://proxy.internal:8080/');
  assert.equal(
    resolveProxyUrlForTarget('wss://generativelanguage.googleapis.com/ws/v1beta', env),
    'http://secure-proxy.internal:8443/',
  );
  assert.equal(resolveProxyUrlForTarget('wss://mirror.corp.local/ws', env), null);
  assert.equal(resolveProxyUrlForTarget('ws://localhost:11434/ws', env), null);
  assert.equal(
    resolveProxyUrlForTarget('wss://example.com/ws', {
      HTTPS_PROXY: 'http://secure-proxy.internal:8443',
      NO_PROXY: 'example.com:443',
    }),
    null,
  );
  assert.equal(
    resolveProxyUrlForTarget('ws://example.com/ws', {
      HTTP_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'example.com:80',
    }),
    null,
  );
  assert.equal(
    resolveProxyUrlForTarget('wss://example.com/ws', {
      HTTPS_PROXY: 'http://secure-proxy.internal:8443',
      NO_PROXY: 'example.com:80',
    }),
    'http://secure-proxy.internal:8443/',
  );
});

test('downloadSingleStream, downloadParallelRanges, and checkForHi0Update route via HTTP_PROXY and bypass NO_PROXY', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-http-'));
  const payload = Buffer.alloc(64 * 1024, 0x61);
  const manifestJson = JSON.stringify({
    version: '0.9.0',
    releaseName: 'Hi0 v0.9.0',
    releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.9.0',
    platforms: {
      'linux-x64': {
        url: 'https://dl.hi0.dev/releases/v0.9.0/Hi0-0.9.0.AppImage',
        sha256: 'a'.repeat(64),
        sizeBytes: payload.byteLength,
      },
    },
  });

  const targetServer = http.createServer(createTargetHandler(payload, manifestJson));
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();

  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  try {
    process.env.HTTP_PROXY = proxy.proxyUrl;
    delete process.env.NO_PROXY;

    // 1. downloadSingleStream via HTTP_PROXY
    const singleDest = join(root, 'single.bin');
    await downloadSingleStream({
      url: `http://127.0.0.1:${targetPort}/artifact.bin`,
      destPath: singleDest,
    });
    assert.deepEqual(readFileSync(singleDest), payload);
    assert.ok(
      proxy.httpRequests.some((r) => r.includes(`/artifact.bin`)),
      `expected downloadSingleStream to route through HTTP_PROXY, got ${JSON.stringify(proxy.httpRequests)}`,
    );

    // 2. downloadParallelRanges via HTTP_PROXY
    proxy.httpRequests.length = 0;
    const parallelDest = join(root, 'parallel.bin');
    const usedParallel = await downloadParallelRanges({
      url: `http://127.0.0.1:${targetPort}/parallel.bin`,
      destPath: parallelDest,
      minParallelBytes: 16 * 1024,
      chunkSizeBytes: 16 * 1024,
      concurrency: 2,
    });
    assert.equal(usedParallel.completed, true);
    assert.deepEqual(readFileSync(parallelDest), payload);
    assert.ok(
      proxy.httpRequests.some((r) => r.startsWith('HEAD ') && r.includes('/parallel.bin')),
      'expected downloadParallelRanges HEAD to route through HTTP_PROXY',
    );
    assert.ok(
      proxy.httpRequests.some((r) => r.startsWith('GET ') && r.includes('/parallel.bin')),
      'expected downloadParallelRanges Range GET to route through HTTP_PROXY',
    );

    // 3. checkForHi0Update via HTTP_PROXY
    proxy.httpRequests.length = 0;
    clearUpdateCheckCache();
    const checkRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      manifestUrl: `http://127.0.0.1:${targetPort}/latest.json`,
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.latestVersion, '0.9.0');
    assert.ok(
      proxy.httpRequests.some((r) => r.includes('/latest.json')),
      'expected checkForHi0Update to route through HTTP_PROXY',
    );

    // 4. NO_PROXY bypasses proxy for all three
    proxy.httpRequests.length = 0;
    process.env.NO_PROXY = '127.0.0.1';

    const directSingle = join(root, 'direct-single.bin');
    await downloadSingleStream({
      url: `http://127.0.0.1:${targetPort}/artifact.bin`,
      destPath: directSingle,
    });
    assert.deepEqual(readFileSync(directSingle), payload);

    const directParallel = join(root, 'direct-parallel.bin');
    const directUsedParallel = await downloadParallelRanges({
      url: `http://127.0.0.1:${targetPort}/parallel.bin`,
      destPath: directParallel,
      minParallelBytes: 16 * 1024,
      chunkSizeBytes: 16 * 1024,
      concurrency: 2,
    });
    assert.equal(directUsedParallel.completed, true);
    assert.deepEqual(readFileSync(directParallel), payload);

    clearUpdateCheckCache();
    const directCheck = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      manifestUrl: `http://127.0.0.1:${targetPort}/latest.json`,
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(directCheck.ok, true);
    assert.equal(proxy.httpRequests.length, 0, 'NO_PROXY must bypass HTTP_PROXY completely');
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    await proxy.close();
    targetServer.closeAllConnections();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('downloadSingleStream, downloadParallelRanges, and checkForHi0Update tunnel HTTPS requests via HTTPS_PROXY CONNECT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-https-'));
  const { key, cert } = createSelfSignedCert(root);
  const payload = Buffer.alloc(48 * 1024, 0x62);
  const manifestJson = JSON.stringify({
    version: '0.9.1',
    releaseName: 'Hi0 v0.9.1',
    releaseUrl: 'https://github.com/Rowtion/hi0-computer/releases/tag/v0.9.1',
    platforms: {
      'linux-x64': {
        url: 'https://dl.hi0.dev/releases/v0.9.1/Hi0-0.9.1.AppImage',
        sha256: 'b'.repeat(64),
        sizeBytes: payload.byteLength,
      },
    },
  });

  const httpsServer = https.createServer({ key, cert }, createTargetHandler(payload, manifestJson));
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();

  try {
    const fetchViaHttpsProxy = createProxyAwareFetch({
      env: { HTTPS_PROXY: proxy.proxyUrl },
      tlsOptions: { ca: cert },
    });

    // 1. downloadSingleStream via HTTPS_PROXY CONNECT
    const singleDest = join(root, 'https-single.bin');
    await downloadSingleStream({
      url: `https://127.0.0.1:${httpsPort}/artifact.bin`,
      destPath: singleDest,
      fetchFn: fetchViaHttpsProxy,
    });
    assert.deepEqual(readFileSync(singleDest), payload);
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected HTTPS_PROXY CONNECT tunnel for downloadSingleStream',
    );

    // 2. downloadParallelRanges via HTTPS_PROXY CONNECT
    proxy.connectTargets.length = 0;
    const parallelDest = join(root, 'https-parallel.bin');
    const okParallel = await downloadParallelRanges({
      url: `https://127.0.0.1:${httpsPort}/parallel.bin`,
      destPath: parallelDest,
      minParallelBytes: 16 * 1024,
      chunkSizeBytes: 16 * 1024,
      concurrency: 2,
      fetchFn: fetchViaHttpsProxy,
    });
    assert.equal(okParallel.completed, true);
    assert.deepEqual(readFileSync(parallelDest), payload);
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected HTTPS_PROXY CONNECT tunnel for downloadParallelRanges',
    );

    // 3. checkForHi0Update reuses warm keep-alive CONNECT tunnel on shared fetch and tunnels on fresh fetch
    proxy.connectTargets.length = 0;
    clearUpdateCheckCache();
    const pooledCheckRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      manifestUrl: `https://127.0.0.1:${httpsPort}/latest.json`,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: fetchViaHttpsProxy,
    });
    assert.equal(pooledCheckRes.ok, true);
    assert.equal(pooledCheckRes.latestVersion, '0.9.1');
    assert.equal(
      proxy.connectTargets.length,
      0,
      'expected checkForHi0Update to reuse warm keep-alive HTTPS_PROXY CONNECT tunnel',
    );

    clearUpdateCheckCache();
    const freshUpdateFetch = createProxyAwareFetch({
      env: { HTTPS_PROXY: proxy.proxyUrl },
      tlsOptions: { ca: cert },
    });
    const checkRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      manifestUrl: `https://127.0.0.1:${httpsPort}/latest.json`,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: freshUpdateFetch,
    });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.latestVersion, '0.9.1');
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected HTTPS_PROXY CONNECT tunnel for checkForHi0Update on cold pool',
    );
  } finally {
    await proxy.close();
    httpsServer.closeAllConnections();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveProxyUrlForTarget and createProxyAwareFetch honor ALL_PROXY fallback and NO_PROXY bypass', async () => {
  assert.equal(
    resolveProxyUrlForTarget('http://example.com/file', {
      ALL_PROXY: 'http://all-proxy.internal:8080',
    }),
    'http://all-proxy.internal:8080/',
  );
  assert.equal(
    resolveProxyUrlForTarget('https://example.com/file', {
      ALL_PROXY: 'http://all-proxy.internal:8080',
    }),
    'http://all-proxy.internal:8080/',
  );
  assert.equal(
    resolveProxyUrlForTarget('https://example.com/file', {
      HTTPS_PROXY: '   ',
      all_proxy: 'http://lower-all.internal:8081',
    }),
    'http://lower-all.internal:8081/',
  );
  assert.equal(
    resolveProxyUrlForTarget('https://example.com/file', {
      HTTPS_PROXY: 'http://specific.internal:8443',
      ALL_PROXY: 'http://all-proxy.internal:8080',
    }),
    'http://specific.internal:8443/',
  );
  assert.equal(
    resolveProxyUrlForTarget('https://example.com/file', {
      ALL_PROXY: 'http://all-proxy.internal:8080',
      NO_PROXY: 'example.com',
    }),
    null,
  );
  assert.equal(
    resolveProxyUrlForTarget('https://example.com/file', {
      ALL_PROXY: 'socks5://127.0.0.1:1080',
    }),
    null,
  );

  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-all-'));
  const { key, cert } = createSelfSignedCert(root);
  const payload = Buffer.from('all-proxy-ok', 'utf8');
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(payload);
  });
  const httpsServer = https.createServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(payload);
  });
  await Promise.all([
    new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const httpPort = (httpServer.address() as net.AddressInfo).port;
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();

  try {
    const fetchWithAllProxy = createProxyAwareFetch({
      env: { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: proxy.proxyUrl },
      tlsOptions: { ca: cert },
    });

    const httpRes = await fetchWithAllProxy(`http://127.0.0.1:${httpPort}/hello`);
    assert.equal(await httpRes.text(), 'all-proxy-ok');
    assert.ok(proxy.httpRequests.some((r) => r.includes('/hello')));

    const httpsRes = await fetchWithAllProxy(`https://127.0.0.1:${httpsPort}/hello`);
    assert.equal(await httpsRes.text(), 'all-proxy-ok');
    assert.ok(proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`));

    proxy.httpRequests.length = 0;
    proxy.connectTargets.length = 0;
    const fetchWithNoProxy = createProxyAwareFetch({
      env: { ALL_PROXY: proxy.proxyUrl, NO_PROXY: '127.0.0.1' },
      tlsOptions: { ca: cert },
    });
    const directHttp = await fetchWithNoProxy(`http://127.0.0.1:${httpPort}/direct`);
    assert.equal(await directHttp.text(), 'all-proxy-ok');
    assert.equal(proxy.httpRequests.length, 0);
  } finally {
    await proxy.close();
    httpServer.closeAllConnections();
    httpsServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
      new Promise<void>((resolve) => httpsServer.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('proxied HTTP and HTTPS responses abort stalled res.json() and downloadParallelRanges and detach abort listeners', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-abort-'));
  const { key, cert } = createSelfSignedCert(root);
  const fullPayload = Buffer.alloc(32 * 1024, 0x63);

  const createStallingHandler = () => (req: http.IncomingMessage, res: http.ServerResponse) => {
    const urlPath = req.url ?? '/';
    if (urlPath === '/stalled.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      // Intentionally stall before ending the response body.
      return;
    }
    if (urlPath === '/empty') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (urlPath === '/ok.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': String(fullPayload.byteLength),
      });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(fullPayload.byteLength - 1, Number(m[2])) : fullPayload.byteLength - 1;
        const slice = fullPayload.subarray(start, end + 1);
        res.writeHead(206, {
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${fullPayload.byteLength}`,
          'Content-Length': String(slice.byteLength),
        });
        res.write(slice.subarray(0, 64));
        // Intentionally stall mid-chunk after sending headers and partial bytes.
        return;
      }
    }
    res.writeHead(200, { 'Content-Length': String(fullPayload.byteLength) });
    res.end(fullPayload);
  };

  const httpServer = http.createServer(createStallingHandler());
  const httpsServer = https.createServer({ key, cert }, createStallingHandler());
  await Promise.all([
    new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const httpPort = (httpServer.address() as net.AddressInfo).port;
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();

  try {
    const fetchViaProxy = createProxyAwareFetch({
      env: { HTTP_PROXY: proxy.proxyUrl, HTTPS_PROXY: proxy.proxyUrl },
      tlsOptions: { ca: cert },
    });

    for (const baseUrl of [`http://127.0.0.1:${httpPort}`, `https://127.0.0.1:${httpsPort}`]) {
      // 1. Stalled res.json() rejects promptly when signal aborts post-headers
      const jsonCtrl = new AbortController();
      const jsonRes = await fetchViaProxy(`${baseUrl}/stalled.json`, { signal: jsonCtrl.signal });
      assert.equal(jsonRes.status, 200);
      const abortTimer = setTimeout(() => jsonCtrl.abort(new Error('stalled json timeout')), 60);
      const startedAt = Date.now();
      try {
        await assert.rejects(
          () => jsonRes.json(),
          (err: unknown) => err instanceof Error && err.message.includes('stalled json timeout'),
        );
      } finally {
        clearTimeout(abortTimer);
      }
      assert.ok(Date.now() - startedAt < 2000, `expected ${baseUrl} stalled json to abort promptly`);
      assert.equal(getEventListeners(jsonCtrl.signal, 'abort').length, 0);

      // 2. downloadParallelRanges aborts promptly on stalled proxied 206 range body
      const dlDest = join(root, baseUrl.startsWith('https') ? 'stalled-https.bin' : 'stalled-http.bin');
      const dlStartedAt = Date.now();
      await assert.rejects(
        () =>
          downloadParallelRanges({
            url: `${baseUrl}/range.bin`,
            destPath: dlDest,
            minParallelBytes: 16 * 1024,
            chunkSizeBytes: 16 * 1024,
            concurrency: 2,
            maxChunkRetries: 1,
            stallTimeoutMs: 120,
            fetchFn: fetchViaProxy,
          }),
        /stalled|aborted|timed out|Incomplete/i,
      );
      assert.ok(Date.now() - dlStartedAt < 3000, `expected ${baseUrl} stalled downloadParallelRanges to fail promptly`);

      // 3. Completed body and no-body (HEAD / 204) responses detach abort listeners
      const sharedCtrl = new AbortController();
      const headRes = await fetchViaProxy(`${baseUrl}/range.bin`, {
        method: 'HEAD',
        signal: sharedCtrl.signal,
      });
      assert.equal(headRes.status, 200);
      assert.equal(getEventListeners(sharedCtrl.signal, 'abort').length, 0);

      const emptyRes = await fetchViaProxy(`${baseUrl}/empty`, { signal: sharedCtrl.signal });
      assert.equal(emptyRes.status, 204);
      assert.equal(getEventListeners(sharedCtrl.signal, 'abort').length, 0);

      const okRes = await fetchViaProxy(`${baseUrl}/ok.json`, { signal: sharedCtrl.signal });
      assert.deepEqual(await okRes.json(), { ok: true });
      assert.equal(getEventListeners(sharedCtrl.signal, 'abort').length, 0);
    }
  } finally {
    await proxy.close();
    httpServer.closeAllConnections();
    httpsServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
      new Promise<void>((resolve) => httpsServer.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTPS CONNECT guards immediate tunnel socket resets and preserves coalesced head bytes', async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);

  // 1. Raw TCP proxy that replies 200 Connection Established and immediately sends TCP RST
  const resetProxyServer = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => {
        socket.resetAndDestroy();
      });
    });
  });
  await new Promise<void>((resolve) => resetProxyServer.listen(0, '127.0.0.1', () => resolve()));
  const resetProxyPort = (resetProxyServer.address() as net.AddressInfo).port;

  // 2. Raw TCP proxy that coalesces a TLS fatal handshake_failure alert in the same write as 200 Connection Established
  const tlsFatalHandshakeFailureAlert = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]);
  const headSockets = new Set<net.Socket>();
  const headProxyServer = net.createServer((socket) => {
    headSockets.add(socket);
    socket.once('close', () => headSockets.delete(socket));
    socket.once('data', () => {
      socket.write(
        Buffer.concat([
          Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n', 'ascii'),
          tlsFatalHandshakeFailureAlert,
        ]),
      );
      // Keep the socket open so the test fails/times out if head bytes were dropped instead of unshifted.
    });
  });
  await new Promise<void>((resolve) => headProxyServer.listen(0, '127.0.0.1', () => resolve()));
  const headProxyPort = (headProxyServer.address() as net.AddressInfo).port;

  try {
    const fetchViaResetProxy = createProxyAwareFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${resetProxyPort}` },
    });
    await assert.rejects(() => fetchViaResetProxy('https://127.0.0.1:4443/reset-test'), Error);

    const fetchViaHeadProxy = createProxyAwareFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${headProxyPort}` },
    });
    const headCtrl = new AbortController();
    const headTimeout = setTimeout(() => headCtrl.abort(new Error('CONNECT head bytes were dropped')), 1500);
    try {
      await assert.rejects(
        () => fetchViaHeadProxy('https://127.0.0.1:4443/head-test', { signal: headCtrl.signal }),
        (err: unknown) =>
          err instanceof Error && !err.message.includes('CONNECT head bytes were dropped'),
      );
    } finally {
      clearTimeout(headTimeout);
    }

    assert.deepEqual(uncaught, [], 'expected no uncaught exceptions from CONNECT tunnel reset');
  } finally {
    process.off('uncaughtException', onUncaught);
    for (const sock of headSockets) {
      sock.destroy();
    }
    headSockets.clear();
    await Promise.all([
      new Promise<void>((resolve) => resetProxyServer.close(() => resolve())),
      new Promise<void>((resolve) => headProxyServer.close(() => resolve())),
    ]);
  }
});

test('validateGeminiApiKey, fetchProviderModels, and probeProviderConnection route via HTTPS_PROXY CONNECT and respect NO_PROXY', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-gemini-'));
  const { key, cert } = createSelfSignedCert(root);

  const createMockGeminiHandler = () => (req: http.IncomingMessage, res: http.ServerResponse) => {
    const urlPath = req.url ?? '/';
    const apiKey = req.headers['x-goog-api-key'];
    if (apiKey !== 'test-gemini-key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/v1beta/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && urlPath.includes(':generateContent')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] } }],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  };

  const httpsServer = https.createServer({ key, cert }, createMockGeminiHandler());
  const httpServer = http.createServer(createMockGeminiHandler());
  await Promise.all([
    new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const httpPort = (httpServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();

  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  try {
    const fetchViaHttpsProxy = createProxyAwareFetch({
      env: { HTTPS_PROXY: proxy.proxyUrl },
      tlsOptions: { ca: cert },
    });

    // 1. validateGeminiApiKey via HTTPS_PROXY CONNECT
    const keyRes = await validateGeminiApiKey('test-gemini-key', {
      baseUrl: `https://127.0.0.1:${httpsPort}`,
      fetchImpl: fetchViaHttpsProxy,
    });
    assert.equal(keyRes.ok, true);
    assert.equal(keyRes.modelsCount, 1);
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected validateGeminiApiKey to tunnel through HTTPS_PROXY CONNECT',
    );

    // 2. fetchProviderModels reuses warm keep-alive tunnel on shared fetch and tunnels on cold fetch
    proxy.connectTargets.length = 0;
    const pooledModelsRes = await fetchProviderModels({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `https://127.0.0.1:${httpsPort}/v1beta`,
      fetchImpl: fetchViaHttpsProxy,
    });
    assert.equal(pooledModelsRes.ok, true);
    assert.equal(pooledModelsRes.source, 'live');
    assert.ok(pooledModelsRes.models.includes('gemini-2.5-flash'));
    assert.equal(
      proxy.connectTargets.length,
      0,
      'expected fetchProviderModels to reuse warm keep-alive HTTPS_PROXY CONNECT tunnel',
    );

    const modelsRes = await fetchProviderModels({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `https://127.0.0.1:${httpsPort}/v1beta`,
      fetchImpl: createProxyAwareFetch({
        env: { HTTPS_PROXY: proxy.proxyUrl },
        tlsOptions: { ca: cert },
      }),
    });
    assert.equal(modelsRes.ok, true);
    assert.equal(modelsRes.source, 'live');
    assert.ok(modelsRes.models.includes('gemini-2.5-flash'));
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected fetchProviderModels to tunnel through HTTPS_PROXY CONNECT on cold pool',
    );

    // 3. probeProviderConnection reuses warm keep-alive tunnel on shared fetch and tunnels on cold fetch
    proxy.connectTargets.length = 0;
    const pooledProbeRes = await probeProviderConnection({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `https://127.0.0.1:${httpsPort}/v1beta`,
      model: 'gemini-2.5-flash',
      fetchImpl: fetchViaHttpsProxy,
    });
    assert.equal(pooledProbeRes.ok, true);
    assert.equal(
      proxy.connectTargets.length,
      0,
      'expected probeProviderConnection to reuse warm keep-alive HTTPS_PROXY CONNECT tunnel',
    );

    const probeRes = await probeProviderConnection({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `https://127.0.0.1:${httpsPort}/v1beta`,
      model: 'gemini-2.5-flash',
      fetchImpl: createProxyAwareFetch({
        env: { HTTPS_PROXY: proxy.proxyUrl },
        tlsOptions: { ca: cert },
      }),
    });
    assert.equal(probeRes.ok, true);
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected probeProviderConnection to tunnel through HTTPS_PROXY CONNECT on cold pool',
    );

    // 4. Default validateGeminiApiKey (omitting fetchImpl) uses proxyFetch and honors HTTP_PROXY + NO_PROXY
    process.env.HTTP_PROXY = proxy.proxyUrl;
    delete process.env.NO_PROXY;
    proxy.httpRequests.length = 0;
    const defaultProxiedKeyRes = await validateGeminiApiKey('test-gemini-key', {
      baseUrl: `http://127.0.0.1:${httpPort}`,
    });
    assert.equal(defaultProxiedKeyRes.ok, true);
    assert.ok(
      proxy.httpRequests.some((r) => r.includes('/v1beta/models')),
      'expected default validateGeminiApiKey to route through HTTP_PROXY via proxyFetch',
    );

    proxy.httpRequests.length = 0;
    process.env.NO_PROXY = '127.0.0.1';
    const defaultDirectKeyRes = await validateGeminiApiKey('test-gemini-key', {
      baseUrl: `http://127.0.0.1:${httpPort}`,
    });
    assert.equal(defaultDirectKeyRes.ok, true);
    assert.equal(proxy.httpRequests.length, 0, 'NO_PROXY must bypass proxy for validateGeminiApiKey');

    // 5. NO_PROXY bypasses proxy for fetchProviderModels and probeProviderConnection
    const fetchWithNoProxy = createProxyAwareFetch({
      env: { HTTP_PROXY: proxy.proxyUrl, NO_PROXY: '127.0.0.1' },
    });
    const directModels = await fetchProviderModels({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `http://127.0.0.1:${httpPort}/v1beta`,
      fetchImpl: fetchWithNoProxy,
    });
    assert.equal(directModels.ok, true);
    const directProbe = await probeProviderConnection({
      providerId: 'gemini',
      apiKey: 'test-gemini-key',
      baseUrl: `http://127.0.0.1:${httpPort}/v1beta`,
      model: 'gemini-2.5-flash',
      fetchImpl: fetchWithNoProxy,
    });
    assert.equal(directProbe.ok, true);
    assert.equal(proxy.httpRequests.length, 0, 'NO_PROXY must bypass proxy for provider calls');
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    await proxy.close();
    httpsServer.closeAllConnections();
    httpServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => httpsServer.close(() => resolve())),
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('createProxyAwareWebSocket tunnels wss:// via HTTPS_PROXY CONNECT with Proxy-Authorization, respects NO_PROXY, redacts 407 errors, and cleans up aborted handshakes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-ws-'));
  const { key, cert } = createSelfSignedCert(root);
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);

  const httpsServer = https.createServer({ key, cert });
  const wss = new WebSocketServer({ server: httpsServer });
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      socket.send(`echo:${data.toString()}`);
    });
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();
  const proxyPort = new URL(proxy.proxyUrl).port;

  // Proxy that rejects CONNECT with HTTP 407
  const authRejectProxy = http.createServer();
  authRejectProxy.on('connect', (_req, clientSocket) => {
    clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    clientSocket.destroy();
  });
  await new Promise<void>((resolve) => authRejectProxy.listen(0, '127.0.0.1', () => resolve()));
  const authRejectPort = (authRejectProxy.address() as net.AddressInfo).port;

  // Proxy that holds CONNECT open without replying (for abort cleanup test)
  let stallSocketClosed = false;
  let stallConnectReceived!: () => void;
  const stallConnectPromise = new Promise<void>((resolve) => {
    stallConnectReceived = resolve;
  });
  const stallSockets = new Set<net.Socket>();
  const stallProxy = http.createServer();
  stallProxy.on('connect', (_req, clientSocket) => {
    stallSockets.add(clientSocket as net.Socket);
    clientSocket.resume();
    clientSocket.once('end', () => {
      stallSocketClosed = true;
      clientSocket.destroy();
    });
    clientSocket.once('close', () => {
      stallSocketClosed = true;
      stallSockets.delete(clientSocket as net.Socket);
    });
    stallConnectReceived();
  });
  await new Promise<void>((resolve) => stallProxy.listen(0, '127.0.0.1', () => resolve()));
  const stallPort = (stallProxy.address() as net.AddressInfo).port;

  try {
    // 1. Proxied wss:// via HTTPS_PROXY CONNECT with Proxy-Authorization
    const proxiedWs = createProxyAwareWebSocket(
      `wss://127.0.0.1:${httpsPort}/ws?key=AIzaLiveTestKey`,
      {
        env: { HTTPS_PROXY: `http://alice:s3cr3t@127.0.0.1:${proxyPort}` },
        tlsOptions: { ca: cert },
      },
    );
    const echoReply = await new Promise<string>((resolve, reject) => {
      proxiedWs.once('error', reject);
      proxiedWs.once('open', () => proxiedWs.send('hello-proxy'));
      proxiedWs.once('message', (data) => resolve(data.toString()));
    });
    assert.equal(echoReply, 'echo:hello-proxy');
    proxiedWs.close();
    await new Promise<void>((resolve) => proxiedWs.once('close', () => resolve()));
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected wss:// to tunnel through HTTPS_PROXY CONNECT',
    );
    assert.equal(
      proxy.connectAuthHeaders[0],
      `Basic ${Buffer.from('alice:s3cr3t', 'utf8').toString('base64')}`,
    );

    // 2. NO_PROXY bypasses proxy agent and dials wss:// directly
    proxy.connectTargets.length = 0;
    const noProxyEnv = { HTTPS_PROXY: proxy.proxyUrl, NO_PROXY: '127.0.0.1' };
    assert.equal(
      createProxyWebSocketAgent(`wss://127.0.0.1:${httpsPort}/ws`, { env: noProxyEnv }),
      undefined,
    );
    const directWs = createProxyAwareWebSocket(`wss://127.0.0.1:${httpsPort}/ws`, {
      env: noProxyEnv,
      wsOptions: { ca: cert },
    });
    const directReply = await new Promise<string>((resolve, reject) => {
      directWs.once('error', reject);
      directWs.once('open', () => directWs.send('hello-direct'));
      directWs.once('message', (data) => resolve(data.toString()));
    });
    assert.equal(directReply, 'echo:hello-direct');
    directWs.close();
    await new Promise<void>((resolve) => directWs.once('close', () => resolve()));
    assert.equal(proxy.connectTargets.length, 0, 'NO_PROXY must bypass HTTPS_PROXY for wss://');

    // 3. HTTP 407 surfaces clear error without leaking proxy credentials or API keys
    const authErr = await new Promise<Error>((resolve) => {
      const ws407 = createProxyAwareWebSocket(
        `wss://127.0.0.1:${httpsPort}/ws?key=AIzaSuperSecretApiKey`,
        {
          env: { HTTPS_PROXY: `http://bob:topsecretpass@127.0.0.1:${authRejectPort}` },
        },
      );
      ws407.once('error', (err) => resolve(err));
    });
    assert.match(authErr.message, /407/);
    assert.match(authErr.message, /Proxy authentication required/i);
    assert.ok(!authErr.message.includes('topsecretpass'), '407 error must not leak proxy password');
    assert.ok(!authErr.message.includes('bob'), '407 error must not leak proxy username');
    assert.ok(!authErr.message.includes('AIzaSuperSecretApiKey'), '407 error must not leak API key');

    // 4. Aborting a WebSocket handshake during pending CONNECT closes the tunnel cleanly
    const abortedWs = createProxyAwareWebSocket(`wss://127.0.0.1:${httpsPort}/ws`, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${stallPort}` },
    });
    abortedWs.on('error', () => {});
    await stallConnectPromise;
    abortedWs.terminate();
    await new Promise<void>((resolve) => {
      const deadline = Date.now() + 2000;
      const poll = () => {
        if (stallSocketClosed || Date.now() >= deadline) {
          resolve();
          return;
        }
        setTimeout(poll, 20);
      };
      poll();
    });
    assert.equal(stallSocketClosed, true, 'expected aborted WebSocket handshake to close CONNECT socket');
    assert.deepEqual(uncaught, [], 'expected no uncaught exceptions during WebSocket proxy tests');
  } finally {
    process.off('uncaughtException', onUncaught);
    for (const sock of stallSockets) {
      sock.destroy();
    }
    stallSockets.clear();
    await proxy.close();
    wss.close();
    httpsServer.closeAllConnections();
    authRejectProxy.closeAllConnections();
    stallProxy.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => httpsServer.close(() => resolve())),
      new Promise<void>((resolve) => authRejectProxy.close(() => resolve())),
      new Promise<void>((resolve) => stallProxy.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseWindowsRegQueryOutput and translateWindowsProxyOverride parse WinINET registry output and bypass rules', () => {
  const sampleOutput = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:7890',
    '    ProxyOverride    REG_SZ    localhost;127.*;*.corp.local;https://intranet.example.com/*;<local>',
    '',
  ].join('\r\n');

  const parsed = parseWindowsRegQueryOutput(sampleOutput);
  assert.deepEqual(parsed, {
    proxyEnable: true,
    proxyServer: '127.0.0.1:7890',
    proxyOverride: 'localhost;127.*;*.corp.local;https://intranet.example.com/*;<local>',
  });

  const disabledOutput = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x0',
    '    ProxyServer    REG_SZ    127.0.0.1:7890',
  ].join('\r\n');
  assert.equal(parseWindowsRegQueryOutput(disabledOutput).proxyEnable, false);

  const translated = translateWindowsProxyOverride(parsed.proxyOverride);
  assert.equal(translated, 'localhost,127.*,*.corp.local,intranet.example.com,<local>');

  assert.equal(isNoProxyMatch('localhost', '80', translated), true);
  assert.equal(isNoProxyMatch('127.0.0.1', '8080', translated), true);
  assert.equal(isNoProxyMatch('127.5.6.7', '443', translated), true);
  assert.equal(isNoProxyMatch('api.corp.local', '443', translated), true);
  assert.equal(isNoProxyMatch('intranet.example.com', '443', translated), true);
  assert.equal(isNoProxyMatch('myserver', '80', translated), true);
  assert.equal(isNoProxyMatch('::1', '443', translated), true);
  assert.equal(isNoProxyMatch('dl.hi0.dev', '443', translated), false);
  assert.equal(isNoProxyMatch('1270.0.0.1', '443', translated), false);
  assert.equal(isNoProxyMatch('2001:db8::1', '443', '<local>'), false);
});

test('resolveProxyUrlForTarget falls back to Windows WinINET single-host and per-scheme proxies, honors ProxyOverride, cache TTL, and env precedence', () => {
  let currentNow = 10_000;
  let readCount = 0;
  let currentSettings: WindowsWinInetProxySettings | null = {
    proxyEnable: true,
    proxyServer: '127.0.0.1:7890',
    proxyOverride: 'localhost;127.*;*.corp.local;<local>',
  };

  const overrides: WindowsWinInetReaderOverrides = {
    platform: 'win32',
    now: () => currentNow,
    ttlMs: 5_000,
    readSettings: () => {
      readCount += 1;
      return currentSettings;
    },
  };

  try {
    setWindowsWinInetProxyReaderForTests(overrides);

    // 1. Single-endpoint WinINET proxy applies to http, https, ws, wss
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/runtime.tar.zst', {}),
      'http://127.0.0.1:7890/',
    );
    assert.equal(
      resolveProxyUrlForTarget('http://example.com/file', {}),
      'http://127.0.0.1:7890/',
    );
    assert.equal(
      resolveProxyUrlForTarget('wss://example.com/ws', {}),
      'http://127.0.0.1:7890/',
    );
    // Repeated calls within TTL hit cache (single registry read)
    assert.equal(readCount, 1);

    // 2. ProxyOverride bypasses <local>, 127.*, and *.corp.local
    assert.equal(resolveProxyUrlForTarget('http://intranet/status', {}), null);
    assert.equal(resolveProxyUrlForTarget('http://127.0.0.5:8080/health', {}), null);
    assert.equal(resolveProxyUrlForTarget('https://mirror.corp.local/pkg', {}), null);
    assert.equal(readCount, 1);

    // 3. Explicit env vars override WinINET (both proxy vars and NO_PROXY)
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {
        HTTPS_PROXY: 'http://env-proxy.internal:8443',
      }),
      'http://env-proxy.internal:8443/',
    );
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {
        HTTP_PROXY: 'http://env-http-only.internal:8080',
      }),
      null,
    );
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {
        NO_PROXY: 'dl.hi0.dev',
      }),
      null,
    );

    // 4. Per-scheme WinINET ProxyServer after cache TTL expiration
    currentSettings = {
      proxyEnable: true,
      proxyServer: 'http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:1080',
      proxyOverride: '',
    };
    // Still cached before TTL expires
    currentNow += 4_999;
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}),
      'http://127.0.0.1:7890/',
    );
    assert.equal(readCount, 1);

    // Expires at TTL boundary and picks up new per-scheme values
    currentNow += 1;
    assert.equal(
      resolveProxyUrlForTarget('http://example.com/file', {}),
      'http://127.0.0.1:7890/',
    );
    assert.equal(
      resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}),
      'http://127.0.0.1:7891/',
    );
    assert.equal(readCount, 2);

    // 5. ProxyEnable = 0 disables WinINET proxy after TTL expires
    currentSettings = {
      proxyEnable: false,
      proxyServer: '127.0.0.1:7890',
      proxyOverride: '',
    };
    currentNow += 5_000;
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}), null);
    assert.equal(readCount, 3);

    // 6. Registry read failure falls back gracefully to direct connection
    currentSettings = null;
    currentNow += 5_000;
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}), null);
    assert.equal(readCount, 4);

    // 7. Non-Windows platforms never invoke WinINET registry reader
    let nonWinReads = 0;
    setWindowsWinInetProxyReaderForTests({
      platform: 'linux',
      readSettings: () => {
        nonWinReads += 1;
        return {
          proxyEnable: true,
          proxyServer: '127.0.0.1:7890',
          proxyOverride: '',
        };
      },
    });
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/file', {}), null);
    assert.equal(nonWinReads, 0);
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
  }
});

test('createProxyAwareFetch and testProxyConnection route through active Windows WinINET proxy in system mode', async () => {
  const payload = Buffer.from('wininet-ok', 'utf8');
  const targetServer = http.createServer(createTargetHandler(payload, '{}'));
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;
  const proxy = await startTestProxy();
  const proxyHostPort = new URL(proxy.proxyUrl).host;

  try {
    setWindowsWinInetProxyReaderForTests({
      platform: 'win32',
      readSettings: () => ({
        proxyEnable: true,
        proxyServer: proxyHostPort,
        proxyOverride: '',
      }),
    });

    // 1. createProxyAwareFetch in system mode with empty env routes via WinINET proxy
    const fetchWithWinInet = createProxyAwareFetch({ env: {} });
    const res = await fetchWithWinInet(`http://127.0.0.1:${targetPort}/wininet-check`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'wininet-ok');
    assert.ok(
      proxy.httpRequests.some((r) => r.includes('/wininet-check')),
      `expected request to route through WinINET proxy, got ${JSON.stringify(proxy.httpRequests)}`,
    );

    // 2. testProxyConnection in system mode reports usedProxy: true and WinINET proxyHost
    proxy.httpRequests.length = 0;
    const testResult = await testProxyConnection({
      mode: 'system',
      targetUrl: `http://127.0.0.1:${targetPort}/probe`,
      env: {},
    });
    assert.equal(testResult.ok, true);
    assert.equal(testResult.mode, 'system');
    assert.equal(testResult.usedProxy, true);
    assert.equal(testResult.proxyHost, proxyHostPort);
    assert.ok(
      proxy.httpRequests.some((r) => r.startsWith('HEAD ') && r.includes('/probe')),
      'expected testProxyConnection to probe through WinINET proxy',
    );
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
    await proxy.close();
    targetServer.closeAllConnections();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});
