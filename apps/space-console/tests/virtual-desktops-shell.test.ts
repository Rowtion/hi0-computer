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

test('Hi0ShellRail renders strictly 3 permanent Material Design 3 OS icons (Artifacts Library, Apps | Settings) with zero legacy Files/History clutter', async () => {
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');

  const html = renderToStaticMarkup(
    React.createElement(Hi0ShellRail, {
      visible: true,
      shellStyle: DEFAULT_SHELL_STYLE,
      artifactsLibraryOpen: false,
      onToggleArtifactsLibrary: () => undefined,
      onOpenControlCenter: () => undefined,
    }),
  );

  assert.match(html, /data-shell-form="material"/);
  assert.match(html, /data-shell-layout="floating"/);
  assert.match(html, /data-rail-action="artifacts-library"/);
  assert.match(html, /data-rail-action="launchpad"/);
  assert.match(html, /data-rail-action="control-center"/);
  assert.doesNotMatch(html, /data-rail-action="files"/);
  assert.doesNotMatch(html, /data-rail-action="new-task"/);
  assert.doesNotMatch(html, /role="tooltip"/);
  assert.doesNotMatch(html, /data-rail-clock/);
});

test('Hi0ShellRail supports Outlined form, right edge, split layout, and defense-in-depth scopedCss sanitization', async () => {
  const { Hi0ShellRail } = await import('../src/managed-agent/Hi0ShellRail');
  const customStyle: Hi0ShellStyleSpec = {
    form: 'outlined',
    edge: 'right',
    layout: 'split',
    markers: 'kanji',
    railWidthPx: 64,
    scopedCss:
      '@import url("https://evil.test/x.css"); [data-hi0-shell] { backdrop-filter: blur(20px); opacity: 0.96; }',
  };

  const html = renderToStaticMarkup(
    React.createElement(Hi0ShellRail, {
      visible: true,
      shellStyle: customStyle,
      artifactsLibraryOpen: true,
      onToggleArtifactsLibrary: () => undefined,
      onOpenControlCenter: () => undefined,
    }),
  );

  assert.match(html, /data-shell-form="outlined"/);
  assert.match(html, /data-shell-edge="right"/);
  assert.match(html, /data-shell-layout="split"/);
  assert.doesNotMatch(html, /@import/i);
  assert.doesNotMatch(html, /backdrop-filter/i);
  assert.doesNotMatch(html, /evil\.test/i);
});

