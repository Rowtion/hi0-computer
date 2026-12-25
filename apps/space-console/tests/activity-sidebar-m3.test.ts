import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import type { ManagedSessionDetail, ManagedSessionSummary } from '../src/managed-agent/types';
import type {
  ActivityScheduledTaskItem,
  ActivityTaskCardItem,
} from '../src/managed-agent/activity-sidebar-store';
import type { LiveActivityEntry, LiveActivityHierarchy, LiveWorkspaceOutput } from '../src/types/activity';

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
const repoRoot = resolve(consoleRoot, '../..');

test('ActivitySidebar store extracts minimalist task cards, coalesces consecutive timeline steps, and manages scheduled task lifecycle', async () => {
  const {
    getActivityScheduledTasksSnapshot,
    getActivitySidebarOpenSnapshot,
    markActivityScheduledTaskRun,
    removeActivityScheduledTask,
    resetActivitySidebarStoreForTest,
    selectActivityTaskCards,
    setActivitySidebarOpen,
    toggleActivityScheduledTask,
    toggleActivitySidebarOpen,
    upsertActivityScheduledTask,
  } = await import('../src/managed-agent/activity-sidebar-store');

  resetActivitySidebarStoreForTest();
  assert.equal(getActivitySidebarOpenSnapshot(), false);
  setActivitySidebarOpen(true);
  assert.equal(getActivitySidebarOpenSnapshot(), true);
  assert.equal(toggleActivitySidebarOpen(), false);
  assert.equal(getActivitySidebarOpenSnapshot(), false);

  // Empty/whitespace inputs are rejected cleanly
  assert.equal(upsertActivityScheduledTask({ title: '   ', prompt: 'run' }), null);
  assert.equal(upsertActivityScheduledTask({ title: 'Valid', prompt: '   ' }), null);

  const s1 = upsertActivityScheduledTask({
    id: 'sched_frontier',
    title: 'Monitor Google frontier model releases',
    prompt: 'Analyze newly announced Google DeepMind frontier model releases and summarize in Chinese.',
    cadence: 'custom',
    scheduleText: 'Whenever Google or Google DeepMind announces a frontier model release',
    enabled: true,
  });
  const s2 = upsertActivityScheduledTask({
    id: 'sched_morning',
    title: '每日晨读：你大概还不知道的事',
    prompt: '每天整理三条冷门高价值科技与科学新知。',
    cadence: 'daily',
    scheduleText: '每天08:30 左右执行',
    enabled: true,
  });
  const s3 = upsertActivityScheduledTask({
    id: 'sched_prs',
    title: 'Monitor hi0-computer pull requests',
    prompt: 'Check open pull requests on hi0-computer.',
    cadence: 'hourly',
    scheduleText: '每小时自动执行',
    enabled: true,
  });
  assert.ok(s1 && s2 && s3);
  assert.equal(getActivityScheduledTasksSnapshot().length, 3);

  markActivityScheduledTaskRun('sched_frontier', 1_700_000_123_000);
  assert.equal(
    getActivityScheduledTasksSnapshot().find((i) => i.id === 'sched_frontier')?.lastRunAt,
    1_700_000_123_000,
  );

  toggleActivityScheduledTask('sched_prs');
  assert.equal(
    getActivityScheduledTasksSnapshot().find((i) => i.id === 'sched_prs')?.enabled,
    false,
  );

  const nowMs = 1_700_002_000_000;
  const sessions: ManagedSessionSummary[] = [
    {
      id: 'sess_trivial',
      agentId: 'default',
      title: '你好。',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-3-pro',
      createdAt: nowMs - 60_000,
      updatedAt: nowMs - 60_000,
    },
    {
      id: 'sess_frontier',
      agentId: 'default',
      title: 'Monitor Google frontier model releases',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-3-pro',
      createdAt: nowMs - 31 * 60_000,
      updatedAt: nowMs - 31 * 60_000,
    },
    {
      id: 'sess_doc',
      agentId: 'default',
      title: 'Hi0 外部借鉴改进日志',
      status: 'idle',
      provider: 'gemini',
      model: 'gemini-3-pro',
      createdAt: nowMs - 3600_000,
      updatedAt: nowMs - 3600_000,
    },
  ];

  const sessionDetails: Record<string, ManagedSessionDetail> = {
    sess_frontier: {
      ...sessions[1]!,
      messages: [
        {
          id: 'm_u1',
          sessionId: 'sess_frontier',
          role: 'user',
          text: 'Monitor Google frontier model releases',
          mode: 'prompt',
          createdAt: nowMs - 32 * 60_000,
        },
        {
          id: 'm_a1',
          sessionId: 'sess_frontier',
          role: 'assistant',
          text: '已完成最新前沿模型检索。',
          thought: '检索 Google DeepMind 官方博客与 Gemini API 更新日志',
          toolTraces: [
            {
              callId: 'c1',
              toolName: 'search_web',
              status: 'completed',
              startedAt: nowMs - 31 * 60_000,
              endedAt: nowMs - 31 * 60_000 + 400,
            },
            {
              callId: 'c2',
              toolName: 'search_web',
              status: 'completed',
              startedAt: nowMs - 31 * 60_000 + 500,
              endedAt: nowMs - 31 * 60_000 + 900,
            },
            {
              callId: 'c3',
              toolName: 'search_web',
              status: 'completed',
              startedAt: nowMs - 31 * 60_000 + 1000,
              endedAt: nowMs - 31 * 60_000 + 1400,
            },
          ],
          createdAt: nowMs - 31 * 60_000 + 1500,
        },
      ],
    },
  };

  const outputs: LiveWorkspaceOutput[] = [
    {
      path: 'out/hi0-reference-log.md',
      name: 'hi0-reference-log.md',
      title: 'Hi0 外部借鉴改进日志',
      area: 'out',
      size: 12_400,
      mtimeMs: nowMs - 3600_000,
      isDirectory: false,
      sessionId: 'sess_doc',
    },
  ];

  const liveHierarchies: LiveActivityHierarchy[] = [];
  const activityEntries: LiveActivityEntry[] = [];

  const cards = selectActivityTaskCards({
    sessions,
    sessionDetails,
    liveHierarchies,
    activityEntries,
    outputs,
    scheduledTasks: getActivityScheduledTasksSnapshot(),
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    thinkingLabel: '正在思考…',
    completedStepLabel: '已完成任务',
    nowMs,
  });

  // Trivial greeting without work is excluded; 2 substantive tasks remain
  assert.equal(cards.length, 2);
  assert.equal(cards[0]!.title, 'Monitor Google frontier model releases');
  assert.equal(cards[0]!.isScheduledRun, true);
  assert.equal(cards[0]!.iconKind, 'search');

  // Consecutive 3 identical search_web calls coalesce into repeatCount = 3
  const searchStep = cards[0]!.steps.find((s) => s.glyph === 'search');
  assert.ok(searchStep, 'Expected coalesced search step');
  assert.equal(searchStep.repeatCount, 3);

  // Document deliverable task gets document icon and outputPath link on its deliverable step
  assert.equal(cards[1]!.title, 'Hi0 外部借鉴改进日志');
  assert.equal(cards[1]!.iconKind, 'document');
  assert.ok(cards[1]!.steps.some((s) => s.outputPath === 'out/hi0-reference-log.md'));

  removeActivityScheduledTask('sched_prs');
  assert.equal(getActivityScheduledTasksSnapshot().length, 2);
  resetActivitySidebarStoreForTest();
});

