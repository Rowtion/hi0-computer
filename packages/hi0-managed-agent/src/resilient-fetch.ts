import type { FxFetch } from 'libfx';

export const DEFAULT_LLM_HEADER_TIMEOUT_MS = 30_000;
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 45_000;
export const DEFAULT_LLM_MAX_RETRIES = 3;
export const DEFAULT_LLM_INITIAL_BACKOFF_MS = 500;
export const DEFAULT_LLM_MAX_BACKOFF_MS = 15_000;

const RETRYABLE_HTTP_STATUS_CODES = new Set<number>([429, 500, 502, 503, 504]);

const TRANSIENT_NETWORK_ERROR_CODES = new Set<string>([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const RESILIENT_FETCH_BRAND = Symbol.for('hi0.managedAgent.resilientFetch');
const IDLE_WATCHDOG_STREAM_BRAND = Symbol.for('hi0.managedAgent.idleWatchdogStream');
const REQUEST_STREAM_IDLE_TIMEOUT_OVERRIDE = Symbol.for(
  'hi0.managedAgent.requestStreamIdleTimeoutMs',
);

export type LlmFetchTimeoutKind = 'header' | 'stream_idle';

export class LlmFetchTimeoutError extends Error {
  readonly code: 'LLM_FETCH_HEADER_TIMEOUT' | 'LLM_FETCH_STREAM_IDLE_TIMEOUT';
  readonly kind: LlmFetchTimeoutKind;
  readonly timeoutMs: number;
  readonly attempt?: number;

  constructor(
    kind: LlmFetchTimeoutKind,
    timeoutMs: number,
    detail?: string,
    attempt?: number,
  ) {
    const label = kind === 'header' ? 'header timeout' : 'stream idle timeout';
    super(
      detail
        ? `LLM ${label} after ${timeoutMs}ms (${detail})`
        : `LLM ${label} after ${timeoutMs}ms`,
    );
    this.name = 'LlmFetchTimeoutError';
    this.kind = kind;
    this.code =
      kind === 'header'
        ? 'LLM_FETCH_HEADER_TIMEOUT'
        : 'LLM_FETCH_STREAM_IDLE_TIMEOUT';
    this.timeoutMs = timeoutMs;
    this.attempt = attempt;
  }
}

export type ResilientFetchDiagnosticEvent =
  | {
      type: 'retry';
      url: string;
      attempt: number;
      maxRetries: number;
      delayMs: number;
      reason: string;
      status?: number;
    }
  | {
      type: 'header_timeout';
      url: string;
      attempt: number;
      timeoutMs: number;
    }
  | {
      type: 'stream_idle_timeout';
      url: string;
      timeoutMs: number;
    }
  | {
      type: 'json_parse_error';
      url: string;
      status: number;
      error: string;
      bodyLength: number;
    }
  | {
      type: 'stream_truncated';
      url: string;
      reason: string;
      openBlockCount: number;
      sawMessageStop: boolean;
    };

export interface ResilientFetchOptions {
  /** Timeout in ms waiting for response headers (default 30_000 ms). Set 0 to disable. */
  headerTimeoutMs?: number;
  /** Per-chunk idle timeout in ms while reading streaming response bodies (default 45_000 ms). Set 0 to disable. */
  streamIdleTimeoutMs?: number;
  /** Maximum number of pre-stream retries on transient errors (default 3). */
  maxRetries?: number;
  /** Initial exponential backoff delay in ms when Retry-After is absent (default 500 ms). */
  initialBackoffMs?: number;
  /** Upper bound in ms for both Retry-After and exponential backoff delays (default 15_000 ms). */
  maxBackoffMs?: number;
  /** Optional lightweight secret-safe diagnostic hook. */
  onDiagnostic?: (event: ResilientFetchDiagnosticEvent) => void;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional RNG override returning [0, 1) for deterministic jitter tests. */
  random?: () => number;
  /** Optional sleep override for fast deterministic tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type BrandedFxFetch = FxFetch & { [RESILIENT_FETCH_BRAND]?: true };
type BrandedIdleWatchdogStream = ReadableStream<Uint8Array> & {
  [IDLE_WATCHDOG_STREAM_BRAND]?: number;
};
type InternalResilientRequestInit = RequestInit & {
  [REQUEST_STREAM_IDLE_TIMEOUT_OVERRIDE]?: number;
};

export function isResilientFetch(fn: unknown): fn is FxFetch {
  return typeof fn === 'function' && Boolean((fn as BrandedFxFetch)[RESILIENT_FETCH_BRAND]);
}

/**
 * Returns the configured per-chunk idle watchdog timeout (in ms) when `stream` was wrapped by
 * `wrapStreamWithIdleWatchdog`, or `null` if the stream is not branded as watched.
 */
export function getStreamIdleWatchdogTimeoutMs(stream: unknown): number | null {
  if (!stream || typeof stream !== 'object') return null;
  const timeoutMs = (stream as BrandedIdleWatchdogStream)[IDLE_WATCHDOG_STREAM_BRAND];
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : null;
}

/**
 * Returns `true` when `stream` was returned by `wrapStreamWithIdleWatchdog`.
 */
export function isStreamWatchedWithIdleWatchdog(stream: unknown): boolean {
  return getStreamIdleWatchdogTimeoutMs(stream) !== null;
}

/**
 * Attaches an internal per-request `streamIdleTimeoutMs` override consumed by
 * `createResilientFetch` and stripped before forwarding to the underlying transport.
 */
export function attachStreamIdleTimeoutOverride(
  init: RequestInit,
  streamIdleTimeoutMs: number,
): RequestInit {
  const next: InternalResilientRequestInit = { ...init };
  next[REQUEST_STREAM_IDLE_TIMEOUT_OVERRIDE] = Math.max(0, streamIdleTimeoutMs);
  return next;
}

/**
 * Strips query strings (e.g. `?key=...`) and userinfo so diagnostic logs never leak secrets.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const noQuery = rawUrl.split('?')[0] ?? rawUrl;
    return noQuery.slice(0, 120);
  }
}

function extractUrlString(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === 'object' && 'url' in input) {
    const u = (input as { url?: unknown }).url;
    if (typeof u === 'string') return u;
  }
  return '';
}

function createAbortError(message = 'The operation was aborted.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === 'AbortError' || rec.code === 'ABORT_ERR';
}

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUS_CODES.has(status);
}

export function isRetryableFetchError(err: unknown): boolean {
  if (err instanceof LlmFetchTimeoutError) {
    return err.kind === 'header';
  }
  if (isAbortError(err)) {
    return false;
  }
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (typeof rec.code === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(rec.code)) {
    return true;
  }
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && TRANSIENT_NETWORK_ERROR_CODES.has(causeCode)) {
      return true;
    }
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (typeof rec.message === 'string') {
    return /fetch failed|network|socket hang up|econnreset|econnrefused|etimedout|eai_again|epipe|tls|handshake/i.test(
      rec.message,
    );
  }
  return false;
}

/**
 * Parses numeric seconds or HTTP-date `Retry-After` header into milliseconds,
 * clamped to `[0, maxBackoffMs]`. Returns `null` if missing or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
  maxBackoffMs: number,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxBackoffMs, Math.round(seconds * 1000));
    }
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = Math.max(0, parsedDateMs - nowMs);
    return Math.min(maxBackoffMs, Math.round(deltaMs));
  }

  return null;
}

function computeExponentialBackoffMs(
  attempt: number,
  initialBackoffMs: number,
  maxBackoffMs: number,
  random: () => number,
): number {
  const base = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, attempt));
  const rawRand = random();
  const clampedRand = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
  // Bounded jitter in [0.75x, 1.25x], capped by maxBackoffMs.
  const jittered = Math.round(base * (0.75 + clampedRand * 0.5));
  return Math.max(0, Math.min(maxBackoffMs, jittered));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? createAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  customSleep: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined,
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? createAbortError();
  }
  if (!customSleep) {
    await defaultSleep(ms, signal);
    return;
  }
  if (!signal) {
    await customSleep(ms, undefined);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(signal.reason ?? createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => customSleep(ms, signal))
      .then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
  });
}

function isReplayableBody(body: RequestInit['body']): boolean {
  if (body == null) return true;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return false;
  }
  return true;
}

export interface ReadWithIdleTimeoutOptions {
  signal?: AbortSignal;
  label?: string;
  onTimeout?: (error: LlmFetchTimeoutError) => void;
}

export type StreamReadResult<T> = Awaited<
  ReturnType<ReadableStreamDefaultReader<T>['read']>
>;

/**
 * Awaits `reader.read()` with a per-chunk idle watchdog timer (`timer.unref?.()`).
 * When no chunk arrives within `idleTimeoutMs`, cancels `reader` and rejects with
 * `LlmFetchTimeoutError('stream_idle', ...)`.
 */
export async function readWithIdleTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  idleTimeoutMs: number,
  options: ReadWithIdleTimeoutOptions = {},
): Promise<StreamReadResult<T>> {
  const { signal, label, onTimeout } = options;
  if (signal?.aborted) {
    const abortErr = signal.reason ?? createAbortError();
    void reader.cancel(abortErr).catch(() => {});
    throw abortErr;
  }
  if (!(idleTimeoutMs > 0) || !Number.isFinite(idleTimeoutMs)) {
    return reader.read();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  return new Promise<StreamReadResult<T>>((resolve, reject) => {
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = signal?.reason ?? createAbortError();
      void reader.cancel(abortErr).catch(() => {});
      reject(abortErr);
    };

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const timeoutErr = new LlmFetchTimeoutError('stream_idle', idleTimeoutMs, label);
      try {
        onTimeout?.(timeoutErr);
      } catch {
        // Never allow diagnostic callback errors to mask timeout error.
      }
      void reader.cancel(timeoutErr).catch(() => {});
      reject(timeoutErr);
    }, idleTimeoutMs);
    timer.unref?.();

    signal?.addEventListener('abort', onAbort, { once: true });

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export interface WrapStreamWithIdleWatchdogOptions {
  idleTimeoutMs: number;
  signal?: AbortSignal;
  label?: string;
  onTimeout?: (error: LlmFetchTimeoutError) => void;
  onAbort?: (reason?: unknown) => void;
  onComplete?: () => void;
}

/**
 * Wraps a `ReadableStream<Uint8Array>` so every `pull()` enforces a per-chunk idle
 * watchdog timeout, cancelling the upstream reader and erroring the stream on stall.
 */
export function wrapStreamWithIdleWatchdog(
  upstreamBody: ReadableStream<Uint8Array>,
  options: WrapStreamWithIdleWatchdogOptions,
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  let completed = false;
  let aborted = false;
  const markComplete = () => {
    if (completed) return;
    completed = true;
    options.onComplete?.();
  };
  const notifyAbort = (reason?: unknown) => {
    if (aborted) return;
    aborted = true;
    try {
      options.onAbort?.(reason);
    } catch {
      // Never allow abort callback errors to mask stream error delivery.
    }
  };

  const watched: BrandedIdleWatchdogStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await readWithIdleTimeout(reader, options.idleTimeoutMs, {
          signal: options.signal,
          label: options.label,
          onTimeout: (timeoutErr) => {
            notifyAbort(timeoutErr);
            options.onTimeout?.(timeoutErr);
          },
        });
        if (done) {
          markComplete();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        markComplete();
        notifyAbort(err);
        void reader.cancel(err).catch(() => {});
        controller.error(err);
      }
    },
    async cancel(reason) {
      markComplete();
      notifyAbort(reason);
      await reader.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: 0 });
  watched[IDLE_WATCHDOG_STREAM_BRAND] = options.idleTimeoutMs;
  return watched;
}

/**
 * Creates a zero-dependency resilient `FxFetch` wrapper with deterministic header timeouts,
 * bounded pre-stream retries (429/5xx/network/header-timeout with Retry-After + jitter),
 * caller AbortSignal forwarding, and per-chunk stream idle watchdogs.
 */
export function createResilientFetch(
  baseFetch?: typeof fetch | FxFetch,
  options: ResilientFetchOptions = {},
): FxFetch {
  const underlying: FxFetch = baseFetch
    ? (input, init) => (baseFetch as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);

  const headerTimeoutMs =
    options.headerTimeoutMs !== undefined
      ? Math.max(0, options.headerTimeoutMs)
      : DEFAULT_LLM_HEADER_TIMEOUT_MS;
  const streamIdleTimeoutMs =
    options.streamIdleTimeoutMs !== undefined
      ? Math.max(0, options.streamIdleTimeoutMs)
      : DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS;
  const configuredMaxRetries =
    options.maxRetries !== undefined
      ? Math.max(0, Math.floor(options.maxRetries))
      : DEFAULT_LLM_MAX_RETRIES;
  const initialBackoffMs =
    options.initialBackoffMs !== undefined
      ? Math.max(0, options.initialBackoffMs)
      : DEFAULT_LLM_INITIAL_BACKOFF_MS;
  const maxBackoffMs =
    options.maxBackoffMs !== undefined
      ? Math.max(0, options.maxBackoffMs)
      : DEFAULT_LLM_MAX_BACKOFF_MS;
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? (() => Math.random());
  const customSleep = options.sleep;
  const emitDiagnostic = (event: ResilientFetchDiagnosticEvent) => {
    try {
      options.onDiagnostic?.(event);
    } catch {
      // Diagnostic hooks must never break request execution.
    }
  };

  const wrapped: BrandedFxFetch = async (
    input: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const internalInit = init as InternalResilientRequestInit;
    const overrideStreamIdleTimeoutMs = internalInit[REQUEST_STREAM_IDLE_TIMEOUT_OVERRIDE];
    const effectiveStreamIdleTimeoutMs =
      overrideStreamIdleTimeoutMs !== undefined
        ? Math.max(0, overrideStreamIdleTimeoutMs)
        : streamIdleTimeoutMs;
    const forwardedInit: RequestInit =
      overrideStreamIdleTimeoutMs !== undefined ? { ...init } : init;
    if (overrideStreamIdleTimeoutMs !== undefined) {
      delete (forwardedInit as InternalResilientRequestInit)[
        REQUEST_STREAM_IDLE_TIMEOUT_OVERRIDE
      ];
    }

    const callerSignal = forwardedInit?.signal ?? undefined;
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? createAbortError();
    }

    const safeUrl = sanitizeUrlForLog(extractUrlString(input));
    const maxRetries = isReplayableBody(forwardedInit?.body) ? configuredMaxRetries : 0;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (callerSignal?.aborted) {
        throw callerSignal.reason ?? createAbortError();
      }

      const attemptController = new AbortController();
      const attemptSignal = callerSignal
        ? AbortSignal.any([callerSignal, attemptController.signal])
        : attemptController.signal;
      let timedOut = false;
      let headerTimer: ReturnType<typeof setTimeout> | undefined;

      const timeoutError = new LlmFetchTimeoutError(
        'header',
        headerTimeoutMs,
        safeUrl,
        attempt,
      );

      if (headerTimeoutMs > 0 && Number.isFinite(headerTimeoutMs)) {
        headerTimer = setTimeout(() => {
          timedOut = true;
          emitDiagnostic({
            type: 'header_timeout',
            url: safeUrl,
            attempt,
            timeoutMs: headerTimeoutMs,
          });
          attemptController.abort(timeoutError);
        }, headerTimeoutMs);
        headerTimer.unref?.();
      }

      let settled = false;
      let res: Response;
      let onAttemptAbort: (() => void) | undefined;
      try {
        const abortPromise = new Promise<never>((_, reject) => {
          onAttemptAbort = () => {
            reject(
              attemptSignal.reason ??
                (timedOut ? timeoutError : createAbortError()),
            );
          };
          if (attemptSignal.aborted) {
            onAttemptAbort();
          } else {
            attemptSignal.addEventListener('abort', onAttemptAbort, {
              once: true,
            });
          }
        });
        abortPromise.catch(() => {});

        const fetchPromise = Promise.resolve().then(() =>
          underlying(input, {
            ...forwardedInit,
            signal: attemptSignal,
          }),
        );
        // Cancel late-resolving response bodies if aborted/timed out before settlement.
        fetchPromise.then(
          (lateRes) => {
            if (settled) {
              void lateRes.body?.cancel?.().catch(() => {});
            }
          },
          () => {},
        );

        res = await Promise.race([fetchPromise, abortPromise]);
        settled = true;
      } catch (err) {
        settled = true;
        if (headerTimer !== undefined) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }

        if (callerSignal?.aborted) {
          throw callerSignal.reason ?? err;
        }

        const effectiveErr = timedOut ? timeoutError : err;
        if (attempt < maxRetries && isRetryableFetchError(effectiveErr)) {
          const delayMs = computeExponentialBackoffMs(
            attempt,
            initialBackoffMs,
            maxBackoffMs,
            random,
          );
          emitDiagnostic({
            type: 'retry',
            url: safeUrl,
            attempt: attempt + 1,
            maxRetries,
            delayMs,
            reason:
              effectiveErr instanceof Error ? effectiveErr.message : String(effectiveErr),
          });
          await sleepWithAbort(delayMs, callerSignal, customSleep);
          continue;
        }
        throw effectiveErr;
      } finally {
        if (headerTimer !== undefined) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        if (onAttemptAbort) {
          attemptSignal.removeEventListener('abort', onAttemptAbort);
        }
      }

      // Headers have arrived! Never retry 2xx or non-retryable 4xx (400/401/403/404/422).
      if (isRetryableHttpStatus(res.status) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(
          res.headers.get('retry-after'),
          now(),
          maxBackoffMs,
        );
        const delayMs =
          retryAfterMs !== null
            ? retryAfterMs
            : computeExponentialBackoffMs(
                attempt,
                initialBackoffMs,
                maxBackoffMs,
                random,
              );
        void res.body?.cancel?.().catch(() => {});
        emitDiagnostic({
          type: 'retry',
          url: safeUrl,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          reason: `HTTP ${res.status}`,
          status: res.status,
        });
        await sleepWithAbort(delayMs, callerSignal, customSleep);
        continue;
      }

      // Hand response to caller. For any response with a body, attach the
      // per-chunk idle watchdog and abort the transport on timeout, error, or cancel.
      if (
        res.body &&
        effectiveStreamIdleTimeoutMs > 0 &&
        Number.isFinite(effectiveStreamIdleTimeoutMs)
      ) {
        const watchedBody = wrapStreamWithIdleWatchdog(res.body, {
          idleTimeoutMs: effectiveStreamIdleTimeoutMs,
          signal: callerSignal,
          label: safeUrl,
          onTimeout: () => {
            emitDiagnostic({
              type: 'stream_idle_timeout',
              url: safeUrl,
              timeoutMs: effectiveStreamIdleTimeoutMs,
            });
          },
          onAbort: (reason) => {
            if (!attemptController.signal.aborted) {
              attemptController.abort(reason);
            }
          },
        });
        return new Response(watchedBody, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      }

      return res;
    }

    // Unreachable, satisfies TypeScript control-flow analysis.
    throw new Error(`LLM fetch failed after ${maxRetries} retries (${safeUrl})`);
  };

  wrapped[RESILIENT_FETCH_BRAND] = true;
  return wrapped;
}

/**
 * Ensures `baseFetch` is wrapped with `createResilientFetch` without double-wrapping
 * an already-resilient `FxFetch`.
 */
export function ensureResilientFetch(
  baseFetch?: typeof fetch | FxFetch,
  options?: ResilientFetchOptions,
): FxFetch {
  if (baseFetch && isResilientFetch(baseFetch)) {
    return baseFetch;
  }
  return createResilientFetch(baseFetch, options);
}
