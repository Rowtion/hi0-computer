/**
 * Cross-layer contract for `/workspace/.desktop` (`~/.config/hi0-desktop`)
 * 5-layer hot-reloading desktop theme, layout, sandboxed widgets, and workspace files.
 */

export type DesktopThemeColorScheme = 'dark' | 'light';

export interface DesktopThemeContainerSync {
  gtkTheme?: string;
  iconTheme?: string;
  cursorTheme?: string;
  footPalette?: Record<string, string>;
}

export interface DesktopThemeDefinition {
  id: string;
  name: string;
  colorScheme: DesktopThemeColorScheme;
  wallpaper: string;
  tokens: Record<string, string>;
  containerSync?: DesktopThemeContainerSync;
}

export interface DesktopStageInsets {
  top: number;
  bottom: number;
}

export interface DesktopWidgetEntry {
  id: string;
  file: string;
  layer: 'bottom' | 'overlay';
  enabled: boolean;
}

export interface DesktopLayoutDefinition {
  stageInsets: DesktopStageInsets;
  topBar: {
    height: number;
    floating: boolean;
  };
  dock: {
    iconSize: number;
    pinnedApps: string[];
  };
  widgets: DesktopWidgetEntry[];
}

export interface CompiledDesktopWidget {
  id: string;
  file: string;
  layer: 'bottom' | 'overlay';
  compiledCode: string | null;
  error?: string;
}

export interface DesktopShellStateDto {
  revision: number;
  iconRevision: number;
  activeThemeId: string;
  desktopDir: string;
  theme: DesktopThemeDefinition;
  layout: DesktopLayoutDefinition;
  styleCss: string;
  wallpaperUrl: string | null;
  widgets: CompiledDesktopWidget[];
}

export interface DesktopFileEntryDto {
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  size: number;
  mtimeMs: number;
  ext: string;
}

export interface DesktopLinkedFolderSummaryDto {
  id: string;
  name: string;
  relPath: string;
  readOnly: boolean;
}

export interface DesktopFilesListingDto {
  dir: string;
  entries: DesktopFileEntryDto[];
  linkedFolders: DesktopLinkedFolderSummaryDto[];
}
