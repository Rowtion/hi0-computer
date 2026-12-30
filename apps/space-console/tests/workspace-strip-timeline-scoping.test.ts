import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ManagedDesktopDigestItem, ManagedSessionSummary } from '@hi0/protocol';
import { getLocale, setLocale } from '../src/i18n';
import type { LiveActivityEntry, LiveActivityHierarchy } from '../src/types/activity';
import type { ManagedStreamingTurnState } from '../src/managed-agent/types';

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

function makeTaskDesktop(overrides: Partial<ManagedSessionSummary>): ManagedSessionSummary {
  const now = Date.now();
  return {
    id: 'task_1',
    agentId: 'default',
    title: 'Build 2048',
    status: 'running',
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
    sessionId: 'ext:claude-code',
    desktopSlot: 0,
    title: 'Claude Code',
    status: 'running',
    client: 'claude-code',
    displayName: 'Claude Code',
    color: '#D97757',
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeHierarchy(overrides: Partial<LiveActivityHierarchy>): LiveActivityHierarchy {
  const now = Date.now();
  return {
    client: 'hi0-builtin',
    userDisplayName: 'Hi0',
    sessionId: 'task_1',
    traceId: 'trace-1',
    traceTitle: 'Build 2048 game engine',
    traceSource: 'declared',
    turnId: 'turn-1',
    turnIndex: 1,
    turnTitle: 'Implementing 2048 board',
    turnStatus: 'running',
    turnStartedAt: now - 25_000,
    turnElapsedMs: 25_000,
    activePhaseId: 'ph-1',
    stepCount: 2,
    phases: [
      {
        id: 'ph-1',
        index: 0,
        title: 'Scaffold 2048 grid',
        kind: 'run',
        groupKey: 'run:0',
        source: 'declared',
        status: 'running',
        startedAt: now - 25_000,
        finishedAt: now,
        elapsedMs: 25_000,
        stepCount: 2,
        stepSeqs: [1, 2],
        targets: [],
        outputs: [],
      },
    ],
    ...overrides,
  };
}

function makeEntry(overrides: Partial<LiveActivityEntry>): LiveActivityEntry {
  const now = Date.now();
  return {
    actionId: 'act-1',
    client: 'hi0-builtin',
    sessionId: 'task_1',
    traceId: 'trace-1',
    turnId: 'turn-1',
    phaseId: 'ph-1',
    tier: 'T1',
    tool: 'shell',
    summary: 'Running unit tests',
    status: 'running',
    startedAt: now - 5_000,
    outputTail: '',
    ...overrides,
  };
}

test('Hi0WorkspaceStrip scopes compact timeline to selected task, embeds it chromelessly, and drives the single elapsed clock from scopedHierarchy', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const taskBuild = makeTaskDesktop({
      id: 'task_build',
      title: 'Build 2048',
      status: 'running',
      desktopSlot: 1,
    });
    const taskAudit = makeTaskDesktop({
      id: 'task_audit',
      title: 'Audit API endpoints',
      status: 'running',
      desktopSlot: 2,
    });

    const now = Date.now();
    const buildHierarchy = makeHierarchy({
      sessionId: 'task_build',
      traceId: 'trace-build',
      traceTitle: 'Build 2048 game engine',
      turnStartedAt: now - 12_000,
      turnElapsedMs: 12_000,
      activePhaseId: 'ph-build-1',
      phases: [
        {
          id: 'ph-build-1',
          index: 0,
          title: 'Scaffold 2048 grid',
          kind: 'run',
          groupKey: 'run:0',
          source: 'declared',
          status: 'running',
          startedAt: now - 12_000,
          finishedAt: now,
          elapsedMs: 12_000,
          stepCount: 2,
          stepSeqs: [1, 2],
          targets: [],
          outputs: [],
        },
      ],
    });
    const auditHierarchy = makeHierarchy({
      sessionId: 'task_audit',
      traceId: 'trace-audit',
      traceTitle: 'Audit API endpoints',
      turnStartedAt: now - 102_000,
      turnElapsedMs: 102_000,
      activePhaseId: 'ph-audit-2',
      phases: [
        {
          id: 'ph-audit-1',
          index: 0,
          title: 'Inspect API routes',
          kind: 'browse',
          groupKey: 'browse:0',
          source: 'declared',
          status: 'ok',
          startedAt: now - 102_000,
          finishedAt: now - 60_000,
          elapsedMs: 42_000,
          stepCount: 3,
          stepSeqs: [1, 2, 3],
          targets: [],
          outputs: [],
        },
        {
          id: 'ph-audit-2',
          index: 1,
          title: 'Run integration tests',
          kind: 'run',
          groupKey: 'run:1',
          source: 'declared',
          status: 'running',
          startedAt: now - 60_000,
          finishedAt: now,
          elapsedMs: 60_000,
          stepCount: 2,
          stepSeqs: [4, 5],
          targets: [],
          outputs: [],
        },
      ],
    });

    // activeDesktopId is task_audit while liveHierarchies[0] belongs to task_build
    const html = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_audit',
        taskDesktops: [taskBuild, taskAudit],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        liveHierarchies: [buildHierarchy, auditHierarchy],
        activityEntries: [
          makeEntry({ actionId: 'a-build', sessionId: 'task_build', traceId: 'trace-build', phaseId: 'ph-build-1' }),
          makeEntry({ actionId: 'a-audit', sessionId: 'task_audit', traceId: 'trace-audit', phaseId: 'ph-audit-2' }),
        ],
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        onExpandActivity: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    // Renders ONLY task_audit's phases, NOT liveHierarchies[0] (task_build)
    assert.match(html, /Inspect API routes/);
    assert.match(html, /Run integration tests/);
    assert.doesNotMatch(html, /Scaffold 2048 grid/);

    // Embedded chromeless mode: no duplicate hero, subbar, or footer/open-run
    assert.match(html, /class="hi0-hier"[^>]*data-embedded="true"/);
    assert.doesNotMatch(html, /hi0-hier__hero/);
    assert.doesNotMatch(html, /hi0-hier__subbar/);
    assert.doesNotMatch(html, /hi0-hier__footer/);
    assert.doesNotMatch(html, /hi0-hier__open-run/);

    // Exactly one elapsed clock (driven by auditHierarchy 102s = 1:42) and one Activity button
    const clockMatches = html.match(/hi0-execution-popover__clock/g) ?? [];
    assert.equal(clockMatches.length, 1, 'Expected exactly one elapsed clock in expanded island');
    assert.doesNotMatch(html, /hi0-hier__clock/);
    assert.match(html, /aria-label="1:42"/);

    const openActivityMatches = html.match(/aria-label="Activity"/g) ?? [];
    assert.equal(openActivityMatches.length, 1, 'Expected exactly one Open Activity button');
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip falls back to flowSteps when selected running task has no matching liveHierarchy', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const olderTask = makeTaskDesktop({
      id: 'task_old',
      title: 'Older Task',
      status: 'running',
      desktopSlot: 1,
    });
    const newTask = makeTaskDesktop({
      id: 'task_new',
      title: 'Freshly Launched Task',
      status: 'running',
      desktopSlot: 2,
    });

    const staleHierarchy = makeHierarchy({
      sessionId: 'task_old',
      traceId: 'trace-old',
      phases: [
        {
          id: 'ph-old',
          index: 0,
          title: 'Stale phase from older task',
          kind: 'browse',
          groupKey: 'browse:0',
          source: 'declared',
          status: 'running',
          startedAt: Date.now() - 30_000,
          finishedAt: Date.now(),
          elapsedMs: 30_000,
          stepCount: 1,
          stepSeqs: [1],
          targets: [],
          outputs: [],
        },
      ],
    });

    const newStreaming: ManagedStreamingTurnState = {
      sessionId: 'task_new',
      startedAt: Date.now() - 3_000,
      text: '',
      thought: '',
      tools: [
        {
          callId: 'call-1',
          toolName: 'execute_script',
          status: 'running',
          startedAt: Date.now() - 2_000,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'task_new',
        taskDesktops: [olderTask, newTask],
        externalDesktops: [],
        artifactSessionIds: new Set<string>(),
        liveHierarchies: [staleHierarchy],
        streamingBySession: { task_new: newStreaming },
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onCancelTask: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.doesNotMatch(html, /Stale phase from older task/);
    assert.doesNotMatch(html, /class="hi0-hier"/);
    assert.match(html, /hi0-execution-popover__steps/);
    assert.match(html, /hi0-execution-popover__clock/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('Hi0WorkspaceStrip matches liveHierarchy by client for activeExternalDesktop and renders embedded timeline', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { Hi0WorkspaceStrip } = await import('../src/managed-agent/Hi0WorkspaceStrip');

    const extClaude = makeExternalDesktop({
      sessionId: 'ext:claude-code',
      client: 'claude-code',
      displayName: 'Claude Code',
      status: 'running',
    });

    const now = Date.now();
    const codexHierarchy = makeHierarchy({
      client: 'codex',
      sessionId: undefined,
      traceId: 'trace-codex',
      phases: [
        {
          id: 'ph-codex',
          index: 0,
          title: 'Codex unrelated work',
          kind: 'run',
          groupKey: 'run:0',
          source: 'declared',
          status: 'running',
          startedAt: now - 10_000,
          finishedAt: now,
          elapsedMs: 10_000,
          stepCount: 1,
          stepSeqs: [1],
          targets: [],
          outputs: [],
        },
      ],
    });
    const claudeHierarchy = makeHierarchy({
      client: 'claude-code',
      sessionId: undefined,
      traceId: 'trace-claude',
      turnStartedAt: now - 75_000,
      turnElapsedMs: 75_000,
      phases: [
        {
          id: 'ph-claude',
          index: 0,
          title: 'Refactor auth middleware',
          kind: 'edit',
          groupKey: 'edit:0',
          source: 'declared',
          status: 'running',
          startedAt: now - 75_000,
          finishedAt: now,
          elapsedMs: 75_000,
          stepCount: 3,
          stepSeqs: [1, 2, 3],
          targets: [],
          outputs: [],
        },
      ],
    });

    const html = renderToStaticMarkup(
      React.createElement(Hi0WorkspaceStrip, {
        visible: true,
        activeDesktopId: 'ext:claude-code',
        taskDesktops: [],
        externalDesktops: [extClaude],
        artifactSessionIds: new Set<string>(),
        liveHierarchies: [codexHierarchy, claudeHierarchy],
        onSelectDesktop: () => undefined,
        onCloseTaskDesktop: () => undefined,
        onExpandActivity: () => undefined,
        initialFlowPopoverOpen: true,
      }),
    );

    assert.match(html, /Claude Code/);
    assert.match(html, /Refactor auth middleware/);
    assert.doesNotMatch(html, /Codex unrelated work/);
    assert.match(html, /class="hi0-hier"[^>]*data-embedded="true"/);
    assert.doesNotMatch(html, /hi0-hier__hero/);
    assert.doesNotMatch(html, /hi0-hier__footer/);
    assert.match(html, /hi0-execution-popover__clock/);
    assert.match(html, /aria-label="1:15"/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});

test('ActivityTimeline standalone mode (embedded=false) preserves hero, subbar, and footer unchanged', async () => {
  const originalLocale = getLocale();
  await setLocale('en', { persist: false });
  try {
    const { ActivityTimeline } = await import('../src/agent-island/ActivityTimeline');
    const hierarchy = makeHierarchy({
      traceId: 'trace-standalone',
      traceTitle: 'Standalone Run',
    });
    const html = renderToStaticMarkup(
      React.createElement(ActivityTimeline, {
        variant: 'compact',
        hierarchy,
        entries: [],
        onOpenRun: () => undefined,
        onOpenOutput: () => undefined,
      }),
    );
    assert.match(html, /hi0-hier__hero/);
    assert.match(html, /hi0-hier__subbar/);
    assert.match(html, /hi0-hier__footer/);
    assert.match(html, /hi0-hier__open-run/);
    assert.doesNotMatch(html, /data-embedded="true"/);
  } finally {
    await setLocale(originalLocale, { persist: false });
  }
});
