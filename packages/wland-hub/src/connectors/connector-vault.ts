import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecretText } from '../redaction.js';

export type BuiltinConnectorId = 'github' | 'slack' | 'telegram';
export type ExternalMcpConnectorId = `mcp:${string}`;
export type ConnectorId = BuiltinConnectorId | ExternalMcpConnectorId;

export type ExternalMcpTransport = 'stdio' | 'streamable-http' | 'sse';
export type ExternalMcpConnectionState = 'connected' | 'connecting' | 'disconnected' | 'error';

export interface ExternalMcpServerSecrets {
  env?: Record<string, string>;
  bearerToken?: string;
  headers?: Record<string, string>;
}

export interface ExternalMcpServerRuntimeState {
  state: ExternalMcpConnectionState;
  connected: boolean;
  toolCount: number;
  lastError: string | null;
  lastConnectedAt: number | null;
  latencyMs: number | null;
  warnings: string[];
}

export interface PersistedExternalMcpServerConfig {
  id: string;
  slug: string;
  name: string;
  transport: ExternalMcpTransport;
  enabled: boolean;
  requireApprovalForWrites: boolean;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  envKeys: string[];
  hasBearerToken: boolean;
  headerKeys: string[];
  createdAt: number;
  updatedAt: number;
}

export interface ExternalMcpServerPublicStatus
  extends PersistedExternalMcpServerConfig,
    ExternalMcpServerRuntimeState {}

export interface UpsertExternalMcpServerInput {
  id?: string;
  name: string;
  slug?: string;
  transport: ExternalMcpTransport;
  enabled?: boolean;
  requireApprovalForWrites?: boolean;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  url?: string;
  secrets?: ExternalMcpServerSecrets;
  /** When true on update, replaces existing secrets instead of merging/preserving omitted ones. */
  replaceSecrets?: boolean;
}

export type ConnectorActorType = 'agent';

export interface BotGitAuthor {
  name: string;
  email: string;
}

export interface ConnectorRuntimeHealth {
  lastError: string | null;
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  consecutiveErrors: number;
  dispatchErrorCount: number;
}

export interface GitHubConnectorPublicStatus extends ConnectorRuntimeHealth {
  id: 'github';
  connected: boolean;
  actorType: ConnectorActorType;
  identityLabel: string | null;
  appId: number | null;
  appSlug: string | null;
  htmlUrl: string | null;
  gitAuthor: BotGitAuthor | null;
  installationId: number | null;
  allowedRepos: string[];
  etagPollerEnabled: boolean;
  autoTriageMentions: boolean;
  processedMentionIds: string[];
  lastEtag: string | null;
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

export interface SlackConnectorPublicStatus extends ConnectorRuntimeHealth {
  id: 'slack';
  connected: boolean;
  actorType: ConnectorActorType;
  identityLabel: string | null;
  botUserId: string | null;
  teamName: string | null;
  socketConnected: boolean;
  allowedChannels: string[];
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

export interface TelegramConnectorPublicStatus extends ConnectorRuntimeHealth {
  id: 'telegram';
  connected: boolean;
  actorType: ConnectorActorType;
  identityLabel: string | null;
  botUsername: string | null;
  botId: number | null;
  allowedChatIds: string[];
  pollingActive: boolean;
  lastUpdateOffset: number;
  pairingCodeExpiresAt: number | null;
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

export interface ConnectorApprovalPolicy {
  requireApprovalForMergePr: boolean;
  requireApprovalForPushBranch: boolean;
  requireApprovalForUninvitedChannel: boolean;
  requireApprovalForAllWrites: boolean;
}

export interface ConnectorPublicSnapshot {
  github: GitHubConnectorPublicStatus;
  slack: SlackConnectorPublicStatus;
  telegram: TelegramConnectorPublicStatus;
  policy: ConnectorApprovalPolicy;
  mcpServers: ExternalMcpServerPublicStatus[];
}

export interface GitHubConnectorSecrets {
  pem: string;
  clientId?: string;
  clientSecret?: string;
  webhookSecret?: string;
}

export interface SlackConnectorSecrets {
  xappToken: string;
  xoxbToken: string;
}

export interface TelegramConnectorSecrets {
  botToken: string;
}

interface SealedConnectorSecrets {
  github: GitHubConnectorSecrets | null;
  slack: SlackConnectorSecrets | null;
}

interface AesGcmSealedBox {
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ciphertext: string;
}

type PersistedGitHubStatus = Omit<GitHubConnectorPublicStatus, keyof ConnectorRuntimeHealth>;
type PersistedSlackStatus = Omit<SlackConnectorPublicStatus, keyof ConnectorRuntimeHealth>;
type PersistedTelegramStatus = Omit<TelegramConnectorPublicStatus, keyof ConnectorRuntimeHealth>;

interface PersistedConnectorSnapshot {
  github: PersistedGitHubStatus;
  slack: PersistedSlackStatus;
  telegram: PersistedTelegramStatus;
  policy: ConnectorApprovalPolicy;
}

interface PersistedVaultEnvelope {
  version: 1;
  updatedAt: number;
  metadata: PersistedConnectorSnapshot;
  sealed: AesGcmSealedBox;
  sealedTelegram?: AesGcmSealedBox | null;
  mcpServers?: PersistedExternalMcpServerConfig[];
  sealedMcp?: AesGcmSealedBox | null;
}

export interface HostConnectorVaultOptions {
  /** Host data directory (`<dataDir>/connectors/vault.enc.json`). If omitted, operates strictly in memory. */
  dataDir?: string;
  /** Optional explicit 32-byte master key or secret string; otherwise reads `HI0_VAULT_MASTER_KEY` or `<dataDir>/connectors/vault.key` (`0600`). */
  masterKey?: Buffer | string;
}

const VAULT_AAD_PREFIX = 'hi0-connector-vault:v1:';
export const TELEGRAM_SECRET_AAD = 'connector:telegram';
export const MCP_SECRET_AAD = 'connector:mcp';
const MAX_PROCESSED_MENTION_IDS = 128;

function createDefaultMcpRuntimeState(): ExternalMcpServerRuntimeState {
  return {
    state: 'disconnected',
    connected: false,
    toolCount: 0,
    lastError: null,
    lastConnectedAt: null,
    latencyMs: null,
    warnings: [],
  };
}

export function normalizeExternalMcpSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'mcp_server';
}

function sanitizeStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== 'string') continue;
    out[key] = v;
  }
  return out;
}

