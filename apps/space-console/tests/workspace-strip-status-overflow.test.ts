import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MANAGED_SESSION_STATUSES,
  type ManagedDesktopDigestItem,
  type ManagedSessionSummary,
} from '@hi0/protocol';
import { getLocale, setLocale } from '../src/i18n';
import {
  getExternalDesktopId,
  resolveDesktopStatus,
  resolveExternalDesktopStatus,
} from '../src/managed-agent/desktop-status';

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
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

function makeTaskDesktop(overrides: Partial<ManagedSessionSummary>): ManagedSessionSummary {
  const now = 1_766_000_000_000;
  return {
    id: 'task_1',
    agentId: 'default',
    title: 'Competitor Audit',
    status: 'idle',
    provider: 'gemini',
    model: 'gemini-3-pro',
    createdAt: now - 60_000,
    updatedAt: now,
    sessionKind: 'task',
    desktopSlot: 1,
    ...overrides,
  };
}

function makeExternalDesktop(
  overrides: Partial<ManagedDesktopDigestItem>,
): ManagedDesktopDigestItem {
  return {
    desktopKind: 'external_agent',
    sessionId: 'ext:claude',
    desktopSlot: 0,
    title: 'Claude',
    status: 'idle',
    client: 'claude',
    displayName: 'Claude',
    color: '#D97757',
    updatedAt: 1_766_000_000_000,
    ...overrides,
  };
}

test('resolveDesktopStatus maps all six MANAGED_SESSION_STATUSES and delivered precedence in en and zh-Hans', () => {
  const enDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const tEn = (key: string) => enDict[key] ?? key;
  const tZh = (key: string) => zhDict[key] ?? key;

  assert.equal(MANAGED_SESSION_STATUSES.length, 6);

  const running = resolveDesktopStatus('running', false, tEn);
  assert.equal(running.key, 'running');
  assert.equal(running.dotStatus, 'running');
  assert.equal(running.isActive, true);
  assert.equal(running.shortLabel, 'Running');
  assert.equal(running.terminalSummary, null);

  const waitingHuman = resolveDesktopStatus('waiting_human', false, tEn);
  assert.equal(waitingHuman.key, 'waiting_human');
  assert.equal(waitingHuman.dotStatus, 'waiting_human');
  assert.equal(waitingHuman.isActive, true);
  assert.equal(waitingHuman.shortLabel, 'Needs input');

  const waitingQuestion = resolveDesktopStatus('waiting_question', false, tEn);
  assert.equal(waitingQuestion.key, 'waiting_human');
  assert.equal(waitingQuestion.dotStatus, 'waiting_human');
  assert.equal(waitingQuestion.isActive, true);

  // error overrides artifact presence
  const errored = resolveDesktopStatus('error', true, tEn);
  assert.equal(errored.key, 'error');
  assert.equal(errored.dotStatus, 'error');
  assert.equal(errored.isActive, false);
  assert.equal(errored.shortLabel, 'Failed');
  assert.equal(errored.terminalSummary, 'Task stopped with an error.');
  assert.equal(resolveDesktopStatus('error', false, tZh).shortLabel, '已失败');

  // cancelled overrides artifact presence
  const cancelled = resolveDesktopStatus('cancelled', true, tEn);
  assert.equal(cancelled.key, 'cancelled');
  assert.equal(cancelled.dotStatus, 'cancelled');
  assert.equal(cancelled.isActive, false);
  assert.equal(cancelled.shortLabel, 'Stopped');
  assert.equal(cancelled.terminalSummary, 'Task was stopped.');
  assert.equal(resolveDesktopStatus('cancelled', false, tZh).shortLabel, '已停止');

  // idle + artifact -> delivered
  const delivered = resolveDesktopStatus('idle', true, tEn);
  assert.equal(delivered.key, 'delivered');
  assert.equal(delivered.dotStatus, 'delivered');
  assert.equal(delivered.isActive, false);
  assert.equal(delivered.shortLabel, 'Delivered');
  assert.equal(delivered.terminalSummary, 'Deliverable is ready on this desktop.');

  // idle without artifact -> idle ("Done")
  const idle = resolveDesktopStatus('idle', false, tEn);
  assert.equal(idle.key, 'idle');
  assert.equal(idle.dotStatus, 'idle');
  assert.equal(idle.isActive, false);
  assert.equal(idle.shortLabel, 'Done');
  assert.equal(idle.terminalSummary, 'Task completed.');
});

