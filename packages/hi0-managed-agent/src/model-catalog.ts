import type { FxFetch } from 'libfx';
import type {
  ManagedModelInfo,
  ManagedModelSource,
  ManagedProviderId,
  ManagedRelayProtocol,
} from '@hi0/protocol';

export const FX_CODING_AGENT_MODELS_URL =
  'https://ai-gateway.vercel.sh/coding-agent/v1/models';
export const MODELS_DEV_CATALOG_URL = 'https://models.dev/api.json';
export const EXTERNAL_CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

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

export function hydrateExternalCatalogCache(payload: ExternalCatalogCachePayload | null | undefined): void {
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

const CHAT_MODEL_TYPES = new Set(['language', 'router', 'chat', 'llm']);

/**
 * Parses `https://ai-gateway.vercel.sh/coding-agent/v1/models` (`fx` catalog) into `ManagedModelInfo[]`.
 */
export function parseFxCodingAgentCatalog(payload: unknown): ManagedModelInfo[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const results: ManagedModelInfo[] = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    if (typeof rec.type === 'string' && !CHAT_MODEL_TYPES.has(rec.type.toLowerCase())) {
      continue;
    }
    const tags = Array.isArray(rec.tags)
      ? rec.tags.filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase())
      : [];
    const params = Array.isArray(rec.supported_parameters)
      ? rec.supported_parameters
          .filter((p): p is string => typeof p === 'string')
          .map((p) => p.toLowerCase())
      : [];
    const modalities =
      rec.modalities && typeof rec.modalities === 'object'
        ? (rec.modalities as { input?: unknown })
        : undefined;
    const inputModalities = Array.isArray(modalities?.input)
      ? modalities!.input
          .filter((m): m is string => typeof m === 'string')
          .map((m) => m.toLowerCase())
      : [];

    const contextWindow =
      typeof rec.context_window === 'number' && rec.context_window > 0
        ? Math.floor(rec.context_window)
        : undefined;
    const maxOutputTokens =
      typeof rec.max_tokens === 'number' && rec.max_tokens > 0
        ? Math.floor(rec.max_tokens)
        : undefined;
    const hasMeta = tags.length > 0 || params.length > 0 || inputModalities.length > 0;
    const reasoning = hasMeta
      ? tags.includes('reasoning') ||
        params.includes('reasoning') ||
        (Array.isArray(rec.reasoning_options) && rec.reasoning_options.length > 0)
      : undefined;
    const vision = hasMeta
      ? tags.includes('vision') || inputModalities.includes('image')
      : undefined;
    const toolUse = hasMeta
      ? tags.includes('tool-use') || params.includes('tools')
      : undefined;

    results.push(
      enrichModelInfo(
        {
          id,
          ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
          ...(typeof rec.owned_by === 'string' && rec.owned_by.trim()
            ? { provider: rec.owned_by.trim() }
            : {}),
          ...(contextWindow ? { contextWindow } : {}),
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(reasoning !== undefined ? { reasoning } : {}),
          ...(vision !== undefined ? { vision } : {}),
          ...(toolUse !== undefined ? { toolUse } : {}),
          source: 'catalog',
        },
        'gateway',
        undefined,
        'catalog',
      ),
    );
  }
  return results;
}

/**
 * Parses `https://models.dev/api.json` provider/model map into `ManagedModelInfo[]`.
 */
export function parseModelsDevCatalog(payload: unknown): ManagedModelInfo[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const results: ManagedModelInfo[] = [];

  for (const [providerKey, providerVal] of Object.entries(payload as Record<string, unknown>)) {
    if (!providerVal || typeof providerVal !== 'object') continue;
    const modelsObj = (providerVal as { models?: unknown }).models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;

    for (const [modelKey, rawModel] of Object.entries(modelsObj as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object') continue;
      const m = rawModel as Record<string, unknown>;
      const id =
        typeof m.id === 'string' && m.id.trim() ? m.id.trim() : modelKey.trim();
      if (!id) continue;

      const limit =
        m.limit && typeof m.limit === 'object'
          ? (m.limit as { context?: unknown; output?: unknown })
          : undefined;
      const modalities =
        m.modalities && typeof m.modalities === 'object'
          ? (m.modalities as { input?: unknown })
          : undefined;
      const inputMods = Array.isArray(modalities?.input)
        ? modalities!.input
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.toLowerCase())
        : [];

      const contextWindow =
        typeof limit?.context === 'number' && limit.context > 0
          ? Math.floor(limit.context)
          : undefined;
      const maxOutputTokens =
        typeof limit?.output === 'number' && limit.output > 0
          ? Math.floor(limit.output)
          : undefined;

      results.push({
        id,
        ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name.trim() } : {}),
        provider: providerKey,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
        ...(inputMods.length > 0 ? { vision: inputMods.includes('image') } : {}),
        ...(typeof m.tool_call === 'boolean' ? { toolUse: m.tool_call } : {}),
        source: 'catalog',
      });
    }
  }
  return results;
}

export interface SyncExternalModelCatalogOptions {
  fetchImpl?: typeof fetch | FxFetch;
  timeoutMs?: number;
  force?: boolean;
}

let inflightSyncPromise: Promise<ExternalCatalogCachePayload | null> | null = null;

/**
 * Non-blocking external catalog enrichment from `ai-gateway.vercel.sh/coding-agent/v1/models`
 * and `models.dev/api.json` with short 4s timeout. Never throws when offline.
 */
export async function syncExternalModelCatalog(
  options: SyncExternalModelCatalogOptions = {},
): Promise<ExternalCatalogCachePayload | null> {
  const now = Date.now();
  if (
    !options.force &&
    externalExactIndex.size > 0 &&
    now - externalCatalogUpdatedAt < EXTERNAL_CATALOG_CACHE_TTL_MS
  ) {
    return {
      updatedAt: externalCatalogUpdatedAt,
      models: [...externalExactIndex.values()],
    };
  }

  if (inflightSyncPromise && !options.force) {
    return inflightSyncPromise;
  }

  const fetchFn: FxFetch = options.fetchImpl
    ? (input, init) => (options.fetchImpl as FxFetch)(input, init)
    : (input, init) => globalThis.fetch(input, init);
  const timeoutMs = Math.max(500, Math.min(8_000, options.timeoutMs ?? 4_000));

  const run = (async (): Promise<ExternalCatalogCachePayload | null> => {
    const fetchJsonSafe = async (url: string): Promise<unknown | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const res = await fetchFn(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
          redirect: 'manual',
        });
        if (!res.ok) return null;
        return await res.json().catch(() => null);
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const [fxJson, modelsDevJson] = await Promise.all([
      fetchJsonSafe(FX_CODING_AGENT_MODELS_URL),
      fetchJsonSafe(MODELS_DEV_CATALOG_URL),
    ]);

    const merged = new Map<string, ManagedModelInfo>();
    // Load models.dev first, then fx coding-agent catalog (primary coding agent authority)
    for (const entry of parseModelsDevCatalog(modelsDevJson)) {
      merged.set(entry.id.toLowerCase(), entry);
    }
    for (const entry of parseFxCodingAgentCatalog(fxJson)) {
      merged.set(entry.id.toLowerCase(), entry);
    }

    if (merged.size === 0) {
      return null;
    }

    const payload: ExternalCatalogCachePayload = {
      updatedAt: Date.now(),
      models: [...merged.values()],
    };
    hydrateExternalCatalogCache(payload);
    return payload;
  })();

  inflightSyncPromise = run;
  try {
    return await run;
  } finally {
    if (inflightSyncPromise === run) {
      inflightSyncPromise = null;
    }
  }
}
