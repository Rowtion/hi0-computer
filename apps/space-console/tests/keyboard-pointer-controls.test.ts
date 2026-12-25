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
  if (specifier.endsWith('?raw') || specifier.endsWith('?url')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico|wasm)(\\?.*)?$/i.test(url)) {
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

test('SystemContextMenu keyboard navigation skips disabled items and wraps around', async () => {
  const { getNextEnabledMenuIndex, SystemContextMenu } = await import('../src/SystemContextMenu');

  // [enabled, disabled, enabled, enabled]
  const flags = [true, false, true, true];
  assert.equal(getNextEnabledMenuIndex(flags, 0, 'ArrowDown'), 2);
  assert.equal(getNextEnabledMenuIndex(flags, 2, 'ArrowDown'), 3);
  assert.equal(getNextEnabledMenuIndex(flags, 3, 'ArrowDown'), 0);
  assert.equal(getNextEnabledMenuIndex(flags, 0, 'ArrowUp'), 3);
  assert.equal(getNextEnabledMenuIndex(flags, 2, 'ArrowUp'), 0);
  assert.equal(getNextEnabledMenuIndex(flags, 2, 'Home'), 0);
  assert.equal(getNextEnabledMenuIndex(flags, 0, 'End'), 3);
  assert.equal(getNextEnabledMenuIndex([false, false], 0, 'ArrowDown'), -1);

  const html = renderToStaticMarkup(
    React.createElement(SystemContextMenu, {
      menu: {
        x: 100,
        y: 120,
        ariaLabel: 'Desktop actions',
        items: [
          { type: 'item', id: 'a', label: 'Action A', onSelect: () => {} },
          { type: 'separator', id: 'sep' },
          { type: 'item', id: 'b', label: 'Action B', disabled: true, onSelect: () => {} },
        ],
      },
      onClose: () => {},
    }),
  );
  assert.match(html, /role="menu"/);
  assert.match(html, /aria-label="Desktop actions"/);
  assert.match(html, /role="menuitem"[^>]*tabindex="-1"/i);
  assert.match(html, /role="separator"/);
});

test('window-actions geometry helpers clamp nudges and resizes and buildWindowActionMenuItems disables geometry moves when maximized', async () => {
  const {
    WINDOW_NUDGE_STEP,
    WINDOW_RESIZE_STEP,
    computeNudgedWindowRect,
    computeResizedWindowRect,
    buildWindowActionMenuItems,
  } = await import('../src/lib/window-actions');

  const viewport = { width: 1280, height: 800 };
  const base = { x: 200, y: 120, width: 640, height: 440 };

  const nudgedRight = computeNudgedWindowRect(base, WINDOW_NUDGE_STEP, 0, viewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
  });
  assert.equal(nudgedRight.x, 200 + WINDOW_NUDGE_STEP);
  assert.equal(nudgedRight.y, 120);

  const nudgedAboveTop = computeNudgedWindowRect(base, 0, -500, viewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
  });
  assert.equal(nudgedAboveTop.y, 94);

  const resizedWider = computeResizedWindowRect(base, WINDOW_RESIZE_STEP, 0, viewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
  });
  assert.equal(resizedWider.width, 640 + WINDOW_RESIZE_STEP);

  const resizedMin = computeResizedWindowRect(base, -1000, -1000, viewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
  });
  assert.equal(resizedMin.width, 320);
  assert.equal(resizedMin.height, 220);

  const normalItems = buildWindowActionMenuItems({
    maximized: false,
    t: (k) => k,
    onSnap: () => {},
    onNudge: () => {},
    onResize: () => {},
    onToggleMaximize: () => {},
    onMinimize: () => {},
    onClose: () => {},
  });
  const normalIds = normalItems.filter((e) => e.type === 'item').map((e) => e.id);
  for (const requiredId of [
    'snap-left',
    'snap-right',
    'snap-center',
    'move-left',
    'move-right',
    'move-up',
    'move-down',
    'resize-wider',
    'resize-narrower',
    'resize-taller',
    'resize-shorter',
    'toggle-maximize',
    'minimize',
    'close',
  ]) {
    assert.ok(normalIds.includes(requiredId), `Missing window action item: ${requiredId}`);
  }
  const moveLeftNormal = normalItems.find((e) => e.type === 'item' && e.id === 'move-left');
  assert.ok(moveLeftNormal && moveLeftNormal.type === 'item' && !moveLeftNormal.disabled);

  const maxItems = buildWindowActionMenuItems({
    maximized: true,
    t: (k) => k,
    onSnap: () => {},
    onNudge: () => {},
    onResize: () => {},
    onToggleMaximize: () => {},
    onMinimize: () => {},
    onClose: () => {},
  });
  const moveLeftMax = maxItems.find((e) => e.type === 'item' && e.id === 'move-left');
  assert.ok(moveLeftMax && moveLeftMax.type === 'item' && moveLeftMax.disabled);
});

