import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type {
  CompiledDesktopWidget,
  DesktopLayoutDefinition,
  DesktopShellStateDto,
  DesktopThemeContainerSync,
  DesktopThemeDefinition,
  DesktopWidgetEntry,
  HubServerEvent,
} from '@hi0/protocol';
import { isValidAppIconId, type ResolvedAppIcon } from '../app-icons.js';
import { transformArtifactScript } from '../artifacts/artifact-jsx.js';
import {
  DEFAULT_DESKTOP_STYLE_CSS,
  DEFAULT_DESKTOP_THEME_ID,
  DEFAULT_NORDIC_DARK_LAYOUT,
  DEFAULT_NORDIC_DARK_THEME,
  DEFAULT_VANTAGE_CLOCK_TSX,
} from './default-nordic-dark.js';

const WATCH_DEBOUNCE_MS = 50;
const SAFE_THEME_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_TOKEN_NAME_RE = /^--hi0-desk-[a-z0-9-]{1,48}$/;
const MAX_STYLE_CSS_BYTES = 128 * 1024;
const MAX_WIDGET_SOURCE_BYTES = 128 * 1024;
const MAX_CUSTOM_ICON_BYTES = 512 * 1024;
const WIDGET_EXPORT_DEFAULT_RE = /^[ \t]*export[ \t]+default[ \t]+/m;
const WIDGET_NAMED_EXPORT_RE =
  /^[ \t]*export[ \t]+((?:async[ \t]+)?(?:function|const|let|var|class)\b)/gm;

const CUSTOM_ICON_EXTS: ReadonlyArray<{ ext: string; contentType: string }> = [
  { ext: 'svg', contentType: 'image/svg+xml' },
  { ext: 'png', contentType: 'image/png' },
  { ext: 'webp', contentType: 'image/webp' },
];

const CUSTOM_ICON_ALIASES: Readonly<Record<string, readonly string[]>> = {
  chromium: ['chromium', 'chromium-browser', 'web-browser'],
  foot: ['foot', 'utilities-terminal', 'terminal'],
  thunar: ['thunar', 'org.xfce.thunar', 'system-file-manager'],
  files: ['files', 'system-file-manager', 'thunar', 'org.xfce.thunar'],
  folder: ['folder', 'folder-nordic', 'inode-directory'],
};

export interface DesktopThemeServiceOptions {
  getSpaceDir: () => string | null;
  broadcastControlEvent: (event: HubServerEvent) => void;
  nextSeq: () => number;
  syncContainerTheme?: (
    colorScheme: 'dark' | 'light',
    sync?: DesktopThemeContainerSync,
  ) => Promise<boolean>;
  clearAppIconCache?: () => Promise<void>;
}

function isConfinedPath(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/') && !rel.includes('\0'));
}

