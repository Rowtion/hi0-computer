import {
  isCustomRelayProviderId,
  type ManagedProviderId,
  type ManagedTurnUsage,
} from '@hi0/protocol';

/**
 * Version identifier for the bundled local model pricing table.
 * All USD figures computed from this table are estimates only — actual provider
 * billing can vary by account tier, prompt-cache rules, or custom relay markup.
 */
export const PRICING_TABLE_VERSION = '2026-04-01';

export interface ModelPricingRate {
  /** USD per 1,000,000 input tokens. */
  inputPer1M: number;
  /** USD per 1,000,000 output tokens. */
  outputPer1M: number;
  /** USD per 1,000,000 cache-read tokens (defaults to 10% of inputPer1M when omitted). */
  cacheReadPer1M?: number;
  /** USD per 1,000,000 cache-write tokens (defaults to 125% of inputPer1M when omitted). */
  cacheWritePer1M?: number;
  /** USD per 1,000,000 reasoning tokens (defaults to outputPer1M when omitted). */
  reasoningPer1M?: number;
}

interface PricingRule {
  pattern: RegExp;
  rate: ModelPricingRate;
}

const UNPRICED_PROVIDERS = new Set<string>(['custom', 'ollama', 'lmstudio']);

/**
 * Ordered from most specific to most general so family fallbacks never shadow
 * exact/tier matches (e.g. `gpt-4o-mini` before `gpt-4o`, `haiku` before `sonnet`).
 */
