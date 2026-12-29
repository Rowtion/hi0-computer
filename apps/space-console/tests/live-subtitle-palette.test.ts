import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

function parseColor(color: string): [number, number, number, number] {
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const clean = trimmed.slice(1);
    const n = parseInt(clean, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = trimmed.match(
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i,
  );
  assert.ok(m, `Unsupported color: ${color}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
}

function compositeOver(
  [fr, fg, fb, fa]: [number, number, number, number],
  [br, bg, bb]: [number, number, number],
): [number, number, number] {
  return [fr * fa + br * (1 - fa), fg * fa + bg * (1 - fa), fb * fa + bb * (1 - fa)];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!;
}

function contrastRatio(fgColor: string, bgColor: string, backdrop?: string): number {
  const fg = parseColor(fgColor);
  const bg = parseColor(bgColor);
  const bgRgb: [number, number, number] =
    bg[3] < 1
      ? compositeOver(bg, parseColor(backdrop ?? '#FFFFFF').slice(0, 3) as [number, number, number])
      : [bg[0], bg[1], bg[2]];
  const fgRgb: [number, number, number] =
    fg[3] < 1 ? compositeOver(fg, bgRgb) : [fg[0], fg[1], fg[2]];
  const l1 = relativeLuminance(fgRgb);
  const l2 = relativeLuminance(bgRgb);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const cssStubLoader = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(cssStubLoader, 'utf8').toString('base64')}`);

const LIGHT_INK_PRESETS = ['#FFFFFF', '#FACC15', '#06B6D4', '#3888F0', '#22C55E'] as const;
const DARK_INK_PRESETS = ['#EC4899'] as const;

test('resolveSubtitleDisplayPalette preserves auto behavior across themes and occlusion states', async () => {
  const { DEFAULT_LIVE_SUBTITLE_STYLE, resolveSubtitleDisplayPalette } = await import(
    '../src/managed-agent/live-subtitle-style'
  );

  // Unoccluded auto subtitles never render a scrim regardless of theme or wallpaper tone
  const unoccludedCases: Array<{
    docTheme: 'light' | 'dark';
    wallpaperTone?: 'light' | 'dark';
    expectedPrimary: string;
  }> = [
    { docTheme: 'light', wallpaperTone: 'light', expectedPrimary: 'rgb(14 17 24 / 0.96)' },
    { docTheme: 'dark', wallpaperTone: 'light', expectedPrimary: 'rgb(14 17 24 / 0.96)' },
    { docTheme: 'light', wallpaperTone: 'dark', expectedPrimary: 'rgb(255 255 255 / 0.96)' },
    { docTheme: 'dark', wallpaperTone: 'dark', expectedPrimary: 'rgb(255 255 255 / 0.96)' },
    { docTheme: 'light', expectedPrimary: 'rgb(14 17 24 / 0.96)' },
    { docTheme: 'dark', expectedPrimary: 'rgb(255 255 255 / 0.96)' },
  ];

  for (const c of unoccludedCases) {
    const palette = resolveSubtitleDisplayPalette(
      { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: 'auto' },
      c.docTheme,
      { wallpaperTone: c.wallpaperTone, backdropOccluded: false },
    );
    assert.equal(palette.scrimTone, 'none');
    assert.equal(palette.primaryColor, c.expectedPrimary);
  }

  // Occluded auto subtitles use docTheme scrim
  const occludedLight = resolveSubtitleDisplayPalette(
    { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: 'auto' },
    'light',
    { wallpaperTone: 'dark', backdropOccluded: true },
  );
  assert.equal(occludedLight.scrimTone, 'light');
  assert.equal(occludedLight.primaryColor, 'rgb(12 15 22 / 0.98)');

  const occludedDark = resolveSubtitleDisplayPalette(
    { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: 'auto' },
    'dark',
    { wallpaperTone: 'light', backdropOccluded: true },
  );
  assert.equal(occludedDark.scrimTone, 'dark');
  assert.equal(occludedDark.primaryColor, 'rgb(255 255 255 / 0.98)');
});

test('resolveSubtitleDisplayPalette applies polarity-aware scrims for all six custom subtitle presets', async () => {
  const { DEFAULT_LIVE_SUBTITLE_STYLE, resolveSubtitleDisplayPalette } = await import(
    '../src/managed-agent/live-subtitle-style'
  );

  for (const hex of LIGHT_INK_PRESETS) {
    const style = { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: hex };

    // Occluded in either light or dark theme -> dark scrim, exact color preserved
    for (const docTheme of ['light', 'dark'] as const) {
      const occluded = resolveSubtitleDisplayPalette(style, docTheme, { backdropOccluded: true });
      assert.equal(occluded.primaryColor, hex, `${hex} must preserve exact hex`);
      assert.equal(occluded.scrimTone, 'dark', `${hex} occluded in ${docTheme} must use dark scrim`);
    }

    // Unoccluded over light wallpaper -> polarity conflict -> dark scrim
    for (const docTheme of ['light', 'dark'] as const) {
      const onLightWallpaper = resolveSubtitleDisplayPalette(style, docTheme, {
        wallpaperTone: 'light',
        backdropOccluded: false,
      });
      assert.equal(onLightWallpaper.primaryColor, hex);
      assert.equal(
        onLightWallpaper.scrimTone,
        'dark',
        `${hex} on unoccluded light wallpaper must enable dark scrim`,
      );
    }

    // Unoccluded over dark wallpaper -> matching polarity -> no scrim
    for (const docTheme of ['light', 'dark'] as const) {
      const onDarkWallpaper = resolveSubtitleDisplayPalette(style, docTheme, {
        wallpaperTone: 'dark',
        backdropOccluded: false,
      });
      assert.equal(onDarkWallpaper.primaryColor, hex);
      assert.equal(
        onDarkWallpaper.scrimTone,
        'none',
        `${hex} on unoccluded dark wallpaper must remain frameless`,
      );
    }
  }

  for (const hex of [...DARK_INK_PRESETS, '#111318']) {
    const style = { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: hex };

    // Occluded in either theme -> light scrim
    for (const docTheme of ['light', 'dark'] as const) {
      const occluded = resolveSubtitleDisplayPalette(style, docTheme, { backdropOccluded: true });
      assert.equal(occluded.primaryColor, hex);
      assert.equal(occluded.scrimTone, 'light');
    }

    // Unoccluded over dark wallpaper -> polarity conflict -> light scrim
    for (const docTheme of ['light', 'dark'] as const) {
      const onDarkWallpaper = resolveSubtitleDisplayPalette(style, docTheme, {
        wallpaperTone: 'dark',
        backdropOccluded: false,
      });
      assert.equal(onDarkWallpaper.primaryColor, hex);
      assert.equal(
        onDarkWallpaper.scrimTone,
        'light',
        `${hex} on unoccluded dark wallpaper must enable light scrim`,
      );
    }

    // Unoccluded over light wallpaper -> matching polarity -> no scrim
    for (const docTheme of ['light', 'dark'] as const) {
      const onLightWallpaper = resolveSubtitleDisplayPalette(style, docTheme, {
        wallpaperTone: 'light',
        backdropOccluded: false,
      });
      assert.equal(onLightWallpaper.primaryColor, hex);
      assert.equal(
        onLightWallpaper.scrimTone,
        'none',
        `${hex} on unoccluded light wallpaper must remain frameless`,
      );
    }
  }
});

test('LiveSubtitleOverlay applies localized polarity scrim for custom presets without full-width curtain', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import(
    '../src/managed-agent/live-subtitle-style'
  );
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');

  const now = Date.now();
  for (const hex of ['#FFFFFF', '#FACC15', '#3888F0']) {
    const lightWallpaperHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(LiveSubtitleOverlay, {
          active: true,
          style: { ...DEFAULT_LIVE_SUBTITLE_STYLE, visible: true, color: hex },
          docTheme: 'light',
          wallpaperTone: 'light',
          backdropOccluded: false,
          usePortal: false,
          userCaption: null,
          assistantCaption: {
            speaker: 'assistant',
            text: 'Checking light wallpaper subtitle legibility.',
            final: true,
            updatedAt: now,
          },
        }),
      ),
    );
    assert.doesNotMatch(lightWallpaperHtml, /hi0-live-subtitles__scrim/);
    assert.match(lightWallpaperHtml, /data-scrim="dark"/);
    assert.match(lightWallpaperHtml, new RegExp(`color:${hex}`, 'i'));

    const darkWallpaperHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(LiveSubtitleOverlay, {
          active: true,
          style: { ...DEFAULT_LIVE_SUBTITLE_STYLE, visible: true, color: hex },
          docTheme: 'dark',
          wallpaperTone: 'dark',
          backdropOccluded: false,
          usePortal: false,
          userCaption: null,
          assistantCaption: {
            speaker: 'assistant',
            text: 'Checking dark wallpaper frameless captions.',
            final: true,
            updatedAt: now,
          },
        }),
      ),
    );
    assert.doesNotMatch(darkWallpaperHtml, /hi0-live-subtitles__scrim/);
    assert.match(darkWallpaperHtml, /data-scrim="none"/);
  }

  // Dark custom ink (#EC4899) over dark wallpaper -> light localized scrim
  const darkInkOnDarkHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(LiveSubtitleOverlay, {
        active: true,
        style: { ...DEFAULT_LIVE_SUBTITLE_STYLE, visible: true, color: '#EC4899' },
        docTheme: 'dark',
        wallpaperTone: 'dark',
        backdropOccluded: false,
        usePortal: false,
        userCaption: null,
        assistantCaption: {
          speaker: 'assistant',
          text: 'Checking dark ink on dark wallpaper.',
          final: true,
          updatedAt: now,
        },
      }),
    ),
  );
  assert.doesNotMatch(darkInkOnDarkHtml, /hi0-live-subtitles__scrim/);
  assert.match(darkInkOnDarkHtml, /data-scrim="light"/);
  assert.match(darkInkOnDarkHtml, /color:#EC4899/i);
});

