import type { ManagedStreamingHi0UiFenceState } from './hi0-ui-fence-tracker';
import {
  MANAGED_PROVIDER_PRESETS,
  enrichModelInfo,
  inferModelCapabilities,
  isCustomRelayProviderId,
  normalizeRelayProtocol,
  slugifyRelayProfileId,
  type ManagedAgentStatusResponse,
  type ManagedAuthKind,
  type ManagedBuiltinProviderId,
  type ManagedConfiguredProviderSummary,
  type ManagedCustomRelayProfile,
  type ManagedEffortMode,
  type ManagedInputMode,
  type ManagedMessage,
  type ManagedModelInfo,
  type ManagedProviderId,
  type ManagedProviderModelsResponse,
  type ManagedProviderPreset,
  type ManagedProviderPublicConfig,
  type ManagedProviderTestStage,
  type ManagedQueuedTask,
  type ManagedQueuedTaskStatus,
  type ManagedQueueSnapshot,
  type ManagedQuestionItem,
  type ManagedQuestionRequest,
  type ManagedRelayProtocol,
  type ManagedScheduleMisfirePolicy,
  type ManagedSessionBudget,
  type ManagedSessionDetail,
  type ManagedSessionEvent,
  type ManagedSessionStatus,
  type ManagedSessionSummary,
  type ManagedTaskPriority,
  type ManagedTaskSchedule,
  type ManagedTaskScheduleStatus,
  type ManagedTaskScheduleType,
  type ManagedToolScreenshot,
  type ManagedToolTrace,
  type ManagedTurnHeartbeatPhase,
  type ManagedTurnUsage,
} from '@hi0/protocol';

export {
  inferModelCapabilities,
  isCustomRelayProviderId,
  normalizeRelayProtocol,
  slugifyRelayProfileId,
};

export type {
  ManagedAgentStatusResponse,
  ManagedAuthKind,
  ManagedBuiltinProviderId,
  ManagedCustomRelayProfile,
  ManagedEffortMode,
  ManagedInputMode,
  ManagedMessage,
  ManagedModelInfo,
  ManagedProviderId,
  ManagedProviderModelsResponse,
  ManagedProviderPreset,
  ManagedProviderPublicConfig,
  ManagedQueuedTask,
  ManagedQueuedTaskStatus,
  ManagedQueueSnapshot,
  ManagedQuestionItem,
  ManagedQuestionRequest,
  ManagedRelayProtocol,
  ManagedScheduleMisfirePolicy,
  ManagedSessionBudget,
  ManagedSessionDetail,
  ManagedSessionEvent,
  ManagedSessionStatus,
  ManagedSessionSummary,
  ManagedTaskPriority,
  ManagedTaskSchedule,
  ManagedTaskScheduleStatus,
  ManagedTaskScheduleType,
  ManagedToolScreenshot,
  ManagedToolTrace,
  ManagedTurnUsage,
};

export type ManagedProviderEntrySummary = ManagedConfiguredProviderSummary;

export interface ManagedSidecarStreamEntry {
  queryId: string;
  sessionId?: string;
  question: string;
  answer: string;
  status: 'streaming' | 'completed' | 'failed';
  error?: string;
  durationMs?: number;
  timestamp?: number;
}

export interface ManagedTurnHeartbeat {
  turnId?: string;
  phase: ManagedTurnHeartbeatPhase;
  elapsedMs: number;
  activeToolName?: string;
  detail?: string;
  timestamp?: number;
}

export interface ManagedOAuthStartResponse {
  ok: boolean;
  flowId?: string;
  providerId?: 'codex' | 'grok';
  mode?: 'pkce' | 'device';
  url?: string;
  authUrl?: string;
  verificationUrl?: string;
  userCode?: string;
  intervalMs?: number;
  expiresAt?: number;
  error?: string;
}

export interface ManagedOAuthCompleteResponse {
  ok: boolean;
  status?: 'pending' | 'authorized' | 'completed';
  providerId?: 'codex' | 'grok';
  accountId?: string | null;
  accountLabel?: string | null;
  config?: ManagedProviderPublicConfig;
  error?: string;
}

