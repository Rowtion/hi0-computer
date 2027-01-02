import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import React from 'react';

(globalThis as { React?: unknown }).React = React;

const assetLoaderSource = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('?raw')) {
    return nextResolve(specifier.slice(0, -4), context);
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (/\\.(svg|png|webp|jpg|jpeg|ico)(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(url) + ';',
    };
  }
  if (/\\.css(\\?.*)?$/i.test(url)) {
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default {};',
    };
  }
  if (/\\.md(\\?.*)?$/i.test(url)) {
    const cleanPath = fileURLToPath(url.split('?')[0]);
    const raw = readFileSync(cleanPath, 'utf8');
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default ' + JSON.stringify(raw) + ';',
    };
  }
  return nextLoad(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(assetLoaderSource, 'utf8').toString('base64')}`);

test('December 2026 frontier presets, capability inference, latency tone, and relay slug helpers are accurate and free of stale 2024/2025 defaults', async () => {
  const {
    classifyLatencyTone,
    DEFAULT_MANAGED_PROVIDER_PRESETS,
    DEFAULT_MANAGED_PUBLIC_CONFIG,
    extractEndpointHost,
    formatContextWindowTag,
    inferModelCapabilities,
    slugifyRelayProfileId,
  } = await import('../src/managed-agent/types');

  assert.equal(DEFAULT_MANAGED_PUBLIC_CONFIG.model, 'claude-sonnet-5-5');

  const ids = DEFAULT_MANAGED_PROVIDER_PRESETS.map((p) => p.id);
  for (const expectedId of [
    'codex',
    'grok',
    'anthropic',
    'gemini',
    'openai',
    'gateway',
    'openrouter',
    'deepseek',
    'zai',
    'moonshot',
    'qwen',
    'ollama',
    'lmstudio',
    'custom',
  ] as const) {
    assert.ok(ids.includes(expectedId), `Missing provider preset: ${expectedId}`);
  }

  const serializedPresets = JSON.stringify(DEFAULT_MANAGED_PROVIDER_PRESETS);
  assert.doesNotMatch(
    serializedPresets,
    /(?:gemini|qwen)[-_]?2\.|claude[-_]?3[-_]|gpt[-_]?4\./,
    'Presets must contain zero stale 2024/2025 model defaults',
  );

  const sonnet55 = inferModelCapabilities('claude-sonnet-5-5');
  assert.equal(sonnet55.contextWindow, 1_000_000);
  assert.equal(formatContextWindowTag(sonnet55.contextWindow), '1M');
  assert.equal(sonnet55.reasoning, true);
  assert.equal(sonnet55.vision, true);

  const gpt63 = inferModelCapabilities('gpt-6.3-astra');
  assert.equal(formatContextWindowTag(gpt63.contextWindow), '1M');
  assert.equal(gpt63.reasoning, true);
  assert.equal(gpt63.vision, true);

  const glm54 = inferModelCapabilities('glm-5.4');
  assert.equal(formatContextWindowTag(glm54.contextWindow), '1M');
  assert.equal(glm54.reasoning, true);

  assert.equal(classifyLatencyTone(138), 'success');
  assert.equal(classifyLatencyTone(640), 'warning');
  assert.equal(classifyLatencyTone(1240), 'danger');

  assert.equal(extractEndpointHost('https://api.anthropic.com/v1'), 'api.anthropic.com');
  assert.equal(extractEndpointHost('http://127.0.0.1:11434/v1'), '127.0.0.1:11434');

  assert.equal(slugifyRelayProfileId('OneAPI Claude'), 'custom:oneapi-claude');
  assert.equal(
    slugifyRelayProfileId('OneAPI Claude', ['custom:oneapi-claude']),
    'custom:oneapi-claude-2',
  );
});

test('parseManagedSseChunk parses incremental SSE frames, ignores : ping heartbeats, and buffers partial chunks', async () => {
  const { parseManagedSseChunk } = await import('../src/managed-agent/managed-agent-sse');

  const part1 =
    ': ping\n\n' +
    'data: {"seq":1,"sessionId":"s1","timestamp":100,"type":"turn.started","prompt":"Hello"}\n\n' +
    'data: {"seq":2,"sessionId":"s1","timestamp":105,"type":"text.del';
  const batch1 = parseManagedSseChunk(part1);
  assert.equal(batch1.events.length, 1);
  assert.equal(batch1.events[0].type, 'turn.started');
  assert.ok(batch1.remainder.startsWith('data: {"seq":2'));

  const part2 = batch1.remainder + 'ta","delta":"Hi there"}\r\n\r\n';
  const batch2 = parseManagedSseChunk(part2);
  assert.equal(batch2.events.length, 1);
  assert.equal(batch2.events[0].type, 'text.delta');
  assert.equal(batch2.remainder, '');
});

test('applyManagedEventToSnapshot handles full turn lifecycle, tool traces, question pause/resume, steer, and cancellation', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const {
    getManagedAgentSnapshot,
    isManagedProviderConfigured,
    listConnectedManagedProviders,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');
  const { DEFAULT_MANAGED_PUBLIC_CONFIG } = await import('../src/managed-agent/types');

  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();

  // Provider configuration predicate covers API key, OAuth, custom relays, and optional-key local engines (without false positives when unconfigured)
  assert.equal(isManagedProviderConfigured(DEFAULT_MANAGED_PUBLIC_CONFIG), false);
  assert.equal(listConnectedManagedProviders(DEFAULT_MANAGED_PUBLIC_CONFIG).length, 0);
  assert.equal(
    isManagedProviderConfigured({
      ...DEFAULT_MANAGED_PUBLIC_CONFIG,
      activeProvider: 'anthropic',
      hasApiKey: true,
    }),
    true,
  );
  assert.equal(
    isManagedProviderConfigured({
      ...DEFAULT_MANAGED_PUBLIC_CONFIG,
      activeProvider: 'codex',
      oauthConnected: true,
    }),
    true,
  );
  assert.equal(
    isManagedProviderConfigured({
      ...DEFAULT_MANAGED_PUBLIC_CONFIG,
      activeProvider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen4:35b-a3b',
    }),
    true,
  );

  // Seed detail so appended messages are tracked
  snap = {
    ...snap,
    sessionDetails: {
      s1: {
        id: 's1',
        agentId: 'default-operator',
        title: 'Audit workspace',
        status: 'idle',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 1000,
        messages: [],
      },
    },
  };

  snap = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: 's1',
    timestamp: 1010,
    type: 'turn.started',
    userMessage: {
      id: 'u1',
      sessionId: 's1',
      role: 'user',
      text: 'Audit workspace',
      mode: 'prompt',
      createdAt: 1010,
    },
  });
  assert.equal(snap.activeSession?.status, 'running');
  assert.equal(snap.stageSessionId, 's1');

  // Duplicate seq is ignored idempotently
  const dup = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: 's1',
    timestamp: 1010,
    type: 'text.delta',
    delta: 'SHOULD_IGNORE',
  });
  assert.equal(dup, snap);

  snap = applyManagedEventToSnapshot(snap, {
    seq: 2,
    sessionId: 's1',
    timestamp: 1020,
    type: 'thought.delta',
    delta: 'Checking files...',
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 3,
    sessionId: 's1',
    timestamp: 1030,
    type: 'tool.started',
    tool: {
      callId: 'c1',
      toolName: 'glob_files',
      status: 'running',
      startedAt: 1030,
      inputPreview: '{"pattern":"**/*.ts"}',
    },
  });
  assert.equal(snap.streamingBySession.s1?.tools.length, 1);
  assert.equal(snap.streamingBySession.s1?.tools[0].status, 'running');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 4,
    sessionId: 's1',
    timestamp: 1065,
    type: 'tool.completed',
    tool: {
      callId: 'c1',
      toolName: 'glob_files',
      status: 'completed',
      startedAt: 1030,
      endedAt: 1065,
      outputPreview: '12 files matched',
    },
  });
  assert.equal(snap.streamingBySession.s1?.tools[0].status, 'completed');
  assert.equal(snap.streamingBySession.s1?.tools[0].endedAt, 1065);

  snap = applyManagedEventToSnapshot(snap, {
    seq: 5,
    sessionId: 's1',
    timestamp: 1080,
    type: 'question.asked',
    question: {
      requestId: 'q_req_1',
      sessionId: 's1',
      createdAt: 1080,
      questions: [
        {
          id: 'target_env',
          header: 'Scope',
          question: 'Which folder should we clean?',
          options: [
            { id: 'dist', label: 'dist/' },
            { id: 'tmp', label: 'tmp/' },
          ],
        },
      ],
    },
  });
  assert.equal(snap.activeSession?.status, 'waiting_question');
  assert.equal(snap.activeSession?.pendingQuestion?.requestId, 'q_req_1');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 6,
    sessionId: 's1',
    timestamp: 1090,
    type: 'question.answered',
    requestId: 'q_req_1',
    action: 'answered',
  });
  assert.equal(snap.activeSession?.status, 'running');
  assert.equal(snap.activeSession?.pendingQuestion, null);

  snap = applyManagedEventToSnapshot(snap, {
    seq: 7,
    sessionId: 's1',
    timestamp: 1100,
    type: 'steer.accepted',
    text: 'Keep README.md untouched',
  });
  assert.equal(snap.sessionDetails.s1.messages.at(-1)?.mode, 'steer');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 8,
    sessionId: 's1',
    timestamp: 1110,
    type: 'text.delta',
    delta: 'Cleaned dist/ ',
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 9,
    sessionId: 's1',
    timestamp: 1120,
    type: 'text.delta',
    delta: 'successfully.',
  });
  assert.equal(snap.streamingBySession.s1?.text, 'Cleaned dist/ successfully.');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 10,
    sessionId: 's1',
    timestamp: 1150,
    type: 'turn.completed',
    stopReason: 'end_turn',
  });
  assert.equal(snap.streamingBySession.s1, undefined);
  const completedSession = snap.sessions.find((s) => s.id === 's1');
  assert.equal(completedSession?.status, 'idle');
  const lastAsst = snap.sessionDetails.s1.messages.at(-1);
  assert.equal(lastAsst?.role, 'assistant');
  assert.equal(lastAsst?.text, 'Cleaned dist/ successfully.');
  assert.equal(lastAsst?.thought, 'Checking files...');
  assert.equal(lastAsst?.toolTraces?.length, 1);

  // Cancellation sets status to cancelled without recording a fatal error banner
  snap = applyManagedEventToSnapshot(snap, {
    seq: 11,
    sessionId: 's1',
    timestamp: 1200,
    type: 'turn.failed',
    cancelled: true,
    error: 'Turn cancelled by user',
  });
  assert.equal(snap.sessions.find((s) => s.id === 's1')?.status, 'cancelled');
  assert.equal(snap.lastError, null);
});

test('Managed Agent REST store actions (including live model fetch, 1-click quick switch, and provider removal) attach X-Hi0-Viewer-Token via hubFetch and update store deterministically', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    answerManagedQuestionWithResult,
    cancelManagedSession,
    deleteManagedSession,
    dismissManagedStageCapsule,
    fetchManagedProviderModels,
    getManagedAgentSnapshot,
    quickSwitchManagedModel,
    recordManagedProviderLatency,
    refreshManagedProviders,
    refreshManagedStatus,
    removeManagedProvider,
    reopenManagedStageSession,
    resetManagedAgentStoreForTest,
    selectManagedSession,
    sendManagedPrompt,
    steerManagedSession,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('mcp_viewer_tok_42');

  const calls: Array<{ url: string; method: string; viewerHeader: string | null; body: unknown }> = [];
  let activeProviderState = 'anthropic';
  let activeModelState = 'claude-sonnet-5-5';

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const viewerHeader = headers.get('X-Hi0-Viewer-Token');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, method, viewerHeader, body });

    if (url === '/api/managed/providers') {
      return new Response(
        JSON.stringify({
          ok: true,
          providers: [
            {
              id: 'anthropic',
              label: 'Anthropic',
              authKind: 'api_key',
              defaultBaseUrl: 'https://api.anthropic.com/v1',
              defaultModel: 'claude-sonnet-5-5',
              suggestedModels: ['claude-sonnet-5-5', 'claude-opus-5-5'],
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/status') {
      return new Response(
        JSON.stringify({
          ok: true,
          configured: true,
          config: {
            activeProvider: activeProviderState,
            model: activeModelState,
            baseUrl: 'https://api.anthropic.com/v1',
            effortMode: 'auto_fast',
            hasApiKey: true,
            maskedApiKey: 'sk-ant-•••99',
            oauthConnected: false,
            configuredProviders: {
              anthropic: {
                model: 'claude-sonnet-5-5',
                baseUrl: 'https://api.anthropic.com/v1',
                hasApiKey: true,
                maskedApiKey: 'sk-ant-•••99',
                oauthConnected: false,
                lastLatencyMs: 138,
              },
              gemini: {
                model: 'gemini-4-carbon',
                baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
                hasApiKey: true,
                maskedApiKey: 'AIza•••77',
                oauthConnected: false,
                lastLatencyMs: 215,
              },
            },
          },
          activeSession: null,
          recentSessions: [],
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/providers/models' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          providerId: 'anthropic',
          models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2'],
          modelInfos: [
            {
              id: 'claude-sonnet-5-5',
              contextWindow: 1_000_000,
              reasoning: true,
              vision: true,
              source: 'live',
            },
            {
              id: 'claude-fable-5-2',
              contextWindow: 1_000_000,
              reasoning: true,
              vision: true,
              source: 'live',
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/providers/config' && method === 'PUT') {
      const patch = (body ?? {}) as { activeProvider?: string; model?: string };
      if (patch.activeProvider) activeProviderState = patch.activeProvider;
      if (patch.model) activeModelState = patch.model;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/providers/gemini' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_101',
            agentId: 'default-operator',
            title: 'Build landing page',
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 2000,
            updatedAt: 2000,
            messages: [],
          },
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/sessions/sess_101/prompt' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_101',
            agentId: 'default-operator',
            title: 'Build landing page',
            status: 'running',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            pendingQuestion: {
              requestId: 'rq_9',
              sessionId: 'sess_101',
              createdAt: 2010,
              questions: [{ id: 'theme', question: 'Dark or light?' }],
            },
            createdAt: 2000,
            updatedAt: 2020,
            messages: [
              {
                id: 'm1',
                sessionId: 'sess_101',
                role: 'user',
                text: 'Build landing page',
                mode: 'prompt',
                createdAt: 2005,
              },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/sessions/sess_101/steer' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/sessions/sess_101/answer' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/sessions/sess_101/cancel' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/sessions/sess_101' && method === 'GET') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_101',
            agentId: 'default-operator',
            title: 'Build landing page',
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 2000,
            updatedAt: 2100,
            messages: [
              {
                id: 'm1',
                sessionId: 'sess_101',
                role: 'user',
                text: 'Build landing page',
                createdAt: 2005,
              },
              {
                id: 'm2',
                sessionId: 'sess_101',
                role: 'assistant',
                text: 'Landing page ready at /workspace/out/index.html',
                createdAt: 2090,
              },
            ],
          },
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/sessions/sess_101' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response('not found', { status: 404 });
  };

  try {
    await refreshManagedProviders(mockFetch);
    await refreshManagedStatus(mockFetch);
    assert.equal(getManagedAgentSnapshot().configured, true);
    assert.equal(getManagedAgentSnapshot().config.maskedApiKey, 'sk-ant-•••99');

    // Live model discovery persists models in store
    const fetched = await fetchManagedProviderModels(
      { providerId: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
      mockFetch,
    );
    assert.equal(fetched.ok, true);
    assert.ok(fetched.models.some((m) => m.id === 'claude-fable-5-2' && m.source === 'live'));

    // 1-click quick switch updates activeProvider + model
    const switched = await quickSwitchManagedModel(
      { providerId: 'gemini', model: 'gemini-4-carbon' },
      mockFetch,
    );
    assert.equal(switched.ok, true);
    assert.equal(getManagedAgentSnapshot().config.activeProvider, 'gemini');
    assert.equal(getManagedAgentSnapshot().config.model, 'gemini-4-carbon');

    recordManagedProviderLatency('gemini', 142);
    assert.equal(getManagedAgentSnapshot().latencyByProvider.gemini, 142);

    const removed = await removeManagedProvider('gemini', { authKind: 'api_key' }, mockFetch);
    assert.equal(removed.ok, true);

    await sendManagedPrompt('Build landing page', 'prompt', { fetchImpl: mockFetch });
    assert.equal(getManagedAgentSnapshot().selectedSessionId, 'sess_101');
    assert.equal(getManagedAgentSnapshot().stageSessionId, 'sess_101');

    const steered = await steerManagedSession('Use matte Cloud palette', { fetchImpl: mockFetch });
    assert.equal(steered, true);

    const answered = await answerManagedQuestionWithResult(
      'rq_9',
      { theme: 'Cloud' },
      'answered',
      { fetchImpl: mockFetch },
    );
    assert.equal(answered.ok, true);
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_101')?.pendingQuestion,
      null,
    );

    const cancelled = await cancelManagedSession({ fetchImpl: mockFetch });
    assert.equal(cancelled, true);

    const detail = await selectManagedSession('sess_101', { openOnStage: true, fetchImpl: mockFetch });
    assert.equal(detail?.messages.length, 2);

    dismissManagedStageCapsule();
    assert.notEqual(getManagedAgentSnapshot().stageDismissedUpdatedAt, null);

    reopenManagedStageSession('sess_101');
    assert.equal(getManagedAgentSnapshot().stageDismissedUpdatedAt, null);

    const deleted = await deleteManagedSession('sess_101', mockFetch);
    assert.equal(deleted, true);
    assert.equal(getManagedAgentSnapshot().sessions.length, 0);

    // Every single Hub API request carried X-Hi0-Viewer-Token
    assert.ok(calls.length >= 11);
    for (const c of calls) {
      assert.equal(c.viewerHeader, 'mcp_viewer_tok_42', `Missing viewer token on ${c.method} ${c.url}`);
    }
  } finally {
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('applyManagedEventToSnapshot reconciles local_user_* optimistic messages and @hi0/protocol { tool } payloads', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();
  snap = {
    ...snap,
    sessionDetails: {
      wrun_proto_1: {
        id: 'wrun_proto_1',
        agentId: 'default-operator',
        title: 'Inspect repo',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 1000,
        messages: [
          {
            id: 'local_user_1000',
            sessionId: 'wrun_proto_1',
            role: 'user',
            text: 'Inspect repo',
            mode: 'prompt',
            createdAt: 1000,
          },
        ],
      },
    },
  };

  snap = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: 'wrun_proto_1',
    timestamp: 1005,
    type: 'turn.started',
    userMessage: {
      id: 'mmsg_canonical_1',
      sessionId: 'wrun_proto_1',
      role: 'user',
      text: 'Inspect repo',
      mode: 'prompt',
      createdAt: 1005,
    },
  });
  assert.equal(snap.sessionDetails.wrun_proto_1?.messages.length, 1);
  assert.equal(snap.sessionDetails.wrun_proto_1?.messages[0]?.id, 'mmsg_canonical_1');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 2,
    sessionId: 'wrun_proto_1',
    timestamp: 1010,
    type: 'tool.started',
    tool: {
      callId: 'call_p1',
      toolName: 'write_file',
      status: 'running',
      startedAt: 1010,
      inputPreview: '{"path":"notes.md"}',
    },
  });
  assert.equal(snap.streamingBySession.wrun_proto_1?.tools[0]?.toolName, 'write_file');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 3,
    sessionId: 'wrun_proto_1',
    timestamp: 1020,
    type: 'tool.completed',
    tool: {
      callId: 'call_p1',
      toolName: 'write_file',
      status: 'completed',
      startedAt: 1010,
      endedAt: 1020,
      outputPreview: 'Wrote 24 bytes',
      isError: false,
    },
  });
  assert.equal(snap.streamingBySession.wrun_proto_1?.tools[0]?.status, 'completed');
  assert.equal(snap.streamingBySession.wrun_proto_1?.tools[0]?.outputPreview, 'Wrote 24 bytes');
});

test('formatSessionTitlePreview appends ellipsis cleanly and sendManagedPrompt avoids chopped 60-char titles', async () => {
  const { formatSessionTitlePreview } = await import('../src/managed-agent/managed-agent-sse');
  const {
    resetManagedAgentStoreForTest,
    sendManagedPrompt,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  const longPrompt =
    'Draft release-v0.4.md in /workspace/out and summarize the highlights cleanly';
  const formatted = formatSessionTitlePreview(longPrompt);
  assert.equal(formatted.length, 56);
  assert.ok(formatted.endsWith('…'));

  const createBodies: Array<Record<string, unknown>> = [];
  await sendManagedPrompt(longPrompt, 'auto', {
    forceNewSession: true,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/managed/sessions') && init?.method === 'POST') {
        createBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            session: {
              id: 'wrun_title_test',
              agentId: 'default-operator',
              title: 'New Session',
              status: 'idle',
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              createdAt: 1000,
              updatedAt: 1000,
              messages: [],
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          accepted: true,
          mode: 'prompt',
          session: {
            id: 'wrun_title_test',
            agentId: 'default-operator',
            title: formatted,
            status: 'running',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1010,
            messages: [],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  assert.equal(createBodies.length, 1);
  assert.equal(createBodies[0]?.title, undefined);
});

test('Duplex sidecar ask + turn.heartbeat SSE reducer & store preserve active worker turn without interruption', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth.js');
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer.js');
  const {
    askManagedSession,
    dismissManagedSidecar,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
    sendManagedPrompt,
  } = await import('../src/managed-agent/useManagedAgent.js');

  setMcpViewerTokenForTest('tok_duplex_test');
  resetManagedAgentStoreForTest();

  let snap = getManagedAgentSnapshot();
  snap = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: 'sess_dup_1',
    timestamp: 1000,
    type: 'turn.started',
    turnId: 'turn_1',
    userMessage: {
      id: 'u_dup_1',
      sessionId: 'sess_dup_1',
      role: 'user',
      text: 'Run multi-phase task',
      mode: 'prompt',
      createdAt: 1000,
    },
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 2,
    sessionId: 'sess_dup_1',
    timestamp: 3500,
    type: 'turn.heartbeat',
    turnId: 'turn_1',
    phase: 'executing_tool',
    elapsedMs: 2500,
    activeToolName: 'hi0_execute',
    detail: 'PHASE_ALPHA_4921 · 128 B',
  });
  assert.equal(snap.heartbeatsBySession.sess_dup_1?.activeToolName, 'hi0_execute');
  assert.equal(snap.heartbeatsBySession.sess_dup_1?.detail, 'PHASE_ALPHA_4921 · 128 B');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 3,
    sessionId: 'sess_dup_1',
    timestamp: 3600,
    type: 'sidecar.started',
    queryId: 'q_1',
    question: 'Which phase is running?',
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 4,
    sessionId: 'sess_dup_1',
    timestamp: 3700,
    type: 'sidecar.delta',
    queryId: 'q_1',
    delta: 'Currently executing ',
  });
  snap = applyManagedEventToSnapshot(snap, {
    seq: 5,
    sessionId: 'sess_dup_1',
    timestamp: 3800,
    type: 'sidecar.completed',
    queryId: 'q_1',
    question: 'Which phase is running?',
    answer: 'Currently executing PHASE_ALPHA_4921.',
    durationMs: 200,
  });

  assert.equal(snap.sessions[0]?.status, 'running');
  assert.equal(snap.sidecarBySession.sess_dup_1?.length, 1);
  assert.equal(snap.sidecarBySession.sess_dup_1?.[0]?.status, 'completed');
  assert.match(snap.sidecarBySession.sess_dup_1?.[0]?.answer ?? '', /PHASE_ALPHA_4921/);

  snap = applyManagedEventToSnapshot(snap, {
    seq: 6,
    sessionId: 'sess_dup_1',
    timestamp: 6000,
    type: 'turn.completed',
    message: {
      id: 'asst_dup_1',
      sessionId: 'sess_dup_1',
      role: 'assistant',
      text: 'All phases done.',
      createdAt: 6000,
    },
  });
  assert.equal(snap.heartbeatsBySession.sess_dup_1, undefined);
  assert.equal(snap.sessions[0]?.status, 'idle');

  // Verify live store `sendManagedPrompt(..., 'ask')` -> `POST /api/managed/sessions/:id/ask`
  const askCalls: string[] = [];
  const mockAskFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    askCalls.push(url);
    if (url === '/api/managed/sessions') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_live_ask',
            agentId: 'default-operator',
            title: 'Live Duplex',
            status: 'running',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 100,
            updatedAt: 100,
            messages: [],
          },
        }),
        { status: 200 },
      );
    }
    if (url === '/api/managed/sessions/sess_live_ask/ask') {
      return new Response(
        JSON.stringify({
          ok: true,
          queryId: 'q_live_9',
          question: 'What marker?',
          answer: 'Marker PHASE_ALPHA_4921 is active.',
          durationMs: 145,
        }),
        { status: 200 },
      );
    }
    return new Response('not found', { status: 404 });
  };

  await sendManagedPrompt('What marker?', 'ask', { fetchImpl: mockAskFetch });
  const afterAsk = getManagedAgentSnapshot();
  assert.ok(askCalls.includes('/api/managed/sessions/sess_live_ask/ask'));
  assert.equal(afterAsk.sidecarBySession.sess_live_ask?.length, 1);
  assert.equal(afterAsk.sidecarBySession.sess_live_ask?.[0]?.queryId, 'q_live_9');
  assert.match(afterAsk.sidecarBySession.sess_live_ask?.[0]?.answer ?? '', /PHASE_ALPHA_4921/);

  const directAsk = await askManagedSession('Second sidecar check?', {
    sessionId: 'sess_live_ask',
    fetchImpl: mockAskFetch,
  });
  assert.equal(directAsk?.status, 'completed');

  dismissManagedSidecar('q_live_9', 'sess_live_ask');
  assert.equal(getManagedAgentSnapshot().sidecarBySession.sess_live_ask?.length, 0);

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest(null);
});

test('SpiritOrbDock guards against accidental voice click-through and background-tab ephemeral reply leaks', async () => {
  const {
    ORB_COLLAPSE_VOICE_GUARD_MS,
    shouldObserveRemoteTurnInWindow,
    shouldOrbClickToggleVoice,
  } = await import('../src/managed-agent/spirit-orb-geometry.js');
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer.js');
  const {
    fetchManagedSessionDetail,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent.js');

  assert.ok(ORB_COLLAPSE_VOICE_GUARD_MS >= 300);

  // 1. Stray mouse click (`detail > 0`) without a matching orb `pointerdown` (e.g. `capsule -> orb` collapse click-through) NEVER activates voice
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 1,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: false,
      liveVoiceActive: false,
    }),
    false,
  );
  // 2. Click already handled by `pointerup` NEVER double-toggles
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 0,
      handledByPointer: true,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: false,
      liveVoiceActive: false,
    }),
    false,
  );
  // 3. Keyboard activation inside post-collapse cooldown NEVER activates voice
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 0,
      handledByPointer: false,
      nowMs: 1_200,
      guardUntilMs: 1_500,
      documentHidden: false,
      liveVoiceActive: false,
    }),
    false,
  );
  // 4. Hidden background tab NEVER starts Live Voice
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 0,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 0,
      documentHidden: true,
      liveVoiceActive: false,
    }),
    false,
  );
  // 5. Intentional keyboard activation (`detail === 0`) on focused visible orb button outside cooldown succeeds
  assert.equal(
    shouldOrbClickToggleVoice({
      detail: 0,
      handledByPointer: false,
      nowMs: 5_000,
      guardUntilMs: 1_500,
      documentHidden: false,
      liveVoiceActive: false,
    }),
    true,
  );

  // 6. Remote turns are ONLY observed for ephemeral replies in visible + focused windows (never idle side-pane tabs)
  assert.equal(shouldObserveRemoteTurnInWindow({ visibilityState: 'hidden', hasFocus: false }), false);
  assert.equal(shouldObserveRemoteTurnInWindow({ visibilityState: 'visible', hasFocus: false }), false);
  assert.equal(shouldObserveRemoteTurnInWindow({ visibilityState: 'visible', hasFocus: true }), true);

  // 7. `turn.completed` synthesizes sessionDetail immediately even if detail was not pre-hydrated,
  //    and `fetchManagedSessionDetail` clears stale streaming state when a completed turn syncs via polling fallback.
  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();
  snap = applyManagedEventToSnapshot(snap, {
    seq: 10,
    sessionId: 'sess_unhydrated',
    timestamp: 2000,
    type: 'turn.completed',
    message: {
      id: 'asst_fresh_10',
      sessionId: 'sess_unhydrated',
      role: 'assistant',
      text: '我在的！',
      createdAt: 2000,
    },
  });
  assert.equal(snap.sessionDetails.sess_unhydrated?.messages.length, 1);
  assert.equal(snap.sessionDetails.sess_unhydrated?.messages[0]?.text, '我在的！');

  // Verify polling fallback (`fetchManagedSessionDetail`) clears `streamingBySession` once server returns `status: 'idle'`
  resetManagedAgentStoreForTest();
  const mockDetailFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        ok: true,
        session: {
          id: 'sess_poll_1',
          agentId: 'default-operator',
          title: '你好',
          status: 'idle',
          provider: 'gemini',
          model: 'gemini-4-neon',
          createdAt: 1000,
          updatedAt: 2500,
          messages: [
            { id: 'u1', sessionId: 'sess_poll_1', role: 'user', text: '你好', createdAt: 1000 },
            { id: 'a1', sessionId: 'sess_poll_1', role: 'assistant', text: '我在的！', createdAt: 2500 },
          ],
        },
      }),
      { status: 200 },
    );
  const fetched = await fetchManagedSessionDetail('sess_poll_1', mockDetailFetch);
  assert.equal(fetched?.status, 'idle');
  assert.equal(getManagedAgentSnapshot().sessionDetails.sess_poll_1?.messages.length, 2);
  assert.equal(getManagedAgentSnapshot().streamingBySession.sess_poll_1, undefined);
});

test('renameManagedSession (PATCH) and deleteManagedSession (DELETE) attach viewer auth header and update store snapshot cleanly', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    createManagedSession,
    deleteManagedSession,
    getManagedAgentSnapshot,
    renameManagedSession,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('tok_sidebar_verify');

  const requests: Array<{ method: string; url: string; token: string | null; body: unknown }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const token = new Headers(init?.headers).get('X-Hi0-Viewer-Token');
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, token, body });

    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_edit_1',
            agentId: 'default-operator',
            title: 'Draft title',
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1000,
            messages: [],
          },
        }),
        { status: 201 },
      );
    }

    if (url === '/api/managed/sessions/sess_edit_1' && method === 'PATCH') {
      const patchBody = body as { title: string };
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_edit_1',
            agentId: 'default-operator',
            title: patchBody.title,
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1500,
          },
        }),
        { status: 200 },
      );
    }

    if (url === '/api/managed/sessions/sess_edit_1' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response('not found', { status: 404 });
  };

  try {
    const created = await createManagedSession('Draft title', mockFetch);
    assert.equal(created?.id, 'sess_edit_1');

    const renamed = await renameManagedSession('sess_edit_1', '  Polished Session Title  ', mockFetch);
    assert.equal(renamed?.title, 'Polished Session Title');
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_edit_1')?.title,
      'Polished Session Title',
    );
    assert.equal(
      getManagedAgentSnapshot().sessionDetails.sess_edit_1?.title,
      'Polished Session Title',
    );
    assert.equal(getManagedAgentSnapshot().activeSession?.title, 'Polished Session Title');

    const deleted = await deleteManagedSession('sess_edit_1', mockFetch);
    assert.equal(deleted, true);
    assert.equal(getManagedAgentSnapshot().sessions.length, 0);

    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], {
      method: 'PATCH',
      url: '/api/managed/sessions/sess_edit_1',
      token: 'tok_sidebar_verify',
      body: { title: 'Polished Session Title' },
    });
    assert.equal(requests[2]?.method, 'DELETE');
    assert.equal(requests[2]?.token, 'tok_sidebar_verify');
  } finally {
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('MANAGED_AGENT_ACTIONS.updateSessionBudget and renameSession preserve messages, fallback merges, and 401 token refresh', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    MANAGED_AGENT_ACTIONS,
    createManagedSession,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('tok_budget_verify');

  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  const postedMessages: unknown[] = [];
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  let mode:
    | 'update-budget'
    | 'clear-budget-omit-field'
    | 'fallback-no-session'
    | 'rename-blank-title'
    | 'unauthorized'
    | 'ok-false'
    | 'throw' = 'update-budget';

  const mockWindow = {
    location: { origin: 'http://127.0.0.1:4321', search: '' },
    parent: {
      postMessage(message: unknown) {
        postedMessages.push(message);
      },
    },
  };
  (globalThis as { window?: unknown }).window = mockWindow;

  const stubFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, body });

    if (url === '/api/managed/sessions' && method === 'POST') {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: 'sess_budget_1',
            agentId: 'default-operator',
            title: 'Budget Session',
            status: 'idle',
            provider: 'anthropic',
            model: 'claude-sonnet-5-5',
            createdAt: 1000,
            updatedAt: 1000,
            messages: [
              {
                id: 'msg_keep_1',
                sessionId: 'sess_budget_1',
                role: 'user',
                text: 'Preserve this message',
                createdAt: 1001,
              },
            ],
          },
        }),
        { status: 201 },
      );
    }

    if (url === '/api/managed/sessions/sess_budget_1' && method === 'PATCH') {
      if (mode === 'throw') {
        throw new Error('network down');
      }
      if (mode === 'unauthorized') {
        return new Response(JSON.stringify({ ok: false, error: 'expired' }), { status: 401 });
      }
      if (mode === 'ok-false') {
        return new Response(JSON.stringify({ ok: false, error: 'rejected' }), { status: 200 });
      }
      if (mode === 'update-budget') {
        return new Response(
          JSON.stringify({
            ok: true,
            session: {
              id: 'sess_budget_1',
              agentId: 'default-operator',
              title: 'Budget Session',
              status: 'idle',
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              budget: { maxSteps: 12, maxSpendUsd: 2.5 },
              createdAt: 1000,
              updatedAt: 1200,
            },
          }),
          { status: 200 },
        );
      }
      if (mode === 'clear-budget-omit-field') {
        return new Response(
          JSON.stringify({
            ok: true,
            session: {
              id: 'sess_budget_1',
              agentId: 'default-operator',
              title: 'Budget Session',
              status: 'idle',
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              createdAt: 1000,
              updatedAt: 1300,
            },
          }),
          { status: 200 },
        );
      }
      if (mode === 'fallback-no-session') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (mode === 'rename-blank-title') {
        return new Response(
          JSON.stringify({
            ok: true,
            session: {
              id: 'sess_budget_1',
              agentId: 'default-operator',
              title: '   ',
              status: 'idle',
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              createdAt: 1000,
              updatedAt: 1400,
            },
          }),
          { status: 200 },
        );
      }
    }

    return new Response('not found', { status: 404 });
  };

  globalThis.fetch = stubFetch;

  try {
    const created = await createManagedSession('Budget Session', stubFetch);
    assert.equal(created?.id, 'sess_budget_1');
    assert.equal(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.messages.length, 1);

    // 1. Update budget and preserve sessionDetails.messages
    mode = 'update-budget';
    const updated = await MANAGED_AGENT_ACTIONS.updateSessionBudget('sess_budget_1', {
      maxSteps: 12,
      maxSpendUsd: 2.5,
    });
    assert.deepEqual(updated?.budget, { maxSteps: 12, maxSpendUsd: 2.5 });
    assert.deepEqual(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_budget_1')?.budget,
      { maxSteps: 12, maxSpendUsd: 2.5 },
    );
    assert.deepEqual(getManagedAgentSnapshot().activeSession?.budget, {
      maxSteps: 12,
      maxSpendUsd: 2.5,
    });
    assert.deepEqual(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.budget, {
      maxSteps: 12,
      maxSpendUsd: 2.5,
    });
    assert.equal(
      getManagedAgentSnapshot().sessionDetails.sess_budget_1?.messages[0]?.text,
      'Preserve this message',
    );

    // 2. Clear budget when server omits `budget` key from response session
    mode = 'clear-budget-omit-field';
    const cleared = await MANAGED_AGENT_ACTIONS.updateSessionBudget('sess_budget_1', null);
    assert.equal(cleared?.budget, undefined);
    assert.equal(
      getManagedAgentSnapshot().sessions.find((s) => s.id === 'sess_budget_1')?.budget,
      undefined,
    );
    assert.equal(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.budget, undefined);
    assert.equal(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.messages.length, 1);

    // 3. Fallback merge when server returns `{ ok: true }` without `session`
    mode = 'fallback-no-session';
    const fallbackBudget = await MANAGED_AGENT_ACTIONS.updateSessionBudget('sess_budget_1', {
      maxSteps: 5,
    });
    assert.deepEqual(fallbackBudget?.budget, { maxSteps: 5 });
    assert.deepEqual(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.budget, {
      maxSteps: 5,
    });

    const fallbackRenamed = await MANAGED_AGENT_ACTIONS.renameSession(
      'sess_budget_1',
      '  Fallback   Title  ',
    );
    assert.equal(fallbackRenamed?.title, 'Fallback Title');
    assert.equal(getManagedAgentSnapshot().activeSession?.title, 'Fallback Title');

    // 4. Rename normalizes blank server title back to requested title
    mode = 'rename-blank-title';
    const normalizedRenamed = await MANAGED_AGENT_ACTIONS.renameSession(
      'sess_budget_1',
      'Normalized   Name',
    );
    assert.equal(normalizedRenamed?.title, 'Normalized Name');
    assert.equal(getManagedAgentSnapshot().sessionDetails.sess_budget_1?.messages.length, 1);

    // 5. HTTP 401 triggers requestMcpViewerTokenRefresh and returns null
    mode = 'unauthorized';
    const unauthorizedResult = await MANAGED_AGENT_ACTIONS.updateSessionBudget('sess_budget_1', {
      maxSteps: 99,
    });
    assert.equal(unauthorizedResult, null);
    assert.deepEqual(postedMessages, [{ type: 'hi0-mcp-token-expired' }]);
    assert.deepEqual(getManagedAgentSnapshot().activeSession?.budget, { maxSteps: 5 });

    // 6. ok: false and thrown error return null without mutating snapshot
    mode = 'ok-false';
    assert.equal(
      await MANAGED_AGENT_ACTIONS.updateSessionBudget('sess_budget_1', { maxSteps: 88 }),
      null,
    );
    mode = 'throw';
    assert.equal(await MANAGED_AGENT_ACTIONS.renameSession('sess_budget_1', 'Will Fail'), null);
    assert.equal(getManagedAgentSnapshot().activeSession?.title, 'Normalized Name');

    // 7. Empty id / blank title short-circuit before fetch
    const countBeforeGuard = requests.length;
    assert.equal(await MANAGED_AGENT_ACTIONS.updateSessionBudget('', { maxSteps: 1 }), null);
    assert.equal(await MANAGED_AGENT_ACTIONS.renameSession('sess_budget_1', '   '), null);
    assert.equal(requests.length, countBeforeGuard);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('MANAGED_AGENT_ACTIONS queue CRUD updates queuedTasks, captures lastError on writes, and leaves lastError untouched on delete failures', async () => {
  const {
    MANAGED_AGENT_ACTIONS,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  let behavior:
    | 'ok'
    | 'http-error'
    | 'ok-false'
    | 'missing-task'
    | 'throw' = 'ok';

  const baseTask = {
    id: 'task_q_1',
    sessionId: null,
    scheduleId: null,
    title: 'Daily sync',
    prompt: 'Summarize inbox',
    priority: 'MEDIUM' as const,
    status: 'queued' as const,
    queuedAt: 1000,
    scheduledFor: null,
    startedAt: null,
    completedAt: null,
    error: null,
    createdAt: 1000,
    updatedAt: 1000,
  };

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, body });

    if (behavior === 'throw') {
      throw new Error('queue network failure');
    }
    if (behavior === 'http-error') {
      return new Response(JSON.stringify({ ok: false, error: 'Queue full' }), { status: 429 });
    }
    if (behavior === 'ok-false') {
      return new Response(JSON.stringify({ ok: false }), { status: 200 });
    }
    if (behavior === 'missing-task') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/queue' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, task: baseTask }), { status: 201 });
    }
    if (url === '/api/managed/queue/task_q_1' && method === 'PATCH') {
      const patch = body as { status?: 'paused'; priority?: 'HIGH' };
      return new Response(
        JSON.stringify({
          ok: true,
          task: {
            ...baseTask,
            status: patch.status ?? baseTask.status,
            priority: patch.priority ?? baseTask.priority,
            updatedAt: 2000,
          },
        }),
        { status: 200 },
      );
    }
    if (url === '/api/managed/queue/task_q_1' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    // Error paths set lastError
    behavior = 'http-error';
    assert.equal(await MANAGED_AGENT_ACTIONS.enqueueTask({ prompt: 'Summarize inbox' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'Queue full');

    behavior = 'ok-false';
    assert.equal(await MANAGED_AGENT_ACTIONS.enqueueTask({ prompt: 'Summarize inbox' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'HTTP 200');

    behavior = 'missing-task';
    assert.equal(await MANAGED_AGENT_ACTIONS.enqueueTask({ prompt: 'Summarize inbox' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'HTTP 200');

    behavior = 'throw';
    assert.equal(await MANAGED_AGENT_ACTIONS.enqueueTask({ prompt: 'Summarize inbox' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'queue network failure');

    // Enqueue succeeds and clears lastError
    behavior = 'ok';
    const created = await MANAGED_AGENT_ACTIONS.enqueueTask({
      title: 'Daily sync',
      prompt: 'Summarize inbox',
      priority: 'MEDIUM',
    });
    assert.equal(created?.id, 'task_q_1');
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 1);

    // Update succeeds via upsertQueuedTaskList
    const updated = await MANAGED_AGENT_ACTIONS.updateQueuedTask('task_q_1', {
      status: 'paused',
      priority: 'HIGH',
    });
    assert.equal(updated?.status, 'paused');
    assert.equal(getManagedAgentSnapshot().queuedTasks[0]?.priority, 'HIGH');
    assert.equal(getManagedAgentSnapshot().lastError, null);

    // Set a known lastError, then verify DELETE failures do not modify lastError
    behavior = 'http-error';
    assert.equal(await MANAGED_AGENT_ACTIONS.updateQueuedTask('task_q_1', { status: 'queued' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'Queue full');

    assert.equal(await MANAGED_AGENT_ACTIONS.deleteQueuedTask('task_q_1'), false);
    assert.equal(getManagedAgentSnapshot().lastError, 'Queue full');
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 1);

    behavior = 'throw';
    assert.equal(await MANAGED_AGENT_ACTIONS.deleteQueuedTask('task_q_1'), false);
    assert.equal(getManagedAgentSnapshot().lastError, 'Queue full');

    // DELETE succeeds and removes task without clearing lastError
    behavior = 'ok';
    assert.equal(await MANAGED_AGENT_ACTIONS.deleteQueuedTask('task_q_1'), true);
    assert.equal(getManagedAgentSnapshot().queuedTasks.length, 0);
    assert.equal(getManagedAgentSnapshot().lastError, 'Queue full');

    assert.equal(requests.some((r) => r.method === 'POST' && r.url === '/api/managed/queue'), true);
    assert.equal(
      requests.some((r) => r.method === 'PATCH' && r.url === '/api/managed/queue/task_q_1'),
      true,
    );
    assert.equal(
      requests.some((r) => r.method === 'DELETE' && r.url === '/api/managed/queue/task_q_1'),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetManagedAgentStoreForTest();
  }
});

test('MANAGED_AGENT_ACTIONS schedule CRUD updates schedules, captures lastError on writes, and leaves lastError untouched on delete failures', async () => {
  const {
    MANAGED_AGENT_ACTIONS,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();

  const originalFetch = globalThis.fetch;
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  let behavior: 'ok' | 'http-error' | 'ok-false' | 'missing-schedule' | 'throw' = 'ok';

  const baseSchedule = {
    id: 'sched_1',
    sessionId: null,
    title: 'Morning check',
    prompt: 'Check build status',
    priority: 'MEDIUM' as const,
    scheduleType: 'cron' as const,
    scheduledFor: null,
    cronExpression: '0 9 * * 1-5',
    timezone: 'UTC',
    misfirePolicy: 'coalesce' as const,
    status: 'active' as const,
    nextRunAt: 5000,
    lastRunAt: null,
    lastQueuedTaskId: null,
    lastSessionId: null,
    runCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
  };

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    requests.push({ method, url, body });

    if (behavior === 'throw') {
      throw new Error('schedule network failure');
    }
    if (behavior === 'http-error') {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid cron expression' }), {
        status: 400,
      });
    }
    if (behavior === 'ok-false') {
      return new Response(JSON.stringify({ ok: false }), { status: 200 });
    }
    if (behavior === 'missing-schedule') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url === '/api/managed/schedules' && method === 'POST') {
      return new Response(JSON.stringify({ ok: true, schedule: baseSchedule }), { status: 201 });
    }
    if (url === '/api/managed/schedules/sched_1' && method === 'PATCH') {
      const patch = body as { status?: 'paused'; timezone?: string };
      return new Response(
        JSON.stringify({
          ok: true,
          schedule: {
            ...baseSchedule,
            status: patch.status ?? baseSchedule.status,
            timezone: patch.timezone ?? baseSchedule.timezone,
            updatedAt: 2000,
          },
        }),
        { status: 200 },
      );
    }
    if (url === '/api/managed/schedules/sched_1' && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    // Error paths set lastError
    behavior = 'http-error';
    assert.equal(
      await MANAGED_AGENT_ACTIONS.createSchedule({
        prompt: 'Check build status',
        scheduleType: 'cron',
        cronExpression: 'bad',
      }),
      null,
    );
    assert.equal(getManagedAgentSnapshot().lastError, 'Invalid cron expression');

    behavior = 'ok-false';
    assert.equal(
      await MANAGED_AGENT_ACTIONS.createSchedule({
        prompt: 'Check build status',
        scheduleType: 'cron',
      }),
      null,
    );
    assert.equal(getManagedAgentSnapshot().lastError, 'HTTP 200');

    behavior = 'missing-schedule';
    assert.equal(
      await MANAGED_AGENT_ACTIONS.createSchedule({
        prompt: 'Check build status',
        scheduleType: 'cron',
      }),
      null,
    );
    assert.equal(getManagedAgentSnapshot().lastError, 'HTTP 200');

    behavior = 'throw';
    assert.equal(
      await MANAGED_AGENT_ACTIONS.createSchedule({
        prompt: 'Check build status',
        scheduleType: 'cron',
      }),
      null,
    );
    assert.equal(getManagedAgentSnapshot().lastError, 'schedule network failure');

    // Create succeeds and clears lastError
    behavior = 'ok';
    const created = await MANAGED_AGENT_ACTIONS.createSchedule({
      title: 'Morning check',
      prompt: 'Check build status',
      scheduleType: 'cron',
      cronExpression: '0 9 * * 1-5',
      timezone: 'UTC',
    });
    assert.equal(created?.id, 'sched_1');
    assert.equal(getManagedAgentSnapshot().lastError, null);
    assert.equal(getManagedAgentSnapshot().schedules.length, 1);

    // Update succeeds via upsertScheduleList
    const updated = await MANAGED_AGENT_ACTIONS.updateSchedule('sched_1', {
      status: 'paused',
      timezone: 'America/Los_Angeles',
    });
    assert.equal(updated?.status, 'paused');
    assert.equal(getManagedAgentSnapshot().schedules[0]?.timezone, 'America/Los_Angeles');
    assert.equal(getManagedAgentSnapshot().lastError, null);

    // Set a known lastError, then verify DELETE failures do not modify lastError
    behavior = 'http-error';
    assert.equal(await MANAGED_AGENT_ACTIONS.updateSchedule('sched_1', { status: 'active' }), null);
    assert.equal(getManagedAgentSnapshot().lastError, 'Invalid cron expression');

    assert.equal(await MANAGED_AGENT_ACTIONS.deleteSchedule('sched_1'), false);
    assert.equal(getManagedAgentSnapshot().lastError, 'Invalid cron expression');
    assert.equal(getManagedAgentSnapshot().schedules.length, 1);

    behavior = 'throw';
    assert.equal(await MANAGED_AGENT_ACTIONS.deleteSchedule('sched_1'), false);
    assert.equal(getManagedAgentSnapshot().lastError, 'Invalid cron expression');

    // DELETE succeeds and removes schedule without clearing lastError
    behavior = 'ok';
    assert.equal(await MANAGED_AGENT_ACTIONS.deleteSchedule('sched_1'), true);
    assert.equal(getManagedAgentSnapshot().schedules.length, 0);
    assert.equal(getManagedAgentSnapshot().lastError, 'Invalid cron expression');

    assert.equal(
      requests.some((r) => r.method === 'POST' && r.url === '/api/managed/schedules'),
      true,
    );
    assert.equal(
      requests.some((r) => r.method === 'PATCH' && r.url === '/api/managed/schedules/sched_1'),
      true,
    );
    assert.equal(
      requests.some((r) => r.method === 'DELETE' && r.url === '/api/managed/schedules/sched_1'),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    resetManagedAgentStoreForTest();
  }
});

test('per-session hydration state machine tracks loading, ready, 401/500/network errors, and force-retry recovery', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    ensureManagedSessionHydrated,
    fetchManagedSessionDetail,
    getManagedAgentShellSnapshot,
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('tok_hydration_verify');

  try {
    const sid = 'sess-old-archive-77';
    let releaseDeferred!: () => void;
    const deferred = new Promise<void>((resolvePromise) => {
      releaseDeferred = resolvePromise;
    });

    // 1. Transitions to loading before fetch resolves, then ready on 200
    const loadingPromise = fetchManagedSessionDetail(sid, (async () => {
      await deferred;
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            id: sid,
            agentId: 'default-operator',
            provider: 'anthropic',
            model: 'claude-sonnet-4-6',
            title: 'Q3 Revenue Audit - Archive',
            status: 'idle',
            createdAt: 1_735_000_000_000,
            updatedAt: 1_735_000_060_000,
            messages: [
              {
                id: 'm-user-77',
                role: 'user',
                text: 'Audit Q3 quarterly revenue',
                createdAt: 1_735_000_000_000,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch);

    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid]?.status, 'loading');
    assert.equal(getManagedAgentShellSnapshot().sessionHydrationById[sid]?.status, 'loading');
    releaseDeferred();
    const detail = await loadingPromise;
    assert.equal(detail?.id, sid);
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid]?.status, 'ready');
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid]?.error, null);

    // 2. Records error with user-readable reason on HTTP 401
    const sid401 = 'sess-auth-401';
    const res401 = await fetchManagedSessionDetail(sid401, (async () =>
      new Response(JSON.stringify({ ok: false }), { status: 401 })) as typeof fetch);
    assert.equal(res401, null);
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid401]?.status, 'error');
    assert.ok(
      (getManagedAgentSnapshot().sessionHydrationById[sid401]?.error ?? '').length > 0,
      'Expected non-empty user-readable error on HTTP 401',
    );

    // 3. Records error on HTTP 500 and recovers via ensureManagedSessionHydrated(id, { force: true })
    const sid500 = 'sess-fail-500';
    const res500 = await fetchManagedSessionDetail(sid500, (async () =>
      new Response(JSON.stringify({ ok: false, error: 'SQLite database busy' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch);
    assert.equal(res500, null);
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid500]?.status, 'error');
    assert.equal(
      getManagedAgentSnapshot().sessionHydrationById[sid500]?.error,
      'SQLite database busy',
    );

    const recovered = await ensureManagedSessionHydrated(sid500, {
      force: true,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            session: {
              id: sid500,
              agentId: 'default-operator',
              provider: 'anthropic',
              model: 'claude-sonnet-4-6',
              title: 'Recovered Session',
              status: 'idle',
              createdAt: 1_735_000_000_000,
              updatedAt: 1_735_000_060_000,
              messages: [
                {
                  id: 'm-rec-1',
                  role: 'user',
                  text: 'Retry test prompt',
                  createdAt: 1_735_000_000_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });
    assert.equal(recovered?.id, sid500);
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid500]?.status, 'ready');
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sid500]?.error, null);

    // 4. Records error on network exception
    const sidNet = 'sess-net-err';
    const resNet = await fetchManagedSessionDetail(sidNet, (async () => {
      throw new Error('Failed to fetch');
    }) as typeof fetch);
    assert.equal(resNet, null);
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sidNet]?.status, 'error');
    assert.equal(getManagedAgentSnapshot().sessionHydrationById[sidNet]?.error, 'Failed to fetch');
  } finally {
    resetManagedAgentStoreForTest();
  }
});

