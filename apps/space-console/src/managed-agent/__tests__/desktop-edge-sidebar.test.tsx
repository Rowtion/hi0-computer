import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GuestAppInfo } from '../../app-catalog';
import type { LiveWorkspaceOutput } from '../../types/activity';
import type { ManagedSessionSummary } from '../types';

(globalThis as { React?: unknown }).React = React;

const GLOBAL_LOADER_FLAG = '__hi0SidebarAssetLoaderRegistered__';
if (!(globalThis as Record<string, unknown>)[GLOBAL_LOADER_FLAG]) {
  (globalThis as Record<string, unknown>)[GLOBAL_LOADER_FLAG] = true;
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
  register(
    `data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`,
  );
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '../../..');

function baseSidebarProps() {
  return {
    visible: true,
    open: true,
    onOpenChange: () => undefined,
    outputs: [] as readonly LiveWorkspaceOutput[],
    unseenOutputsCount: 0,
    apps: [] as readonly GuestAppInfo[],
    sessions: [] as readonly ManagedSessionSummary[],
    activeSessionId: null as string | null,
    widgetCount: 0,
    onOpenOutputsBoard: () => undefined,
    onOpenOutputItem: () => undefined,
    onLaunchApp: () => undefined,
    onClearWidgets: () => undefined,
    onSelectSession: () => undefined,
    onCreateNewSession: () => undefined,
    onOpenAgentSettings: () => undefined,
    onOpenSystemSettings: () => undefined,
  };
}

