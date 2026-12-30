import { appendViewerTokenToUrl } from '../lib/hub-auth';
import { normalizeWorkspaceRel } from '../lib/outputs-model';

export interface QuickLookOriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface QuickLookElementLike {
  tagName?: string;
  nodeName?: string;
  isContentEditable?: boolean;
  scrollWidth?: number;
  clientWidth?: number;
  parentElement?: QuickLookElementLike | null;
  closest?: (selector: string) => QuickLookElementLike | null;
  matches?: (selector: string) => boolean;
  getAttribute?: (name: string) => string | null;
}

interface QuickLookArrowKeyOwnership {
  windowId?: string;
  focused?: boolean;
  isTopmost?: boolean;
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
  'video',
  'audio',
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

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO']);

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

function isBodyOrDocumentElement(node: unknown): boolean {
  if (!node) return true;
  if (typeof document !== 'undefined' && (node === document.body || node === document.documentElement)) {
    return true;
  }
  const el = asQuickLookElement(node);
  const tag = (el?.tagName ?? el?.nodeName ?? '').toUpperCase();
  return tag === 'BODY' || tag === 'HTML';
}

function getSystemWindowOwnerId(node: unknown): string | null {
  const el = asQuickLookElement(node);
  if (!el) return null;
  const owner = el.closest?.('[data-system-window]') ?? null;
  return owner?.getAttribute?.('data-system-window') ?? null;
}

/**
 * Returns true when Quick Look's capture-phase ArrowLeft/ArrowRight shortcut
 * must stand down so interactive preview controls, horizontally scrollable
 * regions, or another active window can handle the keypress natively.
 */
export function shouldIgnoreQuickLookArrowKey(
  ev: QuickLookArrowKeyEventLike,
  activeElement?: EventTarget | QuickLookElementLike | null,
  ownership?: QuickLookArrowKeyOwnership,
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

  if (ownership) {
    if (ownership.isTopmost === false) return true;
    if (ownership.windowId) {
      if (isBodyOrDocumentElement(resolvedActiveElement)) {
        if (ownership.focused === false) return true;
      } else if (getSystemWindowOwnerId(resolvedActiveElement) !== ownership.windowId) {
        return true;
      }
      if (
        ev.target &&
        !isBodyOrDocumentElement(ev.target) &&
        asQuickLookElement(ev.target) &&
        getSystemWindowOwnerId(ev.target) !== ownership.windowId
      ) {
        return true;
      }
    }
  }

  return (
    isQuickLookArrowGuardedElement(ev.target) ||
    isQuickLookArrowGuardedElement(resolvedActiveElement)
  );
}

export interface CopyQuickLookTextContentOptions {
  relPath: string;
  cachedText: string | null;
  fetchText: (url: string) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
  copyText: (text: string) => Promise<boolean>;
  onFetchFailed: (detail?: string) => void;
}

/**
 * Resolves Quick Look text content (from cache or `/api/space/text`) and copies it
 * to the clipboard, invoking `onFetchFailed` whenever fetching fails or throws.
 */
export async function copyQuickLookTextContent({
  relPath,
  cachedText,
  fetchText,
  copyText,
  onFetchFailed,
}: CopyQuickLookTextContentOptions): Promise<boolean> {
  let rawText = cachedText;
  if (rawText === null) {
    try {
      const res = await fetchText(`/api/space/text?path=${encodeURIComponent(relPath)}`);
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        content?: string;
        error?: string;
      } | null;
      if (res.ok && body?.ok && typeof body.content === 'string') {
        rawText = body.content;
      } else {
        onFetchFailed(
          typeof body?.error === 'string' && body.error.trim() ? body.error : undefined,
        );
        return false;
      }
    } catch {
      onFetchFailed();
      return false;
    }
  }
  try {
    return await copyText(rawText);
  } catch {
    onFetchFailed();
    return false;
  }
}

/**
 * Resolves a Markdown image source path inside Quick Look relative to the active
 * workspace file, normalizing POSIX `.` and `..` segments while rejecting any
 * traversal that escapes above the workspace root.
 */
export function resolveQuickLookMarkdownImageSrc(
  rawSrc: string,
  activeRelPath: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  if (/^(https?:|data:image\/)/i.test(trimmed)) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null;

  const withoutQuery = trimmed.split(/[?#]/)[0]?.trim() ?? '';
  if (!withoutQuery) return null;

  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  if (!decoded || decoded.includes('\0')) return null;

  const normalizedSlashes = decoded.replace(/\\/g, '/');
  let baseSegments: string[] = [];
  let relSegments: string[];

  if (normalizedSlashes.startsWith('/workspace/')) {
    relSegments = normalizedSlashes.slice('/workspace/'.length).split('/');
  } else if (normalizedSlashes === '/workspace') {
    return null;
  } else if (normalizedSlashes.startsWith('/')) {
    relSegments = normalizedSlashes.slice(1).split('/');
  } else {
    const normalizedActive = normalizeWorkspaceRel(activeRelPath).replace(/\\/g, '/');
    const parentDir = normalizedActive.includes('/')
      ? normalizedActive.slice(0, normalizedActive.lastIndexOf('/'))
      : '';
    baseSegments = parentDir ? parentDir.split('/').filter(Boolean) : [];
    relSegments = normalizedSlashes.split('/');
  }

  const stack = [...baseSegments];
  for (const segment of relSegments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(segment);
    }
  }

  if (stack.length === 0) return null;
  const workspaceRel = normalizeWorkspaceRel(stack.join('/'));
  if (!workspaceRel) return null;

  return appendViewerTokenToUrl(`/api/space/file?path=${encodeURIComponent(workspaceRel)}`);
}

/**
 * Validates that an HTML preview URL returned by Hub's `POST /api/space/preview-url`
 * is strictly an isolated separate-origin http(s) URL (NEVER same-origin).
 */
export {
  isIsolatedPreviewOriginUrl,
  isMcpEmbedWindow,
  openQuickLookExternalUrl,
} from './quick-look-url';
