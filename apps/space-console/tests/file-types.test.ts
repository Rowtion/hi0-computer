import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAppTitle } from '../src/app-catalog';
import { tokenizeCodeLine } from '../src/native-apps/editor-render';

test('tokenizeCodeLine highlights keywords, strings, comments, and keys', () => {
  const tsTokens = tokenizeCodeLine('const name = "Hi0"; // note', 'typescript');
  assert.ok(tsTokens.some((tok) => tok.kind === 'kw' && tok.text === 'const'));
  assert.ok(tsTokens.some((tok) => tok.kind === 'str' && tok.text === '"Hi0"'));
  assert.ok(tsTokens.some((tok) => tok.kind === 'cmt' && tok.text === '// note'));

  const jsonTokens = tokenizeCodeLine('  "port": 1108,', 'json');
  assert.ok(jsonTokens.some((tok) => tok.kind === 'key' && tok.text === '"port"'));
  assert.ok(jsonTokens.some((tok) => tok.kind === 'num' && tok.text === '1108'));
});

test('First-party app titles localize cleanly and third-party desktop apps preserve their title', () => {
  assert.equal(formatAppTitle({ id: 'foot' }, 'zh-Hans'), '终端');
  assert.equal(formatAppTitle({ id: 'files' }, 'zh-Hans'), '文件管理器');
  assert.equal(formatAppTitle({ id: 'gimp', title: 'GIMP' }, 'zh-Hans'), 'GIMP');
});
