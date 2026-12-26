import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WallpaperLayer } from '../src/components/WallpaperLayer';
import {
  CURATED_PHOTOS,
  WALLPAPER_PRESETS,
  defaultOfflinePreset,
  meanColor,
  parsePhoto,
  parsePicsumList,
  parsePrefs,
  photoCreditUrl,
  photoHintCss,
  photoSize,
  photoUrl,
  pickRandomPhoto,
  resolveTone,
  resolveWallpaperAmbientAccent,
  sampleRegionLuma,
  selectCacheEvictions,
  selectWallpaper,
  selectionKey,
} from '../src/wallpapers';

test('parsePrefs migrates legacy v2 wallpaper keys cleanly', () => {
  // Removed personal photo IDs migrate cleanly to random photography mode
  const migratedRemoved = parsePrefs(null, 'night-sakura');
  assert.deepEqual(migratedRemoved.selection, { kind: 'random' });

  // Surviving built-in CSS preset is preserved
  const migratedPreset = parsePrefs(null, 'paper-morning');
  assert.deepEqual(migratedPreset.selection, { kind: 'preset', id: 'paper-morning' });

  // Custom uploaded photo preference is preserved
  const migratedCustom = parsePrefs(null, 'custom');
  assert.deepEqual(migratedCustom.selection, { kind: 'custom' });
});

test('parsePrefs ignores legacy dim/blur fields and rejects malformed photo entries', () => {
  const parsed = parsePrefs(
    JSON.stringify({
      selection: { kind: 'photo', photo: { id: 'abc', author: 'Bad', src: 'xyz' } },
      dim: 4.2,
      blur: true,
      lastPhotoId: 'not-digits',
    }),
  );
  assert.deepEqual(parsed.selection, { kind: 'random' });
  assert.equal(parsed.lastPhotoId, null);

  const validPhoto = parsePrefs(
    JSON.stringify({
      selection: { kind: 'photo', photo: CURATED_PHOTOS[0] },
      dim: -0.5,
      blur: false,
      lastPhotoId: '1022',
    }),
  );
  assert.equal(selectionKey(validPhoto.selection), `photo:${CURATED_PHOTOS[0].id}`);
  assert.equal(validPhoto.lastPhotoId, '1022');
});

test('pickRandomPhoto avoids repeats and works with single-photo offline cache', () => {
  const two = CURATED_PHOTOS.slice(0, 2);
  const picked = pickRandomPhoto(two, [two[0].id], () => 0);
  assert.equal(picked?.id, two[1].id);

  // When offline with only 1 cached photo, still returns that cached photo cleanly
  const single = [CURATED_PHOTOS[0]];
  const fallbackSingle = pickRandomPhoto(single, [single[0].id], () => 0);
  assert.equal(fallbackSingle?.id, single[0].id);

  assert.equal(pickRandomPhoto([], []), null);
});

test('photoSize caps to PHOTO_MAX_DIMENSION, respects native dimensions, and quantizes to 8px', () => {
  const retina = photoSize(1728, 1117, 2, { w: 5000, h: 3333 });
  assert.ok(retina.w <= 3840 && retina.h <= 3840);
  assert.ok(retina.w >= 3400);
  assert.equal(retina.w % 8, 0);
  assert.equal(retina.h % 8, 0);

  const smallNative = photoSize(1920, 1080, 2, { w: 1200, h: 800 });
  assert.ok(smallNative.w <= 1200 && smallNative.h <= 800);
  assert.equal(smallNative.w % 8, 0);
  assert.equal(smallNative.h % 8, 0);

  assert.equal(photoUrl('866', 1920, 1080), 'https://picsum.photos/id/866/1920/1080.jpg');
  assert.equal(photoCreditUrl(CURATED_PHOTOS[0]), 'https://unsplash.com/photos/9RqA6tnT0gA');
});

test('CURATED_PHOTOS are high-res landscape, unique, and distinct from Unkernel', () => {
  const unkernelIds = new Set([
    '1022', '1042', '1019', '1015', '1018', '1016', '1036', '1043',
    '1041', '1051', '10', '1002', '1039', '1044', '1050', '1037',
    '122', '28', '29', '1053', '110', '124', '15', '16',
  ]);
  const seen = new Set<string>();
  for (const photo of CURATED_PHOTOS) {
    assert.ok(!seen.has(photo.id), `duplicate photo id ${photo.id}`);
    assert.ok(!unkernelIds.has(photo.id), `overlaps with Unkernel id ${photo.id}`);
    assert.ok(photo.w >= 4000 && photo.w > photo.h, `expected >=4000px landscape for ${photo.id}`);
    seen.add(photo.id);
  }
});

test('parsePicsumList keeps landscape entries and extracts Unsplash photo IDs', () => {
  const list = parsePicsumList([
    {
      id: '200',
      author: 'Landscape Author',
      width: 4000,
      height: 2500,
      url: 'https://unsplash.com/photos/abc123XYZ',
    },
    {
      id: '201',
      author: 'Portrait Author',
      width: 2000,
      height: 3000,
      url: 'https://unsplash.com/photos/port999',
    },
    {
      id: 'bad-id',
      author: 'Invalid',
      width: 4000,
      height: 2500,
      url: 'https://unsplash.com/photos/bad',
    },
  ]);

  assert.equal(list.length, 1);
  assert.deepEqual(list[0], {
    id: '200',
    author: 'Landscape Author',
    src: 'abc123XYZ',
    w: 4000,
    h: 2500,
  });
  assert.equal(parsePhoto(null), null);
});

