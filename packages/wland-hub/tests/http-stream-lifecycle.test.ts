import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ArtifactAssetManager } from '../src/artifacts/artifact-assets.js';
import { ArtifactDbManager } from '../src/artifacts/artifact-db.js';
import { ArtifactHttpController } from '../src/artifacts/artifact-http.js';
import { ArtifactStore } from '../src/artifacts/artifact-store.js';
import {
  createRequestAbortScope,
  ManagedSseRegistry,
  pipeFileToResponse,
  type RequestAbortScope,
} from '../src/http-stream-lifecycle.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await waitMs(stepMs);
  }
  assert.ok(predicate(), `Condition not met within ${timeoutMs}ms`);
}

function createMockReqRes(overrides?: {
  writeImpl?: (chunk: string) => boolean;
  endImpl?: () => void;
  aborted?: boolean;
  destroyed?: boolean;
  writableEnded?: boolean;
}) {
  const reqEmitter = new EventEmitter();
  const resEmitter = new EventEmitter();
  const written: string[] = [];

  const req = Object.assign(reqEmitter, {
    aborted: overrides?.aborted ?? false,
  }) as unknown as IncomingMessage;

  const res = Object.assign(resEmitter, {
    writableEnded: overrides?.writableEnded ?? false,
    destroyed: overrides?.destroyed ?? false,
    headersSent: false,
    write(chunk: string) {
      if (overrides?.writeImpl) {
        return overrides.writeImpl(chunk);
      }
      written.push(chunk);
      return true;
    },
    end() {
      if (overrides?.endImpl) {
        overrides.endImpl();
      }
      res.writableEnded = true;
      return res;
    },
    destroy() {
      res.destroyed = true;
      resEmitter.emit('close');
      return res;
    },
  }) as unknown as ServerResponse & { writableEnded: boolean; destroyed: boolean };

  return { req, res, reqEmitter, resEmitter, written };
}

