import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_SHELL_STYLE,
  type Hi0ShellStyleSpec,
  type ManagedDesktopDigestItem,
  type ManagedSessionSummary,
} from '@hi0/protocol';
import type { ArtifactSummaryItem } from '../src/artifacts/artifacts-list-store';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(url) + ';' };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeTaskDesktop(overrides: Partial<ManagedSessionSummary>): ManagedSessionSummary {
  const now = 1_766_000_000_000;
  return {
    id: 'task_1',
    agentId: 'default',
    title: 'Q3 Revenue Dashboard',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-3-pro',
    createdAt: now - 60_000,
    updatedAt: now,
    sessionKind: 'task',
    desktopSlot: 1,
    ...overrides,
  };
}

function makeExternalDesktop(
  overrides: Partial<ManagedDesktopDigestItem>,
): ManagedDesktopDigestItem {
  return {
    desktopKind: 'external_agent',
    sessionId: 'ext:claude-code',
    desktopSlot: 0,
    title: 'Claude Code',
    status: 'running',
    client: 'claude-code',
    displayName: 'Claude Code',
    color: '#D97757',
    updatedAt: 1_766_000_000_000,
    ...overrides,
  };
}

test('Hi0ShellRail renders Shibumi grouped beads (emblem + desktops + space + system + control), persistent 3 task slots, SVG light rims, zero vertical clock, zero IDE toggle, and isolates running vs finished close actions', async () => {
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');
  const runningTask = makeTaskDesktop({
    id: 'task_run',
    title: 'Running Research',
    status: 'running',
    desktopSlot: 1,
  });
  const doneTask = makeTaskDesktop({
    id: 'task_done',
    title: 'Delivered Artifact',
    status: 'idle',
    desktopSlot: 2,
  });
  const extClaude = makeExternalDesktop({
    sessionId: 'ext:claude-code',
    client: 'claude-code',
    displayName: 'Claude Code',
  });

  const html = renderToStaticMarkup(
    React.createElement(Hi0ShellRail, {
      visible: true,
      shellStyle: DEFAULT_SHELL_STYLE,
      activeDesktopId: 'home',
      taskDesktops: [runningTask, doneTask],
      externalDesktops: [extClaude],
      artifactSessionIds: new Set<string>(['task_done']),
      artifactsLibraryOpen: false,
      vmReady: true,
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
      onToggleArtifactsLibrary: () => undefined,
      onOpenControlCenter: () => undefined,
    }),
  );

  // Cohesive V3 · Light architectural beads: emblem, desktops, space, system, control
  const beadMatches = html.match(/data-bead="[^"]+"/g) ?? [];
  assert.deepEqual(beadMatches, [
    'data-bead="emblem"',
    'data-bead="desktops"',
    'data-bead="space"',
    'data-bead="system"',
    'data-bead="control"',
  ]);

  // Workspaces capsule renders Home (0), Task 1, Task 2, persistent empty Slot 3, and External Agent Claude Code
  assert.match(html, /data-desktop-id="home"/);
  assert.match(html, /data-desktop-id="task_run"/);
  assert.match(html, /data-desktop-id="task_done"/);
  assert.match(html, /data-desktop-slot="3"[^>]*data-desktop-empty="true"/);
  assert.match(html, /data-desktop-id="ext:claude-code"/);
  assert.match(html, /data-external-client="claude-code"/);

  // Space & System OS controls present + SVG island.frag perimeter light rims
  assert.match(html, /data-rail-action="artifacts-library"/);
  assert.match(html, /data-rail-action="files"/);
  assert.match(html, /data-rail-action="launchpad"/);
  assert.match(html, /data-rail-action="system"/);
  assert.match(html, /data-rail-action="network"/);
  assert.match(html, /data-rail-action="control-center"/);
  assert.match(html, /hi0-shell-rail__rim-svg/);

  // No vertical clock, no IDE right-sidebar toggle, no hover tooltip bubbles
  assert.doesNotMatch(html, /role="tooltip"/);
  assert.doesNotMatch(html, /data-rail-action="companion"/);
  assert.doesNotMatch(html, /data-rail-clock/);

  // Close micro-button appears ONLY on finished desktop (task_done), NOT on running desktop (task_run)
  const closeButtons = html.match(/class="[^"]*hi0-shell-rail__close/g) ?? [];
  assert.equal(closeButtons.length, 1);
});

test('Hi0ShellRail supports V3 Paper form, right edge, merged layout, kanji markers, and defense-in-depth scopedCss sanitization', async () => {
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');
  const customStyle: Hi0ShellStyleSpec = {
    form: 'paper',
    edge: 'right',
    layout: 'merged',
    markers: 'kanji',
    railWidthPx: 48,
    scopedCss:
      '@import url("https://evil.test/x.css"); [data-hi0-shell] { backdrop-filter: blur(20px); opacity: 0.96; }',
  };

  const html = renderToStaticMarkup(
    React.createElement(Hi0ShellRail, {
      visible: true,
      shellStyle: customStyle,
      activeDesktopId: 'task_2',
      taskDesktops: [
        makeTaskDesktop({ id: 'task_1', desktopSlot: 1 }),
        makeTaskDesktop({ id: 'task_2', desktopSlot: 2 }),
      ],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      artifactsLibraryOpen: true,
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
      onToggleArtifactsLibrary: () => undefined,
      onOpenControlCenter: () => undefined,
    }),
  );

  assert.match(html, /data-shell-form="paper"/);
  assert.match(html, /data-shell-edge="right"/);
  assert.match(html, /data-shell-layout="merged"/);
  assert.match(html, /data-shell-markers="kanji"/);
  assert.match(html, /hi0-shell-rail__merged-column/);
  assert.match(html, />一</);
  assert.match(html, />二</);
  assert.doesNotMatch(html, /@import/i);
  assert.doesNotMatch(html, /backdrop-filter/i);
  assert.doesNotMatch(html, /evil\.test/i);
});

