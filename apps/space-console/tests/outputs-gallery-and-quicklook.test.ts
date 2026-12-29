import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

const NOW_MS = new Date(2026, 11, 23, 15, 30, 0).getTime(); // 2026-12-23 15:30 local
const TODAY_EARLY_MS = new Date(2026, 11, 23, 9, 0, 0).getTime();
const TODAY_LATE_MS = new Date(2026, 11, 23, 14, 45, 0).getTime();
const YESTERDAY_MS = new Date(2026, 11, 22, 18, 0, 0).getTime();
const EARLIER_MS = new Date(2026, 11, 18, 10, 0, 0).getTime();

const SAMPLE_OUTPUTS: LiveWorkspaceOutput[] = [
  {
    path: '/workspace/out/report.md',
    name: 'report.md',
    title: 'Q4 Market Brief',
    area: 'out',
    size: 4096,
    createdAtMs: YESTERDAY_MS,
    mtimeMs: TODAY_LATE_MS,
    isDirectory: false,
    ownerUserId: 'claude',
    ownerDisplayName: 'Claude Code',
    ownerColor: '#d97706',
  },
  {
    path: '/workspace/out/chart.png',
    name: 'chart.png',
    title: 'Revenue Chart',
    area: 'out',
    size: 24576,
    createdAtMs: TODAY_LATE_MS + 1000,
    mtimeMs: TODAY_EARLY_MS,
    isDirectory: false,
    ownerUserId: 'codex',
    ownerDisplayName: 'Codex',
    ownerColor: '#1868c4',
  },
  {
    path: '/workspace/out/metrics.csv',
    name: 'metrics.csv',
    title: 'KPI Table',
    area: 'out',
    size: 2048,
    createdAtMs: YESTERDAY_MS,
    mtimeMs: YESTERDAY_MS,
    isDirectory: false,
    ownerUserId: 'claude',
    ownerDisplayName: 'Claude Code',
    ownerColor: '#d97706',
  },
  {
    path: '/workspace/out/dashboard.html',
    name: 'dashboard.html',
    title: 'Interactive Dashboard',
    area: 'out',
    size: 16384,
    createdAtMs: EARLIER_MS,
    mtimeMs: EARLIER_MS,
    isDirectory: false,
  },
  {
    path: '/workspace/out/subdir',
    name: 'subdir',
    area: 'out',
    size: 0,
    mtimeMs: TODAY_LATE_MS,
    isDirectory: true,
  },
];

test('extractOutputAgents groups unique owners and assigns fallback label to unassigned items', async () => {
  const { extractOutputAgents, UNASSIGNED_AGENT_ID } = await import('../src/lib/outputs-model');
  const agents = extractOutputAgents(SAMPLE_OUTPUTS, 'Agent');
  assert.equal(agents.length, 3);
  assert.equal(agents[0].id, 'claude');
  assert.equal(agents[0].label, 'Claude Code');
  assert.equal(agents[0].count, 2);
  assert.equal(agents[1].id, 'codex');
  assert.equal(agents[1].count, 1);
  assert.equal(agents[2].id, UNASSIGNED_AGENT_ID);
  assert.equal(agents[2].label, 'Agent');
  assert.equal(agents[2].count, 1);
});

test('resolveOutputTimeBucket classifies today, yesterday, and earlier accurately', async () => {
  const { resolveOutputTimeBucket } = await import('../src/lib/outputs-model');
  assert.equal(resolveOutputTimeBucket(SAMPLE_OUTPUTS[0], NOW_MS), 'today');
  assert.equal(resolveOutputTimeBucket(SAMPLE_OUTPUTS[2], NOW_MS), 'yesterday');
  assert.equal(resolveOutputTimeBucket(SAMPLE_OUTPUTS[3], NOW_MS), 'earlier');
});

