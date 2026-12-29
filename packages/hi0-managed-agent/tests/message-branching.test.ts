import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ManagedSessionStore, openManagedSqliteDb } from '../src/index.ts';

function makeDbPath(prefix: string): { rootDir: string; dbPath: string } {
  const rootDir = mkdtempSync(join(tmpdir(), `hi0-branching-${prefix}-`));
  return { rootDir, dbPath: join(rootDir, 'managed-agent.sqlite') };
}

test('ManagedSessionStore supports non-destructive prompt edit, assistant regenerate, nested branching, and reload persistence', () => {
  const { rootDir, dbPath } = makeDbPath('tree-lifecycle');
  try {
    let store = new ManagedSessionStore({ dbPath });
    const session = store.createSession({ title: 'Branching lifecycle' });

    // Turn 1: u1 -> a1 (with tool trace & linkedSessionId)
    const u1 = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Summarize Q3 metrics',
    });
    const a1 = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: 'Original Q3 summary',
      linkedSessionId: 'wrun_linked_task_1',
      toolTraces: [
        {
          callId: 'tc_1',
          toolName: 'shell',
          status: 'completed',
          inputPreview: 'cat q3.csv',
          outputPreview: 'revenue=100',
          startedAt: Date.now(),
          endedAt: Date.now(),
        },
      ],
    });
    assert.equal(u1.parentMessageId, null);
    assert.equal(u1.siblingIndex, 0);
    assert.equal(u1.siblingCount, 1);
    assert.equal(a1.parentMessageId, u1.id);

    // Sidecar ask message should NOT join the parent-child conversation spine
    const sidecarAsk = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Quick sidecar question?',
      sidecar: true,
    });
    assert.equal(sidecarAsk.sidecar, true);
    assert.equal(sidecarAsk.parentMessageId ?? null, null);

    // Turn 2: u2 -> a2 (chained off a1, NOT sidecarAsk)
    const u2 = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Break it down by region',
    });
    assert.equal(u2.parentMessageId, a1.id);
    const a2 = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: 'Regional breakdown v1',
    });
    assert.equal(a2.parentMessageId, u2.id);

    // Regenerate a2: set active leaf to u2, then append a2_v2
    store.setActiveLeafForRegenerate(session.id, u2.id);
    const a2v2 = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: 'Regional breakdown v2 (regenerated)',
    });
    assert.equal(a2v2.parentMessageId, u2.id);
    assert.equal(a2v2.siblingIndex, 1);
    assert.equal(a2v2.siblingCount, 2);
    assert.deepEqual(a2v2.siblingIds, [a2.id, a2v2.id]);

    // Active branch now shows u1, a1, u2, a2v2 (and sidecarAsk still visible)
    const afterRegen = store.listMessages(session.id);
    const spineAfterRegen = afterRegen.filter((m) => !m.sidecar);
    assert.deepEqual(
      spineAfterRegen.map((m) => m.id),
      [u1.id, a1.id, u2.id, a2v2.id],
    );
    assert.ok(afterRegen.some((m) => m.id === sidecarAsk.id));

    // Edit u1 (root user message -> parentMessageId: null) -> creates sibling u1v2
    const u1v2 = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Summarize Q4 metrics instead',
      parentMessageId: null,
    });
    assert.equal(u1v2.parentMessageId, null);
    assert.equal(u1v2.siblingIndex, 1);
    assert.equal(u1v2.siblingCount, 2);
    assert.deepEqual(u1v2.siblingIds, [u1.id, u1v2.id]);

    const a1v2 = store.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      text: 'Q4 summary response',
    });
    assert.equal(a1v2.parentMessageId, u1v2.id);

    // Active branch is now [u1v2, a1v2]
    const activeQ4 = store.listMessages(session.id).filter((m) => !m.sidecar);
    assert.deepEqual(
      activeQ4.map((m) => m.id),
      [u1v2.id, a1v2.id],
    );
    assert.equal(activeQ4[0]?.siblingIndex, 1);
    assert.equal(activeQ4[0]?.siblingCount, 2);

    // Switch back to u1 -> should walk down u1's active child path (u1 -> a1 -> u2 -> a2v2)
    const switchedToU1 = store.switchActiveBranch(session.id, u1.id);
    assert.ok(switchedToU1);
    const spineU1 = switchedToU1.detail.messages.filter((m) => !m.sidecar);
    assert.deepEqual(
      spineU1.map((m) => m.id),
      [u1.id, a1.id, u2.id, a2v2.id],
    );
    // Verify a1 preserved its linkedSessionId and toolTraces untouched
    assert.equal(spineU1[1]?.linkedSessionId, 'wrun_linked_task_1');
    assert.equal(spineU1[1]?.toolTraces?.length, 1);
    assert.equal(spineU1[1]?.toolTraces?.[0]?.toolName, 'shell');

    // Switch a2v2 back to a2 (v1)
    const switchedToA2v1 = store.switchActiveBranch(session.id, a2.id);
    assert.ok(switchedToA2v1);
    const spineA2v1 = switchedToA2v1.detail.messages.filter((m) => !m.sidecar);
    assert.deepEqual(
      spineA2v1.map((m) => m.id),
      [u1.id, a1.id, u2.id, a2.id],
    );
    assert.equal(spineA2v1[3]?.siblingIndex, 0);
    assert.equal(spineA2v1[3]?.siblingCount, 2);

    // Close and reopen SQLite DB to verify active branch survives restart
    store.close();
    store = new ManagedSessionStore({ dbPath });
    const reloaded = store.listMessages(session.id).filter((m) => !m.sidecar);
    assert.deepEqual(
      reloaded.map((m) => m.id),
      [u1.id, a1.id, u2.id, a2.id],
    );
    assert.equal(reloaded[0]?.siblingIndex, 0);
    assert.equal(reloaded[0]?.siblingCount, 2);
    assert.equal(reloaded[3]?.siblingIndex, 0);
    assert.equal(reloaded[3]?.siblingCount, 2);

    // Verify FTS table has no duplicate rows for any message
    const rawDb = openManagedSqliteDb(dbPath);
    try {
      const ftsRow = rawDb
        .prepare('SELECT COUNT(*) as total, COUNT(DISTINCT rowid) as uniqueRows FROM managed_messages_fts')
        .get() as { total: number; uniqueRows: number };
      assert.equal(ftsRow.total, ftsRow.uniqueRows, 'FTS must not contain duplicate rowids');
      assert.equal(ftsRow.total, 7, 'FTS row count must match the 7 non-sidecar messages');
    } finally {
      rawDb.close();
    }

    store.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore handles legacy flat sessions (null parent/child/leaf) and supports branching on them', () => {
  const { rootDir, dbPath } = makeDbPath('legacy-flat');
  try {
    let store = new ManagedSessionStore({ dbPath });
    const session = store.createSession({ title: 'Legacy flat thread' });
    const m1 = store.appendMessage({ sessionId: session.id, role: 'user', text: 'First legacy prompt' });
    const m2 = store.appendMessage({ sessionId: session.id, role: 'assistant', text: 'First legacy answer' });
    const m3 = store.appendMessage({ sessionId: session.id, role: 'user', text: 'Second legacy prompt' });
    const m4 = store.appendMessage({ sessionId: session.id, role: 'assistant', text: 'Second legacy answer' });
    store.close();

    // Simulate pre-migration legacy DB state: clear parent_message_id, active_child_id, active_leaf_message_id
    const rawDb = openManagedSqliteDb(dbPath);
    try {
      rawDb
        .prepare('UPDATE managed_messages SET parent_message_id = NULL, active_child_id = NULL WHERE session_id = ?')
        .run(session.id);
      rawDb
        .prepare('UPDATE managed_sessions SET active_leaf_message_id = NULL WHERE id = ?')
        .run(session.id);
    } finally {
      rawDb.close();
    }

    store = new ManagedSessionStore({ dbPath });
    // Read path must reconstruct the full flat chain identically
    const loaded = store.listMessages(session.id);
    assert.deepEqual(
      loaded.map((m) => m.id),
      [m1.id, m2.id, m3.id, m4.id],
    );
    assert.equal(loaded[0]?.parentMessageId, null);
    assert.equal(loaded[1]?.parentMessageId, m1.id);
    assert.equal(loaded[2]?.parentMessageId, m2.id);
    assert.equal(loaded[3]?.parentMessageId, m3.id);

    // Now edit m3 (child of m2) on the legacy session
    const m3v2 = store.appendMessage({
      sessionId: session.id,
      role: 'user',
      text: 'Edited second legacy prompt',
      parentMessageId: m2.id,
    });
    assert.equal(m3v2.parentMessageId, m2.id);
    assert.equal(m3v2.siblingIndex, 1);
    assert.equal(m3v2.siblingCount, 2);
    assert.deepEqual(m3v2.siblingIds, [m3.id, m3v2.id]);

    const afterEdit = store.listMessages(session.id);
    assert.deepEqual(
      afterEdit.map((m) => m.id),
      [m1.id, m2.id, m3v2.id],
    );

    // Switch back to m3 -> restores m3 and m4
    const afterSwitchBack = store.switchActiveBranch(session.id, m3.id);
    assert.ok(afterSwitchBack);
    assert.deepEqual(
      afterSwitchBack.detail.messages.map((m) => m.id),
      [m1.id, m2.id, m3.id, m4.id],
    );

    store.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('ManagedSessionStore rotateFxSessionContext resets compaction watermark when resetWatermark is true', () => {
  const { rootDir, dbPath } = makeDbPath('epoch-reset');
  try {
    const store = new ManagedSessionStore({ dbPath });
    const session = store.createSession({ title: 'Epoch rotation' });
    store.rotateFxSessionContext(session.id, {
      fxSessionId: 'fx_epoch_1',
      compactedThroughSeq: 12,
      compactionSummary: 'Old branch summary',
    });
    const ctx1 = store.getFxSessionContext(session.id);
    assert.equal(ctx1?.fxSessionId, 'fx_epoch_1');
    assert.equal(ctx1?.compactedThroughSeq, 12);
    assert.equal(ctx1?.compactionSummary, 'Old branch summary');

    // Fork at root -> reset watermark to 0 and clear summary
    store.rotateFxSessionContext(session.id, {
      fxSessionId: 'fx_epoch_2',
      compactedThroughSeq: 0,
      compactionSummary: null,
      resetWatermark: true,
    });
    const ctx2 = store.getFxSessionContext(session.id);
    assert.equal(ctx2?.fxSessionId, 'fx_epoch_2');
    assert.equal(ctx2?.compactedThroughSeq, 0);
    assert.equal(ctx2?.compactionSummary, null);

    store.close();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
