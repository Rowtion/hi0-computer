import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MIN_ORPHAN_RUN_GRACE_MS,
  ManagedSessionStore,
  SqliteDurableWorld,
  openManagedSqliteDb,
  startWorldOrphanSweepScheduler,
} from '../src/index.ts';

async function seedWorldRun(
  world: SqliteDurableWorld,
  runId: string,
  opts: {
    events?: number;
    chunks?: number;
    chunkBytes?: number;
    timestampMs?: number;
  } = {},
): Promise<void> {
  const eventCount = opts.events ?? 3;
  const chunkCount = opts.chunks ?? 2;
  const chunkBytes = opts.chunkBytes ?? 64;

  await world.events.create(runId, {
    eventType: 'run_created',
    eventData: { deploymentId: 'test', workflowName: 'libfx/session' },
  });
  for (let i = 1; i < eventCount; i += 1) {
    await world.events.create(runId, {
      eventType: 'step_completed',
      eventData: { stepName: `step_${i}`, input: new Uint8Array(32).fill(i & 0xff) },
    });
  }
  if (chunkCount > 0) {
    const payload = new Uint8Array(chunkBytes).fill(0x41);
    for (let c = 0; c < chunkCount; c += 1) {
      await world.streams.write(runId, 'output', payload);
    }
    await world.streams.closeStream(runId, 'output');
  }
  if (opts.timestampMs !== undefined) {
    world.db
      .prepare('UPDATE fx_world_runs SET created_at = ?, updated_at = ? WHERE run_id = ?')
      .run(opts.timestampMs, opts.timestampMs, runId);
    world.db
      .prepare('UPDATE fx_world_events SET created_at = ? WHERE run_id = ?')
      .run(opts.timestampMs, runId);
    world.db
      .prepare('UPDATE fx_world_streams SET updated_at = ? WHERE run_id = ?')
      .run(opts.timestampMs, runId);
    world.db
      .prepare('UPDATE fx_world_stream_chunks SET created_at = ? WHERE run_id = ?')
      .run(opts.timestampMs, runId);
  }
}

function countRunRows(db: SqliteDurableWorld['db'], runId: string) {
  const runs = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_runs WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
  );
  const events = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_events WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
  );
  const streams = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_streams WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
  );
  const chunks = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
  );
  return { runs, events, streams, chunks };
}

test('openManagedSqliteDb enables PRAGMA auto_vacuum = INCREMENTAL on new databases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-av-test-'));
  const dbPath = join(dir, 'managed-agent.sqlite');
  const db = openManagedSqliteDb(dbPath);
  try {
    const row = db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number };
    assert.equal(Number(row.auto_vacuum), 2, 'new DB should have auto_vacuum = 2 (INCREMENTAL)');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteRun discards buffered stream chunks and deletes all fx_world_* rows for target run only', async () => {
  const world = new SqliteDurableWorld({
    dbPath: ':memory:',
    streamFlushWindowMs: 80,
    streamFlushMaxBytes: 64 * 1024,
  });

  try {
    const runA = world.newSessionId();
    const runB = world.newSessionId();
    await seedWorldRun(world, runA, { events: 4, chunks: 3 });
    await seedWorldRun(world, runB, { events: 3, chunks: 2 });

    // Buffer an unflushed stream chunk on runA (below streamFlushMaxBytes so timer is pending)
    await world.streams.write(runA, 'live-buffer', 'buffered-chunk-that-must-be-discarded');

    const res = world.deleteRun(runA);
    assert.equal(res.deletedRun, true);
    assert.equal(res.deletedEvents, 4);
    assert.equal(res.deletedStreams, 1);
    assert.equal(res.deletedStreamChunks, 3);

    // Wait longer than streamFlushWindowMs to verify the buffered timer was cancelled
    await new Promise((r) => setTimeout(r, 140));

    assert.deepEqual(countRunRows(world.db, runA), { runs: 0, events: 0, streams: 0, chunks: 0 });
    assert.deepEqual(countRunRows(world.db, runB), { runs: 1, events: 3, streams: 1, chunks: 2 });
  } finally {
    await world.close();
  }
});

