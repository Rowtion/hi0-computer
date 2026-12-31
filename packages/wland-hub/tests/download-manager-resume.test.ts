import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadVerifiedFile } from '../src/download-manager.js';

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeByteResponse(data: Buffer, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(data), {
    status,
    headers: {
      'content-length': String(data.byteLength),
      ...extraHeaders,
    },
  });
}

function parseRangeHeader(headers: HeadersInit | undefined): [number, number] | null {
  if (!headers) return null;
  const raw =
    headers instanceof Headers
      ? headers.get('range')
      : Array.isArray(headers)
        ? headers.find(([k]) => k.toLowerCase() === 'range')?.[1]
        : Object.entries(headers).find(([k]) => k.toLowerCase() === 'range')?.[1];
  if (!raw) return null;
  const match = raw.match(/^bytes=(\d+)-(\d+)$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

test('downloadVerifiedFile skips hashing incomplete .part files and resumes incomplete parallel chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-skip-hash-'));
  try {
    const chunkSize = 512;
    const payload = Buffer.alloc(chunkSize * 4);
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 17 + 3) & 0xff;
    }
    const expectedSha = sha256Hex(payload);

    // 1. Pre-allocated incomplete_parallel .part skips cache hashing and fetches only missing chunks
    const parallelDest = join(dir, 'wsl-parallel.msi');
    const parallelPart = `${parallelDest}.part`;
    const parallelMeta = `${parallelPart}.chunks.json`;
    const partialBuf = Buffer.alloc(payload.byteLength, 0);
    payload.copy(partialBuf, 0, 0, chunkSize * 2); // Chunks 0 and 1 already completed
    writeFileSync(parallelPart, partialBuf);
    writeFileSync(
      parallelMeta,
      JSON.stringify({
        url: 'https://old-mirror.example/wsl.msi',
        totalBytes: payload.byteLength,
        chunkSize,
        done: [0, 1],
        completed: false,
      }),
    );

    const verifyingSources: Array<'cache' | 'download'> = [];
    const requestedRanges: string[] = [];

    const parallelRes = await downloadVerifiedFile({
      urls: ['https://new-mirror.example/wsl.msi'],
      destPath: parallelDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      parallel: {
        minParallelBytes: 1024,
        chunkSizeBytes: chunkSize,
        concurrency: 2,
      },
      onVerifying: (info) => {
        verifyingSources.push(info.source);
      },
      fetchFn: async (_input, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'accept-ranges': 'bytes',
              'content-length': String(payload.byteLength),
            },
          });
        }
        const range = parseRangeHeader(init?.headers);
        assert.ok(range, 'Expected Range header for parallel chunk fetch');
        requestedRanges.push(`${range[0]}-${range[1]}`);
        const slice = payload.subarray(range[0], range[1] + 1);
        return makeByteResponse(slice, 206, {
          'content-range': `bytes ${range[0]}-${range[1]}/${payload.byteLength}`,
        });
      },
    });

    assert.deepEqual(verifyingSources, ['download'], 'Incomplete parallel .part must skip cache hashing');
    assert.deepEqual(
      requestedRanges.sort(),
      [`${chunkSize * 2}-${chunkSize * 3 - 1}`, `${chunkSize * 3}-${chunkSize * 4 - 1}`],
      'Only uncompleted chunks 2 and 3 should be requested',
    );
    assert.equal(parallelRes.fromCache, false);
    assert.deepEqual(readFileSync(parallelDest), payload);
    assert.equal(existsSync(parallelPart), false);
    assert.equal(existsSync(parallelMeta), false);

    // 2. Truncated incomplete_single .part skips cache hashing and downloads fresh
    const singleDest = join(dir, 'wsl-single.msi');
    const singlePart = `${singleDest}.part`;
    writeFileSync(singlePart, payload.subarray(0, 200));

    const singleVerifySources: Array<'cache' | 'download'> = [];
    const singleRes = await downloadVerifiedFile({
      urls: ['https://mirror.example/wsl-single.msi'],
      destPath: singleDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      onVerifying: (info) => {
        singleVerifySources.push(info.source);
      },
      fetchFn: async () => makeByteResponse(payload),
    });

    assert.deepEqual(singleVerifySources, ['download'], 'Incomplete single .part must skip cache hashing');
    assert.equal(singleRes.fromCache, false);
    assert.deepEqual(readFileSync(singleDest), payload);
    assert.equal(existsSync(singlePart), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile preserves parallel chunks across mirror failover and cleans corrupt resumed .part on checksum mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-mirror-resume-'));
  try {
    const chunkSize = 512;
    const payload = Buffer.alloc(chunkSize * 4);
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 31 + 7) & 0xff;
    }
    const expectedSha = sha256Hex(payload);

    // 1. Mirror 1 delivers chunks 0 and 1, then fails chunk 2 & 3 -> Mirror 2 resumes only chunks 2 & 3
    const destPath = join(dir, 'installer.msi');
    const mirror1Chunks = new Set<number>();
    const mirror2Chunks = new Set<number>();

    const result = await downloadVerifiedFile({
      urls: ['https://mirror1.example/installer.msi', 'https://mirror2.example/installer.msi'],
      destPath,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      parallel: {
        minParallelBytes: 1024,
        chunkSizeBytes: chunkSize,
        concurrency: 1,
        maxChunkRetries: 0,
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'accept-ranges': 'bytes',
              'content-length': String(payload.byteLength),
            },
          });
        }
        const range = parseRangeHeader(init?.headers);
        assert.ok(range, 'Expected Range header');
        const chunkIdx = Math.floor(range[0] / chunkSize);
        if (url.includes('mirror1.example')) {
          if (chunkIdx >= 2) {
            throw new Error('mirror1 transport disconnect');
          }
          mirror1Chunks.add(chunkIdx);
        } else {
          mirror2Chunks.add(chunkIdx);
        }
        const slice = payload.subarray(range[0], range[1] + 1);
        return makeByteResponse(slice, 206, {
          'content-range': `bytes ${range[0]}-${range[1]}/${payload.byteLength}`,
        });
      },
    });

    assert.deepEqual([...mirror1Chunks].sort(), [0, 1]);
    assert.deepEqual([...mirror2Chunks].sort(), [2, 3], 'Mirror 2 must resume only remaining chunks');
    assert.equal(result.fromCache, false);
    assert.equal(result.sourceUrl, 'https://mirror2.example/installer.msi');
    assert.deepEqual(readFileSync(destPath), payload);
    assert.equal(existsSync(`${destPath}.part`), false);
    assert.equal(existsSync(`${destPath}.part.chunks.json`), false);

    // 2. Resumed parallel download that yields a bad SHA-256 cleans .part and .chunks.json so next mirror starts clean
    const mismatchDest = join(dir, 'corrupt-resume.msi');
    const mismatchPart = `${mismatchDest}.part`;
    const mismatchMeta = `${mismatchPart}.chunks.json`;
    const badPartial = Buffer.alloc(payload.byteLength, 0xaa);
    writeFileSync(mismatchPart, badPartial);
    writeFileSync(
      mismatchMeta,
      JSON.stringify({
        url: 'https://mirror1.example/corrupt-resume.msi',
        totalBytes: payload.byteLength,
        chunkSize,
        done: [0, 1],
        completed: false,
      }),
    );

    const mirror2AllChunks = new Set<number>();
    const cleanResult = await downloadVerifiedFile({
      urls: ['https://mirror1.example/corrupt-resume.msi', 'https://mirror2.example/corrupt-resume.msi'],
      destPath: mismatchDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      parallel: {
        minParallelBytes: 1024,
        chunkSizeBytes: chunkSize,
        concurrency: 2,
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'accept-ranges': 'bytes',
              'content-length': String(payload.byteLength),
            },
          });
        }
        const range = parseRangeHeader(init?.headers);
        assert.ok(range, 'Expected Range header');
        const chunkIdx = Math.floor(range[0] / chunkSize);
        if (url.includes('mirror2.example')) {
          mirror2AllChunks.add(chunkIdx);
        }
        const slice = payload.subarray(range[0], range[1] + 1);
        return makeByteResponse(slice, 206, {
          'content-range': `bytes ${range[0]}-${range[1]}/${payload.byteLength}`,
        });
      },
    });

    assert.deepEqual(
      [...mirror2AllChunks].sort(),
      [0, 1, 2, 3],
      'After checksum mismatch on resumed .part, mirror 2 must download all chunks cleanly',
    );
    assert.equal(cleanResult.sourceUrl, 'https://mirror2.example/corrupt-resume.msi');
    assert.deepEqual(readFileSync(mismatchDest), payload);
    assert.equal(existsSync(mismatchPart), false);
    assert.equal(existsSync(mismatchMeta), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadVerifiedFile retries transient EBUSY and EPERM locks during cached .part hashing and cleans corrupt completed .part', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-dm-hash-lock-retry-'));
  try {
    const payload = Buffer.from('cached-verified-installer-payload-bytes');
    const expectedSha = sha256Hex(payload);

    // 1. Transient EBUSY then EPERM while hashing completed_parallel .part recovers with zero network traffic
    const destPath = join(dir, 'locked-cache.msi');
    const partPath = `${destPath}.part`;
    const metaPath = `${partPath}.chunks.json`;
    writeFileSync(partPath, payload);
    writeFileSync(
      metaPath,
      JSON.stringify({
        totalBytes: payload.byteLength,
        chunkSize: payload.byteLength,
        done: [0],
        completed: true,
      }),
    );

    const transientCodes = ['EBUSY', 'EPERM'];
    let readAttempts = 0;
    const realCreateReadStream = fs.createReadStream.bind(fs);
    const readMock = t.mock.method(fs, 'createReadStream', ((...args: Parameters<typeof fs.createReadStream>) => {
      const stream = realCreateReadStream(...args);
      if (String(args[0]) === partPath && readAttempts < transientCodes.length) {
        const code = transientCodes[readAttempts++];
        queueMicrotask(() => {
          const err = new Error(`transient ${code}`) as NodeJS.ErrnoException;
          err.code = code;
          stream.destroy(err);
        });
      }
      return stream;
    }) as typeof fs.createReadStream);

    const fetched: string[] = [];
    const result = await downloadVerifiedFile({
      urls: ['https://mirror.example/locked-cache.msi'],
      destPath,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        fetched.push(String(input));
        return makeByteResponse(payload);
      },
    });
    readMock.mock.restore();

    assert.equal(readAttempts, 2, 'Should have retried transient EBUSY and EPERM locks');
    assert.deepEqual(fetched, [], 'Recovered cached .part must not hit network');
    assert.equal(result.fromCache, true);
    assert.equal(result.sourceUrl, null);
    assert.deepEqual(readFileSync(destPath), payload);
    assert.equal(existsSync(partPath), false);
    assert.equal(existsSync(metaPath), false);

    // 2. Corrupt completed_parallel .part is deleted on hash mismatch and replaced by fresh download
    const corruptDest = join(dir, 'corrupt-completed.msi');
    const corruptPart = `${corruptDest}.part`;
    const corruptMeta = `${corruptPart}.chunks.json`;
    writeFileSync(corruptPart, Buffer.alloc(payload.byteLength, 0x55));
    writeFileSync(
      corruptMeta,
      JSON.stringify({
        totalBytes: payload.byteLength,
        chunkSize: payload.byteLength,
        done: [0],
        completed: true,
      }),
    );

    const corruptFetches: string[] = [];
    const freshResult = await downloadVerifiedFile({
      urls: ['https://mirror.example/corrupt-completed.msi'],
      destPath: corruptDest,
      expectedSha256: expectedSha,
      expectedSizeBytes: payload.byteLength,
      fetchFn: async (input) => {
        corruptFetches.push(String(input));
        return makeByteResponse(payload);
      },
    });

    assert.deepEqual(corruptFetches, ['https://mirror.example/corrupt-completed.msi']);
    assert.equal(freshResult.fromCache, false);
    assert.deepEqual(readFileSync(corruptDest), payload);
    assert.equal(existsSync(corruptPart), false);
    assert.equal(existsSync(corruptMeta), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
