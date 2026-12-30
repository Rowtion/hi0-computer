import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BOOTSTRAP_IDENTITY_TOOL,
  GeminiLiveTransport,
  SharedCapabilityRegistry,
  type GeminiLiveToolCallTelemetry,
  type LiveWebSocketLike,
  type ManagedDuplexAudioEvent,
} from '../src/index.js';
import {
  DEFAULT_LIVE_SLOW_TOOL_CALL_TIMEOUTS_MS,
  DEFAULT_LIVE_TOOL_CALL_TIMEOUT_MS,
  resolveLiveToolCallTimeoutMs,
} from '../src/tool-deadline.js';

interface FakeWsSession {
  readonly ws: LiveWebSocketLike;
  readonly sent: Array<Record<string, unknown>>;
  emitJson(payload: Record<string, unknown>): void;
}

function createFakeWsFactory(options: { interactionIdPrefix?: string } = {}) {
  const sessions: FakeWsSession[] = [];
  const prefix = options.interactionIdPrefix ?? 'int_ws_';

  const createWebSocket = (): LiveWebSocketLike => {
    let readyState = 0;
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const sent: Array<Record<string, unknown>> = [];

    const dispatch = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) {
        fn(ev);
      }
    };

    const ws: LiveWebSocketLike = {
      get readyState() {
        return readyState;
      },
      send(data) {
        const text = typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString('utf8');
        const msg = JSON.parse(text) as Record<string, unknown>;
        sent.push(msg);
        if (msg.event_type === 'interaction.create') {
          const interactionId = `${prefix}${sessions.length}`;
          queueMicrotask(() => {
            if (readyState === 1) {
              dispatch('message', {
                data: JSON.stringify({
                  event_type: 'interaction.created',
                  interaction_id: interactionId,
                }),
              });
            }
          });
        }
      },
      close() {
        if (readyState === 3) return;
        readyState = 3;
        dispatch('close', { code: 1000, reason: 'closed' });
      },
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
    };

    const session: FakeWsSession = {
      ws,
      sent,
      emitJson(payload) {
        dispatch('message', { data: JSON.stringify(payload) });
      },
    };
    sessions.push(session);

    queueMicrotask(() => {
      readyState = 1;
      dispatch('open', {});
    });

    return ws;
  };

  return { createWebSocket, sessions };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 1_500,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeSnapshot(sessionId: string) {
  return {
    sessionId,
    isRunning: false,
    recentMessages: [],
  };
}

