import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { isSettingsRouteId, SETTINGS_ROUTES } from '@hi0/protocol';
import {
  createEscapeStack,
  ESCAPE_LAYER_PRIORITY,
} from '../src/lib/escape-stack';
import {
  findDuplicateKeybindings,
  formatKeybindingTokens,
  formatKeyCombo,
  formatKeyComboTokens,
  getKeybinding,
  isEditableKeyboardTarget,
  isKeyboardCaptured,
  matchesKeybinding,
  matchesKeyCombo,
  shouldSuppressGlobalShortcut,
  SPACE_KEYBINDINGS,
  type KeybindingEntry,
} from '../src/lib/keybindings';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.module\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default new Proxy({}, { get: (_, prop) => String(prop) });',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default "";' };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const content = readFileSync(fileURLToPath(url.split('?')[0]), 'utf8');
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(content) + ';' };
  }
  return nextLoad(url, context);
}
`;

register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource).toString('base64')}`);

const {
  filterCommandItems,
  fuzzyScoreText,
  CommandPalette,
} = await import('../src/components/CommandPalette');
const {
  ShortcutCatalogList,
  ShortcutGuideModal,
} = await import('../src/components/ShortcutGuideModal');
const { resolveVisibleRoute } = await import('../src/settings/SettingsModal');
import type { CommandPaletteItem } from '../src/components/CommandPalette';

