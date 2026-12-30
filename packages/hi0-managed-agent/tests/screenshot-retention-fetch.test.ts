import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatOmittedToolScreenshotsPlaceholder } from '../src/screenshot-retention.js';
import {
  createScreenshotRetentionFetch,
  pruneWirePayloadScreenshots,
} from '../src/screenshot-retention-fetch.js';

function makeBase64(length: number, fillChar = 'A'): string {
  return fillChar.repeat(length);
}

function makeDataUrl(base64: string, mimeType = 'image/png'): string {
  return `data:${mimeType};base64,${base64}`;
}

function buildOpenAiChatPayload(
  toolSteps: number,
  options: {
    imageBytes?: number | ((step: number) => number);
    imagesPerStep?: number;
    includeUserImage?: boolean;
  } = {},
): Record<string, unknown> {
  const messages: unknown[] = [
    {
      role: 'user',
      content: options.includeUserImage
        ? [
            { type: 'text', text: 'Inspect this user screenshot' },
            {
              type: 'image_url',
              image_url: { url: makeDataUrl(makeBase64(256, 'U')) },
            },
          ]
        : 'Run visual inspection',
    },
  ];

  const imagesPerStep = options.imagesPerStep ?? 1;
  for (let step = 1; step <= toolSteps; step += 1) {
    const size =
      typeof options.imageBytes === 'function'
        ? options.imageBytes(step)
        : (options.imageBytes ?? 128);
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: `call_${step}`,
          type: 'function',
          function: { name: 'screenshot', arguments: '{}' },
        },
      ],
    });
    const content: unknown[] = [
      { type: 'text', text: `step-${step}-result` },
    ];
    for (let imgIdx = 0; imgIdx < imagesPerStep; imgIdx += 1) {
      content.push({
        type: 'image_url',
        image_url: { url: makeDataUrl(makeBase64(size, String(step % 10))) },
      });
    }
    messages.push({
      role: 'tool',
      tool_call_id: `call_${step}`,
      name: 'screenshot',
      content,
    });
  }

  return {
    model: 'gpt-5',
    stream: true,
    messages,
  };
}

function buildResponsesApiPayload(
  toolSteps: number,
  options: {
    imageBytes?: number | ((step: number) => number);
    imagesPerStep?: number;
    includeUserImage?: boolean;
    model?: string;
  } = {},
): Record<string, unknown> {
  const input: unknown[] = [
    {
      role: 'user',
      content: options.includeUserImage
        ? [
            { type: 'input_text', text: 'User uploaded image' },
            {
              type: 'input_image',
              detail: 'auto',
              image_url: makeDataUrl(makeBase64(256, 'U')),
            },
          ]
        : [{ type: 'input_text', text: 'Run visual inspection' }],
    },
  ];

  const imagesPerStep = options.imagesPerStep ?? 1;
  for (let step = 1; step <= toolSteps; step += 1) {
    const size =
      typeof options.imageBytes === 'function'
        ? options.imageBytes(step)
        : (options.imageBytes ?? 128);
    input.push({
      type: 'function_call',
      call_id: `call_${step}`,
      name: 'screenshot',
      arguments: '{}',
    });
    const output: unknown[] = [
      { type: 'input_text', text: `step-${step}-output` },
    ];
    for (let imgIdx = 0; imgIdx < imagesPerStep; imgIdx += 1) {
      output.push({
        type: 'input_image',
        detail: 'auto',
        image_url: makeDataUrl(makeBase64(size, String(step % 10))),
      });
    }
    input.push({
      type: 'function_call_output',
      call_id: `call_${step}`,
      output,
    });
  }

  return {
    model: options.model ?? 'gpt-5.3-codex',
    store: false,
    stream: true,
    input,
  };
}

