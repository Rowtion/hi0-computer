/**
 * Shared guard for global V3 desktop shell keyboard shortcuts.
 *
 * Ensures global shell shortcuts yield cleanly when:
 * - the event was already handled (`defaultPrevented`) or is part of an IME composition (`isComposing`),
 * - focus or the event target is inside an editable field (`input`, `textarea`, `select`, `contenteditable`,
 *   or ARIA textbox/searchbox/combobox) or a `[data-keyboard-captured="true"]` region,
 * - an active modal dialog (`[role="dialog"]` / `[role="alertdialog"]`) or modal shell state is open.
 */

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

interface DocumentLike {
  activeElement?: unknown;
  querySelector?: (selector: string) => unknown;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
const EDITABLE_CLOSEST_SELECTOR =
  'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="searchbox"], [role="combobox"]';
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

function asElementLike(node: unknown): ElementLike | null {
  if (!node || typeof node !== 'object') return null;
  return node as ElementLike;
}

function isEditableElement(node: unknown): boolean {
  const el = asElementLike(node);
  if (!el) return false;

  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (EDITABLE_TAGS.has(tag)) return true;

  if (el.isContentEditable === true) return true;

  const contentEditable = el.getAttribute?.('contenteditable');
  if (
    contentEditable === '' ||
    contentEditable === 'true' ||
    contentEditable === 'plaintext-only'
  ) {
    return true;
  }

  const role = el.getAttribute?.('role')?.toLowerCase();
  if (role && EDITABLE_ROLES.has(role)) return true;

  if (el.closest?.(EDITABLE_CLOSEST_SELECTOR)) return true;

  return false;
}

function isKeyboardCaptured(node: unknown): boolean {
  const el = asElementLike(node);
  if (!el) return false;
  if (el.getAttribute?.('data-keyboard-captured') === 'true') return true;
  return Boolean(el.closest?.('[data-keyboard-captured="true"]'));
}

export interface GlobalShortcutGuardOptions {
  /** True when a shell modal state (e.g. settings, launcher, artifacts library, setup) is open. */
  modalActive?: boolean;
  /** Optional document override for unit testing. */
  doc?: DocumentLike | null;
}

export function shouldYieldGlobalShortcut(
  ev: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'target'>,
  options?: GlobalShortcutGuardOptions,
): boolean {
  if (ev.defaultPrevented || ev.isComposing) return true;
  if (options?.modalActive) return true;

  const doc: DocumentLike | null =
    options && 'doc' in options
      ? (options.doc ?? null)
      : typeof document !== 'undefined'
        ? document
        : null;
  const activeEl = doc?.activeElement ?? null;

  if (isEditableElement(ev.target) || isEditableElement(activeEl)) return true;
  if (isKeyboardCaptured(ev.target) || isKeyboardCaptured(activeEl)) return true;
  if (doc?.querySelector?.(DIALOG_SELECTOR)) return true;

  return false;
}