test('Calibrated localized overlay scrims meet >= 3.0:1 WCAG 2.1 AA large-text contrast for all 6 presets', () => {
  const consoleRoot = resolve(import.meta.dirname, '..');
  const overlayCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );

  // Extract dark localized scrim opacity (--md-sys-color-scrim resolves to #000000)
  const darkScrimMatch = overlayCss.match(
    /\.hi0-live-subtitles\[data-scrim='dark'\]\s+\.hi0-live-subtitles__line\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--md-sys-color-scrim\)\s*([\d.]+)%,\s*transparent\)/,
  );
  assert.ok(darkScrimMatch, 'dark localized scrim rule must exist');
  const darkAlpha = Number(darkScrimMatch[1]) / 100;
  const darkScrimRgba = `rgba(0, 0, 0, ${darkAlpha})`;

  for (const hex of LIGHT_INK_PRESETS) {
    const ratio = contrastRatio(hex, darkScrimRgba, '#FFFFFF');
    assert.ok(
      ratio >= 3.0,
      `${hex} on dark localized scrim (${darkScrimRgba}) over #FFFFFF = ${ratio.toFixed(2)}:1 < 3.0:1`,
    );
  }

  // Extract light localized scrim opacity (white = #FFFFFF)
  const lightScrimMatch = overlayCss.match(
    /\.hi0-live-subtitles\[data-scrim='light'\]\s+\.hi0-live-subtitles__line\s*\{[^}]*background:\s*color-mix\(in oklab,\s*white\s*([\d.]+)%,\s*transparent\)/,
  );
  assert.ok(lightScrimMatch, 'light localized scrim rule must exist');
  const lightAlpha = Number(lightScrimMatch[1]) / 100;
  const lightScrimRgba = `rgba(255, 255, 255, ${lightAlpha})`;

  for (const hex of DARK_INK_PRESETS) {
    const ratio = contrastRatio(hex, lightScrimRgba, '#000000');
    assert.ok(
      ratio >= 3.0,
      `${hex} on light localized scrim (${lightScrimRgba}) over #000000 = ${ratio.toFixed(2)}:1 < 3.0:1`,
    );
  }

  // Occluded auto ink on dark/light localized scrims also meets >= 3.0:1 over opposite-brightness windows
  assert.ok(
    contrastRatio('rgb(255 255 255 / 0.98)', darkScrimRgba, '#FFFFFF') >= 3.0,
    'Occluded dark auto ink on dark scrim over #FFFFFF must meet >= 3.0:1',
  );
  assert.ok(
    contrastRatio('rgb(12 15 22 / 0.98)', lightScrimRgba, '#000000') >= 3.0,
    'Occluded light auto ink on light scrim over #000000 must meet >= 3.0:1',
  );
});

