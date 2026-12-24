import { useEffect } from 'react';

export const SHELL_TITLE_BRAND = 'Hi0 Computer';

/**
 * Formats a context-specific document title for a space-console shell state.
 */
export function formatShellTitle(viewTitle?: string | null): string {
  const trimmed = viewTitle?.trim();
  if (!trimmed || trimmed === SHELL_TITLE_BRAND) {
    return SHELL_TITLE_BRAND;
  }
  return `${trimmed} — ${SHELL_TITLE_BRAND}`;
}

/**
 * Imperatively updates `document.title` when running in a browser environment.
 */
export function setDocumentTitle(viewTitle?: string | null): string {
  const formatted = formatShellTitle(viewTitle);
  if (typeof document !== 'undefined') {
    document.title = formatted;
  }
  return formatted;
}

/**
 * React hook that keeps `document.title` synchronized with the active shell view.
 */
export function useDocumentTitle(viewTitle?: string | null): void {
  useEffect(() => {
    setDocumentTitle(viewTitle);
  }, [viewTitle]);
}