function buildGatewayPayload(
  toolSteps: number,
  options: {
    imageBytes?: number | ((step: number) => number);
    imagesPerStep?: number;
    includeUserImage?: boolean;
    includeNonImageFile?: boolean;
    mediaPartStyle?: 'media' | 'image-data' | 'file' | 'file-wrapped';
  } = {},
): Record<string, unknown> {
  const prompt: unknown[] = [
    {
      role: 'user',
      content: options.includeUserImage
        ? [
            { type: 'text', text: 'User uploaded image' },
            {
              type: 'file',
              mediaType: 'image/png',
              data: { type: 'data', data: makeBase64(256, 'U') },
            },
          ]
        : [{ type: 'text', text: 'Run visual inspection' }],
    },
  ];

  const imagesPerStep = options.imagesPerStep ?? 1;
  const style = options.mediaPartStyle ?? 'media';

  for (let step = 1; step <= toolSteps; step += 1) {
    const size =
      typeof options.imageBytes === 'function'
        ? options.imageBytes(step)
        : (options.imageBytes ?? 128);
    prompt.push({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: `call_${step}`,
          toolName: 'screenshot',
          input: {},
        },
      ],
    });

    const value: unknown[] = [{ type: 'text', text: `step-${step}-gateway` }];
    if (options.includeNonImageFile) {
      value.push({
        type: 'file',
        mediaType: 'application/pdf',
        data: 'JVBERi0xLjQ=',
      });
    }
    for (let imgIdx = 0; imgIdx < imagesPerStep; imgIdx += 1) {
      const b64 = makeBase64(size, String(step % 10));
      if (style === 'media') {
        value.push({ type: 'media', mediaType: 'image/png', data: b64 });
      } else if (style === 'image-data') {
        value.push({ type: 'image-data', mediaType: 'image/png', data: b64 });
      } else if (style === 'file') {
        value.push({ type: 'file', mediaType: 'image/png', data: b64 });
      } else {
        value.push({
          type: 'file',
          mediaType: 'image/png',
          data: { type: 'data', data: b64 },
        });
      }
    }

    prompt.push({
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: `call_${step}`,
          toolName: 'screenshot',
          output: {
            type: 'content',
            value,
          },
        },
      ],
    });
  }

  return {
    prompt,
    tools: [],
  };
}