test('getExternalDesktopId normalizes external desktop ids cleanly', () => {
  assert.equal(getExternalDesktopId(makeExternalDesktop({ sessionId: 'ext:claude' })), 'ext:claude');
  assert.equal(
    getExternalDesktopId(makeExternalDesktop({ sessionId: 'raw-1', client: 'codex' })),
    'ext:codex',
  );
});

test('resolveExternalDesktopStatus maps running, error, cancelled, and non-active states to Idle in en and zh-Hans', () => {
  const enDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/en/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const zhDict = JSON.parse(
    readFileSync(resolve(consoleRoot, 'src/i18n/locales/zh-Hans/desktop.json'), 'utf8'),
  ) as Record<string, string>;
  const tEn = (key: string) => enDict[key] ?? key;
  const tZh = (key: string) => zhDict[key] ?? key;

  const running = resolveExternalDesktopStatus('running', tEn);
  assert.equal(running.key, 'running');
  assert.equal(running.dotStatus, 'running');
  assert.equal(running.isActive, true);
  assert.equal(running.shortLabel, 'Running');
  assert.equal(running.terminalSummary, null);

  const errored = resolveExternalDesktopStatus('error', tEn);
  assert.equal(errored.key, 'error');
  assert.equal(errored.dotStatus, 'error');
  assert.equal(errored.isActive, false);
  assert.equal(errored.shortLabel, 'Failed');
  assert.equal(errored.terminalSummary, 'Task stopped with an error.');
  assert.equal(resolveExternalDesktopStatus('error', tZh).shortLabel, '已失败');

  const cancelled = resolveExternalDesktopStatus('cancelled', tEn);
  assert.equal(cancelled.key, 'cancelled');
  assert.equal(cancelled.dotStatus, 'cancelled');
  assert.equal(cancelled.isActive, false);
  assert.equal(cancelled.shortLabel, 'Stopped');
  assert.equal(cancelled.terminalSummary, 'Task was stopped.');
  assert.equal(resolveExternalDesktopStatus('cancelled', tZh).shortLabel, '已停止');

  for (const nonActive of ['idle', 'queued', 'delivered', undefined] as const) {
    const resolved = resolveExternalDesktopStatus(nonActive, tEn);
    assert.equal(resolved.key, 'idle');
    assert.equal(resolved.dotStatus, 'idle');
    assert.equal(resolved.isActive, false);
    assert.equal(resolved.shortLabel, 'Idle');
    assert.equal(resolved.terminalSummary, null);
    assert.equal(resolveExternalDesktopStatus(nonActive, tZh).shortLabel, '空闲中');
  }
});

