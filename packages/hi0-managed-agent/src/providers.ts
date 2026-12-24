import { randomBytes } from 'node:crypto';
import { listModels, type FxCustomProviderModel, type FxFetch } from 'libfx';
import { refreshCredentials as refreshChatgptCredentials } from 'libfx/chatgpt';
import { refreshCredentials as refreshGrokCredentials } from 'libfx/grok';
import {
  MANAGED_CUSTOM_PROFILE_ID_REGEX,
  type ManagedCustomProfileId,
  type ManagedModelInfo,
  type ManagedModelSource,
  type ManagedProviderCategory,
  type ManagedProviderId,
  type ManagedProviderPreset,
  type ManagedProviderTestStage,
  type ManagedRelayProtocol,
} from '@hi0/protocol';
import {
  ANTHROPIC_API_VERSION,
  supportsAnthropicExtendedThinking,
} from './anthropic-messages-fetch.js';
import {
  FX_CODING_AGENT_MODELS_URL,
  enrichModelInfo,
  inferModelCapabilities,
  parseFxCodingAgentCatalog,
} from './model-catalog.js';
import { isGoogleAutoModelAlias } from './gemini-decision-router.js';
import type { ManagedOAuthCredentials } from './types.js';

function definePreset(
  preset: Omit<ManagedProviderPreset, 'modelInfos'> & { category: ManagedProviderCategory },
): ManagedProviderPreset {
  return {
    ...preset,
    modelInfos: preset.suggestedModels.map((modelId) =>
      inferModelCapabilities(modelId, preset.id, preset.protocol, 'preset'),
    ),
  };
}

export const MANAGED_PROVIDER_PRESETS: readonly ManagedProviderPreset[] = [
  definePreset({
    id: 'anthropic',
    label: 'Anthropic',
    authKind: 'api_key',
    category: 'cloud',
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
    editableBaseUrl: true,
    envVars: ['ANTHROPIC_API_KEY'],
  }),
  definePreset({
    id: 'openai',
    label: 'OpenAI',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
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
    editableBaseUrl: true,
    envVars: ['OPENAI_API_KEY'],
  }),
  definePreset({
    id: 'gemini',
    label: 'Google Gemini',
    authKind: 'api_key',
    category: 'cloud',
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
    editableBaseUrl: true,
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  }),
  definePreset({
    id: 'gateway',
    label: 'Vercel AI Gateway',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://ai-gateway.vercel.sh/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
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
    editableBaseUrl: false,
    envVars: ['AI_GATEWAY_API_KEY'],
  }),
  definePreset({
    id: 'openrouter',
    label: 'OpenRouter',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-5.5',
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
    editableBaseUrl: true,
    envVars: ['OPENROUTER_API_KEY'],
  }),
  definePreset({
    id: 'deepseek',
    label: 'DeepSeek',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-v4-pro',
    suggestedModels: [
      'deepseek-v4-pro',
      'deepseek-v4-flash',
      'deepseek-v4-flash-vision-exp',
      'deepseek-chat',
      'deepseek-reasoner',
    ],
    editableBaseUrl: true,
    envVars: ['DEEPSEEK_API_KEY'],
  }),
  definePreset({
    id: 'zai',
    label: 'Z.AI (GLM)',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://api.z.ai/api/paas/v4',
    defaultModel: 'glm-5.4',
    suggestedModels: ['glm-5.4', 'glm-5.3-flashx', 'glm-5.3-flash', 'glm-5.3'],
    editableBaseUrl: true,
    envVars: ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
  }),
  definePreset({
    id: 'moonshot',
    label: 'Moonshot (Kimi)',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k3.1-pro',
    suggestedModels: [
      'kimi-k3.1-pro',
      'kimi-k3.1-pro-highspeed',
      'kimi-k3',
      'kimi-k2.7-code',
    ],
    editableBaseUrl: true,
    envVars: ['MOONSHOT_API_KEY'],
  }),
  definePreset({
    id: 'qwen',
    label: 'Alibaba Qwen (DashScope)',
    authKind: 'api_key',
    category: 'cloud',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen4-max',
    suggestedModels: ['qwen4-max', 'qwen4-35b-a3b', 'qwen3.8-max', 'qwen3.8-flash'],
    editableBaseUrl: true,
    envVars: ['DASHSCOPE_API_KEY'],
  }),
  definePreset({
    id: 'ollama',
    label: 'Ollama (Local)',
    authKind: 'optional_key',
    category: 'local',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen4:35b-a3b',
    suggestedModels: ['qwen4:35b-a3b', 'glm-5.4:latest', 'deepseek-v4:latest'],
    isLocal: true,
    editableBaseUrl: true,
    envVars: ['OLLAMA_API_KEY'],
  }),
  definePreset({
    id: 'lmstudio',
    label: 'LM Studio (Local)',
    authKind: 'optional_key',
    category: 'local',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    suggestedModels: [],
    isLocal: true,
    editableBaseUrl: true,
    envVars: ['LMSTUDIO_API_KEY'],
  }),
  definePreset({
    id: 'custom',
    label: 'Custom / Relay Endpoint',
    authKind: 'api_key',
    category: 'custom',
    protocol: 'openai-chat-completions',
    defaultBaseUrl: '',
    defaultModel: 'claude-sonnet-5-5',
    suggestedModels: [],
    editableBaseUrl: true,
    envVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
  }),
  definePreset({
    id: 'codex',
    label: 'ChatGPT Plan (Codex OAuth)',
    authKind: 'oauth',
    category: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'gpt-6.2-sol',
    suggestedModels: [
      'gpt-6.2-sol',
      'gpt-6.3-astra',
      'gpt-6.1-sol',
      'gpt-6-luna',
      'gpt-5.4',
    ],
    supportsOAuth: true,
    editableBaseUrl: false,
    envVars: [],
  }),
  definePreset({
    id: 'grok',
    label: 'Grok Plan (xAI OAuth)',
    authKind: 'oauth',
    category: 'oauth',
    defaultBaseUrl: '',
    defaultModel: 'grok-4.7',
    suggestedModels: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
    supportsOAuth: true,
    editableBaseUrl: false,
    envVars: [],
  }),
];

