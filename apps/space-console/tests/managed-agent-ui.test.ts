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

test('parseManagedSseChunk parses incremental SSE frames, ignores : ping heartbeats, and buffers partial chunks', async () => {
  const { parseManagedSseChunk } = await import('../src/managed-agent/useManagedAgent');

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
  const {
    applyManagedEventToSnapshot,
    getManagedAgentSnapshot,
    isManagedProviderConfigured,
    resetManagedAgentStoreForTest,
  } = await import('../src/managed-agent/useManagedAgent');
  const { DEFAULT_MANAGED_PUBLIC_CONFIG } = await import('../src/managed-agent/types');

  resetManagedAgentStoreForTest();
  let snap = getManagedAgentSnapshot();

  // Provider configuration predicate covers API key, OAuth, and optional-key local engines
  assert.equal(isManagedProviderConfigured(DEFAULT_MANAGED_PUBLIC_CONFIG), false);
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
      model: 'qwen2.5-coder:14b',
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
        model: 'claude-sonnet-4-5',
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
    prompt: 'Audit workspace',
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
    callId: 'c1',
    toolName: 'glob_files',
    inputPreview: '{"pattern":"**/*.ts"}',
  });
  assert.equal(snap.streamingBySession.s1?.tools.length, 1);
  assert.equal(snap.streamingBySession.s1?.tools[0].status, 'running');

  snap = applyManagedEventToSnapshot(snap, {
    seq: 4,
    sessionId: 's1',
    timestamp: 1065,
    type: 'tool.completed',
    callId: 'c1',
    outputPreview: '12 files matched',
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

test('Managed Agent REST store actions attach X-Hi0-Viewer-Token via hubFetch and update store deterministically', async () => {
  const { setMcpViewerTokenForTest } = await import('../src/lib/hub-auth');
  const {
    answerManagedQuestion,
    cancelManagedSession,
    deleteManagedSession,
    dismissManagedStageCapsule,
    getManagedAgentSnapshot,
    refreshManagedProviders,
    refreshManagedStatus,
    reopenManagedStageSession,
    resetManagedAgentStoreForTest,
    selectManagedSession,
    sendManagedPrompt,
    steerManagedSession,
  } = await import('../src/managed-agent/useManagedAgent');

  resetManagedAgentStoreForTest();
  setMcpViewerTokenForTest('mcp_viewer_tok_42');

  const calls: Array<{ url: string; method: string; viewerHeader: string | null; body: unknown }> = [];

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
              defaultModel: 'claude-sonnet-4-5',
              suggestedModels: ['claude-sonnet-4-5'],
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
            activeProvider: 'anthropic',
            model: 'claude-sonnet-4-5',
            baseUrl: 'https://api.anthropic.com/v1',
            effortMode: 'auto_fast',
            hasApiKey: true,
            maskedApiKey: 'sk-ant-•••99',
            oauthConnected: false,
            configuredProviders: {},
          },
          activeSession: null,
          recentSessions: [],
        }),
        { status: 200 },
      );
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
            model: 'claude-sonnet-4-5',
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
            model: 'claude-sonnet-4-5',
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
            model: 'claude-sonnet-4-5',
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
    assert.ok(calls.length >= 8);
    for (const c of calls) {
      assert.equal(c.viewerHeader, 'mcp_viewer_tok_42', `Missing viewer token on ${c.method} ${c.url}`);
    }
  } finally {
    setMcpViewerTokenForTest(null);
    resetManagedAgentStoreForTest();
  }
});

