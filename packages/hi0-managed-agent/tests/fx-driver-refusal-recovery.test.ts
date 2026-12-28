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
});
