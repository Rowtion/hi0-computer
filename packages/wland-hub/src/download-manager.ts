import { createHash } from 'node:crypto';
import fs, {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import fsPromises, { open as fsOpen, writeFile as fsWriteFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { proxyFetch } from './proxy-fetch.js';

const RETRYABLE_FS_ERROR_CODES = new Set(['EBUSY', 'EPERM']);
const CLEANUP_RETRY_DELAYS_MS = [25, 50, 100, 150];

/**
 * Remove a file with bounded retries for transient Windows file-lock errors (`EBUSY` / `EPERM`).
 */
async function removeFileWithRetry(targetPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsPromises.rm(targetPath, { force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (!code || !RETRYABLE_FS_ERROR_CODES.has(code) || attempt >= CLEANUP_RETRY_DELAYS_MS.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * Collect valid, unique integer chunk indices in `[0, totalChunks)` from persisted metadata.
 */
function collectValidChunkIndices(done: unknown, totalChunks: number): Set<number> {
  const valid = new Set<number>();
  if (!Array.isArray(done) || totalChunks <= 0) {
    return valid;
  }
  for (const idx of done) {
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < totalChunks) {
      valid.add(idx);
    }
  }
  return valid;
}

export interface DownloadProgressInfo {
  downloadedBytes: number;
  totalBytes: number;
  speedBps: number;
  etaSec: number | null;
}

export interface DownloadProgressMetrics extends DownloadProgressInfo {
  percent: number;
}

export interface DownloadSingleStreamOptions {
  url: string;
  destPath: string;
  fetchFn?: typeof fetch;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  expectedSizeBytes?: number;
  /** Enable single-stream HTTP `Range: bytes=<offset>-` resume from an existing partial file. */
  resume?: boolean;
  /** Optional redirect allowlist validator (when set, redirects are followed manually up to `maxRedirects`). */
  validateRedirectUrl?: (nextUrl: string) => boolean;
  maxRedirects?: number;
  onProgress?: (info: DownloadProgressInfo) => void;
}

export interface DownloadParallelRangesOptions {
  url: string;
  destPath: string;
  fetchFn?: typeof fetch;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  expectedSizeBytes?: number;
  minParallelBytes?: number;
  chunkSizeBytes?: number;
  concurrency?: number;
  maxChunkRetries?: number;
  /** Include URL match check in `.chunks.json` resume metadata (defaults to true). */
  matchUrlInMeta?: boolean;
  onProgress?: (info: DownloadProgressInfo) => void;
}

export interface DownloadVerifiedFileOptions {
  urls: string[];
  destPath: string;
  expectedSha256: string;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  parallel?: Omit<
    DownloadParallelRangesOptions,
    'url' | 'destPath' | 'fetchFn' | 'stallTimeoutMs' | 'signal' | 'expectedSizeBytes' | 'onProgress'
  >;
  label?: string;
  onSourceSelected?: (info: { url: string; totalBytes: number }) => void;
  onProgress?: (info: DownloadProgressMetrics) => void;
  onVerifying?: (info: {
    source: 'cache' | 'download';
    filePath: string;
    downloadedBytes: number;
    totalBytes: number;
  }) => void;
}

export interface DownloadVerifiedFileResult {
  filePath: string;
  fromCache: boolean;
  sourceUrl: string | null;
  sizeBytes: number;
  sha256: string;
}

/** Compute normalized progress metrics with fallback total size and a 0-99% download cap. */
export function computeDownloadProgress(
  info: DownloadProgressInfo,
  expectedSizeBytes = 0,
): DownloadProgressMetrics {
  const totalBytes = info.totalBytes > 0 ? info.totalBytes : expectedSizeBytes;
  const percent =
    totalBytes > 0 ? Math.max(0, Math.min(99, Math.floor((info.downloadedBytes / totalBytes) * 100))) : 0;
  return { ...info, totalBytes, percent };
}

/**
 * Stream-compute lowercase hex SHA-256 digest of a file on disk.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise());
    stream.on('error', rejectPromise);
  });
  return hash.digest('hex').toLowerCase();
}

/**
 * Parse total byte length from an HTTP `Content-Range: bytes start-end/total` header.
 */
export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const match = header.match(/\/(\d+)$/);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Streaming HTTP downloader with stall timeout, optional manual redirect allowlist,
 * optional `Range` resume, and throttled progress reporting.
 */
export async function downloadSingleStream(
  options: DownloadSingleStreamOptions,
): Promise<{ downloadedBytes: number; totalBytes: number; sha256?: string }> {
  const fetchFn = options.fetchFn ?? proxyFetch;
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  const expectedSize = options.expectedSizeBytes ?? 0;
  const outerSignal = options.signal;
  const resume = Boolean(options.resume);

  if (outerSignal?.aborted) {
    throw outerSignal.reason instanceof Error ? outerSignal.reason : new Error('Download aborted');
  }

  let existingBytes = 0;
  if (resume) {
    const parallelMetaPath = `${options.destPath}.chunks.json`;
    if (existsSync(parallelMetaPath)) {
      let preserveCompletedFile = false;
      try {
        const saved = JSON.parse(readFileSync(parallelMetaPath, 'utf8')) as {
          completed?: boolean;
          totalBytes?: number;
          chunkSize?: number;
          done?: unknown;
        };
        const savedTotalChunks =
          typeof saved.totalBytes === 'number' &&
          saved.totalBytes > 0 &&
          typeof saved.chunkSize === 'number' &&
          saved.chunkSize > 0
            ? Math.ceil(saved.totalBytes / saved.chunkSize)
            : 0;
        const validDone = collectValidChunkIndices(saved.done, savedTotalChunks);
        if (
          saved.completed === true &&
          savedTotalChunks > 0 &&
          validDone.size === savedTotalChunks &&
          existsSync(options.destPath) &&
          statSync(options.destPath).size === saved.totalBytes &&
          (expectedSize === 0 || expectedSize === saved.totalBytes)
        ) {
          preserveCompletedFile = true;
        }
      } catch {
        // Treat unreadable metadata as incomplete
      }
      await removeFileWithRetry(parallelMetaPath);
      if (!preserveCompletedFile) {
        await removeFileWithRetry(options.destPath);
      }
    }
    if (existsSync(options.destPath)) {
      const st = statSync(options.destPath);
      existingBytes = st.size;
      if (expectedSize > 0 && existingBytes === expectedSize) {
        options.onProgress?.({
          downloadedBytes: existingBytes,
          totalBytes: expectedSize,
          speedBps: 0,
          etaSec: 0,
        });
        return { downloadedBytes: existingBytes, totalBytes: expectedSize };
      }
      if (expectedSize > 0 && existingBytes > expectedSize) {
        await removeFileWithRetry(options.destPath);
        existingBytes = 0;
      }
    }
  }

  const reqController = new AbortController();
  const onOuterAbort = () =>
    reqController.abort(outerSignal?.reason ?? new Error('Download aborted'));
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      reqController.abort(new Error(`Download stalled after ${stallTimeoutMs}ms`));
    }, stallTimeoutMs);
  };

  const fetchWithOptionalRedirectGuard = async (
    startUrl: string,
    headers: Record<string, string>,
  ): Promise<Response> => {
    if (!options.validateRedirectUrl) {
      return fetchFn(startUrl, {
        redirect: 'follow',
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        signal: reqController.signal,
      });
    }
    const maxRedirects = options.maxRedirects ?? 5;
    let currentUrl = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const candidate = await fetchFn(currentUrl, {
        redirect: 'manual',
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        signal: reqController.signal,
      });
      if (
        candidate.status === 301 ||
        candidate.status === 302 ||
        candidate.status === 303 ||
        candidate.status === 307 ||
        candidate.status === 308
      ) {
        const location = candidate.headers.get('location');
        if (!location) {
          throw new Error(`HTTP ${candidate.status} redirect missing Location header`);
        }
        const resolvedNext = new URL(location, currentUrl).toString();
        if (!options.validateRedirectUrl(resolvedNext)) {
          throw new Error(`Redirect points to disallowed host: ${new URL(resolvedNext).hostname}`);
        }
        currentUrl = resolvedNext;
        resetStallTimer();
        continue;
      }
      return candidate;
    }
    throw new Error('Too many redirects while downloading');
  };

  resetStallTimer();
  let res: Response;
  try {
    const headers: Record<string, string> = {};
    if (resume && existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }
    res = await fetchWithOptionalRedirectGuard(options.url, headers);
    if (resume && res.status === 416 && existingBytes > 0) {
      await removeFileWithRetry(options.destPath);
      existingBytes = 0;
      res = await fetchWithOptionalRedirectGuard(options.url, {});
    }
  } catch (err) {
    if (stallTimer) clearTimeout(stallTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    throw err;
  }

  if (!res.ok && res.status !== 206) {
    if (stallTimer) clearTimeout(stallTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    throw new Error(`HTTP ${res.status} while downloading ${options.url}`);
  }
  if (!res.body) {
    if (stallTimer) clearTimeout(stallTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    throw new Error(`Empty response body while downloading ${options.url}`);
  }

  const isPartial = resume && res.status === 206 && existingBytes > 0;
  const writeStartOffset = isPartial ? existingBytes : 0;
  const contentLength = Number(res.headers.get('content-length') || 0);
  const rangeTotal = parseContentRangeTotal(res.headers.get('content-range'));
  const totalBytes =
    rangeTotal ??
    (contentLength > 0
      ? writeStartOffset + contentLength
      : expectedSize > 0
        ? expectedSize
        : 0);

  const fileStream = fs.createWriteStream(options.destPath, {
    flags: isPartial ? 'a' : 'w',
    highWaterMark: 1024 * 1024,
  });

  const nodeReadable = Readable.fromWeb(
    res.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
  );

  // Compute SHA-256 inline for fresh full-file streams (byte 0 -> EOF).
  // Resumed partial streams omit inline digest so callers fall back to computeFileSha256.
  const inlineHash = !isPartial ? createHash('sha256') : null;

  let downloaded = writeStartOffset;
  let windowStartMs = Date.now();
  let windowStartBytes = downloaded;
  let lastEmitMs = 0;

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const waitForFileStreamClose = (cb: () => void) => {
        if (fileStream.closed) {
          cb();
          return;
        }
        fileStream.once('close', cb);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        reqController.signal.removeEventListener('abort', onReqAbort);
        nodeReadable.unpipe(fileStream);
        nodeReadable.destroy();
        waitForFileStreamClose(() => rejectPromise(err));
        if (!fileStream.destroyed) {
          fileStream.destroy();
        }
      };
      const onReqAbort = () => {
        const reason =
          reqController.signal.reason instanceof Error
            ? reqController.signal.reason
            : new Error('Download aborted');
        fail(reason);
      };
      reqController.signal.addEventListener('abort', onReqAbort, { once: true });

      nodeReadable.on('data', (chunk: Buffer) => {
        resetStallTimer();
        inlineHash?.update(chunk);
        downloaded += chunk.length;
        const now = Date.now();
        if (
          options.onProgress &&
          (now - lastEmitMs >= 120 || (totalBytes > 0 && downloaded >= totalBytes))
        ) {
          const elapsedSec = Math.max(0.05, (now - windowStartMs) / 1000);
          const speedBps = Math.max(0, Math.round((downloaded - windowStartBytes) / elapsedSec));
          const remaining = totalBytes > downloaded ? totalBytes - downloaded : 0;
          const etaSec = speedBps > 0 ? Math.ceil(remaining / speedBps) : null;
          options.onProgress({
            downloadedBytes: downloaded,
            totalBytes,
            speedBps,
            etaSec,
          });
          lastEmitMs = now;
          if (now - windowStartMs >= 3_000) {
            windowStartMs = now;
            windowStartBytes = downloaded;
          }
        }
      });

      nodeReadable.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      fileStream.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      fileStream.on('finish', () => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearTimeout(stallTimer);
        reqController.signal.removeEventListener('abort', onReqAbort);
        waitForFileStreamClose(() => resolvePromise());
      });

      resetStallTimer();
      nodeReadable.pipe(fileStream);
    });
    const sha256 = inlineHash ? inlineHash.digest('hex').toLowerCase() : undefined;
    return { downloadedBytes: downloaded, totalBytes, ...(sha256 ? { sha256 } : {}) };
  } catch (err) {
    if (!resume) {
      try {
        await removeFileWithRetry(options.destPath);
      } catch {
        // Best-effort cleanup; preserve the original stream error
      }
    }
    throw err;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * High-throughput multi-connection HTTP Range downloader with per-chunk resume metadata.
 * Returns `true` when parallel download completed, or `false` to fall back to single-stream download.
 */
export async function downloadParallelRanges(
  options: DownloadParallelRangesOptions,
): Promise<boolean> {
  const fetchFn = options.fetchFn ?? proxyFetch;
  const minParallelBytes = options.minParallelBytes ?? 16 * 1024 * 1024;
  const chunkSize = options.chunkSizeBytes ?? 8 * 1024 * 1024;
  const concurrency = Math.max(1, options.concurrency ?? 6);
  const maxChunkRetries = Math.max(1, options.maxChunkRetries ?? 6);
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  const chunkStallTimeoutMs = Math.min(stallTimeoutMs, 25_000);
  const outerSignal = options.signal;
  const matchUrlInMeta = options.matchUrlInMeta !== false;

  if (outerSignal?.aborted) {
    return false;
  }
  if (
    options.expectedSizeBytes !== undefined &&
    options.expectedSizeBytes > 0 &&
    options.expectedSizeBytes < minParallelBytes
  ) {
    return false;
  }

  let totalBytes = options.expectedSizeBytes ?? 0;
  try {
    const headCtrl = new AbortController();
    const headTimer = setTimeout(() => headCtrl.abort(), 8_000);
    const onAbort = () => headCtrl.abort();
    outerSignal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headRes = await fetchFn(options.url, { method: 'HEAD', signal: headCtrl.signal });
      if (!headRes.ok) return false;
      const acceptRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase();
      const headerLen = Number(headRes.headers.get('content-length') || 0);
      if (!acceptRanges.includes('bytes')) return false;
      if (headerLen > 0) totalBytes = headerLen;
      if (totalBytes < minParallelBytes) return false;
    } finally {
      clearTimeout(headTimer);
      outerSignal?.removeEventListener('abort', onAbort);
    }
  } catch {
    return false;
  }

  const totalChunks = Math.ceil(totalBytes / chunkSize);
  const metaPath = `${options.destPath}.chunks.json`;
  const completedSet = new Set<number>();

  if (existsSync(options.destPath) && existsSync(metaPath)) {
    try {
      const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        url?: string;
        totalBytes?: number;
        chunkSize?: number;
        done?: unknown;
        completed?: boolean;
      };
      const urlOk = !matchUrlInMeta || !saved.url || saved.url === options.url;
      if (
        urlOk &&
        saved.totalBytes === totalBytes &&
        saved.chunkSize === chunkSize &&
        statSync(options.destPath).size === totalBytes
      ) {
        const validDone = collectValidChunkIndices(saved.done, totalChunks);
        if (saved.completed === true && validDone.size === totalChunks) {
          for (let i = 0; i < totalChunks; i += 1) {
            completedSet.add(i);
          }
        } else {
          for (const idx of validDone) {
            completedSet.add(idx);
          }
        }
      }
    } catch {
      // Restart cleanly on corrupted chunk metadata
    }
  }

  const META_SAVE_INTERVAL_MS = 1_000;
  let lastMetaSaveMs = 0;
  let metaDirty = false;
  let metaWriteChain: Promise<void> = Promise.resolve();
  let metaWritePending = false;

  const enqueueMetaWrite = (completed: boolean): Promise<void> => {
    const payload = JSON.stringify({
      url: options.url,
      totalBytes,
      chunkSize,
      done: [...completedSet],
      ...(completed ? { completed: true } : {}),
    });
    lastMetaSaveMs = Date.now();
    metaDirty = false;
    metaWritePending = true;
    metaWriteChain = metaWriteChain
      .then(() => fsWriteFile(metaPath, payload, 'utf8'))
      .catch(() => {
        // Non-fatal
      })
      .finally(() => {
        metaWritePending = false;
      });
    return metaWriteChain;
  };

  const scheduleSaveMeta = () => {
    metaDirty = true;
    if (metaWritePending) return;
    if (Date.now() - lastMetaSaveMs < META_SAVE_INTERVAL_MS) return;
    void enqueueMetaWrite(false);
  };

  const flushSaveMeta = async (completed = false): Promise<void> => {
    await metaWriteChain;
    if (completed || metaDirty) {
      await enqueueMetaWrite(completed);
    }
  };

  const chunkByteLength = (idx: number) => {
    const start = idx * chunkSize;
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    return end - start + 1;
  };

  let completedBytes = 0;
  for (const idx of completedSet) {
    completedBytes += chunkByteLength(idx);
  }

  if (
    completedSet.size === totalChunks &&
    existsSync(options.destPath) &&
    statSync(options.destPath).size === totalBytes
  ) {
    await flushSaveMeta(true);
    options.onProgress?.({
      downloadedBytes: totalBytes,
      totalBytes,
      speedBps: 0,
      etaSec: 0,
    });
    return true;
  }

  const openExisting =
    completedSet.size > 0 &&
    existsSync(options.destPath) &&
    statSync(options.destPath).size === totalBytes;
  const fh = await fsOpen(options.destPath, openExisting ? 'r+' : 'w+');

  try {
    if (!openExisting) {
      await fh.truncate(totalBytes);
      completedSet.clear();
      completedBytes = 0;
      metaDirty = true;
      await flushSaveMeta(false);
    }

    const pendingChunks: number[] = [];
    for (let i = 0; i < totalChunks; i += 1) {
      if (!completedSet.has(i)) pendingChunks.push(i);
    }

    const inFlightBytes = new Map<number, number>();
    let windowStartMs = Date.now();
    let windowStartBytes = completedBytes;
    let lastEmitMs = 0;

    const emitProgress = (force = false) => {
      if (!options.onProgress) return;
      const now = Date.now();
      if (!force && now - lastEmitMs < 150) return;
      let currentTotal = completedBytes;
      for (const v of inFlightBytes.values()) currentTotal += v;
      if (currentTotal > totalBytes) currentTotal = totalBytes;
      const elapsedSec = Math.max(0.05, (now - windowStartMs) / 1000);
      const speedBps = Math.max(0, Math.round((currentTotal - windowStartBytes) / elapsedSec));
      const remaining = totalBytes > currentTotal ? totalBytes - currentTotal : 0;
      const etaSec = speedBps > 0 ? Math.ceil(remaining / speedBps) : null;
      options.onProgress({
        downloadedBytes: currentTotal,
        totalBytes,
        speedBps,
        etaSec,
      });
      lastEmitMs = now;
      if (now - windowStartMs >= 3_000) {
        windowStartMs = now;
        windowStartBytes = currentTotal;
      }
    };

    emitProgress(true);

    let cursor = 0;
    let fatalError: Error | null = null;
    const runAbort = new AbortController();
    const onOuterAbort = () => runAbort.abort(outerSignal?.reason ?? new Error('Download aborted'));
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
    if (outerSignal?.aborted) {
      onOuterAbort();
    }

    const downloadOneChunk = async (chunkIdx: number): Promise<void> => {
      const start = chunkIdx * chunkSize;
      const end = Math.min(totalBytes - 1, start + chunkSize - 1);
      const expectedLen = end - start + 1;

      for (let attempt = 1; attempt <= maxChunkRetries; attempt += 1) {
        if (runAbort.signal.aborted) throw new Error('Download aborted');
        inFlightBytes.set(chunkIdx, 0);
        const chunkCtrl = new AbortController();
        const onRunAbort = () => chunkCtrl.abort();
        runAbort.signal.addEventListener('abort', onRunAbort, { once: true });
        let stallTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
          chunkCtrl.abort(new Error(`Range chunk ${chunkIdx} timed out`));
        }, chunkStallTimeoutMs);

        try {
          const res = await fetchFn(options.url, {
            headers: { Range: `bytes=${start}-${end}` },
            signal: chunkCtrl.signal,
          });
          if (res.status !== 206 || !res.body) {
            await res.body?.cancel().catch(() => undefined);
            throw new Error(`Range HTTP ${res.status}`);
          }
          const reader = (res.body as ReadableStream<Uint8Array>).getReader();
          let offset = start;
          let written = 0;
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              if (stallTimer) clearTimeout(stallTimer);
              stallTimer = setTimeout(() => {
                chunkCtrl.abort(new Error(`Range chunk ${chunkIdx} stalled`));
              }, chunkStallTimeoutMs);
              await fh.write(value, 0, value.byteLength, offset);
              offset += value.byteLength;
              written += value.byteLength;
              inFlightBytes.set(chunkIdx, written);
              emitProgress();
            }
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // Ignore
            }
          }
          if (written !== expectedLen) {
            throw new Error(`Incomplete chunk length (${written}/${expectedLen})`);
          }
          inFlightBytes.delete(chunkIdx);
          completedSet.add(chunkIdx);
          completedBytes += expectedLen;
          scheduleSaveMeta();
          emitProgress();
          return;
        } catch (err) {
          inFlightBytes.delete(chunkIdx);
          if (runAbort.signal.aborted || attempt >= maxChunkRetries) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          await new Promise((r) => setTimeout(r, 350 * attempt));
        } finally {
          if (stallTimer) clearTimeout(stallTimer);
          runAbort.signal.removeEventListener('abort', onRunAbort);
        }
      }
    };

    try {
      const workerCount = Math.min(concurrency, pendingChunks.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!fatalError && !runAbort.signal.aborted) {
            const nextPos = cursor;
            if (nextPos >= pendingChunks.length) break;
            cursor += 1;
            const chunkIdx = pendingChunks[nextPos]!;
            try {
              await downloadOneChunk(chunkIdx);
            } catch (err) {
              if (!fatalError) {
                fatalError = err instanceof Error ? err : new Error(String(err));
                runAbort.abort(fatalError);
              }
              break;
            }
          }
        }),
      );
    } finally {
      outerSignal?.removeEventListener('abort', onOuterAbort);
    }

    if (fatalError) {
      await flushSaveMeta(false);
      throw fatalError;
    }

    if (runAbort.signal.aborted || outerSignal?.aborted) {
      await flushSaveMeta(false);
      const reason = runAbort.signal.reason ?? outerSignal?.reason;
      throw reason instanceof Error ? reason : new Error('Download aborted');
    }

    if (completedSet.size !== totalChunks) {
      await flushSaveMeta(false);
      throw new Error(`Incomplete parallel download (${completedSet.size}/${totalChunks} chunks)`);
    }

    await flushSaveMeta(true);
    emitProgress(true);
    return true;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * Reuse a SHA-256-verified cached file or download across fallback URLs with
 * optional parallel HTTP Range support, checksum verification, `.part` cleanup,
 * and atomic promotion into `destPath`.
 */
