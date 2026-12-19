import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createGoogleInteractionsFetch,
  GoogleToolImageRegistry,
} from '../src/google-interactions-fetch.js';

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==';

describe('GoogleToolImageRegistry + createGoogleInteractionsFetch bridge', () => {
  it('injects omitted FxToolResult images after matching function_result items and caps inline history window', async () => {
    const registry = new GoogleToolImageRegistry(16);
    for (let i = 1; i <= 5; i += 1) {
      registry.record(`call_${i}`, [
        { type: 'image', mimeType: 'image/jpeg', data: `data:image/jpeg;base64,${TINY_PNG}` },
      ]);
    }

    let capturedBody: Record<string, unknown> | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      maxInlineToolResults: 3,
      upstreamFetch: async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    await googleFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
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
      }),
    });

    assert.ok(capturedBody);
    const items = capturedBody.input as Array<Record<string, unknown>>;
    const injectedBlocks = items.filter(
      (item) =>
        item.type === 'user_input' &&
        Array.isArray(item.content) &&
        item.content.some((part) => (part as { type?: string }).type === 'image'),
    );

    // Only the newest 3 tool results (`call_3`, `call_4`, `call_5`) carry inline images
    assert.equal(injectedBlocks.length, 3);
    const firstInjectedText = (
      (injectedBlocks[0].content as Array<{ type: string; text?: string }>)[0]?.text ?? ''
    );
    const lastInjectedImg = (
      (injectedBlocks[2].content as Array<{ type: string; mime_type?: string; data?: string }>)[1]
    );
    assert.match(firstInjectedText, /call_3/);
    assert.equal(lastInjectedImg.mime_type, 'image/jpeg');
    assert.equal(lastInjectedImg.data, TINY_PNG);
  });

  it('does not duplicate images if a future libfx version already attaches an image after function_result', async () => {
    const registry = new GoogleToolImageRegistry();
    registry.record('call_native', [{ type: 'image', mimeType: 'image/png', data: TINY_PNG }]);

    let capturedBody: Record<string, unknown> | null = null;
    const googleFetch = createGoogleInteractionsFetch({
      registry,
      upstreamFetch: async (_url, init) => {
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

    assert.ok(capturedBody);
    assert.equal((capturedBody.input as unknown[]).length, 2);
  });
});