describe('GeminiLiveTransport tool deadlines and abort propagation', () => {
  it('times out hung WebSocket tool calls, emits error telemetry + one function_result, and ignores late resolve/reject without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const { createWebSocket, sessions } = createFakeWsFactory();
    const telemetry: GeminiLiveToolCallTelemetry[] = [];
    let resolveHung1!: (value: Record<string, unknown>) => void;
    let rejectHung2!: (err: Error) => void;
    let callCount = 0;

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      toolCallTimeoutMs: 40,
      createWebSocket,
      resolveCredentials: () => ({ apiKey: 'AIzaSyFakeDeadlineWs' }),
      onToolCall: (t) => telemetry.push(t),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_timeout_1',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'sess_timeout_1',
          status: 'idle',
        }),
        uiObserve: () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<Record<string, unknown>>((resolve) => {
              resolveHung1 = resolve;
            });
          }
          return new Promise<Record<string, unknown>>((_resolve, reject) => {
            rejectHung2 = reject;
          });
        },
      },
    });

    try {
      await transport.attach({ sessionId: 'sess_timeout_1', voiceName: 'Aoede' }, () =>
        makeSnapshot('sess_timeout_1'),
      );
      const wsSession = sessions[0]!;

      wsSession.emitJson({
        event_type: 'function_call',
        call_id: 'call_hung_resolve',
        name: 'ui_observe',
        arguments: { query: 'button' },
      });
      wsSession.emitJson({
        event_type: 'function_call',
        call_id: 'call_hung_reject',
        name: 'ui_observe',
        arguments: { query: 'input' },
      });

      await waitForCondition(
        () =>
          wsSession.sent.filter((m) => m.event_type === 'function_result').length === 2 &&
          telemetry.filter((t) => t.status === 'error').length === 2,
        1_000,
        'both hung tool calls to time out',
      );

      const results = wsSession.sent.filter((m) => m.event_type === 'function_result');
      assert.equal(results.length, 2);
      for (const res of results) {
        assert.equal(res.is_error, true);
        assert.equal(res.name, 'ui_observe');
        const parsed = JSON.parse(String(res.result)) as Record<string, unknown>;
        assert.equal(parsed.ok, false);
        assert.equal(parsed.error, 'tool_timeout');
        assert.equal(parsed.tool, 'ui_observe');
        assert.equal(parsed.timeoutMs, 40);
      }

      const errorTelemetry = telemetry.filter((t) => t.status === 'error');
      assert.equal(errorTelemetry.length, 2);
      assert.ok(errorTelemetry[0]!.resultPreview?.includes('tool_timeout'));

      // Settle both uncooperative handlers AFTER timeout
      resolveHung1({ ok: true, late: true });
      rejectHung2(new Error('late_boom_after_timeout'));
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(
        wsSession.sent.filter((m) => m.event_type === 'function_result').length,
        2,
        'late settlement must not send duplicate function_result',
      );
      assert.equal(
        telemetry.filter((t) => t.status !== 'started').length,
        2,
        'late settlement must not emit duplicate completion telemetry',
      );
      assert.equal(unhandled.length, 0, 'late rejection must not cause unhandledRejection');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await transport.detach();
    }
  });

  it('unblocks queued pendingBootstrapExitSwap automatically when a hung tool times out without reconnecting', async () => {
    const { createWebSocket, sessions } = createFakeWsFactory({ interactionIdPrefix: 'int_boot_' });
    const events: ManagedDuplexAudioEvent[] = [];

    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      bootstrapMode: true,
      bootstrapLocale: 'en',
      toolCallTimeoutMs: 50,
      createWebSocket,
      resolveCredentials: () => ({ apiKey: 'AIzaSyFakeBootstrapTimeout' }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_boot_1',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'sess_boot_1',
          status: 'idle',
        }),
        uiObserve: () => new Promise<Record<string, unknown>>(() => {}),
      },
    });
    transport.subscribe((ev) => events.push(ev));

    try {
      await transport.attach({ sessionId: 'sess_boot_1', voiceName: 'Aoede' }, () =>
        makeSnapshot('sess_boot_1'),
      );
      assert.equal(sessions.length, 1);

      sessions[0]!.emitJson({
        event_type: 'function_call',
        call_id: 'call_boot_hung',
        name: 'ui_observe',
        arguments: {},
      });
      await new Promise((r) => setTimeout(r, 10));

      const exited = await transport.exitBootstrapMode();
      assert.equal(exited, true);
      assert.equal(sessions.length, 1, 'swap must wait while tool call is still in flight');

      await waitForCondition(
        () =>
          sessions[0]!.sent.some(
            (m) => m.event_type === 'function_result' && m.call_id === 'call_boot_hung',
          ) && sessions.length === 2,
        1_500,
        'hung tool timeout to clear activeToolCalls and execute queued bootstrap-exit swap',
      );

      const timeoutResult = sessions[0]!.sent.find(
        (m) => m.event_type === 'function_result' && m.call_id === 'call_boot_hung',
      )!;
      assert.equal(timeoutResult.is_error, true);
      assert.equal(JSON.parse(String(timeoutResult.result)).error, 'tool_timeout');

      const secondCreate = sessions[1]!.sent.find((m) => m.event_type === 'interaction.create')!;
      const secondTools = (secondCreate.tools as Array<{ name?: string }>) ?? [];
      assert.equal(
        secondTools.some((t) => t.name === BOOTSTRAP_IDENTITY_TOOL.name),
        false,
        'swapped session must no longer include BOOTSTRAP_IDENTITY_TOOL',
      );
      assert.equal(
        events.filter((e) => e.type === 'audio.closed').length,
        0,
        'bootstrap-exit swap must complete in place without audio.closed reconnect',
      );
    } finally {
      await transport.detach();
    }
  });

  it('forwards callState.abort.signal to sharedCapabilities.execute and aborts it on both timeout and detach', async () => {
    const { createWebSocket, sessions } = createFakeWsFactory();
    const observedSignals: Array<AbortSignal | undefined> = [];
    const telemetry: GeminiLiveToolCallTelemetry[] = [];

    const registry = new SharedCapabilityRegistry();
    registry.register({
      name: 'cooperative_probe',
      description: 'Waits until aborted.',
      parameters: { type: 'object', properties: {} },
      exposure: 'both',
      execute: (_args, ctx) => {
        observedSignals.push(ctx.signal);
        return new Promise<Record<string, unknown>>((resolve) => {
          ctx.signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, abortedBySignal: true }),
            { once: true },
          );
        });
      },
    });

    // Part A: Timeout aborts shared capability signal and emits timeout function_result
    const transportA = new GeminiLiveTransport({
      model: 'gemini-live-1',
      toolCallTimeoutMs: 40,
      sharedCapabilities: registry,
      createWebSocket,
      resolveCredentials: () => ({ apiKey: 'AIzaSyFakeAbortTimeout' }),
      onToolCall: (t) => telemetry.push(t),
    });

    try {
      await transportA.attach({ sessionId: 'sess_abort_a', voiceName: 'Aoede' }, () =>
        makeSnapshot('sess_abort_a'),
      );
      sessions[0]!.emitJson({
        event_type: 'function_call',
        call_id: 'call_shared_timeout',
        name: 'cooperative_probe',
        arguments: {},
      });

      await waitForCondition(
        () => sessions[0]!.sent.some((m) => m.event_type === 'function_result'),
        1_000,
        'shared capability timeout function_result',
      );

      assert.ok(observedSignals[0], 'invokeBuiltinLiveTool must forward AbortSignal');
      assert.equal(observedSignals[0]!.aborted, true, 'signal must be aborted on timeout');
      const res = sessions[0]!.sent.find((m) => m.event_type === 'function_result')!;
      assert.equal(res.is_error, true);
      assert.equal(JSON.parse(String(res.result)).error, 'tool_timeout');
    } finally {
      await transportA.detach();
    }

    // Part B: detach() aborts shared capability signal and suppresses function_result & error telemetry
    const telemetryB: GeminiLiveToolCallTelemetry[] = [];
    const transportB = new GeminiLiveTransport({
      model: 'gemini-live-1',
      toolCallTimeoutMs: 5_000,
      sharedCapabilities: registry,
      createWebSocket,
      resolveCredentials: () => ({ apiKey: 'AIzaSyFakeAbortDetach' }),
      onToolCall: (t) => telemetryB.push(t),
    });

    await transportB.attach({ sessionId: 'sess_abort_b', voiceName: 'Aoede' }, () =>
      makeSnapshot('sess_abort_b'),
    );
    const wsSessionB = sessions[1]!;
    wsSessionB.emitJson({
      event_type: 'function_call',
      call_id: 'call_shared_detach',
      name: 'cooperative_probe',
      arguments: {},
    });

    await waitForCondition(
      () => observedSignals.length === 2,
      1_000,
      'shared capability execution to start',
    );
    assert.equal(observedSignals[1]!.aborted, false);

    await transportB.detach();
    assert.equal(observedSignals[1]!.aborted, true, 'detach() must abort in-flight capability signal');
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(
      wsSessionB.sent.filter((m) => m.event_type === 'function_result').length,
      0,
      'detach() must suppress function_result',
    );
    assert.equal(
      telemetryB.filter((t) => t.status !== 'started').length,
      0,
      'detach() must suppress completion/error telemetry',
    );
  });

  it('supports longer per-tool timeout overrides for slow built-in tools and bounded defaults', async () => {
    assert.equal(resolveLiveToolCallTimeoutMs('ui_observe'), DEFAULT_LIVE_TOOL_CALL_TIMEOUT_MS);
    assert.equal(
      resolveLiveToolCallTimeoutMs('capture_live_audio_clip'),
      DEFAULT_LIVE_SLOW_TOOL_CALL_TIMEOUTS_MS.capture_live_audio_clip,
    );
    assert.equal(
      resolveLiveToolCallTimeoutMs('synthesize_intelligent_ui'),
      DEFAULT_LIVE_SLOW_TOOL_CALL_TIMEOUTS_MS.synthesize_intelligent_ui,
    );
    assert.equal(
      resolveLiveToolCallTimeoutMs('capture_live_audio_clip', 40, { capture_live_audio_clip: 250 }),
      250,
    );

    const { createWebSocket, sessions } = createFakeWsFactory();
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      toolCallTimeoutMs: 30,
      toolCallTimeoutsByName: {
        capture_live_audio_clip: 250,
        synthesize_intelligent_ui: 250,
      },
      createWebSocket,
      resolveCredentials: () => ({ apiKey: 'AIzaSyFakeSlowToolOverrides' }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_slow_1',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'sess_slow_1',
          status: 'idle',
        }),
        captureLiveAudioClip: async () => {
          await new Promise((r) => setTimeout(r, 70));
          return { ok: true, clipId: 'clip_1' };
        },
        synthesizeIntelligentUi: async () => {
          await new Promise((r) => setTimeout(r, 70));
          return { ok: true, outputId: 'ui_1' };
        },
      },
    });

    try {
      await transport.attach({ sessionId: 'sess_slow_1', voiceName: 'Aoede' }, () =>
        makeSnapshot('sess_slow_1'),
      );
      const wsSession = sessions[0]!;

      wsSession.emitJson({
        event_type: 'function_call',
        call_id: 'call_clip',
        name: 'capture_live_audio_clip',
        arguments: { seconds: 5 },
      });
      wsSession.emitJson({
        event_type: 'function_call',
        call_id: 'call_ui',
        name: 'synthesize_intelligent_ui',
        arguments: { goal: 'Build a dashboard' },
      });

      await waitForCondition(
        () => wsSession.sent.filter((m) => m.event_type === 'function_result').length === 2,
        1_000,
        'both slow tools to succeed under per-tool overrides',
      );

      for (const res of wsSession.sent.filter((m) => m.event_type === 'function_result')) {
        assert.equal(res.is_error, false);
        assert.equal(JSON.parse(String(res.result)).ok, true);
      }
    } finally {
      await transport.detach();
    }
  });

  it('sends structured timeout function_result over WebRTC and suppresses stale results when interactionId changes', async () => {
    let createSeq = 0;
    const fetchMock: typeof fetch = async () => {
      createSeq += 1;
      return new Response(
        JSON.stringify({ id: `int_rtc_${createSeq}`, status: 'in_progress' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const sentRtc: Array<Record<string, unknown>> = [];
    const transport = new GeminiLiveTransport({
      model: 'gemini-live-1',
      toolCallTimeoutMs: 40,
      fetchImpl: fetchMock,
      resolveCredentials: () => ({
        apiKey: 'AIzaSyFakeWebRtcTimeout',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      }),
      workerBridge: {
        dispatchOrSteer: async () => ({
          accepted: true,
          sessionId: 'sess_rtc_1',
          action: 'dispatched',
          status: 'running',
        }),
        stopWorker: async () => ({
          stopped: false,
          sessionId: 'sess_rtc_1',
          status: 'idle',
        }),
        uiObserve: () => new Promise<Record<string, unknown>>(() => {}),
      },
    });

    try {
      await transport.prepareWebRtcInteraction(
        { sessionId: 'sess_rtc_1', voiceName: 'Aoede' },
        () => makeSnapshot('sess_rtc_1'),
      );
      transport.attachWebRtcDataChannelBridge((payload) => {
        sentRtc.push(payload);
        return true;
      });

      transport.handleExternalUpstreamEvent({
        event_type: 'function_call',
        call_id: 'call_rtc_hung',
        name: 'ui_observe',
        arguments: {},
      });

      await waitForCondition(
        () => sentRtc.some((m) => m.event_type === 'function_result' && m.call_id === 'call_rtc_hung'),
        1_000,
        'WebRTC timeout function_result',
      );

      const res = sentRtc.find(
        (m) => m.event_type === 'function_result' && m.call_id === 'call_rtc_hung',
      )!;
      assert.equal(res.is_error, true);
      assert.equal(JSON.parse(String(res.result)).error, 'tool_timeout');

      // Part B: If interactionId changes before a tool call times out, suppress stale function_result
      const countBeforeStale = sentRtc.length;
      transport.handleExternalUpstreamEvent({
        event_type: 'function_call',
        call_id: 'call_rtc_stale_interaction',
        name: 'ui_observe',
        arguments: {},
      });
      await transport.prepareWebRtcInteraction(
        { sessionId: 'sess_rtc_1', voiceName: 'Puck' },
        () => makeSnapshot('sess_rtc_1'),
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        sentRtc
          .slice(countBeforeStale)
          .some((m) => m.event_type === 'function_result' && m.call_id === 'call_rtc_stale_interaction'),
        false,
        'stale function_result must not be sent after interactionId changes',
      );
    } finally {
      await transport.detach();
    }
  });
});
