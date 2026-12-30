import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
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
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  assert.equal(clean.length, 6, `Expected 6-digit hex color, got ${hex}`);
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('useCopyFeedback integrates with useLiveAnnouncer for polite copy announcements', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/lib/clipboard.ts'), 'utf8');

  assert.match(src, /import\s*\{\s*useLiveAnnouncer\s*\}\s*from\s*'\.\.\/ui\/live-announcer'/);
  assert.match(src, /const\s*\{\s*announce\s*\}\s*=\s*useLiveAnnouncer\(\)/);
  assert.match(src, /announceMessage\?:/);
  assert.match(src, /announce\(rawMessage,\s*\{\s*politeness:\s*'polite'\s*\}\)/);
});

test('ArtifactToolbarExtras passes localized copy confirmation messages into useCopyFeedback without duplicate inline live regions', async () => {
  const { ArtifactToolbarExtras } = await import('../src/artifacts/ArtifactToolbarExtras');
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  await setLocale('en', { persist: false });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ArtifactToolbarExtras, {
          artifactId: 'art-01',
          versions: [{ n: 1, createdAt: Date.now(), label: 'v1', files: ['index.html'] }],
          selectedVersion: null,
          onSelectVersion: () => {},
          viewport: 'full',
          onSelectViewport: () => {},
          inspectorOpen: false,
          onToggleInspector: () => {},
          annotateMode: false,
          onToggleAnnotate: () => {},
          onOpenLanShare: () => {},
        }),
      ),
    ),
  );

  assert.match(html, /data-action="artifact-copy-agent-ref"/);
  assert.doesNotMatch(
    html,
    /data-action="artifact-copy-agent-ref"[^>]*role="status"/,
    'copy-for-agent button must not add inline role="status" alongside LiveAnnouncerProvider',
  );

  const src = readFileSync(resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'), 'utf8');
  assert.match(
    src,
    /useCopyFeedback\(1600,\s*\{\s*announceMessage:\s*\(\)\s*=>\s*t\('artifact\.linkCopied'\)/,
  );
  assert.match(
    src,
    /useCopyFeedback\(1800,\s*\{\s*announceMessage:\s*\(\)\s*=>\s*t\('artifact\.copiedForAgent'\)/,
  );
});

test('ArtifactsLibraryWindow exposes polite live region on empty state and toggles aria-label + announces copy success in grid and list views', async () => {
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  await setLocale('en', { persist: false });

  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ArtifactsLibraryWindow, {
          open: true,
          artifacts: [],
          onClose: () => {},
          onOpenArtifact: () => {},
        }),
      ),
    ),
  );

  assert.match(
    emptyHtml,
    /<div class="hi0-artlib-empty" role="status" aria-live="polite">/,
    'empty library/filter state must expose role="status" and aria-live="polite"',
  );

  const src = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );
  assert.match(src, /useLiveAnnouncer\(\)/);
  assert.match(
    src,
    /announce\(t\('artifactsLibrary\.copied' as never\),\s*\{\s*politeness:\s*'polite'\s*\}\)/,
  );

  // Both grid and list copy-link buttons must toggle aria-label on isCopied
  const ariaLabelMatches =
    src.match(
      /aria-label=\{\s*isCopied\s*\?\s*t\('artifactsLibrary\.copied' as never\)\s*:\s*(?:copyLinkLabel|t\('artifactsLibrary\.copyLinkAria' as never(?:,\s*\{[^}]*\})?\))\s*\}/g,
    ) ?? [];
  assert.equal(
    ariaLabelMatches.length,
    2,
    `Expected both grid and list copy-link buttons to toggle aria-label on isCopied, found ${ariaLabelMatches.length}`,
  );
});

