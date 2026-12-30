import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFxAgent, type FxFetch } from 'libfx/node';
import {
  ManagedSessionStore,
  SqliteDurableWorld,
  WorldHttpError,
  createSqliteDurability,
  encodeLeaseHost,
  openManagedSqliteDb,
} from '../src/index.ts';

const encoder = new TextEncoder();

function makeTextSse(text: string, id = 'chatcmpl_crash_rec'): Response {
  const chunks = [
    {
      id,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    },
    {
      id,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    },
  ];
  const body =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('BLK-01: crash reopen recovers orphaned running fx_world_runs to failed with run_failed event and prevents 409 deadlock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-blk01-crash-reopen-'));
  const dbPath = join(dir, 'managed-agent.sqlite');

  let orphanedSessionId = '';
  let completedRunId = '';
  let pendingRunId = '';

  try {
    // Boot 1: seed shared SQLite DB with an active running session + fx_world_runs row,
    // plus terminal ('completed') and unstarted ('pending') control runs.
    const db1 = openManagedSqliteDb(dbPath);
    const world1 = new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_crash_1' });
    const store1 = new ManagedSessionStore({ db: db1, dbPath, recoverRunningOnOpen: true });

    const session = store1.createSession({ title: 'Active task before crash' });
    orphanedSessionId = session.id;
    store1.updateSession(orphanedSessionId, { status: 'running' });

    const queuedTask = store1.enqueueTask({
      title: 'Running background task',
      prompt: 'Execute durable task',
      priority: 'HIGH',
      sessionId: orphanedSessionId,
    });
    store1.updateQueuedTask(queuedTask.id, { status: 'running', sessionId: orphanedSessionId });

    await world1.events.create(orphanedSessionId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'hi0-managed-agent', workflowName: 'libfx/session' },
    });
    await world1.events.create(orphanedSessionId, { eventType: 'run_started' });

    // Control run 1: already completed (must remain completed with no extra event)
    completedRunId = world1.newSessionId();
    await world1.events.create(completedRunId, { eventType: 'run_created' });
    await world1.events.create(completedRunId, { eventType: 'run_started' });
    await world1.events.create(completedRunId, { eventType: 'run_completed' });

    // Control run 2: pending / never started (must remain pending with no extra event)
    pendingRunId = world1.newSessionId();
    await world1.events.create(pendingRunId, { eventType: 'run_created' });

    // Simulate abrupt process crash (close raw SQLite handle without emitting run_completed/run_failed)
    db1.close();

    // Boot 2: reopen same SQLite DB with a fresh bootId
    const db2 = openManagedSqliteDb(dbPath);
    const world2 = new SqliteDurableWorld({ db: db2, dbPath, bootId: 'boot_recover_2' });
    const store2 = new ManagedSessionStore({ db: db2, dbPath, recoverRunningOnOpen: true });

    try {
      // 1. Orphaned fx_world_runs row is transitioned to 'failed' with gapless slot advancement
      const orphanedRunRow = db2
        .prepare(
          'SELECT status, next_slot, seq_in_band FROM fx_world_runs WHERE run_id = ?',
        )
        .get(orphanedSessionId) as { status: string; next_slot: number; seq_in_band: number };
      assert.equal(orphanedRunRow.status, 'failed');
      assert.equal(orphanedRunRow.next_slot, 4);
      assert.equal(orphanedRunRow.seq_in_band, 1);

      // 2. Corresponding run_failed event is appended with explicit recovery error & reason
      const listed = (await world2.events.list({
        runId: orphanedSessionId,
        pagination: { sortOrder: 'asc', limit: 20 },
      })) as {
        data: Array<{
          eventId: string;
          eventType: string;
          eventData?: Record<string, unknown>;
        }>;
        snapshot: { seq: number; seqInBand: number };
      };
      assert.deepEqual(
        listed.data.map((ev) => ev.eventType),
        ['run_created', 'run_started', 'run_failed'],
      );
      assert.equal(listed.data[2]?.eventId, `evnt_${'3'.padStart(26, '0')}`);
      assert.equal(listed.snapshot.seq, 3);
      assert.equal(listed.snapshot.seqInBand, 1);
      const failureData = listed.data[2]?.eventData;
      assert.ok(failureData, 'Expected run_failed eventData with recovery metadata');
      assert.equal(failureData.reason, 'orphaned_run_recovered');
      assert.equal(failureData.previousStatus, 'running');
      assert.equal(failureData.previousBootId, 'boot_crash_1');
      assert.equal(failureData.recoveredByBootId, 'boot_recover_2');
      const errObj = failureData.error as Record<string, unknown> | undefined;
      assert.equal(errObj?.code, 'CRASH_RECOVERY');
      assert.equal(typeof errObj?.message, 'string');
      assert.ok(String(errObj?.message).length > 0);

      // 3. Control runs were NOT mutated
      const completedRow = db2
        .prepare('SELECT status, next_slot FROM fx_world_runs WHERE run_id = ?')
        .get(completedRunId) as { status: string; next_slot: number };
      assert.equal(completedRow.status, 'completed');
      assert.equal(completedRow.next_slot, 4);

      const pendingRow = db2
        .prepare('SELECT status, next_slot FROM fx_world_runs WHERE run_id = ?')
        .get(pendingRunId) as { status: string; next_slot: number };
      assert.equal(pendingRow.status, 'pending');
      assert.equal(pendingRow.next_slot, 2);

      // 4. managed_sessions & managed_task_queue are consistent with fx_world_runs
      const recoveredSession = store2.getSession(orphanedSessionId);
      assert.equal(recoveredSession?.status, 'idle');
      assert.equal(recoveredSession?.pendingQuestion ?? null, null);
      const tasks = store2.listQueuedTasks();
      assert.equal(tasks[0]?.status, 'failed');

      // 5. Re-starting the recovered run succeeds with ZERO HTTP 409 deadlock
      const restarted = (await world2.events.create(orphanedSessionId, {
        eventType: 'run_started',
      })) as { event: { eventId: string; eventType: string } };
      assert.equal(restarted.event.eventType, 'run_started');
      assert.equal(restarted.event.eventId, `evnt_${'4'.padStart(26, '0')}`);

      // 6. Live duplicate run_started within the SAME running boot still enforces HTTP 409
      assert.throws(
        () => world2.events.create(orphanedSessionId, { eventType: 'run_started' }),
        (err: unknown) => err instanceof WorldHttpError && err.status === 409,
      );

      // 7. Re-failing and reopening a 3rd time is strictly idempotent (zero duplicate run_failed events)
      await world2.events.create(orphanedSessionId, { eventType: 'run_failed' });
    } finally {
      await world2.close();
      store2.close();
      db2.close();
    }

    const db3 = openManagedSqliteDb(dbPath);
    const world3 = new SqliteDurableWorld({ db: db3, dbPath, bootId: 'boot_recover_3' });
    try {
      const listed3 = (await world3.events.list({
        runId: orphanedSessionId,
        pagination: { sortOrder: 'asc', limit: 20 },
      })) as { data: Array<{ eventType: string }> };
      assert.deepEqual(
        listed3.data.map((ev) => ev.eventType),
        ['run_created', 'run_started', 'run_failed', 'run_started', 'run_failed'],
      );
    } finally {
      await world3.close();
      db3.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('BLK-01: real createFxAgent turn succeeds after abrupt crash (both pre-step crash and mid-turn stale lease with rotated fx_session_id)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-blk01-fx-turn-'));
  const dbPath = join(dir, 'fx-turn.sqlite');

  let earlyCrashSessionId = '';
  let leasedSessionId = '';
  let rotatedFxRunId = '';

  try {
    const db1 = openManagedSqliteDb(dbPath);
    const world1 = new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_fx_crash_1' });
    const store1 = new ManagedSessionStore({ db: db1, dbPath, recoverRunningOnOpen: true });

    // Case A: crashed immediately after run_started (zero step_created entries yet)
    const earlySess = store1.createSession({ title: 'Early crash before first step' });
    earlyCrashSessionId = earlySess.id;
    store1.updateSession(earlyCrashSessionId, { status: 'running' });
    await world1.events.create(earlyCrashSessionId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'hi0-managed-agent', workflowName: 'libfx/session' },
    });
    await world1.events.create(earlyCrashSessionId, { eventType: 'run_started' });

    // Case B: crashed mid-turn with a decoupled fx_session_id + active stale lease
    const leasedSess = store1.createSession({ title: 'Rotated session mid-turn crash' });
    leasedSessionId = leasedSess.id;
    rotatedFxRunId = world1.newSessionId();
    store1.rotateFxSessionContext(leasedSessionId, {
      fxSessionId: rotatedFxRunId,
      compactionSummary: 'Prior compacted epoch summary',
      compactedThroughSeq: 0,
    });
    store1.updateSession(leasedSessionId, { status: 'waiting_question' });

    await world1.events.create(rotatedFxRunId, {
      eventType: 'run_created',
      eventData: { deploymentId: 'hi0-managed-agent', workflowName: 'libfx/session' },
    });
    await world1.events.create(rotatedFxRunId, { eventType: 'run_started' });
    await world1.events.create(
      rotatedFxRunId,
      {
        eventType: 'step_created',
        correlationId: 'step_stale_lease',
        eventData: {
          stepName: 'fx.log',
          input: encoder.encode(
            JSON.stringify({
              k: 'lease',
              a: null,
              holder: 'wkr_dead_boot',
              epoch: 1,
              expiresAt: Date.now() + 600_000,
              pid: process.pid,
              host: encodeLeaseHost(hostname(), 'boot_fx_crash_1'),
              bootId: 'boot_fx_crash_1',
            }),
          ),
        },
      },
      { eventCount: 0, inBand: true, expectedSeqInBand: 1 },
    );

    // Simulate crash
    db1.close();

    // Boot 2: open SqliteDurableWorld first (production order); verify BOTH tables recover atomically
    const db2 = openManagedSqliteDb(dbPath);
    const world2 = new SqliteDurableWorld({ db: db2, dbPath, bootId: 'boot_fx_recover_2' });

    try {
      // Even before ManagedSessionStore initializes, both orphaned runs AND their linked managed_sessions
      // were atomically reconciled in the startup SAVEPOINT.
      const earlyRunRow = db2
        .prepare('SELECT status FROM fx_world_runs WHERE run_id = ?')
        .get(earlyCrashSessionId) as { status: string };
      const rotatedRunRow = db2
        .prepare('SELECT status FROM fx_world_runs WHERE run_id = ?')
        .get(rotatedFxRunId) as { status: string };
      assert.equal(earlyRunRow.status, 'failed');
      assert.equal(rotatedRunRow.status, 'failed');

      const earlySessRow = db2
        .prepare('SELECT status FROM managed_sessions WHERE id = ?')
        .get(earlyCrashSessionId) as { status: string };
      const leasedSessRow = db2
        .prepare('SELECT status FROM managed_sessions WHERE id = ?')
        .get(leasedSessionId) as { status: string };
      assert.equal(earlySessRow.status, 'idle');
      assert.equal(leasedSessRow.status, 'idle');

      const store2 = new ManagedSessionStore({ db: db2, dbPath, recoverRunningOnOpen: true });
      const mockFetch: FxFetch = async () => makeTextSse('Turn succeeded after crash recovery.');
      const agent = createFxAgent({
        name: 'hi0-blk01-agent',
        provider: {
          name: 'mock-openai',
          baseUrl: 'https://mock-provider.hi0.invalid/v1',
          modelDefaults: {
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            supportsToolUse: true,
          },
        },
        credentials: () => ({ apiKey: 'test-ephemeral-key' }),
        model: 'mock-gpt',
        fetch: mockFetch,
        handOffOnSigterm: false,
        durability: createSqliteDurability(world2),
      });

      try {
        // Re-running a turn on earlyCrashSessionId triggers libfx createRun() -> run_started with zero 409
        const turnA = agent.session(earlyCrashSessionId).prompt('Continue after early crash');
        let textA = '';
        for await (const ev of turnA) {
          if (ev.type === 'text_delta') textA += ev.delta;
        }
        const resA = await turnA.result;
        assert.equal(resA.stopReason, 'end_turn');
        assert.equal(textA, 'Turn succeeded after crash recovery.');

        // Re-running a turn on rotatedFxRunId takes over lease immediately at epoch 2 with gapless log
        const turnB = agent.session(rotatedFxRunId).prompt('Continue after mid-turn crash');
        let textB = '';
        for await (const ev of turnB) {
          if (ev.type === 'text_delta') textB += ev.delta;
        }
        const resB = await turnB.result;
        assert.equal(resB.stopReason, 'end_turn');
        assert.equal(resB.epoch, 2);
        assert.equal(textB, 'Turn succeeded after crash recovery.');

        assert.equal(store2.getSession(earlyCrashSessionId)?.status, 'idle');
        assert.equal(store2.getSession(leasedSessionId)?.status, 'idle');
      } finally {
        await agent.close();
        store2.close();
      }
    } finally {
      await world2.close();
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('BLK-01: forward-migrates legacy fx_world_runs without boot_id and recovers consistently even if ManagedSessionStore opens first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-blk01-legacy-order-'));
  const dbPath = join(dir, 'legacy.sqlite');
  const legacyRunId = 'wrun_11111111111111111111111111111111';

  try {
    // Seed a pre-BLK-01 DB where fx_world_runs has NO boot_id column
    const rawDb = openManagedSqliteDb(dbPath);
    const storeSeed = new ManagedSessionStore({ db: rawDb, dbPath, recoverRunningOnOpen: false });
    storeSeed.createSession({ id: legacyRunId, title: 'Legacy running session' });
    storeSeed.updateSession(legacyRunId, { status: 'running' });

    rawDb.exec(`
      CREATE TABLE fx_world_runs (
        run_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        deployment_id TEXT NOT NULL DEFAULT 'libfx',
        workflow_name TEXT NOT NULL DEFAULT 'libfx/session',
        spec_version INTEGER,
        next_slot INTEGER NOT NULL DEFAULT 1,
        seq_in_band INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE fx_world_events (
        run_id TEXT NOT NULL,
        slot INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        correlation_id TEXT,
        spec_version INTEGER,
        step_name TEXT,
        input_blob BLOB,
        event_data_json TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, slot),
        UNIQUE (run_id, event_id)
      );
    `);
    const now = Date.now();
    rawDb
      .prepare(
        `INSERT INTO fx_world_runs (run_id, status, spec_version, next_slot, seq_in_band, created_at, updated_at)
         VALUES (?, 'running', 2, 3, 1, ?, ?)`,
      )
      .run(legacyRunId, now, now);
    rawDb
      .prepare(
        `INSERT INTO fx_world_events (run_id, slot, event_id, event_type, spec_version, created_at)
         VALUES (?, 1, ?, 'run_created', 2, ?), (?, 2, ?, 'run_started', 2, ?)`,
      )
      .run(
        legacyRunId,
        `evnt_${'1'.padStart(26, '0')}`,
        now,
        legacyRunId,
        `evnt_${'2'.padStart(26, '0')}`,
        now,
      );
    rawDb.close();

    // Reopen ManagedSessionStore BEFORE SqliteDurableWorld
    const db2 = openManagedSqliteDb(dbPath);
    const store2 = new ManagedSessionStore({ db: db2, dbPath, recoverRunningOnOpen: true });
    try {
      assert.equal(store2.getSession(legacyRunId)?.status, 'idle');
      const runAfterStore = db2
        .prepare('SELECT status, next_slot FROM fx_world_runs WHERE run_id = ?')
        .get(legacyRunId) as { status: string; next_slot: number };
      assert.equal(runAfterStore.status, 'failed');
      assert.equal(runAfterStore.next_slot, 4);

      // Opening SqliteDurableWorld afterwards must migrate boot_id cleanly and be strictly idempotent
      const world2 = new SqliteDurableWorld({ db: db2, dbPath, bootId: 'boot_legacy_2' });
      try {
        const listed = (await world2.events.list({
          runId: legacyRunId,
          pagination: { sortOrder: 'asc', limit: 10 },
        })) as { data: Array<{ eventType: string }> };
        assert.deepEqual(
          listed.data.map((e) => e.eventType),
          ['run_created', 'run_started', 'run_failed'],
        );

        // Starting the run again succeeds with zero 409
        const restarted = (await world2.events.create(legacyRunId, {
          eventType: 'run_started',
        })) as { event: { eventType: string } };
        assert.equal(restarted.event.eventType, 'run_started');
      } finally {
        await world2.close();
      }
    } finally {
      store2.close();
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('BLK-01: startup recovery executes inside a single atomic SAVEPOINT (fault rolls back all tables cleanly) and preserves same-bootId runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hi0-blk01-savepoint-'));
  const dbPath = join(dir, 'atomic.sqlite');

  try {
    const db1 = openManagedSqliteDb(dbPath);
    const world1 = new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_atomic_1' });
    const store1 = new ManagedSessionStore({ db: db1, dbPath, recoverRunningOnOpen: true });

    const sess = store1.createSession({ title: 'Atomic rollback test' });
    store1.updateSession(sess.id, { status: 'running' });
    await world1.events.create(sess.id, { eventType: 'run_created' });
    await world1.events.create(sess.id, { eventType: 'run_started' });

    // Seed orphaned queue delivery + orphaned side-effect intent from boot_atomic_1
    const now = Date.now();
    db1
      .prepare(
        `INSERT INTO fx_world_queue (
           message_id, queue_name, idempotency_key, payload_json,
           status, attempt, available_at, boot_id, created_at, updated_at
         ) VALUES ('msg_atomic_1', '__q', NULL, '{}', 'delivering', 1, ?, 'boot_atomic_1', ?, ?)`,
      )
      .run(now, now, now);
    world1.beginSideEffectIntent({
      intentId: 'intent_atomic_1',
      sessionId: sess.id,
      toolName: 'github_push_branch',
      argsHash: 'hash_a',
      argsSummary: '{}',
    });

    // Same-bootId handle MUST NOT clobber active runs owned by boot_atomic_1
    const sameBootWorld = new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_atomic_1' });
    try {
      const stillRunning = db1
        .prepare('SELECT status FROM fx_world_runs WHERE run_id = ?')
        .get(sess.id) as { status: string };
      assert.equal(stillRunning.status, 'running');
    } finally {
      await sameBootWorld.close();
    }

    // Inject a deterministic SQLite trigger fault on run_failed insert to verify atomic SAVEPOINT rollback
    db1.exec(`
      CREATE TRIGGER fail_recovery_event_insert
      BEFORE INSERT ON fx_world_events
      WHEN NEW.event_type = 'run_failed'
      BEGIN
        SELECT RAISE(ABORT, 'injected_savepoint_fault');
      END;
    `);

    assert.throws(
      () => new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_atomic_fault' }),
      /injected_savepoint_fault/,
    );

    // Every single table must remain untouched because the entire startup recovery rolled back atomically
    assert.equal(
      (db1.prepare('SELECT status FROM fx_world_runs WHERE run_id = ?').get(sess.id) as { status: string })
        .status,
      'running',
    );
    assert.equal(
      (db1.prepare('SELECT status FROM managed_sessions WHERE id = ?').get(sess.id) as { status: string })
        .status,
      'running',
    );
    assert.equal(
      (
        db1
          .prepare("SELECT status FROM fx_world_queue WHERE message_id = 'msg_atomic_1'")
          .get() as { status: string }
      ).status,
      'delivering',
    );
    assert.equal(
      (
        db1
          .prepare("SELECT outcome FROM fx_side_effect_ledger WHERE intent_id = 'intent_atomic_1'")
          .get() as { outcome: string }
      ).outcome,
      'in_flight',
    );

    // Also test a fault occurring during managed_sessions sync AFTER fx_world_runs + fx_world_events wrote
    db1.exec('DROP TRIGGER fail_recovery_event_insert');
    db1.exec(`
      CREATE TRIGGER fail_recovery_session_update
      BEFORE UPDATE ON managed_sessions
      WHEN NEW.status = 'idle'
      BEGIN
        SELECT RAISE(ABORT, 'injected_session_sync_fault');
      END;
    `);

    assert.throws(
      () => new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_atomic_fault_2' }),
      /injected_session_sync_fault/,
    );

    assert.equal(
      (db1.prepare('SELECT status FROM fx_world_runs WHERE run_id = ?').get(sess.id) as { status: string })
        .status,
      'running',
    );
    assert.equal(
      (
        db1
          .prepare("SELECT COUNT(*) AS cnt FROM fx_world_events WHERE run_id = ? AND event_type = 'run_failed'")
          .get(sess.id) as { cnt: number }
      ).cnt,
      0,
    );

    // Remove injected fault and reopen cleanly: all tables recover together atomically
    db1.exec('DROP TRIGGER fail_recovery_session_update');
    const worldRecovered = new SqliteDurableWorld({ db: db1, dbPath, bootId: 'boot_atomic_2' });
    try {
      assert.equal(
        (db1.prepare('SELECT status FROM fx_world_runs WHERE run_id = ?').get(sess.id) as { status: string })
          .status,
        'failed',
      );
      assert.equal(
        (db1.prepare('SELECT status FROM managed_sessions WHERE id = ?').get(sess.id) as { status: string })
          .status,
        'idle',
      );
      assert.equal(
        (
          db1
            .prepare("SELECT status FROM fx_world_queue WHERE message_id = 'msg_atomic_1'")
            .get() as { status: string }
        ).status,
        'pending',
      );
      assert.equal(
        (
          db1
            .prepare("SELECT outcome FROM fx_side_effect_ledger WHERE intent_id = 'intent_atomic_1'")
            .get() as { outcome: string }
        ).outcome,
        'unknown',
      );
    } finally {
      await worldRecovered.close();
      await world1.close();
      store1.close();
      db1.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
