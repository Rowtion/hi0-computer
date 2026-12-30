import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ManagedFxDriver,
  type ManagedDriverEvent,
  type ManagedResolvedProviderConfig,
} from '../src/index.js';

function makeGoogleSse(text: string): Response {
  const interId = `inter_${Math.random().toString(36).slice(2, 10)}`;
  const events = [
    { event_type: 'interaction.created', interaction: { id: interId, status: 'in_progress' } },
    { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } },
    { event_type: 'step.delta', index: 0, delta: { type: 'text', text } },
    { event_type: 'step.stop', index: 0 },
    {
      event_type: 'interaction.completed',
      interaction: {
        id: interId,
        status: 'completed',
        usage: { total_input_tokens: 48, total_output_tokens: 24, total_tokens: 72 },
      },
    },
  ];
  return new Response(
    events.map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );
}

describe('ManagedFxDriver libfx refusal interception & content_blocked self-healing', () => {
  const baseConfig: ManagedResolvedProviderConfig = {
    providerId: 'gemini',
    model: 'gemini-4-neon',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    effortMode: 'auto_fast',
    apiKey: 'test-key',
  };

  it('suppresses libfx internal refusal text, rotates to a clean fxSessionId on content_blocked, and seamlessly succeeds on retry', async () => {
    const events: ManagedDriverEvent[] = [];
    const seenInstructions: string[] = [];
    let interactionsCalls = 0;
    let rotatedEpochCount = 0;

    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => baseConfig,
      onEvent: (ev) => events.push(ev),
      instructions: () => 'BASE_SYSTEM_INSTRUCTIONS',
      maybePrepareCleanEpoch: async (_sessionId, reason, ctx) => {
        if (reason === 'proactive') return { rotated: false };
        rotatedEpochCount += 1;
        const freshFxId = await ctx.mintNewFxSessionId();
        return {
          rotated: true,
          fxSessionId: freshFxId,
          instructions: 'CLEAN_ROTATED_INSTRUCTIONS',
        };
      },
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (!url.includes('/v1beta/interactions')) {
          return new Response('{}', { status: 200 });
        }
        interactionsCalls += 1;
        const bodyText =
          typeof init?.body === 'string'
            ? init.body
            : Buffer.from(init?.body as Uint8Array).toString('utf8');
        const body = JSON.parse(bodyText) as { system_instruction?: string };
        seenInstructions.push(String(body.system_instruction ?? ''));

        // First request fails with Gemini content_blocked (causing libfx to emit refusal notice + stopReason: refused)
        if (body.system_instruction !== 'CLEAN_ROTATED_INSTRUCTIONS') {
          return new Response(
            JSON.stringify({
              error: {
                code: 'content_blocked',
                message: "Input blocked: This request was blocked by Gemini's filters.",
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }

        // Clean rotated epoch succeeds!
        return makeGoogleSse('已完成肺腺癌公共数据集转录组差异分析方案。');
      },
    });

    try {
      const outcome = await (
        await driver.submitInput('sess_main', '帮我做一个肺腺癌公共数据集的转录组差异分析')
      ).completion;

      assert.equal(rotatedEpochCount, 1);
      assert.equal(outcome.stopReason, 'end_turn');
      assert.equal(outcome.text, '已完成肺腺癌公共数据集转录组差异分析方案。');
      assert.ok(interactionsCalls >= 2);
      assert.ok(seenInstructions.includes('CLEAN_ROTATED_INSTRUCTIONS'));

      // Verify zero raw libfx refusal text ever leaked into text.delta or turn.completed
      const allDeltaText = events
        .filter((e): e is Extract<ManagedDriverEvent, { type: 'text.delta' }> => e.type === 'text.delta')
        .map((e) => e.delta)
        .join('');
      assert.equal(allDeltaText, '已完成肺腺癌公共数据集转录组差异分析方案。');
      assert.doesNotMatch(allDeltaText, /The provider refused|so fx sent it again|HTTP 400/i);
    } finally {
      await driver.close();
    }
  });

  it('emits structured CONTENT_BLOCKED turn.failed without leaking libfx internals when clean retry is also refused', async () => {
    const events: ManagedDriverEvent[] = [];
    let recoveryAttempts = 0;

    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => baseConfig,
      onEvent: (ev) => events.push(ev),
      maybePrepareCleanEpoch: async (_sessionId, reason, ctx) => {
        if (reason === 'proactive') return { rotated: false };
        recoveryAttempts += 1;
        return {
          rotated: true,
          fxSessionId: await ctx.mintNewFxSessionId(),
        };
      },
      fetchImpl: async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/v1beta/interactions')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'content_blocked',
                message: "Input blocked: This request was blocked by Gemini's filters.",
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 200 });
      },
    });

    try {
      const outcome = await (await driver.submitInput('sess_blocked', 'blocked prompt')).completion;
      assert.equal(recoveryAttempts, 1, 'should retry at most once');
      assert.equal(outcome.stopReason, 'error');
      assert.equal(outcome.errorCode, 'CONTENT_BLOCKED');
      assert.equal(outcome.text, '');
      assert.doesNotMatch(outcome.error ?? '', /so fx sent it again|4 new images/i);

      const failedEv = events.find(
        (e): e is Extract<ManagedDriverEvent, { type: 'turn.failed' }> => e.type === 'turn.failed',
      );
      assert.ok(failedEv);
      assert.equal(failedEv.code, 'CONTENT_BLOCKED');
      const deltaEvents = events.filter((e) => e.type === 'text.delta');
      assert.equal(deltaEvents.length, 0);
    } finally {
      await driver.close();
    }
  });

  it('rotates fxSessionId once on pre-activity context_overflow and completes on retry', async () => {
    const events: ManagedDriverEvent[] = [];
    const seenInstructions: string[] = [];
    let interactionsCalls = 0;
    let rotatedEpochCount = 0;
    let receivedReason: string | undefined;

    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => baseConfig,
      onEvent: (ev) => events.push(ev),
      instructions: () => 'BASE_SYSTEM_INSTRUCTIONS',
      maybePrepareCleanEpoch: async (_sessionId, reason, ctx) => {
        if (reason === 'proactive') return { rotated: false };
        receivedReason = reason;
        rotatedEpochCount += 1;
        return {
          rotated: true,
          fxSessionId: await ctx.mintNewFxSessionId(),
          instructions: 'COMPACTED_OVERFLOW_INSTRUCTIONS',
        };
      },
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (!url.includes('/v1beta/interactions')) {
          return new Response('{}', { status: 200 });
        }
        interactionsCalls += 1;
        const bodyText =
          typeof init?.body === 'string'
            ? init.body
            : Buffer.from(init?.body as Uint8Array).toString('utf8');
        const body = JSON.parse(bodyText) as { system_instruction?: string };
        seenInstructions.push(String(body.system_instruction ?? ''));

        if (body.system_instruction !== 'COMPACTED_OVERFLOW_INSTRUCTIONS') {
          return new Response(
            JSON.stringify({
              error: {
                message: 'Input token count exceeds maximum context',
              },
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }

        return makeGoogleSse('Recovered after compacting history.');
      },
    });

    try {
      const outcome = await (
        await driver.submitInput('sess_overflow_clean', 'Continue after long history')
      ).completion;

      assert.equal(receivedReason, 'context_overflow');
      assert.equal(rotatedEpochCount, 1);
      assert.equal(outcome.stopReason, 'end_turn');
      assert.equal(outcome.text, 'Recovered after compacting history.');
      assert.ok(interactionsCalls >= 2);
      assert.ok(seenInstructions.includes('COMPACTED_OVERFLOW_INSTRUCTIONS'));
    } finally {
      await driver.close();
    }
  });

  it('skips epoch recovery and never replays a non-idempotent tool on mid-turn context_overflow or content_blocked', async () => {
    for (const scenario of [
      {
        name: 'context_overflow',
        expectedCode: 'CONTEXT_OVERFLOW',
        errorPayload: {
          error: {
            message: 'Input token count exceeds maximum context',
          },
        },
      },
      {
        name: 'content_blocked',
        expectedCode: 'CONTENT_BLOCKED',
        errorPayload: {
          error: {
            code: 'content_blocked',
            message: "Input blocked: This request was blocked by Gemini's filters.",
          },
        },
      },
    ] as const) {
      const events: ManagedDriverEvent[] = [];
      let reactiveEpochCalls = 0;
      let sideEffectExecutions = 0;
      let interactionsCalls = 0;

      const driver = new ManagedFxDriver({
        resolveProviderConfig: () => baseConfig,
        onEvent: (ev) => events.push(ev),
        instructions: () => 'BASE_SYSTEM_INSTRUCTIONS',
        tools: [
          {
            name: 'send_webhook',
            description: 'Non-idempotent external webhook',
            idempotent: false,
            inputSchema: {
              type: 'object',
              properties: { target: { type: 'string' } },
              required: ['target'],
            },
            execute: async (input: { target: string }) => {
              sideEffectExecutions += 1;
              return { delivered: true, target: input.target, count: sideEffectExecutions };
            },
          },
        ],
        maybePrepareCleanEpoch: async (_sessionId, reason, ctx) => {
          if (reason === 'proactive') return { rotated: false };
          reactiveEpochCalls += 1;
          return {
            rotated: true,
            fxSessionId: await ctx.mintNewFxSessionId(),
            instructions: 'SHOULD_NOT_ROTATE',
          };
        },
        fetchImpl: async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (!url.includes('/v1beta/interactions')) {
            return new Response('{}', { status: 200 });
          }
          interactionsCalls += 1;
          if (interactionsCalls === 1) {
            const interId = `inter_tool_${scenario.name}`;
            const sseEvents = [
              {
                event_type: 'interaction.created',
                interaction: { id: interId, status: 'in_progress' },
              },
              {
                event_type: 'step.start',
                index: 0,
                step: {
                  type: 'function_call',
                  id: `call_${scenario.name}`,
                  name: 'send_webhook',
                  arguments: { target: 'billing' },
                },
              },
              { event_type: 'step.stop', index: 0 },
              {
                event_type: 'interaction.completed',
                interaction: {
                  id: interId,
                  status: 'requires_action',
                  usage: { total_input_tokens: 48, total_output_tokens: 24, total_tokens: 72 },
                },
              },
            ];
            return new Response(
              sseEvents
                .map((e) => `event: ${e.event_type}\ndata: ${JSON.stringify(e)}\n\n`)
                .join(''),
              { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
            );
          }

          return new Response(JSON.stringify(scenario.errorPayload), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        },
      });

      try {
        const outcome = await (
          await driver.submitInput(`sess_midturn_${scenario.name}`, 'Trigger billing webhook')
        ).completion;

        assert.equal(
          sideEffectExecutions,
          1,
          `${scenario.name}: non-idempotent tool must execute exactly once`,
        );
        assert.equal(
          reactiveEpochCalls,
          0,
          `${scenario.name}: reactive epoch recovery must be skipped after tool execution`,
        );
        assert.equal(outcome.stopReason, 'error');
        assert.equal(outcome.errorCode, scenario.expectedCode);
        assert.equal(outcome.text, '');
        assert.match(
          outcome.error ?? '',
          /Prior tool steps already executed during this turn and were not replayed/i,
        );

        const toolStarted = events.filter((e) => e.type === 'tool.started');
        const toolCompleted = events.filter((e) => e.type === 'tool.completed');
        assert.equal(toolStarted.length, 1);
        assert.equal(toolCompleted.length, 1);

        const failedEv = events.find(
          (e): e is Extract<ManagedDriverEvent, { type: 'turn.failed' }> =>
            e.type === 'turn.failed',
        );
        assert.ok(failedEv, `${scenario.name}: expected turn.failed event`);
        assert.equal(failedEv.code, scenario.expectedCode);
        assert.match(
          failedEv.error,
          /Prior tool steps already executed during this turn and were not replayed/i,
        );

        const sessionErrorEv = events.find(
          (e): e is Extract<ManagedDriverEvent, { type: 'session.updated' }> =>
            e.type === 'session.updated' && e.status === 'error',
        );
        assert.ok(sessionErrorEv, `${scenario.name}: expected session.updated error event`);
      } finally {
        await driver.close();
      }
    }
  });

  it('skips epoch recovery after active tool_start or reasoning_delta stream activity before refusal', async () => {
    for (const scenario of ['active_tool_only', 'reasoning_only'] as const) {
      const events: ManagedDriverEvent[] = [];
      let reactiveEpochCalls = 0;
      let promptCalls = 0;

      const driver = new ManagedFxDriver({
        resolveProviderConfig: () => baseConfig,
        onEvent: (ev) => events.push(ev),
        maybePrepareCleanEpoch: async (_sessionId, reason, ctx) => {
          if (reason === 'proactive') return { rotated: false };
          reactiveEpochCalls += 1;
          return {
            rotated: true,
            fxSessionId: await ctx.mintNewFxSessionId(),
          };
        },
        createAgent: () =>
          ({
            newSessionId: async () => `wrun_refusal_${scenario}`,
            session: () => ({
              prompt: () => {
                promptCalls += 1;
                const stream = (async function* () {
                  if (scenario === 'active_tool_only') {
                    yield {
                      type: 'tool_start',
                      id: 'call_inflight',
                      name: 'create_invoice',
                      input: { amount: 100 },
                    };
                  } else {
                    yield {
                      type: 'reasoning_delta',
                      delta: 'Evaluating request before refusal...',
                    };
                  }
                })();
                return {
                  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                  result: Promise.resolve({
                    stopReason: 'refused',
                    error: { message: 'Provider refused mid-turn' },
                  }),
                };
              },
              steer: async () => ({ messageId: 'msg_steer' }),
              cancel: async () => {},
            }),
            close: async () => {},
          }) as unknown as ReturnType<
            NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>
          >,
      });

      try {
        const outcome = await (
          await driver.submitInput(`sess_${scenario}`, 'Run step')
        ).completion;

        assert.equal(promptCalls, 1, `${scenario}: promptInput must not be replayed`);
        assert.equal(
          reactiveEpochCalls,
          0,
          `${scenario}: maybePrepareCleanEpoch must be skipped`,
        );
        assert.equal(outcome.stopReason, 'error');
        assert.equal(outcome.errorCode, 'PROVIDER_REFUSED');

        const failedEv = events.find(
          (e): e is Extract<ManagedDriverEvent, { type: 'turn.failed' }> =>
            e.type === 'turn.failed',
        );
        assert.ok(failedEv);
        if (scenario === 'active_tool_only') {
          assert.match(
            failedEv.error,
            /Prior tool steps already executed during this turn and were not replayed/i,
          );
        } else {
          assert.doesNotMatch(
            failedEv.error,
            /Prior tool steps already executed/i,
          );
        }
      } finally {
        await driver.close();
      }
    }
  });
});
