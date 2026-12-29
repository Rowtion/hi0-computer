import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getArtifactImportMapJson,
  isTranspilableArtifactScript,
  listArtifactLibs,
  listVirtualEsmArtifactLibs,
  readArtifactLib,
  transformArtifactScript,
  wrapStandaloneReactArtifact,
} from '../src/artifacts/index.js';

test('offline artifact libraries resolve cleanly, guard traversal, and ship zero Magpie alias trailers', () => {
  const libs = listArtifactLibs();
  assert.ok(libs.length >= 18, `Expected at least 18 offline libs, got ${libs.length}`);
  assert.ok(libs.some((l) => l.name === 'react.js'));
  assert.ok(libs.some((l) => l.name === 'three.js'));
  assert.ok(libs.some((l) => l.name === 'fonts.css'));

  // Path traversal & unknown files are rejected
  assert.equal(readArtifactLib('../package.json'), null);
  assert.equal(readArtifactLib('foo/bar.js'), null);
  assert.equal(readArtifactLib('nonexistent.js'), null);

  // Fonts CSS uses relative ./woff2 paths and loads Inter font
  const fontsCss = readArtifactLib('fonts.css');
  assert.ok(fontsCss);
  const fontsText = fontsCss.data.toString('utf8');
  assert.match(fontsText, /url\('\.\/inter\.woff2'\)/);
  assert.equal(fontsText.includes('/a/_libs/'), false);
  const interWoff = readArtifactLib('inter.woff2');
  assert.ok(interWoff && interWoff.contentType === 'font/woff2' && interWoff.data.length > 10_000);

  // Upstream libraries contain zero Magpie alias trailers
  for (const name of ['chart.js', 'grid.js', 'marked.js', 'mermaid.js']) {
    const lib = readArtifactLib(name);
    assert.ok(lib, `Expected offline lib ${name}`);
    const body = lib.data.toString('utf8');
    assert.equal(body.includes('Magpie'), false, `${name} should not contain Magpie globals`);
  }

  // marked.js has XSS guard appended cleanly
  const markedLib = readArtifactLib('marked.js');
  assert.ok(markedLib);
  assert.match(markedLib.data.toString('utf8'), /__hi0SafePatched/);

  // jsx.js includes browser <script type="text/tsx"> runner & LucideReact 3-tuple proxy
  const jsxLib = readArtifactLib('jsx.js');
  assert.ok(jsxLib);
  const jsxBody = jsxLib.data.toString('utf8');
  assert.match(jsxBody, /LucideReact/);
  assert.match(jsxBody, /text\/tsx/);
  assert.match(jsxBody, /strokeWidth/);
  assert.match(jsxBody, /Array\.isArray\(iconDef\[2\]\)/);

  // tailwind.js includes Tailwind v3.4 950 palette extension (slate-950 = #020617)
  const tailwindLib = readArtifactLib('tailwind.js');
  assert.ok(tailwindLib);
  const twBody = tailwindLib.data.toString('utf8');
  assert.match(twBody, /#020617/);
  assert.match(twBody, /twind\.install/);

  // Virtual importmap + esm-three.mjs expose all Three.js r188 exports
  const importMapRaw = getArtifactImportMapJson();
  const importMap = JSON.parse(importMapRaw) as { imports: Record<string, string> };
  assert.equal(importMap.imports.react, '/__hi0_libs/esm-react.mjs');
  assert.equal(importMap.imports.three, '/__hi0_libs/esm-three.mjs');
  assert.equal(importMap.imports['three/addons'], '/__hi0_libs/esm-three-addons.mjs');
  assert.equal(importMap.imports['lucide-react'], '/__hi0_libs/esm-lucide-react.mjs');

  const esmThree = readArtifactLib('esm-three.mjs');
  assert.ok(esmThree);
  const threeShim = esmThree.data.toString('utf8');
  assert.match(threeShim, /export const Scene = __mod\.Scene;/);
  assert.match(threeShim, /export const WebGLRenderer = __mod\.WebGLRenderer;/);

  const threeAddons = readArtifactLib('three-addons.js');
  assert.ok(threeAddons && threeAddons.data.length > 20_000);
  const esmThreeAddons = readArtifactLib('esm-three-addons.mjs');
  assert.ok(esmThreeAddons);
  const threeAddonsShim = esmThreeAddons.data.toString('utf8');
  assert.match(threeAddonsShim, /export const RoomEnvironment = __mod\.RoomEnvironment;/);
  assert.match(threeAddonsShim, /export const EffectComposer = __mod\.EffectComposer;/);
  assert.match(threeAddonsShim, /export const RoundedBoxGeometry = __mod\.RoundedBoxGeometry;/);
});

test('listVirtualEsmArtifactLibs exposes all 14 canonical offline ESM shims and every shim resolves', () => {
  const expectedShims = [
    'esm-react.mjs',
    'esm-react-dom.mjs',
    'esm-lucide-react.mjs',
    'esm-recharts.mjs',
    'esm-papaparse.mjs',
    'esm-lodash.mjs',
    'esm-d3.mjs',
    'esm-three.mjs',
    'esm-three-addons.mjs',
    'esm-katex.mjs',
    'esm-chart.mjs',
    'esm-mermaid.mjs',
    'esm-pele.mjs',
    'esm-marked.mjs',
  ];

  const shims = listVirtualEsmArtifactLibs();
  assert.equal(shims.length, 14);
  assert.deepEqual(shims, expectedShims);

  for (const name of shims) {
    const resolved = readArtifactLib(name);
    assert.ok(resolved, `Expected virtual ESM shim ${name} to resolve via readArtifactLib()`);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.contentType, 'text/javascript; charset=utf-8');
    assert.equal(resolved.cacheable, true);
    assert.ok(resolved.data.byteLength > 0, `Expected non-empty payload for ${name}`);
    assert.match(resolved.data.toString('utf8'), /export default __mod;/);
  }
});

