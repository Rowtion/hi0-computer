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