test('LiveSubtitleOverlay emits data-occluded and docTheme palette when occluded, and stays frameless when unoccluded', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import(
    '../src/managed-agent/live-subtitle-style'
  );
  const { LiveSubtitleOverlay } = await import('../src/managed-agent/LiveSubtitleOverlay');

  const now = Date.now();
  const renderOverlay = (opts: {
    docTheme: 'light' | 'dark';
    wallpaperTone: 'light' | 'dark';
    backdropOccluded: boolean;
    color?: string;
  }) =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(LiveSubtitleOverlay, {
          active: true,
          style: {
            ...DEFAULT_LIVE_SUBTITLE_STYLE,
            visible: true,
            color: opts.color ?? 'auto',
          },
          docTheme: opts.docTheme,
          wallpaperTone: opts.wallpaperTone,
          backdropOccluded: opts.backdropOccluded,
          usePortal: false,
          userCaption: null,
          assistantCaption: {
            speaker: 'assistant',
            text: 'Checking occluded subtitle legibility over open windows.',
            final: true,
            updatedAt: now,
          },
        }),
      ),
    );

  // Light docTheme window over dark wallpaper -> occluded light palette from docTheme
  const occludedLightHtml = renderOverlay({
    docTheme: 'light',
    wallpaperTone: 'dark',
    backdropOccluded: true,
  });
  assert.match(occludedLightHtml, /data-occluded="true"/);
  assert.match(occludedLightHtml, /data-window-below="true"/);
  assert.match(occludedLightHtml, /data-scrim="light"/);
  assert.match(occludedLightHtml, /data-tone="light"/);
  assert.match(occludedLightHtml, /color:rgb\(12 15 22 \/ 0\.98\)/);

  // Dark docTheme window over light wallpaper -> occluded dark palette from docTheme
  const occludedDarkHtml = renderOverlay({
    docTheme: 'dark',
    wallpaperTone: 'light',
    backdropOccluded: true,
  });
  assert.match(occludedDarkHtml, /data-occluded="true"/);
  assert.match(occludedDarkHtml, /data-window-below="true"/);
  assert.match(occludedDarkHtml, /data-scrim="dark"/);
  assert.match(occludedDarkHtml, /data-tone="dark"/);
  assert.match(occludedDarkHtml, /color:rgb\(255 255 255 \/ 0\.98\)/);

  // Occluded custom color keeps exact ink color, data-occluded, data-custom-color, and polarity scrim
  const occludedCustomBlueHtml = renderOverlay({
    docTheme: 'light',
    wallpaperTone: 'dark',
    backdropOccluded: true,
    color: '#3888F0',
  });
  assert.match(occludedCustomBlueHtml, /data-occluded="true"/);
  assert.match(occludedCustomBlueHtml, /data-custom-color="true"/);
  assert.match(occludedCustomBlueHtml, /data-scrim="dark"/);
  assert.match(occludedCustomBlueHtml, /color:#3888F0/i);

  // Unoccluded over bare desktop wallpaper -> omits data-occluded, keeps wallpaperTone & data-scrim="none"
  const unoccludedDarkWallpaperHtml = renderOverlay({
    docTheme: 'light',
    wallpaperTone: 'dark',
    backdropOccluded: false,
  });
  assert.doesNotMatch(unoccludedDarkWallpaperHtml, /data-occluded=/);
  assert.doesNotMatch(unoccludedDarkWallpaperHtml, /data-window-below=/);
  assert.match(unoccludedDarkWallpaperHtml, /data-scrim="none"/);
  assert.match(unoccludedDarkWallpaperHtml, /data-tone="dark"/);
  assert.match(unoccludedDarkWallpaperHtml, /color:rgb\(255 255 255 \/ 0\.96\)/);
});