function safeReadUtf8(filePath: string, maxBytes: number): string | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function sanitizeThemeDefinition(
  raw: unknown,
  fallbackId: string,
): DesktopThemeDefinition {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const id =
    typeof rec.id === 'string' && SAFE_THEME_ID_RE.test(rec.id.trim())
      ? rec.id.trim()
      : fallbackId;
  const name =
    typeof rec.name === 'string' && rec.name.trim()
      ? rec.name.trim().slice(0, 64)
      : DEFAULT_NORDIC_DARK_THEME.name;
  const colorScheme = rec.colorScheme === 'light' ? 'light' : 'dark';

  const tokens: Record<string, string> = { ...DEFAULT_NORDIC_DARK_THEME.tokens };
  if (rec.tokens && typeof rec.tokens === 'object') {
    for (const [k, v] of Object.entries(rec.tokens as Record<string, unknown>)) {
      if (SAFE_TOKEN_NAME_RE.test(k) && typeof v === 'string' && v.trim().length > 0 && v.length <= 160) {
        tokens[k] = v.trim();
      }
    }
  }

  let containerSync: DesktopThemeContainerSync | undefined = DEFAULT_NORDIC_DARK_THEME.containerSync;
  if (rec.containerSync && typeof rec.containerSync === 'object') {
    const cs = rec.containerSync as Record<string, unknown>;
    const footPalette: Record<string, string> = {};
    if (cs.footPalette && typeof cs.footPalette === 'object') {
      for (const [k, v] of Object.entries(cs.footPalette as Record<string, unknown>)) {
        if (typeof v === 'string' && /^#?[0-9a-fA-F]{6}$/.test(v.trim())) {
          footPalette[k.trim().toLowerCase()] = v.trim().replace(/^#/, '').toLowerCase();
        }
      }
    }
    containerSync = {
      ...(typeof cs.gtkTheme === 'string' && cs.gtkTheme.trim() ? { gtkTheme: cs.gtkTheme.trim() } : {}),
      ...(typeof cs.iconTheme === 'string' && cs.iconTheme.trim() ? { iconTheme: cs.iconTheme.trim() } : {}),
      ...(typeof cs.cursorTheme === 'string' && cs.cursorTheme.trim()
        ? { cursorTheme: cs.cursorTheme.trim() }
        : {}),
      ...(Object.keys(footPalette).length > 0 ? { footPalette } : {}),
    };
  }

  return { id, name, colorScheme, tokens, containerSync };
}

function sanitizeLayoutDefinition(raw: unknown): DesktopLayoutDefinition {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawInsets =
    rec.stageInsets && typeof rec.stageInsets === 'object'
      ? (rec.stageInsets as Record<string, unknown>)
      : {};
  const top =
    typeof rawInsets.top === 'number' && Number.isFinite(rawInsets.top)
      ? Math.max(0, Math.min(160, Math.round(rawInsets.top)))
      : DEFAULT_NORDIC_DARK_LAYOUT.stageInsets.top;
  const bottom =
    typeof rawInsets.bottom === 'number' && Number.isFinite(rawInsets.bottom)
      ? Math.max(0, Math.min(160, Math.round(rawInsets.bottom)))
      : DEFAULT_NORDIC_DARK_LAYOUT.stageInsets.bottom;

  const rawTopBar =
    rec.topBar && typeof rec.topBar === 'object' ? (rec.topBar as Record<string, unknown>) : {};
  const height =
    typeof rawTopBar.height === 'number' && Number.isFinite(rawTopBar.height)
      ? Math.max(24, Math.min(56, Math.round(rawTopBar.height)))
      : DEFAULT_NORDIC_DARK_LAYOUT.topBar.height;
  const floating = typeof rawTopBar.floating === 'boolean' ? rawTopBar.floating : true;

  const rawDock =
    rec.dock && typeof rec.dock === 'object' ? (rec.dock as Record<string, unknown>) : {};
  const iconSize =
    typeof rawDock.iconSize === 'number' && Number.isFinite(rawDock.iconSize)
      ? Math.max(24, Math.min(56, Math.round(rawDock.iconSize)))
      : DEFAULT_NORDIC_DARK_LAYOUT.dock.iconSize;
  const pinnedApps = Array.isArray(rawDock.pinnedApps)
    ? rawDock.pinnedApps
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => {
          const trimmed = item.trim();
          return trimmed.toLowerCase() === 'files' ? 'thunar' : trimmed;
        })
        .slice(0, 16)
    : [...DEFAULT_NORDIC_DARK_LAYOUT.dock.pinnedApps];

  const widgets: DesktopWidgetEntry[] = Array.isArray(rec.widgets)
    ? rec.widgets
        .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
        .map((w) => ({
          id: typeof w.id === 'string' && w.id.trim() ? w.id.trim().slice(0, 64) : 'widget',
          file: typeof w.file === 'string' ? w.file.trim() : '',
          layer: (w.layer === 'overlay' ? 'overlay' : 'bottom') as 'bottom' | 'overlay',
          enabled: w.enabled !== false,
        }))
        .filter((w) => w.file.length > 0 && !w.file.includes('..'))
    : DEFAULT_NORDIC_DARK_LAYOUT.widgets.map((w) => ({ ...w }));

  return {
    stageInsets: { top, bottom },
    topBar: { height, floating },
    dock: { iconSize, pinnedApps },
    widgets,
  };
}

