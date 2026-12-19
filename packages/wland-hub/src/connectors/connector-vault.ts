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

export type ConnectorId = 'github' | 'slack';

export type ConnectorActorType = 'agent';

export interface BotGitAuthor {
  name: string;
  email: string;
}

export interface GitHubConnectorPublicStatus {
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
  lastEtag: string | null;
  lastVerifiedAt: number | null;
  updatedAt: number | null;
}

export interface SlackConnectorPublicStatus {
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

export interface ConnectorApprovalPolicy {
  requireApprovalForMergePr: boolean;
  requireApprovalForPushBranch: boolean;
  requireApprovalForUninvitedChannel: boolean;
  requireApprovalForAllWrites: boolean;
}

export interface ConnectorPublicSnapshot {
  github: GitHubConnectorPublicStatus;
  slack: SlackConnectorPublicStatus;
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

interface SealedConnectorSecrets {
  github: GitHubConnectorSecrets | null;
  slack: SlackConnectorSecrets | null;
}

interface PersistedVaultEnvelope {
  version: 1;
  updatedAt: number;
  metadata: ConnectorPublicSnapshot;
  sealed: {
    alg: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
  };
}

export interface HostConnectorVaultOptions {
  /** Host data directory (`<dataDir>/connectors/vault.enc.json`). If omitted, operates strictly in memory. */
  dataDir?: string;
  /** Optional explicit 32-byte master key or secret string; otherwise reads `HI0_VAULT_MASTER_KEY` or `<dataDir>/connectors/vault.key` (`0600`). */
  masterKey?: Buffer | string;
}

const VAULT_AAD_PREFIX = 'hi0-connector-vault:v1:';

function createDefaultGitHubStatus(): GitHubConnectorPublicStatus {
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
    lastEtag: null,
    lastVerifiedAt: null,
    updatedAt: null,
  };
}

function createDefaultSlackStatus(): SlackConnectorPublicStatus {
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

function createDefaultApprovalPolicy(): ConnectorApprovalPolicy {
  return {
    requireApprovalForMergePr: true,
    requireApprovalForPushBranch: false,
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

export function buildBotGitAuthor(appId: number, appSlug: string): BotGitAuthor {
  const slug = appSlug.trim().replace(/\[bot\]$/i, '');
  return {
    name: `${slug}[bot]`,
    email: `${appId}+${slug}[bot]@users.noreply.github.com`,
  };
}

function stableMetadataAad(metadata: ConnectorPublicSnapshot): Buffer {
  // Exclude transient `socketConnected` runtime flag from AAD so socket connect/disconnect need not re-seal disk secrets
  const persistedMeta: ConnectorPublicSnapshot = {
    github: { ...metadata.github },
    slack: { ...metadata.slack, socketConnected: false },
    policy: { ...metadata.policy },
  };
  return Buffer.from(`${VAULT_AAD_PREFIX}${JSON.stringify(persistedMeta)}`, 'utf8');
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
 * - Separates public connector metadata projections from AES-256-GCM encrypted secrets (`.pem`, `xapp-`, `xoxb-`, `webhookSecret`).
 * - Never exposes raw secrets over `getPublicSnapshot()` or any status API.
 */
export class HostConnectorVault {
  private readonly connectorsDir: string | null;
  private readonly vaultFilePath: string | null;
  private readonly keyFilePath: string | null;
  private readonly masterKey: Buffer;

  private metadata: ConnectorPublicSnapshot = {
    github: createDefaultGitHubStatus(),
    slack: createDefaultSlackStatus(),
    policy: createDefaultApprovalPolicy(),
  };

  private secrets: SealedConnectorSecrets = {
    github: null,
    slack: null,
  };

  private runtimeSlackSocketConnected = false;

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

  getVaultPaths(): { connectorsDir: string | null; vaultFilePath: string | null; keyFilePath: string | null } {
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

  private sealSecrets(secrets: SealedConnectorSecrets, aad: Buffer): PersistedVaultEnvelope['sealed'] {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv);
    cipher.setAAD(aad);
    const plaintext = Buffer.from(JSON.stringify(secrets), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  }

  private unsealSecrets(sealed: PersistedVaultEnvelope['sealed'], aad: Buffer): SealedConnectorSecrets {
    if (sealed.alg !== 'aes-256-gcm') {
      throw new Error(`Unsupported connector vault cipher: ${String(sealed.alg)}`);
    }
    const iv = Buffer.from(sealed.iv, 'base64');
    const tag = Buffer.from(sealed.tag, 'base64');
    const ciphertext = Buffer.from(sealed.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.masterKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error(
        'HostConnectorVault authentication failed: tampered metadata/ciphertext or wrong master key.',
      );
    }
    const parsed = JSON.parse(plaintext.toString('utf8')) as Partial<SealedConnectorSecrets>;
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
    const meta: ConnectorPublicSnapshot = {
      github: {
        ...createDefaultGitHubStatus(),
        ...envelope.metadata.github,
        id: 'github',
        actorType: 'agent',
        allowedRepos: normalizeAllowlistRepos(envelope.metadata.github?.allowedRepos),
      },
      slack: {
        ...createDefaultSlackStatus(),
        ...envelope.metadata.slack,
        id: 'slack',
        actorType: 'agent',
        socketConnected: false,
        allowedChannels: normalizeAllowlistChannels(envelope.metadata.slack?.allowedChannels),
      },
      policy: {
        ...createDefaultApprovalPolicy(),
        ...envelope.metadata.policy,
      },
    };
    const aad = stableMetadataAad(meta);
    const unsealed = this.unsealSecrets(envelope.sealed, aad);
    // Reconcile `connected` truth strictly with sealed secret presence
    meta.github.connected = Boolean(unsealed.github?.pem && meta.github.appId && meta.github.appSlug);
    meta.slack.connected = Boolean(unsealed.slack?.xappToken && unsealed.slack?.xoxbToken);
    this.metadata = meta;
    this.secrets = unsealed;
  }

  private persistToDisk(): void {
    if (!this.vaultFilePath) return;
    const persistedMetadata: ConnectorPublicSnapshot = {
      github: {
        ...this.metadata.github,
        allowedRepos: [...this.metadata.github.allowedRepos],
        gitAuthor: this.metadata.github.gitAuthor ? { ...this.metadata.github.gitAuthor } : null,
      },
      slack: {
        ...this.metadata.slack,
        socketConnected: false,
        allowedChannels: [...this.metadata.slack.allowedChannels],
      },
      policy: { ...this.metadata.policy },
    };
    const aad = stableMetadataAad(persistedMetadata);
    const envelope: PersistedVaultEnvelope = {
      version: 1,
      updatedAt: Date.now(),
      metadata: persistedMetadata,
      sealed: this.sealSecrets(this.secrets, aad),
    };
    writeAtomic0600(this.vaultFilePath, `${JSON.stringify(envelope, null, 2)}\n`);
  }

  /**
   * Returns a deep-cloned public status snapshot containing ZERO raw secrets.
   */
  getPublicSnapshot(): ConnectorPublicSnapshot {
    return {
      github: {
        ...this.metadata.github,
        gitAuthor: this.metadata.github.gitAuthor ? { ...this.metadata.github.gitAuthor } : null,
        allowedRepos: [...this.metadata.github.allowedRepos],
      },
      slack: {
        ...this.metadata.slack,
        socketConnected: this.runtimeSlackSocketConnected,
        allowedChannels: [...this.metadata.slack.allowedChannels],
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
          ? input.etagPollerEnabled
          : this.metadata.github.etagPollerEnabled,
      lastEtag: null,
      lastVerifiedAt: input.verifiedAt !== undefined ? input.verifiedAt : now,
      updatedAt: now,
    };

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
      ...(patch.lastEtag !== undefined ? { lastEtag: patch.lastEtag } : {}),
      ...(patch.lastVerifiedAt !== undefined ? { lastVerifiedAt: patch.lastVerifiedAt } : {}),
      ...(patch.htmlUrl !== undefined ? { htmlUrl: patch.htmlUrl } : {}),
      updatedAt: Date.now(),
    };
    this.persistToDisk();
    return this.getPublicSnapshot().github;
  }

  disconnectGitHub(): GitHubConnectorPublicStatus {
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
    this.secrets.slack = null;
    this.metadata.slack = createDefaultSlackStatus();
    this.persistToDisk();
    return this.getPublicSnapshot().slack;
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
}
