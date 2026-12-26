import assert from 'node:assert/strict';
import test from 'node:test';
import { formatAppTitle } from '../src/app-catalog';
import {
  classifyWorkspaceFile,
  isImageFile,
  isLogFile,
  isMediaFile,
} from '../src/lib/file-types';
import { tokenizeCodeLine } from '../src/native-apps/editor-render';

test('classifyWorkspaceFile routes archives, installers, binaries, media, markdown, and code accurately', () => {
  const tarGz = classifyWorkspaceFile('downloads/antigravity-linux-arm64.tar.gz');
  assert.equal(tarGz.kind, 'archive');
  assert.equal(tarGz.ext, '.tar.gz');

  const rawTar = classifyWorkspaceFile('antigravity.tar');
  assert.equal(rawTar.kind, 'archive');

  const deb = classifyWorkspaceFile('downloads/code.deb');
  assert.equal(deb.kind, 'installer');

  const dmg = classifyWorkspaceFile('downloads/App.dmg');
  assert.equal(dmg.kind, 'binary');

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
  assert.equal(isImageFile('out/chart.png'), true);
  assert.equal(png.deliverableKind, 'image');
  assert.equal(png.galleryCategory, 'image');

  const html = classifyWorkspaceFile('out/report.html');
  assert.equal(html.kind, 'browser');
  assert.equal(html.deliverableKind, 'web');

  const xlsx = classifyWorkspaceFile('out/Q1-Q4-SaaS-Revenue-Model.xlsx');
  assert.equal(xlsx.kind, 'preview');
  assert.equal(xlsx.deliverableKind, 'data');
  assert.equal(xlsx.galleryCategory, 'data');

  const mp4 = classifyWorkspaceFile('out/why-we-dream.mp4');
  assert.equal(mp4.kind, 'video');
  assert.equal(isMediaFile('out/why-we-dream.mp4'), true);

  assert.equal(isLogFile('build.log'), true);
  assert.equal(isLogFile('report.md'), false);
});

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
