import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('DropdownMenu re-exports Group, Label, Sub, SubTrigger, and SubContent', async () => {
  const { DropdownMenu } = await import('../src/ui');
  for (const key of ['Group', 'Label', 'Sub', 'SubTrigger', 'SubContent'] as const) {
    assert.ok(DropdownMenu[key], `DropdownMenu.${key} must be exported`);
  }
});

test('Button asChild renders a single semantic anchor without nested button elements', async () => {
  const { Button } = await import('../src/ui');
  const html = renderToStaticMarkup(
    React.createElement(
      Button,
      { asChild: true, size: 'sm', variant: 'secondary' },
      React.createElement('a', { href: '/?token=abc' }, 'Back to Space'),
    ),
  );
  assert.match(html, /^<a\b[^>]*href="\/\?token=abc"[^>]*class="[^"]*arc-ui[^"]*"[^>]*>Back to Space<\/a>$/);
  assert.doesNotMatch(html, /<button\b/);
});

test('StandaloneArtifactViewer empty state renders a single anchor styled as Button with no nested button', async () => {
  const { StandaloneArtifactViewer } = await import('../src/artifacts/StandaloneArtifactViewer');
  const html = renderToStaticMarkup(
    React.createElement(StandaloneArtifactViewer, { artifactId: 'missing-art' }),
  );
  const emptyIdx = html.indexOf('<div class="hi0-art-viewer__empty"');
  assert.ok(emptyIdx >= 0, 'Expected .hi0-art-viewer__empty container');
  const emptySlice = html.slice(emptyIdx);
  assert.match(emptySlice, /<a\b[^>]*href="\/"[^>]*class="[^"]*arc-ui[^"]*"/);
  assert.doesNotMatch(emptySlice, /<a\b[^>]*>[\s\S]*?<button\b/);
  assert.doesNotMatch(emptySlice, /<button\b[^>]*>[\s\S]*?<a\b/);
});

test('ArtifactToolbarExtras removes capture pointerdown dismissal and uses Radix DropdownMenu', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'), 'utf8');
  assert.doesNotMatch(src, /addEventListener\(['"]pointerdown['"]/);
  assert.match(src, /addEventListener\(['"]pointerup['"]/);
  assert.match(src, /onPointerDownOutside=\{\(ev\) => ev\.preventDefault\(\)\}/);
  assert.doesNotMatch(src, /<Select\b/);
  assert.doesNotMatch(src, /role="group"/);
  assert.match(src, /<DropdownMenu\.Root\b/);
  assert.match(src, /<DropdownMenu\.RadioGroup\b/);
  assert.match(src, /<DropdownMenu\.RadioItem\b/);
  assert.match(src, /<DropdownMenu\.Item asChild/);
});
