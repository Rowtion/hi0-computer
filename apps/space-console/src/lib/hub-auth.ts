/**
 * Hub Session Auth & MCP Sidebar Viewer Token plumbing.
 *
 * - Normal desktop/browser console sessions authenticate automatically via the
 *   `HttpOnly; SameSite=Strict` `hi0_session` cookie established on startup.
 * - Embedded MCP side-pane sessions (`/embed-desktop?embed=1&mcp=1&token=...`)
 *   capture `?token=` into memory once before URL sanitization, attach
 *   `X-Hi0-Viewer-Token` explicitly via `hubFetch()` on same-origin `/api/*`
 *   requests, and append `viewerToken=` on WebSocket and authenticated media URLs
 *   so cross-site iframe cookie blocking never breaks the sidebar.
 */

export function extractViewerTokenFromSearch(search: string): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search);
    if (params.get('mcp') !== '1' && params.get('embed') !== '1') {
      return null;
    }
    const raw = params.get('token')?.trim() ?? '';
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function appendViewerToken(url: string, token: string | null): string {
  if (!token || !url) return url;
  if (/[?&]viewerToken=/.test(url)) return url;
  const hashIdx = url.indexOf('#');
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : '';
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}viewerToken=${encodeURIComponent(token)}${hash}`;
}

export function isSameOriginApiRequest(
  input: RequestInfo | URL,
  origin: string,
): boolean {
  try {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (!rawUrl) return false;
    if (rawUrl.startsWith('/api/')) return true;
    const parsed = new URL(rawUrl, origin);
    return parsed.origin === origin && parsed.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

let cachedViewerToken: string | null =
  typeof window !== 'undefined' ? extractViewerTokenFromSearch(window.location.search) : null;

const viewerTokenListeners = new Set<(token: string | null) => void>();
let lastTokenRefreshRequestMs = 0;

export function initHubAuth(): void {
  if (typeof window === 'undefined') return;
  if (!cachedViewerToken) {
    cachedViewerToken = extractViewerTokenFromSearch(window.location.search);
  }
}

export function getMcpViewerToken(): string | null {
  return cachedViewerToken;
}

export function updateMcpViewerToken(token: string | null): boolean {
  const next = token?.trim() || null;
  if (next === cachedViewerToken) return false;
  cachedViewerToken = next;
  for (const listener of Array.from(viewerTokenListeners)) {
    try {
      listener(next);
    } catch {
      // Ignore subscriber errors
    }
  }
  return true;
}

export function onMcpViewerTokenChange(listener: (token: string | null) => void): () => void {
  viewerTokenListeners.add(listener);
  return () => {
    viewerTokenListeners.delete(listener);
  };
}

/**
 * Ask the parent MCP App wrapper (`live-desktop.ts`) for a fresh scoped viewer grant
 * when a Hub HTTP/WS endpoint rejects the current `viewerToken` with 401.
 * Throttled so simultaneous reconnecting sockets never flood the MCP host.
 */
export function requestMcpViewerTokenRefresh(minIntervalMs = 3_000): boolean {
  if (typeof window === 'undefined' || !cachedViewerToken) return false;
  if (!window.parent || window.parent === window) return false;
  const now = Date.now();
  if (now - lastTokenRefreshRequestMs < minIntervalMs) return false;
  lastTokenRefreshRequestMs = now;
  try {
    window.parent.postMessage({ type: 'hi0-mcp-token-expired' }, '*');
    return true;
  } catch {
    return false;
  }
}

export function setMcpViewerTokenForTest(token: string | null): void {
  cachedViewerToken = token;
  lastTokenRefreshRequestMs = 0;
}

export function appendViewerTokenToUrl(url: string): string {
  return appendViewerToken(url, cachedViewerToken);
}

export const DEFAULT_HUB_FETCH_TIMEOUT_MS = 15_000;

export interface HubFetchInit extends RequestInit {
  /**
   * Request timeout in milliseconds. Defaults to 15,000 ms for standard requests.
   * Pass `null` (or `<= 0`) to disable the timeout (e.g. for long-lived SSE streams).
   */
  timeoutMs?: number | null;
}

function isSseRequest(input: RequestInfo | URL, init?: RequestInit): boolean {
  const rawHeaders =
    init?.headers ?? (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined);
  if (!rawHeaders) return false;
  try {
    const accept = new Headers(rawHeaders).get('accept');
    return typeof accept === 'string' && accept.toLowerCase().includes('text/event-stream');
  } catch {
    return false;
  }
}

function createTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  cleanup?: () => void;
} {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error(`The operation was aborted due to timeout (${timeoutMs}ms)`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function composeAbortSignals(
  callerSignal: AbortSignal | null | undefined,
  timeoutSignal: AbortSignal,
): { signal: AbortSignal; cleanup?: () => void } {
  if (!callerSignal) {
    return { signal: timeoutSignal };
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([callerSignal, timeoutSignal]) };
  }
  const fallbackController = new AbortController();
  if (callerSignal.aborted) {
    fallbackController.abort(callerSignal.reason);
    return { signal: fallbackController.signal };
  }
  if (timeoutSignal.aborted) {
    fallbackController.abort(timeoutSignal.reason);
    return { signal: fallbackController.signal };
  }
  const onCallerAbort = () => {
    cleanup();
    fallbackController.abort(callerSignal.reason);
  };
  const onTimeoutAbort = () => {
    cleanup();
    fallbackController.abort(timeoutSignal.reason);
  };
  const cleanup = () => {
    callerSignal.removeEventListener('abort', onCallerAbort);
    timeoutSignal.removeEventListener('abort', onTimeoutAbort);
  };
  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });
  return { signal: fallbackController.signal, cleanup };
}

/**
 * Explicit Hub API fetch helper — attaches `X-Hi0-Viewer-Token` on same-origin
 * `/api/*` requests when running inside an authenticated MCP side-pane iframe,
 * applies a default 15s request timeout (auto-disabled for SSE streams),
 * without monkey-patching global `window.fetch`.
 */
