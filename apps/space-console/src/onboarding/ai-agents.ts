import claudeColorIconUrl from '../assets/ai-icons/claude-color.svg';
import openaiIconUrl from '../assets/ai-icons/openai.svg';
import cursorIconUrl from '../assets/ai-icons/cursor.svg';
import antigravityColorIconUrl from '../assets/ai-icons/antigravity-color.svg';
import type { MessageKey } from '../i18n';

/**
 * 5 Tier-1 verified external AI clients supported for one-click MCP setup.
 * All other MCP clients connect cleanly via "Other Clients / Copy Standard MCP Config".
 */
export const TIER1_AGENT_IDS = [
  'antigravity',
  'codex',
  'claude-desktop',
  'cursor',
  'claude-code',
] as const;

export type BuiltinClientId = (typeof TIER1_AGENT_IDS)[number];

export interface HostMcpClientStatus {
  id: BuiltinClientId;
  name: string;
  userId: string;
  transport: 'http' | 'stdio';
  detected: boolean;
  connected: boolean;
  serverName: string;
  configPath: string;
  endpoint: string;
  manualCommand: string;
}

export type HostSurfaceMode = 'embedded' | 'standalone';

export interface BuiltinAgentMeta {
  name: string;
  avClass: string;
  iconUrl: string;
  invertIcon?: boolean;
  surfaceMode: HostSurfaceMode;
  openTipKey: MessageKey;
  connectHintKey: MessageKey;
}

export const BUILTIN_AGENT_META: Record<BuiltinClientId, BuiltinAgentMeta> = {
  antigravity: {
    name: 'Antigravity',
    avClass: 'hi0-ob-av-light',
    iconUrl: antigravityColorIconUrl,
    surfaceMode: 'embedded',
    openTipKey: 'onboarding.agents.openTip.reloadMcp',
    connectHintKey: 'onboarding.agents.connectHint.autoRefresh',
  },
  codex: {
    name: 'ChatGPT · Codex',
    avClass: 'hi0-ob-av-dark',
    iconUrl: openaiIconUrl,
    invertIcon: true,
    surfaceMode: 'embedded',
    openTipKey: 'onboarding.agents.openTip.app',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  'claude-desktop': {
    name: 'Claude Desktop',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    surfaceMode: 'standalone',
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.restart',
  },
  cursor: {
    name: 'Grok Build',
    avClass: 'hi0-ob-av-dark',
    iconUrl: cursorIconUrl,
    invertIcon: true,
    surfaceMode: 'standalone',
    openTipKey: 'onboarding.agents.openTip.enableMcp',
    connectHintKey: 'onboarding.agents.connectHint.enableMcp',
  },
  'claude-code': {
    name: 'Claude Code',
    avClass: 'hi0-ob-av-claude',
    iconUrl: claudeColorIconUrl,
    surfaceMode: 'standalone',
    openTipKey: 'onboarding.agents.openTip.terminal',
    connectHintKey: 'onboarding.agents.connectHint.terminal',
  },
};

const BUILTIN_AGENT_ID_SET = new Set<string>(TIER1_AGENT_IDS);

export function isBuiltinClientId(value: string | null | undefined): value is BuiltinClientId {
  return typeof value === 'string' && BUILTIN_AGENT_ID_SET.has(value);
}

/**
 * Filter and sort Hub `/api/mcp/clients` responses strictly to the 5 Tier-1 clients,
 * normalizing display names to the canonical Tier-1 labels.
 */
export function filterTier1Clients(
  rawClients: readonly { id: string }[],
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
