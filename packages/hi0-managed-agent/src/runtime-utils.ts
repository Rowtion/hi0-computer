import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.length > 0 ? reason : 'The operation was aborted';
  return Object.assign(new Error(message), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === 'AbortError' || rec.code === 'ABORT_ERR';
}

export async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let firstError: unknown = null;
  let hasError = false;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  const runWorker = async () => {
    while (!hasError) {
      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx += 1;
      try {
        await worker(items[idx]!);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (hasError) {
    throw firstError;
  }
}