test('Narrow-viewport CSS overrides companion-open horizontal insets and stacks captions above companion sheet', () => {
  const consoleRoot = resolve(import.meta.dirname, '..');
  const overlayCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-voice-overlays.css'),
    'utf8',
  );
  const drawerCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/right-companion-drawer.css'),
    'utf8',
  );

  // Desktop companion-open insets (> 760px) remain preserved for both sides
  const desktopRightIdx = overlayCss.indexOf(
    ".hi0-live-subtitles[data-companion-open='true'][data-companion-side='right']",
  );
  const desktopLeftIdx = overlayCss.indexOf(
    ".hi0-live-subtitles[data-companion-open='true'][data-companion-side='left']",
  );
  assert.ok(desktopRightIdx > -1, 'Desktop right companion inset rule must exist');
  assert.ok(desktopLeftIdx > -1, 'Desktop left companion inset rule must exist');
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles\[data-companion-open='true'\]\[data-companion-side='right'\]\s*\{[^}]*left:\s*84px;[^}]*right:\s*424px;/,
  );
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles\[data-companion-open='true'\]\[data-companion-side='left'\]\s*\{[^}]*left:\s*424px;[^}]*right:\s*84px;/,
  );

  // Narrow-viewport media query appears AFTER desktop companion rules and matches 0,3,0 specificity
  const narrowMediaMatch = overlayCss.match(/@media\s*\(max-width:\s*760px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(narrowMediaMatch, '@media (max-width: 760px) block must exist');
  assert.ok(
    (narrowMediaMatch.index ?? -1) > Math.max(desktopRightIdx, desktopLeftIdx),
    '@media (max-width: 760px) must appear after desktop companion-open rules',
  );

  const narrowBody = narrowMediaMatch[1]!;
  assert.match(
    narrowBody,
    /\.hi0-live-subtitles\[data-companion-open='true'\]\[data-companion-side='right'\]/,
    'Narrow breakpoint must match right companion-open selector specificity (0,3,0)',
  );
  assert.match(
    narrowBody,
    /\.hi0-live-subtitles\[data-companion-open='true'\]\[data-companion-side='left'\]/,
    'Narrow breakpoint must match left companion-open selector specificity (0,3,0)',
  );
  assert.match(narrowBody, /left:\s*24px;/);
  assert.match(narrowBody, /right:\s*24px;/);

  // Narrow breakpoint raises companion-open subtitle z-index above .hi0-companion-sheet
  const drawerZMatch = drawerCss.match(/\.hi0-companion-sheet\s*\{[^}]*z-index:\s*(\d+);/);
  assert.ok(drawerZMatch, '.hi0-companion-sheet z-index must be declared');
  const drawerZ = Number(drawerZMatch[1]);

  const narrowZMatch = narrowBody.match(
    /\.hi0-live-subtitles\[data-companion-open='true'\]\s*\{[^}]*z-index:\s*var\(--z-overlay-subtitles,\s*(\d+)\);/,
  );
  assert.ok(
    narrowZMatch,
    'Narrow breakpoint must restore .hi0-live-subtitles[data-companion-open=\'true\'] z-index',
  );
  assert.ok(
    Number(narrowZMatch[1]) > drawerZ,
    `Narrow companion subtitle z-index (${narrowZMatch[1]}) must exceed .hi0-companion-sheet (${drawerZ})`,
  );

  // Inverse-surface override must not clobber calibrated custom-color scrim contrast
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles\[data-occluded='true'\]\[data-tone='dark'\]:not\(\[data-custom-color='true'\]\)/,
  );
  assert.match(
    overlayCss,
    /\.hi0-live-subtitles\[data-occluded='true'\]\[data-tone='light'\]:not\(\[data-custom-color='true'\]\)/,
  );
});

