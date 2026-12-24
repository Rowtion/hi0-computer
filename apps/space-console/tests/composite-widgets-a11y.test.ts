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
register(
  `data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`,
);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('Arc Radix wrappers are exported from src/ui and backed by radix-ui', () => {
  const uiSrc = readFileSync(resolve(consoleRoot, 'src/ui/index.tsx'), 'utf8');
  for (const name of ['Tabs', 'RadioGroup', 'Select', 'DropdownMenu']) {
    assert.match(
      uiSrc,
      new RegExp(`export\\s*\\{\\s*${name}\\s*\\}`),
      `src/ui/index.tsx must export ${name}`,
    );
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
  assert.doesNotMatch(
    clearSnippet,
    /tabIndex=\{-1\}/,
    'Clear button must remain keyboard focusable',
  );
});

test('AgentActivityDrawer expanded view renders Tabs with matching tabpanel controls', async () => {
  const { AgentActivityDrawer } = await import('../src/agent-island');
  const html = renderToStaticMarkup(
    React.createElement(AgentActivityDrawer, {
      open: true,
      onOpenChange: () => undefined,
      controlState: 'HUMAN_TAKEOVER',
      entries: [],
      recentOutputs: [],
      recentClientCount: 1,
      mcpClientsLoaded: true,
      connectedAgentCount: 1,
      blockedNotice: null,
      onDismissBlocked: () => undefined,
      onHandback: () => undefined,
      onLockHuman: () => undefined,
      onOpenOutput: () => undefined,
    }),
  );

  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"[^>]*aria-controls="[^"]+"/);
  assert.match(html, /role="tabpanel"/);
});

test('Hi0Onboarding language picker includes visible autonym in trigger accessible name', async () => {
  const { Hi0Onboarding } = await import('../src/onboarding/Hi0Onboarding');
  const html = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: false,
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
    }),
  );
  assert.match(html, /class="hi0-os-ob__lang-btn"[^>]*aria-label="[^"]*English"/);
  assert.match(html, /role="combobox"/);
});

test('SpaceQuickLookOverlay guards capture-phase arrow keys inside tablist and uses Arc Tabs for sheets', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  assert.match(src, /closest\('\[role="tablist"\]'\)/);
  assert.match(src, /<Tabs\.List[\s\S]*?hi0-ql-sheet-tabs/);
  assert.match(src, /<Tabs\.Content[\s\S]*?hi0-ql-sheet-panel/);
});

test('SystemContextMenu uses Radix DropdownMenu with accessible menu label and focus management', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/SystemContextMenu.tsx'), 'utf8');
  assert.match(src, /<DropdownMenu\.Root/);
  assert.match(src, /aria-label=\{menuLabel\}/);
  assert.match(src, /\[role="menuitem"\]:not\(\[data-disabled\]\)/);
  assert.match(src, /onCloseAutoFocus/);
});
