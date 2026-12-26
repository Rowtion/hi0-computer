import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FocusableScrollRegionProps } from '../src/ui';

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

test('FocusableScrollRegion renders div and pre with tabIndex=0, role=region, accessible name, and merged hi0-scroll-region class', async () => {
  const ui = await import('../src/ui');
  const primitives = await import('../src/ui/a11y-primitives');

  assert.equal(ui.FocusableScrollRegion, primitives.FocusableScrollRegion);

  const divProps: FocusableScrollRegionProps = {
    className: 'hi0-ql-card__body',
    'aria-label': 'report.md preview',
  };
  const divHtml = renderToStaticMarkup(
    React.createElement(ui.FocusableScrollRegion, divProps, 'Long document content'),
  );
  assert.match(divHtml, /^<div\b/);
  assert.match(divHtml, /\btabindex="0"/i);
  assert.match(divHtml, /\brole="region"/);
  assert.match(divHtml, /\baria-label="report\.md preview"/);
  assert.match(divHtml, /\bclass="hi0-scroll-region hi0-ql-card__body"/);

  const preProps: FocusableScrollRegionProps = {
    as: 'pre',
    'aria-labelledby': 'trace-heading',
  };
  const preHtml = renderToStaticMarkup(
    React.createElement(ui.FocusableScrollRegion, preProps, 'Error: stack trace'),
  );
  assert.match(preHtml, /^<pre\b/);
  assert.match(preHtml, /\btabindex="0"/i);
  assert.match(preHtml, /\brole="region"/);
  assert.match(preHtml, /\baria-labelledby="trace-heading"/);
  assert.match(preHtml, /\bclass="hi0-scroll-region"/);

  // Compile-time check: FocusableScrollRegion must require aria-label or aria-labelledby.
  // @ts-expect-error FocusableScrollRegion requires an accessible name
  const _missingLabel: FocusableScrollRegionProps = { className: 'only-class' };
  assert.ok(_missingLabel);
});

test('SurfaceErrorBoundary renders diagnostic pre via FocusableScrollRegion with tabIndex=0, role=region, and localized aria-label', async () => {
  const { SurfaceErrorBoundary } = await import('../src/components/SurfaceErrorBoundary');
  const inst = new SurfaceErrorBoundary({ surfaceName: 'Quick Look', children: null });
  inst.state = {
    hasError: true,
    reloading: false,
    isStaleChunk: false,
    diagnosticText: 'Surface: Quick Look\nError: Boom\nStack:\n  at render (app.tsx:10:2)',
    copied: false,
    retryNonce: 0,
  };

  const html = renderToStaticMarkup(inst.render() as React.ReactElement);
  const preMatch = html.match(/<pre\b[^>]*>/);
  assert.ok(preMatch, 'Expected diagnostic <pre> element to be rendered');
  const preTag = preMatch[0];
  assert.match(preTag, /\btabindex="0"/i);
  assert.match(preTag, /\brole="region"/);
  assert.match(preTag, /\baria-label="(?:Technical details|技术详情)"/);
  assert.match(preTag, /\bclass="[^"]*\bhi0-scroll-region\b[^"]*"/);
});

test('AppErrorBoundary renders diagnostic pre via FocusableScrollRegion with tabIndex=0, role=region, and localized aria-label', async () => {
  const { AppErrorBoundary } = await import('../src/components/AppErrorBoundary');
  const inst = new AppErrorBoundary({ children: null });
  inst.state = {
    hasError: true,
    reloading: false,
    isStaleChunk: false,
    errorMessage: 'Unhandled render failure',
    errorStack: 'Error: Unhandled render failure\n    at App (App.tsx:42:11)',
    componentStack: '\n    in App',
    copied: false,
    retryNonce: 0,
  };

  const html = renderToStaticMarkup(inst.render() as React.ReactElement);
  const preMatch = html.match(/<pre\b[^>]*>/);
  assert.ok(preMatch, 'Expected diagnostic <pre> element to be rendered');
  const preTag = preMatch[0];
  assert.match(preTag, /\btabindex="0"/i);
  assert.match(preTag, /\brole="region"/);
  assert.match(preTag, /\baria-label="(?:Technical details|技术详情)"/);
  assert.match(preTag, /\bclass="[^"]*\bhi0-scroll-region\b[^"]*"/);
});

test('SpaceQuickLookOverlay uses FocusableScrollRegion for HTML fallback, document body, and spreadsheet table', () => {
  const src = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );

  assert.match(src, /\bFocusableScrollRegion\b[\s\S]*from '\.\.\/ui'/);
  assert.match(
    src,
    /<FocusableScrollRegion\s+className="hi0-ql-table-wrap"\s+aria-label=\{sheet\.name\}/,
  );
  const cardBodyMatches = src.match(
    /<FocusableScrollRegion\s+className="hi0-ql-card__body"\s+aria-label=\{t\('quickLook\.previewRegionAria', \{ name: activeMeta\.name \}\)\}/g,
  );
  assert.equal(
    cardBodyMatches?.length,
    2,
    'Expected both HTML fallback and document preview .hi0-ql-card__body to use FocusableScrollRegion',
  );
  assert.doesNotMatch(
    src,
    /<div\s+className="hi0-ql-card__body"/,
    'No raw unfocusable .hi0-ql-card__body divs should remain',
  );
});

test('SettingsModal scopes FocusableScrollRegion to general/licenses read-only route', () => {
  const src = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');

  assert.match(src, /\bFocusableScrollRegion\b[\s\S]*from '\.\.\/ui'/);
  assert.match(
    src,
    /<SettingsScrollContainer\s+focusable=\{currentRoute === 'general\/licenses'\}\s+label=\{t\('settings\.about\.openSourceLicenses'\)\}\s+scrollRef=\{scrollRef\}/,
  );
  assert.match(
    src,
    /<FocusableScrollRegion\s+className="hi0-macset__scroll"\s+ref=\{scrollRef\}\s+aria-label=\{label\}/,
  );
});

test('global.css defines inset .hi0-scroll-region:focus-visible rule with forced-colors support', () => {
  const globalCss = readFileSync(resolve(consoleRoot, 'src/styles/global.css'), 'utf8');
  assert.match(
    globalCss,
    /\.hi0-scroll-region:focus-visible\s*\{[^}]*outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+var\(--hi0-focus-ring,\s*var\(--hi0-accent\)\);[^}]*outline-offset:\s*-2px;/,
  );
  assert.match(
    globalCss,
    /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.hi0-scroll-region:focus-visible\s*\{[^}]*outline:\s*var\(--hi0-focus-ring-width,\s*2px\)\s+solid\s+Highlight;[^}]*outline-offset:\s*-2px;/,
  );

  const qlCss = readFileSync(
    resolve(consoleRoot, 'src/components/space-quick-look.css'),
    'utf8',
  );
  assert.doesNotMatch(
    qlCss,
    /\.hi0-ql-table-wrap:focus-visible/,
    'space-quick-look.css should defer .hi0-ql-table-wrap:focus-visible to .hi0-scroll-region:focus-visible',
  );
});