test('filterAndSortGalleryOutputs filters by agent, time range, category, search, and updates category counts', async () => {
  const {
    DEFAULT_OUTPUTS_GALLERY_FILTERS,
    filterAndSortGalleryOutputs,
    hasActiveGalleryFilters,
  } = await import('../src/lib/outputs-model');

  const byClaude = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, agentId: 'claude' },
    NOW_MS,
  );
  assert.equal(byClaude.totalNonDir, 4);
  assert.equal(byClaude.items.length, 2);
  assert.equal(byClaude.categoryCounts.all, 2);
  assert.equal(byClaude.categoryCounts.doc, 1);
  assert.equal(byClaude.categoryCounts.data, 1);
  assert.equal(byClaude.categoryCounts.image, 0);

  const claudeToday = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, agentId: 'claude', timeRange: 'today' },
    NOW_MS,
  );
  assert.deepEqual(
    claudeToday.items.map((i) => i.name),
    ['report.md'],
  );

  const emptySearch = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, query: 'nonexistent-xyz' },
    NOW_MS,
  );
  assert.equal(emptySearch.items.length, 0);
  assert.equal(
    hasActiveGalleryFilters({ ...DEFAULT_OUTPUTS_GALLERY_FILTERS, query: 'nonexistent-xyz' }),
    true,
  );
  assert.equal(hasActiveGalleryFilters(DEFAULT_OUTPUTS_GALLERY_FILTERS), false);
});

test('filterAndSortGalleryOutputs supports modified_desc, modified_asc, and created_desc sorting', async () => {
  const { DEFAULT_OUTPUTS_GALLERY_FILTERS, filterAndSortGalleryOutputs } = await import(
    '../src/lib/outputs-model'
  );

  const desc = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, sort: 'modified_desc' },
    NOW_MS,
  );
  assert.deepEqual(
    desc.items.map((i) => i.name),
    ['report.md', 'chart.png', 'metrics.csv', 'dashboard.html'],
  );

  const asc = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, sort: 'modified_asc' },
    NOW_MS,
  );
  assert.deepEqual(
    asc.items.map((i) => i.name),
    ['dashboard.html', 'metrics.csv', 'chart.png', 'report.md'],
  );

  const created = filterAndSortGalleryOutputs(
    SAMPLE_OUTPUTS,
    { ...DEFAULT_OUTPUTS_GALLERY_FILTERS, sort: 'created_desc' },
    NOW_MS,
  );
  assert.equal(created.items[0].name, 'chart.png');
  assert.equal(created.items[created.items.length - 1].name, 'dashboard.html');
});

test('isTextReadableQuickLookFile distinguishes text-readable formats from binary files', async () => {
  const { isTextReadableQuickLookFile } = await import(
    '../src/components/SpaceQuickLookOverlay'
  );
  for (const name of [
    'brief.md',
    'notes.txt',
    'app.ts',
    'script.py',
    'table.csv',
    'data.tsv',
    'index.html',
  ]) {
    assert.equal(isTextReadableQuickLookFile(name), true, `Expected ${name} to be text-readable`);
  }
  for (const name of [
    'photo.png',
    'pic.jpg',
    'vector.svg',
    'slides.pdf',
    'book.xlsx',
    'sheet.xlsm',
    'doc.docx',
    'archive.zip',
  ]) {
    assert.equal(
      isTextReadableQuickLookFile(name),
      false,
      `Expected ${name} to be non-text binary`,
    );
  }
});

test('OutputsGalleryView renders filters, sort controls, empty-filter reset, and bulk selection actions', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { OutputsGalleryView } = await import('../src/native-apps/OutputsGalleryView');
  await setLocale('en', { persist: false, syncStorage: false });

  const html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: SAMPLE_OUTPUTS,
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(html, /data-filter="agent"/);
  assert.match(html, /Claude Code \(2\)/);
  assert.match(html, /data-filter="time"/);
  assert.match(html, /data-filter="sort"/);
  assert.match(html, /Newest modified/);
  assert.match(html, /Oldest modified/);
  assert.match(html, /Newest created/);
  assert.match(html, /data-action="toggle-selection-mode"/);
  assert.match(html, /Q4 Market Brief/);
  assert.match(html, /class="hi0-output-thumb"/);
  assert.match(html, /hi0-output-thumb__placeholder/);
  assert.match(html, new RegExp(`t=${TODAY_EARLY_MS}`));

  const zeroWithActionHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: [],
        onOpenOutput: () => undefined,
        onCreateSession: () => undefined,
      }),
    ),
  );
  assert.match(zeroWithActionHtml, /Final deliverables declared by agents appear here/);
  assert.match(
    zeroWithActionHtml,
    /Start a new task or run an agent to generate reports, charts, and workspace files\./,
  );
  assert.match(zeroWithActionHtml, /data-action="create-session-empty"/);
  assert.match(zeroWithActionHtml, /New Session/);

  const zeroWithoutActionHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: [],
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(zeroWithoutActionHtml, /Final deliverables declared by agents appear here/);
  assert.match(
    zeroWithoutActionHtml,
    /Start a new task or run an agent to generate reports, charts, and workspace files\./,
  );
  assert.doesNotMatch(zeroWithoutActionHtml, /data-action="create-session-empty"/);

  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: SAMPLE_OUTPUTS,
        defaultFilters: { query: 'definitely-no-match' },
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(emptyHtml, /data-empty-filter="true"/);
  assert.match(emptyHtml, /data-action="reset-gallery-filters-empty"/);
  assert.match(emptyHtml, /Reset Filters/);

  const selectHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: SAMPLE_OUTPUTS,
        defaultSelectionMode: true,
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(selectHtml, /data-action="bulk-download"/);
  assert.match(selectHtml, /data-action="bulk-remove"/);
  assert.match(selectHtml, /data-action="select-all-outputs"/);
});

