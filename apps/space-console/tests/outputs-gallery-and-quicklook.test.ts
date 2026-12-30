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
  const { isTextReadableQuickLookFile, resolveQuickLookKind } = await import(
    '../src/components/SpaceQuickLookOverlay'
  );
  const { AUDIO_EXTS, VIDEO_EXTS } = await import('../src/lib/file-types');
  assert.equal(resolveQuickLookKind('notes.txt'), 'doc');
  assert.equal(resolveQuickLookKind('server.TXT'), 'doc');
  assert.equal(resolveQuickLookKind('brief.md'), 'markdown');
  assert.equal(resolveQuickLookKind('guide.markdown'), 'markdown');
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
  for (const ext of VIDEO_EXTS) {
    const name = `clip${ext}`;
    assert.equal(resolveQuickLookKind(name), 'video', `Expected ${name} to resolve as video`);
    assert.equal(
      isTextReadableQuickLookFile(name),
      false,
      `Expected video ${name} to be non-text`,
    );
  }
  for (const ext of AUDIO_EXTS) {
    const name = `recording${ext}`;
    assert.equal(resolveQuickLookKind(name), 'audio', `Expected ${name} to resolve as audio`);
    assert.equal(
      isTextReadableQuickLookFile(name),
      false,
      `Expected audio ${name} to be non-text`,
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

  // Binary files (including video and audio): Download + Delete, NO Copy Content
  for (const path of [
    'out/chart.png',
    'out/deck.pdf',
    'out/model.xlsx',
    'out/demo.mp4',
    'out/podcast.mp3',
  ]) {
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

  // Video renders native <video controls playsInline preload="metadata"> backed by /api/space/file
  const videoHtml = renderForPath('out/demo.mp4');
  assert.match(
    videoHtml,
    /<video[^>]*src="\/api\/space\/file\?path=out%2Fdemo\.mp4"[^>]*controls=""[^>]*playsInline=""[^>]*preload="metadata"/i,
  );

  // Audio renders styled audio preview card with <audio controls preload="metadata"> backed by /api/space/file
  const audioHtml = renderForPath('out/podcast.mp3');
  assert.match(audioHtml, /hi0-ql-audio-card/);
  assert.match(
    audioHtml,
    /<audio[^>]*src="\/api\/space\/file\?path=out%2Fpodcast\.mp3"[^>]*controls=""[^>]*preload="metadata"/i,
  );
});

test('Quick Look arrow key guard stands down for focused video and audio elements', async () => {
  const { shouldIgnoreQuickLookArrowKey } = await import('../src/components/quick-look-helpers');
  assert.equal(
    shouldIgnoreQuickLookArrowKey({ target: { tagName: 'VIDEO' } }, null),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey({ target: { tagName: 'AUDIO' } }, null),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey({}, { tagName: 'VIDEO' }),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey({}, { tagName: 'AUDIO' }),
    true,
  );
  assert.equal(
    shouldIgnoreQuickLookArrowKey({ target: { tagName: 'DIV' } }, { tagName: 'DIV' }),
    false,
  );
});

test('copyQuickLookTextContent invokes onFetchFailed when /api/space/text returns non-OK or rejects', async () => {
  const { copyQuickLookTextContent } = await import('../src/components/quick-look-helpers');

  // Non-OK response triggers onFetchFailed with error detail and does not call copyText
  const nonOkWarnings: Array<string | undefined> = [];
  const nonOkCopied: string[] = [];
  const nonOkResult = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: null,
    fetchText: async () => ({
      ok: false,
      json: async () => ({ ok: false, error: 'File too large' }),
    }),
    copyText: async (text) => {
      nonOkCopied.push(text);
      return true;
    },
    onFetchFailed: (detail) => {
      nonOkWarnings.push(detail);
    },
  });
  assert.equal(nonOkResult, false);
  assert.deepEqual(nonOkCopied, []);
  assert.deepEqual(nonOkWarnings, ['File too large']);

  // Rejected fetch triggers onFetchFailed without throwing
  const rejectedWarnings: Array<string | undefined> = [];
  const rejectedCopied: string[] = [];
  const rejectedResult = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: null,
    fetchText: async () => {
      throw new Error('Network unreachable');
    },
    copyText: async (text) => {
      rejectedCopied.push(text);
      return true;
    },
    onFetchFailed: (detail) => {
      rejectedWarnings.push(detail);
    },
  });
  assert.equal(rejectedResult, false);
  assert.deepEqual(rejectedCopied, []);
  assert.equal(rejectedWarnings.length, 1);

  // OK fetch copies returned content without warning
  const okWarnings: Array<string | undefined> = [];
  const okCopied: string[] = [];
  const okResult = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: null,
    fetchText: async () => ({
      ok: true,
      json: async () => ({ ok: true, content: 'hello world' }),
    }),
    copyText: async (text) => {
      okCopied.push(text);
      return true;
    },
    onFetchFailed: (detail) => {
      okWarnings.push(detail);
    },
  });
  assert.equal(okResult, true);
  assert.deepEqual(okCopied, ['hello world']);
  assert.deepEqual(okWarnings, []);

  // Cached text copies directly without calling fetchText
  let fetchCalled = false;
  const cachedWarnings: Array<string | undefined> = [];
  const cachedCopied: string[] = [];
  const cachedResult = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: 'cached body',
    fetchText: async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({ ok: true, content: 'remote' }) };
    },
    copyText: async (text) => {
      cachedCopied.push(text);
      return true;
    },
    onFetchFailed: (detail) => {
      cachedWarnings.push(detail);
    },
  });
  assert.equal(cachedResult, true);
  assert.equal(fetchCalled, false);
  assert.deepEqual(cachedCopied, ['cached body']);
  assert.deepEqual(cachedWarnings, []);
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