class FakeEventTarget implements EventTarget {
  private listeners = new Map<
    string,
    Array<{ listener: EventListenerOrEventListenerObject; capture: boolean }>
  >();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
    let list = this.listeners.get(type);
    if (!list) {
      list = [];
      this.listeners.set(type, list);
    }
    list.push({ listener, capture });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = Boolean(typeof options === 'boolean' ? options : options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((item) => item.listener === listener && item.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(event: Event): boolean {
    const list = this.listeners.get(event.type);
    if (list) {
      for (const { listener } of [...list]) {
        if ((event as { __immediateStopped?: boolean }).__immediateStopped) break;
        if (typeof listener === 'function') {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      }
    }
    return !event.defaultPrevented;
  }
}

function dispatchEscape(target: FakeEventTarget): boolean {
  let prevented = false;
  let immediateStopped = false;
  const ev = {
    type: 'keydown',
    key: 'Escape',
    isComposing: false,
    get defaultPrevented() {
      return prevented;
    },
    get __immediateStopped() {
      return immediateStopped;
    },
    preventDefault() {
      prevented = true;
    },
    stopImmediatePropagation() {
      immediateStopped = true;
    },
  } as unknown as Event;
  target.dispatchEvent(ev);
  return prevented;
}

test('formatKeyCombo and formatKeyComboTokens render macOS symbols and Windows/Linux labels', () => {
  const paletteCombo = getKeybinding('command-palette').combo;
  assert.deepEqual(formatKeyComboTokens(paletteCombo, 'macos'), ['⌘', '⇧', 'P']);
  assert.equal(formatKeyCombo(paletteCombo, 'macos'), '⌘⇧P');
  assert.deepEqual(formatKeyComboTokens(paletteCombo, 'windows'), ['Ctrl', 'Shift', 'P']);
  assert.equal(formatKeyCombo(paletteCombo, 'windows'), 'Ctrl+Shift+P');
  assert.deepEqual(formatKeyComboTokens(paletteCombo, 'linux'), ['Ctrl', 'Shift', 'P']);
  assert.equal(formatKeyCombo(paletteCombo, 'linux'), 'Ctrl+Shift+P');

  const snapLeft = getKeybinding('snap-window-left').combo;
  assert.deepEqual(formatKeyComboTokens(snapLeft, 'macos'), ['⌥', '←']);
  assert.equal(formatKeyCombo(snapLeft, 'macos'), '⌥←');
  assert.deepEqual(formatKeyComboTokens(snapLeft, 'windows'), ['Alt', '←']);
  assert.equal(formatKeyCombo(snapLeft, 'windows'), 'Alt+←');

  assert.deepEqual(formatKeybindingTokens('shortcut-guide', 'macos'), ['⌘', '/']);
  assert.deepEqual(formatKeybindingTokens('shortcut-guide', 'linux'), ['Ctrl', '/']);
});

test('SPACE_KEYBINDINGS has zero duplicate conflicts and findDuplicateKeybindings catches real collisions', () => {
  assert.deepEqual(findDuplicateKeybindings(SPACE_KEYBINDINGS), []);

  const withConflict: KeybindingEntry[] = [
    ...SPACE_KEYBINDINGS,
    {
      id: 'snap-window-center',
      category: 'window',
      scope: 'global',
      labelKey: 'keybindings.snapWindowCenter',
      combo: { mod: true, key: 'k', code: 'KeyK' },
    },
  ];
  const conflicts = findDuplicateKeybindings(withConflict);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].signature, 'mod+k');
  assert.deepEqual(conflicts[0].ids, ['spirit-orb-capsule', 'snap-window-center']);
});

test('matchesKeybinding matches primary and secondary combos without cross-firing Spirit Orb bindings', () => {
  assert.equal(
    matchesKeybinding({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true }, 'command-palette'),
    true,
  );
  assert.equal(
    matchesKeybinding({ key: 'p', code: 'KeyP', ctrlKey: true }, 'command-palette'),
    true,
  );
  assert.equal(
    matchesKeybinding({ key: 'k', code: 'KeyK', metaKey: true }, 'command-palette'),
    false,
  );
  assert.equal(
    matchesKeybinding({ key: 'k', code: 'KeyK', metaKey: true }, 'spirit-orb-capsule'),
    true,
  );
  assert.equal(
    matchesKeybinding({ key: '/', code: 'Slash', metaKey: true }, 'shortcut-guide'),
    true,
  );
  assert.equal(
    matchesKeybinding({ key: '?', shiftKey: true }, 'shortcut-guide'),
    true,
  );
  assert.equal(
    matchesKeyCombo({ key: '?', metaKey: true, shiftKey: true }, { key: '?' }),
    false,
  );
});

test('fuzzyScoreText and filterCommandItems rank exact, prefix, substring, and subsequence matches', () => {
  assert.ok(fuzzyScoreText('Pause VM', 'Pause VM') > fuzzyScoreText('Pause', 'Pause VM'));
  assert.ok(fuzzyScoreText('Pause', 'Pause VM') > fuzzyScoreText('VM', 'Pause VM'));
  assert.ok(fuzzyScoreText('pvm', 'Pause VM') > 0);
  assert.equal(fuzzyScoreText('zzz', 'Pause VM'), -1);

  const items: Array<Pick<CommandPaletteItem, 'id' | 'title' | 'description' | 'keywords'>> = [
    { id: '1', title: 'Restart VM', description: 'Reboot Space Console runtime', keywords: ['reboot'] },
    { id: '2', title: 'Pause VM', description: 'Suspend running sandbox', keywords: ['suspend'] },
    { id: '3', title: 'Appearance & Wallpaper', keywords: ['theme', 'dark'] },
    { id: '4', title: 'Show Keyboard Shortcuts', keywords: ['hotkeys', 'help'] },
  ];

  assert.equal(filterCommandItems(items, '').length, 4);
  assert.deepEqual(
    filterCommandItems(items, 'pvm').map((i) => i.id),
    ['2'],
  );
  assert.deepEqual(
    filterCommandItems(items, 'theme').map((i) => i.id),
    ['3'],
  );
  assert.deepEqual(
    filterCommandItems(items, 'reboot').map((i) => i.id),
    ['1'],
  );
  assert.deepEqual(filterCommandItems(items, 'nonexistent-xyz'), []);
});

test('shouldSuppressGlobalShortcut blocks editable targets, IME composition, keyboard-captured elements, and agent control states', () => {
  const inputTarget = { tagName: 'INPUT' };
  const textareaTarget = { tagName: 'TEXTAREA' };
  const selectTarget = { tagName: 'SELECT' };
  const contentEditableTarget = { tagName: 'DIV', isContentEditable: true };
  const capturedTarget = {
    tagName: 'DIV',
    getAttribute: (name: string) => (name === 'data-keyboard-captured' ? 'true' : null),
  };
  const bodyTarget = { tagName: 'BODY' };

  assert.equal(isEditableKeyboardTarget(inputTarget), true);
  assert.equal(isEditableKeyboardTarget(textareaTarget), true);
  assert.equal(isEditableKeyboardTarget(selectTarget), true);
  assert.equal(isEditableKeyboardTarget(contentEditableTarget), true);
  assert.equal(isEditableKeyboardTarget(bodyTarget), false);
  assert.equal(isKeyboardCaptured(capturedTarget), true);
  assert.equal(isKeyboardCaptured(bodyTarget), false);

  // `?` suppressed inside editable input
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: '?', shiftKey: true, target: inputTarget },
      activeElement: inputTarget,
      controlState: 'USER_CONTROL',
    }),
    true,
  );

  // Allowed on desktop canvas when in USER_CONTROL
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: '?', shiftKey: true, target: bodyTarget },
      activeElement: bodyTarget,
      controlState: 'USER_CONTROL',
    }),
    false,
  );

  // Suppressed during AGENT_CONTROL, AWAITING_HUMAN, onboarding (interactionBlocked), IME, or keyboard capture
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: 'p', metaKey: true, target: bodyTarget },
      controlState: 'AGENT_CONTROL',
    }),
    true,
  );
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: 'p', metaKey: true, target: bodyTarget },
      controlState: 'AWAITING_HUMAN',
    }),
    true,
  );
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: 'p', metaKey: true, target: bodyTarget },
      interactionBlocked: true,
    }),
    true,
  );
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: 'p', metaKey: true, isComposing: true, target: bodyTarget },
    }),
    true,
  );
  assert.equal(
    shouldSuppressGlobalShortcut({
      event: { key: '/', metaKey: true, target: capturedTarget },
    }),
    true,
  );
});

