import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_WALLPAPER_PREFS,
  WALLPAPER_PRESETS,
  defaultPresetForTheme,
  findWallpaperPreset,
  getLocalizedWallpaperName,
  isBuiltinPresetId,
  parsePrefs,
  selectionKey,
} from '../src/wallpapers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const wallpapersSrcPath = resolve(__dirname, '../src/wallpapers.ts');

test('default wallpaper uses bundled local WebP preset with zero remote scraping', () => {
  assert.equal(DEFAULT_WALLPAPER_PREFS.selection.kind, 'preset');
  assert.equal(defaultPresetForTheme('light').id, 'paper-morning');
  assert.equal(defaultPresetForTheme('dark').id, 'abyss-sea');
  assert.ok(defaultPresetForTheme('light').image?.startsWith('/wallpapers/'));
  assert.ok(defaultPresetForTheme('dark').image?.startsWith('/wallpapers/'));

  const imagePresets = WALLPAPER_PRESETS.filter((p) => Boolean(p.image));
  const solidPresets = WALLPAPER_PRESETS.filter((p) => !p.image);
  assert.equal(imagePresets.length, 6);
  assert.equal(solidPresets.length, 2);
  assert.deepEqual(
    solidPresets.map((p) => p.id),
    ['solid-light', 'solid-dark'],
  );
  assert.ok(WALLPAPER_PRESETS.some((p) => p.tone === 'light'));
  assert.ok(WALLPAPER_PRESETS.some((p) => p.tone === 'dark'));
});

test('parsePrefs preserves valid local/custom selections and migrates legacy random/photo selections cleanly', () => {
  // Missing or legacy random/photo prefs migrate cleanly to theme-matched local WebP
  assert.deepEqual(parsePrefs(null, 'light').selection, { kind: 'preset', id: 'paper-morning' });
  assert.deepEqual(parsePrefs(null, 'dark').selection, { kind: 'preset', id: 'abyss-sea' });
  assert.deepEqual(
    parsePrefs(JSON.stringify({ selection: { kind: 'random' } }), 'light').selection,
    { kind: 'preset', id: 'paper-morning' },
  );
  assert.deepEqual(
    parsePrefs(
      JSON.stringify({ selection: { kind: 'photo', photo: { id: '866', author: 'Test', src: 'abc' } } }),
      'dark',
    ).selection,
    { kind: 'preset', id: 'abyss-sea' },
  );

  // Built-in preset and custom upload selections are preserved
  const preset = parsePrefs(JSON.stringify({ selection: { kind: 'preset', id: 'glacier-silk' } }), 'dark');
  assert.deepEqual(preset.selection, { kind: 'preset', id: 'glacier-silk' });
  assert.equal(selectionKey(preset.selection), 'preset:glacier-silk');

  const custom = parsePrefs(JSON.stringify({ selection: { kind: 'custom' } }), 'dark');
  assert.deepEqual(custom.selection, { kind: 'custom' });
  assert.equal(selectionKey(custom.selection), 'custom');
});

test('preset lookups and localization cover bundled WebPs and solid presets', () => {
  assert.equal(isBuiltinPresetId('paper-morning'), true);
  assert.equal(isBuiltinPresetId('solid-light'), true);
  assert.equal(isBuiltinPresetId('solid-dark'), true);
  assert.equal(isBuiltinPresetId('random'), false);
  assert.equal(findWallpaperPreset('unknown-id').id, WALLPAPER_PRESETS[0].id);

  assert.ok(getLocalizedWallpaperName('paper-morning', 'en').length > 0);
  assert.ok(getLocalizedWallpaperName('solid-light', 'en').length > 0);
  assert.ok(getLocalizedWallpaperName('solid-dark', 'zh-Hans').length > 0);
});

test('wallpapers.ts stays slim (< 350 LOC) with zero Picsum/Unsplash/CacheStorage/Canvas sampling', () => {
  const src = readFileSync(wallpapersSrcPath, 'utf8');
  const loc = src.trimEnd().split('\n').length;
  assert.ok(loc < 350, `wallpapers.ts should be < 350 LOC, got ${loc}`);
  assert.doesNotMatch(src, /picsum\.photos|unsplash\.com/i);
  assert.doesNotMatch(src, /caches\.open|CacheStorage/i);
  assert.doesNotMatch(src, /getImageData|createElement\(['"]canvas['"]\)/i);
  assert.doesNotMatch(src, /hi0\.wallpaper\.hint/);
});