test('buildOutputDownloadUrl routes artifact:<id> paths to Artifact HTML export and preserves workspace file downloads', async () => {
  const { buildOutputDownloadUrl } = await import('../src/lib/outputs-model');
  const { getArtifactExportUrl } = await import('../src/artifacts/artifact-api');

  assert.equal(
    buildOutputDownloadUrl('artifact:art_dashboard_1', 1730000000000),
    getArtifactExportUrl('art_dashboard_1', 'html'),
  );
  assert.equal(
    buildOutputDownloadUrl('artifact:art_dashboard_1'),
    '/api/artifacts/art_dashboard_1/export?format=html',
  );
  assert.equal(
    buildOutputDownloadUrl('artifact:art with spaces/1'),
    '/api/artifacts/art%20with%20spaces%2F1/export?format=html',
  );
  assert.equal(
    buildOutputDownloadUrl('/workspace/out/report.md', 1730000000000),
    '/api/space/file?path=out%2Freport.md&t=1730000000000&download=1',
  );
});

test('executeBulkOutputsRemoval archives Artifacts in gallery mode, deletes permanently in disk mode, and restoreArchivedOutputsArtifacts restores them', async () => {
  const {
    executeBulkOutputsRemoval,
    restoreArchivedOutputsArtifacts,
  } = await import('../src/native-apps/outputs-gallery-actions');
  const {
    getArtifactsListSnapshot,
    notifyArtifactsChanged,
    resetArtifactsListStoreForTest,
  } = await import('../src/artifacts/artifacts-list-store');

  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: unknown }> = [];
  let serverArtifacts = [
    {
      id: 'art-1',
      title: 'Q3 Revenue Dashboard',
      archived: false,
      createdAt: 1700000000000,
      updatedAt: 1700000005000,
      latestVersion: 2,
      capabilities: [],
      previewUrl: null,
    },
    {
      id: 'art-2',
      title: 'Pricing Tier Calculator',
      archived: false,
      createdAt: 1700000001000,
      updatedAt: 1700000006000,
      latestVersion: 1,
      capabilities: [],
      previewUrl: null,
    },
  ];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsedBody =
      typeof init?.body === 'string' && init.body.length > 0
        ? JSON.parse(init.body)
        : undefined;
    requests.push({ url, method, body: parsedBody });

    if (url === '/api/artifacts' && method === 'GET') {
      return new Response(JSON.stringify({ ok: true, artifacts: serverArtifacts }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const patchMatch = url.match(/^\/api\/artifacts\/([^/?]+)$/);
    if (patchMatch && method === 'PATCH') {
      const id = decodeURIComponent(patchMatch[1]);
      const archived = Boolean((parsedBody as { archived?: boolean } | undefined)?.archived);
      serverArtifacts = serverArtifacts.map((a) => (a.id === id ? { ...a, archived } : a));
      return new Response(JSON.stringify({ ok: true, artifact: { id, archived } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (patchMatch && method === 'DELETE') {
      const id = decodeURIComponent(patchMatch[1]);
      serverArtifacts = serverArtifacts.filter((a) => a.id !== id);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if ((url.startsWith('/api/outputs?') || url.startsWith('/api/space/file?')) && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: 'unexpected request' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    resetArtifactsListStoreForTest();
    notifyArtifactsChanged();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getArtifactsListSnapshot().length, 2);

    // 1. Gallery removal mode: archives Artifacts via PATCH and hides workspace files via DELETE /api/outputs
    requests.length = 0;
    const galleryResult = await executeBulkOutputsRemoval({
      rels: ['artifact:art-1', 'out/report.md'],
      mode: 'gallery',
      fallbackError: 'Failed',
    });
    assert.equal(galleryResult.firstError, null);
    assert.deepEqual(Array.from(galleryResult.succeeded).sort(), ['artifact:art-1', 'out/report.md']);
    assert.deepEqual(galleryResult.archivedArtifactIds, ['art-1']);
    assert.deepEqual(galleryResult.deletedArtifactIds, []);

    const artifactDeleteCalls = requests.filter(
      (r) => r.url.startsWith('/api/artifacts/') && r.method === 'DELETE',
    );
    assert.equal(artifactDeleteCalls.length, 0, 'Gallery removal must never call DELETE /api/artifacts/<id>');
    assert.ok(
      requests.some(
        (r) =>
          r.url === '/api/artifacts/art-1' &&
          r.method === 'PATCH' &&
          (r.body as { archived?: boolean })?.archived === true,
      ),
    );
    assert.ok(
      requests.some(
        (r) => r.url === '/api/outputs?path=out%2Freport.md' && r.method === 'DELETE',
      ),
    );
    assert.equal(
      getArtifactsListSnapshot().find((a) => a.id === 'art-1')?.archived,
      true,
      'Local store must mark art-1 archived immediately',
    );
    assert.equal(getArtifactsListSnapshot().length, 2, 'Archived artifact remains in cached store');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(requests.some((r) => r.url === '/api/artifacts' && r.method === 'GET'));

    // 2. Undo restore: unarchives via PATCH { archived: false } and updates local store
    requests.length = 0;
    const restoreResult = await restoreArchivedOutputsArtifacts({
      artifactIds: ['art-1'],
      fallbackError: 'Restore failed',
    });
    assert.equal(restoreResult.firstError, null);
    assert.deepEqual(restoreResult.restoredIds, ['art-1']);
    assert.deepEqual(restoreResult.failedIds, []);
    assert.ok(
      requests.some(
        (r) =>
          r.url === '/api/artifacts/art-1' &&
          r.method === 'PATCH' &&
          (r.body as { archived?: boolean })?.archived === false,
      ),
    );
    assert.equal(
      getArtifactsListSnapshot().find((a) => a.id === 'art-1')?.archived,
      false,
      'Local store must mark art-1 unarchived immediately',
    );
    await new Promise((r) => setTimeout(r, 10));

    // 3. Disk deletion mode: permanently deletes Artifacts via DELETE /api/artifacts/<id> and files via DELETE /api/space/file
    requests.length = 0;
    const diskResult = await executeBulkOutputsRemoval({
      rels: ['artifact:art-2', 'out/metrics.csv'],
      mode: 'disk',
      fallbackError: 'Failed',
    });
    assert.equal(diskResult.firstError, null);
    assert.deepEqual(Array.from(diskResult.succeeded).sort(), ['artifact:art-2', 'out/metrics.csv']);
    assert.deepEqual(diskResult.archivedArtifactIds, []);
    assert.deepEqual(diskResult.deletedArtifactIds, ['art-2']);
    assert.ok(
      requests.some((r) => r.url === '/api/artifacts/art-2' && r.method === 'DELETE'),
    );
    assert.ok(
      requests.some((r) => r.url === '/api/space/file?path=out%2Fmetrics.csv' && r.method === 'DELETE'),
    );
    assert.equal(
      getArtifactsListSnapshot().some((a) => a.id === 'art-2'),
      false,
      'Permanently deleted artifact must be removed from local store',
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetArtifactsListStoreForTest();
  }
});

test('selection-aware bulk removal dialog copy and inline archive undo banner localize across en and zh-Hans', async () => {
  const { I18nProvider, setLocale, t, tp } = await import('../src/i18n');
  const {
    classifyBulkRemovalSelection,
    resolveBulkRemoveDialogCopy,
  } = await import('../src/native-apps/outputs-gallery-actions');
  const { OutputsGalleryView } = await import('../src/native-apps/OutputsGalleryView');

  try {
    await setLocale('en', { persist: false, syncStorage: false });

    const filesOnly = resolveBulkRemoveDialogCopy(
      classifyBulkRemovalSelection(['out/report.md', 'out/chart.png']),
      t,
      tp,
    );
    assert.match(filesOnly.description, /2 selected items/);
    assert.equal(filesOnly.dangerLabel, 'Delete File from Disk');

    const artifactsOnly = resolveBulkRemoveDialogCopy(
      classifyBulkRemovalSelection(['artifact:art-1']),
      t,
      tp,
    );
    assert.match(artifactsOnly.description, /1 Artifact selected/);
    assert.match(artifactsOnly.description, /archives it reversibly/);
    assert.match(artifactsOnly.description, /shares, assets, and version history/);
    assert.equal(artifactsOnly.dangerLabel, 'Delete Permanently');

    const mixedEn = resolveBulkRemoveDialogCopy(
      classifyBulkRemovalSelection(['artifact:art-1', 'artifact:art-2', 'out/report.md']),
      t,
      tp,
    );
    assert.match(mixedEn.description, /2 Artifacts and 1 workspace file selected/);
    assert.match(mixedEn.description, /archives Artifacts reversibly/);
    assert.match(mixedEn.description, /version history, and disk files/);
    assert.equal(mixedEn.dangerLabel, 'Delete Permanently');

    const enBannerHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(OutputsGalleryView, {
          outputs: SAMPLE_OUTPUTS,
          defaultSelectionMode: true,
          defaultArchivedUndoIds: ['art-1'],
          onOpenOutput: () => undefined,
        }),
      ),
    );
    assert.match(enBannerHtml, /data-banner="archive-undo"/);
    assert.match(enBannerHtml, /Archived 1 Artifact from gallery/);
    assert.match(enBannerHtml, /data-action="undo-archive-artifacts"/);
    assert.match(enBannerHtml, />Undo</);

    await setLocale('zh-Hans', { persist: false, syncStorage: false });

    const mixedZh = resolveBulkRemoveDialogCopy(
      classifyBulkRemovalSelection(['artifact:art-1', 'artifact:art-2', 'out/report.md']),
      t,
      tp,
    );
    assert.match(mixedZh.description, /2 个交互作品与 1 个工作区文件/);
    assert.match(mixedZh.description, /可逆归档/);
    assert.equal(mixedZh.dangerLabel, '永久删除');

    const zhBannerHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(OutputsGalleryView, {
          outputs: SAMPLE_OUTPUTS,
          defaultArchivedUndoIds: ['art-1', 'art-2'],
          onOpenOutput: () => undefined,
        }),
      ),
    );
    assert.match(zhBannerHtml, /已从产出库归档 2 个交互作品/);
    assert.match(zhBannerHtml, />撤销</);
  } finally {
    await setLocale('en', { persist: false, syncStorage: false });
  }
});

test('resolveQuickLookMarkdownImageSrc normalizes relative paths within workspace root and rejects escapes', async () => {
  const { resolveQuickLookMarkdownImageSrc } = await import(
    '../src/components/quick-look-helpers'
  );

  // Valid parent-directory traversal within workspace
  assert.equal(
    resolveQuickLookMarkdownImageSrc('../images/chart.png', 'docs/reports/q4-summary.md'),
    '/api/space/file?path=docs%2Fimages%2Fchart.png',
  );
  assert.equal(
    resolveQuickLookMarkdownImageSrc('../../assets/logo.svg', 'docs/reports/q4-summary.md'),
    '/api/space/file?path=assets%2Flogo.svg',
  );
  assert.equal(
    resolveQuickLookMarkdownImageSrc('./sub/../chart.png?v=2#top', 'docs/note.md'),
    '/api/space/file?path=docs%2Fchart.png',
  );

  // Percent-encoded paths decode before normalization and re-encode cleanly
  assert.equal(
    resolveQuickLookMarkdownImageSrc('../images/q4%20revenue%20chart.png', 'docs/note.md'),
    '/api/space/file?path=images%2Fq4%20revenue%20chart.png',
  );

  // Workspace-rooted and absolute paths
  assert.equal(
    resolveQuickLookMarkdownImageSrc('/workspace/out/../images/pic.png', 'docs/note.md'),
    '/api/space/file?path=images%2Fpic.png',
  );
  assert.equal(
    resolveQuickLookMarkdownImageSrc('/images/banner.png', 'docs/note.md'),
    '/api/space/file?path=images%2Fbanner.png',
  );

  // External HTTP(S) and data:image URLs pass through unchanged
  assert.equal(
    resolveQuickLookMarkdownImageSrc('https://example.com/chart.png', 'docs/note.md'),
    'https://example.com/chart.png',
  );
  assert.equal(
    resolveQuickLookMarkdownImageSrc('data:image/png;base64,iVBORw0KGgo=', 'docs/note.md'),
    'data:image/png;base64,iVBORw0KGgo=',
  );

  // Workspace-root escapes and unsafe schemes return null
  assert.equal(resolveQuickLookMarkdownImageSrc('../../outside.png', 'docs/note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('../outside.png', 'note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('..%2F..%2Foutside.png', 'docs/note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('/workspace/../outside.png', 'docs/note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('javascript:alert(1)', 'docs/note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('file:///etc/passwd', 'docs/note.md'), null);
  assert.equal(resolveQuickLookMarkdownImageSrc('', 'docs/note.md'), null);
});

test('SpreadsheetTableView associates truncatedLabel with table via aria-describedby and omits it when not truncated', async () => {
  const { SpreadsheetTableView } = await import('../src/components/SpaceQuickLookOverlay');

  const sheet = {
    name: 'Revenue',
    rows: [
      ['Quarter', 'ARR'],
      ['Q3', '$1,200,000'],
      ['Q4', '$1,500,000'],
    ],
    totalRows: 250,
    totalCols: 2,
    truncatedRows: true,
    truncatedCols: false,
  };

  const truncatedHtml = renderToStaticMarkup(
    React.createElement(SpreadsheetTableView, {
      sheet,
      truncatedLabel: 'Showing first 3 of 250 rows',
    }),
  );

  const describedByMatch = truncatedHtml.match(
    /<table[^>]*class="hi0-ql-table"[^>]*aria-describedby="([^"]+)"/,
  );
  assert.ok(
    describedByMatch && describedByMatch[1],
    'Truncated SpreadsheetTableView table must set aria-describedby',
  );
  const truncationId = describedByMatch[1];
  const escapedId = truncationId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(
    truncatedHtml,
    new RegExp(`<div id="${escapedId}" class="hi0-ql-sheet-foot">Showing first 3 of 250 rows<\\/div>`),
    'aria-describedby must match the id of .hi0-ql-sheet-foot',
  );
  assert.match(truncatedHtml, /<th scope="col">Quarter<\/th>/);
  assert.match(truncatedHtml, /<th scope="row" class="hi0-ql-table__rowhead">2<\/th>/);

  const fullHtml = renderToStaticMarkup(
    React.createElement(SpreadsheetTableView, {
      sheet: { ...sheet, totalRows: 3, truncatedRows: false },
    }),
  );
  assert.doesNotMatch(
    fullHtml,
    /aria-describedby=/,
    'Non-truncated SpreadsheetTableView table must omit aria-describedby',
  );
  assert.doesNotMatch(
    fullHtml,
    /hi0-ql-sheet-foot/,
    'Non-truncated SpreadsheetTableView must not render .hi0-ql-sheet-foot',
  );
});

test('SpaceQuickLookOverlay copy content wires polite live announcements on success only without double-announcing copy path', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { copyQuickLookTextContent } = await import('../src/components/quick-look-helpers');

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const overlaySrc = readFileSync(
    resolve(__dirname, '../src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  const clipboardSrc = readFileSync(
    resolve(__dirname, '../src/lib/clipboard.ts'),
    'utf8',
  );

  // copyContent passes announceMessage into useCopyFeedback(1400, ...)
  assert.match(
    overlaySrc,
    /copied:\s*copiedContent,[\s\S]*?copy:\s*copyContent,[\s\S]*?useCopyFeedback\(1400,\s*\{\s*announceMessage:\s*\(\)\s*=>\s*t\('common\.copied'\),?\s*\}\)/,
    'copyContent must pass { announceMessage: () => t("common.copied") } to useCopyFeedback(1400, ...)',
  );

  // copyPath does NOT also pass announceMessage since its click handler manually calls announce()
  assert.match(
    overlaySrc,
    /copied:\s*copiedPath,[\s\S]*?copy:\s*copyPath,[\s\S]*?useCopyFeedback\(1200\);/,
    'copyPath must keep useCopyFeedback(1200) without announceMessage to avoid double announcements',
  );

  // useCopyFeedback announces politely only after copyTextToClipboard returns true
  const okCheckIdx = clipboardSrc.indexOf('if (!ok) {');
  const announceIdx = clipboardSrc.indexOf("announce(rawMessage, { politeness: 'polite' })");
  assert.ok(okCheckIdx > 0 && announceIdx > okCheckIdx, 'useCopyFeedback must only announce after copy succeeds');

  // Verify copyQuickLookTextContent only triggers announcement on copy success, not fetch or clipboard failure
  const announcements: Array<{ message: string; politeness: 'polite' }> = [];
  const warnings: Array<string | undefined> = [];

  const simulateUseCopyFeedback = async (clipboardOk: boolean, text: string): Promise<boolean> => {
    if (!text) return false;
    if (!clipboardOk) return false;
    announcements.push({ message: 'Copied', politeness: 'polite' });
    return true;
  };

  // 1. Fetch failure -> warning, no announcement
  const fetchFailed = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: null,
    fetchText: async () => ({ ok: false, json: async () => ({ ok: false, error: 'Read failed' }) }),
    copyText: (text) => simulateUseCopyFeedback(true, text),
    onFetchFailed: (detail) => warnings.push(detail),
  });
  assert.equal(fetchFailed, false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0], 'Read failed');
  assert.deepEqual(announcements, []);

  // 2. Clipboard failure -> no announcement
  const clipFailed = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: 'hello',
    fetchText: async () => ({ ok: true, json: async () => ({ ok: true, content: 'hello' }) }),
    copyText: (text) => simulateUseCopyFeedback(false, text),
    onFetchFailed: (detail) => warnings.push(detail),
  });
  assert.equal(clipFailed, false);
  assert.deepEqual(announcements, []);

  // 3. Copy success -> single polite announcement
  const succeeded = await copyQuickLookTextContent({
    relPath: 'out/report.md',
    cachedText: 'hello',
    fetchText: async () => ({ ok: true, json: async () => ({ ok: true, content: 'hello' }) }),
    copyText: (text) => simulateUseCopyFeedback(true, text),
    onFetchFailed: (detail) => warnings.push(detail),
  });
  assert.equal(succeeded, true);
  assert.deepEqual(announcements, [{ message: 'Copied', politeness: 'polite' }]);
});

