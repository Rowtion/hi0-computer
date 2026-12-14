import assert from 'node:assert/strict';
import test from 'node:test';
import type { WindowEntry } from 'wland/client';
import {
  computeDockApps,
  filterLauncherApps,
  findMatchingWindows,
  formatAppTitle,
  isDesktopGuiApp,
  isValidDebianPackageName,
  resolveUnifiedAppCategory,
  resolveWindowAppBadge,
  type GuestAppInfo,
} from '../src/app-catalog';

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
    id: 'gnome-text-editor',
    title: 'Text Editor',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'celluloid',
    title: 'Videos',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: false,
  },
  {
    id: 'gimp',
    title: 'GIMP',
    kind: 'catalog',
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
    kind: 'catalog',
    category: 'graphics',
    installed: true,
    preinstalled: false,
    running: true,
    pid: 4242,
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

test('isDesktopGuiApp excludes CLI tools, legacy webapp entries, and footclient helper entries', () => {
  assert.equal(isDesktopGuiApp({ id: 'ffmpeg', kind: 'cli' }), false);
  assert.equal(isDesktopGuiApp({ id: 'git', kind: 'cli' }), false);
  assert.equal(isDesktopGuiApp({ id: 'footclient', kind: 'desktop' }), false);
  assert.equal(isDesktopGuiApp({ id: 'legacy-web', kind: 'webapp' as unknown as GuestAppInfo['kind'] }), false);
  assert.equal(isDesktopGuiApp({ id: 'foot', kind: 'builtin' }), true);
  assert.equal(isDesktopGuiApp({ id: 'gimp', kind: 'catalog' }), true);
});

test('computeDockApps includes pinned builtins plus running GUI apps only and never leaks CLI tools', () => {
  const gimpWin = makeWindow({ key: 'w-gimp', appId: 'gimp-2.10', title: 'GNU Image Manipulation Program' });
  const dock = computeDockApps(SAMPLE_APPS, [gimpWin]);

  assert.deepEqual(
    dock.map((item) => item.id),
    ['chromium', 'foot', 'gimp', 'inkscape'],
  );
  assert.equal(dock.some((item) => item.id === 'git' || item.id === 'ffmpeg'), false);
});

test('filterLauncherApps excludes CLI tools and footclient across all tabs and search', () => {
  const all = filterLauncherApps(SAMPLE_APPS, 'all', '');
  assert.equal(all.some((a) => a.kind === 'cli'), false);
  assert.equal(all.some((a) => a.id === 'footclient'), false);

  const installed = filterLauncherApps(SAMPLE_APPS, 'installed', '');
  assert.equal(installed.some((a) => a.id === 'gimp'), false);
  assert.equal(installed.some((a) => a.id === 'ffmpeg'), false);
  assert.equal(installed.some((a) => a.id === 'git'), false);
  assert.equal(installed.some((a) => a.id === 'inkscape'), true);

  const catalog = filterLauncherApps(SAMPLE_APPS, 'catalog', '');
  assert.deepEqual(
    catalog.map((a) => a.id),
    ['inkscape', 'gimp'],
  );

  const searchGimp = filterLauncherApps(SAMPLE_APPS, 'all', 'gimp');
  assert.deepEqual(
    searchGimp.map((a) => a.id),
    ['gimp'],
  );

  assert.deepEqual(filterLauncherApps(SAMPLE_APPS, 'all', 'ffmpeg'), []);
});

test('findMatchingWindows prioritizes Host GPU Browser (__hi0_browser__) and matches GNOME reverse-DNS appIds without cross-matching', () => {
  const hostBrowserWin = makeWindow({ key: '__hi0_browser__', appId: 'chromium', title: 'Hi0 Browser' });
  const chromiumWin = makeWindow({ key: 'w-chr', appId: 'chromium', title: 'Example Domain - Chromium' });
  const chromiumNotionTab = makeWindow({
    key: 'w-chr-n',
    appId: 'chromium',
    title: 'Workspace - Notion',
  });
  const footWin = makeWindow({ key: 'w-f', appId: 'foot', title: 'guiuser@hi0: ~/github-bot' });
  const editorWin = makeWindow({ key: 'w-ed', appId: 'org.gnome.TextEditor', title: 'notes.md' });
  const celluloidWin = makeWindow({
    key: 'w-vid',
    appId: 'io.github.celluloid_player.Celluloid',
    title: 'demo.mp4',
  });

  const allWins = [
    chromiumWin,
    hostBrowserWin,
    chromiumNotionTab,
    footWin,
    editorWin,
    celluloidWin,
  ];

  // CLI git never matches anything (especially not GitHub!)
  assert.deepEqual(findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'git')!), []);

  // Host GPU Browser (__hi0_browser__) MUST be prioritized first for single browser Dock identity (D12)
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'chromium')!).map((w) => w.key),
    ['__hi0_browser__', 'w-chr', 'w-chr-n'],
  );

  // GNOME 48 reverse-DNS appIds match even when titles don't mention the app name
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'gnome-text-editor')!).map((w) => w.key),
    ['w-ed'],
  );
  assert.deepEqual(
    findMatchingWindows(allWins, SAMPLE_APPS.find((a) => a.id === 'celluloid')!).map((w) => w.key),
    ['w-vid'],
  );
});

