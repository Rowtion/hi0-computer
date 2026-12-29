import assert from 'node:assert/strict';
import test from 'node:test';
import {
  StreamingLiveTranscriptSanitizer,
  collapseIntraCjkWhitespace,
  sanitizeLiveTranscriptText,
} from '../src/index.js';

test('sanitizeLiveTranscriptText strips control tags with and without attributes', () => {
  assert.equal(sanitizeLiveTranscriptText(''), '');
  assert.equal(
    sanitizeLiveTranscriptText('我为您调出棋盘，我们开始吧。 <hidden>', { trim: true }),
    '我为您调出棋盘，我们开始吧。',
  );
  assert.equal(
    sanitizeLiveTranscriptText('<noise> Hello <ctrl46> world </hidden>', { trim: true }),
    'Hello world',
  );
  assert.equal(
    sanitizeLiveTranscriptText(
      '<hidden reason="asr" confidence="0.9">Hello</hidden> <ctrl46 id="1" /> <NOISE type="bg">world',
      { trim: true },
    ),
    'Hello world',
  );
  assert.equal(sanitizeLiveTranscriptText('<hidden>', { trim: true }), '');
});

test('sanitizeLiveTranscriptText collapses horizontal whitespace while preserving newlines', () => {
  assert.equal(sanitizeLiveTranscriptText('hello   \t  world\n\nnext\t\tline'), 'hello world\n\nnext line');
  assert.equal(sanitizeLiveTranscriptText('  leading and trailing  '), ' leading and trailing ');
  assert.equal(sanitizeLiveTranscriptText('  leading and trailing  ', { trim: true }), 'leading and trailing');
});

test('collapseIntraCjkWhitespace collapses Kana, CJK Unified, Extension A, and Compatibility Ideographs', () => {
  assert.equal(collapseIntraCjkWhitespace(''), '');
  // CJK Unified Ideographs (\u4e00-\u9fff)
  assert.equal(collapseIntraCjkWhitespace('请 问 量子 计算'), '请问量子计算');
  // Hiragana (\u3040-\u309f) and Katakana (\u30a0-\u30ff)
  assert.equal(collapseIntraCjkWhitespace('こん にち は カタ カナ です'), 'こんにちはカタカナです');
  // CJK Extension A (\u3400-\u4dbf)
  assert.equal(collapseIntraCjkWhitespace('\u3400 \u3401 \u4dbf'), '\u3400\u3401\u4dbf');
  // CJK Compatibility Ideographs (\uf900-\ufaff)
  assert.equal(collapseIntraCjkWhitespace('\uf900 \uf901 漢 字'), '\uf900\uf901漢字');
});

test('collapseIntraCjkWhitespace preserves Latin, numeric, and Korean Hangul spacing', () => {
  assert.equal(
    collapseIntraCjkWhitespace('今天 AI 圈 和 Apple 2026 有 什 么 新 闻'),
    '今天 AI 圈和 Apple 2026 有什么新闻',
  );
  // Korean Hangul (\uac00-\ud7af) uses word spaces and must remain intact
  assert.equal(
    collapseIntraCjkWhitespace('안녕 하세요 세계 와 東京 タワー 2026'),
    '안녕 하세요 세계 와 東京タワー 2026',
  );
});

test('StreamingLiveTranscriptSanitizer holds back split control tags including attributes', () => {
  const sanitizer = new StreamingLiveTranscriptSanitizer();
  const chunks = [
    'Hello <hi',
    'dden reason="asr">',
    'world <ct',
    'rl46 id="2"> ',
    '  again </hid',
    'den>!',
  ];
  let out = '';
  for (const chunk of chunks) {
    out += sanitizer.push(chunk);
  }
  out += sanitizer.flush();
  assert.equal(out, 'Hello world again !');
});

test('StreamingLiveTranscriptSanitizer passes through non-control angle brackets and flushes incomplete prefixes', () => {
  const sanitizer = new StreamingLiveTranscriptSanitizer();
  assert.equal(sanitizer.push('1 < 2 and <span>ok</span>'), '1 < 2 and <span>ok</span>');
  // Incomplete control-tag prefix is held back until flush()
  assert.equal(sanitizer.push('done <noi'), 'done ');
  assert.equal(sanitizer.flush(), '<noi');
});
