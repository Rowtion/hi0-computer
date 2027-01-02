/**
 * Cross-layer contract for `/workspace/.desktop` (`~/.config/hi0-desktop`)
 * 5-layer hot-reloading desktop theme, layout, and sandboxed widgets.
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
  widgets: CompiledDesktopWidget[];
}
