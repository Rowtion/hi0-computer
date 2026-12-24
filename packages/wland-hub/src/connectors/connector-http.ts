import { redactSecretText } from '../redaction.js';

export const DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS = 15_000;

export class ConnectorHttpError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = 'ConnectorHttpError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface FetchWithConnectorTimeoutOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  label?: string;
  errorCode?: string;
}

/**
 * Wraps an outbound connector `fetchImpl` call with a fallback abort timeout while preserving
 * immediate cancellation from any optional caller `AbortSignal`.
 * Clears internal timeout timers in `finally` and throws a redacted `ConnectorHttpError` (`504`)
 * when the fallback timeout expires.
 */
export async function fetchWithConnectorTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  options: FetchWithConnectorTimeoutOptions = {},
): Promise<Response> {
  const callerSignal = options.signal ?? init?.signal ?? undefined;
  const timeoutMs = Math.max(
    1,
    Math.floor(options.timeoutMs ?? DEFAULT_CONNECTOR_HTTP_TIMEOUT_MS),
  );
  const errorCode = options.errorCode ?? 'CONNECTOR_HTTP_TIMEOUT';
  const label = options.label ? redactSecretText(options.label) : 'Connector HTTP request';

  const timeoutController = new AbortController();
  const combinedSignal = callerSignal
    ? AbortSignal.any([callerSignal, timeoutController.signal])
    : timeoutController.signal;

  const timeoutError = new ConnectorHttpError(
    errorCode,
    504,
    redactSecretText(`${label} timed out after ${timeoutMs}ms.`),
  );

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  const fetchPromise = Promise.resolve().then(() =>
    fetchImpl(input, {
      ...init,
      signal: combinedSignal,
    }),
  );
  // Prevent unhandled rejections if the timeout wins the race before fetchImpl settles.
  fetchPromise.catch(() => undefined);

  try {
    return await Promise.race([fetchPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      throw timeoutError;
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}