test('ArtifactInspectorDrawer binds Textarea errors for comments and DB JSON, adds polite live region to commentNotice, and renders Alert for dbError', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );

  // Comment composer Textarea receives error prop and redundant plain error div is removed
  assert.match(
    src,
    /<Textarea[\s\S]{0,220}placeholder=\{t\('artifact\.comments\.placeholder'\)\}[\s\S]{0,120}error=\{commentError\?\.detail\}/,
  );
  assert.doesNotMatch(
    src,
    /\{commentError \? <div className="hi0-art-error-msg">/,
    'redundant plain commentError div must be removed now that Textarea renders the error alert',
  );

  // commentNotice exposes polite live status region
  assert.match(
    src,
    /<div className="hi0-art-status-msg" role="status" aria-live="polite">[\s\S]{0,60}\{commentNotice\}/,
  );

  // DB JSON Textarea receives error prop and dbError renders a danger Alert banner
  assert.match(
    src,
    /<Textarea[\s\S]{0,180}value=\{editingDocJson\}[\s\S]{0,80}error=\{dbError\?\.detail\}/,
  );
  assert.match(
    src,
    /\{dbError \? \(\s*<Alert[\s\S]{0,120}tone="danger"[\s\S]{0,120}title=\{dbError\.title\}/,
  );
});

test('ArtifactWorkbenchOverlay and StandaloneArtifactViewer expose polite live regions on loading and not-found placeholders', async () => {
  const { ArtifactWorkbenchOverlay } = await import('../src/artifacts/ArtifactWorkbenchOverlay');
  const { StandaloneArtifactViewer } = await import('../src/artifacts/StandaloneArtifactViewer');
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { LiveAnnouncerProvider } = await import('../src/ui');
  await setLocale('en', { persist: false });

  const workbenchHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(ArtifactWorkbenchOverlay, {
          artifactId: 'art-loading-01',
          initialPreviewUrl: null,
          onClose: () => {},
        }),
      ),
    ),
  );
  assert.match(
    workbenchHtml,
    /<div class="hi0-art-viewer__empty"[^>]*role="status"[^>]*aria-live="polite"[^>]*>/,
    'ArtifactWorkbenchOverlay loading placeholder must expose role="status" and aria-live="polite"',
  );

  const standaloneHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(StandaloneArtifactViewer, {
          artifactId: 'art-loading-02',
        }),
      ),
    ),
  );
  assert.match(
    standaloneHtml,
    /<div class="hi0-art-viewer__empty"[^>]*role="status"[^>]*aria-live="polite"[^>]*>/,
    'StandaloneArtifactViewer loading/not-found placeholder must expose role="status" and aria-live="polite"',
  );
});

