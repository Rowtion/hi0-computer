import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_SHELL_STYLE, type ManagedSessionSummary } from '@hi0/protocol';
import type { ArtifactSummaryItem } from '../src/artifacts/artifacts-list-store';
import { shouldYieldGlobalShortcut } from '../src/lib/keyboard-shortcut-guard';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeElement(opts: {
  tagName?: string;
  isContentEditable?: boolean;
  attrs?: Record<string, string>;
  closestMatch?: string[];
}) {
  const attrs = opts.attrs ?? {};
  const closestSet = new Set(opts.closestMatch ?? []);
  return {
    tagName: opts.tagName ?? 'DIV',
    isContentEditable: opts.isContentEditable ?? false,
    getAttribute(name: string) {
      return name in attrs ? attrs[name] : null;
    },
    closest(selector: string) {
      for (const candidate of closestSet) {
        if (selector.includes(candidate)) return {};
      }
      return null;
    },
  };
}

function makeTaskDesktop(id: string, title: string, slot: number): ManagedSessionSummary {
  const now = 1_766_000_000_000;
  return {
    id,
    agentId: 'default',
    title,
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-3-pro',
    createdAt: now - 60_000,
    updatedAt: now,
    sessionKind: 'task',
    desktopSlot: slot,
  };
}

test('shouldYieldGlobalShortcut yields for defaultPrevented, IME composing, editable focus, keyboard-captured regions, dialogs, and modal states', () => {
  const neutralEl = makeElement({ tagName: 'DIV' });
  const neutralDoc = {
    activeElement: neutralEl,
    querySelector: () => null,
  };

  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: neutralEl as unknown as EventTarget },
      { doc: neutralDoc },
    ),
    false,
    'Normal desktop focus without dialogs should allow global shortcuts',
  );

  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: true, isComposing: false, target: neutralEl as unknown as EventTarget },
      { doc: neutralDoc },
    ),
    true,
    'Already defaultPrevented events must yield',
  );

  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: true, target: neutralEl as unknown as EventTarget },
      { doc: neutralDoc },
    ),
    true,
    'IME composition events must yield',
  );

  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: neutralEl as unknown as EventTarget },
      { modalActive: true, doc: neutralDoc },
    ),
    true,
    'Active modal state (settings, launcher, artifacts library, setup) must yield',
  );

  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
    const editable = makeElement({ tagName });
    assert.equal(
      shouldYieldGlobalShortcut(
        { defaultPrevented: false, isComposing: false, target: editable as unknown as EventTarget },
        { doc: neutralDoc },
      ),
      true,
      `Target <${tagName.toLowerCase()}> must yield`,
    );
    assert.equal(
      shouldYieldGlobalShortcut(
        { defaultPrevented: false, isComposing: false, target: neutralEl as unknown as EventTarget },
        { doc: { activeElement: editable, querySelector: () => null } },
      ),
      true,
      `Focused <${tagName.toLowerCase()}> must yield`,
    );
  }

  const contentEditable = makeElement({
    tagName: 'DIV',
    isContentEditable: true,
    attrs: { contenteditable: 'true' },
  });
  assert.equal(
    shouldYieldGlobalShortcut(
      {
        defaultPrevented: false,
        isComposing: false,
        target: contentEditable as unknown as EventTarget,
      },
      { doc: neutralDoc },
    ),
    true,
    'contenteditable element must yield',
  );

  const ariaTextbox = makeElement({
    tagName: 'DIV',
    attrs: { role: 'textbox' },
  });
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: ariaTextbox as unknown as EventTarget },
      { doc: neutralDoc },
    ),
    true,
    'ARIA textbox must yield',
  );

  const capturedChild = makeElement({
    tagName: 'CANVAS',
    closestMatch: ['[data-keyboard-captured="true"]'],
  });
  assert.equal(
    shouldYieldGlobalShortcut(
      {
        defaultPrevented: false,
        isComposing: false,
        target: capturedChild as unknown as EventTarget,
      },
      { doc: neutralDoc },
    ),
    true,
    'Element inside [data-keyboard-captured="true"] must yield',
  );

  const docWithDialog = {
    activeElement: neutralEl,
    querySelector: (sel: string) => (sel.includes('[role="dialog"]') ? {} : null),
  };
  assert.equal(
    shouldYieldGlobalShortcut(
      { defaultPrevented: false, isComposing: false, target: neutralEl as unknown as EventTarget },
      { doc: docWithDialog },
    ),
    true,
    'Active [role="dialog"] in document must yield',
  );
});

test('App.tsx, Hi0WorkspaceStrip.tsx, and SpiritOrbDock.tsx all use shouldYieldGlobalShortcut', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const stripSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'), 'utf8');
  const orbSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'), 'utf8');

  assert.match(appSrc, /shouldYieldGlobalShortcut\(/);
  assert.match(appSrc, /settingsOpen \|\| launcherOpen \|\| artifactsLibraryOpen \|\| setupModalOpen/);
  assert.match(stripSrc, /shouldYieldGlobalShortcut\(ev\)/);
  assert.match(orbSrc, /shouldYieldGlobalShortcut\(ev\)/);
});

