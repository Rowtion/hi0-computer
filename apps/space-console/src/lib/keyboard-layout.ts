type KeyboardLayoutMapLike = ReadonlyMap<string, string> | Iterable<readonly [string, string]>;

interface KeyboardLike {
  getLayoutMap?: () => Promise<KeyboardLayoutMapLike>;
}

interface NavigatorWithKeyboard {
  keyboard?: KeyboardLike;
}

interface WlandKeymapsModule {
  matchLayout: (
    map: ReadonlyMap<string, string> | Iterable<[string, string]>,
  ) => string | null;
  layoutKeymap: (name: string) => string;
}

interface DetectNonUsKeymapOptions {
  navigator?: NavigatorWithKeyboard | undefined;
  loadKeymaps?: () => Promise<WlandKeymapsModule>;
}

/**
 * Unshifted level-0 characters for all 49 US QWERTY keys in wland 0.1.0-261208-e72f4c9
 * (48 ANSI keys including Space, plus ISO IntlBackslash: '<').
 */
const US_QWERTY_KEYS: Readonly<Record<string, string>> = {
  Digit1: '1',
  Digit2: '2',
  Digit3: '3',
  Digit4: '4',
  Digit5: '5',
  Digit6: '6',
  Digit7: '7',
  Digit8: '8',
  Digit9: '9',
  Digit0: '0',
  Minus: '-',
  Equal: '=',
  KeyQ: 'q',
  KeyW: 'w',
  KeyE: 'e',
  KeyR: 'r',
  KeyT: 't',
  KeyY: 'y',
  KeyU: 'u',
  KeyI: 'i',
  KeyO: 'o',
  KeyP: 'p',
  BracketLeft: '[',
  BracketRight: ']',
  KeyA: 'a',
  KeyS: 's',
  KeyD: 'd',
  KeyF: 'f',
  KeyG: 'g',
  KeyH: 'h',
  KeyJ: 'j',
  KeyK: 'k',
  KeyL: 'l',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Backslash: '\\',
  KeyZ: 'z',
  KeyX: 'x',
  KeyC: 'c',
  KeyV: 'v',
  KeyB: 'b',
  KeyN: 'n',
  KeyM: 'm',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: ' ',
  IntlBackslash: '<',
};

function defaultLoadKeymaps(): Promise<WlandKeymapsModule> {
  return import('wland/keymaps');
}

/**
 * Detects a non-US keyboard layout via the Keyboard API and returns its XKB keymap string.
 *
 * Returns `null` without importing `wland/keymaps` when `navigator.keyboard.getLayoutMap`
 * is unavailable (Safari, Firefox), rejects, returns an empty map, or matches US QWERTY.
 */
export async function detectNonUsKeymap(
  options?: DetectNonUsKeymapOptions,
): Promise<string | null> {
  const nav =
    options && 'navigator' in options
      ? options.navigator
      : (globalThis.navigator as NavigatorWithKeyboard | undefined);
  const keyboard = nav?.keyboard;
  const getLayoutMap = keyboard?.getLayoutMap;
  if (typeof getLayoutMap !== 'function') {
    return null;
  }

  let layoutMap: KeyboardLayoutMapLike;
  try {
    layoutMap = await getLayoutMap.call(keyboard);
  } catch {
    return null;
  }

  const entries: Array<[string, string]> = [];
  let hasNonUsMismatch = false;

  try {
    for (const [code, ch] of layoutMap) {
      if (typeof ch !== 'string' || !ch) continue;
      entries.push([code, ch]);
      if (code === 'IntlRo') {
        // IntlRo only appears in non-US layouts (br) in wland 0.1.0-261208-e72f4c9.
        hasNonUsMismatch = true;
        continue;
      }
      const expected = Object.hasOwn(US_QWERTY_KEYS, code) ? US_QWERTY_KEYS[code] : undefined;
      if (expected !== undefined && ch.toLowerCase() !== expected) {
        hasNonUsMismatch = true;
      }
    }
  } catch {
    return null;
  }

  if (entries.length === 0 || !hasNonUsMismatch) {
    return null;
  }

  try {
    const loadKeymaps = options?.loadKeymaps ?? defaultLoadKeymaps;
    const { matchLayout, layoutKeymap } = await loadKeymaps();
    const detected = matchLayout(entries);
    if (!detected || detected === 'us') {
      return null;
    }
    return layoutKeymap(detected);
  } catch {
    return null;
  }
}
