import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import type { GuestAppInfo } from '../src/app-catalog';
import type { ManagedSessionSummary } from '../src/managed-agent/types';
import type { LiveWorkspaceOutput } from '../src/types/activity';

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
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

const here = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(here, '..');

test('DesktopEntryLayer Scheme A renders Historical Tasks card with smart titles, inline preview thumbs, draggable layout, and task-history-model parsing', async () => {
  const { setLocale } = await import('../src/i18n');
  const {
    DesktopEntryLayer,
    clampDesktopCardPosition,
    resolveDesktopCardOverlap,
    selectDesktopClusterApps,
    selectDesktopRecentTasks,
    snapDesktopCardPosition,
  } = await import('../src/managed-agent/DesktopEntryLayer');
  const {
    isSubstantiveTask,
    isTrivialVoiceGreetingTitle,
    parseManagedToolTrace,
    resolveTaskDisplayTitle,
  } = await import('../src/lib/task-history-model');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  assert.equal(isTrivialVoiceGreetingTitle('你好。'), true);
  assert.equal(isTrivialVoiceGreetingTitle('Hello hello.'), true);
  assert.equal(isTrivialVoiceGreetingTitle('Live Voice'), true);
  assert.equal(isTrivialVoiceGreetingTitle('你会跑生物信息学分析吗?'), false);

  const apps: GuestAppInfo[] = [
    {
      id: 'chromium',
      title: 'Chromium',
      kind: 'builtin',
      category: 'browser',
      installed: true,
      preinstalled: true,
      running: true,
      pid: 12,
    },
    {
      id: 'foot',
      title: 'Terminal',
      kind: 'builtin',
      category: 'system',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'org.codeberg.dnkl.foot',
      title: 'Foot',
      kind: 'desktop',
      category: 'system',
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
  ];

  assert.deepEqual(
    selectDesktopClusterApps(apps).map((a) => a.id),
    ['chromium', 'foot'],
  );

  const sessions: ManagedSessionSummary[] = [
    {
      id: 'wrun_noise',
      agentId: 'default',
      title: 'Hello hello.',
      status: 'idle',
      provider: 'gemini',
      model: 'auto',
      createdAt: 10000,
      updatedAt: 10000,
    },
    {
      id: 'wrun_luad',
      agentId: 'default',
      title: '你好。',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-4-neon',
      createdAt: 9000,
      updatedAt: 9000,
    },
    {
      id: 'wrun_brca',
      agentId: 'default',
      title: '你会跑生物信息学分析吗?',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-4-neon',
      createdAt: 8000,
      updatedAt: 8000,
    },
  ];

  const outputs: LiveWorkspaceOutput[] = [
    {
      path: 'out/LUAD_report.html',
      name: 'LUAD_report.html',
      title: '肺腺癌 (LUAD) 差异分析报告',
      area: 'out',
      size: 55000,
      mtimeMs: 9000,
      isDirectory: false,
      sessionId: 'wrun_luad',
    },
    {
      path: 'out/fig1_volcano.png',
      name: 'fig1_volcano.png',
      title: 'GSE15852 火山图',
      area: 'out',
      size: 128000,
      mtimeMs: 8000,
      isDirectory: false,
      sessionId: 'wrun_brca',
    },
    {
      path: 'out/fig2_heatmap.png',
      name: 'fig2_heatmap.png',
      title: 'GSE15852 热图',
      area: 'out',
      size: 140000,
      mtimeMs: 7900,
      isDirectory: false,
      sessionId: 'wrun_brca',
    },
  ];

  // Noise session is filtered out; greeting session with outputs gets smart title from primary deliverable
  assert.equal(isSubstantiveTask(sessions[0], []), false);
  assert.equal(
    resolveTaskDisplayTitle(sessions[1], [outputs[0]], '新会话'),
    '肺腺癌 (LUAD) 差异分析报告',
  );

  const recentTasks = selectDesktopRecentTasks(sessions, outputs, [], '新会话', 3);
  assert.equal(recentTasks.length, 2);
  assert.equal(recentTasks[0].title, '肺腺癌 (LUAD) 差异分析报告');
  assert.equal(recentTasks[1].title, '你会跑生物信息学分析吗?');
  assert.equal(recentTasks[1].outputs.length, 2);

  // Per-step tool trace parsing extracts readable command, stdout, and clickable produced files
  const outMap = new Map(outputs.map((o) => [o.path, o]));
  const parsed = parseManagedToolTrace(
    {
      callId: 'c1',
      toolName: 'shell',
      status: 'completed',
      startedAt: 1000,
      endedAt: 2400,
      inputPreview: JSON.stringify({ command: 'python3 plot_volcano.py --out /workspace/out/fig1_volcano.png' }),
      outputPreview: JSON.stringify({ stdout: 'Saved /workspace/out/fig1_volcano.png', exitCode: 0 }),
    },
    outMap,
    'zh-Hans',
  );
  assert.equal(parsed.actionLabel, '运行命令');
  assert.match(parsed.inputBlock, /^\$ python3 plot_volcano\.py/);
  assert.match(parsed.outputBlock, /Saved \/workspace\/out\/fig1_volcano\.png/);
  assert.equal(parsed.producedOutputs.length, 1);
  assert.equal(parsed.producedOutputs[0].name, 'fig1_volcano.png');

  // Draggable card clamp & magnetic snap
  assert.deepEqual(
    clampDesktopCardPosition({ x: -100, y: 10 }, { w: 296, h: 214 }, { w: 1440, h: 900 }),
    { x: 16, y: 48 },
  );
  assert.deepEqual(
    snapDesktopCardPosition(
      { x: 30, y: 280 },
      { w: 296, h: 132 },
      { x: 26, y: 52 },
      { w: 296, h: 214 },
      { w: 1440, h: 900 },
    ),
    { x: 26, y: 278 },
  );

  // Stale saved layout from shorter card must auto-separate with zero overlap
  const resolved = resolveDesktopCardOverlap(
    { tasks: { x: 26, y: 52 }, apps: { x: 26, y: 256 } },
    { tasks: { w: 296, h: 310 }, apps: { w: 296, h: 132 } },
    { w: 1440, h: 900 },
    'tasks',
  );
  assert.deepEqual(resolved.apps, { x: 26, y: 374 }, 'Apps card must shift cleanly below taller Tasks card');

  const html = renderToStaticMarkup(
    React.createElement(DesktopEntryLayer, {
      visible: true,
      wallpaperTone: 'dark',
      sessions,
      outputs,
      unseenOutputsCount: 2,
      apps,
      onOpenTaskHistory: () => undefined,
      onOpenOutputItem: () => undefined,
      onOpenLaunchpad: () => undefined,
      onLaunchApp: () => undefined,
    }),
  );

  assert.match(html, /data-glass-host=""/);
  assert.match(html, /data-card-id="tasks"/);
  assert.match(html, /data-card-id="apps"/);
  assert.match(html, />历史任务</);
  assert.match(html, /肺腺癌 \(LUAD\) 差异分析报告/);
  assert.match(html, /你会跑生物信息学分析吗\?/);
  assert.match(html, /\/api\/space\/thumb/);
  assert.match(html, /hi0-dcard__app-pip/);

  const emptyLightHtml = renderToStaticMarkup(
    React.createElement(DesktopEntryLayer, {
      visible: true,
      receded: true,
      wallpaperTone: 'light',
      sessions: [],
      outputs: [],
      unseenOutputsCount: 0,
      apps: [],
      onOpenTaskHistory: () => undefined,
      onOpenLaunchpad: () => undefined,
    }),
  );
  assert.match(emptyLightHtml, /data-wallpaper-tone="light"/);
  assert.match(emptyLightHtml, /data-receded="true"/);
  assert.match(emptyLightHtml, /暂无历史任务/);
});

test('App.tsx cuts SpaceOutputsBoard, keeps Quick Look + Historical Tasks panel, and wires Spirit Orb Settings satellite dot', async () => {
  const css = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/desktop-entries.css'),
    'utf8',
  );
  assert.match(css, /hi0-dcard-slot/);
  assert.match(css, /hi0-dcard__tasks/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /:focus-visible/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<DesktopEntryLayer\b/);
  assert.doesNotMatch(appSrc, /<DesktopEdgeSidebar\b/, 'Top-center Dynamic Island notch dropdown must be removed');
  assert.doesNotMatch(appSrc, /<SpaceOutputsBoard\b/, 'Decorative Outputs Moodboard must be cut');
  assert.match(appSrc, /<SpaceQuickLookOverlay\b/, 'Native Quick Look preview must be preserved');
  assert.match(appSrc, /onOpenSystemSettings=\{\(\) => setSettingsOpen\(true\)\}/);

  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const orbHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
      onOpenSystemSettings: () => undefined,
    }),
  );
  assert.match(orbHtml, /hi0-spirit-orb-kbd-trigger[^>]*data-satellite="keyboard"[^>]*data-side="right"/);
  assert.match(orbHtml, /hi0-spirit-orb-settings-trigger[^>]*data-satellite="settings"[^>]*data-side="left"/);
});

