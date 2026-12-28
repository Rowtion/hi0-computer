import assert from 'node:assert/strict';
import test from 'node:test';
import type { ManagedMessage, ManagedSessionDetail } from '@hi0/protocol';
import {
  HumanInputCallbackCoordinator,
  readPersistedDevTelemetryEnabled,
  writePersistedDevTelemetryEnabled,
} from '../src/managed-agent/human-input-coordinator';
import {
  getStableMessageRowKey,
  reconcileOptimisticMessage,
  sharedThreadStateLedger,
  ThreadStateLedger,
  type LedgerManagedMessage,
  type ThreadResetBroadcast,
} from '../src/managed-agent/thread-state-ledger';
import {
  applyManagedEventsToStoreForTest,
  fetchManagedSessionDetail,
  getManagedAgentSnapshot,
  resetManagedAgentStoreForTest,
} from '../src/managed-agent/useManagedAgent';

function makeDetail(
  id: string,
  status: ManagedSessionDetail['status'],
  messages: LedgerManagedMessage[],
  updatedAt = 1_000,
): ManagedSessionDetail {
  return {
    id,
    title: 'Main',
    agentId: 'hi0-agent',
    provider: 'gemini',
    model: 'gemini-4-neon',
    status,
    createdAt: 500,
    updatedAt,
    messages,
  };
}

function makeMsg(id: string, role: ManagedMessage['role'], text: string, createdAt: number): LedgerManagedMessage {
  return { id, sessionId: 'sess_1', role, text, createdAt };
}

test('Alma ThreadStateLedger protects active streaming turns from stale polls, requires tombstones or newer requestedAt for deletion, preserves optimisticId keys, and tags resets with reason="reset"', () => {
  const ledger = new ThreadStateLedger();
  const resets: ThreadResetBroadcast[] = [];
  ledger.onReset((ev) => resets.push(ev));

  // 1. Optimistic message reconciliation preserves stable `optimisticId` key across server confirmation!
  const localMsg = makeMsg('local_user_100', 'user', 'Build dashboard', 100);
  const serverConfirmed = makeMsg('msg_srv_1', 'user', 'Build dashboard', 101);
  const reconciled = reconcileOptimisticMessage([localMsg], serverConfirmed);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0]?.id, 'msg_srv_1');
  assert.equal(reconciled[0]?.optimisticId, 'local_user_100');
  assert.equal(getStableMessageRowKey(reconciled[0]!), 'local_user_100');

  // 2. Active streaming turn immunity: stale poll (`status: 'idle'`, missing live msg) must NOT clobber stream!
  ledger.setStreaming('sess_1', true, 2_000);
  const prevStreaming = makeDetail(
    'sess_1',
    'running',
    [reconciled[0]!, makeMsg('msg_live_2', 'assistant', 'Working on it...', 2_000)],
    2_000,
  );
  const stalePoll = makeDetail('sess_1', 'idle', [serverConfirmed], 1_500);
  const mergedWhileStreaming = ledger.reconcile(prevStreaming, stalePoll, {
    source: 'poll',
    requestedAt: 2_500,
  });
  assert.equal(
    mergedWhileStreaming.status,
    'running',
    'Polling snapshot must never overwrite an active streaming turn status',
  );
  assert.equal(
    mergedWhileStreaming.messages.length,
    2,
    'Polling snapshot must never drop live messages while streaming',
  );
  assert.equal(
    getStableMessageRowKey(mergedWhileStreaming.messages[0] as LedgerManagedMessage),
    'local_user_100',
    'Stable optimisticId key must survive subsequent server reconciliations',
  );

  // 3. Deletion guard after streaming completes:
  //    (a) Stale poll (`requestedAt <= lastLiveWriteAt`) must NOT delete `msg_live_2`!
  ledger.setStreaming('sess_1', false, 2_100);
  const afterStalePoll = ledger.reconcile(mergedWhileStreaming, stalePoll, {
    source: 'poll',
    requestedAt: 1_900,
  });
  assert.equal(afterStalePoll.messages.length, 2, 'Poll older than lastLiveWriteAt must not delete messages');

  //    (b) Explicit tombstone removes `msg_live_2` cleanly
  ledger.tombstoneMessage('sess_1', 'msg_live_2');
  const afterTombstone = ledger.reconcile(afterStalePoll, stalePoll, {
    source: 'poll',
    requestedAt: 1_950,
  });
  assert.equal(afterTombstone.messages.length, 1);
  assert.equal(afterTombstone.messages[0]?.id, 'msg_srv_1');

  //    (c) Server-newer poll (`requestedAt > lastLiveWriteAt`) after live writes quiesce honors server deletion
  const withMsg3 = makeDetail(
    'sess_1',
    'idle',
    [serverConfirmed, makeMsg('msg_live_3', 'assistant', 'Deleted later', 2_050)],
    2_050,
  );
  ledger.recordLiveWrite('sess_1', 2_050);
  const afterNewerPoll = ledger.reconcile(withMsg3, stalePoll, {
    source: 'poll',
    requestedAt: 3_000,
  });
  assert.equal(afterNewerPoll.messages.length, 1);

  // 4. Explicit reset broadcast carries strictly `reason: 'reset'`
  const resetEv = ledger.broadcastReset('sess_1', 4_000);
  assert.equal(resetEv.type, 'thread.reset');
  assert.equal(resetEv.reason, 'reset');
  assert.equal(resetEv.sessionId, 'sess_1');
  assert.equal(resets.length, 1);
});