test('escape-stack dismisses SYSTEM_CONTEXT_MENU > SHORTCUT_GUIDE > COMMAND_PALETTE > SETTINGS_MODAL in order', () => {
  assert.ok(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU > ESCAPE_LAYER_PRIORITY.ONBOARDING);
  assert.ok(ESCAPE_LAYER_PRIORITY.ONBOARDING > ESCAPE_LAYER_PRIORITY.SHORTCUT_GUIDE);
  assert.ok(ESCAPE_LAYER_PRIORITY.SHORTCUT_GUIDE > ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE);
  assert.ok(ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE > ESCAPE_LAYER_PRIORITY.LAUNCHER);
  assert.ok(ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE > ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL);

  const target = new FakeEventTarget();
  const stack = createEscapeStack(target);
  const dismissed: string[] = [];

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    dismissed.push('settings');
    unsubSettings();
  });
  const unsubPalette = stack.register(ESCAPE_LAYER_PRIORITY.COMMAND_PALETTE, () => {
    dismissed.push('command-palette');
    unsubPalette();
  });
  const unsubGuide = stack.register(ESCAPE_LAYER_PRIORITY.SHORTCUT_GUIDE, () => {
    dismissed.push('shortcut-guide');
    unsubGuide();
  });
  const unsubMenu = stack.register(ESCAPE_LAYER_PRIORITY.SYSTEM_CONTEXT_MENU, () => {
    dismissed.push('context-menu');
    unsubMenu();
  });

  assert.equal(dispatchEscape(target), true);
  assert.equal(dispatchEscape(target), true);
  assert.equal(dispatchEscape(target), true);
  assert.equal(dispatchEscape(target), true);
  assert.deepEqual(dismissed, ['context-menu', 'shortcut-guide', 'command-palette', 'settings']);
});

test('general/shortcuts is registered in SETTINGS_ROUTES and overlays render SSR markup cleanly', () => {
  assert.ok(SETTINGS_ROUTES.includes('general/shortcuts'));
  assert.equal(isSettingsRouteId('general/shortcuts'), true);
  assert.equal(resolveVisibleRoute('general/shortcuts'), 'general/shortcuts');

  const catalogHtml = renderToStaticMarkup(
    React.createElement(ShortcutCatalogList, { hostOs: 'macos' }),
  );
  assert.match(catalogHtml, /data-shortcut-id="command-palette"/);
  assert.match(catalogHtml, /data-shortcut-id="spirit-orb-capsule"/);
  assert.match(catalogHtml, /data-shortcut-id="snap-window-left"/);

  const paletteHtml = renderToStaticMarkup(
    React.createElement(CommandPalette, {
      open: true,
      onClose: () => {},
      apps: [],
      vmLifecycleState: 'running',
      hostOs: 'macos',
      onLaunchApp: () => {},
      onOpenSettings: () => {},
      onOpenShortcutGuide: () => {},
      onOpenSpiritOrb: () => {},
      onPauseVm: () => {},
      onResumeVm: () => {},
      onRestartVm: () => {},
      onResetVm: () => {},
    }),
  );
  assert.match(paletteHtml, /data-testid="command-palette"/);
  assert.match(paletteHtml, /Pause VM/);
  assert.match(paletteHtml, /Restart VM/);

  const guideHtml = renderToStaticMarkup(
    React.createElement(ShortcutGuideModal, {
      open: true,
      onClose: () => {},
      hostOs: 'windows',
    }),
  );
  assert.match(guideHtml, /data-testid="shortcut-guide-modal"/);
  assert.match(guideHtml, /Ctrl/);
});