export interface ManagedProviderTestResponse {
  ok: boolean;
  providerId?: ManagedProviderId;
  verifiedModel?: string;
  latencyMs?: number;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  stage?: ManagedProviderTestStage;
  error?: string;
}

export interface ManagedStreamingTurnState {
  sessionId: string;
  text: string;
  thought: string;
  /** Incrementally tracked latest bold `**Heading**` (or opening snippet) to avoid 60Hz O(N^2) regex scans. */
  latestThoughtHeading?: string;
  /** Incrementally tracked ```hi0-ui fence / leading JSON state to avoid per-chunk full-buffer regex scans. */
  hi0UiFence?: ManagedStreamingHi0UiFenceState;
  tools: ManagedToolTrace[];
  startedAt: number;
  lastError?: string | null;
}

export type ManagedSessionHydrationStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ManagedSessionHydrationEntry {
  status: ManagedSessionHydrationStatus;
  error?: string | null;
}

export interface ManagedHistorySearchItem {
  seq: number;
  messageId: string;
  sessionId: string;
  sessionTitle: string;
  role: 'user' | 'assistant' | 'system';
  snippet: string;
  createdAt: number;
  createdAtIso: string;
}

const PROVIDER_MONOGRAMS: Readonly<Record<string, string>> = {
  anthropic: 'AN',
  openai: 'OA',
  gemini: 'GM',
  codex: 'CX',
  grok: 'GK',
  gateway: 'GW',
  openrouter: 'OR',
  deepseek: 'DS',
  zai: 'ZA',
  moonshot: 'KM',
  qwen: 'QW',
  ollama: 'OL',
  lmstudio: 'LM',
  custom: 'RL',
};

export function getProviderMonogram(id: string, label?: string): string {
  if (PROVIDER_MONOGRAMS[id]) return PROVIDER_MONOGRAMS[id];
  if (label && label.trim()) {
    const words = label
      .trim()
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff\s-]+/g, ' ')
      .split(/[\s-]+/)
      .filter(Boolean);
    if (words.length >= 2 && /^[a-zA-Z0-9]/.test(words[0]) && /^[a-zA-Z0-9]/.test(words[1])) {
      return `${words[0][0]}${words[1][0]}`.toUpperCase();
    }
    const first = words[0] ?? label.trim();
    return first.slice(0, 2).toUpperCase();
  }
  if (id.startsWith('custom:')) return 'RL';
  return id.slice(0, 2).toUpperCase() || 'AI';
}

export function extractEndpointHost(baseUrl?: string | null, fallbackUrl?: string | null): string {
  const raw = (baseUrl && baseUrl.trim()) || (fallbackUrl && fallbackUrl.trim()) || '';
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.host;
  } catch {
    return raw.replace(/^https?:\/\//i, '').split('/')[0] ?? '';
  }
}

export function classifyLatencyTone(latencyMs?: number | null): 'success' | 'warning' | 'danger' {
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 500) {
    return 'success';
  }
  if (latencyMs <= 1000) {
    return 'warning';
  }
  return 'danger';
}

