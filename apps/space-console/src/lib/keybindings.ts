import type { MessageKey } from '../i18n';
import { detectClientHostOs, type ClientHostOs } from './host-platform';

export type KeybindingCategory =
  | 'general'
  | 'spirit-orb'
  | 'window'
  | 'navigation'
  | 'quick-look';

type KeybindingScope =
  | 'global'
  | 'desktop'
  | 'spatial-strip'
  | 'quick-look'
  | 'fullscreen';

export interface KeyCombo {
  /** Cross-platform primary modifier: Cmd on macOS, Ctrl on Windows/Linux. */
  mod?: boolean;
  ctrl?: boolean;
  meta?: boolean;
  alt?: boolean;
  shift?: boolean;
  /** Case-insensitive `KeyboardEvent.key` value (e.g. `'p'`, `'/'`, `'?'`, `'ArrowLeft'`). */
  key: string;
  /** Optional physical `KeyboardEvent.code` fallback (e.g. `'KeyC'`, `'Slash'`). */
  code?: string;
}

export type KeybindingId =
  | 'command-palette'
  | 'shortcut-guide'
  | 'desktop-context-menu'
  | 'spirit-orb-capsule'
  | 'spirit-orb-panel'
  | 'snap-window-left'
  | 'snap-window-right'
  | 'snap-window-center'
  | 'spatial-strip-prev'
  | 'spatial-strip-next'
  | 'spatial-overview-open'
  | 'spatial-overview-focus'
  | 'quick-look-prev'
  | 'quick-look-next'
  | 'fullscreen-dock-peek'
  | 'fullscreen-exit';

export interface KeybindingEntry {
  id: KeybindingId;
  category: KeybindingCategory;
  scope: KeybindingScope;
  labelKey: MessageKey;
  combo: KeyCombo;
  secondaryCombo?: KeyCombo;
}

export const KEYBINDING_CATEGORY_ORDER: readonly KeybindingCategory[] = [
  'general',
  'spirit-orb',
  'window',
  'navigation',
  'quick-look',
] as const;

export const KEYBINDING_CATEGORY_LABEL_KEYS: Record<KeybindingCategory, MessageKey> = {
  general: 'keybindings.category.general',
  'spirit-orb': 'keybindings.category.spiritOrb',
  window: 'keybindings.category.window',
  navigation: 'keybindings.category.navigation',
  'quick-look': 'keybindings.category.quickLook',
};

export const SPACE_KEYBINDINGS: readonly KeybindingEntry[] = [
  {
    id: 'command-palette',
    category: 'general',
    scope: 'global',
    labelKey: 'keybindings.commandPalette',
    combo: { mod: true, shift: true, key: 'p', code: 'KeyP' },
    secondaryCombo: { mod: true, key: 'p', code: 'KeyP' },
  },
  {
    id: 'shortcut-guide',
    category: 'general',
    scope: 'global',
    labelKey: 'keybindings.shortcutGuide',
    combo: { mod: true, key: '/', code: 'Slash' },
    secondaryCombo: { key: '?' },
  },
  {
    id: 'desktop-context-menu',
    category: 'general',
    scope: 'desktop',
    labelKey: 'keybindings.desktopContextMenu',
    combo: { shift: true, key: 'F10' },
    secondaryCombo: { key: 'ContextMenu' },
  },
  {
    id: 'spirit-orb-capsule',
    category: 'spirit-orb',
    scope: 'global',
    labelKey: 'keybindings.spiritOrbCapsule',
    combo: { mod: true, key: 'k', code: 'KeyK' },
    secondaryCombo: { mod: true, key: 'j', code: 'KeyJ' },
  },
  {
    id: 'spirit-orb-panel',
    category: 'spirit-orb',
    scope: 'global',
    labelKey: 'keybindings.spiritOrbPanel',
    combo: { mod: true, shift: true, key: 'k', code: 'KeyK' },
    secondaryCombo: { mod: true, shift: true, key: 'j', code: 'KeyJ' },
  },
  {
    id: 'snap-window-left',
    category: 'window',
    scope: 'desktop',
    labelKey: 'keybindings.snapWindowLeft',
    combo: { alt: true, key: 'ArrowLeft', code: 'ArrowLeft' },
  },
  {
    id: 'snap-window-right',
    category: 'window',
    scope: 'desktop',
    labelKey: 'keybindings.snapWindowRight',
    combo: { alt: true, key: 'ArrowRight', code: 'ArrowRight' },
  },
  {
    id: 'snap-window-center',
    category: 'window',
    scope: 'desktop',
    labelKey: 'keybindings.snapWindowCenter',
    combo: { alt: true, key: 'c', code: 'KeyC' },
  },
  {
    id: 'fullscreen-dock-peek',
    category: 'window',
    scope: 'fullscreen',
    labelKey: 'keybindings.fullscreenDockPeek',
    combo: { alt: true, shift: true, key: 'd', code: 'KeyD' },
  },
  {
    id: 'fullscreen-exit',
    category: 'window',
    scope: 'fullscreen',
    labelKey: 'keybindings.fullscreenExit',
    combo: { alt: true, shift: true, key: 'f', code: 'KeyF' },
  },
  {
    id: 'spatial-strip-prev',
    category: 'navigation',
    scope: 'spatial-strip',
    labelKey: 'keybindings.spatialStripPrev',
    combo: { alt: true, key: 'ArrowLeft', code: 'ArrowLeft' },
  },
  {
    id: 'spatial-strip-next',
    category: 'navigation',
    scope: 'spatial-strip',
    labelKey: 'keybindings.spatialStripNext',
    combo: { alt: true, key: 'ArrowRight', code: 'ArrowRight' },
  },
  {
    id: 'spatial-overview-open',
    category: 'navigation',
    scope: 'spatial-strip',
    labelKey: 'keybindings.spatialOverviewOpen',
    combo: { alt: true, key: 'ArrowUp', code: 'ArrowUp' },
  },
  {
    id: 'spatial-overview-focus',
    category: 'navigation',
    scope: 'spatial-strip',
    labelKey: 'keybindings.spatialOverviewFocus',
    combo: { alt: true, key: 'ArrowDown', code: 'ArrowDown' },
  },
  {
    id: 'quick-look-prev',
    category: 'quick-look',
    scope: 'quick-look',
    labelKey: 'keybindings.quickLookPrev',
    combo: { key: 'ArrowLeft', code: 'ArrowLeft' },
  },
  {
    id: 'quick-look-next',
    category: 'quick-look',
    scope: 'quick-look',
    labelKey: 'keybindings.quickLookNext',
    combo: { key: 'ArrowRight', code: 'ArrowRight' },
  },
] as const;

