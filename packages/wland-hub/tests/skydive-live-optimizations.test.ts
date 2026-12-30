import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  LIVE_VOICE_SYSTEM_INSTRUCTION,
} from '@hi0/managed-agent';
import WebSocket, { WebSocketServer } from 'ws';
import { InputArbiter } from '../src/arbiter.js';
import { createArbiterEpochAbortGuard } from '../src/live/live-action-arbiter.js';
import {
  CONTRADICTORY_ACTION_REFUSAL_RE,
  detectPostClickConfirmDialog,
  matchesContradictoryActionRefusal,
  queryHeliumToolSidecar,
} from '../src/live/live-helium-sidecar.js';
import { createManagedLiveWebSocketController } from '../src/managed-live-ws.js';
import type { ManagedAgentHost } from '../src/managed-agent-host.js';
import type { LiveReflexHostBrowserLike } from '../src/managed-live-reflex.js';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function makeFakeHost(): ManagedAgentHost {
  const mainSession = {
    id: 'sess_main_opt',
    title: 'Hi0',
    sessionKind: 'main' as const,
    status: 'idle' as const,
    desktopSlot: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [] as Array<Record<string, unknown>>,
  };
  return {
    resolveLiveVoiceCredentials: () => ({
      apiKey: 'test-key-never-real',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      discoveredModels: ['gemini-helium', 'gemini-live-duplex-1'],
    }),
    getOrCreateMainSession: () => mainSession,
    getSession: (id: string) => (id === mainSession.id ? mainSession : null),
    getSessionSummary: (id: string) => (id === mainSession.id ? mainSession : null),
    listSessions: () => ({ sessions: [mainSession] }),
    listRecentMessages: () => [],
    appendLiveMessage: () => {},
    getLiveExecutionSnapshot: (sessionId: string) => ({
      sessionId,
      status: 'idle',
      summary: 'test desktop',
      recentSteps: [],
    }),
    getUserContextBlock: () => 'Preferred language: zh-Hans',
    subscribeEvents: () => () => {},
  } as unknown as ManagedAgentHost;
}

test('Voice prompt keeps gemini-live-duplex-1 default, <1200 chars, and bans support-bot assistant clichés', () => {
  assert.equal(GEMINI_LIVE_DEFAULT_MODEL, 'gemini-live-duplex-1');
  assert.ok(
    LIVE_VOICE_SYSTEM_INSTRUCTION.length < 1_200,
    `Expected LIVE_VOICE_SYSTEM_INSTRUCTION < 1200 chars, got ${LIVE_VOICE_SYSTEM_INSTRUCTION.length}`,
  );
  assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /朋友\/搭档/);
  assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /助手\/智能助手\/小助手/);
  assert.match(LIVE_VOICE_SYSTEM_INSTRUCTION, /很高兴为你服务/);
});

test('CONTRADICTORY_ACTION_REFUSAL_RE catches spaced CJK key/click refusals and stays quiet in HUMAN_TAKEOVER', () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });

  const shouldMatch = [
    '我 没 办法 直接 操控 键盘，需要 你 自己 操作',
    '抱歉，我 没 法 直接 点击 那个 按钮',
    '你 可以 自己 用 方向 键 操作 一下',
    '请 你 自己 按 方向 键 来 玩',
    "I can't change your wallpaper directly, you'll want to open settings yourself",
  ];
  for (const sample of shouldMatch) {
    assert.equal(
      matchesContradictoryActionRefusal(sample, { arbiter }),
      true,
      `Expected refusal match in AGENT_CONTROL for: ${sample}`,
    );
  }
  assert.ok(CONTRADICTORY_ACTION_REFUSAL_RE instanceof RegExp);

  // Legitimate non-refusal speech stays untouched
  assert.equal(matchesContradictoryActionRefusal('好了，已经帮你重开一局了。', { arbiter }), false);

  // Must stay quiet during explicit HUMAN_TAKEOVER lock or PAUSED
  arbiter.takeover('local-console', { locked: true, bumpEpoch: true });
  for (const sample of shouldMatch) {
    assert.equal(
      matchesContradictoryActionRefusal(sample, { arbiter }),
      false,
      `Expected refusal guard suppressed during HUMAN_TAKEOVER for: ${sample}`,
    );
  }

  arbiter.handback('local-console');
  arbiter.pause();
  assert.equal(
    matchesContradictoryActionRefusal('我没办法直接操控键盘', { arbiter }),
    false,
    'Expected refusal guard suppressed during PAUSED',
  );
});

