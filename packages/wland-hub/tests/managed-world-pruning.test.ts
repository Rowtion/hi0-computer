import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import {
  ManagedSessionStore,
  SqliteDurableWorld,
  openManagedSqliteDb,
} from '@hi0/managed-agent';
import { createDurableManagedAgentBackend } from '../src/managed-agent-durable-backend.js';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-world-prune-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeOpenAiSseFetch(replyText = 'Done.'): typeof fetch {
  return async () => {
    const sse = [
      `data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(replyText)}},"finish_reason":null}]}`,
      '',
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    return new Response(sse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

function countFxRowsForRun(db: ReturnType<typeof openManagedSqliteDb>, runId: string) {
  return {
    runs: Number(
      (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_runs WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
    ),
    events: Number(
      (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_events WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
    ),
    streams: Number(
      (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_streams WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
    ),
    chunks: Number(
      (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_stream_chunks WHERE run_id = ?').get(runId) as { cnt: number }).cnt,
    ),
  };
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await Promise.resolve(fn()).catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Managed durable backend lifecycle pruning and orphan sweeps', () => {
  it('deletes superseded fx_world_* rows on maybePrepareCleanEpoch while the new epoch resumes normally', async () => {
    const dataDir = makeTempDir('epoch-prune');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('epoch-prune-ws');

    const seedDb = openManagedSqliteDb(dbPath);
    const seedWorld = new SqliteDurableWorld({ db: seedDb, dbPath });
    const seedStore = new ManagedSessionStore({ db: seedDb, dbPath });
    const session = seedStore.createSession({ title: 'Epoch Rotation Prune' });
    const initialFxId = seedWorld.newSessionId();
    seedStore.setFxSessionId(session.id, initialFxId);

    // Seed fx_world_* rows for the initial epoch
    await seedWorld.events.create(initialFxId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'test', workflowName: 'libfx/session' },
    });
    await seedWorld.events.create(initialFxId, {
      eventType: 'step_completed',
      eventData: { stepName: 'prior_step', input: new Uint8Array(256).fill(7) },
    });
    await seedWorld.streams.write(initialFxId, 'output', new Uint8Array(512).fill(9));
    await seedWorld.streams.closeStream(initialFxId, 'output');

    // Seed 12 prior user turns so proactive epoch rotation fires on next turn
    const now = Date.now();
    for (let i = 0; i < 12; i += 1) {
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'user',
        text: `User turn ${i}`,
        createdAt: now - (30 - i * 2) * 1_000,
      });
      seedStore.appendMessage({
        sessionId: session.id,
        role: 'assistant',
        text: `Assistant reply ${i}`,
        createdAt: now - (29 - i * 2) * 1_000,
      });
    }
    await seedWorld.close();
    seedStore.close();
    seedDb.close();

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath, fetchImpl: makeOpenAiSseFetch('Rotated cleanly.') },
    );
    closers.push(() => backend.close());

    await backend.updateProviderConfig({
      activeProvider: 'openai',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-epoch-prune-0001',
    });

    let completed = false;
    const unsub = backend.subscribeEvents((ev) => {
      if (ev.sessionId === session.id && ev.type === 'turn.completed') {
        completed = true;
      }
    });
    closers.push(() => unsub());

    await backend.submitInput(session.id, 'Trigger clean epoch rotation');
    await waitForCondition(() => completed, 5_000, 'turn.completed after epoch rotation');

    await backend.close();

    // Verify superseded fx_session_id has zero rows while the new epoch has active rows
    const verifyDb = openManagedSqliteDb(dbPath);
    try {
      const sessRow = verifyDb
        .prepare('SELECT fx_session_id FROM managed_sessions WHERE id = ?')
        .get(session.id) as { fx_session_id: string };
      assert.ok(sessRow.fx_session_id, 'session should have a new fx_session_id');
      assert.notEqual(
        sessRow.fx_session_id,
        initialFxId,
        'fx_session_id should have rotated to a new epoch',
      );
      assert.deepEqual(
        countFxRowsForRun(verifyDb, initialFxId),
        { runs: 0, events: 0, streams: 0, chunks: 0 },
        'superseded epoch fx_world_* rows must be deleted immediately on rotation',
      );
      const nextCounts = countFxRowsForRun(verifyDb, sessRow.fx_session_id);
      assert.equal(nextCounts.runs, 1, 'new epoch run should exist');
      assert.ok(nextCounts.events > 0, 'new epoch should have recorded events');
    } finally {
      verifyDb.close();
    }
  });

  it('deleteSession leaves zero fx_world_* rows and zero fx_side_effect_ledger rows for deleted session', async () => {
    const dataDir = makeTempDir('delete-session');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const workspaceDir = makeTempDir('delete-session-ws');

    const seedDb = openManagedSqliteDb(dbPath);
    const seedWorld = new SqliteDurableWorld({ db: seedDb, dbPath });
    const seedStore = new ManagedSessionStore({ db: seedDb, dbPath });
    const target = seedStore.createSession({ title: 'Delete Me' });
    const keeper = seedStore.createSession({ title: 'Keep Me' });
    const targetFxId = seedWorld.newSessionId();
    const keeperFxId = seedWorld.newSessionId();
    seedStore.setFxSessionId(target.id, targetFxId);
    seedStore.setFxSessionId(keeper.id, keeperFxId);

    for (const [sid, fxId] of [
      [target.id, targetFxId],
      [keeper.id, keeperFxId],
    ] as const) {
      await seedWorld.events.create(fxId, {
        eventType: 'run_created',
        eventData: { deploymentId: 'test', workflowName: 'libfx/session' },
      });
      await seedWorld.streams.write(fxId, 'output', new Uint8Array(256).fill(5));
      await seedWorld.streams.closeStream(fxId, 'output');
      seedWorld.beginSideEffectIntent({
        intentId: `intent_${sid}`,
        sessionId: sid,
        toolName: 'external_post',
        argsHash: 'hash',
        argsSummary: 'summary',
      });
      seedWorld.recordSideEffectOutcome(`intent_${sid}`, 'returned', { resultSummary: 'done' });
    }
    await seedWorld.close();
    seedStore.close();
    seedDb.close();

    const backend = createDurableManagedAgentBackend(
      {
        tools: [],
        baseDataDir: dataDir,
        getSpaceDir: () => workspaceDir,
        onTurnStarted: () => {},
        onTurnFinished: () => {},
      },
      { dbPath },
    );
    closers.push(() => backend.close());

    const deleted = await backend.deleteSession(target.id);
    assert.equal(deleted, true);
    await backend.close();

    const verifyDb = openManagedSqliteDb(dbPath);
    try {
      assert.deepEqual(countFxRowsForRun(verifyDb, targetFxId), {
        runs: 0,
        events: 0,
        streams: 0,
        chunks: 0,
      });
      const targetLedger = Number(
        (
          verifyDb
            .prepare('SELECT COUNT(*) AS cnt FROM fx_side_effect_ledger WHERE session_id = ?')
            .get(target.id) as { cnt: number }
        ).cnt,
      );
      assert.equal(targetLedger, 0);

      // Active session rows remain intact
      assert.deepEqual(countFxRowsForRun(verifyDb, keeperFxId), {
        runs: 1,
        events: 1,
        streams: 1,
        chunks: 1,
      });
      const keeperLedger = Number(
        (
          verifyDb
            .prepare('SELECT COUNT(*) AS cnt FROM fx_side_effect_ledger WHERE session_id = ?')
            .get(keeper.id) as { cnt: number }
        ).cnt,
      );
      assert.equal(keeperLedger, 1);
    } finally {
      verifyDb.close();
    }
  });

  it('benchmark: bounds DB size, page_count, and exportSqliteSnapshot time across 200 retired epochs and 50 deleted sessions', async () => {
    const dataDir = makeTempDir('benchmark');
    const dbPath = join(dataDir, 'managed-agent.sqlite');
    const snapBeforePath = join(dataDir, 'snapshot-before.sqlite');
    const snapAfterPath = join(dataDir, 'snapshot-after.sqlite');

    const db = openManagedSqliteDb(dbPath);
    const world = new SqliteDurableWorld({ db, dbPath });
    const store = new ManagedSessionStore({ db, dbPath });

    try {
      const oldTs = Date.now() - 60 * 60_000;
      const blob4kb = new Uint8Array(4096).fill(0x5a);
      const eventInput = new Uint8Array(128).fill(0x2b);

      const insRun = db.prepare(
        `INSERT INTO fx_world_runs (run_id, status, next_slot, seq_in_band, created_at, updated_at)
         VALUES (?, 'completed', 51, 51, ?, ?)`,
      );
      const insEvent = db.prepare(
        `INSERT INTO fx_world_events (run_id, slot, event_id, event_type, input_blob, event_data_json, created_at)
         VALUES (?, ?, ?, 'step_completed', ?, '{"ok":true}', ?)`,
      );
      const insStream = db.prepare(
        `INSERT INTO fx_world_streams (run_id, stream_name, next_index, closed, updated_at)
         VALUES (?, 'output', 200, 1, ?)`,
      );
      const insChunk = db.prepare(
        `INSERT INTO fx_world_stream_chunks (run_id, stream_name, chunk_index, is_text, data, created_at)
         VALUES (?, 'output', ?, 0, ?, ?)`,
      );
      const insLedger = db.prepare(
        `INSERT INTO fx_side_effect_ledger (
          intent_id, session_id, tool_name, args_hash, args_summary,
          outcome, boot_id, created_at, updated_at
        ) VALUES (?, ?, 'tool', 'h', 's', 'returned', ?, ?, ?)`,
      );

      // Seed 2 active sessions
      const activeIds: string[] = [];
      for (let a = 0; a < 2; a += 1) {
        const s = store.createSession({ title: `Active ${a}` });
        const fxId = world.newSessionId();
        store.setFxSessionId(s.id, fxId);
        activeIds.push(fxId);
      }

      // Seed 200 retired epochs (50 events + 200 x 4KB chunks each) + 50 deleted sessions + 2 active runs
      const retiredRunIds: string[] = [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const fxId of activeIds) {
          insRun.run(fxId, oldTs, oldTs);
          for (let e = 1; e <= 10; e += 1) {
            insEvent.run(fxId, e, `evnt_${String(e).padStart(26, '0')}`, eventInput, oldTs);
          }
          insStream.run(fxId, oldTs);
          for (let c = 0; c < 10; c += 1) {
            insChunk.run(fxId, c, blob4kb, oldTs);
          }
        }

        for (let r = 0; r < 200; r += 1) {
          const runId = `wrun_retired_${String(r).padStart(20, '0')}`;
          retiredRunIds.push(runId);
          insRun.run(runId, oldTs, oldTs);
          for (let e = 1; e <= 50; e += 1) {
            insEvent.run(runId, e, `evnt_${String(e).padStart(26, '0')}`, eventInput, oldTs);
          }
          insStream.run(runId, oldTs);
          for (let c = 0; c < 200; c += 1) {
            insChunk.run(runId, c, blob4kb, oldTs);
          }
        }

        for (let d = 0; d < 50; d += 1) {
          const runId = `wrun_deleted_${String(d).padStart(20, '0')}`;
          retiredRunIds.push(runId);
          insRun.run(runId, oldTs, oldTs);
          for (let e = 1; e <= 10; e += 1) {
            insEvent.run(runId, e, `evnt_${String(e).padStart(26, '0')}`, eventInput, oldTs);
          }
          insStream.run(runId, oldTs);
          for (let c = 0; c < 20; c += 1) {
            insChunk.run(runId, c, blob4kb, oldTs);
          }
          insLedger.run(`int_del_${d}`, `deleted_session_${d}`, world.bootId, oldTs, oldTs);
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const pageCountBefore = Number(
        (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count,
      );
      const dbSizeBefore = statSync(dbPath).size;

      const t0 = performance.now();
      db.exec(`VACUUM INTO '${snapBeforePath.replace(/'/g, "''")}'`);
      const vacuumBeforeMs = performance.now() - t0;
      const snapSizeBefore = statSync(snapBeforePath).size;

      // Apply orphan sweep in bounded batches until drained
      let totalDeletedRuns = 0;
      let totalDeletedChunks = 0;
      let totalDeletedEvents = 0;
      let hasMore = true;
      while (hasMore) {
        const res = world.pruneOrphanedWorldData({
          maxRunsPerBatch: 100,
          maxRowsPerBatch: 5_000,
          maxBatches: 20,
          incrementalVacuumPages: 5_000,
        });
        totalDeletedRuns += res.deletedRuns;
        totalDeletedChunks += res.deletedStreamChunks;
        totalDeletedEvents += res.deletedEvents;
        hasMore = res.hasMore;
      }
      // Reclaim any remaining free pages via incremental_vacuum
      db.exec('PRAGMA incremental_vacuum');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

      const pageCountAfter = Number(
        (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count,
      );
      const dbSizeAfter = statSync(dbPath).size;

      const t1 = performance.now();
      db.exec(`VACUUM INTO '${snapAfterPath.replace(/'/g, "''")}'`);
      const vacuumAfterMs = performance.now() - t1;
      const snapSizeAfter = statSync(snapAfterPath).size;

      // Verify all retired epochs & deleted sessions dropped to zero while active sessions remain
      assert.equal(totalDeletedRuns, 250);
      assert.equal(totalDeletedEvents, 200 * 50 + 50 * 10);
      assert.equal(totalDeletedChunks, 200 * 200 + 50 * 20);

      const remainingRuns = Number(
        (db.prepare('SELECT COUNT(*) AS cnt FROM fx_world_runs').get() as { cnt: number }).cnt,
      );
      const remainingLedger = Number(
        (db.prepare('SELECT COUNT(*) AS cnt FROM fx_side_effect_ledger').get() as { cnt: number }).cnt,
      );
      assert.equal(remainingRuns, 2, 'only the 2 active sessions should remain in fx_world_runs');
      assert.equal(remainingLedger, 0, 'all deleted-session terminal ledger rows should be gone');

      // Database size, page_count, and snapshot size should shrink by >95%
      assert.ok(
        pageCountAfter < pageCountBefore * 0.05,
        `expected page_count to drop >95% (${pageCountBefore} -> ${pageCountAfter})`,
      );
      assert.ok(
        dbSizeAfter < dbSizeBefore * 0.05,
        `expected db file size to drop >95% (${dbSizeBefore} -> ${dbSizeAfter})`,
      );
      assert.ok(
        snapSizeAfter < snapSizeBefore * 0.05,
        `expected snapshot size to drop >95% (${snapSizeBefore} -> ${snapSizeAfter})`,
      );
      assert.ok(
        vacuumAfterMs < vacuumBeforeMs,
        `expected VACUUM INTO to be faster after pruning (${vacuumBeforeMs.toFixed(1)}ms -> ${vacuumAfterMs.toFixed(1)}ms)`,
      );

      console.info(
        `[benchmark] before: db=${(dbSizeBefore / 1024 / 1024).toFixed(2)}MB pages=${pageCountBefore} snap=${(snapSizeBefore / 1024 / 1024).toFixed(2)}MB vacuum=${vacuumBeforeMs.toFixed(1)}ms | after: db=${(dbSizeAfter / 1024).toFixed(1)}KB pages=${pageCountAfter} snap=${(snapSizeAfter / 1024).toFixed(1)}KB vacuum=${vacuumAfterMs.toFixed(1)}ms`,
      );
    } finally {
      await world.close();
      store.close();
      db.close();
    }
  });
});