function adaptWidgetSourceForSandbox(source: string): string {
  return source
    .replace(WIDGET_EXPORT_DEFAULT_RE, 'var __Hi0DesktopWidget = ')
    .replace(WIDGET_NAMED_EXPORT_RE, '$1');
}

export class DesktopThemeService {
  private readonly options: DesktopThemeServiceOptions;
  private revision = 1;
  private iconRevision = 1;
  private watchedSpaceDir: string | null = null;
  private watchers: FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private lastContainerSyncFingerprint = '';
  private cachedState: DesktopShellStateDto | null = null;

  constructor(options: DesktopThemeServiceOptions) {
    this.options = options;
  }

  private getDesktopRoot(): string | null {
    const spaceDir = this.options.getSpaceDir();
    if (!spaceDir) return null;
    return join(resolve(spaceDir), '.desktop');
  }

  ensureInitialized(): string | null {
    const desktopRoot = this.getDesktopRoot();
    if (!desktopRoot) return null;

    const themeDir = join(desktopRoot, 'themes', DEFAULT_DESKTOP_THEME_ID);
    const widgetsDir = join(desktopRoot, 'widgets');
    const iconsDir = join(desktopRoot, 'icons');
    const iconThemesDir = join(desktopRoot, 'icon-themes');

    try {
      mkdirSync(themeDir, { recursive: true });
      mkdirSync(widgetsDir, { recursive: true });
      mkdirSync(iconsDir, { recursive: true });
      mkdirSync(iconThemesDir, { recursive: true });

      const activePath = join(desktopRoot, 'active.json');
      if (!existsSync(activePath)) {
        writeFileSync(
          activePath,
          `${JSON.stringify({ theme: DEFAULT_DESKTOP_THEME_ID }, null, 2)}\n`,
          'utf8',
        );
      }

      const stylePath = join(desktopRoot, 'style.css');
      if (!existsSync(stylePath)) {
        writeFileSync(stylePath, DEFAULT_DESKTOP_STYLE_CSS, 'utf8');
      }

      const clockPath = join(widgetsDir, 'vantage-clock.tsx');
      if (!existsSync(clockPath)) {
        writeFileSync(clockPath, DEFAULT_VANTAGE_CLOCK_TSX, 'utf8');
      }

      const themeJsonPath = join(themeDir, 'theme.json');
      if (!existsSync(themeJsonPath)) {
        writeFileSync(
          themeJsonPath,
          `${JSON.stringify(DEFAULT_NORDIC_DARK_THEME, null, 2)}\n`,
          'utf8',
        );
      }

      const layoutJsonPath = join(themeDir, 'layout.json');
      if (!existsSync(layoutJsonPath)) {
        writeFileSync(
          layoutJsonPath,
          `${JSON.stringify(DEFAULT_NORDIC_DARK_LAYOUT, null, 2)}\n`,
          'utf8',
        );
      }
    } catch {
      // Ignore initialization write errors on read-only workspaces
    }

    this.ensureWatchers(desktopRoot);
    return desktopRoot;
  }

