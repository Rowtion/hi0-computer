import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeJsonSliceFingerprint,
  scanOpenAiChatRequestJson,
} from '../src/anthropic-json-span.js';
import {
  createAnthropicMessagesFetch,
  translateOpenAIChatToAnthropicMessages,
} from '../src/anthropic-messages-fetch.js';

const encoder = new TextEncoder();

function makeMinimalAnthropicJsonResponse(id: string, text: string): Response {
  return new Response(
    JSON.stringify({
      id,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

describe('anthropic-json-span RFC 8259 scanner', () => {
  it('locates exact raw spans for messages elements and tools with nested brackets, escapes, and non-standard whitespace', () => {
    const raw =
      '\r\n\t{ \n' +
      '  "model" : "claude-sonnet-5-5",\r\n' +
      '  "temperature": -0.25e+1,\n' +
      '  "max_tokens": 4096,\n' +
      '  "stream": true,\n' +
      '  "m\\u0065ssages": [\n' +
      '    {"role":"system","content":"Quote: \\"hi\\" \\\\ slash:\\/ ctrl:\\b\\f\\n\\r\\t brackets:{[()]} unicode:\\u0041\\uD83D\\uDE80"},\r\n' +
      '    {\t"role": "user", "content": [{"type":"text","text":"hello [world] {ok}"}] }\n' +
      '  ],\n' +
      '  "to\\u006fls": [ {"type":"function","function":{"name":"ping","parameters":{"type":"object","properties":{"x":{"type":"number"}}}}} ]\n' +
      '}\t\n';

    const scanned = scanOpenAiChatRequestJson(raw);
    assert.ok(scanned, 'expected valid JSON to scan cleanly');
    assert.equal(scanned.topLevelFields.model, 'claude-sonnet-5-5');
    assert.equal(scanned.topLevelFields.temperature, -2.5);
    assert.equal(scanned.topLevelFields.max_tokens, 4096);
    assert.equal(scanned.topLevelFields.stream, true);
    assert.equal(scanned.messageSpans.length, 2);

    const parsedFull = JSON.parse(raw) as {
      messages: unknown[];
      tools: unknown[];
    };
    assert.deepEqual(
      JSON.parse(raw.slice(scanned.messageSpans[0].start, scanned.messageSpans[0].end)),
      parsedFull.messages[0],
    );
    assert.deepEqual(
      JSON.parse(raw.slice(scanned.messageSpans[1].start, scanned.messageSpans[1].end)),
      parsedFull.messages[1],
    );
    assert.ok(scanned.toolsSpan);
    assert.deepEqual(
      JSON.parse(raw.slice(scanned.toolsSpan.start, scanned.toolsSpan.end)),
      parsedFull.tools,
    );
  });

  it('handles empty object, empty arrays, and null tools cleanly', () => {
    const empty = scanOpenAiChatRequestJson('{}');
    assert.ok(empty);
    assert.deepEqual(empty.topLevelFields, {});
    assert.deepEqual(empty.messageSpans, []);
    assert.equal(empty.toolsSpan, null);

    const emptyArrays = scanOpenAiChatRequestJson('{"model":"m","messages":[],"tools":[]}');
    assert.ok(emptyArrays);
    assert.deepEqual(emptyArrays.messageSpans, []);
    assert.ok(emptyArrays.toolsSpan);
    assert.equal(
      '{"model":"m","messages":[],"tools":[]}'.slice(
        emptyArrays.toolsSpan.start,
        emptyArrays.toolsSpan.end,
      ),
      '[]',
    );

    const nullTools = scanOpenAiChatRequestJson('{"model":"m","messages":[],"tools":null}');
    assert.ok(nullTools);
    assert.equal(nullTools.toolsSpan, null);
  });

  it('returns null (triggering full JSON.parse fallback) on malformed or unusual inputs', () => {
    const fallbackCases = [
      '',
      '[]',
      '"hello"',
      '123',
      'null',
      '{"a":1} trailing',
      '{"a":1,}',
      '{"messages":[1,]}',
      '{"messages":"not-an-array"}',
      '{"tools":"not-an-array"}',
      '{"messages":[],"messages":[]}',
      '{"tools":[],"tools":[]}',
      '{"__proto__":{},"messages":[]}',
      '{"a":"unterminated}',
      '{"a":"bad\\escape"}',
      '{"a":"bad\\u123"}',
      '{"a":"bad\\u123g"}',
      '{"a":"raw\nnewline"}',
      '{"a":"ctrl\x01char"}',
      '{"a":01}',
      '{"a":1.}',
      '{"a":1e}',
      '{"a":1e+}',
      '{"a":-}',
      '{"a":+1}',
      '{"a":tru}',
      '{"a":fals}',
      '{"a":nul}',
    ];

    for (const input of fallbackCases) {
      assert.equal(
        scanOpenAiChatRequestJson(input),
        null,
        `expected null fallback for input: ${JSON.stringify(input)}`,
      );
    }
  });

  it('produces distinct compact SHA-256 fingerprints with length prefix', () => {
    const fp1 = computeJsonSliceFingerprint('{"role":"user","content":"a"}');
    const fp2 = computeJsonSliceFingerprint('{"role":"user","content":"b"}');
    const fp1Again = computeJsonSliceFingerprint('{"role":"user","content":"a"}');
    assert.equal(fp1, fp1Again);
    assert.notEqual(fp1, fp2);
    assert.ok(fp1.startsWith('29:'));
    assert.ok(fp1.length < 64);
  });
});

describe('raw JSON slice cache keys in createAnthropicMessagesFetch', () => {
  it('skips JSON.parse on unchanged base64 message slots and skips JSON.stringify/JSON.parse on unchanged tools', async () => {
    const capturedBodies: string[] = [];
    const bridge = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') capturedBodies.push(init.body);
        return makeMinimalAnthropicJsonResponse(`msg_${capturedBodies.length}`, 'ok');
      },
    });

    const largeBase64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(2048); // ~73 KiB
    const tools = [
      {
        type: 'function',
        function: {
          name: 'hi0_click',
          description: 'Click at x,y coordinates',
          parameters: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
            },
            required: ['x', 'y'],
          },
        },
      },
    ];
    const baseHistory: Array<Record<string, unknown>> = [
      { role: 'system', content: 'You are a visual agent.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect this screenshot' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${largeBase64}` } },
        ],
      },
    ];

    const step1Body = JSON.stringify({
      model: 'claude-sonnet-5-5',
      stream: false,
      tools,
      messages: baseHistory,
    });
    const res1 = await bridge('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: step1Body,
    });
    assert.equal(res1.status, 200);
    await res1.text();

    // Prepare step 2 with unchanged system, unchanged large-image user message, unchanged tools, plus one new message
    const step2Body = JSON.stringify({
      model: 'claude-sonnet-5-5',
      stream: false,
      tools,
      messages: [
        ...baseHistory,
        { role: 'assistant', content: 'I see the screen.' },
        { role: 'user', content: 'Click the submit button.' },
      ],
    });

    const origParse = JSON.parse;
    const origStringify = JSON.stringify;
    const parsedSlices: string[] = [];
    const stringifiedValues: unknown[] = [];

    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      parsedSlices.push(text);
      return origParse.call(JSON, text, reviver);
    }) as typeof JSON.parse;

    JSON.stringify = ((
      value: unknown,
      replacer?: ((this: unknown, key: string, value: unknown) => unknown) | (number | string)[] | null,
      space?: string | number,
    ) => {
      stringifiedValues.push(value);
      return origStringify.call(JSON, value, replacer as never, space);
    }) as typeof JSON.stringify;

    try {
      const res2 = await bridge('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: step2Body,
      });
      assert.equal(res2.status, 200);
      await res2.text();
    } finally {
      JSON.parse = origParse;
      JSON.stringify = origStringify;
    }

    // Verify neither the large base64 message nor the tools array was passed to JSON.parse on step 2
    assert.equal(
      parsedSlices.some((s) => s.includes(largeBase64.slice(0, 64))),
      false,
      'unchanged base64 message slot must not be JSON.parsed on cache hit',
    );
    assert.equal(
      parsedSlices.some((s) => s.includes('hi0_click')),
      false,
      'unchanged tools slice must not be JSON.parsed on cache hit',
    );
    // Verify JSON.stringify was never called on the tools array (only on the final Anthropic request body and response)
    assert.equal(
      stringifiedValues.some((v) => Array.isArray(v)),
      false,
      'unchanged tools must not be JSON.stringified for cache lookup',
    );

    // Verify exact byte-for-byte parity against uncached direct translation
    const expectedStep2 = translateOpenAIChatToAnthropicMessages(
      JSON.parse(step2Body) as Record<string, unknown>,
      { isOfficialAnthropic: true },
    );
    assert.equal(capturedBodies[1], JSON.stringify(expectedStep2.body));
  });

  it('handles tool screenshot omitImages eviction transition cleanly and re-caches on subsequent steps', async () => {
    const capturedBodies: string[] = [];
    const retention = { maxInlineToolScreenshots: 1, retentionMode: 'sliding' as const };
    const bridge = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      screenshotRetention: retention,
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') capturedBodies.push(init.body);
        return makeMinimalAnthropicJsonResponse(`msg_ev_${capturedBodies.length}`, 'ok');
      },
    });

    const img1 = 'A'.repeat(2048);
    const img2 = 'B'.repeat(2048);
    const history: Array<Record<string, unknown>> = [
      { role: 'user', content: 'start' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'toolu_1', type: 'function', function: { name: 'shot', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'toolu_1',
        content: [
          { type: 'text', text: 'shot 1' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${img1}` } },
        ],
      },
    ];

    // Step 1: img1 is retained
    const body1 = JSON.stringify({ model: 'claude-sonnet-5-5', stream: false, messages: history });
    await (
      await bridge('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        body: body1,
      })
    ).text();

    // Step 2: img2 added -> img1 transitions from omitImages=false to omitImages=true
    history.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'toolu_2', type: 'function', function: { name: 'shot', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'toolu_2',
        content: [
          { type: 'text', text: 'shot 2' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${img2}` } },
        ],
      },
    );
    const body2 = JSON.stringify({ model: 'claude-sonnet-5-5', stream: false, messages: history });
    await (
      await bridge('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        body: body2,
      })
    ).text();

    const expected2 = translateOpenAIChatToAnthropicMessages(
      JSON.parse(body2) as Record<string, unknown>,
      { isOfficialAnthropic: true, screenshotRetention: retention },
    );
    assert.equal(capturedBodies[1], JSON.stringify(expected2.body));

    // Step 3: append user message; neither img1 (now cached with omitImages=true) nor img2 (omitImages=false) should be JSON.parsed
    history.push({ role: 'user', content: 'done?' });
    const body3 = JSON.stringify({ model: 'claude-sonnet-5-5', stream: false, messages: history });

    const origParse = JSON.parse;
    const parsedOnStep3: string[] = [];
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      parsedOnStep3.push(text);
      return origParse.call(JSON, text, reviver);
    }) as typeof JSON.parse;
    try {
      await (
        await bridge('https://api.anthropic.com/v1/chat/completions', {
          method: 'POST',
          body: body3,
        })
      ).text();
    } finally {
      JSON.parse = origParse;
    }

    assert.equal(
      parsedOnStep3.some((s) => s.includes(img1.slice(0, 64)) || s.includes(img2.slice(0, 64))),
      false,
      'evicted and retained tool screenshots should both hit cache without JSON.parse on step 3',
    );
    const expected3 = translateOpenAIChatToAnthropicMessages(
      JSON.parse(body3) as Record<string, unknown>,
      { isOfficialAnthropic: true, screenshotRetention: retention },
    );
    assert.equal(capturedBodies[2], JSON.stringify(expected3.body));
  });

  it('falls back safely to full JSON.parse on unusual valid JSON (e.g. duplicate messages key)', async () => {
    const capturedBodies: string[] = [];
    const bridge = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') capturedBodies.push(init.body);
        return makeMinimalAnthropicJsonResponse('msg_fallback', 'ok');
      },
    });

    // Valid JSON with duplicate "messages" key (last wins in JSON.parse)
    const unusualBody =
      '{"model":"claude-sonnet-5-5","stream":false,"messages":[{"role":"user","content":"first"}],"messages":[{"role":"user","content":"second"}]}';
    const res = await bridge('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      body: unusualBody,
    });
    assert.equal(res.status, 200);
    await res.text();

    const expected = translateOpenAIChatToAnthropicMessages(
      JSON.parse(unusualBody) as Record<string, unknown>,
      { isOfficialAnthropic: true },
    );
    assert.equal(capturedBodies[0], JSON.stringify(expected.body));
    assert.ok(capturedBodies[0].includes('second'));
    assert.ok(!capturedBodies[0].includes('first'));
  });
});

describe('cursor-based SSE drainLines in createAnthropicMessagesFetch', () => {
  async function runStreamedSse(chunks: Uint8Array[]): Promise<Array<Record<string, unknown>>> {
    const bridge = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      upstreamFetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          }),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          },
        ),
    });

    const res = await bridge('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'stream test' }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const events: Array<Record<string, unknown>> = [];
    for (const block of text.split('\n\n')) {
      const trimmed = block.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice('data:'.length).trim();
      if (payload === '[DONE]') continue;
      events.push(JSON.parse(payload) as Record<string, unknown>);
    }
    return events;
  }

  it('parses a large multi-line SSE chunk cleanly in a single pass', async () => {
    const parts: string[] = [
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_multi',
          model: 'claude-sonnet-5-5',
          usage: { input_tokens: 12, output_tokens: 0 },
        },
      })}\n\n`,
      `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
    ];
    let expectedText = '';
    for (let i = 0; i < 60; i += 1) {
      const token = `tok_${i} `;
      expectedText += token;
      parts.push(
        `: keepalive comment ${i}\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: token },
          })}\n\n`,
      );
    }
    parts.push(
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":60}}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    );

    const events = await runStreamedSse([encoder.encode(parts.join(''))]);
    const combinedContent = events
      .map((ev) => {
        const choices = ev.choices as Array<{ delta?: { content?: string } }>;
        return choices?.[0]?.delta?.content ?? '';
      })
      .join('');
    assert.equal(combinedContent, expectedText);
  });

  it('handles CRLF endings including CR/LF split across chunk boundaries', async () => {
    const sse =
      `event: message_start\r\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'msg_crlf', model: 'claude-sonnet-5-5', usage: { input_tokens: 5, output_tokens: 0 } },
      })}\r\n\r\n` +
      `event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\r\n\r\n` +
      `event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"CRLF ok"}}\r\n\r\n` +
      `event: content_block_stop\r\ndata: {"type":"content_block_stop","index":0}\r\n\r\n` +
      `event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\r\n\r\n` +
      `event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n`;

    // Split right between every \r and \n!
    const chunks: Uint8Array[] = [];
    let start = 0;
    for (let i = 0; i < sse.length; i += 1) {
      if (sse[i] === '\r') {
        chunks.push(encoder.encode(sse.slice(start, i + 1)));
        start = i + 1;
      }
    }
    if (start < sse.length) {
      chunks.push(encoder.encode(sse.slice(start)));
    }

    const events = await runStreamedSse(chunks);
    const combinedContent = events
      .map((ev) => {
        const choices = ev.choices as Array<{ delta?: { content?: string } }>;
        return choices?.[0]?.delta?.content ?? '';
      })
      .join('');
    assert.equal(combinedContent, 'CRLF ok');
  });

  it('handles split multi-byte UTF-8 sequences and EOF flushing without trailing newline', async () => {
    const unicodeText = 'Hello 你好世界 🚀✨';
    // Intentionally omit trailing \n after the final message_stop data line (with trailing \r)
    const sse =
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'msg_utf8', model: 'claude-sonnet-5-5', usage: { input_tokens: 8, output_tokens: 0 } },
      })}\n\n` +
      `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: unicodeText },
      })}\n\n` +
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n` +
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n` +
      `event: message_stop\ndata: {"type":"message_stop"}\r`;

    const fullBytes = encoder.encode(sse);
    // Feed in 3-byte chunks so 4-byte emoji and 3-byte CJK chars are split across chunk boundaries
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < fullBytes.length; i += 3) {
      chunks.push(fullBytes.subarray(i, Math.min(i + 3, fullBytes.length)));
    }

    const events = await runStreamedSse(chunks);
    const combinedContent = events
      .map((ev) => {
        const choices = ev.choices as Array<{ delta?: { content?: string } }>;
        return choices?.[0]?.delta?.content ?? '';
      })
      .join('');
    assert.equal(combinedContent, unicodeText);
  });
});