test('formatAppTitle and validators handle edge cases cleanly', () => {
  assert.equal(formatAppTitle({ id: 'chromium' }), 'Chromium');
  assert.equal(formatAppTitle({ id: 'files' }, 'zh-Hans'), '文件管理器');
  assert.equal(formatAppTitle({ id: 'foot' }, 'zh-Hans'), '终端');
  assert.equal(formatAppTitle({ id: 'eog' }, 'zh-Hans'), '预览');
  assert.equal(formatAppTitle({ id: 'custom', title: 'My App' }), 'My App');

  assert.equal(isValidDebianPackageName('htop'), true);
  assert.equal(isValidDebianPackageName('libgtk-3-0'), true);
  assert.equal(isValidDebianPackageName('g++'), true);
  assert.equal(isValidDebianPackageName('bad pkg; rm -rf /'), false);
  assert.equal(isValidDebianPackageName('-invalid'), false);
});

test('resolveWindowAppBadge pins static App icon & label regardless of dynamic window title', () => {
  const editorDoc1 = resolveWindowAppBadge('org.gnome.TextEditor', SAMPLE_APPS, 'notes.md');
  const editorDoc2 = resolveWindowAppBadge('org.gnome.TextEditor', SAMPLE_APPS, 'readme.txt');
  assert.deepEqual(editorDoc1, { id: 'gnome-text-editor', label: 'Text Editor', iconUrl: '/api/apps/gnome-text-editor/icon' });
  assert.deepEqual(editorDoc2, editorDoc1);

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

  // Any unmatched chrome-* window resolves cleanly to Chromium rather than spawning synthetic WebApp badges
  const chromeTab = resolveWindowAppBadge('chrome-github.com__-Default', SAMPLE_APPS, 'Issues · hi0');
  assert.deepEqual(chromeTab, {
    id: 'chromium',
    label: 'Chromium',
    iconUrl: '/api/apps/chromium/icon',
  });

  // Generic LibreOffice modal dialogs (`soffice.bin`) disambiguate cleanly rather than matching Impress
  const loApps = [
    { id: 'libreoffice-impress', title: 'LibreOffice Impress', kind: 'desktop' as const, wmAppIds: ['libreoffice-impress', 'soffice.bin'] },
    { id: 'libreoffice-calc', title: 'LibreOffice Calc', kind: 'desktop' as const, wmAppIds: ['libreoffice-calc', 'soffice.bin'] },
  ];
  const calcDialog = resolveWindowAppBadge('soffice.bin', loApps, '2026.xlsx - LibreOffice Calc');
  assert.equal(calcDialog.id, 'libreoffice-calc');
  const neutralDialog = resolveWindowAppBadge('soffice.bin', loApps, 'Non-standard file format');
  assert.equal(neutralDialog.id, 'libreoffice-startcenter');
  assert.equal(neutralDialog.label, 'LibreOffice');
});

