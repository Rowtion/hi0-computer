import { lazy, type ComponentType } from 'react';

const RELOAD_GUARD_KEY = 'hi0.chunkReloadAt';
const RELOAD_COOLDOWN_MS = 8_000;

export function isStaleChunkError(err: unknown): boolean {
  const text =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === 'string'
        ? err
        : String(err ?? '');
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk|ChunkLoadError|Unable to preload CSS/i.test(
    text,
  );
}

/**
 * Determine whether a reconnecting console tab should silently reload onto a newer
 * frontend bundle after an in-place Hub/app upgrade.
 */
export function shouldReloadForBuildId(
  initialBuildId: string | null,
  incomingBuildId: unknown,
): boolean {
  if (!initialBuildId || typeof incomingBuildId !== 'string') return false;
  const trimmed = incomingBuildId.trim();
  return trimmed.length > 0 && trimmed !== initialBuildId;
}

function isMcpEmbedFrame(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    return (
      (params.get('mcp') === '1' || window.location.pathname === '/embed-desktop') &&
      window.parent !== window
    );
  } catch {
    return false;
  }
}

/**
 * Recover cleanly from a stale Vite chunk after an in-place Hi0.app upgrade.
 * In MCP App embed mode (where the one-time viewer token was stripped from the URL),
 * asks the outer MCP App wrapper to remount with a fresh grant instead of hitting 403.
 */
export function requestAppReload(force = false): boolean {
  if (typeof window === 'undefined') return false;
  if (!force) {
    try {
      const last = Number(window.sessionStorage.getItem(RELOAD_GUARD_KEY) || '0');
      if (Number.isFinite(last) && Date.now() - last < RELOAD_COOLDOWN_MS) {
        return false;
      }
      window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
    } catch {
      // Ignore storage restrictions
    }
  }
  if (isMcpEmbedFrame()) {
    try {
      window.parent.postMessage({ type: 'hi0-mcp-console-reload' }, '*');
      return true;
    } catch {
      // Fall through to normal reload
    }
  }
  window.location.reload();
  return true;
}

export function lazyWithReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
) {
  return lazy(() =>
    factory().catch((err: unknown) => {
      if (isStaleChunkError(err) && requestAppReload(false)) {
        // Keep Suspense mounted briefly while the reload takes effect, but fail safely into
        // SurfaceErrorBoundary if the browser cancels or blocks the navigation so the user
        // is never trapped behind an infinite "Loading…" pill.
        return new Promise<{ default: T }>((_resolve, reject) => {
          window.setTimeout(() => reject(err), 4_000);
        });
      }
      throw err;
    }),
  );
}