describe('pruneWirePayloadScreenshots', () => {
  describe('OpenAI Chat Completions (messages array)', () => {
    it('enforces epoch-based retention (5 groups) with byte-identical prefixes within each epoch', () => {
      // Steps 1..5: unmodified (all in epoch 1)
      const step5Payload = buildOpenAiChatPayload(5, { includeUserImage: true });
      const step5Result = pruneWirePayloadScreenshots(step5Payload);
      assert.equal(step5Result.modified, false);
      assert.equal(step5Result.payload, step5Payload);

      // Step 6: epoch 2 starts -> steps 1..5 omitted, step 6 kept
      const step6Payload = buildOpenAiChatPayload(6, { includeUserImage: true });
      const step6Snapshot = JSON.stringify(step6Payload);
      const step6Result = pruneWirePayloadScreenshots(step6Payload);
      assert.equal(step6Result.modified, true);
      // Caller input must not be mutated
      assert.equal(JSON.stringify(step6Payload), step6Snapshot);

      const step6Messages = step6Result.payload.messages as Array<Record<string, unknown>>;
      // Genuine user image at index 0 is preserved
      const userParts = step6Messages[0]!.content as Array<Record<string, unknown>>;
      assert.equal(userParts.some((p) => p.type === 'image_url'), true);

      const toolMessages6 = step6Messages.filter((m) => m.role === 'tool');
      assert.equal(toolMessages6.length, 6);
      for (let i = 0; i < 5; i += 1) {
        assert.equal(toolMessages6[i]!.tool_call_id, `call_${i + 1}`);
        const content = toolMessages6[i]!.content as Array<Record<string, unknown>>;
        assert.deepEqual(content, [
          { type: 'text', text: `step-${i + 1}-result` },
          { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
      }
      // Step 6 retains its screenshot
      const keptContent = toolMessages6[5]!.content as Array<Record<string, unknown>>;
      assert.equal(keptContent.some((p) => p.type === 'image_url'), true);

      // Step 7..10: steps 1..5 prefix remains byte-identical across steps 6..10
      const step10Result = pruneWirePayloadScreenshots(
        buildOpenAiChatPayload(10, { includeUserImage: true }),
      );
      assert.equal(step10Result.modified, true);
      const step10Messages = step10Result.payload.messages as Array<Record<string, unknown>>;
      assert.equal(
        JSON.stringify(step10Messages.slice(0, step6Messages.length)),
        JSON.stringify(step6Messages),
      );
      const toolMessages10 = step10Messages.filter((m) => m.role === 'tool');
      const retainedSteps = toolMessages10
        .map((m, idx) =>
          (m.content as Array<Record<string, unknown>>).some((p) => p.type === 'image_url')
            ? idx + 1
            : null,
        )
        .filter((n): n is number => n !== null);
      assert.deepEqual(retainedSteps, [6, 7, 8, 9, 10]);
    });

    it('emits plural placeholder for multi-image tool messages and always retains newest oversized screenshot', () => {
      const MIB = 1024 * 1024;
      const payload = buildOpenAiChatPayload(2, {
        imagesPerStep: 2,
        imageBytes: (step) => (step === 1 ? 1024 : 4 * MIB), // step 2 has 2 * 4 MiB = 8 MiB > 6 MiB
      });
      const result = pruneWirePayloadScreenshots(payload);
      assert.equal(result.modified, true);
      const toolMsgs = (result.payload.messages as Array<Record<string, unknown>>).filter(
        (m) => m.role === 'tool',
      );
      assert.deepEqual(toolMsgs[0]!.content, [
        { type: 'text', text: 'step-1-result' },
        { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(2) },
      ]);
      // Newest oversized group is always retained
      const keptImages = (toolMsgs[1]!.content as Array<Record<string, unknown>>).filter(
        (p) => p.type === 'image_url',
      );
      assert.equal(keptImages.length, 2);
    });

    it('prunes libfx synthetic tool-image follow-up user messages while preserving genuine user images', () => {
      const messages: unknown[] = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Here is my desktop' },
            { type: 'image_url', image_url: { url: makeDataUrl(makeBase64(128, 'U')) } },
          ],
        },
      ];
      for (let step = 1; step <= 6; step += 1) {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: `call_${step}`, type: 'function', function: { name: 'snap', arguments: '{}' } },
          ],
        });
        messages.push({
          role: 'tool',
          tool_call_id: `call_${step}`,
          content: JSON.stringify({ ok: true, step }),
        });
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: 'The tool "snap" returned 1 image(s).' },
            { type: 'image_url', image_url: { url: makeDataUrl(makeBase64(128, String(step))) } },
          ],
        });
      }
      // Genuine follow-up user message with image after a tool turn
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Now look at this file I attached' },
          { type: 'image_url', image_url: { url: makeDataUrl(makeBase64(128, 'Z')) } },
        ],
      });

      const result = pruneWirePayloadScreenshots({ model: 'gpt-5', messages });
      assert.equal(result.modified, true);
      const out = result.payload.messages as Array<Record<string, unknown>>;

      // Genuine user images at first and last positions are untouched
      assert.equal(
        (out[0]!.content as Array<Record<string, unknown>>).some((p) => p.type === 'image_url'),
        true,
      );
      assert.equal(
        (out[out.length - 1]!.content as Array<Record<string, unknown>>).some(
          (p) => p.type === 'image_url',
        ),
        true,
      );

      // Synthetic tool-image messages 1..5 are pruned, step 6 is retained
      const syntheticUsers = out.filter(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          (m.content as Array<Record<string, unknown>>).some(
            (p) => p.type === 'text' && p.text === 'The tool "snap" returned 1 image(s).',
          ),
      );
      assert.equal(syntheticUsers.length, 6);
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(syntheticUsers[i]!.content, [
          { type: 'text', text: 'The tool "snap" returned 1 image(s).' },
          { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
      }
      assert.equal(
        (syntheticUsers[5]!.content as Array<Record<string, unknown>>).some(
          (p) => p.type === 'image_url',
        ),
        true,
      );
    });
  });

  describe('OpenAI Responses API (Codex and Grok input array)', () => {
    it('enforces epoch-based retention on function_call_output items and preserves call_id and user images', () => {
      const payload = buildResponsesApiPayload(7, {
        model: 'grok-4',
        includeUserImage: true,
      });
      const result = pruneWirePayloadScreenshots(payload);
      assert.equal(result.modified, true);

      const inputItems = result.payload.input as Array<Record<string, unknown>>;
      // User image at index 0 preserved
      assert.equal(
        (inputItems[0]!.content as Array<Record<string, unknown>>).some(
          (p) => p.type === 'input_image',
        ),
        true,
      );

      const outputs = inputItems.filter((item) => item.type === 'function_call_output');
      assert.equal(outputs.length, 7);
      for (let i = 0; i < 5; i += 1) {
        assert.equal(outputs[i]!.call_id, `call_${i + 1}`);
        assert.deepEqual(outputs[i]!.output, [
          { type: 'input_text', text: `step-${i + 1}-output` },
          { type: 'input_text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
      }
      for (let i = 5; i < 7; i += 1) {
        assert.equal(
          (outputs[i]!.output as Array<Record<string, unknown>>).some(
            (p) => p.type === 'input_image',
          ),
          true,
        );
      }
    });

    it('always retains newest oversized Responses API screenshot group', () => {
      const MIB = 1024 * 1024;
      const payload = buildResponsesApiPayload(2, {
        imageBytes: (step) => (step === 1 ? 512 : 7 * MIB),
      });
      const result = pruneWirePayloadScreenshots(payload);
      assert.equal(result.modified, true);
      const outputs = (result.payload.input as Array<Record<string, unknown>>).filter(
        (item) => item.type === 'function_call_output',
      );
      assert.deepEqual(outputs[0]!.output, [
        { type: 'input_text', text: 'step-1-output' },
        { type: 'input_text', text: formatOmittedToolScreenshotsPlaceholder(1) },
      ]);
      assert.equal(
        (outputs[1]!.output as Array<Record<string, unknown>>).some(
          (p) => p.type === 'input_image',
        ),
        true,
      );
    });
  });

  describe('Vercel AI Gateway (prompt array)', () => {
    it('enforces epoch-based retention on tool-result media parts while preserving text, non-image files, toolCallId, and user images', () => {
      for (const style of ['media', 'image-data', 'file', 'file-wrapped'] as const) {
        const payload = buildGatewayPayload(6, {
          includeUserImage: true,
          includeNonImageFile: true,
          mediaPartStyle: style,
        });
        const result = pruneWirePayloadScreenshots(payload);
        assert.equal(result.modified, true, `expected modification for style=${style}`);

        const prompt = result.payload.prompt as Array<Record<string, unknown>>;
        // Genuine user image at index 0 is preserved
        assert.equal(
          (prompt[0]!.content as Array<Record<string, unknown>>).some((p) => p.type === 'file'),
          true,
        );

        const toolMsgs = prompt.filter((m) => m.role === 'tool');
        assert.equal(toolMsgs.length, 6);
        for (let i = 0; i < 5; i += 1) {
          const toolResult = (toolMsgs[i]!.content as Array<Record<string, unknown>>)[0]!;
          assert.equal(toolResult.toolCallId, `call_${i + 1}`);
          assert.equal(toolResult.toolName, 'screenshot');
          const output = toolResult.output as Record<string, unknown>;
          assert.deepEqual(output.value, [
            { type: 'text', text: `step-${i + 1}-gateway` },
            { type: 'file', mediaType: 'application/pdf', data: 'JVBERi0xLjQ=' },
            { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
          ]);
        }
        // Step 6 retains its image part
        const keptResult = (toolMsgs[5]!.content as Array<Record<string, unknown>>)[0]!;
        const keptValue = (keptResult.output as Record<string, unknown>).value as Array<
          Record<string, unknown>
        >;
        assert.equal(keptValue.length, 3);
        assert.equal(
          keptValue.some((p) => p.type !== 'text' && p.mediaType === 'image/png'),
          true,
        );
      }
    });

    it('prunes libfx gateway synthetic follow-up user messages with wrapped file data', () => {
      const prompt: unknown[] = [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Inspect app' }],
        },
      ];
      for (let step = 1; step <= 6; step += 1) {
        prompt.push({
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: `call_${step}`, toolName: 'snap', input: {} },
          ],
        });
        prompt.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: `call_${step}`,
              toolName: 'snap',
              output: { type: 'content', value: [{ type: 'text', text: `ok-${step}` }] },
            },
          ],
        });
        prompt.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from the tool result.' },
            {
              type: 'file',
              mediaType: 'image/png',
              data: { type: 'data', data: makeBase64(128, String(step)) },
            },
          ],
        });
      }

      const result = pruneWirePayloadScreenshots({ prompt });
      assert.equal(result.modified, true);
      const outPrompt = result.payload.prompt as Array<Record<string, unknown>>;
      const syntheticUsers = outPrompt.filter(
        (m) =>
          m.role === 'user' &&
          Array.isArray(m.content) &&
          (m.content as Array<Record<string, unknown>>).some(
            (p) => p.type === 'text' && p.text === 'Attached image(s) from the tool result.',
          ),
      );
      assert.equal(syntheticUsers.length, 6);
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(syntheticUsers[i]!.content, [
          { type: 'text', text: 'Attached image(s) from the tool result.' },
          { type: 'text', text: formatOmittedToolScreenshotsPlaceholder(1) },
        ]);
      }
      assert.equal(
        (syntheticUsers[5]!.content as Array<Record<string, unknown>>).some(
          (p) => p.type === 'file',
        ),
        true,
      );
    });
  });
});

