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

interface FakeDomElement {
  tagName: string;
  id: string;
  role: string;
  hidden: boolean;
  inert: boolean;
  isConnected: boolean;
  style: Record<string, string>;
  parentElement: FakeDomElement | null;
  children: FakeDomElement[];
  attributes: Map<string, string>;
  ownerDocument: FakeDomDocument;
  focusedCount: number;
  blurredCount: number;
  contains: (node: unknown) => boolean;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  hasAttribute: (name: string) => boolean;
  matches: (selector: string) => boolean;
  closest: (selector: string) => FakeDomElement | null;
  focus: () => void;
  blur: () => void;
}

interface FakeDomDocument {
  activeElement: FakeDomElement | null;
  elements: FakeDomElement[];
  getElementById: (id: string) => FakeDomElement | null;
  querySelectorAll: (selector: string) => FakeDomElement[];
}

function createFakeDom() {
  const events: string[] = [];
  const doc: FakeDomDocument = {
    activeElement: null,
    elements: [],
    getElementById(id: string) {
      return this.elements.find((el) => el.id === id) ?? null;
    },
    querySelectorAll(selector: string) {
      return this.elements.filter((el) => el.matches(selector));
    },
  };

  function makeEl(
    tagName: string,
    opts?: { id?: string; role?: string; parent?: FakeDomElement | null; tabIndex?: string },
  ): FakeDomElement {
    const attrs = new Map<string, string>();
    if (opts?.role) attrs.set('role', opts.role);
    if (opts?.tabIndex !== undefined) attrs.set('tabindex', opts.tabIndex);

    const el: FakeDomElement = {
      tagName: tagName.toUpperCase(),
      id: opts?.id ?? '',
      role: opts?.role ?? '',
      hidden: false,
      inert: false,
      isConnected: true,
      style: {},
      parentElement: opts?.parent ?? null,
      children: [],
      attributes: attrs,
      ownerDocument: doc,
      focusedCount: 0,
      blurredCount: 0,
      contains(node: unknown) {
        if (node === el) return true;
        return el.children.some((child) => child.contains(node));
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, value);
        if (name === 'inert') {
          el.inert = true;
          events.push(`setAttribute:inert:${el.id || el.tagName}`);
        }
      },
      removeAttribute(name: string) {
        attrs.delete(name);
        if (name === 'inert') {
          el.inert = false;
        }
      },
      hasAttribute(name: string) {
        return attrs.has(name);
      },
      matches(selector: string) {
        return selector
          .split(',')
          .map((part) => part.trim())
          .some((part) => {
            if (part === '[inert]') return el.inert || attrs.has('inert');
            if (part === '[aria-hidden="true"]') return attrs.get('aria-hidden') === 'true';
            if (part === '[tabindex]') return attrs.has('tabindex');
            if (part.startsWith('[role="') && part.endsWith('"]')) {
              return attrs.get('role') === part.slice(7, -2);
            }
            return part.toUpperCase() === el.tagName;
          });
      },
      closest(selector: string) {
        let cur: FakeDomElement | null = el;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      focus() {
        el.focusedCount += 1;
        doc.activeElement = el;
        events.push(`focus:${el.id || el.tagName}`);
      },
      blur() {
        el.blurredCount += 1;
        if (doc.activeElement === el) {
          doc.activeElement = null;
        }
        events.push(`blur:${el.id || el.tagName}`);
      },
    };

    if (opts?.parent) {
      opts.parent.children.push(el);
    }
    doc.elements.push(el);
    return el;
  }

  return { doc, makeEl, events };
}

test('InertLayer exports from src/ui and reflects inert and aria-hidden attributes accurately in SSR', async () => {
  const ui = await import('../src/ui');
  assert.equal(typeof ui.InertLayer, 'object');
  assert.equal(typeof ui.useInertSubtree, 'function');

  const activeHtml = renderToStaticMarkup(
    React.createElement(
      ui.InertLayer,
      {
        as: 'nav',
        active: true,
        className: 'hi0-test-layer',
        'aria-label': 'Receded nav',
      },
      React.createElement('button', { type: 'button' }, 'Hidden button'),
    ),
  );
  assert.match(activeHtml, /^<nav\b/);
  assert.match(activeHtml, /class="hi0-test-layer"/);
  assert.match(activeHtml, /\binert=""/);
  assert.match(activeHtml, /aria-hidden="true"/);

  const inactiveHtml = renderToStaticMarkup(
    React.createElement(
      ui.InertLayer,
      {
        as: 'nav',
        active: false,
        className: 'hi0-test-layer',
        'aria-label': 'Active nav',
      },
      React.createElement('button', { type: 'button' }, 'Visible button'),
    ),
  );
  assert.match(inactiveHtml, /^<nav\b/);
  assert.doesNotMatch(inactiveHtml, /\binert\b/);
  assert.doesNotMatch(inactiveHtml, /aria-hidden="true"/);
});