test('deleteSideEffectsForSession removes ledger rows for target session only', async () => {
  const world = new SqliteDurableWorld({ dbPath: ':memory:' });
  try {
    world.beginSideEffectIntent({
      intentId: 'int_a_1',
      sessionId: 'sess_a',
      toolName: 'send_email',
      argsHash: 'h1',
      argsSummary: 'a1',
    });
    world.recordSideEffectOutcome('int_a_1', 'returned', { resultSummary: 'ok' });

    world.beginSideEffectIntent({
      intentId: 'int_a_2',
      sessionId: 'sess_a',
      toolName: 'send_email',
      argsHash: 'h2',
      argsSummary: 'a2',
    });
    world.recordSideEffectOutcome('int_a_2', 'unknown', { errorMessage: 'crash' });

    world.beginSideEffectIntent({
      intentId: 'int_b_1',
      sessionId: 'sess_b',
      toolName: 'send_email',
      argsHash: 'h3',
      argsSummary: 'b1',
    });

    const deleted = world.deleteSideEffectsForSession('sess_a');
    assert.equal(deleted, 2);
    assert.equal(world.listSideEffectIntents({ sessionId: 'sess_a' }).length, 0);
    assert.equal(world.listSideEffectIntents({ sessionId: 'sess_b' }).length, 1);
  } finally {
    await world.close();
  }
});