  private buildStateFromDisk(desktopRoot: string | null): DesktopShellStateDto {
    if (!desktopRoot || !existsSync(desktopRoot)) {
      const compiledDefault = transformArtifactScript(
        'vantage-clock.tsx',
        adaptWidgetSourceForSandbox(DEFAULT_VANTAGE_CLOCK_TSX),
      );
      return {
        revision: this.revision,
        iconRevision: this.iconRevision,
        activeThemeId: DEFAULT_DESKTOP_THEME_ID,
        desktopDir: '.desktop',
        theme: DEFAULT_NORDIC_DARK_THEME,
        layout: DEFAULT_NORDIC_DARK_LAYOUT,
        styleCss: DEFAULT_DESKTOP_STYLE_CSS,
        widgets: [
          {
            id: 'vantage-clock',
            file: 'widgets/vantage-clock.tsx',
            layer: 'bottom',
            compiledCode: compiledDefault.ok ? compiledDefault.code : null,
            ...(compiledDefault.ok ? {} : { error: compiledDefault.error }),
          },
        ],
      };
    }

    const realRoot = realpathSync(desktopRoot);
    let activeThemeId = DEFAULT_DESKTOP_THEME_ID;
    const activeRaw = safeReadUtf8(join(realRoot, 'active.json'), 16 * 1024);
    if (activeRaw) {
      try {
        const parsed = JSON.parse(activeRaw) as Record<string, unknown>;
        if (typeof parsed.theme === 'string' && SAFE_THEME_ID_RE.test(parsed.theme.trim())) {
          activeThemeId = parsed.theme.trim();
        }
      } catch {
        // Fall back to default theme id
      }
    }

    const activeThemeDir = join(realRoot, 'themes', activeThemeId);
    const themeRaw = safeReadUtf8(join(activeThemeDir, 'theme.json'), 64 * 1024);
    let theme = DEFAULT_NORDIC_DARK_THEME;
    if (themeRaw) {
      try {
        theme = sanitizeThemeDefinition(JSON.parse(themeRaw), activeThemeId);
      } catch {
        theme = { ...DEFAULT_NORDIC_DARK_THEME, id: activeThemeId };
      }
    }

    const layoutRaw = safeReadUtf8(join(activeThemeDir, 'layout.json'), 64 * 1024);
    let layout = DEFAULT_NORDIC_DARK_LAYOUT;
    if (layoutRaw) {
      try {
        layout = sanitizeLayoutDefinition(JSON.parse(layoutRaw));
      } catch {
        layout = DEFAULT_NORDIC_DARK_LAYOUT;
      }
    }

    const styleCss = safeReadUtf8(join(realRoot, 'style.css'), MAX_STYLE_CSS_BYTES) ?? '';

    const widgets: CompiledDesktopWidget[] = [];
    for (const w of layout.widgets) {
      if (!w.enabled) continue;
      const widgetPath = resolve(realRoot, w.file);
      if (!isConfinedPath(realRoot, widgetPath)) {
        widgets.push({
          id: w.id,
          file: w.file,
          layer: w.layer,
          compiledCode: null,
          error: 'Widget path escapes .desktop directory.',
        });
        continue;
      }
      const source = safeReadUtf8(widgetPath, MAX_WIDGET_SOURCE_BYTES);
      if (source === null) {
        widgets.push({
          id: w.id,
          file: w.file,
          layer: w.layer,
          compiledCode: null,
          error: `Widget file unreadable: ${w.file}`,
        });
        continue;
      }
      const adapted = adaptWidgetSourceForSandbox(source);
      const result = transformArtifactScript(w.file, adapted);
      widgets.push({
        id: w.id,
        file: w.file,
        layer: w.layer,
        compiledCode: result.ok ? result.code : null,
        ...(result.ok ? {} : { error: result.error }),
      });
    }

    return {
      revision: this.revision,
      iconRevision: this.iconRevision,
      activeThemeId: theme.id,
      desktopDir: '.desktop',
      theme,
      layout,
      styleCss,
      widgets,
    };
  }

  getState(): DesktopShellStateDto {
    const root = this.ensureInitialized();
    if (!this.cachedState) {
      this.cachedState = this.buildStateFromDisk(root);
    }
    return this.cachedState;
  }

