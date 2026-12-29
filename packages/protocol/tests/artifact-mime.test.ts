import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ARTIFACT_MIME_BY_EXT, lookupArtifactMime } from '../src/artifact-mime.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const EXPECTED_EXTENSION_MIMES: ReadonlyArray<readonly [string, string]> = [
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.cjs', 'text/javascript; charset=utf-8'],
  ['.jsx', 'text/javascript; charset=utf-8'],
  ['.ts', 'text/javascript; charset=utf-8'],
  ['.tsx', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.wgsl', 'text/plain; charset=utf-8'],
  ['.glsl', 'text/plain; charset=utf-8'],
  ['.vert', 'text/plain; charset=utf-8'],
  ['.frag', 'text/plain; charset=utf-8'],
  ['.vs', 'text/plain; charset=utf-8'],
  ['.fs', 'text/plain; charset=utf-8'],
  ['.obj', 'text/plain; charset=utf-8'],
  ['.mtl', 'text/plain; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.xml', 'application/xml; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.gltf', 'model/gltf+json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.gif', 'image/gif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.wasm', 'application/wasm'],
  ['.pdf', 'application/pdf'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/mp4'],
  ['.flac', 'audio/flac'],
  ['.bin', 'application/octet-stream'],
  ['.hdr', 'application/octet-stream'],
  ['.exr', 'application/octet-stream'],
  ['.ktx2', 'application/octet-stream'],
  ['.dds', 'application/octet-stream'],
];

test('packages/protocol/src/artifact-mime.ts has zero runtime imports (Cloudflare Workers compatible)', () => {
  const src = readFileSync(resolve(__dirname, '../src/artifact-mime.ts'), 'utf8');
  assert.doesNotMatch(src, /^\s*import\s+/m);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  assert.doesNotMatch(src, /\brequire\s*\(/);
});

test('@hi0/protocol/artifact-mime subpath resolves and exports canonical MIME helpers', async () => {
  const subpath = await import('@hi0/protocol/artifact-mime');
  assert.equal(subpath.lookupArtifactMime, lookupArtifactMime);
  assert.equal(subpath.ARTIFACT_MIME_BY_EXT, ARTIFACT_MIME_BY_EXT);
  assert.ok(Object.isFrozen(subpath.ARTIFACT_MIME_BY_EXT));
});

test('lookupArtifactMime resolves all 54 canonical extensions accurately', () => {
  assert.equal(Object.keys(ARTIFACT_MIME_BY_EXT).length, EXPECTED_EXTENSION_MIMES.length);
  for (const [ext, expectedMime] of EXPECTED_EXTENSION_MIMES) {
    assert.equal(ARTIFACT_MIME_BY_EXT[ext], expectedMime, `map entry for ${ext}`);
    assert.equal(lookupArtifactMime(`asset${ext}`), expectedMime, `lookup for asset${ext}`);
    assert.equal(
      lookupArtifactMime(`nested/dir/ASSET${ext.toUpperCase()}`),
      expectedMime,
      `uppercase lookup for ${ext}`,
    );
  }
});

test('lookupArtifactMime handles nested paths, dotfiles, extensionless files, and matches path.extname', () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ['app.JS', 'text/javascript; charset=utf-8'],
    ['bundle.CJS', 'text/javascript; charset=utf-8'],
    ['models/scene.GLTF', 'model/gltf+json; charset=utf-8'],
    ['assets\\shaders\\lighting.VS', 'text/plain; charset=utf-8'],
    ['assets/audio/theme.FLAC', 'audio/flac'],
    ['dir.js/readme', 'application/octet-stream'],
    ['dir.html/noext', 'application/octet-stream'],
    ['.env', 'application/octet-stream'],
    ['.js', 'application/octet-stream'],
    ['nested/.js', 'application/octet-stream'],
    ['nested/.hidden.js', 'text/javascript; charset=utf-8'],
    ['..', 'application/octet-stream'],
    ['.', 'application/octet-stream'],
    ['', 'application/octet-stream'],
    ['/', 'application/octet-stream'],
    ['trailing-dot.', 'application/octet-stream'],
    ['dir/file.js/', 'text/javascript; charset=utf-8'],
    ['extensionless', 'application/octet-stream'],
    ['unknown.xyz', 'application/octet-stream'],
    ['file.toString', 'application/octet-stream'],
    ['file.constructor', 'application/octet-stream'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(lookupArtifactMime(input), expected, `lookupArtifactMime(${JSON.stringify(input)})`);
    if (!input.includes('\\')) {
      const nodeExt = extname(input).toLowerCase();
      const expectedFromNode =
        nodeExt && Object.hasOwn(ARTIFACT_MIME_BY_EXT, nodeExt)
          ? ARTIFACT_MIME_BY_EXT[nodeExt]!
          : 'application/octet-stream';
      assert.equal(
        lookupArtifactMime(input),
        expectedFromNode,
        `parity with node:path extname for ${JSON.stringify(input)}`,
      );
    }
  }
});
