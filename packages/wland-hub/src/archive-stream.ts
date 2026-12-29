import type { ChildProcess } from 'node:child_process';
import { closeSync, createReadStream, existsSync, openSync, readSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import * as zlib from 'node:zlib';
import { killProcessTree } from './platform.js';

const ARCHIVE_STREAM_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 16_384;
const CHILD_KILL_GRACE_MS = 200;

export function createAbortError(reason?: unknown): Error {
  return reason instanceof Error
    ? reason
    : Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
        code: 'ABORT_ERR',
      });
}

export function createZstdDecompressorStream(): NodeJS.ReadWriteStream {
  const fn = (
    zlib as unknown as {
      createZstdDecompress?: (options?: { chunkSize?: number }) => NodeJS.ReadWriteStream;
    }
  ).createZstdDecompress;
  if (typeof fn !== 'function') {
    throw new Error('Native zstd streaming requires Node.js >= 22.15.0');
  }
  return fn({ chunkSize: ARCHIVE_STREAM_BUFFER_BYTES });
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