test('SpaceQuickLookOverlay toolbar exposes Download and Delete for all types and Copy Content only for text-readable files', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { SpaceQuickLookOverlay } = await import('../src/components/SpaceQuickLookOverlay');
  await setLocale('en', { persist: false, syncStorage: false });

  const renderForPath = (path: string) =>
    renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SpaceQuickLookOverlay, {
          filePath: path,
          recentOutputs: SAMPLE_OUTPUTS,
          onClose: () => undefined,
        }),
      ),
    );

  // Text-readable files: Download + Copy Content + Delete
  for (const path of ['out/report.md', 'out/metrics.csv', 'out/dashboard.html', 'out/helper.ts']) {
    const html = renderForPath(path);
    assert.match(html, /data-action="ql-download"/, `Download missing for ${path}`);
    assert.match(html, /download=1/, `download=1 URL missing for ${path}`);
    assert.match(html, /data-action="ql-copy-content"/, `Copy Content missing for ${path}`);
    assert.match(html, /data-action="ql-delete"/, `Delete missing for ${path}`);
  }

  // Binary files: Download + Delete, NO Copy Content
  for (const path of ['out/chart.png', 'out/deck.pdf', 'out/model.xlsx']) {
    const html = renderForPath(path);
    assert.match(html, /data-action="ql-download"/, `Download missing for ${path}`);
    assert.match(html, /download=1/, `download=1 URL missing for ${path}`);
    assert.doesNotMatch(
      html,
      /data-action="ql-copy-content"/,
      `Copy Content must be hidden for ${path}`,
    );
    assert.match(html, /data-action="ql-delete"/, `Delete missing for ${path}`);
  }
});

test('parseActivityTarget routes outputs to gallery view, managed:<id> to session, and null/other to default history', async () => {
  const { ACTIVITY_OUTPUTS_TARGET, parseActivityTarget } = await import(
    '../src/native-apps/NativeAppManager'
  );

  assert.equal(ACTIVITY_OUTPUTS_TARGET, 'outputs');
  assert.deepEqual(parseActivityTarget('outputs'), {
    initialGalleryView: true,
    initialManagedSessionId: null,
  });
  assert.deepEqual(parseActivityTarget('managed:sess-42'), {
    initialGalleryView: false,
    initialManagedSessionId: 'sess-42',
  });
  assert.deepEqual(parseActivityTarget('managed:'), {
    initialGalleryView: false,
    initialManagedSessionId: null,
  });
  assert.deepEqual(parseActivityTarget(null), {
    initialGalleryView: false,
    initialManagedSessionId: null,
  });
  assert.deepEqual(parseActivityTarget(undefined), {
    initialGalleryView: false,
    initialManagedSessionId: null,
  });
  assert.deepEqual(parseActivityTarget('unknown'), {
    initialGalleryView: false,
    initialManagedSessionId: null,
  });
});

