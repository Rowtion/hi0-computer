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