test('ManagedSessionStore.deleteSession cleans fx_world_* and fx_side_effect_ledger on shared DB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-store-del-'));
  const dbPath = join(dir, 'managed-agent.sqlite');
  const db = openManagedSqliteDb(dbPath);
  const world = new SqliteDurableWorld({ db, dbPath });
  const store = new ManagedSessionStore({ db, dbPath });

  try {
    const sessDeleted = store.createSession({ title: 'To Delete' });
    const rotatedFxId = world.newSessionId();
    store.setFxSessionId(sessDeleted.id, rotatedFxId);
    await seedWorldRun(world, rotatedFxId, { events: 5, chunks: 4 });
    world.beginSideEffectIntent({
      intentId: 'int_del_1',
      sessionId: sessDeleted.id,
      toolName: 'post_msg',
      argsHash: 'hd1',
      argsSummary: 'd1',
    });
    world.recordSideEffectOutcome('int_del_1', 'returned');

    const sessActive = store.createSession({ title: 'Active' });
    const activeFxId = world.newSessionId();
    store.setFxSessionId(sessActive.id, activeFxId);
    await seedWorldRun(world, activeFxId, { events: 3, chunks: 2 });
    world.beginSideEffectIntent({
      intentId: 'int_act_1',
      sessionId: sessActive.id,
      toolName: 'post_msg',
      argsHash: 'ha1',
      argsSummary: 'a1',
    });

    const ok = store.deleteSession(sessDeleted.id);
    assert.equal(ok, true);
    assert.deepEqual(countRunRows(db, rotatedFxId), { runs: 0, events: 0, streams: 0, chunks: 0 });
    assert.equal(world.listSideEffectIntents({ sessionId: sessDeleted.id }).length, 0);

    // Active session untouched
    assert.deepEqual(countRunRows(db, activeFxId), { runs: 1, events: 3, streams: 1, chunks: 2 });
    assert.equal(world.listSideEffectIntents({ sessionId: sessActive.id }).length, 1);
  } finally {
    await world.close();
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneOrphanedWorldData enforces grace window, protects active runs and in_flight/unknown intents, and prunes stale data in batches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-prune-test-'));
  const dbPath = join(dir, 'managed-agent.sqlite');
  const db = openManagedSqliteDb(dbPath);
  const world = new SqliteDurableWorld({ db, dbPath });
  const store = new ManagedSessionStore({ db, dbPath });

  try {
    const now = Date.now();
    const oldTs = now - 30 * 60_000; // 30m ago
    const veryOldTs = now - 10 * 24 * 60 * 60_000; // 10 days ago
    const recentTs = now - 10_000; // 10s ago (inside 60s min grace window)

    // 1. Active session with explicit fx_session_id (old timestamp, must NEVER be deleted)
    const activeRotated = store.createSession({ title: 'Active Rotated' });
    const activeRotatedFxId = world.newSessionId();
    store.setFxSessionId(activeRotated.id, activeRotatedFxId);
    await seedWorldRun(world, activeRotatedFxId, { events: 3, chunks: 2, timestampMs: oldTs });

    // 2. Active session with NULL fx_session_id (uses session.id as run_id, old timestamp, must NEVER be deleted)
    const activeUnrotated = store.createSession({ title: 'Active Unrotated' });
    await seedWorldRun(world, activeUnrotated.id, { events: 2, chunks: 1, timestampMs: oldTs });

    // 3. Recent ephemeral sidecar run (not in managed_sessions, 10s old -> protected by MIN_ORPHAN_RUN_GRACE_MS)
    const recentSidecarRun = world.newSessionId();
    await seedWorldRun(world, recentSidecarRun, { events: 2, chunks: 1, timestampMs: recentTs });

    // 4. Expired orphaned runs (not in managed_sessions, 30m old -> MUST be deleted)
    const orphan1 = world.newSessionId();
    const orphan2 = world.newSessionId();
    await seedWorldRun(world, orphan1, { events: 4, chunks: 5, chunkBytes: 4096, timestampMs: oldTs });
    await seedWorldRun(world, orphan2, { events: 3, chunks: 4, chunkBytes: 4096, timestampMs: oldTs });

    // 5. Queue rows: old completed, old failed, recent completed, old pending, old delivering
    const insertQueue = db.prepare(
      `INSERT INTO fx_world_queue (
        message_id, queue_name, idempotency_key, payload_json,
        status, attempt, available_at, boot_id, created_at, updated_at
      ) VALUES (?, 'q', NULL, '{}', ?, 1, ?, NULL, ?, ?)`,
    );
    insertQueue.run('msg_old_completed', 'completed', oldTs, oldTs, oldTs);
    insertQueue.run('msg_old_failed', 'failed', oldTs, oldTs, oldTs);
    insertQueue.run('msg_recent_completed', 'completed', recentTs, recentTs, recentTs);
    insertQueue.run('msg_old_pending', 'pending', oldTs, oldTs, oldTs);
    insertQueue.run('msg_old_delivering', 'delivering', oldTs, oldTs, oldTs);

    // 6. Side-effect ledger rows
    const insertLedger = db.prepare(
      `INSERT INTO fx_side_effect_ledger (
        intent_id, session_id, tool_name, args_hash, args_summary,
        outcome, boot_id, result_summary, error_message, created_at, updated_at
      ) VALUES (?, ?, 'tool', 'h', 's', ?, ?, NULL, NULL, ?, ?)`,
    );
    // Eligible: stale terminal returned for deleted session (older than grace window)
    insertLedger.run('se_deleted_returned', 'deleted_sess_1', 'returned', world.bootId, oldTs, oldTs);
    // Protected: recent terminal returned for unreferenced session (inside grace window)
    insertLedger.run('se_recent_unreferenced_returned', 'ephemeral_sess_1', 'returned', world.bootId, recentTs, recentTs);
    // Eligible: terminal not_executed older than 7d TTL on active session
    insertLedger.run('se_expired_not_exec', activeRotated.id, 'not_executed', world.bootId, veryOldTs, veryOldTs);
    // Protected: recent returned on active session
    insertLedger.run('se_active_recent_returned', activeRotated.id, 'returned', world.bootId, recentTs, recentTs);
    // Protected: in_flight (even if very old and on deleted session!)
    insertLedger.run('se_in_flight_old', 'deleted_sess_2', 'in_flight', world.bootId, veryOldTs, veryOldTs);
    // Protected: unknown crash-recovery intent (even if very old and on deleted session!)
    insertLedger.run('se_unknown_old', 'deleted_sess_3', 'unknown', world.bootId, veryOldTs, veryOldTs);

    // Pass orphanRunGraceMs: 0 to prove MIN_ORPHAN_RUN_GRACE_MS floor is strictly enforced
    assert.ok(MIN_ORPHAN_RUN_GRACE_MS >= 60_000);
    const res = world.pruneOrphanedWorldData({
      now,
      orphanRunGraceMs: 0,
      queueRetentionMs: 15 * 60_000,
      sideEffectLedgerTtlMs: 7 * 24 * 60 * 60_000,
      maxRunsPerBatch: 1,
      maxRowsPerBatch: 100,
      maxBatches: 10,
      incrementalVacuumPages: 64,
    });

    assert.equal(res.deletedRuns, 2);
    assert.equal(res.deletedEvents, 7);
    assert.equal(res.deletedStreams, 2);
    assert.equal(res.deletedStreamChunks, 9);
    assert.equal(res.deletedQueueRows, 2);
    assert.equal(res.deletedSideEffectRows, 2);
    assert.equal(res.hasMore, false);
    assert.equal(res.batchesRun >= 2, true, 'maxRunsPerBatch=1 should split across multiple batches');

    // Orphans are gone
    assert.deepEqual(countRunRows(db, orphan1), { runs: 0, events: 0, streams: 0, chunks: 0 });
    assert.deepEqual(countRunRows(db, orphan2), { runs: 0, events: 0, streams: 0, chunks: 0 });

    // Active and recent ephemeral runs are preserved
    assert.deepEqual(countRunRows(db, activeRotatedFxId), { runs: 1, events: 3, streams: 1, chunks: 2 });
    assert.deepEqual(countRunRows(db, activeUnrotated.id), { runs: 1, events: 2, streams: 1, chunks: 1 });
    assert.deepEqual(countRunRows(db, recentSidecarRun), { runs: 1, events: 2, streams: 1, chunks: 1 });

    // Queue: only old terminal rows removed
    const remainingQueueIds = (
      db.prepare('SELECT message_id FROM fx_world_queue ORDER BY message_id').all() as Array<{
        message_id: string;
      }>
    ).map((r) => r.message_id);
    assert.deepEqual(remainingQueueIds, [
      'msg_old_delivering',
      'msg_old_pending',
      'msg_recent_completed',
    ]);

    // Side-effect ledger: in_flight, unknown, and recent active returned remain untouched
    const remainingIntentIds = (
      db.prepare('SELECT intent_id FROM fx_side_effect_ledger ORDER BY intent_id').all() as Array<{
        intent_id: string;
      }>
    ).map((r) => r.intent_id);
    assert.deepEqual(remainingIntentIds, [
      'se_active_recent_returned',
      'se_in_flight_old',
      'se_recent_unreferenced_returned',
      'se_unknown_old',
    ]);
  } finally {
    await world.close();
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneOrphanedWorldData caps child row deletions per batch and reclaims pages via incremental_vacuum', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-prune-batch-'));
  const dbPath = join(dir, 'managed-agent.sqlite');
  const db = openManagedSqliteDb(dbPath);
  const world = new SqliteDurableWorld({ db, dbPath });

  try {
    const oldTs = Date.now() - 60 * 60_000;
    const bigOrphan = world.newSessionId();
    await seedWorldRun(world, bigOrphan, {
      events: 20,
      chunks: 120,
      chunkBytes: 4096,
      timestampMs: oldTs,
    });

    const pagesBefore = Number(
      (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count,
    );
    assert.ok(pagesBefore > 100, `expected >100 pages before prune, got ${pagesBefore}`);

    // First call capped at 1 batch of 50 child rows -> partial progress, run still present, hasMore = true
    const first = world.pruneOrphanedWorldData({
      maxRunsPerBatch: 10,
      maxRowsPerBatch: 50,
      maxBatches: 1,
      incrementalVacuumPages: 64,
    });
    assert.equal(first.batchesRun, 1);
    assert.equal(first.deletedStreamChunks, 50);
    assert.equal(first.deletedRuns, 0);
    assert.equal(first.hasMore, true);

    // Drain remaining batches
    const second = world.pruneOrphanedWorldData({
      maxRunsPerBatch: 10,
      maxRowsPerBatch: 50,
      maxBatches: 10,
      incrementalVacuumPages: 256,
    });
    assert.equal(second.deletedRuns, 1);
    assert.equal(second.hasMore, false);
    assert.equal(second.vacuumedPages, true);
    assert.deepEqual(countRunRows(db, bigOrphan), { runs: 0, events: 0, streams: 0, chunks: 0 });

    const pagesAfter = Number(
      (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count,
    );
    assert.ok(
      pagesAfter < pagesBefore / 2,
      `expected incremental_vacuum to shrink page_count from ${pagesBefore} to <${pagesBefore / 2}, got ${pagesAfter}`,
    );
  } finally {
    await world.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startWorldOrphanSweepScheduler runs deferred startup sweep, honors shouldSkip, and stops cleanly', async () => {
  let runs = 0;
  let paused = false;
  const stop = startWorldOrphanSweepScheduler({
    startupDelayMs: 25,
    intervalMs: 1_000,
    shouldSkip: () => paused,
    runSweep: () => {
      runs += 1;
    },
  });

  try {
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(runs, 1);
    paused = true;
    stop();
  } finally {
    stop();
  }
});
