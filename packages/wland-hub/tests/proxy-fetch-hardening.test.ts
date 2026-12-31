import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type tls from 'node:tls';
import test from 'node:test';
import {
  clearPooledProxyAgents,
  createProxyAwareFetch,
  createProxyWebSocketAgent,
  resolveProxyUrlForTarget,
  setWindowsWinInetProxyReaderForTests,
  type WindowsWinInetProxySettings,
} from '../src/proxy-fetch.js';

function createSelfSignedCert(dir: string, extraSans: string[] = []): { key: string; cert: string } {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const sanEntries = ['IP:127.0.0.1', 'DNS:localhost', ...extraSans].join(',');
  const opensslBin = process.platform === 'win32' ? 'openssl.exe' : 'openssl';
  execFileSync(
    opensslBin,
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
      `subjectAltName=${sanEntries}`,
    ],
    { stdio: 'ignore' },
  );
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return predicate();
}

test('pooled proxy eviction keeps active streaming responses alive across 33+ origins and destroys retired agents after stream close', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hi0-proxy-retire-'));
  const { key, cert } = createSelfSignedCert(root, ['DNS:*.pool.test']);

  const streamHolders = new Map<string, () => void>();
  const httpsServer = https.createServer({ key, cert }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (url.pathname === '/stream') {
      const id = url.searchParams.get('id') ?? 'default';
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(`start-${id}:`);
      streamHolders.set(id, () => {
        res.end(`end-${id}`);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', () => resolve()));
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;

  const openTunnelsByOrigin = new Map<string, Set<net.Socket>>();
  const allSockets = new Set<net.Socket>();
  const proxyServer = http.createServer();
  proxyServer.on('connect', (req, clientSocket, head) => {
    const target = req.url ?? '';
    const sock = clientSocket as net.Socket;
    allSockets.add(sock);
    let set = openTunnelsByOrigin.get(target);
    if (!set) {
      set = new Set();
      openTunnelsByOrigin.set(target, set);
    }
    set.add(sock);
    sock.once('close', () => {
      allSockets.delete(sock);
      set?.delete(sock);
    });
    sock.on('error', () => {});

    const upstream = net.connect(httpsPort, '127.0.0.1', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(sock);
      sock.pipe(upstream);
    });
    allSockets.add(upstream);
    upstream.once('close', () => allSockets.delete(upstream));
    upstream.on('error', () => sock.destroy());
    sock.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  try {
    const pooledFetch = createProxyAwareFetch({
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      tlsOptions: { ca: cert },
      connectTimeoutMs: 5_000,
      headersTimeoutMs: 5_000,
    });

    // Open 32 concurrent active streaming responses (origins 0..31) so every slot in the pool is busy
    const streamResponses: Response[] = [];
    for (let i = 0; i < 32; i += 1) {
      const res = await pooledFetch(`https://origin-${i}.pool.test:${httpsPort}/stream?id=${i}`);
      assert.equal(res.status, 200);
      streamResponses.push(res);
    }

    // Open 33rd and 34th origins -> forces eviction/retirement of oldest busy origins (0 and 1)
    const extraRes32 = await pooledFetch(`https://origin-32.pool.test:${httpsPort}/fast`);
    assert.equal(await extraRes32.text(), 'ok');
    const extraRes33 = await pooledFetch(`https://origin-33.pool.test:${httpsPort}/fast`);
    assert.equal(await extraRes33.text(), 'ok');

    // Oldest active stream (origin-0) must NOT be aborted; release it and verify full body completes
    const oldestKey = `origin-0.pool.test:${httpsPort}`;
    assert.equal((openTunnelsByOrigin.get(oldestKey)?.size ?? 0) > 0, true);
    const bodyPromise0 = streamResponses[0]!.text();
    streamHolders.get('0')?.();
    assert.equal(await bodyPromise0, 'start-0:end-0');

    // Once origin-0's stream closes, its retired agent must destroy itself and close its keep-alive tunnel
    assert.equal(
      await waitForCondition(() => (openTunnelsByOrigin.get(oldestKey)?.size ?? 0) === 0),
      true,
      'retired agent must destroy itself and close its keep-alive socket once its active stream closes',
    );

    // Release remaining streams cleanly
    const remainingBodies = streamResponses.slice(1).map((r) => r.text());
    for (let i = 1; i < 32; i += 1) {
      streamHolders.get(String(i))?.();
    }
    const texts = await Promise.all(remainingBodies);
    for (let i = 1; i < 32; i += 1) {
      assert.equal(texts[i - 1], `start-${i}:end-${i}`);
    }
  } finally {
    clearPooledProxyAgents();
    for (const sock of allSockets) sock.destroy();
    allSockets.clear();
    proxyServer.closeAllConnections();
    httpsServer.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => proxyServer.close(() => resolve())),
      new Promise<void>((resolve) => httpsServer.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('createProxyWebSocketAgent attaches TLS error listener before callback and cleans up tunnel symmetrically', async () => {
  const tunnelSockets: net.Socket[] = [];
  const proxyServer = http.createServer();
  proxyServer.on('connect', (_req, clientSocket) => {
    const sock = clientSocket as net.Socket;
    tunnelSockets.push(sock);
    sock.on('error', () => {});
    sock.once('end', () => sock.destroy());
    sock.resume();
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // Do not speak TLS so the socket stays open until our test triggers an error or closes it
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as net.AddressInfo).port;

  const uncaughtErrors: Error[] = [];
  const onUncaught = (err: Error) => {
    uncaughtErrors.push(err);
  };
  process.on('uncaughtException', onUncaught);

  try {
    const agent = createProxyWebSocketAgent('wss://ws-tls-test.example:443/live', {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      connectTimeoutMs: 5_000,
    });
    assert.ok(agent, 'expected proxy WebSocket agent');

    const customAgent = agent as unknown as {
      createConnection: (
        opts: Record<string, unknown>,
        cb: (err: Error | null, socket?: tls.TLSSocket) => void,
      ) => void;
    };

    // 1. Emitting 'error' on tlsSocket before ws binds listeners must not throw uncaughtException
    //    and must destroy the underlying tunneledSocket.
    const tlsSocket1 = await new Promise<tls.TLSSocket>((resolve, reject) => {
      customAgent.createConnection({}, (err, sock) => {
        if (err || !sock) reject(err ?? new Error('missing tlsSocket'));
        else resolve(sock);
      });
    });
    assert.ok(tlsSocket1.listenerCount('error') >= 1, 'tlsSocket must have an error listener attached');
    tlsSocket1.emit('error', new Error('simulated pre-upgrade TLS handshake failure'));
    assert.equal(uncaughtErrors.length, 0, 'pre-upgrade TLS error must not emit uncaughtException');
    assert.equal(
      await waitForCondition(() => tunnelSockets[0]?.destroyed === true),
      true,
      'tunneledSocket must be destroyed when tlsSocket emits error',
    );
    tlsSocket1.destroy();

    // 2. Symmetric cleanup: closing the proxy tunnel socket destroys tlsSocket
    const tlsSocket2 = await new Promise<tls.TLSSocket>((resolve, reject) => {
      customAgent.createConnection({}, (err, sock) => {
        if (err || !sock) reject(err ?? new Error('missing tlsSocket'));
        else resolve(sock);
      });
    });
    tunnelSockets[1]!.destroy();
    assert.equal(
      await waitForCondition(() => tlsSocket2.destroyed),
      true,
      'tlsSocket must be destroyed when tunneledSocket closes',
    );
    assert.equal(uncaughtErrors.length, 0);
    agent.destroy();
  } finally {
    process.off('uncaughtException', onUncaught);
    for (const sock of tunnelSockets) sock.destroy();
    proxyServer.closeAllConnections();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test('Windows WinINET proxy discovery uses async execFile, deduplicates refreshes, never blocks sync resolveProxyUrlForTarget, and uses stale-while-revalidate in proxyFetch', async () => {
  // Confirm zero synchronous execFileSync calls remain in proxy-fetch.ts
  const srcPath = new URL('../src/proxy-fetch.ts', import.meta.url);
  const srcContent = readFileSync(srcPath, 'utf8');
  assert.equal(srcContent.includes('execFileSync'), false, 'proxy-fetch.ts must not use execFileSync');

  const targetServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('wininet-async-ok');
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (targetServer.address() as net.AddressInfo).port;

  let currentNow = 20_000;
  const execCalls: Array<{
    file: string;
    args: readonly string[];
    options: { encoding: 'utf8'; timeout: number; windowsHide: boolean };
    resolve: (err: Error | null, stdout: string) => void;
  }> = [];

  try {
    setWindowsWinInetProxyReaderForTests({
      platform: 'win32',
      now: () => currentNow,
      ttlMs: 5_000,
      execFile: (file, args, options, callback) => {
        execCalls.push({ file, args, options, resolve: callback });
      },
    });

    // 1. Synchronous resolveProxyUrlForTarget on cold cache returns null immediately and deduplicates concurrent refreshes
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/a', {}), null);
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/b', {}), null);
    assert.equal(execCalls.length, 1, 'concurrent cold-cache sync calls must deduplicate to 1 execFile call');
    assert.match(execCalls[0]!.file, /System32\\reg\.exe$/i);
    assert.deepEqual(execCalls[0]!.args, [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ]);
    assert.equal(execCalls[0]!.options.timeout, 1_500);
    assert.equal(execCalls[0]!.options.windowsHide, true);

    // Complete first async reg.exe query
    execCalls[0]!.resolve(
      null,
      '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n',
    );
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/a', {}), 'http://127.0.0.1:7890/');
    assert.equal(execCalls.length, 1);

    // 2. After TTL expires, sync resolveProxyUrlForTarget returns stale snapshot immediately and deduplicates background refresh
    currentNow += 5_000;
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/a', {}), 'http://127.0.0.1:7890/');
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/b', {}), 'http://127.0.0.1:7890/');
    assert.equal(execCalls.length, 2, 'stale refreshes must deduplicate to 1 in-flight execFile');

    execCalls[1]!.resolve(
      null,
      '    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:9999\r\n',
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolveProxyUrlForTarget('https://dl.hi0.dev/a', {}), 'http://127.0.0.1:9999/');

    // 3. Async proxyFetch awaits cold-cache load once (deduplicated) and uses stale-while-revalidate after TTL
    let asyncReads = 0;
    const pendingResolvers: Array<(s: WindowsWinInetProxySettings | null) => void> = [];
    setWindowsWinInetProxyReaderForTests({
      platform: 'win32',
      now: () => currentNow,
      ttlMs: 5_000,
      readSettings: () => {
        asyncReads += 1;
        return new Promise((resolve) => {
          pendingResolvers.push(resolve);
        });
      },
    });

    const seenProxies: string[] = [];
    const baseFetch: typeof fetch = async (input) => {
      seenProxies.push(String(input));
      return new Response('direct-ok', { status: 200 });
    };
    const fetchClient = createProxyAwareFetch({ env: {}, baseFetch });

    // Two concurrent cold-cache fetches await a single cold-cache load
    const p1 = fetchClient(`http://127.0.0.1:${targetPort}/c1`);
    const p2 = fetchClient(`http://127.0.0.1:${targetPort}/c2`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(asyncReads, 1, 'concurrent cold-cache proxyFetch calls must share 1 load');

    pendingResolvers.shift()!({ proxyEnable: false, proxyServer: '', proxyOverride: '' });
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(await r1.text(), 'direct-ok');
    assert.equal(await r2.text(), 'direct-ok');
    assert.equal(seenProxies.length, 2);

    // Expire TTL -> proxyFetch uses stale-while-revalidate and does NOT block waiting for the refresh
    currentNow += 5_000;
    const r3 = await fetchClient(`http://127.0.0.1:${targetPort}/c3`);
    assert.equal(await r3.text(), 'direct-ok');
    assert.equal(asyncReads, 2, 'stale proxyFetch must trigger background refresh');
    assert.equal(pendingResolvers.length, 1, 'background refresh should still be pending while request completed');
    pendingResolvers.shift()!({ proxyEnable: false, proxyServer: '', proxyOverride: '' });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    setWindowsWinInetProxyReaderForTests(null);
    targetServer.closeAllConnections();
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }
});

test('aborting resolveBodyBuffer on ReadableStream, Blob, and FormData produces zero unhandled rejections and leaves no locked streams', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const fetchViaProxy = createProxyAwareFetch({
    env: { HTTP_PROXY: 'http://127.0.0.1:1' },
  });

  try {
    // 1. Stalled ReadableStream whose cancel rejects late
    let rsCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
      },
      cancel() {
        rsCancelled = true;
        return Promise.reject(new Error('late cancel failure'));
      },
    });
    const ctrl1 = new AbortController();
    const timer1 = setTimeout(() => ctrl1.abort(new Error('abort-rs')), 25);
    try {
      await assert.rejects(
        () =>
          fetchViaProxy('http://example.test/upload-rs', {
            method: 'POST',
            body: stalledStream,
            signal: ctrl1.signal,
          }),
        (err: unknown) => err instanceof Error && err.message.includes('abort-rs'),
      );
    } finally {
      clearTimeout(timer1);
    }
    assert.equal(rsCancelled, true);
    assert.equal(stalledStream.locked, false, 'ReadableStream must not remain locked after abort');

    // 2. Blob backed by a stalled stream
    let blobCancelled = false;
    const blobStreamHolder: { current: ReadableStream<Uint8Array<ArrayBuffer>> | null } = {
      current: null,
    };
    class StalledBlob extends Blob {
      override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('blob-chunk') as Uint8Array<ArrayBuffer>);
          },
          cancel() {
            blobCancelled = true;
          },
        });
        blobStreamHolder.current = stream;
        return stream;
      }
    }
    const ctrl2 = new AbortController();
    const timer2 = setTimeout(() => ctrl2.abort(new Error('abort-blob')), 25);
    try {
      await assert.rejects(
        () =>
          fetchViaProxy('http://example.test/upload-blob', {
            method: 'POST',
            body: new StalledBlob(['blob-chunk']),
            signal: ctrl2.signal,
          }),
        (err: unknown) => err instanceof Error && err.message.includes('abort-blob'),
      );
    } finally {
      clearTimeout(timer2);
    }
    assert.equal(blobCancelled, true, 'Blob stream must be cancelled via active reader on abort');
    assert.equal(
      blobStreamHolder.current?.locked,
      false,
      'Blob stream must not remain locked after abort',
    );

    // 3. FormData containing an async streaming File
    let fdCancelled = false;
    const fdStreamHolder: { current: ReadableStream<Uint8Array<ArrayBuffer>> | null } = {
      current: null,
    };
    class StreamingFormFile extends File {
      override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
        const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            controller.enqueue(new TextEncoder().encode('fd-chunk') as Uint8Array<ArrayBuffer>);
          },
          cancel() {
            fdCancelled = true;
          },
        });
        fdStreamHolder.current = stream;
        return stream;
      }
    }
    const form = new FormData();
    form.set('file', new StreamingFormFile(['fd-chunk'], 'part.bin'));
    const ctrl3 = new AbortController();
    const timer3 = setTimeout(() => ctrl3.abort(new Error('abort-fd')), 25);
    try {
      await assert.rejects(
        () =>
          fetchViaProxy('http://example.test/upload-fd', {
            method: 'POST',
            body: form,
            signal: ctrl3.signal,
          }),
        (err: unknown) => err instanceof Error && err.message.includes('abort-fd'),
      );
    } finally {
      clearTimeout(timer3);
    }
    assert.equal(
      await waitForCondition(() => fdCancelled === true, 1_000),
      true,
      'FormData underlying stream must be cancelled on abort',
    );
    assert.equal(
      fdStreamHolder.current?.locked,
      false,
      'FormData underlying stream must not remain locked after abort',
    );

    // Allow microtasks/timers to settle and assert zero unhandled rejections
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(unhandled.length, 0, `expected zero unhandled rejections, got ${unhandled.length}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('NO_PROXY 307 and 308 redirects replay non-stream bodies and throw a deterministic error for consumed ReadableStream or Request bodies', async () => {
  const receivedFinalBodies: Array<{ method: string; body: string }> = [];
  const mockBaseFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const rawBody = init?.body ?? (input instanceof Request ? input.body : null);
    const bodyText = rawBody ? await new Response(rawBody as ConstructorParameters<typeof Response>[0]).text() : '';

    if (url.endsWith('/redirect-307')) {
      return new Response(null, {
        status: 307,
        headers: { Location: 'http://localhost:18080/final' },
      });
    }
    if (url.endsWith('/redirect-308')) {
      return new Response(null, {
        status: 308,
        headers: { Location: 'http://localhost:18080/final' },
      });
    }
    receivedFinalBodies.push({ method, body: bodyText });
    return new Response(`ok:${method}:${bodyText}`, { status: 200 });
  };

  const bypassedFetch = createProxyAwareFetch({
    env: { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost' },
    baseFetch: mockBaseFetch,
  });

  // 1. Replayable string body on 307
  const res307 = await bypassedFetch('http://localhost:18080/redirect-307', {
    method: 'POST',
    body: 'hello-307',
  });
  assert.equal(await res307.text(), 'ok:POST:hello-307');

  // 2. Replayable Blob body on 308
  const res308 = await bypassedFetch('http://localhost:18080/redirect-308', {
    method: 'PUT',
    body: new Blob(['hello-308']),
  });
  assert.equal(await res308.text(), 'ok:PUT:hello-308');
  assert.deepEqual(receivedFinalBodies, [
    { method: 'POST', body: 'hello-307' },
    { method: 'PUT', body: 'hello-308' },
  ]);

  // 3. Consumed ReadableStream on 307 throws deterministic NonReplayableRedirectBodyError
  const stream307 = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('one-shot-307'));
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      bypassedFetch('http://localhost:18080/redirect-307', {
        method: 'POST',
        body: stream307,
      }),
    (err: unknown) =>
      err instanceof TypeError &&
      err.name === 'NonReplayableRedirectBodyError' &&
      (err as { code?: string; statusCode?: number }).code === 'ERR_NON_REPLAYABLE_REDIRECT_BODY' &&
      (err as { statusCode?: number }).statusCode === 307,
  );

  // 4. Consumed ReadableStream on 308 throws deterministic NonReplayableRedirectBodyError
  const stream308 = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('one-shot-308'));
      controller.close();
    },
  });
  await assert.rejects(
    () =>
      bypassedFetch('http://localhost:18080/redirect-308', {
        method: 'POST',
        body: stream308,
      }),
    (err: unknown) =>
      err instanceof TypeError &&
      err.name === 'NonReplayableRedirectBodyError' &&
      (err as { code?: string; statusCode?: number }).code === 'ERR_NON_REPLAYABLE_REDIRECT_BODY' &&
      (err as { statusCode?: number }).statusCode === 308,
  );

  // 5. Consumed Request body on 307 throws deterministic NonReplayableRedirectBodyError
  const req307 = new Request('http://localhost:18080/redirect-307', {
    method: 'POST',
    body: 'req-body-307',
  });
  await assert.rejects(
    () => bypassedFetch(req307),
    (err: unknown) =>
      err instanceof TypeError &&
      err.name === 'NonReplayableRedirectBodyError' &&
      (err as { code?: string; statusCode?: number }).code === 'ERR_NON_REPLAYABLE_REDIRECT_BODY' &&
      (err as { statusCode?: number }).statusCode === 307,
  );
});