test('syncInertSubtree reflects inert/aria-hidden and ejects trapped focus to fallback or workspace landmark before setting inert', async () => {
  const { syncInertSubtree } = await import('../src/ui/a11y-primitives');

  // 1. Focus ejected to caller-provided fallback BEFORE inert is applied
  {
    const { doc, makeEl, events } = createFakeDom();
    const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
    const containerEl = makeEl('div', { id: 'inert-host', parent: mainEl });
    const childBtn = makeEl('button', { id: 'trapped-btn', parent: containerEl });
    const fallbackBtn = makeEl('button', { id: 'activate-cover', parent: mainEl });

    childBtn.focus();
    events.length = 0;

    syncInertSubtree(
      containerEl as unknown as HTMLElement,
      true,
      fallbackBtn as unknown as HTMLElement,
    );

    assert.equal(containerEl.inert, true);
    assert.equal(containerEl.hasAttribute('inert'), true);
    assert.equal(containerEl.getAttribute('aria-hidden'), 'true');
    assert.equal(doc.activeElement, fallbackBtn);
    assert.deepEqual(events, ['focus:activate-cover', 'setAttribute:inert:inert-host']);

    // Clearing active removes inert and aria-hidden
    syncInertSubtree(
      containerEl as unknown as HTMLElement,
      false,
      fallbackBtn as unknown as HTMLElement,
    );
    assert.equal(containerEl.inert, false);
    assert.equal(containerEl.hasAttribute('inert'), false);
    assert.equal(containerEl.getAttribute('aria-hidden'), null);
  }

  // 2. Without fallback, ejects focus to nearest visible workspace landmark (#hi0-main-content / ancestor main)
  {
    const { doc, makeEl } = createFakeDom();
    const mainEl = makeEl('main', { id: 'hi0-main-content' });
    const containerEl = makeEl('nav', { id: 'desktop-cards', parent: mainEl });
    const cardBtn = makeEl('button', { id: 'desktop-card-btn', parent: containerEl });

    cardBtn.focus();
    syncInertSubtree(containerEl as unknown as HTMLElement, true);

    assert.equal(doc.activeElement, mainEl);
    assert.equal(mainEl.getAttribute('tabindex'), '-1');
    assert.equal(containerEl.inert, true);
    assert.equal(containerEl.getAttribute('aria-hidden'), 'true');
  }

  // 3. Leaves external focus untouched when activeElement is outside the inert subtree
  {
    const { doc, makeEl } = createFakeDom();
    const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
    const containerEl = makeEl('div', { id: 'inert-host', parent: mainEl });
    const outsideBtn = makeEl('button', { id: 'outside-btn', parent: mainEl });

    outsideBtn.focus();
    syncInertSubtree(containerEl as unknown as HTMLElement, true);

    assert.equal(doc.activeElement, outsideBtn);
    assert.equal(outsideBtn.focusedCount, 1);
    assert.equal(containerEl.inert, true);
  }
});

