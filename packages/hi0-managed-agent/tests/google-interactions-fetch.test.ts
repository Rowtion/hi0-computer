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

    // Only the newest 3 tool results (`call_3`, `call_4`, `call_5`) carry inline images
    assert.equal(injectedBlocks.length, 3);
    const firstInjectedText =
      (injectedBlocks[0].content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
    const lastInjectedImg = (
      injectedBlocks[2].content as Array<{ type: string; mime_type?: string; data?: string }>
    )[1];
    assert.match(firstInjectedText, /call_3/);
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
});
