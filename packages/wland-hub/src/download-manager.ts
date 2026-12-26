import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import fsPromises, { open as fsOpen, writeFile as fsWriteFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { proxyFetch } from './proxy-fetch.js';

const RETRYABLE_FS_ERROR_CODES = new Set(['EBUSY', 'EPERM']);
const CLEANUP_RETRY_DELAYS_MS = [25, 50, 100, 150];
const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['range', 'accept']);
const DEFAULT_RELEASE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'dl.hi0.app',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

/**
 * Create an HTTPS-only release URL allowlist validator that rejects embedded
 * credentials, accepts official release CDN hosts, and allows `github.com`
 * release download paths matching `githubReleasePathPattern`.
 */
export function createHttpsReleaseUrlValidator(
  githubReleasePathPattern: RegExp,
  allowedHosts: ReadonlySet<string> = DEFAULT_RELEASE_DOWNLOAD_HOSTS,
): (rawUrl: string) => boolean {
  return (rawUrl: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch {
      return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (allowedHosts.has(host)) return true;
    if (host === 'github.com' && githubReleasePathPattern.test(parsed.pathname)) {
      return true;
    }
    return false;
  };
}

export class ChecksumMismatchError extends Error {
  readonly expected: string;
  readonly actual: string | null;
  readonly url: string;

  constructor(
    label: string,
    expected: string,
    actual: string | null,
    url: string,
    cause?: unknown,
  ) {
    const detail =
      actual === null
        ? `verification failed: ${cause instanceof Error ? cause.message : String(cause)}`
        : `mismatch (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`;
    super(`${label} checksum ${detail}`);
    this.name = 'ChecksumMismatchError';
    this.expected = expected;
    this.actual = actual;
    this.url = url;
  }
}

export class DownloadStaleError extends Error {
  constructor() {
    super('Download superseded by a newer run');
    this.name = 'DownloadStaleError';
  }
}

function readPartProgressBytes(partPath: string, chunksMetaPath: string): number {
  if (existsSync(chunksMetaPath)) {
    try {
      const saved = JSON.parse(readFileSync(chunksMetaPath, 'utf8')) as {
        totalBytes?: number;
        chunkSize?: number;
        done?: number[];
      };
      if (
        typeof saved.totalBytes === 'number' &&
        saved.totalBytes > 0 &&
        typeof saved.chunkSize === 'number' &&
        saved.chunkSize > 0 &&
        Array.isArray(saved.done)
      ) {
        let bytes = 0;
        for (const idx of saved.done) {
          if (Number.isInteger(idx) && idx >= 0) {
            const start = idx * saved.chunkSize;
            const end = Math.min(saved.totalBytes - 1, start + saved.chunkSize - 1);
            if (end >= start) bytes += end - start + 1;
          }
        }
        return bytes;
      }
    } catch {
      // Fall back to raw file size below
    }
  }
  return existsSync(partPath) ? statSync(partPath).size : 0;
}

class RedirectValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedirectValidationError';
  }
}

function isDisallowedIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return true;
  const octets = parts.map((p) => Number(p));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function isDisallowedIpv6(rawHost: string): boolean {
  const normalized = rawHost.toLowerCase().split('%')[0] ?? '';
  if (!normalized || normalized === '::' || normalized === '::1') return true;
  // IPv4-mapped IPv6 in dotted form: ::ffff:127.0.0.1
  const dottedMapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dottedMapped?.[1]) {
    return isDisallowedIpv4(dottedMapped[1]);
  }
  // IPv4-mapped IPv6 in WHATWG URL normalized hex-pair form: ::ffff:7f00:1
  const hexMapped = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped?.[1] && hexMapped[2]) {
    const hi = Number.parseInt(hexMapped[1], 16);
    const lo = Number.parseInt(hexMapped[2], 16);
    const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isDisallowedIpv4(ipv4);
  }
  const firstSegment = normalized.split(':')[0] ?? '';
  if (firstSegment.length > 0) {
    const firstWord = Number.parseInt(firstSegment, 16);
    if (!Number.isNaN(firstWord)) {
      if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
      if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
  }
  return false;
}

/**
 * Default fail-closed redirect policy used when callers omit `validateRedirectUrl`:
 * requires HTTPS without embedded credentials and blocks loopback, private, link-local,
 * unspecified, multicast, and internal/local hosts.
 */
