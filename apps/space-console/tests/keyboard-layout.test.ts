import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { detectNonUsKeymap } from '../src/lib/keyboard-layout';

const consoleRoot = resolve(import.meta.dirname, '..');

const US_QWERTY_ANSI_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['Digit1', '1'],
  ['Digit2', '2'],
  ['Digit3', '3'],
  ['Digit4', '4'],
  ['Digit5', '5'],
  ['Digit6', '6'],
  ['Digit7', '7'],
  ['Digit8', '8'],
  ['Digit9', '9'],
  ['Digit0', '0'],
  ['Minus', '-'],
  ['Equal', '='],
  ['KeyQ', 'q'],
  ['KeyW', 'w'],
  ['KeyE', 'e'],
  ['KeyR', 'r'],
  ['KeyT', 't'],
  ['KeyY', 'y'],
  ['KeyU', 'u'],
  ['KeyI', 'i'],
  ['KeyO', 'o'],
  ['KeyP', 'p'],
  ['BracketLeft', '['],
  ['BracketRight', ']'],
  ['KeyA', 'a'],
  ['KeyS', 's'],
  ['KeyD', 'd'],
  ['KeyF', 'f'],
  ['KeyG', 'g'],
  ['KeyH', 'h'],
  ['KeyJ', 'j'],
  ['KeyK', 'k'],
  ['KeyL', 'l'],
  ['Semicolon', ';'],
  ['Quote', "'"],
  ['Backquote', '`'],
  ['Backslash', '\\'],
  ['KeyZ', 'z'],
  ['KeyX', 'x'],
  ['KeyC', 'c'],
  ['KeyV', 'v'],
  ['KeyB', 'b'],
  ['KeyN', 'n'],
  ['KeyM', 'm'],
  ['Comma', ','],
  ['Period', '.'],
  ['Slash', '/'],
  ['Space', ' '],
];

function createUsQwertyMap(overrides?: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>(US_QWERTY_ANSI_ENTRIES);
  if (overrides) {
    for (const [code, ch] of Object.entries(overrides)) {
      map.set(code, ch);
    }
  }
  return map;
}

test('detectNonUsKeymap skips wland/keymaps loader when getLayoutMap is unavailable, rejects, or returns empty', async () => {
  let loadCount = 0;
  const loadKeymaps = async () => {
    loadCount += 1;
    return import('wland/keymaps');
  };

  // Safari / Firefox: missing navigator or navigator.keyboard.getLayoutMap
  assert.equal(await detectNonUsKeymap({ navigator: undefined, loadKeymaps }), null);
  assert.equal(await detectNonUsKeymap({ navigator: {}, loadKeymaps }), null);
  assert.equal(await detectNonUsKeymap({ navigator: { keyboard: {} }, loadKeymaps }), null);

  // Restricted context / cross-origin iframe: getLayoutMap rejects
  assert.equal(
    await detectNonUsKeymap({
      navigator: {
        keyboard: {
          getLayoutMap: async () => {
            throw new DOMException('Not allowed', 'SecurityError');
          },
        },
      },
      loadKeymaps,
    }),
    null,
  );

  // Empty map or map containing only empty strings
  assert.equal(
    await detectNonUsKeymap({
      navigator: { keyboard: { getLayoutMap: async () => new Map() } },
      loadKeymaps,
    }),
    null,
  );
  assert.equal(
    await detectNonUsKeymap({
      navigator: {
        keyboard: {
          getLayoutMap: async () =>
            new Map([
              ['KeyA', ''],
              ['KeyB', ''],
            ]),
        },
      },
      loadKeymaps,
    }),
    null,
  );

  assert.equal(loadCount, 0, 'wland/keymaps loader must not be invoked on unsupported/empty/error paths');
});

