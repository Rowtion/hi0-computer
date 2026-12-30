import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  openSync,
  readSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import * as zlib from 'node:zlib';
import { createAbortError, isAbortError } from '@hi0/managed-agent';
import { killProcessTree } from './platform.js';

const ARCHIVE_STREAM_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 16_384;
const CHILD_KILL_GRACE_MS = 200;

export function createZstdDecompressorStream(): NodeJS.ReadWriteStream {
  return zlib.createZstdDecompress({ chunkSize: ARCHIVE_STREAM_BUFFER_BYTES });
}

export function detectArchiveCompression(filePath: string): 'gzip' | 'zstd' | 'none' {
  if (existsSync(filePath)) {
    let fd: number | null = null;
    try {
      fd = openSync(filePath, 'r');
      const header = Buffer.alloc(4);
      const bytesRead = readSync(fd, header, 0, 4, 0);
      if (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) {
        return 'gzip';
      }
      if (
        bytesRead >= 4 &&
        header[0] === 0x28 &&
        header[1] === 0xb5 &&
        header[2] === 0x2f &&
        header[3] === 0xfd
      ) {
        return 'zstd';
      }
      return 'none';
    } catch {
      // Fall back to filename heuristic below
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore
        }
      }
    }
  }
  if (/\.(?:tar\.zst|tzst|vhdx\.zst)(?:\.part)?$/i.test(filePath)) {
    return 'zstd';
  }
  if (/\.(?:tar\.gz|tgz|vhdx\.gz)(?:\.part)?$/i.test(filePath)) {
    return 'gzip';
  }
  return 'none';
}

export interface StreamCompressedArchiveOptions {
  archivePath: string;
  compression: 'gzip' | 'zstd';
  spawnChild: () => ChildProcess;
  operationLabel: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStderrBytes?: number;
  decodeStderr?: (stderr: Buffer) => string;
}

export async function streamCompressedArchiveToChildStdin(
  options: StreamCompressedArchiveOptions,
): Promise<void> {
  const {
    archivePath,
    compression,
    spawnChild,
    operationLabel,
    timeoutMs,
    signal,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    decodeStderr = (buf: Buffer) => buf.toString('utf8'),
  } = options;

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const child = spawnChild();
  if (!child.stdin) {
    child.once('error', () => {
      // Ignore follow-up spawn errors after rejecting missing stdin
    });
    child.kill('SIGKILL');
    throw new Error(`${operationLabel} process missing writable stdin`);
  }

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderrBytes < maxStderrBytes) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      stderrChunks.push(buf);
      stderrBytes += buf.byteLength;
    }
  });
  // Drain stdout so the child process never blocks on a full pipe buffer
  child.stdout?.resume();

  let timedOut = false;
  let aborted = false;
  const pipeAbortController = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    pipeAbortController.abort(new Error(`${operationLabel} timed out after ${timeoutMs}ms`));
    killProcessTree(child, process.platform, { graceMs: CHILD_KILL_GRACE_MS });
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    pipeAbortController.abort(signal?.reason);
    killProcessTree(child, process.platform, { graceMs: CHILD_KILL_GRACE_MS });
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit, rejectExit) => {
      child.once('error', (err) => {
        pipeAbortController.abort(err);
        rejectExit(err);
      });
      child.once('close', (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
    },
  );
  // Prevent unhandledRejection if child emits 'error' before exitPromise is awaited
  exitPromise.catch(() => undefined);

  let pipeError: Error | null = null;
  try {
    await pipeline(
      createReadStream(archivePath, { highWaterMark: 1024 * 1024 }),
      compression === 'zstd'
        ? createZstdDecompressorStream()
        : createGunzip({ chunkSize: 1024 * 1024 }),
      child.stdin,
      { signal: pipeAbortController.signal },
    );
  } catch (err) {
    pipeError = err instanceof Error ? err : new Error(String(err));
    if (child.exitCode === null && !child.killed) {
      killProcessTree(child, process.platform, { graceMs: CHILD_KILL_GRACE_MS });
    }
  }

  let exitResult: { code: number | null; signal: NodeJS.Signals | null };
  try {
    exitResult = await exitPromise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  if (aborted || signal?.aborted) {
    throw createAbortError(signal?.reason);
  }
  if (timedOut) {
    throw new Error(`${operationLabel} timed out after ${timeoutMs}ms`);
  }
  if (exitResult.code !== 0) {
    const stderr = decodeStderr(Buffer.concat(stderrChunks)).trim();
    const detail =
      stderr ||
      pipeError?.message ||
      `exit code ${exitResult.code ?? exitResult.signal ?? 'unknown'}`;
    throw new Error(`${operationLabel} failed: ${detail}`);
  }
  if (pipeError) {
    throw pipeError;
  }
}

export class ArchiveChecksumMismatchError extends Error {
  readonly code = 'CHECKSUM_MISMATCH' as const;
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(expectedSha256: string, actualSha256: string) {
    super(`Archive SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256 || 'unknown'}`);
    this.name = 'ArchiveChecksumMismatchError';
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

async function computeRawArchiveSha256(archivePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(archivePath, { highWaterMark: ARCHIVE_STREAM_BUFFER_BYTES });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise());
    stream.on('error', rejectPromise);
  });
  return hash.digest('hex').toLowerCase();
}

/**
 * Single-pass archive verify-and-decompress (or verify-and-copy for uncompressed archives).
 * Hashes raw input archive bytes before decompression and removes `outputPath` immediately
 * if decompression fails or the computed SHA-256 does not match `expectedSha256`.
 */
export async function verifyAndDecompressArchiveToFile(options: {
  archivePath: string;
  outputPath: string;
  compression: 'gzip' | 'zstd' | 'none';
  expectedSha256?: string;
  signal?: AbortSignal;
}): Promise<{ sha256?: string }> {
  const { archivePath, outputPath, compression, signal } = options;
  const expectedSha = options.expectedSha256?.trim().toLowerCase() || '';

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  const hash = expectedSha ? createHash('sha256') : null;
  const hashTap = hash
    ? new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      })
    : null;

  const stages: Array<
    NodeJS.ReadableStream | NodeJS.ReadWriteStream | NodeJS.WritableStream
  > = [createReadStream(archivePath, { highWaterMark: ARCHIVE_STREAM_BUFFER_BYTES })];
  if (hashTap) {
    stages.push(hashTap);
  }
  if (compression === 'zstd') {
    stages.push(createZstdDecompressorStream());
  } else if (compression === 'gzip') {
    stages.push(createGunzip({ chunkSize: ARCHIVE_STREAM_BUFFER_BYTES }));
  }
  stages.push(createWriteStream(outputPath, { highWaterMark: ARCHIVE_STREAM_BUFFER_BYTES }));

  try {
    await pipeline(stages, { signal });
  } catch (err) {
    await rm(outputPath, { force: true }).catch(() => undefined);
    if (expectedSha && !signal?.aborted && !isAbortError(err)) {
      try {
        const actualSha = await computeRawArchiveSha256(archivePath);
        if (actualSha !== expectedSha) {
          throw new ArchiveChecksumMismatchError(expectedSha, actualSha);
        }
      } catch (verifyErr) {
        if (verifyErr instanceof ArchiveChecksumMismatchError) {
          throw verifyErr;
        }
      }
    }
    throw err;
  }

  if (hash) {
    const actualSha = hash.digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      await rm(outputPath, { force: true }).catch(() => undefined);
      throw new ArchiveChecksumMismatchError(expectedSha, actualSha);
    }
    return { sha256: actualSha };
  }
  return {};
}
