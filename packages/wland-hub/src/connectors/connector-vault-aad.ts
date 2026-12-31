import { createHash } from 'node:crypto';
import type {
  ConnectorApprovalPolicy,
  ConnectorRuntimeHealth,
  GitHubConnectorPublicStatus,
  SlackConnectorPublicStatus,
  TelegramConnectorPublicStatus,
} from './connector-vault.js';

export type PersistedGitHubStatus = Omit<GitHubConnectorPublicStatus, keyof ConnectorRuntimeHealth>;
export type PersistedSlackStatus = Omit<SlackConnectorPublicStatus, keyof ConnectorRuntimeHealth>;
export type PersistedTelegramStatus = Omit<
  TelegramConnectorPublicStatus,
  keyof ConnectorRuntimeHealth
>;

export interface PersistedConnectorSnapshot {
  github: PersistedGitHubStatus;
  slack: PersistedSlackStatus;
  telegram: PersistedTelegramStatus;
  policy: ConnectorApprovalPolicy;
}

const VAULT_AAD_V1_PREFIX = 'hi0-connector-vault:v1:';
const VAULT_AAD_V2_PREFIX = 'hi0-connector-vault:v2:';

export function createDefaultRuntimeHealth(): ConnectorRuntimeHealth {
  return {
    lastError: null,
    lastErrorCode: null,
    lastErrorAt: null,
    consecutiveErrors: 0,
    dispatchErrorCount: 0,
  };
}

export function stripRuntimeHealth<T extends Record<string, unknown>>(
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

export function createDefaultGitHubStatus(): PersistedGitHubStatus {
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

export function createDefaultSlackStatus(): PersistedSlackStatus {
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

export function createDefaultTelegramStatus(): PersistedTelegramStatus {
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

export function createDefaultApprovalPolicy(): ConnectorApprovalPolicy {
  return {
    requireApprovalForMergePr: true,
    requireApprovalForPushBranch: true,
    requireApprovalForUninvitedChannel: true,
    requireApprovalForAllWrites: false,
  };
}

export function stableMetadataAadV2(metadata: PersistedConnectorSnapshot): Buffer {
  // Exclude transient runtime flags and high-churn polling cursors (`lastEtag`,
  // `processedMentionIds`, `lastUpdateOffset`) from v2 AAD so polling never re-seals secrets.
  const {
    processedMentionIds: _processedMentionIds,
    lastEtag: _lastEtag,
    ...githubRest
  } = stripRuntimeHealth(metadata.github as unknown as Record<string, unknown>);
  const {
    lastUpdateOffset: _lastUpdateOffset,
    ...telegramRest
  } = stripRuntimeHealth(metadata.telegram as unknown as Record<string, unknown>);
  const persistedMeta = {
    github: {
      ...githubRest,
      allowedRepos: [...metadata.github.allowedRepos],
    },
    slack: {
      ...stripRuntimeHealth(metadata.slack as unknown as Record<string, unknown>),
      socketConnected: false,
    },
    telegram: {
      ...telegramRest,
      pollingActive: false,
      pairingCodeExpiresAt: null,
      allowedChatIds: [...metadata.telegram.allowedChatIds],
    },
    policy: { ...metadata.policy },
  };
  return Buffer.from(`${VAULT_AAD_V2_PREFIX}${JSON.stringify(persistedMeta)}`, 'utf8');
}

export function legacyV1MetadataAad(metadata: PersistedConnectorSnapshot): Buffer {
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
  return Buffer.from(`${VAULT_AAD_V1_PREFIX}${JSON.stringify(persistedMeta)}`, 'utf8');
}

export function legacyPhase1MetadataAad(
  rawMeta: Partial<PersistedConnectorSnapshot>,
  normalizers: {
    normalizeRepos: (repos: readonly string[] | undefined) => string[];
    normalizeChannels: (channels: readonly string[] | undefined) => string[];
  },
): Buffer {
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
    allowedRepos: normalizers.normalizeRepos(rawMeta.github?.allowedRepos),
  };
  delete (legacyGitHub as Record<string, unknown>).autoTriageMentions;
  delete (legacyGitHub as Record<string, unknown>).processedMentionIds;
  const legacySlack = {
    ...createDefaultSlackStatus(),
    ...(rawMeta.slack ?? {}),
    id: 'slack' as const,
    actorType: 'agent' as const,
    socketConnected: false,
    allowedChannels: normalizers.normalizeChannels(rawMeta.slack?.allowedChannels),
  };
  const legacyPolicy = {
    ...createDefaultApprovalPolicy(),
    ...(rawMeta.policy ?? {}),
  };
  return Buffer.from(
    `${VAULT_AAD_V1_PREFIX}${JSON.stringify({
      github: legacyGitHub,
      slack: legacySlack,
      policy: legacyPolicy,
    })}`,
    'utf8',
  );
}

export function deriveMasterKeyBytes(raw: Buffer | string): Buffer {
  if (Buffer.isBuffer(raw)) {
    return raw.length === 32 ? Buffer.from(raw) : createHash('sha256').update(raw).digest();
  }
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return createHash('sha256').update(trimmed, 'utf8').digest();
}
