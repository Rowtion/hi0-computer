import assert from 'node:assert/strict';
import test from 'node:test';
import { InputArbiter } from '../src/index.ts';

test('human takeover blocks all agent observation, shell, and UI tools', () => {
  const arbiter = new InputArbiter();
  assert.equal(arbiter.guardMcpTool('shell_exec'), null);

  const fx = arbiter.takeover('console-1');
  assert.equal(fx.releaseAllPressedInputs, true);
  assert.equal(fx.snapshot.state, 'HUMAN_TAKEOVER');
  assert.equal(arbiter.canForwardClientDisplayCall('console-1'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('console-2'), false);

  for (const tool of ['shell_exec', 'ui_observe', 'ui_screenshot', 'ui_act', 'workspace_files'] as const) {
    const blocked = arbiter.guardMcpTool(tool);
    assert.ok(blocked);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'HUMAN_IN_CONTROL');
    assert.equal(blocked.disposition.delivery, 'not_delivered');
    assert.equal(blocked.disposition.retry, 'reobserve_first');
  }
});

test('handback increments epoch, requests clipboard clear, and invalidates stale refs', () => {
  const arbiter = new InputArbiter();
  const sig0 = arbiter.getEpochSignal();
  const taken = arbiter.takeover('console-1');
  assert.equal(taken.snapshot.epoch, 1);
  assert.equal(sig0.aborted, true);

  const handback = arbiter.handback('console-1');
  assert.equal(handback.clearClipboard, true);
  assert.equal(handback.releaseAllPressedInputs, true);
  assert.equal(handback.snapshot.state, 'AGENT_CONTROL');
  assert.equal(handback.snapshot.epoch, 2);

  const stale = arbiter.guardMcpTool('ui_act', { ref: '@e0:snap1:n2' });
  assert.ok(stale);
  assert.equal(stale.error?.code, 'STALE_EPOCH');

  const staleTakeoverEpoch = arbiter.guardMcpTool('ui_act', { ref: '@e1:snap1:n2' });
  assert.ok(staleTakeoverEpoch);
  assert.equal(staleTakeoverEpoch.error?.code, 'STALE_EPOCH');

  const fresh = arbiter.guardMcpTool('ui_act', { ref: '@e2:snap2:n2' });
  assert.equal(fresh, null);
});

test('unlocked human takeover permits any local human console client while locked takeover stays exclusive', () => {
  const arbiter = new InputArbiter();
  arbiter.takeover('local-console', { locked: false, idleYield: true });
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);

  arbiter.takeover('local-console', { locked: false, idleYield: false });
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);

  arbiter.takeover('mcp-console', { locked: true, idleYield: false });
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), false);
});

test('PAUSED blocks all agent tools while letting the user operate desktop, and pause/resume both bump epoch', () => {
  const arbiter = new InputArbiter();
  const sig0 = arbiter.getEpochSignal();
  const paused = arbiter.pause();
  assert.equal(paused.snapshot.state, 'PAUSED');
  assert.equal(paused.snapshot.epoch, 1);
  assert.equal(sig0.aborted, true);
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), true);
  assert.equal(arbiter.canForwardClientDisplayCall('mcp-console'), true);
  const blocked = arbiter.guardMcpTool('hi0_execute');
  assert.ok(blocked && blocked.error?.code === 'HUMAN_IN_CONTROL');

  const resumed = arbiter.resume();
  assert.equal(resumed.snapshot.state, 'AGENT_CONTROL');
  assert.equal(resumed.snapshot.epoch, 2);
  assert.equal(resumed.releaseAllPressedInputs, true);
  assert.equal(arbiter.canForwardClientDisplayCall('local-console'), false);
});

test('ActivitySessionTracker new_session discards empty placeholder sessions and settles prior running session', async () => {
  const { ActivitySessionTracker } = await import('../src/activity.js');
  const tracker = new ActivitySessionTracker();

  // Simulate pre-declaration peek creating an empty placeholder, followed immediately by new_session
  tracker.peekLiveMeta({ sessionId: 'stdio_1', client: 'antigravity', title: 'Search Hi0 · chart' });
  const declared = tracker.applyDeclaration(
    { action: 'new_session', sessionTitle: 'Live Verification', turnTitle: 'Browse & Chart' },
    { sessionId: 'stdio_1', client: 'antigravity' },
  );
  assert.equal(declared.traceTitle, 'Live Verification');
  const hierarchies = tracker.getLiveHierarchies();
  assert.equal(hierarchies.length, 1, 'Empty pre-declaration placeholder must not leak as orphan session');
  assert.equal(hierarchies[0]?.traceTitle, 'Live Verification');

  // Record a completed step, then start another new_session while previous is still running
  tracker.recordCompletedActivity({
    actionId: 'a1',
    client: 'antigravity',
    sessionId: 'stdio_1',
    tier: 'T0',
    tool: 'hi0_search',
    summary: 'Search Hi0 · chart',
    status: 'ok',
    startedAt: Date.now() - 50,
    finishedAt: Date.now(),
    outputTail: '',
  });
  tracker.peekLiveMeta({ sessionId: 'stdio_1', client: 'antigravity' });
  tracker.applyDeclaration(
    { action: 'new_session', sessionTitle: 'Second Run' },
    { sessionId: 'stdio_1', client: 'antigravity' },
  );
  const afterSecond = tracker.getLiveHierarchies();
  assert.equal(afterSecond.length, 2);
  const prev = afterSecond.find((h) => h.traceTitle === 'Live Verification');
  assert.equal(prev?.turnStatus, 'ok', 'Previous running session must settle when new_session starts');
});

test('ActivitySessionTracker deduplicates identical declared phases and settles earlier running phases', async () => {
  const { ActivitySessionTracker } = await import('../src/activity.js');
  const tracker = new ActivitySessionTracker();

  tracker.applyDeclaration(
    { action: 'new_session', sessionTitle: 'Multi-phase run', phaseTitle: 'Fetch live data' },
    { sessionId: 'stdio_2', client: 'fx' },
  );
  // Duplicate declaration with identical title reuses existing phase instead of duplicating
  tracker.declareLivePhase('Fetch live data', { sessionId: 'stdio_2', client: 'fx' });
  // Advancing to a second phase inside the same script automatically settles the first phase
  tracker.declareLivePhase('Render chart', { sessionId: 'stdio_2', client: 'fx' });

  const mid = tracker.getLiveHierarchies()[0];
  assert.equal(mid?.phases.length, 2, 'Consecutive duplicate phase titles must coalesce');
  assert.equal(mid?.phases[0]?.status, 'ok', 'Earlier declared phase must settle when next phase starts');
  assert.equal(mid?.phases[1]?.status, 'running');

  tracker.recordCompletedActivity({
    actionId: 'a2',
    client: 'fx',
    sessionId: 'stdio_2',
    tier: 'T0',
    tool: 'hi0_execute',
    summary: 'Generate chart',
    status: 'ok',
    startedAt: Date.now() - 200,
    finishedAt: Date.now(),
    outputTail: '',
  });
  const done = tracker.getLiveHierarchies()[0];
  assert.equal(done?.turnStatus, 'ok');
  assert.ok(done?.phases.every((p) => p.status === 'ok'), 'All phases must settle after activity completion');
});
