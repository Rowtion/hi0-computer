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

test('removeArtifactsLocally filters snapshot once and skips no-op calls', async () => {
  const {
    getArtifactsListSnapshot,
    notifyArtifactsChanged,
    removeArtifactsLocally,
    resetArtifactsListStoreForTest,
  } = await import('../src/artifacts/artifacts-list-store');

  const originalFetch = globalThis.fetch;
  try {
    resetArtifactsListStoreForTest();
    const seeded = Array.from({ length: 5 }, (_, i) => ({
      id: `art-${i + 1}`,
      title: `Artifact ${i + 1}`,
      createdAt: 1000 + i,
      updatedAt: 2000 + i,
      latestVersion: 1,
      capabilities: [],
      previewUrl: null,
    }));

    let getCount = 0;
    globalThis.fetch = (async () => {
      getCount += 1;
      return new Response(JSON.stringify({ ok: true, artifacts: seeded }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    notifyArtifactsChanged();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(getCount, 1);

    const initialSnapshot = getArtifactsListSnapshot();
    assert.equal(initialSnapshot.length, 5);

    // Empty iterable and unknown IDs must not replace snapshot reference
    removeArtifactsLocally([]);
    assert.equal(getArtifactsListSnapshot(), initialSnapshot);
    removeArtifactsLocally(['does-not-exist']);
    assert.equal(getArtifactsListSnapshot(), initialSnapshot);

    // Batch removal removes all matching IDs in one pass
    removeArtifactsLocally(['art-2', 'art-4', 'missing-id']);
    const afterSnapshot = getArtifactsListSnapshot();
    assert.notEqual(afterSnapshot, initialSnapshot);
    assert.deepEqual(
      afterSnapshot.map((a) => a.id),
      ['art-1', 'art-3', 'art-5'],
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetArtifactsListStoreForTest();
  }
});

test('removeOutputsConcurrently bounds concurrency to 4, routes endpoints, and preserves firstError in selection order', async () => {
  const { removeOutputsConcurrently } = await import('../src/lib/outputs-model');

  const rels = [
    'out/ok-file.md',
    'artifact:slow-fail',
    'artifact:ok-art-1',
    'out/fast-fail.csv',
    'artifact:throw-fail',
    'artifact:ok-art-2',
    'out/ok-file-2.png',
    'artifact:ok-art-3',
  ];

  let inFlight = 0;
  let peakInFlight = 0;
  const requestedUrls: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    assert.equal(init?.method, 'DELETE');
    requestedUrls.push(url);
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);

    try {
      if (url.includes('slow-fail')) {
        await new Promise((resolve) => setTimeout(resolve, 45));
        return new Response(JSON.stringify({ ok: false, error: 'Slow earlier error' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('fast-fail')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response(JSON.stringify({ ok: false, error: 'Fast later error' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('throw-fail')) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error('network down');
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;

  const result = await removeOutputsConcurrently(rels, 'disk', 'Fallback delete failed', {
    fetchImpl: mockFetch,
  });

  assert.ok(peakInFlight <= 4, `Expected peak concurrency <= 4, got ${peakInFlight}`);
  assert.equal(peakInFlight, 4);
  assert.equal(requestedUrls.length, rels.length);
  assert.ok(requestedUrls.some((u) => u === '/api/space/file?path=out%2Fok-file.md'));
  assert.ok(requestedUrls.some((u) => u === '/api/artifacts/ok-art-1'));

  assert.deepEqual(Array.from(result.succeeded), [
    'out/ok-file.md',
    'artifact:ok-art-1',
    'artifact:ok-art-2',
    'out/ok-file-2.png',
    'artifact:ok-art-3',
  ]);
  assert.deepEqual(result.removedArtifactIds, ['ok-art-1', 'ok-art-2', 'ok-art-3']);
  // Index 1 ('Slow earlier error') must win over index 3 ('Fast later error') despite finishing later
  assert.equal(result.firstError, 'Slow earlier error');

  // Workspace-only batch in gallery mode produces empty removedArtifactIds
  const galleryUrls: string[] = [];
  const fileOnlyResult = await removeOutputsConcurrently(
    ['out/a.md', 'out/b.md'],
    'gallery',
    'Fallback delete failed',
    {
      fetchImpl: (async (input: RequestInfo | URL) => {
        galleryUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    },
  );
  assert.deepEqual(galleryUrls, ['/api/outputs?path=out%2Fa.md', '/api/outputs?path=out%2Fb.md']);
  assert.equal(fileOnlyResult.removedArtifactIds.length, 0);
  assert.equal(fileOnlyResult.succeeded.size, 2);
  assert.equal(fileOnlyResult.firstError, null);

  // All-failing artifact batch produces empty removedArtifactIds and fallback error on thrown fetch
  const allFailResult = await removeOutputsConcurrently(
    ['artifact:fail-1', 'artifact:fail-2'],
    'gallery',
    'Fallback delete failed',
    {
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    },
  );
  assert.equal(allFailResult.removedArtifactIds.length, 0);
  assert.equal(allFailResult.succeeded.size, 0);
  assert.equal(allFailResult.firstError, 'Fallback delete failed');
});

test('bulk artifact deletion runs at most 4 in-flight, triggers one GET /api/artifacts refresh, and beats serial 12-item latency', async () => {
  const {
    getArtifactsListSnapshot,
    notifyArtifactsChanged,
    removeArtifactsLocally,
    resetArtifactsListStoreForTest,
  } = await import('../src/artifacts/artifacts-list-store');
  const { removeOutputsConcurrently } = await import('../src/lib/outputs-model');

  const originalFetch = globalThis.fetch;
  const ITEM_COUNT = 12;
  const SIMULATED_RTT_MS = 25;
  const rels = Array.from({ length: ITEM_COUNT }, (_, i) => `artifact:batch-${i + 1}`);
  const initialArtifacts = Array.from({ length: ITEM_COUNT }, (_, i) => ({
    id: `batch-${i + 1}`,
    title: `Batch Artifact ${i + 1}`,
    createdAt: 1000 + i,
    updatedAt: 2000 + i,
    latestVersion: 1,
    capabilities: [],
    previewUrl: null,
  }));

  try {
    // Baseline: serial (concurrency = 1) + per-item refresh
    let serialDeleteCount = 0;
    let serialRefreshCount = 0;
    const serialStart = performance.now();
    for (const rel of rels) {
      await removeOutputsConcurrently([rel], 'gallery', 'Delete failed', {
        concurrency: 1,
        fetchImpl: (async () => {
          serialDeleteCount += 1;
          await new Promise((resolve) => setTimeout(resolve, SIMULATED_RTT_MS));
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      serialRefreshCount += 1;
    }
    const serialElapsedMs = performance.now() - serialStart;

    // Parallel: default bounded worker pool (concurrency = 4) + single store reconciliation
    resetArtifactsListStoreForTest();
    let getArtifactsCount = 0;
    let deleteCount = 0;
    let inFlightDeletes = 0;
    let peakInFlightDeletes = 0;
    const remainingIds = new Set(initialArtifacts.map((a) => a.id));

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/artifacts' && (!init?.method || init.method === 'GET')) {
        getArtifactsCount += 1;
        const payload = initialArtifacts.filter((a) => remainingIds.has(a.id));
        return new Response(JSON.stringify({ ok: true, artifacts: payload }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.startsWith('/api/artifacts/') && init?.method === 'DELETE') {
        deleteCount += 1;
        inFlightDeletes += 1;
        peakInFlightDeletes = Math.max(peakInFlightDeletes, inFlightDeletes);
        try {
          await new Promise((resolve) => setTimeout(resolve, SIMULATED_RTT_MS));
          const deletedId = decodeURIComponent(url.slice('/api/artifacts/'.length));
          remainingIds.delete(deletedId);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        } finally {
          inFlightDeletes -= 1;
        }
      }
      throw new Error(`Unexpected request: ${init?.method ?? 'GET'} ${url}`);
    }) as typeof fetch;

    // Seed initial store snapshot
    notifyArtifactsChanged();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(getArtifactsListSnapshot().length, ITEM_COUNT);
    getArtifactsCount = 0;

    const parallelStart = performance.now();
    const { succeeded, removedArtifactIds, firstError } = await removeOutputsConcurrently(
      rels,
      'gallery',
      'Delete failed',
    );
    if (removedArtifactIds.length > 0) {
      removeArtifactsLocally(removedArtifactIds);
      notifyArtifactsChanged();
    }
    const parallelElapsedMs = performance.now() - parallelStart;

    // Allow the single background refresh triggered by notifyArtifactsChanged() to settle
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(serialDeleteCount, ITEM_COUNT);
    assert.equal(serialRefreshCount, ITEM_COUNT);
    assert.equal(deleteCount, ITEM_COUNT);
    assert.equal(peakInFlightDeletes, 4);
    assert.equal(getArtifactsCount, 1);
    assert.equal(succeeded.size, ITEM_COUNT);
    assert.equal(removedArtifactIds.length, ITEM_COUNT);
    assert.equal(firstError, null);
    assert.equal(getArtifactsListSnapshot().length, 0);
    assert.ok(
      parallelElapsedMs < serialElapsedMs * 0.5,
      `Expected parallel 12-item batch (${parallelElapsedMs.toFixed(1)}ms) to be >2x faster than serial (${serialElapsedMs.toFixed(1)}ms)`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetArtifactsListStoreForTest();
  }
});

