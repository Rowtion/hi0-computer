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

test('Tier 3: BackgroundPreCompactor guards against in-flight invalidation, out-of-order schedule races, and unbounded readyBySession growth', async () => {
  const makeMsg = (sessionId: string, seq: number, text: string) => ({
    seq,
    message: {
      id: `${sessionId}-m${seq}`,
      sessionId,
      role: (seq % 2 === 1 ? 'user' : 'assistant') as 'user' | 'assistant',
      text,
      createdAt: seq * 1_000,
    },
  });

  // 1. invalidate() during in-flight compaction prevents stale summary from repopulating readyBySession
  {
    const compactor = new BackgroundPreCompactor();
    let resolveInflight!: (summary: string) => void;
    const inflightPromise = compactor.schedule('s-inv', {
      mode: 'standard',
      messages: [makeMsg('s-inv', 1, 'Initial user turn'), makeMsg('s-inv', 2, 'Initial reply')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveInflight = resolve;
        }),
    });

    compactor.invalidate('s-inv');
    resolveInflight(
      '## Goal & Active Topics\n- Stale unsanitized summary that should be discarded after invalidation.',
    );

    const res = await inflightPromise;
    assert.equal(res, null);
    assert.equal(compactor.hasReady('s-inv'), false);
    const takeOutcome = await compactor.takeReady('s-inv', 2);
    assert.equal(takeOutcome.hit, false);
    assert.equal(takeOutcome.staleReason, 'no_cached_summary');
  }

  // 2. Out-of-order schedule() completions: older job resolving after newer job never overwrites readyBySession
  {
    const compactor = new BackgroundPreCompactor();
    let resolveFirst!: (summary: string) => void;
    let resolveSecond!: (summary: string) => void;

    const firstJob = compactor.schedule('s-race', {
      mode: 'standard',
      messages: [makeMsg('s-race', 1, 'Turn 1'), makeMsg('s-race', 2, 'Reply 1')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    });

    const secondJob = compactor.schedule('s-race', {
      mode: 'standard',
      messages: [
        makeMsg('s-race', 1, 'Turn 1'),
        makeMsg('s-race', 2, 'Reply 1'),
        makeMsg('s-race', 3, 'Turn 2'),
        makeMsg('s-race', 4, 'Reply 2'),
      ],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveSecond = resolve;
        }),
    });

    // Newer job resolves first
    const newerSummary =
      '## Goal & Active Topics\n- Newer epoch summary covering turns through seq 4 cleanly.';
    resolveSecond(newerSummary);
    const secondRes = await secondJob;
    assert.ok(secondRes);
    assert.equal(secondRes.compactedThroughSeq, 4);

    // Older job resolves afterwards and must be discarded
    resolveFirst(
      '## Goal & Active Topics\n- Older superseded summary covering only seq 2 that must not overwrite.',
    );
    const firstRes = await firstJob;
    assert.equal(firstRes, null);

    const ready = await compactor.takeReady('s-race', 4);
    assert.equal(ready.hit, true);
    assert.equal(ready.result?.compactedThroughSeq, 4);
    assert.equal(ready.result?.summary, newerSummary);
  }

  // 3. maxEntries prunes expired entries first and evicts the oldest readyBySession entry when full
  {
    let clockMs = 10_000;
    const compactor = new BackgroundPreCompactor({
      maxAgeMs: 5_000,
      maxEntries: 2,
      now: () => clockMs,
    });

    await compactor.schedule('s-a', {
      mode: 'standard',
      messages: [makeMsg('s-a', 1, 'Session A task'), makeMsg('s-a', 2, 'Session A done')],
    });
    clockMs += 1_000;
    await compactor.schedule('s-b', {
      mode: 'standard',
      messages: [makeMsg('s-b', 1, 'Session B task'), makeMsg('s-b', 2, 'Session B done')],
    });
    assert.equal(compactor.hasReady('s-a'), true);
    assert.equal(compactor.hasReady('s-b'), true);

    // Writing s-c while both s-a and s-b are fresh evicts oldest (s-a)
    clockMs += 1_000;
    await compactor.schedule('s-c', {
      mode: 'standard',
      messages: [makeMsg('s-c', 1, 'Session C task'), makeMsg('s-c', 2, 'Session C done')],
    });
    assert.equal(compactor.hasReady('s-a'), false);
    assert.equal(compactor.hasReady('s-b'), true);
    assert.equal(compactor.hasReady('s-c'), true);

    // Advance clock so s-b expires (age 6_000 > 5_000) while s-c stays fresh (age 5_000 <= 5_000)
    clockMs += 5_000;
    await compactor.schedule('s-d', {
      mode: 'standard',
      messages: [makeMsg('s-d', 1, 'Session D task'), makeMsg('s-d', 2, 'Session D done')],
    });
    assert.equal(compactor.hasReady('s-b'), false);
    assert.equal(compactor.hasReady('s-c'), true);
    assert.equal(compactor.hasReady('s-d'), true);
  }
});