test('sampleRegionLuma, meanColor, resolveTone, and photoHintCss behave accurately', () => {
  // 2x2 image: top row white (255), bottom row black (0)
  const rgba = new Uint8ClampedArray([
    255, 255, 255, 255, 255, 255, 255, 255,
    0, 0, 0, 255, 0, 0, 0, 255,
  ]);
  assert.ok(Math.abs(sampleRegionLuma(rgba, 2, 0, 0, 2, 1) - 1) < 1e-6);
  assert.equal(sampleRegionLuma(rgba, 2, 0, 1, 2, 2), 0);
  assert.equal(meanColor(rgba), '#808080');

  assert.equal(resolveTone(0.9).light, true);
  assert.equal(resolveTone(0.3).light, false);
  assert.ok(photoHintCss('data:image/jpeg;base64,AA==', '#112233').includes('data:image/jpeg;base64,AA=='));
  assert.ok(photoHintCss('data:image/jpeg;base64,AA==', '#112233').includes('#112233'));
});

test('selectCacheEvictions evicts oldest entries while protecting pinned & active photos', () => {
  const entries = [
    { id: '1', cachedAt: 100 },
    { id: '2', cachedAt: 200 },
    { id: '3', cachedAt: 300 },
    { id: '4', cachedAt: 400 },
    { id: '5', cachedAt: 500 },
  ];
  // Max 3 entries, protect id '1' (pinned) and id '5' (just loaded) -> should evict '2' and '3'
  const evict = selectCacheEvictions(entries, 3, ['1', '5']);
  assert.deepEqual(evict, ['2', '3']);
});

test('offline presets cover both dark and light themes with zero network assets', () => {
  assert.equal(defaultOfflinePreset('light').id, 'paper-morning');
  assert.equal(defaultOfflinePreset('dark').id, 'alpine-mist');
  assert.ok(WALLPAPER_PRESETS.some((p) => p.tone === 'light'));
  assert.ok(WALLPAPER_PRESETS.some((p) => p.tone === 'dark'));
});

test('resolveWallpaperAmbientAccent harmonizes preset and photo accents across dark and light modes', () => {
  assert.equal(resolveWallpaperAmbientAccent(null, 'dark'), '#3888f0');
  assert.equal(resolveWallpaperAmbientAccent(null, 'light'), '#1868c4');

  assert.equal(
    resolveWallpaperAmbientAccent({ key: 'preset:amber-dusk', kind: 'preset' }, 'dark'),
    '#e68a3e',
  );
  assert.equal(
    resolveWallpaperAmbientAccent({ key: 'preset:forest-veil', kind: 'preset' }, 'dark'),
    '#3fb98c',
  );
  assert.equal(
    resolveWallpaperAmbientAccent({ key: 'preset:alpine-mist', kind: 'preset' }, 'light'),
    '#25689e',
  );

  // Neutral grey photo falls back to studio blue
  assert.equal(
    resolveWallpaperAmbientAccent({ key: 'photo:1', kind: 'photo', color: '#787a7c' }, 'dark'),
    '#3888f0',
  );
  // Warm terracotta photo derives a distinct warm hex accent
  const warmDark = resolveWallpaperAmbientAccent(
    { key: 'photo:2', kind: 'photo', color: '#a84b24' },
    'dark',
  );
  assert.match(warmDark, /^#[0-9a-f]{6}$/);
  assert.notEqual(warmDark, '#3888f0');
});

test('WallpaperLayer mounts static blurred layer only when overviewActive is true for image and CSS presets', async () => {
  await selectWallpaper({ kind: 'preset', id: 'alpine-mist' });

  const idleHtml = renderToStaticMarkup(
    React.createElement(WallpaperLayer, { theme: 'dark', overviewActive: false }),
  );
  assert.match(idleHtml, /class="hi0-wallpaper"/);
  assert.doesNotMatch(
    idleHtml,
    /hi0-wallpaper__blur/,
    'Blurred wallpaper layer must not be mounted at rest when overviewActive is false',
  );

  const overviewImageHtml = renderToStaticMarkup(
    React.createElement(WallpaperLayer, { theme: 'dark', overviewActive: true }),
  );
  assert.match(
    overviewImageHtml,
    /<div class="hi0-wallpaper__blur" data-visible="true"><img src="\/wallpapers\/alpine-mist\.webp"/,
    'Blurred wallpaper layer must render active image wallpaper when overviewActive is true',
  );

  await selectWallpaper({ kind: 'preset', id: 'solid-dark' });
  const overviewCssHtml = renderToStaticMarkup(
    React.createElement(WallpaperLayer, { theme: 'dark', overviewActive: true }),
  );
  assert.match(
    overviewCssHtml,
    /<div class="hi0-wallpaper__blur" data-visible="true"><div class="hi0-wallpaper__layer" style="background:/,
    'Blurred wallpaper layer must render active CSS preset wallpaper when overviewActive is true',
  );
});
