import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildActiveXmlSvgCsp,
  buildArtifactBlobHeaders,
  buildLanArtifactPageHeaders,
  buildLocalArtifactHeaders,
  buildLocalFrameAncestors,
  buildOfflineLibraryHeaders,
  buildPublicArtifactSecurityHeaders,
  buildWorkspacePreviewHeaders,
  isActiveXmlOrSvgMimeType,
  isHtmlOrXhtmlMimeType,
  isTextHtmlMimeType,
  normalizeBaseMimeType,
} from '../src/artifact-http-policy.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

test('packages/protocol/src/artifact-http-policy.ts has zero runtime imports and zero eval/Function usage', () => {
  const src = readFileSync(resolve(__dirname, '../src/artifact-http-policy.ts'), 'utf8');
  assert.doesNotMatch(src, /\beval\s*\(|new\s+Function\b/);
  assert.doesNotMatch(src, /^\s*import\s+/m);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  assert.doesNotMatch(src, /\brequire\s*\(/);
});

test('@hi0/protocol/artifact-http-policy subpath resolves and exports canonical HTTP policy helpers', async () => {
  const subpath = await import('@hi0/protocol/artifact-http-policy');
  assert.equal(subpath.normalizeBaseMimeType, normalizeBaseMimeType);
  assert.equal(subpath.isTextHtmlMimeType, isTextHtmlMimeType);
  assert.equal(subpath.isHtmlOrXhtmlMimeType, isHtmlOrXhtmlMimeType);
  assert.equal(subpath.isActiveXmlOrSvgMimeType, isActiveXmlOrSvgMimeType);
  assert.equal(subpath.buildLocalFrameAncestors, buildLocalFrameAncestors);
  assert.equal(subpath.buildActiveXmlSvgCsp, buildActiveXmlSvgCsp);
  assert.equal(subpath.buildOfflineLibraryHeaders, buildOfflineLibraryHeaders);
  assert.equal(subpath.buildArtifactBlobHeaders, buildArtifactBlobHeaders);
  assert.equal(subpath.buildLocalArtifactHeaders, buildLocalArtifactHeaders);
  assert.equal(subpath.buildLanArtifactPageHeaders, buildLanArtifactPageHeaders);
  assert.equal(subpath.buildWorkspacePreviewHeaders, buildWorkspacePreviewHeaders);
  assert.equal(subpath.buildPublicArtifactSecurityHeaders, buildPublicArtifactSecurityHeaders);
});

test('MIME helpers normalize parameters/case and classify HTML, XHTML, SVG, and XML consistently', () => {
  assert.equal(normalizeBaseMimeType('Text/HTML; charset=utf-8'), 'text/html');
  assert.equal(normalizeBaseMimeType('  IMAGE/SVG+XML ; charset=UTF-8 '), 'image/svg+xml');
  assert.equal(normalizeBaseMimeType(''), '');

  assert.equal(isTextHtmlMimeType('text/html; charset=utf-8'), true);
  assert.equal(isTextHtmlMimeType('application/xhtml+xml; charset=utf-8'), false);
  assert.equal(isHtmlOrXhtmlMimeType('text/html; charset=utf-8'), true);
  assert.equal(isHtmlOrXhtmlMimeType('application/xhtml+xml; charset=utf-8'), true);
  assert.equal(isHtmlOrXhtmlMimeType('text/xml; charset=utf-8'), false);

  for (const activeMime of [
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'application/xml',
    'application/xml; charset=utf-8',
    'application/xhtml+xml',
    'application/xhtml+xml; charset=utf-8',
    'text/xml',
    'text/xml; charset=utf-8',
  ]) {
    assert.equal(isActiveXmlOrSvgMimeType(activeMime), true, `expected active XML/SVG: ${activeMime}`);
  }
  for (const passiveMime of ['text/html', 'text/plain', 'application/json', 'application/pdf', 'image/png']) {
    assert.equal(isActiveXmlOrSvgMimeType(passiveMime), false, `expected non-XML/SVG: ${passiveMime}`);
  }
});

test('buildOfflineLibraryHeaders and buildArtifactBlobHeaders produce canonical security headers', () => {
  assert.deepEqual(
    buildOfflineLibraryHeaders({
      contentType: 'text/javascript; charset=utf-8',
      contentLength: 1024,
      cacheable: true,
    }),
    {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': '1024',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    },
  );

  const nonCacheableLib = buildOfflineLibraryHeaders({
    contentType: 'text/javascript; charset=utf-8',
    cacheable: false,
    contentEncoding: 'gzip',
  });
  assert.equal(nonCacheableLib['Cache-Control'], 'no-store');
  assert.equal(nonCacheableLib['Content-Encoding'], 'gzip');
  assert.equal(nonCacheableLib['Content-Length'], undefined);

  const pngBlob = buildArtifactBlobHeaders({ contentType: 'image/png' });
  assert.equal(pngBlob['Accept-Ranges'], 'bytes');
  assert.equal(pngBlob['Cross-Origin-Resource-Policy'], 'cross-origin');
  assert.equal(pngBlob['Content-Security-Policy'], "sandbox; default-src 'none'");

  const pdfBlob = buildArtifactBlobHeaders({ contentType: 'application/pdf' });
  assert.equal(pdfBlob['Content-Security-Policy'], undefined);
  assert.equal(pdfBlob['Accept-Ranges'], 'bytes');
});

test('surface header builders enforce active XML/SVG CSP and preserve surface-specific HTML policies', () => {
  const localSvg = buildLocalArtifactHeaders({
    contentType: 'image/svg+xml',
    contentLength: 120,
    originSrc: "'self' http://127.0.0.1:4000",
    extraFrameAncestors: ['https://app.example', "bad;injection"],
    cacheControl: 'no-cache',
    etag: '"art-v1"',
  });
  assert.match(localSvg['Content-Security-Policy'] ?? '', /^default-src 'none'; script-src 'none';/);
  assert.match(localSvg['Content-Security-Policy'] ?? '', /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\* https:\/\/app\.example$/);

  const lanHtml = buildLanArtifactPageHeaders({
    contentType: 'text/html; charset=utf-8',
    contentLength: 500,
  });
  assert.match(lanHtml['Content-Security-Policy'] ?? '', /^sandbox allow-scripts /);
  assert.equal(lanHtml['Cross-Origin-Resource-Policy'], 'cross-origin');

  const lanXml = buildLanArtifactPageHeaders({
    contentType: 'text/xml; charset=utf-8',
    contentLength: 80,
  });
  assert.equal(
    lanXml['Content-Security-Policy'],
    buildActiveXmlSvgCsp({ originSrc: "'self'" }),
  );
  assert.doesNotMatch(lanXml['Content-Security-Policy'] ?? '', /unsafe-inline.*script-src|allow-scripts/);

  const previewTextXml = buildWorkspacePreviewHeaders({
    mimeType: 'text/xml; charset=utf-8',
    contentLength: 64,
    previewSelfOrigin: 'http://127.0.0.1:5123',
  });
  assert.equal(
    previewTextXml['Content-Security-Policy'],
    buildActiveXmlSvgCsp({ originSrc: 'http://127.0.0.1:5123' }),
  );

  const previewXhtml = buildWorkspacePreviewHeaders({
    mimeType: 'application/xhtml+xml; charset=utf-8',
    contentLength: 64,
    previewSelfOrigin: 'http://127.0.0.1:5123',
  });
  assert.match(previewXhtml['Content-Security-Policy'] ?? '', /script-src 'unsafe-inline'/);

  const publicSubdomainHtml = buildPublicArtifactSecurityHeaders({ isSubdomain: true, isHtml: true });
  assert.doesNotMatch(publicSubdomainHtml['Content-Security-Policy'] ?? '', /sandbox allow-scripts/);
  const publicPathHtml = buildPublicArtifactSecurityHeaders({ isSubdomain: false, isHtml: true });
  assert.match(publicPathHtml['Content-Security-Policy'] ?? '', /sandbox allow-scripts/);
  const publicAsset = buildPublicArtifactSecurityHeaders({ isSubdomain: true, isHtml: false });
  assert.equal(publicAsset['Content-Security-Policy'], "default-src 'none'; sandbox");
});