export function hubFetch(
  input: RequestInfo | URL,
  init?: HubFetchInit,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Response> {
  const { timeoutMs, ...restInit } = init ?? {};
  const token = cachedViewerToken;
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1';

  const shouldAttachToken = Boolean(token && isSameOriginApiRequest(input, origin));
  let headers: Headers | undefined;
  if (shouldAttachToken && token) {
    headers = new Headers(
      restInit.headers ??
        (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has('X-Hi0-Viewer-Token')) {
      headers.set('X-Hi0-Viewer-Token', token);
    }
  }

  const effectiveTimeoutMs =
    timeoutMs === null
      ? null
      : typeof timeoutMs === 'number'
        ? Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : null
        : isSseRequest(input, restInit)
          ? null
          : DEFAULT_HUB_FETCH_TIMEOUT_MS;

  const cleanups: Array<() => void> = [];
  let effectiveSignal: AbortSignal | null | undefined = restInit.signal;

  if (effectiveTimeoutMs !== null) {
    const timeoutEntry = createTimeoutSignal(effectiveTimeoutMs);
    if (timeoutEntry.cleanup) cleanups.push(timeoutEntry.cleanup);
    const composed = composeAbortSignals(restInit.signal, timeoutEntry.signal);
    if (composed.cleanup) cleanups.push(composed.cleanup);
    effectiveSignal = composed.signal;
  }

  const hasCustomInit =
    init !== undefined || headers !== undefined || effectiveSignal !== undefined;
  const nextInit: RequestInit | undefined = hasCustomInit
    ? {
        ...restInit,
        ...(headers ? { headers } : {}),
        ...(effectiveSignal !== undefined ? { signal: effectiveSignal } : {}),
      }
    : undefined;

  const responsePromise = fetchImpl(input, nextInit);
  if (cleanups.length === 0) {
    return responsePromise;
  }
  return responsePromise.finally(() => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
  });
}
