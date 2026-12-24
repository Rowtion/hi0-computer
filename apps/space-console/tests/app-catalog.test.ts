import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WindowEntry } from 'wland/client';
import {
  computeDockApps,
  DEFAULT_GUEST_APPS,
  filterLauncherApps,
  findMatchingWindows,
  formatAppTitle,
  isDesktopGuiApp,
  matchesLauncherTab,
  resolveUnifiedAppCategory,
  resolveWindowAppBadge,
  type GuestAppInfo,
} from '../src/app-catalog';

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeWindow(overrides: Partial<WindowEntry>): WindowEntry {
  return {
    key: 'w-1',
    conn: 1,
    surface: 1,
    appId: 'chromium',
    title: 'Chromium',
    pid: 100,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    focused: false,
    minimized: false,
    maximized: false,
    fullscreen: false,
    visible: true,
    raise() {},
    restore() {},
    minimize() {},
    close() {},
    setMaximized() {},
    setFullscreen() {},
    setVisible() {},
    ...overrides,
  } as unknown as WindowEntry;
}

const SAMPLE_APPS: GuestAppInfo[] = [
  {
    id: 'chromium',
    title: 'Chromium',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
  {
    id: 'foot',
    title: 'Terminal',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
  {
    id: 'gimp',
    title: 'GIMP',
    kind: 'desktop',
    category: 'graphics',
    installed: false,
    preinstalled: false,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'inkscape',
    title: 'Inkscape',
    kind: 'desktop',
    category: 'graphics',
    installed: true,
    preinstalled: false,
    running: true,
    pid: 4242,
    pinnedInDock: false,
  },
  {
    id: 'blender',
    title: 'Blender',
    kind: 'desktop',
    category: 'create',
    installed: true,
    preinstalled: false,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'git',
    title: 'Git',
    kind: 'cli',
    category: 'dev',
    installed: true,
    preinstalled: false,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'ffmpeg',
    title: 'FFmpeg',
    kind: 'cli',
    category: 'media',
    installed: true,
    preinstalled: false,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'footclient',
    title: 'Foot Client',
    kind: 'desktop',
    installed: true,
    preinstalled: false,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
];

test('DEFAULT_GUEST_APPS contains only minimal built-ins (chromium + foot)', () => {
  assert.deepEqual(
    DEFAULT_GUEST_APPS.map((a) => a.id),
    ['chromium', 'foot'],
  );
});

test('isDesktopGuiApp excludes CLI tools, legacy webapp entries, and footclient helper entries', () => {
  assert.equal(isDesktopGuiApp({ id: 'ffmpeg', kind: 'cli' }), false);
  assert.equal(isDesktopGuiApp({ id: 'git', kind: 'cli' }), false);
  assert.equal(isDesktopGuiApp({ id: 'footclient', kind: 'desktop' }), false);
  assert.equal(isDesktopGuiApp({ id: 'foot-server', kind: 'desktop' }), false);
  assert.equal(
    isDesktopGuiApp({ id: 'legacy-web', kind: 'webapp' as unknown as GuestAppInfo['kind'] }),
    false,
  );
  assert.equal(isDesktopGuiApp({ id: 'foot', kind: 'builtin' }), true);
  assert.equal(isDesktopGuiApp({ id: 'inkscape', kind: 'desktop' }), true);
});

test('computeDockApps includes pinned builtins plus running GUI apps only and never leaks CLI tools', () => {
  const blenderWin = makeWindow({
    key: 'w-blender',
    appId: 'org.blender.Blender',
    title: 'Blender',
  });
  const dock = computeDockApps(SAMPLE_APPS, [blenderWin]);

  assert.deepEqual(
    dock.map((item) => item.id),
    ['chromium', 'foot', 'inkscape', 'blender'],
  );
  assert.equal(
    dock.some((item) => item.id === 'git' || item.id === 'ffmpeg'),
    false,
  );
});

test('matchesLauncherTab and filterLauncherApps display ONLY installed desktop GUI apps in default view and search', () => {
  const uninstalledGimp = SAMPLE_APPS.find((a) => a.id === 'gimp')!;
  const installedInkscape = SAMPLE_APPS.find((a) => a.id === 'inkscape')!;
  assert.equal(matchesLauncherTab(uninstalledGimp, 'all'), false);
  assert.equal(matchesLauncherTab(uninstalledGimp, 'installed'), false);
  assert.equal(matchesLauncherTab(installedInkscape, 'all'), true);
  assert.equal(matchesLauncherTab(installedInkscape, 'installed'), true);

  const all = filterLauncherApps(SAMPLE_APPS, 'all', '');
  assert.deepEqual(
    all.map((a) => a.id),
    ['inkscape', 'chromium', 'foot', 'blender'],
  );
  assert.equal(
    all.some((a) => !a.installed),
    false,
  );
  assert.equal(
    all.some((a) => a.kind === 'cli'),
    false,
  );
  assert.equal(
    all.some((a) => a.id === 'footclient'),
    false,
  );

  const installed = filterLauncherApps(SAMPLE_APPS, 'installed', '');
  assert.deepEqual(
    installed.map((a) => a.id),
    ['inkscape', 'chromium', 'foot', 'blender'],
  );

  // Searching for an uninstalled app MUST NOT surface phantom uninstalled catalog entries
  assert.deepEqual(filterLauncherApps(SAMPLE_APPS, 'all', 'gimp'), []);
  assert.deepEqual(filterLauncherApps(SAMPLE_APPS, 'installed', 'gimp'), []);

  // Searching for an installed dynamic .desktop app returns it cleanly
  assert.deepEqual(
    filterLauncherApps(SAMPLE_APPS, 'all', 'blend').map((a) => a.id),
    ['blender'],
  );

  // CLI tools never appear even when searched explicitly
  assert.deepEqual(filterLauncherApps(SAMPLE_APPS, 'all', 'ffmpeg'), []);
});

test('findMatchingWindows prioritizes Host GPU Browser (__hi0_browser__) and matches reverse-DNS appIds without cross-matching', () => {
  const hostBrowserWin = makeWindow({
    key: '__hi0_browser__',
    appId: 'chromium',
    title: 'Hi0 Browser',
  });
  const chromiumWin = makeWindow({
    key: 'w-chr',
    appId: 'chromium',
    title: 'Example Domain - Chromium',
  });
  const chromiumNotionTab = makeWindow({
    key: 'w-chr-n',
    appId: 'chromium',
    title: 'Workspace - Notion',
  });
  const footWin = makeWindow({ key: 'w-f', appId: 'foot', title: 'guiuser@hi0: ~/github-bot' });
  const inkscapeWin = makeWindow({
    key: 'w-ink',
    appId: 'org.inkscape.Inkscape',
    title: 'diagram.svg',
  });
  const blenderWin = makeWindow({
    key: 'w-bl',
    appId: 'org.blender.Blender',
    title: 'scene.blend',
  });

  const allWins = [
    chromiumWin,
    hostBrowserWin,
    chromiumNotionTab,
    footWin,
    inkscapeWin,
    blenderWin,
  ];

  // CLI git never matches anything
  assert.deepEqual(findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'git')!), []);

  // Host GPU Browser (__hi0_browser__) MUST be prioritized first for single browser Dock identity (D12)
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'chromium')!).map((w) => w.key),
    ['__hi0_browser__', 'w-chr', 'w-chr-n'],
  );

  // Reverse-DNS Linux appIds match dynamically discovered desktop apps even when titles omit app name
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'inkscape')!).map((w) => w.key),
    ['w-ink'],
  );
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'blender')!).map((w) => w.key),
    ['w-bl'],
  );
});