test('Apps tab renders a pure deduplicated app list with zero duplicate Terminal, zero Wallpapers, zero Launchpad, running pill, >6 search filter, and bottom-only widget reset bar', async () => {
  const { setLocale } = await import('../../i18n');
  const { DesktopEdgeSidebar, deduplicateSidebarApps } = await import('../DesktopEdgeSidebar');

  await setLocale('en', { persist: false, syncStorage: false });

  const sampleApps: GuestAppInfo[] = [
    {
      id: 'chromium',
      title: 'Chromium',
      kind: 'builtin',
      installed: true,
      preinstalled: true,
      running: true,
      pid: 410,
    },
    {
      id: 'org.codeberg.dnkl.foot',
      title: 'Foot',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'org-codeberg-dnkl-foot',
      title: 'Foot Wayland',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'org.codeberg.dnkl.foot.desktop',
      title: 'Foot Desktop File',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'org.codeberg.dnkl.footclient.desktop',
      title: 'Foot Client Desktop File',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'settings.desktop',
      title: 'Settings Desktop File',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'foot',
      title: 'Terminal',
      kind: 'builtin',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    // Duplicate terminal entries, settings entries, and hidden helpers must collapse cleanly
    {
      id: 'foot',
      title: 'Terminal Duplicate',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'terminal',
      title: 'Terminal Alias',
      kind: 'desktop',
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
    {
      id: 'footclient',
      title: 'Foot Client',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'org.codeberg.dnkl.footclient',
      title: 'Foot Client Desktop',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: '__hi0_settings__',
      title: 'Settings',
      kind: 'builtin',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'settings',
      title: 'Settings Alias',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'gimp',
      title: 'GIMP',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
  ];

  const deduped = deduplicateSidebarApps(sampleApps);
  assert.deepEqual(
    deduped.map((a) => a.id),
    ['chromium', 'foot', 'gimp'],
    'deduplicateSidebarApps must collapse duplicate foot/terminal entries and exclude footclient',
  );

  const appsHtmlNoWidgets = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'apps',
      apps: sampleApps,
      widgetCount: 0,
    }),
  );

  assert.doesNotMatch(
    appsHtmlNoWidgets,
    /hi0-edge-sidebar__quick-grid|hi0-edge-sidebar__quick-card/,
    'Redundant 2x2 quick-grid must be completely removed',
  );
  assert.doesNotMatch(
    appsHtmlNoWidgets,
    /Wallpapers|Launchpad/i,
    'Apps tab must never show Wallpapers or Launchpad buttons',
  );
  assert.equal(
    (appsHtmlNoWidgets.match(/data-app-id="foot"/g) ?? []).length,
    1,
    'Terminal (foot) must appear exactly once',
  );
  assert.equal(
    (appsHtmlNoWidgets.match(/>Terminal</g) ?? []).length,
    1,
    'Terminal label must render exactly once with zero duplication',
  );
  assert.match(appsHtmlNoWidgets, /data-app-id="chromium"[^>]*data-running="true"/);
  assert.match(appsHtmlNoWidgets, /hi0-dsidebar__app-dot/);
  assert.match(appsHtmlNoWidgets, />Running</);
  assert.doesNotMatch(
    appsHtmlNoWidgets,
    /Filter apps…/,
    'Search input must remain hidden when <= 6 apps are present',
  );
  assert.doesNotMatch(
    appsHtmlNoWidgets,
    /data-action="widget-reset-bar"/,
    'Widget reset bar must not render when widgetCount is 0',
  );

  // With > 6 apps and widgetCount > 0, search filter renders at top and widget reset bar sits strictly at the bottom of Apps
  const sevenApps: GuestAppInfo[] = [
    ...deduped,
    {
      id: 'inkscape',
      title: 'Inkscape',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'blender',
      title: 'Blender',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'obsidian',
      title: 'Obsidian',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'libreoffice-calc',
      title: 'LibreOffice Calc',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
  ];

  const appsHtmlWithWidgets = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'apps',
      apps: sevenApps,
      widgetCount: 3,
    }),
  );
  assert.match(appsHtmlWithWidgets, /Filter apps…/);
  assert.match(appsHtmlWithWidgets, /3 desktop widgets active/);
  const listIdx = appsHtmlWithWidgets.indexOf('hi0-dsidebar__app-list');
  const resetIdx = appsHtmlWithWidgets.indexOf('data-action="widget-reset-bar"');
  assert.ok(
    listIdx > 0 && resetIdx > listIdx,
    'Widget reset bar must appear at the bottom of Apps after the app list',
  );

  // Verify widget reset bar NEVER appears on Outputs or Sessions tabs even when widgetCount > 0
  const outputsHtmlWithWidgets = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'outputs',
      widgetCount: 3,
    }),
  );
  assert.doesNotMatch(outputsHtmlWithWidgets, /data-action="widget-reset-bar"/);
});

