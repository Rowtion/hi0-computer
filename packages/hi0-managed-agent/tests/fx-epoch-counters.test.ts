import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ManagedSessionStore,
  openManagedSqliteDb,
  type ManagedSessionFxContext,
  type ManagedSessionFxMetadata,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-epoch-counters-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('ManagedSessionStore materialized epoch counters & scalar metadata reads', () => {
  it('backfills legacy databases idempotently with exact parity for user, assistant, sidecar, malformed traces, and rotated epochs', () => {
    const dir = makeTempDir('legacy-backfill');
    const dbPath = join(dir, 'legacy.sqlite');

    // 1. Seed a legacy DB missing image_step_count and epoch_* columns
    const legacyDb = openManagedSqliteDb(dbPath);
    legacyDb.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        last_message_preview TEXT,
        pending_question_json TEXT,
        fx_session_id TEXT,
        compaction_summary TEXT,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        compacted_through_seq INTEGER NOT NULL DEFAULT 0,
        fx_epoch_started_at INTEGER,
        last_turn_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE managed_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        thought TEXT,
        mode TEXT,
        is_sidecar INTEGER NOT NULL DEFAULT 0,
        tool_traces_json TEXT,
        stop_reason TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT INTO agents (id, name, description, system_prompt, is_builtin, created_at, updated_at)
      VALUES ('default-operator', 'Hi0 Operator', 'desc', '', 1, 1000, 1000);

      -- Session 1: active epoch with user, assistant image tools, screenshot traces, sidecar, and malformed JSON
      INSERT INTO managed_sessions (
        id, agent_id, title, status, provider, model, fx_session_id,
        compaction_summary, compaction_count, compacted_through_seq,
        fx_epoch_started_at, last_turn_prompt_tokens, created_at, updated_at
      ) VALUES (
        'sess_active', 'default-operator', 'Active', 'idle', 'openai', 'gpt-4o', 'fx_active_1',
        'prev summary', 1, 0, 1100, 15000, 1000, 1200
      );

      -- Session 2: rotated epoch (compacted_through_seq = 7) with pre-watermark & post-watermark rows
      INSERT INTO managed_sessions (
        id, agent_id, title, status, provider, model, fx_session_id,
        compaction_summary, compaction_count, compacted_through_seq,
        fx_epoch_started_at, last_turn_prompt_tokens, created_at, updated_at
      ) VALUES (
        'sess_rotated', 'default-operator', 'Rotated', 'idle', 'openai', 'gpt-4o', 'fx_rot_2',
        'rotated summary', 2, 7, 5000, 3200, 2000, 5100
      );

      -- Session 3: empty epoch (no messages after watermark)
      INSERT INTO managed_sessions (
        id, agent_id, title, status, provider, model, fx_session_id,
        compaction_summary, compaction_count, compacted_through_seq,
        fx_epoch_started_at, last_turn_prompt_tokens, created_at, updated_at
      ) VALUES (
        'sess_empty', 'default-operator', 'Empty', 'idle', 'openai', 'gpt-4o', NULL,
        NULL, 0, 0, NULL, 0, 3000, 3500
      );
    `);

    const insertMsg = legacyDb.prepare(
      `INSERT INTO managed_messages (id, session_id, role, text, is_sidecar, tool_traces_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    // sess_active messages (seq 1..5)
    insertMsg.run('m1', 'sess_active', 'user', 'turn 1', 0, null, 1300);
    insertMsg.run(
      'm2',
      'sess_active',
      'assistant',
      'reply 1',
      0,
      JSON.stringify([
        { toolName: 'hi0_screenshot' }, // +1 (image-bearing tool)
        { toolName: 'hi0_execute', screenshots: [{ id: 's1' }] }, // +1 (single step, both match)
        { toolName: 'custom_tool', screenshots: [{ id: 's2' }] }, // +1 (screenshots.length > 0)
        { toolName: 'bash', screenshots: [] }, // +0
      ]),
      1400,
    );
    // Sidecar user message with image tool & latest timestamp: must NOT increment turn/image counts, MUST update lastActivityAt
    insertMsg.run(
      'm3',
      'sess_active',
      'user',
      'sidecar question',
      1,
      JSON.stringify([{ toolName: 'hi0_artifact_check' }]),
      9999,
    );
    // Malformed tool_traces_json: must be ignored gracefully
    insertMsg.run('m4', 'sess_active', 'assistant', 'bad json', 0, '{not valid json', 1500);
    insertMsg.run('m5', 'sess_active', 'user', 'turn 2', 0, null, 1600);

    // sess_rotated messages: seq 6..7 before/at watermark (7), seq 8..9 after watermark
    insertMsg.run('r1', 'sess_rotated', 'user', 'old turn', 0, null, 2100);
    insertMsg.run(
      'r2',
      'sess_rotated',
      'assistant',
      'old img',
      0,
      JSON.stringify([{ toolName: 'hi0_screenshot' }, { toolName: 'hi0_artifact_check' }]),
      2200,
    );
    insertMsg.run('r3', 'sess_rotated', 'user', 'new epoch turn', 0, null, 5200);
    insertMsg.run(
      'r4',
      'sess_rotated',
      'assistant',
      'new epoch img',
      0,
      JSON.stringify([{ toolName: 'hi0_artifact_check' }]),
      5300,
    );
    legacyDb.close();

    // 2. Open with ManagedSessionStore — triggers additive migration + one-time backfill
    const store1 = new ManagedSessionStore({ dbPath });
    try {
      const expectedActive: ManagedSessionFxContext = {
        sessionId: 'sess_active',
        fxSessionId: 'fx_active_1',
        compactionSummary: 'prev summary',
        compactionCount: 1,
        compactedThroughSeq: 0,
        fxEpochStartedAt: 1100,
        lastTurnPromptTokens: 15000,
        lastActivityAt: 9999,
        epochTurnCount: 2,
        epochImageStepCount: 3,
      };
      assert.deepEqual(store1.getFxSessionContext('sess_active'), expectedActive);

      const expectedRotated: ManagedSessionFxContext = {
        sessionId: 'sess_rotated',
        fxSessionId: 'fx_rot_2',
        compactionSummary: 'rotated summary',
        compactionCount: 2,
        compactedThroughSeq: 7,
        fxEpochStartedAt: 5000,
        lastTurnPromptTokens: 3200,
        lastActivityAt: 5300,
        epochTurnCount: 1,
        epochImageStepCount: 1,
      };
      assert.deepEqual(store1.getFxSessionContext('sess_rotated'), expectedRotated);

      const expectedEmpty: ManagedSessionFxContext = {
        sessionId: 'sess_empty',
        fxSessionId: 'sess_empty',
        compactionSummary: null,
        compactionCount: 0,
        compactedThroughSeq: 0,
        fxEpochStartedAt: 3000,
        lastTurnPromptTokens: 0,
        lastActivityAt: 3500,
        epochTurnCount: 0,
        epochImageStepCount: 0,
      };
      assert.deepEqual(store1.getFxSessionContext('sess_empty'), expectedEmpty);

      // Verify migration key was written
      const migrationRow = store1.db
        .prepare("SELECT value FROM managed_settings WHERE key = 'epoch_counters_materialized_version'")
        .get() as { value?: string } | undefined;
      assert.equal(migrationRow?.value, '1');

      // Verify getFxSessionMetadata returns exact scalar fields
      const meta: ManagedSessionFxMetadata | null = store1.getFxSessionMetadata('sess_active');
      assert.deepEqual(meta, {
        sessionId: 'sess_active',
        fxSessionId: 'fx_active_1',
        compactionSummary: 'prev summary',
        compactionCount: 1,
        compactedThroughSeq: 0,
        fxEpochStartedAt: 1100,
        lastTurnPromptTokens: 15000,
        updatedAt: 1200,
      });
    } finally {
      store1.close();
    }

    // 3. Reopen DB and verify backfill does not re-scan/re-parse tool_traces_json
    const origJsonParse = JSON.parse;
    let traceParseCalls = 0;
    JSON.parse = ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
      if (typeof text === 'string' && text.includes('hi0_screenshot')) {
        traceParseCalls += 1;
      }
      return origJsonParse(text, reviver);
    }) as typeof JSON.parse;

    const store2 = new ManagedSessionStore({ dbPath });
    try {
      assert.equal(traceParseCalls, 0, 'Backfill must be idempotent and skip re-parsing on reopen');
      assert.equal(store2.getFxSessionContext('sess_active')?.epochImageStepCount, 3);
      assert.equal(store2.getFxSessionContext('sess_rotated')?.epochTurnCount, 1);
    } finally {
      JSON.parse = origJsonParse;
      store2.close();
    }
  });

  it('maintains exact epoch counters on appendMessage (including sidecar & updateSessionPreview:false) and rotateFxSessionContext without JSON.parse', () => {
    const store = new ManagedSessionStore({ dbPath: ':memory:' });
    try {
      const sess = store.createSession({ title: 'Counter Parity' });

      store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'first user turn',
        createdAt: 2_000,
      });
      store.appendMessage({
        sessionId: sess.id,
        role: 'assistant',
        text: 'assistant with visual tools',
        createdAt: 2_500,
        toolTraces: [
          { callId: 'c1', toolName: 'hi0_screenshot', status: 'completed', startedAt: 2_100 },
          {
            callId: 'c2',
            toolName: 'other_tool',
            status: 'completed',
            startedAt: 2_200,
            screenshots: [
              { id: 'sh1', filename: 'sh1.png', mimeType: 'image/png', bytes: 10, capturedAt: 2_200 },
            ],
          },
          { callId: 'c3', toolName: 'bash', status: 'completed', startedAt: 2_300 },
        ],
      });
      // updateSessionPreview: false must still update epoch counters
      store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'second user turn without preview update',
        createdAt: 3_000,
        updateSessionPreview: false,
      });
      // Sidecar must not increment epochTurnCount or epochImageStepCount, but must advance lastActivityAt
      store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'sidecar ask',
        sidecar: true,
        createdAt: 9_000,
        updateSessionPreview: false,
        toolTraces: [{ callId: 'c4', toolName: 'hi0_execute', status: 'completed', startedAt: 8_900 }],
      });

      const beforeRotate = store.getFxSessionContext(sess.id);
      assert.ok(beforeRotate);
      assert.equal(beforeRotate.epochTurnCount, 2);
      assert.equal(beforeRotate.epochImageStepCount, 2);
      assert.equal(beforeRotate.lastActivityAt, 9_000);

      // Rotate through the first two messages only — leaving m3 (user) and m4 (sidecar) in the new epoch
      const seqs = store.listMessagesWithSeqAfter(sess.id, 0);
      assert.equal(seqs.length, 4);

      const origJsonParse = JSON.parse;
      let parseCallsDuringRotate = 0;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        parseCallsDuringRotate += 1;
        return origJsonParse(...args);
      }) as typeof JSON.parse;

      let rotatedPartial: ManagedSessionFxContext | null = null;
      try {
        rotatedPartial = store.rotateFxSessionContext(sess.id, {
          fxSessionId: 'fx_partial_rot',
          compactionSummary: 'partial summary',
          compactedThroughSeq: seqs[1]!.seq,
          now: 4_000,
        });
      } finally {
        JSON.parse = origJsonParse;
      }

      assert.equal(parseCallsDuringRotate, 0, 'rotateFxSessionContext must not call JSON.parse');
      assert.ok(rotatedPartial);
      assert.equal(rotatedPartial.epochTurnCount, 1);
      assert.equal(rotatedPartial.epochImageStepCount, 0);
      assert.equal(rotatedPartial.lastActivityAt, 9_000);

      // Rotate through all messages
      const rotatedFull = store.rotateFxSessionContext(sess.id, {
        fxSessionId: 'fx_full_rot',
        compactionSummary: 'full summary',
        compactedThroughSeq: seqs[3]!.seq,
        now: 10_000,
      });
      assert.ok(rotatedFull);
      assert.equal(rotatedFull.epochTurnCount, 0);
      assert.equal(rotatedFull.epochImageStepCount, 0);
    } finally {
      store.close();
    }
  });

  it('executes zero managed_messages queries and zero JSON.parse calls in getFxSessionContext and getFxSessionMetadata', () => {
    const store = new ManagedSessionStore({ dbPath: ':memory:' });
    try {
      const sess = store.createSession({ title: 'Zero Scan Regression' });
      for (let i = 0; i < 30; i += 1) {
        store.appendMessage({
          sessionId: sess.id,
          role: i % 2 === 0 ? 'user' : 'assistant',
          text: `msg ${i}`,
          createdAt: 10_000 + i * 100,
          ...(i % 2 === 1
            ? {
                toolTraces: [
                  {
                    callId: `c_${i}`,
                    toolName: 'hi0_screenshot',
                    status: 'completed',
                    startedAt: 10_000 + i * 100,
                    outputPreview: 'x'.repeat(2048),
                  },
                ],
              }
            : {}),
        });
      }

      const preparedSql: string[] = [];
      const origPrepare = store.db.prepare.bind(store.db);
      store.db.prepare = ((sql: string) => {
        preparedSql.push(sql);
        return origPrepare(sql);
      }) as typeof store.db.prepare;

      let jsonParseCalls = 0;
      const origJsonParse = JSON.parse;
      JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
        jsonParseCalls += 1;
        return origJsonParse(...args);
      }) as typeof JSON.parse;

      try {
        const ctx = store.getFxSessionContext(sess.id);
        const meta = store.getFxSessionMetadata(sess.id);
        assert.ok(ctx);
        assert.ok(meta);
        assert.equal(ctx.epochTurnCount, 15);
        assert.equal(ctx.epochImageStepCount, 15);
        assert.equal(meta.fxSessionId, ctx.fxSessionId);
      } finally {
        store.db.prepare = origPrepare;
        JSON.parse = origJsonParse;
      }

      assert.equal(jsonParseCalls, 0, 'Expected zero JSON.parse calls');
      assert.equal(
        preparedSql.filter((sql) => /managed_messages/i.test(sql)).length,
        0,
        `Expected zero managed_messages queries, saw: ${JSON.stringify(preparedSql)}`,
      );
    } finally {
      store.close();
    }
  });

  it('getPriorEpochMessageStats excludes currentMessageId and sidecar rows using indexed O(1) plans', () => {
    const store = new ManagedSessionStore({ dbPath: ':memory:' });
    try {
      const sess = store.createSession({ title: 'Prior Stats' });
      const m1 = store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'u1',
        createdAt: 1_000,
      });
      // Only currentMessageId exists -> hasPriorMessages must be false
      assert.deepEqual(store.getPriorEpochMessageStats(sess.id, 0, m1.id), {
        hasPriorMessages: false,
        lastPriorCreatedAt: null,
        excludedIsUserMessage: false,
      });

      const m2 = store.appendMessage({
        sessionId: sess.id,
        role: 'assistant',
        text: 'a1',
        createdAt: 2_000,
      });
      const mSidecar = store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'sidecar',
        sidecar: true,
        createdAt: 3_000,
      });
      const m3 = store.appendMessage({
        sessionId: sess.id,
        role: 'user',
        text: 'u2',
        createdAt: 4_000,
      });

      assert.ok(m2.id && mSidecar.id);
      assert.deepEqual(store.getPriorEpochMessageStats(sess.id, 0, m3.id), {
        hasPriorMessages: true,
        lastPriorCreatedAt: 2_000,
        excludedIsUserMessage: true,
      });

      // Verify EXPLAIN QUERY PLAN uses indexes (no SCAN managed_messages, no TEMP B-TREE)
      const latestPlan = (
        store.db
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT created_at
             FROM managed_messages
             WHERE session_id = ?
               AND seq > ?
               AND COALESCE(is_sidecar, 0) = 0
               AND (? IS NULL OR id != ?)
             ORDER BY seq DESC
             LIMIT 1`,
          )
          .all(sess.id, 0, m3.id, m3.id) as Array<{ detail?: string }>
      )
        .map((r) => r.detail ?? '')
        .join(' | ');
      assert.match(latestPlan, /idx_managed_messages_session_seq/i);
      assert.doesNotMatch(latestPlan, /TEMP B-TREE/i);
    } finally {
      store.close();
    }
  });
});
