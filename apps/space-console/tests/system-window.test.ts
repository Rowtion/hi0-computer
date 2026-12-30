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