test('DesktopWidgetLayer applies InertLayer attributes when receded', async () => {
  const { DesktopWidgetLayer } = await import('../src/managed-agent/DesktopWidgetLayer');

  const widgetProps = {
    widgets: [
      {
        id: 'w_html',
        kind: 'custom-html' as const,
        slot: 'top-left' as const,
        tone: 'dark' as const,
        title: 'Custom',
        html: '<button>Inside iframe</button>',
        updatedAt: 1,
      },
    ],
    waylandReady: true,
    openWindowCount: 1,
    outputsCount: 0,
    onRemoveWidget: () => undefined,
    onLaunchBrowser: () => undefined,
    onLaunchTerminal: () => undefined,
    onOpenOutputs: () => undefined,
    onOpenWallpapers: () => undefined,
    onOpenSettings: () => undefined,
    onOpenAllApps: () => undefined,
    onLaunchAppById: () => undefined,
    onOpenUrl: () => undefined,
  };

  const recededWidgetHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, { ...widgetProps, receded: true }),
  );
  assert.match(
    recededWidgetHtml,
    /<div\b[^>]*class="hi0-dwidget-layer"[^>]*data-receded="true"[^>]*inert=""[^>]*aria-hidden="true"/,
  );

  const activeWidgetHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, { ...widgetProps, receded: false }),
  );
  assert.match(activeWidgetHtml, /<div\b[^>]*class="hi0-dwidget-layer"/);
  assert.doesNotMatch(activeWidgetHtml, /<div\b[^>]*class="hi0-dwidget-layer"[^>]*\binert\b/);
});

test('SpatialDeliverableCard marks covered iframe and document subtrees inert while keeping cover button focusable', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpatialDeliverableCard } = await import('../src/components/SpatialDeliverableCard');
  const { upsertSpatialDeliverableFromLiveOutput } = await import(
    '../src/managed-agent/spatial-deliverable-store'
  );

  const htmlItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'inert_test_html',
    kind: 'html',
    title: 'Interactive App',
    html: '<button>Inner</button>',
    status: 'completed',
    final: true,
  });
  assert.ok(htmlItem);

  const htmlTileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: htmlItem,
        mode: 'tile',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(
    htmlTileMarkup,
    /<div class="hi0-spatial-deliverable__app-inert" inert="" aria-hidden="true"><iframe\b/,
  );
  assert.match(htmlTileMarkup, /class="hi0-spatial-deliverable__tile-focus-cover"/);
  assert.doesNotMatch(
    htmlTileMarkup,
    /hi0-spatial-deliverable__tile-focus-cover"[^>]*\binert\b/,
  );

  const htmlFocusedMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: htmlItem,
        mode: 'focused',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(htmlFocusedMarkup, /<div class="hi0-spatial-deliverable__app-inert"><iframe\b/);
  assert.doesNotMatch(htmlFocusedMarkup, /hi0-spatial-deliverable__app-inert"[^>]*\binert\b/);

  const docItem = upsertSpatialDeliverableFromLiveOutput({
    outputId: 'inert_test_doc',
    kind: 'hi0-ui',
    title: 'Research Brief',
    text: `\`\`\`hi0-ui\n${JSON.stringify({
      version: 1,
      id: 'inert-doc',
      title: 'Research Brief',
      root: {
        type: 'stack',
        children: [{ type: 'text', text: 'Summary text' }],
      },
    })}\n\`\`\``,
    status: 'completed',
    final: true,
  });
  assert.ok(docItem);

  const docTileMarkup = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialDeliverableCard, {
        deliverable: docItem,
        mode: 'tile',
        onToggleFocus: () => undefined,
        onDismiss: () => undefined,
      }),
    ),
  );
  assert.match(
    docTileMarkup,
    /<div class="hi0-spatial-deliverable__scroll" inert="" aria-hidden="true">/,
  );
  assert.match(docTileMarkup, /class="hi0-spatial-deliverable__tile-focus-cover"/);
});

test('SpatialTaskWindowCard marks body content inert when unfocused while keeping activation cover button outside', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpatialTaskWindowCard } = await import('../src/components/SpatialTaskWindowCard');

  const baseProps = {
    task: {
      runId: 'run_1',
      title: 'Analyze Dataset',
      running: false,
      statusSummary: 'Done',
      startedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_010_000,
      controlState: 'HUMAN_TAKEOVER' as const,
      entries: [],
      liveHierarchies: [],
      recentOutputs: [
        {
          path: 'out/report.md',
          name: 'report.md',
          area: 'out' as const,
          size: 1024,
          mtimeMs: 1_700_000_005_000,
          isDirectory: false,
        },
      ],
      onOpenOutput: () => undefined,
      onStop: () => undefined,
      onMinimize: () => undefined,
      onClose: () => undefined,
    },
    placement: {
      tabId: '__hi0_task__:active',
      index: 0,
      row: 0,
      col: 0,
      x: 0,
      y: 0,
      width: 640,
      height: 480,
      headerHeight: 40,
      bodyY: 40,
      bodyWidth: 640,
      bodyHeight: 440,
    },
    onFocusCard: () => undefined,
  };

  const unfocusedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, { ...baseProps, stripFocused: false }),
    ),
  );
  assert.match(
    unfocusedHtml,
    /<div class="hi0-spatial-task-window__content" inert="" aria-hidden="true">/,
  );
  assert.match(
    unfocusedHtml,
    /<\/div><button type="button" class="hi0-wayland-spatial-card__activate"/,
  );

  const focusedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, { ...baseProps, stripFocused: true }),
    ),
  );
  assert.match(focusedHtml, /<div class="hi0-spatial-task-window__content">/);
  assert.doesNotMatch(focusedHtml, /hi0-spatial-task-window__content"[^>]*\binert\b/);
  assert.doesNotMatch(focusedHtml, /hi0-wayland-spatial-card__activate/);
});