function isSafeDefaultRedirectUrl(nextUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(nextUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (!host) return false;

  const ipVersion = isIP(host);
  if (ipVersion === 4) return !isDisallowedIpv4(host);
  if (ipVersion === 6) return !isDisallowedIpv6(host);

  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host === 'ip6-loopback' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    !host.includes('.')
  ) {
    return false;
  }
  return true;
}

function filterCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_SAFE_HEADERS.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

async function fetchWithRedirectGuard(options: {
  fetchFn: typeof fetch;
  url: string;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  signal?: AbortSignal;
  validateRedirectUrl?: (nextUrl: string) => boolean;
  maxRedirects?: number;
  onRedirectHop?: () => void;
}): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const validateRedirectUrl = options.validateRedirectUrl ?? isSafeDefaultRedirectUrl;
  let currentUrl = options.url;
  let currentHeaders = options.headers ? { ...options.headers } : {};

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const candidate = await options.fetchFn(currentUrl, {
      ...(options.method ? { method: options.method } : {}),
      redirect: 'manual',
      headers: Object.keys(currentHeaders).length > 0 ? currentHeaders : undefined,
      signal: options.signal,
    });
    if (REDIRECT_STATUS_CODES.has(candidate.status)) {
      await candidate.body?.cancel().catch(() => undefined);
      const location = candidate.headers.get('location');
      if (!location) {
        throw new RedirectValidationError(`HTTP ${candidate.status} redirect missing Location header`);
      }
      let nextParsed: URL;
      try {
        nextParsed = new URL(location, currentUrl);
      } catch {
        throw new RedirectValidationError(`HTTP ${candidate.status} redirect has invalid Location header`);
      }
      const resolvedNext = nextParsed.toString();
      if (!validateRedirectUrl(resolvedNext)) {
        throw new RedirectValidationError(`Redirect points to disallowed host: ${nextParsed.hostname}`);
      }
      const prevOrigin = new URL(currentUrl).origin;
      if (nextParsed.origin !== prevOrigin) {
        currentHeaders = filterCrossOriginHeaders(currentHeaders);
      }
      currentUrl = resolvedNext;
      options.onRedirectHop?.();
      continue;
    }
    return candidate;
  }
  throw new RedirectValidationError('Too many redirects while downloading');
}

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
  /** Optional redirect validator (defaults to HTTPS-only non-private/non-loopback policy; redirects are always followed manually up to `maxRedirects`). */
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
  /** Optional redirect validator (defaults to HTTPS-only non-private/non-loopback policy; redirects are always followed manually up to `maxRedirects`). */
  validateRedirectUrl?: (nextUrl: string) => boolean;
  maxRedirects?: number;
  /** Maximum in-memory bytes buffered for out-of-order inline SHA-256 hashing (defaults to min(32 MB, 4 chunks)). */
  maxInlineHashBufferBytes?: number;
  onProgress?: (info: DownloadProgressInfo) => void;
}

export interface DownloadParallelRangesResult {
  completed: boolean;
  downloadedBytes: number;
  sha256?: string;
}

export interface DownloadVerifiedFileOptions {
  urls: string[];
  destPath: string;
  /** Optional temporary download path (defaults to `${destPath}.part`). Set equal to `destPath` to download in-place without a post-verification rename. */
  partPath?: string;
  /** Expected lowercase/uppercase hex SHA-256 digest, or `null` to skip cache reuse and SHA-256 verification. */
  expectedSha256: string | null;
  expectedSizeBytes?: number;
  fetchFn?: typeof fetch;
  stallTimeoutMs?: number;
  signal?: AbortSignal;
  /** Enable single-stream HTTP Range resume from an existing partial file. */
  resume?: boolean;
  /** Maximum attempts per candidate URL with progress-aware backoff (defaults to 1). */
  maxUrlAutoResumes?: number;
  /** Preserve `.part` and `.chunks.json` across transient download errors/failover (still cleaned on checksum mismatch). */
  preservePartOnError?: boolean;
  /** Optional staleness predicate checked between attempts and before/after verification. */
  isStale?: () => boolean;
  /** Optional redirect validator forwarded to both parallel and single-stream downloads. */
  validateRedirectUrl?: (nextUrl: string) => boolean;
  maxRedirects?: number;
  parallel?: Omit<
    DownloadParallelRangesOptions,
    | 'url'
    | 'destPath'
    | 'fetchFn'
    | 'stallTimeoutMs'
    | 'signal'
    | 'expectedSizeBytes'
    | 'validateRedirectUrl'
    | 'maxRedirects'
    | 'onProgress'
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
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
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

