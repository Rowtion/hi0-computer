import assert from 'node:assert/strict';
import test from 'node:test';
import type { EditorLanguage } from '../src/lib/file-types';
import { renderMarkdownDocument, tokenizeCodeLine } from '../src/native-apps/editor-render';

test('renderMarkdownDocument never infinite-loops on empty heading templates or fenced info strings', () => {
  // Exact 4-byte template produced by Text Editor "New Markdown" that previously froze Split/Preview
  const emptyHeadingBlocks = renderMarkdownDocument('# \n\n');
  assert.equal(emptyHeadingBlocks.length, 1);

  const hashLevels = renderMarkdownDocument('# \n## \n### \n#### \n##### \n###### ');
  assert.equal(hashLevels.length, 6);

  const fencedWithArgs = renderMarkdownDocument('```python title.py\nprint(1)\n```\n\nhello');
  assert.equal(fencedWithArgs.length, 2);

  const mixed = renderMarkdownDocument('# Title\n\n- [x] done\n- [ ] todo\n\n> quote\n\n---\n\nplain');
  assert.ok(mixed.length >= 4);
});

test('tokenizeCodeLine classifies tokens accurately across every EditorLanguage and resets lastIndex between lines', () => {
  const cases: Array<{
    lang: EditorLanguage;
    line: string;
    expectedKinds: string[];
  }> = [
    {
      lang: 'typescript',
      line: 'const count: number = 42; // total',
      expectedKinds: ['kw', 'kw', 'num', 'cmt'],
    },
    {
      lang: 'javascript',
      line: 'export function run(x) { return "ok"; } /* done */',
      expectedKinds: ['kw', 'kw', 'kw', 'str', 'cmt'],
    },
    {
      lang: 'python',
      line: 'def greet(name): return "hi" # comment',
      expectedKinds: ['kw', 'kw', 'str', 'cmt'],
    },
    {
      lang: 'shell',
      line: 'export FOO="bar" # env',
      expectedKinds: ['kw', 'str', 'cmt'],
    },
    {
      lang: 'sql',
      line: 'select id from users where active = true -- query',
      expectedKinds: ['kw', 'kw', 'kw', 'kw', 'cmt'],
    },
    {
      lang: 'rust',
      line: 'pub fn main() -> usize { 0xff } // hex',
      expectedKinds: ['kw', 'kw', 'num', 'cmt'],
    },
    {
      lang: 'go',
      line: 'func main() { return } // go',
      expectedKinds: ['kw', 'kw', 'cmt'],
    },
    {
      lang: 'c',
      line: 'static int count = 10; /* c */',
      expectedKinds: ['kw', 'kw', 'num', 'cmt'],
    },
    {
      lang: 'json',
      line: '{"enabled": true, "count": -3.14, "name": "hi0"}',
      expectedKinds: ['key', 'kw', 'key', 'num', 'key', 'str'],
    },
    {
      lang: 'yaml',
      line: '  retries: 3 # max retries',
      expectedKinds: ['key', 'num', 'cmt'],
    },
    {
      lang: 'html',
      line: '<div class="card"><!-- note --></div>',
      expectedKinds: ['tag', 'key', 'str', 'tag', 'cmt', 'tag', 'tag'],
    },
    {
      lang: 'css',
      line: '@media screen { color: #ff00aa; width: 12px; /* box */ }',
      expectedKinds: ['kw', 'key', 'num', 'key', 'num', 'cmt'],
    },
    {
      lang: 'markdown',
      line: '# Heading',
      expectedKinds: [],
    },
    {
      lang: 'text',
      line: 'plain text',
      expectedKinds: [],
    },
  ];

  for (const c of cases) {
    const first = tokenizeCodeLine(c.line, c.lang);
    const second = tokenizeCodeLine(c.line, c.lang);
    assert.deepEqual(
      second,
      first,
      `Repeated tokenizeCodeLine("${c.lang}") calls must be identical (lastIndex reset)`,
    );
    assert.equal(
      first.map((t) => t.text).join(''),
      c.line,
      `Token texts must reconstruct original line for ${c.lang}`,
    );
    const nonPlainKinds = first.filter((t) => t.kind !== 'plain').map((t) => t.kind);
    assert.deepEqual(nonPlainKinds, c.expectedKinds, `Unexpected token kinds for ${c.lang}`);
  }
});

test('tokenizeCodeLine allocates zero RegExp instances per line across all languages', () => {
  const OriginalRegExp = globalThis.RegExp;
  let constructed = 0;

  const CountingRegExp = new Proxy(OriginalRegExp, {
    construct(target, args, newTarget) {
      constructed += 1;
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      constructed += 1;
      return Reflect.apply(target, thisArg, args);
    },
  });

  globalThis.RegExp = CountingRegExp;
  try {
    const samples: Array<[EditorLanguage, string]> = [
      ['typescript', 'const value = 123; // ts'],
      ['javascript', 'let msg = "hello"; /* js */'],
      ['python', 'def f(x): return x # py'],
      ['shell', 'echo "$HOME" # sh'],
      ['sql', 'SELECT 1 FROM dual -- sql'],
      ['rust', 'let mut n = 0x10; // rs'],
      ['go', 'var s string = "ok" // go'],
      ['c', 'int main(void) { return 0; }'],
      ['json', '{"ok": true, "n": 42}'],
      ['yaml', 'name: "hi0" # comment'],
      ['html', '<a href="https://hi0.app">hi</a>'],
      ['css', 'padding: 8px; color: #fff;'],
    ];

    for (let i = 0; i < 10; i++) {
      for (const [lang, line] of samples) {
        tokenizeCodeLine(line, lang);
      }
    }
    assert.equal(constructed, 0, 'tokenizeCodeLine must not construct RegExp instances per line');
  } finally {
    globalThis.RegExp = OriginalRegExp;
  }
});
