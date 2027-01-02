import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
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