const BUILTIN_MODEL_PRICING_RULES: readonly PricingRule[] = [
  // Anthropic Claude
  {
    pattern: /^claude-opus-5(?:[-.]|$)/,
    rate: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 },
  },
  {
    pattern: /^claude-sonnet-5(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  },
  {
    pattern: /^claude-haiku-5(?:[-.]|$)/,
    rate: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
  },
  {
    pattern: /^claude-opus-4(?:[-.]|$)/,
    rate: { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 },
  },
  {
    pattern: /^claude-sonnet-4(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  },
  {
    pattern: /^claude-haiku-4(?:[-.]|$)/,
    rate: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
  },
  {
    pattern: /^claude-3[.-]7-sonnet(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  },
  {
    pattern: /^claude-3[.-]5-sonnet(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 },
  },
  {
    pattern: /^claude-3[.-]5-haiku(?:[-.]|$)/,
    rate: { inputPer1M: 0.8, outputPer1M: 4, cacheReadPer1M: 0.08, cacheWritePer1M: 1 },
  },

  // OpenAI / Codex
  {
    pattern: /^gpt-6\.3-astra(?:[-.]|$)/,
    rate: { inputPer1M: 2.5, outputPer1M: 15, cacheReadPer1M: 0.25 },
  },
  {
    pattern: /^gpt-6\.2-sol(?:[-.]|$)/,
    rate: { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.2 },
  },
  {
    pattern: /^gpt-6(?:[-.]|$)/,
    rate: { inputPer1M: 2.5, outputPer1M: 12, cacheReadPer1M: 0.25 },
  },
  {
    pattern: /^gpt-5-mini(?:[-.]|$)/,
    rate: { inputPer1M: 0.25, outputPer1M: 2, cacheReadPer1M: 0.025 },
  },
  {
    pattern: /^gpt-5-nano(?:[-.]|$)/,
    rate: { inputPer1M: 0.05, outputPer1M: 0.4, cacheReadPer1M: 0.005 },
  },
  {
    pattern: /^gpt-5(?:[-.]|$)/,
    rate: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125 },
  },
  {
    pattern: /^gpt-4\.1-nano(?:[-.]|$)/,
    rate: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025 },
  },
  {
    pattern: /^gpt-4\.1-mini(?:[-.]|$)/,
    rate: { inputPer1M: 0.4, outputPer1M: 1.6, cacheReadPer1M: 0.1 },
  },
  {
    pattern: /^gpt-4\.1(?:[-.]|$)/,
    rate: { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5 },
  },
  {
    pattern: /^gpt-4o-mini(?:[-.]|$)/,
    rate: { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.075 },
  },
  {
    pattern: /^gpt-4o(?:[-.]|$)/,
    rate: { inputPer1M: 2.5, outputPer1M: 10, cacheReadPer1M: 1.25 },
  },
  {
    pattern: /^o4-mini(?:[-.]|$)/,
    rate: { inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.275 },
  },
  {
    pattern: /^o3-mini(?:[-.]|$)/,
    rate: { inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.55 },
  },
  {
    pattern: /^o3(?:[-.]|$)/,
    rate: { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5 },
  },
  {
    pattern: /^o1(?:[-.]|$)/,
    rate: { inputPer1M: 15, outputPer1M: 60, cacheReadPer1M: 7.5 },
  },

  // Google Gemini
  {
    pattern: /^gemini-4-carbon(?:[-.]|$)/,
    rate: { inputPer1M: 1.5, outputPer1M: 10, cacheReadPer1M: 0.15 },
  },
  {
    pattern: /^gemini-4-neon(?:[-.]|$)/,
    rate: { inputPer1M: 0.5, outputPer1M: 3, cacheReadPer1M: 0.05 },
  },
  {
    pattern: /^gemini-helium(?:[-.]|$)/,
    rate: { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.015 },
  },
  {
    pattern: /^gemini-3(?:[-.]|$)/,
    rate: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125 },
  },
  {
    pattern: /^gemini-2\.5-pro(?:[-.]|$)/,
    rate: { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.3125 },
  },
  {
    pattern: /^gemini-2\.5-flash-lite(?:[-.]|$)/,
    rate: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025 },
  },
  {
    pattern: /^gemini-2\.5-flash(?:[-.]|$)/,
    rate: { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075 },
  },
  {
    pattern: /^gemini-2\.0-flash(?:[-.]|$)/,
    rate: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025 },
  },

  // DeepSeek
  {
    pattern: /^deepseek-v4-pro(?:[-.]|$)/,
    rate: { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14 },
  },
  {
    pattern: /^deepseek-(?:v4|v3|chat)(?:[-.]|$)/,
    rate: { inputPer1M: 0.27, outputPer1M: 1.1, cacheReadPer1M: 0.07 },
  },
  {
    pattern: /^deepseek-(?:r1|reasoner)(?:[-.]|$)/,
    rate: { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14 },
  },

  // xAI Grok
  {
    pattern: /^grok-4(?:\.[0-9]+)?(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.75 },
  },
  {
    pattern: /^grok-3-mini(?:[-.]|$)/,
    rate: { inputPer1M: 0.3, outputPer1M: 0.5, cacheReadPer1M: 0.075 },
  },
  {
    pattern: /^grok-3(?:[-.]|$)/,
    rate: { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.75 },
  },

  // Moonshot Kimi
  {
    pattern: /^kimi-k3(?:[-.]|$)/,
    rate: { inputPer1M: 0.6, outputPer1M: 2.5, cacheReadPer1M: 0.15 },
  },
  {
    pattern: /^kimi-k2(?:[-.]|$)/,
    rate: { inputPer1M: 0.6, outputPer1M: 2.5, cacheReadPer1M: 0.15 },
  },

  // Qwen
  {
    pattern: /^qwen4-max(?:[-.]|$)/,
    rate: { inputPer1M: 1.6, outputPer1M: 6.4, cacheReadPer1M: 0.32 },
  },
  {
    pattern: /^qwen4-35b(?:[-.]|$)/,
    rate: { inputPer1M: 0.35, outputPer1M: 1.4, cacheReadPer1M: 0.07 },
  },
  {
    pattern: /^qwen3\.8-max(?:[-.]|$)/,
    rate: { inputPer1M: 1.2, outputPer1M: 4.8, cacheReadPer1M: 0.24 },
  },
  {
    pattern: /^qwen3\.8-flash(?:[-.]|$)/,
    rate: { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.03 },
  },

  // Z.AI GLM
  {
    pattern: /^glm-5\.4(?:[-.]|$)/,
    rate: { inputPer1M: 0.6, outputPer1M: 2.2, cacheReadPer1M: 0.12 },
  },
  {
    pattern: /^glm-5\.3-flashx?(?:[-.]|$)/,
    rate: { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.02 },
  },
  {
    pattern: /^glm-5\.3(?:[-.]|$)/,
    rate: { inputPer1M: 0.5, outputPer1M: 2, cacheReadPer1M: 0.1 },
  },
];

function normalizeModelIdForPricing(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed) return '';
  // Strip gateway / OpenRouter provider prefixes like `anthropic/claude-sonnet-5.5`
  const slashIdx = trimmed.lastIndexOf('/');
  const bare = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  // Strip OpenRouter `:free` / `:extended` suffixes — `:free` is handled separately
  return bare.replace(/:(?:extended|thinking|beta)$/i, '');
}

/**
 * Look up per-1M-token estimated USD pricing for a built-in provider + model.
 * Returns `null` for custom relays, local providers (Ollama / LM Studio), or
 * any unknown/unlisted model so callers never guess a dollar amount.
 */
