import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function extractRuleBody(css: string, selectorPattern: RegExp): string {
  const match = css.match(selectorPattern);
  assert.ok(match && match[1], `Expected CSS rule matching ${selectorPattern}`);
  return match[1];
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '');
  const n = Number.parseInt(clean, 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

test('Settings Appearance theme picker renders fixed light/dark window modifiers across light, dark, and system modes', async () => {
  const { loadI18nNamespace } = await import('../src/i18n');
  await loadI18nNamespace('settings', 'en');
  const { SettingsModal } = await import('../src/settings/SettingsModal');

  const modes: ReadonlyArray<{ theme: 'light' | 'dark'; themePreference: 'light' | 'dark' | 'system' }> = [
    { theme: 'light', themePreference: 'light' },
    { theme: 'dark', themePreference: 'dark' },
    { theme: 'light', themePreference: 'system' },
    { theme: 'dark', themePreference: 'system' },
  ];

  for (const [idx, mode] of modes.entries()) {
    const html = renderToStaticMarkup(
      React.createElement(SettingsModal, {
        open: true,
        onOpenChange: () => undefined,
        theme: mode.theme,
        themePreference: mode.themePreference,
        onThemeChange: () => undefined,
        onThemePreferenceChange: () => undefined,
        customWallpaperUrl: null,
        uploadingWallpaper: false,
        onUploadWallpaper: () => undefined,
        onRemoveCustomWallpaper: () => undefined,
        resetting: false,
        onResetVm: () => undefined,
        workspaceDir: '/Users/demo/Hi0',
        egressMode: 'all',
        requestedRoute: { route: 'appearance', seq: idx + 1 },
      }),
    );

    assert.match(
      html,
      /hi0-macset__theme-preview hi0-macset__theme-preview--light[\s\S]*?hi0-macset__theme-win hi0-macset__theme-win--light/,
      `Light card must attach hi0-macset__theme-win--light in ${mode.themePreference}/${mode.theme} mode`,
    );
    assert.match(
      html,
      /hi0-macset__theme-preview hi0-macset__theme-preview--dark[\s\S]*?hi0-macset__theme-win hi0-macset__theme-win--dark/,
      `Dark card must attach hi0-macset__theme-win--dark in ${mode.themePreference}/${mode.theme} mode`,
    );
    assert.match(
      html,
      /hi0-macset__theme-preview hi0-macset__theme-preview--system[\s\S]*?hi0-macset__theme-half hi0-macset__theme-half--light[\s\S]*?hi0-macset__theme-win hi0-macset__theme-win--light[\s\S]*?hi0-macset__theme-half hi0-macset__theme-half--dark[\s\S]*?hi0-macset__theme-win hi0-macset__theme-win--dark[\s\S]*?hi0-macset__theme-seam/,
      `System card must render distinct light and dark halves, inner windows, and seam in ${mode.themePreference}/${mode.theme} mode`,
    );
  }
});

test('Settings theme preview CSS and generated tokens bind all cards, split halves, and mini-windows to theme-invariant light/dark palettes', () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');
  const settingsCss = readFileSync(resolve(consoleRoot, 'src/settings/settings-macos.css'), 'utf8');

  // 1. Fixed preview tokens exist ONLY once in :root and are never overridden by [data-theme] or prefers-color-scheme
  const expectedPreviewTokens: Record<string, string> = {
    '--hi0-preview-light-surface': '#F8FAFD',
    '--hi0-preview-light-window': '#EAEFF7',
    '--hi0-preview-light-ink': '#1F1F1F',
    '--hi0-preview-dark-surface': '#0E0E0F',
    '--hi0-preview-dark-window': '#1E1F20',
    '--hi0-preview-dark-ink': '#E3E3E3',
  };

  for (const [token, expectedHex] of Object.entries(expectedPreviewTokens)) {
    const matches = [...tokensCss.matchAll(new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6});`, 'g'))];
    assert.equal(
      matches.length,
      1,
      `${token} must be declared exactly once in :root so it never inverts across light/dark/system themes`,
    );
    assert.equal(matches[0][1].toUpperCase(), expectedHex);
  }

  // Light and dark preview surfaces and windows must have unmistakably distinct luminance
  assert.ok(
    relativeLuminance(expectedPreviewTokens['--hi0-preview-light-surface']) > 0.8,
    'Light preview surface must remain bright',
  );
  assert.ok(
    relativeLuminance(expectedPreviewTokens['--hi0-preview-dark-surface']) < 0.05,
    'Dark preview surface must remain deep dark',
  );
  assert.ok(
    relativeLuminance(expectedPreviewTokens['--hi0-preview-light-window']) > 0.7,
    'Light preview inner window must remain light',
  );
  assert.ok(
    relativeLuminance(expectedPreviewTokens['--hi0-preview-dark-window']) < 0.05,
    'Dark preview inner window must remain dark',
  );

  // 2. .hi0-macset__theme-preview declares local fixed preview custom properties
  const previewBase = extractRuleBody(settingsCss, /\.hi0-macset__theme-preview\s*\{([^}]+)\}/);
  assert.match(previewBase, /--hi0-theme-preview-light-bg:\s*var\(--hi0-preview-light-surface\)/);
  assert.match(previewBase, /--hi0-theme-preview-light-win:\s*var\(--hi0-preview-light-window\)/);
  assert.match(previewBase, /--hi0-theme-preview-light-ink:\s*var\(--hi0-preview-light-ink\)/);
  assert.match(previewBase, /--hi0-theme-preview-dark-bg:\s*var\(--hi0-preview-dark-surface\)/);
  assert.match(previewBase, /--hi0-theme-preview-dark-win:\s*var\(--hi0-preview-dark-window\)/);
  assert.match(previewBase, /--hi0-theme-preview-dark-ink:\s*var\(--hi0-preview-dark-ink\)/);
  // Outer card border stays on active-theme token
  assert.match(previewBase, /border:\s*2px solid var\(--md-sys-color-outline-variant\)/);

  // 3. Light/Dark cards and System split halves bind to fixed preview vars, never active-theme tokens
  const previewLight = extractRuleBody(settingsCss, /\.hi0-macset__theme-preview--light\s*\{([^}]+)\}/);
  const previewDark = extractRuleBody(settingsCss, /\.hi0-macset__theme-preview--dark\s*\{([^}]+)\}/);
  const halfLight = extractRuleBody(settingsCss, /\.hi0-macset__theme-half--light\s*\{([^}]+)\}/);
  const halfDark = extractRuleBody(settingsCss, /\.hi0-macset__theme-half--dark\s*\{([^}]+)\}/);
  const winLight = extractRuleBody(settingsCss, /\.hi0-macset__theme-win--light\s*\{([^}]+)\}/);
  const winDark = extractRuleBody(settingsCss, /\.hi0-macset__theme-win--dark\s*\{([^}]+)\}/);

  assert.match(previewLight, /background:\s*var\(--hi0-theme-preview-light-bg\)/);
  assert.match(previewDark, /background:\s*var\(--hi0-theme-preview-dark-bg\)/);
  assert.match(halfLight, /background:\s*var\(--hi0-theme-preview-light-bg\)/);
  assert.match(halfDark, /background:\s*var\(--hi0-theme-preview-dark-bg\)/);
  assert.match(winLight, /var\(--hi0-theme-preview-light-win\)/);
  assert.match(winLight, /color:\s*var\(--hi0-theme-preview-light-ink\)/);
  assert.match(winDark, /var\(--hi0-theme-preview-dark-win\)/);
  assert.match(winDark, /color:\s*var\(--hi0-theme-preview-dark-ink\)/);

  for (const ruleBody of [previewLight, previewDark, halfLight, halfDark, winLight, winDark]) {
    assert.doesNotMatch(
      ruleBody,
      /--md-sys-color-(?:surface-bright|surface-container-lowest|surface-container|inverse-surface)/,
      'Fixed preview rules must not bind to active-theme surface tokens',
    );
  }

  // 4. Legacy :root[data-theme='light'] swap rules are removed
  assert.doesNotMatch(settingsCss, /:root\[data-theme=['"]light['"]\]\s+\.hi0-macset__theme-preview--light/);
  assert.doesNotMatch(settingsCss, /:root\[data-theme=['"]light['"]\]\s+\.hi0-macset__theme-preview--dark/);

  // 5. Seam remains visible and outer selection/focus chrome stays on active-theme tokens
  const seamRule = extractRuleBody(settingsCss, /\.hi0-macset__theme-seam\s*\{([^}]+)\}/);
  assert.match(seamRule, /background:\s*var\(--md-sys-color-outline-variant\)/);
  assert.match(settingsCss, /\.hi0-macset__theme-card\[data-selected='true'\]\s+\.hi0-macset__theme-preview[\s\S]*?border-color:\s*var\(--md-sys-color-primary\)/);
});
