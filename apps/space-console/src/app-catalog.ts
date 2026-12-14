import type { WindowEntry } from 'wland/client';
import { t, tDynamic, type LocaleId, type MessageKey } from './i18n';

export type GuestAppKind =
  | 'builtin'
  | 'catalog'
  | 'desktop'
  | 'cli'
  | 'apt'
  | 'deb-url'
  | 'tarball'
  | 'local-service';

export interface GuestAppInfo {
  id: string;
  title?: string;
  kind?: GuestAppKind;
  category?: string;
  description?: string;
  url?: string;
  wmAppIds?: string[];
  installedSizeMB?: number;
  installed: boolean;
  preinstalled: boolean;
  running: boolean;
  pid: number | null;
  pinnedInDock?: boolean;
}

export type UnifiedAppCategory = 'create' | 'work' | 'game' | 'dev' | 'utility' | 'other';

export const CORE_APP_CATEGORIES: ReadonlyArray<{
  id: Exclude<UnifiedAppCategory, 'other'>;
  label: string;
}> = [
  { id: 'create', label: '创作' },
  { id: 'work', label: '工作' },
  { id: 'game', label: '游戏' },
  { id: 'dev', label: '开发' },
  { id: 'utility', label: '工具' },
];

export const UNIFIED_CATEGORY_LABELS: Record<UnifiedAppCategory, string> = {
  create: '创作',
  work: '工作',
  game: '游戏',
  dev: '开发',
  utility: '工具',
  other: '其他',
};

export function getLocalizedCategoryLabel(
  category: UnifiedAppCategory,
  localeOverride?: LocaleId,
): string {
  return tDynamic(`catalog.category.${category}`, UNIFIED_CATEGORY_LABELS[category], undefined, localeOverride);
}

const CATEGORY_ALIAS_MAP: Record<string, UnifiedAppCategory> = {
  create: 'create',
  creative: 'create',
  design: 'create',
  graphics: 'create',
  media: 'create',
  audiovideo: 'create',
  audio: 'create',
  video: 'create',
  photography: 'create',
  work: 'work',
  productivity: 'work',
  office: 'work',
  docs: 'work',
  editor: 'work',
  texteditor: 'work',
  notes: 'work',
  game: 'game',
  games: 'game',
  dev: 'dev',
  developer: 'dev',
  development: 'dev',
  ide: 'dev',
  science: 'dev',
  terminal: 'dev',
  terminalemulator: 'dev',
  utility: 'utility',
  utilities: 'utility',
  system: 'utility',
  browser: 'utility',
  files: 'utility',
  network: 'utility',
  settings: 'utility',
  other: 'other',
};

const KNOWN_APP_CATEGORY_BY_ID: Record<string, UnifiedAppCategory> = {
  __hi0_activity__: 'utility',
  __hi0_store__: 'utility',
  __hi0_settings__: 'utility',
  chromium: 'utility',
  files: 'utility',
  galculator: 'utility',
  'gnome-calculator': 'utility',
  baobab: 'utility',
  'file-roller': 'utility',
  'gnome-system-monitor': 'utility',
  btop: 'utility',
  keepassxc: 'utility',
  foot: 'dev',
  vscode: 'dev',
  marimo: 'dev',
  jupyterlab: 'dev',
  dbeaver: 'dev',
  'gnome-text-editor': 'work',
  papers: 'work',
  'libreoffice-writer': 'work',
  'libreoffice-calc': 'work',
  obsidian: 'work',
  siyuan: 'work',
  zotero: 'work',
  okular: 'work',
  eog: 'create',
  loupe: 'create',
  celluloid: 'create',
  blender: 'create',
  losslesscut: 'create',
  gimp: 'create',
  inkscape: 'create',
  'libreoffice-impress': 'create',
};

/**
 * Resolves any app (Store-installed, system builtin, sideloaded Linux .desktop,
 * or Agent-built app) into the single OS-wide 5+1 category model.
 */
export function resolveUnifiedAppCategory(
  app: Pick<GuestAppInfo, 'id' | 'category'>,
): UnifiedAppCategory {
  const rawCat = (app.category ?? '').trim().toLowerCase();
  if (rawCat && rawCat in CATEGORY_ALIAS_MAP) {
    return CATEGORY_ALIAS_MAP[rawCat];
  }
  const byId = KNOWN_APP_CATEGORY_BY_ID[app.id.trim().toLowerCase()];
  if (byId) return byId;
  return 'other';
}

