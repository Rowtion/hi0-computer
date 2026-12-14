/**
 * Hub Session Auth & MCP Sidebar Viewer Token plumbing (D2).
 *
 * - Normal desktop/browser console sessions authenticate automatically via the
 *   `HttpOnly; SameSite=Strict` `hi0_session` cookie established on startup.
 * - Embedded MCP side-pane sessions (`/embed-desktop?embed=1&mcp=1&token=...`)
 *   capture `?token=` into memory once before URL sanitization, attach
 *   `X-Hi0-Viewer-Token` on same-origin `/api/*` fetches, and append
 *   `viewerToken=` on WebSocket and authenticated media URLs so cross-site
 *   iframe cookie blocking never breaks the sidebar.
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
let fetchPatched = false;

export function getMcpViewerToken(): string | null {
  return cachedViewerToken;
}

export function setMcpViewerTokenForTest(token: string | null): void {
  cachedViewerToken = token;
}

export function appendViewerTokenToUrl(url: string): string {
  return appendViewerToken(url, cachedViewerToken);
}

export function installHubAuthFetchInterceptor(): void {
  if (typeof window === 'undefined' || fetchPatched) return;
  if (!cachedViewerToken) {
    cachedViewerToken = extractViewerTokenFromSearch(window.location.search);
  }
  if (!cachedViewerToken || typeof window.fetch !== 'function') return;
  fetchPatched = true;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const token = cachedViewerToken;
    if (!token || !isSameOriginApiRequest(input, window.location.origin)) {
      return nativeFetch(input, init);
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (!headers.has('X-Hi0-Viewer-Token')) {
      headers.set('X-Hi0-Viewer-Token', token);
    }
    return nativeFetch(input, { ...init, headers });
  };
}