function collectElementsByType<P>(
  node: React.ReactNode,
  targetType: React.ComponentType<P>,
  out: Array<React.ReactElement<P>> = [],
): Array<React.ReactElement<P>> {
  if (Array.isArray(node)) {
    for (const child of node) collectElementsByType(child, targetType, out);
    return out;
  }
  if (!React.isValidElement(node)) return out;
  if (node.type === targetType) {
    out.push(node as React.ReactElement<P>);
  }
  const props = node.props as { children?: React.ReactNode };
  if (props.children !== undefined) {
    collectElementsByType(props.children, targetType, out);
  }
  return out;
}

function captureElementTree<P>(
  component: (props: P) => React.ReactNode,
  props: P,
): React.ReactNode {
  let tree: React.ReactNode = null;
  function Probe() {
    tree = component(props);
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  return tree;
}

test('GlassCard forwards disabled to GlassLayer and DesktopEntryLayer disables both cards when receded', async () => {
  const { GlassCard } = await import('../src/components/liquid-glass/glass-card');
  const { GlassLayer } = await import('../src/components/liquid-glass/glass-layer');
  const { DesktopEntryLayer } = await import('../src/managed-agent/DesktopEntryLayer');

  // GlassCard defaults disabled to false and forwards disabled={true} to GlassLayer
  const defaultCardTree = captureElementTree(GlassCard, { children: 'Visible card' });
  const defaultLayers = collectElementsByType(defaultCardTree, GlassLayer);
  assert.equal(defaultLayers.length, 1);
  assert.equal(defaultLayers[0].props.disabled, false);

  const disabledCardTree = captureElementTree(GlassCard, {
    disabled: true,
    children: 'Receded card',
  });
  const disabledLayers = collectElementsByType(disabledCardTree, GlassLayer);
  assert.equal(disabledLayers.length, 1);
  assert.equal(disabledLayers[0].props.disabled, true);

  const baseProps = {
    visible: true,
    wallpaperTone: 'dark' as const,
    sessions: [],
    outputs: [],
    unseenOutputsCount: 0,
    apps: [],
    onOpenTaskHistory: () => undefined,
    onOpenLaunchpad: () => undefined,
  };

  // Visible desktop cards keep liquid-glass enabled
  const visibleTree = captureElementTree(DesktopEntryLayer, {
    ...baseProps,
    receded: false,
  });
  const visibleCards = collectElementsByType(visibleTree, GlassCard);
  assert.equal(visibleCards.length, 2);
  assert.deepEqual(
    visibleCards.map((card) => (card.props as Record<string, unknown>)['data-entry']),
    ['tasks', 'apps'],
  );
  assert.deepEqual(
    visibleCards.map((card) => card.props.disabled),
    [false, false],
  );

  // Receded desktop cards disable both GlassCard instances while preserving data-receded="true"
  const recededTree = captureElementTree(DesktopEntryLayer, {
    ...baseProps,
    receded: true,
  });
  assert.ok(React.isValidElement(recededTree));
  assert.equal((recededTree.props as Record<string, unknown>)['data-receded'], 'true');
  const recededCards = collectElementsByType(recededTree, GlassCard);
  assert.equal(recededCards.length, 2);
  assert.deepEqual(
    recededCards.map((card) => (card.props as Record<string, unknown>)['data-entry']),
    ['tasks', 'apps'],
  );
  assert.deepEqual(
    recededCards.map((card) => card.props.disabled),
    [true, true],
  );

  // SSR markup remains intact when receded
  const recededHtml = renderToStaticMarkup(
    React.createElement(DesktopEntryLayer, { ...baseProps, receded: true }),
  );
  assert.match(recededHtml, /data-receded="true"/);
  assert.match(recededHtml, /data-entry="tasks"/);
  assert.match(recededHtml, /data-entry="apps"/);
});

test('GLASS_CSS and GlassLayer enforce forced-colors and prefers-reduced-transparency fallbacks', async () => {
  const { GLASS_CSS, GlassLayer } = await import('../src/components/liquid-glass/glass-layer');

  assert.match(
    GLASS_CSS,
    /@media\s*\(\s*forced-colors\s*:\s*active\s*\)/,
    'GLASS_CSS must include @media (forced-colors: active) fallback rules',
  );
  assert.match(GLASS_CSS, /background\s*:\s*Canvas\s*!important/);
  assert.match(GLASS_CSS, /color\s*:\s*CanvasText\s*!important/);
  assert.match(GLASS_CSS, /border\s*:\s*1px solid CanvasText\s*!important/);
  assert.match(GLASS_CSS, /canvas\[data-glass-canvas\]\s*\{\s*display\s*:\s*none\s*!important\s*\}/);

  const layerSrc = readFileSync(
    resolve(consoleRoot, 'src/components/liquid-glass/glass-layer.tsx'),
    'utf8',
  );
  assert.match(layerSrc, /matchMedia\(\s*['"]\(prefers-reduced-transparency:\s*reduce\)['"]\s*\)/);
  assert.match(layerSrc, /matchMedia\(\s*['"]\(forced-colors:\s*active\)['"]\s*\)/);
  assert.match(layerSrc, /addEventListener\(\s*['"]change['"]/);

  const html = renderToStaticMarkup(React.createElement(GlassLayer, { material: 'clear' }));
  assert.match(html, /data-glass-canvas=""/);
});

test('GlassCard enforces minimum contrast tint floors and DesktopEntryLayer avoids 0.08 tint', async () => {
  const { GlassCard } = await import('../src/components/liquid-glass/glass-card');
  const { GlassLayer } = await import('../src/components/liquid-glass/glass-layer');
  const { DesktopEntryLayer } = await import('../src/managed-agent/DesktopEntryLayer');

  // Default GlassCard preserves 0.85 light and 0.62 dark tints
  const defaultTree = captureElementTree(GlassCard, { children: 'Default card' });
  const defaultLayer = collectElementsByType(defaultTree, GlassLayer)[0];
  assert.equal(defaultLayer.props.tint, 0.85);
  assert.equal(defaultLayer.props.optics?.dark?.tint, 0.62);

  // Low tint values like 0.08 are clamped up to contrast-safe floors
  const clampedTree = captureElementTree(GlassCard, {
    tint: 0.08,
    optics: { dark: { tint: 0.08 } },
    children: 'Clamped card',
  });
  const clampedLayer = collectElementsByType(clampedTree, GlassLayer)[0];
  assert.ok((clampedLayer.props.tint ?? 0) >= 0.72, `expected light tint >= 0.72, got ${clampedLayer.props.tint}`);
  assert.ok(
    (clampedLayer.props.optics?.dark?.tint ?? 0) >= 0.62,
    `expected dark tint >= 0.62, got ${clampedLayer.props.optics?.dark?.tint}`,
  );

  // DesktopEntryLayer passes readable tint values (>= 0.62) in both dark and light tones
  for (const wallpaperTone of ['dark', 'light'] as const) {
    const tree = captureElementTree(DesktopEntryLayer, {
      visible: true,
      wallpaperTone,
      sessions: [],
      outputs: [],
      unseenOutputsCount: 0,
      apps: [],
      onOpenTaskHistory: () => undefined,
      onOpenLaunchpad: () => undefined,
    });
    const cards = collectElementsByType(tree, GlassCard);
    assert.equal(cards.length, 2);
    for (const card of cards) {
      assert.ok(
        (card.props.tint ?? 0) >= 0.62,
        `DesktopEntryLayer (${wallpaperTone}) glassTint must be >= 0.62, got ${card.props.tint}`,
      );
    }
  }
});

test('desktop-entries.css and managed-stage.css meet WCAG reduced-transparency and widget border contrast', async () => {
  const checkScriptUrl = pathToFileURL(
    resolve(consoleRoot, '../../packages/design-system/scripts/check-design-system.mjs'),
  ).href;
  const { contrastRatio } = (await import(checkScriptUrl)) as {
    contrastRatio: (a: string, b: string, backdrop?: string | null) => number;
  };

  const entriesCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/desktop-entries.css'),
    'utf8',
  );
  const reducedMatch = entriesCss.match(
    /@media\s*\(\s*prefers-reduced-transparency\s*:\s*reduce\s*\)\s*\{([\s\S]*?)\n\}/,
  );
  assert.ok(reducedMatch, 'desktop-entries.css must define @media (prefers-reduced-transparency: reduce)');
  const reducedBlock = reducedMatch[1];

  // Card-scoped local custom property contract & zero light-wallpaper child selector leaks
  assert.match(
    entriesCss,
    /\.hi0-dentry-layer\[data-wallpaper-tone='light'\]\s+\.hi0-dcard\[data-glass-tone='dark'\][\s\S]*?--dcard-ink:\s*#f4f8ff/,
    'Dark glass tone selector must include light wallpaper qualifier and define --dcard-ink: #f4f8ff',
  );
  assert.match(
    entriesCss,
    /\.hi0-dcard\[data-glass-tone='light'\],\s*\.hi0-dentry-layer\[data-wallpaper-tone='light'\]\s+\.hi0-dcard:not\(\[data-glass-tone\]\)\s*\{[\s\S]*?--dcard-ink:\s*#111827/,
    'Light glass and pre-sample light-wallpaper fallback must define light-glass --dcard-* tokens',
  );
  assert.doesNotMatch(
    entriesCss,
    /\.hi0-dentry-layer\[data-wallpaper-tone='light'\]\s+\.hi0-dcard__/,
    'No descendant selector may pair .hi0-dentry-layer[data-wallpaper-tone="light"] directly with a .hi0-dcard__* child class',
  );
  assert.match(
    entriesCss,
    /\.hi0-dcard__move-btn:hover,\s*\.hi0-dcard__move-btn\[data-open='true'\]\s*\{[\s\S]*?background:\s*var\(--dcard-hover-bg\);[\s\S]*?border-color:\s*var\(--dcard-hover-border\);/,
    'Move button hover/open state must consume card-scoped --dcard-hover-* tokens instead of global theme tokens',
  );
  assert.match(
    entriesCss,
    /\.hi0-dcard__count\s*\{[\s\S]*?background:\s*var\(--dcard-count-bg\);/,
    'Neutral count pill must consume card-scoped --dcard-count-bg token',
  );
  assert.match(
    entriesCss,
    /\.hi0-dcard__count\[data-unseen='true'\]\s*\{[\s\S]*?background:\s*var\(--hi0-accent\);[\s\S]*?color:\s*#ffffff;/,
    'Unseen count pill must remain on var(--hi0-accent) with #ffffff ink',
  );

  // Single card-level reduced-transparency override remapping --dcard-* to canonical semantic tokens
  assert.match(reducedBlock, /background:\s*var\(--hi0-card\)/);
  assert.match(reducedBlock, /border-color:\s*var\(--hi0-border\)/);
  assert.match(
    reducedBlock,
    /\.hi0-dentry-layer\[data-wallpaper-tone='light'\]\s+\.hi0-dcard\[data-glass-tone='dark'\]/,
    'Reduced transparency card rule must also override light-wallpaper + dark-glass selector',
  );
  assert.match(reducedBlock, /--dcard-ink:\s*var\(--hi0-ink\)/);
  assert.match(reducedBlock, /--dcard-hover-bg:\s*var\(--hi0-control-hover\)/);
  assert.match(reducedBlock, /--dcard-hover-border:\s*var\(--hi0-border-strong\)/);
  assert.match(reducedBlock, /--dcard-count-bg:\s*var\(--hi0-sunken\)/);
  assert.match(reducedBlock, /--dcard-task-bg:\s*var\(--hi0-sunken\)/);
  assert.match(reducedBlock, /--dcard-task-border:\s*var\(--hi0-border\)/);
  assert.match(reducedBlock, /--dcard-task-hover-bg:\s*var\(--hi0-control-hover\)/);
  assert.match(reducedBlock, /--dcard-chip-bg:\s*var\(--hi0-control\)/);
  assert.match(reducedBlock, /--dcard-chip-border:\s*var\(--hi0-border\)/);
  assert.match(reducedBlock, /--dcard-chip-hover-bg:\s*var\(--hi0-control-hover\)/);
  assert.match(reducedBlock, /--dcard-chip-hover-border:\s*var\(--hi0-border-strong\)/);
  assert.match(reducedBlock, /--dcard-ext-web:\s*var\(--hi0-accent-text\)/);
  assert.match(reducedBlock, /--dcard-ext-doc:\s*var\(--hi0-warning\)/);
  assert.match(reducedBlock, /--dcard-ext-data:\s*var\(--hi0-success\)/);
  assert.match(reducedBlock, /--dcard-ext-opacity:\s*1/);
  assert.match(reducedBlock, /--dcard-empty-border:\s*var\(--hi0-border\)/);
  assert.match(reducedBlock, /--dcard-pip-ring:\s*var\(--hi0-card\)/);
  assert.match(reducedBlock, /--dcard-plate-bg:\s*var\(--hi0-sunken\)/);
  assert.match(reducedBlock, /--dcard-plate-border:\s*var\(--hi0-border\)/);
  assert.doesNotMatch(
    reducedBlock,
    /\.hi0-dcard__/,
    'Reduced transparency media query must remap card-scoped tokens in a single card-level block without duplicating child selectors',
  );
  assert.doesNotMatch(
    entriesCss,
    /backdrop-filter\s*:\s*[^;]*blur\s*\(/i,
    'desktop-entries.css must remain matte-compliant with zero backdrop-filter blur',
  );

  // Verify reduced-transparency semantic token pairs meet WCAG AA (>= 4.5:1 text, >= 3.0:1 borders)
  const tokensCss = readFileSync(
    resolve(consoleRoot, 'src/styles/generated-tokens.css'),
    'utf8',
  );
  const parseTokens = (block: string) => {
    const map: Record<string, string> = {};
    for (const m of block.matchAll(/(--hi0-[a-z-]+):\s*([^;]+);/g)) {
      map[m[1]] = m[2].trim();
    }
    return map;
  };
  const lightBlock = tokensCss.match(/:root\[data-theme="light"\][\s\S]*?\{([\s\S]*?)\n\}/);
  const darkBlock = tokensCss.match(/:root\[data-theme="dark"\][\s\S]*?\{([\s\S]*?)\n\}/);
  assert.ok(lightBlock && darkBlock, 'generated-tokens.css must define light and dark theme blocks');
  for (const [themeName, tokens] of [
    ['light', parseTokens(lightBlock[1])],
    ['dark', parseTokens(darkBlock[1])],
  ] as const) {
    const textPairs: ReadonlyArray<[string, string, string]> = [
      ['ink on card', tokens['--hi0-ink'], tokens['--hi0-card']],
      ['ink on sunken', tokens['--hi0-ink'], tokens['--hi0-sunken']],
      ['ink on control', tokens['--hi0-ink'], tokens['--hi0-control']],
      ['ink on control-hover', tokens['--hi0-ink'], tokens['--hi0-control-hover']],
      ['web badge on control', tokens['--hi0-accent-text'], tokens['--hi0-control']],
      ['web badge on control-hover', tokens['--hi0-accent-text'], tokens['--hi0-control-hover']],
      ['doc badge on control', tokens['--hi0-warning'], tokens['--hi0-control']],
      ['doc badge on control-hover', tokens['--hi0-warning'], tokens['--hi0-control-hover']],
      ['data badge on control', tokens['--hi0-success'], tokens['--hi0-control']],
      ['data badge on control-hover', tokens['--hi0-success'], tokens['--hi0-control-hover']],
    ];
    for (const [label, fg, bg] of textPairs) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= 4.5,
        `${themeName} reduced-transparency ${label} (${fg} on ${bg}) must be >= 4.5:1, got ${ratio.toFixed(2)}:1`,
      );
    }
    const borderRatio = contrastRatio(tokens['--hi0-border'], tokens['--hi0-card']);
    assert.ok(
      borderRatio >= 3.0,
      `${themeName} reduced-transparency card border must be >= 3.0:1, got ${borderRatio.toFixed(2)}:1`,
    );
  }

  // GlassCard emits zero inert Tailwind utility classes and uses inline positioning on shadow span
  const { GlassCard } = await import('../src/components/liquid-glass/glass-card');
  const glassCardHtml = renderToStaticMarkup(
    React.createElement(GlassCard, { className: 'hi0-dcard hi0-dcard--tasks' }, 'Card body'),
  );
  assert.match(glassCardHtml, /data-glass-host=""/);
  assert.match(glassCardHtml, /class="hi0-dcard hi0-dcard--tasks"/);
  const renderedClassAttrs = [...glassCardHtml.matchAll(/class="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(renderedClassAttrs, ['hi0-dcard hi0-dcard--tasks']);
  const bareGlassCardHtml = renderToStaticMarkup(React.createElement(GlassCard, null, 'Bare card'));
  assert.deepEqual(
    [...bareGlassCardHtml.matchAll(/class="([^"]*)"/g)].map((m) => m[1]),
    [],
    'GlassCard without className must not emit fallback Tailwind classes',
  );
  assert.match(
    glassCardHtml,
    /<span aria-hidden="true" style="[^"]*position:absolute[^"]*inset:0[^"]*border-radius:inherit[^"]*pointer-events:none[^"]*z-index:-2/,
    'GlassCard shadow span must use inline positioning styles',
  );
  const glassCardCode = readFileSync(
    resolve(consoleRoot, 'src/components/liquid-glass/glass-card.tsx'),
    'utf8',
  ).replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(
    glassCardCode,
    /bg-white\/|dark:bg-|backdrop-blur-|rounded-\[28px\]|rounded-\[inherit\]|pointer-events-none/,
    'glass-card.tsx must not contain inert Tailwind utility classes',
  );

  const stageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  const darkWidgetBorder = stageCss.match(
    /\.hi0-dwidget\[data-tone='dark'\][\s\S]*?border-color:\s*(rgb\([^)]+\))/,
  );
  const lightWidgetBorder = stageCss.match(
    /\.hi0-dwidget\[data-tone='light'\][\s\S]*?border-color:\s*(rgb\([^)]+\))/,
  );
  assert.ok(darkWidgetBorder, 'Dark widget border-color rule must exist');
  assert.ok(lightWidgetBorder, 'Light widget border-color rule must exist');
  assert.ok(
    contrastRatio(darkWidgetBorder[1], 'rgb(13, 20, 30)') >= 3.0,
    `Dark widget border ${darkWidgetBorder[1]} must be >= 3.0:1`,
  );
  assert.ok(
    contrastRatio(lightWidgetBorder[1], '#FFFFFF') >= 3.0,
    `Light widget border ${lightWidgetBorder[1]} must be >= 3.0:1`,
  );
});

test('SpiritOrbDock keeps typing and settings satellites visible at rest on configured desktops and wires configured hover tooltip', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');

  const baseProps = {
    visible: true,
    session: null,
    streaming: null,
    lastError: null,
    onSendPrompt: () => undefined,
    onCancel: () => undefined,
    onAnswerQuestion: () => undefined,
    onCreateNewSession: () => undefined,
    onOpenFullActivitySession: () => undefined,
    onOpenAgentSettings: () => undefined,
    onOpenSystemSettings: () => undefined,
  };

  // 1. Configured desktop at rest: both satellites are visible & clickable with subtle resting state
  const configuredHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        configured: true,
      }),
    ),
  );
  assert.match(
    configuredHtml,
    /hi0-spirit-orb-kbd-trigger"[^>]*data-satellite="keyboard"[^>]*data-side="right"[^>]*data-slot="0"[^>]*data-visible="true"[^>]*data-resting="true"/,
  );
  assert.match(
    configuredHtml,
    /hi0-spirit-orb-settings-trigger"[^>]*data-satellite="settings"[^>]*data-side="left"[^>]*data-slot="0"[^>]*data-visible="true"[^>]*data-resting="true"/,
  );
  assert.match(configuredHtml, /title="(?:Type a message|文字输入) \((?:⌘|Ctrl\+)K\)"/);
  assert.match(configuredHtml, /title="(?:Settings|设置) \((?:⌘|Ctrl\+),\)"/);

  // 2. Dormant (unconfigured) desktop: keyboard trigger omitted, settings trigger hidden at rest
  const dormantHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        configured: false,
      }),
    ),
  );
  assert.doesNotMatch(dormantHtml, /hi0-spirit-orb-kbd-trigger/);
  assert.match(
    dormantHtml,
    /hi0-spirit-orb-settings-trigger"[^>]*data-visible="false"/,
  );
  assert.doesNotMatch(dormantHtml, /hi0-spirit-orb-settings-trigger"[^>]*data-resting="true"/);

  // 3. Active live voice: satellites hide at rest so visual focus stays on the orb
  const liveVoiceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        configured: true,
        liveVoiceActive: true,
        liveVoiceStatus: 'listening',
      }),
    ),
  );
  assert.match(
    liveVoiceHtml,
    /hi0-spirit-orb-kbd-trigger"[^>]*data-visible="false"/,
  );
  assert.match(
    liveVoiceHtml,
    /hi0-spirit-orb-settings-trigger"[^>]*data-visible="false"/,
  );

  // 4. CSS maintains >=36px hit target and resting contrast via design tokens
  const stageCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/managed-stage.css'),
    'utf8',
  );
  assert.match(
    stageCss,
    /\.hi0-spirit-orb-kbd-trigger,\s*\.hi0-spirit-orb-settings-trigger\s*\{[^}]*width:\s*36px;[^}]*height:\s*36px;/,
  );
  assert.match(
    stageCss,
    /\.hi0-spirit-orb-kbd-trigger\[data-resting='true'\],\s*\.hi0-spirit-orb-settings-trigger\[data-resting='true'\]\s*\{[^}]*opacity:\s*0\.82;/,
  );

  // 5. Configured hover tooltip uses managed.orb.hoverWakeHint and stays gated off during drag/error/reveal
  const dockSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.match(dockSrc, /t\('managed\.orb\.hoverWakeHint'\)/);
  assert.match(
    dockSrc,
    /orbHovered\s*&&\s*!dragOffset\s*&&\s*!visibleVoiceError\s*&&\s*!isAbyssOrRevealing/,
  );
});