test('detectPostClickConfirmDialog handles ui_observe modals, icon-only modals, and probeActivePageState activeDialog', () => {
  const preObs = {
    ok: true,
    url: 'https://play2048.co/',
    title: '2048',
    nodes: [
      { ref: '@e0:s1:n6', role: 'button', name: 'N or R New Game', x: 862, y: 52 },
      { ref: '@e0:s1:n8', role: 'chart', name: 'canvas', x: 640, y: 330 },
    ],
  };

  // 1. Labeled modal confirmation (play2048.co New Game -> Start New Game)
  const postLabeledModal = {
    ok: true,
    url: 'https://play2048.co/',
    title: '2048',
    nodes: [
      ...preObs.nodes,
      { ref: '@e0:s2:n12', role: 'dialog', name: 'New Game', x: 640, y: 380 },
      { ref: '@e0:s2:n14', role: 'button', name: 'Start New Game', x: 640, y: 436 },
      { ref: '@e0:s2:n15', role: 'button', name: 'Cancel', x: 640, y: 492 },
    ],
  };
  const labeledRes = detectPostClickConfirmDialog(preObs, postLabeledModal);
  assert.equal(labeledRes.hasConfirmCue, true);
  assert.equal(labeledRes.hasLabeledConfirmButtons, true);
  assert.ok(Array.isArray(labeledRes.focusedObservedUi?.nodes));
  const focusedRefs = (labeledRes.focusedObservedUi?.nodes as Array<{ ref: string }>).map((n) => n.ref);
  assert.ok(focusedRefs.includes('@e0:s2:n14'));
  assert.ok(focusedRefs.includes('@e0:s2:n15'));
  assert.ok(!focusedRefs.includes('@e0:s1:n8'), 'Background canvas node should be pruned from focused Step 2 payload');

  // 2. Unlabeled icon-only modal -> requires screenshot (`hasLabeledConfirmButtons: false`)
  const postIconModal = {
    ok: true,
    nodes: [
      ...preObs.nodes,
      { ref: '@e0:s2:n12', role: 'dialog', name: 'Confirm', x: 640, y: 380 },
      { ref: '@e0:s2:n14', role: 'button', name: 'icon button', x: 640, y: 436 },
    ],
  };
  const iconRes = detectPostClickConfirmDialog(preObs, postIconModal);
  assert.equal(iconRes.hasConfirmCue, true);
  assert.equal(iconRes.hasLabeledConfirmButtons, false);

  // 3. No modal opened -> false
  const noModalRes = detectPostClickConfirmDialog(preObs, preObs);
  assert.equal(noModalRes.hasConfirmCue, false);

  // 4. probeActivePageState fallback (`activeDialog.buttons` without `nodes`)
  const postProbeDialog = {
    url: 'https://play2048.co/',
    title: '2048',
    activeDialog: {
      text: 'Are you sure you want to start a new game?',
      buttons: ['Start New Game', 'Cancel'],
    },
    visibleButtons: ['Start New Game', 'Cancel', 'N or R New Game'],
  };
  const probeRes = detectPostClickConfirmDialog({ url: 'https://play2048.co/', activeDialog: null }, postProbeDialog);
  assert.equal(probeRes.hasConfirmCue, true);
  assert.equal(probeRes.hasLabeledConfirmButtons, true);
  assert.deepEqual(
    (probeRes.focusedObservedUi?.activeDialog as { buttons: string[] }).buttons,
    ['Start New Game', 'Cancel'],
  );
});

test('queryHeliumToolSidecar ui_confirm subset sends single ui_act schema, MINIMAL thinking, and omits image when null', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: 'ui_act', args: { action: 'click', ref: '@e0:s2:n14' } } }],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const res = await queryHeliumToolSidecar({
    apiKey: 'fake-key',
    discoveredModels: ['gemini-helium'],
    fetchFn: fakeFetch,
    signal: AbortSignal.timeout(5_000),
    timeoutMs: 4_000,
    toolSubset: 'ui_confirm',
    promptText: JSON.stringify({ userUtterance: '不对，重开一局', observedUi: { nodes: [] } }),
    includeBrowserTools: true,
    screenshotJpegBase64: null,
  });

  assert.equal(res.model, 'gemini-helium');
  assert.deepEqual(res.functionCall, { name: 'ui_act', args: { action: 'click', ref: '@e0:s2:n14' } });
  assert.equal(capturedBodies.length, 1);

  const reqBody = capturedBodies[0]!;
  const decls = (reqBody.tools as Array<{ functionDeclarations: Array<{ name: string }> }>)[0]!
    .functionDeclarations;
  assert.deepEqual(
    decls.map((d) => d.name),
    ['ui_act'],
    'ui_confirm subset must declare ONLY ui_act for minimal prompt latency',
  );
  const parts = (reqBody.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!.parts;
  assert.equal(
    parts.some((p) => 'inlineData' in p),
    false,
    'text-only Step 2 confirm must not attach redundant inlineData image',
  );
  const genCfg = reqBody.generationConfig as {
    temperature: number;
    thinkingConfig: { thinkingLevel: string };
  };
  assert.equal(genCfg.temperature, 0);
  assert.equal(genCfg.thinkingConfig.thinkingLevel, 'MINIMAL');

  // Verify HUMAN_TAKEOVER lock short-circuits with ZERO network calls
  const lockedArbiter = new InputArbiter({ initialState: 'HUMAN_TAKEOVER', initialLocked: true });
  const blockedRes = await queryHeliumToolSidecar({
    apiKey: 'fake-key',
    discoveredModels: ['gemini-helium'],
    fetchFn: fakeFetch,
    signal: AbortSignal.timeout(5_000),
    timeoutMs: 4_000,
    promptText: '{}',
    includeBrowserTools: true,
    arbiter: lockedArbiter,
  });
  assert.equal(blockedRes.functionCall, null);
  assert.equal(capturedBodies.length, 1, 'HUMAN_TAKEOVER must make 0 upstream Helium HTTP requests');
});

