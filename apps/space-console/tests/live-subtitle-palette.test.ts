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
});