describe('createScreenshotRetentionFetch', () => {
  it('rewrites Uint8Array POST bodies and strips content-length header when screenshots are pruned', async () => {
    let capturedInit: RequestInit | undefined;
    const wrapped = createScreenshotRetentionFetch({
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        capturedInit = init;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const rawBytes = new TextEncoder().encode(JSON.stringify(buildOpenAiChatPayload(6)));
    await wrapped('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(rawBytes.byteLength),
        Authorization: 'Bearer sk-test',
      },
      body: rawBytes,
    });

    assert.ok(capturedInit);
    assert.equal(typeof capturedInit.body, 'string');
    const headers = new Headers(capturedInit.headers);
    assert.equal(headers.has('content-length'), false);
    assert.equal(headers.get('authorization'), 'Bearer sk-test');
    assert.equal(headers.get('content-type'), 'application/json');

    const parsed = JSON.parse(capturedInit.body as string) as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 6);
    assert.equal(
      toolMsgs[0]!.content.some(
        (p) => p.text === formatOmittedToolScreenshotsPlaceholder(1),
      ),
      true,
    );
    assert.equal(
      toolMsgs[5]!.content.some((p) => p.type === 'image_url'),
      true,
    );
  });

  it('forwards original init and body untouched when no pruning is needed', async () => {
    let capturedBody: RequestInit['body'];
    let capturedHeaders: RequestInit['headers'];
    const wrapped = createScreenshotRetentionFetch({
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        capturedBody = init?.body;
        capturedHeaders = init?.headers;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const rawBytes = new TextEncoder().encode(JSON.stringify(buildOpenAiChatPayload(3)));
    const headers = {
      'content-type': 'application/json',
      'content-length': String(rawBytes.byteLength),
    };
    await wrapped('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers,
      body: rawBytes,
    });

    assert.equal(capturedBody, rawBytes);
    assert.equal(capturedHeaders, headers);
  });

  it('fails open and forwards unchanged on GET requests, non-JSON bodies, invalid JSON, and unrecognized payloads', async () => {
    const seen: Array<{ input: string; init: RequestInit | undefined }> = [];
    const wrapped = createScreenshotRetentionFetch({
      upstreamFetch: async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({ input: String(input), init });
        return new Response('ok', { status: 200 });
      },
    });

    // 1. Explicit GET
    const getInit: RequestInit = { method: 'GET', headers: { accept: 'application/json' } };
    await wrapped('https://chatgpt.com/backend-api/codex/models', getInit);
    assert.equal(seen[0]!.init?.method, getInit.method);
    assert.equal(seen[0]!.init?.headers, getInit.headers);
    assert.equal(seen[0]!.init?.body, undefined);

    // 2. Implicit GET (omitted method)
    const defaultInit: RequestInit = { headers: { accept: 'application/json' } };
    await wrapped('https://ai-gateway.vercel.sh/v4/ai/models', defaultInit);
    assert.equal(seen[1]!.init?.method, undefined);
    assert.equal(seen[1]!.init?.headers, defaultInit.headers);
    assert.equal(seen[1]!.init?.body, undefined);

    // 3. Plain-text non-JSON POST
    const plainInit: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'content-length': '11' },
      body: 'hello world',
    };
    await wrapped('https://example.invalid/upload', plainInit);
    assert.equal(seen[2]!.init?.headers, plainInit.headers);
    assert.equal(seen[2]!.init?.body, plainInit.body);

    // 4. Invalid JSON POST
    const invalidJsonInit: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '12' },
      body: '{"broken": }',
    };
    await wrapped('https://example.invalid/v1/chat/completions', invalidJsonInit);
    assert.equal(seen[3]!.init?.headers, invalidJsonInit.headers);
    assert.equal(seen[3]!.init?.body, invalidJsonInit.body);

    // 5. Unrecognized JSON payload shape
    const unknownPayloadInit: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '15' },
      body: JSON.stringify({ ping: 'pong' }),
    };
    await wrapped('https://example.invalid/v1/other', unknownPayloadInit);
    assert.equal(seen[4]!.init?.headers, unknownPayloadInit.headers);
    assert.equal(seen[4]!.init?.body, unknownPayloadInit.body);
  });
});