export type LauncherTab = 'all' | 'installed' | 'catalog';

export const LAUNCHER_TABS: ReadonlyArray<{ id: LauncherTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'installed', label: '已装' },
  { id: 'catalog', label: '应用目录' },
];

export function getLocalizedLauncherTabLabel(
  tab: LauncherTab,
  localeOverride?: LocaleId,
): string {
  const fallback = LAUNCHER_TABS.find((item) => item.id === tab)?.label ?? tab;
  return tDynamic(`catalog.tab.${tab}`, fallback, undefined, localeOverride);
}

const HIDDEN_DESKTOP_IDS = new Set([
  'footclient',
  'foot-server',
  'eog',
  'loupe',
  'papers',
  'file-roller',
  'org-gnome-fileroller',
  'hi0-app-installer',
]);

export const DEFAULT_GUEST_APPS: GuestAppInfo[] = [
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
    title: '终端',
    kind: 'builtin',
    installed: true,
    preinstalled: true,
    running: false,
    pid: null,
    pinnedInDock: true,
  },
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
];

export function isDesktopGuiApp(app: Pick<GuestAppInfo, 'id' | 'kind'>): boolean {
  if (app.kind === 'cli' || (app.kind as string | undefined) === 'webapp') return false;
  if (HIDDEN_DESKTOP_IDS.has(app.id.toLowerCase())) return false;
  return true;
}

export function formatAppTitle(
  app: Pick<GuestAppInfo, 'id' | 'title'>,
  localeOverride?: LocaleId,
): string {
  if (app.id === 'files') return t('catalog.app.files', undefined, localeOverride);
  if (app.id === 'foot' || app.id === 'terminal') return t('catalog.app.terminal', undefined, localeOverride);
  if (app.id === 'eog' || app.id === 'loupe' || app.id === 'papers' || app.id === 'preview') {
    return t('catalog.app.preview', undefined, localeOverride);
  }
  if (app.id === 'gnome-text-editor' || app.id === 'notes') {
    return t('catalog.app.textEditor', undefined, localeOverride);
  }
  if (app.id === 'celluloid' || app.id === 'videos') return t('catalog.app.videos', undefined, localeOverride);
  if (app.id === 'activity' || app.id === '__hi0_activity__') {
    return t('catalog.app.activity', undefined, localeOverride);
  }
  if (app.id === '__hi0_store__') return t('catalog.app.store', undefined, localeOverride);
  if (app.id === '__hi0_settings__') return t('catalog.app.settings', undefined, localeOverride);
  if (app.id === 'file-roller') return t('catalog.app.archiveManager', undefined, localeOverride);
  if (app.id === 'siyuan') return t('catalog.app.siyuan', undefined, localeOverride);
  if (app.id === 'gnome-calculator' || app.id === 'galculator') {
    return t('catalog.app.calculator', undefined, localeOverride);
  }
  const raw = app.title?.trim();
  if (raw) return raw;
  if (app.id === 'chromium') return 'Chromium';
  return app.id;
}

