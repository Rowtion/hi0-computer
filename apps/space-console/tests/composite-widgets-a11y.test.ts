import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';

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

test('SpaceQuickLookOverlay guards arrow keys for interactive widgets/tables, uses Arc Tabs, and wraps toolbar', async () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  assert.match(src, /shouldIgnoreQuickLookArrowKey\(/);
  assert.match(src, /<Tabs\.List[\s\S]*?hi0-ql-sheet-tabs/);
  assert.match(src, /<Tabs\.Content[\s\S]*?hi0-ql-sheet-panel/);

  const css = readFileSync(
    resolve(consoleRoot, 'src/components/space-quick-look.css'),
    'utf8',
  );
  const toolbarMatch = css.match(/\.hi0-ql-toolbar\s*\{[\s\S]*?\}/);
  assert.ok(toolbarMatch, 'Expected .hi0-ql-toolbar rule in space-quick-look.css');
  assert.match(toolbarMatch[0], /max-width\s*:/);
  assert.match(toolbarMatch[0], /flex-wrap\s*:\s*wrap/);

  const { shouldIgnoreQuickLookArrowKey } = await import('../src/components/quick-look-helpers');

  const makeMockElement = (opts: {
    tagName?: string;
    isContentEditable?: boolean;
    scrollWidth?: number;
    clientWidth?: number;
    matchedSelectors?: string[];
  }) => {
    const matched = new Set(opts.matchedSelectors ?? []);
    const self = {
      tagName: opts.tagName,
      isContentEditable: opts.isContentEditable,
      scrollWidth: opts.scrollWidth,
      clientWidth: opts.clientWidth,
      matches(selector: string) {
        return selector
          .split(',')
          .map((part) => part.trim())
          .some((part) => matched.has(part));
      },
      closest(selector: string) {
        return this.matches(selector) ? self : null;
      },
    };
    return self;
  };

  // Tablists, radiogroups, and other composite ARIA widgets
  for (const role of [
    'tablist',
    'radiogroup',
    'slider',
    'spinbutton',
    'combobox',
    'listbox',
    'menu',
    'menubar',
    'grid',
    'tree',
    'textbox',
  ]) {
    const el = makeMockElement({ tagName: 'DIV', matchedSelectors: [`[role="${role}"]`] });
    assert.equal(
      shouldIgnoreQuickLookArrowKey({ target: el }, null),
      true,
      `Expected role="${role}" to ignore Quick Look arrow navigation`,
    );
  }

  // Range sliders, search inputs, textareas, selects, contenteditable
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      { target: makeMockElement({ tagName: 'INPUT', matchedSelectors: ['input'] }) },
      null,
    ),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      { target: makeMockElement({ tagName: 'TEXTAREA', matchedSelectors: ['textarea'] }) },
      null,
    ),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      { target: makeMockElement({ tagName: 'SELECT', matchedSelectors: ['select'] }) },
      null,
    ),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      { target: makeMockElement({ tagName: 'DIV', isContentEditable: true }) },
      null,
    ),
    true,
  );

  // Modifier keys, defaultPrevented, and IME composition
  const plainSurface = makeMockElement({ tagName: 'ARTICLE' });
  for (const flags of [
    { defaultPrevented: true },
    { isComposing: true },
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
  ]) {
    assert.equal(
      shouldIgnoreQuickLookArrowKey({ target: plainSurface, ...flags }, plainSurface),
      true,
      `Expected ${JSON.stringify(flags)} to ignore Quick Look arrow navigation`,
    );
  }

  // Scrollable table regions (.hi0-ql-table-wrap, .hi0-iui__table-wrap, overflowing [role="region"])
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      {
        target: makeMockElement({
          tagName: 'DIV',
          scrollWidth: 400,
          clientWidth: 400,
          matchedSelectors: ['.hi0-ql-table-wrap', '[role="region"]'],
        }),
      },
      null,
    ),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      {
        target: makeMockElement({
          tagName: 'DIV',
          scrollWidth: 400,
          clientWidth: 400,
          matchedSelectors: ['.hi0-iui__table-wrap', '[role="region"]'],
        }),
      },
      null,
    ),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      {
        target: makeMockElement({
          tagName: 'DIV',
          scrollWidth: 960,
          clientWidth: 480,
          matchedSelectors: ['[role="region"]'],
        }),
      },
      null,
    ),
    true,
  );

  // Guard also checks activeElement when event target is a plain surface
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      { target: plainSurface },
      makeMockElement({ tagName: 'DIV', matchedSelectors: ['[role="radiogroup"]'] }),
    ),
    true,
  );

  // Plain preview surfaces and non-overflowing generic regions keep sibling navigation active
  assert.equal(shouldIgnoreQuickLookArrowKey({ target: plainSurface }, plainSurface), false);
  assert.equal(
    shouldIgnoreQuickLookArrowKey(
      {
        target: makeMockElement({
          tagName: 'DIV',
          scrollWidth: 480,
          clientWidth: 480,
          matchedSelectors: ['[role="region"]'],
        }),
      },
      null,
    ),
    false,
  );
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

test('OutputsGalleryView uses Arc Tabs and wraps selectable cards in role="listitem" with ToggleButton', async () => {
  const src = readFileSync(resolve(consoleRoot, 'src/native-apps/OutputsGalleryView.tsx'), 'utf8');
  assert.match(src, /<Tabs\.Root\b/);
  assert.match(src, /<Tabs\.List\b/);
  assert.match(src, /<Tabs\.Trigger\b/);
  assert.match(src, /<Tabs\.Content\b/);
  assert.match(src, /<ToggleButton\b/);
  assert.doesNotMatch(src, /role="listitem"[^>]*aria-pressed/);
  assert.doesNotMatch(src, /aria-pressed[^>]*role="listitem"/);

  const { OutputsGalleryView } = await import('../src/native-apps/OutputsGalleryView');
  const html = renderToStaticMarkup(
    React.createElement(OutputsGalleryView, {
      outputs: [
        {
          name: 'Q1 Report.pdf',
          path: 'reports/Q1 Report.pdf',
          area: 'out',
          size: 4096,
          mtimeMs: 1768003200000,
          isDirectory: false,
          kind: 'file',
        },
        {
          name: 'Hero.png',
          path: 'images/Hero.png',
          area: 'out',
          size: 2048,
          mtimeMs: 1768089600000,
          isDirectory: false,
          kind: 'file',
        },
      ],
      onOpenOutput: () => undefined,
    }),
  );

  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"[^>]*aria-controls="[^"]+"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /role="listitem"/);
  assert.doesNotMatch(html, /role="listitem"[^>]*aria-pressed=/);
});

