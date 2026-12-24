import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const repoRoot = resolve(pkgRoot, '..', '..');

function parseHex(hex) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = resolve(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, exts, out);
    else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
  }
  return out;
}

test('tokens.json strictly converges typography locales to zh-Hans/en and meets WCAG AA >= 4.5:1 including warning/danger/success & accent', () => {
  const tokens = JSON.parse(readFileSync(resolve(pkgRoot, 'tokens.json'), 'utf8'));
  const extraLocales = Object.keys(tokens.typography?.locales ?? {}).filter(
    (loc) => loc !== 'zh-Hans' && loc !== 'en',
  );
  assert.deepEqual(
    extraLocales,
    [],
    `tokens.json must not retain non-zh-Hans/en typography locales: ${extraLocales.join(', ')}`,
  );

  for (const mode of ['light', 'dark']) {
    const t = tokens.themes[mode];
    const pairs = [
      ['ink.primary on surface.canvas', t.ink.primary, t.surface.canvas, 4.5],
      ['ink.secondary on surface.card', t.ink.secondary, t.surface.card, 4.5],
      ['ink.tertiary on surface.canvas', t.ink.tertiary, t.surface.canvas, 4.5],
      ['ink.tertiary on surface.card', t.ink.tertiary, t.surface.card, 4.5],
      ['ink.tertiary on surface.sunken', t.ink.tertiary, t.surface.sunken, 4.5],
      ['accent.on on accent.base', t.accent.on, t.accent.base, 4.5],
      ['signal.warning on surface.card', t.signal.warning, t.surface.card, 4.5],
      ['signal.danger on surface.card', t.signal.danger, t.surface.card, 4.5],
      ['signal.success on surface.card', t.signal.success, t.surface.card, 4.5],
    ];
    for (const [label, fg, bg, min] of pairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= min,
        `[${mode}] ${label} (${fg} on ${bg}) = ${ratio.toFixed(2)}:1 < ${min}:1`,
      );
    }
  }
});

test('zero backdrop-filter: blur(...) across space-console/src and build-mcp-app.mjs (glassBlur: 0px)', () => {
  const files = [
    ...walkFiles(resolve(repoRoot, 'apps/space-console/src'), ['.css', '.ts', '.tsx']),
    resolve(repoRoot, 'packages/wland-hub/scripts/build-mcp-app.mjs'),
  ];
  const offenders = [];
  for (const file of files) {
    if (file.replace(/\\/g, '/').includes('/src/components/liquid-glass/')) {
      continue;
    }
    const src = readFileSync(file, 'utf8');
    if (/(?:-webkit-)?backdrop-filter\s*:\s*[^;]*blur\s*\(/i.test(src)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Found forbidden backdrop-filter blur in: ${offenders.join(', ')}`,
  );
});

test('check-design-system.mjs enforces byte-drift, backdrop-filter ban, literal ✨ ban, and zh-Hans/en 1:1 parity', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { compileTokensTargets } = await import('../scripts/build-tokens.mjs');
  const { runDesignSystemChecks } = await import('../scripts/check-design-system.mjs');

  const gateSrc = readFileSync(resolve(pkgRoot, 'scripts/check-design-system.mjs'), 'utf8');
  assert.match(gateSrc, /backdrop-filter/);
  assert.match(gateSrc, /\\u2728|✨/);
  assert.match(gateSrc, /zh-Hans/);
  assert.match(gateSrc, /BYTE DRIFT|compileTokensTargets/);

  const compiled = compileTokensTargets();
  assert.deepEqual(Object.keys(compiled).sort(), [
    'apps/space-console/src/styles/generated-tokens.css',
    'container/configs/foot-dark.ini',
    'container/configs/foot-light.ini',
  ]);

  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-design-gate-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(
        full,
        rel.endsWith('foot-dark.ini') ? `${content}\n# drift\n` : content,
        'utf8',
      );
    }
    const cssDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(cssDir, 'ui'), { recursive: true });
    mkdirSync(join(cssDir, 'vendor/arc'), { recursive: true });
    writeFileSync(
      join(cssDir, 'ui/index.tsx'),
      'export { Button, Badge, Alert, Input, Switch, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(cssDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    writeFileSync(join(cssDir, 'bad.css'), '.glass { backdrop-filter: blur(10px); }', 'utf8');
    writeFileSync(join(cssDir, 'slop.tsx'), 'export const x = "\u2728";', 'utf8');

    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(cssDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(cssDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(
        join(cssDir, `i18n/locales/zh-Hans/${ns}.json`),
        JSON.stringify({ a: '一', ...(ns === 'core' ? { onlyZh: '多出' } : {}) }),
        'utf8',
      );
      writeFileSync(
        join(cssDir, `i18n/locales/en/${ns}.json`),
        JSON.stringify({ a: 'One' }),
        'utf8',
      );
    }

    const { failures } = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot });
    assert.ok(failures.some((f) => f.includes('[BYTE DRIFT]') && f.includes('foot-dark.ini')));
    assert.ok(failures.some((f) => f.includes('[MATTE SURFACE]') && f.includes('bad.css')));
    assert.ok(failures.some((f) => f.includes('[ANTI-SLOP]') && f.includes('slop.tsx')));
    assert.ok(failures.some((f) => f.includes('[I18N PARITY]') && f.includes('onlyZh')));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});
