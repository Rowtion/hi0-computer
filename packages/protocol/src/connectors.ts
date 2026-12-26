export type ConnectorId = 'github' | 'slack' | 'telegram';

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
  autoTriageMentions: boolean;
  processedMentionIds: string[];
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

export interface TelegramConnectorPublicStatus {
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

export type ConnectorApprovalStatus =
  | 'pending'
  | 'approved'
  | 'consumed'
  | 'denied'
  | 'invalidated';

export interface ConnectorApprovalItem {
  id: string;
  connector: ConnectorId;
  tool: string;
  summary: string;
  args: Record<string, unknown>;
  argsPreview: string;
  argHash: string;
  sessionId: string | null;
  status: ConnectorApprovalStatus;
  createdAt: number;
  decidedAt: number | null;
  consumedAt: number | null;
  reason?: string;
}