test('detectNonUsKeymap skips wland/keymaps loader for standard US QWERTY maps', async () => {
  let loadCount = 0;
  const loadKeymaps = async () => {
    loadCount += 1;
    return import('wland/keymaps');
  };

  // 48-key ANSI US QWERTY
  assert.equal(
    await detectNonUsKeymap({
      navigator: { keyboard: { getLayoutMap: async () => createUsQwertyMap() } },
      loadKeymaps,
    }),
    null,
  );

  // 49-key US QWERTY including IntlBackslash: '<' and uppercase variants
  const usWithIsoAndUpper = createUsQwertyMap({
    IntlBackslash: '<',
    KeyQ: 'Q',
    KeyZ: 'Z',
    UnknownKey: '?',
  });
  assert.equal(
    await detectNonUsKeymap({
      navigator: { keyboard: { getLayoutMap: async () => usWithIsoAndUpper } },
      loadKeymaps,
    }),
    null,
  );

  assert.equal(loadCount, 0, 'wland/keymaps loader must not be invoked on US QWERTY maps');
});

test('detectNonUsKeymap loads wland/keymaps and matches wland matchLayout for non-US layouts', async () => {
  const realKeymaps = await import('wland/keymaps');

  const cases: Array<{ expectedLayout: string; map: Map<string, string> }> = [
    {
      expectedLayout: 'gb',
      map: createUsQwertyMap({ Backslash: '#', IntlBackslash: '\\' }),
    },
    {
      expectedLayout: 'de',
      map: createUsQwertyMap({
        Minus: 'ß',
        KeyY: 'z',
        KeyZ: 'y',
        BracketLeft: 'ü',
        BracketRight: '+',
        Semicolon: 'ö',
        Quote: 'ä',
      }),
    },
    {
      expectedLayout: 'fr',
      map: createUsQwertyMap({
        Digit1: '&',
        Digit2: 'é',
        Digit3: '"',
        Digit4: "'",
        Digit5: '(',
        Digit6: '-',
        Digit7: 'è',
        Digit8: '_',
        Digit9: 'ç',
        Digit0: 'à',
        Minus: ')',
        KeyQ: 'a',
        KeyW: 'z',
        BracketRight: '$',
        KeyA: 'q',
        Semicolon: 'm',
        Quote: 'ù',
        Backquote: '²',
        Backslash: '*',
        KeyZ: 'w',
        KeyM: ',',
        Comma: ';',
        Period: ':',
        Slash: '!',
      }),
    },
    {
      expectedLayout: 'us(intl)',
      map: (() => {
        const m = createUsQwertyMap({ IntlBackslash: '\\' });
        m.delete('Quote');
        m.delete('Backquote');
        return m;
      })(),
    },
    {
      expectedLayout: 'us(dvorak)',
      map: createUsQwertyMap({
        Minus: '[',
        Equal: ']',
        KeyQ: "'",
        KeyW: ',',
        KeyE: '.',
        KeyR: 'p',
        KeyT: 'y',
        KeyY: 'f',
        KeyU: 'g',
        KeyI: 'c',
        KeyO: 'r',
        KeyP: 'l',
        BracketLeft: '/',
        BracketRight: '=',
        KeyS: 'o',
        KeyD: 'e',
        KeyF: 'u',
        KeyG: 'i',
        KeyH: 'd',
        KeyJ: 'h',
        KeyK: 't',
        KeyL: 'n',
        Semicolon: 's',
        Quote: '-',
        KeyZ: ';',
        KeyX: 'q',
        KeyC: 'j',
        KeyV: 'k',
        KeyB: 'x',
        KeyN: 'b',
        Comma: 'w',
        Period: 'v',
        Slash: 'z',
      }),
    },
    {
      expectedLayout: 'us(colemak)',
      map: createUsQwertyMap({
        KeyE: 'f',
        KeyR: 'p',
        KeyT: 'g',
        KeyY: 'j',
        KeyU: 'l',
        KeyI: 'u',
        KeyO: 'y',
        KeyP: ';',
        KeyS: 'r',
        KeyD: 's',
        KeyF: 't',
        KeyG: 'd',
        KeyJ: 'n',
        KeyK: 'e',
        KeyL: 'i',
        Semicolon: 'o',
        KeyN: 'k',
        IntlBackslash: '-',
      }),
    },
    {
      expectedLayout: 'br',
      map: createUsQwertyMap({
        BracketRight: '[',
        Semicolon: 'ç',
        Backquote: "'",
        Backslash: ']',
        Slash: ';',
        IntlBackslash: '\\',
        IntlRo: '/',
      }),
    },
  ];

  for (const { expectedLayout, map } of cases) {
    let loadCount = 0;
    const keymap = await detectNonUsKeymap({
      navigator: { keyboard: { getLayoutMap: async () => map } },
      loadKeymaps: async () => {
        loadCount += 1;
        return realKeymaps;
      },
    });

    assert.equal(loadCount, 1, `Expected wland/keymaps loader to run once for ${expectedLayout}`);
    const expectedDetected = realKeymaps.matchLayout(map);
    assert.equal(expectedDetected, expectedLayout);
    assert.equal(keymap, realKeymaps.layoutKeymap(expectedLayout));
  }
});

