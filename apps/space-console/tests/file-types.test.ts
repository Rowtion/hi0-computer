import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAppTitle } from '../src/app-catalog';
import { tokenizeCodeLine } from '../src/native-apps/editor-render';
import { classifyWorkspaceFile, isEditableInTextEditor } from '../src/native-apps/file-types';

test('classifyWorkspaceFile routes archives, installers, binaries, media, markdown, and code accurately', () => {
  const tarGz = classifyWorkspaceFile('downloads/antigravity-linux-arm64.tar.gz');
  assert.equal(tarGz.kind, 'archive');
  assert.equal(tarGz.ext, '.tar.gz');
  assert.equal(tarGz.canExtract, true);
  assert.equal(tarGz.canInstallInHi0, true);
  assert.equal(isEditableInTextEditor('downloads/antigravity-linux-arm64.tar.gz'), false);

  const rawTar = classifyWorkspaceFile('antigravity.tar');
  assert.equal(rawTar.kind, 'archive');
  assert.equal(rawTar.canExtract, true);
  assert.equal(rawTar.canInstallInHi0, true);

  const deb = classifyWorkspaceFile('downloads/code.deb');
  assert.equal(deb.kind, 'installer');
  assert.equal(deb.canInstallInHi0, true);
  assert.equal(deb.canExtract, false);

  const dmg = classifyWorkspaceFile('downloads/App.dmg');
  assert.equal(dmg.kind, 'binary');
  assert.equal(dmg.canExtract, false);
  assert.equal(dmg.canInstallInHi0, false);

  const md = classifyWorkspaceFile('notes/spec.md');
  assert.equal(md.kind, 'editor');
  assert.equal(md.isMarkdown, true);
  assert.equal(md.isCode, false);

  const txt = classifyWorkspaceFile('scratch.txt');
  assert.equal(txt.kind, 'editor');
  assert.equal(txt.isMarkdown, false);
  assert.equal(txt.isCode, false);

  const py = classifyWorkspaceFile('scripts/train.py');
  assert.equal(py.kind, 'editor');
  assert.equal(py.isCode, true);
  assert.equal(py.language, 'python');

  const tsx = classifyWorkspaceFile('src/App.tsx');
  assert.equal(tsx.kind, 'editor');
  assert.equal(tsx.isCode, true);
  assert.equal(tsx.language, 'typescript');

  const makefile = classifyWorkspaceFile('Makefile');
  assert.equal(makefile.kind, 'editor');
  assert.equal(makefile.isCode, true);

  const png = classifyWorkspaceFile('out/chart.png');
  assert.equal(png.kind, 'preview');

  // HTML opens in Chromium by default, and remains editable when opened in Text Editor
  const html = classifyWorkspaceFile('out/report.html');
  assert.equal(html.kind, 'browser');
  assert.equal(isEditableInTextEditor('out/report.html'), true);

  // Video files (.mp4 etc.) are classified as 'video' so clicking reveals/opens them in Finder directly
  const mp4 = classifyWorkspaceFile('out/why-we-dream.mp4');
  assert.equal(mp4.kind, 'video');
  assert.equal(isEditableInTextEditor('out/why-we-dream.mp4'), false);
});

test('tokenizeCodeLine highlights keywords, strings, comments, and keys', () => {
  const tsTokens = tokenizeCodeLine('const name = "Hi0"; // note', 'typescript');
  assert.ok(tsTokens.some((t) => t.kind === 'kw' && t.text === 'const'));
  assert.ok(tsTokens.some((t) => t.kind === 'str' && t.text === '"Hi0"'));
  assert.ok(tsTokens.some((t) => t.kind === 'cmt' && t.text === '// note'));

  const jsonTokens = tokenizeCodeLine('  "port": 17700,', 'json');
  assert.ok(jsonTokens.some((t) => t.kind === 'key' && t.text === '"port"'));
  assert.ok(jsonTokens.some((t) => t.kind === 'num' && t.text === '17700'));
});

test('First-party app titles localize cleanly and third-party desktop apps preserve their title', () => {
  assert.equal(formatAppTitle({ id: 'foot' }, 'zh-Hans'), '终端');
  assert.equal(formatAppTitle({ id: 'files' }, 'zh-Hans'), '文件管理器');
  assert.equal(formatAppTitle({ id: 'gimp', title: 'GIMP' }, 'zh-Hans'), 'GIMP');
});
