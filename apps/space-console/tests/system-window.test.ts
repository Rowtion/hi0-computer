import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RafScheduler } from '../src/window-layout';
import {
  findChromiumBinary,
  launchHeadlessChromium,
  startIsolatedViteServer,
} from './chromium-harness';

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('SystemWindow geometry clears Dynamic Island, Shell Rail, Spirit Orb, and Companion Drawer', async () => {
  const {
    computeSystemWindowWorkArea,
    computeInitialSystemWindowRect,
    clampSystemWindowRect,
  } = await import('../src/components/SystemWindow');

  // 1. Default 1440x900 desktop work area clears top Dynamic Island (>=68px), left rail (>=76px), bottom orb (>=92px)
  const work = computeSystemWindowWorkArea({ viewportWidth: 1440, viewportHeight: 900 });
  assert.equal(work.x, 76);
  assert.equal(work.y, 68);
  assert.equal(work.width, 1440 - 76 - 20);
  assert.equal(work.height, 900 - 68 - 92);

  // 1b. Windows desktop shell adds 36px native caption clearance above Dynamic Island
  const winWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    windowsShell: true,
  });
  assert.equal(winWork.y, 104);
  assert.equal(winWork.height, 900 - 104 - 92);

  // 2. Right Companion Drawer shrinks usable width on the right
  const rightCompanionWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    companionOpen: true,
    companionSide: 'right',
  });
  assert.equal(rightCompanionWork.x, 76);
  assert.equal(rightCompanionWork.width, 1440 - 76 - 432);

  // 3. Left Companion Drawer shifts work area start to the right of the drawer
  const leftCompanionWork = computeSystemWindowWorkArea({
    viewportWidth: 1440,
    viewportHeight: 900,
    companionOpen: true,
    companionSide: 'left',
  });
  assert.equal(leftCompanionWork.x, 432);
  assert.equal(leftCompanionWork.width, 1440 - 432 - 20);

  // 4. Initial rect centers inside work area and staggers cleanly across cascadeIndex values
  const win0 = computeInitialSystemWindowRect({
    defaultWidth: 1080,
    defaultHeight: 690,
    minWidth: 680,
    minHeight: 460,
    cascadeIndex: 0,
    workArea: work,
  });
  const win1 = computeInitialSystemWindowRect({
    defaultWidth: 700,
    defaultHeight: 620,
    minWidth: 520,
    minHeight: 440,
    cascadeIndex: 1,
    workArea: work,
  });
  assert.ok(win0.y >= work.y, 'Window top must clear top Dynamic Island');
  assert.ok(win0.y + win0.height <= work.y + work.height, 'Window bottom must clear Spirit Orb');
  assert.ok(win1.x > win0.x || win1.y > win0.y, 'Cascaded windows stagger cleanly');

  // 4b. Cascaded tall windows on 1280x800 stay strictly above Spirit Orb (bottom <= work.y + work.height)
  const laptopWork = computeSystemWindowWorkArea({ viewportWidth: 1280, viewportHeight: 800 });
  const win2 = computeInitialSystemWindowRect({
    defaultWidth: 1020,
    defaultHeight: 660,
    minWidth: 620,
    minHeight: 420,
    cascadeIndex: 2,
    workArea: laptopWork,
  });
  assert.ok(
    win2.y + win2.height <= laptopWork.y + laptopWork.height,
    `Cascaded window bottom (${win2.y + win2.height}) must clear Spirit Orb (${laptopWork.y + laptopWork.height})`,
  );

  // 5. Clamping keeps dragged/resized windows clear of Left Shell Rail & Top Dynamic Island
  const clamped = clampSystemWindowRect(
    { x: -2000, y: -500, width: 120, height: 100 },
    work,
    520,
    380,
  );
  assert.equal(clamped.width, 520);
  assert.equal(clamped.height, 380);
  assert.equal(clamped.x, work.x, 'Dragging left must stop cleanly clear of Left Shell Rail');
  assert.equal(clamped.y, work.y, 'Dragging up must stop cleanly below Dynamic Island');
});