test('detectNonUsKeymap treats IntlRo as a non-US trigger even when all other keys match US', async () => {
  const realKeymaps = await import('wland/keymaps');
  let loadCount = 0;

  // Minimal map containing only IntlRo: '/' resolves to 'br' in wland
  const brIntlRoOnly = new Map<string, string>([['IntlRo', '/']]);
  const keymap = await detectNonUsKeymap({
    navigator: { keyboard: { getLayoutMap: async () => brIntlRoOnly } },
    loadKeymaps: async () => {
      loadCount += 1;
      return realKeymaps;
    },
  });

  assert.equal(loadCount, 1);
  assert.equal(realKeymaps.matchLayout(brIntlRoOnly), 'br');
  assert.equal(keymap, realKeymaps.layoutKeymap('br'));
});

test('detectNonUsKeymap returns null if loader fails or matchLayout still picks us', async () => {
  const realKeymaps = await import('wland/keymaps');

  // Loader failure is swallowed cleanly
  assert.equal(
    await detectNonUsKeymap({
      navigator: { keyboard: { getLayoutMap: async () => createUsQwertyMap({ KeyY: 'z' }) } },
      loadKeymaps: async () => {
        throw new Error('chunk fetch failed');
      },
    }),
    null,
  );

  // Single unrecognized symbol on an otherwise-US map: pre-check falls through, matchLayout still picks 'us'
  let loadCount = 0;
  const mostlyUs = createUsQwertyMap({ KeyQ: '☃' });
  const result = await detectNonUsKeymap({
    navigator: { keyboard: { getLayoutMap: async () => mostlyUs } },
    loadKeymaps: async () => {
      loadCount += 1;
      return realKeymaps;
    },
  });
  assert.equal(loadCount, 1);
  assert.equal(realKeymaps.matchLayout(mostlyUs), 'us');
  assert.equal(result, null);
});

test('WlandStage gates keyboard layout sync behind detectNonUsKeymap and keeps keymaps chunk lazy', () => {
  const stageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.doesNotMatch(
    stageSrc,
    /import\(['"]wland\/keymaps['"]\)/,
    'WlandStage.tsx must not directly import wland/keymaps',
  );
  assert.match(
    stageSrc,
    /import\s*\{[^}]*\bdetectNonUsKeymap\b[^}]*\}\s*from\s*['"]\.\/lib\/keyboard-layout['"]/,
  );
  assert.match(
    stageSrc,
    /if\s*\(\s*!cancelled\s*&&\s*typeof\s+wl\.engine\.setKeymap\s*===\s*['"]function['"]\s*\)\s*\{[\s\S]*?detectNonUsKeymap\(\)/,
  );

  const distIndexHtml = resolve(consoleRoot, 'dist/index.html');
  const distAssetsDir = resolve(consoleRoot, 'dist/assets');
  if (existsSync(distIndexHtml) && existsSync(distAssetsDir)) {
    const indexHtml = readFileSync(distIndexHtml, 'utf8');
    const keymapChunks = readdirSync(distAssetsDir).filter(
      (name) => name.startsWith('keymaps-') && name.endsWith('.js'),
    );
    assert.ok(keymapChunks.length > 0, 'Expected separate lazy keymaps-*.js chunk in dist/assets');
    for (const chunk of keymapChunks) {
      assert.equal(
        indexHtml.includes(chunk),
        false,
        `Lazy chunk ${chunk} must not be eagerly preloaded in dist/index.html`,
      );
    }
  }
});