test('SpiritOrbDock wraps unrevealed satellite triggers in InertLayer and reveals them on focus-within in CSS', async () => {
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const unrevealedOrbHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      liveVoiceActive: true,
      liveVoiceStatus: 'listening',
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
      onOpenSystemSettings: () => undefined,
    }),
  );

  assert.match(unrevealedOrbHtml, /<button type="button" class="hi0-spirit-orb-btn"/);
  assert.match(
    unrevealedOrbHtml,
    /<div class="hi0-spirit-orb-satellites" inert="" aria-hidden="true">/,
  );
  assert.match(unrevealedOrbHtml, /class="hi0-spirit-orb-kbd-trigger"/);
  assert.doesNotMatch(unrevealedOrbHtml, /class="hi0-spirit-orb-settings-trigger"/);

  const restingConfiguredHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
      onOpenSystemSettings: () => undefined,
    }),
  );
  assert.match(
    restingConfiguredHtml,
    /<div class="hi0-spirit-orb-satellites" inert="" aria-hidden="true">/,
    'Hover-only satellites stay inert while hidden at rest until orb hover or focus reveals them',
  );

  const stageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  assert.match(stageCss, /\.hi0-spirit-orb-cluster:focus-within\s+\.hi0-spirit-orb-kbd-trigger/);
  assert.match(stageCss, /\.hi0-spirit-orb-kbd-trigger:focus-visible/);
});

test('Hi0ShellRail applies InertLayer attributes when receded, disables surface pointer-events in CSS, and ejects trapped focus', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');
  const { syncInertSubtree } = await import('../src/ui/a11y-primitives');

  const railProps = {
    visible: true,
    artifactsLibraryOpen: false,
    onToggleArtifactsLibrary: () => undefined,
    onToggleLaunchpad: () => undefined,
    onOpenControlCenter: () => undefined,
  };

  const recededRailHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ShellRail, { ...railProps, receded: true }),
    ),
  );
  assert.match(
    recededRailHtml,
    /<nav\b[^>]*class="hi0-m3-rail"[^>]*data-receded="true"[^>]*inert=""[^>]*aria-hidden="true"/,
  );

  const activeRailHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ShellRail, { ...railProps, receded: false }),
    ),
  );
  assert.match(activeRailHtml, /<nav\b[^>]*class="hi0-m3-rail"/);
  assert.doesNotMatch(activeRailHtml, /<nav\b[^>]*class="hi0-m3-rail"[^>]*\binert\b/);
  assert.doesNotMatch(activeRailHtml, /<nav\b[^>]*class="hi0-m3-rail"[^>]*aria-hidden="true"/);

  const railCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-shell-rail.css'),
    'utf8',
  );
  assert.match(
    railCss,
    /\.hi0-m3-rail\[data-receded='true'\]\s+\.hi0-m3-rail__surface\s*\{[^}]*pointer-events:\s*none;/,
  );

  // DOM focus ejection: receding rail ejects focus from rail button to #hi0-main-content before setting inert
  const { doc, makeEl, events } = createFakeDom();
  const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
  const navEl = makeEl('nav', { id: 'hi0-shell-rail', parent: mainEl });
  const destBtn = makeEl('button', { id: 'rail-dest-btn', parent: navEl });

  destBtn.focus();
  events.length = 0;

  syncInertSubtree(navEl as unknown as HTMLElement, true);
  assert.equal(navEl.inert, true);
  assert.equal(navEl.getAttribute('aria-hidden'), 'true');
  assert.equal(doc.activeElement, mainEl);
  assert.deepEqual(events, ['focus:hi0-main-content', 'setAttribute:inert:hi0-shell-rail']);

  syncInertSubtree(navEl as unknown as HTMLElement, false);
  assert.equal(navEl.inert, false);
  assert.equal(navEl.hasAttribute('inert'), false);
  assert.equal(navEl.getAttribute('aria-hidden'), null);
});

