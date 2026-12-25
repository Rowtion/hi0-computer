import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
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

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    const enc: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      enc.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const s =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function createSelfSignedCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')]); // ecdsa-with-SHA256
  const name = derSequence([
    derSet([derSequence([derOid('2.5.4.3'), derTag(0x0c, Buffer.from('127.0.0.1', 'utf8'))])]),
  ]);
  const now = Date.now();
  const validity = derSequence([
    derUtcTime(new Date(now - 60_000)),
    derUtcTime(new Date(now + 24 * 60 * 60 * 1000)),
  ]);
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const basicConstraintsExt = derSequence([
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0xff])), // critical = TRUE
    derTag(0x04, derSequence([derTag(0x01, Buffer.from([0xff]))])), // cA = TRUE
  ]);
  const sanExt = derSequence([
    derOid('2.5.29.17'),
    derTag(
      0x04,
      derSequence([
        derTag(0x87, Buffer.from([127, 0, 0, 1])), // iPAddress 127.0.0.1
        derTag(0x82, Buffer.from('localhost', 'ascii')), // dNSName localhost
      ]),
    ),
  ]);
  const tbs = derSequence([
    derTag(0xa0, derTag(0x02, Buffer.from([0x02]))), // version v3 (2)
    derTag(0x02, Buffer.from([0x01])), // serialNumber 1
    sigAlg,
    name,
    validity,
    name,
    spki,
    derTag(0xa3, derSequence([basicConstraintsExt, sanExt])),
  ]);
  const sig = sign('sha256', tbs, privateKey);
  const certDer = derSequence([tbs, sigAlg, derTag(0x03, Buffer.concat([Buffer.from([0x00]), sig]))]);
  const b64 = certDer.toString('base64').match(/.{1,64}/g)?.join('\n') ?? '';
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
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
    assert.equal(usedParallel, true);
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
    assert.equal(directUsedParallel, true);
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
  const { key, cert } = createSelfSignedCert();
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
    assert.equal(okParallel, true);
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