test('AgentActivityDrawer has no clickable span alert triggers', () => {
  const drawerSrc = readFileSync(
    resolve(consoleRoot, 'src/agent-island/AgentActivityDrawer.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    drawerSrc,
    /<span[^>]*className="hi0-di-alert__text"[^>]*onClick/,
    'Alert triggers must not be clickable <span> elements',
  );
});

test('ShellWindowChrome exposes a keyboard-focusable host window zoom button when Windows controls are absent', async () => {
  const { ShellWindowChrome } = await import('../src/components/ShellWindowChrome');
  const { I18nProvider } = await import('../src/i18n');

  const macHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ShellWindowChrome, { showDragStrip: true, windowsShell: false }),
    ),
  );
  assert.match(macHtml, /<button[^>]*class="[^"]*\bhi0-shell-zoom-btn\b[^"]*"/);

  const winHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ShellWindowChrome, { showDragStrip: true, windowsShell: true }),
    ),
  );
  assert.match(winHtml, /class="hi0-shell-win-controls"/);
});

test('MacScrollArea applies tabIndex={0} and optional region aria-label to OverlayScrollbars viewport', () => {
  const scrollSrc = readFileSync(
    resolve(consoleRoot, 'src/components/MacScrollArea.tsx'),
    'utf8',
  );
  assert.match(scrollSrc, /viewport\.tabIndex\s*=\s*0/);
  assert.match(scrollSrc, /viewport\.setAttribute\('role',\s*'region'\)/);
  assert.match(scrollSrc, /viewport\.setAttribute\('aria-label',\s*ariaLabel\)/);
});

test('Fullscreen exit zone reveals pill on :focus-within and App wires dock toggle and keyboard context menus', () => {
  const cssSrc = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(cssSrc, /\.hi0-fs-exit-zone:focus-within\s*\{[^}]*height:\s*54px;/s);
  assert.match(
    cssSrc,
    /\.hi0-fs-exit-zone:focus-within\s+\.hi0-fs-exit-pill\s*\{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s,
  );

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /onFocus=\{\(\)\s*=>\s*setFsBarPeek\(true\)\}/);
  assert.match(appSrc, /desktop\.fullscreen\.showDock/);
  assert.match(appSrc, /ev\.key\s*===\s*'F10'.*ev\.key\s*===\s*'ContextMenu'/);
  assert.match(appSrc, /hi0-desktop-menu-btn/);
  assert.match(appSrc, /hi0-dock__item-menu/);
});