test('Outputs tab renders Mini Whiteboard Gallery cards (lazy image thumbs, web/data/doc cards, kind badges, sizes, relative timestamps) and EmptyState when empty', async () => {
  const { setLocale } = await import('../../i18n');
  const { clearSnippetCacheForTest, setCachedSnippet } = await import('../../lib/outputs-model');
  const { DesktopEdgeSidebar, formatOutputCardTitle } = await import('../DesktopEdgeSidebar');

  await setLocale('en', { persist: false, syncStorage: false });
  clearSnippetCacheForTest();

  assert.equal(
    formatOutputCardTitle({ name: 'quarterly_revenue-chart.png' }),
    'Quarterly Revenue Chart',
  );
  assert.equal(
    formatOutputCardTitle({ name: 'summary.md', title: 'Q4 Executive Brief' }),
    'Q4 Executive Brief',
  );

  // 1. Empty outputs state uses official EmptyState
  const emptyHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'outputs',
      outputs: [],
    }),
  );
  assert.match(emptyHtml, /No deliverables yet/);
  assert.match(emptyHtml, /data-action="open-outputs-board"/);

  // 2. Seed snippets for doc and CSV data previews and verify rich 16:10 gallery cards
  const now = Date.now();
  setCachedSnippet('out/metrics.csv', now - 120_000, 'Region,ARR,Growth\nAPAC,$4.2M,+28%');
  setCachedSnippet(
    'out/executive-summary.md',
    now - 45_000,
    '# Executive Summary\nAll regional targets exceeded plan.',
  );

  const sampleOutputs: LiveWorkspaceOutput[] = [
    {
      path: '/workspace/out/revenue-chart.png',
      name: 'revenue-chart.png',
      area: 'out',
      size: 184_320,
      mtimeMs: now - 10_000,
      isDirectory: false,
    },
    {
      path: '/workspace/out/live-dashboard.html',
      name: 'live-dashboard.html',
      title: 'Live KPI Dashboard',
      area: 'out',
      size: 42_500,
      mtimeMs: now - 90_000,
      isDirectory: false,
    },
    {
      path: '/workspace/out/metrics.csv',
      name: 'metrics.csv',
      area: 'out',
      size: 6_400,
      mtimeMs: now - 120_000,
      isDirectory: false,
    },
    {
      path: '/workspace/out/executive-summary.md',
      name: 'executive-summary.md',
      area: 'out',
      size: 3_200,
      mtimeMs: now - 45_000,
      isDirectory: false,
    },
    {
      path: '/workspace/out/subdir',
      name: 'subdir',
      area: 'out',
      size: 0,
      mtimeMs: now,
      isDirectory: true,
    },
  ];

  const galleryHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'outputs',
      outputs: sampleOutputs,
      unseenOutputsCount: 2,
    }),
  );

  assert.match(
    galleryHtml,
    /<img[^>]+src="\/api\/space\/thumb\?path=out%2Frevenue-chart\.png[^"]*"[^>]+loading="lazy"/,
    'Image outputs must render lazy-loaded thumbnail <img> via buildOutputThumbUrl',
  );
  assert.match(galleryHtml, /Revenue Chart/);
  assert.match(galleryHtml, /Live KPI Dashboard/);
  assert.match(galleryHtml, /Metrics/);
  assert.match(galleryHtml, /Executive Summary/);
  assert.match(galleryHtml, /data-output-kind="image"/);
  assert.match(galleryHtml, /data-output-kind="app"/);
  assert.match(galleryHtml, /data-output-kind="data"/);
  assert.match(galleryHtml, /data-output-kind="doc"/);
  assert.match(galleryHtml, /Just now/);
  assert.match(galleryHtml, /2m ago/);
  assert.doesNotMatch(
    galleryHtml,
    /hi0-edge-sidebar__row-sub|\/workspace\/out\//,
    'Legacy raw path row subtitle must be completely removed',
  );

  clearSnippetCacheForTest();
});

