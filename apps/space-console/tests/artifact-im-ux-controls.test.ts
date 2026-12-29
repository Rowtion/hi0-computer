import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as { React?: unknown }).React = React;

const cssLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default "";',
    };
  }
  return nextLoad(url, context);
}
`;

register(
  `data:text/javascript,${encodeURIComponent(cssLoaderSource)}`,
  pathToFileURL(import.meta.filename),
);

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('Quick Look upgrade prompt uses plain language without raw tool names or /workspace/ paths', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const start = appSrc.indexOf('onUpgradeToArtifact={');
  assert.ok(start >= 0, 'onUpgradeToArtifact handler should exist in App.tsx');
  const handlerSnippet = appSrc.slice(start, start + 900);
  assert.doesNotMatch(handlerSnippet, /hi0_artifact_publish/);
  assert.doesNotMatch(handlerSnippet, /hi0_artifact_check/);
  assert.doesNotMatch(handlerSnippet, /\/workspace\/\$\{/);
});

test('Hi0ImPanel renders Configure Model CTA when unconfigured and localized phase label when running a tool', async () => {
  const { setLocale } = await import('../src/i18n');
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel');

  setLocale('en');
  const unconfiguredHtml = renderToStaticMarkup(
    React.createElement(Hi0ImPanel, {
      configured: false,
      session: null,
      streaming: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(unconfiguredHtml, /Configure Model/);
  assert.doesNotMatch(unconfiguredHtml, /Settings \(⌘,\)/);

  const runningHtml = renderToStaticMarkup(
    React.createElement(Hi0ImPanel, {
      configured: true,
      session: {
        id: 'sess-1',
        title: 'Test',
        status: 'running',
        createdAt: 1,
        updatedAt: 2,
        messages: [],
      } as never,
      streaming: {
        sessionId: 'sess-1',
        text: '',
        thought: '',
        startedAt: Date.now() - 2000,
        tools: [
          {
            callId: 'c1',
            toolName: 'hi0_artifact_publish',
            status: 'running',
          },
        ],
      } as never,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.doesNotMatch(runningHtml, /hi0_artifact_publish/);
  assert.match(runningHtml, /Publishing interactive artifact|Publishing|artifact/i);

  setLocale('zh-Hans');
  const zhUnconfiguredHtml = renderToStaticMarkup(
    React.createElement(Hi0ImPanel, {
      configured: false,
      session: null,
      streaming: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(zhUnconfiguredHtml, /配置模型/);
});

test('ArtifactInspectorDrawer prefers human-readable anchor label over raw selector and exposes DB edit/cancel and diff truncation keys', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  const { ArtifactInspectorDrawer } = await import('../src/artifacts/ArtifactInspectorDrawer');

  await setLocale('en');
  await loadI18nNamespace('artifacts');

  const html = renderToStaticMarkup(
    React.createElement(ArtifactInspectorDrawer, {
      artifactId: 'art-1',
      activeVersion: 2,
      versions: [
        { n: 1, createdAt: 1, files: ['index.html'] },
        { n: 2, createdAt: 2, files: ['index.html'] },
      ],
      initialTab: 'comments',
      pendingAnchor: {
        selector: 'div#app > section.kpi:nth-child(2) > button.primary',
        label: 'Q4 Total Revenue card',
        quote: '$4,820,400',
      },
      onClose: () => undefined,
    }),
  );
  assert.match(html, /Pinned element: Q4 Total Revenue card/);

  const drawerSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactInspectorDrawer.tsx'),
    'utf8',
  );
  assert.match(drawerSrc, /artifact\.db\.editDoc/);
  assert.match(drawerSrc, /artifact\.db\.cancelEdit/);
  assert.match(drawerSrc, /artifact\.diff\.truncatedNotice/);
  assert.match(drawerSrc, /artifact\.diff\.showAll/);
  assert.doesNotMatch(drawerSrc, /setEditingDocPath\(doc\.path\);[\s\S]{0,200}artifact\.tabs\.source/);

  const enArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  const zhArts = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/artifacts.json'), 'utf8'),
  ) as Record<string, string>;
  for (const key of [
    'artifact.db.editDoc',
    'artifact.db.cancelEdit',
    'artifact.diff.truncatedNotice',
    'artifact.diff.showAll',
  ]) {
    assert.ok(enArts[key], `en/artifacts.json missing ${key}`);
    assert.ok(zhArts[key], `zh-Hans/artifacts.json missing ${key}`);
  }
  assert.equal(enArts['artifact.tabs.source'], 'Source');
  assert.equal(enArts['artifact.db.editDoc'], 'Edit JSON');
  assert.equal(enArts['artifact.db.cancelEdit'], 'Cancel');
});

test('ArtifactToolbarExtras keeps version switching and Diff only in the top-level vN popover', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  const { ArtifactToolbarExtras } = await import('../src/artifacts/ArtifactToolbarExtras');

  await setLocale('en');
  await loadI18nNamespace('artifacts');

  const toolbarSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactToolbarExtras.tsx'),
    'utf8',
  );
  assert.match(toolbarSrc, /hi0-art-version-popover/);
  assert.doesNotMatch(toolbarSrc, /hi0-art-menu-select/);
  const diffMatches = toolbarSrc.match(/openInspector\('diff'\)/g) ?? [];
  assert.equal(diffMatches.length, 1, 'Diff should only appear once (inside the vN version popover)');

  const html = renderToStaticMarkup(
    React.createElement(ArtifactToolbarExtras, {
      artifactId: 'art-1',
      versions: [
        { n: 1, createdAt: 1, files: ['index.html'] },
        { n: 2, createdAt: 2, files: ['index.html'] },
      ],
      selectedVersion: null,
      onSelectVersion: () => undefined,
      viewport: 'full',
      onSelectViewport: () => undefined,
      inspectorOpen: false,
      onToggleInspector: () => undefined,
      annotateMode: false,
      onToggleAnnotate: () => undefined,
      onOpenLanShare: () => undefined,
    }),
  );
  assert.match(html, /v2/);
});

test('ArtifactsLibraryWindow renders OS-appropriate shortcut and actionable empty states', async () => {
  const { setLocale } = await import('../src/i18n');
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');

  setLocale('en');
  const origDocument = globalThis.document;
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: { dataset: { hi0Shell: 'windows' } } },
    });
    const winEmptyHtml = renderToStaticMarkup(
      React.createElement(ArtifactsLibraryWindow, {
        open: true,
        artifacts: [],
        onClose: () => undefined,
        onOpenArtifact: () => undefined,
        onCreateNew: () => undefined,
      }),
    );
    assert.match(winEmptyHtml, /Ctrl\+F/);
    assert.doesNotMatch(winEmptyHtml, /⌘F/);
    assert.match(winEmptyHtml, /hi0-artlib-empty[\s\S]*New/);

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { documentElement: { dataset: { hi0Shell: 'macos' } } },
    });
    const macHtml = renderToStaticMarkup(
      React.createElement(ArtifactsLibraryWindow, {
        open: true,
        artifacts: [],
        onClose: () => undefined,
        onOpenArtifact: () => undefined,
        onCreateNew: () => undefined,
      }),
    );
    assert.match(macHtml, /⌘F/);
  } finally {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: origDocument,
    });
  }

  const enDesktop = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDesktop = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  assert.equal(enDesktop['artifactsLibrary.clearFilters'], 'Clear filters');
  assert.equal(zhDesktop['artifactsLibrary.clearFilters'], '清除筛选');
});
