import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MONTHLY_SPEND_LIMIT_USD,
  DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD as PROTOCOL_DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD,
  DEFAULT_TASK_CHECKPOINT_USD as PROTOCOL_DEFAULT_TASK_CHECKPOINT_USD,
  type ManagedProviderId,
  type ManagedTurnUsage,
  type SpendBudgetStatusDto,
} from '@hi0/protocol';
import { estimateUsageCostUsd } from '../pricing.js';
import { openManagedSqliteDb } from '../sqlite-world.js';
import { runInSqliteSavepoint } from '../sqlite-world-recovery.js';

export const DEFAULT_MONTHLY_LIMIT_USD = DEFAULT_MONTHLY_SPEND_LIMIT_USD;
export const DEFAULT_TASK_CHECKPOINT_USD = PROTOCOL_DEFAULT_TASK_CHECKPOINT_USD;
export const DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD = PROTOCOL_DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD;

const MICROS_PER_USD = 1_000_000;

export type SpendChannel = 'interactive' | 'proactive';

export interface SpendBudgetLimits {
  monthlyLimitUsd: number;
  taskCheckpointUsd: number;
  proactiveMonthlyLimitUsd: number;
}

export interface SpendBudgetStatus extends SpendBudgetStatusDto {
  monthKey: string;
  monthlyRemainingUsd: number;
  proactiveAvailableUsd: number;
}

export interface TaskCheckpointDecision {
  taskId: string;
  pauseRequired: boolean;
  spentUsd: number;
  checkpointUsd: number;
  lastApprovedCheckpointUsd: number;
}

export interface RecordSpendResult extends TaskCheckpointDecision {
  costUsd: number;
  monthlyAllowed: boolean;
  status: SpendBudgetStatus;
}

export interface ProactiveReservationResult {
  reserved: boolean;
  taskId: string;
  reservedUsd: number;
  reason?:
    | 'proactive_limit_exceeded'
    | 'monthly_limit_exceeded'
    | 'already_reserved'
    | 'invalid_amount';
  status: SpendBudgetStatus;
}

export interface ProactiveSettlementResult {
  settled: boolean;
  taskId: string;
  reservedUsd: number;
  actualUsd: number;
  releasedUnusedUsd: number;
  status: SpendBudgetStatus;
}

export interface ProactiveReleaseResult {
  released: boolean;
  taskId: string;
  releasedUsd: number;
  status: SpendBudgetStatus;
}

export type BudgetUpdateResult =
  | { ok: true; limits: SpendBudgetLimits }
  | {
      ok: false;
      errorCode: 'AGENT_CANNOT_RAISE_BUDGET' | 'OWNER_VERIFICATION_REQUIRED' | 'INVALID_BUDGET_VALUE';
      rejectedFields: string[];
      limits: SpendBudgetLimits;
    };

export interface SpendBudgetLedgerOptions {
  db?: DatabaseSync;
  dbPath?: string;
  initialLimits?: Partial<SpendBudgetLimits>;
}

interface ConfigRow {
  monthly_limit_micros: number;
  task_checkpoint_micros: number;
  proactive_monthly_limit_micros: number;
}

interface TaskStateRow {
  task_id: string;
  spent_micros: number;
  last_approved_micros: number;
}

interface ReservationRow {
  task_id: string;
  month_key: string;
  reserved_micros: number;
  settled_micros: number;
  status: 'reserved' | 'settled' | 'released';
}

