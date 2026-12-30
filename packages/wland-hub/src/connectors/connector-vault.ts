import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { redactSecretText } from '../redaction.js';
import {
  hardenVaultDirectory,
  hardenVaultFile,
  loadOrCreateProtectedMasterKey,
  WindowsVaultProtectionError,
  type WindowsVaultProtectionRuntime,
  writeAtomicSecure,
} from '../windows-vault-protection.js';

export type ConnectorId = 'github' | 'slack' | 'telegram';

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
}

export interface ConnectorVaultInitError {
  code: string;
  message: string;
  at: number;
}

export interface HostConnectorVaultOptions {
  /** Host data directory (`<dataDir>/connectors/vault.enc.json`). If omitted, operates strictly in memory. */
  dataDir?: string;
  /** Optional explicit 32-byte master key or secret string; otherwise reads `HI0_VAULT_MASTER_KEY` or `<dataDir>/connectors/vault.key` (`0600`). */
  masterKey?: Buffer | string;
  /** Optional Windows vault protection runtime overrides for deterministic cross-platform testing. */
  vaultProtection?: WindowsVaultProtectionRuntime;
  /**
   * When true, skips synchronous disk loading in the constructor even if `vault.enc.json` exists.
   * Call `loadFromDiskIfNeeded()` or `warmupAsync()` after HTTP listen to unseal persisted state.
   */
  deferLoad?: boolean;
}

