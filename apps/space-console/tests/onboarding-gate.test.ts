import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('modal-suspense-fallback.css defines opaque fullscreen canvas surface and valid secondary ink token', () => {
  const css = readFileSync(
    resolve(consoleRoot, 'src/components/modal-suspense-fallback.css'),
    'utf8',
  );

  assert.match(
    css,
    /\.hi0-suspense-fallback--fullscreen\s*\{[\s\S]*?z-index:\s*6000;[\s\S]*?background:\s*var\(--hi0-canvas\);/,
    '.hi0-suspense-fallback--fullscreen must set z-index: 6000 and background: var(--hi0-canvas)',
  );
  assert.match(
    css,
    /\.hi0-suspense-fallback__pill\s*\{[\s\S]*?color:\s*var\(--hi0-ink-secondary\);/,
    '.hi0-suspense-fallback__pill must use valid var(--hi0-ink-secondary)',
  );
  assert.doesNotMatch(
    css,
    /--hi0-os-ink-secondary/,
    'modal-suspense-fallback.css must not reference undefined --hi0-os-ink-secondary token',
  );
});