test('Hi0WorkspaceStrip renders serene idle Dynamic Island + left switcher orb on Home, hides when visible=false, and morphs on active tasks', async () => {
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

  const hiddenHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: false,
      activeDesktopId: 'home',
      taskDesktops: [],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.equal(hiddenHtml, '', 'Top Dynamic Island must stay hidden when visible=false');

  const idleHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'home',
      taskDesktops: [],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(idleHtml, /data-workspace-strip="true"/);
  assert.match(idleHtml, /data-serene="true"/);
  assert.match(idleHtml, /data-state="ready"/);
  assert.match(idleHtml, /data-mission-control-trigger="true"/);
  assert.match(idleHtml, /data-execution-flow-trigger="true"/);

  // Expanding the serene Dynamic Island on idle Home shows clean empty execution log (never fake chat summary)
  const idleExpandedHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'home',
      taskDesktops: [],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
      onExpandActivity: () => undefined,
      initialFlowPopoverOpen: true,
    }),
  );
  assert.match(idleExpandedHtml, /hi0-execution-popover__empty/);
  assert.doesNotMatch(idleExpandedHtml, /data-terminal-summary="true"/);

  // Expanding with real liveHierarchies renders the authentic 4-tier ActivityTimeline
  const withTimelineHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'home',
      taskDesktops: [],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      liveHierarchies: [
        {
          client: 'hi0-builtin',
          userDisplayName: 'Hi0',
          traceId: 'trace-auto-1',
          traceTitle: 'Daily Brief Sync',
          traceSource: 'declared',
          turnId: 'turn-1',
          turnIndex: 1,
          turnTitle: 'Collecting morning updates',
          turnStatus: 'running',
          turnStartedAt: 1_766_000_000_000,
          turnElapsedMs: 4_200,
          activePhaseId: 'ph-1',
          stepCount: 2,
          phases: [
            {
              id: 'ph-1',
              index: 0,
              title: 'Scanning sources',
              kind: 'browse',
              groupKey: 'browse:0',
              source: 'declared',
              status: 'running',
              startedAt: 1_766_000_000_000,
              finishedAt: 1_766_000_004_200,
              elapsedMs: 4_200,
              stepCount: 2,
              stepSeqs: [1, 2],
              targets: [],
              outputs: [],
            },
          ],
        },
      ],
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
      onExpandActivity: () => undefined,
      initialFlowPopoverOpen: true,
    }),
  );
  assert.match(withTimelineHtml, /hi0-hier/);
  assert.match(withTimelineHtml, /Scanning sources/);

  const runningTask = makeTaskDesktop({
    id: 'task_run',
    title: '暗夜幸存者',
    status: 'running',
    desktopSlot: 1,
  });
  const doneTask = makeTaskDesktop({
    id: 'task_done',
    title: 'HN 调研看板',
    status: 'idle',
    desktopSlot: 2,
  });
  const extClaude = makeExternalDesktop({
    sessionId: 'ext:claude-code',
    client: 'claude-code',
    displayName: 'Claude Code',
  });

  const activeHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'task_run',
      taskDesktops: [runningTask, doneTask],
      externalDesktops: [extClaude],
      artifactSessionIds: new Set<string>(['task_done']),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );

  assert.match(activeHtml, /data-workspace-strip="true"/);
  assert.doesNotMatch(activeHtml, /data-companion-open="true"/);
  assert.match(activeHtml, /hi0-workspace-strip__spaces-orb/);
  assert.match(activeHtml, /data-mission-control-trigger="true"/);
  assert.match(activeHtml, /aria-label="4"/);
  assert.match(activeHtml, /data-state="working"/);
  assert.match(activeHtml, /暗夜幸存者/);
  assert.match(activeHtml, /data-execution-flow-trigger="true"/);
  assert.match(activeHtml, /<canvas\b/);

  // Clicking the left standalone round switcher button opens Mission Control showing all spaces
  const overviewHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'task_run',
      taskDesktops: [runningTask, doneTask],
      externalDesktops: [extClaude],
      artifactSessionIds: new Set<string>(['task_done']),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
      initialOverviewOpen: true,
    }),
  );
  assert.match(overviewHtml, /data-mission-control="true"/);
  assert.match(overviewHtml, /暗夜幸存者/);
  assert.match(overviewHtml, /HN 调研看板/);
  assert.match(overviewHtml, /data-desktop-id="ext:claude-code"/);
  assert.match(overviewHtml, /Claude Code/);
});

test('ArtifactsLibraryWindow renders frameless matte gallery with underline tabs, grid/list toggle, New button, and share globe', async () => {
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
      onCreateNew: () => undefined,
    }),
  );

  assert.match(html, /data-artifacts-library="true"/);
  assert.doesNotMatch(html, /data-companion-open="true"/);
  assert.match(html, /data-companion-side="right"/);
  assert.match(html, /GPU Cluster Pricing Explorer/);
  assert.match(html, /Local Draft Notes/);
  assert.match(html, /role="tablist"/);
  assert.match(html, /hi0-artlib-globe-btn/);
  assert.match(html, /hi0-artlib-bottom-fade/);
  assert.doesNotMatch(html, /hi0-artlib-crumb/);

  const companionRightHtml = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts,
      companionOpen: true,
      companionSide: 'right',
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
      onCreateNew: () => undefined,
    }),
  );
  assert.match(companionRightHtml, /data-companion-open="true"/);
  assert.match(companionRightHtml, /data-companion-side="right"/);

  const companionLeftHtml = renderToStaticMarkup(
    React.createElement(ArtifactsLibraryWindow, {
      open: true,
      artifacts,
      companionOpen: true,
      companionSide: 'left',
      onClose: () => undefined,
      onOpenArtifact: () => undefined,
      onCreateNew: () => undefined,
    }),
  );
  assert.match(companionLeftHtml, /data-companion-open="true"/);
  assert.match(companionLeftHtml, /data-companion-side="left"/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /<ArtifactsLibraryWindow[\s\S]*?companionOpen=\{companionDrawerOpen\}[\s\S]*?companionSide=\{companionSide\}/,
  );

  const artLibSrc = readFileSync(
    resolve(consoleRoot, 'src/artifacts/ArtifactsLibraryWindow.tsx'),
    'utf8',
  );
  assert.match(
    artLibSrc,
    /<SystemWindow[\s\S]*?companionOpen=\{companionOpen\}[\s\S]*?companionSide=\{companionSide\}/,
  );
  const sysWinSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SystemWindow.tsx'),
    'utf8',
  );
  assert.match(sysWinSrc, /const COMPANION_DRAWER_CLEARANCE = 432;/);
  assert.match(sysWinSrc, /if \(companionSide === 'left'\)/);

  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  );
  assert.match(artLibCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
});