test('Sessions tab groups Active vs Recent sessions, exposes search > 3, and supports inline rename + 2-step delete confirmation across en & zh-Hans', async () => {
  const { setLocale } = await import('../../i18n');
  const {
    DesktopEdgeSidebar,
    groupSidebarSessions,
    reduceSidebarSessionInteraction,
    resolveCommittedRenameTitle,
  } = await import('../DesktopEdgeSidebar');

  const now = Date.now();
  const sampleSessions: ManagedSessionSummary[] = [
    {
      id: 's_idle',
      agentId: 'default-operator',
      title: 'Compile release notes',
      status: 'idle',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      lastMessagePreview: 'Release notes saved to **CHANGELOG.md**',
      createdAt: now - 7_200_000,
      updatedAt: now - 3_600_000,
    },
    {
      id: 's_run',
      agentId: 'default-operator',
      title: 'Benchmark Wayland FPS',
      status: 'running',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      lastMessagePreview: 'Sampling 120Hz frame pacing…',
      createdAt: now - 30_000,
      updatedAt: now - 5_000,
    },
    {
      id: 's_wait',
      agentId: 'default-operator',
      title: 'Deploy staging preview',
      status: 'waiting_question',
      provider: 'openai',
      model: 'gpt-6.3-astra',
      lastMessagePreview: 'Which region should we target?',
      createdAt: now - 180_000,
      updatedAt: now - 120_000,
    },
    {
      id: 's_err',
      agentId: 'default-operator',
      title: 'Sync remote dataset',
      status: 'error',
      provider: 'gemini',
      model: 'gemini-4-carbon',
      lastMessagePreview: 'Upstream timeout after 15s',
      createdAt: now - 9_000_000,
      updatedAt: now - 7_200_000,
    },
  ];

  // 1. Pure grouping & search filter logic
  const grouped = groupSidebarSessions(sampleSessions);
  assert.deepEqual(
    grouped.active.map((s) => s.id),
    ['s_run', 's_wait'],
    'running, waiting_question, and waiting_human belong in Active sorted by updatedAt desc',
  );
  assert.deepEqual(
    grouped.recent.map((s) => s.id),
    ['s_idle', 's_err'],
    'idle, error, and cancelled belong in Recent sorted by updatedAt desc',
  );
  const searched = groupSidebarSessions(sampleSessions, 'staging');
  assert.deepEqual(
    searched.active.map((s) => s.id),
    ['s_wait'],
  );
  assert.equal(searched.recent.length, 0);

  // 2. Render workbench in English (> 3 sessions shows Search input + Active/Recent sections + hover actions)
  await setLocale('en', { persist: false, syncStorage: false });
  const sessionsEnHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'sessions',
      sessions: sampleSessions,
      activeSessionId: 's_run',
    }),
  );
  assert.match(sessionsEnHtml, /Search sessions…/);
  assert.match(sessionsEnHtml, /data-action="new-session"/);
  assert.match(sessionsEnHtml, /data-session-group="active"/);
  assert.match(sessionsEnHtml, /data-session-group="recent"/);
  assert.match(
    sessionsEnHtml,
    /data-session-id="s_run"[^>]*data-status="running"[^>]*data-selected="true"/,
  );
  assert.match(sessionsEnHtml, />Needs you</);
  assert.match(sessionsEnHtml, />Error</);
  assert.match(sessionsEnHtml, /Release notes saved to CHANGELOG\.md/);
  assert.match(sessionsEnHtml, /data-action="rename-session"/);
  assert.match(sessionsEnHtml, /data-action="delete-session"/);
  assert.doesNotMatch(
    sessionsEnHtml,
    /data-action="confirm-delete-session"/,
    'Confirm delete button must stay hidden until Trash2 is clicked',
  );

  // 3. Inline rename mode renders text input with current session title
  const editingHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'sessions',
      sessions: sampleSessions,
      defaultEditingSessionId: 's_idle',
    }),
  );
  assert.match(editingHtml, /data-action="rename-session-input"/);
  assert.match(editingHtml, /value="Compile release notes"/);

  // 4. 2-step inline delete confirmation renders Confirm + Cancel in-place (zero modal dialog) in zh-Hans too
  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const confirmZhHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      defaultTab: 'sessions',
      sessions: sampleSessions.slice(0, 2),
      defaultConfirmDeleteSessionId: 's_idle',
    }),
  );
  assert.doesNotMatch(
    confirmZhHtml,
    /筛选会话|搜索会话…/,
    'Session search box must hide when sessions.length <= 3',
  );
  assert.match(confirmZhHtml, /进行中/);
  assert.match(confirmZhHtml, /最近/);
  assert.match(confirmZhHtml, /data-confirming-delete="true"/);
  assert.match(confirmZhHtml, /data-action="confirm-delete-session"/);
  assert.match(confirmZhHtml, /data-action="cancel-delete-session"/);
  assert.match(confirmZhHtml, />确认</);

  // 5. Pure interaction state machine guarantees 2-step delete & safe Enter/Blur/Escape rename
  let st = {
    editingSessionId: null as string | null,
    editingDraft: '',
    confirmDeleteSessionId: null as string | null,
  };
  st = reduceSidebarSessionInteraction(st, { type: 'arm_delete', sessionId: 's_idle' });
  assert.equal(st.confirmDeleteSessionId, 's_idle');
  st = reduceSidebarSessionInteraction(st, {
    type: 'start_rename',
    sessionId: 's_idle',
    currentTitle: 'Compile release notes',
  });
  assert.equal(st.confirmDeleteSessionId, null, 'Starting rename disarms pending delete');
  assert.equal(st.editingSessionId, 's_idle');
  st = reduceSidebarSessionInteraction(st, {
    type: 'change_draft',
    draft: '  Ship v0.4 Release Notes  ',
  });
  assert.equal(
    resolveCommittedRenameTitle(st.editingDraft, 'Compile release notes'),
    'Ship v0.4 Release Notes',
  );
  assert.equal(
    resolveCommittedRenameTitle('   ', 'Compile release notes'),
    null,
    'Blank draft must never overwrite session title',
  );
  assert.equal(
    resolveCommittedRenameTitle('Compile release notes', 'Compile release notes'),
    null,
    'Unchanged title skips redundant PATCH call',
  );
  st = reduceSidebarSessionInteraction(st, { type: 'cancel_rename' });
  assert.equal(st.editingSessionId, null);

  await setLocale('en', { persist: false, syncStorage: false });
});

