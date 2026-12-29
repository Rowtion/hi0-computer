import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HARD_CLEARED_TOOL_RESULT_PLACEHOLDER,
  HISTORICAL_IMAGE_OMITTED_PLACEHOLDER,
  pruneGoogleInteractionsInput,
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
