import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  OverlayDragStrip,
  useWindowDrag,
  type UseWindowDragOptions,
  type WindowDragHandlers,
} from '../src/components/OverlayDragStrip';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function WindowDragProbe({
  options,
  onCapture,
}: {
  options?: UseWindowDragOptions;
  onCapture: (handlers: WindowDragHandlers) => void;
}) {
  onCapture(useWindowDrag(options));
  return null;
}

function captureHookHandlers(options?: UseWindowDragOptions): WindowDragHandlers {
  let captured: WindowDragHandlers | null = null;
  renderToStaticMarkup(
    React.createElement(WindowDragProbe, {
      options,
      onCapture: (handlers) => {
        captured = handlers;
      },
    }),
  );
  assert.ok(captured, 'useWindowDrag must return handlers');
  return captured;
}

test('OverlayDragStrip renders invisible aria-hidden strip with optional zIndex and className', () => {
  const defaultHtml = renderToStaticMarkup(React.createElement(OverlayDragStrip));
  assert.match(defaultHtml, /class="hi0-overlay-drag-strip"/);
  assert.match(defaultHtml, /aria-hidden="true"/);

  const customHtml = renderToStaticMarkup(
    React.createElement(OverlayDragStrip, { className: 'extra-strip', zIndex: 4240 }),
  );
  assert.match(customHtml, /class="hi0-overlay-drag-strip extra-strip"/);
  assert.match(customHtml, /z-index:4240/);
});

test('useWindowDrag invokes startWindowDrag on primary mouseDown and toggleWindowZoom on doubleClick', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  let dragCalls = 0;
  let zoomCalls = 0;
  (globalThis as { window?: unknown }).window = {
    hi0Native: {
      startWindowDrag: () => {
        dragCalls += 1;
      },
      toggleWindowZoom: () => {
        zoomCalls += 1;
      },
    },
  };

  try {
    const handlers = captureHookHandlers({
      excludeSelector: 'button, [role="tab"]',
      stopPropagation: true,
    });

    const nonInteractiveTarget = { closest: () => null };
    const buttonTarget = { closest: (sel: string) => (sel.includes('button') ? {} : null) };

    let stopped = 0;
    const makeEvent = (button: number, target: unknown) =>
      ({
        button,
        target,
        stopPropagation: () => {
          stopped += 1;
        },
      }) as unknown as React.MouseEvent<HTMLElement>;

    // Primary click on empty header space starts drag & stops propagation
    handlers.onMouseDown(makeEvent(0, nonInteractiveTarget));
    assert.equal(dragCalls, 1);
    assert.equal(stopped, 1);

    // Secondary click does not start drag, still stops propagation when configured
    handlers.onMouseDown(makeEvent(2, nonInteractiveTarget));
    assert.equal(dragCalls, 1);
    assert.equal(stopped, 2);

    // Click on interactive descendant is excluded
    handlers.onMouseDown(makeEvent(0, buttonTarget));
    assert.equal(dragCalls, 1);
    assert.equal(stopped, 2);

    // Double click on empty space toggles zoom
    handlers.onDoubleClick(makeEvent(0, nonInteractiveTarget));
    assert.equal(zoomCalls, 1);
    assert.equal(stopped, 3);

    // Double click on interactive descendant is excluded
    handlers.onDoubleClick(makeEvent(0, buttonTarget));
    assert.equal(zoomCalls, 1);
    assert.equal(stopped, 3);
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('console.css enables .hi0-overlay-drag-strip only on macOS/Windows shells and disables in fullscreen', () => {
  const css = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');

  assert.match(
    css,
    /\.hi0-overlay-drag-strip\s*\{[^}]*position:\s*fixed;[^}]*height:\s*36px;[^}]*pointer-events:\s*none;/s,
    '.hi0-overlay-drag-strip must default to fixed 36px height with pointer-events: none for web mode',
  );
  assert.match(
    css,
    /:root\[data-hi0-shell='macos'\]\s+\.hi0-overlay-drag-strip\s*\{[^}]*left:\s*78px;[^}]*pointer-events:\s*auto;/s,
    'macOS shell must reserve left: 78px for traffic lights and enable pointer-events',
  );
  assert.match(
    css,
    /:root\[data-hi0-shell='windows'\]\s+\.hi0-overlay-drag-strip\s*\{[^}]*right:\s*138px;[^}]*pointer-events:\s*auto;/s,
    'Windows shell must reserve right: 138px for window caption controls and enable pointer-events',
  );
  assert.match(
    css,
    /:root\[data-hi0-fullscreen='true'\]\s+\.hi0-overlay-drag-strip\s*\{[^}]*pointer-events:\s*none;/s,
    'Fullscreen mode must disable .hi0-overlay-drag-strip pointer events',
  );
});

test('Activity header wires useWindowDrag and removes inert -webkit-app-region: drag', () => {
  const actTsx = readFileSync(resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'), 'utf8');
  const actCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');

  assert.match(actTsx, /useWindowDrag\(/, 'NativeAppManager must call useWindowDrag');
  assert.match(
    actTsx,
    /<header className="hi0-act-fullscreen__header" \{\.\.\.headerDragProps\}>/,
    'Activity header must spread headerDragProps',
  );
  assert.doesNotMatch(
    actCss,
    /-webkit-app-region:\s*drag\b/,
    'hi0-activity.css must not contain inert -webkit-app-region: drag',
  );
});

test('Quick Look, Settings, Launcher, and Agent Control shield mount OverlayDragStrip with safe z-index', () => {
  const qlSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  assert.match(
    qlSrc,
    /<OverlayDragStrip\s+zIndex=\{4321\}\s*\/>/,
    'SpaceQuickLookOverlay must mount OverlayDragStrip below .hi0-ql-close (4325)',
  );
  assert.match(
    settingsSrc,
    /<Dialog[\s\S]*?createPortal\(<OverlayDragStrip\s+zIndex=\{5002\}\s*\/>,\s*document\.body\)[\s\S]*?overlayClassName="hi0-macset-backdrop"/,
    'SettingsModal must portal OverlayDragStrip to document.body above the Radix Dialog backdrop (5000) and sheet (5001)',
  );
  assert.match(
    settingsSrc,
    /onPointerDownOutside=[\s\S]*?\.hi0-overlay-drag-strip[\s\S]*?preventDefault\(\)/,
    'SettingsModal DialogContent must ignore pointerDownOutside events targeting .hi0-overlay-drag-strip',
  );
  assert.match(
    appSrc,
    /className="hi0-agent-control-shield"[\s\S]*?<OverlayDragStrip\s+zIndex=\{4240\}\s*\/>/,
    'App.tsx must mount OverlayDragStrip at zIndex 4240 inside .hi0-agent-control-shield (below Dynamic Island 4250)',
  );
  assert.match(
    appSrc,
    /className="hi0-launcher"[\s\S]*?<OverlayDragStrip\s*\/>/,
    'App.tsx must mount OverlayDragStrip inside .hi0-launcher',
  );
});
