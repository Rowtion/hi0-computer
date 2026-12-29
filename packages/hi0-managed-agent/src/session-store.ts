import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { dirname, join, resolve } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  MANAGED_EFFORT_MODES,
  MANAGED_SESSION_STATUSES,
  MANAGED_TASK_PRIORITIES,
  type ManagedAuthKind,
  type ManagedConfiguredProviderSummary,
  type ManagedCustomProfileId,
  type ManagedCustomProfileUpsert,
  type ManagedCustomRelayProfile,
  type ManagedEffortMode,
  type ManagedMessage,
  type ManagedModelInfo,
  type ManagedProviderConfigUpdate,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedQueuedTask,
  type ManagedQueuedTaskStatus,
  type ManagedQuestionRequest,
  type ManagedRelayProtocol,
  type ManagedScheduleMisfirePolicy,
  type ManagedSessionBudget,
  type ManagedSessionDetail,
  type ManagedSessionEvent,
  type ManagedSessionEventInput,
  type ManagedSessionKind,
  type ManagedSessionStatus,
  type ManagedSessionSummary,
  type ManagedTaskPriority,
  type ManagedTaskSchedule,
  type ManagedTaskScheduleStatus,
  type ManagedTaskScheduleType,
  type ManagedToolTrace,
  type ManagedTurnUsage,
} from '@hi0/protocol';
import { computeNextCronRunAt, normalizeTimezone } from './cron.js';
import {
  hydrateExternalCatalogCache,
  inferModelCapabilities,
  type ExternalCatalogCachePayload,
} from './model-catalog.js';
import { normalizeTurnUsage } from './pricing.js';
import {
  MANAGED_PROVIDER_PRESETS,
  getManagedProviderPreset,
  isCustomProfileId,
  isLoopbackUrl,
  isValidManagedProviderId,
  maskApiKey,
  mintCustomProfileId,
  normalizeRelayProtocol,
} from './providers.js';
import {
  FLUSH_MAX_TRANSIENT_RETRIES,
  computeTransientBackoffMs,
  isTransientSqliteError,
} from './sqlite-retry.js';
import {
  createDurableSessionId,
  hardenSqliteFilePermissions,
  openManagedSqliteDb,
} from './sqlite-world.js';
import { redactSecrets } from './secret-redaction.js';
import { deleteSessionScreenshotsDir } from './step-screenshots.js';
import {
  buildCjkFtsQueryTerms,
  tokenizeForCjkFts,
  type ManagedHistoryRecallItem,
} from './user-memory.js';

export const DEFAULT_AGENT_BLUEPRINT_ID = 'default-operator';

export interface AgentBlueprintRecord {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export const BUILTIN_DEFAULT_OPERATOR_BLUEPRINT: Omit<
  AgentBlueprintRecord,
  'createdAt' | 'updatedAt'
> = {
  id: DEFAULT_AGENT_BLUEPRINT_ID,
  name: 'Hi0 Operator',
  description:
    'Built-in local Managed Agent powered by fx workflow instructions, sandboxed /workspace primitives, and Whole-Computer GUI tools.',
  // Built-in operator derives its full prompt from `composeManagedAgentInstructions()` in `prompts.ts`.
  systemPrompt: '',
  isBuiltin: true,
};

const VALID_EFFORT_MODES = new Set<string>(MANAGED_EFFORT_MODES);
const VALID_SESSION_STATUSES = new Set<string>(MANAGED_SESSION_STATUSES);
const VALID_TASK_PRIORITIES = new Set<string>(MANAGED_TASK_PRIORITIES);
const FTS5_ROWID_MIGRATION_KEY = 'fts5_rowid_seq_version';
const FTS5_ROWID_MIGRATION_VERSION = '1';
const EPOCH_COUNTERS_MIGRATION_KEY = 'epoch_counters_materialized_version';
const EPOCH_COUNTERS_MIGRATION_VERSION = '1';

const PRIORITY_ORDER_SQL =
  "CASE priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END";

function normalizeTaskPriority(value: unknown): ManagedTaskPriority {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (VALID_TASK_PRIORITIES.has(upper)) {
      return upper as ManagedTaskPriority;
    }
  }
  return 'MEDIUM';
}

function deriveTaskTitle(title: string | undefined, prompt: string): string {
  const explicit = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (explicit) return explicit.slice(0, 120);
  const fromPrompt = prompt.replace(/\s+/g, ' ').trim();
  if (!fromPrompt) return 'Queued Task';
  return fromPrompt.length > 72 ? `${fromPrompt.slice(0, 71)}…` : fromPrompt;
}

