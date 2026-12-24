export type ManagedBuiltinProviderId =
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'gateway'
  | 'openrouter'
  | 'deepseek'
  | 'zai'
  | 'moonshot'
  | 'qwen'
  | 'custom'
  | 'ollama'
  | 'lmstudio'
  | 'codex'
  | 'grok';

export type ManagedProviderId = ManagedBuiltinProviderId | `custom:${string}`;

export type ManagedAuthKind = 'api_key' | 'oauth' | 'optional_key';

export type ManagedRelayProtocol = 'openai-chat-completions' | 'anthropic-messages';

export type ManagedProviderCategory = 'oauth' | 'cloud' | 'local' | 'relay' | 'custom';

export type ManagedEffortMode = 'auto_fast' | 'low' | 'medium' | 'high';

export type ManagedSessionStatus =
  | 'idle'
  | 'running'
  | 'waiting_human'
  | 'waiting_question'
  | 'cancelled'
  | 'error';

export type ManagedInputMode = 'auto' | 'ask' | 'prompt' | 'steer' | 'followup';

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
  phase: 'thinking' | 'generating_tool' | 'executing_tool';
  elapsedMs: number;
  activeToolName?: string;
  detail?: string;
  timestamp?: number;
}

export interface ManagedModelInfo {
  id: string;
  name?: string;
  provider?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: boolean;
  vision?: boolean;
  toolUse?: boolean;
  source?: 'live' | 'catalog' | 'preset';
}

export interface ManagedProviderPreset {
  id: ManagedProviderId;
  label: string;
  authKind: ManagedAuthKind;
  defaultBaseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  modelInfos?: ManagedModelInfo[];
  protocol?: ManagedRelayProtocol;
  category?: ManagedProviderCategory;
  monogram?: string;
  supportsOAuth?: boolean;
  isLocal?: boolean;
  editableBaseUrl?: boolean;
  autoFetchModels?: boolean;
}

export interface ManagedCustomRelayProfile {
  id: ManagedProviderId;
  profileId?: string;
  label: string;
  protocol: ManagedRelayProtocol;
  baseUrl: string;
  model: string;
  hasApiKey?: boolean;
  maskedApiKey?: string;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  lastLatencyMs?: number;
  lastTestedAt?: number;
}

export interface ManagedProviderEntrySummary {
  id?: ManagedProviderId;
  label?: string;
  protocol?: ManagedRelayProtocol | 'openai' | 'anthropic';
  model?: string;
  baseUrl?: string;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  lastLatencyMs?: number;
  lastTestedAt?: number;
}

export interface ManagedProviderPublicConfig {
  activeProvider: ManagedProviderId;
  activeProfileId?: string;
  model: string;
  baseUrl: string;
  protocol?: ManagedRelayProtocol | 'openai' | 'anthropic';
  effortMode: ManagedEffortMode;
  hasApiKey: boolean;
  maskedApiKey?: string;
  oauthConnected: boolean;
  oauthAccountLabel?: string;
  lastLatencyMs?: number;
  lastTestedAt?: number;
  configuredProviders: Partial<Record<string, ManagedProviderEntrySummary>>;
  customProfiles?: ManagedCustomRelayProfile[];
  profiles?: ManagedCustomRelayProfile[];
}

export interface ManagedQuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface ManagedQuestionItem {
  id: string;
  question: string;
  header?: string;
  options?: ManagedQuestionOption[];
  allowMultiple?: boolean;
  allowFreeForm?: boolean;
}

export interface ManagedQuestionRequest {
  requestId: string;
  sessionId: string;
  allowPartialAnswers?: boolean;
  questions: ManagedQuestionItem[];
  createdAt: number;
}

export interface ManagedToolTrace {
  callId: string;
  toolName: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number;
  endedAt?: number;
  inputPreview?: string;
  outputPreview?: string;
  isError?: boolean;
}

export interface ManagedMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  thought?: string;
  mode?: 'prompt' | 'steer' | 'followup' | 'ask';
  sidecar?: boolean;
  queryId?: string;
  toolTraces?: ManagedToolTrace[];
  createdAt: number;
  stopReason?: string;
}

export interface ManagedSessionSummary {
  id: string;
  agentId: string;
  title: string;
  status: ManagedSessionStatus;
  provider: ManagedProviderId;
  model: string;
  lastMessagePreview?: string;
  pendingQuestion?: ManagedQuestionRequest | null;
  createdAt: number;
  updatedAt: number;
}

