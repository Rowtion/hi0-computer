import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { AdaptiveEffortPolicy } from '../src/adaptive-effort.js';
import { ManagedFxDriver } from '../src/fx-driver.js';
import { composeManagedAgentInstructions } from '../src/prompts.js';
import type {
  ManagedDriverEvent,
  ManagedResolvedProviderConfig,
} from '../src/types.js';

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendOpenAiSse(
  res: ServerResponse,
  options: {
    id?: string;
    reasoning?: string;
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const id = options.id ?? `cmpl_${Date.now()}`;
  const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`,
    );
  };

  writeChunk({ role: 'assistant' });
  if (options.reasoning) {
    writeChunk({ reasoning_content: options.reasoning });
  }
  if (options.content) {
    writeChunk({ content: options.content });
  }
  if (options.toolCalls && options.toolCalls.length > 0) {
    options.toolCalls.forEach((tc, index) => {
      writeChunk({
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

function sendAnthropicSse(res: ServerResponse, text: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  });
  const events = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_ant_switch',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 25, output_tokens: 1 },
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
        delta: { type: 'text_delta', text },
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
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 8 },
      },
    },
    {
      event: 'message_stop',
      data: { type: 'message_stop' },
    },
  ];
  for (const e of events) {
    res.write(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
  }
  res.end();
}

describe('ManagedFxDriver real libfx@0.0.20 execution, steering, followup, adaptive effort, and ask_user_questions', () => {
  const cleanups: Array<() => Promise<void>> = [];

  after(async () => {
    for (const fn of cleanups) {
      await fn();
    }
  });

  it('composes minimal high-altitude system instructions without duplicating tool catalogs', () => {
    const prompt = composeManagedAgentInstructions({
      linkedProjectPaths: ['/projects/demo'],
    });
    assert.ok(prompt.length < 1_600, `Expected minimal system prompt (<1600 chars), got ${prompt.length}`);
    for (const essentialClause of [
      '# Identity & Scope',
      '# Boundaries & Conventions',
      '/projects/demo',
      '/workspace/out/',
      'human_takeover',
      'HUMAN_IN_CONTROL',
      'UI_UNCHANGED_AFTER_ACTIONS',
      '```hi0-ui',
      'Pin to Desktop',
    ]) {
      assert.equal(
        prompt.includes(essentialClause),
        true,
        `System instructions must include essential clause: ${essentialClause}`,
      );
    }
    assert.equal(
      prompt.includes('once at start'),
      false,
      'Built-in Managed Agent prompt must not force an upfront hi0_search roundtrip',
    );

    const policy = new AdaptiveEffortPolicy();
    const dynamicDefault = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      effortMode: 'auto_fast',
      promptText: 'Open Hacker News',
    });
    assert.equal(dynamicDefault.effort, 'default');
    assert.equal(dynamicDefault.fast, undefined);

    const geminiBrief = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'Play 2048',
    });
    assert.equal(geminiBrief.effort, 'low');

    const geminiWithImage = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'What is on screen?',
      imageCount: 1,
    });
    assert.equal(geminiWithImage.effort, 'medium');

    const geminiComplex = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'Please diagnose the race condition in the worker pool.',
    });
    assert.equal(geminiComplex.effort, 'medium');

    const geminiCodeBlock = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'Check this:\n```ts\nconst x = 1;\n```',
    });
    assert.equal(geminiCodeBlock.effort, 'medium');

    const geminiErrorTrace = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'TypeError: Cannot read properties of undefined',
    });
    assert.equal(geminiErrorTrace.effort, 'medium');

    const geminiBackground = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'Play 2048',
      background: true,
    });
    assert.equal(geminiBackground.effort, 'high');

    // Foreground `auto_fast` on Gemini escalates from `'low'` to `'medium'` and stays capped at `'medium'`
    // after 2 consecutive tool errors to avoid 30s `thinking_level: "high"` stalls, while explicit `'high'`
    // and background runs honor `'high'`.
    policy.recordToolOutcome('s_gemini_err', true);
    policy.recordToolOutcome('s_gemini_err', true);
    const geminiAfterErrors = policy.resolveModelOptions({
      sessionId: 's_gemini_err',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: 'Play 2048',
    });
    assert.equal(geminiAfterErrors.effort, 'medium');
    const geminiExplicitHigh = policy.resolveModelOptions({
      sessionId: 's_gemini_err',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'high',
      promptText: 'Play 2048',
    });
    assert.equal(geminiExplicitHigh.effort, 'high');

    const explicitLow = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'low',
      promptText: 'Quick ping',
    });
    assert.equal(explicitLow.effort, 'low');

    const complexBuild = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      effortMode: 'auto_fast',
      promptText: 'Please refactor the full-stack architecture and diagnose the root cause of the race condition.',
    });
    assert.equal(complexBuild.effort, 'medium');

    const backgroundRun = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      effortMode: 'auto_fast',
      promptText: 'Nightly report',
      background: true,
    });
    assert.equal(backgroundRun.effort, 'high');
    assert.equal(backgroundRun.fast, undefined);
  });

  it('verifies LIBFX_MODEL_UNSUPPORTED_EFFORT fallback, OpenAI multi-turn tool calls, 2-error effort escalation + relaxation, and dynamic OpenAI -> Anthropic provider switch', async () => {
    const openAiRequests: Array<Record<string, unknown>> = [];
    const anthropicRequests: Array<Record<string, unknown>> = [];

    const openAiServer = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      openAiRequests.push(body);
      const messages = (body.messages as Array<Record<string, unknown>>) ?? [];
      const last = messages[messages.length - 1] ?? {};

      // Scenario 1: simple deepseek-chat turn (tests LIBFX_MODEL_UNSUPPORTED_FAST + LIBFX_MODEL_UNSUPPORTED_EFFORT fallback)
      if (body.model === 'deepseek-chat') {
        sendOpenAiSse(res, { content: 'Fallback on deepseek-chat succeeded!' });
        return;
      }

      // Scenario 2: gpt-6.3-astra multi-turn tool execution + effort escalation
      const lastContent = JSON.stringify(last.content ?? '');
      if (last.role === 'user' && lastContent.includes('Trigger two tool failures')) {
        sendOpenAiSse(res, {
          reasoning: 'Trying flaky tool twice...',
          toolCalls: [
            { id: 'call_fail_1', name: 'flaky_tool', arguments: { fail: true } },
            { id: 'call_fail_2', name: 'flaky_tool', arguments: { fail: true } },
          ],
        });
        return;
      }
      if (last.role === 'tool' && last.tool_call_id === 'call_fail_2') {
        sendOpenAiSse(res, { content: 'Both tool calls failed on turn 1.' });
        return;
      }

      if (last.role === 'user' && lastContent.includes('Retry after escalation')) {
        sendOpenAiSse(res, {
          reasoning: 'Deep high-effort diagnosis...',
          toolCalls: [{ id: 'call_ok_1', name: 'flaky_tool', arguments: { fail: false } }],
        });
        return;
      }
      if (last.role === 'tool' && last.tool_call_id === 'call_ok_1') {
        sendOpenAiSse(res, { content: 'Recovered with high effort!' });
        return;
      }

      sendOpenAiSse(res, { content: 'Relaxed back to low effort!' });
    });

    const anthropicServer = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      anthropicRequests.push(body);
      sendAnthropicSse(res, 'Switched seamlessly to Anthropic /v1/messages!');
    });

    await new Promise<void>((r) => openAiServer.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>((r) => anthropicServer.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => openAiServer.close(() => r())));
    cleanups.push(() => new Promise<void>((r) => anthropicServer.close(() => r())));

    const openAiPort = (openAiServer.address() as AddressInfo).port;
    const anthropicPort = (anthropicServer.address() as AddressInfo).port;

    let currentConfig: ManagedResolvedProviderConfig = {
      providerId: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: `http://127.0.0.1:${openAiPort}/v1`,
      effortMode: 'medium',
      apiKey: 'test-openai-key',
    };

    const events: ManagedDriverEvent[] = [];
    const effortPolicy = new AdaptiveEffortPolicy();

    const driver = new ManagedFxDriver({
      agentName: 'test-driver-switch-effort',
      effortPolicy,
      resolveProviderConfig: () => currentConfig,
      onEvent: (ev) => events.push(ev),
      tools: [
        {
          name: 'flaky_tool',
          description: 'Tool that can fail on demand',
          idempotent: true,
          inputSchema: {
            type: 'object',
            properties: { fail: { type: 'boolean' } },
            required: ['fail'],
          },
          execute: async (input: { fail: boolean }) => {
            if (input.fail) {
              throw new Error('Simulated tool failure');
            }
            return { ok: true, value: 42 };
          },
        },
      ],
    });
    cleanups.push(() => driver.close());

    // 1. Explicit `medium` on `deepseek-chat` hits real LIBFX_MODEL_UNSUPPORTED_EFFORT,
    //    downgrades transparently, and completes cleanly!
    const sub1 = await driver.submitInput('sess_adaptive', 'Quick ping');
    const done1 = await sub1.completion;
    assert.equal(done1.stopReason, 'end_turn');
    assert.equal(done1.text, 'Fallback on deepseek-chat succeeded!');

    // 2. Switch model to `gpt-6.3-astra` in `auto_fast`:
    //    Turn A starts at native `effort: "default"` (`reasoning_effort: undefined`),
    //    triggers 2 consecutive tool errors -> escalates next turn to `"high"`!
    currentConfig = {
      ...currentConfig,
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      effortMode: 'auto_fast',
    };
    const sub2 = await driver.submitInput('sess_adaptive', 'Trigger two tool failures');
    const done2 = await sub2.completion;
    assert.equal(done2.stopReason, 'end_turn');
    assert.equal(effortPolicy.getSessionState('sess_adaptive').escalated, true);

    const gptFirstReq = openAiRequests.find((r) => r.model === 'gpt-6.3-astra');
    assert.equal(gptFirstReq?.reasoning_effort, undefined);

    // Turn B: escalated retry turn MUST run with `reasoning_effort: "high"`, and tool success relaxes policy back to `"default"`!
    const beforeEscalatedIdx = openAiRequests.length;
    const sub3 = await driver.submitInput('sess_adaptive', 'Retry after escalation');
    const done3 = await sub3.completion;
    assert.equal(done3.text, 'Recovered with high effort!');
    assert.equal(openAiRequests[beforeEscalatedIdx]?.reasoning_effort, 'high');
    assert.equal(effortPolicy.getSessionState('sess_adaptive').escalated, false);

    // Turn C: relaxed back to native dynamic `"default"` (`reasoning_effort: undefined`)!
    const beforeRelaxedIdx = openAiRequests.length;
    const sub4 = await driver.submitInput('sess_adaptive', 'Simple follow-up check');
    await sub4.completion;
    assert.equal(openAiRequests[beforeRelaxedIdx]?.reasoning_effort, undefined);

    // 3. Dynamically switch active provider from OpenAI to Anthropic `/v1/messages` AND a custom Anthropic-protocol relay on the SAME session!
    currentConfig = {
      providerId: 'anthropic',
      model: 'claude-sonnet-5-5',
      baseUrl: `http://127.0.0.1:${anthropicPort}/v1`,
      effortMode: 'auto_fast',
      apiKey: 'test-anthropic-key',
    };
    const sub5 = await driver.submitInput('sess_adaptive', 'Continue on Anthropic now');
    const done5 = await sub5.completion;
    assert.equal(done5.stopReason, 'end_turn');
    assert.equal(done5.text, 'Switched seamlessly to Anthropic /v1/messages!');
    assert.equal(anthropicRequests.length, 1);

    currentConfig = {
      providerId: 'custom:hk-claude-relay',
      protocol: 'anthropic-messages',
      model: 'claude-fable-5-2',
      baseUrl: `http://127.0.0.1:${anthropicPort}/v1`,
      effortMode: 'auto_fast',
      apiKey: 'test-relay-key',
    };
    const sub6 = await driver.submitInput('sess_adaptive', 'Continue on custom Anthropic relay');
    const done6 = await sub6.completion;
    assert.equal(done6.stopReason, 'end_turn');
    assert.equal(anthropicRequests.length, 2);
    assert.equal(anthropicRequests[1]?.model, 'claude-fable-5-2');

    // Verify monotonic event sequence numbers and core event types
    for (let i = 1; i < events.length; i += 1) {
      assert.equal(events[i]!.seq > events[i - 1]!.seq, true);
    }
    const eventTypes = new Set(events.map((e) => e.type));
    for (const expectedType of [
      'turn.started',
      'thought.delta',
      'tool.started',
      'tool.completed',
      'text.delta',
      'turn.completed',
    ] as const) {
      assert.equal(eventTypes.has(expectedType), true, `Missing event type ${expectedType}`);
    }
  });

  it('supports live mid-turn steer() injection and sequential followup queueing against 127.0.0.1:0', async () => {
    const requests: Array<Record<string, unknown>> = [];
    let notifySlowToolRunning!: () => void;
    let slowToolRunning = new Promise<void>((r) => {
      notifySlowToolRunning = r;
    });
    let releaseSlowTool!: () => void;
    let slowToolGate = new Promise<void>((r) => {
      releaseSlowTool = r;
    });

    const resetToolGates = () => {
      slowToolRunning = new Promise<void>((r) => {
        notifySlowToolRunning = r;
      });
      slowToolGate = new Promise<void>((r) => {
        releaseSlowTool = r;
      });
    };

    const server = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      requests.push(body);
      const messages = (body.messages as Array<Record<string, unknown>>) ?? [];
      const serialized = JSON.stringify(messages);
      const last = messages[messages.length - 1] ?? {};

      if (last.role === 'user' && String(last.content).includes('Run slow task')) {
        sendOpenAiSse(res, {
          toolCalls: [{ id: `call_slow_${requests.length}`, name: 'gated_work', arguments: {} }],
        });
        return;
      }

      if (serialized.includes('<user_steering>') && serialized.includes('Pivot to Plan B')) {
        sendOpenAiSse(res, { content: 'Pivoted live to Plan B!' });
        return;
      }

      if (last.role === 'user' && String(last.content).includes('Queued followup task')) {
        sendOpenAiSse(res, { content: 'Executed queued followup turn!' });
        return;
      }

      sendOpenAiSse(res, { content: 'Completed slow task normally.' });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    const events: ManagedDriverEvent[] = [];
    const driver = new ManagedFxDriver({
      agentName: 'test-driver-steer-followup',
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'test-key',
      }),
      onEvent: (ev) => events.push(ev),
      tools: [
        {
          name: 'gated_work',
          description: 'Gated async work',
          idempotent: true,
          inputSchema: { type: 'object', properties: {} },
          execute: async () => {
            notifySlowToolRunning();
            await slowToolGate;
            return 'gated_work_finished';
          },
        },
      ],
    });
    cleanups.push(() => driver.close());

    // Part A: Live mid-turn `steer` via default `mode: 'auto'` while a turn is running
    const turn1 = await driver.submitInput('sess_steer', 'Run slow task');
    assert.equal(turn1.action, 'started');
    await slowToolRunning;

    const steerRes = await driver.submitInput('sess_steer', 'Pivot to Plan B', {
      mode: 'auto',
    });
    assert.equal(steerRes.action, 'steered');
    assert.equal(
      events.some((e) => e.type === 'steer.accepted' && e.mode === 'steer'),
      true,
    );

    releaseSlowTool();
    const done1 = await turn1.completion;
    assert.equal(done1.text, 'Pivoted live to Plan B!');

    // Part B: `mode: 'followup'` queues behind active turn without interrupting Turn A, then runs Turn B automatically!
    resetToolGates();
    const turnA = await driver.submitInput('sess_followup', 'Run slow task');
    await slowToolRunning;

    const followupSub = await driver.submitInput('sess_followup', 'Queued followup task', {
      mode: 'followup',
    });
    assert.equal(followupSub.action, 'queued_followup');
    assert.equal(
      events.some(
        (e) =>
          e.sessionId === 'sess_followup' &&
          e.type === 'steer.accepted' &&
          e.mode === 'followup',
      ),
      true,
    );

    releaseSlowTool();
    const doneA = await turnA.completion;
    assert.equal(doneA.text, 'Completed slow task normally.');

    const doneB = await followupSub.completion;
    assert.equal(doneB.text, 'Executed queued followup turn!');

    const followupStarts = events.filter(
      (e) => e.sessionId === 'sess_followup' && e.type === 'turn.started',
    );
    assert.equal(followupStarts.length, 2);
    assert.equal(
      followupStarts[1]?.type === 'turn.started' ? followupStarts[1].mode : '',
      'followup',
    );
  });

  it('suspends on ask_user_questions, resumes cleanly on answerQuestion, and aborts cleanly on cancelSession', async () => {
    const server = createServer(async (req, res) => {
      const body = await readJsonBody(req);
      const messages = (body.messages as Array<Record<string, unknown>>) ?? [];
      const last = messages[messages.length - 1] ?? {};

      if (last.role === 'user') {
        sendOpenAiSse(res, {
          toolCalls: [
            {
              id: 'call_ask_1',
              name: 'ask_user_questions',
              arguments: {
                questions: [
                  {
                    id: 'framework',
                    header: 'Stack',
                    question: 'Which chart format do you prefer?',
                    options: [
                      { id: 'svg', label: 'Interactive SVG' },
                      { id: 'png', label: 'Static PNG' },
                    ],
                  },
                ],
              },
            },
          ],
        });
        return;
      }

      if (last.role === 'tool') {
        const parsed = JSON.parse(String(last.content ?? '{}')) as {
          answers?: Record<string, string>;
        };
        sendOpenAiSse(res, {
          content: `Building ${parsed.answers?.framework ?? 'unknown'} chart now.`,
        });
        return;
      }

      sendOpenAiSse(res, { content: 'Done.' });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;

    let questionAskedResolver!: (reqId: string) => void;
    let questionAskedPromise = new Promise<string>((r) => {
      questionAskedResolver = r;
    });

    const events: ManagedDriverEvent[] = [];
    const driver = new ManagedFxDriver({
      agentName: 'test-driver-questions',
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-5',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'test-key',
      }),
      onEvent: (ev) => {
        events.push(ev);
        if (ev.type === 'question.asked') {
          questionAskedResolver(ev.request.requestId);
        }
      },
    });
    cleanups.push(() => driver.close());

    // 1. Pause on ask_user_questions -> answerQuestion -> resume & complete!
    const sub = await driver.submitInput('sess_q1', 'Build a revenue chart');
    const requestId = await questionAskedPromise;

    const pending = driver.getPendingQuestion('sess_q1');
    assert.ok(pending);
    assert.equal(pending.requestId, requestId);
    assert.equal(pending.questions[0]?.id, 'framework');

    const answered = await driver.answerQuestion('sess_q1', requestId, {
      framework: 'Interactive SVG',
    });
    assert.equal(answered.ok, true);
    assert.equal(driver.getPendingQuestion('sess_q1'), null);

    const completed = await sub.completion;
    assert.equal(completed.stopReason, 'end_turn');
    assert.equal(completed.text, 'Building Interactive SVG chart now.');
    assert.equal(
      events.some((e) => e.sessionId === 'sess_q1' && e.type === 'question.answered'),
      true,
    );

    // 2. Pause on ask_user_questions -> cancelSession -> clean abort without hanging!
    questionAskedPromise = new Promise<string>((r) => {
      questionAskedResolver = r;
    });
    const subCancel = await driver.submitInput('sess_q_cancel', 'Build another chart');
    const cancelReqId = await questionAskedPromise;
    assert.ok(cancelReqId);
    assert.ok(driver.getPendingQuestion('sess_q_cancel'));

    const didCancel = await driver.cancelSession('sess_q_cancel');
    assert.equal(didCancel, true);
    assert.equal(driver.getPendingQuestion('sess_q_cancel'), null);

    const cancelledOutcome = await subCancel.completion;
    assert.equal(cancelledOutcome.stopReason, 'cancelled');
  });

  it('uses the resilient fetch wrapper in ManagedFxDriver to recover from transient HTTP 503 before first byte', async () => {
    let attempts = 0;
    const server = createServer(async (req, res) => {
      await readJsonBody(req);
      attempts += 1;
      if (attempts <= 2) {
        res.writeHead(attempts === 1 ? 429 : 503, {
          'content-type': 'application/json',
          ...(attempts === 1 ? { 'retry-after': '0' } : {}),
        });
        res.end(JSON.stringify({ error: 'transient_upstream_error' }));
        return;
      }
      sendOpenAiSse(res, { content: 'Recovered after transient upstream failure.' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;

    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        effortMode: 'low',
        apiKey: 'sk-test-resilient',
      }),
      resilientFetch: {
        maxRetries: 3,
        sleep: async () => {},
      },
    });
    cleanups.push(() => driver.close());

    const sub = await driver.submitInput('sess_resilient_driver', 'Say hello');
    const completion = await sub.completion;
    assert.equal(completion.stopReason, 'end_turn');
    assert.equal(completion.text, 'Recovered after transient upstream failure.');
    assert.equal(attempts, 3);
  });

  it('overlaps pre-turn setup branches (config/tools, agent/session, instructions, and decision router) faster than serial sum', async () => {
    const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const timestamps: Record<string, { start: number; end: number }> = {};
    const t0 = Date.now();
    const markStart = (k: string) => {
      timestamps[k] = { start: Date.now() - t0, end: -1 };
    };
    const markEnd = (k: string) => {
      if (timestamps[k]) timestamps[k].end = Date.now() - t0;
    };

    const makeSse = (text: string) => {
      const events = [
        { event_type: 'interaction.created', interaction: { id: 'inter_par', status: 'in_progress' } },
        { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
        { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'inter_par',
            status: 'completed',
            usage: { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 },
          },
        },
      ];
      return new Response(
        events.map((ev) => `event: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`).join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
      );
    };

    const driver = new ManagedFxDriver({
      agentName: 'test-driver-parallel-setup',
      resolveProviderConfig: async () => {
        markStart('config');
        await delay(80);
        markEnd('config');
        return {
          providerId: 'gemini',
          model: 'auto',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          effortMode: 'auto_fast',
          routingMode: 'official_google',
          apiKey: 'test-official-key',
        };
      },
      tools: async () => {
        markStart('tools');
        await delay(100);
        markEnd('tools');
        return [];
      },
      instructions: async () => {
        markStart('instructions');
        await delay(100);
        markEnd('instructions');
        return 'You are a concise assistant.';
      },
      fetchImpl: async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1beta/decisions')) {
          markStart('router');
          await delay(100);
          markEnd('router');
          return new Response(
            JSON.stringify({
              answers: {
                needs_frontier_model: { type: 'noul', noul: 0.05, confidence: 0.94 },
                needs_deep_thinking_effort: { type: 'noul', noul: 0.04, confidence: 0.95 },
                explicit_deep_or_audit_intent: { type: 'noul', noul: 0.02, confidence: 0.96 },
                user_correction_or_retry_signal: { type: 'noul', noul: 0.02, confidence: 0.96 },
              },
              usage: { total_input_tokens: 64 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return makeSse('Parallel ok');
      },
    });
    cleanups.push(() => driver.close());

    const startTurn = Date.now();
    const completion = await (await driver.submitInput('sess_par', 'Hi there')).completion;
    const totalMs = Date.now() - startTurn;

    assert.equal(completion.stopReason, 'end_turn');
    assert.equal(completion.text, 'Parallel ok');
    // Serial sum of delays is 80 + 100 + 100 + 100 = 380ms; parallel critical path is ~180ms
    assert.ok(
      totalMs < 320,
      `Expected parallel pre-turn setup to complete well under serial sum (380ms), got ${totalMs}ms`,
    );
    assert.ok(
      timestamps.tools.start < timestamps.config.end,
      `Expected resolveTools to start before resolveProviderConfig finished`,
    );
    assert.ok(
      timestamps.router.start < timestamps.instructions.end &&
        timestamps.instructions.start < timestamps.router.end,
      `Expected resolveInstructions and routeTurn to overlap`,
    );
  });

  it('aborts in-flight /v1beta/decisions request and emits turn.failed cleanly when resolveInstructions or ensureFxAgent throws', async () => {
    const runFailureCase = async (failingStep: 'instructions' | 'agent') => {
      let decisionSignalAborted = false;
      let decisionStartedResolve!: () => void;
      const decisionStarted = new Promise<void>((r) => {
        decisionStartedResolve = r;
      });
      const events: ManagedDriverEvent[] = [];

      const driver = new ManagedFxDriver({
        agentName: `test-driver-fail-${failingStep}`,
        resolveProviderConfig: async () => ({
          providerId: 'gemini',
          model: 'auto',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          effortMode: 'auto_fast',
          routingMode: 'official_google',
          apiKey: 'test-official-key',
        }),
        instructions: async () => {
          if (failingStep === 'instructions') {
            await decisionStarted;
            throw new Error('instructions load failed');
          }
          return 'Valid instructions';
        },
        ...(failingStep === 'agent'
          ? {
              tools: async () => {
                await decisionStarted;
                return [];
              },
              createAgent: () => {
                throw new Error('agent creation failed');
              },
            }
          : {}),
        onEvent: (ev) => events.push(ev),
        fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.endsWith('/v1beta/decisions')) {
            decisionStartedResolve();
            await new Promise<void>((_resolve, reject) => {
              if (init?.signal?.aborted) {
                decisionSignalAborted = true;
                reject(new Error('Aborted'));
                return;
              }
              init?.signal?.addEventListener(
                'abort',
                () => {
                  decisionSignalAborted = true;
                  reject(new Error('Aborted'));
                },
                { once: true },
              );
            });
          }
          return new Response('{}', { status: 200 });
        },
      });
      cleanups.push(() => driver.close());

      const completion = await (await driver.submitInput(`sess_fail_${failingStep}`, 'Hello')).completion;
      assert.equal(completion.stopReason, 'error');
      assert.match(
        completion.error ?? '',
        failingStep === 'instructions' ? /instructions load failed/ : /agent creation failed/,
      );
      assert.equal(
        decisionSignalAborted,
        true,
        `In-flight /v1beta/decisions request must be aborted when ${failingStep} fails`,
      );
      assert.equal(
        events.some((e) => e.type === 'turn.failed'),
        true,
      );
      assert.equal(
        events.some((e) => e.type === 'session.updated' && e.status === 'error'),
        true,
      );
    };

    await runFailureCase('instructions');
    await runFailureCase('agent');
  });

  it('enforces soft step and spend caps via question.asked: approving raises cap and resumes with full context, declining stops cleanly', async () => {
    let openAiCallCount = 0;
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        await readJsonBody(req);
        openAiCallCount += 1;
        if (openAiCallCount === 1) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_step_1', name: 'echo_tool', arguments: { step: 1 } }],
          });
          return;
        }
        if (openAiCallCount === 2) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_step_2', name: 'echo_tool', arguments: { step: 2 } }],
          });
          return;
        }
        sendOpenAiSse(res, {
          content: 'Completed all steps cleanly after cap raise.',
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(
      () => new Promise<void>((resolve) => openAiServer.close(() => resolve())),
    );

    // Scenario A: maxSteps = 1 -> step 1 runs, step 2 pauses via question.asked -> user raises cap -> finishes cleanly
    let budgetState: { maxSteps?: number | null; maxSpendUsd?: number | null } = { maxSteps: 1 };
    let currentSteps = 0;
    const executedTools: number[] = [];
    const eventsA: ManagedDriverEvent[] = [];

    const driverA = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-budget-cap',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Execute echo_tool as requested.',
      tools: () => [
        {
          name: 'echo_tool',
          description: 'Echoes a step number',
          idempotent: true,
          inputSchema: {
            type: 'object',
            properties: { step: { type: 'number' } },
          },
          execute: async (args) => {
            const step = Number((args as { step?: number }).step ?? 0);
            executedTools.push(step);
            return { output: `ran step ${step}` };
          },
        },
      ],
      getSessionBudgetState: () => ({
        currentSteps,
        currentSpendUsd: 0.01,
        maxSteps: budgetState.maxSteps,
        maxSpendUsd: budgetState.maxSpendUsd,
      }),
      onSessionBudgetUpdated: (_sessionId, updated) => {
        budgetState = { ...updated };
      },
      onEvent: (ev) => {
        eventsA.push(ev);
        if (ev.type === 'question.asked') {
          // Approve raising step cap by +5
          driverA.answerQuestion('sess_cap_approve', ev.request.requestId, {
            budget_cap_action: 'raise_5',
          });
        }
      },
    });
    cleanups.push(() => driverA.close());

    const outcomeA = await (await driverA.submitInput('sess_cap_approve', 'Run two steps')).completion;
    assert.equal(outcomeA.stopReason, 'end_turn');
    assert.equal(outcomeA.text, 'Completed all steps cleanly after cap raise.');
    assert.deepEqual(executedTools, [1, 2]);
    assert.equal(budgetState.maxSteps, 6);
    assert.equal(
      eventsA.some((e) => e.type === 'question.asked' && e.request.requestId.startsWith('qreq_budget_')),
      true,
      'Expected budget cap pause via question.asked',
    );
    assert.equal(
      eventsA.some((e) => e.type === 'session.updated' && e.status === 'waiting_question'),
      true,
    );

    // Scenario B: Spend cap reached before turn starts -> user declines -> clean cancelled stop without calling LLM
    const callsBeforeB = openAiCallCount;
    const eventsB: ManagedDriverEvent[] = [];
    const driverB = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-budget-cap',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Test spend cap.',
      getSessionBudgetState: () => ({
        currentSteps: 2,
        currentSpendUsd: 1.25,
        maxSpendUsd: 1.0,
      }),
      onEvent: (ev) => {
        eventsB.push(ev);
        if (ev.type === 'question.asked') {
          driverB.answerQuestion('sess_cap_decline', ev.request.requestId, {
            budget_cap_action: 'stop',
          });
        }
      },
    });
    cleanups.push(() => driverB.close());

    const outcomeB = await (await driverB.submitInput('sess_cap_decline', 'Continue work')).completion;
    assert.equal(outcomeB.stopReason, 'cancelled');
    assert.equal(openAiCallCount, callsBeforeB, 'Declining pre-turn spend cap must not invoke LLM');
    assert.equal(
      eventsB.some((e) => e.type === 'question.asked' && /estimated spend cap/i.test(e.request.questions[0]?.question ?? '')),
      true,
    );

    // Scenario C: Unpriced model (currentSpendUsd === null) skips spend cap cleanly
    openAiCallCount = 2; // Next call returns final completion immediately
    const eventsC: ManagedDriverEvent[] = [];
    const driverC = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'custom:relay',
        model: 'custom-unpriced',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-budget-cap',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Test unpriced spend cap bypass.',
      getSessionBudgetState: () => ({
        currentSteps: 0,
        currentSpendUsd: null,
        maxSpendUsd: 0.01,
      }),
      onEvent: (ev) => eventsC.push(ev),
    });
    cleanups.push(() => driverC.close());

    const outcomeC = await (await driverC.submitInput('sess_cap_unpriced', 'Hello')).completion;
    assert.equal(outcomeC.stopReason, 'end_turn');
    assert.equal(
      eventsC.some((e) => e.type === 'question.asked'),
      false,
      'Spend cap must not fire when model pricing is unavailable',
    );
  });

  it('overlaps pre-turn emits with fxSession.prompt(), preserves FIFO causal order, drains before completion/cancel, and trims delta payloads', async () => {
    const timeline: string[] = [];
    const emittedEvents: ManagedDriverEvent[] = [];
    let emitSeq = 0;

    let releaseSessionUpdated!: () => void;
    const sessionUpdatedGate = new Promise<void>((resolve) => {
      releaseSessionUpdated = resolve;
    });

    let releaseTurnStarted!: () => void;
    const turnStartedGate = new Promise<void>((resolve) => {
      releaseTurnStarted = resolve;
    });

    let promptStartedBeforePreTurnSettled = false;
    let sessionUpdatedResolved = false;
    let turnStartedResolved = false;

    const driver = new ManagedFxDriver({
      agentName: 'test-overlap-and-trim',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-test-overlap',
        effortMode: 'auto_fast',
      }),
      emitEvent: async (sessionId, payload) => {
        timeline.push(`emit.start:${payload.type}`);
        if (payload.type === 'session.updated' && payload.status === 'running') {
          await sessionUpdatedGate;
          sessionUpdatedResolved = true;
        } else if (payload.type === 'turn.started') {
          await turnStartedGate;
          turnStartedResolved = true;
        } else if (payload.type === 'text.delta' || payload.type === 'thought.delta') {
          await new Promise<void>((r) => setTimeout(r, 15));
        }
        emitSeq += 1;
        timeline.push(`emit.done:${payload.type}`);
        return {
          ...payload,
          seq: emitSeq,
          sessionId,
          timestamp: Date.now(),
        };
      },
      onEvent: (ev) => {
        emittedEvents.push(ev);
      },
      createAgent: () =>
        ({
          newSessionId: async () => 'wrun_mock_overlap',
          session: () => ({
            prompt: () => {
              timeline.push('prompt.started');
              promptStartedBeforePreTurnSettled = !sessionUpdatedResolved && !turnStartedResolved;
              // Release the slow pre-turn emit gates now that prompt() has already begun.
              releaseSessionUpdated();
              releaseTurnStarted();

              const stream = (async function* () {
                yield { type: 'reasoning_delta', delta: 'Step 1. ' };
                yield { type: 'reasoning_delta', delta: 'Step 2.' };
                yield { type: 'text_delta', delta: 'Hello ' };
                yield { type: 'text_delta', delta: 'world!' };
                yield { type: 'tool_start', id: 'call_1', name: 'echo_tool', input: { a: 1 } };
                yield { type: 'tool_end', id: 'call_1', name: 'echo_tool', isError: false, content: 'ok' };
                yield { type: 'text_delta', delta: 'Done.' };
              })();

              return {
                [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                result: Promise.resolve({
                  stopReason: 'end_turn',
                  usage: { inputTokens: 10, outputTokens: 5 },
                }),
              };
            },
            steer: async () => ({ messageId: 'msg_steer' }),
            cancel: async () => {},
          }),
          close: async () => {},
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
    });
    cleanups.push(() => driver.close());

    const sub = await driver.submitInput('sess_overlap', 'Hi there');
    const completion = await sub.completion;

    assert.equal(
      promptStartedBeforePreTurnSettled,
      true,
      'fxSession.prompt() must start before slow pre-turn emitEvent callbacks resolve',
    );
    assert.equal(completion.stopReason, 'end_turn');
    assert.equal(completion.text, 'Hello world!\n\nDone.');
    assert.equal(completion.thought, 'Step 1. Step 2.');

    // Strict FIFO causal order and monotonic seq numbers
    const types = emittedEvents.map((e) => e.type);
    assert.deepEqual(types, [
      'session.updated',
      'turn.started',
      'thought.delta',
      'thought.delta',
      'text.delta',
      'text.delta',
      'tool.started',
      'tool.completed',
      'text.delta',
      'turn.completed',
      'session.updated',
    ]);
    for (let i = 1; i < emittedEvents.length; i += 1) {
      assert.equal(
        emittedEvents[i]!.seq > emittedEvents[i - 1]!.seq,
        true,
        `Event seq must be strictly monotonic at index ${i}`,
      );
    }

    // All queued pre-turn and delta emits must have completed BEFORE turn.completed and final session.updated finished
    const lastTurnCompletedDone = timeline.indexOf('emit.done:turn.completed');
    const lastTextDeltaDone = timeline.lastIndexOf('emit.done:text.delta');
    const lastThoughtDeltaDone = timeline.lastIndexOf('emit.done:thought.delta');
    assert.ok(lastTurnCompletedDone > lastTextDeltaDone, 'turn.completed must finish after all text.delta emits');
    assert.ok(lastTurnCompletedDone > lastThoughtDeltaDone, 'turn.completed must finish after all thought.delta emits');

    // Trimmed delta payloads: omit accumulated text/thought on deltas, keep full strings on turn.completed
    const textDeltas = emittedEvents.filter(
      (e): e is Extract<ManagedDriverEvent, { type: 'text.delta' }> => e.type === 'text.delta',
    );
    const thoughtDeltas = emittedEvents.filter(
      (e): e is Extract<ManagedDriverEvent, { type: 'thought.delta' }> => e.type === 'thought.delta',
    );
    assert.equal(textDeltas.length, 3);
    assert.equal(thoughtDeltas.length, 2);
    for (const d of textDeltas) {
      assert.equal(d.text, undefined, 'text.delta must omit accumulated text field');
      assert.equal('text' in d, false, 'text.delta must not include text property');
    }
    for (const d of thoughtDeltas) {
      assert.equal(d.thought, undefined, 'thought.delta must omit accumulated thought field');
      assert.equal('thought' in d, false, 'thought.delta must not include thought property');
    }
    assert.equal(
      textDeltas.map((d) => d.delta).join(''),
      'Hello world!\n\nDone.',
      'Replaying text.delta chunks must reconstruct the full reply',
    );
    assert.equal(
      thoughtDeltas.map((d) => d.delta).join(''),
      'Step 1. Step 2.',
      'Replaying thought.delta chunks must reconstruct the full thought',
    );
    const completedEv = emittedEvents.find(
      (e): e is Extract<ManagedDriverEvent, { type: 'turn.completed' }> => e.type === 'turn.completed',
    );
    assert.equal(completedEv?.text, 'Hello world!\n\nDone.');
    assert.equal(completedEv?.thought, 'Step 1. Step 2.');
  });

  it('waits for queued pre-turn and delta emissions to drain before resolving cancelled turn completion', async () => {
    let pendingEmitCount = 0;
    let pendingAtResolve = -1;
    const emitted: ManagedDriverEvent[] = [];
    let seq = 0;

    let notifyFirstDeltaYielded!: () => void;
    const firstDeltaYielded = new Promise<void>((r) => {
      notifyFirstDeltaYielded = r;
    });

    const driver = new ManagedFxDriver({
      agentName: 'test-cancel-drain',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'sk-test-cancel-drain',
        effortMode: 'auto_fast',
      }),
      emitEvent: async (sessionId, payload) => {
        pendingEmitCount += 1;
        try {
          if (
            payload.type === 'session.updated' ||
            payload.type === 'turn.started' ||
            payload.type === 'text.delta'
          ) {
            await new Promise<void>((r) => setTimeout(r, 20));
          }
          seq += 1;
          return {
            ...payload,
            seq,
            sessionId,
            timestamp: Date.now(),
          };
        } finally {
          pendingEmitCount -= 1;
        }
      },
      onEvent: (ev) => emitted.push(ev),
      createAgent: () =>
        ({
          newSessionId: async () => 'wrun_mock_cancel_drain',
          session: () => ({
            prompt: (_input: unknown, opts?: { signal?: AbortSignal }) => {
              const stream = (async function* () {
                yield { type: 'text_delta', delta: 'Partial ' };
                notifyFirstDeltaYielded();
                await new Promise<void>((_resolve, reject) => {
                  const onAbort = () => reject(new Error('Aborted'));
                  if (opts?.signal?.aborted) {
                    onAbort();
                    return;
                  }
                  opts?.signal?.addEventListener('abort', onAbort, { once: true });
                });
              })();
              return {
                [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                result: Promise.resolve({ stopReason: 'cancelled' }),
              };
            },
            steer: async () => ({ messageId: 'msg_steer' }),
            cancel: async () => {},
          }),
          close: async () => {},
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
    });
    cleanups.push(() => driver.close());

    const sub = await driver.submitInput('sess_cancel_drain', 'Stream until cancelled');
    await firstDeltaYielded;
    await driver.cancelSession('sess_cancel_drain');
    const done = await sub.completion;
    pendingAtResolve = pendingEmitCount;

    assert.equal(done.stopReason, 'cancelled');
    assert.equal(done.text, 'Partial ');
    assert.equal(pendingAtResolve, 0, 'All queued emits must drain before cancelled completion resolves');
    assert.deepEqual(
      emitted.map((e) => e.type),
      ['session.updated', 'turn.started', 'text.delta', 'turn.completed', 'session.updated'],
    );
    for (let i = 1; i < emitted.length; i += 1) {
      assert.equal(emitted[i]!.seq > emitted[i - 1]!.seq, true);
    }
  });
});
