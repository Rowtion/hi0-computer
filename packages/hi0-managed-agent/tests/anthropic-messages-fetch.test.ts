import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { createFxAgent, memory, type FxToolResult } from 'libfx/node';
import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_HIGH_THINKING_BUDGET,
  ANTHROPIC_MEDIUM_THINKING_BUDGET,
  createAnthropicMessagesFetch,
  resolveAnthropicThinkingBudget,
  supportsAnthropicExtendedThinking,
  translateOpenAIChatToAnthropicMessages,
} from '../src/anthropic-messages-fetch.js';
import {
  createResilientFetch,
  LlmFetchTimeoutError,
  type ResilientFetchDiagnosticEvent,
} from '../src/resilient-fetch.js';
import { buildLibfxAgentOptionsAndSignature } from '../src/libfx-provider-builder.js';
import { GoogleToolImageRegistry } from '../src/google-interactions-fetch.js';
import { buildCustomProviderModelsMap } from '../src/providers.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

interface CapturedAnthropicRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function writeFragmentedSse(res: ServerResponse, events: Array<{ event: string; data: unknown }>): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const fullPayload = events
    .map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`)
    .join('');

  // Deliberately slice mid-frame across multiple writes to exercise chunked SSE line reassembly.
  const step = 37;
  for (let offset = 0; offset < fullPayload.length; offset += step) {
    res.write(fullPayload.slice(offset, offset + step));
  }
  res.end();
}

describe('anthropic-messages-fetch fidelity bridge with real libfx@0.0.20', () => {
  const serversToClose: Array<() => Promise<void>> = [];

  after(async () => {
    for (const closeFn of serversToClose) {
      await closeFn();
    }
  });

  it('detects extended thinking support and maps effort budgets accurately', () => {
    assert.equal(supportsAnthropicExtendedThinking('claude-sonnet-5-5'), true);
    assert.equal(supportsAnthropicExtendedThinking('claude-opus-5-5'), true);
    assert.equal(supportsAnthropicExtendedThinking('claude-haiku-5-5'), true);
    assert.equal(supportsAnthropicExtendedThinking('claude-fable-5-2'), true);
    assert.equal(supportsAnthropicExtendedThinking('claude-sonnet-4-6'), true);
    assert.equal(supportsAnthropicExtendedThinking('claude-2.1'), false);
    assert.equal(supportsAnthropicExtendedThinking('claude-instant-1.2'), false);
    assert.equal(supportsAnthropicExtendedThinking('gpt-6.3-astra'), false);

    assert.equal(resolveAnthropicThinkingBudget('claude-sonnet-5-5', 'low'), null);
    assert.equal(
      resolveAnthropicThinkingBudget('claude-sonnet-5-5', 'medium'),
      ANTHROPIC_MEDIUM_THINKING_BUDGET,
    );
    assert.equal(
      resolveAnthropicThinkingBudget('claude-sonnet-5-5', 'high'),
      ANTHROPIC_HIGH_THINKING_BUDGET,
    );
  });

  it('executes a real createFxAgent multi-turn tool + vision + thinking + cache_control roundtrip against a 127.0.0.1:0 /v1/messages SSE server', async () => {
    const captured: CapturedAnthropicRequest[] = [];

    const server = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      captured.push({
        method: req.method ?? 'GET',
        url: req.url ?? '',
        headers: req.headers,
        body,
      });

      if (req.url === '/passthrough') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ passthrough: true }));
        return;
      }

      if (req.url !== '/v1/messages') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Unexpected route ${req.url}` }));
        return;
      }

      if (body.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_nonstream_1',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'pong-json' }],
            stop_reason: 'end_turn',
            usage: {
              input_tokens: 12,
              output_tokens: 3,
              cache_read_input_tokens: 5,
              cache_creation_input_tokens: 2,
            },
          }),
        );
        return;
      }

      const callNumber = captured.filter((c) => c.url === '/v1/messages' && c.body.stream !== false).length;

      if (callNumber === 1) {
        // Turn 1: thinking + signature + zero-arg tool_use + streamed-arg tool_use
        writeFragmentedSse(res, [
          {
            event: 'message_start',
            data: {
              type: 'message_start',
              message: {
                id: 'msg_ant_turn1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-5-5',
                content: [],
                stop_reason: null,
                usage: {
                  input_tokens: 120,
                  output_tokens: 1,
                  cache_creation_input_tokens: 80,
                  cache_read_input_tokens: 40,
                },
              },
            },
          },
          { event: 'ping', data: { type: 'ping' } },
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'thinking', thinking: '' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'Inspecting user diagram ' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'and capturing stage.' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'signature_delta', signature: 'sig_verified_turn_1' },
            },
          },
          {
            event: 'content_block_stop',
            data: { type: 'content_block_stop', index: 0 },
          },
          {
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: 1,
              content_block: {
                type: 'tool_use',
                id: 'toolu_capture_1',
                name: 'capture_stage',
                input: {},
              },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '{"target":' },
            },
          },
          {
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'input_json_delta', partial_json: '"desktop"}' },
            },
          },
          {
            event: 'content_block_stop',
            data: { type: 'content_block_stop', index: 1 },
          },
          {
            event: 'message_delta',
            data: {
              type: 'message_delta',
              delta: { stop_reason: 'tool_use', stop_sequence: null },
              usage: { output_tokens: 34 },
            },
          },
          {
            event: 'message_stop',
            data: { type: 'message_stop' },
          },
        ]);
        return;
      }

      // Turn 2: final assistant answer after inspecting tool_result + tool image
      writeFragmentedSse(res, [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              id: 'msg_ant_turn2',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: {
                input_tokens: 150,
                output_tokens: 1,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 200,
              },
            },
          },
        },
        {
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          },
        },
        {
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Stage verified: ' },
          },
        },
        {
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '1x1 PNG matches.' },
          },
        },
        {
          event: 'content_block_stop',
          data: { type: 'content_block_stop', index: 0 },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 18 },
          },
        },
        {
          event: 'message_stop',
          data: { type: 'message_stop' },
        },
      ]);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    serversToClose.push(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const anthropicFetch = createAnthropicMessagesFetch({ baseUrl });

    // Verify passthrough for unrelated endpoints and non-streaming translation
    const passRes = await anthropicFetch(`http://127.0.0.1:${port}/passthrough`, {
      method: 'GET',
    });
    assert.deepEqual(await passRes.json(), { passthrough: true });

    const nonStreamRes = await anthropicFetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-ant-secret-key',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    const nonStreamJson = (await nonStreamRes.json()) as {
      object: string;
      choices: Array<{ message: { content: string }; finish_reason: string }>;
    };
    assert.equal(nonStreamJson.object, 'chat.completion');
    assert.equal(nonStreamJson.choices[0]?.message.content, 'pong-json');
    assert.equal(nonStreamJson.choices[0]?.finish_reason, 'stop');

    // Now drive a real libfx createFxAgent session through multi-turn tool + vision + thinking!
    const agent = createFxAgent({
      name: 'test-anthropic-fidelity',
      durability: memory(),
      instructions: 'You are the Hi0 visual verifier.',
      provider: {
        name: 'hi0_anthropic',
        baseUrl,
        models: buildCustomProviderModelsMap('anthropic', 'claude-sonnet-5-5'),
      },
      credentials: () => ({ apiKey: 'test-ant-secret-key' }),
      model: { id: 'claude-sonnet-5-5', effort: 'high' },
      tools: [
        {
          name: 'capture_stage',
          description: 'Capture stage screenshot',
          idempotent: true,
          inputSchema: {
            type: 'object',
            properties: {
              target: { type: 'string' },
            },
            required: ['target'],
          },
          execute: async (input: { target: string }): Promise<FxToolResult> => {
            assert.equal(input.target, 'desktop');
            return {
              type: 'libfx.tool-result',
              text: JSON.stringify({ ok: true, target: input.target }),
              images: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: TINY_PNG_BASE64,
                },
              ],
            };
          },
        },
      ],
      fetch: anthropicFetch,
      handOffOnSigterm: false,
    });

    try {
      const sessionId = await agent.newSessionId();
      const session = agent.session(sessionId, {
        model: { id: 'claude-sonnet-5-5', effort: 'high' },
      });

      const turn = session.prompt([
        { type: 'text', text: 'Compare this reference image with the live desktop.' },
        { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
      ]);

      const turnEvents: Array<Record<string, unknown>> = [];
      for await (const ev of turn) {
        turnEvents.push(ev as unknown as Record<string, unknown>);
      }
      const result = await turn.result;

      assert.equal(result.stopReason, 'end_turn');
      assert.equal((result.usage?.outputTokens ?? 0) > 0, true);
      assert.equal((result.usage?.cacheReadTokens ?? 0) > 0, true);

      const reasoningText = turnEvents
        .filter((e) => e.type === 'reasoning_delta')
        .map((e) => String(e.delta))
        .join('');
      const assistantText = turnEvents
        .filter((e) => e.type === 'text_delta')
        .map((e) => String(e.delta))
        .join('');

      assert.equal(reasoningText, 'Inspecting user diagram and capturing stage.');
      assert.equal(assistantText, 'Stage verified: 1x1 PNG matches.');

      const streamCalls = captured.filter(
        (c) => c.url === '/v1/messages' && c.body.stream === true,
      );
      assert.equal(streamCalls.length, 2);

      // Verify Request 1 native Anthropic headers, system cache_control, tools input_schema, thinking, and prompt image!
      const req1 = streamCalls[0]!;
      assert.equal(req1.headers['x-api-key'], 'test-ant-secret-key');
      assert.equal(req1.headers['anthropic-version'], ANTHROPIC_API_VERSION);
      assert.equal(req1.headers.authorization, undefined);

      const sys1 = req1.body.system as Array<Record<string, unknown>>;
      assert.equal(Array.isArray(sys1) && sys1.length === 1, true);
      assert.equal(sys1[0]?.text, 'You are the Hi0 visual verifier.');
      assert.deepEqual(sys1[0]?.cache_control, { type: 'ephemeral' });

      assert.deepEqual(req1.body.thinking, {
        type: 'enabled',
        budget_tokens: ANTHROPIC_HIGH_THINKING_BUDGET,
      });
      assert.equal(
        typeof req1.body.max_tokens === 'number' &&
          req1.body.max_tokens >= ANTHROPIC_HIGH_THINKING_BUDGET + 4096,
        true,
      );

      const tools1 = req1.body.tools as Array<Record<string, unknown>>;
      assert.equal(tools1.length, 1);
      assert.equal(tools1[0]?.name, 'capture_stage');
      assert.equal((tools1[0]?.input_schema as Record<string, unknown>)?.type, 'object');
      assert.deepEqual(tools1[0]?.cache_control, { type: 'ephemeral' });

      const msgs1 = req1.body.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      assert.equal(msgs1.length, 1);
      assert.equal(msgs1[0]?.role, 'user');
      const imageBlock1 = msgs1[0]?.content.find((b) => b.type === 'image');
      assert.deepEqual(imageBlock1, {
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: TINY_PNG_BASE64,
        },
        cache_control: { type: 'ephemeral' },
      });

      // Verify Request 2 replays signed thinking + tool_use on assistant AND merges tool_result + tool image into one user message with cache_control!
      const req2 = streamCalls[1]!;
      const msgs2 = req2.body.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      assert.equal(msgs2.length, 3);
      assert.deepEqual(
        msgs2.map((m) => m.role),
        ['user', 'assistant', 'user'],
      );

      const assistantContent2 = msgs2[1]!.content;
      assert.deepEqual(assistantContent2[0], {
        type: 'thinking',
        thinking: 'Inspecting user diagram and capturing stage.',
        signature: 'sig_verified_turn_1',
      });
      assert.deepEqual(assistantContent2[1], {
        type: 'tool_use',
        id: 'toolu_capture_1',
        name: 'capture_stage',
        input: { target: 'desktop' },
      });

      const mergedUserContent2 = msgs2[2]!.content;
      // Anthropic invariant: tool_result MUST come first in the merged user message before trailing text/image blocks!
      assert.equal(mergedUserContent2[0]?.type, 'tool_result');
      assert.equal(mergedUserContent2[0]?.tool_use_id, 'toolu_capture_1');
      const toolImageBlock = mergedUserContent2.find((b) => b.type === 'image');
      assert.ok(toolImageBlock, 'Expected tool screenshot image block in merged user message');
      const lastUserBlock = mergedUserContent2[mergedUserContent2.length - 1]!;
      assert.deepEqual(lastUserBlock.cache_control, { type: 'ephemeral' });
    } finally {
      await agent.close();
    }
  });

  it('omits extended thinking when effort is low to prevent slow idle thinking on interactive stage turns', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      capturedBodies.push(body);
      writeFragmentedSse(res, [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: {
              id: 'msg_low_1',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-5-5',
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
        },
        {
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          },
        },
        {
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Fast reply!' },
          },
        },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 4 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ]);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    serversToClose.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const agent = createFxAgent({
      name: 'test-anthropic-low-effort',
      durability: memory(),
      provider: {
        name: 'hi0_anthropic',
        baseUrl,
        models: buildCustomProviderModelsMap('anthropic', 'claude-sonnet-5-5'),
      },
      credentials: () => ({ apiKey: 'test-ant-key' }),
      model: { id: 'claude-sonnet-5-5', effort: 'low' },
      fetch: createAnthropicMessagesFetch({ baseUrl }),
      handOffOnSigterm: false,
    });

    try {
      const turn = agent.prompt('Say hi fast');
      const result = await turn.result;
      assert.equal(result.stopReason, 'end_turn');
      assert.equal(capturedBodies.length, 1);
      assert.equal(capturedBodies[0]?.thinking, undefined);
    } finally {
      await agent.close();
    }
  });

  it('errors cleanly with LlmFetchTimeoutError when translateAnthropicSseStream stalls past streamIdleTimeoutMs', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let upstreamCancelled = false;
    const encoder = new TextEncoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      streamIdleTimeoutMs: 40,
      resilientFetch: {
        streamIdleTimeoutMs: 0, // exercise translateAnthropicSseStream's own idle watchdog directly
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () => {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: 'message_start',
                  message: {
                    id: 'msg_stall_1',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-sonnet-5-5',
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 5, output_tokens: 1 },
                  },
                })}\n\n`,
              ),
            );
            // Stall indefinitely without sending content_block_delta or message_stop.
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    const keepAlive = setInterval(() => {}, 50);
    try {
      await assert.rejects(
        () => reader.read(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.code, 'LLM_FETCH_STREAM_IDLE_TIMEOUT');
          return true;
        },
      );
    } finally {
      clearInterval(keepAlive);
    }

    assert.equal(upstreamCancelled, true);
    assert.equal(
      diagnostics.some((d) => d.type === 'stream_idle_timeout'),
      true,
    );
  });

  it('returns a structured HTTP 502 JSON error when non-streaming Anthropic response body is malformed JSON', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      resilientFetch: {
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () =>
        new Response('{"id":"msg_truncated","content":[{"type":"text"', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });

    assert.equal(res.status, 502);
    const payload = (await res.json()) as {
      error?: { type?: string; code?: string; upstream_status?: number; message?: string };
    };
    assert.equal(payload.error?.type, 'upstream_invalid_json');
    assert.equal(payload.error?.code, 'anthropic_invalid_json');
    assert.equal(payload.error?.upstream_status, 200);
    assert.match(payload.error?.message ?? '', /Invalid JSON/i);
    assert.equal(
      diagnostics.some((d) => d.type === 'json_parse_error' && d.status === 200),
      true,
    );
  });

  it('retries transient HTTP 503 via the resilient wrapper before returning translated JSON response', async () => {
    let attempts = 0;
    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      resilientFetch: {
        maxRetries: 2,
        sleep: async () => {},
      },
      upstreamFetch: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response('temporary overload', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            id: 'msg_recovered',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'recovered-anthropic' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 4, output_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: false,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(attempts, 2);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(body.choices[0]?.message.content, 'recovered-anthropic');
  });

  it('bounds a 10-step visual turn to the configured inline tool-result screenshots while preserving tool_use_id, alternating roles, user images, and placeholders', () => {
    const userImgData = `USERIMG_${'u'.repeat(120)}`;
    const stepImageData = (step: number) => `STEP_${step}_${'x'.repeat(80)}`;

    const messages: Array<Record<string, unknown>> = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Complete the 10-step desktop workflow.' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${userImgData}` } },
        ],
      },
    ];

    for (let step = 1; step <= 10; step += 1) {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: `toolu_step_${step}`,
            type: 'function',
            function: { name: 'hi0_screenshot', arguments: JSON.stringify({ step }) },
          },
        ],
      });
      // Include image-only tool results on odd steps to verify non-empty placeholder content.
      messages.push({
        role: 'tool',
        tool_call_id: `toolu_step_${step}`,
        content:
          step % 2 === 1
            ? [
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${stepImageData(step)}` },
                },
              ]
            : [
                { type: 'text', text: `step ${step} ok` },
                {
                  type: 'image_url',
                  image_url: { url: `data:image/png;base64,${stepImageData(step)}` },
                },
              ],
      });
    }

    const translated = translateOpenAIChatToAnthropicMessages({
      model: 'claude-sonnet-5-5',
      messages,
    });

    const outMessages = translated.body.messages as Array<{
      role: 'user' | 'assistant';
      content: Array<Record<string, unknown>>;
    }>;

    // Roles must strictly alternate starting with 'user'.
    assert.equal(outMessages[0]?.role, 'user');
    for (let i = 1; i < outMessages.length; i += 1) {
      assert.notEqual(outMessages[i]?.role, outMessages[i - 1]?.role);
    }

    // User-authored image attachment is preserved at full original resolution.
    const initialUserImages = outMessages[0].content.filter((b) => b.type === 'image');
    assert.equal(initialUserImages.length, 1);
    assert.equal(
      (initialUserImages[0]?.source as { data?: string })?.data,
      userImgData,
    );

    // Collect all tool_result blocks in chronological order.
    const toolResults = outMessages.flatMap((m) =>
      m.content.filter((b) => b.type === 'tool_result'),
    );
    assert.equal(toolResults.length, 10);

    const toolResultsWithImages = toolResults.filter(
      (tr) =>
        Array.isArray(tr.content) &&
        tr.content.some((part) => (part as { type?: string }).type === 'image'),
    );
    // Default epoch retention (max 5 screenshots, 6 MiB) packs steps 1..5 in epoch 1 and retains epoch 2 (steps 6..10).
    assert.equal(toolResultsWithImages.length, 5);
    assert.deepEqual(
      toolResultsWithImages.map((tr) => tr.tool_use_id),
      ['toolu_step_6', 'toolu_step_7', 'toolu_step_8', 'toolu_step_9', 'toolu_step_10'],
    );

    // Steps 1..5 (compacted epoch 1) preserve tool_use_id, non-empty content, and carry an omitted placeholder.
    for (let step = 1; step <= 5; step += 1) {
      const tr = toolResults[step - 1];
      assert.equal(tr.tool_use_id, `toolu_step_${step}`);
      assert.ok(Array.isArray(tr.content) && tr.content.length > 0);
      const parts = tr.content as Array<{ type: string; text?: string }>;
      assert.equal(
        parts.some((p) => p.type === 'image'),
        false,
      );
      assert.equal(
        parts.some((p) => p.type === 'text' && /omitted/i.test(p.text ?? '')),
        true,
      );
    }

    // Latest screenshot (step 10) retains full original base64 data.
    const latestParts = toolResults[9].content as Array<{
      type: string;
      source?: { data?: string };
    }>;
    const latestImg = latestParts.find((p) => p.type === 'image');
    assert.equal(latestImg?.source?.data, stepImageData(10));
  });

  it('maintains byte-identical Anthropic prompt prefixes within each epoch across a 10-step 1.2 MiB screenshot workflow', () => {
    const MIB = 1024 * 1024;
    const screenshotBytes = Math.floor(1.2 * MIB);
    const makeScreenshot = (step: number) => {
      const prefix = `STEP_${step}_`;
      return prefix + 'A'.repeat(screenshotBytes - prefix.length);
    };

    const stripCacheControl = (msg: { role: string; content: Array<Record<string, unknown>> }) => ({
      role: msg.role,
      content: msg.content.map(({ cache_control: _cc, ...rest }) => rest),
    });

    const runScenario = (
      policy: {
        maxInlineToolScreenshots?: number;
        maxInlineToolScreenshotBase64Bytes?: number;
        retentionMode?: 'epoch' | 'sliding';
      } | undefined,
      byteCeiling: number,
    ) => {
      const openAiMessages: Array<Record<string, unknown>> = [
        { role: 'system', content: 'You are a desktop agent.' },
        { role: 'user', content: 'Execute 10 visual desktop steps.' },
      ];
      let prevMessages: Array<{ role: string; content: Array<Record<string, unknown>> }> | null =
        null;
      let cacheHits = 0;
      const divergedSteps: number[] = [];

      for (let step = 1; step <= 10; step += 1) {
        openAiMessages.push({
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: `toolu_bench_${step}`,
              type: 'function',
              function: { name: 'hi0_screenshot', arguments: JSON.stringify({ step }) },
            },
          ],
        });
        openAiMessages.push({
          role: 'tool',
          tool_call_id: `toolu_bench_${step}`,
          content: [
            { type: 'text', text: `captured step ${step}` },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${makeScreenshot(step)}` },
            },
          ],
        });

        const translated = translateOpenAIChatToAnthropicMessages(
          {
            model: 'claude-sonnet-5-5',
            messages: openAiMessages,
            tools: [
              {
                type: 'function',
                function: {
                  name: 'hi0_screenshot',
                  description: 'Capture screenshot',
                  parameters: { type: 'object', properties: {} },
                },
              },
            ],
          },
          policy ? { screenshotRetention: policy } : {},
        );

        const curMessages = translated.body.messages as Array<{
          role: string;
          content: Array<Record<string, unknown>>;
        }>;

        // Verify Anthropic cache_control breakpoints never exceed the 4-breakpoint limit.
        const sysBlocks = (translated.body.system as Array<Record<string, unknown>>) ?? [];
        const toolBlocks = (translated.body.tools as Array<Record<string, unknown>>) ?? [];
        const breakpointCount =
          sysBlocks.filter((b) => b.cache_control).length +
          toolBlocks.filter((b) => b.cache_control).length +
          curMessages.flatMap((m) => m.content).filter((b) => b.cache_control).length;
        assert.ok(breakpointCount <= 4, `Expected <= 4 cache breakpoints, got ${breakpointCount}`);

        // Verify retained inline screenshot bytes stay within ceiling when >1 screenshot is retained.
        const retainedImages = curMessages
          .flatMap((m) => m.content)
          .filter((b) => b.type === 'tool_result')
          .flatMap((tr) => (Array.isArray(tr.content) ? tr.content : []))
          .filter((p) => (p as { type?: string }).type === 'image') as Array<{
          source?: { data?: string };
        }>;
        if (retainedImages.length > 1) {
          const totalBytes = retainedImages.reduce(
            (sum, img) => sum + (img.source?.data?.length ?? 0),
            0,
          );
          assert.ok(
            totalBytes <= byteCeiling,
            `Step ${step}: retained ${totalBytes} bytes > ceiling ${byteCeiling}`,
          );
        }

        if (prevMessages !== null) {
          // Messages before prevMessages's final message must be strictly byte-identical.
          // The final message of prevMessages moves its ephemeral cache_control marker forward,
          // so its content must be byte-identical after stripping cache_control.
          const prevLen = prevMessages.length;
          let prefixMatches = true;
          for (let i = 0; i < prevLen - 1; i += 1) {
            if (JSON.stringify(curMessages[i]) !== JSON.stringify(prevMessages[i])) {
              prefixMatches = false;
              break;
            }
          }
          if (
            prefixMatches &&
            JSON.stringify(stripCacheControl(curMessages[prevLen - 1]!)) !==
              JSON.stringify(stripCacheControl(prevMessages[prevLen - 1]!))
          ) {
            prefixMatches = false;
          }

          if (prefixMatches) {
            cacheHits += 1;
          } else {
            divergedSteps.push(step);
          }
        }

        prevMessages = curMessages;
      }

      return { cacheHits, divergedSteps };
    };

    // 4 MiB budget: epochs [1,2,3], [4,5,6], [7,8,9], [10] -> 6/9 hits, divergence ONLY at steps 4, 7, 10.
    const at4MiB = runScenario({ maxInlineToolScreenshotBase64Bytes: 4 * MIB }, 4 * MIB);
    assert.equal(at4MiB.cacheHits, 6);
    assert.deepEqual(at4MiB.divergedSteps, [4, 7, 10]);

    // Default 6 MiB budget: epochs [1..5], [6..10] -> 8/9 hits, divergence ONLY at step 6.
    const at6MiB = runScenario(undefined, 6 * MIB);
    assert.equal(at6MiB.cacheHits, 8);
    assert.deepEqual(at6MiB.divergedSteps, [6]);

    // Legacy sliding mode with maxInlineToolScreenshots=2 still evicts on every step after step 2 (1/9 hits).
    const legacySliding = runScenario(
      { maxInlineToolScreenshots: 2, maxInlineToolScreenshotBase64Bytes: 4 * MIB, retentionMode: 'sliding' },
      4 * MIB,
    );
    assert.equal(legacySliding.cacheHits, 1);
    assert.deepEqual(legacySliding.divergedSteps, [3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('enforces the total inline base64 byte budget while never dropping the newest tool-result screenshot', () => {
    const olderBase64 = 'A'.repeat(200);
    const newerBase64 = 'B'.repeat(500);

    const buildTwoStepPayload = (img1: string, img2: string) => ({
      model: 'claude-sonnet-5-5',
      messages: [
        { role: 'user', content: 'Inspect the screen' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'toolu_1', type: 'function', function: { name: 'hi0_screenshot', arguments: '{}' } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_1',
          content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${img1}` } }],
        },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'toolu_2', type: 'function', function: { name: 'hi0_screenshot', arguments: '{}' } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_2',
          content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${img2}` } }],
        },
      ],
    });

    // Budget of 300 bytes is smaller than newerBase64 (500 bytes) alone:
    // newest screenshot must STILL be retained, while older screenshot is pruned.
    const translatedTight = translateOpenAIChatToAnthropicMessages(
      buildTwoStepPayload(olderBase64, newerBase64),
      {
        screenshotRetention: {
          maxInlineToolScreenshots: 2,
          maxInlineToolScreenshotBase64Bytes: 300,
        },
      },
    );
    const tightToolResults = (
      translatedTight.body.messages as Array<{ content: Array<Record<string, unknown>> }>
    ).flatMap((m) => m.content.filter((b) => b.type === 'tool_result'));

    assert.equal(tightToolResults.length, 2);
    const firstParts = tightToolResults[0].content as Array<{ type: string; text?: string }>;
    const secondParts = tightToolResults[1].content as Array<{
      type: string;
      source?: { data?: string };
    }>;
    assert.equal(
      firstParts.some((p) => p.type === 'image'),
      false,
    );
    assert.equal(
      firstParts.some((p) => p.type === 'text' && /omitted/i.test(p.text ?? '')),
      true,
    );
    assert.equal(secondParts.find((p) => p.type === 'image')?.source?.data, newerBase64);

    // Single-step visual turn exceeding byte budget still retains the single screenshot.
    const translatedSingle = translateOpenAIChatToAnthropicMessages(
      {
        model: 'claude-sonnet-5-5',
        messages: [
          { role: 'user', content: 'Take one screenshot' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'toolu_only', type: 'function', function: { name: 'hi0_screenshot', arguments: '{}' } },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'toolu_only',
            content: [{ type: 'image', mimeType: 'image/png', data: newerBase64 }],
          },
        ],
      },
      {
        screenshotRetention: {
          maxInlineToolScreenshots: 1,
          maxInlineToolScreenshotBase64Bytes: 100,
        },
      },
    );
    const singleToolResults = (
      translatedSingle.body.messages as Array<{ content: Array<Record<string, unknown>> }>
    ).flatMap((m) => m.content.filter((b) => b.type === 'tool_result'));
    assert.equal(singleToolResults.length, 1);
    const singleImg = (
      singleToolResults[0].content as Array<{ type: string; source?: { data?: string } }>
    ).find((p) => p.type === 'image');
    assert.equal(singleImg?.source?.data, newerBase64);
  });

  it('rejects the stream reader, omits data: [DONE], and emits stream_truncated on EOF before message_stop during text streaming', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://user:secret-pass@api.anthropic.com/v1',
      apiKey: 'sk-ant-secret-header',
      resilientFetch: {
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () => {
        const truncatedBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: 'message_start',
                  message: {
                    id: 'msg_trunc_text',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-sonnet-5-5',
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 10, output_tokens: 1 },
                  },
                })}\n\n` +
                  `event: content_block_start\ndata: ${JSON.stringify({
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  })}\n\n` +
                  `event: content_block_delta\ndata: ${JSON.stringify({
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Partial answer before drop' },
                  })}\n\n`,
              ),
            );
            // Close upstream prematurely without content_block_stop or message_stop.
            controller.close();
          },
        });
        return new Response(truncatedBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch(
      'https://user:secret-pass@api.anthropic.com/v1/chat/completions?api_key=sk-secret-query',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    );

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const receivedChunks: string[] = [];

    await assert.rejects(async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedChunks.push(decoder.decode(value, { stream: true }));
      }
    }, /message_stop/i);

    const emitted = receivedChunks.join('');
    assert.equal(emitted.includes('Partial answer before drop'), true);
    assert.equal(emitted.includes('data: [DONE]'), false);
    assert.equal(emitted.includes('"finish_reason":"stop"'), false);

    const truncDiag = diagnostics.find((d) => d.type === 'stream_truncated');
    assert.ok(truncDiag, 'Expected stream_truncated diagnostic');
    assert.equal(truncDiag.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(truncDiag.sawMessageStop, false);
    assert.equal(truncDiag.openBlockCount, 1);
    const serializedDiag = JSON.stringify(diagnostics);
    assert.equal(serializedDiag.includes('secret-pass'), false);
    assert.equal(serializedDiag.includes('sk-secret-query'), false);
    assert.equal(serializedDiag.includes('sk-ant-secret-header'), false);
  });

  it('rejects the stream reader, omits data: [DONE], and does not cache thinking signatures on EOF mid-input_json_delta', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    const capturedBodies: Array<Record<string, unknown>> = [];
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let callCount = 0;

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      resilientFetch: {
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        callCount += 1;
        if (typeof init?.body === 'string') {
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        if (callCount === 1) {
          const truncatedToolBody = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: 'message_start',
                    message: {
                      id: 'msg_trunc_tool',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-sonnet-5-5',
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 15, output_tokens: 2 },
                    },
                  })}\n\n` +
                    `event: content_block_start\ndata: ${JSON.stringify({
                      type: 'content_block_start',
                      index: 0,
                      content_block: { type: 'thinking', thinking: '' },
                    })}\n\n` +
                    `event: content_block_delta\ndata: ${JSON.stringify({
                      type: 'content_block_delta',
                      index: 0,
                      delta: { type: 'thinking_delta', thinking: 'Planning tool call' },
                    })}\n\n` +
                    `event: content_block_delta\ndata: ${JSON.stringify({
                      type: 'content_block_delta',
                      index: 0,
                      delta: { type: 'signature_delta', signature: 'sig_uncommitted_truncated' },
                    })}\n\n` +
                    `event: content_block_stop\ndata: ${JSON.stringify({
                      type: 'content_block_stop',
                      index: 0,
                    })}\n\n` +
                    `event: content_block_start\ndata: ${JSON.stringify({
                      type: 'content_block_start',
                      index: 1,
                      content_block: {
                        type: 'tool_use',
                        id: 'toolu_trunc_1',
                        name: 'run_cmd',
                        input: {},
                      },
                    })}\n\n` +
                    `event: content_block_delta\ndata: ${JSON.stringify({
                      type: 'content_block_delta',
                      index: 1,
                      delta: { type: 'input_json_delta', partial_json: '{"cmd":"ls' },
                    })}\n\n`,
                ),
              );
              // Drop connection mid-input_json_delta!
              controller.close();
            },
          });
          return new Response(truncatedToolBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        }

        // Second call verifies thinking signature was NOT cached from the truncated turn.
        return new Response(
          JSON.stringify({
            id: 'msg_followup',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 5, output_tokens: 1 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'run ls' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const receivedChunks: string[] = [];

    await assert.rejects(async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedChunks.push(decoder.decode(value, { stream: true }));
      }
    }, /message_stop/i);

    const emitted = receivedChunks.join('');
    assert.equal(emitted.includes('data: [DONE]'), false);
    assert.equal(emitted.includes('"finish_reason":"tool_calls"'), false);

    const truncDiag = diagnostics.find((d) => d.type === 'stream_truncated');
    assert.ok(truncDiag, 'Expected stream_truncated diagnostic');
    assert.equal(truncDiag.sawMessageStop, false);
    assert.equal(truncDiag.openBlockCount, 1);

    // Send a follow-up request referencing toolu_trunc_1 and verify sig_uncommitted_truncated is not replayed.
    await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: false,
        messages: [
          { role: 'user', content: 'run ls' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'toolu_trunc_1',
                type: 'function',
                function: { name: 'run_cmd', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_trunc_1', content: 'err' },
        ],
      }),
    });
    assert.equal(
      JSON.stringify(capturedBodies[1] ?? {}).includes('sig_uncommitted_truncated'),
      false,
    );
  });

  it('emits json_parse_error diagnostic and rejects the stream reader on malformed JSON SSE data frame', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let upstreamCancelled = false;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      resilientFetch: {
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () => {
        const corruptBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: 'message_start',
                  message: {
                    id: 'msg_corrupt_1',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-sonnet-5-5',
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 5, output_tokens: 1 },
                  },
                })}\n\n` +
                  `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"broken\n\n`,
              ),
            );
          },
          cancel() {
            upstreamCancelled = true;
          },
        });
        return new Response(corruptBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const receivedChunks: string[] = [];

    await assert.rejects(async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedChunks.push(decoder.decode(value, { stream: true }));
      }
    }, /Invalid JSON/i);

    assert.equal(receivedChunks.join('').includes('data: [DONE]'), false);
    assert.equal(upstreamCancelled, true);
    const parseDiag = diagnostics.find((d) => d.type === 'json_parse_error');
    assert.ok(parseDiag, 'Expected json_parse_error diagnostic');
    assert.equal(parseDiag.status, 200);
    assert.equal(parseDiag.url, 'https://api.anthropic.com/v1/messages');
  });

  it('preserves valid SSE ping events, comments, empty keepalives, and [DONE] markers without errors', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    const encoder = new TextEncoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      resilientFetch: {
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () => {
        const healthyBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `: keep-alive comment\n\n` +
                  `event: ping\ndata: {"type":"ping"}\n\n` +
                  `event: message_start\ndata: ${JSON.stringify({
                    type: 'message_start',
                    message: {
                      id: 'msg_keepalive_ok',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-sonnet-5-5',
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 5, output_tokens: 1 },
                    },
                  })}\n\n` +
                  `\n` +
                  `event: content_block_start\ndata: ${JSON.stringify({
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'text', text: '' },
                  })}\n\n` +
                  `event: content_block_delta\ndata: ${JSON.stringify({
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Healthy!' },
                  })}\n\n` +
                  `event: content_block_stop\ndata: ${JSON.stringify({
                    type: 'content_block_stop',
                    index: 0,
                  })}\n\n` +
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: 'message_delta',
                    delta: { stop_reason: 'end_turn' },
                    usage: { output_tokens: 2 },
                  })}\n\n` +
                  `event: message_stop\ndata: {"type":"message_stop"}\n\n` +
                  `data: [DONE]\n\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(healthyBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

    assert.equal(res.status, 200);
    const fullText = await res.text();
    assert.equal(fullText.includes('Healthy!'), true);
    assert.equal(fullText.includes('"finish_reason":"stop"'), true);
    assert.equal(fullText.includes('data: [DONE]'), true);
    assert.equal(diagnostics.length, 0);
  });

  it('arms at most one idle watchdog timer per chunk on Anthropic SSE streams built through buildLibfxAgentOptionsAndSignature', async () => {
    const encoder = new TextEncoder();
    const SENTINEL_TIMEOUT_MS = 12_345;
    const deltaCount = 25;
    const chunks: Uint8Array[] = [
      encoder.encode(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_single_watchdog',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        })}\n\n` +
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
      ),
    ];
    for (let i = 0; i < deltaCount; i += 1) {
      chunks.push(
        encoder.encode(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: `tok_${i} ` },
          })}\n\n`,
        ),
      );
    }
    chunks.push(
      encoder.encode(
        `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n` +
          `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":${deltaCount}}}\n\n` +
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ),
    );

    const config = {
      providerId: 'anthropic' as const,
      model: 'claude-sonnet-5-5',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      effortMode: 'auto_fast' as const,
    };
    const { agentOptions } = buildLibfxAgentOptionsAndSignature({
      config,
      agentName: 'test-single-watchdog',
      durability: memory(),
      tools: [],
      fetchImpl: async () => {
        let idx = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (idx < chunks.length) {
              controller.enqueue(chunks[idx++]);
            } else {
              controller.close();
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
      resilientFetch: {
        streamIdleTimeoutMs: SENTINEL_TIMEOUT_MS,
      },
      getLatestConfig: () => config,
      googleToolImages: new GoogleToolImageRegistry(),
      resolveGoogleRequestedModel: (m) => m,
      includeToolKeyInSignature: false,
      customProviderNamePrefix: 'hi0_',
    });

    assert.ok(agentOptions.fetch, 'Expected custom fetch on Anthropic agentOptions');
    const origSetTimeout = globalThis.setTimeout;
    let idleTimerArms = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      if (args[1] === SENTINEL_TIMEOUT_MS) {
        idleTimerArms += 1;
      }
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    try {
      const res = await agentOptions.fetch('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          stream: true,
          messages: [{ role: 'user', content: 'stream tokens' }],
        }),
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes('tok_0 '), true);
      assert.equal(text.includes(`tok_${deltaCount - 1} `), true);
      assert.equal(text.includes('data: [DONE]'), true);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    // One idle watchdog read per chunk plus one final EOF read; never double-wrapped (2x).
    assert.equal(
      idleTimerArms,
      chunks.length + 1,
      `Expected single-layer watchdog (${chunks.length + 1} timer arms), got ${idleTimerArms}`,
    );
  });

  it('emits exactly one stream_idle_timeout diagnostic event and rejects with LlmFetchTimeoutError when an upstream SSE stream stalls through buildLibfxAgentOptionsAndSignature or explicit timeout override', async () => {
    const encoder = new TextEncoder();

    // Case 1: built through buildLibfxAgentOptionsAndSignature (already-resilient upstreamFetch)
    {
      const diagnostics: ResilientFetchDiagnosticEvent[] = [];
      let upstreamCancelled = false;
      const config = {
        providerId: 'anthropic' as const,
        model: 'claude-sonnet-5-5',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        effortMode: 'auto_fast' as const,
      };
      const { agentOptions } = buildLibfxAgentOptionsAndSignature({
        config,
        agentName: 'test-single-timeout',
        durability: memory(),
        tools: [],
        fetchImpl: async () => {
          const stalledBody = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: 'message_start',
                    message: {
                      id: 'msg_stall_builder',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-sonnet-5-5',
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 5, output_tokens: 1 },
                    },
                  })}\n\n`,
                ),
              );
            },
            cancel() {
              upstreamCancelled = true;
            },
          });
          return new Response(stalledBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        },
        resilientFetch: {
          streamIdleTimeoutMs: 40,
          onDiagnostic: (ev) => diagnostics.push(ev),
        },
        getLatestConfig: () => config,
        googleToolImages: new GoogleToolImageRegistry(),
        resolveGoogleRequestedModel: (m) => m,
        includeToolKeyInSignature: false,
        customProviderNamePrefix: 'hi0_',
      });

      assert.ok(agentOptions.fetch);
      const res = await agentOptions.fetch('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      assert.equal(res.status, 200);
      assert.ok(res.body);
      const reader = res.body.getReader();
      assert.equal((await reader.read()).done, false);

      const keepAlive = setInterval(() => {}, 50);
      try {
        await assert.rejects(
          () => reader.read(),
          (err: unknown) => {
            assert.ok(err instanceof LlmFetchTimeoutError);
            assert.equal(err.kind, 'stream_idle');
            assert.equal(err.timeoutMs, 40);
            return true;
          },
        );
      } finally {
        clearInterval(keepAlive);
      }
      assert.equal(upstreamCancelled, true);
      assert.equal(
        diagnostics.filter((d) => d.type === 'stream_idle_timeout').length,
        1,
      );
    }

    // Case 2: explicit streamIdleTimeoutMs override on createAnthropicMessagesFetch with already-resilient upstreamFetch
    {
      const diagnostics: ResilientFetchDiagnosticEvent[] = [];
      let upstreamCancelled = false;
      const outerResilient = createResilientFetch(
        async () => {
          const stalledBody = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: 'message_start',
                    message: {
                      id: 'msg_stall_override',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-sonnet-5-5',
                      content: [],
                      stop_reason: null,
                      usage: { input_tokens: 5, output_tokens: 1 },
                    },
                  })}\n\n`,
                ),
              );
            },
            cancel() {
              upstreamCancelled = true;
            },
          });
          return new Response(stalledBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        },
        {
          streamIdleTimeoutMs: 30_000,
          onDiagnostic: (ev) => diagnostics.push(ev),
        },
      );
      const bridgeFetch = createAnthropicMessagesFetch({
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        upstreamFetch: outerResilient,
        streamIdleTimeoutMs: 35,
      });

      const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-5',
          stream: true,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      assert.ok(res.body);
      const reader = res.body.getReader();
      assert.equal((await reader.read()).done, false);

      const keepAlive = setInterval(() => {}, 50);
      try {
        await assert.rejects(
          () => reader.read(),
          (err: unknown) => {
            assert.ok(err instanceof LlmFetchTimeoutError);
            assert.equal(err.kind, 'stream_idle');
            assert.equal(err.timeoutMs, 35);
            return true;
          },
        );
      } finally {
        clearInterval(keepAlive);
      }
      assert.equal(upstreamCancelled, true);
      assert.equal(
        diagnostics.filter((d) => d.type === 'stream_idle_timeout').length,
        1,
      );
    }
  });

  it('reuses cached tool schemas and image blocks across consecutive steps without re-running base64 whitespace regex replacement', async () => {
    const capturedBodies: string[] = [];
    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        if (typeof init?.body === 'string') {
          capturedBodies.push(init.body);
        }
        return new Response(
          JSON.stringify({
            id: `msg_step_${capturedBodies.length}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    // Base64 payload with embedded newline so whitespace regex replacement would run if uncached.
    const rawBase64WithWhitespace = `${'ABCD'.repeat(500)}\n${'EFGH'.repeat(500)}`;
    const expectedCleanBase64 = `${'ABCD'.repeat(500)}${'EFGH'.repeat(500)}`;
    const tools = [
      {
        type: 'function',
        function: {
          name: 'click_point',
          description: 'Click at coordinates',
          parameters: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'take_screenshot',
          description: 'Capture screen',
          parameters: { properties: {} },
        },
      },
    ];

    const step1Payload = {
      model: 'claude-sonnet-5-5',
      stream: false,
      tools,
      messages: [
        { role: 'system', content: 'You are a computer-use agent.' },
        { role: 'user', content: 'Inspect screen' },
        {
          role: 'assistant',
          content: 'Taking screenshot.',
          tool_calls: [
            { id: 'toolu_1', type: 'function', function: { name: 'take_screenshot', arguments: '{}' } },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_1',
          content: [
            { type: 'text', text: '{"ok":true}' },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${rawBase64WithWhitespace}` },
            },
          ],
        },
      ],
    };

    const step2Payload = {
      ...step1Payload,
      messages: [
        ...step1Payload.messages,
        {
          role: 'assistant',
          content: 'Clicking button.',
          tool_calls: [
            {
              id: 'toolu_2',
              type: 'function',
              function: { name: 'click_point', arguments: '{"x":10,"y":20}' },
            },
          ],
        },
        {
          role: 'tool',
          tool_call_id: 'toolu_2',
          content: [{ type: 'text', text: '{"clicked":true}' }],
        },
      ],
    };

    const origReplace = String.prototype.replace;
    let base64ReplaceCount = 0;
    String.prototype.replace = function (
      this: string,
      searchValue: string | RegExp,
      replaceValue: string | ((substring: string, ...args: unknown[]) => string),
    ): string {
      if (this.length >= 2000 && searchValue instanceof RegExp && searchValue.source === '\\s+') {
        base64ReplaceCount += 1;
      }
      return origReplace.call(this, searchValue as never, replaceValue as never);
    } as typeof String.prototype.replace;

    try {
      await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(step1Payload),
      });
      assert.equal(base64ReplaceCount, 1, 'Expected initial base64 whitespace strip on step 1');

      await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(step2Payload),
      });
      assert.equal(
        base64ReplaceCount,
        1,
        'Expected retained screenshot on step 2 to reuse cached image block without re-running base64 regex',
      );
    } finally {
      String.prototype.replace = origReplace;
    }

    assert.equal(capturedBodies.length, 2);
    const parsedStep2 = JSON.parse(capturedBodies[1]) as {
      tools: Array<{ name: string; input_schema: { type: string }; cache_control?: unknown }>;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    assert.equal(parsedStep2.tools.length, 2);
    assert.equal(parsedStep2.tools[1].input_schema.type, 'object');
    assert.deepEqual(parsedStep2.tools[1].cache_control, { type: 'ephemeral' });
    const step1ToolResult = parsedStep2.messages[2]?.content[0] as {
      content: Array<{ type: string; source?: { data?: string } }>;
      cache_control?: unknown;
    };
    assert.equal(step1ToolResult.content[1]?.source?.data, expectedCleanBase64);
    assert.equal(
      step1ToolResult.cache_control,
      undefined,
      'Previous step cache_control breakpoint must not leak onto historical cached blocks',
    );
  });

  it('produces byte-for-byte identical Anthropic request JSON and OpenAI SSE output before and after caching across multi-step turns with eviction and cache_control movement', async () => {
    const encoder = new TextEncoder();
    const capturedCachedBodies: string[] = [];
    const cachedSseOutputs: string[] = [];
    const uncachedSseOutputs: string[] = [];

    const makeSseEventsForStep = (step: number) =>
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: `msg_eq_${step}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 50 + step, output_tokens: 1, cache_read_input_tokens: 20 },
        },
      })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: `Reasoning step ${step}` },
      })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: `sig_step_${step}` },
      })}\n\n` +
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'tool_use',
          id: `toolu_eq_${step}`,
          name: 'hi0_screenshot',
          input: {},
        },
      })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: `{"step":${step}}` },
      })}\n\n` +
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 12 },
      })}\n\n` +
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`;

    const retention = { maxInlineToolScreenshots: 2, retentionMode: 'sliding' as const };
    let cachedCall = 0;
    const cachedBridge = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      screenshotRetention: retention,
      upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
        cachedCall += 1;
        if (typeof init?.body === 'string') capturedCachedBodies.push(init.body);
        const sse = makeSseEventsForStep(cachedCall);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(sse));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
        );
      },
    });

    const tools = [
      {
        type: 'function',
        function: {
          name: 'hi0_screenshot',
          description: 'Capture stage screenshot',
          parameters: {
            type: 'object',
            properties: { step: { type: 'number' } },
          },
        },
      },
    ];

    const history: Array<Record<string, unknown>> = [
      { role: 'system', content: 'System prompt.' },
      { role: 'user', content: 'Run 4 visual steps.' },
    ];

    for (let step = 1; step <= 4; step += 1) {
      const openAiReq = {
        model: 'claude-sonnet-5-5',
        stream: true,
        reasoning_effort: 'high',
        tools,
        messages: history,
      };
      const reqBodyStr = JSON.stringify(openAiReq);

      // Run through persistent cached bridge (reuses incremental message/tool/image caches across steps)
      const cachedRes = await cachedBridge('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: reqBodyStr,
      });
      const cachedSse = await cachedRes.text();
      cachedSseOutputs.push(cachedSse);

      // Compare against a fresh uncached translation baseline (with equivalent ThinkingSignatureCache state via a cold bridge for step 1, or direct compare on non-signature fields + exact signature match)
      const freshBodies: string[] = [];
      const coldBridge = createAnthropicMessagesFetch({
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        screenshotRetention: retention,
        upstreamFetch: async (_input: string | URL | Request, init?: RequestInit) => {
          if (typeof init?.body === 'string') freshBodies.push(init.body);
          const sse = makeSseEventsForStep(step);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(sse));
                controller.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
          );
        },
      });

      // Normalize `created` timestamp in SSE chunks before comparing byte-for-byte
      const coldRes = await coldBridge('https://api.anthropic.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: reqBodyStr,
      });
      uncachedSseOutputs.push(await coldRes.text());
      assert.equal(
        cachedSseOutputs[step - 1].replace(/"created":\d+/g, '"created":0'),
        uncachedSseOutputs[step - 1].replace(/"created":\d+/g, '"created":0'),
        `SSE output mismatch on step ${step}`,
      );

      // Verify exact byte-for-byte request JSON equivalence against direct uncached translateOpenAIChatToAnthropicMessages
      // (on step 1 no prior signatures exist yet; on steps 2..4 verify exact messages, cache_control, tools, and screenshot eviction)
      if (step === 1) {
        const directUncached = translateOpenAIChatToAnthropicMessages(
          JSON.parse(reqBodyStr) as Record<string, unknown>,
          { isOfficialAnthropic: true, screenshotRetention: retention },
        );
        assert.equal(capturedCachedBodies[0], JSON.stringify(directUncached.body));
      } else {
        const parsedCached = JSON.parse(capturedCachedBodies[step - 1]) as {
          messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
          tools: Array<Record<string, unknown>>;
        };
        const parsedFresh = JSON.parse(freshBodies[0]) as {
          messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
          tools: Array<Record<string, unknown>>;
        };
        // Tools must be byte-for-byte identical
        assert.equal(JSON.stringify(parsedCached.tools), JSON.stringify(parsedFresh.tools));

        // Verify signed thinking blocks were preserved on assistant messages in cachedBridge
        const assistantMsgs = parsedCached.messages.filter((m) => m.role === 'assistant');
        for (let a = 0; a < assistantMsgs.length; a += 1) {
          assert.deepEqual(assistantMsgs[a].content[0], {
            type: 'thinking',
            thinking: `Reasoning step ${a + 1}`,
            signature: `sig_step_${a + 1}`,
          });
        }

        // Strip thinking blocks (which only cachedBridge recorded from prior SSE responses) and assert byte-for-byte equality on all messages, cache_control breakpoints, and evicted screenshot placeholders!
        const stripThinking = (msgs: typeof parsedCached.messages) =>
          msgs.map((m) => ({
            ...m,
            content: m.content.filter((b) => b.type !== 'thinking'),
          }));
        assert.equal(
          JSON.stringify(stripThinking(parsedCached.messages)),
          JSON.stringify(stripThinking(parsedFresh.messages)),
          `Request JSON mismatch on step ${step}`,
        );
      }

      // Append assistant tool call + tool screenshot for the next step
      history.push({
        role: 'assistant',
        content: `Step ${step}`,
        reasoning_content: `Reasoning step ${step}`,
        tool_calls: [
          {
            id: `toolu_eq_${step}`,
            type: 'function',
            function: { name: 'hi0_screenshot', arguments: `{"step":${step}}` },
          },
        ],
      });
      history.push({
        role: 'tool',
        tool_call_id: `toolu_eq_${step}`,
        content: [
          { type: 'text', text: `{"ok":true,"step":${step}}` },
          {
            type: 'image_url',
            image_url: {
              url: `data:image/png;base64,${String.fromCharCode(64 + step).repeat(120)}`,
            },
          },
        ],
      });
    }

    // Confirm step 4 evicted step 1's screenshot and retained steps 2 and 3
    const finalReq = JSON.parse(capturedCachedBodies[3]) as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    const toolResults = finalReq.messages.flatMap((m) =>
      m.content.filter((b) => b.type === 'tool_result'),
    );
    assert.equal(toolResults.length, 3);
    assert.equal(
      JSON.stringify(toolResults[0].content).includes('Historical tool screenshot omitted'),
      true,
      'Step 1 screenshot should be evicted by step 4',
    );
    assert.equal(
      JSON.stringify(toolResults[1].content).includes('B'.repeat(120)),
      true,
      'Step 2 screenshot should be retained on step 4',
    );
    assert.equal(
      JSON.stringify(toolResults[2].content).includes('C'.repeat(120)),
      true,
      'Step 3 screenshot should be retained on step 4',
    );
    // Only the final block of the final message should carry cache_control
    const blocksWithCacheControl = finalReq.messages.flatMap((m) =>
      m.content.filter((b) => b.cache_control !== undefined),
    );
    assert.equal(blocksWithCacheControl.length, 1);
  });

  it('delivers LlmFetchTimeoutError immediately on inner idle timeout even when upstream reader.cancel() never resolves', async () => {
    const diagnostics: ResilientFetchDiagnosticEvent[] = [];
    let cancelCalled = false;
    const encoder = new TextEncoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      streamIdleTimeoutMs: 40,
      resilientFetch: {
        streamIdleTimeoutMs: 0, // exercise translateAnthropicSseStream's own idle watchdog directly
        onDiagnostic: (ev) => diagnostics.push(ev),
      },
      upstreamFetch: async () => {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `event: message_start\ndata: ${JSON.stringify({
                  type: 'message_start',
                  message: {
                    id: 'msg_hang_cancel_1',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-sonnet-5-5',
                    content: [],
                    stop_reason: null,
                    usage: { input_tokens: 5, output_tokens: 1 },
                  },
                })}\n\n`,
              ),
            );
          },
          cancel() {
            cancelCalled = true;
            return new Promise<void>(() => {});
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    const keepAlive = setInterval(() => {}, 50);
    try {
      await assert.rejects(
        () => reader.read(),
        (err: unknown) => {
          assert.ok(err instanceof LlmFetchTimeoutError);
          assert.equal(err.kind, 'stream_idle');
          assert.equal(err.code, 'LLM_FETCH_STREAM_IDLE_TIMEOUT');
          assert.equal(err.timeoutMs, 40);
          return true;
        },
      );
    } finally {
      clearInterval(keepAlive);
    }

    assert.equal(cancelCalled, true);
    assert.equal(
      diagnostics.some((d) => d.type === 'stream_idle_timeout'),
      true,
    );
  });

  it('delivers upstream read errors immediately in translateAnthropicSseStream even when upstream reader.cancel() never resolves', async () => {
    let cancelCalled = false;
    const encoder = new TextEncoder();

    const bridgeFetch = createAnthropicMessagesFetch({
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant-test',
      streamIdleTimeoutMs: 5_000,
      resilientFetch: {
        streamIdleTimeoutMs: 0,
      },
      upstreamFetch: async () => {
        let reads = 0;
        const failingBody = new ReadableStream<Uint8Array>({});
        const origGetReader = failingBody.getReader.bind(failingBody);
        failingBody.getReader = (() => {
          const inner = origGetReader();
          return {
            ...inner,
            read: async () => {
              reads += 1;
              if (reads === 1) {
                return {
                  done: false as const,
                  value: encoder.encode(
                    `event: message_start\ndata: ${JSON.stringify({
                      type: 'message_start',
                      message: {
                        id: 'msg_hang_cancel_2',
                        type: 'message',
                        role: 'assistant',
                        model: 'claude-sonnet-5-5',
                        content: [],
                        stop_reason: null,
                        usage: { input_tokens: 5, output_tokens: 1 },
                      },
                    })}\n\n`,
                  ),
                };
              }
              throw new Error('upstream_sse_read_failure');
            },
            cancel: () => {
              cancelCalled = true;
              return new Promise<void>(() => {});
            },
            releaseLock: () => inner.releaseLock(),
            closed: inner.closed,
          };
        }) as typeof failingBody.getReader;
        return new Response(failingBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const res = await bridgeFetch('https://api.anthropic.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    await assert.rejects(() => reader.read(), /upstream_sse_read_failure/);
    assert.equal(cancelCalled, true);
  });
});