const PRESET_MAP = new Map<string, ManagedProviderPreset>(
  MANAGED_PROVIDER_PRESETS.map((p) => [p.id, p]),
);

const CUSTOM_BASE_PRESET = PRESET_MAP.get('custom')!;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isCustomProfileId(value: unknown): value is ManagedCustomProfileId {
  return typeof value === 'string' && MANAGED_CUSTOM_PROFILE_ID_REGEX.test(value);
}

export function isValidManagedProviderId(value: unknown): value is ManagedProviderId {
  if (typeof value !== 'string') return false;
  return PRESET_MAP.has(value) || MANAGED_CUSTOM_PROFILE_ID_REGEX.test(value);
}

export function normalizeRelayProtocol(
  raw: unknown,
  providerId?: ManagedProviderId,
): ManagedRelayProtocol {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase();
    if (clean === 'anthropic-messages' || clean === 'anthropic' || clean === 'messages') {
      return 'anthropic-messages';
    }
    if (
      clean === 'openai-chat-completions' ||
      clean === 'openai' ||
      clean === 'chat-completions'
    ) {
      return 'openai-chat-completions';
    }
  }
  if (providerId === 'anthropic') {
    return 'anthropic-messages';
  }
  return 'openai-chat-completions';
}

export function mintCustomProfileId(
  rawId: string | undefined | null,
  labelFallback: string | undefined | null,
  existingIds?: ReadonlySet<string>,
): ManagedCustomProfileId {
  if (typeof rawId === 'string' && rawId.trim()) {
    const trimmed = rawId.trim();
    const withPrefix = trimmed.startsWith('custom:') ? trimmed : `custom:${trimmed}`;
    const candidateSlug = withPrefix
      .slice('custom:'.length)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[-._]+|[-._]+$/g, '')
      .slice(0, 56);
    if (candidateSlug && /^[a-z0-9]/.test(candidateSlug)) {
      const candidate = `custom:${candidateSlug}` as ManagedCustomProfileId;
      if (MANAGED_CUSTOM_PROFILE_ID_REGEX.test(candidate)) {
        return candidate;
      }
    }
  }

  const baseSlug = (labelFallback ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

  const root = baseSlug && /^[a-z0-9]/.test(baseSlug) ? baseSlug : `relay-${randomBytes(3).toString('hex')}`;
  let candidate = `custom:${root}` as ManagedCustomProfileId;
  if (existingIds && existingIds.has(candidate)) {
    let idx = 2;
    while (existingIds.has(`custom:${root}-${idx}`)) {
      idx += 1;
    }
    candidate = `custom:${root}-${idx}` as ManagedCustomProfileId;
  }
  return candidate;
}

export function getManagedProviderPreset(id: ManagedProviderId): ManagedProviderPreset {
  const preset = PRESET_MAP.get(id);
  if (preset) return preset;
  if (isCustomProfileId(id)) {
    return {
      ...CUSTOM_BASE_PRESET,
      id,
    };
  }
  throw new TypeError(`Unknown ManagedProviderId: ${String(id)}`);
}

export function maskApiKey(apiKey: string | undefined | null): string | undefined {
  if (typeof apiKey !== 'string') return undefined;
  const trimmed = apiKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 10) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

export function isNativeGoogleGeminiUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== 'generativelanguage.googleapis.com') {
      return false;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    return cleanPath === '' || cleanPath === '/v1beta';
  } catch {
    return false;
  }
}

export function validateProviderBaseUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const cleaned = rawUrl.trim().replace(/\/+$/, '');
  if (!cleaned) {
    return { ok: false, error: 'Base URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      ok: false,
      error: 'Base URL must be an absolute URL (https://... or http://127.0.0.1:...).',
    };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      ok: false,
      error: 'Base URL must not contain credentials, query parameters, or fragments.',
    };
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
  ) {
    return {
      ok: false,
      error: 'Remote endpoints must use https:// (http:// is allowed only on localhost / 127.0.0.1).',
    };
  }
  return { ok: true, url: cleaned };
}

const STANDARD_REASONING_EFFORTS: Record<string, Record<string, unknown>> = {
  low: { reasoning_effort: 'low' },
  medium: { reasoning_effort: 'medium' },
  high: { reasoning_effort: 'high' },
};

export function modelSupportsCustomReasoningEffort(
  providerId: ManagedProviderId,
  modelId: string,
  protocol?: ManagedRelayProtocol,
): boolean {
  const low = modelId.trim().toLowerCase();
  if (!low) return false;
  if (
    providerId === 'anthropic' ||
    protocol === 'anthropic-messages' ||
    low.includes('claude')
  ) {
    return supportsAnthropicExtendedThinking(low);
  }
  if (
    /(?:^|\/)(?:gpt-[5-9]|o[134])(?:$|[-.:])/.test(low) ||
    /gemini-(?:[3-9]|helium)/.test(low) ||
    /grok-[4-9]/.test(low)
  ) {
    return true;
  }
  return false;
}

export function inferCustomModelMetadata(
  providerId: ManagedProviderId,
  modelId: string,
  protocol?: ManagedRelayProtocol,
): FxCustomProviderModel {
  const low = modelId.trim().toLowerCase();
  const caps = inferModelCapabilities(modelId, providerId, protocol, 'catalog');
  const supportsEffort = modelSupportsCustomReasoningEffort(providerId, low, protocol);
  const effortFields = supportsEffort ? { reasoningEfforts: STANDARD_REASONING_EFFORTS } : {};

  const contextWindow = Math.max(16_384, caps.contextWindow ?? 200_000);
  // Keep per-request output token ceiling strictly < contextWindow and capped at 64K
  // so `libfx` customProvider validation and OpenAI-compatible servers never reject oversized max_tokens.
  const safeMaxOutput = Math.min(
    65_536,
    caps.maxOutputTokens ?? 32_768,
    Math.floor(contextWindow / 2),
  );

  const isOpenAiReasoning =
    protocol !== 'anthropic-messages' &&
    providerId !== 'anthropic' &&
    /(?:^|\/)(?:gpt-[5-9]|o[134])(?:$|[-.:])/.test(low);

  return {
    contextWindow,
    maxOutputTokens: Math.max(4_096, safeMaxOutput),
    supportsToolUse: caps.toolUse !== false,
    supportsVision: caps.vision !== false,
    ...(isOpenAiReasoning ? { outputLimitField: 'max_completion_tokens' as const } : {}),
    ...effortFields,
  };
}

