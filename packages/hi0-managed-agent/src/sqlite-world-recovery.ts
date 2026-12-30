import type { DatabaseSync } from 'node:sqlite';

const ORPHANED_RUN_RECOVERY_ERROR_CODE = 'CRASH_RECOVERY';
const ORPHANED_RUN_RECOVERY_REASON = 'orphaned_run_recovered';
const ORPHANED_RUN_RECOVERY_MESSAGE =
  'Process crashed or restarted before workflow run finished';

interface OrphanedRunRow {
  run_id: string;
  status: string;
  spec_version: number | null;
  next_slot: number;
  seq_in_band: number;
  boot_id: string | null;
  max_slot: number;
}

export function formatWorldEventId(slot: number): string {
  return `evnt_${String(slot).padStart(26, '0')}`;
}

export function runInSqliteSavepoint<T>(
  db: DatabaseSync,
  savepointName: string,
  fn: () => T,
): T {
  db.exec(`SAVEPOINT ${savepointName}`);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    } catch (rollbackErr) {
      console.error(
        `[hi0-sqlite-world] failed to rollback savepoint ${savepointName}:`,
        rollbackErr,
      );
    }
    throw err;
  }
}

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS present
       FROM sqlite_master
       WHERE type = 'table' AND name = ?`,
    )
    .get(tableName) as { present?: number } | undefined;
  return row?.present === 1;
}

function sqliteTableHasColumn(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
): boolean {
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{
    name?: string;
  }>;
  return rows.some((row) => row.name === columnName);
}

/**
 * Forward-migrates legacy `fx_world_runs` tables created before `boot_id`
 * tracking was added so startup crash recovery can distinguish live boots from
 * dead/legacy boots.
 */
export function ensureFxWorldRunsBootIdColumn(db: DatabaseSync): void {
  if (!sqliteTableExists(db, 'fx_world_runs')) return;
  if (!sqliteTableHasColumn(db, 'fx_world_runs', 'boot_id')) {
    db.exec('ALTER TABLE fx_world_runs ADD COLUMN boot_id TEXT');
  }
}

/**
 * Transitions all orphaned active non-terminal `fx_world_runs` rows left behind
 * by a previous/crashed process boot to `'failed'` and appends gapless
 * `run_failed` events to `fx_world_events` (leaving `seq_in_band` untouched).
 *
 * Caller MUST execute this inside an active SQLite `SAVEPOINT`.
 */
export function recoverOrphanedRunsInTx(
  db: DatabaseSync,
  options: {
    bootId: string | null;
    defaultSpecVersion: number;
    now: number;
  },
): string[] {
  if (
    !sqliteTableExists(db, 'fx_world_runs') ||
    !sqliteTableExists(db, 'fx_world_events')
  ) {
    return [];
  }

  const hasBootId = sqliteTableHasColumn(db, 'fx_world_runs', 'boot_id');
  const orphanedRuns = (
    hasBootId
      ? db
          .prepare(
            `SELECT r.run_id, r.status, r.spec_version, r.next_slot, r.seq_in_band, r.boot_id,
                    COALESCE(MAX(e.slot), 0) AS max_slot
             FROM fx_world_runs r
             LEFT JOIN fx_world_events e ON e.run_id = r.run_id
             WHERE r.status NOT IN ('pending', 'completed', 'failed', 'cancelled')
               AND (? IS NULL OR r.boot_id IS NULL OR r.boot_id != ?)
             GROUP BY r.run_id
             ORDER BY r.rowid ASC`,
          )
          .all(options.bootId, options.bootId)
      : db
          .prepare(
            `SELECT r.run_id, r.status, r.spec_version, r.next_slot, r.seq_in_band, NULL AS boot_id,
                    COALESCE(MAX(e.slot), 0) AS max_slot
             FROM fx_world_runs r
             LEFT JOIN fx_world_events e ON e.run_id = r.run_id
             WHERE r.status NOT IN ('pending', 'completed', 'failed', 'cancelled')
             GROUP BY r.run_id
             ORDER BY r.rowid ASC`,
          )
          .all()
  ) as unknown as OrphanedRunRow[];

  if (orphanedRuns.length === 0) {
    return [];
  }

  const updateRunStmt = hasBootId
    ? db.prepare(
        `UPDATE fx_world_runs
         SET status = 'failed',
             next_slot = ?,
             boot_id = NULL,
             updated_at = ?
         WHERE run_id = ?`,
      )
    : db.prepare(
        `UPDATE fx_world_runs
         SET status = 'failed',
             next_slot = ?,
             updated_at = ?
         WHERE run_id = ?`,
      );

  const insertEventStmt = db.prepare(
    `INSERT INTO fx_world_events (
      run_id, slot, event_id, event_type, correlation_id, spec_version,
      step_name, input_blob, event_data_json, created_at
    ) VALUES (?, ?, ?, 'run_failed', NULL, ?, NULL, NULL, ?, ?)`,
  );

  const recoveredRunIds: string[] = [];
  for (const run of orphanedRuns) {
    const slot = Math.max(run.next_slot, run.max_slot + 1);
    const eventId = formatWorldEventId(slot);
    const specVersion = run.spec_version ?? options.defaultSpecVersion;
    const eventData: Record<string, unknown> = {
      error: {
        message: ORPHANED_RUN_RECOVERY_MESSAGE,
        code: ORPHANED_RUN_RECOVERY_ERROR_CODE,
      },
      reason: ORPHANED_RUN_RECOVERY_REASON,
      previousStatus: run.status,
      ...(run.boot_id ? { previousBootId: run.boot_id } : {}),
      ...(options.bootId ? { recoveredByBootId: options.bootId } : {}),
    };

    updateRunStmt.run(slot + 1, options.now, run.run_id);
    insertEventStmt.run(
      run.run_id,
      slot,
      eventId,
      specVersion,
      JSON.stringify(eventData),
      options.now,
    );
    recoveredRunIds.push(run.run_id);
  }

  return recoveredRunIds;
}

/**
 * Reconciles `managed_sessions` and `managed_task_queue` rows linked to newly
 * recovered `fx_world_runs` inside the same `SAVEPOINT` transaction so the two
 * tables never drift out of sync across a crash boundary.
 */
export function syncRecoveredManagedSessionsInTx(
  db: DatabaseSync,
  recoveredRunIds: readonly string[],
  now: number,
): number {
  if (recoveredRunIds.length === 0 || !sqliteTableExists(db, 'managed_sessions')) {
    return 0;
  }

  const hasFxSessionId = sqliteTableHasColumn(db, 'managed_sessions', 'fx_session_id');
  const selectMatchedSessionsStmt = hasFxSessionId
    ? db.prepare(
        `SELECT id
         FROM managed_sessions
         WHERE (id = ? OR fx_session_id = ?)
           AND status IN ('running', 'waiting_question', 'waiting_human')`,
      )
    : db.prepare(
        `SELECT id
         FROM managed_sessions
         WHERE id = ?
           AND status IN ('running', 'waiting_question', 'waiting_human')`,
      );

  const matchedSessionIds = new Set<string>();
  for (const runId of recoveredRunIds) {
    const rows = (
      hasFxSessionId
        ? selectMatchedSessionsStmt.all(runId, runId)
        : selectMatchedSessionsStmt.all(runId)
    ) as unknown as Array<{ id: string }>;
    for (const row of rows) {
      matchedSessionIds.add(row.id);
    }
  }

  if (matchedSessionIds.size === 0) {
    return 0;
  }

  const updateSessionStmt = db.prepare(
    `UPDATE managed_sessions
     SET status = 'idle',
         pending_question_json = NULL,
         updated_at = ?
     WHERE id = ?
       AND status IN ('running', 'waiting_question', 'waiting_human')`,
  );
  const hasTaskQueue = sqliteTableExists(db, 'managed_task_queue');
  const updateTaskQueueStmt = hasTaskQueue
    ? db.prepare(
        `UPDATE managed_task_queue
         SET status = 'failed',
             error = COALESCE(error, 'Interrupted by hub restart'),
             completed_at = COALESCE(completed_at, ?),
             updated_at = ?
         WHERE session_id = ? AND status = 'running'`,
      )
    : null;

  let updatedCount = 0;
  for (const sessionId of matchedSessionIds) {
    const res = updateSessionStmt.run(now, sessionId);
    updatedCount += Number(res.changes);
    if (updateTaskQueueStmt) {
      updateTaskQueueStmt.run(now, now, sessionId);
    }
  }
  return updatedCount;
}

export function recoverOrphanedQueueDeliveriesInTx(
  db: DatabaseSync,
  bootId: string,
  now: number,
): number {
  const res = db
    .prepare(
      `UPDATE fx_world_queue
       SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
       WHERE status = 'delivering' AND (boot_id IS NULL OR boot_id != ?)`,
    )
    .run(now, now, bootId);
  return Number(res.changes);
}

/**
 * Two-phase side-effect crash-recovery invariant (inspired by Apache Maka CallerIntent):
 * Any non-idempotent tool call left `in_flight` by a previous crashed/restarted Hub boot
 * MUST transition to `unknown` rather than `not_executed`, blocking blind replay.
 */
export function recoverOrphanedSideEffectIntentsInTx(
  db: DatabaseSync,
  bootId: string,
  now: number,
): number {
  const res = db
    .prepare(
      `UPDATE fx_side_effect_ledger
       SET outcome = 'unknown',
           error_message = COALESCE(error_message, 'Process crashed or restarted before tool receipt was recorded'),
           updated_at = ?
       WHERE outcome = 'in_flight' AND boot_id != ?`,
    )
    .run(now, bootId);
  return Number(res.changes);
}

/**
 * Atomically recovers interrupted `managed_sessions`, active `managed_task_queue`
 * rows, and any orphaned `fx_world_runs` rows in a single `SAVEPOINT`.
 */
export function recoverInterruptedSessionsAndRunsInSavepoint(
  db: DatabaseSync,
  savepointName: string,
): number {
  const { recoveredSessions, recoveredRunIds } = runInSqliteSavepoint(db, savepointName, () => {
    const now = Date.now();
    const res = db
      .prepare(
        `UPDATE managed_sessions
         SET status = 'idle',
             pending_question_json = NULL,
             updated_at = ?
         WHERE status IN ('running', 'waiting_question', 'waiting_human')`,
      )
      .run(now);
    // Mark interrupted active queue executions as failed while preserving all queued/paused tasks
    // and active/paused schedules across hub restarts.
    db.prepare(
      `UPDATE managed_task_queue
       SET status = 'failed',
           error = COALESCE(error, 'Interrupted by hub restart'),
           completed_at = COALESCE(completed_at, ?),
           updated_at = ?
       WHERE status = 'running'`,
    ).run(now, now);

    const runIds = recoverOrphanedRunsInTx(db, {
      bootId: null,
      defaultSpecVersion: 2,
      now,
    });
    return {
      recoveredSessions: Number(res.changes),
      recoveredRunIds: runIds,
    };
  });

  if (recoveredRunIds.length > 0) {
    console.warn(
      `[hi0-sqlite-world] recovered ${recoveredRunIds.length} orphaned workflow run(s) alongside interrupted session recovery`,
    );
  }
  return recoveredSessions;
}

export function recoverStaleInProcessQueueDeliveriesInDb(
  db: DatabaseSync,
  bootId: string,
  inFlightQueueSeqs: ReadonlySet<number>,
  runInSavepoint: <T>(fn: () => T) => T,
): number {
  const deliveringRows = db
    .prepare(
      `SELECT seq
       FROM fx_world_queue
       WHERE status = 'delivering' AND boot_id = ?`,
    )
    .all(bootId) as unknown as Array<{ seq: number }>;

  const orphanedSeqs = deliveringRows
    .map((row) => row.seq)
    .filter((seq) => !inFlightQueueSeqs.has(seq));

  if (orphanedSeqs.length === 0) {
    return 0;
  }

  return runInSavepoint(() => {
    const now = Date.now();
    const resetStmt = db.prepare(
      `UPDATE fx_world_queue
       SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
       WHERE seq = ? AND status = 'delivering' AND boot_id = ?`,
    );
    let count = 0;
    for (const seq of orphanedSeqs) {
      if (inFlightQueueSeqs.has(seq)) continue;
      const res = resetStmt.run(now, now, seq, bootId);
      if (Number(res.changes) > 0) {
        count += 1;
      }
    }
    return count;
  });
}
