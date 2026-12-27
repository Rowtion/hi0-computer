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
import type {
  LiveActivityEntry,
  LiveActivityHierarchy,
  LiveWorkspaceOutput,
} from '../src/types/activity';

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

test('ActivitySidebar store projects 4-tier Dynamic Island hierarchies & entries, coalesces consecutive phases, and manages scheduled task lifecycle', async () => {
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

  // Trivial greeting without work is excluded; 2 substantive tasks remain (pure status icons on headers)
  assert.equal(cards.length, 2);
  assert.equal(cards[0]!.title, 'Monitor Google frontier model releases');
  assert.equal(cards[0]!.isScheduledRun, true);
  assert.equal(cards[0]!.iconKind, 'check');

  // Consecutive 3 identical search_web calls coalesce into a single L3 search phase with stepCount = 3 and 3 L4 entries
  const searchPhase = cards[0]!.hierarchy.phases.find((p) => p.kind === 'search');
  assert.ok(searchPhase, 'Expected coalesced L3 search phase');
  assert.equal(searchPhase.stepCount, 3);
  assert.equal(cards[0]!.entries.filter((e) => e.phaseId === searchPhase.id).length, 3);

  // Completed task with deliverables uses pure status 'check' icon on card header while deliverables keep content icons inside
  assert.equal(cards[1]!.title, 'Hi0 外部借鉴改进日志');
  assert.equal(cards[1]!.iconKind, 'check');
  assert.ok(
    cards[1]!.entries.some((e) => e.workspaceDiff?.includes('out/hi0-reference-log.md')),
  );

  removeActivityScheduledTask('sched_prs');
  assert.equal(getActivityScheduledTasksSnapshot().length, 2);
  resetActivitySidebarStoreForTest();
});

test('ActivitySidebar renders left dark-locked Hark sidebar without Gemini hero star, reuses canonical ActivityTimeline in task detail, and preserves pared-down actions', async () => {
  const { setLocale, t } = await import('../src/i18n');
  const { ActivitySidebar, formatActivityRelativeTime } = await import(
    '../src/managed-agent/ActivitySidebar'
  );

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  // Boundary tests for formatActivityRelativeTime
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
  const sampleHierarchy: LiveActivityHierarchy = {
    userId: 'hi0-builtin',
    userDisplayName: 'Hi0',
    client: 'hi0-builtin',
    sessionId: 'sess_1',
    traceId: 'trace_1',
    traceTitle: 'Low Sun 项目架构分析',
    traceSource: 'declared',
    turnId: 'turn_1',
    turnIndex: 1,
    turnTitle: 'Low Sun 项目架构分析',
    turnStartedAt: nowMs - 3600_000,
    turnElapsedMs: 14_200,
    turnStatus: 'ok',
    phases: [
      {
        id: 'ph_1',
        index: 0,
        kind: 'read',
        title: '读取工作区目录与架构文件',
        groupKey: 'read_file',
        source: 'declared',
        status: 'ok',
        startedAt: nowMs - 3600_000,
        finishedAt: nowMs - 3595_000,
        elapsedMs: 5_000,
        stepCount: 3,
        stepSeqs: [1, 2, 3],
        targets: ['src/architecture.md'],
        outputs: [],
        userId: 'hi0-builtin',
        client: 'hi0-builtin',
      },
      {
        id: 'ph_2',
        index: 1,
        kind: 'run',
        title: '执行测试套件验证架构完整性',
        groupKey: 'shell',
        source: 'declared',
        status: 'ok',
        startedAt: nowMs - 3595_000,
        finishedAt: nowMs - 3585_800,
        elapsedMs: 9_200,
        stepCount: 1,
        stepSeqs: [4],
        targets: [],
        outputs: ['out/low-sun-report.md'],
        userId: 'hi0-builtin',
        client: 'hi0-builtin',
      },
    ],
    activePhaseId: 'ph_2',
    stepCount: 4,
  };

  const sampleEntries: LiveActivityEntry[] = [
    {
      actionId: 'act_1',
      client: 'hi0-builtin',
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0',
      sessionId: 'sess_1',
      traceId: 'trace_1',
      traceTitle: 'Low Sun 项目架构分析',
      turnId: 'turn_1',
      turnTitle: 'Low Sun 项目架构分析',
      traceSource: 'declared',
      phaseId: 'ph_2',
      phaseKind: 'run',
      phaseTitle: '执行测试套件验证架构完整性',
      phaseStepCount: 1,
      phaseElapsedMs: 9_200,
      tier: 'T3',
      tool: 'shell_exec',
      summary: 'pnpm test',
      command: 'pnpm test',
      outputTail: 'PASS',
      workspaceDiff: ['out/low-sun-report.md'],
      status: 'ok',
      startedAt: nowMs - 3595_000,
      finishedAt: nowMs - 3585_800,
      elapsedMs: 9_200,
    },
  ];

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
      hierarchy: sampleHierarchy,
      entries: sampleEntries,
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
      hierarchy: {
        ...sampleHierarchy,
        sessionId: 'sess_sched',
        traceId: 'trace_sched',
        traceTitle: 'Monitor Google frontier model releases',
        turnTitle: 'Monitor Google frontier model releases',
      },
      entries: [],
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

  // 1. Closed state: fixed circular top-left dark-locked Hark toggle button (zero clock/time text)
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
  assert.match(closedHtml, /data-open="false"/);
  assert.match(closedHtml, /data-hi0-scope="dark-obsidian"/);
  assert.match(closedHtml, /data-hi0-theme="dark"/);
  assert.match(closedHtml, /data-side="left"/);
  assert.match(closedHtml, /aria-label="活动记录"/);
  assert.doesNotMatch(closedHtml, /hi0-desktop-task-peek__badge/);
  assert.doesNotMatch(closedHtml, /\b\d{1,2}:\d{2}\b/, 'Toggle button must never render a clock/time');

  // 2. Open Home state: fixed highlighted toggle button + transparent floating dark card stream WITHOUT Gemini 4-point star Hero header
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
  assert.match(homeHtml, /data-action="close-activity-sidebar"/);
  assert.match(homeHtml, /data-open="true"/);
  assert.match(homeHtml, /data-hi0-scope="dark-obsidian"/);
  assert.match(homeHtml, /data-hi0-theme="dark"/);
  assert.match(homeHtml, /data-side="left"/);
  assert.match(homeHtml, /hi0-hark-card-stream/);
  assert.match(homeHtml, />即将开始</);
  assert.match(homeHtml, /和另外 2 项任务已排定/);
  assert.match(homeHtml, />Low Sun 项目架构分析</);
  assert.match(homeHtml, /上次运行时间：/);

  // Strictly verify Gemini 4-point star Hero header and ALL rejected clutter buttons are completely absent
  assert.doesNotMatch(homeHtml, /hi0-m3-activity-hero/);
  assert.doesNotMatch(homeHtml, />待命中</);
  assert.doesNotMatch(homeHtml, /定期任务/);
  assert.doesNotMatch(homeHtml, /toggle-schedule-form/);
  assert.doesNotMatch(homeHtml, /archive-task/);
  assert.doesNotMatch(homeHtml, /archive-all-completed/);
  assert.doesNotMatch(homeHtml, /open-archived-history/);
  assert.doesNotMatch(homeHtml, /pin-task-schedule/);
  assert.doesNotMatch(homeHtml, /归档/);

  // 3. In-Place Expanded Task Card: directly reuses chromeless Dynamic Island `ActivityTimeline` (`data-embedded="true"`) with zero box-in-box, zero avatar cursor ring, and zero username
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
  assert.match(detailHtml, /data-expanded="true"/);
  assert.match(detailHtml, /data-action="task-detail-menu"/);
  assert.match(detailHtml, /class="hi0-hier"[^>]*data-embedded="true"/);
  assert.match(detailHtml, /读取工作区目录与架构文件/);
  assert.match(detailHtml, /执行测试套件验证架构完整性/);
  assert.doesNotMatch(detailHtml, /hi0-hier__subbar/, 'Redundant phase/step telemetry subbar must be omitted in embedded card');
  assert.doesNotMatch(detailHtml, /hi0-hier__segments/, 'Redundant blue segment bar must be omitted in embedded card');
  assert.doesNotMatch(detailHtml, /hi0-hier__avatar-ring/, 'Blue avatar cursor dot must be omitted');
  assert.doesNotMatch(detailHtml, /hi0-hier__agent-name/, 'Username must be omitted');
  assert.doesNotMatch(detailHtml, /hi0-hier__hero-title/, 'Duplicate inner title must be omitted');
  // Sibling cards remain visible right alongside the in-place expanded card!
  assert.match(detailHtml, />即将开始</);
  assert.match(detailHtml, />Monitor Google frontier model releases</);

  // Verify the task detail `⋯` menu in ActivitySidebar.tsx contains ONLY `ask-about-task` (`就任务提问`)
  const sidebarSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ActivitySidebar.tsx'),
    'utf8',
  );
  assert.doesNotMatch(sidebarSrc, /hi0-m3-activity-hero/);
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

  assert.match(sidebarSrc, /data-action="schedule-run-now"/);
  assert.match(sidebarSrc, /data-action="schedule-toggle-pause"/);
  assert.match(sidebarSrc, /data-action="schedule-modify-in-chat"/);
  assert.match(sidebarSrc, /data-action="schedule-delete"/);

  // 5a. In-Sidebar Scheduled Task Edit View (`custom` cadence): fixed & read-only `自定义` (zero dropdown chevron/combobox, static rule text, zero end-date card)
  const schedEditCustomHtml = renderToStaticMarkup(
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
  assert.match(schedEditCustomHtml, /data-action="back-to-scheduled-list"/);
  assert.match(schedEditCustomHtml, />计划</);
  assert.match(schedEditCustomHtml, />频率</);
  assert.match(schedEditCustomHtml, />重复</);
  assert.match(schedEditCustomHtml, /data-fixed-custom="true"/);
  assert.match(schedEditCustomHtml, /data-field="repeat-custom-static">自定义</);
  assert.match(
    schedEditCustomHtml,
    /data-field="custom-rule-static">Whenever Google announces a frontier AI model</,
  );
  assert.doesNotMatch(schedEditCustomHtml, /role="combobox"/);
  assert.doesNotMatch(schedEditCustomHtml, /data-section="end-date-card"/);
  assert.match(schedEditCustomHtml, /data-action="cancel-scheduled-edit"/);
  assert.match(schedEditCustomHtml, /data-action="save-scheduled-edit"/);

  // 5b. In-Sidebar Scheduled Task Edit View (`daily` cadence): Gemini 2-card layout (`重复 每天` + `时间 8:30 AM` + standalone `结束日期 永不` card, without `自定义` in `重复` options)
  const schedEditDailyHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'scheduled-edit', scheduleId: 'sched_2' },
      cards: sampleCards,
      scheduledTasks: sampleSchedules,
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
    }),
  );
  assert.match(schedEditDailyHtml, /data-cadence="daily"/);
  assert.match(schedEditDailyHtml, />时间</);
  assert.match(schedEditDailyHtml, />8:30 AM</);
  assert.match(schedEditDailyHtml, /data-section="end-date-card"/);
  assert.match(schedEditDailyHtml, />结束日期</);
  assert.match(schedEditDailyHtml, />永不</);
  assert.doesNotMatch(schedEditDailyHtml, /data-fixed-custom="true"/);
  assert.doesNotMatch(schedEditDailyHtml, />自定义</);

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
  assert.match(runningTriggerHtml, /aria-label="[^"]*Audit bundle chunks[^"]*"/);
  assert.doesNotMatch(
    runningTriggerHtml,
    /\b\d{1,2}:\d{2}\b/,
    'Running toggle button must stay strictly circular icon-only without any clock/time',
  );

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

