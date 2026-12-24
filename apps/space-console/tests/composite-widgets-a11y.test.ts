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

test('Hi0BrowserWindow tablist owns only role="tab" triggers and links aria-controls to tabpanel', async () => {
  const { Hi0BrowserWindow } = await import('../src/components/Hi0BrowserWindow');
  const html = renderToStaticMarkup(
    React.createElement(Hi0BrowserWindow, {
      tabs: [
        { id: 't1', appId: 'chromium', title: 'Example', url: 'https://example.com' },
        { id: 't2', appId: 'chromium', title: 'Docs', url: 'https://docs.example.com' },
      ],
      activeTabId: 't1',
      rect: { x: 0, y: 0, width: 900, height: 640 },
      zIndex: 10,
      focused: true,
      maximized: false,
      viewportRef: { current: null },
      onFocus: () => undefined,
      onRectChange: () => undefined,
      onCloseAll: () => undefined,
      onMinimize: () => undefined,
      onToggleMaximize: () => undefined,
      onSelectTab: () => undefined,
      onNewTab: () => undefined,
      onCloseTab: () => undefined,
      onNavigate: () => undefined,
      onHistory: () => undefined,
    }),
  );

  const tablistMatch = html.match(/<div[^>]*role="tablist"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(tablistMatch, 'Hi0BrowserWindow must render role="tablist"');
  const tablistInner = tablistMatch[1];
  assert.doesNotMatch(tablistInner, /hi0-browser-tab-close/, 'Close button must live outside role="tablist"');
  assert.doesNotMatch(tablistInner, /hi0-browser-newtab-btn/, 'New-tab button must live outside role="tablist"');

  const controlsMatch = tablistInner.match(/aria-controls="([^"]+)"/);
  assert.ok(controlsMatch, 'Tab triggers must set aria-controls');
  assert.match(
    html,
    new RegExp(`role="tabpanel"[^>]*id="${controlsMatch[1]}"|id="${controlsMatch[1]}"[^>]*role="tabpanel"`),
    'Active tab aria-controls must match a rendered role="tabpanel" id',
  );
});

test('NativeAppManager renders focusable button triggers inside role="tablist" with matching tabpanel', async () => {
  const { NativeAppManager } = await import('../src/native-apps/NativeAppManager');
  const html = renderToStaticMarkup(
    React.createElement(NativeAppManager, {
      windows: {
        activity: { id: 'activity', open: true, minimized: false, zIndex: 50 },
      },
      focusedId: 'activity',
      recentOutputs: [],
      onFocus: () => undefined,
      onMinimize: () => undefined,
      onClose: () => undefined,
      onOpenQuickLook: () => undefined,
      onOpenOutputs: () => undefined,
    }),
  );

  assert.match(html, /role="tablist"/);
  assert.doesNotMatch(html, /<span[^>]*role="tab"/, 'Active tab must be a focusable button, not a span');
  assert.match(html, /<button[^>]*role="tab"[^>]*aria-selected="true"/);
  assert.match(html, /<button[^>]*role="tab"[^>]*aria-selected="false"/);
  assert.match(html, /role="tabpanel"/);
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

test('ResourcesSettingsSection CPU and Memory sliders expose human-readable aria-valuetext', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/settings/ResourcesSettingsSection.tsx'),
    'utf8',
  );
  assert.match(src, /id="hi0-act-quota-cpu-slider"[\s\S]*?aria-valuetext=\{t\('settings\.resources\.coresValue', \{ count: quotaCpu \}\)\}/);
  assert.match(src, /id="hi0-act-quota-mem-slider"[\s\S]*?aria-valuetext=\{`\$\{quotaMemGb\} GB`\}/);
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