function sanitizeExternalMcpSecrets(raw: unknown): ExternalMcpServerSecrets | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const env = sanitizeStringRecord(obj.env);
  const headers = sanitizeStringRecord(obj.headers);
  const bearerToken =
    typeof obj.bearerToken === 'string' && obj.bearerToken.trim().length > 0
      ? obj.bearerToken.trim()
      : undefined;
  if (
    Object.keys(env).length === 0 &&
    Object.keys(headers).length === 0 &&
    bearerToken === undefined
  ) {
    return null;
  }
  return {
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

function normalizePersistedExternalMcpServer(
  raw: unknown,
  secrets: ExternalMcpServerSecrets | null,
): PersistedExternalMcpServerConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const transport =
    obj.transport === 'stdio' || obj.transport === 'streamable-http' || obj.transport === 'sse'
      ? obj.transport
      : null;
  if (!id || !name || !transport) return null;
  const slug = normalizeExternalMcpSlug(
    typeof obj.slug === 'string' && obj.slug.trim() ? obj.slug : name,
  );
  const args = Array.isArray(obj.args)
    ? obj.args.filter((item): item is string => typeof item === 'string')
    : undefined;
  const command = typeof obj.command === 'string' && obj.command.trim() ? obj.command.trim() : undefined;
  const cwd = typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : undefined;
  const url = typeof obj.url === 'string' && obj.url.trim() ? obj.url.trim() : undefined;
  const now = Date.now();
  return {
    id,
    slug,
    name,
    transport,
    enabled: obj.enabled !== false,
    requireApprovalForWrites: obj.requireApprovalForWrites !== false,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(url !== undefined ? { url } : {}),
    envKeys: secrets?.env ? Object.keys(secrets.env).sort() : [],
    hasBearerToken: Boolean(secrets?.bearerToken),
    headerKeys: secrets?.headers ? Object.keys(secrets.headers).sort() : [],
    createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : now,
  };
}

function createDefaultRuntimeHealth(): ConnectorRuntimeHealth {
  return {
    lastError: null,
    lastErrorCode: null,
    lastErrorAt: null,
    consecutiveErrors: 0,
    dispatchErrorCount: 0,
  };
}

function stripRuntimeHealth<T extends Record<string, unknown>>(
  status: T,
): Omit<T, keyof ConnectorRuntimeHealth> {
  const {
    lastError: _lastError,
    lastErrorCode: _lastErrorCode,
    lastErrorAt: _lastErrorAt,
    consecutiveErrors: _consecutiveErrors,
    dispatchErrorCount: _dispatchErrorCount,
    ...rest
  } = status;
  return rest;
}

function createDefaultGitHubStatus(): PersistedGitHubStatus {
  return {
    id: 'github',
    connected: false,
    actorType: 'agent',
    identityLabel: null,
    appId: null,
    appSlug: null,
    htmlUrl: null,
    gitAuthor: null,
    installationId: null,
    allowedRepos: [],
    etagPollerEnabled: false,
    autoTriageMentions: false,
    processedMentionIds: [],
    lastEtag: null,
    lastVerifiedAt: null,
    updatedAt: null,
  };
}

function createDefaultSlackStatus(): PersistedSlackStatus {
  return {
    id: 'slack',
    connected: false,
    actorType: 'agent',
    identityLabel: null,
    botUserId: null,
    teamName: null,
    socketConnected: false,
    allowedChannels: [],
    lastVerifiedAt: null,
    updatedAt: null,
  };
}

function createDefaultTelegramStatus(): PersistedTelegramStatus {
  return {
    id: 'telegram',
    connected: false,
    actorType: 'agent',
    identityLabel: null,
    botUsername: null,
    botId: null,
    allowedChatIds: [],
    pollingActive: false,
    lastUpdateOffset: 0,
    pairingCodeExpiresAt: null,
    lastVerifiedAt: null,
    updatedAt: null,
  };
}

function createDefaultApprovalPolicy(): ConnectorApprovalPolicy {
  return {
    requireApprovalForMergePr: true,
    requireApprovalForPushBranch: true,
    requireApprovalForUninvitedChannel: true,
    requireApprovalForAllWrites: false,
  };
}

export function normalizeAllowlistRepos(repos: readonly string[] | undefined): string[] {
  if (!repos || repos.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of repos) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');
    if (!cleaned) continue;
    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length !== 2) continue;
    const owner = parts[0]!.trim();
    const repo = parts[1]!.trim();
    if (!owner || !repo) continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^(\*|[A-Za-z0-9_.-]+)$/.test(repo)) {
      continue;
    }
    const key = `${owner.toLowerCase()}/${repo.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${owner}/${repo}`);
  }
  return out;
}

export function normalizeAllowlistChannels(channels: readonly string[] | undefined): string[] {
  if (!channels || channels.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of channels) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replace(/^#/, '');
    if (!cleaned) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeAllowlistChatIds(
  chatIds: readonly (string | number)[] | undefined,
): string[] {
  if (!chatIds || chatIds.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of chatIds) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const cleaned = String(raw).trim();
    if (!cleaned || cleaned === '0' || cleaned === '-0') continue;
    if (!/^-?\d{1,20}$/.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeProcessedMentionIds(
  ids: readonly string[] | undefined,
  maxItems = MAX_PROCESSED_MENTION_IDS,
): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    deduped.push(cleaned);
  }
  if (deduped.length <= maxItems) return deduped;
  return deduped.slice(deduped.length - maxItems);
}

export function buildBotGitAuthor(appId: number, appSlug: string): BotGitAuthor {
  const slug = appSlug.trim().replace(/\[bot\]$/i, '');
  return {
    name: `${slug}[bot]`,
    email: `${appId}+${slug}[bot]@users.noreply.github.com`,
  };
}

function stableMetadataAad(metadata: PersistedConnectorSnapshot): Buffer {
  // Exclude transient runtime flags (`socketConnected`, `pollingActive`, `pairingCodeExpiresAt`,
  // and in-memory error telemetry) from AAD so live runtime transitions never re-seal disk secrets.
  const persistedMeta: PersistedConnectorSnapshot = {
    github: {
      ...stripRuntimeHealth(metadata.github as unknown as Record<string, unknown>),
      allowedRepos: [...metadata.github.allowedRepos],
      processedMentionIds: [...metadata.github.processedMentionIds],
    } as PersistedGitHubStatus,
    slack: {
      ...stripRuntimeHealth(metadata.slack as unknown as Record<string, unknown>),
      socketConnected: false,
    } as PersistedSlackStatus,
    telegram: {
      ...stripRuntimeHealth(metadata.telegram as unknown as Record<string, unknown>),
      pollingActive: false,
      pairingCodeExpiresAt: null,
      allowedChatIds: [...metadata.telegram.allowedChatIds],
    } as PersistedTelegramStatus,
    policy: { ...metadata.policy },
  };
  return Buffer.from(`${VAULT_AAD_PREFIX}${JSON.stringify(persistedMeta)}`, 'utf8');
}

function legacyPhase1MetadataAad(rawMeta: Partial<PersistedConnectorSnapshot>): Buffer {
  const {
    autoTriageMentions: _autoTriage,
    processedMentionIds: _processedIds,
    ...legacyDefaultGitHub
  } = createDefaultGitHubStatus();
  const legacyGitHub = {
    ...legacyDefaultGitHub,
    ...(rawMeta.github ?? {}),
    id: 'github' as const,
    actorType: 'agent' as const,
    allowedRepos: normalizeAllowlistRepos(rawMeta.github?.allowedRepos),
  };
  delete (legacyGitHub as Record<string, unknown>).autoTriageMentions;
  delete (legacyGitHub as Record<string, unknown>).processedMentionIds;
  const legacySlack = {
    ...createDefaultSlackStatus(),
    ...(rawMeta.slack ?? {}),
    id: 'slack' as const,
    actorType: 'agent' as const,
    socketConnected: false,
    allowedChannels: normalizeAllowlistChannels(rawMeta.slack?.allowedChannels),
  };
  const legacyPolicy = {
    ...createDefaultApprovalPolicy(),
    ...(rawMeta.policy ?? {}),
  };
  return Buffer.from(
    `${VAULT_AAD_PREFIX}${JSON.stringify({
      github: legacyGitHub,
      slack: legacySlack,
      policy: legacyPolicy,
    })}`,
    'utf8',
  );
}

function deriveMasterKeyBytes(raw: Buffer | string): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw.length === 32 ? Buffer.from(raw) : createHash('sha256').update(raw).digest();
  }
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

function safeChmod(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Best-effort POSIX permission hardening
  }
}

