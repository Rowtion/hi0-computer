import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFxAgent, memory } from 'libfx/node';
import {
  createGoogleInteractionsFetch,
  GoogleToolImageRegistry,
  resolveLibfxGoogleModelId,
} from '../src/google-interactions-fetch.js';
import { createResilientFetch } from '../src/resilient-fetch.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

describe('GoogleToolImageRegistry + createGoogleInteractionsFetch bridge', () => {
  it('injects omitted FxToolResult images when init.body is a WASM Uint8Array and strips stale content-length', async () => {
    const registry = new GoogleToolImageRegistry(16);
    for (let i = 1; i <= 5; i += 1) {
      registry.record(`call_${i}`, [
        { type: 'image', mimeType: 'image/jpeg', data: `data:image/jpeg;base64,${TINY_PNG}` },
      ]);
    }

    let capturedBody: Record<string, unknown> | null = null;
    let capturedHeaders: Headers | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      maxInlineToolResults: 3,
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        const text =
          typeof init?.body === 'string'
            ? init.body
            : Buffer.from(init?.body as Uint8Array).toString('utf8');
        capturedBody = JSON.parse(text) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const rawJson = JSON.stringify({
      model: 'gemini-4-neon',
      input: [
        { type: 'user_input', content: [{ type: 'text', text: 'Play 2048' }] },
        ...[1, 2, 3, 4, 5].flatMap((n) => [
          { type: 'function_call', id: `call_${n}`, name: 'hi0_execute', arguments: {} },
          {
            type: 'function_result',
            call_id: `call_${n}`,
            name: 'hi0_execute',
            result: { content: `{"step":${n}}` },
            is_error: false,
          },
        ]),
      ],
    });
    // Simulate a sliced WASM linear-memory Uint8Array view with non-zero byteOffset
    const encoded = new TextEncoder().encode(rawJson);
    const padded = new Uint8Array(encoded.byteLength + 16);
    padded.set(encoded, 8);
    const wasmBodySlice = padded.subarray(8, 8 + encoded.byteLength);

    await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(encoded.byteLength),
      },
      body: wasmBodySlice,
    });

    const body = capturedBody as Record<string, unknown> | null;
    const headers = capturedHeaders as Headers | null;
    assert.ok(body);
    assert.ok(headers);
    assert.equal(headers.has('content-length'), false);
    const items = body.input as Array<Record<string, unknown>>;
    const injectedBlocks = items.filter(
      (item) =>
        item.type === 'user_input' &&
        Array.isArray(item.content) &&
        item.content.some((part) => (part as { type?: string }).type === 'image'),
    );

    // Epoch retention with maxInlineToolResults=3 packs call_1..call_3 in epoch 1 and retains epoch 2 (`call_4`, `call_5`).
    assert.equal(injectedBlocks.length, 2);
    const firstInjectedText =
      (injectedBlocks[0].content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
    const lastInjectedImg = (
      injectedBlocks[1].content as Array<{ type: string; mime_type?: string; data?: string }>
    )[1];
    assert.match(firstInjectedText, /call_4/);
    assert.equal(lastInjectedImg.mime_type, 'image/jpeg');
    assert.equal(lastInjectedImg.data, TINY_PNG);
  });

  it('allows non-hardcoded Gemini models to send user image prompts via libfx WASM and restores requested model on wire', async () => {
    const registry = new GoogleToolImageRegistry();
    let capturedWirePayload: Record<string, unknown> | null = null;

    const googleFetch = createGoogleInteractionsFetch({
      registry,
      resolveRequestedModel: () => 'gemini-3.1-pro-preview',
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        const text =
          typeof init?.body === 'string'
            ? init.body
            : Buffer.from(init?.body as Uint8Array).toString('utf8');
        capturedWirePayload = JSON.parse(text) as Record<string, unknown>;
        return new Response('{"error":"mock_stop"}', { status: 400 });
      },
    });

    const proxyModel = resolveLibfxGoogleModelId('gemini-3.1-pro-preview');
    assert.equal(proxyModel, 'gemini-4-neon');

    const agent = createFxAgent({
      name: 'test-google-vision-proxy',
      durability: memory(),
      provider: 'google',
      credentials: async () => ({ apiKey: 'test-key' }),
      model: proxyModel,
      tools: [],
      fetch: googleFetch,
      handOffOnSigterm: false,
    });

    try {
      const session = agent.session('s_vision_proxy', {
        model: { id: proxyModel, effort: 'medium' },
      });
      await session.prompt([
        { type: 'text', text: 'Inspect this screenshot' },
        { type: 'image', mimeType: 'image/png', data: TINY_PNG },
      ]).result;
    } finally {
      await agent.close();
    }

    const wirePayload = capturedWirePayload as Record<string, unknown> | null;
    assert.ok(wirePayload, 'libfx WASM should send request without rejecting vision prompt');
    assert.equal(wirePayload.model, 'gemini-3.1-pro-preview');
  });

  it('does not duplicate images if a future libfx version already attaches an image after function_result', async () => {
    const registry = new GoogleToolImageRegistry();
    registry.record('call_native', [{ type: 'image', mimeType: 'image/png', data: TINY_PNG }]);

    let capturedBody: Record<string, unknown> | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response('{}', { status: 200 });
      },
    });

    await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gemini-4-neon',
        input: [
          {
            type: 'function_result',
            call_id: 'call_native',
            name: 'hi0_screenshot',
            result: { content: 'ok' },
          },
          {
            type: 'user_input',
            content: [{ type: 'image', mime_type: 'image/png', data: TINY_PNG }],
          },
        ],
      }),
    });

    const body = capturedBody as Record<string, unknown> | null;
    assert.ok(body);
    assert.equal((body.input as unknown[]).length, 2);
  });

  it('uses the resilient wrapper to retry transient 429/503 responses and avoids double-wrapping pre-wrapped upstreamFetch', async () => {
    const registry = new GoogleToolImageRegistry();
    let attempts = 0;

    const googleFetch = createGoogleInteractionsFetch({
      registry,
      resilientFetch: {
        maxRetries: 2,
        sleep: async () => {},
      },
      upstreamFetch: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const res = await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gemini-4-neon', input: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(attempts, 2);

    // Pre-wrapped resilient fetch with maxRetries=1 must NOT be double-wrapped into more retries.
    let preWrappedAttempts = 0;
    const preWrapped = createResilientFetch(
      async () => {
        preWrappedAttempts += 1;
        return new Response('unavailable', { status: 503 });
      },
      { maxRetries: 1, sleep: async () => {} },
    );
    const googleFetchPreWrapped = createGoogleInteractionsFetch({
      registry,
      upstreamFetch: preWrapped,
    });
    const failedRes = await googleFetchPreWrapped(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      {
        method: 'POST',
        body: JSON.stringify({ model: 'gemini-4-neon', input: [] }),
      },
    );
    assert.equal(failedRes.status, 503);
    assert.equal(preWrappedAttempts, 2);
  });

  it('bounds a 10-step Gemini visual turn to the default shared epoch retention count (5) and preserves function_result ordering', async () => {
    const registry = new GoogleToolImageRegistry(32);
    for (let step = 1; step <= 10; step += 1) {
      registry.record(`call_${step}`, [
        { type: 'image', mimeType: 'image/png', data: `STEP_${step}_${TINY_PNG}` },
      ]);
    }

    let capturedBody: Record<string, unknown> | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gemini-4-neon',
        input: [
          { type: 'user_input', content: [{ type: 'text', text: 'Run 10 visual steps' }] },
          ...Array.from({ length: 10 }, (_, idx) => idx + 1).flatMap((n) => [
            { type: 'function_call', id: `call_${n}`, name: 'hi0_execute', arguments: { step: n } },
            {
              type: 'function_result',
              call_id: `call_${n}`,
              name: 'hi0_execute',
              result: { content: `{"step":${n}}` },
              is_error: false,
            },
          ]),
        ],
      }),
    });

    const body = capturedBody as Record<string, unknown> | null;
    assert.ok(body);
    const items = body.input as Array<Record<string, unknown>>;

    // All 10 function_result items remain in exact chronological order.
    const functionResultIds = items
      .filter((item) => item.type === 'function_result')
      .map((item) => item.call_id);
    assert.deepEqual(
      functionResultIds,
      Array.from({ length: 10 }, (_, idx) => `call_${idx + 1}`),
    );

    // Default epoch retention (max 5 screenshots, 6 MiB) packs call_1..call_5 in epoch 1 and retains epoch 2 (call_6..call_10).
    const injectedBlocks = items.filter(
      (item) =>
        item.type === 'user_input' &&
        Array.isArray(item.content) &&
        item.content.some((part) => (part as { type?: string }).type === 'image'),
    );
    assert.equal(injectedBlocks.length, 5);
    const injectedHeaders = injectedBlocks.map(
      (blk) => (blk.content as Array<{ text?: string }>)[0]?.text ?? '',
    );
    assert.match(injectedHeaders[0], /call_6/);
    assert.match(injectedHeaders[1], /call_7/);
    assert.match(injectedHeaders[2], /call_8/);
    assert.match(injectedHeaders[3], /call_9/);
    assert.match(injectedHeaders[4], /call_10/);
  });

  it('maintains byte-identical Gemini input prefixes within each epoch across a 10-step 1.2 MiB screenshot workflow', async () => {
    const MIB = 1024 * 1024;
    const screenshotBytes = Math.floor(1.2 * MIB);
    const makeScreenshot = (step: number) => {
      const prefix = `STEP_${step}_`;
      return prefix + 'B'.repeat(screenshotBytes - prefix.length);
    };

    const runScenario = async (
      policy:
        | {
            maxInlineToolScreenshots?: number;
            maxInlineToolScreenshotBase64Bytes?: number;
            retentionMode?: 'epoch' | 'sliding';
          }
        | undefined,
      byteCeiling: number,
    ) => {
      const registry = new GoogleToolImageRegistry(32);
      let capturedInput: Array<Record<string, unknown>> | null = null;
      const googleFetch = createGoogleInteractionsFetch({
        registry,
        ...(policy ? { screenshotRetention: policy } : {}),
        upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            input: Array<Record<string, unknown>>;
          };
          capturedInput = parsed.input;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      const baseInput: Array<Record<string, unknown>> = [
        { type: 'user_input', content: [{ type: 'text', text: 'Run 10 visual steps' }] },
      ];
      let prevInput: Array<Record<string, unknown>> | null = null;
      let cacheHits = 0;
      const divergedSteps: number[] = [];

      for (let step = 1; step <= 10; step += 1) {
        registry.record(`call_${step}`, [
          { type: 'image', mimeType: 'image/png', data: makeScreenshot(step) },
        ]);
        baseInput.push(
          { type: 'function_call', id: `call_${step}`, name: 'hi0_execute', arguments: { step } },
          {
            type: 'function_result',
            call_id: `call_${step}`,
            name: 'hi0_execute',
            result: { content: `{"step":${step}}` },
            is_error: false,
          },
        );

        await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          body: JSON.stringify({ model: 'gemini-4-neon', input: baseInput }),
        });

        const curInput = capturedInput as Array<Record<string, unknown>> | null;
        assert.ok(curInput);

        // Verify retained inline screenshot bytes stay within ceiling when >1 screenshot is retained.
        const injectedImages = curInput
          .filter((item) => item.type === 'user_input' && Array.isArray(item.content))
          .flatMap((item) => item.content as Array<{ type?: string; data?: string }>)
          .filter((part) => part.type === 'image');
        if (injectedImages.length > 1) {
          const totalBytes = injectedImages.reduce((sum, img) => sum + (img.data?.length ?? 0), 0);
          assert.ok(
            totalBytes <= byteCeiling,
            `Step ${step}: retained ${totalBytes} bytes > ceiling ${byteCeiling}`,
          );
        }

        if (prevInput !== null) {
          const prefixMatches =
            curInput.length >= prevInput.length &&
            JSON.stringify(curInput.slice(0, prevInput.length)) === JSON.stringify(prevInput);
          if (prefixMatches) {
            cacheHits += 1;
          } else {
            divergedSteps.push(step);
          }
        }

        prevInput = curInput;
      }

      return { cacheHits, divergedSteps };
    };

    // 4 MiB budget: epochs [1,2,3], [4,5,6], [7,8,9], [10] -> 6/9 hits, divergence ONLY at steps 4, 7, 10.
    const at4MiB = await runScenario({ maxInlineToolScreenshotBase64Bytes: 4 * MIB }, 4 * MIB);
    assert.equal(at4MiB.cacheHits, 6);
    assert.deepEqual(at4MiB.divergedSteps, [4, 7, 10]);

    // Default 6 MiB budget: epochs [1..5], [6..10] -> 8/9 hits, divergence ONLY at step 6.
    const at6MiB = await runScenario(undefined, 6 * MIB);
    assert.equal(at6MiB.cacheHits, 8);
    assert.deepEqual(at6MiB.divergedSteps, [6]);

    // Legacy sliding mode with maxInlineToolScreenshots=2 still evicts on every step after step 2 (1/9 hits).
    const legacySliding = await runScenario(
      { maxInlineToolScreenshots: 2, maxInlineToolScreenshotBase64Bytes: 4 * MIB, retentionMode: 'sliding' },
      4 * MIB,
    );
    assert.equal(legacySliding.cacheHits, 1);
    assert.deepEqual(legacySliding.divergedSteps, [3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('enforces the total inline base64 byte budget while never dropping the newest tool-result screenshot', async () => {
    const registry = new GoogleToolImageRegistry(16);
    const olderData = 'A'.repeat(200);
    const newestData = 'B'.repeat(500);
    registry.record('call_old', [{ type: 'image', mimeType: 'image/png', data: olderData }]);
    registry.record('call_new', [{ type: 'image', mimeType: 'image/png', data: newestData }]);

    let capturedBody: Record<string, unknown> | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      screenshotRetention: {
        maxInlineToolScreenshots: 2,
        maxInlineToolScreenshotBase64Bytes: 300,
      },
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gemini-4-neon',
        input: [
          { type: 'function_result', call_id: 'call_old', name: 'hi0_screenshot', result: { content: '1' } },
          { type: 'function_result', call_id: 'call_new', name: 'hi0_screenshot', result: { content: '2' } },
        ],
      }),
    });

    const body = capturedBody as Record<string, unknown> | null;
    assert.ok(body);
    const items = body.input as Array<Record<string, unknown>>;
    const injectedBlocks = items.filter(
      (item) =>
        item.type === 'user_input' &&
        Array.isArray(item.content) &&
        item.content.some((part) => (part as { type?: string }).type === 'image'),
    );
    // Even though newestData (500 bytes) > budget (300 bytes), call_new is always retained while call_old is pruned.
    assert.equal(injectedBlocks.length, 1);
    const parts = injectedBlocks[0].content as Array<{ type: string; text?: string; data?: string }>;
    assert.match(parts[0]?.text ?? '', /call_new/);
    assert.equal(parts[1]?.data, newestData);
  });

  it('forwards raw Uint8Array body untouched without calling JSON.parse when registry is empty and no model proxy rewrite is needed', async () => {
    const registry = new GoogleToolImageRegistry();
    const rawBody = new TextEncoder().encode(
      JSON.stringify({ model: 'gemini-4-neon', input: [{ type: 'user_input', content: 'hello' }] }),
    );

    let forwardedBody: RequestInit['body'] | undefined;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      resolveRequestedModel: () => 'gemini-4-neon',
      upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
        forwardedBody = init?.body;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const originalJsonParse = JSON.parse;
    let jsonParseCalls = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      jsonParseCalls += 1;
      return originalJsonParse(...args);
    }) as typeof JSON.parse;

    try {
      const res = await googleFetch(
        'https://generativelanguage.googleapis.com/v1beta/interactions',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: rawBody,
        },
      );
      assert.equal(res.status, 200);
    } finally {
      JSON.parse = originalJsonParse;
    }

    assert.equal(jsonParseCalls, 0);
    assert.equal(forwardedBody, rawBody);
  });

  it('aligns contextPruning.pruningMode with screenshotRetention.retentionMode unless explicitly overridden', async () => {
    const buildFiveTurnPayload = () => ({
      model: 'gemini-4-neon',
      input: Array.from({ length: 5 }, (_, idx) => {
        const turn = idx + 1;
        return [
          {
            type: 'user_input',
            content: [
              { type: 'text', text: `Turn ${turn}` },
              { type: 'image', mime_type: 'image/png', data: TINY_PNG },
            ],
          },
          {
            type: 'function_call',
            id: `c_${turn}`,
            name: 'hi0_execute',
            arguments: { turn },
          },
          {
            type: 'function_result',
            call_id: `c_${turn}`,
            name: 'hi0_execute',
            result: { content: 'A'.repeat(6_000) },
            is_error: false,
          },
          {
            type: 'model_output',
            content: [{ type: 'text', text: `Reply ${turn}` }],
          },
        ];
      }).flat(),
    });

    const runWithOptions = async (opts: {
      screenshotRetention?: { retentionMode?: 'epoch' | 'sliding' };
      contextPruning?: { pruningMode?: 'epoch' | 'sliding'; keepRecentTurns?: number };
    }) => {
      const registry = new GoogleToolImageRegistry();
      let captured: Array<Record<string, unknown>> | null = null;
      const googleFetch = createGoogleInteractionsFetch({
        registry,
        ...opts,
        upstreamFetch: async (_url: string | URL | Request, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            input: Array<Record<string, unknown>>;
          };
          captured = parsed.input;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        body: JSON.stringify(buildFiveTurnPayload()),
      });
      assert.ok(captured);
      const firstUser = (captured as Array<{ content?: Array<{ type?: string }> }>)[0];
      return firstUser?.content?.[1]?.type;
    };

    // Default (epoch): 5 turns with keepRecentTurns=3 -> prunedTurnCount=0 -> turn 1 image stays intact.
    assert.equal(await runWithOptions({}), 'image');

    // screenshotRetention.retentionMode='sliding' aligns contextPruning to sliding -> turn 1 image is stripped to text placeholder.
    assert.equal(
      await runWithOptions({ screenshotRetention: { retentionMode: 'sliding' } }),
      'text',
    );

    // Explicit contextPruning.pruningMode='epoch' overrides screenshotRetention.retentionMode='sliding'.
    assert.equal(
      await runWithOptions({
        screenshotRetention: { retentionMode: 'sliding' },
        contextPruning: { pruningMode: 'epoch', keepRecentTurns: 3 },
      }),
      'image',
    );
  });
});