test('All five first-party system apps render as draggable, resizable desktop SystemWindows without fullscreen takeovers', () => {
  for (const rel of [
    'src/native-apps/NativeAppManager.tsx',
    'src/settings/SettingsModal.tsx',
    'src/artifacts/ArtifactsLibraryWindow.tsx',
    'src/artifacts/ArtifactWorkbenchOverlay.tsx',
    'src/components/SpaceQuickLookOverlay.tsx',
  ]) {
    const src = readFileSync(resolve(consoleRoot, rel), 'utf8');
    assert.match(src, /<SystemWindow\b/, `${rel} must render inside shared SystemWindow`);
  }

  const activityCss = readFileSync(resolve(consoleRoot, 'src/native-apps/hi0-activity.css'), 'utf8');
  assert.doesNotMatch(activityCss, /\.hi0-act-fullscreen\s*\{/, 'Activity must not render a fullscreen inset:0 takeover');

  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');
  assert.doesNotMatch(settingsCss, /\.hi0-macset-backdrop\s*\{/, 'Settings must not render a blocking fullscreen scrim backdrop');

  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  assert.doesNotMatch(artLibCss, /\.hi0-artlib-backdrop\s*\{/, 'Artifacts Library must not render a static fullscreen backdrop');

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /id:\s*'__hi0_activity__'/);
  assert.match(appSrc, /id:\s*'__hi0_artifacts__'/);
  assert.match(appSrc, /id:\s*'__hi0_settings__'/);
});

test('ESCAPE_PASS_THROUGH lets non-topmost SystemWindows yield Escape to the topmost open SystemWindow', async () => {
  const { createEscapeStack, ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH } = await import(
    '../src/lib/escape-stack'
  );
  const target = new EventTarget();
  const stack = createEscapeStack(target);
  const closed: string[] = [];
  let quickLookOpen = true;

  const unsubSettings = stack.register(ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (quickLookOpen) return ESCAPE_PASS_THROUGH;
    closed.push('settings');
    unsubSettings();
    return true;
  });
  const unsubQuickLook = stack.register(ESCAPE_LAYER_PRIORITY.QUICK_LOOK, () => {
    quickLookOpen = false;
    closed.push('quick-look');
    unsubQuickLook();
    return true;
  });

  const makeEsc = () => {
    const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
    Object.defineProperty(ev, 'key', { value: 'Escape' });
    return ev;
  };

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look']);

  target.dispatchEvent(makeEsc());
  assert.deepEqual(closed, ['quick-look', 'settings']);
});

test('SystemWindow declares hi0-syswin container, live width context, pinned controls, and compact overflow menu', () => {
  const syswinTsx = readFileSync(resolve(consoleRoot, 'src/components/SystemWindow.tsx'), 'utf8');
  const syswinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');

  assert.match(syswinCss, /\.hi0-syswin\s*\{[^}]*container-type:\s*inline-size;/);
  assert.match(syswinCss, /\.hi0-syswin\s*\{[^}]*container-name:\s*hi0-syswin;/);
  assert.match(syswinCss, /\.hi0-syswin__right\s*\{[^}]*min-width:\s*0;/);
  assert.match(syswinCss, /\.hi0-syswin__actions\s*\{[^}]*min-width:\s*0;/);
  assert.match(syswinCss, /\.hi0-syswin__controls\s*\{[^}]*flex-shrink:\s*0;/);
  assert.match(syswinCss, /@container\s+hi0-syswin\s*\(max-width:\s*560px\)/);

  assert.match(syswinTsx, /export\s+function\s+useSystemWindowWidth\b/);
  assert.match(syswinTsx, /SystemWindowWidthContext\.Provider\s+value=\{displayRect\.width\}/);
  assert.match(syswinTsx, /const\s+COMPACT_HEADER_BREAKPOINT\s*=\s*560;/);
  assert.match(syswinTsx, /data-syswin-overflow="true"/);
});

test('All five system apps adapt to container dimensions instead of viewport media queries or vh caps', () => {
  const workbenchTsx = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  const artifactShellCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-shell.css'),
    'utf8',
  );
  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  const settingsCss = readFileSync(
    resolve(consoleRoot, 'src/settings/settings-macos.css'),
    'utf8',
  );
  const activityCss = readFileSync(
    resolve(consoleRoot, 'src/native-apps/hi0-activity.css'),
    'utf8',
  );
  const nativeAppMgrTsx = readFileSync(
    resolve(consoleRoot, 'src/native-apps/NativeAppManager.tsx'),
    'utf8',
  );
  const quickLookCss = readFileSync(
    resolve(consoleRoot, 'src/components/space-quick-look.css'),
    'utf8',
  );

  // Artifact Workbench drives toolbar compact mode from useSystemWindowWidth() and relaxes title-edit min-width
  assert.match(workbenchTsx, /useSystemWindowWidth\(\)/);
  assert.doesNotMatch(workbenchTsx, /compact=\{isCompactLayout\}/);
  assert.match(
    artifactShellCss,
    /@container\s+hi0-syswin\s*\(max-width:\s*560px\)\s*\{[\s\S]*?\.hi0-art-workbench-bar__title-edit/,
  );

  // Artifacts Library shrinks search fluidly and scrolls subbar tabs horizontally
  assert.match(artLibCss, /\.hi0-artlib-search\s*\{[^}]*min-width:\s*0;/);
  assert.match(artLibCss, /\.hi0-artlib-tabs\s*\{[^}]*overflow-x:\s*auto;/);
  assert.match(artLibCss, /\.hi0-artlib-controls\s*\{[^}]*flex-shrink:\s*0;/);

  // Settings uses @container hi0-syswin instead of viewport @media width queries
  assert.match(settingsCss, /@container\s+hi0-syswin\s*\(max-width:\s*720px\)/);
  assert.match(settingsCss, /@container\s+hi0-syswin\s*\(max-width:\s*540px\)/);
  assert.doesNotMatch(settingsCss, /@media\s*\(max-width:\s*(720|540)px\)/);

  // Activity uses @container hi0-act for .hi0-qs-form__pair and headerSecondaryActions for titlebar pills
  assert.match(
    activityCss,
    /@container\s+hi0-act\s*\(max-width:\s*560px\)\s*\{\s*\.hi0-qs-form__pair\s*\{/,
  );
  assert.doesNotMatch(activityCss, /@media\s*\(max-width:\s*560px\)/);
  assert.match(nativeAppMgrTsx, /headerSecondaryActions=\{secondaryTitlebarActions\}/);

  // Quick Look video uses container-relative flex sizing rather than calc(100vh - 220px)
  assert.doesNotMatch(quickLookCss, /calc\(100vh\s*-\s*220px\)/);
  assert.match(quickLookCss, /\.hi0-ql-card--video\s*\{[^}]*min-height:\s*0;/);
  assert.match(quickLookCss, /\.hi0-ql-video\s*\{[^}]*max-height:\s*100%;/);
});

test('focusSystemWindowZ guards already-topmost updates, raises lower windows, and avoids first-open z-index ties', async () => {
  const { focusSystemWindowZ, INITIAL_SYSTEM_WINDOW_Z } = await import(
    '../src/lib/system-window-z'
  );

  // All four system windows initialize to 100 (matching nativeApps.activity.zIndex)
  assert.deepEqual(INITIAL_SYSTEM_WINDOW_Z, {
    settings: 100,
    artifactsLibrary: 100,
    artifactWorkbench: 100,
    quickLook: 100,
  });

  let topZ = 100;
  let allocations = 0;
  const allocateZ = () => {
    allocations += 1;
    topZ = topZ >= 3090 ? 101 : topZ + 1;
    return topZ;
  };

  // 1. First open on a fresh desktop (topZ === 100) must allocate 101 rather than tying at 100
  let state = INITIAL_SYSTEM_WINDOW_Z;
  const afterSettingsOpen = focusSystemWindowZ(state, 'settings', topZ, allocateZ);
  assert.notStrictEqual(afterSettingsOpen, state);
  assert.equal(afterSettingsOpen.settings, 101);
  assert.equal(topZ, 101);
  assert.equal(allocations, 1);
  state = afterSettingsOpen;

  // 2. Repeated clicks inside an already-topmost window return the exact same state reference (0 allocations)
  for (let i = 0; i < 20; i += 1) {
    const next = focusSystemWindowZ(state, 'settings', topZ, allocateZ);
    assert.strictEqual(next, state, `Already-topmost click #${i + 1} must bail out with same reference`);
  }
  assert.equal(allocations, 1);
  assert.equal(topZ, 101);

  // 3. After 3 more allocations (e.g. other windows raising topZ to 104), first-open quick-look must not tie at 104
  allocateZ(); // 102
  allocateZ(); // 103
  allocateZ(); // 104
  assert.equal(topZ, 104);

  const afterQuickLookOpen = focusSystemWindowZ(state, 'quick-look', topZ, allocateZ);
  assert.notStrictEqual(afterQuickLookOpen, state);
  assert.equal(afterQuickLookOpen.quickLook, 105);
  assert.equal(afterQuickLookOpen.settings, 101);
  assert.equal(topZ, 105);
  state = afterQuickLookOpen;

  // 4. Clicking already-topmost quick-look bails out without allocating
  const allocBeforeTopQuickLook = allocations;
  assert.strictEqual(focusSystemWindowZ(state, 'quick-look', topZ, allocateZ), state);
  assert.equal(allocations, allocBeforeTopQuickLook);

  // 5. Clicking a lower window (settings at 101 while topZ is 105) raises it above topZ
  const afterSettingsRaise = focusSystemWindowZ(state, 'settings', topZ, allocateZ);
  assert.notStrictEqual(afterSettingsRaise, state);
  assert.equal(afterSettingsRaise.settings, 106);
  assert.equal(afterSettingsRaise.quickLook, 105);
  assert.equal(topZ, 106);

  // 6. Opening artifacts-library and artifact-workbench allocates distinct rising z-indices
  const afterLibrary = focusSystemWindowZ(afterSettingsRaise, 'artifacts-library', topZ, allocateZ);
  assert.equal(afterLibrary.artifactsLibrary, 107);
  const afterWorkbench = focusSystemWindowZ(afterLibrary, 'artifact-workbench', topZ, allocateZ);
  assert.equal(afterWorkbench.artifactWorkbench, 108);
});

test('SystemWindow invokes onFocus once per titlebar or resize pointer press and App.tsx passes stable onFocus callbacks', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { SystemWindow } = await import('../src/components/SystemWindow');

  let focusCalls = 0;
  let capturedSection: React.ReactElement<Record<string, unknown>> | null = null;

  function Probe() {
    capturedSection = SystemWindow({
      windowId: 'test-win',
      open: true,
      title: 'Test Window',
      zIndex: 101,
      focused: true,
      onFocus: () => {
        focusCalls += 1;
      },
      onClose: () => {},
      children: React.createElement('div', null, 'body'),
    }) as React.ReactElement<Record<string, unknown>> | null;
    return null;
  }

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  try {
    renderToStaticMarkup(React.createElement(Probe));
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }

  assert.ok(capturedSection, 'SystemWindow should return a <section> element when open');
  const section = capturedSection as React.ReactElement<Record<string, unknown>>;
  const onPointerDownCapture = section.props.onPointerDownCapture as (() => void) | undefined;
  assert.ok(onPointerDownCapture, 'SystemWindow root must attach onPointerDownCapture');

  const children = React.Children.toArray(section.props.children as React.ReactNode) as Array<
    React.ReactElement<Record<string, unknown>>
  >;
  const header = children.find((child) => child?.type === 'header');
  assert.ok(header, 'SystemWindow should render a titlebar <header>');
  const resizeHandle = children.find(
    (child) => child?.type === 'div' && child.props?.className === 'hi0-syswin__resize',
  );
  assert.ok(resizeHandle, 'SystemWindow should render resize handles when not maximized');

  const makePointerEvent = () => ({
    button: 0,
    pointerId: 1,
    clientX: 100,
    clientY: 100,
    target: { closest: () => null },
    currentTarget: {
      setPointerCapture: () => {},
      hasPointerCapture: () => false,
      releasePointerCapture: () => {},
    },
    preventDefault: () => {},
    stopPropagation: () => {},
  });

  // Simulate pointer press on titlebar: root capture runs first, then header onPointerDown
  const prevWinForEvents = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  try {
    focusCalls = 0;
    onPointerDownCapture();
    (header.props.onPointerDown as (ev: unknown) => void)(makePointerEvent());
    assert.equal(focusCalls, 1, 'Titlebar pointerdown must invoke onFocus exactly once');

    // Simulate pointer press on resize handle: root capture runs first, then resize handle onPointerDown
    focusCalls = 0;
    onPointerDownCapture();
    (resizeHandle.props.onPointerDown as (ev: unknown) => void)(makePointerEvent());
    assert.equal(focusCalls, 1, 'Resize handle pointerdown must invoke onFocus exactly once');

    // Double-clicking titlebar to toggle maximize still invokes onFocus
    focusCalls = 0;
    (header.props.onDoubleClick as (ev: unknown) => void)({
      target: { closest: () => null },
    });
    assert.equal(focusCalls, 1, 'Maximize toggle must still invoke onFocus');
  } finally {
    if (prevWinForEvents === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWinForEvents;
    }
  }

  // App.tsx must not pass inline arrow onFocus callbacks to system windows
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(
    appSrc,
    /onFocus=\{\(\)\s*=>\s*focusSystemWindow\(/,
    'App.tsx must pass memoized onFocus callbacks instead of inline arrows to system windows',
  );
});

test('SystemWindow coalesces drag with translate3d, coalesces resize & window resize, cleans up listeners on unmount/close, and scopes will-change to interacting state', async () => {
  const { createRafCoalescer } = await import('../src/window-layout');
  const { computeSystemWindowWorkArea, clampSystemWindowRect } = await import(
    '../src/components/SystemWindow'
  );

  // 1. Verify rAF coalescing + translate3d clamping across a 4-moves-per-frame burst
  let nextRafId = 1;
  const queued = new Map<number, FrameRequestCallback>();
  let canceledCount = 0;
  const scheduler: RafScheduler = {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      queued.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      if (queued.delete(id)) canceledCount += 1;
    },
  };
  const stepFrame = () => {
    const entries = Array.from(queued.entries());
    queued.clear();
    for (const [, cb] of entries) cb(16.67);
  };

  const workArea = computeSystemWindowWorkArea({ viewportWidth: 1440, viewportHeight: 900 });
  const origin = { x: 200, y: 120, width: 800, height: 500 };
  const transforms: string[] = [];
  let latestRect = origin;

  const dragCoalescer = createRafCoalescer<{ clientX: number; clientY: number }>(
    ({ clientX, clientY }) => {
      const next = clampSystemWindowRect(
        {
          x: origin.x + (clientX - 300),
          y: origin.y + (clientY - 140),
          width: origin.width,
          height: origin.height,
        },
        workArea,
        520,
        380,
      );
      latestRect = next;
      transforms.push(`translate3d(${next.x - origin.x}px, ${next.y - origin.y}px, 0)`);
    },
    scheduler,
  );

  // Burst of 4 pointermove events in a single frame -> 1 transform write
  dragCoalescer.schedule({ clientX: 310, clientY: 145 });
  dragCoalescer.schedule({ clientX: 325, clientY: 155 });
  dragCoalescer.schedule({ clientX: 340, clientY: 165 });
  dragCoalescer.schedule({ clientX: 360, clientY: 180 });
  assert.equal(transforms.length, 0);
  stepFrame();
  assert.deepEqual(transforms, ['translate3d(60px, 40px, 0)']);
  assert.deepEqual(latestRect, { x: 260, y: 160, width: 800, height: 500 });

  // Pending move flushed on pointerup
  dragCoalescer.schedule({ clientX: 2000, clientY: -500 });
  assert.equal(dragCoalescer.flush(), true);
  assert.equal(canceledCount, 1);
  assert.equal(latestRect.x, workArea.x + workArea.width - origin.width);
  assert.equal(latestRect.y, workArea.y);

  // Pending move canceled cleanly on mid-drag unmount/Escape
  dragCoalescer.schedule({ clientX: 400, clientY: 200 });
  dragCoalescer.cancel();
  assert.equal(queued.size, 0);
  const countBeforeStep = transforms.length;
  stepFrame();
  assert.equal(transforms.length, countBeforeStep);

  // 2. Verify SystemWindow.tsx source wiring for rAF coalescing, translate3d, activePointerCleanupRef, and window resize coalescing
  const sysWinSrc = readFileSync(resolve(consoleRoot, 'src/components/SystemWindow.tsx'), 'utf8');
  assert.match(sysWinSrc, /import\s*\{\s*createRafCoalescer\s*\}\s*from\s*'\.\.\/window-layout'/);
  assert.match(sysWinSrc, /const activePointerCleanupRef = useRef<\(\(\) => void\) \| null>\(null\)/);
  assert.match(sysWinSrc, /activePointerCleanupRef\.current\?\.\(\)/);
  assert.match(sysWinSrc, /winEl\.style\.transform\s*=\s*`translate3d\(\$\{tx\}px,\s*\$\{ty\}px,\s*0\)`/);
  assert.match(sysWinSrc, /winEl\.style\.transform\s*=\s*''/);
  assert.match(sysWinSrc, /const resizeCoalescer = createRafCoalescer<void>/);
  assert.match(sysWinSrc, /resizeCoalescer\.cancel\(\)/);

  // 3. Verify system-window.css promotes with will-change: transform ONLY while data-interacting='true'
  const sysWinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');
  const interactingRule = sysWinCss.match(/\.hi0-syswin\[data-interacting='true'\]\s*\{[^}]*\}/);
  assert.ok(interactingRule, 'system-window.css must style .hi0-syswin[data-interacting="true"]');
  assert.match(interactingRule[0], /will-change:\s*transform;/);
  const baseRule = sysWinCss.match(/\.hi0-syswin\s*\{[^}]*\}/);
  assert.ok(baseRule, 'system-window.css must define .hi0-syswin');
  assert.doesNotMatch(baseRule[0], /will-change\s*:/, 'idle .hi0-syswin must not hold will-change GPU memory');

  // 4. Verify ArtifactWorkbenchOverlay coalesces ResizeObserver with entry.contentRect.width and skips unchanged widths
  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  assert.match(workbenchSrc, /import\s*\{\s*createRafCoalescer\s*\}\s*from\s*'\.\.\/window-layout'/);
  assert.match(workbenchSrc, /const widthCoalescer = createRafCoalescer<number>/);
  assert.match(workbenchSrc, /widthCoalescer\.schedule\(entry\.contentRect\.width\)/);
  assert.match(workbenchSrc, /setBodyWidth\(\(prev\)\s*=>\s*\(prev === width \? prev : width\)\)/);
  assert.match(workbenchSrc, /widthCoalescer\.cancel\(\)/);
});

test('canSystemWindowHandleEscape respects activeElement owner and system-window.css defines :focus-visible outline', async () => {
  const { canSystemWindowHandleEscape } = await import('../src/components/SystemWindow');
  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    const body = { nodeName: 'BODY' };
    const docEl = { nodeName: 'HTML' };
    const makeNode = (ownerId: string | null) => ({
      closest(sel: string) {
        if (sel === '[data-system-window]' && ownerId) {
          return {
            getAttribute(attr: string) {
              return attr === 'data-system-window' ? ownerId : null;
            },
          };
        }
        return null;
      },
    });

    let activeElement: unknown = body;
    (globalThis as { document?: unknown }).document = {
      body,
      documentElement: docEl,
      get activeElement() {
        return activeElement;
      },
    };

    // Body focus falls back to topmost open window (vacuously true when <= 1 tracked)
    assert.equal(canSystemWindowHandleEscape('settings'), true);

    // Focus inside settings lets only settings handle Escape
    activeElement = makeNode('settings');
    assert.equal(canSystemWindowHandleEscape('settings'), true);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);

    // Focus inside guest surface or shell rail blocks all SystemWindows from consuming Escape
    activeElement = makeNode(null);
    assert.equal(canSystemWindowHandleEscape('settings'), false);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);
  } finally {
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }

  const syswinCss = readFileSync(resolve(consoleRoot, 'src/components/system-window.css'), 'utf8');
  assert.match(syswinCss, /\.hi0-syswin:focus-visible\s*\{[\s\S]*?outline:/);
  assert.match(syswinCss, /\.hi0-syswin:focus:not\(:focus-visible\)\s*\{[\s\S]*?outline:\s*none;/);
});

