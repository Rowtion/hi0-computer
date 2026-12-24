import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ManagedSessionDetail, ManagedSessionEvent } from '@hi0/protocol';
import { createHubServer } from '../src/server.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const tempDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `hi0-managed-e2e-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) {
      await fn().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sendAnthropicSse(
  res: ServerResponse,
  opts: {
    id: string;
    thinking?: { text: string; signature: string };
    text?: string;
    toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    stopReason?: string;
  },
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const writeEv = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  writeEv('message_start', {
    type: 'message_start',
    message: {
      id: opts.id,
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'claude-sonnet-5-5',
      stop_reason: null,
      usage: {
        input_tokens: 120,
        output_tokens: 1,
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 80,
      },
    },
  });

  let blockIdx = 0;

  if (opts.thinking) {
    writeEv('content_block_start', {
      type: 'content_block_start',
      index: blockIdx,
      content_block: { type: 'thinking', thinking: '' },
    });
    writeEv('content_block_delta', {
      type: 'content_block_delta',
      index: blockIdx,
      delta: { type: 'thinking_delta', thinking: opts.thinking.text },
    });
    writeEv('content_block_delta', {
      type: 'content_block_delta',
      index: blockIdx,
      delta: { type: 'signature_delta', signature: opts.thinking.signature },
    });
    writeEv('content_block_stop', { type: 'content_block_stop', index: blockIdx });
    blockIdx += 1;
  }

  if (opts.text) {
    writeEv('content_block_start', {
      type: 'content_block_start',
      index: blockIdx,
      content_block: { type: 'text', text: '' },
    });
    writeEv('content_block_delta', {
      type: 'content_block_delta',
      index: blockIdx,
      delta: { type: 'text_delta', text: opts.text },
    });
    writeEv('content_block_stop', { type: 'content_block_stop', index: blockIdx });
    blockIdx += 1;
  }

  for (const call of opts.toolCalls ?? []) {
    writeEv('content_block_start', {
      type: 'content_block_start',
      index: blockIdx,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    });
    writeEv('content_block_delta', {
      type: 'content_block_delta',
      index: blockIdx,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
    });
    writeEv('content_block_stop', { type: 'content_block_stop', index: blockIdx });
    blockIdx += 1;
  }

  writeEv('message_delta', {
    type: 'message_delta',
    delta: {
      stop_reason:
        opts.stopReason ?? (opts.toolCalls && opts.toolCalls.length > 0 ? 'tool_use' : 'end_turn'),
      stop_sequence: null,
    },
    usage: { output_tokens: 42 },
  });
  writeEv('message_stop', { type: 'message_stop' });
  res.end();
}