test('DesktopWindowsCard applies InertLayer attributes when receded and ejects trapped focus', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DesktopWindowsCard } = await import('../src/components/DesktopWindowsCard');
  const { syncInertSubtree } = await import('../src/ui/a11y-primitives');

  const cardProps = {
    visible: true,
    items: [
      {
        id: 'win_1',
        kind: 'browser-tab' as const,
        title: 'Docs Tab',
        url: 'https://example.com/docs',
        appId: 'browser',
      },
      {
        id: 'win_2',
        kind: 'deliverable' as const,
        title: 'Summary Report',
        appId: 'deliverable',
      },
    ],
    onRestoreItem: () => undefined,
    onCloseItem: () => undefined,
  };

  const recededCardHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopWindowsCard, { ...cardProps, receded: true }),
    ),
  );
  assert.match(
    recededCardHtml,
    /<aside\b[^>]*class="hi0-desktop-windows-card"[^>]*data-receded="true"[^>]*inert=""[^>]*aria-hidden="true"/,
  );

  const activeCardHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopWindowsCard, { ...cardProps, receded: false }),
    ),
  );
  assert.match(activeCardHtml, /<aside\b[^>]*class="hi0-desktop-windows-card"/);
  assert.doesNotMatch(
    activeCardHtml,
    /<aside\b[^>]*class="hi0-desktop-windows-card"[^>]*\binert\b/,
  );
  assert.doesNotMatch(
    activeCardHtml,
    /<aside\b[^>]*class="hi0-desktop-windows-card"[^>]*aria-hidden="true"/,
  );

  // DOM focus ejection: receding card ejects focus from restore/close button before setting inert
  const { doc, makeEl, events } = createFakeDom();
  const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
  const asideEl = makeEl('aside', { id: 'desktop-windows-card', parent: mainEl });
  const restoreBtn = makeEl('button', { id: 'restore-window-btn', parent: asideEl });

  restoreBtn.focus();
  events.length = 0;

  syncInertSubtree(asideEl as unknown as HTMLElement, true);
  assert.equal(asideEl.inert, true);
  assert.equal(asideEl.getAttribute('aria-hidden'), 'true');
  assert.equal(doc.activeElement, mainEl);
  assert.deepEqual(events, ['focus:hi0-main-content', 'setAttribute:inert:desktop-windows-card']);

  syncInertSubtree(asideEl as unknown as HTMLElement, false);
  assert.equal(asideEl.inert, false);
  assert.equal(asideEl.hasAttribute('inert'), false);
  assert.equal(asideEl.getAttribute('aria-hidden'), null);

  // Verify App.tsx wires companionDrawerOpen into DesktopWindowsCard receded and exposes safe-zone attributes
  const appSource = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSource,
    /className="hi0-desktop-root"[\s\S]{0,400}data-shell-layout=\{desktopCustom\.shellStyle\.layout\}[\s\S]{0,200}data-parked-windows=/,
  );
  assert.match(
    appSource,
    /<DesktopWindowsCard[\s\S]{0,260}receded=\{[\s\S]{0,120}companionDrawerOpen\s*\|\|/,
  );
});

