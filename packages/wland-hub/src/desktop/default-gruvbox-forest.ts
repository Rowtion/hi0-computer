import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  DesktopLayoutDefinition,
  DesktopThemeDefinition,
} from '@hi0/protocol';

export const DEFAULT_DESKTOP_THEME_ID = 'gruvbox-forest';
export const DEFAULT_WALLPAPER_FILENAME = 'wallpaper.jpg';
export const BUNDLED_WALLPAPER_FILENAME = 'gruvbox-forest-wallpaper.jpg';

export const DEFAULT_GRUVBOX_FOREST_THEME: DesktopThemeDefinition = {
  id: DEFAULT_DESKTOP_THEME_ID,
  name: 'Gruvbox Forest',
  colorScheme: 'dark',
  wallpaper: DEFAULT_WALLPAPER_FILENAME,
  tokens: {
    '--hi0-desk-bg': '#1d1b19',
    '--hi0-desk-fg': '#ebdbb2',
    '--hi0-desk-fg-muted': '#bdae93',
    '--hi0-desk-fg-subtle': '#928374',
    '--hi0-desk-bar-bg': 'rgba(40, 32, 29, 0.80)',
    '--hi0-desk-bar-fg': '#ebdbb2',
    '--hi0-desk-bar-muted': '#d5c4a1',
    '--hi0-desk-bar-border': 'rgba(235, 219, 178, 0.08)',
    '--hi0-desk-bar-radius': '7px',
    '--hi0-desk-dock-bg': 'rgba(34, 29, 26, 0.86)',
    '--hi0-desk-dock-border': 'rgba(235, 219, 178, 0.10)',
    '--hi0-desk-dock-radius': '8px',
    '--hi0-desk-dock-dot': '#8ec07c',
    '--hi0-desk-dock-divider': 'rgba(235, 219, 178, 0.16)',
    '--hi0-desk-dock-tooltip-bg': 'rgba(28, 25, 23, 0.94)',
    '--hi0-desk-launcher-bg': 'rgba(28, 25, 23, 0.94)',
    '--hi0-desk-launcher-rail-bg': 'rgba(23, 21, 19, 0.96)',
    '--hi0-desk-launcher-border': 'rgba(235, 219, 178, 0.10)',
    '--hi0-desk-launcher-hover': 'rgba(60, 56, 54, 0.72)',
    '--hi0-desk-launcher-search-bg': 'rgba(24, 22, 20, 0.92)',
    '--hi0-desk-launcher-search-border': '#689d6a',
    '--hi0-desk-launcher-action-1': '#b8bb26',
    '--hi0-desk-launcher-action-2': '#fe8019',
    '--hi0-desk-launcher-action-3': '#fb4934',
    '--hi0-desk-launcher-radius': '6px',
    '--hi0-desk-win-bar-bg': '#242220',
    '--hi0-desk-win-bar-inactive-bg': '#1f1d1b',
    '--hi0-desk-win-bar-fg': '#ebdbb2',
    '--hi0-desk-win-bar-muted': '#a89984',
    '--hi0-desk-win-bar-border': 'rgba(235, 219, 178, 0.09)',
    '--hi0-desk-files-bg': '#211f1d',
    '--hi0-desk-files-sidebar-bg': '#272421',
    '--hi0-desk-files-surface': '#2d2926',
    '--hi0-desk-files-surface-hover': '#36322e',
    '--hi0-desk-files-border': 'rgba(235, 219, 178, 0.10)',
    '--hi0-desk-files-accent': '#8ec07c',
    '--hi0-desk-files-folder': '#d79921',
    '--hi0-desk-clock-fg': '#fbf1c7',
    '--hi0-desk-clock-sub-fg': 'rgba(235, 219, 178, 0.88)',
    '--hi0-desk-clock-shadow': '0 4px 24px rgba(16, 14, 12, 0.42)',
    '--hi0-desk-takeover-ai-bg': 'rgba(142, 192, 124, 0.16)',
    '--hi0-desk-takeover-ai-fg': '#b8bb26',
    '--hi0-desk-takeover-human-bg': 'rgba(250, 189, 47, 0.18)',
    '--hi0-desk-takeover-human-fg': '#fabd2f',
    '--hi0-desk-icon-bg-browser': '#458588',
    '--hi0-desk-icon-bg-terminal': '#3c3836',
    '--hi0-desk-icon-bg-files': '#d79921',
    '--hi0-desk-icon-bg-generic': '#504945',
  },
  containerSync: {
    gtkTheme: 'Colloid-Dark-Compact-Gruvbox',
    iconTheme: 'Gruvbox-Plus-Dark',
    cursorTheme: 'Bibata-Modern-Classic',
    footPalette: {
      foreground: 'ebdbb2',
      background: '1d2021',
      cursor: 'ebdbb2',
      'selection-background': '504945',
      'selection-foreground': 'fbf1c7',
      regular0: '282828',
      regular1: 'cc241d',
      regular2: '98971a',
      regular3: 'd79921',
      regular4: '458588',
      regular5: 'b16286',
      regular6: '689d6a',
      regular7: 'a89984',
      bright0: '928374',
      bright1: 'fb4934',
      bright2: 'b8bb26',
      bright3: 'fabd2f',
      bright4: '83a598',
      bright5: 'd3869b',
      bright6: '8ec07c',
      bright7: 'ebdbb2',
    },
  },
};

