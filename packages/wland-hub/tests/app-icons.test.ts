import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppIconStore, isValidAppIconId } from '../src/app-icons.js';

test('isValidAppIconId rejects path traversal and accepts normal app IDs', () => {
  assert.equal(isValidAppIconId('chromium'), true);
  assert.equal(isValidAppIconId('webapp-excalidraw'), true);
  assert.equal(isValidAppIconId('org.xfce.mousepad'), true);
  assert.equal(isValidAppIconId('../etc/passwd'), false);
  assert.equal(isValidAppIconId('a/b'), false);
  assert.equal(isValidAppIconId(''), false);
});

test('AppIconStore caches container-extracted icons on disk and invalidates cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-icons-test-'));
  try {
    const store = new AppIconStore(dir);
    let calls = 0;
    const fakeSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    );

    const app = {
      id: 'foot',
      title: 'Terminal',
      kind: 'builtin' as const,
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    };

    const first = await store.resolveIcon(app, async () => {
      calls++;
      return { data: fakeSvg, contentType: 'image/svg+xml', ext: 'svg' };
    });
    assert.equal(first?.contentType, 'image/svg+xml');
    assert.equal(calls, 1);

    // Second lookup comes from memory/disk cache without invoking container again
    const second = await store.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(second?.data.toString('utf8'), fakeSvg.toString('utf8'));
    assert.equal(calls, 1);

    // Fresh store instance reads directly from disk cache
    const store2 = new AppIconStore(dir);
    const third = await store2.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(third?.contentType, 'image/svg+xml');
    assert.equal(calls, 1);

    // Invalidation clears memory + disk
    store2.invalidate('foot');
    const fourth = await store2.resolveIcon(app, async () => {
      calls++;
      return null;
    });
    assert.equal(fourth, null);
    assert.equal(calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