test('RightCompanionDrawer applies InertLayer attributes when closed and ejects trapped focus to handle or workspace landmark', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { RightCompanionDrawer } = await import('../src/managed-agent/RightCompanionDrawer');
  const { syncInertSubtree } = await import('../src/ui/a11y-primitives');

  const drawerProps = {
    visible: true,
    configured: true,
    session: null,
    streaming: null,
    onOpenChange: () => undefined,
    onSendPrompt: () => undefined,
    onCancel: () => undefined,
    onAnswerQuestion: () => undefined,
  };

  const closedDrawerHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(RightCompanionDrawer, { ...drawerProps, open: false }),
    ),
  );
  assert.match(closedDrawerHtml, /<button\b[^>]*class="hi0-companion-handle"/);
  assert.doesNotMatch(closedDrawerHtml, /class="hi0-companion-handle"[^>]*\binert\b/);
  assert.match(
    closedDrawerHtml,
    /<aside\b[^>]*class="hi0-companion-sheet"[^>]*data-open="false"[^>]*inert=""[^>]*aria-hidden="true"/,
  );
  assert.match(closedDrawerHtml, /class="hi0-companion-sheet__close"/);

  const openDrawerHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(RightCompanionDrawer, { ...drawerProps, open: true }),
    ),
  );
  assert.match(
    openDrawerHtml,
    /<aside\b[^>]*class="hi0-companion-sheet"[^>]*data-open="true"/,
  );
  assert.doesNotMatch(openDrawerHtml, /<aside\b[^>]*class="hi0-companion-sheet"[^>]*\binert\b/);
  assert.doesNotMatch(
    openDrawerHtml,
    /<aside\b[^>]*class="hi0-companion-sheet"[^>]*aria-hidden="true"/,
  );

  // DOM focus ejection with internal handle fallback
  {
    const { doc, makeEl, events } = createFakeDom();
    const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
    const handleBtn = makeEl('button', { id: 'companion-handle', parent: mainEl });
    const sheetEl = makeEl('aside', { id: 'companion-sheet', parent: mainEl });
    const closeBtn = makeEl('button', { id: 'companion-close', parent: sheetEl });

    closeBtn.focus();
    events.length = 0;

    syncInertSubtree(
      sheetEl as unknown as HTMLElement,
      true,
      handleBtn as unknown as HTMLElement,
    );
    assert.equal(sheetEl.inert, true);
    assert.equal(sheetEl.getAttribute('aria-hidden'), 'true');
    assert.equal(doc.activeElement, handleBtn);
    assert.deepEqual(events, ['focus:companion-handle', 'setAttribute:inert:companion-sheet']);
  }

  // DOM focus ejection without internal handle (hideHandle=true falls back to #hi0-main-content)
  {
    const { doc, makeEl, events } = createFakeDom();
    const mainEl = makeEl('main', { id: 'hi0-main-content', tabIndex: '-1' });
    const sheetEl = makeEl('aside', { id: 'companion-sheet', parent: mainEl });
    const closeBtn = makeEl('button', { id: 'companion-close', parent: sheetEl });

    closeBtn.focus();
    events.length = 0;

    syncInertSubtree(sheetEl as unknown as HTMLElement, true);
    assert.equal(sheetEl.inert, true);
    assert.equal(sheetEl.getAttribute('aria-hidden'), 'true');
    assert.equal(doc.activeElement, mainEl);
    assert.deepEqual(events, ['focus:hi0-main-content', 'setAttribute:inert:companion-sheet']);
  }
});

test('Hi0WorkspaceStrip applies InertLayer attributes when receded and clears them when active', async () => {
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');
  const taskDesktops = [
    {
      id: 'task_inert_1',
      agentId: 'default',
      title: 'Workspace Task',
      status: 'running' as const,
      provider: 'gemini' as const,
      model: 'gemini-3-pro',
      createdAt: 1_766_000_000_000,
      updatedAt: 1_766_000_001_000,
      sessionKind: 'task' as const,
      desktopSlot: 1,
    },
  ];

  const recededHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      receded: true,
      activeDesktopId: 'task_inert_1',
      taskDesktops,
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(
    recededHtml,
    /<div\b[^>]*class="hi0-workspace-strip-host"[^>]*data-receded="true"[^>]*inert=""[^>]*aria-hidden="true"/,
  );

  const activeHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      receded: false,
      activeDesktopId: 'task_inert_1',
      taskDesktops,
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(activeHtml, /<div\b[^>]*class="hi0-workspace-strip-host"/);
  assert.doesNotMatch(activeHtml, /<div\b[^>]*class="hi0-workspace-strip-host"[^>]*\binert\b/);
  assert.doesNotMatch(activeHtml, /<div\b[^>]*class="hi0-workspace-strip-host"[^>]*aria-hidden="true"/);
});
