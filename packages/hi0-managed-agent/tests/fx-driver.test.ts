import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, describe, it } from 'node:test';
import { AdaptiveEffortPolicy } from '../src/adaptive-effort.js';
import { ManagedFxDriver } from '../src/fx-driver.js';
import { composeManagedAgentInstructions, runWithManagedPromptOverlay } from '../src/prompts.js';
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

    const geminiHighCraft3d = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: '做个精细写实的第一人称射击游戏',
    });
    assert.equal(geminiHighCraft3d.effort, 'high');

    const geminiInteractiveApp = policy.resolveModelOptions({
      sessionId: 's_policy',
      providerId: 'gemini',
      model: 'gemini-4-neon',
      effortMode: 'auto_fast',
      promptText: '帮我做一个番茄钟计时器',
    });
    assert.equal(geminiInteractiveApp.effort, 'medium');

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
    const completion = await (
      await driver.submitInput('sess_par', 'Check these service logs and summarize any anomalies')
    ).completion;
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

      const completion = await (
        await driver.submitInput(
          `sess_fail_${failingStep}`,
          'Check these service logs and summarize any anomalies',
        )
      ).completion;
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

  it('emits turn.failed and session.updated(error) when pre-turn budget hooks or prompt emit throw', async () => {
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        await readJsonBody(req);
        sendOpenAiSse(res, { content: 'Should not reach LLM on pre-turn error.' });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => openAiServer.close(() => resolve())));

    const baseConfig = async (): Promise<ManagedResolvedProviderConfig> => ({
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test-preturn-err',
      effortMode: 'auto_fast',
    });

    // Case 1: getSessionBudgetState throws
    const events1: ManagedDriverEvent[] = [];
    const driver1 = new ManagedFxDriver({
      resolveProviderConfig: baseConfig,
      instructions: () => 'Test pre-turn budget lookup throw.',
      getSessionBudgetState: () => {
        throw new Error('budget store unavailable');
      },
      onEvent: (ev) => events1.push(ev),
    });
    cleanups.push(() => driver1.close());

    const outcome1 = await (await driver1.submitInput('sess_preturn_lookup_err', 'Hi')).completion;
    assert.equal(outcome1.stopReason, 'error');
    assert.match(outcome1.error ?? '', /budget store unavailable/);
    assert.equal(driver1.isSessionRunning('sess_preturn_lookup_err'), false);
    assert.equal(
      events1.some((e) => e.type === 'turn.failed' && /budget store unavailable/.test(e.error)),
      true,
    );
    assert.equal(
      events1.some((e) => e.type === 'session.updated' && e.status === 'error'),
      true,
    );

    // Case 2: onSessionBudgetUpdated throws after user approves raising cap
    const events2: ManagedDriverEvent[] = [];
    const driver2 = new ManagedFxDriver({
      resolveProviderConfig: baseConfig,
      instructions: () => 'Test pre-turn budget update throw.',
      getSessionBudgetState: () => ({
        currentSteps: 5,
        maxSteps: 5,
      }),
      onSessionBudgetUpdated: async () => {
        throw new Error('budget persist failed');
      },
      onEvent: (ev) => {
        events2.push(ev);
        if (ev.type === 'question.asked') {
          void driver2.answerQuestion('sess_preturn_update_err', ev.request.requestId, {
            budget_cap_action: 'raise_5',
          });
        }
      },
    });
    cleanups.push(() => driver2.close());

    const outcome2 = await (await driver2.submitInput('sess_preturn_update_err', 'Hi')).completion;
    assert.equal(outcome2.stopReason, 'error');
    assert.match(outcome2.error ?? '', /budget persist failed/);
    assert.equal(driver2.isSessionRunning('sess_preturn_update_err'), false);
    assert.equal(driver2.getPendingQuestion('sess_preturn_update_err'), null);
    assert.equal(
      events2.some((e) => e.type === 'turn.failed' && /budget persist failed/.test(e.error)),
      true,
    );
    assert.equal(
      events2.some((e) => e.type === 'session.updated' && e.status === 'error'),
      true,
    );

    // Case 3: emitEvent throws during pre-turn budget prompt setup (question.asked)
    const events3: ManagedDriverEvent[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const driver3 = new ManagedFxDriver({
        resolveProviderConfig: baseConfig,
        instructions: () => 'Test pre-turn emit throw.',
        getSessionBudgetState: () => ({
          currentSteps: 5,
          maxSteps: 5,
        }),
        emitEvent: (_sessionId, payload) => {
          if (payload.type === 'question.asked') {
            throw new Error('emit sink failure');
          }
        },
        onEvent: (ev) => events3.push(ev),
      });
      cleanups.push(() => driver3.close());

      const outcome3 = await (await driver3.submitInput('sess_preturn_emit_err', 'Hi')).completion;
      assert.equal(outcome3.stopReason, 'error');
      assert.match(outcome3.error ?? '', /emit sink failure/);
      assert.equal(driver3.isSessionRunning('sess_preturn_emit_err'), false);
      assert.equal(driver3.getPendingQuestion('sess_preturn_emit_err'), null);
      assert.equal(
        events3.some((e) => e.type === 'turn.failed' && /emit sink failure/.test(e.error)),
        true,
      );
      assert.equal(
        events3.some((e) => e.type === 'session.updated' && e.status === 'error'),
        true,
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, 'Must not produce unhandled rejections on emit error');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('settles prompt waits cleanly without unhandled rejections or lock deadlocks when emitEvent throws', async () => {
    let openAiCallCount = 0;
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        await readJsonBody(req);
        openAiCallCount += 1;
        if (openAiCallCount === 1) {
          sendOpenAiSse(res, {
            toolCalls: [
              {
                id: 'tc_ask_emit_err',
                name: 'ask_user_questions',
                arguments: {
                  questions: [
                    {
                      id: 'q1',
                      question: 'Proceed?',
                      options: [{ id: 'yes', label: 'Yes' }],
                    },
                  ],
                },
              },
            ],
          });
          return;
        }
        if (openAiCallCount === 2) {
          sendOpenAiSse(res, { content: 'Recovered after ask_user_questions emit error.' });
          return;
        }
        if (openAiCallCount === 3) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_budget_emit_step1', name: 'work_tool', arguments: { n: 1 } }],
          });
          return;
        }
        if (openAiCallCount === 4) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_budget_emit_step2', name: 'work_tool', arguments: { n: 2 } }],
          });
          return;
        }
        if (openAiCallCount === 5) {
          sendOpenAiSse(res, { content: 'Recovered after mid-turn budget emit error.' });
          return;
        }
        if (openAiCallCount === 6) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_after_unlock', name: 'work_tool', arguments: { n: 3 } }],
          });
          return;
        }
        sendOpenAiSse(res, { content: 'Subsequent tool call ran without deadlock.' });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => openAiServer.close(() => resolve())));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // Subcase A: emitEvent throws during ask_user_questions
      const eventsAsk: ManagedDriverEvent[] = [];
      const driverAsk = new ManagedFxDriver({
        resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-test-emit-err',
          effortMode: 'auto_fast',
        }),
        instructions: () => 'Ask a question.',
        emitEvent: (_sessionId, payload) => {
          if (payload.type === 'question.asked') {
            throw new Error('question emit failed');
          }
        },
        onEvent: (ev) => eventsAsk.push(ev),
      });
      cleanups.push(() => driverAsk.close());

      const askOutcome = await (await driverAsk.submitInput('sess_ask_emit_err', 'Ask me')).completion;
      assert.equal(askOutcome.stopReason, 'end_turn');
      assert.equal(askOutcome.text, 'Recovered after ask_user_questions emit error.');
      assert.equal(driverAsk.getPendingQuestion('sess_ask_emit_err'), null);
      assert.equal(driverAsk.isSessionRunning('sess_ask_emit_err'), false);

      // Subcase B: emitEvent throws during mid-turn budget-cap prompt inside withSessionBudgetLock
      let failQuestionEmit = true;
      let maxSteps: number | null = 1;
      const executed: number[] = [];

      const driverBudget = new ManagedFxDriver({
        resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-test-emit-err',
          effortMode: 'auto_fast',
        }),
        instructions: () => 'Run work_tool.',
        tools: () => [
          {
            name: 'work_tool',
            description: 'Does work',
            idempotent: true,
            inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
            execute: async (args) => {
              const n = Number((args as { n?: number }).n ?? 0);
              executed.push(n);
              return { ok: true, n };
            },
          },
        ],
        getSessionBudgetState: () => ({
          currentSteps: 0,
          maxSteps,
        }),
        emitEvent: (_sessionId, payload) => {
          if (failQuestionEmit && payload.type === 'question.asked') {
            throw new Error('mid-turn budget emit failed');
          }
        },
      });
      cleanups.push(() => driverBudget.close());

      const budgetOutcome1 = await (
        await driverBudget.submitInput('sess_mid_emit_err', 'Run tool')
      ).completion;
      assert.equal(budgetOutcome1.stopReason, 'end_turn');
      assert.equal(driverBudget.getPendingQuestion('sess_mid_emit_err'), null);
      assert.deepEqual(executed, [1], 'Step 2 must not execute when mid-turn budget prompt emit fails');

      // Now raise cap and ensure budgetGateLocks was released so a second turn runs cleanly!
      failQuestionEmit = false;
      maxSteps = 10;
      const budgetOutcome2 = await (
        await driverBudget.submitInput('sess_mid_emit_err', 'Run tool again')
      ).completion;
      assert.equal(budgetOutcome2.stopReason, 'end_turn');
      assert.equal(budgetOutcome2.text, 'Subsequent tool call ran without deadlock.');
      assert.deepEqual(executed, [1, 3]);

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(unhandled.length, 0, 'Must not produce unhandled rejections');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('expires unanswered user questions and budget prompts at configured timeouts and releases locks', async () => {
    let openAiCallCount = 0;
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        await readJsonBody(req);
        openAiCallCount += 1;
        if (openAiCallCount === 1) {
          sendOpenAiSse(res, {
            toolCalls: [
              {
                id: 'tc_ask_timeout',
                name: 'ask_user_questions',
                arguments: {
                  questions: [
                    {
                      id: 'q1',
                      question: 'Choose a color',
                      options: [{ id: 'blue', label: 'Blue' }],
                    },
                  ],
                },
              },
            ],
          });
          return;
        }
        if (openAiCallCount === 2) {
          sendOpenAiSse(res, { content: 'Continued after question timeout.' });
          return;
        }
        if (openAiCallCount === 3) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_budget_timeout_step1', name: 'work_tool', arguments: { n: 1 } }],
          });
          return;
        }
        if (openAiCallCount === 4) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_budget_timeout_step2', name: 'work_tool', arguments: { n: 2 } }],
          });
          return;
        }
        if (openAiCallCount === 5) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_budget_after_timeout', name: 'work_tool', arguments: { n: 3 } }],
          });
          return;
        }
        sendOpenAiSse(res, { content: 'Ran after budget timeout unlocked session.' });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => openAiServer.close(() => resolve())));

    // Subcase A: ask_user_questions times out
    const askEvents: ManagedDriverEvent[] = [];
    const driverAsk = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-timeout',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Ask a question.',
      questionTimeoutMs: 40,
      onEvent: (ev) => askEvents.push(ev),
    });
    cleanups.push(() => driverAsk.close());

    const askOutcome = await (await driverAsk.submitInput('sess_q_timeout', 'Ask')).completion;
    assert.equal(askOutcome.stopReason, 'end_turn');
    assert.equal(askOutcome.text, 'Continued after question timeout.');
    assert.equal(driverAsk.getPendingQuestion('sess_q_timeout'), null);
    assert.equal(driverAsk.isSessionRunning('sess_q_timeout'), false);
    const askStatuses = askEvents
      .filter((e): e is Extract<ManagedDriverEvent, { type: 'session.updated' }> => e.type === 'session.updated')
      .map((e) => e.status);
    assert.ok(askStatuses.includes('waiting_question'));
    assert.equal(askStatuses[askStatuses.length - 1], 'idle');

    // Subcase B: mid-turn budget_cap prompt times out, releases budgetGateLocks & activeRuns, transitions out of waiting_question
    const budgetEvents: ManagedDriverEvent[] = [];
    let maxSteps: number | null = 1;
    const executed: number[] = [];

    const driverBudget = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-timeout',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Run work_tool.',
      budgetPromptTimeoutMs: 40,
      tools: () => [
        {
          name: 'work_tool',
          description: 'Does work',
          idempotent: true,
          inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
          execute: async (args) => {
            const n = Number((args as { n?: number }).n ?? 0);
            executed.push(n);
            return { ok: true, n };
          },
        },
      ],
      getSessionBudgetState: () => ({ currentSteps: 0, maxSteps }),
      onEvent: (ev) => {
        budgetEvents.push(ev);
      },
    });
    cleanups.push(() => driverBudget.close());

    const budgetOutcome = await (
      await driverBudget.submitInput('sess_b_timeout', 'Do work')
    ).completion;
    assert.equal(budgetOutcome.stopReason, 'cancelled');
    assert.equal(driverBudget.getPendingQuestion('sess_b_timeout'), null);
    assert.equal(driverBudget.isSessionRunning('sess_b_timeout'), false);
    assert.deepEqual(executed, [1], 'Timed out mid-turn budget prompt must not allow step 2 execution');
    const budgetStatuses = budgetEvents
      .filter((e): e is Extract<ManagedDriverEvent, { type: 'session.updated' }> => e.type === 'session.updated')
      .map((e) => e.status);
    assert.ok(budgetStatuses.includes('waiting_question'));
    assert.equal(budgetStatuses[budgetStatuses.length - 1], 'cancelled');

    // Verify budgetGateLocks was released by running another turn after raising cap
    maxSteps = 10;
    const afterTimeoutOutcome = await (
      await driverBudget.submitInput('sess_b_timeout', 'Retry after cap raise')
    ).completion;
    assert.equal(afterTimeoutOutcome.stopReason, 'end_turn');
    assert.equal(afterTimeoutOutcome.text, 'Ran after budget timeout unlocked session.');
    assert.deepEqual(executed, [1, 3]);
  });

  it('settles all queued follow-up promises with stopReason cancelled when a budget-cap prompt is stopped or declined', async () => {
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        await readJsonBody(req);
        sendOpenAiSse(res, { content: 'Should not run after budget stop.' });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => openAiServer.close(() => resolve())));

    const runStopCase = async (
      sessionId: string,
      answerPayload: { budget_cap_action: string } | { action: 'declined'; answers: Record<string, never> },
    ) => {
      let resolvePromptReady!: (requestId: string) => void;
      const promptReady = new Promise<string>((resolve) => {
        resolvePromptReady = resolve;
      });

      const driver = new ManagedFxDriver({
        resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-test-budget-stop-queue',
          effortMode: 'auto_fast',
        }),
        instructions: () => 'Test budget stop queue settlement.',
        getSessionBudgetState: () => ({
          currentSteps: 5,
          maxSteps: 5,
        }),
        onEvent: (ev) => {
          if (ev.type === 'question.asked') {
            resolvePromptReady(ev.request.requestId);
          }
        },
      });
      cleanups.push(() => driver.close());

      const first = await driver.submitInput(sessionId, 'Initial turn');
      const requestId = await promptReady;

      const followup1 = await driver.submitInput(sessionId, 'Followup 1', { mode: 'followup' });
      const followup2 = await driver.submitInput(sessionId, 'Followup 2', { mode: 'followup' });
      assert.equal(followup1.action, 'queued_followup');
      assert.equal(followup2.action, 'queued_followup');

      await driver.answerQuestion(sessionId, requestId, answerPayload);

      const [firstDone, f1Done, f2Done] = await Promise.all([
        first.completion,
        followup1.completion,
        followup2.completion,
      ]);
      assert.equal(firstDone.stopReason, 'cancelled');
      assert.equal(f1Done.stopReason, 'cancelled');
      assert.equal(f2Done.stopReason, 'cancelled');
      assert.equal(driver.isSessionRunning(sessionId), false);
    };

    await runStopCase('sess_budget_stop_queue', { budget_cap_action: 'stop' });
    await runStopCase('sess_budget_decline_queue', { action: 'declined', answers: {} });
  });

  it('preserves active budget-cap prompt and queues input when submitInput is called with mode steer or auto', async () => {
    let openAiCallCount = 0;
    const receivedUserPrompts: string[] = [];
    const openAiServer = createServer(async (req, res) => {
      if (req.url?.includes('/chat/completions')) {
        const body = await readJsonBody(req);
        const messages = Array.isArray(body.messages)
          ? (body.messages as Array<{ role?: string; content?: string }>)
          : [];
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        if (typeof lastUser?.content === 'string') {
          receivedUserPrompts.push(lastUser.content);
        }
        openAiCallCount += 1;
        if (openAiCallCount === 1) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_steer_cap_1', name: 'echo_tool', arguments: { step: 1 } }],
          });
          return;
        }
        if (openAiCallCount === 2) {
          sendOpenAiSse(res, {
            toolCalls: [{ id: 'tc_steer_cap_2', name: 'echo_tool', arguments: { step: 2 } }],
          });
          return;
        }
        if (openAiCallCount === 3) {
          sendOpenAiSse(res, { content: 'Primary turn finished after cap raise.' });
          return;
        }
        sendOpenAiSse(res, { content: `Handled queued guidance #${openAiCallCount - 3}.` });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const port = (openAiServer.address() as AddressInfo).port;
    cleanups.push(() => new Promise<void>((resolve) => openAiServer.close(() => resolve())));

    let budgetState: { maxSteps?: number | null; maxSpendUsd?: number | null } = { maxSteps: 1 };
    const executedSteps: number[] = [];
    let resolveBudgetPrompt!: (requestId: string) => void;
    const budgetPromptReady = new Promise<string>((resolve) => {
      resolveBudgetPrompt = resolve;
    });

    const driver = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-steer-budget',
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Execute echo_tool.',
      tools: () => [
        {
          name: 'echo_tool',
          description: 'Echo step',
          idempotent: true,
          inputSchema: { type: 'object', properties: { step: { type: 'number' } } },
          execute: async (args) => {
            const step = Number((args as { step?: number }).step ?? 0);
            executedSteps.push(step);
            return { ok: true, step };
          },
        },
      ],
      getSessionBudgetState: () => ({
        currentSteps: 0,
        maxSteps: budgetState.maxSteps,
      }),
      onSessionBudgetUpdated: (_sessionId, updated) => {
        budgetState = { ...updated };
      },
      onEvent: (ev) => {
        if (ev.type === 'question.asked' && ev.request.requestId.startsWith('qreq_budget_')) {
          resolveBudgetPrompt(ev.request.requestId);
        }
      },
    });
    cleanups.push(() => driver.close());

    const sessionId = 'sess_steer_during_budget';
    const primary = await driver.submitInput(sessionId, 'Run two steps');
    const budgetRequestId = await budgetPromptReady;

    // Live steer & auto input arrive while paused on the budget-cap prompt
    const steerAttempt = await driver.submitInput(sessionId, 'Focus on summary after step 2', {
      mode: 'steer',
    });
    const autoAttempt = await driver.submitInput(sessionId, 'Also include bullet points', {
      mode: 'auto',
    });

    assert.equal(steerAttempt.action, 'queued_followup');
    assert.equal(autoAttempt.action, 'queued_followup');
    assert.equal(
      driver.getPendingQuestion(sessionId)?.requestId,
      budgetRequestId,
      'Budget-cap prompt must remain active after live steer/auto input',
    );
    assert.equal(driver.isSessionRunning(sessionId), true);

    // Approve raising the cap -> primary turn resumes and finishes, then queued inputs run cleanly
    await driver.answerQuestion(sessionId, budgetRequestId, { budget_cap_action: 'raise_5' });

    const [primaryDone, steerDone, autoDone] = await Promise.all([
      primary.completion,
      steerAttempt.completion,
      autoAttempt.completion,
    ]);
    assert.equal(primaryDone.stopReason, 'end_turn');
    assert.equal(primaryDone.text, 'Primary turn finished after cap raise.');
    assert.deepEqual(executedSteps, [1, 2]);
    assert.equal(steerDone.stopReason, 'end_turn');
    assert.equal(autoDone.stopReason, 'end_turn');
    assert.ok(receivedUserPrompts.includes('Focus on summary after step 2'));
    assert.ok(receivedUserPrompts.includes('Also include bullet points'));
  });

  it('keeps retired FxAgent open during concurrent signature switch until first turn ends, and reuses baseAgentName when idle', async () => {
    const createdAgents: Array<{
      name: string;
      closeCount: number;
    }> = [];

    let releaseFirstTurn!: () => void;
    const firstTurnGate = new Promise<void>((resolve) => {
      releaseFirstTurn = resolve;
    });
    let firstTurnPromptStarted!: () => void;
    const firstTurnPromptReady = new Promise<void>((resolve) => {
      firstTurnPromptStarted = resolve;
    });

    let activeModel = 'gpt-6.3-astra';

    const driver = new ManagedFxDriver({
      agentName: 'hi0-retire-test',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: activeModel,
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: `sk-${activeModel}`,
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Test concurrent retirement.',
      createAgent: (opts) => {
        const record = {
          name: opts.name ?? '',
          closeCount: 0,
        };
        createdAgents.push(record);
        const agentIdx = createdAgents.length - 1;
        return {
          newSessionId: async () => `wrun_retire_${agentIdx}_${Date.now()}`,
          session: () => ({
            prompt: () => {
              const stream = (async function* () {
                if (agentIdx === 0) {
                  firstTurnPromptStarted();
                  await firstTurnGate;
                  assert.equal(
                    record.closeCount,
                    0,
                    'First FxAgent must remain open while first turn is still running',
                  );
                }
                yield { type: 'text_delta', delta: `reply-from-${record.name}` };
              })();
              return {
                [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                result: Promise.resolve({ stopReason: 'end_turn' }),
              };
            },
            steer: async () => ({ messageId: 'msg_steer' }),
            cancel: async () => {},
          }),
          close: async () => {
            record.closeCount += 1;
          },
        } as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>;
      },
    });
    cleanups.push(() => driver.close());

    // Session 1 starts on generation 0 (baseAgentName)
    const firstSubmit = await driver.submitInput('sess_concurrent_1', 'First long turn');
    await firstTurnPromptReady;
    assert.equal(createdAgents.length, 1);
    assert.equal(createdAgents[0]!.name, 'hi0-retire-test');
    assert.equal(createdAgents[0]!.closeCount, 0);

    // Session 2 triggers a signature change (different apiKey) while session 1 is mid-turn
    activeModel = 'gpt-6.3-pro';
    const secondSubmit = await driver.submitInput('sess_concurrent_2', 'Second turn on new config');
    const secondDone = await secondSubmit.completion;
    assert.equal(secondDone.stopReason, 'end_turn');
    assert.equal(secondDone.text, 'reply-from-hi0-retire-test-1');
    assert.equal(createdAgents.length, 2);
    assert.equal(createdAgents[1]!.name, 'hi0-retire-test-1');
    assert.equal(
      createdAgents[0]!.closeCount,
      0,
      'Retired FxAgent must not close before session 1 completes',
    );

    // Finish session 1 -> retired agent closes immediately once active count reaches zero
    releaseFirstTurn();
    const firstDone = await firstSubmit.completion;
    assert.equal(firstDone.stopReason, 'end_turn');
    assert.equal(firstDone.text, 'reply-from-hi0-retire-test');
    assert.equal(
      createdAgents[0]!.closeCount,
      1,
      'Retired FxAgent must close once its active run count drops to zero',
    );
    assert.equal(createdAgents[1]!.closeCount, 0);

    // When idle (no other active runs), another signature switch reuses baseAgentName cleanly
    activeModel = 'gpt-6.3-idle';
    const thirdSubmit = await driver.submitInput('sess_concurrent_3', 'Idle switch turn');
    const thirdDone = await thirdSubmit.completion;
    assert.equal(thirdDone.stopReason, 'end_turn');
    assert.equal(createdAgents.length, 3);
    assert.equal(createdAgents[1]!.closeCount, 1);
    assert.equal(createdAgents[2]!.name, 'hi0-retire-test');
  });

  it('close() drains and closes this.fxAgent and all pending retiringAgents exactly once', async () => {
    const createdAgents: Array<{ name: string; closeCount: number }> = [];
    const promptStartedGates: Array<() => void> = [];
    const promptStartedPromises: Array<Promise<void>> = [];
    for (let i = 0; i < 3; i += 1) {
      promptStartedPromises.push(
        new Promise<void>((resolve) => {
          promptStartedGates.push(resolve);
        }),
      );
    }

    let configVersion = 1;
    const driver = new ManagedFxDriver({
      agentName: 'hi0-close-drain',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'openai',
        model: `gpt-v${configVersion}`,
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: `sk-v${configVersion}`,
        effortMode: 'auto_fast',
      }),
      instructions: () => 'Test close draining.',
      createAgent: (opts) => {
        const record = { name: opts.name ?? '', closeCount: 0 };
        const idx = createdAgents.length;
        createdAgents.push(record);
        return {
          newSessionId: async () => `wrun_drain_${idx}`,
          session: () => ({
            prompt: (_input: unknown, promptOpts?: { signal?: AbortSignal }) => {
              const stream = (async function* () {
                promptStartedGates[idx]?.();
                await new Promise<void>((resolve) => {
                  if (promptOpts?.signal?.aborted) {
                    resolve();
                    return;
                  }
                  promptOpts?.signal?.addEventListener('abort', () => resolve(), { once: true });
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
          close: async () => {
            record.closeCount += 1;
          },
        } as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>;
      },
    });
    cleanups.push(() => driver.close());

    // Start 3 concurrent sessions with distinct signatures -> 2 retiringAgents + 1 active fxAgent
    const run1 = await driver.submitInput('sess_drain_1', 'Turn 1');
    await promptStartedPromises[0];

    configVersion = 2;
    const run2 = await driver.submitInput('sess_drain_2', 'Turn 2');
    await promptStartedPromises[1];

    configVersion = 3;
    const run3 = await driver.submitInput('sess_drain_3', 'Turn 3');
    await promptStartedPromises[2];

    assert.equal(createdAgents.length, 3);
    assert.deepEqual(
      createdAgents.map((a) => a.closeCount),
      [0, 0, 0],
    );

    // Calling close() (even twice) must close active fxAgent and every retiring agent exactly once
    await driver.close();
    await Promise.all([run1.completion, run2.completion, run3.completion]);
    await driver.close();

    assert.deepEqual(
      createdAgents.map((a) => a.closeCount),
      [1, 1, 1],
      'Each FxAgent (active and retiring) must be closed exactly once',
    );
  });

  it('blocks Google tier escalation after tool_start or tool_end events even when assistant text is empty', async () => {
    for (const scenario of ['tool_start_only', 'tool_start_and_end'] as const) {
      let promptCalls = 0;
      const driver = new ManagedFxDriver({
        agentName: `hi0-no-escalate-${scenario}`,
        resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
          providerId: 'gemini',
          model: 'auto',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'test-google-key',
          effortMode: 'auto_fast',
          routingMode: 'official_google',
        }),
        instructions: () => 'Test Google escalation safety.',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              answers: {
                needs_frontier_model: { type: 'noul', noul: 0.05, confidence: 0.95 },
                needs_deep_thinking_effort: { type: 'noul', noul: 0.05, confidence: 0.95 },
                explicit_deep_or_audit_intent: { type: 'noul', noul: 0.02, confidence: 0.96 },
                user_correction_or_retry_signal: { type: 'noul', noul: 0.02, confidence: 0.96 },
              },
              usage: { total_input_tokens: 32 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        resilientFetch: {
          initialBackoffMs: 1,
          maxBackoffMs: 5,
        },
        createAgent: () =>
          ({
            newSessionId: async () => `wrun_google_tool_${scenario}`,
            session: () => ({
              prompt: () => {
                promptCalls += 1;
                const stream = (async function* () {
                  yield {
                    type: 'tool_start',
                    id: 'call_side_effect',
                    name: 'send_email',
                    input: { to: 'user@example.com' },
                  };
                  if (scenario === 'tool_start_and_end') {
                    yield {
                      type: 'tool_end',
                      id: 'call_side_effect',
                      name: 'send_email',
                      isError: false,
                      content: 'sent',
                    };
                  }
                })();
                return {
                  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                  result: Promise.resolve({
                    stopReason: 'error',
                    error: { message: 'Upstream 503 after tool execution' },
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

      const submitted = await driver.submitInput(`sess_google_${scenario}`, 'Send the email');
      const done = await submitted.completion;
      assert.equal(done.stopReason, 'error');
      assert.equal(done.text, '');
      assert.equal(
        promptCalls,
        1,
        `Google tier escalation must not replay turn after ${scenario}`,
      );
    }
  });

  it('applies abort-aware jittered backoff before Google tier escalation and aborts immediately on cancelSession', async () => {
    const decisionResponse = () =>
      new Response(
        JSON.stringify({
          answers: {
            needs_frontier_model: { type: 'noul', noul: 0.05, confidence: 0.95 },
            needs_deep_thinking_effort: { type: 'noul', noul: 0.05, confidence: 0.95 },
            explicit_deep_or_audit_intent: { type: 'noul', noul: 0.02, confidence: 0.96 },
            user_correction_or_retry_signal: { type: 'noul', noul: 0.02, confidence: 0.96 },
          },
          usage: { total_input_tokens: 32 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    // Part 1: Clean pre-activity error waits for jittered exponential backoff before escalating
    const recordedDelays: number[] = [];
    let attemptCount = 0;
    const driver = new ManagedFxDriver({
      agentName: 'hi0-google-backoff',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'gemini',
        model: 'auto',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'test-google-key',
        effortMode: 'auto_fast',
        routingMode: 'official_google',
      }),
      instructions: () => 'Test Google escalation backoff.',
      fetchImpl: async () => decisionResponse(),
      resilientFetch: {
        initialBackoffMs: 200,
        maxBackoffMs: 1_000,
        random: () => 0.5, // multiplier 1.0x -> attempt 0: 200ms, attempt 1: 400ms
        sleep: async (ms) => {
          recordedDelays.push(ms);
        },
      },
      createAgent: () =>
        ({
          newSessionId: async () => 'wrun_google_backoff_ok',
          session: () => ({
            prompt: () => {
              attemptCount += 1;
              const currentAttempt = attemptCount;
              const stream = (async function* () {
                if (currentAttempt === 3) {
                  yield { type: 'text_delta', delta: 'Recovered on deep tier' };
                }
              })();
              return {
                [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                result: Promise.resolve(
                  currentAttempt < 3
                    ? { stopReason: 'error', error: { message: 'HTTP 503 Service Unavailable' } }
                    : { stopReason: 'end_turn' },
                ),
              };
            },
            steer: async () => ({ messageId: 'msg_steer' }),
            cancel: async () => {},
          }),
          close: async () => {},
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
    });
    cleanups.push(() => driver.close());

    const okTurn = await driver.submitInput('sess_google_backoff_ok', 'Summarize status');
    const okDone = await okTurn.completion;
    assert.equal(okDone.stopReason, 'end_turn');
    assert.equal(okDone.text, 'Recovered on deep tier');
    assert.equal(attemptCount, 3);
    assert.deepEqual(
      recordedDelays,
      [200, 400],
      'Escalation must wait with exponential backoff before each escalated tier attempt',
    );

    // Part 2: Cancelling during default setTimeout escalation backoff aborts immediately without invoking next tier
    let cancelAttemptCount = 0;
    let firstPromptDoneResolve!: () => void;
    const firstPromptDone = new Promise<void>((resolve) => {
      firstPromptDoneResolve = resolve;
    });

    const cancelDriver = new ManagedFxDriver({
      agentName: 'hi0-google-backoff-cancel',
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'gemini',
        model: 'auto',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'test-google-key',
        effortMode: 'auto_fast',
        routingMode: 'official_google',
      }),
      instructions: () => 'Test Google escalation backoff abort.',
      fetchImpl: async () => decisionResponse(),
      resilientFetch: {
        initialBackoffMs: 3_000,
        maxBackoffMs: 4_000,
        random: () => 0.5,
      },
      createAgent: () =>
        ({
          newSessionId: async () => 'wrun_google_backoff_cancel',
          session: () => ({
            prompt: () => {
              cancelAttemptCount += 1;
              const stream = (async function* () {
                firstPromptDoneResolve();
              })();
              return {
                [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                result: Promise.resolve({
                  stopReason: 'error',
                  error: { message: 'HTTP 429 Too Many Requests' },
                }),
              };
            },
            steer: async () => ({ messageId: 'msg_steer' }),
            cancel: async () => {},
          }),
          close: async () => {},
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
    });
    cleanups.push(() => cancelDriver.close());

    const cancelTurn = await cancelDriver.submitInput('sess_google_backoff_cancel', 'Run check');
    await firstPromptDone;
    // Allow microtasks to enter the default setTimeout backoff wait
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const cancelStartedAt = Date.now();
    await cancelDriver.cancelSession('sess_google_backoff_cancel');
    const cancelledDone = await cancelTurn.completion;
    const cancelElapsedMs = Date.now() - cancelStartedAt;

    assert.equal(cancelledDone.stopReason, 'cancelled');
    assert.equal(
      cancelAttemptCount,
      1,
      'Cancelled turn must not proceed to the escalated Google model tier',
    );
    assert.ok(
      cancelElapsedMs < 500,
      `Expected immediate cancellation during backoff wait, took ${cancelElapsedMs}ms`,
    );
  });

  it('falls back from model auto to best discovered public Gemini model when key lacks modern Google stack', async () => {
    const decisionRequests: string[] = [];
    const interactionModels: string[] = [];
    const events: ManagedDriverEvent[] = [];

    const driver = new ManagedFxDriver({
      resolveProviderConfig: async (): Promise<ManagedResolvedProviderConfig> => ({
        providerId: 'gemini',
        model: 'auto',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'AIzaSyPublicKeyOnly123456',
        effortMode: 'auto_fast',
        routingMode: 'official_google',
        discoveredModels: ['gemini-2.5-flash', 'gemini-2.5-pro'],
      }),
      onEvent: (ev) => events.push(ev),
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const rawText =
          typeof init?.body === 'string'
            ? init.body
            : init?.body instanceof Uint8Array
              ? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString(
                  'utf8',
                )
              : '{}';
        const body = JSON.parse(rawText) as Record<string, unknown>;
        if (url.endsWith('/v1beta/decisions')) {
          decisionRequests.push(url);
          return new Response('{}', { status: 404 });
        }
        if (url.includes('/v1beta/interactions')) {
          const requestedModel = String(body.model ?? '');
          interactionModels.push(requestedModel);
          const sse = [
            `event: interaction.created\ndata: ${JSON.stringify({ event_type: 'interaction.created', interaction: { id: 'inter_pub_1', status: 'in_progress' } })}\n\n`,
            `event: step.start\ndata: ${JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } })}\n\n`,
            `event: step.delta\ndata: ${JSON.stringify({ event_type: 'step.delta', index: 0, delta: { type: 'text', text: `Public reply from ${requestedModel}` } })}\n\n`,
            `event: step.stop\ndata: ${JSON.stringify({ event_type: 'step.stop', index: 0 })}\n\n`,
            `event: interaction.completed\ndata: ${JSON.stringify({ event_type: 'interaction.completed', interaction: { id: 'inter_pub_1', status: 'completed', usage: { total_input_tokens: 10, total_output_tokens: 5, total_tokens: 15 } } })}\n\n`,
          ].join('');
          return new Response(sse, {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          });
        }
        return new Response('{}', { status: 200 });
      },
    });
    cleanups.push(() => driver.close());

    const res = await (await driver.submitInput('sess_public_gemini', 'Summarize this file')).completion;
    assert.equal(res.stopReason, 'end_turn');
    assert.equal(decisionRequests.length, 0, 'Public Gemini key must not call /v1beta/decisions');
    assert.deepEqual(interactionModels, ['gemini-2.5-pro']);
    const turnStarted = events.find(
      (e): e is Extract<ManagedDriverEvent, { type: 'turn.started' }> => e.type === 'turn.started',
    );
    assert.equal(turnStarted?.model, 'gemini-2.5-pro');
  });

  it('settles buffered steer and auto promises on setup failure, pre-turn budget cap denial, cancelSession during setup, and normal turn startup', async () => {
    const baseConfig: ManagedResolvedProviderConfig = {
      providerId: 'openai',
      model: 'gpt-5',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test-buffered-steer',
      effortMode: 'auto_fast',
    };

    // 1. Setup failure rejects concurrent buffered `steer` and `auto` inputs instead of hanging
    {
      let rejectConfig!: (err: Error) => void;
      const configGate = new Promise<ManagedResolvedProviderConfig>((_, reject) => {
        rejectConfig = reject;
      });

      const driver = new ManagedFxDriver({
        agentName: 'hi0-buffered-steer-setup-fail',
        resolveProviderConfig: () => configGate,
        instructions: () => 'Test buffered steer setup failure.',
      });
      cleanups.push(() => driver.close());

      const started = await driver.submitInput('sess_steer_setup_fail', 'Initial prompt');
      assert.equal(started.action, 'started');

      const steerPromise = driver.submitInput('sess_steer_setup_fail', 'Buffered explicit steer', {
        mode: 'steer',
      });
      const autoPromise = driver.submitInput('sess_steer_setup_fail', 'Buffered auto steer', {
        mode: 'auto',
      });

      rejectConfig(new Error('Provider credentials missing'));

      const [steerRes, autoRes, done] = await Promise.all([
        steerPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        autoPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        started.completion,
      ]);

      assert.equal(done.stopReason, 'error');
      assert.match(done.error ?? '', /Provider credentials missing/);
      assert.equal(steerRes.ok, false);
      assert.match(String(steerRes.err), /Provider credentials missing/);
      assert.equal(autoRes.ok, false);
      assert.match(String(autoRes.err), /Provider credentials missing/);
    }

    // 2. Pre-turn budget cap denial rejects concurrent buffered `steer` and `auto` inputs
    {
      let resolveConfig!: (cfg: ManagedResolvedProviderConfig) => void;
      const configGate = new Promise<ManagedResolvedProviderConfig>((resolve) => {
        resolveConfig = resolve;
      });
      let promptCalled = false;

      const driver = new ManagedFxDriver({
        agentName: 'hi0-buffered-steer-budget-deny',
        resolveProviderConfig: () => configGate,
        instructions: () => 'Test buffered steer pre-turn budget cap denial.',
        getSessionBudgetState: () => ({
          currentSteps: 1,
          maxSteps: 1,
        }),
        onEvent: (ev) => {
          if (ev.type === 'question.asked' && ev.request.requestId.startsWith('qreq_budget_')) {
            driver.answerQuestion('sess_steer_budget_deny', ev.request.requestId, {
              budget_cap_action: 'stop',
            });
          }
        },
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_steer_budget_deny',
            session: () => ({
              prompt: () => {
                promptCalled = true;
                throw new Error('prompt should not be called when budget cap denies turn');
              },
              steer: async () => ({ messageId: 'msg_steer' }),
              cancel: async () => {},
            }),
            close: async () => {},
          }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
      });
      cleanups.push(() => driver.close());

      const started = await driver.submitInput('sess_steer_budget_deny', 'Start turn');
      assert.equal(started.action, 'started');

      const steerPromise = driver.submitInput('sess_steer_budget_deny', 'Steer before budget cap', {
        mode: 'steer',
      });
      const autoPromise = driver.submitInput('sess_steer_budget_deny', 'Auto before budget cap', {
        mode: 'auto',
      });

      resolveConfig(baseConfig);

      const [steerRes, autoRes, done] = await Promise.all([
        steerPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        autoPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        started.completion,
      ]);

      assert.equal(promptCalled, false);
      assert.equal(done.stopReason, 'cancelled');
      assert.equal(steerRes.ok, false);
      assert.match(String(steerRes.err), /cancelled/i);
      assert.equal(autoRes.ok, false);
      assert.match(String(autoRes.err), /cancelled/i);
    }

    // 3. cancelSession during setup immediately rejects buffered `steer` and `auto` inputs
    {
      let resolveConfig!: (cfg: ManagedResolvedProviderConfig) => void;
      const configGate = new Promise<ManagedResolvedProviderConfig>((resolve) => {
        resolveConfig = resolve;
      });

      const driver = new ManagedFxDriver({
        agentName: 'hi0-buffered-steer-cancel-setup',
        resolveProviderConfig: () => configGate,
        instructions: () => 'Test buffered steer cancel during setup.',
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_steer_cancel_setup',
            session: () => ({
              prompt: () => {
                const stream = (async function* () {})();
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

      const started = await driver.submitInput('sess_steer_cancel_setup', 'Start slow setup');
      assert.equal(started.action, 'started');

      const steerPromise = driver.submitInput('sess_steer_cancel_setup', 'Steer during setup', {
        mode: 'steer',
      });
      const autoPromise = driver.submitInput('sess_steer_cancel_setup', 'Auto during setup', {
        mode: 'auto',
      });

      // Cancel while resolveProviderConfig is still pending; buffered steers must reject immediately
      const cancelled = await driver.cancelSession('sess_steer_cancel_setup');
      assert.equal(cancelled, true);

      const [steerRes, autoRes] = await Promise.all([
        steerPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        autoPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
      ]);

      assert.equal(steerRes.ok, false);
      assert.match(String(steerRes.err), /cancelled/i);
      assert.equal(autoRes.ok, false);
      assert.match(String(autoRes.err), /cancelled/i);

      // Unblock setup so the turn finishes cleanly
      resolveConfig(baseConfig);
      const done = await started.completion;
      assert.equal(done.stopReason, 'cancelled');
    }

    // 4. Normal turn startup still flushes buffered `steer` and `auto` inputs to fxSession.steer
    {
      let resolveConfig!: (cfg: ManagedResolvedProviderConfig) => void;
      const configGate = new Promise<ManagedResolvedProviderConfig>((resolve) => {
        resolveConfig = resolve;
      });
      const deliveredSteers: Array<{ text: string; messageId?: string }> = [];

      const driver = new ManagedFxDriver({
        agentName: 'hi0-buffered-steer-normal',
        resolveProviderConfig: () => configGate,
        instructions: () => 'Test buffered steer normal startup.',
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_steer_normal',
            session: () => ({
              prompt: () => {
                const stream = (async function* () {
                  yield { type: 'text_delta', delta: 'Completed with buffered steers' };
                })();
                return {
                  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                  result: Promise.resolve({ stopReason: 'end_turn' }),
                };
              },
              steer: async (text: unknown, opts?: { messageId?: string }) => {
                const messageId = opts?.messageId ?? `msg_steered_${deliveredSteers.length + 1}`;
                deliveredSteers.push({ text: String(text), messageId });
                return { messageId };
              },
              cancel: async () => {},
            }),
            close: async () => {},
          }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
      });
      cleanups.push(() => driver.close());

      const started = await driver.submitInput('sess_steer_normal', 'Start normal turn');
      assert.equal(started.action, 'started');

      const steerPromise = driver.submitInput('sess_steer_normal', 'First buffered steer', {
        mode: 'steer',
        messageId: 'msg_buf_1',
      });
      const autoPromise = driver.submitInput('sess_steer_normal', 'Second buffered auto', {
        mode: 'auto',
        messageId: 'msg_buf_2',
      });

      resolveConfig(baseConfig);

      const [steerRes, autoRes, done] = await Promise.all([
        steerPromise,
        autoPromise,
        started.completion,
      ]);

      assert.equal(steerRes.action, 'steered');
      assert.equal(steerRes.messageId, 'msg_buf_1');
      assert.equal(autoRes.action, 'steered');
      assert.equal(autoRes.messageId, 'msg_buf_2');
      assert.deepEqual(deliveredSteers, [
        { text: 'First buffered steer', messageId: 'msg_buf_1' },
        { text: 'Second buffered auto', messageId: 'msg_buf_2' },
      ]);
      assert.equal(done.stopReason, 'end_turn');
      assert.equal(done.text, 'Completed with buffered steers');
    }

    // 5. Synchronous throw in fxSession.prompt before drainBufferedSteers rejects remaining buffered steers
    {
      let resolveConfig!: (cfg: ManagedResolvedProviderConfig) => void;
      const configGate = new Promise<ManagedResolvedProviderConfig>((resolve) => {
        resolveConfig = resolve;
      });

      const driver = new ManagedFxDriver({
        agentName: 'hi0-buffered-steer-prompt-throw',
        resolveProviderConfig: () => configGate,
        instructions: () => 'Test buffered steer prompt throw.',
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_steer_prompt_throw',
            session: () => ({
              prompt: () => {
                throw new Error('Prompt startup failed before drain');
              },
              steer: async () => ({ messageId: 'msg_steer' }),
              cancel: async () => {},
            }),
            close: async () => {},
          }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>>,
      });
      cleanups.push(() => driver.close());

      const started = await driver.submitInput('sess_steer_prompt_throw', 'Start turn');
      assert.equal(started.action, 'started');

      const steerPromise = driver.submitInput('sess_steer_prompt_throw', 'Steer before prompt throw', {
        mode: 'steer',
      });
      const autoPromise = driver.submitInput('sess_steer_prompt_throw', 'Auto before prompt throw', {
        mode: 'auto',
      });

      resolveConfig(baseConfig);

      const [steerRes, autoRes, done] = await Promise.all([
        steerPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        autoPromise.then(
          () => ({ ok: true as const }),
          (err) => ({ ok: false as const, err }),
        ),
        started.completion,
      ]);

      assert.equal(done.stopReason, 'error');
      assert.match(done.error ?? '', /Prompt startup failed before drain/);
      assert.equal(steerRes.ok, false);
      assert.match(String(steerRes.err), /Prompt startup failed before drain/);
      assert.equal(autoRes.ok, false);
      assert.match(String(autoRes.err), /Prompt startup failed before drain/);
    }
  });

  it('overlaps async host overlay and getTurnContextOverlay with resolveInstructions and decisionRouter.routeTurn in Promise.all', async () => {
    const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const timestamps: Record<string, { start: number; end: number }> = {};
    const t0 = Date.now();
    const markStart = (k: string) => {
      timestamps[k] = { start: Date.now() - t0, end: -1 };
    };
    const markEnd = (k: string) => {
      if (timestamps[k]) timestamps[k].end = Date.now() - t0;
    };

    const capturedBodies: Array<Record<string, unknown>> = [];
    const makeSse = (text: string) => {
      const events = [
        { event_type: 'interaction.created', interaction: { id: 'inter_ovl', status: 'in_progress' } },
        { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
        { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
        { event_type: 'step.stop', index: 0 },
        {
          event_type: 'interaction.completed',
          interaction: {
            id: 'inter_ovl',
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
      agentName: 'test-driver-overlay-overlap',
      resolveProviderConfig: async () => {
        markStart('config');
        await delay(40);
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
      tools: async () => [],
      instructions: async () => {
        markStart('instructions');
        await delay(110);
        markEnd('instructions');
        return 'Static system instruction for KV cache.';
      },
      getTurnContextOverlay: async () => {
        markStart('turnOverlay');
        await delay(120);
        markEnd('turnOverlay');
        return 'Active Desktops: [Desktop 1] Browser automation';
      },
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/v1beta/decisions')) {
          markStart('router');
          await delay(110);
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
        if (url.includes('/v1beta/interactions')) {
          const rawText = typeof init?.body === 'string' ? init.body : '{}';
          capturedBodies.push(JSON.parse(rawText) as Record<string, unknown>);
          return makeSse('Overlapped overlay ok');
        }
        return new Response('{}', { status: 200 });
      },
    });
    cleanups.push(() => driver.close());

    const hostOverlayPromise = (async () => {
      markStart('hostOverlay');
      await delay(120);
      markEnd('hostOverlay');
      return '<untrusted_active_browser_page>{"title":"Demo Tab"}</untrusted_active_browser_page>';
    })();

    const submitStart = Date.now();
    const submitted = await runWithManagedPromptOverlay(hostOverlayPromise, () =>
      driver.submitInput('sess_ovl_par', 'Click the button on this page'),
    );
    const submitReturnMs = Date.now() - submitStart;
    const completion = await submitted.completion;
    const totalMs = Date.now() - submitStart;

    assert.equal(completion.stopReason, 'end_turn');
    assert.equal(completion.text, 'Overlapped overlay ok');
    assert.ok(
      submitReturnMs < 90,
      `submitInput must not block on slow host overlay promise (took ${submitReturnMs}ms)`,
    );

    // Serial sum would be >= 120 (hostOverlay) + 40 (config) + 110 (instructions/router) + 120 (turnOverlay) = 390ms.
    // Overlapped critical path is max(120, 40 + 110) = ~150ms.
    assert.ok(
      totalMs < 330,
      `Expected overlapped overlay + setup total (${totalMs}ms) to be well below serial sum (~390ms)`,
    );
    assert.ok(
      timestamps.instructions && timestamps.hostOverlay && timestamps.turnOverlay && timestamps.router,
      'All setup and overlay branches must record timing',
    );
    assert.ok(
      timestamps.hostOverlay.start < timestamps.instructions.end &&
        timestamps.instructions.start < timestamps.hostOverlay.end,
      `hostOverlay (${JSON.stringify(timestamps.hostOverlay)}) must overlap with instructions (${JSON.stringify(timestamps.instructions)})`,
    );
    assert.ok(
      timestamps.turnOverlay.start < timestamps.router.end &&
        timestamps.router.start < timestamps.turnOverlay.end,
      `turnOverlay (${JSON.stringify(timestamps.turnOverlay)}) must overlap with router (${JSON.stringify(timestamps.router)})`,
    );

    assert.equal(capturedBodies.length, 1);
    const payloadStr = JSON.stringify(capturedBodies[0]);
    const sysInstr = String(capturedBodies[0]!.system_instruction ?? '');
    assert.doesNotMatch(
      sysInstr,
      /untrusted_active_browser_page|Active Desktops/,
      'system_instruction must stay static and free of per-turn overlays',
    );
    assert.match(
      payloadStr,
      /<hi0_turn_context>[\s\S]*<untrusted_active_browser_page>[\s\S]*Demo Tab[\s\S]*Active Desktops: \[Desktop 1\][\s\S]*<\/hi0_turn_context>/,
      'Both host overlay and turn context overlay must be assembled inside <hi0_turn_context>',
    );
  });

  it('never fails or aborts a turn when host overlay promise or getTurnContextOverlay rejects', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const driver = new ManagedFxDriver({
      agentName: 'test-driver-overlay-reject',
      resolveProviderConfig: async () => ({
        providerId: 'openai',
        model: 'gpt-4o-mini',
        baseUrl: 'http://127.0.0.1:1/v1',
        effortMode: 'auto_fast',
        apiKey: 'sk-test-reject',
      }),
      tools: async () => [],
      instructions: async () => 'Static system instruction.',
      getTurnContextOverlay: async () => {
        throw new Error('simulated turn context overlay failure');
      },
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const rawBody =
          typeof init?.body === 'string'
            ? init.body
            : init?.body instanceof Uint8Array
              ? Buffer.from(init.body).toString('utf8')
              : input instanceof Request
                ? await input.clone().text()
                : '';
        if (rawBody) {
          capturedBodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        }
        const sse = [
          `data: ${JSON.stringify({ id: 'cmpl_rej', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'cmpl_rej', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Still succeeded' }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: 'cmpl_rej', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });
    cleanups.push(() => driver.close());

    const failingHostOverlay = Promise.reject(new Error('simulated host overlay failure'));
    const submitted = await runWithManagedPromptOverlay(failingHostOverlay, () =>
      driver.submitInput('sess_ovl_rej', 'Plain user prompt without overlays'),
    );
    const completion = await submitted.completion;
    assert.equal(completion.stopReason, 'end_turn');
    assert.equal(completion.text, 'Still succeeded');
    assert.ok(capturedBodies.length >= 1);
    const payloadStr = JSON.stringify(capturedBodies[0]);
    assert.doesNotMatch(payloadStr, /<hi0_turn_context>/);
    assert.match(payloadStr, /Plain user prompt without overlays/);
  });
});
