export interface QuickLookOriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface QuickLookElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  scrollWidth?: number;
  clientWidth?: number;
  parentElement?: QuickLookElementLike | null;
  closest?: (selector: string) => QuickLookElementLike | null;
  matches?: (selector: string) => boolean;
}

interface QuickLookArrowKeyEventLike {
  defaultPrevented?: boolean;
  isComposing?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  target?: EventTarget | QuickLookElementLike | null;
}

const QUICK_LOOK_ARROW_GUARD_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[role="tablist"]',
  '[role="radiogroup"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="grid"]',
  '[role="tree"]',
  '[role="textbox"]',
  '.hi0-ql-table-wrap',
  '.hi0-iui__table-wrap',
].join(', ');

const CONTENT_EDITABLE_SELECTOR =
  '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function asQuickLookElement(node: unknown): QuickLookElementLike | null {
  if (!node || typeof node !== 'object') return null;
  const candidate = node as QuickLookElementLike;
  if (
    typeof candidate.closest === 'function' ||
    typeof candidate.matches === 'function' ||
    typeof candidate.tagName === 'string' ||
    typeof candidate.isContentEditable === 'boolean'
  ) {
    return candidate;
  }
  if (candidate.parentElement) {
    return asQuickLookElement(candidate.parentElement);
  }
  return null;
}

function isQuickLookArrowGuardedElement(node: unknown): boolean {
  const el = asQuickLookElement(node);
  if (!el) return false;

  if (typeof el.tagName === 'string' && EDITABLE_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }

  if (typeof el.isContentEditable === 'boolean') {
    if (el.isContentEditable) return true;
  } else if (
    el.matches?.(CONTENT_EDITABLE_SELECTOR) ||
    Boolean(el.closest?.(CONTENT_EDITABLE_SELECTOR))
  ) {
    return true;
  }

  if (
    el.matches?.(QUICK_LOOK_ARROW_GUARD_SELECTOR) ||
    Boolean(el.closest?.(QUICK_LOOK_ARROW_GUARD_SELECTOR))
  ) {
    return true;
  }

  const region = el.closest?.('[role="region"]') ?? (el.matches?.('[role="region"]') ? el : null);
  if (
    region &&
    typeof region.scrollWidth === 'number' &&
    typeof region.clientWidth === 'number' &&
    region.scrollWidth > region.clientWidth
  ) {
    return true;
  }

  return false;
}

/**
 * Returns true when Quick Look's capture-phase ArrowLeft/ArrowRight shortcut
 * must stand down so interactive preview controls and horizontally scrollable
 * regions can handle the keypress natively.
 */
export function shouldIgnoreQuickLookArrowKey(
  ev: QuickLookArrowKeyEventLike,
  activeElement?: EventTarget | QuickLookElementLike | null,
): boolean {
  if (
    ev.defaultPrevented ||
    ev.isComposing ||
    ev.altKey ||
    ev.ctrlKey ||
    ev.metaKey ||
    ev.shiftKey
  ) {
    return true;
  }

  const resolvedActiveElement =
    activeElement !== undefined
      ? activeElement
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;

  return (
    isQuickLookArrowGuardedElement(ev.target) ||
    isQuickLookArrowGuardedElement(resolvedActiveElement)
  );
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