export interface ManagedSessionDetail extends ManagedSessionSummary {
  messages: ManagedMessage[];
}

export interface ManagedSessionEventBase {
  seq: number;
  sessionId: string;
  timestamp: number;
}

export type ManagedSessionEvent =
  | (ManagedSessionEventBase & {
      type: 'session.updated';
      session?: ManagedSessionSummary;
      status?: ManagedSessionStatus;
      title?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.started';
      turnId?: string;
      userMessage?: ManagedMessage;
      prompt?: string;
      mode?: 'prompt' | 'steer' | 'followup';
    })
  | (ManagedSessionEventBase & {
      type: 'text.delta';
      delta?: string;
      text?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'thought.delta';
      delta?: string;
      thought?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.started';
      callId?: string;
      toolName?: string;
      inputPreview?: string;
      tool?: ManagedToolTrace;
      trace?: ManagedToolTrace;
    })
  | (ManagedSessionEventBase & {
      type: 'tool.completed';
      callId?: string;
      toolName?: string;
      outputPreview?: string;
      isError?: boolean;
      status?: 'completed' | 'failed';
      tool?: ManagedToolTrace;
      trace?: ManagedToolTrace;
    })
  | (ManagedSessionEventBase & {
      type: 'question.asked';
      question?: ManagedQuestionRequest;
      request?: ManagedQuestionRequest;
    })
  | (ManagedSessionEventBase & {
      type: 'question.answered';
      requestId: string;
      action?: 'answered' | 'declined';
    })
  | (ManagedSessionEventBase & {
      type: 'steer.accepted';
      text?: string;
      message?: ManagedMessage;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.completed';
      message?: ManagedMessage;
      text?: string;
      stopReason?: string;
      status?: ManagedSessionStatus;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.failed';
      error?: string;
      message?: string;
      cancelled?: boolean;
      status?: ManagedSessionStatus;
    })
  | (ManagedSessionEventBase & {
      type: 'turn.heartbeat';
      turnId?: string;
      phase: 'thinking' | 'generating_tool' | 'executing_tool';
      elapsedMs: number;
      activeToolName?: string;
      detail?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.started';
      queryId: string;
      question: string;
      activeTurnId?: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.delta';
      queryId: string;
      delta: string;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.completed';
      queryId: string;
      question: string;
      answer: string;
      durationMs: number;
    })
  | (ManagedSessionEventBase & {
      type: 'sidecar.failed';
      queryId: string;
      error: string;
    });

