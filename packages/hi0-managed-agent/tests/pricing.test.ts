import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PRICING_TABLE_VERSION,
  estimateUsageCostUsd,
  lookupModelPricing,
  mergeTurnUsage,
  normalizeTurnUsage,
} from '../src/index.ts';

test('pricing table estimates USD cost for built-in provider models including cache and reasoning tokens', () => {
  assert.match(PRICING_TABLE_VERSION, /^\d{4}-\d{2}-\d{2}$/);

  const sonnet = lookupModelPricing('anthropic', 'claude-sonnet-5-5');
  assert.ok(sonnet);
  assert.equal(sonnet.inputPer1M, 3);
  assert.equal(sonnet.outputPer1M, 15);
  assert.equal(sonnet.cacheReadPer1M, 0.3);
  assert.equal(sonnet.cacheWritePer1M, 3.75);

  // 1M input ($3) + 500k output ($7.5) + 1M cacheRead ($0.3) + 200k cacheWrite ($0.75) + 100k reasoning ($1.5)
  const cost = estimateUsageCostUsd('anthropic', 'claude-sonnet-5-5', {
    inputTokens: 1_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: 200_000,
    reasoningTokens: 100_000,
  });
  assert.equal(cost, 13.05);

  // Gateway / OpenRouter vendor-prefixed model slugs strip vendor prefix
  const openrouterCost = estimateUsageCostUsd('openrouter', 'anthropic/claude-sonnet-5-5', {
    inputTokens: 1_000_000,
    outputTokens: 0,
  });
  assert.equal(openrouterCost, 3);

  const gptCost = estimateUsageCostUsd('openai', 'gpt-6.3-astra', {
    inputTokens: 400_000,
    outputTokens: 100_000,
  });
  assert.equal(gptCost, 2.5);
});

test('pricing table returns null for custom relays, local engines, :free tags, and unknown models', () => {
  const sampleUsage = { inputTokens: 50_000, outputTokens: 10_000 };

  assert.equal(estimateUsageCostUsd('custom', 'claude-sonnet-5-5', sampleUsage), null);
  assert.equal(estimateUsageCostUsd('custom:hk-relay', 'claude-sonnet-5-5', sampleUsage), null);
  assert.equal(estimateUsageCostUsd('ollama', 'qwen4:35b-a3b', sampleUsage), null);
  assert.equal(estimateUsageCostUsd('lmstudio', 'llama-4-70b', sampleUsage), null);
  assert.equal(estimateUsageCostUsd('openrouter', 'deepseek/deepseek-v3:free', sampleUsage), null);
  assert.equal(
    estimateUsageCostUsd('openai', 'completely-unknown-private-model-v99', sampleUsage),
    null,
  );
  assert.equal(estimateUsageCostUsd('anthropic', 'claude-sonnet-5-5', undefined), null);
});

test('normalizeTurnUsage and mergeTurnUsage sanitize and accumulate token counts accurately', () => {
  assert.equal(normalizeTurnUsage(undefined), undefined);
  assert.equal(normalizeTurnUsage({}), undefined);
  assert.deepEqual(normalizeTurnUsage({ inputTokens: 0, outputTokens: 0 }), {
    inputTokens: 0,
    outputTokens: 0,
  });

  const normalized = normalizeTurnUsage({
    inputTokens: 1200.6,
    outputTokens: 340.2,
    cacheReadTokens: 500,
    reasoningTokens: -10,
  });
  assert.deepEqual(normalized, {
    inputTokens: 1200,
    outputTokens: 340,
    cacheReadTokens: 500,
  });

  const merged = mergeTurnUsage(
    { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 50 },
    { inputTokens: 400, outputTokens: 150, cacheWriteTokens: 80, reasoningTokens: 25 },
  );
  assert.deepEqual(merged, {
    inputTokens: 1400,
    outputTokens: 350,
    cacheReadTokens: 50,
    cacheWriteTokens: 80,
    reasoningTokens: 25,
  });
});