test('renameManagedSession (PATCH) and deleteManagedSession (DELETE) attach viewer auth header and update store snapshot cleanly', async () => {
  const { setMcpViewerTokenForTest } = await import('../../lib/hub-auth');
  const {
    createManagedSession,
    deleteManagedSession,
    getManagedAgentSnapshot,
    renameManagedSession,
    resetManagedAgentStoreForTest,
  } = await import('../useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('tok_sidebar_verify');

  const requests: Array<{ method: string; url: string; token: string | null; body: unknown }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const token = new Headers(init?.headers).get('X-Hi0-Viewer-Token');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, token, body });

    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_edit_1',
            agentId: 'default-operator',
            title: 'Draft title',
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1000,
            messages: [],
          },
        }),
        { status: 201 },
      );
    }

    if (url === '/api/managed/sessions/sess_edit_1' && method === 'PATCH') {
      const patchBody = body as { title: string };
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_edit_1',
            agentId: 'default-operator',
            title: patchBody.title,
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1500,
          },
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/sessions/sess_edit_1' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response('not found', { status: 404 });
  };

  try {
    const created = await createManagedSession('Draft title', mockFetch);
    assert.equal(created?.id, 'sess_edit_1');

    const renamed = await renameManagedSession(
      'sess_edit_1',
      '  Polished Session Title  ',
      mockFetch,
    );
    assert.equal(renamed?.title, 'Polished Session Title');
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_edit_1')?.title,
      'Polished Session Title',
    );
    assert.equal(
      getManagedAgentSnapshot().sessionDetails.sess_edit_1?.title,
      'Polished Session Title',
    );
    assert.equal(getManagedAgentSnapshot().activeSession?.title, 'Polished Session Title');

    const deleted = await deleteManagedSession('sess_edit_1', mockFetch);
    assert.equal(deleted, true);
    assert.equal(getManagedAgentSnapshot().sessions.length, 0);

    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], {
      method: 'PATCH',
      url: '/api/managed/sessions/sess_edit_1',
      token: 'tok_sidebar_verify',
      body: { title: 'Polished Session Title' },
    });
    assert.equal(requests[2]?.method, 'DELETE');
    assert.equal(requests[2]?.token, 'tok_sidebar_verify');
  } finally {
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('desktop-sidebar.css & DesktopEdgeSidebar.tsx strictly obey Cloud & Abyss v2.2 matte design rules', () => {
  const sidebarCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/desktop-sidebar.css'),
    'utf8',
  );
  const sidebarTsx = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopEdgeSidebar.tsx'),
    'utf8',
  );
  const forbiddenBlurRe = new RegExp(
    ['backdrop', 'filter'].join('-') + '\\s*:\\s*[^;]*' + 'blur\\s*\\(',
    'i',
  );
  assert.doesNotMatch(sidebarCss, forbiddenBlurRe, 'desktop-sidebar.css must keep glassBlur: 0px');
  assert.doesNotMatch(
    sidebarCss,
    /#[0-9a-fA-F]{3,8}\b/,
    'desktop-sidebar.css must reference CSS tokens with zero hardcoded hex colors',
  );
  assert.match(
    sidebarCss,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
    'desktop-sidebar.css must honor prefers-reduced-motion',
  );
  assert.match(sidebarTsx, /from '\.\.\/ui'/);
  assert.doesNotMatch(sidebarTsx, /components\/arc|vendor\/arc/);
});

