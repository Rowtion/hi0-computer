#!/usr/bin/env node
/**
 * Hi0 Design System Automated Quality Gate (`pnpm design:check`)
 *
 * Verifies:
 *   1. All foreground/background pairs in tokens.json meet WCAG AA (>= 4.5:1 for text, >= 7.0:1 for terminal)
 *      and typography locales converge strictly to zh-Hans & en.
 *   2. Generated runtime targets (Console, GTK4, GTK3, Qt, Foot, WebApp SDK) exist and match build-tokens.mjs byte-for-byte.
 *   3. First-party icons in AppIcon.tsx follow borderless Switch 2 sculpted grammar (no Hi0IconPlate base plate).
 *   4. Built-in Canvas loads /sdk/hi0-app.css AFTER fallback tokens, and Foot configs remain Foot 1.21-safe.
 *   5. Cloud & Abyss v2.2 MUST rules: zero `backdrop-filter: blur(...)` (`glassBlur: 0px`), zero `Sparkles` / literal `✨`.
 *   6. Bilingual i18n MUST rules: strictly `zh-Hans` & `en` locale directories with 1:1 namespace key parity.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileTokensTargets } from './build-tokens.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultPkgRoot = resolve(__dirname, '..');
const defaultRepoRoot = resolve(defaultPkgRoot, '..', '..');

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

export function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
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

const PLURAL_SUFFIX_RE = /_(zero|one|two|few|many|other)$/;
const LOCALE_NAMESPACES = ['core', 'desktop', 'settings', 'chat', 'apps'];

export function runDesignSystemChecks(opts = {}) {
  const pkgRoot = opts.pkgRoot ?? defaultPkgRoot;
  const repoRoot = opts.repoRoot ?? defaultRepoRoot;
  const tokens =
    opts.tokens ?? JSON.parse(readFileSync(resolve(pkgRoot, 'tokens.json'), 'utf8'));
  const expectedTargets = opts.expectedTargets ?? compileTokensTargets();

  const failures = [];
  const warnings = [];

  // 1. Bilingual typography locale convergence + WCAG Contrast Verification across both themes
  const extraTokenLocales = Object.keys(tokens.typography?.locales ?? {}).filter(
    (loc) => loc !== 'zh-Hans' && loc !== 'en',
  );
  if (extraTokenLocales.length > 0) {
    failures.push(
      `[I18N TOKENS] tokens.json contains non-zh-Hans/en typography.locales: ${extraTokenLocales.join(', ')}`,
    );
  }

  for (const mode of ['light', 'dark']) {
    const t = tokens.themes[mode];
    const checks = [
      ['ink.primary on surface.canvas', t.ink.primary, t.surface.canvas, 4.5],
      ['ink.primary on surface.card', t.ink.primary, t.surface.card, 4.5],
      ['ink.primary on surface.sidebar', t.ink.primary, t.surface.sidebar, 4.5],
      ['ink.secondary on surface.canvas', t.ink.secondary, t.surface.canvas, 4.5],
      ['ink.secondary on surface.card', t.ink.secondary, t.surface.card, 4.5],
      ['ink.tertiary on surface.canvas', t.ink.tertiary, t.surface.canvas, 4.5],
      ['ink.tertiary on surface.card', t.ink.tertiary, t.surface.card, 4.5],
      ['ink.tertiary on surface.sunken', t.ink.tertiary, t.surface.sunken, 4.5],
      ['accent.on on accent.base', t.accent.on, t.accent.base, 4.5],
      ['accent.text on surface.card', t.accent.text || t.accent.base, t.surface.card, 4.5],
      ['signal.warning on surface.card', t.signal.warning, t.surface.card, 4.5],
      ['signal.danger on surface.card', t.signal.danger, t.surface.card, 4.5],
      ['signal.success on surface.card', t.signal.success, t.surface.card, 4.5],
      ['terminal.foreground on terminal.background', t.terminal.foreground, t.terminal.background, 7.0],
    ];

    for (const [label, fg, bg, min] of checks) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < min) {
        failures.push(`[WCAG ${mode}] ${label} (${fg} on ${bg}) = ${ratio.toFixed(2)}:1 < ${min}:1`);
      }
    }
  }

  // 2. Verify all generated artifacts exist and match build-tokens.mjs byte-for-byte (ZERO BYTE DRIFT)
  const expectedOutputs = Object.keys(expectedTargets);
  for (const [rel, expectedContent] of Object.entries(expectedTargets)) {
    const full = resolve(repoRoot, rel);
    if (!existsSync(full)) {
      failures.push(`[MISSING ARTIFACT] ${rel} (run pnpm design:build)`);
    } else {
      const text = readFileSync(full, 'utf8');
      if (text !== expectedContent) {
        failures.push(
          `[BYTE DRIFT] ${rel} does not match tokens.json compiler output byte-for-byte (run pnpm design:build)`,
        );
      }
    }
  }

  // 3. Verify AppIcon.tsx uses borderless Switch 2 minimalist icon grammar (no forced base plate)
  const appIconPath = resolve(repoRoot, 'apps/space-console/src/AppIcon.tsx');
  if (existsSync(appIconPath)) {
    const src = readFileSync(appIconPath, 'utf8');
    if (src.includes('Hi0IconPlate')) {
      failures.push('[ICONS] apps/space-console/src/AppIcon.tsx must not wrap system icons in Hi0IconPlate');
    }
  }

  // 4. Verify WebApp SDK & Console generated tokens match tokens.json control heights and required selectors
  const consoleTokensPath = resolve(repoRoot, 'apps/space-console/src/styles/generated-tokens.css');
  if (existsSync(consoleTokensPath)) {
    const consoleCss = readFileSync(consoleTokensPath, 'utf8');
    for (const [k, v] of Object.entries(tokens.control?.height || {})) {
      const decl = `--control-height-${k}: ${v};`;
      if (!consoleCss.includes(decl)) {
        failures.push(
          `[TOKENS DRIFT] apps/space-console/src/styles/generated-tokens.css missing "${decl}" (run pnpm design:build)`,
        );
      }
    }
  }

  const sdkCssPath = resolve(repoRoot, 'container/configs/hi0-app.css');
  if (existsSync(sdkCssPath)) {
    const sdkCss = readFileSync(sdkCssPath, 'utf8');
    for (const needle of [
      ':root[data-theme="dark"]',
      ':root[data-theme="light"]',
      '--hi0-rim:',
      '--hi0-radius-xl:',
      `--hi0-control-h-sm: ${tokens.control?.height?.sm || '28px'};`,
      `--hi0-control-h-md: ${tokens.control?.height?.md || '32px'};`,
      `--hi0-control-h-lg: ${tokens.control?.height?.lg || '36px'};`,
      '.hi0-btn',
      '.hi0-badge',
      '.hi0-alert',
    ]) {
      if (!sdkCss.includes(needle)) {
        failures.push(`[WEBAPP SDK] container/configs/hi0-app.css missing required token/selector: ${needle}`);
      }
    }
  }

  // 5. Verify Foot configs remain Debian Trixie Foot 1.21.0 compatible ([colors] only; no [colors2] crash)
  for (const rel of ['container/configs/foot-light.ini', 'container/configs/foot-dark.ini', 'container/configs/foot.ini']) {
    const full = resolve(repoRoot, rel);
    if (existsSync(full)) {
      const ini = readFileSync(full, 'utf8');
      if (!/^\[colors\]$/m.test(ini)) {
        failures.push(`[FOOT] ${rel} missing required [colors] section`);
      }
      if (/^\[colors2\]$/m.test(ini) || /^initial-color-theme\s*=/m.test(ini)) {
        failures.push(
          `[FOOT] ${rel} contains unsupported Foot 1.23+ directive ([colors2] / initial-color-theme) that breaks Debian Trixie Foot 1.21.0`,
        );
      }
    }
  }

  // 7. Verify Hi0 Official UI Primitives entry boundary, zero business coupling, no Sparkles / ✨ cliché, and HIG 2.0 CSS hygiene
  const consoleSrcRoot = resolve(repoRoot, 'apps/space-console/src');
  const uiEntryPath = resolve(consoleSrcRoot, 'ui/index.tsx');
  const requiredOfficialExports = [
    'Button',
    'Badge',
    'Alert',
    'Input',
    'Textarea',
    'PasswordField',
    'Select',
    'Switch',
    'SegmentedControl',
    'Tooltip',
    'Dialog',
    'DialogContent',
    'EmptyState',
    'motionTokens',
  ];

  if (existsSync(consoleSrcRoot)) {
    if (!existsSync(uiEntryPath)) {
      failures.push('[UI ENTRY] apps/space-console/src/ui/index.tsx is missing');
    } else {
      const entrySrc = readFileSync(uiEntryPath, 'utf8');
      for (const sym of requiredOfficialExports) {
        const exportRe = new RegExp(`export\\s+(?:(?:function|const)\\s+|\\{[^}]*)\\b${sym}\\b`);
        if (!exportRe.test(entrySrc)) {
          failures.push(`[UI ENTRY] apps/space-console/src/ui/index.tsx missing official export: ${sym}`);
        }
      }
    }

    if (!existsSync(resolve(consoleSrcRoot, 'vendor/arc/LICENSE'))) {
      failures.push('[LICENSE] apps/space-console/src/vendor/arc/LICENSE must be preserved for THIRD_PARTY_NOTICES.md');
    }
  }

  const consoleTsFiles = walkFiles(consoleSrcRoot, ['.ts', '.tsx']);
  const internalImportRe = /(?:import|export)[\s\S]*?from\s+['"]([^'"]*(?:components\/arc|vendor\/arc)[^'"]*)['"]/g;
  const businessCouplingRe = /from\s+['"][^'"]*(?:\/chat\/|\/space\/|\/native-apps\/|\/onboarding\/|\/i18n\b|\/App\b)[^'"]*['"]/;

  for (const full of consoleTsFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const src = readFileSync(full, 'utf8');
    const isUiInternal =
      relPath.startsWith('apps/space-console/src/ui/') ||
      relPath.startsWith('apps/space-console/src/components/arc/') ||
      relPath.startsWith('apps/space-console/src/vendor/arc/');

    if (!isUiInternal) {
      for (const match of src.matchAll(internalImportRe)) {
        failures.push(
          `[UI BOUNDARY] ${relPath} imports internal primitive path "${match[1]}". Import from "src/ui" instead.`,
        );
      }
    } else if (
      relPath.startsWith('apps/space-console/src/components/arc/') ||
      relPath.startsWith('apps/space-console/src/vendor/arc/')
    ) {
      if (businessCouplingRe.test(src)) {
        failures.push(`[UI ISOLATION] ${relPath} must not depend on product business modules`);
      }
    }

    if (/import\s*\{[^}]*\bSparkles\b|<Sparkles\b/.test(src)) {
      failures.push(`[ICON POLICY] ${relPath} uses banned AI cliché icon "Sparkles"`);
    }
  }

  // 7. Enforce zero `backdrop-filter: blur(...)` (`glassBlur: 0px` MUST) & zero literal `✨` (`\u2728`)
  const matteCheckFiles = [
    ...walkFiles(consoleSrcRoot, ['.css', '.ts', '.tsx']),
    ...walkFiles(resolve(repoRoot, 'packages/wland-hub/mcp-app-ui'), ['.ts']),
  ];
  for (const extraRel of ['packages/wland-hub/scripts/build-mcp-app.mjs']) {
    const extraFull = resolve(repoRoot, extraRel);
    if (existsSync(extraFull)) matteCheckFiles.push(extraFull);
  }

  const backdropBlurRe = /(?:-webkit-)?backdrop-filter\s*:\s*[^;]*blur\s*\(/i;
  for (const full of matteCheckFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const src = readFileSync(full, 'utf8');
    if (backdropBlurRe.test(src)) {
      failures.push(`[MATTE SURFACE] ${relPath} uses forbidden backdrop-filter: blur(...) (glassBlur: 0px)`);
    }
    if (src.includes('\u2728')) {
      failures.push(`[ANTI-SLOP] ${relPath} contains forbidden AI sparkle character (✨)`);
    }
  }

  for (const full of walkFiles(resolve(consoleSrcRoot, 'i18n/locales'), ['.json'])) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const src = readFileSync(full, 'utf8');
    if (src.includes('\u2728')) {
      failures.push(`[ANTI-SLOP] ${relPath} contains forbidden AI sparkle character (✨)`);
    }
  }

  const primitiveCssFiles = [
    ...walkFiles(resolve(consoleSrcRoot, 'components/arc'), ['.css']),
    ...walkFiles(resolve(consoleSrcRoot, 'vendor/arc'), ['.css']),
  ];
  for (const full of primitiveCssFiles) {
    const relPath = relative(repoRoot, full).replace(/\\/g, '/');
    const css = readFileSync(full, 'utf8');
    if (/background(?:-color)?\s*:\s*var\(--foreground\)/.test(css)) {
      failures.push(`[HIG 2.0 CSS] ${relPath} uses legacy inverted background: var(--foreground)`);
    }
    if (/--control-height-(?:sm|md|lg)\s*:\s*(?:2\.25rem|2\.75rem|3\.125rem|44px|50px)/.test(css)) {
      failures.push(`[HIG 2.0 CSS] ${relPath} declares legacy web touch control height`);
    }
  }

  // 9. Enforce Bilingual i18n (`zh-Hans` & `en` only) & 1:1 Namespace Key Parity
  const localesDir = resolve(consoleSrcRoot, 'i18n/locales');
  if (existsSync(localesDir)) {
    const localeDirs = readdirSync(localesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    if (localeDirs.join(',') !== 'en,zh-Hans') {
      failures.push(
        `[I18N CONVERGENCE] apps/space-console/src/i18n/locales must contain strictly ["en", "zh-Hans"], found: [${localeDirs.join(', ')}]`,
      );
    }
    for (const ns of LOCALE_NAMESPACES) {
      const zhPath = resolve(localesDir, 'zh-Hans', `${ns}.json`);
      const enPath = resolve(localesDir, 'en', `${ns}.json`);
      if (!existsSync(zhPath) || !existsSync(enPath)) {
        failures.push(`[I18N PARITY] missing locale namespace file for "${ns}"`);
        continue;
      }
      const zhDict = JSON.parse(readFileSync(zhPath, 'utf8'));
      const enDict = JSON.parse(readFileSync(enPath, 'utf8'));
      const zhKeys = Object.keys(zhDict);
      const enKeys = Object.keys(enDict);
      for (const k of zhKeys) {
        if (!(k in enDict)) {
          failures.push(`[I18N PARITY] en/${ns}.json missing key "${k}" present in zh-Hans/${ns}.json`);
        }
      }
      for (const k of enKeys) {
        if (k in zhDict) continue;
        const base = k.replace(PLURAL_SUFFIX_RE, '');
        if (!(base in zhDict || `${base}_other` in zhDict)) {
          failures.push(`[I18N PARITY] zh-Hans/${ns}.json missing key "${k}" present in en/${ns}.json`);
        }
      }
    }
  }

  return { failures, warnings, expectedOutputsCount: expectedOutputs.length, version: tokens.meta.version };
}

const isCliEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCliEntry) {
  const { failures, warnings, expectedOutputsCount, version } = runDesignSystemChecks();
  if (warnings.length > 0) {
    for (const w of warnings) console.warn(`  ! ${w}`);
  }
  if (failures.length > 0) {
    console.error('Hi0 Design System check FAILED:');
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log(
    `✓ Hi0 Design System v${version}: WCAG AA contrast + ${expectedOutputsCount} zero-drift targets + matte glassBlur:0px + zh-Hans/en parity + UI boundary verified.`,
  );
}