export function getLocalizedAppLabel(
  app: Pick<GuestAppInfo, 'id' | 'title'>,
  localeOverride?: LocaleId,
): string {
  return formatAppTitle(app, localeOverride);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasBoundaryToken(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(needle)}(?:$|[^a-z0-9])`, 'i');
  return re.test(haystack);
}

function compactToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function splitAppIdSegments(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[._\-\s/]+/)
    .filter(Boolean);
}

const HOST_BROWSER_WINDOW_KEY = '__hi0_browser__';

function isBuiltInChromiumWindowAppId(winAppId: string): boolean {
  return winAppId === 'chromium' || winAppId === 'chromium-browser';
}

function normalizeChromeAppId(winAppId: string): string {
  return winAppId.trim().toLowerCase().replace(/^chrome-www\./, 'chrome-');
}

export function findMatchingWindows(
  windows: readonly WindowEntry[],
  app: string | Pick<GuestAppInfo, 'id' | 'title' | 'kind' | 'url' | 'wmAppIds'>,
): WindowEntry[] {
  const appId = typeof app === 'string' ? app : app.id;
  const appTitle = typeof app === 'string' ? undefined : app.title;
  const kind = typeof app === 'string' ? undefined : app.kind;
  const wmAppIds =
    typeof app === 'string'
      ? []
      : (app.wmAppIds ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean);

  if (kind === 'cli') return [];

  const idNeedle = appId.trim().toLowerCase();
  if (!idNeedle) return [];
  const compactId = compactToken(idNeedle);
  const titleNeedle = appTitle?.trim().toLowerCase() || '';

  const matched = windows.filter((w) => {
    const winAppId = w.appId.trim().toLowerCase();
    const winTitle = w.title.trim().toLowerCase();

    if (winAppId && wmAppIds.length > 0 && wmAppIds.includes(winAppId)) {
      return true;
    }

    if (idNeedle === 'chromium') {
      return w.key === HOST_BROWSER_WINDOW_KEY || isBuiltInChromiumWindowAppId(winAppId);
    }

    if (winAppId) {
      if (winAppId === idNeedle) return true;
      const winSegments = splitAppIdSegments(winAppId);
      if (winSegments.includes(idNeedle)) return true;
      const compactWin = compactToken(winAppId);
      if (compactId.length >= 4 && compactWin.endsWith(compactId)) return true;
      return false;
    }

    if (idNeedle.length >= 3 && hasBoundaryToken(winTitle, idNeedle)) return true;
    if (titleNeedle.length >= 3 && hasBoundaryToken(winTitle, titleNeedle)) return true;
    return false;
  });

  if (idNeedle === 'chromium' && matched.length > 1) {
    // Always prioritize the single Host GPU Browser window (__hi0_browser__) so no stray
    // Wayland Chromium window can ever hijack Dock clicks, Launchpad, or Handoff focus.
    matched.sort((a, b) => {
      const aHost = a.key === HOST_BROWSER_WINDOW_KEY ? 0 : 1;
      const bHost = b.key === HOST_BROWSER_WINDOW_KEY ? 0 : 1;
      return aHost - bHost;
    });
  }
  return matched;
}

export function isPinnedDockApp(app: GuestAppInfo): boolean {
  if (!isDesktopGuiApp(app)) return false;
  return Boolean(app.pinnedInDock) || app.id === 'chromium' || app.id === 'foot';
}

export interface ComputeDockAppsOptions {
  /** When true (Wayland stream connected), rely on real-time windows + launchingIds instead of polled app.running to avoid stale icons after close. */
  liveWindowsOnly?: boolean;
  /** App IDs currently launching so they appear immediately with a smooth bounce before their window maps. */
  launchingIds?: ReadonlySet<string>;
  /** App IDs currently open as first-party host-native windows (e.g. notes, preview, activity, guide). */
  openNativeAppIds?: ReadonlySet<string>;
}

export function computeDockApps(
  apps: readonly GuestAppInfo[],
  windows: readonly WindowEntry[],
  extraPinnedIds?: ReadonlySet<string>,
  options?: ComputeDockAppsOptions,
): GuestAppInfo[] {
  const guiApps = apps.filter(isDesktopGuiApp);
  const result: GuestAppInfo[] = [];
  const seen = new Set<string>();
  const liveOnly = Boolean(options?.liveWindowsOnly);
  const launchingIds = options?.launchingIds;
  const openNativeAppIds = options?.openNativeAppIds;

  for (const app of guiApps) {
    if (seen.has(app.id)) continue;
    if (isPinnedDockApp(app) || Boolean(extraPinnedIds?.has(app.id))) {
      seen.add(app.id);
      result.push(app);
    }
  }

  for (const app of guiApps) {
    if (seen.has(app.id)) continue;
    const hasLiveWindow = findMatchingWindows(windows, app).length > 0;
    const isLaunching = Boolean(launchingIds?.has(app.id));
    const hasNativeWindow = Boolean(openNativeAppIds?.has(app.id));
    const isRunning = liveOnly
      ? hasLiveWindow || isLaunching || hasNativeWindow
      : app.running || hasLiveWindow || isLaunching || hasNativeWindow;
    if (isRunning) {
      seen.add(app.id);
      result.push(app);
    }
  }

  return result;
}

export function matchesLauncherTab(app: GuestAppInfo, tab: LauncherTab, hasQuery = false): boolean {
  if (!isDesktopGuiApp(app)) return false;
  if (tab === 'all') return hasQuery ? true : app.installed;
  if (tab === 'installed') return app.installed;
  if (tab === 'catalog') {
    return (
      app.kind === 'catalog' ||
      app.kind === 'desktop' ||
      (!app.kind && !isPinnedDockApp(app))
    );
  }
  return true;
}

export function filterLauncherApps(
  apps: readonly GuestAppInfo[],
  tab: LauncherTab,
  query: string,
): GuestAppInfo[] {
  const q = query.trim().toLowerCase();
  const filtered = apps.filter((app) => {
    if (!matchesLauncherTab(app, tab, Boolean(q))) return false;
    if (!q) return true;
    const title = formatAppTitle(app).toLowerCase();
    const rawTitle = app.title?.trim().toLowerCase() ?? '';
    return (
      title.includes(q) ||
      rawTitle.includes(q) ||
      app.id.toLowerCase().includes(q) ||
      (app.category?.toLowerCase().includes(q) ?? false) ||
      (app.url?.toLowerCase().includes(q) ?? false) ||
      (app.description?.toLowerCase().includes(q) ?? false)
    );
  });

  const groupRank = (app: GuestAppInfo): number => {
    if (app.running) return 0;
    if (app.kind === 'builtin') return 1;
    if (app.installed) return 2;
    return 3;
  };

  return [...filtered].sort((a, b) => groupRank(a) - groupRank(b));
}

export interface WindowAppBadge {
  id: string;
  label: string;
  iconUrl: string | null;
  url?: string;
}

const KNOWN_WINDOW_APP_LABELS: Record<string, { id: string; label?: string; labelKey?: MessageKey }> = {
  chromium: { id: 'chromium', label: 'Chromium' },
  'chromium-browser': { id: 'chromium', label: 'Chromium' },
  foot: { id: 'foot', labelKey: 'catalog.app.terminal' },
  eog: { id: 'eog', labelKey: 'catalog.app.preview' },
  'org.gnome.eog': { id: 'eog', labelKey: 'catalog.app.preview' },
  'gnome-text-editor': { id: 'gnome-text-editor', labelKey: 'catalog.app.textEditor' },
  'org.gnome.texteditor': { id: 'gnome-text-editor', labelKey: 'catalog.app.textEditor' },
  papers: { id: 'eog', labelKey: 'catalog.app.preview' },
  'org.gnome.papers': { id: 'eog', labelKey: 'catalog.app.preview' },
  celluloid: { id: 'celluloid', labelKey: 'catalog.app.videos' },
  'io.github.celluloid_player.celluloid': { id: 'celluloid', labelKey: 'catalog.app.videos' },
  'org.gnome.fileroller': { id: 'file-roller', labelKey: 'catalog.app.archiveManager' },
  'file-roller': { id: 'file-roller', labelKey: 'catalog.app.archiveManager' },
  'com.microsoft.vscode': { id: 'vscode', label: 'VS Code' },
  'md.obsidian.obsidian': { id: 'obsidian', label: 'Obsidian' },
  'org.b3log.siyuan': { id: 'siyuan', labelKey: 'catalog.app.siyuan' },
  siyuan: { id: 'siyuan', labelKey: 'catalog.app.siyuan' },
  blender: { id: 'blender', label: 'Blender' },
  'org.blender.blender': { id: 'blender', label: 'Blender' },
  losslesscut: { id: 'losslesscut', label: 'LosslessCut' },
  'no.mifi.losslesscut': { id: 'losslesscut', label: 'LosslessCut' },
  zotero: { id: 'zotero', label: 'Zotero' },
  'org.zotero.zotero': { id: 'zotero', label: 'Zotero' },
  'org.inkscape.inkscape': { id: 'inkscape', label: 'Inkscape' },
  'org.gimp.gimp': { id: 'gimp', label: 'GIMP' },
  'gimp-3.0': { id: 'gimp', label: 'GIMP' },
  gimp: { id: 'gimp', label: 'GIMP' },
  'libreoffice-startcenter': { id: 'libreoffice-startcenter', label: 'LibreOffice' },
  'libreoffice-writer': { id: 'libreoffice-writer', label: 'LibreOffice Writer' },
  'libreoffice-calc': { id: 'libreoffice-calc', label: 'LibreOffice Calc' },
  'libreoffice-impress': { id: 'libreoffice-impress', label: 'LibreOffice Impress' },
  'org.kde.okular': { id: 'okular', label: 'Okular' },
  'gnome-calculator': { id: 'gnome-calculator', labelKey: 'catalog.app.calculator' },
  'org.gnome.calculator': { id: 'gnome-calculator', labelKey: 'catalog.app.calculator' },
  dbeaver: { id: 'dbeaver', label: 'DBeaver CE' },
  'chrome-127.0.0.1__-default': { id: 'marimo', label: 'marimo' },
  'chrome-127.0.0.1__lab-default': { id: 'jupyterlab', label: 'JupyterLab' },
};

function resolveKnownWindowLabel(
  entry: { id: string; label?: string; labelKey?: MessageKey },
  localeOverride?: LocaleId,
): string {
  if (entry.labelKey) return t(entry.labelKey, undefined, localeOverride);
  return entry.label ?? entry.id;
}

const HOSTNAME_TLD_SEGMENTS = new Set([
  'com',
  'org',
  'net',
  'io',
  'app',
  'dev',
  'ai',
  'co',
  'cn',
  'gov',
  'edu',
  'me',
  'gg',
  'tv',
  'xyz',
]);

const FILE_DIALOG_TITLE_RE =
  /^(open|open file|open files|choose|choose file|choose files|select|select file|select files|save|save as|save file|all files|upload)\b/i;

function humanizeAppId(raw: string): string {
  const clean = raw.trim();
  if (!clean) return 'App';
  let targetSegment = clean;
  if (clean.includes('.')) {
    const parts = clean.split('.').filter(Boolean);
    if (parts.length >= 2 && HOSTNAME_TLD_SEGMENTS.has(parts[parts.length - 1].toLowerCase())) {
      const withoutTld = parts.slice(0, -1);
      const meaningful = withoutTld.filter((p) => p.toLowerCase() !== 'www');
      targetSegment = meaningful[meaningful.length - 1] ?? withoutTld[withoutTld.length - 1] ?? clean;
    } else {
      targetSegment = parts[parts.length - 1] ?? clean;
    }
  }
  const words = targetSegment
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (words.length === 0) return 'App';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

export function resolveWindowAppBadge(
  winAppId: string,
  apps: readonly Pick<GuestAppInfo, 'id' | 'title' | 'kind' | 'url' | 'wmAppIds'>[],
  winTitle?: string,
  localeOverride?: LocaleId,
): WindowAppBadge {
  const rawAppId = (winAppId || '').trim();
  const lower = rawAppId.toLowerCase();
  const guiApps = apps.filter((a) => a.kind !== 'cli');

  // 0a. Generic LibreOffice modal dialogs report `soffice.bin`; disambiguate via title
  // so Calc save/format dialogs never inherit an arbitrary Impress/Writer badge.
  if (lower === 'soffice.bin' || lower === 'soffice') {
    const tLower = (winTitle || '').toLowerCase();
    const targetId =
      tLower.includes('calc') || tLower.includes('.xlsx') || tLower.includes('.ods') || tLower.includes('.csv')
        ? 'libreoffice-calc'
        : tLower.includes('writer') || tLower.includes('.docx') || tLower.includes('.odt')
          ? 'libreoffice-writer'
          : tLower.includes('impress') || tLower.includes('.pptx') || tLower.includes('.odp')
            ? 'libreoffice-impress'
            : 'libreoffice-startcenter';
    const matchedLo = guiApps.find((a) => a.id.toLowerCase() === targetId);
    if (matchedLo) {
      return {
        id: matchedLo.id,
        label: formatAppTitle(matchedLo, localeOverride),
        iconUrl: `/api/apps/${encodeURIComponent(matchedLo.id)}/icon`,
      };
    }
    const knownLo = KNOWN_WINDOW_APP_LABELS[targetId] ?? KNOWN_WINDOW_APP_LABELS['libreoffice-startcenter'];
    return {
      id: knownLo.id,
      label: resolveKnownWindowLabel(knownLo, localeOverride),
      iconUrl: `/api/apps/${encodeURIComponent(knownLo.id)}/icon`,
    };
  }

  // 0. Exact wmAppIds whitelist match (StoreAppSpecV2 canonical binding)
  if (lower) {
    const normLower = normalizeChromeAppId(lower);
    const exactWmMatch = guiApps.find((a) =>
      (a.wmAppIds ?? []).some((wm) => {
        const cleanWm = wm.trim().toLowerCase();
        return cleanWm === lower || (lower.startsWith('chrome-') && normalizeChromeAppId(cleanWm) === normLower);
      }),
    );
    if (exactWmMatch) {
      return {
        id: exactWmMatch.id,
        label: formatAppTitle(exactWmMatch, localeOverride),
        iconUrl: `/api/apps/${encodeURIComponent(exactWmMatch.id)}/icon`,
        ...(exactWmMatch.url ? { url: exactWmMatch.url } : {}),
      };
    }
  }

  // 1. Chromium & local-service Chromium windows (e.g. marimo, JupyterLab, browser tabs)
  if (lower.startsWith('chrome-')) {
    const knownChrome = KNOWN_WINDOW_APP_LABELS[lower];
    if (knownChrome) {
      return {
        id: knownChrome.id,
        label: resolveKnownWindowLabel(knownChrome, localeOverride),
        iconUrl: `/api/apps/${encodeURIComponent(knownChrome.id)}/icon`,
      };
    }
    const chromiumApp = guiApps.find((a) => a.id === 'chromium');
    return {
      id: 'chromium',
      label: chromiumApp ? formatAppTitle(chromiumApp, localeOverride) : 'Chromium',
      iconUrl: '/api/apps/chromium/icon',
    };
  }

  // 2. Direct / reverse-DNS / compact match against known GuestAppInfo entries
  if (lower) {
    const winSegments = splitAppIdSegments(lower);
    const compactWin = compactToken(lower);
    const matched =
      guiApps.find((a) => a.id.toLowerCase() === lower) ??
      guiApps.find((a) => {
        const idLower = a.id.toLowerCase();
        if (idLower === 'chromium' && (lower === 'chromium' || lower === 'chromium-browser')) {
          return true;
        }
        if (winSegments.includes(idLower)) return true;
        const compactId = compactToken(idLower);
        return compactId.length >= 4 && compactWin.endsWith(compactId);
      });

    if (matched) {
      return {
        id: matched.id,
        label: formatAppTitle(matched, localeOverride),
        iconUrl: `/api/apps/${encodeURIComponent(matched.id)}/icon`,
      };
    }

    const known = KNOWN_WINDOW_APP_LABELS[lower];
    if (known) {
      return {
        id: known.id,
        label: resolveKnownWindowLabel(known, localeOverride),
        iconUrl: `/api/apps/${encodeURIComponent(known.id)}/icon`,
      };
    }

    const cleanWinTitle = (winTitle || '').trim();
    if (
      lower.includes('portal') ||
      lower.includes('filechooser') ||
      (cleanWinTitle && FILE_DIALOG_TITLE_RE.test(cleanWinTitle))
    ) {
      return {
        id: 'file-chooser',
        label: cleanWinTitle ? cleanWinTitle.slice(0, 28) : 'File Dialog',
        iconUrl: null,
      };
    }

    const slug = lower.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'app';
    return {
      id: slug,
      label: humanizeAppId(rawAppId),
      iconUrl: `/api/apps/${encodeURIComponent(slug)}/icon`,
    };
  }

  // 3. Fallback only when Wayland appId is completely empty
  const fallbackTitle = (winTitle || '').trim();
  if (fallbackTitle) {
    const suffix = fallbackTitle.includes(' - ')
      ? fallbackTitle.split(' - ').pop()?.trim() || fallbackTitle
      : fallbackTitle;
    return { id: 'window', label: suffix.slice(0, 28), iconUrl: null };
  }
  return { id: 'window', label: t('catalog.app.generic', undefined, localeOverride), iconUrl: null };
}

export function isValidDebianPackageName(input: string): boolean {
  return /^[a-z0-9][a-z0-9+.-]{1,63}$/.test(input.trim());
}
