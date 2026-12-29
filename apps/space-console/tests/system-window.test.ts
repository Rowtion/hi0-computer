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