  const fetchGuarded = (startUrl: string, headers: Record<string, string>): Promise<Response> =>
    fetchWithRedirectGuard({
      fetchFn,
      url: startUrl,
      headers,
      signal: reqController.signal,
      validateRedirectUrl: options.validateRedirectUrl,
      maxRedirects: options.maxRedirects,
      onRedirectHop: resetStallTimer,
    });

  resetStallTimer();
  let res: Response;
  try {
    const headers: Record<string, string> = {};
    if (resume && existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }
    res = await fetchGuarded(options.url, headers);
    if (resume && res.status === 416 && existingBytes > 0) {
      await removeFileWithRetry(options.destPath);
      existingBytes = 0;
      res = await fetchGuarded(options.url, {});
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
 * Returns `{ completed: true, downloadedBytes, sha256? }` when parallel download completed
 * (with inline `sha256` on fresh non-resumed downloads), or `{ completed: false, downloadedBytes: 0 }`
 * to fall back to single-stream download.
 */
export async function downloadParallelRanges(
  options: DownloadParallelRangesOptions,
): Promise<DownloadParallelRangesResult> {
  const fetchFn = options.fetchFn ?? proxyFetch;
  const minParallelBytes = options.minParallelBytes ?? 16 * 1024 * 1024;
  const chunkSize = options.chunkSizeBytes ?? 8 * 1024 * 1024;
  const concurrency = Math.max(1, options.concurrency ?? 6);
  const maxChunkRetries = Math.max(1, options.maxChunkRetries ?? 6);
  const stallTimeoutMs = options.stallTimeoutMs ?? 30_000;
  const chunkStallTimeoutMs = Math.min(stallTimeoutMs, 25_000);
  const outerSignal = options.signal;
  const matchUrlInMeta = options.matchUrlInMeta !== false;
  const maxHashBufferBytes = Math.max(
    0,
    options.maxInlineHashBufferBytes ?? Math.min(32 * 1024 * 1024, chunkSize * 4),
  );

  if (outerSignal?.aborted) {
    throw outerSignal.reason instanceof Error
      ? outerSignal.reason
      : new Error('Download aborted');
  }
  if (
    options.expectedSizeBytes !== undefined &&
    options.expectedSizeBytes > 0 &&
    options.expectedSizeBytes < minParallelBytes
  ) {
    return { completed: false, downloadedBytes: 0 };
  }

  let totalBytes = options.expectedSizeBytes ?? 0;
  try {
    const headCtrl = new AbortController();
    let headTimer: ReturnType<typeof setTimeout> | null = null;
    const resetHeadTimer = () => {
      if (headTimer) clearTimeout(headTimer);
      headTimer = setTimeout(() => headCtrl.abort(), 8_000);
    };
    resetHeadTimer();
    const onAbort = () => headCtrl.abort();
    outerSignal?.addEventListener('abort', onAbort, { once: true });
    try {
      const headRes = await fetchWithRedirectGuard({
        fetchFn,
        url: options.url,
        method: 'HEAD',
        signal: headCtrl.signal,
        validateRedirectUrl: options.validateRedirectUrl,
        maxRedirects: options.maxRedirects,
        onRedirectHop: resetHeadTimer,
      });
      if (!headRes.ok) return { completed: false, downloadedBytes: 0 };
      const acceptRanges = (headRes.headers.get('accept-ranges') || '').toLowerCase();
      const headerLen = Number(headRes.headers.get('content-length') || 0);
      if (!acceptRanges.includes('bytes')) return { completed: false, downloadedBytes: 0 };
      if (headerLen > 0) totalBytes = headerLen;
      if (totalBytes <= 0 || totalBytes < minParallelBytes) {
        return { completed: false, downloadedBytes: 0 };
      }
    } finally {
      if (headTimer) clearTimeout(headTimer);
      outerSignal?.removeEventListener('abort', onAbort);
    }
  } catch (err) {
    if (err instanceof RedirectValidationError) {
      throw err;
    }
    if (outerSignal?.aborted) {
      throw outerSignal.reason instanceof Error
        ? outerSignal.reason
        : err instanceof Error
          ? err
          : new Error('Download aborted');
    }
    return { completed: false, downloadedBytes: 0 };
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
    return { completed: true, downloadedBytes: totalBytes };
  }

  if (outerSignal?.aborted) {
    throw outerSignal.reason instanceof Error
      ? outerSignal.reason
      : new Error('Download aborted');
  }

  const openExisting =
    completedSet.size > 0 &&
    existsSync(options.destPath) &&
    statSync(options.destPath).size === totalBytes;
  const fh = await fsOpen(options.destPath, openExisting ? 'r+' : 'w+');

  // Compute SHA-256 inline strictly in chunk-index order for fresh non-resumed downloads.
  // Resumed downloads omit sha256 so callers verify the full file from disk.
  const inlineHash = !openExisting ? createHash('sha256') : null;
  let inlineHashInvalidated = false;
  let nextHashChunkIdx = 0;
  const bufferedChunks = new Map<number, Buffer>();
  const spilledChunks = new Set<number>();
  let bufferedBytes = 0;
  let hashDrainPromise: Promise<void> | null = null;
  let hashDrainNeeded = false;

  const readChunkAndHash = async (chunkIdx: number): Promise<void> => {
    const start = chunkIdx * chunkSize;
    const expectedLen = chunkByteLength(chunkIdx);
    const readBuf = Buffer.allocUnsafe(Math.min(expectedLen, 1024 * 1024));
    let remaining = expectedLen;
    let pos = start;
    while (remaining > 0) {
      const toRead = Math.min(remaining, readBuf.byteLength);
      const { bytesRead } = await fh.read(readBuf, 0, toRead, pos);
      if (bytesRead <= 0) {
        inlineHashInvalidated = true;
        return;
      }
      inlineHash!.update(readBuf.subarray(0, bytesRead));
      pos += bytesRead;
      remaining -= bytesRead;
    }
  };

  const runHashDrain = async (): Promise<void> => {
    try {
      while (hashDrainNeeded && !inlineHashInvalidated) {
        hashDrainNeeded = false;
        while (nextHashChunkIdx < totalChunks && !inlineHashInvalidated) {
          const buf = bufferedChunks.get(nextHashChunkIdx);
          if (buf) {
            bufferedChunks.delete(nextHashChunkIdx);
            bufferedBytes -= buf.byteLength;
            inlineHash!.update(buf);
            nextHashChunkIdx += 1;
            continue;
          }
          if (spilledChunks.has(nextHashChunkIdx)) {
            spilledChunks.delete(nextHashChunkIdx);
            await readChunkAndHash(nextHashChunkIdx);
            if (inlineHashInvalidated) break;
            nextHashChunkIdx += 1;
            continue;
          }
          break;
        }
      }
    } catch {
      inlineHashInvalidated = true;
    }
  };

  const triggerHashDrain = (): Promise<void> => {
    if (!inlineHash || inlineHashInvalidated) return Promise.resolve();
    hashDrainNeeded = true;
    if (hashDrainPromise) return hashDrainPromise;
    const start = (): Promise<void> => {
      const p = runHashDrain().then(() => {
        if (hashDrainNeeded && !inlineHashInvalidated) {
          return start();
        }
        hashDrainPromise = null;
      });
      hashDrainPromise = p;
      return p;
    };
    return start();
  };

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
        let chunkBuffer: Buffer | null = null;
        let reservedBytes = 0;
        if (inlineHash && !inlineHashInvalidated) {
          if (chunkIdx < nextHashChunkIdx) {
            inlineHashInvalidated = true;
          } else if (bufferedBytes + expectedLen <= maxHashBufferBytes) {
            chunkBuffer = Buffer.allocUnsafe(expectedLen);
            reservedBytes = expectedLen;
            bufferedBytes += reservedBytes;
          }
        }
        const chunkCtrl = new AbortController();
        const onRunAbort = () => chunkCtrl.abort();
        runAbort.signal.addEventListener('abort', onRunAbort, { once: true });
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        const resetChunkStallTimer = (reason: string) => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            chunkCtrl.abort(new Error(reason));
          }, chunkStallTimeoutMs);
        };
        resetChunkStallTimer(`Range chunk ${chunkIdx} timed out`);

