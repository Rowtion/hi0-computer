import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  BackgroundPreCompactor,
  DEFAULT_VISUAL_EPOCH_PROMPT_TOKEN_CEILING,
  shouldProactivelyRotateEpoch,
} from '../src/context-compactor.js';
import { pruneGoogleInteractionsInput } from '../src/google-context-pruner.js';

test('Tier 3: visual sessions compact at 35K–45K watermark (default 40K) while text-only stays at 120K', () => {
  assert.equal(DEFAULT_VISUAL_EPOCH_PROMPT_TOKEN_CEILING, 40_000);

  // Text-only session at 42K tokens -> does NOT rotate yet
  const textDecision = shouldProactivelyRotateEpoch({
    epochTurnCount: 4,
    lastTurnPromptTokens: 42_000,
    epochImageStepCount: 0,
    idleMs: 5_000,
  });
  assert.equal(textDecision.rotate, false);

  // Visual session (epochImageStepCount >= 1) at 40K tokens -> rotates immediately!
  const visualDecision = shouldProactivelyRotateEpoch({
    epochTurnCount: 4,
    lastTurnPromptTokens: 40_000,
    epochImageStepCount: 2,
    idleMs: 5_000,
  });
  assert.equal(visualDecision.rotate, true);
  assert.equal(visualDecision.reason, 'visual_prompt_tokens');

  // Custom visual ceiling is safely clamped inside [35_000, 45_000]
  const clampedLow = shouldProactivelyRotateEpoch(
    {
      epochTurnCount: 2,
      lastTurnPromptTokens: 35_000,
      epochImageStepCount: 1,
      idleMs: 1_000,
    },
    { maxVisualPromptTokens: 10_000 },
  );
  assert.equal(clampedLow.rotate, true);
  assert.equal(clampedLow.reason, 'visual_prompt_tokens');
});

test('Tier 3: BackgroundPreCompactor hot-swaps pre-computed summaries in <150ms and enforces stale-summary guard hook with timeout fallback', async () => {
  const sampleMessages = [
    {
      seq: 1,
      message: {
        id: 'm1',
        sessionId: 's1',
        role: 'user' as const,
        text: 'Inspect /workspace/out/report.csv and summarize trends.',
        createdAt: 1_000,
      },
    },
    {
      seq: 2,
      message: {
        id: 'm2',
        sessionId: 's1',
        role: 'assistant' as const,
        text: 'Completed initial trend extraction from /workspace/out/report.csv.',
        createdAt: 2_000,
      },
    },
  ];

  // 1. Hot-swap path completes in well under 150ms
  const compactor = new BackgroundPreCompactor({
    guardTimeoutMs: 60,
    staleGuardHook: async () => ({ stale: false }),
  });
  await compactor.schedule('s1', {
    mode: 'standard',
    messages: sampleMessages,
  });
  assert.equal(compactor.hasReady('s1'), true);

  const t0 = performance.now();
  const ready = await compactor.takeReady('s1', 3);
  const swapMs = performance.now() - t0;
  assert.equal(ready.hit, true);
  assert.ok(ready.result?.summary.includes('/workspace/out/report.csv'));
  assert.ok(swapMs < 150, `Expected <150ms pre-compaction hot-swap, took ${swapMs.toFixed(1)}ms`);

  // 2. Stale-summary guard hook rejects stale summary cleanly
  const staleCompactor = new BackgroundPreCompactor({
    staleGuardHook: async () => ({ stale: true, reason: 'goal_pivoted' }),
  });
  await staleCompactor.schedule('s2', {
    mode: 'standard',
    messages: sampleMessages,
  });
  const staleRes = await staleCompactor.takeReady('s2', 2);
  assert.equal(staleRes.hit, false);
  assert.equal(staleRes.staleReason, 'goal_pivoted');

  // 3. Slow guard hook falls back cleanly within guardTimeoutMs instead of stalling the turn
  const timeoutCompactor = new BackgroundPreCompactor({
    guardTimeoutMs: 30,
    staleGuardHook: () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ stale: false }), 500);
        t.unref?.();
      }),
  });
  await timeoutCompactor.schedule('s3', {
    mode: 'standard',
    messages: sampleMessages,
  });
  const t1 = performance.now();
  const fallbackRes = await timeoutCompactor.takeReady('s3', 2);
  const fallbackMs = performance.now() - t1;
  assert.equal(fallbackRes.hit, true);
  assert.equal(fallbackRes.guardFallback, true);
  assert.ok(fallbackMs < 150, `Expected timeout fallback <150ms, took ${fallbackMs.toFixed(1)}ms`);
});

test('Tier 3: google-context-pruner progressively folds older screenshots even inside recent turns', () => {
  const bigImg = 'A'.repeat(20_000);
  const items = [
    { type: 'user_input', content: [{ type: 'text', text: 'Turn 1' }] },
    {
      type: 'function_result',
      call_id: 'c1',
      result: { content: 'shot 1', images: [{ mimeType: 'image/jpeg', data: bigImg }] },
    },
    {
      type: 'function_result',
      call_id: 'c2',
      result: { content: 'shot 2', images: [{ mimeType: 'image/jpeg', data: bigImg }] },
    },
    {
      type: 'function_result',
      call_id: 'c3',
      result: { content: 'shot 3', images: [{ mimeType: 'image/jpeg', data: bigImg }] },
    },
    {
      type: 'function_result',
      call_id: 'c4',
      result: { content: 'shot 4', images: [{ mimeType: 'image/jpeg', data: bigImg }] },
    },
  ];

  // Even with only 1 user turn (<= keepRecentTurns=3), retaining max 2 newest screenshots folds shot 1 & 2!
  const pruned = pruneGoogleInteractionsInput(items, {
    keepRecentTurns: 3,
    maxRetainedScreenshots: 2,
  });
  assert.equal(pruned.modified, true);
  assert.equal(pruned.foldedScreenshots, 2);
  assert.ok(pruned.estimatedCharsAfter < pruned.estimatedCharsBefore - 30_000);

  // Verify newest 2 screenshots (c3, c4) remain intact while c1 & c2 were folded
  const res1 = (pruned.items[1] as { result: { images?: unknown[] } }).result;
  const res2 = (pruned.items[2] as { result: { images?: unknown[] } }).result;
  const res3 = (pruned.items[3] as { result: { images?: unknown[] } }).result;
  const res4 = (pruned.items[4] as { result: { images?: unknown[] } }).result;
  assert.equal(res1.images?.length ?? 0, 0);
  assert.equal(res2.images?.length ?? 0, 0);
  assert.equal(res3.images?.length, 1);
  assert.equal(res4.images?.length, 1);
});
