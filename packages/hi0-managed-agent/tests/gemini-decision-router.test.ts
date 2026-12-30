import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BUILTIN_DEC_2026_CATALOG_MODELS,
  extractModelInfosFromPayload,
  GEMINI_DECISION_FALLBACK_MODEL,
  GEMINI_DECISION_PRIMARY_MODEL,
  GeminiDecisionRouter,
  getManagedProviderPreset,
  GOOGLE_ROUTED_DEEP_MODEL,
  GOOGLE_ROUTED_FAST_MODEL,
  GOOGLE_ROUTED_FRONTIER_MODEL,
  isGoogleIntelligentRoutingEnabled,
  ManagedFxDriver,
  probeProviderConnection,
  resolveAuxiliaryGeminiModels,
  resolveEffectiveGoogleFallbackModel,
  type ManagedResolvedProviderConfig,
  type ManagedDriverEvent,
} from '../src/index.js';

function makeDecisionsResponse(answers: {
  needs_frontier_model?: [number, number];
  needs_deep_thinking_effort?: [number, number];
  explicit_deep_or_audit_intent?: [number, number];
  user_correction_or_retry_signal?: [number, number];
}): Response {
  const mk = (pair?: [number, number], def: [number, number] = [0.08, 0.88]) => ({
    type: 'noul',
    noul: pair ? pair[0] : def[0],
    confidence: pair ? pair[1] : def[1],
  });
  return new Response(
    JSON.stringify({
      answers: {
        needs_frontier_model: mk(answers.needs_frontier_model),
        needs_deep_thinking_effort: mk(answers.needs_deep_thinking_effort),
        explicit_deep_or_audit_intent: mk(answers.explicit_deep_or_audit_intent),
        user_correction_or_retry_signal: mk(answers.user_correction_or_retry_signal),
      },
      usage: {
        total_input_tokens: 136,
        total_output_tokens: 0,
        total_tokens: 136,
      },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

function makeGoogleInteractionsSseResponse(text: string): Response {
  const interId = `inter_${Math.random().toString(36).slice(2, 10)}`;
  const events = [
    {
      event_type: 'interaction.created',
      interaction: { id: interId, status: 'in_progress' },
    },
    {
      event_type: 'step.start',
      index: 0,
      step: { type: 'model_output', content: [] },
    },
    {
      event_type: 'step.delta',
      index: 0,
      delta: { type: 'text', text },
    },
    {
      event_type: 'step.stop',
      index: 0,
    },
    {
      event_type: 'interaction.completed',
      interaction: {
        id: interId,
        status: 'completed',
        usage: { total_input_tokens: 32, total_output_tokens: 12, total_tokens: 44 },
      },
    },
  ];
  const sseBody = events
    .map((ev) => `event: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
    .join('');
  return new Response(sseBody, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

describe('Context-aware, Prefix-Cache-clean GeminiDecisionRouter', () => {
  it('sends official POST /v1beta/decisions 4-signal schema and splits Helium vs Neon with uncertainty calibration', async () => {
    const capturedCalls: Array<{
      url: string;
      apiKey: string | null;
      body: Record<string, unknown>;
    }> = [];

    const router = new GeminiDecisionRouter({
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedCalls.push({
          url,
          apiKey: headers.get('x-goog-api-key'),
          body,
        });

        const prompt = String(body.input ?? '');
        if (prompt.includes('冷笑话')) {
          return makeDecisionsResponse({
            needs_frontier_model: [0.05, 0.94],
            needs_deep_thinking_effort: [0.03, 0.95],
          });
        }
        if (prompt.includes('东京天气')) {
          return makeDecisionsResponse({
            needs_frontier_model: [0.28, 0.86],
            needs_deep_thinking_effort: [0.15, 0.88],
          });
        }
        if (prompt.includes('英伟达')) {
          return makeDecisionsResponse({
            needs_frontier_model: [0.91, 0.93],
            needs_deep_thinking_effort: [0.52, 0.84],
          });
        }
        // Low confidence borderline query -> RouteLLM-style uncertainty escalation to Neon
        return makeDecisionsResponse({
          needs_frontier_model: [0.31, 0.44],
        });
      },
    });

    const chatDecision = await router.routeTurn({
      apiKey: 'test-google-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      promptText: '给我讲个简短的冷笑话',
    });
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].url, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(capturedCalls[0].apiKey, 'test-google-key');
    assert.equal(capturedCalls[0].body.model, GEMINI_DECISION_PRIMARY_MODEL);
    const questions = capturedCalls[0].body.questions as Record<string, { type: string }>;
    assert.deepEqual(Object.keys(questions).sort(), [
      'explicit_deep_or_audit_intent',
      'needs_deep_thinking_effort',
      'needs_frontier_model',
      'user_correction_or_retry_signal',
    ]);
    assert.equal(chatDecision.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(chatDecision.effort, 'low');
    assert.equal(chatDecision.reason, 'fast_default');

    const weatherDecision = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '今天东京天气怎么样？',
    });
    assert.equal(weatherDecision.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(weatherDecision.effort, 'medium');

    const earningsDecision = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '对比分析英伟达最近三季财报并做个看板',
    });
    assert.equal(earningsDecision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(earningsDecision.effort, 'medium');
    assert.equal(earningsDecision.reason, 'frontier_complexity');

    const uncertainDecision = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我看看这段日志是不是正常',
    });
    assert.equal(uncertainDecision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(uncertainDecision.reason, 'uncertainty_escalation');
  });

  it('handles open or ill-posed prompts naturally via 2-tier + effort budget without any keyword blacklist', async () => {
    const router = new GeminiDecisionRouter({
      fetchImpl: async () =>
        makeDecisionsResponse({
          needs_frontier_model: [0.89, 0.91],
          // Open / ill-posed prompts have low well-posed formal deduction closure and no explicit repo-audit signal
          needs_deep_thinking_effort: [0.18, 0.85],
          explicit_deep_or_audit_intent: [0.12, 0.9],
        }),
    });

    // Both famous open conjectures AND arbitrary novel ill-posed paradoxes land on Neon (medium),
    // never wasting 2 minutes of silent Carbon (high) compute, with zero regex special-casing.
    for (const promptText of [
      '现在给我证明一下黎曼猜想',
      '构造一个对任意输入既停机又永不停机的确定性图灵机并给出形式证明',
    ]) {
      const decision = await router.routeTurn({
        apiKey: 'test-google-key',
        promptText,
      });
      assert.equal(decision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(decision.effort, 'medium');
      assert.equal(decision.reason, 'frontier_complexity');
    }
  });

  it('preserves multi-turn session context on short continuations, escalates on user correction, and steps down on topic switch', async () => {
    const decisionInputs: string[] = [];

    const router = new GeminiDecisionRouter({
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string };
        const text = String(body.input ?? '');
        decisionInputs.push(text);

        if (text.includes('顺便问下现在几点')) {
          return makeDecisionsResponse({
            needs_frontier_model: [0.06, 0.94],
            needs_deep_thinking_effort: [0.04, 0.95],
          });
        }
        if (text.includes('不对，改完高并发下还是死锁')) {
          return makeDecisionsResponse({
            needs_frontier_model: [0.88, 0.92],
            needs_deep_thinking_effort: [0.84, 0.89],
            user_correction_or_retry_signal: [0.92, 0.91],
          });
        }
        // Turn 1 (deadlock root-cause) and Turn 2 ("继续，把方案二写出来" with session context)
        return makeDecisionsResponse({
          needs_frontier_model: [0.87, 0.9],
          needs_deep_thinking_effort: [0.62, 0.83],
        });
      },
    });

    // Turn 1: initial complex debugging task -> Neon
    const t1 = await router.routeTurn({
      sessionId: 'sess_multi',
      apiKey: 'test-google-key',
      promptText: '排查一下分布式队列在高并发下的死锁根因',
    });
    assert.equal(t1.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.doesNotMatch(decisionInputs[0], /\[Session Context\]/);

    router.recordTurnOutcome('sess_multi', {
      userPrompt: '排查一下分布式队列在高并发下的死锁根因',
      assistantReply: '已定位到 worker.ts 与 queue.ts 存在锁顺序反转，有两种修复方案。',
      model: t1.targetModel,
      effort: t1.effort,
      toolCallsCount: 4,
      hadToolError: false,
    });

    // Turn 2: brief follow-up "继续，把方案二写出来" receives full [Session Context] and stays on Neon!
    const t2 = await router.routeTurn({
      sessionId: 'sess_multi',
      apiKey: 'test-google-key',
      promptText: '继续，把方案二写出来',
    });
    assert.match(decisionInputs[1], /\[Session Context\]/);
    assert.match(decisionInputs[1], /Previous model tier: gemini-4-neon/);
    assert.match(decisionInputs[1], /锁顺序反转/);
    assert.equal(t2.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(t2.reason, 'session_continuation');

    router.recordTurnOutcome('sess_multi', {
      userPrompt: '继续，把方案二写出来',
      assistantReply: '这是方案二的锁获取实现...',
      model: t2.targetModel,
      effort: t2.effort,
      toolCallsCount: 2,
      hadToolError: false,
    });

    // Turn 3: user pushes back ("不对，改完高并发下还是死锁") -> escalates from Neon to Carbon!
    const t3 = await router.routeTurn({
      sessionId: 'sess_multi',
      apiKey: 'test-google-key',
      promptText: '不对，改完高并发下还是死锁',
    });
    assert.equal(t3.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(t3.effort, 'high');
    assert.equal(t3.reason, 'user_correction_escalation');
    assert.equal(t3.escalatedFromErrorsOrCorrection, true);

    router.recordTurnOutcome('sess_multi', {
      userPrompt: '不对，改完高并发下还是死锁',
      assistantReply: '定位到第三个异步回调重入路径，已修复。',
      model: t3.targetModel,
      effort: t3.effort,
      toolCallsCount: 3,
      hadToolError: false,
    });

    // Turn 4: user switches topic to a simple question -> cleanly steps back down to Helium (low)!
    const t4 = await router.routeTurn({
      sessionId: 'sess_multi',
      apiKey: 'test-google-key',
      promptText: '顺便问下现在几点了',
    });
    assert.equal(t4.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(t4.effort, 'low');
  });

  it('allocates gemini-4-carbon on explicit deep audits and enforces rolling 24h fair-use guardrails', async () => {
    let fakeNow = 1_700_000_000_000;
    const router = new GeminiDecisionRouter({
      maxCarbonTurnsPerWindow: 2,
      carbonWindowMs: 24 * 60 * 60 * 1_000,
      now: () => fakeNow,
      fetchImpl: async () =>
        makeDecisionsResponse({
          needs_frontier_model: [0.95, 0.94],
          needs_deep_thinking_effort: [0.91, 0.9],
          explicit_deep_or_audit_intent: [0.89, 0.88],
        }),
    });

    const audit1 = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '请深度思考并对整个支付重试队列模块做一次穷尽的并发死锁与安全漏洞审计。',
    });
    assert.equal(audit1.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(audit1.effort, 'high');
    assert.equal(audit1.reason, 'explicit_deep_audit');
    assert.equal(router.getRemainingCarbonBudget(), 1);

    fakeNow += 60_000;
    const audit2 = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '请深度思考并形式化验证这套共识状态机的安全性不变量。',
    });
    assert.equal(audit2.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(router.getRemainingCarbonBudget(), 0);

    // 3rd Carbon request within 24h -> gracefully capped to Neon without failing the turn
    fakeNow += 60_000;
    const audit3Capped = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '请深度思考并穷尽审计鉴权网关的令牌吊销竞态。',
    });
    assert.equal(audit3Capped.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(audit3Capped.carbonCappedByFairUse, true);

    // After 24h window -> Carbon budget replenishes
    fakeNow += 24 * 60 * 60 * 1_000 + 1_000;
    assert.equal(router.getRemainingCarbonBudget(), 2);
    const audit4Restored = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '请深度思考并穷尽审计鉴权网关的令牌吊销竞态。',
    });
    assert.equal(audit4Restored.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(audit4Restored.carbonCappedByFairUse, false);
  });

  it('supports cascading tool-error escalation, gemini-decision-1 fallback, and context-aware offline fallback', async () => {
    const triedDecisionModels: string[] = [];
    const fallbackRouter = new GeminiDecisionRouter({
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        triedDecisionModels.push(String(body.model));
        if (body.model === GEMINI_DECISION_PRIMARY_MODEL) {
          return new Response(
            JSON.stringify({ error: { message: 'Model gemini-decision-2 is not found' } }),
            { status: 404 },
          );
        }
        return makeDecisionsResponse({
          needs_frontier_model: [0.12, 0.9],
        });
      },
    });

    const escalatedSimple = await fallbackRouter.routeTurn({
      apiKey: 'test-google-key',
      promptText: '整理当前目录下的脚本',
      consecutiveToolErrors: 2,
    });
    assert.deepEqual(triedDecisionModels, [
      GEMINI_DECISION_PRIMARY_MODEL,
      GEMINI_DECISION_FALLBACK_MODEL,
    ]);
    assert.equal(escalatedSimple.decisionModelUsed, GEMINI_DECISION_FALLBACK_MODEL);
    assert.equal(escalatedSimple.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(escalatedSimple.reason, 'tool_error_escalation');

    // Subsequent non-trivial turn uses cached working `gemini-decision-1` directly
    await fallbackRouter.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我整理一下这个项目的配置说明',
    });
    assert.equal(triedDecisionModels.length, 3);
    assert.equal(triedDecisionModels[2], GEMINI_DECISION_FALLBACK_MODEL);

    // Offline fallback preserves session continuation momentum when `/v1beta/decisions` is unreachable
    const offlineRouter = new GeminiDecisionRouter({
      timeoutMs: 300,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    offlineRouter.recordTurnOutcome('sess_offline', {
      userPrompt: '重构整个状态机架构',
      assistantReply: '已完成第一阶段拆分',
      model: GOOGLE_ROUTED_FRONTIER_MODEL,
      effort: 'medium',
    });
    const offlineContinue = await offlineRouter.routeTurn({
      sessionId: 'sess_offline',
      apiKey: 'test-google-key',
      promptText: '继续，把状态转移表的第二部分补齐',
    });
    assert.equal(offlineContinue.source, 'heuristic_fallback');
    assert.equal(offlineContinue.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
  });

  it('keeps system_instruction 100% byte-for-byte invariant across Helium / Neon / Carbon turns on POST /v1beta/interactions and skips router for BYOK', async () => {
    const decisionInputs: string[] = [];
    const interactionWireModels: string[] = [];
    const interactionSystemInstructions: string[] = [];

    let activeConfig: ManagedResolvedProviderConfig = {
      providerId: 'gemini',
      model: 'auto',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      effortMode: 'auto_fast',
      routingMode: 'official_google',
      apiKey: 'test-official-key',
    };

    const events: ManagedDriverEvent[] = [];
    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => activeConfig,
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
              : init?.body
                ? String(init.body)
                : '{}';
        const body = JSON.parse(rawText) as Record<string, unknown>;

        if (url.endsWith('/v1beta/decisions')) {
          const routerIn = String(body.input ?? '');
          decisionInputs.push(routerIn);
          if (routerIn.includes('[Current User Message]\n不对，改完还是有死锁') || routerIn.endsWith('不对，改完还是有死锁')) {
            return makeDecisionsResponse({
              needs_frontier_model: [0.92, 0.93],
              needs_deep_thinking_effort: [0.88, 0.9],
              user_correction_or_retry_signal: [0.94, 0.92],
            });
          }
          if (routerIn.includes('排查死锁')) {
            return makeDecisionsResponse({
              needs_frontier_model: [0.9, 0.91],
              needs_deep_thinking_effort: [0.6, 0.85],
            });
          }
          return makeDecisionsResponse({
            needs_frontier_model: [0.07, 0.94],
          });
        }

        if (url.includes('/v1beta/interactions')) {
          const wireModel = String(body.model ?? '');
          if (wireModel !== 'gemini-3.5-flash-lite' && wireModel !== 'gemini-flash-lite-latest') {
            interactionWireModels.push(wireModel);
            interactionSystemInstructions.push(String(body.system_instruction ?? ''));
          }
          return makeGoogleInteractionsSseResponse(`Ack from ${wireModel}`);
        }

        return new Response('{}', { status: 200 });
      },
    });

    try {
      // Turn 1: simple greeting -> gemini-helium
      const c1 = await (await driver.submitInput('sess_cache', '打个招呼')).completion;
      assert.equal(c1.stopReason, 'end_turn');
      assert.equal(c1.text, 'Ack from gemini-helium');

      // Turn 2: complex debugging -> gemini-4-neon (and verifies Turn 1 outcome was recorded into [Session Context])
      const c2 = await (await driver.submitInput('sess_cache', '帮我排查死锁根因')).completion;
      assert.equal(c2.stopReason, 'end_turn');
      assert.equal(c2.text, 'Ack from gemini-4-neon');
      assert.match(decisionInputs[1] ?? '', /\[Session Context\]/);

      // Turn 3: user pushback after Neon turn -> escalates to gemini-4-carbon
      const c3 = await (await driver.submitInput('sess_cache', '不对，改完还是有死锁')).completion;
      assert.equal(c3.stopReason, 'end_turn');
      assert.equal(c3.text, 'Ack from gemini-4-carbon');

      assert.equal(decisionInputs.length, 3);
      assert.deepEqual(interactionWireModels, [
        'gemini-helium',
        'gemini-4-neon',
        'gemini-4-carbon',
      ]);

      // Prefix-Cache Invariance: `system_instruction` MUST remain 100% byte-for-byte identical across all 3 turns!
      assert.equal(interactionSystemInstructions.length, 3);
      assert.ok(interactionSystemInstructions[0].length > 100);
      assert.equal(interactionSystemInstructions[1], interactionSystemInstructions[0]);
      assert.equal(interactionSystemInstructions[2], interactionSystemInstructions[0]);

      const startedModels = events
        .filter(
          (e): e is Extract<ManagedDriverEvent, { type: 'turn.started' }> =>
            e.type === 'turn.started',
        )
        .map((e) => e.model);
      assert.deepEqual(startedModels, [
        'gemini-helium',
        'gemini-4-neon',
        'gemini-4-carbon',
      ]);

      // BYOK pinned model -> 0 calls to `/v1beta/decisions`
      activeConfig = {
        providerId: 'gemini',
        model: 'gemini-4-neon',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        apiKey: 'user-byok-key',
      };
      const c4 = await (await driver.submitInput('sess_byok', '用我自己的 BYOK Key 直接跑'))
        .completion;
      assert.equal(c4.stopReason, 'end_turn');
      assert.equal(decisionInputs.length, 3, 'BYOK must never call /v1beta/decisions');
      assert.equal(interactionWireModels[3], 'gemini-4-neon');
    } finally {
      await driver.close();
    }
  });

  it('removes deprecated gemini-4-argon, exposes auto routing option, and probes concrete model on auto handshake', async () => {
    const catalogIds = new Set(BUILTIN_DEC_2026_CATALOG_MODELS.map((m) => m.id));
    assert.equal(catalogIds.has('gemini-4-argon'), false);
    assert.equal(catalogIds.has('gemini-helium'), true);
    assert.equal(catalogIds.has('gemini-4-neon'), true);
    assert.equal(catalogIds.has('gemini-4-carbon'), true);

    const geminiPreset = getManagedProviderPreset('gemini');
    assert.equal(geminiPreset.suggestedModels.includes('gemini-4-argon'), false);
    assert.equal(geminiPreset.suggestedModels[0], 'auto');
    assert.equal(geminiPreset.suggestedModels.includes('gemini-helium'), true);
    assert.equal(geminiPreset.suggestedModels.includes('gemini-4-neon'), true);
    assert.equal(geminiPreset.suggestedModels.includes('gemini-4-carbon'), true);

    const probedUrls: string[] = [];
    const probeRes = await probeProviderConnection({
      providerId: 'gemini',
      model: 'auto',
      apiKey: 'test-probe-key',
      fetchImpl: async (input: string | URL | Request) => {
        const u = typeof input === 'string' ? input : input.toString();
        probedUrls.push(u);
        if (u.endsWith('/v1beta/models')) {
          return new Response(
            JSON.stringify({
              models: [
                { name: 'models/gemini-helium' },
                { name: 'models/gemini-4-neon' },
                { name: 'models/gemini-4-carbon' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.verifiedModel, 'auto');
    assert.equal(probedUrls.some((u) => u.includes('/models/auto:')), false);
    assert.equal(probedUrls.some((u) => u.includes('/models/gemini-helium:generateContent')), true);
    assert.equal(probeRes.models.includes('auto'), true);

    // Verify `/v1beta/models` payload filtering & priority ranking (excludes antigravity-preview, *-image, *-computer-use; ranks modern models ahead of legacy 2.5)
    const parsedModels = extractModelInfosFromPayload(
      {
        models: [
          { name: 'models/antigravity-preview-05-2026', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-computer-use-preview', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-helium', supportedGenerationMethods: ['generateContent'] },
        ],
      },
      'gemini',
    );
    assert.deepEqual(
      parsedModels.map((m) => m.id),
      ['gemini-helium', 'gemini-4-neon', 'gemini-2.5-flash'],
    );
  });

  it('enforces a single shared timeoutMs budget across primary 404 and fallback retry, and skips fallback when remaining budget is too small', async () => {
    const waitAbortable = (ms: number, signal?: AbortSignal | null) =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Aborted'));
          return;
        }
        const timer = setTimeout(resolve, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });

    // Case 1: Slow 404 on primary (100ms) + hanging fallback within 450ms shared budget
    const attemptedModels1: string[] = [];
    const router1 = new GeminiDecisionRouter({
      timeoutMs: 450,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        attemptedModels1.push(String(body.model));
        if (body.model === GEMINI_DECISION_PRIMARY_MODEL) {
          await waitAbortable(100, init?.signal);
          return new Response(
            JSON.stringify({ error: { message: 'Model gemini-decision-2 is not found' } }),
            { status: 404 },
          );
        }
        // Fallback stalls until aborted by the remaining shared deadline (~350ms)
        await waitAbortable(2_000, init?.signal);
        return makeDecisionsResponse({ needs_frontier_model: [0.1, 0.9] });
      },
    });

    const t0 = Date.now();
    const res1 = await router1.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我看看这段日志是不是正常',
    });
    const elapsed1 = Date.now() - t0;

    assert.deepEqual(attemptedModels1, [
      GEMINI_DECISION_PRIMARY_MODEL,
      GEMINI_DECISION_FALLBACK_MODEL,
    ]);
    assert.equal(res1.source, 'heuristic_fallback');
    assert.equal(
      res1.targetModel,
      GOOGLE_ROUTED_FRONTIER_MODEL,
      'timeout fallback on non-trivial prompt must fail-safe to frontier Neon instead of downgrading to Helium',
    );
    assert.equal(res1.reason, 'uncertainty_escalation');
    assert.ok(
      elapsed1 < 750,
      `Expected shared 450ms budget to abort fallback well before 2x timeout (900ms), got ${elapsed1}ms`,
    );

    // Case 2: Slow 404 on primary (220ms) within 300ms budget leaves < 200ms remaining -> skips fallback retry altogether
    // AND persists `gemini-decision-1` immediately so the next turn skips `gemini-decision-2`.
    const attemptedModels2: string[] = [];
    let shouldDelayPrimary = true;
    const router2 = new GeminiDecisionRouter({
      timeoutMs: 300,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        attemptedModels2.push(String(body.model));
        if (body.model === GEMINI_DECISION_PRIMARY_MODEL) {
          if (shouldDelayPrimary) {
            await waitAbortable(220, init?.signal);
          }
          return new Response(
            JSON.stringify({ error: { message: 'Model gemini-decision-2 is not found' } }),
            { status: 404 },
          );
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.1, 0.9] });
      },
    });

    const res2 = await router2.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我看看这段日志是不是正常',
    });
    assert.deepEqual(attemptedModels2, [GEMINI_DECISION_PRIMARY_MODEL]);
    assert.equal(res2.source, 'heuristic_fallback');

    shouldDelayPrimary = false;
    const res2Next = await router2.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我看看这段日志是不是正常',
    });
    assert.deepEqual(attemptedModels2, [
      GEMINI_DECISION_PRIMARY_MODEL,
      GEMINI_DECISION_FALLBACK_MODEL,
    ]);
    assert.equal(res2Next.source, 'decisions_api');
    assert.equal(res2Next.decisionModelUsed, GEMINI_DECISION_FALLBACK_MODEL);
  });

  it('opens a short per-endpoint cooldown after 3 consecutive timeouts and resumes API calls after expiry without penalizing caller aborts', async () => {
    let fakeNow = 1_700_000_000_000;
    let shouldStall = true;
    let fetchCalls = 0;

    const router = new GeminiDecisionRouter({
      timeoutMs: 120,
      now: () => fakeNow,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        if (shouldStall) {
          await new Promise<void>((resolve, reject) => {
            if (init?.signal?.aborted) {
              reject(new Error('Aborted'));
              return;
            }
            const timer = setTimeout(resolve, 5_000);
            init?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new Error('Aborted'));
              },
              { once: true },
            );
          });
        }
        return makeDecisionsResponse({ needs_frontier_model: [0.05, 0.95] });
      },
    });

    // First 2 timeouts do NOT trip the circuit breaker (resilient to transient jitter)
    const fail1 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 1' });
    assert.equal(fail1.source, 'heuristic_fallback');
    assert.equal(fail1.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(fetchCalls, 1);

    const fail2 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 2' });
    assert.equal(fail2.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 2);

    // 3rd consecutive timeout opens the 30s cooldown
    const fail3 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 3' });
    assert.equal(fail3.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 3);

    // During cooldown window -> returns heuristic_fallback immediately with 0 network calls
    fakeNow += 10_000;
    const cooled1 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 4' });
    assert.equal(cooled1.source, 'heuristic_fallback');
    assert.equal(cooled1.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(fetchCalls, 3);

    fakeNow += 19_999;
    const cooled2 = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 5' });
    assert.equal(cooled2.source, 'heuristic_fallback');
    assert.equal(fetchCalls, 3);

    // After 30s cooldown expires -> resumes calling /v1beta/decisions and resets health on success
    shouldStall = false;
    fakeNow += 2;
    const recovered = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 6' });
    assert.equal(recovered.source, 'decisions_api');
    assert.equal(recovered.targetModel, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(fetchCalls, 4);

    // Caller-initiated aborts must NOT trigger endpoint cooldown
    for (let i = 0; i < 4; i += 1) {
      const ac = new AbortController();
      ac.abort();
      const aborted = await router.routeTurn({
        apiKey: 'test-key',
        promptText: `aborted ${i}`,
        signal: ac.signal,
      });
      assert.equal(aborted.source, 'heuristic_fallback');
    }
    const afterAborts = await router.routeTurn({ apiKey: 'test-key', promptText: 'check report 7' });
    assert.equal(afterAborts.source, 'decisions_api');
    assert.equal(fetchCalls, 5);
  });

  it('bypasses /v1beta/decisions via local_fast_path for deterministic tool-error escalations, trivial prompts, explicit deep audits, and short frontier continuations', async () => {
    let fetchCalls = 0;
    const router = new GeminiDecisionRouter({
      maxCarbonTurnsPerWindow: 2,
      fetchImpl: async () => {
        fetchCalls += 1;
        return makeDecisionsResponse({ needs_frontier_model: [0.55, 0.85] });
      },
    });

    // 1. High-confidence trivial prompts with no images -> local_fast_path (0 HTTP calls)
    for (const trivialPrompt of ['你好', 'hi', 'thanks!', '收到']) {
      const decision = await router.routeTurn({
        apiKey: 'test-google-key',
        promptText: trivialPrompt,
      });
      assert.equal(decision.source, 'local_fast_path');
      assert.equal(decision.targetModel, GOOGLE_ROUTED_FAST_MODEL);
      assert.equal(decision.effort, 'low');
      assert.equal(decision.reason, 'fast_default');
      assert.ok(decision.latencyMs < 50);
    }
    assert.equal(fetchCalls, 0);

    // Trivial text WITH an attached image must NOT bypass `/v1beta/decisions`
    const trivialWithImage = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: '你好',
      imageCount: 1,
    });
    assert.equal(trivialWithImage.source, 'decisions_api');
    assert.equal(fetchCalls, 1);

    // 2. Short continuation on an active frontier session -> local_fast_path (0 additional HTTP calls)
    router.recordTurnOutcome('sess_fast_path', {
      userPrompt: '排查分布式锁竞态问题',
      assistantReply: '已定位锁顺序问题，准备写修复补丁',
      model: GOOGLE_ROUTED_FRONTIER_MODEL,
      effort: 'medium',
    });
    for (const continuationPrompt of ['继续', 'continue', '下一步']) {
      const decision = await router.routeTurn({
        sessionId: 'sess_fast_path',
        apiKey: 'test-google-key',
        promptText: continuationPrompt,
      });
      assert.equal(decision.source, 'local_fast_path');
      assert.equal(decision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(decision.effort, 'medium');
      assert.equal(decision.reason, 'session_continuation');
    }
    assert.equal(fetchCalls, 1);

    // 3. Deterministic `consecutiveToolErrors >= 2` escalation from frontier tier -> local_fast_path (0 additional HTTP calls)
    const escalatedCarbon = await router.routeTurn({
      sessionId: 'sess_fast_path',
      apiKey: 'test-google-key',
      promptText: '再试一下这个构建脚本为什么失败',
      consecutiveToolErrors: 2,
    });
    assert.equal(escalatedCarbon.source, 'local_fast_path');
    assert.equal(escalatedCarbon.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(escalatedCarbon.reason, 'tool_error_escalation');
    assert.equal(escalatedCarbon.escalatedFromErrorsOrCorrection, true);
    assert.equal(escalatedCarbon.carbonCappedByFairUse, false);
    assert.equal(fetchCalls, 1);

    // 4. Explicit deep-audit prompt -> local_fast_path consuming 2nd carbon slot (0 additional HTTP calls)
    const explicitDeep = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: 'Please think deeply and perform an exhaustive security audit of auth.ts',
    });
    assert.equal(explicitDeep.source, 'local_fast_path');
    assert.equal(explicitDeep.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(explicitDeep.effort, 'high');
    assert.equal(explicitDeep.reason, 'explicit_deep_audit');
    assert.equal(router.getRemainingCarbonBudget(), 0);
    assert.equal(fetchCalls, 1);

    // 5. Deterministic `consecutiveToolErrors >= 2` when carbon budget is exhausted -> local_fast_path capped to Neon (0 additional HTTP calls)
    const escalatedCapped = await router.routeTurn({
      sessionId: 'sess_fast_path',
      apiKey: 'test-google-key',
      promptText: '再试一下这个构建脚本为什么失败',
      consecutiveToolErrors: 3,
    });
    assert.equal(escalatedCapped.source, 'local_fast_path');
    assert.equal(escalatedCapped.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(escalatedCapped.reason, 'tool_error_escalation');
    assert.equal(escalatedCapped.escalatedFromErrorsOrCorrection, true);
    assert.equal(escalatedCapped.carbonCappedByFairUse, true);
    assert.equal(fetchCalls, 1);
  });

  it('accommodates real-world ~400ms /v1beta/decisions latency under the 1500ms default budget, fail-safes non-trivial domain queries to Neon on outage, and emits accurate turn.started telemetry', async () => {
    // 1. Real-world ~400ms latency must succeed under default 1500ms timeout (previously killed by 300ms cap)
    const realisticLatencyRouter = new GeminiDecisionRouter({
      fetchImpl: async () => {
        await new Promise((resolve) => setTimeout(resolve, 380));
        return makeDecisionsResponse({
          needs_frontier_model: [0.96, 0.96],
          needs_deep_thinking_effort: [0.55, 0.85],
        });
      },
    });
    const realisticResult = await realisticLatencyRouter.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我做一个肺腺癌公共数据集的转录组差异分析',
    });
    assert.equal(realisticResult.source, 'decisions_api');
    assert.equal(realisticResult.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(realisticResult.effort, 'medium');

    // 2. When /v1beta/decisions fails/times out, arbitrary domain queries fail-safe to Neon (medium)
    // without needing any hardcoded discipline keyword regex!
    const failingRouter = new GeminiDecisionRouter({
      timeoutMs: 120,
      fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new Error('Aborted'));
            return;
          }
          const timer = setTimeout(resolve, 5_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('Aborted'));
            },
            { once: true },
          );
        });
        return makeDecisionsResponse({ needs_frontier_model: [0.1, 0.9] });
      },
    });
    const timedOut = await failingRouter.routeTurn({
      apiKey: 'test-google-key',
      promptText: '帮我做一个肺腺癌公共数据集的转录组差异分析',
    });
    assert.equal(timedOut.source, 'heuristic_fallback');
    assert.equal(timedOut.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(timedOut.effort, 'medium');
    assert.equal(timedOut.reason, 'uncertainty_escalation');

    // 2. End-to-end ManagedFxDriver turn.started telemetry for local_fast_path vs decisions_api
    let decisionCalls = 0;
    const events: ManagedDriverEvent[] = [];
    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'auto',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        routingMode: 'official_google',
        apiKey: 'test-official-key',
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
          decisionCalls += 1;
          return makeDecisionsResponse({
            needs_frontier_model: [0.9, 0.92],
            needs_deep_thinking_effort: [0.55, 0.85],
          });
        }
        if (url.includes('/v1beta/interactions')) {
          return makeGoogleInteractionsSseResponse(`Ack from ${String(body.model ?? '')}`);
        }
        return new Response('{}', { status: 200 });
      },
    });

    try {
      // Turn 1: trivial greeting -> local_fast_path (0 decision API calls)
      await (await driver.submitInput('sess_telemetry', '你好')).completion;
      assert.equal(decisionCalls, 0);

      // Turn 2: ambiguous/complex prompt -> decisions_api (1 decision API call)
      await (await driver.submitInput('sess_telemetry', '帮我看看这段日志是不是正常')).completion;
      assert.equal(decisionCalls, 1);

      const turnStartedEvents = events.filter(
        (e): e is Extract<ManagedDriverEvent, { type: 'turn.started' }> =>
          e.type === 'turn.started',
      );
      assert.equal(turnStartedEvents.length, 2);
      assert.equal(turnStartedEvents[0].model, GOOGLE_ROUTED_FAST_MODEL);
      assert.equal(turnStartedEvents[0].effort, 'low');
      assert.equal(turnStartedEvents[0].routingSource, 'local_fast_path');
      assert.equal(turnStartedEvents[0].routingReason, 'fast_default');

      assert.equal(turnStartedEvents[1].model, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(turnStartedEvents[1].effort, 'medium');
      assert.equal(turnStartedEvents[1].routingSource, 'decisions_api');
      assert.equal(turnStartedEvents[1].routingReason, 'frontier_complexity');
    } finally {
      await driver.close();
    }
  });

  it('bypasses /v1beta/decisions via local_fast_path for structural frontier prompts while preserving carbon triggers, ambiguous remote routing, telemetry, and <5ms latency', async () => {
    let fetchCalls = 0;
    const router = new GeminiDecisionRouter({
      maxCarbonTurnsPerWindow: 2,
      fetchImpl: async () => {
        fetchCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 380));
        return makeDecisionsResponse({
          needs_frontier_model: [0.92, 0.94],
          needs_deep_thinking_effort: [0.55, 0.85],
        });
      },
    });

    const longCodeBlockPrompt = [
      'Please fix the race condition in this worker:',
      '```ts',
      'export async function drainQueue(jobs: Array<() => Promise<void>>): Promise<number> {',
      '  let completed = 0;',
      '  await Promise.all(jobs.map(async (job) => { await job(); completed += 1; }));',
      '  return completed;',
      '}',
      '```',
    ].join('\n');

    const stackTracePrompts = [
      'TypeError: Cannot read properties of undefined (reading "sessionId")',
      'NullPointerException: missing transaction context in WorkerPool',
      'Traceback (most recent call last):\n  File "worker.py", line 42, in run',
      'Failed while flushing batch at flushQueue (/app/src/queue.ts:148:17)',
    ];

    const longPrompt480 = 'a'.repeat(480);

    // 1. Structural frontier prompts -> local_fast_path, gemini-4-neon (medium), 0 HTTP calls, < 5ms
    for (const promptText of [longCodeBlockPrompt, ...stackTracePrompts, longPrompt480]) {
      const t0 = performance.now();
      const decision = await router.routeTurn({
        apiKey: 'test-google-key',
        promptText,
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(decision.source, 'local_fast_path');
      assert.equal(decision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(decision.effort, 'medium');
      assert.equal(decision.reason, 'frontier_complexity');
      assert.ok(elapsedMs < 5, `Expected < 5ms local_fast_path latency, got ${elapsedMs.toFixed(2)}ms`);
    }

    // Multi-image prompts (imageCount >= 2), both with text and with empty text
    for (const promptText of ['Compare these two architecture diagrams', '']) {
      const t0 = performance.now();
      const decision = await router.routeTurn({
        apiKey: 'test-google-key',
        promptText,
        imageCount: 2,
      });
      const elapsedMs = performance.now() - t0;
      assert.equal(decision.source, 'local_fast_path');
      assert.equal(decision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(decision.effort, 'medium');
      assert.equal(decision.reason, 'frontier_complexity');
      assert.ok(elapsedMs < 5, `Expected < 5ms local_fast_path latency, got ${elapsedMs.toFixed(2)}ms`);
    }

    // Background structural frontier prompt keeps effort='high'
    const bgDecision = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: longCodeBlockPrompt,
      background: true,
    });
    assert.equal(bgDecision.source, 'local_fast_path');
    assert.equal(bgDecision.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(bgDecision.effort, 'high');
    assert.equal(bgDecision.reason, 'frontier_complexity');
    assert.equal(fetchCalls, 0);

    // 2. Deterministic gemini-4-carbon triggers still win ahead of structural frontier Neon routing
    //    (a) Explicit deep-audit combined with code block -> Carbon (consumes slot 1/2)
    const deepWithCode = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: `Please think deeply and perform an exhaustive security audit:\n${longCodeBlockPrompt}`,
    });
    assert.equal(deepWithCode.source, 'local_fast_path');
    assert.equal(deepWithCode.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(deepWithCode.effort, 'high');
    assert.equal(deepWithCode.reason, 'explicit_deep_audit');
    assert.equal(deepWithCode.carbonCappedByFairUse, false);

    //    (b) Heuristic userCorrection combined with stack trace on active frontier session -> Carbon (consumes slot 2/2)
    router.recordTurnOutcome('sess_struct_carbon', {
      userPrompt: longCodeBlockPrompt,
      assistantReply: 'Updated the worker lock order.',
      model: GOOGLE_ROUTED_FRONTIER_MODEL,
      effort: 'medium',
    });
    const correctionWithTrace = await router.routeTurn({
      sessionId: 'sess_struct_carbon',
      apiKey: 'test-google-key',
      promptText: '不对，还是报错: TypeError: Cannot read properties of undefined at run (/app/src/worker.ts:12:5)',
    });
    assert.equal(correctionWithTrace.source, 'local_fast_path');
    assert.equal(correctionWithTrace.targetModel, GOOGLE_ROUTED_DEEP_MODEL);
    assert.equal(correctionWithTrace.effort, 'high');
    assert.equal(correctionWithTrace.reason, 'user_correction_escalation');
    assert.equal(correctionWithTrace.escalatedFromErrorsOrCorrection, true);
    assert.equal(correctionWithTrace.carbonCappedByFairUse, false);
    assert.equal(router.getRemainingCarbonBudget(), 0);

    //    (c) Budget exhausted: explicit deep audit and consecutiveToolErrors >= 2 cap to fair-use Neon
    const deepCapped = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: `Please think deeply and perform an exhaustive security audit:\n${longCodeBlockPrompt}`,
    });
    assert.equal(deepCapped.source, 'local_fast_path');
    assert.equal(deepCapped.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(deepCapped.carbonCappedByFairUse, true);

    const toolErrCapped = await router.routeTurn({
      sessionId: 'sess_struct_carbon',
      apiKey: 'test-google-key',
      promptText: stackTracePrompts[0],
      consecutiveToolErrors: 2,
    });
    assert.equal(toolErrCapped.source, 'local_fast_path');
    assert.equal(toolErrCapped.targetModel, GOOGLE_ROUTED_FRONTIER_MODEL);
    assert.equal(toolErrCapped.reason, 'tool_error_escalation');
    assert.equal(toolErrCapped.carbonCappedByFairUse, true);
    assert.equal(fetchCalls, 0);

    // 3. Ambiguous / non-structural prompts still call POST /v1beta/decisions (~380ms baseline)
    const shortCodeFence = '```ts\nconst x = 1;\n```';
    const mediumPrompt479 = 'a'.repeat(479);

    const tRemoteStart = performance.now();
    const mediumRemote = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: mediumPrompt479,
    });
    const remoteElapsedMs = performance.now() - tRemoteStart;
    assert.equal(mediumRemote.source, 'decisions_api');
    assert.ok(remoteElapsedMs >= 300, `Expected ~380ms simulated remote latency, got ${remoteElapsedMs.toFixed(2)}ms`);

    const shortFenceRemote = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: shortCodeFence,
    });
    assert.equal(shortFenceRemote.source, 'decisions_api');

    const singleImageRemote = await router.routeTurn({
      apiKey: 'test-google-key',
      promptText: 'What is shown in this screenshot?',
      imageCount: 1,
    });
    assert.equal(singleImageRemote.source, 'decisions_api');
    assert.equal(fetchCalls, 3);

    // 4. End-to-end ManagedFxDriver emits turn.started with local_fast_path + frontier_complexity and 0 /v1beta/decisions calls
    let driverDecisionCalls = 0;
    const driverEvents: ManagedDriverEvent[] = [];
    const driver = new ManagedFxDriver({
      resolveProviderConfig: () => ({
        providerId: 'gemini',
        model: 'auto',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        effortMode: 'auto_fast',
        routingMode: 'official_google',
        apiKey: 'test-official-key',
      }),
      onEvent: (ev) => driverEvents.push(ev),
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
          driverDecisionCalls += 1;
          return makeDecisionsResponse({ needs_frontier_model: [0.9, 0.92] });
        }
        if (url.includes('/v1beta/interactions')) {
          return makeGoogleInteractionsSseResponse(`Ack from ${String(body.model ?? '')}`);
        }
        return new Response('{}', { status: 200 });
      },
    });

    try {
      await (await driver.submitInput('sess_struct_telemetry', longCodeBlockPrompt)).completion;
      assert.equal(driverDecisionCalls, 0);
      const started = driverEvents.filter(
        (e): e is Extract<ManagedDriverEvent, { type: 'turn.started' }> =>
          e.type === 'turn.started',
      );
      assert.equal(started.length, 1);
      assert.equal(started[0].model, GOOGLE_ROUTED_FRONTIER_MODEL);
      assert.equal(started[0].effort, 'medium');
      assert.equal(started[0].routingSource, 'local_fast_path');
      assert.equal(started[0].routingReason, 'frontier_complexity');
    } finally {
      await driver.close();
    }
  });

  it('gates isGoogleIntelligentRoutingEnabled and resolveEffectiveGoogleFallbackModel by discoveredModels', () => {
    const publicModels = ['gemini-2.5-flash', 'gemini-2.5-pro', 'text-embedding-004'];
    const modernModels = ['gemini-helium', 'gemini-4-neon', 'gemini-2.5-pro'];

    // Public key with non-empty discoveredModels disables intelligent routing even for official_google + auto
    assert.equal(
      isGoogleIntelligentRoutingEnabled(
        {
          providerId: 'gemini',
          model: 'auto',
          routingMode: 'official_google',
          discoveredModels: publicModels,
        },
        true,
      ),
      false,
    );

    // Modern Google stack key keeps intelligent routing enabled
    assert.equal(
      isGoogleIntelligentRoutingEnabled(
        {
          providerId: 'gemini',
          model: 'auto',
          routingMode: 'official_google',
          discoveredModels: modernModels,
        },
        true,
      ),
      true,
    );

    // Empty or missing discoveredModels preserves existing behavior (transient network failure safety)
    assert.equal(
      isGoogleIntelligentRoutingEnabled(
        {
          providerId: 'gemini',
          model: 'auto',
          routingMode: 'official_google',
          discoveredModels: [],
        },
        true,
      ),
      true,
    );
    assert.equal(
      isGoogleIntelligentRoutingEnabled(
        {
          providerId: 'gemini',
          model: 'auto',
        },
        true,
      ),
      true,
    );

    // resolveEffectiveGoogleFallbackModel resolves auto to best discovered public chat model
    assert.equal(
      resolveEffectiveGoogleFallbackModel('auto', GOOGLE_ROUTED_FAST_MODEL, publicModels),
      'gemini-2.5-pro',
    );
    assert.equal(
      resolveEffectiveGoogleFallbackModel(
        'auto',
        GOOGLE_ROUTED_FAST_MODEL,
        ['gemini-2.5-flash', 'gemini-3.1-pro-preview', 'gemini-2.5-pro'],
      ),
      'gemini-3.1-pro-preview',
    );
    // Modern key or empty discovery retains the requested fallback
    assert.equal(
      resolveEffectiveGoogleFallbackModel('auto', GOOGLE_ROUTED_FAST_MODEL, modernModels),
      GOOGLE_ROUTED_FAST_MODEL,
    );
    assert.equal(
      resolveEffectiveGoogleFallbackModel('auto', GOOGLE_ROUTED_FAST_MODEL, []),
      GOOGLE_ROUTED_FAST_MODEL,
    );
  });

  it('resolves auxiliary Gemini models and thinkingLevel capabilities by role and discoveredModels', () => {
    const public25 = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
    const public3 = ['gemini-3-pro-preview', 'gemini-3-flash-preview'];
    const internalStack = ['gemini-helium', 'gemini-4-neon', 'gemini-4-carbon'];

    // 1. Public Gemini 2.5 key: selects public models and omits thinkingLevel
    const voicePub = resolveAuxiliaryGeminiModels({
      role: 'voice_grounding',
      discoveredModels: public25,
    });
    assert.equal(voicePub.useInternalGoogleStack, false);
    assert.equal(voicePub.primary.model, 'gemini-2.5-flash');
    assert.equal(voicePub.primary.supportsThinkingLevel, false);
    assert.equal(voicePub.primary.thinkingLevel, undefined);
    assert.ok(voicePub.candidates.every((c) => !c.isInternalGoogleStack));

    const searchPub = resolveAuxiliaryGeminiModels({
      role: 'web_search',
      discoveredModels: public25,
    });
    assert.equal(searchPub.useInternalGoogleStack, false);
    assert.deepEqual(
      searchPub.candidates.map((c) => c.model),
      ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
    );
    assert.ok(searchPub.candidates.every((c) => !c.supportsThinkingLevel && c.thinkingLevel === undefined));

    const compactPub = resolveAuxiliaryGeminiModels({
      role: 'compaction',
      discoveredModels: public25,
    });
    assert.equal(compactPub.primary.model, 'gemini-2.5-flash');
    assert.equal(compactPub.primary.supportsThinkingLevel, false);

    const synthPub = resolveAuxiliaryGeminiModels({
      role: 'ui_synthesis',
      discoveredModels: public25,
    });
    assert.equal(synthPub.primary.model, 'gemini-2.5-pro');
    assert.equal(synthPub.primary.supportsThinkingLevel, false);

    // 2. Public Gemini 3 preview key: keeps thinkingLevel enabled
    const voicePub3 = resolveAuxiliaryGeminiModels({
      role: 'voice_grounding',
      discoveredModels: public3,
    });
    assert.equal(voicePub3.primary.model, 'gemini-3-flash-preview');
    assert.equal(voicePub3.primary.supportsThinkingLevel, true);
    assert.equal(voicePub3.primary.thinkingLevel, 'MINIMAL');

    const synthPub3 = resolveAuxiliaryGeminiModels({
      role: 'ui_synthesis',
      discoveredModels: public3,
    });
    assert.equal(synthPub3.primary.model, 'gemini-3-pro-preview');
    assert.equal(synthPub3.primary.supportsThinkingLevel, true);
    assert.equal(synthPub3.primary.thinkingLevel, 'LOW');

    // 3. Internal Google-stack key: preserves exact internal models and thinkingLevel
    const voiceInternal = resolveAuxiliaryGeminiModels({
      role: 'voice_grounding',
      discoveredModels: internalStack,
    });
    assert.equal(voiceInternal.useInternalGoogleStack, true);
    assert.equal(voiceInternal.primary.model, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(voiceInternal.primary.thinkingLevel, 'MINIMAL');

    const searchInternal = resolveAuxiliaryGeminiModels({
      role: 'web_search',
      discoveredModels: internalStack,
    });
    assert.equal(searchInternal.useInternalGoogleStack, true);
    assert.deepEqual(
      searchInternal.candidates.map((c) => [c.model, c.thinkingLevel]),
      [
        ['gemini-3.5-flash-lite', 'MINIMAL'],
        ['gemini-3.1-flash-lite', 'MINIMAL'],
        [GOOGLE_ROUTED_FAST_MODEL, 'LOW'],
      ],
    );

    const compactInternal = resolveAuxiliaryGeminiModels({
      role: 'compaction',
      discoveredModels: internalStack,
    });
    assert.equal(compactInternal.primary.model, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(compactInternal.primary.thinkingLevel, 'LOW');

    const synthInternal = resolveAuxiliaryGeminiModels({
      role: 'ui_synthesis',
      discoveredModels: internalStack,
    });
    assert.equal(synthInternal.primary.model, GOOGLE_ROUTED_DEEP_MODEL);

    // 4. Empty discoveredModels (env-only key): safe public defaults / 404 fallbacks
    const voiceEmpty = resolveAuxiliaryGeminiModels({ role: 'voice_grounding', discoveredModels: [] });
    assert.equal(voiceEmpty.primary.model, GOOGLE_ROUTED_FAST_MODEL);
    assert.equal(voiceEmpty.fallbackOnNotFound?.model, 'gemini-2.5-flash');
    assert.equal(voiceEmpty.fallbackOnNotFound?.supportsThinkingLevel, false);

    const searchEmpty = resolveAuxiliaryGeminiModels({ role: 'web_search', discoveredModels: [] });
    assert.equal(searchEmpty.candidates[searchEmpty.candidates.length - 1]?.model, 'gemini-2.5-flash');
    assert.equal(searchEmpty.candidates[searchEmpty.candidates.length - 1]?.thinkingLevel, undefined);

    const compactEmpty = resolveAuxiliaryGeminiModels({ role: 'compaction', discoveredModels: [] });
    assert.equal(compactEmpty.fallbackOnNotFound?.model, 'gemini-2.5-flash');

    const synthEmpty = resolveAuxiliaryGeminiModels({ role: 'ui_synthesis', discoveredModels: [] });
    assert.equal(synthEmpty.primary.model, 'gemini-2.5-pro');
  });

  it('normalizes /v1beta/openai, /v1/openai, /openai, and /v1 base URLs to /v1beta/decisions', async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'https://generativelanguage.googleapis.com/v1beta/decisions'],
      [
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'https://generativelanguage.googleapis.com/v1beta/decisions',
      ],
      [
        'https://generativelanguage.googleapis.com/v1/openai/',
        'https://generativelanguage.googleapis.com/v1beta/decisions',
      ],
      ['https://proxy.example.com/gemini/openai', 'https://proxy.example.com/gemini/v1beta/decisions'],
      ['https://proxy.example.com/gemini/v1', 'https://proxy.example.com/gemini/v1beta/decisions'],
    ];

    for (const [rawBaseUrl, expectedUrl] of cases) {
      const seenUrls: string[] = [];
      const router = new GeminiDecisionRouter({
        fetchImpl: async (input: string | URL | Request) => {
          seenUrls.push(typeof input === 'string' ? input : input.toString());
          return makeDecisionsResponse({
            needs_frontier_model: [0.05, 0.92],
            needs_deep_thinking_effort: [0.05, 0.92],
          });
        },
        timeoutMs: 1_000,
      });

      const decision = await router.routeTurn({
        sessionId: `sess_url_${rawBaseUrl ?? 'default'}`,
        apiKey: 'AIzaSyTestUrlNormKey00000000001',
        baseUrl: rawBaseUrl,
        promptText: '讲个冷笑话',
      });

      assert.equal(decision.targetModel, GOOGLE_ROUTED_FAST_MODEL);
      assert.deepEqual(seenUrls, [expectedUrl]);
    }
  });
});
