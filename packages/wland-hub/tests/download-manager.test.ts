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
      url: 'https://dl.hi0.app/fresh.tar.gz',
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
      url: 'https://dl.hi0.app/resumed.tar.gz',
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
          url: 'https://dl.hi0.app/runtime.tar.gz',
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
      url: 'https://dl.hi0.app/runtime.tar.gz',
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
          url: 'https://dl.hi0.app/rootfs.tar.gz',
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
      url: 'https://dl.hi0.app/rootfs.tar.gz',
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
        url: 'https://dl.hi0.app/parallel.bin',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0],
        completed: true,
      }),
    );

    const parallelFetchedRanges: string[] = [];
    const res = await downloadParallelRanges({
      url: 'https://dl.hi0.app/parallel.bin',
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
        url: 'https://dl.hi0.app/single.bin',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0, 1],
        completed: true,
      }),
    );

    let singleFetchCount = 0;
    const singleRes = await downloadSingleStream({
      url: 'https://dl.hi0.app/single.bin',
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
      'http://dl.hi0.app/insecure.bin',
      'https://127.0.0.1/loopback',
      'https://10.0.0.5/private',
      'https://172.16.0.1/private',
      'https://192.168.1.1/private',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/loopback6',
      'https://[::ffff:127.0.0.1]/mapped-loopback',
      'https://localhost/local',
      'https://metadata.google.internal/computeMetadata/v1/',
    ];

    for (const target of disallowedTargets) {
      const requested: string[] = [];
      await assert.rejects(
        () =>
          downloadSingleStream({
            url: 'https://dl.hi0.app/start.bin',
            destPath: join(dir, 'blocked.bin'),
            fetchFn: async (input, init) => {
              assert.equal(init?.redirect, 'manual');
              const url = String(input);
              requested.push(url);
              if (url === 'https://dl.hi0.app/start.bin') {
                return new Response(null, { status: 302, headers: { location: target } });
              }
              throw new Error(`Should never fetch disallowed redirect target ${url}`);
            },
          }),
        /disallowed host/i,
        `Expected default policy to reject redirect target ${target}`,
      );
      assert.deepEqual(requested, ['https://dl.hi0.app/start.bin']);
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
          url: 'https://dl.hi0.app/chunk-redirect.tar',
          destPath: join(dir, 'chunk-failfast.tar'),
          expectedSizeBytes: payload.length,
          minParallelBytes: 32,
          chunkSizeBytes: 64,
          concurrency: 1,
          maxChunkRetries: 4,
          validateRedirectUrl: (nextUrl) => new URL(nextUrl).hostname === 'dl.hi0.app',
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
      url: 'https://dl.hi0.app/archive.tar.gz',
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
        url: 'https://dl.hi0.app/archive.tar.gz',
        totalBytes: payload.length,
        chunkSize: 1024,
        done: [0],
      }),
    );
    const resumedRes = await downloadParallelRanges({
      url: 'https://dl.hi0.app/archive.tar.gz',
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
      urls: ['https://dl.hi0.app/verified.pkg'],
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
          urls: ['https://dl.hi0.app/tampered.pkg'],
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

test('downloadParallelRanges buffers Range writes across fresh, spilled, resumed, and partial-write paths', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-buffered-writes-'));
  try {
    const makePiecewiseStream = (slice: Buffer, pieceBytes: number): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let off = 0; off < slice.length; off += pieceBytes) {
            controller.enqueue(new Uint8Array(slice.subarray(off, Math.min(slice.length, off + pieceBytes))));
          }
          controller.close();
        },
      });

    const realOpen = fsPromises.open.bind(fsPromises);
    let writeCalls: Array<{ length: number; position: number | null }> = [];
    let maxBytesPerWrite = Number.POSITIVE_INFINITY;

    t.mock.method(fsPromises, 'open', async (...args: Parameters<typeof fsPromises.open>) => {
      const fh = await realOpen(...args);
      const realWrite = fh.write.bind(fh);
      fh.write = (async (
        buffer: NodeJS.ArrayBufferView | string,
        offset?: number | null,
        length?: number | null,
        position?: number | null,
      ) => {
        if (typeof buffer === 'string') {
          return realWrite(buffer, offset as number | undefined);
        }
        const bufOffset = offset ?? 0;
        const reqLen = length ?? buffer.byteLength - bufOffset;
        const cappedLen = Math.min(reqLen, maxBytesPerWrite);
        writeCalls.push({ length: cappedLen, position: position ?? null });
        return realWrite(buffer, bufOffset, cappedLen, position);
      }) as typeof fh.write;
      return fh;
    });

    // 1. Fresh parallel download with chunkBuffer allocated: 4 chunks x 1024 B streamed in 64 B pieces (64 network reads -> 4 disk writes)
    const freshPayload = Buffer.alloc(4096);
    for (let i = 0; i < freshPayload.length; i += 1) freshPayload[i] = (i * 29 + 7) & 0xff;
    const freshDest = join(dir, 'fresh.bin.part');
    writeCalls = [];
    maxBytesPerWrite = Number.POSITIVE_INFINITY;

    const freshRes = await downloadParallelRanges({
      url: 'https://dl.hi0.app/fresh.bin',
      destPath: freshDest,
      expectedSizeBytes: freshPayload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
      fetchFn: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(freshPayload.length) },
          });
        }
        const m = ((init?.headers as Record<string, string>)?.Range ?? '').match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = freshPayload.subarray(start, end + 1);
        return new Response(makePiecewiseStream(slice, 64), {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${freshPayload.length}`,
          },
        });
      },
    });
    assert.equal(freshRes.completed, true);
    assert.equal(freshRes.sha256, sha256Hex(freshPayload));
    assert.equal(Buffer.compare(readFileSync(freshDest), freshPayload), 0);
    assert.equal(writeCalls.length, 4, 'Fresh path should flush once per Range chunk');

    // 2. Spilled chunks (chunkBuffer === null due to tight maxInlineHashBufferBytes): 5 full + 1 trailing chunk
    const spilledPayload = Buffer.alloc(5 * 1024 + 333);
    for (let i = 0; i < spilledPayload.length; i += 1) spilledPayload[i] = (i * 37 + 11) & 0xff;
    const spilledDest = join(dir, 'spilled.bin.part');
    writeCalls = [];

    const spilledRes = await downloadParallelRanges({
      url: 'https://dl.hi0.app/spilled.bin',
      destPath: spilledDest,
      expectedSizeBytes: spilledPayload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 4,
      maxInlineHashBufferBytes: 1024,
      fetchFn: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(spilledPayload.length) },
          });
        }
        const m = ((init?.headers as Record<string, string>)?.Range ?? '').match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        if (start === 0) {
          await new Promise((r) => setTimeout(r, 40));
        }
        const slice = spilledPayload.subarray(start, end + 1);
        return new Response(makePiecewiseStream(slice, 64), {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${spilledPayload.length}`,
          },
        });
      },
    });
    assert.equal(spilledRes.completed, true);
    assert.equal(spilledRes.sha256, sha256Hex(spilledPayload));
    assert.equal(Buffer.compare(readFileSync(spilledDest), spilledPayload), 0);
    assert.equal(writeCalls.length, 6, 'Spilled path should buffer small reads into one write per chunk');

    // 3. Resumed download (chunkBuffer === null because openExisting === true)
    const resumedDest = join(dir, 'resumed.bin.part');
    const partialFile = Buffer.alloc(freshPayload.length, 0);
    freshPayload.subarray(0, 1024).copy(partialFile, 0);
    writeFileSync(resumedDest, partialFile);
    writeFileSync(
      `${resumedDest}.chunks.json`,
      JSON.stringify({
        url: 'https://dl.hi0.app/fresh.bin',
        totalBytes: freshPayload.length,
        chunkSize: 1024,
        done: [0],
      }),
    );
    writeCalls = [];

    const resumedRes = await downloadParallelRanges({
      url: 'https://dl.hi0.app/fresh.bin',
      destPath: resumedDest,
      expectedSizeBytes: freshPayload.length,
      minParallelBytes: 1024,
      chunkSizeBytes: 1024,
      concurrency: 2,
      fetchFn: async (_input, init) => {
        if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', 'content-length': String(freshPayload.length) },
          });
        }
        const m = ((init?.headers as Record<string, string>)?.Range ?? '').match(/^bytes=(\d+)-(\d+)$/);
        assert.ok(m);
        const start = Number(m[1]);
        const end = Number(m[2]);
        const slice = freshPayload.subarray(start, end + 1);
        return new Response(makePiecewiseStream(slice, 64), {
          status: 206,
          headers: {
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${freshPayload.length}`,
          },
        });
      },
    });
    assert.equal(resumedRes.completed, true);
    assert.equal(resumedRes.sha256, undefined);
    assert.equal(Buffer.compare(readFileSync(resumedDest), freshPayload), 0);
    assert.equal(writeCalls.length, 3, 'Resumed path should flush once per remaining Range chunk');

    // 4. Partial-write path: fh.write returns at most 300 bytes per call (both fresh and spilled)
    for (const [label, maxHashBytes] of [
      ['partial-fresh', 4096],
      ['partial-spilled', 0],
    ] as const) {
      const partialDest = join(dir, `${label}.bin.part`);
      writeCalls = [];
      maxBytesPerWrite = 300;
      const partialRes = await downloadParallelRanges({
        url: `https://dl.hi0.app/${label}.bin`,
        destPath: partialDest,
        expectedSizeBytes: freshPayload.length,
        minParallelBytes: 1024,
        chunkSizeBytes: 1024,
        concurrency: 2,
        maxInlineHashBufferBytes: maxHashBytes,
        fetchFn: async (_input, init) => {
          if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'accept-ranges': 'bytes', 'content-length': String(freshPayload.length) },
            });
          }
          const m = ((init?.headers as Record<string, string>)?.Range ?? '').match(/^bytes=(\d+)-(\d+)$/);
          assert.ok(m);
          const start = Number(m[1]);
          const end = Number(m[2]);
          const slice = freshPayload.subarray(start, end + 1);
          return new Response(makePiecewiseStream(slice, 128), {
            status: 206,
            headers: {
              'content-length': String(slice.length),
              'content-range': `bytes ${start}-${end}/${freshPayload.length}`,
            },
          });
        },
      });
      assert.equal(partialRes.completed, true);
      assert.equal(partialRes.sha256, sha256Hex(freshPayload));
      assert.equal(Buffer.compare(readFileSync(partialDest), freshPayload), 0);
      assert.equal(
        writeCalls.length,
        16,
        `${label}: 4 chunks x ceil(1024/300) = 16 looped writes expected`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadParallelRanges rejects oversized Range responses without overwriting adjacent ranges', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-oversized-range-'));
  try {
    const chunkSize = 1024;
    const totalBytes = chunkSize * 2;
    const destPath = join(dir, 'oversized.bin.part');
    const sentinel = Buffer.alloc(chunkSize, 0xaa);

    // Pre-seed chunk 1 with sentinel bytes and resume so chunk 0 runs with chunkBuffer === null as well
    for (const resumeMode of [false, true]) {
      const targetPath = resumeMode ? join(dir, 'oversized-resumed.bin.part') : destPath;
      if (resumeMode) {
        const seed = Buffer.alloc(totalBytes, 0);
        sentinel.copy(seed, chunkSize);
        writeFileSync(targetPath, seed);
        writeFileSync(
          `${targetPath}.chunks.json`,
          JSON.stringify({
            url: 'https://dl.hi0.app/oversized.bin',
            totalBytes,
            chunkSize,
            done: [1],
          }),
        );
      }

      await assert.rejects(
        () =>
          downloadParallelRanges({
            url: 'https://dl.hi0.app/oversized.bin',
            destPath: targetPath,
            expectedSizeBytes: totalBytes,
            minParallelBytes: chunkSize,
            chunkSizeBytes: chunkSize,
            concurrency: 1,
            maxChunkRetries: 1,
            fetchFn: async (_input, init) => {
              if ((init?.method ?? 'GET').toUpperCase() === 'HEAD') {
                return new Response(null, {
                  status: 200,
                  headers: { 'accept-ranges': 'bytes', 'content-length': String(totalBytes) },
                });
              }
              const oversized = Buffer.alloc(chunkSize + 128, 0x55);
              return new Response(oversized, {
                status: 206,
                headers: {
                  'content-length': String(oversized.length),
                  'content-range': `bytes 0-${chunkSize - 1}/${totalBytes}`,
                },
              });
            },
          }),
        /Oversized chunk length/i,
      );

      const onDisk = readFileSync(targetPath);
      const expectedAdjacent = resumeMode ? sentinel : Buffer.alloc(chunkSize, 0);
      assert.equal(
        Buffer.compare(onDisk.subarray(chunkSize, totalBytes), expectedAdjacent),
        0,
        'Oversized chunk 0 must not overwrite adjacent chunk 1',
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