        try {
          const res = await fetchWithRedirectGuard({
            fetchFn,
            url: options.url,
            headers: { Range: `bytes=${start}-${end}` },
            signal: chunkCtrl.signal,
            validateRedirectUrl: options.validateRedirectUrl,
            maxRedirects: options.maxRedirects,
            onRedirectHop: () => resetChunkStallTimer(`Range chunk ${chunkIdx} timed out`),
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
              resetChunkStallTimer(`Range chunk ${chunkIdx} stalled`);
              await fh.write(value, 0, value.byteLength, offset);
              if (chunkBuffer) {
                if (written + value.byteLength <= expectedLen) {
                  chunkBuffer.set(value, written);
                } else {
                  bufferedBytes -= reservedBytes;
                  reservedBytes = 0;
                  chunkBuffer = null;
                }
              }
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
          if (inlineHash && !inlineHashInvalidated) {
            if (chunkIdx < nextHashChunkIdx) {
              inlineHashInvalidated = true;
            } else if (chunkBuffer) {
              bufferedChunks.set(chunkIdx, chunkBuffer);
              chunkBuffer = null;
              reservedBytes = 0;
            } else {
              spilledChunks.add(chunkIdx);
            }
            void triggerHashDrain();
          }
          scheduleSaveMeta();
          emitProgress();
          return;
        } catch (err) {
          inFlightBytes.delete(chunkIdx);
          if (
            err instanceof RedirectValidationError ||
            runAbort.signal.aborted ||
            attempt >= maxChunkRetries
          ) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          await new Promise((r) => setTimeout(r, 350 * attempt));
        } finally {
          if (reservedBytes > 0) {
            bufferedBytes -= reservedBytes;
            reservedBytes = 0;
            chunkBuffer = null;
          }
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

    await triggerHashDrain();
    await flushSaveMeta(true);
    emitProgress(true);
    const sha256 =
      inlineHash && !inlineHashInvalidated && nextHashChunkIdx === totalChunks
        ? inlineHash.digest('hex').toLowerCase()
        : undefined;
    return {
      completed: true,
      downloadedBytes: totalBytes,
      ...(sha256 ? { sha256 } : {}),
    };
  } finally {
    const pendingDrain = hashDrainPromise as Promise<void> | null;
    if (pendingDrain) {
      await pendingDrain.catch(() => undefined);
    }
    bufferedChunks.clear();
    spilledChunks.clear();
    bufferedBytes = 0;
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
  const expectedSha256 = options.expectedSha256?.trim().toLowerCase() || null;
  const expectedSizeBytes = options.expectedSizeBytes ?? 0;
  const partPath = options.partPath ?? `${options.destPath}.part`;
  const inPlace = partPath === options.destPath;
  const chunksMetaPath = `${partPath}.chunks.json`;
  const label = options.label ?? 'File';
  const resume = Boolean(options.resume);
  const preservePartOnError = Boolean(options.preservePartOnError);
  const maxUrlAutoResumes = Math.max(1, options.maxUrlAutoResumes ?? 1);
  const checkStale = (): void => {
    if (options.isStale?.()) {
      throw new DownloadStaleError();
    }
  };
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

  checkStale();

  if (expectedSha256 && existsSync(options.destPath)) {
    const size = statSync(options.destPath).size;
    const shouldCheckCache = !inPlace || (size > 0 && (!expectedSizeBytes || size === expectedSizeBytes));
    if (shouldCheckCache) {
      options.onVerifying?.({
        source: 'cache',
        filePath: options.destPath,
        downloadedBytes: size,
        totalBytes: size || expectedSizeBytes,
      });
      const actual = await computeFileSha256(options.destPath);
      checkStale();
      if (actual === expectedSha256) {
        return { filePath: options.destPath, fromCache: true, sourceUrl: null, sizeBytes: size, sha256: actual };
      }
      if (inPlace) {
        if (expectedSizeBytes > 0 && size === expectedSizeBytes) {
          await cleanupPartBestEffort();
        }
      } else if (!preservePartOnError) {
        await removeFileWithRetry(options.destPath);
      }
    }
  }

  const candidates = Array.from(new Set(options.urls.filter(Boolean)));
  let lastError: Error | null = null;
  const onProgress = (info: DownloadProgressInfo) => {
    options.onProgress?.(computeDownloadProgress(info, expectedSizeBytes));
  };

  for (const url of candidates) {
    checkStale();
    if (!preservePartOnError) {
      await cleanupPartBestEffort();
    }
    options.onSourceSelected?.({ url, totalBytes: expectedSizeBytes });

    for (let attempt = 1; attempt <= maxUrlAutoResumes; attempt += 1) {
      checkStale();
      if (options.signal?.aborted) {
        throw lastError ?? new Error('Download aborted');
      }
      const beforeBytes = maxUrlAutoResumes > 1 ? readPartProgressBytes(partPath, chunksMetaPath) : 0;

      try {
        const common = {
          url,
          destPath: partPath,
          fetchFn: options.fetchFn,
          stallTimeoutMs: options.stallTimeoutMs,
          signal: options.signal,
          expectedSizeBytes,
          validateRedirectUrl: options.validateRedirectUrl,
          maxRedirects: options.maxRedirects,
          onProgress,
        };
        let inlineSha256: string | undefined;
        let inlineBytes = 0;
        const parallelRes = options.parallel
          ? await downloadParallelRanges({ ...common, ...options.parallel })
          : null;
        if (parallelRes?.completed) {
          inlineSha256 = parallelRes.sha256;
          inlineBytes = parallelRes.downloadedBytes;
        } else {
          if (!resume && !preservePartOnError) {
            await cleanupPart();
          }
          const streamRes = await downloadSingleStream({ ...common, resume });
          if (resume && streamRes.totalBytes > 0 && streamRes.downloadedBytes < streamRes.totalBytes) {
            throw new Error(`Incomplete download (${streamRes.downloadedBytes}/${streamRes.totalBytes})`);
          }
          inlineSha256 = streamRes.sha256;
          inlineBytes = streamRes.downloadedBytes;
        }

        checkStale();

        const finalSize = statSync(partPath).size;
        let actualSha = '';
        if (expectedSha256) {
          options.onVerifying?.({
            source: 'download',
            filePath: partPath,
            downloadedBytes: finalSize,
            totalBytes: finalSize || expectedSizeBytes,
          });

          try {
            const verifiedSize = statSync(partPath).size;
            actualSha =
              inlineSha256 && verifiedSize === inlineBytes
                ? inlineSha256
                : await computeFileSha256(partPath);
          } catch (verifyErr) {
            checkStale();
            throw new ChecksumMismatchError(label, expectedSha256, null, url, verifyErr);
          }
          checkStale();
          if (actualSha !== expectedSha256) {
            await cleanupPartBestEffort();
            throw new ChecksumMismatchError(label, expectedSha256, actualSha, url);
          }
        } else {
          actualSha = inlineSha256 ?? '';
        }

        if (!inPlace) {
          await removeFileWithRetry(options.destPath);
          renameSync(partPath, options.destPath);
          await removeFileWithRetry(chunksMetaPath);
        }
        return { filePath: options.destPath, fromCache: false, sourceUrl: url, sizeBytes: finalSize, sha256: actualSha };
      } catch (err) {
        if (err instanceof DownloadStaleError || options.isStale?.()) {
          throw err instanceof DownloadStaleError ? err : new DownloadStaleError();
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        if (err instanceof ChecksumMismatchError) {
          if (!preservePartOnError) {
            await cleanupPartBestEffort();
          }
          break;
        }
        if (options.signal?.aborted) {
          if (!preservePartOnError) {
            await cleanupPartBestEffort();
          }
          throw lastError;
        }
        if (attempt < maxUrlAutoResumes) {
          const afterBytes = readPartProgressBytes(partPath, chunksMetaPath);
          const madeProgress = afterBytes > beforeBytes;
          if (madeProgress || (candidates.length === 1 && attempt === 1)) {
            await new Promise((r) => setTimeout(r, 400 * attempt));
            continue;
          }
        }
        if (!preservePartOnError) {
          await cleanupPartBestEffort();
        }
        break;
      }
    }
  }

  throw lastError ?? new Error(`Failed to download ${label}`);
}