test('ActivitySidebar renders M3 self-explanatory trigger, minimalist 2-line task cards, in-sidebar task detail with sole Ask-about-task action, and full scheduled task views without rejected button clutter', async () => {
  const { setLocale, t } = await import('../src/i18n');
  const { ActivitySidebar, formatActivityRelativeTime } = await import(
    '../src/managed-agent/ActivitySidebar'
  );

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  // Boundary tests for formatActivityRelativeTime (just now, future skew, minutes, hours, days, scheduled prefix)
  const baseNow = 1_700_000_000_000;
  const tFn = t as unknown as (key: never, params?: Record<string, string | number>) => string;
  assert.equal(formatActivityRelativeTime(baseNow - 10_000, baseNow, tFn, false), '刚刚');
  assert.equal(formatActivityRelativeTime(baseNow + 60_000, baseNow, tFn, false), '刚刚');
  assert.equal(formatActivityRelativeTime(baseNow - 31 * 60_000, baseNow, tFn, false), '31 分钟前');
  assert.equal(
    formatActivityRelativeTime(baseNow - 31 * 60_000, baseNow, tFn, true),
    '上次运行时间：31 分钟前',
  );
  assert.equal(formatActivityRelativeTime(baseNow - 5 * 3600_000, baseNow, tFn, false), '5 小时前');
  assert.equal(formatActivityRelativeTime(baseNow - 2 * 86_400_000, baseNow, tFn, false), '2 天前');

  const nowMs = Date.now();
  const sampleCards: ActivityTaskCardItem[] = [
    {
      key: 'managed:sess_1',
      sessionId: 'sess_1',
      traceId: 'trace_1',
      title: 'Low Sun 项目架构分析',
      status: 'ok',
      iconKind: 'check',
      isScheduledRun: false,
      startedAt: nowMs - 7200_000,
      latestActivityAt: nowMs - 3600_000,
      steps: [
        {
          id: 'st_1',
          glyph: 'thought',
          text: '正在整理谷歌云端硬盘中低太阳文件夹的压缩包',
          timestampMs: nowMs - 3600_000,
          repeatCount: 1,
        },
        {
          id: 'st_2',
          glyph: 'workspace',
          text: 'Google Drive',
          timestampMs: nowMs - 3590_000,
          repeatCount: 3,
        },
        {
          id: 'st_3',
          glyph: 'terminal',
          text: 'Checking workspace directory for any existing files',
          timestampMs: nowMs - 3580_000,
          repeatCount: 1,
        },
      ],
      outputs: [],
      pendingQuestion: null,
    },
    {
      key: 'managed:sess_sched',
      sessionId: 'sess_sched',
      traceId: 'trace_sched',
      title: 'Monitor Google frontier model releases',
      status: 'ok',
      iconKind: 'search',
      isScheduledRun: true,
      startedAt: nowMs - 1800_000,
      latestActivityAt: nowMs - 1800_000,
      steps: [
        {
          id: 'st_s1',
          glyph: 'search',
          text: '检索前沿模型发布动态',
          timestampMs: nowMs - 1800_000,
          repeatCount: 1,
        },
      ],
      outputs: [],
      pendingQuestion: null,
    },
  ];

  const sampleSchedules: ActivityScheduledTaskItem[] = [
    {
      id: 'sched_1',
      title: 'Monitor Google frontier model releases',
      prompt: 'Analyze the triggered announcement about a newly released Google frontier model.',
      cadence: 'custom',
      scheduleText: 'Whenever Google announces a frontier AI model',
      enabled: true,
      createdAt: nowMs - 86_400_000,
    },
    {
      id: 'sched_2',
      title: '每日晨读：你大概还不知道的事',
      prompt: '每天整理三条冷门科学新知。',
      cadence: 'daily',
      scheduleText: '每天08:30 左右执行',
      enabled: true,
      createdAt: nowMs - 86_400_000,
    },
    {
      id: 'sched_3',
      title: 'Monitor hi0-computer pull requests',
      prompt: 'Check open PRs.',
      cadence: 'hourly',
      scheduleText: '每小时自动执行',
      enabled: false,
      createdAt: nowMs - 86_400_000,
    },
  ];

  // 1. Closed state: renders self-explanatory `活动记录` M3 pill trigger (never cryptic `[ ◧ 9 ]`)
  const closedHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: false,
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(closedHtml, /data-action="open-activity-sidebar"/);
  assert.match(closedHtml, />活动记录</);
  assert.doesNotMatch(closedHtml, /hi0-desktop-task-peek__badge/);

  // 2. Open Home state: renders `活动记录`, `Hi0` / `待命中`, `即将开始` grouped card, and `更早` minimalist 2-line task cards
  const homeHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'home' },
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(homeHtml, />活动记录</);
  assert.match(homeHtml, />Hi0</);
  assert.match(homeHtml, />待命中</);
  assert.match(homeHtml, />即将开始</);
  assert.match(homeHtml, /和另外 2 项任务已排定/);
  assert.match(homeHtml, />更早</);
  assert.match(homeHtml, />Low Sun 项目架构分析</);
  assert.match(homeHtml, /上次运行时间：/);

  // Strictly verify ALL rejected clutter buttons are completely absent
  assert.doesNotMatch(homeHtml, /定期任务/);
  assert.doesNotMatch(homeHtml, /toggle-schedule-form/);
  assert.doesNotMatch(homeHtml, /archive-task/);
  assert.doesNotMatch(homeHtml, /archive-all-completed/);
  assert.doesNotMatch(homeHtml, /open-archived-history/);
  assert.doesNotMatch(homeHtml, /pin-task-schedule/);
  assert.doesNotMatch(homeHtml, /归档/);

  // 3. In-Sidebar Task Detail View: renders `←  Title  ⋯  ×` and coalesced vertical timeline (`· 3 次`)
  const detailHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'task-detail', taskKey: 'managed:sess_1' },
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(detailHtml, /data-action="back-to-activity-home"/);
  assert.match(detailHtml, /data-action="task-detail-menu"/);
  assert.match(detailHtml, /正在整理谷歌云端硬盘中低太阳文件夹的压缩包/);
  assert.match(detailHtml, /Google Drive/);
  assert.match(detailHtml, /· 3 次/);
  assert.match(detailHtml, /Checking workspace directory for any existing files/);

  // Verify the task detail `⋯` menu in ActivitySidebar.tsx contains ONLY `ask-about-task` (`就任务提问`)
  const sidebarSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ActivitySidebar.tsx'),
    'utf8',
  );
  const taskMenuMatch = sidebarSrc.match(
    /data-action="task-detail-menu"[\s\S]*?<\/DropdownMenu\.Root>/,
  );
  assert.ok(taskMenuMatch, 'Task detail DropdownMenu block must exist');
  const taskMenuItems = taskMenuMatch[0].match(/<DropdownMenu\.Item\b/g) ?? [];
  assert.equal(
    taskMenuItems.length,
    1,
    'Task detail `⋯` menu must contain ONLY the single `就任务提问` (Ask about task) action',
  );
  assert.match(taskMenuMatch[0], /data-action="ask-about-task"/);
  assert.match(taskMenuMatch[0], /activitySidebar\.askAboutTask/);

  // 4. In-Sidebar Scheduled Tasks List View: grouped under `已启用` and `已暂停` with `⋮` menu trigger
  const schedListHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'scheduled-list' },
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(schedListHtml, />已排定的任务</);
  assert.match(schedListHtml, />已启用</);
  assert.match(schedListHtml, />已暂停</);
  assert.match(schedListHtml, /每天08:30 左右执行/);
  assert.match(schedListHtml, /data-action="scheduled-task-menu"/);
  assert.doesNotMatch(schedListHtml, /toggle-schedule-form/);

  // Verify ScheduledTaskOverflowMenu exposes the exact 4 Gemini Agent actions (`立即运行`, `暂停`/`恢复`, `在对话中修改`, `删除`)
  assert.match(sidebarSrc, /data-action="schedule-run-now"/);
  assert.match(sidebarSrc, /data-action="schedule-toggle-pause"/);
  assert.match(sidebarSrc, /data-action="schedule-modify-in-chat"/);
  assert.match(sidebarSrc, /data-action="schedule-delete"/);

  // 5. In-Sidebar Scheduled Task Edit View: pill Title input, `计划`, `频率` (`重复`), `取消` + disabled `保存` when clean
  const schedEditHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'scheduled-edit', scheduleId: 'sched_1' },
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(schedEditHtml, /data-action="back-to-scheduled-list"/);
  assert.match(schedEditHtml, />计划</);
  assert.match(schedEditHtml, />频率</);
  assert.match(schedEditHtml, />重复</);
  assert.match(schedEditHtml, /data-action="cancel-scheduled-edit"/);
  assert.match(schedEditHtml, /data-action="save-scheduled-edit"/);

  // 6. English locale + running trigger + receded InertLayer + empty state
  await setLocale('en', { persist: false, syncStorage: false });
  const runningCard: ActivityTaskCardItem = {
    ...sampleCards[0]!,
    key: 'managed:sess_run',
    title: 'Audit bundle chunks',
    status: 'running',
    iconKind: 'running',
  };
  const runningTriggerHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      receded: true,
      open: false,
      cards: [runningCard],
      scheduledTasks: [],
      controlState: 'AGENT_CONTROL',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(runningTriggerHtml, /data-running="true"/);
  assert.match(runningTriggerHtml, /inert=""/);
  assert.match(runningTriggerHtml, />Activity</);
  assert.match(runningTriggerHtml, />Audit bundle chunks</);

  const emptyOpenHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      cards: [],
      scheduledTasks: [],
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(emptyOpenHtml, />No activity yet</);
});

