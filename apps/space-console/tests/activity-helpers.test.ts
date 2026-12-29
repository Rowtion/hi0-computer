import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDate, formatTime, getLocale, setLocale } from '../src/i18n';
import {
  formatClockTime,
  formatFullTimestamp,
  galleryCategoryOf,
  parseDelimitedRows,
  parseDelimitedRowsBounded,
  resolveEntryOutputs,
  selectRegisteredActivityAgents,
  type ActivityOsUserSummary,
} from '../src/native-apps/activity-helpers';
import type { LiveActivityEntry, LiveWorkspaceOutput } from '../src/types/activity';

test('formatClockTime and formatFullTimestamp format locale-specific Intl timestamps for zh-Hans and en', async () => {
  const originalLocale = getLocale();
  const now = new Date(2026, 11, 1, 21, 30, 0).getTime(); // 2026-12-01 21:30:00 local
  const sameDay = new Date(2026, 11, 1, 9, 5, 42).getTime();
  const yesterday = new Date(2026, 10, 30, 23, 14, 0).getTime();
  const earlierYear = new Date(2026, 4, 3, 14, 22, 0).getTime();
  const lastYear = new Date(2025, 11, 25, 8, 0, 0).getTime();

  try {
    await setLocale('zh-Hans', { persist: false });
    assert.equal(
      formatClockTime(sameDay, false, now),
      formatTime(sameDay, { hour: '2-digit', minute: '2-digit' }, 'zh-Hans'),
    );
    assert.equal(
      formatClockTime(sameDay, true, now),
      formatTime(sameDay, { hour: '2-digit', minute: '2-digit', second: '2-digit' }, 'zh-Hans'),
    );
    assert.equal(
      formatClockTime(yesterday, false, now),
      `昨天 ${formatTime(yesterday, { hour: '2-digit', minute: '2-digit' }, 'zh-Hans')}`,
    );
    assert.equal(
      formatClockTime(earlierYear, false, now),
      formatDate(earlierYear, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, 'zh-Hans'),
    );
    assert.equal(
      formatClockTime(lastYear, false, now),
      formatDate(lastYear, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, 'zh-Hans'),
    );
    assert.equal(
      formatFullTimestamp(sameDay),
      formatDate(
        sameDay,
        { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' },
        'zh-Hans',
      ),
    );

    await setLocale('en', { persist: false });
    assert.equal(
      formatClockTime(sameDay, false, now),
      formatTime(sameDay, { hour: '2-digit', minute: '2-digit' }, 'en'),
    );
    assert.equal(
      formatClockTime(sameDay, true, now),
      formatTime(sameDay, { hour: '2-digit', minute: '2-digit', second: '2-digit' }, 'en'),
    );
    assert.equal(
      formatClockTime(yesterday, false, now),
      `Yesterday ${formatTime(yesterday, { hour: '2-digit', minute: '2-digit' }, 'en')}`,
    );
    assert.equal(
      formatClockTime(earlierYear, false, now),
      formatDate(earlierYear, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, 'en'),
    );
    assert.equal(
      formatClockTime(lastYear, false, now),
      formatDate(lastYear, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }, 'en'),
    );
    assert.equal(
      formatFullTimestamp(sameDay),
      formatDate(
        sameDay,
        { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' },
        'en',
      ),
    );
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('galleryCategoryOf routes images, docs, data, and code accurately', () => {
  assert.equal(galleryCategoryOf('module_trait_heatmap.png'), 'image');
  assert.equal(galleryCategoryOf('ABSTRACT_REPORT.md'), 'doc');
  assert.equal(galleryCategoryOf('module_membership.csv'), 'data');
  assert.equal(galleryCategoryOf('run_wgcna.py'), 'code');
  assert.equal(galleryCategoryOf('archive.tar.gz'), 'other');
});

test('resolveEntryOutputs deduplicates savedPath and workspaceDiff and enriches from output map', () => {
  const existing: LiveWorkspaceOutput = {
    path: 'out/figures/heatmap.png',
    name: 'heatmap.png',
    area: 'out',
    size: 160_000,
    mtimeMs: 1_700_000_000_000,
    isDirectory: false,
    ownerUserId: 'cursor',
    ownerDisplayName: 'Cursor',
  };
  const outputByRel = new Map<string, LiveWorkspaceOutput>([['out/figures/heatmap.png', existing]]);
  const entry: LiveActivityEntry = {
    actionId: 'a1',
    client: 'cursor',
    userId: 'cursor',
    userDisplayName: 'Cursor',
    tier: 'T2',
    tool: 'shell_exec',
    summary: 'Generate plots',
    status: 'ok',
    startedAt: 1_700_000_000_000,
    outputTail: '',
    savedPath: '/workspace/out/figures/heatmap.png',
    workspaceDiff: [
      '+ /workspace/out/figures/heatmap.png',
      '+ out/results/report.md',
    ],
  };

  const outputs = resolveEntryOutputs(entry, outputByRel);
  assert.equal(outputs.length, 2);
  assert.equal(outputs[0].size, 160_000);
  assert.equal(outputs[1].path, 'out/results/report.md');
  assert.equal(outputs[1].name, 'report.md');
});

test('parseDelimitedRows handles quoted CSV fields and TSV rows cleanly', () => {
  const csv = 'gene,module,note\nODAM,ME6,"Wnt, ""CTNNB1"" target"\nGLUL,ME6,canonical\n';
  const csvRows = parseDelimitedRows(csv, ',');
  assert.equal(csvRows.length, 3);
  assert.deepEqual(csvRows[1], ['ODAM', 'ME6', 'Wnt, "CTNNB1" target']);

  const tsv = 'a\tb\n1\t2\n3\t4\n';
  const tsvRows = parseDelimitedRows(tsv, '\t', 2);
  assert.equal(tsvRows.length, 2);
  assert.deepEqual(tsvRows[1], ['1', '2']);
});

test('parseDelimitedRowsBounded counts all non-empty rows and reports truncation accurately', () => {
  // <= 200 non-empty rows (with blank lines interspersed) -> not truncated
  const exactLines = Array.from({ length: 200 }, (_, i) => `row_${i},${i * 10}`);
  const exactText = `${exactLines.join('\n')}\n\n   \n`;
  const exactResult = parseDelimitedRowsBounded(exactText, ',', 200);
  assert.equal(exactResult.rows.length, 200);
  assert.equal(exactResult.totalRows, 200);
  assert.equal(exactResult.truncatedRows, false);

  // > 200 non-empty rows -> parses first 200, counts all 1200 non-empty rows, marks truncatedRows
  const largeLines = Array.from({ length: 1200 }, (_, i) => `id_${i},${i}`);
  const largeText = `\n${largeLines.join('\r\n')}\r\n\r\n`;
  const largeResult = parseDelimitedRowsBounded(largeText, ',', 200);
  assert.equal(largeResult.rows.length, 200);
  assert.equal(largeResult.totalRows, 1200);
  assert.equal(largeResult.truncatedRows, true);
  assert.deepEqual(largeResult.rows[0], ['id_0', '0']);
  assert.deepEqual(largeResult.rows[199], ['id_199', '199']);

  // TSV truncation
  const tsvLines = Array.from({ length: 205 }, (_, i) => `k${i}\tv${i}`);
  const tsvResult = parseDelimitedRowsBounded(tsvLines.join('\n'), '\t', 200);
  assert.equal(tsvResult.rows.length, 200);
  assert.equal(tsvResult.totalRows, 205);
  assert.equal(tsvResult.truncatedRows, true);
  assert.deepEqual(tsvResult.rows[199], ['k199', 'v199']);

  // Empty / whitespace-only input
  const emptyResult = parseDelimitedRowsBounded('   \n\r\n  ', ',', 200);
  assert.equal(emptyResult.rows.length, 0);
  assert.equal(emptyResult.totalRows, 0);
  assert.equal(emptyResult.truncatedRows, false);
});

test('selectRegisteredActivityAgents includes only registered enabled agents and excludes ghosts or admin', () => {
  const users: ActivityOsUserSummary[] = [
    {
      id: 'admin',
      displayName: 'Hi0 Admin',
      role: 'admin',
      source: 'builtin',
      enabled: true,
      color: '#64748b',
      trustLevel: 'collaborator',
      homeDir: 'global',
      lastSeenAt: 1_700_000_000_000,
      actionCount: 2,
    },
    {
      id: 'claude-code',
      displayName: 'Claude Code',
      role: 'agent',
      source: 'mcp-host',
      enabled: true,
      color: '#f97316',
      trustLevel: 'collaborator',
      homeDir: 'users/claude-code',
      lastSeenAt: 1_700_000_010_000,
      actionCount: 5,
    },
    {
      id: 'dsh',
      displayName: 'DeepSeek Harness',
      role: 'agent',
      source: 'mcp-host',
      enabled: true,
      color: '#4d6bfe',
      trustLevel: 'sandbox',
      homeDir: 'users/dsh',
      lastSeenAt: null, // never connected / unregistered ghost
      actionCount: 0,
    },
    {
      id: 'codex',
      displayName: 'Codex',
      role: 'agent',
      source: 'manual',
      enabled: false, // disabled
      color: '#10b981',
      trustLevel: 'sandbox',
      homeDir: 'users/codex',
      lastSeenAt: 1_700_000_020_000,
      actionCount: 3,
    },
    {
      id: 'cursor',
      displayName: 'Cursor',
      role: 'agent',
      source: 'manual',
      enabled: true,
      color: '#3b82f6',
      trustLevel: 'collaborator',
      homeDir: 'users/cursor',
      lastSeenAt: null, // manually registered user
      actionCount: 0,
    },
  ];

  const entries: LiveActivityEntry[] = [
    {
      actionId: 'e1',
      client: 'cursor',
      userId: 'cursor',
      tier: 'T2',
      tool: 'shell_exec',
      summary: 'running',
      status: 'running',
      startedAt: 1_700_000_030_000,
      outputTail: '',
    },
    {
      actionId: 'e2',
      client: 'unregistered-bot',
      userId: 'unregistered-bot',
      tier: 'T0',
      tool: 'ui_observe',
      summary: 'ghost',
      status: 'ok',
      startedAt: 1_700_000_005_000,
      outputTail: '',
    },
  ];

  const agents = selectRegisteredActivityAgents(users, entries, [
    { id: 'claude-code', userId: 'claude-code', connected: true },
    { id: 'dsh', userId: 'dsh', connected: false },
    { id: 'cursor', userId: 'cursor', connected: true },
  ]);
  assert.deepEqual(
    agents.map((a) => a.id),
    ['cursor', 'claude-code'],
  );
  assert.equal(agents[0].working, true);
  assert.equal(agents[1].working, false);

  // Disconnected host client with historical lastSeenAt is hidden unless active in entries
  const afterDisconnect = selectRegisteredActivityAgents(users, [], [
    { id: 'claude-code', userId: 'claude-code', connected: false },
    { id: 'cursor', userId: 'cursor', connected: true },
  ]);
  assert.deepEqual(
    afterDisconnect.map((a) => a.id),
    ['cursor'],
  );
});