test('DesktopEntryLayer caches drag dimensions, drags via CSS transforms without per-frame setLayout or glass-measure, and disables drag transitions', () => {
  const layerSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopEntryLayer.tsx'),
    'utf8',
  );
  const css = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/desktop-entries.css'),
    'utf8',
  );

  // CSS: active drag disables 180ms transform transition and hints will-change: transform
  const draggingRule = css.match(/\.hi0-dcard-slot\[data-dragging='true'\]\s*\{([^}]*)\}/);
  assert.ok(draggingRule, '.hi0-dcard-slot[data-dragging="true"] rule must exist');
  assert.match(draggingRule[1], /transition:\s*none;/);
  assert.match(draggingRule[1], /will-change:\s*transform;/);

  // beginCardDrag caches both card sizes and viewport once at drag start
  const beginDragBlock = layerSrc.match(/const beginCardDrag = useCallback\(([\s\S]*?)\n  \);/);
  assert.ok(beginDragBlock, 'beginCardDrag callback must exist');
  assert.match(beginDragBlock[1], /sizes:\s*getCurrentCardSizes\(\)/);
  assert.match(beginDragBlock[1], /viewport:/);
  assert.match(beginDragBlock[1], /lastPoint:\s*null/);

  // flushMove applies translate3d(..., 0) scale(1.018), records lastPoint, and avoids setLayout / pingCardGlass
  const flushMoveBlock = layerSrc.match(/const flushMove = \(\) => \{([\s\S]*?)\n    \};/);
  assert.ok(flushMoveBlock, 'flushMove handler must exist');
  assert.match(flushMoveBlock[1], /sess\.lastPoint\s*=\s*nextPoint/);
  assert.match(flushMoveBlock[1], /slotEl\.style\.transform\s*=\s*`translate3d\(\$\{tx\}px,\s*\$\{ty\}px,\s*0\)\s*scale\(1\.018\)`/);
  assert.doesNotMatch(flushMoveBlock[1], /\bsetLayout\s*\(/);
  assert.doesNotMatch(flushMoveBlock[1], /\bpingCardGlass\s*\(/);

  // onPointerMove uses cached sizes/viewport instead of reading offsetWidth/offsetHeight per move
  const pointerMoveBlock = layerSrc.match(/const onPointerMove = \(ev: PointerEvent\) => \{([\s\S]*?)\n    \};/);
  assert.ok(pointerMoveBlock, 'onPointerMove handler must exist');
  assert.match(pointerMoveBlock[1], /sess\.sizes\[sess\.id\]/);
  assert.match(pointerMoveBlock[1], /sess\.sizes\[siblingId\]/);
  assert.match(pointerMoveBlock[1], /sess\.viewport/);
  assert.doesNotMatch(pointerMoveBlock[1], /offsetWidth|offsetHeight|getCardSize|getCurrentCardSizes/);

  // finishDrag clears inline transform, uses pending ?? lastPoint, commits once, and refreshes glass on drop
  const finishDragBlock = layerSrc.match(/const finishDrag = \(ev: PointerEvent\) => \{([\s\S]*?)\n    \};/);
  assert.ok(finishDragBlock, 'finishDrag handler must exist');
  assert.match(finishDragBlock[1], /const finalPoint = sess\.pending \?\? sess\.lastPoint/);
  assert.match(finishDragBlock[1], /slotEl\.style\.transform = ''/);
  assert.match(finishDragBlock[1], /setLayout\(nextLayout\)/);
  assert.match(finishDragBlock[1], /persistLayout\(nextLayout\)/);
  assert.match(finishDragBlock[1], /pingCardGlass\(\)/);
});

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

class SimpleCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP error'));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('CDP WebSocket connect timeout')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        res();
      });
      ws.addEventListener('error', (err) => {
        clearTimeout(timer);
        rej(new Error(`CDP WebSocket error: ${String(err)}`));
      });
    });
    return new SimpleCdpClient(ws);
  }

  send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`CDP command timed out: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error',
      );
    }
    return res.result?.value as T;
  }

  close() {
    this.ws.close();
  }
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (v: T) => boolean,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return last;
}

test('DesktopEntryLayer drag session caches card sizes, moves via translate3d without per-frame glass-measure, and commits on drop in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '/src/i18n';
import { DesktopEntryLayer } from '/src/managed-agent/DesktopEntryLayer';

function DragHarness() {
  const [mounted, setMounted] = useState(true);
  (window).__unmountDesktopLayer = () => setMounted(false);
  return (
    <I18nProvider>
      <div style={{ position: 'relative', width: '100vw', height: '100vh', background: '#0f172a' }}>
        {mounted ? (
          <DesktopEntryLayer
            visible={true}
            wallpaperTone="dark"
            sessions={[]}
            outputs={[]}
            unseenOutputsCount={0}
            apps={[]}
            onOpenTaskHistory={() => undefined}
            onOpenLaunchpad={() => undefined}
          />
        ) : null}
      </div>
    </I18nProvider>
  );
}

localStorage.removeItem('hi0.desktopCards.layout.v1');
createRoot(document.getElementById('root')).render(<DragHarness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-dcard-drag-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-dcard-drag'),
    logLevel: 'silent',
    server: {
      port: 42000 + Math.floor(Math.random() * 5000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'dcard-drag-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__dcard_drag_test__.html') {
              const rawHtml =
                '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/__dcard_drag_test__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__dcard_drag_test__.tsx') return '/__dcard_drag_test__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__dcard_drag_test__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 40200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1440,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__dcard_drag_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      15_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const mounted = await waitFor(
      () =>
        cdp!.eval<boolean>(
          `Boolean(document.querySelector('[data-card-id="tasks"]') && document.querySelector('[data-card-id="apps"]'))`,
        ),
      Boolean,
      25_000,
    );
    assert.equal(mounted, true, 'DesktopEntryLayer cards should mount');

    // Wait for initial mount effects/timers (720ms wallpaper glass ping) to settle inside the page
    const result = await cdp.eval<{
      readsAtPointerDown: number;
      readsDuringMove: number;
      glassMeasuresDuringMove: number;
      leftDuringMove: string;
      topDuringMove: string;
      initialLeft: string;
      initialTop: string;
      transformDuringMove: string;
      draggingAttrDuringMove: string | null;
      computedTransitionDuringMove: string;
      computedWillChangeDuringMove: string;
      transformAfterDrop: string;
      draggingAttrAfterDrop: string | null;
      leftAfterDrop: string;
      topAfterDrop: string;
      persistedTasks: { x: number; y: number } | null;
      glassMeasuresAfterDrop: number;
      transformAfterCancel: string;
      draggingAttrAfterCancel: string | null;
    }>(`(async () => {
      await new Promise((r) => setTimeout(r, 950));
      const waitFrames = (n = 2) => new Promise((resolve) => {
        let left = n;
        const step = () => {
          left -= 1;
          if (left <= 0) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      const tasksEl = document.querySelector('[data-card-id="tasks"]');
      const appsEl = document.querySelector('[data-card-id="apps"]');
      const owDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
      const ohDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');

      let sizeReads = 0;
      for (const el of [tasksEl, appsEl]) {
        Object.defineProperty(el, 'offsetWidth', {
          configurable: true,
          get() {
            sizeReads += 1;
            return owDesc.get.call(this);
          },
        });
        Object.defineProperty(el, 'offsetHeight', {
          configurable: true,
          get() {
            sizeReads += 1;
            return ohDesc.get.call(this);
          },
        });
      }

      let glassMeasureCount = 0;
      for (const host of document.querySelectorAll('[data-glass-host]')) {
        host.addEventListener('glass-measure', () => {
          glassMeasureCount += 1;
        });
      }

      const initialLeft = tasksEl.style.left;
      const initialTop = tasksEl.style.top;
      const startX = 120;
      const startY = 100;

      // 1. Start drag
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: startX,
        clientY: startY,
      }));
      const readsAtPointerDown = sizeReads;
      const glassBeforeMove = glassMeasureCount;

      // 2. Move pointer across several frames
      for (let i = 1; i <= 5; i += 1) {
        window.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          clientX: startX + i * 40,
          clientY: startY + i * 20,
        }));
        await waitFrames(2);
      }

      const readsDuringMove = sizeReads - readsAtPointerDown;
      const glassMeasuresDuringMove = glassMeasureCount - glassBeforeMove;
      const leftDuringMove = tasksEl.style.left;
      const topDuringMove = tasksEl.style.top;
      const transformDuringMove = tasksEl.style.transform;
      const draggingAttrDuringMove = tasksEl.getAttribute('data-dragging');
      const cs = getComputedStyle(tasksEl);
      const computedTransitionDuringMove = cs.transitionDuration;
      const computedWillChangeDuringMove = cs.willChange;

      // 3. Drop
      window.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 1,
        clientX: startX + 200,
        clientY: startY + 100,
      }));
      await waitFrames(3);
      await new Promise((r) => setTimeout(r, 180));

      const transformAfterDrop = tasksEl.style.transform;
      const draggingAttrAfterDrop = tasksEl.getAttribute('data-dragging');
      const leftAfterDrop = tasksEl.style.left;
      const topAfterDrop = tasksEl.style.top;
      const persisted = JSON.parse(localStorage.getItem('hi0.desktopCards.layout.v1') || 'null');
      const glassMeasuresAfterDrop = glassMeasureCount - glassBeforeMove;

      // 4. Verify pointercancel clears inline transform
      tasksEl.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 2,
        clientX: 300,
        clientY: 200,
      }));
      window.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true,
        pointerId: 2,
        clientX: 380,
        clientY: 240,
      }));
      await waitFrames(2);
      window.dispatchEvent(new PointerEvent('pointercancel', {
        bubbles: true,
        pointerId: 2,
        clientX: 380,
        clientY: 240,
      }));
      await waitFrames(2);

      return {
        readsAtPointerDown,
        readsDuringMove,
        glassMeasuresDuringMove,
        leftDuringMove,
        topDuringMove,
        initialLeft,
        initialTop,
        transformDuringMove,
        draggingAttrDuringMove,
        computedTransitionDuringMove,
        computedWillChangeDuringMove,
        transformAfterDrop,
        draggingAttrAfterDrop,
        leftAfterDrop,
        topAfterDrop,
        persistedTasks: persisted?.tasks ?? null,
        glassMeasuresAfterDrop,
        transformAfterCancel: tasksEl.style.transform,
        draggingAttrAfterCancel: tasksEl.getAttribute('data-dragging'),
      };
    })()`);

    assert.equal(result.readsAtPointerDown, 4, 'pointerdown should read offsetWidth/offsetHeight once for each card (4 reads total)');
    assert.equal(result.readsDuringMove, 0, 'pointermove must not read offsetWidth/offsetHeight');
    assert.equal(result.glassMeasuresDuringMove, 0, 'drag frames must not dispatch glass-measure events');
    assert.equal(result.leftDuringMove, result.initialLeft, 'inline left must not mutate during drag');
    assert.equal(result.topDuringMove, result.initialTop, 'inline top must not mutate during drag');
    assert.equal(result.draggingAttrDuringMove, 'true');
    const transformMatch = result.transformDuringMove.match(
      /^translate3d\((-?\d+)px, (-?\d+)px, 0px\) scale\(1\.018\)$/,
    );
    assert.ok(
      transformMatch,
      `expected translate3d(tx, ty, 0px) scale(1.018) during drag, got ${result.transformDuringMove}`,
    );
    const expectedX = Number.parseInt(result.initialLeft, 10) + Number.parseInt(transformMatch[1], 10);
    const expectedY = Number.parseInt(result.initialTop, 10) + Number.parseInt(transformMatch[2], 10);
    assert.equal(result.computedTransitionDuringMove, '0s');
    assert.equal(result.computedWillChangeDuringMove, 'transform');

    assert.equal(result.transformAfterDrop, '', 'inline transform must clear on drop');
    assert.equal(result.draggingAttrAfterDrop, null, 'data-dragging must clear on drop');
    assert.equal(result.leftAfterDrop, `${expectedX}px`, 'final left must commit once on drop');
    assert.equal(result.topAfterDrop, `${expectedY}px`, 'final top must commit once on drop');
    assert.deepEqual(
      result.persistedTasks,
      { x: expectedX, y: expectedY },
      'localStorage must persist final coordinates on drop',
    );
    assert.ok(result.glassMeasuresAfterDrop >= 2, `glass-measure must refresh on drop, got ${result.glassMeasuresAfterDrop}`);

    assert.equal(result.transformAfterCancel, '', 'inline transform must clear on pointercancel');
    assert.equal(result.draggingAttrAfterCancel, null, 'data-dragging must clear on pointercancel');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        chrome!.once('exit', () => resolveExit());
        chrome!.kill('SIGTERM');
        setTimeout(() => {
          if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
          resolveExit();
        }, 3000);
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome helper cleanup race on temp profile dir
    }
  }
});

test('Liquid Glass card-scoped tokens maintain WCAG contrast across theme/wallpaper polarity matrix, dark-on-light glass, light count pill, and reduced transparency in Chromium', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('No Chrome/Chromium binary available on this host');
    return;
  }

  const checkScriptUrl = pathToFileURL(
    resolve(consoleRoot, '../../packages/design-system/scripts/check-design-system.mjs'),
  ).href;
  const { contrastRatio } = (await import(checkScriptUrl)) as {
    contrastRatio: (a: string, b: string, backdrop?: string | null) => number;
  };

  const harnessCode = `
