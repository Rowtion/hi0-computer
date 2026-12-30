import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';

export interface RequestAbortScope {
  readonly signal: AbortSignal;
  abort: (reason?: unknown) => void;
  cleanup: () => void;
}

export interface RequestAbortScopeOptions {
  onAbort?: (reason?: unknown) => void;
  reason?: unknown;
  registry?: Set<RequestAbortScope>;
}

/**
 * Tracks client disconnect / cancellation for an HTTP request-response pair.
 *
 * In Node.js 16+, `req` emits `'close'` as soon as the request body is consumed,
 * so POST handlers that read the body before streaming must observe `res.once('close')`
 * (guarded by `!res.writableEnded`) and `req.once('aborted')` instead of `req.on('close')`.
 */
export function createRequestAbortScope(
  req: IncomingMessage,
  res: ServerResponse,
  onAbortOrOptions?: ((reason?: unknown) => void) | RequestAbortScopeOptions,
): RequestAbortScope {
  const options: RequestAbortScopeOptions =
    typeof onAbortOrOptions === 'function'
      ? { onAbort: onAbortOrOptions }
      : (onAbortOrOptions ?? {});
  const { onAbort, reason: defaultReason, registry } = options;

  const controller = new AbortController();
  let cleanedUp = false;

  const triggerAbort = (abortReason?: unknown): void => {
    if (controller.signal.aborted) return;
    const effectiveReason = abortReason !== undefined ? abortReason : defaultReason;
    controller.abort(effectiveReason);
    onAbort?.(controller.signal.reason);
  };

  const onReqAborted = (): void => {
    triggerAbort();
  };

  const onResClose = (): void => {
    if (!res.writableEnded) {
      triggerAbort();
    }
  };

  const scope: RequestAbortScope = {
    signal: controller.signal,
    abort: (abortReason?: unknown) => {
      triggerAbort(abortReason);
    },
    cleanup: () => {
      if (cleanedUp) return;
      cleanedUp = true;
      req.off('aborted', onReqAborted);
      res.off('close', onResClose);
      registry?.delete(scope);
    },
  };

  if (req.aborted || (!res.writableEnded && res.destroyed)) {
    triggerAbort();
  } else {
    req.once('aborted', onReqAborted);
    res.once('close', onResClose);
    registry?.add(scope);
  }

  return scope;
}

export interface ManagedSseStreamOptions {
  heartbeatMs?: number;
  heartbeatFrame?: string;
  onCleanup?: (stream: ManagedSseStream) => void;
}

export interface ManagedSseStream {
  readonly closed: boolean;
  write: (chunk: string) => boolean;
  cleanup: (endResponse?: boolean) => void;
}

/**
 * Manages active Server-Sent Events (SSE) streams with guarded writes,
 * try/catch-protected unref'd heartbeats, idempotent teardown, and bulk shutdown.
 */
export class ManagedSseRegistry {
  private readonly streams = new Set<ManagedSseStream>();

  get size(): number {
    return this.streams.size;
  }

  register(
    req: IncomingMessage,
    res: ServerResponse,
    options: ManagedSseStreamOptions = {},
  ): ManagedSseStream {
    const heartbeatMs = options.heartbeatMs ?? 0;
    const heartbeatFrame = options.heartbeatFrame ?? ': ping\n\n';
    const onCleanup = options.onCleanup;

    let closed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = (endResponse = false): void => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      this.streams.delete(stream);
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      try {
        onCleanup?.(stream);
      } finally {
        if (endResponse && !res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            // Ignore broken socket during shutdown
          }
        }
      }
    };

    const onDisconnect = (): void => {
      cleanup(false);
    };

    const write = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup(false);
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup(false);
        return false;
      }
    };

    const stream: ManagedSseStream = {
      get closed(): boolean {
        return closed;
      },
      write,
      cleanup,
    };

    if (req.aborted || res.writableEnded || res.destroyed) {
      cleanup(false);
      return stream;
    }

    this.streams.add(stream);
    req.once('aborted', onDisconnect);
    res.once('close', onDisconnect);

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanup(false);
          return;
        }
        write(heartbeatFrame);
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    return stream;
  }

  closeAll(): void {
    for (const stream of [...this.streams]) {
      stream.cleanup(true);
    }
    this.streams.clear();
  }
}

