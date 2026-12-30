import type { DatabaseSync } from 'node:sqlite';

export const MIN_ORPHAN_RUN_GRACE_MS = 60_000;
const DEFAULT_ORPHAN_RUN_GRACE_MS = 15 * 60_000;
const DEFAULT_QUEUE_RETENTION_MS = 15 * 60_000;
const DEFAULT_SIDE_EFFECT_LEDGER_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_PRUNE_MAX_RUNS_PER_BATCH = 100;
const DEFAULT_PRUNE_MAX_ROWS_PER_BATCH = 5_000;
const DEFAULT_PRUNE_MAX_BATCHES = 20;
const DEFAULT_INCREMENTAL_VACUUM_PAGES = 256;
const DEFAULT_STARTUP_SWEEP_DELAY_MS = 5_000;
const DEFAULT_PERIODIC_SWEEP_INTERVAL_MS = 15 * 60_000;

export interface DeleteRunResult {
  deletedRun: boolean;
  deletedEvents: number;
  deletedStreams: number;
  deletedStreamChunks: number;
}

export interface PruneOrphanedWorldDataOptions {
  /** Reference timestamp in ms (defaults to `Date.now()`). */
  now?: number;
  /**
   * Minimum age in ms before an unreferenced `fx_world_runs` row is eligible for deletion.
   * Clamped to at least `MIN_ORPHAN_RUN_GRACE_MS` (60s) to protect newly minted ephemeral runs.
   * Default: 15 minutes.
   */
  orphanRunGraceMs?: number;
  /** Retention window in ms for terminal (`completed` / `failed`) `fx_world_queue` rows. Default: 15 minutes. */
  queueRetentionMs?: number;
  /** TTL in ms for terminal (`returned` / `not_executed`) `fx_side_effect_ledger` rows. Default: 7 days. */
  sideEffectLedgerTtlMs?: number;
  /** Max orphaned runs inspected/deleted per batch transaction. Default: 100. */
  maxRunsPerBatch?: number;
  /** Max child/queue/ledger rows deleted per batch transaction. Default: 5,000. */
  maxRowsPerBatch?: number;
  /** Max batch transactions per sweep call. Default: 20. */
  maxBatches?: number;
  /** Pages to reclaim via `PRAGMA incremental_vacuum(N)` after batches that deleted rows. Default: 256 (0 disables). */
  incrementalVacuumPages?: number;
  /** Optional explicit run IDs to protect from deletion in addition to `managed_sessions`. */
  activeRunIds?: Iterable<string>;
}

export interface PruneOrphanedWorldDataResult {
  batchesRun: number;
  deletedRuns: number;
  deletedEvents: number;
  deletedStreams: number;
  deletedStreamChunks: number;
  deletedQueueRows: number;
  deletedSideEffectRows: number;
  hasMore: boolean;
  vacuumedPages: boolean;
}

interface PendingStreamBatchLike {
  runId: string;
  timer: ReturnType<typeof setTimeout> | null;
}

export function discardPendingStreamStateForRun(
  pendingStreamBatches: Map<string, PendingStreamBatchLike>,
  closedStreams: Set<string>,
  runId: string,
): void {
  if (!runId) return;
  const prefix = `${runId}\0`;
  for (const [key, batch] of pendingStreamBatches.entries()) {
    if (batch.runId === runId || key.startsWith(prefix)) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
      pendingStreamBatches.delete(key);
    }
  }
  for (const key of closedStreams) {
    if (key.startsWith(prefix)) {
      closedStreams.delete(key);
    }
  }
}