test('formatAppTitle localizes first-party system apps and preserves dynamic .desktop titles', () => {
  assert.equal(formatAppTitle({ id: 'chromium' }), 'Chromium');
  assert.equal(formatAppTitle({ id: 'files' }, 'zh-Hans'), '文件管理器');
  assert.equal(formatAppTitle({ id: 'files' }, 'en'), 'Files');
  assert.equal(formatAppTitle({ id: 'foot' }, 'zh-Hans'), '终端');
  assert.equal(formatAppTitle({ id: 'foot' }, 'en'), 'Terminal');
  assert.equal(formatAppTitle({ id: '__hi0_activity__' }, 'zh-Hans'), '活动');
  assert.equal(formatAppTitle({ id: '__hi0_activity__' }, 'en'), 'Activity');
  assert.equal(formatAppTitle({ id: '__hi0_settings__' }, 'zh-Hans'), '设置');
  assert.equal(formatAppTitle({ id: '__hi0_settings__' }, 'en'), 'Settings');
  assert.equal(formatAppTitle({ id: 'inkscape', title: 'Inkscape' }), 'Inkscape');
  assert.equal(formatAppTitle({ id: 'custom', title: 'My App' }), 'My App');
});

test('resolveWindowAppBadge resolves builtins, dynamic .desktop apps, LibreOffice dialogs, and generic fallback', () => {
  const inkDoc1 = resolveWindowAppBadge('org.inkscape.Inkscape', SAMPLE_APPS, 'logo.svg');
  const inkDoc2 = resolveWindowAppBadge('org.inkscape.Inkscape', SAMPLE_APPS, 'banner.svg');
  assert.deepEqual(inkDoc1, {
    id: 'inkscape',
    label: 'Inkscape',
    iconUrl: '/api/apps/inkscape/icon',
  });
  assert.deepEqual(inkDoc2, inkDoc1);

  const chromeLong = resolveWindowAppBadge(
    'chromium-browser',
    SAMPLE_APPS,
    'Very Long Webpage Title - GitHub - Chromium',
  );
  assert.deepEqual(chromeLong, {
    id: 'chromium',
    label: 'Chromium',
    iconUrl: '/api/apps/chromium/icon',
  });

  const term = resolveWindowAppBadge('foot', SAMPLE_APPS, 'guiuser@hi0:/workspace/downloads');
  assert.deepEqual(term, { id: 'foot', label: 'Terminal', iconUrl: '/api/apps/foot/icon' });

  // Any unmatched chrome-* window resolves cleanly to Chromium
  const chromeTab = resolveWindowAppBadge(
    'chrome-github.com__-Default',
    SAMPLE_APPS,
    'Issues · hi0',
  );
  assert.deepEqual(chromeTab, {
    id: 'chromium',
    label: 'Chromium',
    iconUrl: '/api/apps/chromium/icon',
  });

  // Generic LibreOffice modal dialogs (`soffice.bin`) disambiguate cleanly rather than matching Impress
  const loApps = [
    {
      id: 'libreoffice-impress',
      title: 'LibreOffice Impress',
      kind: 'desktop' as const,
      wmAppIds: ['libreoffice-impress', 'soffice.bin'],
    },
    {
      id: 'libreoffice-calc',
      title: 'LibreOffice Calc',
      kind: 'desktop' as const,
      wmAppIds: ['libreoffice-calc', 'soffice.bin'],
    },
  ];
  const calcDialog = resolveWindowAppBadge('soffice.bin', loApps, '2026.xlsx - LibreOffice Calc');
  assert.equal(calcDialog.id, 'libreoffice-calc');
  const neutralDialog = resolveWindowAppBadge('soffice.bin', loApps, 'Non-standard file format');
  assert.equal(neutralDialog.id, 'libreoffice-startcenter');
  assert.equal(neutralDialog.label, 'LibreOffice');

  // Empty appId & empty title falls back to localized generic label
  assert.deepEqual(resolveWindowAppBadge('', SAMPLE_APPS, '', 'en'), {
    id: 'window',
    label: 'App',
    iconUrl: null,
  });
  assert.deepEqual(resolveWindowAppBadge('', SAMPLE_APPS, '', 'zh-Hans'), {
    id: 'window',
    label: '应用',
    iconUrl: null,
  });
});