  /**
   * Resolves a user- or Agent-authored drop-in icon override directly from
   * `/workspace/.desktop/themes/<activeTheme>/icons/<id>.{svg,png,webp}` or
   * `/workspace/.desktop/icons/<id>.{svg,png,webp}` (zero container boot required).
   */
  resolveCustomIcon(iconId: string): ResolvedAppIcon | null {
    if (!isValidAppIconId(iconId)) return null;
    const desktopRoot = this.ensureInitialized();
    if (!desktopRoot || !existsSync(desktopRoot)) return null;

    let realRoot: string;
    try {
      realRoot = realpathSync(desktopRoot);
    } catch {
      return null;
    }

    const state = this.getState();
    const searchDirs = [
      join(realRoot, 'themes', state.activeThemeId, 'icons'),
      join(realRoot, 'icons'),
    ];
    const stems = CUSTOM_ICON_ALIASES[iconId.toLowerCase()] ?? [iconId];

    for (const dir of searchDirs) {
      if (!isConfinedPath(realRoot, dir) || !existsSync(dir)) continue;
      for (const stem of stems) {
        if (!isValidAppIconId(stem)) continue;
        for (const { ext, contentType } of CUSTOM_ICON_EXTS) {
          const candidate = join(dir, `${stem}.${ext}`);
          if (!isConfinedPath(realRoot, candidate) || !existsSync(candidate)) continue;
          try {
            const st = lstatSync(candidate);
            if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_CUSTOM_ICON_BYTES) {
              continue;
            }
            const data = readFileSync(candidate);
            if (data.byteLength > 0) {
              return { data, contentType, ext };
            }
          } catch {
            // Ignore unreadable candidate
          }
        }
      }
    }
    return null;
  }

  async syncContainerIfChanged(force = false): Promise<boolean> {
    const state = this.getState();
    const fingerprint = JSON.stringify({
      colorScheme: state.theme.colorScheme,
      containerSync: state.theme.containerSync ?? null,
    });
    if (!force && fingerprint === this.lastContainerSyncFingerprint) {
      return false;
    }
    let synced = true;
    if (this.options.syncContainerTheme) {
      synced = await this.options
        .syncContainerTheme(state.theme.colorScheme, state.theme.containerSync)
        .catch(() => false);
    }
    if (!synced) return false;
    this.lastContainerSyncFingerprint = fingerprint;
    if (this.options.clearAppIconCache) {
      await this.options.clearAppIconCache().catch(() => undefined);
    }
    this.iconRevision += 1;
    if (this.cachedState) {
      this.cachedState = { ...this.cachedState, iconRevision: this.iconRevision };
    }
    return true;
  }

  async reload(forceContainerSync = false): Promise<DesktopShellStateDto> {
    const root = this.ensureInitialized();
    this.revision += 1;
    this.cachedState = this.buildStateFromDisk(root);
    const syncedContainer = await this.syncContainerIfChanged(forceContainerSync);
    if (!syncedContainer) {
      if (this.options.clearAppIconCache) {
        await this.options.clearAppIconCache().catch(() => undefined);
      }
      this.iconRevision += 1;
      if (this.cachedState) {
        this.cachedState = { ...this.cachedState, iconRevision: this.iconRevision };
      }
    }
    if (root) {
      this.watchedSpaceDir = null;
      this.ensureWatchers(root);
    }
    const next = this.cachedState!;
    this.options.broadcastControlEvent({
      type: 'desktop.theme_updated',
      seq: this.options.nextSeq(),
      revision: next.revision,
      iconRevision: next.iconRevision,
      themeId: next.activeThemeId,
    });
    return next;
  }

  private scheduleHotReload(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.reload(false);
    }, WATCH_DEBOUNCE_MS);
  }

  private ensureWatchers(desktopRoot: string): void {
    if (this.watchedSpaceDir === desktopRoot && this.watchers.length > 0) return;
    this.stop();
    this.watchedSpaceDir = desktopRoot;

    const dirsToWatch = new Set<string>([desktopRoot]);
    for (const sub of ['widgets', 'icons', 'icon-themes']) {
      const subDir = join(desktopRoot, sub);
      if (existsSync(subDir)) dirsToWatch.add(subDir);
    }
    const themesDir = join(desktopRoot, 'themes');
    if (existsSync(themesDir)) {
      dirsToWatch.add(themesDir);
      try {
        for (const entry of readdirSync(themesDir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            const entryDir = join(themesDir, entry.name);
            dirsToWatch.add(entryDir);
            const entryIconsDir = join(entryDir, 'icons');
            if (existsSync(entryIconsDir)) dirsToWatch.add(entryIconsDir);
          }
        }
      } catch {
        // Ignore directory listing errors
      }
    }

    for (const dir of dirsToWatch) {
      try {
        const w = watch(dir, { persistent: false }, () => {
          this.scheduleHotReload();
        });
        w.on('error', () => {
          // Ignore transient watcher errors
        });
        this.watchers.push(w);
      } catch {
        // Ignore platforms or filesystems that cannot watch a directory
      }
    }
  }

  stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors
      }
    }
    this.watchers = [];
    this.watchedSpaceDir = null;
  }
}