export interface PipeFileToResponseOptions {
  method?: string;
  headers?: Record<string, string>;
  rangeHeader?: string;
  start?: number;
  end?: number;
}

export type PipeFileToResponseResult =
  | { ok: true; status: 200 | 206 | 416; totalSize: number }
  | { ok: false; code: 'not_found'; error: NodeJS.ErrnoException }
  | { ok: false; code: 'stat_error'; error: unknown };

function isNotFoundFsError(err: unknown): err is NodeJS.ErrnoException {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function pipeStreamToResponse(
  absPath: string,
  res: ServerResponse,
  streamOpts?: { start?: number; end?: number },
): void {
  const source =
    streamOpts && (streamOpts.start !== undefined || streamOpts.end !== undefined)
      ? createReadStream(absPath, streamOpts)
      : createReadStream(absPath);
  pipeline(source, res, (err) => {
    if (err && !res.destroyed) {
      res.destroy();
    }
  });
}

/**
 * Safely stats a file on disk and streams it (with optional HTTP Range support) to `res`.
 * Returns a structured `not_found` result on `ENOENT`/`ENOTDIR` or non-regular files,
 * and destroys `res` if the underlying `pipeline` fails mid-stream.
 */
export async function pipeFileToResponse(
  absPath: string,
  res: ServerResponse,
  rangeOpts?: PipeFileToResponseOptions,
): Promise<PipeFileToResponseResult> {
  let totalSize: number;
  try {
    const st = await stat(absPath);
    if (!st.isFile()) {
      return {
        ok: false,
        code: 'not_found',
        error: Object.assign(new Error('Not a regular file'), { code: 'ENOENT' }),
      };
    }
    totalSize = st.size;
  } catch (err) {
    if (isNotFoundFsError(err)) {
      return { ok: false, code: 'not_found', error: err };
    }
    return { ok: false, code: 'stat_error', error: err };
  }

  if (res.destroyed || res.writableEnded) {
    return { ok: true, status: 200, totalSize };
  }

  const method = (rangeOpts?.method ?? 'GET').toUpperCase();
  const baseHeaders = rangeOpts?.headers ?? {};
  const rawRange = typeof rangeOpts?.rangeHeader === 'string' ? rangeOpts.rangeHeader.trim() : '';
  const rangeMatch = rawRange ? /^bytes=(\d*)-(\d*)$/i.exec(rawRange) : null;

  if (rangeMatch && totalSize > 0 && (rangeMatch[1] !== '' || rangeMatch[2] !== '')) {
    let start: number;
    let end: number;
    if (rangeMatch[1] === '') {
      const suffix = Number(rangeMatch[2]);
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(rangeMatch[2]));
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start > end ||
      start >= totalSize
    ) {
      if (!res.headersSent) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
        });
      }
      res.end();
      return { ok: true, status: 416, totalSize };
    }
    const chunkLen = end - start + 1;
    if (!res.headersSent) {
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkLen),
      });
    }
    if (method === 'HEAD') {
      res.end();
    } else {
      pipeStreamToResponse(absPath, res, { start, end });
    }
    return { ok: true, status: 206, totalSize };
  }

  if (rangeOpts?.start !== undefined || rangeOpts?.end !== undefined) {
    const start = rangeOpts.start ?? 0;
    const end = rangeOpts.end ?? Math.max(0, totalSize - 1);
    if (totalSize === 0 || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end >= totalSize) {
      if (!res.headersSent) {
        res.writeHead(416, {
          ...baseHeaders,
          'Content-Range': `bytes */${totalSize}`,
        });
      }
      res.end();
      return { ok: true, status: 416, totalSize };
    }
    const chunkLen = end - start + 1;
    if (!res.headersSent) {
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(chunkLen),
      });
    }
    if (method === 'HEAD') {
      res.end();
    } else {
      pipeStreamToResponse(absPath, res, { start, end });
    }
    return { ok: true, status: 206, totalSize };
  }

  if (!res.headersSent) {
    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': baseHeaders['Content-Length'] ?? String(totalSize),
    });
  }
  if (method === 'HEAD') {
    res.end();
  } else {
    pipeStreamToResponse(absPath, res);
  }
  return { ok: true, status: 200, totalSize };
}
