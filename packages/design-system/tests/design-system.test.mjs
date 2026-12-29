import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { contrastRatio, runDesignSystemChecks } from '../scripts/check-design-system.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, '..');
const repoRoot = resolve(pkgRoot, '..', '..');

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
      ['accent.text on surface.card', t.accent.text || t.accent.base, t.surface.card, 4.5],
      ['accent.text on surface.sunken', t.accent.text || t.accent.base, t.surface.sunken, 4.5],
      ['accent.text on surface.control', t.accent.text || t.accent.base, t.surface.control, 4.5],
      ['signal.warning on surface.card', t.signal.warning, t.surface.card, 4.5],
      ['signal.danger on surface.card', t.signal.danger, t.surface.card, 4.5],
      ['signal.success on surface.card', t.signal.success, t.surface.card, 4.5],
      ['focus.ring on surface.canvas', t.focus.ring, t.surface.canvas, 3.0],
      ['focus.ring on surface.chrome', t.focus.ring, t.surface.chrome, 3.0],
      ['focus.ring on surface.sidebar', t.focus.ring, t.surface.sidebar, 3.0],
      ['focus.ring on surface.sunken', t.focus.ring, t.surface.sunken, 3.0],
      ['focus.ring on surface.card', t.focus.ring, t.surface.card, 3.0],
      ['focus.ring on surface.control', t.focus.ring, t.surface.control, 3.0],
      ['focus.ring on surface.overlay', t.focus.ring, t.surface.overlay, 3.0],
      ...(t.m3
        ? [
            ['focus.ring on m3.surface', t.focus.ring, t.m3.surface, 3.0],
            ['focus.ring on m3.surfaceDim', t.focus.ring, t.m3.surfaceDim, 3.0],
            ['focus.ring on m3.surfaceBright', t.focus.ring, t.m3.surfaceBright, 3.0],
            ['focus.ring on m3.surfaceContainerLowest', t.focus.ring, t.m3.surfaceContainerLowest, 3.0],
            ['focus.ring on m3.surfaceContainerLow', t.focus.ring, t.m3.surfaceContainerLow, 3.0],
            ['focus.ring on m3.surfaceContainer', t.focus.ring, t.m3.surfaceContainer, 3.0],
            ['focus.ring on m3.surfaceContainerHigh', t.focus.ring, t.m3.surfaceContainerHigh, 3.0],
            ['focus.ring on m3.surfaceContainerHighest', t.focus.ring, t.m3.surfaceContainerHighest, 3.0],
            ['focus.ring on m3.primaryContainer', t.focus.ring, t.m3.primaryContainer, 3.0],
            ['focus.ring on m3.secondaryContainer', t.focus.ring, t.m3.secondaryContainer, 3.0],
            ['focus.ring on m3.tertiaryContainer', t.focus.ring, t.m3.tertiaryContainer, 3.0],
            ['focus.ring on m3.errorContainer', t.focus.ring, t.m3.errorContainer, 3.0],
          ]
        : []),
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
  assert.deepEqual(offenders, [], `Found forbidden backdrop-filter blur in: ${offenders.join(', ')}`);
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
  const tokens = JSON.parse(readFileSync(resolve(pkgRoot, 'tokens.json'), 'utf8'));
  assert.equal(tokens.control?.targetMin, '24px');
  assert.match(
    compiled['apps/space-console/src/styles/generated-tokens.css'],
    /--hi0-target-min:\s*24px;/,
  );

  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-design-gate-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, rel.endsWith('foot-dark.ini') ? `${content}\n# drift\n` : content, 'utf8');
    }
    const cssDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(cssDir, 'ui'), { recursive: true });
    mkdirSync(join(cssDir, 'vendor/arc'), { recursive: true });
    writeFileSync(
      join(cssDir, 'ui/index.tsx'),
      'export { Button, IconButton, DisclosureButton, Badge, Alert, Input, Select, Textarea, PasswordField, Switch, Checkbox, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(cssDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    writeFileSync(join(cssDir, 'bad.css'), '.glass { backdrop-filter: blur(10px); }', 'utf8');
    writeFileSync(
      join(cssDir, 'bad-var-blur.css'),
      '.shell { backdrop-filter: var(--hi0-os-surface-blur); }\n.slow:is(:has(.a)):has(.b) { color: red; }',
      'utf8',
    );
    writeFileSync(join(cssDir, 'slop.tsx'), 'export const x = "\u2728";', 'utf8');

    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(cssDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(cssDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(
        join(cssDir, `i18n/locales/zh-Hans/${ns}.json`),
        JSON.stringify({ a: '一', ...(ns === 'core' ? { onlyZh: '多出' } : {}) }),
        'utf8',
      );
      writeFileSync(join(cssDir, `i18n/locales/en/${ns}.json`), JSON.stringify({ a: 'One' }), 'utf8');
    }

    const { failures } = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot });
    assert.ok(failures.some((f) => f.includes('[BYTE DRIFT]') && f.includes('foot-dark.ini')));
    assert.ok(failures.some((f) => f.includes('[MATTE SURFACE]') && f.includes('bad.css')));
    assert.equal(
      failures.some((f) => f.includes('[MATTE SURFACE]') && f.includes('bad-var-blur.css')),
      false,
      'Sanctioned OS shell --hi0-os-surface-blur token must remain allowed',
    );
    assert.ok(failures.some((f) => f.includes('[CSS PERF]') && f.includes('bad-var-blur.css')));
    assert.ok(failures.some((f) => f.includes('[ANTI-SLOP]') && f.includes('slop.tsx')));
    assert.ok(failures.some((f) => f.includes('[I18N PARITY]') && f.includes('onlyZh')));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('contrastRatio supports WCAG 2.2 0.04045 sRGB threshold and rgba alpha compositing', () => {
  // Translucent border composited over opaque surface
  const lightBorderOnCard = contrastRatio('rgba(17, 19, 24, 0.46)', '#FFFFFF');
  assert.ok(lightBorderOnCard >= 3.0 && lightBorderOnCard < 3.2, `expected ~3.10:1, got ${lightBorderOnCard}`);

  const darkBorderOnCard = contrastRatio('rgba(196, 226, 248, 0.42)', '#0B0E13');
  assert.ok(darkBorderOnCard >= 3.2 && darkBorderOnCard < 3.4, `expected ~3.32:1, got ${darkBorderOnCard}`);

  // Semantic text over translucent *Soft surface composited over card/canvas backdrop
  const lightSuccessSoft = contrastRatio('#126E35', 'rgba(22, 128, 63, 0.11)', '#FFFFFF');
  assert.ok(lightSuccessSoft >= 5.4 && lightSuccessSoft < 5.6, `expected ~5.48:1, got ${lightSuccessSoft}`);

  const darkAccentSoft = contrastRatio('#58A0F8', 'rgba(120, 186, 248, 0.14)', '#0B0E13');
  assert.ok(darkAccentSoft >= 5.6 && darkAccentSoft < 5.8, `expected ~5.69:1, got ${darkAccentSoft}`);

  // Translucent background without backdrop throws
  assert.throws(() => contrastRatio('#126E35', 'rgba(22, 128, 63, 0.11)'), /requires a backdrop/);
});