test('Tier 3: BackgroundPreCompactor coalesces in-flight jobs within budget, bounds slow misses, respects invalidate() during wait, and retains summaries past 30m idle', async () => {
  const makeMsg = (sessionId: string, seq: number, text: string) => ({
    seq,
    message: {
      id: `${sessionId}-m${seq}`,
      sessionId,
      role: (seq % 2 === 1 ? 'user' : 'assistant') as 'user' | 'assistant',
      text,
      createdAt: seq * 1_000,
    },
  });

  // 1. Coalesces an in-flight job that completes within takeReadyTimeoutMs
  {
    const compactor = new BackgroundPreCompactor({
      takeReadyTimeoutMs: 150,
      guardTimeoutMs: 60,
      staleGuardHook: async () => ({ stale: false }),
    });
    const expectedSummary =
      '## Goal & Active Topics\n- Coalesced in-flight LLM continuity summary covering recent progress.';
    void compactor.schedule('s-coalesce', {
      mode: 'standard',
      messages: [makeMsg('s-coalesce', 1, 'Turn 1'), makeMsg('s-coalesce', 2, 'Reply 1')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          setTimeout(() => resolve(expectedSummary), 30);
        }),
    });

    assert.equal(compactor.hasReady('s-coalesce'), false);
    const t0 = performance.now();
    const outcome = await compactor.takeReady('s-coalesce', 2);
    const elapsedMs = performance.now() - t0;
    assert.equal(outcome.hit, true);
    assert.equal(outcome.result?.source, 'auxiliary_llm');
    assert.equal(outcome.result?.summary, expectedSummary);
    assert.ok(elapsedMs < 150, `Expected coalesced takeReady <150ms, took ${elapsedMs.toFixed(1)}ms`);
  }

  // 2. Returns a bounded miss when an in-flight job exceeds takeReadyTimeoutMs
  {
    const compactor = new BackgroundPreCompactor({
      takeReadyTimeoutMs: 45,
    });
    let resolveSlow!: (summary: string) => void;
    const slowJob = compactor.schedule('s-slow', {
      mode: 'standard',
      messages: [makeMsg('s-slow', 1, 'Turn 1'), makeMsg('s-slow', 2, 'Reply 1')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveSlow = resolve;
        }),
    });

    const t0 = performance.now();
    const outcome = await compactor.takeReady('s-slow', 2);
    const elapsedMs = performance.now() - t0;
    assert.equal(outcome.hit, false);
    assert.equal(outcome.staleReason, 'inflight_timeout');
    assert.ok(elapsedMs < 150, `Expected bounded miss <150ms, took ${elapsedMs.toFixed(1)}ms`);

    // Clean up pending promise
    resolveSlow('## Goal & Active Topics\n- Eventually finished after timeout.');
    await slowJob;
  }

  // 3. Respects invalidate() called while takeReady is waiting on an in-flight job
  {
    const compactor = new BackgroundPreCompactor({
      takeReadyTimeoutMs: 150,
    });
    let resolveInflight!: (summary: string) => void;
    const job = compactor.schedule('s-inv-wait', {
      mode: 'standard',
      messages: [makeMsg('s-inv-wait', 1, 'Turn 1'), makeMsg('s-inv-wait', 2, 'Reply 1')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveInflight = resolve;
        }),
    });

    const takePromise = compactor.takeReady('s-inv-wait', 2);
    setTimeout(() => {
      compactor.invalidate('s-inv-wait');
    }, 15);

    const t0 = performance.now();
    const outcome = await takePromise;
    const elapsedMs = performance.now() - t0;
    assert.equal(outcome.hit, false);
    assert.equal(outcome.staleReason, 'invalidated');
    assert.ok(
      elapsedMs < 120,
      `Expected invalidate() to unblock coalesced wait promptly, took ${elapsedMs.toFixed(1)}ms`,
    );

    // Resolving the invalidated job afterwards must not repopulate readyBySession
    resolveInflight('## Goal & Active Topics\n- Superseded summary after invalidation.');
    assert.equal(await job, null);
    assert.equal(compactor.hasReady('s-inv-wait'), false);
  }

  // 4. Rejects an in-flight job immediately when its targetSeq lags behind currentLatestSeq by > maxSeqLag
  {
    const compactor = new BackgroundPreCompactor({
      maxSeqLag: 2,
      takeReadyTimeoutMs: 150,
    });
    let resolveLag!: (summary: string) => void;
    const job = compactor.schedule('s-lag', {
      mode: 'standard',
      messages: [makeMsg('s-lag', 1, 'Turn 1'), makeMsg('s-lag', 2, 'Reply 1')],
      llmSummarize: () =>
        new Promise<string>((resolve) => {
          resolveLag = resolve;
        }),
    });

    const t0 = performance.now();
    const outcome = await compactor.takeReady('s-lag', 6);
    const elapsedMs = performance.now() - t0;
    assert.equal(outcome.hit, false);
    assert.equal(outcome.staleReason, 'inflight_seq_lag_4');
    assert.ok(elapsedMs < 50, `Expected immediate seq-lag miss, took ${elapsedMs.toFixed(1)}ms`);

    resolveLag('## Goal & Active Topics\n- Lagging summary.');
    await job;
  }

  // 5. Default retention exceeds the 30-minute stale_images idle window (60-minute default)
  {
    let clockMs = 1_000_000;
    const compactor = new BackgroundPreCompactor({
      now: () => clockMs,
    });
    await compactor.schedule('s-idle', {
      mode: 'standard',
      messages: [makeMsg('s-idle', 1, 'Inspect chart'), makeMsg('s-idle', 2, 'Done')],
    });

    // Advance 35 minutes (past 30-minute stale_images threshold, within 60-minute retention)
    clockMs += 35 * 60 * 1_000;
    const outcome = await compactor.takeReady('s-idle', 2);
    assert.equal(outcome.hit, true);
    assert.ok(outcome.result?.summary.includes('Inspect chart'));

    // Schedule again and advance 61 minutes -> expires cleanly
    await compactor.schedule('s-idle', {
      mode: 'standard',
      messages: [makeMsg('s-idle', 3, 'Another check'), makeMsg('s-idle', 4, 'Done 2')],
    });
    clockMs += 61 * 60 * 1_000;
    const expired = await compactor.takeReady('s-idle', 4);
    assert.equal(expired.hit, false);
    assert.equal(expired.staleReason, 'expired_ttl');
  }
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