const toMicros = (usd: number): number => Math.round(usd * MICROS_PER_USD);
const fromMicros = (micros: number): number => Math.round(micros) / MICROS_PER_USD;
const isNonNegUsd = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function formatBudgetMonthKey(now: number = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * 3-tier USD spend budget ledger backed by `node:sqlite`, reusing `pricing.ts`:
 * - Monthly total cap (default `$200.00/mo`)
 * - Per-task cumulative checkpoint pause (default every `$5.00`)
 * - Proactive background monthly cap (default `$5.00/mo`) with Reserve -> Settle -> Release
 * Enforces Hermes monotonic tightening: agents can only lower limits, never raise them.
 */
export class SpendBudgetLedger {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private savepointSeq = 0;

  constructor(options: SpendBudgetLedgerOptions = {}) {
    if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openManagedSqliteDb(options.dbPath ?? ':memory:');
      this.ownsDb = true;
    }
    this.ensureSchema(options.initialLimits);
  }

  private ensureSchema(initial?: Partial<SpendBudgetLimits>): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hi0_spend_budget_config (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        monthly_limit_micros INTEGER NOT NULL,
        task_checkpoint_micros INTEGER NOT NULL,
        proactive_monthly_limit_micros INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hi0_spend_events (
        event_id TEXT PRIMARY KEY,
        month_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        session_id TEXT,
        channel TEXT NOT NULL CHECK (channel IN ('interactive', 'proactive')),
        provider_id TEXT,
        model_id TEXT,
        cost_micros INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hi0_spend_events_month ON hi0_spend_events (month_key, channel);
      CREATE TABLE IF NOT EXISTS hi0_spend_task_state (
        task_id TEXT PRIMARY KEY,
        spent_micros INTEGER NOT NULL DEFAULT 0,
        last_approved_micros INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hi0_spend_proactive_reservations (
        task_id TEXT PRIMARY KEY,
        month_key TEXT NOT NULL,
        reserved_micros INTEGER NOT NULL,
        settled_micros INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hi0_spend_proactive_res_month
        ON hi0_spend_proactive_reservations (month_key, status);
    `);

    const exists = this.db
      .prepare('SELECT singleton_id FROM hi0_spend_budget_config WHERE singleton_id = 1')
      .get();
    if (!exists) {
      const monthly = isNonNegUsd(initial?.monthlyLimitUsd)
        ? initial.monthlyLimitUsd
        : DEFAULT_MONTHLY_LIMIT_USD;
      const checkpoint = isNonNegUsd(initial?.taskCheckpointUsd)
        ? initial.taskCheckpointUsd
        : DEFAULT_TASK_CHECKPOINT_USD;
      const proactive = isNonNegUsd(initial?.proactiveMonthlyLimitUsd)
        ? initial.proactiveMonthlyLimitUsd
        : DEFAULT_PROACTIVE_MONTHLY_LIMIT_USD;
      this.db
        .prepare(
          `INSERT INTO hi0_spend_budget_config (
             singleton_id, monthly_limit_micros, task_checkpoint_micros,
             proactive_monthly_limit_micros, updated_by, updated_at
           ) VALUES (1, ?, ?, ?, 'default', ?)`,
        )
        .run(toMicros(monthly), toMicros(checkpoint), toMicros(proactive), Date.now());
    }
  }

  private inSavepoint<T>(fn: () => T): T {
    this.savepointSeq += 1;
    return runInSqliteSavepoint(this.db, `hi0_sb_${this.savepointSeq}`, fn);
  }

  private getConfigRow(): ConfigRow {
    return this.db
      .prepare(
        `SELECT monthly_limit_micros, task_checkpoint_micros, proactive_monthly_limit_micros
         FROM hi0_spend_budget_config WHERE singleton_id = 1`,
      )
      .get() as unknown as ConfigRow;
  }

  private writeLimits(next: SpendBudgetLimits, updatedBy: 'owner' | 'agent_tighten', now: number): void {
    this.db
      .prepare(
        `UPDATE hi0_spend_budget_config
         SET monthly_limit_micros = ?, task_checkpoint_micros = ?, proactive_monthly_limit_micros = ?,
             updated_by = ?, updated_at = ?
         WHERE singleton_id = 1`,
      )
      .run(
        toMicros(next.monthlyLimitUsd),
        toMicros(next.taskCheckpointUsd),
        toMicros(next.proactiveMonthlyLimitUsd),
        updatedBy,
        now,
      );
  }

  getLimits(): SpendBudgetLimits {
    const row = this.getConfigRow();
    return {
      monthlyLimitUsd: fromMicros(row.monthly_limit_micros),
      taskCheckpointUsd: fromMicros(row.task_checkpoint_micros),
      proactiveMonthlyLimitUsd: fromMicros(row.proactive_monthly_limit_micros),
    };
  }

  getStatus(now: number = Date.now()): SpendBudgetStatus {
    const monthKey = formatBudgetMonthKey(now);
    const cfg = this.getConfigRow();
    const sum = (sql: string, ...args: string[]): number =>
      Number((this.db.prepare(sql).get(...args) as { total: number }).total ?? 0);

    const monthlySpent = sum('SELECT COALESCE(SUM(cost_micros), 0) AS total FROM hi0_spend_events WHERE month_key = ?', monthKey);
    const proactiveSpent = sum(
      `SELECT COALESCE(SUM(cost_micros), 0) AS total FROM hi0_spend_events WHERE month_key = ? AND channel = 'proactive'`,
      monthKey,
    );
    const proactiveReserved = sum(
      `SELECT COALESCE(SUM(reserved_micros), 0) AS total FROM hi0_spend_proactive_reservations WHERE month_key = ? AND status = 'reserved'`,
      monthKey,
    );

    return {
      monthKey,
      monthlyLimitUsd: fromMicros(cfg.monthly_limit_micros),
      monthlySpentUsd: fromMicros(monthlySpent),
      monthlyRemainingUsd: fromMicros(Math.max(0, cfg.monthly_limit_micros - monthlySpent - proactiveReserved)),
      taskCheckpointUsd: fromMicros(cfg.task_checkpoint_micros),
      proactiveMonthlyLimitUsd: fromMicros(cfg.proactive_monthly_limit_micros),
      proactiveSpentUsd: fromMicros(proactiveSpent),
      proactiveReservedUsd: fromMicros(proactiveReserved),
      proactiveAvailableUsd: fromMicros(
        Math.max(0, cfg.proactive_monthly_limit_micros - proactiveSpent - proactiveReserved),
      ),
      updatedAt: now,
    };
  }

  checkMonthlyCap(
    projectedAdditionalUsd: number = 0,
    now: number = Date.now(),
  ): { allowed: boolean; remainingUsd: number; status: SpendBudgetStatus } {
    const status = this.getStatus(now);
    const projected = isNonNegUsd(projectedAdditionalUsd)
      ? toMicros(projectedAdditionalUsd)
      : Number.POSITIVE_INFINITY;
    return {
      allowed: projected <= toMicros(status.monthlyRemainingUsd),
      remainingUsd: status.monthlyRemainingUsd,
      status,
    };
  }

  /** Hermes monotonic tightening: agents can ONLY lower limits, NEVER raise them. */
  tightenBudgetByAgent(proposed: Partial<SpendBudgetLimits>, now: number = Date.now()): BudgetUpdateResult {
    return this.inSavepoint(() => {
      const current = this.getLimits();
      const invalidFields: string[] = [];
      const raisedFields: string[] = [];
      for (const key of ['monthlyLimitUsd', 'taskCheckpointUsd', 'proactiveMonthlyLimitUsd'] as const) {
        const val = proposed[key];
        if (val === undefined) continue;
        if (!isNonNegUsd(val)) invalidFields.push(key);
        else if (toMicros(val) > toMicros(current[key])) raisedFields.push(key);
      }
      if (invalidFields.length > 0) {
        return { ok: false, errorCode: 'INVALID_BUDGET_VALUE', rejectedFields: invalidFields, limits: current };
      }
      if (raisedFields.length > 0) {
        return { ok: false, errorCode: 'AGENT_CANNOT_RAISE_BUDGET', rejectedFields: raisedFields, limits: current };
      }
      this.writeLimits({ ...current, ...proposed }, 'agent_tighten', now);
      return { ok: true, limits: this.getLimits() };
    });
  }

  /** Owner-only budget update (may raise or lower caps); fails closed unless `ownerVerified === true`. */
  updateBudgetByOwner(
    proposed: Partial<SpendBudgetLimits>,
    auth: { ownerVerified: boolean },
    now: number = Date.now(),
  ): BudgetUpdateResult {
    return this.inSavepoint(() => {
      const current = this.getLimits();
      if (!auth || auth.ownerVerified !== true) {
        return {
          ok: false,
          errorCode: 'OWNER_VERIFICATION_REQUIRED',
          rejectedFields: Object.keys(proposed),
          limits: current,
        };
      }
      const invalidFields = Object.entries(proposed)
        .filter(([, val]) => val !== undefined && !isNonNegUsd(val))
        .map(([key]) => key);
      if (invalidFields.length > 0) {
        return { ok: false, errorCode: 'INVALID_BUDGET_VALUE', rejectedFields: invalidFields, limits: current };
      }
      this.writeLimits({ ...current, ...proposed }, 'owner', now);
      return { ok: true, limits: this.getLimits() };
    });
  }

  /** Computes turn cost via `pricing.ts` (`estimateUsageCostUsd`) and records spend. */
  recordUsageSpend(input: {
    taskId: string;
    sessionId?: string;
    channel?: SpendChannel;
    providerId: ManagedProviderId | string;
    modelId: string;
    usage?: ManagedTurnUsage | null;
    fallbackCostUsd?: number;
    now?: number;
  }): RecordSpendResult {
    const estimated = estimateUsageCostUsd(input.providerId, input.modelId, input.usage);
    const costUsd = estimated !== null ? estimated : isNonNegUsd(input.fallbackCostUsd) ? input.fallbackCostUsd : 0;
    return this.recordSpendUsd({
      taskId: input.taskId,
      sessionId: input.sessionId,
      channel: input.channel,
      providerId: input.providerId,
      modelId: input.modelId,
      costUsd,
      now: input.now,
    });
  }

  recordSpendUsd(input: {
    taskId: string;
    sessionId?: string;
    channel?: SpendChannel;
    providerId?: string;
    modelId?: string;
    costUsd: number;
    now?: number;
  }): RecordSpendResult {
    if (!isNonNegUsd(input.costUsd)) throw new Error(`Invalid spend amount: ${String(input.costUsd)}`);
    const now = input.now ?? Date.now();
    const costMicros = toMicros(input.costUsd);

    return this.inSavepoint(() => {
      this.db
        .prepare(
          `INSERT INTO hi0_spend_events (
             event_id, month_key, task_id, session_id, channel, provider_id, model_id, cost_micros, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          formatBudgetMonthKey(now),
          input.taskId,
          input.sessionId ?? null,
          input.channel ?? 'interactive',
          input.providerId ?? null,
          input.modelId ?? null,
          costMicros,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO hi0_spend_task_state (task_id, spent_micros, last_approved_micros, updated_at)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(task_id) DO UPDATE SET spent_micros = spent_micros + excluded.spent_micros, updated_at = excluded.updated_at`,
        )
        .run(input.taskId, costMicros, now);

      const checkpoint = this.checkTaskCheckpoint(input.taskId);
      const status = this.getStatus(now);
      const monthlyAllowed =
        toMicros(status.monthlySpentUsd) + toMicros(status.proactiveReservedUsd) <= toMicros(status.monthlyLimitUsd);
      return { ...checkpoint, costUsd: fromMicros(costMicros), monthlyAllowed, status };
    });
  }

  checkTaskCheckpoint(taskId: string): TaskCheckpointDecision {
    const cfg = this.getConfigRow();
    const row = this.db
      .prepare('SELECT task_id, spent_micros, last_approved_micros FROM hi0_spend_task_state WHERE task_id = ?')
      .get(taskId) as unknown as TaskStateRow | undefined;
    const spent = row ? Number(row.spent_micros) : 0;
    const approved = row ? Number(row.last_approved_micros) : 0;
    const nextCheckpoint = approved + cfg.task_checkpoint_micros;
    return {
      taskId,
      pauseRequired: cfg.task_checkpoint_micros > 0 && spent >= nextCheckpoint,
      spentUsd: fromMicros(spent),
      checkpointUsd: fromMicros(nextCheckpoint),
      lastApprovedCheckpointUsd: fromMicros(approved),
    };
  }

  approveTaskCheckpointContinuation(
    taskId: string,
    auth: { ownerVerified: boolean },
    now: number = Date.now(),
  ): TaskCheckpointDecision {
    if (!auth || auth.ownerVerified !== true) {
      throw new Error('Owner verification is required to resume a paused spend checkpoint');
    }
    return this.inSavepoint(() => {
      const row = this.db
        .prepare('SELECT task_id, spent_micros, last_approved_micros FROM hi0_spend_task_state WHERE task_id = ?')
        .get(taskId) as unknown as TaskStateRow | undefined;
      if (!row) {
        this.db
          .prepare('INSERT INTO hi0_spend_task_state (task_id, spent_micros, last_approved_micros, updated_at) VALUES (?, 0, 0, ?)')
          .run(taskId, now);
      } else {
        this.db
          .prepare('UPDATE hi0_spend_task_state SET last_approved_micros = ?, updated_at = ? WHERE task_id = ?')
          .run(Math.max(Number(row.spent_micros), Number(row.last_approved_micros)), now, taskId);
      }
      return this.checkTaskCheckpoint(taskId);
    });
  }

  reserveProactiveBudget(taskId: string, maxUsd: number, now: number = Date.now()): ProactiveReservationResult {
    const deny = (
      reason: NonNullable<ProactiveReservationResult['reason']>,
      status: SpendBudgetStatus,
    ): ProactiveReservationResult => ({ reserved: false, taskId, reservedUsd: 0, reason, status });

    if (!isNonNegUsd(maxUsd) || maxUsd <= 0) return deny('invalid_amount', this.getStatus(now));
    const maxMicros = toMicros(maxUsd);
    const monthKey = formatBudgetMonthKey(now);

    return this.inSavepoint(() => {
      const existing = this.db
        .prepare('SELECT * FROM hi0_spend_proactive_reservations WHERE task_id = ?')
        .get(taskId) as unknown as ReservationRow | undefined;
      if (existing && existing.status === 'reserved') return deny('already_reserved', this.getStatus(now));

      const status = this.getStatus(now);
      if (maxMicros > toMicros(status.proactiveAvailableUsd)) return deny('proactive_limit_exceeded', status);
      if (maxMicros > toMicros(status.monthlyRemainingUsd)) return deny('monthly_limit_exceeded', status);

      this.db
        .prepare(
          `INSERT INTO hi0_spend_proactive_reservations (
             task_id, month_key, reserved_micros, settled_micros, status, created_at, updated_at
           ) VALUES (?, ?, ?, 0, 'reserved', ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             month_key = excluded.month_key, reserved_micros = excluded.reserved_micros,
             settled_micros = 0, status = 'reserved', updated_at = excluded.updated_at`,
        )
        .run(taskId, monthKey, maxMicros, now, now);

      return { reserved: true, taskId, reservedUsd: fromMicros(maxMicros), status: this.getStatus(now) };
    });
  }

  settleProactiveBudget(taskId: string, actualUsd: number, now: number = Date.now()): ProactiveSettlementResult {
    if (!isNonNegUsd(actualUsd)) throw new Error(`Invalid settlement amount: ${String(actualUsd)}`);
    const actualMicros = toMicros(actualUsd);

    return this.inSavepoint(() => {
      const existing = this.db
        .prepare('SELECT * FROM hi0_spend_proactive_reservations WHERE task_id = ?')
        .get(taskId) as unknown as ReservationRow | undefined;
      if (!existing || existing.status !== 'reserved') {
        return { settled: false, taskId, reservedUsd: 0, actualUsd: 0, releasedUnusedUsd: 0, status: this.getStatus(now) };
      }

      this.db
        .prepare(`UPDATE hi0_spend_proactive_reservations SET status = 'settled', settled_micros = ?, updated_at = ? WHERE task_id = ?`)
        .run(actualMicros, now, taskId);
      if (actualMicros > 0) {
        this.db
          .prepare(
            `INSERT INTO hi0_spend_events (
               event_id, month_key, task_id, session_id, channel, provider_id, model_id, cost_micros, created_at
             ) VALUES (?, ?, ?, NULL, 'proactive', NULL, NULL, ?, ?)`,
          )
          .run(randomUUID(), existing.month_key, taskId, actualMicros, now);
      }

      const reservedMicros = Number(existing.reserved_micros);
      return {
        settled: true,
        taskId,
        reservedUsd: fromMicros(reservedMicros),
        actualUsd: fromMicros(actualMicros),
        releasedUnusedUsd: fromMicros(Math.max(0, reservedMicros - actualMicros)),
        status: this.getStatus(now),
      };
    });
  }

  /** Matching Nod #2614: releases 100% of a proactive reservation when cancelled before dispatch. */
  releaseProactiveReservation(taskId: string, now: number = Date.now()): ProactiveReleaseResult {
    return this.inSavepoint(() => {
      const existing = this.db
        .prepare('SELECT * FROM hi0_spend_proactive_reservations WHERE task_id = ?')
        .get(taskId) as unknown as ReservationRow | undefined;
      if (!existing || existing.status !== 'reserved') {
        return { released: false, taskId, releasedUsd: 0, status: this.getStatus(now) };
      }
      this.db
        .prepare(`UPDATE hi0_spend_proactive_reservations SET status = 'released', settled_micros = 0, updated_at = ? WHERE task_id = ?`)
        .run(now, taskId);
      return {
        released: true,
        taskId,
        releasedUsd: fromMicros(Number(existing.reserved_micros)),
        status: this.getStatus(now),
      };
    });
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