export async function downloadVerifiedFile(
  options: DownloadVerifiedFileOptions,
): Promise<DownloadVerifiedFileResult> {
  mkdirSync(dirname(options.destPath), { recursive: true });
  const expectedSha256 = options.expectedSha256.toLowerCase();
  const expectedSizeBytes = options.expectedSizeBytes ?? 0;
  const partPath = `${options.destPath}.part`;
  const chunksMetaPath = `${partPath}.chunks.json`;
  const label = options.label ?? 'File';
  const cleanupPart = async () => {
    let firstErr: unknown = null;
    for (const target of [partPath, chunksMetaPath]) {
      try {
        await removeFileWithRetry(target);
      } catch (err) {
        firstErr ??= err;
      }
    }
    if (firstErr) {
      throw firstErr;
    }
  };
  const cleanupPartBestEffort = async () => {
    try {
      await cleanupPart();
    } catch {
      // Best-effort cleanup so a lingering lock never aborts candidate failover
    }
  };

  if (existsSync(options.destPath)) {
    const size = statSync(options.destPath).size;
    options.onVerifying?.({
      source: 'cache',
      filePath: options.destPath,
      downloadedBytes: size,
      totalBytes: size || expectedSizeBytes,
    });
    const actual = await computeFileSha256(options.destPath);
    if (actual === expectedSha256) {
      return { filePath: options.destPath, fromCache: true, sourceUrl: null, sizeBytes: size, sha256: actual };
    }
    await removeFileWithRetry(options.destPath);
  }

  const candidates = Array.from(new Set(options.urls.filter(Boolean)));
  let lastError: Error | null = null;
  const onProgress = (info: DownloadProgressInfo) => {
    options.onProgress?.(computeDownloadProgress(info, expectedSizeBytes));
  };

  for (const url of candidates) {
    await cleanupPartBestEffort();
    options.onSourceSelected?.({ url, totalBytes: expectedSizeBytes });

    try {
      const common = {
        url,
        destPath: partPath,
        fetchFn: options.fetchFn,
        stallTimeoutMs: options.stallTimeoutMs,
        signal: options.signal,
        expectedSizeBytes,
        onProgress,
      };
      let inlineSha256: string | undefined;
      let inlineBytes = 0;
      const usedParallel = options.parallel
        ? await downloadParallelRanges({ ...common, ...options.parallel })
        : false;
      if (!usedParallel) {
        await cleanupPart();
        const streamRes = await downloadSingleStream(common);
        inlineSha256 = streamRes.sha256;
        inlineBytes = streamRes.downloadedBytes;
      }

      const finalSize = statSync(partPath).size;
      options.onVerifying?.({
        source: 'download',
        filePath: partPath,
        downloadedBytes: finalSize,
        totalBytes: finalSize || expectedSizeBytes,
      });

      const actualSha =
        inlineSha256 && finalSize === inlineBytes ? inlineSha256 : await computeFileSha256(partPath);
      if (actualSha !== expectedSha256) {
        throw new Error(
          `${label} checksum mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
        );
      }

      await removeFileWithRetry(options.destPath);
      renameSync(partPath, options.destPath);
      await removeFileWithRetry(chunksMetaPath);
      return { filePath: options.destPath, fromCache: false, sourceUrl: url, sizeBytes: finalSize, sha256: actualSha };
    } catch (err) {
      await cleanupPartBestEffort();
      lastError = err instanceof Error ? err : new Error(String(err));
      if (options.signal?.aborted) throw lastError;
    }
  }

  throw lastError ?? new Error(`Failed to download ${label}`);
}
