import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeDownloadProgress,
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