test('SpiritOrbDock text receipt emits data-scrim, companion insets, popover-hide, and 64px occluded top offset', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_LIVE_SUBTITLE_STYLE } = await import(
    '../src/managed-agent/live-subtitle-style'
  );
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const baseProps = {
    visible: true,
    configured: true,
    useSubtitlePortal: false,
    session: {
      id: 'sess_receipt',
      agentId: 'main',
      provider: 'anthropic' as const,
      title: 'Receipt check',
      status: 'running' as const,
      model: 'claude-sonnet-5-5',
      createdAt: 100,
      updatedAt: 200,
      messages: [],
    },
    streaming: {
      sessionId: 'sess_receipt',
      text: 'Verifying text receipt scrims, companion insets, and clearance.',
      thought: '',
      tools: [],
      startedAt: 150,
    },
    lastError: null,
    onSendPrompt: () => undefined,
    onCancel: () => undefined,
    onAnswerQuestion: () => undefined,
    onCreateNewSession: () => undefined,
    onOpenFullActivitySession: () => undefined,
    onOpenAgentSettings: () => undefined,
  };

  // 1. Light custom ink in light mode (unoccluded over light wallpaper) -> data-scrim="dark"
  const lightCustomUnoccludedHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        wallpaperTone: 'light',
        backdropOccluded: false,
        subtitleStyle: { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: '#FFFFFF' },
      }),
    ),
  );
  assert.match(lightCustomUnoccludedHtml, /class="hi0-spirit-text-receipt"/);
  assert.match(lightCustomUnoccludedHtml, /data-scrim="dark"/);
  assert.match(lightCustomUnoccludedHtml, /data-companion-side="right"/);
  assert.doesNotMatch(lightCustomUnoccludedHtml, /data-companion-open="true"/);

  // 2. Frameless unoccluded auto reply -> omits data-scrim
  const framelessAutoHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        wallpaperTone: 'light',
        backdropOccluded: false,
        subtitleStyle: { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: 'auto' },
      }),
    ),
  );
  assert.match(framelessAutoHtml, /class="hi0-spirit-text-receipt"/);
  assert.doesNotMatch(framelessAutoHtml, /data-scrim="/);

  // 3. Dark custom ink over dark wallpaper -> data-scrim="light"
  const darkCustomOnDarkHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        wallpaperTone: 'dark',
        backdropOccluded: false,
        subtitleStyle: { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: '#EC4899' },
      }),
    ),
  );
  assert.match(darkCustomOnDarkHtml, /data-scrim="light"/);

  // 4. Occluded top receipt with companion drawer open on left and workspace popover suppressed
  const occludedCompanionHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        backdropOccluded: true,
        topBannerVisible: false,
        companionOpen: true,
        companionSide: 'left',
        subtitleSuppressed: true,
        subtitleStyle: { ...DEFAULT_LIVE_SUBTITLE_STYLE, color: '#FACC15' },
      }),
    ),
  );
  assert.match(occludedCompanionHtml, /data-occluded="true"/);
  assert.match(occludedCompanionHtml, /data-scrim="dark"/);
  assert.match(occludedCompanionHtml, /data-companion-open="true"/);
  assert.match(occludedCompanionHtml, /data-companion-side="left"/);
  assert.match(occludedCompanionHtml, /data-hidden-by-popover="true"/);

  // 5. Occluded top placement clears Hi0WorkspaceStrip (top: 12px + height: 42px = 54px) by >= 10px
  const dockSrc = readFileSync(
    resolve(import.meta.dirname, '../src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.match(
    dockSrc,
    /topBannerVisible\s*\?\s*70\s*:\s*effectiveBackdropOccluded\s*\?\s*64\s*:\s*54/,
    'occluded top receipt offset must be 64px (>= 10px below Hi0WorkspaceStrip at 54px)',
  );
});