export function buildCustomProviderModelsMap(
  providerId: ManagedProviderId,
  activeModel: string,
  protocol?: ManagedRelayProtocol,
  extraModels?: readonly string[],
): Record<string, FxCustomProviderModel> {
  const preset = getManagedProviderPreset(providerId);
  const ids = new Set<string>();
  const trimmedActive = activeModel.trim();
  if (trimmedActive) ids.add(trimmedActive);
  for (const suggested of preset.suggestedModels) {
    if (suggested.trim()) ids.add(suggested.trim());
  }
  if (Array.isArray(extraModels)) {
    for (const extra of extraModels) {
      const clean = typeof extra === 'string' ? extra.trim() : '';
      if (clean && ids.size < 200) {
        ids.add(clean);
      }
    }
  }
  const models: Record<string, FxCustomProviderModel> = {};
  for (const id of ids) {
    models[id] = inferCustomModelMetadata(providerId, id, protocol);
  }
  return models;
}

function extractReadableErrorDetail(bodyText: string): string {
  const trimmed = bodyText.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.error && typeof parsed.error === 'object') {
      const errObj = parsed.error as Record<string, unknown>;
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim().slice(0, 200);
      }
    }
    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim().slice(0, 200);
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim().slice(0, 200);
    }
  } catch {
    // Plain text response
  }
  return trimmed.slice(0, 180);
}

function mapHttpProbeError(status: number, bodyText: string): string {
  const detail = extractReadableErrorDetail(bodyText);
  if (status === 401 || status === 403) {
    return detail
      ? `Invalid API key or unauthorized access (HTTP ${status}): ${detail}`
      : 'Invalid API key or unauthorized access (HTTP 401/403).';
  }
  if (status === 402) {
    return detail
      ? `Insufficient account balance or quota (HTTP 402): ${detail}`
      : 'Insufficient account balance or quota (HTTP 402).';
  }
  if (status === 429) {
    return 'Rate limited by provider (HTTP 429). Please try again shortly.';
  }
  return detail
    ? `Provider returned HTTP ${status}: ${detail}`
    : `Provider returned HTTP ${status}.`;
}

function isNonChatModelId(cleanId: string): boolean {
  const low = cleanId.toLowerCase();
  if (
    /^(?:text-embedding|embedding|imagen|veo|aqa|tts-|whisper|dall-e|moderation|omni-moderation|babbage|davinci|antigravity-|deep-research-|learnlm-|lyria|genie)/.test(
      low,
    )
  ) {
    return true;
  }
  if (
    /(?:^|[-/:])(?:embedding|embeddings|rerank|reranker|tts|transcribe|realtime-audio|image|imagen|computer-use|robotics|nano-banana|lyria|genie|veo|aqa|bison|gecko|live|native-audio)(?:$|[-/:])/.test(
      low,
    )
  ) {
    return true;
  }
  return false;
}

function scoreChatModelPriority(modelId: string, suggestedOrder?: readonly string[]): number {
  const low = modelId.trim().toLowerCase();
  if (suggestedOrder) {
    const idx = suggestedOrder.findIndex((s) => s.toLowerCase() === low);
    if (idx >= 0) {
      return idx;
    }
  }
  if (low === 'auto' || low === 'hi0-auto' || low === 'gemini-auto') return 0;
  if (/^gemini-helium\b/.test(low)) return 10;
  if (/^gemini-4-neon\b/.test(low)) return 11;
  if (/^gemini-4-carbon\b/.test(low)) return 12;
  if (/^gemini-4-/.test(low)) return 15;
  if (/^gemini-3\.[86]/.test(low)) return 20;
  if (/^gemini-3\./.test(low)) return 25;
  if (/claude-(?:sonnet|opus|haiku)-5/.test(low)) return 12;
  if (/claude-(?:sonnet|opus|haiku)-4/.test(low)) return 22;
  if (/(?:^|\/)gpt-6/.test(low)) return 12;
  if (/(?:^|\/)gpt-5/.test(low)) return 22;
  if (/deepseek-v4|qwen4|glm-5|kimi-k3|grok-4/.test(low)) return 20;
  // Deprioritize legacy / deprecated generations so they never jump above modern models
  if (/gemini-(?:2\.5|2\.0|1\.5|1\.0)|claude-[123]\b|gpt-(?:3\.5|4-0|4-turbo)/.test(low)) {
    return 500;
  }
  return 100;
}

/**
 * Extracts normalized `ManagedModelInfo[]` from upstream `/models` or `/api/tags` responses
 * across OpenAI-compatible, Anthropic, OpenRouter, AI Gateway, Google Gemini, and Ollama payloads.
 */
