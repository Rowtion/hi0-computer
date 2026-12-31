import { appendViewerTokenToUrl } from './hub-auth';

export interface DisplayViewerModeOptions {
  /** Optional explicit Wayland surface keys to receive unicast pixel frames for (`?surface=...`). */
  surfaces?: readonly string[];
  /** Mark this viewer as a non-resizing passive/mini preview (`?passivePreview=1`). */
  passivePreview?: boolean;
}

/**
 * Parse optional per-window surface filter (`?surface=k1,k2` or repeated `?surface=`)
 * and passive/mini preview hints (`?passivePreview=1` / `?mini=1`) from the console URL.
 */
export function parseDisplayViewerModeFromSearch(search: string): DisplayViewerModeOptions {
  if (!search) return {};
  try {
    const params = new URLSearchParams(search);
    const rawSurfaces = params
      .getAll('surface')
      .flatMap((entry) => entry.split(','))
      .map((s) => s.trim())
      .filter(Boolean);
    const uniqueSurfaces = rawSurfaces.length > 0 ? Array.from(new Set(rawSurfaces)) : undefined;
    const rawPassive = (params.get('passivePreview') ?? params.get('mini') ?? '').trim().toLowerCase();
    const passivePreview = rawPassive === '1' || rawPassive === 'true';
    return {
      ...(uniqueSurfaces ? { surfaces: uniqueSurfaces } : {}),
      ...(passivePreview ? { passivePreview: true } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Build the `/ws/display` WebSocket URL carrying `clientId`, optional `?surface=` unicast
 * filter(s), optional `&passivePreview=1` ViewportSizeLease flag, and viewer token.
 */
export function buildDisplayWsUrl(
  protocol: string,
  host: string,
  clientId: string,
  options?: DisplayViewerModeOptions,
): string {
  const wsProto = protocol === 'https:' || protocol === 'wss:' ? 'wss' : 'ws';
  const params: string[] = [`clientId=${encodeURIComponent(clientId)}`];
  const surfaces = (options?.surfaces ?? []).map((s) => s.trim()).filter(Boolean);
  if (surfaces.length > 0) {
    params.push(`surface=${encodeURIComponent(Array.from(new Set(surfaces)).join(','))}`);
  }
  if (options?.passivePreview) {
    params.push('passivePreview=1');
  }
  return appendViewerTokenToUrl(`${wsProto}://${host}/ws/display?${params.join('&')}`);
}
