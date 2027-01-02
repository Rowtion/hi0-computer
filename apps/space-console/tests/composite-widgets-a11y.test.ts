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

test('Arc Radix wrappers are exported from src/ui and backed by radix-ui', () => {
  const uiSrc = readFileSync(resolve(consoleRoot, 'src/ui/index.tsx'), 'utf8');
  for (const name of ['Tabs', 'RadioGroup', 'Select', 'DropdownMenu']) {
    assert.match(uiSrc, new RegExp(`export\\s*\\{\\s*${name}\\s*\\}`), `src/ui/index.tsx must export ${name}`);
  }
  for (const rel of [
    'src/components/arc/tabs/tabs.tsx',
    'src/components/arc/radio-group/radio-group.tsx',
    'src/components/arc/select/select.tsx',
    'src/components/arc/dropdown-menu/dropdown-menu.tsx',
  ]) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /from\s+["']radix-ui["']/, `${rel} must be backed by radix-ui`);
  }
});

test('SegmentedControl renders role="radiogroup" and role="radio" with aria-checked', async () => {
  const { SegmentedControl } = await import('../src/ui');
  const html = renderToStaticMarkup(
    React.createElement(SegmentedControl, {
      label: 'Network policy',
      value: 'allowlist',
      onValueChange: () => undefined,
      options: [
        { value: 'unrestricted', label: 'Unrestricted' },
        { value: 'allowlist', label: 'Allowlist' },
        { value: 'none', label: 'Blocked' },
      ],
    }),
  );
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /aria-label="Network policy"/);
  assert.match(html, /role="radio"[^>]*aria-checked="true"/);
  assert.match(html, /role="radio"[^>]*aria-checked="false"/);
  assert.doesNotMatch(html, /aria-pressed=/);
});

test('ExpandingSearch exposes aria-expanded on trigger and keeps clear button keyboard-focusable', async () => {
  const { ExpandingSearch } = await import('../src/ui');
  const html = renderToStaticMarkup(
    React.createElement(ExpandingSearch, {
      label: 'Search outputs',
      items: [],
      onSelect: () => undefined,
    }),
  );
  assert.match(html, /aria-label="Search outputs"[^>]*aria-expanded="false"/);

  const src = readFileSync(
    resolve(consoleRoot, 'src/components/arc/expanding-search/expanding-search.tsx'),
    'utf8',
  );
  assert.match(src, /aria-expanded=\{expanded\}/);
  const clearIdx = src.indexOf('key="clear"');
  assert.ok(clearIdx > 0);
  const clearSnippet = src.slice(clearIdx, clearIdx + 240);
  assert.doesNotMatch(clearSnippet, /tabIndex=\{-1\}/, 'Clear button must remain keyboard focusable');
});

test('SystemContextMenu uses Radix DropdownMenu with accessible menu label and focus management', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/SystemContextMenu.tsx'), 'utf8');
  assert.match(src, /<DropdownMenu\.Root/);
  assert.match(src, /aria-label=\{menuLabel\}/);
  assert.match(src, /\[role="menuitem"\]:not\(\[data-disabled\]\)/);
  assert.match(src, /onCloseAutoFocus/);
});

test('useRovingList and Combobox primitives are exported from src/ui and backed by a11y-primitives', async () => {
  const uiSrc = readFileSync(resolve(consoleRoot, 'src/ui/index.tsx'), 'utf8');
  assert.match(uiSrc, /\buseRovingList\b/);
  assert.match(uiSrc, /\bCombobox\b/);

  const a11ySrc = readFileSync(resolve(consoleRoot, 'src/ui/a11y-primitives.tsx'), 'utf8');
  assert.match(a11ySrc, /export function useRovingList\(/);
  assert.match(a11ySrc, /export const Combobox\b/);

  const { useRovingList, Combobox } = await import('../src/ui');
  assert.equal(typeof useRovingList, 'function');
  assert.equal(typeof Combobox.Root, 'function');
  assert.equal(typeof Combobox.Trigger, 'object');
  assert.equal(typeof Combobox.Input, 'object');
  assert.equal(typeof Combobox.List, 'object');
  assert.equal(typeof Combobox.Option, 'object');
});
