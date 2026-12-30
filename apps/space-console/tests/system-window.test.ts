import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RafScheduler } from '../src/window-layout';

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