test('OnboardingByokBrainForm and OnboardingModelSystemStep use named Arc RadioGroup with no nested select or empty combobox label', async () => {
  const byokSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/OnboardingByokBrainForm.tsx'), 'utf8');
  assert.match(byokSrc, /<RadioGroup\.Root\b/);
  assert.match(byokSrc, /<RadioGroup\.Item\b/);
  assert.match(byokSrc, /aria-label=\{/);

  const modelSysSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/OnboardingModelSystemStep.tsx'), 'utf8');
  assert.match(modelSysSrc, /<RadioGroup\.Root\b/);
  assert.match(modelSysSrc, /<RadioGroup\.Item\b/);
  assert.doesNotMatch(modelSysSrc, /label=""/, 'OnboardingModelSystemStep must not pass empty label="" to ModelPickerCombobox');

  const { OnboardingByokBrainForm } = await import('../src/onboarding/OnboardingByokBrainForm');
  const byokHtml = renderToStaticMarkup(
    React.createElement(OnboardingByokBrainForm, {
      active: false,
      onSavedBrain: () => undefined,
    }),
  );
  assert.match(byokHtml, /role="radiogroup"[^>]*aria-label="[^"]+"/);
  assert.match(byokHtml, /role="radio"[^>]*aria-checked="true"/);
  // Extract the radiogroup element content and confirm <select> is outside it
  const rgStart = byokHtml.indexOf('role="radiogroup"');
  const selectIdx = byokHtml.indexOf('<select');
  assert.ok(rgStart > -1 && selectIdx > -1, 'Both radiogroup and select must be rendered');
  const betweenRgAndSelect = byokHtml.slice(rgStart, selectIdx);
  assert.match(betweenRgAndSelect, /<\/div>/, '<select> must be rendered outside role="radiogroup"');
});

test('ModelPickerCombobox and StageModelPopover use shared Combobox and omit dangling aria-controls when closed', async () => {
  const pickerSrc = readFileSync(resolve(consoleRoot, 'src/settings/ModelPickerCombobox.tsx'), 'utf8');
  assert.match(pickerSrc, /<Combobox\.Root\b/);
  assert.match(pickerSrc, /<Combobox\.Trigger\b/);
  assert.match(pickerSrc, /<Combobox\.Input\b/);
  assert.match(pickerSrc, /<Combobox\.List\b/);
  assert.match(pickerSrc, /<Combobox\.Option\b/);

  const popoverSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/StageModelPopover.tsx'), 'utf8');
  assert.match(popoverSrc, /<Combobox\.Root\b/);
  assert.match(popoverSrc, /<Combobox\.Trigger\b/);
  assert.match(popoverSrc, /<Combobox\.Input\b/);
  assert.match(popoverSrc, /<Combobox\.List\b/);
  assert.match(popoverSrc, /<Combobox\.Option\b/);

  const { ModelPickerCombobox } = await import('../src/settings/ModelPickerCombobox');
  const pickerHtml = renderToStaticMarkup(
    React.createElement(ModelPickerCombobox, {
      label: 'Execution model',
      value: 'gpt-5',
      onChange: () => undefined,
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
    }),
  );
  assert.match(pickerHtml, /aria-haspopup="listbox"/);
  assert.match(pickerHtml, /aria-expanded="false"/);
  assert.doesNotMatch(pickerHtml, /aria-controls=/, 'Closed ModelPickerCombobox must not emit dangling aria-controls');

  const { StageModelPopover } = await import('../src/managed-agent/StageModelPopover');
  const popoverHtml = renderToStaticMarkup(React.createElement(StageModelPopover, {}));
  assert.match(popoverHtml, /aria-haspopup="dialog"/);
  assert.match(popoverHtml, /aria-expanded="false"/);
  assert.doesNotMatch(popoverHtml, /aria-controls=/, 'Closed StageModelPopover must not emit dangling aria-controls');
});

test('SpatialDeliverableCard, DesktopWidgetLayer, and Hi0BrowserWindow use Arc DropdownMenu', () => {
  const cardSrc = readFileSync(resolve(consoleRoot, 'src/components/SpatialDeliverableCard.tsx'), 'utf8');
  assert.match(cardSrc, /<DropdownMenu\.Root\b/);
  assert.match(cardSrc, /<DropdownMenu\.Trigger\b/);
  assert.match(cardSrc, /<DropdownMenu\.Content\b/);
  assert.match(cardSrc, /<DropdownMenu\.Item\b/);
  assert.doesNotMatch(cardSrc, /role="menu"/, 'SpatialDeliverableCard must not render hand-rolled role="menu"');

  const layerSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/DesktopWidgetLayer.tsx'), 'utf8');
  assert.match(layerSrc, /<DropdownMenu\.Root\b/);
  assert.match(layerSrc, /<DropdownMenu\.RadioGroup\b/);
  assert.match(layerSrc, /<DropdownMenu\.RadioItem\b/);
  assert.doesNotMatch(layerSrc, /role="menu"/, 'DesktopWidgetLayer must not render hand-rolled role="menu"');

  const browserSrc = readFileSync(resolve(consoleRoot, 'src/components/Hi0BrowserWindow.tsx'), 'utf8');
  assert.match(browserSrc, /<DropdownMenu\.Root\b/);
  assert.match(browserSrc, /<DropdownMenu\.Content\b/);
  assert.match(browserSrc, /<DropdownMenu\.Item\b/);
  assert.doesNotMatch(browserSrc, /<div[^>]*role="menu"/, 'Hi0BrowserWindow must not render hand-rolled role="menu"');
});

test('ManagedQueueScheduleView and Hi0ActivityApp use Arc Tabs with tablist aria-label, aria-controls, and tabpanels', async () => {
  const queueSrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/ManagedQueueScheduleView.tsx'),
    'utf8',
  );
  assert.match(queueSrc, /<Tabs\.Root\b/);
  assert.match(queueSrc, /<Tabs\.List\b/);
  assert.match(queueSrc, /<Tabs\.Trigger\b/);
  assert.match(queueSrc, /<Tabs\.Content\b[^>]*value="queue"/);
  assert.match(queueSrc, /<Tabs\.Content\b[^>]*value="schedules"/);
  assert.doesNotMatch(queueSrc, /role="tablist"/, 'ManagedQueueScheduleView must not hand-roll role="tablist"');

  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /<Tabs\.Root\b/);
  assert.match(activitySrc, /<Tabs\.List\b[\s\S]*?aria-label=/);
  assert.match(activitySrc, /<Tabs\.Trigger\b[^>]*value="tasks"/);
  assert.match(activitySrc, /<Tabs\.Trigger\b[^>]*value="all"/);
  assert.match(activitySrc, /<Tabs\.Content\b/);
  assert.doesNotMatch(activitySrc, /role="tablist"/, 'Hi0ActivityApp must not hand-roll role="tablist"');

  const { ManagedQueueScheduleView } = await import('../src/native-apps/ManagedQueueScheduleView');
  const queueHtml = renderToStaticMarkup(
    React.createElement(ManagedQueueScheduleView, {
      queuedTasks: [],
      schedules: [],
      blockedByHumanLock: false,
      lastError: null,
      onRefresh: async () => undefined,
      onEnqueueTask: async () => null,
      onUpdateQueuedTask: async () => null,
      onDeleteQueuedTask: async () => true,
      onCreateSchedule: async () => null,
      onUpdateSchedule: async () => null,
      onDeleteSchedule: async () => true,
    }),
  );
  assert.match(queueHtml, /role="tablist"[^>]*aria-label="[^"]+"/);
  assert.match(queueHtml, /role="tab"[^>]*aria-controls="[^"]+"/);
  assert.match(queueHtml, /role="tabpanel"/);

  const { Hi0ActivityApp } = await import('../src/native-apps/Hi0ActivityApp');
  const activityHtml = renderToStaticMarkup(
    React.createElement(Hi0ActivityApp, {
      entries: [],
      recentOutputs: [],
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(activityHtml, /role="tablist"[^>]*aria-label="[^"]+"/);
  assert.match(activityHtml, /role="tab"[^>]*aria-controls="[^"]+"/);
  assert.match(activityHtml, /role="tabpanel"/);
});

test('StageModelPopover links trigger controlsId to OverlayDialog and renders provider controls outside role="listbox"', () => {
  const popoverSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/StageModelPopover.tsx'),
    'utf8',
  );
  assert.match(popoverSrc, /<OverlayDialog[\s\S]{0,120}id=\{dialogId\}/);
  assert.match(
    popoverSrc,
    /<Combobox\.Trigger[\s\S]{0,180}ariaHasPopup="dialog"[\s\S]{0,120}controlsId=\{dialogId\}/,
  );
  assert.match(popoverSrc, /managed\.modelPopover\.refreshModelsAria/);
  const listBlocks = popoverSrc.match(/<Combobox\.List\b[\s\S]*?<\/Combobox\.List>/g) ?? [];
  assert.ok(listBlocks.length > 0, 'StageModelPopover must render Combobox.List');
  for (const block of listBlocks) {
    assert.doesNotMatch(
      block,
      /<(?:DisclosureButton|ChromeButton)\b/,
      'Interactive provider buttons must render outside Combobox.List (role="listbox")',
    );
  }
});

test('StepReplayModal uses horizontal useRovingList, distinct filmstrip label, descriptive option names, and :focus-visible styling', async () => {
  const modalSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/StepReplayModal.tsx'),
    'utf8',
  );
  assert.match(modalSrc, /useRovingList\(/);
  assert.match(modalSrc, /orientation:\s*'horizontal'/);
  assert.match(modalSrc, /activity\.managed\.replayFilmstripAria/);
  assert.match(modalSrc, /activity\.managed\.replayThumbAria/);

  const cssSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-session-view.css'),
    'utf8',
  );
  assert.match(
    cssSrc,
    /\.hi0-msess-replay__thumb:focus-visible\s*\{[\s\S]*?outline\s*:/,
    '.hi0-msess-replay__thumb must define :focus-visible outline styling',
  );

  const { StepReplayModal } = await import('../src/managed-agent/StepReplayModal');
  const now = Date.now();
  const makeFrame = (idx: number, actionLabel: string) => ({
    key: `frame-${idx}`,
    sessionId: 'sess-1',
    frameIndex: idx,
    imageUrl: `data:image/png;base64,AAAA`,
    screenshot: {
      id: `art-${idx}`,
      filename: `step-${idx}.png`,
      mimeType: 'image/png',
      bytes: 128,
      capturedAt: now + idx * 1000,
    },
    trace: {
      id: `trace-${idx}`,
      callId: `call-${idx}`,
      toolName: 'hi0_execute',
      status: 'completed' as const,
      startedAt: now + idx * 1000,
      endedAt: now + idx * 1000 + 250,
    },
    parsed: {
      toolName: 'hi0_execute',
      actionLabel,
      summary: `Step ${idx + 1}`,
      inputBlock: '',
      outputBlock: '',
      producedOutputs: [],
    },
  });
  const html = renderToStaticMarkup(
    React.createElement(StepReplayModal, {
      open: true,
      onOpenChange: () => undefined,
      sessionTitle: 'Deploy check',
      frames: [
        makeFrame(0, 'Run command'),
        makeFrame(1, 'Open browser'),
        makeFrame(2, 'Publish output'),
      ],
      initialIndex: 1,
    }),
  );

  const sliderLabelMatch = html.match(/role="slider"[^>]*aria-label="([^"]+)"/);
  const listboxLabelMatch = html.match(/role="listbox"[^>]*aria-label="([^"]+)"/);
  assert.ok(sliderLabelMatch?.[1], 'Expected slider aria-label');
  assert.ok(listboxLabelMatch?.[1], 'Expected listbox aria-label');
  assert.notEqual(
    listboxLabelMatch[1],
    sliderLabelMatch[1],
    'Filmstrip listbox must use a distinct aria-label from the slider scrubber',
  );

  const optionTabZero = html.match(/role="option"[^>]*tabIndex="0"/gi) ?? [];
  const optionTabNeg = html.match(/role="option"[^>]*tabIndex="-1"/gi) ?? [];
  assert.equal(optionTabZero.length, 1, 'Exactly one filmstrip option must have tabIndex="0"');
  assert.equal(optionTabNeg.length, 2, 'Non-selected filmstrip options must have tabIndex="-1"');
  assert.match(html, /role="option"[^>]*aria-label="[^"]*1[^"]*Run command"/);
  assert.match(html, /role="option"[^>]*aria-label="[^"]*2[^"]*Open browser"/);
});

