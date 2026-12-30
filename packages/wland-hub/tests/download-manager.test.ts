import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeDownloadProgress,
  computeFileSha256,
  downloadParallelRanges,
  downloadSingleStream,
  downloadVerifiedFile,
  inspectDownloadPartState,
  readChunkMetadata,
  removeFileWithRetry,
  renameFileWithRetry,
  type DownloadProgressMetrics,
} from '../src/download-manager.js';

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeByteResponse(buf: Buffer, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-length': String(buf.byteLength) },
  });
}

test('computeDownloadProgress falls back to expectedSizeBytes and caps percent at 99', () => {
  assert.deepEqual(
    computeDownloadProgress(
      { downloadedBytes: 50, totalBytes: 0, speedBps: 100, etaSec: 1 },
      200,
    ),
    { downloadedBytes: 50, totalBytes: 200, percent: 25, speedBps: 100, etaSec: 1 },
  );

  assert.deepEqual(
    computeDownloadProgress(
      { downloadedBytes: 200, totalBytes: 200, speedBps: 100, etaSec: 0 },
      200,
    ),
    { downloadedBytes: 200, totalBytes: 200, percent: 99, speedBps: 100, etaSec: 0 },
  );

  assert.deepEqual(
    computeDownloadProgress(
      { downloadedBytes: 50, totalBytes: 0, speedBps: 10, etaSec: null },
      0,
    ),
    { downloadedBytes: 50, totalBytes: 0, percent: 0, speedBps: 10, etaSec: null },
  );
});