interface RawQueuedTaskRow {
  id: string;
  session_id: string | null;
  schedule_id: string | null;
  title: string;
  prompt: string;
  priority: string;
  status: string;
  queued_at: number;
  scheduled_for: number | null;
  started_at: number | null;
  completed_at: number | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

interface RawScheduleRow {
  id: string;
  session_id: string | null;
  title: string;
  prompt: string;
  priority: string;
  schedule_type: string;
  scheduled_for: number | null;
  cron_expression: string | null;
  timezone: string;
  misfire_policy: string;
  status: string;
  next_run_at: number | null;
  last_run_at: number | null;
  last_queued_task_id: string | null;
  last_session_id: string | null;
  run_count: number;
  created_at: number;
  updated_at: number;
}

function rowToQueuedTask(row: RawQueuedTaskRow): ManagedQueuedTask {
  return {
    id: row.id,
    sessionId: row.session_id ?? null,
    scheduleId: row.schedule_id ?? null,
    title: row.title,
    prompt: row.prompt,
    priority: normalizeTaskPriority(row.priority),
    status: row.status as ManagedQueuedTaskStatus,
    queuedAt: Number(row.queued_at),
    scheduledFor: row.scheduled_for !== null ? Number(row.scheduled_for) : null,
    startedAt: row.started_at !== null ? Number(row.started_at) : null,
    completedAt: row.completed_at !== null ? Number(row.completed_at) : null,
    error: row.error ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToSchedule(row: RawScheduleRow): ManagedTaskSchedule {
  return {
    id: row.id,
    sessionId: row.session_id ?? null,
    title: row.title,
    prompt: row.prompt,
    priority: normalizeTaskPriority(row.priority),
    scheduleType: row.schedule_type === 'cron' ? 'cron' : 'once',
    scheduledFor: row.scheduled_for !== null ? Number(row.scheduled_for) : null,
    cronExpression: row.cron_expression ?? null,
    timezone: row.timezone || 'UTC',
    misfirePolicy: row.misfire_policy === 'skip' ? 'skip' : 'coalesce',
    status: row.status as ManagedTaskScheduleStatus,
    nextRunAt: row.next_run_at !== null ? Number(row.next_run_at) : null,
    lastRunAt: row.last_run_at !== null ? Number(row.last_run_at) : null,
    lastQueuedTaskId: row.last_queued_task_id ?? null,
    lastSessionId: row.last_session_id ?? null,
    runCount: Number(row.run_count ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const STRUCTURAL_UNSCRUBBED_KEYS = new Set<string>([
  'id',
  'profileId',
  'sessionId',
  'linkedSessionId',
  'channel',
  'agentId',
  'turnId',
  'activeTurnId',
  'queryId',
  'messageId',
  'parentMessageId',
  'activeLeafMessageId',
  'siblingIds',
  'callId',
  'toolName',
  'activeToolName',
  'phase',
  'requestId',
  'provider',
  'providerId',
  'activeProvider',
  'protocol',
  'model',
  'verifiedModel',
  'source',
  'stage',
  'status',
  'role',
  'mode',
  'type',
  'action',
  'stopReason',
  'queuedAs',
  'code',
  'filename',
  'mimeType',
]);

export interface StoredProviderOAuthToken {
  accessToken: string;
  refreshToken?: string;
  accountLabel?: string;
  expiresAt?: number;
}

export interface ResolvedProviderCredentials {
  provider: ManagedProviderId;
  label?: string;
  protocol?: ManagedRelayProtocol;
  authKind: ManagedAuthKind;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  apiKey?: string;
  oauth?: StoredProviderOAuthToken;
  discoveredModels?: string[];
}

export interface ProviderOAuthSecretPair {
  accessToken: string;
  refreshToken?: string;
}

export interface ProviderSecretStore {
  readonly isPersistent?: boolean;
  isReady?(): boolean;
  handles(providerId: ManagedProviderId): boolean;
  get(providerId: ManagedProviderId): string | null;
  set(providerId: ManagedProviderId, secret: string): void;
  delete(providerId: ManagedProviderId): void;
  getOAuth?(providerId: ManagedProviderId): ProviderOAuthSecretPair | null;
  setOAuth?(providerId: ManagedProviderId, tokens: ProviderOAuthSecretPair): void;
  deleteOAuth?(providerId: ManagedProviderId): void;
  listSecrets?(): string[];
}

export interface ManagedSessionStoreOptions {
  /** Existing `DatabaseSync` instance (e.g. shared with `SqliteDurableWorld`). */
  db?: DatabaseSync;
  /** SQLite file path (or `':memory:'`) when opening a dedicated DB connection or hardening file perms. */
  dbPath?: string;
  /** Optional directory where per-session step screenshots are persisted on disk. */
  screenshotsDir?: string;
  /** Whether to reset interrupted `'running'`/`'waiting_*'` sessions to `'idle'` on startup. Default `true`. */
  recoverRunningOnOpen?: boolean;
  /** Optional external OS-vault/encrypted secret store for provider API keys (never stored in plaintext SQLite). */
  secretStore?: ProviderSecretStore;
  /** Flush window in ms for coalescing consecutive delta events when no live subscriber is attached. Default `40`. */
  deltaCoalesceWindowMs?: number;
  /** Flush window in ms for coalescing consecutive delta events when a live subscriber is attached. Default `16`. */
  liveDeltaCoalesceWindowMs?: number;
  /** Max accumulated UTF-8 bytes per session before flushing coalesced deltas immediately. Default `2048`. */
  deltaCoalesceMaxBytes?: number;
}

const DEFAULT_DELTA_COALESCE_WINDOW_MS = 40;
const DEFAULT_LIVE_DELTA_COALESCE_WINDOW_MS = 16;
const DEFAULT_DELTA_COALESCE_MAX_BYTES = 2048;
const TRAILING_PARTIAL_SECRET_FORMAT_RE =
  /(?:-----BEGIN[A-Z0-9 -]*|\bAuthorization\s*[: ]*(?:(?:Bearer|Basic|Token)\s*[A-Za-z0-9._~+/=-]*)?|\bBearer\s+[A-Za-z0-9._~+/=-]*|\b(?:sk-[A-Za-z0-9_-]*|AIza[0-9A-Za-z_-]*|gh[pousr]_[A-Za-z0-9]*|github_pat_[A-Za-z0-9_]*|xai-[A-Za-z0-9_-]*|vck_[A-Za-z0-9_-]*|eyJ[A-Za-z0-9_.-]*))$/;

type CoalesceableDeltaEventInput = Extract<
  ManagedSessionEventInput,
  { type: 'text.delta' | 'thought.delta' | 'sidecar.delta' }
>;

interface PendingDeltaEntry {
  event: CoalesceableDeltaEventInput & { timestamp: number };
  coalesceKey: string;
}

interface PendingSessionDeltas {
  entries: PendingDeltaEntry[];
  bytes: number;
  timer: ReturnType<typeof setTimeout> | null;
  retryCount: number;
}

interface ProviderCredentialRow {
  provider_id: string;
  label: string | null;
  protocol: string | null;
  model: string | null;
  base_url: string | null;
  api_key: string | null;
  oauth_access_token: string | null;
  oauth_refresh_token: string | null;
  oauth_account_label: string | null;
  oauth_expires_at: number | null;
  discovered_models_json: string | null;
  last_latency_ms: number | null;
  last_tested_at: number | null;
  created_at: number | null;
  updated_at: number;
}

interface TransientProbeCacheEntry {
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  lastLatencyMs?: number;
  lastTestedAt?: number;
}

interface SessionRow {
  id: string;
  agent_id: string;
  title: string;
  status: string;
  provider: string;
  model: string;
  session_kind: string | null;
  desktop_slot: number | null;
  parent_session_id: string | null;
  desktop_closed_at: number | null;
  last_message_preview: string | null;
  pending_question_json: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  estimated_cost_usd: number | null;
  step_count: number | null;
  max_steps: number | null;
  max_spend_usd: number | null;
  active_leaf_message_id: string | null;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  seq: number;
  id: string;
  session_id: string;
  role: string;
  text: string;
  thought: string | null;
  mode: string | null;
  is_sidecar: number | null;
  query_id: string | null;
  linked_session_id: string | null;
  channel: string | null;
  image_count: number | null;
  tool_traces_json: string | null;
  usage_json: string | null;
  estimated_cost_usd: number | null;
  stop_reason: string | null;
  parent_message_id: string | null;
  active_child_id: string | null;
  created_at: number;
}

const SESSION_SELECT_COLUMNS = `id, agent_id, title, status, provider, model,
  session_kind, desktop_slot, parent_session_id, desktop_closed_at,
  last_message_preview, pending_question_json,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
  estimated_cost_usd, step_count, max_steps, max_spend_usd,
  active_leaf_message_id,
  created_at, updated_at`;

const MESSAGE_SELECT_COLUMNS = `seq, id, session_id, role, text, thought, mode, is_sidecar,
  query_id, linked_session_id, channel, image_count, tool_traces_json, usage_json, estimated_cost_usd, stop_reason,
  parent_message_id, active_child_id, created_at`;

export interface ManagedSessionFxMetadata {
  sessionId: string;
  fxSessionId: string;
  compactionSummary: string | null;
  compactionCount: number;
  compactedThroughSeq: number;
  fxEpochStartedAt: number;
  lastTurnPromptTokens: number;
  updatedAt: number;
}

export interface ManagedSessionFxContext {
  sessionId: string;
  fxSessionId: string;
  compactionSummary: string | null;
  compactionCount: number;
  compactedThroughSeq: number;
  fxEpochStartedAt: number;
  lastTurnPromptTokens: number;
  lastActivityAt: number;
  epochTurnCount: number;
  epochImageStepCount: number;
}

export interface ManagedSequencedMessage {
  seq: number;
  message: ManagedMessage;
}

const IMAGE_BEARING_TOOL_NAMES = new Set<string>([
  'hi0_screenshot',
  'hi0_execute',
  'hi0_artifact_check',
]);

function countImageStepsFromTraces(traces: unknown): number {
  if (!Array.isArray(traces)) return 0;
  let count = 0;
  for (const tr of traces) {
    if (!tr || typeof tr !== 'object') continue;
    const trace = tr as { toolName?: unknown; screenshots?: unknown };
    if (
      (Array.isArray(trace.screenshots) && trace.screenshots.length > 0) ||
      (typeof trace.toolName === 'string' && IMAGE_BEARING_TOOL_NAMES.has(trace.toolName))
    ) {
      count += 1;
    }
  }
  return count;
}

function countImageStepsFromJson(toolTracesJson: string | null): number {
  if (!toolTracesJson) return 0;
  try {
    return countImageStepsFromTraces(JSON.parse(toolTracesJson));
  } catch {
    return 0;
  }
}

interface EventRow {
  seq: number;
  session_id: string;
  type: string;
  payload_json: string;
  timestamp: number;
}

function summarizePreview(text: string, maxLen = 140): string {
  const collapsed = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function deriveSessionTitle(text: string): string {
  const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (!clean) return 'New Session';
  return clean.length <= 56 ? clean : `${clean.slice(0, 55)}…`;
}

/**
 * SQLite WAL persistence store for Hi0 Managed Agents, Sessions, Messages,
 * monotonic SSE Replay Events, and masked BYOK/OAuth Provider Credentials.
 */
export class ManagedSessionStore {
  readonly db: DatabaseSync;
  readonly dbPath: string | null;
  readonly screenshotsDir: string | null;
  private readonly ownsDb: boolean;
  private readonly secretStore?: ProviderSecretStore;
  private readonly emitter = new EventEmitter();
  private readonly transientProbeCache = new Map<string, TransientProbeCacheEntry>();
  private readonly pendingDeltasBySession = new Map<string, PendingSessionDeltas>();
  private readonly lastDeltaFlushAtBySession = new Map<string, number>();
  private readonly deltaCoalesceWindowMs: number;
  private readonly liveDeltaCoalesceWindowMs: number;
  private readonly deltaCoalesceMaxBytes: number;
  private readonly maxPendingDeltaBytes: number;
  private readonly stmtGetSession: StatementSync;
  private readonly stmtGetFxSessionMetadata: StatementSync;
  private readonly stmtGetFxSessionContext: StatementSync;
  private readonly stmtInsertEvent: StatementSync;
  private readonly stmtFindDeltaPruneCutoff: StatementSync;
  private readonly stmtDeleteSupersededDeltas: StatementSync;
  private rawSecretsCache: string[] | null = null;
  private rawSecretsVolatileCache: { secrets: string[]; expiresAt: number } | null = null;
  private txCounter = 0;
  private fts5Enabled = false;
  private closed = false;

  constructor(options: ManagedSessionStoreOptions = {}) {
    this.secretStore = options.secretStore;
    this.deltaCoalesceWindowMs = Math.max(
      0,
      options.deltaCoalesceWindowMs ?? DEFAULT_DELTA_COALESCE_WINDOW_MS,
    );
    this.liveDeltaCoalesceWindowMs = Math.max(
      0,
      options.liveDeltaCoalesceWindowMs ??
        Math.min(DEFAULT_LIVE_DELTA_COALESCE_WINDOW_MS, this.deltaCoalesceWindowMs),
    );
    this.deltaCoalesceMaxBytes = Math.max(
      1,
      options.deltaCoalesceMaxBytes ?? DEFAULT_DELTA_COALESCE_MAX_BYTES,
    );
    this.maxPendingDeltaBytes = Math.max(this.deltaCoalesceMaxBytes * 64, 512 * 1024);
    if (!options.db && !options.dbPath) {
      this.db = openManagedSqliteDb(':memory:');
      this.dbPath = null;
      this.ownsDb = true;
    } else if (options.db) {
      this.db = options.db;
      this.dbPath =
        options.dbPath && options.dbPath !== ':memory:' ? resolve(options.dbPath) : null;
      this.ownsDb = false;
      if (this.dbPath) {
        hardenSqliteFilePermissions(this.dbPath);
      }
    } else {
      const rawPath = options.dbPath!;
      this.db = openManagedSqliteDb(rawPath);
      this.dbPath = rawPath === ':memory:' ? null : resolve(rawPath);
      this.ownsDb = true;
    }

    this.emitter.setMaxListeners(0);
    this.initSchema();
    this.stmtGetSession = this.db.prepare(
      `SELECT ${SESSION_SELECT_COLUMNS}
       FROM managed_sessions
       WHERE id = ?`,
    );
    this.stmtGetFxSessionMetadata = this.db.prepare(
      `SELECT id, fx_session_id, compaction_summary, compaction_count,
              compacted_through_seq, fx_epoch_started_at, last_turn_prompt_tokens,
              created_at, updated_at
       FROM managed_sessions
       WHERE id = ?`,
    );
    this.stmtGetFxSessionContext = this.db.prepare(
      `SELECT id, fx_session_id, compaction_summary, compaction_count,
              compacted_through_seq, fx_epoch_started_at, last_turn_prompt_tokens,
              epoch_turn_count, epoch_image_step_count, epoch_last_msg_at,
              created_at, updated_at
       FROM managed_sessions
       WHERE id = ?`,
    );
    this.stmtInsertEvent = this.db.prepare(
      `INSERT INTO managed_events (session_id, type, payload_json, timestamp)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtFindDeltaPruneCutoff = this.db.prepare(
      `SELECT seq
       FROM managed_events
       WHERE session_id = ?
         AND type IN ('text.delta', 'thought.delta', 'sidecar.delta')
       ORDER BY seq DESC
       LIMIT 1 OFFSET 200`,
    );
    this.stmtDeleteSupersededDeltas = this.db.prepare(
      `DELETE FROM managed_events
       WHERE session_id = ?
         AND type IN ('text.delta', 'thought.delta', 'sidecar.delta')
         AND seq <= ?`,
    );
    this.backfillMessageSearchIndex();
    this.backfillEpochCounters();
    this.seedDefaultAgentBlueprint();
    this.hydrateCachedExternalCatalog();
    this.migrateLegacyPlaintextSecrets();

    if (options.recoverRunningOnOpen !== false) {
      this.recoverInterruptedSessions();
    }

    if (this.dbPath) {
      hardenSqliteFilePermissions(this.dbPath);
    }

    this.screenshotsDir = options.screenshotsDir
      ? resolve(options.screenshotsDir)
      : this.dbPath
        ? join(dirname(this.dbPath), 'session-screenshots')
        : null;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_credentials (
        provider_id TEXT PRIMARY KEY,
        label TEXT,
        protocol TEXT,
        model TEXT,
        base_url TEXT,
        api_key TEXT,
        oauth_access_token TEXT,
        oauth_refresh_token TEXT,
        oauth_account_label TEXT,
        oauth_expires_at INTEGER,
        discovered_models_json TEXT,
        last_latency_ms INTEGER,
        last_tested_at INTEGER,
        created_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        session_kind TEXT NOT NULL DEFAULT 'task',
        desktop_slot INTEGER,
        parent_session_id TEXT,
        desktop_closed_at INTEGER,
        last_message_preview TEXT,
        pending_question_json TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL,
        step_count INTEGER NOT NULL DEFAULT 0,
        max_steps INTEGER,
        max_spend_usd REAL,
        active_leaf_message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_managed_sessions_updated
        ON managed_sessions (updated_at DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS managed_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES managed_sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        thought TEXT,
        mode TEXT,
        is_sidecar INTEGER NOT NULL DEFAULT 0,
        query_id TEXT,
        linked_session_id TEXT,
        channel TEXT,
        image_count INTEGER,
        tool_traces_json TEXT,
        image_step_count INTEGER NOT NULL DEFAULT 0,
        usage_json TEXT,
        estimated_cost_usd REAL,
        stop_reason TEXT,
        parent_message_id TEXT,
        active_child_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_managed_messages_session_seq
        ON managed_messages (session_id, seq ASC);

      CREATE TABLE IF NOT EXISTS managed_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_managed_events_session_seq
        ON managed_events (session_id, seq ASC);

      CREATE INDEX IF NOT EXISTS idx_managed_events_session_delta_seq
        ON managed_events (session_id, seq DESC)
        WHERE type IN ('text.delta', 'thought.delta', 'sidecar.delta');

      CREATE TABLE IF NOT EXISTS managed_task_schedules (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES managed_sessions(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'MEDIUM',
        schedule_type TEXT NOT NULL,
        scheduled_for INTEGER,
        cron_expression TEXT,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        misfire_policy TEXT NOT NULL DEFAULT 'coalesce',
        status TEXT NOT NULL DEFAULT 'active',
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_queued_task_id TEXT,
        last_session_id TEXT,
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_managed_task_schedules_due
        ON managed_task_schedules (status, next_run_at ASC);

      CREATE TABLE IF NOT EXISTS managed_task_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT REFERENCES managed_sessions(id) ON DELETE SET NULL,
        schedule_id TEXT REFERENCES managed_task_schedules(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'MEDIUM',
        status TEXT NOT NULL DEFAULT 'queued',
        queued_at INTEGER NOT NULL,
        scheduled_for INTEGER,
        started_at INTEGER,
        completed_at INTEGER,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_managed_task_queue_dispatch
        ON managed_task_queue (status, scheduled_for ASC, queued_at ASC);

      CREATE INDEX IF NOT EXISTS idx_managed_task_queue_schedule
        ON managed_task_queue (schedule_id, status);
    `);

    // Official standalone Node 22.14 binaries compile node:sqlite without SQLITE_ENABLE_FTS5;
    // enable FTS5 when compiled in and degrade cleanly to indexed LIKE search otherwise.
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS managed_messages_fts USING fts5(
          indexed_text,
          message_seq UNINDEXED,
          session_id UNINDEXED,
          role UNINDEXED,
          created_at UNINDEXED,
          tokenize='unicode61'
        );
      `);
      this.fts5Enabled = true;
    } catch {
      this.fts5Enabled = false;
    }

    // Forward-compatible column migration for existing SQLite databases on disk
    const existingCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(provider_credentials)').all() as Array<{
          name?: string;
        }>
      )
        .map((c) => c.name)
        .filter((n): n is string => typeof n === 'string'),
    );
    const addCols: Array<[string, string]> = [
      ['label', 'TEXT'],
      ['protocol', 'TEXT'],
      ['discovered_models_json', 'TEXT'],
      ['last_latency_ms', 'INTEGER'],
      ['last_tested_at', 'INTEGER'],
      ['created_at', 'INTEGER'],
    ];
    for (const [colName, colType] of addCols) {
      if (!existingCols.has(colName)) {
        this.db.exec(`ALTER TABLE provider_credentials ADD COLUMN ${colName} ${colType}`);
      }
    }

    const existingSessCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(managed_sessions)').all() as Array<{
          name?: string;
        }>
      )
        .map((c) => c.name)
        .filter((n): n is string => typeof n === 'string'),
    );
    const addSessCols: Array<[string, string]> = [
      ['input_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['cache_read_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['cache_write_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['reasoning_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['estimated_cost_usd', 'REAL'],
      ['step_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['max_steps', 'INTEGER'],
      ['max_spend_usd', 'REAL'],
      ['fx_session_id', 'TEXT'],
      ['compaction_summary', 'TEXT'],
      ['compaction_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['compacted_through_seq', 'INTEGER NOT NULL DEFAULT 0'],
      ['fx_epoch_started_at', 'INTEGER'],
      ['last_turn_prompt_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['session_kind', "TEXT NOT NULL DEFAULT 'task'"],
      ['desktop_slot', 'INTEGER'],
      ['parent_session_id', 'TEXT'],
      ['desktop_closed_at', 'INTEGER'],
      ['active_leaf_message_id', 'TEXT'],
      ['epoch_turn_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['epoch_image_step_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['epoch_last_msg_at', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [colName, colType] of addSessCols) {
      if (!existingSessCols.has(colName)) {
        this.db.exec(`ALTER TABLE managed_sessions ADD COLUMN ${colName} ${colType}`);
      }
    }

    const existingMsgCols = new Set(
      (
        this.db.prepare('PRAGMA table_info(managed_messages)').all() as Array<{
          name?: string;
        }>
      )
        .map((c) => c.name)
        .filter((n): n is string => typeof n === 'string'),
    );
    const addMsgCols: Array<[string, string]> = [
      ['is_sidecar', 'INTEGER NOT NULL DEFAULT 0'],
      ['query_id', 'TEXT'],
      ['linked_session_id', 'TEXT'],
      ['channel', 'TEXT'],
      ['image_count', 'INTEGER'],
      ['usage_json', 'TEXT'],
      ['estimated_cost_usd', 'REAL'],
      ['parent_message_id', 'TEXT'],
      ['active_child_id', 'TEXT'],
      ['image_step_count', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [colName, colType] of addMsgCols) {
      if (!existingMsgCols.has(colName)) {
        this.db.exec(`ALTER TABLE managed_messages ADD COLUMN ${colName} ${colType}`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_managed_messages_session_parent
        ON managed_messages (session_id, parent_message_id, seq ASC);
    `);
  }

  private backfillEpochCounters(): void {
    if (this.getSetting(EPOCH_COUNTERS_MIGRATION_KEY) === EPOCH_COUNTERS_MIGRATION_VERSION) {
      return;
    }

    this.runInSavepoint(() => {
      const traceRows = this.db
        .prepare(
          `SELECT seq, tool_traces_json
           FROM managed_messages
           WHERE tool_traces_json IS NOT NULL`,
        )
        .all() as Array<{ seq: number; tool_traces_json: string }>;

      const updateMsg = this.db.prepare(
        `UPDATE managed_messages
         SET image_step_count = ?
         WHERE seq = ?`,
      );
      for (const row of traceRows) {
        const count = countImageStepsFromJson(row.tool_traces_json);
        if (count > 0) {
          updateMsg.run(count, row.seq);
        }
      }

      const aggRows = this.db
        .prepare(
          `SELECT
             s.id AS session_id,
             COALESCE(SUM(CASE WHEN m.seq IS NOT NULL AND COALESCE(m.is_sidecar, 0) = 0 AND m.role = 'user' THEN 1 ELSE 0 END), 0) AS epoch_turn_count,
             COALESCE(SUM(CASE WHEN m.seq IS NOT NULL AND COALESCE(m.is_sidecar, 0) = 0 THEN m.image_step_count ELSE 0 END), 0) AS epoch_image_step_count,
             COALESCE(MAX(m.created_at), 0) AS epoch_last_msg_at
           FROM managed_sessions s
           LEFT JOIN managed_messages m
             ON m.session_id = s.id
            AND m.seq > COALESCE(s.compacted_through_seq, 0)
           GROUP BY s.id`,
        )
        .all() as Array<{
        session_id: string;
        epoch_turn_count: number;
        epoch_image_step_count: number;
        epoch_last_msg_at: number;
      }>;

      const updateSess = this.db.prepare(
        `UPDATE managed_sessions
         SET epoch_turn_count = ?,
             epoch_image_step_count = ?,
             epoch_last_msg_at = ?
         WHERE id = ?`,
      );
      for (const row of aggRows) {
        updateSess.run(
          Number(row.epoch_turn_count ?? 0),
          Number(row.epoch_image_step_count ?? 0),
          Number(row.epoch_last_msg_at ?? 0),
          row.session_id,
        );
      }

      this.setSetting(EPOCH_COUNTERS_MIGRATION_KEY, EPOCH_COUNTERS_MIGRATION_VERSION);
    });
  }

  private backfillMessageSearchIndex(): void {
    if (!this.fts5Enabled) return;

    if (this.getSetting(FTS5_ROWID_MIGRATION_KEY) !== FTS5_ROWID_MIGRATION_VERSION) {
      this.runInSavepoint(() => {
        this.db.exec('DELETE FROM managed_messages_fts');
        const allMessages = this.db
          .prepare(
            `SELECT seq, session_id, role, text, created_at
             FROM managed_messages
             WHERE is_sidecar = 0
             ORDER BY seq ASC`,
          )
          .all() as Array<{
          seq: number;
          session_id: string;
          role: string;
          text: string;
          created_at: number;
        }>;
        const insertFts = this.db.prepare(
          `INSERT INTO managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const row of allMessages) {
          const indexed = tokenizeForCjkFts(row.text);
          if (!indexed) continue;
          insertFts.run(row.seq, indexed, row.seq, row.session_id, row.role, row.created_at);
        }
        this.setSetting(FTS5_ROWID_MIGRATION_KEY, FTS5_ROWID_MIGRATION_VERSION);
      });
      return;
    }

    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_seq FROM managed_messages_fts')
      .get() as { max_seq?: number } | undefined;
    const maxIndexedSeq = typeof maxRow?.max_seq === 'number' ? maxRow.max_seq : 0;
    const pending = this.db
      .prepare(
        `SELECT seq, session_id, role, text, created_at
         FROM managed_messages
         WHERE seq > ? AND is_sidecar = 0
         ORDER BY seq ASC`,
      )
      .all(maxIndexedSeq) as Array<{
      seq: number;
      session_id: string;
      role: string;
      text: string;
      created_at: number;
    }>;
    if (pending.length === 0) return;

    this.runInSavepoint(() => {
      const insertFts = this.db.prepare(
        `INSERT INTO managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const row of pending) {
        const indexed = tokenizeForCjkFts(row.text);
        if (!indexed) continue;
        insertFts.run(row.seq, indexed, row.seq, row.session_id, row.role, row.created_at);
      }
    });
  }

  private runInSavepoint<T>(fn: () => T): T {
    const sp = `sp_store_${++this.txCounter}`;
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

  private hardenPermissions(): void {
    if (this.dbPath) {
      hardenSqliteFilePermissions(this.dbPath);
    }
  }

  private seedDefaultAgentBlueprint(): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agents (id, name, description, system_prompt, is_builtin, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(
        BUILTIN_DEFAULT_OPERATOR_BLUEPRINT.id,
        BUILTIN_DEFAULT_OPERATOR_BLUEPRINT.name,
        BUILTIN_DEFAULT_OPERATOR_BLUEPRINT.description,
        BUILTIN_DEFAULT_OPERATOR_BLUEPRINT.systemPrompt,
        now,
        now,
      );
  }

  getAgent(id = DEFAULT_AGENT_BLUEPRINT_ID): AgentBlueprintRecord | null {
    const row = this.db
      .prepare(
        'SELECT id, name, description, system_prompt, is_builtin, created_at, updated_at FROM agents WHERE id = ?',
      )
      .get(id) as
      | {
          id: string;
          name: string;
          description: string;
          system_prompt: string;
          is_builtin: number;
          created_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      systemPrompt: row.system_prompt,
      isBuiltin: row.is_builtin === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private getSetting(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM managed_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setSetting(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM managed_settings WHERE key = ?').run(key);
      return;
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO managed_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, now);
  }

  private getActiveProviderId(): ManagedProviderId {
    const stored = this.getSetting('active_provider');
    if (stored && isValidManagedProviderId(stored)) {
      return stored;
    }
    return 'anthropic';
  }

  private getEffortMode(): ManagedEffortMode {
    const stored = this.getSetting('effort_mode');
    if (stored && VALID_EFFORT_MODES.has(stored)) {
      return stored as ManagedEffortMode;
    }
    return 'auto_fast';
  }

  private listRawCredentialRows(): ProviderCredentialRow[] {
    return this.db
      .prepare(
        `SELECT provider_id, label, protocol, model, base_url, api_key,
                oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
                discovered_models_json, last_latency_ms, last_tested_at, created_at, updated_at
         FROM provider_credentials
         ORDER BY COALESCE(created_at, updated_at) ASC, provider_id ASC`,
      )
      .all() as unknown as ProviderCredentialRow[];
  }

  private getRawCredentialRow(providerId: ManagedProviderId): ProviderCredentialRow | undefined {
    return this.db
      .prepare(
        `SELECT provider_id, label, protocol, model, base_url, api_key,
                oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
                discovered_models_json, last_latency_ms, last_tested_at, created_at, updated_at
         FROM provider_credentials
         WHERE provider_id = ?`,
      )
      .get(providerId) as ProviderCredentialRow | undefined;
  }

  private invalidateRawSecretsCache(): void {
    this.rawSecretsCache = null;
  }

  private handlesOAuthSecret(providerId: ManagedProviderId): boolean {
    return Boolean(
      this.secretStore &&
        this.secretStore.handles(providerId) &&
        typeof this.secretStore.getOAuth === 'function' &&
        typeof this.secretStore.setOAuth === 'function' &&
        typeof this.secretStore.deleteOAuth === 'function',
    );
  }

  private checkpointWalBestEffort(): void {
    if (!this.dbPath) return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Best-effort: may be inside a savepoint/transaction or busy
    }
  }

  /**
   * Eagerly migrates any legacy plaintext API keys or OAuth tokens in `provider_credentials`
   * into `secretStore`, scrubs the SQLite columns to NULL, and compacts the database + WAL so
   * residual plaintext bytes are not left behind on disk. Safe to call repeatedly (idempotent)
   * once `secretStore.isReady()` transitions to true after async vault warmup.
   */
  migrateLegacyPlaintextSecrets(): boolean {
    if (this.closed) return false;
    if (!this.secretStore) return false;
    if (this.dbPath && this.secretStore.isPersistent === false) return false;
    if (this.secretStore.isReady?.() === false) return false;
    let scrubbedAny = false;
    for (const row of this.listRawCredentialRows()) {
      if (!isValidManagedProviderId(row.provider_id)) continue;
      const pid = row.provider_id;

      if (this.secretStore.handles(pid) && row.api_key && row.api_key.trim().length > 0) {
        try {
          const existingVaultKey = this.secretStore.get(pid)?.trim();
          if (!existingVaultKey) {
            this.secretStore.set(pid, row.api_key.trim());
          }
          this.db
            .prepare('UPDATE provider_credentials SET api_key = NULL WHERE provider_id = ?')
            .run(pid);
          scrubbedAny = true;
        } catch {
          // Leave legacy plaintext row intact so startup succeeds and retries on next unlock
        }
      }

      if (
        this.handlesOAuthSecret(pid) &&
        ((row.oauth_access_token && row.oauth_access_token.trim().length > 0) ||
          (row.oauth_refresh_token && row.oauth_refresh_token.trim().length > 0))
      ) {
        try {
          const existingVaultOAuth = this.secretStore.getOAuth!(pid);
          const legacyAccess = row.oauth_access_token?.trim();
          const legacyRefresh = row.oauth_refresh_token?.trim() || undefined;
          if (!existingVaultOAuth?.accessToken?.trim() && legacyAccess) {
            this.secretStore.setOAuth!(pid, {
              accessToken: legacyAccess,
              ...(legacyRefresh ? { refreshToken: legacyRefresh } : {}),
            });
          }
          this.db
            .prepare(
              `UPDATE provider_credentials
               SET oauth_access_token = NULL, oauth_refresh_token = NULL
               WHERE provider_id = ?`,
            )
            .run(pid);
          scrubbedAny = true;
        } catch {
          // Leave legacy OAuth columns intact until vault becomes writable
        }
      }
    }

    if (scrubbedAny) {
      this.invalidateRawSecretsCache();
      if (this.dbPath) {
        try {
          this.db.exec('VACUUM');
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {
          this.checkpointWalBestEffort();
        }
        this.hardenPermissions();
      }
    }
    return scrubbedAny;
  }

  private resolveStoredApiKey(
    providerId: ManagedProviderId,
    row?: ProviderCredentialRow,
  ): string | undefined {
    if (this.secretStore?.handles(providerId)) {
      const vaulted = this.secretStore.get(providerId)?.trim();
      if (vaulted) {
        if (row?.api_key && row.api_key.trim().length > 0) {
          // Scrub any legacy plaintext copy in SQLite once vaulted.
          this.db
            .prepare(`UPDATE provider_credentials SET api_key = NULL WHERE provider_id = ?`)
            .run(providerId);
          this.invalidateRawSecretsCache();
          this.checkpointWalBestEffort();
        }
        return vaulted;
      }
      const legacy = row?.api_key?.trim();
      if (legacy) {
        if (
          (!this.dbPath || this.secretStore.isPersistent !== false) &&
          this.secretStore.isReady?.() !== false
        ) {
          try {
            this.secretStore.set(providerId, legacy);
            this.db
              .prepare(`UPDATE provider_credentials SET api_key = NULL WHERE provider_id = ?`)
              .run(providerId);
            this.invalidateRawSecretsCache();
            this.checkpointWalBestEffort();
          } catch {
            // Keep legacy row intact while vault is temporarily unavailable
          }
        }
        return legacy;
      }
      return undefined;
    }
    return row?.api_key && row.api_key.trim().length > 0 ? row.api_key.trim() : undefined;
  }

  private resolveStoredOAuthTokens(
    providerId: ManagedProviderId,
    row?: ProviderCredentialRow,
  ): ProviderOAuthSecretPair | undefined {
    if (this.handlesOAuthSecret(providerId)) {
      const vaulted = this.secretStore!.getOAuth!(providerId);
      const vaultedAccess = vaulted?.accessToken?.trim();
      const vaultedRefresh = vaulted?.refreshToken?.trim() || undefined;
      if (vaultedAccess) {
        if (
          (row?.oauth_access_token && row.oauth_access_token.trim().length > 0) ||
          (row?.oauth_refresh_token && row.oauth_refresh_token.trim().length > 0)
        ) {
          // Scrub any legacy plaintext OAuth copy in SQLite once vaulted.
          this.db
            .prepare(
              `UPDATE provider_credentials
               SET oauth_access_token = NULL, oauth_refresh_token = NULL
               WHERE provider_id = ?`,
            )
            .run(providerId);
          this.invalidateRawSecretsCache();
          this.checkpointWalBestEffort();
        }
        return {
          accessToken: vaultedAccess,
          ...(vaultedRefresh ? { refreshToken: vaultedRefresh } : {}),
        };
      }
      const legacyAccess = row?.oauth_access_token?.trim();
      const legacyRefresh = row?.oauth_refresh_token?.trim() || undefined;
      if (legacyAccess) {
        if (
          (!this.dbPath || this.secretStore!.isPersistent !== false) &&
          this.secretStore!.isReady?.() !== false
        ) {
          try {
            this.secretStore!.setOAuth!(providerId, {
              accessToken: legacyAccess,
              ...(legacyRefresh ? { refreshToken: legacyRefresh } : {}),
            });
            this.db
              .prepare(
                `UPDATE provider_credentials
                 SET oauth_access_token = NULL, oauth_refresh_token = NULL
                 WHERE provider_id = ?`,
              )
              .run(providerId);
            this.invalidateRawSecretsCache();
            this.checkpointWalBestEffort();
          } catch {
            // Keep legacy OAuth columns intact while vault is temporarily unavailable
          }
        }
        return {
          accessToken: legacyAccess,
          ...(legacyRefresh ? { refreshToken: legacyRefresh } : {}),
        };
      }
      if (legacyRefresh) {
        this.db
          .prepare(
            `UPDATE provider_credentials
             SET oauth_access_token = NULL, oauth_refresh_token = NULL
             WHERE provider_id = ?`,
          )
          .run(providerId);
        this.invalidateRawSecretsCache();
        this.checkpointWalBestEffort();
      }
      return undefined;
    }
    const accessToken = row?.oauth_access_token?.trim();
    if (!accessToken) return undefined;
    const refreshToken = row?.oauth_refresh_token?.trim() || undefined;
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
    };
  }

  private collectRawSecrets(): string[] {
    if (this.rawSecretsCache !== null) {
      return this.rawSecretsCache;
    }
    const secretStoreNotReady = Boolean(this.secretStore && this.secretStore.isReady?.() === false);
    if (
      secretStoreNotReady &&
      this.rawSecretsVolatileCache &&
      Date.now() < this.rawSecretsVolatileCache.expiresAt
    ) {
      return this.rawSecretsVolatileCache.secrets;
    }
    const uniqueSecrets = new Set<string>();
    const rows = this.listRawCredentialRows();
    for (const row of rows) {
      for (const candidate of [row.api_key, row.oauth_access_token, row.oauth_refresh_token]) {
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (trimmed.length >= 6) {
            uniqueSecrets.add(trimmed);
          }
        }
      }
    }
    if (this.secretStore) {
      if (typeof this.secretStore.listSecrets === 'function') {
        for (const candidate of this.secretStore.listSecrets()) {
          if (typeof candidate === 'string') {
            const trimmed = candidate.trim();
            if (trimmed.length >= 6) {
              uniqueSecrets.add(trimmed);
            }
          }
        }
      } else {
        const providerIds = new Set<ManagedProviderId>(['gemini']);
        for (const row of rows) {
          if (isValidManagedProviderId(row.provider_id)) {
            providerIds.add(row.provider_id);
          }
        }
        for (const pid of providerIds) {
          if (!this.secretStore.handles(pid)) continue;
          const vaultedKey = this.secretStore.get(pid)?.trim();
          if (vaultedKey && vaultedKey.length >= 6) {
            uniqueSecrets.add(vaultedKey);
          }
          const vaultedOAuth = this.secretStore.getOAuth?.(pid);
          if (vaultedOAuth) {
            for (const token of [vaultedOAuth.accessToken, vaultedOAuth.refreshToken]) {
              if (typeof token === 'string') {
                const trimmed = token.trim();
                if (trimmed.length >= 6) {
                  uniqueSecrets.add(trimmed);
                }
              }
            }
          }
        }
      }
    }
    const secrets = [...uniqueSecrets].sort((a, b) => b.length - a.length);
    if (!this.secretStore || this.secretStore.isReady?.() !== false) {
      this.rawSecretsCache = secrets;
      this.rawSecretsVolatileCache = null;
    } else {
      this.rawSecretsVolatileCache = {
        secrets,
        expiresAt: Date.now() + 2_000,
      };
    }
    return secrets;
  }

  private scrubString(text: string): string {
    if (!text) return text;
    let out = redactSecrets(text);
    for (const secret of this.collectRawSecrets()) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private scrubStructured<T>(value: T, parentKey?: string): T {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      if (parentKey && STRUCTURAL_UNSCRUBBED_KEYS.has(parentKey)) {
        return value;
      }
      return this.scrubString(value) as unknown as T;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.scrubStructured(item)) as unknown as T;
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.scrubStructured(v, k);
      }
      return out as T;
    }
    return value;
  }

  private getPreset(providerId: ManagedProviderId): ManagedProviderPreset {
    if (isValidManagedProviderId(providerId)) {
      return getManagedProviderPreset(providerId);
    }
    return MANAGED_PROVIDER_PRESETS[0]!;
  }

  private parseDiscoveredModels(
    rawJson: string | null | undefined,
    providerId: ManagedProviderId,
    protocol?: ManagedRelayProtocol,
  ): { models?: string[]; modelInfos?: ManagedModelInfo[] } {
    if (!rawJson) return {};
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!Array.isArray(parsed) || parsed.length === 0) return {};
      const infos: ManagedModelInfo[] = [];
      const seen = new Set<string>();
      for (const item of parsed) {
        if (typeof item === 'string' && item.trim()) {
          const id = item.trim();
          if (!seen.has(id)) {
            seen.add(id);
            infos.push(inferModelCapabilities(id, providerId, protocol, 'live'));
          }
        } else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
          const obj = item as ManagedModelInfo;
          const id = obj.id.trim();
          if (id && !seen.has(id)) {
            seen.add(id);
            infos.push({
              ...inferModelCapabilities(id, providerId, protocol, obj.source ?? 'live'),
              ...obj,
              id,
            });
          }
        }
      }
      if (infos.length === 0) return {};
      return {
        models: infos.map((m) => m.id),
        modelInfos: infos,
      };
    } catch {
      return {};
    }
  }

  private hydrateCachedExternalCatalog(): void {
    const raw = this.getSetting('external_model_catalog_cache_v1');
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as ExternalCatalogCachePayload;
      hydrateExternalCatalogCache(parsed);
    } catch {
      // Ignore corrupt cache
    }
  }

  loadExternalCatalogCache(): ExternalCatalogCachePayload | null {
    const raw = this.getSetting('external_model_catalog_cache_v1');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ExternalCatalogCachePayload;
      if (parsed && Array.isArray(parsed.models) && typeof parsed.updatedAt === 'number') {
        hydrateExternalCatalogCache(parsed);
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  saveExternalCatalogCache(payload: ExternalCatalogCachePayload): void {
    hydrateExternalCatalogCache(payload);
    this.setSetting('external_model_catalog_cache_v1', JSON.stringify(payload));
    this.hardenPermissions();
  }

  /**
   * Returns masked public provider configuration safe to expose over `/api/managed/status`
   * and `/api/managed/providers` — NEVER contains raw API keys or OAuth tokens.
   */
  getPublicConfig(): ManagedProviderPublicConfig {
    const activeProvider = this.getActiveProviderId();
    const effortMode = this.getEffortMode();
    const activePreset = this.getPreset(activeProvider);
    const rows = this.listRawCredentialRows();
    const rowById = new Map<ManagedProviderId, ProviderCredentialRow>();

    const configuredProviders: Partial<
      Record<ManagedProviderId, ManagedConfiguredProviderSummary>
    > = {};
    const customProfiles: ManagedCustomRelayProfile[] = [];

    for (const row of rows) {
      if (!isValidManagedProviderId(row.provider_id)) continue;
      const pid = row.provider_id;
      const preset = this.getPreset(pid);
      rowById.set(pid, row);

      const protocol = row.protocol
        ? normalizeRelayProtocol(row.protocol, pid)
        : preset.protocol;
      const resolvedKey = this.resolveStoredApiKey(pid, row);
      const hasApiKey = Boolean(resolvedKey);
      const masked = hasApiKey ? maskApiKey(resolvedKey) : undefined;
      const resolvedOAuth = this.resolveStoredOAuthTokens(pid, row);
      const oauthConnected = Boolean(resolvedOAuth?.accessToken);
      const discovered = this.parseDiscoveredModels(row.discovered_models_json, pid, protocol);
      const lastLatencyMs =
        typeof row.last_latency_ms === 'number' && row.last_latency_ms > 0
          ? row.last_latency_ms
          : undefined;
      const lastTestedAt =
        typeof row.last_tested_at === 'number' && row.last_tested_at > 0
          ? row.last_tested_at
          : undefined;
      const label = row.label?.trim() || undefined;

      const summary: ManagedConfiguredProviderSummary = {
        ...(label ? { label } : {}),
        ...(protocol ? { protocol } : {}),
        ...(row.model ? { model: row.model } : {}),
        ...(row.base_url !== null && row.base_url !== undefined ? { baseUrl: row.base_url } : {}),
        hasApiKey,
        ...(masked ? { maskedApiKey: masked } : {}),
        oauthConnected,
        ...(oauthConnected && row.oauth_account_label
          ? { oauthAccountLabel: row.oauth_account_label }
          : {}),
        ...(discovered.models ? { models: discovered.models } : {}),
        ...(discovered.modelInfos ? { modelInfos: discovered.modelInfos } : {}),
        ...(lastLatencyMs !== undefined ? { lastLatencyMs } : {}),
        ...(lastTestedAt !== undefined ? { lastTestedAt } : {}),
      };
      configuredProviders[pid] = summary;

      if (isCustomProfileId(pid)) {
        customProfiles.push({
          id: pid,
          profileId: pid,
          label: label ?? pid.slice('custom:'.length),
          protocol: protocol ?? 'openai-chat-completions',
          baseUrl: row.base_url ?? '',
          model: row.model?.trim() || preset.defaultModel,
          hasApiKey,
          ...(masked ? { maskedApiKey: masked } : {}),
          ...(discovered.models ? { models: discovered.models } : {}),
          ...(discovered.modelInfos ? { modelInfos: discovered.modelInfos } : {}),
          ...(lastLatencyMs !== undefined ? { lastLatencyMs } : {}),
          ...(lastTestedAt !== undefined ? { lastTestedAt } : {}),
          createdAt: row.created_at ?? row.updated_at,
          updatedAt: row.updated_at,
        });
      }
    }

    if (!configuredProviders.gemini && this.secretStore?.handles('gemini')) {
      const vaultedGemini = this.secretStore.get('gemini')?.trim();
      if (vaultedGemini) {
        const geminiPreset = this.getPreset('gemini');
        configuredProviders.gemini = {
          model: geminiPreset.defaultModel,
          baseUrl: geminiPreset.defaultBaseUrl,
          hasApiKey: true,
          maskedApiKey: maskApiKey(vaultedGemini),
          oauthConnected: false,
        };
      }
    }

    const activeRow = rowById.get(activeProvider);
    const activeSummary = configuredProviders[activeProvider];
    let hasApiKey = activeSummary?.hasApiKey ?? false;
    let maskedApiKey = activeSummary?.maskedApiKey;
    let oauthConnected = activeSummary?.oauthConnected ?? false;
    if (!activeSummary && activeProvider !== 'gemini') {
      const activeResolvedKey = this.resolveStoredApiKey(activeProvider, activeRow);
      hasApiKey = Boolean(activeResolvedKey);
      maskedApiKey = hasApiKey ? maskApiKey(activeResolvedKey) : undefined;
      const activeResolvedOAuth = this.resolveStoredOAuthTokens(activeProvider, activeRow);
      oauthConnected = Boolean(activeResolvedOAuth?.accessToken);
    }
    const activeProtocol = activeRow?.protocol
      ? normalizeRelayProtocol(activeRow.protocol, activeProvider)
      : activePreset.protocol;
    const activeLabel = activeRow?.label?.trim() || undefined;

    return {
      activeProvider,
      model: activeRow?.model?.trim() || activePreset.defaultModel,
      baseUrl:
        activeRow?.base_url !== null && activeRow?.base_url !== undefined
          ? activeRow.base_url
          : activePreset.defaultBaseUrl,
      ...(activeProtocol ? { protocol: activeProtocol } : {}),
      ...(activeLabel ? { label: activeLabel } : {}),
      effortMode,
      hasApiKey,
      ...(maskedApiKey ? { maskedApiKey } : {}),
      oauthConnected,
      ...(oauthConnected && activeRow?.oauth_account_label
        ? { oauthAccountLabel: activeRow.oauth_account_label }
        : {}),
      ...(activeSummary?.lastLatencyMs !== undefined
        ? { lastLatencyMs: activeSummary.lastLatencyMs }
        : {}),
      ...(activeSummary?.lastTestedAt !== undefined
        ? { lastTestedAt: activeSummary.lastTestedAt }
        : {}),
      configuredProviders,
      customProfiles,
    };
  }

  /**
   * Checks whether the target (or active) provider has usable credentials configured.
   */
  isProviderConfigured(providerId?: ManagedProviderId): boolean {
    const pid = providerId ?? this.getActiveProviderId();
    if (!isValidManagedProviderId(pid)) return false;
    const preset = this.getPreset(pid);
    const row = this.getRawCredentialRow(pid);

    const resolvedKey = this.resolveStoredApiKey(pid, row);
    const resolvedOAuth = this.resolveStoredOAuthTokens(pid, row);

    if (preset.authKind === 'optional_key') {
      return Boolean(row);
    }
    if (preset.authKind === 'oauth') {
      return Boolean(resolvedOAuth?.accessToken || resolvedKey);
    }
    if (pid === 'custom' || isCustomProfileId(pid)) {
      const base = row?.base_url?.trim() ?? '';
      if (!base) return false;
      return Boolean(Boolean(resolvedKey) || isLoopbackUrl(base));
    }
    return Boolean(resolvedKey);
  }

  /**
   * Internal host-only credential resolver for `ManagedFxDriver` and connection probing.
   * Must NEVER be serialized directly to HTTP clients or SSE streams.
   */
  getProviderCredentials(providerId?: ManagedProviderId): ResolvedProviderCredentials {
    const pid = providerId ?? this.getActiveProviderId();
    const preset = this.getPreset(pid);
    const effortMode = this.getEffortMode();
    const row = this.getRawCredentialRow(pid);
    const protocol = row?.protocol
      ? normalizeRelayProtocol(row.protocol, pid)
      : preset.protocol;

    const apiKey = this.resolveStoredApiKey(pid, row);
    const resolvedOAuth = this.resolveStoredOAuthTokens(pid, row);
    const oauth: StoredProviderOAuthToken | undefined = resolvedOAuth
      ? {
          accessToken: resolvedOAuth.accessToken,
          ...(resolvedOAuth.refreshToken ? { refreshToken: resolvedOAuth.refreshToken } : {}),
          ...(row?.oauth_account_label ? { accountLabel: row.oauth_account_label } : {}),
          ...(typeof row?.oauth_expires_at === 'number'
            ? { expiresAt: row.oauth_expires_at }
            : {}),
        }
      : undefined;
    const discovered = this.parseDiscoveredModels(row?.discovered_models_json, pid, protocol);

    return {
      provider: pid,
      ...(row?.label?.trim() ? { label: row.label.trim() } : {}),
      ...(protocol ? { protocol } : {}),
      authKind: preset.authKind,
      model: row?.model?.trim() || preset.defaultModel,
      baseUrl:
        row?.base_url !== null && row?.base_url !== undefined
          ? row.base_url
          : preset.defaultBaseUrl,
      effortMode,
      ...(apiKey ? { apiKey } : {}),
      ...(oauth ? { oauth } : {}),
      ...(discovered.models ? { discoveredModels: discovered.models } : {}),
    };
  }

  /**
   * Persists BYOK provider settings (activeProvider, model, baseUrl, apiKey, protocol, label, effortMode)
   * and returns the masked public projection.
   */
  updateProviderConfig(update: ManagedProviderConfigUpdate): ManagedProviderPublicConfig {
    this.runInSavepoint(() => {
      const now = Date.now();
      let resolvedTarget: ManagedProviderId;
      if (update.profileId && update.profileId.trim()) {
        const rawPid = update.profileId.trim();
        resolvedTarget = isValidManagedProviderId(rawPid)
          ? rawPid
          : mintCustomProfileId(rawPid, update.label);
      } else {
        resolvedTarget =
          update.provider ?? update.activeProvider ?? this.getActiveProviderId();
      }

      if (!isValidManagedProviderId(resolvedTarget)) {
        throw new Error(`Unsupported ManagedProviderId: ${String(resolvedTarget)}`);
      }

      const desiredActive =
        update.activeProvider ??
        (update.setActive === true ? resolvedTarget : undefined);

      if (desiredActive !== undefined) {
        if (!isValidManagedProviderId(desiredActive)) {
          throw new Error(`Unsupported activeProvider: ${String(desiredActive)}`);
        }
        this.setSetting('active_provider', desiredActive);
      }

      if (update.effortMode !== undefined) {
        if (!VALID_EFFORT_MODES.has(update.effortMode)) {
          throw new Error(`Unsupported effortMode: ${String(update.effortMode)}`);
        }
        this.setSetting('effort_mode', update.effortMode);
      }

      const preset = this.getPreset(resolvedTarget);
      const existing = this.getRawCredentialRow(resolvedTarget);
      const inheritUnsavedCustomProbe =
        !existing &&
        isCustomProfileId(resolvedTarget) &&
        !this.transientProbeCache.has(resolvedTarget);
      const cachedProbe =
        this.transientProbeCache.get(resolvedTarget) ??
        (inheritUnsavedCustomProbe ? this.transientProbeCache.get('custom') : undefined);
      if (inheritUnsavedCustomProbe && cachedProbe) {
        this.transientProbeCache.delete('custom');
      }

      const hasCredentialPatch =
        update.provider !== undefined ||
        update.profileId !== undefined ||
        update.activeProvider !== undefined ||
        update.label !== undefined ||
        update.protocol !== undefined ||
        update.model !== undefined ||
        update.baseUrl !== undefined ||
        update.apiKey !== undefined ||
        update.clearApiKey === true;

      if (hasCredentialPatch) {
        const nextLabel =
          update.label !== undefined
            ? update.label.trim() || null
            : existing?.label ?? null;
        const nextProtocol =
          update.protocol !== undefined
            ? normalizeRelayProtocol(update.protocol, resolvedTarget)
            : existing?.protocol
              ? normalizeRelayProtocol(existing.protocol, resolvedTarget)
              : preset.protocol ?? null;
        const nextModel =
          update.model !== undefined
            ? update.model.trim() || preset.defaultModel
            : existing?.model ?? preset.defaultModel;
        const nextBaseUrl =
          update.baseUrl !== undefined
            ? update.baseUrl.trim()
            : existing?.base_url ?? preset.defaultBaseUrl;
        let nextApiKey: string | null;
        if (this.secretStore?.handles(resolvedTarget)) {
          if (update.clearApiKey === true) {
            this.secretStore.delete(resolvedTarget);
            this.invalidateRawSecretsCache();
          } else if (update.apiKey !== undefined) {
            const trimmedKey = update.apiKey.trim();
            if (trimmedKey) {
              this.secretStore.set(resolvedTarget, trimmedKey);
            } else {
              this.secretStore.delete(resolvedTarget);
            }
            this.invalidateRawSecretsCache();
          }
          nextApiKey = null;
        } else {
          nextApiKey =
            update.clearApiKey === true
              ? null
              : update.apiKey !== undefined
                ? update.apiKey.trim() || null
                : existing?.api_key ?? null;
        }

        const nextDiscoveredJson =
          existing?.discovered_models_json ??
          (cachedProbe?.modelInfos && cachedProbe.modelInfos.length > 0
            ? JSON.stringify(cachedProbe.modelInfos)
            : cachedProbe?.models && cachedProbe.models.length > 0
              ? JSON.stringify(cachedProbe.models)
              : null);
        const nextLatency =
          existing?.last_latency_ms ?? cachedProbe?.lastLatencyMs ?? null;
        const nextTestedAt =
          existing?.last_tested_at ?? cachedProbe?.lastTestedAt ?? null;
        const createdAt = existing?.created_at ?? now;

        const handlesOAuth = this.handlesOAuthSecret(resolvedTarget);
        if (handlesOAuth && (existing?.oauth_access_token || existing?.oauth_refresh_token)) {
          this.resolveStoredOAuthTokens(resolvedTarget, existing);
        }

        this.db
          .prepare(
            `INSERT INTO provider_credentials (
              provider_id, label, protocol, model, base_url, api_key,
              oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
              discovered_models_json, last_latency_ms, last_tested_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider_id) DO UPDATE SET
              label = excluded.label,
              protocol = excluded.protocol,
              model = excluded.model,
              base_url = excluded.base_url,
              api_key = excluded.api_key,
              discovered_models_json = COALESCE(provider_credentials.discovered_models_json, excluded.discovered_models_json),
              last_latency_ms = COALESCE(provider_credentials.last_latency_ms, excluded.last_latency_ms),
              last_tested_at = COALESCE(provider_credentials.last_tested_at, excluded.last_tested_at),
              updated_at = excluded.updated_at`,
          )
          .run(
            resolvedTarget,
            nextLabel,
            nextProtocol,
            nextModel,
            nextBaseUrl,
            nextApiKey,
            handlesOAuth ? null : existing?.oauth_access_token ?? null,
            handlesOAuth ? null : existing?.oauth_refresh_token ?? null,
            existing?.oauth_account_label ?? null,
            existing?.oauth_expires_at ?? null,
            nextDiscoveredJson,
            nextLatency,
            nextTestedAt,
            createdAt,
            now,
          );
        this.invalidateRawSecretsCache();
      }
    });

    this.hardenPermissions();
    return this.getPublicConfig();
  }

  /**
   * Creates or updates a named CC Switch Multi-Relay Custom Profile (`custom:<slug>`),
   * supporting both `'openai-chat-completions'` and `'anthropic-messages'` protocols.
   */
  upsertCustomProfile(input: ManagedCustomProfileUpsert): {
    profile: ManagedCustomRelayProfile;
    config: ManagedProviderPublicConfig;
  } {
    const label = input.label.trim();
    if (!label) {
      throw new Error('Custom relay profile label is required.');
    }
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl) {
      throw new Error('Custom relay profile baseUrl is required.');
    }

    const existingIds = new Set(this.listRawCredentialRows().map((r) => r.provider_id));
    const rawRequestedId = (input.id ?? input.profileId ?? '').trim();
    let profileId: ManagedCustomProfileId;
    if (rawRequestedId) {
      profileId = mintCustomProfileId(rawRequestedId, label);
    } else {
      profileId = mintCustomProfileId(undefined, label, existingIds);
    }

    const protocol = normalizeRelayProtocol(input.protocol, profileId);
    const defaultModelForProtocol =
      protocol === 'anthropic-messages' ? 'claude-sonnet-5-5' : 'gpt-6.3-astra';
    const existingRow = this.getRawCredentialRow(profileId);
    const model =
      input.model !== undefined
        ? input.model.trim() || existingRow?.model || defaultModelForProtocol
        : existingRow?.model || defaultModelForProtocol;

    const config = this.updateProviderConfig({
      provider: profileId,
      ...(input.setActive !== false ? { activeProvider: profileId } : {}),
      label,
      protocol,
      baseUrl,
      model,
      ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}),
      ...(input.clearApiKey === true ? { clearApiKey: true } : {}),
      ...(input.effortMode !== undefined ? { effortMode: input.effortMode } : {}),
    });

    const profile =
      (config.customProfiles ?? []).find((p) => p.id === profileId) ?? {
        id: profileId,
        profileId,
        label,
        protocol,
        baseUrl,
        model,
        hasApiKey: Boolean(config.configuredProviders[profileId]?.hasApiKey),
      };

    return { profile, config };
  }

  /**
   * Records discovered live `models` / `modelInfos` and end-to-end test `latencyMs`
   * on a saved provider/profile (and caches transiently if tested prior to clicking Save).
   */
  recordProviderProbe(
    providerId: ManagedProviderId,
    probe: {
      models?: string[];
      modelInfos?: ManagedModelInfo[];
      latencyMs?: number;
      testedAt?: number;
    },
  ): ManagedProviderPublicConfig {
    if (!isValidManagedProviderId(providerId)) {
      return this.getPublicConfig();
    }

    const now = probe.testedAt ?? Date.now();
    const prevCache = this.transientProbeCache.get(providerId) ?? {};
    const nextCache: TransientProbeCacheEntry = {
      ...prevCache,
      ...(probe.models && probe.models.length > 0 ? { models: [...probe.models] } : {}),
      ...(probe.modelInfos && probe.modelInfos.length > 0
        ? { modelInfos: [...probe.modelInfos] }
        : {}),
      ...(typeof probe.latencyMs === 'number' && probe.latencyMs > 0
        ? { lastLatencyMs: Math.round(probe.latencyMs), lastTestedAt: now }
        : {}),
    };
    this.transientProbeCache.set(providerId, nextCache);

    const existing = this.getRawCredentialRow(providerId);
    if (existing) {
      const modelsJson =
        probe.modelInfos && probe.modelInfos.length > 0
          ? JSON.stringify(probe.modelInfos)
          : probe.models && probe.models.length > 0
            ? JSON.stringify(probe.models)
            : existing.discovered_models_json;
      const nextLatency =
        typeof probe.latencyMs === 'number' && probe.latencyMs > 0
          ? Math.round(probe.latencyMs)
          : existing.last_latency_ms;
      const nextTestedAt =
        typeof probe.latencyMs === 'number' && probe.latencyMs > 0
          ? now
          : existing.last_tested_at;

      this.db
        .prepare(
          `UPDATE provider_credentials
           SET discovered_models_json = ?,
               last_latency_ms = ?,
               last_tested_at = ?,
               updated_at = ?
           WHERE provider_id = ?`,
        )
        .run(modelsJson, nextLatency, nextTestedAt, Date.now(), providerId);
      this.invalidateRawSecretsCache();
      this.hardenPermissions();
    }

    return this.getPublicConfig();
  }

  /**
   * Disconnects and removes a provider or custom relay profile cleanly (`DELETE /api/managed/providers/:id`).
   * If the removed provider was active, automatically switches `active_provider` to the next configured provider.
   */
  deleteProvider(providerId: ManagedProviderId): {
    deleted: boolean;
    config: ManagedProviderPublicConfig;
  } {
    if (!isValidManagedProviderId(providerId)) {
      throw new Error(`Unsupported ManagedProviderId: ${String(providerId)}`);
    }

    let deleted = false;
    this.runInSavepoint(() => {
      const res = this.db
        .prepare('DELETE FROM provider_credentials WHERE provider_id = ?')
        .run(providerId);
      let hadVaultSecret = false;
      if (this.secretStore?.handles(providerId)) {
        if (this.secretStore.get(providerId)?.trim()) {
          hadVaultSecret = true;
        }
        this.secretStore.delete(providerId);
      }
      if (this.handlesOAuthSecret(providerId)) {
        if (this.secretStore!.getOAuth!(providerId)?.accessToken?.trim()) {
          hadVaultSecret = true;
        }
        this.secretStore!.deleteOAuth!(providerId);
      }
      this.transientProbeCache.delete(providerId);
      deleted = Number(res.changes) > 0 || hadVaultSecret;
      this.invalidateRawSecretsCache();

      if (this.getActiveProviderId() === providerId) {
        const remainingRows = [...this.listRawCredentialRows()].sort(
          (a, b) => b.updated_at - a.updated_at,
        );
        let fallbackActive: ManagedProviderId = 'anthropic';
        for (const row of remainingRows) {
          if (
            isValidManagedProviderId(row.provider_id) &&
            this.isProviderConfigured(row.provider_id)
          ) {
            fallbackActive = row.provider_id;
            break;
          }
        }
        this.setSetting('active_provider', fallbackActive);
      }
    });

    this.hardenPermissions();
    return {
      deleted,
      config: this.getPublicConfig(),
    };
  }

  /**
   * Stores or updates OAuth tokens for `codex` / `grok` (or any OAuth-capable provider)
   * and returns the masked public projection.
   */
  setOAuthCredentials(
    providerId: ManagedProviderId,
    oauth: StoredProviderOAuthToken & {
      model?: string;
      baseUrl?: string;
      setActive?: boolean;
      source?: 'sign_in' | 'refresh';
    },
  ): ManagedProviderPublicConfig {
    if (!isValidManagedProviderId(providerId)) {
      throw new Error(`Unsupported ManagedProviderId: ${String(providerId)}`);
    }
    const accessToken = oauth.accessToken?.trim();
    if (!accessToken) {
      throw new Error('OAuth accessToken must be non-empty');
    }

    this.runInSavepoint(() => {
      const now = Date.now();
      const preset = this.getPreset(providerId);
      const existing = this.getRawCredentialRow(providerId);
      if (oauth.source === 'refresh') {
        const existingOAuth = this.resolveStoredOAuthTokens(providerId, existing);
        if (!existingOAuth?.accessToken) {
          return;
        }
      }
      const nextExpiresAt =
        typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt)
          ? Math.round(oauth.expiresAt)
          : null;
      const existingExpiresAt =
        typeof existing?.oauth_expires_at === 'number' && Number.isFinite(existing.oauth_expires_at)
          ? existing.oauth_expires_at
          : null;
      if (
        oauth.source === 'refresh' &&
        existingExpiresAt !== null &&
        nextExpiresAt !== null &&
        nextExpiresAt < existingExpiresAt
      ) {
        return;
      }

      const refreshToken = oauth.refreshToken?.trim() || undefined;
      const handlesApiKey = Boolean(this.secretStore?.handles(providerId));
      const handlesOAuth = this.handlesOAuthSecret(providerId);

      if (handlesApiKey && existing?.api_key && existing.api_key.trim().length > 0) {
        this.resolveStoredApiKey(providerId, existing);
      }
      if (handlesOAuth) {
        this.secretStore!.setOAuth!(providerId, {
          accessToken,
          ...(refreshToken ? { refreshToken } : {}),
        });
      }

      if (oauth.setActive !== false) {
        this.setSetting('active_provider', providerId);
      }

      this.db
        .prepare(
          `INSERT INTO provider_credentials (
            provider_id, model, base_url, api_key,
            oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider_id) DO UPDATE SET
            model = excluded.model,
            base_url = excluded.base_url,
            api_key = CASE WHEN ? THEN NULL ELSE provider_credentials.api_key END,
            oauth_access_token = excluded.oauth_access_token,
            oauth_refresh_token = excluded.oauth_refresh_token,
            oauth_account_label = excluded.oauth_account_label,
            oauth_expires_at = excluded.oauth_expires_at,
            updated_at = excluded.updated_at`,
        )
        .run(
          providerId,
          oauth.model?.trim() || existing?.model || preset.defaultModel,
          oauth.baseUrl !== undefined
            ? oauth.baseUrl.trim()
            : existing?.base_url ?? preset.defaultBaseUrl,
          handlesApiKey ? null : existing?.api_key ?? null,
          handlesOAuth ? null : accessToken,
          handlesOAuth ? null : refreshToken ?? null,
          oauth.accountLabel?.trim() || null,
          nextExpiresAt,
          existing?.created_at ?? now,
          now,
          handlesApiKey ? 1 : 0,
        );
      this.invalidateRawSecretsCache();
    });

    this.hardenPermissions();
    return this.getPublicConfig();
  }