test('createRequestAbortScope aborts on client disconnect after POST body is consumed and ignores normal res.end()', async () => {
  let activeScope: RequestAbortScope | null = null;
  let bodyReadDone = false;
  let onAbortCalls = 0;
  const registry = new Set<RequestAbortScope>();

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    bodyReadDone = true;

    if (req.url === '/normal') {
      const scope = createRequestAbortScope(req, res, {
        registry,
        onAbort: () => {
          onAbortCalls += 1;
        },
      });
      assert.equal(registry.size, 1);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      await waitMs(30);
      assert.equal(scope.signal.aborted, false);
      scope.cleanup();
      assert.equal(registry.size, 0);
      return;
    }

    const scope = createRequestAbortScope(req, res, {
      registry,
      reason: new Error('disconnected'),
      onAbort: () => {
        onAbortCalls += 1;
      },
    });
    activeScope = scope;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write('{"chunk":1}\n');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    // 1. Normal completion should NOT abort
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port, path: '/normal', method: 'POST' },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ hello: 'world' }));
    });
    assert.equal(onAbortCalls, 0);
    await waitForCondition(() => registry.size === 0);
    assert.equal(registry.size, 0);

    // 2. Client disconnect AFTER POST body consumption MUST abort
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port, path: '/stream', method: 'POST' },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
      req.end(JSON.stringify({ prompt: 'stream me' }));
    });

    await waitForCondition(() => bodyReadDone && Boolean(activeScope?.signal.aborted));
    assert.equal(activeScope!.signal.aborted, true);
    assert.equal(onAbortCalls, 1);

    // Idempotent cleanup removes from registry
    activeScope!.cleanup();
    activeScope!.cleanup();
    assert.equal(registry.size, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('createRequestAbortScope supports direct onAbort callback, req aborted event, and already-destroyed sockets', () => {
  // Direct callback + req.aborted event
  const mock1 = createMockReqRes();
  let abortCount1 = 0;
  const scope1 = createRequestAbortScope(mock1.req, mock1.res, () => {
    abortCount1 += 1;
  });
  assert.equal(scope1.signal.aborted, false);
  mock1.reqEmitter.emit('aborted');
  mock1.resEmitter.emit('close');
  assert.equal(scope1.signal.aborted, true);
  assert.equal(abortCount1, 1);
  scope1.cleanup();
  assert.equal(mock1.reqEmitter.listenerCount('aborted'), 0);
  assert.equal(mock1.resEmitter.listenerCount('close'), 0);

  // Already-destroyed response aborts immediately
  const mock2 = createMockReqRes({ destroyed: true });
  let abortCount2 = 0;
  const scope2 = createRequestAbortScope(mock2.req, mock2.res, () => {
    abortCount2 += 1;
  });
  assert.equal(scope2.signal.aborted, true);
  assert.equal(abortCount2, 1);
  scope2.cleanup();
});

test('ManagedSseRegistry guards heartbeats against broken sockets, unrefs timers, and invokes closeAll hooks once', async () => {
  const registry = new ManagedSseRegistry();

  // Stream 1: heartbeat write throws -> should NOT throw uncaught error, should self-clean
  let throwOnWrite = false;
  const mock1 = createMockReqRes({
    writeImpl: () => {
      if (throwOnWrite) {
        throw new Error('EPIPE: broken pipe');
      }
      return true;
    },
  });
  let cleanupCount1 = 0;
  const stream1 = registry.register(mock1.req, mock1.res, {
    heartbeatMs: 25,
    onCleanup: () => {
      cleanupCount1 += 1;
    },
  });
  assert.equal(registry.size, 1);
  assert.equal(stream1.write(': connected\n\n'), true);

  throwOnWrite = true;
  await waitForCondition(() => stream1.closed, 1_000, 10);
  assert.equal(cleanupCount1, 1);
  assert.equal(registry.size, 0);
  assert.equal(mock1.reqEmitter.listenerCount('aborted'), 0);
  assert.equal(mock1.resEmitter.listenerCount('close'), 0);

  // Stream 2 & 3: closeAll() runs every teardown hook exactly once and ends responses
  const mock2 = createMockReqRes();
  const mock3 = createMockReqRes();
  let cleanupCount2 = 0;
  let cleanupCount3 = 0;
  const stream2 = registry.register(mock2.req, mock2.res, {
    heartbeatMs: 50,
    onCleanup: () => {
      cleanupCount2 += 1;
    },
  });
  const stream3 = registry.register(mock3.req, mock3.res, {
    heartbeatMs: 50,
    onCleanup: () => {
      cleanupCount3 += 1;
    },
  });
  assert.equal(registry.size, 2);

  registry.closeAll();
  registry.closeAll();
  stream2.cleanup(true);
  stream3.cleanup(true);

  assert.equal(registry.size, 0);
  assert.equal(cleanupCount2, 1);
  assert.equal(cleanupCount3, 1);
  assert.equal(mock2.res.writableEnded, true);
  assert.equal(mock3.res.writableEnded, true);
  assert.equal(stream2.write('data: ignored\n\n'), false);
});

test('ManagedSseRegistry enforces maxBufferedBytes and drainTimeoutMs and supports waitForDrain', async () => {
  const registry = new ManagedSseRegistry();

  // Case 1: writableLength exceeds maxBufferedBytes -> tears down via cleanup(true) and invokes onCleanup
  let buffered = 0;
  const mockHighWater = createMockReqRes({
    writeImpl: (chunk) => {
      buffered += Buffer.byteLength(chunk, 'utf8');
      return false;
    },
  });
  Object.defineProperty(mockHighWater.res, 'writableLength', {
    get: () => buffered,
    configurable: true,
  });

  let cleanupCount1 = 0;
  const s1 = registry.register(mockHighWater.req, mockHighWater.res, {
    maxBufferedBytes: 64,
    drainTimeoutMs: 5_000,
    onCleanup: () => {
      cleanupCount1 += 1;
    },
  });
  assert.equal(s1.write('a'.repeat(32)), true);
  assert.equal(s1.backpressured, true);
  assert.equal(s1.closed, false);

  // Exceeds 64 bytes -> immediate teardown
  assert.equal(s1.write('b'.repeat(48)), false);
  assert.equal(s1.closed, true);
  assert.equal(cleanupCount1, 1);
  assert.equal(mockHighWater.res.writableEnded, true);
  assert.equal(mockHighWater.res.destroyed, true);
  assert.equal(registry.size, 0);

  // Case 2: write returns false, drain fires before timeout -> stream recovers and stays open
  const mockRecover = createMockReqRes({
    writeImpl: () => false,
  });
  let cleanupCount2 = 0;
  const s2 = registry.register(mockRecover.req, mockRecover.res, {
    maxBufferedBytes: 1024,
    drainTimeoutMs: 250,
    onCleanup: () => {
      cleanupCount2 += 1;
    },
  });
  assert.equal(s2.write('chunk-1'), true);
  assert.equal(s2.backpressured, true);
  const drainPromise = s2.waitForDrain();
  mockRecover.resEmitter.emit('drain');
  assert.equal(await drainPromise, true);
  assert.equal(s2.backpressured, false);
  assert.equal(s2.closed, false);
  assert.equal(cleanupCount2, 0);
  s2.cleanup(true);

  // Case 3: write returns false and drain never fires -> drain timeout tears down stream
  const mockTimeout = createMockReqRes({
    writeImpl: () => false,
  });
  let cleanupCount3 = 0;
  const s3 = registry.register(mockTimeout.req, mockTimeout.res, {
    maxBufferedBytes: 1024,
    drainTimeoutMs: 40,
    onCleanup: () => {
      cleanupCount3 += 1;
    },
  });
  assert.equal(s3.write('stalled-chunk'), true);
  const timedOutDrain = s3.waitForDrain();
  await waitForCondition(() => s3.closed, 1_000, 10);
  assert.equal(await timedOutDrain, false);
  assert.equal(cleanupCount3, 1);
  assert.equal(mockTimeout.res.writableEnded, true);
  assert.equal(mockTimeout.res.destroyed, true);
  assert.equal(registry.size, 0);
});

test('pipeFileToResponse serves 200/206/416/HEAD, returns not_found on ENOENT, and destroys res on pipeline error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-pipe-file-'));
  const filePath = join(dir, 'sample.bin');
  const payload = Buffer.from('0123456789abcdef', 'utf8');
  writeFileSync(filePath, payload);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const target = url.pathname === '/missing' ? join(dir, 'missing.bin') : filePath;
    const result = await pipeFileToResponse(target, res, {
      method: req.method,
      headers: { 'Content-Type': 'application/octet-stream' },
      rangeHeader: typeof req.headers.range === 'string' ? req.headers.range : undefined,
    });
    if (!result.ok && result.code === 'not_found') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'not_found' }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  const fetchRaw = (path: string, opts?: { method?: string; headers?: Record<string, string> }) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method: opts?.method ?? 'GET',
            headers: { Connection: 'close', ...(opts?.headers ?? {}) },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      },
    );

  try {
    const full = await fetchRaw('/file');
    assert.equal(full.status, 200);
    assert.equal(full.body.toString('utf8'), '0123456789abcdef');

    const head = await fetchRaw('/file', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-length'], String(payload.byteLength));
    assert.equal(head.body.byteLength, 0);

    const partial = await fetchRaw('/file', { headers: { Range: 'bytes=4-9' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers['content-range'], 'bytes 4-9/16');
    assert.equal(partial.body.toString('utf8'), '456789');

    const suffix = await fetchRaw('/file', { headers: { Range: 'bytes=-4' } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers['content-range'], 'bytes 12-15/16');
    assert.equal(suffix.body.toString('utf8'), 'cdef');

    const invalid = await fetchRaw('/file', { headers: { Range: 'bytes=100-200' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers['content-range'], 'bytes */16');

    const missing = await fetchRaw('/missing');
    assert.equal(missing.status, 404);

    // Direct pipeline error test: pass a mock Writable that errors on write -> res.destroy() called
    let destroyCalled = false;
    const { Writable } = await import('node:stream');
    const failingRes = Object.assign(
      new Writable({
        write(_chunk, _enc, cb) {
          cb(new Error('socket write failed'));
        },
      }),
      {
        headersSent: true,
        writeHead() {
          return this;
        },
      },
    );
    const origDestroy = failingRes.destroy.bind(failingRes);
    failingRes.destroy = ((err?: Error) => {
      destroyCalled = true;
      return origDestroy(err);
    }) as typeof failingRes.destroy;
    failingRes.on('error', () => {
      // swallow expected error
    });

    const pipeRes = await pipeFileToResponse(filePath, failingRes as unknown as ServerResponse);
    assert.equal(pipeRes.ok, true);
    await waitForCondition(() => destroyCalled, 1_000, 10);
    assert.equal(destroyCalled, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ArtifactHttpController tears down POST /_api/sample, GET /_api/events, and GET /_blob/:assetId cleanly on disconnect and shutdown', async () => {
  const wsDir = mkdtempSync(join(tmpdir(), 'hi0-art-lifecycle-'));
  const store = new ArtifactStore({ getSpaceDir: () => wsDir });
  const db = new ArtifactDbManager((artId) => store.getArtifactDir(artId));
  const assets = new ArtifactAssetManager({
    getArtifactDir: (artId) => store.getArtifactDir(artId),
    listArtifactIds: () => store.listAllIds(),
  });

  const pub = await store.publishAsync({
    title: 'Lifecycle Test Artifact',
    html: '<!doctype html><html><body>ok</body></html>',
    capabilities: { db: {}, assets: {}, sample: {} },
  });
  const artifactId = pub.artifact.id;
  const pageToken = store.mintPageToken(artifactId);

  // Track db.subscribe / unsubscribe counts cleanly
  let activeDbSubs = 0;
  const origSubscribe = db.subscribe.bind(db);
  db.subscribe = ((artId: string, fn: () => void) => {
    activeDbSubs += 1;
    const unsub = origSubscribe(artId, fn);
    let called = false;
    return () => {
      if (called) return;
      called = true;
      activeDbSubs -= 1;
      unsub();
    };
  }) as ArtifactDbManager['subscribe'];

  let sampleAborted = false;
  let sampleStartedResolve: (() => void) | null = null;
  const sampleStarted = new Promise<void>((resolve) => {
    sampleStartedResolve = resolve;
  });

  const controller = new ArtifactHttpController({
    store,
    db,
    assets,
    getTheme: () => 'dark',
    getPreviewOrigin: () => 'http://127.0.0.1:0',
    runSample: async (sampleReq) => {
      sampleReq.onDelta('chunk-1');
      sampleStartedResolve?.();
      await new Promise<void>((resolve) => {
        if (sampleReq.signal?.aborted) {
          sampleAborted = true;
          resolve();
          return;
        }
        sampleReq.signal?.addEventListener(
          'abort',
          () => {
            sampleAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      // Attempt to emit a delta after abort; must not throw
      sampleReq.onDelta('chunk-after-abort');
      return { text: 'done', model: 'test-model' };
    },
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (!controller.handleHttp(req, res, url)) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    // 1. Disconnecting POST /_api/sample after body consumption aborts runSample
    const sampleReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: `/a/${artifactId}/_api/sample`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      },
      (res) => {
        res.once('data', () => {
          sampleReq.destroy();
        });
      },
    );
    sampleReq.on('error', () => {
      // Expected on client destroy
    });
    sampleReq.end(JSON.stringify({ t: pageToken, input: 'hello' }));

    await sampleStarted;
    await waitForCondition(() => sampleAborted, 2_000, 15);
    assert.equal(sampleAborted, true);

    // 2. Disconnecting GET /_api/events clears ArtifactDbManager subscription
    let sseConnected = false;
    const sseReq1 = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: `/a/${artifactId}/_api/events?t=${encodeURIComponent(pageToken)}`,
        method: 'GET',
      },
      (res) => {
        res.once('data', (chunk) => {
          if (chunk.toString('utf8').includes(': connected')) {
            sseConnected = true;
          }
        });
      },
    );
    sseReq1.on('error', () => {
      // Expected on client destroy
    });
    sseReq1.end();

    await waitForCondition(() => sseConnected && activeDbSubs === 1);
    sseReq1.destroy();
    await waitForCondition(() => activeDbSubs === 0);
    assert.equal(activeDbSubs, 0);

    // 3. closeAllStreams() ends active GET /_api/events streams and removes DB subscriptions
    let sse2Connected = false;
    let sse2Ended = false;
    const sseReq2 = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: `/a/${artifactId}/_api/events?t=${encodeURIComponent(pageToken)}`,
        method: 'GET',
      },
      (res) => {
        res.on('data', (chunk) => {
          if (chunk.toString('utf8').includes(': connected')) {
            sse2Connected = true;
          }
        });
        res.on('end', () => {
          sse2Ended = true;
        });
      },
    );
    sseReq2.on('error', () => {
      // Ignore
    });
    sseReq2.end();

    await waitForCondition(() => sse2Connected && activeDbSubs === 1);
    controller.closeAllStreams();
    await waitForCondition(() => activeDbSubs === 0 && sse2Ended);
    assert.equal(activeDbSubs, 0);
    assert.equal(sse2Ended, true);

    // 4. GET /_blob/:assetId returns 404 cleanly if backing file was deleted on disk
    const uploaded = assets.upload(artifactId, Buffer.from('hello blob'), 'text/plain');
    const resolvedBlob = assets.resolveBlob(uploaded.id);
    assert.ok(resolvedBlob);
    unlinkSync(resolvedBlob.absPath);

    const blobRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path: `/_blob/${uploaded.id}`,
          method: 'GET',
          headers: { Connection: 'close' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(blobRes.status, 404);
    assert.match(blobRes.body, /Asset not found/);

    // 5. Verify no direct req.on('close') disconnect handlers remain in artifact-http.ts
    const artifactHttpSource = readFileSync(
      join(__dirname, '../src/artifacts/artifact-http.ts'),
      'utf8',
    );
    assert.equal(/req\.on\s*\(\s*['"]close['"]/.test(artifactHttpSource), false);
  } finally {
    controller.closeAllStreams();
    db.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(wsDir, { recursive: true, force: true });
  }
});