test('resolveUnifiedAppCategory unifies builtins, dynamic .desktop categories, and uncategorized apps into 5+1 categories', () => {
  assert.equal(resolveUnifiedAppCategory({ id: 'gimp', category: 'graphics' }), 'create');
  assert.equal(resolveUnifiedAppCategory({ id: 'blender', category: 'media' }), 'create');
  assert.equal(resolveUnifiedAppCategory({ id: 'obsidian', category: 'productivity' }), 'work');
  assert.equal(resolveUnifiedAppCategory({ id: 'foot', category: 'terminal' }), 'dev');
  assert.equal(resolveUnifiedAppCategory({ id: 'vscode', category: 'development' }), 'dev');
  assert.equal(resolveUnifiedAppCategory({ id: 'chromium' }), 'utility');
  assert.equal(resolveUnifiedAppCategory({ id: '__hi0_activity__' }), 'utility');
  assert.equal(resolveUnifiedAppCategory({ id: '__hi0_settings__' }), 'utility');
  // Sideloaded or user-registered app without known category gracefully falls back to "other"
  assert.equal(resolveUnifiedAppCategory({ id: 'my-custom-app' }), 'other');
  assert.equal(resolveUnifiedAppCategory({ id: 'agent-demo', category: 'desktop' }), 'other');
});

