import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AdaptiveEffortPolicy } from '../src/adaptive-effort.js';
import { ManagedFxDriver } from '../src/fx-driver.js';
import type {
  ManagedResolvedProviderConfig,
  ManagedSessionEventPayload,
} from '../src/types.js';

const baseConfig: ManagedResolvedProviderConfig = {
  providerId: 'openai',
  model: 'gpt-5-mini',
  baseUrl: 'https://api.example.test/v1',
  effortMode: 'auto_fast',
  apiKey: 'test-key',
};

async function flushRejectionCheck(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
}

async function withUnhandledRejectionMonitor(
  fn: (unhandled: unknown[]) => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    await fn(unhandled);
    await flushRejectionCheck();
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandledRejection events, got: ${unhandled.map(String).join('; ')}`,
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

describe('ManagedFxDriver runPromise and error-emit guards', () => {
  it('isolates emitEvent persistence failures during setup errors so session.updated still runs with zero unhandled rejections', async () => {
    await withUnhandledRejectionMonitor(async () => {
      const attempted: ManagedSessionEventPayload[] = [];
      const driver = new ManagedFxDriver({
        agentName: 'hi0-error-guard-setup',
        resolveProviderConfig: () => {
          throw new Error('Provider config unavailable');
        },
        instructions: () => 'Test setup failure.',
        emitEvent: (_sessionId, payload) => {
          attempted.push(payload);
          if (payload.type === 'turn.failed') {
            throw new Error('SQLITE_BUSY: database is locked');
          }
          return undefined;
        },
      });

      try {
        const started = await driver.submitInput('sess_setup_emit_fail', 'Hello');
        assert.equal(started.action, 'started');
        const outcome = await started.completion;

        assert.equal(outcome.stopReason, 'error');
        assert.equal(outcome.error, 'Provider config unavailable');
        assert.deepEqual(
          attempted.map((e) => e.type),
          ['turn.failed', 'session.updated'],
        );
        const sessionUpdate = attempted[1];
        assert.equal(sessionUpdate?.type, 'session.updated');
        if (sessionUpdate?.type === 'session.updated') {
          assert.equal(sessionUpdate.status, 'error');
        }
      } finally {
        await driver.close();
      }
    });
  });

  it('isolates emitEvent persistence failures during turn error and cancellation paths', async () => {
    await withUnhandledRejectionMonitor(async () => {
      // 1. Attempt error path: both turn.failed and session.updated throw in emitEvent
      {
        const attempted: ManagedSessionEventPayload[] = [];
        const driver = new ManagedFxDriver({
          agentName: 'hi0-error-guard-attempt',
          resolveProviderConfig: () => baseConfig,
          instructions: () => 'Test attempt failure.',
          emitEvent: (_sessionId, payload) => {
            attempted.push(payload);
            if (
              payload.type === 'turn.failed' ||
              (payload.type === 'session.updated' && payload.status === 'error')
            ) {
              throw new Error('SQLITE_IOERR: disk I/O error');
            }
            return undefined;
          },
          createAgent: () =>
            ({
              newSessionId: async () => 'wrun_attempt_emit_fail',
              session: () => ({
                prompt: () => {
                  throw new Error('Upstream stream aborted');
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
          const started = await driver.submitInput('sess_attempt_emit_fail', 'Run task');
          const outcome = await started.completion;

          assert.equal(outcome.stopReason, 'error');
          assert.equal(outcome.error, 'Upstream stream aborted');
          const tail = attempted.slice(-2);
          assert.deepEqual(
            tail.map((e) => e.type),
            ['turn.failed', 'session.updated'],
          );
        } finally {
          await driver.close();
        }
      }

      // 2. Cancellation path: turn.completed throws in emitEvent, session.updated still runs
      {
        const attempted: ManagedSessionEventPayload[] = [];
        let rejectPrompt!: (err: Error) => void;
        let markPromptStarted!: () => void;
        const promptStarted = new Promise<void>((resolve) => {
          markPromptStarted = resolve;
        });

        const driver = new ManagedFxDriver({
          agentName: 'hi0-error-guard-cancel',
          resolveProviderConfig: () => baseConfig,
          instructions: () => 'Test cancellation emit failure.',
          emitEvent: (_sessionId, payload) => {
            attempted.push(payload);
            if (payload.type === 'turn.completed') {
              throw new Error('SQLITE_READONLY: database is closed');
            }
            return undefined;
          },
          createAgent: () =>
            ({
              newSessionId: async () => 'wrun_cancel_emit_fail',
              session: () => ({
                prompt: () => {
                  markPromptStarted();
                  const gate = new Promise<never>((_resolve, reject) => {
                    rejectPrompt = reject;
                  });
                  const stream = (async function* () {
                    await gate;
                  })();
                  return {
                    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                    result: gate,
                  };
                },
                steer: async () => ({ messageId: 'msg_steer' }),
                cancel: async () => {
                  rejectPrompt(new Error('Cancelled by caller'));
                },
              }),
              close: async () => {},
            }) as unknown as ReturnType<
              NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>
            >,
        });

        try {
          const started = await driver.submitInput('sess_cancel_emit_fail', 'Long task');
          await promptStarted;
          await driver.cancelSession('sess_cancel_emit_fail');
          const outcome = await started.completion;

          assert.equal(outcome.stopReason, 'cancelled');
          const tail = attempted.slice(-2);
          assert.deepEqual(
            tail.map((e) => e.type),
            ['turn.completed', 'session.updated'],
          );
          const sessionUpdate = tail[1];
          assert.equal(sessionUpdate?.type, 'session.updated');
          if (sessionUpdate?.type === 'session.updated') {
            assert.equal(sessionUpdate.status, 'cancelled');
          }
        } finally {
          await driver.close();
        }
      }
    });
  });

  it('guards runPromise against unhandledRejection when runSingleTurn throws without a steer caller and still drains follow-ups', async () => {
    await withUnhandledRejectionMonitor(async () => {
      let resolveConfig!: (cfg: ManagedResolvedProviderConfig) => void;
      const firstConfigGate = new Promise<ManagedResolvedProviderConfig>((resolve) => {
        resolveConfig = resolve;
      });
      let configCalls = 0;

      const flakyPolicy = new AdaptiveEffortPolicy();
      const origResolveModelOptions = flakyPolicy.resolveModelOptions.bind(flakyPolicy);
      let resolveOptionsCalls = 0;
      flakyPolicy.resolveModelOptions = (args) => {
        resolveOptionsCalls += 1;
        if (resolveOptionsCalls === 1) {
          throw new Error('Unexpected effort policy failure');
        }
        return origResolveModelOptions(args);
      };

      const driver = new ManagedFxDriver({
        agentName: 'hi0-error-guard-no-steer',
        effortPolicy: flakyPolicy,
        resolveProviderConfig: () => {
          configCalls += 1;
          return configCalls === 1 ? firstConfigGate : baseConfig;
        },
        instructions: () => 'Test unguarded setup throw without steer caller.',
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_no_steer_throw',
            session: () => ({
              prompt: () => {
                const stream = (async function* () {
                  yield { type: 'text_delta', delta: 'Follow-up succeeded' };
                })();
                return {
                  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                  result: Promise.resolve({
                    stopReason: 'end_turn',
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
        // Intentionally do not attach a .catch() or await started.completion,
        // and do not attach any mid-turn steer caller to activeRun.completion.
        const started = await driver.submitInput('sess_no_steer_throw', 'First turn');
        assert.equal(started.action, 'started');

        const queued = await driver.submitInput('sess_no_steer_throw', 'Second turn', {
          mode: 'followup',
        });
        assert.equal(queued.action, 'queued_followup');

        resolveConfig(baseConfig);

        const followupOutcome = await queued.completion;
        assert.equal(followupOutcome.stopReason, 'end_turn');
        assert.equal(followupOutcome.text, 'Follow-up succeeded');
        assert.equal(driver.isSessionRunning('sess_no_steer_throw'), false);
      } finally {
        await driver.close();
      }
    });
  });

  it('still propagates runSingleTurn rejections to active mid-turn steer callers awaiting completion', async () => {
    await withUnhandledRejectionMonitor(async () => {
      let rejectPrompt!: (err: Error) => void;
      let markPromptStarted!: () => void;
      const promptStarted = new Promise<void>((resolve) => {
        markPromptStarted = resolve;
      });

      const crashingPolicy = new AdaptiveEffortPolicy();
      crashingPolicy.recordUnsupportedCapability = () => {
        throw new Error('Effort capability downgrade crashed');
      };

      const driver = new ManagedFxDriver({
        agentName: 'hi0-error-guard-with-steer',
        effortPolicy: crashingPolicy,
        resolveProviderConfig: () => baseConfig,
        instructions: () => 'Test rejection propagation to active steer caller.',
        createAgent: () =>
          ({
            newSessionId: async () => 'wrun_with_steer_throw',
            session: () => ({
              prompt: () => {
                markPromptStarted();
                const gate = new Promise<never>((_resolve, reject) => {
                  rejectPrompt = reject;
                });
                const stream = (async function* () {
                  await gate;
                })();
                return {
                  [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
                  result: gate,
                };
              },
              steer: async (_input: unknown, opts?: { messageId?: string }) => ({
                messageId: opts?.messageId ?? 'msg_steered_1',
              }),
              cancel: async () => {},
            }),
            close: async () => {},
          }) as unknown as ReturnType<
            NonNullable<ConstructorParameters<typeof ManagedFxDriver>[0]['createAgent']>
          >,
      });

      try {
        const started = await driver.submitInput('sess_with_steer_throw', 'Initial prompt');
        assert.equal(started.action, 'started');
        await promptStarted;

        const steered = await driver.submitInput('sess_with_steer_throw', 'Mid-turn steer', {
          mode: 'steer',
          messageId: 'msg_steered_1',
        });
        assert.equal(steered.action, 'steered');

        const capabilityErr = Object.assign(new Error('Unsupported effort'), {
          code: 'LIBFX_MODEL_UNSUPPORTED_EFFORT',
        });
        rejectPrompt(capabilityErr);

        await assert.rejects(steered.completion, /Effort capability downgrade crashed/);
        await assert.rejects(started.completion, /Effort capability downgrade crashed/);
        assert.equal(driver.isSessionRunning('sess_with_steer_throw'), false);
      } finally {
        await driver.close();
      }
    });
  });
});
