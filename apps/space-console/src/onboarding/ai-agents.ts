import claudeColorIconUrl from '../assets/ai-icons/claude-color.svg';
import openaiIconUrl from '../assets/ai-icons/openai.svg';
import cursorIconUrl from '../assets/ai-icons/cursor.svg';
import antigravityColorIconUrl from '../assets/ai-icons/antigravity-color.svg';
import geminiColorIconUrl from '../assets/ai-icons/gemini-color.svg';
import windsurfIconUrl from '../assets/ai-icons/windsurf.svg';
import vscodeIconUrl from '../assets/ai-icons/vscode.svg';
import opencodeIconUrl from '../assets/ai-icons/opencode.svg';
import zedIconUrl from '../assets/ai-icons/zed.svg';
import clineIconUrl from '../assets/ai-icons/cline.svg';
import copilotCliIconUrl from '../assets/ai-icons/copilot-cli.svg';
import gooseIconUrl from '../assets/ai-icons/goose.svg';
import kiroIconUrl from '../assets/ai-icons/kiro.svg';
import type { MessageKey } from '../i18n';

/**
 * 14 Tier-1 verified external AI clients supported for one-click MCP setup.
 * All other MCP clients connect cleanly via "Other Clients / Copy Standard MCP Config".
 */
export const TIER1_AGENT_IDS = [
  'antigravity',
  'codex',
  'claude-desktop',
  'cursor',
  'claude-code',
  'gemini-cli',
  'windsurf',
  'vscode',
  'opencode',
  'zed',
  'cline',
  'copilot-cli',
  'goose',
  'kiro',
] as const;

export type BuiltinClientId = (typeof TIER1_AGENT_IDS)[number];

export interface HostMcpClientStatus {
  id: BuiltinClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  /** True when the local client config file has a valid hi0 MCP entry matching this Hub. */
  configured?: boolean;
  /** Backward-compatible alias for `configured` (local config file installed). */
  connected: boolean;
  /** True when the Hub has recorded a live MCP handshake (`lastSeenAt` present). */
  liveHandshake?: boolean;
  /** Epoch ms timestamp of the last live MCP request from this client, or null. */
  lastSeenAt?: number | null;
  needsUpgrade?: boolean;
  configuredHubUrl?: string;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}

export type AgentConnectionState = 'not_connected' | 'awaiting_handshake' | 'connected';

export function isBuiltinClientConfigured(
  client: Pick<HostMcpClientStatus, 'configured' | 'connected'>,
): boolean {
  return Boolean(client.configured ?? client.connected);
}

export function isBuiltinClientLiveConnected(
  client: Pick<HostMcpClientStatus, 'liveHandshake' | 'lastSeenAt'>,
  userLastSeenAt?: number | null,
): boolean {
  if (typeof client.liveHandshake === 'boolean') return client.liveHandshake;
  const seen = client.lastSeenAt ?? userLastSeenAt ?? null;
  return Boolean(seen);
}

export function resolveBuiltinClientState(
  client: Pick<HostMcpClientStatus, 'configured' | 'connected' | 'liveHandshake' | 'lastSeenAt'>,
  userLastSeenAt?: number | null,
): AgentConnectionState {
  if (isBuiltinClientLiveConnected(client, userLastSeenAt)) return 'connected';
  if (isBuiltinClientConfigured(client)) return 'awaiting_handshake';
  return 'not_connected';
}

export interface BuiltinAgentMeta {
  name: string;
  avClass: string;
  iconUrl: string;
  invertIcon?: boolean;
  openTipKey: MessageKey;
  connectHintKey: MessageKey;
}