import '/src/styles/generated-tokens.css';
import '/src/managed-agent/desktop-entries.css';

document.getElementById('root').innerHTML = \`
  <div id="layer" class="hi0-dentry-layer" data-wallpaper-tone="dark">
    <div class="hi0-dcard-slot" style="left: 24px; top: 24px;">
      <div id="card" class="hi0-dcard">
        <div class="hi0-dcard__head-row">
          <button class="hi0-dcard__head" type="button">
            <span class="hi0-dcard__title-group">
              <span class="hi0-dcard__title">Recent Tasks</span>
              <span id="count-neutral" class="hi0-dcard__count">3</span>
              <span id="count-unseen" class="hi0-dcard__count" data-unseen="true">2</span>
            </span>
          </button>
          <button id="move-btn" class="hi0-dcard__move-btn" type="button" data-open="true">M</button>
        </div>
        <div class="hi0-dcard__tasks">
          <div id="task" class="hi0-dcard__task">
            <button class="hi0-dcard__task-main" type="button">
              <span class="hi0-dcard__task-title">RNA-seq differential report</span>
            </button>
            <div class="hi0-dcard__task-thumbs">
              <button id="chip-web" class="hi0-dcard__thumb-chip" type="button">
                <span class="hi0-dcard__thumb-pill" data-kind="web">
                  <span id="ext-web" class="hi0-dcard__thumb-ext">HTML</span>
                  <span class="hi0-dcard__thumb-name">report.html</span>
                </span>
              </button>
              <button id="chip-doc" class="hi0-dcard__thumb-chip" type="button">
                <span class="hi0-dcard__thumb-pill" data-kind="doc">
                  <span id="ext-doc" class="hi0-dcard__thumb-ext">MD</span>
                  <span class="hi0-dcard__thumb-name">notes.md</span>
                </span>
              </button>
              <button id="chip-data" class="hi0-dcard__thumb-chip" type="button">
                <span class="hi0-dcard__thumb-pill" data-kind="data">
                  <span id="ext-data" class="hi0-dcard__thumb-ext">CSV</span>
                  <span class="hi0-dcard__thumb-name">table.csv</span>
                </span>
              </button>
            </div>
          </div>
          <button id="empty-btn" class="hi0-dcard__tasks-empty" type="button">No tasks yet</button>
        </div>
        <div class="hi0-dcard__apps-grid">
          <button id="app-item" class="hi0-dcard__app" type="button">
            <span class="hi0-dcard__app-icon">
              <span id="app-pip" class="hi0-dcard__app-pip"></span>
            </span>
            <span class="hi0-dcard__app-name">Browser</span>
          </button>
          <button class="hi0-dcard__app" type="button">
            <span id="more-plate" class="hi0-dcard__app-more-plate">+</span>
            <span class="hi0-dcard__app-name">More</span>
          </button>
        </div>
      </div>
    </div>
  </div>
\`;
window.__polarityReady = true;
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-dcard-polarity-test-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-dcard-polarity'),
    logLevel: 'silent',
    server: {
      port: 47000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'dcard-polarity-test-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__dcard_polarity_test__.html') {
              const rawHtml =
                '<!doctype html><html data-theme="light"><head><style>* { transition: none !important; }</style></head><body style="margin:0"><div id="root"></div><script type="module" src="/__dcard_polarity_test__.ts"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__dcard_polarity_test__.ts') return '/__dcard_polarity_test__.ts';
          return null;
        },
        load(id) {
          if (id === '/__dcard_polarity_test__.ts') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: SimpleCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 41200 + Math.floor(Math.random() * 1000);
    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,800',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__dcard_polarity_test__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitFor(
      async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!r.ok) return [];
          return (await r.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        } catch {
          return [];
        }
      },
      (list) => list.some((item) => item.type === 'page' && Boolean(item.webSocketDebuggerUrl)),
      15_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Chrome page CDP target should be available');

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');

    const ready = await waitFor(
      () => cdp!.eval<boolean>(`Boolean(window.__polarityReady)`),
      Boolean,
      20_000,
    );
    assert.equal(ready, true, 'Polarity test harness should mount');

    const readStyles = async (
      theme: 'light' | 'dark',
      wallpaperTone: 'light' | 'dark',
      glassTone: 'light' | 'dark' | null,
      hoverSelector?: string,
    ) => {
      await cdp!.eval(`(() => {
        document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
        const layer = document.getElementById('layer');
        const card = document.getElementById('card');
        layer.setAttribute('data-wallpaper-tone', ${JSON.stringify(wallpaperTone)});
        if (${JSON.stringify(glassTone)} === null) {
          card.removeAttribute('data-glass-tone');
        } else {
          card.setAttribute('data-glass-tone', ${JSON.stringify(glassTone)});
        }
      })()`);

      let hoveredNodeId: number | null = null;
      if (hoverSelector) {
        const doc = await cdp!.send<{ root: { nodeId: number } }>('DOM.getDocument');
        const q = await cdp!.send<{ nodeId: number }>('DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: hoverSelector,
        });
        hoveredNodeId = q.nodeId;
        await cdp!.send('CSS.forcePseudoState', {
          nodeId: hoveredNodeId,
          forcedPseudoClasses: ['hover'],
        });
      }

      const styles = await cdp!.eval<{
        cardBg: string;
        cardColor: string;
        cardBorder: string;
        moveColor: string;
        moveBg: string;
        moveBorder: string;
        countBg: string;
        countColor: string;
        unseenBg: string;
        unseenColor: string;
        taskBg: string;
        taskBorder: string;
        chipBg: string;
        chipBorder: string;
        extWeb: string;
        extDoc: string;
        extData: string;
        extOpacity: string;
        emptyBorder: string;
        appBg: string;
        pipShadow: string;
        plateBg: string;
        plateBorder: string;
      }>(`(() => {
        const cs = (id) => getComputedStyle(document.getElementById(id));
        const card = cs('card');
        const move = cs('move-btn');
        const count = cs('count-neutral');
        const unseen = cs('count-unseen');
        const task = cs('task');
        const chip = cs('chip-web');
        const extWeb = cs('ext-web');
        const extDoc = cs('ext-doc');
        const extData = cs('ext-data');
        const empty = cs('empty-btn');
        const app = cs('app-item');
        const pip = cs('app-pip');
        const plate = cs('more-plate');
        return {
          cardBg: card.backgroundColor,
          cardColor: card.color,
          cardBorder: card.borderTopColor,
          moveColor: move.color,
          moveBg: move.backgroundColor,
          moveBorder: move.borderTopColor,
          countBg: count.backgroundColor,
          countColor: count.color,
          unseenBg: unseen.backgroundColor,
          unseenColor: unseen.color,
          taskBg: task.backgroundColor,
          taskBorder: task.borderTopColor,
          chipBg: chip.backgroundColor,
          chipBorder: chip.borderTopColor,
          extWeb: extWeb.color,
          extDoc: extDoc.color,
          extData: extData.color,
          extOpacity: extWeb.opacity,
          emptyBorder: empty.borderTopColor,
          appBg: app.backgroundColor,
          pipShadow: pip.boxShadow,
          plateBg: plate.backgroundColor,
          plateBorder: plate.borderTopColor,
        };
      })()`);

      if (hoveredNodeId !== null) {
        await cdp!.send('CSS.forcePseudoState', {
          nodeId: hoveredNodeId,
          forcedPseudoClasses: [],
        });
      }
      return styles;
    };

    // 1. All 4 theme x wallpaper polarity combinations: move-btn hover/open >= 3:1 contrast
    for (const theme of ['light', 'dark'] as const) {
      for (const wallpaperTone of ['light', 'dark'] as const) {
        const s = await readStyles(theme, wallpaperTone, wallpaperTone, '#move-btn');
        const backdrop = wallpaperTone === 'dark' ? '#0f172a' : '#ffffff';
        const ratio = contrastRatio(s.moveColor, s.moveBg, backdrop);
        assert.ok(
          ratio >= 3.0,
          `move-btn (${theme} theme on ${wallpaperTone} wallpaper) contrast must be >= 3.0:1, got ${ratio.toFixed(2)}:1 (fg=${s.moveColor}, bg=${s.moveBg})`,
        );
      }
    }

    const assertRgbaClose = (actual: string, expected: [number, number, number, number], label: string) => {
      const m = actual.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/);
      assert.ok(m, `${label}: expected rgb/rgba string, got ${actual}`);
      assert.equal(Number(m[1]), expected[0], `${label} R`);
      assert.equal(Number(m[2]), expected[1], `${label} G`);
      assert.equal(Number(m[3]), expected[2], `${label} B`);
      const alpha = m[4] === undefined ? 1 : Number(m[4]);
      assert.ok(
        Math.abs(alpha - expected[3]) <= 0.005,
        `${label} alpha expected ~${expected[3]}, got ${alpha} (${actual})`,
      );
    };

    // 2. Dark-glass card inside light wallpaper: all children stay in dark-glass palette with >= 4.5:1 text contrast
    const darkOnLight = await readStyles('light', 'light', 'dark', '#app-item');
    assert.equal(darkOnLight.cardColor, 'rgb(244, 248, 255)');
    assertRgbaClose(darkOnLight.taskBg, [255, 255, 255, 0.065], 'dark-on-light taskBg');
    assertRgbaClose(darkOnLight.chipBg, [255, 255, 255, 0.08], 'dark-on-light chipBg');
    assert.equal(darkOnLight.extWeb, 'rgb(96, 165, 250)');
    assert.equal(darkOnLight.extDoc, 'rgb(167, 139, 250)');
    assert.equal(darkOnLight.extData, 'rgb(74, 222, 128)');
    assertRgbaClose(darkOnLight.appBg, [255, 255, 255, 0.14], 'dark-on-light appBg');
    assertRgbaClose(darkOnLight.plateBg, [255, 255, 255, 0.12], 'dark-on-light plateBg');
    assert.match(darkOnLight.pipShadow, /rgba\(15, 23, 42, 0\.72\)/);
    for (const [label, fg, bg] of [
      ['task text', darkOnLight.cardColor, darkOnLight.taskBg],
      ['web ext', darkOnLight.extWeb, darkOnLight.chipBg],
      ['doc ext', darkOnLight.extDoc, darkOnLight.chipBg],
      ['data ext', darkOnLight.extData, darkOnLight.chipBg],
      ['app hover', darkOnLight.cardColor, darkOnLight.appBg],
    ] as const) {
      const ratio = contrastRatio(fg, bg, '#0f172a');
      assert.ok(
        ratio >= 4.5,
        `dark-glass on light-wallpaper ${label} must be >= 4.5:1, got ${ratio.toFixed(2)}:1`,
      );
    }

    // 3. Neutral count pill on light glass AND light fallback uses dark-tinted fill with >= 4.5:1 contrast
    for (const [label, glassTone] of [
      ['light glass', 'light'],
      ['light fallback (no data-glass-tone)', null],
    ] as const) {
      const s = await readStyles('dark', 'light', glassTone);
      assertRgbaClose(s.countBg, [15, 23, 42, 0.1], `${label} countBg`);
      assert.equal(s.unseenColor, 'rgb(255, 255, 255)', `${label} unseen count pill keeps #ffffff ink`);
      const ratio = contrastRatio(s.countColor, s.countBg, '#ffffff');
      assert.ok(ratio >= 4.5, `${label} count pill contrast must be >= 4.5:1, got ${ratio.toFixed(2)}:1`);
    }

    // 4. Reduced transparency emulation resolves card-scoped tokens to canonical semantic tokens in both themes
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }],
    });
    const reducedLight = await readStyles('light', 'light', 'dark', '#app-item');
    assert.equal(reducedLight.cardBg, 'rgb(255, 255, 255)');
    assert.equal(reducedLight.cardColor, 'rgb(28, 31, 38)');
    assert.equal(reducedLight.countBg, 'rgb(239, 239, 242)');
    assert.equal(reducedLight.taskBg, 'rgb(239, 239, 242)');
    assert.equal(reducedLight.chipBg, 'rgb(255, 255, 255)');
    assert.equal(reducedLight.moveBg, 'rgb(234, 234, 239)');
    assert.equal(reducedLight.appBg, 'rgb(234, 234, 239)');
    assert.equal(reducedLight.extOpacity, '1');

    const reducedDark = await readStyles('dark', 'light', 'light', '#app-item');
    assert.equal(reducedDark.cardBg, 'rgb(11, 14, 19)');
    assert.equal(reducedDark.cardColor, 'rgb(234, 240, 247)');
    assert.equal(reducedDark.countBg, 'rgb(14, 19, 27)');
    assert.equal(reducedDark.taskBg, 'rgb(14, 19, 27)');
    assert.equal(reducedDark.chipBg, 'rgb(18, 23, 32)');
    assert.equal(reducedDark.moveBg, 'rgb(24, 31, 43)');
    assert.equal(reducedDark.appBg, 'rgb(24, 31, 43)');
    assert.equal(reducedDark.extOpacity, '1');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) {
      await new Promise<void>((resolveExit) => {
        chrome!.once('exit', () => resolveExit());
        chrome!.kill('SIGTERM');
        setTimeout(() => {
          if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
          resolveExit();
        }, 3000);
      });
    }
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Ignore transient Chrome helper cleanup race on temp profile dir
    }
  }
});