export function deleteWorldRunRows(
  db: DatabaseSync,
  runInSavepoint: <T>(fn: () => T) => T,
  runId: string,
): DeleteRunResult {
  const cleanRunId = runId.trim();
  if (!cleanRunId) {
    return {
      deletedRun: false,
      deletedEvents: 0,
      deletedStreams: 0,
      deletedStreamChunks: 0,
    };
  }
  return runInSavepoint(() => {
    const chunksRes = db
      .prepare('DELETE FROM fx_world_stream_chunks WHERE run_id = ?')
      .run(cleanRunId);
    const streamsRes = db
      .prepare('DELETE FROM fx_world_streams WHERE run_id = ?')
      .run(cleanRunId);
    const eventsRes = db
      .prepare('DELETE FROM fx_world_events WHERE run_id = ?')
      .run(cleanRunId);
    const runsRes = db
      .prepare('DELETE FROM fx_world_runs WHERE run_id = ?')
      .run(cleanRunId);
    return {
      deletedRun: Number(runsRes.changes) > 0,
      deletedEvents: Number(eventsRes.changes),
      deletedStreams: Number(streamsRes.changes),
      deletedStreamChunks: Number(chunksRes.changes),
    };
  });
}

export function deleteSideEffectsForSessionRows(
  db: DatabaseSync,
  runInSavepoint: <T>(fn: () => T) => T,
  sessionId: string,
): number {
  const cleanSessionId = sessionId.trim();
  if (!cleanSessionId) return 0;
  return runInSavepoint(() => {
    const res = db
      .prepare('DELETE FROM fx_side_effect_ledger WHERE session_id = ?')
      .run(cleanSessionId);
    return Number(res.changes);
  });
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { present?: number } | undefined;
  return Boolean(row?.present);
}

/**
 * Cleans up `fx_world_*` and `fx_side_effect_ledger` rows for a deleted session
 * when `ManagedSessionStore.deleteSession` shares a database with `SqliteDurableWorld`.
 * Must be called inside the caller's transaction/savepoint.
 */
export function deleteSessionWorldRowsIfPresent(
  db: DatabaseSync,
  sessionId: string,
  fxSessionId?: string | null,
): void {
  const runIds = new Set<string>();
  const cleanSessionId = sessionId.trim();
  const cleanFxId = fxSessionId?.trim();
  if (cleanFxId) runIds.add(cleanFxId);
  if (cleanSessionId) runIds.add(cleanSessionId);

  if (runIds.size > 0 && tableExists(db, 'fx_world_runs')) {
    const delChunks = tableExists(db, 'fx_world_stream_chunks')
      ? db.prepare('DELETE FROM fx_world_stream_chunks WHERE run_id = ?')
      : null;
    const delStreams = tableExists(db, 'fx_world_streams')
      ? db.prepare('DELETE FROM fx_world_streams WHERE run_id = ?')
      : null;
    const delEvents = tableExists(db, 'fx_world_events')
      ? db.prepare('DELETE FROM fx_world_events WHERE run_id = ?')
      : null;
    const delRun = db.prepare('DELETE FROM fx_world_runs WHERE run_id = ?');
    for (const runId of runIds) {
      delChunks?.run(runId);
      delStreams?.run(runId);
      delEvents?.run(runId);
      delRun.run(runId);
    }
  }

  if (cleanSessionId && tableExists(db, 'fx_side_effect_ledger')) {
    db.prepare('DELETE FROM fx_side_effect_ledger WHERE session_id = ?').run(cleanSessionId);
  }
}

function runIncrementalVacuumBestEffort(db: DatabaseSync, pages: number): boolean {
  if (pages <= 0) return false;
  try {
    const avRow = db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined;
    if (Number(avRow?.auto_vacuum ?? 0) !== 2) {
      return false;
    }
    const freeRow = db.prepare('PRAGMA freelist_count').get() as
      | { freelist_count?: number }
      | undefined;
    if (Number(freeRow?.freelist_count ?? 0) <= 0) {
      return false;
    }
    db.exec(`PRAGMA incremental_vacuum(${Math.floor(pages)})`);
    return true;
  } catch {
    return false;
  }
}