test('createArbiterEpochAbortGuard immediately invokes callback on unlocked takeover and re-arms cleanly after handback', () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  let aborts = 0;
  const guard = createArbiterEpochAbortGuard(arbiter, () => {
    aborts += 1;
  });

  guard.arm();
  guard.arm(); // idempotent on same epoch signal
  arbiter.takeover('local-console', { locked: false, bumpEpoch: true });
  assert.equal(aborts, 1, 'Unlocked casual human takeover must fire abort guard synchronously');

  arbiter.handback('local-console');
  guard.arm();
  guard.dispose();
  arbiter.takeover('local-console', { locked: true, bumpEpoch: true });
  assert.equal(aborts, 1, 'Disposed guard must not fire again');
});

test('LiveSessionController completes 2-step confirmation modal text-only on Step 2 and aborts auto-play burst on unlocked human takeover', async () => {
  const arbiter = new InputArbiter({ initialState: 'AGENT_CONTROL' });
  const heliumRequests: Array<{ parts: Array<Record<string, unknown>>; toolNames: string[] }> = [];
  const clickedTargets: string[] = [];
  let keyDispatches = 0;
  let dialogOpen = false;

  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      tools: Array<{ functionDeclarations: Array<{ name: string }> }>;
    };
    const toolNames = body.tools[0]!.functionDeclarations.map((d) => d.name);
    heliumRequests.push({ parts: body.contents[0]!.parts, toolNames });

    const fc =
      heliumRequests.length === 1
        ? { name: 'ui_act', args: { action: 'click', ref: '@e0:s1:n6' } }
        : { name: 'ui_act', args: { action: 'click', ref: '@e0:s2:n14' } };

    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: fc }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  // Minimal in-memory upstream Live WS server
  const upstreamSrv = createServer();
  const upstreamWss = new WebSocketServer({ server: upstreamSrv });
  let upstreamSock: WebSocket | null = null;
  upstreamWss.on('connection', (ws) => {
    upstreamSock = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      if (msg.event_type === 'interaction.create') {
        ws.send(JSON.stringify({ event_type: 'interaction.created', interaction_id: 'int_opt_1' }));
      }
    });
  });
  await new Promise<void>((r) => upstreamSrv.listen(0, '127.0.0.1', r));
  const upstreamPort = (upstreamSrv.address() as AddressInfo).port;

  const fakeHostBrowser: LiveReflexHostBrowserLike = {
    isEnabled: () => true,
    launchApp: async () => null,
    isRunning: () => true,
    shouldPreferForDesktopScreenshot: () => true,
    getActiveTabId: () => 'tab_2048',
    getStatus: () => ({ viewport: { width: 1280, height: 800, dpr: 1 }, screencastActive: true }),
    getLatestScreencastJpeg: () => ({
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      updatedAt: Date.now(),
      live: true,
      targetId: 'tab_2048',
      seq: 1,
    }),
    cdpTargets: async () => [{ targetId: 'tab_2048', type: 'page', title: '2048', url: 'https://play2048.co/' }],
    cdpCommand: async <T = unknown>(method: string) => {
      if (method === 'Input.dispatchKeyEvent') keyDispatches += 1;
      return { ok: true as const, targetId: 'tab_2048', result: { result: { value: {} } } as T };
    },
    cdpBatch: async (cmds) => {
      for (const c of cmds) {
        if (c.method === 'Input.dispatchKeyEvent') keyDispatches += 1;
      }
      return { ok: true, targetId: 'tab_2048', results: cmds.map(() => ({})) };
    },
  };

  const fakeMcpRuntime = {
    executeTool: async (tool: string, input: Record<string, unknown>) => {
      if (tool === 'ui_observe') {
        const nodes = dialogOpen
          ? [
              { ref: '@e0:s2:n6', role: 'button', name: 'N or R New Game', x: 862, y: 52 },
              { ref: '@e0:s2:n12', role: 'dialog', name: 'New Game', x: 640, y: 380 },
              { ref: '@e0:s2:n14', role: 'button', name: 'Start New Game', x: 640, y: 436 },
              { ref: '@e0:s2:n15', role: 'button', name: 'Cancel', x: 640, y: 492 },
            ]
          : [{ ref: '@e0:s1:n6', role: 'button', name: 'N or R New Game', x: 862, y: 52 }];
        return { ok: true, data: { url: 'https://play2048.co/', title: '2048', nodes } };
      }
      if (tool === 'ui_act') {
        const target = String(input.ref || input.query || '');
        clickedTargets.push(target);
        if (target === '@e0:s1:n6') dialogOpen = true;
        if (target === '@e0:s2:n14') dialogOpen = false;
        return { ok: true, data: { action: 'click', ref: target, uiChanged: true } };
      }
      return { ok: true, data: {} };
    },
  };

  const liveCtrl = createManagedLiveWebSocketController({
    host: makeFakeHost(),
    arbiter,
    hostBrowser: fakeHostBrowser,
    getMcpRuntime: () => fakeMcpRuntime as never,
    getServerPort: () => hubPort,
    authenticateRequest: () => ({ kind: 'session', canControl: true }),
    createUpstreamWebSocket: () => new WebSocket(`ws://127.0.0.1:${upstreamPort}`) as never,
    fetchImpl: fakeFetch,
    heliumSidecarEnabled: true,
    heliumSidecarGraceMs: 0,
    heliumSidecarTimeoutMs: 4_000,
  });

  const hubSrv = createServer();
  hubSrv.on('upgrade', (req, sock, head) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${hubPort}`);
    if (!liveCtrl.handleUpgrade(req, sock, head, url)) sock.destroy();
  });
  await new Promise<void>((r) => hubSrv.listen(0, '127.0.0.1', r));
  const hubPort = (hubSrv.address() as AddressInfo).port;

  const clientWs = new WebSocket(`ws://127.0.0.1:${hubPort}/api/managed/live?model=gemini-live-duplex-1`);
  const clientMsgs: Array<Record<string, unknown>> = [];
  clientWs.on('message', (d) => clientMsgs.push(JSON.parse(d.toString('utf8'))));

  try {
    await waitFor(() => clientMsgs.some((m) => m.type === 'live.ready'), 2_000, 'live.ready');
    assert.ok(upstreamSock);

    // 1. Trigger "不对，重开一局" -> verify Step 1 + text-only Step 2 complete cleanly
    const pushUser = (id: string, text: string) => {
      upstreamSock!.send(JSON.stringify({ event_type: 'output.transcript.start', transcript_id: id, source: 'user', transcription_type: 'final' }));
      upstreamSock!.send(JSON.stringify({ event_type: 'output.transcript.delta', transcript_id: id, source: 'user', text, transcription_type: 'final' }));
      upstreamSock!.send(JSON.stringify({ event_type: 'output.transcript.stop', transcript_id: id, source: 'user', transcription_type: 'final' }));
    };
    pushUser('t_reset', '不对，重开一局');

    await waitFor(() => clickedTargets.length === 2, 2_000, '2-step modal click completion');
    assert.deepEqual(clickedTargets, ['@e0:s1:n6', '@e0:s2:n14']);
    assert.equal(dialogOpen, false, 'Confirmation modal must be closed after Step 2');
    assert.equal(heliumRequests.length, 2);
    assert.deepEqual(heliumRequests[1]!.toolNames, ['ui_act'], 'Step 2 must use narrow ui_confirm subset');
    assert.equal(
      heliumRequests[1]!.parts.some((p) => 'inlineData' in p),
      false,
      'Step 2 with labeled Start New Game button must omit redundant screenshot',
    );

    // 2. Start continuous auto-play burst ("你自己玩"), then trigger UNLOCKED human takeover -> 0 stray post-takeover keys!
    pushUser('t_play', '你自己玩');
    await waitFor(() => keyDispatches > 0, 1_500, 'auto-play burst start');

    arbiter.takeover('local-console', { locked: false, bumpEpoch: true });
    const countRightAfterTakeover = keyDispatches;
    await sleep(320);
    assert.equal(
      keyDispatches,
      countRightAfterTakeover,
      'Unlocked human takeover must stop active key burst immediately via epochAbortGuard with 0 stray ticks',
    );
  } finally {
    clientWs.close();
    await liveCtrl.close();
    for (const c of upstreamWss.clients) c.terminate();
    await new Promise<void>((r) => upstreamWss.close(() => r()));
    await new Promise<void>((r) => upstreamSrv.close(() => r()));
    await new Promise<void>((r) => hubSrv.close(() => r()));
  }
});