export function lookupModelPricing(
  providerId: ManagedProviderId | string,
  modelId: string,
): ModelPricingRate | null {
  if (!providerId || UNPRICED_PROVIDERS.has(providerId) || isCustomRelayProviderId(providerId)) {
    return null;
  }
  const raw = modelId.trim().toLowerCase();
  if (!raw || raw.endsWith(':free')) {
    return null;
  }
  const normalized = normalizeModelIdForPricing(raw);
  if (!normalized) return null;

  for (const rule of BUILTIN_MODEL_PRICING_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.rate;
    }
  }
  return null;
}

/**
 * Compute estimated USD spend for a turn's token usage using the local pricing table.
 * Returns `null` when usage is absent or the provider/model has no known public price.
 */
export function estimateUsageCostUsd(
  providerId: ManagedProviderId | string,
  modelId: string,
  usage?: ManagedTurnUsage | null,
): number | null {
  if (!usage) return null;
  const hasAnyTokenField =
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.cacheReadTokens !== undefined ||
    usage.cacheWriteTokens !== undefined ||
    usage.reasoningTokens !== undefined;
  if (!hasAnyTokenField) return null;

  const rate = lookupModelPricing(providerId, modelId);
  if (!rate) return null;

  const input = Math.max(0, usage.inputTokens ?? 0);
  const output = Math.max(0, usage.outputTokens ?? 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const reasoning = Math.max(0, usage.reasoningTokens ?? 0);

  const cacheReadRate = rate.cacheReadPer1M ?? rate.inputPer1M * 0.1;
  const cacheWriteRate = rate.cacheWritePer1M ?? rate.inputPer1M * 1.25;
  const reasoningRate = rate.reasoningPer1M ?? rate.outputPer1M;

  const usd =
    (input * rate.inputPer1M +
      output * rate.outputPer1M +
      cacheRead * cacheReadRate +
      cacheWrite * cacheWriteRate +
      reasoning * reasoningRate) /
    1_000_000;

  if (!Number.isFinite(usd) || usd < 0) return null;
  return Math.round(usd * 1_000_000) / 1_000_000;
}

/**
 * Normalize a partial usage object, dropping negative/non-finite fields.
 * Returns `undefined` when no valid token fields are present.
 */
type NumericUsageKey =
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadTokens'
  | 'cacheWriteTokens'
  | 'reasoningTokens';

export function normalizeTurnUsage(usage?: ManagedTurnUsage | null): ManagedTurnUsage | undefined {
  if (!usage) return undefined;
  const out: ManagedTurnUsage = {};
  let hasAny = false;
  const setIfValid = (key: NumericUsageKey, val: unknown) => {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[key] = Math.floor(val);
      hasAny = true;
    }
  };
  setIfValid('inputTokens', usage.inputTokens);
  setIfValid('outputTokens', usage.outputTokens);
  setIfValid('cacheReadTokens', usage.cacheReadTokens);
  setIfValid('cacheWriteTokens', usage.cacheWriteTokens);
  setIfValid('reasoningTokens', usage.reasoningTokens);
  if (usage.partial === true) {
    out.partial = true;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

/**
 * Sum two `ManagedTurnUsage` objects into a cumulative usage total.
 */
export function mergeTurnUsage(
  a?: ManagedTurnUsage | null,
  b?: ManagedTurnUsage | null,
): ManagedTurnUsage | undefined {
  const left = normalizeTurnUsage(a);
  const right = normalizeTurnUsage(b);
  if (!left) return right;
  if (!right) return left;

  const sumField = (x?: number, y?: number): number | undefined => {
    if (x === undefined && y === undefined) return undefined;
    return (x ?? 0) + (y ?? 0);
  };

  const merged: ManagedTurnUsage = {};
  const inputTokens = sumField(left.inputTokens, right.inputTokens);
  const outputTokens = sumField(left.outputTokens, right.outputTokens);
  const cacheReadTokens = sumField(left.cacheReadTokens, right.cacheReadTokens);
  const cacheWriteTokens = sumField(left.cacheWriteTokens, right.cacheWriteTokens);
  const reasoningTokens = sumField(left.reasoningTokens, right.reasoningTokens);

  if (inputTokens !== undefined) merged.inputTokens = inputTokens;
  if (outputTokens !== undefined) merged.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) merged.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) merged.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens !== undefined) merged.reasoningTokens = reasoningTokens;
  if (left.partial || right.partial) merged.partial = true;
  return merged;
}