test('downloadVerifiedFile reuses SHA-256-verified cached file without fetching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-cache-hit-'));
  try {
    const destPath = join(dir, 'cached.bin');
    const payload = Buffer.from('verified-cached-bytes');
    writeFileSync(destPath, payload);

    let fetchCalled = false;
    const verifyingEvents: Array<{ source: string; downloadedBytes: number; totalBytes: number }> =
      [];

    const result = await downloadVerifiedFile({
      urls: ['https://mirror.example/cached.bin'],
      destPath,
      expectedSha256: sha256Hex(payload).toUpperCase(),
      expectedSizeBytes: payload.byteLength,
      fetchFn: async () => {
        fetchCalled = true;
        throw new Error('Should not fetch on valid cache hit');
      },
      onVerifying: (info) => {
        verifyingEvents.push({
          source: info.source,
          downloadedBytes: info.downloadedBytes,
          totalBytes: info.totalBytes,
        });
      },
    });

    assert.equal(fetchCalled, false);
    assert.equal(result.fromCache, true);
    assert.equal(result.sourceUrl, null);
    assert.equal(result.filePath, destPath);
    assert.equal(result.sizeBytes, payload.byteLength);
    assert.deepEqual(verifyingEvents, [
      { source: 'cache', downloadedBytes: payload.byteLength, totalBytes: payload.byteLength },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile evicts corrupt cached file and downloads fresh verified copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-cache-evict-'));
  try {
    const destPath = join(dir, 'nested', 'artifact.bin');
    const goodPayload = Buffer.from('fresh-good-artifact-bytes');
    const corruptPayload = Buffer.from('stale-corrupt-bytes');

    // Pre-populate corrupt cache in nested dir
    const preDir = mkdtempSync(join(tmpdir(), 'hi0-dm-pre-'));
    rmSync(preDir, { recursive: true, force: true });
    const cacheTarget = join(dir, 'artifact.bin');
    writeFileSync(cacheTarget, corruptPayload);

    const fetched: string[] = [];
    const progressEvents: DownloadProgressMetrics[] = [];
    const verifyingSources: string[] = [];

    const result = await downloadVerifiedFile({
      urls: ['https://mirror.example/artifact.bin'],
      destPath: cacheTarget,
      expectedSha256: sha256Hex(goodPayload),
      expectedSizeBytes: goodPayload.byteLength,
      fetchFn: async (input) => {
        fetched.push(String(input));
        return makeByteResponse(goodPayload);
      },
      onProgress: (info) => progressEvents.push(info),
      onVerifying: (info) => verifyingSources.push(info.source),
    });

    assert.equal(result.fromCache, false);
    assert.equal(result.sourceUrl, 'https://mirror.example/artifact.bin');
    assert.deepEqual(fetched, ['https://mirror.example/artifact.bin']);
    assert.deepEqual(verifyingSources, ['cache', 'download']);
    assert.ok(progressEvents.length > 0);
    assert.ok(progressEvents.every((p) => p.percent >= 0 && p.percent <= 99));
    assert.deepEqual(readFileSync(cacheTarget), goodPayload);
    assert.equal(existsSync(`${cacheTarget}.part`), false);
    assert.equal(existsSync(`${cacheTarget}.part.chunks.json`), false);
    assert.equal(existsSync(destPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile deduplicates URLs and falls back from failing/corrupt mirror to upstream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-fallback-'));
  try {
    const destPath = join(dir, 'installer.pkg');
    const goodPayload = Buffer.from('good-upstream-payload');
    const badPayload = Buffer.from('bad-mirror-payload');
    const fetched: string[] = [];
    const selectedSources: string[] = [];

    const result = await downloadVerifiedFile({
      urls: [
        'https://mirror1.example/pkg',
        'https://mirror1.example/pkg',
        '',
        'https://mirror2.example/pkg',
        'https://upstream.example/pkg',
      ],
      destPath,
      expectedSha256: sha256Hex(goodPayload),
      expectedSizeBytes: goodPayload.byteLength,
      fetchFn: async (input) => {
        const url = String(input);
        fetched.push(url);
        if (url.includes('mirror1')) {
          return new Response(null, { status: 503 });
        }
        if (url.includes('mirror2')) {
          return makeByteResponse(badPayload);
        }
        return makeByteResponse(goodPayload);
      },
      onSourceSelected: ({ url }) => selectedSources.push(url),
    });

    assert.equal(result.fromCache, false);
    assert.equal(result.sourceUrl, 'https://upstream.example/pkg');
    assert.deepEqual(selectedSources, [
      'https://mirror1.example/pkg',
      'https://mirror2.example/pkg',
      'https://upstream.example/pkg',
    ]);
    assert.deepEqual(fetched, [
      'https://mirror1.example/pkg',
      'https://mirror2.example/pkg',
      'https://upstream.example/pkg',
    ]);
    assert.deepEqual(readFileSync(destPath), goodPayload);
    assert.equal(existsSync(`${destPath}.part`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile falls back from parallel ranges to single stream and cleans stale artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-parallel-fallback-'));
  try {
    const destPath = join(dir, 'runtime.msi');
    const partPath = `${destPath}.part`;
    const chunksMetaPath = `${partPath}.chunks.json`;
    writeFileSync(partPath, 'stale-part-bytes');
    writeFileSync(chunksMetaPath, '{"stale":true}');

    const payload = Buffer.alloc(2048, 0x42);
    const methods: string[] = [];
    let partExistedAtHead = true;

    const result = await downloadVerifiedFile({
      urls: ['https://mirror.example/runtime.msi'],
      destPath,
      expectedSha256: sha256Hex(payload),
      expectedSizeBytes: payload.byteLength,
      parallel: {
        minParallelBytes: 1024,
        chunkSizeBytes: 512,
        concurrency: 4,
      },
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        methods.push(method);
        if (method === 'HEAD') {
          partExistedAtHead = existsSync(partPath) || existsSync(chunksMetaPath);
          // Server does not advertise Accept-Ranges: bytes -> force single-stream fallback
          return new Response(null, {
            status: 200,
            headers: { 'content-length': String(payload.byteLength) },
          });
        }
        return makeByteResponse(payload);
      },
    });

    assert.equal(partExistedAtHead, false, 'Stale .part and .chunks.json must be cleaned before attempt');
    assert.deepEqual(methods, ['HEAD', 'GET']);
    assert.equal(result.fromCache, false);
    assert.equal(result.sizeBytes, payload.byteLength);
    assert.deepEqual(readFileSync(destPath), payload);
    assert.equal(existsSync(partPath), false);
    assert.equal(existsSync(chunksMetaPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile cleans up partial files on checksum mismatch and falls back totalBytes on empty file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-mismatch-'));
  try {
    const destPath = join(dir, 'empty.pkg');
    const emptyPayload = Buffer.alloc(0);
    const verifyingEvents: Array<{ downloadedBytes: number; totalBytes: number }> = [];

    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://mirror.example/empty.pkg'],
          destPath,
          expectedSha256: 'f'.repeat(64),
          expectedSizeBytes: 4096,
          label: 'Test installer',
          fetchFn: async () => makeByteResponse(emptyPayload),
          onVerifying: ({ downloadedBytes, totalBytes }) => {
            verifyingEvents.push({ downloadedBytes, totalBytes });
          },
        }),
      /Test installer checksum mismatch/i,
    );

    assert.deepEqual(verifyingEvents, [{ downloadedBytes: 0, totalBytes: 4096 }]);
    assert.equal(existsSync(destPath), false);
    assert.equal(existsSync(`${destPath}.part`), false);
    assert.equal(existsSync(`${destPath}.part.chunks.json`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadSingleStream returns inline sha256 on fresh downloads and omits it on HTTP Range resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-inline-sha-'));
  try {
    const payload = Buffer.from('inline-sha256-test-payload-'.repeat(256), 'utf8');
    const expectedSha = sha256Hex(payload);

    // 1. Fresh single-stream download returns inline sha256
    const freshPath = join(dir, 'fresh.tar.gz.part');
    const freshRes = await downloadSingleStream({
      url: 'https://dl.hi0.dev/fresh.tar.gz',
      destPath: freshPath,
      expectedSizeBytes: payload.byteLength,
      resume: true,
      fetchFn: async () => makeByteResponse(payload),
    });
    assert.equal(freshRes.downloadedBytes, payload.byteLength);
    assert.equal(freshRes.sha256, expectedSha);
    assert.equal(Buffer.compare(readFileSync(freshPath), payload), 0);

    // 2. Resumed partial download (HTTP 206) omits inline sha256 so caller falls back to computeFileSha256
    const resumedPath = join(dir, 'resumed.tar.gz.part');
    const splitAt = 1024;
    writeFileSync(resumedPath, payload.subarray(0, splitAt));
    const resumedRes = await downloadSingleStream({
      url: 'https://dl.hi0.dev/resumed.tar.gz',
      destPath: resumedPath,
      expectedSizeBytes: payload.byteLength,
      resume: true,
      fetchFn: async (_input, init) => {
        const range = (init?.headers as Record<string, string>)?.Range;
        assert.equal(range, `bytes=${splitAt}-`);
        const tail = payload.subarray(splitAt);
        return new Response(tail, {
          status: 206,
          headers: {
            'content-length': String(tail.byteLength),
            'content-range': `bytes ${splitAt}-${payload.byteLength - 1}/${payload.byteLength}`,
          },
        });
      },
    });
    assert.equal(resumedRes.downloadedBytes, payload.byteLength);
    assert.equal(resumedRes.sha256, undefined);
    assert.equal(Buffer.compare(readFileSync(resumedPath), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges persists throttled async chunk metadata on failure and resumes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-parallel-async-meta-'));
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7) & 0xff;
    const destPath = join(dir, 'runtime.tar.gz.part');
    let failChunk3 = true;

    const fakeFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
        });
      }
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (failChunk3 && start === 3072) {
        return new Response(null, { status: 500 });
      }
      const slice = payload.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${payload.length}`,
        },
      });
    };

    await assert.rejects(
      () =>
        downloadParallelRanges({
          url: 'https://dl.hi0.dev/runtime.tar.gz',
          destPath,
          fetchFn: fakeFetch,
          expectedSizeBytes: payload.length,
          minParallelBytes: 1024,
          chunkSizeBytes: 1024,
          concurrency: 2,
          maxChunkRetries: 1,
        }),
      /Range HTTP 500/,
    );

    const metaPath = `${destPath}.chunks.json`;
    assert.equal(existsSync(metaPath), true);
    const partialMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      done?: number[];
      completed?: boolean;
    };
    assert.equal(partialMeta.completed, undefined);
    assert.ok(Array.isArray(partialMeta.done) && partialMeta.done.length >= 1);

    // Resume with chunk 3 healthy -> finishes and marks completed: true (omits inline sha256 on resume)
    failChunk3 = false;
    const res = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/runtime.tar.gz',
      destPath,
      fetchFn: fakeFetch,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
      maxChunkRetries: 1,
    });
    assert.equal(res.completed, true);
    assert.equal(res.downloadedBytes, payload.length);
    assert.equal(res.sha256, undefined);
    const finalMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      done?: number[];
      completed?: boolean;
    };
    assert.equal(finalMeta.completed, true);
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadSingleStream waits for write stream close before running failure cleanup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-stream-close-'));
  try {
    const destPath = join(dir, 'failing.bin.part');
    const realCreateWriteStream = fs.createWriteStream.bind(fs);
    const realRm = fsPromises.rm.bind(fsPromises);

    const captured: { stream: fs.WriteStream | null } = { stream: null };
    let streamClosedBeforeRm: boolean | null = null;
    const events: string[] = [];

    t.mock.method(fs, 'createWriteStream', (...args: Parameters<typeof fs.createWriteStream>) => {
      const ws = realCreateWriteStream(...args);
      captured.stream = ws;
      ws.once('close', () => {
        events.push('stream:close');
      });
      return ws;
    });

    t.mock.method(fsPromises, 'rm', async (targetPath: Parameters<typeof fsPromises.rm>[0], opts?: Parameters<typeof fsPromises.rm>[1]) => {
      if (String(targetPath) === destPath) {
        events.push('rm:called');
        streamClosedBeforeRm = captured.stream?.closed ?? false;
      }
      return realRm(targetPath, opts);
    });

    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('partial-chunk')));
        setTimeout(() => {
          controller.error(new Error('mid-stream reset'));
        }, 15);
      },
    });

    await assert.rejects(
      () =>
        downloadSingleStream({
          url: 'https://mirror.example/failing.bin',
          destPath,
          fetchFn: async () =>
            new Response(failingStream, {
              status: 200,
              headers: { 'content-length': '1024' },
            }),
        }),
      /mid-stream reset/,
    );

    assert.equal(captured.stream?.closed, true, 'WriteStream must be closed before downloadSingleStream rejects');
    assert.equal(streamClosedBeforeRm, true, 'WriteStream must close before cleanup rm runs');
    assert.deepEqual(events, ['stream:close', 'rm:called']);
    assert.equal(existsSync(destPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile tolerates EBUSY during .part cleanup and succeeds on mirror failover', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-ebusy-failover-'));
  try {
    const destPath = join(dir, 'wsl.msi');
    const partPath = `${destPath}.part`;
    const goodPayload = Buffer.from('verified-wsl-msi-upstream-payload');
    const realRm = fsPromises.rm.bind(fsPromises);

    let ebusyCount = 0;
    let mirror1Failed = false;
    t.mock.method(fsPromises, 'rm', async (targetPath: Parameters<typeof fsPromises.rm>[0], opts?: Parameters<typeof fsPromises.rm>[1]) => {
      if (mirror1Failed && String(targetPath) === partPath && ebusyCount < 10) {
        ebusyCount += 1;
        const err = Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${partPath}'`), {
          code: 'EBUSY',
        });
        throw err;
      }
      return realRm(targetPath, opts);
    });

    const fetched: string[] = [];
    const result = await downloadVerifiedFile({
      urls: ['https://mirror.example/wsl.msi', 'https://upstream.example/wsl.msi'],
      destPath,
      expectedSha256: sha256Hex(goodPayload),
      expectedSizeBytes: goodPayload.byteLength,
      fetchFn: async (input) => {
        const url = String(input);
        fetched.push(url);
        if (url.includes('mirror.example')) {
          const brokenStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(Buffer.from('corrupt-partial')));
              setTimeout(() => {
                mirror1Failed = true;
                controller.error(new Error('mirror connection dropped'));
              }, 10);
            },
          });
          return new Response(brokenStream, {
            status: 200,
            headers: { 'content-length': String(goodPayload.byteLength) },
          });
        }
        return makeByteResponse(goodPayload);
      },
    });

    assert.ok(ebusyCount >= 5, `Expected cleanup retries on EBUSY, saw ${ebusyCount}`);
    assert.deepEqual(fetched, [
      'https://mirror.example/wsl.msi',
      'https://upstream.example/wsl.msi',
    ]);
    assert.equal(result.fromCache, false);
    assert.equal(result.sourceUrl, 'https://upstream.example/wsl.msi');
    assert.equal(Buffer.compare(readFileSync(destPath), goodPayload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges rejects on external abort between chunks without marking completed and resumes cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-parallel-abort-'));
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 13 + 3) & 0xff;
    const destPath = join(dir, 'rootfs.tar.gz.part');
    const metaPath = `${destPath}.chunks.json`;
    const abortController = new AbortController();
    const fetchedRangesFirstRun: string[] = [];
    const fetchedRangesRetry: string[] = [];

    const makeRangeFetch = (log: string[], abortAfterFirstChunk: boolean): typeof fetch => async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
        });
      }
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      log.push(range);
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (abortAfterFirstChunk && start > 0) {
        // Chunk 0 has already flushed to disk and persisted metaPath; abort deterministically before chunk 1.
        abortController.abort(new Error('User cancelled download'));
        throw abortController.signal.reason;
      }
      const slice = payload.subarray(start, end + 1);

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(slice));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 206,
        headers: {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${payload.length}`,
        },
      });
    };

    await assert.rejects(
      () =>
        downloadParallelRanges({
          url: 'https://dl.hi0.dev/rootfs.tar.gz',
          destPath,
          signal: abortController.signal,
          fetchFn: makeRangeFetch(fetchedRangesFirstRun, true),
          expectedSizeBytes: payload.length,
          minParallelBytes: 1024,
          chunkSizeBytes: 1024,
          concurrency: 1,
          maxChunkRetries: 1,
        }),
      /User cancelled download|Download aborted/i,
    );

    assert.equal(existsSync(metaPath), true);
    const abortedMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      done?: number[];
      completed?: boolean;
    };
    assert.equal(abortedMeta.completed, undefined, 'Aborted download must not write completed: true');
    assert.ok(Array.isArray(abortedMeta.done) && abortedMeta.done.includes(0));
    assert.ok(abortedMeta.done.length < 4, 'Not all chunks should be marked done after abort');

    // Retry should fetch only missing chunks and produce exact target payload (omits inline sha256 on resume)
    const res = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/rootfs.tar.gz',
      destPath,
      fetchFn: makeRangeFetch(fetchedRangesRetry, false),
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
      maxChunkRetries: 1,
    });
    assert.equal(res.completed, true);
    assert.equal(res.downloadedBytes, payload.length);
    assert.equal(res.sha256, undefined);
    assert.equal(
      fetchedRangesRetry.includes('bytes=0-1023'),
      false,
      'Retry should skip chunk 0 that was already completed before abort',
    );
    assert.ok(fetchedRangesRetry.length >= 1, 'Retry must fetch remaining missing chunks');

    const finalMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      done?: number[];
      completed?: boolean;
    };
    assert.equal(finalMeta.completed, true);
    assert.equal(finalMeta.done?.length, 4);
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt .chunks.json with completed: true and incomplete done list does not skip missing chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-corrupt-chunks-meta-'));
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 5) & 0xff;

    // 1. downloadParallelRanges ignores completed: true when done is incomplete and fetches missing chunks
    const parallelDest = join(dir, 'parallel.bin.part');
    const partialFile = Buffer.alloc(payload.length, 0);
    payload.subarray(0, 1024).copy(partialFile, 0);
    writeFileSync(parallelDest, partialFile);
    writeFileSync(
      `${parallelDest}.chunks.json`,
      JSON.stringify({
        url: 'https://dl.hi0.dev/parallel.bin',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0],
        completed: true,
      }),
    );

    const parallelFetchedRanges: string[] = [];
    const res = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/parallel.bin',
      destPath: parallelDest,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        parallelFetchedRanges.push(range);
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
    });

    assert.equal(res.completed, true);
    assert.equal(res.downloadedBytes, payload.length);
    assert.equal(res.sha256, undefined);
    assert.deepEqual(
      parallelFetchedRanges.sort(),
      ['bytes=1024-2047', 'bytes=2048-3071', 'bytes=3072-4095'],
      'downloadParallelRanges must fetch all chunks missing from done',
    );
    assert.equal(Buffer.compare(readFileSync(parallelDest), payload), 0);

    // 2. downloadSingleStream(resume: true) rejects corrupt completed: true metadata with incomplete done
    const singleDest = join(dir, 'single.bin.part');
    writeFileSync(singleDest, Buffer.alloc(payload.length, 0));
    writeFileSync(
      `${singleDest}.chunks.json`,
      JSON.stringify({
        url: 'https://dl.hi0.dev/single.bin',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0, 1],
        completed: true,
      }),
    );

    let singleFetchCount = 0;
    const singleRes = await downloadSingleStream({
      url: 'https://dl.hi0.dev/single.bin',
      destPath: singleDest,
      expectedSizeBytes: payload.length,
      resume: true,
      fetchFn: async () => {
        singleFetchCount += 1;
        return makeByteResponse(payload);
      },
    });

    assert.equal(singleFetchCount, 1, 'downloadSingleStream must re-download when completed metadata has incomplete done');
    assert.equal(singleRes.downloadedBytes, payload.length);
    assert.equal(Buffer.compare(readFileSync(singleDest), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges, downloadSingleStream, and downloadVerifiedFile reject 302 redirects to loopback probe server with zero probe hits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-ssrf-probe-'));
  const probeHits: string[] = [];

  const probeServer = createServer((req, res) => {
    probeHits.push(`${req.method ?? 'GET'} ${req.url ?? '/'}`);
    res.writeHead(200, { 'Content-Length': '64', 'Accept-Ranges': 'bytes' });
    res.end(Buffer.alloc(64, 0x41));
  });
  await new Promise<void>((resolve) => probeServer.listen(0, '127.0.0.1', () => resolve()));
  const probeAddr = probeServer.address();
  const probePort = typeof probeAddr === 'object' && probeAddr ? probeAddr.port : 0;

  const originServer = createServer((_req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${probePort}/internal-probe-canary` });
    res.end();
  });
  await new Promise<void>((resolve) => originServer.listen(0, '127.0.0.1', () => resolve()));
  const originAddr = originServer.address();
  const originPort = typeof originAddr === 'object' && originAddr ? originAddr.port : 0;

  try {
    const originUrl = `http://127.0.0.1:${originPort}/runtime-image.tar`;

    await assert.rejects(
      () =>
        downloadParallelRanges({
          url: originUrl,
          destPath: join(dir, 'parallel.tar'),
          expectedSizeBytes: 64,
          minParallelBytes: 16,
          chunkSizeBytes: 32,
          concurrency: 2,
          maxChunkRetries: 1,
        }),
      /disallowed host/i,
    );

    await assert.rejects(
      () =>
        downloadSingleStream({
          url: originUrl,
          destPath: join(dir, 'single.tar'),
          expectedSizeBytes: 64,
          resume: true,
        }),
      /disallowed host/i,
    );

    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: [originUrl],
          destPath: join(dir, 'verified.tar'),
          expectedSha256: '0'.repeat(64),
          expectedSizeBytes: 64,
          parallel: {
            minParallelBytes: 16,
            chunkSizeBytes: 32,
            concurrency: 2,
            maxChunkRetries: 1,
          },
        }),
      /disallowed host/i,
    );

    assert.equal(probeHits.length, 0, `Expected 0 requests to loopback probe server, saw: ${probeHits.join(', ')}`);
  } finally {
    await new Promise<void>((resolve) => originServer.close(() => resolve()));
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download manager default redirect policy blocks http, loopback, private, link-local, and IPv6-mapped targets while allowing HTTPS CDN redirects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-redirect-policy-'));
  try {
    const disallowedTargets = [
      'http://dl.hi0.dev/insecure.bin',
      'https://127.0.0.1/loopback',
      'https://10.0.0.5/private',
      'https://172.16.0.1/private',
      'https://192.168.1.1/private',
      'https://169.254.169.254/latest/meta-data/',
      'https://168.63.129.16/azure-wireserver',
      'https://192.0.2.1/test-net-1',
      'https://198.51.100.1/test-net-2',
      'https://203.0.113.1/test-net-3',
      'https://[::1]/loopback6',
      'https://[::ffff:127.0.0.1]/mapped-loopback',
      'https://[::ffff:8.8.8.8]/mapped-public',
      'https://[64:ff9b::1]/nat64-well-known',
      'https://[64:ff9b:1::1]/nat64-local',
      'https://[100::1]/discard-only',
      'https://[2001::1]/teredo',
      'https://[2002:7f00:1::1]/6to4',
      'https://localhost/local',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://router.lan/firmware.bin',
      'https://nas.home/archive.tar',
      'https://artifacts.corp/release.tar',
      'https://files.intranet/release.tar',
    ];

    for (const target of disallowedTargets) {
      const requested: string[] = [];
      await assert.rejects(
        () =>
          downloadSingleStream({
            url: 'https://dl.hi0.dev/start.bin',
            destPath: join(dir, 'blocked.bin'),
            fetchFn: async (input, init) => {
              assert.equal(init?.redirect, 'manual');
              const url = String(input);
              requested.push(url);
              if (url === 'https://dl.hi0.dev/start.bin') {
                return new Response(null, { status: 302, headers: { location: target } });
              }
              throw new Error(`Should never fetch disallowed redirect target ${url}`);
            },
          }),
        /disallowed host/i,
        `Expected default policy to reject redirect target ${target}`,
      );
      assert.deepEqual(requested, ['https://dl.hi0.dev/start.bin']);
    }

    // Legitimate HTTPS redirect in parallel mode (HEAD + Range GET chunks)
    const payload = Buffer.alloc(128);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    const cdnUrl = 'https://objects.githubusercontent.com/assets/runtime.tar';
    const parallelRequested: string[] = [];

    const parallelRes = await downloadParallelRanges({
      url: 'https://github.com/Rowtion/hi0-computer/releases/download/v1.0.0/runtime.tar',
      destPath: join(dir, 'cdn-parallel.tar'),
      expectedSizeBytes: payload.length,
      minParallelBytes: 32,
      chunkSizeBytes: 64,
      concurrency: 2,
      maxChunkRetries: 1,
      validateRedirectUrl: (nextUrl) => new URL(nextUrl).hostname === 'objects.githubusercontent.com',
      fetchFn: async (input, init) => {
        assert.equal(init?.redirect, 'manual');
        const url = String(input);
        parallelRequested.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
        if (url.startsWith('https://github.com/')) {
          return new Response(null, { status: 302, headers: { location: cdnUrl } });
        }
        assert.equal(url, cdnUrl);
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
    });

    assert.equal(parallelRes.completed, true);
    assert.equal(parallelRes.downloadedBytes, payload.length);
    assert.equal(parallelRes.sha256, sha256Hex(payload));
    assert.equal(Buffer.compare(readFileSync(join(dir, 'cdn-parallel.tar')), payload), 0);
    assert.ok(parallelRequested.some((entry) => entry === `HEAD ${cdnUrl}`));
    assert.ok(parallelRequested.some((entry) => entry === `GET ${cdnUrl}`));

    // Disallowed redirect on a Range GET chunk fails fast without retrying maxChunkRetries times
    let chunkGetCount = 0;
    await assert.rejects(
      () =>
        downloadParallelRanges({
          url: 'https://dl.hi0.dev/chunk-redirect.tar',
          destPath: join(dir, 'chunk-failfast.tar'),
          expectedSizeBytes: payload.length,
          minParallelBytes: 32,
          chunkSizeBytes: 64,
          concurrency: 1,
          maxChunkRetries: 4,
          validateRedirectUrl: (nextUrl) => new URL(nextUrl).hostname === 'dl.hi0.dev',
          fetchFn: async (_input, init) => {
            const method = (init?.method ?? 'GET').toUpperCase();
            if (method === 'HEAD') {
              return new Response(null, {
                status: 200,
                headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
              });
            }
            chunkGetCount += 1;
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example/hijack.tar' },
            });
          },
        }),
      /disallowed host: evil\.example/i,
    );
    assert.equal(chunkGetCount, 1, 'Disallowed redirect on chunk GET must fail fast without retrying');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges computes inline SHA-256 across out-of-order chunks, retries, and buffer-cap spillover, and omits sha256 on resume', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-parallel-inline-sha-'));
  try {
    // 6 full 1024-byte chunks + 1 trailing 333-byte chunk = 6477 bytes
    const payload = Buffer.alloc(6 * 1024 + 333);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = (i * 31 + 13) & 0xff;
    }
    const expectedSha = sha256Hex(payload);
    const destPath = join(dir, 'archive.tar.gz.part');

    let chunk2Attempts = 0;
    const completionOrder: number[] = [];

    const res = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/archive.tar.gz',
      destPath,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 4,
      maxChunkRetries: 3,
      // Only 2 chunks fit in memory (2048 B), forcing later out-of-order chunks to spill to fh.read
      maxInlineHashBufferBytes: 2048,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const chunkIdx = Math.floor(start / 1024);

        // Delay chunk 0 so chunks 1..5 complete out of order and exceed the 2-chunk buffer cap
        if (chunkIdx === 0) {
          await new Promise((r) => setTimeout(r, 80));
        } else if (chunkIdx === 1) {
          await new Promise((r) => setTimeout(r, 20));
        }

        // Fail chunk 2 on first attempt with a truncated body to verify retry safety
        if (chunkIdx === 2) {
          chunk2Attempts += 1;
          if (chunk2Attempts === 1) {
            const truncated = payload.subarray(start, start + 128);
            return new Response(truncated, {
              status: 206,
              headers: {
                'content-length': String(truncated.length),
                'content-range': `bytes ${start}-${end}/${payload.length}`,
              },
            });
          }
        }

        completionOrder.push(chunkIdx);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
    });

    assert.equal(res.completed, true);
    assert.equal(res.downloadedBytes, payload.length);
    assert.equal(res.sha256, expectedSha);
    assert.equal(chunk2Attempts, 2, 'Chunk 2 should have retried after truncated response');
    assert.notEqual(completionOrder[0], 0, 'Chunk 0 should have completed after later chunks');
    assert.equal(Buffer.compare(readFileSync(destPath), payload), 0);

    // Resumed download with existing partial file + .chunks.json must omit inline sha256
    const resumedPath = join(dir, 'resumed.tar.gz.part');
    const partial = Buffer.alloc(payload.length, 0);
    payload.subarray(0, 1024).copy(partial, 0);
    writeFileSync(resumedPath, partial);
    writeFileSync(
      `${resumedPath}.chunks.json`,
      JSON.stringify({
        url: 'https://dl.hi0.dev/archive.tar.gz',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0],
      }),
    );
    const resumedRes = await downloadParallelRanges({
      url: 'https://dl.hi0.dev/archive.tar.gz',
      destPath: resumedPath,
      expectedSizeBytes: payload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 3,
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(payload.length) },
          });
        }
        const range = (init?.headers as Record<string, string>)?.Range ?? '';
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = payload.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${payload.length}`,
          },
        });
      },
    });
    assert.equal(resumedRes.completed, true);
    assert.equal(resumedRes.downloadedBytes, payload.length);
    assert.equal(resumedRes.sha256, undefined);
    assert.equal(Buffer.compare(readFileSync(resumedPath), payload), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile skips computeFileSha256 on fresh parallel downloads and rejects tampered bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-verified-parallel-'));
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 19 + 3) & 0xff;
    const expectedSha = sha256Hex(payload);

    const readStreamCalls: Array<{ path: string; highWaterMark?: number }> = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    t.mock.method(fs, 'createReadStream', (p: Parameters<typeof fs.createReadStream>[0], opts?: Parameters<typeof fs.createReadStream>[1]) => {
      const hwm = typeof opts === 'object' && opts !== null ? opts.highWaterMark : undefined;
      readStreamCalls.push({ path: String(p), highWaterMark: hwm });
      return realCreateReadStream(p, opts);
    });

    const makeRangeFetch = (data: Buffer): typeof fetch => async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'accept-ranges': 'bytes', 'content-length': String(data.length) },
        });
      }
      const range = (init?.headers as Record<string, string>)?.Range ?? '';
      const m = range.match(/^bytes=(\d+)-(\d+)$/);
      assert.ok(m);
      const start = Number(m[1]);
      const end = Number(m[2]);
      const slice = data.subarray(start, end + 1);
      return new Response(new Uint8Array(slice), {
        status: 206,
        headers: {
          'content-length': String(slice.length),
          'content-range': `bytes ${start}-${end}/${data.length}`,
        },
      });
    };

    const destPath = join(dir, 'verified.pkg');
    const result = await downloadVerifiedFile({
      urls: ['https://dl.hi0.dev/verified.pkg'],
      destPath,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.length,
      fetchFn: makeRangeFetch(payload),
      parallel: { minParallelBytes: 1024, chunkSizeBytes: 1024, concurrency: 2 },
    });

    assert.equal(result.fromCache, false);
    assert.equal(result.sha256, expectedSha);
    assert.equal(result.sizeBytes, payload.length);
    assert.equal(
      readStreamCalls.length,
      0,
      'Fresh parallel downloadVerifiedFile must skip computeFileSha256 disk re-read',
    );

    // Tampered parallel payload must still be rejected before promoting .part
    const tampered = Buffer.from(payload);
    tampered[500] ^= 0xff;
    const tamperedDest = join(dir, 'tampered.pkg');
    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://dl.hi0.dev/tampered.pkg'],
          destPath: tamperedDest,
          expectedSha256: expectedSha,
          expectedSizeBytes: tampered.length,
          fetchFn: makeRangeFetch(tampered),
          parallel: { minParallelBytes: 1024, chunkSizeBytes: 1024, concurrency: 2 },
        }),
      /checksum mismatch/i,
    );
    assert.equal(existsSync(tamperedDest), false);
    assert.equal(existsSync(`${tamperedDest}.part`), false);

    // Disk-bound computeFileSha256 uses 1 MB highWaterMark
    const diskSha = await computeFileSha256(destPath);
    assert.equal(diskSha, expectedSha);
    assert.equal(readStreamCalls.length, 1);
    assert.equal(readStreamCalls[0]?.highWaterMark, 1024 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renameFileWithRetry retries EBUSY, EPERM, and EACCES and succeeds when lock clears', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-rename-retry-'));
  try {
    const srcPath = join(dir, 'installer.msi.part');
    const destPath = join(dir, 'installer.msi');
    const payload = Buffer.from('verified-installer-payload');
    writeFileSync(srcPath, payload);

    const realRename = fsPromises.rename.bind(fsPromises);
    const transientCodes = ['EBUSY', 'EPERM', 'EACCES'] as const;
    let attempts = 0;
    t.mock.method(fsPromises, 'rename', async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
      attempts += 1;
      const errCode = transientCodes[attempts - 1];
      if (errCode) {
        const err = new Error(`simulated ${errCode}`) as NodeJS.ErrnoException;
        err.code = errCode;
        throw err;
      }
      return realRename(oldPath, newPath);
    });

    await renameFileWithRetry(srcPath, destPath, [5, 10, 20, 40]);

    assert.equal(attempts, 4);
    assert.equal(existsSync(srcPath), false);
    assert.deepEqual(readFileSync(destPath), payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renameFileWithRetry exhausts bounded retries on persistent lock error and rethrows non-retryable errors immediately', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-rename-exhaust-'));
  try {
    const srcPath = join(dir, 'locked.part');
    const destPath = join(dir, 'locked.bin');
    writeFileSync(srcPath, 'locked-bytes');

    // 1. Default retry schedule exhausts after 1 initial attempt + 6 backoff retries = 7 attempts
    let ebusyAttempts = 0;
    const ebusyMock = t.mock.method(fsPromises, 'rename', async () => {
      ebusyAttempts += 1;
      const err = new Error('simulated persistent EBUSY') as NodeJS.ErrnoException;
      err.code = 'EBUSY';
      throw err;
    });

    await assert.rejects(
      () => renameFileWithRetry(srcPath, destPath),
      (err: NodeJS.ErrnoException) => err.code === 'EBUSY',
    );
    assert.equal(ebusyAttempts, 7);
    assert.equal(existsSync(srcPath), true);
    ebusyMock.mock.restore();

    // 2. Non-retryable errors (ENOENT, EXDEV) must rethrow immediately on attempt 1
    for (const nonRetryableCode of ['ENOENT', 'EXDEV'] as const) {
      let attempts = 0;
      const mock = t.mock.method(fsPromises, 'rename', async () => {
        attempts += 1;
        const err = new Error(`simulated ${nonRetryableCode}`) as NodeJS.ErrnoException;
        err.code = nonRetryableCode;
        throw err;
      });

      await assert.rejects(
        () => renameFileWithRetry(srcPath, destPath),
        (err: NodeJS.ErrnoException) => err.code === nonRetryableCode,
      );
      assert.equal(attempts, 1, `${nonRetryableCode} must not retry`);
      mock.mock.restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('removeFileWithRetry retries EACCES alongside EBUSY and EPERM', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-rm-retry-'));
  try {
    const targetPath = join(dir, 'chunks.json');
    writeFileSync(targetPath, '{}');

    const realRm = fsPromises.rm.bind(fsPromises);
    const transientCodes = ['EACCES', 'EBUSY', 'EPERM'] as const;
    let attempts = 0;
    t.mock.method(fsPromises, 'rm', async (p: fs.PathLike, opts?: fs.RmOptions) => {
      attempts += 1;
      const errCode = transientCodes[attempts - 1];
      if (errCode) {
        const err = new Error(`simulated ${errCode}`) as NodeJS.ErrnoException;
        err.code = errCode;
        throw err;
      }
      return realRm(p, opts);
    });

    await removeFileWithRetry(targetPath);

    assert.equal(attempts, 4);
    assert.equal(existsSync(targetPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile retries transient lock errors on rename and preserves verified .part on exhaustion', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-part-preserve-'));
  try {
    const payload = Buffer.from('verified-250mb-simulator-payload');
    const expectedSha = sha256Hex(payload);
    const realRename = fsPromises.rename.bind(fsPromises);

    // 1. Transient EBUSY + EACCES on rename succeeds automatically
    const transientDest = join(dir, 'transient.msi');
    let transientRenameAttempts = 0;
    const transientMock = t.mock.method(
      fsPromises,
      'rename',
      async (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        transientRenameAttempts += 1;
        if (transientRenameAttempts === 1) {
          const err = new Error('transient EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        if (transientRenameAttempts === 2) {
          const err = new Error('transient EACCES') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return realRename(oldPath, newPath);
      },
    );

    const okResult = await downloadVerifiedFile({
      urls: ['https://mirror1.example/transient.msi'],
      destPath: transientDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async () => makeByteResponse(payload),
    });
    transientMock.mock.restore();

    assert.equal(okResult.filePath, transientDest);
    assert.equal(transientRenameAttempts, 3);
    assert.deepEqual(readFileSync(transientDest), payload);
    assert.equal(existsSync(`${transientDest}.part`), false);

    // 2. Persistent EPERM after checksum verification preserves verified .part and stops candidate failover
    const lockedDest = join(dir, 'locked.msi');
    const lockedPart = `${lockedDest}.part`;
    const fetchedUrls: string[] = [];
    const persistentMock = t.mock.method(fsPromises, 'rename', async () => {
      const err = new Error('persistent EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });

    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://mirror1.example/locked.msi', 'https://mirror2.example/locked.msi'],
          destPath: lockedDest,
          expectedSha256: expectedSha,
          expectedSizeBytes: payload.byteLength,
          fetchFn: async (input) => {
            fetchedUrls.push(String(input));
            return makeByteResponse(payload);
          },
        }),
      (err: NodeJS.ErrnoException) => err.code === 'EPERM',
    );
    persistentMock.mock.restore();

    assert.deepEqual(
      fetchedUrls,
      ['https://mirror1.example/locked.msi'],
      'Must not fail over to another mirror and re-download when verified .part hits a local lock',
    );
    assert.equal(existsSync(lockedDest), false);
    assert.equal(existsSync(lockedPart), true, 'Verified .part file must be preserved on lock error');
    assert.deepEqual(readFileSync(lockedPart), payload);

    // 2a. Repeated EPERM lock on retry still preserves .part without hitting the network
    const lockedChunksMeta = `${lockedPart}.chunks.json`;
    writeFileSync(lockedChunksMeta, JSON.stringify({ completed: true, totalBytes: payload.byteLength }));
    const repeatedLockFetches: string[] = [];
    const repeatedLockMock = t.mock.method(fsPromises, 'rename', async () => {
      const err = new Error('repeated EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });

    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://mirror1.example/locked.msi', 'https://mirror2.example/locked.msi'],
          destPath: lockedDest,
          expectedSha256: expectedSha,
          expectedSizeBytes: payload.byteLength,
          fetchFn: async (input) => {
            repeatedLockFetches.push(String(input));
            return makeByteResponse(payload);
          },
        }),
      (err: NodeJS.ErrnoException) => err.code === 'EPERM',
    );
    repeatedLockMock.mock.restore();

    assert.deepEqual(repeatedLockFetches, [], 'Repeated lock on retry must not hit network mirrors');
    assert.equal(existsSync(lockedDest), false);
    assert.equal(existsSync(lockedPart), true, 'Verified .part must remain preserved on repeated EPERM');
    assert.deepEqual(readFileSync(lockedPart), payload);

    // 2b. Once lock clears, retry verifies and promotes preserved .part with zero network traffic and removes chunks metadata
    const promotedFetches: string[] = [];
    const verifyingEvents: Array<{
      source: 'cache' | 'download';
      filePath: string;
      downloadedBytes: number;
      totalBytes: number;
    }> = [];
    const promotedResult = await downloadVerifiedFile({
      urls: ['https://mirror1.example/locked.msi', 'https://mirror2.example/locked.msi'],
      destPath: lockedDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        promotedFetches.push(String(input));
        return makeByteResponse(payload);
      },
      onVerifying: (info) => {
        verifyingEvents.push(info);
      },
    });

    assert.deepEqual(promotedFetches, [], 'Valid preserved .part must be promoted with zero network fetches');
    assert.deepEqual(promotedResult, {
      filePath: lockedDest,
      fromCache: true,
      sourceUrl: null,
      sizeBytes: payload.byteLength,
      sha256: expectedSha,
    });
    assert.deepEqual(verifyingEvents, [
      {
        source: 'cache',
        filePath: lockedPart,
        downloadedBytes: payload.byteLength,
        totalBytes: payload.byteLength,
      },
    ]);
    assert.equal(existsSync(lockedDest), true);
    assert.deepEqual(readFileSync(lockedDest), payload);
    assert.equal(existsSync(lockedPart), false, 'Promoted .part file should be renamed away');
    assert.equal(existsSync(lockedChunksMeta), false, 'Leftover .part.chunks.json must be removed on promotion');

    // 3. Checksum mismatch still deletes the unverified .part file
    const corruptDest = join(dir, 'corrupt.msi');
    const corruptPayload = Buffer.from('corrupt-bytes');
    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://mirror1.example/corrupt.msi'],
          destPath: corruptDest,
          expectedSha256: expectedSha,
          expectedSizeBytes: corruptPayload.byteLength,
          fetchFn: async () => makeByteResponse(corruptPayload),
        }),
      /checksum mismatch/i,
    );
    assert.equal(existsSync(corruptDest), false);
    assert.equal(existsSync(`${corruptDest}.part`), false, 'Unverified .part file must be deleted on checksum mismatch');

    // 4. Pre-existing corrupt .part falls back to fresh download and cleans up stale metadata
    const stalePartDest = join(dir, 'stale-part.msi');
    const stalePartPath = `${stalePartDest}.part`;
    const staleChunksMeta = `${stalePartPath}.chunks.json`;
    writeFileSync(stalePartPath, Buffer.from('stale-corrupt-partial-bytes'));
    writeFileSync(staleChunksMeta, JSON.stringify({ completed: false }));
    const fallbackFetches: string[] = [];

    const fallbackResult = await downloadVerifiedFile({
      urls: ['https://mirror1.example/stale-part.msi'],
      destPath: stalePartDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        fallbackFetches.push(String(input));
        return makeByteResponse(payload);
      },
    });

    assert.deepEqual(fallbackFetches, ['https://mirror1.example/stale-part.msi']);
    assert.equal(fallbackResult.fromCache, false);
    assert.equal(fallbackResult.sourceUrl, 'https://mirror1.example/stale-part.msi');
    assert.deepEqual(readFileSync(stalePartDest), payload);
    assert.equal(existsSync(stalePartPath), false);
    assert.equal(existsSync(staleChunksMeta), false);

    // 5. Read lock (EPERM) while hashing preserved .part rethrows and preserves .part without hitting network
    const readLockedDest = join(dir, 'read-locked.msi');
    const readLockedPart = `${readLockedDest}.part`;
    writeFileSync(readLockedPart, payload);
    const readLockedFetches: string[] = [];
    const realCreateReadStream = fs.createReadStream.bind(fs);
    const readLockMock = t.mock.method(fs, 'createReadStream', ((...args: Parameters<typeof fs.createReadStream>) => {
      const stream = realCreateReadStream(...args);
      if (String(args[0]) === readLockedPart) {
        queueMicrotask(() => {
          const err = new Error('read EPERM') as NodeJS.ErrnoException;
          err.code = 'EPERM';
          stream.destroy(err);
        });
      }
      return stream;
    }) as typeof fs.createReadStream);

    await assert.rejects(
      () =>
        downloadVerifiedFile({
          urls: ['https://mirror1.example/read-locked.msi'],
          destPath: readLockedDest,
          expectedSha256: expectedSha,
          expectedSizeBytes: payload.byteLength,
          fetchFn: async (input) => {
            readLockedFetches.push(String(input));
            return makeByteResponse(payload);
          },
        }),
      (err: NodeJS.ErrnoException) => err.code === 'EPERM',
    );
    readLockMock.mock.restore();

    assert.deepEqual(readLockedFetches, []);
    assert.equal(existsSync(readLockedPart), true, 'Preserved .part must not be deleted on read lock');

    // 6. Disappearing .part (ENOENT between existsSync and hashing) falls through cleanly to download
    const vanishedDest = join(dir, 'vanished.msi');
    const vanishedPart = `${vanishedDest}.part`;
    writeFileSync(vanishedPart, payload);
    const vanishedFetches: string[] = [];
    let triggeredEnoent = false;
    const enoentMock = t.mock.method(fs, 'createReadStream', ((...args: Parameters<typeof fs.createReadStream>) => {
      const stream = realCreateReadStream(...args);
      if (!triggeredEnoent && String(args[0]) === vanishedPart) {
        triggeredEnoent = true;
        queueMicrotask(() => {
          const err = new Error('vanished ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          stream.destroy(err);
        });
      }
      return stream;
    }) as typeof fs.createReadStream);

    const vanishedResult = await downloadVerifiedFile({
      urls: ['https://mirror1.example/vanished.msi'],
      destPath: vanishedDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        vanishedFetches.push(String(input));
        return makeByteResponse(payload);
      },
    });
    enoentMock.mock.restore();

    assert.deepEqual(vanishedFetches, ['https://mirror1.example/vanished.msi']);
    assert.equal(vanishedResult.fromCache, false);
    assert.deepEqual(readFileSync(vanishedDest), payload);
    assert.equal(existsSync(vanishedPart), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readChunkMetadata and inspectDownloadPartState classify completed, incomplete, and invalid states', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-part-state-'));
  try {
    const partPath = join(dir, 'runtime.tar.gz.part');
    const metaPath = `${partPath}.chunks.json`;

    // 1. Missing both files
    assert.equal(readChunkMetadata(metaPath), null);
    assert.deepEqual(inspectDownloadPartState(partPath, 4096), {
      status: 'missing',
      partSize: 0,
      completedBytes: 0,
    });

    // 2. Orphaned .chunks.json without .part -> invalid_metadata
    writeFileSync(
      metaPath,
      JSON.stringify({ totalBytes: 4096, chunkSize: 1024, done: [0, 1], completed: false }),
      'utf8',
    );
    const orphanState = inspectDownloadPartState(partPath, 4096);
    assert.equal(orphanState.status, 'invalid_metadata');

    // 3. Pre-allocated .part with incomplete .chunks.json -> incomplete_parallel
    writeFileSync(partPath, Buffer.alloc(4096, 0));
    const incompleteState = inspectDownloadPartState(partPath, 4096);
    assert.equal(incompleteState.status, 'incomplete_parallel');
    assert.equal(incompleteState.partSize, 4096);
    assert.equal(incompleteState.completedBytes, 2048);

    // 4. Corrupt completed: true with incomplete done list -> incomplete_parallel (not completed)
    writeFileSync(
      metaPath,
      JSON.stringify({ totalBytes: 4096, chunkSize: 1024, done: [0, 0, 99, -1], completed: true }),
      'utf8',
    );
    const partialCompletedFlagState = inspectDownloadPartState(partPath, 4096);
    assert.equal(partialCompletedFlagState.status, 'incomplete_parallel');
    assert.equal(partialCompletedFlagState.completedBytes, 1024);

    // 5. Completed parallel transfer -> completed_parallel
    writeFileSync(
      metaPath,
      JSON.stringify({
        url: 'https://dl.hi0.dev/runtime.tar.gz',
        totalBytes: 4096,
        chunkSize: 1024,
        done: [0, 1, 2, 3],
        completed: true,
      }),
      'utf8',
    );
    const completedParallel = inspectDownloadPartState(partPath, 4096);
    assert.equal(completedParallel.status, 'completed_parallel');
    assert.equal(completedParallel.partSize, 4096);
    assert.equal(completedParallel.completedBytes, 4096);

    // 6. totalBytes mismatch against expectedSizeBytes -> invalid_metadata
    const sizeMismatch = inspectDownloadPartState(partPath, 8192);
    assert.equal(sizeMismatch.status, 'invalid_metadata');

    // 7. .part size mismatch against meta.totalBytes -> invalid_metadata
    writeFileSync(partPath, Buffer.alloc(2048, 0));
    const partMismatch = inspectDownloadPartState(partPath, 4096);
    assert.equal(partMismatch.status, 'invalid_metadata');

    // 8. Malformed JSON in .chunks.json -> invalid_metadata
    writeFileSync(partPath, Buffer.alloc(4096, 0));
    writeFileSync(metaPath, '{"totalBytes": 4096, "chunkSize":', 'utf8');
    assert.equal(readChunkMetadata(metaPath), null);
    assert.equal(inspectDownloadPartState(partPath, 4096).status, 'invalid_metadata');

    // 9. Missing/invalid fields in .chunks.json -> invalid_metadata
    writeFileSync(metaPath, JSON.stringify({ totalBytes: -1, chunkSize: 1024, done: [] }), 'utf8');
    assert.equal(readChunkMetadata(metaPath), null);
    assert.equal(inspectDownloadPartState(partPath, 4096).status, 'invalid_metadata');

    // 10. Single-stream .part without .chunks.json
    rmSync(metaPath, { force: true });
    assert.deepEqual(inspectDownloadPartState(partPath, 4096), {
      status: 'completed_single',
      partSize: 4096,
      completedBytes: 4096,
    });
    assert.deepEqual(inspectDownloadPartState(partPath, 0), {
      status: 'completed_single',
      partSize: 4096,
      completedBytes: 4096,
    });
    assert.deepEqual(inspectDownloadPartState(partPath, 8192), {
      status: 'incomplete_single',
      partSize: 4096,
      completedBytes: 4096,
    });
    assert.equal(inspectDownloadPartState(partPath, 2048).status, 'invalid_metadata');
    writeFileSync(partPath, Buffer.alloc(0));
    assert.deepEqual(inspectDownloadPartState(partPath, 4096), { status: 'incomplete_single', partSize: 0, completedBytes: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges 6-worker 8 MiB download hashes inline with zero fh.read spills', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-nospill-')), chunkSize = 8 * 1024 * 1024, totalBytes = chunkSize * 6;
  try {
    const chunks = Array.from({ length: 6 }, (_, i) => Buffer.alloc(chunkSize, 0x30 + i));
    const hasher = createHash('sha256'); chunks.forEach((c) => hasher.update(c));
    let fhReadCalls = 0; const realOpen = fsPromises.open.bind(fsPromises);
    t.mock.method(fsPromises, 'open', async (...a: Parameters<typeof fsPromises.open>) => {
      const fh = await realOpen(...a); const orig = fh.read.bind(fh);
      fh.read = ((...r: Parameters<typeof fh.read>) => { fhReadCalls += 1; return orig(...r); }) as typeof fh.read; return fh;
    });
    const res = await downloadParallelRanges({
      url: 'https://cdn.example/r.vhdx.zst', destPath: join(dir, 'r.part'), expectedSizeBytes: totalBytes, chunkSizeBytes: chunkSize, concurrency: 6,
      fetchFn: async (_u, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') return new Response(null, { status: 200, headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(totalBytes) } });
        const [, s, e] = String((init?.headers as Record<string, string>)?.Range ?? '').match(/bytes=(\d+)-(\d+)/)!;
        const idx = Math.floor(Number(s) / chunkSize); if (idx === 0) await new Promise((r) => setTimeout(r, 40));
        return new Response(chunks[idx]!, { status: 206, headers: { 'Content-Range': `bytes ${s}-${e}/${totalBytes}`, 'Content-Length': String(chunkSize) } });
      },
    });
    assert.equal(res.completed, true); assert.equal(res.sha256, hasher.digest('hex')); assert.equal(fhReadCalls, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