test('resolved comment cards replace opacity: 0.65 with semantic tokens meeting >= 4.5:1 WCAG AA contrast in light and dark modes', () => {
  const css = readFileSync(resolve(consoleRoot, 'src/artifacts/artifact-shell.css'), 'utf8');
  const tokensCss = readFileSync(
    resolve(consoleRoot, 'src/styles/generated-tokens.css'),
    'utf8',
  );

  const resolvedCardMatch = css.match(
    /\.hi0-art-comment-card\[data-resolved="true"\]\s*\{([^}]*)\}/,
  );
  assert.ok(resolvedCardMatch, 'artifact-shell.css must style .hi0-art-comment-card[data-resolved="true"]');
  assert.doesNotMatch(
    resolvedCardMatch[1],
    /opacity\s*:/i,
    'resolved comment card must not use opacity reduction',
  );
  assert.match(resolvedCardMatch[1], /background:\s*var\(--hi0-canvas\)/);
  assert.match(resolvedCardMatch[1], /border-style:\s*dashed/);

  assert.match(
    css,
    /\.hi0-art-comment-card\[data-resolved="true"\]\s+\.hi0-art-comment-body\s*\{[^}]*color:\s*var\(--hi0-ink-secondary\)/,
  );
  assert.match(
    css,
    /\.hi0-art-comment-card\[data-resolved="true"\]\s+\.hi0-art-comment-meta\s*\{[^}]*color:\s*var\(--hi0-ink-tertiary\)/,
  );

  // Extract light and dark canonical tokens from generated-tokens.css
  const lightBlockMatch = tokensCss.match(
    /\/\* Hi0 Canonical Semantic Tokens \(light\) \*\/([\s\S]*?)--hi0-border-subtle:/,
  );
  const darkBlockMatch = tokensCss.match(
    /\/\* Hi0 Canonical Semantic Tokens \(dark\) \*\/([\s\S]*?)--hi0-border-subtle:/,
  );
  assert.ok(lightBlockMatch && darkBlockMatch, 'Could not locate canonical light/dark tokens');

  const extractToken = (block: string, name: string): string => {
    const m = block.match(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`));
    assert.ok(m, `Missing token ${name}`);
    return m[1];
  };

  for (const [theme, block] of [
    ['light', lightBlockMatch[1]],
    ['dark', darkBlockMatch[1]],
  ] as const) {
    const canvas = extractToken(block, '--hi0-canvas');
    const inkSecondary = extractToken(block, '--hi0-ink-secondary');
    const inkTertiary = extractToken(block, '--hi0-ink-tertiary');

    const bodyRatio = contrastRatio(inkSecondary, canvas);
    const metaRatio = contrastRatio(inkTertiary, canvas);

    assert.ok(
      bodyRatio >= 4.5,
      `${theme} resolved comment body contrast (${bodyRatio.toFixed(2)}:1) must be >= 4.5:1`,
    );
    assert.ok(
      metaRatio >= 4.5,
      `${theme} resolved comment meta contrast (${metaRatio.toFixed(2)}:1) must be >= 4.5:1`,
    );
  }
});

test('ArtifactWorkbenchOverlay wraps rename ChromeButton inside h2 and satisfies Label in Name in en and zh-Hans', async () => {
  const { ArtifactWorkbenchOverlay } = await import('../src/artifacts/ArtifactWorkbenchOverlay');
  const { I18nProvider, getLocale, loadI18nNamespace, preloadLocale, setLocale } = await import(
    '../src/i18n'
  );
  const { LiveAnnouncerProvider } = await import('../src/ui');

  const prevLocale = getLocale();
  const visibleTitle = 'Quarterly Revenue Explorer';
  try {
    for (const [locale, expectedAria] of [
      ['en', `${visibleTitle}, Rename artifact title`],
      ['zh-Hans', `${visibleTitle}，重命名作品标题`],
    ] as const) {
      await preloadLocale(locale);
      await loadI18nNamespace('artifacts', locale);
      await setLocale(locale, { persist: false });

      const html = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(
            LiveAnnouncerProvider,
            null,
            React.createElement(ArtifactWorkbenchOverlay, {
              artifactId: 'art-heading-01',
              initialTitle: visibleTitle,
              initialPreviewUrl: 'about:blank',
              onClose: () => {},
            }),
          ),
        ),
      );

      // SystemWindow aria-labelledby must match the <h2 id="..."> element
      const labelledByMatch = html.match(/data-artifact-workbench="true"[^>]*aria-labelledby="([^"]+)"|aria-labelledby="([^"]+)"[^>]*data-artifact-workbench="true"/);
      assert.ok(labelledByMatch, `Expected aria-labelledby on workbench window (${locale})`);
      const titleId = labelledByMatch[1] ?? labelledByMatch[2];

      // <h2> must be an ancestor of the rename <button>, never nested inside <button>
      assert.doesNotMatch(
        html,
        /<button[^>]*data-action="artifact-workbench-rename"[^>]*>[\s\S]*?<h2\b/,
        `Rename button must not wrap <h2> (${locale})`,
      );

      const h2Match = html.match(
        new RegExp(`<h2 id="${titleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" class="hi0-art-workbench-bar__title">([\\s\\S]*?)<\\/h2>`),
      );
      assert.ok(h2Match, `Expected <h2 id="${titleId}"> wrapping rename button (${locale})`);
      assert.match(
        h2Match[1],
        /<button[^>]*data-action="artifact-workbench-rename"[^>]*>/,
        `<h2> must contain rename <button> (${locale})`,
      );
      assert.ok(
        h2Match[1].includes(`aria-label="${expectedAria}"`),
        `Rename button aria-label must start with visible title (${locale}), got: ${h2Match[1]}`,
      );
      assert.ok(
        h2Match[1].includes(`>${visibleTitle}<`),
        `Rename button must render visible title inside <h2> (${locale})`,
      );
    }
  } finally {
    await setLocale(prevLocale, { persist: false });
  }
});

test('ArtifactMoveFolderDialog exposes labeled folder group and ToggleButton aria-pressed state', async () => {
  const { ArtifactMoveFolderDialog } = await import('../src/artifacts/ArtifactMoveFolderDialog');
  const { I18nProvider, loadI18nNamespace, setLocale } = await import('../src/i18n');
  await loadI18nNamespace('artifacts', 'en');
  await setLocale('en', { persist: false });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ArtifactMoveFolderDialog, {
        open: true,
        artifactTitle: 'Quarterly Revenue Explorer',
        currentFolder: 'Finance',
        existingFolders: ['Client Demos', 'Finance'],
        onClose: () => {},
        onSave: () => {},
      }),
    ),
  );

  const labelMatch = html.match(/<div id="([^"]+)" class="hi0-art-folder-choices__label">Existing folders<\/div>/);
  assert.ok(labelMatch, 'Expected existing folders label with id');
  const labelId = labelMatch[1];

  assert.match(
    html,
    new RegExp(`<div class="hi0-art-folder-choices__list" role="group" aria-labelledby="${labelId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`),
    'Folder choices list must use role="group" with aria-labelledby pointing to the existing folders label',
  );

  assert.match(
    html,
    /<button[^>]*aria-pressed="true"[^>]*data-active="true"[^>]*>[\s\S]*?<span>Finance<\/span><\/button>/,
    'Active folder button must expose aria-pressed="true" via ToggleButton',
  );
  assert.match(
    html,
    /<button[^>]*aria-pressed="false"[^>]*>[\s\S]*?<span>Client Demos<\/span><\/button>/,
    'Inactive folder button must expose aria-pressed="false" via ToggleButton',
  );
});