function sendOpenAiSse(
  res: ServerResponse,
  opts: {
    id: string;
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(
      `data: ${JSON.stringify({
        id: opts.id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  };

  if (opts.text) {
    writeChunk({ role: 'assistant', content: opts.text });
  }
  if (opts.toolCalls && opts.toolCalls.length > 0) {
    opts.toolCalls.forEach((tc, index) => {
      writeChunk({
        ...(index === 0 && !opts.text ? { role: 'assistant' } : {}),
        tool_calls: [
          {
            index,
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          },
        ],
      });
    });
    writeChunk({}, 'tool_calls');
  } else {
    writeChunk({}, 'stop');
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

async function openSseStream(url: string, sessionToken: string) {
  const events: ManagedSessionEvent[] = [];
  let buffer = '';

  const conn = await new Promise<{ statusCode: number; destroy: () => void }>((resolve, reject) => {
    const req = httpRequest(
      url,
      { method: 'GET', headers: { 'X-Hi0-Session-Token': sessionToken } },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of frame.split('\n')) {
              if (line.startsWith('data:')) {
                const raw = line.slice(5).trim();
                if (raw) {
                  events.push(JSON.parse(raw) as ManagedSessionEvent);
                }
              }
            }
          }
        });
        resolve({
          statusCode: res.statusCode ?? 0,
          destroy: () => {
            res.destroy();
            req.destroy();
          },
        });
      },
    );
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
        reject(err);
      }
    });
    req.end();
  });

  async function waitForEvent<T extends ManagedSessionEvent = ManagedSessionEvent>(
    predicate: (ev: ManagedSessionEvent) => boolean,
    timeoutMs = 10_000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = events.find(predicate);
      if (hit) return hit as T;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(
      `Timed out waiting for SSE event; saw: ${events.map((e) => `${e.seq}:${e.type}`).join(', ')}`,
    );
  }

  return { ...conn, events, waitForEvent };
}

describe('Full-stack Managed Agent live libfx@0.0.20 + SqliteDurableWorld E2E & crash recovery', () => {
  it('executes Anthropic /v1/messages multi-turn 6+5 sandboxed tools + image FxToolResult + steer + ask_user_questions, then survives Hub restart into an OpenAI /chat/completions follow-up turn', async () => {
    const baseDataDir = makeTempDir('durable-data');
    const workspaceDir = makeTempDir('durable-ws');

    // Seed a real PNG inside /workspace so read_file produces a multimodal SHA-256 FxToolResult image
    writeFileSync(join(workspaceDir, 'chart.png'), Buffer.from(TINY_PNG_BASE64, 'base64'));

    const anthropicBodies: Array<Record<string, unknown>> = [];
    let anthropicStep = 0;

    let releaseSlowStep: (() => void) | null = null;
    let notifySlowStepEntered: (() => void) | null = null;
    const slowStepEntered = new Promise<void>((r) => {
      notifySlowStepEntered = r;
    });

    const mockAnthropic = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/messages') {
        const body = await readJsonBody(req);
        anthropicBodies.push(body);
        anthropicStep += 1;

        if (anthropicStep === 1) {
          // Step 1: write_file + read_file (PNG image!)
          sendAnthropicSse(res, {
            id: 'msg_ant_1',
            thinking: {
              text: 'Writing initial notes and inspecting chart.png.',
              signature: 'sig_step_1',
            },
            toolCalls: [
              {
                id: 'toolu_write_1',
                name: 'write_file',
                input: { path: 'notes.txt', content: 'alpha=1\nbeta=old\n' },
              },
              {
                id: 'toolu_img_1',
                name: 'read_file',
                input: { path: 'chart.png' },
              },
            ],
          });
          return;
        }

        if (anthropicStep === 2) {
          // Step 2: grep_files (hold briefly so mid-turn POST /steer arrives during this step!)
          notifySlowStepEntered?.();
          await new Promise<void>((r) => {
            releaseSlowStep = r;
            setTimeout(r, 1_500);
          });
          sendAnthropicSse(res, {
            id: 'msg_ant_2',
            thinking: {
              text: 'Searching for beta= in workspace.',
              signature: 'sig_step_2',
            },
            toolCalls: [
              {
                id: 'toolu_grep_1',
                name: 'grep_files',
                input: { pattern: 'beta=' },
              },
            ],
          });
          return;
        }

        if (anthropicStep === 3) {
          // Step 3: model now sees mid-turn steer, applies edit_file, and asks clarifying format question
          sendAnthropicSse(res, {
            id: 'msg_ant_3',
            thinking: {
              text: 'Applying steered edit_file and asking user to confirm export format.',
              signature: 'sig_step_3',
            },
            toolCalls: [
              {
                id: 'toolu_edit_1',
                name: 'edit_file',
                input: {
                  path: 'notes.txt',
                  old_string: 'beta=old',
                  new_string: 'beta=steered-v2',
                },
              },
              {
                id: 'toolu_ask_1',
                name: 'ask_user_questions',
                input: {
                  questions: [
                    {
                      id: 'fmt',
                      question: 'Choose output format',
                      options: [
                        { id: 'md', label: 'Markdown' },
                        { id: 'json', label: 'JSON' },
                      ],
                    },
                  ],
                },
              },
            ],
          });
          return;
        }

        // Step 4: read_file verification + final assistant response
        if (anthropicStep === 4) {
          sendAnthropicSse(res, {
            id: 'msg_ant_4',
            toolCalls: [
              {
                id: 'toolu_read_final',
                name: 'read_file',
                input: { path: 'notes.txt' },
              },
            ],
          });
          return;
        }

        sendAnthropicSse(res, {
          id: `msg_ant_${anthropicStep}`,
          text: 'Turn 1 complete: beta=steered-v2 with Markdown format.',
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => mockAnthropic.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          mockAnthropic.close(() => r());
        }),
    );
    const anthropicPort = (mockAnthropic.address() as AddressInfo).port;

    const openAiBodies: Array<Record<string, unknown>> = [];
    const mockOpenAi = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        openAiBodies.push(body);
        sendOpenAiSse(res, {
          id: 'chatcmpl_reopened_1',
          text: 'Resumed after restart: Turn 1 wrote beta=steered-v2.',
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => mockOpenAi.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          mockOpenAi.close(() => r());
        }),
    );
    const openAiPort = (mockOpenAi.address() as AddressInfo).port;

    // =========================================================================
    // HUB INSTANCE #1 (Anthropic `/v1/messages` + medium effort thinking + cache_control + tools + steer + question)
    // =========================================================================
    const hub1 = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
      initialControlState: 'HUMAN_TAKEOVER',
      initialControlLocked: false,
    });
    let hub1Closed = false;
    closers.push(async () => {
      if (!hub1Closed) {
        hub1Closed = true;
        await hub1.close();
      }
    });

    const headers1 = {
      'X-Hi0-Session-Token': hub1.sessionToken,
      'Content-Type': 'application/json',
    };

    const antSecret = 'sk-ant-e2e-secret-key-not-real-7788';
    const cfgRes = await fetch(`${hub1.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: headers1,
      body: JSON.stringify({
        activeProvider: 'anthropic',
        baseUrl: `http://127.0.0.1:${anthropicPort}/v1`,
        model: 'claude-sonnet-5-5',
        apiKey: antSecret,
        effortMode: 'medium',
      }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgRaw = await cfgRes.text();
    assert.equal(cfgRaw.includes(antSecret), false);

    // Create durable session (`wrun_<32hex>`)
    const createSessRes = await fetch(`${hub1.url}/api/managed/sessions`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({}),
    });
    assert.equal(createSessRes.status, 201);
    const createdSess = (await createSessRes.json()) as {
      ok: boolean;
      session: ManagedSessionDetail;
    };
    const sessionId = createdSess.session.id;
    assert.match(sessionId, /^wrun_[0-9a-f]{32}$/);

    const sse1 = await openSseStream(
      `${hub1.url}/api/managed/events?sessionId=${encodeURIComponent(sessionId)}`,
      hub1.sessionToken,
    );
    assert.equal(sse1.statusCode, 200);

    // Start Turn 1
    const prompt1Res = await fetch(
      `${hub1.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: headers1,
        body: JSON.stringify({ text: 'Create notes.txt, inspect chart.png, and update beta' }),
      },
    );
    assert.equal(prompt1Res.status, 200);

    // Wait until step 2 is in-flight, then inject mid-turn steer!
    await slowStepEntered;
    const steerRes = await fetch(
      `${hub1.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/steer`,
      {
        method: 'POST',
        headers: headers1,
        body: JSON.stringify({
          text: 'Steer: make sure format question is asked before finishing',
        }),
      },
    );
    assert.equal(steerRes.status, 200);
    (releaseSlowStep as (() => void) | null)?.();

    await sse1.waitForEvent((e) => e.type === 'steer.accepted');

    // Wait for ask_user_questions pause (`waiting_question`)
    const questionEv = await sse1.waitForEvent<
      Extract<ManagedSessionEvent, { type: 'question.asked' }>
    >((e) => e.type === 'question.asked');
    assert.equal(questionEv.question.questions[0]?.id, 'fmt');

    const midDetailRes = await fetch(
      `${hub1.url}/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { headers: headers1 },
    );
    const midDetail = (await midDetailRes.json()) as { session: ManagedSessionDetail };
    assert.equal(midDetail.session.status, 'waiting_question');
    assert.equal(midDetail.session.pendingQuestion?.requestId, questionEv.question.requestId);

    // Answer the clarifying question via POST /answer
    const ansRes = await fetch(
      `${hub1.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/answer`,
      {
        method: 'POST',
        headers: headers1,
        body: JSON.stringify({
          requestId: questionEv.question.requestId,
          action: 'answered',
          answers: { fmt: 'Markdown' },
        }),
      },
    );
    assert.equal(ansRes.status, 200);

    const turn1Done = await sse1.waitForEvent<
      Extract<ManagedSessionEvent, { type: 'turn.completed' }>
    >((e) => e.type === 'turn.completed');
    assert.match(turn1Done.message?.text ?? '', /beta=steered-v2/);
    sse1.destroy();

    // Verify sandboxed file mutations actually executed inside workspaceDir
    assert.equal(
      readFileSync(join(workspaceDir, 'notes.txt'), 'utf8'),
      'alpha=1\nbeta=steered-v2\n',
    );

    // Verify Anthropic /v1/messages fidelity: cache_control breakpoints, thinking budget, multimodal image block, and mid-turn steer injection!
    assert.ok(anthropicBodies.length >= 4);
    const firstAntReq = anthropicBodies[0]!;
    assert.deepEqual(firstAntReq.thinking, { type: 'enabled', budget_tokens: 4096 });
    const sysBlocks = firstAntReq.system as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(sysBlocks) && sysBlocks.some((b) => Boolean(b.cache_control)));

    // Step 2 request must carry the PNG image block returned by `read_file('chart.png')`
    const secondAntJson = JSON.stringify(anthropicBodies[1]);
    assert.ok(
      secondAntJson.includes('"type":"image"') && secondAntJson.includes('image/png'),
      'Expected Anthropic /v1/messages payload to include multimodal image block from read_file',
    );

    // Step 3 or 4 request must contain our mid-turn steering text
    const allAntJson = JSON.stringify(anthropicBodies);
    assert.ok(
      allAntJson.includes('Steer: make sure format question is asked before finishing'),
      'Expected mid-turn steer text to be injected into Anthropic conversation history before turn end',
    );

    // Confirm zero raw secret leaks across status, providers, session detail, and SSE frames
    for (const checkPath of [
      '/api/managed/status',
      '/api/managed/providers',
      `/api/managed/sessions/${encodeURIComponent(sessionId)}`,
    ]) {
      const r = await fetch(`${hub1.url}${checkPath}`, { headers: headers1 });
      const txt = await r.text();
      assert.equal(txt.includes(antSecret), false, `Secret leaked on ${checkPath}`);
    }
    assert.equal(JSON.stringify(sse1.events).includes(antSecret), false);

    // Verify thought.delta and tool.started/tool.completed streamed over SSE
    assert.ok(sse1.events.some((e) => e.type === 'thought.delta'));
    assert.ok(
      sse1.events.some((e) => e.type === 'tool.started' && e.tool.toolName === 'write_file'),
    );
    assert.ok(
      sse1.events.some((e) => e.type === 'tool.completed' && e.tool.toolName === 'edit_file'),
    );

    // =========================================================================
    // SIMULATE HUB STOP / RESTART ON THE EXACT SAME `baseDataDir` SQLite WAL DB
    // =========================================================================
    const sqliteFile = join(baseDataDir, 'managed-agent', 'managed-agent.sqlite');
    assert.equal(existsSync(sqliteFile), true);

    hub1Closed = true;
    await hub1.close();

    const hub2 = await createHubServer({
      port: 0,
      baseDataDir,
      workspaceDir,
      hostBrowser: null,
    });
    closers.push(() => hub2.close());

    const headers2 = {
      'X-Hi0-Session-Token': hub2.sessionToken,
      'Content-Type': 'application/json',
    };

    // Reopen persisted session after restart and verify Turn 1 messages + toolTraces survived intact
    const reopenedRes = await fetch(
      `${hub2.url}/api/managed/sessions/${encodeURIComponent(sessionId)}`,
      { headers: headers2 },
    );
    assert.equal(reopenedRes.status, 200);
    const reopened = (await reopenedRes.json()) as { session: ManagedSessionDetail };
    assert.equal(reopened.session.id, sessionId);
    assert.ok(reopened.session.messages.length >= 2);
    assert.ok(
      reopened.session.messages.some(
        (m) => m.role === 'assistant' && m.text.includes('beta=steered-v2'),
      ),
    );

    // Switch provider to OpenAI (`/chat/completions` mock server) and run Turn 2 on the SAME reopened session!
    const oaiSecret = 'sk-oai-e2e-secret-key-not-real-3344';
    const switchRes = await fetch(`${hub2.url}/api/managed/providers/config`, {
      method: 'PUT',
      headers: headers2,
      body: JSON.stringify({
        activeProvider: 'openai',
        baseUrl: `http://127.0.0.1:${openAiPort}/v1`,
        model: 'gpt-6.3-astra',
        apiKey: oaiSecret,
        effortMode: 'auto_fast',
      }),
    });
    assert.equal(switchRes.status, 200);

    const sse2 = await openSseStream(
      `${hub2.url}/api/managed/events?sessionId=${encodeURIComponent(sessionId)}`,
      hub2.sessionToken,
    );

    const prompt2Res = await fetch(
      `${hub2.url}/api/managed/sessions/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: 'POST',
        headers: headers2,
        body: JSON.stringify({ text: 'Summarize what Turn 1 wrote to notes.txt' }),
      },
    );
    assert.equal(prompt2Res.status, 200);

    const turn2Done = await sse2.waitForEvent<
      Extract<ManagedSessionEvent, { type: 'turn.completed' }>
    >((e) => e.type === 'turn.completed');
    assert.match(turn2Done.message?.text ?? '', /Resumed after restart/);
    sse2.destroy();

    // Prove SqliteDurableWorld rehydrated Turn 1 conversation history into Turn 2's OpenAI request!
    assert.equal(openAiBodies.length, 1);
    const openAiPayloadJson = JSON.stringify(openAiBodies[0]);
    assert.ok(
      openAiPayloadJson.includes('Turn 1 complete: beta=steered-v2') &&
        openAiPayloadJson.includes('Summarize what Turn 1 wrote to notes.txt'),
      'Expected SqliteDurableWorld to rehydrate full Turn 1 conversation context across Hub process restart',
    );
  });
});