test('Termdock HumanInputCallbackCoordinator suspends heartbeats during typing/Tab completion, queues callbacks in FIFO order with coalescing, and preserves focus on ArrowDown/Tab/Escape', () => {
  let nowMs = 10_000;
  const coord = new HumanInputCallbackCoordinator({
    typingYieldMs: 750,
    tabCompletionYieldMs: 1_500,
    now: () => nowMs,
  });
  const executed: string[] = [];

  // Idle -> callback runs immediately
  assert.equal(coord.isHeartbeatSuspended(), false);
  assert.equal(
    coord.enqueueCallback('cb_idle', () => executed.push('idle')),
    'executed',
  );
  assert.deepEqual(executed, ['idle']);

  // User starts typing -> heartbeats suspended & callbacks queue instead of interrupting!
  const typeDecision = coord.noteKeyDown({ key: 'a' });
  assert.equal(typeDecision.yieldBackground, true);
  assert.equal(typeDecision.preserveFocus, true);
  assert.equal(coord.isHeartbeatSuspended(), true);

  // User presses Tab -> enters Tab completion mode & ArrowDown preserves focus
  const tabDecision = coord.noteKeyDown({ key: 'Tab' });
  assert.equal(tabDecision.tabCompletionActive, true);
  assert.equal(tabDecision.preserveFocus, true);
  const downDecision = coord.noteKeyDown({ key: 'ArrowDown' });
  assert.equal(downDecision.preserveFocus, true);
  assert.equal(downDecision.tabCompletionActive, true);

  // Agent fires heartbeats (coalesced) + distinct notification while human is navigating completion
  assert.equal(
    coord.enqueueCallback('hb_1', () => executed.push('hb_1'), { coalesceKey: 'heartbeat' }),
    'queued',
  );
  assert.equal(
    coord.enqueueCallback('hb_2', () => executed.push('hb_2'), { coalesceKey: 'heartbeat' }),
    'queued',
  );
  assert.equal(
    coord.enqueueCallback('toast_1', () => executed.push('toast_1')),
    'queued',
  );
  assert.equal(coord.pendingCallbackCount, 2, 'Duplicate heartbeat callbacks must coalesce cleanly');
  assert.deepEqual(executed, ['idle'], 'Queued callbacks must wait until current human turn ends');

  // Escape closes Tab completion without stealing focus; Enter commits & flushes FIFO queue!
  const escDecision = coord.noteKeyDown({ key: 'Escape' });
  assert.equal(escDecision.preserveFocus, true);
  assert.equal(escDecision.tabCompletionActive, false);

  coord.noteKeyDown({ key: 'Enter' });
  assert.equal(coord.isHeartbeatSuspended(), false);
  assert.deepEqual(executed, ['idle', 'hb_2', 'toast_1']);

  coord.dispose();
});

test('Developer telemetry preference defaults strictly to false', () => {
  const store = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    },
  });
  try {
    assert.equal(readPersistedDevTelemetryEnabled(), false);
    writePersistedDevTelemetryEnabled(true);
    assert.equal(readPersistedDevTelemetryEnabled(), true);
    writePersistedDevTelemetryEnabled(false);
    assert.equal(readPersistedDevTelemetryEnabled(), false);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
  }
});

test('useManagedAgent + sharedThreadStateLedger protects active stream on stale poll and clears streaming on turn.failed', async () => {
  resetManagedAgentStoreForTest();
  try {
    const sid = 'sess_live_integ';
    const baseTime = Date.now();
    applyManagedEventsToStoreForTest([
      {
        seq: 1,
        type: 'turn.started',
        sessionId: sid,
        timestamp: baseTime,
        userMessage: {
          id: 'u_live_1',
          sessionId: sid,
          role: 'user',
          text: 'Run report',
          createdAt: baseTime,
        },
      },
      {
        seq: 2,
        type: 'text.delta',
        sessionId: sid,
        timestamp: baseTime + 10,
        delta: 'Working on report...',
      },
    ]);

    assert.equal(sharedThreadStateLedger.isStreaming(sid), true);
    assert.ok(getManagedAgentSnapshot().streamingBySession[sid]);

    // Stale server poll returning status='idle' MUST NOT clear active streaming state
    const staleDetail = makeDetail(sid, 'idle', [], baseTime - 500);
    await fetchManagedSessionDetail(sid, async () =>
      new Response(JSON.stringify({ ok: true, session: staleDetail }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const afterStalePoll = getManagedAgentSnapshot();
    assert.equal(afterStalePoll.sessionDetails[sid]?.status, 'running');
    assert.ok(
      afterStalePoll.streamingBySession[sid],
      'Stale poll during active stream must preserve streamingBySession entry',
    );

    // turn.failed MUST release streaming immunity in sharedThreadStateLedger
    applyManagedEventsToStoreForTest([
      {
        seq: 3,
        type: 'turn.failed',
        sessionId: sid,
        timestamp: baseTime + 50,
        error: 'upstream timeout',
      },
    ]);
    assert.equal(
      sharedThreadStateLedger.isStreaming(sid),
      false,
      'turn.failed must clear streaming flag so session is never stuck in permanent stream immunity',
    );
  } finally {
    resetManagedAgentStoreForTest();
  }
});