function writeAtomic0600(filePath: string, content: string | Buffer): void {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    safeChmod(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    safeChmod(filePath, 0o600);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Host-Only AES-256-GCM Connector Vault (`<dataDir>/connectors/vault.enc.json`).
 *
 * Security invariants:
 * - Directory created with `0700`; master key file (`vault.key`) and encrypted vault (`vault.enc.json`) written with `0600`.
 * - Never triggers interactive macOS Keychain GUI prompts (`HI0_VAULT_MASTER_KEY` env override or `0600` keyfile fallback).
 * - Separates public connector metadata projections from AES-256-GCM encrypted secrets (`.pem`, `xapp-`, `xoxb-`, `webhookSecret`, Telegram `botToken` sealed with AAD `'connector:telegram'`).
 * - Never exposes raw secrets over `getPublicSnapshot()` or any status API.
 */
export class HostConnectorVault {
  private readonly connectorsDir: string | null;
  private readonly vaultFilePath: string | null;
  private readonly keyFilePath: string | null;
  private readonly masterKey: Buffer;

  private metadata: PersistedConnectorSnapshot = {
    github: createDefaultGitHubStatus(),
    slack: createDefaultSlackStatus(),
    telegram: createDefaultTelegramStatus(),
    policy: createDefaultApprovalPolicy(),
  };

  private secrets: SealedConnectorSecrets = {
    github: null,
    slack: null,
  };

  private telegramSecrets: TelegramConnectorSecrets | null = null;
  private mcpServers = new Map<string, PersistedExternalMcpServerConfig>();
  private mcpSecrets = new Map<string, ExternalMcpServerSecrets>();
  private mcpRuntimeStates = new Map<string, ExternalMcpServerRuntimeState>();

  private runtimeSlackSocketConnected = false;
  private runtimeTelegramPollingActive = false;
  private runtimeTelegramPairingExpiresAt: number | null = null;
  private runtimeHealth: Record<BuiltinConnectorId, ConnectorRuntimeHealth> = {
    github: createDefaultRuntimeHealth(),
    slack: createDefaultRuntimeHealth(),
    telegram: createDefaultRuntimeHealth(),
  };
  private mcpRuntimeHealth = new Map<string, ConnectorRuntimeHealth>();

  constructor(options: HostConnectorVaultOptions = {}) {
    if (options.dataDir && options.dataDir.trim()) {
      const dir = join(resolve(options.dataDir), 'connectors');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      safeChmod(dir, 0o700);
      this.connectorsDir = dir;
      this.vaultFilePath = join(dir, 'vault.enc.json');
      this.keyFilePath = join(dir, 'vault.key');
    } else {
      this.connectorsDir = null;
      this.vaultFilePath = null;
      this.keyFilePath = null;
    }

    this.masterKey = this.resolveOrCreateMasterKey(options.masterKey);
    this.loadFromDisk();
  }

  getVaultPaths(): {
    connectorsDir: string | null;
    vaultFilePath: string | null;
    keyFilePath: string | null;
  } {
    return {
      connectorsDir: this.connectorsDir,
      vaultFilePath: this.vaultFilePath,
      keyFilePath: this.keyFilePath,
    };
  }

  private resolveOrCreateMasterKey(explicitKey?: Buffer | string): Buffer {
    if (explicitKey !== undefined) {
      if (typeof explicitKey === 'string' && !explicitKey.trim()) {
        throw new Error('Explicit masterKey cannot be empty.');
      }
      return deriveMasterKeyBytes(explicitKey);
    }

    const envKey = process.env.HI0_VAULT_MASTER_KEY?.trim() ?? '';
    if (envKey.length > 0) {
      return deriveMasterKeyBytes(envKey);
    }

    if (this.keyFilePath) {
      if (existsSync(this.keyFilePath)) {
        safeChmod(this.keyFilePath, 0o600);
        const existingHex = readFileSync(this.keyFilePath, 'utf8').trim();
        if (existingHex.length >= 32) {
          return deriveMasterKeyBytes(existingHex);
        }
      }
      const fresh = randomBytes(32);
      writeAtomic0600(this.keyFilePath, `${fresh.toString('hex')}\n`);
      return fresh;
    }

    return randomBytes(32);
  }

  private sealBox(plaintextJson: string, aad: Buffer): AesGcmSealedBox {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(plaintextJson, 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  private unsealBox(sealed: AesGcmSealedBox, aad: Buffer): string {
    if (sealed.alg !== 'aes-256-gcm') {
      throw new Error(`Unsupported connector vault cipher: ${String(sealed.alg)}`);
    }
    const iv = Buffer.from(sealed.iv, 'base64');
    const tag = Buffer.from(sealed.tag, 'base64');
    const ciphertext = Buffer.from(sealed.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    try {
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch {
      throw new Error(
        'HostConnectorVault authentication failed: tampered metadata/ciphertext or wrong master key.',
      );
    }
  }

  private sealSecrets(secrets: SealedConnectorSecrets, aad: Buffer): AesGcmSealedBox {
    return this.sealBox(JSON.stringify(secrets), aad);
  }

  private unsealSecrets(sealed: AesGcmSealedBox, aad: Buffer): SealedConnectorSecrets {
    const raw = this.unsealBox(sealed, aad);
    const parsed = JSON.parse(raw) as Partial<SealedConnectorSecrets>;
    return {
      github: parsed.github && typeof parsed.github.pem === 'string' ? { ...parsed.github } : null,
      slack:
        parsed.slack &&
        typeof parsed.slack.xappToken === 'string' &&
        typeof parsed.slack.xoxbToken === 'string'
          ? { ...parsed.slack }
          : null,
    };
  }

  private sealTelegramSecretBox(secrets: TelegramConnectorSecrets | null): AesGcmSealedBox | null {
    if (!secrets || !secrets.botToken) return null;
    return this.sealBox(
      JSON.stringify({ botToken: secrets.botToken }),
      Buffer.from(TELEGRAM_SECRET_AAD, 'utf8'),
    );
  }

  private unsealTelegramSecretBox(
    sealed: AesGcmSealedBox | null | undefined,
  ): TelegramConnectorSecrets | null {
    if (!sealed) return null;
    const raw = this.unsealBox(sealed, Buffer.from(TELEGRAM_SECRET_AAD, 'utf8'));
    const parsed = JSON.parse(raw) as Partial<TelegramConnectorSecrets>;
    if (typeof parsed.botToken === 'string' && parsed.botToken.trim()) {
      return { botToken: parsed.botToken.trim() };
    }
    return null;
  }

  private sealMcpSecretBox(): AesGcmSealedBox | null {
    if (this.mcpSecrets.size === 0) return null;
    const payload: Record<string, ExternalMcpServerSecrets> = {};
    for (const [id, secret] of this.mcpSecrets.entries()) {
      payload[id] = secret;
    }
    return this.sealBox(JSON.stringify(payload), Buffer.from(MCP_SECRET_AAD, 'utf8'));
  }

  private unsealMcpSecretBox(
    sealed: AesGcmSealedBox | null | undefined,
  ): Map<string, ExternalMcpServerSecrets> {
    const out = new Map<string, ExternalMcpServerSecrets>();
    if (!sealed) return out;
    const raw = this.unsealBox(sealed, Buffer.from(MCP_SECRET_AAD, 'utf8'));
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;
    for (const [id, rawSecret] of Object.entries(parsed)) {
      const cleanId = id.trim();
      if (!cleanId) continue;
      const sanitized = sanitizeExternalMcpSecrets(rawSecret);
      if (sanitized) {
        out.set(cleanId, sanitized);
      }
    }
    return out;
  }

  private loadFromDisk(): void {
    if (!this.vaultFilePath || !existsSync(this.vaultFilePath)) {
      return;
    }
    safeChmod(this.vaultFilePath, 0o600);
    const rawText = readFileSync(this.vaultFilePath, 'utf8');
    const envelope = JSON.parse(rawText) as PersistedVaultEnvelope;
    if (!envelope || envelope.version !== 1 || !envelope.metadata || !envelope.sealed) {
      throw new Error('Malformed HostConnectorVault envelope.');
    }

    const rawMeta = envelope.metadata as Partial<PersistedConnectorSnapshot>;
    const hasPhase2Metadata = 'telegram' in rawMeta && Boolean(rawMeta.telegram);

    const meta: PersistedConnectorSnapshot = {
      github: {
        ...createDefaultGitHubStatus(),
        ...stripRuntimeHealth((rawMeta.github ?? {}) as Record<string, unknown>),
        id: 'github',
        actorType: 'agent',
        allowedRepos: normalizeAllowlistRepos(rawMeta.github?.allowedRepos),
        autoTriageMentions: Boolean(rawMeta.github?.autoTriageMentions),
        processedMentionIds: normalizeProcessedMentionIds(rawMeta.github?.processedMentionIds),
      },
      slack: {
        ...createDefaultSlackStatus(),
        ...stripRuntimeHealth((rawMeta.slack ?? {}) as Record<string, unknown>),
        id: 'slack',
        actorType: 'agent',
        socketConnected: false,
        allowedChannels: normalizeAllowlistChannels(rawMeta.slack?.allowedChannels),
      },
      telegram: {
        ...createDefaultTelegramStatus(),
        ...stripRuntimeHealth((rawMeta.telegram ?? {}) as Record<string, unknown>),
        id: 'telegram',
        actorType: 'agent',
        pollingActive: false,
        pairingCodeExpiresAt: null,
        lastUpdateOffset:
          typeof rawMeta.telegram?.lastUpdateOffset === 'number' &&
          Number.isInteger(rawMeta.telegram.lastUpdateOffset) &&
          rawMeta.telegram.lastUpdateOffset >= 0
            ? rawMeta.telegram.lastUpdateOffset
            : 0,
        allowedChatIds: normalizeAllowlistChatIds(rawMeta.telegram?.allowedChatIds),
      },
      policy: {
        ...createDefaultApprovalPolicy(),
        ...rawMeta.policy,
      },
    };

    const aad = hasPhase2Metadata ? stableMetadataAad(meta) : legacyPhase1MetadataAad(rawMeta);
    const unsealed = this.unsealSecrets(envelope.sealed, aad);
    const unsealedTelegram = this.unsealTelegramSecretBox(envelope.sealedTelegram);
    const unsealedMcpSecrets = this.unsealMcpSecretBox(envelope.sealedMcp);

    // Reconcile `connected` truth strictly with sealed secret presence
    meta.github.connected = Boolean(
      unsealed.github?.pem && meta.github.appId && meta.github.appSlug,
    );
    meta.slack.connected = Boolean(unsealed.slack?.xappToken && unsealed.slack?.xoxbToken);
    meta.telegram.connected = Boolean(unsealedTelegram?.botToken);

    this.metadata = meta;
    this.secrets = unsealed;
    this.telegramSecrets = unsealedTelegram;
    this.mcpServers.clear();
    this.mcpSecrets.clear();
    this.mcpRuntimeStates.clear();
    if (Array.isArray(envelope.mcpServers)) {
      for (const rawServer of envelope.mcpServers) {
        const rawId =
          rawServer && typeof rawServer === 'object' && typeof rawServer.id === 'string'
            ? rawServer.id.trim()
            : '';
        const serverSecrets = rawId ? unsealedMcpSecrets.get(rawId) ?? null : null;
        const normalized = normalizePersistedExternalMcpServer(rawServer, serverSecrets);
        if (!normalized) continue;
        this.mcpServers.set(normalized.id, normalized);
        if (serverSecrets) {
          this.mcpSecrets.set(normalized.id, serverSecrets);
        }
        this.mcpRuntimeStates.set(normalized.id, createDefaultMcpRuntimeState());
      }
    }
  }

  private persistToDisk(): void {
    if (!this.vaultFilePath) return;
    const persistedMetadata: PersistedConnectorSnapshot = {
      github: {
        ...this.metadata.github,
        allowedRepos: [...this.metadata.github.allowedRepos],
        processedMentionIds: [...this.metadata.github.processedMentionIds],
        gitAuthor: this.metadata.github.gitAuthor ? { ...this.metadata.github.gitAuthor } : null,
      },
      slack: {
        ...this.metadata.slack,
        socketConnected: false,
        allowedChannels: [...this.metadata.slack.allowedChannels],
      },
      telegram: {
        ...this.metadata.telegram,
        pollingActive: false,
        pairingCodeExpiresAt: null,
        allowedChatIds: [...this.metadata.telegram.allowedChatIds],
      },
      policy: { ...this.metadata.policy },
    };
    const aad = stableMetadataAad(persistedMetadata);
    const mcpServersList = Array.from(this.mcpServers.values()).map((srv) => ({
      ...srv,
      ...(srv.args ? { args: [...srv.args] } : {}),
      envKeys: [...srv.envKeys],
      headerKeys: [...srv.headerKeys],
    }));
    const envelope: PersistedVaultEnvelope = {
      version: 1,
      updatedAt: Date.now(),
      metadata: persistedMetadata,
      sealed: this.sealSecrets(this.secrets, aad),
      sealedTelegram: this.sealTelegramSecretBox(this.telegramSecrets),
      ...(mcpServersList.length > 0 ? { mcpServers: mcpServersList } : {}),
      ...(this.mcpSecrets.size > 0 ? { sealedMcp: this.sealMcpSecretBox() } : {}),
    };
    writeAtomic0600(this.vaultFilePath, `${JSON.stringify(envelope, null, 2)}\n`);
  }

  /**
   * Records a redacted runtime connector error strictly in memory (never written to disk).
   */
  recordRuntimeError(
    connector: ConnectorId,
    input: {
      code: string;
      message: string;
      isDispatch?: boolean;
      timestamp?: number;
    },
  ): ConnectorRuntimeHealth {
    const isBuiltin = connector === 'github' || connector === 'slack' || connector === 'telegram';
    const cur = isBuiltin
      ? this.runtimeHealth[connector]
      : (this.mcpRuntimeHealth.get(connector) ?? createDefaultRuntimeHealth());
    const safeMessage = redactSecretText(input.message.trim() || 'Unknown connector error');
    const safeCode = input.code.trim() || 'CONNECTOR_ERROR';
    const next: ConnectorRuntimeHealth = {
      lastError: safeMessage,
      lastErrorCode: safeCode,
      lastErrorAt:
        typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
          ? input.timestamp
          : Date.now(),
      consecutiveErrors: cur.consecutiveErrors + 1,
      dispatchErrorCount: cur.dispatchErrorCount + (input.isDispatch ? 1 : 0),
    };
    if (isBuiltin) {
      this.runtimeHealth[connector] = next;
    } else {
      this.mcpRuntimeHealth.set(connector, next);
    }
    return { ...next };
  }

  /**
   * Resets `consecutiveErrors` after a healthy runtime operation without erasing historical error metadata.
   */
  clearRuntimeConsecutiveErrors(connector: ConnectorId): void {
    if (connector === 'github' || connector === 'slack' || connector === 'telegram') {
      this.runtimeHealth[connector].consecutiveErrors = 0;
      return;
    }
    const cur = this.mcpRuntimeHealth.get(connector);
    if (cur) {
      cur.consecutiveErrors = 0;
    }
  }

  /**
   * Returns a deep-cloned public status snapshot containing ZERO raw secrets.
   */
  getPublicSnapshot(): ConnectorPublicSnapshot {
    return {
      github: {
        ...this.metadata.github,
        ...this.runtimeHealth.github,
        gitAuthor: this.metadata.github.gitAuthor ? { ...this.metadata.github.gitAuthor } : null,
        allowedRepos: [...this.metadata.github.allowedRepos],
        processedMentionIds: [...this.metadata.github.processedMentionIds],
      },
      slack: {
        ...this.metadata.slack,
        ...this.runtimeHealth.slack,
        socketConnected: this.runtimeSlackSocketConnected,
        allowedChannels: [...this.metadata.slack.allowedChannels],
      },
      telegram: {
        ...this.metadata.telegram,
        ...this.runtimeHealth.telegram,
        pollingActive: this.runtimeTelegramPollingActive,
        pairingCodeExpiresAt: this.runtimeTelegramPairingExpiresAt,
        allowedChatIds: [...this.metadata.telegram.allowedChatIds],
      },
      policy: {
        ...this.metadata.policy,
      },
      mcpServers: this.listExternalMcpServers(),
    };
  }

  getGitHubSecrets(): GitHubConnectorSecrets | null {
    if (!this.secrets.github) return null;
    return { ...this.secrets.github };
  }

  setGitHubConnection(input: {
    appId: number;
    appSlug: string;
    htmlUrl?: string | null;
    installationId?: number | null;
    allowedRepos?: readonly string[];
    etagPollerEnabled?: boolean;
    autoTriageMentions?: boolean;
    secrets: GitHubConnectorSecrets;
    verifiedAt?: number | null;
  }): GitHubConnectorPublicStatus {
    const cleanSlug = input.appSlug.trim().replace(/\[bot\]$/i, '');
    if (!Number.isInteger(input.appId) || input.appId <= 0) {
      throw new Error('Valid positive integer GitHub App ID is required.');
    }
    if (!cleanSlug) {
      throw new Error('GitHub App slug is required.');
    }
    const pem = input.secrets.pem.trim();
    if (!pem.includes('PRIVATE KEY-----')) {
      throw new Error('Valid PEM RSA private key is required.');
    }
    const now = Date.now();
    const gitAuthor = buildBotGitAuthor(input.appId, cleanSlug);
    const allowedRepos =
      input.allowedRepos !== undefined
        ? normalizeAllowlistRepos(input.allowedRepos)
        : this.metadata.github.allowedRepos;

    this.secrets.github = {
      pem,
      ...(input.secrets.clientId ? { clientId: input.secrets.clientId.trim() } : {}),
      ...(input.secrets.clientSecret ? { clientSecret: input.secrets.clientSecret.trim() } : {}),
      ...(input.secrets.webhookSecret ? { webhookSecret: input.secrets.webhookSecret.trim() } : {}),
    };

    const autoTriageMentions =
      input.autoTriageMentions !== undefined
        ? Boolean(input.autoTriageMentions)
        : this.metadata.github.autoTriageMentions;

    this.metadata.github = {
      id: 'github',
      connected: true,
      actorType: 'agent',
      identityLabel: `${cleanSlug}[bot]`,
      appId: input.appId,
      appSlug: cleanSlug,
      htmlUrl: input.htmlUrl !== undefined ? input.htmlUrl : this.metadata.github.htmlUrl,
      gitAuthor,
      installationId:
        input.installationId !== undefined
          ? input.installationId
          : this.metadata.github.installationId,
      allowedRepos,
      etagPollerEnabled:
        input.etagPollerEnabled !== undefined
          ? Boolean(input.etagPollerEnabled)
          : autoTriageMentions || this.metadata.github.etagPollerEnabled,
      autoTriageMentions,
      processedMentionIds: [...this.metadata.github.processedMentionIds],
      lastEtag: null,
      lastVerifiedAt: input.verifiedAt !== undefined ? input.verifiedAt : now,
      updatedAt: now,
    };

    this.runtimeHealth.github = createDefaultRuntimeHealth();
    this.persistToDisk();
    return this.getPublicSnapshot().github;
  }

  updateGitHubMetadata(
    patch: Partial<
      Pick<
        GitHubConnectorPublicStatus,
        | 'allowedRepos'
        | 'installationId'
        | 'etagPollerEnabled'
        | 'autoTriageMentions'
        | 'processedMentionIds'
        | 'lastEtag'
        | 'lastVerifiedAt'
        | 'htmlUrl'
      >
    >,
  ): GitHubConnectorPublicStatus {
    const cur = this.metadata.github;
    this.metadata.github = {
      ...cur,
      ...(patch.allowedRepos !== undefined
        ? { allowedRepos: normalizeAllowlistRepos(patch.allowedRepos) }
        : {}),
      ...(patch.installationId !== undefined ? { installationId: patch.installationId } : {}),
      ...(patch.etagPollerEnabled !== undefined
        ? { etagPollerEnabled: Boolean(patch.etagPollerEnabled) }
        : {}),
      ...(patch.autoTriageMentions !== undefined
        ? { autoTriageMentions: Boolean(patch.autoTriageMentions) }
        : {}),
      ...(patch.processedMentionIds !== undefined
        ? { processedMentionIds: normalizeProcessedMentionIds(patch.processedMentionIds) }
        : {}),
      ...(patch.lastEtag !== undefined ? { lastEtag: patch.lastEtag } : {}),
      ...(patch.lastVerifiedAt !== undefined ? { lastVerifiedAt: patch.lastVerifiedAt } : {}),
      ...(patch.htmlUrl !== undefined ? { htmlUrl: patch.htmlUrl } : {}),
      updatedAt: Date.now(),
    };
    this.persistToDisk();
    return this.getPublicSnapshot().github;
  }

  hasProcessedGitHubMention(mentionId: string): boolean {
    const key = mentionId.trim();
    if (!key) return false;
    return this.metadata.github.processedMentionIds.includes(key);
  }

  recordProcessedGitHubMention(mentionIds: string | readonly string[]): GitHubConnectorPublicStatus {
    const list = typeof mentionIds === 'string' ? [mentionIds] : Array.from(mentionIds);
    const merged = normalizeProcessedMentionIds(
      [...this.metadata.github.processedMentionIds, ...list],
      MAX_PROCESSED_MENTION_IDS,
    );
    return this.updateGitHubMetadata({ processedMentionIds: merged });
  }

  disconnectGitHub(): GitHubConnectorPublicStatus {
    this.runtimeHealth.github = createDefaultRuntimeHealth();
    this.secrets.github = null;
    this.metadata.github = createDefaultGitHubStatus();
    this.persistToDisk();
    return this.getPublicSnapshot().github;
  }

  getSlackSecrets(): SlackConnectorSecrets | null {
    if (!this.secrets.slack) return null;
    return { ...this.secrets.slack };
  }

  setSlackConnection(input: {
    identityLabel?: string;
    botUserId?: string | null;
    teamName?: string | null;
    allowedChannels?: readonly string[];
    secrets: SlackConnectorSecrets;
    verifiedAt?: number | null;
  }): SlackConnectorPublicStatus {
    const xappToken = input.secrets.xappToken.trim();
    const xoxbToken = input.secrets.xoxbToken.trim();
    if (!xappToken.startsWith('xapp-')) {
      throw new Error('Slack App-Level token must start with "xapp-".');
    }
    if (!xoxbToken.startsWith('xoxb-')) {
      throw new Error('Slack Bot token must start with "xoxb-".');
    }
    const now = Date.now();
    const rawLabel = input.identityLabel?.trim() || this.metadata.slack.identityLabel || '@Hi0';
    const identityLabel = rawLabel.startsWith('@') ? rawLabel : `@${rawLabel}`;

    this.secrets.slack = {
      xappToken,
      xoxbToken,
    };

    this.metadata.slack = {
      id: 'slack',
      connected: true,
      actorType: 'agent',
      identityLabel,
      botUserId:
        input.botUserId !== undefined ? input.botUserId : this.metadata.slack.botUserId,
      teamName: input.teamName !== undefined ? input.teamName : this.metadata.slack.teamName,
      socketConnected: this.runtimeSlackSocketConnected,
      allowedChannels:
        input.allowedChannels !== undefined
          ? normalizeAllowlistChannels(input.allowedChannels)
          : this.metadata.slack.allowedChannels,
      lastVerifiedAt: input.verifiedAt !== undefined ? input.verifiedAt : now,
      updatedAt: now,
    };

    this.runtimeHealth.slack = createDefaultRuntimeHealth();
    this.persistToDisk();
    return this.getPublicSnapshot().slack;
  }

  updateSlackMetadata(
    patch: Partial<
      Pick<
        SlackConnectorPublicStatus,
        'identityLabel' | 'botUserId' | 'teamName' | 'allowedChannels' | 'lastVerifiedAt'
      >
    >,
  ): SlackConnectorPublicStatus {
    const cur = this.metadata.slack;
    const nextLabel =
      patch.identityLabel !== undefined && patch.identityLabel
        ? patch.identityLabel.trim().startsWith('@')
          ? patch.identityLabel.trim()
          : `@${patch.identityLabel.trim()}`
        : cur.identityLabel;
    this.metadata.slack = {
      ...cur,
      identityLabel: nextLabel,
      ...(patch.botUserId !== undefined ? { botUserId: patch.botUserId } : {}),
      ...(patch.teamName !== undefined ? { teamName: patch.teamName } : {}),
      ...(patch.allowedChannels !== undefined
        ? { allowedChannels: normalizeAllowlistChannels(patch.allowedChannels) }
        : {}),
      ...(patch.lastVerifiedAt !== undefined ? { lastVerifiedAt: patch.lastVerifiedAt } : {}),
      updatedAt: Date.now(),
    };
    this.persistToDisk();
    return this.getPublicSnapshot().slack;
  }

  setRuntimeSlackSocketConnected(connected: boolean): void {
    this.runtimeSlackSocketConnected = connected;
  }

  disconnectSlack(): SlackConnectorPublicStatus {
    this.runtimeSlackSocketConnected = false;
    this.runtimeHealth.slack = createDefaultRuntimeHealth();
    this.secrets.slack = null;
    this.metadata.slack = createDefaultSlackStatus();
    this.persistToDisk();
    return this.getPublicSnapshot().slack;
  }

  getTelegramSecrets(): TelegramConnectorSecrets | null {
    if (!this.telegramSecrets) return null;
    return { ...this.telegramSecrets };
  }

  setTelegramConnection(input: {
    botId: number;
    botUsername: string;
    allowedChatIds?: readonly (string | number)[];
    lastUpdateOffset?: number;
    secrets: TelegramConnectorSecrets;
    verifiedAt?: number | null;
  }): TelegramConnectorPublicStatus {
    const botToken = input.secrets.botToken.trim();
    if (!/^\d{5,16}:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
      throw new Error('Valid Telegram BotFather token ("<botId>:<secret>") is required.');
    }
    if (!Number.isInteger(input.botId) || input.botId <= 0) {
      throw new Error('Valid positive integer Telegram botId is required.');
    }
    const cleanUsername = input.botUsername.trim().replace(/^@+/, '');
    if (!cleanUsername) {
      throw new Error('Telegram botUsername is required.');
    }

    const now = Date.now();
    this.telegramSecrets = { botToken };
    this.metadata.telegram = {
      id: 'telegram',
      connected: true,
      actorType: 'agent',
      identityLabel: `@${cleanUsername}`,
      botUsername: cleanUsername,
      botId: input.botId,
      allowedChatIds:
        input.allowedChatIds !== undefined
          ? normalizeAllowlistChatIds(input.allowedChatIds)
          : this.metadata.telegram.allowedChatIds,
      pollingActive: this.runtimeTelegramPollingActive,
      lastUpdateOffset:
        typeof input.lastUpdateOffset === 'number' &&
        Number.isInteger(input.lastUpdateOffset) &&
        input.lastUpdateOffset >= 0
          ? input.lastUpdateOffset
          : this.metadata.telegram.lastUpdateOffset,
      pairingCodeExpiresAt: this.runtimeTelegramPairingExpiresAt,
      lastVerifiedAt: input.verifiedAt !== undefined ? input.verifiedAt : now,
      updatedAt: now,
    };

    this.runtimeHealth.telegram = createDefaultRuntimeHealth();
    this.persistToDisk();
    return this.getPublicSnapshot().telegram;
  }

  updateTelegramMetadata(
    patch: Partial<
      Pick<
        TelegramConnectorPublicStatus,
        'botUsername' | 'botId' | 'allowedChatIds' | 'lastUpdateOffset' | 'lastVerifiedAt'
      >
    >,
  ): TelegramConnectorPublicStatus {
    const cur = this.metadata.telegram;
    const cleanUsername =
      patch.botUsername !== undefined
        ? patch.botUsername
          ? patch.botUsername.trim().replace(/^@+/, '')
          : null
        : cur.botUsername;
    this.metadata.telegram = {
      ...cur,
      botUsername: cleanUsername,
      identityLabel: cleanUsername ? `@${cleanUsername}` : cur.identityLabel,
      ...(patch.botId !== undefined ? { botId: patch.botId } : {}),
      ...(patch.allowedChatIds !== undefined
        ? { allowedChatIds: normalizeAllowlistChatIds(patch.allowedChatIds) }
        : {}),
      ...(patch.lastUpdateOffset !== undefined &&
      Number.isInteger(patch.lastUpdateOffset) &&
      patch.lastUpdateOffset >= 0
        ? { lastUpdateOffset: patch.lastUpdateOffset }
        : {}),
      ...(patch.lastVerifiedAt !== undefined ? { lastVerifiedAt: patch.lastVerifiedAt } : {}),
      updatedAt: Date.now(),
    };
    this.persistToDisk();
    return this.getPublicSnapshot().telegram;
  }

  setRuntimeTelegramPollingActive(active: boolean): void {
    this.runtimeTelegramPollingActive = active;
  }

  setRuntimeTelegramPairingExpiresAt(expiresAt: number | null): void {
    this.runtimeTelegramPairingExpiresAt = expiresAt;
  }

  disconnectTelegram(): TelegramConnectorPublicStatus {
    this.runtimeTelegramPollingActive = false;
    this.runtimeTelegramPairingExpiresAt = null;
    this.runtimeHealth.telegram = createDefaultRuntimeHealth();
    this.telegramSecrets = null;
    this.metadata.telegram = createDefaultTelegramStatus();
    this.persistToDisk();
    return this.getPublicSnapshot().telegram;
  }

  getApprovalPolicy(): ConnectorApprovalPolicy {
    return { ...this.metadata.policy };
  }

  updateApprovalPolicy(patch: Partial<ConnectorApprovalPolicy>): ConnectorApprovalPolicy {
    this.metadata.policy = {
      ...this.metadata.policy,
      ...(typeof patch.requireApprovalForMergePr === 'boolean'
        ? { requireApprovalForMergePr: patch.requireApprovalForMergePr }
        : {}),
      ...(typeof patch.requireApprovalForPushBranch === 'boolean'
        ? { requireApprovalForPushBranch: patch.requireApprovalForPushBranch }
        : {}),
      ...(typeof patch.requireApprovalForUninvitedChannel === 'boolean'
        ? { requireApprovalForUninvitedChannel: patch.requireApprovalForUninvitedChannel }
        : {}),
      ...(typeof patch.requireApprovalForAllWrites === 'boolean'
        ? { requireApprovalForAllWrites: patch.requireApprovalForAllWrites }
        : {}),
    };
    this.persistToDisk();
    return this.getApprovalPolicy();
  }

  private buildExternalMcpPublicStatus(
    config: PersistedExternalMcpServerConfig,
  ): ExternalMcpServerPublicStatus {
    const runtime = this.mcpRuntimeStates.get(config.id) ?? createDefaultMcpRuntimeState();
    return {
      ...config,
      ...(config.args ? { args: [...config.args] } : {}),
      envKeys: [...config.envKeys],
      headerKeys: [...config.headerKeys],
      ...runtime,
      warnings: [...runtime.warnings],
    };
  }

  listExternalMcpServers(): ExternalMcpServerPublicStatus[] {
    return Array.from(this.mcpServers.values())
      .map((srv) => this.buildExternalMcpPublicStatus(srv))
      .sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  getExternalMcpServer(id: string): ExternalMcpServerPublicStatus | null {
    const found = this.mcpServers.get(id.trim());
    return found ? this.buildExternalMcpPublicStatus(found) : null;
  }

  getExternalMcpServerSecrets(id: string): ExternalMcpServerSecrets | null {
    const found = this.mcpSecrets.get(id.trim());
    if (!found) return null;
    return {
      ...(found.env ? { env: { ...found.env } } : {}),
      ...(found.bearerToken !== undefined ? { bearerToken: found.bearerToken } : {}),
      ...(found.headers ? { headers: { ...found.headers } } : {}),
    };
  }

  upsertExternalMcpServer(input: UpsertExternalMcpServerInput): ExternalMcpServerPublicStatus {
    const name = input.name.trim();
    if (!name) {
      throw new Error('MCP server name is required.');
    }
    const transport = input.transport;
    if (transport !== 'stdio' && transport !== 'streamable-http' && transport !== 'sse') {
      throw new Error(`Unsupported MCP transport: ${String(transport)}`);
    }

    const command = input.command?.trim() || undefined;
    const args = input.args ? input.args.map((a) => String(a)) : undefined;
    const cwd = input.cwd?.trim() || undefined;
    const url = input.url?.trim() || undefined;

    if (transport === 'stdio' && !command) {
      throw new Error('Command is required for stdio MCP servers.');
    }
    if ((transport === 'streamable-http' || transport === 'sse') && !url) {
      throw new Error('Server URL is required for remote HTTP/SSE MCP servers.');
    }
    if (url) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        throw new Error('Server URL must be a valid http:// or https:// URL.');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Server URL must use http:// or https:// protocol.');
      }
    }

    const existingId = input.id?.trim() || '';
    const existing = existingId ? this.mcpServers.get(existingId) ?? null : null;
    const id = existing ? existing.id : existingId || `mcp_${randomBytes(6).toString('hex')}`;
    const baseSlug = normalizeExternalMcpSlug(input.slug?.trim() || name);
    let slug = baseSlug;
    let suffix = 2;
    while (
      Array.from(this.mcpServers.values()).some((srv) => srv.id !== id && srv.slug === slug)
    ) {
      slug = `${baseSlug}_${suffix}`;
      suffix += 1;
    }

    const existingSecrets = this.mcpSecrets.get(id) ?? null;
    let nextSecrets: ExternalMcpServerSecrets | null;
    if (input.secrets === undefined) {
      nextSecrets = existingSecrets;
    } else if (input.replaceSecrets || !existingSecrets) {
      nextSecrets = sanitizeExternalMcpSecrets(input.secrets);
    } else {
      const mergedEnv =
        input.secrets.env !== undefined
          ? sanitizeStringRecord(input.secrets.env)
          : existingSecrets.env
            ? { ...existingSecrets.env }
            : {};
      const mergedHeaders =
        input.secrets.headers !== undefined
          ? sanitizeStringRecord(input.secrets.headers)
          : existingSecrets.headers
            ? { ...existingSecrets.headers }
            : {};
      const mergedBearer =
        input.secrets.bearerToken !== undefined
          ? input.secrets.bearerToken.trim() || undefined
          : existingSecrets.bearerToken;
      nextSecrets = sanitizeExternalMcpSecrets({
        env: mergedEnv,
        headers: mergedHeaders,
        bearerToken: mergedBearer,
      });
    }

    if (nextSecrets) {
      this.mcpSecrets.set(id, nextSecrets);
    } else {
      this.mcpSecrets.delete(id);
    }

    const now = Date.now();
    const record: PersistedExternalMcpServerConfig = {
      id,
      slug,
      name,
      transport,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      requireApprovalForWrites:
        input.requireApprovalForWrites !== undefined
          ? Boolean(input.requireApprovalForWrites)
          : (existing?.requireApprovalForWrites ?? true),
      ...(transport === 'stdio'
        ? {
            command,
            args: args ?? [],
            ...(cwd !== undefined ? { cwd } : {}),
          }
        : {
            url,
          }),
      envKeys: nextSecrets?.env ? Object.keys(nextSecrets.env).sort() : [],
      hasBearerToken: Boolean(nextSecrets?.bearerToken),
      headerKeys: nextSecrets?.headers ? Object.keys(nextSecrets.headers).sort() : [],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.mcpServers.set(id, record);
    if (!this.mcpRuntimeStates.has(id)) {
      this.mcpRuntimeStates.set(id, createDefaultMcpRuntimeState());
    }
    this.persistToDisk();
    return this.buildExternalMcpPublicStatus(record);
  }

  removeExternalMcpServer(id: string): boolean {
    const cleanId = id.trim();
    const existed = this.mcpServers.delete(cleanId);
    this.mcpSecrets.delete(cleanId);
    this.mcpRuntimeStates.delete(cleanId);
    this.mcpRuntimeHealth.delete(`mcp:${cleanId}`);
    if (existed) {
      this.persistToDisk();
    }
    return existed;
  }

  setExternalMcpServerRuntimeState(
    id: string,
    patch: Partial<ExternalMcpServerRuntimeState>,
  ): ExternalMcpServerPublicStatus | null {
    const cleanId = id.trim();
    const config = this.mcpServers.get(cleanId);
    if (!config) return null;
    const cur = this.mcpRuntimeStates.get(cleanId) ?? createDefaultMcpRuntimeState();
    const next: ExternalMcpServerRuntimeState = {
      state: patch.state ?? cur.state,
      connected: patch.connected ?? cur.connected,
      toolCount: patch.toolCount ?? cur.toolCount,
      lastError:
        patch.lastError !== undefined
          ? patch.lastError
            ? redactSecretText(patch.lastError)
            : null
          : cur.lastError,
      lastConnectedAt:
        patch.lastConnectedAt !== undefined ? patch.lastConnectedAt : cur.lastConnectedAt,
      latencyMs: patch.latencyMs !== undefined ? patch.latencyMs : cur.latencyMs,
      warnings: patch.warnings !== undefined ? [...patch.warnings] : [...cur.warnings],
    };
    this.mcpRuntimeStates.set(cleanId, next);
    return this.buildExternalMcpPublicStatus(config);
  }
}
