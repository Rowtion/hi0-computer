import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadParallelRanges, downloadSingleStream } from '../src/download-manager.js';
import {
  createProxyAwareFetch,
  isNoProxyMatch,
  resolveProxyUrlForTarget,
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
  close: () => Promise<void>;
}> {
  const httpRequests: string[] = [];
  const connectTargets: string[] = [];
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
  assert.equal(isNoProxyMatch('dl.hi0.app', '443', 'hi0.app'), true);
  assert.equal(isNoProxyMatch('dl.hi0.app', '443', '.hi0.app'), true);
  assert.equal(isNoProxyMatch('evilhi0.app', '443', '.hi0.app'), false);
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
    resolveProxyUrlForTarget('https://dl.hi0.app/releases/latest.json', env),
    'http://secure-proxy.internal:8443/',
  );
  assert.equal(resolveProxyUrlForTarget('https://mirror.corp.local/file', env), null);
  assert.equal(resolveProxyUrlForTarget('http://localhost:3000/file', env), null);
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
        url: 'https://dl.hi0.app/releases/v0.9.0/Hi0-0.9.0.AppImage',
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
        url: 'https://dl.hi0.app/releases/v0.9.1/Hi0-0.9.1.AppImage',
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

    // 3. checkForHi0Update via HTTPS_PROXY CONNECT
    proxy.connectTargets.length = 0;
    clearUpdateCheckCache();
    const checkRes = await checkForHi0Update({
      currentVersion: '0.4.0',
      force: true,
      manifestUrl: `https://127.0.0.1:${httpsPort}/latest.json`,
      platform: 'linux',
      arch: 'x64',
      fetchImpl: fetchViaHttpsProxy,
    });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.latestVersion, '0.9.1');
    assert.ok(
      proxy.connectTargets.includes(`127.0.0.1:${httpsPort}`),
      'expected HTTPS_PROXY CONNECT tunnel for checkForHi0Update',
    );
  } finally {
    await proxy.close();
    httpsServer.closeAllConnections();
    await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
