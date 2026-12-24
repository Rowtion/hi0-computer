import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdownDocument } from '../src/native-apps/editor-render';

test('renderMarkdownDocument never infinite-loops on empty heading templates or fenced info strings', () => {
  // Exact 4-byte template produced by Text Editor "New Markdown" that previously froze Split/Preview
  const emptyHeadingBlocks = renderMarkdownDocument('# \n\n');
  assert.equal(emptyHeadingBlocks.length, 1);

  const hashLevels = renderMarkdownDocument('# \n## \n### \n#### \n##### \n###### ');
  assert.equal(hashLevels.length, 6);

  const fencedWithArgs = renderMarkdownDocument('```python title.py\nprint(1)\n```\n\nhello');
  assert.equal(fencedWithArgs.length, 2);

  const mixed = renderMarkdownDocument(
    '# Title\n\n- [x] done\n- [ ] todo\n\n> quote\n\n---\n\nplain',
  );
  assert.ok(mixed.length >= 4);
});
