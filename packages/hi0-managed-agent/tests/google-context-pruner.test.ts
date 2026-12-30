import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createGoogleContextPruningState,
  HARD_CLEARED_TOOL_RESULT_PLACEHOLDER,
  HISTORICAL_IMAGE_OMITTED_PLACEHOLDER,
  pruneGoogleInteractionsInput,
  type GoogleContextPruningMode,
} from '../src/google-context-pruner.js';
import {
  classifyGoogleInteractionsError,
  createGoogleInteractionsFetch,
  GoogleToolImageRegistry,
  type CapturedGoogleProviderError,
} from '../src/google-interactions-fetch.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

function makeTurnItems(turnIndex: number, opts?: { toolOutputChars?: number; withImage?: boolean; htmlArgChars?: number }) {
  const callId = `call_turn_${turnIndex}`;
  const items: unknown[] = [
    {
      type: 'user_input',
      content: [
        { type: 'text', text: `User turn ${turnIndex}` },
        ...(opts?.withImage ? [{ type: 'image', mime_type: 'image/png', data: TINY_PNG }] : []),
      ],
    },
    { type: 'thought', signature: `sig_turn_${turnIndex}_a` },
    {
      type: 'function_call',
      id: callId,
      name: opts?.htmlArgChars ? 'hi0_artifact_publish' : 'hi0_execute',
      arguments: opts?.htmlArgChars
        ? {
            artifactId: `art_${turnIndex}`,
            title: `Dashboard ${turnIndex}`,
            html: '<div>' + 'x'.repeat(opts.htmlArgChars) + '</div>',
          }
        : { code: `print(${turnIndex})` },
    },
    {
      type: 'function_result',
      call_id: callId,
      name: opts?.htmlArgChars ? 'hi0_artifact_publish' : 'hi0_execute',
      result: {
        content: opts?.toolOutputChars
          ? `START_${turnIndex}_` + 'A'.repeat(opts.toolOutputChars) + `_END_${turnIndex}`
          : `ok_${turnIndex}`,
      },
      is_error: false,
    },
  ];
  if (opts?.withImage) {
    items.push({
      type: 'user_input',
      content: [
        { type: 'text', text: `[Attached image(s) from hi0_execute (${callId}) — inspect]` },
        { type: 'image', mime_type: 'image/jpeg', data: TINY_PNG },
      ],
    });
  }
  items.push({
    type: 'model_output',
    content: [{ type: 'text', text: `Assistant reply ${turnIndex}` }],
  });
  return items;
}