test('App.tsx retires static desktop Tasks card, shifts default Apps card to top-right away from left Hark sidebar, and compiles locked dark-obsidian M3 tokens & DESIGN.md', async () => {
  const { DesktopEntryLayer } = await import('../src/managed-agent/DesktopEntryLayer');

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /<DesktopEntryLayer[\s\S]*?visible=\{false\}[\s\S]*?showTasksCard=\{false\}/);
  assert.match(appSrc, /id:\s*'launch-chromium'/);
  assert.match(appSrc, /id:\s*'launch-terminal'/);
  assert.match(appSrc, /<ActivitySidebar\b/);

  // DesktopEntryLayer with showTasksCard={false} omits `data-card-id="tasks"` and defaults `apps` to top-right (958, 52 on 1280x820) so the left Hark sidebar region stays clear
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
  assert.match(appsOnlyHtml, /left:958px;top:52px/);

  // Verify canonical DESIGN.md and 49 M3 `--md-sys-color-*` tokens + locked dark-obsidian `.arc-ui` cascade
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
  assert.match(
    generatedTokens,
    /:root\[data-theme="light"\] \[data-hi0-scope="dark-obsidian"\]\.arc-ui/,
  );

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

  const sidebarBlock = appSrc.match(/<ActivitySidebar[\s\S]*?\/>/);
  assert.ok(sidebarBlock, 'Expected <ActivitySidebar /> mount in App.tsx');
  assert.doesNotMatch(
    sidebarBlock[0],
    /w\.maximized/,
    'ActivitySidebar must not vanish when a regular desktop window is maximized',
  );
  assert.match(appSrc, /if \(activitySidebarOpen\)\s*\{\s*wlandRef\.current\?\.input\.blur\(\);/);
  assert.match(appSrc, /data-activity-sidebar-open=/);
  assert.match(appSrc, /<Hi0ShellRail\b/);
  assert.match(
    appSrc,
    /onOpenFullActivitySession=\{\(sessionId\)\s*=>\s*\{[\s\S]*?setCompanionDrawerOpen\(true\);/,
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
  assert.ok(elapsedMs < 350, `Expected linear-time projection < 350ms, took ${elapsedMs.toFixed(1)}ms`);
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

test('Real Chromium E2E: Left Hark dark-locked ActivitySidebar (zero pure-white in Light mode), ActivityTimeline drill-down, sole Ask-about-task menu, scheduled task lifecycle, and Escape unwinding', async (tCtx) => {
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

const NOW = Date.now();
const SAMPLE_CARDS = [
  {
    key: 'managed:sess_1',
    sessionId: 'sess_1',
    traceId: 'trace_1',
    title: 'Low Sun 项目架构分析',
    status: 'ok',
    iconKind: 'check',
    isScheduledRun: false,
    startedAt: NOW - 7200000,
    latestActivityAt: NOW - 3600000,
    hierarchy: {
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0',
      client: 'hi0-builtin',
      sessionId: 'sess_1',
      traceId: 'trace_1',
      traceTitle: 'Low Sun 项目架构分析',
      traceSource: 'declared',
      turnId: 'turn_1',
      turnIndex: 1,
      turnTitle: 'Low Sun 项目架构分析',
      turnStartedAt: NOW - 3600000,
      turnElapsedMs: 12400,
      turnStatus: 'ok',
      phases: [
        {
          id: 'ph_1',
          index: 0,
          kind: 'search',
          title: '检索 Google Drive 低太阳目录',
          groupKey: 'search',
          source: 'declared',
          status: 'ok',
          startedAt: NOW - 3600000,
          finishedAt: NOW - 3592000,
          elapsedMs: 8000,
          stepCount: 3,
          stepSeqs: [1, 2, 3],
          targets: [],
          outputs: [],
          userId: 'hi0-builtin',
          client: 'hi0-builtin',
        },
        {
          id: 'ph_2',
          index: 1,
          kind: 'run',
          title: '校验架构测试并输出分析报告',
          groupKey: 'shell',
          source: 'declared',
          status: 'ok',
          startedAt: NOW - 3592000,
          finishedAt: NOW - 3587600,
          elapsedMs: 4400,
          stepCount: 1,
          stepSeqs: [4],
          targets: ['out/low-sun-report.md'],
          outputs: ['out/low-sun-report.md'],
          userId: 'hi0-builtin',
          client: 'hi0-builtin',
        },
      ],
      activePhaseId: 'ph_2',
      stepCount: 4,
    },
    entries: [
      {
        actionId: 'act_run_1',
        client: 'hi0-builtin',
        userId: 'hi0-builtin',
        userDisplayName: 'Hi0',
        sessionId: 'sess_1',
        traceId: 'trace_1',
        traceTitle: 'Low Sun 项目架构分析',
        turnId: 'turn_1',
        turnTitle: 'Low Sun 项目架构分析',
        traceSource: 'declared',
        phaseId: 'ph_2',
        phaseKind: 'run',
        phaseTitle: '校验架构测试并输出分析报告',
        phaseStepCount: 1,
        phaseElapsedMs: 4400,
        tier: 'T3',
        tool: 'shell_exec',
        summary: 'pnpm test && generate report',
        command: 'pnpm test',
        outputTail: 'PASS',
        workspaceDiff: ['out/low-sun-report.md'],
        status: 'ok',
        startedAt: NOW - 3592000,
        finishedAt: NOW - 3587600,
        elapsedMs: 4400,
      },
    ],
    outputs: [
      {
        path: 'out/low-sun-report.md',
        name: 'low-sun-report.md',
        title: 'Low Sun 架构分析报告',
        area: 'out',
        size: 8192,
        mtimeMs: NOW - 3587600,
        isDirectory: false,
        sessionId: 'sess_1',
      },
    ],
    pendingQuestion: null,
  },
];

window.__activityEvents = {
  askedKeys: [],
  ranSchedules: [],
  modifiedSchedules: [],
  openedOutputs: [],
};

function Harness() {
  const open = useActivitySidebarOpen();
  const schedules = useActivityScheduledTasks();
  const [running, setRunning] = useState(false);
  useEffect(() => {
    document.documentElement.dataset.theme = 'light';
    document.documentElement.dataset.hi0Theme = 'light';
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
        {/* Simulated open desktop window + focused KasmVNC/preview iframe at z-index 3050 on the left */}
        <div
          id="mock-desktop-window"
          style={{
            position: 'fixed',
            top: 8,
            left: 8,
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
        {/* Simulated left-docked SpiritOrbDock conversation panel */}
        <div
          id="mock-spirit-panel-left"
          className="hi0-spirit-dock"
          data-stage="panel"
          data-panel-side="left"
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
          onOpenOutputItem={(relPath) => window.__activityEvents.openedOutputs.push(relPath)}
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
                '<!doctype html><html data-theme="light" data-hi0-theme="light"><body><div id="root"></div><script type="module" src="/__m3_activity_e2e__.tsx"></script></body></html>';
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

    // Note: Document starts in LIGHT theme (`data-theme="light"`), yet Hark circular toggle MUST stay dark-locked (`rgb(40, 42, 44)`), 38x38, and carry ZERO text/time!
    const triggerReady = await waitForCondition(
      () =>
        cdp!.eval<{
          text: string;
          aria: string | null;
          radius: string;
          bg: string;
          left: number;
          top: number;
          width: number;
          height: number;
        } | null>(`(() => {
          const btn = document.querySelector('[data-action="open-activity-sidebar"]');
          if (!btn) return null;
          const cs = getComputedStyle(btn);
          const rect = btn.getBoundingClientRect();
          return {
            text: btn.textContent?.trim() ?? '',
            aria: btn.getAttribute('aria-label'),
            radius: cs.borderRadius,
            bg: cs.backgroundColor,
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })()`),
      (v) => Boolean(v && v.aria === '活动记录'),
      20_000,
    );
    assert.ok(triggerReady);
    assert.equal(triggerReady.text, '', 'Fixed circular toggle button must contain zero text or clock');
    assert.equal(triggerReady.radius, '9999px');
    assert.equal(triggerReady.left, 16, 'Toggle button must anchor on top-left (16px)');
    assert.equal(triggerReady.top, 16, 'Toggle button must anchor on top-left (16px)');
    assert.equal(triggerReady.width, 38);
    assert.equal(triggerReady.height, 38);
    assert.equal(
      triggerReady.bg,
      'rgb(40, 42, 44)',
      'Toggle button must remain dark-locked (#282A2C) even when OS/page theme is light',
    );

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
      'Top-left Activity toggle button must sit above z-index 3050 desktop windows and iframes',
    );

    // Narrow-viewport top-bar anti-collision test (< 900px & 640px) between top-left toggle and centered DynamicIsland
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
          cdp!.eval<{ overlaps: boolean; diLeft: number; trigRight: number }>(`(() => {
            const di = document.getElementById('mock-di-shell').getBoundingClientRect();
            const tr = document.querySelector('[data-action="open-activity-sidebar"]').getBoundingClientRect();
            const overlaps = !(tr.left >= di.right || tr.right <= di.left || tr.top >= di.bottom || tr.bottom <= di.top);
            return { overlaps, diLeft: Math.round(di.left), trigRight: Math.round(tr.right) };
          })()`),
        (res) => res.overlaps === false,
      );
      assert.equal(
        overlap.overlaps,
        false,
        `Top-left Activity toggle (right=${overlap.trigRight}) must not overlap DynamicIsland (left=${overlap.diLeft}) at ${narrowWidth}px`,
      );
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(`window.__setRunningMode(false)`);

    // Click fixed toggle button -> highlights in place AND unfolds transparent floating dark cards directly below!
    await cdp.eval(`document.querySelector('[data-action="open-activity-sidebar"]').click()`);
    const sheetInfo = await waitForCondition(
      () =>
        cdp!.eval<{
          view: string | null;
          docTheme: string | undefined;
          toggleLeft: number;
          toggleTop: number;
          toggleWidth: number;
          toggleHeight: number;
          toggleBg: string;
          toggleColor: string;
          sheetBg: string;
          cardBg: string;
          cardRadius: string;
          upcomingBg: string;
          sheetLeft: number;
          sheetTop: number;
          sheetWidth: number;
          hasHeroStar: boolean;
          cardAboveWindow: boolean;
          leftSpiritPanelOverlapsSheet: boolean;
        } | null>(`(() => {
          const toggle = document.querySelector('[data-action="close-activity-sidebar"]');
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          const card = document.querySelector('.hi0-m3-task-card--expandable');
          const upcoming = document.querySelector('[data-action="open-scheduled-list"]');
          const spiritLeft = document.getElementById('mock-spirit-panel-left');
          if (!toggle || !sheet || !card || !upcoming || !spiritLeft) return null;
          const tcs = getComputedStyle(toggle);
          const scs = getComputedStyle(sheet);
          const ccs = getComputedStyle(card);
          const ucs = getComputedStyle(upcoming);
          const tRect = toggle.getBoundingClientRect();
          const rect = sheet.getBoundingClientRect();
          const cRect = card.getBoundingClientRect();
          const sRect = spiritLeft.getBoundingClientRect();
          const hit = document.elementFromPoint(cRect.left + cRect.width / 2, cRect.top + cRect.height / 2);
          const overlaps = !(sRect.right <= rect.left || sRect.left >= rect.right);
          return {
            view: sheet.getAttribute('data-view'),
            docTheme: document.documentElement.dataset.theme,
            toggleLeft: Math.round(tRect.left),
            toggleTop: Math.round(tRect.top),
            toggleWidth: Math.round(tRect.width),
            toggleHeight: Math.round(tRect.height),
            toggleBg: tcs.backgroundColor,
            toggleColor: tcs.color,
            sheetBg: scs.backgroundColor,
            cardBg: ccs.backgroundColor,
            cardRadius: ccs.borderRadius,
            upcomingBg: ucs.backgroundColor,
            sheetLeft: Math.round(rect.left),
            sheetTop: Math.round(rect.top),
            sheetWidth: Math.round(rect.width),
            hasHeroStar: Boolean(document.querySelector('.hi0-m3-activity-hero')),
            cardAboveWindow: Boolean(hit && card.contains(hit)),
            leftSpiritPanelOverlapsSheet: overlaps,
          };
        })()`),
      (v) =>
        v?.view === 'home' &&
        v.leftSpiritPanelOverlapsSheet === false &&
        v.toggleBg === 'rgb(51, 53, 55)',
    );
    assert.ok(sheetInfo);
    assert.equal(sheetInfo.docTheme, 'light');
    assert.equal(sheetInfo.toggleLeft, 16, 'Fixed toggle must stay in exact same X position when open');
    assert.equal(sheetInfo.toggleTop, 16, 'Fixed toggle must stay in exact same Y position when open');
    assert.equal(sheetInfo.toggleWidth, 38);
    assert.equal(sheetInfo.toggleHeight, 38);
    assert.equal(
      sheetInfo.toggleBg,
      'rgb(51, 53, 55)',
      'Open toggle button must use refined dark-obsidian elevated surface (#333537)',
    );
    assert.equal(
      sheetInfo.toggleColor,
      'rgb(227, 227, 227)',
      'Open toggle button icon must contrast cleanly on dark surface (#E3E3E3)',
    );
    assert.equal(
      sheetInfo.sheetBg,
      'rgba(0, 0, 0, 0)',
      'Hark card stream container background MUST be transparent (zero opaque sidebar wall)',
    );
    assert.equal(
      sheetInfo.cardBg,
      'rgb(19, 19, 20)',
      'Floating task cards MUST stay dark-locked (#131314) even in Light mode',
    );
    assert.equal(
      sheetInfo.upcomingBg,
      'rgb(30, 31, 32)',
      'Floating upcoming scheduled card MUST stay dark-locked (#1E1F20) even in Light mode',
    );
    assert.equal(sheetInfo.cardRadius, '24px');
    assert.equal(sheetInfo.sheetLeft, 16, 'Floating card stream aligns vertically under the fixed toggle (left=16)');
    assert.equal(sheetInfo.sheetTop, 66, 'Floating card stream starts directly below the 38px fixed toggle (16 + 38 + 12)');
    assert.equal(sheetInfo.sheetWidth, 360);
    assert.equal(sheetInfo.hasHeroStar, false, 'Gemini 4-point star Hero header must be deleted');
    assert.equal(sheetInfo.cardAboveWindow, true, 'Floating task cards must sit above z-index 3050 windows');
    assert.equal(
      sheetInfo.leftSpiritPanelOverlapsSheet,
      false,
      'Left-docked SpiritOrbDock conversation panel must shift right of open left card stream without overlapping',
    );

    // Click task card -> expands IN-PLACE inside `[data-view="home"]` with deliverables pinned at top and collapsible trace below
    await cdp.eval(`document.querySelector('[data-action="open-task-detail"]').click()`);
    const topDeliverablesReady = await waitForCondition(
      () =>
        cdp!.eval<{ hasDeliverables: boolean; hasTraceToggle: boolean; traceOpen: string | null; traceText: string } | null>(`(() => {
          const card = document.querySelector('.hi0-m3-task-card--expandable[data-expanded="true"]');
          if (!card) return null;
          const deliv = card.querySelector('.hi0-m3-deliverables');
          const toggle = card.querySelector('[data-action="toggle-card-trace"]');
          if (!deliv || !toggle) return null;
          return {
            hasDeliverables: true,
            hasTraceToggle: true,
            traceOpen: toggle.getAttribute('data-open'),
            traceText: toggle.textContent?.trim() ?? '',
          };
        })()`),
      (v) => Boolean(v?.hasDeliverables && v?.hasTraceToggle && v?.traceOpen === 'false'),
    );
    assert.ok(topDeliverablesReady, 'Completed card with outputs must pin deliverables at top and collapse trace by default');
    assert.doesNotMatch(topDeliverablesReady.traceText, /\{count\}|\d/, 'Trace toggle label must omit engineering step counts');
    assert.match(topDeliverablesReady.traceText, /查看过程|Process/, 'Trace toggle label must show concise process label');
    await cdp.eval(`document.querySelector('[data-action="toggle-card-trace"]').click()`);
    const detailStreamInfo = await waitForCondition(
      () =>
        cdp!.eval<{
          view: string | null;
          expanded: string | null;
          upcomingStillVisible: boolean;
          streamBg: string;
          streamBorderWidth: string;
          hasAvatarRing: boolean;
          hasAgentName: boolean;
          hasDuplicateTitle: boolean;
          hasSubbar: boolean;
          hasSegments: boolean;
          phaseCount: number;
        } | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          const card = document.querySelector('.hi0-m3-task-card--expandable[data-expanded="true"]');
          const stream = card?.querySelector('.hi0-m3-detail-stream');
          const phases = card?.querySelectorAll('.hi0-hier__phase-btn');
          if (!sheet || !card || !stream || !phases || phases.length === 0) return null;
          const scs = getComputedStyle(stream);
          return {
            view: sheet.getAttribute('data-view'),
            expanded: card.getAttribute('data-expanded'),
            upcomingStillVisible: Boolean(sheet.querySelector('[data-action="open-scheduled-list"]')),
            streamBg: scs.backgroundColor,
            streamBorderWidth: scs.borderTopWidth,
            hasAvatarRing: Boolean(card.querySelector('.hi0-hier__avatar-ring')),
            hasAgentName: Boolean(card.querySelector('.hi0-hier__agent-name')),
            hasDuplicateTitle: Boolean(card.querySelector('.hi0-hier__hero-title')),
            hasSubbar: Boolean(card.querySelector('.hi0-hier__subbar')),
            hasSegments: Boolean(card.querySelector('.hi0-hier__segments')),
            phaseCount: phases.length,
          };
        })()`),
      (v) => v !== null,
    );
    assert.ok(detailStreamInfo);
    assert.equal(detailStreamInfo.view, 'home', 'Task card must expand in-place inside home card stream');
    assert.equal(detailStreamInfo.expanded, 'true');
    assert.equal(detailStreamInfo.upcomingStillVisible, true, 'Sibling cards must remain visible during in-place expansion');
    assert.equal(detailStreamInfo.streamBg, 'rgba(0, 0, 0, 0)', 'Zero inner box-in-box background');
    assert.equal(detailStreamInfo.streamBorderWidth, '0px', 'Zero inner box-in-box border');
    assert.equal(detailStreamInfo.hasAvatarRing, false, 'Blue avatar cursor dot must be removed');
    assert.equal(detailStreamInfo.hasAgentName, false, 'Username must be removed');
    assert.equal(detailStreamInfo.hasDuplicateTitle, false, 'Duplicate inner title must be removed');
    assert.equal(detailStreamInfo.hasSubbar, false, 'Redundant embedded telemetry subbar must be removed');
    assert.equal(detailStreamInfo.hasSegments, false, 'Redundant embedded blue segment bar must be removed');
    assert.equal(detailStreamInfo.phaseCount, 2);

    // Expand 2nd phase in ActivityTimeline -> reveals L4 subway track rail with `$ pnpm test` & deliverable chip `low-sun-report.md`
    await cdp.eval(`document.querySelectorAll('.hi0-hier__phase-btn')[1].click()`);
    const expandedL4 = await waitForCondition(
      () =>
        cdp!.eval<{ cmd: string; fileLabel: string } | null>(`(() => {
          const cmd = document.querySelector('.hi0-hier__l4-cmd code');
          const fileBtn = document.querySelector('.hi0-hier__l4-file');
          if (!cmd || !fileBtn) return null;
          return {
            cmd: cmd.textContent?.trim() ?? '',
            fileLabel: fileBtn.textContent?.trim() ?? '',
          };
        })()`),
      (v) => v !== null,
    );
    assert.equal(expandedL4?.cmd, 'pnpm test');
    assert.equal(expandedL4?.fileLabel, 'low-sun-report.md');

    await cdp.eval(`document.querySelector('.hi0-hier__l4-file').click()`);
    const openedOutputs = await waitForCondition(
      () => cdp!.eval<string[]>(`window.__activityEvents.openedOutputs`),
      (arr) => arr.length === 1,
    );
    assert.deepEqual(openedOutputs, ['out/low-sun-report.md']);

    // Open real Radix `⋯` menu on the expanded card -> ONLY `就任务提问` AND dark-locked menu surface (`rgb(40, 42, 44)`)
    await cdp.eval(`document.querySelector('[data-action="task-detail-menu"]').focus()`);
    await cdp.pressKey('Enter');
    const taskMenuInfo = await waitForCondition(
      () =>
        cdp!.eval<{ labels: string[]; menuBg: string } | null>(`(() => {
          const menu = document.querySelector('.hi0-m3-menu');
          const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
          if (!menu || items.length === 0) return null;
          return {
            labels: items.map((el) => el.textContent?.trim() ?? ''),
            menuBg: getComputedStyle(menu).backgroundColor,
          };
        })()`),
      (v) => v !== null,
    );
    assert.deepEqual(taskMenuInfo?.labels, ['就任务提问']);
    assert.equal(
      taskMenuInfo?.menuBg,
      'rgb(40, 42, 44)',
      'Portaled Radix menu must stay dark-locked (#282A2C) even when documentElement is in Light mode',
    );

    // Activate `就任务提问` via Enter
    await cdp.pressKey('Enter');
    const askedKeys = await waitForCondition(
      () => cdp!.eval<string[]>(`window.__activityEvents.askedKeys`),
      (keys) => keys.length === 1,
    );
    assert.deepEqual(askedKeys, ['managed:sess_1']);

    // Click card header again -> folds card back in-place (`data-expanded="false"`), then drill into `即将开始` -> `已排定的任务`
    await cdp.eval(`document.querySelector('[data-action="open-task-detail"]').click()`);
    await waitForCondition(
      () =>
        cdp!.eval<boolean>(
          `!document.querySelector('.hi0-m3-task-card--expandable[data-expanded="true"]')`,
        ),
      Boolean,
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

    // 1) Drill into Fixed `自定义` Scheduled Task Edit view (`sched_1`): verify `自定义` is strictly static & read-only (zero combobox, zero rule textarea, zero end-date card), while Title edit still saves cleanly
    await cdp.eval(
      `document.querySelector('[data-scheduled-id="sched_1"] [data-action="open-scheduled-edit"]').click()`,
    );
    const customEditState = await waitForCondition(
      () =>
        cdp!.eval<{
          radius: string;
          saveDisabled: boolean;
          nativeSelectCount: number;
          comboboxCount: number;
          textareaCount: number;
          textareaResize: string;
          fixedCustomAttr: string | null;
          staticRepeatText: string;
          staticRuleText: string;
          hasEndDateCard: boolean;
        } | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          if (sheet?.getAttribute('data-view') !== 'scheduled-edit') return null;
          const inp = sheet.querySelector('.hi0-m3-sched-edit__title-field input');
          const saveBtn = sheet.querySelector('[data-action="save-scheduled-edit"]');
          const ta = sheet.querySelector('.hi0-m3-sched-edit__plan-field textarea');
          const freqCard = sheet.querySelector('.hi0-m3-sched-edit__freq-card');
          return inp && saveBtn && ta && freqCard
            ? {
                radius: getComputedStyle(inp).borderRadius,
                saveDisabled: saveBtn.disabled,
                nativeSelectCount: sheet.querySelectorAll('select:not([aria-hidden="true"])').length,
                comboboxCount: sheet.querySelectorAll('[role="combobox"]').length,
                textareaCount: sheet.querySelectorAll('textarea').length,
                textareaResize: getComputedStyle(ta).resize,
                fixedCustomAttr: freqCard.getAttribute('data-fixed-custom'),
                staticRepeatText: sheet.querySelector('[data-field="repeat-custom-static"]')?.textContent?.trim() ?? '',
                staticRuleText: sheet.querySelector('[data-field="custom-rule-static"]')?.textContent?.trim() ?? '',
                hasEndDateCard: Boolean(sheet.querySelector('[data-section="end-date-card"]')),
              }
            : null;
        })()`),
      (v) => v !== null,
    );
    assert.equal(customEditState?.radius, '9999px');
    assert.equal(customEditState?.saveDisabled, true, 'Save button must be disabled before user edits any field');
    assert.equal(customEditState?.nativeSelectCount, 0);
    assert.equal(customEditState?.comboboxCount, 0, 'Fixed custom schedule must NOT render any editable frequency combobox');
    assert.equal(customEditState?.textareaCount, 1, 'Fixed custom schedule must render ONLY the Plan textarea (zero editable rule textarea)');
    assert.equal(customEditState?.textareaResize, 'none');
    assert.equal(customEditState?.fixedCustomAttr, 'true');
    assert.equal(customEditState?.staticRepeatText, '自定义');
    assert.equal(customEditState?.staticRuleText, 'Whenever Google announces a frontier AI model');
    assert.equal(customEditState?.hasEndDateCard, false);

    await cdp.eval(`(() => {
      const inp = document.querySelector('.hi0-m3-sched-edit__title-field input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(inp, 'Updated Frontier Monitor');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    const customSaveEnabled = await waitForCondition(
      () =>
        cdp!.eval<boolean>(
          `!document.querySelector('[data-action="save-scheduled-edit"]').disabled`,
        ),
      Boolean,
    );
    assert.equal(customSaveEnabled, true);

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

    // 2) Drill into Gemini Time-Based Scheduled Task Edit view (`sched_2` `daily`): verify borderless inline triggers, 6 Gemini cadences (no `自定义`), multi-select `运行日`, standalone `结束日期` card omitted on `仅一次`, and saving structured schedule
    await cdp.eval(
      `document.querySelector('[data-scheduled-id="sched_2"] [data-action="open-scheduled-edit"]').click()`,
    );
    const dailyInitState = await waitForCondition(
      () =>
        cdp!.eval<{
          cadence: string | null;
          saveDisabled: boolean;
          triggerBorderWidth: string;
          triggerBg: string;
          hasEndDateCard: boolean;
          endDateText: string;
        } | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          if (sheet?.getAttribute('data-view') !== 'scheduled-edit') return null;
          const card = sheet.querySelector('.hi0-m3-sched-edit__freq-card');
          const repeatBtn = sheet.querySelector('[data-field="repeat"] [role="combobox"]');
          const saveBtn = sheet.querySelector('[data-action="save-scheduled-edit"]');
          const endBtn = sheet.querySelector('[data-field="end-date"]');
          if (!card || !repeatBtn || !saveBtn || !endBtn) return null;
          const rcs = getComputedStyle(repeatBtn);
          return {
            cadence: card.getAttribute('data-cadence'),
            saveDisabled: saveBtn.disabled,
            triggerBorderWidth: rcs.borderTopWidth,
            triggerBg: rcs.backgroundColor,
            hasEndDateCard: Boolean(sheet.querySelector('[data-section="end-date-card"]')),
            endDateText: endBtn.textContent?.trim() ?? '',
          };
        })()`),
      (v) => v !== null,
    );
    assert.equal(dailyInitState?.cadence, 'daily');
    assert.equal(dailyInitState?.saveDisabled, true);
    assert.equal(dailyInitState?.triggerBorderWidth, '0px', 'Gemini inline trigger must be borderless');
    assert.equal(dailyInitState?.triggerBg, 'rgba(0, 0, 0, 0)', 'Gemini inline trigger must be transparent at rest');
    assert.equal(dailyInitState?.hasEndDateCard, true);
    assert.equal(dailyInitState?.endDateText, '永不');

    // Open `重复` custom Select popover in Light mode -> verify dark-locked M3 popover surface (#282A2C) and exact 6 Gemini options (NO `自定义`!)
    await cdp.eval(`document.querySelector('[data-field="repeat"] [role="combobox"]').focus()`);
    await cdp.pressKey('Enter');
    const selectPopoverInfo = await waitForCondition(
      () =>
        cdp!.eval<{ bg: string; radius: string; labels: string[] } | null>(`(() => {
          const lb = document.querySelector('[role="listbox"]');
          const opts = Array.from(document.querySelectorAll('[role="option"]'));
          if (!lb || opts.length === 0) return null;
          const cs = getComputedStyle(lb);
          return {
            bg: cs.backgroundColor,
            radius: cs.borderRadius,
            labels: opts.map((o) => o.textContent?.trim() ?? ''),
          };
        })()`),
      (v) => v !== null,
    );
    assert.equal(
      selectPopoverInfo?.bg,
      'rgb(40, 42, 44)',
      'Portaled Radix Select popover must stay dark-locked (#282A2C) even when page is in Light mode',
    );
    assert.equal(selectPopoverInfo?.radius, '20px');
    assert.deepEqual(selectPopoverInfo?.labels, ['仅一次', '每小时', '每天', '每周', '每月', '每年']);

    // Switch to `仅一次` -> verify `日期` + `时间` rows appear and `结束日期` card disappears!
    await cdp.eval(
      `Array.from(document.querySelectorAll('[role="option"]')).find((o) => o.textContent?.trim() === '仅一次')?.click()`,
    );
    const onceState = await waitForCondition(
      () =>
        cdp!.eval<{ cadence: string | null; hasRunDate: boolean; hasEndDateCard: boolean } | null>(`(() => {
          const card = document.querySelector('.hi0-m3-sched-edit__freq-card');
          if (card?.getAttribute('data-cadence') !== 'once') return null;
          return {
            cadence: card.getAttribute('data-cadence'),
            hasRunDate: Boolean(document.querySelector('[data-field="run-date"]')),
            hasEndDateCard: Boolean(document.querySelector('[data-section="end-date-card"]')),
          };
        })()`),
      (v) => v !== null,
    );
    assert.equal(onceState?.hasRunDate, true);
    assert.equal(onceState?.hasEndDateCard, false, '`仅一次` must omit the `结束日期` card');

    // Switch to `每周` -> toggle Friday off & Tuesday on in multi-select `运行日` menu -> save!
    await cdp.eval(`document.querySelector('[data-field="repeat"] [role="combobox"]').focus()`);
    await cdp.pressKey('Enter');
    await waitForCondition(
      () => cdp!.eval<boolean>(`Boolean(document.querySelector('[role="listbox"]'))`),
      Boolean,
    );
    await cdp.eval(
      `Array.from(document.querySelectorAll('[role="option"]')).find((o) => o.textContent?.trim() === '每周')?.click()`,
    );
    const weeklyDaysText = await waitForCondition(
      () =>
        cdp!.eval<string | null>(
          `document.querySelector('[data-field="days-of-week"]')?.textContent?.trim() ?? null`,
        ),
      (v) => v !== null,
    );
    assert.equal(weeklyDaysText, '周一, 周三, 周五');

    await cdp.eval(`document.querySelector('[data-field="save-scheduled-edit"], [data-action="save-scheduled-edit"]').click()`);
    const savedWeeklyListText = await waitForCondition(
      () =>
        cdp!.eval<string | null>(`(() => {
          const sheet = document.querySelector('.hi0-m3-activity-sheet');
          if (sheet?.getAttribute('data-view') !== 'scheduled-list') return null;
          return sheet.textContent ?? '';
        })()`),
      (txt) => Boolean(txt && txt.includes('每周 周一, 周三, 周五 8:30 AM')),
    );
    assert.match(savedWeeklyListText ?? '', /每周 周一, 周三, 周五 8:30 AM/);

    // Escape unwinds `scheduled-list` -> `home` -> collapsed top-left trigger pill!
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

test('DesktopWindowsCard & foreground wallpaper blur: dark-obsidian M3 parked card, disambiguated a11y controls, and zero spatial minimize button', async () => {
  const { setLocale } = await import('../src/i18n');
  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const { DesktopWindowsCard } = await import('../src/components/DesktopWindowsCard');

  const emptyHtml = renderToStaticMarkup(
    React.createElement(DesktopWindowsCard, {
      visible: true,
      items: [],
      onRestoreItem: () => {},
      onCloseItem: () => {},
    }),
  );
  assert.equal(emptyHtml, '');

  const singleHtml = renderToStaticMarkup(
    React.createElement(DesktopWindowsCard, {
      visible: true,
      items: [
        {
          id: 'wayland:c1',
          kind: 'wayland',
          waylandKey: 'c1',
          appId: 'foot',
          title: '终端',
        },
      ],
      onRestoreItem: () => {},
      onCloseItem: () => {},
    }),
  );
  assert.match(singleHtml, /<aside[^>]*class="hi0-desktop-windows-card"/);
  assert.match(singleHtml, /<h2[^>]*>运行中的窗口<\/h2>/);
  assert.match(singleHtml, /<ul[^>]*role="list"/);
  assert.match(singleHtml, /hi0-desktop-windows-card__virtual-win/);
  assert.match(singleHtml, /aria-label="恢复窗口 终端"/);
  assert.match(singleHtml, /aria-label="关闭 终端"/);

  const multiHtml = renderToStaticMarkup(
    React.createElement(DesktopWindowsCard, {
      visible: true,
      items: [
        {
          id: 'wayland:c1',
          kind: 'wayland',
          waylandKey: 'c1',
          appId: 'foot',
          title: '终端',
          snapshotUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
        },
        {
          id: 'tab:t1',
          kind: 'browser-tab',
          tabId: 't1',
          appId: 'chromium',
          title: '新标签页',
          subtitle: 'Chromium',
          isNewTab: true,
        },
      ],
      onRestoreItem: () => {},
      onCloseItem: () => {},
    }),
  );
  assert.match(multiHtml, /data-stacked="true"/);
  assert.match(multiHtml, /data-depth="0"/);
  assert.match(multiHtml, /data-depth="1"/);
  assert.match(multiHtml, /--hi0-stack-rot:/);
  assert.match(multiHtml, /hi0-desktop-windows-card__snapshot/);
  assert.match(multiHtml, /hi0-browser-newtab__form/);
  assert.match(multiHtml, /hi0-browser-newtab__submit/);
  assert.match(multiHtml, /aria-label="恢复窗口 新标签页"/);
  assert.match(multiHtml, /aria-label="关闭 新标签页"/);

  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  assert.match(
    consoleCss,
    /\.hi0-desktop-root\[data-windows-foreground='true'\]\s+\.hi0-wallpaper\s*\{[^}]*blur\(/s,
    'Foreground windows must trigger optical depth-of-field blur on the desktop wallpaper',
  );

  const cardCss = readFileSync(
    resolve(consoleRoot, 'src/components/desktop-windows-card.css'),
    'utf8',
  );
  assert.doesNotMatch(cardCss, /backdrop-filter\s*:\s*[^;]*blur\s*\(/i);
  assert.doesNotMatch(cardCss, /#[0-9a-fA-F]{3,8}\b/);
});

test('ActivitySidebar merges multi-turn historical phases chronologically so earlier browser steps remain visible alongside final write_file turn', async () => {
  const { selectActivityTaskCards } = await import('../src/managed-agent/activity-sidebar-store');
  const { ActivityTimeline } = await import('../src/agent-island/ActivityTimeline');
  const now = Date.now();

  const cards = selectActivityTaskCards({
    sessions: [
      {
        id: 'sess_hn',
        agentId: 'default',
        title: '打开 HN 并保存 hn-top3.md',
        status: 'idle',
        provider: 'gemini',
        model: 'gemini-3-pro',
        createdAt: now - 20_000,
        updatedAt: now - 1_000,
      },
    ],
    sessionDetails: {},
    streamingBySession: {},
    heartbeatsBySession: {},
    liveHierarchies: [
      {
        userId: 'admin',
        userDisplayName: 'Hi0 Admin',
        client: 'hi0-builtin',
        sessionId: 'sess_hn',
        traceId: 'tr_hn',
        traceTitle: '打开 HN 并保存 hn-top3.md',
        traceSource: 'declared',
        turnId: 'turn_2',
        turnIndex: 2,
        turnTitle: 'write_file hn-top3.md',
        turnStartedAt: now - 1_500,
        turnElapsedMs: 5,
        turnStatus: 'ok',
        phases: [
          {
            id: 'ph_write',
            index: 0,
            kind: 'edit',
            title: 'Wrote hn-top3.md',
            groupKey: 'edit',
            source: 'coalesced',
            status: 'ok',
            startedAt: now - 1_500,
            finishedAt: now - 1_495,
            elapsedMs: 5,
            stepCount: 1,
            stepSeqs: [2],
            targets: ['hn-top3.md'],
            outputs: [],
            userId: 'admin',
            client: 'hi0-builtin',
          },
        ],
        activePhaseId: 'ph_write',
        stepCount: 1,
      },
    ],
    activityEntries: [
      {
        actionId: 'act_nav',
        client: 'hi0-builtin',
        userId: 'admin',
        sessionId: 'sess_hn',
        traceId: 'tr_hn',
        turnId: 'turn_1',
        turnTitle: '打开浏览器访问 Hacker News',
        tier: 'T1',
        tool: 'app_launch',
        summary: 'Open chromium',
        status: 'ok',
        outputTail: '',
        startedAt: now - 18_000,
        finishedAt: now - 15_000,
        elapsedMs: 3_000,
        phaseId: 'ph_browse',
        phaseKind: 'browse',
        phaseTitle: '打开浏览器访问 Hacker News',
        phaseElapsedMs: 3_000,
      },
      {
        actionId: 'mact_write',
        client: 'hi0-builtin',
        userId: 'admin',
        sessionId: 'sess_hn',
        traceId: 'tr_hn',
        turnId: 'turn_2',
        turnTitle: 'write_file hn-top3.md',
        tier: 'T1',
        tool: 'workspace_files',
        summary: 'write_file hn-top3.md',
        status: 'ok',
        outputTail: '',
        startedAt: now - 1_500,
        finishedAt: now - 1_495,
        elapsedMs: 5,
        phaseId: 'ph_write',
        phaseKind: 'edit',
        phaseTitle: 'Wrote hn-top3.md',
        phaseElapsedMs: 5,
      },
    ],
    outputs: [],
    scheduledTasks: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  assert.equal(cards.length, 1);
  assert.deepEqual(
    cards[0]!.hierarchy.phases.map((p) => p.title),
    ['打开浏览器访问 Hacker News', 'Wrote hn-top3.md'],
  );

  const timelineHtml = renderToStaticMarkup(
    React.createElement(ActivityTimeline, {
      variant: 'compact',
      embedded: true,
      hierarchy: cards[0]!.hierarchy,
      entries: cards[0]!.entries,
      onOpenOutput: () => undefined,
    }),
  );
  assert.match(timelineHtml, /打开浏览器访问 Hacker News/);
  assert.match(timelineHtml, /写入 hn-top3\.md/);
  assert.ok(
    cards[0]!.outputs.some((o) => o.path === 'hn-top3.md'),
    'write_file step should register clickable QuickLook output sibling',
  );
});

test('selectActivityTaskCards splits multiple substantive task turns inside a single continuous personal agent stream into distinct cards while ignoring trivial chat turns', async () => {
  const { selectActivityTaskCards } = await import('../src/managed-agent/activity-sidebar-store');
  const now = 1_798_270_900_000;

  const mainSession: ManagedSessionSummary = {
    id: 'wrun_main_personal_stream',
    agentId: 'default-operator',
    title: '帮我打开浏览器访问 Hacker News',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-4-neon',
    createdAt: now - 3 * 3600_000,
    updatedAt: now - 60_000,
  };

  const detail: ManagedSessionDetail = {
    ...mainSession,
    messages: [
      // Turn 1: HN browse + write_file (substantive)
      {
        id: 'm_u1',
        sessionId: mainSession.id,
        role: 'user',
        text: '帮我打开浏览器访问 https://news.ycombinator.com 并保存 hn-top3.md',
        mode: 'prompt',
        createdAt: now - 3 * 3600_000,
      },
      {
        id: 'm_a1',
        sessionId: mainSession.id,
        role: 'assistant',
        text: '已保存 hn-top3.md',
        toolTraces: [
          {
            callId: 'call_hn_1',
            toolName: 'hi0_execute',
            status: 'completed',
            startedAt: now - 3 * 3600_000 + 1_000,
            endedAt: now - 3 * 3600_000 + 3_000,
          },
          {
            callId: 'call_hn_2',
            toolName: 'write_file',
            outputPreview: 'Wrote /workspace/hn-top3.md (1200 bytes, 20 lines).',
            status: 'completed',
            startedAt: now - 3 * 3600_000 + 4_000,
            endedAt: now - 3 * 3600_000 + 4_050,
          },
        ],
        createdAt: now - 3 * 3600_000 + 5_000,
      },
      // Turn 2: Pure short chat question with 0 tools and 0 outputs (should be excluded)
      {
        id: 'm_u2',
        sessionId: mainSession.id,
        role: 'user',
        text: '请用一句话回答：Hi0 v0.4.0 状态如何？',
        mode: 'prompt',
        createdAt: now - 2 * 3600_000,
      },
      {
        id: 'm_a2',
        sessionId: mainSession.id,
        role: 'assistant',
        text: 'Hi0 v0.4.0 当前运行正常。',
        createdAt: now - 2 * 3600_000 + 2_000,
      },
      // Turn 3: Artifact publish / HTML demo (substantive)
      {
        id: 'm_u3',
        sessionId: mainSession.id,
        role: 'user',
        text: '帮我做一个肺腺癌公共数据集的转录组差异分析',
        mode: 'prompt',
        createdAt: now - 120_000,
      },
      {
        id: 'm_a3',
        sessionId: mainSession.id,
        role: 'assistant',
        text: '已完成差异分析并生成交互报告。',
        toolTraces: [
          {
            callId: 'call_luad_1',
            toolName: 'hi0_artifact_publish',
            inputPreview: '{"filePath":"out/luad-deg-report.html","title":"LUAD DEG Report"}',
            outputPreview: 'Published /workspace/out/luad-deg-report.html',
            status: 'completed',
            startedAt: now - 90_000,
            endedAt: now - 60_000,
          },
        ],
        createdAt: now - 60_000,
      },
    ],
  };

  const cards = selectActivityTaskCards({
    sessions: [mainSession],
    sessionDetails: { [mainSession.id]: detail },
    liveHierarchies: [],
    activityEntries: [],
    outputs: [
      {
        name: 'hn-top3.md',
        path: 'hn-top3.md',
        area: 'user',
        size: 1200,
        mtimeMs: now - 3 * 3600_000 + 4_050,
        isDirectory: false,
        sessionId: mainSession.id,
      },
      {
        name: 'luad-deg-report.html',
        path: 'out/luad-deg-report.html',
        area: 'out',
        size: 8400,
        mtimeMs: now - 60_000,
        isDirectory: false,
        sessionId: mainSession.id,
      },
    ],
    scheduledTasks: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  // 2 substantive turns -> 2 independent task cards (trivial chat turn excluded!)
  assert.equal(cards.length, 2);

  // Newest card retains `managed:${sessionId}` for deep links & promotes explicit deliverable title over raw prompt
  assert.equal(cards[0]!.key, `managed:${mainSession.id}`);
  assert.equal(cards[0]!.sessionId, mainSession.id);
  assert.equal(cards[0]!.title, 'LUAD DEG Report');
  assert.deepEqual(
    cards[0]!.outputs.map((o) => o.path),
    ['out/luad-deg-report.html'],
  );

  // Earlier substantive turn gets its own card with cleaned prompt fallback (strips raw scheme/filler) & its own output
  assert.equal(cards[1]!.key, `managed:${mainSession.id}:turn:m_u1`);
  assert.equal(cards[1]!.sessionId, mainSession.id);
  assert.match(cards[1]!.title, /news\.ycombinator\.com/);
  assert.doesNotMatch(cards[1]!.title, /^帮我/);
  assert.deepEqual(
    cards[1]!.outputs.map((o) => o.path),
    ['hn-top3.md'],
  );
});

test('ActivitySidebar semantic turn titles, concise icon-backed phase titles, and Tier-3 deliverable footer strip', async () => {
  const { setLocale } = await import('../src/i18n');
  const { selectActivityTaskCards } = await import('../src/managed-agent/activity-sidebar-store');
  const { ActivitySidebar } = await import('../src/managed-agent/ActivitySidebar');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const now = 1_766_300_000_000;
  const session: ManagedSessionSummary = {
    id: 'sess_hierarchy_polish',
    agentId: 'default-operator',
    title: '基于 /workspace/out/GSE40419_significant_DEGs.csv...',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-4-neon',
    createdAt: now - 3600_000,
    updatedAt: now - 10_000,
  };
  const detail: ManagedSessionDetail = {
    ...session,
    messages: [
      {
        id: 'u_sched',
        sessionId: session.id,
        role: 'user',
        text: '请帮我创建一个定时任务：标题为「每日工作区健康巡检」，每天早上 9:00 执行',
        mode: 'prompt',
        createdAt: now - 1800_000,
      },
      {
        id: 'a_sched',
        sessionId: session.id,
        role: 'assistant',
        text: '已创建并启用定时任务。',
        toolTraces: [
          {
            callId: 'c_sched',
            toolName: 'timer_and_reminder',
            status: 'completed',
            startedAt: now - 1799_000,
            endedAt: now - 1798_500,
            inputPreview: JSON.stringify({
              action: 'schedule_task',
              title: '每日工作区健康巡检',
              cadence: 'daily',
              timeOfDay: '09:00',
            }),
            outputPreview: '{"ok":true}',
          },
        ],
        createdAt: now - 1798_000,
      },
      {
        id: 'u_deg',
        sessionId: session.id,
        role: 'user',
        text: '基于 /workspace/out/GSE40419_significant_DEGs.csv，绘制 Top 15 对比柱状图并保存汇总',
        mode: 'prompt',
        createdAt: now - 30_000,
      },
      {
        id: 'a_deg',
        sessionId: session.id,
        role: 'assistant',
        text: '已完成统计与绘图。',
        toolTraces: [
          {
            callId: 'c_read_csv',
            toolName: 'read_file',
            status: 'completed',
            startedAt: now - 25_000,
            endedAt: now - 24_990,
            inputPreview: JSON.stringify({ path: '/workspace/out/GSE40419_significant_DEGs.csv' }),
            outputPreview: '1| gene,log2FC',
          },
          {
            callId: 'c_shell_env',
            toolName: 'shell',
            status: 'completed',
            startedAt: now - 24_000,
            endedAt: now - 21_800,
            inputPreview: JSON.stringify({
              command: 'uv pip install matplotlib pandas',
              description: '安装绘图库并检查中文字体',
            }),
            outputPreview: 'ok',
          },
          {
            callId: 'c_code_mode',
            toolName: 'hi0_execute',
            status: 'completed',
            startedAt: now - 21_500,
            endedAt: now - 20_200,
            inputPreview: JSON.stringify({
              code: 'hi0.phase("读取并统计 GSE40419 显著差异基因")\ncsv_path = "/workspace/out/GSE40419_significant_DEGs.csv"\n',
            }),
            outputPreview: '{"ok":true}',
          },
          {
            callId: 'c_read_png',
            toolName: 'read_file',
            status: 'completed',
            startedAt: now - 20_000,
            endedAt: now - 19_967,
            inputPreview: JSON.stringify({ path: '/workspace/out/luad_top15_bar.png' }),
            outputPreview: 'Read image',
          },
          {
            callId: 'c_present',
            toolName: 'hi0_present',
            status: 'completed',
            startedAt: now - 19_000,
            endedAt: now - 18_986,
            inputPreview: JSON.stringify({
              openOnStage: true,
              outputs: [
                {
                  path: '/workspace/out/luad_top15_bar.png',
                  title: '肺腺癌 GSE40419 Top 15 上调与下调基因对比柱状图',
                },
                {
                  path: '/workspace/out/luad_top15_summary.md',
                  title: '肺腺癌 GSE40419 显著差异基因 Top 15 汇总报告',
                },
              ],
            }),
            outputPreview: '{"ok":true}',
          },
        ],
        createdAt: now - 10_000,
      },
    ],
  };

  const cards = selectActivityTaskCards({
    sessions: [session],
    sessionDetails: { [session.id]: detail },
    liveHierarchies: [],
    activityEntries: [],
    outputs: [
      {
        name: 'GSE40419_significant_DEGs.csv',
        path: 'out/GSE40419_significant_DEGs.csv',
        title: 'GSE40419 显著差异基因总表',
        area: 'out',
        size: 284_098,
        mtimeMs: now - 3_600_000,
        isDirectory: false,
        sessionId: session.id,
      },
      {
        name: 'luad_top15_bar.png',
        path: 'out/luad_top15_bar.png',
        area: 'out',
        size: 415_332,
        mtimeMs: now - 19_500,
        isDirectory: false,
        sessionId: session.id,
      },
      {
        name: 'luad_top15_summary.md',
        path: 'out/luad_top15_summary.md',
        area: 'out',
        size: 3_200,
        mtimeMs: now - 19_400,
        isDirectory: false,
        sessionId: session.id,
      },
    ],
    scheduledTasks: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  assert.equal(cards.length, 2);
  // Top card gets crisp deliverable title instead of raw `/workspace/out/...` prompt
  assert.equal(cards[0]!.title, '肺腺癌 GSE40419 Top 15 上调与下调基因对比柱状图');
  // Read-only input CSV must NOT be misclassified as an output deliverable of this turn
  assert.deepEqual(
    cards[0]!.outputs.map((o) => o.path),
    ['out/luad_top15_bar.png', 'out/luad_top15_summary.md'],
  );
  // Schedule-creation turn gets schedule title and is NOT mislabeled as a scheduled run
  assert.equal(cards[1]!.title, '每日工作区健康巡检');
  assert.equal(cards[1]!.isScheduledRun, false);

  // Phase titles omit redundant `运行命令 · ` / `读写文件 · ` prefixes and differentiate read vs image inspect
  const phaseTitles = cards[0]!.hierarchy.phases.map((p) => p.title);
  assert.deepEqual(phaseTitles, [
    '读取 GSE40419_significant_DEGs.csv',
    '安装绘图库并检查中文字体',
    '读取并统计 GSE40419 显著差异基因',
    '查看 luad_top15_bar.png',
    '展示 肺腺癌 GSE40419 Top 15 上调与下调基因对比柱状图',
  ]);
  for (const pt of phaseTitles) {
    assert.doesNotMatch(pt, /^(?:运行命令|读写文件|发布产出)\s*·/);
  }

  // Expanded SSR keeps header subtitle clean (no phase count / total duration stats) and renders borderless deliverable rows
  const expandedHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'task-detail', taskKey: cards[0]!.key },
      cards,
      scheduledTasks: [],
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
      onOpenOutputItem: () => undefined,
    }),
  );
  assert.doesNotMatch(expandedHtml, /5 阶段/);
  assert.match(expandedHtml, /data-role="card-deliverables"/);
  assert.match(expandedHtml, /data-action="open-card-deliverable"/);
  assert.doesNotMatch(expandedHtml, /hi0-m3-deliverable-badge/);
  assert.match(expandedHtml, /肺腺癌 GSE40419 显著差异基因 Top 15 汇总报告/);
});

test('ActivitySidebar surfaces hi0_artifact_publish deliverables as artifact:<id> QuickLook links with concise artifact phase labels', async () => {
  const { setLocale } = await import('../src/i18n');
  const { selectActivityTaskCards } = await import('../src/managed-agent/activity-sidebar-store');
  const { ActivitySidebar } = await import('../src/managed-agent/ActivitySidebar');

  await setLocale('zh-Hans', { persist: false, syncStorage: false });

  const now = 1_700_009_000_000;
  const session: ManagedSessionSummary = {
    id: 'sess_art_1',
    agentId: 'default',
    title: 'Interactive LUAD Dashboard',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-3.1-pro',
    createdAt: now - 30_000,
    updatedAt: now - 5_000,
  };

  const detail: ManagedSessionDetail = {
    ...session,
    messages: [
      {
        id: 'u_art_1',
        sessionId: session.id,
        role: 'user',
        text: '请帮我做一个交互式的肺腺癌差异基因看板',
        mode: 'prompt',
        createdAt: now - 25_000,
      },
      {
        id: 'a_art_1',
        sessionId: session.id,
        role: 'assistant',
        text: '已发布可交互的肺腺癌差异基因探索看板，并通过真浏览器验收。',
        toolTraces: [
          {
            callId: 'art_read_1',
            toolName: 'hi0_artifact_read',
            status: 'completed',
            startedAt: now - 24_000,
            endedAt: now - 23_900,
            inputPreview: JSON.stringify({ guide: ['libs'] }),
            outputPreview: JSON.stringify({ ok: true, data: { guide: 'libs' } }),
          },
          {
            callId: 'art_pub_1',
            toolName: 'hi0_artifact_publish',
            status: 'completed',
            startedAt: now - 22_000,
            endedAt: now - 21_500,
            // Simulate large payload truncated before title in inputPreview; title must resolve from outputPreview (never description or index.html)
            inputPreview: '{"description":"长描述不应抢占标题","files":{"index.html":{"content":"<div/>..."',
            outputPreview: JSON.stringify({
              ok: true,
              data: {
                id: 'art_luad_dash',
                title: '肺腺癌差异基因交互探索看板',
                version: 1,
                files: ['index.html', 'data/GSE40419.csv'],
                url: 'http://art_luad_dash.a.localhost:17789/',
              },
            }),
          },
          {
            callId: 'art_check_1',
            toolName: 'hi0_artifact_check',
            status: 'completed',
            startedAt: now - 21_000,
            endedAt: now - 19_000,
            inputPreview: '{"actions":[{"ms":800,"type":"wait"},{"expression":"document.querySelectorAll...',
            outputPreview: '{"ok":true,"data":{"ok":true,"artifactId":"art_luad_dash","version":1,"previews":[...',
          },
          {
            callId: 'art_shot_1',
            toolName: 'hi0_screenshot',
            status: 'completed',
            startedAt: now - 18_800,
            endedAt: now - 18_700,
            inputPreview: JSON.stringify({ target: 'desktop' }),
            outputPreview: JSON.stringify({ ok: true, data: { width: 1050, height: 660 } }),
          },
          {
            callId: 'art_pub_2',
            toolName: 'hi0_artifact_publish',
            status: 'completed',
            startedAt: now - 18_600,
            endedAt: now - 18_550,
            // Real truncated edits payload containing `"path":"index.html"` — must NOT leak `index.html` into phase title or deliverables
            inputPreview: '{"edits":[{"newText":"bar","oldText":"foo","path":"index.html"},{"newText":"...',
            outputPreview:
              '{"ok":true,"data":{"id":"art_luad_dash","title":"肺腺癌差异基因交互探索看板","version":2,"url":"http://art_luad_dash.a.localhost',
          },
          {
            callId: 'art_check_2',
            toolName: 'hi0_artifact_check',
            status: 'completed',
            startedAt: now - 18_500,
            endedAt: now - 18_450,
            inputPreview: JSON.stringify({ id: 'art_luad_dash', mode: 'verify', version: 2 }),
            outputPreview: JSON.stringify({ ok: true, data: { passed: true, version: 2 } }),
          },
          {
            callId: 'art_data_1',
            toolName: 'hi0_artifact_data',
            status: 'completed',
            startedAt: now - 18_400,
            endedAt: now - 18_350,
            inputPreview: JSON.stringify({ id: 'art_luad_dash', action: 'get', key: 'filters' }),
            outputPreview: JSON.stringify({ ok: true, data: { value: null } }),
          },
        ],
        createdAt: now - 10_000,
      },
    ],
  };

  const cards = selectActivityTaskCards({
    sessions: [session],
    sessionDetails: { [session.id]: detail },
    liveHierarchies: [],
    activityEntries: [],
    outputs: [],
    scheduledTasks: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.title, '肺腺癌差异基因交互探索看板');
  // Must expose ONLY the artifact:<id> deliverable (never a bogus workspace `index.html` chip)
  assert.deepEqual(
    cards[0]!.outputs.map((o) => ({ path: o.path, title: o.title })),
    [{ path: 'artifact:art_luad_dash', title: '肺腺癌差异基因交互探索看板' }],
  );
  // Must NOT append a duplicate synthetic trailing row for the covered artifact deliverable
  assert.deepEqual(
    cards[0]!.hierarchy.phases.map((p) => p.title),
    [
      '准备作品运行环境',
      '发布 肺腺癌差异基因交互探索看板',
      '浏览器画面验收',
      '截取桌面画面',
      '发布 肺腺癌差异基因交互探索看板 (v2)',
      '浏览器画面验收',
      '更新作品数据',
    ],
  );

  const expandedHtml = renderToStaticMarkup(
    React.createElement(ActivitySidebar, {
      visible: true,
      open: true,
      initialView: { kind: 'task-detail', taskKey: cards[0]!.key },
      cards,
      scheduledTasks: [],
      controlState: 'HUMAN_TAKEOVER',
      onAskAboutTask: () => undefined,
      onOpenOutputItem: () => undefined,
    }),
  );
  assert.match(expandedHtml, /data-path="artifact:art_luad_dash"/);
  assert.match(expandedHtml, /肺腺癌差异基因交互探索看板/);
});

test('selectActivityTaskCards rejects orphaned Live Voice ASR glitches and pure voice chatter without tools/outputs', async () => {
  const { selectActivityTaskCards } = await import('../src/managed-agent/activity-sidebar-store');
  const { isSubstantiveTask } = await import('../src/lib/task-history-model');
  const now = Date.now();

  const orphanedVoiceSession = {
    id: 'wrun_orphan_what',
    agentId: 'default-operator',
    title: 'what',
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'auto',
    lastMessagePreview: 'what',
    createdAt: now - 35 * 60_000,
    updatedAt: now - 35 * 60_000 + 4,
    stepCount: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };

  const orphanedVoiceDetail = {
    ...orphanedVoiceSession,
    messages: [
      {
        id: 'mmsg_live_orphan_1',
        sessionId: 'wrun_orphan_what',
        role: 'user' as const,
        text: 'what',
        createdAt: now - 35 * 60_000,
      },
    ],
  };

  const pureVoiceChatterSession = {
    id: 'wrun_voice_chatter',
    agentId: 'default-operator',
    title: '帮我听一下现在安静吗',
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'auto',
    lastMessagePreview: '现在很安静。',
    createdAt: now - 10 * 60_000,
    updatedAt: now - 10 * 60_000 + 800,
    stepCount: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };

  const pureVoiceChatterDetail = {
    ...pureVoiceChatterSession,
    messages: [
      {
        id: 'mmsg_live_chat_1',
        sessionId: 'wrun_voice_chatter',
        role: 'user' as const,
        text: '帮我听一下现在安静吗',
        createdAt: now - 10 * 60_000,
      },
      {
        id: 'mmsg_live_chat_2',
        sessionId: 'wrun_voice_chatter',
        role: 'assistant' as const,
        text: '现在很安静。',
        createdAt: now - 10 * 60_000 + 800,
      },
    ],
  };

  const substantiveVoiceSession = {
    id: 'wrun_voice_real_task',
    agentId: 'default-operator',
    title: '检查磁盘空间',
    status: 'idle' as const,
    provider: 'gemini' as const,
    model: 'auto',
    lastMessagePreview: '已检查磁盘空间',
    createdAt: now - 5 * 60_000,
    updatedAt: now - 5 * 60_000 + 2500,
    stepCount: 1,
    usage: { inputTokens: 1200, outputTokens: 150 },
  };

  const substantiveVoiceDetail = {
    ...substantiveVoiceSession,
    messages: [
      {
        id: 'mmsg_live_task_1',
        sessionId: 'wrun_voice_real_task',
        role: 'user' as const,
        text: '帮我检查磁盘空间',
        createdAt: now - 5 * 60_000,
      },
      {
        id: 'asst_task_1',
        sessionId: 'wrun_voice_real_task',
        role: 'assistant' as const,
        text: '已检查磁盘空间。',
        createdAt: now - 5 * 60_000 + 2500,
        toolTraces: [
          {
            callId: 'call_df',
            toolName: 'hi0_execute',
            status: 'completed' as const,
            startedAt: now - 5 * 60_000 + 300,
            endedAt: now - 5 * 60_000 + 1800,
            inputPreview: JSON.stringify({ code: 'hi0.phase("检查磁盘空间")' }),
            outputPreview: JSON.stringify({ ok: true }),
          },
        ],
      },
    ],
  };

  assert.equal(isSubstantiveTask(orphanedVoiceSession, []), false);
  assert.equal(isSubstantiveTask(orphanedVoiceDetail, []), false);
  assert.equal(isSubstantiveTask(pureVoiceChatterDetail, []), false);
  assert.equal(isSubstantiveTask(substantiveVoiceDetail, []), true);

  const cards = selectActivityTaskCards({
    sessions: [orphanedVoiceSession, pureVoiceChatterSession, substantiveVoiceSession],
    sessionDetails: {
      wrun_orphan_what: orphanedVoiceDetail,
      wrun_voice_chatter: pureVoiceChatterDetail,
      wrun_voice_real_task: substantiveVoiceDetail,
    },
    streamingBySession: {},
    heartbeatsBySession: {},
    liveHierarchies: [],
    activityEntries: [],
    outputs: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  assert.deepEqual(
    cards.map((c) => c.sessionId),
    ['wrun_voice_real_task'],
  );

  // Ephemeral instant-reflex turns (e.g. `calculate("288 * 17")`, `get_current_time`, wallpaper toggles)
  // without deliverables must stay out of Task List while preserving real work turns in the same stream.
  const mathReflexSession = {
    id: 'wrun_math_only',
    agentId: 'hi0-managed',
    provider: 'gemini' as const,
    model: 'gemini-4-neon',
    title: '现在帮我算下 288 * 17 等于多少，只给结果',
    status: 'idle' as const,
    createdAt: now - 120_000,
    updatedAt: now - 118_000,
    messageCount: 2,
    stepCount: 1,
    lastMessagePreview: '4896',
  };
  const mathReflexDetail = {
    ...mathReflexSession,
    messages: [
      {
        id: 'mmsg_math_1',
        sessionId: 'wrun_math_only',
        role: 'user' as const,
        text: '现在帮我算下 288 * 17 等于多少，只给结果',
        createdAt: now - 120_000,
      },
      {
        id: 'asst_math_1',
        sessionId: 'wrun_math_only',
        role: 'assistant' as const,
        text: '4896',
        createdAt: now - 118_000,
        toolTraces: [
          {
            callId: 'call_calc_1',
            toolName: 'calculate',
            status: 'completed' as const,
            startedAt: now - 119_500,
            endedAt: now - 119_490,
            inputPreview: JSON.stringify({ expression: '288 * 17' }),
            outputPreview: JSON.stringify({ ok: true, result: 4896 }),
          },
        ],
      },
    ],
  };

  const filteredCards = selectActivityTaskCards({
    sessions: [mathReflexSession, substantiveVoiceSession],
    sessionDetails: {
      wrun_math_only: mathReflexDetail,
      wrun_voice_real_task: substantiveVoiceDetail,
    },
    streamingBySession: {},
    heartbeatsBySession: {},
    liveHierarchies: [],
    activityEntries: [],
    outputs: [],
    locale: 'zh-Hans',
    fallbackUntitled: '未命名任务',
    defaultAgentLabel: 'Hi0',
    thinkingLabel: '思考中',
    completedStepLabel: '已完成',
    nowMs: now,
  });

  assert.deepEqual(
    filteredCards.map((c) => c.sessionId),
    ['wrun_voice_real_task'],
    'Instant reflex calculate turns must not clutter Task List',
  );
});
