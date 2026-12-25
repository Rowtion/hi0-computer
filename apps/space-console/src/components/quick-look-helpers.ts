export interface QuickLookOriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Validates that an HTML preview URL returned by Hub's `POST /api/space/preview-url`
 * is strictly an isolated separate-origin http(s) URL (NEVER same-origin).
 */
export function isIsolatedPreviewOriginUrl(rawUrl: string, currentOrigin?: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const origin =
      currentOrigin ??
      (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '');
    if (origin && parsed.origin === origin) return false;
    return true;
  } catch {
    return false;
  }
}

export function isMcpEmbedWindow(search?: string): boolean {
  try {
    const raw =
      typeof search === 'string'
        ? search
        : typeof window !== 'undefined'
          ? window.location.search
          : '';
    return new URLSearchParams(raw).get('mcp') === '1';
  } catch {
    return false;
  }
}

export function openQuickLookExternalUrl(
  rawUrl: string,
  opts?: {
    win?: {
      location?: { search?: string; href?: string };
      parent?: { postMessage?: (message: unknown, targetOrigin: string) => void } | null;
      open?: (url: string, target?: string, features?: string) => unknown;
    };
  },
): void {
  const win = opts?.win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return;
  let resolvedUrl = rawUrl.trim();
  if (!/^https?:\/\//i.test(resolvedUrl) && win.location?.href) {
    try {
      resolvedUrl = new URL(resolvedUrl, win.location.href).href;
    } catch {
      // Keep rawUrl if URL resolution fails
    }
  }
  if (!/^https?:\/\//i.test(resolvedUrl)) {
    return;
  }
  if (isMcpEmbedWindow(win.location?.search ?? '') && win.parent && win.parent !== win) {
    try {
      win.parent.postMessage?.({ type: 'hi0-mcp-open-url', url: resolvedUrl }, '*');
      return;
    } catch {
      // Fall through to window.open
    }
  }
  win.open?.(resolvedUrl, '_blank', 'noopener,noreferrer');
}