const KEYBINDING_BY_ID = new Map<KeybindingId, KeybindingEntry>(
  SPACE_KEYBINDINGS.map((entry) => [entry.id, entry]),
);

export function getKeybinding(id: KeybindingId): KeybindingEntry {
  const entry = KEYBINDING_BY_ID.get(id);
  if (!entry) {
    throw new Error(`Unknown keybinding id: ${id}`);
  }
  return entry;
}

const KEY_DISPLAY_MAP: Record<string, { mac: string; other: string }> = {
  ArrowLeft: { mac: '←', other: '←' },
  ArrowRight: { mac: '→', other: '→' },
  ArrowUp: { mac: '↑', other: '↑' },
  ArrowDown: { mac: '↓', other: '↓' },
  Escape: { mac: 'Esc', other: 'Esc' },
  Enter: { mac: '↵', other: 'Enter' },
  ContextMenu: { mac: 'Menu', other: 'Menu' },
};

function formatKeyCap(key: string, os: ClientHostOs): string {
  const mapped = KEY_DISPLAY_MAP[key];
  if (mapped) {
    return os === 'macos' ? mapped.mac : mapped.other;
  }
  if (key.length === 1) {
    return key.toUpperCase();
  }
  return key;
}

/**
 * Returns individual keycap tokens for rendering `<kbd>` badges.
 * macOS uses standard symbols (`⌘`, `⇧`, `⌥`, `⌃`); Windows/Linux use text labels (`Ctrl`, `Shift`, `Alt`).
 */
export function formatKeyComboTokens(
  combo: KeyCombo,
  os: ClientHostOs = detectClientHostOs(),
): string[] {
  const isMac = os === 'macos';
  const tokens: string[] = [];

  if (combo.mod) {
    tokens.push(isMac ? '⌘' : 'Ctrl');
  }
  if (combo.ctrl) {
    tokens.push(isMac ? '⌃' : 'Ctrl');
  }
  if (combo.meta) {
    tokens.push(isMac ? '⌘' : 'Win');
  }
  if (combo.alt) {
    tokens.push(isMac ? '⌥' : 'Alt');
  }
  if (combo.shift) {
    tokens.push(isMac ? '⇧' : 'Shift');
  }

  tokens.push(formatKeyCap(combo.key, os));
  return tokens;
}

/**
 * Formats a key combo into a compact string (`⌘⇧P` on macOS, `Ctrl+Shift+P` on Windows/Linux).
 */
export function formatKeyCombo(
  combo: KeyCombo,
  os: ClientHostOs = detectClientHostOs(),
): string {
  const tokens = formatKeyComboTokens(combo, os);
  return os === 'macos' ? tokens.join('') : tokens.join('+');
}

export function formatKeybindingTokens(
  entryOrId: KeybindingEntry | KeybindingId,
  os: ClientHostOs = detectClientHostOs(),
): string[] {
  const entry = typeof entryOrId === 'string' ? getKeybinding(entryOrId) : entryOrId;
  return formatKeyComboTokens(entry.combo, os);
}

export interface KeyboardEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
}