test('ArtifactHistoryBanner scopes polite live region to status text and keeps alert and action buttons outside it', async () => {
  const { ArtifactHistoryBanner } = await import('../src/artifacts/ArtifactHistoryBanner');
  const { I18nProvider, loadI18nNamespace, setLocale } = await import('../src/i18n');
  await loadI18nNamespace('artifacts', 'en');
  await setLocale('en', { persist: false });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ArtifactHistoryBanner, {
        viewingVersion: 2,
        latestVersion: 5,
        restoring: false,
        error: 'Failed to restore version.',
        onCompare: () => {},
        onBackToLatest: () => {},
        onRestore: () => {},
      }),
    ),
  );

  const outerTagMatch = html.match(/<div[^>]*data-artifact-history-banner="true"[^>]*>/);
  assert.ok(outerTagMatch, 'Expected outer history banner container');
  assert.doesNotMatch(outerTagMatch[0], /\brole="status"/, 'Outer banner must not have role="status"');
  assert.doesNotMatch(outerTagMatch[0], /\baria-live=/, 'Outer banner must not have aria-live');
  assert.match(outerTagMatch[0], /\brole="region"/, 'Outer banner should expose role="region"');
  assert.match(outerTagMatch[0], /\baria-label="Versions"/, 'Outer banner region must be labeled');

  assert.match(
    html,
    /<span class="hi0-art-history-banner__text tabular-nums" role="status" aria-live="polite" aria-atomic="true">Viewing v2 · Latest is v5<\/span>/,
    'Status text span must expose role="status" aria-live="polite" aria-atomic="true"',
  );

  // Error alert must be a sibling outside the polite status span
  assert.match(
    html,
    /<span class="hi0-art-history-banner__text tabular-nums"[^>]*>[^<]*<\/span><span class="hi0-art-history-banner__error" role="alert">Failed to restore version\.<\/span>/,
    'Error span must be a sibling role="alert" outside the polite live region',
  );

  // Action buttons must sit outside any live region
  const actionsIdx = html.indexOf('class="hi0-art-history-banner__actions"');
  assert.ok(actionsIdx > 0, 'Expected actions container');
  const actionsHtml = html.slice(actionsIdx);
  assert.doesNotMatch(actionsHtml, /aria-live=/, 'Action buttons must not be inside a live region');
  assert.match(actionsHtml, /data-action="artifact-history-compare"/);
  assert.match(actionsHtml, /data-action="artifact-history-latest"/);
  assert.match(actionsHtml, /data-action="artifact-history-restore"/);
});
