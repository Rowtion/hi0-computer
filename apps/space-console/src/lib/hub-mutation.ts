import { hubFetch, requestMcpViewerTokenRefresh, type HubFetchInit } from './hub-auth';

export type HubMutationResult<T = Record<string, unknown>> =
  | { ok: true; data: T; status: number }
  | { ok: false; error: string; status: number };

interface HubMutationOptions {
  init?: HubFetchInit;
  fallbackError: string;
  fetchImpl?: typeof fetch;
  /** Optional payload validator applied after HTTP 2xx and `ok !== false` checks. */
  validate?: (data: unknown) => boolean;
  /** Optional response hook (e.g. for reading response headers like Content-Disposition). */
  onResponse?: (res: Response) => void;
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

/**
 * Shared typed Hub mutation helper built on `hubFetch`.
 * Preserves `X-Hi0-Viewer-Token` injection and default 15s timeout while normalizing
 * non-2xx HTTP status codes, JSON `ok: false` payloads, malformed/non-JSON bodies,
 * and thrown network/timeout errors into a discriminated result.
 */
export async function hubMutate<T = Record<string, unknown>>(
  input: RequestInfo | URL,
  options: HubMutationOptions,
): Promise<HubMutationResult<T>> {
  let res: Response;
  try {
    res = await hubFetch(input, options.init, options.fetchImpl);
  } catch (err) {
    const thrown = err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : '';
    return {
      ok: false,
      error: thrown || options.fallbackError,
      status: 0,
    };
  }

  options.onResponse?.(res);
  if (res.status === 401) {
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

  if (!res.ok || record?.ok === false || (options.validate && !options.validate(parsed))) {
    return {
      ok: false,
      error: extractErrorMessage(record) || options.fallbackError,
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
