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
import { SurfaceErrorBoundary } from '../src/components/SurfaceErrorBoundary';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function captureHookHandlers(options?: UseWindowDragOptions): WindowDragHandlers {
  let captured: WindowDragHandlers | null = null;
  function Probe() {
    captured = useWindowDrag(options);
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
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
  const qlSrc = readFileSync(resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'), 'utf8');
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');

  assert.match(
    qlSrc,
    /<OverlayDragStrip\s+zIndex=\{4321\}\s*\/>/,
    'SpaceQuickLookOverlay must mount OverlayDragStrip below .hi0-ql-close (4325)',
  );
  assert.match(
    settingsSrc,
    /<DialogContent[\s\S]*?overlayClassName="hi0-macset-backdrop"[\s\S]*?dragStripZIndex=\{4452\}/,
    'SettingsModal must delegate its OverlayDragStrip to DialogContent at z-index 4452 above the Settings backdrop (4450) and sheet (4451)',
  );
  assert.doesNotMatch(
    settingsSrc,
    /createPortal\(<OverlayDragStrip/,
    'SettingsModal must not duplicate OverlayDragStrip via a separate createPortal',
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

test('Shared DialogContent mounts OverlayDragStrip when showOverlay is true and ignores drag-strip pointerDownOutside', () => {
  const dialogSrc = readFileSync(resolve(consoleRoot, 'src/components/arc/dialog/dialog.tsx'), 'utf8');

  assert.match(
    dialogSrc,
    /import\s*\{\s*OverlayDragStrip\s*\}\s*from\s*["']\.\.\/\.\.\/OverlayDragStrip["']/,
    'DialogContent must import OverlayDragStrip',
  );
  assert.match(
    dialogSrc,
    /dragStripZIndex\s*=\s*5002/,
    'DialogContent must default dragStripZIndex to 5002 (above overlay 5000 / content 5001 and below caption controls 6200)',
  );
  const stripMatches = dialogSrc.match(/showOverlay\s*\?\s*<OverlayDragStrip\s+zIndex=\{dragStripZIndex\}\s*\/>\s*:\s*null/g) ?? [];
  assert.equal(
    stripMatches.length,
    2,
    'DialogContent must mount OverlayDragStrip inside both the bare-Radix and AnimatePresence portal branches when showOverlay is true',
  );
  assert.match(
    dialogSrc,
    /const pressOutside[\s\S]*?target\?\.closest\?\.\(["']\.hi0-overlay-drag-strip["']\)[\s\S]*?event\.preventDefault\(\)/,
    'DialogContent pressOutside must prevent outside-pointer dismissal when dragging on .hi0-overlay-drag-strip',
  );
});

test('SurfaceErrorBoundary mounts OverlayDragStrip at zIndex 6051 for overlay presentation only', () => {
  const boundarySrc = readFileSync(resolve(consoleRoot, 'src/components/SurfaceErrorBoundary.tsx'), 'utf8');
  assert.match(
    boundarySrc,
    /if\s*\(isOverlay\)[\s\S]*?<OverlayDragStrip\s+zIndex=\{6051\}\s*\/>/,
    'SurfaceErrorBoundary must mount OverlayDragStrip at zIndex 6051 inside the overlay container',
  );

  const errorState = {
    hasError: true,
    reloading: false,
    isStaleChunk: false,
    diagnosticText: 'Error: simulated crash',
    copied: false,
    retryNonce: 0,
  };

  const overlayBoundary = new SurfaceErrorBoundary({
    surfaceName: 'Overlay Surface',
    presentation: 'overlay',
    children: null,
  });
  overlayBoundary.state = errorState;
  const overlayHtml = renderToStaticMarkup(overlayBoundary.render() as React.ReactElement);
  assert.match(overlayHtml, /class="hi0-overlay-drag-strip"/);
  assert.match(overlayHtml, /z-index:6051/);

  const inlineBoundary = new SurfaceErrorBoundary({
    surfaceName: 'Inline Surface',
    presentation: 'inline',
    children: null,
  });
  inlineBoundary.state = errorState;
  const inlineHtml = renderToStaticMarkup(inlineBoundary.render() as React.ReactElement);
  assert.doesNotMatch(inlineHtml, /hi0-overlay-drag-strip/);
});

test('OverlayDragStrip stops propagation on pointerDown, mouseDown, click, and doubleClick while invoking native drag/zoom', () => {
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
    let stripEl: React.ReactElement<{
      onPointerDown: (ev: React.PointerEvent<HTMLDivElement>) => void;
      onMouseDown: (ev: React.MouseEvent<HTMLDivElement>) => void;
      onClick: (ev: React.MouseEvent<HTMLDivElement>) => void;
      onDoubleClick: (ev: React.MouseEvent<HTMLDivElement>) => void;
    }> | null = null;

    function Probe() {
      stripEl = OverlayDragStrip({ zIndex: 4226 }) as typeof stripEl;
      return stripEl;
    }

    renderToStaticMarkup(React.createElement(Probe));
    assert.ok(stripEl, 'OverlayDragStrip must return a React element');
    const props = (stripEl as React.ReactElement<{
      onPointerDown: (ev: React.PointerEvent<HTMLDivElement>) => void;
      onMouseDown: (ev: React.MouseEvent<HTMLDivElement>) => void;
      onClick: (ev: React.MouseEvent<HTMLDivElement>) => void;
      onDoubleClick: (ev: React.MouseEvent<HTMLDivElement>) => void;
    }>).props;

    let stopped = 0;
    const makeEvent = (button = 0) =>
      ({
        button,
        stopPropagation: () => {
          stopped += 1;
        },
      }) as unknown as React.MouseEvent<HTMLDivElement> & React.PointerEvent<HTMLDivElement>;

    props.onPointerDown(makeEvent());
    assert.equal(stopped, 1, 'onPointerDown must stop propagation');

    props.onMouseDown(makeEvent(0));
    assert.equal(stopped, 2, 'onMouseDown must stop propagation');
    assert.equal(dragCalls, 1, 'primary onMouseDown must invoke startWindowDrag');

    props.onClick(makeEvent(0));
    assert.equal(stopped, 3, 'onClick must stop propagation so backdrop onClick does not close overlay');

    props.onDoubleClick(makeEvent(0));
    assert.equal(stopped, 4, 'onDoubleClick must stop propagation');
    assert.equal(zoomCalls, 1, 'onDoubleClick must invoke toggleWindowZoom');
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('Artifact Workbench, Artifacts Library, and Mission Control mount OverlayDragStrip with safe z-index and top clearance', () => {
  const workbenchTsx = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const workbenchCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-shell.css'),
    'utf8',
  );
  const libraryTsx = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );
  const libraryCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  const missionTsx = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/Hi0WorkspaceStrip.tsx'),
    'utf8',
  );
  const missionCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );

  // Artifact Workbench: backdrop 4225, strip 4226 (below Shell Rail 4240)
  assert.match(
    workbenchCss,
    /\.hi0-art-workbench-backdrop\s*\{[^}]*z-index:\s*4225;/s,
    '.hi0-art-workbench-backdrop must remain at z-index 4225',
  );
  assert.match(
    workbenchTsx,
    /className="hi0-art-workbench-backdrop"[\s\S]*?<OverlayDragStrip\s+zIndex=\{4226\}\s*\/>/,
    'ArtifactWorkbenchOverlay must mount <OverlayDragStrip zIndex={4226} /> inside .hi0-art-workbench-backdrop',
  );
  assert.doesNotMatch(
    workbenchTsx,
    /startWindowDrag/,
    'ArtifactWorkbenchOverlay must rely on shared OverlayDragStrip instead of custom startWindowDrag listeners',
  );
  assert.match(
    workbenchCss,
    /:root\[data-hi0-shell='macos'\]:not\(\[data-hi0-fullscreen='true'\]\)\s*\.hi0-art-workbench-backdrop:not\(\[data-top-strip-visible="true"\]\)\s*\{[^}]*padding-top:\s*44px;/s,
    'Artifact Workbench must reserve top drag clearance on macOS windowed mode',
  );
  assert.match(
    workbenchCss,
    /:root\[data-hi0-shell='windows'\]:not\(\[data-hi0-fullscreen='true'\]\)\s*\.hi0-art-workbench-backdrop:not\(\[data-top-strip-visible="true"\]\)\s*\{[^}]*padding-top:\s*calc\(var\(--hi0-win-caption-height\)\s*\+\s*8px\);/s,
    'Artifact Workbench must reserve top drag clearance on Windows windowed mode',
  );

  // Artifacts Library: backdrop 4235, strip 4236 (below Shell Rail 4240)
  assert.match(
    libraryCss,
    /\.hi0-artlib-backdrop\s*\{[^}]*z-index:\s*4235;[^}]*padding:\s*56px\s+84px\s+96px;/s,
    '.hi0-artlib-backdrop must remain at z-index 4235 with 56px top clearance',
  );
  assert.match(
    libraryTsx,
    /className="hi0-artlib-backdrop"[\s\S]*?<OverlayDragStrip\s+zIndex=\{4236\}\s*\/>/,
    'ArtifactsLibraryWindow must mount <OverlayDragStrip zIndex={4236} /> inside .hi0-artlib-backdrop',
  );
  assert.doesNotMatch(
    libraryTsx,
    /startWindowDrag/,
    'ArtifactsLibraryWindow must rely on shared OverlayDragStrip instead of custom startWindowDrag listeners',
  );

  // Mission Control: backdrop 4575, strip 4576 (below Windows caption controls 6200)
  assert.match(
    missionCss,
    /\.hi0-mission-backdrop\s*\{[^}]*z-index:\s*4575;/s,
    '.hi0-mission-backdrop must remain at z-index 4575',
  );
  assert.match(
    missionTsx,
    /className="hi0-mission-backdrop"[\s\S]*?<OverlayDragStrip\s+zIndex=\{4576\}\s*\/>/,
    'Hi0WorkspaceStrip must mount <OverlayDragStrip zIndex={4576} /> inside .hi0-mission-backdrop',
  );
  assert.doesNotMatch(
    missionTsx,
    /startWindowDrag/,
    'Hi0WorkspaceStrip must rely on shared OverlayDragStrip instead of custom startWindowDrag listeners',
  );
  assert.match(
    missionCss,
    /:root\[data-hi0-shell='macos'\]:not\(\[data-hi0-fullscreen='true'\]\)\s+\.hi0-mission-band\s*\{[^}]*padding-top:\s*44px;/s,
    '.hi0-mission-band must reserve top drag clearance on macOS windowed mode',
  );
  assert.match(
    missionCss,
    /:root\[data-hi0-shell='windows'\]:not\(\[data-hi0-fullscreen='true'\]\)\s+\.hi0-mission-band\s*\{[^}]*padding-top:\s*calc\(var\(--hi0-win-caption-height\)\s*\+\s*8px\);/s,
    '.hi0-mission-band must reserve top drag clearance on Windows windowed mode',
  );
});