class SimpleCdpClient {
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
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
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
    return new SimpleCdpClient(ws);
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

  async pressKey(key: 'Tab' | 'Escape' | 'Enter' | ' ', shiftKey = false): Promise<void> {
    const keyMap: Record<'Tab' | 'Escape' | 'Enter' | ' ', { code: string; keyCode: number; text?: string }> = {
      Tab: { code: 'Tab', keyCode: 9 },
      Escape: { code: 'Escape', keyCode: 27 },
      Enter: { code: 'Enter', keyCode: 13, text: '\r' },
      ' ': { code: 'Space', keyCode: 32, text: ' ' },
    };
    const info = keyMap[key];
    const modifiers = shiftKey ? 8 : 0;
    await this.send('Input.dispatchKeyEvent', {
      type: key === 'Enter' || key === ' ' ? 'keyDown' : 'rawKeyDown',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers,
      text: info.text,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers,
    });
  }

  async clickCenter(selector: string): Promise<void> {
    const rect = await this.eval<{ x: number; y: number } | null>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(rect, `Expected visible element matching ${selector}`);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: rect.x,
      y: rect.y,
      button: 'none',
      buttons: 0,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rect.x,
      y: rect.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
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
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (predicate(val)) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  return fn();
}

test('SystemWindow syncs z-order on focus capture, transfers focus on shell-rail reactivation, preserves pointer clicks, and routes Escape cleanly in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/tokens.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import { SystemWindow, canSystemWindowHandleEscape } from '/src/components/SystemWindow.tsx';
import { ESCAPE_LAYER_PRIORITY, ESCAPE_PASS_THROUGH, useEscapeLayer } from '/src/lib/escape-stack.ts';

function Harness() {
  const zCounter = useRef(104);
  const focusCounts = useRef({ settings: 0, artifacts: 0 });
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [artifactsOpen, setArtifactsOpen] = useState(true);
  const [focusedWindow, setFocusedWindow] = useState('artifacts-library');
  const [zMap, setZMap] = useState({ settings: 102, artifacts: 104 });

  const focusWindow = useCallback((id) => {
    zCounter.current += 2;
    const nextZ = zCounter.current;
    setFocusedWindow(id);
    if (id === 'settings') {
      focusCounts.current.settings += 1;
      setZMap((prev) => ({ ...prev, settings: nextZ }));
    } else {
      focusCounts.current.artifacts += 1;
      setZMap((prev) => ({ ...prev, artifacts: nextZ }));
    }
  }, []);

  useEscapeLayer(settingsOpen, ESCAPE_LAYER_PRIORITY.SETTINGS_MODAL, () => {
    if (!canSystemWindowHandleEscape('settings')) return ESCAPE_PASS_THROUGH;
    setSettingsOpen(false);
    return true;
  });

  useEscapeLayer(artifactsOpen, ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    if (!canSystemWindowHandleEscape('artifacts-library')) return ESCAPE_PASS_THROUGH;
    setArtifactsOpen(false);
    return true;
  });

  window.__syswinTest = {
    getState: () => ({
      settingsOpen,
      artifactsOpen,
      focusedWindow,
      zMap,
      focusCounts: { ...focusCounts.current },
      canHandleSettings: canSystemWindowHandleEscape('settings'),
      canHandleArtifacts: canSystemWindowHandleEscape('artifacts-library'),
    }),
    reopenSettings: () => {
      setSettingsOpen(true);
      focusWindow('settings');
    },
  };

  return (
    <div style={{ padding: 16 }}>
      <div id="shell-rail" style={{ position: 'fixed', left: 8, top: 80, zIndex: 4000, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <button
          id="rail-settings"
          type="button"
          onClick={() => {
            if (settingsOpen && focusedWindow !== 'settings') {
              focusWindow('settings');
              return;
            }
            const next = !settingsOpen;
            setSettingsOpen(next);
            if (next) focusWindow('settings');
          }}
        >
          Rail Settings
        </button>
        <button
          id="rail-artifacts"
          type="button"
          onClick={() => {
            if (artifactsOpen && focusedWindow !== 'artifacts-library') {
              focusWindow('artifacts-library');
              return;
            }
            const next = !artifactsOpen;
            setArtifactsOpen(next);
            if (next) focusWindow('artifacts-library');
          }}
        >
          Rail Artifacts
        </button>
      </div>

      <div id="guest-surface" style={{ position: 'fixed', right: 24, bottom: 24, zIndex: 50 }}>
        <input id="guest-input" type="text" placeholder="Guest surface input" />
      </div>

      <SystemWindow
        windowId="settings"
        open={settingsOpen}
        title="Settings"
        defaultWidth={520}
        defaultHeight={380}
        minWidth={320}
        minHeight={240}
        cascadeIndex={0}
        zIndex={zMap.settings}
        focused={focusedWindow === 'settings'}
        onFocus={() => focusWindow('settings')}
        onClose={() => setSettingsOpen(false)}
      >
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input id="settings-input" type="text" placeholder="Settings field" />
          <button id="settings-btn" type="button">Settings Action</button>
        </div>
      </SystemWindow>

      <SystemWindow
        windowId="artifacts-library"
        open={artifactsOpen}
        title="Artifacts Library"
        defaultWidth={520}
        defaultHeight={380}
        minWidth={320}
        minHeight={240}
        cascadeIndex={1}
        zIndex={zMap.artifacts}
        focused={focusedWindow === 'artifacts-library'}
        onFocus={() => focusWindow('artifacts-library')}
        onClose={() => setArtifactsOpen(false)}
      >
        <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <input id="artifacts-input" type="text" placeholder="Artifacts field" />
          <button id="artifacts-btn" type="button">Artifacts Action</button>
        </div>
      </SystemWindow>
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <I18nProvider>
    <Harness />
  </I18nProvider>,
);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-syswin-',
    optimizeDeps: {
      entries: ['index.html', 'src/components/SystemWindow.tsx'],
    },
    plugins: [
      {
        name: 'syswin-focus-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__syswin_test__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__syswin_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__syswin_test__.tsx') return '/__syswin_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__syswin_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let cleanupChrome: (() => void) | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    const launched = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${vite.baseUrl}/__syswin_test__.html`,
      windowSize: '1280,800',
      prefix: 'hi0-syswin-test-',
    });
    cleanupChrome = launched.cleanup;
    cdp = await SimpleCdpClient.connect(launched.pageWebSocketUrl);
    await cdp.send('Runtime.enable');

    await waitFor(
      () => cdp!.eval<boolean>('Boolean(document.getElementById("settings-input") && document.getElementById("artifacts-input"))'),
      (ready) => ready === true,
      10_000,
    );

    // 1. Tabbing into background Settings window raises it above Artifacts Library without stealing focus
    await cdp.eval('document.getElementById("guest-input").focus()');
    let enteredSettings = false;
    for (let i = 0; i < 12; i += 1) {
      await cdp.pressKey('Tab');
      const activeId = await cdp.eval<string>('document.activeElement?.id || ""');
      const activeOwner = await cdp.eval<string>('document.activeElement?.closest("[data-system-window]")?.getAttribute("data-system-window") || ""');
      if (activeOwner === 'settings') {
        enteredSettings = true;
        // Must stay on the tabbed descendant control, not get forced back to <section>
        assert.notEqual(
          await cdp.eval<string>('document.activeElement?.tagName'),
          'SECTION',
          `Tabbing into background window must keep focus on descendant (got id=${activeId})`,
        );
        break;
      }
    }
    assert.equal(enteredSettings, true, 'Tab navigation must reach background Settings window');

    const afterTabState = await waitFor(
      () => cdp!.eval<{ focusedWindow: string; zMap: { settings: number; artifacts: number }; focusCounts: { settings: number; artifacts: number } }>('window.__syswinTest.getState()'),
      (s) => s.focusedWindow === 'settings' && s.zMap.settings > s.zMap.artifacts,
    );
    assert.equal(afterTabState.focusedWindow, 'settings');
    assert.ok(afterTabState.zMap.settings > afterTabState.zMap.artifacts, 'Settings zIndex must rise above Artifacts');

    // 2. Internal focus changes inside already-focused Settings must not burn z-index values
    const countBeforeInternalTab = afterTabState.focusCounts.settings;
    await cdp.eval('document.getElementById("settings-input").focus()');
    await cdp.pressKey('Tab');
    assert.equal(await cdp.eval<string>('document.activeElement?.id'), 'settings-btn');
    const afterInternalTabState = await cdp.eval<{ focusCounts: { settings: number } }>('window.__syswinTest.getState()');
    assert.equal(
      afterInternalTabState.focusCounts.settings,
      countBeforeInternalTab,
      'Internal focus changes in an already-focused window must not re-call onFocus',
    );

    // 3. Clicking an input inside unfocused Artifacts Library raises it and keeps focus on the clicked input
    // Shift Settings slightly out of the way so Artifacts input is clickable directly
    await cdp.eval(`(() => {
      const s = document.querySelector('[data-system-window="settings"]');
      if (s) s.style.left = '80px';
      const a = document.querySelector('[data-system-window="artifacts-library"]');
      if (a) a.style.left = '640px';
    })()`);
    await cdp.clickCenter('#artifacts-input');
    const afterPointerState = await waitFor(
      () => cdp!.eval<{ focusedWindow: string; zMap: { settings: number; artifacts: number }; activeId: string }>('({ ...window.__syswinTest.getState(), activeId: document.activeElement?.id || "" })'),
      (s) => s.focusedWindow === 'artifacts-library' && s.zMap.artifacts > s.zMap.settings,
    );
    assert.equal(afterPointerState.focusedWindow, 'artifacts-library');
    assert.ok(afterPointerState.zMap.artifacts > afterPointerState.zMap.settings);
    // Wait two frames to ensure reactivation effect did not clobber focus back to <section>
    await cdp.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    assert.equal(
      await cdp.eval<string>('document.activeElement?.id'),
      'artifacts-input',
      'Clicking an input in an unfocused window must keep focus on that input',
    );

    // 4. Reactivating already-open unfocused Settings from Shell Rail via Enter moves focus into Settings,
    // raises its zIndex, shows :focus-visible, and allows immediate Escape dismissal with focus restoration
    await cdp.eval('document.getElementById("rail-settings").focus()');
    await cdp.pressKey('Enter');
    const afterReactivate = await waitFor(
      () => cdp!.eval<{
        focusedWindow: string;
        zMap: { settings: number; artifacts: number };
        activeWindow: string;
        matchesFocusVisible: boolean;
        outlineStyle: string;
      }>(`(() => {
        const st = window.__syswinTest.getState();
        const el = document.activeElement;
        return {
          focusedWindow: st.focusedWindow,
          zMap: st.zMap,
          activeWindow: el?.getAttribute?.('data-system-window') || '',
          matchesFocusVisible: Boolean(el && el.matches && el.matches(':focus-visible')),
          outlineStyle: el ? getComputedStyle(el).outlineStyle : '',
        };
      })()`),
      (s) => s.focusedWindow === 'settings' && s.activeWindow === 'settings',
    );
    assert.equal(afterReactivate.focusedWindow, 'settings');
    assert.ok(afterReactivate.zMap.settings > afterReactivate.zMap.artifacts);
    assert.equal(afterReactivate.activeWindow, 'settings');
    assert.equal(afterReactivate.matchesFocusVisible, true, 'Reactivated window frame must match :focus-visible');
    assert.notEqual(afterReactivate.outlineStyle, 'none', 'Reactivated window frame must render a visible focus outline');

    // Immediate Escape closes Settings and restores focus to the shell rail trigger button
    await cdp.pressKey('Escape');
    const afterEscape = await waitFor(
      () => cdp!.eval<{ settingsOpen: boolean; artifactsOpen: boolean; activeId: string }>('({ ...window.__syswinTest.getState(), activeId: document.activeElement?.id || "" })'),
      (s) => !s.settingsOpen && s.activeId === 'rail-settings',
    );
    assert.equal(afterEscape.settingsOpen, false, 'Escape must dismiss reactivated foreground Settings window');
    assert.equal(afterEscape.artifactsOpen, true, 'Escape must not dismiss background Artifacts Library');
    assert.equal(afterEscape.activeId, 'rail-settings', 'Closing reactivated window must restore focus to rail trigger');

    // 5. Escape while focus is in a guest surface must NOT close any open SystemWindow
    await cdp.eval('window.__syswinTest.reopenSettings()');
    await waitFor(
      () => cdp!.eval<boolean>('window.__syswinTest.getState().settingsOpen'),
      (open) => open === true,
    );
    await cdp.eval('document.getElementById("guest-input").focus()');
    await cdp.pressKey('Escape');
    const afterGuestEscape = await cdp.eval<{ settingsOpen: boolean; artifactsOpen: boolean }>('window.__syswinTest.getState()');
    assert.equal(afterGuestEscape.settingsOpen, true, 'Guest surface Escape must not close Settings');
    assert.equal(afterGuestEscape.artifactsOpen, true, 'Guest surface Escape must not close Artifacts Library');

    // 6. canSystemWindowHandleEscape returns false for non-topmost background window even if activeElement is checked
    const escapeCheck = await cdp.eval<{ canHandleSettings: boolean; canHandleArtifacts: boolean }>(`(() => {
      // Settings is currently topmost; focus is in guest-input (neither should handle)
      return window.__syswinTest.getState();
    })()`);
    assert.equal(escapeCheck.canHandleSettings, false);
    assert.equal(escapeCheck.canHandleArtifacts, false);
  } finally {
    cdp?.close();
    cleanupChrome?.();
    await vite.close();
  }
});

