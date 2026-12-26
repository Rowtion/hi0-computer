import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_WALLPAPER_IDS,
  CURATED_SCENIC_PHOTOS,
  isBuiltinWallpaperId,
  normalizeSharedWallpaperPhoto,
  normalizeSharedWallpaperState,
  pickNextCuratedScenicPhoto,
  type BuiltinWallpaperId,
  type HubServerEvent,
  type SharedWallpaperPhoto,
  type SharedWallpaperSelection,
  type SharedWallpaperState,
} from '../src/index.ts';

test('BUILTIN_WALLPAPER_IDS and isBuiltinWallpaperId validate all 8 built-in presets', () => {
  assert.equal(BUILTIN_WALLPAPER_IDS.length, 8);
  assert.deepEqual([...BUILTIN_WALLPAPER_IDS], [
    'abyss-sea',
    'alpine-mist',
    'amber-dusk',
    'forest-veil',
    'paper-morning',
    'glacier-silk',
    'solid-light',
    'solid-dark',
  ]);

  for (const id of BUILTIN_WALLPAPER_IDS) {
    assert.equal(isBuiltinWallpaperId(id), true);
  }

  assert.equal(isBuiltinWallpaperId('random'), false);
  assert.equal(isBuiltinWallpaperId('custom'), false);
  assert.equal(isBuiltinWallpaperId(''), false);
  assert.equal(isBuiltinWallpaperId(null), false);
  assert.equal(isBuiltinWallpaperId(undefined), false);
  assert.equal(isBuiltinWallpaperId(123), false);
});

test('normalizeSharedWallpaperPhoto trims fields, enforces dimensions, and supports console options', () => {
  assert.equal(normalizeSharedWallpaperPhoto(null), null);
  assert.equal(normalizeSharedWallpaperPhoto([]), null);
  assert.equal(normalizeSharedWallpaperPhoto({ id: '', author: 'A', src: 's', w: 100, h: 100 }), null);
  assert.equal(normalizeSharedWallpaperPhoto({ id: '866', author: 'A', src: 's', w: 0, h: 100 }), null);
  assert.equal(normalizeSharedWallpaperPhoto({ id: '866', author: 'A', src: 's', w: 100, h: -1 }), null);

  const trimmed = normalizeSharedWallpaperPhoto({
    id: ' 866 ',
    author: ' Samuel Zeller ',
    src: ' 9RqA6tnT0gA ',
    w: 4704.4,
    h: 3135.6,
  });
  assert.deepEqual(trimmed, {
    id: '866',
    author: 'Samuel Zeller',
    src: '9RqA6tnT0gA',
    w: 4704,
    h: 3136,
  });

  // Hub default mode allows non-numeric IDs when dimensions are valid
  const nonNumeric = normalizeSharedWallpaperPhoto({
    id: 'custom-id',
    author: 'Photographer',
    src: 'abc123',
    w: 1920,
    h: 1080,
  });
  assert.equal(nonNumeric?.id, 'custom-id');

  // Console mode requires numeric IDs and defaults missing dimensions to 5000x3333
  assert.equal(
    normalizeSharedWallpaperPhoto(
      { id: 'abc', author: 'Bad', src: 'xyz', w: 4000, h: 3000 },
      { requireNumericId: true, defaultDimensions: { w: 5000, h: 3333 } },
    ),
    null,
  );
  const defaulted = normalizeSharedWallpaperPhoto(
    { id: '866', author: 'Samuel Zeller', src: '9RqA6tnT0gA' },
    { requireNumericId: true, defaultDimensions: { w: 5000, h: 3333 } },
  );
  assert.deepEqual(defaulted, {
    id: '866',
    author: 'Samuel Zeller',
    src: '9RqA6tnT0gA',
    w: 5000,
    h: 3333,
  });
});