export function formatContextWindowTag(contextWindow?: number | null): string | null {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return null;
  }
  if (contextWindow >= 950_000) {
    const millions = contextWindow / 1_000_000;
    if (Math.abs(millions - 1) <= 0.06) return '1M';
    const rounded = Math.round(millions * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}M` : `${rounded.toFixed(1)}M`;
  }
  const thousands = Math.round(contextWindow / 1_000);
  return `${Math.max(1, thousands)}K`;
}

function isExcludedNonChatFrontendModelId(rawId: string): boolean {
  const low = rawId.trim().toLowerCase();
  if (
    /^(?:text-embedding|embedding|imagen|veo|aqa|tts-|whisper|dall-e|moderation|omni-moderation|antigravity-|deep-research-|learnlm-|lyria|genie)/.test(
      low,
    )
  ) {
    return true;
  }
  return /(?:^|[-/:])(?:embedding|embeddings|rerank|reranker|tts|transcribe|realtime-audio|image|imagen|computer-use|robotics|nano-banana|lyria|genie|veo|aqa|bison|gecko|live|native-audio)(?:$|[-/:])/.test(
    low,
  );
}

function frontendModelRank(modelId: string, presetOrder: readonly string[]): number {
  const low = modelId.trim().toLowerCase();
  const presetIdx = presetOrder.findIndex((p) => p.toLowerCase() === low);
  if (presetIdx >= 0) return presetIdx;
  if (low === 'auto' || low === 'hi0-auto' || low === 'gemini-auto') return 0;
  if (/^gemini-helium\b/.test(low)) return 10;
  if (/^gemini-4-neon\b/.test(low)) return 11;
  if (/^gemini-4-carbon\b/.test(low)) return 12;
  if (/^gemini-4-/.test(low)) return 15;
  if (/^gemini-3\.[86]/.test(low)) return 20;
  if (/^gemini-3\./.test(low)) return 25;
  if (
    /claude-(?:sonnet|opus|haiku)-5|(?:^|\/)gpt-6|deepseek-v4|qwen4|glm-5|kimi-k3|grok-4/.test(low)
  ) {
    return 15;
  }
  if (/gemini-(?:2\.5|2\.0|1\.5|1\.0)|claude-[123]\b/.test(low)) {
    return 500;
  }
  return 100;
}

function isSyntheticGoogleAutoId(modelId: string): boolean {
  const low = modelId.trim().toLowerCase();
  return low === 'auto' || low === 'hi0-auto' || low === 'hi0-google-auto' || low === 'gemini-auto';
}

function hasModernGoogleStackLiveId(ids: Iterable<string>): boolean {
  for (const id of ids) {
    if (/^(?:gemini-helium|gemini-4-[a-z0-9-]+)\b/i.test(id.trim())) {
      return true;
    }
  }
  return false;
}

export function mergeProviderModelInfos(sources: {
  liveInfos?: readonly ManagedModelInfo[];
  liveIds?: readonly string[];
  entryInfos?: readonly ManagedModelInfo[];
  entryIds?: readonly string[];
  presetInfos?: readonly ManagedModelInfo[];
  presetIds?: readonly string[];
  currentModel?: string;
}): ManagedModelInfo[] {
  const byId = new Map<string, ManagedModelInfo>();
  const currentClean = sources.currentModel?.trim() ?? '';

  const upsert = (
    info: Partial<ManagedModelInfo> & { id: string },
    fallbackSource: ManagedModelInfo['source'],
    allowExcluded = false,
  ) => {
    const id = info.id.trim();
    if (!id) return;
    if (!allowExcluded && isExcludedNonChatFrontendModelId(id)) return;
    const prev = byId.get(id);
    const merged = enrichModelInfo(
      {
        ...prev,
        ...info,
        id,
        source: prev?.source === 'live' ? 'live' : (info.source ?? prev?.source ?? fallbackSource),
      },
      undefined,
      undefined,
      fallbackSource ?? 'preset',
    );
    byId.set(id, merged);
  };

  for (const item of sources.liveInfos ?? []) {
    upsert(item, 'live');
  }
  for (const id of sources.liveIds ?? []) {
    upsert({ id, source: 'live' }, 'live');
  }
  const hasLiveDiscovery = byId.size > 0;
  const liveHasModernGoogleStack = hasLiveDiscovery && hasModernGoogleStackLiveId(byId.keys());

  if (!hasLiveDiscovery) {
    for (const item of sources.presetInfos ?? []) {
      upsert(item, item.source ?? 'catalog');
    }
    for (const id of sources.presetIds ?? []) {
      upsert({ id }, 'preset');
    }
  } else if (liveHasModernGoogleStack) {
    for (const item of sources.presetInfos ?? []) {
      if (isSyntheticGoogleAutoId(item.id)) {
        upsert(item, item.source ?? 'catalog');
      }
    }
    for (const id of sources.presetIds ?? []) {
      if (isSyntheticGoogleAutoId(id)) {
        upsert({ id }, 'preset');
      }
    }
  }

  for (const item of sources.entryInfos ?? []) {
    upsert(item, item.source ?? 'live');
  }
  for (const id of sources.entryIds ?? []) {
    upsert({ id }, 'live');
  }
  if (currentClean && !isExcludedNonChatFrontendModelId(currentClean)) {
    upsert({ id: currentClean }, 'preset', true);
  }

  const presetOrder = [
    ...(sources.presetIds ?? []),
    ...(sources.presetInfos?.map((m) => m.id) ?? []),
  ];

  const currentLow = currentClean.toLowerCase();

  return Array.from(byId.values()).sort((a, b) => {
    if (currentLow) {
      const aIsCurrent = a.id.toLowerCase() === currentLow;
      const bIsCurrent = b.id.toLowerCase() === currentLow;
      if (aIsCurrent !== bIsCurrent) return aIsCurrent ? -1 : 1;
    }
    const ra = frontendModelRank(a.id, presetOrder);
    const rb = frontendModelRank(b.id, presetOrder);
    if (ra !== rb) return ra - rb;
    return a.id.localeCompare(b.id);
  });
}

const CONSOLE_PROVIDER_ORDER: readonly ManagedBuiltinProviderId[] = [
  'codex',
  'grok',
  'anthropic',
  'gemini',
  'openai',
  'gateway',
  'openrouter',
  'deepseek',
  'zai',
  'moonshot',
  'qwen',
  'ollama',
  'lmstudio',
  'custom',
];

const CONSOLE_PROVIDER_RANK = new Map<string, number>(
  CONSOLE_PROVIDER_ORDER.map((id, idx) => [id, idx]),
);

export const DEFAULT_MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  ...MANAGED_PROVIDER_PRESETS,
].sort((a, b) => {
  const ra = CONSOLE_PROVIDER_RANK.get(a.id) ?? CONSOLE_PROVIDER_ORDER.length;
  const rb = CONSOLE_PROVIDER_RANK.get(b.id) ?? CONSOLE_PROVIDER_ORDER.length;
  return ra - rb;
});

export function mergeProviderPresets(
  defaults: readonly ManagedProviderPreset[],
  incoming?: readonly ManagedProviderPreset[],
): ManagedProviderPreset[] {
  if (!incoming || incoming.length === 0) return [...defaults];
  const incomingById = new Map<string, ManagedProviderPreset>();
  for (const item of incoming) {
    incomingById.set(item.id, item);
  }
  const merged: ManagedProviderPreset[] = defaults.map((def) => {
    const server = incomingById.get(def.id);
    if (!server) return def;
    incomingById.delete(def.id);
    return {
      ...def,
      ...server,
      category: server.category ?? def.category,
      suggestedModels:
        Array.isArray(server.suggestedModels) && server.suggestedModels.length > 0
          ? server.suggestedModels
          : def.suggestedModels,
    };
  });
  for (const extra of incomingById.values()) {
    merged.push({
      ...extra,
      category:
        extra.category ??
        (isCustomRelayProviderId(extra.id)
          ? 'custom'
          : extra.isLocal
            ? 'local'
            : extra.authKind === 'oauth'
              ? 'oauth'
              : 'cloud'),
    });
  }
  return merged;
}

export const DEFAULT_MANAGED_PUBLIC_CONFIG: ManagedProviderPublicConfig = {
  activeProvider: 'anthropic',
  model: 'claude-sonnet-5-5',
  baseUrl: 'https://api.anthropic.com/v1',
  effortMode: 'auto_fast',
  hasApiKey: false,
  oauthConnected: false,
  configuredProviders: {},
};

export function sumTurnTokens(usage?: ManagedTurnUsage | null): number {
  if (!usage) return 0;
  return (
    Math.max(0, usage.inputTokens ?? 0) +
    Math.max(0, usage.outputTokens ?? 0) +
    Math.max(0, usage.cacheReadTokens ?? 0) +
    Math.max(0, usage.cacheWriteTokens ?? 0) +
    Math.max(0, usage.reasoningTokens ?? 0)
  );
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 1 : 2)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  }
  return String(Math.round(tokens));
}

export function formatEstimatedUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd < 0) return '$0.00';
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