const VAULT_AAD_PREFIX = 'hi0-connector-vault:v1:';
export const TELEGRAM_SECRET_AAD = 'connector:telegram';
const MAX_PROCESSED_MENTION_IDS = 128;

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
  private readonly vaultProtection?: WindowsVaultProtectionRuntime;
  private readonly explicitMasterKey?: Buffer | string;
  private masterKey: Buffer | null = null;
  private diskLoaded = false;
  private initError: ConnectorVaultInitError | null = null;
  private fatalInitError: Error | null = null;
  private warmupPromise: Promise<boolean> | null = null;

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

  private runtimeSlackSocketConnected = false;
  private runtimeTelegramPollingActive = false;
  private runtimeTelegramPairingExpiresAt: number | null = null;
  private runtimeHealth: Record<ConnectorId, ConnectorRuntimeHealth> = {
    github: createDefaultRuntimeHealth(),
    slack: createDefaultRuntimeHealth(),
    telegram: createDefaultRuntimeHealth(),
  };

  constructor(options: HostConnectorVaultOptions = {}) {
    this.vaultProtection = options.vaultProtection;
    if (options.masterKey !== undefined) {
      if (typeof options.masterKey === 'string' && !options.masterKey.trim()) {
        throw new Error('Explicit masterKey cannot be empty.');
      }
      this.explicitMasterKey = options.masterKey;
    }

    if (options.dataDir && options.dataDir.trim()) {
      const dir = join(resolve(options.dataDir), 'connectors');
      this.connectorsDir = dir;
      this.vaultFilePath = join(dir, 'vault.enc.json');
      this.keyFilePath = join(dir, 'vault.key');
    } else {
      this.connectorsDir = null;
      this.vaultFilePath = null;
      this.keyFilePath = null;
      this.diskLoaded = true;
    }

    if (!options.deferLoad && this.vaultFilePath) {
      if (existsSync(this.vaultFilePath)) {
        this.loadFromDisk();
      }
      this.diskLoaded = true;
    }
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

  isLoaded(): boolean {
    return this.diskLoaded;
  }

  getInitError(): ConnectorVaultInitError | null {
    return this.initError ? { ...this.initError } : null;
  }

  recordInitError(err: unknown, options?: { fatal?: boolean }): ConnectorVaultInitError {
    const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown vault initialization error');
    const code =
      err instanceof WindowsVaultProtectionError
        ? 'CONNECTOR_VAULT_UNAVAILABLE'
        : 'CONNECTOR_VAULT_INIT_FAILED';
    const entry: ConnectorVaultInitError = {
      code,
      message: redactSecretText(rawMsg.trim() || 'Connector vault initialization failed'),
      at: Date.now(),
    };
    this.initError = entry;
    if (options?.fatal) {
      this.fatalInitError =
        err instanceof Error
          ? err
          : new Error(entry.message);
    }
    return { ...entry };
  }

  /**
   * Loads persisted connector vault data from disk if `vault.enc.json` exists and has not been loaded yet.
   * Performs zero directory creation, ACL hardening, or DPAPI calls when no persisted vault file exists.
   */
  loadFromDiskIfNeeded(): boolean {
    if (this.fatalInitError) {
      throw this.fatalInitError;
    }
    if (this.diskLoaded) {
      return Boolean(this.vaultFilePath && existsSync(this.vaultFilePath));
    }
    if (!this.vaultFilePath || !existsSync(this.vaultFilePath)) {
      this.diskLoaded = true;
      this.initError = null;
      return false;
    }
    try {
      this.loadFromDisk();
      this.diskLoaded = true;
      this.initError = null;
      return true;
    } catch (err) {
      this.recordInitError(err);
      throw err;
    }
  }

  /**
   * Asynchronously loads a persisted connector vault after yielding to the event loop so
   * HTTP server bind/readiness is never blocked.
   */
  warmupAsync(): Promise<boolean> {
    if (this.warmupPromise) {
      return this.warmupPromise;
    }
    this.warmupPromise = new Promise<boolean>((resolvePromise, rejectPromise) => {
      setImmediate(() => {
        try {
          resolvePromise(this.loadFromDiskIfNeeded());
        } catch (err) {
          this.warmupPromise = null;
          rejectPromise(err);
        }
      });
    });
    return this.warmupPromise;
  }

  private ensureMasterKey(): Buffer {
    if (this.masterKey) {
      return this.masterKey;
    }
    const key = this.resolveOrCreateMasterKey(this.explicitMasterKey);
    this.masterKey = key;
    return key;
  }

  private prepareForWrite(): void {
    if (this.fatalInitError) {
      throw this.fatalInitError;
    }
    if (!this.diskLoaded) {
      this.loadFromDiskIfNeeded();
    }
    try {
      this.ensureMasterKey();
      this.initError = null;
    } catch (err) {
      this.recordInitError(err);
      throw err;
    }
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

    if (this.keyFilePath && this.connectorsDir) {
      return loadOrCreateProtectedMasterKey({
        vaultDir: this.connectorsDir,
        masterKeyPath: this.keyFilePath,
        legacyEncoding: 'hex',
        runtime: this.vaultProtection,
      });
    }

    return randomBytes(32);
  }

  private sealBox(plaintextJson: string, aad: Buffer): AesGcmSealedBox {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.ensureMasterKey(), iv);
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
    const decipher = createDecipheriv('aes-256-gcm', this.ensureMasterKey(), iv);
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

  private loadFromDisk(): void {
    if (!this.vaultFilePath || !existsSync(this.vaultFilePath)) {
      return;
    }
    if (this.connectorsDir && existsSync(this.connectorsDir)) {
      hardenVaultDirectory(this.connectorsDir, this.vaultProtection);
    }
    hardenVaultFile(this.vaultFilePath, this.vaultProtection);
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

    // Reconcile `connected` truth strictly with sealed secret presence
    meta.github.connected = Boolean(
      unsealed.github?.pem && meta.github.appId && meta.github.appSlug,
    );
    meta.slack.connected = Boolean(unsealed.slack?.xappToken && unsealed.slack?.xoxbToken);
    meta.telegram.connected = Boolean(unsealedTelegram?.botToken);

    this.metadata = meta;
    this.secrets = unsealed;
    this.telegramSecrets = unsealedTelegram;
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
    const envelope: PersistedVaultEnvelope = {
      version: 1,
      updatedAt: Date.now(),
      metadata: persistedMetadata,
      sealed: this.sealSecrets(this.secrets, aad),
      sealedTelegram: this.sealTelegramSecretBox(this.telegramSecrets),
    };
    if (this.connectorsDir) {
      mkdirSync(this.connectorsDir, { recursive: true, mode: 0o700 });
      hardenVaultDirectory(this.connectorsDir, this.vaultProtection);
    }
    writeAtomicSecure(
      this.vaultFilePath,
      `${JSON.stringify(envelope, null, 2)}\n`,
      this.vaultProtection,
    );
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
    const cur = this.runtimeHealth[connector];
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
    this.runtimeHealth[connector] = next;
    return { ...next };
  }

  /**
   * Resets `consecutiveErrors` after a healthy runtime operation without erasing historical error metadata.
   */
  clearRuntimeConsecutiveErrors(connector: ConnectorId): void {
    this.runtimeHealth[connector].consecutiveErrors = 0;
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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

    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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
    this.prepareForWrite();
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

  /**
   * Exports non-secret connector metadata and approval policy for local workspace backups.
   * Strictly excludes all sealed secrets (`pem`, `clientSecret`, `webhookSecret`, `xappToken`,
   * `xoxbToken`, `botToken`), vault master keys, and transient runtime health fields.
   */
  exportNonSecretMetadata(): PersistedConnectorSnapshot {
    return {
      github: {
        ...this.metadata.github,
        connected: false,
        gitAuthor: this.metadata.github.gitAuthor ? { ...this.metadata.github.gitAuthor } : null,
        allowedRepos: [...this.metadata.github.allowedRepos],
        processedMentionIds: [...this.metadata.github.processedMentionIds],
      },
      slack: {
        ...this.metadata.slack,
        connected: false,
        socketConnected: false,
        allowedChannels: [...this.metadata.slack.allowedChannels],
      },
      telegram: {
        ...this.metadata.telegram,
        connected: false,
        pollingActive: false,
        pairingCodeExpiresAt: null,
        allowedChatIds: [...this.metadata.telegram.allowedChatIds],
      },
      policy: { ...this.metadata.policy },
    };
  }

  /**
   * Restores non-secret connector metadata and approval policy from a verified backup archive.
   * Reconciles `connected` strictly against locally present secrets so unconfigured machines
   * prompt the user to reconnect credentials.
   */
  restoreNonSecretMetadata(raw: Partial<PersistedConnectorSnapshot> | null | undefined): ConnectorPublicSnapshot {
    this.prepareForWrite();
    const rawMeta = raw && typeof raw === 'object' ? raw : {};
    const ghRaw =
      rawMeta.github && typeof rawMeta.github === 'object'
        ? (rawMeta.github as Partial<PersistedGitHubStatus>)
        : {};
    const slackRaw =
      rawMeta.slack && typeof rawMeta.slack === 'object'
        ? (rawMeta.slack as Partial<PersistedSlackStatus>)
        : {};
    const tgRaw =
      rawMeta.telegram && typeof rawMeta.telegram === 'object'
        ? (rawMeta.telegram as Partial<PersistedTelegramStatus>)
        : {};
    const policyRaw =
      rawMeta.policy && typeof rawMeta.policy === 'object'
        ? (rawMeta.policy as Partial<ConnectorApprovalPolicy>)
        : {};

    const nextGithub: PersistedGitHubStatus = {
      ...createDefaultGitHubStatus(),
      identityLabel: typeof ghRaw.identityLabel === 'string' ? ghRaw.identityLabel : null,
      appId: typeof ghRaw.appId === 'number' && Number.isInteger(ghRaw.appId) ? ghRaw.appId : null,
      appSlug: typeof ghRaw.appSlug === 'string' ? ghRaw.appSlug : null,
      htmlUrl: typeof ghRaw.htmlUrl === 'string' ? ghRaw.htmlUrl : null,
      gitAuthor:
        ghRaw.gitAuthor &&
        typeof ghRaw.gitAuthor.name === 'string' &&
        typeof ghRaw.gitAuthor.email === 'string'
          ? { name: ghRaw.gitAuthor.name, email: ghRaw.gitAuthor.email }
          : null,
      installationId:
        typeof ghRaw.installationId === 'number' && Number.isInteger(ghRaw.installationId)
          ? ghRaw.installationId
          : null,
      allowedRepos: normalizeAllowlistRepos(ghRaw.allowedRepos),
      etagPollerEnabled: Boolean(ghRaw.etagPollerEnabled),
      autoTriageMentions: Boolean(ghRaw.autoTriageMentions),
      processedMentionIds: normalizeProcessedMentionIds(ghRaw.processedMentionIds),
      lastEtag: typeof ghRaw.lastEtag === 'string' ? ghRaw.lastEtag : null,
      lastVerifiedAt:
        typeof ghRaw.lastVerifiedAt === 'number' && Number.isFinite(ghRaw.lastVerifiedAt)
          ? ghRaw.lastVerifiedAt
          : null,
      updatedAt:
        typeof ghRaw.updatedAt === 'number' && Number.isFinite(ghRaw.updatedAt)
          ? ghRaw.updatedAt
          : null,
      connected: false,
    };
    nextGithub.connected = Boolean(
      this.secrets.github?.pem && nextGithub.appId && nextGithub.appSlug,
    );

    const nextSlack: PersistedSlackStatus = {
      ...createDefaultSlackStatus(),
      identityLabel: typeof slackRaw.identityLabel === 'string' ? slackRaw.identityLabel : null,
      botUserId: typeof slackRaw.botUserId === 'string' ? slackRaw.botUserId : null,
      teamName: typeof slackRaw.teamName === 'string' ? slackRaw.teamName : null,
      socketConnected: false,
      allowedChannels: normalizeAllowlistChannels(slackRaw.allowedChannels),
      lastVerifiedAt:
        typeof slackRaw.lastVerifiedAt === 'number' && Number.isFinite(slackRaw.lastVerifiedAt)
          ? slackRaw.lastVerifiedAt
          : null,
      updatedAt:
        typeof slackRaw.updatedAt === 'number' && Number.isFinite(slackRaw.updatedAt)
          ? slackRaw.updatedAt
          : null,
      connected: false,
    };
    nextSlack.connected = Boolean(
      this.secrets.slack?.xappToken && this.secrets.slack?.xoxbToken,
    );

    const nextTelegram: PersistedTelegramStatus = {
      ...createDefaultTelegramStatus(),
      identityLabel: typeof tgRaw.identityLabel === 'string' ? tgRaw.identityLabel : null,
      botUsername: typeof tgRaw.botUsername === 'string' ? tgRaw.botUsername : null,
      botId: typeof tgRaw.botId === 'number' && Number.isInteger(tgRaw.botId) ? tgRaw.botId : null,
      allowedChatIds: normalizeAllowlistChatIds(tgRaw.allowedChatIds),
      pollingActive: false,
      lastUpdateOffset:
        typeof tgRaw.lastUpdateOffset === 'number' &&
        Number.isInteger(tgRaw.lastUpdateOffset) &&
        tgRaw.lastUpdateOffset >= 0
          ? tgRaw.lastUpdateOffset
          : 0,
      pairingCodeExpiresAt: null,
      lastVerifiedAt:
        typeof tgRaw.lastVerifiedAt === 'number' && Number.isFinite(tgRaw.lastVerifiedAt)
          ? tgRaw.lastVerifiedAt
          : null,
      updatedAt:
        typeof tgRaw.updatedAt === 'number' && Number.isFinite(tgRaw.updatedAt)
          ? tgRaw.updatedAt
          : null,
      connected: false,
    };
    nextTelegram.connected = Boolean(
      this.telegramSecrets?.botToken && nextTelegram.botId && nextTelegram.botUsername,
    );

    const defaults = createDefaultApprovalPolicy();
    const nextPolicy: ConnectorApprovalPolicy = {
      requireApprovalForMergePr:
        typeof policyRaw.requireApprovalForMergePr === 'boolean'
          ? policyRaw.requireApprovalForMergePr
          : defaults.requireApprovalForMergePr,
      requireApprovalForPushBranch:
        typeof policyRaw.requireApprovalForPushBranch === 'boolean'
          ? policyRaw.requireApprovalForPushBranch
          : defaults.requireApprovalForPushBranch,
      requireApprovalForUninvitedChannel:
        typeof policyRaw.requireApprovalForUninvitedChannel === 'boolean'
          ? policyRaw.requireApprovalForUninvitedChannel
          : defaults.requireApprovalForUninvitedChannel,
      requireApprovalForAllWrites:
        typeof policyRaw.requireApprovalForAllWrites === 'boolean'
          ? policyRaw.requireApprovalForAllWrites
          : defaults.requireApprovalForAllWrites,
    };

    this.metadata = {
      github: nextGithub,
      slack: nextSlack,
      telegram: nextTelegram,
      policy: nextPolicy,
    };
    this.persistToDisk();
    return this.getPublicSnapshot();
  }
}
