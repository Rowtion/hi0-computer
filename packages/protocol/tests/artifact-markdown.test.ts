import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACT_CONTENT_SIGNAL,
  ARTIFACT_REFERENCE_ALIAS,
  ARTIFACT_REFERENCE_FILE,
  acceptsMarkdown,
  buildArtifactMarkdownHeaders,
  estimateMarkdownTokens,
} from '../src/artifact-markdown.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('packages/protocol/src/artifact-markdown.ts has zero runtime imports and zero eval/Function usage', () => {
  const src = readFileSync(resolve(__dirname, '../src/artifact-markdown.ts'), 'utf8');
  assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\b/);
  assert.doesNotMatch(src, /^\s*import\s+/m);
  assert.doesNotMatch(src, /\brequire\s*\(/);
});

test('@hi0/protocol/artifact-markdown subpath resolves and exports the shared helpers', async () => {
  const subpath = await import('@hi0/protocol/artifact-markdown');
  assert.equal(subpath.ARTIFACT_REFERENCE_FILE, ARTIFACT_REFERENCE_FILE);
  assert.equal(subpath.ARTIFACT_REFERENCE_ALIAS, ARTIFACT_REFERENCE_ALIAS);
  assert.equal(subpath.ARTIFACT_CONTENT_SIGNAL, ARTIFACT_CONTENT_SIGNAL);
  assert.equal(subpath.acceptsMarkdown, acceptsMarkdown);
  assert.equal(subpath.estimateMarkdownTokens, estimateMarkdownTokens);
  assert.equal(subpath.buildArtifactMarkdownHeaders, buildArtifactMarkdownHeaders);
});

test('acceptsMarkdown supports Node array headers, Fetch null headers, and RFC 9110 quality precedence', () => {
  assert.equal(acceptsMarkdown('text/markdown'), true);
  assert.equal(acceptsMarkdown('text/markdown, text/html;q=0.8, */*;q=0.1'), true);
  assert.equal(acceptsMarkdown('text/markdown;q=0.9, text/html;q=0.9'), true);
  assert.equal(acceptsMarkdown(['text/html;q=0.8', 'text/markdown;q=0.9']), true);
  assert.equal(acceptsMarkdown(['text/html;q=0.9', 'text/markdown;q=0.5']), false);
  assert.equal(acceptsMarkdown('text/html, text/markdown;q=0.5'), false);
  assert.equal(acceptsMarkdown('text/markdown;q=0'), false);
  assert.equal(acceptsMarkdown('*/*'), false);
  assert.equal(acceptsMarkdown(null), false);
  assert.equal(acceptsMarkdown(undefined), false);
});

test('estimateMarkdownTokens counts CJK, Hiragana, Katakana, and Hangul at 1.15 tokens/char', () => {
  assert.equal(estimateMarkdownTokens(''), 0);
  assert.equal(estimateMarkdownTokens('abcd'), 1);
  // 4 CJK Unified Ideographs -> ceil(4 * 1.15) = 5
  assert.equal(estimateMarkdownTokens('番茄钟器'), 5);
  // 4 Japanese Hiragana -> ceil(4 * 1.15) = 5
  assert.equal(estimateMarkdownTokens('こんにちは'), 6);
  // 4 Japanese Katakana -> ceil(4 * 1.15) = 5
  assert.equal(estimateMarkdownTokens('カタカナ'), 5);
  // 5 Korean Hangul -> ceil(5 * 1.15) = 6
  assert.equal(estimateMarkdownTokens('안녕하세요'), 6);
});

test('buildArtifactMarkdownHeaders builds minimal and full Dual-Surface markdown headers', () => {
  const minimal = buildArtifactMarkdownHeaders({
    tokens: 42,
    cacheControl: 'no-store',
  });
  assert.deepEqual(minimal, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'X-Markdown-Tokens': '42',
    'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
    'Cache-Control': 'no-store',
  });

  const full = buildArtifactMarkdownHeaders({
    tokens: 128,
    cacheControl: 'public, max-age=31536000, immutable',
    vary: 'Accept, Sec-Fetch-Mode',
    corsOrigin: '*',
    etag: '"art-v1-md"',
    referenceMode: 'authored',
    contentDisposition: "attachment; filename*=UTF-8''demo-v1-agent.md",
    contentLength: 512,
    securityHeaders: {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
  assert.deepEqual(full, {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': '512',
    'X-Markdown-Tokens': '128',
    'Content-Signal': ARTIFACT_CONTENT_SIGNAL,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Access-Control-Allow-Origin': '*',
    'Vary': 'Accept, Sec-Fetch-Mode',
    'X-Hi0-Agent-Reference': 'authored',
    'ETag': '"art-v1-md"',
    'Content-Disposition': "attachment; filename*=UTF-8''demo-v1-agent.md",
  });
});
