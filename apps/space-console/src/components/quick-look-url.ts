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