test('Caelestia-inspired Top-Edge Morphing Notch & Centered Bento Workspace Dashboard render outputs bento grid, 1-click desktop preset cards, compact apps, and tuck cleanly during live voice', async () => {
  const { setLocale } = await import('../../i18n');
  const { DesktopEdgeSidebar } = await import('../DesktopEdgeSidebar');
  const { DesktopWidgetLayer } = await import('../DesktopWidgetLayer');

  await setLocale('en', { persist: false, syncStorage: false });
  const now = Date.now();

  const bentoHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      apps: [
        {
          id: 'chromium',
          title: 'Chromium',
          kind: 'builtin',
          installed: true,
          preinstalled: true,
          running: true,
          pid: 11,
        },
        {
          id: 'foot',
          title: 'Terminal',
          kind: 'builtin',
          installed: true,
          preinstalled: true,
          running: false,
          pid: null,
        },
        {
          id: 'terminal',
          title: 'Terminal Dup',
          kind: 'builtin',
          installed: true,
          preinstalled: true,
          running: false,
          pid: null,
        },
        {
          id: 'launchpad',
          title: 'Launchpad',
          kind: 'builtin',
          installed: true,
          preinstalled: true,
          running: false,
          pid: null,
        },
        {
          id: 'wallpapers',
          title: 'Wallpapers',
          kind: 'builtin',
          installed: true,
          preinstalled: true,
          running: false,
          pid: null,
        },
      ],
      desktopWidgets: [
        {
          id: 'ambient-clock',
          kind: 'clock-card',
          slot: 'top-left',
          tone: 'dark',
          updatedAt: now,
        },
      ],
      widgetCount: 1,
      onTogglePresetWidget: () => undefined,
      onRequestCustomWidget: () => undefined,
      outputs: [
        {
          path: '/workspace/out/ai-digest.html',
          name: 'ai-digest.html',
          title: 'AI Digest Report',
          area: 'out',
          size: 18_400,
          mtimeMs: now - 10_000,
          isDirectory: false,
        },
        {
          path: '/workspace/out/chart.png',
          name: 'chart.png',
          area: 'out',
          size: 92_100,
          mtimeMs: now - 30_000,
          isDirectory: false,
        },
      ],
      unseenOutputsCount: 1,
    }),
  );

  // Top-edge Waterfall Dynamic Island Notch & unified morphing sheet
  assert.match(bentoHtml, /hi0-top-notch-shell/);
  assert.match(bentoHtml, /hi0-top-notch/);
  assert.match(bentoHtml, /hi0-bento-dash/);
  assert.match(bentoHtml, /data-view="home"/);
  assert.match(bentoHtml, /data-sidebar-layout="waterfall-island"/);
  assert.doesNotMatch(bentoHtml, /hi0-dsidebar__seg-wrap/);
  assert.doesNotMatch(
    bentoHtml,
    /hi0-dsidebar__brand|hi0-dsidebar__kbd/,
    'Expanded Waterfall Dynamic Island must omit brand label, date, and ⌘B badge clutter',
  );
  assert.doesNotMatch(
    bentoHtml,
    /data-sidebar-section="desktop-widgets"/,
    'Desktop Cards clutter must be completely absent from Waterfall Dynamic Island',
  );
  assert.doesNotMatch(
    bentoHtml,
    /data-sidebar-section="bottom-bar"/,
    'Settings must be a quiet corner gear icon rather than a dedicated bottom row',
  );

  // Primary Outputs Grid + Board arrow + corner gear icon
  assert.match(bentoHtml, /data-sidebar-section="outputs"/);
  assert.match(bentoHtml, /hi0-bento-out-grid/);
  assert.match(bentoHtml, /data-action="open-outputs-board"/);
  assert.match(bentoHtml, /hi0-island-gear-btn"[^>]*data-action="open-system-settings"/);
  assert.match(bentoHtml, /AI Digest Report/);
  assert.match(bentoHtml, /\/api\/space\/thumb\?path=out%2Fchart\.png/);
  assert.doesNotMatch(bentoHtml, /data-sidebar-section="sessions"/);

  // Empty outputs renders a single quiet non-button caption (never two buttons)
  const emptyIslandHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      outputs: [],
    }),
  );
  assert.match(emptyIslandHtml, /<p class="hi0-island-empty-caption">/);
  assert.doesNotMatch(emptyIslandHtml, /hi0-dsidebar__empty-row/);

  // Launchpad-style large app icon tiles deduplicate terminal/wallpapers/launchpad
  assert.match(bentoHtml, /data-sidebar-section="apps"/);
  assert.match(bentoHtml, /data-action="open-apps-launcher"/);
  assert.match(bentoHtml, /hi0-island-app-grid/);
  assert.match(bentoHtml, /hi0-island-app-tile/);
  assert.doesNotMatch(bentoHtml, /data-action="open-agent-settings"/);
  assert.doesNotMatch(bentoHtml, /Wallpapers/);
  assert.doesNotMatch(bentoHtml, /Launchpad/);

  // Collapsed Notch tucks upward cleanly when live voice subtitles or top banners occupy top-center
  const tuckedNotchHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      open: false,
      notchTucked: true,
    }),
  );
  assert.match(tuckedNotchHtml, /hi0-top-notch-shell"[^>]*data-tucked="true"/);

  // DesktopWidgetLayer marks data-receded="true" when foreground tasks take the stage
  const recededWidgetsHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [
        {
          id: 'ambient-clock',
          kind: 'clock-card',
          slot: 'top-left',
          tone: 'dark',
          updatedAt: now,
        },
      ],
      receded: true,
      waylandReady: true,
      openWindowCount: 0,
      outputsCount: 1,
      onRemoveWidget: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.match(recededWidgetsHtml, /hi0-dwidget-layer" data-receded="true"/);

  // Guard CSS cascade order: 2-column Bento grid rule must come after .hi0-dsidebar__out-list flex base
  const sidebarCss = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/desktop-sidebar.css'),
    'utf8',
  );
  const outListIdx = sidebarCss.indexOf('.hi0-dsidebar__out-list {');
  const bentoGridIdx = sidebarCss.indexOf('.hi0-dsidebar__out-list.hi0-bento-out-grid {');
  assert.ok(
    outListIdx >= 0 && bentoGridIdx > outListIdx,
    '2-column Bento grid rule must appear after .hi0-dsidebar__out-list',
  );
  assert.match(
    sidebarCss.slice(bentoGridIdx, bentoGridIdx + 240),
    /display:\s*grid;[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
  );
});