test('server-side Sucrase TSX/JSX transpiler runs inside node:vm and rewrites bare imports', () => {
  assert.equal(isTranspilableArtifactScript('app.tsx'), true);
  assert.equal(isTranspilableArtifactScript('widget.jsx'), true);
  assert.equal(isTranspilableArtifactScript('util.ts'), true);
  assert.equal(isTranspilableArtifactScript('plain.js'), false);

  const tsxSource = `
import React, { useState } from 'react';
import { Check } from 'lucide-react';
interface Props { initial: number; }
export default function Counter({ initial = 1 }: Props) {
  const [n, setN] = useState<number>(initial);
  return <button onClick={() => setN(n + 1)}><Check size={14} /> Count: {n}</button>;
}
`;
  const compiledRes = transformArtifactScript('Counter.tsx', tsxSource);
  assert.equal(compiledRes.ok, true);
  if (compiledRes.ok) {
    assert.match(compiledRes.code, /globalThis\.React/);
    assert.match(compiledRes.code, /globalThis\.LucideReact/);
    assert.match(compiledRes.code, /React\.createElement\(\s*['"]button['"]/);
    assert.equal(compiledRes.code.includes('interface Props'), false);
  }

  const wrappedRes = wrapStandaloneReactArtifact({
    filename: 'Counter.tsx',
    source: tsxSource,
    title: 'Live Counter',
  });
  assert.equal(wrappedRes.ok, true);
  if (wrappedRes.ok) {
    assert.match(wrappedRes.html, /<!doctype html>/i);
    assert.match(wrappedRes.html, /<title>Live Counter<\/title>/);
    assert.match(wrappedRes.html, /\/__hi0_libs\/react\.js/);
    assert.match(wrappedRes.html, /\/__hi0_libs\/tailwind\.js/);
    assert.match(wrappedRes.html, /createRoot/);
  }
});