test('App.tsx stabilizes overlay/modal callbacks and SpaceQuickLookOverlay & SettingsModal memoize markdown and code parsing', async () => {
  const { readFileSync } = await import('node:fs');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { SpaceQuickLookOverlay } = await import('../src/components/SpaceQuickLookOverlay');
  const { resolveQuickLookMarkdownImageSrc } = await import('../src/components/quick-look-helpers');
  const { renderHighlightedCode, renderMarkdownDocument } = await import(
    '../src/native-apps/editor-render'
  );

  const __dirname = dirname(fileURLToPath(import.meta.url));
  const appSrc = readFileSync(resolve(__dirname, '../src/App.tsx'), 'utf8');
  const overlaySrc = readFileSync(
    resolve(__dirname, '../src/components/SpaceQuickLookOverlay.tsx'),
    'utf8',
  );
  const settingsSrc = readFileSync(
    resolve(__dirname, '../src/settings/SettingsModal.tsx'),
    'utf8',
  );

  // SpaceQuickLookOverlay preserves its React.memo boundary
  assert.equal(
    (SpaceQuickLookOverlay as unknown as { $$typeof?: symbol }).$$typeof,
    Symbol.for('react.memo'),
    'SpaceQuickLookOverlay must remain wrapped in React.memo',
  );

  // App.tsx passes stable useCallback handlers rather than inline closures
  assert.match(
    appSrc,
    /const handleQuickLookOverlayClose = useCallback\([\s\S]*?handleQuickLookClose\(\);[\s\S]*?setFocusedSystemWindow\([\s\S]*?\],\s*\);/,
    'App.tsx must memoize SpaceQuickLookOverlay onClose via useCallback',
  );
  assert.match(
    appSrc,
    /const handleQuickLookUpgradeToArtifact = useCallback\([\s\S]*?managedActions\.sendPrompt\(prompt\);[\s\S]*?\[locale,\s*managedActions\]/,
    'App.tsx must memoize SpaceQuickLookOverlay onUpgradeToArtifact via useCallback',
  );
  assert.match(
    appSrc,
    /const handleSettingsOpenChange = useCallback\([\s\S]*?focusSystemWindow\('settings'\);[\s\S]*?\[focusSystemWindow\]/,
    'App.tsx must memoize SettingsModal onOpenChange via useCallback',
  );
  assert.match(
    appSrc,
    /<SpaceQuickLookOverlay[\s\S]*?onClose=\{handleQuickLookOverlayClose\}[\s\S]*?onUpgradeToArtifact=\{handleQuickLookUpgradeToArtifact\}/,
    'SpaceQuickLookOverlay must receive memoized onClose and onUpgradeToArtifact props',
  );
  assert.match(
    appSrc,
    /<SettingsModal[\s\S]*?onOpenChange=\{handleSettingsOpenChange\}/,
    'SettingsModal must receive memoized onOpenChange prop',
  );

  // SpaceQuickLookOverlay memoizes markdown, code, and HTML fallback parsing with proper invalidation keys
  assert.match(
    overlaySrc,
    /const renderedMarkdown = useMemo\(\(\) => \{[\s\S]*?if \(activeMeta\?\.kind !== 'markdown' \|\| !docState\.text\) return null;[\s\S]*?if \(hasInlineHi0UiDeliverableFence\(docState\.text\)\) return null;[\s\S]*?renderMarkdownDocument\(docState\.text,[\s\S]*?\[activeMeta\?\.kind,\s*activeMeta\?\.rel,\s*docState\.text\]/,
    'SpaceQuickLookOverlay must memoize renderMarkdownDocument keyed on kind, rel, and text',
  );
  assert.match(
    overlaySrc,
    /const renderedCode = useMemo\(\(\) => \{[\s\S]*?if \(activeMeta\?\.kind !== 'code' \|\| !docState\.text\) return null;[\s\S]*?renderHighlightedCode\(docState\.text,\s*classifyWorkspaceFile\(activeMeta\.name\)\.language\);[\s\S]*?\[activeMeta\?\.kind,\s*activeMeta\?\.name,\s*docState\.text\]/,
    'SpaceQuickLookOverlay must memoize renderHighlightedCode keyed on kind, name, and text',
  );
  assert.match(
    overlaySrc,
    /const renderedHtmlFallback = useMemo\(\(\) => \{[\s\S]*?if \(activeMeta\?\.kind !== 'html' \|\| !htmlPreview\.fallbackText \|\| htmlPreview\.path !== activeMeta\.rel\)[\s\S]*?return null;[\s\S]*?renderHighlightedCode\(htmlPreview\.fallbackText,\s*'html'\);[\s\S]*?\[activeMeta\?\.kind,\s*activeMeta\?\.rel,\s*htmlPreview\.path,\s*htmlPreview\.fallbackText\]/,
    'SpaceQuickLookOverlay must memoize HTML fallback highlighting keyed on kind, rel, path, and fallbackText',
  );
  assert.match(
    overlaySrc,
    /<div className="hi0-md-view">\{renderedMarkdown\}<\/div>/,
    'SpaceQuickLookOverlay JSX must render memoized renderedMarkdown',
  );
  assert.match(
    overlaySrc,
    /<pre className="hi0-ql-code">\{renderedCode\}<\/pre>/,
    'SpaceQuickLookOverlay JSX must render memoized renderedCode',
  );
  assert.match(
    overlaySrc,
    /<pre className="hi0-ql-code">\{renderedHtmlFallback\}<\/pre>/,
    'SpaceQuickLookOverlay JSX must render memoized renderedHtmlFallback',
  );

  // SettingsModal memoizes thirdPartyNotices markdown parsing and skips empty string
  assert.match(
    settingsSrc,
    /const renderedThirdPartyNotices = useMemo\([\s\S]*?\(thirdPartyNotices \? renderMarkdownDocument\(thirdPartyNotices\) : null\),[\s\S]*?\[thirdPartyNotices\]/,
    'SettingsModal must memoize renderMarkdownDocument(thirdPartyNotices) keyed on thirdPartyNotices',
  );
  assert.match(
    settingsSrc,
    /\{renderedThirdPartyNotices\}/,
    'SettingsModal JSX must render memoized renderedThirdPartyNotices',
  );

  // Identical markdown in different directories resolves distinct relative image URLs via activeMeta.rel
  const sharedMd = '# Report\n\n![Chart](./chart.png)';
  const dirAHtml = renderToStaticMarkup(
    React.createElement(
      'div',
      { className: 'hi0-md-view' },
      renderMarkdownDocument(sharedMd, {
        resolveImageSrc: (rawSrc) => resolveQuickLookMarkdownImageSrc(rawSrc, 'out/q1/report.md'),
      }),
    ),
  );
  const dirBHtml = renderToStaticMarkup(
    React.createElement(
      'div',
      { className: 'hi0-md-view' },
      renderMarkdownDocument(sharedMd, {
        resolveImageSrc: (rawSrc) => resolveQuickLookMarkdownImageSrc(rawSrc, 'out/q2/report.md'),
      }),
    ),
  );
  assert.match(dirAHtml, /out%2Fq1%2Fchart\.png/);
  assert.match(dirBHtml, /out%2Fq2%2Fchart\.png/);
  assert.notEqual(dirAHtml, dirBHtml);

  // Code highlighting output preserves syntax token classes
  const codeHtml = renderToStaticMarkup(
    React.createElement(
      'pre',
      { className: 'hi0-ql-code' },
      renderHighlightedCode('export const count = 42;', 'typescript'),
    ),
  );
  assert.match(codeHtml, /hi0-tok-kw/);
  assert.match(codeHtml, /hi0-tok-num/);
});