export function extractModelInfosFromPayload(
  payload: unknown,
  providerId: ManagedProviderId,
  protocol?: ManagedRelayProtocol,
  source: ManagedModelSource = 'live',
): ManagedModelInfo[] {
  if (!payload || typeof payload !== 'object') return [];

  // AI Gateway `coding-agent/v1/models` format (`context_window`, `tags`, `modalities`)
  if (providerId === 'gateway') {
    const fxInfos = parseFxCodingAgentCatalog(payload);
    if (fxInfos.length > 0) {
      return fxInfos
        .map((m) => ({ ...m, source }))
        .sort((a, b) => a.id.localeCompare(b.id));
    }
  }

  const rec = payload as {
    data?: Array<Record<string, unknown>>;
    models?: Array<Record<string, unknown>>;
  };

  const byId = new Map<string, ManagedModelInfo>();

  if (Array.isArray(rec.data)) {
    for (const item of rec.data) {
      if (!item || typeof item !== 'object') continue;
      if (
        typeof item.type === 'string' &&
        !['language', 'router', 'chat', 'llm', 'model'].includes(item.type.toLowerCase())
      ) {
        continue;
      }
      const rawId = typeof item.id === 'string' ? item.id.trim() : '';
      if (!rawId || isNonChatModelId(rawId)) continue;

      // OpenRouter & standard OpenAI/Anthropic metadata fields
      const contextWindow =
        typeof item.context_length === 'number' && item.context_length > 0
          ? Math.floor(item.context_length)
          : typeof item.context_window === 'number' && item.context_window > 0
            ? Math.floor(item.context_window)
            : undefined;

      const topProvider =
        item.top_provider && typeof item.top_provider === 'object'
          ? (item.top_provider as Record<string, unknown>)
          : undefined;
      const maxOutputTokens =
        typeof topProvider?.max_completion_tokens === 'number' &&
        topProvider.max_completion_tokens > 0
          ? Math.floor(topProvider.max_completion_tokens)
          : typeof item.max_tokens === 'number' && item.max_tokens > 0
            ? Math.floor(item.max_tokens)
            : typeof item.max_output_tokens === 'number' && item.max_output_tokens > 0
              ? Math.floor(item.max_output_tokens)
              : undefined;

      const arch =
        item.architecture && typeof item.architecture === 'object'
          ? (item.architecture as Record<string, unknown>)
          : undefined;
      const inputMods = Array.isArray(arch?.input_modalities)
        ? arch.input_modalities
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.toLowerCase())
        : [];
      const modalityStr = typeof arch?.modality === 'string' ? arch.modality.toLowerCase() : '';
      const vision =
        inputMods.length > 0
          ? inputMods.includes('image')
          : modalityStr
            ? modalityStr.includes('image')
            : undefined;

      const supportedParams = Array.isArray(item.supported_parameters)
        ? item.supported_parameters
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.toLowerCase())
        : [];
      const reasoning =
        supportedParams.length > 0
          ? supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning')
          : undefined;

      const displayName =
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name.trim()
          : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : undefined;

      byId.set(
        rawId,
        enrichModelInfo(
          {
            id: rawId,
            ...(displayName ? { name: displayName } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            ...(reasoning !== undefined ? { reasoning } : {}),
            ...(vision !== undefined ? { vision } : {}),
            source,
          },
          providerId,
          protocol,
          source,
        ),
      );
    }
  } else if (Array.isArray(rec.models)) {
    for (const item of rec.models) {
      if (!item || typeof item !== 'object') continue;
      const methods = Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods.filter((m): m is string => typeof m === 'string')
        : [];
      if (methods.length > 0 && !methods.includes('generateContent')) {
        continue;
      }

      // Gemini uses `name: "models/gemini-4-carbon"`; Ollama `/api/tags` uses `name: "qwen4:35b-a3b"`
      const rawId =
        typeof item.id === 'string' && item.id.trim()
          ? item.id.trim()
          : typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : typeof item.model === 'string' && item.model.trim()
              ? item.model.trim()
              : '';
      if (!rawId) continue;
      const cleanId = rawId.replace(/^models\//, '');
      if (!cleanId || isNonChatModelId(cleanId)) continue;

      const contextWindow =
        typeof item.inputTokenLimit === 'number' && item.inputTokenLimit > 0
          ? Math.floor(item.inputTokenLimit)
          : undefined;
      const maxOutputTokens =
        typeof item.outputTokenLimit === 'number' && item.outputTokenLimit > 0
          ? Math.floor(item.outputTokenLimit)
          : undefined;
      const displayName =
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : undefined;
      const thinking = typeof item.thinking === 'boolean' ? item.thinking : undefined;

      byId.set(
        cleanId,
        enrichModelInfo(
          {
            id: cleanId,
            ...(displayName ? { name: displayName } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            ...(maxOutputTokens ? { maxOutputTokens } : {}),
            ...(thinking !== undefined ? { reasoning: thinking } : {}),
            source,
          },
          providerId,
          protocol,
          source,
        ),
      );
    }
  }

  const preset = PRESET_MAP.get(providerId);
  const suggested = preset?.suggestedModels;
  return [...byId.values()].sort((a, b) => {
    const pa = scoreChatModelPriority(a.id, suggested);
    const pb = scoreChatModelPriority(b.id, suggested);
    if (pa !== pb) return pa - pb;
    return a.id.localeCompare(b.id);
  });
}

function buildPresetFallbackInfos(
  preset: ManagedProviderPreset,
  protocol?: ManagedRelayProtocol,
): ManagedModelInfo[] {
  return preset.suggestedModels.map((id) =>
    inferModelCapabilities(id, preset.id, protocol ?? preset.protocol, 'preset'),
  );
}

export interface FetchProviderModelsOptions {
  providerId: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
}

export interface FetchProviderModelsResult {
  ok: boolean;
  providerId: ManagedProviderId;
  models: string[];
  modelInfos: ManagedModelInfo[];
  latencyMs: number;
  source: ManagedModelSource;
  error?: string;
}

/**
 * Fetches live model list from the provider's upstream `/models` catalog
 * (`coding-agent/v1/models` for AI Gateway, `/v1beta/models` for Gemini, `/v1/models` for Anthropic/OpenAI/OpenRouter,
 * `/v1/models` + `/api/tags` fallback for Ollama) and enriches every entry with December 2026 metadata.
 */
export async function fetchProviderModels(
  options: FetchProviderModelsOptions,
): Promise<FetchProviderModelsResult> {
  const startedAt = Date.now();
  const preset = getManagedProviderPreset(options.providerId);
  const protocol = normalizeRelayProtocol(options.protocol ?? preset.protocol, options.providerId);
  const fallbackInfos = buildPresetFallbackInfos(preset, protocol);
  const fallbackIds = fallbackInfos.map((m) => m.id);
  const fetchFn: FxFetch = options.fetchImpl
    ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const timeoutMs = Math.max(500, options.timeoutMs ?? 8_000);
  const apiKey = (options.apiKey ?? '').trim();

  // 1. OAuth subscription providers (`codex` / `grok`): return verified Dec 2026 plan models immediately
  if (options.providerId === 'codex' || options.providerId === 'grok') {
    return {
      ok: true,
      providerId: options.providerId,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      source: 'preset',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    // 2. Vercel AI Gateway (`coding-agent/v1/models` works with OR without API key!)
    if (options.providerId === 'gateway') {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      };
      const res = await fetchFn(FX_CODING_AGENT_MODELS_URL, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (res.ok) {
        const payload = await res.json().catch(() => ({}));
        const infos = extractModelInfosFromPayload(payload, 'gateway', protocol, 'live');
        if (infos.length > 0) {
          return {
            ok: true,
            providerId: 'gateway',
            models: infos.map((m) => m.id),
            modelInfos: infos,
            latencyMs: Math.max(1, Date.now() - startedAt),
            source: 'live',
          };
        }
      }
      if (apiKey) {
        try {
          const ids = await listModels({
            apiKey,
            ...(options.fetchImpl ? { fetch: fetchFn } : {}),
          });
          if (ids.length > 0) {
            const infos = ids.map((id) =>
              inferModelCapabilities(id, 'gateway', protocol, 'live'),
            );
            return {
              ok: true,
              providerId: 'gateway',
              models: ids,
              modelInfos: infos,
              latencyMs: Math.max(1, Date.now() - startedAt),
              source: 'live',
            };
          }
        } catch {
          // Handled via HTTP status below
        }
      }
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        providerId: 'gateway',
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        source: 'preset',
        error: mapHttpProbeError(res.status, errText),
      };
    }

    const rawBaseUrl = (options.baseUrl ?? '').trim() || preset.defaultBaseUrl;
    const validated = validateProviderBaseUrl(rawBaseUrl);
    if (!validated.ok) {
      return {
        ok: false,
        providerId: options.providerId,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        source: 'preset',
        error: validated.error,
      };
    }

    // OpenRouter `/models` works without an API key; other remote APIs require a key
    const allowsKeylessCatalog =
      options.providerId === 'openrouter' ||
      preset.authKind === 'optional_key' ||
      isLoopbackUrl(validated.url);
    if (!allowsKeylessCatalog && !apiKey) {
      return {
        ok: false,
        providerId: options.providerId,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        source: 'preset',
        error: 'API key is required to fetch live models.',
      };
    }

    // 3. Google Gemini native (`/v1beta/models` with `x-goog-api-key`)
    if (
      options.providerId === 'gemini' &&
      !validated.url.toLowerCase().endsWith('/openai')
    ) {
      const geminiBase = validated.url.endsWith('/v1beta')
        ? validated.url
        : `${validated.url}/v1beta`;
      const res = await fetchFn(`${geminiBase}/models`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
        },
        signal: controller.signal,
        redirect: 'manual',
      });
      if (res.ok) {
        const payload = await res.json().catch(() => ({}));
        const infos = extractModelInfosFromPayload(payload, 'gemini', protocol, 'live');
        const finalInfos = infos.length > 0 ? infos : fallbackInfos;
        return {
          ok: true,
          providerId: 'gemini',
          models: finalInfos.map((m) => m.id),
          modelInfos: finalInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          source: infos.length > 0 ? 'live' : 'preset',
        };
      }
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        providerId: 'gemini',
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        source: 'preset',
        error: mapHttpProbeError(res.status, errText),
      };
    }

    // 4. Anthropic or Anthropic-protocol custom relay (`GET {baseUrl}/models`)
    if (options.providerId === 'anthropic' || protocol === 'anthropic-messages') {
      const isOfficial = new URL(validated.url).hostname.toLowerCase() === 'api.anthropic.com';
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(apiKey && !isOfficial ? { Authorization: `Bearer ${apiKey}` } : {}),
      };
      const res = await fetchFn(`${validated.url}/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });
      if (res.ok) {
        const payload = await res.json().catch(() => ({}));
        const infos = extractModelInfosFromPayload(
          payload,
          options.providerId,
          protocol,
          'live',
        );
        const finalInfos = infos.length > 0 ? infos : fallbackInfos;
        return {
          ok: true,
          providerId: options.providerId,
          models: finalInfos.map((m) => m.id),
          modelInfos: finalInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          source: infos.length > 0 ? 'live' : 'preset',
        };
      }
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        providerId: options.providerId,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        source: 'preset',
        error: mapHttpProbeError(res.status, errText),
      };
    }

    // 5. OpenAI-compatible (`/models` + Ollama `/api/tags` fallback)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const res = await fetchFn(`${validated.url}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    });
    if (res.ok) {
      const payload = await res.json().catch(() => ({}));
      const infos = extractModelInfosFromPayload(payload, options.providerId, protocol, 'live');
      if (infos.length > 0 || options.providerId !== 'ollama') {
        const finalInfos = infos.length > 0 ? infos : fallbackInfos;
        return {
          ok: true,
          providerId: options.providerId,
          models: finalInfos.map((m) => m.id),
          modelInfos: finalInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          source: infos.length > 0 ? 'live' : 'preset',
        };
      }
    }

    // Ollama fallback: `GET http://127.0.0.1:11434/api/tags`
    if (options.providerId === 'ollama') {
      const parsedOrigin = new URL(validated.url).origin;
      const tagsRes = await fetchFn(`${parsedOrigin}/api/tags`, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'manual',
      }).catch(() => null);
      if (tagsRes && tagsRes.ok) {
        const tagsPayload = await tagsRes.json().catch(() => ({}));
        const infos = extractModelInfosFromPayload(tagsPayload, 'ollama', protocol, 'live');
        const finalInfos = infos.length > 0 ? infos : fallbackInfos;
        return {
          ok: true,
          providerId: 'ollama',
          models: finalInfos.map((m) => m.id),
          modelInfos: finalInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          source: infos.length > 0 ? 'live' : 'preset',
        };
      }
    }

    const errText = await res.text().catch(() => '');
    return {
      ok: false,
      providerId: options.providerId,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      source: 'preset',
      error: mapHttpProbeError(res.status, errText),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      providerId: options.providerId,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      source: 'preset',
      error: isAbort
        ? 'Model discovery timed out. Check your network or proxy configuration.'
        : 'Unable to reach endpoint. Verify network connectivity or that your local server is running.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeProviderConnectionOptions {
  providerId: ManagedProviderId;
  protocol?: ManagedRelayProtocol;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  /** Execute Stage 2 real 1-token inference handshake against `model` (default `true`). */
  verifyInference?: boolean;
  oauthCredentials?: ManagedOAuthCredentials | null;
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
}