test('wmAppIds precisely match dynamically installed VS Code and Obsidian windows without false merges', () => {
  const installedApps: GuestAppInfo[] = [
    ...SAMPLE_APPS,
    {
      id: 'vscode',
      title: 'VS Code',
      kind: 'deb-url',
      wmAppIds: ['com.microsoft.VSCode', 'code'],
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
    {
      id: 'obsidian',
      title: 'Obsidian',
      kind: 'tarball',
      wmAppIds: ['md.obsidian.Obsidian', 'obsidian'],
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];
  const vscodeWin = makeWindow({
    key: 'w-vs',
    appId: 'com.microsoft.VSCode',
    title: 'workspace - Visual Studio Code',
  });
  const obsidianWin = makeWindow({ key: 'w-ob', appId: 'md.obsidian.Obsidian', title: 'Obsidian' });
  const all = [vscodeWin, obsidianWin];

  assert.deepEqual(
    findMatchingWindows(all, installedApps.find((a) => a.id === 'vscode')!).map((w) => w.key),
    ['w-vs'],
  );
  assert.deepEqual(
    findMatchingWindows(all, installedApps.find((a) => a.id === 'obsidian')!).map((w) => w.key),
    ['w-ob'],
  );
  assert.equal(resolveWindowAppBadge('com.microsoft.VSCode', installedApps).id, 'vscode');
  assert.equal(resolveWindowAppBadge('md.obsidian.Obsidian', installedApps).id, 'obsidian');
});

test('computeDockApps honors liveWindowsOnly, launchingIds, and openNativeAppIds', () => {
  // liveWindowsOnly immediately removes stale running apps once their window closes, while keeping launchingIds
  const dockAfterClose = computeDockApps(SAMPLE_APPS, [], undefined, {
    liveWindowsOnly: true,
    launchingIds: new Set(['blender']),
  });
  assert.deepEqual(
    dockAfterClose.map((item) => item.id),
    ['chromium', 'foot', 'blender'],
  );

  // openNativeAppIds includes open host-native apps (e.g. Activity) in the dynamic dock and drops them on close
  const appsWithNative: GuestAppInfo[] = [
    ...SAMPLE_APPS,
    {
      id: '__hi0_activity__',
      title: '活动',
      kind: 'builtin',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
      pinnedInDock: false,
    },
  ];
  const dockWithNativeOpen = computeDockApps(appsWithNative, [], undefined, {
    liveWindowsOnly: true,
    openNativeAppIds: new Set(['__hi0_activity__']),
  });
  assert.deepEqual(
    dockWithNativeOpen.map((item) => item.id),
    ['chromium', 'foot', '__hi0_activity__'],
  );
  const dockWithNativeClosed = computeDockApps(appsWithNative, [], new Set(['__hi0_activity__']), {
    liveWindowsOnly: true,
    openNativeAppIds: new Set(),
  });
  assert.deepEqual(
    dockWithNativeClosed.map((item) => item.id),
    ['chromium', 'foot', '__hi0_activity__'],
  );
});

test('space-console source has zero legacy store, capability-pack, or on-demand install remnants', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const iconSrc = readFileSync(resolve(consoleRoot, 'src/AppIcon.tsx'), 'utf8');
  const catalogSrc = readFileSync(resolve(consoleRoot, 'src/app-catalog.ts'), 'utf8');
  const extAccessSrc = readFileSync(
    resolve(consoleRoot, 'src/settings/ExternalAgentAccessRow.tsx'),
    'utf8',
  );

  assert.doesNotMatch(appSrc, /\/api\/apps\/install/);
  assert.doesNotMatch(appSrc, /\/api\/store/);
  assert.doesNotMatch(appSrc, /\/api\/capabilities/);
  assert.doesNotMatch(appSrc, /installingId|showInstallBadge|installOnDemandAria/);
  assert.match(appSrc, /\/api\/apps\/launch/);
  assert.match(appSrc, /\/api\/apps\/uninstall/);

  assert.doesNotMatch(iconSrc, /__hi0_store__|SystemStoreIcon|StoreVectorIcon/);
  assert.doesNotMatch(catalogSrc, /__hi0_store__|LAUNCHER_TABS|getLocalizedLauncherTabLabel/);
  assert.doesNotMatch(extAccessSrc, /\binstallApps\b/);
});