test('resolveUnifiedAppCategory unifies store, builtin, sideloaded .desktop, and uncategorized apps into 5+1 categories', () => {
  assert.equal(resolveUnifiedAppCategory({ id: 'gimp', category: 'graphics' }), 'create');
  assert.equal(resolveUnifiedAppCategory({ id: 'celluloid', category: 'media' }), 'create');
  assert.equal(resolveUnifiedAppCategory({ id: 'obsidian', category: 'productivity' }), 'work');
  assert.equal(resolveUnifiedAppCategory({ id: 'gnome-text-editor' }), 'work');
  assert.equal(resolveUnifiedAppCategory({ id: 'foot', category: 'terminal' }), 'dev');
  assert.equal(resolveUnifiedAppCategory({ id: 'vscode', category: 'development' }), 'dev');
  assert.equal(resolveUnifiedAppCategory({ id: 'chromium' }), 'utility');
  assert.equal(resolveUnifiedAppCategory({ id: '__hi0_store__' }), 'utility');
  // Sideloaded or Agent-built app without known category gracefully falls back to "other"
  assert.equal(resolveUnifiedAppCategory({ id: 'my-custom-app' }), 'other');
  assert.equal(resolveUnifiedAppCategory({ id: 'agent-demo', category: 'desktop' }), 'other');
});

test('StoreAppSpecV2 wmAppIds precisely match VS Code, Obsidian, and btop windows without false merges', () => {
  const storeApps: GuestAppInfo[] = [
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
    {
      id: 'btop',
      title: 'btop 性能监控',
      kind: 'catalog',
      wmAppIds: ['hi0-btop'],
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];
  const vscodeWin = makeWindow({ key: 'w-vs', appId: 'com.microsoft.VSCode', title: 'workspace - Visual Studio Code' });
  const obsidianWin = makeWindow({ key: 'w-ob', appId: 'md.obsidian.Obsidian', title: 'Obsidian' });
  const btopWin = makeWindow({ key: 'w-btop', appId: 'hi0-btop', title: 'btop' });
  const all = [vscodeWin, obsidianWin, btopWin];

  assert.deepEqual(findMatchingWindows(all, storeApps.find((a) => a.id === 'vscode')!).map((w) => w.key), ['w-vs']);
  assert.deepEqual(findMatchingWindows(all, storeApps.find((a) => a.id === 'obsidian')!).map((w) => w.key), ['w-ob']);
  assert.deepEqual(findMatchingWindows(all, storeApps.find((a) => a.id === 'btop')!).map((w) => w.key), ['w-btop']);
  assert.equal(resolveWindowAppBadge('com.microsoft.VSCode', storeApps).id, 'vscode');
  assert.equal(resolveWindowAppBadge('md.obsidian.Obsidian', storeApps).id, 'obsidian');
  assert.equal(resolveWindowAppBadge('hi0-btop', storeApps).id, 'btop');
});

test('local-service windows keep dedicated badges while browser tabs resolve to Chromium', () => {
  const appsWithLocalService: GuestAppInfo[] = [
    ...SAMPLE_APPS,
    {
      id: 'marimo',
      title: 'marimo',
      kind: 'catalog',
      wmAppIds: ['chrome-127.0.0.1__-Default', 'marimo'],
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];

  const marimoBadge = resolveWindowAppBadge('chrome-127.0.0.1__-Default', appsWithLocalService, 'marimo');
  assert.equal(marimoBadge.id, 'marimo');

  // Chromium's own browser tab stays Chromium
  const tabBadge = resolveWindowAppBadge('chrome-127.0.0.1__browser_t_t1-Default', appsWithLocalService, 'Example Domain');
  assert.equal(tabBadge.id, 'chromium');

  // liveWindowsOnly immediately removes stale running apps once their window closes, while keeping launchingIds
  const dockAfterClose = computeDockApps(SAMPLE_APPS, [], undefined, {
    liveWindowsOnly: true,
    launchingIds: new Set(['gimp']),
  });
  assert.deepEqual(
    dockAfterClose.map((item) => item.id),
    ['chromium', 'foot', 'gimp'],
  );

  // openNativeAppIds includes open host-native apps (e.g. notes, preview, passwords) in the dynamic dock and drops them on close
  const appsWithNative: GuestAppInfo[] = [
    ...SAMPLE_APPS,
    {
      id: 'gnome-text-editor',
      title: '文本编辑',
      kind: 'builtin',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
      pinnedInDock: false,
    },
    {
      id: '__hi0_activity__',
      title: '活动中心',
      kind: 'catalog',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
      pinnedInDock: false,
    },
  ];
  const dockWithNativeOpen = computeDockApps(appsWithNative, [], undefined, {
    liveWindowsOnly: true,
    openNativeAppIds: new Set(['gnome-text-editor', '__hi0_activity__']),
  });
  assert.deepEqual(
    dockWithNativeOpen.map((item) => item.id),
    ['chromium', 'foot', 'gnome-text-editor', '__hi0_activity__'],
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
