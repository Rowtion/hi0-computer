/**
 * Lightweight zero-dependency QuickLook URL helpers split out of `quick-look-helpers.ts`
 * so eager Day-0 components never pull the 66 KB QuickLook renderer chunk into the initial bundle.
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
