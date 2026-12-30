import { hubFetch, requestMcpViewerTokenRefresh, type HubFetchInit } from './hub-auth';

export type HubMutationResult<T = Record<string, unknown>> =
  | { ok: true; data: T; status: number }
  | { ok: false; error: string; status: number };

export interface HubMutationOptions {
  /** HTTP method shorthand (overrides `init.method` when provided). */
  method?: string;
  /**
   * JSON body shorthand: serializes via `JSON.stringify(json)` and sets
   * `Content-Type: application/json` unless already present in `init.headers`.
   */
  json?: unknown;
  init?: HubFetchInit;
  /**
   * Fallback error message used when the server returns no error text or a network throw has no message.
   * Accepts a string or `(status: number) => string`. Defaults to `HTTP <status>` / `'Network error'`.
   */
  fallbackError?: string | ((status: number) => string);
  fetchImpl?: typeof fetch;
  /** Optional payload validator applied after HTTP 2xx and `ok !== false` checks. */
  validate?: (data: unknown) => boolean;
  /** When true, invokes `requestMcpViewerTokenRefresh()` on HTTP 401 responses. */
  refreshTokenOn401?: boolean;
  /** Optional hook receiving the parsed JSON object (if any) and HTTP status on failed responses. */
  onErrorPayload?: (record: Record<string, unknown> | null, status: number) => void;
}

function extractErrorMessage(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  if (typeof record.error === 'string' && record.error.trim().length > 0) {
    return record.error.trim();
  }
  if (typeof record.message === 'string' && record.message.trim().length > 0) {
    return record.message.trim();
  }
  return null;
}

function resolveFallbackError(
  fallbackError: HubMutationOptions['fallbackError'],
  status: number,
): string {
  if (typeof fallbackError === 'function') return fallbackError(status);
  if (typeof fallbackError === 'string') return fallbackError;
  return status > 0 ? `HTTP ${status}` : 'Network error';
}

function buildFetchInit(options?: HubMutationOptions): HubFetchInit | undefined {
  if (!options) return undefined;
  const baseInit = options.init;
  const hasMethod = options.method !== undefined;
  const hasJson = options.json !== undefined;
  if (!hasMethod && !hasJson) return baseInit;

  const nextInit: HubFetchInit = { ...(baseInit ?? {}) };
  if (hasMethod) {
    nextInit.method = options.method;
  }
  if (hasJson) {
    if (baseInit?.headers !== undefined) {
      const headers = new Headers(baseInit.headers);
      if (!headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      nextInit.headers = headers;
    } else {
      nextInit.headers = { 'Content-Type': 'application/json' };
    }
    nextInit.body = JSON.stringify(options.json);
  }
  return nextInit;
}

/**
 * Shared typed Hub mutation helper built on `hubFetch`.
 * Preserves `X-Hi0-Viewer-Token` injection and default 15s timeout while normalizing
 * non-2xx HTTP status codes, JSON `ok: false` payloads, malformed/non-JSON bodies,
 * and thrown network/timeout errors into a discriminated result.
 */
export async function hubMutate<T = Record<string, unknown>>(
  input: RequestInfo | URL,
  options?: HubMutationOptions,
): Promise<HubMutationResult<T>> {
  let res: Response;
  try {
    res = await hubFetch(input, buildFetchInit(options), options?.fetchImpl);
  } catch (err) {
    const thrown = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
    return {
      ok: false,
      error: thrown || resolveFallbackError(options?.fallbackError, 0),
      status: 0,
    };
  }

  if (options?.refreshTokenOn401 && res.status === 401) {
    requestMcpViewerTokenRefresh();
  }

  let parsed: unknown = null;
  try {
    const rawText = await res.text();
    const trimmed = rawText.trim();
    if (trimmed.length > 0) {
      parsed = JSON.parse(trimmed);
    }
  } catch {
    parsed = null;
  }

  const record =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;

  if (!res.ok || record?.ok === false || (options?.validate && !options.validate(parsed))) {
    options?.onErrorPayload?.(record, res.status);
    return {
      ok: false,
      error: extractErrorMessage(record) || resolveFallbackError(options?.fallbackError, res.status),
      status: res.status,
    };
  }

  return {
    ok: true,
    data: ((parsed ?? {}) as T),
    status: res.status,
  };
}

/**
 * Normalizes the return value of an async UI mutation callback (`HubMutationResult`,
 * legacy `boolean`, or `void`) into a simple `{ ok: true } | { ok: false; error }` outcome.
 */
export function normalizeMutationOutcome(
  result: unknown,
  fallbackError: string,
): { ok: true } | { ok: false; error: string } {
  if (result === false) {
    return { ok: false, error: fallbackError };
  }
  if (result && typeof result === 'object' && 'ok' in result) {
    const rec = result as { ok?: unknown; error?: unknown };
    if (rec.ok === false) {
      const msg =
        typeof rec.error === 'string' && rec.error.trim().length > 0
          ? rec.error.trim()
          : fallbackError;
      return { ok: false, error: msg };
    }
  }
  return { ok: true };
}
