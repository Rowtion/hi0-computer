import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { world, type Durability, type World, type WorldLease, type WorldOptions } from 'libfx/durable-world';
import {
  FLUSH_MAX_TRANSIENT_RETRIES,
  QUEUE_WRITE_MAX_TRANSIENT_RETRIES,
  computeTransientBackoffMs,
  isTransientSqliteError,
} from './sqlite-retry.js';
import * as worldPruning from './sqlite-world-pruning.js';

const encoder = new TextEncoder();
const MAX_CLOSED_STREAMS_CACHE_SIZE = 1024;
const QUEUE_IN_PROCESS_RECOVERY_INTERVAL_MS = 5000;

export interface OpenSqliteOptions {
  /** Absolute or relative path to SQLite DB file, or `':memory:'` for ephemeral tests. */
  dbPath: string;
}

/**
 * Opens a Node built-in `node:sqlite` (`DatabaseSync`) database configured with
 * WAL journaling, 5000ms busy timeout, foreign keys, and `0o700` dir / `0o600` file permissions.
 */
export function openManagedSqliteDb(dbPath: string): DatabaseSync {
  const isMemory = dbPath === ':memory:';
  const targetPath = isMemory ? ':memory:' : resolve(dbPath);

  if (!isMemory) {
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort on platforms without POSIX chmod semantics
    }
  }

  const db = new DatabaseSync(targetPath);
  if (!isMemory) {
    hardenSqliteFilePermissions(targetPath);
  }

  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);

  if (!isMemory) {
    hardenSqliteFilePermissions(targetPath);
  }

  return db;
}

export function hardenSqliteFilePermissions(dbPath: string): void {
  if (dbPath === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${dbPath}${suffix}`;
    if (existsSync(candidate)) {
      try {
        chmodSync(candidate, 0o600);
      } catch {
        // Best-effort on non-POSIX filesystems
      }
    }
  }
}

export class WorldHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly seqInBand?: number;

  constructor(
    message: string,
    status: number,
    extra?: { name?: string; code?: string; seqInBand?: number },
  ) {
    super(message);
    this.name = extra?.name ?? 'WorldHttpError';
    this.status = status;
    if (extra?.code !== undefined) this.code = extra.code;
    if (extra?.seqInBand !== undefined) this.seqInBand = extra.seqInBand;
  }
}

export interface WorldEventCreateInput {
  eventType: string;
  correlationId?: string;
  specVersion?: number;
  eventData?: Record<string, unknown>;
}

export interface WorldEventCreateParams {
  eventCount?: number;
  inBand?: boolean;
  expectedSeqInBand?: number;
  resolveData?: 'all' | 'none';
}

export interface WorldEventsListParams {
  runId: string;
  pagination?: {
    sortOrder?: 'asc' | 'desc';
    limit?: number;
    cursor?: string;
  };
  resolveData?: 'all' | 'none';
}

export interface WorldStoredEvent {
  runId: string;
  eventId: string;
  eventType: string;
  correlationId?: string;
  specVersion?: number;
  eventData?: Record<string, unknown>;
  createdAt: Date;
}

export interface WorldQueueMessageMeta {
  queueName: string;
  messageId: string;
  attempt: number;
  deliveryCount: number;
  createdAt?: Date;
}

export interface SqliteDurableWorldOptions {
  /** Existing `DatabaseSync` instance (if shared with `ManagedSessionStore`) or omitted when `dbPath` is given. */
  db?: DatabaseSync;
  /** SQLite database file path (or `':memory:'`) when `SqliteDurableWorld` opens its own connection. */
  dbPath?: string;
  /** Unique process-boot identifier for instant crash-lease detection; defaults to a fresh UUID per instance. */
  bootId?: string;
  /** Logical store identifier used by `libfx` to isolate agent registries across separate DBs. */
  storeKey?: string;
  /** Poll interval in ms for cross-connection stream tailing fallback. Default 200ms. */
  streamPollMs?: number;
  /** Flush window in ms for batching stream chunk writes. Default 30ms. */
  streamFlushWindowMs?: number;
  /** Max buffered bytes per stream before flushing immediately. Default 2048 bytes. */
  streamFlushMaxBytes?: number;
  /** Maximum queue delivery attempts before marking a poisoned message failed. Default 16. */
  maxQueueAttempts?: number;
}

const DEFAULT_STREAM_FLUSH_WINDOW_MS = 30;
const DEFAULT_STREAM_FLUSH_MAX_BYTES = 2048;

interface PendingStreamChunk {
  index: number;
  isText: 0 | 1;
  data: Uint8Array;
}

interface PendingStreamBatch {
  runId: string;
  name: string;
  startIndex: number;
  chunks: PendingStreamChunk[];
  bytes: number;
  timer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
}

interface EventRow {
  run_id: string;
  slot: number;
  event_id: string;
  event_type: string;
  correlation_id: string | null;
  spec_version: number | null;
  step_name: string | null;
  input_blob: Uint8Array | null;
  event_data_json: string | null;
  created_at: number;
}

interface EventListRow {
  next_slot: number;
  seq_in_band: number;
  run_id: string | null;
  slot: number | null;
  event_id: string | null;
  event_type: string | null;
  correlation_id: string | null;
  spec_version: number | null;
  step_name: string | null;
  input_blob: Uint8Array | null;
  event_data_json: string | null;
  created_at: number | null;
}

interface QueueRow {
  seq: number;
  message_id: string;
  queue_name: string;
  idempotency_key: string | null;
  payload_json: string;
  status: string;
  attempt: number;
  available_at: number;
  created_at: number;
}

interface SideEffectLedgerRow {
  intent_id: string;
  session_id: string;
  tool_name: string;
  args_hash: string;
  args_summary: string;
  outcome: string;
  boot_id: string;
  result_summary: string | null;
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

type SideEffectOutcome = 'in_flight' | 'not_executed' | 'returned' | 'unknown';

type SideEffectBeginDecision =
  | 'execute'
  | 'already_returned'
  | 'blocked_unknown'
  | 'blocked_in_flight';

interface SideEffectIntentRecord {
  intentId: string;
  sessionId: string;
  toolName: string;
  argsHash: string;
  argsSummary: string;
  outcome: SideEffectOutcome;
  bootId: string;
  resultSummary: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

function mapSideEffectRow(row: SideEffectLedgerRow): SideEffectIntentRecord {
  const outcome: SideEffectOutcome =
    row.outcome === 'in_flight' ||
    row.outcome === 'not_executed' ||
    row.outcome === 'returned' ||
    row.outcome === 'unknown'
      ? row.outcome
      : 'unknown';
  return {
    intentId: row.intent_id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    argsHash: row.args_hash,
    argsSummary: row.args_summary,
    outcome,
    bootId: row.boot_id,
    resultSummary: row.result_summary,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatEventId(slot: number): string {
  return `evnt_${String(slot).padStart(26, '0')}`;
}

/**
 * Generates a fresh 32-character lowercase hex run token (without `wrun_` prefix),
 * matching `libfx/durable-world`'s `World.createRunId()` contract (where `libfx`
 * prepends `wrun_` to produce `wrun_<32hex>` matching `/^wrun_[0-9A-Za-z]{10,64}$/`).
 */
export function createRawRunToken(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Generates a full `wrun_<32hex>` session ID valid across both `ManagedSessionStore`
 * and `libfx`'s World-backed session validator (`/ ^wrun_[0-9A-Za-z]{10,64}$ /`).
 */
export function createDurableSessionId(): string {
  return `wrun_${createRawRunToken()}`;
}

export function encodeLeaseHost(hostName: string, bootId: string): string {
  return `${hostName}#${bootId}`;
}

export function parseLeaseHost(raw: unknown): { hostName: string; bootId: string | null } | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const idx = raw.lastIndexOf('#');
  if (idx === -1) {
    return { hostName: raw, bootId: null };
  }
  return {
    hostName: raw.slice(0, idx),
    bootId: raw.slice(idx + 1) || null,
  };
}

/**
 * SQLite WAL implementation of `libfx/durable-world`'s `World` interface.
 * Provides ACID gapless event logs with in-band writer fencing, UTF-8 + binary SHA-256
 * image chunk streams, and durable zero-polling in-process queue delivery.
 */