export const DEFAULT_GRUVBOX_FOREST_LAYOUT: DesktopLayoutDefinition = {
  stageInsets: {
    top: 40,
    bottom: 62,
  },
  topBar: {
    height: 28,
    floating: true,
  },
  dock: {
    iconSize: 34,
    pinnedApps: ['chromium', 'foot', 'files'],
  },
  widgets: [
    {
      id: 'vantage-clock',
      file: 'widgets/vantage-clock.tsx',
      layer: 'bottom',
      enabled: true,
    },
  ],
};

export const DEFAULT_DESKTOP_STYLE_CSS = `/* Hi0 Custom Desktop Overrides (/workspace/.desktop/style.css)
 * Edit this file to live-reload Zero's Computer styling without restarting.
 * Available CSS variables: --hi0-desk-bar-bg, --hi0-desk-dock-bg, --hi0-desk-clock-fg, etc.
 */
`;

export const DEFAULT_VANTAGE_CLOCK_TSX = `import React from 'react';

export default function VantageClockWidget() {
  const sdk = useDesktopSdk();
  const [now, setNow] = React.useState(() => new Date());

  React.useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(id);
  }, []);

  const hours = now.getHours();
  const displayHour = hours % 12 || 12;
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const timeText = \`\${displayHour}:\${minutes}\`;

  const isZh = sdk.locale === 'zh-Hans';
  const weekday = now.toLocaleDateString(isZh ? 'zh-CN' : 'en-US', { weekday: 'short' });
  const monthDay = now.toLocaleDateString(isZh ? 'zh-CN' : 'en-US', {
    month: 'long',
    day: 'numeric',
  });
  const dateText = isZh ? \`\${monthDay} \${weekday}\` : \`\${weekday} \${monthDay}\`;
  const tempLabel = sdk.ambient?.temperatureLabel || '24.5°';
  const humidityLabel = sdk.ambient?.humidityLabel || '3%';

  return (
    <div
      className="hi0-vantage-clock"
      style={{
        position: 'absolute',
        top: '10.5%',
        left: '50%',
        transform: 'translateX(-50%)',
        textAlign: 'center',
        pointerEvents: 'none',
        userSelect: 'none',
        color: 'var(--hi0-desk-clock-fg, #fbf1c7)',
        textShadow: 'var(--hi0-desk-clock-shadow, 0 4px 24px rgba(16, 14, 12, 0.42))',
      }}
    >
      <div
        style={{
          fontFamily:
            '"SF Pro Rounded", "Hiragino Maru Gothic ProN", "Nunito", ui-rounded, system-ui, sans-serif',
          fontSize: 'clamp(64px, 7.6vw, 94px)',
          fontWeight: 800,
          lineHeight: 0.96,
          letterSpacing: '-0.02em',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {timeText}
      </div>
      <div
        style={{
          marginTop: '8px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '10px',
          fontSize: '15px',
          fontWeight: 400,
          letterSpacing: '0.01em',
          color: 'var(--hi0-desk-clock-sub-fg, rgba(235, 219, 178, 0.88))',
        }}
      >
        <span>{dateText} •</span>
        <span>{tempLabel}</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z" />
          </svg>
          <span>{humidityLabel}</span>
        </span>
      </div>
    </div>
  );
}
`;

export function resolveBundledDesktopAssetsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', 'desktop'), // dist/desktop
    resolve(here, '..', '..', 'dist', 'desktop'), // src/desktop -> dist/desktop
    resolve(here, '..', '..', 'assets', 'desktop'), // src/desktop -> assets/desktop
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, BUNDLED_WALLPAPER_FILENAME))) {
      return dir;
    }
  }
  return candidates[candidates.length - 1]!;
}