export const BUILTIN_AGENT_META: Record<BuiltinClientId, BuiltinAgentMeta> = {
  antigravity: {
    name: 'Antigravity',
    avClass: 'hi0-ob-av-light',
    iconUrl: antigravityColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  codex: {
    name: 'ChatGPT · Codex',
    avClass: 'hi0-ob-av-dark',
    iconUrl: openaiIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  'claude-desktop': {
    name: 'Claude Desktop',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  cursor: {
    name: 'Cursor',
    avClass: 'hi0-ob-av-dark',
    iconUrl: cursorIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  'claude-code': {
    name: 'Claude Code',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  'gemini-cli': {
    name: 'Gemini CLI',
    avClass: 'hi0-ob-av-light',
    iconUrl: geminiColorIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  windsurf: {
    name: 'Windsurf',
    avClass: 'hi0-ob-av-light',
    iconUrl: windsurfIconUrl,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  vscode: {
    name: 'VS Code',
    avClass: 'hi0-ob-av-light',
    iconUrl: vscodeIconUrl,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  opencode: {
    name: 'OpenCode',
    avClass: 'hi0-ob-av-dark',
    iconUrl: opencodeIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  zed: {
    name: 'Zed',
    avClass: 'hi0-ob-av-dark',
    iconUrl: zedIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  cline: {
    name: 'Cline',
    avClass: 'hi0-ob-av-dark',
    iconUrl: clineIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  'copilot-cli': {
    name: 'GitHub Copilot CLI',
    avClass: 'hi0-ob-av-dark',
    iconUrl: copilotCliIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  goose: {
    name: 'Goose',
    avClass: 'hi0-ob-av-light',
    iconUrl: gooseIconUrl,
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
  kiro: {
    name: 'Kiro',
    avClass: 'hi0-ob-av-dark',
    iconUrl: kiroIconUrl,
    invertIcon: true,
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
};

const BUILTIN_AGENT_ID_SET = new Set<string>(TIER1_AGENT_IDS);

export function isBuiltinClientId(value: string | null | undefined): value is BuiltinClientId {
  return typeof value === 'string' && BUILTIN_AGENT_ID_SET.has(value);
}

/**
 * Filter and sort Hub `/api/mcp/clients` responses strictly to the 14 Tier-1 clients,
 * normalizing display names to the canonical Tier-1 labels.
 */
export function filterTier1Clients(
  rawClients: readonly ({ id: string } & Partial<Omit<HostMcpClientStatus, 'id'>>)[],
): HostMcpClientStatus[] {
  const byId = new Map<BuiltinClientId, HostMcpClientStatus>();
  for (const raw of rawClients) {
    if (!isBuiltinClientId(raw.id)) continue;
    const meta = BUILTIN_AGENT_META[raw.id];
    byId.set(raw.id, {
      ...(raw as unknown as HostMcpClientStatus),
      id: raw.id,
      name: meta.name,
    });
  }
  const ordered: HostMcpClientStatus[] = [];
  for (const id of TIER1_AGENT_IDS) {
    const hit = byId.get(id);
    if (hit) ordered.push(hit);
  }
  return ordered;
}

export type BuiltinClientDisplayStatus = 'connected' | 'upgrade' | 'available';

/**
 * Shared built-in client selection helper used by both Onboarding and the Dynamic Island
 * so both surfaces display the exact same detected Tier-1 clients and status/upgrade states.
 */
export function selectDetectedBuiltinClients(
  clients: readonly HostMcpClientStatus[],
  options?: { connectedFirst?: boolean },
): HostMcpClientStatus[] {
  const connectedFirst = Boolean(options?.connectedFirst);
  return filterTier1Clients(clients)
    .filter((c) => c.detected || isBuiltinClientConfigured(c))
    .sort((a, b) => {
      if (connectedFirst) {
        const stateRank = (s: AgentConnectionState) =>
          s === 'connected' ? 0 : s === 'awaiting_handshake' ? 1 : 2;
        const aStateRank = stateRank(resolveBuiltinClientState(a));
        const bStateRank = stateRank(resolveBuiltinClientState(b));
        if (aStateRank !== bStateRank) return aStateRank - bStateRank;
      }
      const aRank = TIER1_AGENT_IDS.indexOf(a.id);
      const bRank = TIER1_AGENT_IDS.indexOf(b.id);
      if (aRank !== bRank) return aRank - bRank;
      const aConfigured = isBuiltinClientConfigured(a);
      const bConfigured = isBuiltinClientConfigured(b);
      if (aConfigured !== bConfigured) return aConfigured ? -1 : 1;
      return 0;
    });
}

export function resolveBuiltinClientStatus(
  client: Pick<HostMcpClientStatus, 'configured' | 'connected' | 'needsUpgrade'>,
): BuiltinClientDisplayStatus {
  if (isBuiltinClientConfigured(client)) return 'connected';
  if (client.needsUpgrade) return 'upgrade';
  return 'available';
}