describe('pruneGoogleInteractionsInput (OpenClaw/Hermes-aligned wire pruner)', () => {
  it('leaves sessions with <= keepRecentTurns (3) byte-for-byte untouched for prompt caching', () => {
    const raw = [
      ...makeTurnItems(1, { toolOutputChars: 12_000, withImage: true }),
      ...makeTurnItems(2, { toolOutputChars: 12_000, withImage: true }),
      ...makeTurnItems(3, { toolOutputChars: 12_000, withImage: true }),
    ];

    const res = pruneGoogleInteractionsInput(raw);
    assert.equal(res.modified, false);
    assert.equal(res.items, raw);
    assert.equal(res.totalTurns, 3);
    assert.equal(res.strippedImages, 0);
  });

  it('strips historical images from older turns while preserving the newest 3 turns verbatim and keeping call_id/thought integrity', () => {
    const turn1 = makeTurnItems(1, { toolOutputChars: 15_000, withImage: true, htmlArgChars: 12_000 });
    const turn2 = makeTurnItems(2, { toolOutputChars: 10_000, withImage: true });
    const turn3 = makeTurnItems(3, { toolOutputChars: 8_000, withImage: true });
    const turn4 = makeTurnItems(4, { toolOutputChars: 8_000, withImage: true });
    const turn5 = makeTurnItems(5, { toolOutputChars: 8_000, withImage: true });
    const raw = [...turn1, ...turn2, ...turn3, ...turn4, ...turn5];

    const res = pruneGoogleInteractionsInput(raw, {
      pruningMode: 'sliding',
      keepRecentTurns: 3,
      softTrimThresholdChars: 20_000,
      hardClearThresholdChars: 200_000,
    });

    assert.equal(res.modified, true);
    assert.equal(res.totalTurns, 5);
    assert.equal(res.strippedImages, 4, 'turns 1 and 2 each had 1 user image + 1 tool wrapper image');
    assert.equal(res.softTrimmedToolResults, 2);
    assert.equal(res.softTrimmedCallArgs, 1);

    // Protected tail (turns 3, 4, 5) must remain exact object references
    const tailOffset = turn1.length + turn2.length;
    for (let i = tailOffset; i < raw.length; i += 1) {
      assert.strictEqual(res.items[i], raw[i]);
    }

    // Turn 1 image blocks were replaced with placeholders
    const t1User = res.items[0] as { content: Array<{ type: string; text?: string }> };
    assert.equal(t1User.content[1]?.type, 'text');
    assert.equal(t1User.content[1]?.text, HISTORICAL_IMAGE_OMITTED_PLACEHOLDER);

    // Turn 1 thought signature & function_call/function_result pairing preserved
    assert.deepEqual(res.items[1], { type: 'thought', signature: 'sig_turn_1_a' });
    const t1Call = res.items[2] as { id: string; arguments: Record<string, string> };
    const t1Res = res.items[3] as { call_id: string; result: { content: string } };
    assert.equal(t1Call.id, 'call_turn_1');
    assert.equal(t1Res.call_id, 'call_turn_1');
    assert.equal(t1Call.arguments.artifactId, 'art_1');
    assert.equal(t1Call.arguments.title, 'Dashboard 1');
    assert.match(t1Call.arguments.html, /trimmed \d+ chars/);
    assert.match(t1Res.result.content, /^START_1_.*trimmed \d+ chars.*_END_1$/s);
  });

  it('hard-clears oldest non-protected tool results when payload exceeds hardClearThresholdChars', () => {
    const raw = [
      ...makeTurnItems(1, { toolOutputChars: 30_000 }),
      ...makeTurnItems(2, { toolOutputChars: 30_000 }),
      ...makeTurnItems(3, { toolOutputChars: 10_000 }),
      ...makeTurnItems(4, { toolOutputChars: 10_000 }),
      ...makeTurnItems(5, { toolOutputChars: 10_000 }),
    ];

    const res = pruneGoogleInteractionsInput(raw, {
      pruningMode: 'sliding',
      keepRecentTurns: 3,
      softTrimThresholdChars: 10_000,
      hardClearThresholdChars: 25_000,
    });

    assert.equal(res.modified, true);
    assert.ok(res.hardClearedToolResults >= 1);
    const t1Res = res.items[3] as { result: { content: string } };
    assert.equal(t1Res.result.content, HARD_CLEARED_TOOL_RESULT_PLACEHOLDER);
  });

  it('short-circuits policy.enabled === false and empty input without scanning or Object.entries', () => {
    const raw = makeTurnItems(1, { toolOutputChars: 12_000, withImage: true });
    const origEntries = Object.entries;
    const origSlice = Array.prototype.slice;
    let entriesCalls = 0;
    let sliceCalls = 0;
    Object.entries = ((...args: Parameters<typeof Object.entries>) => {
      entriesCalls += 1;
      return origEntries(...args);
    }) as typeof Object.entries;
    Array.prototype.slice = function (this: unknown[], ...args: Parameters<typeof origSlice>) {
      if (this === raw) sliceCalls += 1;
      return origSlice.apply(this, args);
    };
    try {
      const disabled = pruneGoogleInteractionsInput(raw, { enabled: false });
      assert.strictEqual(disabled.items, raw);
      assert.equal(disabled.modified, false);
      assert.equal(disabled.estimatedCharsBefore, 0);
      assert.equal(disabled.estimatedCharsAfter, 0);

      const empty: unknown[] = [];
      const emptyRes = pruneGoogleInteractionsInput(empty);
      assert.strictEqual(emptyRes.items, empty);
      assert.equal(emptyRes.modified, false);
      assert.equal(emptyRes.estimatedCharsBefore, 0);
      assert.equal(emptyRes.estimatedCharsAfter, 0);
    } finally {
      Object.entries = origEntries;
      Array.prototype.slice = origSlice;
    }

    assert.equal(entriesCalls, 0);
    assert.equal(sliceCalls, 0);
  });

  it('avoids array cloning and Object.entries on unmodified short histories', () => {
    const raw = [
      ...makeTurnItems(1, { toolOutputChars: 8_000, withImage: true }),
      ...makeTurnItems(2, { toolOutputChars: 8_000, withImage: true }),
      ...makeTurnItems(3, { toolOutputChars: 8_000, withImage: true }),
    ];
    const origEntries = Object.entries;
    const origSlice = Array.prototype.slice;
    let entriesCalls = 0;
    let sliceCalls = 0;
    Object.entries = ((...args: Parameters<typeof Object.entries>) => {
      entriesCalls += 1;
      return origEntries(...args);
    }) as typeof Object.entries;
    Array.prototype.slice = function (this: unknown[], ...args: Parameters<typeof origSlice>) {
      if (this === raw) sliceCalls += 1;
      return origSlice.apply(this, args);
    };
    try {
      const res = pruneGoogleInteractionsInput(raw, {
        keepRecentTurns: 3,
        maxRetainedScreenshots: 3,
      });
      assert.strictEqual(res.items, raw);
      assert.equal(res.modified, false);
      assert.equal(res.totalTurns, 3);
      assert.equal(res.protectedTurnCount, 3);
      assert.equal(res.strippedImages, 0);
      assert.equal(res.foldedScreenshots, 0);
    } finally {
      Object.entries = origEntries;
      Array.prototype.slice = origSlice;
    }

    assert.equal(entriesCalls, 0);
    assert.equal(sliceCalls, 0);
  });

  it('makes zero Object.entries calls and preserves exact counters and char tracking across Pass 1, Pass 1b, Pass 2, and Pass 3', () => {
    const bigShot = 'S'.repeat(8_000);
    const turn1 = makeTurnItems(1, { toolOutputChars: 25_000, withImage: true, htmlArgChars: 10_000 });
    const turn2 = makeTurnItems(2, { toolOutputChars: 25_000, withImage: true });
    const turn3 = [
      ...makeTurnItems(3, { toolOutputChars: 15_000, withImage: true }),
      {
        type: 'function_result',
        call_id: 'shot_3a',
        name: 'hi0_screenshot',
        result: { content: 'shot 3a', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
      {
        type: 'function_result',
        call_id: 'shot_3b',
        name: 'hi0_screenshot',
        result: { content: 'shot 3b', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
    ];
    const turn4 = [
      ...makeTurnItems(4, { toolOutputChars: 15_000, withImage: true }),
      {
        type: 'function_result',
        call_id: 'shot_4a',
        name: 'hi0_screenshot',
        result: { content: 'shot 4a', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
    ];
    const raw = [...turn1, ...turn2, ...turn3, ...turn4];

    const referenceEstimate = (value: unknown, depth = 0): number => {
      if (depth > 8 || value === null || value === undefined) return 4;
      if (typeof value === 'string') return value.length;
      if (typeof value === 'number' || typeof value === 'boolean') return 8;
      if (Array.isArray(value)) {
        let sum = 2;
        for (let i = 0; i < value.length; i += 1) {
          sum += referenceEstimate(value[i], depth + 1) + 1;
        }
        return sum;
      }
      if (typeof value === 'object') {
        let sum = 2;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          sum += k.length + 3 + referenceEstimate(v, depth + 1);
        }
        return sum;
      }
      return 8;
    };

    const expectedBefore = referenceEstimate(raw);

    const origEntries = Object.entries;
    let entriesCalls = 0;
    Object.entries = ((...args: Parameters<typeof Object.entries>) => {
      entriesCalls += 1;
      return origEntries(...args);
    }) as typeof Object.entries;
    let res;
    try {
      res = pruneGoogleInteractionsInput(raw, {
        pruningMode: 'sliding',
        keepRecentTurns: 2,
        maxRetainedScreenshots: 2,
        softTrimThresholdChars: 15_000,
        hardClearThresholdChars: 30_000,
      });
    } finally {
      Object.entries = origEntries;
    }

    const expectedAfter = referenceEstimate(res.items);

    assert.equal(entriesCalls, 0);
    assert.equal(res.modified, true);
    assert.equal(res.totalTurns, 4);
    assert.equal(res.protectedTurnCount, 2);
    assert.equal(res.strippedImages, 4);
    assert.equal(res.foldedScreenshots, 3);
    assert.equal(res.softTrimmedToolResults, 2);
    assert.equal(res.softTrimmedCallArgs, 1);
    assert.equal(res.hardClearedToolResults, 2);
    assert.equal(res.estimatedCharsBefore, expectedBefore);
    assert.equal(res.estimatedCharsAfter, expectedAfter);

    // Direct user-uploaded images in protected turns (turn 3 & turn 4) remain untouched by reference
    const tailOffset = turn1.length + turn2.length;
    assert.strictEqual(res.items[tailOffset], raw[tailOffset]);
    assert.strictEqual(res.items[tailOffset + turn3.length], raw[tailOffset + turn3.length]);
  });

  it('quantizes protectedStartIndex into causal turn epochs across turns 1..11 (keepRecentTurns=3) for byte-identical prefixes', () => {
    const turns = Array.from({ length: 11 }, (_, idx) =>
      makeTurnItems(idx + 1, {
        toolOutputChars: 10_000,
        withImage: true,
        htmlArgChars: idx % 2 === 0 ? 8_000 : undefined,
      }),
    );

    const resultsByTurn: Array<{
      turn: number;
      items: unknown[];
      protectedTurnCount: number;
      protectedStartIndex: number;
      strippedImages: number;
      softTrimmedToolResults: number;
    }> = [];

    const history: unknown[] = [];
    const turnOffsets: number[] = [];
    for (let t = 1; t <= 11; t += 1) {
      turnOffsets.push(history.length);
      history.push(...turns[t - 1]!);

      // Default mode is `'epoch'`, with `turnEpochSize` defaulting to `keepRecentTurns` (3).
      // Use maxRetainedScreenshots=5 (matching createGoogleInteractionsFetch) so Pass 1b
      // does not fold mid-epoch during this 1-image-per-turn trace.
      const res = pruneGoogleInteractionsInput(history, {
        keepRecentTurns: 3,
        maxRetainedScreenshots: 5,
        softTrimThresholdChars: 24_000,
        hardClearThresholdChars: 500_000,
      });

      const expectedPrunedTurns = Math.floor(Math.max(0, t - 3) / 3) * 3;
      const expectedProtectedStart = expectedPrunedTurns > 0 ? turnOffsets[expectedPrunedTurns]! : 0;
      assert.equal(res.totalTurns, t);
      assert.equal(res.protectedTurnCount, t - expectedPrunedTurns);

      // Purity & determinism check: repeated call on identical input yields identical serialized output.
      const repeat = pruneGoogleInteractionsInput(history, {
        keepRecentTurns: 3,
        maxRetainedScreenshots: 5,
        softTrimThresholdChars: 24_000,
        hardClearThresholdChars: 500_000,
      });
      assert.equal(JSON.stringify(repeat.items), JSON.stringify(res.items));

      resultsByTurn.push({
        turn: t,
        items: res.items,
        protectedTurnCount: res.protectedTurnCount,
        protectedStartIndex: expectedProtectedStart,
        strippedImages: res.strippedImages,
        softTrimmedToolResults: res.softTrimmedToolResults,
      });
    }

    const assertByteIdenticalPrefix = (earlierTurn: number, laterTurn: number) => {
      const earlier = resultsByTurn[earlierTurn - 1]!;
      const later = resultsByTurn[laterTurn - 1]!;
      assert.equal(
        later.protectedStartIndex,
        earlier.protectedStartIndex,
        `turns ${earlierTurn} and ${laterTurn} should share protectedStartIndex`,
      );
      // Both the pruned prefix `0..protectedStartIndex-1` AND the full prior-turn prefix stay byte-identical.
      assert.equal(
        JSON.stringify(later.items.slice(0, later.protectedStartIndex)),
        JSON.stringify(earlier.items.slice(0, earlier.protectedStartIndex)),
        `pruned prefix before protectedStartIndex must be byte-identical between turns ${earlierTurn} and ${laterTurn}`,
      );
      assert.equal(
        JSON.stringify(later.items.slice(0, earlier.items.length)),
        JSON.stringify(earlier.items),
        `full serialized prefix must be byte-identical between turns ${earlierTurn} and ${laterTurn}`,
      );
    };

    // Epoch 1 (turns 1..5): protectedStartIndex stays 0 across turns 4 and 5 (no pruning yet).
    assert.equal(resultsByTurn[3]!.strippedImages, 0);
    assert.equal(resultsByTurn[4]!.strippedImages, 0);
    assertByteIdenticalPrefix(4, 5);

    // Epoch 2 (turns 6..8): turns 1..3 pruned once at turn 6; byte-identical across turns 6, 7, 8.
    assert.equal(resultsByTurn[5]!.strippedImages, 6);
    assert.equal(resultsByTurn[5]!.softTrimmedToolResults, 3);
    assertByteIdenticalPrefix(6, 7);
    assertByteIdenticalPrefix(7, 8);

    // Epoch 3 (turns 9..11): turns 1..6 pruned at turn 9; byte-identical across turns 9, 10, 11.
    assert.equal(resultsByTurn[8]!.strippedImages, 12);
    assert.equal(resultsByTurn[8]!.softTrimmedToolResults, 6);
    assertByteIdenticalPrefix(9, 10);
    assertByteIdenticalPrefix(10, 11);
  });

  it('packs Pass 1b screenshots into forward causal epochs in epoch mode instead of sliding one per step', () => {
    const bigImg = 'I'.repeat(10_000);
    const items: unknown[] = [{ type: 'user_input', content: [{ type: 'text', text: 'Visual turn' }] }];
    const epochDivergedSteps: number[] = [];
    const slidingDivergedSteps: number[] = [];
    let prevEpoch: unknown[] | null = null;
    let prevSliding: unknown[] | null = null;

    for (let step = 1; step <= 9; step += 1) {
      items.push({
        type: 'function_result',
        call_id: `shot_${step}`,
        name: 'hi0_screenshot',
        result: { content: `shot ${step}`, images: [{ mimeType: 'image/jpeg', data: bigImg }] },
      });

      const epochRes = pruneGoogleInteractionsInput(items, {
        keepRecentTurns: 3,
        maxRetainedScreenshots: 3,
      });
      const slidingRes = pruneGoogleInteractionsInput(items, {
        pruningMode: 'sliding',
        keepRecentTurns: 3,
        maxRetainedScreenshots: 3,
      });

      if (prevEpoch !== null) {
        const matches =
          JSON.stringify(epochRes.items.slice(0, prevEpoch.length)) === JSON.stringify(prevEpoch);
        if (!matches) epochDivergedSteps.push(step);
      }
      if (prevSliding !== null) {
        const matches =
          JSON.stringify(slidingRes.items.slice(0, prevSliding.length)) ===
          JSON.stringify(prevSliding);
        if (!matches) slidingDivergedSteps.push(step);
      }

      prevEpoch = epochRes.items;
      prevSliding = slidingRes.items;
    }

    // Forward epoch packing with cap=3 packs [1,2,3], [4,5,6], [7,8,9] -> diverges ONLY at steps 4 and 7.
    assert.deepEqual(epochDivergedSteps, [4, 7]);
    // Legacy sliding mode evicts on every step after step 3 -> diverges at steps 4, 5, 6, 7, 8, 9.
    assert.deepEqual(slidingDivergedSteps, [4, 5, 6, 7, 8, 9]);
  });

  it('batch-clears all eligible historical function_result items once above 80,000 chars so 10 appended tool steps inside turn 6 cause zero prefix mutations', () => {
    const buildHistoryUpToTurn6 = () => {
      const items: unknown[] = [];
      // Turns 1..3 (will fall into 0..protectedStartIndex-1 once turn 6 starts) each have
      // 3 tool results of 3,500 chars (below 4,000 soft-trim max so Pass 2 preserves them,
      // leaving 9 eligible function_result items for Pass 3).
      for (let t = 1; t <= 3; t += 1) {
        items.push({ type: 'user_input', content: [{ type: 'text', text: `User turn ${t}` }] });
        for (let s = 1; s <= 3; s += 1) {
          const callId = `t${t}_s${s}`;
          items.push(
            { type: 'function_call', id: callId, name: 'hi0_execute', arguments: { step: s } },
            {
              type: 'function_result',
              call_id: callId,
              name: 'hi0_execute',
              result: { content: `RES_${callId}_` + 'R'.repeat(3_500) },
              is_error: false,
            },
          );
        }
        items.push({ type: 'model_output', content: [{ type: 'text', text: `Reply ${t}` }] });
      }
      // Turns 4..5 (protected) hold enough chars so turn 6 starts > 80,000 chars total.
      for (let t = 4; t <= 5; t += 1) {
        items.push(...makeTurnItems(t, { toolOutputChars: 24_000 }));
      }
      // Start turn 6 with an initial tool step pushing total > 80,000 chars.
      items.push(
        { type: 'user_input', content: [{ type: 'text', text: 'User turn 6' }] },
        { type: 'function_call', id: 't6_s0', name: 'hi0_execute', arguments: { step: 0 } },
        {
          type: 'function_result',
          call_id: 't6_s0',
          name: 'hi0_execute',
          result: { content: 'X'.repeat(6_000) },
          is_error: false,
        },
      );
      return items;
    };

    const history = buildHistoryUpToTurn6();
    const initialEpoch = pruneGoogleInteractionsInput(history, {
      keepRecentTurns: 3,
      hardClearThresholdChars: 80_000,
    });
    assert.ok(initialEpoch.estimatedCharsBefore > 80_000);
    // All 9 historical function_result items in turns 1..3 are cleared in one batch.
    assert.equal(initialEpoch.hardClearedToolResults, 9);

    let prevEpochItems = initialEpoch.items;
    let epochPrefixMutations = 0;

    let prevSlidingItems = pruneGoogleInteractionsInput(history, {
      pruningMode: 'sliding',
      keepRecentTurns: 3,
      hardClearThresholdChars: 80_000,
    }).items;
    let slidingPrefixMutations = 0;

    for (let step = 1; step <= 10; step += 1) {
      history.push(
        { type: 'function_call', id: `t6_s${step}`, name: 'hi0_execute', arguments: { step } },
        {
          type: 'function_result',
          call_id: `t6_s${step}`,
          name: 'hi0_execute',
          result: { content: `STEP_${step}_` + 'Y'.repeat(3_500) },
          is_error: false,
        },
      );

      const curEpoch = pruneGoogleInteractionsInput(history, {
        keepRecentTurns: 3,
        hardClearThresholdChars: 80_000,
      });
      if (
        JSON.stringify(curEpoch.items.slice(0, prevEpochItems.length)) !==
        JSON.stringify(prevEpochItems)
      ) {
        epochPrefixMutations += 1;
      }
      prevEpochItems = curEpoch.items;

      const curSliding = pruneGoogleInteractionsInput(history, {
        pruningMode: 'sliding',
        keepRecentTurns: 3,
        hardClearThresholdChars: 80_000,
      });
      if (
        JSON.stringify(curSliding.items.slice(0, prevSlidingItems.length)) !==
        JSON.stringify(prevSlidingItems)
      ) {
        slidingPrefixMutations += 1;
      }
      prevSlidingItems = curSliding.items;
    }

    assert.equal(
      epochPrefixMutations,
      0,
      'epoch mode must produce zero prefix mutations across 10 appended tool steps after initial Pass 3 batch clear',
    );
    assert.ok(
      slidingPrefixMutations >= 5,
      `expected sliding mode to mutate prefix repeatedly above 80,000 chars, saw ${slidingPrefixMutations}`,
    );
  });

  it('makes zero Object.entries calls and preserves exact counters and char tracking in default epoch mode', () => {
    const bigShot = 'S'.repeat(8_000);
    const turn1 = makeTurnItems(1, { toolOutputChars: 25_000, withImage: true, htmlArgChars: 10_000 });
    const turn2 = makeTurnItems(2, { toolOutputChars: 25_000, withImage: true });
    const turn3 = [
      ...makeTurnItems(3, { toolOutputChars: 15_000, withImage: true }),
      {
        type: 'function_result',
        call_id: 'shot_3a',
        name: 'hi0_screenshot',
        result: { content: 'shot 3a', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
      {
        type: 'function_result',
        call_id: 'shot_3b',
        name: 'hi0_screenshot',
        result: { content: 'shot 3b', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
    ];
    const turn4 = [
      ...makeTurnItems(4, { toolOutputChars: 15_000, withImage: true }),
      {
        type: 'function_result',
        call_id: 'shot_4a',
        name: 'hi0_screenshot',
        result: { content: 'shot 4a', images: [{ mimeType: 'image/jpeg', data: bigShot }] },
      },
    ];
    const raw = [...turn1, ...turn2, ...turn3, ...turn4];

    const referenceEstimate = (value: unknown, depth = 0): number => {
      if (depth > 8 || value === null || value === undefined) return 4;
      if (typeof value === 'string') return value.length;
      if (typeof value === 'number' || typeof value === 'boolean') return 8;
      if (Array.isArray(value)) {
        let sum = 2;
        for (let i = 0; i < value.length; i += 1) {
          sum += referenceEstimate(value[i], depth + 1) + 1;
        }
        return sum;
      }
      if (typeof value === 'object') {
        let sum = 2;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          sum += k.length + 3 + referenceEstimate(v, depth + 1);
        }
        return sum;
      }
      return 8;
    };

    const expectedBefore = referenceEstimate(raw);

    const origEntries = Object.entries;
    let entriesCalls = 0;
    Object.entries = ((...args: Parameters<typeof Object.entries>) => {
      entriesCalls += 1;
      return origEntries(...args);
    }) as typeof Object.entries;
    let res;
    try {
      res = pruneGoogleInteractionsInput(raw, {
        keepRecentTurns: 2,
        maxRetainedScreenshots: 2,
        softTrimThresholdChars: 15_000,
        hardClearThresholdChars: 30_000,
      });
    } finally {
      Object.entries = origEntries;
    }

    const expectedAfter = referenceEstimate(res.items);

    assert.equal(entriesCalls, 0);
    assert.equal(res.modified, true);
    assert.equal(res.totalTurns, 4);
    assert.equal(res.protectedTurnCount, 2);
    assert.equal(res.strippedImages, 4);
    // 5 protected screenshots packed into epochs of 2 -> [0,1], [2,3], [4] -> 4 folded, newest retained.
    assert.equal(res.foldedScreenshots, 4);
    assert.equal(res.softTrimmedToolResults, 2);
    assert.equal(res.softTrimmedCallArgs, 1);
    assert.equal(res.hardClearedToolResults, 2);
    assert.equal(res.estimatedCharsBefore, expectedBefore);
    assert.equal(res.estimatedCharsAfter, expectedAfter);
  });

  it('benchmark harness: improves prefix cache-hit rate over a 10-turn, 5-step-per-turn trace compared to sliding mode', () => {
    const runTrace = (pruningMode: GoogleContextPruningMode) => {
      const history: unknown[] = [];
      let prevItems: unknown[] | null = null;
      let transitions = 0;
      let cacheHits = 0;

      for (let turn = 1; turn <= 10; turn += 1) {
        history.push({
          type: 'user_input',
          content: [{ type: 'text', text: `Turn ${turn} prompt` }],
        });
        for (let step = 1; step <= 5; step += 1) {
          const callId = `t${turn}_s${step}`;
          history.push(
            { type: 'thought', signature: `sig_${callId}` },
            {
              type: 'function_call',
              id: callId,
              name: 'hi0_execute',
              arguments: { turn, step },
            },
            {
              type: 'function_result',
              call_id: callId,
              name: 'hi0_execute',
              result: {
                content: `OUT_${callId}_` + 'Z'.repeat(3_500),
              },
              is_error: false,
            },
          );

          const res = pruneGoogleInteractionsInput(history, {
            pruningMode,
            keepRecentTurns: 3,
            softTrimThresholdChars: 24_000,
            hardClearThresholdChars: 80_000,
          });

          if (prevItems !== null) {
            transitions += 1;
            const hit =
              res.items.length >= prevItems.length &&
              JSON.stringify(res.items.slice(0, prevItems.length)) === JSON.stringify(prevItems);
            if (hit) cacheHits += 1;
          }
          prevItems = res.items;
        }
        history.push({
          type: 'model_output',
          content: [{ type: 'text', text: `Turn ${turn} summary` }],
        });
      }

      return {
        transitions,
        cacheHits,
        hitRate: cacheHits / transitions,
      };
    };

    const slidingStats = runTrace('sliding');
    const epochStats = runTrace('epoch');

    assert.equal(slidingStats.transitions, 49);
    assert.equal(epochStats.transitions, 49);
    assert.ok(
      epochStats.cacheHits > slidingStats.cacheHits + 10,
      `Expected epoch mode (${epochStats.cacheHits}/${epochStats.transitions} = ${(epochStats.hitRate * 100).toFixed(1)}%) to substantially outperform sliding mode (${slidingStats.cacheHits}/${slidingStats.transitions} = ${(slidingStats.hitRate * 100).toFixed(1)}%)`,
    );
    assert.ok(
      epochStats.hitRate >= 0.9,
      `Expected >= 90% prefix cache-hit rate in epoch mode, got ${(epochStats.hitRate * 100).toFixed(1)}%`,
    );
  });

  it('produces exact parity with cold runs across epoch and sliding modes when incrementalState is supplied, with zero Object.entries calls', () => {
    for (const pruningMode of ['epoch', 'sliding'] as const) {
      const state = createGoogleContextPruningState();
      const history: unknown[] = [];
      const policy = {
        pruningMode,
        keepRecentTurns: 3,
        maxRetainedScreenshots: 3,
        softTrimThresholdChars: 20_000,
        hardClearThresholdChars: 65_000,
      };

      const origEntries = Object.entries;
      let entriesCalls = 0;
      Object.entries = ((...args: Parameters<typeof Object.entries>) => {
        entriesCalls += 1;
        return origEntries(...args);
      }) as typeof Object.entries;

      try {
        for (let turn = 1; turn <= 10; turn += 1) {
          history.push(
            ...makeTurnItems(turn, {
              toolOutputChars: 12_000,
              withImage: true,
              htmlArgChars: turn % 2 === 1 ? 8_000 : undefined,
            }),
          );
          const warm = pruneGoogleInteractionsInput(history, policy, state);
          const cold = pruneGoogleInteractionsInput(history, policy);

          assert.equal(warm.modified, cold.modified, `${pruningMode} turn ${turn} modified`);
          assert.equal(warm.totalTurns, cold.totalTurns, `${pruningMode} turn ${turn} totalTurns`);
          assert.equal(warm.protectedTurnCount, cold.protectedTurnCount, `${pruningMode} turn ${turn} protectedTurnCount`);
          assert.equal(warm.strippedImages, cold.strippedImages, `${pruningMode} turn ${turn} strippedImages`);
          assert.equal(warm.foldedScreenshots, cold.foldedScreenshots, `${pruningMode} turn ${turn} foldedScreenshots`);
          assert.equal(warm.softTrimmedToolResults, cold.softTrimmedToolResults, `${pruningMode} turn ${turn} softTrimmedToolResults`);
          assert.equal(warm.softTrimmedCallArgs, cold.softTrimmedCallArgs, `${pruningMode} turn ${turn} softTrimmedCallArgs`);
          assert.equal(warm.hardClearedToolResults, cold.hardClearedToolResults, `${pruningMode} turn ${turn} hardClearedToolResults`);
          assert.equal(warm.estimatedCharsBefore, cold.estimatedCharsBefore, `${pruningMode} turn ${turn} estimatedCharsBefore`);
          assert.equal(warm.estimatedCharsAfter, cold.estimatedCharsAfter, `${pruningMode} turn ${turn} estimatedCharsAfter`);
          assert.equal(
            JSON.stringify(warm.items),
            JSON.stringify(cold.items),
            `${pruningMode} turn ${turn} serialized items must match cold run byte-for-byte`,
          );
        }
      } finally {
        Object.entries = origEntries;
      }

      assert.equal(entriesCalls, 0);
      assert.equal(state.cacheHits, 9, `${pruningMode} should hit incremental cache on turns 2..10`);
      assert.equal(state.cacheMisses, 1, `${pruningMode} should miss only on cold turn 1`);
    }
  });

  it('invalidates incrementalState on history truncation, in-place mutation, and policy change', () => {
    const state = createGoogleContextPruningState();
    const policy = {
      keepRecentTurns: 3,
      maxRetainedScreenshots: 3,
      softTrimThresholdChars: 15_000,
      hardClearThresholdChars: 50_000,
    };

    const history: unknown[] = [];
    for (let t = 1; t <= 6; t += 1) {
      history.push(...makeTurnItems(t, { toolOutputChars: 10_000, withImage: true }));
      pruneGoogleInteractionsInput(history, policy, state);
    }
    assert.equal(state.cacheHits, 5);
    assert.equal(state.cacheMisses, 1);

    // 1) Truncation (compaction)
    const truncated = history.slice(0, 12);
    const warmTrunc = pruneGoogleInteractionsInput(truncated, policy, state);
    const coldTrunc = pruneGoogleInteractionsInput(truncated, policy);
    assert.equal(state.cacheMisses, 2);
    assert.equal(JSON.stringify(warmTrunc.items), JSON.stringify(coldTrunc.items));

    // 2) In-place mutation of an earlier turn
    const mutated = truncated.map((item, idx) =>
      idx === 0
        ? { type: 'user_input', content: [{ type: 'text', text: 'Rewritten turn 1 prompt' }] }
        : item,
    );
    const warmMut = pruneGoogleInteractionsInput(mutated, policy, state);
    const coldMut = pruneGoogleInteractionsInput(mutated, policy);
    assert.equal(state.cacheMisses, 3);
    assert.equal(JSON.stringify(warmMut.items), JSON.stringify(coldMut.items));

    // 3) Policy change
    const altPolicy = { ...policy, keepRecentTurns: 2 };
    const warmPolicy = pruneGoogleInteractionsInput(mutated, altPolicy, state);
    const coldPolicy = pruneGoogleInteractionsInput(mutated, altPolicy);
    assert.equal(state.cacheMisses, 4);
    assert.equal(JSON.stringify(warmPolicy.items), JSON.stringify(coldPolicy.items));
  });
});

describe('classifyGoogleInteractionsError & onProviderError capture', () => {
  it('classifies Gemini content_blocked HTTP 400 JSON accurately and invokes onProviderError', async () => {
    const captured: CapturedGoogleProviderError[] = [];
    const registry = new GoogleToolImageRegistry();
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      onProviderError: (err) => captured.push(err),
      upstreamFetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'content_blocked',
              message:
                "Input blocked: This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries.",
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
    });

    const res = await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gemini-4-neon', input: [] }),
    });
    assert.equal(res.status, 400);
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.kind, 'content_blocked');
    assert.equal(captured[0]?.code, 'content_blocked');
    assert.equal(captured[0]?.model, 'gemini-4-neon');
    assert.match(captured[0]?.message ?? '', /blocked by Gemini's filters/);
  });

  it('classifies context overflow, rate limits, auth errors, and server errors', () => {
    assert.equal(
      classifyGoogleInteractionsError(400, '{"error":{"message":"Input token count exceeds maximum context"}}').kind,
      'context_overflow',
    );
    assert.equal(
      classifyGoogleInteractionsError(429, '{"error":{"status":"RESOURCE_EXHAUSTED"}}').kind,
      'rate_limit',
    );
    assert.equal(
      classifyGoogleInteractionsError(403, '{"error":{"message":"API key not valid"}}').kind,
      'auth_error',
    );
    assert.equal(
      classifyGoogleInteractionsError(503, 'Service unavailable').kind,
      'server_error',
    );
  });
});