export function runPruneOrphanedWorldData(
  db: DatabaseSync,
  runInSavepoint: <T>(fn: () => T) => T,
  options: PruneOrphanedWorldDataOptions = {},
  hooks?: {
    inMemoryActiveRunIds?: Iterable<string>;
    onRunDeleted?: (runId: string) => void;
  },
): PruneOrphanedWorldDataResult {
  const now =
    typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const effectiveGraceMs = Math.max(
    MIN_ORPHAN_RUN_GRACE_MS,
    typeof options.orphanRunGraceMs === 'number' && Number.isFinite(options.orphanRunGraceMs)
      ? options.orphanRunGraceMs
      : DEFAULT_ORPHAN_RUN_GRACE_MS,
  );
  const queueRetentionMs = Math.max(
    0,
    typeof options.queueRetentionMs === 'number' && Number.isFinite(options.queueRetentionMs)
      ? options.queueRetentionMs
      : DEFAULT_QUEUE_RETENTION_MS,
  );
  const sideEffectLedgerTtlMs = Math.max(
    0,
    typeof options.sideEffectLedgerTtlMs === 'number' &&
      Number.isFinite(options.sideEffectLedgerTtlMs)
      ? options.sideEffectLedgerTtlMs
      : DEFAULT_SIDE_EFFECT_LEDGER_TTL_MS,
  );
  const maxRunsPerBatch = Math.max(
    1,
    Math.floor(options.maxRunsPerBatch ?? DEFAULT_PRUNE_MAX_RUNS_PER_BATCH),
  );
  const maxRowsPerBatch = Math.max(
    1,
    Math.floor(options.maxRowsPerBatch ?? DEFAULT_PRUNE_MAX_ROWS_PER_BATCH),
  );
  const maxBatches = Math.max(1, Math.floor(options.maxBatches ?? DEFAULT_PRUNE_MAX_BATCHES));
  const incrementalVacuumPages = Math.max(
    0,
    Math.floor(options.incrementalVacuumPages ?? DEFAULT_INCREMENTAL_VACUUM_PAGES),
  );

  const runCutoff = now - effectiveGraceMs;
  const queueCutoff = now - queueRetentionMs;
  const ledgerCutoff = now - sideEffectLedgerTtlMs;

  const protectedRunIds = new Set<string>();
  if (options.activeRunIds) {
    for (const id of options.activeRunIds) {
      if (id) protectedRunIds.add(id);
    }
  }
  if (hooks?.inMemoryActiveRunIds) {
    for (const id of hooks.inMemoryActiveRunIds) {
      if (id) protectedRunIds.add(id);
    }
  }

  const hasManagedSessions = tableExists(db, 'managed_sessions');

  const result: PruneOrphanedWorldDataResult = {
    batchesRun: 0,
    deletedRuns: 0,
    deletedEvents: 0,
    deletedStreams: 0,
    deletedStreamChunks: 0,
    deletedQueueRows: 0,
    deletedSideEffectRows: 0,
    hasMore: false,
    vacuumedPages: false,
  };

  for (let batchIdx = 0; batchIdx < maxBatches; batchIdx += 1) {
    const batchStats = runInSavepoint(() => {
      let remainingRowBudget = maxRowsPerBatch;
      let batchDeletedRuns = 0;
      let batchDeletedEvents = 0;
      let batchDeletedStreams = 0;
      let batchDeletedChunks = 0;
      let batchDeletedQueue = 0;
      let batchDeletedSideEffects = 0;
      let hitCap = false;
      const fullyDeletedRunIds: string[] = [];

      // 1. Find candidate orphaned runs older than the grace window.
      // Fetch a small extra margin if protectedRunIds is non-empty so in-memory exclusions don't starve the batch.
      const fetchLimit = maxRunsPerBatch + protectedRunIds.size + 1;
      const candidateRows = (
        hasManagedSessions
          ? db
              .prepare(
                `SELECT r.run_id
                 FROM fx_world_runs r
                 WHERE r.updated_at <= ?
                   AND r.created_at <= ?
                   AND NOT EXISTS (
                     SELECT 1 FROM managed_sessions ms
                     WHERE ms.id = r.run_id OR ms.fx_session_id = r.run_id
                   )
                 ORDER BY r.updated_at ASC
                 LIMIT ?`,
              )
              .all(runCutoff, runCutoff, fetchLimit)
          : db
              .prepare(
                `SELECT r.run_id
                 FROM fx_world_runs r
                 WHERE r.updated_at <= ?
                   AND r.created_at <= ?
                 ORDER BY r.updated_at ASC
                 LIMIT ?`,
              )
              .all(runCutoff, runCutoff, fetchLimit)
      ) as Array<{ run_id: string }>;

      const eligibleRunIds: string[] = [];
      for (const row of candidateRows) {
        if (protectedRunIds.has(row.run_id)) continue;
        if (eligibleRunIds.length >= maxRunsPerBatch) {
          hitCap = true;
          break;
        }
        eligibleRunIds.push(row.run_id);
      }

      if (eligibleRunIds.length > 0) {
        const placeholders = eligibleRunIds.map(() => '?').join(', ');

        if (remainingRowBudget > 0) {
          const res = db
            .prepare(
              `DELETE FROM fx_world_stream_chunks
               WHERE rowid IN (
                 SELECT rowid FROM fx_world_stream_chunks
                 WHERE run_id IN (${placeholders})
                 LIMIT ?
               )`,
            )
            .run(...eligibleRunIds, remainingRowBudget);
          batchDeletedChunks = Number(res.changes);
          remainingRowBudget -= batchDeletedChunks;
          if (batchDeletedChunks > 0 && remainingRowBudget <= 0) hitCap = true;
        }

        if (remainingRowBudget > 0) {
          const res = db
            .prepare(
              `DELETE FROM fx_world_events
               WHERE rowid IN (
                 SELECT rowid FROM fx_world_events
                 WHERE run_id IN (${placeholders})
                 LIMIT ?
               )`,
            )
            .run(...eligibleRunIds, remainingRowBudget);
          batchDeletedEvents = Number(res.changes);
          remainingRowBudget -= batchDeletedEvents;
          if (batchDeletedEvents > 0 && remainingRowBudget <= 0) hitCap = true;
        }

        if (remainingRowBudget > 0) {
          const res = db
            .prepare(
              `DELETE FROM fx_world_streams
               WHERE rowid IN (
                 SELECT rowid FROM fx_world_streams
                 WHERE run_id IN (${placeholders})
                 LIMIT ?
               )`,
            )
            .run(...eligibleRunIds, remainingRowBudget);
          batchDeletedStreams = Number(res.changes);
          remainingRowBudget -= batchDeletedStreams;
          if (batchDeletedStreams > 0 && remainingRowBudget <= 0) hitCap = true;
        }

        // Only delete parent fx_world_runs rows that have zero remaining child rows.
        const hasRemainingChunk = db.prepare(
          'SELECT 1 AS x FROM fx_world_stream_chunks WHERE run_id = ? LIMIT 1',
        );
        const hasRemainingEvent = db.prepare(
          'SELECT 1 AS x FROM fx_world_events WHERE run_id = ? LIMIT 1',
        );
        const hasRemainingStream = db.prepare(
          'SELECT 1 AS x FROM fx_world_streams WHERE run_id = ? LIMIT 1',
        );
        const deleteRunStmt = db.prepare('DELETE FROM fx_world_runs WHERE run_id = ?');

        for (const runId of eligibleRunIds) {
          if (
            hasRemainingChunk.get(runId) ||
            hasRemainingEvent.get(runId) ||
            hasRemainingStream.get(runId)
          ) {
            hitCap = true;
            continue;
          }
          const delRes = deleteRunStmt.run(runId);
          if (Number(delRes.changes) > 0) {
            batchDeletedRuns += 1;
            fullyDeletedRunIds.push(runId);
          }
        }
      }

      // 2. Prune terminal fx_world_queue rows older than queueRetentionMs.
      if (remainingRowBudget > 0) {
        const res = db
          .prepare(
            `DELETE FROM fx_world_queue
             WHERE seq IN (
               SELECT seq FROM fx_world_queue
               WHERE status IN ('completed', 'failed')
                 AND updated_at <= ?
               LIMIT ?
             )`,
          )
          .run(queueCutoff, remainingRowBudget);
        batchDeletedQueue = Number(res.changes);
        remainingRowBudget -= batchDeletedQueue;
        if (batchDeletedQueue > 0 && remainingRowBudget <= 0) hitCap = true;
      }

      // 3. Prune stale terminal fx_side_effect_ledger rows (NEVER touch 'in_flight' or 'unknown').
      if (remainingRowBudget > 0) {
        const res = hasManagedSessions
          ? db
              .prepare(
                `DELETE FROM fx_side_effect_ledger
                 WHERE rowid IN (
                   SELECT rowid FROM fx_side_effect_ledger l
                   WHERE l.outcome IN ('returned', 'not_executed')
                     AND (
                       l.updated_at <= ?
                       OR (
                         l.updated_at <= ?
                         AND NOT EXISTS (
                           SELECT 1 FROM managed_sessions ms
                           WHERE ms.id = l.session_id
                         )
                       )
                     )
                   LIMIT ?
                 )`,
              )
              .run(ledgerCutoff, runCutoff, remainingRowBudget)
          : db
              .prepare(
                `DELETE FROM fx_side_effect_ledger
                 WHERE rowid IN (
                   SELECT rowid FROM fx_side_effect_ledger
                   WHERE outcome IN ('returned', 'not_executed')
                     AND updated_at <= ?
                   LIMIT ?
                 )`,
              )
              .run(ledgerCutoff, remainingRowBudget);
        batchDeletedSideEffects = Number(res.changes);
        remainingRowBudget -= batchDeletedSideEffects;
        if (batchDeletedSideEffects > 0 && remainingRowBudget <= 0) hitCap = true;
      }

      return {
        batchDeletedRuns,
        batchDeletedEvents,
        batchDeletedStreams,
        batchDeletedChunks,
        batchDeletedQueue,
        batchDeletedSideEffects,
        hitCap,
        fullyDeletedRunIds,
      };
    });

    const totalDeletedInBatch =
      batchStats.batchDeletedRuns +
      batchStats.batchDeletedEvents +
      batchStats.batchDeletedStreams +
      batchStats.batchDeletedChunks +
      batchStats.batchDeletedQueue +
      batchStats.batchDeletedSideEffects;

    if (totalDeletedInBatch === 0) {
      result.hasMore = false;
      break;
    }

    result.batchesRun += 1;
    result.deletedRuns += batchStats.batchDeletedRuns;
    result.deletedEvents += batchStats.batchDeletedEvents;
    result.deletedStreams += batchStats.batchDeletedStreams;
    result.deletedStreamChunks += batchStats.batchDeletedChunks;
    result.deletedQueueRows += batchStats.batchDeletedQueue;
    result.deletedSideEffectRows += batchStats.batchDeletedSideEffects;

    if (hooks?.onRunDeleted) {
      for (const runId of batchStats.fullyDeletedRunIds) {
        hooks.onRunDeleted(runId);
      }
    }

    if (incrementalVacuumPages > 0) {
      if (runIncrementalVacuumBestEffort(db, incrementalVacuumPages)) {
        result.vacuumedPages = true;
      }
    }

    if (!batchStats.hitCap) {
      result.hasMore = false;
      break;
    }

    result.hasMore = batchIdx === maxBatches - 1;
  }

  return result;
}

/**
 * Schedules a deferred startup orphan sweep and a periodic `unref()` sweep timer.
 * Returns a stop function that clears both timers.
 */
export function startWorldOrphanSweepScheduler(params: {
  runSweep: () => void;
  shouldSkip: () => boolean;
  startupDelayMs?: number;
  intervalMs?: number;
}): () => void {
  let stopped = false;
  const invoke = () => {
    if (stopped || params.shouldSkip()) return;
    try {
      params.runSweep();
    } catch (err) {
      console.warn('[hi0-sqlite-world] background orphan sweep failed:', err);
    }
  };

  const startupTimer = setTimeout(() => {
    invoke();
  }, Math.max(0, params.startupDelayMs ?? DEFAULT_STARTUP_SWEEP_DELAY_MS));
  startupTimer.unref?.();

  const periodicTimer = setInterval(
    invoke,
    Math.max(1_000, params.intervalMs ?? DEFAULT_PERIODIC_SWEEP_INTERVAL_MS),
  );
  periodicTimer.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(startupTimer);
    clearInterval(periodicTimer);
  };
}
