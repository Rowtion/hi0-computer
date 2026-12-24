import claudeColorIconUrl from '../assets/ai-icons/claude-color.svg';
import openaiIconUrl from '../assets/ai-icons/openai.svg';
import cursorIconUrl from '../assets/ai-icons/cursor.svg';
import antigravityColorIconUrl from '../assets/ai-icons/antigravity-color.svg';
import geminiColorIconUrl from '../assets/ai-icons/gemini-color.svg';
import type { MessageKey } from '../i18n';

/**
 * 6 Tier-1 verified external AI clients supported for one-click MCP setup.
 * All other MCP clients connect cleanly via "Other Clients / Copy Standard MCP Config".
 */
export const TIER1_AGENT_IDS = [
  'antigravity',
  'codex',
  'claude-desktop',
  'cursor',
  'claude-code',
  'gemini-cli',
] as const;

export type BuiltinClientId = (typeof TIER1_AGENT_IDS)[number];

export interface HostMcpClientStatus {
  id: BuiltinClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  connected: boolean;
  needsUpgrade?: boolean;
  configuredHubUrl?: string;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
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
};

const BUILTIN_AGENT_ID_SET = new Set<string>(TIER1_AGENT_IDS);

export function isBuiltinClientId(value: string | null | undefined): value is BuiltinClientId {
  return typeof value === 'string' && BUILTIN_AGENT_ID_SET.has(value);
}

/**
 * Filter and sort Hub `/api/mcp/clients` responses strictly to the 6 Tier-1 clients,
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
    .filter((c) => c.detected || c.connected)
    .sort((a, b) => {
      if (connectedFirst && a.connected !== b.connected) {
        return a.connected ? -1 : 1;
      }
      const aRank = TIER1_AGENT_IDS.indexOf(a.id);
      const bRank = TIER1_AGENT_IDS.indexOf(b.id);
      if (aRank !== bRank) return aRank - bRank;
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return 0;
    });
}

export function resolveBuiltinClientStatus(
  client: Pick<HostMcpClientStatus, 'connected' | 'needsUpgrade'>,
): BuiltinClientDisplayStatus {
  if (client.connected) return 'connected';
  if (client.needsUpgrade) return 'upgrade';
  return 'available';
}