  clearOAuthCredentials(providerId: ManagedProviderId): ManagedProviderPublicConfig {
    if (!isValidManagedProviderId(providerId)) {
      throw new Error(`Unsupported ManagedProviderId: ${String(providerId)}`);
    }
    this.runInSavepoint(() => {
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE provider_credentials
           SET oauth_access_token = NULL,
               oauth_refresh_token = NULL,
               oauth_account_label = NULL,
               oauth_expires_at = NULL,
               updated_at = ?
           WHERE provider_id = ?`,
        )
        .run(now, providerId);
      if (this.handlesOAuthSecret(providerId)) {
        this.secretStore!.deleteOAuth!(providerId);
      }
      this.invalidateRawSecretsCache();
    });
    this.hardenPermissions();
    return this.getPublicConfig();
  }

  private hydrateSessionRow(row: SessionRow): ManagedSessionSummary {
    let pendingQuestion: ManagedQuestionRequest | null | undefined;
    if (row.pending_question_json !== null) {
      try {
        const parsed = JSON.parse(row.pending_question_json) as ManagedQuestionRequest;
        pendingQuestion = this.scrubStructured(parsed);
      } catch {
        pendingQuestion = null;
      }
    }

    const inputTokens = Math.max(0, row.input_tokens ?? 0);
    const outputTokens = Math.max(0, row.output_tokens ?? 0);
    const cacheReadTokens = Math.max(0, row.cache_read_tokens ?? 0);
    const cacheWriteTokens = Math.max(0, row.cache_write_tokens ?? 0);
    const reasoningTokens = Math.max(0, row.reasoning_tokens ?? 0);
    const hasUsage =
      inputTokens > 0 ||
      outputTokens > 0 ||
      cacheReadTokens > 0 ||
      cacheWriteTokens > 0 ||
      reasoningTokens > 0;
    const usage: ManagedTurnUsage | undefined = hasUsage
      ? {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
          ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        }
      : undefined;
    const estimatedCostUsd =
      typeof row.estimated_cost_usd === 'number' &&
      Number.isFinite(row.estimated_cost_usd) &&
      row.estimated_cost_usd >= 0
        ? row.estimated_cost_usd
        : undefined;
    const stepCount = Math.max(0, row.step_count ?? 0);
    const maxSteps =
      typeof row.max_steps === 'number' && Number.isFinite(row.max_steps) && row.max_steps > 0
        ? Math.floor(row.max_steps)
        : undefined;
    const maxSpendUsd =
      typeof row.max_spend_usd === 'number' &&
      Number.isFinite(row.max_spend_usd) &&
      row.max_spend_usd > 0
        ? row.max_spend_usd
        : undefined;
    const budget: ManagedSessionBudget | undefined =
      maxSteps !== undefined || maxSpendUsd !== undefined
        ? {
            ...(maxSteps !== undefined ? { maxSteps } : {}),
            ...(maxSpendUsd !== undefined ? { maxSpendUsd } : {}),
          }
        : undefined;

    const sessionKind: ManagedSessionKind =
      row.session_kind === 'main' ? 'main' : 'task';
    const desktopSlot =
      typeof row.desktop_slot === 'number' && Number.isFinite(row.desktop_slot)
        ? Math.floor(row.desktop_slot)
        : null;
    const desktopClosedAt =
      typeof row.desktop_closed_at === 'number' &&
      Number.isFinite(row.desktop_closed_at) &&
      row.desktop_closed_at > 0
        ? row.desktop_closed_at
        : null;

    const summary: ManagedSessionSummary = {
      id: row.id,
      agentId: row.agent_id,
      title: this.scrubString(row.title),
      status: (VALID_SESSION_STATUSES.has(row.status)
        ? row.status
        : 'idle') as ManagedSessionStatus,
      provider: (isValidManagedProviderId(row.provider)
        ? row.provider
        : 'anthropic') as ManagedProviderId,
      model: row.model,
      sessionKind,
      desktopSlot,
      ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
      ...(desktopClosedAt !== null ? { desktopClosedAt } : {}),
      ...(row.last_message_preview
        ? { lastMessagePreview: this.scrubString(row.last_message_preview) }
        : {}),
      ...(pendingQuestion !== undefined ? { pendingQuestion } : {}),
      ...(usage ? { usage } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      ...(stepCount > 0 ? { stepCount } : {}),
      ...(budget ? { budget } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return summary;
  }

  private isSidecarRow(row: Pick<MessageRow, 'is_sidecar' | 'mode' | 'stop_reason'>): boolean {
    return row.is_sidecar === 1 || row.mode === 'ask' || row.stop_reason === 'sidecar';
  }

  private hydrateMessageRow(
    row: MessageRow,
    branchMeta?: {
      parentMessageId: string | null;
      siblingIndex: number;
      siblingCount: number;
      siblingIds: string[];
    },
  ): ManagedMessage {
    let toolTraces: ManagedToolTrace[] | undefined;
    if (row.tool_traces_json) {
      try {
        const parsed = JSON.parse(row.tool_traces_json);
        if (Array.isArray(parsed)) {
          toolTraces = this.scrubStructured(parsed as ManagedToolTrace[]);
        }
      } catch {
        toolTraces = undefined;
      }
    }

    let usage: ManagedTurnUsage | undefined;
    if (row.usage_json) {
      try {
        usage = normalizeTurnUsage(JSON.parse(row.usage_json) as ManagedTurnUsage);
      } catch {
        usage = undefined;
      }
    }
    const estimatedCostUsd =
      typeof row.estimated_cost_usd === 'number' &&
      Number.isFinite(row.estimated_cost_usd) &&
      row.estimated_cost_usd >= 0
        ? row.estimated_cost_usd
        : undefined;

    const isSidecar = this.isSidecarRow(row);
    const msg: ManagedMessage = {
      id: row.id,
      sessionId: row.session_id,
      role:
        row.role === 'user' || row.role === 'assistant' || row.role === 'system'
          ? row.role
          : 'assistant',
      text: this.scrubString(row.text),
      ...(row.thought ? { thought: this.scrubString(row.thought) } : {}),
      ...(row.mode === 'prompt' ||
      row.mode === 'steer' ||
      row.mode === 'followup' ||
      row.mode === 'ask'
        ? { mode: row.mode }
        : {}),
      ...(isSidecar ? { sidecar: true } : {}),
      ...(row.query_id ? { queryId: row.query_id } : {}),
      ...(row.linked_session_id ? { linkedSessionId: row.linked_session_id } : {}),
      ...(row.channel === 'voice' || row.channel === 'text' ? { channel: row.channel } : {}),
      ...(typeof row.image_count === 'number' && Number.isFinite(row.image_count) && row.image_count > 0
        ? { imageCount: Math.floor(row.image_count) }
        : {}),
      ...(toolTraces ? { toolTraces } : {}),
      ...(usage ? { usage } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      createdAt: row.created_at,
      ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
      ...(!isSidecar && branchMeta
        ? {
            parentMessageId: branchMeta.parentMessageId,
            siblingIndex: branchMeta.siblingIndex,
            siblingCount: branchMeta.siblingCount,
            siblingIds: branchMeta.siblingIds,
          }
        : !isSidecar
          ? { parentMessageId: row.parent_message_id ?? null }
          : {}),
    };
    return msg;
  }

  private loadSessionTreeState(sessionId: string): {
    activeLeafMessageId: string | null;
    allRows: MessageRow[];
    spineRows: MessageRow[];
    sidecarRows: MessageRow[];
    isLegacyFlat: boolean;
    byId: Map<string, MessageRow>;
    effectiveParentById: Map<string, string | null>;
    childrenByParent: Map<string | null, MessageRow[]>;
    activeSpineRows: MessageRow[];
  } {
    const sessRow = this.db
      .prepare('SELECT active_leaf_message_id FROM managed_sessions WHERE id = ?')
      .get(sessionId) as { active_leaf_message_id?: string | null } | undefined;
    const activeLeafMessageId = sessRow?.active_leaf_message_id ?? null;

    const allRows = this.db
      .prepare(
        `SELECT ${MESSAGE_SELECT_COLUMNS}
         FROM managed_messages
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as unknown as MessageRow[];

    const spineRows: MessageRow[] = [];
    const sidecarRows: MessageRow[] = [];
    for (const row of allRows) {
      if (this.isSidecarRow(row)) {
        sidecarRows.push(row);
      } else {
        spineRows.push(row);
      }
    }

    const isLegacyFlat =
      activeLeafMessageId === null &&
      spineRows.length > 0 &&
      spineRows.every((r) => r.parent_message_id === null && r.active_child_id === null);

    const byId = new Map<string, MessageRow>();
    const effectiveParentById = new Map<string, string | null>();
    const childrenByParent = new Map<string | null, MessageRow[]>();

    for (let i = 0; i < spineRows.length; i += 1) {
      const row = spineRows[i]!;
      byId.set(row.id, row);
      const effectiveParent = isLegacyFlat
        ? i === 0
          ? null
          : spineRows[i - 1]!.id
        : (row.parent_message_id ?? null);
      effectiveParentById.set(row.id, effectiveParent);
      const siblings = childrenByParent.get(effectiveParent);
      if (siblings) {
        siblings.push(row);
      } else {
        childrenByParent.set(effectiveParent, [row]);
      }
    }

    let activeSpineRows: MessageRow[];
    if (spineRows.length === 0) {
      activeSpineRows = [];
    } else if (isLegacyFlat) {
      activeSpineRows = spineRows;
    } else {
      const leafRow =
        (activeLeafMessageId ? byId.get(activeLeafMessageId) : undefined) ??
        spineRows[spineRows.length - 1]!;
      const reversed: MessageRow[] = [];
      const visited = new Set<string>();
      let cursor: MessageRow | undefined = leafRow;
      while (cursor && !visited.has(cursor.id)) {
        visited.add(cursor.id);
        reversed.push(cursor);
        const parentId: string | null = effectiveParentById.get(cursor.id) ?? null;
        cursor = parentId ? byId.get(parentId) : undefined;
      }
      reversed.reverse();
      activeSpineRows = reversed;
    }

    return {
      activeLeafMessageId,
      allRows,
      spineRows,
      sidecarRows,
      isLegacyFlat,
      byId,
      effectiveParentById,
      childrenByParent,
      activeSpineRows,
    };
  }

  private hydrateSpineRowWithTree(
    row: MessageRow,
    tree: ReturnType<ManagedSessionStore['loadSessionTreeState']>,
  ): ManagedMessage {
    const parentId = tree.effectiveParentById.get(row.id) ?? null;
    const siblings = tree.childrenByParent.get(parentId) ?? [row];
    const siblingIds = siblings.map((s) => s.id);
    const siblingIndex = Math.max(0, siblingIds.indexOf(row.id));
    return this.hydrateMessageRow(row, {
      parentMessageId: parentId,
      siblingIndex,
      siblingCount: siblingIds.length,
      siblingIds,
    });
  }

  ensureSessionTreeInitialized(sessionId: string): void {
    const tree = this.loadSessionTreeState(sessionId);
    if (!tree.isLegacyFlat || tree.spineRows.length === 0) return;

    this.runInSavepoint(() => {
      const setParentStmt = this.db.prepare(
        'UPDATE managed_messages SET parent_message_id = ? WHERE id = ? AND session_id = ?',
      );
      const setActiveChildStmt = this.db.prepare(
        'UPDATE managed_messages SET active_child_id = ? WHERE id = ? AND session_id = ?',
      );
      for (let i = 0; i < tree.spineRows.length; i += 1) {
        const cur = tree.spineRows[i]!;
        if (i > 0) {
          setParentStmt.run(tree.spineRows[i - 1]!.id, cur.id, sessionId);
        }
        if (i < tree.spineRows.length - 1) {
          setActiveChildStmt.run(tree.spineRows[i + 1]!.id, cur.id, sessionId);
        }
      }
      const leafId = tree.spineRows[tree.spineRows.length - 1]!.id;
      this.db
        .prepare('UPDATE managed_sessions SET active_leaf_message_id = ? WHERE id = ?')
        .run(leafId, sessionId);
    });
  }

  allocateDesktopSlot(): number {
    const rows = this.db
      .prepare(
        `SELECT desktop_slot
         FROM managed_sessions
         WHERE session_kind = 'task'
           AND desktop_closed_at IS NULL
           AND desktop_slot IS NOT NULL
           AND desktop_slot > 0`,
      )
      .all() as Array<{ desktop_slot?: number | null }>;
    const used = new Set<number>();
    for (const r of rows) {
      if (typeof r.desktop_slot === 'number' && Number.isFinite(r.desktop_slot)) {
        used.add(Math.floor(r.desktop_slot));
      }
    }
    let slot = 1;
    while (used.has(slot)) {
      slot += 1;
    }
    return slot;
  }

  getOrCreateMainSession(input?: {
    provider?: ManagedProviderId;
    model?: string;
    emitEvent?: boolean;
  }): ManagedSessionSummary {
    const existing = this.db
      .prepare(
        `SELECT ${SESSION_SELECT_COLUMNS}
         FROM managed_sessions
         WHERE session_kind = 'main'
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .get() as SessionRow | undefined;
    if (existing) {
      return this.hydrateSessionRow(existing);
    }
    return this.createSession({
      title: 'Hi0',
      sessionKind: 'main',
      desktopSlot: 0,
      ...(input?.provider ? { provider: input.provider } : {}),
      ...(input?.model ? { model: input.model } : {}),
      emitEvent: input?.emitEvent,
    });
  }

  listOpenTaskDesktops(limit = 20): ManagedSessionSummary[] {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${SESSION_SELECT_COLUMNS}
         FROM managed_sessions
         WHERE session_kind = 'task'
           AND desktop_closed_at IS NULL
           AND desktop_slot IS NOT NULL
           AND desktop_slot > 0
         ORDER BY desktop_slot ASC, created_at ASC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as SessionRow[];
    return rows.map((row) => this.hydrateSessionRow(row));
  }

  closeDesktopSession(sessionId: string): ManagedSessionSummary | null {
    const existing = this.getSession(sessionId);
    if (!existing || existing.sessionKind === 'main') return existing;
    const now = Date.now();
    return this.updateSession(sessionId, {
      desktopSlot: null,
      desktopClosedAt: now,
    });
  }

  reopenDesktopSession(sessionId: string): ManagedSessionSummary | null {
    const existing = this.getSession(sessionId);
    if (!existing || existing.sessionKind === 'main') return existing;
    const slot =
      typeof existing.desktopSlot === 'number' && existing.desktopSlot > 0
        ? existing.desktopSlot
        : this.allocateDesktopSlot();
    return this.updateSession(sessionId, {
      desktopSlot: slot,
      desktopClosedAt: null,
    });
  }

  createSession(input?: {
    id?: string;
    agentId?: string;
    title?: string;
    provider?: ManagedProviderId;
    model?: string;
    status?: ManagedSessionStatus;
    sessionKind?: ManagedSessionKind;
    desktopSlot?: number | null;
    parentSessionId?: string | null;
    budget?: ManagedSessionBudget;
    emitEvent?: boolean;
  }): ManagedSessionSummary {
    const publicCfg = this.getPublicConfig();
    const id = input?.id ?? createDurableSessionId();
    const agentId = input?.agentId ?? DEFAULT_AGENT_BLUEPRINT_ID;
    const provider = input?.provider ?? publicCfg.activeProvider;
    const model =
      input?.model ??
      (provider === publicCfg.activeProvider
        ? publicCfg.model
        : this.getProviderCredentials(provider).model);
    const scrubbedRawTitle = input?.title ? this.scrubString(input.title.trim()) : '';
    const title = scrubbedRawTitle || 'New Session';
    const status = input?.status ?? 'idle';
    const sessionKind: ManagedSessionKind = input?.sessionKind === 'main' ? 'main' : 'task';
    const desktopSlot =
      input?.desktopSlot !== undefined
        ? input.desktopSlot
        : sessionKind === 'main'
          ? 0
          : this.allocateDesktopSlot();
    const parentSessionId =
      typeof input?.parentSessionId === 'string' && input.parentSessionId.trim()
        ? input.parentSessionId.trim()
        : null;
    const maxSteps =
      typeof input?.budget?.maxSteps === 'number' &&
      Number.isFinite(input.budget.maxSteps) &&
      input.budget.maxSteps > 0
        ? Math.floor(input.budget.maxSteps)
        : null;
    const maxSpendUsd =
      typeof input?.budget?.maxSpendUsd === 'number' &&
      Number.isFinite(input.budget.maxSpendUsd) &&
      input.budget.maxSpendUsd > 0
        ? input.budget.maxSpendUsd
        : null;
    const now = Date.now();

    if (!this.getAgent(agentId)) {
      throw new Error(`Unknown agent blueprint "${agentId}"`);
    }

    this.runInSavepoint(() => {
      this.db
        .prepare(
          `INSERT INTO managed_sessions (
            id, agent_id, title, status, provider, model,
            session_kind, desktop_slot, parent_session_id, desktop_closed_at,
            last_message_preview, pending_question_json,
            max_steps, max_spend_usd, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)`,
        )
        .run(
          id,
          agentId,
          title,
          status,
          provider,
          model,
          sessionKind,
          desktopSlot,
          parentSessionId,
          maxSteps,
          maxSpendUsd,
          now,
          now,
        );
      if (sessionKind !== 'main' || !this.getSetting('active_session_id')) {
        this.setSetting('active_session_id', id);
      }
    });

    const created = this.getSession(id)!;
    if (input?.emitEvent !== false) {
      this.appendEvent({
        type: 'session.updated',
        sessionId: created.id,
        session: created,
        timestamp: now,
      });
    }
    return created;
  }

  getSession(sessionId: string): ManagedSessionSummary | null {
    const row = this.stmtGetSession.get(sessionId) as SessionRow | undefined;

    return row ? this.hydrateSessionRow(row) : null;
  }

  getSessionDetail(sessionId: string): ManagedSessionDetail | null {
    const summary = this.getSession(sessionId);
    if (!summary) return null;
    return {
      ...summary,
      messages: this.listMessages(sessionId),
    };
  }

  listSessions(options?: { limit?: number; agentId?: string }): ManagedSessionSummary[] {
    const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
    const rows = options?.agentId
      ? (this.db
          .prepare(
            `SELECT ${SESSION_SELECT_COLUMNS}
             FROM managed_sessions
             WHERE agent_id = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT ?`,
          )
          .all(options.agentId, limit) as unknown as SessionRow[])
      : (this.db
          .prepare(
            `SELECT ${SESSION_SELECT_COLUMNS}
             FROM managed_sessions
             ORDER BY updated_at DESC, created_at DESC
             LIMIT ?`,
          )
          .all(limit) as unknown as SessionRow[]);

    return rows.map((row) => this.hydrateSessionRow(row));
  }

  setActiveSessionId(sessionId: string | null): void {
    this.setSetting('active_session_id', sessionId);
  }

  getActiveSession(): ManagedSessionSummary | null {
    // 1. Any currently active/in-progress session takes priority
    const liveRow = this.db
      .prepare(
        `SELECT ${SESSION_SELECT_COLUMNS}
         FROM managed_sessions
         WHERE status IN ('running', 'waiting_question', 'waiting_human')
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get() as SessionRow | undefined;
    if (liveRow) {
      return this.hydrateSessionRow(liveRow);
    }

    // 2. Explicitly selected active_session_id if it still exists
    const pointer = this.getSetting('active_session_id');
    if (pointer) {
      const pointed = this.getSession(pointer);
      if (pointed) return pointed;
    }

    // 3. Fallback to most recently updated session
    const latest = this.listSessions({ limit: 1 });
    return latest[0] ?? null;
  }

  updateSession(
    sessionId: string,
    patch: {
      title?: string;
      status?: ManagedSessionStatus;
      provider?: ManagedProviderId;
      model?: string;
      desktopSlot?: number | null;
      desktopClosedAt?: number | null;
      lastMessagePreview?: string | null;
      pendingQuestion?: ManagedQuestionRequest | null;
      budget?: ManagedSessionBudget | null;
      emitEvent?: boolean;
    },
  ): ManagedSessionSummary | null {
    const existing = this.db
      .prepare(
        `SELECT ${SESSION_SELECT_COLUMNS}
         FROM managed_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as SessionRow | undefined;

    if (!existing) return null;

    const now = Date.now();
    const nextTitle =
      patch.title !== undefined ? this.scrubString(patch.title.trim()) || existing.title : existing.title;
    const nextStatus = patch.status ?? existing.status;
    const nextProvider = patch.provider ?? existing.provider;
    const nextModel = patch.model !== undefined ? patch.model.trim() || existing.model : existing.model;
    const nextPreview =
      patch.lastMessagePreview === undefined
        ? existing.last_message_preview
        : patch.lastMessagePreview === null
          ? null
          : this.scrubString(summarizePreview(patch.lastMessagePreview)) || null;
    const nextPendingQuestionJson =
      patch.pendingQuestion === undefined
        ? existing.pending_question_json
        : patch.pendingQuestion === null
          ? null
          : JSON.stringify(this.scrubStructured(patch.pendingQuestion));

    let nextMaxSteps = existing.max_steps;
    let nextMaxSpendUsd = existing.max_spend_usd;
    if (patch.budget === null) {
      nextMaxSteps = null;
      nextMaxSpendUsd = null;
    } else if (patch.budget !== undefined) {
      if (patch.budget.maxSteps !== undefined) {
        nextMaxSteps =
          typeof patch.budget.maxSteps === 'number' &&
          Number.isFinite(patch.budget.maxSteps) &&
          patch.budget.maxSteps > 0
            ? Math.floor(patch.budget.maxSteps)
            : null;
      }
      if (patch.budget.maxSpendUsd !== undefined) {
        nextMaxSpendUsd =
          typeof patch.budget.maxSpendUsd === 'number' &&
          Number.isFinite(patch.budget.maxSpendUsd) &&
          patch.budget.maxSpendUsd > 0
            ? patch.budget.maxSpendUsd
            : null;
      }
    }

    const nextDesktopSlot =
      patch.desktopSlot === undefined ? existing.desktop_slot : patch.desktopSlot;
    const nextDesktopClosedAt =
      patch.desktopClosedAt === undefined ? existing.desktop_closed_at : patch.desktopClosedAt;

    this.db
      .prepare(
        `UPDATE managed_sessions
         SET title = ?,
             status = ?,
             provider = ?,
             model = ?,
             desktop_slot = ?,
             desktop_closed_at = ?,
             last_message_preview = ?,
             pending_question_json = ?,
             max_steps = ?,
             max_spend_usd = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextStatus,
        nextProvider,
        nextModel,
        nextDesktopSlot,
        nextDesktopClosedAt,
        nextPreview,
        nextPendingQuestionJson,
        nextMaxSteps,
        nextMaxSpendUsd,
        now,
        sessionId,
      );

    const updated = this.getSession(sessionId)!;
    if (patch.emitEvent !== false) {
      this.appendEvent({
        type: 'session.updated',
        sessionId,
        session: updated,
        timestamp: now,
      });
    }
    return updated;
  }

  recordSessionUsage(
    sessionId: string,
    delta: {
      usage?: ManagedTurnUsage | null;
      estimatedCostUsd?: number | null;
      stepsDelta?: number;
      emitEvent?: boolean;
    },
  ): ManagedSessionSummary | null {
    const existing = this.db
      .prepare(
        `SELECT ${SESSION_SELECT_COLUMNS}
         FROM managed_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as SessionRow | undefined;
    if (!existing) return null;

    const normalized = normalizeTurnUsage(delta.usage);
    const stepsDelta =
      typeof delta.stepsDelta === 'number' && Number.isFinite(delta.stepsDelta) && delta.stepsDelta > 0
        ? Math.floor(delta.stepsDelta)
        : 0;
    const costDelta =
      typeof delta.estimatedCostUsd === 'number' &&
      Number.isFinite(delta.estimatedCostUsd) &&
      delta.estimatedCostUsd >= 0
        ? delta.estimatedCostUsd
        : null;

    if (!normalized && stepsDelta === 0 && costDelta === null) {
      return this.hydrateSessionRow(existing);
    }

    const nextInput = Math.max(0, existing.input_tokens ?? 0) + (normalized?.inputTokens ?? 0);
    const nextOutput = Math.max(0, existing.output_tokens ?? 0) + (normalized?.outputTokens ?? 0);
    const nextCacheRead =
      Math.max(0, existing.cache_read_tokens ?? 0) + (normalized?.cacheReadTokens ?? 0);
    const nextCacheWrite =
      Math.max(0, existing.cache_write_tokens ?? 0) + (normalized?.cacheWriteTokens ?? 0);
    const nextReasoning =
      Math.max(0, existing.reasoning_tokens ?? 0) + (normalized?.reasoningTokens ?? 0);
    const nextSteps = Math.max(0, existing.step_count ?? 0) + stepsDelta;
    const nextCost =
      costDelta !== null
        ? Math.round(((existing.estimated_cost_usd ?? 0) + costDelta) * 1_000_000) / 1_000_000
        : existing.estimated_cost_usd;
    const turnPromptTokens = normalized
      ? (normalized.inputTokens ?? 0) +
        (normalized.cacheReadTokens ?? 0) +
        (normalized.cacheWriteTokens ?? 0)
      : 0;
    const now = Date.now();

    if (turnPromptTokens > 0) {
      this.db
        .prepare(
          `UPDATE managed_sessions
           SET input_tokens = ?,
               output_tokens = ?,
               cache_read_tokens = ?,
               cache_write_tokens = ?,
               reasoning_tokens = ?,
               estimated_cost_usd = ?,
               step_count = ?,
               last_turn_prompt_tokens = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextInput,
          nextOutput,
          nextCacheRead,
          nextCacheWrite,
          nextReasoning,
          nextCost,
          nextSteps,
          turnPromptTokens,
          now,
          sessionId,
        );
    } else {
      this.db
        .prepare(
          `UPDATE managed_sessions
           SET input_tokens = ?,
               output_tokens = ?,
               cache_read_tokens = ?,
               cache_write_tokens = ?,
               reasoning_tokens = ?,
               estimated_cost_usd = ?,
               step_count = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextInput,
          nextOutput,
          nextCacheRead,
          nextCacheWrite,
          nextReasoning,
          nextCost,
          nextSteps,
          now,
          sessionId,
        );
    }

    const updated = this.getSession(sessionId)!;
    if (delta.emitEvent === true) {
      this.appendEvent({
        type: 'session.updated',
        sessionId,
        session: updated,
        timestamp: now,
      });
    }
    return updated;
  }

  updateSessionBudget(
    sessionId: string,
    budget: ManagedSessionBudget | null,
    emitEvent = true,
  ): ManagedSessionSummary | null {
    return this.updateSession(sessionId, { budget, emitEvent });
  }

  renameSession(sessionId: string, title: string): ManagedSessionSummary | null {
    const normalized = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
    const cleaned = this.scrubString(normalized).trim().slice(0, 120);
    if (!cleaned) {
      const err = new Error('Session title must not be empty.') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    if (!this.getSession(sessionId)) {
      return null;
    }
    return this.updateSession(sessionId, {
      title: cleaned,
      emitEvent: true,
    });
  }

  deleteSession(sessionId: string): boolean {
    this.discardPendingDeltas(sessionId);
    const pendingDeletedTaskIds: string[] = [];
    const cancelledSchedules: ManagedTaskSchedule[] = [];
    const now = Date.now();
    const deleted = this.runInSavepoint(() => {
      const pendingRows = this.db
        .prepare(
          `SELECT id FROM managed_task_queue
           WHERE session_id = ? AND status IN ('queued', 'paused')`,
        )
        .all(sessionId) as Array<{ id: string }>;
      for (const row of pendingRows) {
        pendingDeletedTaskIds.push(row.id);
      }
      if (pendingDeletedTaskIds.length > 0) {
        this.db
          .prepare(
            `DELETE FROM managed_task_queue
             WHERE session_id = ? AND status IN ('queued', 'paused')`,
          )
          .run(sessionId);
      }
      this.db
        .prepare(
          `UPDATE managed_task_queue
           SET status = 'cancelled',
               completed_at = COALESCE(completed_at, ?),
               updated_at = ?
           WHERE session_id = ? AND status = 'running'`,
        )
        .run(now, now, sessionId);
      const activeSchedRows = this.db
        .prepare(
          `SELECT id FROM managed_task_schedules
           WHERE session_id = ? AND status IN ('active', 'paused')`,
        )
        .all(sessionId) as Array<{ id: string }>;
      if (activeSchedRows.length > 0) {
        this.db
          .prepare(
            `UPDATE managed_task_schedules
             SET status = 'cancelled',
                 next_run_at = NULL,
                 session_id = NULL,
                 updated_at = ?
             WHERE session_id = ? AND status IN ('active', 'paused')`,
          )
          .run(now, sessionId);
        for (const sRow of activeSchedRows) {
          const s = this.getSchedule(sRow.id);
          if (s) cancelledSchedules.push(s);
        }
      }
      this.db.prepare('DELETE FROM managed_events WHERE session_id = ?').run(sessionId);
      if (this.fts5Enabled) {
        this.db
          .prepare(
            'DELETE FROM managed_messages_fts WHERE rowid IN (SELECT seq FROM managed_messages WHERE session_id = ?)',
          )
          .run(sessionId);
      }
      const res = this.db.prepare('DELETE FROM managed_sessions WHERE id = ?').run(sessionId);
      if (this.getSetting('active_session_id') === sessionId) {
        this.setSetting('active_session_id', null);
      }
      return res.changes > 0;
    });
    if (deleted) {
      for (const tid of pendingDeletedTaskIds) {
        this.appendEvent({
          type: 'queue.updated',
          sessionId: '__queue__',
          deletedTaskId: tid,
          timestamp: now,
        });
      }
      for (const sched of cancelledSchedules) {
        this.appendEvent({
          type: 'schedule.updated',
          sessionId: '__schedule__',
          schedule: sched,
          timestamp: now,
        });
      }
    }
    deleteSessionScreenshotsDir(this.screenshotsDir, sessionId);
    return deleted;
  }

  recoverInterruptedSessions(): number {
    const now = Date.now();
    const res = this.db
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
    this.db
      .prepare(
        `UPDATE managed_task_queue
         SET status = 'failed',
             error = COALESCE(error, 'Interrupted by hub restart'),
             completed_at = COALESCE(completed_at, ?),
             updated_at = ?
         WHERE status = 'running'`,
      )
      .run(now, now);
    return Number(res.changes);
  }

  appendMessage(input: {
    id?: string;
    sessionId: string;
    role: 'user' | 'assistant' | 'system';
    text: string;
    thought?: string;
    mode?: 'prompt' | 'steer' | 'followup' | 'ask';
    sidecar?: boolean;
    queryId?: string;
    linkedSessionId?: string;
    channel?: 'voice' | 'text';
    imageCount?: number;
    toolTraces?: ManagedToolTrace[];
    usage?: ManagedTurnUsage;
    estimatedCostUsd?: number | null;
    stopReason?: string;
    parentMessageId?: string | null;
    createdAt?: number;
    updateSessionPreview?: boolean;
  }): ManagedMessage {
    const id = input.id ?? `mmsg_${randomUUID().replaceAll('-', '')}`;
    const now = input.createdAt ?? Date.now();
    const safeText = this.scrubString(input.text);
    const safeThought = input.thought !== undefined ? this.scrubString(input.thought) : null;
    const isSidecar = input.sidecar === true || input.mode === 'ask';
    const queryId = typeof input.queryId === 'string' && input.queryId.trim() ? input.queryId.trim() : null;
    const linkedSessionId =
      typeof input.linkedSessionId === 'string' && input.linkedSessionId.trim()
        ? input.linkedSessionId.trim()
        : null;
    const channel = input.channel === 'voice' || input.channel === 'text' ? input.channel : null;
    const imageCount =
      typeof input.imageCount === 'number' && Number.isFinite(input.imageCount) && input.imageCount > 0
        ? Math.floor(input.imageCount)
        : null;
    const toolTracesJson = input.toolTraces
      ? JSON.stringify(this.scrubStructured(input.toolTraces))
      : null;
    const imageStepCount = countImageStepsFromTraces(input.toolTraces);
    const normalizedUsage = normalizeTurnUsage(input.usage);
    const usageJson = normalizedUsage ? JSON.stringify(normalizedUsage) : null;
    const estimatedCostUsd =
      typeof input.estimatedCostUsd === 'number' &&
      Number.isFinite(input.estimatedCostUsd) &&
      input.estimatedCostUsd >= 0
        ? input.estimatedCostUsd
        : null;

    this.runInSavepoint(() => {
      const session = this.db
        .prepare(
          'SELECT id, title, active_leaf_message_id, compacted_through_seq FROM managed_sessions WHERE id = ?',
        )
        .get(input.sessionId) as
        | {
            id: string;
            title: string;
            active_leaf_message_id: string | null;
            compacted_through_seq: number | null;
          }
        | undefined;

      if (!session) {
        throw new Error(`Managed session "${input.sessionId}" not found`);
      }

      let resolvedParentId: string | null = null;
      if (!isSidecar) {
        this.ensureSessionTreeInitialized(input.sessionId);
        if (input.parentMessageId !== undefined) {
          resolvedParentId = input.parentMessageId;
        } else {
          const refreshed = this.db
            .prepare('SELECT active_leaf_message_id FROM managed_sessions WHERE id = ?')
            .get(input.sessionId) as { active_leaf_message_id: string | null } | undefined;
          resolvedParentId = refreshed?.active_leaf_message_id ?? null;
        }
      }

      const insertRes = this.db
        .prepare(
          `INSERT INTO managed_messages (
            id, session_id, role, text, thought, mode, is_sidecar, query_id, linked_session_id, channel, image_count, tool_traces_json,
            image_step_count, usage_json, estimated_cost_usd, stop_reason, parent_message_id, active_child_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          id,
          input.sessionId,
          input.role,
          safeText,
          safeThought,
          input.mode ?? null,
          isSidecar ? 1 : 0,
          queryId,
          linkedSessionId,
          channel,
          imageCount,
          toolTracesJson,
          imageStepCount,
          usageJson,
          estimatedCostUsd,
          input.stopReason ?? null,
          resolvedParentId,
          now,
        );

      if (!isSidecar) {
        if (resolvedParentId !== null) {
          this.db
            .prepare(
              'UPDATE managed_messages SET active_child_id = ? WHERE id = ? AND session_id = ?',
            )
            .run(id, resolvedParentId, input.sessionId);
          // Ensure ancestor active_child_id pointers also point down to this branch
          const setActiveChild = this.db.prepare(
            'UPDATE managed_messages SET active_child_id = ? WHERE id = ? AND session_id = ?',
          );
          const getParent = this.db.prepare(
            'SELECT parent_message_id FROM managed_messages WHERE id = ? AND session_id = ?',
          );
          let childId = resolvedParentId;
          const visited = new Set<string>([id, resolvedParentId]);
          while (true) {
            const pRow = getParent.get(childId, input.sessionId) as
              | { parent_message_id?: string | null }
              | undefined;
            const ancestorId = pRow?.parent_message_id ?? null;
            if (!ancestorId || visited.has(ancestorId)) break;
            visited.add(ancestorId);
            setActiveChild.run(childId, ancestorId, input.sessionId);
            childId = ancestorId;
          }
        }
        this.db
          .prepare('UPDATE managed_sessions SET active_leaf_message_id = ? WHERE id = ?')
          .run(id, input.sessionId);
      }

      const msgSeq = Number(insertRes.lastInsertRowid);
      const compactedThroughSeq = Math.max(0, Number(session.compacted_through_seq ?? 0));
      const inActiveEpoch = msgSeq > compactedThroughSeq;
      const turnDelta = inActiveEpoch && !isSidecar && input.role === 'user' ? 1 : 0;
      const imageStepDelta = inActiveEpoch && !isSidecar ? imageStepCount : 0;
      const epochMsgAt = inActiveEpoch ? now : 0;

      if (!isSidecar && this.fts5Enabled) {
        const indexed = tokenizeForCjkFts(safeText);
        if (indexed) {
          this.db
            .prepare(
              `INSERT INTO managed_messages_fts (rowid, indexed_text, message_seq, session_id, role, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(msgSeq, indexed, msgSeq, input.sessionId, input.role, now);
        }
      }

      if (input.updateSessionPreview !== false) {
        const preview = summarizePreview(safeText);
        const shouldAutoTitle =
          !isSidecar &&
          input.role === 'user' &&
          safeText.trim().length > 0 &&
          (!session.title || session.title === 'New Session');
        const nextTitle = shouldAutoTitle
          ? this.scrubString(deriveSessionTitle(safeText))
          : session.title;

        this.db
          .prepare(
            `UPDATE managed_sessions
             SET title = ?,
                 last_message_preview = COALESCE(?, last_message_preview),
                 updated_at = ?,
                 epoch_turn_count = COALESCE(epoch_turn_count, 0) + ?,
                 epoch_image_step_count = COALESCE(epoch_image_step_count, 0) + ?,
                 epoch_last_msg_at = MAX(COALESCE(epoch_last_msg_at, 0), ?)
             WHERE id = ?`,
          )
          .run(nextTitle, preview || null, now, turnDelta, imageStepDelta, epochMsgAt, input.sessionId);
      } else if (inActiveEpoch) {
        this.db
          .prepare(
            `UPDATE managed_sessions
             SET epoch_turn_count = COALESCE(epoch_turn_count, 0) + ?,
                 epoch_image_step_count = COALESCE(epoch_image_step_count, 0) + ?,
                 epoch_last_msg_at = MAX(COALESCE(epoch_last_msg_at, 0), ?)
             WHERE id = ?`,
          )
          .run(turnDelta, imageStepDelta, epochMsgAt, input.sessionId);
      }
    });

    if (isSidecar) {
      const row = this.db
        .prepare(
          `SELECT ${MESSAGE_SELECT_COLUMNS}
           FROM managed_messages
           WHERE id = ?`,
        )
        .get(id) as unknown as MessageRow;
      return this.hydrateMessageRow(row);
    }

    const tree = this.loadSessionTreeState(input.sessionId);
    const insertedRow = tree.byId.get(id);
    if (insertedRow) {
      return this.hydrateSpineRowWithTree(insertedRow, tree);
    }
    const fallbackRow = this.db
      .prepare(
        `SELECT ${MESSAGE_SELECT_COLUMNS}
         FROM managed_messages
         WHERE id = ?`,
      )
      .get(id) as unknown as MessageRow;
    return this.hydrateMessageRow(fallbackRow);
  }

  appendMessages(
    inputs: ReadonlyArray<Parameters<ManagedSessionStore['appendMessage']>[0]>,
  ): ManagedMessage[] {
    if (inputs.length === 0) return [];
    return this.runInSavepoint(() => inputs.map((input) => this.appendMessage(input)));
  }

  getMessage(sessionId: string, messageId: string): ManagedMessage | null {
    const tree = this.loadSessionTreeState(sessionId);
    const spineRow = tree.byId.get(messageId);
    if (spineRow) {
      return this.hydrateSpineRowWithTree(spineRow, tree);
    }
    const sidecarRow = tree.sidecarRows.find((r) => r.id === messageId);
    return sidecarRow ? this.hydrateMessageRow(sidecarRow) : null;
  }

  private listActiveMessages(sessionId: string, limit?: number): ManagedMessage[] {
    const tree = this.loadSessionTreeState(sessionId);
    if (tree.allRows.length === 0) return [];

    const activeEntries: Array<{ seq: number; row: MessageRow; isSidecar: boolean }> = [];
    for (const row of tree.activeSpineRows) {
      activeEntries.push({ seq: Number(row.seq), row, isSidecar: false });
    }
    for (const row of tree.sidecarRows) {
      activeEntries.push({ seq: Number(row.seq), row, isSidecar: true });
    }
    activeEntries.sort((a, b) => a.seq - b.seq);
    const sliced =
      typeof limit === 'number' && activeEntries.length > limit
        ? activeEntries.slice(-limit)
        : activeEntries;
    return sliced.map((entry) =>
      entry.isSidecar
        ? this.hydrateMessageRow(entry.row)
        : this.hydrateSpineRowWithTree(entry.row, tree),
    );
  }

  listMessages(sessionId: string): ManagedMessage[] {
    return this.listActiveMessages(sessionId);
  }

  listRecentMessages(sessionId: string, limit: number): ManagedMessage[] {
    const safeLimit = Math.floor(limit);
    if (!Number.isFinite(safeLimit) || safeLimit <= 0) {
      return [];
    }
    return this.listActiveMessages(sessionId, safeLimit);
  }

  listActiveBranchMessagesWithSeq(
    sessionId: string,
    afterSeq = 0,
    limit = 200,
  ): ManagedSequencedMessage[] {
    const safeAfter = Math.max(0, Math.floor(afterSeq));
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const tree = this.loadSessionTreeState(sessionId);
    const filtered = tree.activeSpineRows
      .filter((row) => Number(row.seq) > safeAfter)
      .slice(0, safeLimit);
    return filtered.map((row) => ({
      seq: Number(row.seq),
      message: this.hydrateSpineRowWithTree(row, tree),
    }));
  }

  getAncestorChainWithSeq(
    sessionId: string,
    upToMessageId: string | null,
  ): ManagedSequencedMessage[] {
    if (!upToMessageId) return [];
    const tree = this.loadSessionTreeState(sessionId);
    const target = tree.byId.get(upToMessageId);
    if (!target) return [];

    const reversed: MessageRow[] = [];
    const visited = new Set<string>();
    let cursor: MessageRow | undefined = target;
    while (cursor && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      reversed.push(cursor);
      const parentId: string | null = tree.effectiveParentById.get(cursor.id) ?? null;
      cursor = parentId ? tree.byId.get(parentId) : undefined;
    }
    reversed.reverse();
    return reversed.map((row) => ({
      seq: Number(row.seq),
      message: this.hydrateSpineRowWithTree(row, tree),
    }));
  }

  switchActiveBranch(
    sessionId: string,
    targetMessageId: string,
  ): {
    detail: ManagedSessionDetail;
    activeLeafMessageId: string;
    ancestors: ManagedSequencedMessage[];
  } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    let leafId = targetMessageId;
    const found = this.runInSavepoint(() => {
      this.ensureSessionTreeInitialized(sessionId);
      const tree = this.loadSessionTreeState(sessionId);
      const target = tree.byId.get(targetMessageId);
      if (!target) return false;

      const setActiveChild = this.db.prepare(
        'UPDATE managed_messages SET active_child_id = ? WHERE id = ? AND session_id = ?',
      );

      // Walk UP from target to root and update parent.active_child_id along the path
      let child = target;
      const visitedUp = new Set<string>([target.id]);
      while (true) {
        const parentId = tree.effectiveParentById.get(child.id) ?? null;
        if (!parentId || visitedUp.has(parentId)) break;
        const parent = tree.byId.get(parentId);
        if (!parent) break;
        visitedUp.add(parentId);
        setActiveChild.run(child.id, parent.id, sessionId);
        child = parent;
      }

      // Walk DOWN from target following active_child_id (falling back to latest child by seq) to reach leaf
      let cursor = target;
      const visitedDown = new Set<string>([target.id]);
      while (true) {
        const children = tree.childrenByParent.get(cursor.id);
        if (!children || children.length === 0) break;
        const preferred =
          (cursor.active_child_id
            ? children.find((c) => c.id === cursor.active_child_id)
            : undefined) ?? children[children.length - 1]!;
        if (visitedDown.has(preferred.id)) break;
        visitedDown.add(preferred.id);
        if (cursor.active_child_id !== preferred.id) {
          setActiveChild.run(preferred.id, cursor.id, sessionId);
        }
        cursor = preferred;
      }
      leafId = cursor.id;

      const now = Date.now();
      const preview = summarizePreview(cursor.text);
      this.db
        .prepare(
          `UPDATE managed_sessions
           SET active_leaf_message_id = ?,
               last_message_preview = COALESCE(?, last_message_preview),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(leafId, preview || null, now, sessionId);

      return true;
    });

    if (!found) return null;
    const detail = this.getSessionDetail(sessionId);
    if (!detail) return null;
    const ancestors = this.getAncestorChainWithSeq(sessionId, leafId);
    return {
      detail,
      activeLeafMessageId: leafId,
      ancestors,
    };
  }

  setActiveLeafForRegenerate(
    sessionId: string,
    parentUserMessageId: string,
  ): {
    detail: ManagedSessionDetail;
    ancestorsBeforeParent: ManagedSequencedMessage[];
  } | null {
    const session = this.getSession(sessionId);
    if (!session) return null;

    let parentOfUser: string | null = null;
    const ok = this.runInSavepoint(() => {
      this.ensureSessionTreeInitialized(sessionId);
      const tree = this.loadSessionTreeState(sessionId);
      const userRow = tree.byId.get(parentUserMessageId);
      if (!userRow || userRow.role !== 'user') return false;
      parentOfUser = tree.effectiveParentById.get(userRow.id) ?? null;

      const setActiveChild = this.db.prepare(
        'UPDATE managed_messages SET active_child_id = ? WHERE id = ? AND session_id = ?',
      );
      let child = userRow;
      const visitedUp = new Set<string>([userRow.id]);
      while (true) {
        const parentId = tree.effectiveParentById.get(child.id) ?? null;
        if (!parentId || visitedUp.has(parentId)) break;
        const parent = tree.byId.get(parentId);
        if (!parent) break;
        visitedUp.add(parentId);
        setActiveChild.run(child.id, parent.id, sessionId);
        child = parent;
      }

      const now = Date.now();
      this.db
        .prepare(
          `UPDATE managed_sessions
           SET active_leaf_message_id = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(userRow.id, now, sessionId);
      return true;
    });

    if (!ok) return null;
    const detail = this.getSessionDetail(sessionId);
    if (!detail) return null;
    const ancestorsBeforeParent = this.getAncestorChainWithSeq(sessionId, parentOfUser);
    return { detail, ancestorsBeforeParent };
  }

  listMessagesWithSeqAfter(
    sessionId: string,
    afterSeq = 0,
    limit = 200,
  ): ManagedSequencedMessage[] {
    const safeAfter = Math.max(0, Math.floor(afterSeq));
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const tree = this.loadSessionTreeState(sessionId);
    const combined: Array<{ seq: number; row: MessageRow; isSidecar: boolean }> = [];
    for (const row of tree.activeSpineRows) {
      const seq = Number(row.seq);
      if (seq > safeAfter) combined.push({ seq, row, isSidecar: false });
    }
    for (const row of tree.sidecarRows) {
      const seq = Number(row.seq);
      if (seq > safeAfter) combined.push({ seq, row, isSidecar: true });
    }
    combined.sort((a, b) => a.seq - b.seq);
    return combined.slice(0, safeLimit).map(({ seq, row, isSidecar }) => ({
      seq,
      message: isSidecar ? this.hydrateMessageRow(row) : this.hydrateSpineRowWithTree(row, tree),
    }));
  }

  getFxSessionMetadata(sessionId: string): ManagedSessionFxMetadata | null {
    const row = this.stmtGetFxSessionMetadata.get(sessionId) as
      | {
          id: string;
          fx_session_id: string | null;
          compaction_summary: string | null;
          compaction_count: number | null;
          compacted_through_seq: number | null;
          fx_epoch_started_at: number | null;
          last_turn_prompt_tokens: number | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;

    return {
      sessionId: row.id,
      fxSessionId: row.fx_session_id?.trim() || row.id,
      compactionSummary: row.compaction_summary?.trim() || null,
      compactionCount: Math.max(0, Number(row.compaction_count ?? 0)),
      compactedThroughSeq: Math.max(0, Number(row.compacted_through_seq ?? 0)),
      fxEpochStartedAt: Number(row.fx_epoch_started_at ?? row.created_at),
      lastTurnPromptTokens: Math.max(0, Number(row.last_turn_prompt_tokens ?? 0)),
      updatedAt: Number(row.updated_at),
    };
  }

  getFxSessionContext(sessionId: string): ManagedSessionFxContext | null {
    const row = this.stmtGetFxSessionContext.get(sessionId) as
      | {
          id: string;
          fx_session_id: string | null;
          compaction_summary: string | null;
          compaction_count: number | null;
          compacted_through_seq: number | null;
          fx_epoch_started_at: number | null;
          last_turn_prompt_tokens: number | null;
          epoch_turn_count: number | null;
          epoch_image_step_count: number | null;
          epoch_last_msg_at: number | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;

    const compactedThroughSeq = Math.max(0, Number(row.compacted_through_seq ?? 0));
    const epochLastMsgAt = Math.max(0, Number(row.epoch_last_msg_at ?? 0));

    return {
      sessionId: row.id,
      fxSessionId: row.fx_session_id?.trim() || row.id,
      compactionSummary: row.compaction_summary?.trim() || null,
      compactionCount: Math.max(0, Number(row.compaction_count ?? 0)),
      compactedThroughSeq,
      fxEpochStartedAt: Number(row.fx_epoch_started_at ?? row.created_at),
      lastTurnPromptTokens: Math.max(0, Number(row.last_turn_prompt_tokens ?? 0)),
      lastActivityAt: Math.max(Number(row.updated_at), epochLastMsgAt),
      epochTurnCount: Math.max(0, Number(row.epoch_turn_count ?? 0)),
      epochImageStepCount: Math.max(0, Number(row.epoch_image_step_count ?? 0)),
    };
  }

  getPriorEpochMessageStats(
    sessionId: string,
    afterSeq = 0,
    excludeMessageId?: string | null,
  ): {
    hasPriorMessages: boolean;
    lastPriorCreatedAt: number | null;
    excludedIsUserMessage: boolean;
  } {
    const safeAfter = Math.max(0, Math.floor(afterSeq));
    const cleanExcludeId =
      typeof excludeMessageId === 'string' && excludeMessageId.length > 0 ? excludeMessageId : null;

    const lastPriorRow = this.db
      .prepare(
        `SELECT created_at
         FROM managed_messages
         WHERE session_id = ?
           AND seq > ?
           AND COALESCE(is_sidecar, 0) = 0
           AND (? IS NULL OR id != ?)
         ORDER BY seq DESC
         LIMIT 1`,
      )
      .get(sessionId, safeAfter, cleanExcludeId, cleanExcludeId) as
      | { created_at: number }
      | undefined;

    if (!lastPriorRow) {
      return {
        hasPriorMessages: false,
        lastPriorCreatedAt: null,
        excludedIsUserMessage: false,
      };
    }

    let excludedIsUserMessage = false;
    if (cleanExcludeId) {
      const excludedRow = this.db
        .prepare(
          `SELECT 1 AS matched
           FROM managed_messages
           WHERE id = ?
             AND session_id = ?
             AND seq > ?
             AND COALESCE(is_sidecar, 0) = 0
             AND role = 'user'
           LIMIT 1`,
        )
        .get(cleanExcludeId, sessionId, safeAfter) as { matched: number } | undefined;
      excludedIsUserMessage = Boolean(excludedRow);
    }

    return {
      hasPriorMessages: true,
      lastPriorCreatedAt: Number(lastPriorRow.created_at),
      excludedIsUserMessage,
    };
  }

  setFxSessionId(sessionId: string, fxSessionId: string): void {
    const cleanFxId = fxSessionId.trim();
    if (!cleanFxId) return;
    this.db
      .prepare(
        `UPDATE managed_sessions
         SET fx_session_id = ?,
             fx_epoch_started_at = COALESCE(fx_epoch_started_at, created_at)
         WHERE id = ?`,
      )
      .run(cleanFxId, sessionId);
  }

  rotateFxSessionContext(
    sessionId: string,
    input: {
      fxSessionId: string;
      compactionSummary: string | null;
      compactedThroughSeq: number;
      resetWatermark?: boolean;
      now?: number;
    },
  ): ManagedSessionFxContext | null {
    const cleanFxId = input.fxSessionId.trim();
    if (!cleanFxId) return null;
    const now = input.now ?? Date.now();
    const safeSummary =
      typeof input.compactionSummary === 'string'
        ? this.scrubString(input.compactionSummary).trim()
        : '';
    const nextWatermark = Math.max(0, Math.floor(input.compactedThroughSeq));

    const updated = this.runInSavepoint(() => {
      const res = this.db
        .prepare(
          input.resetWatermark
            ? `UPDATE managed_sessions
               SET fx_session_id = ?,
                   compaction_summary = ?,
                   compaction_count = COALESCE(compaction_count, 0) + 1,
                   compacted_through_seq = ?,
                   fx_epoch_started_at = ?,
                   last_turn_prompt_tokens = 0
               WHERE id = ?`
            : `UPDATE managed_sessions
               SET fx_session_id = ?,
                   compaction_summary = ?,
                   compaction_count = COALESCE(compaction_count, 0) + 1,
                   compacted_through_seq = MAX(COALESCE(compacted_through_seq, 0), ?),
                   fx_epoch_started_at = ?,
                   last_turn_prompt_tokens = 0
               WHERE id = ?`,
        )
        .run(cleanFxId, safeSummary || null, nextWatermark, now, sessionId);

      if (Number(res.changes) === 0) return false;

      if (input.resetWatermark) {
        this.db
          .prepare(
            `UPDATE managed_sessions
             SET epoch_turn_count = 0,
                 epoch_image_step_count = 0,
                 epoch_last_msg_at = 0
             WHERE id = ?`,
          )
          .run(sessionId);
      } else {
        const agg = this.db
          .prepare(
            `SELECT
               COALESCE(SUM(CASE WHEN COALESCE(is_sidecar, 0) = 0 AND role = 'user' THEN 1 ELSE 0 END), 0) AS epoch_turn_count,
               COALESCE(SUM(CASE WHEN COALESCE(is_sidecar, 0) = 0 THEN image_step_count ELSE 0 END), 0) AS epoch_image_step_count,
               COALESCE(MAX(created_at), 0) AS epoch_last_msg_at
             FROM managed_messages
             WHERE session_id = ?
               AND seq > (SELECT COALESCE(compacted_through_seq, 0) FROM managed_sessions WHERE id = ?)`,
          )
          .get(sessionId, sessionId) as
          | {
              epoch_turn_count: number;
              epoch_image_step_count: number;
              epoch_last_msg_at: number;
            }
          | undefined;

        this.db
          .prepare(
            `UPDATE managed_sessions
             SET epoch_turn_count = ?,
                 epoch_image_step_count = ?,
                 epoch_last_msg_at = ?
             WHERE id = ?`,
          )
          .run(
            Number(agg?.epoch_turn_count ?? 0),
            Number(agg?.epoch_image_step_count ?? 0),
            Number(agg?.epoch_last_msg_at ?? 0),
            sessionId,
          );
      }

      return true;
    });

    if (!updated) return null;
    return this.getFxSessionContext(sessionId);
  }

  private sanitizeEventPayload<T extends ManagedSessionEventInput>(input: T): T {
    return this.scrubStructured(input);
  }

  private persistEventRow(eventInput: ManagedSessionEventInput): ManagedSessionEvent {
    const timestamp = eventInput.timestamp ?? Date.now();
    const sanitized = this.sanitizeEventPayload(eventInput);
    const { type, sessionId, timestamp: _ts, ...restPayload } = sanitized as Record<
      string,
      unknown
    > & {
      type: string;
      sessionId: string;
      timestamp?: number;
    };

    const payloadJson = JSON.stringify(restPayload);
    const res = this.stmtInsertEvent.run(sessionId, type, payloadJson, timestamp);
    const seq = Number(res.lastInsertRowid);
    if ((sessionId === '__queue__' || sessionId === '__schedule__') && seq % 100 === 0) {
      this.db
        .prepare(
          `DELETE FROM managed_events
           WHERE session_id IN ('__queue__', '__schedule__')
             AND seq NOT IN (
               SELECT seq FROM managed_events
               WHERE session_id IN ('__queue__', '__schedule__')
               ORDER BY seq DESC
               LIMIT 1000
             )`,
        )
        .run();
    }
    return {
      ...restPayload,
      type,
      seq,
      sessionId,
      timestamp,
    } as ManagedSessionEvent;
  }

  private emitChannelSafely(channel: string, fullEvent: ManagedSessionEvent): void {
    const listeners = this.emitter.listeners(channel);
    for (const listener of listeners) {
      try {
        (listener as (event: ManagedSessionEvent) => void)(fullEvent);
      } catch (err) {
        console.error(
          `[hi0-session-store] event subscriber threw on channel "${channel}" for session ${fullEvent.sessionId} (seq=${fullEvent.seq}):`,
          err,
        );
      }
    }
  }

  private emitPersistedEvent(fullEvent: ManagedSessionEvent): void {
    this.emitChannelSafely('event', fullEvent);
    this.emitChannelSafely(`session:${fullEvent.sessionId}`, fullEvent);
  }

  private discardPendingDeltas(sessionId: string): void {
    this.lastDeltaFlushAtBySession.delete(sessionId);
    const bucket = this.pendingDeltasBySession.get(sessionId);
    if (!bucket) return;
    if (bucket.timer !== null) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    this.pendingDeltasBySession.delete(sessionId);
  }

  private hasLiveSubscribers(sessionId: string): boolean {
    return (
      this.emitter.listenerCount('event') > 0 ||
      this.emitter.listenerCount(`session:${sessionId}`) > 0
    );
  }

  private getEffectiveDeltaCoalesceWindowMs(sessionId: string): number {
    return this.hasLiveSubscribers(sessionId)
      ? this.liveDeltaCoalesceWindowMs
      : this.deltaCoalesceWindowMs;
  }

  /**
   * Returns `true` when `delta` ends with a non-empty proper prefix of any active secret
   * redacted by `sanitizeEventPayload`. When `true`, leading-edge flushes are deferred so
   * split secrets coalesce and redact before persistence and broadcast.
   */
  private endsWithPartialSecretPrefix(delta: string): boolean {
    if (!delta) return false;
    if (TRAILING_PARTIAL_SECRET_FORMAT_RE.test(delta)) {
      return true;
    }
    const secrets = this.collectRawSecrets();
    if (secrets.length === 0) return false;

    for (const secret of secrets) {
      const maxLen = Math.min(delta.length, secret.length - 1);
      const firstChar = secret.charCodeAt(0);
      for (let len = maxLen; len >= 1; len -= 1) {
        const start = delta.length - len;
        if (delta.charCodeAt(start) !== firstChar) continue;
        let matched = true;
        for (let i = 1; i < len; i += 1) {
          if (delta.charCodeAt(start + i) !== secret.charCodeAt(i)) {
            matched = false;
            break;
          }
        }
        if (matched) return true;
      }
    }
    return false;
  }

  private getDeltaCoalesceKey(eventInput: CoalesceableDeltaEventInput): string {
    if (eventInput.type === 'sidecar.delta') {
      return `sidecar.delta\0${eventInput.queryId}`;
    }
    return `${eventInput.type}\0${eventInput.turnId ?? ''}\0${eventInput.messageId ?? ''}`;
  }

  /**
   * Coalesces consecutive `text.delta`, `thought.delta`, and `sidecar.delta` events per session
   * and turn/query over `liveDeltaCoalesceWindowMs` (when live subscribers are attached) or
   * `deltaCoalesceWindowMs` (otherwise), or until `deltaCoalesceMaxBytes` is reached.
   * For idle sessions outside their coalescing cooldown window, emits the first delta immediately
   * on the leading edge unless it ends with a partial prefix of an active secret.
   * Non-delta events are delegated synchronously to `appendEvent`.
   */
  enqueueDeltaEvent(eventInput: ManagedSessionEventInput): void {
    if (
      eventInput.type !== 'text.delta' &&
      eventInput.type !== 'thought.delta' &&
      eventInput.type !== 'sidecar.delta'
    ) {
      this.appendEvent(eventInput);
      return;
    }

    if (this.closed) return;

    const deltaEvent = eventInput as CoalesceableDeltaEventInput;
    const now = Date.now();
    const timestamp = deltaEvent.timestamp ?? now;
    const sessionId = deltaEvent.sessionId;
    const windowMs = this.getEffectiveDeltaCoalesceWindowMs(sessionId);

    let bucket = this.pendingDeltasBySession.get(sessionId);
    if (!bucket) {
      const lastFlushAt = this.lastDeltaFlushAtBySession.get(sessionId);
      const isOutsideCooldown =
        lastFlushAt === undefined || now - lastFlushAt >= windowMs;
      const canLeadingEdgeFlush =
        windowMs <= 0 ||
        (isOutsideCooldown && !this.endsWithPartialSecretPrefix(deltaEvent.delta));

      if (canLeadingEdgeFlush) {
        const persisted = this.persistEventRow({
          ...deltaEvent,
          timestamp,
        });
        this.lastDeltaFlushAtBySession.set(sessionId, now);
        this.emitPersistedEvent(persisted);
        return;
      }

      bucket = { entries: [], bytes: 0, timer: null, retryCount: 0 };
      this.pendingDeltasBySession.set(sessionId, bucket);
    }

    const coalesceKey = this.getDeltaCoalesceKey(deltaEvent);
    const deltaBytes = Buffer.byteLength(deltaEvent.delta, 'utf8');

    const tail = bucket.entries[bucket.entries.length - 1];
    if (tail && tail.coalesceKey === coalesceKey) {
      tail.event.delta += deltaEvent.delta;
      tail.event.timestamp = timestamp;
    } else {
      bucket.entries.push({
        coalesceKey,
        event: {
          ...deltaEvent,
          timestamp,
        },
      });
    }
    bucket.bytes += deltaBytes;

    if (bucket.bytes > this.maxPendingDeltaBytes) {
      while (bucket.bytes > this.maxPendingDeltaBytes && bucket.entries.length > 1) {
        const dropped = bucket.entries.shift()!;
        bucket.bytes = Math.max(0, bucket.bytes - Buffer.byteLength(dropped.event.delta, 'utf8'));
      }
      console.warn(
        `[hi0-session-store] pending delta buffer for session ${sessionId} exceeded ${this.maxPendingDeltaBytes} bytes; trimmed oldest buffered deltas`,
      );
    }

    if (
      windowMs <= 0 ||
      (bucket.bytes >= this.deltaCoalesceMaxBytes && bucket.retryCount === 0)
    ) {
      this.flushPendingDeltas(sessionId);
      return;
    }

    this.scheduleDeltaFlush(sessionId, bucket, windowMs);
  }

  private scheduleDeltaFlush(
    sessionId: string,
    bucket: PendingSessionDeltas,
    delayMs: number,
  ): void {
    if (this.closed || bucket.timer !== null) return;
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      if (this.closed) return;
      try {
        this.flushPendingDeltas(sessionId);
      } catch (err) {
        if (this.closed) return;
        const current = this.pendingDeltasBySession.get(sessionId);
        if (!current || current.entries.length === 0) return;
        if (isTransientSqliteError(err) && current.retryCount < FLUSH_MAX_TRANSIENT_RETRIES) {
          const retryDelayMs = computeTransientBackoffMs(current.retryCount);
          current.retryCount += 1;
          console.warn(
            `[hi0-session-store] transient SQLite error flushing pending deltas for session ${sessionId} (retry ${current.retryCount}/${FLUSH_MAX_TRANSIENT_RETRIES}); retrying in ${retryDelayMs}ms:`,
            err,
          );
          this.scheduleDeltaFlush(sessionId, current, retryDelayMs);
          return;
        }
        console.error(
          `[hi0-session-store] failed to flush pending deltas for session ${sessionId}; dropping ${current.entries.length} buffered delta(s) (${current.bytes} bytes):`,
          err,
        );
        this.discardPendingDeltas(sessionId);
      }
    }, delayMs);
    bucket.timer.unref?.();
  }

  /**
   * Synchronously flushes pending coalesced delta events for `sessionId` (or all sessions if omitted)
   * in a single SQLite transaction, preserving exact causal order and monotonic `seq` values.
   */
  flushPendingDeltas(sessionId?: string): ManagedSessionEvent[] {
    if (this.closed) return [];

    const snapshots: Array<{
      sid: string;
      bucket: PendingSessionDeltas;
      count: number;
      bytes: number;
    }> = [];
    const toFlush: PendingDeltaEntry[] = [];
    const flushAt = Date.now();
    if (sessionId !== undefined) {
      const bucket = this.pendingDeltasBySession.get(sessionId);
      if (!bucket || bucket.entries.length === 0) return [];
      const count = bucket.entries.length;
      const bytes = bucket.bytes;
      snapshots.push({ sid: sessionId, bucket, count, bytes });
      for (let i = 0; i < count; i += 1) {
        toFlush.push(bucket.entries[i]!);
      }
    } else {
      if (this.pendingDeltasBySession.size === 0) return [];
      for (const [sid, bucket] of [...this.pendingDeltasBySession.entries()]) {
        if (bucket.entries.length > 0) {
          const count = bucket.entries.length;
          const bytes = bucket.bytes;
          snapshots.push({ sid, bucket, count, bytes });
          for (let i = 0; i < count; i += 1) {
            toFlush.push(bucket.entries[i]!);
          }
        }
      }
      if (toFlush.length === 0) return [];
    }

    const persisted: ManagedSessionEvent[] =
      toFlush.length === 1
        ? [this.persistEventRow(toFlush[0]!.event)]
        : this.runInSavepoint(() => toFlush.map((entry) => this.persistEventRow(entry.event)));

    // Commit succeeded: remove only the committed snapshot from pendingDeltasBySession.
    for (const { sid, bucket, count, bytes } of snapshots) {
      if (this.pendingDeltasBySession.get(sid) === bucket) {
        if (bucket.entries.length <= count) {
          if (bucket.timer !== null) {
            clearTimeout(bucket.timer);
            bucket.timer = null;
          }
          this.pendingDeltasBySession.delete(sid);
        } else {
          bucket.entries.splice(0, count);
          bucket.bytes = Math.max(0, bucket.bytes - bytes);
          bucket.retryCount = 0;
        }
      }
      this.lastDeltaFlushAtBySession.set(sid, flushAt);
    }

    for (const ev of persisted) {
      this.emitPersistedEvent(ev);
    }
    return persisted;
  }

  /**
   * Appends a monotonic `seq` event to `managed_events` and broadcasts to all in-process
   * SSE / pub-sub subscribers. Scrubs any raw stored API keys or OAuth tokens before persistence.
   * Flushes any pending coalesced deltas for the same session synchronously first.
   */
  appendEvent(eventInput: ManagedSessionEventInput): ManagedSessionEvent {
    this.flushPendingDeltas(eventInput.sessionId);
    const isTurnTerminal =
      eventInput.type === 'turn.completed' || eventInput.type === 'turn.failed';
    if (isTurnTerminal) {
      this.lastDeltaFlushAtBySession.delete(eventInput.sessionId);
    }
    const fullEvent = this.persistEventRow(eventInput);
    if (isTurnTerminal) {
      this.pruneSupersededDeltaEvents(eventInput.sessionId);
    }
    this.emitPersistedEvent(fullEvent);
    return fullEvent;
  }

  /**
   * Keeps bounded recent delta rows per session (`<= 200`) after turn completion so SSE reconnects
   * still replay recent turns cleanly while preventing unbounded SQLite growth across long sessions.
   */
  private pruneSupersededDeltaEvents(sessionId: string): void {
    try {
      const row = this.stmtFindDeltaPruneCutoff.get(sessionId) as { seq?: number } | undefined;
      if (typeof row?.seq !== 'number') return;
      this.stmtDeleteSupersededDeltas.run(sessionId, row.seq);
    } catch {
      // Best-effort housekeeping; never fail turn completion
    }
  }

  /**
   * Replays persisted events strictly after `afterSeq` (`seq > afterSeq`) in monotonic order,
   * optionally filtered to a single `sessionId`.
   */
  listEventsAfter(
    afterSeq = 0,
    sessionId?: string,
    limit = 500,
  ): ManagedSessionEvent[] {
    this.flushPendingDeltas(sessionId);
    const safeAfter = Number.isFinite(afterSeq) && afterSeq >= 0 ? Math.floor(afterSeq) : 0;
    const safeLimit = Math.max(1, Math.min(5000, limit));

    const rows = sessionId
      ? (this.db
          .prepare(
            `SELECT seq, session_id, type, payload_json, timestamp
             FROM managed_events
             WHERE session_id = ? AND seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
          )
          .all(sessionId, safeAfter, safeLimit) as unknown as EventRow[])
      : (this.db
          .prepare(
            `SELECT seq, session_id, type, payload_json, timestamp
             FROM managed_events
             WHERE seq > ?
             ORDER BY seq ASC
             LIMIT ?`,
          )
          .all(safeAfter, safeLimit) as unknown as EventRow[]);

    return rows.map((row) => {
      let rest: Record<string, unknown> = {};
      try {
        rest = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        rest = {};
      }
      return this.scrubStructured({
        ...rest,
        type: row.type,
        seq: row.seq,
        sessionId: row.session_id,
        timestamp: row.timestamp,
      } as ManagedSessionEvent);
    });
  }

  subscribe(
    listener: (event: ManagedSessionEvent) => void,
    options?: { sessionId?: string },
  ): () => void {
    const channel = options?.sessionId ? `session:${options.sessionId}` : 'event';
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  listRecentUserTexts(limit = 25): string[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT text
         FROM managed_messages
         WHERE role = 'user' AND is_sidecar = 0 AND length(trim(text)) > 0
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<{ text?: string }>;
    return rows
      .map((r) => (typeof r.text === 'string' ? this.scrubString(r.text).trim() : ''))
      .filter(Boolean);
  }

  searchMessageHistory(options?: {
    query?: string;
    days?: number;
    limit?: number;
    excludeSessionId?: string;
  }): ManagedHistoryRecallItem[] {
    const safeLimit = Math.max(1, Math.min(20, Math.floor(options?.limit ?? 8)));
    const safeDays =
      typeof options?.days === 'number' && Number.isFinite(options.days) && options.days > 0
        ? Math.min(365, options.days)
        : null;
    const minCreatedAt = safeDays !== null ? Date.now() - Math.round(safeDays * 86_400_000) : 0;
    const excludeSid = options?.excludeSessionId?.trim() || null;
    const rawQuery = typeof options?.query === 'string' ? options.query.trim() : '';

    type RawRecallRow = {
      seq: number;
      id: string;
      session_id: string;
      session_title: string | null;
      role: string;
      text: string;
      created_at: number;
    };

    const hydrate = (rows: RawRecallRow[]): ManagedHistoryRecallItem[] =>
      rows.map((row) => ({
        seq: row.seq,
        messageId: row.id,
        sessionId: row.session_id,
        sessionTitle: this.scrubString(row.session_title || 'Session'),
        role:
          row.role === 'user' || row.role === 'assistant' || row.role === 'system'
            ? row.role
            : 'assistant',
        snippet: summarizePreview(row.text, 260),
        createdAt: row.created_at,
        createdAtIso: new Date(row.created_at).toISOString(),
      }));

    if (!rawQuery) {
      const clauses = ['m.is_sidecar = 0', 'length(trim(m.text)) > 0'];
      const params: Array<string | number> = [];
      if (minCreatedAt > 0) {
        clauses.push('m.created_at >= ?');
        params.push(minCreatedAt);
      }
      if (excludeSid) {
        clauses.push('m.session_id != ?');
        params.push(excludeSid);
      }
      params.push(safeLimit);
      const rows = this.db
        .prepare(
          `SELECT m.seq, m.id, m.session_id, s.title AS session_title, m.role, m.text, m.created_at
           FROM managed_messages m
           LEFT JOIN managed_sessions s ON s.id = m.session_id
           WHERE ${clauses.join(' AND ')}
           ORDER BY m.seq DESC
           LIMIT ?`,
        )
        .all(...params) as RawRecallRow[];
      return hydrate(rows);
    }

    const terms = buildCjkFtsQueryTerms(rawQuery, 12);
    const runFts = (joiner: ' AND ' | ' OR '): RawRecallRow[] => {
      if (!this.fts5Enabled || terms.length === 0) return [];
      const matchExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(joiner);
      const clauses = ['managed_messages_fts MATCH ?', 'm.is_sidecar = 0'];
      const params: Array<string | number> = [matchExpr];
      if (minCreatedAt > 0) {
        clauses.push('m.created_at >= ?');
        params.push(minCreatedAt);
      }
      if (excludeSid) {
        clauses.push('m.session_id != ?');
        params.push(excludeSid);
      }
      params.push(safeLimit);
      try {
        return this.db
          .prepare(
            `SELECT m.seq, m.id, m.session_id, s.title AS session_title, m.role, m.text, m.created_at
             FROM managed_messages_fts f
             JOIN managed_messages m ON m.seq = f.rowid
             LEFT JOIN managed_sessions s ON s.id = m.session_id
             WHERE ${clauses.join(' AND ')}
             ORDER BY bm25(managed_messages_fts) ASC, m.seq DESC
             LIMIT ?`,
          )
          .all(...params) as RawRecallRow[];
      } catch {
        return [];
      }
    };

    let rows = runFts(' AND ');
    if (rows.length === 0 && terms.length > 1) {
      rows = runFts(' OR ');
    }
    if (rows.length === 0) {
      // Fallback for single-character CJK, punctuation/substring lookups, or SQLite builds without FTS5
      const runLikeQuery = (matchClauses: string[], matchParams: string[]): RawRecallRow[] => {
        const clauses = ['m.is_sidecar = 0', ...matchClauses];
        const params: Array<string | number> = [...matchParams];
        if (minCreatedAt > 0) {
          clauses.push('m.created_at >= ?');
          params.push(minCreatedAt);
        }
        if (excludeSid) {
          clauses.push('m.session_id != ?');
          params.push(excludeSid);
        }
        params.push(safeLimit);
        return this.db
          .prepare(
            `SELECT m.seq, m.id, m.session_id, s.title AS session_title, m.role, m.text, m.created_at
             FROM managed_messages m
             LEFT JOIN managed_sessions s ON s.id = m.session_id
             WHERE ${clauses.join(' AND ')}
             ORDER BY m.seq DESC
             LIMIT ?`,
          )
          .all(...params) as RawRecallRow[];
      };

      const escapeLike = (s: string) => `%${s.replace(/[%_\\]/g, '\\$&')}%`;
      rows = runLikeQuery(["m.text LIKE ? ESCAPE '\\'"], [escapeLike(rawQuery)]);
      if (rows.length === 0 && terms.length > 0) {
        rows = runLikeQuery(
          terms.map(() => "m.text LIKE ? ESCAPE '\\'"),
          terms.map(escapeLike),
        );
      }
      if (rows.length === 0 && terms.length > 1) {
        rows = runLikeQuery(
          [`(${terms.map(() => "m.text LIKE ? ESCAPE '\\'").join(' OR ')})`],
          terms.map(escapeLike),
        );
      }
    }
    return hydrate(rows);
  }

  // -------------------------------------------------------------------------
  // Persistent Priority Queue & Recurring Cron Schedules
  // -------------------------------------------------------------------------

  private insertQueuedTaskRow(input: {
    id?: string;
    sessionId?: string | null;
    scheduleId?: string | null;
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduledFor?: number | null;
    queuedAt?: number;
    status?: 'queued' | 'paused';
  }): { task: ManagedQueuedTask; now: number } {
    const prompt = this.scrubString(input.prompt).trim();
    if (!prompt) {
      const err = new Error('Task prompt must not be empty.') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    const now = Date.now();
    const id = input.id ?? `qtask_${randomUUID().replaceAll('-', '')}`;
    const priority = normalizeTaskPriority(input.priority);
    const title = this.scrubString(deriveTaskTitle(input.title, prompt));
    const status: ManagedQueuedTaskStatus = input.status === 'paused' ? 'paused' : 'queued';
    const queuedAt =
      typeof input.queuedAt === 'number' && Number.isFinite(input.queuedAt)
        ? Math.floor(input.queuedAt)
        : now;
    const scheduledFor =
      typeof input.scheduledFor === 'number' && Number.isFinite(input.scheduledFor)
        ? Math.floor(input.scheduledFor)
        : null;
    const sessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;
    const scheduleId =
      typeof input.scheduleId === 'string' && input.scheduleId.trim()
        ? input.scheduleId.trim()
        : null;

    this.db
      .prepare(
        `INSERT INTO managed_task_queue (
           id, session_id, schedule_id, title, prompt, priority, status,
           queued_at, scheduled_for, started_at, completed_at, error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
      )
      .run(id, sessionId, scheduleId, title, prompt, priority, status, queuedAt, scheduledFor, now, now);

    return { task: this.getQueuedTask(id)!, now };
  }

  enqueueTask(input: {
    id?: string;
    sessionId?: string | null;
    scheduleId?: string | null;
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduledFor?: number | null;
    queuedAt?: number;
    status?: 'queued' | 'paused';
  }): ManagedQueuedTask {
    const { task, now } = this.insertQueuedTaskRow(input);
    this.appendEvent({
      type: 'queue.updated',
      sessionId: task.sessionId ?? '__queue__',
      task,
      timestamp: now,
    });
    return task;
  }

  getQueuedTask(taskId: string): ManagedQueuedTask | null {
    const row = this.db
      .prepare(`SELECT * FROM managed_task_queue WHERE id = ?`)
      .get(taskId) as RawQueuedTaskRow | undefined;
    return row ? rowToQueuedTask(row) : null;
  }

  listQueuedTasks(options?: {
    statuses?: readonly ManagedQueuedTaskStatus[];
    limit?: number;
  }): ManagedQueuedTask[] {
    const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 200)));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options?.statuses && options.statuses.length > 0) {
      clauses.push(`status IN (${options.statuses.map(() => '?').join(', ')})`);
      params.push(...options.statuses);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT *
         FROM managed_task_queue
         ${whereSql}
         ORDER BY
           CASE status
             WHEN 'running' THEN 0
             WHEN 'queued' THEN 1
             WHEN 'paused' THEN 2
             ELSE 3
           END ASC,
           ${PRIORITY_ORDER_SQL} ASC,
           queued_at ASC,
           created_at ASC
         LIMIT ?`,
      )
      .all(...params) as unknown as RawQueuedTaskRow[];
    return rows.map(rowToQueuedTask);
  }

  peekNextReadyTask(
    now: number = Date.now(),
    options?: { excludeSessionIds?: readonly string[] },
  ): ManagedQueuedTask | null {
    const excluded = Array.from(
      new Set(
        (options?.excludeSessionIds ?? [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    );
    const excludeClause =
      excluded.length > 0
        ? ` AND (session_id IS NULL OR session_id NOT IN (${excluded.map(() => '?').join(', ')}))`
        : '';
    const row = this.db
      .prepare(
        `SELECT *
         FROM managed_task_queue
         WHERE status = 'queued'
           AND (scheduled_for IS NULL OR scheduled_for <= ?)
           ${excludeClause}
         ORDER BY ${PRIORITY_ORDER_SQL} ASC, queued_at ASC, created_at ASC
         LIMIT 1`,
      )
      .get(now, ...excluded) as RawQueuedTaskRow | undefined;
    return row ? rowToQueuedTask(row) : null;
  }

  claimNextReadyTask(
    now: number = Date.now(),
    options?: { excludeSessionIds?: readonly string[] },
  ): ManagedQueuedTask | null {
    return this.runInSavepoint(() => {
      const next = this.peekNextReadyTask(now, options);
      if (!next) return null;
      const res = this.db
        .prepare(
          `UPDATE managed_task_queue
           SET status = 'running',
               started_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(now, now, next.id);
      if (Number(res.changes) === 0) return null;
      const claimed = this.getQueuedTask(next.id)!;
      this.appendEvent({
        type: 'queue.updated',
        sessionId: claimed.sessionId ?? '__queue__',
        task: claimed,
        timestamp: now,
      });
      return claimed;
    });
  }

  updateQueuedTask(
    taskId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      status?: ManagedQueuedTaskStatus;
      scheduledFor?: number | null;
      sessionId?: string | null;
      error?: string | null;
      startedAt?: number | null;
      completedAt?: number | null;
    },
  ): ManagedQueuedTask | null {
    const existing = this.getQueuedTask(taskId);
    if (!existing) return null;
    const now = Date.now();
    const nextPrompt =
      patch.prompt !== undefined ? this.scrubString(patch.prompt).trim() : existing.prompt;
    if (!nextPrompt) {
      const err = new Error('Task prompt must not be empty.') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    const nextTitle =
      patch.title !== undefined
        ? this.scrubString(deriveTaskTitle(patch.title, nextPrompt))
        : existing.title;
    const nextPriority =
      patch.priority !== undefined ? normalizeTaskPriority(patch.priority) : existing.priority;
    const nextStatus = patch.status ?? existing.status;
    const nextScheduledFor =
      patch.scheduledFor !== undefined ? patch.scheduledFor : existing.scheduledFor;
    const nextSessionId = patch.sessionId !== undefined ? patch.sessionId : existing.sessionId;
    const nextError =
      patch.error !== undefined
        ? patch.error === null
          ? null
          : this.scrubString(patch.error)
        : existing.error;
    const nextStartedAt = patch.startedAt !== undefined ? patch.startedAt : existing.startedAt;
    const nextCompletedAt =
      patch.completedAt !== undefined
        ? patch.completedAt
        : nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'cancelled'
          ? (existing.completedAt ?? now)
          : existing.completedAt;

    this.db
      .prepare(
        `UPDATE managed_task_queue
         SET title = ?, prompt = ?, priority = ?, status = ?, scheduled_for = ?,
             session_id = ?, error = ?, started_at = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextPrompt,
        nextPriority,
        nextStatus,
        nextScheduledFor,
        nextSessionId,
        nextError,
        nextStartedAt,
        nextCompletedAt,
        now,
        taskId,
      );

    const updated = this.getQueuedTask(taskId)!;
    if (
      updated.status === 'completed' ||
      updated.status === 'failed' ||
      updated.status === 'cancelled'
    ) {
      this.db
        .prepare(
          `DELETE FROM managed_task_queue
           WHERE status IN ('completed', 'failed', 'cancelled')
             AND id NOT IN (
               SELECT id FROM managed_task_queue
               WHERE status IN ('completed', 'failed', 'cancelled')
               ORDER BY COALESCE(completed_at, updated_at) DESC
               LIMIT 500
             )`,
        )
        .run();
    }
    this.appendEvent({
      type: 'queue.updated',
      sessionId: updated.sessionId ?? '__queue__',
      task: updated,
      timestamp: now,
    });
    return updated;
  }

  deleteQueuedTask(taskId: string): boolean {
    const existing = this.getQueuedTask(taskId);
    if (!existing) return false;
    const res = this.db.prepare(`DELETE FROM managed_task_queue WHERE id = ?`).run(taskId);
    if (Number(res.changes) > 0) {
      this.appendEvent({
        type: 'queue.updated',
        sessionId: existing.sessionId ?? '__queue__',
        deletedTaskId: taskId,
        timestamp: Date.now(),
      });
      return true;
    }
    return false;
  }

  hasPendingTaskForSchedule(scheduleId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit
         FROM managed_task_queue
         WHERE schedule_id = ? AND status IN ('queued', 'running')
         LIMIT 1`,
      )
      .get(scheduleId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  createSchedule(input: {
    id?: string;
    sessionId?: string | null;
    title?: string;
    prompt: string;
    priority?: ManagedTaskPriority;
    scheduleType: ManagedTaskScheduleType;
    scheduledFor?: number | null;
    cronExpression?: string | null;
    timezone?: string;
    misfirePolicy?: ManagedScheduleMisfirePolicy;
    status?: 'active' | 'paused';
    nextRunAt?: number | null;
  }): ManagedTaskSchedule {
    const prompt = this.scrubString(input.prompt).trim();
    if (!prompt) {
      const err = new Error('Schedule prompt must not be empty.') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    const now = Date.now();
    const id = input.id ?? `sched_${randomUUID().replaceAll('-', '')}`;
    const priority = normalizeTaskPriority(input.priority);
    const title = this.scrubString(deriveTaskTitle(input.title, prompt));
    const scheduleType: ManagedTaskScheduleType = input.scheduleType === 'cron' ? 'cron' : 'once';
    const timezone = normalizeTimezone(input.timezone);
    const misfirePolicy: ManagedScheduleMisfirePolicy =
      input.misfirePolicy === 'skip' ? 'skip' : 'coalesce';
    const status: ManagedTaskScheduleStatus = input.status === 'paused' ? 'paused' : 'active';
    const sessionId =
      typeof input.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;

    let scheduledFor: number | null = null;
    let cronExpression: string | null = null;
    let nextRunAt: number | null = null;

    if (scheduleType === 'once') {
      if (typeof input.scheduledFor !== 'number' || !Number.isFinite(input.scheduledFor)) {
        const err = new Error('One-shot schedules require a valid scheduledFor timestamp.') as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }
      scheduledFor = Math.floor(input.scheduledFor);
      nextRunAt = status === 'active' ? scheduledFor : null;
    } else {
      const expr = typeof input.cronExpression === 'string' ? input.cronExpression.trim() : '';
      if (!expr) {
        const err = new Error('Recurring schedules require a cronExpression.') as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }
      try {
        // Always validate the cron expression even if an explicit nextRunAt is provided
        const computedNext = computeNextCronRunAt(expr, timezone, now);
        nextRunAt =
          typeof input.nextRunAt === 'number' && Number.isFinite(input.nextRunAt)
            ? Math.floor(input.nextRunAt)
            : computedNext;
      } catch (e) {
        const err = new Error(e instanceof Error ? e.message : String(e)) as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }
      cronExpression = expr;
    }

    this.db
      .prepare(
        `INSERT INTO managed_task_schedules (
           id, session_id, title, prompt, priority, schedule_type, scheduled_for,
           cron_expression, timezone, misfire_policy, status, next_run_at,
           last_run_at, last_queued_task_id, last_session_id, run_count, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        title,
        prompt,
        priority,
        scheduleType,
        scheduledFor,
        cronExpression,
        timezone,
        misfirePolicy,
        status,
        nextRunAt,
        now,
        now,
      );

    const schedule = this.getSchedule(id)!;
    this.appendEvent({
      type: 'schedule.updated',
      sessionId: schedule.sessionId ?? '__schedule__',
      schedule,
      timestamp: now,
    });
    return schedule;
  }

  getSchedule(scheduleId: string): ManagedTaskSchedule | null {
    const row = this.db
      .prepare(`SELECT * FROM managed_task_schedules WHERE id = ?`)
      .get(scheduleId) as RawScheduleRow | undefined;
    return row ? rowToSchedule(row) : null;
  }

  listSchedules(options?: { limit?: number }): ManagedTaskSchedule[] {
    const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 200)));
    const rows = this.db
      .prepare(
        `SELECT *
         FROM managed_task_schedules
         ORDER BY
           CASE status
             WHEN 'active' THEN 0
             WHEN 'paused' THEN 1
             ELSE 2
           END ASC,
           CASE WHEN next_run_at IS NULL THEN 1 ELSE 0 END ASC,
           next_run_at ASC,
           created_at DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as RawScheduleRow[];
    return rows.map(rowToSchedule);
  }

  listDueSchedules(now: number = Date.now()): ManagedTaskSchedule[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM managed_task_schedules
         WHERE status = 'active'
           AND next_run_at IS NOT NULL
           AND next_run_at <= ?
         ORDER BY next_run_at ASC, ${PRIORITY_ORDER_SQL} ASC`,
      )
      .all(now) as unknown as RawScheduleRow[];
    return rows.map(rowToSchedule);
  }

  updateSchedule(
    scheduleId: string,
    patch: {
      title?: string;
      prompt?: string;
      priority?: ManagedTaskPriority;
      scheduleType?: ManagedTaskScheduleType;
      scheduledFor?: number | null;
      cronExpression?: string | null;
      timezone?: string;
      misfirePolicy?: ManagedScheduleMisfirePolicy;
      status?: ManagedTaskScheduleStatus;
      nextRunAt?: number | null;
    },
  ): ManagedTaskSchedule | null {
    const existing = this.getSchedule(scheduleId);
    if (!existing) return null;
    const now = Date.now();

    const nextPrompt =
      patch.prompt !== undefined ? this.scrubString(patch.prompt).trim() : existing.prompt;
    if (!nextPrompt) {
      const err = new Error('Schedule prompt must not be empty.') as Error & { statusCode?: number };
      err.statusCode = 400;
      throw err;
    }
    const nextTitle =
      patch.title !== undefined
        ? this.scrubString(deriveTaskTitle(patch.title, nextPrompt))
        : existing.title;
    const nextPriority =
      patch.priority !== undefined ? normalizeTaskPriority(patch.priority) : existing.priority;
    const nextType = patch.scheduleType ?? existing.scheduleType;
    let nextTimezone = existing.timezone;
    if (patch.timezone !== undefined) {
      try {
        nextTimezone = normalizeTimezone(patch.timezone);
      } catch (e) {
        const err = new Error(e instanceof Error ? e.message : String(e)) as Error & {
          statusCode?: number;
        };
        err.statusCode = 400;
        throw err;
      }
    }
    const nextMisfirePolicy: ManagedScheduleMisfirePolicy =
      patch.misfirePolicy ?? existing.misfirePolicy;
    const nextStatus: ManagedTaskScheduleStatus = patch.status ?? existing.status;

    let nextScheduledFor =
      patch.scheduledFor !== undefined ? patch.scheduledFor : existing.scheduledFor;
    let nextCron =
      patch.cronExpression !== undefined
        ? patch.cronExpression?.trim() || null
        : existing.cronExpression;
    let nextRunAt = patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt;

    const timingChanged =
      patch.scheduleType !== undefined ||
      patch.scheduledFor !== undefined ||
      patch.cronExpression !== undefined ||
      patch.timezone !== undefined ||
      (patch.status === 'active' && existing.status !== 'active');

    if (nextStatus === 'cancelled' || nextStatus === 'completed') {
      nextRunAt = null;
    } else if (timingChanged && patch.nextRunAt === undefined) {
      if (nextType === 'once') {
        if (typeof nextScheduledFor !== 'number' || !Number.isFinite(nextScheduledFor)) {
          const err = new Error('One-shot schedules require a valid scheduledFor timestamp.') as Error & {
            statusCode?: number;
          };
          err.statusCode = 400;
          throw err;
        }
        nextScheduledFor = Math.floor(nextScheduledFor);
        nextCron = null;
        nextRunAt = nextScheduledFor;
      } else {
        if (!nextCron) {
          const err = new Error('Recurring schedules require a cronExpression.') as Error & {
            statusCode?: number;
          };
          err.statusCode = 400;
          throw err;
        }
        try {
          nextRunAt = computeNextCronRunAt(nextCron, nextTimezone, now);
        } catch (e) {
          const err = new Error(e instanceof Error ? e.message : String(e)) as Error & {
            statusCode?: number;
          };
          err.statusCode = 400;
          throw err;
        }
      }
    }

    this.db
      .prepare(
        `UPDATE managed_task_schedules
         SET title = ?, prompt = ?, priority = ?, schedule_type = ?, scheduled_for = ?,
             cron_expression = ?, timezone = ?, misfire_policy = ?, status = ?,
             next_run_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextPrompt,
        nextPriority,
        nextType,
        nextScheduledFor,
        nextCron,
        nextTimezone,
        nextMisfirePolicy,
        nextStatus,
        nextRunAt,
        now,
        scheduleId,
      );

    const updated = this.getSchedule(scheduleId)!;
    this.appendEvent({
      type: 'schedule.updated',
      sessionId: updated.sessionId ?? '__schedule__',
      schedule: updated,
      timestamp: now,
    });
    return updated;
  }

  private applyScheduleDispatchedRow(
    existing: ManagedTaskSchedule,
    info: {
      dispatchedAt: number;
      nextRunAt: number | null;
      status: ManagedTaskScheduleStatus;
      queuedTaskId?: string | null;
      sessionId?: string | null;
      incrementRunCount?: boolean;
    },
  ): ManagedTaskSchedule {
    const now = info.dispatchedAt;
    const nextRunCount =
      info.incrementRunCount === false ? existing.runCount : existing.runCount + 1;
    this.db
      .prepare(
        `UPDATE managed_task_schedules
         SET status = ?,
             next_run_at = ?,
             last_run_at = ?,
             last_queued_task_id = COALESCE(?, last_queued_task_id),
             last_session_id = COALESCE(?, last_session_id),
             run_count = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        info.status,
        info.nextRunAt,
        info.incrementRunCount === false ? existing.lastRunAt : now,
        info.queuedTaskId ?? null,
        info.sessionId ?? null,
        nextRunCount,
        now,
        existing.id,
      );

    return this.getSchedule(existing.id)!;
  }

  markScheduleDispatched(
    scheduleId: string,
    info: {
      dispatchedAt: number;
      nextRunAt: number | null;
      status: ManagedTaskScheduleStatus;
      queuedTaskId?: string | null;
      sessionId?: string | null;
      incrementRunCount?: boolean;
    },
  ): ManagedTaskSchedule | null {
    const existing = this.getSchedule(scheduleId);
    if (!existing) return null;
    const updated = this.applyScheduleDispatchedRow(existing, info);
    this.appendEvent({
      type: 'schedule.updated',
      sessionId: updated.sessionId ?? '__schedule__',
      schedule: updated,
      timestamp: info.dispatchedAt,
    });
    return updated;
  }

  /**
   * Atomically inserts a queued task for `scheduleId` and updates the schedule's
   * dispatch metadata within a single SQLite savepoint. Rolls back both writes
   * and suppresses pub-sub event emission if any step fails.
   */
  promoteSchedule(
    scheduleId: string,
    input: {
      task: {
        id?: string;
        sessionId?: string | null;
        title?: string;
        prompt: string;
        priority?: ManagedTaskPriority;
        scheduledFor?: number | null;
        queuedAt?: number;
        status?: 'queued' | 'paused';
      };
      dispatch: {
        dispatchedAt: number;
        nextRunAt: number | null;
        status: ManagedTaskScheduleStatus;
        sessionId?: string | null;
        incrementRunCount?: boolean;
      };
    },
  ): { task: ManagedQueuedTask; schedule: ManagedTaskSchedule } | null {
    const committed = this.runInSavepoint(() => {
      const existing = this.getSchedule(scheduleId);
      if (!existing) return null;

      const { task, now } = this.insertQueuedTaskRow({
        ...input.task,
        scheduleId,
      });
      const schedule = this.applyScheduleDispatchedRow(existing, {
        ...input.dispatch,
        queuedTaskId: task.id,
        sessionId: input.dispatch.sessionId ?? task.sessionId,
      });

      const queueEventSessionId = task.sessionId ?? '__queue__';
      const scheduleEventSessionId = schedule.sessionId ?? '__schedule__';
      this.flushPendingDeltas(queueEventSessionId);
      if (scheduleEventSessionId !== queueEventSessionId) {
        this.flushPendingDeltas(scheduleEventSessionId);
      }

      const queueEvent = this.persistEventRow({
        type: 'queue.updated',
        sessionId: queueEventSessionId,
        task,
        timestamp: now,
      });
      const scheduleEvent = this.persistEventRow({
        type: 'schedule.updated',
        sessionId: scheduleEventSessionId,
        schedule,
        timestamp: input.dispatch.dispatchedAt,
      });

      return { task, schedule, queueEvent, scheduleEvent };
    });

    if (!committed) return null;
    this.emitPersistedEvent(committed.queueEvent);
    this.emitPersistedEvent(committed.scheduleEvent);
    return { task: committed.task, schedule: committed.schedule };
  }

  deleteSchedule(scheduleId: string): boolean {
    const existing = this.getSchedule(scheduleId);
    if (!existing) return false;
    const res = this.db.prepare(`DELETE FROM managed_task_schedules WHERE id = ?`).run(scheduleId);
    if (Number(res.changes) > 0) {
      this.appendEvent({
        type: 'schedule.updated',
        sessionId: existing.sessionId ?? '__schedule__',
        deletedScheduleId: scheduleId,
        timestamp: Date.now(),
      });
      return true;
    }
    return false;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flushPendingDeltas();
    } catch {
      // Ignore flush failures during shutdown
    }
    for (const bucket of this.pendingDeltasBySession.values()) {
      if (bucket.timer !== null) {
        clearTimeout(bucket.timer);
      }
    }
    this.pendingDeltasBySession.clear();
    this.lastDeltaFlushAtBySession.clear();
    this.closed = true;
    this.emitter.removeAllListeners();
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // Already closed
      }
    }
  }
}
