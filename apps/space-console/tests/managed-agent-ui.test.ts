import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const __dirname = dirname(fileURLToPath(import.meta.url));
const consoleRoot = resolve(__dirname, '..');

test('Cold-start SpiritOrbDock unlocks AudioContext synchronously without pre-importing LiveVoiceRuntimeBridge', async () => {
  const { getRegisteredLiveVoiceRuntimeBridge } = await import(
    '../src/managed-agent/live-voice-bridge-registry.js'
  );
  assert.equal(
    getRegisteredLiveVoiceRuntimeBridge(),
    null,
    'Cold-start UI test must run before LiveVoiceRuntimeBridge is imported',
  );

  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock.js');
  const { I18nProvider } = await import('../src/i18n/index.js');
  const { disposePreUnlockedAudioContext, preUnlockAudioContext } = await import(
    '../src/managed-agent/live-audio-preunlock.js'
  );

  // 1. Cold render of SpiritOrbDock must not eagerly import/register LiveVoiceRuntimeBridge
  const noop = () => {};
  const coldHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(SpiritOrbDock, {
        visible: true,
        configured: true,
        session: null,
        streaming: null,
        lastError: null,
        liveVoiceActive: false,
        bootstrapPhase: 'inactive',
        onSendPrompt: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
        onCreateNewSession: noop,
        onOpenFullActivitySession: noop,
        onOpenAgentSettings: noop,
      }),
    ),
  );
  assert.match(coldHtml, /hi0-spirit-orb-btn/);
  assert.equal(
    getRegisteredLiveVoiceRuntimeBridge(),
    null,
    'Cold-start SpiritOrbDock render must leave LiveVoiceRuntimeBridge unloaded',
  );

  // 2. Verify pre-unlock helper has zero React or voice-runtime imports (protects bundle splitting)
  const preUnlockSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/live-audio-preunlock.ts'),
    'utf8',
  );
  assert.equal(
    /^\s*import\b/m.test(preUnlockSrc),
    false,
    'live-audio-preunlock.ts must have zero runtime or React imports',
  );

  // 3. Verify SpiritOrbDock synchronously unlocks/disposes AudioContext and hands off preUnlockedAudioCtxRef to Bridge
  const dockSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.ok(
    dockSrc.includes('preUnlockedAudioCtxRef = useRef<AudioContext | null>(null)'),
    'SpiritOrbDock must own preUnlockedAudioCtxRef in a component ref (not a module singleton)',
  );
  assert.ok(
    dockSrc.includes('preUnlockedAudioCtxRef={preUnlockedAudioCtxRef}'),
    'SpiritOrbDock must pass preUnlockedAudioCtxRef to the lazy LiveVoiceRuntimeBridge',
  );
  for (const fnName of ['livePrepareBootstrapAudio', 'liveStartVoice', 'liveToggleVoice']) {
    const startIdx = dockSrc.indexOf(`const ${fnName} =`);
    const queueIdx = dockSrc.indexOf('pendingVoiceCommandsRef.current.push(', startIdx);
    const unlockIdx = dockSrc.indexOf('preUnlockAudioContext(preUnlockedAudioCtxRef)', startIdx);
    assert.ok(
      startIdx >= 0 && unlockIdx > startIdx && unlockIdx < queueIdx,
      `${fnName} must synchronously pre-unlock AudioContext before queuing commands`,
    );
  }
  assert.ok(
    dockSrc.includes('disposePreUnlockedAudioContext(preUnlockedAudioCtxRef)'),
    'SpiritOrbDock must dispose unclaimed pre-unlocked AudioContext on cancel/stop/unmount',
  );

  // 4. Exercise synchronous unlock & disposal while LiveVoiceRuntimeBridge remains unloaded
  const prevWindow = (globalThis as { window?: unknown }).window;
  try {
    let createdCount = 0;
    let resumeCount = 0;
    let closeCount = 0;
    class ColdMockAudioContext {
      state: AudioContextState = 'suspended';
      constructor() {
        createdCount += 1;
      }
      resume() {
        resumeCount += 1;
        this.state = 'running';
        return Promise.resolve();
      }
      close() {
        closeCount += 1;
        this.state = 'closed';
        return Promise.resolve();
      }
    }
    (globalThis as { window?: unknown }).window = {
      AudioContext: ColdMockAudioContext,
    };

    const ref: { current: AudioContext | null } = { current: null };
    const ctx = preUnlockAudioContext(ref);
    assert.ok(ctx);
    assert.equal(createdCount, 1);
    assert.equal(resumeCount, 1);
    assert.equal(ctx.state, 'running');

    disposePreUnlockedAudioContext(ref);
    assert.equal(ref.current, null);
    assert.equal(closeCount, 1);
    assert.equal(
      getRegisteredLiveVoiceRuntimeBridge(),
      null,
      'LiveVoiceRuntimeBridge must still be unloaded after cold pre-unlock test',
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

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
    answerManagedQuestion,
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

    const answered = await answerManagedQuestion(
      'rq_9',
      { theme: 'Cloud' },
      'answered',
      { fetchImpl: mockFetch },
    );
    assert.equal(answered, true);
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

test('Pure Stage First UI, ModelPickerCombobox, CC Switch Provider Cards, and StageModelPopover render cleanly across zh-Hans/en and strictly obey Cloud & Abyss v2.2 matte CSS rules', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const { ManagedSessionDetailView } = await import('../src/managed-agent/ManagedSessionDetailView');
  const { StageModelPopover } = await import('../src/managed-agent/StageModelPopover');
  const { AgentModelsSettingsSection } = await import('../src/settings/AgentModelsSettingsSection');
  const { ModelPickerCombobox } = await import('../src/settings/ModelPickerCombobox');
  const {
    refreshManagedStatus,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  await setLocale('en', { persist: false, syncStorage: false });

  // 3. StageModelPopover open popover lists multi-provider grouped models, latency badge, Effort selector, and Manage Providers CTA
  const multiProviderConfig = {
    activeProvider: 'anthropic' as const,
    model: 'claude-sonnet-5-5',
    baseUrl: 'https://api.anthropic.com/v1',
    effortMode: 'auto_fast' as const,
    hasApiKey: true,
    oauthConnected: false,
    configuredProviders: {
      anthropic: {
        model: 'claude-sonnet-5-5',
        baseUrl: 'https://api.anthropic.com/v1',
        hasApiKey: true,
        oauthConnected: false,
        lastLatencyMs: 138,
      },
      gemini: {
        model: 'gemini-4-carbon',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        hasApiKey: true,
        oauthConnected: false,
        lastLatencyMs: 620,
      },
      'custom:oneapi-relay': {
        label: 'OneAPI Claude Relay',
        protocol: 'anthropic-messages' as const,
        model: 'claude-opus-5-5',
        baseUrl: 'https://relay.example.com/v1',
        hasApiKey: true,
        oauthConnected: false,
        lastLatencyMs: 1180,
      },
    },
  };

  const popoverOpenHtml = renderToStaticMarkup(
    React.createElement(StageModelPopover, {
      defaultOpen: true,
      configOverride: multiProviderConfig,
      onManageProviders: () => undefined,
    }),
  );
  assert.match(popoverOpenHtml, /data-provider-group="anthropic"/);
  assert.match(popoverOpenHtml, /data-provider-group="gemini"/);
  assert.match(popoverOpenHtml, /data-provider-group="custom:oneapi-relay"/);
  assert.match(popoverOpenHtml, /OneAPI Claude Relay/);
  assert.match(popoverOpenHtml, /claude-sonnet-5-5/);
  assert.match(popoverOpenHtml, /gemini-4-carbon/);
  assert.match(popoverOpenHtml, /138 ms/);
  assert.match(popoverOpenHtml, />Auto</);
  assert.match(popoverOpenHtml, /Manage Providers…/);
  assert.doesNotMatch(
    popoverOpenHtml,
    /hi0-stmp__item-caps|hi0-stmp__cap/,
    'StageModelPopover must not spam identical 1M/Thinking/Vision pills on every model row',
  );

  const settingsScopedPopoverHtml = renderToStaticMarkup(
    React.createElement(StageModelPopover, {
      defaultOpen: true,
      showEffort: false,
      configOverride: multiProviderConfig,
    }),
  );
  assert.doesNotMatch(
    settingsScopedPopoverHtml,
    /hi0-stmp__footer|hi0-stmp__effort-row/,
    'StageModelPopover inside Settings must omit duplicate effort footer',
  );

  // 4. Unified Searchable ModelPickerCombobox renders capability badges + Fetch Models button + live model list
  const comboboxOpenHtml = renderToStaticMarkup(
    React.createElement(ModelPickerCombobox, {
      label: 'Model',
      value: 'claude-sonnet-5-5',
      onChange: () => undefined,
      defaultOpen: true,
      onFetchModels: () => undefined,
      models: [
        {
          id: 'claude-sonnet-5-5',
          contextWindow: 1_000_000,
          reasoning: true,
          vision: true,
          source: 'live',
        },
        {
          id: 'claude-opus-5-5',
          contextWindow: 1_000_000,
          reasoning: true,
          vision: true,
          source: 'catalog',
        },
      ],
    }),
  );
  assert.match(comboboxOpenHtml, /Search or enter any model ID…/);
  assert.match(comboboxOpenHtml, /data-action="fetch-models"/);
  assert.match(comboboxOpenHtml, /Fetch Models/);
  assert.match(comboboxOpenHtml, /1M/);
  assert.match(comboboxOpenHtml, /Thinking/);
  assert.match(comboboxOpenHtml, /Vision/);

  // 5. SpiritOrbDock defaults to bottom edge-rail (ratio 0.5) shadow-spirit WebGL Orb and eliminates the duplicate always-on live-pill bar while running
  const restingOrbHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(restingOrbHtml, /data-stage="orb"/);
  assert.match(restingOrbHtml, /data-configured="true"/);
  assert.match(restingOrbHtml, /data-edge="bottom"/);
  assert.match(restingOrbHtml, /data-panel-side="right"/);
  assert.match(restingOrbHtml, /class="zero-orb"/);
  assert.match(restingOrbHtml, /data-silhouette="sphere"/);
  assert.match(restingOrbHtml, /hi0-spirit-orb-kbd-trigger/);

  const dormantDockHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: false,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(dormantDockHtml, /data-configured="false"/);
  assert.match(dormantDockHtml, /data-dormant="true"/);
  assert.match(dormantDockHtml, /data-visual="dormant"/);
  assert.match(dormantDockHtml, /Built-in Agent inactive, click to configure model/);
  assert.doesNotMatch(
    dormantDockHtml,
    /hi0-spirit-orb-kbd-trigger/,
    'Deactivated Spirit Orb must not render floating ⌘K keyboard trigger button',
  );

  const runningOrbHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      session: {
        id: 'sess_live',
        agentId: 'default-operator',
        title: 'Deploy preview service',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 2900,
        updatedAt: 3000,
      },
      streaming: {
        sessionId: 'sess_live',
        text: '',
        thought: 'Checking active Wayland surfaces',
        tools: [
          {
            callId: 't1',
            toolName: 'hi0_execute',
            status: 'running',
            startedAt: 2910,
          },
        ],
        startedAt: 2900,
      },
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.doesNotMatch(
    runningOrbHtml,
    /hi0-spirit-dock__live-pill/,
    'Resting Spirit Orb must NOT hang a duplicate always-on live-pill Stop bar while running',
  );
  assert.match(runningOrbHtml, /data-visual="acting"/);

  // 7. AgentModelsSettingsSection (unconfigured) renders a single minimal M3 status row with inline setup toggle (zero kick-out to full-screen Onboarding),
  // while Hi0Onboarding renders the Account-first Login Hero ("Bring your own agent, bring your own key") & clean 3-step wizard
  const settingsUnconfHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  for (const label of [
    'Hi0 Account &amp; Built-in Agent',
    'Inactive',
    'Set Up',
  ]) {
    assert.ok(settingsUnconfHtml.includes(label), `AgentModelsSettingsSection missing "${label}"`);
  }
  assert.match(settingsUnconfHtml, /data-action="toggle-add-provider"/);
  assert.doesNotMatch(
    settingsUnconfHtml,
    /open-onboarding-login|open-onboarding-byok|Save &amp; Use/,
    'Collapsed unconfigured AgentModelsSettingsSection must stay clean and never kick out to full-screen Onboarding',
  );

  const { Hi0Onboarding } = await import('../src/onboarding/Hi0Onboarding');
  const obLoginHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'login',
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  for (const label of [
    'Gemini API Key',
    'Back to Desktop',
  ]) {
    assert.ok(obLoginHtml.includes(label), `Hi0Onboarding login step missing "${label}"`);
  }
  assert.match(obLoginHtml, /data-action="verify-gemini-key"/);
  assert.match(obLoginHtml, /data-action="open-gemini-guide"/);
  assert.match(obLoginHtml, /data-action="open-byo-flow"/);
  assert.match(obLoginHtml, /data-action="open-external-mcp-flow"/);
  assert.match(obLoginHtml, /data-action="close-onboarding"/);
  assert.doesNotMatch(
    obLoginHtml,
    /Continue with Google|Continue with GitHub/,
    'Hi0Onboarding login step in reconfigureMode must render the working Gemini key gate instead of placeholder OAuth buttons',
  );

  const obChooseHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'choose',
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  assert.match(obChooseHtml, /Connect External Agent/);
  assert.match(obChooseHtml, /Use Own Key or Subscription/);

  const obBrainHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'byok-brain',
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  for (const label of [
    'Gemini',
    'Anthropic',
    'OpenAI',
    'ChatGPT',
    'More…',
    'Verify &amp; Continue',
  ]) {
    assert.ok(obBrainHtml.includes(label), `Hi0Onboarding brain step missing "${label}"`);
  }
  assert.doesNotMatch(obBrainHtml, /Recommended Model|Model ID|Search or type any model/);

  const obModelSysHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'byok-models',
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  for (const label of [
    'Decision &amp; Routing',
    'Execution &amp; Canvas',
    'Live Duplex Voice',
    'Finish &amp; Enter Desktop',
  ]) {
    assert.ok(
      obModelSysHtml.includes(label),
      `Hi0Onboarding model-system step missing "${label}"`,
    );
  }

  const obVoiceHtml = renderToStaticMarkup(
    React.createElement(Hi0Onboarding, {
      open: true,
      workspaceDir: '/tmp/hi0-space',
      spaceInitialized: true,
      reconfigureMode: true,
      initialStep: 'byok-voice',
      onSpaceInitialized: () => undefined,
      onComplete: () => undefined,
      onClose: () => undefined,
    }),
  );
  assert.match(obVoiceHtml, /Live Duplex Voice/);
  assert.match(obVoiceHtml, /Skip, text only/);

  // 8. AgentModelsSettingsSection (multi-provider BYOK configured) renders unified Default Model + Reasoning + single-row Provider cards (zero duplicate Gemini Voice block or Onboarding kick-out)
  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        config: multiProviderConfig,
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200 },
    ),
  );
  const settingsCardsHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  assert.match(settingsCardsHtml, /Default Model/);
  assert.match(settingsCardsHtml, /Live Voice/);
  assert.match(settingsCardsHtml, /Active/);
  assert.doesNotMatch(
    settingsCardsHtml,
    /data-action="toggle-add-provider"/,
    'v0.4.0 hides + Add provider once Google Gemini is configured so built-in Personal Agent stays unified',
  );
  assert.match(settingsCardsHtml, /data-action="stage-model-trigger"/);
  assert.match(settingsCardsHtml, />Auto</);
  assert.match(settingsCardsHtml, />Standard</);
  assert.match(settingsCardsHtml, />Deep</);
  assert.doesNotMatch(
    settingsCardsHtml,
    /open-onboarding-byok|open-onboarding-voice|remove-gemini-voice-key/,
    'Settings must manage provider keys inline and never duplicate Gemini into separate Voice and Provider cards',
  );
  assert.match(settingsCardsHtml, /data-action="use-provider"/);
  assert.match(settingsCardsHtml, /data-action="edit-provider"/);
  assert.match(settingsCardsHtml, /data-action="test-provider"/);
  assert.match(settingsCardsHtml, /data-action="remove-provider"/);
  assert.match(settingsCardsHtml, /138 ms/);
  assert.match(settingsCardsHtml, /620 ms/);
  assert.match(settingsCardsHtml, /1180 ms/);
  assert.match(settingsCardsHtml, /anthropic-messages/);
  assert.match(settingsCardsHtml, /api\.anthropic\.com/);
  assert.match(settingsCardsHtml, /relay\.example\.com/);

  resetManagedAgentStoreForTest();

  // 9. ManagedSessionDetailView renders historical conversation + tool trajectory + resume composer in zh-Hans too
  await setLocale('zh-Hans', { persist: false, syncStorage: false });
  const detailZhHtml = renderToStaticMarkup(
    React.createElement(ManagedSessionDetailView, {
      configured: true,
      session: {
        id: 'sess_hist',
        agentId: 'default-operator',
        title: '分析构建耗时',
        status: 'idle',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 2500,
        messages: [
          {
            id: 'u1',
            sessionId: 'sess_hist',
            role: 'user',
            text: '检查工作区所有包脚本',
            mode: 'prompt',
            createdAt: 1010,
          },
          {
            id: 'a1',
            sessionId: 'sess_hist',
            role: 'assistant',
            text: '已完成扫描，共 5 个工作区包。',
            thought: '先读取根目录 package.json',
            toolTraces: [
              {
                callId: 'tc_1',
                toolName: 'read_file',
                status: 'completed',
                startedAt: 1020,
                endedAt: 1062,
                outputPreview: 'package.json',
              },
            ],
            createdAt: 2400,
          },
        ],
      },
      streaming: null,
      onCreateSession: () => undefined,
      onDeleteSession: () => undefined,
      onSendPrompt: () => undefined,
      onSteer: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
    }),
  );
  assert.match(detailZhHtml, /分析构建耗时/);
  assert.match(detailZhHtml, /42 ms/);
  assert.match(detailZhHtml, /已完成扫描，共 5 个工作区包。/);
  assert.match(detailZhHtml, /新建会话/);

  await setLocale('en', { persist: false, syncStorage: false });

  // 10. Strict Cloud & Abyss v2.2 Matte CSS check: zero backdrop-filter blur and zero hardcoded hex colors in managed-agent & settings CSS files
  for (const relCss of [
    'src/settings/agent-models.css',
    'src/managed-agent/managed-stage.css',
    'src/managed-agent/intelligent-ui.css',
    'src/managed-agent/live-voice-overlays.css',
    'src/managed-agent/managed-session-view.css',
  ]) {
    const css = readFileSync(resolve(consoleRoot, relCss), 'utf8');
    assert.doesNotMatch(css, /backdrop-filter\s*:\s*[^;]*blur\(/i, `${relCss} must be 100% matte`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${relCss} must use CSS tokens without hardcoded hex colors`);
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

test('ProviderBrandIcon renders authentic SVG brand marks for every builtin provider and custom relay without 2-letter text monograms', async () => {
  const { ProviderBrandIcon } = await import('../src/managed-agent/ProviderBrandIcon');
  const { DEFAULT_MANAGED_PROVIDER_PRESETS } = await import('../src/managed-agent/types');

  for (const preset of DEFAULT_MANAGED_PROVIDER_PRESETS) {
    const html = renderToStaticMarkup(
      React.createElement(ProviderBrandIcon, { providerId: preset.id, size: 16 }),
    );
    assert.match(html, /^<svg\b/, `expected <svg> brand mark for provider=${preset.id}`);
  }

  const relayHtml = renderToStaticMarkup(
    React.createElement(ProviderBrandIcon, {
      providerId: 'custom:packycode',
      protocol: 'anthropic-messages',
      size: 16,
    }),
  );
  assert.match(relayHtml, /^<svg\b/);

  // Regression guard: auto-fetch useEffects in OnboardingByokBrainForm must never depend on
  // handleFetchModels or fetchingModels state (which previously caused a 650ms infinite fetch loop).
  const brainFormSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/OnboardingByokBrainForm.tsx'),
    'utf8',
  );
  assert.match(brainFormSrc, /autoFetchedDraftSigRef/);
  assert.doesNotMatch(
    brainFormSrc,
    /useEffect\([\s\S]*?,\s*\[[^\]]*\bhandleFetchModels\b[^\]]*\]\)/,
  );
});

test('ManagedMarkdown renders full nested GFM without raw ** or 3-line clamp and App retires desktop Dock', async () => {
  const { ManagedMarkdown } = await import('../src/managed-agent/ManagedMarkdown');

  const mdText = [
    '今天 Hacker News 首页讨论集中在 **AI 模型与安全、开源/安全大事件**：',
    '',
    '### 1. AI 与大模型',
    '* **Anthropic 焦点**：',
    '  * **Expanding our safeguards**（`anthropic.com`，264 评论）',
    '  * [Rattle Language](https://news.ycombinator.com)',
  ].join('\n');

  const html = renderToStaticMarkup(React.createElement(ManagedMarkdown, { text: mdText }));

  assert.doesNotMatch(html, /\*\*AI 模型与安全/);
  assert.match(html, /<strong>AI 模型与安全、开源\/安全大事件<\/strong>/);
  assert.match(html, /<h3>1\. AI 与大模型<\/h3>/);
  assert.match(html, /<ul><li><span><strong>Anthropic 焦点<\/strong>：<\/span><ul><li>/);
  assert.match(html, /<code class="hi0-mmd__inline-code">anthropic\.com<\/code>/);

  const stageCss = readFileSync(resolve(consoleRoot, 'src/managed-agent/managed-stage.css'), 'utf8');
  assert.doesNotMatch(stageCss, /-webkit-line-clamp:\s*3/);

  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(appSrc, /\{embedMode && !setupModalOpen \?[\s\S]{0,400}className="hi0-dock"/);
});

test('Day-0 clean desktop: DesktopWidgetLayer renders zero nodes when empty and grows Linux-ricing widgets when populated', async () => {
  const { DesktopWidgetLayer } = await import('../src/managed-agent/DesktopWidgetLayer');

  // 1. Day-0 clean desktop renders empty string (0 DOM nodes)
  const emptyLayerHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [],
      waylandReady: true,
      openWindowCount: 0,
      outputsCount: 0,
      onRemoveWidget: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.equal(emptyLayerHtml, '');

  // 2. Populated wallpaper widgets render system telemetry, quick apps, and live feed cards in slots
  const grownLayerHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [
        {
          id: 'sys-umbriel',
          kind: 'system-stats',
          slot: 'top-left',
          tone: 'dark',
          title: 'Hi0 Arch · Wayland',
          updatedAt: 1000,
        },
        {
          id: 'quick-dock',
          kind: 'quick-apps',
          slot: 'bottom-left',
          tone: 'dark',
          apps: ['chromium', 'foot', 'outputs'],
          updatedAt: 1001,
        },
        {
          id: 'hn-radar',
          kind: 'feed-card',
          slot: 'top-right',
          tone: 'auto',
          title: 'Hacker News Top',
          badge: 'LIVE',
          items: [{ label: 'Expanding our safeguards', meta: '309 pts' }],
          updatedAt: 1002,
        },
      ],
      waylandReady: true,
      openWindowCount: 1,
      outputsCount: 2,
      onRemoveWidget: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.match(grownLayerHtml, /Hi0 Arch · Wayland/);
  assert.match(grownLayerHtml, /data-tone="dark"/);
  assert.match(grownLayerHtml, /Hacker News Top/);
  assert.match(grownLayerHtml, /Expanding our safeguards/);
});

test('v0.4 Spirit Orb E-v13 8-state machine, 1:1 sphere + nebula silhouettes, 3D floating capsule eyes, Edge-Rail exclusion zones, Duplex Ask/Steer sidecar UI, and physical-click Needs-You Dynamic Island tray', async () => {
  const {
    DEFAULT_ORB_STYLE,
    normalizeClientOrbStyle,
    resolveThemeAwareOrbStyle,
  } = await import('../src/managed-agent/orb-style');
  const { ZeroSpiritOrb, resolveZeroOrbState } = await import(
    '../src/managed-agent/ZeroSpiritOrb'
  );
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    ORB_RADIUS_PX,
    ORB_TOP_ISLAND_EXCLUSION_HALF_PX,
    resolveSafeRailPoint,
    snapPointToSafeEdgeRail,
  } = await import('../src/managed-agent/spirit-orb-geometry');
  const {
    countNeedsYouDecisions,
    isTrustedPhysicalEvent,
  } = await import('../src/agent-island');
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray');

  // 1. Default silhouette is 1:1 'sphere' (E-v13), legacy 'spirit' normalizes to 'sphere', and 'nebula' (Archetype 4) is supported
  assert.equal(DEFAULT_ORB_STYLE.silhouette, 'sphere');
  assert.equal(DEFAULT_ORB_STYLE.eyeStyle, 'capsule');
  assert.equal(normalizeClientOrbStyle({ silhouette: 'spirit' }).silhouette, 'sphere');
  assert.equal(normalizeClientOrbStyle({ preset: 'nebula' }).silhouette, 'nebula');
  assert.equal(resolveThemeAwareOrbStyle({ preset: 'auto' }, 'light').bodyColor, '#ffffff');
  assert.equal(resolveThemeAwareOrbStyle({ preset: 'auto' }, 'dark').bodyColor, '#07080d');

  // 2. All 8 data-driven states (including Live Voice listening & transient step error wince) resolve deterministically
  assert.equal(resolveZeroOrbState({}), 'idle');
  assert.equal(resolveZeroOrbState({ configured: false }), 'dormant');
  assert.equal(resolveZeroOrbState({ configured: false, isComposing: true }), 'dormant');
  assert.equal(resolveZeroOrbState({ isComposing: true }), 'composing');
  assert.equal(resolveZeroOrbState({ liveVoiceActive: true }), 'composing');
  assert.equal(resolveZeroOrbState({ isRunning: true }), 'thinking');
  assert.equal(
    resolveZeroOrbState({ isRunning: true, transientError: true }),
    'error',
  );
  assert.equal(
    resolveZeroOrbState({ isRunning: true, activeToolName: 'hi0_screenshot' }),
    'scanning',
  );
  assert.equal(
    resolveZeroOrbState({
      isRunning: true,
      activeToolName: 'get_live_stage_snapshot',
    }),
    'scanning',
  );
  assert.equal(
    resolveZeroOrbState({
      isRunning: true,
      activeToolName: 'hi0_execute',
      activeToolInputPreview: 'await hi0.ui.observe()',
    }),
    'scanning',
  );
  assert.equal(
    resolveZeroOrbState({
      isRunning: true,
      activeToolName: 'hi0_execute',
      activeToolInputPreview: 'await hi0.shell("pnpm test")',
    }),
    'acting',
  );
  assert.equal(resolveZeroOrbState({ sessionStatus: 'waiting_question' }), 'needs_you');
  assert.equal(resolveZeroOrbState({ sessionStatus: 'error' }), 'error');

  for (const st of [
    'dormant',
    'idle',
    'sleep',
    'composing',
    'thinking',
    'scanning',
    'acting',
    'needs_you',
    'error',
  ] as const) {
    const orbHtml = renderToStaticMarkup(
      React.createElement(ZeroSpiritOrb, {
        state: st,
        hovered: st === 'idle' || st === 'acting',
        interactive: false,
      }),
    );
    assert.match(orbHtml, new RegExp(`data-visual="${st}"`));
    assert.match(orbHtml, /feGaussianBlur stdDeviation="1\.35"/, '3D floating eye blur cushion');
    assert.doesNotMatch(
      orbHtml,
      /zero-orb__spinner|zero-orb__wake-glyph/,
      'E-v13 Spirit Orb never renders wireframe arc spinners or mouth chevrons',
    );
  }

  // 3. Edge-Rail magnetic snapping strictly respects Dynamic Island & top-right — □ × window control exclusion zones
  const vp = { width: 1440, height: 900 };
  const dropOnTopIsland = snapPointToSafeEdgeRail(718, 22, vp);
  const resolvedTopIsland = resolveSafeRailPoint(dropOnTopIsland, vp);
  assert.ok(
    Math.abs(resolvedTopIsland.x - vp.width / 2) >= ORB_TOP_ISLAND_EXCLUSION_HALF_PX,
    `Top rail must shift clear of Dynamic Island: got x=${resolvedTopIsland.x}`,
  );
  assert.ok(
    resolvedTopIsland.y - ORB_RADIUS_PX >= 56,
    `Top rail must keep >= 56px vertical clearance: got top=${resolvedTopIsland.y - ORB_RADIUS_PX}`,
  );

  const dropOnTopRightControls = snapPointToSafeEdgeRail(1428, 12, vp);
  const resolvedTopRight = resolveSafeRailPoint(dropOnTopRightControls, vp);
  assert.ok(
    resolvedTopRight.y - ORB_RADIUS_PX >= 56,
    `Top-right corner drop must stay >= 56px below window — □ × controls: got top=${resolvedTopRight.y - ORB_RADIUS_PX}`,
  );

  // 4. Duplex Ask vs Steer toggle & inline sidecarStream render in side-docked panel
  const duplexPanelHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      initialStage: 'panel',
      session: {
        id: 'sess_dup',
        agentId: 'default-operator',
        title: 'Multi-step build',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 1100,
        messages: [],
      },
      streaming: {
        sessionId: 'sess_dup',
        text: '',
        thought: 'Running step 2',
        tools: [{ callId: 'c1', toolName: 'hi0_execute', status: 'running', startedAt: 1010 }],
        startedAt: 1000,
      },
      sidecarStream: {
        queryId: 'sq_1',
        sessionId: 'sess_dup',
        question: 'What step is currently running?',
        answer: 'Currently executing **PHASE_ALPHA_4921** with zero interruption.',
        status: 'completed',
      },
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.doesNotMatch(duplexPanelHtml, /data-mode-option="ask"/);
  assert.doesNotMatch(duplexPanelHtml, /data-mode-option="steer"/);
  assert.match(duplexPanelHtml, /hi0-spirit-text-receipt/);
  assert.match(duplexPanelHtml, /PHASE_ALPHA_4921/);
  assert.match(duplexPanelHtml, /data-action="switch-to-voice"/);

  // 5. Top Dynamic Island single-source Managed Agent running capsule + NeedsYouTray physical-click gate
  assert.equal(isTrustedPhysicalEvent({ isTrusted: false }), false);
  assert.equal(isTrustedPhysicalEvent({ nativeEvent: { isTrusted: false }, isTrusted: true }), false);
  assert.equal(isTrustedPhysicalEvent({ nativeEvent: { isTrusted: true } }), true);
  assert.equal(
    countNeedsYouDecisions({
      pendingQuestion: {
        requestId: 'rq_1',
        sessionId: 's1',
        createdAt: 100,
        questions: [{ id: 'q1', question: 'Pick target?' }],
      },
      awaitingHuman: true,
      blockedEgressDomain: 'api.example.com',
      pendingApprovals: [{ id: 'ap_1', connector: 'github', tool: 'github_merge_pr' }],
    }),
    4,
  );

  const needsYouTrayHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      pendingQuestion: {
        requestId: 'rq_77',
        sessionId: 's_77',
        createdAt: 100,
        questions: [
          {
            id: 'format',
            header: 'Output',
            question: 'Which report format do you prefer?',
            options: [
              { id: 'pdf', label: 'PDF' },
              { id: 'html', label: 'HTML' },
            ],
          },
        ],
      },
      pendingApprovals: [
        {
          id: 'appr_1',
          connector: 'github',
          toolName: 'github_merge_pr',
          summary: 'Merge PR #42 into main',
          argHash: '9f86d081884c7d65',
        },
      ],
      onAnswerQuestion: () => undefined,
      onDecideApproval: () => undefined,
    }),
  );
  assert.match(needsYouTrayHtml, /Needs You/);
  assert.match(needsYouTrayHtml, /Which report format do you prefer\?/);
  assert.match(needsYouTrayHtml, /Merge a pull request on GitHub/);
  assert.match(needsYouTrayHtml, /Merge PR #42 into main/);
  assert.match(needsYouTrayHtml, /Technical details/);
  assert.doesNotMatch(needsYouTrayHtml, /github_merge_pr/);
  assert.doesNotMatch(needsYouTrayHtml, /#9f86d081/);
  assert.match(needsYouTrayHtml, /data-action="approve-connector"/);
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

test('Shell convergence: retires legacy AgentActivityDrawer, surfaces NeedsYouTray interventions cleanly, and Spirit Orb preserves E-v13 matte sphere + capsule eyes + 6-anchor magnetic snapping + top-right inward avoidance', async () => {
  const { NeedsYouTray } = await import('../src/agent-island/NeedsYouTray');
  const { ZeroSpiritOrb, resolveZeroOrbState } = await import(
    '../src/managed-agent/ZeroSpiritOrb'
  );
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const {
    ORB_TOP_ISLAND_EXCLUSION_HALF_PX,
    SPIRIT_ORB_MAGNETIC_ANCHORS,
    anchorToRailPosition,
    resolveMagneticAnchorPoints,
    resolveSafeRailPoint,
    snapPointToMagneticAnchor,
  } = await import('../src/managed-agent/spirit-orb-geometry');

  // 1. NeedsYouTray surfaces explicit human takeover interventions cleanly
  const interventionHtml = renderToStaticMarkup(
    React.createElement(NeedsYouTray, {
      awaitingHuman: true,
      takeoverReason: 'Complete CAPTCHA to continue',
      onHandback: () => undefined,
    }),
  );
  assert.match(interventionHtml, /Complete CAPTCHA to continue/);

  // 2. Spirit Orb E-v13 restrained 9-state machine (speaking uses floating 3D capsule eyes; zero ^ ^ celebrate crescent eyes and zero top specular glare)
  assert.equal(
    resolveZeroOrbState({ isRunning: false, isSpeaking: true, liveVoiceActive: true }),
    'speaking',
  );
  const speakingHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, { state: 'speaking', interactive: false }),
  );
  assert.match(speakingHtml, /data-visual="speaking"/);
  assert.match(
    speakingHtml,
    /class="zero-orb__eyes"[^>]*style="display:inline"/,
    'speaking state must keep dignified E-v13 floating 3D vertical capsule eyes',
  );
  assert.match(
    speakingHtml,
    /class="zero-orb__eyes-path"[^>]*style="display:none"/,
    'speaking state must not switch to path crescent eyes',
  );

  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'),
    'utf8',
  );
  assert.doesNotMatch(
    orbSrc,
    /\bhappyCrescentPath\b|\bcelebrate\b|\bspecCrown\b|\bsilkSheen\b/,
    'E-v13 Spirit Orb must keep zero ^ ^ happy crescent eyes and zero top specular glare',
  );

  // 3. 6-Anchor Magnetic Snapping (4 corners + top/bottom center) & Top-Right Inward Avoidance
  const vp = { width: 1440, height: 900 };
  const anchors = resolveMagneticAnchorPoints(vp, { topIslandVisible: false });
  assert.deepEqual(
    anchors.map((a) => a.anchor),
    [...SPIRIT_ORB_MAGNETIC_ANCHORS],
  );

  assert.equal(snapPointToMagneticAnchor(60, 80, vp).anchor, 'top-left');
  assert.equal(snapPointToMagneticAnchor(725, 70, vp).anchor, 'top-center');
  assert.equal(snapPointToMagneticAnchor(1390, 95, vp).anchor, 'top-right');
  assert.equal(snapPointToMagneticAnchor(80, 840, vp).anchor, 'bottom-left');
  assert.equal(snapPointToMagneticAnchor(710, 860, vp).anchor, 'bottom-center');
  assert.equal(snapPointToMagneticAnchor(1400, 850, vp).anchor, 'bottom-right');

  // Top-center sits at true x = vw/2 when top banner is hidden, and shifts clear when top banner is visible
  const topCenterClean = resolveSafeRailPoint(anchorToRailPosition('top-center'), vp, {
    topIslandVisible: false,
  });
  assert.equal(topCenterClean.x, vp.width / 2);
  const topCenterAvoid = resolveSafeRailPoint(anchorToRailPosition('top-center'), vp, {
    topIslandVisible: true,
  });
  assert.ok(Math.abs(topCenterAvoid.x - vp.width / 2) >= ORB_TOP_ISLAND_EXCLUSION_HALF_PX);

  // Top-right corner anchor points all tooltips/captions/panel INWARD (leftward & downward)
  const topRightPt = resolveSafeRailPoint(anchorToRailPosition('top-right'), vp, {
    topIslandVisible: false,
  });
  assert.equal(topRightPt.anchor, 'top-right');
  assert.equal(topRightPt.verticalZone, 'top');
  assert.equal(topRightPt.horizontalAlign, 'right');
  assert.equal(topRightPt.panelSide, 'right');
  assert.equal(topRightPt.tooltipPlacement, 'left');

  // Verify Capsule running state exposes inline Stop control directly on the Spirit Orb
  const runningCapsuleHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      initialStage: 'capsule',
      session: {
        id: 'sess_run_orb',
        agentId: 'default-operator',
        title: 'Research sources',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 100,
        updatedAt: 200,
        messages: [],
      },
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(runningCapsuleHtml, /hi0-spirit-capsule__stop-btn/);

  // Verify unified single-layer typing capsule: '+' attach button + auto-growing input + M3 circular send button (zero inner pill box, mic button, or orb avatar)
  const idleCapsuleHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      initialStage: 'capsule',
      session: {
        id: 'sess_min_cap',
        agentId: 'default-operator',
        title: 'Quick check',
        status: 'idle',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 100,
        updatedAt: 200,
        messages: [
          { id: 'm1', sessionId: 'sess_min_cap', role: 'user', text: 'Old question', createdAt: 110 },
          { id: 'm2', sessionId: 'sess_min_cap', role: 'assistant', text: 'Old answer', createdAt: 120 },
        ],
      },
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(idleCapsuleHtml, /hi0-spirit-capsule__add-btn/);
  assert.match(idleCapsuleHtml, /hi0-spirit-capsule__input/);
  assert.match(idleCapsuleHtml, /hi0-spirit-capsule__send-btn/);
  assert.doesNotMatch(idleCapsuleHtml, /hi0-spirit-voice-btn/);
  assert.doesNotMatch(idleCapsuleHtml, /hi0-spirit-panel/);
  assert.doesNotMatch(idleCapsuleHtml, /hi0-spirit-capsule__orb/);
  assert.doesNotMatch(idleCapsuleHtml, /Old question/);

  // Verify active text streaming renders as an ephemeral single-turn reply above the capsule (never auto-popping a heavy chatbox)
  const streamingReplyHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      initialStage: 'capsule',
      session: {
        id: 'sess_ephem',
        agentId: 'default-operator',
        title: 'Quick check',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 100,
        updatedAt: 200,
        messages: [],
      },
      streaming: {
        sessionId: 'sess_ephem',
        text: 'Earth is an oblate spheroid.',
        thought: '',
        tools: [],
        startedAt: 150,
      },
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(streamingReplyHtml, /hi0-spirit-text-receipt/);
  assert.match(streamingReplyHtml, /Earth is an oblate spheroid\./);
  assert.doesNotMatch(streamingReplyHtml, /hi0-spirit-ephemeral-reply/);
  assert.doesNotMatch(streamingReplyHtml, /hi0-spirit-shell--panel/);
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

test('Live Voice activation chime synthesizer and full-viewport ambient wake overlay render and schedule cleanly', async () => {
  const { LIVE_VOICE_CHIME_PRESETS, playLiveVoiceChime } = await import(
    '../src/managed-agent/live-voice-chime.js'
  );
  const { LiveVoiceAmbientOverlay } = await import(
    '../src/managed-agent/LiveVoiceAmbientOverlay.js'
  );
  await import('../src/managed-agent/LiveVoiceRuntimeBridge.js');
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock.js');

  // 1. Acoustic envelope invariants: ultra-brief tactile micro-tap on start (<= 65ms, <= 0.036 gain
  // so macOS CoreAudio VoiceProcessingIO AEC never suppresses opening speech), gentle resolving stop cadence
  assert.equal(LIVE_VOICE_CHIME_PRESETS.start.length, 2);
  assert.ok(
    LIVE_VOICE_CHIME_PRESETS.start[1]!.frequencyHz > LIVE_VOICE_CHIME_PRESETS.start[0]!.frequencyHz,
    'start chime must ascend in pitch',
  );
  assert.ok(
    LIVE_VOICE_CHIME_PRESETS.stop[1]!.frequencyHz < LIVE_VOICE_CHIME_PRESETS.stop[0]!.frequencyHz,
    'stop chime must descend in pitch',
  );
  for (const step of LIVE_VOICE_CHIME_PRESETS.start) {
    assert.ok(step.peakGain > 0 && step.peakGain <= 0.04, 'whisper-light start tap avoids CoreAudio AEC suppression');
    assert.ok(step.delaySec + step.durationSec <= 0.07, 'ultra-brief start tap finishes before opening speech');
  }
  for (const step of LIVE_VOICE_CHIME_PRESETS.stop) {
    assert.ok(step.peakGain > 0 && step.peakGain <= 0.12, 'gentle gain prevents audio harshness');
    assert.ok(step.delaySec + step.durationSec <= 0.27, 'short stop chime finishes cleanly');
  }

  // 2. Mock AudioContext scheduling test (twin detuned sines + soft shimmer per step, graceful null/closed fallback)
  assert.equal(playLiveVoiceChime('start', { audioCtx: null }), false);

  const startedFreqs: number[] = [];
  const createParam = () => ({
    value: 0,
    setValueAtTime(v: number) {
      this.value = v;
    },
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  });
  const mockCtx = {
    currentTime: 1.0,
    state: 'running' as AudioContextState,
    destination: {},
    createOscillator() {
      const freq = createParam();
      return {
        type: 'sine' as OscillatorType,
        frequency: freq,
        detune: createParam(),
        connect() {},
        start() {
          startedFreqs.push(freq.value);
        },
        stop() {},
        disconnect() {},
        onended: null,
      };
    },
    createGain() {
      return { gain: createParam(), connect() {}, disconnect() {} };
    },
    createBiquadFilter() {
      return {
        type: 'lowpass' as BiquadFilterType,
        frequency: createParam(),
        Q: createParam(),
        connect() {},
        disconnect() {},
      };
    },
  };
  assert.equal(playLiveVoiceChime('start', { audioCtx: mockCtx }), true);
  assert.equal(startedFreqs.length, 6, '2 crisp micro-tap steps x (2 detuned sines + 1 soft shimmer)');
  assert.ok(startedFreqs[0]! < startedFreqs[3]!, 'ascending tactile micro-tap');

  // 3. Full-viewport WebGL LiveVoiceAmbientOverlay renders zero DOM when inactive, and mounts WebGL canvas when active
  const inactiveHtml = renderToStaticMarkup(
    React.createElement(LiveVoiceAmbientOverlay, {
      active: false,
      status: 'idle',
      voiceLevel: 0,
      originX: 720,
      originY: 851,
      anchor: 'bottom-center',
      wakePulseSeq: 0,
      docTheme: 'dark',
      usePortal: false,
    }),
  );
  assert.equal(inactiveHtml, '');

  const activeHtml = renderToStaticMarkup(
    React.createElement(LiveVoiceAmbientOverlay, {
      active: true,
      status: 'listening',
      voiceLevel: 0.42,
      originX: 720,
      originY: 851,
      anchor: 'bottom-center',
      wakePulseSeq: 1,
      docTheme: 'dark',
      usePortal: false,
    }),
  );
  assert.match(activeHtml, /hi0-voice-ambient/);
  assert.match(activeHtml, /aria-hidden="true"/);
  assert.match(activeHtml, /data-status="listening"/);
  assert.match(activeHtml, /hi0-voice-ambient__canvas/);
  assert.match(activeHtml, /--hi0-voice-origin-x:720px/);
  assert.doesNotMatch(activeHtml, /hi0-voice-ambient__ring/, 'no crude wireframe CSS rings');

  // 4. SpiritOrbDock wires full-viewport WebGL ambient overlay cleanly with zero crude CSS circle halo on the orb
  const liveDockHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      liveVoiceActive: true,
      liveVoiceStatus: 'speaking',
      voiceLevel: 0.55,
      useSubtitlePortal: false,
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.match(liveDockHtml, /hi0-voice-ambient/);
  assert.match(liveDockHtml, /hi0-voice-ambient__canvas/);
  assert.match(liveDockHtml, /data-status="speaking"/);
  assert.doesNotMatch(liveDockHtml, /hi0-spirit-orb-voice-halo/);

  // 5. macOS WKWebView CoreAudio VoiceProcessingIO guardrail:
  // Neither live-voice-chime.ts nor SpiritOrbDock.tsx may allocate or trigger an AudioContext
  // before getUserMedia() — chimes must run strictly on the single post-getUserMedia AudioContext.
  const { readFileSync } = await import('node:fs');
  const chimeSource = readFileSync(
    new URL('../src/managed-agent/live-voice-chime.ts', import.meta.url),
    'utf8',
  );
  const dockSource = readFileSync(
    new URL('../src/managed-agent/SpiritOrbDock.tsx', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(
    chimeSource,
    /new\s+(?:AudioContext|webkitAudioContext|Ctor)\s*\(/,
    'live-voice-chime must never instantiate its own AudioContext before getUserMedia',
  );
  assert.doesNotMatch(
    dockSource,
    /playLiveVoiceChime/,
    'SpiritOrbDock must not play chimes prior to getUserMedia inside click handlers',
  );

  // 6. Unfinished synthesizing deliverables must clear cleanly on voice stop/cancel while completed apps remain intact
  const {
    abortUnfinishedSpatialDeliverable,
    getSpatialDeliverable,
    getStashedDeliverableSnapshot,
    resetSpatialDeliverableForTest,
    upsertSpatialDeliverableFromLiveOutput,
  } = await import('../src/managed-agent/spatial-deliverable-store.js');
  resetSpatialDeliverableForTest();
  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_wip',
    kind: 'html',
    title: '中国象棋',
    status: 'synthesizing',
    final: false,
  });
  assert.equal(getSpatialDeliverable()?.synthesizing, true);
  assert.equal(abortUnfinishedSpatialDeliverable(), true);
  assert.equal(getSpatialDeliverable(), null, 'unfinished skeleton must vanish when voice/synthesis cancels');
  assert.equal(getStashedDeliverableSnapshot().item, null, 'unfinished skeleton must not be stashed as garbage');

  upsertSpatialDeliverableFromLiveOutput({
    outputId: 'iui_chess_done',
    kind: 'html',
    title: '中国象棋',
    html: '<!doctype html><html><body>ready</body></html>',
    final: true,
  });
  assert.equal(abortUnfinishedSpatialDeliverable(), false, 'completed playable app must remain untouched on voice stop');
  assert.equal(getSpatialDeliverable()?.outputId, 'iui_chess_done');
  resetSpatialDeliverableForTest();

  // 7. Humanized text-channel activity labels & pre-send long-paste collapsing helpers
  const {
    formatCompactElapsedClock,
    formatManagedActivityLabel,
    shouldCollapsePastedTextToChip,
  } = await import('../src/managed-agent/spirit-orb-geometry.js');
  const mockT = (key: string) => key;
  assert.equal(formatManagedActivityLabel('quick_web_search', mockT), 'managed.activity.searching');
  assert.equal(
    formatManagedActivityLabel('synthesize_intelligent_ui', mockT),
    'managed.activity.craftingUi',
  );
  assert.equal(formatManagedActivityLabel('open_url_or_app', mockT), 'managed.activity.browsing');
  assert.equal(formatManagedActivityLabel('shell_exec', mockT), 'managed.activity.runningCommand');
  assert.equal(formatManagedActivityLabel('unknown_internal_tool', mockT), 'managed.activity.working');
  assert.equal(formatManagedActivityLabel(null, mockT), 'managed.stage.thinking');

  assert.equal(shouldCollapsePastedTextToChip('https://example.com/brief'), false);
  assert.equal(shouldCollapsePastedTextToChip('东京今天天气怎么样'), false);
  assert.equal(shouldCollapsePastedTextToChip('Line 1\nLine 2\nLine 3\nLine 4'), true);
  assert.equal(shouldCollapsePastedTextToChip('a'.repeat(240)), true);

  assert.equal(formatCompactElapsedClock(2), '0:02');
  assert.equal(formatCompactElapsedClock(65), '1:05');
});

test('2-stage BYOK auth -> model system flow filters non-chat models, fixes password mask font, and presents full 3-layer architecture', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_MANAGED_PROVIDER_PRESETS, mergeProviderModelInfos } = await import(
    '../src/managed-agent/types'
  );
  const { OnboardingByokBrainForm } = await import('../src/onboarding/OnboardingByokBrainForm');
  const { OnboardingModelSystemStep } = await import('../src/onboarding/OnboardingModelSystemStep');

  // 1. Non-chat models (antigravity-*, *-computer-use*, *-image, *-live*) are filtered out and flagship models rank ahead of legacy 2.5
  const geminiPreset = DEFAULT_MANAGED_PROVIDER_PRESETS.find((p) => p.id === 'gemini');
  assert.ok(geminiPreset);
  const merged = mergeProviderModelInfos({
    presetIds: geminiPreset.suggestedModels,
    liveIds: [
      'antigravity-preview-05-2026',
      'gemini-2.5-computer-use-preview-10-2025',
      'gemini-2.5-flash',
      'gemini-2.5-flash-image',
      'gemini-2.5-pro',
      'gemini-4-neon',
      'gemini-helium',
      'gemini-live-1',
    ],
  });
  const mergedIds = merged.map((m) => m.id);
  assert.ok(!mergedIds.includes('antigravity-preview-05-2026'));
  assert.ok(!mergedIds.includes('gemini-2.5-computer-use-preview-10-2025'));
  assert.ok(!mergedIds.includes('gemini-2.5-flash-image'));
  assert.ok(!mergedIds.includes('gemini-live-1'));
  assert.equal(mergedIds[0], 'auto');
  assert.ok(mergedIds.indexOf('gemini-helium') < mergedIds.indexOf('gemini-2.5-flash'));
  assert.ok(mergedIds.indexOf('gemini-4-neon') < mergedIds.indexOf('gemini-2.5-pro'));

  // 2. Step 1 (Auth page) renders zero model picker dropdown
  const authHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: false,
        onSavedBrain: () => undefined,
      }),
    ),
  );
  assert.doesNotMatch(authHtml, /hi0-mpc__trigger/);
  assert.match(authHtml, /Verify &amp; Continue|验证并继续/);

  // 3. Step 2 (Model System page) renders Decision & Routing, Task Execution & Canvas tiers, and Live Duplex Voice
  const geminiSystemHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingModelSystemStep, {
        active: false,
        savedBrain: {
          providerId: 'gemini',
          providerLabel: 'Gemini',
          model: 'auto',
          includesLiveVoice: true,
          supportsFullGoogleStack: true,
        },
        geminiVoiceConfigured: true,
        onFinish: () => undefined,
      }),
    ),
  );
  assert.match(geminiSystemHtml, /gemini-decision-2/);
  assert.match(geminiSystemHtml, /gemini-helium/);
  assert.match(geminiSystemHtml, /gemini-4-neon/);
  assert.match(geminiSystemHtml, /gemini-4-carbon/);
  assert.match(geminiSystemHtml, /gemini-live-duplex-1/);

  // 4. Password fields use system UI font fallback so WKWebView never renders JetBrains Mono U+25CF tofu boxes
  const consoleCss = readFileSync(resolve(consoleRoot, 'src/console.css'), 'utf8');
  const onboardingCss = readFileSync(
    resolve(consoleRoot, 'src/onboarding/onboarding.css'),
    'utf8',
  );
  assert.match(consoleCss, /input\[type=['"]password['"]\]:not\(:placeholder-shown\)/);
  assert.match(onboardingCss, /input\[type=['"]password['"]\]:not\(:placeholder-shown\)/);
});

test('ZeroSpiritOrb pauses settled dormant loops, throttles sleep/calm idle, wakes immediately on hover/voice/gaze/state, and coalesces pointermove reads', async () => {
  const {
    ZeroSpiritOrb,
    isDormantOrbSettled,
    isOrbGazeIgnoredState,
    resolveOrbScheduleDecision,
  } = await import('../src/managed-agent/ZeroSpiritOrb');

  const settledDormantState = {
    yaw: 0,
    pitch: 0,
    roll: 0,
    yawV: 0,
    pitchV: 0,
    rollV: 0,
    energy: 0,
    dormantMix: 1,
    errorMix: 0,
    prismMix: 0,
    scanMix: 0,
    actMix: 0,
    needsYouMix: 0,
    composeMix: 0,
    speakMix: 0,
    sleepMix: 0,
    nebulaMix: 0,
    voiceMix: 0,
    curBody: [0.1, 0.2, 0.3] as const,
    targetBody: [0.1, 0.2, 0.3] as const,
    curAccent: [0.4, 0.5, 0.6] as const,
    targetAccent: [0.4, 0.5, 0.6] as const,
    curMist: 0.06,
    targetMist: 0.06,
    curAura: 0.5,
    targetAura: 0.5,
  };

  assert.equal(isDormantOrbSettled(settledDormantState), true);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, yaw: 0.05 }), false);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, dormantMix: 0.8 }), false);
  assert.equal(isDormantOrbSettled({ ...settledDormantState, energy: 0.1 }), false);

  const baseSchedule = {
    visualState: 'idle' as const,
    reducedMotion: false,
    documentHidden: false,
    hovered: false,
    liveVoiceActive: false,
    voiceLevel: 0,
    voiceMix: 0,
    blinking: false,
    pointerGazeActive: false,
    backdropOccluded: false,
    dormantSettled: false,
  };

  // 1. Dormant runs rAF until springs settle, then pauses completely
  assert.deepEqual(
    resolveOrbScheduleDecision({
      ...baseSchedule,
      visualState: 'dormant',
      dormantSettled: false,
    }),
    { mode: 'raf', intervalMs: 0 },
  );
  assert.deepEqual(
    resolveOrbScheduleDecision({
      ...baseSchedule,
      visualState: 'dormant',
      dormantSettled: true,
    }),
    { mode: 'paused', intervalMs: 0 },
  );

  // 2. Calm idle and sleep throttle via cancellable timer intervals
  const calmIdle = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'idle',
    backdropOccluded: false,
  });
  assert.equal(calmIdle.mode, 'throttled');
  assert.ok(
    calmIdle.intervalMs >= 50 && calmIdle.intervalMs <= 67,
    `Expected unoccluded calm idle interval in 15-20 fps range (50-67ms), got ${calmIdle.intervalMs}ms`,
  );

  const occludedIdle = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'idle',
    backdropOccluded: true,
  });
  assert.equal(occludedIdle.mode, 'throttled');
  assert.ok(
    occludedIdle.intervalMs >= 67 && occludedIdle.intervalMs <= 85,
    `Expected occluded idle interval in 12-15 fps range (67-85ms), got ${occludedIdle.intervalMs}ms`,
  );
  assert.ok(occludedIdle.intervalMs > calmIdle.intervalMs);

  const sleepDecision = resolveOrbScheduleDecision({
    ...baseSchedule,
    visualState: 'sleep',
    backdropOccluded: false,
  });
  assert.equal(sleepDecision.mode, 'throttled');
  assert.ok(
    sleepDecision.intervalMs >= 67 && sleepDecision.intervalMs <= 85,
    `Expected sleep interval in 12-15 fps range (67-85ms), got ${sleepDecision.intervalMs}ms`,
  );

  // 3. Immediate native rAF wake on hover, voice, blink, pointer gaze, or active states
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', hovered: true }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'sleep', hovered: true }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', liveVoiceActive: true }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', voiceLevel: 0.25 }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', blinking: true }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'idle', pointerGazeActive: true }).mode,
    'raf',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'sleep', pointerGazeActive: true }).mode,
    'throttled',
  );
  for (const activeState of [
    'composing',
    'speaking',
    'thinking',
    'scanning',
    'acting',
    'needs_you',
    'error',
  ] as const) {
    assert.equal(
      resolveOrbScheduleDecision({ ...baseSchedule, visualState: activeState }).mode,
      'raf',
      `Active state ${activeState} must use native rAF`,
    );
  }
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'thinking', reducedMotion: true }).mode,
    'paused',
  );
  assert.equal(
    resolveOrbScheduleDecision({ ...baseSchedule, visualState: 'thinking', documentHidden: true }).mode,
    'paused',
  );

  // 4. Gaze-ignored states skip pointermove work
  for (const ignored of ['dormant', 'sleep', 'error', 'scanning', 'acting', 'thinking'] as const) {
    assert.equal(isOrbGazeIgnoredState(ignored), true);
  }
  for (const gazeActive of ['idle', 'composing', 'speaking', 'needs_you'] as const) {
    assert.equal(isOrbGazeIgnoredState(gazeActive), false);
  }

  // 5. SSR render supports backdropOccluded prop cleanly
  const occludedHtml = renderToStaticMarkup(
    React.createElement(ZeroSpiritOrb, {
      state: 'idle',
      backdropOccluded: true,
      interactive: false,
    }),
  );
  assert.match(occludedHtml, /data-visual="idle"/);

  // 6. Structural invariants: pointermove coalescing, theme ref caching, timer+rAF cleanup, and occlusion forwarding
  const orbSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/ZeroSpiritOrb.tsx'),
    'utf8',
  );
  const pointerEffectStart = orbSrc.indexOf("window.addEventListener('pointermove'");
  const pointerBlock = orbSrc.slice(Math.max(0, pointerEffectStart - 450), pointerEffectStart + 120);
  assert.doesNotMatch(
    pointerBlock,
    /getBoundingClientRect/,
    'pointermove handler must coalesce coordinates without synchronous getBoundingClientRect calls',
  );
  assert.match(pointerBlock, /isOrbGazeIgnoredState/);
  assert.match(pointerBlock, /rawPointerRef\.current\.dirty\s*=\s*true/);

  const stepFrameStart = orbSrc.indexOf('const stepFrame =');
  const stepFrameEnd = orbSrc.indexOf('const scheduleNext =', stepFrameStart);
  const stepFrameBody = orbSrc.slice(stepFrameStart, stepFrameEnd);
  assert.doesNotMatch(
    stepFrameBody,
    /getAttribute\(['"]data-theme['"]\)/,
    'stepFrame must use docThemeRef instead of reading data-theme from documentElement every frame',
  );
  assert.match(stepFrameBody, /docThemeRef\.current === 'dark'/);
  assert.match(orbSrc, /window\.clearTimeout\(timerId\)/);
  assert.match(orbSrc, /window\.cancelAnimationFrame\(rafId\)/);

  const dockSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  assert.match(
    dockSrc,
    /<ZeroSpiritOrb[\s\S]*?backdropOccluded=\{effectiveBackdropOccluded\}/,
    'SpiritOrbDock must forward effectiveBackdropOccluded to ZeroSpiritOrb',
  );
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

test('DesktopWidgetLayer marks data-receded="true" when foreground tasks take the stage', async () => {
  const { DesktopWidgetLayer } = await import('../src/managed-agent/DesktopWidgetLayer');
  const now = Date.now();

  const recededWidgetsHtml = renderToStaticMarkup(
    React.createElement(DesktopWidgetLayer, {
      widgets: [
        {
          id: 'ambient-clock',
          kind: 'clock-card',
          slot: 'top-left',
          tone: 'dark',
          updatedAt: now,
        },
      ],
      receded: true,
      waylandReady: true,
      openWindowCount: 0,
      outputsCount: 1,
      onRemoveWidget: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenWallpapers: () => undefined,
      onOpenSettings: () => undefined,
      onOpenAllApps: () => undefined,
      onLaunchAppById: () => undefined,
      onOpenUrl: () => undefined,
    }),
  );
  assert.match(recededWidgetsHtml, /hi0-dwidget-layer" data-receded="true"/);
});

test('Hi0BrowserWindow and SpiritOrbDock obey React Rules of Hooks with zero hooks after early returns', async () => {
  const ts = (await import('typescript')).default;

  const componentFiles = [
    { file: 'src/managed-agent/SpiritOrbDock.tsx', fnName: 'SpiritOrbDock' },
    { file: 'src/components/Hi0BrowserWindow.tsx', fnName: 'Hi0BrowserWindow' },
  ];

  const isHookCall = (node: import('typescript').Node): string | null => {
    if (!ts.isCallExpression(node)) return null;
    const expr = node.expression;
    if (ts.isIdentifier(expr) && /^use[A-Z]/.test(expr.text)) {
      return expr.text;
    }
    if (
      ts.isPropertyAccessExpression(expr) &&
      ts.isIdentifier(expr.name) &&
      /^use[A-Z]/.test(expr.name.text)
    ) {
      return expr.name.text;
    }
    return null;
  };

  const statementContainsReturn = (stmt: import('typescript').Statement): boolean => {
    let found = false;
    const walk = (n: import('typescript').Node) => {
      if (found) return;
      if (ts.isFunctionLike(n)) {
        return;
      }
      if (ts.isReturnStatement(n)) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return found;
  };

  const collectHooksInStatement = (stmt: import('typescript').Statement): string[] => {
    const hooks: string[] = [];
    const walk = (n: import('typescript').Node) => {
      if (ts.isFunctionLike(n)) return;
      const hook = isHookCall(n);
      if (hook) hooks.push(hook);
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return hooks;
  };

  for (const { file, fnName } of componentFiles) {
    const absPath = resolve(consoleRoot, file);
    const sourceText = readFileSync(absPath, 'utf8');
    const sf = ts.createSourceFile(absPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let targetBody: import('typescript').Block | null = null;
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) {
        targetBody = stmt.body;
        break;
      }
    }
    assert.ok(targetBody, `Expected function declaration ${fnName} in ${file}`);
    let seenEarlyReturn = false;
    for (const stmt of targetBody.statements) {
      const hooks = collectHooksInStatement(stmt);
      if (seenEarlyReturn && hooks.length > 0) {
        assert.fail(
          `${file} (${fnName}) calls React hook(s) [${hooks.join(', ')}] after an early return statement`,
        );
      }
      if (statementContainsReturn(stmt)) {
        seenEarlyReturn = true;
      }
    }
  }
});

test('useManagedAgent accumulates usage and estimated cost on turn.completed and turn.failed, and ManagedSessionDetailView displays estimates, unavailable notice, and budget caps', async () => {
  const { applyManagedEventToSnapshot } = await import('../src/managed-agent/managed-agent-reducer');
  const {
    getManagedAgentSnapshot,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');
  const { ManagedSessionDetailView } = await import(
    '../src/managed-agent/ManagedSessionDetailView'
  );
  const { setLocale } = await import('../src/i18n/index');

  setLocale('en');
  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();

  snap = {
    ...snap,
    sessionDetails: {
      s_usage: {
        id: 's_usage',
        agentId: 'default-operator',
        title: 'Budgeted Task',
        status: 'running',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        createdAt: 1000,
        updatedAt: 1000,
        budget: { maxSteps: 10, maxSpendUsd: 0.5 },
        messages: [],
      },
    },
  };

  // Turn 1 completes with usage + cost estimate
  snap = applyManagedEventToSnapshot(snap, {
    seq: 1,
    sessionId: 's_usage',
    timestamp: 1100,
    type: 'turn.completed',
    usage: { inputTokens: 12_000, outputTokens: 3_000, cacheReadTokens: 5_000 },
    estimatedCostUsd: 0.0825,
    message: {
      id: 'm_asst_1',
      sessionId: 's_usage',
      role: 'assistant',
      text: 'Turn 1 complete',
      createdAt: 1100,
      usage: { inputTokens: 12_000, outputTokens: 3_000, cacheReadTokens: 5_000 },
      estimatedCostUsd: 0.0825,
      toolTraces: [
        { callId: 'tc1', toolName: 'shell', status: 'completed', startedAt: 1050, endedAt: 1080 },
      ],
    },
  });

  assert.deepEqual(snap.sessionDetails.s_usage?.usage, {
    inputTokens: 12_000,
    outputTokens: 3_000,
    cacheReadTokens: 5_000,
  });
  assert.equal(snap.sessionDetails.s_usage?.estimatedCostUsd, 0.0825);
  assert.equal(snap.sessionDetails.s_usage?.stepCount, 1);

  // Turn 2 fails with partial usage -> still accumulated on session
  snap = applyManagedEventToSnapshot(snap, {
    seq: 2,
    sessionId: 's_usage',
    timestamp: 1200,
    type: 'turn.failed',
    error: 'Rate limited',
    usage: { inputTokens: 4_000, outputTokens: 500 },
    estimatedCostUsd: 0.0195,
  });

  assert.deepEqual(snap.sessionDetails.s_usage?.usage, {
    inputTokens: 16_000,
    outputTokens: 3_500,
    cacheReadTokens: 5_000,
  });
  assert.equal(snap.sessionDetails.s_usage?.estimatedCostUsd, 0.102);

  const baseDetailProps = {
    configured: true,
    streaming: null,
    onCreateSession: async () => undefined,
    onDeleteSession: async () => undefined,
    onSendPrompt: async () => undefined,
    onSteer: async () => undefined,
    onCancel: async () => undefined,
    onAnswerQuestion: async () => undefined,
    onUpdateBudget: async () => undefined,
  };

  // Render priced session detail view
  const pricedHtml = renderToStaticMarkup(
    React.createElement(ManagedSessionDetailView, {
      ...baseDetailProps,
      session: snap.sessionDetails.s_usage!,
    }),
  );
  assert.ok(pricedHtml.includes('24.5k tokens'), 'Expected cumulative formatted token count');
  assert.ok(pricedHtml.includes('Est. $0.102'), 'Expected estimated USD cost label');
  assert.ok(pricedHtml.includes('Steps 1/10'), 'Expected active step cap progress badge');
  assert.ok(pricedHtml.includes('Est. $0.102/$0.500'), 'Expected active spend cap progress badge');
  assert.ok(
    pricedHtml.includes('hi0-msess__turn-usage') && pricedHtml.includes('Est. $0.083'),
    'Expected per-turn usage and cost estimate on assistant message',
  );
  assert.ok(pricedHtml.includes('Budget'), 'Expected Budget control button');

  // Render unpriced custom-relay session -> must show "Cost est. unavailable" instead of guessing
  const unpricedHtml = renderToStaticMarkup(
    React.createElement(ManagedSessionDetailView, {
      ...baseDetailProps,
      session: {
        id: 's_unpriced',
        agentId: 'default-operator',
        title: 'Custom Relay Task',
        status: 'idle',
        provider: 'custom:relay',
        model: 'private-llm',
        createdAt: 1000,
        updatedAt: 1100,
        usage: { inputTokens: 5_000, outputTokens: 1_000 },
        messages: [
          {
            id: 'm_unpriced_1',
            sessionId: 's_unpriced',
            role: 'assistant',
            text: 'Done via custom relay.',
            createdAt: 1100,
            usage: { inputTokens: 5_000, outputTokens: 1_000 },
          },
        ],
      },
    }),
  );
  assert.ok(unpricedHtml.includes('6.0k tokens'), 'Expected token count for unpriced model');
  assert.ok(
    unpricedHtml.includes('Cost est. unavailable'),
    'Expected Cost est. unavailable notice for unpriced model',
  );
  assert.equal(
    unpricedHtml.includes('Est. $'),
    false,
    'Unpriced model must not display a guessed dollar estimate',
  );
});

test('SpiritOrbDock mounts StageModelPopover in panel header, clamps popover within viewport, and Settings exposes single-provider and Gemini Voice controls inline', async () => {
  const { loadI18nNamespace, setLocale } = await import('../src/i18n');
  await Promise.all([
    loadI18nNamespace('settings', 'en'),
    loadI18nNamespace('settings', 'zh-Hans'),
  ]);
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const { computeStagePopoverPosition } = await import('../src/managed-agent/StageModelPopover');
  const { AgentModelsSettingsSection } = await import('../src/settings/AgentModelsSettingsSection');
  const {
    refreshManagedStatus,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  await setLocale('en', { persist: false, syncStorage: false });

  // 1. Viewport clamping helper keeps popover within bounds for right-docked header, bottom trigger, and narrow viewports
  const rightDockedPos = computeStagePopoverPosition({
    triggerRect: { left: 1080, right: 1210, top: 64, bottom: 88 },
    viewportWidth: 1280,
    viewportHeight: 800,
    preferredPlacement: 'bottom',
  });
  assert.equal(rightDockedPos.hAlign, 'right');
  assert.equal(rightDockedPos.placement, 'bottom');
  assert.ok(rightDockedPos.left >= 12);
  assert.ok(rightDockedPos.left + rightDockedPos.width <= 1280 - 12);
  assert.ok((rightDockedPos.top ?? 0) >= 12);

  const bottomEdgePos = computeStagePopoverPosition({
    triggerRect: { left: 400, right: 540, top: 730, bottom: 754 },
    viewportWidth: 1280,
    viewportHeight: 800,
    preferredPlacement: 'bottom',
  });
  assert.equal(bottomEdgePos.placement, 'top');
  assert.ok((bottomEdgePos.bottom ?? 0) >= 12);

  const narrowPos = computeStagePopoverPosition({
    triggerRect: { left: 260, right: 360, top: 50, bottom: 74 },
    viewportWidth: 380,
    viewportHeight: 640,
    preferredPlacement: 'bottom',
  });
  assert.ok(narrowPos.left >= 12);
  assert.ok(narrowPos.left + narrowPos.width <= 380 - 12);

  // 2. Single-provider setup in store
  const singleProviderConfig = {
    activeProvider: 'anthropic' as const,
    model: 'claude-sonnet-5-5',
    baseUrl: 'https://api.anthropic.com/v1',
    effortMode: 'medium' as const,
    hasApiKey: true,
    oauthConnected: false,
    configuredProviders: {
      anthropic: {
        model: 'claude-sonnet-5-5',
        baseUrl: 'https://api.anthropic.com/v1',
        hasApiKey: true,
        oauthConnected: false,
        lastLatencyMs: 142,
      },
    },
  };

  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        config: singleProviderConfig,
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200 },
    ),
  );

  // 3. SpiritOrbDock normalizes legacy 'panel' requests to unified single-layer 'capsule' and mounts StageModelPopover trigger when configured
  const panelConfiguredHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: true,
      initialStage: 'panel',
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.doesNotMatch(panelConfiguredHtml, /hi0-spirit-panel__header/);
  assert.match(panelConfiguredHtml, /hi0-spirit-shell--capsule/);
  assert.doesNotMatch(panelConfiguredHtml, /data-action="stage-model-trigger"/);
  assert.doesNotMatch(panelConfiguredHtml, /hi0-spirit-duplex-switch/);
  assert.match(panelConfiguredHtml, /data-action="switch-to-voice"/);

  // 4. SpiritOrbDock panel stage omits StageModelPopover when unconfigured
  const panelUnconfiguredHtml = renderToStaticMarkup(
    React.createElement(SpiritOrbDock, {
      visible: true,
      configured: false,
      initialStage: 'panel',
      session: null,
      streaming: null,
      lastError: null,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onCreateNewSession: () => undefined,
      onOpenFullActivitySession: () => undefined,
      onOpenAgentSettings: () => undefined,
    }),
  );
  assert.doesNotMatch(panelUnconfiguredHtml, /data-action="stage-model-trigger"/);

  // 5. AgentModelsSettingsSection renders single connected provider card with inline Edit, Test & Remove + cleanly separated Default Model & Reasoning rows
  const singleSettingsHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  assert.match(singleSettingsHtml, /data-action="stage-model-trigger"/);
  assert.match(singleSettingsHtml, /claude-sonnet-5-5/);
  assert.match(singleSettingsHtml, />Auto</);
  assert.match(singleSettingsHtml, />Standard</);
  assert.match(singleSettingsHtml, />Deep</);
  assert.match(singleSettingsHtml, /Add provider/);
  assert.match(singleSettingsHtml, /data-action="toggle-add-provider"/);
  assert.doesNotMatch(singleSettingsHtml, /data-action="open-onboarding-byok"/);
  assert.match(singleSettingsHtml, /data-provider-id="anthropic"/);
  assert.match(singleSettingsHtml, /api\.anthropic\.com/);
  assert.match(singleSettingsHtml, /142 ms/);
  assert.match(singleSettingsHtml, /data-action="edit-provider"/);
  assert.match(singleSettingsHtml, /data-action="test-provider"/);
  assert.match(singleSettingsHtml, /data-action="remove-provider"/);

  // 6. AgentModelsSettingsSection with Gemini connected unifies Live Voice badge onto the single Gemini provider row (zero duplicate Gemini Voice card)
  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        config: {
          ...singleProviderConfig,
          configuredProviders: {
            ...singleProviderConfig.configuredProviders,
            gemini: {
              model: 'gemini-4-carbon',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              hasApiKey: true,
              oauthConnected: false,
            },
          },
        },
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200 },
    ),
  );
  const voiceReadySettingsHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  assert.match(voiceReadySettingsHtml, /data-provider-id="gemini"/);
  assert.match(voiceReadySettingsHtml, /Live Voice ready/);
  assert.match(voiceReadySettingsHtml, />Live Voice</);
  assert.doesNotMatch(voiceReadySettingsHtml, /data-action="remove-gemini-voice-key"/);

  // 7. Gemini Auto Model Routing renders as an independent Switch (never as a fake "auto" dropdown model)
  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        config: {
          ...singleProviderConfig,
          activeProvider: 'gemini',
          model: 'auto',
          configuredProviders: {
            gemini: {
              model: 'auto',
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              hasApiKey: true,
              oauthConnected: false,
            },
          },
        },
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200 },
    ),
  );
  const autoRouteSettingsHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  assert.match(autoRouteSettingsHtml, /data-setting-row="auto-model-routing"/);
  assert.match(autoRouteSettingsHtml, /Auto Model Routing/);
  assert.doesNotMatch(autoRouteSettingsHtml, /data-setting-row="default-model"/);

  resetManagedAgentStoreForTest();
});

test('Act 0 onboarding exposes multi-provider selector, Gemini fast path, keyless local Ollama, and persisted Skip for now', async () => {
  const { I18nProvider, setLocale } = await import('../src/i18n');
  const { Hi0Onboarding } = await import('../src/onboarding/Hi0Onboarding');
  const { OnboardingByokBrainForm } = await import('../src/onboarding/OnboardingByokBrainForm');
  const {
    refreshManagedStatus,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');
  const { DEFAULT_MANAGED_PROVIDER_PRESETS } = await import('../src/managed-agent/types');

  resetManagedAgentStoreForTest();
  await setLocale('en', { persist: false, syncStorage: false });

  // Reset managed store to unconfigured first-run state
  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: false,
        config: {
          activeProvider: 'gemini',
          model: 'auto',
          effortMode: 'auto_fast',
          hasApiKey: false,
          configuredProviders: {},
          customProfiles: [],
        },
        presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  // 1. First-run Act 0 renders Personal Agent First-Encounter awakening hero, frameless Gemini capsule,
  //    voice/silent wake pills, multi-model / external MCP link, and visible Skip for now footer action.
  const firstRunAct0Html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0Onboarding, {
        open: true,
        workspaceDir: '',
        defaultSpaceDir: '/tmp/hi0-first-run',
        spaceInitialized: false,
        reconfigureMode: false,
        initialStep: 'login',
        onSpaceInitialized: () => undefined,
        onComplete: () => undefined,
      }),
    ),
  );

  for (const label of [
    'Hi, I’m Hi0',
    'Your personal agent, with a computer of its own.',
    'Wake with Voice',
    'Enter silently',
    'Use another model, or connect Claude Code / Cursor',
    'Skip for now',
  ]) {
    assert.ok(firstRunAct0Html.includes(label), `First-run Act 0 missing "${label}"`);
  }
  assert.match(firstRunAct0Html, /class="hi0-os-ob__hero-orb-slot"/);
  assert.match(firstRunAct0Html, /data-action="verify-gemini-key"/);
  assert.match(firstRunAct0Html, /data-action="verify-gemini-key-silent"/);
  assert.match(firstRunAct0Html, /data-action="open-gemini-guide"/);
  assert.match(firstRunAct0Html, /data-action="open-external-mcp-flow"/);
  assert.match(firstRunAct0Html, /data-action="skip-onboarding"/);
  assert.equal(
    (firstRunAct0Html.match(/<form\b/g) ?? []).length,
    1,
    'Act 0 must render exactly one <form> (no nested forms)',
  );

  // 2. Reconfigure mode + BYOK brain step expose Back to Desktop and full multi-provider selector (including Ollama)
  const reconfigureAct0Html = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(Hi0Onboarding, {
        open: true,
        workspaceDir: '/tmp/hi0-space',
        spaceInitialized: true,
        reconfigureMode: true,
        initialStep: 'login',
        onSpaceInitialized: () => undefined,
        onComplete: () => undefined,
        onClose: () => undefined,
      }),
    ),
  );
  assert.ok(reconfigureAct0Html.includes('Back to Desktop'), 'Reconfigure Act 0 missing "Back to Desktop"');
  assert.match(reconfigureAct0Html, /data-action="close-onboarding"/);
  assert.match(reconfigureAct0Html, /data-action="open-byo-flow"/);
  assert.doesNotMatch(reconfigureAct0Html, /data-action="skip-onboarding"/);

  const byokBrainHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: true,
        onSavedBrain: () => undefined,
      }),
    ),
  );
  for (const label of [
    'Gemini',
    'Anthropic',
    'OpenAI',
    'ChatGPT',
    'More…',
    'OpenRouter',
    'DeepSeek',
    'Ollama',
    'LM Studio',
  ]) {
    assert.ok(byokBrainHtml.includes(label), `OnboardingByokBrainForm missing "${label}"`);
  }

  // 3. When a local provider (Ollama) is selected in OnboardingByokBrainForm with renderGeminiPanel,
  //    it renders the Base URL input and Verify & Continue button WITHOUT requiring an API key.
  await refreshManagedStatus(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        configured: true,
        config: {
          activeProvider: 'ollama',
          model: 'llama3.2',
          baseUrl: 'http://127.0.0.1:11434/v1',
          effortMode: 'auto_fast',
          hasApiKey: false,
          configuredProviders: {
            ollama: {
              provider: 'ollama',
              model: 'llama3.2',
              baseUrl: 'http://127.0.0.1:11434/v1',
              hasApiKey: false,
            },
          },
          customProfiles: [],
        },
        presets: DEFAULT_MANAGED_PROVIDER_PRESETS,
        activeSession: null,
        recentSessions: [],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  const ollamaFormHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingByokBrainForm, {
        active: false,
        onSavedBrain: () => undefined,
        renderGeminiPanel: () => React.createElement('div', { 'data-testid': 'gemini-fast-path' }),
      }),
    ),
  );
  assert.doesNotMatch(ollamaFormHtml, /data-testid="gemini-fast-path"/);
  assert.match(ollamaFormHtml, /http:\/\/127\.0\.0\.1:11434\/v1/);
  assert.match(ollamaFormHtml, /data-action="save-onboarding-brain"/);
  assert.doesNotMatch(ollamaFormHtml, /type="password"/, 'Ollama must not require a cloud API key');

  // 4. App.tsx routes unconfigured SpiritOrbDock directly to multi-provider login setup and strips ?onboarding=1 on complete
  const appSrc = readFileSync(resolve(consoleRoot, 'src/App.tsx'), 'utf8');
  assert.match(
    appSrc,
    /onOpenAgentSettings=\{\(\) =>\s*managedAgent\.configured \? openSettingsAt\('agent'\) : openOnboardingSetup\('login'\)\s*\}/,
  );
  assert.ok(appSrc.includes('onComplete={completeOnboardingExit}'));
  const completeExitIdx = appSrc.indexOf('const completeOnboardingExit = useCallback(() => {');
  assert.ok(completeExitIdx >= 0);
  const completeExitSlice = appSrc.slice(completeExitIdx, completeExitIdx + 1350);
  assert.ok(completeExitSlice.includes("localStorage.setItem('hi0.onboarding.v1.done', 'true')"));
  assert.ok(completeExitSlice.includes('stripOnboardingQueryParam'));

  // 5. Hi0Onboarding wires Act 0 non-Gemini saves through directWakeAllowed and the shared space-gated exit coordinator
  const onboardingSrc = readFileSync(resolve(consoleRoot, 'src/onboarding/Hi0Onboarding.tsx'), 'utf8');
  const act0SavedIdx = onboardingSrc.indexOf('const handleAct0BrainSaved = useCallback(');
  assert.ok(act0SavedIdx >= 0);
  const act0SavedSlice = onboardingSrc.slice(act0SavedIdx, act0SavedIdx + 1400);
  assert.ok(act0SavedSlice.includes('await awaitAgentChangedRefresh(onAgentChanged)'));
  assert.ok(act0SavedSlice.includes('!directWakeAllowed'));
  assert.ok(act0SavedSlice.includes('runCoordinatedExit('));

  resetManagedAgentStoreForTest();
});

test('ManagedSessionDetailView transitions from null to loaded session and back to null under one React key without hook-order errors', async () => {
  // 1. Static AST guard: zero React hook calls after any early return in ManagedSessionDetailView
  const ts = (await import('typescript')).default;
  const detailPath = resolve(consoleRoot, 'src/managed-agent/ManagedSessionDetailView.tsx');
  const detailSource = readFileSync(detailPath, 'utf8');
  const sf = ts.createSourceFile(detailPath, detailSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

  let targetBody: import('typescript').Block | null = null;
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'ManagedSessionDetailView' && stmt.body) {
      targetBody = stmt.body;
      break;
    }
  }
  assert.ok(targetBody, 'Expected ManagedSessionDetailView function declaration');

  const isHookCall = (node: import('typescript').Node): string | null => {
    if (!ts.isCallExpression(node)) return null;
    const expr = node.expression;
    if (ts.isIdentifier(expr) && /^use[A-Z]/.test(expr.text)) return expr.text;
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name) && /^use[A-Z]/.test(expr.name.text)) {
      return expr.name.text;
    }
    return null;
  };
  const containsReturn = (stmt: import('typescript').Statement): boolean => {
    let found = false;
    const walk = (n: import('typescript').Node) => {
      if (found || ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n)) {
        found = true;
        return;
      }
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return found;
  };
  const hooksInStatement = (stmt: import('typescript').Statement): string[] => {
    const found: string[] = [];
    const walk = (n: import('typescript').Node) => {
      if (ts.isFunctionLike(n)) return;
      const hook = isHookCall(n);
      if (hook) found.push(hook);
      ts.forEachChild(n, walk);
    };
    walk(stmt);
    return found;
  };

  let seenEarlyReturn = false;
  for (const stmt of targetBody.statements) {
    const hooks = hooksInStatement(stmt);
    if (seenEarlyReturn && hooks.length > 0) {
      assert.fail(`ManagedSessionDetailView calls React hook(s) [${hooks.join(', ')}] after an early return`);
    }
    if (containsReturn(stmt)) seenEarlyReturn = true;
  }

  // 2. Real React 19 client transition in Chromium: session={null} -> loaded -> null under one stable key
  const {
    findChromiumBinary,
    launchHeadlessChromium,
    startIsolatedViteServer,
  } = await import('./chromium-harness');

  const chromeBin = findChromiumBinary();

  if (!chromeBin) {
    return;
  }

  const harnessCode = `
import React, { Component, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { ManagedSessionDetailView } from '/src/managed-agent/ManagedSessionDetailView.tsx';

const LOADED_SESSION = {
  id: 'sess-hydrate-1',
  agentId: 'default-operator',
  title: 'Hydrated Research Task',
  status: 'idle',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  createdAt: 1700000000000,
  updatedAt: 1700000005000,
  messages: [
    {
      id: 'm-user-1',
      sessionId: 'sess-hydrate-1',
      role: 'user',
      text: 'Summarize Q4 metrics',
      createdAt: 1700000001000,
    },
    {
      id: 'm-asst-1',
      sessionId: 'sess-hydrate-1',
      role: 'assistant',
      text: 'Q4 revenue grew 24% YoY.',
      createdAt: 1700000004000,
    },
  ],
};

class Trap extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  render() {
    if (this.state.error) {
      return <div data-testid="hook-error">{this.state.error}</div>;
    }
    return this.props.children;
  }
}

function Harness() {
  const [session, setSession] = useState(null);
  window.__detailHarness = {
    setLoaded: () => setSession(LOADED_SESSION),
    setNull: () => setSession(null),
  };
  return (
    <I18nProvider>
      <Trap>
        <div data-testid="detail-host">
          <ManagedSessionDetailView
            key="pane-managed-sess-hydrate-1"
            configured={true}
            session={session}
            streaming={null}
            onCreateSession={() => undefined}
            onDeleteSession={() => undefined}
            onRerunSession={() => undefined}
            onOpenOutput={() => undefined}
            onSendPrompt={() => undefined}
            onSteer={() => undefined}
            onCancel={() => undefined}
            onAnswerQuestion={() => Promise.resolve(true)}
          />
        </div>
      </Trap>
    </I18nProvider>
  );
}

void setLocale('en', { persist: false, syncStorage: false }).then(() => {
  createRoot(document.getElementById('root')).render(<Harness />);
});
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-detail-hooks-',
    plugins: [
      {
        name: 'detail-hooks-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__detail_hooks__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__detail_hooks__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__detail_hooks__.tsx') return '/__detail_hooks__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__detail_hooks__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let ws: WebSocket | null = null;

  try {
    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${vite.baseUrl}/__detail_hooks__.html`,
      prefix: 'hi0-detail-hooks-test-',
    });

    const waitFor = async <T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 20_000): Promise<T> => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        const val = await fn();
        if (pred(val)) return val;
        await new Promise((r) => setTimeout(r, 30));
      }
      return fn();
    };

    ws = new WebSocket(chrome.pageWebSocketUrl);
    let nextId = 1;
    const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.rej(new Error(msg.error.message || 'CDP error'));
          else entry.res(msg.result);
        }
      }
    });
    await new Promise<void>((res, rej) => {
      ws!.addEventListener('open', () => res());
      ws!.addEventListener('error', (e) => rej(new Error(String(e))));
    });
    const evalInPage = async <T>(expression: string): Promise<T> => {
      const id = nextId++;
      const res = await new Promise<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>((res, rej) => {
        pending.set(id, { res: res as (v: unknown) => void, rej });
        ws!.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.text || 'Runtime.evaluate failed');
      }
      return res.result?.value as T;
    };

    // Phase 1: initial null session renders empty state cleanly
    const initial = await waitFor(
      () =>
        evalInPage<{ ready: boolean; emptyVisible: boolean; error: string | null }>(`(() => ({
          ready: Boolean(window.__detailHarness && document.querySelector('[data-testid="detail-host"]')),
          emptyVisible: Boolean(document.querySelector('.hi0-msess__empty-wrap')),
          error: document.querySelector('[data-testid="hook-error"]')?.textContent ?? null,
        }))()`),
      (s) => s.ready && s.emptyVisible,
    );
    assert.equal(initial.error, null, `Unexpected error on initial null render: ${initial.error}`);
    assert.equal(initial.emptyVisible, true);

    // Phase 2: hydrate null -> loaded session under the same React key
    await evalInPage('window.__detailHarness.setLoaded()');
    const hydrated = await waitFor(
      () =>
        evalInPage<{ title: string; hasPrompt: boolean; error: string | null }>(`(() => ({
          title: document.querySelector('.hi0-msess__title')?.textContent ?? '',
          hasPrompt: Boolean(document.body.textContent?.includes('Summarize Q4 metrics')),
          error: document.querySelector('[data-testid="hook-error"]')?.textContent ?? null,
        }))()`),
      (s) => Boolean(s.error) || (s.title.includes('Hydrated Research Task') && s.hasPrompt),
    );
    assert.equal(hydrated.error, null, `Hook-order error on null -> loaded transition: ${hydrated.error}`);
    assert.match(hydrated.title, /Hydrated Research Task/);
    assert.equal(hydrated.hasPrompt, true);

    // Phase 3: evict/delete loaded -> null under the same React key
    await evalInPage('window.__detailHarness.setNull()');
    const evicted = await waitFor(
      () =>
        evalInPage<{ emptyVisible: boolean; error: string | null }>(`(() => ({
          emptyVisible: Boolean(document.querySelector('.hi0-msess__empty-wrap')),
          error: document.querySelector('[data-testid="hook-error"]')?.textContent ?? null,
        }))()`),
      (s) => Boolean(s.error) || s.emptyVisible,
    );
    assert.equal(evicted.error, null, `Hook-order error on loaded -> null transition: ${evicted.error}`);
    assert.equal(evicted.emptyVisible, true);
  } finally {
    try {
      ws?.close();
    } catch {
      // Ignore
    }
    chrome?.cleanup();
    await vite.close();
  }
});

test('Public Gemini keys disable Auto in OnboardingModelSystemStep and filter unverified presets in mergeProviderModelInfos', async () => {
  const { I18nProvider } = await import('../src/i18n');
  const { DEFAULT_MANAGED_PROVIDER_PRESETS, mergeProviderModelInfos } = await import(
    '../src/managed-agent/types'
  );
  const { OnboardingModelSystemStep } = await import('../src/onboarding/OnboardingModelSystemStep');

  const geminiPreset = DEFAULT_MANAGED_PROVIDER_PRESETS.find((p) => p.id === 'gemini');
  assert.ok(geminiPreset);

  // 1. Live public models drop unverified internal presets (including auto and gemini-4-*)
  const publicMerged = mergeProviderModelInfos({
    presetIds: geminiPreset.suggestedModels,
    presetInfos: geminiPreset.modelInfos,
    liveIds: ['gemini-2.5-flash', 'gemini-2.5-pro', 'text-embedding-004'],
    currentModel: 'gemini-2.5-pro',
  });
  const publicIds = publicMerged.map((m) => m.id);
  assert.deepEqual(publicIds, ['gemini-2.5-pro', 'gemini-2.5-flash']);
  assert.ok(!publicIds.includes('auto'));
  assert.ok(!publicIds.includes('gemini-helium'));
  assert.ok(!publicIds.includes('gemini-4-neon'));
  assert.ok(!publicIds.includes('gemini-4-carbon'));

  // 2. Live modern models allow synthetic auto when caller passes it in presets, while still dropping unverified presets
  const modernMerged = mergeProviderModelInfos({
    presetIds: geminiPreset.suggestedModels,
    liveIds: ['gemini-helium', 'gemini-4-neon', 'gemini-2.5-pro'],
  });
  const modernIds = modernMerged.map((m) => m.id);
  assert.equal(modernIds[0], 'auto');
  assert.ok(modernIds.includes('gemini-helium'));
  assert.ok(modernIds.includes('gemini-4-neon'));
  assert.ok(!modernIds.includes('gemini-4-carbon'));

  // 3. Empty live discovery falls back to preset suggestions
  const emptyLiveMerged = mergeProviderModelInfos({
    presetIds: geminiPreset.suggestedModels,
    liveIds: [],
  });
  assert.ok(emptyLiveMerged.some((m) => m.id === 'auto'));
  assert.ok(emptyLiveMerged.some((m) => m.id === 'gemini-4-carbon'));

  // 4. OnboardingModelSystemStep disables Auto radio and shows helper note for public keys
  const publicStepHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(OnboardingModelSystemStep, {
        active: false,
        savedBrain: {
          providerId: 'gemini',
          providerLabel: 'Gemini',
          model: 'gemini-2.5-pro',
          includesLiveVoice: true,
          supportsFullGoogleStack: false,
        },
        geminiVoiceConfigured: true,
        onFinish: () => undefined,
      }),
    ),
  );
  assert.match(publicStepHtml, /disabled=""[^>]*value="auto"/);
  assert.match(publicStepHtml, /data-auto-unsupported="true"/);
  assert.doesNotMatch(publicStepHtml, /hi0-os-ob__msys-tiers/);
  assert.match(publicStepHtml, /gemini-2\.5-pro/);
  assert.doesNotMatch(publicStepHtml, /gemini-4-carbon/);

  // 5. handleFinish and onValueChange guard against persisting 'auto' when !supportsModernGoogleStack
  const stepSrc = readFileSync(
    resolve(consoleRoot, 'src/onboarding/OnboardingModelSystemStep.tsx'),
    'utf8',
  );
  assert.match(stepSrc, /if \(val === 'auto' && !supportsModernGoogleStack\) return;/);
  assert.match(
    stepSrc,
    /const effectiveGoogleRoutingMode = supportsModernGoogleStack \? googleRoutingMode : 'pinned';/,
  );
});

test('SpiritOrbDock decouples resting-orb text-default routing from explicit Live Voice controls and renders voice errors across all dock stages', async () => {
  const { SpiritOrbDock } = await import('../src/managed-agent/SpiritOrbDock');
  const { resolveOrbPrimaryAction } = await import('../src/managed-agent/spirit-orb-geometry');

  assert.equal(
    resolveOrbPrimaryAction({
      effectiveLiveVoiceActive: false,
      isBootstrapActive: false,
      configured: true,
      orbDefaultInteraction: 'text',
    }),
    'capsule',
  );
  assert.equal(
    resolveOrbPrimaryAction({
      effectiveLiveVoiceActive: false,
      isBootstrapActive: false,
      configured: true,
      orbDefaultInteraction: 'voice',
    }),
    'toggle-voice',
  );
  assert.equal(
    resolveOrbPrimaryAction({
      effectiveLiveVoiceActive: false,
      isBootstrapActive: true,
      configured: true,
      orbDefaultInteraction: 'text',
    }),
    'toggle-voice',
  );
  assert.equal(
    resolveOrbPrimaryAction({
      effectiveLiveVoiceActive: true,
      isBootstrapActive: false,
      configured: true,
      orbDefaultInteraction: 'text',
    }),
    'toggle-voice',
  );
  assert.equal(
    resolveOrbPrimaryAction({
      effectiveLiveVoiceActive: false,
      isBootstrapActive: false,
      configured: false,
      orbDefaultInteraction: 'text',
    }),
    'toggle-voice',
  );

  const dockSrc = readFileSync(
    resolve(consoleRoot, 'src/managed-agent/SpiritOrbDock.tsx'),
    'utf8',
  );
  const toggleStart = dockSrc.indexOf('const handleToggleVoice = useCallback(');
  const primaryStart = dockSrc.indexOf('const handleOrbPrimaryAction = useCallback(');
  assert.ok(toggleStart >= 0 && primaryStart > toggleStart);
  const toggleBody = dockSrc.slice(toggleStart, primaryStart);
  assert.doesNotMatch(toggleBody, /orbDefaultInteraction === 'text'/);
  assert.match(toggleBody, /setDismissedVoiceError\(null\)/);

  const baseProps = {
    visible: true,
    configured: true,
    session: null,
    streaming: null,
    lastError: null,
    liveVoiceActive: false,
    liveVoiceError:
      'Microphone access was denied. Enable microphone permission in system settings and try again.',
    onSendPrompt: () => undefined,
    onCancel: () => undefined,
    onAnswerQuestion: () => undefined,
    onCreateNewSession: () => undefined,
    onOpenFullActivitySession: () => undefined,
    onOpenAgentSettings: () => undefined,
  };

  for (const stage of ['orb', 'capsule', 'panel'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        initialStage: stage,
      }),
    );
    assert.match(
      html,
      /class="hi0-spirit-dock__voice-alert"[^>]*role="alert"/,
      `Expected voice alert in ${stage} stage`,
    );
    assert.match(html, /Microphone access was denied/);

    const activeHtml = renderToStaticMarkup(
      React.createElement(SpiritOrbDock, {
        ...baseProps,
        initialStage: stage,
        liveVoiceActive: true,
      }),
    );
    assert.doesNotMatch(
      activeHtml,
      /hi0-spirit-dock__voice-alert/,
      `Voice error alert must hide when liveVoiceActive is true in ${stage} stage`,
    );
  }
});

test('FTS5 history search client, snippet highlighting, and jump-to-message rendering work end-to-end', async () => {
  const { searchManagedHistory } = await import('../src/managed-agent/useManagedAgent.js');
  const { splitSnippetHighlights } = await import('../src/native-apps/activity-helpers.js');
  const { ManagedSessionDetailView } = await import(
    '../src/managed-agent/ManagedSessionDetailView.js'
  );
  const { I18nProvider } = await import('../src/i18n/index.js');

  // 1. Empty/whitespace query skips network calls completely
  let fetchCalls = 0;
  const emptyResult = await searchManagedHistory('   ', {
    fetchImpl: (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ ok: true, query: '', items: [], hasMore: false }));
    }) as typeof fetch,
  });
  assert.deepEqual(emptyResult, { ok: true, query: '', items: [], hasMore: false });
  assert.equal(fetchCalls, 0);

  // 2. Non-empty query encodes params, clamps limit to 50 / days to 365, forwards AbortSignal, and returns hasMore
  const controller = new AbortController();
  let capturedUrl = '';
  let capturedSignal: AbortSignal | null | undefined;
  const mockItems = [
    {
      seq: 42,
      messageId: 'msg-hit-2',
      sessionId: 'sess-1',
      sessionTitle: 'Fix hub crash on startup',
      role: 'assistant' as const,
      snippet: '…resolved the SQLite lock timeout by enabling WAL mode…',
      createdAt: 1_735_000_000_000,
      createdAtIso: '2024-12-24T00:00:00.000Z',
    },
  ];
  const searchRes = await searchManagedHistory('SQLite lock', {
    limit: 99,
    days: 500,
    signal: controller.signal,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedSignal = init?.signal;
      return new Response(
        JSON.stringify({ ok: true, query: 'SQLite lock', items: mockItems, hasMore: true }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch,
  });
  assert.equal(searchRes.ok, true);
  if (searchRes.ok) {
    assert.equal(searchRes.query, 'SQLite lock');
    assert.equal(searchRes.hasMore, true);
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0]!.messageId, 'msg-hit-2');
  }
  assert.match(capturedUrl, /\/api\/managed\/sessions\/search\?/);
  assert.match(capturedUrl, /q=SQLite\+lock/);
  assert.match(capturedUrl, /limit=50/);
  assert.match(capturedUrl, /days=365/);
  assert.ok(capturedSignal, 'Expected AbortSignal to be forwarded to hubFetch');
  assert.equal(capturedSignal.aborted, false);
  controller.abort();
  assert.equal(capturedSignal.aborted, true, 'Aborting caller controller must abort request signal');

  // 2b. Typed error states: HTTP 401 -> unauthorized, HTTP 500 -> request_failed, fetch throw -> network
  const authErrRes = await searchManagedHistory('SQLite lock', {
    fetchImpl: (async () => new Response('Unauthorized', { status: 401 })) as typeof fetch,
  });
  assert.deepEqual(authErrRes, {
    ok: false,
    query: 'SQLite lock',
    error: 'unauthorized',
    status: 401,
  });

  const serverErrRes = await searchManagedHistory('SQLite lock', {
    fetchImpl: (async () => new Response('Server Error', { status: 500 })) as typeof fetch,
  });
  assert.deepEqual(serverErrRes, {
    ok: false,
    query: 'SQLite lock',
    error: 'request_failed',
    status: 500,
  });

  const netErrRes = await searchManagedHistory('SQLite lock', {
    fetchImpl: (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch,
  });
  assert.deepEqual(netErrRes, {
    ok: false,
    query: 'SQLite lock',
    error: 'network',
  });

  // 3. Snippet highlight splitter highlights phrase, Latin tokens, and partial CJK bigrams
  const segs = splitSnippetHighlights(
    '…resolved the SQLite lock timeout on sqlite…',
    'sqlite lock',
  );
  assert.deepEqual(
    segs.filter((s) => s.match).map((s) => s.text),
    ['SQLite lock', 'sqlite'],
  );

  const cjkPartialSegs = splitSnippetHighlights(
    '我们明天飞往东京，晚上入住市中心酒店。',
    '东京酒店',
  );
  assert.deepEqual(
    cjkPartialSegs.filter((s) => s.match).map((s) => s.text),
    ['东京', '酒店'],
  );

  const cjkExactSegs = splitSnippetHighlights('已确认东京酒店预订信息。', '东京酒店');
  assert.deepEqual(
    cjkExactSegs.filter((s) => s.match).map((s) => s.text),
    ['东京酒店'],
  );

  // 4. ManagedSessionDetailView renders data-message-id and highlights target message with Matched badge
  const noop = () => {};
  const session = {
    id: 'sess-1',
    agentId: 'default',
    provider: 'anthropic' as const,
    model: 'claude-sonnet-4-6',
    title: 'Fix hub crash on startup',
    status: 'idle' as const,
    createdAt: 1_735_000_000_000,
    updatedAt: 1_735_000_060_000,
    messageCount: 2,
    messages: [
      {
        id: 'msg-1',
        role: 'user' as const,
        text: 'Can you inspect session-store.ts?',
        createdAt: 1_735_000_000_000,
      },
      {
        id: 'msg-hit-2',
        role: 'assistant' as const,
        text: 'I resolved the SQLite lock timeout by enabling WAL mode.',
        createdAt: 1_735_000_030_000,
      },
    ],
  };

  const detailHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedSessionDetailView, {
        configured: true,
        session,
        streaming: null,
        highlightMessageId: 'msg-hit-2',
        onCreateSession: noop,
        onDeleteSession: noop,
        onSendPrompt: noop,
        onSteer: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
      }),
    ),
  );
  assert.match(detailHtml, /data-message-id="msg-1"/);
  assert.match(detailHtml, /data-message-id="msg-hit-2"[^>]*data-highlighted="true"/);
  assert.match(detailHtml, /Matched/);

  // 5. Hi0ActivityApp debounces searchQuery, cancels stale requests, binds highlights to settledSearchQuery,
  //    renders inline error + retry, overflow badge + show more, Updating/aria-busy, and prunes deleted sessions
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /new AbortController\(\)/);
  assert.match(activitySrc, /managed(?:Actions)?\s*\.\s*searchHistory\(trimmedSearchQuery/);
  assert.match(activitySrc, /activity\.historyPanel\.messageMatches/);
  assert.match(activitySrc, /activity\.historyPanel\.updatingMatches/);
  assert.match(activitySrc, /activity\.historyPanel\.showMoreMatches/);
  assert.match(activitySrc, /activity\.historyPanel\.searchRetry/);
  assert.match(activitySrc, /splitSnippetHighlights\(item\.snippet,\s*settledSearchQuery\)/);
  assert.match(activitySrc, /aria-busy=\{searchingMessages \? 'true' : undefined\}/);
  assert.match(activitySrc, /searchHasMore \? `\$\{messageMatches\.length\}\+` : messageMatches\.length/);
  assert.match(activitySrc, /setMessageMatches\(\(prev\) => prev\.filter\(\(item\) => item\.sessionId !== id\)\)/);
  assert.match(activitySrc, /setHighlightMessageId\(item\.messageId\)/);
  assert.match(activitySrc, /highlightMessageId=\{highlightMessageId\}/);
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

test('ManagedSessionDetailView renders skeleton without EmptyState flash, inline error with Retry, and re-scrolls on repeat highlightJumpSeq clicks', async () => {
  const { ManagedSessionDetailView } = await import(
    '../src/managed-agent/ManagedSessionDetailView.js'
  );
  const { I18nProvider } = await import('../src/i18n/index.js');
  const noop = () => {};

  // 1. Older search-match session (session=null, sessionId set): renders search-match title + matte skeleton, NEVER EmptyState
  const loadingHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedSessionDetailView, {
        configured: true,
        sessionId: 'sess-older-99',
        session: null,
        hydrationStatus: 'loading',
        searchMatchMeta: {
          sessionId: 'sess-older-99',
          sessionTitle: 'Q3 Revenue Audit - Archive',
          createdAt: 1_735_000_000_000,
        },
        streaming: null,
        onCreateSession: noop,
        onDeleteSession: noop,
        onRerunSession: noop,
        onSendPrompt: noop,
        onSteer: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
      }),
    ),
  );
  assert.match(loadingHtml, /Q3 Revenue Audit - Archive/);
  assert.match(loadingHtml, /Loading transcript/);
  assert.match(loadingHtml, /data-hydration-state="loading"/);
  assert.doesNotMatch(loadingHtml, /hi0-msess__empty-wrap/);
  assert.doesNotMatch(loadingHtml, /Re-run/);

  // 2. Sentinel __empty__ view still renders EmptyState
  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedSessionDetailView, {
        configured: true,
        sessionId: '__empty__',
        session: null,
        hydrationStatus: 'idle',
        streaming: null,
        onCreateSession: noop,
        onDeleteSession: noop,
        onSendPrompt: noop,
        onSteer: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
      }),
    ),
  );
  assert.match(emptyHtml, /hi0-msess__empty-wrap/);

  // 3. Failed hydration renders inline error state with Retry button and no EmptyState flash
  const errorHtml = renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      null,
      React.createElement(ManagedSessionDetailView, {
        configured: true,
        sessionId: 'sess-older-99',
        session: null,
        hydrationStatus: 'error',
        hydrationError: 'HTTP 500',
        searchMatchMeta: {
          sessionId: 'sess-older-99',
          sessionTitle: 'Q3 Revenue Audit - Archive',
          createdAt: 1_735_000_000_000,
        },
        streaming: null,
        onRetryHydration: noop,
        onCreateSession: noop,
        onDeleteSession: noop,
        onRerunSession: noop,
        onSendPrompt: noop,
        onSteer: noop,
        onCancel: noop,
        onAnswerQuestion: noop,
      }),
    ),
  );
  assert.match(errorHtml, /data-hydration-state="error"/);
  assert.match(errorHtml, /HTTP 500/);
  assert.match(errorHtml, /data-action="msess-retry-hydration"/);
  assert.doesNotMatch(errorHtml, /hi0-msess__empty-wrap/);
  assert.doesNotMatch(errorHtml, /Re-run/);

  // 4. Hi0ActivityApp wires highlightJumpSeq and onRetryHydration
  const activitySrc = readFileSync(
    resolve(consoleRoot, 'src/native-apps/Hi0ActivityApp.tsx'),
    'utf8',
  );
  assert.match(activitySrc, /setHighlightJumpSeq\(\(seq\) => seq \+ 1\)/);
  assert.match(activitySrc, /highlightJumpSeq=\{highlightJumpSeq\}/);
  assert.match(activitySrc, /ensureSessionHydrated\(activeManagedSessionId,\s*\{\s*force:\s*true/);

  // 5. Real Chromium check: repeat clicks with incrementing highlightJumpSeq always trigger scrollIntoView
  const {
    findChromiumBinary,
    launchHeadlessChromium,
    startIsolatedViteServer,
  } = await import('./chromium-harness');

  const chromeBin = findChromiumBinary();
  if (!chromeBin) return;

  const harnessCode = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider, setLocale } from '/src/i18n/index.tsx';
import { ManagedSessionDetailView } from '/src/managed-agent/ManagedSessionDetailView.tsx';

const SESSION = {
  id: 'sess-jump-1',
  agentId: 'default-operator',
  title: 'Q3 Revenue Audit - Archive',
  status: 'idle',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  createdAt: 1735000000000,
  updatedAt: 1735000060000,
  messages: [
    { id: 'msg-1', role: 'user', text: 'Audit quarterly revenue', createdAt: 1735000001000 },
    { id: 'msg-hit', role: 'assistant', text: 'Reconciled quarterly revenue figures against Stripe ledger exports.', createdAt: 1735000002000 },
  ],
};

function Harness() {
  const [phase, setPhase] = useState('error');
  const [jumpSeq, setJumpSeq] = useState(1);
  const [retryCalls, setRetryCalls] = useState(0);
  window.__jumpHarness = {
    triggerRepeatJump: () => setJumpSeq((s) => s + 1),
    setLoaded: () => setPhase('ready'),
    getRetryCalls: () => retryCalls,
  };
  return (
    <I18nProvider>
      <div style={{ height: '640px', display: 'flex' }}>
        <ManagedSessionDetailView
          configured={true}
          sessionId="sess-jump-1"
          session={phase === 'ready' ? SESSION : null}
          hydrationStatus={phase}
          hydrationError={phase === 'error' ? 'HTTP 500' : null}
          searchMatchMeta={{ sessionId: 'sess-jump-1', sessionTitle: 'Q3 Revenue Audit - Archive', createdAt: 1735000000000 }}
          streaming={null}
          highlightMessageId="msg-hit"
          highlightJumpSeq={jumpSeq}
          onRetryHydration={() => {
            setRetryCalls((c) => c + 1);
            setPhase('ready');
          }}
          onCreateSession={() => undefined}
          onDeleteSession={() => undefined}
          onRerunSession={() => undefined}
          onSendPrompt={() => undefined}
          onSteer={() => undefined}
          onCancel={() => undefined}
          onAnswerQuestion={() => Promise.resolve({ ok: true })}
        />
      </div>
    </I18nProvider>
  );
}

setLocale('en', { persist: false, syncStorage: false }).then(() => {
  createRoot(document.getElementById('root')).render(<Harness />);
});
`;

  const vite = await startIsolatedViteServer({
    root: consoleRoot,
    prefix: 'hi0-vite-jump-tokens-',
    plugins: [
      {
        name: 'jump-tokens-test-harness',
        enforce: 'pre',
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url === '/__jump_harness__.html') {
              const rawHtml =
                '<!doctype html><html><body><div id="root"></div><script type="module" src="/__jump_harness__.tsx"></script></body></html>';
              const html = await server.transformIndexHtml(req.url, rawHtml);
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.end(html);
              return;
            }
            next();
          });
        },
        resolveId(id) {
          if (id === '/__jump_harness__.tsx') return '/__jump_harness__.tsx';
          return null;
        },
        load(id) {
          if (id === '/__jump_harness__.tsx') return harnessCode;
          return null;
        },
      },
    ],
  });

  let chrome: Awaited<ReturnType<typeof launchHeadlessChromium>> | null = null;
  let ws: WebSocket | null = null;

  try {
    chrome = await launchHeadlessChromium({
      chromePath: chromeBin,
      url: `${vite.baseUrl}/__jump_harness__.html`,
      prefix: 'hi0-jump-tokens-test-',
    });

    ws = new WebSocket(chrome.pageWebSocketUrl);
    let nextId = 1;
    const pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) entry.rej(new Error(msg.error.message));
          else entry.res(msg.result);
        }
      }
    });
    await new Promise<void>((res, rej) => {
      ws!.addEventListener('open', () => res(), { once: true });
      ws!.addEventListener('error', (e) => rej(e), { once: true });
    });
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<unknown>((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws!.send(JSON.stringify({ id, method, params }));
      });
    const evalJs = async <T>(expression: string): Promise<T> => {
      const out = (await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
      if (out.exceptionDetails) {
        throw new Error(out.exceptionDetails.text ?? 'Runtime.evaluate failed');
      }
      return out.result?.value as T;
    };
    const waitFor = async <T>(fn: () => Promise<T>, pred: (v: T) => boolean, ms = 15_000): Promise<T> => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        const val = await fn();
        if (pred(val)) return val;
        await new Promise((r) => setTimeout(r, 40));
      }
      return fn();
    };

    await send('Runtime.enable');

    const hasRetry = await waitFor(
      () => evalJs<boolean>(`Boolean(document.querySelector('[data-action="msess-retry-hydration"]'))`),
      Boolean,
    );
    assert.equal(hasRetry, true, 'Expected Retry button to render on hydration error');

    // Click Retry to transition error -> ready and track scrollIntoView calls
    await evalJs(`(() => {
      window.__scrollCalls = 0;
      const orig = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function(...args) {
        if (this.getAttribute('data-message-id') === 'msg-hit') {
          window.__scrollCalls += 1;
        }
        return orig.apply(this, args);
      };
      document.querySelector('[data-action="msess-retry-hydration"]').click();
    })()`);

    const firstCount = await waitFor(
      () => evalJs<number>('window.__scrollCalls ?? 0'),
      (n) => n >= 1,
    );
    assert.equal(firstCount, 1, 'Expected initial hydration to scroll matched message into view');

    // Trigger repeat click on same message with incremented highlightJumpSeq
    await evalJs(`window.__jumpHarness.triggerRepeatJump()`);
    const secondCount = await waitFor(
      () => evalJs<number>('window.__scrollCalls ?? 0'),
      (n) => n >= 2,
    );
    assert.equal(
      secondCount,
      2,
      'Expected repeat click with incremented highlightJumpSeq to call scrollIntoView again',
    );

    const retryCalls = await evalJs<number>('window.__jumpHarness.getRetryCalls()');
    assert.equal(retryCalls, 1, 'Expected Retry button to invoke onRetryHydration');
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    chrome?.cleanup();
    await vite.close();
  }
});

