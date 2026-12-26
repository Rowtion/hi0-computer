export const HOST_MCP_CLIENT_IDS = [
  'antigravity',
  'codex',
  'claude-desktop',
  'cursor',
  'claude-code',
  'gemini-cli',
  'windsurf',
  'vscode',
  'opencode',
] as const;

export type HostMcpClientId = (typeof HOST_MCP_CLIENT_IDS)[number];

export interface HostMcpClientStatus {
  id: HostMcpClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  /** True when the local client config file has a valid hi0 MCP entry matching this Hub. */
  configured: boolean;
  /** Backward-compatible alias for `configured` (local config file installed). */
  connected: boolean;
  /** True when the Hub has recorded a live MCP handshake (`lastSeenAt` present) for this client user. */
  liveHandshake?: boolean;
  /** Epoch ms timestamp of the last live MCP request from this client user, or null if none yet. */
  lastSeenAt?: number | null;
  /** True when an existing config entry points to a legacy transport or mismatched Hub port/URL and needs update. */
  needsUpgrade?: boolean;
  /** Existing Hub URL recorded in the client config when it differs from the running Hub. */
  configuredHubUrl?: string;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}