test('SystemWindow snap, nudge, resize, and preset helpers clamp strictly within work area', async () => {
  const {
    computeSystemWindowWorkArea,
    computeSnappedSystemWindowRect,
    computeNudgedSystemWindowRect,
    computeResizedSystemWindowRect,
    computePresetSystemWindowRect,
  } = await import('../src/components/SystemWindow');
  const { WINDOW_NUDGE_STEP, WINDOW_RESIZE_STEP } = await import('../src/lib/window-actions');

  const work = computeSystemWindowWorkArea({ viewportWidth: 1440, viewportHeight: 900 });
  const minW = 520;
  const minH = 380;

  // 1. Snap Left / Right / Center stay inside work area with 12px split gap
  const left = computeSnappedSystemWindowRect('left', work, minW, minH);
  const right = computeSnappedSystemWindowRect('right', work, minW, minH);
  assert.equal(left.x, work.x);
  assert.equal(left.y, work.y);
  assert.equal(left.height, work.height);
  assert.equal(right.y, work.y);
  assert.equal(right.height, work.height);
  assert.equal(right.x + right.width, work.x + work.width);
  assert.equal(right.x - (left.x + left.width), 12);

  const centered = computeSnappedSystemWindowRect('center', work, minW, minH, {
    x: 80,
    y: 70,
    width: 800,
    height: 500,
  });
  assert.equal(centered.width, 800);
  assert.equal(centered.height, 500);
  assert.equal(centered.x, work.x + Math.round((work.width - 800) / 2));
  assert.equal(centered.y, work.y + Math.round((work.height - 500) / 2));

  // Snap Right in narrow companion-open work area clamps cleanly without overflowing left or right
  const narrowWork = computeSystemWindowWorkArea({
    viewportWidth: 1024,
    viewportHeight: 768,
    companionOpen: true,
    companionSide: 'right',
  });
  const narrowRight = computeSnappedSystemWindowRect('right', narrowWork, minW, minH);
  assert.ok(narrowRight.x >= narrowWork.x);
  assert.ok(narrowRight.x + narrowRight.width <= narrowWork.x + narrowWork.width);

  // 2. Nudge moves by WINDOW_NUDGE_STEP (48px) and clamps at all 4 work-area edges
  const baseRect = { x: 200, y: 150, width: 700, height: 480 };
  const nudgedRight = computeNudgedSystemWindowRect(baseRect, WINDOW_NUDGE_STEP, 0, work, minW, minH);
  assert.equal(nudgedRight.x, baseRect.x + 48);
  assert.equal(nudgedRight.y, baseRect.y);

  const nudgedUpClamped = computeNudgedSystemWindowRect(
    { ...baseRect, y: work.y + 10 },
    0,
    -WINDOW_NUDGE_STEP,
    work,
    minW,
    minH,
  );
  assert.equal(nudgedUpClamped.y, work.y);

  const nudgedBottomRightClamped = computeNudgedSystemWindowRect(
    { x: work.x + work.width - 700, y: work.y + work.height - 480, width: 700, height: 480 },
    WINDOW_NUDGE_STEP,
    WINDOW_NUDGE_STEP,
    work,
    minW,
    minH,
  );
  assert.equal(nudgedBottomRightClamped.x + nudgedBottomRightClamped.width, work.x + work.width);
  assert.equal(nudgedBottomRightClamped.y + nudgedBottomRightClamped.height, work.y + work.height);

  // 3. Resize adjusts by WINDOW_RESIZE_STEP (64px) and respects minWidth/minHeight & work area bounds
  const wider = computeResizedSystemWindowRect(baseRect, WINDOW_RESIZE_STEP, 0, work, minW, minH);
  assert.equal(wider.width, baseRect.width + 64);
  assert.equal(wider.height, baseRect.height);

  const narrowerClamped = computeResizedSystemWindowRect(
    { ...baseRect, width: minW + 10 },
    -WINDOW_RESIZE_STEP,
    0,
    work,
    minW,
    minH,
  );
  assert.equal(narrowerClamped.width, minW);

  const tallerAtBottom = computeResizedSystemWindowRect(
    { x: work.x + work.width - 700, y: work.y + work.height - 480, width: 700, height: 480 },
    WINDOW_RESIZE_STEP,
    WINDOW_RESIZE_STEP,
    work,
    minW,
    minH,
  );
  assert.ok(tallerAtBottom.x + tallerAtBottom.width <= work.x + work.width);
  assert.ok(tallerAtBottom.y + tallerAtBottom.height <= work.y + work.height);

  // 4. Size presets clamp cleanly within work area
  const compact = computePresetSystemWindowRect(baseRect, 'compact', work, minW, minH);
  assert.equal(compact.width, 640);
  assert.equal(compact.height, 480);

  const medium = computePresetSystemWindowRect(baseRect, 'medium', work, minW, minH);
  assert.equal(medium.width, 960);
  assert.equal(medium.height, 680);

  const large = computePresetSystemWindowRect(baseRect, 'large', work, minW, minH);
  assert.equal(large.width, 1280);
  assert.equal(large.height, work.height); // 820 clamps to 740 work area height
  assert.ok(large.x >= work.x && large.x + large.width <= work.x + work.width);
  assert.ok(large.y >= work.y && large.y + large.height <= work.y + work.height);
});