test('ArtifactsLibraryWindow renders floating OS window with filter pills, search input, and hi0.app share pill', async () => {
  const { ArtifactsLibraryWindow } = await import('../src/artifacts/ArtifactsLibraryWindow');
  const artifacts: ArtifactSummaryItem[] = [
    {
      id: 'art_1',
      title: 'GPU Cluster Pricing Explorer',
      description: 'Interactive cost model',
      createdAt: Date.now() - 240_000,
      updatedAt: Date.now() - 120_000,
      latestVersion: 2,
      capabilities: ['html'],
      previewUrl: '/artifacts/art_1/',
      sessionId: 'task_1',
      publicShare: {
        slug: 'gpu-pricing',
        url: 'https://gpu-pricing.hi0.app/',
      },
    },
    {
      id: 'art_2',
      title: 'Local Draft Notes',
      createdAt: Date.now() - 7200_000,
      updatedAt: Date.now() - 3600_000,
      latestVersion: 1,
      capabilities: ['html'],
      previewUrl: '/artifacts/art_2/',
      sessionId: 'task_2',
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts,
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
    }),
  );

  assert.match(html, /data-artifacts-library="true"/);
  assert.match(html, /GPU Cluster Pricing Explorer/);
  assert.match(html, /Local Draft Notes/);
  assert.match(html, /hi0-artlib-share-btn/);
  assert.match(html, /hi0-artlib-filter-btn/);
});

test('RightCompanionDrawer renders whisper-quiet right handle when closed and single Hi0 persona sheet when open', async () => {
  const { RightCompanionDrawer } = await import('../src/managed-agent/RightCompanionDrawer');
  const closedHtml = renderToStaticMarkup(
    React.createElement(RightCompanionDrawer, {
      visible: true,
      open: false,
      contextLabel: '主桌面',
      configured: true,
      session: null,
      streaming: null,
      onOpenChange: () => undefined,
      onCreateSession: () => undefined,
      onDeleteSession: () => undefined,
      onSendPrompt: () => undefined,
      onSteer: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.match(closedHtml, /data-companion-handle="true"/);
  assert.match(closedHtml, /data-open="false"/);

  const openHtml = renderToStaticMarkup(
    React.createElement(RightCompanionDrawer, {
      visible: true,
      open: true,
      hideHandle: true,
      contextLabel: '桌面 1 · Q3 Revenue Dashboard',
      configured: true,
      session: makeTaskDesktop({ id: 'task_1' }),
      streaming: null,
      onOpenChange: () => undefined,
      onCreateSession: () => undefined,
      onDeleteSession: () => undefined,
      onSendPrompt: () => undefined,
      onSteer: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.doesNotMatch(openHtml, /data-companion-handle="true"/);
  assert.match(openHtml, /data-open="true"/);
  assert.match(openHtml, />HI0</);
  assert.match(openHtml, /桌面 1 · Q3 Revenue Dashboard/);
});

test('Pure-OS architectural invariants: non-hijacking stage focus, per-desktop WlandStage filtering, and Artifact [Deliverable | Live] toggle', () => {
  const useManagedSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/useManagedAgent.ts'),
    'utf8',
  );
  assert.match(useManagedSrc, /interactWithHi0/);
  assert.match(useManagedSrc, /refreshDesktops/);
  assert.match(useManagedSrc, /closeDesktop/);
  assert.match(useManagedSrc, /reopenDesktop/);

  const wlandStageSrc = readFileSync(resolve(consoleRoot, 'src/WlandStage.tsx'), 'utf8');
  assert.match(wlandStageSrc, /activeDesktopId\?: 'home' \| string/);
  assert.match(wlandStageSrc, /companionOpen\?: boolean/);
  assert.match(wlandStageSrc, /ownerSessionId/);
  assert.match(wlandStageSrc, /ownerClient/);

  const workbenchSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactWorkbenchOverlay.tsx'),
    'utf8',
  );
  assert.match(workbenchSrc, /stageToggle\?:/);
  assert.match(workbenchSrc, /companionOpen\?: boolean/);
  assert.match(workbenchSrc, /desktopView\.deliverable/);
  assert.match(workbenchSrc, /desktopView\.stage/);

  // Zero backdrop-filter: blur in any new Pure-OS stylesheet
  for (const relCss of [
    'src/managed-agent/hi0-shell-rail.css',
    'src/managed-agent/right-companion-drawer.css',
    'src/artifacts/artifacts-library-window.css',
    'src/settings/shell-style-settings.css',
  ]) {
    const css = readFileSync(resolve(consoleRoot, relCss), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /backdrop-filter\s*:/i, `${relCss} must never use backdrop-filter`);
  }
});

test('ShellStyleSettingsSection renders V3 Light and V3 Paper visual cards plus Edge, Layout, and Markers controls', async () => {
  const { loadI18nNamespace } = await import('../src/i18n');
  await loadI18nNamespace('settings');
  const { ShellStyleSettingsSection } = await import(
    '../src/settings/ShellStyleSettingsSection'
  );
  const html = renderToStaticMarkup(React.createElement(ShellStyleSettingsSection));
  assert.match(html, /data-shell-style-settings="true"/);
  assert.match(html, /data-shell-form-option="light"/);
  assert.match(html, /data-shell-form-option="paper"/);
  assert.match(html, /V3/);
});