test('Hi0ShellRail marks receded nav inert + aria-hidden and wraps icon buttons with M3 Tooltips', async () => {
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');

  const recededHtml = renderToStaticMarkup(
    React.createElement(Hi0ShellRail, {
      visible: true,
      receded: true,
      shellStyle: DEFAULT_SHELL_STYLE,
      artifactsLibraryOpen: false,
      onToggleArtifactsLibrary: () => undefined,
      onOpenControlCenter: () => undefined,
    }),
  );

  assert.match(recededHtml, /data-receded="true"/);
  assert.match(recededHtml, /aria-hidden="true"/);
  assert.match(recededHtml, /\binert(?:="")?/);

  const railSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/Hi0ShellRail.tsx'), 'utf8');
  assert.match(railSrc, /<InertLayer[\s\S]*?as="nav"[\s\S]*?active=\{receded\}/);
  assert.match(railSrc, /<Tooltip content=\{artifactsLabel\}/);
  assert.match(railSrc, /<Tooltip content=\{appsLabel\}/);
  assert.match(railSrc, /<Tooltip content=\{settingsLabel\}/);
  assert.match(railSrc, /<LayoutGrid\b/);
  assert.doesNotMatch(railSrc, /title=\{t\('shellRail\./);
});

test('RightCompanionDrawer stays mounted after first open, applies useInertSubtree(!open), and supports slide transitions', async () => {
  const { RightCompanionDrawer } = await import('../src/managed-agent/RightCompanionDrawer');

  const closedHtml = renderToStaticMarkup(
    React.createElement(RightCompanionDrawer, {
      visible: true,
      open: false,
      configured: true,
      session: null,
      streaming: null,
      onOpenChange: () => undefined,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.match(closedHtml, /data-open="false"/);
  assert.match(closedHtml, /aria-hidden="true"/);
  assert.match(closedHtml, /\binert(?:="")?/);

  const drawerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/RightCompanionDrawer.tsx'),
    'utf8',
  );
  assert.match(drawerSrc, /<InertLayer[\s\S]*?as="aside"[\s\S]*?active=\{!open\}/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /companionDrawerOpen \|\| companionDrawerMounted/);

  const drawerCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/right-companion-drawer.css'),
    'utf8',
  );
  assert.match(drawerCss, /top:\s*16px;/);
  assert.match(drawerCss, /bottom:\s*16px;/);
  assert.match(drawerCss, /@starting-style/);
  assert.match(drawerCss, /@media \(prefers-reduced-motion: reduce\)/);
});

test('ArtifactsLibraryWindow renders OverlayDialog with role="dialog" and aria-modal="true"', async () => {
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');
  const artifacts: ArtifactSummaryItem[] = [
    {
      id: 'art_1',
      title: 'UI Audit Report',
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now(),
      latestVersion: 1,
      capabilities: ['html'],
      previewUrl: '/artifacts/art_1/',
      sessionId: 'task_1',
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts,
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );

  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /data-artifacts-library="true"/);

  const closedHtml = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: false,
      artifacts,
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );
  assert.equal(closedHtml, '');
});

test('Hi0WorkspaceStrip reserves companion sheet width on docked side, uses Columns3 icon with Tooltip, and preserves reduced motion', async () => {
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

  const tasks = [
    makeTaskDesktop('t1', 'Market Brief', 1),
    makeTaskDesktop('t2', 'UI Audit', 2),
    makeTaskDesktop('t3', 'Release Notes', 3),
    makeTaskDesktop('t4', 'Q4 Metrics', 4),
  ];

  const rightOpenHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 't2',
      companionOpen: true,
      companionDockSide: 'right',
      taskDesktops: tasks,
      externalDesktops: [],
      artifactSessionIds: new Set(['t2']),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(rightOpenHtml, /data-companion-open="true"/);
  assert.match(rightOpenHtml, /data-companion-side="right"/);
  assert.match(rightOpenHtml, /data-mission-control-trigger="true"/);

  const leftOpenHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 't2',
      companionOpen: true,
      companionDockSide: 'left',
      taskDesktops: tasks,
      externalDesktops: [],
      artifactSessionIds: new Set(['t2']),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(leftOpenHtml, /data-companion-open="true"/);
  assert.match(leftOpenHtml, /data-companion-side="left"/);

  const stripSrc = readFileSync(resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'), 'utf8');
  assert.match(stripSrc, /<Columns3\b/);
  assert.doesNotMatch(stripSrc, /\bLayoutGrid\b/);
  assert.match(stripSrc, /<Tooltip content=\{t\('workspaceStrip\.switchSpacesAria' as never\)\} side="bottom">/);

  const stripCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'), 'utf8');
  assert.match(stripCss, /\.hi0-workspace-strip-host\[data-companion-open='true'\]\[data-companion-side='right'\]/);
  assert.match(stripCss, /\.hi0-workspace-strip-host\[data-companion-open='true'\]\[data-companion-side='left'\]/);
  assert.match(stripCss, /@media \(prefers-reduced-motion: reduce\)/);
});