test('SystemWindow renders titlebar actions menu trigger and ToggleButton maximize aria-pressed semantics', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { I18nProvider } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  const { SystemWindow } = await import('../src/components/SystemWindow');

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(SystemWindow, {
          windowId: 'test-a11y-window',
          open: true,
          title: 'Settings',
          onMinimize: () => {},
          onClose: () => {},
          children: React.createElement('div', null, 'Body'),
        }),
      ),
    ),
  );

  // Window actions trigger button is present inside titlebar controls with menu semantics
  assert.match(
    html,
    /class="hi0-syswin__menu-trigger"[^>]*aria-label="Window actions"/,
    'Titlebar must render focusable window actions menu trigger with localized aria-label without permanent MoreHorizontal clutter',
  );
  assert.doesNotMatch(html, /hi0-syswin__ctrl--menu/, 'Titlebar must not render permanent visible ... icon beside app actions');
  assert.match(
    html,
    /aria-haspopup="menu"/,
    'Window actions trigger must expose aria-haspopup="menu"',
  );

  // Maximize control renders via ToggleButton with aria-pressed="false" and stable label "Maximize"
  assert.match(
    html,
    /aria-pressed="false"[^>]*class="hi0-syswin__ctrl"[^>]*aria-label="Maximize"/,
    'Maximize button must render as ToggleButton with aria-pressed="false" and stable aria-label="Maximize"',
  );

  // Non-maximizable window omits maximize ToggleButton
  const nonMaxHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(SystemWindow, {
          windowId: 'test-a11y-nonmax',
          open: true,
          title: 'Quick Look',
          maximizable: false,
          onClose: () => {},
          children: React.createElement('div', null, 'Body'),
        }),
      ),
    ),
  );
  assert.doesNotMatch(nonMaxHtml, /aria-pressed=/, 'Non-maximizable window should omit maximize ToggleButton');

  // Verify SystemWindow source wiring for portal menu, keep-open incremental items, and live announcements
  const src = readFileSync(resolve(consoleRoot, 'src/components/SystemWindow.tsx'), 'utf8');
  assert.match(src, /<DropdownMenu\.Root[\s\S]*modal=\{false\}/);
  assert.match(src, /<DropdownMenu\.Portal>\{actionsMenuContent\}<\/DropdownMenu\.Portal>/);
  assert.match(src, /ev\.preventDefault\(\);\s*handleNudge\(/);
  assert.match(src, /ev\.preventDefault\(\);\s*handleResizeStep\(/);
  assert.match(src, /dedupeKey:\s*`syswin:\$\{windowId\}:geometry`/);
  assert.match(src, /dedupeKey:\s*`syswin:\$\{windowId\}:maximize`/);
});

