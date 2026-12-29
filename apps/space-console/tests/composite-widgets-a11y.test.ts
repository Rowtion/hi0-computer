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
  // Extract the radiogroup element content and confirm custom Select combobox trigger is outside it
  const rgStart = byokHtml.indexOf('role="radiogroup"');
  const selectIdx = byokHtml.indexOf('role="combobox"');
  assert.ok(rgStart > -1 && selectIdx > -1, 'Both radiogroup and Select combobox must be rendered');
  const betweenRgAndSelect = byokHtml.slice(rgStart, selectIdx);
  assert.match(betweenRgAndSelect, /<\/div>/, 'Select combobox must be rendered outside role="radiogroup"');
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

test('Hi0WorkspaceStrip separates Tabs from toolbar controls, exposes DisclosureButton ARIA, and shows close buttons under @media (hover: none)', async () => {
  const stripSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'),
    'utf8',
  );
  assert.match(stripSrc, /role="toolbar"/);
  assert.match(stripSrc, /<Tabs\.Root\b/);
  assert.match(stripSrc, /<Tabs\.List\b/);
  assert.match(stripSrc, /<Tabs\.Trigger\b/);
  assert.match(stripSrc, /aria-controls="hi0-main-content"/);
  assert.match(stripSrc, /<DisclosureButton\b/);

  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  assert.match(
    stripCss,
    /@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.hi0-workspace-strip__close\s*\{[\s\S]*?opacity:\s*1/,
    'hi0-workspace-strip.css must keep .hi0-workspace-strip__close visible under @media (hover: none)',
  );
  assert.match(
    stripCss,
    /@media\s*\(hover:\s*none\)\s*\{[\s\S]*?\.hi0-mission-card__close\s*\{[\s\S]*?opacity:\s*1/,
    'hi0-workspace-strip.css must keep .hi0-mission-card__close visible under @media (hover: none)',
  );

  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');
  const html = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'task_run',
      taskDesktops: [
        {
          id: 'task_run',
          title: 'Running Task',
          status: 'running',
          desktopSlot: 1,
          createdAt: 1,
          updatedAt: 2,
          messageCount: 1,
        } as never,
      ],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );

  assert.match(html, /role="toolbar"/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /role="tab"[^>]*aria-controls="hi0-main-content"/);
  assert.match(html, /data-close-active-space="true"/);
  assert.match(html, /aria-expanded="false"[^>]*aria-controls="[^"]+"[^>]*data-execution-flow-trigger="true"/);
  assert.match(html, /aria-expanded="false"[^>]*aria-haspopup="dialog"[^>]*data-mission-control-trigger="true"/);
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
    key:
      | 'ArrowDown'
      | 'ArrowUp'
      | 'ArrowLeft'
      | 'ArrowRight'
      | 'Home'
      | 'End'
      | 'Enter'
      | 'Escape'
      | 'Delete'
      | 'Backspace'
      | ' ',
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
      Delete: { code: 'Delete', keyCode: 46 },
      Backspace: { code: 'Backspace', keyCode: 8 },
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
import { Hi0WorkspaceStrip } from '/src/managed-agent/Hi0WorkspaceStrip.tsx';

function CompositeHarness() {
  const [pickerModel, setPickerModel] = useState('gpt-5');
  const [stageModel, setStageModel] = useState('gpt-5');
  const [slotMode, setSlotMode] = useState('files');
  const [activeDesktopId, setActiveDesktopId] = useState('task_run');
  const [stripTasks, setStripTasks] = useState([
    { id: 'task_run', title: 'Build Report', status: 'running', desktopSlot: 1, createdAt: 1, updatedAt: 2, messageCount: 1 },
    { id: 'task_done', title: 'Draft Notes', status: 'idle', desktopSlot: 2, createdAt: 1, updatedAt: 2, messageCount: 1 },
  ]);
  const [closedIds, setClosedIds] = useState([]);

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

      <section id="sec-workspace-strip">
        <div id="hi0-main-content" role="main" tabIndex={-1}>Active workspace: {activeDesktopId}</div>
        <Hi0WorkspaceStrip
          visible={true}
          activeDesktopId={activeDesktopId}
          taskDesktops={stripTasks}
          externalDesktops={[
            { sessionId: 'ext:claude-code', client: 'claude-code', title: 'Claude Code', displayName: 'Claude Code', status: 'idle' },
          ]}
          artifactSessionIds={new Set(['task_done'])}
          onSelectDesktop={setActiveDesktopId}
          onCloseTaskDesktop={(id) => {
            setClosedIds((prev) => [...prev, id]);
            setStripTasks((prev) => prev.filter((item) => item.id !== id));
            setActiveDesktopId((cur) => (cur === id ? 'home' : cur));
          }}
          onCancelTask={() => undefined}
        />
        <div id="strip-active">{activeDesktopId}</div>
        <div id="strip-closed">{closedIds.join(',')}</div>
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
        'src/managed-agent/Hi0WorkspaceStrip.tsx',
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
        selectInsideRadioGroup: Boolean(rg?.querySelector('select, [role="combobox"]')),
      };
    })()`);
    assert.equal(byokStructure.hasLabel, true, 'OnboardingByokBrainForm RadioGroup must have non-empty aria-label');
    assert.equal(byokStructure.selectInsideRadioGroup, false, 'Select must not be inside role="radiogroup"');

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

    // 4. StageModelPopover: open, combobox input wired to listbox, Escape restores focus to trigger
    await cdp.eval(`document.querySelector('#sec-stage-popover [data-action="stage-model-trigger"]').click()`);
    const stageOpened = await waitFor(
      () =>
        cdp!.eval<{ hasListbox: boolean; inputControls: string | null; listboxId: string | null }>(`(() => {
          const inp = document.querySelector('.hi0-stmp__popover input[role="combobox"]');
          const lb = document.querySelector('.hi0-stmp__popover [role="listbox"]');
          return {
            hasListbox: Boolean(lb),
            inputControls: inp?.getAttribute('aria-controls') ?? null,
            listboxId: lb?.id ?? null,
          };
        })()`),
      (s) => s.hasListbox && Boolean(s.listboxId),
    );
    assert.equal(stageOpened.hasListbox, true);
    assert.equal(stageOpened.inputControls, stageOpened.listboxId);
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

    // 5. Arc DropdownMenu with RadioGroup/RadioItem: ArrowDown, End, Escape restores focus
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

    // 6. Hi0WorkspaceStrip: strict tablist ownership, aria-controls, DisclosureButton triggers, Arrow/Home/End/Delete navigation
    const stripStructure = await cdp.eval<{
      hasToolbar: boolean;
      tablistCount: number;
      nonTabChildrenInTablist: number;
      nonTabButtonsInTablist: number;
      tabCount: number;
      allTabsControlMain: boolean;
      closeActiveOutsideTablist: boolean;
      flowTriggerOutsideTablist: boolean;
      flowExpanded: string | null;
      flowControls: string | null;
      missionTriggerOutsideTablist: boolean;
      missionExpanded: string | null;
      missionHasPopup: string | null;
    }>(`(() => {
      const root = document.querySelector('#sec-workspace-strip');
      const toolbar = root?.querySelector('[role="toolbar"]');
      const tablists = root ? Array.from(root.querySelectorAll('[role="tablist"]')) : [];
      const tablist = tablists[0] ?? null;
      const directChildren = tablist ? Array.from(tablist.children) : [];
      const tabs = tablist ? Array.from(tablist.querySelectorAll('[role="tab"]')) : [];
      const nonTabButtons = tablist ? Array.from(tablist.querySelectorAll('button:not([role="tab"])')) : [];
      const closeBtn = root?.querySelector('[data-close-active-space="true"]') ?? null;
      const flowBtn = root?.querySelector('[data-execution-flow-trigger="true"]') ?? null;
      const missionBtn = root?.querySelector('[data-mission-control-trigger="true"]') ?? null;
      return {
        hasToolbar: Boolean(toolbar),
        tablistCount: tablists.length,
        nonTabChildrenInTablist: directChildren.filter((el) => el.getAttribute('role') !== 'tab').length,
        nonTabButtonsInTablist: nonTabButtons.length,
        tabCount: tabs.length,
        allTabsControlMain: tabs.length > 0 && tabs.every((t) => t.getAttribute('aria-controls') === 'hi0-main-content'),
        closeActiveOutsideTablist: Boolean(closeBtn && tablist && !tablist.contains(closeBtn)),
        flowTriggerOutsideTablist: Boolean(flowBtn && tablist && !tablist.contains(flowBtn)),
        flowExpanded: flowBtn?.getAttribute('aria-expanded') ?? null,
        flowControls: flowBtn?.getAttribute('aria-controls') ?? null,
        missionTriggerOutsideTablist: Boolean(missionBtn && tablist && !tablist.contains(missionBtn)),
        missionExpanded: missionBtn?.getAttribute('aria-expanded') ?? null,
        missionHasPopup: missionBtn?.getAttribute('aria-haspopup') ?? null,
      };
    })()`);
    assert.equal(stripStructure.hasToolbar, true, 'Hi0WorkspaceStrip must render role="toolbar"');
    assert.equal(stripStructure.tablistCount, 1);
    assert.equal(stripStructure.nonTabChildrenInTablist, 0, 'role="tablist" direct children must all be role="tab"');
    assert.equal(stripStructure.nonTabButtonsInTablist, 0, 'role="tablist" must contain zero non-tab buttons');
    assert.equal(stripStructure.tabCount, 4, 'Expected Home + 2 task tabs + 1 external tab');
    assert.equal(stripStructure.allTabsControlMain, true, 'Every workspace tab must expose aria-controls="hi0-main-content"');
    assert.equal(stripStructure.closeActiveOutsideTablist, true, 'Close active space button must sit outside role="tablist"');
    assert.equal(stripStructure.flowTriggerOutsideTablist, true, 'Execution Flow trigger must sit outside role="tablist"');
    assert.equal(stripStructure.flowExpanded, 'false');
    assert.ok(stripStructure.flowControls, 'Execution Flow trigger must expose aria-controls');
    assert.equal(stripStructure.missionTriggerOutsideTablist, true, 'Mission Control trigger must sit outside role="tablist"');
    assert.equal(stripStructure.missionExpanded, 'false');
    assert.equal(stripStructure.missionHasPopup, 'dialog');

    // Clicking active running tab must NOT toggle Execution Flow popover
    await cdp.eval(`document.querySelector('#sec-workspace-strip [role="tab"][data-desktop-id="task_run"]').click()`);
    await new Promise((r) => setTimeout(r, 80));
    const flowAfterActiveTabClick = await cdp.eval<boolean>(
      `Boolean(document.querySelector('#sec-workspace-strip [data-execution-flow-popover="true"]'))`,
    );
    assert.equal(flowAfterActiveTabClick, false, 'Clicking active running tab must not toggle execution flow popover');

    // Clicking Execution Flow DisclosureButton opens popover and wires aria-expanded + aria-controls
    await cdp.eval(`document.querySelector('#sec-workspace-strip [data-execution-flow-trigger="true"]').click()`);
    const flowOpened = await waitFor(
      () =>
        cdp!.eval<{ expanded: string | null; controlsMatchesId: boolean }>(`(() => {
          const btn = document.querySelector('#sec-workspace-strip [data-execution-flow-trigger="true"]');
          const pop = document.querySelector('#sec-workspace-strip [data-execution-flow-popover="true"]');
          return {
            expanded: btn?.getAttribute('aria-expanded') ?? null,
            controlsMatchesId: Boolean(btn && pop && btn.getAttribute('aria-controls') === pop.id),
          };
        })()`),
      (s) => s.expanded === 'true' && s.controlsMatchesId,
    );
    assert.equal(flowOpened.expanded, 'true');
    assert.equal(flowOpened.controlsMatchesId, true);
    await cdp.pressKey('Escape');
    await waitFor(
      () => cdp!.eval<boolean>(`!document.querySelector('#sec-workspace-strip [data-execution-flow-popover="true"]')`),
      Boolean,
    );

    // ArrowRight/Home/End navigation inside Tabs.List + Delete closes focused non-running task tab
    await cdp.eval(`document.querySelector('#sec-workspace-strip [role="tab"][data-desktop-id="task_run"]').focus()`);
    await cdp.pressKey('ArrowRight');
    const afterArrowRight = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.getAttribute('data-desktop-id') ?? null`),
      (id) => id === 'task_done',
    );
    assert.equal(afterArrowRight, 'task_done', 'ArrowRight must focus next tab (task_done)');

    await cdp.pressKey('Home');
    const afterHome = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.getAttribute('data-desktop-id') ?? null`),
      (id) => id === 'home',
    );
    assert.equal(afterHome, 'home', 'Home must focus first tab (home)');

    await cdp.pressKey('End');
    const afterEnd = await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.getAttribute('data-desktop-id') ?? null`),
      (id) => id === 'ext:claude-code',
    );
    assert.equal(afterEnd, 'ext:claude-code', 'End must focus last tab (ext:claude-code)');

    // Move back to task_done and press Delete to close it
    await cdp.pressKey('ArrowLeft');
    await waitFor(
      () => cdp!.eval<string | null>(`document.activeElement?.getAttribute('data-desktop-id') ?? null`),
      (id) => id === 'task_done',
    );
    await cdp.pressKey('Delete');
    const afterDelete = await waitFor(
      () =>
        cdp!.eval<{ closed: string; focusedRole: string | null }>(`({
          closed: document.getElementById('strip-closed')?.textContent ?? '',
          focusedRole: document.activeElement?.getAttribute('role') ?? null,
        })`),
      (s) => s.closed.includes('task_done'),
    );
    assert.equal(afterDelete.closed, 'task_done', 'Delete on closable task tab must close that space');
    assert.equal(afterDelete.focusedRole, 'tab', 'Closing focused tab via Delete must keep focus on an adjacent tab');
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
