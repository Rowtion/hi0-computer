import type {
  DesktopLayoutDefinition,
  DesktopThemeDefinition,
} from '@hi0/protocol';

export const DEFAULT_DESKTOP_THEME_ID = 'nordic-dark';

export const DEFAULT_NORDIC_DARK_THEME: DesktopThemeDefinition = {
  id: DEFAULT_DESKTOP_THEME_ID,
  name: 'Nordic Dark',
  colorScheme: 'dark',
  tokens: {
    '--hi0-desk-bg': '#181a1f',
    '--hi0-desk-fg': '#e6edf3',
    '--hi0-desk-fg-muted': '#b6c0ce',
    '--hi0-desk-fg-subtle': '#7f8a99',
    '--hi0-desk-bar-bg': 'rgba(26, 29, 36, 0.80)',
    '--hi0-desk-bar-fg': '#e6edf3',
    '--hi0-desk-bar-muted': '#c3ccd8',
    '--hi0-desk-bar-border': 'rgba(230, 237, 243, 0.09)',
    '--hi0-desk-bar-radius': '7px',
    '--hi0-desk-dock-bg': 'rgba(24, 27, 34, 0.86)',
    '--hi0-desk-dock-border': 'rgba(230, 237, 243, 0.11)',
    '--hi0-desk-dock-radius': '10px',
    '--hi0-desk-dock-dot': '#81a1c1',
    '--hi0-desk-dock-divider': 'rgba(230, 237, 243, 0.16)',
    '--hi0-desk-dock-tooltip-bg': 'rgba(20, 23, 29, 0.94)',
    '--hi0-desk-launcher-bg': 'rgba(22, 25, 31, 0.94)',
    '--hi0-desk-launcher-rail-bg': 'rgba(18, 20, 25, 0.96)',
    '--hi0-desk-launcher-border': 'rgba(230, 237, 243, 0.10)',
    '--hi0-desk-launcher-hover': 'rgba(56, 64, 78, 0.68)',
    '--hi0-desk-launcher-search-bg': 'rgba(18, 21, 26, 0.92)',
    '--hi0-desk-launcher-search-border': '#81a1c1',
    '--hi0-desk-launcher-action-1': '#a3be8c',
    '--hi0-desk-launcher-action-2': '#ebcb8b',
    '--hi0-desk-launcher-action-3': '#bf616a',
    '--hi0-desk-launcher-radius': '8px',
    '--hi0-desk-win-bar-bg': '#20232a',
    '--hi0-desk-win-bar-inactive-bg': '#1b1e24',
    '--hi0-desk-win-bar-fg': '#e6edf3',
    '--hi0-desk-win-bar-muted': '#909dab',
    '--hi0-desk-win-bar-border': 'rgba(230, 237, 243, 0.09)',
    '--hi0-desk-files-bg': '#1c1f26',
    '--hi0-desk-files-sidebar-bg': '#21252d',
    '--hi0-desk-files-surface': '#272c36',
    '--hi0-desk-files-surface-hover': '#303642',
    '--hi0-desk-files-border': 'rgba(230, 237, 243, 0.10)',
    '--hi0-desk-files-accent': '#81a1c1',
    '--hi0-desk-files-folder': '#81a1c1',
    '--hi0-desk-clock-fg': '#f4f7fb',
    '--hi0-desk-clock-sub-fg': 'rgba(230, 237, 243, 0.88)',
    '--hi0-desk-clock-shadow': '0 4px 24px rgba(10, 12, 16, 0.44)',
    '--hi0-desk-takeover-ai-bg': 'rgba(129, 161, 193, 0.18)',
    '--hi0-desk-takeover-ai-fg': '#88c0d0',
    '--hi0-desk-takeover-human-bg': 'rgba(235, 203, 139, 0.18)',
    '--hi0-desk-takeover-human-fg': '#ebcb8b',
    '--hi0-desk-icon-bg-browser': '#5e81ac',
    '--hi0-desk-icon-bg-terminal': '#2e3440',
    '--hi0-desk-icon-bg-files': '#81a1c1',
    '--hi0-desk-icon-bg-generic': '#434c5e',
  },
  containerSync: {
    gtkTheme: 'Colloid-Dark-Compact',
    iconTheme: 'Papirus-Dark',
    cursorTheme: 'Bibata-Modern-Classic',
    footPalette: {
      foreground: 'e6edf3',
      background: '16181d',
      cursor: '81a1c1',
      'selection-background': '3b4252',
      'selection-foreground': 'f4f7fb',
      regular0: '232731',
      regular1: 'bf616a',
      regular2: 'a3be8c',
      regular3: 'ebcb8b',
      regular4: '81a1c1',
      regular5: 'b48ead',
      regular6: '88c0d0',
      regular7: 'd8dee9',
      bright0: '616e88',
      bright1: 'd06f79',
      bright2: 'b1d196',
      bright3: 'f0d399',
      bright4: '8cafd2',
      bright5: 'c895bf',
      bright6: '93ccdc',
      bright7: 'eceff4',
    },
  },
};

export const DEFAULT_NORDIC_DARK_LAYOUT: DesktopLayoutDefinition = {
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
 * Drop custom app/folder SVGs into /workspace/.desktop/icons/<appId>.svg for instant 50ms icon overrides.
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
        color: 'var(--hi0-desk-clock-fg, #f4f7fb)',
        textShadow: 'var(--hi0-desk-clock-shadow, 0 4px 24px rgba(10, 12, 16, 0.44))',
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
          color: 'var(--hi0-desk-clock-sub-fg, rgba(230, 237, 243, 0.88))',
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