test('runDesignSystemChecks fails CI with exact pair and ratio on synthetic failing hex and alpha tokens', () => {
  const baseTokens = JSON.parse(readFileSync(resolve(pkgRoot, 'tokens.json'), 'utf8'));

  // 1. Synthetic failing hex token (dark accent.hover = #3888F0 -> 3.53:1 < 4.5:1)
  const failingHexTokens = structuredClone(baseTokens);
  failingHexTokens.themes.dark.accent.hover = '#3888F0';
  const hexResult = runDesignSystemChecks({ tokens: failingHexTokens });
  assert.ok(
    hexResult.failures.some(
      (f) =>
        f.includes('[WCAG dark]') &&
        f.includes('accent.on on accent.hover') &&
        f.includes('#FFFFFF on #3888F0') &&
        f.includes('< 4.5:1'),
    ),
    `Expected dark accent.hover failure, got: ${hexResult.failures.join('; ')}`,
  );

  // 2. Synthetic failing alpha token (light border.default = rgba(17, 19, 24, 0.085) -> < 3.0:1)
  const failingAlphaTokens = structuredClone(baseTokens);
  failingAlphaTokens.themes.light.border.default = 'rgba(17, 19, 24, 0.085)';
  const alphaResult = runDesignSystemChecks({ tokens: failingAlphaTokens });
  assert.ok(
    alphaResult.failures.some(
      (f) =>
        f.includes('[WCAG light]') &&
        f.includes('border.default on surface.card') &&
        f.includes('rgba(17, 19, 24, 0.085) on #FFFFFF') &&
        f.includes('< 3:1'),
    ),
    `Expected light border.default alpha failure, got: ${alphaResult.failures.join('; ')}`,
  );

  // 3. Synthetic failing composited *Soft surface (light signal.danger = #C93838 on dangerSoft over card -> < 4.5:1)
  const failingSoftTokens = structuredClone(baseTokens);
  failingSoftTokens.themes.light.signal.danger = '#C93838';
  const softResult = runDesignSystemChecks({ tokens: failingSoftTokens });
  assert.ok(
    softResult.failures.some(
      (f) =>
        f.includes('[WCAG light]') &&
        f.includes('signal.danger on signal.dangerSoft over surface.card') &&
        f.includes('< 4.5:1'),
    ),
    `Expected light signal.dangerSoft failure, got: ${softResult.failures.join('; ')}`,
  );

  // 4. Synthetic failing darkObsidian border token (< 3.0:1 against shellSurface #0B0E13)
  const failingObsidianTokens = structuredClone(baseTokens);
  failingObsidianTokens.scopes.darkObsidian.border = 'rgba(196, 226, 248, 0.11)';
  const obsidianResult = runDesignSystemChecks({ tokens: failingObsidianTokens });
  assert.ok(
    obsidianResult.failures.some(
      (f) =>
        f.includes('[WCAG dark-obsidian]') &&
        f.includes('scopes.darkObsidian.border on shellSurface') &&
        f.includes('< 3:1'),
    ),
    `Expected darkObsidian border failure, got: ${obsidianResult.failures.join('; ')}`,
  );

  // 5. Synthetic failing dark focus.ring (#2474DB fails < 3.0:1 on 6 dark M3 surfaces/containers)
  const failingFocusRingTokens = structuredClone(baseTokens);
  failingFocusRingTokens.themes.dark.focus.ring = '#2474DB';
  const focusRingResult = runDesignSystemChecks({ tokens: failingFocusRingTokens });
  for (const role of [
    'm3.surfaceContainerHighest',
    'm3.surfaceBright',
    'm3.primaryContainer',
    'm3.secondaryContainer',
    'm3.tertiaryContainer',
    'm3.errorContainer',
  ]) {
    assert.ok(
      focusRingResult.failures.some(
        (f) => f.includes('[WCAG dark]') && f.includes(`focus.ring on ${role}`) && f.includes('< 3:1'),
      ),
      `Expected dark focus.ring failure on ${role}, got: ${focusRingResult.failures.join('; ')}`,
    );
  }
});

