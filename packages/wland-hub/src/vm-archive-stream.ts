import type { ChildProcess } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { killProcessTree } from './platform.js';

export interface StreamDecompressedArchiveOptions {
  archivePath: string;
  child: ChildProcess;
  decompressor: NodeJS.ReadWriteStream;
  commandLabel: string;
  timeoutMs: number;
  maxStderrBytes: number;
  decodeStderr?: (stderr: Buffer) => string;
  signal?: AbortSignal;
}

export function createAbortError(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
        code: 'ABORT_ERR',
      });
}

export async function streamDecompressedArchiveToChildStdin(
  options: StreamDecompressedArchiveOptions,
): Promise<void> {
  const {
    archivePath,
    child,
    decompressor,
    commandLabel,
    timeoutMs,
    maxStderrBytes,
    decodeStderr,
    signal,
  } = options;

  if (!child.stdin) {
    child.kill('SIGKILL');
    throw new Error(`${commandLabel} process missing writable stdin`);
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
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child, process.platform, { graceMs: 200 });
  }, timeoutMs);

  const onAbort = () => {
    aborted = true;
    killProcessTree(child, process.platform, { graceMs: 200 });
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit, rejectExit) => {
      child.once('error', rejectExit);
      child.once('close', (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
    },
  );

  let pipeError: Error | null = null;
  try {
    await pipeline(
      createReadStream(archivePath, { highWaterMark: 1024 * 1024 }),
      decompressor,
      child.stdin,
      ...(signal ? [{ signal }] : []),
    );
  } catch (err) {
    pipeError = err instanceof Error ? err : new Error(String(err));
    if (child.exitCode === null && !child.killed) {
      killProcessTree(child, process.platform, { graceMs: 200 });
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
    throw new Error(`${commandLabel} timed out after ${timeoutMs}ms`);
  }
  if (exitResult.code !== 0) {
    const decode = decodeStderr ?? ((buf: Buffer) => buf.toString('utf8'));
    const stderr = decode(Buffer.concat(stderrChunks)).trim();
    const detail =
      stderr ||
      pipeError?.message ||
      `exit code ${exitResult.code ?? exitResult.signal ?? 'unknown'}`;
    throw new Error(`${commandLabel} failed: ${detail}`);
  }
  if (pipeError) {
    throw pipeError;
  }
}
