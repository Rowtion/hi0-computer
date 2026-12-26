import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LiveActivityEntry, LiveActivityHierarchy } from '../src/types/activity';
import {
  MAX_ACTIVITY_ENTRIES,
  MAX_OUTPUT_TAIL_CHARS,
  appendActivityChunk,
  applyActivityDone,
  applyActivitySnapshot,
  applyActivityStart,
  getActivityEntriesSnapshot,
  getActivityLatestRunSnapshot,
  getActivityOutputTail,
  getActivityShellSliceSnapshot,
  getActivitySummaryMetaSnapshot,
  getLiveHierarchiesSnapshot,
  resetActivityStore,
  subscribeActivityOutput,
  subscribeActivityShellSlice,
  subscribeActivityStructural,
} from '../src/stores/activity-store';
import {
  applyHubStatusPayload,
  getHubStatusAppSliceSnapshot,
  getHubStatusSnapshot,
} from '../src/stores/hub-status-store';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico|wasm)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(assetLoaderSource)}`);

const REACT_MEMO_TYPE = Symbol.for('react.memo');

function makeEntry(overrides: Partial<LiveActivityEntry> & { actionId: string }): LiveActivityEntry {
  return {
    client: 'claude-code',
    userId: 'claude-code',
    userDisplayName: 'Claude Code',
    traceId: 'trace-1',
    turnId: 'turn-1',
    phaseId: 'phase-1',
    tier: 'T3',
    tool: 'shell_exec',
    summary: 'Run build script',
    command: 'npm run build',
    status: 'running',
    startedAt: 1_700_000_000_000,
    outputTail: '',
    ...overrides,
  };
}

function makeHierarchy(overrides: Partial<LiveActivityHierarchy> = {}): LiveActivityHierarchy {
  return {
    client: 'claude-code',
    userId: 'claude-code',
    userDisplayName: 'Claude Code',
    traceId: 'trace-1',
    traceTitle: 'Build workspace',
    traceSource: 'explicit',
    turnId: 'turn-1',
    turnIndex: 1,
    turnTitle: 'Run build',
    turnStartedAt: 1_700_000_000_000,
    turnElapsedMs: 1200,
    turnStatus: 'running',
    activePhaseId: 'phase-1',
    stepCount: 1,
    phases: [
      {
        id: 'phase-1',
        index: 0,
        kind: 'run',
        title: 'Run build',
        groupKey: 'run',
        source: 'declared',
        status: 'running',
        startedAt: 1_700_000_000_000,
        finishedAt: 0,
        elapsedMs: 1200,
        stepCount: 1,
        stepSeqs: [1],
        targets: [],
        outputs: [],
      },
    ],
    ...overrides,
  };
}

test('activity-store isolates 50 activity.chunk frames from structural subscribers and keeps references stable', () => {
  resetActivityStore();
  const entry = makeEntry({ actionId: 'act-burst-1', status: 'running', outputTail: '' });
  const hierarchy = makeHierarchy();

  applyActivityStart(entry, hierarchy);

  const initialEntriesRef = getActivityEntriesSnapshot();
  const initialHierarchiesRef = getLiveHierarchiesSnapshot();
  const initialSummaryRef = getActivitySummaryMetaSnapshot();

  let structuralNotifies = 0;
  let targetOutputNotifies = 0;
  let unrelatedOutputNotifies = 0;

  const unsubStruct = subscribeActivityStructural(() => {
    structuralNotifies += 1;
  });
  const unsubTarget = subscribeActivityOutput('act-burst-1', () => {
    targetOutputNotifies += 1;
  });
  const unsubOther = subscribeActivityOutput('act-other', () => {
    unrelatedOutputNotifies += 1;
  });

  try {
    for (let i = 1; i <= 50; i += 1) {
      appendActivityChunk('act-burst-1', `line ${i}\n`);
    }

    assert.equal(structuralNotifies, 0, 'activity.chunk must emit 0 structural notifications');
    assert.equal(targetOutputNotifies, 50, 'target action output subscriber must receive all 50 chunks');
    assert.equal(unrelatedOutputNotifies, 0, 'unrelated action output subscriber must receive 0 notifications');
    assert.equal(
      getActivityEntriesSnapshot(),
      initialEntriesRef,
      'structuralEntries array reference must remain unchanged across chunks',
    );
    assert.equal(
      getLiveHierarchiesSnapshot(),
      initialHierarchiesRef,
      'liveHierarchies array reference must remain unchanged across chunks',
    );
    assert.equal(
      getActivitySummaryMetaSnapshot(),
      initialSummaryRef,
      'summaryMeta reference must remain unchanged across chunks',
    );
    assert.match(getActivityOutputTail('act-burst-1'), /line 50\n$/);
  } finally {
    unsubStruct();
    unsubTarget();
    unsubOther();
    resetActivityStore();
  }
});

test('activity-store enforces 500-entry cap, 16,000-char tail truncation, and reconciles on activity.done and snapshot', () => {
  resetActivityStore();

  // 1) 500-entry cap and evicted tail pruning
  for (let i = 0; i < MAX_ACTIVITY_ENTRIES + 15; i += 1) {
    applyActivityStart(
      makeEntry({
        actionId: `act-${i}`,
        status: 'ok',
        startedAt: 1_700_000_000_000 + i,
        outputTail: `tail-${i}`,
      }),
    );
  }
  const entriesAfterCap = getActivityEntriesSnapshot();
  assert.equal(entriesAfterCap.length, MAX_ACTIVITY_ENTRIES);
  assert.equal(entriesAfterCap[0].actionId, `act-${MAX_ACTIVITY_ENTRIES + 14}`);
  assert.equal(getActivityOutputTail('act-0', '__evicted__'), '__evicted__');

  // 2) 16,000-char trailing truncation on streaming chunks
  resetActivityStore();
  applyActivityStart(makeEntry({ actionId: 'act-long', status: 'running', outputTail: '' }));
  const prefix = 'A'.repeat(10_000);
  const middle = 'B'.repeat(10_000);
  const suffix = 'TAIL_MARKER_END';
  appendActivityChunk('act-long', prefix);
  appendActivityChunk('act-long', middle);
  appendActivityChunk('act-long', suffix);

  const truncated = getActivityOutputTail('act-long');
  assert.equal(truncated.length, MAX_OUTPUT_TAIL_CHARS);
  assert.ok(truncated.endsWith(suffix));
  const expectedLeadingAs = MAX_OUTPUT_TAIL_CHARS - middle.length - suffix.length;
  assert.ok(truncated.startsWith('A'.repeat(expectedLeadingAs)));
  assert.ok(!truncated.startsWith('A'.repeat(expectedLeadingAs + 1)));

  // 3) Reconcile authoritative outputTail on activity.done (no duplication or drift)
  applyActivityDone(
    makeEntry({
      actionId: 'act-long',
      status: 'ok',
      finishedAt: 1_700_000_005_000,
      outputTail: 'authoritative final output\n',
    }),
  );
  assert.equal(getActivityOutputTail('act-long'), 'authoritative final output\n');
  assert.equal(getActivitySummaryMetaSnapshot().runningActivityEntry, null);
  assert.equal(getActivitySummaryMetaSnapshot().latestActivityEntry?.status, 'ok');

  // 4) Reconcile authoritative outputTail on WebSocket reconnect activity.snapshot
  applyActivitySnapshot(
    [
      makeEntry({
        actionId: 'act-reconnect',
        status: 'running',
        outputTail: 'reconnected stream output',
      }),
    ],
    [makeHierarchy()],
  );
  assert.equal(getActivityOutputTail('act-reconnect'), 'reconnected stream output');
  assert.equal(getActivityOutputTail('act-long', '__gone__'), '__gone__');
  resetActivityStore();
});

test('hub-status-store keeps App slice referentially identical when only memoryAvailableMb, diskFreeGb, or gpu change', () => {
  applyHubStatusPayload({
    ok: true,
    control: { state: 'HUMAN_TAKEOVER', epoch: 1, locked: false },
    vm: {
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/workspace',
      resources: {
        cpuCores: 4,
        memoryTotalMb: 8192,
        memoryAvailableMb: 4200,
        diskTotalGb: 64,
        diskFreeGb: 32.5,
      },
      gpu: {
        mode: 'auto',
        available: true,
        active: true,
        backend: 'metal',
      },
    },
  });

  const appSliceBefore = getHubStatusAppSliceSnapshot();
  const resourcesBefore = getHubStatusSnapshot().resources;

  // Simulate 2.5s poll where only fluctuating memoryAvailableMb and diskFreeGb change
  applyHubStatusPayload({
    ok: true,
    control: { state: 'HUMAN_TAKEOVER', epoch: 1, locked: false },
    vm: {
      vmRunning: true,
      waylandReady: true,
      workspaceDir: '/workspace',
      resources: {
        cpuCores: 4,
        memoryTotalMb: 8192,
        memoryAvailableMb: 3980,
        diskTotalGb: 64,
        diskFreeGb: 32.1,
      },
      gpu: {
        mode: 'auto',
        available: true,
        active: true,
        backend: 'metal',
      },
    },
  });

  assert.equal(
    getHubStatusAppSliceSnapshot(),
    appSliceBefore,
    'App hub-status slice must stay referentially identical when only memoryAvailableMb/diskFreeGb change',
  );
  assert.notEqual(
    getHubStatusSnapshot().resources,
    resourcesBefore,
    'Full snapshot resources must update immediately for SettingsModal',
  );
  assert.equal(getHubStatusSnapshot().resources?.memoryAvailableMb, 3980);
  assert.equal(getHubStatusSnapshot().resources?.diskFreeGb, 32.1);

  // Structural controlState change MUST update App slice
  applyHubStatusPayload({
    ok: true,
    control: { state: 'AGENT_CONTROL', epoch: 2, locked: false },
  });
  assert.notEqual(getHubStatusAppSliceSnapshot(), appSliceBefore);
  assert.equal(getHubStatusAppSliceSnapshot().controlState, 'AGENT_CONTROL');
});

test('memoized boundaries, closed overlay shells, and live leaf output views work with external activity store', async () => {
  resetActivityStore();
  const [
    { WlandStage },
    { AgentActivityDrawer },
    { NativeAppManager },
    { StageLiveStreamStrip },
    { SpaceQuickLookOverlay },
    { ActivityTimeline },
  ] = await Promise.all([
    import('../src/WlandStage'),
    import('../src/agent-island/AgentActivityDrawer'),
    import('../src/native-apps/NativeAppManager'),
    import('../src/components/StageLiveStreamStrip'),
    import('../src/components/SpaceQuickLookOverlay'),
    import('../src/agent-island/ActivityTimeline'),
  ]);

  // Verify React.memo wrappers on heavy boundaries and overlay shells
  assert.equal((WlandStage as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((AgentActivityDrawer as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((NativeAppManager as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((StageLiveStreamStrip as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);
  assert.equal((SpaceQuickLookOverlay as unknown as { $$typeof?: symbol }).$$typeof, REACT_MEMO_TYPE);

  // Closed overlay shells mount no heavy body
  const closedQuickLookHtml = renderToStaticMarkup(
    React.createElement(SpaceQuickLookOverlay, {
      filePath: null,
      recentOutputs: [],
      onClose: () => {},
    }),
  );
  assert.equal(closedQuickLookHtml, '', 'Closed SpaceQuickLookOverlay must not mount heavy body');

  // Streaming chunks update StageLiveStreamStrip and expanded FullActivityTimeline step cards
  const runningEntry = makeEntry({
    actionId: 'act-live-1',
    status: 'running',
    outputTail: '',
  });
  const hierarchy = makeHierarchy();
  applyActivityStart(runningEntry, hierarchy);
  appendActivityChunk('act-live-1', 'Compiling module...\nStreaming chunk 42\n');

  const streamHtml = renderToStaticMarkup(
    React.createElement(StageLiveStreamStrip, {
      entry: getActivitySummaryMetaSnapshot().runningActivityEntry,
      visible: true,
      onOpenActivity: () => {},
    }),
  );
  assert.match(streamHtml, /Streaming chunk 42/);

  const stepsByPhase = new Map<string, LiveActivityEntry[]>([
    ['phase-1', [runningEntry]],
  ]);
  const fullTimelineHtml = renderToStaticMarkup(
    React.createElement(ActivityTimeline, {
      variant: 'full',
      runId: 'trace-1:turn-1',
      phases: hierarchy.phases,
      stepsByPhase,
      ungroupedSteps: [],
      copiedKeys: {},
      onCopy: () => {},
    }),
  );
  assert.match(fullTimelineHtml, /Streaming chunk 42/);

  resetActivityStore();
});

const consoleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('App.tsx subscribes only to coarse useActivityShellSlice and pushes activity list/hierarchy reads to leaf components', () => {
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  const taskCardSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpatialTaskWindowCard.tsx'),
    'utf8',
  );
  const desktopEntrySrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/DesktopEntryLayer.tsx'),
    'utf8',
  );
  const idleHomeSrc = readFileSync(
    resolve(consoleRoot, 'src/components/SpaceIdleHome.tsx'),
    'utf8',
  );
  const liveStreamSrc = readFileSync(
    resolve(consoleRoot, 'src/components/StageLiveStreamStrip.tsx'),
    'utf8',
  );

  // Root App must NEVER re-subscribe to structural activity lists, hierarchies, or broad summary meta
  assert.doesNotMatch(appSrc, /\buseActivityEntries\b/);
  assert.doesNotMatch(appSrc, /\buseLiveHierarchies\b/);
  assert.doesNotMatch(appSrc, /\buseActivitySummaryMeta\b/);
  assert.match(appSrc, /\buseActivityShellSlice\s*\(/);
  assert.match(appSrc, /\bgetLiveHierarchiesSnapshot\s*\(/);

  // App must not thread entries/liveHierarchies through WlandStage/Hi0BrowserWindow or DesktopEntryLayer/SpaceIdleHome
  assert.doesNotMatch(appSrc, /entries:\s*activityEntries/);
  assert.doesNotMatch(appSrc, /liveHierarchies=\{liveHierarchies\}/);

  // Leaf components subscribe directly
  assert.match(taskCardSrc, /\buseActivityEntries\s*\(/);
  assert.match(taskCardSrc, /\buseLiveHierarchies\s*\(/);
  assert.match(desktopEntrySrc, /\buseLiveHierarchies\s*\(/);
  assert.match(idleHomeSrc, /\buseActivityLatestRun\s*\(/);
  assert.match(liveStreamSrc, /\buseActivityRunningEntry\s*\(/);
});

test('ActivityShellSlice triggers zero notifications across tool start/done bursts when coarse shell state is unchanged', () => {
  resetActivityStore();

  // Seed initial built-in agent state so coarse shell identity is established
  applyActivityStart(
    makeEntry({
      actionId: 'seed-0',
      client: 'hi0-builtin',
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0 Agent',
      userColor: '#2563eb',
      status: 'ok',
      finishedAt: 1_699_999_999_900,
    }),
    makeHierarchy({
      client: 'hi0-builtin',
      userId: 'hi0-builtin',
      userDisplayName: 'Hi0 Agent',
      stepCount: 1,
    }),
  );

  const initialShellSlice = getActivityShellSliceSnapshot();
  assert.equal(initialShellSlice.hasEntries, true);
  assert.equal(initialShellSlice.hasRunningExternalMcpClient, false);
  assert.equal(initialShellSlice.latestClient, 'hi0-builtin');
  assert.equal(initialShellSlice.latestUserDisplayName, 'Hi0 Agent');
  assert.equal(initialShellSlice.latestUserColor, '#2563eb');

  let shellSliceNotifies = 0;
  let structuralNotifies = 0;
  const unsubShell = subscribeActivityShellSlice(() => {
    shellSliceNotifies += 1;
  });
  const unsubStructural = subscribeActivityStructural(() => {
    structuralNotifies += 1;
  });

  try {
    // Dispatch a burst of 20 activity.start + 20 activity.done frames (40 lifecycle events)
    const burstPairs = 20;
    for (let i = 1; i <= burstPairs; i += 1) {
      const actionId = `burst-step-${i}`;
      applyActivityStart(
        makeEntry({
          actionId,
          client: 'hi0-builtin',
          userId: 'hi0-builtin',
          userDisplayName: 'Hi0 Agent',
          userColor: '#2563eb',
          summary: `Step ${i} running`,
          status: 'running',
          startedAt: 1_700_000_000_000 + i * 100,
        }),
        makeHierarchy({
          client: 'hi0-builtin',
          userId: 'hi0-builtin',
          userDisplayName: 'Hi0 Agent',
          stepCount: i + 1,
        }),
      );
      applyActivityDone(
        makeEntry({
          actionId,
          client: 'hi0-builtin',
          userId: 'hi0-builtin',
          userDisplayName: 'Hi0 Agent',
          userColor: '#2563eb',
          summary: `Step ${i} finished`,
          status: 'ok',
          startedAt: 1_700_000_000_000 + i * 100,
          finishedAt: 1_700_000_000_050 + i * 100,
        }),
        makeHierarchy({
          client: 'hi0-builtin',
          userId: 'hi0-builtin',
          userDisplayName: 'Hi0 Agent',
          stepCount: i + 1,
          turnStatus: i === burstPairs ? 'ok' : 'running',
        }),
      );
    }

    // Before-and-after reconciliation benchmark metrics:
    // Legacy root App subscription received every structural event (40 notifications),
    // cascading into App + SpiritOrbDock + DesktopWidgetLayer + WlandStage + Hi0BrowserWindow (5 * 40 = 200 reconciliations).
    // With coarse ActivityShellSlice, root App and memoized shell/stage boundaries receive 0 notifications (0 reconciliations).
    const beforeRootNotifications = structuralNotifies;
    const afterRootNotifications = shellSliceNotifies;
    const shellBoundaryCount = 5; // App, SpiritOrbDock, DesktopWidgetLayer, WlandStage, Hi0BrowserWindow
    const beforeShellReconciliations = beforeRootNotifications * shellBoundaryCount;
    const afterShellReconciliations = afterRootNotifications * shellBoundaryCount;

    assert.equal(beforeRootNotifications, burstPairs * 2);
    assert.equal(afterRootNotifications, 0, 'Coarse shell slice must emit 0 notifications during unchanged-identity tool bursts');
    assert.equal(afterShellReconciliations, 0);
    assert.ok(
      beforeShellReconciliations > afterShellReconciliations,
      `Expected reduced shell reconciliations (${beforeShellReconciliations} -> ${afterShellReconciliations})`,
    );
    assert.equal(
      getActivityShellSliceSnapshot(),
      initialShellSlice,
      'ActivityShellSlice snapshot reference must remain identical across tool bursts',
    );
    assert.equal(getActivityLatestRunSnapshot()?.stepCount, burstPairs + 1);

    // Coarse boolean/identity transitions MUST notify shell slice subscribers
    applyActivityStart(
      makeEntry({
        actionId: 'ext-mcp-1',
        client: 'claude-code',
        userId: 'claude-code',
        userDisplayName: 'Claude Code',
        userColor: '#d97706',
        status: 'running',
      }),
    );
    assert.equal(shellSliceNotifies, 1);
    const extSlice = getActivityShellSliceSnapshot();
    assert.notEqual(extSlice, initialShellSlice);
    assert.equal(extSlice.hasRunningExternalMcpClient, true);
    assert.equal(extSlice.latestClient, 'claude-code');
    assert.equal(extSlice.latestUserDisplayName, 'Claude Code');
    assert.equal(extSlice.latestUserColor, '#d97706');

    applyActivityDone(
      makeEntry({
        actionId: 'ext-mcp-1',
        client: 'claude-code',
        userId: 'claude-code',
        userDisplayName: 'Claude Code',
        userColor: '#d97706',
        status: 'ok',
        finishedAt: 1_700_000_010_000,
      }),
    );
    assert.equal(shellSliceNotifies, 2);
    assert.equal(getActivityShellSliceSnapshot().hasRunningExternalMcpClient, false);
    assert.equal(getActivityShellSliceSnapshot().latestClient, 'claude-code');
  } finally {
    unsubShell();
    unsubStructural();
    resetActivityStore();
  }
});

test('Leaf consumers (SpatialTaskWindowCard, DesktopEntryLayer, SpaceIdleHome, StageLiveStreamStrip) render live data directly from activity-store', async () => {
  resetActivityStore();
  const [
    { SpatialTaskWindowCard },
    { DesktopEntryLayer },
    { SpaceIdleHome },
    { StageLiveStreamStrip },
    { I18nProvider },
  ] = await Promise.all([
    import('../src/components/SpatialTaskWindowCard'),
    import('../src/managed-agent/DesktopEntryLayer'),
    import('../src/components/SpaceIdleHome'),
    import('../src/components/StageLiveStreamStrip'),
    import('../src/i18n'),
  ]);

  const startedAt = 1_700_000_000_000;
  const step1 = makeEntry({
    actionId: 'leaf-step-1',
    tool: 'shell_exec',
    summary: 'Compile TypeScript workspace',
    command: 'pnpm build',
    status: 'running',
    startedAt: startedAt + 500,
    outputTail: 'Building @hi0/space-console...\n',
  });
  const hierarchy = makeHierarchy({
    traceTitle: 'Ship leaf activity subscriptions',
    turnTitle: 'Verify console build',
    turnStartedAt: startedAt,
    stepCount: 3,
    turnStatus: 'running',
  });
  applyActivityStart(step1, hierarchy);
  appendActivityChunk('leaf-step-1', 'Leaf stream line 99\n');

  // 1) SpatialTaskWindowCard renders live steps & hierarchy directly from store (no entries/liveHierarchies on task)
  const taskCardHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpatialTaskWindowCard, {
        task: {
          runId: 'run-leaf-1',
          title: 'Ship leaf activity subscriptions',
          running: true,
          startedAt,
          controlState: 'AGENT_CONTROL',
          recentOutputs: [],
          onOpenOutput: () => undefined,
          onMinimize: () => undefined,
          onClose: () => undefined,
        },
        placement: {
          tabId: '__hi0_task__:active',
          index: 0,
          row: 0,
          col: 0,
          x: 0,
          y: 0,
          width: 720,
          height: 640,
          headerHeight: 44,
          bodyY: 44,
          bodyWidth: 720,
          bodyHeight: 596,
        },
        stripFocused: true,
        onFocusCard: () => undefined,
      }),
    ),
  );
  assert.match(taskCardHtml, /Ship leaf activity subscriptions/);
  assert.match(taskCardHtml, /Run build/);

  // 2) DesktopEntryLayer renders live hierarchy directly from store when liveHierarchies prop is omitted
  const desktopHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(DesktopEntryLayer, {
        visible: true,
        wallpaperTone: 'dark',
        outputs: [],
        unseenOutputsCount: 0,
        apps: [],
        onOpenTaskHistory: () => undefined,
        onOpenLaunchpad: () => undefined,
      }),
    ),
  );
  assert.match(desktopHtml, /Ship leaf activity subscriptions/);

  // 3) SpaceIdleHome renders live hierarchy when visible=true, and renders nothing when visible=false
  const idleVisibleHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpaceIdleHome, {
        visible: true,
        embedMode: false,
        connectedAgents: [],
        mcpClientsLoaded: true,
        onOpenActivity: () => undefined,
        onOpenMcpSettings: () => undefined,
        onOpenServiceUrl: () => undefined,
      }),
    ),
  );
  assert.match(idleVisibleHtml, /Ship leaf activity subscriptions/);

  const idleHiddenHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpaceIdleHome, {
        visible: false,
        embedMode: false,
        connectedAgents: [],
        mcpClientsLoaded: true,
        onOpenActivity: () => undefined,
        onOpenMcpSettings: () => undefined,
        onOpenServiceUrl: () => undefined,
      }),
    ),
  );
  assert.equal(idleHiddenHtml, '');

  // 4) StageLiveStreamStrip reads running shell_exec entry directly from store when entry prop is omitted
  const streamStripHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(StageLiveStreamStrip, {
        visible: true,
        onOpenActivity: () => undefined,
      }),
    ),
  );
  assert.match(streamStripHtml, /Leaf stream line 99/);

  // 5) SpaceIdleHome falls back to activityEntries[0] when liveHierarchies is empty
  applyActivitySnapshot(
    [
      makeEntry({
        actionId: 'fallback-entry-1',
        traceTitle: 'Fallback entry run title',
        status: 'ok',
        finishedAt: startedAt + 2_000,
      }),
    ],
    [],
  );
  const idleFallbackHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpaceIdleHome, {
        visible: true,
        embedMode: false,
        connectedAgents: [],
        mcpClientsLoaded: true,
        onOpenActivity: () => undefined,
        onOpenMcpSettings: () => undefined,
        onOpenServiceUrl: () => undefined,
      }),
    ),
  );
  assert.match(idleFallbackHtml, /Fallback entry run title/);

  resetActivityStore();
});
