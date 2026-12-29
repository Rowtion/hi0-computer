import { useSyncExternalStore } from 'react';

export type DocumentTheme = 'light' | 'dark';

type ThemeListenerEntry = {
  listener: () => void;
};

const listeners = new Set<ThemeListenerEntry>();
let observer: MutationObserver | null = null;

function getServerThemeSnapshot(): DocumentTheme {
  return 'light';
}

/**
 * Reads the active document theme from `document.documentElement[data-theme]`.
 * Falls back to `fallback` (default `'light'`) when running outside a browser
 * or when `data-theme` is unset/unrecognized.
 */
export function readDocumentTheme(
  fallback: DocumentTheme | (() => DocumentTheme) = 'light',
): DocumentTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement?.getAttribute?.('data-theme');
    if (attr === 'dark' || attr === 'light') {
      return attr;
    }
  }
  return typeof fallback === 'function' ? fallback() : fallback;
}

/**
 * Subscribes to `data-theme` and `data-hi0-theme` attribute mutations on
 * `document.documentElement` using a single reference-counted `MutationObserver`.
 * Returns an idempotent unsubscribe callback.
 */
export function subscribeDocumentTheme(listener: () => void): () => void {
  if (
    typeof document === 'undefined' ||
    !document.documentElement ||
    typeof MutationObserver === 'undefined'
  ) {
    return () => {};
  }

  const entry: ThemeListenerEntry = { listener };
  listeners.add(entry);

  if (!observer) {
    observer = new MutationObserver(() => {
      for (const current of Array.from(listeners)) {
        if (listeners.has(current)) {
          current.listener();
        }
      }
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-hi0-theme'],
    });
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    listeners.delete(entry);
    if (listeners.size === 0 && observer) {
      observer.disconnect();
      observer = null;
    }
  };
}

/**
 * React hook that subscribes to document theme changes via `useSyncExternalStore`.
 */
export function useDocumentTheme(): DocumentTheme {
  return useSyncExternalStore(
    subscribeDocumentTheme,
    readDocumentTheme,
    getServerThemeSnapshot,
  );
}