export interface ProbeProviderConnectionResult {
  ok: boolean;
  providerId: ManagedProviderId;
  verifiedModel: string;
  models: string[];
  modelInfos: ManagedModelInfo[];
  latencyMs: number;
  stage: ManagedProviderTestStage;
  error?: string;
  refreshedCredentials?: ManagedOAuthCredentials;
}

function ensureTargetModelInList(
  targetModel: string,
  infos: ManagedModelInfo[],
  providerId: ManagedProviderId,
  protocol?: ManagedRelayProtocol,
): { models: string[]; modelInfos: ManagedModelInfo[] } {
  const clean = targetModel.trim();
  const list = [...infos];
  if (clean && !list.some((m) => m.id === clean)) {
    list.unshift(inferModelCapabilities(clean, providerId, protocol, 'live'));
  }
  return {
    models: list.map((m) => m.id),
    modelInfos: list,
  };
}

/**
 * True 2-Stage End-to-End API & Model Inference Test:
 * - Stage 1: Fetch live model list (`GET /models`)
 * - Stage 2: Execute a real 1-token inference handshake against the selected `model` (`verifyInference !== false`)
 */
export async function probeProviderConnection(
  options: ProbeProviderConnectionOptions,
): Promise<ProbeProviderConnectionResult> {
  const startedAt = Date.now();
  const preset = getManagedProviderPreset(options.providerId);
  const protocol = normalizeRelayProtocol(options.protocol ?? preset.protocol, options.providerId);
  const fallbackInfos = buildPresetFallbackInfos(preset, protocol);
  const fallbackIds = fallbackInfos.map((m) => m.id);
  const requestedModel = (options.model ?? '').trim();
  const verifyInference = options.verifyInference !== false;

  const fetchFn: FxFetch = options.fetchImpl
    ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const timeoutMs = Math.max(500, options.timeoutMs ?? 12_000);

  // 1. OAuth subscription providers (`codex` & `grok`)
  if (options.providerId === 'codex' || options.providerId === 'grok') {
    const targetModel = requestedModel || preset.defaultModel;
    const oauth = options.oauthCredentials;
    if (!oauth?.accessToken) {
      return {
        ok: false,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'oauth',
        error: 'Not signed in. Complete OAuth sign-in first.',
      };
    }
    try {
      const shouldRefresh =
        Boolean(oauth.refreshToken) &&
        typeof oauth.expiresAt === 'number' &&
        oauth.expiresAt - Date.now() <= 5 * 60_000;
      const refreshed = shouldRefresh
        ? options.providerId === 'codex'
          ? await refreshChatgptCredentials(oauth, options.fetchImpl ? { fetch: fetchFn } : {})
          : await refreshGrokCredentials(oauth, options.fetchImpl ? { fetch: fetchFn } : {})
        : undefined;
      return {
        ok: true,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'oauth',
        ...(refreshed ? { refreshedCredentials: refreshed } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'oauth',
        error:
          err instanceof Error
            ? err.message
            : 'OAuth credential refresh failed. Please sign in again.',
      };
    }
  }

  // 2. Vercel AI Gateway (Stage 1: catalog + Stage 2: POST /v1/chat/completions 1-token test)
  if (options.providerId === 'gateway') {
    const apiKey = (options.apiKey ?? '').trim();
    const targetModel = requestedModel || preset.defaultModel;
    if (!apiKey) {
      return {
        ok: false,
        providerId: 'gateway',
        verifiedModel: targetModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'models',
        error: 'AI Gateway API key is required.',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let discoveredInfos: ManagedModelInfo[] = fallbackInfos;
      const catRes = await fetchFn(FX_CODING_AGENT_MODELS_URL, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
        redirect: 'manual',
      });
      if (catRes.ok) {
        const payload = await catRes.json().catch(() => ({}));
        const parsed = extractModelInfosFromPayload(payload, 'gateway', protocol, 'live');
        if (parsed.length > 0) {
          discoveredInfos = parsed;
        }
      } else if (catRes.status === 401 || catRes.status === 403 || catRes.status === 429) {
        const errText = await catRes.text().catch(() => '');
        return {
          ok: false,
          providerId: 'gateway',
          verifiedModel: targetModel,
          models: fallbackIds,
          modelInfos: fallbackInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
          error: mapHttpProbeError(catRes.status, errText),
        };
      }

      if (!verifyInference) {
        return {
          ok: true,
          providerId: 'gateway',
          verifiedModel: targetModel,
          models: discoveredInfos.map((m) => m.id),
          modelInfos: discoveredInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
        };
      }

      const rawGatewayBase = ((options.baseUrl ?? '').trim() || preset.defaultBaseUrl).replace(
        /\/+$/,
        '',
      );
      const gatewayUrlCheck = validateProviderBaseUrl(rawGatewayBase);
      if (!gatewayUrlCheck.ok) {
        return {
          ok: false,
          providerId: 'gateway',
          verifiedModel: targetModel,
          models: discoveredInfos.map((m) => m.id),
          modelInfos: discoveredInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'inference',
          error: gatewayUrlCheck.error,
        };
      }
      const gatewayBase = gatewayUrlCheck.url;
      const infStart = Date.now();
      const infRes = await fetchFn(`${gatewayBase}/chat/completions`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 1,
          stream: false,
        }),
        signal: controller.signal,
        redirect: 'manual',
      });

      if (infRes.ok) {
        const merged = ensureTargetModelInList(targetModel, discoveredInfos, 'gateway', protocol);
        return {
          ok: true,
          providerId: 'gateway',
          verifiedModel: targetModel,
          models: merged.models,
          modelInfos: merged.modelInfos,
          latencyMs: Math.max(1, Date.now() - infStart),
          stage: 'inference',
        };
      }
      const errText = await infRes.text().catch(() => '');
      return {
        ok: false,
        providerId: 'gateway',
        verifiedModel: targetModel,
        models: discoveredInfos.map((m) => m.id),
        modelInfos: discoveredInfos,
        latencyMs: Math.max(1, Date.now() - infStart),
        stage: 'inference',
        error: mapHttpProbeError(infRes.status, errText),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        providerId: 'gateway',
        verifiedModel: targetModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: verifyInference ? 'inference' : 'models',
        error: /401|403|unauthorized/i.test(msg)
          ? 'Invalid AI Gateway API key or unauthorized access.'
          : msg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // 3. Validate Base URL & API key requirements
  const rawBaseUrl = (options.baseUrl ?? '').trim() || preset.defaultBaseUrl;
  const validated = validateProviderBaseUrl(rawBaseUrl);
  if (!validated.ok) {
    return {
      ok: false,
      providerId: options.providerId,
      verifiedModel: requestedModel || preset.defaultModel,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      stage: 'models',
      error: validated.error,
    };
  }

  const apiKey = (options.apiKey ?? '').trim();
  if (preset.authKind !== 'optional_key' && !apiKey && !isLoopbackUrl(validated.url)) {
    return {
      ok: false,
      providerId: options.providerId,
      verifiedModel: requestedModel || preset.defaultModel,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      stage: 'models',
      error: 'API key is required.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    // 4. Native Google Gemini (Stage 1: `/v1beta/models`, Stage 2: `:generateContent`)
    if (
      options.providerId === 'gemini' &&
      !validated.url.toLowerCase().endsWith('/openai')
    ) {
      const geminiBase = validated.url.endsWith('/v1beta')
        ? validated.url
        : `${validated.url}/v1beta`;
      const geminiHeaders: Record<string, string> = {
        Accept: 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      };

      let discoveredInfos: ManagedModelInfo[] = fallbackInfos;
      const modelsRes = await fetchFn(`${geminiBase}/models`, {
        method: 'GET',
        headers: geminiHeaders,
        signal: controller.signal,
        redirect: 'manual',
      });

      if (modelsRes.ok) {
        const payload = await modelsRes.json().catch(() => ({}));
        const parsed = extractModelInfosFromPayload(payload, 'gemini', protocol, 'live');
        if (parsed.length > 0) {
          discoveredInfos = parsed;
        }
      } else if (modelsRes.status !== 404 && modelsRes.status !== 405 && modelsRes.status !== 501) {
        const errText = await modelsRes.text().catch(() => '');
        return {
          ok: false,
          providerId: 'gemini',
          verifiedModel: (requestedModel || preset.defaultModel).replace(/^models\//, ''),
          models: fallbackIds,
          modelInfos: fallbackInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
          error: mapHttpProbeError(modelsRes.status, errText),
        };
      }

      const cleanModel = (
        requestedModel ||
        discoveredInfos[0]?.id ||
        preset.defaultModel
      ).replace(/^models\//, '');
      const isAutoAlias = isGoogleAutoModelAlias(cleanModel);
      const mergedDiscovered = isAutoAlias
        ? ensureTargetModelInList(cleanModel, discoveredInfos, 'gemini', protocol).modelInfos
        : discoveredInfos;

      if (!verifyInference) {
        return {
          ok: true,
          providerId: 'gemini',
          verifiedModel: cleanModel,
          models: mergedDiscovered.map((m) => m.id),
          modelInfos: mergedDiscovered,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
        };
      }

      const probeModelId = isAutoAlias
        ? discoveredInfos.find((m) => !isGoogleAutoModelAlias(m.id) && m.id === 'gemini-helium')
            ?.id ||
          discoveredInfos.find((m) => !isGoogleAutoModelAlias(m.id))?.id ||
          'gemini-helium'
        : cleanModel;

      const infStart = Date.now();
      const genRes = await fetchFn(
        `${geminiBase}/models/${encodeURIComponent(probeModelId)}:generateContent`,
        {
          method: 'POST',
          headers: {
            ...geminiHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
            generationConfig: { maxOutputTokens: 1 },
          }),
          signal: controller.signal,
          redirect: 'manual',
        },
      );

      if (genRes.ok) {
        const merged = ensureTargetModelInList(cleanModel, discoveredInfos, 'gemini', protocol);
        return {
          ok: true,
          providerId: 'gemini',
          verifiedModel: cleanModel,
          models: merged.models,
          modelInfos: merged.modelInfos,
          latencyMs: Math.max(1, Date.now() - infStart),
          stage: 'inference',
        };
      }

      const genErrText = await genRes.text().catch(() => '');
      return {
        ok: false,
        providerId: 'gemini',
        verifiedModel: cleanModel,
        models: discoveredInfos.map((m) => m.id),
        modelInfos: discoveredInfos,
        latencyMs: Math.max(1, Date.now() - infStart),
        stage: 'inference',
        error: mapHttpProbeError(genRes.status, genErrText),
      };
    }

    // 5. Native Anthropic & Anthropic-protocol custom relays (Stage 1: `/models`, Stage 2: `/messages`)
    if (options.providerId === 'anthropic' || protocol === 'anthropic-messages') {
      const isOfficial = new URL(validated.url).hostname.toLowerCase() === 'api.anthropic.com';
      const anthropicHeaders: Record<string, string> = {
        Accept: 'application/json',
        'anthropic-version': ANTHROPIC_API_VERSION,
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(apiKey && !isOfficial ? { Authorization: `Bearer ${apiKey}` } : {}),
      };

      let discoveredInfos: ManagedModelInfo[] = fallbackInfos;
      let stage1Succeeded = false;

      const modelsRes = await fetchFn(`${validated.url}/models`, {
        method: 'GET',
        headers: anthropicHeaders,
        signal: controller.signal,
        redirect: 'manual',
      });

      if (modelsRes.ok) {
        stage1Succeeded = true;
        const payload = await modelsRes.json().catch(() => ({}));
        const parsed = extractModelInfosFromPayload(
          payload,
          options.providerId,
          protocol,
          'live',
        );
        if (parsed.length > 0) {
          discoveredInfos = parsed;
        }
      } else if (modelsRes.status !== 404 && modelsRes.status !== 405 && modelsRes.status !== 501) {
        const modelsErrText = await modelsRes.text().catch(() => '');
        return {
          ok: false,
          providerId: options.providerId,
          verifiedModel: requestedModel || preset.defaultModel,
          models: fallbackIds,
          modelInfos: fallbackInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
          error: mapHttpProbeError(modelsRes.status, modelsErrText),
        };
      }

      const targetModel =
        requestedModel || discoveredInfos[0]?.id || preset.defaultModel || 'claude-sonnet-5-5';

      if (!verifyInference && stage1Succeeded) {
        return {
          ok: true,
          providerId: options.providerId,
          verifiedModel: targetModel,
          models: discoveredInfos.map((m) => m.id),
          modelInfos: discoveredInfos,
          latencyMs: Math.max(1, Date.now() - startedAt),
          stage: 'models',
        };
      }

      const infStart = Date.now();
      const msgRes = await fetchFn(`${validated.url}/messages`, {
        method: 'POST',
        headers: {
          ...anthropicHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: targetModel,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'hi' }],
          stream: false,
        }),
        signal: controller.signal,
        redirect: 'manual',
      });

      if (msgRes.ok) {
        const merged = ensureTargetModelInList(
          targetModel,
          discoveredInfos,
          options.providerId,
          protocol,
        );
        return {
          ok: true,
          providerId: options.providerId,
          verifiedModel: targetModel,
          models: merged.models,
          modelInfos: merged.modelInfos,
          latencyMs: Math.max(1, Date.now() - infStart),
          stage: 'inference',
        };
      }

      const msgErrText = await msgRes.text().catch(() => '');
      return {
        ok: false,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: discoveredInfos.map((m) => m.id),
        modelInfos: discoveredInfos,
        latencyMs: Math.max(1, Date.now() - infStart),
        stage: 'inference',
        error: mapHttpProbeError(msgRes.status, msgErrText),
      };
    }

    // 6. OpenAI-compatible (Stage 1: `/models` + Ollama `/api/tags`, Stage 2: `/chat/completions` 1-token test)
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };

    let discoveredInfos: ManagedModelInfo[] = fallbackInfos;
    let stage1Succeeded = false;

    const modelsRes = await fetchFn(`${validated.url}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual',
    });

    if (modelsRes.ok) {
      stage1Succeeded = true;
      const payload = await modelsRes.json().catch(() => ({}));
      const parsed = extractModelInfosFromPayload(
        payload,
        options.providerId,
        protocol,
        'live',
      );
      if (parsed.length > 0) {
        discoveredInfos = parsed;
      }
    } else if (modelsRes.status === 404 || modelsRes.status === 405 || modelsRes.status === 501) {
      if (options.providerId === 'ollama') {
        const parsedOrigin = new URL(validated.url).origin;
        const tagsRes = await fetchFn(`${parsedOrigin}/api/tags`, {
          method: 'GET',
          headers,
          signal: controller.signal,
          redirect: 'manual',
        }).catch(() => null);
        if (tagsRes && tagsRes.ok) {
          stage1Succeeded = true;
          const tagsPayload = await tagsRes.json().catch(() => ({}));
          const parsed = extractModelInfosFromPayload(tagsPayload, 'ollama', protocol, 'live');
          if (parsed.length > 0) {
            discoveredInfos = parsed;
          }
        }
      }
    } else {
      const modelsErrText = await modelsRes.text().catch(() => '');
      return {
        ok: false,
        providerId: options.providerId,
        verifiedModel: requestedModel || preset.defaultModel,
        models: fallbackIds,
        modelInfos: fallbackInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'models',
        error: mapHttpProbeError(modelsRes.status, modelsErrText),
      };
    }

    const useDiscoveredForPlaceholder =
      options.providerId === 'lmstudio' &&
      (!requestedModel || requestedModel === 'local-model') &&
      discoveredInfos.length > 0 &&
      !discoveredInfos.some((m) => m.id === 'local-model');

    const targetModel = useDiscoveredForPlaceholder
      ? discoveredInfos[0]!.id
      : requestedModel || discoveredInfos[0]?.id || preset.defaultModel || 'gpt-6.3-astra';

    if (!verifyInference && stage1Succeeded) {
      return {
        ok: true,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: discoveredInfos.map((m) => m.id),
        modelInfos: discoveredInfos,
        latencyMs: Math.max(1, Date.now() - startedAt),
        stage: 'models',
      };
    }

    let infStart = Date.now();
    let chatRes = await fetchFn(`${validated.url}/chat/completions`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
      redirect: 'manual',
    });

    // Reasoning models (GPT-5.4+, GPT-6.x, o-series) often reject `max_tokens` and require `max_completion_tokens >= 16`
    if (chatRes.status === 400 || chatRes.status === 422) {
      const firstErrText = await chatRes.text().catch(() => '');
      if (
        /max_tokens|max_completion_tokens|minimum|token/i.test(firstErrText) ||
        /(?:^|\/)(?:gpt-[5-9]|o[134])(?:$|[-.:])/.test(targetModel.toLowerCase())
      ) {
        infStart = Date.now();
        chatRes = await fetchFn(`${validated.url}/chat/completions`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: targetModel,
            messages: [{ role: 'user', content: 'hi' }],
            max_completion_tokens: 16,
            stream: false,
          }),
          signal: controller.signal,
          redirect: 'manual',
        });
      } else {
        return {
          ok: false,
          providerId: options.providerId,
          verifiedModel: targetModel,
          models: discoveredInfos.map((m) => m.id),
          modelInfos: discoveredInfos,
          latencyMs: Math.max(1, Date.now() - infStart),
          stage: 'inference',
          error: mapHttpProbeError(chatRes.status, firstErrText),
        };
      }
    }

    if (chatRes.ok) {
      const merged = ensureTargetModelInList(
        targetModel,
        discoveredInfos,
        options.providerId,
        protocol,
      );
      return {
        ok: true,
        providerId: options.providerId,
        verifiedModel: targetModel,
        models: merged.models,
        modelInfos: merged.modelInfos,
        latencyMs: Math.max(1, Date.now() - infStart),
        stage: 'inference',
      };
    }

    const chatErrText = await chatRes.text().catch(() => '');
    return {
      ok: false,
      providerId: options.providerId,
      verifiedModel: targetModel,
      models: discoveredInfos.map((m) => m.id),
      modelInfos: discoveredInfos,
      latencyMs: Math.max(1, Date.now() - infStart),
      stage: 'inference',
      error: mapHttpProbeError(chatRes.status, chatErrText),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      providerId: options.providerId,
      verifiedModel: requestedModel || preset.defaultModel,
      models: fallbackIds,
      modelInfos: fallbackInfos,
      latencyMs: Math.max(1, Date.now() - startedAt),
      stage: verifyInference ? 'inference' : 'models',
      error: isAbort
        ? 'Connection timed out. Check your network or proxy configuration.'
        : 'Unable to reach endpoint. Verify network connectivity or that your local server is running.',
    };
  } finally {
    clearTimeout(timer);
  }
}