export interface ManagedAgentStatusResponse {
  ok: boolean;
  configured: boolean;
  config: ManagedProviderPublicConfig;
  activeSession: ManagedSessionSummary | null;
  recentSessions: ManagedSessionSummary[];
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

export interface ManagedProviderModelsResponse {
  ok: boolean;
  providerId?: ManagedProviderId;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  error?: string;
}

export interface ManagedProviderTestResponse {
  ok: boolean;
  providerId?: ManagedProviderId;
  verifiedModel?: string;
  latencyMs?: number;
  models?: string[];
  modelInfos?: ManagedModelInfo[];
  stage?: 'inference' | 'models' | 'oauth';
  error?: string;
}

export interface ManagedStreamingTurnState {
  sessionId: string;
  text: string;
  thought: string;
  tools: ManagedToolTrace[];
  startedAt: number;
  lastError?: string | null;
}

export const PROVIDER_MONOGRAMS: Readonly<Record<string, string>> = {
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

export function isCustomRelayProviderId(id: string): boolean {
  return id === 'custom' || id.startsWith('custom:');
}

export function normalizeRelayProtocol(raw?: string | null): ManagedRelayProtocol {
  if (!raw) return 'openai-chat-completions';
  const clean = raw.trim().toLowerCase();
  if (clean === 'anthropic-messages' || clean === 'anthropic') {
    return 'anthropic-messages';
  }
  return 'openai-chat-completions';
}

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

/**
 * Enriches any model ID with December 2026 frontier context window, reasoning, and vision metadata
 * when live upstream metadata does not explicitly supply those fields.
 */
export function inferModelCapabilities(
  modelId: string,
  existing?: Partial<ManagedModelInfo>,
): ManagedModelInfo {
  const cleanId = modelId.trim();
  const lower = cleanId.toLowerCase();

  let contextWindow = existing?.contextWindow;
  let reasoning = existing?.reasoning;
  let vision = existing?.vision;

  if (
    /claude-(?:sonnet|opus|haiku)-(?:5|4-[68])|claude-fable-5|claude-(?:sonnet|opus)-5\.5/.test(
      lower,
    )
  ) {
    contextWindow ??= 1_000_000;
    reasoning ??= true;
    vision ??= true;
  } else if (/claude-/.test(lower)) {
    contextWindow ??= 200_000;
    reasoning ??= !/haiku-3/.test(lower);
    vision ??= true;
  } else if (/gpt-(?:6|5\.[46])/.test(lower)) {
    contextWindow ??= 1_050_000;
    reasoning ??= true;
    vision ??= true;
  } else if (/gpt-5|^o[34]/.test(lower)) {
    contextWindow ??= 400_000;
    reasoning ??= true;
    vision ??= true;
  } else if (lower === 'auto' || lower === 'hi0-auto' || lower === 'gemini-auto') {
    contextWindow ??= 1_000_000;
    reasoning ??= true;
    vision ??= true;
  } else if (/gemini-(?:4|3\.[58]|helium)/.test(lower)) {
    contextWindow ??= 1_000_000;
    reasoning ??= !/flash-lite/.test(lower);
    vision ??= true;
  } else if (/grok-4/.test(lower)) {
    contextWindow ??= 256_000;
    reasoning ??= true;
    vision ??= true;
  } else if (/deepseek-v4|deepseek-reasoner/.test(lower)) {
    contextWindow ??= 200_000;
    reasoning ??= true;
    vision ??= /vision|v4-pro|v4\.1/.test(lower);
  } else if (/deepseek/.test(lower)) {
    contextWindow ??= 128_000;
    reasoning ??= false;
    vision ??= false;
  } else if (/glm-5/.test(lower)) {
    contextWindow ??= 200_000;
    reasoning ??= true;
    vision ??= /5\.4/.test(lower);
  } else if (/kimi-k(?:3|2\.7)/.test(lower)) {
    contextWindow ??= 256_000;
    reasoning ??= true;
    vision ??= /k3/.test(lower);
  } else if (/qwen4-max|qwen3\.8-max/.test(lower)) {
    contextWindow ??= 1_000_000;
    reasoning ??= true;
    vision ??= true;
  } else if (/qwen4|qwen3\.8/.test(lower)) {
    contextWindow ??= 256_000;
    reasoning ??= true;
    vision ??= /vl|max/.test(lower);
  }

  const autoDisplayName =
    !existing?.name && (lower === 'auto' || lower === 'hi0-auto' || lower === 'gemini-auto')
      ? 'Gemini Auto (Helium · Neon · Carbon)'
      : existing?.name;

  return {
    id: cleanId,
    ...(autoDisplayName ? { name: autoDisplayName } : {}),
    ...(existing?.provider ? { provider: existing.provider } : {}),
    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
    ...(typeof existing?.maxOutputTokens === 'number'
      ? { maxOutputTokens: existing.maxOutputTokens }
      : {}),
    ...(typeof reasoning === 'boolean' ? { reasoning } : {}),
    ...(typeof vision === 'boolean' ? { vision } : {}),
    source: existing?.source ?? 'preset',
  };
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
  if (/claude-(?:sonnet|opus|haiku)-5|(?:^|\/)gpt-6|deepseek-v4|qwen4|glm-5|kimi-k3|grok-4/.test(low)) {
    return 15;
  }
  if (/gemini-(?:2\.5|2\.0|1\.5|1\.0)|claude-[123]\b/.test(low)) {
    return 500;
  }
  return 100;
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
    const merged = inferModelCapabilities(id, {
      ...prev,
      ...info,
      source: prev?.source === 'live' ? 'live' : (info.source ?? prev?.source ?? fallbackSource),
    });
    byId.set(id, merged);
  };

  for (const item of sources.presetInfos ?? []) {
    upsert(item, item.source ?? 'catalog');
  }
  for (const id of sources.presetIds ?? []) {
    upsert({ id }, 'preset');
  }
  for (const item of sources.liveInfos ?? []) {
    upsert(item, 'live');
  }
  for (const id of sources.liveIds ?? []) {
    upsert({ id, source: 'live' }, 'live');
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

export function slugifyRelayProfileId(
  label: string,
  existingIds: Iterable<string> = [],
): ManagedProviderId {
  const taken = new Set(existingIds);
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const base = ascii || 'relay';
  let candidate: ManagedProviderId = `custom:${base}`;
  let suffix = 2;
  while (taken.has(candidate)) {
    candidate = `custom:${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

export const DEFAULT_MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  {
    id: 'codex',
    label: 'ChatGPT Plan',
    authKind: 'oauth',
    category: 'oauth',
    monogram: 'CX',
    defaultBaseUrl: '',
    defaultModel: 'gpt-6.2-sol',
    suggestedModels: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.4'],
    supportsOAuth: true,
  },
  {
    id: 'grok',
    label: 'Grok Plan',
    authKind: 'oauth',
    category: 'oauth',
    monogram: 'GK',
    defaultBaseUrl: '',
    defaultModel: 'grok-4.7',
    suggestedModels: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
    supportsOAuth: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'AN',
    protocol: 'anthropic-messages',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-5-5',
    suggestedModels: [
      'claude-sonnet-5-5',
      'claude-opus-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-opus-4-8',
      'claude-sonnet-4-6',
    ],
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'GM',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-4-carbon',
    suggestedModels: [
      'auto',
      'gemini-helium',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'OA',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-6.3-astra',
    suggestedModels: [
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-sol',
      'gpt-6-luna',
      'gpt-5.6-sol',
      'gpt-5.4',
    ],
  },
  {
    id: 'gateway',
    label: 'Vercel AI Gateway',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'GW',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    autoFetchModels: true,
    suggestedModels: [
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-opus-5.5',
      'openai/gpt-6.3-astra',
      'openai/gpt-6.2-sol',
      'google/gemini-4-carbon',
      'google/gemini-4-neon',
      'deepseek/deepseek-v4.1-flash-1214',
      'zai/glm-5.4',
      'alibaba/qwen4-max',
      'moonshotai/kimi-k3.1-pro',
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'OR',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
    autoFetchModels: true,
    suggestedModels: [
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-opus-5.5',
      'openai/gpt-6.3-astra',
      'google/gemini-4-carbon',
      'deepseek/deepseek-v4.1-flash-1214',
      'qwen/qwen4-max',
      'z-ai/glm-5.4',
      'moonshotai/kimi-k3.1-pro',
    ],
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'DS',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-v4-pro',
    suggestedModels: [
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'deepseek-chat',
      'deepseek-reasoner',
    ],
  },
  {
    id: 'zai',
    label: 'Z.AI GLM',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'ZA',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    defaultModel: 'glm-5.4',
    suggestedModels: ['glm-5.4', 'glm-5.3-flashx', 'glm-5.3-flash', 'glm-5.3'],
  },
  {
    id: 'moonshot',
    label: 'Moonshot Kimi',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'KM',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.1-pro',
    suggestedModels: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3', 'kimi-k2.7-code'],
  },
  {
    id: 'qwen',
    label: 'Alibaba Qwen',
    authKind: 'api_key',
    category: 'cloud',
    monogram: 'QW',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen4-max',
    suggestedModels: ['qwen4-max', 'qwen4-35b-a3b', 'qwen3.8-max', 'qwen3.8-flash'],
  },
  {
    id: 'ollama',
    label: 'Ollama',
    authKind: 'optional_key',
    category: 'local',
    monogram: 'OL',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen4:35b-a3b',
    suggestedModels: ['qwen4:35b-a3b', 'glm-5.4:latest', 'deepseek-v4:latest'],
    isLocal: true,
    autoFetchModels: true,
  },
  {
    id: 'lmstudio',
    label: 'LM Studio',
    authKind: 'optional_key',
    category: 'local',
    monogram: 'LM',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    suggestedModels: [],
    isLocal: true,
    autoFetchModels: true,
  },
  {
    id: 'custom',
    label: 'Custom Relay',
    authKind: 'api_key',
    category: 'relay',
    monogram: 'RL',
    protocol: 'anthropic-messages',
    defaultBaseUrl: '',
    defaultModel: 'claude-sonnet-5-5',
    suggestedModels: [],
  },
];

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
      monogram: server.monogram ?? def.monogram,
      autoFetchModels: server.autoFetchModels ?? def.autoFetchModels,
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
          ? 'relay'
          : extra.isLocal
            ? 'local'
            : extra.authKind === 'oauth'
              ? 'oauth'
              : 'cloud'),
      monogram: extra.monogram ?? getProviderMonogram(extra.id, extra.label),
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