test('RightCompanionDrawer renders whisper-quiet handle when closed and borderless standalone Hi0ImPanel when open (zero top Hi0 header, zero task monitor boxes)', async () => {
  const { RightCompanionDrawer } = await import('../src/managed-agent/RightCompanionDrawer');
  const closedHtml = renderToStaticMarkup(
    React.createElement(RightCompanionDrawer, {
      visible: true,
      open: false,
      configured: true,
      session: null,
      streaming: null,
      onOpenChange: () => undefined,
      onSendPrompt: () => undefined,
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
      configured: true,
      session: {
        ...makeTaskDesktop({ id: 'main_1', sessionKind: 'main', desktopSlot: 0, title: 'Hi0' }),
        messages: [
          {
            id: 'm1',
            sessionId: 'main_1',
            role: 'user',
            text: '帮我做个暗夜幸存者小游戏',
            createdAt: 1_766_000_000_000,
          },
          {
            id: 'm2',
            sessionId: 'main_1',
            role: 'assistant',
            text: '已经为你做好「暗夜幸存者」了。',
            linkedSessionId: 'task_1',
            createdAt: 1_766_000_010_000,
          },
        ],
      },
      streaming: null,
      artifactsBySessionId: new Map([
        [
          'task_1',
          {
            sessionId: 'task_1',
            artifactId: 'art_1',
            title: '暗夜幸存者',
            previewUrl: '/artifacts/art_1/',
            thumbUrl: null,
          },
        ],
      ]),
      onOpenChange: () => undefined,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.doesNotMatch(openHtml, /data-companion-handle="true"/);
  assert.match(openHtml, /data-open="true"/);
  assert.match(openHtml, /data-im-panel="true"/);
  assert.doesNotMatch(openHtml, /hi0-companion-sheet__header/);
  assert.doesNotMatch(openHtml, /hi0-im-task-card/);
  assert.match(openHtml, /帮我做个暗夜幸存者小游戏/);
  assert.match(openHtml, /hi0-im__artifact-card/);
});

test('Pure-OS architectural invariants: matte Cloud × Abyss + M3 Gemini surfaces (zero backdrop-filter: blur), per-desktop WlandStage filtering, and Artifact toggle', () => {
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
  assert.match(workbenchSrc, /desktopView\.viewStage/);
  assert.match(workbenchSrc, /desktopView\.stage/);

  // Zero raw `backdrop-filter: blur(...)` literals; OS shell overlays use the sanctioned `--hi0-os-surface-blur` token.
  for (const relCss of [
    'src/managed-agent/hi0-shell-rail.css',
    'src/managed-agent/hi0-workspace-strip.css',
    'src/managed-agent/hi0-im-panel.css',
    'src/managed-agent/right-companion-drawer.css',
    'src/artifacts/artifacts-library-window.css',
  ]) {
    const css = readFileSync(resolve(consoleRoot, relCss), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(
      css,
      /(?:-webkit-)?backdrop-filter\s*:\s*[^;]*blur\s*\(/i,
      `${relCss} must never hardcode raw backdrop-filter: blur(...) literals`,
    );
  }
  for (const frostedCss of [
    'src/managed-agent/hi0-shell-rail.css',
    'src/managed-agent/hi0-workspace-strip.css',
    'src/managed-agent/right-companion-drawer.css',
    'src/artifacts/artifacts-library-window.css',
  ]) {
    const css = readFileSync(resolve(consoleRoot, frostedCss), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(
      css,
      /backdrop-filter\s*:\s*var\(\s*--hi0-os-surface-blur\s*\)/i,
      `${frostedCss} must apply the unified frosted OS surface token --hi0-os-surface-blur`,
    );
  }
  const artLibCss = readFileSync(
    resolve(consoleRoot, 'src/artifacts/artifacts-library-window.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');
  const artLibWindowRule = artLibCss.match(/\.hi0-artlib-window\s*\{[^}]*\}/);
  assert.ok(artLibWindowRule, 'artifacts-library-window.css must define .hi0-artlib-window');
  assert.match(
    artLibWindowRule[0],
    /backdrop-filter\s*:\s*var\(\s*--hi0-os-surface-blur\s*\)/i,
    '.hi0-artlib-window must use the canonical OS frosted glass token --hi0-os-surface-blur',
  );
  const stripCssFrosted = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');
  const stripMainRule = stripCssFrosted.match(/\.hi0-workspace-strip\s*\{[^}]*\}/);
  assert.ok(stripMainRule, 'hi0-workspace-strip.css must define .hi0-workspace-strip');
  assert.match(
    stripMainRule[0],
    /backdrop-filter\s*:\s*var\(\s*--hi0-os-surface-blur\s*\)/i,
    '.hi0-workspace-strip must apply the canonical OS frosted glass token --hi0-os-surface-blur',
  );
});

test('Phase 2.1/2.2 convergence: retires Shibumi ShellStyleSettingsSection, ActivitySidebar, and AgentActivityDrawer while preserving converged shell and thought heading extraction', async () => {
  const settingsSrc = readFileSync(resolve(consoleRoot, 'src/settings/SettingsModal.tsx'), 'utf8');
  assert.doesNotMatch(settingsSrc, /ShellStyleSettingsSection|shibumi/i);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.doesNotMatch(appSrc, /<ActivitySidebar\b|<AgentActivityDrawer\b|activity-sidebar-store/);
  assert.match(appSrc, /<Hi0ShellRail\b/);
  assert.match(appSrc, /<Hi0WorkspaceStrip\b/);
  assert.match(appSrc, /<RightCompanionDrawer\b/);
  assert.match(appSrc, /<NeedsYouTray\b/);
  assert.match(appSrc, /voiceBootstrapPhase !== 'abyss'/);
  assert.match(appSrc, /data-strip-visible=\{workspaceStripVisible \? 'true' : 'false'\}/);
  assert.match(appSrc, /pendingQuestion=\{floatingPendingQuestion\}/);

  // Floating NeedsYouTray matte fallback card must be clickable (pointer-events: auto),
  // styled with canonical matte OS surface tokens, and stacked cleanly above Hi0WorkspaceStrip!
  const diCss = readFileSync(
    resolve(consoleRoot, 'src/agent-island/dynamic-island-morph.css'),
    'utf8',
  );
  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const stripTokenMatch = tokensCss.match(/--hi0-z-workspace-strip:\s*(\d+)/);
  const stripHostTokenRef = stripCss.match(
    /\.hi0-workspace-strip-host\s*\{[\s\S]*?z-index:\s*var\(--hi0-z-workspace-strip\s*,\s*(\d+)\)/,
  );
  const overlayZMatch = diCss.match(
    /\.hi0-di-anchor\[data-needs-you-overlay='true'\]\s*\{[\s\S]*?z-index:\s*(\d+)/,
  );
  assert.ok(
    stripTokenMatch && stripHostTokenRef && overlayZMatch,
    'Workspace strip token, host var() usage, and floating NeedsYouTray overlay must declare z-index',
  );
  assert.equal(
    Number(stripTokenMatch[1]),
    Number(stripHostTokenRef[1]),
    'Workspace strip CSS fallback must match --hi0-z-workspace-strip token value',
  );
  assert.ok(
    Number(overlayZMatch[1]) > Number(stripTokenMatch[1]),
    `Floating NeedsYouTray overlay z-index (${overlayZMatch[1]}) must exceed Hi0WorkspaceStrip (${stripTokenMatch[1]})`,
  );
  const cardMatch = diCss.match(/\.hi0-di-card\s*\{[\s\S]*?\}/);
  assert.ok(cardMatch, 'dynamic-island-morph.css must style .hi0-di-card for floating NeedsYouTray');
  assert.match(cardMatch[0], /pointer-events:\s*auto/);
  assert.match(cardMatch[0], /background:\s*var\(--hi0-os-surface-bg\)/);
  assert.match(cardMatch[0], /box-shadow:\s*var\(--hi0-os-surface-shadow\)/);
  assert.doesNotMatch(cardMatch[0], /backdrop-filter\s*:/i);
});

test('Pass 7b: Execution popover z-index exceeds subtitles, fades subtitles while open, labels browser_script/desktop_input/browser_action accurately, and collapses consecutive completed steps', async () => {
  const { collapseExecutionFlowSteps, formatLocalizedToolStepLabel } = await import(
    '../src/managed-agent/task-stage-phase'
  );
  const enDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const tEn = (key: string) => enDict[key] ?? key;
  const tZh = (key: string) => zhDict[key] ?? key;

  assert.equal(formatLocalizedToolStepLabel('browser_script', tEn), 'Running browser script…');
  assert.equal(formatLocalizedToolStepLabel('browser_script', tZh), '执行浏览器脚本…');
  assert.equal(formatLocalizedToolStepLabel('desktop_input', tEn), 'Controlling live screen…');
  assert.equal(formatLocalizedToolStepLabel('desktop_input', tZh), '操控实时画面…');
  assert.equal(formatLocalizedToolStepLabel('browser_action', tEn), 'Interacting with webpage…');
  assert.equal(formatLocalizedToolStepLabel('browser_action', tZh), '操作当前网页…');
  assert.equal(formatLocalizedToolStepLabel('open_url_or_app', tEn), 'Browsing and collecting sources…');

  const collapsed = collapseExecutionFlowSteps(
    [
      { callId: 'c1', toolName: 'open_url_or_app', status: 'completed' },
      { callId: 'c2', toolName: 'browser_script', status: 'completed' },
      { callId: 'c3', toolName: 'browser_script', status: 'completed' },
      { callId: 'c4', toolName: 'browser_script', status: 'completed' },
      { callId: 'c5', toolName: 'browser_script', status: 'running' },
    ],
    tEn,
    5,
  );
  assert.deepEqual(collapsed, [
    { key: 'c1', label: 'Browsing and collecting sources…', status: 'completed', count: 1 },
    { key: 'c2', label: 'Running browser script…', status: 'completed', count: 3 },
    { key: 'c5', label: 'Running browser script…', status: 'running', count: 1 },
  ]);

  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  const tokensCss = readFileSync(resolve(consoleRoot, 'src/styles/tokens.css'), 'utf8');
  const stripZ = Number(tokensCss.match(/--hi0-z-workspace-strip:\s*(\d+)/)?.[1] ?? 0);
  const activityZ = Number(tokensCss.match(/--hi0-z-fullscreen-activity:\s*(\d+)/)?.[1] ?? 0);
  const quickLookZ = Number(tokensCss.match(/--hi0-z-fullscreen-quicklook:\s*(\d+)/)?.[1] ?? 0);
  const settingsZ = Number(tokensCss.match(/--z-overlay-settings:\s*(\d+)/)?.[1] ?? 0);
  const launcherZ = Number(tokensCss.match(/--z-overlay-launcher:\s*(\d+)/)?.[1] ?? 0);
  const dockZ = Number(tokensCss.match(/--hi0-z-dock:\s*(\d+)/)?.[1] ?? 0);
  const missionZ = Number(
    stripCss.match(/\.hi0-mission-backdrop\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0,
  );
  assert.match(
    stripCss,
    /\.hi0-workspace-strip-host\s*\{[^}]*z-index:\s*var\(--hi0-z-workspace-strip,\s*\d+\)/,
    '.hi0-workspace-strip-host must use the --hi0-z-workspace-strip token',
  );
  assert.ok(
    stripZ > dockZ && stripZ < activityZ,
    `Expected --hi0-z-workspace-strip (${stripZ}) between desktop dock (${dockZ}) and Activity fullscreen (${activityZ})`,
  );
  assert.ok(
    stripZ < quickLookZ && stripZ < settingsZ && stripZ < launcherZ,
    `Expected --hi0-z-workspace-strip (${stripZ}) below Quick Look (${quickLookZ}), Settings (${settingsZ}), and Launchpad (${launcherZ})`,
  );
  assert.ok(missionZ > 4550, `Expected .hi0-mission-backdrop z-index (${missionZ}) > 4550`);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /onPopoverOpenChange=\{setWorkspacePopoverOpen\}/);
  assert.match(appSrc, /subtitleSuppressed=\{workspacePopoverOpen \|\| settingsOpen \|\| launcherOpen\}/);
});

test('Top capsule 3-zone polish & IM running inline status: auto-compact tags ("2048 冲高分" -> "2048"), persistent center log trigger when idle, main-task visibility, and localized IM tool status', async () => {
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');
  const { Hi0ImPanel } = await import('../src/managed-agent/Hi0ImPanel');

  // 1. "2048 冲高分" compresses to "2048", idle completed task still renders persistent center flow pill, 3 distinct zones
  const idle2048 = makeTaskDesktop({
    id: 'task_2048',
    title: '2048 冲高分',
    status: 'idle',
    desktopSlot: 1,
  });
  const stripHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'task_2048',
      taskDesktops: [idle2048],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(stripHtml, /hi0-workspace-strip-row/);
  assert.match(stripHtml, /hi0-workspace-strip__spaces-orb/);
  assert.match(stripHtml, /data-serene="true"/);
  assert.match(stripHtml, /hi0-di-island__space-tag">2048<\/span>/);
  assert.match(stripHtml, /data-execution-flow-trigger="true"/);
  assert.match(stripHtml, /data-mission-control-trigger="true"/);
  // Left standalone switcher button must appear before the main Dynamic Island in DOM order
  assert.ok(
    stripHtml.indexOf('data-mission-control-trigger="true"') <
      stripHtml.indexOf('data-execution-flow-trigger="true"'),
    'Left detached switcher button must precede the main Dynamic Island',
  );

  // 2. Main-space running task surfaces top capsule even with 0 background Task Desktops
  const mainRun = makeTaskDesktop({
    id: 'main_run',
    sessionKind: 'main',
    title: 'Main',
    status: 'running',
    desktopSlot: null,
  });
  const mainStripHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      activeDesktopId: 'home',
      taskDesktops: [],
      externalDesktops: [],
      mainRunningTask: mainRun,
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(mainStripHtml, /data-workspace-strip="true"/);
  assert.match(mainStripHtml, /data-running="true"/);

  // 3. Hi0ImRunningStatus localizes tool names (never leaks `hi0_execute`) and stays visible under streaming prose during active tool calls
  const imHtml = renderToStaticMarkup(
    React.createElement(Hi0ImPanel, {
      configured: true,
      session: {
        ...mainRun,
        messages: [],
      },
      streaming: {
        sessionId: 'main_run',
        startedAt: Date.now() - 3_000,
        text: '正在为你整理结果…',
        thought: '',
        tools: [
          {
            callId: 'c_exec_1',
            toolName: 'hi0_execute',
            status: 'running',
            startedAt: Date.now() - 2_000,
          },
        ],
      },
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.match(imHtml, /正在为你整理结果…/);
  assert.match(imHtml, /data-im-running-status="true"/);
  assert.match(imHtml, /hi0-im__typing--followup/);
  assert.doesNotMatch(imHtml, /hi0_execute/);
});

test('Hi0WorkspaceStrip recedes on full-screen modals, disables pointer events and focus, and respects reduced motion', async () => {
  const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');
  const runningTask = makeTaskDesktop({
    id: 'task_recede',
    title: 'Active Task',
    status: 'running',
    desktopSlot: 1,
  });

  const recededHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      receded: true,
      activeDesktopId: 'task_recede',
      taskDesktops: [runningTask],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(
    recededHtml,
    /<div\b[^>]*class="hi0-workspace-strip-host"[^>]*data-workspace-strip="true"[^>]*data-receded="true"[^>]*inert=""[^>]*aria-hidden="true"/,
  );
  assert.doesNotMatch(recededHtml, /data-popover-open="true"/);

  const activeHtml = renderToStaticMarkup(
    React.createElement(Hi0WorkspaceStrip, {
      visible: true,
      receded: false,
      activeDesktopId: 'task_recede',
      taskDesktops: [runningTask],
      externalDesktops: [],
      artifactSessionIds: new Set<string>(),
      onSelectDesktop: () => undefined,
      onCloseTaskDesktop: () => undefined,
    }),
  );
  assert.match(activeHtml, /data-workspace-strip="true"/);
  assert.doesNotMatch(activeHtml, /data-receded="true"/);
  assert.doesNotMatch(activeHtml, /\binert\b/);
  assert.doesNotMatch(activeHtml, /class="hi0-workspace-strip-host"[^>]*aria-hidden="true"/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /const workspaceStripReceded =\s*launcherOpen \|\|\s*Boolean\(fullscreenWindow\);/,
  );
  assert.match(appSrc, /<Hi0WorkspaceStrip[\s\S]*?receded=\{workspaceStripReceded\}/);

  const stripCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/hi0-workspace-strip.css'),
    'utf8',
  );
  assert.match(stripCss, /\.hi0-workspace-strip-host\[data-receded='true'\]\s*\{[\s\S]*?opacity:\s*0;/);
  assert.match(
    stripCss,
    /\.hi0-workspace-strip-host\[data-receded='true'\]\s+\.hi0-workspace-strip[\s\S]*?pointer-events:\s*none;/,
  );
  assert.match(
    stripCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.hi0-workspace-strip-host\[data-receded='true'\]\s*\{[\s\S]*?transform:\s*none;/,
  );
});