export function matchesKeyCombo(ev: KeyboardEventLike, combo: KeyCombo): boolean {
  const meta = Boolean(ev.metaKey);
  const ctrl = Boolean(ev.ctrlKey);
  const alt = Boolean(ev.altKey);
  const shift = Boolean(ev.shiftKey);

  if (combo.mod) {
    if (!meta && !ctrl) return false;
  } else {
    if (Boolean(combo.meta) !== meta) return false;
    if (Boolean(combo.ctrl) !== ctrl) return false;
  }

  if (Boolean(combo.alt) !== alt) return false;

  // For shifted punctuation like `?`, browsers report `ev.shiftKey = true` with `ev.key = '?'`.
  if (combo.key === '?') {
    if (ev.key === '?' && !meta && !ctrl && !alt) {
      return true;
    }
    return false;
  }

  if (Boolean(combo.shift) !== shift) return false;

  const expectedKeyLower = combo.key.toLowerCase();
  if (ev.key.toLowerCase() === expectedKeyLower) {
    return true;
  }
  if (combo.code && ev.code === combo.code) {
    return true;
  }
  return false;
}

export function matchesKeybinding(
  ev: KeyboardEventLike,
  entryOrId: KeybindingEntry | KeybindingId,
): boolean {
  const entry = typeof entryOrId === 'string' ? getKeybinding(entryOrId) : entryOrId;
  if (matchesKeyCombo(ev, entry.combo)) return true;
  if (entry.secondaryCombo && matchesKeyCombo(ev, entry.secondaryCombo)) return true;
  return false;
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

function asElementLike(node: unknown): ElementLike | null {
  if (!node || typeof node !== 'object') return null;
  return node as ElementLike;
}

export function isEditableKeyboardTarget(node: unknown): boolean {
  const el = asElementLike(node);
  if (!el) return false;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  const contentEditableAttr = el.getAttribute?.('contenteditable');
  if (contentEditableAttr === '' || contentEditableAttr === 'true' || contentEditableAttr === 'plaintext-only') {
    return true;
  }
  if (el.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]')) {
    return true;
  }
  return false;
}

export function isKeyboardCaptured(target: unknown, activeElement?: unknown): boolean {
  const check = (node: unknown): boolean => {
    const el = asElementLike(node);
    if (!el) return false;
    if (el.getAttribute?.('data-keyboard-captured') === 'true') return true;
    return Boolean(el.closest?.('[data-keyboard-captured="true"]'));
  };
  return check(target) || check(activeElement);
}

export interface GlobalShortcutGuardOptions {
  event: KeyboardEventLike;
  activeElement?: unknown;
  controlState?: string;
  interactionBlocked?: boolean;
}

/**
 * Returns true when global Space Console shortcuts (`Cmd/Ctrl+Shift+P`, `Cmd/Ctrl+P`,
 * `Cmd/Ctrl+/`, `?`) must be suppressed due to agent control, handoff, onboarding,
 * IME composition, editable focus, or explicit keyboard capture.
 */
export function shouldSuppressGlobalShortcut({
  event,
  activeElement,
  controlState,
  interactionBlocked = false,
}: GlobalShortcutGuardOptions): boolean {
  if (interactionBlocked) return true;
  if (controlState === 'AGENT_CONTROL' || controlState === 'AWAITING_HUMAN') return true;
  if (event.isComposing || event.keyCode === 229) return true;
  if (isKeyboardCaptured(event.target, activeElement)) return true;
  if (isEditableKeyboardTarget(event.target) || isEditableKeyboardTarget(activeElement)) return true;
  return false;
}

function comboSignature(combo: KeyCombo): string {
  const parts: string[] = [];
  if (combo.mod) parts.push('mod');
  if (combo.ctrl) parts.push('ctrl');
  if (combo.meta) parts.push('meta');
  if (combo.alt) parts.push('alt');
  if (combo.shift) parts.push('shift');
  parts.push(combo.key.toLowerCase());
  return parts.join('+');
}

export interface DuplicateKeybindingConflict {
  signature: string;
  scope: KeybindingScope;
  ids: [KeybindingId, KeybindingId];
}

/**
 * Detects conflicting keybinding signatures registered in the same scope
 * (or where either binding has `global` scope).
 */
export function findDuplicateKeybindings(
  entries: readonly KeybindingEntry[] = SPACE_KEYBINDINGS,
): DuplicateKeybindingConflict[] {
  const conflicts: DuplicateKeybindingConflict[] = [];
  const seen: Array<{ sig: string; scope: KeybindingScope; id: KeybindingId }> = [];

  for (const entry of entries) {
    const combos = entry.secondaryCombo ? [entry.combo, entry.secondaryCombo] : [entry.combo];
    for (const combo of combos) {
      const sig = comboSignature(combo);
      for (const prev of seen) {
        if (prev.sig !== sig || prev.id === entry.id) continue;
        const scopesOverlap =
          prev.scope === entry.scope || prev.scope === 'global' || entry.scope === 'global';
        if (scopesOverlap) {
          conflicts.push({
            signature: sig,
            scope: entry.scope,
            ids: [prev.id, entry.id],
          });
        }
      }
      seen.push({ sig, scope: entry.scope, id: entry.id });
    }
  }

  return conflicts;
}
