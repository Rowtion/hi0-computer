import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('ArtifactInspectorDrawer wraps Source, Diff, and DB scrollable containers in FocusableScrollRegion', () => {
  const drawerSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  const cssSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifact-shell.css'),
    'utf8',
  );

  assert.match(drawerSrc, /function FocusableScrollRegion\(/);
  assert.match(drawerSrc, /tabIndex=\{0\}/);
  assert.match(drawerSrc, /role="region"/);
  assert.match(drawerSrc, /aria-label=\{label\}/);
  assert.match(drawerSrc, /hi0-art-scroll-region/);

  // All three scroll containers use FocusableScrollRegion with localized labels
  assert.match(drawerSrc, /className="hi0-art-code-pre"\s+label=\{t\('artifact\.source\.regionLabel'/);
  assert.match(drawerSrc, /className="hi0-art-diff-lines"\s+label=\{t\('artifact\.diff\.regionLabel'/);
  assert.match(drawerSrc, /className="hi0-art-code-pre"\s+label=\{t\('artifact\.db\.regionLabel'/);

  // Focus-visible indicator uses --hi0-focus-ring and supports forced-colors: active
  assert.match(cssSrc, /\.hi0-art-scroll-region:focus-visible/);
  assert.match(cssSrc, /\.hi0-art-code-pre:focus-visible/);
  assert.match(cssSrc, /\.hi0-art-diff-lines:focus-visible/);
  assert.match(cssSrc, /var\(--hi0-focus-ring/);
  assert.match(cssSrc, /@media \(forced-colors: active\)/);
  assert.match(cssSrc, /solid Highlight/);
});

test('useArtifactHostSession manages synchronous iframe focus handoff, Escape exit, focus restoration, and live announcements', () => {
  const sessionSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/useArtifactHostSession.ts'),
    'utf8',
  );

  assert.match(sessionSrc, /useLiveAnnouncer/);
  assert.match(sessionSrc, /useEscapeLayer/);
  assert.match(sessionSrc, /iframe\.focus\(\)/);
  assert.match(sessionSrc, /trigger\.focus\(\)/);
  assert.match(sessionSrc, /artifact\.annotateEntered/);
  assert.match(sessionSrc, /artifact\.annotateExited/);
  assert.match(sessionSrc, /artifact\.annotatePicked/);
  assert.match(sessionSrc, /hi0-artifact-annotate-exited/);
  assert.match(sessionSrc, /restoreAnnotateTriggerFocus/);
});

test('artifacts i18n bundles define matching English and Simplified Chinese annotation and scroll region keys', () => {
  const en = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zh = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;

  const requiredKeys = [
    'artifact.annotateEntered',
    'artifact.annotateExited',
    'artifact.annotatePicked',
    'artifact.source.regionLabel',
    'artifact.diff.regionLabel',
    'artifact.db.regionLabel',
  ];

  for (const key of requiredKeys) {
    assert.ok(en[key]?.trim(), `en/artifacts.json missing ${key}`);
    assert.ok(zh[key]?.trim(), `zh-Hans/artifacts.json missing ${key}`);
  }

  assert.match(en['artifact.annotatePicked'], /\{\{target\}\}/);
  assert.match(zh['artifact.annotatePicked'], /\{\{target\}\}/);
  assert.match(en['artifact.source.regionLabel'], /\{\{file\}\}/);
  assert.match(zh['artifact.source.regionLabel'], /\{\{file\}\}/);
  assert.match(en['artifact.diff.regionLabel'], /\{\{file\}\}/);
  assert.match(zh['artifact.diff.regionLabel'], /\{\{file\}\}/);
  assert.match(en['artifact.db.regionLabel'], /\{\{path\}\}/);
  assert.match(zh['artifact.db.regionLabel'], /\{\{path\}\}/);
});
