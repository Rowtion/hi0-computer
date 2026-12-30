import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
    /class="hi0-syswin__ctrl hi0-syswin__ctrl--menu"[^>]*aria-label="Window actions"/,
    'Titlebar must render window actions trigger button with localized aria-label',
  );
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
