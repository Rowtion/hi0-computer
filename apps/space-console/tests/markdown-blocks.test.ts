import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isSafeHref,
  parseCodeLang,
  parseMarkdownBlocks,
  splitTableRow,
  type MarkdownBlockToken,
} from '../src/lib/markdown-blocks';

test('parseCodeLang normalizes aliases and falls back to text', () => {
  assert.equal(parseCodeLang('ts'), 'typescript');
  assert.equal(parseCodeLang(' TSX '), 'typescript');
  assert.equal(parseCodeLang('jsx'), 'javascript');
  assert.equal(parseCodeLang('py'), 'python');
  assert.equal(parseCodeLang('jsonc'), 'json');
  assert.equal(parseCodeLang('toml'), 'yaml');
  assert.equal(parseCodeLang('bash'), 'shell');
  assert.equal(parseCodeLang('scss'), 'css');
  assert.equal(parseCodeLang('svg'), 'html');
  assert.equal(parseCodeLang('rs'), 'rust');
  assert.equal(parseCodeLang('golang'), 'go');
  assert.equal(parseCodeLang('c++'), 'c');
  assert.equal(parseCodeLang('swift'), 'c');
  assert.equal(parseCodeLang('SQL'), 'sql');
  assert.equal(parseCodeLang('unknown-lang'), 'text');
  assert.equal(parseCodeLang(''), 'text');
});

test('isSafeHref allows safe protocols and anchors while rejecting javascript: and other unsafe URLs', () => {
  assert.equal(isSafeHref('https://hi0.app/docs'), true);
  assert.equal(isSafeHref('  HTTP://example.com  '), true);
  assert.equal(isSafeHref('mailto:team@hi0.app'), true);
  assert.equal(isSafeHref('#section-1'), true);

  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('  JaVaScRiPt:void(0)'), false);
  assert.equal(isSafeHref('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHref('vbscript:msgbox(1)'), false);
  assert.equal(isSafeHref('file:///etc/passwd'), false);
  assert.equal(isSafeHref(''), false);
});

test('splitTableRow trims pipes and cell whitespace', () => {
  assert.deepEqual(splitTableRow('| Name | Role | Status |'), ['Name', 'Role', 'Status']);
  assert.deepEqual(splitTableRow('  Alpha | Beta  '), ['Alpha', 'Beta']);
  assert.deepEqual(splitTableRow('| a | | c |'), ['a', '', 'c']);
});

test('parseMarkdownBlocks handles empty headings, CRLF line endings, and open/closed code fences', () => {
  const emptyHeadings = parseMarkdownBlocks('# \r\n## \r\n### Title\r\n');
  assert.deepEqual(emptyHeadings, [
    { type: 'heading', level: 1, text: '' },
    { type: 'heading', level: 2, text: '' },
    { type: 'heading', level: 3, text: 'Title' },
  ] satisfies MarkdownBlockToken[]);

  const closedFence = parseMarkdownBlocks('```python main.py\r\nprint(1)\r\n```\r\n\r\nafter');
  assert.deepEqual(closedFence, [
    { type: 'code', langTag: 'python', code: 'print(1)', fenceClosed: true },
    { type: 'paragraph', lines: ['after'] },
  ] satisfies MarkdownBlockToken[]);

  const openFence = parseMarkdownBlocks('```hi0-ui\n{"id":"card"');
  assert.deepEqual(openFence, [
    { type: 'code', langTag: 'hi0-ui', code: '{"id":"card"', fenceClosed: false },
  ] satisfies MarkdownBlockToken[]);
});

test('parseMarkdownBlocks tokenizes horizontal rules, blockquotes, GFM tables, nested/task lists, and paragraphs', () => {
  const md = [
    '# Heading',
    '',
    'First line',
    'Second line',
    '',
    '---',
    '',
    '> Quote line 1',
    '> Quote line 2',
    '',
    '| Key | Value |',
    '| --- | ---: |',
    '| env | prod |',
    '| ok | yes |',
    '',
    '- [x] Parent task',
    '  - Nested child',
    '    1. Ordered grandchild',
    '- [ ] Incomplete task',
    '',
    '3. Third item',
    '4. Fourth item',
  ].join('\n');

  const tokens = parseMarkdownBlocks(md);
  assert.deepEqual(tokens, [
    { type: 'heading', level: 1, text: 'Heading' },
    { type: 'paragraph', lines: ['First line', 'Second line'] },
    { type: 'hr' },
    { type: 'blockquote', lines: ['Quote line 1', 'Quote line 2'] },
    {
      type: 'table',
      headers: ['Key', 'Value'],
      rows: [
        ['env', 'prod'],
        ['ok', 'yes'],
      ],
    },
    {
      type: 'list',
      group: {
        ordered: false,
        start: 1,
        items: [
          {
            rawText: '[x] Parent task',
            children: {
              ordered: false,
              start: 1,
              items: [
                {
                  rawText: 'Nested child',
                  children: {
                    ordered: true,
                    start: 1,
                    items: [{ rawText: 'Ordered grandchild', children: null }],
                  },
                },
              ],
            },
          },
          { rawText: '[ ] Incomplete task', children: null },
        ],
      },
    },
    {
      type: 'list',
      group: {
        ordered: true,
        start: 3,
        items: [
          { rawText: 'Third item', children: null },
          { rawText: 'Fourth item', children: null },
        ],
      },
    },
  ] satisfies MarkdownBlockToken[]);
});