export class SqliteDurableWorld implements World {
  readonly specVersion = 2;
  readonly capabilities = { inBandFence: true } as const;
  readonly db: DatabaseSync;
  readonly bootId: string;
  readonly storeKey: string;
  private readonly ownsDb: boolean;
  private readonly streamBus = new EventEmitter();
  private readonly handlers = new Map<string, (request: Request) => Promise<Response>>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly inFlightQueueSeqs = new Set<number>();
  private readonly pendingStreamBatches = new Map<string, PendingStreamBatch>();
  private readonly closedStreams = new Set<string>();
  private readonly streamPollMs: number;
  private readonly streamFlushWindowMs: number;
  private readonly streamFlushMaxBytes: number;
  private readonly maxPendingStreamBytes: number;
  private readonly maxQueueAttempts: number;
  private readonly stmtSelectStreamMeta: StatementSync;
  private readonly stmtInsertStreamChunk: StatementSync;
  private readonly stmtUpsertStreamMeta: StatementSync;
  private readonly stmtSelectStreamChunks: StatementSync;
  private readonly stmtCloseStream: StatementSync;
  private readonly stmtListEventsDescWithCursor: StatementSync;
  private readonly stmtListEventsDesc: StatementSync;
  private readonly stmtListEventsAscWithCursor: StatementSync;
  private readonly stmtListEventsAsc: StatementSync;
  private closed = false;
  private paused = false;
  private txCounter = 0;
  private drainErrorStreak = 0;
  private queueRecoveryErrorStreak = 0;
  private queueRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicQueueRecoveryTimer: ReturnType<typeof setInterval> | null = null;

  readonly events: World['events'];
  readonly streams: World['streams'] & {
    closeStream(runId: string, name: string): Promise<void>;
  };

  constructor(options: SqliteDurableWorldOptions = {}) {
    if (!options.db && !options.dbPath) {
      this.db = openManagedSqliteDb(':memory:');
      this.ownsDb = true;
      this.storeKey = options.storeKey ?? `memory:${randomUUID()}`;
    } else if (options.db) {
      this.db = options.db;
      this.ownsDb = false;
      this.storeKey =
        options.storeKey ??
        (options.dbPath && options.dbPath !== ':memory:'
          ? resolve(options.dbPath)
          : `shared:${randomUUID()}`);
    } else {
      const dbPath = options.dbPath!;
      this.db = openManagedSqliteDb(dbPath);
      this.ownsDb = true;
      this.storeKey =
        options.storeKey ?? (dbPath === ':memory:' ? `memory:${randomUUID()}` : resolve(dbPath));
    }

    this.bootId = options.bootId ?? randomUUID();
    this.streamBus.setMaxListeners(0);
    this.streamPollMs = options.streamPollMs ?? 200;
    this.streamFlushWindowMs = Math.max(
      0,
      options.streamFlushWindowMs ?? DEFAULT_STREAM_FLUSH_WINDOW_MS,
    );
    this.streamFlushMaxBytes = Math.max(
      1,
      options.streamFlushMaxBytes ?? DEFAULT_STREAM_FLUSH_MAX_BYTES,
    );
    this.maxPendingStreamBytes = Math.max(this.streamFlushMaxBytes * 64, 512 * 1024);
    this.maxQueueAttempts = options.maxQueueAttempts ?? 16;

    this.initSchema();
    this.stmtSelectStreamMeta = this.db.prepare(
      'SELECT next_index, closed FROM fx_world_streams WHERE run_id = ? AND stream_name = ?',
    );
    this.stmtInsertStreamChunk = this.db.prepare(
      `INSERT INTO fx_world_stream_chunks (
        run_id, stream_name, chunk_index, is_text, data, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertStreamMeta = this.db.prepare(
      `INSERT INTO fx_world_streams (run_id, stream_name, next_index, closed, updated_at)
       VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(run_id, stream_name) DO UPDATE SET
         next_index = excluded.next_index,
         updated_at = excluded.updated_at`,
    );
    this.stmtSelectStreamChunks = this.db.prepare(
      `SELECT chunk_index, data
       FROM fx_world_stream_chunks
       WHERE run_id = ? AND stream_name = ? AND chunk_index >= ?
       ORDER BY chunk_index ASC
       LIMIT ?`,
    );
    this.stmtCloseStream = this.db.prepare(
      `INSERT INTO fx_world_streams (run_id, stream_name, next_index, closed, updated_at)
       VALUES (?, ?, 0, 1, ?)
       ON CONFLICT(run_id, stream_name) DO UPDATE SET
         closed = 1,
         updated_at = excluded.updated_at`,
    );
    this.stmtListEventsDescWithCursor = this.db.prepare(
      `SELECT r.next_slot, r.seq_in_band,
              e.run_id, e.slot, e.event_id, e.event_type, e.correlation_id, e.spec_version,
              e.step_name, e.input_blob, e.event_data_json, e.created_at
       FROM fx_world_runs r
       LEFT JOIN fx_world_events e
         ON e.run_id = r.run_id AND e.slot < ?
       WHERE r.run_id = ?
       ORDER BY e.slot DESC
       LIMIT ?`,
    );
    this.stmtListEventsDesc = this.db.prepare(
      `SELECT r.next_slot, r.seq_in_band,
              e.run_id, e.slot, e.event_id, e.event_type, e.correlation_id, e.spec_version,
              e.step_name, e.input_blob, e.event_data_json, e.created_at
       FROM fx_world_runs r
       LEFT JOIN fx_world_events e
         ON e.run_id = r.run_id
       WHERE r.run_id = ?
       ORDER BY e.slot DESC
       LIMIT ?`,
    );
    this.stmtListEventsAscWithCursor = this.db.prepare(
      `SELECT r.next_slot, r.seq_in_band,
              e.run_id, e.slot, e.event_id, e.event_type, e.correlation_id, e.spec_version,
              e.step_name, e.input_blob, e.event_data_json, e.created_at
       FROM fx_world_runs r
       LEFT JOIN fx_world_events e
         ON e.run_id = r.run_id AND e.slot > ?
       WHERE r.run_id = ?
       ORDER BY e.slot ASC
       LIMIT ?`,
    );
    this.stmtListEventsAsc = this.db.prepare(
      `SELECT r.next_slot, r.seq_in_band,
              e.run_id, e.slot, e.event_id, e.event_type, e.correlation_id, e.spec_version,
              e.step_name, e.input_blob, e.event_data_json, e.created_at
       FROM fx_world_runs r
       LEFT JOIN fx_world_events e
         ON e.run_id = r.run_id
       WHERE r.run_id = ?
       ORDER BY e.slot ASC
       LIMIT ?`,
    );
    this.recoverOrphanedQueueDeliveries();
    this.recoverOrphanedSideEffectIntents();

    this.events = {
      create: (runId: string, data: unknown, params?: unknown) =>
        this.createEvent(
          runId,
          data as WorldEventCreateInput,
          params as WorldEventCreateParams | undefined,
        ),
      list: (params: unknown) => this.listEvents(params as WorldEventsListParams),
    };

    this.streams = {
      write: (runId: string, name: string, chunk: string | Uint8Array) =>
        this.writeStreamChunks(runId, name, [chunk]),
      writeMulti: (runId: string, name: string, chunks: Array<string | Uint8Array>) =>
        this.writeStreamChunks(runId, name, chunks),
      get: (runId: string, name: string, startIndex?: number) =>
        this.getStream(runId, name, startIndex),
      getChunks: (runId: string, name: string, opts?: { limit?: number; cursor?: string }) =>
        this.getStreamChunks(runId, name, opts),
      getInfo: (runId: string, name: string) => this.getStreamInfo(runId, name),
      closeStream: (runId: string, name: string) => this.closeStream(runId, name),
    };
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fx_world_runs (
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

      CREATE TABLE IF NOT EXISTS fx_world_events (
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

      CREATE TABLE IF NOT EXISTS fx_world_streams (
        run_id TEXT NOT NULL,
        stream_name TEXT NOT NULL,
        next_index INTEGER NOT NULL DEFAULT 0,
        closed INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stream_name)
      );

      CREATE TABLE IF NOT EXISTS fx_world_stream_chunks (
        run_id TEXT NOT NULL,
        stream_name TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        is_text INTEGER NOT NULL DEFAULT 0,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, stream_name, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS fx_world_queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        queue_name TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0,
        available_at INTEGER NOT NULL,
        boot_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fx_world_queue_ready
        ON fx_world_queue (status, available_at, seq);

      CREATE TABLE IF NOT EXISTS fx_side_effect_ledger (
        intent_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        args_summary TEXT NOT NULL,
        outcome TEXT NOT NULL,
        boot_id TEXT NOT NULL,
        result_summary TEXT,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fx_side_effect_session
        ON fx_side_effect_ledger (session_id, updated_at DESC);
    `);
  }

