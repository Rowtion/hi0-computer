import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';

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

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '');
  const n = Number.parseInt(clean, 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

test('Generated preview tokens declare theme-invariant light/dark palettes with distinct luminance', () => {
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/generated-tokens.css'), 'utf8');

  // Fixed preview tokens exist ONLY once in :root and are never overridden by [data-theme] or prefers-color-scheme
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
});