test('Hi0WorkspaceStrip renders error and cancelled states accurately across flow pill, terminal popover (without Stop), and Mission Control', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const errorTask = makeTaskDesktop({
      id: 'task_err',
      title: 'Competitor Audit',
      status: 'error',
      lastMessagePreview: 'Rate limit reached while fetching sources.',
    });

    // Collapsed Dynamic Island pill on errored task
    const errorCollapsedHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [errorTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
      }),
    );
    assert.match(errorCollapsedHtml, /data-execution-flow-trigger="true"[^>]*data-status="error"/);
    assert.match(errorCollapsedHtml, /hi0-workspace-strip__flow-text[^>]*>[\s\S]*?Failed<\/span>/);

    // Expanded in-place Dynamic Island card on errored task (replaces collapsed pill)
    const errorHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [errorTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(errorHtml, /data-open="true"/);
    assert.doesNotMatch(errorHtml, /data-execution-flow-trigger="true"/);
    assert.match(errorHtml, /data-execution-flow-popover="true"[^>]*data-status="error"/);
    assert.match(errorHtml, /class="hi0-execution-popover__status" data-status="error">Failed</);
    assert.match(errorHtml, /Task stopped with an error\./);
    assert.match(errorHtml, /Rate limit reached while fetching sources\./);
    assert.match(errorHtml, /Close Space/);
    assert.match(errorHtml, /Open Space/);
    assert.doesNotMatch(errorHtml, /hi0-execution-popover__clock/);
    assert.doesNotMatch(errorHtml, /Starting task/);
    assert.doesNotMatch(errorHtml, /will open automatically on this desktop/);
    assert.doesNotMatch(errorHtml, />Stop</);

    // Cancelled task across collapsed pill, in-place expanded card, and Mission Control
    const cancelledTask = makeTaskDesktop({
      id: 'task_cancel',
      title: 'Draft Report',
      status: 'cancelled',
    });

    const cancelledCollapsedHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_cancel',
        taskDesktops: [cancelledTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
      }),
    );
    assert.match(
      cancelledCollapsedHtml,
      /data-execution-flow-trigger="true"[^>]*data-status="cancelled"/,
    );
    assert.match(cancelledCollapsedHtml, /hi0-workspace-strip__flow-text[^>]*>[\s\S]*?Stopped<\/span>/);

    const cancelledPopoverHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_cancel',
        taskDesktops: [cancelledTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(
      cancelledPopoverHtml,
      /class="hi0-execution-popover__status" data-status="cancelled">Stopped</,
    );
    assert.match(cancelledPopoverHtml, /Task was stopped\./);
    assert.match(cancelledPopoverHtml, /Close Space/);
    assert.doesNotMatch(cancelledPopoverHtml, /hi0-execution-popover__clock/);
    assert.doesNotMatch(cancelledPopoverHtml, /Starting task/);
    assert.doesNotMatch(cancelledPopoverHtml, /will open automatically on this desktop/);
    assert.doesNotMatch(cancelledPopoverHtml, />Stop</);

    // Mission Control renders error and cancelled dots + labels accurately
    const missionHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [errorTask, cancelledTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialOverviewOpen: true,
      }),
    );

    assert.match(missionHtml, /data-mission-control="true"/);
    assert.match(missionHtml, /class="hi0-mission-card__status" data-status="error">Failed</);
    assert.match(missionHtml, /class="hi0-mission-card__status" data-status="cancelled">Stopped</);

    // Running task popover still renders clock and Stop button
    const runningTask = makeTaskDesktop({
      id: 'task_run',
      title: 'Live Crawl',
      status: 'running',
    });
    const runningHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_run',
        taskDesktops: [runningTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );
    assert.match(runningHtml, /hi0-execution-popover__clock/);
    assert.match(runningHtml, />Stop</);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip shows total space count on left detached switcher button and all 6 external cards in Mission Control', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const externals = [
      { id: 'ext:claude', client: 'claude', displayName: 'Claude' },
      { id: 'ext:codex', client: 'codex', displayName: 'Codex' },
      { id: 'ext:gemini', client: 'gemini', displayName: 'Gemini' },
      { id: 'ext:terminal', client: 'terminal', displayName: 'Terminal' },
      { id: 'ext:deepseek', client: 'deepseek', displayName: 'DeepSeek' },
      { id: 'ext:qwen', client: 'qwen', displayName: 'Qwen' },
    ].map((item) =>
      makeExternalDesktop({
        sessionId: item.id,
        client: item.client,
        title: item.displayName,
        displayName: item.displayName,
      }),
    );

    const collapsedHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: externals,
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
      }),
    );

    // Left detached switcher button reflects total count (1 Home + 6 external = 7)
    assert.match(collapsedHtml, /hi0-workspace-strip__spaces-orb/);
    assert.match(collapsedHtml, /data-mission-control-trigger="true"/);
    assert.match(collapsedHtml, /aria-label="7"/);

    // Mission Control displays all 6 external desktop cards without slicing
    const missionHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: externals,
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialOverviewOpen: true,
      }),
    );

    for (const ext of externals) {
      assert.match(
        missionHtml,
        new RegExp(`class="hi0-mission-card"[^>]*data-desktop-id="${ext.sessionId}"`),
        `Expected Mission Control to render card for ${ext.sessionId}`,
      );
    }
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip unifies external and managed spaces across collapsed pill, expanded island, and Mission Control', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const managedDelivered = makeTaskDesktop({
      id: 'task_2048',
      title: '2048',
      status: 'idle',
      desktopSlot: 1,
    });
    const managedRunning = makeTaskDesktop({
      id: 'task_bg',
      title: 'Background Audit',
      status: 'running',
      desktopSlot: 2,
    });
    const extClaudeIdle = makeExternalDesktop({
      sessionId: 'ext:claude-code',
      client: 'claude-code',
      displayName: 'Claude Code',
      title: 'Claude Code',
      status: 'idle',
    });
    const extClaudeRunning = makeExternalDesktop({
      sessionId: 'ext:claude-code',
      client: 'claude-code',
      displayName: 'Claude Code',
      title: 'Claude Code',
      status: 'running',
      phase: 'Controlling live screen…',
      summary: 'Inspecting workspace files',
    });
    const extCodexIdle = makeExternalDesktop({
      sessionId: 'ext:codex',
      client: 'codex',
      displayName: 'Codex',
      title: 'Codex',
      status: 'idle',
    });

    // 1. Idle external desktop pill displays "<Agent Name> · Idle" instead of "Execution Log"
    const idleExtPillHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'ext:claude-code',
        taskDesktops: [managedRunning],
        externalDesktops: [extClaudeIdle],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
      }),
    );
    assert.match(idleExtPillHtml, /hi0-di-island__space-tag">Claude Code<\/span>/);
    assert.match(idleExtPillHtml, /hi0-workspace-strip__flow-text[^>]*>[\s\S]*?Idle<\/span>/);
    assert.doesNotMatch(idleExtPillHtml, /Execution Log/);
    assert.doesNotMatch(idleExtPillHtml, /data-action="stop-agent"/);

    // 2. Expanding Dynamic Island on an external desktop keeps that agent selected even when managed tasks exist
    const expandedExtHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'ext:claude-code',
        taskDesktops: [managedDelivered, managedRunning],
        externalDesktops: [extClaudeRunning, extCodexIdle],
        artifactSessionIds: new Set<string>(['task_2048']),
        liveHierarchies: [
          {
            client: 'claude-code',
            userDisplayName: 'Claude Code',
            traceId: 'trace-ext-1',
            traceTitle: 'Workspace inspection',
            traceSource: 'declared',
            turnId: 'turn-ext-1',
            turnIndex: 1,
            turnTitle: 'Reading workspace files',
            turnStatus: 'running',
            turnStartedAt: 1_766_000_000_000,
            turnElapsedMs: 5_000,
            activePhaseId: 'ph-ext-1',
            stepCount: 1,
            phases: [
              {
                id: 'ph-ext-1',
                index: 0,
                title: 'Read workspace files',
                kind: 'browse',
                groupKey: 'browse:0',
                source: 'declared',
                status: 'running',
                startedAt: 1_766_000_000_000,
                finishedAt: 1_766_000_005_000,
                elapsedMs: 5_000,
                stepCount: 1,
                stepSeqs: [1],
                targets: [],
                outputs: [],
              },
            ],
          },
        ],
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    // Unified switcher renders both managed and external chips, with Claude Code active
    assert.match(expandedExtHtml, /class="hi0-execution-popover__switcher"/);
    assert.match(
      expandedExtHtml,
      /class="hi0-execution-popover__chip"[^>]*data-active="true"[^>]*data-space-kind="external"[\s\S]*?Claude Code/,
    );
    assert.match(expandedExtHtml, /data-space-kind="managed"[\s\S]*?2048/);
    assert.match(expandedExtHtml, /data-space-kind="external"[\s\S]*?Codex/);
    assert.match(expandedExtHtml, /<h3 class="hi0-execution-popover__title">Claude Code<\/h3>/);
    // Shows external phase & summary alongside ActivityTimeline
    assert.match(expandedExtHtml, /hi0-execution-popover__phase">Controlling live screen…<\/p>/);
    assert.match(expandedExtHtml, /Inspecting workspace files/);
    assert.match(expandedExtHtml, /Read workspace files/);
    // Strictly omits Stop and Close Space for external desktops
    assert.doesNotMatch(expandedExtHtml, />Stop</);
    assert.doesNotMatch(expandedExtHtml, /Close Space/);
    assert.doesNotMatch(expandedExtHtml, /Open Space/);

    // 3. Viewing Home while a background external desktop is running shows Open Space in expanded island (without Stop/Close)
    const homeWithRunningExtHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'home',
        taskDesktops: [],
        externalDesktops: [extClaudeRunning],
        artifactSessionIds: new Set<string>(),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );
    assert.match(homeWithRunningExtHtml, /<h3 class="hi0-execution-popover__title">Claude Code<\/h3>/);
    assert.match(homeWithRunningExtHtml, /Open Space/);
    assert.doesNotMatch(homeWithRunningExtHtml, />Stop</);
    assert.doesNotMatch(homeWithRunningExtHtml, /Close Space/);

    // 4. External Mission Control cards display data-status, status dot, status label, and running overlay when running
    const missionHtml = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'ext:claude-code',
        taskDesktops: [managedDelivered],
        externalDesktops: [extClaudeRunning, extCodexIdle],
        artifactSessionIds: new Set<string>(['task_2048']),
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        initialOverviewOpen: true,
      }),
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card"[^>]*data-active="true"[^>]*data-desktop-id="ext:claude-code"[^>]*data-status="running"/,
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card__running-overlay"[\s\S]*?Controlling live screen…/,
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card__label"><span class="hi0-workspace-strip__dot" data-status="running"[^>]*><\/span><span>Claude Code<\/span><\/span>/,
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card__status" data-status="running">Running<\/span>/,
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card"[^>]*data-desktop-id="ext:codex"[^>]*data-status="idle"/,
    );
    assert.match(
      missionHtml,
      /class="hi0-mission-card__status" data-status="idle">Idle<\/span>/,
    );
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});
