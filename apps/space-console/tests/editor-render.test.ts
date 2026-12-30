import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { EditorLanguage } from '../src/lib/file-types';
import {
  createIncrementalCodeHighlightCache,
  renderHighlightedCode,
  renderHighlightedCodeIncremental,
  renderMarkdownDocument,
  tokenizeCodeLine,
} from '../src/native-apps/editor-render';

(globalThis as { React?: unknown }).React = React;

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

test('renderMarkdownDocument renders Markdown table column headers with scope="col"', () => {
  const md = [
    '| Metric | Q3 | Q4 |',
    '| --- | --- | --- |',
    '| Revenue | $1.2M | $1.5M |',
    '| Growth | 12% | 25% |',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement('div', null, renderMarkdownDocument(md)),
  );

  assert.match(html, /<table[^>]*>/);
  assert.match(html, /<th scope="col">Metric<\/th>/);
  assert.match(html, /<th scope="col">Q3<\/th>/);
  assert.match(html, /<th scope="col">Q4<\/th>/);
  assert.doesNotMatch(
    html,
    /<th\b(?![^>]*\bscope="col")[^>]*>/,
    'Every Markdown table header <th> must include scope="col"',
  );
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
      ['html', '<a href="https://hi0.dev">hi</a>'],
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

test('renderHighlightedCodeIncremental matches renderHighlightedCode across 1-byte, 7-byte, and 50-byte chunks and never re-tokenizes completed lines', () => {
  const code = [
    'export interface Metric { readonly value: number; }',
    'export function double(m: Metric): number {',
    '  const next = m.value * 2; // multiply',
    '  return next + 1;',
    '}',
  ].join('\n');

  for (const chunkSize of [1, 7, 50]) {
    const cache = createIncrementalCodeHighlightCache();
    for (let pos = chunkSize; pos <= code.length; pos += chunkSize) {
      const slice = code.slice(0, pos);
      const incNodes = renderHighlightedCodeIncremental(cache, slice, 'typescript');
      const fullNodes = renderHighlightedCode(slice, 'typescript');
      const incHtml = renderToStaticMarkup(React.createElement('code', null, incNodes));
      const fullHtml = renderToStaticMarkup(React.createElement('code', null, fullNodes));
      assert.equal(
        incHtml,
        fullHtml,
        `Incremental highlight HTML diverged at chunkSize=${chunkSize}, pos=${pos}`,
      );
    }
  }

  // Verify completed lines keep exact ReactNode identity and are not re-tokenized on subsequent appends
  const cache = createIncrementalCodeHighlightCache();
  const step1 = 'const firstLine = 1;\nconst secondLine = 2;\nconst third';
  const nodes1 = renderHighlightedCodeIncremental(cache, step1, 'typescript');
  assert.equal(nodes1.length, 3);

  const originalExec = RegExp.prototype.exec;
  const scannedInputs: string[] = [];
  RegExp.prototype.exec = function (input: string) {
    scannedInputs.push(input);
    return originalExec.call(this, input);
  };

  let nodes2: React.ReactNode[];
  try {
    nodes2 = renderHighlightedCodeIncremental(cache, `${step1}Line = 3;`, 'typescript');
  } finally {
    RegExp.prototype.exec = originalExec;
  }

  assert.equal(nodes2.length, 3);
  assert.equal(nodes2[0], nodes1[0], 'Completed line 0 ReactNode must be reused');
  assert.equal(nodes2[1], nodes1[1], 'Completed line 1 ReactNode must be reused');
  assert.notEqual(nodes2[2], nodes1[2], 'Active trailing line must re-render');
  assert.equal(
    scannedInputs.some((s) => s.includes('firstLine') || s.includes('secondLine')),
    false,
    'Completed lines must not be re-tokenized on subsequent append deltas',
  );

  // Language change or non-monotonic edit resets cleanly
  const resetNodes = renderHighlightedCodeIncremental(cache, 'def py(): return 1', 'python');
  assert.equal(
    renderToStaticMarkup(React.createElement('code', null, resetNodes)),
    renderToStaticMarkup(React.createElement('code', null, renderHighlightedCode('def py(): return 1', 'python'))),
  );
});