test('PlacementMenu supports 2D arrow-key roving focus, Home/End, and semantic ARIA roles', async () => {
  const { getNextPlacementMenuIndex, PlacementMenu } = await import(
    '../src/managed-agent/PlacementMenu'
  );

  // 2-column grid with 5 items (4 corners + 1 full-width reset)
  assert.equal(getNextPlacementMenuIndex(5, 0, 'ArrowRight', 2), 1);
  assert.equal(getNextPlacementMenuIndex(5, 0, 'ArrowLeft', 2), 4);
  assert.equal(getNextPlacementMenuIndex(5, 0, 'ArrowDown', 2), 2);
  assert.equal(getNextPlacementMenuIndex(5, 2, 'ArrowDown', 2), 4);
  assert.equal(getNextPlacementMenuIndex(5, 4, 'ArrowDown', 2), 0);
  assert.equal(getNextPlacementMenuIndex(5, 4, 'ArrowUp', 2), 2);
  assert.equal(getNextPlacementMenuIndex(5, 0, 'ArrowUp', 2), 4);
  assert.equal(getNextPlacementMenuIndex(5, 2, 'Home', 2), 0);
  assert.equal(getNextPlacementMenuIndex(5, 0, 'End', 2), 4);
  assert.equal(getNextPlacementMenuIndex(0, 0, 'ArrowDown', 2), -1);

  const html = renderToStaticMarkup(
    React.createElement(PlacementMenu, {
      id: 'test-placement-menu',
      open: true,
      onOpenChange: () => {},
      ariaLabel: 'Move card',
      columns: 2,
      items: [
        { id: 'tl', label: 'Top Left', checked: true, dataSlot: 'top-left', onSelect: () => {} },
        { id: 'tr', label: 'Top Right', checked: false, dataSlot: 'top-right', onSelect: () => {} },
        { id: 'reset', label: 'Reset Position', fullWidth: true, dataAction: 'reset', onSelect: () => {} },
      ],
    }),
  );
  assert.match(html, /role="menu"/);
  assert.match(html, /aria-label="Move card"/);
  assert.match(html, /role="menuitemradio"[^>]*aria-checked="true"/);
  assert.match(html, /role="menuitemradio"[^>]*aria-checked="false"/);
  assert.match(html, /role="menuitem"[^>]*data-action="reset"/);
});

test('IntelligentUiRenderer renders keyboard-focusable semantic links for table rows with __sourceUrl', async () => {
  const { setLocale } = await import('../src/i18n');
  const { IntelligentUiRenderer } = await import('../src/managed-agent/IntelligentUiRenderer');

  await setLocale('en', { persist: false, syncStorage: false });

  const html = renderToStaticMarkup(
    React.createElement(IntelligentUiRenderer, {
      scopeKey: 'test:table-links',
      document: {
        version: 1,
        id: 'linked-table-doc',
        title: 'Sources Table',
        root: {
          type: 'table',
          columns: [
            { key: 'name', label: 'Name' },
            { key: 'score', label: 'Score', numeric: true },
          ],
          rows: [
            { name: 'WCAG 2.2', score: 100, __sourceUrl: 'https://www.w3.org/TR/WCAG22/' },
            { name: 'Plain Row', score: 50 },
          ],
        },
      },
    }),
  );

  assert.match(
    html,
    /<a[^>]*href="https:\/\/www\.w3\.org\/TR\/WCAG22\/"[^>]*class="hi0-iui__table-row-link"[^>]*aria-label="Open source for WCAG 2\.2"[^>]*>WCAG 2\.2<\/a>/,
  );
  assert.doesNotMatch(html, /aria-label="Open source for Plain Row"/);

  const rendererSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/IntelligentUiRenderer.tsx'),
    'utf8',
  );
  assert.match(rendererSrc, /onFocus=\{\(\) => handlers\.onHoverUrl\?\.\(rowSourceUrl\)\}/);
  assert.match(rendererSrc, /onBlur=\{\(\) => handlers\.onHoverUrl\?\.\(null\)\}/);
});