  private runInSavepoint<T>(fn: () => T): T {
    const sp = `sp_world_${++this.txCounter}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore rollback cleanup failure
      }
      throw err;
    }
  }

  private recoverOrphanedQueueDeliveries(): void {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE fx_world_queue
         SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
         WHERE status = 'delivering' AND (boot_id IS NULL OR boot_id != ?)`,
      )
      .run(now, now, this.bootId);
  }

  /**
   * Two-phase side-effect crash-recovery invariant (inspired by Apache Maka CallerIntent):
   * Any non-idempotent tool call left `in_flight` by a previous crashed/restarted Hub boot
   * MUST transition to `unknown` rather than `not_executed`, blocking blind replay.
   */
  private recoverOrphanedSideEffectIntents(): number {
    const now = Date.now();
    const res = this.db
      .prepare(
        `UPDATE fx_side_effect_ledger
         SET outcome = 'unknown',
             error_message = COALESCE(error_message, 'Process crashed or restarted before tool receipt was recorded'),
             updated_at = ?
         WHERE outcome = 'in_flight' AND boot_id != ?`,
      )
      .run(now, this.bootId);
    const count = Number(res.changes);
    if (count > 0) {
      console.warn(
        `[hi0-sqlite-world] marked ${count} orphaned in-flight side-effect intent(s) as unknown to prevent blind replay`,
      );
    }
    return count;
  }

  private scheduleQueueRecovery(delayMs: number): void {
    if (this.closed || this.paused || this.queueRecoveryTimer !== null) return;
    this.queueRecoveryTimer = setTimeout(() => {
      this.queueRecoveryTimer = null;
      if (!this.closed && !this.paused) {
        this.recoverStaleInProcessQueueDeliveries();
      }
    }, Math.max(1, delayMs));
    this.queueRecoveryTimer.unref?.();
  }

  private ensurePeriodicQueueRecovery(): void {
    if (this.closed || this.paused || this.periodicQueueRecoveryTimer !== null) return;
    this.periodicQueueRecoveryTimer = setInterval(() => {
      if (!this.closed && !this.paused) {
        this.recoverStaleInProcessQueueDeliveries();
      }
    }, QUEUE_IN_PROCESS_RECOVERY_INTERVAL_MS);
    this.periodicQueueRecoveryTimer.unref?.();
  }

  private recoverStaleInProcessQueueDeliveries(): void {
    if (this.closed || this.paused) return;
    try {
      const deliveringRows = this.db
        .prepare(
          `SELECT seq
           FROM fx_world_queue
           WHERE status = 'delivering' AND boot_id = ?`,
        )
        .all(this.bootId) as unknown as Array<{ seq: number }>;

      const orphanedSeqs = deliveringRows
        .map((row) => row.seq)
        .filter((seq) => !this.inFlightQueueSeqs.has(seq));

      if (orphanedSeqs.length === 0) {
        this.queueRecoveryErrorStreak = 0;
        return;
      }

      const recovered = this.runInSavepoint(() => {
        const now = Date.now();
        const resetStmt = this.db.prepare(
          `UPDATE fx_world_queue
           SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
           WHERE seq = ? AND status = 'delivering' AND boot_id = ?`,
        );
        let count = 0;
        for (const seq of orphanedSeqs) {
          if (this.inFlightQueueSeqs.has(seq)) continue;
          const res = resetStmt.run(now, now, seq, this.bootId);
          if (Number(res.changes) > 0) {
            count += 1;
          }
        }
        return count;
      });

      this.queueRecoveryErrorStreak = 0;
      if (recovered > 0 && !this.closed) {
        console.warn(
          `[hi0-sqlite-world] recovered ${recovered} wedged in-process queue delivery row(s) back to pending`,
        );
        this.scheduleDrain(0);
      }
    } catch (err) {
      if (this.closed) return;
      if (isTransientSqliteError(err)) {
        const delayMs = computeTransientBackoffMs(this.queueRecoveryErrorStreak);
        this.queueRecoveryErrorStreak += 1;
        console.warn(
          `[hi0-sqlite-world] transient SQLite error during in-process queue recovery; retrying in ${delayMs}ms:`,
          err,
        );
        this.scheduleQueueRecovery(delayMs);
        return;
      }
      this.queueRecoveryErrorStreak = 0;
      console.error('[hi0-sqlite-world] in-process queue recovery failed:', err);
    }
  }

  /**
   * Returns the raw `<32hex>` run token expected by `libfx` (which prepends `wrun_`).
   * Use `newSessionId()` when you want the full `wrun_<32hex>` session ID directly.
   */
  createRunId(): string {
    return createRawRunToken();
  }

  /**
   * Mints a full `wrun_<32hex>` session ID compatible with `fxAgent.session(id)`.
   */
  newSessionId(): string {
    return `wrun_${this.createRunId()}`;
  }

  getDeploymentId(): string {
    return 'hi0-managed-agent';
  }

  private hydrateEventRow(row: EventRow, resolveData: 'all' | 'none' = 'all'): WorldStoredEvent {
    const event: WorldStoredEvent = {
      runId: row.run_id,
      eventId: row.event_id,
      eventType: row.event_type,
      createdAt: new Date(row.created_at),
    };
    if (row.correlation_id !== null) {
      event.correlationId = row.correlation_id;
    }
    if (row.spec_version !== null) {
      event.specVersion = row.spec_version;
    }
    if (resolveData !== 'none') {
      let dataObj: Record<string, unknown> | undefined;
      if (row.event_data_json) {
        try {
          dataObj = JSON.parse(row.event_data_json) as Record<string, unknown>;
        } catch {
          dataObj = undefined;
        }
      }
      if (row.step_name !== null || row.input_blob !== null) {
        dataObj = { ...(dataObj ?? {}) };
        if (row.step_name !== null) {
          dataObj.stepName = row.step_name;
        }
        if (row.input_blob !== null) {
          // Clone out of SQLite's transient backing view so callers always get an independent Uint8Array
          dataObj.input = new Uint8Array(row.input_blob);
        }
      }
      if (dataObj !== undefined) {
        event.eventData = dataObj;
      }
    }
    return event;
  }

  private createEvent(
    runIdArg: string,
    input: WorldEventCreateInput,
    params?: WorldEventCreateParams,
  ): {
    event: WorldStoredEvent;
    allocated?: number;
    events?: WorldStoredEvent[];
    cursor?: string | null;
    hasMore?: boolean;
  } {
    if (!input || typeof input.eventType !== 'string') {
      throw new WorldHttpError('eventType is required', 400);
    }
    const runId =
      input.eventType === 'run_created' && (!runIdArg || runIdArg.length === 0)
        ? this.newSessionId()
        : runIdArg;
    if (!runId) {
      throw new WorldHttpError('runId is required', 400);
    }

    const resolveData = params?.resolveData ?? 'all';

    const result = this.runInSavepoint(() => {
      const now = Date.now();
      const existingRun = this.db
        .prepare(
          'SELECT run_id, status, next_slot, seq_in_band, spec_version FROM fx_world_runs WHERE run_id = ?',
        )
        .get(runId) as
        | {
            run_id: string;
            status: string;
            next_slot: number;
            seq_in_band: number;
            spec_version: number | null;
          }
        | undefined;

      let slot: number;
      let allocated: number | undefined;
      const specVersion = input.specVersion ?? existingRun?.spec_version ?? this.specVersion;

      if (input.eventType === 'run_created') {
        if (existingRun) {
          throw new WorldHttpError(`Workflow run "${runId}" already exists`, 409);
        }
        const deploymentId =
          typeof input.eventData?.deploymentId === 'string'
            ? input.eventData.deploymentId
            : 'libfx';
        const workflowName =
          typeof input.eventData?.workflowName === 'string'
            ? input.eventData.workflowName
            : 'libfx/session';

        slot = 1;
        this.db
          .prepare(
            `INSERT INTO fx_world_runs (
              run_id, status, deployment_id, workflow_name, spec_version,
              next_slot, seq_in_band, created_at, updated_at
            ) VALUES (?, 'pending', ?, ?, ?, 2, 1, ?, ?)`,
          )
          .run(runId, deploymentId, workflowName, specVersion, now, now);
      } else {
        if (!existingRun) {
          throw new WorldHttpError(`Workflow run "${runId}" not found`, 404);
        }

        if (input.eventType === 'run_started') {
          if (existingRun.status === 'running') {
            throw new WorldHttpError(`Workflow run "${runId}" already started`, 409);
          }
          slot = existingRun.next_slot;
          this.db
            .prepare(
              `UPDATE fx_world_runs
               SET status = 'running', next_slot = ?, updated_at = ?
               WHERE run_id = ?`,
            )
            .run(slot + 1, now, runId);
        } else {
          if (params?.inBand === true && params.expectedSeqInBand !== undefined) {
            if (existingRun.seq_in_band !== params.expectedSeqInBand) {
              throw new WorldHttpError(
                `In-band writer fence superseded on run "${runId}" (expected ${params.expectedSeqInBand}, actual ${existingRun.seq_in_band})`,
                412,
                {
                  name: 'InBandSupersededError',
                  code: 'in-band-superseded',
                  seqInBand: existingRun.seq_in_band,
                },
              );
            }
            allocated = 1;
          }

          slot = existingRun.next_slot;
          const nextSeqInBand = existingRun.seq_in_band + (allocated ?? 0);
          const nextStatus =
            input.eventType === 'run_completed'
              ? 'completed'
              : input.eventType === 'run_failed'
                ? 'failed'
                : input.eventType === 'run_cancelled'
                  ? 'cancelled'
                  : existingRun.status;

          this.db
            .prepare(
              `UPDATE fx_world_runs
               SET status = ?, next_slot = ?, seq_in_band = ?, updated_at = ?
               WHERE run_id = ?`,
            )
            .run(nextStatus, slot + 1, nextSeqInBand, now, runId);
        }
      }

      let stepName: string | null = null;
      let inputBlob: Uint8Array | null = null;
      let eventDataJson: string | null = null;

      if (input.eventData && input.eventType !== 'run_started') {
        const rest: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(input.eventData)) {
          if (key === 'stepName' && typeof val === 'string') {
            stepName = val;
          } else if (key === 'input' && (val instanceof Uint8Array || ArrayBuffer.isView(val))) {
            const view = val as ArrayBufferView;
            inputBlob = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          } else {
            rest[key] = val;
          }
        }
        if (Object.keys(rest).length > 0) {
          eventDataJson = JSON.stringify(rest);
        }
      }

      const eventId = formatEventId(slot);
      this.db
        .prepare(
          `INSERT INTO fx_world_events (
            run_id, slot, event_id, event_type, correlation_id, spec_version,
            step_name, input_blob, event_data_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          runId,
          slot,
          eventId,
          input.eventType,
          input.correlationId ?? null,
          specVersion ?? null,
          stepName,
          inputBlob,
          eventDataJson,
          now,
        );

      const storedRow: EventRow = {
        run_id: runId,
        slot,
        event_id: eventId,
        event_type: input.eventType,
        correlation_id: input.correlationId ?? null,
        spec_version: specVersion ?? null,
        step_name: stepName,
        input_blob: inputBlob,
        event_data_json: eventDataJson,
        created_at: now,
      };

      const createdEvent = this.hydrateEventRow(storedRow, resolveData);

      if (
        typeof params?.eventCount === 'number' &&
        Number.isSafeInteger(params.eventCount) &&
        params.eventCount >= 0 &&
        slot > params.eventCount + 1
      ) {
        const betweenRows = this.db
          .prepare(
            `SELECT run_id, slot, event_id, event_type, correlation_id, spec_version,
                    step_name, input_blob, event_data_json, created_at
             FROM fx_world_events
             WHERE run_id = ? AND slot > ? AND slot < ?
             ORDER BY slot ASC`,
          )
          .all(runId, params.eventCount, slot) as unknown as EventRow[];

        return {
          event: createdEvent,
          ...(allocated !== undefined ? { allocated } : {}),
          events: betweenRows.map((r) => this.hydrateEventRow(r, resolveData)),
          cursor: null,
          hasMore: false,
        };
      }

      return {
        event: createdEvent,
        ...(allocated !== undefined ? { allocated } : {}),
      };
    });

    if (
      input.eventType === 'run_completed' ||
      input.eventType === 'run_failed' ||
      input.eventType === 'run_cancelled'
    ) {
      this.flushPendingStreamChunksForRun(runId);
    }

    return result;
  }

  private listEvents(params: WorldEventsListParams): {
    data: WorldStoredEvent[];
    cursor: string | null;
    hasMore: boolean;
    snapshot: { seq: number; seqInBand: number };
  } {
    const runId = params?.runId;
    if (!runId) {
      throw new WorldHttpError('runId is required', 400);
    }

    const sortOrder = params.pagination?.sortOrder === 'desc' ? 'desc' : 'asc';
    const limit = Math.max(1, Math.min(1000, params.pagination?.limit ?? 100));
    const rawCursor = params.pagination?.cursor;
    const cursorSlot =
      rawCursor !== undefined && rawCursor !== '' ? Number(rawCursor) : undefined;
    const hasCursor = cursorSlot !== undefined && Number.isFinite(cursorSlot);
    const resolveData = params.resolveData ?? 'all';

    let rows: EventListRow[];
    if (sortOrder === 'desc') {
      rows = hasCursor
        ? (this.stmtListEventsDescWithCursor.all(cursorSlot, runId, limit + 1) as unknown as EventListRow[])
        : (this.stmtListEventsDesc.all(runId, limit + 1) as unknown as EventListRow[]);
    } else {
      rows = hasCursor
        ? (this.stmtListEventsAscWithCursor.all(cursorSlot, runId, limit + 1) as unknown as EventListRow[])
        : (this.stmtListEventsAsc.all(runId, limit + 1) as unknown as EventListRow[]);
    }

    if (rows.length === 0) {
      throw new WorldHttpError(`Workflow run "${runId}" not found`, 404);
    }

    const firstRow = rows[0]!;
    const snapshot = {
      seq: Math.max(0, firstRow.next_slot - 1),
      seqInBand: firstRow.seq_in_band,
    };

    if (firstRow.slot === null) {
      return {
        data: [],
        cursor: null,
        hasMore: false,
        snapshot,
      };
    }

    const hasMore = rows.length > limit;
    const pageRows = (hasMore ? rows.slice(0, limit) : rows) as unknown as EventRow[];
    const nextCursor =
      hasMore && pageRows.length > 0 ? String(pageRows[pageRows.length - 1]!.slot) : null;

    return {
      data: pageRows.map((row) => this.hydrateEventRow(row, resolveData)),
      cursor: nextCursor,
      hasMore,
      snapshot,
    };
  }

  private streamChannel(runId: string, name: string): string {
    return `stream:${runId}:${name}`;
  }

  private streamBatchKey(runId: string, name: string): string {
    return `${runId}\0${name}`;
  }

  private markStreamClosed(key: string): void {
    if (this.closedStreams.has(key)) {
      this.closedStreams.delete(key);
      this.closedStreams.add(key);
      return;
    }
    this.closedStreams.add(key);
    while (this.closedStreams.size > MAX_CLOSED_STREAMS_CACHE_SIZE) {
      const oldest = this.closedStreams.values().next().value;
      if (oldest === undefined) break;
      this.closedStreams.delete(oldest);
    }
  }

  private flushStreamChunksSync(runId: string, name: string): void {
    const key = this.streamBatchKey(runId, name);
    const batch = this.pendingStreamBatches.get(key);
    if (!batch || batch.chunks.length === 0) return;

    const committedCount = batch.chunks.length;
    const committedBytes = batch.bytes;
    const chunksToCommit = batch.chunks.slice(0, committedCount);

    try {
      this.runInSavepoint(() => {
        const now = Date.now();
        const meta = this.stmtSelectStreamMeta.get(runId, name) as
          | { next_index: number; closed: number }
          | undefined;

        if (meta?.closed === 1) {
          this.markStreamClosed(key);
          throw new WorldHttpError(`Stream "${name}" on run "${runId}" is already closed`, 409);
        }

        let nextIndex = meta?.next_index ?? 0;
        for (const chunk of chunksToCommit) {
          this.stmtInsertStreamChunk.run(runId, name, nextIndex, chunk.isText, chunk.data, now);
          nextIndex += 1;
        }

        this.stmtUpsertStreamMeta.run(runId, name, nextIndex, now);
      });
    } catch (err) {
      if (err instanceof WorldHttpError && err.status === 409) {
        if (this.pendingStreamBatches.get(key) === batch) {
          if (batch.timer !== null) {
            clearTimeout(batch.timer);
            batch.timer = null;
          }
          this.pendingStreamBatches.delete(key);
        }
      }
      throw err;
    }

    // Commit succeeded: remove only the committed snapshot from pendingStreamBatches.
    if (this.pendingStreamBatches.get(key) === batch) {
      if (batch.chunks.length <= committedCount) {
        if (batch.timer !== null) {
          clearTimeout(batch.timer);
          batch.timer = null;
        }
        this.pendingStreamBatches.delete(key);
      } else {
        batch.chunks.splice(0, committedCount);
        batch.bytes = Math.max(0, batch.bytes - committedBytes);
        batch.startIndex += committedCount;
        batch.retryCount = 0;
      }
    }

    this.streamBus.emit(this.streamChannel(runId, name));
  }

  private scheduleStreamFlush(
    runId: string,
    name: string,
    batch: PendingStreamBatch,
    delayMs: number,
  ): void {
    if (this.closed || batch.timer !== null) return;
    const key = this.streamBatchKey(runId, name);
    batch.timer = setTimeout(() => {
      batch.timer = null;
      if (this.closed) return;
      try {
        this.flushStreamChunksSync(runId, name);
      } catch (err) {
        if (this.closed) return;
        if (err instanceof WorldHttpError && err.status === 409) {
          // Confirmed stream closure; batch already evicted by flushStreamChunksSync.
          return;
        }
        const current = this.pendingStreamBatches.get(key);
        if (!current || current.chunks.length === 0) return;
        if (isTransientSqliteError(err) && current.retryCount < FLUSH_MAX_TRANSIENT_RETRIES) {
          const retryDelayMs = computeTransientBackoffMs(current.retryCount);
          current.retryCount += 1;
          console.warn(
            `[hi0-sqlite-world] transient SQLite error flushing stream "${name}" on run "${runId}" (retry ${current.retryCount}/${FLUSH_MAX_TRANSIENT_RETRIES}); retrying in ${retryDelayMs}ms:`,
            err,
          );
          this.scheduleStreamFlush(runId, name, current, retryDelayMs);
          return;
        }
        console.error(
          `[hi0-sqlite-world] failed to flush stream "${name}" on run "${runId}"; dropping ${current.chunks.length} buffered chunk(s) (${current.bytes} bytes):`,
          err,
        );
        if (current.timer !== null) {
          clearTimeout(current.timer);
          current.timer = null;
        }
        this.pendingStreamBatches.delete(key);
      }
    }, delayMs);
    batch.timer.unref?.();
  }

  private flushPendingStreamChunksForRun(runId: string): void {
    for (const batch of [...this.pendingStreamBatches.values()]) {
      if (batch.runId === runId) {
        this.flushStreamChunksSync(batch.runId, batch.name);
      }
    }
  }

  private flushAllPendingStreamChunks(): void {
    for (const batch of [...this.pendingStreamBatches.values()]) {
      this.flushStreamChunksSync(batch.runId, batch.name);
    }
  }

  private async writeStreamChunks(
    runId: string,
    name: string,
    chunks: Array<string | Uint8Array>,
  ): Promise<void> {
    if (!runId || !name) {
      throw new WorldHttpError('runId and stream name are required', 400);
    }
    if (chunks.length === 0) return;

    const key = this.streamBatchKey(runId, name);
    if (this.closedStreams.has(key)) {
      throw new WorldHttpError(`Stream "${name}" on run "${runId}" is already closed`, 409);
    }

    let batch = this.pendingStreamBatches.get(key);
    if (!batch) {
      const meta = this.stmtSelectStreamMeta.get(runId, name) as
        | { next_index: number; closed: number }
        | undefined;
      if (meta?.closed === 1) {
        this.markStreamClosed(key);
        throw new WorldHttpError(`Stream "${name}" on run "${runId}" is already closed`, 409);
      }
      batch = {
        runId,
        name,
        startIndex: meta?.next_index ?? 0,
        chunks: [],
        bytes: 0,
        timer: null,
        retryCount: 0,
      };
      this.pendingStreamBatches.set(key, batch);
    }

    for (const chunk of chunks) {
      const isText: 0 | 1 = typeof chunk === 'string' ? 1 : 0;
      const data = typeof chunk === 'string' ? encoder.encode(chunk) : new Uint8Array(chunk);
      const index = batch.startIndex + batch.chunks.length;
      batch.chunks.push({ index, isText, data });
      batch.bytes += data.byteLength;
    }

    if (
      this.streamFlushWindowMs <= 0 ||
      batch.bytes >= this.maxPendingStreamBytes ||
      (batch.bytes >= this.streamFlushMaxBytes && batch.retryCount === 0)
    ) {
      this.flushStreamChunksSync(runId, name);
      return;
    }

    this.scheduleStreamFlush(runId, name, batch, this.streamFlushWindowMs);

    this.streamBus.emit(this.streamChannel(runId, name));
  }

  private async closeStream(runId: string, name: string): Promise<void> {
    this.flushStreamChunksSync(runId, name);
    const now = Date.now();
    this.stmtCloseStream.run(runId, name, now);
    this.markStreamClosed(this.streamBatchKey(runId, name));
    this.streamBus.emit(this.streamChannel(runId, name));
  }

  private async getStreamInfo(
    runId: string,
    name: string,
  ): Promise<{ tailIndex: number; done: boolean }> {
    this.flushStreamChunksSync(runId, name);
    const meta = this.stmtSelectStreamMeta.get(runId, name) as
      | { next_index: number; closed: number }
      | undefined;

    if (!meta) {
      return { tailIndex: -1, done: false };
    }
    return {
      tailIndex: meta.next_index - 1,
      done: meta.closed === 1,
    };
  }

  private async getStreamChunks(
    runId: string,
    name: string,
    options?: { limit?: number; cursor?: string },
  ): Promise<{
    data: Array<{ index: number; data: Uint8Array }>;
    cursor: string | null;
    hasMore: boolean;
    done: boolean;
  }> {
    this.flushStreamChunksSync(runId, name);
    const limit = Math.max(1, Math.min(1000, options?.limit ?? 100));
    const startIndex =
      options?.cursor !== undefined && options.cursor !== ''
        ? Math.max(0, Number(options.cursor) || 0)
        : 0;

    const meta = this.stmtSelectStreamMeta.get(runId, name) as
      | { next_index: number; closed: number }
      | undefined;

    if (!meta) {
      return { data: [], cursor: null, hasMore: false, done: false };
    }

    const rows = this.stmtSelectStreamChunks.all(
      runId,
      name,
      startIndex,
      limit + 1,
    ) as unknown as Array<{
      chunk_index: number;
      data: Uint8Array;
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor =
      hasMore && pageRows.length > 0
        ? String(pageRows[pageRows.length - 1]!.chunk_index + 1)
        : null;

    return {
      data: pageRows.map((row) => ({
        index: row.chunk_index,
        data: new Uint8Array(row.data),
      })),
      cursor: nextCursor,
      hasMore,
      done: meta.closed === 1 && !hasMore,
    };
  }

  private getStream(runId: string, name: string, startIndex = 0): ReadableStream<Uint8Array> {
    const channel = this.streamChannel(runId, name);
    const key = this.streamBatchKey(runId, name);
    let cursor: number | null = startIndex >= 0 ? startIndex : null;
    let cancelled = false;
    let wakeWaiter: (() => void) | null = null;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const onUpdate = () => {
      wakeWaiter?.();
    };

    const cleanup = () => {
      this.streamBus.off(channel, onUpdate);
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      const pendingWake = wakeWaiter;
      wakeWaiter = null;
      pendingWake?.();
    };

    return new ReadableStream<Uint8Array>({
      start: () => {
        this.streamBus.on(channel, onUpdate);
      },
      pull: async (controller) => {
        while (!cancelled && !this.closed) {
          const meta = this.stmtSelectStreamMeta.get(runId, name) as
            | { next_index: number; closed: number }
            | undefined;
          const durableNextIndex = meta?.next_index ?? 0;
          const batch = this.pendingStreamBatches.get(key);
          const pendingEnd =
            batch && batch.chunks.length > 0
              ? batch.startIndex + batch.chunks.length
              : durableNextIndex;

          if (cursor === null) {
            const total = Math.max(durableNextIndex, pendingEnd);
            cursor = Math.max(0, total + startIndex);
          }

          if (cursor < durableNextIndex) {
            const rows = this.stmtSelectStreamChunks.all(
              runId,
              name,
              cursor,
              64,
            ) as unknown as Array<{
              chunk_index: number;
              data: Uint8Array;
            }>;

            if (rows.length > 0) {
              for (const row of rows) {
                if (cancelled) return;
                controller.enqueue(new Uint8Array(row.data));
                cursor = row.chunk_index + 1;
              }
              return;
            }
          }

          if (batch && batch.chunks.length > 0 && cursor < batch.startIndex + batch.chunks.length) {
            const offset = Math.max(0, cursor - batch.startIndex);
            const end = Math.min(batch.chunks.length, offset + 64);
            for (let i = offset; i < end; i += 1) {
              if (cancelled) return;
              const entry = batch.chunks[i]!;
              controller.enqueue(new Uint8Array(entry.data));
              cursor = entry.index + 1;
            }
            return;
          }

          if (meta?.closed === 1) {
            cleanup();
            controller.close();
            return;
          }

          await new Promise<void>((resolveWait) => {
            wakeWaiter = () => {
              if (pollTimer !== null) {
                clearTimeout(pollTimer);
                pollTimer = null;
              }
              wakeWaiter = null;
              resolveWait();
            };
            pollTimer = setTimeout(() => {
              pollTimer = null;
              const w = wakeWaiter;
              wakeWaiter = null;
              w?.();
            }, this.streamPollMs);
            pollTimer.unref?.();
          });
        }

        if (this.closed && !cancelled) {
          cleanup();
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        }
      },
      cancel: () => {
        cancelled = true;
        cleanup();
      },
    });
  }

  async queue(
    queueName: string,
    message: unknown,
    options?: { idempotencyKey?: string; delaySeconds?: number },
  ): Promise<{ messageId: string }> {
    if (!queueName || typeof queueName !== 'string') {
      throw new WorldHttpError('queueName must be a non-empty string', 400);
    }

    const delayMs =
      typeof options?.delaySeconds === 'number' &&
      Number.isFinite(options.delaySeconds) &&
      options.delaySeconds > 0
        ? Math.round(options.delaySeconds * 1000)
        : 0;
    const idempotencyKey =
      typeof options?.idempotencyKey === 'string' && options.idempotencyKey.length > 0
        ? options.idempotencyKey
        : null;
    const payloadJson = JSON.stringify(message ?? null);

    const { messageId, readyInMs } = this.runInSavepoint(() => {
      const now = Date.now();
      if (idempotencyKey !== null) {
        const existing = this.db
          .prepare(
            'SELECT message_id, available_at, status FROM fx_world_queue WHERE idempotency_key = ?',
          )
          .get(idempotencyKey) as
          | { message_id: string; available_at: number; status: string }
          | undefined;
        if (existing) {
          return {
            messageId: existing.message_id,
            readyInMs:
              existing.status === 'pending' ? Math.max(0, existing.available_at - now) : null,
          };
        }
      }

      const mintedId = `msg_${createRawRunToken()}`;
      const availableAt = now + delayMs;
      this.db
        .prepare(
          `INSERT INTO fx_world_queue (
            message_id, queue_name, idempotency_key, payload_json,
            status, attempt, available_at, boot_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`,
        )
        .run(mintedId, queueName, idempotencyKey, payloadJson, availableAt, now, now);

      return { messageId: mintedId, readyInMs: delayMs };
    });

    if (!this.closed && readyInMs !== null) {
      this.scheduleDrain(readyInMs);
    }

    return { messageId };
  }

  createQueueHandler(
    prefix: string,
    handler: (message: unknown, meta: WorldQueueMessageMeta) => Promise<unknown>,
  ): (request: Request) => Promise<Response> {
    return async (request: Request): Promise<Response> => {
      const queueName = request.headers.get('x-vqs-queue-name') ?? '';
      const messageId = request.headers.get('x-vqs-message-id') ?? '';
      const attemptRaw = Number(request.headers.get('x-vqs-message-attempt') ?? '1');
      const deliveryRaw = Number(
        request.headers.get('x-vqs-message-delivery-count') ?? String(attemptRaw),
      );
      const createdAtHeader = request.headers.get('x-vqs-message-created-at');

      if (!queueName || !messageId || !Number.isFinite(attemptRaw) || attemptRaw < 1) {
        return Response.json({ error: 'Missing required queue headers' }, { status: 400 });
      }
      if (!queueName.startsWith(prefix)) {
        return Response.json(
          {
            error: 'Unhandled queue',
            detail: `This handler serves prefix "${prefix}", not "${queueName}".`,
          },
          { status: 400 },
        );
      }

      let message: unknown;
      try {
        message = await request.json();
      } catch {
        return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
      }

      try {
        const result = await handler(message, {
          queueName,
          messageId,
          attempt: attemptRaw,
          deliveryCount: Number.isFinite(deliveryRaw) && deliveryRaw >= 1 ? deliveryRaw : attemptRaw,
          ...(createdAtHeader ? { createdAt: new Date(createdAtHeader) } : {}),
        });

        if (
          result &&
          typeof result === 'object' &&
          'timeoutSeconds' in result &&
          typeof (result as { timeoutSeconds: unknown }).timeoutSeconds === 'number' &&
          Number.isFinite((result as { timeoutSeconds: number }).timeoutSeconds)
        ) {
          return Response.json({
            timeoutSeconds: (result as { timeoutSeconds: number }).timeoutSeconds,
          });
        }
        return Response.json({ ok: true });
      } catch (err) {
        const messageText = err instanceof Error ? err.message : String(err);
        return Response.json({ error: messageText }, { status: 503 });
      }
    };
  }

  registerHandler(prefix: string, handler: (request: Request) => Promise<Response>): void {
    this.handlers.set(prefix, handler);
    if (!this.closed && !this.paused) {
      this.ensurePeriodicQueueRecovery();
      this.scheduleDrain(0);
    }
  }

  private resolveHandler(queueName: string): ((request: Request) => Promise<Response>) | null {
    let bestPrefix = '';
    let bestHandler: ((request: Request) => Promise<Response>) | null = null;
    for (const [prefix, handler] of this.handlers.entries()) {
      if (queueName.startsWith(prefix) && prefix.length >= bestPrefix.length) {
        bestPrefix = prefix;
        bestHandler = handler;
      }
    }
    return bestHandler;
  }

  private scheduleDrain(delayMs = 0): void {
    if (this.closed || this.paused) return;
    if (delayMs <= 0) {
      queueMicrotask(() => {
        if (!this.closed && !this.paused) this.drainReadyQueue();
      });
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.closed && !this.paused) this.drainReadyQueue();
    }, delayMs);
    timer.unref?.();
    this.timers.add(timer);
  }

  private sleepWithShutdown(delayMs: number): Promise<boolean> {
    if (this.closed || this.paused) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onStop = () => {
        clearTimeout(timer);
        this.timers.delete(timer);
        this.streamBus.off('close', onStop);
        this.streamBus.off('quiesce', onStop);
        resolve(false);
      };
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.streamBus.off('close', onStop);
        this.streamBus.off('quiesce', onStop);
        resolve(!this.closed && !this.paused);
      }, delayMs);
      timer.unref?.();
      this.timers.add(timer);
      this.streamBus.once('close', onStop);
      this.streamBus.once('quiesce', onStop);
    });
  }

  private handleDrainError(stage: 'claim' | 'peek', err: unknown): void {
    if (this.closed || this.paused) return;
    if (isTransientSqliteError(err)) {
      const delayMs = computeTransientBackoffMs(this.drainErrorStreak);
      this.drainErrorStreak += 1;
      console.warn(
        `[hi0-sqlite-world] transient SQLite error during queue drain (${stage}); retrying in ${delayMs}ms:`,
        err,
      );
      this.scheduleDrain(delayMs);
      return;
    }
    this.drainErrorStreak = 0;
    console.error(`[hi0-sqlite-world] queue drain failed (${stage}):`, err);
  }

  private async runQueueWriteWithRetry(
    label: string,
    fn: () => void,
  ): Promise<'ok' | 'transient_exhausted' | 'failed'> {
    for (let retry = 0; ; retry += 1) {
      if (this.closed || this.paused) return 'failed';
      try {
        fn();
        return 'ok';
      } catch (err) {
        if (this.closed || this.paused) return 'failed';
        const transient = isTransientSqliteError(err);
        if (transient && retry < QUEUE_WRITE_MAX_TRANSIENT_RETRIES) {
          const delayMs = computeTransientBackoffMs(retry);
          console.warn(
            `[hi0-sqlite-world] transient SQLite error during ${label} (retry ${retry + 1}/${QUEUE_WRITE_MAX_TRANSIENT_RETRIES}); retrying in ${delayMs}ms:`,
            err,
          );
          const shouldContinue = await this.sleepWithShutdown(delayMs);
          if (!shouldContinue) return 'failed';
          continue;
        }
        console.error(`[hi0-sqlite-world] failed SQLite write during ${label}:`, err);
        return transient ? 'transient_exhausted' : 'failed';
      }
    }
  }

  private drainReadyQueue(): void {
    if (this.closed || this.paused || this.handlers.size === 0) return;

    const now = Date.now();
    let claimed: Array<{
      row: QueueRow;
      handler: (request: Request) => Promise<Response>;
      attempt: number;
    }>;
    try {
      claimed = this.runInSavepoint(() => {
        const candidates = this.db
          .prepare(
            `SELECT seq, message_id, queue_name, idempotency_key, payload_json,
                    status, attempt, available_at, created_at
             FROM fx_world_queue
             WHERE status = 'pending' AND available_at <= ?
             ORDER BY available_at ASC, seq ASC
             LIMIT 32`,
          )
          .all(now) as unknown as QueueRow[];

        const ready: Array<{
          row: QueueRow;
          handler: (request: Request) => Promise<Response>;
          attempt: number;
        }> = [];

        const markDelivering = this.db.prepare(
          `UPDATE fx_world_queue
           SET status = 'delivering', attempt = ?, boot_id = ?, updated_at = ?
           WHERE seq = ? AND status = 'pending'`,
        );

        for (const row of candidates) {
          const handler = this.resolveHandler(row.queue_name);
          if (!handler) continue;
          const nextAttempt = row.attempt + 1;
          const res = markDelivering.run(nextAttempt, this.bootId, now, row.seq);
          if (res.changes > 0) {
            ready.push({ row, handler, attempt: nextAttempt });
          }
        }
        return ready;
      });
    } catch (err) {
      this.handleDrainError('claim', err);
      return;
    }

    for (const item of claimed) {
      this.inFlightQueueSeqs.add(item.row.seq);
      const task = this.deliverQueueItem(item.row, item.handler, item.attempt)
        .catch((err) => {
          if (!this.closed) {
            console.error(
              `[hi0-sqlite-world] unexpected queue delivery error for seq=${item.row.seq} message=${item.row.message_id}:`,
              err,
            );
          }
        })
        .finally(() => {
          this.inFlightQueueSeqs.delete(item.row.seq);
          this.inFlight.delete(task);
        });
      this.inFlight.add(task);
    }

    // Check if any delayed pending message remains so we schedule a wakeup timer for the earliest one
    let nextPending: { next_at: number | null } | undefined;
    try {
      nextPending = this.db
        .prepare(
          `SELECT MIN(available_at) AS next_at
           FROM fx_world_queue
           WHERE status = 'pending'`,
        )
        .get() as { next_at: number | null } | undefined;
    } catch (err) {
      this.handleDrainError('peek', err);
      return;
    }

    this.drainErrorStreak = 0;

    if (nextPending?.next_at !== null && nextPending?.next_at !== undefined) {
      const waitMs = Math.max(1, nextPending.next_at - Date.now());
      this.scheduleDrain(Math.min(waitMs, 60_000));
    }
  }

  private async deliverQueueItem(
    row: QueueRow,
    handler: (request: Request) => Promise<Response>,
    attempt: number,
  ): Promise<void> {
    if (this.closed || this.paused) return;

    const request = new Request('http://hi0-sqlite.local/__queue', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vqs-queue-name': row.queue_name,
        'x-vqs-message-id': row.message_id,
        'x-vqs-message-attempt': String(attempt),
        'x-vqs-message-delivery-count': String(attempt),
        'x-vqs-message-created-at': new Date(row.created_at).toISOString(),
      },
      body: row.payload_json,
    });

    let response: Response;
    try {
      response = await handler(request);
    } catch {
      if (!this.closed && !this.paused) {
        await this.requeueOrFail(row.seq, attempt);
      }
      return;
    }

    if (this.closed || this.paused) return;

    if (response.ok) {
      let timeoutSeconds: number | null = null;
      try {
        const body = (await response.json()) as { timeoutSeconds?: unknown };
        if (typeof body?.timeoutSeconds === 'number' && Number.isFinite(body.timeoutSeconds) && body.timeoutSeconds >= 0) {
          timeoutSeconds = body.timeoutSeconds;
        }
      } catch {
        // Empty or non-JSON 200 response means completed
      }

      if (this.closed || this.paused) return;

      const now = Date.now();
      if (timeoutSeconds !== null) {
        const delayMs = Math.round(timeoutSeconds * 1000);
        const writeStatus = await this.runQueueWriteWithRetry(`queue requeue (seq=${row.seq})`, () => {
          this.db
            .prepare(
              `UPDATE fx_world_queue
               SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
               WHERE seq = ?`,
            )
            .run(now + delayMs, now, row.seq);
        });
        if (writeStatus === 'ok' && !this.closed && !this.paused) {
          this.scheduleDrain(delayMs);
        } else if (writeStatus === 'transient_exhausted' && !this.closed && !this.paused) {
          this.scheduleQueueRecovery(computeTransientBackoffMs(0));
        }
        return;
      }

      const completeStatus = await this.runQueueWriteWithRetry(`queue complete (seq=${row.seq})`, () => {
        this.db
          .prepare(
            `UPDATE fx_world_queue
             SET status = 'completed', boot_id = NULL, updated_at = ?
             WHERE seq = ?`,
          )
          .run(now, row.seq);
      });
      if (completeStatus === 'transient_exhausted' && !this.closed && !this.paused) {
        this.scheduleQueueRecovery(computeTransientBackoffMs(0));
      }
      return;
    }

    if (!this.closed && !this.paused) {
      await this.requeueOrFail(row.seq, attempt);
    }
  }

  private async requeueOrFail(seq: number, attempt: number): Promise<void> {
    if (this.closed || this.paused) return;
    const now = Date.now();
    if (attempt >= this.maxQueueAttempts) {
      const failStatus = await this.runQueueWriteWithRetry(`queue fail (seq=${seq})`, () => {
        this.db
          .prepare(
            `UPDATE fx_world_queue
             SET status = 'failed', boot_id = NULL, updated_at = ?
             WHERE seq = ?`,
          )
          .run(now, seq);
      });
      if (failStatus === 'transient_exhausted' && !this.closed && !this.paused) {
        this.scheduleQueueRecovery(computeTransientBackoffMs(0));
      }
      return;
    }
    const backoffMs = Math.min(2000, 25 * 2 ** Math.min(attempt, 6));
    const retryStatus = await this.runQueueWriteWithRetry(`queue retry backoff (seq=${seq})`, () => {
      this.db
        .prepare(
          `UPDATE fx_world_queue
           SET status = 'pending', available_at = ?, boot_id = NULL, updated_at = ?
           WHERE seq = ?`,
        )
        .run(now + backoffMs, now, seq);
    });
    if (retryStatus === 'ok' && !this.closed && !this.paused) {
      this.scheduleDrain(backoffMs);
    } else if (retryStatus === 'transient_exhausted' && !this.closed && !this.paused) {
      this.scheduleQueueRecovery(computeTransientBackoffMs(0));
    }
  }

  /**
   * Phase 1 of the two-phase side-effect ledger: durably persist `CallerIntent` BEFORE
   * executing a non-idempotent tool. Blocks blind replay if a prior invocation returned,
   * is still in-flight, or ended in `unknown` crash-recovery state.
   */
  beginSideEffectIntent(input: {
    intentId: string;
    sessionId: string;
    toolName: string;
    argsHash: string;
    argsSummary: string;
  }): { decision: SideEffectBeginDecision; record: SideEffectIntentRecord } {
    return this.runInSavepoint(() => {
      const now = Date.now();
      const existing = this.db
        .prepare('SELECT * FROM fx_side_effect_ledger WHERE intent_id = ?')
        .get(input.intentId) as unknown as SideEffectLedgerRow | undefined;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO fx_side_effect_ledger (
               intent_id, session_id, tool_name, args_hash, args_summary,
               outcome, boot_id, result_summary, error_message, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'in_flight', ?, NULL, NULL, ?, ?)`,
          )
          .run(
            input.intentId,
            input.sessionId,
            input.toolName,
            input.argsHash,
            input.argsSummary,
            this.bootId,
            now,
            now,
          );
        const inserted = this.db
          .prepare('SELECT * FROM fx_side_effect_ledger WHERE intent_id = ?')
          .get(input.intentId) as unknown as SideEffectLedgerRow;
        return { decision: 'execute', record: mapSideEffectRow(inserted) };
      }

      if (existing.outcome === 'not_executed') {
        this.db
          .prepare(
            `UPDATE fx_side_effect_ledger
             SET outcome = 'in_flight',
                 boot_id = ?,
                 args_hash = ?,
                 args_summary = ?,
                 error_message = NULL,
                 updated_at = ?
             WHERE intent_id = ?`,
          )
          .run(this.bootId, input.argsHash, input.argsSummary, now, input.intentId);
        const updated = this.db
          .prepare('SELECT * FROM fx_side_effect_ledger WHERE intent_id = ?')
          .get(input.intentId) as unknown as SideEffectLedgerRow;
        return { decision: 'execute', record: mapSideEffectRow(updated) };
      }

      if (existing.outcome === 'returned') {
        return { decision: 'already_returned', record: mapSideEffectRow(existing) };
      }

      if (existing.outcome === 'in_flight' && existing.boot_id === this.bootId) {
        return { decision: 'blocked_in_flight', record: mapSideEffectRow(existing) };
      }

      // Either already `unknown` or an `in_flight` row left over from another bootId
      if (existing.outcome !== 'unknown') {
        this.db
          .prepare(
            `UPDATE fx_side_effect_ledger
             SET outcome = 'unknown',
                 error_message = COALESCE(error_message, 'Previous boot ended before tool receipt was recorded'),
                 updated_at = ?
             WHERE intent_id = ?`,
          )
          .run(now, input.intentId);
        const updated = this.db
          .prepare('SELECT * FROM fx_side_effect_ledger WHERE intent_id = ?')
          .get(input.intentId) as unknown as SideEffectLedgerRow;
        return { decision: 'blocked_unknown', record: mapSideEffectRow(updated) };
      }

      return { decision: 'blocked_unknown', record: mapSideEffectRow(existing) };
    });
  }

  /**
   * Phase 2 of the two-phase side-effect ledger: record deterministic outcome (`returned`,
   * `not_executed`, or `unknown`) after tool invocation completes or errors.
   */
  recordSideEffectOutcome(
    intentId: string,
    outcome: Exclude<SideEffectOutcome, 'in_flight'>,
    meta?: { resultSummary?: string | null; errorMessage?: string | null },
  ): SideEffectIntentRecord | null {
    return this.runInSavepoint(() => {
      const now = Date.now();
      const res = this.db
        .prepare(
          `UPDATE fx_side_effect_ledger
           SET outcome = ?,
               result_summary = COALESCE(?, result_summary),
               error_message = COALESCE(?, error_message),
               updated_at = ?
           WHERE intent_id = ?`,
        )
        .run(
          outcome,
          meta?.resultSummary ?? null,
          meta?.errorMessage ?? null,
          now,
          intentId,
        );
      if (Number(res.changes) === 0) return null;
      const row = this.db
        .prepare('SELECT * FROM fx_side_effect_ledger WHERE intent_id = ?')
        .get(intentId) as unknown as SideEffectLedgerRow | undefined;
      return row ? mapSideEffectRow(row) : null;
    });
  }

  listSideEffectIntents(filter?: {
    sessionId?: string;
    outcome?: SideEffectOutcome;
    limit?: number;
  }): SideEffectIntentRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.sessionId) {
      clauses.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.outcome) {
      clauses.push('outcome = ?');
      params.push(filter.outcome);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(filter?.limit ?? 50)));
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM fx_side_effect_ledger
         ${whereSql}
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as SideEffectLedgerRow[];
    return rows.map(mapSideEffectRow);
  }

  resolveUnknownSideEffectIntent(
    intentId: string,
    resolution: 'confirmed_executed' | 'allow_retry',
  ): SideEffectIntentRecord | null {
    const nextOutcome: Exclude<SideEffectOutcome, 'in_flight'> =
      resolution === 'confirmed_executed' ? 'returned' : 'not_executed';
    const summary =
      resolution === 'confirmed_executed'
        ? 'Human confirmed external side effect executed'
        : 'Human verified external side effect did not occur; retry authorized';
    return this.recordSideEffectOutcome(intentId, nextOutcome, {
      resultSummary: summary,
    });
  }

  deleteRun(runId: string): worldPruning.DeleteRunResult {
    worldPruning.discardPendingStreamStateForRun(this.pendingStreamBatches, this.closedStreams, runId);
    if (this.closed) return { deletedRun: false, deletedEvents: 0, deletedStreams: 0, deletedStreamChunks: 0 };
    return worldPruning.deleteWorldRunRows(this.db, (fn) => this.runInSavepoint(fn), runId);
  }
  deleteSideEffectsForSession(sessionId: string): number {
    return this.closed ? 0 : worldPruning.deleteSideEffectsForSessionRows(this.db, (fn) => this.runInSavepoint(fn), sessionId);
  }
  pruneOrphanedWorldData(options?: worldPruning.PruneOrphanedWorldDataOptions): worldPruning.PruneOrphanedWorldDataResult {
    if (this.closed) return { batchesRun: 0, deletedRuns: 0, deletedEvents: 0, deletedStreams: 0, deletedStreamChunks: 0, deletedQueueRows: 0, deletedSideEffectRows: 0, hasMore: false, vacuumedPages: false };
    const bufferedRuns = Array.from(this.pendingStreamBatches.values(), (b) => b.runId);
    return worldPruning.runPruneOrphanedWorldData(this.db, (fn) => this.runInSavepoint(fn), options, {
      inMemoryActiveRunIds: bufferedRuns,
      onRunDeleted: (runId) => worldPruning.discardPendingStreamStateForRun(this.pendingStreamBatches, this.closedStreams, runId),
    });
  }

  async flush(): Promise<void> {
    this.flushAllPendingStreamChunks();
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
      this.flushAllPendingStreamChunks();
    }
  }

  /**
   * Quiesces background queue timers, flushes pending stream batches, waits for
   * in-flight deliveries to settle, and clears transient in-memory caches before
   * replacing underlying SQLite tables during workspace backup restore.
   */
  async quiesceForRestore(): Promise<void> {
    if (this.closed) return;
    this.paused = true;
    if (this.queueRecoveryTimer !== null) {
      clearTimeout(this.queueRecoveryTimer);
      this.queueRecoveryTimer = null;
    }
    if (this.periodicQueueRecoveryTimer !== null) {
      clearInterval(this.periodicQueueRecoveryTimer);
      this.periodicQueueRecoveryTimer = null;
    }
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.streamBus.emit('quiesce');

    try {
      this.flushAllPendingStreamChunks();
    } catch {
      // Ignore flush failures while quiescing for restore
    }
    for (const batch of this.pendingStreamBatches.values()) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
    }
    this.pendingStreamBatches.clear();

    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }

    for (const batch of this.pendingStreamBatches.values()) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
    }
    this.pendingStreamBatches.clear();
    this.closedStreams.clear();
    this.inFlightQueueSeqs.clear();
    this.drainErrorStreak = 0;
    this.queueRecoveryErrorStreak = 0;
  }

  /**
   * Resumes background queue recovery and draining after a workspace restore
   * completes (or rolls back) and resets transient stream caches.
   */
  resumeAfterRestore(): void {
    if (this.closed) return;
    for (const batch of this.pendingStreamBatches.values()) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
        batch.timer = null;
      }
    }
    this.pendingStreamBatches.clear();
    this.closedStreams.clear();
    this.drainErrorStreak = 0;
    this.queueRecoveryErrorStreak = 0;
    this.paused = false;
    if (this.handlers.size > 0) {
      this.ensurePeriodicQueueRecovery();
      this.scheduleDrain(0);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      this.flushAllPendingStreamChunks();
    } catch {
      // Ignore flush failures during shutdown
    }
    for (const batch of this.pendingStreamBatches.values()) {
      if (batch.timer !== null) {
        clearTimeout(batch.timer);
      }
    }
    this.pendingStreamBatches.clear();
    this.closedStreams.clear();
    this.closed = true;
    if (this.queueRecoveryTimer !== null) {
      clearTimeout(this.queueRecoveryTimer);
      this.queueRecoveryTimer = null;
    }
    if (this.periodicQueueRecoveryTimer !== null) {
      clearInterval(this.periodicQueueRecoveryTimer);
      this.periodicQueueRecoveryTimer = null;
    }
    for (const timer of this.timers) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.streamBus.emit('close');
    await Promise.allSettled([...this.inFlight]);
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // Already closed
      }
    }
  }
}