test('canSystemWindowHandleKeydown and canSystemWindowHandleEscape respect concurrent z-order and activeElement ownership', async () => {
  const {
    canSystemWindowHandleEscape,
    canSystemWindowHandleKeydown,
    clearSystemWindowZOrderForTest,
    setSystemWindowZOrderForTest,
  } = await import('../src/components/SystemWindow');

  const prevDocument = (globalThis as { document?: unknown }).document;
  try {
    const body = { nodeName: 'BODY' };
    const docEl = { nodeName: 'HTML' };
    const makeNode = (ownerId: string | null) => ({
      closest(sel: string) {
        if (sel === '[data-system-window]' && ownerId) {
          return {
            getAttribute(attr: string) {
              return attr === 'data-system-window' ? ownerId : null;
            },
          };
        }
        return null;
      },
    });

    let activeElement: unknown = body;
    (globalThis as { document?: unknown }).document = {
      body,
      documentElement: docEl,
      get activeElement() {
        return activeElement;
      },
    };

    clearSystemWindowZOrderForTest();
    setSystemWindowZOrderForTest('quick-look', 102);
    setSystemWindowZOrderForTest('artifacts-library', 104);

    // 1. Body focus: only topmost window holding desktop focus owns shortcuts
    activeElement = body;
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: true }), true);
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: false }), false);
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: true }), false);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), true);
    assert.equal(canSystemWindowHandleEscape('quick-look'), false);

    // 2. Focus inside topmost window: only that window owns shortcuts & Escape
    activeElement = makeNode('artifacts-library');
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: true }), true);
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: false }), false);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), true);
    assert.equal(canSystemWindowHandleEscape('quick-look'), false);

    // 3. Stale focus inside background window while another window is topmost: background still blocked
    activeElement = makeNode('quick-look');
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: true }), false);
    assert.equal(canSystemWindowHandleEscape('quick-look'), false);

    // 4. Focus inside a guest app / terminal / browser (no [data-system-window]): all SystemWindows blocked
    activeElement = makeNode(null);
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: true }), false);
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: true }), false);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);
    assert.equal(canSystemWindowHandleEscape('quick-look'), false);

    // 5. Raise quick-look above artifacts-library: ownership flips to quick-look
    setSystemWindowZOrderForTest('quick-look', 106);
    activeElement = makeNode('quick-look');
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: true }), true);
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: false }), false);
    assert.equal(canSystemWindowHandleEscape('quick-look'), true);
    assert.equal(canSystemWindowHandleEscape('artifacts-library'), false);

    activeElement = body;
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: true }), true);
    assert.equal(canSystemWindowHandleKeydown('quick-look', { focused: false }), false);
    assert.equal(canSystemWindowHandleKeydown('artifacts-library', { focused: true }), false);
  } finally {
    clearSystemWindowZOrderForTest();
    if (prevDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  }
});