test('normalizeSharedWallpaperState normalizes all selection kinds and optional defaultUpdatedAt', () => {
  assert.equal(normalizeSharedWallpaperState(null), null);
  assert.equal(normalizeSharedWallpaperState({}), null);
  assert.equal(normalizeSharedWallpaperState({ selection: { kind: 'preset', id: 'unknown' } }), null);
  assert.equal(normalizeSharedWallpaperState({ selection: { kind: 'photo', photo: null } }), null);

  // Without defaultUpdatedAt, absent updatedAt is omitted (console behavior)
  const consolePreset = normalizeSharedWallpaperState({
    selection: { kind: 'preset', id: 'alpine-mist' },
    fallbackPresetId: 'paper-morning',
  });
  assert.deepEqual(consolePreset, {
    selection: { kind: 'preset', id: 'alpine-mist' },
    activePhoto: null,
    fallbackPresetId: 'paper-morning',
  });
  assert.equal('updatedAt' in consolePreset!, false);

  // With defaultUpdatedAt, absent updatedAt falls back to provided timestamp (Hub behavior)
  const hubRandom = normalizeSharedWallpaperState(
    {
      selection: { kind: 'random' },
      activePhoto: CURATED_SCENIC_PHOTOS[0],
      fallbackPresetId: 'invalid-preset',
    },
    { defaultUpdatedAt: 1_700_000_000_000 },
  );
  assert.deepEqual(hubRandom, {
    selection: { kind: 'random' },
    activePhoto: CURATED_SCENIC_PHOTOS[0],
    fallbackPresetId: null,
    updatedAt: 1_700_000_000_000,
  });

  // Explicit positive updatedAt is rounded and preserved
  const photoState = normalizeSharedWallpaperState({
    selection: { kind: 'photo', photo: CURATED_SCENIC_PHOTOS[1] },
    updatedAt: 123456.7,
  });
  assert.deepEqual(photoState, {
    selection: { kind: 'photo', photo: CURATED_SCENIC_PHOTOS[1] },
    activePhoto: null,
    fallbackPresetId: null,
    updatedAt: 123457,
  });

  const customState = normalizeSharedWallpaperState({
    selection: { kind: 'custom' },
  });
  assert.deepEqual(customState, {
    selection: { kind: 'custom' },
    activePhoto: null,
    fallbackPresetId: null,
  });

  // Type-level check that HubServerEvent wallpaper.changed accepts SharedWallpaperState
  const presetId: BuiltinWallpaperId = 'abyss-sea';
  const photo: SharedWallpaperPhoto = CURATED_SCENIC_PHOTOS[0]!;
  const selection: SharedWallpaperSelection = { kind: 'preset', id: presetId };
  const event: HubServerEvent = {
    type: 'wallpaper.changed',
    seq: 1,
    hasCustom: false,
    url: null,
    updatedAt: 123,
    state: {
      selection,
      activePhoto: photo,
      fallbackPresetId: presetId,
      updatedAt: 123,
    } satisfies SharedWallpaperState,
  };
  assert.equal(event.type, 'wallpaper.changed');
});

test('CURATED_SCENIC_PHOTOS and pickNextCuratedScenicPhoto return unique high-res photos without repeating currentPhotoId', () => {
  assert.equal(CURATED_SCENIC_PHOTOS.length, 20);
  const ids = new Set(CURATED_SCENIC_PHOTOS.map((p) => p.id));
  assert.equal(ids.size, 20);
  for (const photo of CURATED_SCENIC_PHOTOS) {
    assert.ok(photo.w >= 4000 && photo.w > photo.h);
    assert.ok(/^\d+$/.test(photo.id));
    assert.ok(photo.author.length > 0);
    assert.ok(photo.src.length > 0);
  }

  const first = CURATED_SCENIC_PHOTOS[0]!;
  const picked = pickNextCuratedScenicPhoto(first.id, () => 0);
  assert.notEqual(picked.id, first.id);
  assert.equal(picked.id, CURATED_SCENIC_PHOTOS[1]!.id);
  // Returns a fresh shallow copy rather than mutating the catalog entry
  assert.notEqual(picked, CURATED_SCENIC_PHOTOS[1]);

  const pickedNull = pickNextCuratedScenicPhoto(null, () => 0);
  assert.equal(pickedNull.id, first.id);
});
