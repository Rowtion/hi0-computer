import type {
  ManagedCustomProfileId,
  ManagedModelInfo,
  ManagedModelSource,
  ManagedProviderCategory,
  ManagedProviderId,
  ManagedProviderPreset,
  ManagedRelayProtocol,
} from './managed-agent.js';

/**
 * Verified December 2026 Frontier Model Catalog aligned with
 * `https://ai-gateway.vercel.sh/coding-agent/v1/models` (`fx`) and `https://models.dev/api.json`.
 */
export const BUILTIN_DEC_2026_CATALOG_MODELS: readonly ManagedModelInfo[] = [
  // Anthropic (Claude 5.5, Fable 5.2, Claude 5, Claude 4.6/4.8)
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-opus-4-8',
    name: 'Claude Opus 4.8',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'anthropic',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // OpenAI & ChatGPT Plan (GPT-6.x & GPT-5.4+)
  {
    id: 'gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gpt-5.6-sol',
    name: 'GPT-5.6 Sol',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gpt-5.4',
    name: 'GPT-5.4',
    provider: 'openai',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // Google Gemini (Gemini 4, Helium, Gemini 3.5/3.8 Flash)
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_535,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash Lite',
    provider: 'google',
    contextWindow: 1_000_000,
    maxOutputTokens: 65_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // xAI Grok Plan
  {
    id: 'grok-4.7',
    name: 'Grok 4.7',
    provider: 'grok',
    contextWindow: 500_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'grok-4.6',
    name: 'Grok 4.6',
    provider: 'grok',
    contextWindow: 500_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'grok-4.5',
    name: 'Grok 4.5',
    provider: 'grok',
    contextWindow: 500_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'grok-4.3',
    name: 'Grok 4.3',
    provider: 'grok',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // DeepSeek (V4 & V3 endpoints)
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    provider: 'deepseek',
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-v4-flash',
    name: 'DeepSeek V4 Flash',
    provider: 'deepseek',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-v4-flash-vision-exp',
    name: 'DeepSeek V4 Flash Vision',
    provider: 'deepseek',
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-v4.1-flash-1214',
    name: 'DeepSeek V4.1 Flash 1214',
    provider: 'deepseek',
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 32_768,
    reasoning: false,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-reasoner',
    name: 'DeepSeek Reasoner',
    provider: 'deepseek',
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    reasoning: true,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },

  // Z.AI / GLM
  {
    id: 'glm-5.4',
    name: 'GLM-5.4',
    provider: 'zai',
    contextWindow: 1_048_576,
    maxOutputTokens: 262_144,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'glm-5.3-flashx',
    name: 'GLM-5.3 FlashX',
    provider: 'zai',
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3 Flash',
    provider: 'zai',
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    provider: 'zai',
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoning: true,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },

  // Moonshot / Kimi
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    provider: 'moonshot',
    contextWindow: 1_000_000,
    maxOutputTokens: 262_144,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    name: 'Kimi K3.1 Pro Highspeed',
    provider: 'moonshot',
    contextWindow: 1_000_000,
    maxOutputTokens: 262_144,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'kimi-k3',
    name: 'Kimi K3',
    provider: 'moonshot',
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'kimi-k2.7-code',
    name: 'Kimi K2.7 Code',
    provider: 'moonshot',
    contextWindow: 256_000,
    maxOutputTokens: 32_768,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // Alibaba Qwen / DashScope
  {
    id: 'qwen4-max',
    name: 'Qwen4 Max',
    provider: 'qwen',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'qwen4-35b-a3b',
    name: 'Qwen4 35B A3B',
    provider: 'qwen',
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'qwen3.8-max',
    name: 'Qwen3.8 Max',
    provider: 'qwen',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen3.8 Flash',
    provider: 'qwen',
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },

  // Local Ollama Frontier Tags
  {
    id: 'qwen4:35b-a3b',
    name: 'Qwen4 35B A3B (Local)',
    provider: 'ollama',
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'glm-5.4:latest',
    name: 'GLM-5.4 (Local)',
    provider: 'ollama',
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    reasoning: true,
    vision: true,
    toolUse: true,
    source: 'catalog',
  },
  {
    id: 'deepseek-v4:latest',
    name: 'DeepSeek V4 (Local)',
    provider: 'ollama',
    contextWindow: 262_144,
    maxOutputTokens: 32_768,
    reasoning: true,
    vision: false,
    toolUse: true,
    source: 'catalog',
  },
];

/**
 * Normalizes a model identifier into a vendor-neutral canonical lookup key so
 * `anthropic/claude-sonnet-5.5`, `claude-sonnet-5-5`, and `claude-sonnet-5.5:latest`
 * all match the same underlying capability metadata.
 */
export function canonicalModelKey(rawModelId: string): string {
  let clean = rawModelId.trim().toLowerCase();
  if (!clean) return '';
  clean = clean.replace(/^models\//, '');
  const slashIdx = clean.indexOf('/');
  if (slashIdx !== -1) {
    clean = clean.slice(slashIdx + 1);
  }
  // Strip OpenRouter/Ollama tag suffixes like `:free`, `:latest`, `:thinking` for fallback matching
  clean = clean.replace(/:(?:latest|free|exacto|extended)$/i, '');
  // Normalize version separators `5.5` <-> `5-5`
  clean = clean.replace(/(\d)\.(\d)/g, '$1-$2');
  // Normalize colon tags like `qwen4:35b-a3b` -> `qwen4-35b-a3b`
  clean = clean.replace(/:/g, '-');
  return clean;
}

const BUILTIN_EXACT_INDEX = new Map<string, ManagedModelInfo>();
const BUILTIN_CANONICAL_INDEX = new Map<string, ManagedModelInfo>();

for (const entry of BUILTIN_DEC_2026_CATALOG_MODELS) {
  BUILTIN_EXACT_INDEX.set(entry.id.toLowerCase(), entry);
  const canon = canonicalModelKey(entry.id);
  if (canon && !BUILTIN_CANONICAL_INDEX.has(canon)) {
    BUILTIN_CANONICAL_INDEX.set(canon, entry);
  }
}

// Runtime synced external catalog (`fx` coding-agent + `models.dev`)
const externalExactIndex = new Map<string, ManagedModelInfo>();
const externalCanonicalIndex = new Map<string, ManagedModelInfo>();
let externalCatalogUpdatedAt = 0;

export interface ExternalCatalogCachePayload {
  updatedAt: number;
  models: ManagedModelInfo[];
}

export function hydrateExternalCatalogCache(
  payload: ExternalCatalogCachePayload | null | undefined,
): void {
  if (!payload || !Array.isArray(payload.models) || payload.models.length === 0) return;
  for (const item of payload.models) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue;
    const normalized: ManagedModelInfo = {
      ...item,
      id: item.id.trim(),
      source: 'catalog',
    };
    externalExactIndex.set(normalized.id.toLowerCase(), normalized);
    const canon = canonicalModelKey(normalized.id);
    if (canon && !externalCanonicalIndex.has(canon)) {
      externalCanonicalIndex.set(canon, normalized);
    }
  }
  if (typeof payload.updatedAt === 'number' && payload.updatedAt > externalCatalogUpdatedAt) {
    externalCatalogUpdatedAt = payload.updatedAt;
  }
}

export function getExternalCatalogSnapshot(): {
  updatedAt: number;
  hasSyncedData: boolean;
  models: ManagedModelInfo[];
} {
  return {
    updatedAt: externalCatalogUpdatedAt,
    hasSyncedData: externalExactIndex.size > 0,
    models: [...externalExactIndex.values()],
  };
}

function lookupCatalogReference(modelId: string): ManagedModelInfo | undefined {
  const low = modelId.trim().toLowerCase();
  if (!low) return undefined;
  const exactExt = externalExactIndex.get(low);
  if (exactExt) return exactExt;
  const exactBuiltin = BUILTIN_EXACT_INDEX.get(low);
  if (exactBuiltin) return exactBuiltin;

  const canon = canonicalModelKey(low);
  if (!canon) return undefined;
  return externalCanonicalIndex.get(canon) ?? BUILTIN_CANONICAL_INDEX.get(canon);
}

/**
 * Infers rich December 2026 capability metadata (`contextWindow`, `maxOutputTokens`,
 * `reasoning`, `vision`, `toolUse`) for any model ID across official APIs, relays, and local servers.
 */
export function inferModelCapabilities(
  modelId: string,
  providerId?: ManagedProviderId,
  protocol?: ManagedRelayProtocol,
  source: ManagedModelSource = 'preset',
): ManagedModelInfo {
  const trimmed = modelId.trim();
  const low = trimmed.toLowerCase();
  const hit = lookupCatalogReference(trimmed);
  if (hit) {
    return {
      ...hit,
      id: trimmed,
      source,
    };
  }

  // Heuristic inference for December 2026 model families
  // 1. Anthropic Claude (4.x / 5.x / Fable)
  if (
    low.includes('claude') ||
    providerId === 'anthropic' ||
    protocol === 'anthropic-messages'
  ) {
    const is1MClaude =
      low.includes('claude-fable') ||
      /claude-(?:[a-z]+-)?[5-9]/.test(low) ||
      /claude-(?:[a-z]+-)?4[.-](?:[6-9]|5)/.test(low);
    const isLegacyNonThinking =
      low.includes('claude') &&
      /claude-(?:instant|[12]\b|3(?:[.-][05])?-(?:opus|sonnet|haiku))/.test(low);
    return {
      id: trimmed,
      contextWindow: is1MClaude ? 1_000_000 : 200_000,
      maxOutputTokens: is1MClaude ? 128_000 : 64_000,
      reasoning: !isLegacyNonThinking,
      vision: true,
      toolUse: true,
      source,
    };
  }

  // 2. Google Gemini (Gemini 3.x / 4.x / Helium / Official Auto Router)
  if (providerId === 'gemini' || low.includes('gemini')) {
    if (
      low === 'auto' ||
      low === 'hi0-auto' ||
      low === 'hi0-google-auto' ||
      low === 'gemini-auto'
    ) {
      return {
        id: trimmed,
        name: 'Gemini Auto (Helium · Neon · Carbon)',
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        reasoning: true,
        vision: true,
        toolUse: true,
        source,
      };
    }
    const isFlash3 = /gemini-3/.test(low);
    return {
      id: trimmed,
      contextWindow: 1_000_000,
      maxOutputTokens: isFlash3 ? 65_535 : 128_000,
      reasoning: /gemini-(?:[3-9]|helium)/.test(low) || low.includes('thinking'),
      vision: true,
      toolUse: true,
      source,
    };
  }

  // 3. OpenAI & Codex (GPT-6.x, GPT-5.x, o-series)
  if (
    providerId === 'codex' ||
    /(?:^|\/)(?:gpt-[5-9]|o[134])(?:$|[-.:])/.test(low)
  ) {
    const is1M05 = /(?:^|\/)gpt-(?:[6-9]|5[.-][4-9])/.test(low);
    const is400K = /(?:^|\/)gpt-5(?:$|-|[.-][0-3])/.test(low);
    return {
      id: trimmed,
      contextWindow: is1M05 ? 1_050_000 : is400K ? 400_000 : 200_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      vision: true,
      toolUse: true,
      source,
    };
  }

  // 4. xAI Grok (Grok 4.x)
  if (providerId === 'grok' || low.includes('grok')) {
    const is2M = low.includes('grok-4.20') || low.includes('grok-4-20');
    const is1M = low.includes('grok-4.3') || low.includes('grok-4-3');
    return {
      id: trimmed,
      contextWindow: is2M ? 2_000_000 : is1M ? 1_000_000 : 500_000,
      maxOutputTokens: 128_000,
      reasoning: !low.includes('non-reasoning'),
      vision: true,
      toolUse: true,
      source,
    };
  }

  // 5. DeepSeek (V4 1M & V3 128K)
  if (providerId === 'deepseek' || low.includes('deepseek')) {
    const isV4 = /deepseek-v[4-9]/.test(low) || /deepseek-r[2-9]/.test(low);
    const hasVision =
      low.includes('vision') ||
      low.includes('vl') ||
      /deepseek-v4[.-]1-flash/.test(low);
    return {
      id: trimmed,
      contextWindow: isV4 ? 1_048_576 : 128_000,
      maxOutputTokens: isV4 ? 128_000 : 32_768,
      reasoning: isV4 || low.includes('reasoner') || /deepseek-r\d/.test(low),
      vision: hasVision,
      toolUse: true,
      source,
    };
  }

  // 6. Z.AI / GLM (GLM-5.x)
  if (providerId === 'zai' || /(?:^|\/|-)glm-[4-9]/.test(low)) {
    const is1MGlm = /glm-(?:[6-9]|5[.-][2-9])/.test(low);
    const hasVision =
      low.includes('5.4') ||
      low.includes('5-4') ||
      low.includes('flash') ||
      low.includes('vision') ||
      /glm-\d+v/.test(low);
    return {
      id: trimmed,
      contextWindow: is1MGlm ? 1_000_000 : 200_000,
      maxOutputTokens: 128_000,
      reasoning: /glm-[5-9]/.test(low) || low.includes('thinking') || low.includes('zero'),
      vision: hasVision,
      toolUse: true,
      source,
    };
  }

  // 7. Moonshot / Kimi (Kimi K3.x 1M & K2.x 256K)
  if (providerId === 'moonshot' || low.includes('kimi')) {
    const isK3 = /kimi-k[3-9]/.test(low);
    return {
      id: trimmed,
      contextWindow: isK3 ? 1_000_000 : 256_000,
      maxOutputTokens: isK3 ? 131_072 : 32_768,
      reasoning: isK3 || /kimi-k2[.-][5-9]/.test(low) || low.includes('thinking'),
      vision: isK3 || /kimi-k2[.-][5-9]/.test(low) || low.includes('vision'),
      toolUse: true,
      source,
    };
  }

  // 8. Alibaba Qwen (Qwen4 & Qwen3.5+)
  if (providerId === 'qwen' || low.includes('qwen')) {
    const is1MQwen =
      /qwen[4-9]/.test(low) ||
      /qwen3[.-][5-9]-(?:max|plus|flash|omni)/.test(low);
    const isLocalTag = providerId === 'ollama' || providerId === 'lmstudio' || low.includes(':');
    return {
      id: trimmed,
      contextWindow: isLocalTag ? 262_144 : is1MQwen ? 1_000_000 : 262_144,
      maxOutputTokens: isLocalTag ? 32_768 : 128_000,
      reasoning: /qwen(?:[4-9]|3[.-][5-9])/.test(low) || low.includes('qwq'),
      vision: /qwen(?:[4-9]|3[.-][5-9])/.test(low) || low.includes('vl') || low.includes('omni'),
      toolUse: true,
      source,
    };
  }

  // 9. Local engines (Ollama / LM Studio)
  if (providerId === 'ollama' || providerId === 'lmstudio') {
    return {
      id: trimmed,
      contextWindow: 131_072,
      maxOutputTokens: 16_384,
      reasoning: low.includes('reason') || low.includes('think'),
      vision: low.includes('vision') || low.includes('vl'),
      toolUse: true,
      source,
    };
  }

  return {
    id: trimmed,
    contextWindow: 200_000,
    maxOutputTokens: 32_768,
    reasoning: low.includes('reason') || low.includes('think'),
    vision: true,
    toolUse: true,
    source,
  };
}

/**
 * Merges live upstream model fields with catalog/heuristic capability flags.
 */
export function enrichModelInfo(
  partial: Partial<ManagedModelInfo> & { id: string },
  providerId?: ManagedProviderId,
  protocol?: ManagedRelayProtocol,
  defaultSource: ManagedModelSource = 'live',
): ManagedModelInfo {
  const base = inferModelCapabilities(
    partial.id,
    providerId,
    protocol,
    partial.source ?? defaultSource,
  );
  return {
    ...base,
    ...(partial.name ? { name: partial.name } : {}),
    ...(partial.provider ? { provider: partial.provider } : {}),
    ...(typeof partial.contextWindow === 'number' && partial.contextWindow > 0
      ? { contextWindow: partial.contextWindow }
      : {}),
    ...(typeof partial.maxOutputTokens === 'number' && partial.maxOutputTokens > 0
      ? { maxOutputTokens: partial.maxOutputTokens }
      : {}),
    ...(typeof partial.reasoning === 'boolean' ? { reasoning: partial.reasoning } : {}),
    ...(typeof partial.vision === 'boolean' ? { vision: partial.vision } : {}),
    ...(typeof partial.toolUse === 'boolean' ? { toolUse: partial.toolUse } : {}),
    source: partial.source ?? defaultSource,
  };
}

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

export function isCustomRelayProviderId(id: string): boolean {
  return id === 'custom' || id.startsWith('custom:');
}

export function normalizeRelayProtocol(
  raw?: unknown,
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

export function slugifyRelayProfileId(
  label: string,
  existingIds: Iterable<string> = [],
): ManagedCustomProfileId {
  const taken = new Set(existingIds);
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const base = ascii || 'relay';
  let candidate: ManagedCustomProfileId = `custom:${base}`;
  let suffix = 2;
  while (taken.has(candidate)) {
    candidate = `custom:${base}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}