test('SpiritOrbDock exposes keyboard-accessible edge-anchor picker and resolves all 6 magnetic anchors', async () => {
  const { setLocale } = await import('../src/i18n');
  const {
    SPIRIT_ORB_MAGNETIC_ANCHORS,
    SpiritOrbDock,
    resolveRailForMagneticAnchor,
  } = await import('../src/managed-agent/SpiritOrbDock');

  await setLocale('en', { persist: false, syncStorage: false });

  const vp = { width: 1440, height: 900 };
  for (const anchor of SPIRIT_ORB_MAGNETIC_ANCHORS) {
    const resolved = resolveRailForMagneticAnchor(anchor, vp, { topIslandVisible: false });
    assert.equal(resolved.anchor, anchor);
    assert.ok(resolved.rail.ratio >= 0 && resolved.rail.ratio <= 1);
  }

  const orbHtml = renderToStaticMarkup(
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

  assert.doesNotMatch(
    orbHtml,
    /hi0-spirit-orb-position-trigger|hi0-spirit-orb-anchor-menu/,
    'Redundant 6-slot Spirit Orb position button and popup must be removed',
  );
  assert.doesNotMatch(orbHtml, /data-satellite="settings"/);
  assert.match(orbHtml, /data-satellite="keyboard"/);
});

test('DesktopEntryLayer exposes corner preset placement helpers and move buttons on both desktop cards', async () => {
  const { setLocale } = await import('../src/i18n');
  const {
    DEFAULT_DESKTOP_CARDS_LAYOUT,
    DesktopEntryLayer,
    computeDesktopCardPresetPosition,
    resolveDesktopCardPresetLayout,
  } = await import('../src/managed-agent/DesktopEntryLayer');

  await setLocale('en', { persist: false, syncStorage: false });

  const vp = { w: 1440, h: 900 };
  const sizes = {
    tasks: { w: 296, h: 214 },
    apps: { w: 296, h: 132 },
  };
  const topRight = computeDesktopCardPresetPosition('top-right', sizes.tasks, vp);
  assert.equal(topRight.x, 1440 - 296 - 26);
  assert.equal(topRight.y, 52);

  const bottomRight = computeDesktopCardPresetPosition('bottom-right', sizes.apps, vp);
  assert.equal(bottomRight.x, 1440 - 296 - 26);
  assert.equal(bottomRight.y, 900 - 132 - 92);

  const moved = resolveDesktopCardPresetLayout(
    DEFAULT_DESKTOP_CARDS_LAYOUT,
    'apps',
    'top-left',
    sizes,
    vp,
  );
  // Apps moved to top-left; tasks must shift without overlapping
  assert.equal(moved.apps.x, 26);
  assert.equal(moved.apps.y, 52);
  assert.ok(moved.tasks.y >= moved.apps.y + sizes.apps.h + 12);

  const html = renderToStaticMarkup(
    React.createElement(DesktopEntryLayer, {
      visible: true,
      wallpaperTone: 'dark',
      sessions: [],
      outputs: [],
      unseenOutputsCount: 0,
      apps: [],
      onOpenTaskHistory: () => undefined,
      onOpenLaunchpad: () => undefined,
    }),
  );
  assert.match(html, /class="hi0-dcard__move-btn"[^>]*data-action="move-card-position"[^>]*data-card-id="tasks"[^>]*aria-haspopup="menu"/);
  assert.match(html, /class="hi0-dcard__move-btn"[^>]*data-action="move-card-position"[^>]*data-card-id="apps"[^>]*aria-haspopup="menu"/);
});

test('window-actions computePresetWindowRect respects 320x220 minimums and buildWindowActionMenuItems includes resize presets', async () => {
  const {
    buildWindowActionMenuItems,
    computePresetWindowRect,
  } = await import('../src/lib/window-actions');

  const smallViewport = { width: 500, height: 400 };
  const base = { x: 40, y: 100, width: 420, height: 300 };
  const clampedLarge = computePresetWindowRect(base, 'large', smallViewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
    bottomInset: 80,
    sideInset: 8,
  });
  assert.ok(clampedLarge.width >= 320 && clampedLarge.width <= 484);
  assert.ok(clampedLarge.height >= 220 && clampedLarge.height <= 226);

  const wideViewport = { width: 1600, height: 1000 };
  const medium = computePresetWindowRect(base, 'medium', wideViewport, {
    minTop: 94,
    minWidth: 320,
    minHeight: 220,
    bottomInset: 80,
    sideInset: 8,
  });
  assert.equal(medium.width, 960);
  assert.equal(medium.height, 680);

  const items = buildWindowActionMenuItems({
    maximized: false,
    t: (k) => k,
    onSnap: () => {},
    onNudge: () => {},
    onResize: () => {},
    onResizePreset: () => {},
    onToggleMaximize: () => {},
    onMinimize: () => {},
    onClose: () => {},
  });
  const ids = items.filter((e) => e.type === 'item').map((e) => e.id);
  assert.ok(ids.includes('resize-preset-compact'));
  assert.ok(ids.includes('resize-preset-medium'));
  assert.ok(ids.includes('resize-preset-large'));

  const maxItems = buildWindowActionMenuItems({
    maximized: true,
    t: (k) => k,
    onSnap: () => {},
    onNudge: () => {},
    onResize: () => {},
    onResizePreset: () => {},
    onToggleMaximize: () => {},
    onMinimize: () => {},
    onClose: () => {},
  });
  const compactMax = maxItems.find((e) => e.type === 'item' && e.id === 'resize-preset-compact');
  assert.ok(compactMax && compactMax.type === 'item' && compactMax.disabled);
});
