import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  MANAGED_EFFORT_MODES,
  MANAGED_PROVIDER_IDS,
  MANAGED_SESSION_STATUSES,
  type ManagedAgentStatusResponse,
  type ManagedAuthKind,
  type ManagedConfiguredProviderSummary,
  type ManagedEffortMode,
  type ManagedMessage,
  type ManagedProviderConfigUpdate,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedQuestionRequest,
  type ManagedSessionDetail,
  type ManagedSessionEvent,
  type ManagedSessionEventInput,
  type ManagedSessionStatus,
  type ManagedSessionSummary,
  type ManagedToolTrace,
} from '@hi0/protocol';
import {
  createDurableSessionId,
  hardenSqliteFilePermissions,
  openManagedSqliteDb,
} from './sqlite-world.js';
import { redactSecrets } from './untrusted.js';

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
    'Built-in local Managed Agent with sandboxed /workspace coding primitives and Whole-Computer GUI superpowers.',
  systemPrompt:
    'You are Hi0, a concise, high-agency local operator working inside an isolated Hi0 Computer workspace.',
  isBuiltin: true,
};

export const DEFAULT_MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  {
    id: 'anthropic',
    label: 'Anthropic',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    suggestedModels: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5'],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    suggestedModels: ['gpt-5', 'gpt-4.1', 'gpt-4.1-mini', 'o4-mini'],
  },
  {
    id: 'gemini',
    label: 'Gemini',
    authKind: 'api_key',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    suggestedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  {
    id: 'gateway',
    label: 'AI Gateway',
    authKind: 'api_key',
    defaultBaseUrl: '',
    defaultModel: 'anthropic/claude-sonnet-4-5',
    suggestedModels: [
      'anthropic/claude-sonnet-4-5',
      'anthropic/claude-haiku-4-5',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    authKind: 'api_key',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4.5',
    suggestedModels: [
      'anthropic/claude-sonnet-4.5',
      'anthropic/claude-opus-4.1',
      'openai/gpt-5',
      'google/gemini-2.5-pro',
      'deepseek/deepseek-chat-v3',
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authKind: 'api_key',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    suggestedModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'codex',
    label: 'ChatGPT Plan',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'gpt-5',
    suggestedModels: ['gpt-5', 'gpt-5-codex', 'o4-mini'],
    supportsOAuth: true,
  },
  {
    id: 'grok',
    label: 'Grok Plan',
    authKind: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'grok-4',
    suggestedModels: ['grok-4', 'grok-3'],
    supportsOAuth: true,
  },
  {
    id: 'ollama',
    label: 'Ollama',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    suggestedModels: ['qwen2.5-coder:14b', 'llama3.3:70b', 'deepseek-r1:14b'],
    isLocal: true,
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    authKind: 'optional_key',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'default',
    suggestedModels: ['default'],
    isLocal: true,
  },
  {
    id: 'custom',
    label: 'Custom OpenAI-Compatible',
    authKind: 'api_key',
    defaultBaseUrl: '',
    defaultModel: 'gpt-4o-mini',
    suggestedModels: [],
  },
];

const PRESET_BY_ID = new Map<ManagedProviderId, ManagedProviderPreset>(
  DEFAULT_MANAGED_PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
);

const VALID_PROVIDERS = new Set<string>(MANAGED_PROVIDER_IDS);
const VALID_EFFORT_MODES = new Set<string>(MANAGED_EFFORT_MODES);
const VALID_SESSION_STATUSES = new Set<string>(MANAGED_SESSION_STATUSES);

export function maskApiKey(rawKey: string | null | undefined): string | undefined {
  if (typeof rawKey !== 'string') return undefined;
  const trimmed = rawKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 10) {
    return '••••••••';
  }
  if (trimmed.length <= 16) {
    return `${trimmed.slice(0, 3)}••••${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 6)}••••${trimmed.slice(-4)}`;
}

export interface StoredProviderOAuthToken {
  accessToken: string;
  refreshToken?: string;
  accountLabel?: string;
  expiresAt?: number;
}

export interface ResolvedProviderCredentials {
  provider: ManagedProviderId;
  authKind: ManagedAuthKind;
  model: string;
  baseUrl: string;
  effortMode: ManagedEffortMode;
  apiKey?: string;
  oauth?: StoredProviderOAuthToken;
}

export interface ManagedSessionStoreOptions {
  /** Existing `DatabaseSync` instance (e.g. shared with `SqliteDurableWorld`). */
  db?: DatabaseSync;
  /** SQLite file path (or `':memory:'`) when opening a dedicated DB connection or hardening file perms. */
  dbPath?: string;
  /** Whether to reset interrupted `'running'`/`'waiting_*'` sessions to `'idle'` on startup. Default `true`. */
  recoverRunningOnOpen?: boolean;
}

interface ProviderCredentialRow {
  provider_id: string;
  model: string | null;
  base_url: string | null;
  api_key: string | null;
  oauth_access_token: string | null;
  oauth_refresh_token: string | null;
  oauth_account_label: string | null;
  oauth_expires_at: number | null;
  updated_at: number;
}

interface SessionRow {
  id: string;
  agent_id: string;
  title: string;
  status: string;
  provider: string;
  model: string;
  last_message_preview: string | null;
  pending_question_json: string | null;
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
  tool_traces_json: string | null;
  stop_reason: string | null;
  created_at: number;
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
  private readonly ownsDb: boolean;
  private readonly emitter = new EventEmitter();
  private txCounter = 0;
  private closed = false;

  constructor(options: ManagedSessionStoreOptions = {}) {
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
    this.seedDefaultAgentBlueprint();

    if (options.recoverRunningOnOpen !== false) {
      this.recoverInterruptedSessions();
    }

    if (this.dbPath) {
      hardenSqliteFilePermissions(this.dbPath);
    }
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
        model TEXT,
        base_url TEXT,
        api_key TEXT,
        oauth_access_token TEXT,
        oauth_refresh_token TEXT,
        oauth_account_label TEXT,
        oauth_expires_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_sessions (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id),
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        last_message_preview TEXT,
        pending_question_json TEXT,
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
        tool_traces_json TEXT,
        stop_reason TEXT,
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
    `);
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

  listAgents(): AgentBlueprintRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, description, system_prompt, is_builtin, created_at, updated_at FROM agents ORDER BY is_builtin DESC, created_at ASC',
      )
      .all() as unknown as Array<{
      id: string;
      name: string;
      description: string;
      system_prompt: string;
      is_builtin: number;
      created_at: number;
      updated_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      systemPrompt: row.system_prompt,
      isBuiltin: row.is_builtin === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  upsertAgent(input: {
    id: string;
    name: string;
    description: string;
    systemPrompt: string;
  }): AgentBlueprintRecord {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agents (id, name, description, system_prompt, is_builtin, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           system_prompt = excluded.system_prompt,
           updated_at = excluded.updated_at`,
      )
      .run(input.id, input.name, input.description, input.systemPrompt, now, now);
    return this.getAgent(input.id)!;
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
    if (stored && VALID_PROVIDERS.has(stored)) {
      return stored as ManagedProviderId;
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
        `SELECT provider_id, model, base_url, api_key,
                oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
                updated_at
         FROM provider_credentials`,
      )
      .all() as unknown as ProviderCredentialRow[];
  }

  private getRawCredentialRow(providerId: ManagedProviderId): ProviderCredentialRow | undefined {
    return this.db
      .prepare(
        `SELECT provider_id, model, base_url, api_key,
                oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
                updated_at
         FROM provider_credentials
         WHERE provider_id = ?`,
      )
      .get(providerId) as ProviderCredentialRow | undefined;
  }

  private collectRawSecrets(): string[] {
    const secrets: string[] = [];
    for (const row of this.listRawCredentialRows()) {
      for (const candidate of [row.api_key, row.oauth_access_token, row.oauth_refresh_token]) {
        if (typeof candidate === 'string') {
          const trimmed = candidate.trim();
          if (trimmed.length >= 6) {
            secrets.push(trimmed);
          }
        }
      }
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

  private getPreset(providerId: ManagedProviderId): ManagedProviderPreset {
    return PRESET_BY_ID.get(providerId) ?? DEFAULT_MANAGED_PROVIDER_PRESETS[0]!;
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

    for (const row of rows) {
      if (!VALID_PROVIDERS.has(row.provider_id)) continue;
      const pid = row.provider_id as ManagedProviderId;
      rowById.set(pid, row);

      const hasApiKey = Boolean(row.api_key && row.api_key.trim().length > 0);
      const masked = hasApiKey ? maskApiKey(row.api_key) : undefined;
      const oauthConnected = Boolean(
        row.oauth_access_token && row.oauth_access_token.trim().length > 0,
      );
      const summary: ManagedConfiguredProviderSummary = {
        ...(row.model ? { model: row.model } : {}),
        ...(row.base_url !== null && row.base_url !== undefined ? { baseUrl: row.base_url } : {}),
        hasApiKey,
        ...(masked ? { maskedApiKey: masked } : {}),
        oauthConnected,
        ...(oauthConnected && row.oauth_account_label
          ? { oauthAccountLabel: row.oauth_account_label }
          : {}),
      };
      configuredProviders[pid] = summary;
    }

    const activeRow = rowById.get(activeProvider);
    const hasApiKey = Boolean(activeRow?.api_key && activeRow.api_key.trim().length > 0);
    const maskedApiKey = hasApiKey ? maskApiKey(activeRow?.api_key) : undefined;
    const oauthConnected = Boolean(
      activeRow?.oauth_access_token && activeRow.oauth_access_token.trim().length > 0,
    );

    return {
      activeProvider,
      model: activeRow?.model?.trim() || activePreset.defaultModel,
      baseUrl:
        activeRow?.base_url !== null && activeRow?.base_url !== undefined
          ? activeRow.base_url
          : activePreset.defaultBaseUrl,
      effortMode,
      hasApiKey,
      ...(maskedApiKey ? { maskedApiKey } : {}),
      oauthConnected,
      ...(oauthConnected && activeRow?.oauth_account_label
        ? { oauthAccountLabel: activeRow.oauth_account_label }
        : {}),
      configuredProviders,
    };
  }

  /**
   * Checks whether the target (or active) provider has usable credentials configured.
   */
  isProviderConfigured(providerId?: ManagedProviderId): boolean {
    const pid = providerId ?? this.getActiveProviderId();
    const preset = this.getPreset(pid);
    const row = this.getRawCredentialRow(pid);

    if (preset.authKind === 'optional_key') {
      // Local servers (Ollama / LM Studio) do not require an API key once selected/saved
      return Boolean(row);
    }
    if (preset.authKind === 'oauth') {
      return Boolean(
        (row?.oauth_access_token && row.oauth_access_token.trim().length > 0) ||
          (row?.api_key && row.api_key.trim().length > 0),
      );
    }
    if (pid === 'custom') {
      return Boolean(
        row?.api_key &&
          row.api_key.trim().length > 0 &&
          row.base_url &&
          row.base_url.trim().length > 0,
      );
    }
    return Boolean(row?.api_key && row.api_key.trim().length > 0);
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

    const apiKey = row?.api_key && row.api_key.trim().length > 0 ? row.api_key.trim() : undefined;
    const oauth: StoredProviderOAuthToken | undefined =
      row?.oauth_access_token && row.oauth_access_token.trim().length > 0
        ? {
            accessToken: row.oauth_access_token.trim(),
            ...(row.oauth_refresh_token ? { refreshToken: row.oauth_refresh_token.trim() } : {}),
            ...(row.oauth_account_label ? { accountLabel: row.oauth_account_label } : {}),
            ...(typeof row.oauth_expires_at === 'number'
              ? { expiresAt: row.oauth_expires_at }
              : {}),
          }
        : undefined;

    return {
      provider: pid,
      authKind: preset.authKind,
      model: row?.model?.trim() || preset.defaultModel,
      baseUrl:
        row?.base_url !== null && row?.base_url !== undefined
          ? row.base_url
          : preset.defaultBaseUrl,
      effortMode,
      ...(apiKey ? { apiKey } : {}),
      ...(oauth ? { oauth } : {}),
    };
  }

  /**
   * Persists BYOK provider settings (activeProvider, model, baseUrl, apiKey, effortMode)
   * and returns the masked public projection.
   */
  updateProviderConfig(update: ManagedProviderConfigUpdate): ManagedProviderPublicConfig {
    this.runInSavepoint(() => {
      const now = Date.now();
      const targetProvider =
        update.provider ?? update.activeProvider ?? this.getActiveProviderId();

      if (!VALID_PROVIDERS.has(targetProvider)) {
        throw new Error(`Unsupported ManagedProviderId: ${String(targetProvider)}`);
      }

      if (update.activeProvider !== undefined) {
        if (!VALID_PROVIDERS.has(update.activeProvider)) {
          throw new Error(`Unsupported activeProvider: ${String(update.activeProvider)}`);
        }
        this.setSetting('active_provider', update.activeProvider);
      }

      if (update.effortMode !== undefined) {
        if (!VALID_EFFORT_MODES.has(update.effortMode)) {
          throw new Error(`Unsupported effortMode: ${String(update.effortMode)}`);
        }
        this.setSetting('effort_mode', update.effortMode);
      }

      const preset = this.getPreset(targetProvider);
      const existing = this.getRawCredentialRow(targetProvider);

      const hasCredentialPatch =
        update.provider !== undefined ||
        update.activeProvider !== undefined ||
        update.model !== undefined ||
        update.baseUrl !== undefined ||
        update.apiKey !== undefined ||
        update.clearApiKey === true;

      if (hasCredentialPatch) {
        const nextModel =
          update.model !== undefined
            ? update.model.trim() || preset.defaultModel
            : existing?.model ?? preset.defaultModel;
        const nextBaseUrl =
          update.baseUrl !== undefined
            ? update.baseUrl.trim()
            : existing?.base_url ?? preset.defaultBaseUrl;
        const nextApiKey =
          update.clearApiKey === true
            ? null
            : update.apiKey !== undefined
              ? update.apiKey.trim() || null
              : existing?.api_key ?? null;

        this.db
          .prepare(
            `INSERT INTO provider_credentials (
              provider_id, model, base_url, api_key,
              oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
              updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider_id) DO UPDATE SET
              model = excluded.model,
              base_url = excluded.base_url,
              api_key = excluded.api_key,
              updated_at = excluded.updated_at`,
          )
          .run(
            targetProvider,
            nextModel,
            nextBaseUrl,
            nextApiKey,
            existing?.oauth_access_token ?? null,
            existing?.oauth_refresh_token ?? null,
            existing?.oauth_account_label ?? null,
            existing?.oauth_expires_at ?? null,
            now,
          );
      }
    });

    this.hardenPermissions();
    return this.getPublicConfig();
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
    },
  ): ManagedProviderPublicConfig {
    if (!VALID_PROVIDERS.has(providerId)) {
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

      if (oauth.setActive !== false) {
        this.setSetting('active_provider', providerId);
      }

      this.db
        .prepare(
          `INSERT INTO provider_credentials (
            provider_id, model, base_url, api_key,
            oauth_access_token, oauth_refresh_token, oauth_account_label, oauth_expires_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider_id) DO UPDATE SET
            model = excluded.model,
            base_url = excluded.base_url,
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
          existing?.api_key ?? null,
          accessToken,
          oauth.refreshToken?.trim() || null,
          oauth.accountLabel?.trim() || null,
          typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt)
            ? Math.round(oauth.expiresAt)
            : null,
          now,
        );
    });

    this.hardenPermissions();
    return this.getPublicConfig();
  }

  clearOAuthCredentials(providerId: ManagedProviderId): ManagedProviderPublicConfig {
    if (!VALID_PROVIDERS.has(providerId)) {
      throw new Error(`Unsupported ManagedProviderId: ${String(providerId)}`);
    }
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
    this.hardenPermissions();
    return this.getPublicConfig();
  }

  private hydrateSessionRow(row: SessionRow): ManagedSessionSummary {
    let pendingQuestion: ManagedQuestionRequest | null | undefined;
    if (row.pending_question_json !== null) {
      try {
        pendingQuestion = JSON.parse(row.pending_question_json) as ManagedQuestionRequest;
      } catch {
        pendingQuestion = null;
      }
    }

    const summary: ManagedSessionSummary = {
      id: row.id,
      agentId: row.agent_id,
      title: row.title,
      status: (VALID_SESSION_STATUSES.has(row.status)
        ? row.status
        : 'idle') as ManagedSessionStatus,
      provider: (VALID_PROVIDERS.has(row.provider)
        ? row.provider
        : 'anthropic') as ManagedProviderId,
      model: row.model,
      ...(row.last_message_preview ? { lastMessagePreview: row.last_message_preview } : {}),
      ...(pendingQuestion !== undefined ? { pendingQuestion } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return summary;
  }

  private hydrateMessageRow(row: MessageRow): ManagedMessage {
    let toolTraces: ManagedToolTrace[] | undefined;
    if (row.tool_traces_json) {
      try {
        const parsed = JSON.parse(row.tool_traces_json);
        if (Array.isArray(parsed)) {
          toolTraces = parsed as ManagedToolTrace[];
        }
      } catch {
        toolTraces = undefined;
      }
    }

    const msg: ManagedMessage = {
      id: row.id,
      sessionId: row.session_id,
      role:
        row.role === 'user' || row.role === 'assistant' || row.role === 'system'
          ? row.role
          : 'assistant',
      text: row.text,
      ...(row.thought ? { thought: row.thought } : {}),
      ...(row.mode === 'prompt' || row.mode === 'steer' || row.mode === 'followup'
        ? { mode: row.mode }
        : {}),
      ...(toolTraces ? { toolTraces } : {}),
      createdAt: row.created_at,
      ...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
    };
    return msg;
  }

  createSession(input?: {
    id?: string;
    agentId?: string;
    title?: string;
    provider?: ManagedProviderId;
    model?: string;
    status?: ManagedSessionStatus;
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
    const title = input?.title?.trim() || 'New Session';
    const status = input?.status ?? 'idle';
    const now = Date.now();

    if (!this.getAgent(agentId)) {
      throw new Error(`Unknown agent blueprint "${agentId}"`);
    }

    this.runInSavepoint(() => {
      this.db
        .prepare(
          `INSERT INTO managed_sessions (
            id, agent_id, title, status, provider, model,
            last_message_preview, pending_question_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(id, agentId, title, status, provider, model, now, now);
      this.setSetting('active_session_id', id);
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
    const row = this.db
      .prepare(
        `SELECT id, agent_id, title, status, provider, model,
                last_message_preview, pending_question_json, created_at, updated_at
         FROM managed_sessions
         WHERE id = ?`,
      )
      .get(sessionId) as SessionRow | undefined;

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
            `SELECT id, agent_id, title, status, provider, model,
                    last_message_preview, pending_question_json, created_at, updated_at
             FROM managed_sessions
             WHERE agent_id = ?
             ORDER BY updated_at DESC, created_at DESC
             LIMIT ?`,
          )
          .all(options.agentId, limit) as unknown as SessionRow[])
      : (this.db
          .prepare(
            `SELECT id, agent_id, title, status, provider, model,
                    last_message_preview, pending_question_json, created_at, updated_at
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
        `SELECT id, agent_id, title, status, provider, model,
                last_message_preview, pending_question_json, created_at, updated_at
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
      lastMessagePreview?: string | null;
      pendingQuestion?: ManagedQuestionRequest | null;
      emitEvent?: boolean;
    },
  ): ManagedSessionSummary | null {
    const existing = this.db
      .prepare(
        `SELECT id, agent_id, title, status, provider, model,
                last_message_preview, pending_question_json, created_at, updated_at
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
          : JSON.stringify(patch.pendingQuestion);

    this.db
      .prepare(
        `UPDATE managed_sessions
         SET title = ?,
             status = ?,
             provider = ?,
             model = ?,
             last_message_preview = ?,
             pending_question_json = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextTitle,
        nextStatus,
        nextProvider,
        nextModel,
        nextPreview,
        nextPendingQuestionJson,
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

  deleteSession(sessionId: string): boolean {
    return this.runInSavepoint(() => {
      this.db.prepare('DELETE FROM managed_events WHERE session_id = ?').run(sessionId);
      const res = this.db.prepare('DELETE FROM managed_sessions WHERE id = ?').run(sessionId);
      if (this.getSetting('active_session_id') === sessionId) {
        this.setSetting('active_session_id', null);
      }
      return res.changes > 0;
    });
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
    return Number(res.changes);
  }

  appendMessage(input: {
    id?: string;
    sessionId: string;
    role: 'user' | 'assistant' | 'system';
    text: string;
    thought?: string;
    mode?: 'prompt' | 'steer' | 'followup';
    toolTraces?: ManagedToolTrace[];
    stopReason?: string;
    createdAt?: number;
  }): ManagedMessage {
    const id = input.id ?? `mmsg_${randomUUID().replaceAll('-', '')}`;
    const now = input.createdAt ?? Date.now();
    const safeText = this.scrubString(input.text);
    const safeThought = input.thought !== undefined ? this.scrubString(input.thought) : null;
    const toolTracesJson = input.toolTraces ? JSON.stringify(input.toolTraces) : null;

    this.runInSavepoint(() => {
      const session = this.db
        .prepare('SELECT id, title FROM managed_sessions WHERE id = ?')
        .get(input.sessionId) as { id: string; title: string } | undefined;

      if (!session) {
        throw new Error(`Managed session "${input.sessionId}" not found`);
      }

      this.db
        .prepare(
          `INSERT INTO managed_messages (
            id, session_id, role, text, thought, mode, tool_traces_json, stop_reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.sessionId,
          input.role,
          safeText,
          safeThought,
          input.mode ?? null,
          toolTracesJson,
          input.stopReason ?? null,
          now,
        );

      const preview = summarizePreview(safeText);
      const shouldAutoTitle =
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
               updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, preview || null, now, input.sessionId);
    });

    const row = this.db
      .prepare(
        `SELECT seq, id, session_id, role, text, thought, mode, tool_traces_json, stop_reason, created_at
         FROM managed_messages
         WHERE id = ?`,
      )
      .get(id) as unknown as MessageRow;

    return this.hydrateMessageRow(row);
  }

  updateMessage(
    messageId: string,
    patch: {
      text?: string;
      thought?: string | null;
      toolTraces?: ManagedToolTrace[] | null;
      stopReason?: string | null;
    },
  ): ManagedMessage | null {
    const existing = this.db
      .prepare(
        `SELECT seq, id, session_id, role, text, thought, mode, tool_traces_json, stop_reason, created_at
         FROM managed_messages
         WHERE id = ?`,
      )
      .get(messageId) as MessageRow | undefined;

    if (!existing) return null;

    const nextText = patch.text !== undefined ? this.scrubString(patch.text) : existing.text;
    const nextThought =
      patch.thought === undefined
        ? existing.thought
        : patch.thought === null
          ? null
          : this.scrubString(patch.thought);
    const nextToolTracesJson =
      patch.toolTraces === undefined
        ? existing.tool_traces_json
        : patch.toolTraces === null
          ? null
          : JSON.stringify(patch.toolTraces);
    const nextStopReason =
      patch.stopReason === undefined ? existing.stop_reason : patch.stopReason;
    const now = Date.now();

    this.runInSavepoint(() => {
      this.db
        .prepare(
          `UPDATE managed_messages
           SET text = ?, thought = ?, tool_traces_json = ?, stop_reason = ?
           WHERE id = ?`,
        )
        .run(nextText, nextThought, nextToolTracesJson, nextStopReason, messageId);

      const preview = summarizePreview(nextText);
      if (preview) {
        this.db
          .prepare(
            `UPDATE managed_sessions
             SET last_message_preview = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(preview, now, existing.session_id);
      }
    });

    const updatedRow = this.db
      .prepare(
        `SELECT seq, id, session_id, role, text, thought, mode, tool_traces_json, stop_reason, created_at
         FROM managed_messages
         WHERE id = ?`,
      )
      .get(messageId) as unknown as MessageRow;

    return this.hydrateMessageRow(updatedRow);
  }

  listMessages(sessionId: string): ManagedMessage[] {
    const rows = this.db
      .prepare(
        `SELECT seq, id, session_id, role, text, thought, mode, tool_traces_json, stop_reason, created_at
         FROM managed_messages
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as unknown as MessageRow[];

    return rows.map((row) => this.hydrateMessageRow(row));
  }

  private sanitizeEventPayload<T extends ManagedSessionEventInput>(input: T): T {
    const rawJson = JSON.stringify(input);
    const scrubbedJson = this.scrubString(rawJson);
    if (scrubbedJson === rawJson) return input;
    return JSON.parse(scrubbedJson) as T;
  }

  /**
   * Appends a monotonic `seq` event to `managed_events` and broadcasts to all in-process
   * SSE / pub-sub subscribers. Scrubs any raw stored API keys or OAuth tokens before persistence.
   */
  appendEvent(eventInput: ManagedSessionEventInput): ManagedSessionEvent {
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
    const res = this.db
      .prepare(
        `INSERT INTO managed_events (session_id, type, payload_json, timestamp)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sessionId, type, payloadJson, timestamp);

    const seq = Number(res.lastInsertRowid);
    const fullEvent = {
      ...restPayload,
      type,
      seq,
      sessionId,
      timestamp,
    } as ManagedSessionEvent;

    this.emitter.emit('event', fullEvent);
    this.emitter.emit(`session:${sessionId}`, fullEvent);
    return fullEvent;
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
      return {
        ...rest,
        type: row.type,
        seq: row.seq,
        sessionId: row.session_id,
        timestamp: row.timestamp,
      } as ManagedSessionEvent;
    });
  }

  getLatestEventSeq(sessionId?: string): number {
    const row = sessionId
      ? (this.db
          .prepare('SELECT MAX(seq) AS max_seq FROM managed_events WHERE session_id = ?')
          .get(sessionId) as { max_seq: number | null } | undefined)
      : (this.db
          .prepare('SELECT MAX(seq) AS max_seq FROM managed_events')
          .get() as { max_seq: number | null } | undefined);

    return row?.max_seq ?? 0;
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

  getStatusResponse(recentLimit = 20): ManagedAgentStatusResponse {
    const config = this.getPublicConfig();
    return {
      ok: true,
      configured: this.isProviderConfigured(config.activeProvider),
      config,
      activeSession: this.getActiveSession(),
      recentSessions: this.listSessions({ limit: recentLimit }),
    };
  }

  close(): void {
    if (this.closed) return;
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
