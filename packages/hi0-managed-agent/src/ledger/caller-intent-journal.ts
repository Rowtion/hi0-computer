import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isCallerIntentReplayBlocked,
  type CallerIntentOutcome,
  type CallerIntentUnknownPromptDto,
} from '@hi0/protocol';
import { openManagedSqliteDb } from '../sqlite-world.js';
import { runInSqliteSavepoint } from '../sqlite-world-recovery.js';

export type { CallerIntentOutcome };
export type CallerIntentCleanupStatus = 'none' | 'pending' | 'completed' | 'failed';
export type OwnerUnknownResolutionKind = 'confirmed_applied' | 'confirmed_not_executed' | 'aborted';

export interface CallerIntentRecord {
  intentUuid: string;
  sessionId: string;
  target: string;
  actionName: string;
  canonicalArgsSha256: string;
  outcome: CallerIntentOutcome;
  cleanupStatus: CallerIntentCleanupStatus;
  receiptJson: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CallerIntentUnknownPrompt extends CallerIntentUnknownPromptDto {
  reason: 'unknown_replay';
  message: string;
  updatedAt: number;
  allowedResolutions: readonly OwnerUnknownResolutionKind[];
}

export interface ReplayGuardResult {
  blocked: boolean;
  blockingRecord: CallerIntentRecord | null;
  prompt: CallerIntentUnknownPrompt | null;
  priorReturnedRecord: CallerIntentRecord | null;
}

export interface BeginIntentInput {
  intentUuid?: string;
  sessionId: string;
  target: string;
  actionName: string;
  args?: unknown;
  canonicalArgsSha256?: string;
  now?: number;
}

export type BeginIntentResult =
  | { allowed: true; blocked: false; record: CallerIntentRecord; prompt: null }
  | { allowed: false; blocked: true; record: CallerIntentRecord; prompt: CallerIntentUnknownPrompt };

export interface OwnerUnknownResolution {
  kind: OwnerUnknownResolutionKind;
  ownerId?: string;
  note?: string;
  receipt?: unknown;
  now?: number;
}

export interface CallerIntentJournalOptions {
  db?: DatabaseSync;
  dbPath?: string;
}

interface CallerIntentRow {
  intent_uuid: string;
  session_id: string;
  target: string;
  action_name: string;
  canonical_args_sha256: string;
  outcome: CallerIntentOutcome;
  cleanup_status: CallerIntentCleanupStatus;
  receipt_json: string | null;
  created_at: number;
  updated_at: number;
}

const ALLOWED_OWNER_RESOLUTIONS: readonly OwnerUnknownResolutionKind[] = [
  'confirmed_applied',
  'confirmed_not_executed',
  'aborted',
];

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  if (value instanceof Date) return value.toISOString();
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) sorted[key] = canonicalizeValue(record[key]);
  }
  return sorted;
}

/** Produces a deterministic JSON representation with recursively sorted object keys. */
function canonicalizeArgs(args: unknown): string {
  return JSON.stringify(canonicalizeValue(args ?? null)) ?? 'null';
}

/** Computes the canonical SHA-256 fingerprint for side-effect action arguments. */
export function computeCanonicalArgsSha256(args: unknown): string {
  return createHash('sha256').update(canonicalizeArgs(args)).digest('hex');
}

function serializeReceipt(payload: unknown): string | null {
  if (payload === undefined) return null;
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ text: String(payload) });
  }
}