test('StageAudioControl keeps static mute label with aria-pressed and exposes ducked status via StatusBadge', async () => {
  const { StageAudioControl } = await import('../src/components/StageAudioControl');

  const activeHtml = renderToStaticMarkup(
    React.createElement(StageAudioControl, {
      volume: 0.7,
      muted: false,
      ducked: false,
      unlocked: true,
      onToggleMute: () => undefined,
      onVolumeChange: () => undefined,
    }),
  );
  const mutedDuckedHtml = renderToStaticMarkup(
    React.createElement(StageAudioControl, {
      volume: 0.7,
      muted: true,
      ducked: true,
      unlocked: true,
      onToggleMute: () => undefined,
      onVolumeChange: () => undefined,
    }),
  );

  const activeLabel = activeHtml.match(/class="hi0-stage-audio-btn"[^>]*aria-label="([^"]+)"/)?.[1];
  const mutedLabel = mutedDuckedHtml.match(/class="hi0-stage-audio-btn"[^>]*aria-label="([^"]+)"/)?.[1];
  assert.ok(activeLabel && mutedLabel, 'Mute toggle button must expose aria-label');
  assert.equal(mutedLabel, activeLabel, 'Mute toggle button aria-label must stay static when pressed');
  assert.match(activeHtml, /aria-pressed="false"[^>]*class="hi0-stage-audio-btn"/);
  assert.match(mutedDuckedHtml, /aria-pressed="true"[^>]*class="hi0-stage-audio-btn"/);

  assert.match(
    mutedDuckedHtml,
    /role="status"[^>]*class="hi0-stage-audio-ducked-dot"[^>]*><span class="hi0-sr-only">[^<]+<\/span><\/span>/,
    'Ducked state must render StatusBadge with role="status" and localized screen-reader text',
  );
  assert.doesNotMatch(
    mutedDuckedHtml,
    /class="hi0-stage-audio-ducked-dot"[^>]*aria-hidden="true"/,
    'Ducked status indicator must not be hidden from assistive technology',
  );
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

class CompositeCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CompositeCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP WebSocket error: ${String(err)}`));
      });
    });
    return new CompositeCdpClient(ws);
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate exception',
      );
    }
    return res.result?.value as T;
  }

  async pressKey(
    key: 'ArrowDown' | 'ArrowUp' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End' | 'Enter' | 'Escape' | ' ',
  ): Promise<void> {
    const keyMap: Record<string, { code: string; keyCode: number }> = {
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
      ArrowUp: { code: 'ArrowUp', keyCode: 38 },
      ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
      ArrowRight: { code: 'ArrowRight', keyCode: 39 },
      Home: { code: 'Home', keyCode: 36 },
      End: { code: 'End', keyCode: 35 },
      Enter: { code: 'Enter', keyCode: 13 },
      Escape: { code: 'Escape', keyCode: 27 },
      ' ': { code: 'Space', keyCode: 32 },
    };
    const info = keyMap[key];
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
    });
    await new Promise((r) => setTimeout(r, 60));
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Ignore close error
    }
  }
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  let last: T;
  while (Date.now() - start < timeoutMs) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('Migrated composite widgets enforce keyboard navigation, active-descendant, and ARIA contracts in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DropdownMenu } from '/src/ui/index.tsx';
import { OutputsGalleryView } from '/src/native-apps/OutputsGalleryView.tsx';
import { OnboardingByokBrainForm } from '/src/onboarding/OnboardingByokBrainForm.tsx';
import { ModelPickerCombobox } from '/src/settings/ModelPickerCombobox.tsx';
import { StageModelPopover } from '/src/managed-agent/StageModelPopover.tsx';
import { ManagedQueueScheduleView } from '/src/native-apps/ManagedQueueScheduleView.tsx';
import { StepReplayModal } from '/src/managed-agent/StepReplayModal.tsx';
import { StageAudioControl } from '/src/components/StageAudioControl.tsx';

function CompositeHarness() {
  const [pickerModel, setPickerModel] = useState('gpt-5');
  const [slotMode, setSlotMode] = useState('files');
  const [replayOpen, setReplayOpen] = useState(false);
  const [audioMuted, setAudioMuted] = useState(false);

  const replayFrames = [
    {
      key: 'f0',
      frameIndex: 0,
      imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      screenshot: { artifactId: 'a0', toolName: 'hi0_execute', capturedAt: 1768003200000 },
      trace: { id: 't0', toolName: 'hi0_execute', status: 'completed', startedAt: 1768003200000, endedAt: 1768003200200 },
      parsed: { actionLabel: 'Run command', summary: 'Step 1', category: 'command' },
    },
    {
      key: 'f1',
      frameIndex: 1,
      imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      screenshot: { artifactId: 'a1', toolName: 'hi0_execute', capturedAt: 1768003201000 },
      trace: { id: 't1', toolName: 'hi0_execute', status: 'completed', startedAt: 1768003201000, endedAt: 1768003201300 },
      parsed: { actionLabel: 'Inspect page', summary: 'Step 2', category: 'browser' },
    },
    {
      key: 'f2',
      frameIndex: 2,
      imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      screenshot: { artifactId: 'a2', toolName: 'hi0_execute', capturedAt: 1768003202000 },
      trace: { id: 't2', toolName: 'hi0_execute', status: 'completed', startedAt: 1768003202000, endedAt: 1768003202400 },
      parsed: { actionLabel: 'Publish output', summary: 'Step 3', category: 'output' },
    },
  ];

  return (
    <div id="composite-harness">
      <section id="sec-outputs">
        <OutputsGalleryView
          outputs={[
            { id: 'o1', name: 'Report.pdf', path: 'docs/Report.pdf', size: 1024, modified: '2026-01-10T00:00:00Z', kind: 'pdf' },
            { id: 'o2', name: 'Shot.png', path: 'img/Shot.png', size: 2048, modified: '2026-01-11T00:00:00Z', kind: 'image' },
          ]}
          loading={false}
          onOpenOutput={() => undefined}
          onRefresh={() => undefined}
        />
      </section>

      <section id="sec-byok">
        <OnboardingByokBrainForm onConfigured={() => undefined} />
      </section>

      <section id="sec-picker">
        <ModelPickerCombobox
          label="Execution model"
          value={pickerModel}
          onChange={setPickerModel}
          models={[
            { id: 'gpt-5', name: 'GPT-5' },
            { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
          ]}
        />
        <div id="picker-selected">{pickerModel}</div>
      </section>

      <section id="sec-stage-popover">
        <StageModelPopover />
      </section>

      <section id="sec-slot-menu">
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button id="slot-trigger" type="button">Slot Picker</button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content aria-label="Slot options">
              <DropdownMenu.RadioGroup value={slotMode} onValueChange={setSlotMode}>
                <DropdownMenu.RadioItem value="files">Files</DropdownMenu.RadioItem>
                <DropdownMenu.RadioItem value="terminal">Terminal</DropdownMenu.RadioItem>
                <DropdownMenu.RadioItem value="browser">Browser</DropdownMenu.RadioItem>
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
        <div id="slot-selected">{slotMode}</div>
      </section>

      <section id="sec-queue-tabs">
        <ManagedQueueScheduleView
          queuedTasks={[]}
          schedules={[]}
          blockedByHumanLock={false}
          lastError={null}
          onRefresh={async () => undefined}
          onEnqueueTask={async () => ({ ok: true })}
          onCancelTask={async () => ({ ok: true })}
          onDeleteTask={async () => ({ ok: true })}
          onCreateSchedule={async () => ({ ok: true })}
          onUpdateSchedule={async () => ({ ok: true })}
          onToggleSchedule={async () => ({ ok: true })}
          onRunScheduleNow={async () => ({ ok: true })}
          onDeleteSchedule={async () => ({ ok: true })}
        />
      </section>

      <section id="sec-stage-audio">
        <StageAudioControl
          volume={0.6}
          muted={audioMuted}
          ducked={true}
          unlocked={true}
          onToggleMute={() => setAudioMuted((prev) => !prev)}
          onVolumeChange={() => undefined}
        />
      </section>

      <section id="sec-replay">
        <button id="open-replay-btn" type="button" onClick={() => setReplayOpen(true)}>
          Open Replay
        </button>
        <StepReplayModal
          open={replayOpen}
          onOpenChange={setReplayOpen}
          sessionTitle="Verification Replay"
          frames={replayFrames}
          initialIndex={0}
        />
      </section>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<CompositeHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-composite-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-composite'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: [
        'index.html',
        'src/native-apps/OutputsGalleryView.tsx',
        'src/onboarding/OnboardingByokBrainForm.tsx',
        'src/settings/ModelPickerCombobox.tsx',
        'src/managed-agent/StageModelPopover.tsx',
        'src/native-apps/ManagedQueueScheduleView.tsx',
        'src/managed-agent/StepReplayModal.tsx',
        'src/components/StageAudioControl.tsx',
      ],
    },
    server: {
      port: 41000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'composite-widgets-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__composite_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__composite_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__composite_test__.tsx') return '/__composite_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__composite_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: CompositeCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 39500 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__composite_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await CompositeCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(document.getElementById('composite-harness'))`),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'Composite widget test harness should mount');

    // 1. OutputsGalleryView: Tabs ArrowRight navigation & ToggleButton inside role="listitem"
    await cdp.eval(`document.querySelector('#sec-outputs [role="tab"][aria-selected="true"]').focus()`);
    await cdp.pressKey('ArrowRight');
    const secondTabSelected = await waitFor(
      () =>
        cdp!.eval<{ selectedCount: number; activeTabText: string | null; hasPanel: boolean }>(`(() => {
          const tabs = Array.from(document.querySelectorAll('#sec-outputs [role="tab"]'));
          const active = tabs.find((el) => el.getAttribute('aria-selected') === 'true');
          const controls = active?.getAttribute('aria-controls');
          return {
            selectedCount: tabs.filter((el) => el.getAttribute('aria-selected') === 'true').length,
            activeTabText: active?.textContent?.trim() ?? null,
            hasPanel: Boolean(controls && document.getElementById(controls)?.getAttribute('role') === 'tabpanel'),
          };
        })()`),
      (s) => s.activeTabText !== null && s.hasPanel && s.selectedCount === 1,
    );
    assert.equal(secondTabSelected.selectedCount, 1);
    assert.equal(secondTabSelected.hasPanel, true, 'Active tab aria-controls must point to role="tabpanel"');

    // Switch back to All tab and enable selection mode to verify zero aria-pressed on role="listitem"
    await cdp.pressKey('Home');
    await cdp.eval(`(() => {
      const btn = document.querySelector('#sec-outputs [data-action="toggle-selection-mode"]');
      btn?.click();
    })()`);
    const selectionCheck = await waitFor(
      () =>
        cdp!.eval<{ listitemWithPressed: number; toggleButtonsInsideListitem: number }>(`(() => {
          const listitems = Array.from(document.querySelectorAll('#sec-outputs [role="listitem"]'));
          return {
            listitemWithPressed: listitems.filter((el) => el.hasAttribute('aria-pressed')).length,
            toggleButtonsInsideListitem: document.querySelectorAll('#sec-outputs [role="listitem"] button[aria-pressed]').length,
          };
        })()`),
      (s) => s.toggleButtonsInsideListitem > 0,
    );
    assert.equal(selectionCheck.listitemWithPressed, 0, 'role="listitem" must never carry aria-pressed');
    assert.ok(selectionCheck.toggleButtonsInsideListitem > 0, 'Selection mode must render ToggleButton inside role="listitem"');

    // 2. OnboardingByokBrainForm: RadioGroup ArrowRight navigation & <select> outside radiogroup
    const byokStructure = await cdp.eval<{
      hasLabel: boolean;
      selectInsideRadioGroup: boolean;
    }>(`(() => {
      const rg = document.querySelector('#sec-byok [role="radiogroup"]');
      return {
        hasLabel: Boolean(rg?.getAttribute('aria-label')?.trim()),
        selectInsideRadioGroup: Boolean(rg?.querySelector('select')),
      };
    })()`);
    assert.equal(byokStructure.hasLabel, true, 'OnboardingByokBrainForm RadioGroup must have non-empty aria-label');
    assert.equal(byokStructure.selectInsideRadioGroup, false, '<select> must not be inside role="radiogroup"');

    await cdp.eval(`document.querySelector('#sec-byok [role="radio"][aria-checked="true"]').focus()`);
    const initialRadioText = await cdp.eval<string | null>(
      `document.querySelector('#sec-byok [role="radio"][aria-checked="true"]')?.textContent?.trim() ?? null`,
    );
    await cdp.pressKey('ArrowRight');
    const afterRadioArrow = await waitFor(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('#sec-byok [role="radio"][aria-checked="true"]')?.textContent?.trim() ?? null`,
        ),
      (txt) => txt !== null && txt !== initialRadioText,
    );
    assert.notEqual(afterRadioArrow, initialRadioText, 'ArrowRight must move selection in OnboardingByokBrainForm RadioGroup');

    // 3. ModelPickerCombobox: no dangling aria-controls, active-descendant roving, Enter select, Escape restore focus
    const closedPicker = await cdp.eval<{ expanded: string | null; controls: string | null }>(`(() => {
      const trig = document.querySelector('#sec-picker button[aria-haspopup="listbox"]');
      return { expanded: trig?.getAttribute('aria-expanded') ?? null, controls: trig?.getAttribute('aria-controls') ?? null };
    })()`);
    assert.equal(closedPicker.expanded, 'false');
    assert.equal(closedPicker.controls, null, 'Closed ModelPickerCombobox must not expose dangling aria-controls');

    await cdp.eval(`document.querySelector('#sec-picker button[aria-haspopup="listbox"]').click()`);
    const openedPicker = await waitFor(
      () =>
        cdp!.eval<{
          listboxId: string | null;
          inputControls: string | null;
          inputFocused: boolean;
          listboxLabel: string | null;
          optionCount: number;
          uniqueIds: number;
          allTabIndexNeg1: boolean;
        }>(`(() => {
          const inp = document.querySelector('input[role="combobox"]');
          const controlsId = inp?.getAttribute('aria-controls') ?? null;
          const lb = controlsId ? document.getElementById(controlsId) : document.querySelector('[role="listbox"]');
          const opts = lb ? Array.from(lb.querySelectorAll('[role="option"]')) : [];
          return {
            listboxId: lb?.id ?? null,
            inputControls: controlsId,
            inputFocused: Boolean(inp && document.activeElement === inp),
            listboxLabel: lb?.getAttribute('aria-label') ?? null,
            optionCount: opts.length,
            uniqueIds: new Set(opts.map((o) => o.id).filter(Boolean)).size,
            allTabIndexNeg1: opts.every((o) => o.getAttribute('tabindex') === '-1'),
          };
        })()`),
      (s) => Boolean(s.listboxId) && s.optionCount === 3 && s.inputFocused,
    );
    assert.equal(openedPicker.inputControls, openedPicker.listboxId);
    assert.ok(openedPicker.listboxLabel && openedPicker.listboxLabel.trim().length > 0);
    assert.equal(openedPicker.uniqueIds, 3);
    assert.equal(openedPicker.allTabIndexNeg1, true);

    await cdp.pressKey('ArrowDown');
    const activeAfterDown = await waitFor(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('input[role="combobox"]')?.getAttribute('aria-activedescendant') ?? null`,
        ),
      Boolean,
    );
    assert.ok(activeAfterDown, 'ArrowDown must update aria-activedescendant');

    await cdp.pressKey('End');
    const activeAfterEnd = await waitFor(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('input[role="combobox"]')?.getAttribute('aria-activedescendant') ?? null`,
        ),
      (id) => Boolean(id) && id !== activeAfterDown,
    );
    assert.notEqual(activeAfterEnd, activeAfterDown, 'End must move aria-activedescendant to last option');

    await cdp.pressKey('Enter');
    const afterPickerSelect = await waitFor(
      () =>
        cdp!.eval<{ selected: string | null; listboxOpen: boolean }>(`({
          selected: document.getElementById('picker-selected')?.textContent ?? null,
          listboxOpen: Boolean(document.querySelector('[role="listbox"]')),
        })`),
      (s) => !s.listboxOpen && s.selected === 'gemini-2.5-pro',
    );
    assert.equal(afterPickerSelect.selected, 'gemini-2.5-pro');
    assert.equal(afterPickerSelect.listboxOpen, false);

    // 4. StageModelPopover: open, trigger controlsId matches dialog ID, zero buttons inside listbox, Escape restores focus
    await cdp.eval(`document.querySelector('#sec-stage-popover [data-action="stage-model-trigger"]').click()`);
    const stageOpened = await waitFor(
      () =>
        cdp!.eval<{
          hasListbox: boolean;
          inputControls: string | null;
          listboxId: string | null;
          triggerPopup: string | null;
          triggerControls: string | null;
          dialogId: string | null;
          nestedButtonsInListbox: number;
        }>(`(() => {
          const trig = document.querySelector('#sec-stage-popover [data-action="stage-model-trigger"]');
          const dlg = document.querySelector('.hi0-stmp__popover[role="dialog"]');
          const inp = document.querySelector('.hi0-stmp__popover input[role="combobox"]');
          const lb = document.querySelector('.hi0-stmp__popover [role="listbox"]');
          const nestedBtns = Array.from(
            document.querySelectorAll('.hi0-stmp__popover [role="listbox"] button:not([role="option"])'),
          ).length;
          return {
            hasListbox: Boolean(lb),
            inputControls: inp?.getAttribute('aria-controls') ?? null,
            listboxId: lb?.id ?? null,
            triggerPopup: trig?.getAttribute('aria-haspopup') ?? null,
            triggerControls: trig?.getAttribute('aria-controls') ?? null,
            dialogId: dlg?.id ?? null,
            nestedButtonsInListbox: nestedBtns,
          };
        })()`),
      (s) => s.hasListbox && Boolean(s.listboxId) && Boolean(s.dialogId),
    );
    assert.equal(stageOpened.hasListbox, true);
    assert.equal(stageOpened.inputControls, stageOpened.listboxId);
    assert.equal(stageOpened.triggerPopup, 'dialog');
    assert.equal(
      stageOpened.triggerControls,
      stageOpened.dialogId,
      'StageModelPopover trigger aria-controls must match the open role="dialog" container ID',
    );
    assert.equal(
      stageOpened.nestedButtonsInListbox,
      0,
      'StageModelPopover must not nest non-option interactive buttons inside role="listbox"',
    );
    await cdp.pressKey('Escape');
    const afterStageEsc = await waitFor(
      () =>
        cdp!.eval<{ listboxOpen: boolean; activeAction: string | null }>(`({
          listboxOpen: Boolean(document.querySelector('.hi0-stmp__popover [role="listbox"]')),
          activeAction: document.activeElement?.getAttribute('data-action') ?? null,
        })`),
      (s) => !s.listboxOpen && s.activeAction === 'stage-model-trigger',
    );
    assert.equal(afterStageEsc.listboxOpen, false);
    assert.equal(afterStageEsc.activeAction, 'stage-model-trigger', 'Escape must close StageModelPopover and restore focus to trigger');

    // 5. ManagedQueueScheduleView: Arc Tabs arrow-key navigation, roving tabIndex, and linked tabpanel
    await cdp.eval(`document.querySelector('#sec-queue-tabs [role="tab"][aria-selected="true"]').focus()`);
    await cdp.pressKey('ArrowRight');
    const queueTabState = await waitFor(
      () =>
        cdp!.eval<{
          selectedCount: number;
          tabZeroCount: number;
          activeControls: string | null;
          panelMatches: boolean;
        }>(`(() => {
          const tabs = Array.from(document.querySelectorAll('#sec-queue-tabs [role="tab"]'));
          const active = tabs.find((el) => el.getAttribute('aria-selected') === 'true');
          const controls = active?.getAttribute('aria-controls') ?? null;
          const panel = controls ? document.getElementById(controls) : null;
          return {
            selectedCount: tabs.filter((el) => el.getAttribute('aria-selected') === 'true').length,
            tabZeroCount: tabs.filter((el) => el.getAttribute('tabindex') === '0').length,
            activeControls: controls,
            panelMatches: Boolean(
              panel &&
                panel.getAttribute('role') === 'tabpanel' &&
                !panel.hasAttribute('hidden') &&
                panel.getAttribute('aria-labelledby') === active?.id,
            ),
          };
        })()`),
      (s) => s.selectedCount === 1 && s.tabZeroCount === 1 && s.panelMatches,
    );
    assert.equal(queueTabState.selectedCount, 1);
    assert.equal(queueTabState.tabZeroCount, 1);
    assert.equal(queueTabState.panelMatches, true, 'ManagedQueueScheduleView active tab must link to visible role="tabpanel"');

    // 6. StageAudioControl: static mute label with aria-pressed toggle and visible status role when ducked
    const audioBefore = await cdp.eval<{ label: string | null; pressed: string | null; duckedStatus: string | null }>(`(() => {
      const btn = document.querySelector('#sec-stage-audio .hi0-stage-audio-btn');
      const status = document.querySelector('#sec-stage-audio [role="status"]');
      return {
        label: btn?.getAttribute('aria-label') ?? null,
        pressed: btn?.getAttribute('aria-pressed') ?? null,
        duckedStatus: status?.textContent?.trim() ?? null,
      };
    })()`);
    assert.equal(audioBefore.pressed, 'false');
    assert.ok(audioBefore.label && audioBefore.label.length > 0);
    assert.ok(audioBefore.duckedStatus && audioBefore.duckedStatus.length > 0, 'Ducked status must expose text in role="status"');
    await cdp.eval(`document.querySelector('#sec-stage-audio .hi0-stage-audio-btn').click()`);
    const audioAfter = await waitFor(
      () =>
        cdp!.eval<{ label: string | null; pressed: string | null }>(`(() => {
          const btn = document.querySelector('#sec-stage-audio .hi0-stage-audio-btn');
          return {
            label: btn?.getAttribute('aria-label') ?? null,
            pressed: btn?.getAttribute('aria-pressed') ?? null,
          };
        })()`),
      (s) => s.pressed === 'true',
    );
    assert.equal(audioAfter.pressed, 'true');
    assert.equal(audioAfter.label, audioBefore.label, 'StageAudioControl mute button label must remain static');

    // 7. StepReplayModal: horizontal roving tabIndex, ArrowRight/End/Home navigation, and distinct filmstrip label
    await cdp.eval(`document.getElementById('open-replay-btn').click()`);
    const replayInitial = await waitFor(
      () =>
        cdp!.eval<{
          listboxLabel: string | null;
          sliderLabel: string | null;
          tabZeroCount: number;
          selectedIdx: string | null;
        }>(`(() => {
          const lb = document.querySelector('.hi0-msess-replay__filmstrip[role="listbox"]');
          const slider = document.querySelector('.hi0-msess-replay__scrubber-track[role="slider"]');
          const opts = lb ? Array.from(lb.querySelectorAll('[role="option"]')) : [];
          const selected = opts.find((o) => o.getAttribute('aria-selected') === 'true');
          return {
            listboxLabel: lb?.getAttribute('aria-label') ?? null,
            sliderLabel: slider?.getAttribute('aria-label') ?? null,
            tabZeroCount: opts.filter((o) => o.getAttribute('tabindex') === '0').length,
            selectedIdx: selected?.getAttribute('data-frame-index') ?? null,
          };
        })()`),
      (s) => Boolean(s.listboxLabel) && s.tabZeroCount === 1 && s.selectedIdx === '0',
    );
    assert.notEqual(replayInitial.listboxLabel, replayInitial.sliderLabel);
    assert.equal(replayInitial.tabZeroCount, 1);

    await cdp.eval(`document.querySelector('.hi0-msess-replay__filmstrip [role="option"][tabindex="0"]').focus()`);
    await cdp.pressKey('ArrowRight');
    const replayAfterRight = await waitFor(
      () =>
        cdp!.eval<{ focusedIdx: string | null; selectedIdx: string | null; tabZeroCount: number }>(`(() => {
          const opts = Array.from(document.querySelectorAll('.hi0-msess-replay__filmstrip [role="option"]'));
          const selected = opts.find((o) => o.getAttribute('aria-selected') === 'true');
          return {
            focusedIdx: document.activeElement?.getAttribute('data-frame-index') ?? null,
            selectedIdx: selected?.getAttribute('data-frame-index') ?? null,
            tabZeroCount: opts.filter((o) => o.getAttribute('tabindex') === '0').length,
          };
        })()`),
      (s) => s.focusedIdx === '1' && s.selectedIdx === '1' && s.tabZeroCount === 1,
    );
    assert.equal(replayAfterRight.focusedIdx, '1', 'ArrowRight must move DOM focus to next filmstrip thumbnail');
    assert.equal(replayAfterRight.selectedIdx, '1');

    await cdp.pressKey('End');
    const replayAfterEnd = await waitFor(
      () =>
        cdp!.eval<{ focusedIdx: string | null; selectedIdx: string | null }>(`({
          focusedIdx: document.activeElement?.getAttribute('data-frame-index') ?? null,
          selectedIdx: document.querySelector('.hi0-msess-replay__filmstrip [role="option"][aria-selected="true"]')?.getAttribute('data-frame-index') ?? null,
        })`),
      (s) => s.focusedIdx === '2' && s.selectedIdx === '2',
    );
    assert.equal(replayAfterEnd.focusedIdx, '2', 'End must move focus to last filmstrip thumbnail');

    await cdp.pressKey('Home');
    const replayAfterHome = await waitFor(
      () =>
        cdp!.eval<{ focusedIdx: string | null; selectedIdx: string | null }>(`({
          focusedIdx: document.activeElement?.getAttribute('data-frame-index') ?? null,
          selectedIdx: document.querySelector('.hi0-msess-replay__filmstrip [role="option"][aria-selected="true"]')?.getAttribute('data-frame-index') ?? null,
        })`),
      (s) => s.focusedIdx === '0' && s.selectedIdx === '0',
    );
    assert.equal(replayAfterHome.focusedIdx, '0', 'Home must move focus back to first filmstrip thumbnail');

    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('.hi0-msess-replay__filmstrip')`),
      Boolean,
    );

    // 8. Arc DropdownMenu with RadioGroup/RadioItem: ArrowDown, End, Escape restores focus
    await cdp.eval(`(() => { const b = document.getElementById('slot-trigger'); b.focus(); b.click(); })()`);
    await cdp.pressKey('ArrowDown');
    const menuOpened = await waitFor(
      () =>
        cdp!.eval<{ itemCount: number; focusedRole: string | null }>(`({
          itemCount: document.querySelectorAll('[role="menuitemradio"]').length,
          focusedRole: document.activeElement?.getAttribute('role') ?? null,
        })`),
      (s) => s.itemCount === 3 && s.focusedRole === 'menuitemradio',
    );
    assert.equal(menuOpened.itemCount, 3);
    assert.equal(menuOpened.focusedRole, 'menuitemradio');

    await cdp.pressKey('Escape');
    const afterMenuEsc = await waitFor(
      () =>
        cdp!.eval<{ open: boolean; activeId: string | null }>(`({
          open: Boolean(document.querySelector('[role="menu"]')),
          activeId: document.activeElement?.id ?? null,
        })`),
      (s) => !s.open && s.activeId === 'slot-trigger',
    );
    assert.equal(afterMenuEsc.open, false);
    assert.equal(afterMenuEsc.activeId, 'slot-trigger', 'Escape must close DropdownMenu and restore focus to trigger');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((res) => {
        chrome!.once('exit', () => res());
        setTimeout(res, 1500);
      });
      chrome.kill('SIGTERM');
      await exited;
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore cleanup race
    }
  }
});