test('check-design-system.mjs flags dark-capable foreground --hi0-accent misuse and allows fills and light-only selectors', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { compileTokensTargets } = await import('../scripts/build-tokens.mjs');
  const { runDesignSystemChecks } = await import('../scripts/check-design-system.mjs');

  const compiled = compileTokensTargets();
  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-accent-lint-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    const srcDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(srcDir, 'ui'), { recursive: true });
    mkdirSync(join(srcDir, 'vendor/arc'), { recursive: true });
    writeFileSync(
      join(srcDir, 'ui/index.tsx'),
      'export { Button, IconButton, DisclosureButton, Badge, Alert, Input, Select, Textarea, PasswordField, Switch, Checkbox, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(srcDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(srcDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(srcDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(join(srcDir, `i18n/locales/zh-Hans/${ns}.json`), JSON.stringify({ a: '一' }), 'utf8');
      writeFileSync(join(srcDir, `i18n/locales/en/${ns}.json`), JSON.stringify({ a: 'One' }), 'utf8');
    }

    // Valid usages: fills, borders, focus rings, --hi0-accent-text, --hi0-accent-on, and light-only selectors
    writeFileSync(
      join(srcDir, 'valid.css'),
      [
        '.btn-primary { background: var(--hi0-accent); border: 1px solid var(--hi0-accent); color: var(--hi0-accent-on); }',
        '.btn-primary:focus-visible { outline: 2px solid var(--hi0-accent); }',
        '.label { color: var(--hi0-accent-text, #1868c4); }',
        '.label-fallback { color: var(--hi0-accent-text, var(--hi0-accent, #1868c4)); }',
        ":root[data-theme='light'] .light-only { color: var(--hi0-accent); }",
        '[data-hi0-theme="light"] .light-only-alt { --badge-foreground: var(--hi0-accent); }',
        '/* .commented { color: var(--hi0-accent); } */',
      ].join('\n'),
      'utf8',
    );

    const validResult = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot });
    assert.deepEqual(validResult.failures, [], `Expected valid fixture CSS to pass, got: ${validResult.failures.join('; ')}`);

    // Invalid usages: dark-capable color, --badge-foreground, --badge-color, and mixed light+dark selector list
    writeFileSync(
      join(srcDir, 'invalid.css'),
      [
        '.bad-text { color: var(--hi0-accent); }',
        '.bad-fallback { color: var(--hi0-accent, #3888f0); }',
        '.bad-badge { --badge-color: var(--hi0-accent, var(--accent)); --badge-foreground: var(--hi0-accent); }',
        ":root[data-theme='light'] .ok, .also-dark { color: var(--hi0-accent); }",
      ].join('\n'),
      'utf8',
    );

    const invalidResult = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot });
    const accentFailures = invalidResult.failures.filter((f) => f.includes('[ACCENT CONTRAST]'));
    assert.equal(
      accentFailures.length,
      5,
      `Expected 5 [ACCENT CONTRAST] failures, got ${accentFailures.length}: ${accentFailures.join('\n')}`,
    );
    assert.ok(accentFailures.some((f) => f.includes('invalid.css:1') && f.includes('.bad-text')));
    assert.ok(accentFailures.some((f) => f.includes('invalid.css:2') && f.includes('.bad-fallback')));
    assert.ok(accentFailures.some((f) => f.includes('invalid.css:3') && f.includes('--badge-color')));
    assert.ok(accentFailures.some((f) => f.includes('invalid.css:3') && f.includes('--badge-foreground')));
    assert.ok(accentFailures.some((f) => f.includes('invalid.css:4') && f.includes('.also-dark')));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('check-design-system.mjs enforces Checkbox export, handoff/darkObsidian contrast, and per-file ratchet baseline', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { compileTokensTargets } = await import('../scripts/build-tokens.mjs');
  const { auditConsoleRatchet, runDesignSystemChecks } = await import(
    '../scripts/check-design-system.mjs'
  );

  const compiled = compileTokensTargets();
  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-design-ratchet-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    const cssDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(cssDir, 'ui'), { recursive: true });
    mkdirSync(join(cssDir, 'vendor/arc'), { recursive: true });
    mkdirSync(join(cssDir, 'feature'), { recursive: true });
    writeFileSync(
      join(cssDir, 'ui/index.tsx'),
      'export { Button, IconButton, DisclosureButton, Badge, Alert, Input, PasswordField, Switch, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(cssDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(cssDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(cssDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(join(cssDir, `i18n/locales/zh-Hans/${ns}.json`), JSON.stringify({ a: '一' }), 'utf8');
      writeFileSync(join(cssDir, `i18n/locales/en/${ns}.json`), JSON.stringify({ a: 'One' }), 'utf8');
    }

    writeFileSync(
      join(cssDir, 'feature/Widget.tsx'),
      'export function Widget() { return <div role="dialog"><button>Ok</button><input type="text" /></div>; }\n',
      'utf8',
    );
    writeFileSync(
      join(cssDir, 'feature/widget.css'),
      '.widget { color: #ff0000; background: rgba(1, 2, 3, 0.5); border-radius: 12px; }\n',
      'utf8',
    );

    const audited = auditConsoleRatchet(tmpRepo);
    assert.deepEqual(audited['apps/space-console/src/feature/Widget.tsx'], {
      rawButtons: 1,
      rawInputs: 1,
      rawDialogs: 1,
    });
    assert.deepEqual(audited['apps/space-console/src/feature/widget.css'], {
      hardcodedColors: 2,
      pixelRadii: 1,
    });

    // Missing Checkbox, Select, Textarea + exceedances on all ratchet metrics + stale baseline entry
    const { failures } = runDesignSystemChecks({
      repoRoot: tmpRepo,
      pkgRoot,
      ratchetBaseline: {
        'apps/space-console/src/feature/Legacy.tsx': { rawButtons: 2 },
      },
    });
    assert.ok(failures.some((f) => f.includes('[UI ENTRY]') && f.includes('Checkbox')));
    assert.ok(failures.some((f) => f.includes('[UI ENTRY]') && f.includes('Select')));
    assert.ok(failures.some((f) => f.includes('[UI ENTRY]') && f.includes('Textarea')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('(rawButtons)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('(rawInputs)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('(rawDialogs)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('(hardcodedColors)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('(pixelRadii)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET STALE]') && f.includes('Legacy.tsx')));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('check-design-system.mjs audits rawSelects, rawTextareas, tsxColors, and exempts AppIcon and ProviderBrandIcon from tsxColors', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { compileTokensTargets } = await import('../scripts/build-tokens.mjs');
  const { auditConsoleRatchet, runDesignSystemChecks } = await import(
    '../scripts/check-design-system.mjs'
  );

  const compiled = compileTokensTargets();
  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-design-ratchet-ext-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    const srcDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(srcDir, 'ui'), { recursive: true });
    mkdirSync(join(srcDir, 'vendor/arc'), { recursive: true });
    mkdirSync(join(srcDir, 'feature'), { recursive: true });
    mkdirSync(join(srcDir, 'managed-agent'), { recursive: true });
    writeFileSync(
      join(srcDir, 'ui/index.tsx'),
      'export { Button, IconButton, DisclosureButton, Badge, Alert, Input, Select, Textarea, PasswordField, Switch, Checkbox, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(srcDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(srcDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(srcDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(join(srcDir, `i18n/locales/zh-Hans/${ns}.json`), JSON.stringify({ a: '一' }), 'utf8');
      writeFileSync(join(srcDir, `i18n/locales/en/${ns}.json`), JSON.stringify({ a: 'One' }), 'utf8');
    }

    // Non-exempt UI component with raw select, raw textarea, and inline hex/rgba/hsl color literals
    writeFileSync(
      join(srcDir, 'feature/FormPanel.tsx'),
      [
        'export function FormPanel() {',
        '  return (',
        '    <div style={{ color: "#1868c4", background: "rgba(17, 19, 24, 0.5)", borderColor: "hsl(210 50% 40%)" }}>',
        '      <select><option value="a">A</option></select>',
        '      <textarea rows={2} />',
        '    </div>',
        '  );',
        '}',
      ].join('\n'),
      'utf8',
    );

    // Exempt icon registries with brand palettes (must NOT be flagged for tsxColors)
    writeFileSync(
      join(srcDir, 'AppIcon.tsx'),
      'export function AppIcon() { return <svg><path fill="#1868c4" stroke="rgba(0, 0, 0, 0.5)" /></svg>; }\n',
      'utf8',
    );
    writeFileSync(
      join(srcDir, 'managed-agent/ProviderBrandIcon.tsx'),
      'export function ProviderBrandIcon() { return <svg><circle fill="#d97706" stroke="hsla(30, 80%, 50%, 0.8)" /></svg>; }\n',
      'utf8',
    );

    const audited = auditConsoleRatchet(tmpRepo);
    assert.deepEqual(audited['apps/space-console/src/feature/FormPanel.tsx'], {
      rawSelects: 1,
      rawTextareas: 1,
      tsxColors: 3,
    });
    assert.equal(audited['apps/space-console/src/AppIcon.tsx'], undefined);
    assert.equal(audited['apps/space-console/src/managed-agent/ProviderBrandIcon.tsx'], undefined);

    const { failures } = runDesignSystemChecks({
      repoRoot: tmpRepo,
      pkgRoot,
      ratchetBaseline: {},
    });
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('FormPanel.tsx (rawSelects)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('FormPanel.tsx (rawTextareas)')));
    assert.ok(failures.some((f) => f.includes('[RATCHET EXCEEDED]') && f.includes('FormPanel.tsx (tsxColors)')));
    assert.ok(!failures.some((f) => f.includes('AppIcon.tsx')));
    assert.ok(!failures.some((f) => f.includes('ProviderBrandIcon.tsx')));
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('check-design-system.mjs flags unlabeled icon-only buttons and aria-label hiding visible button text', async () => {
  const { findAccessibleNameViolations } = await import('../scripts/check-design-system.mjs');

  const sample = `
export function Demo({ appsLabel, launchpadLabel }: { appsLabel: string; launchpadLabel: string }) {
  return (
    <div>
      <IconButton variant="ghost"><Trash2 aria-hidden="true" /></IconButton>
      <Button iconOnly size="sm"><LogOut aria-hidden="true" /></Button>
      <Button size="icon"><Copy aria-hidden="true" /></Button>
      <Button variant="ghost"><Trash2 size={12} aria-hidden="true" /></Button>
      <button type="button" aria-label="Launchpad"><span>Apps</span></button>
      <button type="button" aria-label={launchpadLabel}><span>{appsLabel}</span></button>
      <IconButton aria-label="Remove item"><Trash2 aria-hidden="true" /></IconButton>
      <Button iconOnly aria-label="Disconnect"><LogOut aria-hidden="true" /></Button>
      <button type="button" aria-label="Apps — Open Launchpad"><span>Apps</span></button>
    </div>
  );
}
`;

  const violations = findAccessibleNameViolations(sample);
  const iconViolations = violations.filter((v) => v.code === 'A11Y ICON BUTTON');
  const labelViolations = violations.filter((v) => v.code === 'A11Y LABEL IN NAME');

  assert.equal(
    iconViolations.length,
    4,
    `Expected 4 A11Y ICON BUTTON violations, got ${iconViolations.length}: ${JSON.stringify(iconViolations)}`,
  );
  assert.equal(
    labelViolations.length,
    2,
    `Expected 2 A11Y LABEL IN NAME violations, got ${labelViolations.length}: ${JSON.stringify(labelViolations)}`,
  );
});

test('check-design-system.mjs orphaned .hi0-* CSS selector gate allows active/dynamic/vendor selectors and fails on orphaned selectors', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { compileTokensTargets } = await import('../scripts/build-tokens.mjs');
  const { findOrphanedCssSelectors, runDesignSystemChecks } = await import(
    '../scripts/check-design-system.mjs'
  );

  const compiled = compileTokensTargets();
  const tmpRepo = mkdtempSync(join(tmpdir(), 'hi0-orphaned-css-gate-'));
  try {
    for (const [rel, content] of Object.entries(compiled)) {
      const full = join(tmpRepo, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf8');
    }
    const srcDir = join(tmpRepo, 'apps/space-console/src');
    mkdirSync(join(srcDir, 'ui'), { recursive: true });
    mkdirSync(join(srcDir, 'vendor/arc'), { recursive: true });
    mkdirSync(join(srcDir, 'feature'), { recursive: true });
    writeFileSync(
      join(srcDir, 'ui/index.tsx'),
      'export { Button, IconButton, DisclosureButton, Badge, Alert, Input, Select, Textarea, PasswordField, Switch, Checkbox, SegmentedControl, Tooltip, Dialog, DialogContent, EmptyState, motionTokens } from "./x";',
      'utf8',
    );
    writeFileSync(join(srcDir, 'vendor/arc/LICENSE'), 'MIT', 'utf8');
    writeFileSync(
      join(srcDir, 'vendor/arc/vendor.css'),
      '.hi0-vendor-unreferenced { display: block; }\n',
      'utf8',
    );
    for (const ns of ['core', 'desktop', 'settings', 'apps']) {
      mkdirSync(join(srcDir, 'i18n/locales/zh-Hans'), { recursive: true });
      mkdirSync(join(srcDir, 'i18n/locales/en'), { recursive: true });
      writeFileSync(join(srcDir, `i18n/locales/zh-Hans/${ns}.json`), JSON.stringify({ a: '一' }), 'utf8');
      writeFileSync(join(srcDir, `i18n/locales/en/${ns}.json`), JSON.stringify({ a: 'One' }), 'utf8');
    }

    writeFileSync(
      join(tmpRepo, 'apps/space-console/index.html'),
      '<!doctype html><html><body class="hi0-html-root"><div id="root"></div></body></html>\n',
      'utf8',
    );
    writeFileSync(
      join(srcDir, 'feature/Panel.tsx'),
      'export function Panel({ edge }: { edge: string }) { return <div className={`hi0-active-panel hi0-win-resize--${edge}`} />; }\n',
      'utf8',
    );
    writeFileSync(
      join(srcDir, 'feature/panel.css'),
      [
        '/* .hi0-commented-out-class { color: red; } */',
        '.hi0-active-panel { display: flex; }',
        '.hi0-html-root { margin: 0; }',
        '.hi0-win-resize--se { cursor: nwse-resize; }',
      ].join('\n'),
      'utf8',
    );

    // 1. Active TSX selector, index.html selector, allowlisted dynamic prefix, and vendor CSS all pass
    assert.deepEqual(findOrphanedCssSelectors(tmpRepo), []);
    const cleanResult = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot, ratchetBaseline: {} });
    assert.deepEqual(
      cleanResult.failures,
      [],
      `Expected active + allowlisted dynamic + vendor selectors to pass, got: ${cleanResult.failures.join('; ')}`,
    );

    // 2. Introducing an unreferenced .hi0-* selector fails the gate with file path and line number
    writeFileSync(
      join(srcDir, 'feature/panel.css'),
      [
        '.hi0-active-panel { display: flex; }',
        '.hi0-win-resize--se { cursor: nwse-resize; }',
        '.hi0-dead-legacy-card { opacity: 0.5; }',
      ].join('\n'),
      'utf8',
    );

    const orphaned = findOrphanedCssSelectors(tmpRepo);
    assert.deepEqual(orphaned, [
      {
        file: 'apps/space-console/src/feature/panel.css',
        line: 3,
        className: 'hi0-dead-legacy-card',
      },
    ]);

    const failResult = runDesignSystemChecks({ repoRoot: tmpRepo, pkgRoot, ratchetBaseline: {} });
    assert.ok(
      failResult.failures.some(
        (f) =>
          f.includes('[ORPHANED CSS]') &&
          f.includes('apps/space-console/src/feature/panel.css:3') &&
          f.includes('.hi0-dead-legacy-card'),
      ),
      `Expected [ORPHANED CSS] failure for .hi0-dead-legacy-card, got: ${failResult.failures.join('; ')}`,
    );
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('check-design-system.mjs flags template-literal and expression aria-label mismatches over conditional visible text and allows accessibleContext/VisuallyHidden', async () => {
  const { findAccessibleNameViolations } = await import('../scripts/check-design-system.mjs');

  const sample = `
export function CopyControls({ copied, name, t }: { copied: boolean; name: string; t: (k: string) => string }) {
  return (
    <div>
      <Button aria-label={\`\${t('settings.mcp.copyManualConfig')} — \${name}\`}>
        <Copy aria-hidden="true" />
        <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
      </Button>
      <Button aria-label={t('settings.mcp.copyManualConfig')}>
        <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
      </Button>
      <Button aria-label={\`Copy Config — \${name}\`}>
        <span>{copied ? 'Copied' : 'Copy Config'}</span>
      </Button>
      <Button aria-label={\`Remove — \${name}\`}>
        <span>Disconnect</span>
      </Button>
      <Button accessibleContext={\`, \${name}\`}>
        <Copy aria-hidden="true" />
        <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
      </Button>
      <Button>
        <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
        <VisuallyHidden>{name}</VisuallyHidden>
      </Button>
      <Button aria-label={\`\${copied ? t('common.copied') : t('settings.mcp.copyManualConfig')} — \${name}\`}>
        <span>{copied ? t('common.copied') : t('settings.mcp.copyManualConfig')}</span>
      </Button>
      <IconButton aria-label={\`\${t('settings.mcp.copyManualConfig')} — \${name}\`}>
        <Copy aria-hidden="true" />
      </IconButton>
    </div>
  );
}
`;

  const violations = findAccessibleNameViolations(sample);
  const labelViolations = violations.filter((v) => v.code === 'A11Y LABEL IN NAME');

  assert.equal(
    labelViolations.length,
    4,
    `Expected 4 A11Y LABEL IN NAME violations, got ${labelViolations.length}: ${JSON.stringify(labelViolations)}`,
  );
  assert.ok(labelViolations.some((v) => v.message.includes("'common.copied'")));
  assert.ok(labelViolations.some((v) => v.message.includes('"Copied"')));
  assert.ok(labelViolations.some((v) => v.message.includes('"Disconnect"')));
});