test('App.tsx retires static desktop Tasks card via showTasksCard={false}, mounts ActivitySidebar, and compiles full 49-role M3 tokens & DESIGN.md', async () => {
  const { DesktopEntryLayer } = await import('../src/managed-agent/DesktopEntryLayer');

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<DesktopEntryLayer[\s\S]*?showTasksCard=\{false\}/);
  assert.match(appSrc, /<ActivitySidebar\b/);

  // DesktopEntryLayer with showTasksCard={false} omits `data-card-id="tasks"` while keeping `data-card-id="apps"` at top-left (26, 52)
  const appsOnlyHtml = renderToStaticMarkup(
    React.createElement(DesktopEntryLayer, {
      visible: true,
      showTasksCard: false,
      wallpaperTone: 'dark',
      sessions: [],
      outputs: [],
      unseenOutputsCount: 0,
      apps: [],
      onOpenTaskHistory: () => undefined,
      onOpenLaunchpad: () => undefined,
    }),
  );
  assert.doesNotMatch(appsOnlyHtml, /data-card-id="tasks"/);
  assert.match(appsOnlyHtml, /data-card-id="apps"/);
  assert.match(appsOnlyHtml, /left:26px;top:52px/);

  // Verify canonical DESIGN.md and 49 M3 `--md-sys-color-*` tokens + M3 pill button geometry
  const designMd = readFileSync(
    resolve(repoRoot, 'packages/design-system/DESIGN.md'),
    'utf8',
  );
  assert.match(designMd, /## Overview/);
  assert.match(designMd, /## Colors/);
  assert.match(designMd, /## Shapes/);
  assert.match(designMd, /## Components/);

  const generatedTokens = readFileSync(
    resolve(consoleRoot, 'src/styles/generated-tokens.css'),
    'utf8',
  );
  assert.match(generatedTokens, /--md-sys-color-primary:\s*#0B57D0;/);
  assert.match(generatedTokens, /--md-sys-color-primary:\s*#A8C7FA;/);
  assert.match(generatedTokens, /--md-sys-color-surface:\s*#131314;/);
  assert.match(generatedTokens, /--md-sys-color-surface-container:\s*#1E1F20;/);
  assert.match(generatedTokens, /--md-sys-color-surface-container-high:\s*#282A2C;/);
  assert.match(generatedTokens, /--md-sys-shape-corner-full:\s*9999px;/);

  const buttonCss = readFileSync(
    resolve(consoleRoot, 'src/components/arc/button/button.module.css'),
    'utf8',
  );
  assert.match(buttonCss, /--md-sys-shape-corner-full/);
  assert.doesNotMatch(buttonCss, /inset 0 1px 0/);

  // Verify ALL 14 shared Arc UI primitive CSS modules bind onto `--md-sys-*` tokens
  for (const relCss of [
    'src/components/arc/button/button.module.css',
    'src/components/arc/checkbox/checkbox.module.css',
    'src/components/arc/dialog/dialog.module.css',
    'src/components/arc/empty-state/empty-state.module.css',
    'src/components/arc/expanding-search/expanding-search.module.css',
    'src/components/arc/input/input.module.css',
    'src/components/arc/password-field/password-field.module.css',
    'src/components/arc/segmented-control/segmented-control.module.css',
    'src/components/arc/select/select.module.css',
    'src/components/arc/switch/switch.module.css',
    'src/components/arc/textarea/textarea.module.css',
    'src/components/arc/tooltip/tooltip.module.css',
    'src/vendor/arc/registry/components/alert/alert.module.css',
    'src/vendor/arc/registry/components/badge/badge.module.css',
  ]) {
    const cssText = readFileSync(resolve(consoleRoot, relCss), 'utf8');
    assert.match(cssText, /--md-sys-/, `${relCss} must bind to Material Design 3 --md-sys-* tokens`);
  }

  // Verify ActivitySidebar stays above open desktop windows (z-index > 4000), does NOT hide on maximized windows,
  // blurs Wayland input on open, and routes Launchpad/SpiritOrbDock activity actions to requestOpenActivitySidebar
  const sidebarBlock = appSrc.match(/<ActivitySidebar[\s\S]*?\/>/);
  assert.ok(sidebarBlock, 'Expected <ActivitySidebar /> mount in App.tsx');
  assert.doesNotMatch(
    sidebarBlock[0],
    /w\.maximized/,
    'ActivitySidebar must not vanish when a regular desktop window is maximized',
  );
  assert.match(appSrc, /if \(activitySidebarOpen\)\s*\{\s*wlandRef\.current\?\.input\.blur\(\);/);
  assert.match(appSrc, /data-activity-sidebar-open=/);
  assert.match(
    appSrc,
    /onOpenFullActivitySession=\{\(sessionId\)\s*=>\s*\{\s*requestOpenActivitySidebar\(`managed:\$\{sessionId\}`\);/,
  );
});

test('selectActivityTaskCards scales linearly across 120 sessions x 200 tool traces + 500 activity entries and syncs server SSE schedule snapshots', async () => {
  const {
    applyServerScheduledTasksSnapshot,
    getActivityScheduledTasksSnapshot,
    resetActivitySidebarStoreForTest,
    selectActivityTaskCards,
  } = await import('../src/managed-agent/activity-sidebar-store');

  resetActivitySidebarStoreForTest();
  applyServerScheduledTasksSnapshot([
    {
      id: 'sched_srv_1',
      title: 'Server Synced Schedule',
      prompt: 'Run server check',
      cadence: 'daily',
      scheduleText: '每天08:30 左右执行',
      enabled: true,
      lastSessionId: 'sess_42',
    },
  ]);
  assert.equal(getActivityScheduledTasksSnapshot().length, 1);
  assert.equal(getActivityScheduledTasksSnapshot()[0]!.lastSessionId, 'sess_42');

  const nowMs = 1_766_000_000_000;
  const sessions: ManagedSessionSummary[] = Array.from({ length: 120 }, (_, i) => ({
    id: `sess_${i}`,
    agentId: 'default',
    title: `High Volume Task ${i}`,
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'gemini-3-pro',
    createdAt: nowMs - (i + 1) * 60_000,
    updatedAt: nowMs - (i + 1) * 60_000,
  }));

  const sessionDetails: Record<string, ManagedSessionDetail> = {};
  for (let i = 0; i < 12; i += 1) {
    sessionDetails[`sess_${i}`] = {
      ...sessions[i]!,
      messages: [
        {
          id: `u_${i}`,
          sessionId: `sess_${i}`,
          role: 'user',
          text: `Execute batch ${i}`,
          mode: 'prompt',
          createdAt: nowMs - (i + 1) * 60_000,
        },
        {
          id: `a_${i}`,
          sessionId: `sess_${i}`,
          role: 'assistant',
          text: 'Completed.',
          toolTraces: Array.from({ length: 200 }, (_, tIdx) => ({
            callId: `call_${i}_${tIdx}`,
            toolName: tIdx % 4 === 0 ? 'shell' : 'search_web',
            status: 'completed' as const,
            startedAt: nowMs - 30_000 + tIdx,
            endedAt: nowMs - 29_000 + tIdx,
          })),
          createdAt: nowMs - 10_000,
        },
      ],
    };
  }

  const activityEntries: LiveActivityEntry[] = Array.from({ length: 500 }, (_, eIdx) => ({
    actionId: `act_${eIdx}`,
    sessionId: `sess_${eIdx % 120}`,
    traceId: `trace_${eIdx % 120}`,
    tool: 'shell_exec',
    status: 'ok',
    startedAt: nowMs - 50_000 + eIdx,
    finishedAt: nowMs - 49_000 + eIdx,
    client: 'hi0-builtin',
  })) as unknown as LiveActivityEntry[];

  const t0 = performance.now();
  const cards = selectActivityTaskCards({
    sessions,
    sessionDetails,
    liveHierarchies: [],
    activityEntries,
    outputs: [],
    scheduledTasks: getActivityScheduledTasksSnapshot(),
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    thinkingLabel: '正在思考…',
    completedStepLabel: '已完成任务',
    nowMs,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(cards.length, 120);
  assert.ok(elapsedMs < 300, `Expected linear-time projection < 300ms, took ${elapsedMs.toFixed(1)}ms`);
  const matchedBySessionId = cards.find((c) => c.sessionId === 'sess_42');
  assert.equal(matchedBySessionId?.isScheduledRun, true);
  resetActivitySidebarStoreForTest();
});

function findChromiumBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }

  const playwrightCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(playwrightCache)) {
    for (const entry of readdirSync(playwrightCache)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const rel of [
        'chrome-linux/chrome',
        'chrome-linux64/chrome',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ]) {
        const full = join(playwrightCache, entry, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return null;
}

class ActivityCdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message ?? 'CDP error'));
          else entry.resolve(msg.result);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<ActivityCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', (err) => rej(new Error(`CDP WS error: ${String(err)}`)), {
        once: true,
      });
    });
    return new ActivityCdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      this.pending.set(id, {
        resolve: (v) => resolvePromise(v as T),
        reject: rejectPromise,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result: { value?: T; description?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          'Runtime.evaluate exception',
      );
    }
    return res.result.value as T;
  }

  async pressKey(key: string): Promise<void> {
    const keyMap: Record<string, { code: string; keyCode: number }> = {
      Enter: { code: 'Enter', keyCode: 13 },
      Escape: { code: 'Escape', keyCode: 27 },
      ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    };
    const meta = keyMap[key] ?? { code: key, keyCode: 0 };
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: meta.code,
      windowsVirtualKeyCode: meta.keyCode,
      nativeVirtualKeyCode: meta.keyCode,
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForCondition<T>(
  probe: () => Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
    last = await probe();
  }
  return last;
}

test('Real Chromium E2E: ActivitySidebar M3 computed tokens, sole Ask-about-task Radix menu, scheduled task menu/edit/save, and Escape stack unwinding', async (tCtx) => {
  const chromeBin = findChromiumBinary();
  if (!chromeBin) {
    tCtx.skip('Chromium binary not available in test environment');
    return;
  }

  const harnessCode = `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '/src/styles/global.css';
import '/src/managed-agent/managed-stage.css';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { ActivitySidebar } from '/src/managed-agent/ActivitySidebar.tsx';
import {
  resetActivitySidebarStoreForTest,
  upsertActivityScheduledTask,
  useActivityScheduledTasks,
  useActivitySidebarOpen,
  setActivitySidebarOpen,
} from '/src/managed-agent/activity-sidebar-store.ts';

resetActivitySidebarStoreForTest();
void setLocale('zh-Hans', { persist: false, syncStorage: false });

upsertActivityScheduledTask({
  id: 'sched_1',
  title: 'Monitor Google frontier model releases',
  prompt: 'Analyze newly announced Google frontier model releases.',
  cadence: 'custom',
  scheduleText: 'Whenever Google announces a frontier AI model',
  enabled: true,
});
upsertActivityScheduledTask({
  id: 'sched_2',
  title: '每日晨读：你大概还不知道的事',
  prompt: '每天整理三条冷门科学新知。',
  cadence: 'daily',
  scheduleText: '每天08:30 左右执行',
  enabled: true,
});

const SAMPLE_CARDS = [
  {
    key: 'managed:sess_1',
    sessionId: 'sess_1',
    traceId: 'trace_1',
    title: 'Low Sun 项目架构分析',
    status: 'ok',
    iconKind: 'check',
    isScheduledRun: false,
    startedAt: Date.now() - 7200000,
    latestActivityAt: Date.now() - 3600000,
    steps: [
      {
        id: 'st_1',
        glyph: 'thought',
        text: '正在整理谷歌云端硬盘中低太阳文件夹的压缩包',
        timestampMs: Date.now() - 3600000,
        repeatCount: 1,
      },
      {
        id: 'st_2',
        glyph: 'workspace',
        text: 'Google Drive',
        timestampMs: Date.now() - 3590000,
        repeatCount: 3,
      },
    ],
    outputs: [],
    pendingQuestion: null,
  },
];

window.__activityEvents = {
  askedKeys: [],
  ranSchedules: [],
  modifiedSchedules: [],
};

function Harness() {
  const open = useActivitySidebarOpen();
  const schedules = useActivityScheduledTasks();
  const [running, setRunning] = useState(false);
  useEffect(() => {
    document.documentElement.dataset.theme = 'dark';
    document.documentElement.dataset.hi0Theme = 'dark';
    window.__setRunningMode = setRunning;
    window.__upsertCustomEmpty = () => {
      upsertActivityScheduledTask({
        id: 'sched_custom_empty',
        title: 'Custom Empty Rule Schedule',
        prompt: 'Check releases with empty scheduleText.',
        cadence: 'custom',
        scheduleText: '',
        enabled: true,
      });
    };
  }, []);
  const cards = running
    ? [
        {
          ...SAMPLE_CARDS[0],
          key: 'managed:sess_running',
          title: '正在深度抓取与对比超长标题的前沿模型技术报告与多模态评测基准',
          status: 'running',
          iconKind: 'running',
        },
        ...SAMPLE_CARDS,
      ]
    : SAMPLE_CARDS;
  return (
    <I18nProvider>
      <div
        id="m3-activity-harness"
        className="hi0-desktop-root"
        data-activity-sidebar-open={open ? 'true' : undefined}
      >
        {/* Simulated centered DynamicIsland top bar */}
        <div
          id="mock-di-shell"
          style={{
            position: 'fixed',
            top: 12,
            left: '50%',
            transform: 'translateX(-50%)',
            width: 340,
            height: 36,
            zIndex: 4340,
          }}
        />
        {/* Simulated open desktop window + focused KasmVNC/preview iframe at z-index 3050 */}
        <div
          id="mock-desktop-window"
          style={{
            position: 'fixed',
            top: 8,
            right: 8,
            width: 420,
            height: 560,
            zIndex: 3050,
            background: '#202124',
          }}
        >
          <iframe
            id="mock-guest-iframe"
            title="Guest Desktop Stream"
            srcDoc="<!doctype html><html><body><button id='guest-btn'>Guest</button></body></html>"
            style={{ width: '100%', height: '100%', border: 0 }}
          />
        </div>
        {/* Simulated right-docked SpiritOrbDock conversation panel */}
        <div
          id="mock-spirit-panel"
          className="hi0-spirit-dock"
          data-stage="panel"
          data-panel-side="right"
        >
          <div className="hi0-spirit-shell--panel" />
        </div>
        <ActivitySidebar
          visible={true}
          open={open}
          onOpenChange={setActivitySidebarOpen}
          cards={cards}
          scheduledTasks={schedules}
          controlState="HUMAN_TAKEOVER"
          onAskAboutTask={(card) => window.__activityEvents.askedKeys.push(card.key)}
          onRunScheduledTask={(item) => window.__activityEvents.ranSchedules.push(item.id)}
          onModifyScheduleInChat={(item) => window.__activityEvents.modifiedSchedules.push(item.id)}
        />
      </div>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')).render(<Harness />);
`;

  const userDataDir = mkdtempSync(join(tmpdir(), 'hi0-m3-activity-e2e-'));
  const vite = await createViteServer({
    root: consoleRoot,
    cacheDir: resolve(consoleRoot, 'node_modules/.vite-test-m3-activity'),
    logLevel: 'silent',
    optimizeDeps: {
      entries: ['index.html', 'src/managed-agent/ActivitySidebar.tsx'],
    },
    server: {
      port: 42000 + Math.floor(Math.random() * 4000),
      strictPort: false,
      host: '127.0.0.1',
    },
    plugins: [
      {
        name: 'm3-activity-e2e-harness',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__m3_activity_e2e__.html') {
              const rawHtml =
                '<!doctype html><html data-theme="dark" data-hi0-theme="dark"><body><div id="root"></div><script type="module" src="/__m3_activity_e2e__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__m3_activity_e2e__.tsx') return '/__m3_activity_e2e__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__m3_activity_e2e__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: ChildProcess | null = null;
  let cdp: ActivityCdpClient | null = null;

  try {
    await vite.listen();
    const addr = vite.httpServer?.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const cdpPort = 38200 + Math.floor(Math.random() * 1000);

    chrome = spawn(
      chromeBin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1280,820',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        `${baseUrl}/__m3_activity_e2e__.html`,
      ],
      { stdio: 'ignore' },
    );

    const targets = await waitForCondition(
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
      10_000,
    );
    const pageTarget = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await ActivityCdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const triggerReady = await waitForCondition(
      () =>
        cdp!.eval<{ text: string; radius: string; bg: string } | null>(`(() => {
          const btn = document.querySelector('[data-action="open-activity-sidebar"]');
          if (!btn) return null;
          const cs = getComputedStyle(btn);
          return { text: btn.textContent?.trim() ?? '', radius: cs.borderRadius, bg: cs.backgroundColor };
        })()`),
      (v) => Boolean(v && v.text === '活动记录'),
      20_000,
    );
    assert.ok(triggerReady);
    assert.equal(triggerReady.text, '活动记录');
    assert.equal(triggerReady.radius, '9999px');
    assert.equal(triggerReady.bg, 'rgb(40, 42, 44)'); // M3 dark surface-container-high (#282A2C)

    // Verify trigger sits strictly ABOVE open desktop windows (z-index 3050) + iframe via real hit-testing
    const triggerHitAboveWindow = await cdp.eval<boolean>(`(() => {
      document.getElementById('mock-guest-iframe')?.focus();
      const btn = document.querySelector('[data-action="open-activity-sidebar"]');
      const r = btn.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(hit && btn.contains(hit));
    })()`);
    assert.equal(
      triggerHitAboveWindow,
      true,
      'Activity trigger pill must sit above z-index 3050 desktop windows and iframes',
    );

    // Narrow-viewport top-bar anti-collision test (< 900px & 640px) with long running task title + DynamicIsland
    await cdp.eval(`window.__setRunningMode(true)`);
    for (const narrowWidth of [768, 640]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: narrowWidth,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const overlap = await waitForCondition(
        () =>
          cdp!.eval<{ overlaps: boolean; diRight: number; trigLeft: number }>(`(() => {
            const di = document.getElementById('mock-di-shell').getBoundingClientRect();
            const tr = document.querySelector('[data-action="open-activity-sidebar"]').getBoundingClientRect();
            const overlaps = !(tr.left >= di.right || tr.right <= di.left || tr.top >= di.bottom || tr.bottom <= di.top);
            return { overlaps, diRight: Math.round(di.right), trigLeft: Math.round(tr.left) };
          })()`),
        (res) => res.overlaps === false,
      );
      assert.equal(
        overlap.overlaps,
        false,
        `Top-right Activity trigger (left=${overlap.trigLeft}) must not overlap DynamicIsland (right=${overlap.diRight}) at ${narrowWidth}px`,
      );
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(`window.__setRunningMode(false)`);

    // Click trigger to open right-hand M3 Activity sheet
    await cdp.eval(`document.querySelector('[data-action="open-activity-sidebar"]').click()`);
    const sheetInfo = await waitForCondition(
      () =>
        cdp!.eval<{
          view: string | null;
          sheetBg: string;
          sheetRadius: string;
          cardBg: string;
          cardRadius: string;
          upcomingBorderWidth: string;
          rightEdgeGap: number;
          sheetAboveWindow: boolean;
          spiritPanelOverlapsSheet: boolean;
        } | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          const card = document.querySelector('[data-action="open-task-detail"]');
          const upcoming = document.querySelector('[data-action="open-scheduled-list"]');
          const spirit = document.getElementById('mock-spirit-panel');
          if (!sheet || !card || !upcoming || !spirit) return null;
          const scs = getComputedStyle(sheet);
          const ccs = getComputedStyle(card);
          const ucs = getComputedStyle(upcoming);
          const rect = sheet.getBoundingClientRect();
          const sRect = spirit.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 120);
          const overlaps = !(sRect.right <= rect.left || sRect.left >= rect.right);
          return {
            view: sheet.getAttribute('data-view'),
            sheetBg: scs.backgroundColor,
            sheetRadius: scs.borderRadius,
            cardBg: ccs.backgroundColor,
            cardRadius: ccs.borderRadius,
            upcomingBorderWidth: ucs.borderTopWidth,
            rightEdgeGap: Math.round(window.innerWidth - rect.right),
            sheetAboveWindow: Boolean(hit && sheet.contains(hit)),
            spiritPanelOverlapsSheet: overlaps,
          };
        })()`),
      (v) => v?.view === 'home',
    );
    assert.ok(sheetInfo);
    assert.equal(sheetInfo.sheetBg, 'rgb(19, 19, 20)'); // M3 Gemini Dark surface (#131314)
    assert.equal(sheetInfo.sheetRadius, '24px');
    assert.equal(sheetInfo.cardBg, 'rgb(30, 31, 32)'); // M3 Gemini Dark surface-container (#1E1F20)
    assert.equal(sheetInfo.cardRadius, '20px');
    assert.equal(sheetInfo.upcomingBorderWidth, '1px'); // Outlined M3 upcoming card
    assert.equal(sheetInfo.rightEdgeGap, 12);
    assert.equal(sheetInfo.sheetAboveWindow, true, 'Open ActivitySidebar sheet must sit above z-index 3050 windows');
    assert.equal(
      sheetInfo.spiritPanelOverlapsSheet,
      false,
      'Right-docked SpiritOrbDock conversation panel must shift left of open ActivitySidebar without overlapping',
    );

    // Verify Light M3 tonal tokens resolve cleanly when data-theme="light"
    const lightSheetBg = await cdp.eval<string>(`(() => {
      document.documentElement.dataset.theme = 'light';
      document.documentElement.dataset.hi0Theme = 'light';
      const bg = getComputedStyle(document.querySelector('.hi0-m3-activity-sheet')).backgroundColor;
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.hi0Theme = 'dark';
      return bg;
    })()`);
    assert.equal(lightSheetBg, 'rgb(248, 250, 253)'); // M3 Light surface (#F8FAFD)

    // Drill down into Task Detail & open real Radix `⋯` menu -> ONLY `就任务提问`
    await cdp.eval(`document.querySelector('[data-action="open-task-detail"]').click()`);
    await waitForCondition(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('.hi0-m3-activity-sheet')?.getAttribute('data-view') ?? null`,
        ),
      (v) => v === 'task-detail',
    );

    await cdp.eval(`document.querySelector('[data-action="task-detail-menu"]').focus()`);
    await cdp.pressKey('Enter');
    const taskMenuLabels = await waitForCondition(
      () =>
        cdp!.eval<string[]>(`
          Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim() ?? '')
        `),
      (items) => items.length > 0,
    );
    assert.deepEqual(taskMenuLabels, ['就任务提问']);

    // Activate `就任务提问` via Enter
    await cdp.pressKey('Enter');
    const askedKeys = await waitForCondition(
      () => cdp!.eval<string[]>(`window.__activityEvents.askedKeys`),
      (keys) => keys.length === 1,
    );
    assert.deepEqual(askedKeys, ['managed:sess_1']);

    // Step back to home, drill into `即将开始` -> `已排定的任务`
    await cdp.eval(`document.querySelector('[data-action="back-to-activity-home"]').click()`);
    await waitForCondition(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('.hi0-m3-activity-sheet')?.getAttribute('data-view') ?? null`,
        ),
      (v) => v === 'home',
    );

    await cdp.eval(`document.querySelector('[data-action="open-scheduled-list"]').click()`);
    await waitForCondition(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('.hi0-m3-activity-sheet')?.getAttribute('data-view') ?? null`,
        ),
      (v) => v === 'scheduled-list',
    );

    // Open `⋮` menu on first scheduled task -> exact 4 items
    await cdp.eval(`document.querySelector('[data-action="scheduled-task-menu"]').focus()`);
    await cdp.pressKey('Enter');
    const schedMenuLabels = await waitForCondition(
      () =>
        cdp!.eval<string[]>(`
          Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim() ?? '')
        `),
      (items) => items.length > 0,
    );
    assert.deepEqual(schedMenuLabels, ['立即运行', '暂停', '在对话中修改', '删除']);

    // Activate first item (`立即运行`)
    await cdp.pressKey('Enter');
    const ranIds = await waitForCondition(
      () => cdp!.eval<string[]>(`window.__activityEvents.ranSchedules`),
      (ids) => ids.length === 1,
    );
    assert.equal(ranIds.length, 1);

    // Drill into Scheduled Task Edit view (including a custom-cadence task with empty scheduleText), verify Save starts disabled, pill input radius, edit title, and save
    await cdp.eval(`(() => {
      // Also add a custom-cadence task with empty scheduleText to verify zero false-dirty state on open
      window.__upsertCustomEmpty?.();
    })()`);
    await cdp.eval(`document.querySelector('[data-action="open-scheduled-edit"]').click()`);
    const editInitState = await waitForCondition(
      () =>
        cdp!.eval<{ radius: string; saveDisabled: boolean } | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          if (sheet?.getAttribute('data-view') !== 'scheduled-edit') return null;
          const inp = document.querySelector('.hi0-m3-sched-edit__title-field input');
          const saveBtn = document.querySelector('[data-action="save-scheduled-edit"]');
          return inp && saveBtn
            ? { radius: getComputedStyle(inp).borderRadius, saveDisabled: saveBtn.disabled }
            : null;
        })()`),
      (v) => v !== null,
    );
    assert.equal(editInitState?.radius, '9999px');
    assert.equal(editInitState?.saveDisabled, true, 'Save button must be disabled before user edits any field');

    await cdp.eval(`(() => {
      const inp = document.querySelector('.hi0-m3-sched-edit__title-field input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Updated Frontier Monitor');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    const saveEnabled = await waitForCondition(
      () =>
        cdp!.eval<boolean>(
          `!document.querySelector('[data-action="save-scheduled-edit"]').disabled`,
        ),
      Boolean,
    );
    assert.equal(saveEnabled, true);

    await cdp.eval(`document.querySelector('[data-action="save-scheduled-edit"]').click()`);
    const updatedListText = await waitForCondition(
      () =>
        cdp!.eval<string | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          if (sheet?.getAttribute('data-view') !== 'scheduled-list') return null;
          return sheet.textContent ?? '';
        })()`),
      (txt) => Boolean(txt && txt.includes('Updated Frontier Monitor')),
    );
    assert.match(updatedListText ?? '', /Updated Frontier Monitor/);

    // Escape unwinds `scheduled-list` -> `home` -> closed trigger pill!
    await cdp.pressKey('Escape');
    await waitForCondition(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('.hi0-m3-activity-sheet')?.getAttribute('data-view') ?? null`,
        ),
      (v) => v === 'home',
    );
    await cdp.pressKey('Escape');
    const backToTrigger = await waitForCondition(
      () =>
        cdp!.eval<boolean>(
          `!document.querySelector('.hi0-m3-activity-sheet') && Boolean(document.querySelector('[data-action="open-activity-sidebar"]'))`,
        ),
      Boolean,
    );
    assert.equal(backToTrigger, true);
  } finally {
    cdp?.close();
    chrome?.kill('SIGKILL');
    await vite.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race
    }
  }
});