test('managed-stage.css aligns text receipt scrims, popover hiding, companion insets, and close button bounds', () => {
  const consoleRoot = resolve(import.meta.dirname, '..');
  const stageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );

  // Polarity-locked matte scrims meet >= 3.0:1 WCAG 2.1 AA contrast with zero backdrop-filter blur
  const darkScrimMatch = stageCss.match(
    /\.hi0-spirit-text-receipt\[data-scrim='dark'\]\s+\.hi0-spirit-text-receipt__pill\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--md-sys-color-scrim\)\s*([\d.]+)%,\s*transparent\)/,
  );
  assert.ok(darkScrimMatch, 'text receipt dark localized scrim rule must exist');
  const darkScrimRgba = `rgba(0, 0, 0, ${Number(darkScrimMatch[1]) / 100})`;
  for (const hex of LIGHT_INK_PRESETS) {
    const ratio = contrastRatio(hex, darkScrimRgba, '#FFFFFF');
    assert.ok(ratio >= 3.0, `${hex} on text receipt dark scrim = ${ratio.toFixed(2)}:1 < 3.0:1`);
  }

  const lightScrimMatch = stageCss.match(
    /\.hi0-spirit-text-receipt\[data-scrim='light'\]\s+\.hi0-spirit-text-receipt__pill\s*\{[^}]*background:\s*color-mix\(in oklab,\s*white\s*([\d.]+)%,\s*transparent\)/,
  );
  assert.ok(lightScrimMatch, 'text receipt light localized scrim rule must exist');
  const lightScrimRgba = `rgba(255, 255, 255, ${Number(lightScrimMatch[1]) / 100})`;
  for (const hex of DARK_INK_PRESETS) {
    const ratio = contrastRatio(hex, lightScrimRgba, '#000000');
    assert.ok(ratio >= 3.0, `${hex} on text receipt light scrim = ${ratio.toFixed(2)}:1 < 3.0:1`);
  }

  // Inverse-surface occluded fill when data-tone opposes data-theme
  assert.match(
    stageCss,
    /:root:not\(\[data-theme='dark'\]\)\s+\.hi0-spirit-text-receipt\[data-occluded='true'\]\[data-tone='dark'\][^{]*\{[^}]*--md-sys-color-inverse-surface/,
  );
  assert.match(
    stageCss,
    /:root\[data-theme='dark'\]\s+\.hi0-spirit-text-receipt\[data-occluded='true'\]\[data-tone='light'\][^{]*\{[^}]*--md-sys-color-inverse-surface/,
  );

  // Zero backdrop-filter blur on text receipt rules
  const receiptSection = stageCss.slice(
    stageCss.indexOf('/* Unified Frameless Top Subtitle Receipt'),
    stageCss.indexOf('/* Calm in-place Thinking Pill'),
  );
  assert.doesNotMatch(receiptSection, /backdrop-filter\s*:/i);

  // Workspace popover hiding and companion-open insets
  assert.match(
    receiptSection,
    /:root:has\(\.hi0-workspace-strip-host\[data-popover-open='true'\]\)\s+\.hi0-spirit-text-receipt\s*\{[^}]*opacity:\s*0/,
  );
  assert.match(
    receiptSection,
    /\.hi0-spirit-text-receipt\[data-companion-open='true'\]\s*\{[^}]*z-index:\s*4241/,
  );
  assert.match(
    receiptSection,
    /\.hi0-spirit-text-receipt\[data-companion-open='true'\]\[data-companion-side='right'\]\s*\{[^}]*right:\s*424px/,
  );
  assert.match(
    receiptSection,
    /\.hi0-spirit-text-receipt\[data-companion-open='true'\]\[data-companion-side='left'\]\s*\{[^}]*left:\s*424px/,
  );

  // Close button moves inside pill as trailing flex item at <= 760px and when occluded
  assert.match(
    receiptSection,
    /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*?\.hi0-spirit-text-receipt__close\s*\{[^}]*position:\s*static;[^}]*flex-shrink:\s*0;/,
  );
  assert.match(
    receiptSection,
    /\.hi0-spirit-text-receipt\[data-occluded='true'\]\s+\.hi0-spirit-text-receipt__close[^{]*\{[^}]*position:\s*static;[^}]*flex-shrink:\s*0;/,
  );

  // Forced-colors accessibility rules remain intact
  assert.match(
    receiptSection,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*?\.hi0-spirit-text-receipt__pill\s*\{[^}]*background:\s*Canvas;/,
  );
});