test('SystemWindow context scopes Escape layers and Cmd+F/Cmd+B/Arrow shortcuts across concurrent windows in Chromium', async (t) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useCallback, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/tokens.css';
import { I18nProvider } from '/src/i18n/index.tsx';
import {
  SystemWindow,
  canSystemWindowHandleEscape,
  useSystemWindowEscapeLayer,
  useSystemWindowKeydown,
} from '/src/components/SystemWindow.tsx';
import { shouldIgnoreQuickLookArrowKey } from '/src/components/quick-look-helpers.ts';
import {
  ESCAPE_LAYER_PRIORITY,
  ESCAPE_PASS_THROUGH,
  useEscapeLayer,
} from '/src/lib/escape-stack.ts';

function WorkbenchToolbarMenu({ open, onClose }) {
  useSystemWindowEscapeLayer(open, ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR + 2, () => {
    onClose();
    return true;
  });
  return <span id="wb-toolbar-state">{open ? 'menu-open' : 'menu-closed'}</span>;
}

function WorkbenchInspector({ open, onClose }) {
  useSystemWindowEscapeLayer(open, ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR, () => {
    onClose();
    return true;
  });
  return <div id="wb-inspector-state">{open ? 'inspector-open' : 'inspector-closed'}</div>;
}

function ActivityChild({ onToggleRail }) {
  useSystemWindowKeydown(true, (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'b') {
      ev.preventDefault();
      onToggleRail();
    }
  });
  return <div id="activity-child">Activity Child</div>;
}

function StandaloneInspector({ open, onClose }) {
  useSystemWindowEscapeLayer(open, ESCAPE_LAYER_PRIORITY.ARTIFACT_INSPECTOR, () => {
    onClose();
    return true;
  });
  return <div id="standalone-inspector">{open ? 'standalone-open' : 'standalone-closed'}</div>;
}

function ScopedHarness() {
  const zCounter = useRef(110);
  const [focused, setFocused] = useState('artifacts-library');
  const [zMap, setZMap] = useState({
    activity: 100,
    quickLook: 102,
    workbench: 104,
    library: 108,
  });

  const [libraryOpen, setLibraryOpen] = useState(true);
  const [libraryCardMenuOpen, setLibraryCardMenuOpen] = useState(true);
  const [workbenchOpen, setWorkbenchOpen] = useState(true);
  const [wbMenuOpen, setWbMenuOpen] = useState(true);
  const [wbInspectorOpen, setWbInspectorOpen] = useState(true);
  const [quickLookOpen, setQuickLookOpen] = useState(true);
  const [quickLookIdx, setQuickLookIdx] = useState(1);
  const [activityOpen, setActivityOpen] = useState(true);
  const [activitySearchCount, setActivitySearchCount] = useState(0);
  const [activityRailToggles, setActivityRailToggles] = useState(0);
  const [standaloneInspectorOpen, setStandaloneInspectorOpen] = useState(false);

  const librarySearchRef = useRef(null);

  const raiseWindow = useCallback((id) => {
    zCounter.current += 2;
    const nextZ = zCounter.current;
    setFocused(id);
    setZMap((prev) => {
      if (id === 'artifacts-library') return { ...prev, library: nextZ };
      if (id === 'artifact-workbench:art-1') return { ...prev, workbench: nextZ };
      if (id === 'quick-look') return { ...prev, quickLook: nextZ };
      if (id === 'activity') return { ...prev, activity: nextZ };
      return prev;
    });
  }, []);

  useEscapeLayer(libraryOpen, ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY, () => {
    if (!canSystemWindowHandleEscape('artifacts-library')) return ESCAPE_PASS_THROUGH;
    setLibraryOpen(false);
    return true;
  });

  useSystemWindowEscapeLayer(
    libraryOpen && libraryCardMenuOpen,
    ESCAPE_LAYER_PRIORITY.ARTIFACTS_LIBRARY + 2,
    () => {
      setLibraryCardMenuOpen(false);
      return true;
    },
    { windowId: 'artifacts-library' },
  );

  useSystemWindowKeydown(
    libraryOpen,
    (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        librarySearchRef.current?.focus();
      }
    },
    { windowId: 'artifacts-library', focused: focused === 'artifacts-library' },
  );

  useEscapeLayer(workbenchOpen, ESCAPE_LAYER_PRIORITY.ARTIFACT_WORKBENCH, () => {
    if (!canSystemWindowHandleEscape('artifact-workbench:art-1')) return ESCAPE_PASS_THROUGH;
    setWorkbenchOpen(false);
    return true;
  });

  useSystemWindowKeydown(
    quickLookOpen,
    (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (
        shouldIgnoreQuickLookArrowKey(ev, document.activeElement, {
          windowId: 'quick-look',
          focused: focused === 'quick-look',
        })
      ) {
        return;
      }
      ev.preventDefault();
      setQuickLookIdx((idx) => (ev.key === 'ArrowRight' ? idx + 1 : Math.max(0, idx - 1)));
    },
    { windowId: 'quick-look', focused: focused === 'quick-look', capture: true },
  );

  useSystemWindowKeydown(
    activityOpen,
    (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
        ev.preventDefault();
        setActivitySearchCount((n) => n + 1);
      }
    },
    { windowId: 'activity', focused: focused === 'activity' },
  );

  window.__scopedSyswinTest = {
    getState: () => ({
      focused,
      libraryOpen,
      libraryCardMenuOpen,
      workbenchOpen,
      wbMenuOpen,
      wbInspectorOpen,
      quickLookOpen,
      quickLookIdx,
      activityOpen,
      activitySearchCount,
      activityRailToggles,
      standaloneInspectorOpen,
      activeId: document.activeElement?.id || null,
      activeWindow: document.activeElement?.closest?.('[data-system-window]')?.getAttribute('data-system-window') || null,
    }),
    raiseWindow,
    openStandaloneInspector: () => {
      setWorkbenchOpen(false);
      setLibraryOpen(false);
      setQuickLookOpen(false);
      setActivityOpen(false);
      setStandaloneInspectorOpen(true);
    },
  };

  return (
    <div>
      <SystemWindow
        windowId="activity"
        open={activityOpen}
        title="Activity"
        zIndex={zMap.activity}
        focused={focused === 'activity'}
        onFocus={() => raiseWindow('activity')}
        onClose={() => setActivityOpen(false)}
      >
        <ActivityChild onToggleRail={() => setActivityRailToggles((n) => n + 1)} />
      </SystemWindow>

      <SystemWindow
        windowId="quick-look"
        open={quickLookOpen}
        title="Quick Look"
        zIndex={zMap.quickLook}
        focused={focused === 'quick-look'}
        onFocus={() => raiseWindow('quick-look')}
        onClose={() => setQuickLookOpen(false)}
      >
        <div id="ql-surface" tabIndex={0}>Preview {quickLookIdx}</div>
      </SystemWindow>

      <SystemWindow
        windowId="artifact-workbench:art-1"
        open={workbenchOpen}
        title="Artifact Workbench"
        headerActions={<WorkbenchToolbarMenu open={wbMenuOpen} onClose={() => setWbMenuOpen(false)} />}
        zIndex={zMap.workbench}
        focused={focused === 'artifact-workbench:art-1'}
        onFocus={() => raiseWindow('artifact-workbench:art-1')}
        onClose={() => setWorkbenchOpen(false)}
      >
        <WorkbenchInspector open={wbInspectorOpen} onClose={() => setWbInspectorOpen(false)} />
      </SystemWindow>

      <SystemWindow
        windowId="artifacts-library"
        open={libraryOpen}
        title="Artifacts Library"
        zIndex={zMap.library}
        focused={focused === 'artifacts-library'}
        onFocus={() => raiseWindow('artifacts-library')}
        onClose={() => setLibraryOpen(false)}
      >
        <input id="library-search" ref={librarySearchRef} type="text" placeholder="Search library" />
      </SystemWindow>

      <StandaloneInspector
        open={standaloneInspectorOpen}
        onClose={() => setStandaloneInspectorOpen(false)}
      />
    </div>
  );
}