test('DesktopEdgeSidebar, Hi0BrowserWindow, and SpiritOrbDock obey React Rules of Hooks with zero hooks after early returns across visible=false -> visible=true transitions', async () => {
  const ts = (await import('typescript')).default;
  const { DesktopEdgeSidebar } = await import('../DesktopEdgeSidebar');

  // 1. Verify visible=false renders empty and visible=true renders full unified home markup
  const hiddenHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      visible: false,
    }),
  );
  assert.equal(hiddenHtml, '');

  const shownHtml = renderToStaticMarkup(
    React.createElement(DesktopEdgeSidebar, {
      ...baseSidebarProps(),
      visible: true,
    }),
  );
  assert.match(shownHtml, /data-sidebar-layout="waterfall-island"/);

  // 2. Parse AST of all overhauled components to guarantee zero top-level hook calls occur after an early return
  const componentFiles = [
    { file: 'src/managed-agent/DesktopEdgeSidebar.tsx', fnName: 'DesktopEdgeSidebar' },
    { file: 'src/managed-agent/SpiritOrbDock.tsx', fnName: 'SpiritOrbDock' },
    { file: 'src/components/Hi0BrowserWindow.tsx', fnName: 'Hi0BrowserWindow' },
  ];

  const isHookCall = (node: import('typescript').Node): string | null => {
    if (!ts.isCallExpression(node)) return null;
    const expr = node.expression;
    if (ts.isIdentifier(expr) && /^use[A-Z]/.test(expr.text)) {
      return expr.text;
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.name) &&
      /^use[A-Z]/.test(expr.name.text)
    ) {
      return expr.name.text;
    }
    return null;
  };

  const statementContainsReturn = (stmt: import('typescript').Statement): boolean => {
    let found = false;
    const walk = (n: import('typescript').Node) => {
      if (found) return;
      if (ts.isFunctionLike(n)) {
        return;
      }
      if (ts.isReturnStatement(n)) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return found;
  };

  const collectHooksInStatement = (stmt: import('typescript').Statement): string[] => {
    const hooks: string[] = [];
    const walk = (n: import('typescript').Node) => {
      if (ts.isFunctionLike(n)) return;
      const hook = isHookCall(n);
      if (hook) hooks.push(hook);
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return hooks;
  };

  for (const { file, fnName } of componentFiles) {
    const absPath = resolve(consoleRoot, file);
    const sourceText = readFileSync(absPath, 'utf8');
    const sf = ts.createSourceFile(
      absPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    let targetBody: import('typescript').Block | null = null;
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) {
        targetBody = stmt.body;
        break;
      }
    }
    assert.ok(targetBody, `Expected function declaration ${fnName} in ${file}`);
    let seenEarlyReturn = false;
    for (const stmt of targetBody.statements) {
      const hooks = collectHooksInStatement(stmt);
      if (seenEarlyReturn && hooks.length > 0) {
        assert.fail(
          `${file} (${fnName}) calls React hook(s) [${hooks.join(', ')}] after an early return statement`,
        );
      }
      if (statementContainsReturn(stmt)) {
        seenEarlyReturn = true;
      }
    }
  }
});

test('deduplicateSidebarApps keeps non-Foot third-party terminals (alacritty, kitty) distinct while collapsing .desktop Foot/Settings variants', async () => {
  const { deduplicateSidebarApps } = await import('../DesktopEdgeSidebar');
  const deduped = deduplicateSidebarApps([
    {
      id: 'org.codeberg.dnkl.foot.desktop',
      title: 'Foot',
      kind: 'desktop',
      category: 'terminal',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'foot',
      title: '终端',
      kind: 'builtin',
      category: 'dev',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
    {
      id: 'alacritty',
      title: 'Alacritty',
      kind: 'desktop',
      category: 'terminal',
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
    {
      id: 'kitty.desktop',
      title: 'Kitty',
      kind: 'desktop',
      category: 'terminal',
      installed: true,
      preinstalled: false,
      running: false,
      pid: null,
    },
    {
      id: 'settings.desktop',
      title: 'System Settings',
      kind: 'desktop',
      installed: true,
      preinstalled: true,
      running: false,
      pid: null,
    },
  ]);

  assert.deepEqual(
    deduped.map((a) => a.id),
    ['foot', 'alacritty', 'kitty.desktop'],
  );
});