function mapRow(row: CallerIntentRow): CallerIntentRecord {
  return {
    intentUuid: row.intent_uuid,
    sessionId: row.session_id,
    target: row.target,
    actionName: row.action_name,
    canonicalArgsSha256: row.canonical_args_sha256,
    outcome: row.outcome,
    cleanupStatus: row.cleanup_status,
    receiptJson: row.receipt_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildUnknownPrompt(
  record: CallerIntentRecord,
  detectedAt: number = Date.now(),
): CallerIntentUnknownPrompt {
  const outcome = record.outcome === 'in_flight' ? 'in_flight' : 'unknown';
  const hint =
    outcome === 'in_flight'
      ? 'is still in-flight without a recorded receipt'
      : 'was interrupted with an unknown external outcome';
  const message =
    `Blocked duplicate replay of "${record.actionName}" against "${record.target}": ` +
    `prior intent ${record.intentUuid} ${hint}. Verify externally before retrying.`;
  return {
    reason: 'unknown_replay',
    intentUuid: record.intentUuid,
    sessionId: record.sessionId,
    target: record.target,
    actionName: record.actionName,
    canonicalArgsSha256: record.canonicalArgsSha256,
    outcome,
    summary: message.slice(0, 1_000),
    message,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    detectedAt,
    allowedResolutions: ALLOWED_OWNER_RESOLUTIONS,
  };
}

/**
 * Apache Maka inspired two-phase `CallerIntent` SQLite journal (`hi0_caller_intents`).
 * Writes `in_flight` before network calls, marks interrupted/crashed intents `unknown`,
 * and hard-blocks duplicate replay until explicit owner verification.
 */
export class CallerIntentJournal {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private savepointSeq = 0;

  constructor(options: CallerIntentJournalOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openManagedSqliteDb(options.dbPath ?? ':memory:');
      this.ownsDb = true;
    }
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hi0_caller_intents (
        intent_uuid TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        target TEXT NOT NULL,
        action_name TEXT NOT NULL,
        canonical_args_sha256 TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('in_flight', 'returned', 'unknown', 'not_executed')),
        cleanup_status TEXT NOT NULL DEFAULT 'none'
          CHECK (cleanup_status IN ('none', 'pending', 'completed', 'failed')),
        receipt_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hi0_caller_intents_fingerprint
        ON hi0_caller_intents (session_id, target, action_name, canonical_args_sha256, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hi0_caller_intents_outcome
        ON hi0_caller_intents (outcome, updated_at DESC);
    `);
  }

  private inSavepoint<T>(fn: () => T): T {
    this.savepointSeq += 1;
    return runInSqliteSavepoint(this.db, `hi0_ci_${this.savepointSeq}`, fn);
  }

  /** Hard-blocks duplicate replay whenever an identical intent is `in_flight` or `unknown`. */
  checkReplayGuard(
    sessionId: string,
    target: string,
    actionName: string,
    canonicalArgsSha256: string,
  ): ReplayGuardResult {
    const blockingRow = this.db
      .prepare(
        `SELECT * FROM hi0_caller_intents
         WHERE session_id = ? AND target = ? AND action_name = ? AND canonical_args_sha256 = ?
           AND outcome IN ('in_flight', 'unknown')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId, target, actionName, canonicalArgsSha256) as unknown as CallerIntentRow | undefined;

    if (blockingRow) {
      const blockingRecord = mapRow(blockingRow);
      return {
        blocked: true,
        blockingRecord,
        prompt: buildUnknownPrompt(blockingRecord),
        priorReturnedRecord: null,
      };
    }

    const returnedRow = this.db
      .prepare(
        `SELECT * FROM hi0_caller_intents
         WHERE session_id = ? AND target = ? AND action_name = ? AND canonical_args_sha256 = ?
           AND outcome = 'returned'
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sessionId, target, actionName, canonicalArgsSha256) as unknown as CallerIntentRow | undefined;

    return {
      blocked: false,
      blockingRecord: null,
      prompt: null,
      priorReturnedRecord: returnedRow ? mapRow(returnedRow) : null,
    };
  }

  /** Phase 1: Persists `in_flight` BEFORE network dispatch; blocks duplicate in_flight/unknown replay. */
  beginIntent(input: BeginIntentInput): BeginIntentResult {
    const sessionId = input.sessionId.trim();
    const target = input.target.trim();
    const actionName = input.actionName.trim();
    if (!sessionId || !target || !actionName) {
      throw new Error('beginIntent requires non-empty sessionId, target, and actionName');
    }

    const canonicalArgsSha256 =
      input.canonicalArgsSha256 ?? computeCanonicalArgsSha256(input.args ?? null);
    const intentUuid = input.intentUuid?.trim() || randomUUID();
    const now = input.now ?? Date.now();

    return this.inSavepoint(() => {
      const guard = this.checkReplayGuard(sessionId, target, actionName, canonicalArgsSha256);
      if (guard.blocked && guard.blockingRecord && guard.prompt) {
        return { allowed: false, blocked: true, record: guard.blockingRecord, prompt: guard.prompt };
      }

      const existing = this.getIntent(intentUuid);
      if (existing) {
        if (isCallerIntentReplayBlocked(existing.outcome)) {
          return {
            allowed: false,
            blocked: true,
            record: existing,
            prompt: buildUnknownPrompt(existing, now),
          };
        }
        if (existing.outcome === 'returned') {
          throw new Error(
            `CallerIntent "${intentUuid}" already returned; generate a new intentUuid for a distinct invocation`,
          );
        }
        this.db
          .prepare(
            `UPDATE hi0_caller_intents
             SET session_id = ?, target = ?, action_name = ?, canonical_args_sha256 = ?,
                 outcome = 'in_flight', cleanup_status = 'none', receipt_json = NULL, updated_at = ?
             WHERE intent_uuid = ?`,
          )
          .run(sessionId, target, actionName, canonicalArgsSha256, now, intentUuid);
      } else {
        this.db
          .prepare(
            `INSERT INTO hi0_caller_intents (
               intent_uuid, session_id, target, action_name, canonical_args_sha256,
               outcome, cleanup_status, receipt_json, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'in_flight', 'none', NULL, ?, ?)`,
          )
          .run(intentUuid, sessionId, target, actionName, canonicalArgsSha256, now, now);
      }

      return { allowed: true, blocked: false, record: this.requireIntent(intentUuid), prompt: null };
    });
  }

  markReturned(
    intentUuid: string,
    receipt?: unknown,
    cleanupStatus: CallerIntentCleanupStatus = 'completed',
    now: number = Date.now(),
  ): CallerIntentRecord {
    return this.transitionOutcome(intentUuid, 'returned', cleanupStatus, serializeReceipt(receipt), now);
  }

  markNotExecuted(
    intentUuid: string,
    reason?: unknown,
    cleanupStatus: CallerIntentCleanupStatus = 'completed',
    now: number = Date.now(),
  ): CallerIntentRecord {
    const receipt = reason !== undefined ? serializeReceipt({ notExecutedReason: reason }) : null;
    return this.transitionOutcome(intentUuid, 'not_executed', cleanupStatus, receipt, now);
  }

  markUnknown(
    intentUuid: string,
    reason: string = 'Interrupted before receipt was confirmed',
    now: number = Date.now(),
  ): CallerIntentRecord {
    return this.transitionOutcome(
      intentUuid,
      'unknown',
      'pending',
      serializeReceipt({ unknownReason: reason }),
      now,
    );
  }

  /** Crash/restart recovery: marks surviving `in_flight` intents `unknown` to block blind retries. */
  recoverInFlightAsUnknown(options?: {
    sessionId?: string;
    reason?: string;
    now?: number;
  }): CallerIntentRecord[] {
    const now = options?.now ?? Date.now();
    const receiptJson = serializeReceipt({
      unknownReason: options?.reason ?? 'Process restarted or crashed while intent was still in_flight',
      recoveredAt: now,
    });

    return this.inSavepoint(() => {
      const rows = (
        options?.sessionId
          ? this.db
              .prepare(`SELECT intent_uuid FROM hi0_caller_intents WHERE outcome = 'in_flight' AND session_id = ?`)
              .all(options.sessionId)
          : this.db.prepare(`SELECT intent_uuid FROM hi0_caller_intents WHERE outcome = 'in_flight'`).all()
      ) as Array<{ intent_uuid: string }>;

      const stmt = this.db.prepare(
        `UPDATE hi0_caller_intents
         SET outcome = 'unknown', cleanup_status = 'pending',
             receipt_json = COALESCE(receipt_json, ?), updated_at = ?
         WHERE intent_uuid = ?`,
      );
      return rows.map((row) => {
        stmt.run(receiptJson, now, row.intent_uuid);
        return this.requireIntent(row.intent_uuid);
      });
    });
  }

  updateCleanupStatus(
    intentUuid: string,
    cleanupStatus: CallerIntentCleanupStatus,
    now: number = Date.now(),
  ): CallerIntentRecord {
    return this.inSavepoint(() => {
      const res = this.db
        .prepare(`UPDATE hi0_caller_intents SET cleanup_status = ?, updated_at = ? WHERE intent_uuid = ?`)
        .run(cleanupStatus, now, intentUuid);
      if (Number(res.changes) === 0) throw new Error(`CallerIntent "${intentUuid}" not found`);
      return this.requireIntent(intentUuid);
    });
  }

  /** Explicit owner verification handler to resolve an `unknown`/`in_flight` intent and unblock safely. */
  resolveUnknownByOwner(intentUuid: string, resolution: OwnerUnknownResolution): CallerIntentRecord {
    const now = resolution.now ?? Date.now();
    return this.inSavepoint(() => {
      const current = this.getIntent(intentUuid);
      if (!current) throw new Error(`CallerIntent "${intentUuid}" not found`);
      if (!isCallerIntentReplayBlocked(current.outcome)) {
        throw new Error(
          `CallerIntent "${intentUuid}" has outcome "${current.outcome}" and cannot be resolved as unknown`,
        );
      }

      const nextOutcome: CallerIntentOutcome =
        resolution.kind === 'confirmed_applied' ? 'returned' : 'not_executed';
      const receipt = serializeReceipt({
        resolvedByOwner: true,
        resolutionKind: resolution.kind,
        ownerId: resolution.ownerId ?? 'owner',
        note: resolution.note ?? null,
        receipt: resolution.receipt ?? null,
        resolvedAt: now,
      });

      this.db
        .prepare(
          `UPDATE hi0_caller_intents
           SET outcome = ?, cleanup_status = 'completed', receipt_json = ?, updated_at = ?
           WHERE intent_uuid = ?`,
        )
        .run(nextOutcome, receipt, now, intentUuid);
      return this.requireIntent(intentUuid);
    });
  }

  getIntent(intentUuid: string): CallerIntentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM hi0_caller_intents WHERE intent_uuid = ?')
      .get(intentUuid) as unknown as CallerIntentRow | undefined;
    return row ? mapRow(row) : null;
  }

  listIntentsBySession(
    sessionId: string,
    options?: { outcome?: CallerIntentOutcome; limit?: number },
  ): CallerIntentRecord[] {
    const limit = Math.max(1, Math.min(options?.limit ?? 200, 1000));
    const rows = (
      options?.outcome
        ? this.db
            .prepare(
              `SELECT * FROM hi0_caller_intents
               WHERE session_id = ? AND outcome = ? ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(sessionId, options.outcome, limit)
        : this.db
            .prepare(
              `SELECT * FROM hi0_caller_intents WHERE session_id = ? ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(sessionId, limit)
    ) as unknown as CallerIntentRow[];
    return rows.map(mapRow);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  private transitionOutcome(
    intentUuid: string,
    outcome: CallerIntentOutcome,
    cleanupStatus: CallerIntentCleanupStatus,
    receiptJson: string | null,
    now: number,
  ): CallerIntentRecord {
    return this.inSavepoint(() => {
      const res = this.db
        .prepare(
          `UPDATE hi0_caller_intents
           SET outcome = ?, cleanup_status = ?, receipt_json = COALESCE(?, receipt_json), updated_at = ?
           WHERE intent_uuid = ?`,
        )
        .run(outcome, cleanupStatus, receiptJson, now, intentUuid);
      if (Number(res.changes) === 0) throw new Error(`CallerIntent "${intentUuid}" not found`);
      return this.requireIntent(intentUuid);
    });
  }

  private requireIntent(intentUuid: string): CallerIntentRecord {
    const record = this.getIntent(intentUuid);
    if (!record) throw new Error(`CallerIntent "${intentUuid}" unexpectedly missing`);
    return record;
  }
}