export interface CreateSqliteDurabilityOptions {
  /** Override durability name (default `'hi0-sqlite'`). */
  name?: string;
  /** Override logical store key (defaults to `hi0-sqlite:<sqliteWorld.storeKey>`). */
  store?: string;
  /** Override bootId used for lease ownership & crash recovery. */
  bootId?: string;
  /** Optional poll interval for `libfx` lease checks (default 250ms). */
  pollMs?: number;
  maxDurationMs?: number;
  reserveMs?: number;
  gatewayKey?: () => string | Promise<string>;
}

/**
 * Checks whether a process PID is currently alive on this host OS.
 */
export function isLocalPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Wraps a `SqliteDurableWorld` (or `DatabaseSync` / SQLite file path) into a `libfx`
 * `Durability` handle via `libfx/durable-world`'s `world(...)`.
 *
 * Encodes `{ pid: process.pid, host: "<hostname>#<bootId>", bootId }` into `holderInfo()`
 * (`foldSessionLog` preserves `pid` and `host` across log folds and checkpoints!) so
 * when a Hub process crashes or restarts with a new `bootId`, `alive(lease)` immediately
 * returns `false` and releases the orphaned lease without waiting for a timeout.
 */
export function createSqliteDurability(
  target: SqliteDurableWorld | DatabaseSync | string,
  options: CreateSqliteDurabilityOptions = {},
): Durability {
  const sqliteWorld =
    target instanceof SqliteDurableWorld
      ? target
      : typeof target === 'string'
        ? new SqliteDurableWorld({ dbPath: target, bootId: options.bootId })
        : new SqliteDurableWorld({ db: target, bootId: options.bootId });

  const bootId = options.bootId ?? sqliteWorld.bootId;
  const currentHost = hostname();
  const encodedHost = encodeLeaseHost(currentHost, bootId);
  const name = options.name ?? 'hi0-sqlite';
  const store = options.store ?? `${name}:${sqliteWorld.storeKey}`;

  const worldOptions: WorldOptions = {
    name,
    store,
    queueDurable: true,
    livenessKnown: true,
    pollMs: options.pollMs ?? 250,
    ...(options.maxDurationMs !== undefined ? { maxDurationMs: options.maxDurationMs } : {}),
    ...(options.reserveMs !== undefined ? { reserveMs: options.reserveMs } : {}),
    ...(options.gatewayKey !== undefined ? { gatewayKey: options.gatewayKey } : {}),
    holderInfo: () => ({
      pid: process.pid,
      host: encodedHost,
      bootId,
    }),
    alive: (lease: WorldLease): boolean | null => {
      const parsedHost = parseLeaseHost(lease.host);
      const leaseBootId =
        typeof lease.bootId === 'string' && lease.bootId.length > 0
          ? lease.bootId
          : parsedHost?.bootId ?? null;

      if (parsedHost && parsedHost.hostName !== currentHost) {
        return null;
      }

      // Single-owner local SQLite database: a lease from a previous bootId on this host
      // belongs to a superseded/crashed Hub boot and is dead immediately.
      if (leaseBootId !== null && leaseBootId !== bootId) {
        return false;
      }

      if (typeof lease.pid === 'number' && Number.isSafeInteger(lease.pid)) {
        return isLocalPidAlive(lease.pid);
      }

      return false;
    },
  };

  return world(sqliteWorld, worldOptions);
}