test('Pure Stage First UI components render cleanly acrosszh-Hans/en and strictly obey Cloud & Abyss v2.2 matte CSS rules', async () => {
  const { setLocale } = await import('../src/i18n');
  const { SpaceIdleHome } = await import('../src/components/SpaceIdleHome');
  const { ManagedStageBar } = await import('../src/managed-agent/ManagedStageBar');
  const { ManagedSessionDetailView } = await import('../src/managed-agent/ManagedSessionDetailView');
  const { AgentModelsSettingsSection } = await import('../src/settings/AgentModelsSettingsSection');

  await setLocale('en', { persist: false, syncStorage: false });

  // 1. SpaceIdleHome unconfigured shows Configure Model CTA
  const idleUnconfHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: true,
      embedMode: false,
      connectedAgents: [],
      mcpClientsLoaded: true,
      recentOutputs: [],
      managedConfigured: false,
      onOpenAgentSettings: () => undefined,
      onSubmitManagedPrompt: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenOutputItem: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );
  assert.match(idleUnconfHtml, /Configure Model/);

  // 2. SpaceIdleHome configured shows active model pill + latest session quick reopen pill
  const idleConfHtml = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: true,
      embedMode: false,
      connectedAgents: [],
      mcpClientsLoaded: true,
      recentOutputs: [],
      managedConfigured: true,
      managedModelLabel: 'claude-sonnet-4-5',
      managedLatestSession: {
        id: 'sess_prev',
        agentId: 'default-operator',
        title: 'Quarterly Revenue Chart',
        status: 'idle',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        createdAt: 1000,
        updatedAt: 2000,
      },
      onOpenAgentSettings: () => undefined,
      onSubmitManagedPrompt: () => undefined,
      onReopenManagedSession: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenOutputItem: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );
  assert.match(idleConfHtml, /claude-sonnet-4-5/);
  assert.match(idleConfHtml, /Resume: Quarterly Revenue Chart/);

  // 3. ManagedStageBar running + pendingQuestion renders in-place Question Card, Steer/Follow-up toggle, and Stop button
  const runningQuestionHtml = renderToStaticMarkup(
    React.createElement(ManagedStageBar, {
      visible: true,
      dockVisible: false,
      session: {
        id: 'sess_live',
        agentId: 'default-operator',
        title: 'Deploy preview service',
        status: 'waiting_question',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        pendingQuestion: {
          requestId: 'q_42',
          sessionId: 'sess_live',
          createdAt: 3000,
          questions: [
            {
              id: 'port',
              header: 'Port',
              question: 'Which port should the server bind?',
              options: [
                { id: '3000', label: '3000' },
                { id: '8080', label: '8080' },
              ],
            },
          ],
        },
        createdAt: 2900,
        updatedAt: 3000,
      },
      streaming: {
        sessionId: 'sess_live',
        text: 'Preparing dev server configuration...',
        thought: '',
        tools: [
          {
            callId: 't1',
            toolName: 'read_file',
            status: 'completed',
            startedAt: 2910,
            endedAt: 2940,
          },
        ],
        startedAt: 2900,
      },
      onSteer: () => undefined,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onOpenSession: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(runningQuestionHtml, /data-dock-visible="false"/);
  assert.match(runningQuestionHtml, /Which port should the server bind\?/);
  assert.match(runningQuestionHtml, /Decline/);
  assert.match(runningQuestionHtml, /Submit/);
  assert.match(runningQuestionHtml, /Steer/);
  assert.match(runningQuestionHtml, /Follow-up/);
  assert.match(runningQuestionHtml, /Stop/);

  // 4. ManagedStageBar post-turn settled card sits above Dock (data-dock-visible="true") with Full Session & Outputs jump
  const settledStageHtml = renderToStaticMarkup(
    React.createElement(ManagedStageBar, {
      visible: true,
      dockVisible: true,
      hasOutputs: true,
      session: {
        id: 'sess_done',
        agentId: 'default-operator',
        title: 'Export SVG diagram',
        status: 'idle',
        provider: 'openai',
        model: 'gpt-5',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
          {
            id: 'a1',
            sessionId: 'sess_done',
            role: 'assistant',
            text: 'Saved diagram to /workspace/out/architecture.svg.',
            createdAt: 1990,
          },
        ],
      },
      streaming: null,
      onSteer: () => undefined,
      onSendPrompt: () => undefined,
      onCancel: () => undefined,
      onAnswerQuestion: () => undefined,
      onOpenSession: () => undefined,
      onOpenOutputs: () => undefined,
      onDismiss: () => undefined,
    }),
  );
  assert.match(settledStageHtml, /data-dock-visible="true"/);
  assert.match(settledStageHtml, /Saved diagram to \/workspace\/out\/architecture\.svg\./);
  assert.match(settledStageHtml, /Full Session/);
  assert.match(settledStageHtml, /Outputs/);

  // 5. AgentModelsSettingsSection lists all 11 providers (including codex & grok OAuth) + reasoning effort + Test & Save
  const settingsHtml = renderToStaticMarkup(
    React.createElement(AgentModelsSettingsSection, {
      active: false,
    }),
  );
  for (const label of [
    'Anthropic',
    'OpenAI',
    'Google Gemini',
    'ChatGPT Plan (OAuth)',
    'Grok Plan (OAuth)',
    'OpenRouter',
    'DeepSeek',
    'AI Gateway',
    'Ollama (Local)',
    'LM Studio (Local)',
    'Custom (OpenAI-Compatible)',
    'Auto Fast',
    'Medium',
    'High',
    'Test Connection',
    'Save',
  ]) {
    assert.ok(settingsHtml.includes(label), `AgentModelsSettingsSection missing "${label}"`);
  }

  // 6. ManagedSessionDetailView renders historical conversation + tool trajectory + resume composer in zh-Hans too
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
        model: 'claude-sonnet-4-5',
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

  // 7. Strict Cloud & Abyss v2.2 Matte CSS check: zero backdrop-filter blur and zero hardcoded hex colors in new CSS files
  for (const relCss of [
    'src/settings/agent-models.css',
    'src/managed-agent/managed-stage.css',
    'src/managed-agent/managed-session-view.css',
  ]) {
    const css = readFileSync(resolve(consoleRoot, relCss), 'utf8');
    assert.doesNotMatch(css, /backdrop-filter\s*:\s*[^;]*blur\(/i, `${relCss} must be 100% matte`);
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${relCss} must use CSS tokens without hardcoded hex colors`);
  }
});

test('applyManagedEventToSnapshot reconciles local_user_* optimistic messages and @hi0/protocol { tool } payloads', async () => {
  const {
    applyManagedEventToSnapshot,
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
        model: 'claude-sonnet-4-5',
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
  const {
    formatSessionTitlePreview,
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
              model: 'claude-sonnet-4-5',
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
            model: 'claude-sonnet-4-5',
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

test('SpaceIdleHome shows built-in Hi0 Managed Agent pill alongside external MCP Connect CTA when configured', async () => {
  const { SpaceIdleHome } = await import('../src/components/SpaceIdleHome');

  const html = renderToStaticMarkup(
    React.createElement(SpaceIdleHome, {
      visible: true,
      embedMode: false,
      connectedAgents: [{ id: 'hi0-managed', name: 'Hi0 (claude-sonnet-4-5)' }],
      mcpClientsLoaded: true,
      recentOutputs: [],
      managedConfigured: true,
      managedModelLabel: 'claude-sonnet-4-5',
      managedLatestSession: null,
      managedSending: false,
      onSubmitManagedPrompt: () => undefined,
      onOpenAgentSettings: () => undefined,
      onReopenManagedSession: () => undefined,
      onLaunchBrowser: () => undefined,
      onLaunchTerminal: () => undefined,
      onOpenOutputs: () => undefined,
      onOpenActivity: () => undefined,
      onOpenMcpSettings: () => undefined,
      onOpenOutputItem: () => undefined,
      onOpenServiceUrl: () => undefined,
    }),
  );

  assert.match(html, /Hi0 \(claude-sonnet-4-5\)/);
  assert.match(html, /Connect Agent/);
});