test('Hi0ActivityApp renders OutputsGalleryView when initialGalleryView is true and default history otherwise', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { Hi0ActivityApp } = await import('../src/native-apps/Hi0ActivityApp');
  await setLocale('en', { persist: false, syncStorage: false });

  const galleryHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ActivityApp, {
        entries: [],
        liveHierarchies: [],
        recentOutputs: SAMPLE_OUTPUTS,
        initialGalleryView: true,
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(galleryHtml, /data-filter="agent"/);
  assert.match(galleryHtml, /data-action="toggle-selection-mode"/);
  assert.match(galleryHtml, /Q4 Market Brief/);

  const defaultHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0ActivityApp, {
        entries: [],
        liveHierarchies: [],
        recentOutputs: SAMPLE_OUTPUTS,
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.doesNotMatch(defaultHtml, /data-filter="agent"/);
  assert.doesNotMatch(defaultHtml, /data-action="toggle-selection-mode"/);
});

test('workspace-fs helpers build breadcrumbs, validate names, and sort folders before files', async () => {
  const {
    buildWorkspaceBreadcrumbs,
    sortAndFilterWorkspaceEntries,
    validateWorkspaceEntryName,
  } = await import('../src/lib/workspace-fs');

  assert.deepEqual(buildWorkspaceBreadcrumbs(''), [{ label: '/workspace', relPath: '' }]);
  assert.deepEqual(buildWorkspaceBreadcrumbs('/workspace/data/q4-analysis/'), [
    { label: '/workspace', relPath: '' },
    { label: 'data', relPath: 'data' },
    { label: 'q4-analysis', relPath: 'data/q4-analysis' },
  ]);

  assert.equal(validateWorkspaceEntryName(''), 'empty');
  assert.equal(validateWorkspaceEntryName('.hi0'), 'reserved');
  assert.equal(validateWorkspaceEntryName('../escape'), 'invalid_chars');
  assert.equal(validateWorkspaceEntryName('a/b'), 'invalid_chars');
  assert.equal(validateWorkspaceEntryName('data/renamed.csv', { allowRelativePath: true }), null);
  assert.equal(validateWorkspaceEntryName('data/.hi0/x', { allowRelativePath: true }), 'reserved');
  assert.equal(validateWorkspaceEntryName('charts'), null);

  const entries = [
    { name: 'z_report.pdf', relPath: 'z_report.pdf', path: '/workspace/z_report.pdf', isDirectory: false, size: 100, mtimeMs: 10 },
    { name: 'charts', relPath: 'charts', path: '/workspace/charts', isDirectory: true, size: 0, mtimeMs: 5 },
    { name: 'a_data.csv', relPath: 'a_data.csv', path: '/workspace/a_data.csv', isDirectory: false, size: 500, mtimeMs: 20 },
  ];
  assert.deepEqual(
    sortAndFilterWorkspaceEntries(entries, '', 'name', 'asc').map((e) => e.name),
    ['charts', 'a_data.csv', 'z_report.pdf'],
  );
  assert.deepEqual(
    sortAndFilterWorkspaceEntries(entries, '', 'size', 'desc').map((e) => e.name),
    ['charts', 'a_data.csv', 'z_report.pdf'],
  );
  assert.deepEqual(
    sortAndFilterWorkspaceEntries(entries, 'csv', 'name', 'asc').map((e) => e.name),
    ['a_data.csv'],
  );
});

test('OutputsGalleryView renders Deliverables/Workspace Files toggle and WorkspaceFilesView breadcrumbs and table', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { OutputsGalleryView } = await import('../src/native-apps/OutputsGalleryView');
  await setLocale('en', { persist: false, syncStorage: false });

  const deliverablesHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: SAMPLE_OUTPUTS,
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(deliverablesHtml, /Deliverables/);
  assert.match(deliverablesHtml, /Workspace Files/);
  assert.match(deliverablesHtml, /data-view-mode="deliverables"/);

  const workspaceHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OutputsGalleryView, {
        outputs: SAMPLE_OUTPUTS,
        defaultMode: 'workspace',
        defaultWorkspaceDir: 'data/q4-analysis',
        initialWorkspaceEntries: [
          {
            name: 'charts',
            relPath: 'data/q4-analysis/charts',
            path: '/workspace/data/q4-analysis/charts',
            isDirectory: true,
            size: 0,
            mtimeMs: TODAY_LATE_MS,
          },
          {
            name: 'revenue_summary.csv',
            relPath: 'data/q4-analysis/revenue_summary.csv',
            path: '/workspace/data/q4-analysis/revenue_summary.csv',
            isDirectory: false,
            size: 1843200,
            mtimeMs: TODAY_LATE_MS,
          },
        ],
        onOpenOutput: () => undefined,
      }),
    ),
  );
  assert.match(workspaceHtml, /data-view-mode="workspace"/);
  assert.match(workspaceHtml, /\/workspace/);
  assert.match(workspaceHtml, /q4-analysis/);
  assert.match(workspaceHtml, /New Folder/);
  assert.match(workspaceHtml, /Upload Here/);
  assert.match(workspaceHtml, /charts/);
  assert.match(workspaceHtml, /revenue_summary\.csv/);
  assert.match(workspaceHtml, /Drag and drop files anywhere to upload to \/workspace\/data\/q4-analysis/);
});