createRoot(document.getElementById('root')).render(
  <I18nProvider>
    <ScopedHarness />
  </I18nProvider>,
);
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-scoped-syswin-',
    optimizeDeps: {
      entries: ['index.html', 'src/components/SystemWindow.tsx'],
    },
    plugins: [
      {
        name: 'scoped-syswin-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__scoped_syswin.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__scoped_syswin_harness.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__scoped_syswin_harness.tsx') return '/__scoped_syswin_harness.tsx';
          return null;
        },
        load(id) {
          if (id === '/__scoped_syswin_harness.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });
  let cleanupChrome: (() => void) | null = null;
  let cdp: SimpleCdpClient | null = null;
  try {
    const launched = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${vite.baseUrl}/__scoped_syswin.html`,
      windowSize: '1280,800',
      prefix: 'hi0-scoped-syswin-test-',
    });
    cleanupChrome = launched.cleanup;
    cdp = await SimpleCdpClient.connect(launched.pageWebSocketUrl);
    await cdp.send('Runtime.enable');

    await waitFor(
      () => cdp!.eval<boolean>('Boolean(window.__scopedSyswinTest)'),
      (ready) => ready === true,
      10_000,
    );

    const getState = () =>
      cdp!.eval<{
        focused: string;
        libraryOpen: boolean;
        libraryCardMenuOpen: boolean;
        workbenchOpen: boolean;
        wbMenuOpen: boolean;
        wbInspectorOpen: boolean;
        quickLookOpen: boolean;
        quickLookIdx: number;
        activityOpen: boolean;
        activitySearchCount: number;
        activityRailToggles: number;
        standaloneInspectorOpen: boolean;
        activeId: string | null;
        activeWindow: string | null;
      }>('window.__scopedSyswinTest.getState()');

    // Ensure artifacts-library is explicitly raised to topmost and focused before testing
    await cdp.eval(`window.__scopedSyswinTest.raiseWindow('artifacts-library')`);
    await waitFor(getState, (s) => s.focused === 'artifacts-library' && s.activeWindow === 'artifacts-library');

    // 1. ArrowRight while Artifacts Library is focused does NOT flip background Quick Look
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true, bubbles: true }))`);
    assert.equal((await getState()).quickLookIdx, 1, 'Background Quick Look must ignore ArrowRight');

    // 2. Ctrl+F focuses Artifacts Library search and does NOT trigger background Activity search
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true, bubbles: true }))`);
    const afterCtrlF = await waitFor(getState, (s) => s.activeId === 'library-search');
    assert.equal(afterCtrlF.activeId, 'library-search');
    assert.equal(afterCtrlF.activitySearchCount, 0, 'Background Activity must ignore Ctrl+F');

    // 3. Ctrl+B does NOT toggle background Activity rail
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true, bubbles: true }))`);
    assert.equal((await getState()).activityRailToggles, 0, 'Background Activity must ignore Ctrl+B');

    // 4. First Escape closes Artifacts Library card menu; background Workbench toolbar menu & inspector stay open
    await cdp.pressKey('Escape');
    const afterEsc1 = await waitFor(getState, (s) => s.libraryCardMenuOpen === false);
    assert.equal(afterEsc1.libraryCardMenuOpen, false);
    assert.equal(afterEsc1.libraryOpen, true);
    assert.equal(afterEsc1.wbMenuOpen, true, 'Background Workbench toolbar menu must stay open');
    assert.equal(afterEsc1.wbInspectorOpen, true, 'Background Workbench inspector drawer must stay open');

    // 5. Second Escape closes Artifacts Library window; background Workbench drawer & menu STILL stay open
    await cdp.pressKey('Escape');
    const afterEsc2 = await waitFor(getState, (s) => s.libraryOpen === false);
    assert.equal(afterEsc2.libraryOpen, false);
    assert.equal(afterEsc2.wbMenuOpen, true);
    assert.equal(afterEsc2.wbInspectorOpen, true);

    // 6. Focus Quick Look on top: ArrowRight flips preview; Ctrl+F does not steal focus
    await cdp.eval(`window.__scopedSyswinTest.raiseWindow('quick-look')`);
    await waitFor(getState, (s) => s.activeWindow === 'quick-look');
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true, bubbles: true }))`);
    const afterQlArrow = await waitFor(getState, (s) => s.quickLookIdx === 2);
    assert.equal(afterQlArrow.quickLookIdx, 2, 'Focused topmost Quick Look must handle ArrowRight');

    // 7. Focus Activity on top: Ctrl+F triggers Activity search and Ctrl+B toggles rail via context
    await cdp.eval(`window.__scopedSyswinTest.raiseWindow('activity')`);
    await waitFor(getState, (s) => s.activeWindow === 'activity');
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true, bubbles: true }))`);
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true, bubbles: true }))`);
    const afterActivityKeys = await waitFor(
      getState,
      (s) => s.activitySearchCount === 1 && s.activityRailToggles === 1,
    );
    assert.equal(afterActivityKeys.activitySearchCount, 1);
    assert.equal(afterActivityKeys.activityRailToggles, 1);

    // 8. Focus Workbench on top: Escape dismisses toolbar menu (4250), then inspector (4248)
    await cdp.eval(`window.__scopedSyswinTest.raiseWindow('artifact-workbench:art-1')`);
    await waitFor(getState, (s) => s.activeWindow === 'artifact-workbench:art-1');
    await cdp.pressKey('Escape');
    const afterWbEsc1 = await waitFor(getState, (s) => s.wbMenuOpen === false);
    assert.equal(afterWbEsc1.wbMenuOpen, false);
    assert.equal(afterWbEsc1.wbInspectorOpen, true);

    await cdp.pressKey('Escape');
    const afterWbEsc2 = await waitFor(getState, (s) => s.wbInspectorOpen === false);
    assert.equal(afterWbEsc2.wbInspectorOpen, false);
    assert.equal(afterWbEsc2.workbenchOpen, true);

    // 9. Standalone inspector mounted outside any SystemWindow still dismisses on Escape
    await cdp.eval(`window.__scopedSyswinTest.openStandaloneInspector()`);
    await waitFor(getState, (s) => s.standaloneInspectorOpen === true);
    await cdp.pressKey('Escape');
    const afterStandaloneEsc = await waitFor(getState, (s) => s.standaloneInspectorOpen === false);
    assert.equal(afterStandaloneEsc.standaloneInspectorOpen, false);
  } finally {
    cdp?.close();
    cleanupChrome?.();
    await vite.close();
  }
});
